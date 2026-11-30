/**
 * The extension's content script (SPEC 15, `@reins/tab`): the driver for a tab the person
 * handed over, and the few lines that join it to the service worker.
 *
 * It runs in the world of the extension's content scripts, not in the page's: the DOM is
 * shared, the JavaScript is not. The page's scripts cannot reach the driver, cannot speak
 * on the port, and never see a surface key. The page code is the one an adopted Electron
 * app runs (`@reins/electron/page`), with the port in place of a debugging connection, so
 * the same lease holds: a document that stops hearing the extension stops its driver.
 *
 * The service worker runs this file in a document only after the person handed the tab
 * over; it does nothing by itself, and nothing in a frame.
 */
import { start } from '@reins/electron/page';
import type { InjectorMessage, PageConfig } from '@reins/electron/page';
import { BY, PORT_NAME } from '../relay.js';

type WorkerMessage = InjectorMessage | { op: 'start'; cfg: PageConfig };

/** One glue per document, however often the worker runs this file in it. */
const GLUE = Symbol.for('reins.tab.glue');
/** A port that is gone at once, this many times in a row, is an extension that is gone. */
const MAX_FAST_FAILURES = 3;
const FAST_MS = 1000;

function run(): void {
  const g = globalThis as unknown as Record<symbol, { alive: boolean } | undefined>;
  // A glue that is still at work stays. One that ended (the tab was taken back) makes way.
  if (g[GLUE]?.alive === true) return;
  const self = { alive: true };
  g[GLUE] = self;

  /** What the page code takes frames with, once it has started. */
  let take: ((m: InjectorMessage) => void) | undefined;
  let started = false;
  let port: chrome.runtime.Port | undefined;
  /** Channels the page opened through the worker and that the worker has not closed. */
  const open = new Set<number>();
  let fastFailures = 0;

  const end = (why: string): void => {
    if (!self.alive) return;
    self.alive = false;
    take?.({ op: 'stop', why });
    try {
      port?.disconnect();
    } catch {
      // gone already
    }
    port = undefined;
  };

  const connect = (): void => {
    if (!self.alive) return;
    let p: chrome.runtime.Port;
    const since = Date.now();
    try {
      // Throws once the extension was removed, switched off or loaded anew: this script is then an orphan.
      p = chrome.runtime.connect({ name: PORT_NAME });
    } catch {
      return end(`${BY} is gone`);
    }
    port = p;
    p.onMessage.addListener((raw) => {
      if (!self.alive || port !== p) return;
      const m = raw as WorkerMessage;
      if (typeof m !== 'object' || m === null) return;
      if (m.op === 'start') {
        fastFailures = 0;
        if (started) return;
        started = true;
        start(m.cfg, {
          post(text) {
            // Kept in step with what the worker holds, so that its channels can be closed here when it is gone.
            if (text.startsWith('{"op":"open"') || text.startsWith('{"op":"close"')) {
              try {
                const sent = JSON.parse(text) as { op: string; ch?: number };
                if (typeof sent.ch === 'number') sent.op === 'open' ? open.add(sent.ch) : open.delete(sent.ch);
              } catch {
                // not one of those
              }
            }
            try {
              port?.postMessage(text);
            } catch {
              // the port is gone: its disconnect is on the way, and the lease covers the rest
            }
          },
          deliver(fn) {
            take = fn;
          },
        });
        return;
      }
      if (m.op === 'stop') return end(typeof m.why === 'string' ? m.why : `${BY} has stopped`);
      if (m.op === 'close' && typeof m.ch === 'number') open.delete(m.ch);
      take?.(m);
    });
    p.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      if (port !== p) return;
      port = undefined;
      if (!self.alive) return;
      // The worker's sockets went with it: the driver hears that each closed, and dials again.
      for (const ch of [...open]) take?.({ op: 'close', ch });
      open.clear();
      // A worker that was put to sleep wakes for a new port and knows the tab from its own
      // notes. One that keeps hanging up is not coming back.
      fastFailures = Date.now() - since < FAST_MS ? fastFailures + 1 : 0;
      if (fastFailures >= MAX_FAST_FAILURES) return end(`${BY} does not answer`);
      connect();
    });
  };
  connect();
}

run();
