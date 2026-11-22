/**
 * A small client for the Chrome DevTools Protocol (Node only): enough to attach to the
 * pages of an Electron app, run a script in them and exchange messages with it. Two
 * transports: the debugging pipe (`--remote-debugging-pipe`, messages ended by a zero
 * byte) and the WebSocket of a debugging port. No dependency beyond `ws`.
 */
import { get as httpGet } from 'node:http';
import type { Readable, Writable } from 'node:stream';
import { WebSocket } from 'ws';

/** One JSON text per message, either way. */
export interface CdpTransport {
  send(text: string): void;
  close(): void;
  onmessage: ((text: string) => void) | null;
  onclose: (() => void) | null;
}

export interface CdpEvent {
  method: string;
  params: Record<string, any>;
  /** Present for an event of a page session (flattened sessions). */
  sessionId?: string;
}

/** A failed command: the protocol's own message, without the id. */
export class CdpError extends Error {
  constructor(
    readonly method: string,
    message: string,
  ) {
    super(`${method}: ${message}`);
  }
}

interface Pending {
  method: string;
  resolve(value: any): void;
  reject(e: Error): void;
}

export class Cdp {
  readonly #t: CdpTransport;
  #id = 0;
  readonly #pending = new Map<number, Pending>();
  readonly #listeners = new Set<(e: CdpEvent) => void>();
  readonly #closers = new Set<() => void>();
  #closed = false;

  constructor(transport: CdpTransport) {
    this.#t = transport;
    transport.onmessage = (text) => this.#receive(text);
    transport.onclose = () => this.#end();
  }

  get closed(): boolean {
    return this.#closed;
  }

  /** Send a command, to the browser or to the session `sessionId`. Rejects with `CdpError`. */
  send<R = any>(method: string, params: object = {}, sessionId?: string): Promise<R> {
    if (this.#closed) return Promise.reject(new CdpError(method, 'the debugging connection is closed'));
    const id = ++this.#id;
    return new Promise<R>((resolve, reject) => {
      this.#pending.set(id, { method, resolve, reject });
      try {
        this.#t.send(JSON.stringify(sessionId === undefined ? { id, method, params } : { id, method, params, sessionId }));
      } catch {
        this.#pending.delete(id);
        reject(new CdpError(method, 'the debugging connection is closed'));
      }
    });
  }

  /** Hear every event. Returns a function that stops it. */
  on(listener: (e: CdpEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Told once when the connection ends, whoever ended it. */
  onClose(listener: () => void): void {
    if (this.#closed) queueMicrotask(listener);
    else this.#closers.add(listener);
  }

  close(): void {
    if (this.#closed) return;
    try {
      this.#t.close();
    } catch {
      // already gone
    }
    this.#end();
  }

  #receive(text: string): void {
    let m: any;
    try {
      m = JSON.parse(text);
    } catch {
      return;
    }
    if (typeof m !== 'object' || m === null) return;
    if (typeof m.id === 'number') {
      const p = this.#pending.get(m.id);
      if (!p) return;
      this.#pending.delete(m.id);
      if (m.error) p.reject(new CdpError(p.method, typeof m.error.message === 'string' ? m.error.message : 'failed'));
      else p.resolve(m.result ?? {});
      return;
    }
    if (typeof m.method !== 'string') return;
    const e: CdpEvent = { method: m.method, params: typeof m.params === 'object' && m.params !== null ? m.params : {} };
    if (typeof m.sessionId === 'string') e.sessionId = m.sessionId;
    for (const fn of [...this.#listeners]) {
      try {
        fn(e);
      } catch {
        // a listener must not stop the others
      }
    }
  }

  #end(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const p of this.#pending.values()) p.reject(new CdpError(p.method, 'the debugging connection is closed'));
    this.#pending.clear();
    for (const fn of this.#closers) {
      try {
        fn();
      } catch {
        // ignore
      }
    }
    this.#closers.clear();
  }
}

/**
 * The longest message either transport takes from the app, in bytes. The DevTools protocol
 * sends whole documents and screenshots in one message, so the bound is generous; it is
 * there so that an app cannot make this process hold, or try to join, more than this.
 */
export const MAX_MESSAGE_BYTES = 256 * 1024 * 1024;

// ───────────────────────────── the debugging pipe ─────────────────────────────

/**
 * The transport of `--remote-debugging-pipe`: the browser reads commands from its file
 * descriptor 3 and writes answers and events to 4, each message followed by a zero byte.
 * `toBrowser` and `fromBrowser` are the parent's ends of those two pipes. A message longer
 * than `maxBytes` closes the transport: what the app sends is bounded, and nothing it sends
 * throws out of here.
 */
export function pipeTransport(toBrowser: Writable, fromBrowser: Readable, maxBytes: number = MAX_MESSAGE_BYTES): CdpTransport {
  let closed = false;
  let pending: Buffer[] = [];
  let held = 0;
  const t: CdpTransport = {
    onmessage: null,
    onclose: null,
    send(text) {
      if (closed) throw new Error('closed');
      toBrowser.write(`${text}\0`);
    },
    close() {
      if (closed) return;
      closed = true;
      toBrowser.end();
      fromBrowser.destroy();
    },
  };
  const end = (): void => {
    if (!closed) {
      closed = true;
      toBrowser.destroy();
    }
    const fn = t.onclose;
    t.onclose = null;
    fn?.();
  };
  /** Too much without an end, or bytes that do not make a text: the connection is over. */
  const giveUp = (): void => {
    pending = [];
    held = 0;
    try {
      fromBrowser.destroy();
    } catch {
      // already gone
    }
    end();
  };
  fromBrowser.on('data', (chunk: Buffer) => {
    if (closed) return;
    let start = 0;
    for (;;) {
      const zero = chunk.indexOf(0, start);
      if (zero === -1) break;
      if (held + (zero - start) > maxBytes) return giveUp();
      pending.push(chunk.subarray(start, zero));
      let text: string;
      try {
        text = Buffer.concat(pending).toString('utf8');
      } catch {
        return giveUp();
      }
      pending = [];
      held = 0;
      start = zero + 1;
      try {
        t.onmessage?.(text);
      } catch {
        // a listener's failure is not the pipe's
      }
      if (closed) return;
    }
    if (start < chunk.length) {
      held += chunk.length - start;
      if (held > maxBytes) return giveUp();
      pending.push(chunk.subarray(start));
    }
  });
  fromBrowser.on('close', end);
  fromBrowser.on('error', end);
  toBrowser.on('error', end);
  return t;
}

// ───────────────────────────── a debugging port ─────────────────────────────

const LOOPBACK_NAMES = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/** Is `host` a loopback name or address: `localhost`, `127.0.0.0/8`, `::1`. */
export function isLoopbackHost(host: string): boolean {
  const h = host.toLowerCase();
  return LOOPBACK_NAMES.has(h) || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

export interface DebugEndpoint {
  host: string;
  port: number;
  /** The browser's WebSocket URL, when the target already named it. */
  ws?: string;
}

/**
 * Read where a debugging port is: `9222`, `127.0.0.1:9222`, `http://localhost:9222` or the
 * browser's own `ws://127.0.0.1:9222/devtools/browser/<id>`. A debugging port gives whoever
 * reaches it full control of the app, so anything but a loopback address is refused here,
 * before a connection is made (SPEC 15).
 */
export function debugEndpoint(target: string): DebugEndpoint {
  const t = target.trim();
  if (/^\d{1,5}$/.test(t)) {
    const port = Number(t);
    if (port < 1 || port > 65_535) throw new Error(`invalid debugging port ${t}`);
    return { host: '127.0.0.1', port };
  }
  let u: URL;
  try {
    u = new URL(/^[a-z]+:\/\//i.test(t) ? t : `http://${t}`);
  } catch {
    throw new Error(`cannot read ${JSON.stringify(t.slice(0, 80))} as a debugging port: give a port, host:port, or the ws:// URL the app printed`);
  }
  if (!['http:', 'ws:'].includes(u.protocol)) throw new Error(`a debugging port speaks http and ws, not ${u.protocol.slice(0, -1)}`);
  const port = Number(u.port);
  if (!Number.isInteger(port) || port < 1) throw new Error(`no port in ${JSON.stringify(t.slice(0, 80))}`);
  if (!isLoopbackHost(u.hostname)) {
    throw new Error(`refusing the debugging port at ${u.hostname}: only a loopback address (127.0.0.1, localhost, ::1) is used, because whoever reaches that port controls the app`);
  }
  const end: DebugEndpoint = { host: u.hostname, port };
  if (u.protocol === 'ws:' && u.pathname.startsWith('/devtools/browser/')) end.ws = u.href;
  return end;
}

/**
 * Read the URL of a hub the adopted pages are to join. The command dials it itself when a
 * page may not (with the page's origin as `Origin`), and gives it to the page to dial, so
 * it is held to the same rule as a debugging port: `ws:` on a loopback address. A hub is a
 * loopback service by definition (SPEC 3); anything else is a mistake or worse.
 */
export function hubEndpoint(target: string): string {
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    throw new Error('the hub is named by its ws:// URL, as in ws://127.0.0.1:7346');
  }
  if (u.protocol !== 'ws:') throw new Error('the hub is named by its ws:// URL, as in ws://127.0.0.1:7346');
  if (u.username !== '' || u.password !== '') throw new Error('a hub URL carries no credentials');
  if (!isLoopbackHost(u.hostname)) throw new Error(`refusing the hub at ${u.hostname}: a hub listens on a loopback address (127.0.0.1, localhost, ::1) and nowhere else`);
  // As it was written: the page is given the same text to dial.
  return target.trim();
}

/** What a debugging port says about the browser behind it (`/json/version`). */
export interface PortBrowser {
  /** The browser's own id, the last part of its WebSocket URL. Another browser, or the same app started again, has another. */
  id: string;
  /** Its WebSocket URL, on the address the port was reached at. */
  ws: string;
  /** `Browser` and `User-Agent` as the port states them: the same for every instance of one app. */
  product: string;
  userAgent: string;
}

/** `/json/version` of a debugging port, read as the browser behind it. Rejects with a short reason. */
function readPort(end: DebugEndpoint, timeoutMs: number): Promise<PortBrowser> {
  return new Promise((resolve, reject) => {
    const req = httpGet({ host: end.host === '[::1]' ? '::1' : end.host, port: end.port, path: '/json/version', timeout: timeoutMs }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (d: string) => {
        if (body.length < 65_536) body += d;
      });
      res.on('end', () => {
        try {
          const v = JSON.parse(body) as Record<string, unknown>;
          const u = new URL(String(v['webSocketDebuggerUrl']));
          if (u.protocol !== 'ws:' || !u.pathname.startsWith('/devtools/browser/')) throw new Error('no browser URL');
          // The port names itself by the address it bound; keep the one we reached it on.
          u.hostname = end.host;
          u.port = String(end.port);
          resolve({ id: u.pathname.slice('/devtools/browser/'.length), ws: u.href, product: String(v['Browser'] ?? '').slice(0, 200), userAgent: String(v['User-Agent'] ?? '').slice(0, 400) });
        } catch {
          reject(new Error('it did not answer as a DevTools endpoint'));
        }
      });
      res.on('error', () => reject(new Error('the answer broke off')));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (e) => reject(e));
  });
}

/** Ask a debugging port for its browser WebSocket URL (`/json/version`). */
export function browserWsUrl(end: DebugEndpoint, timeoutMs = 5000): Promise<string> {
  if (end.ws !== undefined) return Promise.resolve(end.ws);
  return readPort(end, timeoutMs).then(
    (b) => b.ws,
    (e: Error) => Promise.reject(new Error(`no debugging port answered at ${end.host}:${end.port} (${e.message}); was the app started with --remote-debugging-port=${end.port}?`)),
  );
}

/** Which browser is behind a debugging port now: undefined when none answers there as one. */
export function portBrowser(end: DebugEndpoint, timeoutMs = 1500): Promise<PortBrowser | undefined> {
  return readPort(end, timeoutMs).catch(() => undefined);
}

/**
 * Is `b` the browser a command knows as its app? The very one (the same id), or another
 * instance of the same app (the same product and user agent): an app that started itself
 * again comes back as that. With nothing known yet, the command had only just started the
 * app on a port it found free, so whatever answers there is taken to be it.
 */
export function sameBrowser(known: Pick<PortBrowser, 'id' | 'product' | 'userAgent'> | undefined, b: Pick<PortBrowser, 'id' | 'product' | 'userAgent'>): boolean {
  if (known === undefined) return true;
  if (b.id !== '' && b.id === known.id) return true;
  return known.userAgent !== '' && b.userAgent === known.userAgent && b.product === known.product;
}

const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * End the browser behind a debugging port, through the port: `Browser.close`. A process id
 * is never used: an id says nothing once its process is gone, and the port is what was
 * left open. Only a browser `same` accepts is asked. Resolves with what was found:
 * `none`, nothing answers there; `other`, a browser `same` does not accept, left alone;
 * `closed`, it was asked and no longer answers; `still`, it was asked and still answers
 * after `waitMs`.
 */
export async function closePortBrowser(end: DebugEndpoint, same: (b: PortBrowser) => boolean, waitMs = 5000): Promise<'none' | 'other' | 'closed' | 'still'> {
  const b = await portBrowser(end);
  if (b === undefined) return 'none';
  if (!same(b)) return 'other';
  try {
    const cdp = new Cdp(await wsTransport(b.ws, 2000));
    await Promise.race([cdp.send('Browser.close').catch(() => undefined), pause(2000)]);
    cdp.close();
  } catch {
    // it went away between the question and the request: the check below says so
  }
  for (const until = Date.now() + waitMs; ; ) {
    const now = await portBrowser(end, 500);
    if (now === undefined || now.id !== b.id) return 'closed';
    if (Date.now() >= until) return 'still';
    await pause(200);
  }
}

/** Open the WebSocket of a debugging port. No `Origin` header is sent, which is what Chromium expects of a local tool. */
export function wsTransport(url: string, timeoutMs = 5000): Promise<CdpTransport> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { perMessageDeflate: false, handshakeTimeout: timeoutMs, maxPayload: MAX_MESSAGE_BYTES });
    const t: CdpTransport = {
      onmessage: null,
      onclose: null,
      send: (text) => ws.send(text),
      close: () => ws.close(),
    };
    ws.once('open', () => resolve(t));
    ws.once('error', (e) => reject(new Error(`cannot open the debugging connection: ${e.message}`)));
    ws.on('message', (data, isBinary) => {
      if (!isBinary) t.onmessage?.(String(data));
    });
    ws.on('close', () => {
      const fn = t.onclose;
      t.onclose = null;
      fn?.();
    });
  });
}
