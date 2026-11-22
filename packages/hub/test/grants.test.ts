import { afterEach, describe, expect, it, vi } from 'vitest';
import { ReinsError } from '@reins/core';
import type { AttachResult } from '@reins/core';
import type { Broker } from '../src/broker.js';
import { KEY, connectAgent, connectSurface, flush, makeBroker, rejectsWith, until } from './helpers.js';

let broker: Broker | undefined;
afterEach(() => {
  broker?.close();
  broker = undefined;
  vi.useRealTimers();
});

const ALL = ['observe', 'act', 'ui', 'cursor', 'show', 'nav'];

describe('attach', () => {
  it('attaches and returns grant, surface and manifest', async () => {
    ({ broker } = makeBroker());
    const a = await connectAgent(broker, { name: 'helper' });
    const s = await connectSurface(broker);
    const r = await a.peer.request<AttachResult>('surface.attach', { s: 's1', scopes: ['observe', 'act'], reason: 'help' });
    expect(r.grant).toMatchObject({ s: 's1', scopes: ['observe', 'act'] });
    expect(r.surface).toMatchObject({ s: 's1', attached: true });
    expect(r.manifest.app.id).toBe('brew-kiosk');
    const fwd = s.reqs.find((x) => x.m === 'attach')!;
    // `decisions` is what the hub's policy (open) decides for each action of the surface: the
    // person's panel learns from it which actions the hub confirms.
    const { decisions, ...rest } = fwd.p;
    expect(decisions).toEqual({ 'cart.add': 'allow', 'order.submit': 'confirm', 'admin.refund': 'confirm' });
    // The credential's name, not the one the agent declared ("helper").
    // `levels` is the hub policy's `human.levels` (open): the surface offers the person no more.
    // `chatRelay` is the hub policy's too (open: on): the stricter of it and the page's applies.
    // `cred` is the id of the agent's credential: what stays the same when it attaches again
    // under another session id or name, so that the surface can keep what the person tightened.
    // `v` is the protocol version the agent's link speaks (SPEC 13, 16).
    expect(rest).toEqual({ agent: { id: 'a1', name: 'default' }, scopes: ['observe', 'act'], reason: 'help', levels: ['strict', 'ask', 'auto', 'bypass'], chatRelay: 'on', cred: 'default', v: '0.2' });
    expect(fwd.frame.ag).toBe('a1');
    expect(fwd.frame.c).toBeUndefined();
  });

  it('caps scopes by the credential, the hub policy and what the hub sent', async () => {
    ({ broker } = makeBroker({ agents: [{ kid: 'default', key: KEY, scopes: ['observe', 'act', 'ui', 'cursor'] }], policy: 'kiosk' }));
    const a = await connectAgent(broker);
    // The surface tries to grant more than it was offered.
    const s = await connectSurface(broker, { handler: (m) => (m === 'attach' ? { scopes: ['observe', 'ui', 'nav', 'cursor'], ttlMs: 60_000 } : {}) });
    const r = await a.peer.request<AttachResult>('surface.attach', { s: 's1', scopes: ALL });
    // credential: observe act ui cursor; kiosk hub: observe act cursor show -> observe act cursor
    expect(s.reqs[0]!.p.scopes).toEqual(['observe', 'act', 'cursor']);
    expect(s.reqs[0]!.frame.c).toBeUndefined();
    expect(r.grant.scopes).toEqual(['observe', 'cursor']);
  });

  it('refuses with E_SCOPE when no requested scope survives the caps', async () => {
    ({ broker } = makeBroker({ policy: 'kiosk' }));
    const a = await connectAgent(broker);
    const s = await connectSurface(broker);
    await rejectsWith(a.peer.request('surface.attach', { s: 's1', scopes: ['ui', 'nav'] }), 'E_SCOPE');
    expect(s.reqs).toHaveLength(0);
  });

  it('refuses with E_SCOPE when the surface grants nothing usable', async () => {
    ({ broker } = makeBroker());
    const a = await connectAgent(broker);
    await connectSurface(broker, { handler: (m) => (m === 'attach' ? { scopes: [], ttlMs: 1000 } : {}) });
    await rejectsWith(a.peer.request('surface.attach', { s: 's1', scopes: ['observe'] }), 'E_SCOPE');
  });

  it('hub policy attach deny is E_DENIED and never reaches the surface', async () => {
    ({ broker } = makeBroker({ policy: { profile: 'open', attach: 'deny' } }));
    const a = await connectAgent(broker);
    const s = await connectSurface(broker);
    await rejectsWith(a.peer.request('surface.attach', { s: 's1', scopes: ['observe'] }), 'E_DENIED');
    expect(s.reqs).toHaveLength(0);
  });

  it('hub policy attach confirm forwards with c:1', async () => {
    ({ broker } = makeBroker({ policy: 'guarded' }));
    const a = await connectAgent(broker);
    const s = await connectSurface(broker);
    await a.peer.request('surface.attach', { s: 's1', scopes: ['observe'] });
    expect(s.reqs[0]!.frame.c).toBe(1);
  });

  it('passes a surface refusal through unchanged', async () => {
    ({ broker } = makeBroker());
    const a = await connectAgent(broker);
    await connectSurface(broker, {
      handler: () => {
        throw new ReinsError('E_CONSENT', 'the user declined');
      },
    });
    const e = await rejectsWith(a.peer.request('surface.attach', { s: 's1', scopes: ['observe'] }), 'E_CONSENT');
    expect(e.message).toBe('the user declined');
  });

  it("checks the credential's surface origin patterns", async () => {
    ({ broker } = makeBroker({ agents: [{ kid: 'default', key: KEY, surfaces: ['https://shop.example:*'] }] }));
    const a = await connectAgent(broker);
    await connectSurface(broker);
    // Indistinguishable from a surface that does not exist (R2-H7).
    const e = await rejectsWith(a.peer.request('surface.attach', { s: 's1', scopes: ['observe'] }), 'E_NO_SURFACE');
    expect(e.message).toBe('no such surface');
  });

  it('validates attach params', async () => {
    ({ broker } = makeBroker());
    const a = await connectAgent(broker);
    await connectSurface(broker);
    await rejectsWith(a.peer.request('surface.attach', { s: 1, scopes: ['observe'] }), 'E_BAD_ARGS');
    await rejectsWith(a.peer.request('surface.attach', { s: 's9', scopes: ['observe'] }), 'E_NO_SURFACE');
    await rejectsWith(a.peer.request('surface.attach', { s: 's1', scopes: 'observe' }), 'E_BAD_ARGS');
    await rejectsWith(a.peer.request('surface.attach', { s: 's1', scopes: ['observe'], reason: 'x'.repeat(1000) }), 'E_BAD_ARGS');
  });

  it('expiry is the shorter of hub and surface ttl', async () => {
    const t = 5_000_000;
    ({ broker } = makeBroker({ now: () => t, policy: { profile: 'open', ttlMs: 10_000 } }));
    const a = await connectAgent(broker);
    let ttl = 60_000;
    await connectSurface(broker, { handler: (m, p) => (m === 'attach' ? { scopes: p.scopes, ttlMs: ttl } : {}) });
    let r = await a.peer.request<AttachResult>('surface.attach', { s: 's1', scopes: ['observe'] });
    expect(r.grant.exp).toBe(t + 10_000);
    ttl = 2_000;
    r = await a.peer.request<AttachResult>('surface.attach', { s: 's1', scopes: ['observe'] });
    expect(r.grant.exp).toBe(t + 2_000);
  });
});

describe('grant lifetime', () => {
  it('re-attach replaces the grant', async () => {
    ({ broker } = makeBroker());
    const a = await connectAgent(broker);
    await connectSurface(broker);
    const r1 = await a.peer.request<AttachResult>('surface.attach', { s: 's1', scopes: ['observe', 'act'] });
    const r2 = await a.peer.request<AttachResult>('surface.attach', { s: 's1', scopes: ['observe'] });
    expect(r2.grant.id).not.toBe(r1.grant.id);
    await rejectsWith(a.peer.request('act', { s: 's1', a: 'cart.add', args: { sku: 'x' } }), 'E_SCOPE');
    await a.peer.request('observe', { s: 's1' });
    const list = await a.peer.request<{ surfaces: Array<{ attached: boolean }> }>('surfaces.list');
    expect(list.surfaces[0]!.attached).toBe(true);
  });

  it('ends at exp: the agent gets evt grant expired, the surface detach expired', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    let t = 1_000_000;
    ({ broker } = makeBroker({ now: () => t }));
    const a = await connectAgent(broker);
    const s = await connectSurface(broker, { handler: (m, p) => (m === 'attach' ? { scopes: p.scopes, ttlMs: 1_000 } : {}) });
    await a.peer.request('surface.attach', { s: 's1', scopes: ['observe'] });
    t += 999;
    vi.advanceTimersByTime(999);
    expect(a.events.filter((e) => e.topic === 'grant')).toHaveLength(0);
    t += 1;
    vi.advanceTimersByTime(1);
    await until(() => a.events.some((e) => e.topic === 'grant'), 'grant event');
    expect(a.events.find((e) => e.topic === 'grant')).toMatchObject({ s: 's1', d: { kind: 'expired' } });
    await until(() => s.reqs.some((x) => x.m === 'detach'), 'detach');
    expect(s.reqs.find((x) => x.m === 'detach')).toMatchObject({ p: { why: 'expired' }, frame: { ag: 'a1' } });
  });

  it('ends after idleMs without a request', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    let t = 1_000_000;
    ({ broker } = makeBroker({ now: () => t, policy: { profile: 'open', idleMs: 5_000 } }));
    const a = await connectAgent(broker);
    const s = await connectSurface(broker);
    await a.peer.request('surface.attach', { s: 's1', scopes: ['observe'] });
    // A request resets the idle clock.
    t += 4_000;
    vi.advanceTimersByTime(4_000);
    await a.peer.request('observe', { s: 's1' });
    t += 4_000;
    vi.advanceTimersByTime(4_000);
    await a.peer.request('observe', { s: 's1' });
    t += 5_000;
    vi.advanceTimersByTime(5_000);
    await until(() => a.events.some((e) => e.topic === 'grant'), 'grant event');
    expect(a.events.find((e) => e.topic === 'grant')!.d).toEqual({ kind: 'expired' });
    await until(() => s.reqs.some((x) => x.m === 'detach'));
    await rejectsWith(a.peer.request('observe', { s: 's1' }), 'E_NOT_ATTACHED');
  });

  it('a late request after exp is refused even before the timer fires', async () => {
    let t = 1_000_000;
    ({ broker } = makeBroker({ now: () => t }));
    const a = await connectAgent(broker);
    await connectSurface(broker, { handler: (m, p) => (m === 'attach' ? { scopes: p.scopes, ttlMs: 1_000 } : { rev: 1 }) });
    await a.peer.request('surface.attach', { s: 's1', scopes: ['observe'] });
    t += 1_000;
    await rejectsWith(a.peer.request('observe', { s: 's1' }), 'E_NOT_ATTACHED');
  });

  it('the surface revokes a grant with evt grant {kind:"revoked"}', async () => {
    ({ broker } = makeBroker());
    const a = await connectAgent(broker);
    const b = await connectAgent(broker);
    const s = await connectSurface(broker);
    await a.peer.request('surface.attach', { s: 's1', scopes: ['observe'] });
    await b.peer.request('surface.attach', { s: 's1', scopes: ['observe'] });
    s.peer.event('grant', { kind: 'revoked' }, { ag: 'a1' });
    await until(() => a.events.some((e) => e.topic === 'grant'));
    expect(a.events.find((e) => e.topic === 'grant')).toMatchObject({ s: 's1', d: { kind: 'revoked' } });
    await rejectsWith(a.peer.request('observe', { s: 's1' }), 'E_NOT_ATTACHED');
    await b.peer.request('observe', { s: 's1' });
    expect(b.events.some((e) => e.topic === 'grant')).toBe(false);
  });

  it('agent detach tells the surface', async () => {
    ({ broker } = makeBroker());
    const a = await connectAgent(broker);
    const s = await connectSurface(broker);
    await a.peer.request('surface.attach', { s: 's1', scopes: ['observe'] });
    expect(await a.peer.request('surface.detach', { s: 's1' })).toEqual({});
    await until(() => s.reqs.some((x) => x.m === 'detach'));
    expect(s.reqs.find((x) => x.m === 'detach')).toMatchObject({ p: { why: 'agent' }, frame: { ag: 'a1' } });
    await rejectsWith(a.peer.request('observe', { s: 's1' }), 'E_NOT_ATTACHED');
    await rejectsWith(a.peer.request('surface.detach', { s: 's1' }), 'E_NOT_ATTACHED');
  });

  it('agent disconnect detaches it from the surface', async () => {
    ({ broker } = makeBroker());
    const a = await connectAgent(broker);
    const s = await connectSurface(broker);
    await a.peer.request('surface.attach', { s: 's1', scopes: ['observe'] });
    a.peer.bye();
    await until(() => s.reqs.some((x) => x.m === 'detach'));
    expect(s.reqs.find((x) => x.m === 'detach')).toMatchObject({ p: { why: 'agent' }, frame: { ag: 'a1' } });
    expect(broker.info().agents).toBe(0);
  });

  it('surface disconnect fails pending requests with E_GONE and announces surface gone', async () => {
    ({ broker } = makeBroker());
    const a = await connectAgent(broker);
    const s = await connectSurface(broker, { handler: (m, p) => (m === 'attach' ? { scopes: p.scopes, ttlMs: 60_000 } : new Promise(() => {})) });
    await a.peer.request('surface.attach', { s: 's1', scopes: ['observe'] });
    const pending = a.peer.request('observe', { s: 's1' });
    await until(() => s.reqs.some((x) => x.m === 'observe'));
    s.peer.bye();
    await rejectsWith(pending, 'E_GONE');
    await until(() => a.events.some((e) => e.topic === 'surface' && (e.d as { kind: string }).kind === 'gone'));
    const gone = a.events.find((e) => e.topic === 'surface' && (e.d as { kind: string }).kind === 'gone')!;
    expect(gone.d).toMatchObject({ kind: 'gone', surface: { s: 's1', attached: false } });
    await rejectsWith(a.peer.request('observe', { s: 's1' }), 'E_NO_SURFACE');
  });
});

describe('surface events to agents', () => {
  it('announces added and changed surfaces, and ignores a cross-origin nav', async () => {
    ({ broker } = makeBroker());
    const a = await connectAgent(broker);
    const s = await connectSurface(broker);
    await until(() => a.events.length === 1);
    // Before any grant: origin and app name only.
    expect(a.events[0]).toMatchObject({ topic: 'surface', d: { kind: 'added', surface: { s: 's1', attached: false, url: 'http://localhost:5173', title: 'Brew Kiosk' } } });
    // `changed` goes to agents holding a grant on the surface.
    await a.peer.request('surface.attach', { s: 's1', scopes: ['observe'] });
    s.peer.event('nav', { url: 'https://evil.example/', title: 'Evil' });
    s.peer.event('nav', { url: 'http://localhost:5173/menu', title: 'Menu' });
    const surf = () => a.events.filter((e) => e.topic === 'surface');
    await until(() => surf().length === 2);
    await flush();
    expect(surf()).toHaveLength(2);
    expect(surf()[1]).toMatchObject({ topic: 'surface', d: { kind: 'changed', surface: { url: 'http://localhost:5173/menu', title: 'Menu' } } });
    const list = await a.peer.request<{ surfaces: Array<{ url: string }> }>('surfaces.list');
    expect(list.surfaces[0]!.url).toBe('http://localhost:5173/menu');
  });
});
