import { afterEach, describe, expect, it } from 'vitest';
import { decodeFrame, encodeFrame, hubProof, linkPair, manifestDigest, peerProof, randomToken, validateManifest } from '@reins/core';
import type { Frame } from '@reins/core';
import type { Broker } from '../src/broker.js';
import { KEY, ORIGIN, SURFACE_KEY, connectAgent, connectSurface, makeBroker, manifest, rejectsWith, until } from './helpers.js';

let broker: Broker | undefined;
afterEach(() => broker?.close());

describe('agent authentication', () => {
  it('admits an agent with the right key and numbers sessions', async () => {
    ({ broker } = makeBroker());
    const a1 = await connectAgent(broker);
    const a2 = await connectAgent(broker);
    expect(a1.welcome.session).toBe('a1');
    expect(a2.welcome.session).toBe('a2');
    expect(a1.welcome.role).toBe('agent');
    expect(typeof a1.welcome.proof).toBe('string');
    expect(broker.info().agents).toBe(2);
  });

  it('refuses a wrong key, a missing proof and an unknown kid with E_AUTH', async () => {
    ({ broker } = makeBroker());
    const e1 = await rejectsWith(connectAgent(broker, { key: randomToken(32) }), 'E_AUTH');
    await rejectsWith(connectAgent(broker, { key: null }), 'E_AUTH');
    await rejectsWith(connectAgent(broker, { kid: 'nobody' }), 'E_AUTH');
    expect(e1.message).not.toContain(KEY);
    expect(broker.info().agents).toBe(0);
  });

  it('sends a hub proof that verifies against the shared key', async () => {
    ({ broker } = makeBroker());
    const [hubSide, mine] = linkPair();
    const got: Frame[] = [];
    mine.onmessage = (d) => got.push(decodeFrame(d as string));
    broker.accept(hubSide);
    await until(() => got.length === 1, 'challenge');
    const ch = got[0]!;
    if (ch.t !== 'challenge') throw new Error('expected challenge');
    expect(ch.v).toContain('0.1');
    const cnonce = randomToken(32);
    const fields = { role: 'agent' as const, kid: 'default', nonce: ch.nonce, cnonce };
    mine.send(encodeFrame({ t: 'hello', v: '0.1', role: 'agent', name: 'manual', cnonce, auth: { kid: 'default', proof: await peerProof(KEY, fields) } }));
    await until(() => got.length === 2, 'welcome');
    const w = got[1]!;
    if (w.t !== 'welcome') throw new Error('expected welcome');
    expect(w.proof).toBe(await hubProof(KEY, fields));
    expect(w.proof).not.toBe(await hubProof(randomToken(32), fields));
    mine.close();
  });

  it('closes a peer that sends something other than hello first', async () => {
    ({ broker } = makeBroker());
    const [hubSide, mine] = linkPair();
    const got: Frame[] = [];
    mine.onmessage = (d) => got.push(decodeFrame(d as string));
    broker.accept(hubSide);
    await until(() => got.length === 1);
    mine.send(encodeFrame({ t: 'ping', ts: 1 }));
    await until(() => got.length === 2);
    expect(got[1]).toMatchObject({ t: 'bye', code: 'E_BAD_FRAME' });
    await until(() => !mine.open);
  });

  it('refuses a hello with an unsupported version', async () => {
    ({ broker } = makeBroker());
    const [hubSide, mine] = linkPair();
    const got: Frame[] = [];
    mine.onmessage = (d) => got.push(decodeFrame(d as string));
    broker.accept(hubSide);
    await until(() => got.length === 1);
    mine.send(encodeFrame({ t: 'hello', v: '9.9', role: 'agent', name: 'x', cnonce: randomToken(32) }));
    await until(() => got.length === 2);
    expect(got[1]).toMatchObject({ t: 'bye', code: 'E_VERSION' });
  });

  it('answers failed proofs late, each recent failure doubling the delay, and never delays a correct one', async () => {
    let t = 1_000_000;
    ({ broker } = makeBroker({ now: () => t }));
    const timed = async (p: Promise<unknown>): Promise<number> => {
      const t0 = performance.now();
      await p.catch(() => {});
      return performance.now() - t0;
    };
    const d1 = await timed(rejectsWith(connectAgent(broker, { key: randomToken(32) }), 'E_AUTH'));
    const d2 = await timed(rejectsWith(connectAgent(broker, { key: randomToken(32) }), 'E_AUTH'));
    const d3 = await timed(rejectsWith(connectAgent(broker, { key: randomToken(32) }), 'E_AUTH'));
    expect(d1).toBeGreaterThanOrEqual(190);
    expect(d2).toBeGreaterThanOrEqual(390);
    expect(d3).toBeGreaterThanOrEqual(790);
    // The right key goes straight through.
    const ok = await timed(connectAgent(broker));
    expect(ok).toBeLessThan(150);
    // Failures older than a minute no longer count.
    t += 60_001;
    const d4 = await timed(rejectsWith(connectAgent(broker, { key: randomToken(32) }), 'E_AUTH'));
    expect(d4).toBeLessThan(390);
  });
});

describe('browser-origin agents', () => {
  it('refuses an agent with an Origin when its credential lists no origins', async () => {
    ({ broker } = makeBroker());
    await rejectsWith(connectAgent(broker, { meta: { origin: 'http://localhost:3000' } }), 'E_ORIGIN');
  });

  it('admits an agent from a listed origin and refuses other origins', async () => {
    ({ broker } = makeBroker({ agents: [{ kid: 'default', key: KEY, origins: ['http://localhost:3000'] }] }));
    await connectAgent(broker, { meta: { origin: 'http://localhost:3000' } });
    await rejectsWith(connectAgent(broker, { meta: { origin: 'http://localhost:3001' } }), 'E_ORIGIN');
    await rejectsWith(connectAgent(broker, { meta: { origin: 'https://evil.example' } }), 'E_ORIGIN');
  });
});

describe('surface admission', () => {
  it('admits a surface from an allowed origin', async () => {
    ({ broker } = makeBroker());
    const s = await connectSurface(broker);
    expect(s.welcome.session).toBe('s1');
    expect(s.welcome.role).toBe('surface');
    expect(s.welcome.proof).toBeUndefined();
    expect(broker.info().surfaces).toBe(1);
  });

  it('refuses a surface whose origin is not allowed, or that has no origin', async () => {
    ({ broker } = makeBroker({ surfaces: { origins: ['http://localhost:5173'] } }));
    await rejectsWith(connectSurface(broker, { origin: 'http://localhost:9999', url: 'http://localhost:9999/' }), 'E_ORIGIN');
    await rejectsWith(connectSurface(broker, { origin: 'https://evil.example', url: 'https://evil.example/' }), 'E_ORIGIN');
    await rejectsWith(connectSurface(broker, { origin: null }), 'E_ORIGIN');
  });

  it('refuses a surface whose url has another origin', async () => {
    ({ broker } = makeBroker());
    await rejectsWith(connectSurface(broker, { url: 'http://localhost:8080/page' }), 'E_ORIGIN');
  });

  it('refuses a bad manifest', async () => {
    ({ broker } = makeBroker());
    const bad = { ...manifest(), actions: [{ name: 'Bad Name', description: 'x', risk: 'safe' }] };
    const e = await rejectsWith(connectSurface(broker, { manifest: bad }), 'E_BAD_ARGS');
    expect(e.message).toMatch(/manifest/);
  });

  it('requires a surface key when requireKey is set', async () => {
    ({ broker } = makeBroker({ surfaces: { origins: ['http://localhost:*'], requireKey: true, keys: { 'brew-kiosk': SURFACE_KEY } } }));
    await rejectsWith(connectSurface(broker), 'E_AUTH');
    await rejectsWith(connectSurface(broker, { key: randomToken(32) }), 'E_AUTH');
    await rejectsWith(connectSurface(broker, { key: SURFACE_KEY, kid: 'other-app' }), 'E_AUTH');
    const s = await connectSurface(broker, { key: SURFACE_KEY });
    expect(typeof s.welcome.proof).toBe('string');
  });

  it('checks an offered surface key even without requireKey', async () => {
    ({ broker } = makeBroker({ surfaces: { origins: ['http://localhost:*'], keys: { 'brew-kiosk': SURFACE_KEY } } }));
    await rejectsWith(connectSurface(broker, { key: randomToken(32) }), 'E_AUTH');
    await connectSurface(broker, { key: SURFACE_KEY });
  });

  it('refuses a manifest that does not match the pinned digest', async () => {
    const digest = await manifestDigest(validateManifest(manifest()));
    ({ broker } = makeBroker({ surfaces: { origins: ['http://localhost:*'], pins: { 'brew-kiosk': digest } } }));
    await connectSurface(broker);
    const changed = manifest();
    changed.actions[0]!.risk = 'dangerous';
    await rejectsWith(connectSurface(broker, { manifest: changed }), 'E_DENIED');
    // Other app ids are not pinned.
    await connectSurface(broker, { manifest: manifest('other-app') });
  });
});

describe('capacity and shutdown', () => {
  it('refuses agents and surfaces beyond capacity with E_BUSY', async () => {
    ({ broker } = makeBroker({ maxAgents: 1, maxSurfaces: 1 }));
    await connectAgent(broker);
    await rejectsWith(connectAgent(broker), 'E_BUSY');
    await connectSurface(broker);
    await rejectsWith(connectSurface(broker), 'E_BUSY');
  });

  it('close() says bye OK to every peer', async () => {
    const made = makeBroker();
    const a = await connectAgent(made.broker);
    const s = await connectSurface(made.broker);
    made.broker.close();
    await until(() => a.closed !== undefined && s.closed !== undefined);
    expect(a.closed).toBe('OK');
    expect(s.closed).toBe('OK');
    await rejectsWith(connectAgent(made.broker), 'E_BUSY');
  });

  it('reports itself in hub.info and the welcome limits', async () => {
    ({ broker } = makeBroker({ name: 'test-hub', limits: { reqTimeoutMs: 1234 } }));
    const a = await connectAgent(broker);
    expect(a.welcome.limits.reqTimeoutMs).toBe(1234);
    const info = await a.peer.request('hub.info');
    expect(info).toMatchObject({ name: 'test-hub', v: ['0.2', '0.1'], profile: 'open', agents: 1, surfaces: 0 });
  });

  it('surface origin shows up in surfaces.list, the URL and title once the agent may observe', async () => {
    ({ broker } = makeBroker());
    const a = await connectAgent(broker);
    await connectSurface(broker);
    const r = await a.peer.request<{ surfaces: Array<Record<string, unknown>> }>('surfaces.list');
    expect(r.surfaces).toHaveLength(1);
    expect(r.surfaces[0]).toMatchObject({ s: 's1', origin: ORIGIN, url: ORIGIN, title: 'Brew Kiosk', attached: false, profile: 'open' });
    await a.peer.request('surface.attach', { s: 's1', scopes: ['observe'] });
    const r2 = await a.peer.request<{ surfaces: Array<Record<string, unknown>> }>('surfaces.list');
    expect(r2.surfaces[0]).toMatchObject({ s: 's1', origin: ORIGIN, url: `${ORIGIN}/`, title: 'Brew', attached: true });
  });
});
