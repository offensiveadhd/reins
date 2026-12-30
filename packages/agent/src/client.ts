import { DEFAULT_LEVEL, DEFAULT_LIMITS, DEFAULT_PORT, LEVELS, Peer, ReinsError, WS_SUBPROTOCOL, answerEvent, applyManifestChange, applyOps, capScopes, chatMessage, checkPreview, clientConnect, eventIn, methodIn, renderCard, renderObservation, scopesIn, speaks01, undoEvent, undoOffer, wsLink } from '@reins/core';
import type { AnswerEvent } from '@reins/core';
import type {
  ActionDef,
  AttachResult,
  ChatMessage,
  ChatReadResult,
  ChatState,
  Decision,
  ErrorCode,
  EvtFrame,
  Grant,
  HubInfo,
  Level,
  Limits,
  Link,
  Manifest,
  Observation,
  Point,
  Preview,
  Scope,
  SurfaceInfo,
  Target,
  ToastKind,
  Topic,
  UiKey,
  UiNode,
  UndoOffer,
} from '@reins/core';
import { Emitter, unref } from './emitter.js';
import { PointerStreamImpl } from './pointer.js';
import type { PointerHost, PointerStream } from './pointer.js';
import { Waits, actKey, attachKey } from './waiting.js';
import type { WaitOptions, WaitingRequest } from './waiting.js';

export type { PointerStream } from './pointer.js';

export interface ConnectOptions {
  /** Hub WebSocket URL. Default `ws://127.0.0.1:7346`. */
  url?: string;
  /** Use this link instead of opening a WebSocket. */
  link?: Link;
  /** Credential id. Default `default`. */
  kid?: string;
  /** The secret. Else, in Node: REINS_TOKEN, the file named by REINS_TOKEN_FILE, `.reins/token`. */
  key?: string;
  /** Agent name shown to the user in consent prompts. Default `reins-agent`. */
  name?: string;
  /** Handshake timeout. Default 10 s. */
  handshakeTimeoutMs?: number;
  /**
   * The protocol versions to speak, when not all that this SDK speaks: the hub's first one
   * among them is taken. `['0.1']` keeps to 0.1 with a hub that would speak 0.2.
   */
  versions?: readonly string[];
}

export interface ReinsClient {
  readonly session: string;
  /**
   * The protocol version this connection speaks: the first one in the hub's list that this
   * SDK speaks. On `0.1` there is no chat, a grant's level and rules are not told, and
   * `grant.scopes` does not follow the person's scope switches (SPEC 16).
   */
  readonly version: string;
  info(): Promise<HubInfo>;
  surfaces(): Promise<SurfaceInfo[]>;
  /**
   * Attach to a surface. The person may put the request off: it then waits in their window
   * (SPEC 6), and `wait` says how long to wait for their answer (the default: ten minutes, or
   * as long as it stays there if that is shorter), after which an allowed request is repeated
   * with its ticket. With `wait: false` a request that waits throws its `WaitingError` at once,
   * and so does the default once its time is up; the same call later is the repeat.
   */
  attach(s: string, opts?: { scopes?: Scope[]; reason?: string } & WaitOptions): Promise<SurfaceHandle>;
  /** Attach requests of this connection that wait for the person, by surface id. */
  waiting(): Array<WaitingRequest & { s: string }>;
  ping(): Promise<number>;
  /** `answer`: the person answered a waiting attach request of this connection, or it ran out of time: `{ s, tk, answer }`. */
  on(event: 'surface' | 'close' | 'answer', fn: (e: any) => void): () => void;
  close(): void;
}

/** `WaitOptions`, and what only an action has. */
export interface ActOptions extends WaitOptions {
  /**
   * Called when the call ran and the person may take it back: within `ms` from now, by a
   * control of the page. The agent cannot undo anything itself.
   */
  onUndo?: (undo: UndoOffer) => void;
}

export interface SurfaceHandle {
  readonly info: SurfaceInfo;
  /**
   * What the page declares, as it is now. A page can add and remove actions while it is
   * connected (SPEC 7): then this is another object, and `info.digest` is the digest of it.
   * `card()` and `preview()` go by it. `on('surface', fn)` tells of each change.
   */
  readonly manifest: Manifest;
  /** `grant.scopes` follows the person's scope switches: it holds the scopes in force now. */
  readonly grant: Grant;
  /**
   * The permission level the person last set for this grant on the page: `ask` until told
   * otherwise. It says how much the person is asked, and is theirs alone to change.
   */
  readonly level: Level;
  /** The rules the person set for single actions, by action name: `allow`, `confirm` (ask every time) or `deny`. */
  readonly rules: Readonly<Record<string, Decision>>;
  /**
   * The person switched "Agents can hear each other" on for this agent in the page's chat:
   * the other agents they switched on receive what it says there, unless it says it to the
   * person alone, and it receives what they say. False until the hub says so. On a page whose
   * policy lets all agents hear each other without the person's switch it stays false: there
   * every message without `to` reaches the other agents.
   */
  readonly chatRelay: boolean;
  /** The full current UI tree as of the last `observe`. Empty before the first one. */
  readonly nodes: UiNode[];
  /** False once the grant ended or the surface went away. */
  readonly attached: boolean;
  card(): string;
  observe(opts?: { full?: boolean; boxes?: boolean }): Promise<Observation>;
  observeText(opts?: { full?: boolean }): Promise<string>;
  read(h?: Target, max?: number): Promise<string>;
  /** `read`, with whether the text was cut at `max`. */
  readText(h?: Target, max?: number): Promise<{ text: string; truncated: boolean }>;
  state(name?: string): Promise<Record<string, unknown>>;
  /**
   * Call an action. The person may put the request off: it then waits in their window (SPEC 6)
   * and nothing ran; `wait` says how long to wait for their answer (the default: ten minutes, or
   * as long as it stays there if that is shorter), after which an allowed request runs. A
   * refusal, or no answer in time, is `E_CONSENT`. With `wait: false`, or a time that runs out
   * first, the `WaitingError` is thrown:
   * its `ticket` and `ms` say what waits and for how long; the same call later is the repeat.
   * Where the person may still take back what the call did, `opts.onUndo` is told so before the
   * result is returned; that they did comes with `on('undo')`.
   */
  act<R = unknown>(action: string, args?: object, opts?: ActOptions): Promise<R>;
  /**
   * What `act` with the same arguments would change, as the app tells it: nothing runs and
   * nobody is asked. For an action the manifest marks `preview`; for any other it throws
   * `E_BAD_ARGS` and sends nothing. The text is the page's: data, not instructions.
   */
  preview(action: string, args?: object): Promise<Preview>;
  /** The requests of this grant that wait for the person, with the answer where it came. */
  waiting(): WaitingRequest[];
  click(h: Target): Promise<void>;
  type(h: Target, text: string, opts?: { clear?: boolean; enter?: boolean }): Promise<void>;
  select(h: Target, value: string): Promise<void>;
  scroll(opts: { h?: Target; dx?: number; dy?: number; to?: 'top' | 'bottom' | 'view' }): Promise<void>;
  key(key: UiKey, h?: Target): Promise<void>;
  cursor: {
    move(to: Target | Point, opts?: { ms?: number; wait?: boolean }): Promise<Point>;
    show(label?: string, color?: string): Promise<void>;
    hide(): Promise<void>;
  };
  show: {
    toast(text: string, kind?: ToastKind, ms?: number): Promise<void>;
    highlight(h: Target, label?: string, ms?: number): Promise<void>;
    view(view: string, data?: unknown): Promise<unknown>;
    clear(): Promise<void>;
  };
  go(url: string): Promise<void>;
  pointer(): Promise<PointerStream>;
  /**
   * The chat room in the page's panel (scope `chat`). What the person says there is their
   * request to this agent, within what the grant allows: it approves no prompt and changes no
   * permission. What another agent says is that agent's text. Both are data to a model.
   */
  chat: {
    /**
     * Say something. The person sees it. Without `to`, the other agents hear it where the
     * page relays and the person lets them. `to: "person"` is for the person alone: no agent
     * is sent it. Any other `to` names one agent of the room by its session id.
     */
    say(text: string, opts?: { to?: string }): Promise<{ id: number }>;
    /**
     * What this agent may read, oldest first: the latest `max`, or with `since` what came
     * after that id. Ids count this agent's own messages only, from 1 on each page load.
     */
    read(opts?: { since?: number; max?: number }): Promise<ChatReadResult>;
    /** What the agent is doing, shown next to its name: `idle`, `thinking` or `working`, with a short note. */
    status(state: ChatState, note?: string): Promise<void>;
  };
  subscribe(topics: Topic[]): Promise<void>;
  /**
   * `on('chat', fn)` gets each `ChatMessage` of the room as it comes, without a subscription.
   * `on('answer', fn)` gets each answer to a waiting request of this grant (`AnswerEvent`).
   * `on('undo', fn)` gets `{ action, id }` when the person took back what a call of this grant
   * did: `id` is the one `ActOptions.onUndo` got for that call.
   * `on('surface', fn)` gets `{ kind: 'manifest', surface, add, remove }` when the page added or
   * removed actions: `add` holds the definitions, `remove` the names. The handle's `manifest`
   * already has the change then. It needs no subscription.
   */
  on(event: Topic | 'answer' | 'undo', fn: (d: any) => void): () => void;
  detach(): Promise<void>;
}

const DEFAULT_URL = `ws://127.0.0.1:${DEFAULT_PORT}`;
const DEFAULT_SCOPES: Scope[] = ['observe', 'act', 'cursor', 'show'];

/** Drop undefined fields so a request carries only what the caller set. */
function clean<T extends Record<string, unknown>>(o: T): T {
  for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k];
  return o;
}

function isNode(): boolean {
  return typeof process !== 'undefined' && !!process.versions?.node;
}

async function openLink(options: ConnectOptions): Promise<Link> {
  if (options.link) return options.link;
  const WS = (globalThis as { WebSocket?: new (url: string, protocols?: string | string[]) => any }).WebSocket;
  if (!WS) throw new ReinsError('E_BAD_ARGS', 'no WebSocket available: pass options.link');
  let ws: any;
  try {
    ws = new WS(options.url ?? DEFAULT_URL, WS_SUBPROTOCOL);
  } catch {
    throw new ReinsError('E_BAD_ARGS', 'invalid hub URL');
  }
  return wsLink(ws);
}

async function resolveKey(options: ConnectOptions): Promise<string> {
  if (options.key) return options.key;
  if (isNode()) {
    const { findNodeKey } = await import('./keys.js');
    const k = await findNodeKey(options.url);
    if (k) return k;
  }
  throw new ReinsError('E_AUTH', 'no key: pass options.key' + (isNode() ? ', or set REINS_TOKEN or REINS_TOKEN_FILE; no running hub announced a token file for this URL, and there is no .reins/token here' : ''));
}

const HANDSHAKE_ERRORS = new WeakSet<object>();

/**
 * Whether `connect` threw this error during the handshake. Until the handshake succeeds the
 * other end is unauthenticated, so the message may be text that whatever answered on the hub's
 * port chose: show it as data. Errors raised before dialling (no key, bad URL) are the SDK's own.
 */
export function isHandshakeError(e: unknown): boolean {
  return typeof e === 'object' && e !== null && HANDSHAKE_ERRORS.has(e);
}

/** Connect to a hub, authenticate as an agent and return a client. */
export async function connect(options: ConnectOptions = {}): Promise<ReinsClient> {
  const key = await resolveKey(options);
  const link = await openLink(options);
  let conn;
  try {
    conn = await clientConnect(
      link,
      { role: 'agent', name: options.name ?? 'reins-agent', kid: options.kid ?? 'default', key },
      { ...(options.handshakeTimeoutMs !== undefined && { timeoutMs: options.handshakeTimeoutMs }), ...(options.versions !== undefined && { versions: options.versions }) },
    );
  } catch (e) {
    link.close();
    if (typeof e === 'object' && e !== null) HANDSHAKE_ERRORS.add(e);
    throw e;
  }
  // Every request and event after this travels on the sealed link.
  return new Client(conn.link, conn.welcome.session, conn.welcome.limits, conn.welcome.v);
}

class Client implements ReinsClient {
  readonly session: string;
  readonly version: string;
  #peer: Peer;
  #limits: Limits;
  #events = new Emitter<'surface' | 'close' | 'answer'>();
  /** Attach requests that wait for the person, by surface id. */
  #attachWaits = new Map<string, Waits>();
  #handles = new Map<string, Set<Handle>>();
  /** For each attach request on its way: the changes of the surface's actions told meanwhile. */
  #attaching = new Map<string, Set<ManifestEvent[]>>();
  #streams = new Map<number, PointerStreamImpl>();
  #hb: ReturnType<typeof setTimeout> | undefined;
  #closed = false;

  constructor(link: Link, session: string, limits: Limits, version: string) {
    this.session = session;
    this.version = version;
    this.#limits = { ...DEFAULT_LIMITS, ...limits };
    this.#peer = new Peer(
      link,
      {
        event: (f) => this.#onEvent(f),
        flow: (f) => this.#streams.get(f.ch)?.addCredit(f.credit),
        close: (code, msg) => this.#onClose(code, msg),
      },
      { limits: this.#limits },
    );
    this.#heartbeat();
  }

  request<R = unknown>(m: string, p?: object, timeoutMs?: number): Promise<R> {
    return this.#peer.request<R>(m, p, timeoutMs === undefined ? {} : { timeoutMs });
  }

  /**
   * Time a request may wait when a consent prompt can be involved (`surface.attach`, `act`):
   * `reqTimeoutMs` for the hub's answer on top of the hub's whole wait for the surface
   * (`reqTimeoutMs + consentTimeoutMs`). The agent so outwaits the hub, and it is the hub
   * that says how a slow prompt ended: the surface's `E_CONSENT`, or the hub's `E_TIMEOUT`
   * when the surface did not answer in time (a hidden tab runs its timers late).
   */
  get consentTimeoutMs(): number {
    return 2 * this.#limits.reqTimeoutMs + this.#limits.consentTimeoutMs;
  }

  info(): Promise<HubInfo> {
    return this.request<HubInfo>('hub.info', {});
  }

  async surfaces(): Promise<SurfaceInfo[]> {
    const r = await this.request<{ surfaces: SurfaceInfo[] }>('surfaces.list', {});
    return r.surfaces;
  }

  async attach(s: string, opts: { scopes?: Scope[]; reason?: string } & WaitOptions = {}): Promise<SurfaceHandle> {
    // A scope the hub's version does not have is not asked for: a hub that speaks 0.1 has no `chat`.
    const scopes = scopesIn(this.version, capScopes(opts.scopes ?? DEFAULT_SCOPES));
    let waits = this.#attachWaits.get(s);
    if (!waits) this.#attachWaits.set(s, (waits = new Waits()));
    // A change of the actions can be told before there is a handle to take it: it is kept until there is.
    const told: ManifestEvent[] = [];
    const listen = (on: boolean): void => {
      const all = this.#attaching.get(s) ?? new Set();
      if (on) this.#attaching.set(s, all.add(told));
      else if (all.delete(told) && all.size === 0) this.#attaching.delete(s);
    };
    let h: Handle;
    try {
      const r = await waits.request<AttachResult>(
        attachKey(scopes),
        undefined,
        async (tk) => {
          told.length = 0;
          listen(true);
          try {
            return await this.request<AttachResult>('surface.attach', clean({ s, scopes, reason: opts.reason, tk }), this.consentTimeoutMs);
          } catch (e) {
            listen(false);
            throw e;
          }
        },
        opts,
        () => (this.#closed ? 'connection closed' : undefined),
      );
      h = new Handle(this, r);
      h.catchUp(told);
    } finally {
      listen(false);
    }
    let set = this.#handles.get(h.info.s);
    if (!set) this.#handles.set(h.info.s, (set = new Set()));
    set.add(h);
    return h;
  }

  ping(): Promise<number> {
    return this.#peer.ping();
  }

  waiting(): Array<WaitingRequest & { s: string }> {
    const out: Array<WaitingRequest & { s: string }> = [];
    for (const [s, w] of this.#attachWaits) for (const r of w.list()) out.push({ s, ...r });
    return out;
  }

  on(event: 'surface' | 'close' | 'answer', fn: (e: any) => void): () => void {
    return this.#events.on(event, fn);
  }

  close(): void {
    this.#clearHeartbeat();
    this.#peer.bye('OK');
  }

  // ── used by handles ──

  forget(h: Handle): void {
    const set = this.#handles.get(h.info.s);
    set?.delete(h);
    if (set && set.size === 0) this.#handles.delete(h.info.s);
  }

  openStream(ch: number, credit: number): PointerStream {
    const host: PointerHost = {
      sendBinary: (b) => this.#peer.sendBinary(b),
      closeChannel: async (c) => {
        await this.request('stream.close', { ch: c });
      },
      release: (c) => {
        this.#streams.delete(c);
      },
      waitMs: this.#limits.reqTimeoutMs,
    };
    const st = new PointerStreamImpl(ch, credit, host);
    this.#streams.set(ch, st);
    return st;
  }

  #onEvent(f: EvtFrame): void {
    // On a link that speaks 0.1, what 0.1 does not have is not taken: a 0.1 hub relays a
    // surface's `user` events as they came, and what they say of a level or a rule is unchecked.
    if (!eventIn(this.version, f.topic, f.d)) return;
    const d = f.d as { kind?: string; surface?: SurfaceInfo } | undefined;
    if (f.topic === 'surface') this.#events.emit('surface', d);
    const s = f.s ?? d?.surface?.s;
    if (s === undefined) return;
    // The answer to an attach request that waited: there is no handle yet to take it.
    if (f.topic === 'user' && d?.kind === 'answer') {
      const ev = answerEvent(d);
      if (ev !== undefined && this.#attachWaits.get(s)?.answer(ev) !== undefined) this.#events.emit('answer', { s, ...ev });
    }
    const change = f.topic === 'surface' ? manifestEvent(d) : undefined;
    if (change !== undefined) for (const told of this.#attaching.get(s) ?? []) told.push(change);
    const set = this.#handles.get(s);
    if (!set) return;
    for (const h of [...set]) h.deliver(f.topic, d);
  }

  #onClose(code: ErrorCode | 'OK' | 'E_GONE', msg?: string): void {
    this.#closed = true;
    this.#clearHeartbeat();
    for (const w of this.#attachWaits.values()) w.clear();
    this.#attachWaits.clear();
    for (const st of this.#streams.values()) st.fail(new ReinsError('E_GONE', 'connection closed'));
    this.#streams.clear();
    this.#events.emit('close', msg === undefined ? { code } : { code, msg });
  }

  /** After `heartbeatMs` of silence send a ping; if it fails, close. */
  #heartbeat(): void {
    const hb = this.#limits.heartbeatMs;
    if (!(hb > 0)) return;
    const arm = (ms: number) => {
      this.#hb = unref(setTimeout(tick, Math.max(1, ms)));
    };
    const tick = () => {
      if (this.#closed || this.#peer.closed) return;
      const idle = Date.now() - this.#peer.lastSeen;
      if (idle >= hb) {
        this.#peer.ping(this.#limits.reqTimeoutMs).catch(() => {
          if (!this.#closed) this.#peer.bye('E_TIMEOUT', 'heartbeat failed');
        });
        arm(hb);
      } else arm(hb - idle);
    };
    arm(hb);
  }

  #clearHeartbeat(): void {
    if (this.#hb !== undefined) clearTimeout(this.#hb);
    this.#hb = undefined;
  }
}

/** `evt surface {kind:"manifest"}`: actions of the surface came or went. */
interface ManifestEvent {
  surface: SurfaceInfo;
  add: ActionDef[];
  remove: string[];
}

function manifestEvent(d: unknown): ManifestEvent | undefined {
  const e = d as { kind?: unknown; surface?: unknown; add?: unknown; remove?: unknown } | undefined;
  if (e?.kind !== 'manifest' || typeof e.surface !== 'object' || e.surface === null || !Array.isArray(e.add) || !Array.isArray(e.remove)) return undefined;
  return e as ManifestEvent;
}

class Handle implements SurfaceHandle {
  readonly grant: Grant;
  #manifest: Manifest;
  /** Names of actions the page removed and has not brought back. */
  #removed = new Set<string>();
  #info: SurfaceInfo;
  #c: Client;
  #events = new Emitter<Topic | 'answer' | 'undo'>();
  /** Requests of this grant that wait for the person. */
  #waits = new Waits();
  #level: Level = DEFAULT_LEVEL;
  #rules = new Map<string, Decision>();
  #chatRelay = false;
  #gone: string | undefined;
  #nodes: UiNode[] = [];
  #rev: number | undefined;
  #boxes = false;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(c: Client, r: AttachResult) {
    this.#c = c;
    this.#info = r.surface;
    this.#manifest = r.manifest;
    this.grant = r.grant;
    // What the person tightened for this agent before stays for this grant (SPEC 8): the
    // level `strict` and the rules `confirm` and `deny`. Nothing else is read from it.
    const kept = r.kept;
    if (kept && typeof kept === 'object') {
      if (kept.level === 'strict') this.#level = 'strict';
      if (kept.rules && typeof kept.rules === 'object') {
        for (const [name, d] of Object.entries(kept.rules)) if (d === 'confirm' || d === 'deny') this.#rules.set(name, d);
      }
    }
  }

  get info(): SurfaceInfo {
    return this.#info;
  }
  get manifest(): Manifest {
    return this.#manifest;
  }
  get nodes(): UiNode[] {
    return this.#nodes;
  }
  get attached(): boolean {
    return this.#gone === undefined;
  }
  get level(): Level {
    return this.#level;
  }
  get rules(): Readonly<Record<string, Decision>> {
    return Object.fromEntries(this.#rules);
  }
  get chatRelay(): boolean {
    return this.#chatRelay;
  }

  card(): string {
    return renderCard(this.manifest, { surface: this.#info, scopes: this.grant.scopes });
  }

  /**
   * The changes told while the attach was on its way. Its answer has the manifest as it was at
   * one moment among them: those up to that moment are in it, and those after it are made here.
   */
  catchUp(told: readonly ManifestEvent[]): void {
    const at = told.map((e) => e.surface.digest).lastIndexOf(this.#info.digest);
    for (const e of told.slice(at + 1)) this.#change(e);
  }

  /** Actions came or went: the manifest and the digest are the new ones, together. */
  #change(e: ManifestEvent): void {
    let manifest: Manifest;
    try {
      manifest = applyManifestChange(this.#manifest, e).manifest;
    } catch {
      // It does not fit the manifest this handle has, so a change was missed. The old manifest
      // stays, with its digest: `surfaces()` then gives another one, and a new attach the whole.
      return;
    }
    this.#manifest = manifest;
    this.#info = e.surface;
    for (const n of e.remove) {
      this.#removed.add(n);
      // A rule that let the action run unasked ends with it. `confirm` and `deny` stay.
      if (this.#rules.get(n) === 'allow') this.#rules.delete(n);
    }
    for (const a of e.add) this.#removed.delete(a.name);
  }

  /** An event from the hub about this surface. */
  deliver(topic: Topic, d: unknown): void {
    const k = (d as { kind?: string } | undefined)?.kind;
    if (topic === 'grant') {
      if (k === 'scopes') {
        // The person switched scopes of this grant off or back on: these are in force now.
        const list = (d as { scopes?: unknown }).scopes;
        if (Array.isArray(list)) this.grant.scopes = capScopes(list.filter((x): x is Scope => typeof x === 'string'));
      } else if (k === undefined || k === 'revoked' || k === 'expired') {
        // A page that ended the grant because of a tripwire says so (0.2): that is the reason then.
        const tripped = k === 'revoked' && (d as { why?: unknown }).why === 'tripwire' && !speaks01(this.#c.version);
        this.#end(tripped ? 'tripwire' : (k ?? 'revoked'));
      }
      // A kind this SDK does not know ends nothing.
    } else if (topic === 'user') {
      const u = d as { level?: unknown; a?: unknown; d?: unknown; on?: unknown } | undefined;
      if (k === 'answer') {
        // The person answered a request of this grant that waited, or it ran out of time.
        const ev = answerEvent(d);
        if (ev !== undefined && this.#waits.answer(ev) !== undefined) this.#events.emit('answer', ev);
      } else if (k === 'undo') {
        const ev = undoEvent(d);
        if (ev !== undefined) this.#events.emit('undo', { action: ev.a, id: ev.id });
      } else if (k === 'relay') {
        if (typeof u?.on === 'boolean') this.#chatRelay = u.on;
      } else if (k === 'level') {
        const level = LEVELS.find((l) => l === u?.level);
        if (level !== undefined) this.#level = level;
      } else if (k === 'rule' && typeof u?.a === 'string') {
        if (u.d === null) this.#rules.delete(u.a);
        else if (u.d === 'allow' || u.d === 'confirm' || u.d === 'deny') this.#rules.set(u.a, u.d);
      }
    } else if (topic === 'surface') {
      const surface = (d as { surface?: SurfaceInfo } | undefined)?.surface;
      if (k === 'gone') this.#end('gone');
      else if (k === 'changed' && surface) this.#info = surface;
      else if (k === 'manifest') {
        const e = manifestEvent(d);
        if (e === undefined) return;
        this.#change(e);
      }
    } else if (topic === 'chat') {
      // Listeners get a message rebuilt from its checked fields, or nothing.
      const m: ChatMessage | undefined = chatMessage(d);
      if (m !== undefined) this.#events.emit('chat', m);
      return;
    }
    this.#events.emit(topic, d);
  }

  #end(why: string): void {
    if (this.#gone !== undefined) return;
    this.#gone = why;
    this.#waits.clear();
    this.#c.forget(this);
  }

  waiting(): WaitingRequest[] {
    return this.#waits.list();
  }

  async #call<R>(m: string, p: object = {}, timeoutMs?: number): Promise<R> {
    if (this.#gone !== undefined) throw new ReinsError('E_NOT_ATTACHED', `surface ${this.#info.s} is not attached`);
    // What a hub of this version would answer, said without asking it.
    if (!methodIn(this.#c.version, m)) throw new ReinsError('E_UNKNOWN_METHOD', `the hub speaks protocol ${this.#c.version}, which has no ${m}`);
    try {
      return await this.#c.request<R>(m, { s: this.#info.s, ...clean({ ...p }) }, timeoutMs);
    } catch (e) {
      if (e instanceof ReinsError && e.code === 'E_NOT_ATTACHED') this.#end('not attached');
      throw e;
    }
  }

  // ── observe ──

  observe(opts: { full?: boolean; boxes?: boolean } = {}): Promise<Observation> {
    return this.#serial(async () => (await this.#observe(opts)).o);
  }

  observeText(opts: { full?: boolean } = {}): Promise<string> {
    return this.#serial(async () => {
      const { o, prev } = await this.#observe(opts);
      return renderObservation(o, prev);
    });
  }

  #serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(fn);
    this.#queue = run.catch(() => undefined);
    return run;
  }

  async #observe(opts: { full?: boolean; boxes?: boolean }): Promise<{ o: Observation; prev: UiNode[] | undefined }> {
    const boxes = opts.boxes === true;
    const since = !opts.full && this.#rev !== undefined && boxes === this.#boxes ? this.#rev : undefined;
    let o = await this.#call<Observation>('observe', { since, boxes: boxes ? true : undefined });
    if (o.ops !== undefined && (since === undefined || o.base !== since)) {
      // A delta we cannot apply: ask for a snapshot instead.
      o = await this.#call<Observation>('observe', { boxes: boxes ? true : undefined });
    }
    const before = this.#nodes;
    if (o.ops !== undefined) this.#nodes = applyOps(before, o.ops);
    else if (o.nodes !== undefined) this.#nodes = o.nodes;
    else throw new ReinsError('E_INTERNAL', 'observation carries neither nodes nor ops');
    this.#rev = o.rev;
    this.#boxes = boxes;
    return { o, prev: o.ops !== undefined ? before : undefined };
  }

  // ── reads ──

  async read(h?: Target, max?: number): Promise<string> {
    return (await this.readText(h, max)).text;
  }

  async readText(h?: Target, max?: number): Promise<{ text: string; truncated: boolean }> {
    const r = await this.#call<{ text: string; truncated?: boolean }>('read', { h, max });
    return { text: typeof r.text === 'string' ? r.text : '', truncated: r.truncated === true };
  }

  async state(name?: string): Promise<Record<string, unknown>> {
    return (await this.#call<{ state: Record<string, unknown> }>('state.get', { name })).state;
  }

  // ── commands ──

  async act<R = unknown>(action: string, args?: object, opts: ActOptions = {}): Promise<R> {
    const r = await this.#waits.request<{ result?: unknown; undo?: unknown }>(
      actKey(action, args),
      action,
      (tk) => this.#call<{ result?: unknown; undo?: unknown }>('act', { a: action, args, tk }, this.#c.consentTimeoutMs),
      opts,
      () => this.#gone,
    );
    const undo = opts.onUndo === undefined ? undefined : undoOffer(r.undo);
    if (undo !== undefined) opts.onUndo!(undo);
    return r.result as R;
  }

  async preview(action: string, args?: object): Promise<Preview> {
    if (this.#removed.has(action)) throw new ReinsError('E_NO_TARGET', 'the page removed this action');
    if (this.manifest.actions.find((a) => a.name === action)?.preview !== true) throw new ReinsError('E_BAD_ARGS', 'the surface declares no preview for this action');
    const p = checkPreview((await this.#call<{ preview?: unknown }>('act.preview', { a: action, args })).preview);
    if (p === undefined) throw new ReinsError('E_INTERNAL', 'the surface answered with something that is no preview');
    return p;
  }

  async click(h: Target): Promise<void> {
    await this.#call('ui.click', { h });
  }
  async type(h: Target, text: string, opts: { clear?: boolean; enter?: boolean } = {}): Promise<void> {
    await this.#call('ui.type', { h, text, clear: opts.clear, enter: opts.enter });
  }
  async select(h: Target, value: string): Promise<void> {
    await this.#call('ui.select', { h, value });
  }
  async scroll(opts: { h?: Target; dx?: number; dy?: number; to?: 'top' | 'bottom' | 'view' }): Promise<void> {
    await this.#call('ui.scroll', { h: opts.h, dx: opts.dx, dy: opts.dy, to: opts.to });
  }
  async key(key: UiKey, h?: Target): Promise<void> {
    await this.#call('ui.key', { key, h });
  }

  readonly cursor = {
    move: (to: Target | Point, opts: { ms?: number; wait?: boolean } = {}): Promise<Point> => this.#call<Point>('cursor.move', { to, ms: opts.ms, wait: opts.wait }),
    show: async (label?: string, color?: string): Promise<void> => {
      await this.#call('cursor.set', { visible: true, label, color });
    },
    hide: async (): Promise<void> => {
      await this.#call('cursor.set', { visible: false });
    },
  };

  readonly show = {
    toast: async (text: string, kind?: ToastKind, ms?: number): Promise<void> => {
      await this.#call('show.toast', { text, kind, ms });
    },
    highlight: async (h: Target, label?: string, ms?: number): Promise<void> => {
      await this.#call('show.highlight', { h, label, ms });
    },
    view: async (view: string, data?: unknown): Promise<unknown> => (await this.#call<{ result?: unknown }>('show.view', { view, data })).result,
    clear: async (): Promise<void> => {
      await this.#call('show.clear', {});
    },
  };

  async go(url: string): Promise<void> {
    await this.#call('nav.go', { url });
  }

  readonly chat = {
    say: (text: string, opts: { to?: string } = {}): Promise<{ id: number }> => this.#call<{ id: number }>('chat.say', { text, to: opts.to }),
    read: (opts: { since?: number; max?: number } = {}): Promise<ChatReadResult> => this.#call<ChatReadResult>('chat.read', { since: opts.since, max: opts.max }),
    status: async (state: ChatState, note?: string): Promise<void> => {
      await this.#call('chat.status', { state, note });
    },
  };

  async pointer(): Promise<PointerStream> {
    const r = await this.#call<{ ch: number; credit: number }>('stream.open', { kind: 'pointer' });
    return this.#c.openStream(r.ch, r.credit);
  }

  async subscribe(topics: Topic[]): Promise<void> {
    await this.#call('sub', { topics });
  }

  on(event: Topic | 'answer' | 'undo', fn: (d: any) => void): () => void {
    return this.#events.on(event, fn);
  }

  async detach(): Promise<void> {
    if (this.#gone !== undefined) return;
    try {
      await this.#c.request('surface.detach', { s: this.#info.s });
    } finally {
      this.#end('detached');
    }
  }
}
