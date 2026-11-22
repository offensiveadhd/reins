import { DEFAULT_LIMITS, Peer, ReinsError, decodeFrame, encodeFrame, hubProof, hubSeal, linkPair, peerProof, randomToken } from '@reins/core';
import type { Frame, HelloFrame, Limits, Link, Manifest, PeerHandlers, SurfaceInfo, Topic } from '@reins/core';

export const KEY = 'test-secret-key-0123456789';

export const manifest: Manifest = {
  reins: '0.1',
  app: { id: 'brew-kiosk', name: 'Brew Kiosk', version: '1.0.0', description: 'Self-service coffee ordering.' },
  actions: [
    {
      name: 'cart.add',
      description: 'Add an item.',
      risk: 'safe',
      params: { type: 'object', properties: { sku: { type: 'string', enum: ['latte', 'mocha'] }, qty: { type: 'integer', minimum: 1, maximum: 9 } }, required: ['sku'] },
    },
  ],
  views: [],
  state: [{ name: 'cart', description: 'items and totals' }],
  exposure: 'auto',
  profile: 'open',
};

export const surfaceInfo = (s = 's1', attached = false): SurfaceInfo => ({
  s,
  origin: 'http://localhost:5173',
  url: 'http://localhost:5173/',
  title: 'Brew',
  app: manifest.app,
  profile: 'open',
  digest: 'digest',
  attached,
});

export interface Received {
  m: string;
  p: Record<string, any>;
}

export interface FakeOptions {
  key?: string;
  hubKey?: string; // key used for the hub proof (wrong value simulates a squatter)
  limits?: Partial<Limits>;
  /** The versions listed in `challenge.v`. Default `['0.2', '0.1']`; `['0.1']` plays a hub that speaks 0.1. */
  versions?: string[];
  /** Answer requests. Throw ReinsError to send an error. Default: `{}`. */
  respond?: (m: string, p: Record<string, any>) => unknown | Promise<unknown>;
}

const tick = (ms = 0) => new Promise<void>((r) => setTimeout(r, ms));
export { tick };

/**
 * A scripted hub, speaking the hub side of SPEC sections 5 and 6 over a linkPair.
 * `received` records every request after the handshake and every binary frame.
 */
export class FakeHub {
  readonly link: Link;
  readonly received: Received[] = [];
  readonly binary: Uint8Array[] = [];
  readonly frames: Frame[] = [];
  respond: NonNullable<FakeOptions['respond']>;
  peer!: Peer;
  helloSeen: HelloFrame | undefined;
  ready: Promise<void>;
  limits: Limits;
  #hub: Link;
  #o: FakeOptions;

  constructor(o: FakeOptions = {}) {
    const [agentSide, hubSide] = linkPair();
    this.link = agentSide;
    this.#hub = hubSide;
    this.#o = o;
    this.limits = { ...DEFAULT_LIMITS, ...(o.limits ?? {}) };
    this.respond = o.respond ?? defaultRespond;
    this.ready = this.#run();
  }

  async #run(): Promise<void> {
    const key = this.#o.key ?? KEY;
    const hub = this.#hub;
    const nonce = randomToken(32);
    const challengeText = encodeFrame({ t: 'challenge', v: this.#o.versions ?? ['0.2', '0.1'], nonce, hub: { name: 'fake', ver: '0' } });
    const [hello, helloText] = await new Promise<[HelloFrame, string]>((resolve) => {
      hub.onmessage = (d) => {
        const f = decodeFrame(d as string);
        if (f.t === 'hello') {
          hub.onmessage = null;
          resolve([f, d as string]);
        }
      };
      hub.send(challengeText);
    });
    this.helloSeen = hello;
    const kid = hello.auth?.kid ?? 'default';
    const ctx = { role: hello.role, kid, nonce, cnonce: hello.cnonce };
    const expected = await peerProof(key, ctx);
    if (hello.auth?.proof !== expected) {
      hub.send(encodeFrame({ t: 'bye', code: 'E_AUTH', msg: 'bad proof' }));
      hub.close();
      return;
    }
    const proof = await hubProof(this.#o.hubKey ?? key, ctx);
    const welcomeText = encodeFrame({ t: 'welcome', v: hello.v, session: 'a1', role: 'agent', limits: this.limits, proof });
    hub.send(welcomeText);
    // Like the real hub: seal, and wait for the agent to confirm the session.
    try {
      this.#hub = await hubSeal(hub, { key, nonce, cnonce: hello.cnonce, challengeText, helloText, welcomeText });
    } catch {
      return;
    }
    const handlers: PeerHandlers = {
      request: async (m, p) => {
        this.received.push({ m, p });
        return this.respond(m, p);
      },
      binary: (b) => {
        this.binary.push(b);
      },
    };
    this.peer = new Peer(this.#hub, handlers, { limits: this.limits });
  }

  event(topic: Topic, d: unknown, s?: string): void {
    this.peer.event(topic, d, s === undefined ? {} : { s });
  }

  /** Count `ping` frames reaching the hub; with `mute` set, swallow everything the agent sends. */
  spy(): { pings: number; mute: boolean } {
    const state = { pings: 0, mute: false };
    const inner = this.#hub.onmessage!;
    this.#hub.onmessage = (d) => {
      if (typeof d === 'string' && d.includes('"t":"ping"')) state.pings++;
      if (!state.mute) inner(d);
    };
    return state;
  }

  methods(): string[] {
    return this.received.map((r) => r.m);
  }
  last(m: string): Received | undefined {
    return [...this.received].reverse().find((r) => r.m === m);
  }
}

export function defaultRespond(m: string, p: Record<string, any>): unknown {
  switch (m) {
    case 'hub.info':
      return { name: 'fake', ver: '0', v: ['0.2', '0.1'], profile: 'open', surfaces: 1, agents: 1 };
    case 'surfaces.list':
      return { surfaces: [surfaceInfo('s1'), surfaceInfo('s2')] };
    case 'surface.attach':
      return { grant: { id: 'g1', s: p.s, scopes: p.scopes, exp: Date.now() + 1e6 }, surface: surfaceInfo(p.s, true), manifest };
    case 'surface.detach':
    case 'stream.close':
    case 'cursor.set':
    case 'show.toast':
    case 'show.highlight':
    case 'show.clear':
    case 'nav.go':
      return {};
    case 'act':
      return { result: { total: 4.5 }, rev: 3 };
    case 'read':
      return { text: 'hello', truncated: false };
    case 'state.get':
      return { state: { cart: { items: [] } } };
    case 'sub':
    case 'unsub':
      return { topics: p.topics };
    case 'cursor.move':
      return { x: 10, y: 20 };
    case 'show.view':
      return { result: 'drawn' };
    case 'stream.open':
      return { ch: 7, credit: 512 };
    default:
      if (m.startsWith('ui.')) return { rev: 4 };
      throw new ReinsError('E_UNKNOWN_METHOD', `unknown method ${m}`);
  }
}
