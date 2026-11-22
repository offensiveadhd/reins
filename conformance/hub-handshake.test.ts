// SPEC sections 4, 5 and 16 against a hub on port 0, with hand-built frames on raw sockets.
import { afterEach, describe, expect, it } from 'vitest';
import { clientConnect, linkPair } from '@reins/core';
import { startHub } from '@reins/hub';
import { b64url, handshake, proof, sha256 } from './lib/wire.js';
import type { RawConn } from './lib/wire.js';
import { AGENT_KEY, ORIGIN, SURFACE_KEY, startTestHub, testManifest, until } from './lib/hub.js';
import type { TestHub } from './lib/hub.js';
import { canonicalJson } from './lib/canon.js';

let t: TestHub | undefined;
afterEach(async () => {
  await t?.close();
  t = undefined;
});

const surfaceHello = (url = `${ORIGIN}/`) => ({ manifest: testManifest(), url, title: 'Brew' });

/** Wait for the connection to close; return the bye frame it got first, if any. */
async function byeThenClose(c: RawConn): Promise<{ bye?: { code: string }; code: number }> {
  let bye: { code: string } | undefined;
  for (;;) {
    try {
      const m = await c.next(15_000);
      if (m.kind === 'text' && m.frame?.t === 'bye') bye = m.frame as { code: string };
    } catch {
      break;
    }
  }
  const info = await c.closed;
  return { bye, code: info.code };
}

describe('SPEC 5: challenge, hello, welcome', () => {
  it('HS-1 the hub speaks first with challenge {v, nonce, hub}; the nonce is 32 fresh bytes', async () => {
    t = await startTestHub();
    const a = await t.open();
    const b = await t.open();
    const ca = await a.nextFrame();
    const cb = await b.nextFrame();
    expect(ca.t).toBe('challenge');
    expect(ca.v).toEqual(['0.2', '0.1']);
    expect(typeof ca.hub.name).toBe('string');
    expect(typeof ca.hub.ver).toBe('string');
    expect(Buffer.from(ca.nonce, 'base64url').length).toBe(32);
    expect(b64url(Buffer.from(ca.nonce, 'base64url'))).toBe(ca.nonce);
    expect(ca.nonce).not.toBe(cb.nonce);
  });

  it('HS-2 a correct agent proof is answered with welcome {v, session, role, limits, proof} and the hub proof verifies', async () => {
    t = await startTestHub();
    const c = await t.open();
    const hs = await handshake(c, { role: 'agent', key: AGENT_KEY });
    const w = hs.welcome!;
    // The version the hello named: this peer takes the first one in the hub's list.
    expect(w.v).toBe('0.2');
    expect(w.role).toBe('agent');
    expect(typeof w.session).toBe('string');
    for (const k of ['maxText', 'maxBinary', 'heartbeatMs', 'reqTimeoutMs', 'consentTimeoutMs']) expect(typeof w.limits[k], k).toBe('number');
    // handshake() already compared w.proof with HMAC(key, "reins.v1.hub\n...") computed here.
    expect(w.proof).toBe(proof('reins.v1.hub', AGENT_KEY, { role: 'agent', kid: 'default', nonce: hs.challenge.nonce, cnonce: JSON.parse(hs.helloText).cnonce }));
  });

  it('HS-3 a wrong proof is answered with bye E_AUTH and the connection is closed', async () => {
    t = await startTestHub();
    const c = await t.open();
    const hs = await handshake(c, { role: 'agent', key: 'x'.repeat(43) });
    expect(hs.answer).toMatchObject({ t: 'bye', code: 'E_AUTH' });
    await c.closed;
  });

  it('HS-3 an unknown kid is answered with bye E_AUTH', async () => {
    t = await startTestHub();
    const c = await t.open();
    const hs = await handshake(c, { role: 'agent', key: AGENT_KEY, kid: 'nobody' });
    expect(hs.answer).toMatchObject({ t: 'bye', code: 'E_AUTH' });
  });

  it('HS-4 agents must authenticate: an agent hello without auth is refused with E_AUTH', async () => {
    t = await startTestHub();
    const c = await t.open();
    const hs = await handshake(c, { role: 'agent' });
    expect(hs.answer).toMatchObject({ t: 'bye', code: 'E_AUTH' });
  });

  it('HS-5 a failed proof is answered after a delay of at least 200 ms that doubles with each failure', async () => {
    t = await startTestHub();
    const times: number[] = [];
    for (let i = 0; i < 2; i++) {
      const c = await t.open();
      const challenge = await c.nextFrame();
      const cnonce = b64url(sha256(`c${i}`));
      const started = performance.now();
      c.send({ t: 'hello', v: '0.1', role: 'agent', name: 'x', cnonce, auth: { kid: 'default', proof: proof('reins.v1.auth', 'y'.repeat(43), { role: 'agent', kid: 'default', nonce: challenge.nonce, cnonce }) } });
      const bye = await c.nextFrame();
      times.push(performance.now() - started);
      expect(bye).toMatchObject({ t: 'bye', code: 'E_AUTH' });
    }
    // Timers may fire a millisecond or two early; allow 5 %.
    expect(times[0]).toBeGreaterThanOrEqual(190);
    expect(times[1]).toBeGreaterThanOrEqual(380);
  });

  it('HS-6 a correct proof is not refused because other proofs failed', async () => {
    t = await startTestHub();
    for (let i = 0; i < 3; i++) {
      const bad = await t.open();
      expect((await handshake(bad, { role: 'agent', key: 'z'.repeat(43) })).answer.code).toBe('E_AUTH');
    }
    const good = await t.agent();
    expect(good.hs.welcome?.t).toBe('welcome');
  });

  it('HS-7 more than 16 pending handshakes: further connections are closed with E_BUSY', async () => {
    t = await startTestHub();
    const pending: RawConn[] = [];
    for (let i = 0; i < 16; i++) {
      const c = await t.open();
      expect((await c.nextFrame()).t).toBe('challenge');
      pending.push(c);
    }
    const extra = await t.open();
    const first = await extra.nextFrame();
    expect(first).toMatchObject({ t: 'bye', code: 'E_BUSY' });
    await extra.closed;
  });

  it('HS-8 a peer that sends anything but hello first is closed', async () => {
    t = await startTestHub();
    const c = await t.open();
    await c.nextFrame();
    c.send({ t: 'req', id: 1, m: 'hub.info' });
    const r = await byeThenClose(c);
    expect(r.bye?.code).not.toBe('OK');
  });

  it('HS-9 a peer that sends no hello within 5 s is closed', { timeout: 30_000 }, async () => {
    t = await startTestHub();
    const c = await t.open();
    await c.nextFrame();
    const started = performance.now();
    await c.closed;
    const waited = performance.now() - started;
    expect(waited).toBeGreaterThanOrEqual(4_500);
    expect(waited).toBeLessThan(25_000);
  });

  it('HS-10 keys shorter than 32 characters are rejected when the hub is configured', async () => {
    const short = 'k'.repeat(31);
    await expect(startHub({ port: 0, agents: [{ kid: 'default', key: short }], surfaces: { origins: [ORIGIN] } })).rejects.toThrow();
    await expect(startHub({ port: 0, agents: [], surfaces: { origins: [ORIGIN], keys: { 'brew-kiosk': short } } })).rejects.toThrow();
  });

  it('HS-11 a peer holding a key verifies welcome.proof and closes on mismatch', async () => {
    const [hubSide, peerSide] = linkPair();
    const sent: string[] = [];
    let closed = false;
    hubSide.onclose = () => (closed = true);
    hubSide.onmessage = (d) => {
      sent.push(d as string);
      const hello = JSON.parse(d as string);
      if (hello.t !== 'hello') return;
      // A squatter that does not hold the key cannot produce the hub proof.
      hubSide.send(JSON.stringify({ t: 'welcome', v: '0.1', session: 'a1', role: 'agent', limits: { maxText: 262144, maxBinary: 16384, heartbeatMs: 15000, reqTimeoutMs: 15000, consentTimeoutMs: 60000 }, proof: b64url(sha256('wrong')) }));
    };
    hubSide.send(JSON.stringify({ t: 'challenge', v: ['0.1'], nonce: b64url(sha256('n')), hub: { name: 'squatter', ver: '0' } }));
    await expect(clientConnect(peerSide, { role: 'agent', name: 'a', kid: 'default', key: AGENT_KEY })).rejects.toMatchObject({ code: 'E_AUTH' });
    await until(() => closed, 'the peer to close');
  });
});

describe('SPEC 5: sealed sessions and key confirmation', () => {
  it('HS-12 after welcome the hub answers the sealed ping with a sealed pong, and every later hub message is sealed', async () => {
    t = await startTestHub();
    const a = await t.agent();
    expect(a.hs.pong).toMatchObject({ t: 'pong', ts: 4242 });
    const info = await a.ok('hub.info');
    expect(info.v).toEqual(['0.2', '0.1']);
    expect(a.badMac).toBe(false);
  });

  it('HS-13 a sealed message that does not verify closes the connection and is not delivered', async () => {
    t = await startTestHub();
    const a = await t.agent();
    const text = JSON.stringify({ t: 'req', id: 1, m: 'hub.info' });
    a.sendRaw(`${b64url(sha256('not a mac'))}.${text}`);
    await a.closed;
    expect(a.frames.find((f) => f.t === 'res')).toBeUndefined();
  });

  it('HS-14 a replayed sealed message closes the connection', async () => {
    t = await startTestHub();
    const a = await t.agent();
    await a.ok('hub.info');
    const wire = a.lastWire;
    a.sendRaw(wire);
    await a.closed;
  });

  it('HS-15 a clear-text frame inside a sealed session closes the connection', async () => {
    t = await startTestHub();
    const a = await t.agent();
    a.sendRaw(JSON.stringify({ t: 'req', id: 9, m: 'hub.info' }));
    await a.closed;
  });

  it('HS-16 the hub registers a keyed peer only after key confirmation', async () => {
    t = await startTestHub({ surfaces: { origins: [ORIGIN], keys: { 'brew-kiosk': SURFACE_KEY } } });
    const agent = await t.agent();
    const s = await t.open({ origin: ORIGIN });
    const hs = await handshake(s, { role: 'surface', key: SURFACE_KEY, kid: 'brew-kiosk', surface: surfaceHello(), noConfirm: true });
    expect(hs.welcome?.proof).toBeTypeOf('string');
    const before = await agent.ok('surfaces.list');
    expect(before.surfaces).toEqual([]);
    s.send({ t: 'ping', ts: 7 });
    expect(await s.nextFrame()).toEqual({ t: 'pong', ts: 7 });
    await until(() => agent.frames.some((f) => f.t === 'evt' && f.topic === 'surface' && f.d?.kind === 'added'), 'surface added event');
    const after = await agent.ok('surfaces.list');
    expect(after.surfaces.map((x: { s: string }) => x.s)).toEqual([hs.welcome!.session]);
  });

  it('HS-17 a keyed peer that never confirms is closed after about 5 s', { timeout: 30_000 }, async () => {
    t = await startTestHub();
    const c = await t.open();
    const started = performance.now();
    const hs = await handshake(c, { role: 'agent', key: AGENT_KEY, noConfirm: true });
    expect(hs.welcome).toBeDefined();
    await c.closed;
    expect(performance.now() - started).toBeGreaterThanOrEqual(4_500);
  });
});

describe('SPEC 5: agents and surfaces', () => {
  it('HS-18 an agent connecting with an Origin header is admitted only if the credential lists that origin', async () => {
    t = await startTestHub({
      agents: [
        { kid: 'default', key: AGENT_KEY, origins: ['http://assistant.test'] },
        { kid: 'other', key: AGENT_KEY.split('').reverse().join('') },
      ],
      surfaces: { origins: [ORIGIN] },
    });
    const ok = await t.open({ origin: 'http://assistant.test' });
    expect((await handshake(ok, { role: 'agent', key: AGENT_KEY })).welcome).toBeDefined();
    // `other` lists no origins; ORIGIN passes the upgrade check because surfaces may use it.
    const no = await t.open({ origin: ORIGIN });
    const hs = await handshake(no, { role: 'agent', key: AGENT_KEY.split('').reverse().join(''), kid: 'other' });
    expect(hs.answer.t).toBe('bye');
    await no.closed;
  });

  it('HS-19 the name shown to users is the credential name, else the declared name without control characters, cut to 64', async () => {
    t = await startTestHub({
      agents: [
        { kid: 'default', key: AGENT_KEY },
        { kid: 'other', key: AGENT_KEY.split('').reverse().join(''), name: 'Operator Name' },
      ],
    });
    const s = await t.surface();
    const declared = `Bot\u0007\u001b[31m${'n'.repeat(80)}`;
    const a = await t.agent({ name: declared });
    await a.ok('surface.attach', { s: s.session, scopes: ['observe'] });
    const b = await t.agent({ key: AGENT_KEY.split('').reverse().join(''), kid: 'other', name: 'Declared' });
    await b.ok('surface.attach', { s: s.session, scopes: ['observe'] });
    const names = s.requests.filter((f) => f.m === 'attach').map((f) => f.p.agent.name as string);
    expect(names[0]).toBe(`Bot[31m${'n'.repeat(80)}`.slice(0, 64));
    expect(names[1]).toBe('Operator Name');
  });

  it('HS-20 a surface is admitted only from an allowlisted origin, exact or scheme://host:*', async () => {
    t = await startTestHub({ agents: [{ kid: 'default', key: AGENT_KEY, origins: ['http://assistant.test'] }], surfaces: { origins: ['http://localhost:*'] } });
    const ok = await t.open({ origin: 'http://localhost:4321' });
    expect((await handshake(ok, { role: 'surface', surface: surfaceHello('http://localhost:4321/x') })).welcome).toBeDefined();
    // Allowed for an agent credential, so the upgrade passes; not on the surface list.
    const bad = await t.open({ origin: 'http://assistant.test' });
    expect((await handshake(bad, { role: 'surface', surface: surfaceHello('http://assistant.test/') })).answer.t).toBe('bye');
    // No Origin header at all.
    const none = await t.open();
    expect((await handshake(none, { role: 'surface', surface: surfaceHello() })).answer.t).toBe('bye');
  });

  it('HS-21 hello.surface.url must have the connection origin', async () => {
    t = await startTestHub();
    const c = await t.open({ origin: ORIGIN });
    const hs = await handshake(c, { role: 'surface', surface: surfaceHello('http://elsewhere.test/') });
    expect(hs.answer.t).toBe('bye');
  });

  it('HS-22 with requireKey a surface without a key is refused with E_AUTH and one with the key is sealed', async () => {
    t = await startTestHub({ surfaces: { origins: [ORIGIN], requireKey: true, keys: { 'brew-kiosk': SURFACE_KEY } } });
    const no = await t.open({ origin: ORIGIN });
    expect((await handshake(no, { role: 'surface', surface: surfaceHello() })).answer).toMatchObject({ t: 'bye', code: 'E_AUTH' });
    const yes = await t.open({ origin: ORIGIN });
    const hs = await handshake(yes, { role: 'surface', key: SURFACE_KEY, kid: 'brew-kiosk', surface: surfaceHello() });
    expect(hs.pong).toBeDefined();
    expect(yes.sealed).toBe(true);
  });

  it('HS-23 a hub that pins an app id to a manifest digest refuses a different manifest', async () => {
    const digest = b64url(sha256(canonicalJson(testManifest())));
    t = await startTestHub({ surfaces: { origins: [ORIGIN], pins: { 'brew-kiosk': digest } } });
    const ok = await t.open({ origin: ORIGIN });
    expect((await handshake(ok, { role: 'surface', surface: surfaceHello() })).welcome).toBeDefined();
    const changed = { ...surfaceHello(), manifest: testManifest({ views: [] }) };
    const bad = await t.open({ origin: ORIGIN });
    expect((await handshake(bad, { role: 'surface', surface: changed })).answer.t).toBe('bye');
  });

  it('HS-24 the hub computes the manifest digest as base64url SHA-256 of the canonical JSON', async () => {
    t = await startTestHub();
    const s = await t.surface();
    const a = await t.agent();
    const { surfaces } = await a.ok('surfaces.list');
    expect(surfaces[0].s).toBe(s.session);
    expect(surfaces[0].digest).toBe(b64url(sha256(canonicalJson(testManifest()))));
  });

  it('HS-25 a hub refusal sends bye before closing', async () => {
    t = await startTestHub();
    const c = await t.open();
    const hs = await handshake(c, { role: 'agent', key: AGENT_KEY, v: '0.0' });
    // The refusal arrives as a bye frame, then the socket closes.
    expect(hs.answer.t).toBe('bye');
    expect((await c.closed).code).toBeGreaterThan(0);
  });

  it('HS-26 a surface claiming an app id the hub holds a key for must prove it, even without requireKey; SurfaceInfo.verified tells them apart', async () => {
    t = await startTestHub({ surfaces: { origins: [ORIGIN], keys: { 'brew-kiosk': SURFACE_KEY } } });
    const forger = await t.open({ origin: ORIGIN });
    expect((await handshake(forger, { role: 'surface', surface: surfaceHello() })).answer).toMatchObject({ t: 'bye', code: 'E_AUTH' });
    const other = await t.surface({ surface: { manifest: testManifest({ app: { id: 'other-app', name: 'Other' } }), url: `${ORIGIN}/`, title: 'Other' } });
    const real = await t.surface({ key: SURFACE_KEY, kid: 'brew-kiosk' });
    expect(real.sealed).toBe(true);
    const a = await t.agent();
    const { surfaces } = await a.ok('surfaces.list');
    const bySession = Object.fromEntries(surfaces.map((s: any) => [s.s, s.verified]));
    expect(bySession).toEqual({ [other.session]: false, [real.session]: true });
  });
});

describe('SPEC 16: versioning', () => {
  it('VER-1 a hello with no version in common is refused with E_VERSION', async () => {
    t = await startTestHub();
    const c = await t.open();
    const hs = await handshake(c, { role: 'agent', key: AGENT_KEY, v: '9.9' });
    expect(hs.answer).toMatchObject({ t: 'bye', code: 'E_VERSION' });
    await c.closed;
  });

  it('VER-2 unknown fields on frames are ignored', async () => {
    t = await startTestHub();
    const c = await t.open();
    const hs = await handshake(c, { role: 'agent', key: AGENT_KEY, edit: (h) => (h.future = { x: 1 }) });
    expect(hs.welcome).toBeDefined();
    c.live();
    const r = await c.requestFrame({ t: 'req', id: 1, m: 'hub.info', p: {}, later: true });
    expect(r.ok).toBe(true);
  });
});
