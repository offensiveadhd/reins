import { afterEach, describe, expect, it, vi } from 'vitest';
import { ReinsError } from '@reins/core';
import type { Broker } from '../src/broker.js';
import { KEY, KEY2, connectAgent, connectSurface, flush, makeBroker, rejectsWith, until } from './helpers.js';

let broker: Broker | undefined;
afterEach(() => {
  broker?.close();
  broker = undefined;
  vi.useRealTimers();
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
