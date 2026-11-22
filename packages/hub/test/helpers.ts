import { Peer, ReinsError, clientConnect, linkPair, randomToken } from '@reins/core';
import type { EvtFrame, FlowFrame, Link, Manifest, ReqFrame, WelcomeFrame } from '@reins/core';
import { Broker, memoryAudit } from '../src/broker.js';
import type { BrokerConfig, LinkMeta } from '../src/broker.js';

export const KEY = randomToken(32);
/** A second agent credential (`kid` `other`), for tests that need two credentials. */
export const KEY2 = randomToken(32);
export const SURFACE_KEY = randomToken(32);
/** The audit key `makeBroker` uses: its chain is keyed unless a test overrides it. */
export const AUDIT_KEY = randomToken(32);
export const ORIGIN = 'http://localhost:5173';

export function manifest(id = 'brew-kiosk'): Manifest {
  return {
    reins: '0.1',
    app: { id, name: 'Brew Kiosk', version: '1.0.0' },
    actions: [
      { name: 'cart.add', description: 'Add an item', risk: 'safe', params: { type: 'object', properties: { sku: { type: 'string' } }, required: ['sku'] } },
      { name: 'order.submit', description: 'Place the order', risk: 'sensitive' },
      { name: 'admin.refund', description: 'Refund an order', risk: 'dangerous' },
    ],
    views: [{ name: 'chart', description: 'Bar chart' }],
    state: [{ name: 'cart' }],
    exposure: 'auto',
    profile: 'open',
  };
}

/** Wait (without timers, so fake timers do not interfere) until `cond` holds. */
export async function until(cond: () => boolean, what = 'condition'): Promise<void> {
  for (let i = 0; i < 5000; i++) {
    if (cond()) return;
    await new Promise<void>((r) => setImmediate(r));
  }
  throw new Error(`timed out waiting for ${what}`);
}

export async function flush(n = 50): Promise<void> {
  for (let i = 0; i < n; i++) await new Promise<void>((r) => setImmediate(r));
}

export function makeBroker(over: Partial<BrokerConfig> = {}) {
  const audit = memoryAudit();
  const broker = new Broker({
    agents: [{ kid: 'default', key: KEY, name: 'default' }],
    surfaces: { origins: ['http://localhost:*'] },
    policy: 'open',
    audit,
    auditKey: AUDIT_KEY,
    ...over,
  });
  return { broker, audit };
}

export interface FakeAgent {
  welcome: WelcomeFrame;
  peer: Peer;
  link: Link;
  events: EvtFrame[];
  flows: FlowFrame[];
  readonly closed: string | undefined;
  session: string;
}

export async function connectAgent(
  broker: Broker,
  opts: { kid?: string; key?: string | null; name?: string; meta?: LinkMeta; versions?: string[] } = {},
): Promise<FakeAgent> {
  const [hubSide, mine] = linkPair();
  broker.accept(hubSide, opts.meta ?? {});
  const hello: Parameters<typeof clientConnect>[1] = { role: 'agent', name: opts.name ?? 'bot', kid: opts.kid ?? 'default' };
  if (opts.key !== null) hello.key = opts.key ?? KEY;
  // `versions: ['0.1']`: an agent that speaks 0.1, which picks 0.1 from the hub's list.
  const { welcome, link } = await clientConnect(mine, hello, opts.versions ? { versions: opts.versions } : {});
  const events: EvtFrame[] = [];
  const flows: FlowFrame[] = [];
  let closed: string | undefined;
  const peer = new Peer(link, { event: (f) => events.push(f), flow: (f) => flows.push(f), close: (c) => (closed = c) });
  return {
    welcome,
    peer,
    link,
    events,
    flows,
    session: welcome.session,
    get closed() {
      return closed;
    },
  };
}

export type Handler = (m: string, p: Record<string, unknown>, frame: ReqFrame) => unknown;

export const defaultHandler: Handler = (m, p) => {
  if (m === 'attach') return { scopes: p.scopes, ttlMs: 3_600_000 };
  if (m === 'stream.open') return { credit: 512 };
  if (m === 'act') return { result: { ok: true }, rev: 1 };
  return { rev: 1 };
};

export interface FakeSurface {
  welcome: WelcomeFrame;
  peer: Peer;
  link: Link;
  /** The session was sealed and confirmed (the surface presented a key). */
  sealed: boolean;
  reqs: { m: string; p: Record<string, unknown>; frame: ReqFrame }[];
  bins: Uint8Array[];
  handler: Handler;
  readonly closed: string | undefined;
  session: string;
}

export async function connectSurface(
  broker: Broker,
  opts: { origin?: string | null; url?: string; manifest?: unknown; key?: string; kid?: string; handler?: Handler; wrap?: (l: Link) => Link; versions?: string[] } = {},
): Promise<FakeSurface> {
  const [hubSide, mine] = linkPair();
  const origin = opts.origin === null ? undefined : (opts.origin ?? ORIGIN);
  broker.accept(opts.wrap ? opts.wrap(hubSide) : hubSide, origin !== undefined ? { origin } : {});
  const m = (opts.manifest ?? manifest()) as Manifest;
  const hello: Parameters<typeof clientConnect>[1] = {
    role: 'surface',
    name: 'surface',
    surface: { manifest: m, url: opts.url ?? `${ORIGIN}/`, title: 'Brew' },
  };
  if (opts.key !== undefined) {
    hello.key = opts.key;
    hello.kid = opts.kid ?? (m.app?.id as string);
  }
  const { welcome, link, sealed } = await clientConnect(mine, hello, opts.versions ? { versions: opts.versions } : {});
  const reqs: FakeSurface['reqs'] = [];
  const bins: Uint8Array[] = [];
  let closed: string | undefined;
  const s: FakeSurface = {
    welcome,
    peer: undefined as unknown as Peer,
    link,
    sealed,
    reqs,
    bins,
    handler: opts.handler ?? defaultHandler,
    session: welcome.session,
    get closed() {
      return closed;
    },
  };
  s.peer = new Peer(link, {
    request: (method, p, frame) => {
      reqs.push({ m: method, p, frame });
      return s.handler(method, p, frame);
    },
    binary: (b) => bins.push(b),
    close: (c) => (closed = c),
  });
  return s;
}

/** Expect a promise to reject with a ReinsError of `code`. */
export async function rejectsWith(p: Promise<unknown>, code: string): Promise<ReinsError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof ReinsError && e.code === code) return e;
    throw new Error(`expected ${code}, got ${e instanceof ReinsError ? `${e.code}: ${e.message}` : String(e)}`);
  }
  throw new Error(`expected ${code}, got success`);
}

/** A Link wrapper whose `bufferedAmount` the test controls. */
export class PressureLink implements Link {
  pressure = 0;
  constructor(readonly inner: Link) {}
  send(d: string | Uint8Array): void {
    this.inner.send(d);
  }
  close(): void {
    this.inner.close();
  }
  get onmessage() {
    return this.inner.onmessage;
  }
  set onmessage(fn) {
    this.inner.onmessage = fn;
  }
  get onclose() {
    return this.inner.onclose;
  }
  set onclose(fn) {
    this.inner.onclose = fn;
  }
  get bufferedAmount(): number {
    return this.pressure;
  }
  get open(): boolean {
    return this.inner.open;
  }
}
