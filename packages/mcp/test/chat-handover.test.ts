// The second review, F12: three ways a chat message could be lost between the page and the
// agent, and what closes each. The adapter and the shell session are the real ones; the hub
// client is a stand-in that emits chat events as a hub relays them.
import { mkdtempSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { ReinsClient, SurfaceHandle } from '@reins/agent';
import type { ChatMessage } from '@reins/core';
import { CHAT_HOLD_KEY, CHAT_TAKE_KEY, createReinsMcpServer } from '../src/index.js';
import { askSession, readSessionFile, startSession } from '../src/session.js';
import type { Session, ToolAnswer } from '../src/session.js';

const ORIGIN = 'http://127.0.0.1:5173';
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const person = (id: number, text: string, extra: Record<string, unknown> = {}): ChatMessage => ({ id, from: { kind: 'person' }, text, ts: 1, ...extra });
const agent = (id: number, text: string): ChatMessage => ({ id, from: { kind: 'agent', id: 'a2', name: 'Helper' }, text, ts: 1 });

class Handle {
  attached = true;
  grant = { id: 'g1', s: 's1', scopes: ['observe', 'act', 'chat'], exp: 0 };
  manifest = { actions: [] };
  info = { s: 's1', origin: ORIGIN, url: `${ORIGIN}/`, title: 't', app: { id: 'shop', name: 'Shop' }, profile: 'guarded', digest: 'd', attached: true, verified: true };
  transcript: ChatMessage[] = [];
  said: Array<{ text: string; to?: string }> = [];
  #fns = new Map<string, Array<(d: unknown) => void>>();
  on(topic: string, fn: (d: unknown) => void) {
    this.#fns.set(topic, [...(this.#fns.get(topic) ?? []), fn]);
    return () => undefined;
  }
  emit(topic: string, d: unknown) {
    for (const fn of this.#fns.get(topic) ?? []) fn(d);
  }
  card() {
    return 'CARD';
  }
  async observeText() {
    return 'e1 button "Go"';
  }
  chat = {
    say: async (text: string, opts: { to?: string } = {}) => {
      this.said.push({ text, ...(opts.to !== undefined && { to: opts.to }) });
      return { id: 100 + this.said.length };
    },
    read: async (o: { since?: number; max?: number } = {}) => {
      let list = this.transcript.filter((m) => o.since === undefined || m.id > o.since);
      if (o.max !== undefined) list = o.since !== undefined ? list.slice(0, o.max) : list.slice(-o.max);
      return { messages: list, next: list.at(-1)?.id ?? 0 };
    },
    status: async () => undefined,
  };
}

const hubOf = (h: Handle): ReinsClient =>
  ({
    session: 'a1',
    surfaces: async () => [h.info],
    attach: async () => h as unknown as SurfaceHandle,
    on: () => () => undefined,
    close: () => undefined,
  }) as unknown as ReinsClient;

let dir: string;
let closers: Array<() => Promise<void>>;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'reins-handover-'));
  closers = [];
});
afterEach(async () => {
  for (const c of closers) await c();
  rmSync(dir, { recursive: true, force: true });
});

let port = 46000 + Math.floor(Math.random() * 3000);
/** A shell session over the stand-in: what `reins-tools` and `chat-serve` talk to. */
async function session() {
  const h = new Handle();
  const url = `ws://127.0.0.1:${++port}`;
  const s: Session = await startSession({ home: dir, url, id: 't', connect: async () => hubOf(h) });
  closers.push(() => s.close());
  const file = readSessionFile(dir, port, 't')!;
  const call = (tool: string, args: Record<string, unknown> = {}, signal?: AbortSignal) => askSession<ToolAnswer>(file, '/call', { tool, args }, undefined, signal);
  await call('reins_attach', { surface: 's1' });
  return { h, file, call };
}

/** A wait over plain HTTP, by a caller that does nothing a caller of this package does: it only asks, and reads what comes. */
function rawWait(file: { port: number; secret: string }, timeoutMs: number) {
  const body = JSON.stringify({ tool: 'reins_chat', args: { op: 'wait', timeoutMs } });
  let got = '';
  const req = request({ host: '127.0.0.1', port: file.port, path: '/call', method: 'POST', headers: { authorization: `Bearer ${file.secret}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, (res) => {
    res.on('data', (c: Buffer) => (got += c.toString('utf8')));
  });
  req.on('error', () => undefined);
  req.end(body);
  return { req, answer: () => got };
}

describe('review round 2, F12: a message is taken only for a caller that has the answer', () => {
  it('a caller that dies after the session wrote its answer, at any moment, loses nothing: the next wait finds the message', async () => {
    const { h, file, call } = await session();
    for (const [id, after] of [
      [1, 5],
      [2, 45],
      [3, 80],
      [4, 200],
    ] as const) {
      const w = rawWait(file, 5000);
      await sleep(150);
      h.emit('chat', person(id, `message ${id}`));
      // The caller is killed `after` ms after the message came. By 45 ms the answer is on its way or there.
      await sleep(after);
      const sent = w.answer();
      w.req.destroy();
      await sleep(100);
      if (after >= 80) {
        // It had the whole answer, and with it a claim: what it would have taken the messages with.
        const answer = JSON.parse(sent) as ToolAnswer;
        expect(answer.chat!.messages.map((m) => m.id)).toEqual([id]);
        expect(typeof answer.claim).toBe('string');
      }
      const next = await call('reins_chat', { op: 'wait', timeoutMs: 0 });
      expect(next.chat!.messages.map((m) => m.id), `caller gone ${after} ms after the message`).toEqual([id]);
      expect(next.claim).toBeUndefined();
      // And taken it is: handed over once.
      expect((await call('reins_chat', { op: 'wait', timeoutMs: 0 })).text).toBe('no new messages');
    }
  }, 30_000);

  it('two callers that wait at once: both are shown the message, one takes it, the other is told there is none', async () => {
    const { h, call } = await session();
    const a = call('reins_chat', { op: 'wait', timeoutMs: 3000 });
    const b = call('reins_chat', { op: 'wait', timeoutMs: 3000 });
    await sleep(100);
    h.emit('chat', person(1, 'one'));
    const [ra, rb] = await Promise.all([a, b]);
    expect([...ra.chat!.messages, ...rb.chat!.messages].map((m) => m.id)).toEqual([1]);
    expect([ra.text, rb.text].filter((t) => t === 'no new messages')).toHaveLength(1);
  });

  it('a claim is good once, and for the messages it was given for; without one nothing is taken', async () => {
    const { h, file, call } = await session();
    h.emit('chat', person(1, 'one'));
    const raw = (body: unknown, path = '/take') =>
      fetch(`http://127.0.0.1:${file.port}${path}`, { method: 'POST', headers: { authorization: `Bearer ${file.secret}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const shown = (await (await raw({ tool: 'reins_chat', args: { op: 'wait', timeoutMs: 0 } }, '/call')).json()) as ToolAnswer;
    expect(shown.chat!.messages.map((m) => m.id)).toEqual([1]);
    // Another message comes before the caller takes: it is not part of what was shown.
    h.emit('chat', person(2, 'two'));
    expect((await raw({ claim: 'not-a-claim' })).status).toBe(409);
    expect((await raw({})).status).toBe(409);
    const taken = (await (await raw({ claim: shown.claim })).json()) as ToolAnswer;
    expect(taken.chat!.messages.map((m) => m.id)).toEqual([1]);
    expect((await raw({ claim: shown.claim })).status).toBe(409);
    expect((await call('reins_chat', { op: 'wait', timeoutMs: 0 })).chat!.messages.map((m) => m.id)).toEqual([2]);
    // The secret is asked for here as everywhere.
    expect((await fetch(`http://127.0.0.1:${file.port}/take`, { method: 'POST', body: '{}' })).status).toBe(401);
  });

  it('what was shown and not taken used up no notice: the answer that takes the messages carries them', async () => {
    const { h, file, call } = await session();
    h.emit('user', { kind: 'level', level: 'auto' });
    h.emit('chat', person(1, 'one'));
    const w = rawWait(file, 0);
    await sleep(200);
    w.req.destroy();
    const shown = JSON.parse(w.answer()) as ToolAnswer;
    expect(shown.text.split('\n').filter((l) => l.startsWith('[reins]'))).toEqual([]);
    const next = await call('reins_chat', { op: 'wait', timeoutMs: 0 });
    expect(next.text.split('\n')[0]).toBe('[reins] the person set your permission level on surface s1 to auto (actions run without asking the person, except dangerous ones)');
    expect(next.chat!.messages.map((m) => m.id)).toEqual([1]);
  });

  it('a model that calls the tool over MCP is handed the messages at once, as before: the two steps are the session\'s', async () => {
    const h = new Handle();
    const server = createReinsMcpServer({ connect: async () => hubOf(h), chatMeta: true });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 't', version: '0' });
    await Promise.all([server.connect(a), client.connect(b)]);
    closers.push(async () => {
      await client.close();
      await server.close();
    });
    const call = async (args: Record<string, unknown>, meta?: Record<string, unknown>) => {
      const r = (await client.callTool({ name: 'reins_chat', arguments: args, ...(meta !== undefined && { _meta: meta }) })) as { content: Array<{ text: string }>; _meta?: Record<string, { messages: ChatMessage[] }> };
      return { text: r.content[0]!.text, ids: (r._meta?.['reins/chat']?.messages ?? []).map((m) => m.id) };
    };
    await client.callTool({ name: 'reins_attach', arguments: { surface: 's1' } });
    for (const id of [1, 2, 3]) h.emit('chat', person(id, `m${id}`));
    expect((await call({ op: 'wait', timeoutMs: 0, max: 1 })).ids).toEqual([1]);
    // Held: shown, and still there.
    expect((await call({ op: 'wait', timeoutMs: 0 }, { [CHAT_HOLD_KEY]: true })).ids).toEqual([2, 3]);
    expect((await call({ op: 'wait', timeoutMs: 0 }, { [CHAT_HOLD_KEY]: true })).ids).toEqual([2, 3]);
    // Taken by name: exactly those, when they still wait.
    expect((await call({ op: 'wait', timeoutMs: 0 }, { [CHAT_TAKE_KEY]: [3, 99] })).ids).toEqual([3]);
    expect((await call({ op: 'wait', timeoutMs: 0 }, { [CHAT_TAKE_KEY]: [3] })).text.split('\n').at(-1)).toBe('no new messages');
    expect((await call({ op: 'wait', timeoutMs: 0 })).ids).toEqual([2]);
  });
});

describe('review round 2, F12: wait hands over as many messages as were asked for', () => {
  it('max: 1 takes the oldest and leaves the rest waiting; max: 0 takes nothing and says how many wait', async () => {
    const { h, call } = await session();
    for (const m of [person(1, 'first question'), agent(2, 'chatter'), person(3, 'third question')]) h.emit('chat', m);
    const look = await call('reins_chat', { op: 'wait', timeoutMs: 0, max: 0 });
    expect(look.text.split('\n').at(-1)).toBe('3 waiting');
    expect(look.chat).toMatchObject({ surface: 's1', origin: ORIGIN, verified: true, messages: [] });
    expect((await call('reins_chat', { op: 'wait', timeoutMs: 0, max: 1 })).chat!.messages.map((m) => m.id)).toEqual([1]);
    const second = await call('reins_chat', { op: 'wait', timeoutMs: 0, max: 1 });
    expect(second.chat!.messages.map((m) => m.id)).toEqual([2]);
    // What is left is still announced, with the answer that left it.
    expect(second.text.split('\n')[0]).toBe('[reins] the person sent 1 chat message on surface s1: call reins_chat with op wait to read it');
    expect((await call('reins_chat', { op: 'wait', timeoutMs: 0 })).chat!.messages.map((m) => m.id)).toEqual([3]);
    expect((await call('reins_chat', { op: 'wait', timeoutMs: 0, max: 0 })).text).toBe('no new messages');
  });
});

describe('review round 2, F12: asked in private, answered in private, whatever a read shows afterwards', () => {
  it('a read that brings up an older message to everyone does not undo a private question that came after it', async () => {
    const { h, call } = await session();
    // The person said something to everyone, then asked this agent alone.
    h.transcript = [person(1, 'hello all'), person(2, 'what is my balance? (just to you)', { to: 'a1' })];
    for (const m of h.transcript) h.emit('chat', m);
    await call('reins_chat', { op: 'wait', timeoutMs: 0 });
    // A look at the start of the room: one old message.
    const old = await call('reins_chat', { op: 'read', since: 0, max: 1 });
    expect(old.chat!.messages.map((m) => m.id)).toEqual([1]);
    const said = await call('reins_chat', { op: 'say', text: 'Your balance is 1,204.50' });
    expect(h.said.at(-1)).toEqual({ text: 'Your balance is 1,204.50', to: 'person' });
    expect(said.text).toBe('said #101 to the person alone: their last message was to you only (pass to: "everyone" to tell the other agents too)');
    // A later message to everyone does change it: that is the person's last word now.
    h.emit('chat', person(3, 'and tell everyone the opening hours'));
    await call('reins_chat', { op: 'wait', timeoutMs: 0 });
    await call('reins_chat', { op: 'say', text: 'Nine to five.' });
    expect(h.said.at(-1)).toEqual({ text: 'Nine to five.' });
    // And a read that shows a newer private message sets it, as a wait does.
    h.transcript.push(person(3, 'and tell everyone the opening hours'), person(4, 'one more thing, between us', { to: 'a1' }));
    await call('reins_chat', { op: 'read', max: 1 });
    await call('reins_chat', { op: 'say', text: 'Yes?' });
    expect(h.said.at(-1)).toEqual({ text: 'Yes?', to: 'person' });
  });
});
