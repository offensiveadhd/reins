// Plays the hub for a driver under test, with hand-built frames on an in-memory link.
//
// The driver is given `options.link` (the in-page transport), which SPEC 5 counts as a
// verified hub, so no surface key or sealing is involved. `connectUnverified` instead hands
// the driver a WebSocket stand-in, which is what an unauthenticated hub looks like.
import { linkPair } from '@reins/core';
import type { Link } from '@reins/core';
import { createDriver } from '@reins/driver';
import type { Driver, DriverOptions } from '@reins/driver';

export interface HubSide {
  d: Driver;
  link: Link;
  /** The `hello` frame the driver sent, parsed. */
  hello: any;
  /** Every frame the driver sent after the handshake, parsed (binary frames as Uint8Array). */
  frames: any[];
  /** Send a request as the hub; resolves with the whole `res` frame. */
  send(m: string, p?: Record<string, unknown>, extra?: { ag?: string; c?: 1 }): Promise<any>;
  /** The error code of a request, or 'ok'. */
  code(m: string, p?: Record<string, unknown>, extra?: { ag?: string; c?: 1 }): Promise<string>;
  /** The result of a request that must succeed. */
  ok(m: string, p?: Record<string, unknown>, extra?: { ag?: string; c?: 1 }): Promise<any>;
  /** Attach agent `ag` (default a1) with `scopes` (default all). */
  attach(scopes?: string[], ag?: string, extra?: { c?: 1; name?: string }): Promise<any>;
}

const LIMITS = { maxText: 262144, maxBinary: 16384, heartbeatMs: 15000, reqTimeoutMs: 15000, consentTimeoutMs: 60000 };
export const ALL_SCOPES = ['observe', 'act', 'ui', 'cursor', 'show', 'nav'];

/**
 * `versions`: what the played hub lists in `challenge.v`. `['0.1']` plays a hub that speaks 0.1.
 * `caps`: what it lists in `welcome.caps`. A test answers the driver's requests itself, from `frames`.
 */
function serve(link: Link, versions: string[] = ['0.2', '0.1'], caps?: string[]): Omit<HubSide, 'd' | 'hello'> & { helloP: Promise<any> } {
  const frames: any[] = [];
  const pending = new Map<number, (f: any) => void>();
  let id = 0;
  let resolveHello!: (h: any) => void;
  const helloP = new Promise<any>((r) => (resolveHello = r));
  let welcomed = false;
  link.onmessage = (data) => {
    if (typeof data !== 'string') {
      frames.push(data);
      return;
    }
    const f = JSON.parse(data);
    if (!welcomed && f.t === 'hello') {
      welcomed = true;
      link.send(JSON.stringify({ t: 'welcome', v: f.v, session: 's1', role: 'surface', limits: LIMITS, ...(caps && { caps }) }));
      resolveHello(f);
      return;
    }
    if (f.t === 'res' && pending.has(f.re)) {
      pending.get(f.re)!(f);
      pending.delete(f.re);
      return;
    }
    if (f.t === 'ping') link.send(JSON.stringify({ t: 'pong', ts: f.ts }));
    frames.push(f);
  };
  link.send(JSON.stringify({ t: 'challenge', v: versions, nonce: 'bm9uY2Vub25jZW5vbmNlbm9uY2Vub25jZW5vbmNlMDA', hub: { name: 'conformance', ver: '0' } }));
  const send = (m: string, p: Record<string, unknown> = {}, extra: { ag?: string; c?: 1 } = {}) =>
    new Promise<any>((resolve) => {
      const f: any = { t: 'req', id: ++id, m, p, ag: extra.ag ?? 'a1' };
      if (extra.c) f.c = 1;
      pending.set(f.id, resolve);
      link.send(JSON.stringify(f));
    });
  const code = async (m: string, p?: Record<string, unknown>, extra?: { ag?: string; c?: 1 }) => {
    const r = await send(m, p, extra);
    return r.ok ? 'ok' : r.e.code;
  };
  const ok = async (m: string, p?: Record<string, unknown>, extra?: { ag?: string; c?: 1 }) => {
    const r = await send(m, p, extra);
    if (!r.ok) throw new Error(`${m}: ${r.e.code} ${r.e.msg}`);
    return r.r;
  };
  const attach = (scopes = ALL_SCOPES, ag = 'a1', extra: { c?: 1; name?: string } = {}) =>
    ok('attach', { agent: { id: ag, name: extra.name ?? 'Claude' }, scopes, reason: 'help', cred: `cred-${ag}` }, extra.c ? { ag, c: 1 } : { ag });
  return { link, frames, send, code, ok, attach, helloP };
}

/** Play the hub on one end of a link: `helloP` resolves when a driver on the other end says hello. */
export function serveSurface(link: Link, versions?: string[]): Omit<HubSide, 'd' | 'hello'> & { helloP: Promise<any> } {
  return serve(link, versions);
}

/** A driver connected over an app-built link (a verified hub). */
export async function connectSurface(opts: Partial<DriverOptions> = {}, setup?: (d: Driver) => void, versions?: string[], caps?: string[]): Promise<HubSide> {
  const [mine, hubSide] = linkPair();
  const h = serve(hubSide, versions, caps);
  const d = createDriver({ app: { id: 'test-app', name: 'Test App', version: '1.0.0' }, policy: 'open', reconnect: false, link: mine, ...opts });
  setup?.(d);
  await d.connect();
  const hello = await h.helloP;
  return { ...h, d, hello };
}

/** A WebSocket stand-in whose far end is the hub side of a linkPair. */
class FakeWebSocket {
  static last: FakeWebSocket | null = null;
  readyState = 0;
  bufferedAmount = 0;
  binaryType = 'arraybuffer';
  onopen: ((e: unknown) => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onclose: ((e: unknown) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  hub: Link;
  #me: Link;
  constructor(readonly url: string) {
    FakeWebSocket.last = this;
    [this.hub, this.#me] = linkPair();
    this.#me.onmessage = (d) => this.onmessage?.({ data: d });
    this.#me.onclose = () => {
      this.readyState = 3;
      this.onclose?.({});
    };
    setTimeout(() => {
      this.readyState = 1;
      this.onopen?.({});
    }, 0);
  }
  send(d: string | Uint8Array) {
    this.#me.send(d);
  }
  close() {
    this.#me.close();
  }
}

/** A driver that dialled a WebSocket hub without a surface key: the hub is unverified. */
export async function connectUnverified(opts: Partial<DriverOptions> = {}, setup?: (d: Driver) => void): Promise<HubSide> {
  const w = window as unknown as { WebSocket: unknown };
  const saved = w.WebSocket;
  w.WebSocket = FakeWebSocket;
  FakeWebSocket.last = null;
  try {
    const d = createDriver({ app: { id: 'test-app', name: 'Test App', version: '1.0.0' }, policy: 'open', reconnect: false, ...opts });
    setup?.(d);
    const connected = d.connect();
    for (let i = 0; i < 200 && !FakeWebSocket.last; i++) await new Promise((r) => setTimeout(r, 5));
    const h = serve(FakeWebSocket.last!.hub);
    await connected;
    const hello = await h.helloP;
    return { ...h, d, hello };
  } finally {
    w.WebSocket = saved;
  }
}
