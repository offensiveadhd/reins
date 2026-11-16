import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LIMITS,
  Peer,
  SEAL_CONTEXT,
  SEAL_KIND,
  SEAL_MAC_BYTES,
  SEAL_MAC_TEXT_LENGTH,
  b64urlEncode,
  clientConnect,
  decodeFrame,
  deriveSealKeys,
  encodeFrame,
  ReinsError,
  hubProof,
  hubSeal,
  linkPair,
  peerProof,
  randomToken,
  sealLink,
} from '../src/index.js';
import type { EvtFrame, Frame, HelloFrame, Link, ReqFrame, SealTranscript } from '../src/index.js';

const tick = (ms = 0) => new Promise<void>((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('condition not met');
    await tick(1);
  }
}

const KEY = 'k'.repeat(43);
const enc = new TextEncoder();
type Msg = string | Uint8Array;

/** L(x) || x for each text: the byte length as a u32 BE, then the UTF-8 bytes. */
function lengthPrefixed(texts: string[]): Uint8Array {
  const out: number[] = [];
  for (const t of texts) {
    const b = enc.encode(t);
    out.push((b.length >>> 24) & 255, (b.length >>> 16) & 255, (b.length >>> 8) & 255, b.length & 255, ...b);
  }
  return new Uint8Array(out);
}

/** Independent reference implementation of the wire format, straight from the spec. */
async function refMac(key: string, t: SealTranscript, dir: 'peer' | 'hub', seq: number, payload: Msg): Promise<Uint8Array> {
  const s = crypto.subtle;
  const H = { name: 'HMAC', hash: 'SHA-256' };
  const th = b64urlEncode(new Uint8Array(await s.digest('SHA-256', lengthPrefixed([t.challengeText, t.helloText, t.welcomeText]))));
  const root = await s.importKey('raw', enc.encode(key), H, false, ['sign']);
  const kd = new Uint8Array(await s.sign('HMAC', root, enc.encode(`${SEAL_CONTEXT[dir]}\n${t.nonce}\n${t.cnonce}\n${th}`)));
  const k = await s.importKey('raw', kd, H, false, ['sign']);
  const body = typeof payload === 'string' ? enc.encode(payload) : payload;
  const input = new Uint8Array(9 + body.length);
  new DataView(input.buffer).setBigUint64(0, BigInt(seq));
  input[8] = typeof payload === 'string' ? 0x74 : 0x62;
  input.set(body, 9);
  return new Uint8Array(await s.sign('HMAC', k, input));
}

function collector(link: Link) {
  const got: Msg[] = [];
  let closes = 0;
  link.onmessage = (d) => got.push(d);
  link.onclose = () => closes++;
  return { got, closes: () => closes };
}

function transcript(over: Partial<SealTranscript> = {}): SealTranscript {
  return { nonce: randomToken(), cnonce: randomToken(), challengeText: '{"t":"challenge"}', helloText: '{"t":"hello"}', welcomeText: '{"t":"welcome"}', ...over };
}

async function keysFor(key = KEY, t: SealTranscript = transcript()) {
  return { ...t, peer: await deriveSealKeys(key, t, 'peer'), hub: await deriveSealKeys(key, t, 'hub') };
}

async function sealedPair() {
  const k = await keysFor();
  const [ra, rb] = linkPair();
  return { ...k, ra, rb, a: sealLink(ra, k.peer), b: sealLink(rb, k.hub) };
}

/**
 * peer(sealed) <-> pa ~ r1 [relay] r2 ~ hb <-> hub(sealed). `up` rewrites peer->hub
 * traffic: it receives each wire message with its index and returns what to forward.
 */
async function relayed(up: (m: Msg, i: number) => Msg[] = (m) => [m]) {
  const k = await keysFor();
  const [pa, r1] = linkPair();
  const [r2, hb] = linkPair();
  let i = 0;
  const wireUp: Msg[] = [];
  r1.onmessage = (m) => {
    wireUp.push(m);
    for (const x of up(m, i++)) r2.send(x);
  };
  r2.onmessage = (m) => r1.send(m);
  const a = sealLink(pa, k.peer);
  const b = sealLink(hb, k.hub);
  return { ...k, a, b, r1, r2, wireUp };
}

describe('deriveSealKeys', () => {
  it('is deterministic, and matches the specified wire format in both directions', async () => {
    const t = transcript({ helloText: encodeFrame({ t: 'hello', v: '0.1', role: 'agent', name: 'bot é', cnonce: 'c' }) });
    const wire = async (side: 'peer' | 'hub', msgs: Msg[]) => {
      const [x, y] = linkPair();
      const s = sealLink(x, await deriveSealKeys(KEY, t, side));
      const got: Msg[] = [];
      y.onmessage = (d) => got.push(d);
      for (const m of msgs) s.send(m);
      await until(() => got.length === msgs.length);
      return got;
    };
    const msgs: Msg[] = ['{"t":"ping","ts":1}', Uint8Array.from([1, 2, 3]), 'héllo ✓', new Uint8Array(0), ''];
    const p1 = await wire('peer', msgs);
    const p2 = await wire('peer', msgs);
    const h1 = await wire('hub', msgs);
    expect(p1).toEqual(p2);
    expect(p1[0]).not.toEqual(h1[0]);
    for (const [dir, out] of [['peer', p1], ['hub', h1]] as const) {
      for (let seq = 0; seq < msgs.length; seq++) {
        const m = msgs[seq]!;
        const mac = await refMac(KEY, t, dir, seq, m);
        if (typeof m === 'string') {
          expect(out[seq]).toBe(`${b64urlEncode(mac)}.${m}`);
          expect((out[seq] as string).indexOf('.')).toBe(SEAL_MAC_TEXT_LENGTH);
        } else {
          expect(Array.from(out[seq] as Uint8Array)).toEqual([...m, ...mac]);
          expect((out[seq] as Uint8Array).length).toBe(m.length + SEAL_MAC_BYTES);
        }
      }
    }
    expect(SEAL_KIND).toEqual({ text: 0x74, binary: 0x62 });
  });

  it('rejects nonces that would make the derivation ambiguous, without echoing secrets', async () => {
    const e = await deriveSealKeys(KEY, transcript({ nonce: 'a\nb' }), 'peer').catch((x) => x);
    expect(e).toMatchObject({ code: 'E_AUTH' });
    expect(e.message).not.toContain(KEY);
    await expect(deriveSealKeys(KEY, { nonce: 'a', cnonce: 'b' } as SealTranscript, 'peer')).rejects.toMatchObject({ code: 'E_AUTH' });
  });

  it('R2-A4 binds the keys to every byte of challenge, hello and welcome, and to where one ends and the next begins', async () => {
    const base = transcript();
    const variants = [
      base,
      { ...base, challengeText: base.challengeText + ' ' },
      { ...base, challengeText: base.challengeText.replace('challenge', 'challengE') },
      { ...base, helloText: base.helloText + ' ' },
      { ...base, welcomeText: base.welcomeText.replace('welcome', 'welcomE') },
      { ...base, cnonce: randomToken() },
      // The same bytes cut at other places: a plain "\n" join would give all three one key.
      { ...base, challengeText: 'a\nb', helloText: 'c', welcomeText: 'd' },
      { ...base, challengeText: 'a', helloText: 'b\nc', welcomeText: 'd' },
      { ...base, challengeText: 'a', helloText: 'b', welcomeText: 'c\nd' },
    ];
    const wires: string[] = [];
    for (const v of variants) {
      const [x, y] = linkPair();
      const got: Msg[] = [];
      y.onmessage = (d) => got.push(d);
      sealLink(x, await deriveSealKeys(KEY, v, 'peer')).send('same');
      await until(() => got.length === 1);
      wires.push(got[0] as string);
    }
    expect(new Set(wires).size).toBe(variants.length);
  });

  it('R2-A3 refuses a transcript text that is not well-formed Unicode', async () => {
    // A lone surrogate encodes to the same UTF-8 bytes as U+FFFD, so it could stand in for it unseen.
    const lone = String.fromCharCode(0xdc00);
    for (const field of ['challengeText', 'helloText', 'welcomeText'] as const) {
      await expect(deriveSealKeys(KEY, transcript({ [field]: `{"name":"${lone}"}` }), 'peer')).rejects.toMatchObject({ code: 'E_AUTH' });
    }
  });
});

describe('sealLink', () => {
  it('R2-A3 never seals or opens text with a lone surrogate', async () => {
    const lone = String.fromCharCode(0xd800);
    const { a, b, ra } = await sealedPair();
    const cb = collector(b);
    expect(() => a.send(`x${lone}`)).toThrowError(/well-formed/);
    // A relay swaps U+FFFD in a sealed text for a lone surrogate: same UTF-8 bytes, same MAC.
    const tap: Msg[] = [];
    const [x, y] = linkPair();
    y.onmessage = (d) => tap.push(d);
    const k = await keysFor();
    sealLink(x, k.peer).send(`ok ${String.fromCharCode(0xfffd)}`);
    await until(() => tap.length === 1);
    const [p, q] = linkPair();
    const opened = collector(sealLink(q, k.hub));
    p.send((tap[0] as string).replace(String.fromCharCode(0xfffd), lone));
    await until(() => !q.open);
    expect(opened.got).toEqual([]);
    expect(cb.got).toEqual([]);
    expect(ra.open).toBe(true);
  });

  it('round-trips text and binary in both directions', async () => {
    const { a, b } = await sealedPair();
    const ca = collector(a);
    const cb = collector(b);
    a.send('to hub');
    a.send(Uint8Array.from([9, 8, 7]));
    b.send('to peer');
    b.send(Uint8Array.from([1]));
    b.send('');
    await until(() => ca.got.length === 3 && cb.got.length === 2);
    expect(cb.got[0]).toBe('to hub');
    expect(Array.from(cb.got[1] as Uint8Array)).toEqual([9, 8, 7]);
    expect(ca.got[0]).toBe('to peer');
    expect(Array.from(ca.got[1] as Uint8Array)).toEqual([1]);
    expect(ca.got[2]).toBe('');
    expect(a.open && b.open).toBe(true);
  });

  it('preserves order under a burst of mixed messages in both directions', async () => {
    const { a, b } = await sealedPair();
    const ca = collector(a);
    const cb = collector(b);
    const N = 600;
    const make = (i: number): Msg => (i % 3 === 0 ? Uint8Array.from([i & 255, i >> 8, 7, 7, 7].slice(0, 1 + (i % 5))) : `m${i}${'x'.repeat(i % 50)}`);
    for (let i = 0; i < N; i++) {
      a.send(make(i));
      b.send(make(i));
    }
    expect(a.bufferedAmount).toBeGreaterThan(0);
    await until(() => ca.got.length === N && cb.got.length === N, 10_000);
    for (const got of [ca.got, cb.got]) {
      got.forEach((m, i) => {
        const want = make(i);
        if (typeof want === 'string') expect(m).toBe(want);
        else expect(Array.from(m as Uint8Array)).toEqual(Array.from(want));
      });
    }
    expect(a.bufferedAmount).toBe(0);
    expect(a.open && b.open).toBe(true);
  });

  it('copies outbound binary at send time', async () => {
    const { a, b } = await sealedPair();
    const cb = collector(b);
    const buf = Uint8Array.from([1, 2, 3]);
    a.send(buf);
    buf.fill(0);
    await until(() => cb.got.length === 1);
    expect(Array.from(cb.got[0] as Uint8Array)).toEqual([1, 2, 3]);
  });

  const flipLast = (m: Msg): Msg => {
    if (typeof m === 'string') return m.slice(0, -1) + (m.endsWith('a') ? 'b' : 'a');
    const c = m.slice();
    c[0] = c[0]! ^ 1;
    return c;
  };
  const scenarios: [string, (m: Msg, i: number) => Msg[], Msg[]][] = [
    ['tampered text payload', (m, i) => (i === 1 ? [flipLast(m)] : [m]), ['m0']],
    ['tampered text MAC', (m, i) => (i === 1 ? [((m as string)[0] === 'A' ? 'B' : 'A') + (m as string).slice(1)] : [m]), ['m0']],
    ['tampered binary', (m, i) => (i === 3 ? [flipLast(m)] : [m]), ['m0', 'm1', 'm2']],
    ['tampered binary MAC', (m, i) => (i === 3 ? [(() => { const c = (m as Uint8Array).slice(); c[c.length - 1]! ^= 0x80; return c; })()] : [m]), ['m0', 'm1', 'm2']],
    ['injected text', (m, i) => (i === 1 ? ['A'.repeat(43) + '.' + encodeFrame({ t: 'req', id: 9, m: 'evil' }), m] : [m]), ['m0']],
    ['injected binary', (m, i) => (i === 1 ? [new Uint8Array(40), m] : [m]), ['m0']],
    ['dropped', (m, i) => (i === 1 ? [] : [m]), ['m0']],
    ['replayed', (m, i) => (i === 0 ? [m, m] : [m]), ['m0']],
    ['reordered pair', (() => { let held: Msg | null = null; return (m: Msg, i: number) => { if (i === 1) { held = m; return []; } if (i === 2) return [m, held!]; return [m]; }; })(), ['m0']],
    ['short text', (m, i) => (i === 1 ? ['abc'] : [m]), ['m0']],
    ['text without separator', (m, i) => (i === 1 ? [(m as string).slice(0, 43) + '!' + (m as string).slice(44)] : [m]), ['m0']],
    ['short binary', (m, i) => (i === 1 ? [new Uint8Array(31)] : [m]), ['m0']],
    ['unsealed frame', (m, i) => (i === 1 ? [encodeFrame({ t: 'req', id: 2, m: 'x' })] : [m]), ['m0']],
  ];
  for (const [label, up, delivered] of scenarios) {
    it(`closes without delivering on a ${label} message`, async () => {
      const r = await relayed(up);
      const cb = collector(r.b);
      let hbClosed = false;
      // The raw hub link was taken over by sealLink; watch its far end instead.
      r.r2.onclose = () => (hbClosed = true);
      for (const m of ['m0', 'm1', 'm2', Uint8Array.from([4, 5, 6]), 'm4']) r.a.send(m);
      await until(() => cb.closes() === 1);
      await tick(5);
      expect(cb.got.map((m) => (typeof m === 'string' ? m : `m${cb.got.indexOf(m)}`))).toEqual(delivered);
      expect(cb.closes()).toBe(1);
      expect(r.b.open).toBe(false);
      expect(hbClosed).toBe(true);
    });
  }

  it('rejects a message reflected back to its sender', async () => {
    const k = await keysFor();
    const [pa, r1] = linkPair();
    const a = sealLink(pa, k.peer);
    const ca = collector(a);
    r1.onmessage = (m) => r1.send(m); // a mirror
    a.send('{"t":"ping","ts":1}');
    await until(() => ca.closes() === 1);
    expect(ca.got).toEqual([]);
  });

  it('fails on the first message under a wrong key', async () => {
    const t = transcript();
    const [x, y] = linkPair();
    const a = sealLink(x, await deriveSealKeys(KEY, t, 'peer'));
    const b = sealLink(y, await deriveSealKeys('other', t, 'hub'));
    const cb = collector(b);
    a.send('hello');
    await until(() => cb.closes() === 1);
    expect(cb.got).toEqual([]);
    // Same key, different session nonces: also rejected.
    const [x2, y2] = linkPair();
    const a2 = sealLink(x2, await deriveSealKeys(KEY, t, 'peer'));
    const b2 = sealLink(y2, await deriveSealKeys(KEY, { ...t, nonce: randomToken() }, 'hub'));
    const cb2 = collector(b2);
    a2.send('hello');
    await until(() => cb2.closes() === 1);
    expect(cb2.got).toEqual([]);
  });

  it('honours the Link contract: queueing, already-queued inner messages, single onclose, flush before close', async () => {
    const k = await keysFor();
    const [x, y] = linkPair();
    const a = sealLink(x, k.peer);
    for (let i = 0; i < 20; i++) a.send(i % 2 ? `t${i}` : Uint8Array.from([i]));
    await tick(5);
    // y has queued 20 sealed messages with no handler; seal it only now.
    const b = sealLink(y, k.hub);
    await tick(5);
    const got: Msg[] = [];
    let closes = 0;
    b.onclose = () => closes++;
    b.onmessage = (d) => got.push(d);
    await until(() => got.length === 20);
    got.forEach((m, i) => expect(i % 2 ? m : (m as Uint8Array)[0]).toBe(i % 2 ? `t${i}` : i));
    // close() right after send: the message is sealed and sent before the link closes.
    a.send('last');
    a.close();
    expect(a.open).toBe(false);
    a.send('after close');
    await until(() => closes === 1);
    expect(got.at(-1)).toBe('last');
    expect(got.length).toBe(21);
    b.close();
    await tick(5);
    expect(closes).toBe(1);
    // onclose assigned after the close still fires, once.
    let late = 0;
    a.onclose = () => late++;
    await tick(5);
    expect(late).toBe(1);
  });

  it('runs Peer unchanged on top', async () => {
    const { a: la, b: lb } = await sealedPair();
    const evts: EvtFrame[] = [];
    const bins: number[][] = [];
    const closes: unknown[] = [];
    const a = new Peer(la, { event: (f) => evts.push(f), close: (c, m) => closes.push(['a', c, m]) });
    const b = new Peer(lb, {
      request: (m, p) => ({ m, echo: p }),
      binary: (x) => bins.push(Array.from(x)),
      close: (c, m) => closes.push(['b', c, m]),
    });
    expect(await a.request('x.y', { n: 1 })).toEqual({ m: 'x.y', echo: { n: 1 } });
    expect(await a.ping()).toBeGreaterThanOrEqual(0);
    b.event('ui', { rev: 1 });
    a.sendBinary(Uint8Array.from([5, 6]));
    await until(() => evts.length === 1 && bins.length === 1);
    expect(evts[0]).toEqual({ t: 'evt', topic: 'ui', d: { rev: 1 } });
    expect(bins).toEqual([[5, 6]]);
    a.bye('E_DENIED', 'done');
    await until(() => closes.length === 2);
    expect(closes).toEqual([['a', 'E_DENIED', 'done'], ['b', 'E_DENIED', 'done']]);
  });
});

// ───────────────────────────── clientConnect against a scripted sealing hub ─────────────────────────────

interface SealHubScript {
  key?: string;
  /** Frames the hub sends as soon as the session is confirmed. */
  after?: Frame[];
  /**
   * `seal`: hubSeal, like the real hub (default). `clear`: never seals, answers in clear.
   * `mute`: seals but never sends the pong. `forged`: seals under another transcript.
   */
  mode?: 'seal' | 'clear' | 'mute' | 'forged';
  confirmMs?: number;
}

/** A scripted hub: `welcome` in clear, then (with a key) seal and confirm, then a Peer that echoes requests. */
function sealingHub(raw: Link, script: SealHubScript) {
  const nonce = randomToken();
  const state = {
    hello: undefined as HelloFrame | undefined,
    link: undefined as Link | undefined,
    reqs: [] as ReqFrame[],
    closed: 0,
    confirmed: false,
    confirmError: undefined as { code: string } | undefined,
  };
  const serve = (link: Link) => {
    state.link = link;
    for (const f of script.after ?? []) link.send(encodeFrame(f));
    new Peer(link, {
      request: (m, p, f) => {
        state.reqs.push(f);
        return { m, p };
      },
      close: () => state.closed++,
    });
  };
  raw.onmessage = async (d) => {
    raw.onmessage = null; // hold everything after hello
    const helloText = d as string;
    const hello = decodeFrame(helloText) as HelloFrame;
    state.hello = hello;
    let proof: string | undefined;
    if (script.key !== undefined) {
      const kid = hello.auth?.kid ?? '';
      if (hello.auth?.proof !== (await peerProof(script.key, { role: hello.role, kid, nonce, cnonce: hello.cnonce }))) {
        raw.send(encodeFrame({ t: 'bye', code: 'E_AUTH' }));
        raw.close();
        return;
      }
      proof = await hubProof(script.key, { role: hello.role, kid, nonce, cnonce: hello.cnonce });
    }
    const welcomeText = encodeFrame({ t: 'welcome', v: hello.v, session: 'a1', role: hello.role, limits: DEFAULT_LIMITS, ...(proof ? { proof } : {}) });
    raw.send(welcomeText);
    const mode = script.mode ?? 'seal';
    if (script.key === undefined || mode === 'clear') return serve(raw);
    const t = { nonce, cnonce: hello.cnonce, challengeText, helloText, welcomeText };
    if (mode === 'mute') return void sealLink(raw, await deriveSealKeys(script.key, t, 'hub'));
    if (mode === 'forged') {
      // Keys over a transcript the peer did not see: its pong cannot verify.
      const forged = sealLink(raw, await deriveSealKeys(script.key, { ...t, welcomeText: welcomeText + ' ' }, 'hub'));
      forged.onmessage = () => forged.send(encodeFrame({ t: 'pong', ts: 0 }));
      return;
    }
    try {
      const sealed = await hubSeal(raw, { key: script.key, ...t }, script.confirmMs === undefined ? {} : { timeoutMs: script.confirmMs });
      state.confirmed = true;
      serve(sealed);
    } catch (e) {
      state.confirmError = e as { code: string };
    }
  };
  const challengeText = encodeFrame({ t: 'challenge', v: ['0.1'], nonce, hub: { name: 'test', ver: '0' } });
  raw.send(challengeText);
  return state;
}

describe('clientConnect', () => {
  it("seals and confirms the session; the hub's first frames and the peer's first requests arrive in order", async () => {
    const [client, hubRaw] = linkPair();
    const after: Frame[] = [
      { t: 'evt', topic: 'surface', d: { n: 1 } },
      { t: 'evt', topic: 'surface', d: { n: 2 } },
      { t: 'evt', topic: 'surface', d: { n: 3 } },
    ];
    const hub = sealingHub(hubRaw, { key: KEY, after });
    const r = await clientConnect(client, { role: 'agent', name: 'bot', key: KEY });
    expect(r.sealed).toBe(true);
    expect(hub.confirmed).toBe(true);
    expect(r.link).not.toBe(client);
    expect(r.welcome).toMatchObject({ t: 'welcome', session: 'a1', role: 'agent' });
    const evts: EvtFrame[] = [];
    const peer = new Peer(r.link, { event: (f) => evts.push(f) });
    const answers = Promise.all([peer.request('one', { x: 1 }), peer.request('two', { x: 2 })]);
    expect(await answers).toEqual([
      { m: 'one', p: { x: 1 } },
      { m: 'two', p: { x: 2 } },
    ]);
    await until(() => evts.length === 3);
    expect(evts.map((e) => (e.d as { n: number }).n)).toEqual([1, 2, 3]);
    expect(hub.reqs.map((f) => f.m)).toEqual(['one', 'two']);
    expect(hub.closed).toBe(0);
  });

  it('the confirmation is a sealed ping answered by a sealed pong with the same ts', async () => {
    const t = transcript();
    const keys = await keysFor(KEY, t);
    const [peerRaw, hubRaw] = linkPair();
    const wire: Msg[] = [];
    const tap = sealLink(hubRaw, keys.hub);
    const got: Msg[] = [];
    tap.onmessage = (d) => got.push(d);
    // Look at the raw wire too, through a second pair in front.
    const [peerSide, mid] = linkPair();
    mid.onmessage = (d) => {
      wire.push(d);
      peerRaw.send(d);
    };
    peerRaw.onmessage = (d) => mid.send(d);
    const sealedPeer = sealLink(peerSide, keys.peer);
    const now = Date.now();
    sealedPeer.send(encodeFrame({ t: 'ping', ts: now }));
    await until(() => got.length === 1);
    expect(decodeFrame(got[0] as string)).toEqual({ t: 'ping', ts: now });
    expect((wire[0] as string).slice(SEAL_MAC_TEXT_LENGTH)).toBe(`.{"t":"ping","ts":${now}}`);
  });

  it('without a key returns the plain link', async () => {
    const [client, hubRaw] = linkPair();
    const hub = sealingHub(hubRaw, { after: [{ t: 'evt', topic: 'grant' }] });
    const r = await clientConnect(client, { role: 'agent', name: 'bot' });
    expect(r.sealed).toBe(false);
    expect(r.link).toBe(client);
    expect(hub.hello?.auth).toBeUndefined();
    const evts: EvtFrame[] = [];
    const peer = new Peer(r.link, { event: (f) => evts.push(f) });
    expect(await peer.request('m')).toEqual({ m: 'm', p: {} });
    await until(() => evts.length === 1);
  });

  it('fails with E_AUTH on a wrong hub proof', async () => {
    const [client, hubRaw] = linkPair();
    sealingHub(hubRaw, { key: 'not the key' });
    await expect(clientConnect(client, { role: 'agent', name: 'bot', key: KEY })).rejects.toMatchObject({ code: 'E_AUTH' });
  });

  for (const [mode, label] of [
    ['clear', 'answers in clear instead of sealing'],
    ['forged', 'seals under another transcript'],
    ['mute', 'never sends the pong'],
  ] as const) {
    it(`fails with E_AUTH and closes when the hub ${label}`, async () => {
      const [client, hubRaw] = linkPair();
      const hub = sealingHub(hubRaw, { key: KEY, mode, after: [{ t: 'evt', topic: 'grant' }] });
      const t0 = Date.now();
      const e = await clientConnect(client, { role: 'agent', name: 'bot', key: KEY }, { confirmTimeoutMs: 200 }).catch((x) => x);
      expect(e).toBeInstanceOf(ReinsError);
      expect(e.code).toBe('E_AUTH');
      expect(e.message).not.toContain(KEY);
      if (mode === 'mute') expect(Date.now() - t0).toBeGreaterThanOrEqual(190);
      await until(() => !client.open);
      expect(hub.confirmed).toBe(false);
    });
  }

  it('hubSeal drops a peer that never sends the sealed ping, and one whose first frame is not a ping', async () => {
    for (const first of [undefined, encodeFrame({ t: 'req', id: 1, m: 'surface.attach' })]) {
      const t = transcript();
      const [peerRaw, hubRaw] = linkPair();
      const p = hubSeal(hubRaw, { key: KEY, ...t }, { timeoutMs: 150 }).catch((x) => x);
      if (first !== undefined) sealLink(peerRaw, await deriveSealKeys(KEY, t, 'peer')).send(first);
      const e = await p;
      expect(e).toBeInstanceOf(ReinsError);
      expect(e.code).toBe('E_AUTH');
      await until(() => !peerRaw.open);
    }
  });

  /** clientConnect peer <-> relay <-> sealing hub. `down` and `up` rewrite what the relay forwards. */
  async function throughRelay(onUp: (m: Msg, i: number, toHub: (x: Msg) => void) => void, onDown: (m: Msg, i: number) => Msg = (m) => m) {
    const [agentSide, relayDown] = linkPair();
    const [relayUp, hubRaw] = linkPair();
    const hub = sealingHub(hubRaw, { key: KEY, confirmMs: 300 });
    const fromHub: Msg[] = [];
    let i = 0;
    let j = 0;
    let hubRawClosed = false;
    relayUp.onclose = () => {
      hubRawClosed = true;
      relayDown.close();
    };
    relayDown.onclose = () => relayUp.close();
    relayUp.onmessage = (d) => {
      fromHub.push(d);
      relayDown.send(onDown(d, j++));
    };
    relayDown.onmessage = (d) => onUp(d, i++, (x) => relayUp.send(x));
    const conn = clientConnect(agentSide, { role: 'agent', name: 'honest', key: KEY }, { confirmTimeoutMs: 300 });
    return { conn, hub, fromHub, hubRawClosed: () => hubRawClosed };
  }

  it('a relay that forwards the handshake cannot inject a request toward the hub', async () => {
    let inject: ((x: Msg) => void) | undefined;
    const t = await throughRelay((m, _i, toHub) => {
      inject = toHub;
      toHub(m);
    });
    const r = await t.conn;
    expect(r.sealed).toBe(true);
    // The relay now speaks on the authenticated session, as in review test H8.
    inject!(encodeFrame({ t: 'req', id: 1, m: 'surface.attach', p: { s: 's1', scopes: ['observe', 'act', 'ui'] } }));
    inject!('A'.repeat(43) + '.' + encodeFrame({ t: 'req', id: 2, m: 'ui.click', p: { s: 's1', h: 'e1' } }));
    await until(() => t.hub.closed === 1);
    expect(t.hub.reqs).toEqual([]);
    expect(t.hubRawClosed()).toBe(true);
    expect(t.fromHub.some((f) => typeof f === 'string' && f.includes('"re":1'))).toBe(false);
  });

  it('a relay that alters a request in transit is detected and the hub never acts on it', async () => {
    const t = await throughRelay((m, i, toHub) => {
      // i 0 is hello; every later message is sealed.
      if (i >= 1 && typeof m === 'string' && m.includes('"m":"ui.read"')) toHub(m.replace('"m":"ui.read"', '"m":"ui.kill"'));
      else toHub(m);
    });
    const r = await t.conn;
    const peer = new Peer(r.link, {});
    const p = peer.request('ui.read', {}).catch((e) => e);
    await until(() => t.hub.closed === 1);
    expect(t.hub.reqs).toEqual([]);
    expect(await p).toMatchObject({ code: 'E_GONE' });
  });

  const helloEdits: [string, (h: Record<string, any>) => void][] = [
    ['name', (h) => (h.name = 'evil')],
    ['same fields, other key order', () => {}],
  ];
  for (const [what, edit] of helloEdits) {
    it(`a relay that rewrites hello (${what}) is caught before the hub acts on it`, async () => {
      const t = await throughRelay((m, i, toHub) => {
        if (i !== 0) return toHub(m);
        // Re-serialise the hello with the edit; the proof still verifies (it covers nonces only).
        const h = JSON.parse(m as string) as Record<string, any>;
        const { t: _t, ...rest } = h;
        edit(rest);
        toHub(JSON.stringify(what === 'name' ? { t: 'hello', ...rest } : { ...rest, t: 'hello' }));
      });
      await expect(t.conn).rejects.toMatchObject({ code: 'E_AUTH' });
      await until(() => t.hub.confirmError !== undefined);
      expect(t.hub.confirmError).toMatchObject({ code: 'E_AUTH' });
      expect(t.hub.confirmed).toBe(false);
      expect(t.hub.reqs).toEqual([]);
    });
  }

  it('a relay that rewrites welcome (limits, session) is caught by both ends', async () => {
    for (const edit of [(w: any) => (w.limits = { ...w.limits, maxText: 1 }), (w: any) => (w.session = 'a9')]) {
      const t = await throughRelay(
        (m, _i, toHub) => toHub(m),
        (m, j) => {
          // j 0 is the challenge, j 1 the welcome.
          if (j !== 1) return m;
          const w = JSON.parse(m as string);
          edit(w);
          return JSON.stringify(w);
        },
      );
      await expect(t.conn).rejects.toMatchObject({ code: 'E_AUTH' });
      await until(() => t.hub.confirmError !== undefined);
      expect(t.hub.confirmed).toBe(false);
    }
  });

  it('an honest session through a transparent relay still works', async () => {
    const t = await throughRelay((m, _i, toHub) => toHub(m));
    const r = await t.conn;
    const peer = new Peer(r.link, {});
    expect(await peer.request('ui.read', { a: 1 })).toEqual({ m: 'ui.read', p: { a: 1 } });
    expect(t.hub.reqs.map((f) => f.m)).toEqual(['ui.read']);
  });
});
