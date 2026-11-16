import { describe, expect, it } from 'vitest';
import { DEFAULT_LIMITS, Peer, ReinsError, clientConnect, clientHandshake, decodeFrame, encodeFrame, hubProof, hubSeal, linkPair, peerProof, randomToken } from '../src/index.js';
import type { ErrorCode, EvtFrame, FlowFrame, Frame, HelloFrame, Link, PeerHandlers } from '../src/index.js';

const tick = (ms = 0) => new Promise<void>((r) => setTimeout(r, ms));

function pair(ha: PeerHandlers = {}, hb: PeerHandlers = {}, opts = {}) {
  const [la, lb] = linkPair();
  return { a: new Peer(la, ha, opts), b: new Peer(lb, hb, opts), la, lb };
}

describe('Peer', () => {
  it('R2-H6 with maxBuffered, closes with bye E_BUSY once the send buffer passes the bound; without it, never', async () => {
    let buffered = 0;
    const pressure = (la: Link): Link => ({
      send: (d) => la.send(d),
      close: () => la.close(),
      get onmessage() {
        return la.onmessage;
      },
      set onmessage(fn) {
        la.onmessage = fn;
      },
      get onclose() {
        return la.onclose;
      },
      set onclose(fn) {
        la.onclose = fn;
      },
      get bufferedAmount() {
        return buffered;
      },
      get open() {
        return la.open;
      },
    });
    const [la, lb] = linkPair();
    let closedWith: string | undefined;
    const hub = new Peer(pressure(la), { request: () => ({ ok: true }), close: (c) => (closedWith = c) }, { maxBuffered: 1000 });
    let farClosed: string | undefined;
    const far = new Peer(lb, { close: (c) => (farClosed = c) });
    expect(await far.request('x')).toEqual({ ok: true });
    buffered = 1000; // at the bound: still fine
    hub.event('ui', { rev: 1 });
    expect(hub.closed).toBe(false);
    buffered = 1001;
    // The answer that crossed the bound is still sent; then the far end gets bye E_BUSY.
    expect(await far.request('x')).toEqual({ ok: true });
    await tick();
    expect(hub.closed).toBe(true);
    expect(closedWith).toBe('E_BUSY');
    await expect(far.request('x')).rejects.toMatchObject({ code: 'E_GONE' });
    expect(farClosed).toBe('E_BUSY');
    // No bound: the buffer is not looked at.
    const [x, y] = linkPair();
    new Peer(pressure(x), { request: () => 1 });
    const q = new Peer(y, {});
    buffered = 2 ** 30;
    expect(await q.request('y')).toBe(1);
    expect(q.closed).toBe(false);
  });

  it('request / response', async () => {
    const seen: unknown[] = [];
    const { a } = pair({}, {
      request(m, p, f) {
        seen.push([m, p, f.ag, f.c]);
        return { echo: p.x };
      },
    });
    expect(await a.request('thing', { x: 5 }, { ag: 'a1', c: 1 })).toEqual({ echo: 5 });
    expect(await a.request('noparams')).toEqual({ echo: undefined });
    expect(seen[0]).toEqual(['thing', { x: 5 }, 'a1', 1]);
    expect(seen[1]).toEqual(['noparams', {}, undefined, undefined]);
  });

  it('maps errors: ReinsError passes, anything else is E_INTERNAL without internals', async () => {
    const { a } = pair({}, {
      async request(m) {
        if (m === 'scope') throw new ReinsError('E_SCOPE', 'needs ui', { need: 'ui' });
        throw new Error('secret at C:\\app\\handler.ts:12');
      },
    });
    await expect(a.request('scope')).rejects.toMatchObject({ code: 'E_SCOPE', message: 'needs ui', data: { need: 'ui' } });
    const e = await a.request('other').catch((x: ReinsError) => x);
    expect(e).toBeInstanceOf(ReinsError);
    expect((e as ReinsError).code).toBe('E_INTERNAL');
    expect((e as ReinsError).message).not.toMatch(/secret|handler|\\/);
  });

  it('answers E_UNKNOWN_METHOD without a request handler', async () => {
    const { a } = pair();
    await expect(a.request('x')).rejects.toMatchObject({ code: 'E_UNKNOWN_METHOD' });
  });

  it('times out', async () => {
    const { a } = pair({}, { request: () => new Promise(() => {}) });
    await expect(a.request('slow', {}, { timeoutMs: 30 })).rejects.toMatchObject({ code: 'E_TIMEOUT' });
  });

  it('refuses oversize results and requests', async () => {
    const { a } = pair({}, { request: () => 'x'.repeat(2000) }, { limits: { maxText: 1000 } });
    await expect(a.request('big')).rejects.toMatchObject({ code: 'E_TOO_LARGE' });
    await expect(a.request('x', { s: 'y'.repeat(2000) })).rejects.toMatchObject({ code: 'E_TOO_LARGE' });
    expect(a.closed).toBe(false);
  });

  it('ping measures round trip', async () => {
    const { a } = pair();
    const rtt = await a.ping();
    expect(rtt).toBeGreaterThanOrEqual(0);
    expect(a.lastSeen).toBeGreaterThan(0);
  });

  it('delivers events, flow and binary', async () => {
    const evts: EvtFrame[] = [];
    const flows: FlowFrame[] = [];
    const bins: Uint8Array[] = [];
    const { a } = pair({}, { event: (f) => evts.push(f), flow: (f) => flows.push(f), binary: (b) => bins.push(b) });
    a.event('ui', { rev: 2 }, { s: 's1' });
    a.event('grant');
    a.flow(3, 128);
    a.sendBinary(Uint8Array.from([1, 2]));
    await tick();
    expect(evts).toEqual([{ t: 'evt', topic: 'ui', s: 's1', d: { rev: 2 } }, { t: 'evt', topic: 'grant' }]);
    expect(flows).toEqual([{ t: 'flow', ch: 3, credit: 128 }]);
    expect(Array.from(bins[0]!)).toEqual([1, 2]);
    expect(() => a.sendBinary(new Uint8Array(DEFAULT_LIMITS.maxBinary + 1))).toThrow(ReinsError);
  });

  it('fails pending requests with E_GONE when the link closes', async () => {
    const closes: unknown[] = [];
    const [la, raw] = linkPair();
    const a = new Peer(la, { close: (c, m) => closes.push([c, m]) });
    raw.onmessage = () => {}; // never answers, not even ping
    const p = a.request('hang');
    const q = a.ping();
    await tick();
    raw.close();
    await expect(p).rejects.toMatchObject({ code: 'E_GONE' });
    await expect(q).rejects.toMatchObject({ code: 'E_GONE' });
    expect(closes).toEqual([['E_GONE', undefined]]);
    expect(a.closed).toBe(true);
    await expect(a.request('after')).rejects.toMatchObject({ code: 'E_GONE' });
  });

  it('bye tells the other side the code', async () => {
    const ca: unknown[] = [];
    const cb: unknown[] = [];
    const { a, b } = pair({ close: (c, m) => ca.push([c, m]) }, { close: (c, m) => cb.push([c, m]) });
    a.bye('E_DENIED', 'go away');
    expect(a.closed).toBe(true);
    await tick();
    expect(b.closed).toBe(true);
    expect(ca).toEqual([['E_DENIED', 'go away']]);
    expect(cb).toEqual([['E_DENIED', 'go away']]);
  });

  async function rawAgainstPeer(payload: string | Uint8Array, limits = {}) {
    const [raw, lp] = linkPair();
    const closes: unknown[] = [];
    const peer = new Peer(lp, { close: (c) => closes.push(c) }, { limits });
    const got: Frame[] = [];
    let rawClosed = false;
    raw.onmessage = (d) => got.push(decodeFrame(d as string));
    raw.onclose = () => (rawClosed = true);
    raw.send(payload);
    await tick();
    return { got, rawClosed, closes, peer };
  }

  it('closes on a malformed frame', async () => {
    for (const bad of ['not json', '{"t":"nope"}', '{"t":"req","id":"1","m":"x"}', encodeFrame({ t: 'challenge', v: ['0.1'], nonce: 'n', hub: { name: 'h', ver: '1' } })]) {
      const r = await rawAgainstPeer(bad);
      expect(r.got).toEqual([expect.objectContaining({ t: 'bye', code: 'E_BAD_FRAME' })]);
      expect(r.rawClosed).toBe(true);
      expect(r.peer.closed).toBe(true);
      expect(r.closes).toEqual(['E_BAD_FRAME']);
    }
  });

  it('closes on an oversize frame', async () => {
    const r = await rawAgainstPeer(encodeFrame({ t: 'bye', code: 'OK', msg: 'x'.repeat(500) }), { maxText: 100 });
    expect(r.got).toEqual([expect.objectContaining({ t: 'bye', code: 'E_TOO_LARGE' })]);
    const b = await rawAgainstPeer(new Uint8Array(50), { maxBinary: 10 });
    expect(b.got).toEqual([expect.objectContaining({ t: 'bye', code: 'E_TOO_LARGE' })]);
  });

  it('answers ping itself and ignores stray responses', async () => {
    const [raw, lp] = linkPair();
    new Peer(lp, {});
    const got: Frame[] = [];
    raw.onmessage = (d) => got.push(decodeFrame(d as string));
    raw.send(encodeFrame({ t: 'res', re: 99, ok: true }));
    raw.send(encodeFrame({ t: 'ping', ts: 42 }));
    await tick();
    expect(got).toEqual([{ t: 'pong', ts: 42 }]);
  });
});

// ───────────────────────────── handshake against a scripted hub ─────────────────────────────

interface HubScript {
  versions?: string[];
  key?: string;
  /** Overrides the welcome proof. `null` omits it. */
  proof?: string | null;
  silent?: boolean;
  after?: Frame[];
}

/**
 * A scripted hub. With a key and a genuine proof it seals after `welcome` like the real hub
 * (`hubSeal`): `after` frames then go out sealed, after the confirmation pong.
 */
function fakeHub(hub: Link, script: HubScript) {
  const received: Frame[] = [];
  const nonce = randomToken();
  let closed = false;
  hub.onclose = () => (closed = true);
  hub.onmessage = async (d) => {
    const f = decodeFrame(d as string);
    received.push(f);
    if (f.t !== 'hello') return;
    const hello = f as HelloFrame;
    if (script.key !== undefined) {
      const kid = hello.auth?.kid ?? '';
      const expected = await peerProof(script.key, { role: hello.role, kid, nonce, cnonce: hello.cnonce });
      if (hello.auth?.proof !== expected) {
        hub.send(encodeFrame({ t: 'bye', code: 'E_AUTH', msg: 'bad proof' }));
        hub.close();
        return;
      }
    }
    let proof: string | undefined;
    if (script.proof === null) proof = undefined;
    else if (script.proof !== undefined) proof = script.proof;
    else if (script.key !== undefined) proof = await hubProof(script.key, { role: hello.role, kid: hello.auth!.kid, nonce, cnonce: hello.cnonce });
    const welcomeText = encodeFrame({ t: 'welcome', v: hello.v, session: 'a1', role: hello.role, limits: DEFAULT_LIMITS, ...(proof ? { proof } : {}) });
    hub.send(welcomeText);
    let out = hub;
    if (script.key !== undefined && script.proof === undefined) {
      hub.onclose = null;
      try {
        out = await hubSeal(hub, { key: script.key, nonce, cnonce: hello.cnonce, challengeText, helloText: d as string, welcomeText });
      } catch {
        closed = true;
        return;
      }
      out.onclose = () => (closed = true);
    }
    for (const f2 of script.after ?? []) out.send(encodeFrame(f2));
  };
  const challengeText = encodeFrame({ t: 'challenge', v: script.versions ?? ['0.1'], nonce, hub: { name: 'test', ver: '0' } });
  if (!script.silent) hub.send(challengeText);
  return { received, isClosed: () => closed };
}

describe('clientHandshake', () => {
  const KEY = 'k'.repeat(43);

  it('succeeds without a key, leaves onmessage null and keeps later frames for the Peer', async () => {
    const [client, hubLink] = linkPair();
    const hub = fakeHub(hubLink, { versions: ['9.9', '0.1'], after: [{ t: 'evt', topic: 'surface', d: { n: 1 } }] });
    const welcome = await clientHandshake(client, { role: 'agent', name: 'bot' });
    expect(welcome).toMatchObject({ t: 'welcome', v: '0.1', session: 'a1', role: 'agent' });
    expect(client.onmessage).toBeNull();
    expect(client.onclose).toBeNull();
    const hello = hub.received[0] as HelloFrame;
    expect(hello).toMatchObject({ t: 'hello', v: '0.1', role: 'agent', name: 'bot' });
    expect(hello.auth).toBeUndefined();
    expect(hello.cnonce).toMatch(/^[A-Za-z0-9_-]{43}$/);
    await tick();
    const evts: EvtFrame[] = [];
    new Peer(client, { event: (f) => evts.push(f) });
    await tick();
    expect(evts).toEqual([{ t: 'evt', topic: 'surface', d: { n: 1 } }]);
  });

  it('refuses a key with E_BAD_ARGS and points at clientConnect, without touching the link', async () => {
    const [client, hubLink] = linkPair();
    const hub = fakeHub(hubLink, { key: KEY });
    const e = await clientHandshake(client, { role: 'agent', name: 'bot', key: KEY }).catch((x) => x);
    expect(e).toBeInstanceOf(ReinsError);
    expect(e.code).toBe('E_BAD_ARGS');
    expect(e.message).toContain('clientConnect');
    expect(e.message).not.toContain(KEY);
    expect(client.open).toBe(true);
    await tick();
    expect(hub.received).toEqual([]);
  });

  it('with clientConnect: proves the key, seals, and keeps later frames for the Peer', async () => {
    const [client, hubLink] = linkPair();
    const hub = fakeHub(hubLink, { key: KEY, versions: ['9.9', '0.1'], after: [{ t: 'evt', topic: 'surface', d: { n: 1 } }] });
    const { welcome, link, sealed } = await clientConnect(client, { role: 'agent', name: 'bot', key: KEY });
    expect(sealed).toBe(true);
    expect(welcome).toMatchObject({ t: 'welcome', v: '0.1', session: 'a1', role: 'agent' });
    expect(link.onmessage).toBeNull();
    expect(link.onclose).toBeNull();
    expect(hub.received[0]).toMatchObject({ t: 'hello', v: '0.1', role: 'agent', name: 'bot', auth: { kid: 'default' } });
    await tick();
    const evts: EvtFrame[] = [];
    new Peer(link, { event: (f) => evts.push(f) });
    await tick(5);
    expect(evts).toEqual([{ t: 'evt', topic: 'surface', d: { n: 1 } }]);
  });

  it('sends no auth without a key, and passes kid and surface through', async () => {
    const [c1, h1] = linkPair();
    const hub1 = fakeHub(h1, {});
    await clientHandshake(c1, { role: 'agent', name: 'x' });
    expect((hub1.received[0] as HelloFrame).auth).toBeUndefined();

    const [c2, h2] = linkPair();
    const hub2 = fakeHub(h2, { key: KEY });
    const surface = { manifest: { reins: '0.1' } as never, url: 'http://localhost:5173/', title: 'T' };
    await clientConnect(c2, { role: 'surface', name: 'app', kid: 'brew-kiosk', key: KEY, surface });
    expect(hub2.received[0]).toMatchObject({ role: 'surface', auth: { kid: 'brew-kiosk' }, surface });
  });

  it('fails with E_AUTH when the hub rejects the peer key', async () => {
    const [client, hubLink] = linkPair();
    fakeHub(hubLink, { key: KEY });
    const e = await clientConnect(client, { role: 'agent', name: 'bot', key: 'wrong' }).catch((x) => x);
    expect(e).toBeInstanceOf(ReinsError);
    expect(e.code).toBe('E_AUTH');
    expect(e.message).not.toContain('wrong');
    expect(client.open).toBe(false);
  });

  for (const [label, proof] of [
    ['wrong', 'A'.repeat(43)],
    ['missing', null],
  ] as const) {
    it(`fails with E_AUTH on a ${label} hub proof and tells the hub`, async () => {
      const [client, hubLink] = linkPair();
      const hub = fakeHub(hubLink, { key: KEY, proof });
      const e = await clientConnect(client, { role: 'agent', name: 'bot', key: KEY }).catch((x) => x);
      expect(e).toMatchObject({ code: 'E_AUTH' });
      expect(e.message).not.toContain(KEY);
      await tick();
      expect(hub.received[1]).toMatchObject({ t: 'bye', code: 'E_AUTH' });
      expect(hub.isClosed()).toBe(true);
      expect(client.open).toBe(false);
    });
  }

  it('fails with E_VERSION when no version is shared', async () => {
    const [client, hubLink] = linkPair();
    const hub = fakeHub(hubLink, { versions: ['9.9'] });
    await expect(clientHandshake(client, { role: 'agent', name: 'bot' })).rejects.toMatchObject({ code: 'E_VERSION' });
    await tick();
    expect(hub.received).toEqual([expect.objectContaining({ t: 'bye', code: 'E_VERSION' })]);
    expect(hub.isClosed()).toBe(true);
  });

  it('times out', async () => {
    const [client, hubLink] = linkPair();
    fakeHub(hubLink, { silent: true });
    await expect(clientHandshake(client, { role: 'agent', name: 'bot' }, { timeoutMs: 30 })).rejects.toMatchObject({ code: 'E_TIMEOUT' });
    expect(client.open).toBe(false);
  });

  it('fails on a hub that closes, sends garbage or skips the challenge', async () => {
    const cases: [(hub: Link) => void, ErrorCode][] = [
      [(h) => h.close(), 'E_GONE'],
      [(h) => h.send('garbage'), 'E_BAD_FRAME'],
      [(h) => h.send(encodeFrame({ t: 'welcome', v: '0.1', session: 'a1', role: 'agent', limits: DEFAULT_LIMITS })), 'E_BAD_FRAME'],
      [(h) => h.send(encodeFrame({ t: 'bye', code: 'E_BUSY' })), 'E_BUSY'],
    ];
    for (const [script, code] of cases) {
      const [client, hubLink] = linkPair();
      hubLink.onmessage = () => {};
      script(hubLink);
      await expect(clientHandshake(client, { role: 'agent', name: 'bot' }, { timeoutMs: 500 })).rejects.toMatchObject({ code });
    }
  });
});
