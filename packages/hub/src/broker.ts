/**
 * The Reins broker (SPEC 5, 6, 8, 11, 13). Isomorphic: no Node imports, so it runs in
 * the hub process and inside a page over in-memory links.
 */
import {
  CreditWindow,
  DEFAULT_LIMITS,
  PTR_FLAG_DROPPABLE,
  PTR_FLAG_END,
  PTR_INITIAL_CREDIT,
  Peer,
  ReinsError,
  SUPPORTED_VERSIONS,
  TOPICS,
  TokenBucket,
  canonicalJson,
  capScopes,
  decideAction,
  decodeFrame,
  decodePointer,
  encodeFrame,
  hubProof,
  manifestDigest,
  methodScope,
  navAllowed,
  originAllowed,
  peerProof,
  randomToken,
  resolvePolicy,
  sha256,
  timingSafeEqual,
  validateManifest,
} from '@reins/core';
import type {
  ActionDef,
  ErrorCode,
  EvtFrame,
  FlowFrame,
  Frame,
  HelloFrame,
  HubInfo,
  Limits,
  Link,
  Manifest,
  PointerFrame,
  Policy,
  PolicyInput,
  Role,
  Scope,
  SurfaceInfo,
  WelcomeFrame,
} from '@reins/core';
import { auditHash } from './audit.js';
import type { AuditKind, AuditRecord, AuditSink } from './audit.js';

export { memoryAudit, verifyAuditChain } from './audit.js';
export type { AuditKind, AuditRecord, AuditSink } from './audit.js';

/** Version of this hub implementation, sent in `challenge.hub.ver` and `hub.info`. */
export const HUB_VERSION = '0.1.0';

export interface AgentCredential {
  kid: string;
  /** The shared secret. Never logged, never sent. */
  key: string;
  name?: string;
  /** Cap on the scopes this agent may hold. */
  scopes?: Scope[];
  /** Browser origins this agent may connect from. Without it, browser-origin connections are refused. */
  origins?: string[];
  /** Surface origin patterns this agent may attach to. Without it, any admitted surface. */
  surfaces?: string[];
}

export interface BrokerConfig {
  name?: string;
  agents: AgentCredential[];
  surfaces: { origins: string[]; requireKey?: boolean; keys?: Record<string, string>; pins?: Record<string, string> };
  policy?: PolicyInput;
  limits?: Partial<Limits>;
  audit?: AuditSink;
  maxSurfaces?: number;
  maxAgents?: number;
  maxStreams?: number;
  now?: () => number;
}

export interface LinkMeta {
  /** The connection's Origin header, or the embedding page's origin for in-page links. */
  origin?: string;
  remote?: string;
}

// ───────────────────────────── constants ─────────────────────────────

const HANDSHAKE_MS = 5_000;
const LOCK_WINDOW_MS = 60_000;
const LOCK_FAILURES = 5;
const LOCK_MS = 30_000;
/** Droppable pointer frames are dropped while the surface's send buffer holds more than this. */
const DROP_BUFFER_BYTES = 256 * 1024;
const MAX_TIMER_MS = 2_147_483_647;
const MAX_REASON_CHARS = 500;
const MAX_AGENT_NAME = 64;
const MAX_TITLE_CHARS = 200;
const MAX_URL_CHARS = 4096;

type Timer = ReturnType<typeof setTimeout>;

function unref<T>(t: T): T {
  (t as { unref?: () => unknown }).unref?.();
  return t;
}

function fail(code: ErrorCode, msg: string): never {
  throw new ReinsError(code, msg);
}

function hasOwn(o: object | undefined, k: string): boolean {
  return o !== undefined && Object.prototype.hasOwnProperty.call(o, k);
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function noop(): void {}

/** Methods whose every call is audited, besides refusals. */
function audited(m: string): boolean {
  return m === 'act' || m === 'show.view' || m.startsWith('ui.') || m.startsWith('nav.');
}

// ───────────────────────────── internal records ─────────────────────────────

interface Conn {
  readonly id: string;
  peer: Peer;
  lastPing: number;
}

interface AgentConn extends Conn {
  readonly role: 'agent';
  readonly name: string;
  readonly cred: AgentCredential;
  /** By surface id. */
  readonly grants: Map<string, GrantRec>;
  /** By channel. */
  readonly streams: Map<number, StreamRec>;
  /** By `${surface}|${scope}`. */
  readonly buckets: Map<string, TokenBucket>;
}

interface SurfaceConn extends Conn {
  readonly role: 'surface';
  readonly origin: string;
  url: string;
  title: string;
  readonly manifest: Manifest;
  readonly digest: string;
  readonly actions: Map<string, ActionDef>;
  /** By agent id. */
  readonly grants: Map<string, GrantRec>;
}

interface GrantRec {
  readonly id: string;
  readonly agent: AgentConn;
  readonly surface: SurfaceConn;
  readonly scopes: Scope[];
  readonly exp: number;
  used: number;
  timer?: Timer;
}

interface StreamRec {
  readonly ch: number;
  readonly agent: AgentConn;
  readonly surface: SurfaceConn;
  readonly credit: CreditWindow;
  readonly rate: TokenBucket;
  ready: boolean;
  /** Closed by the hub for exceeding its rate or credit; kept until the agent closes it. */
  overrun: boolean;
}

type GrantEnd = 'agent' | 'surface' | 'expired' | 'idle' | 'revoked' | 'replaced' | 'hub';

type Admitted =
  | { ok: true; role: 'agent'; cred: AgentCredential; proof: string }
  | { ok: true; role: 'surface'; manifest: Manifest; digest: string; url: string; title: string; origin: string; proof?: string }
  | { ok: false; code: ErrorCode; msg: string };

interface AuditInput {
  kind: AuditKind;
  outcome: string;
  agent?: string;
  surface?: string;
  role?: Role;
  origin?: string;
  kid?: string;
  method?: string;
  action?: string;
  ms?: number;
}

// ───────────────────────────── broker ─────────────────────────────

export class Broker {
  readonly #name: string;
  readonly #creds = new Map<string, AgentCredential>();
  readonly #surfaceCfg: BrokerConfig['surfaces'];
  readonly #policy: Policy;
  readonly #limits: Limits;
  readonly #sink: AuditSink | undefined;
  readonly #maxSurfaces: number;
  readonly #maxAgents: number;
  readonly #maxStreams: number;
  readonly #now: () => number;
  /** Stands in for the key of an unknown kid, so that path costs the same HMAC. */
  readonly #dummyKey = randomToken(32);

  readonly #agents = new Map<string, AgentConn>();
  readonly #surfaces = new Map<string, SurfaceConn>();
  readonly #streams = new Map<number, StreamRec>();
  readonly #handshakes = new Set<{ link: Link; timer: Timer }>();
  #agentSeq = 0;
  #surfaceSeq = 0;
  #grantSeq = 0;
  #chSeq = 0;
  #failures: number[] = [];
  #lockUntil = 0;
  #closed = false;
  #heartbeat: ReturnType<typeof setInterval> | undefined;

  #auditSeq = 0;
  #auditPrev = '';
  #auditTail: Promise<void> = Promise.resolve();

  constructor(config: BrokerConfig) {
    if (!isObject(config)) throw new TypeError('broker config must be an object');
    if (!Array.isArray(config.agents)) throw new TypeError('config.agents must be an array');
    for (const c of config.agents) {
      if (!isObject(c) || typeof c.kid !== 'string' || c.kid === '' || c.kid.includes('\n')) throw new TypeError('agent credential needs a kid');
      if (typeof c.key !== 'string' || c.key.length === 0) throw new TypeError(`agent credential ${c.kid.slice(0, 64)} needs a key`);
      if (this.#creds.has(c.kid)) throw new TypeError(`duplicate agent kid ${c.kid.slice(0, 64)}`);
      this.#creds.set(c.kid, { ...c });
    }
    if (!isObject(config.surfaces) || !Array.isArray(config.surfaces.origins)) throw new TypeError('config.surfaces.origins must be an array');
    this.#surfaceCfg = {
      origins: [...config.surfaces.origins],
      requireKey: config.surfaces.requireKey === true,
      keys: { ...(config.surfaces.keys ?? {}) },
      pins: { ...(config.surfaces.pins ?? {}) },
    };
    this.#name = typeof config.name === 'string' && config.name ? config.name : 'reins-hub';
    this.#policy = resolvePolicy(config.policy);
    this.#limits = { ...DEFAULT_LIMITS, ...(config.limits ?? {}) };
    for (const [k, v] of Object.entries(this.#limits)) {
      if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) throw new TypeError(`limits.${k} must be a positive number`);
    }
    this.#sink = config.audit;
    this.#maxSurfaces = config.maxSurfaces ?? 64;
    this.#maxAgents = config.maxAgents ?? 32;
    this.#maxStreams = config.maxStreams ?? 8;
    this.#now = config.now ?? Date.now;
    const last = this.#sink?.last;
    if (last && Number.isSafeInteger(last.seq) && last.seq >= 0 && typeof last.hash === 'string') {
      this.#auditSeq = last.seq;
      this.#auditPrev = last.hash;
    }
    const hb = this.#limits.heartbeatMs;
    this.#heartbeat = unref(setInterval(() => this.#tick(), Math.max(10, Math.min(1000, Math.floor(hb / 4)))));
  }

  info(): HubInfo {
    return {
      name: this.#name,
      ver: HUB_VERSION,
      v: [...SUPPORTED_VERSIONS],
      profile: this.#policy.profile,
      surfaces: this.#surfaces.size,
      agents: this.#agents.size,
    };
  }

  /** Send `bye {code:"OK"}` to every peer, stop every timer, refuse new links. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#heartbeat !== undefined) clearInterval(this.#heartbeat);
    this.#heartbeat = undefined;
    for (const h of [...this.#handshakes]) {
      clearTimeout(h.timer);
      this.#refuse(h.link, 'OK', 'hub shutting down');
    }
    this.#handshakes.clear();
    for (const a of [...this.#agents.values()]) a.peer.bye('OK', 'hub shutting down');
    for (const s of [...this.#surfaces.values()]) s.peer.bye('OK', 'hub shutting down');
    // Close handlers have run synchronously; clear anything they left.
    for (const a of this.#agents.values()) for (const g of a.grants.values()) clearTimeout(g.timer);
  }

  // ───────────────────────────── handshake ─────────────────────────────

  accept(link: Link, meta: LinkMeta = {}): void {
    const origin = typeof meta.origin === 'string' ? meta.origin : undefined;
    if (this.#closed) {
      this.#refuse(link, 'E_BUSY', 'hub is shutting down');
      return;
    }
    if (this.#now() < this.#lockUntil) {
      this.#refuse(link, 'E_AUTH', 'too many failed attempts, try again later');
      this.#audit({ kind: 'connect', outcome: 'E_AUTH', origin });
      return;
    }
    const nonce = randomToken(32);
    let done = false;
    const entry = { link, timer: undefined as unknown as Timer };
    const finish = (): void => {
      done = true;
      clearTimeout(entry.timer);
      this.#handshakes.delete(entry);
      link.onmessage = null;
      link.onclose = null;
    };
    const refuse = (code: ErrorCode, msg: string, role?: Role, kid?: string): void => {
      if (done) return;
      finish();
      this.#refuse(link, code, msg);
      this.#audit({ kind: 'connect', outcome: code, role, origin, kid });
    };
    entry.timer = unref(setTimeout(() => refuse('E_TIMEOUT', 'handshake timed out'), HANDSHAKE_MS));
    this.#handshakes.add(entry);
    link.onclose = () => {
      if (!done) finish();
    };
    link.onmessage = (data) => {
      // Hold anything after `hello` in the link's queue until the Peer takes over.
      link.onmessage = null;
      if (typeof data !== 'string') return refuse('E_BAD_FRAME', 'expected hello');
      let f: Frame;
      try {
        f = decodeFrame(data, this.#limits.maxText);
      } catch (e) {
        const code = e instanceof ReinsError && e.code === 'E_TOO_LARGE' ? 'E_TOO_LARGE' : 'E_BAD_FRAME';
        return refuse(code, code === 'E_TOO_LARGE' ? 'frame too large' : 'malformed frame');
      }
      if (f.t !== 'hello') return refuse('E_BAD_FRAME', 'expected hello');
      const hello = f;
      const kid = hello.role === 'agent' && hello.auth ? hello.auth.kid.slice(0, 64) : undefined;
      if (!SUPPORTED_VERSIONS.includes(hello.v)) return refuse('E_VERSION', 'no common protocol version', hello.role, kid);
      this.#admit(hello, nonce, origin).then(
        (r) => {
          if (done) return;
          if (this.#closed) return refuse('E_BUSY', 'hub is shutting down', hello.role, kid);
          if (!r.ok) return refuse(r.code, r.msg, hello.role, kid);
          if (r.role === 'agent' && this.#agents.size >= this.#maxAgents) return refuse('E_BUSY', 'too many agents', 'agent', kid);
          if (r.role === 'surface' && this.#surfaces.size >= this.#maxSurfaces) return refuse('E_BUSY', 'too many surfaces', 'surface');
          finish();
          if (!link.open) return;
          if (r.role === 'agent') this.#addAgent(link, hello, r.cred, r.proof, origin);
          else this.#addSurface(link, hello, r);
        },
        () => refuse('E_INTERNAL', 'handshake failed', hello.role, kid),
      );
    };
    try {
      link.send(encodeFrame({ t: 'challenge', v: [...SUPPORTED_VERSIONS], nonce, hub: { name: this.#name, ver: HUB_VERSION } }));
    } catch {
      refuse('E_GONE', 'connection closed');
    }
  }

  #refuse(link: Link, code: ErrorCode | 'OK', msg: string): void {
    try {
      if (link.open) link.send(encodeFrame({ t: 'bye', code, msg }));
    } catch {
      // ignore
    }
    link.close();
  }

  #authFailed(): void {
    const now = this.#now();
    this.#failures = this.#failures.filter((t) => now - t < LOCK_WINDOW_MS);
    this.#failures.push(now);
    if (this.#failures.length >= LOCK_FAILURES) {
      this.#lockUntil = now + LOCK_MS;
      this.#failures = [];
    }
  }

  /** Compute the expected peer proof; null when the fields are unusable. */
  async #expectedProof(key: string, role: Role, kid: string, nonce: string, cnonce: string): Promise<string | null> {
    try {
      return await peerProof(key, { role, kid, nonce, cnonce });
    } catch {
      return null;
    }
  }

  async #admit(f: HelloFrame, nonce: string, origin: string | undefined): Promise<Admitted> {
    if (f.role === 'agent') {
      if (!f.auth) return { ok: false, code: 'E_AUTH', msg: 'authentication required' };
      const cred = this.#creds.get(f.auth.kid);
      const expected = await this.#expectedProof(cred ? cred.key : this.#dummyKey, 'agent', f.auth.kid, nonce, f.cnonce);
      const match = expected !== null && timingSafeEqual(f.auth.proof, expected);
      if (!cred || !match) {
        this.#authFailed();
        return { ok: false, code: 'E_AUTH', msg: 'authentication failed' };
      }
      if (origin !== undefined && !(Array.isArray(cred.origins) && originAllowed(origin, cred.origins))) {
        return { ok: false, code: 'E_ORIGIN', msg: 'origin not allowed for this agent' };
      }
      const proof = await hubProof(cred.key, { role: 'agent', kid: f.auth.kid, nonce, cnonce: f.cnonce });
      return { ok: true, role: 'agent', cred, proof };
    }

    // Surface.
    if (origin === undefined || !originAllowed(origin, this.#surfaceCfg.origins)) return { ok: false, code: 'E_ORIGIN', msg: 'origin not allowed' };
    const sh = f.surface;
    if (!sh) return { ok: false, code: 'E_BAD_ARGS', msg: 'surface hello missing' };
    let url: URL;
    try {
      if (sh.url.length > MAX_URL_CHARS) throw new Error('long');
      url = new URL(sh.url);
    } catch {
      return { ok: false, code: 'E_BAD_ARGS', msg: 'invalid surface url' };
    }
    if (url.origin !== origin) return { ok: false, code: 'E_ORIGIN', msg: 'surface url does not match origin' };
    let manifest: Manifest;
    try {
      manifest = validateManifest(sh.manifest);
    } catch (e) {
      if (e instanceof ReinsError) return { ok: false, code: e.code, msg: e.message.slice(0, 200) };
      return { ok: false, code: 'E_BAD_ARGS', msg: 'invalid manifest' };
    }
    let proof: string | undefined;
    if (this.#surfaceCfg.requireKey || f.auth) {
      if (!f.auth) return { ok: false, code: 'E_AUTH', msg: 'surface key required' };
      const kid = f.auth.kid;
      const keys = this.#surfaceCfg.keys;
      const key = kid === manifest.app.id && hasOwn(keys, kid) && typeof keys![kid] === 'string' ? keys![kid]! : undefined;
      const expected = await this.#expectedProof(key ?? this.#dummyKey, 'surface', kid, nonce, f.cnonce);
      const match = expected !== null && timingSafeEqual(f.auth.proof, expected);
      if (key === undefined || !match) {
        this.#authFailed();
        return { ok: false, code: 'E_AUTH', msg: 'authentication failed' };
      }
      proof = await hubProof(key, { role: 'surface', kid, nonce, cnonce: f.cnonce });
    }
    const digest = await manifestDigest(manifest);
    const pins = this.#surfaceCfg.pins;
    if (hasOwn(pins, manifest.app.id) && pins![manifest.app.id] !== digest) {
      return { ok: false, code: 'E_DENIED', msg: 'manifest does not match the pinned digest' };
    }
    const r: Admitted = { ok: true, role: 'surface', manifest, digest, url: url.href, title: sh.title.slice(0, MAX_TITLE_CHARS), origin };
    if (proof !== undefined) r.proof = proof;
    return r;
  }

  #welcome(link: Link, v: string, session: string, role: Role, proof: string | undefined): void {
    const w: WelcomeFrame = { t: 'welcome', v, session, role, limits: { ...this.#limits } };
    if (proof !== undefined) w.proof = proof;
    link.send(encodeFrame(w));
  }

  #addAgent(link: Link, hello: HelloFrame, cred: AgentCredential, proof: string, origin: string | undefined): void {
    const id = `a${++this.#agentSeq}`;
    const a: AgentConn = {
      id,
      role: 'agent',
      name: hello.name.slice(0, MAX_AGENT_NAME),
      cred,
      grants: new Map(),
      streams: new Map(),
      buckets: new Map(),
      lastPing: 0,
      peer: undefined as unknown as Peer,
    };
    this.#agents.set(id, a);
    this.#welcome(link, hello.v, id, 'agent', proof);
    a.peer = new Peer(
      link,
      {
        request: (m, p) => this.#agentRequest(a, m, p),
        binary: (bytes) => this.#agentBinary(a, bytes),
        close: (code) => this.#agentGone(a, code),
      },
      { limits: this.#limits, now: this.#now },
    );
    this.#audit({ kind: 'connect', outcome: 'ok', role: 'agent', agent: id, origin, kid: cred.kid.slice(0, 64) });
  }

  #addSurface(link: Link, hello: HelloFrame, r: Extract<Admitted, { role: 'surface' }>): void {
    const id = `s${++this.#surfaceSeq}`;
    const s: SurfaceConn = {
      id,
      role: 'surface',
      origin: r.origin,
      url: r.url,
      title: r.title,
      manifest: r.manifest,
      digest: r.digest,
      actions: new Map(r.manifest.actions.map((x) => [x.name, x])),
      grants: new Map(),
      lastPing: 0,
      peer: undefined as unknown as Peer,
    };
    this.#surfaces.set(id, s);
    this.#welcome(link, hello.v, id, 'surface', r.proof);
    s.peer = new Peer(
      link,
      {
        request: () => fail('E_UNKNOWN_METHOD', 'unknown method'),
        event: (f) => this.#surfaceEvent(s, f),
        flow: (f) => this.#surfaceFlow(s, f),
        close: (code) => this.#surfaceGone(s, code),
      },
      { limits: this.#limits, now: this.#now },
    );
    this.#audit({ kind: 'connect', outcome: 'ok', role: 'surface', surface: id, origin: r.origin });
    this.#broadcastSurface('added', s);
  }

  // ───────────────────────────── disconnects ─────────────────────────────

  #agentGone(a: AgentConn, code: string): void {
    if (this.#agents.get(a.id) !== a) return;
    this.#agents.delete(a.id);
    for (const g of [...a.grants.values()]) this.#endGrant(g, 'agent');
    for (const st of [...a.streams.values()]) this.#dropStream(st, true);
    this.#audit({ kind: 'disconnect', outcome: code, role: 'agent', agent: a.id });
  }

  #surfaceGone(s: SurfaceConn, code: string): void {
    if (this.#surfaces.get(s.id) !== s) return;
    this.#surfaces.delete(s.id);
    for (const g of [...s.grants.values()]) this.#endGrant(g, 'surface');
    for (const st of [...this.#streams.values()]) if (st.surface === s) this.#dropStream(st, false);
    for (const a of this.#agents.values()) {
      for (const k of [...a.buckets.keys()]) if (k.startsWith(`${s.id}|`)) a.buckets.delete(k);
    }
    this.#audit({ kind: 'disconnect', outcome: code, role: 'surface', surface: s.id });
    if (!this.#closed) this.#broadcastSurface('gone', s);
  }

  // ───────────────────────────── surface info and events ─────────────────────────────

  #surfaceInfo(s: SurfaceConn, a: AgentConn): SurfaceInfo {
    const g = a.grants.get(s.id);
    return {
      s: s.id,
      origin: s.origin,
      url: s.url,
      title: s.title,
      app: { ...s.manifest.app },
      profile: s.manifest.profile,
      digest: s.digest,
      attached: g !== undefined && this.#expiry(g) === null && this.#surfaces.get(s.id) === s,
    };
  }

  #broadcastSurface(kind: 'added' | 'gone' | 'changed', s: SurfaceConn): void {
    for (const a of this.#agents.values()) {
      try {
        a.peer.event('surface', { kind, surface: this.#surfaceInfo(s, a) });
      } catch {
        // a closed or oversize send must not stop the others
      }
    }
  }

  #surfaceEvent(s: SurfaceConn, f: EvtFrame): void {
    if (this.#surfaces.get(s.id) !== s) return;
    const topic = f.topic as string;
    if (topic === 'grant') {
      const d = f.d;
      if (!isObject(d) || d.kind !== 'revoked') return;
      if (f.ag !== undefined) {
        const g = s.grants.get(f.ag);
        if (g) this.#endGrant(g, 'revoked');
      } else {
        // Stop without a named agent revokes every grant on this surface.
        for (const g of [...s.grants.values()]) this.#endGrant(g, 'revoked');
      }
      return;
    }
    if (topic === 'surface' || !(TOPICS as readonly string[]).includes(topic)) return;
    if (topic === 'nav' && !this.#applyNav(s, f.d)) return;
    let targets: AgentConn[];
    if (f.ag !== undefined) {
      const g = s.grants.get(f.ag);
      targets = g && this.#live(g) ? [g.agent] : [];
    } else {
      targets = [...s.grants.values()].filter((g) => this.#live(g)).map((g) => g.agent);
    }
    for (const a of targets) {
      try {
        a.peer.event(f.topic, f.d, { s: s.id });
      } catch {
        // oversize after adding `s`: drop for this agent
      }
    }
  }

  /** A surface reports a same-origin navigation. Returns whether it was accepted. */
  #applyNav(s: SurfaceConn, d: unknown): boolean {
    if (!isObject(d) || typeof d.url !== 'string' || typeof d.title !== 'string' || d.url.length > MAX_URL_CHARS) return false;
    let u: URL;
    try {
      u = new URL(d.url);
    } catch {
      return false;
    }
    if (u.origin !== s.origin) return false;
    const title = d.title.slice(0, MAX_TITLE_CHARS);
    if (u.href !== s.url || title !== s.title) {
      s.url = u.href;
      s.title = title;
      this.#broadcastSurface('changed', s);
    }
    return true;
  }

  #surfaceFlow(s: SurfaceConn, f: FlowFrame): void {
    const st = this.#streams.get(f.ch);
    if (!st || st.surface !== s || st.overrun || !st.ready) return;
    if (!(Number.isFinite(f.credit) && f.credit > 0)) return;
    st.credit.grant(f.credit);
    try {
      st.agent.peer.flow(f.ch, f.credit);
    } catch {
      // ignore
    }
  }

  // ───────────────────────────── grants ─────────────────────────────

  /** Why `g` has ended by time, or null while it is live. */
  #expiry(g: GrantRec): 'expired' | 'idle' | null {
    const now = this.#now();
    if (now >= g.exp) return 'expired';
    if (now - g.used >= this.#policy.idleMs) return 'idle';
    return null;
  }

  #live(g: GrantRec): boolean {
    const why = this.#expiry(g);
    if (why === null) return true;
    this.#endGrant(g, why);
    return false;
  }

  /** The agent's live grant on `s`, ending it first if it has run out. */
  #liveGrant(a: AgentConn, s: SurfaceConn): GrantRec | undefined {
    const g = a.grants.get(s.id);
    return g && this.#live(g) ? g : undefined;
  }

  #schedule(g: GrantRec): void {
    if (g.timer !== undefined) clearTimeout(g.timer);
    if (this.#closed) return;
    const due = Math.min(g.exp, g.used + this.#policy.idleMs) - this.#now();
    g.timer = unref(
      setTimeout(
        () => {
          g.timer = undefined;
          if (g.agent.grants.get(g.surface.id) !== g) return;
          const why = this.#expiry(g);
          if (why) this.#endGrant(g, why);
          else this.#schedule(g);
        },
        Math.max(0, Math.min(MAX_TIMER_MS, due)),
      ),
    );
  }

  #endGrant(g: GrantRec, why: GrantEnd): void {
    const { agent: a, surface: s } = g;
    if (a.grants.get(s.id) !== g) return;
    a.grants.delete(s.id);
    if (s.grants.get(a.id) === g) s.grants.delete(a.id);
    if (g.timer !== undefined) clearTimeout(g.timer);
    g.timer = undefined;
    if (why !== 'replaced') {
      for (const st of [...a.streams.values()]) if (st.surface === s) this.#dropStream(st, why !== 'surface');
    }
    if (!this.#closed) {
      if (why === 'agent' || why === 'expired' || why === 'idle' || why === 'hub') {
        const reason = why === 'idle' ? 'expired' : why;
        if (!s.peer.closed) s.peer.request('detach', { why: reason }, { ag: a.id }).catch(noop);
      }
      if (why === 'expired' || why === 'idle' || why === 'revoked') {
        try {
          a.peer.event('grant', { kind: why === 'revoked' ? 'revoked' : 'expired' }, { s: s.id });
        } catch {
          // ignore
        }
      }
    }
    this.#audit({ kind: 'grant.end', outcome: why, agent: a.id, surface: s.id });
  }

  #bucket(a: AgentConn, s: SurfaceConn, scope: Scope): TokenBucket {
    const k = `${s.id}|${scope}`;
    let b = a.buckets.get(k);
    if (!b) {
      b = new TokenBucket(this.#policy.rates[scope], undefined, this.#now);
      a.buckets.set(k, b);
    }
    return b;
  }

  // ───────────────────────────── agent requests ─────────────────────────────

  async #agentRequest(a: AgentConn, m: string, p: Record<string, unknown>): Promise<unknown> {
    const started = this.#now();
    const kind: AuditKind = m === 'surface.attach' ? 'attach' : m === 'surface.detach' ? 'detach' : 'request';
    const record = (outcome: string): void => {
      const rec: AuditInput = { kind, outcome, agent: a.id, method: m.slice(0, 64), ms: Math.max(0, this.#now() - started) };
      if (typeof p.s === 'string') rec.surface = p.s.slice(0, 32);
      if (m === 'act' && typeof p.a === 'string') rec.action = p.a.slice(0, 64);
      const { s: _s, ...args } = p;
      this.#audit(rec, args);
    };
    try {
      const r = await this.#dispatch(a, m, p);
      if (kind !== 'request' || audited(m)) record('ok');
      return r;
    } catch (e) {
      const err = e instanceof ReinsError ? e : new ReinsError('E_INTERNAL', 'internal error');
      record(err.code);
      throw err;
    }
  }

  #dispatch(a: AgentConn, m: string, p: Record<string, unknown>): unknown {
    switch (m) {
      case 'hub.info':
        return this.info();
      case 'surfaces.list':
        return { surfaces: [...this.#surfaces.values()].map((s) => this.#surfaceInfo(s, a)) };
      case 'surface.attach':
        return this.#attach(a, p);
      case 'surface.detach':
        return this.#detach(a, p);
      case 'stream.open':
        return this.#streamOpen(a, p);
      case 'stream.close':
        return this.#streamClose(a, p);
      default:
        return this.#forward(a, m, p);
    }
  }

  #surfaceArg(p: Record<string, unknown>): SurfaceConn {
    if (typeof p.s !== 'string') fail('E_BAD_ARGS', 's must be a surface id');
    const s = this.#surfaces.get(p.s);
    if (!s) fail('E_NO_SURFACE', 'no such surface');
    return s;
  }

  #requireGrant(a: AgentConn, s: SurfaceConn): GrantRec {
    const g = this.#liveGrant(a, s);
    if (!g) fail('E_NOT_ATTACHED', 'not attached to this surface');
    g.used = this.#now();
    return g;
  }

  async #attach(a: AgentConn, p: Record<string, unknown>): Promise<unknown> {
    const s = this.#surfaceArg(p);
    if (!Array.isArray(p.scopes) || !p.scopes.every((x) => typeof x === 'string')) fail('E_BAD_ARGS', 'scopes must be a list of scopes');
    const reason = p.reason;
    if (reason !== undefined && (typeof reason !== 'string' || reason.length > MAX_REASON_CHARS)) fail('E_BAD_ARGS', 'reason must be a short string');
    if (Array.isArray(a.cred.surfaces) && !originAllowed(s.origin, a.cred.surfaces)) fail('E_DENIED', 'this agent may not attach to this surface');
    const scopes = capScopes(p.scopes as Scope[], a.cred.scopes, this.#policy.scopes);
    if (scopes.length === 0) fail('E_SCOPE', 'none of the requested scopes is permitted');
    const decision = this.#policy.attach;
    if (decision === 'deny') fail('E_DENIED', 'attach denied by hub policy');

    const params: Record<string, unknown> = { agent: { id: a.id, name: a.name }, scopes };
    if (typeof reason === 'string') params.reason = reason;
    const opts: { ag: string; timeoutMs: number; c?: 1 } = { ag: a.id, timeoutMs: this.#limits.reqTimeoutMs + this.#limits.consentTimeoutMs };
    if (decision === 'confirm') opts.c = 1;
    const r = await s.peer.request<unknown>('attach', params, opts);

    if (this.#surfaces.get(s.id) !== s) fail('E_GONE', 'surface gone');
    if (this.#agents.get(a.id) !== a) {
      s.peer.request('detach', { why: 'agent' }, { ag: a.id }).catch(noop);
      fail('E_GONE', 'agent gone');
    }
    if (!isObject(r) || !Array.isArray(r.scopes)) {
      s.peer.request('detach', { why: 'hub' }, { ag: a.id }).catch(noop);
      fail('E_INTERNAL', 'bad answer from surface');
    }
    const granted = capScopes(r.scopes.filter((x): x is Scope => typeof x === 'string'), scopes);
    if (granted.length === 0) {
      s.peer.request('detach', { why: 'hub' }, { ag: a.id }).catch(noop);
      fail('E_SCOPE', 'the surface granted no scopes');
    }
    const ttl = typeof r.ttlMs === 'number' && Number.isFinite(r.ttlMs) && r.ttlMs >= 0 ? Math.min(this.#policy.ttlMs, r.ttlMs) : this.#policy.ttlMs;

    const old = a.grants.get(s.id);
    if (old) {
      this.#endGrant(old, 'replaced');
      if (!granted.includes('cursor')) for (const st of [...a.streams.values()]) if (st.surface === s) this.#dropStream(st, true);
    }
    const now = this.#now();
    const g: GrantRec = { id: `g${++this.#grantSeq}`, agent: a, surface: s, scopes: granted, exp: now + ttl, used: now };
    a.grants.set(s.id, g);
    s.grants.set(a.id, g);
    this.#schedule(g);
    return { grant: { id: g.id, s: s.id, scopes: [...granted], exp: g.exp }, surface: this.#surfaceInfo(s, a), manifest: s.manifest };
  }

  #detach(a: AgentConn, p: Record<string, unknown>): unknown {
    const s = this.#surfaceArg(p);
    const g = this.#liveGrant(a, s);
    if (!g) fail('E_NOT_ATTACHED', 'not attached to this surface');
    this.#endGrant(g, 'agent');
    return {};
  }

  async #forward(a: AgentConn, m: string, p: Record<string, unknown>): Promise<unknown> {
    const s = this.#surfaceArg(p);
    const g = this.#requireGrant(a, s);
    const scope = methodScope(m);
    if (scope !== undefined) {
      if (!g.scopes.includes(scope)) fail('E_SCOPE', `grant lacks scope ${scope}`);
      if (!this.#bucket(a, s, scope).take()) fail('E_RATE', 'rate limit exceeded');
    }
    if (scope === undefined) fail('E_UNKNOWN_METHOD', `unknown method ${m.slice(0, 64)}`);
    let c: 1 | undefined;
    if (m === 'act') {
      if (typeof p.a !== 'string') fail('E_BAD_ARGS', 'a must be an action name');
      const def = s.actions.get(p.a);
      if (!def) fail('E_BAD_ARGS', 'unknown action');
      const d = decideAction(this.#policy, def);
      if (d === 'deny') fail('E_DENIED', 'action denied by hub policy');
      if (d === 'confirm') c = 1;
    }
    if (m === 'nav.go' && (typeof p.url !== 'string' || !navAllowed(this.#policy, p.url, s.url))) fail('E_DENIED', 'navigation not allowed');
    const fwd: Record<string, unknown> = { ...p };
    delete fwd.s;
    const timeoutMs = m === 'act' ? this.#limits.reqTimeoutMs + this.#limits.consentTimeoutMs : this.#limits.reqTimeoutMs;
    const opts: { ag: string; timeoutMs: number; c?: 1 } = { ag: a.id, timeoutMs };
    if (c === 1) opts.c = 1;
    return s.peer.request(m, fwd, opts);
  }

  // ───────────────────────────── pointer streams ─────────────────────────────

  #allocChannel(): number | undefined {
    for (let i = 0; i < 0xffff; i++) {
      const ch = (this.#chSeq++ % 0xffff) + 1;
      if (!this.#streams.has(ch)) return ch;
    }
    return undefined;
  }

  #dropStream(st: StreamRec, tellSurface: boolean): void {
    if (this.#streams.get(st.ch) === st) this.#streams.delete(st.ch);
    if (st.agent.streams.get(st.ch) === st) st.agent.streams.delete(st.ch);
    if (tellSurface && !st.overrun && !this.#closed && !st.surface.peer.closed) {
      st.surface.peer.request('stream.close', { ch: st.ch }, { ag: st.agent.id }).catch(noop);
    }
  }

  async #streamOpen(a: AgentConn, p: Record<string, unknown>): Promise<unknown> {
    const s = this.#surfaceArg(p);
    const g = this.#requireGrant(a, s);
    if (!g.scopes.includes('cursor')) fail('E_SCOPE', 'grant lacks scope cursor');
    if (!this.#bucket(a, s, 'cursor').take()) fail('E_RATE', 'rate limit exceeded');
    if (p.kind !== 'pointer') fail('E_BAD_ARGS', 'kind must be pointer');
    if (a.streams.size >= this.#maxStreams) fail('E_BUSY', 'too many open streams');
    const ch = this.#allocChannel();
    if (ch === undefined) fail('E_BUSY', 'too many open streams');
    const st: StreamRec = {
      ch,
      agent: a,
      surface: s,
      credit: new CreditWindow(0),
      rate: new TokenBucket(this.#policy.pointerRate, undefined, this.#now),
      ready: false,
      overrun: false,
    };
    this.#streams.set(ch, st);
    a.streams.set(ch, st);
    let r: unknown;
    try {
      r = await s.peer.request('stream.open', { kind: 'pointer', ch }, { ag: a.id });
    } catch (e) {
      this.#dropStream(st, false);
      throw e;
    }
    if (this.#streams.get(ch) !== st) fail('E_GONE', 'stream closed');
    const offered = isObject(r) ? r.credit : undefined;
    const credit = typeof offered === 'number' && Number.isFinite(offered) && offered >= 0 ? offered : PTR_INITIAL_CREDIT;
    st.credit.grant(credit);
    st.ready = true;
    return { ch, credit };
  }

  #streamClose(a: AgentConn, p: Record<string, unknown>): unknown {
    const ch = p.ch;
    if (typeof ch !== 'number' || !Number.isInteger(ch)) fail('E_BAD_ARGS', 'ch must be a channel number');
    const st = this.#streams.get(ch);
    if (!st || st.agent !== a) fail('E_BAD_ARGS', 'unknown stream');
    const overrun = st.overrun;
    this.#dropStream(st, true);
    if (overrun) fail('E_RATE', 'stream closed for exceeding its rate or credit');
    return {};
  }

  #overrun(st: StreamRec): void {
    st.overrun = true;
    if (!st.surface.peer.closed) st.surface.peer.request('stream.close', { ch: st.ch }, { ag: st.agent.id }).catch(noop);
    this.#audit({ kind: 'stream', outcome: 'E_RATE', agent: st.agent.id, surface: st.surface.id, method: 'stream.open' });
  }

  #agentBinary(a: AgentConn, bytes: Uint8Array): void {
    let f: PointerFrame;
    try {
      f = decodePointer(bytes);
    } catch {
      return;
    }
    const st = this.#streams.get(f.ch);
    if (!st || st.agent !== a || st.overrun || !st.ready) return;
    const g = this.#liveGrant(a, st.surface);
    if (!g || !g.scopes.includes('cursor')) {
      this.#dropStream(st, true);
      return;
    }
    const n = f.points.length;
    if (!st.rate.take(n) || !st.credit.consume(n)) {
      this.#overrun(st);
      return;
    }
    if ((f.flags & PTR_FLAG_DROPPABLE) !== 0 && (f.flags & PTR_FLAG_END) === 0 && st.surface.peer.bufferedAmount > DROP_BUFFER_BYTES) {
      // The surface never sees these points, so it will never return their credit: refund it.
      st.credit.grant(n);
      if (n > 0) {
        try {
          a.peer.flow(st.ch, n);
        } catch {
          // ignore
        }
      }
      return;
    }
    try {
      st.surface.peer.sendBinary(bytes);
    } catch {
      // ignore
    }
  }

  // ───────────────────────────── heartbeat ─────────────────────────────

  #tick(): void {
    if (this.#closed) return;
    const now = this.#now();
    const hb = this.#limits.heartbeatMs;
    const conns: Conn[] = [...this.#agents.values(), ...this.#surfaces.values()];
    for (const c of conns) {
      if (c.peer.closed) continue;
      const silent = now - c.peer.lastSeen;
      if (silent > 2.5 * hb) {
        c.peer.bye('E_TIMEOUT', 'heartbeat timeout');
        continue;
      }
      if (silent >= hb && now - c.lastPing >= hb) {
        c.lastPing = now;
        c.peer.ping(hb).catch(noop);
      }
    }
  }

  // ───────────────────────────── audit ─────────────────────────────

  #audit(input: AuditInput, args?: Record<string, unknown>): void {
    const sink = this.#sink;
    if (!sink) return;
    const base: Record<string, unknown> = { seq: ++this.#auditSeq, ts: this.#now() };
    for (const [k, v] of Object.entries(input)) if (v !== undefined) base[k] = v;
    this.#auditTail = this.#auditTail
      .then(async () => {
        if (args !== undefined) {
          try {
            base.args = await sha256(canonicalJson(args));
          } catch {
            base.args = 'invalid';
          }
        }
        base.prev = this.#auditPrev;
        const hash = await auditHash(this.#auditPrev, base as unknown as AuditRecord);
        this.#auditPrev = hash;
        base.hash = hash;
        sink.write(base as unknown as AuditRecord);
      })
      .catch(noop);
  }
}
