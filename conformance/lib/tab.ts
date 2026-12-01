// Stand-ins for what the extension's service worker has of the browser (`RelayHost`): tabs,
// the ports content scripts open, the sockets the worker dials. No browser is involved; the
// real one is driven by scripts/tab-check.mjs.
import type { Adopted, Badge, PortLike, RelayHost, Settings, SocketLike } from '@reins/tab';

export class FakeSocket implements SocketLike {
  binaryType = '';
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  sent: (string | Uint8Array)[] = [];
  closed = false;
  constructor(
    readonly url: string,
    readonly protocol: string,
  ) {}
  send(data: string | Uint8Array): void {
    this.sent.push(data);
  }
  close(): void {
    this.closed = true;
  }
  /** The hub took the connection. */
  open(): void {
    this.onopen?.({});
  }
  /** The hub sent a frame. */
  receive(data: string | ArrayBuffer): void {
    this.onmessage?.({ data });
  }
  /** The socket ended: refused, or closed by the hub. */
  end(): void {
    this.onclose?.({});
  }
}

export class FakePort implements PortLike {
  name: string;
  sender: PortLike['sender'];
  /** What the worker posted to the content script. */
  posted: any[] = [];
  disconnected = false;
  #message: ((m: unknown) => void)[] = [];
  #disconnect: (() => void)[] = [];
  onMessage = { addListener: (fn: (m: unknown) => void) => void this.#message.push(fn) };
  onDisconnect = { addListener: (fn: () => void) => void this.#disconnect.push(fn) };
  constructor(sender: PortLike['sender'], name = 'reins-tab') {
    this.sender = sender;
    this.name = name;
  }
  postMessage(m: unknown): void {
    if (this.disconnected) throw new Error('port closed');
    this.posted.push(m);
  }
  disconnect(): void {
    this.disconnected = true;
  }
  /** The content script sends: the page code's messages are JSON texts. */
  say(m: unknown): void {
    for (const fn of this.#message) fn(typeof m === 'string' ? m : JSON.stringify(m));
  }
  /** The document went away. */
  drop(): void {
    this.disconnected = true;
    for (const fn of this.#disconnect) fn();
  }
  ops(): string[] {
    return this.posted.map((m) => m.op);
  }
}

export interface FakeBrowser extends RelayHost {
  /** What each tab shows. Absent: the browser does not give this extension the tab's URL. */
  urls: Map<number, string>;
  /** Tabs the browser lets the extension run its script in. */
  open: Set<number>;
  injected: number[];
  badges: Map<number, Badge>;
  sockets: FakeSocket[];
  stored: Record<string, Adopted>;
  config: Settings;
  /** Run the worker's beat once. */
  beat(): void;
  beating(): boolean;
  /** A document of tab `tabId` opens its port. */
  port(tabId: number, over?: Partial<NonNullable<PortLike['sender']>>, name?: string): FakePort;
}

export function fakeBrowser(): FakeBrowser {
  let beats: (() => void) | undefined;
  const b: FakeBrowser = {
    urls: new Map(),
    open: new Set(),
    injected: [],
    badges: new Map(),
    sockets: [],
    stored: {},
    config: { hub: 'ws://127.0.0.1:7346/' },
    settings: async () => ({ ...b.config }),
    load: async () => ({ ...b.stored }),
    save: async (all) => {
      b.stored = { ...all };
    },
    tabUrl: async (tabId) => b.urls.get(tabId),
    inject: async (tabId) => {
      if (!b.open.has(tabId)) throw new Error('Cannot access contents of the page');
      b.injected.push(tabId);
    },
    badge: (tabId, state) => void b.badges.set(tabId, state),
    socket: (url, protocol) => {
      const s = new FakeSocket(url, protocol);
      b.sockets.push(s);
      return s;
    },
    every: (_ms, fn) => {
      beats = fn;
      return () => {
        beats = undefined;
      };
    },
    now: () => 1_700_000_000_000,
    beat: () => beats?.(),
    beating: () => beats !== undefined,
    port(tabId, over = {}, name) {
      const url = b.urls.get(tabId);
      let origin: string | undefined;
      try {
        origin = url !== undefined ? new URL(url).origin : undefined;
      } catch {
        origin = undefined;
      }
      return new FakePort({ tab: { id: tabId }, frameId: 0, ...(url !== undefined && { url }), ...(origin !== undefined && { origin }), ...over }, name);
    },
  };
  return b;
}

/** Let what the worker awaits (its notes, its settings) settle. */
export const settle = async (): Promise<void> => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
};
