// SPEC sections 4, 6, 8, 11 and 13 after the handshake: framing, requests and events,
// grants and scopes, the pointer stream, rate limits, capacity, audit and shutdown.
// Black-box against a hub on port 0; agents and surfaces are raw sockets.
import { afterEach, describe, expect, it } from 'vitest';
import { connect } from '@reins/agent';
import { Broker } from '@reins/hub/broker';
import type { BrokerConfig } from '@reins/hub/broker';
import { NO_ANSWER, PTR_FLAG_END, WireError, b64url, handshake, hmac, pointerFrame, sha256 } from './lib/wire.js';
import type { Frame, RawConn } from './lib/wire.js';
import { AGENT_KEY, ORIGIN, defaultSurfaceHandler, startTestHub, testManifest, until } from './lib/hub.js';
import type { TestHub } from './lib/hub.js';
import { canonicalJson } from './lib/canon.js';

let t: TestHub | undefined;
afterEach(async () => {
  await t?.close();
  t = undefined;
});

/** A hub with one surface and one agent attached to it with `scopes`. */
async function attached(over: Parameters<typeof startTestHub>[0] = {}, scopes = ['observe', 'act', 'ui', 'cursor', 'show', 'nav'], handler?: (f: Frame) => unknown) {
  t = await startTestHub(over);
  const surface = await t.surface(handler ? { handler } : {});
  const agent = await t.agent();
  const grant = await agent.ok('surface.attach', { s: surface.session, scopes });
  return { t, surface, agent, s: surface.session, grant };
}

async function closedWithBye(c: RawConn): Promise<string | undefined> {
  await c.closed;
  return c.frames.find((f) => f.t === 'bye')?.code;
}

describe('SPEC 4: framing after the handshake', () => {
  it('FR-1 an unknown frame type closes the connection with E_BAD_FRAME', async () => {
    const { agent } = await attached();
    agent.send({ t: 'teleport', to: 'x' });
    expect(await closedWithBye(agent)).toBe('E_BAD_FRAME');
  });

  it('FR-2 a frame that is not valid JSON closes the connection with E_BAD_FRAME', async () => {
    const { agent } = await attached();
    agent.send('{"t":"req",');
    expect(await closedWithBye(agent)).toBe('E_BAD_FRAME');
  });

  it('FR-3 a frame that lacks a required field closes the connection with E_BAD_FRAME', async () => {
    const { agent } = await attached();
    agent.send({ t: 'req', m: 'hub.info' });
    expect(await closedWithBye(agent)).toBe('E_BAD_FRAME');
  });

  it('FR-4 the hub announces its limits in welcome and closes an oversize text frame with E_TOO_LARGE', async () => {
    t = await startTestHub({ limits: { maxText: 4096 } });
    const s = await t.surface();
    expect(s.hs.welcome!.limits.maxText).toBe(4096);
    // Unsealed surface: 4100 bytes is over the frame limit but under any transport slack.
    s.send({ t: 'evt', topic: 'ui', d: { pad: 'x'.repeat(4100 - 40) } });
    expect(await closedWithBye(s)).toBe('E_TOO_LARGE');
  });

  it('FR-5 an oversize binary frame closes the connection with E_TOO_LARGE', async () => {
    const { agent } = await attached();
    agent.sendBinary(Buffer.alloc(16 * 1024 + 1, 1));
    expect(await closedWithBye(agent)).toBe('E_TOO_LARGE');
  });

  it('FR-6 a sealed text frame far over the limit closes the connection (bye E_TOO_LARGE or WebSocket close 1009)', async () => {
    t = await startTestHub({ limits: { maxText: 4096 } });
    const a = await t.agent();
    a.send({ t: 'req', id: 1, m: 'hub.info', p: { pad: 'x'.repeat(20_000) } });
    const bye = await closedWithBye(a);
    expect(bye === 'E_TOO_LARGE' || a.closeInfo?.code === 1009).toBe(true);
  });
});

describe('SPEC 6: requests, responses, events, heartbeat', () => {
  it('RQ-1 ping {ts} is answered with pong carrying the same ts', async () => {
    const { agent, surface } = await attached();
    for (const c of [agent, surface]) {
      c.send({ t: 'ping', ts: 123.5 });
      await until(() => c.frames.some((f) => f.t === 'pong' && f.ts === 123.5), 'pong');
    }
  });

  it('RQ-2 the hub pings after heartbeatMs of silence and drops a peer silent for 2.5 x heartbeatMs', async () => {
    t = await startTestHub({ limits: { heartbeatMs: 400 } });
    const quiet = await t.agent();
    quiet.autoPong = false;
    const lively = await t.agent();
    await until(() => quiet.frames.some((f) => f.t === 'ping'), 'a ping', 10_000);
    expect(await closedWithBye(quiet)).toBe('E_TIMEOUT');
    expect(lively.isOpen).toBe(true);
    expect(lively.frames.some((f) => f.t === 'ping')).toBe(true);
  });

  it('RQ-3 a forwarded request reaches the surface without s, with ag set to the agent session, ids counting from 1', async () => {
    const { agent, surface, s } = await attached();
    await agent.ok('act', { s, a: 'cart.add', args: { sku: 'latte' } });
    await agent.ok('ui.click', { s, h: 'e1' });
    const fwd = surface.requests.filter((f) => f.m === 'act' || f.m === 'ui.click');
    expect(fwd[0].p).toEqual({ a: 'cart.add', args: { sku: 'latte' } });
    expect(fwd[0].ag).toBe(agent.session);
    expect(fwd[0].c).toBeUndefined();
    const ids = surface.requests.map((f) => f.id);
    expect(ids).toEqual(ids.map((_, i) => i + 1));
  });

  it("RQ-4 the surface's answer is relayed back unchanged, errors included", async () => {
    const answer = { result: { total: 4.5, items: [{ sku: 'latte', note: 'café' }] }, rev: 7 };
    const { agent, s } = await attached({}, undefined, (f) => (f.m === 'act' ? (f.p.a === 'cart.add' ? answer : new WireError('E_NO_TARGET', 'out of stock')) : defaultSurfaceHandler(f)));
    expect(await agent.ok('act', { s, a: 'cart.add', args: { sku: 'latte' } })).toEqual(answer);
    const r = await agent.request('act', { s, a: 'order.submit' });
    expect(r.e).toEqual({ code: 'E_NO_TARGET', msg: 'out of stock' });
  });

  it('RQ-5 the hub sets c:1 when its policy demands a human confirmation', async () => {
    const { agent, surface, s } = await attached({ policy: 'open' });
    await agent.ok('act', { s, a: 'order.submit' });
    expect(surface.requests.find((f) => f.m === 'act')!.c).toBe(1);
    await t!.close();
    t = undefined;
    const g = await attached({ policy: 'guarded' });
    expect(g.surface.requests.find((f) => f.m === 'attach')!.c).toBe(1);
  });

  it('RQ-6 a request the surface never answers fails with E_TIMEOUT; act waits reqTimeoutMs plus consentTimeoutMs', async () => {
    const { agent, s } = await attached({ limits: { reqTimeoutMs: 300, consentTimeoutMs: 700 } }, undefined, (f) => (f.m === 'attach' ? defaultSurfaceHandler(f) : NO_ANSWER));
    let started = performance.now();
    expect(await agent.code('observe', { s })).toBe('E_TIMEOUT');
    started = performance.now();
    expect(await agent.code('act', { s, a: 'cart.add', args: { sku: 'x' } })).toBe('E_TIMEOUT');
    expect(performance.now() - started).toBeGreaterThanOrEqual(900);
  });

  it('RQ-7 when a surface disconnects, its pending requests fail with E_GONE', async () => {
    const { agent, surface, s } = await attached({}, undefined, (f) => (f.m === 'observe' ? NO_ANSWER : defaultSurfaceHandler(f)));
    const pending = agent.request('observe', { s });
    await until(() => surface.requests.some((f) => f.m === 'observe'), 'forwarded observe');
    surface.terminate();
    expect((await pending).e.code).toBe('E_GONE');
  });

  it('RQ-8 a surface event without ag reaches every attached agent with s added; with ag only that agent', async () => {
    const { t: hub, agent, surface, s } = await attached();
    const second = await hub.agent({ key: AGENT_KEY });
    await second.ok('surface.attach', { s, scopes: ['observe'] });
    const outsider = await hub.agent();
    surface.send({ t: 'evt', topic: 'ui', d: { rev: 5 } });
    surface.send({ t: 'evt', topic: 'ui', ag: second.session, d: { rev: 6 } });
    await until(() => second.frames.filter((f) => f.topic === 'ui').length === 2, 'two ui events');
    await until(() => agent.frames.some((f) => f.topic === 'ui'), 'ui event');
    expect(agent.frames.filter((f) => f.topic === 'ui').map((f) => [f.s, f.d.rev])).toEqual([[s, 5]]);
    expect(second.frames.filter((f) => f.topic === 'ui').map((f) => f.d.rev)).toEqual([5, 6]);
    expect(outsider.frames.some((f) => f.topic === 'ui')).toBe(false);
  });

  it('RQ-9 grant and surface events need no subscription', async () => {
    t = await startTestHub();
    const agent = await t.agent();
    const surface = await t.surface();
    await until(() => agent.frames.some((f) => f.t === 'evt' && f.topic === 'surface' && f.d.kind === 'added' && f.d.surface.s === surface.session), 'added');
    surface.close();
    await until(() => agent.frames.some((f) => f.t === 'evt' && f.topic === 'surface' && f.d.kind === 'gone'), 'gone');
  });

  it('RQ-10 a peer that sends bye is closed; the hub tells agents the surface is gone', async () => {
    const { agent, surface } = await attached();
    surface.send({ t: 'bye', code: 'OK' });
    await surface.closed;
    await until(() => agent.frames.some((f) => f.topic === 'surface' && f.d.kind === 'gone'), 'gone');
  });

  it('VER-3 an unknown method is refused with E_UNKNOWN_METHOD on an attached surface', async () => {
    const { agent, s } = await attached();
    expect(await agent.code('teleport.now', { s })).toBe('E_UNKNOWN_METHOD');
  });

  // The method is checked before its parameters: a missing or unattached `s` does not turn
  // the answer into E_BAD_ARGS or E_NOT_ATTACHED.
  it('VER-4 an unknown method without a surface id is refused with E_UNKNOWN_METHOD', async () => {
    t = await startTestHub();
    const a = await t.agent();
    expect(await a.code('teleport.now', {})).toBe('E_UNKNOWN_METHOD');
  });

  it('VER-5 an event with an unknown topic is ignored, not fatal', async () => {
    const { agent, surface, s } = await attached();
    surface.send({ t: 'evt', topic: 'future.topic', d: {} });
    expect((await agent.ok('observe', { s })).rev).toBe(1);
    expect(surface.isOpen).toBe(true);
    expect(agent.frames.some((f) => f.topic === 'future.topic')).toBe(false);
  });

  it('RQ-11 events reach only grants with the scope their topic needs; grant and surface events from a surface are not relayed', async () => {
    t = await startTestHub();
    const surface = await t.surface();
    const actOnly = await t.agent();
    await actOnly.ok('surface.attach', { s: surface.session, scopes: ['act'] });
    const observer = await t.agent();
    await observer.ok('surface.attach', { s: surface.session, scopes: ['observe'] });
    surface.send({ t: 'evt', topic: 'ui', d: { rev: 2 } });
    surface.send({ t: 'evt', topic: 'state', d: { name: 'cart', patch: { n: 1 } } });
    surface.send({ t: 'evt', topic: 'user', d: { kind: 'override' } });
    surface.send({ t: 'evt', topic: 'grant', d: { kind: 'expired' } });
    surface.send({ t: 'evt', topic: 'surface', d: { kind: 'added', surface: { forged: true } } });
    surface.send({ t: 'evt', topic: 'nav', d: { url: `${ORIGIN}/cart`, title: 'Cart' } });
    await until(() => observer.frames.some((f) => f.topic === 'nav'), 'nav event');
    await until(() => actOnly.frames.some((f) => f.topic === 'user'), 'user event');
    await actOnly.ok('hub.info');
    const topics = (c: RawConn) => c.frames.filter((f) => f.t === 'evt' && f.s === surface.session && ['ui', 'state', 'user', 'nav'].includes(f.topic)).map((f) => f.topic);
    expect(topics(observer)).toEqual(['ui', 'state', 'user', 'nav']);
    expect(topics(actOnly)).toEqual(['user']);
    for (const c of [observer, actOnly]) {
      expect(c.frames.some((f) => f.topic === 'grant'), 'grant').toBe(false);
      expect(c.frames.some((f) => f.topic === 'surface' && f.d?.surface?.forged), 'forged surface event').toBe(false);
    }
  });

  it('RQ-12 params nested too deeply to canonicalise are refused with E_BAD_ARGS and not forwarded; an unknown method is still E_UNKNOWN_METHOD', async () => {
    const { agent, surface, s } = await attached();
    let deep: unknown = 'x';
    for (let i = 0; i < 150; i++) deep = { d: deep };
    expect(await agent.code('act', { s, a: 'cart.add', args: { sku: deep } })).toBe('E_BAD_ARGS');
    expect(await agent.code('teleport.now', { s, deep })).toBe('E_UNKNOWN_METHOD');
    expect(surface.requests.some((f) => f.m === 'act')).toBe(false);
  });
});

describe('SPEC 8: grants and scopes', () => {
  it('GR-1 the hub intersects requested scopes with the credential cap and the hub policy', async () => {
    t = await startTestHub({ policy: 'kiosk', agents: [{ kid: 'default', key: AGENT_KEY, scopes: ['observe', 'act', 'ui'] }] });
    const s = await t.surface();
    const a = await t.agent();
    const r = await a.ok('surface.attach', { s: s.session, scopes: ['ui', 'act', 'observe', 'show'] });
    expect(s.requests.find((f) => f.m === 'attach')!.p.scopes).toEqual(['observe', 'act']);
    expect(r.grant.scopes).toEqual(['observe', 'act']);
    expect(await a.code('surface.attach', { s: s.session, scopes: ['ui', 'nav'] })).toBe('E_SCOPE');
  });

  it('GR-2 hub policy attach: deny refuses with E_DENIED', async () => {
    t = await startTestHub({ policy: { profile: 'open', attach: 'deny' } });
    const s = await t.surface();
    const a = await t.agent();
    expect(await a.code('surface.attach', { s: s.session, scopes: ['observe'] })).toBe('E_DENIED');
    expect(s.requests.some((f) => f.m === 'attach')).toBe(false);
  });

  it('GR-3 a surface refusal (E_CONSENT, E_DENIED) reaches the agent', async () => {
    t = await startTestHub();
    const s = await t.surface({ handler: () => new WireError('E_CONSENT', 'the user declined') });
    const a = await t.agent();
    expect(await a.code('surface.attach', { s: s.session, scopes: ['observe'] })).toBe('E_CONSENT');
    expect(await a.code('observe', { s: s.session })).toBe('E_NOT_ATTACHED');
  });

  it('GR-4 the attach result is {grant, surface, manifest} and the grant expires at min(hub ttl, surface ttl)', async () => {
    const before = Date.now();
    const { grant, s } = await attached({ policy: { profile: 'open', ttlMs: 60_000 } }, ['observe'], (f) => (f.m === 'attach' ? { scopes: f.p.scopes, ttlMs: 10_000 } : defaultSurfaceHandler(f)));
    expect(grant.grant.s).toBe(s);
    expect(grant.grant.scopes).toEqual(['observe']);
    expect(grant.grant.exp).toBeGreaterThanOrEqual(before + 10_000);
    expect(grant.grant.exp).toBeLessThanOrEqual(Date.now() + 10_000);
    expect(grant.surface.s).toBe(s);
    expect(grant.manifest.app.id).toBe('brew-kiosk');
  });

  it('GR-5 at expiry the grant ends: the surface gets detach, the agent a grant event, requests fail E_NOT_ATTACHED', async () => {
    const { agent, surface, s } = await attached({}, ['observe'], (f) => (f.m === 'attach' ? { scopes: f.p.scopes, ttlMs: 600 } : defaultSurfaceHandler(f)));
    await until(() => agent.frames.some((f) => f.t === 'evt' && f.topic === 'grant' && f.s === s && f.d.kind === 'expired'), 'grant expired event');
    await until(() => surface.requests.some((f) => f.m === 'detach' && f.ag === agent.session), 'detach');
    expect(await agent.code('observe', { s })).toBe('E_NOT_ATTACHED');
  });

  it('GR-6 a grant without a request for idleMs ends', async () => {
    const { agent, s } = await attached({ policy: { profile: 'open', idleMs: 600 } }, ['observe']);
    await until(() => agent.frames.some((f) => f.topic === 'grant' && f.s === s), 'grant event');
    expect(await agent.code('observe', { s })).toBe('E_NOT_ATTACHED');
  });

  it('GR-7 one attach at a time per agent and surface: a second concurrent attach is E_BUSY', async () => {
    let release: (() => void) | undefined;
    t = await startTestHub();
    const s = await t.surface({ handler: (f) => (f.m === 'attach' ? new Promise((r) => (release = () => r({ scopes: f.p.scopes, ttlMs: 60_000 }))) : defaultSurfaceHandler(f)) });
    const a = await t.agent();
    const first = a.request('surface.attach', { s: s.session, scopes: ['observe'] });
    await until(() => release !== undefined, 'attach forwarded');
    expect(await a.code('surface.attach', { s: s.session, scopes: ['observe'] })).toBe('E_BUSY');
    release!();
    expect((await first).ok).toBe(true);
  });

  it('GR-8 attach is rate limited per credential and surface: a burst of 3, then E_RATE', async () => {
    t = await startTestHub();
    const s = await t.surface();
    const a = await t.agent();
    const started = performance.now();
    for (let i = 0; i < 3; i++) expect(await a.code('surface.attach', { s: s.session, scopes: ['observe'] })).toBe('ok');
    const fourth = await a.code('surface.attach', { s: s.session, scopes: ['observe'] });
    // One token comes back every 2 s; on a very slow machine the fourth may legitimately pass.
    if (fourth === 'ok') expect(performance.now() - started).toBeGreaterThanOrEqual(1_900);
    else expect(fourth).toBe('E_RATE');
  });

  it('GR-9 attaching again replaces the grant: one grant per agent and surface', async () => {
    const { agent, s, grant } = await attached({}, ['observe', 'act']);
    const again = await agent.ok('surface.attach', { s, scopes: ['observe'] });
    expect(again.grant.id).not.toBe(grant.grant.id);
    expect(await agent.code('act', { s, a: 'cart.add', args: { sku: 'x' } })).toBe('E_SCOPE');
  });

  it('GR-10 detach ends the grant and tells the surface; later requests are E_NOT_ATTACHED', async () => {
    const { agent, surface, s } = await attached();
    expect(await agent.ok('surface.detach', { s })).toEqual({});
    await until(() => surface.requests.some((f) => f.m === 'detach'), 'detach');
    expect(await agent.code('observe', { s })).toBe('E_NOT_ATTACHED');
  });

  it('GR-11 when the agent disconnects the surface is told with detach', async () => {
    const { agent, surface } = await attached();
    agent.close();
    await until(() => surface.requests.some((f) => f.m === 'detach' && f.ag === agent.session), 'detach');
  });

  it('GR-12 Stop on the surface (evt grant revoked) ends the grant and the agent gets a grant event', async () => {
    const { agent, surface, s } = await attached();
    surface.send({ t: 'evt', topic: 'grant', ag: agent.session, d: { kind: 'revoked' } });
    await until(() => agent.frames.some((f) => f.topic === 'grant' && f.s === s && f.d.kind === 'revoked'), 'revoked');
    expect(await agent.code('observe', { s })).toBe('E_NOT_ATTACHED');
  });

  it('GR-13 a request without a grant is E_NOT_ATTACHED and one outside the grant scopes is E_SCOPE; neither reaches the surface', async () => {
    t = await startTestHub();
    const s = await t.surface();
    const a = await t.agent();
    expect(await a.code('observe', { s: s.session })).toBe('E_NOT_ATTACHED');
    await a.ok('surface.attach', { s: s.session, scopes: ['observe'] });
    expect(await a.code('act', { s: s.session, a: 'cart.add', args: { sku: 'x' } })).toBe('E_SCOPE');
    expect(await a.code('ui.click', { s: s.session, h: 'e1' })).toBe('E_SCOPE');
    expect(s.requests.map((f) => f.m)).toEqual(['attach']);
  });

  it('GR-14 session ids are labels: another agent cannot use a grant by naming its session', async () => {
    const { t: hub, agent, surface, s } = await attached();
    const other = await hub.agent();
    const r = await other.requestFrame({ t: 'req', id: 1, m: 'observe', p: { s }, ag: agent.session });
    expect(r.e.code).toBe('E_NOT_ATTACHED');
    expect(surface.requests.some((f) => f.m === 'observe')).toBe(false);
  });

  it('GR-15 without a live observe grant an agent sees the origin as url and the app name as title', async () => {
    t = await startTestHub();
    const s = await t.surface();
    const a = await t.agent();
    const reduced = (await a.ok('surfaces.list')).surfaces[0];
    expect([reduced.url, reduced.title]).toEqual([ORIGIN, 'Brew Kiosk']);
    await a.ok('surface.attach', { s: s.session, scopes: ['act'] });
    const still = (await a.ok('surfaces.list')).surfaces[0];
    expect([still.url, still.title]).toEqual([ORIGIN, 'Brew Kiosk']);
    await a.ok('surface.attach', { s: s.session, scopes: ['observe'] });
    const full = (await a.ok('surfaces.list')).surfaces[0];
    expect([full.url, full.title]).toEqual([`${ORIGIN}/menu`, 'Brew - Menu']);
  });

  it('GR-16 evt surface changed goes only to agents holding a grant on that surface', async () => {
    const { t: hub, agent, surface } = await attached();
    const outsider = await hub.agent();
    surface.send({ t: 'evt', topic: 'nav', d: { url: `${ORIGIN}/cart`, title: 'Cart' } });
    await until(() => agent.frames.some((f) => f.topic === 'surface' && f.d.kind === 'changed'), 'changed');
    await outsider.ok('hub.info');
    expect(outsider.frames.some((f) => f.topic === 'surface' && f.d.kind === 'changed')).toBe(false);
  });

  it('GR-17 one attach in flight per credential and surface across its sessions; a disconnect withdraws a pending attach with detach {why:"agent"}', async () => {
    let release: (() => void) | undefined;
    t = await startTestHub();
    const s = await t.surface({ handler: (f) => (f.m === 'attach' ? new Promise((r) => (release = () => r({ scopes: f.p.scopes, ttlMs: 60_000 }))) : defaultSurfaceHandler(f)) });
    const first = await t.agent();
    const twin = await t.agent();
    void first.request('surface.attach', { s: s.session, scopes: ['observe'] }).catch(() => {});
    await until(() => release !== undefined, 'attach forwarded');
    expect(await twin.code('surface.attach', { s: s.session, scopes: ['observe'] })).toBe('E_BUSY');
    first.close();
    await until(() => s.requests.some((f) => f.m === 'detach' && f.ag === first.session && f.p.why === 'agent'), 'detach {why:"agent"}');
    release!();
  });

  it('GR-18 a surface the credential may not attach to answers exactly like a missing one: E_NO_SURFACE on every method that takes s', async () => {
    t = await startTestHub({ agents: [{ kid: 'default', key: AGENT_KEY, surfaces: ['http://elsewhere.test'] }] });
    const s = await t.surface();
    const a = await t.agent();
    expect((await a.ok('surfaces.list')).surfaces).toEqual([]);
    const calls: Array<[string, Record<string, unknown>]> = [
      ['surface.attach', { scopes: ['observe'] }],
      ['surface.detach', {}],
      ['stream.open', { kind: 'pointer' }],
      ['observe', {}],
      ['act', { a: 'cart.add', args: { sku: 'x' } }],
    ];
    for (const [m, p] of calls) {
      const hidden = await a.request(m, { ...p, s: s.session });
      const missing = await a.request(m, { ...p, s: 's999' });
      expect(hidden.e, m).toEqual(missing.e);
      expect(hidden.e.code, m).toBe('E_NO_SURFACE');
    }
    expect(s.requests).toHaveLength(0);
  });

  it("GR-19 hub.info counts only the surfaces an agent may attach to and only its own credential's sessions", async () => {
    const key2 = AGENT_KEY.split('').reverse().join('');
    t = await startTestHub({ agents: [{ kid: 'default', key: AGENT_KEY, surfaces: ['http://elsewhere.test'] }, { kid: 'other', key: key2 }] });
    await t.surface();
    const limited = await t.agent();
    const o1 = await t.agent({ key: key2, kid: 'other' });
    await t.agent({ key: key2, kid: 'other' });
    expect(await limited.ok('hub.info')).toMatchObject({ surfaces: 0, agents: 1 });
    expect(await o1.ok('hub.info')).toMatchObject({ surfaces: 1, agents: 2 });
  });
});

describe('SPEC 11: pointer stream', () => {
  it('ST-1 stream.open needs the cursor scope and answers {ch, credit} with the credit the surface offered', async () => {
    const { agent, surface, s } = await attached({}, ['observe'], (f) => (f.m === 'stream.open' ? { credit: 64 } : defaultSurfaceHandler(f)));
    expect(await agent.code('stream.open', { s, kind: 'pointer' })).toBe('E_SCOPE');
    await agent.ok('surface.attach', { s, scopes: ['cursor'] });
    const r = await agent.ok('stream.open', { s, kind: 'pointer' });
    expect(r.credit).toBe(64);
    const fwd = surface.requests.find((f) => f.m === 'stream.open')!;
    expect(fwd.p).toEqual({ kind: 'pointer', ch: r.ch });
  });

  it('ST-2 pointer frames within credit reach the surface byte for byte; flow is relayed to the agent', async () => {
    const { agent, surface, s } = await attached({}, undefined, (f) => (f.m === 'stream.open' ? { credit: 8 } : defaultSurfaceHandler(f)));
    const { ch } = await agent.ok('stream.open', { s, kind: 'pointer' });
    const frame = pointerFrame(ch, 0, 0, 8);
    agent.sendBinary(frame);
    await until(() => surface.binaries.length === 1, 'forwarded frame');
    expect(surface.binaries[0].equals(frame)).toBe(true);
    surface.send({ t: 'flow', ch, credit: 4 });
    await until(() => agent.frames.some((f) => f.t === 'flow' && f.ch === ch && f.credit === 4), 'flow');
    agent.sendBinary(pointerFrame(ch, 8, 0, 4));
    await until(() => surface.binaries.length === 2, 'second frame');
  });

  it('ST-3 a frame that overruns the credit is not forwarded and the hub closes the stream', async () => {
    const { agent, surface, s } = await attached({}, undefined, (f) => (f.m === 'stream.open' ? { credit: 4 } : defaultSurfaceHandler(f)));
    const { ch } = await agent.ok('stream.open', { s, kind: 'pointer' });
    agent.sendBinary(pointerFrame(ch, 0, 0, 5));
    await until(() => surface.requests.some((f) => f.m === 'stream.close' && f.p.ch === ch), 'stream.close to the surface');
    agent.sendBinary(pointerFrame(ch, 5, 0, 1));
    expect(await agent.code('stream.close', { ch })).toBe('E_RATE');
    expect(surface.binaries).toHaveLength(0);
  });

  it('ST-4 the hub caps points per second at policy.pointerRate and closes the stream with E_RATE', async () => {
    const { agent, surface, s } = await attached({ policy: { profile: 'open', pointerRate: 10 } });
    const { ch } = await agent.ok('stream.open', { s, kind: 'pointer' });
    agent.sendBinary(pointerFrame(ch, 0, 0, 30));
    await until(() => surface.requests.some((f) => f.m === 'stream.close'), 'stream closed');
    expect(surface.binaries).toHaveLength(0);
    expect(await agent.code('stream.close', { ch })).toBe('E_RATE');
  });

  it('ST-5 a frame with no points is dropped unless it carries PTR_FLAG_END', async () => {
    const { agent, surface, s } = await attached();
    const { ch } = await agent.ok('stream.open', { s, kind: 'pointer' });
    agent.sendBinary(pointerFrame(ch, 0, 0, 0));
    const end = pointerFrame(ch, 0, PTR_FLAG_END, 0);
    agent.sendBinary(end);
    await until(() => surface.binaries.length >= 1, 'end frame');
    await agent.ok('hub.info');
    expect(surface.binaries).toHaveLength(1);
    expect(surface.binaries[0].equals(end)).toBe(true);
  });

  it('ST-6 stream.open fails with E_DENIED at the hub when its policy turns raw coordinates off', async () => {
    const { agent, surface, s } = await attached({ policy: 'kiosk' }, ['observe', 'cursor']);
    expect(await agent.code('stream.open', { s, kind: 'pointer' })).toBe('E_DENIED');
    expect(surface.requests.some((f) => f.m === 'stream.open')).toBe(false);
  });

  it('ST-7 a sender (the agent SDK) never has more points outstanding than its credit', async () => {
    t = await startTestHub();
    const surface = await t.surface({ handler: (f) => (f.m === 'stream.open' ? { credit: 4 } : defaultSurfaceHandler(f)) });
    const client = await connect({ url: t.url, key: AGENT_KEY, kid: 'default', name: 'sdk' });
    try {
      const handle = await client.attach(surface.session, { scopes: ['cursor'] });
      const stream = await handle.pointer();
      for (let i = 0; i < 10; i++) stream.push(i / 10, i / 10, 16);
      const points = () => surface.binaries.reduce((n, b) => n + b.readUInt16LE(8), 0);
      await until(() => points() >= 4, 'the first 4 points');
      // Give the sender every chance to overrun before credit comes back.
      await new Promise((r) => setTimeout(r, 300));
      expect(points()).toBe(4);
      const ch = surface.requests.find((f) => f.m === 'stream.open')!.p.ch;
      surface.send({ t: 'flow', ch, credit: 3 });
      await until(() => points() >= 7, 'three more points');
      await new Promise((r) => setTimeout(r, 300));
      expect(points()).toBe(7);
    } finally {
      client.close();
    }
  });

  it('ST-9 a sender (the agent SDK) that gives up on a stream for lack of credit still sends stream.close', async () => {
    // The SDK waits for credit no longer than the request timeout the hub announced.
    t = await startTestHub({ limits: { reqTimeoutMs: 500 } });
    const surface = await t.surface({ handler: (f) => (f.m === 'stream.open' ? { credit: 1 } : defaultSurfaceHandler(f)) });
    const client = await connect({ url: t.url, key: AGENT_KEY, kid: 'default', name: 'sdk' });
    try {
      const handle = await client.attach(surface.session, { scopes: ['cursor'] });
      const stream = await handle.pointer();
      for (let i = 0; i < 3; i++) stream.push(i / 10, i / 10, 16);
      await expect(stream.end()).rejects.toMatchObject({ code: 'E_TIMEOUT' });
      // Without it the hub would keep counting the stream against the session.
      await until(() => surface.requests.some((f) => f.m === 'stream.close'), 'stream.close at the surface');
    } finally {
      client.close();
    }
  });

  it('ST-8 the pointer rate is one budget for all streams of a credential on a surface, across its sessions', async () => {
    const { t: hub, agent, surface, s } = await attached({ policy: { profile: 'open', pointerRate: 10 } });
    const twin = await hub.agent();
    await twin.ok('surface.attach', { s, scopes: ['cursor'] });
    const a = await agent.ok('stream.open', { s, kind: 'pointer' });
    const b = await twin.ok('stream.open', { s, kind: 'pointer' });
    agent.sendBinary(pointerFrame(a.ch, 0, 0, 6));
    await until(() => surface.binaries.length === 1, 'first stream frame');
    twin.sendBinary(pointerFrame(b.ch, 0, 0, 6));
    await until(() => surface.requests.some((f) => f.m === 'stream.close' && f.p.ch === b.ch), 'second stream closed');
    expect(surface.binaries).toHaveLength(1);
    expect(await twin.code('stream.close', { ch: b.ch })).toBe('E_RATE');
  });

  it('CAP-3 an agent may hold 8 open streams; the next is E_BUSY', async () => {
    const { agent, s } = await attached();
    for (let i = 0; i < 8; i++) expect(await agent.code('stream.open', { s, kind: 'pointer' })).toBe('ok');
    expect(await agent.code('stream.open', { s, kind: 'pointer' })).toBe('E_BUSY');
  });
});

describe('SPEC 13: rate limits, capacity, audit, shutdown', () => {
  it('RL-1 requests over policy.rates for a scope fail with E_RATE and do not reach the surface', async () => {
    const { agent, surface, s } = await attached({ policy: { profile: 'open', rates: { observe: 1 } } });
    const answers = await Promise.all([1, 2, 3].map(() => agent.code('observe', { s })));
    expect(answers).toContain('E_RATE');
    expect(surface.requests.filter((f) => f.m === 'observe').length).toBe(answers.filter((x) => x === 'ok').length);
  });

  it("RL-2 the rate bucket is shared by all of a credential's sessions", async () => {
    const { t: hub, agent, s } = await attached({ policy: { profile: 'open', rates: { observe: 1 } } });
    const twin = await hub.agent();
    await twin.ok('surface.attach', { s, scopes: ['observe'] });
    const started = performance.now();
    expect(await agent.code('observe', { s })).toBe('ok');
    const second = await twin.code('observe', { s });
    if (second === 'ok') expect(performance.now() - started).toBeGreaterThanOrEqual(900);
    else expect(second).toBe('E_RATE');
  });

  it('CAP-1 a credential holds at most 4 sessions by default; the fifth is refused with E_BUSY', async () => {
    t = await startTestHub();
    for (let i = 0; i < 4; i++) await t.agent();
    const c = await t.open();
    const hs = await handshake(c, { role: 'agent', key: AGENT_KEY });
    // The refusal may come before welcome, or after key confirmation as a sealed bye.
    const code = hs.answer.t === 'bye' ? hs.answer.code : (c.live(), await closedWithBye(c));
    expect(code).toBe('E_BUSY');
  });

  it('CAP-2 the hub holds at most 64 surfaces by default; the next is refused with E_BUSY', { timeout: 60_000 }, async () => {
    t = await startTestHub();
    for (let i = 0; i < 64; i++) await t.surface();
    const c = await t.open({ origin: ORIGIN });
    const hs = await handshake(c, { role: 'surface', surface: { manifest: testManifest(), url: `${ORIGIN}/`, title: 'x' } });
    expect(hs.answer).toMatchObject({ t: 'bye', code: 'E_BUSY' });
  });

  it('AU-1 an audited request is recorded as accepted before it is forwarded, and its outcome refers to that record', async () => {
    let seenAtForward: unknown[] = [];
    const { t: hub, agent, s } = await attached({}, undefined, (f) => {
      // t is set by attached() before any act can arrive.
      if (f.m === 'act') seenAtForward = t!.audit.records.map((r) => ({ ...r }));
      return defaultSurfaceHandler(f);
    });
    await agent.ok('act', { s, a: 'cart.add', args: { sku: 'latte' } });
    await hub.hub.broker.flushAudit();
    const accepted = (seenAtForward as Array<Record<string, unknown>>).find((r) => r.method === 'act' && r.outcome === 'accepted');
    expect(accepted).toBeDefined();
    const outcome = hub.audit.records.find((r) => r.method === 'act' && r.outcome === 'ok');
    expect(outcome?.ref).toBe(accepted!.seq);
  });

  it('AU-2 arguments are logged as the SHA-256 of their canonical JSON, never in clear', async () => {
    const { t: hub, agent, s } = await attached();
    await agent.ok('act', { s, a: 'cart.add', args: { sku: 'secret-latte' } });
    await hub.hub.broker.flushAudit();
    const rec = hub.audit.records.find((r) => r.method === 'act' && r.outcome === 'ok')!;
    expect(rec.args).toBe(b64url(sha256(canonicalJson({ a: 'cart.add', args: { sku: 'secret-latte' } }))));
    expect(JSON.stringify(hub.audit.records)).not.toContain('secret-latte');
    for (const k of ['seq', 'ts', 'kind', 'agent', 'surface', 'method', 'action', 'outcome', 'ms', 'prev', 'hash']) expect(rec, k).toHaveProperty(k);
  });

  it('AU-3 the audit records connections, attach, detach, grant end and refused requests', async () => {
    const { t: hub, agent, s } = await attached();
    await agent.code('teleport.now', { s });
    await agent.ok('surface.detach', { s });
    await agent.code('observe', { s });
    await hub.hub.broker.flushAudit();
    const kinds = hub.audit.records.map((r) => `${r.kind}:${r.outcome}`);
    expect(kinds.filter((k) => k.startsWith('connect:ok'))).toHaveLength(2);
    expect(kinds).toContain('attach:ok');
    expect(kinds).toContain('detach:ok');
    expect(kinds.some((k) => k.startsWith('grant.end:'))).toBe(true);
    expect(kinds).toContain('request:E_NOT_ATTACHED');
  });

  it('AU-4 the chain verifies independently: hash = HMAC-SHA256(auditKey, prev + "\\n" + canonical record without hash)', async () => {
    const auditKey = b64url(sha256('conformance audit key'));
    const { t: hub, agent, s } = await attached({ auditKey });
    await agent.ok('act', { s, a: 'cart.add', args: { sku: 'latte' } });
    await hub.hub.broker.flushAudit();
    let prev = '';
    for (const r of hub.audit.records) {
      const { hash, ...rest } = r as unknown as Record<string, unknown>;
      expect(rest.prev, `seq ${rest.seq}`).toBe(prev);
      expect(hash, `seq ${rest.seq}`).toBe(b64url(hmac(auditKey, `${prev}\n${canonicalJson(rest)}`)));
      prev = hash as string;
    }
    expect(hub.hub.broker.auditHead()).toEqual({ seq: hub.audit.records.at(-1)!.seq, hash: prev });
  });

  it('AU-5 refusal records are bounded to 20 per second per connection; the excess becomes one suppressed record', async () => {
    t = await startTestHub();
    const s = await t.surface();
    const a = await t.agent();
    await Promise.all(Array.from({ length: 30 }, () => a.code('observe', { s: s.session })));
    await until(() => t!.audit.records.some((r) => r.outcome === 'suppressed'), 'suppressed record', 10_000);
    const refused = t.audit.records.filter((r) => r.outcome === 'E_NOT_ATTACHED');
    const sup = t.audit.records.find((r) => r.outcome === 'suppressed')!;
    expect(refused.length).toBeLessThanOrEqual(20);
    expect(refused.length + (sup.count ?? 0)).toBe(30);
  });

  it('RL-3 hub.info and surfaces.list share one bucket per credential: 10 a second, burst 20', async () => {
    t = await startTestHub();
    const a = await t.agent();
    const twin = await t.agent();
    const started = performance.now();
    const answers = await Promise.all(Array.from({ length: 30 }, (_, i) => (i % 2 ? a : twin).code(i % 3 ? 'hub.info' : 'surfaces.list')));
    const elapsed = (performance.now() - started) / 1000;
    expect(answers).toContain('E_RATE');
    expect(answers.filter((x) => x === 'ok').length).toBeLessThanOrEqual(20 + Math.ceil(elapsed * 10) + 1);
  });

  it('CAP-4 admissions are rate limited: surfaces per origin, agents per credential (E_RATE); a full hub answers E_BUSY first', async () => {
    t = await startTestHub({ surfaceAdmission: { rate: 0.001, burst: 1 }, agentAdmission: { rate: 0.001, burst: 1 } });
    await t.surface();
    const s2 = await t.open({ origin: ORIGIN });
    expect((await handshake(s2, { role: 'surface', surface: { manifest: testManifest(), url: `${ORIGIN}/`, title: 'x' } })).answer).toMatchObject({ t: 'bye', code: 'E_RATE' });
    await t.agent();
    const a2 = await t.open();
    expect((await handshake(a2, { role: 'agent', key: AGENT_KEY })).answer).toMatchObject({ t: 'bye', code: 'E_RATE' });
    await t.close();
    t = await startTestHub({ maxSurfaces: 1, surfaceAdmission: { rate: 0.001, burst: 1 } });
    await t.surface();
    const full = await t.open({ origin: ORIGIN });
    expect((await handshake(full, { role: 'surface', surface: { manifest: testManifest(), url: `${ORIGIN}/`, title: 'x' } })).answer).toMatchObject({ t: 'bye', code: 'E_BUSY' });
  });

  it('CFG-1 malformed configuration is refused; a mistyped restriction never means "any"', () => {
    const base = { agents: [{ kid: 'default', key: AGENT_KEY }], surfaces: { origins: [ORIGIN] } };
    const bad: unknown[] = [
      { ...base, surfaces: { origins: ORIGIN } },
      { ...base, agents: [{ kid: 'default', key: AGENT_KEY, surfaces: 'http://elsewhere.test' }] },
      { ...base, agents: [{ kid: 'default', key: AGENT_KEY, origins: 'http://assistant.test' }] },
      { ...base, agents: [{ kid: 'default', key: AGENT_KEY, scopes: ['observe', 'admin'] }] },
      { ...base, surfaces: { origins: [ORIGIN], requireKey: 'yes' } },
      { ...base, limits: { heartbeatMs: 0 } },
      { ...base, agents: [{ kid: 'default', key: 'short' }] },
    ];
    for (const c of bad) expect(() => new Broker(c as BrokerConfig), JSON.stringify(c)).toThrow(TypeError);
    const ok = new Broker(base);
    ok.close();
  });

  it('AU-6 with an audit key args is HMAC-SHA256(auditKey, canonical JSON); show.toast, show.highlight and stream.open are audited, cursor.* and show.clear are not', async () => {
    const auditKey = b64url(sha256('conformance audit key 2'));
    const { t: hub, agent, s } = await attached({ auditKey });
    await agent.ok('act', { s, a: 'cart.add', args: { sku: 'latte' } });
    await agent.ok('show.toast', { s, text: 'hi' });
    await agent.ok('show.highlight', { s, h: 'e1' });
    await agent.ok('stream.open', { s, kind: 'pointer' });
    await agent.ok('cursor.move', { s, to: 'e1' });
    await agent.ok('show.clear', { s });
    await hub.hub.broker.flushAudit();
    const recs = hub.audit.records;
    const act = recs.find((r) => r.method === 'act' && r.outcome === 'ok')!;
    expect(act.args).toBe(b64url(hmac(auditKey, canonicalJson({ a: 'cart.add', args: { sku: 'latte' } }))));
    for (const m of ['show.toast', 'show.highlight', 'stream.open']) expect(recs.some((r) => r.method === m && r.outcome === 'accepted'), m).toBe(true);
    for (const m of ['cursor.move', 'show.clear']) expect(recs.some((r) => r.method === m), m).toBe(false);
  });

  it('SH-1 on shutdown the hub sends bye {code:"OK"} to every peer', async () => {
    const { t: hub, agent, surface } = await attached();
    await hub.hub.close();
    expect(await closedWithBye(agent)).toBe('OK');
    expect(await closedWithBye(surface)).toBe('OK');
  });
});
