/**
 * The main-process half (SPEC 3, "Electron port"): the broker lives in the main process
 * and a window reaches it over a `MessageChannelMain`.
 *
 * Nothing here imports `electron`. The app passes in what is needed from it (`ipcMain`,
 * `MessageChannelMain`), and the types below are the parts of Electron's objects this file
 * touches, so the package builds and is tested without Electron installed.
 */
import { portLink, urlOrigin } from '@reins/core';
import type { Link, MessagePortLike } from '@reins/core';
import { ATTENTION_MAX, ATTENTION_SUFFIX, CHANNEL, TOKEN_PATTERN } from './bridge.js';
import type { PortAnswer } from './bridge.js';

// ───────────────────────────── the parts of Electron used ─────────────────────────────

/** `MessagePortMain`: an EventEmitter, not an EventTarget, so `portLink` cannot take it as it is. */
export interface MessagePortMainLike {
  postMessage(message: unknown, transfer?: unknown[]): void;
  start(): void;
  close(): void;
  on(event: 'message', listener: (e: { data: unknown }) => void): unknown;
  on(event: 'close', listener: () => void): unknown;
}

/** `MessageChannelMain`. */
export interface MessageChannelMainLike {
  port1: MessagePortMainLike;
  port2: MessagePortMainLike;
}

/** `WebFrameMain`, as `event.senderFrame` and `webContents.mainFrame` give it. */
export interface WebFrameMainLike {
  /** The frame's origin as Chromium serialises it: `file://`, `app://notes`, `null`. */
  readonly origin?: string;
  readonly url: string;
  /** null for a frame without a parent: the top-level frame of its page, and also the root of a fenced frame. */
  readonly parent: unknown;
  /** The frame's place in the frame tree, which tells the page's own top frame from any other. */
  readonly frameTreeNodeId?: number;
  postMessage(channel: string, message: unknown, transfer?: unknown[]): void;
}

/** `WebContents`. */
export interface WebContentsLike {
  /** `window`, `browserView`, `webview`, `offscreen`, `backgroundPage`, `remote`. */
  getType?(): string;
  isDestroyed?(): boolean;
  /** The top-level frame of the page these contents show. */
  readonly mainFrame?: WebFrameMainLike | null;
  /** The window these contents are shown in: the window itself for its own page, the window a view was added to, null for a view in none. */
  getOwnerBrowserWindow?(): WindowLike | null | undefined;
  /** For a `<webview>` guest: the contents of the page that embeds it. */
  readonly hostWebContents?: WebContentsLike | null;
  once(event: 'destroyed', listener: () => void): unknown;
}

/** `BrowserWindow`, as far as this file asks it: whose contents these are, and whether anyone can see them. */
export interface WindowLike {
  readonly webContents: WebContentsLike;
  isVisible(): boolean;
  once(event: 'show', listener: () => void): unknown;
  /** Used for the attention signal only, and only where the window has them. */
  isFocused?(): boolean;
  isDestroyed?(): boolean;
  /** Flash the taskbar button (Windows), ask for attention in the dock (macOS) or set the urgency hint (Linux). Takes no focus. */
  flashFrame?(flag: boolean): void;
  on?(event: 'focus', listener: () => void): unknown;
}

/** How long the counts have to stay at zero before the signal stops. */
export const ATTENTION_SETTLE_MS = 300;

/** Electron's `app`, as far as the attention signal uses it. */
export interface AppLike {
  /** A counter on the app's icon: the dock on macOS, launchers that have one on Linux. Windows has none. */
  setBadgeCount?(count: number): boolean;
  dock?: { bounce?(type?: 'critical' | 'informational'): number } | undefined;
}

export interface AttentionOptions {
  /** Flash the window's taskbar button, or its equivalent, while something waits and the window is not in front. Default true. */
  flash?: boolean;
  /** Electron's `app`: with it, a badge count on the app's icon where the platform has one, and one bounce of the dock icon on macOS. */
  app?: AppLike;
}

/** `IpcMainEvent`. */
export interface IpcMainEventLike {
  readonly sender: WebContentsLike;
  /** null once the frame that sent the message has navigated away or is gone. */
  readonly senderFrame: WebFrameMainLike | null | undefined;
}

/** `ipcMain`. */
export interface IpcMainLike {
  on(channel: string, listener: (event: IpcMainEventLike, ...args: unknown[]) => void): unknown;
  removeListener(channel: string, listener: (...args: any[]) => void): unknown;
}

// ───────────────────────────── MessagePortMain as a Link ─────────────────────────────

/**
 * Wrap the main-process end of a `MessageChannelMain` as a Link. The frames are those of
 * the in-page port: strings for text, `Uint8Array` for binary, `null` for a close. Electron
 * emits `close` when the page's end is gone (the document unloaded, the window closed),
 * and that closes the link.
 */
export function mainPortLink(port: MessagePortMainLike): Link {
  const p: MessagePortLike = {
    onmessage: null,
    postMessage: (data) => port.postMessage(data),
    start: () => port.start(),
    close: () => port.close(),
  };
  port.on('message', (e) => p.onmessage?.(e));
  // The far end went away without saying so: what `portLink` takes as a close.
  port.on('close', () => p.onmessage?.({ data: null }));
  return portLink(p);
}

// ───────────────────────────── windows as surfaces ─────────────────────────────

export interface ReinsMainOptions {
  ipcMain: IpcMainLike;
  MessageChannelMain: new () => MessageChannelMainLike;
  /**
   * Where a window's link goes: `(link, meta) => broker.accept(link, meta)`. `meta.origin`
   * is the frame's origin as Electron reports it, which the broker checks against its
   * surface allowlist, so that list names the app's own origin (`app://notes`, `file://`).
   * `meta.vouched` tells the broker that this process built the link to a window it
   * registered, so the surface is listed as verified.
   */
  accept(link: Link, meta: { origin: string; vouched: true }): void;
  /** IPC channel name, when `reins` is taken. The preload must use the same one. */
  channel?: string;
  /**
   * Draw the person's eye to a window in which an agent's request waits for their answer,
   * without taking the focus or bringing anything to the front. The page reports two
   * numbers (`electronAttention(driver)` there): consent prompts that are up, and requests
   * in the waiting list. While their sum is above zero and the window is not focused, its
   * taskbar button flashes and the app's icon carries the count; both stop when nothing
   * waits any more or the person comes to the window. `true` flashes; pass `{ app }` for
   * the badge as well. Off by default. Only a registered window that holds a link counts.
   */
  attention?: boolean | AttentionOptions;
  /** Told why a request for a port was refused. For logs; the page gets a shorter reason. */
  onRefused?(reason: string, event: IpcMainEventLike): void;
}

export interface AllowOptions {
  /**
   * Which page of the window may be the surface: its URL (compared without the `#fragment`),
   * several of them, or a function that is given the frame's URL and answers true. Checked
   * against the URL Electron reports for the frame when the page asks, never against one
   * the page states.
   *
   * A window that shows a file has to be registered with it. Every local file has the one
   * origin `file://`, so without the URL any other file that got into the window (a link,
   * a dropped file, a redirect) would be linked as the app. Pages of an app scheme
   * (`app://notes/...`) are the app's own, and need it only to tell them apart.
   */
  url?: string | readonly string[] | ((url: string) => boolean);
  /**
   * Let the page be a surface while it is not shown. Without it the page gets its link
   * when the window it is in is shown (`isVisible()`), and none before: nobody could see a
   * consent prompt in it. That holds for a window and for a view registered by its
   * `webContents` alike: for a view the window is the one Electron names as its owner
   * when the page asks, and a view that is in no window gets no link. Set `hidden` only
   * for a page whose agent needs no person, under a policy that asks none.
   *
   * What the rule does not see: a view that is hidden, of no size, or covered by another
   * view inside a window that is shown, and a window that is shown behind others.
   */
  hidden?: boolean;
  /**
   * Let a `<webview>` guest be a surface. The page that embeds a guest can draw over it,
   * consent prompt and indicator included, and the guest cannot tell (SPEC 12, Frames).
   * Set it only for a guest whose embedder is the app's own trusted page.
   */
  embedded?: boolean;
}

export interface ReinsMain {
  /**
   * Let this window's page ask for a link: pass the `BrowserWindow`, or the `webContents`
   * of a view (a `WebContentsView`, a `<webview>` guest). Either way the page is linked
   * only while the window it is in is shown, unless `hidden` says otherwise. Returns a
   * function that takes the permission back and closes the link.
   */
  allow(target: WindowLike | WebContentsLike, options?: AllowOptions): () => void;
  /** Close every link and stop listening. */
  close(): void;
}

/** The kinds of webContents a person looks at directly. An offscreen page or a background page shows no prompt to anyone. */
const VISIBLE_TYPES = new Set(['window', 'browserView']);

function frameOrigin(frame: WebFrameMainLike): string | null {
  // Electron before 18 has no `origin` on a frame: fall back to the origin of its URL.
  return typeof frame.origin === 'string' && frame.origin !== '' ? frame.origin : urlOrigin(frame.url);
}

const withoutFragment = (url: string): string => {
  const i = url.indexOf('#');
  return i === -1 ? url : url.slice(0, i);
};

/** Is `frame` the top-level frame of the page `contents` shows? A frame without a parent can also be the root of a fenced frame. */
function isTopFrame(frame: WebFrameMainLike, contents: WebContentsLike): boolean {
  if (frame.parent !== null) return false;
  const top = contents.mainFrame;
  if (top === undefined || top === null) return true;
  if (top === frame) return true;
  return typeof top.frameTreeNodeId === 'number' && top.frameTreeNodeId === frame.frameTreeNodeId;
}

interface Entry {
  embedded: boolean;
  hidden: boolean;
  url: AllowOptions['url'];
  /** The window that was registered. A view registered by its contents has none here: its window is asked for each time. */
  window: WindowLike | undefined;
  link: Link | null;
  /** The latest request of a page whose window is not shown yet: answered when it is. */
  waiting: { event: IpcMainEventLike; msg: unknown } | null;
  /** The window whose `show` is being waited for. */
  watching: WindowLike | null;
}

/** The window some contents are shown in, as Electron names it: undefined when they are in none, or when it cannot be asked. */
function ownerWindow(contents: WebContentsLike): WindowLike | undefined {
  const ask = (c: WebContentsLike | null | undefined): WindowLike | undefined => {
    try {
      const w = c?.getOwnerBrowserWindow?.();
      return w !== null && w !== undefined && typeof w.isVisible === 'function' ? w : undefined;
    } catch {
      return undefined;
    }
  };
  // A <webview> guest is shown where the page that embeds it is.
  return ask(contents) ?? ask(contents.hostWebContents);
}

/**
 * Serve links to the app's windows. A page asks through the preload (`electronLink()` in
 * the page); the request is answered only for the top-level frame of a window the app
 * registered with `allow()`, showing the page it was registered for, with a fresh
 * `MessageChannelMain` whose main-process end goes to `accept` under the origin Electron
 * reports for that frame. Nothing the page sends decides the origin or the URL.
 *
 * One window is one surface: a second request from the same window (its page reloaded, or
 * asked twice) closes the link it had.
 */
export function reinsMain(options: ReinsMainOptions): ReinsMain {
  const { ipcMain, MessageChannelMain, accept } = options;
  const channel = options.channel ?? CHANNEL;
  const allowed = new Map<WebContentsLike, Entry>();
  let closed = false;

  const refuse = (event: IpcMainEventLike, token: string | undefined, reason: string, say: string): void => {
    options.onRefused?.(reason, event);
    if (token === undefined) return;
    try {
      const answer: PortAnswer = { token, refused: say };
      event.senderFrame?.postMessage(channel, answer);
    } catch {
      // the frame is gone
    }
  };

  /** Does the page in the frame match what the window was registered for? */
  const pageAllowed = (entry: Entry, frame: WebFrameMainLike, origin: string): string | undefined => {
    const url = typeof frame.url === 'string' ? frame.url : '';
    if (entry.url === undefined) {
      // A file or an opaque page is one of countless with that origin: the window alone does not say which.
      if (origin === 'file://' || origin === 'null') return `the window shows a page of origin ${origin} and was registered without a URL: use allow(window, { url })`;
      return undefined;
    }
    let ok = false;
    if (typeof entry.url === 'function') {
      try {
        ok = entry.url(url) === true;
      } catch {
        ok = false;
      }
    } else {
      const list = typeof entry.url === 'string' ? [entry.url] : entry.url;
      ok = list.some((u) => typeof u === 'string' && withoutFragment(u) === withoutFragment(url));
    }
    return ok ? undefined : 'the window shows another page than the one it was registered for';
  };

  const onRequest = (event: IpcMainEventLike, msg: unknown): void => {
    if (closed) return;
    const raw = (msg as { token?: unknown } | null)?.token;
    const token = typeof raw === 'string' && TOKEN_PATTERN.test(raw) ? raw : undefined;
    if (token === undefined) return refuse(event, undefined, 'a request without a usable token', '');
    const entry = allowed.get(event.sender);
    if (entry === undefined) return refuse(event, token, 'the window is not registered with allow()', 'this window is not registered for Reins');
    const frame = event.senderFrame;
    if (!frame) return; // navigated away before the request arrived: its page is gone
    if (!isTopFrame(frame, event.sender)) return refuse(event, token, 'the request came from a frame inside the page', 'only the top-level page of a window can be a surface');
    const type = event.sender.getType?.() ?? 'window';
    if (type === 'webview' ? !entry.embedded : !VISIBLE_TYPES.has(type)) {
      const why = type === 'webview' ? 'a <webview> guest, which its embedder can cover; register it with { embedded: true } if that page is yours' : `a webContents of type ${type}, which shows no prompt to a person`;
      return refuse(event, token, why, 'this kind of page cannot be a surface');
    }
    const origin = frameOrigin(frame);
    if (origin === null) return refuse(event, token, 'the frame has no URL yet', 'the page has no origin yet');
    const wrong = pageAllowed(entry, frame, origin);
    if (wrong !== undefined) return refuse(event, token, wrong, 'this page is not the one the window was registered for');

    // A page nobody can see has nobody to ask. That is asked of the window it is in, whatever
    // was registered: the window itself, or a view by its contents. It gets the link when
    // that window is shown; a view in no window gets none.
    if (!entry.hidden) {
      const window = entry.window ?? ownerWindow(event.sender);
      if (window === undefined) {
        return refuse(event, token, 'the page is in no window, so nobody could see a prompt in it: add its view to a window, or register it with { hidden: true }', 'this page is in no window that is shown');
      }
      let visible = false;
      try {
        visible = window.isVisible() === true;
      } catch {
        // a window that cannot be asked counts as not shown
      }
      if (!visible) {
        entry.waiting = { event, msg };
        options.onRefused?.('the window is not shown: its link waits until it is, or register it with { hidden: true }', event);
        if (entry.watching !== window) {
          entry.watching = window;
          window.once('show', () => {
            if (entry.watching === window) entry.watching = null;
            const w = entry.waiting;
            entry.waiting = null;
            if (w !== null && allowed.get(w.event.sender) === entry) onRequest(w.event, w.msg);
          });
        }
        return;
      }
    }

    // One surface per window: the link of the document before this one ends here, and what waited in it with it.
    forget(event.sender, entry.window ?? ownerWindow(event.sender));
    entry.link?.close();
    const { port1, port2 } = new MessageChannelMain();
    const link = mainPortLink(port1);
    entry.link = link;
    try {
      const answer: PortAnswer = { token };
      frame.postMessage(channel, answer, [port2]);
    } catch {
      link.close();
      entry.link = null;
      return;
    }
    accept(link, { origin, vouched: true });
  };

  ipcMain.on(channel, onRequest as (event: IpcMainEventLike, ...args: unknown[]) => void);

  // ───────── attention ─────────
  const attention: AttentionOptions | undefined = options.attention === true ? {} : options.attention || undefined;
  /** What each page last reported and the person has not come to look at: prompts up plus requests waiting. */
  const unseen = new Map<WebContentsLike, number>();
  /** What each page reported last, seen or not. */
  const latest = new WeakMap<WebContentsLike, number>();
  /** Windows whose taskbar button was set flashing here, and windows whose focus is listened for. */
  const flashing = new Set<WindowLike>();
  const watched = new WeakSet<WindowLike>();
  const windowOf = (contents: WebContentsLike): WindowLike | undefined => allowed.get(contents)?.window ?? ownerWindow(contents);
  const badge = (): void => {
    let total = 0;
    for (const n of unseen.values()) total += n;
    try {
      attention?.app?.setBadgeCount?.(total);
    } catch {
      // a platform without a badge
    }
  };
  const calm = (window: WindowLike | undefined): void => {
    if (window === undefined || !flashing.delete(window)) return;
    try {
      if (window.isDestroyed?.() !== true) window.flashFrame?.(false);
    } catch {
      // the window is gone
    }
  };
  /** The person came to this window: whatever waits in it, they are looking at it now. */
  const seen = (window: WindowLike): void => {
    for (const contents of [...unseen.keys()]) if (windowOf(contents) === window) unseen.delete(contents);
    calm(window);
    badge();
  };
  /** A page's link ended, or the window is no longer registered: nothing waits there any more. */
  const forget = (contents: WebContentsLike, window: WindowLike | undefined): void => {
    if (!unseen.delete(contents)) return;
    if (window !== undefined && ![...unseen.keys()].some((c) => windowOf(c) === window)) calm(window);
    badge();
  };
  const onAttention = (event: IpcMainEventLike, msg: unknown): void => {
    if (closed || attention === undefined) return;
    // The same rule as for a link: the top frame of a registered window, and one that holds a link.
    const entry = allowed.get(event.sender);
    const frame = event.senderFrame;
    if (entry === undefined || entry.link === null || !frame || !isTopFrame(frame, event.sender)) return;
    const count = (n: unknown): number => (typeof n === 'number' && Number.isInteger(n) && n >= 0 ? Math.min(n, ATTENTION_MAX) : 0);
    const m = msg as { asking?: unknown; waiting?: unknown } | null;
    const n = count(m?.asking) + count(m?.waiting);
    const window = entry.window ?? ownerWindow(event.sender);
    latest.set(event.sender, n);
    if (n === 0) {
      // A card that moves to the waiting list counts as neither for an instant: the stretch
      // is over only when nothing asks or waits a moment later.
      const sender = event.sender;
      const t = setTimeout(() => {
        if ((latest.get(sender) ?? 0) === 0) forget(sender, window);
      }, ATTENTION_SETTLE_MS);
      (t as { unref?(): void }).unref?.();
      return;
    }
    let focused = false;
    try {
      focused = window?.isFocused?.() === true;
    } catch {
      // a window that cannot be asked counts as not in front
    }
    // In front already: the person sees the card or the indicator, and nothing needs to flash.
    if (focused) return forget(event.sender, window);
    const before = unseen.get(event.sender) ?? 0;
    unseen.set(event.sender, n);
    badge();
    if (window === undefined) return;
    if (!watched.has(window)) {
      watched.add(window);
      try {
        window.on?.('focus', () => seen(window));
      } catch {
        // without the event the signal stops when nothing waits
      }
    }
    // Something new waits: flash, once for this stretch. Neither call takes the focus or raises a window.
    if (n > before && attention.flash !== false && !flashing.has(window)) {
      flashing.add(window);
      try {
        window.flashFrame?.(true);
      } catch {
        // a window that cannot flash
      }
      try {
        attention.app?.dock?.bounce?.('informational');
      } catch {
        // no dock
      }
    }
  };
  const attentionChannel = `${channel}${ATTENTION_SUFFIX}`;
  if (attention !== undefined) ipcMain.on(attentionChannel, onAttention as (event: IpcMainEventLike, ...args: unknown[]) => void);

  return {
    allow(target, opts = {}) {
      if (closed) throw new Error('reinsMain is closed');
      const isWindow = typeof (target as WindowLike).isVisible === 'function' && (target as WindowLike).webContents !== undefined;
      const window = isWindow ? (target as WindowLike) : undefined;
      const contents = isWindow ? (target as WindowLike).webContents : (target as WebContentsLike);
      const entry: Entry = { embedded: opts.embedded === true, hidden: opts.hidden === true, url: opts.url, window, link: null, waiting: null, watching: null };
      allowed.set(contents, entry);
      const revoke = (): void => {
        if (allowed.get(contents) !== entry) return;
        forget(contents, entry.window ?? ownerWindow(contents));
        allowed.delete(contents);
        entry.waiting = null;
        entry.link?.close();
        entry.link = null;
      };
      contents.once('destroyed', revoke);
      return revoke;
    },
    close() {
      if (closed) return;
      closed = true;
      ipcMain.removeListener(channel, onRequest);
      if (attention !== undefined) ipcMain.removeListener(attentionChannel, onAttention);
      for (const w of [...flashing]) calm(w);
      unseen.clear();
      badge();
      for (const e of allowed.values()) e.link?.close();
      allowed.clear();
    },
  };
}
