// Starting a hub in-process for black-box tests, and connecting raw peers to it.
// The hub is the reference implementation (`startHub` on port 0); peers are `RawConn`s.
import { startHub } from '@reins/hub';
import type { Hub, HubOptions } from '@reins/hub';
import { memoryAudit } from '@reins/hub/broker';
import { NO_ANSWER, RawConn, handshake, randomToken } from './wire.js';
import type { Frame, HandshakeResult, HelloSpec, OpenOptions } from './wire.js';

export const ORIGIN = 'http://localhost:5173';
export const AGENT_KEY = randomToken();
export const AGENT_KEY_2 = randomToken();
export const SURFACE_KEY = randomToken();

export function testManifest(over: Record<string, unknown> = {}): Record<string, any> {
  return {
    reins: '0.1',
    app: { id: 'brew-kiosk', name: 'Brew Kiosk', version: '1.0.0' },
    actions: [
      { name: 'cart.add', description: 'Add an item', risk: 'safe', params: { type: 'object', properties: { sku: { type: 'string' } }, required: ['sku'] } },
      { name: 'order.submit', description: 'Place the order', risk: 'sensitive' },
      { name: 'admin.refund', description: 'Refund an order', risk: 'dangerous' },
    ],
    views: [{ name: 'chart', description: 'Bar chart' }],
    state: [{ name: 'cart', description: 'items' }],
    exposure: 'auto',
    profile: 'open',
    ...over,
  };
}

export interface TestHub {
  hub: Hub;
  url: string;
  port: number;
  audit: ReturnType<typeof memoryAudit>;
  /** Open a raw connection; it is closed by `close()`. */
  open(opts?: OpenOptions): Promise<RawConn>;
  /** An authenticated, sealed agent with its pump running. */
  agent(spec?: Partial<HelloSpec> & { origin?: string }): Promise<RawConn & { session: string; hs: HandshakeResult }>;
  /** An admitted surface with its pump running and a default request handler. */
  surface(spec?: Partial<HelloSpec> & { origin?: string; handler?: (f: Frame) => unknown }): Promise<RawConn & { session: string; hs: HandshakeResult }>;
  close(): Promise<void>;
}

/** The default surface: grants what it is asked, answers forwarded methods. */
export function defaultSurfaceHandler(f: Frame): unknown {
  switch (f.m) {
    case 'attach':
      return { scopes: f.p.scopes, ttlMs: 3_600_000 };
    case 'detach':
    case 'stream.close':
      return {};
    case 'stream.open':
      return { credit: 512 };
    case 'act':
      return { result: { ok: true }, rev: 1 };
    case 'observe':
      return { rev: 1, nodes: [], url: `${ORIGIN}/`, title: 'Brew', vp: [800, 600] };
    case 'never':
      return NO_ANSWER;
    default:
      return { rev: 1 };
  }
}

export async function startTestHub(over: Partial<HubOptions> = {}): Promise<TestHub> {
  const audit = memoryAudit();
  const hub = await startHub({
    port: 0,
    agents: [
      { kid: 'default', key: AGENT_KEY },
      { kid: 'other', key: AGENT_KEY_2 },
    ],
    surfaces: { origins: [ORIGIN] },
    policy: 'open',
    audit,
    ...over,
  });
  const conns: RawConn[] = [];
  const open = async (opts: OpenOptions = {}) => {
    const c = await RawConn.open(hub.url, opts);
    conns.push(c);
    return c;
  };
  const t: TestHub = {
    hub,
    url: hub.url,
    port: hub.port,
    audit,
    open,
    async agent(spec = {}) {
      const c = await open(spec.origin !== undefined ? { origin: spec.origin } : {});
      const hs = await handshake(c, { role: 'agent', key: AGENT_KEY, ...spec });
      if (!hs.welcome) throw new Error(`agent refused: ${hs.answerText}`);
      c.live();
      return Object.assign(c, { session: hs.welcome.session as string, hs });
    },
    async surface(spec = {}) {
      const c = await open({ origin: spec.origin ?? ORIGIN });
      const hs = await handshake(c, { role: 'surface', name: 'page', surface: { manifest: testManifest(), url: `${ORIGIN}/menu`, title: 'Brew - Menu' }, ...spec });
      if (!hs.welcome) throw new Error(`surface refused: ${hs.answerText}`);
      c.live(spec.handler ?? defaultSurfaceHandler);
      return Object.assign(c, { session: hs.welcome.session as string, hs });
    },
    async close() {
      for (const c of conns) c.terminate();
      await hub.close();
    },
  };
  return t;
}

/** Resolve once `cond()` is true; polls with real timers. */
export async function until(cond: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}
