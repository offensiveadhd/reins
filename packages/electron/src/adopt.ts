/**
 * Adopt an Electron app that was not built for Reins (SPEC 15, `reins-electron`), through
 * its debugging connection (Node only).
 *
 * For every page of the app, now and later, the driver bundle is run in each new document,
 * in a world of its own, and a function is put there that carries the driver's frames out
 * through the debugging connection. On this side a frame goes to a broker hosted in this
 * process (`connect.link`), or to a hub listening elsewhere (`connect.hub`).
 *
 * Whoever holds a debugging connection controls the app completely: it can read every
 * page, run any script, and press any button, the consent prompt's included. The driver's
 * guardrails stand between the agent and the app. They do not stand between this process
 * and the app, and nothing could.
 */
import { WS_SUBPROTOCOL, linkPair, randomToken, urlOrigin } from '@reins/core';
import type { AppInfo, Level, Link, Scope } from '@reins/core';
import { WebSocket } from 'ws';
import { hubEndpoint } from './cdp.js';
import type { Cdp, CdpEvent } from './cdp.js';
import type { InjectorMessage, PageConfig, PageMessage } from './page.js';

export { Cdp, CdpError, MAX_MESSAGE_BYTES, browserWsUrl, closePortBrowser, debugEndpoint, hubEndpoint, isLoopbackHost, pipeTransport, portBrowser, sameBrowser, wsTransport } from './cdp.js';
export type { CdpEvent, CdpTransport, DebugEndpoint, PortBrowser } from './cdp.js';
export { pagePolicy } from './page-policy.js';
export type { PagePolicyOptions } from './page-policy.js';
export type { InjectorMessage, PageConfig, PageMessage } from './page.js';

/**
 * The driver's world is named `reins-` and a random token that is made for each adoption:
 * a script of the app that makes a world of its own cannot name it `reins` and be handed
 * the function that carries frames.
 */
export const WORLD_PREFIX = 'reins-';
/** The function that carries frames out of the driver's world, and the one that carries them in. */
export const BINDING = '__reinsOut';
export const DELIVER = '__reinsIn';
/** How often every live document is told that this process is still running (page.ts, the lease). */
export const ALIVE_MS = 2_000;

/** Frames waiting for a hub socket to open, at most; then the relay gives up. */
const RELAY_BACKLOG = 256;
/** How long `stop()` waits for the documents to hear it. */
const STOP_WAIT_MS = 2_000;

export interface AdoptedPage {
  /** The page's origin as the debugging connection reports it. */
  origin: string;
  url: string;
  title: string;
}

export interface AdoptOptions {
  cdp: Cdp;
  /** The text of `reins-adopt.iife.js`. */
  pageSource: string;
  app: AppInfo;
  connect:
    | {
        /**
         * Give a page's link to a broker: `(link, page) => broker.accept(link, { origin: page.origin })`,
         * with `vouched: true` only when this process holds the debugging connection alone (`exclusive`).
         * Answer false for a page that is not to be adopted (its origin is not admitted);
         * that page is then left alone until it loads another document.
         */
        link(link: Link, page: AdoptedPage): boolean | Promise<boolean>;
      }
    | {
        /**
         * A hub that is already running: its ws URL on a loopback address, how pages reach
         * it, and the surface key if it holds one for the app id.
         */
        hub: string;
        transport?: 'auto' | 'ws' | 'bridge';
        key?: string;
      };
  /**
   * The permission levels the person may set in an adopted page's panel beyond `strict`
   * and `ask`: `auto`, `bypass`. Default none: a level decides declared actions, and an
   * adopted app declares none. A hub offers a level only when its own policy lists it too.
   */
  levels?: Level[];
  /** The scopes an agent may be granted on an adopted page. Default: those of the `guarded` profile. */
  scopes?: Scope[];
  /**
   * Does this process hold the debugging connection alone? True for a debugging pipe, the
   * default. False for a debugging port, which every program on the machine can use: what
   * a page hears over it, and what is typed and pressed in the page, may then come from
   * any of them. The pages therefore treat their hub as unverified, no surface key is
   * handed to them (it could be read back through the port), and whoever hosts the broker
   * must not vouch for them.
   */
  exclusive?: boolean;
  /**
   * Adopt this page? Asked for a target when it appears and again for every document it
   * loads, with that document's own URL. Default: every target of type `page` that is not
   * a DevTools window.
   */
  match?(target: { type: string; url: string; title: string }): boolean;
  /** One line per thing worth telling the person who started this. Page URLs are not among them: an origin is. */
  log?(line: string): void;
  /**
   * Told how many consent prompts are up and how many requests wait in a page, and whether
   * its window has the focus, whenever that changes; with zeros when the page goes away.
   * Counts only: nothing an agent wrote.
   */
  attention?(page: AdoptedPage, counts: { asking: number; waiting: number; front: boolean }): void;
  /** The lease given to each document (page.ts). Default 10 s. For tests. */
  leaseMs?: number;
}

export interface Adoption {
  /** Pages whose driver is running now. */
  pages(): AdoptedPage[];
  /**
   * Stop for good: every document's driver is told to disconnect and not to connect
   * again, whatever carries its frames, and the script is taken out of documents to come.
   * Resolves when the documents have heard it, or after 2 s. Use this, not `close`, when
   * the app goes on running.
   */
  stop(): Promise<void>;
  /** Close every link at once, without waiting. A document that never hears of it stops when its lease runs out. */
  close(): void;
}

interface Channel {
  session: string;
  context: number;
  ch: number;
  /** The end kept here of a page's link to a broker. */
  link?: Link;
  /** The socket to a hub, for a page that may not open one. */
  ws?: WebSocket;
  backlog?: (string | Uint8Array)[];
}

interface Session {
  id: string;
  targetId: string;
  type: string;
  url: string;
  title: string;
  /** What `Page.addScriptToEvaluateOnNewDocument` answered, to take the script out again. */
  script?: string;
  /** Contexts of the driver's world, by id, with the origin Chromium gave each. */
  contexts: Map<number, string>;
  /** The document a driver is running in: its context and what it said about itself. */
  live: Map<number, AdoptedPage>;
}

function defaultMatch(t: { type: string; url: string }): boolean {
  return t.type === 'page' && !t.url.startsWith('devtools://') && !t.url.startsWith('chrome');
}

/** The script a new document runs: the bundle, then the call that starts it with this configuration. */
export function pageScript(pageSource: string, config: PageConfig): string {
  return `${pageSource}\n;ReinsAdopt.start(${JSON.stringify(config)});`;
}

/**
 * Adopt the pages of the app behind `cdp`. Resolves once the pages that exist now have
 * been prepared; pages that appear later are prepared as they appear.
 */
export async function adopt(options: AdoptOptions): Promise<Adoption> {
  const { cdp } = options;
  // A hub is on loopback, or it is not dialled: the relay below would carry a page's frames there.
  const connect = 'hub' in options.connect ? { ...options.connect, hub: hubEndpoint(options.connect.hub) } : options.connect;
  const exclusive = options.exclusive !== false;
  // A key in a page behind a debugging port is a key every local program can read.
  if (!exclusive && 'hub' in connect && connect.key !== undefined) throw new Error('a surface key is not given to pages behind a debugging port: any program on this machine could read it through that port');
  const log = options.log ?? (() => {});
  const match = options.match ?? defaultMatch;
  const world = `${WORLD_PREFIX}${randomToken(12)}`;
  const sessions = new Map<string, Session>();
  const channels = new Map<string, Channel>();
  const preparing = new Set<string>();
  /** Pages being prepared because the browser attached them, so that `adopt` can wait for the ones there at the start. */
  const attaching = new Set<Promise<void>>();
  let closed = false;

  const config: PageConfig = {
    binding: BINDING,
    deliver: DELIVER,
    app: options.app,
    levels: [...(options.levels ?? [])],
    ...(options.scopes !== undefined && { scopes: [...options.scopes] }),
    ...(options.leaseMs !== undefined && { leaseMs: options.leaseMs }),
    ...('link' in connect
      ? { mode: 'link' as const, ...(!exclusive && { verified: false }) }
      : { mode: 'hub' as const, hub: connect.hub, transport: connect.transport ?? 'auto', ...(connect.key !== undefined && { key: connect.key }) }),
  };
  const source = pageScript(options.pageSource, config);
  const key = (session: string, context: number, ch: number): string => `${session}\n${context}\n${ch}`;

  /** Call into the driver's world of one document. */
  const tell = (session: string, context: number, m: InjectorMessage): Promise<unknown> =>
    cdp.send('Runtime.evaluate', { expression: `globalThis.${DELIVER}?.(${JSON.stringify(m)})`, contextId: context, returnByValue: true }, session);

  /** The same for a channel. A document that is gone ends its channels. */
  const deliver = (c: Channel, m: InjectorMessage): void => {
    if (closed || cdp.closed) return;
    tell(c.session, c.context, m).catch(() => drop(c));
  };

  /** End a channel on this side, without telling the page. */
  const drop = (c: Channel): void => {
    if (channels.get(key(c.session, c.context, c.ch)) !== c) return;
    channels.delete(key(c.session, c.context, c.ch));
    c.link?.close();
    try {
      c.ws?.close();
    } catch {
      // already closed
    }
  };

  const dropWhere = (pred: (c: Channel) => boolean): void => {
    for (const c of [...channels.values()]) if (pred(c)) drop(c);
  };

  const toBytes = (b64: string): Uint8Array => new Uint8Array(Buffer.from(b64, 'base64'));
  const frame = (ch: number, d: string | Uint8Array): InjectorMessage => (typeof d === 'string' ? { op: 'data', ch, t: d } : { op: 'data', ch, b: Buffer.from(d).toString('base64') });

  // ───────── a page's link to the broker in this process ─────────
  const openLink = (c: Channel, page: AdoptedPage): void => {
    if (!('link' in connect)) return deliver(c, { op: 'close', ch: c.ch, final: true, why: 'this page is connected to a hub, not to a broker here' });
    const [near, far] = linkPair();
    c.link = near;
    near.onmessage = (d) => deliver(c, frame(c.ch, d));
    near.onclose = () => {
      if (channels.get(key(c.session, c.context, c.ch)) !== c) return;
      channels.delete(key(c.session, c.context, c.ch));
      // The broker ended this link (a missed heartbeat, a limit). The document is still
      // there and still adopted: it opens another channel, and gets another link.
      deliver(c, { op: 'close', ch: c.ch });
    };
    Promise.resolve()
      .then(() => connect.link(far, page))
      .then(
        (taken) => {
          if (taken) return;
          log(`not adopted: a page of origin ${page.origin} (that origin is not admitted)`);
          channels.delete(key(c.session, c.context, c.ch));
          far.close();
          deliver(c, { op: 'close', ch: c.ch, final: true, why: `origin ${page.origin} is not admitted` });
        },
        () => near.close(),
      );
  };

  // ───────── a page that may not open a socket: this process opens it ─────────
  const openRelay = (c: Channel, page: AdoptedPage): void => {
    if (!('hub' in connect)) return deliver(c, { op: 'close', ch: c.ch, final: true, why: 'no hub to relay to' });
    // The hub admits surfaces by origin. A browser states it; here this process does, and
    // states the origin the debugging connection reports for the page.
    const ws = new WebSocket(connect.hub, WS_SUBPROTOCOL, { headers: { Origin: page.origin }, perMessageDeflate: false, handshakeTimeout: 5000 });
    c.ws = ws;
    c.backlog = [];
    const live = (): boolean => channels.get(key(c.session, c.context, c.ch)) === c;
    ws.on('open', () => {
      if (!live()) return ws.close();
      for (const d of c.backlog ?? []) ws.send(d);
      delete c.backlog;
      deliver(c, { op: 'opened', ch: c.ch });
    });
    ws.on('message', (data, isBinary) => {
      const bytes = data as Buffer;
      if (live()) deliver(c, frame(c.ch, isBinary ? new Uint8Array(bytes) : bytes.toString('utf8')));
    });
    const end = (): void => {
      if (!live()) return;
      channels.delete(key(c.session, c.context, c.ch));
      deliver(c, { op: 'close', ch: c.ch });
    };
    ws.on('close', end);
    ws.on('error', (e) => {
      if (live()) log(`no hub answered at ${connect.hub} for a page of origin ${page.origin}: ${e.message.slice(0, 120)}`);
      end();
    });
  };

  const fromPage = (s: Session, context: number, payload: string): void => {
    // Only the worlds this adoption made speak here: a call from any other context is not the driver's.
    const stated = s.contexts.get(context);
    if (stated === undefined) return;
    let m: PageMessage;
    try {
      m = JSON.parse(payload) as PageMessage;
    } catch {
      return;
    }
    if (typeof m !== 'object' || m === null) return;
    if (m.op === 'ping') {
      tell(s.id, context, { op: 'alive' }).catch(() => {});
      return;
    }
    if (m.op === 'hello') {
      const href = typeof m.href === 'string' ? m.href : s.url;
      const title = typeof m.title === 'string' ? m.title : '';
      const origin = stated !== '' ? stated : (urlOrigin(href) ?? 'null');
      // The target matched when it appeared. This is the document it shows now: a tab that
      // went somewhere else is not adopted there.
      if (!match({ type: s.type, url: href, title })) {
        log(`not adopted: a page of origin ${origin} (it does not match what this command adopts)`);
        tell(s.id, context, { op: 'stop', why: 'this page is not one the command adopts' }).catch(() => {});
        return;
      }
      s.live.set(context, { origin, url: href, title });
      log(`page: origin ${origin}`);
      return;
    }
    const page = s.live.get(context);
    if (page === undefined) return;
    if (m.op === 'attention') {
      const count = (n: unknown): number => (typeof n === 'number' && Number.isInteger(n) && n >= 0 ? Math.min(n, 99) : 0);
      options.attention?.(page, { asking: count(m.asking), waiting: count(m.waiting), front: m.front === true });
      return;
    }
    if (m.op === 'status') {
      if (typeof m.text === 'string') log(`page ${page.origin}: ${m.text.slice(0, 200)}`);
      return;
    }
    if (typeof m.ch !== 'number' || !Number.isSafeInteger(m.ch)) return;
    const k = key(s.id, context, m.ch);
    if (m.op === 'open') {
      if (channels.has(k)) return;
      const c: Channel = { session: s.id, context, ch: m.ch };
      channels.set(k, c);
      if (m.kind === 'link') openLink(c, page);
      else openRelay(c, page);
      return;
    }
    const c = channels.get(k);
    if (!c) return;
    if (m.op === 'close') return drop(c);
    if (m.op !== 'data') return;
    const d = typeof m.t === 'string' ? m.t : typeof m.b === 'string' ? toBytes(m.b) : undefined;
    if (d === undefined) return;
    if (c.link) c.link.send(d);
    else if (c.ws) {
      if (c.backlog) {
        if (c.backlog.length >= RELAY_BACKLOG) return drop(c);
        c.backlog.push(d);
      } else c.ws.send(d);
    }
  };

  /** Prepare one page target: the function, the script for every new document, and the document it shows now. */
  const prepare = async (sessionId: string, info: { targetId: string; type: string; url: string; title: string }): Promise<void> => {
    if (closed || sessions.has(sessionId) || !match(info)) return;
    // One session per page: a second one would hear every call of the page a second time.
    if ([...sessions.values()].some((x) => x.targetId === info.targetId)) {
      cdp.send('Target.detachFromTarget', { sessionId }).catch(() => {});
      return;
    }
    const s: Session = { id: sessionId, targetId: info.targetId, type: info.type, url: info.url, title: info.title, contexts: new Map(), live: new Map() };
    sessions.set(sessionId, s);
    try {
      await cdp.send('Runtime.enable', {}, sessionId);
      // In the driver's world only: the page's own scripts never see this function.
      await cdp.send('Runtime.addBinding', { name: BINDING, executionContextName: world }, sessionId);
      await cdp.send('Page.enable', {}, sessionId);
      const added = await cdp.send<{ identifier?: string }>('Page.addScriptToEvaluateOnNewDocument', { source, worldName: world }, sessionId);
      if (typeof added.identifier === 'string') s.script = added.identifier;
      // The document that is already there: make the world in its top frame and run the script once.
      const tree = await cdp.send<{ frameTree: { frame: { id: string } } }>('Page.getFrameTree', {}, sessionId);
      const made = await cdp.send<{ executionContextId: number }>('Page.createIsolatedWorld', { frameId: tree.frameTree.frame.id, worldName: world }, sessionId);
      // The browser announces that world as it does every other; should the answer come first, it is known from here.
      if (typeof made.executionContextId === 'number' && !s.contexts.has(made.executionContextId)) s.contexts.set(made.executionContextId, '');
      await cdp.send('Runtime.evaluate', { expression: source, contextId: made.executionContextId }, sessionId);
    } catch (e) {
      if (!cdp.closed) log(`could not prepare a page (${urlOrigin(info.url) ?? 'no origin'}): ${(e as Error).message}`);
    }
  };

  const onEvent = (e: CdpEvent): void => {
    const p = e.params;
    switch (e.method) {
      case 'Target.attachedToTarget': {
        const info = p['targetInfo'];
        if (typeof p['sessionId'] !== 'string' || !info) return;
        preparing.delete(info.targetId);
        const done = prepare(p['sessionId'], { targetId: String(info.targetId), type: String(info.type), url: String(info.url ?? ''), title: String(info.title ?? '') });
        attaching.add(done);
        void done.finally(() => attaching.delete(done));
        return;
      }
      case 'Target.detachedFromTarget': {
        const id = p['sessionId'];
        if (typeof id !== 'string') return;
        for (const was of sessions.get(id)?.live.values() ?? []) options.attention?.(was, { asking: 0, waiting: 0, front: false });
        sessions.delete(id);
        dropWhere((c) => c.session === id);
        return;
      }
      case 'Target.targetInfoChanged': {
        const info = p['targetInfo'];
        for (const s of sessions.values()) {
          if (s.targetId === info?.targetId) {
            s.url = String(info.url ?? s.url);
            s.title = String(info.title ?? s.title);
          }
        }
        return;
      }
    }
    const s = e.sessionId !== undefined ? sessions.get(e.sessionId) : undefined;
    if (!s) return;
    switch (e.method) {
      case 'Runtime.executionContextCreated': {
        const c = p['context'];
        if (c && c.name === world && typeof c.id === 'number') s.contexts.set(c.id, typeof c.origin === 'string' ? c.origin : '');
        return;
      }
      case 'Runtime.executionContextDestroyed': {
        const id = p['executionContextId'];
        s.contexts.delete(id);
        const was = s.live.get(id);
        if (was !== undefined) options.attention?.(was, { asking: 0, waiting: 0, front: false });
        s.live.delete(id);
        dropWhere((c) => c.session === s.id && c.context === id);
        return;
      }
      case 'Runtime.executionContextsCleared':
        s.contexts.clear();
        for (const was of s.live.values()) options.attention?.(was, { asking: 0, waiting: 0, front: false });
        s.live.clear();
        dropWhere((c) => c.session === s.id);
        return;
      case 'Runtime.bindingCalled':
        if (p['name'] === BINDING && typeof p['payload'] === 'string' && typeof p['executionContextId'] === 'number') fromPage(s, p['executionContextId'], p['payload']);
        return;
    }
  };

  const off = cdp.on(onEvent);
  // Each live document hears every few seconds that this process runs. One that hears
  // nothing for its lease stops for good (page.ts): a killed command leaves no driver behind.
  const alive = setInterval(() => {
    if (closed || cdp.closed) return;
    for (const s of sessions.values()) for (const context of s.live.keys()) tell(s.id, context, { op: 'alive' }).catch(() => {});
    // Well within the lease, whatever it was set to.
  }, Math.min(ALIVE_MS, (options.leaseMs ?? ALIVE_MS * 4) / 4));
  alive.unref();
  cdp.onClose(() => {
    closed = true;
    clearInterval(alive);
    dropWhere(() => true);
  });

  const close = (): void => {
    if (closed) return;
    for (const c of [...channels.values()]) {
      deliver(c, { op: 'close', ch: c.ch, final: true, why: 'the injector stopped' });
      drop(c);
    }
    closed = true;
    clearInterval(alive);
    off();
  };

  // Pages that open later are attached as they appear; the ones that exist are attached here.
  await cdp.send('Target.setDiscoverTargets', { discover: true });
  await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
  const { targetInfos } = await cdp.send<{ targetInfos: { targetId: string; type: string; url: string; title: string; attached?: boolean }[] }>('Target.getTargets');
  const attachedIds = new Set([...sessions.values()].map((s) => s.targetId));
  await Promise.all(
    targetInfos
      .filter((t) => match(t) && !attachedIds.has(t.targetId) && !preparing.has(t.targetId))
      .map(async (t) => {
        preparing.add(t.targetId);
        try {
          const { sessionId } = await cdp.send<{ sessionId: string }>('Target.attachToTarget', { targetId: t.targetId, flatten: true });
          await prepare(sessionId, t);
        } catch {
          // the page closed meanwhile
        } finally {
          preparing.delete(t.targetId);
        }
      }),
  );
  await Promise.all([...attaching]);

  return {
    pages: () => [...sessions.values()].flatMap((s) => [...s.live.values()]),
    async stop() {
      if (closed || cdp.closed) return close();
      // Every world this adoption made, live or not: a driver that has its own socket to a
      // hub has no channel here, and still has to end.
      const why = 'the command that adopted this app has stopped';
      const told: Promise<unknown>[] = [];
      for (const s of sessions.values()) {
        for (const context of s.contexts.keys()) told.push(tell(s.id, context, { op: 'stop', why }).catch(() => {}));
        // Documents to come are left alone, should the debugging connection stay up.
        if (s.script !== undefined) told.push(cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: s.script }, s.id).catch(() => {}));
        told.push(cdp.send('Runtime.removeBinding', { name: BINDING }, s.id).catch(() => {}));
      }
      await Promise.race([Promise.all(told), new Promise((r) => setTimeout(r, STOP_WAIT_MS).unref())]);
      close();
    },
    close,
  };
}
