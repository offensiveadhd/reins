/**
 * Reins protocol v0.2: the wire contract. What a link that negotiated 0.1 leaves out of it
 * is in versions.ts.
 *
 * This file is the single source of truth for frames, methods, errors and the data
 * shapes shared by the hub, the driver and the agent SDK. docs/SPEC.md describes the
 * behaviour behind these shapes. If the two ever disagree, fix both in one change.
 *
 * Types and constants only. No logic lives here.
 */

// ───────────────────────────── versions and constants ─────────────────────────────

/** The version this implementation speaks when both ends can. */
export const PROTOCOL_VERSION = '0.2';
/** Every version it speaks, newest first: what a hub lists in `challenge.v`, and what a peer picks from. */
export const SUPPORTED_VERSIONS: readonly string[] = ['0.2', '0.1'];
/** WebSocket subprotocol every peer must request and the hub must select. */
export const WS_SUBPROTOCOL = 'reins.v1';
/**
 * A page that holds a pass (SPEC 3, "A page with a pass") offers a second subprotocol next
 * to `reins.v1`: this prefix and the pass. A browser lets a page set no other header of its
 * socket, and a pass does not belong in the URL. The hub never selects it.
 */
export const PASS_SUBPROTOCOL_PREFIX = 'reins.pass.';
/** What a pass is made of, so that it can stand in a header as a subprotocol: letters, digits, `.`, `_` and `-`. */
export const PASS_PATTERN = /^[A-Za-z0-9._-]{16,128}$/;
/** Default hub port on loopback ("REIN" on a phone keypad). */
export const DEFAULT_PORT = 7346;

export type Role = 'agent' | 'surface';

// ───────────────────────────── scopes, risk, decisions ─────────────────────────────

/** Canonical order. Scope lists on the wire are always sorted in this order. */
export const SCOPES = ['observe', 'act', 'ui', 'cursor', 'show', 'nav', 'chat'] as const;
export type Scope = (typeof SCOPES)[number];

/** Risk tier an app assigns to each of its actions. */
export type Risk = 'safe' | 'sensitive' | 'dangerous';
/** Outcome of a policy check. Strictness order: allow < confirm < deny. */
export type Decision = 'allow' | 'confirm' | 'deny';

/**
 * How much the person is asked about one agent's actions, least to most permissive. The
 * person picks it per grant, in the driver's panel; every grant starts at `ask`.
 *
 *   strict  every action asks, also one the policy allows
 *   ask     the policy decides: `confirm` asks
 *   auto    nothing asks, except an action whose risk is `dangerous`
 *   bypass  nothing asks
 *
 * No level relaxes a policy `deny`. See `decideAct` and SPEC section 12.
 */
export const LEVELS = ['strict', 'ask', 'auto', 'bypass'] as const;
export type Level = (typeof LEVELS)[number];
/** The level every grant starts at. */
export const DEFAULT_LEVEL: Level = 'ask';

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
  'E_WAITING', // 0.2: the request waits for the person's answer in the surface's list; nothing ran. `data` is `{tk, ms}`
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
/** `manifest.update` requests a hub takes from one surface: this many a second, after a burst (SPEC 7). */
export const MANIFEST_UPDATE_RATE = 2;
export const MANIFEST_UPDATE_BURST = 20;
/**
 * Action names one surface connection may bring that it never had before: a budget of this many
 * that refills at as many a minute. A name that comes back does not count.
 */
export const MANIFEST_NEW_NAMES_PER_MIN = 64;
/** Action names one surface connection may have had in all, those of `hello` included. */
export const MANIFEST_SEEN_MAX = 1024;
export const MAX_RESULT_BYTES = 32_768;
export const MAX_NAME_CHARS = 120;
export const MAX_VALUE_CHARS = 200;
/** Grants a surface holds at once. A further `attach` is refused with `E_BUSY` (SPEC 8). */
export const MAX_SURFACE_SESSIONS = 32;
/** Action, view and state names: dot-separated lowercase identifiers, at most 64 chars. */
export const NAME_PATTERN = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$/;
/** What a preview may hold (`Preview`): changes at most, and the longest summary, label and value, in code points. */
export const PREVIEW_MAX_CHANGES = 8;
export const PREVIEW_MAX_SUMMARY = 200;
export const PREVIEW_MAX_LABEL = 60;
export const PREVIEW_MAX_VALUE = 120;
/** The longest time a person may have to undo an action (`Policy.human.undoMs`). */
export const UNDO_MAX_MS = 600_000;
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
  /** An agent may ask with `act.preview` what a call would change. Any other value than `true` reads as absent. */
  preview?: true;
  /** The person may be able to take a call back for a short time after it ran. Any other value than `true` reads as absent. */
  undo?: true;
  /** The result contains content that other people wrote. Any other value than `true` reads as absent. */
  untrusted?: true;
}

/** What the app says one call of an action would change. Data wherever it is shown or handed to a model. */
export interface Preview {
  /** At most PREVIEW_MAX_SUMMARY code points. */
  summary?: string;
  /** At most PREVIEW_MAX_CHANGES. A preview has a summary, or at least one change. */
  changes?: PreviewChange[];
}

/** One thing that changes: what it is, what it is now, and what it would be. */
export interface PreviewChange {
  /** At most PREVIEW_MAX_LABEL code points, as `from` and `to` are at most PREVIEW_MAX_VALUE. */
  label: string;
  from?: string;
  to?: string;
}

/** The `undo` of an `act` result: the person may take this call back within `ms`. */
export interface UndoOffer {
  /** Names the call within the grant: 1 to 32 characters of `[A-Za-z0-9_-]`. */
  id: string;
  ms: number;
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

/**
 * What a surface tells the hub and agents about itself. Sent in `hello`; its actions can change
 * afterwards (`manifest.update`), everything else in it holds for the connection.
 */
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
  /**
   * Chat: who decides whether the agents in a page's room hear each other. The person sees
   * every message in any case, and every agent in the room hears the person.
   *   `off`     no agent hears another.
   *   `person`  no agent hears another until the person switches "Agents can hear each
   *             other" on in the Chat tab, for the agents the tab names at that moment.
   *   `on`      every agent in the room hears the others.
   * A hub's policy holds the same field and the stricter of the two applies (`off` before
   * `person` before `on`). In a policy file `true` reads as `on` and `false` as `off`.
   */
  chatRelay: ChatRelay;
  /**
   * What the surface does when an agent does what only text planted in the page asks for: it
   * uses a decoy action, or passes on a canary (0.2). The request is refused either way.
   * `stop`: its grant ends too. `report`: the grant stays, and the person is told.
   */
  tripwire: TripwireMode;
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
    /**
     * Levels the person may switch a grant to. `strict` and `ask` are always available, listed
     * or not: neither lets an agent do more. A hub's list caps a surface's: the person is
     * offered `auto` and `bypass` only where both list them.
     */
    levels: Level[];
    /** The indicator opens the permissions panel (levels, per-action rules, scope switches, activity). */
    panel: boolean;
    /**
     * Actions, by name, that the attach prompt may offer to allow without asking each time
     * (0.2). Each is listed unticked, and only where the person could set the rule `allow`
     * for it in the panel. At most `MAX_OFFERS` names; empty offers nothing.
     */
    offer: string[];
    /** How long a time-limited rule `allow` lasts (0.2). 0: no time limit is offered. */
    allowMs: number;
    /**
     * How often one agent may run one action whose prompt was waived (by a rule, a level or
     * a remembered approval) before the surface asks again: at most `max` times within
     * `perMs` (0.2, `burstStep`). `false`: no cap.
     */
    burst: BurstCap | false;
    /**
     * How long the person may undo an action that offers it, from when it ran (0.2). At most
     * `UNDO_MAX_MS`. 0: nothing can be undone.
     */
    undoMs: number;
  };
  consent: {
    /**
     * A prompt nobody answers ends after this long, counted from when the request reached
     * the page, and never later than the hub waits (`Limits.consentTimeoutMs`).
     */
    timeoutMs: number;
    /** `session`: an approved action is not asked again under the same grant. */
    remember: 'never' | 'session';
    /**
     * How long a request that nobody answered, or that the person put off with "Later",
     * waits in the panel's list for an answer (0.2). 0: there is no list, and such a request
     * is refused.
     */
    waitMs: number;
    /**
     * What happens when an argument of a call also stands in content that other people wrote
     * and that the agent was able to read (0.2, `borrowed`). `mark`: the card says so. `ask`:
     * also, a call that needs a prompt gets one whatever rule, level or remembered approval
     * would waive it. `off`: nothing is kept and nothing is said.
     */
    untrusted: UntrustedCheck;
  };
}

/** `Policy.tripwire`. */
export type TripwireMode = 'stop' | 'report';

/** `Policy.consent.untrusted`. */
export type UntrustedCheck = 'ask' | 'mark' | 'off';

/** A cap on runs whose prompt was waived: at most `max` within `perMs` (`Policy.human.burst`). */
export interface BurstCap {
  max: number;
  perMs: number;
}

/** Actions `Policy.human.offer` may name at most. */
export const MAX_OFFERS = 8;

/** A profile name, or a profile plus overrides. Nested objects merge one level deep. */
export type PolicyInput =
  | PolicyProfile
  | (Partial<Omit<Policy, 'human' | 'consent' | 'risk' | 'rates' | 'chatRelay'>> & {
      /** `true` is `on` and `false` is `off`: what policies written before the three values hold. */
      chatRelay?: ChatRelay | boolean;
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
    scopes: ['observe', 'act', 'ui', 'cursor', 'show', 'nav', 'chat'],
    attach: 'allow',
    risk: { safe: 'allow', sensitive: 'confirm', dangerous: 'confirm' },
    actions: {},
    exposure: 'auto',
    privateInput: false,
    coordinates: true,
    framed: false,
    nav: ['/'],
    chatRelay: 'on',
    tripwire: 'stop',
    rates: { observe: 30, act: 30, ui: 60, cursor: 120, show: 30, nav: 2, chat: 10 },
    pointerRate: 4000,
    ttlMs: 8 * HOUR,
    idleMs: 30 * MIN,
    human: { yieldMs: 600, pause: true, stop: true, levels: ['strict', 'ask', 'auto', 'bypass'], panel: true, offer: [], allowMs: 15 * MIN, burst: { max: 60, perMs: 10 * MIN }, undoMs: 30_000 },
    consent: { timeoutMs: 60_000, remember: 'session', waitMs: 10 * MIN, untrusted: 'ask' },
  },
  // Default for a person's own browser: the user approves every attach and every sensitive action.
  guarded: {
    profile: 'guarded',
    scopes: ['observe', 'act', 'ui', 'cursor', 'show', 'nav', 'chat'],
    attach: 'confirm',
    risk: { safe: 'allow', sensitive: 'confirm', dangerous: 'deny' },
    actions: {},
    exposure: 'auto',
    privateInput: false,
    coordinates: true,
    framed: false,
    nav: ['/'],
    // Who hears whom is the person's choice: agents hear each other once the person says so.
    chatRelay: 'person',
    tripwire: 'stop',
    rates: { observe: 20, act: 20, ui: 40, cursor: 60, show: 20, nav: 1, chat: 5 },
    pointerRate: 2000,
    ttlMs: 2 * HOUR,
    idleMs: 15 * MIN,
    human: { yieldMs: 800, pause: true, stop: true, levels: ['strict', 'ask', 'auto', 'bypass'], panel: true, offer: [], allowMs: 15 * MIN, burst: { max: 20, perMs: 10 * MIN }, undoMs: 30_000 },
    consent: { timeoutMs: 60_000, remember: 'never', waitMs: 10 * MIN, untrusted: 'ask' },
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
    // A kiosk grants no `chat` scope: its allowlist stays what it was, and nothing is relayed.
    chatRelay: 'off',
    tripwire: 'stop',
    rates: { observe: 20, act: 10, ui: 0, cursor: 60, show: 10, nav: 0, chat: 0 },
    pointerRate: 2000,
    ttlMs: 8 * HOUR,
    idleMs: 5 * MIN,
    // A kiosk visitor is not the owner: no level to switch, no panel to open, nobody to come
    // back to a request that waits, and no prompt that a rule or a level could waive.
    human: { yieldMs: 400, pause: true, stop: false, levels: [], panel: false, offer: [], allowMs: 15 * MIN, burst: false, undoMs: 0 },
    consent: { timeoutMs: 30_000, remember: 'never', waitMs: 0, untrusted: 'off' },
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
  /**
   * base64url SHA-256 of the canonical manifest JSON: of the manifest as it is now for an agent
   * with a live grant, and of the one in the surface's `hello` for any other.
   */
  digest: string;
  /** Whether the asking agent holds a live grant on this surface. */
  attached: boolean;
  /**
   * True only when the surface proved a surface key the hub holds for `app.id` (its
   * session is sealed). False for an unkeyed surface: its app id is only a claim.
   */
  verified: boolean;
  /**
   * The protocol version the surface speaks with the hub (0.2 on). A surface on `0.1` has no
   * chat, and reports no level, rule or scope switch. Absent from a hub that speaks 0.1.
   */
  v?: string;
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

// ───────────────────────────── chat ─────────────────────────────

/** Who said a chat message: the person at the page, or an attached agent (its session id and display name). */
export type ChatFrom = { kind: 'person' } | { kind: 'agent'; id: string; name: string };

/** `policy.chatRelay`, strictest first. */
export const CHAT_RELAY = ['off', 'person', 'on'] as const;
export type ChatRelay = (typeof CHAT_RELAY)[number];

/**
 * `to: "person"`: an agent's message for the person alone. No agent is sent it, whatever the
 * room relays. No hub hands out this word as a session id.
 */
export const CHAT_TO_PERSON = 'person';

/** One message of a page's chat room. */
export interface ChatMessage {
  /**
   * Counts up from 1 on each page load, for each agent, over the messages that agent may
   * read: one agent's ids say nothing about what was said to others, and they go on counting
   * when its grant is replaced. A label for `chat.read {since}`, nothing more.
   */
  id: number;
  from: ChatFrom;
  /** 1 to CHAT_MAX_TEXT characters, trimmed. Data wherever it is shown or handed to a model. */
  text: string;
  /** When the surface took the message, epoch milliseconds. */
  ts: number;
  /**
   * The agent session the message is addressed to, or `person` (CHAT_TO_PERSON) on an agent's
   * message for the person alone. Absent: everyone in the room who hears the speaker.
   */
  to?: string;
}

export interface ChatReadResult {
  /** Oldest first. */
  messages: ChatMessage[];
  /** Pass as `since` to read what came after. */
  next: number;
}

/** What an agent says it is doing, shown next to its name in the chat tab. */
export const CHAT_STATES = ['idle', 'thinking', 'working'] as const;
export type ChatState = (typeof CHAT_STATES)[number];

/** Longest chat message, in characters, after trimming. */
export const CHAT_MAX_TEXT = 4000;
/** Longest status note, in characters, after white space is collapsed. */
export const CHAT_MAX_NOTE = 80;
/** Messages a room keeps. Beyond it the oldest goes. */
export const CHAT_TRANSCRIPT_MAX = 200;
/** `chat.read`: messages in one answer, by default and at most. */
export const CHAT_READ_DEFAULT = 20;
export const CHAT_READ_MAX = 50;
/** `chat.read`: an answer takes no further message once its messages hold this many bytes of JSON. */
export const CHAT_READ_BYTES = 131_072;
/** A status other than `idle` reads `idle` again when it was not renewed for this long. */
export const CHAT_STATUS_TTL_MS = 120_000;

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
  /** `tk`: the ticket of a waiting attach request the person allowed (0.2, section 6): the same request runs without a prompt. */
  'surface.attach': { p: OnSurface<{ scopes: Scope[]; reason?: string; tk?: string }>; r: AttachResult };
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
  /**
   * `tk`: the ticket of a waiting request the person allowed (0.2): the same action with the same
   * args runs without a prompt. `undo`: the person may take this call back for that long (0.2).
   */
  act: { p: OnSurface<{ a: string; args?: Record<string, unknown>; tk?: string }>; r: { result?: unknown; rev: number; undo?: UndoOffer } };
  /**
   * What this call of the action would change; nothing runs. A method of its own and no flag
   * on `act`: a peer that does not know a method refuses it, and one that does not know a
   * flag ignores it, and the action would run.
   */
  'act.preview': { p: OnSurface<{ a: string; args?: Record<string, unknown> }>; r: { preview: Preview; rev: number } };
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
  // scope `chat`: the room in the page's panel, between the person and the attached agents
  // `to`: another agent's session id, or `person` for the person alone. Only `text` and `to` are forwarded.
  'chat.say': { p: OnSurface<{ text: string; to?: string }>; r: { id: number } };
  'chat.read': { p: OnSurface<{ since?: number; max?: number }>; r: ChatReadResult };
  'chat.status': { p: OnSurface<{ state: ChatState; note?: string }>; r: Record<string, never> };
}
export type AgentMethod = keyof AgentMethods;

/**
 * What the person tightened for an agent before, and that stays for a new grant of the same
 * agent (SPEC section 8, "What the person tightened stays"): the level `strict`, the rules
 * `confirm` and `deny`, and the scopes they switched off. Never anything that lets an agent do
 * more: no `auto`, no `bypass`, no rule `allow`.
 */
export interface KeptSettings {
  level?: 'strict';
  rules?: Record<string, 'confirm' | 'deny'>;
  /** Scopes that were granted and are switched off. */
  off?: Scope[];
}

export interface AttachResult {
  /** `grant.scopes` holds the scopes in force: those granted, without the ones that stay switched off. */
  grant: Grant;
  surface: SurfaceInfo;
  manifest: Manifest;
  /** The grant starts with these, which the person set for this agent before; absent when there are none. */
  kept?: KeptSettings;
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
  'act.preview': 'act',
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
  'chat.say': 'chat',
  'chat.read': 'chat',
  'chat.status': 'chat',
};

/** Methods that change nothing: served while the human has paused control and while a consent prompt is up. */
export const READ_ONLY_METHODS: readonly string[] = ['observe', 'read', 'state.get', 'sub', 'unsub', 'chat.read'];

/**
 * Methods that put words in the chat tab and change nothing else. They are served while
 * control is paused, so that an agent can still answer the person. While a consent prompt is
 * up they are refused with `E_BUSY`, like every method that is not read-only: nothing talks
 * over a decision.
 */
export const CHAT_SPEAK_METHODS: readonly string[] = ['chat.say', 'chat.status'];

/**
 * Requests the hub sends to a surface. Forwarded agent methods arrive with the same
 * name and params minus `s`, with `ag` set on the frame. The ones below exist only on this leg.
 */
export interface SurfaceMethods {
  /**
   * `levels` is the hub policy's `human.levels`: the surface offers the person only what both
   * sides list. `decisions` is the hub policy's decision for each action of the surface's
   * manifest, by name: which actions the hub confirms (`c:1`) and which it refuses. A surface
   * that gets none assumes the hub may confirm any action. `cred` is the id of the agent's
   * credential: what the hub knows of who the agent is, whatever session id or name it has
   * this time. A surface that gets none cannot tell one agent from another. In the answer,
   * `scopes` are the scopes granted and `kept` is what stays of the person's earlier settings.
   */
  attach: {
    p: { agent: AgentInfo; scopes: Scope[]; reason?: string; levels?: Level[]; decisions?: Record<string, Decision>; chatRelay?: ChatRelay; cred?: string; v?: string; tk?: string };
    r: { scopes: Scope[]; ttlMs: number; kept?: KeptSettings };
  };
  /**
   * The hub did not relay a message of the person to the agent `ag` names (its budget for that
   * agent was used up, the audit log could not take the record, or the frame did not fit).
   * `id` is the id the message has for that agent. The surface shows the message as not
   * delivered to it. Sent for messages of the person only.
   */
  'chat.undelivered': { p: { id: number }; r: Record<string, never> };
  detach: { p: { why: 'agent' | 'hub' | 'expired' }; r: Record<string, never> };
  'stream.open': { p: { kind: 'pointer'; ch: number }; r: { credit: number } };
  'stream.close': { p: { ch: number }; r: Record<string, never> };
}

/** The rules of a `manifest.update`: by agent session id, then by action name. */
export type UpdateRules = Record<string, Record<string, 'confirm' | 'deny'>>;

/** Which actions come and which go (0.2). At least one of the two lists names something. */
export interface ManifestChange {
  /** Full definitions. They are appended to the manifest's actions in this order. */
  add?: ActionDef[];
  /** Names of actions the manifest has now. They go before `add` is appended. */
  remove?: string[];
}

/** Requests a surface sends the hub (0.2), when `welcome.caps` lists them. */
export interface SurfaceRequests {
  /**
   * Add and remove actions while connected (SPEC section 7). All or nothing. `rules` holds what
   * the person tightened before for the added names, for each live session. In the answer,
   * `digest` is that of the manifest as it is now, and `decisions` what the hub's policy decides
   * for each added name, by agent session id: what an `attach` would have said.
   */
  'manifest.update': {
    p: ManifestChange & { rules?: UpdateRules };
    r: { digest: string; decisions: Record<string, Record<string, Decision>> };
  };
}

/** What a hub may list in `welcome.caps`. */
export const CAP_MANIFEST_UPDATE = 'manifest.update';

// ───────────────────────────── events ─────────────────────────────

export const TOPICS = ['ui', 'state', 'user', 'nav', 'grant', 'surface', 'chat'] as const;
export type Topic = (typeof TOPICS)[number];
/** Topics an agent opts into with `sub`. `grant`, `surface` and `chat` are always delivered. */
export const SUBSCRIBABLE_TOPICS: readonly Topic[] = ['ui', 'state', 'user', 'nav'];

export interface EventPayloads {
  /** The UI tree changed. Carries only the new revision: call `observe` for the delta. */
  ui: { rev: number };
  /** RFC 7396 merge patch against the value this agent last received for `name`. */
  state: { name: string; patch: unknown };
  /**
   * `override`, `pause`, `resume`: what the person is doing on the page. `level`, `rule` and
   * `relay` are what the person set for one agent in the panel, always sent with `ag`: the
   * level of its grant, a rule for one action (`d` null when the rule was removed), and
   * whether the person lets it hear, and be heard by, the other agents in the chat they
   * switched on (`policy.chatRelay` is `person`).
   */
  user:
    | { kind: 'override' | 'pause' | 'resume' }
    | { kind: 'level'; level: Level }
    /** `ms`: how long a rule `allow` set for a time lasts from now; absent when it lasts for the grant (0.2). */
    | { kind: 'rule'; a: string; d: Decision | null; ms?: number }
    | { kind: 'relay'; on: boolean }
    /** The person answered a waiting request, or it ran out of time (0.2): `tk` its ticket, `a` the action of an `act` request. Sent with `ag`, also for an attach request, before any grant exists. */
    | { kind: 'answer'; tk: string; answer: 'allow' | 'deny' | 'expired'; a?: string }
    /** The person took back what a call of the action `a` did, and it worked (0.2): `id` is that of the `undo` in the call's result. Always sent with `ag`. */
    | { kind: 'undo'; a: string; id: string };
  nav: { url: string; title: string };
  /**
   * Surface to hub: the human pressed Stop (`revoked`), or switched scopes of one grant off
   * or back on (`scopes`, with `ag`, the scopes now in force). Hub to agent: `revoked`,
   * `expired`, or `scopes` with the scopes the grant now carries. `why: 'tripwire'` on
   * `revoked`, both ways: the surface ended the grant itself, because the agent did what only
   * text planted in the page asks for (0.2).
   */
  grant: { kind: 'revoked'; why?: 'tripwire' } | { kind: 'expired' } | { kind: 'scopes'; scopes: Scope[] };
  /**
   * Hub to agents. `added` and `gone` go to every agent that may attach, `changed` and
   * `manifest` to those with a live grant. `manifest` (0.2): actions came or went. Applied to
   * the manifest the agent has (`applyManifestChange`), `remove` and then `add` give the one
   * whose digest is `surface.digest`.
   */
  surface: { kind: 'added' | 'gone' | 'changed'; surface: SurfaceInfo } | { kind: 'manifest'; surface: SurfaceInfo; add: ActionDef[]; remove: string[] };
  /**
   * One message of the page's chat room, for the one agent named by `ag`: the person's, or
   * another agent's where the room relays those. Never the agent's own. `id` is the id the
   * message has for that agent.
   */
  chat: ChatMessage;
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
  /**
   * What the hub takes from this peer beyond the version (0.2): `manifest.update` for a
   * surface. Absent from a hub that has none of it. A peer ignores what it does not know.
   */
  caps?: string[];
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
