/**
 * The extension's service worker, apart from the browser's own API (SPEC 15, `@reins/tab`):
 * which tabs the person handed over, and the sockets that carry their frames to the hub.
 * `extension/background.ts` gives it `chrome.*`; a test gives it stand-ins.
 *
 * A tab is handed over by the person, in the extension's own window, and by nothing else.
 * From then on the extension runs the driver in that tab's documents, in the world of its
 * content scripts, for as long as they have the origin the tab had at that moment. The
 * driver opens no socket: the page's Content Security Policy and its permission to reach
 * this machine play no part. It asks this worker for one, and the worker dials the hub as
 * a carrier (SPEC 3, "Carried socket"), stating the origin the browser gave it for the
 * document that asks. What a page's own scripts say never reaches here: they have no way
 * to speak on a port of the extension.
 */
import { WS_SUBPROTOCOL, carryUrl, urlOrigin } from '@reins/core';
import type { AppInfo } from '@reins/core';
import type { InjectorMessage, PageConfig, PageMessage } from '@reins/electron/page';
import { DEFAULT_HUB, loopbackHub } from './hub-url.js';

export { DEFAULT_HUB, loopbackHub } from './hub-url.js';

/** The name of the port a content script opens to the service worker. */
export const PORT_NAME = 'reins-tab';
/** The app id every handed-over tab gives itself: what a hub holds a surface key for. */
export const APP_ID = 'browser-tab';
/** How often every live document is told that the extension still runs (the lease of page.ts). */
export const ALIVE_MS = 2_000;
/** What the driver's own lines call whatever put it in the page. */
export const BY = 'the Reins extension';

/** Frames waiting for a hub socket to open, at most; then the channel is given up. */
const BACKLOG = 256;
/** How many text frames from the hub are looked at for `welcome` or `bye`: the handshake, nothing after it. */
const PEEK = 3;

export interface Settings {
  /** The hub's address: a ws URL on a loopback address. */
  hub: string;
  /** The surface key the hub holds for `browser-tab`, when it holds one. */
  key?: string;
}

/** A tab the person handed over: the origin it had then. Kept where it outlives a worker that was put to sleep. */
export interface Adopted {
  origin: string;
  since: number;
}

/**
 * Where a tab's connection to the hub stands. `unreachable`: the socket never opened
 * (no hub there, or one that does not list this extension: a browser does not say which).
 * `refused`: the hub answered and said no, with `code`.
 */
export type LinkState = 'idle' | 'connecting' | 'connected' | 'unreachable' | 'refused';

export interface TabState {
  adopted: boolean;
  origin?: string;
  /** A document of the tab is running the driver now. */
  live: boolean;
  link: LinkState;
  code?: string;
  /** Consent prompts up, and requests waiting for the person, in the tab. */
  asking: number;
  waiting: number;
}

export type Badge = 'off' | 'waiting' | 'on' | 'asking';

/** As much of a `chrome.runtime.Port` as is used. */
export interface PortLike {
  name: string;
  sender?: { tab?: { id?: number }; frameId?: number; origin?: string; url?: string };
  postMessage(message: unknown): void;
  disconnect(): void;
  onMessage: { addListener(fn: (message: unknown) => void): void };
  onDisconnect: { addListener(fn: () => void): void };
}

/** As much of a browser `WebSocket` as is used. */
export interface SocketLike {
  binaryType: string;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  send(data: string | Uint8Array): void;
  close(): void;
}

/** What the relay needs of the browser. */
export interface RelayHost {
  settings(): Promise<Settings>;
  load(): Promise<Record<string, Adopted>>;
  save(all: Record<string, Adopted>): Promise<void>;
  /** The tab's URL, when the browser gives it to this extension; undefined when it does not. */
  tabUrl(tabId: number): Promise<string | undefined>;
  /** Run the content script in the tab's top document. Rejects when the extension may not. */
  inject(tabId: number): Promise<void>;
  badge(tabId: number, state: Badge): void;
  socket(url: string, protocol: string): SocketLike;
  /** Call `fn` every `ms`; returns what stops it. */
  every(ms: number, fn: () => void): () => void;
  now(): number;
}

interface Channel {
  ws: SocketLike;
  backlog: (string | Uint8Array)[] | undefined;
  opened: boolean;
  peeked: number;
}

interface Live {
  port: PortLike;
  tabId: number;
  /** The origin stated to the hub for this document. */
  origin: string;
  /** The hub to dial, or why none is dialled. */
  hub: { url: string } | { error: string };
  ready: boolean;
  queue: unknown[];
  channels: Map<number, Channel>;
  link: LinkState;
  code?: string;
  asking: number;
  waiting: number;
  gone: boolean;
}

/** Can a tab that shows `url` be handed over: a page of the web, or a local file. Returns its origin. */
export function tabOrigin(url: string | undefined): string | undefined {
  if (typeof url !== 'string') return undefined;
  const origin = urlOrigin(url);
  if (origin === null) return undefined;
  return /^https?:\/\//.test(origin) || origin === 'file://' ? origin : undefined;
}

/** How a handed-over tab names itself to agents: its host, which the hub's listing shows next to the origin. */
export function tabApp(origin: string): AppInfo {
  let name = 'Browser tab';
  try {
    const host = new URL(origin).host;
    if (host !== '') name = host.slice(0, 80);
    else if (origin === 'file://') name = 'Local file';
  } catch {
    // keep the plain name
  }
  return { id: APP_ID, name, version: '0', description: 'A browser tab its person handed over with the Reins extension. It declares no actions: use the UI tree.' };
}

function toBase64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

function fromBase64(text: string): Uint8Array {
  const s = atob(text);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

const count = (n: unknown): number => (typeof n === 'number' && Number.isInteger(n) && n >= 0 ? Math.min(n, 99) : 0);

export class Relay {
  readonly #host: RelayHost;
  readonly #tabs = new Map<number, Live>();
  #adopted: Promise<Record<string, Adopted>> | undefined;
  #stopBeat: (() => void) | undefined;

  constructor(host: RelayHost) {
    this.#host = host;
  }

  #all(): Promise<Record<string, Adopted>> {
    this.#adopted ??= this.#host.load().then(
      (all) => ({ ...all }),
      () => ({}),
    );
    return this.#adopted;
  }

  async #forget(tabId: number): Promise<void> {
    const all = await this.#all();
    if (all[tabId] === undefined) return;
    delete all[tabId];
    await this.#host.save({ ...all }).catch(() => {});
    this.#host.badge(tabId, 'off');
  }

  #post(live: Live, m: InjectorMessage | { op: 'start'; cfg: PageConfig }): void {
    if (live.gone) return;
    try {
      live.port.postMessage(m);
    } catch {
      this.#drop(live);
    }
  }

  #badge(live: Live): void {
    if (live.gone) return;
    this.#host.badge(live.tabId, live.asking + live.waiting > 0 ? 'asking' : live.link === 'connected' ? 'on' : 'waiting');
  }

  /** End what this worker holds for one document: its sockets, its place in the list. */
  #drop(live: Live): void {
    if (live.gone) return;
    live.gone = true;
    for (const c of live.channels.values()) {
      try {
        c.ws.close();
      } catch {
        // already closed
      }
    }
    live.channels.clear();
    if (this.#tabs.get(live.tabId) === live) this.#tabs.delete(live.tabId);
    if (this.#tabs.size === 0) {
      this.#stopBeat?.();
      this.#stopBeat = undefined;
    }
  }

  /**
   * The person hands a tab over. Remembers the origin the tab has now and runs the driver
   * in its document. Answers why not, in words for the person, when it cannot.
   */
  async adopt(tabId: number): Promise<{ ok: true } | { ok: false; why: string }> {
    const origin = tabOrigin(await this.#host.tabUrl(tabId));
    if (origin === undefined) {
      return { ok: false, why: 'This tab cannot be handed over. It shows a page of the browser itself or of another extension, or a page this extension was not let into.' };
    }
    try {
      loopbackHub((await this.#host.settings()).hub);
    } catch (e) {
      return { ok: false, why: `Check the hub address in the settings below: ${(e as Error).message}.` };
    }
    const all = await this.#all();
    all[tabId] = { origin, since: this.#host.now() };
    await this.#host.save({ ...all });
    try {
      await this.#host.inject(tabId);
    } catch {
      await this.#forget(tabId);
      return { ok: false, why: 'The browser did not let the extension into this page. Some pages are closed to every extension: the browser\'s own, its web store, and pages an administrator blocked.' };
    }
    if (!this.#tabs.has(tabId)) this.#host.badge(tabId, 'waiting');
    return { ok: true };
  }

  /** The person takes a tab back: its driver ends for good, and documents to come are left alone. */
  async release(tabId: number, why = 'you took this tab back'): Promise<void> {
    const live = this.#tabs.get(tabId);
    if (live !== undefined) {
      this.#post(live, { op: 'stop', why });
      this.#drop(live);
    }
    await this.#forget(tabId);
  }

  /** A tab was closed. */
  async removed(tabId: number): Promise<void> {
    const live = this.#tabs.get(tabId);
    if (live !== undefined) this.#drop(live);
    await this.#forget(tabId);
  }

  /**
   * A handed-over tab finished loading a document: run the driver there too. Where the
   * browser no longer lets the extension in (the tab left the site it was handed over on),
   * the tab is no longer handed over.
   */
  async navigated(tabId: number): Promise<void> {
    if ((await this.#all())[tabId] === undefined) return;
    try {
      await this.#host.inject(tabId);
    } catch {
      const live = this.#tabs.get(tabId);
      if (live !== undefined) this.#drop(live);
      await this.#forget(tabId);
    }
  }

  async state(tabId: number): Promise<TabState> {
    const rec = (await this.#all())[tabId];
    const live = this.#tabs.get(tabId);
    if (rec === undefined) return { adopted: false, live: false, link: 'idle', asking: 0, waiting: 0 };
    return {
      adopted: true,
      origin: rec.origin,
      live: live !== undefined,
      link: live?.link ?? 'idle',
      ...(live?.code !== undefined && { code: live.code }),
      asking: live?.asking ?? 0,
      waiting: live?.waiting ?? 0,
    };
  }

  /**
   * A content script opened its port. Listeners are set before anything is awaited, so that
   * nothing it sends is missed; what it sends waits until the tab is known to be handed over.
   */
  connected(port: PortLike): void {
    const tabId = port.sender?.tab?.id;
    // Only the top document of a tab, on the port this extension's own content script opens.
    if (port.name !== PORT_NAME || typeof tabId !== 'number' || port.sender?.frameId !== 0) {
      try {
        port.disconnect();
      } catch {
        // gone already
      }
      return;
    }
    const live: Live = { port, tabId, origin: '', hub: { error: 'not ready' }, ready: false, queue: [], channels: new Map(), link: 'idle', asking: 0, waiting: 0, gone: false };
    port.onMessage.addListener((m) => {
      if (live.gone) return;
      if (live.ready) this.#fromPage(live, m);
      else if (live.queue.length < BACKLOG) live.queue.push(m);
    });
    port.onDisconnect.addListener(() => {
      const was = this.#tabs.get(tabId) === live;
      this.#drop(live);
      // The tab stays handed over: its next document asks again.
      if (was) void this.#all().then((all) => all[tabId] !== undefined && !this.#tabs.has(tabId) && this.#host.badge(tabId, 'waiting'));
    });
    void this.#admit(live);
  }

  async #admit(live: Live): Promise<void> {
    const { port, tabId } = live;
    const refuse = (why: string): void => {
      this.#post(live, { op: 'stop', why });
      this.#drop(live);
      try {
        port.disconnect();
      } catch {
        // gone already
      }
    };
    const rec = (await this.#all())[tabId];
    if (live.gone) return;
    if (rec === undefined) return refuse('this tab was not handed over');
    // The document that asks, as the browser reports it: never anything the page sent.
    const here = tabOrigin(port.sender?.url);
    if (here !== rec.origin) {
      // The tab left the site it was handed over on. It is not handed over where it went.
      await this.#forget(tabId);
      return refuse('this tab left the site it was handed over on');
    }
    let settings: Settings;
    try {
      settings = await this.#host.settings();
    } catch {
      settings = { hub: DEFAULT_HUB };
    }
    if (live.gone) return;
    try {
      live.hub = { url: loopbackHub(settings.hub) };
    } catch (e) {
      live.hub = { error: (e as Error).message };
    }
    // What the browser says the document's origin is: `null` for a page it sandboxed, whatever its URL.
    const stated = port.sender?.origin;
    live.origin = typeof stated === 'string' && stated !== '' ? stated : rec.origin;
    const old = this.#tabs.get(tabId);
    if (old !== undefined && old !== live) this.#drop(old);
    this.#tabs.set(tabId, live);
    this.#stopBeat ??= this.#host.every(ALIVE_MS, () => {
      for (const l of [...this.#tabs.values()]) this.#post(l, { op: 'alive' });
    });
    const cfg: PageConfig = {
      by: BY,
      app: tabApp(rec.origin),
      mode: 'hub',
      hub: 'url' in live.hub ? live.hub.url : DEFAULT_HUB,
      // The worker opens every socket: the page's own policy and permissions take no part.
      transport: 'bridge',
      levels: [],
      ...(typeof settings.key === 'string' && settings.key !== '' && { key: settings.key }),
    };
    this.#post(live, { op: 'start', cfg });
    live.ready = true;
    this.#badge(live);
    for (const m of live.queue.splice(0)) this.#fromPage(live, m);
  }

  #fromPage(live: Live, raw: unknown): void {
    if (typeof raw !== 'string' || raw.length > 64 * 1024 * 1024) return;
    let m: PageMessage;
    try {
      m = JSON.parse(raw) as PageMessage;
    } catch {
      return;
    }
    if (typeof m !== 'object' || m === null) return;
    switch (m.op) {
      case 'ping':
        this.#post(live, { op: 'alive' });
        return;
      case 'hello':
      case 'status':
        return;
      case 'attention':
        live.asking = count(m.asking);
        live.waiting = count(m.waiting);
        this.#badge(live);
        return;
    }
    if (typeof m.ch !== 'number' || !Number.isSafeInteger(m.ch)) return;
    const ch = m.ch;
    if (m.op === 'open') {
      if (live.channels.has(ch)) return;
      if (m.kind !== 'relay') return this.#post(live, { op: 'close', ch, final: true, why: 'the extension carries a tab to a hub and hosts none' });
      return this.#open(live, ch);
    }
    const c = live.channels.get(ch);
    if (c === undefined) return;
    if (m.op === 'close') {
      live.channels.delete(ch);
      try {
        c.ws.close();
      } catch {
        // already closed
      }
      return;
    }
    if (m.op !== 'data') return;
    let d: string | Uint8Array | undefined;
    try {
      d = typeof m.t === 'string' ? m.t : typeof m.b === 'string' ? fromBase64(m.b) : undefined;
    } catch {
      d = undefined;
    }
    if (d === undefined) return;
    if (c.backlog !== undefined) {
      if (c.backlog.length >= BACKLOG) {
        live.channels.delete(ch);
        try {
          c.ws.close();
        } catch {
          // already closed
        }
        return this.#post(live, { op: 'close', ch });
      }
      c.backlog.push(d);
    } else {
      try {
        c.ws.send(d);
      } catch {
        // the socket is closing: its close event ends the channel
      }
    }
  }

  /** The page asks for a socket to the hub: dial it as a carrier, for the origin of the document that asks. */
  #open(live: Live, ch: number): void {
    if ('error' in live.hub) {
      live.link = 'unreachable';
      this.#badge(live);
      return this.#post(live, { op: 'close', ch, final: true, why: live.hub.error });
    }
    let ws: SocketLike;
    try {
      ws = this.#host.socket(carryUrl(live.hub.url, live.origin), WS_SUBPROTOCOL);
    } catch {
      live.link = 'unreachable';
      this.#badge(live);
      return this.#post(live, { op: 'close', ch });
    }
    ws.binaryType = 'arraybuffer';
    const c: Channel = { ws, backlog: [], opened: false, peeked: 0 };
    live.channels.set(ch, c);
    if (live.link !== 'refused' && live.link !== 'unreachable') live.link = 'connecting';
    this.#badge(live);
    const mine = (): boolean => !live.gone && live.channels.get(ch) === c;
    ws.onopen = () => {
      if (!mine()) return ws.close();
      c.opened = true;
      for (const d of c.backlog ?? []) ws.send(d);
      c.backlog = undefined;
      this.#post(live, { op: 'opened', ch });
    };
    ws.onmessage = (ev) => {
      if (!mine()) return;
      const d = ev.data;
      if (typeof d === 'string') {
        // The handshake is in clear, with or without a key: it says whether the hub took this tab.
        if (c.peeked < PEEK) {
          c.peeked += 1;
          try {
            const f = JSON.parse(d) as { t?: unknown; code?: unknown };
            if (f.t === 'welcome') {
              live.link = 'connected';
              delete live.code;
              this.#badge(live);
            } else if (f.t === 'bye' && typeof f.code === 'string' && f.code !== 'OK') {
              live.link = 'refused';
              live.code = f.code.replace(/[^A-Z_]/g, '').slice(0, 32);
              this.#badge(live);
            }
          } catch {
            // not a frame this worker reads
          }
        }
        this.#post(live, { op: 'data', ch, t: d });
      } else if (d instanceof ArrayBuffer) this.#post(live, { op: 'data', ch, b: toBase64(new Uint8Array(d)) });
    };
    const end = (): void => {
      if (!mine()) return;
      live.channels.delete(ch);
      if (!c.opened) live.link = 'unreachable';
      else if (live.link === 'connected' || live.link === 'connecting') live.link = 'idle';
      this.#badge(live);
      this.#post(live, { op: 'close', ch });
    };
    ws.onclose = end;
    ws.onerror = end;
  }
}
