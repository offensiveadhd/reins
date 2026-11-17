/**
 * Reins protocol v0.1: the wire contract.
 *
 * This file is the single source of truth for frames, methods, errors and the data
 * shapes shared by the hub, the driver and the agent SDK. docs/SPEC.md describes the
 * behaviour behind these shapes. If the two ever disagree, fix both in one change.
 *
 * Types and constants only. No logic lives here.
 */

// ───────────────────────────── versions and constants ─────────────────────────────

export const PROTOCOL_VERSION = '0.1';
export const SUPPORTED_VERSIONS: readonly string[] = ['0.1'];
/** WebSocket subprotocol every peer must request and the hub must select. */
export const WS_SUBPROTOCOL = 'reins.v1';
/** Default hub port on loopback ("REIN" on a phone keypad). */
export const DEFAULT_PORT = 7346;

export type Role = 'agent' | 'surface';

// ───────────────────────────── scopes, risk, decisions ─────────────────────────────

/** Canonical order. Scope lists on the wire are always sorted in this order. */
export const SCOPES = ['observe', 'act', 'ui', 'cursor', 'show', 'nav'] as const;
export type Scope = (typeof SCOPES)[number];

/** Risk tier an app assigns to each of its actions. */
export type Risk = 'safe' | 'sensitive' | 'dangerous';
/** Outcome of a policy check. Strictness order: allow < confirm < deny. */
export type Decision = 'allow' | 'confirm' | 'deny';

// ───────────────────────────── errors ─────────────────────────────

export const ERROR_CODES = [
  'E_BAD_FRAME', // malformed frame, unknown frame type, protocol violation
  'E_VERSION', // no protocol version in common
  'E_AUTH', // missing or wrong proof
  'E_ORIGIN', // origin not allowed for this role
  'E_TOO_LARGE', // frame, manifest or result over a size limit
  'E_UNKNOWN_METHOD',
  'E_BAD_ARGS', // params fail validation
  'E_NO_SURFACE', // unknown surface id
  'E_NOT_ATTACHED', // no live grant for this surface
  'E_SCOPE', // grant lacks the scope this method needs
  'E_DENIED', // policy says no
  'E_CONSENT', // a human declined, or the consent prompt timed out
  'E_PAUSED', // the human paused agent control
  'E_RATE', // rate limit hit
  'E_NO_TARGET', // handle does not resolve to a live, exposed element
  'E_TIMEOUT', // the other side did not answer in time
  'E_GONE', // surface or agent disconnected mid-request
  'E_BUSY', // too many sessions, surfaces or streams
  'E_INTERNAL', // unexpected failure; the message never carries internals
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

export interface WireError {
  code: ErrorCode;
  /** Short, human-readable, safe to show to a model. Never a stack trace. */
  msg: string;
  data?: unknown;
}

export class ReinsError extends Error {
  readonly code: ErrorCode;
  readonly data?: unknown;
  constructor(code: ErrorCode, msg: string, data?: unknown) {
    super(msg);
    this.name = 'ReinsError';
    this.code = code;
    this.data = data;
  }
  toWire(): WireError {
    return this.data === undefined ? { code: this.code, msg: this.message } : { code: this.code, msg: this.message, data: this.data };
  }
}

// ───────────────────────────── limits ─────────────────────────────

export interface Limits {
  /** Max UTF-8 bytes of one text frame. */
  maxText: number;
  /** Max bytes of one binary frame. */
  maxBinary: number;
  /** Idle interval after which a side sends `ping`. A peer silent for 2.5x this is dropped. */
  heartbeatMs: number;
  /** Default time to wait for a `res`. */
  reqTimeoutMs: number;
  /** Extra time the hub allows a request that is waiting on a human consent prompt. */
  consentTimeoutMs: number;
}

export const DEFAULT_LIMITS: Limits = {
  maxText: 262_144,
  maxBinary: 16_384,
  heartbeatMs: 15_000,
  reqTimeoutMs: 15_000,
  consentTimeoutMs: 60_000,
};

export const MAX_MANIFEST_BYTES = 65_536;
export const MAX_ACTIONS = 256;
export const MAX_VIEWS = 64;
export const MAX_RESULT_BYTES = 32_768;
export const MAX_NAME_CHARS = 120;
export const MAX_VALUE_CHARS = 200;
/** Action, view and state names: dot-separated lowercase identifiers, at most 64 chars. */
export const NAME_PATTERN = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$/;
/** The only colour syntax an agent may send (cursor colour). */
export const COLOR_PATTERN = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

// ───────────────────────────── manifest ─────────────────────────────

/**
 * Schema-lite: the subset of JSON Schema used for action and view params.
 * Objects reject properties that are not declared.
 */
export type Schema =
  | { type: 'string'; description?: string; enum?: string[]; minLength?: number; maxLength?: number; pattern?: string }
  | { type: 'number' | 'integer'; description?: string; minimum?: number; maximum?: number }
  | { type: 'boolean'; description?: string }
  | { type: 'array'; description?: string; items: Schema; minItems?: number; maxItems?: number }
  | { type: 'object'; description?: string; properties: Record<string, Schema>; required?: string[] };

export interface AppInfo {
  /** Stable app id, matches NAME_PATTERN with `-` also allowed, e.g. `brew-kiosk`. Used as `kid` for surface keys. */
  id: string;
  name: string;
  version?: string;
  description?: string;
}

export interface ActionDef {
  name: string;
  description: string;
  /** Always an object schema when present. */
  params?: Schema;
  risk: Risk;
  /** One line describing the result, for the prompt card. */
  returns?: string;
}

export interface ViewDef {
  name: string;
  description: string;
  params?: Schema;
}

export interface StateDef {
  name: string;
  description?: string;
}

export type PolicyProfile = 'open' | 'guarded' | 'kiosk';
/** Which elements the UI tree exposes. Strictness order: auto < annotated < none. */
export type Exposure = 'auto' | 'annotated' | 'none';

/** What a surface tells the hub and agents about itself. Sent in `hello`. */
export interface Manifest {
  /** Protocol version the manifest was written for. */
  reins: string;
  app: AppInfo;
  actions: ActionDef[];
  views: ViewDef[];
  state: StateDef[];
  exposure: Exposure;
  /** Policy profile the surface runs, advertised so agents know what to expect. */
  profile: PolicyProfile;
}

// ───────────────────────────── policy ─────────────────────────────

export interface Policy {
  profile: PolicyProfile;
  /** Ceiling on the scopes a grant may carry. */
  scopes: Scope[];
  /** How an attach request is decided. */
  attach: Decision;
  /** Decision per risk tier. */
  risk: Record<Risk, Decision>;
  /** Per-action overrides. Key is an exact action name or a prefix ending in `.*`. Exact beats prefix, longer prefix beats shorter. */
  actions: Record<string, Decision>;
  exposure: Exposure;
  /** May `ui.type` write into private fields (passwords, card numbers, one-time codes). */
  privateInput: boolean;
  /** May `cursor.move` take raw viewport coordinates. `ui.*` never takes coordinates. */
  coordinates: boolean;
  /**
   * May the driver run in a page that sits inside a frame. The page around a frame decides
   * what the person sees of it, and can cover the consent prompt and the indicator, so every
   * profile says no. Set it only for a page that controls who may embed it.
   */
  framed: boolean;
  /** Same-origin path prefixes `nav.go` may open. Empty means navigation is off. */
  nav: string[];
  /** Max requests per second, per agent per surface, by scope. Enforced by the hub. */
  rates: Record<Scope, number>;
  /** Max pointer-stream points per second. Enforced by the hub. */
  pointerRate: number;
  /** Grant lifetime. */
  ttlMs: number;
  /** A grant with no request for this long expires. */
  idleMs: number;
  human: {
    /** After real user input, input-synthesising commands wait this long. 0 turns yielding off. */
    yieldMs: number;
    /** Show a Pause control. */
    pause: boolean;
    /** Show a Stop control that revokes the grant. */
    stop: boolean;
  };
  consent: {
    /** A prompt nobody answers is a refusal after this long. */
    timeoutMs: number;
    /** `session`: an approved action is not asked again under the same grant. */
    remember: 'never' | 'session';
  };
}

/** A profile name, or a profile plus overrides. Nested objects merge one level deep. */
export type PolicyInput =
  | PolicyProfile
  | (Partial<Omit<Policy, 'human' | 'consent' | 'risk' | 'rates'>> & {
      human?: Partial<Policy['human']>;
      consent?: Partial<Policy['consent']>;
      risk?: Partial<Policy['risk']>;
      rates?: Partial<Policy['rates']>;
    });

const HOUR = 3_600_000;
const MIN = 60_000;

/** The three profiles. `resolvePolicy` clones one of these and applies overrides. */
export const POLICY_PRESETS: Record<PolicyProfile, Policy> = {
  // Local development: everything reachable, risky actions still ask.
  open: {
    profile: 'open',
    scopes: ['observe', 'act', 'ui', 'cursor', 'show', 'nav'],
    attach: 'allow',
    risk: { safe: 'allow', sensitive: 'confirm', dangerous: 'confirm' },
    actions: {},
    exposure: 'auto',
    privateInput: false,
    coordinates: true,
    framed: false,
    nav: ['/'],
    rates: { observe: 30, act: 30, ui: 60, cursor: 120, show: 30, nav: 2 },
    pointerRate: 4000,
    ttlMs: 8 * HOUR,
    idleMs: 30 * MIN,
    human: { yieldMs: 600, pause: true, stop: true },
    consent: { timeoutMs: 60_000, remember: 'session' },
  },
  // Default for a person's own browser: the user approves every attach and every sensitive action.
  guarded: {
    profile: 'guarded',
    scopes: ['observe', 'act', 'ui', 'cursor', 'show', 'nav'],
    attach: 'confirm',
    risk: { safe: 'allow', sensitive: 'confirm', dangerous: 'deny' },
    actions: {},
    exposure: 'auto',
    privateInput: false,
    coordinates: true,
    framed: false,
    nav: ['/'],
    rates: { observe: 20, act: 20, ui: 40, cursor: 60, show: 20, nav: 1 },
    pointerRate: 2000,
    ttlMs: 2 * HOUR,
    idleMs: 15 * MIN,
    human: { yieldMs: 800, pause: true, stop: true },
    consent: { timeoutMs: 60_000, remember: 'never' },
  },
  // Unattended station: a fixed allowlist, no synthetic input, no navigation, nobody to ask.
  kiosk: {
    profile: 'kiosk',
    scopes: ['observe', 'act', 'cursor', 'show'],
    attach: 'allow',
    risk: { safe: 'allow', sensitive: 'deny', dangerous: 'deny' },
    actions: {},
    exposure: 'annotated',
    privateInput: false,
    coordinates: false,
    framed: false,
    nav: [],
    rates: { observe: 20, act: 10, ui: 0, cursor: 60, show: 10, nav: 0 },
    pointerRate: 2000,
    ttlMs: 8 * HOUR,
    idleMs: 5 * MIN,
    human: { yieldMs: 400, pause: true, stop: false },
    consent: { timeoutMs: 30_000, remember: 'never' },
  },
};

// ───────────────────────────── surfaces, agents, grants ─────────────────────────────

export interface AgentInfo {
  /** Hub-assigned session id, e.g. `a1`. */
  id: string;
  /** Display name the agent gave in `hello`, shown to the user in consent prompts. */
  name: string;
}

export interface SurfaceInfo {
  /** Hub-assigned surface id, e.g. `s1`. */
  s: string;
  origin: string;
  url: string;
  title: string;
  app: AppInfo;
  profile: PolicyProfile;
  /** base64url SHA-256 of the canonical manifest JSON. */
  digest: string;
  /** Whether the asking agent holds a live grant on this surface. */
  attached: boolean;
  /**
   * True only when the surface proved a surface key the hub holds for `app.id` (its
   * session is sealed). False for an unkeyed surface: its app id is only a claim.
   */
  verified: boolean;
}

export interface Grant {
  id: string;
  s: string;
  scopes: Scope[];
  /** Expiry, epoch milliseconds. */
  exp: number;
}

export interface HubInfo {
  name: string;
  ver: string;
  v: string[];
  profile: PolicyProfile;
  surfaces: number;
  agents: number;
}

// ───────────────────────────── observation ─────────────────────────────

/** A handle (`e12`), a semantic id (`#cart.checkout`), never a selector. */
export type Target = string;
export interface Point {
  /** Viewport CSS pixels. */
  x: number;
  y: number;
}

export type UiState = 'disabled' | 'checked' | 'selected' | 'expanded' | 'focused' | 'required' | 'invalid' | 'readonly' | 'private';

/** One exposed element of the page. */
export interface UiNode {
  /** Handle, stable for the element's lifetime: `e` + base36 counter. */
  h: string;
  role: string;
  /** Semantic id from `data-reins-id`, addressable as `#id`. */
  id?: string;
  /** Accessible name, at most MAX_NAME_CHARS. */
  name?: string;
  /** Current value, at most MAX_VALUE_CHARS. Never present on private fields. */
  val?: string;
  st?: UiState[];
  /** Handle of the nearest exposed ancestor. */
  p?: string;
  /** Viewport box [x, y, w, h] in whole CSS pixels. Only when the request asked for boxes. */
  box?: [number, number, number, number];
}

/** `set` adds or replaces a whole node. `del` removes one. */
export type TreeOp = { op: 'set'; n: UiNode } | { op: 'del'; h: string };

export interface Observation {
  /** Revision of the UI tree this answer brings the agent to. */
  rev: number;
  /** Present on a delta: the revision `ops` applies to. Absent on a full snapshot. */
  base?: number;
  /** Full snapshot, in document order. */
  nodes?: UiNode[];
  /** Delta against `base`. */
  ops?: TreeOp[];
  url: string;
  title: string;
  /** Viewport [width, height] in CSS pixels. */
  vp: [number, number];
  /** True while the human has paused agent control. */
  paused?: boolean;
}

// ───────────────────────────── methods ─────────────────────────────

export const UI_KEYS = ['Enter', 'Escape', 'Tab', 'Backspace', 'Delete', 'Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown', 'Home', 'End'] as const;
export type UiKey = (typeof UI_KEYS)[number];

export type ToastKind = 'info' | 'ok' | 'warn';

export interface UiResult {
  /** Tree revision after the command ran. */
  rev: number;
}

/** `p` carries `s` (the surface id) on the agent side. The hub strips it before forwarding. */
type OnSurface<P> = P & { s: string };

/** Requests an agent sends to the hub. */
export interface AgentMethods {
  // answered by the hub
  'hub.info': { p: Record<string, never>; r: HubInfo };
  'surfaces.list': { p: Record<string, never>; r: { surfaces: SurfaceInfo[] } };
  'surface.attach': { p: OnSurface<{ scopes: Scope[]; reason?: string }>; r: AttachResult };
  'surface.detach': { p: OnSurface<object>; r: Record<string, never> };
  'stream.open': { p: OnSurface<{ kind: 'pointer' }>; r: { ch: number; credit: number } };
  'stream.close': { p: { ch: number }; r: Record<string, never> };
  // forwarded to the surface: scope `observe`
  observe: { p: OnSurface<{ since?: number; boxes?: boolean }>; r: Observation };
  read: { p: OnSurface<{ h?: Target; max?: number }>; r: { text: string; truncated: boolean } };
  'state.get': { p: OnSurface<{ name?: string }>; r: { state: Record<string, unknown> } };
  sub: { p: OnSurface<{ topics: Topic[] }>; r: { topics: Topic[] } };
  unsub: { p: OnSurface<{ topics: Topic[] }>; r: { topics: Topic[] } };
  // scope `act`
  act: { p: OnSurface<{ a: string; args?: Record<string, unknown> }>; r: { result?: unknown; rev: number } };
  // scope `ui`
  'ui.click': { p: OnSurface<{ h: Target }>; r: UiResult };
  'ui.type': { p: OnSurface<{ h: Target; text: string; clear?: boolean; enter?: boolean }>; r: UiResult };
  'ui.select': { p: OnSurface<{ h: Target; value: string }>; r: UiResult };
  'ui.scroll': { p: OnSurface<{ h?: Target; dx?: number; dy?: number; to?: 'top' | 'bottom' | 'view' }>; r: UiResult };
  'ui.key': { p: OnSurface<{ key: UiKey; h?: Target }>; r: UiResult };
  // scope `cursor` (visual only: never dispatches input events)
  'cursor.move': { p: OnSurface<{ to: Target | Point; ms?: number; wait?: boolean }>; r: Point };
  'cursor.set': { p: OnSurface<{ visible?: boolean; label?: string; color?: string }>; r: Record<string, never> };
  // scope `show`
  'show.toast': { p: OnSurface<{ text: string; kind?: ToastKind; ms?: number }>; r: Record<string, never> };
  'show.highlight': { p: OnSurface<{ h: Target; label?: string; ms?: number }>; r: Record<string, never> };
  'show.view': { p: OnSurface<{ view: string; data?: unknown }>; r: { result?: unknown } };
  'show.clear': { p: OnSurface<object>; r: Record<string, never> };
  // scope `nav`
  'nav.go': { p: OnSurface<{ url: string }>; r: Record<string, never> };
}
export type AgentMethod = keyof AgentMethods;

export interface AttachResult {
  grant: Grant;
  surface: SurfaceInfo;
  manifest: Manifest;
}

/** Methods the hub answers itself. Everything else in AgentMethods is forwarded. */
export const HUB_METHODS: readonly AgentMethod[] = ['hub.info', 'surfaces.list', 'surface.attach', 'surface.detach', 'stream.open', 'stream.close'];

/** Scope each forwarded method needs. `stream.open` needs `cursor` as well. */
export const METHOD_SCOPE: Readonly<Record<string, Scope>> = {
  observe: 'observe',
  read: 'observe',
  'state.get': 'observe',
  sub: 'observe',
  unsub: 'observe',
  act: 'act',
  'ui.click': 'ui',
  'ui.type': 'ui',
  'ui.select': 'ui',
  'ui.scroll': 'ui',
  'ui.key': 'ui',
  'cursor.move': 'cursor',
  'cursor.set': 'cursor',
  'stream.open': 'cursor',
  'show.toast': 'show',
  'show.highlight': 'show',
  'show.view': 'show',
  'show.clear': 'show',
  'nav.go': 'nav',
};

/** Methods that stay available while the human has paused control. */
export const READ_ONLY_METHODS: readonly string[] = ['observe', 'read', 'state.get', 'sub', 'unsub'];

/**
 * Requests the hub sends to a surface. Forwarded agent methods arrive with the same
 * name and params minus `s`, with `ag` set on the frame. These three exist only on this leg.
 */
export interface SurfaceMethods {
  attach: { p: { agent: AgentInfo; scopes: Scope[]; reason?: string }; r: { scopes: Scope[]; ttlMs: number } };
  detach: { p: { why: 'agent' | 'hub' | 'expired' }; r: Record<string, never> };
  'stream.open': { p: { kind: 'pointer'; ch: number }; r: { credit: number } };
  'stream.close': { p: { ch: number }; r: Record<string, never> };
}

// ───────────────────────────── events ─────────────────────────────

export const TOPICS = ['ui', 'state', 'user', 'nav', 'grant', 'surface'] as const;
export type Topic = (typeof TOPICS)[number];
/** Topics an agent opts into with `sub`. `grant` and `surface` are always delivered. */
export const SUBSCRIBABLE_TOPICS: readonly Topic[] = ['ui', 'state', 'user', 'nav'];

export interface EventPayloads {
  /** The UI tree changed. Carries only the new revision: call `observe` for the delta. */
  ui: { rev: number };
  /** RFC 7396 merge patch against the value this agent last received for `name`. */
  state: { name: string; patch: unknown };
  user: { kind: 'override' | 'pause' | 'resume' };
  nav: { url: string; title: string };
  /** Surface to hub: the human pressed Stop (`revoked`). Hub to agent: `revoked` or `expired`. */
  grant: { kind: 'revoked' | 'expired' };
  /** Hub to every agent. */
  surface: { kind: 'added' | 'gone' | 'changed'; surface: SurfaceInfo };
}

// ───────────────────────────── text frames ─────────────────────────────

/** First frame on every connection, hub to peer. */
export interface ChallengeFrame {
  t: 'challenge';
  /** Versions the hub speaks, newest first. */
  v: string[];
  /** base64url, 32 random bytes, fresh per connection. */
  nonce: string;
  hub: { name: string; ver: string };
}

export interface SurfaceHello {
  manifest: Manifest;
  url: string;
  title: string;
}

export interface HelloFrame {
  t: 'hello';
  /** The version the peer picked from the challenge. */
  v: string;
  role: Role;
  name: string;
  /** base64url, 32 random bytes, fresh per connection. */
  cnonce: string;
  /** Required for agents. Required for surfaces when the hub demands surface keys. */
  auth?: { kid: string; proof: string };
  /** Required when role is `surface`. */
  surface?: SurfaceHello;
}

export interface WelcomeFrame {
  t: 'welcome';
  v: string;
  /** Session id: `aN` for agents, `sN` for surfaces. A label, never a credential. */
  session: string;
  role: Role;
  limits: Limits;
  /** Present when the peer authenticated: the hub proves it holds the same key. */
  proof?: string;
}

export interface ReqFrame {
  t: 'req';
  /** Unique per sender per connection, counting up from 1. */
  id: number;
  m: string;
  p?: Record<string, unknown>;
  /** Hub to surface only: the agent session this request acts for. */
  ag?: string;
  /** Hub to surface only: the hub's policy demands a human confirmation for this request. */
  c?: 1;
}

export interface ResOkFrame {
  t: 'res';
  re: number;
  ok: true;
  r?: unknown;
}
export interface ResErrFrame {
  t: 'res';
  re: number;
  ok: false;
  e: WireError;
}
export type ResFrame = ResOkFrame | ResErrFrame;

export interface EvtFrame {
  t: 'evt';
  topic: Topic;
  /** Hub to agent: which surface the event is about. */
  s?: string;
  /** Surface to hub: deliver to this agent only. Without it the event goes to every attached agent. */
  ag?: string;
  d?: unknown;
}

/** Stream receiver to sender: `credit` more units may be sent on `ch`. */
export interface FlowFrame {
  t: 'flow';
  ch: number;
  credit: number;
}

export interface PingFrame {
  t: 'ping';
  /** Sender's clock, echoed back unchanged. */
  ts: number;
}
export interface PongFrame {
  t: 'pong';
  ts: number;
}

/** Sent right before closing, in either direction. */
export interface ByeFrame {
  t: 'bye';
  code: ErrorCode | 'OK';
  msg?: string;
}

export type Frame = ChallengeFrame | HelloFrame | WelcomeFrame | ReqFrame | ResFrame | EvtFrame | FlowFrame | PingFrame | PongFrame | ByeFrame;
export type FrameType = Frame['t'];

// ───────────────────────────── handshake proofs ─────────────────────────────

/**
 * proof = base64url(HMAC-SHA256(key, `${context}\n${role}\n${kid}\n${nonce}\n${cnonce}`))
 * `key` is the UTF-8 bytes of the shared secret. The peer uses AUTH_CONTEXT.peer,
 * the hub answers with AUTH_CONTEXT.hub over the same fields.
 */
export const AUTH_CONTEXT = { peer: 'reins.v1.auth', hub: 'reins.v1.hub' } as const;

// ───────────────────────────── sealed sessions ─────────────────────────────

/**
 * Directional session keys, derived when the peer authenticated with a key:
 * th = base64url(SHA-256(L(c) || c || L(h) || h || L(w) || w)): c, h, w are the UTF-8 bytes of the
 * challenge, hello and welcome frames exactly as sent, L(x) the byte length of x as a u32 BE;
 * k_dir = HMAC-SHA256(key, `${SEAL_CONTEXT[dir]}\n${nonce}\n${cnonce}\n${th}`), raw 32 bytes.
 * `peer` seals what the peer sends, `hub` what the hub sends.
 */
export const SEAL_CONTEXT = { peer: 'reins.v1.seal.peer', hub: 'reins.v1.seal.hub' } as const;

/**
 * Key confirmation: the peer's first sealed frame is `ping {ts}`, the hub's first is the
 * matching `pong {ts}`. Either side gives up after this long and closes.
 */
export const SEAL_CONFIRM_MS = 5_000;

/** The kind byte in a seal MAC input: `t` for text, `b` for binary. */
export const SEAL_KIND = { text: 0x74, binary: 0x62 } as const;

/** Raw MAC length: trails every sealed binary message. */
export const SEAL_MAC_BYTES = 32;

/** base64url (unpadded) MAC length: leads every sealed text message, followed by SEAL_SEPARATOR. */
export const SEAL_MAC_TEXT_LENGTH = 43;

/** Separates the MAC from the text in a sealed text message. */
export const SEAL_SEPARATOR = '.';

/** WebSocket close codes the hub uses. */
export const WS_CLOSE = { normal: 1000, policy: 1008, tooLarge: 1009, auth: 4401, origin: 4403, version: 4406, busy: 4429 } as const;

// ───────────────────────────── binary frames: the pointer stream ─────────────────────────────

/**
 * Pointer frame layout, little-endian:
 *
 *   0  u8   kind    BIN_POINTER
 *   1  u8   flags   PTR_FLAG_*
 *   2  u16  ch      stream channel from `stream.open`
 *   4  u32  seq     sequence number of the first point; each point adds 1
 *   8  u16  n       number of points
 *  10  n x { u16 x, u16 y, u16 dt }
 *
 * x and y are viewport fractions scaled to 0..65535. dt is milliseconds since the previous point.
 */
export const BIN_POINTER = 0x01;
/** The receiver and the hub may drop this frame under pressure. */
export const PTR_FLAG_DROPPABLE = 0x01;
/** Last frame of a stroke. Never dropped. */
export const PTR_FLAG_END = 0x02;
export const PTR_HEADER_BYTES = 10;
export const PTR_POINT_BYTES = 6;
export const PTR_MAX_POINTS = Math.floor((DEFAULT_LIMITS.maxBinary - PTR_HEADER_BYTES) / PTR_POINT_BYTES);
/** Credit a surface grants when a pointer stream opens, in points. */
export const PTR_INITIAL_CREDIT = 512;

export interface PointerPoint {
  /** Viewport fraction, 0..1. */
  x: number;
  y: number;
  /** Milliseconds since the previous point, 0..65535. */
  dt: number;
}

export interface PointerFrame {
  ch: number;
  seq: number;
  flags: number;
  points: PointerPoint[];
}

// ───────────────────────────── links ─────────────────────────────

/**
 * A bidirectional, ordered, reliable message pipe. WebSocket, MessagePort and the
 * in-memory pair all present this shape, so every layer above is transport-agnostic.
 *
 * Contract: while `onmessage` is null, inbound messages are queued; assigning a handler
 * delivers the queue in order before anything newer. `onclose` fires exactly once.
 */
export interface Link {
  send(data: string | Uint8Array): void;
  close(): void;
  onmessage: ((data: string | Uint8Array) => void) | null;
  onclose: (() => void) | null;
  /** Bytes queued for sending and not yet on the wire. 0 when the transport cannot tell. */
  readonly bufferedAmount: number;
  readonly open: boolean;
  /**
   * Optional. Bound the inbound queue (messages held while `onmessage` is null) to
   * `maxMessages` messages and `maxBytes` bytes; past either the link closes. Called with
   * no arguments, restores the link's defaults. The hub uses a small bound until a
   * connection has authenticated.
   */
  limitInbound?(maxMessages?: number, maxBytes?: number): void;
}
