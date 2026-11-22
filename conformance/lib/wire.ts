// A raw Reins wire client for black-box hub tests.
//
// It speaks the protocol from SPEC.md with `ws` and node:crypto only: frames are built
// by hand, proofs and seal MACs are computed here from the formulas in section 5. Nothing
// from @reins/* is imported, so a hub test exercises the hub, not a shared library.
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { WebSocket } from 'ws';

export const SUBPROTOCOL = 'reins.v1';

// ───────────────────────────── crypto (SPEC 5) ─────────────────────────────

export const b64url = (buf: Uint8Array): string => Buffer.from(buf).toString('base64url');
export const hmac = (key: Uint8Array | string, msg: Uint8Array | string): Buffer => createHmac('sha256', typeof key === 'string' ? Buffer.from(key, 'utf8') : key).update(typeof msg === 'string' ? Buffer.from(msg, 'utf8') : msg).digest();
export const sha256 = (data: Uint8Array | string): Buffer => createHash('sha256').update(typeof data === 'string' ? Buffer.from(data, 'utf8') : data).digest();
/** 32 random bytes, base64url: the shape of nonces and secrets. */
export const randomToken = (): string => b64url(randomBytes(32));

export function proof(context: 'reins.v1.auth' | 'reins.v1.hub', key: string, f: { role: string; kid: string; nonce: string; cnonce: string }): string {
  return b64url(hmac(key, `${context}\n${f.role}\n${f.kid}\n${f.nonce}\n${f.cnonce}`));
}

/** `texts` are the handshake frame texts the keys are bound to, in order: challenge, hello, welcome. */
export function sealKey(context: 'reins.v1.seal.peer' | 'reins.v1.seal.hub', key: string, t: { nonce: string; cnonce: string; texts: string[] }): Buffer {
  // th = b64url(SHA-256(L(c) || c || L(h) || h || L(w) || w)), L = byte length as u32 BE (SPEC 5).
  const parts = t.texts.flatMap((x) => {
    const bytes = Buffer.from(x, 'utf8');
    const len = Buffer.alloc(4);
    len.writeUInt32BE(bytes.length);
    return [len, bytes];
  });
  const th = b64url(sha256(Buffer.concat(parts)));
  return hmac(key, `${context}\n${t.nonce}\n${t.cnonce}\n${th}`);
}

export function sealMac(k: Buffer, seq: number, kind: 'text' | 'binary', payload: Buffer): Buffer {
  const head = Buffer.alloc(9);
  head.writeBigUInt64BE(BigInt(seq), 0);
  head[8] = kind === 'text' ? 0x74 : 0x62;
  return hmac(k, Buffer.concat([head, payload]));
}

// ───────────────────────────── connection ─────────────────────────────

export type Frame = Record<string, any> & { t: string };
export type Msg = { kind: 'text'; text: string; frame?: Frame } | { kind: 'binary'; bytes: Buffer };

interface Waiter {
  resolve(m: Msg): void;
  reject(e: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

interface Seal {
  send: Buffer;
  recv: Buffer;
  sendSeq: number;
  recvSeq: number;
}

export interface OpenOptions {
  origin?: string;
  /** Subprotocols to offer. Default `['reins.v1']`. */
  protocols?: string[];
  headers?: Record<string, string>;
  perMessageDeflate?: boolean;
}

/** Thrown by `RawConn.open` when the server refused the upgrade. */
export class UpgradeRefused extends Error {
  constructor(readonly status: number) {
    super(`upgrade refused with HTTP ${status}`);
  }
}

/**
 * One WebSocket connection. Messages are queued as they arrive and opened (MAC-checked)
 * only when taken with `next`, so a test sets up sealing before reading the hub's first
 * sealed message. After `live()`, a pump answers pings, routes responses and serves requests.
 */
export class RawConn {
  readonly ws: WebSocket;
  #queue: Array<{ data: Buffer; binary: boolean }> = [];
  #waiters: Waiter[] = [];
  #seal: Seal | undefined;
  /** Set when a received sealed message did not verify. */
  badMac = false;
  closeInfo: { code: number; reason: string } | undefined;
  readonly closed: Promise<{ code: number; reason: string }>;

  // Filled by the pump once `live()` runs.
  readonly frames: Frame[] = [];
  readonly binaries: Buffer[] = [];
  readonly requests: Frame[] = [];
  #nextId = 0;
  #pending = new Map<number, { resolve(f: Frame): void }>();
  #handler: ((f: Frame) => unknown | Promise<unknown>) | undefined;
  autoPong = true;
  #pumping = false;

  private constructor(ws: WebSocket) {
    this.ws = ws;
    this.closed = new Promise((resolve) => {
      ws.on('close', (code, reason) => {
        this.closeInfo = { code, reason: reason.toString() };
        resolve(this.closeInfo);
        for (const w of this.#waiters.splice(0)) {
          clearTimeout(w.timer);
          w.reject(new Error(`connection closed (${code})`));
        }
      });
    });
    ws.on('message', (data: Buffer, isBinary: boolean) => {
      this.#queue.push({ data: Buffer.from(data), binary: isBinary });
      this.#deliver();
    });
    ws.on('error', () => {});
  }

  static open(url: string, opts: OpenOptions = {}): Promise<RawConn> {
    return new Promise((resolve, reject) => {
      const headers: Record<string, string> = { ...(opts.headers ?? {}) };
      const ws = new WebSocket(url, opts.protocols ?? [SUBPROTOCOL], {
        ...(opts.origin !== undefined ? { origin: opts.origin } : {}),
        headers,
        perMessageDeflate: opts.perMessageDeflate ?? false,
        handshakeTimeout: 10_000,
      });
      const conn = new RawConn(ws);
      ws.once('open', () => resolve(conn));
      ws.once('unexpected-response', (_req, res) => {
        reject(new UpgradeRefused(res.statusCode ?? 0));
        res.resume();
        ws.terminate();
      });
      ws.once('error', (e) => reject(e));
    });
  }

  get isOpen(): boolean {
    return this.ws.readyState === WebSocket.OPEN;
  }

  get sealed(): boolean {
    return this.#seal !== undefined;
  }

  /** From now on, seal what is sent and open what is received. */
  startSeal(send: Buffer, recv: Buffer): void {
    this.#seal = { send, recv, sendSeq: 0, recvSeq: 0 };
  }

  /** Send exactly these bytes or this text, never sealed. */
  sendRaw(data: string | Buffer): void {
    this.ws.send(data, { binary: typeof data !== 'string' });
  }

  /** Send a frame (object or text), sealed when the session is sealed. */
  send(frame: Frame | string): string {
    const text = typeof frame === 'string' ? frame : JSON.stringify(frame);
    if (this.#seal) {
      const mac = sealMac(this.#seal.send, this.#seal.sendSeq++, 'text', Buffer.from(text, 'utf8'));
      this.lastWire = `${b64url(mac)}.${text}`;
    } else this.lastWire = text;
    this.ws.send(this.lastWire);
    return text;
  }

  /** Exactly what the last `send` put on the wire. */
  lastWire = '';

  sendBinary(bytes: Buffer): void {
    if (this.#seal) {
      const mac = sealMac(this.#seal.send, this.#seal.sendSeq++, 'binary', bytes);
      this.ws.send(Buffer.concat([bytes, mac]), { binary: true });
    } else this.ws.send(bytes, { binary: true });
  }

  /** The next message, opened if sealed. Rejects on close or after `timeoutMs`. */
  next(timeoutMs = 10_000): Promise<Msg> {
    if (this.#pumping) throw new Error('next() is not available while the pump runs');
    return new Promise((resolve, reject) => {
      const w: Waiter = {
        resolve,
        reject,
        timer: setTimeout(() => {
          this.#waiters = this.#waiters.filter((x) => x !== w);
          reject(new Error('timed out waiting for a message'));
        }, timeoutMs),
      };
      this.#waiters.push(w);
      this.#deliver();
      if (this.closeInfo && this.#waiters.includes(w) && this.#queue.length === 0) {
        clearTimeout(w.timer);
        this.#waiters = this.#waiters.filter((x) => x !== w);
        reject(new Error(`connection closed (${this.closeInfo.code})`));
      }
    });
  }

  /** The next text frame (decoded). */
  async nextFrame(timeoutMs = 10_000): Promise<Frame> {
    const m = await this.next(timeoutMs);
    if (m.kind !== 'text' || !m.frame) throw new Error(`expected a text frame, got ${m.kind === 'text' ? m.text.slice(0, 80) : 'binary'}`);
    return m.frame;
  }

  #open(raw: { data: Buffer; binary: boolean }): Msg | null {
    const s = this.#seal;
    if (raw.binary) {
      if (!s) return { kind: 'binary', bytes: raw.data };
      if (raw.data.length < 32) return null;
      const body = raw.data.subarray(0, raw.data.length - 32);
      const mac = raw.data.subarray(raw.data.length - 32);
      if (!sealMac(s.recv, s.recvSeq++, 'binary', body).equals(mac)) return null;
      return { kind: 'binary', bytes: Buffer.from(body) };
    }
    let text = raw.data.toString('utf8');
    if (s) {
      if (text.length < 44 || text[43] !== '.') return null;
      const mac = text.slice(0, 43);
      text = text.slice(44);
      if (b64url(sealMac(s.recv, s.recvSeq++, 'text', Buffer.from(text, 'utf8'))) !== mac) return null;
    }
    let frame: Frame | undefined;
    try {
      frame = JSON.parse(text);
    } catch {
      frame = undefined;
    }
    return { kind: 'text', text, frame };
  }

  #deliver(): void {
    while (this.#queue.length > 0 && (this.#waiters.length > 0 || this.#pumping)) {
      const raw = this.#queue.shift()!;
      const m = this.#open(raw);
      if (m === null) {
        this.badMac = true;
        continue;
      }
      if (this.#pumping) this.#pump(m);
      else {
        const w = this.#waiters.shift()!;
        clearTimeout(w.timer);
        w.resolve(m);
      }
    }
  }

  // ───────────── after the handshake ─────────────

  /** Start the pump: answer pings, resolve requests, serve incoming requests with `handler`. */
  live(handler?: (f: Frame) => unknown | Promise<unknown>): this {
    this.#handler = handler;
    this.#pumping = true;
    this.#deliver();
    return this;
  }

  set handler(h: ((f: Frame) => unknown | Promise<unknown>) | undefined) {
    this.#handler = h;
  }

  #pump(m: Msg): void {
    if (m.kind === 'binary') {
      this.binaries.push(m.bytes);
      return;
    }
    const f = m.frame;
    if (!f) return;
    if (f.t === 'res' && this.#pending.has(f.re)) {
      const p = this.#pending.get(f.re)!;
      this.#pending.delete(f.re);
      p.resolve(f);
      return;
    }
    if (f.t === 'ping' && this.autoPong) {
      this.send({ t: 'pong', ts: f.ts });
      this.frames.push(f);
      return;
    }
    if (f.t === 'req') {
      this.requests.push(f);
      const h = this.#handler;
      if (!h) return;
      Promise.resolve()
        .then(() => h(f))
        .then(
          (r) => {
            if (r === NO_ANSWER) return;
            if (r instanceof WireError) this.send({ t: 'res', re: f.id, ok: false, e: { code: r.code, msg: r.message, ...(r.data !== undefined && { data: r.data }) } });
            else this.send(r === undefined ? { t: 'res', re: f.id, ok: true } : { t: 'res', re: f.id, ok: true, r });
          },
          (e: unknown) => this.send({ t: 'res', re: f.id, ok: false, e: { code: e instanceof WireError ? e.code : 'E_INTERNAL', msg: String((e as Error).message ?? e), ...(e instanceof WireError && e.data !== undefined && { data: e.data }) } }),
        )
        .catch(() => {});
      return;
    }
    this.frames.push(f);
  }

  /** Send `req` and resolve with the matching `res` frame (ok or not). */
  request(m: string, p?: Record<string, unknown>, timeoutMs = 20_000): Promise<Frame> {
    const id = ++this.#nextId;
    const f: Frame = { t: 'req', id, m };
    if (p !== undefined) f.p = p;
    return this.requestFrame(f, timeoutMs);
  }

  /** Send a hand-built `req` frame and wait for the `res` with its id. */
  requestFrame(f: Frame, timeoutMs = 20_000): Promise<Frame> {
    if (typeof f.id === 'number' && f.id > this.#nextId) this.#nextId = f.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(f.id);
        reject(new Error(`no answer to ${f.m}`));
      }, timeoutMs);
      this.#pending.set(f.id, {
        resolve: (r) => {
          clearTimeout(timer);
          resolve(r);
        },
      });
      void this.closed.then(() => {
        if (!this.#pending.has(f.id)) return;
        this.#pending.delete(f.id);
        clearTimeout(timer);
        reject(new Error(`connection closed before the answer to ${f.m}`));
      });
      this.send(f);
    });
  }

  /** The error code of a request's answer, or 'ok'. */
  async code(m: string, p?: Record<string, unknown>): Promise<string> {
    const r = await this.request(m, p);
    return r.ok ? 'ok' : String(r.e?.code);
  }

  /** The result of a request that must succeed. */
  async ok<R = any>(m: string, p?: Record<string, unknown>): Promise<R> {
    const r = await this.request(m, p);
    if (!r.ok) throw new Error(`${m} failed: ${r.e?.code} ${r.e?.msg}`);
    return r.r as R;
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }

  terminate(): void {
    this.ws.terminate();
  }
}

/** Return this from a request handler to leave the request unanswered. */
export const NO_ANSWER = Symbol('no answer');

/** Throw or return this from a request handler to answer with an error; `data` goes with it as `e.data`. */
export class WireError extends Error {
  constructor(
    readonly code: string,
    msg = code,
    readonly data?: unknown,
  ) {
    super(msg);
  }
}

// ───────────────────────────── handshake ─────────────────────────────

export interface HelloSpec {
  role: 'agent' | 'surface';
  name?: string;
  kid?: string;
  /** The shared secret. With it the hello carries a proof and the session is sealed. */
  key?: string;
  surface?: { manifest: unknown; url: string; title: string };
  /** Override the version picked from the challenge. */
  v?: string;
  /** Replace the computed proof. */
  proof?: string;
  /** Last chance to change the hello object before it is serialised. */
  edit?: (hello: Frame) => void;
  /** Skip key confirmation (do not send the sealed ping). */
  noConfirm?: boolean;
}

export interface HandshakeResult {
  challenge: Frame;
  helloText: string;
  /** `welcome` or `bye`. */
  answer: Frame;
  answerText: string;
  welcome?: Frame;
  /** The pong that confirmed a sealed session. */
  pong?: Frame;
}

/** Run the handshake by hand. Resolves with the hub's answer; a `bye` is not an error here. */
export async function handshake(conn: RawConn, spec: HelloSpec): Promise<HandshakeResult> {
  const first = await conn.next();
  if (first.kind !== 'text' || !first.frame || first.frame.t !== 'challenge') throw new Error('expected challenge');
  const challenge = first.frame;
  const challengeText = first.text;
  const cnonce = randomToken();
  const kid = spec.kid ?? 'default';
  const hello: Frame = { t: 'hello', v: spec.v ?? challenge.v[0], role: spec.role, name: spec.name ?? 'conformance', cnonce };
  if (spec.key !== undefined || spec.proof !== undefined) {
    hello.auth = { kid, proof: spec.proof ?? proof('reins.v1.auth', spec.key!, { role: spec.role, kid, nonce: challenge.nonce, cnonce }) };
  }
  if (spec.surface) hello.surface = spec.surface;
  spec.edit?.(hello);
  const helloText = conn.send(hello);
  const m = await conn.next();
  if (m.kind !== 'text' || !m.frame) throw new Error('expected welcome or bye');
  const res: HandshakeResult = { challenge, helloText, answer: m.frame, answerText: m.text };
  if (m.frame.t !== 'welcome') return res;
  res.welcome = m.frame;
  if (spec.key !== undefined) {
    const expected = proof('reins.v1.hub', spec.key, { role: spec.role, kid, nonce: challenge.nonce, cnonce });
    if (m.frame.proof !== expected) throw new Error('hub proof does not verify');
    // SPEC 5 binds the keys to the challenge, hello and welcome texts.
    const t = { nonce: challenge.nonce, cnonce, texts: [challengeText, helloText, m.text] };
    conn.startSeal(sealKey('reins.v1.seal.peer', spec.key, t), sealKey('reins.v1.seal.hub', spec.key, t));
    if (!spec.noConfirm) {
      conn.send({ t: 'ping', ts: 4242 });
      const pong = await conn.nextFrame();
      if (pong.t !== 'pong' || pong.ts !== 4242) throw new Error(`expected the confirming pong, got ${JSON.stringify(pong)}`);
      res.pong = pong;
    }
  }
  return res;
}

// ───────────────────────────── pointer frames (SPEC 11, layout in protocol.ts) ─────────────────────────────

export const PTR_FLAG_DROPPABLE = 0x01;
export const PTR_FLAG_END = 0x02;

/** A pointer frame with `n` points (or the given points as [xu, yu, dt]). */
export function pointerFrame(ch: number, seq: number, flags: number, points: number | Array<[number, number, number]>): Buffer {
  const pts = typeof points === 'number' ? Array.from({ length: points }, (_, i): [number, number, number] => [i * 100, i * 50, 16]) : points;
  const b = Buffer.alloc(10 + 6 * pts.length);
  b.writeUInt8(0x01, 0);
  b.writeUInt8(flags, 1);
  b.writeUInt16LE(ch, 2);
  b.writeUInt32LE(seq, 4);
  b.writeUInt16LE(pts.length, 8);
  pts.forEach(([x, y, dt], i) => {
    b.writeUInt16LE(x, 10 + 6 * i);
    b.writeUInt16LE(y, 12 + 6 * i);
    b.writeUInt16LE(dt, 14 + 6 * i);
  });
  return b;
}

// ───────────────────────────── plain HTTP ─────────────────────────────

/** A raw HTTP request to the hub port: status, headers and body. */
export function httpGet(port: number, headers: Record<string, string> = {}, host = '127.0.0.1'): Promise<{ status: number; headers: Record<string, unknown>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host, port, path: '/', headers, agent: false }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on('upgrade', (res, socket) => {
      socket.destroy();
      resolve({ status: res.statusCode ?? 0, headers: res.headers, body: '' });
    });
    req.on('error', reject);
    req.end();
  });
}

/** A raw upgrade request with exactly these headers; resolves with the status. */
export function upgradeStatus(port: number, headers: Record<string, string>): Promise<number> {
  return httpGet(port, {
    Connection: 'Upgrade',
    Upgrade: 'websocket',
    'Sec-WebSocket-Version': '13',
    'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
    ...headers,
  }).then((r) => r.status);
}
