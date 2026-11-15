// Shared test helper: a fake hub built from core's linkPair, codec and Peer (SPEC 5 and 6).
import { DEFAULT_LIMITS, Peer, SCOPES, decodeFrame, encodeFrame, linkPair, randomToken } from '@reins/core';
import type { EvtFrame, FlowFrame, HelloFrame, Link, Scope } from '@reins/core';
import { createDriver } from '../src/index.js';
import type { Driver, DriverOptions } from '../src/index.js';
import { shadowOf } from '../src/overlay.js';

export const sleep = (ms = 0) => new Promise<void>((r) => setTimeout(r, ms));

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

export async function connectDriver(opts: Partial<DriverOptions> = {}, setup?: (d: Driver) => void): Promise<FakeHub> {
  const [hubLink, surfLink] = linkPair();
  const d = createDriver({ app: { id: 'test-app', name: 'Test App', version: '1.0.0', description: 'A test app' }, link: surfLink, policy: 'open', ...opts });
  setup?.(d);
  const helloP = new Promise<HelloFrame>((resolve) => {
    hubLink.onmessage = (data) => {
      const f = decodeFrame(data as string);
      if (f.t === 'hello') resolve(f);
    };
  });
  hubLink.send(encodeFrame({ t: 'challenge', v: ['0.1'], nonce: randomToken(32), hub: { name: 'fake', ver: '0' } }));
  const connected = d.connect();
  const hello = await helloP;
  hubLink.onmessage = null;
  hubLink.send(encodeFrame({ t: 'welcome', v: '0.1', session: 's1', role: 'surface', limits: DEFAULT_LIMITS }));
  await connected;
  const events: EvtFrame[] = [];
  const flows: FlowFrame[] = [];
  const hub = new Peer(hubLink, { event: (f) => events.push(f), flow: (f) => flows.push(f) });
  const req = <R = any>(m: string, p: object = {}, o: { ag?: string; c?: 1 } = {}) => hub.request<R>(m, p, { ag: o.ag ?? 'a1', ...(o.c ? { c: 1 as const } : {}) });
  const attach = (scopes: Scope[] = [...SCOPES], ag = 'a1', name = 'Claude', c?: 1) =>
    req<{ scopes: Scope[]; ttlMs: number }>('attach', { agent: { id: ag, name }, scopes, reason: 'help with the order' }, c ? { ag, c } : { ag });
  return { d, hub, hubLink, hello, events, flows, req, attach };
}

/** The overlay host and its closed shadow root. */
export function overlay(): { host: HTMLElement; root: ShadowRoot } {
  const host = Array.from(document.documentElement.children).find((e) => e.getAttribute('data-reins') === 'ignore' && shadowOf(e)) as HTMLElement;
  return { host, root: shadowOf(host)! };
}

/** Make a happy-dom event look trusted (impossible for page script in a real browser). */
export function trusted<E extends Event>(ev: E): E {
  Object.defineProperty(ev, 'isTrusted', { value: true });
  return ev;
}
