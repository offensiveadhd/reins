/**
 * The preload half (SPEC 3, "Electron port"), and what the three halves agree on.
 *
 * A preload script runs in the window's isolated world: it can talk to the main process
 * and it shares the DOM with the page, but not its JavaScript objects. That needs
 * `contextIsolation: true`, Electron's default, and this file refuses to work without it.
 * `sandbox: true`, also the default, is not needed for the bridge to work, and is what an
 * app should run its pages under all the same. A `MessagePort` cannot cross `contextBridge`, so the port
 * the main process sends is handed on with `window.postMessage`, which is how Electron's
 * own documentation moves a port into the page.
 *
 * No imports from Node or Electron: the app passes `contextBridge` and `ipcRenderer` in.
 * `preload.cjs`, built from this file, is the ready-made preload script.
 */

/** IPC channel between preload and main, and the name of the bridge object in the page. */
export const CHANNEL = 'reins';
export const BRIDGE_NAME = 'reinsElectron';
/** Added to the channel's name for the page's attention counts (two numbers, page to main). */
export const ATTENTION_SUFFIX = ':attention';
/** The largest count that is passed on: more than this many prompts or waiting requests say nothing more. */
export const ATTENTION_MAX = 99;

/** What a page's request is tagged with: 8 to 64 base64url characters, made by the page. */
export const TOKEN_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

/** `data.reins` of the message that carries the port, or the refusal, into the page. */
export const PORT_MESSAGE = 'port';
export const REFUSED_MESSAGE = 'refused';

/** Main to preload: the answer to one request. With a port it is the link; without, a refusal. */
export interface PortAnswer {
  token: string;
  refused?: string;
}

/** Preload to page, by `window.postMessage`. */
export interface PageMessage {
  reins: typeof PORT_MESSAGE | typeof REFUSED_MESSAGE;
  token: string;
  reason?: string;
}

/** What the preload puts in the page as `window.reinsElectron`. */
export interface ReinsElectronBridge {
  /** Ask the main process for a link. The answer arrives as a `message` event on `window`. */
  connect(token: string): void;
  /**
   * Tell the main process how many consent prompts are up and how many requests wait for
   * the person (`driver.on('attention')`): two small numbers and nothing else. Absent in a
   * preload older than this.
   */
  attention?(asking: number, waiting: number): void;
  /** Present in place of a working bridge, with the reason, when the preload could not make one. */
  unavailable?: string;
}

/** Why the bridge refuses a window without context isolation. */
export const NEEDS_ISOLATION =
  "Reins needs contextIsolation: true in this window's webPreferences (Electron's default). Without it the page and the preload share one world, and Electron offers no bridge between them";

/** The parts of Electron's `ipcRenderer` and `contextBridge` the preload uses. */
export interface PreloadElectronLike {
  ipcRenderer: {
    send(channel: string, ...args: unknown[]): void;
    on(channel: string, listener: (event: { ports?: readonly unknown[] }, ...args: any[]) => void): unknown;
  };
  contextBridge: { exposeInMainWorld(name: string, api: unknown): void };
  /** `process.contextIsolated` of the preload, when the caller knows it. Default: read from `process`. */
  contextIsolated?: boolean;
}

interface PreloadWindow {
  top: unknown;
  location: { origin: string };
  postMessage(message: unknown, targetOrigin: string, transfer?: any[]): void;
  [name: string]: unknown;
}

/**
 * The `targetOrigin` for handing the port to the page: its own origin where `postMessage`
 * can name it, and `*` for a page loaded from a file or with an opaque origin, which
 * no target origin matches. The message goes to this window only, either way.
 */
function targetOrigin(origin: string): string {
  return /^[a-z][a-z0-9+.-]*:\/\/[^/]+$/.test(origin) && !origin.startsWith('file:') ? origin : '*';
}

/**
 * Run in the preload script: `exposeReins(require('electron'))`.
 *
 * Puts `window.reinsElectron.connect(token)` in the page. A call sends the token to the
 * main process; the main process answers with a port (or a refusal) for that token, and
 * the answer is posted to this window, where `electronLink()` is waiting for it. The
 * preload keeps nothing: it is a relay between the page and the main process, and the
 * main process decides.
 *
 * Does nothing in a frame inside the page (a preload runs there only with
 * `nodeIntegrationInSubFrames`): the main process refuses those as well.
 *
 * Throws in a window without context isolation, after leaving the reason where
 * `electronLink()` in the page finds it, so that the page is told what is wrong and not
 * that there is no preload.
 */
export function exposeReins(electron: PreloadElectronLike, win: PreloadWindow = globalThis as unknown as PreloadWindow, channel: string = CHANNEL): void {
  if (win.top !== win) return;
  // In a sandboxed preload `process` is a variable of the script, not a property of the global object.
  const isolated = electron.contextIsolated ?? (typeof process !== 'undefined' ? (process as unknown as { contextIsolated?: boolean }).contextIsolated : undefined);
  if (isolated === false) {
    // One world for preload and page: what is set here is what the page sees.
    try {
      win[BRIDGE_NAME] = Object.freeze({ unavailable: NEEDS_ISOLATION, connect() {} });
    } catch {
      // the page hears "no preload", and the main process hears the error below
    }
    throw new Error(NEEDS_ISOLATION);
  }
  const { ipcRenderer, contextBridge } = electron;
  ipcRenderer.on(channel, (event, answer: PortAnswer | null | undefined) => {
    const port = event.ports?.[0] as { close?(): void } | undefined;
    const token = answer?.token;
    if (typeof token !== 'string' || !TOKEN_PATTERN.test(token)) {
      port?.close?.();
      return;
    }
    if (port === undefined) {
      const msg: PageMessage = { reins: REFUSED_MESSAGE, token, reason: typeof answer?.refused === 'string' ? answer.refused.slice(0, 200) : 'refused' };
      win.postMessage(msg, targetOrigin(win.location.origin));
      return;
    }
    const msg: PageMessage = { reins: PORT_MESSAGE, token };
    win.postMessage(msg, targetOrigin(win.location.origin), [port]);
  });
  const bridge: ReinsElectronBridge = {
    connect(token: string): void {
      if (typeof token === 'string' && TOKEN_PATTERN.test(token)) ipcRenderer.send(channel, { token });
    },
    attention(asking: number, waiting: number): void {
      const count = (n: unknown): number | undefined => (typeof n === 'number' && Number.isInteger(n) && n >= 0 ? Math.min(n, ATTENTION_MAX) : undefined);
      const a = count(asking);
      const w = count(waiting);
      // Numbers or nothing: no text crosses here.
      if (a !== undefined && w !== undefined) ipcRenderer.send(`${channel}${ATTENTION_SUFFIX}`, { asking: a, waiting: w });
    },
  };
  contextBridge.exposeInMainWorld(BRIDGE_NAME, bridge);
}
