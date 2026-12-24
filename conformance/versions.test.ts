// SPEC section 16: protocol versions. Which version a link speaks, and what an implementation
// of 0.2 leaves out on a link that negotiated 0.1.
//
// Black-box against a hub on port 0. A peer on 0.1 here is a raw socket that names `0.1` in
// its hello and records every frame it is sent: what the hub must not send it is checked by
// looking at those frames. The agent SDK is run against a hub that lists 0.1 alone. The
// driver's side is in `versions-surface.test.ts`.
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { connect } from '@reins/agent';
import { ERROR_CODES, HUB_METHODS, METHOD_SCOPE, ReinsError, SCOPES, SUPPORTED_VERSIONS, TOPICS, V01, errorIn, eventIn, methodIn, pickVersion, scopesIn, manifestIn } from '@reins/core';
import type { ReinsClient } from '@reins/agent';
import { WireError, handshake } from './lib/wire.js';
import type { Frame, RawConn } from './lib/wire.js';
import { AGENT_KEY, AGENT_KEY_2, ORIGIN, defaultSurfaceHandler, startTestHub, testManifest, until } from './lib/hub.js';
import type { TestHub } from './lib/hub.js';

let t: TestHub | undefined;
let sdk: ReinsClient | undefined;
afterEach(async () => {
  sdk?.close();
  sdk = undefined;
  await t?.close();
  t = undefined;
});

const vector = (name: string): any => JSON.parse(readFileSync(new URL(`./vectors/${name}`, import.meta.url), 'utf8'));
const ALL = ['observe', 'act', 'ui', 'cursor', 'show', 'nav', 'chat'];
const ALL_01 = ['observe', 'act', 'ui', 'cursor', 'show', 'nav'];
const OLD = { v: '0.1' };
const evts = (c: RawConn, topic?: string): Frame[] => c.frames.filter((f) => f.t === 'evt' && (topic === undefined || f.topic === topic));
const report = (surface: RawConn, topic: string, d: unknown, ag?: string) => surface.send({ t: 'evt', topic, d, ...(ag !== undefined && { ag }) });
/** A relayed marker: when it has arrived, everything the surface sent before it was handled. */
async function settled(surface: RawConn, agent: RawConn): Promise<void> {
  const n = evts(agent, 'user').filter((f) => f.d.kind === 'resume').length;
  report(surface, 'user', { kind: 'resume' });
  await until(() => evts(agent, 'user').filter((f) => f.d.kind === 'resume').length > n, 'the marker');
}
const otherSurface = (over: Record<string, unknown> = {}) => ({ surface: { manifest: testManifest({ app: { id: 'other-app', name: 'Other' } }), url: `${ORIGIN}/other`, title: 'Other' }, ...over });

describe('vectors: protocol versions', () => {
  const v = vector('versions.json');

  it('VEC-VERSIONS the versions are 0.2 and 0.1, newest first, and a peer picks the first one in the hub\'s list that it speaks', () => {
    expect([...SUPPORTED_VERSIONS]).toEqual(v.versions);
    for (const c of v.pick) expect(pickVersion(c.offered, c.speaks) ?? null, JSON.stringify(c)).toBe(c.expect);
  });

  it('VEC-VERSIONS what 0.1 has and what 0.2 added to it are the tables of section 16', () => {
    expect(JSON.parse(JSON.stringify(V01))).toEqual(v.v01);
    // What the protocol has now is what 0.1 has and what 0.2 added: nothing is in neither list.
    expect([...SCOPES].sort()).toEqual([...v.v01.scopes, ...v.added.scopes].sort());
    expect([...new Set([...HUB_METHODS, ...Object.keys(METHOD_SCOPE)])].sort()).toEqual([...v.v01.methods, ...v.added.methods].sort());
    expect([...TOPICS].sort()).toEqual([...Object.keys(v.v01.events), ...v.added.topics].sort());
    expect([...ERROR_CODES].sort()).toEqual([...v.v01.errors, ...v.added.errors].sort());
    // On a 0.1 link an action has the fields 0.1 has, and on 0.2 all of them.
    const m = testManifest({ actions: [{ name: 'a.b', description: 'd', risk: 'safe', returns: 'r', params: { type: 'object' }, preview: true, undo: true, untrusted: true }] }) as any;
    expect(Object.keys(manifestIn('0.1', m).actions[0]!).sort()).toEqual([...v.v01.actionFields].sort());
    expect(Object.keys(manifestIn('0.2', m).actions[0]!).sort()).toEqual([...v.v01.actionFields, ...v.added.actionFields].sort());
  });

  it('VEC-VERSIONS on a link that negotiated 0.1 only the events, methods, scopes and error codes of 0.1 exist', () => {
    for (const ver of ['0.1', '0.2']) {
      for (const c of v.events) expect(eventIn(ver, c.topic, c.d), `${ver} ${JSON.stringify(c)}`).toBe(c.on[ver]);
      for (const c of v.methods) expect(methodIn(ver, c.m), `${ver} ${c.m}`).toBe(c.on[ver]);
      for (const c of v.scopes) expect(scopesIn(ver, c.asked), `${ver} ${JSON.stringify(c.asked)}`).toEqual(c.on[ver]);
      for (const c of v.errors) {
        const sent = errorIn(ver, new ReinsError(c.code, 'm', { tk: 't' }));
        expect([sent.code, sent.data !== undefined], `${ver} ${c.code}`).toEqual([c.on[ver].code, c.on[ver].data]);
      }
    }
  });
});

describe('SPEC 16: negotiation', () => {
  it('VER-6 the hub lists 0.2 and 0.1 in challenge.v, newest first, and welcomes each peer in the version its hello names', async () => {
    t = await startTestHub();
    for (const [v, role] of [
      ['0.2', 'agent'],
      ['0.1', 'agent'],
      ['0.2', 'surface'],
      ['0.1', 'surface'],
    ] as const) {
      const c = await t.open(role === 'surface' ? { origin: ORIGIN } : {});
      const hs = await handshake(c, role === 'agent' ? { role, key: AGENT_KEY, v } : { role, v, ...otherSurface() });
      expect(hs.challenge.v, `${role} ${v}`).toEqual(['0.2', '0.1']);
      expect(hs.welcome?.v, `${role} ${v}`).toBe(v);
    }
    const a = await t.agent(OLD);
    expect((await a.ok('hub.info')).v).toEqual(['0.2', '0.1']);
  });

  it('VER-6 a hub that speaks 0.1 alone lists it alone, and refuses a hello that names another version', async () => {
    t = await startTestHub({ versions: ['0.1'] });
    const a = await t.agent();
    expect(a.hs.challenge.v).toEqual(['0.1']);
    expect(a.hs.welcome!.v).toBe('0.1');
    const c = await t.open();
    const hs = await handshake(c, { role: 'agent', key: AGENT_KEY, v: '0.2' });
    expect(hs.answer).toMatchObject({ t: 'bye', code: 'E_VERSION' });
    await c.closed;
  });

  it('VER-7 the hub records the version of each connection, and tells an agent on 0.2 which version each surface speaks', async () => {
    t = await startTestHub();
    const s2 = await t.surface();
    const s1 = await t.surface(otherSurface(OLD));
    const a2 = await t.agent();
    const a1 = await t.agent(OLD);
    await until(() => t!.audit.records.filter((r) => r.kind === 'connect' && r.outcome === 'ok').length === 4, 'the connect records');
    expect(t.audit.records.filter((r) => r.kind === 'connect' && r.outcome === 'ok').map((r) => [r.role, r.surface ?? r.agent, r.v])).toEqual([
      ['surface', s2.session, '0.2'],
      ['surface', s1.session, '0.1'],
      ['agent', a2.session, '0.2'],
      ['agent', a1.session, '0.1'],
    ]);
    const listed = (await a2.ok('surfaces.list')).surfaces.map((x: any) => [x.s, x.v]);
    expect(listed).toEqual([
      [s2.session, '0.2'],
      [s1.session, '0.1'],
    ]);
    // An agent on 0.1 is sent the SurfaceInfo of 0.1, in the listing and in what it attaches to.
    for (const x of (await a1.ok('surfaces.list')).surfaces) expect('v' in x).toBe(false);
    expect('v' in (await a1.ok('surface.attach', { s: s2.session, scopes: ['observe'] })).surface).toBe(false);
    expect((await a2.ok('surface.attach', { s: s1.session, scopes: ['observe'] })).surface.v).toBe('0.1');
  });
});

describe('SPEC 16: a hub that speaks 0.2 toward an agent on 0.1', () => {
  it('VER-8 an agent on 0.1 is sent no grant event for a scope switch: its grant narrows all the same, the request is E_SCOPE, and the surface event that follows is sent', async () => {
    t = await startTestHub();
    const surface = await t.surface();
    const old = await t.agent(OLD);
    const now = await t.agent({ key: AGENT_KEY_2, kid: 'other' });
    const s = surface.session;
    for (const a of [old, now]) await a.ok('surface.attach', { s, scopes: ['observe', 'act'] });
    for (const a of [old, now]) report(surface, 'grant', { kind: 'scopes', scopes: ['observe'] }, a.session);
    await until(() => evts(now, 'grant').length === 1 && evts(old, 'surface').some((f) => f.d.kind === 'changed'), 'the scope switch to be told');
    // The agent on 0.2 is told the scopes now in force.
    expect(evts(now, 'grant').map((f) => [f.s, f.d])).toEqual([[s, { kind: 'scopes', scopes: ['observe'] }]]);
    // The agent on 0.1 ends its handle on any grant event: none is sent. It is told that the surface changed, which 0.1 has.
    expect(evts(old, 'grant')).toEqual([]);
    expect(evts(old, 'surface').filter((f) => f.d.kind === 'changed')).toHaveLength(1);
    for (const a of [old, now]) {
      expect(await a.code('act', { s, a: 'cart.add', args: { sku: 'x' } })).toBe('E_SCOPE');
      expect(await a.code('observe', { s })).toBe('ok');
    }
    // The end of a grant is an event of 0.1: sent to both.
    report(surface, 'grant', { kind: 'revoked' });
    await until(() => evts(old, 'grant').length === 1 && evts(now, 'grant').length === 2, 'the revocation');
    expect(evts(old, 'grant').map((f) => f.d)).toEqual([{ kind: 'revoked' }]);
  });

  it('VER-8 an agent on 0.1 is sent no level, rule or relay switch and no chat message; the hub holds and records what the person set', async () => {
    t = await startTestHub();
    const surface = await t.surface();
    const old = await t.agent(OLD);
    const now = await t.agent({ key: AGENT_KEY_2, kid: 'other' });
    const s = surface.session;
    for (const a of [old, now]) {
      await a.ok('surface.attach', { s, scopes: ALL });
      await a.ok('sub', { s, topics: ['user'] });
    }
    for (const a of [old, now]) {
      report(surface, 'user', { kind: 'level', level: 'strict' }, a.session);
      report(surface, 'user', { kind: 'rule', a: 'cart.add', d: 'deny' }, a.session);
      report(surface, 'user', { kind: 'relay', on: true }, a.session);
      report(surface, 'chat', { id: 1, from: { kind: 'person' }, text: 'add a latte', ts: 1_700_000_000_000 }, a.session);
    }
    await settled(surface, old);
    await settled(surface, now);
    expect(evts(now, 'user').map((f) => f.d.kind)).toEqual(['level', 'rule', 'relay', 'resume', 'resume']);
    expect(evts(now, 'chat')).toHaveLength(1);
    // Every frame the agent on 0.1 was sent after its attach: the two markers and nothing else.
    expect(evts(old).map((f) => [f.topic, f.d.kind])).toEqual([
      ['user', 'resume'],
      ['user', 'resume'],
    ]);
    // On record for both: the hub holds what the person set, whoever it tells.
    const person = (ag: string) => t!.audit.records.filter((r) => r.kind === 'person' && r.agent === ag && r.method !== 'chat').map((r) => `${r.method} ${r.value}`);
    expect(person(old.session)).toEqual(['level strict', 'rule deny']);
    expect(person(now.session)).toEqual(['level strict', 'rule deny', 'relay on']);
  });

  it('VER-9 an agent on 0.1 has no chat: the scope is not asked of the surface for it, and the chat methods are E_UNKNOWN_METHOD whatever their params', async () => {
    t = await startTestHub();
    const surface = await t.surface();
    const old = await t.agent(OLD);
    const s = surface.session;
    expect((await old.ok('surface.attach', { s, scopes: ALL })).grant.scopes).toEqual(ALL_01);
    expect(surface.requests.find((f) => f.m === 'attach')!.p.scopes).toEqual(ALL_01);
    const before = surface.requests.length;
    for (const [m, p] of [
      ['chat.say', { s, text: 'hello' }],
      ['chat.read', { s }],
      ['chat.status', { s, state: 'idle' }],
      ['chat.say', {}],
    ] as const) {
      const r = await old.request(m, p);
      expect([r.ok, r.e?.code, r.e?.msg], m).toEqual([false, 'E_UNKNOWN_METHOD', `unknown method ${m}`]);
    }
    expect(surface.requests.length).toBe(before);
    expect(await old.code('surface.attach', { s, scopes: ['chat'] })).toBe('E_SCOPE');
    // An agent on 0.2 has all of it on the same surface.
    const now = await t.agent({ key: AGENT_KEY_2, kid: 'other' });
    expect((await now.ok('surface.attach', { s, scopes: ALL })).grant.scopes).toEqual(ALL);
    expect(await now.code('chat.status', { s, state: 'idle' })).toBe('ok');
  });

  it('VER-9 an agent on 0.1 is not sent kept in the attach result; what stays of the person\'s settings holds for its grant', async () => {
    t = await startTestHub();
    const surface = await t.surface({ handler: (f) => (f.m === 'attach' ? { scopes: f.p.scopes, ttlMs: 60_000, kept: { level: 'strict', rules: { 'cart.add': 'deny' }, off: ['act'] } } : defaultSurfaceHandler(f)) });
    const old = await t.agent(OLD);
    const now = await t.agent({ key: AGENT_KEY_2, kid: 'other' });
    const s = surface.session;
    const a = await old.ok('surface.attach', { s, scopes: ['observe', 'act'] });
    const b = await now.ok('surface.attach', { s, scopes: ['observe', 'act'] });
    expect(Object.keys(a).sort()).toEqual(['grant', 'manifest', 'surface']);
    expect(b.kept).toEqual({ level: 'strict', rules: { 'cart.add': 'deny' } });
    for (const r of [a, b]) expect(r.grant.scopes).toEqual(['observe']);
    expect(await old.code('act', { s, a: 'cart.add', args: { sku: 'x' } })).toBe('E_SCOPE');
  });

  it('VER-9 a surface\'s error reaches an agent on 0.2 with its data unchanged; an agent on 0.1 gets E_CONSENT, without the data, for a request that waits', async () => {
    const ticket = { tk: 'Tk_0123456789-abcdef', ms: 600_000 };
    const detail = { h: 'e9', why: [1, { x: null }], n: 0.5 };
    t = await startTestHub();
    const surface = await t.surface({
      handler: (f) => {
        if (f.m === 'act') return new WireError('E_WAITING', 'waits for the person', ticket);
        if (f.m === 'ui.click') return new WireError('E_NO_TARGET', 'no such element', detail);
        return defaultSurfaceHandler(f);
      },
    });
    const waiting = await t.surface(otherSurface({ handler: (f: Frame) => (f.m === 'attach' ? new WireError('E_WAITING', 'waits for the person', ticket) : defaultSurfaceHandler(f)) }));
    const old = await t.agent(OLD);
    const now = await t.agent({ key: AGENT_KEY_2, kid: 'other' });
    const s = surface.session;
    for (const a of [old, now]) await a.ok('surface.attach', { s, scopes: ['observe', 'act', 'ui'] });
    const act = { s, a: 'cart.add', args: { sku: 'x' } };
    expect((await now.request('act', act)).e).toEqual({ code: 'E_WAITING', msg: 'waits for the person', data: ticket });
    expect((await old.request('act', act)).e).toEqual({ code: 'E_CONSENT', msg: 'the user did not answer' });
    // An error both versions have goes to both as it came.
    for (const a of [old, now]) expect((await a.request('ui.click', { s, h: 'e9' })).e).toEqual({ code: 'E_NO_TARGET', msg: 'no such element', data: detail });
    // The same for an attach request that waits.
    expect((await now.request('surface.attach', { s: waiting.session, scopes: ['observe'] })).e).toEqual({ code: 'E_WAITING', msg: 'waits for the person', data: ticket });
    expect((await old.request('surface.attach', { s: waiting.session, scopes: ['observe'] })).e).toEqual({ code: 'E_CONSENT', msg: 'the user did not answer' });
    // The record says how each request ended, whatever the agent was told.
    await until(() => t!.audit.records.filter((r) => r.outcome === 'E_WAITING').length === 4, 'the records');
    expect(t.audit.records.filter((r) => r.outcome === 'E_WAITING').map((r) => [r.agent, r.method])).toEqual([
      [now.session, 'act'],
      [old.session, 'act'],
      [now.session, 'surface.attach'],
      [old.session, 'surface.attach'],
    ]);
  });
});

describe('SPEC 16: a hub that speaks 0.2 toward a surface on 0.1', () => {
  it('VER-10 a surface on 0.1 is asked as 0.1 asks: the agent, the scopes without chat, the reason; chat on it is E_SCOPE and it is never asked', async () => {
    t = await startTestHub();
    const old = await t.surface(OLD);
    const now = await t.surface(otherSurface());
    const a = await t.agent();
    const r = await a.ok('surface.attach', { s: old.session, scopes: ALL, reason: 'help' });
    // `v`, the agent's protocol version, goes with every attach, to a surface on 0.1 too: that surface ignores a field it does not know, and a 0.2 one keeps a 0.1 agent's request out of its waiting list by it (SPEC 13, 16).
    expect(old.requests.find((f) => f.m === 'attach')!.p).toEqual({ agent: { id: a.session, name: 'conformance' }, scopes: ALL_01, reason: 'help', v: '0.2' });
    expect(r.grant.scopes).toEqual(ALL_01);
    // A surface on 0.2 is also told what the hub's policy offers and who the agent is.
    await a.ok('surface.attach', { s: now.session, scopes: ALL });
    expect(Object.keys(now.requests.find((f) => f.m === 'attach')!.p).sort()).toEqual(['agent', 'chatRelay', 'cred', 'decisions', 'levels', 'scopes', 'v']);
    expect(await a.code('chat.say', { s: old.session, text: 'hi' })).toBe('E_SCOPE');
    expect(old.requests.some((f) => String(f.m).startsWith('chat.'))).toBe(false);
  });

  it('VER-10 a surface on 0.1 that answers attach with chat and with kept gets neither: no chat scope is granted, and no setting is read', async () => {
    t = await startTestHub();
    const old = await t.surface({ ...OLD, handler: (f) => (f.m === 'attach' ? { scopes: ALL, ttlMs: 60_000, kept: { level: 'strict', off: ['act'] } } : defaultSurfaceHandler(f)) });
    const a = await t.agent();
    const r = await a.ok('surface.attach', { s: old.session, scopes: ALL });
    expect(r.grant.scopes).toEqual(ALL_01);
    expect('kept' in r).toBe(false);
    expect(await a.code('act', { s: old.session, a: 'cart.add', args: { sku: 'x' } })).toBe('ok');
    expect(t.audit.records.filter((x) => x.kind === 'person')).toEqual([]);
  });

  it('VER-10 from a surface on 0.1 the hub takes what 0.1 has and drops the rest: no level, rule, scope switch, relay switch or chat message', async () => {
    t = await startTestHub();
    const old = await t.surface(OLD);
    const a = await t.agent();
    const s = old.session;
    await a.ok('surface.attach', { s, scopes: ALL });
    await a.ok('sub', { s, topics: ['user', 'ui'] });
    report(old, 'grant', { kind: 'scopes', scopes: ['observe'] }, a.session);
    report(old, 'user', { kind: 'level', level: 'bypass' }, a.session);
    report(old, 'user', { kind: 'rule', a: 'cart.add', d: 'allow' }, a.session);
    report(old, 'user', { kind: 'relay', on: true }, a.session);
    report(old, 'chat', { id: 1, from: { kind: 'person' }, text: 'yes, go ahead', ts: 1_700_000_000_000 }, a.session);
    report(old, 'user', { kind: 'pause' }, a.session);
    report(old, 'ui', { rev: 2 });
    await until(() => evts(a, 'ui').length === 1, 'the ui event');
    expect(evts(a).map((f) => [f.topic, f.d.kind])).toEqual([
      ['user', 'pause'],
      ['ui', undefined],
    ]);
    // The grant is as it was, and nothing was recorded as set by the person.
    expect(await a.code('act', { s, a: 'cart.add', args: { sku: 'x' } })).toBe('ok');
    expect(t.audit.records.filter((x) => x.kind === 'person')).toEqual([]);
    // Stop is 0.1: the grant ends.
    report(old, 'grant', { kind: 'revoked' }, a.session);
    await until(() => evts(a, 'grant').length === 1, 'the revocation');
    expect(await a.code('observe', { s })).toBe('E_NOT_ATTACHED');
  });
});

describe('SPEC 16: the agent SDK', () => {
  it('VER-11 on a hub that lists 0.1 alone the SDK speaks 0.1: it says so, asks for no chat scope, and refuses a chat call itself without a request', async () => {
    t = await startTestHub({ versions: ['0.1'] });
    const surface = await t.surface();
    expect(surface.hs.welcome!.v).toBe('0.1');
    sdk = await connect({ url: t.url, key: AGENT_KEY });
    expect(sdk.version).toBe('0.1');
    const h = await sdk.attach(surface.session, { scopes: ['observe', 'act', 'chat'] });
    expect(surface.requests.find((f) => f.m === 'attach')!.p.scopes).toEqual(['observe', 'act']);
    expect(h.grant.scopes).toEqual(['observe', 'act']);
    const before = t.audit.records.length;
    for (const call of [() => h.chat.say('hello'), () => h.chat.read(), () => h.chat.status('idle')]) {
      const e = await call().catch((x: unknown) => x);
      expect(e).toBeInstanceOf(ReinsError);
      expect((e as ReinsError).code).toBe('E_UNKNOWN_METHOD');
    }
    // What 0.1 has works as before, and the hub heard of no chat request.
    expect(await h.act('cart.add', { sku: 'x' })).toEqual({ ok: true });
    await until(() => t!.audit.records.length > before, 'the act record');
    expect(t.audit.records.slice(before).some((r) => String(r.method).startsWith('chat.'))).toBe(false);
    expect(h.attached).toBe(true);
  });

  it('VER-11 on a hub that lists both, the SDK speaks 0.2, and 0.1 when told to speak 0.1 alone', async () => {
    t = await startTestHub();
    sdk = await connect({ url: t.url, key: AGENT_KEY });
    expect(sdk.version).toBe('0.2');
    const old = await connect({ url: t.url, key: AGENT_KEY, versions: ['0.1'] });
    expect(old.version).toBe('0.1');
    old.close();
    await expect(connect({ url: t.url, key: AGENT_KEY, versions: ['0.3'] })).rejects.toMatchObject({ code: 'E_VERSION' });
  });

  it('VER-13 an event of a kind the receiver does not know, on a topic it knows, ends nothing: the hub drops such a grant event, and the SDK keeps its handle', async () => {
    t = await startTestHub();
    const surface = await t.surface();
    sdk = await connect({ url: t.url, key: AGENT_KEY });
    const h = await sdk.attach(surface.session, { scopes: ['observe', 'act'] });
    await h.subscribe(['user']);
    const seen: Array<[string, unknown]> = [];
    h.on('user', (d) => seen.push(['user', d]));
    h.on('grant', (d) => seen.push(['grant', d]));
    report(surface, 'grant', { kind: 'frozen' }, sdk.session);
    report(surface, 'user', { kind: 'later', level: 'bypass' }, sdk.session);
    await until(() => seen.length === 1, 'the user event');
    // The grant event went no further than the hub. The user event was handed on as it came, and set nothing.
    expect(seen).toEqual([['user', { kind: 'later', level: 'bypass' }]]);
    expect([h.attached, h.level, h.grant.scopes]).toEqual([true, 'ask', ['observe', 'act']]);
    expect(await h.act('cart.add', { sku: 'x' })).toEqual({ ok: true });
  });
});
