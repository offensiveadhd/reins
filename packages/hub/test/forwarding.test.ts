import { afterEach, describe, expect, it, vi } from 'vitest';
import { ReinsError, manifestDigest } from '@reins/core';
import type { Broker } from '../src/broker.js';
import { KEY, KEY2, connectAgent, connectSurface, flush, makeBroker, manifest, rejectsWith, until } from './helpers.js';

let broker: Broker | undefined;
afterEach(() => {
  broker?.close();
  broker = undefined;
  vi.useRealTimers();
});

describe('act.preview', () => {
  const withPreview = () => {
    const m = manifest();
    for (const a of m.actions) a.preview = true;
    return m;
  };

  it('is held to the scope and the rate of act and to the hub policy, needs no approval, and is on record before it is forwarded', async () => {
    const t = 1_000_000;
    const made = makeBroker({ now: () => t, policy: { profile: 'open', actions: { 'order.submit': 'confirm', 'admin.refund': 'deny' }, rates: { act: 3 } } });
    broker = made.broker;
    let accepted = 0;
    const s = await connectSurface(broker, {
      manifest: withPreview(),
      handler: (m, p) => {
        if (m === 'attach') return { scopes: p.scopes, ttlMs: 3_600_000 };
        accepted = made.audit.records.filter((r) => r.method === m && r.outcome === 'accepted').length;
        return { preview: { summary: 'x' }, rev: 1 };
      },
    });
    const a = await connectAgent(broker);
    const b = await connectAgent(broker);
    await a.peer.request('surface.attach', { s: s.session, scopes: ['act'] });
    await b.peer.request('surface.attach', { s: s.session, scopes: ['observe'] });
    await rejectsWith(b.peer.request('act.preview', { s: s.session, a: 'order.submit' }), 'E_SCOPE');
    expect(await a.peer.request('act.preview', { s: s.session, a: 'order.submit', args: { n: 1 }, tk: 'x', dry: false })).toEqual({ preview: { summary: 'x' }, rev: 1 });
    expect(accepted).toBe(1);
    const sent = s.reqs.filter((r) => r.m === 'act.preview');
    expect(sent.map((r) => [r.p, r.frame.c])).toEqual([[{ a: 'order.submit', args: { n: 1 } }, undefined]]);
    await rejectsWith(a.peer.request('act.preview', { s: s.session, a: 'admin.refund' }), 'E_DENIED');
    await rejectsWith(a.peer.request('act.preview', { s: s.session }), 'E_BAD_ARGS');
    // The fourth in one second, counted with act.
    await rejectsWith(a.peer.request('act', { s: s.session, a: 'cart.add', args: { sku: 'x' } }), 'E_RATE');
    expect(s.reqs.filter((r) => r.m.startsWith('act'))).toHaveLength(1);
  });

  it('a 0.1 agent is given the manifest and the digest without the field, in the listing too; a 0.1 surface is not asked', async () => {
    ({ broker } = makeBroker());
    const s = await connectSurface(broker, { manifest: withPreview() });
    const s01 = await connectSurface(broker, { manifest: { ...withPreview(), app: { id: 'old', name: 'Old' } }, versions: ['0.1'] });
    const now = await connectAgent(broker);
    const old = await connectAgent(broker, { versions: ['0.1'] });
    const digest = async (x: typeof now) => (await x.peer.request<{ surfaces: Array<{ s: string; digest: string }> }>('surfaces.list', {})).surfaces.find((i) => i.s === s.session)!.digest;
    expect(await digest(now)).toBe(await manifestDigest(withPreview()));
    expect(await digest(old)).toBe(await manifestDigest(manifest()));
    const r = await old.peer.request<{ manifest: unknown }>('surface.attach', { s: s.session, scopes: ['act'] });
    expect(r.manifest).toEqual(manifest());
    await rejectsWith(old.peer.request('act.preview', { s: s.session, a: 'order.submit' }), 'E_UNKNOWN_METHOD');
    await now.peer.request('surface.attach', { s: s01.session, scopes: ['act'] });
    await rejectsWith(now.peer.request('act.preview', { s: s01.session, a: 'order.submit' }), 'E_UNKNOWN_METHOD');
    expect([...s.reqs, ...s01.reqs].some((x) => x.m === 'act.preview')).toBe(false);
  });
});

describe('undo', () => {
  const withUndo = () => {
    const m = manifest();
    for (const a of m.actions) if (a.name === 'cart.add') a.undo = true;
    return m;
  };
  const answering = (undo: unknown) => (m: string, p: any) => (m === 'attach' ? { scopes: p.scopes, ttlMs: 3_600_000 } : { result: 1, rev: 1, undo });
  const add = { a: 'cart.add', args: { sku: 'x' } };

  it('the result of act carries it, rebuilt; a malformed one is left out, and so is any on a 0.1 link', async () => {
    ({ broker } = makeBroker());
    const s = await connectSurface(broker, { manifest: withUndo(), handler: answering({ id: 'u1', ms: 30_000, more: 'x' }) });
    const bad = await connectSurface(broker, { manifest: { ...withUndo(), app: { id: 'bad', name: 'Bad' } }, handler: answering({ id: 'u 1', ms: 30_000 }) });
    const s01 = await connectSurface(broker, { manifest: { ...withUndo(), app: { id: 'old', name: 'Old' } }, handler: answering({ id: 'u1', ms: 30_000 }), versions: ['0.1'] });
    const a = await connectAgent(broker);
    const old = await connectAgent(broker, { versions: ['0.1'] });
    for (const x of [s, bad, s01]) await a.peer.request('surface.attach', { s: x.session, scopes: ['act'] });
    const r = await old.peer.request<{ manifest: unknown }>('surface.attach', { s: s.session, scopes: ['act'] });
    expect(r.manifest).toEqual(manifest());
    expect(await a.peer.request('act', { s: s.session, ...add })).toEqual({ result: 1, rev: 1, undo: { id: 'u1', ms: 30_000 } });
    expect(await a.peer.request('act', { s: bad.session, ...add })).toEqual({ result: 1, rev: 1 });
    expect(await a.peer.request('act', { s: s01.session, ...add })).toEqual({ result: 1, rev: 1 });
    expect(await old.peer.request('act', { s: s.session, ...add })).toEqual({ result: 1, rev: 1 });
  });

  it('the event reaches the agent it names, rebuilt and on record; a malformed one, one for another action or for no grant is dropped', async () => {
    const made = makeBroker();
    broker = made.broker;
    const s = await connectSurface(broker, { manifest: withUndo() });
    const a = await connectAgent(broker);
    const b = await connectAgent(broker);
    for (const x of [a, b]) await x.peer.request('surface.attach', { s: s.session, scopes: ['act'] });
    const good = { kind: 'undo', a: 'cart.add', id: 'u1' };
    for (const d of [{ ...good, id: 'u 1' }, { ...good, a: 7 }, { ...good, a: 'order.submit' }, { ...good, a: 'no.such' }, { kind: 'undo' }]) s.peer.event('user', d, { ag: a.session });
    s.peer.event('user', good);
    s.peer.event('user', good, { ag: 'a99' });
    s.peer.event('user', { ...good, text: 'page words' }, { ag: a.session });
    const got = (x: typeof a) => x.events.filter((e) => e.topic === 'user').map((e) => e.d);
    await until(() => got(a).length > 0);
    await flush();
    expect(got(a)).toEqual([good]);
    expect(got(b)).toEqual([]);
    const recs = made.audit.records.filter((r) => r.method === 'undo');
    expect(recs.map((r) => [r.kind, r.outcome, r.action, r.agent, r.surface])).toEqual([['person', 'undone', 'cart.add', a.session, s.session]]);
  });
});

describe('a grant that a tripwire ended', () => {
  const grants = (x: { events: { topic: string; d?: unknown }[] }) => x.events.filter((e) => e.topic === 'grant').map((e) => e.d);

  it('the record and the agent get the reason; any other word is a plain revoke, and one without an agent is no tripwire', async () => {
    const made = makeBroker();
    broker = made.broker;
    const s = await connectSurface(broker);
    const agents = [await connectAgent(broker), await connectAgent(broker), await connectAgent(broker)];
    for (const x of agents) await x.peer.request('surface.attach', { s: s.session, scopes: ['act'] });
    const [a, b, c] = agents as [(typeof agents)[0], (typeof agents)[0], (typeof agents)[0]];
    s.peer.event('grant', { kind: 'revoked', why: 'tripwire', text: 'page words' }, { ag: a.session });
    s.peer.event('grant', { kind: 'revoked', why: 'page words' }, { ag: b.session });
    s.peer.event('grant', { kind: 'revoked', why: 'tripwire' });
    await until(() => grants(c).length > 0);
    await flush();
    expect(grants(a)).toEqual([{ kind: 'revoked', why: 'tripwire' }]);
    expect(grants(b)).toEqual([{ kind: 'revoked' }]);
    expect(grants(c)).toEqual([{ kind: 'revoked' }]);
    await rejectsWith(a.peer.request('act', { s: s.session, a: 'cart.add', args: { sku: 'x' } }), 'E_NOT_ATTACHED');
    expect(made.audit.records.filter((r) => r.kind === 'grant.end').map((r) => [r.agent, r.outcome])).toEqual([[a.session, 'tripwire'], [b.session, 'revoked'], [c.session, 'revoked']]);
  });

  it('an agent on 0.1 is told `revoked` alone, and a surface on 0.1 gives no reason', async () => {
    const made = makeBroker();
    broker = made.broker;
    const s = await connectSurface(broker);
    const s01 = await connectSurface(broker, { manifest: { ...manifest(), app: { id: 'old', name: 'Old' } }, versions: ['0.1'] });
    const old = await connectAgent(broker, { versions: ['0.1'] });
    const a = await connectAgent(broker);
    await old.peer.request('surface.attach', { s: s.session, scopes: ['act'] });
    await a.peer.request('surface.attach', { s: s01.session, scopes: ['act'] });
    s.peer.event('grant', { kind: 'revoked', why: 'tripwire' }, { ag: old.session });
    s01.peer.event('grant', { kind: 'revoked', why: 'tripwire' }, { ag: a.session });
    await until(() => grants(old).length > 0 && grants(a).length > 0);
    await flush();
    expect([grants(old), grants(a)]).toEqual([[{ kind: 'revoked' }], [{ kind: 'revoked' }]]);
    // On record with its reason all the same where the surface gave one.
    expect(made.audit.records.filter((r) => r.kind === 'grant.end').map((r) => [r.agent, r.outcome]).sort()).toEqual([[old.session, 'tripwire'], [a.session, 'revoked']].sort());
  });
});

describe('undo while the audit log fails', () => {
  it('is not relayed: no agent is told what is not on record', async () => {
    let broken = false;
    ({ broker } = makeBroker({ audit: { write: () => { if (broken) throw new Error('disk full'); } } }));
    const m = manifest();
    for (const a of m.actions) a.undo = true;
    const s = await connectSurface(broker, { manifest: m });
    const a = await connectAgent(broker);
    await a.peer.request('surface.attach', { s: s.session, scopes: ['act'] });
    broken = true;
    await rejectsWith(a.peer.request('act', { s: s.session, a: 'cart.add', args: { sku: 'x' } }), 'E_INTERNAL');
    s.peer.event('user', { kind: 'undo', a: 'cart.add', id: 'u1' }, { ag: a.session });
    await a.peer.request('hub.info', {});
    await flush();
    expect(a.events.filter((e) => e.topic === 'user')).toEqual([]);
  });
});

describe('forwarding checks', () => {
  it('refuses in order: E_NO_SURFACE, E_NOT_ATTACHED, E_SCOPE, E_RATE, E_UNKNOWN_METHOD', async () => {
    const t = 1_000_000;
    ({ broker } = makeBroker({ now: () => t, policy: { profile: 'open', rates: { observe: 1, act: 0 } } }));
    const a = await connectAgent(broker);
    const s = await connectSurface(broker);
    await rejectsWith(a.peer.request('observe', {}), 'E_BAD_ARGS');
    await rejectsWith(a.peer.request('observe', { s: 's9' }), 'E_NO_SURFACE');
    await rejectsWith(a.peer.request('observe', { s: 's1' }), 'E_NOT_ATTACHED');
    // An unknown method is E_UNKNOWN_METHOD before anything else, attached or not (SPEC 16, R2-H17).
    await rejectsWith(a.peer.request('bogus.method', { s: 's1' }), 'E_UNKNOWN_METHOD');
    await a.peer.request('surface.attach', { s: 's1', scopes: ['observe'] });
    // Missing scope comes before the rate check: act's rate is 0.
    await rejectsWith(a.peer.request('act', { s: 's1', a: 'cart.add' }), 'E_SCOPE');
    await a.peer.request('observe', { s: 's1' });
    await rejectsWith(a.peer.request('observe', { s: 's1' }), 'E_RATE');
    await rejectsWith(a.peer.request('bogus.method', { s: 's1' }), 'E_UNKNOWN_METHOD');
    // Surface-only methods are not reachable by agents.
    await rejectsWith(a.peer.request('attach', { s: 's1' }), 'E_UNKNOWN_METHOD');
    expect(s.reqs.filter((x) => x.m === 'observe')).toHaveLength(1);
  });

  it('rate buckets are per credential, surface and scope', async () => {
    const t = 1_000_000;
    ({ broker } = makeBroker({
      now: () => t,
      policy: { profile: 'open', rates: { observe: 1, show: 1 } },
      agents: [
        { kid: 'default', key: KEY },
        { kid: 'other', key: KEY2 },
      ],
    }));
    const a = await connectAgent(broker);
    const b = await connectAgent(broker, { kid: 'other', key: KEY2 });
    await connectSurface(broker);
    await connectSurface(broker);
    for (const ag of [a, b]) for (const s of ['s1', 's2']) await ag.peer.request('surface.attach', { s, scopes: ['observe', 'show'] });
    await a.peer.request('observe', { s: 's1' });
    await a.peer.request('show.clear', { s: 's1' });
    await a.peer.request('observe', { s: 's2' });
    await b.peer.request('observe', { s: 's1' });
    await rejectsWith(a.peer.request('observe', { s: 's1' }), 'E_RATE');
    // Re-attaching does not refill the bucket.
    await a.peer.request('surface.attach', { s: 's1', scopes: ['observe'] });
    await rejectsWith(a.peer.request('observe', { s: 's1' }), 'E_RATE');
  });

  it('strips s, sets ag and relays results and errors unchanged', async () => {
    ({ broker } = makeBroker());
    const a = await connectAgent(broker);
    const s = await connectSurface(broker, {
      handler: (m, p) => {
        if (m === 'attach') return { scopes: p.scopes, ttlMs: 60_000 };
        if (m === 'read') throw new ReinsError('E_NO_TARGET', 'no such element', { h: 'e9' });
        return { text: 'hello', truncated: false };
      },
    });
    await a.peer.request('surface.attach', { s: 's1', scopes: ['observe'] });
    const r = await a.peer.request('state.get', { s: 's1', name: 'cart' });
    expect(r).toEqual({ text: 'hello', truncated: false });
    const fwd = s.reqs.find((x) => x.m === 'state.get')!;
    expect(fwd.p).toEqual({ name: 'cart' });
    expect(fwd.frame.ag).toBe('a1');
    expect(fwd.frame.c).toBeUndefined();
    const e = await rejectsWith(a.peer.request('read', { s: 's1', h: 'e9' }), 'E_NO_TARGET');
    expect(e.message).toBe('no such element');
    expect(e.data).toEqual({ h: 'e9' });
  });

  it('times out with E_TIMEOUT when the surface does not answer', async () => {
    ({ broker } = makeBroker({ limits: { reqTimeoutMs: 50, consentTimeoutMs: 50 } }));
    const a = await connectAgent(broker);
    await connectSurface(broker, { handler: (m, p) => (m === 'attach' ? { scopes: p.scopes, ttlMs: 60_000 } : new Promise(() => {})) });
    await a.peer.request('surface.attach', { s: 's1', scopes: ['observe'] });
    await rejectsWith(a.peer.request('observe', { s: 's1' }), 'E_TIMEOUT');
  });
});

describe('act and nav under hub policy', () => {
  it('denies, confirms and allows by the hub policy; unknown action is E_BAD_ARGS', async () => {
    ({ broker } = makeBroker({ policy: { profile: 'open', actions: { 'admin.*': 'deny' } } }));
    const a = await connectAgent(broker);
    const s = await connectSurface(broker);
    await a.peer.request('surface.attach', { s: 's1', scopes: ['act'] });
    await rejectsWith(a.peer.request('act', { s: 's1', a: 'admin.refund', args: { order: '1' } }), 'E_DENIED');
    await rejectsWith(a.peer.request('act', { s: 's1', a: 'no.such' }), 'E_BAD_ARGS');
    await rejectsWith(a.peer.request('act', { s: 's1' }), 'E_BAD_ARGS');
    await a.peer.request('act', { s: 's1', a: 'order.submit' });
    await a.peer.request('act', { s: 's1', a: 'cart.add', args: { sku: 'latte' } });
    const acts = s.reqs.filter((x) => x.m === 'act');
    expect(acts.map((x) => x.p.a)).toEqual(['order.submit', 'cart.add']);
    expect(acts[0]!.frame.c).toBe(1);
    expect(acts[1]!.frame.c).toBeUndefined();
    expect(acts[1]!.p).toEqual({ a: 'cart.add', args: { sku: 'latte' } });
  });

  it('act waits reqTimeoutMs + consentTimeoutMs', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const t = 1_000_000;
    ({ broker } = makeBroker({ now: () => t, limits: { reqTimeoutMs: 1_000, consentTimeoutMs: 5_000 } }));
    const a = await connectAgent(broker);
    let answer: ((v: unknown) => void) | undefined;
    await connectSurface(broker, {
      handler: (m, p) => (m === 'attach' ? { scopes: p.scopes, ttlMs: 60_000 } : new Promise((r) => (answer = r))),
    });
    await a.peer.request('surface.attach', { s: 's1', scopes: ['act'] });
    const p = a.peer.request('act', { s: 's1', a: 'order.submit' }, { timeoutMs: 60_000 });
    await until(() => answer !== undefined);
    vi.advanceTimersByTime(5_500);
    answer!({ rev: 2 });
    await expect(p).resolves.toEqual({ rev: 2 });
  });

  it('nav.go is checked against the hub nav policy', async () => {
    ({ broker } = makeBroker({ policy: { profile: 'open', nav: ['/shop'], rates: { nav: 100 } } }));
    const a = await connectAgent(broker);
    const s = await connectSurface(broker);
    await a.peer.request('surface.attach', { s: 's1', scopes: ['nav'] });
    await rejectsWith(a.peer.request('nav.go', { s: 's1', url: '/admin' }), 'E_DENIED');
    await rejectsWith(a.peer.request('nav.go', { s: 's1', url: 'https://evil.example/shop' }), 'E_DENIED');
    await rejectsWith(a.peer.request('nav.go', { s: 's1', url: 'javascript:alert(1)' }), 'E_DENIED');
    await a.peer.request('nav.go', { s: 's1', url: '/shop/cart' });
    expect(s.reqs.filter((x) => x.m === 'nav.go').map((x) => x.p)).toEqual([{ url: '/shop/cart' }]);
  });
});

describe('event routing', () => {
  it('routes with and without ag, adds s, and skips agents without a grant', async () => {
    ({ broker } = makeBroker());
    const a = await connectAgent(broker);
    const b = await connectAgent(broker);
    const c = await connectAgent(broker);
    const s = await connectSurface(broker);
    await a.peer.request('surface.attach', { s: 's1', scopes: ['observe'] });
    await b.peer.request('surface.attach', { s: 's1', scopes: ['observe'] });
    const ui = (x: typeof a) => x.events.filter((e) => e.topic === 'ui' || e.topic === 'state');

    s.peer.event('ui', { rev: 3 });
    await until(() => ui(a).length === 1 && ui(b).length === 1);
    expect(ui(a)[0]).toEqual({ t: 'evt', topic: 'ui', s: 's1', d: { rev: 3 } });

    s.peer.event('state', { name: 'cart', patch: { n: 1 } }, { ag: 'a2' });
    await until(() => ui(b).length === 2);
    expect(ui(b)[1]).toMatchObject({ topic: 'state', s: 's1', d: { name: 'cart', patch: { n: 1 } } });
    expect(ui(b)[1]!.ag).toBeUndefined();

    // Addressed to an agent without a grant: dropped.
    s.peer.event('ui', { rev: 4 }, { ag: 'a3' });
    // Topics the hub never relays as-is.
    s.peer.event('surface', { kind: 'gone' });
    s.peer.event('grant', { kind: 'expired' }, { ag: 'a1' });
    s.peer.event('ui', { rev: 5 });
    await until(() => ui(a).length === 2);
    await flush();
    expect(ui(a).map((e) => e.d)).toEqual([{ rev: 3 }, { rev: 5 }]);
    expect(c.events.filter((e) => e.topic !== 'surface')).toEqual([]);
    expect(a.events.filter((e) => e.topic === 'grant')).toEqual([]);
    expect(a.events.filter((e) => e.topic === 'surface')).toHaveLength(1); // only 'added'
  });
});
