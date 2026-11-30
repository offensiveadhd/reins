/**
 * The page side of an adopted app (SPEC 15, `reins-electron`). Built into one file,
 * `reins-adopt.iife.js`, which the debugging connection runs in every new document of the
 * app: the driver, and the few lines that connect it.
 *
 * It runs in a world of its own, not the page's. The DOM is shared, so the driver sees and
 * drives the page as it would from inside; the JavaScript is not, so the page's scripts
 * cannot reach the driver, and cannot call the function that carries its frames. Under a
 * strict Content Security Policy nothing here needs the page's permission: the script is
 * put in by the debugging connection, and so are the frames when the page may not open a
 * socket.
 *
 * The app did not declare any actions, so an agent gets what the driver offers by itself:
 * the UI tree, the cursor, synthetic input, toasts, highlights and the chat, under the
 * `guarded` profile and behind the consent prompt. The person has the panel: scope
 * switches, Disconnect, the activity list and the Chat tab. A permission level decides
 * declared actions only, so by default the panel offers none that loosens: `strict`, `ask`.
 *
 * The driver here lives no longer than the command that put it there. That command says
 * when it stops, and says every few seconds that it is still running. A document that has
 * not heard it for `leaseMs` hands its driver no frame and sends none for it, asks the
 * command once, and stops the driver for good when that goes unanswered. All of that is
 * decided by the clock at the moment a frame arrives or leaves. No timer has to fire for
 * it: the ids of a document's timers belong to the document, not to a world, so a script
 * of the page can clear every one of them.
 */
import { linkPair } from '@reins/core';
import type { AppInfo, Level, Link, Scope, WebSocketLike } from '@reins/core';
import { createDriver } from '@reins/driver';
import { pagePolicy } from './page-policy.js';

export { pagePolicy } from './page-policy.js';
export type { PagePolicyOptions } from './page-policy.js';

export interface PageConfig {
  /** The function the debugging connection put in this world: page to injector, one JSON text per call. Not needed with a `PageWire`. */
  binding?: string;
  /** The name this file gives the function the injector calls: injector to page. Not needed with a `PageWire`. */
  deliver?: string;
  /**
   * What put the driver here, for the lines this file writes about it. Default: the command
   * that adopted this app. A browser extension that carries a tab names itself.
   */
  by?: string;
  app: AppInfo;
  /**
   * `link`: the injector hosts the broker, and this page's frames travel over the debugging
   * connection. `hub`: a hub of its own listens at `hub`.
   */
  mode: 'link' | 'hub';
  hub?: string;
  /** In `hub` mode. `ws`: the page opens the socket. `bridge`: the injector does. `auto`: the page tries first. */
  transport?: 'auto' | 'ws' | 'bridge';
  /** Surface key, when the hub holds one for `app.id`. It stays in this world. */
  key?: string;
  /**
   * In `link` mode. False when other programs can use the debugging connection too (a
   * debugging port): what arrives over it may then come from any of them, so the driver
   * treats its hub as unverified, as it treats one on a socket. Default true (a pipe).
   */
  verified?: boolean;
  /** The levels the person may set in the panel beyond `strict` and `ask`. Default none. */
  levels?: Level[];
  /** The scopes an agent may be granted. Default: those of the `guarded` profile. */
  scopes?: Scope[];
  /** Stop for good when the injector has not been heard for this long. Default 10 s. */
  leaseMs?: number;
}

/** Page to injector. `ping` asks for a sign of life before the page gives up on the injector. */
export type PageMessage =
  | { op: 'hello'; href: string; title: string }
  | { op: 'open'; ch: number; kind: 'link' | 'relay' }
  | { op: 'data'; ch: number; t?: string; b?: string }
  | { op: 'close'; ch: number }
  | { op: 'status'; text: string }
  | { op: 'ping' }
  /** How many consent prompts are up and how many requests wait in this page, and whether its window has the focus. Numbers only. */
  | { op: 'attention'; asking: number; waiting: number; front: boolean };

/**
 * Injector to page. `final` on a close: do not try again, with `why` for the person reading
 * the log. `alive`: the injector is still running. `stop`: end the driver in this document
 * for good, whatever it is connected to and however.
 */
export type InjectorMessage =
  | { op: 'opened'; ch: number }
  | { op: 'data'; ch: number; t?: string; b?: string }
  | { op: 'close'; ch: number; final?: boolean; why?: string }
  | { op: 'alive' }
  | { op: 'stop'; why?: string };

/**
 * How a document reaches what put its driver there, when that is not a pair of functions
 * on the global object: a browser extension's content script has a port to its service
 * worker (`@reins/tab`).
 */
export interface PageWire {
  /** Page to injector: one JSON text per call. */
  post(text: string): void;
  /** Called once, with the function that takes what the injector sends. */
  deliver(take: (m: InjectorMessage) => void): void;
}

interface Handlers {
  opened?(): void;
  data(d: string | Uint8Array): void;
  close(final: boolean, why?: string): void;
}

const STARTED = Symbol.for('reins.adopt.started');
/** The lease: how long a document goes on without hearing the injector, and how long it waits for the answer to its ping. */
export const LEASE_MS = 10_000;
const PING_GRACE_MS = 5_000;
/** Frames kept while the injector is asked whether it is there, at most; past that the document stops. */
const HELD_MAX = 256;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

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

/**
 * Start the driver in this document. Does nothing in a frame inside the page, in a
 * document that is not a page of the app (`about:blank`, DevTools), or a second time.
 */
export function start(cfg: PageConfig, wire?: PageWire): void {
  const g = globalThis as unknown as Record<string | symbol, any>;
  if (g[STARTED]) return;
  g[STARTED] = true;
  const by = typeof cfg.by === 'string' && cfg.by !== '' ? cfg.by : 'the command that adopted this app';
  /** What carries the frames when the page does not open the socket itself. */
  const carrier = wire !== undefined ? by : 'the debugging connection';
  const win = g as unknown as Window;
  let framed = true;
  try {
    framed = win.top !== win;
  } catch {
    // a window that cannot be asked counts as framed
  }
  if (framed) return;
  const href = String(win.location.href);
  if (href === 'about:blank' || href.startsWith('devtools:') || href.startsWith('chrome')) return;
  const post = wire !== undefined ? (text: string): void => wire.post(text) : cfg.binding !== undefined ? (g[cfg.binding] as ((text: string) => void) | undefined) : undefined;
  if (typeof post !== 'function') return;

  const send = (m: PageMessage): void => {
    try {
      post(JSON.stringify(m));
    } catch {
      // the debugging connection is gone: the lease below notices
    }
  };
  const say = (text: string): void => send({ op: 'status', text });

  // ───────── stopping for good ─────────
  /** Set once: nothing in this document connects again. */
  let stopped = false;
  /** What to end when this document stops: the driver that is running, the timers. */
  const enders = new Set<() => void>();
  const stop = (why: string): void => {
    if (stopped) return;
    stopped = true;
    held.length = 0;
    for (const end of [...enders]) {
      try {
        end();
      } catch {
        // keep ending the rest
      }
    }
    enders.clear();
    for (const [ch, h] of [...chans]) {
      chans.delete(ch);
      h.close(true, why);
    }
    say(`stopped: ${why}`);
    // Everything this call made is ended for good. What put the driver here may start
    // another in this document later (a tab handed over again): that is a new start.
    g[STARTED] = false;
  };

  // ───────── the lease ─────────
  // A clock that only runs forward, and stands still while the machine sleeps: a laptop
  // that was closed for an hour has not lost the command.
  const clock = (): number => (typeof performance === 'object' && performance !== null && typeof performance.now === 'function' ? performance.now() : Date.now());
  const leaseMs = typeof cfg.leaseMs === 'number' && cfg.leaseMs >= 1000 ? cfg.leaseMs : LEASE_MS;
  const graceMs = Math.min(PING_GRACE_MS, leaseMs);
  /** When the injector was last heard, and when this document asked it for a sign of life (0: it has not). */
  let heard = clock();
  let asked = 0;
  /** What arrived, or was to leave, while the injector was not heard: kept in order until it is heard again. */
  const held: (() => void)[] = [];

  /**
   * Is the command heard? Looked at whenever something happens: a frame either way, a
   * tick. Silence alone is not the end (after a long task the injector's messages are a
   * moment behind), so the document asks once, and stops when that went unanswered too.
   */
  const leased = (): boolean => {
    if (stopped) return false;
    const now = clock();
    if (now - heard <= leaseMs) return true;
    if (asked === 0) {
      asked = now;
      send({ op: 'ping' });
    } else if (now - asked > graceMs) stop(`${by} is gone`);
    return false;
  };

  /**
   * Do `run` while the command is heard, and never otherwise: a frame for the driver, or
   * one of the driver's. While the command is asked whether it is there, `run` waits its
   * turn; when the document stops, it is dropped.
   */
  const whileLeased = (run: () => void): void => {
    const ok = leased();
    if (stopped) return;
    if (ok && held.length === 0) return run();
    if (held.length >= HELD_MAX) return stop(`${by} does not answer`);
    held.push(run);
  };

  /** The injector was heard: the lease runs anew, and what waited goes on. */
  const renewed = (): void => {
    heard = clock();
    asked = 0;
    while (held.length > 0 && !stopped) held.shift()!();
  };

  // Between frames, two clocks look at the lease, so that a command that is gone is
  // missed within seconds and not at the next frame. Neither is needed for the rule above.
  const period = Math.min(1000, leaseMs / 4);
  const interval = setInterval(leased, period);
  enders.add(() => clearInterval(interval));
  // The second is a timer without an id: a page script that clears every id does not reach it.
  const beat = (): void => {
    if (stopped) return;
    leased();
    try {
      (AbortSignal as unknown as { timeout(ms: number): AbortSignal }).timeout(period).addEventListener('abort', beat, { once: true });
    } catch {
      // an engine without it: the interval and the frames are left
    }
  };
  beat();

  // ───────── channels over the debugging connection ─────────
  let seq = 0;
  const chans = new Map<number, Handlers>();
  const open = (kind: 'link' | 'relay', h: Handlers): number => {
    const ch = ++seq;
    chans.set(ch, h);
    send({ op: 'open', ch, kind });
    return ch;
  };
  /** A frame of the driver, out through the debugging connection: only while the command is heard. */
  const write = (ch: number, d: string | Uint8Array): void =>
    whileLeased(() => {
      if (chans.has(ch)) send(typeof d === 'string' ? { op: 'data', ch, t: d } : { op: 'data', ch, b: toBase64(d) });
    });
  const shut = (ch: number): void => {
    if (chans.delete(ch)) send({ op: 'close', ch });
  };
  const take = (m: InjectorMessage): void => {
    if (stopped) return;
    if (m.op === 'stop') return stop(typeof m.why === 'string' ? m.why : `${by} has stopped`);
    // Whatever else it says, the injector said it: the lease is renewed, and frames that waited go first.
    renewed();
    if (m.op === 'alive') return;
    const h = chans.get(m.ch);
    if (!h) return;
    if (m.op === 'opened') h.opened?.();
    else if (m.op === 'data') h.data(typeof m.t === 'string' ? m.t : fromBase64(m.b ?? ''));
    else if (m.op === 'close') {
      chans.delete(m.ch);
      h.close(m.final === true, m.why);
    }
  };
  if (wire !== undefined) wire.deliver(take);
  else if (cfg.deliver !== undefined) g[cfg.deliver] = take;

  const app: AppInfo = { ...cfg.app };

  /**
   * Tell the command when something asks or waits here: it runs in the person's terminal,
   * and can say so there. Nothing in the app is flashed or raised from in here: the app's
   * window is the app's.
   */
  const watch = (driver: { on(event: 'attention', fn: (n: { asking: number; waiting: number }) => void): unknown }): void => {
    driver.on('attention', (n) => {
      let front = false;
      try {
        front = win.document.hasFocus();
      } catch {
        // a document that cannot be asked counts as not in front
      }
      send({ op: 'attention', asking: n.asking, waiting: n.waiting, front });
    });
  };

  // ───────── the injector hosts the broker: one link per attempt ─────────
  const bridgeLink = (): { link: Link; ended: Promise<{ final: boolean; why?: string }> } => {
    const [mine, far] = linkPair();
    let ch = 0;
    const ended = new Promise<{ final: boolean; why?: string }>((resolve) => {
      ch = open('link', {
        data: (d) => far.send(d),
        close: (final, why) => {
          resolve(why === undefined ? { final } : { final, why });
          far.close();
        },
      });
      far.onclose = () => {
        shut(ch);
        resolve({ final: false });
      };
    });
    far.onmessage = (d) => write(ch, d);
    return { link: mine, ended };
  };

  const runLink = async (): Promise<void> => {
    let delay = 500;
    while (!stopped) {
      const { link, ended } = bridgeLink();
      // The link is the injector's own: built by the program the person started, to the
      // broker inside it, over a debugging pipe nobody else holds. No socket, no port to squat on.
      const driver = createDriver({ app, link, policy: pagePolicy(cfg) });
      watch(driver);
      const end = (): void => driver.disconnect();
      enders.add(end);
      let over: { final: boolean; why?: string };
      try {
        await driver.connect();
        delay = 500;
        say('ready');
        over = await ended;
      } catch (e) {
        link.close();
        over = await ended;
        if (!over.final && !stopped) say(`refused: ${(e as { code?: string })?.code ?? 'E_GONE'}`);
      }
      enders.delete(end);
      driver.disconnect();
      if (stopped) return;
      if (over.final) {
        say(`not adopted: ${over.why ?? 'refused'}`);
        return;
      }
      // A timer the page cleared never fires: this document then connects no more.
      await sleep(delay * (1 + Math.random() * 0.3));
      delay = Math.min(delay * 2, 10_000);
    }
  };

  // ───────── the driver dials: a hub of its own, or a broker it cannot vouch for ─────────
  const runSocket = (): void => {
    const Native = g['WebSocket'] as (new (url: string, protocols?: string | string[]) => WebSocket) | undefined;
    // The injector's broker is reached through the injector alone.
    const transport = cfg.mode === 'link' ? 'bridge' : (cfg.transport ?? 'auto');
    const kind = cfg.mode === 'link' ? 'link' : 'relay';
    let told = '';
    const tell = (how: string): void => {
      if (how !== told) say((told = how));
    };
    /** The injector said this page is not one it adopts: the driver dials no more. */
    let refused: (why: string | undefined) => void = () => {};

    /**
     * What the driver dials. In `hub` mode it opens the page's own socket where the page
     * may (the hub then sees the origin Chromium states), and otherwise asks the injector
     * to open one and carry the frames, which is what a `connect-src` that leaves out the
     * hub needs. In `link` mode behind a debugging port the injector joins it to its own
     * broker. Either way the driver treats it as a socket: it verifies the hub only by
     * key, and dials again after a close.
     */
    class HubSocket implements WebSocketLike {
      readyState = 0;
      binaryType = 'arraybuffer';
      onopen: ((ev: any) => void) | null = null;
      onmessage: ((ev: any) => void) | null = null;
      onclose: ((ev: any) => void) | null = null;
      onerror: ((ev: any) => void) | null = null;
      #native: WebSocket | null = null;
      #ch = 0;

      constructor(url: string, protocols?: string | string[]) {
        // A document that was told to stop dials nothing, whoever asks.
        if (stopped) this.#end();
        else if (transport === 'bridge' || typeof Native !== 'function') this.#relay();
        else this.#direct(url, protocols);
      }

      get bufferedAmount(): number {
        return this.#native?.bufferedAmount ?? 0;
      }

      #direct(url: string, protocols?: string | string[]): void {
        let ws: WebSocket;
        try {
          ws = new Native!(url, protocols);
        } catch {
          this.#fallback();
          return;
        }
        ws.binaryType = 'arraybuffer';
        ws.onopen = (ev) => {
          if (this.readyState !== 0 || stopped) return ws.close();
          this.#native = ws;
          this.readyState = 1;
          // This socket is the page's own: its frames do not pass the injector, so each is
          // handed on only while the injector is heard. A killed command is not.
          ws.onmessage = (e) => whileLeased(() => this.onmessage?.(e));
          ws.onerror = (e) => this.onerror?.(e);
          ws.onclose = (e) => {
            this.readyState = 3;
            this.onclose?.(e);
          };
          tell("connected through the page's own socket");
          this.onopen?.(ev);
        };
        // Before it opens, either event is the end of it. A socket the page's Content Security
        // Policy blocks gets `error` alone in Chromium, with no `close` after it.
        let failed = false;
        const failedOnce = (): void => {
          if (failed || this.readyState !== 0) return;
          failed = true;
          try {
            ws.close();
          } catch {
            // never opened
          }
          this.#fallback();
        };
        ws.onerror = failedOnce;
        ws.onclose = failedOnce;
      }

      #fallback(): void {
        if (transport === 'auto' && !stopped) {
          tell(`the page could not open a socket to the hub; asking ${carrier} to carry the frames`);
          this.#relay();
        } else this.#end();
      }

      #end(): void {
        const was = this.readyState;
        if (was === 3) return;
        this.readyState = 3;
        queueMicrotask(() => {
          if (was === 0) this.onerror?.({});
          this.onclose?.({});
        });
      }

      #relay(): void {
        this.#ch = open(kind, {
          opened: () => {
            if (this.readyState !== 0) return;
            this.readyState = 1;
            tell(kind === 'link' ? 'connected through the debugging connection, which other programs can use too: the hub counts as unverified' : `connected through ${carrier}`);
            this.onopen?.({});
          },
          data: (d) => {
            // A broker in the injector answers at once: the socket is open when its first frame is here.
            if (this.readyState === 0) {
              this.readyState = 1;
              tell(kind === 'link' ? 'connected through the debugging connection, which other programs can use too: the hub counts as unverified' : `connected through ${carrier}`);
              this.onopen?.({});
            }
            this.onmessage?.({ data: typeof d === 'string' ? d : d.buffer });
          },
          close: (final, why) => {
            this.#ch = 0;
            if (final) refused(why);
            this.#end();
          },
        });
      }

      send(data: string | Uint8Array): void {
        if (this.readyState !== 1) return;
        const ws = this.#native;
        if (ws) {
          whileLeased(() => {
            if (ws.readyState === 1) ws.send(data);
          });
        } else if (this.#ch) write(this.#ch, data);
      }

      close(): void {
        if (this.#native) return this.#native.close();
        if (this.#ch) {
          shut(this.#ch);
          this.#ch = 0;
        }
        this.#end();
      }
    }

    // This world's own global: the page's scripts have another, and keep the real one.
    g['WebSocket'] = HubSocket;
    const driver = createDriver({ app, policy: pagePolicy(cfg), ...(cfg.mode === 'hub' && cfg.hub !== undefined && { hub: cfg.hub }), ...(cfg.mode === 'hub' && cfg.key !== undefined && { key: cfg.key }) });
    watch(driver);
    // Ending the driver closes its socket, the page's own included, and it dials no more.
    enders.add(() => driver.disconnect());
    refused = (why) => {
      if (stopped) return;
      say(`not adopted: ${why ?? 'refused'}`);
      driver.disconnect();
    };
    driver.on('status', (s: string) => {
      if (s === 'offline' && !stopped) tell('offline: no hub answered, trying again');
    });
    driver.connect().then(
      () => say('ready'),
      (e) => {
        if (!stopped) say(`refused: ${(e as { code?: string })?.code ?? 'E_GONE'}`);
      },
    );
  };

  const go = (): void => {
    if (stopped) return;
    send({ op: 'hello', href, title: String(win.document.title ?? '') });
    if (cfg.mode === 'link' && cfg.verified !== false) void runLink();
    else runSocket();
  };
  // Run at document start, before there is a body for the driver to expose.
  if (win.document.readyState === 'loading') win.document.addEventListener('DOMContentLoaded', go, { once: true });
  else go();
}
