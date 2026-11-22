// Requests that wait for the person (SPEC 6), as the SDK carries them: the E_WAITING a hub
// relays, the answer the hub relays, and the request repeated with its ticket.
import { describe, expect, it } from 'vitest';
import { ReinsError, WaitingError } from '@reins/core';
import { connect } from '../src/index.js';
import type { ReinsClient, SurfaceHandle } from '../src/index.js';
import { FakeHub, KEY, defaultRespond, tick } from './fakehub.js';

const WAIT = 600_000;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** A hub whose surface puts every `act` without a ticket, and (when told) every attach, on its waiting list. */
function waitingHub(opts: { attach?: boolean; tk?: string; attachTk?: string; ms?: number } = {}): FakeHub {
  return new FakeHub({
    respond: (m, p) => {
      if (m === 'act') {
        // One ticket per request, as a surface gives them: here by the sku asked for.
        if (p.tk === undefined) throw new ReinsError('E_WAITING', 'waits for the person', { tk: opts.tk ?? ((p.args as { sku?: string } | undefined)?.sku === 'mocha' ? 'T2' : 'T1'), ms: opts.ms ?? WAIT });
        return { result: { ran: p.a, args: p.args, tk: p.tk }, rev: 1 };
      }
      if (m === 'surface.attach' && opts.attach && p.tk === undefined) throw new ReinsError('E_WAITING', 'waits for the person', { tk: opts.attachTk ?? 'A1', ms: opts.ms ?? WAIT });
      return defaultRespond(m, p);
    },
  });
}

async function attached(hub: FakeHub): Promise<{ client: ReinsClient; h: SurfaceHandle }> {
  const client = await connect({ link: hub.link, key: KEY, name: 'tester' });
  await hub.ready;
  const h = await client.attach('s1', { scopes: ['observe', 'act'] });
  return { client, h };
}
const acts = (hub: FakeHub) => hub.received.filter((r) => r.m === 'act').map((r) => r.p);
const sent = async (hub: FakeHub, n: number) => {
  for (let i = 0; i < 200 && acts(hub).length < n; i++) await tick(5);
};

describe('a request that waits', () => {
  it('with wait: false is a WaitingError at once: its ticket, time and action, and the error code and data of the wire; the handle lists it', async () => {
    const hub = waitingHub();
    const { client, h } = await attached(hub);
    const before = Date.now();
    const e = await h.act('cart.add', { sku: 'latte' }, { wait: false }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(WaitingError);
    expect(e).toBeInstanceOf(ReinsError);
    const w = e as WaitingError;
    expect([w.code, w.ticket, w.ms, w.action, w.data, w.message]).toEqual(['E_WAITING', 'T1', WAIT, 'cart.add', { tk: 'T1', ms: WAIT }, 'waits for the person']);
    expect(acts(hub)).toEqual([{ s: 's1', a: 'cart.add', args: { sku: 'latte' } }]);
    const list = h.waiting();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ ticket: 'T1', action: 'cart.add' });
    expect(list[0]!.until).toBeGreaterThanOrEqual(before + WAIT);
    expect('answer' in list[0]!).toBe(false);
    expect(h.attached).toBe(true);
    client.close();
  });

  it('by default waits for the person\'s answer and, once allowed, repeats the request with the ticket: the caller gets the result', async () => {
    const hub = waitingHub();
    const { client, h } = await attached(hub);
    const answers: unknown[] = [];
    h.on('answer', (d) => answers.push(d));
    const p = h.act('cart.add', { sku: 'latte' });
    await sent(hub, 1);
    expect(h.waiting().map((x) => x.ticket)).toEqual(['T1']);
    hub.event('user', { kind: 'answer', tk: 'T1', answer: 'allow', a: 'cart.add' }, 's1');
    expect(await p).toEqual({ ran: 'cart.add', args: { sku: 'latte' }, tk: 'T1' });
    expect(acts(hub)).toEqual([
      { s: 's1', a: 'cart.add', args: { sku: 'latte' } },
      { s: 's1', a: 'cart.add', args: { sku: 'latte' }, tk: 'T1' },
    ]);
    expect(answers).toEqual([{ kind: 'answer', tk: 'T1', answer: 'allow', a: 'cart.add' }]);
    expect(h.waiting()).toEqual([]);
    client.close();
  });

  it('a refusal, or no answer in time, ends the call with E_CONSENT and says which', async () => {
    for (const [answer, msg] of [
      ['deny', 'the person declined'],
      ['expired', 'the person did not answer in time'],
    ] as const) {
      const hub = waitingHub();
      const { client, h } = await attached(hub);
      const p = h.act('cart.add', { sku: 'latte' });
      await sent(hub, 1);
      hub.event('user', { kind: 'answer', tk: 'T1', answer, a: 'cart.add' }, 's1');
      const e = (await p.catch((x: unknown) => x)) as ReinsError;
      expect([e.code, e.message]).toEqual(['E_CONSENT', msg]);
      expect(acts(hub)).toHaveLength(1);
      expect(h.waiting()).toEqual([]);
      client.close();
    }
  });

  it('a wait given in ms ends with the WaitingError when no answer came by then, with the time the request has left; the same request later is the repeat once allowed', async () => {
    const hub = waitingHub();
    const { client, h } = await attached(hub);
    const e = (await h.act('cart.add', { sku: 'latte' }, { wait: 40 }).catch((x: unknown) => x)) as WaitingError;
    expect(e).toBeInstanceOf(WaitingError);
    expect(e.ms).toBeLessThanOrEqual(WAIT);
    expect(e.ms).toBeGreaterThan(WAIT - 5000);
    expect(acts(hub)).toHaveLength(1);
    // The person allows it while the agent is doing something else.
    hub.event('user', { kind: 'answer', tk: 'T1', answer: 'allow', a: 'cart.add' }, 's1');
    await tick(10);
    expect(h.waiting()).toMatchObject([{ ticket: 'T1', answer: 'allow' }]);
    // Another request waits anew; the same one is the repeat, and goes with the ticket at once.
    const other = (await h.act('cart.add', { sku: 'mocha' }, { wait: false }).catch((x: unknown) => x)) as WaitingError;
    expect(other.ticket).toBe('T2');
    expect(acts(hub).at(-1)).toEqual({ s: 's1', a: 'cart.add', args: { sku: 'mocha' } });
    expect(await h.act('cart.add', { sku: 'latte' }, { wait: false })).toEqual({ ran: 'cart.add', args: { sku: 'latte' }, tk: 'T1' });
    expect(acts(hub).at(-1)).toEqual({ s: 's1', a: 'cart.add', args: { sku: 'latte' }, tk: 'T1' });
    // Used: a third call of the same request waits again.
    expect((await h.act('cart.add', { sku: 'latte' }, { wait: false }).catch((x: unknown) => x)) instanceof WaitingError).toBe(true);
    client.close();
  });

  it('an attach request waits the same way, before any handle exists: the client lists it, tells the answer, and repeats the attach with the ticket', async () => {
    const hub = waitingHub({ attach: true });
    const client = await connect({ link: hub.link, key: KEY });
    await hub.ready;
    const answers: unknown[] = [];
    client.on('answer', (d) => answers.push(d));
    const e = (await client.attach('s1', { scopes: ['observe', 'act'], wait: false }).catch((x: unknown) => x)) as WaitingError;
    expect(e).toBeInstanceOf(WaitingError);
    expect([e.ticket, e.action]).toEqual(['A1', undefined]);
    expect(client.waiting()).toMatchObject([{ s: 's1', ticket: 'A1' }]);
    hub.event('user', { kind: 'answer', tk: 'A1', answer: 'allow' }, 's1');
    await tick(10);
    expect(answers).toEqual([{ s: 's1', kind: 'answer', tk: 'A1', answer: 'allow' }]);
    const h = await client.attach('s1', { scopes: ['observe', 'act'] });
    expect(h.attached).toBe(true);
    expect(hub.received.filter((r) => r.m === 'surface.attach').map((r) => r.p.tk)).toEqual([undefined, 'A1']);
    expect(client.waiting()).toEqual([]);
    // Waiting by default: the attach resolves once the person allows it.
    const p = client.attach('s1', { scopes: ['observe'] });
    for (let i = 0; i < 100 && hub.received.filter((r) => r.m === 'surface.attach').length < 3; i++) await tick(5);
    hub.event('user', { kind: 'answer', tk: 'A1', answer: 'allow' }, 's1');
    expect((await p).grant.scopes).toEqual(['observe']);
    client.close();
  });

  it('a grant that ends while the request waits ends the wait with E_NOT_ATTACHED; a closed connection ends a waiting attach the same way', async () => {
    const hub = waitingHub({ attach: true });
    const { client, h } = await attached(waitingHub());
    const p = h.act('cart.add', { sku: 'latte' });
    await sleep(20);
    (h as unknown as { deliver(topic: string, d: unknown): void }).deliver('grant', { kind: 'revoked' });
    expect(((await p.catch((x: unknown) => x)) as ReinsError).code).toBe('E_NOT_ATTACHED');
    expect(h.waiting()).toEqual([]);
    client.close();
    const c2 = await connect({ link: hub.link, key: KEY });
    await hub.ready;
    const q = c2.attach('s1', { scopes: ['observe'] });
    await sleep(20);
    c2.close();
    expect(((await q.catch((x: unknown) => x)) as ReinsError).code).toBe('E_NOT_ATTACHED');
  });

  it('an E_WAITING without a usable ticket is thrown as it came and waits for nothing', async () => {
    const hub = new FakeHub({
      respond: (m, p) => {
        if (m === 'act') throw new ReinsError('E_WAITING', 'no ticket here', { ms: 5 });
        return defaultRespond(m, p);
      },
    });
    const { client, h } = await attached(hub);
    const e = (await h.act('cart.add').catch((x: unknown) => x)) as ReinsError;
    expect(e).toBeInstanceOf(ReinsError);
    expect(e).not.toBeInstanceOf(WaitingError);
    expect([e.code, e.data]).toEqual(['E_WAITING', { ms: 5 }]);
    expect(h.waiting()).toEqual([]);
    client.close();
  });
});
