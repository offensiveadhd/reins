// Shared test helper: a fake hub built from core's linkPair, codec and Peer (SPEC 5 and 6).
//
// The driver dials it the way a deployed driver dials ws://127.0.0.1:7346: through a
// WebSocket (a stand-in whose far end is a linkPair link). Without `key` that is an
// unverified hub, as anything listening on the port would be. With `key` the fake hub
// proves the key in `welcome`, like the real one. `connectVerified` is the usual choice.
import { DEFAULT_LIMITS, Peer, SCOPES, SUPPORTED_VERSIONS, decodeFrame, encodeFrame, hubProof, hubSeal, linkPair, randomToken } from '@reins/core';
import type { EvtFrame, FlowFrame, HelloFrame, Limits, Link, Scope } from '@reins/core';
import { createDriver } from '../src/index.js';
import type { Driver, DriverOptions } from '../src/index.js';
import { shadowOf } from '../src/overlay.js';
import { agentLabel } from '../src/text.js';

export const sleep = (ms = 0) => new Promise<void>((r) => setTimeout(r, ms));

/** A surface key the fake hub knows. */
export const TEST_KEY = 'dGVzdC1zdXJmYWNlLWtleS0wMTIzNDU2Nzg5YWJjZGVm';

/** Resolve to 'ok' or the error code. */
export function code(p: Promise<unknown>): Promise<string> {
  return p.then(
    () => 'ok',
    (e: { code?: string }) => e.code ?? 'throw',
  );
}

export interface FakeHub {
  d: Driver;
  hub: Peer;
  hubLink: Link;
  hello: HelloFrame;
  events: EvtFrame[];
  flows: FlowFrame[];
  req<R = any>(m: string, p?: object, o?: { ag?: string; c?: 1 }): Promise<R>;
  attach(scopes?: Scope[], ag?: string, name?: string, c?: 1): Promise<{ scopes: Scope[]; ttlMs: number }>;
}

/** A WebSocket stand-in whose far end is a linkPair link the fake hub drives. */
class FakeWS {
  static last: FakeWS | null = null;
  readyState = 0;
  bufferedAmount = 0;
  binaryType = 'blob';
  onopen: ((e: unknown) => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onclose: ((e: unknown) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  hub: Link;
  #me: Link;
  constructor(
    readonly url: string,
    readonly proto: string,
  ) {
    FakeWS.last = this;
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

export interface ConnectOptions {
  /**
   * When the hub is unverified, play the person and press Allow on the attach card
   * (after it arms). Default true.
   */
  autoAllow?: boolean;
  /** The versions the fake hub lists in `challenge.v`. Default: all the driver speaks; `['0.1']` plays a hub that speaks 0.1. */
  versions?: string[];
  /** Limits the fake hub announces in `welcome`, over the defaults (how long it waits for a consent prompt, say). */
  limits?: Partial<Limits>;
  /** What the fake hub lists in `welcome.caps`. Default: nothing, like a hub that takes no actions later. */
  caps?: string[];
  /** Answers what the driver asks of the hub (`manifest.update`). */
  request?: (m: string, p: any) => unknown;
}

export async function connectDriver(opts: Partial<DriverOptions> = {}, setup?: (d: Driver) => void, co: ConnectOptions = {}): Promise<FakeHub> {
  const saved = (window as any).WebSocket;
  (window as any).WebSocket = FakeWS;
  FakeWS.last = null;
  let d: Driver;
  let hubLink: Link;
  let hello: HelloFrame;
  try {
    d = createDriver({ app: { id: 'test-app', name: 'Test App', version: '1.0.0', description: 'A test app' }, policy: 'open', reconnect: false, ...opts });
    setup?.(d);
    const connected = d.connect();
    await sleep(5);
    if (!FakeWS.last) throw new Error('driver did not dial');
    hubLink = (FakeWS.last as FakeWS).hub;
    const raw = hubLink;
    const helloP = new Promise<[HelloFrame, string]>((resolve) => {
      raw.onmessage = (data) => {
        const f = decodeFrame(data as string);
        if (f.t === 'hello') {
          raw.onmessage = null;
          resolve([f, data as string]);
        }
      };
    });
    const nonce = randomToken(32);
    const challengeText = encodeFrame({ t: 'challenge', v: co.versions ?? [...SUPPORTED_VERSIONS], nonce, hub: { name: 'fake', ver: '0' } });
    raw.send(challengeText);
    let helloText: string;
    [hello, helloText] = await helloP;
    const welcome: Record<string, unknown> = { t: 'welcome', v: hello.v, session: 's1', role: 'surface', limits: { ...DEFAULT_LIMITS, ...co.limits }, ...(co.caps && { caps: co.caps }) };
    const keyed = hello.auth !== undefined && opts.key !== undefined;
    if (keyed) welcome.proof = await hubProof(opts.key!, { role: 'surface', kid: hello.auth!.kid, nonce, cnonce: hello.cnonce });
    const welcomeText = encodeFrame(welcome as any);
    raw.send(welcomeText);
    // Like the real hub: a keyed surface is sealed and must confirm the session.
    if (keyed) hubLink = await hubSeal(raw, { key: opts.key!, nonce, cnonce: hello.cnonce, challengeText, helloText, welcomeText });
    await connected;
  } finally {
    (window as any).WebSocket = saved;
  }
  const events: EvtFrame[] = [];
  const flows: FlowFrame[] = [];
  const hub = new Peer(hubLink, { event: (f) => events.push(f), flow: (f) => flows.push(f), ...(co.request && { request: co.request }) });
  const req = <R = any>(m: string, p: object = {}, o: { ag?: string; c?: 1 } = {}) => hub.request<R>(m, p, { ag: o.ag ?? 'a1', ...(o.c ? { c: 1 as const } : {}) });
  const attach = (scopes: Scope[] = [...SCOPES], ag = 'a1', name = 'Claude', c?: 1) => {
    // `cred`: the id of the agent's credential, as a hub sends it. One credential for each agent id here.
    // `v`: the version the agent's own link speaks, which a 0.2 hub sends with every attach. Here: the hub's own.
    const p = req<{ scopes: Scope[]; ttlMs: number }>('attach', { agent: { id: ag, name }, scopes, reason: 'help with the order', cred: `cred-${ag}`, v: hello.v }, c ? { ag, c } : { ag });
    // The card names the agent as the overlay does everywhere: quoted, with its session id.
    if (!d.hubVerified && co.autoAllow !== false && !opts.consent) void allowWhenArmed(p, `${agentLabel(name, ag)} wants to control this page`);
    return p;
  };
  return { d, hub, hubLink, hello, events, flows, req, attach };
}

/** A driver whose hub proved the surface key: the normal, verified setup. */
export function connectVerified(opts: Partial<DriverOptions> = {}, setup?: (d: Driver) => void, co: ConnectOptions = {}): Promise<FakeHub> {
  return connectDriver({ key: TEST_KEY, ...opts }, setup, co);
}

/** Press Allow (trusted) on the card whose text contains `text`, once it is armed, until `p` settles. */
export async function allowWhenArmed(p: Promise<unknown>, text: string): Promise<void> {
  let settled = false;
  p.then(
    () => (settled = true),
    () => (settled = true),
  );
  while (!settled) {
    await sleep(25);
    const root = overlay().root;
    const card = root ? Array.from(root.querySelectorAll('.card')).find((c) => (c.textContent ?? '').includes(text)) : undefined;
    const allow = card && Array.from(card.querySelectorAll('button')).find((b) => b.textContent === 'Allow');
    if (allow && !allow.classList.contains('wait')) allow.dispatchEvent(trusted(new MouseEvent('click', { bubbles: true })));
  }
}

/** The overlay host (wherever it sits) and its closed shadow root. */
export function overlay(): { host: HTMLElement; root: ShadowRoot } {
  const host = Array.from(document.querySelectorAll('[data-reins="ignore"]')).find((e) => shadowOf(e)) as HTMLElement;
  return { host, root: host ? shadowOf(host)! : (undefined as unknown as ShadowRoot) };
}

/**
 * Make a happy-dom event look trusted. In a browser no script can: `isTrusted` is a native
 * accessor on every event that cannot be redefined, and the driver reads it through the
 * native getter. happy-dom has no such flag, and there the driver takes a real event object
 * that carries this property (primordials.ts, `isTrusted`). A plain object never counts.
 */
export function trusted<E extends Event>(ev: E): E {
  Object.defineProperty(ev, 'isTrusted', { value: true });
  return ev;
}
