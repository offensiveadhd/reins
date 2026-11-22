/**
 * The page half (SPEC 3, "Electron port"): get this window's link to the broker in the
 * main process, for `createDriver({ link })`. Browser code, no dependencies but the link
 * wrapper from the core; `reins-electron.js` in the package's `bundle` folder is this file
 * for a page without a build step.
 */
import { ReinsError, portLink, randomToken } from '@reins/core';
import type { Link, MessagePortLike } from '@reins/core';
import { BRIDGE_NAME, PORT_MESSAGE, REFUSED_MESSAGE } from './bridge.js';
import type { PageMessage, ReinsElectronBridge } from './bridge.js';

export interface ElectronLinkOptions {
  /** How long to wait for the main process, in ms. Default 5000. */
  timeoutMs?: number;
  /** The window to connect, default `window`. */
  window?: Window;
}

/**
 * Ask the main process for a link and resolve with it. Rejects with `E_GONE` in a window
 * that has no Reins preload, `E_DENIED` when the main process refuses (the window is not
 * registered, shows another page than the one it was registered for, has no context
 * isolation, or the page is inside a frame or a `<webview>`), and `E_TIMEOUT` when nothing
 * answers, which is also what a window that is never shown gets.
 *
 * The link lasts as long as this document: after a reload or a navigation the new page
 * calls this again. A link the app built this way counts as verified (SPEC 5), since it
 * never leaves the app's own processes.
 */
export function electronLink(options: ElectronLinkOptions = {}): Promise<Link> {
  const win = options.window ?? window;
  const bridge = (win as unknown as Record<string, ReinsElectronBridge | undefined>)[BRIDGE_NAME];
  if (bridge && typeof bridge.unavailable === 'string') return Promise.reject(new ReinsError('E_DENIED', bridge.unavailable.slice(0, 400)));
  if (!bridge || typeof bridge.connect !== 'function') {
    return Promise.reject(new ReinsError('E_GONE', 'this window has no Reins preload script: set webPreferences.preload to the preload of @reins/electron, with contextIsolation on'));
  }
  const token = randomToken(16);
  return new Promise<Link>((resolve, reject) => {
    const done = (): void => {
      clearTimeout(timer);
      win.removeEventListener('message', onMessage);
    };
    const onMessage = (ev: MessageEvent): void => {
      // Only what this window's own preload posted: a frame, an opener or another window
      // that posts a look-alike has a different `source`.
      if (ev.source !== win) return;
      const d = ev.data as PageMessage | null;
      if (typeof d !== 'object' || d === null || d.token !== token) return;
      if (d.reins === REFUSED_MESSAGE) {
        done();
        reject(new ReinsError('E_DENIED', `the main process refused a Reins link: ${typeof d.reason === 'string' ? d.reason : 'refused'}`));
        return;
      }
      if (d.reins !== PORT_MESSAGE) return;
      const port = ev.ports[0];
      if (!port) return;
      done();
      resolve(portLink(port as unknown as MessagePortLike));
    };
    const timer = setTimeout(() => {
      done();
      reject(new ReinsError('E_TIMEOUT', 'the main process did not answer the request for a Reins link: a window that is not shown gets its link when it is shown'));
    }, options.timeoutMs ?? 5000);
    win.addEventListener('message', onMessage);
    bridge.connect(token);
  });
}

/** The part of a driver `electronAttention` uses. */
export interface AttentionSource {
  on(event: 'attention', fn: (counts: { asking: number; waiting: number }) => void): () => void;
}

/**
 * Pass the driver's attention counts on to the main process, where `reinsMain({ attention })`
 * turns them into a flashing taskbar button or a badge while the window is not in front:
 * `electronAttention(driver)`. Two numbers travel, how many consent prompts are up and how
 * many requests wait, and nothing an agent wrote. Does nothing in a window whose preload
 * has no such function. Returns a function that stops it.
 */
export function electronAttention(driver: AttentionSource, options: { window?: Window } = {}): () => void {
  const win = options.window ?? window;
  const bridge = (win as unknown as Record<string, ReinsElectronBridge | undefined>)[BRIDGE_NAME];
  if (!bridge || typeof bridge.attention !== 'function') return () => {};
  const off = driver.on('attention', (n) => {
    try {
      bridge.attention!(n.asking, n.waiting);
    } catch {
      // the main process is gone: so is the window
    }
  });
  return () => {
    off();
    try {
      bridge.attention!(0, 0);
    } catch {
      // nothing to take back
    }
  };
}
