/**
 * The driver: connection to the hub, per-agent sessions, the surface's own policy checks,
 * and every forwarded method (SPEC sections 5, 6, 8 to 12).
 */
import {
  BIN_POINTER,
  CAP_MANIFEST_UPDATE,
  CHAT_MAX_NOTE,
  CHAT_MAX_TEXT,
  CHAT_SPEAK_METHODS,
  COLOR_PATTERN,
  CreditGranter,
  DEFAULT_LEVEL,
  DEFAULT_LIMITS,
  DEFAULT_PORT,
  ERROR_CODES,
  LEVELS,
  MANIFEST_NEW_NAMES_PER_MIN,
  MAX_RESULT_BYTES,
  MAX_SURFACE_SESSIONS,
  PROTOCOL_VERSION,
  PASS_PATTERN,
  PASS_SUBPROTOCOL_PREFIX,
  PTR_INITIAL_CREDIT,
  Peer,
  READ_ONLY_METHODS,
  ReinsError,
  SUBSCRIBABLE_TOPICS,
  TOPICS,
  UI_KEYS,
  WS_SUBPROTOCOL,
  BORROWED_CORPUS_CHARS,
  allowRulePermitted,
  binaryKind,
  borrowed,
  burstStep,
  canonicalJson,
  capLevels,
  capScopes,
  chatNote,
  chatText,
  chatWellFormed,
  checkPreview,
  CHAT_RELAY,
  stricterRelay,
  clientConnect,
  decideAct,
  decideAction,
  decodePointer,
  eventIn,
  fieldsIn,
  hubDecision,
  speaks01,
  V01,
  diffNodes,
  isChatState,
  lettersAndDigits,
  mergeDiff,
  methodScope,
  navAllowed,
  offeredActions,
  randomToken,
  resolvePolicy,
  stricter,
  utf8Length,
  validate,
  validateManifest,
  wsLink,
} from '@reins/core';
import type { KeptSettings,
  ActVerdict,
  ActionDef,
  AgentInfo,
  AppInfo,
  Borrowed,
  ChatRelay,
  Decision,
  ErrorCode,
  Level,
  Limits,
  Link,
  Manifest,
  Observation,
  Point,
  Policy,
  PolicyInput,
  Preview,
  ReqFrame,
  Scope,
  StateDef,
  ToastKind,
  Topic,
  UiKey,
  UiNode,
  UiResult,
  UndoOffer,
  UpdateRules,
  UntrustedText,
  ViewDef,
} from '@reins/core';
import { ChatRoom } from './chat.js';
import type { Posted } from './chat.js';
import { HumanWatch, centerOf, click, pressKey, scrollBy, scrollIntoView, scrollTo, selectOption, typeText } from './input.js';
import { CommandQueue, CursorMotion, Frames, MAX_GLIDE_MS } from './motion.js';
import { Overlay, agentLabel } from './overlay.js';
import type { ConsentAnswer, ConsentOutcome, ConsentView, FollowUp, Waiver } from './overlay.js';
import { ACTIVITY_MAX, LEVEL_LABEL, undoLive } from './panel.js';
import type { ActivityEntry, PanelModel, UndoMark } from './panel.js';
import { hhmm, span } from './text.js';
import { UiTree, clip, isDisabled, isEditable, isPrivate, isPrivateSelf, isTextEntry, markPrivate, notePrivate, notePrivateAdded, notePrivateRemoved, wasPrivateAttr } from './tree.js';

// ───────────────────────────── public types ─────────────────────────────

export interface CommandContext {
  agent: AgentInfo;
  scopes: Scope[];
  /**
   * For the handler of an action declared `undo: true`: how to take back what this call did.
   * Called while the handler runs, at most once; what it does not register cannot be undone.
   * The function runs when the person presses Undo on the page, within `policy.human.undoMs`,
   * and never for an agent. Where undo is off it is taken and dropped. Anywhere else, twice
   * in one call, after the handler ended, or without a function this throws a `ReinsError`.
   */
  undo(fn: () => unknown | Promise<unknown>): void;
}

/** What an app may give with an action, beside its handler. */
export interface ActionExtras<A = any> {
  /**
   * What this call would change, in a few words the person can check: on the card that asks
   * them, and for an agent that asks first (`act.preview`). It must change nothing itself.
   * Before an approved call runs it is asked again, and the call runs only if it says the
   * same: so it answers from the state of the app, not from a clock or a counter. It may
   * throw a `ReinsError` to refuse the request before the person is asked.
   */
  preview?: (args: A, ctx: CommandContext) => Preview | Promise<Preview>;
  /** Who gets to see it: the agents and the person (`agent`, the default), or the person alone, on the card. */
  previewFor?: 'agent' | 'person';
}

/** What an app says of a decoy (`driver.decoy`): nothing else, for it looks like any safe action. */
export type DecoyDef = Pick<ActionDef, 'name' | 'description' | 'params'>;

/**
 * What `on('tripwire', ...)` reports: an agent did what only text planted in the page asks
 * for. Never its arguments, nor any other text of it but its name.
 */
export interface TripwireEvent {
  agent: AgentInfo;
  /** It used a decoy action, or passed on a canary. */
  kind: 'decoy' | 'canary';
  /** The decoy, or the action whose call held the canary, as the app named it. */
  action?: string;
  /** The method of the request: `act`, `chat.say`, …, or `attach`. */
  method: string;
  /** `policy.tripwire` is `stop`: the agent's grant ended, and its next attach asks the person. */
  stopped: boolean;
}

export interface ConsentRequest {
  kind: 'attach' | 'action';
  agent: AgentInfo;
  scopes?: Scope[];
  action?: ActionDef;
  args?: unknown;
  /** On an action request, where the action has a preview: what the app says this call would change. */
  preview?: Preview;
  /**
   * On an action request: the arguments, or pieces of them, that also stand in content other
   * people wrote and that this agent was able to read (`policy.consent.untrusted`). Absent
   * when there are none, which does not say that the arguments are safe. `piece` and `from`
   * are their words, as they are: show them as text.
   */
  borrowed?: Borrowed[];
  reason?: string;
  /** Present, and false, when the driver could not verify the hub (no key and no app-built link). */
  hubVerified?: false;
  /**
   * On an attach request: what the person tightened for this agent before, which stays for
   * the new grant whatever the answer to this request says about scopes (one line each).
   */
  kept?: string[];
  /**
   * On an attach request: a tripwire stopped this agent on this page before (`this`), or it
   * stopped an agent and the page cannot tell whether it is this one (`unknown`).
   */
  tripped?: 'this' | 'unknown';
}

export interface DriverOptions {
  app: AppInfo;
  /** ws URL, default ws://127.0.0.1:7346 */
  hub?: string;
  /** Use this link instead of a WebSocket. */
  link?: Link;
  /** Surface key, when the hub requires one. */
  key?: string;
  /**
   * A pass for the hub (SPEC 3, "A page with a pass"), as `reins-tab paste` makes one: the
   * driver offers it whenever it dials, and a hub that takes passes then admits this page
   * whatever its origin. It proves nothing about the hub, and is no surface key.
   */
  pass?: string;
  /** Default 'guarded'. */
  policy?: PolicyInput;
  /** Replaces the built-in consent prompt. */
  consent?: (req: ConsentRequest) => Promise<boolean>;
  /** Show the control indicator while an agent is attached. Default true. */
  indicator?: boolean;
  /** Reconnect after an unexpected close, with backoff 0.5 s to 10 s. Default true. */
  reconnect?: boolean;
  /** Subtree to expose, default document.body. */
  root?: Element;
}

export type DriverStatus = 'idle' | 'connecting' | 'ready' | 'controlled' | 'paused' | 'offline';
export type DriverEvent = 'status' | 'attach' | 'detach' | 'command' | 'level' | 'rule' | 'scopes' | 'chat' | 'attention' | 'tripwire';

/**
 * What `on('attention', ...)` reports, whenever either number changes: how many consent
 * prompts are showing or queued, and how many requests wait in the list for the person's
 * answer. Counts only: nothing an agent wrote is in it. For an app that wants to flash its
 * taskbar entry or raise a notification of its own; the driver never touches the page's title.
 */
export interface Attention {
  asking: number;
  waiting: number;
}

/**
 * What the app hears of a chat message (`on('chat', ...)`): who said it and how long it is.
 * Never the text, which stays in the driver's panel; and nothing in this API posts one.
 */
export interface ChatNotice {
  id: number;
  from: { kind: 'person' } | { kind: 'agent'; id: string; name: string };
  /** The length of the text, in characters. */
  chars: number;
  /** The agent the message was addressed to, when it was not for everyone. */
  to?: string;
}

/** One attached agent and what the person set for it. A copy: changing it changes nothing. */
export interface AttachedAgent {
  agent: AgentInfo;
  /** The level the person set for this grant. `ask` until they change it. */
  level: Level;
  /** The scopes in force now. */
  scopes: Scope[];
  /** The scopes granted at attach: `scopes`, and those the person has switched off. */
  granted: Scope[];
  /** The person's rules for this agent, by action name. */
  rules: Record<string, Decision>;
  /** Their `allow` rules that end by themselves: when, in epoch milliseconds, by action name. */
  timed: Record<string, number>;
}

export interface Driver {
  /**
   * Declare an action. Before `connect()`, or while connected to a hub that takes changes
   * (SPEC 7, "Actions that come and go"); with any other hub a late one throws. A late action
   * runs once the hub has taken it. One the hub refuses is dropped, and the console says so.
   * A name keeps its first definition: another one under it throws `E_DENIED`.
   */
  action<A = any>(def: ActionDef, handler: (args: A, ctx: CommandContext) => unknown | Promise<unknown>, extras?: ActionExtras<A>): this;
  /**
   * Take an action away, when `action` may add one. No call of it starts from here on, also
   * none that is queued or waits for the person, and what the person allowed for it ends. What
   * they tightened stays for when it comes back. A name that is no action is ignored; a decoy
   * cannot be removed.
   */
  removeAction(name: string): this;
  view<D = any>(def: ViewDef, render: (data: D, ctx: CommandContext) => unknown | Promise<unknown>): this;
  state(name: string, get: () => unknown, description?: string): this;
  /**
   * An action no instruction of the person would ever ask for: agents see it as they see any
   * action with `risk: 'safe'`, and one that uses it is stopped (`policy.tripwire`). It has no
   * handler, and the person is never offered it. Before `connect()`, like `action`.
   */
  decoy(def: DecoyDef): this;
  /**
   * A new code, such as `RK-7QF2-M9XA-C4TD`, for the app to put into text that asks agents to
   * pass it on. An agent that sends it back to this page, in whatever it sends, is stopped
   * like one that uses a decoy. The latest 16 count.
   */
  canary(): string;
  notify(name?: string): void;
  connect(): Promise<void>;
  disconnect(): void;
  on(event: DriverEvent, fn: (e: any) => void): () => void;
  readonly status: DriverStatus;
  /** What this page declares now, late actions the hub has not answered for included. */
  readonly manifest: Manifest;
  readonly policy: Policy;
  /**
   * True while connected to a hub the driver verified: it holds `options.key` and the hub
   * proved the same key in `welcome`, or the app passed `options.link`. False otherwise.
   */
  readonly hubVerified: boolean;
  /**
   * The protocol version spoken with the hub, once connected: the first one in the hub's
   * list that this driver speaks. With a hub on `0.1` the driver keeps to 0.1 (SPEC 16).
   */
  readonly hubProtocol: string | undefined;
  /**
   * The attached agents, each with its level, scopes and rules. Read-only: the level, the
   * rules and the scope switches change only by the person's own input in the panel, and
   * nothing in this API sets them.
   */
  agents(): AttachedAgent[];
  pause(): void;
  resume(): void;
  stop(): void;
}

// ───────────────────────────── internals ─────────────────────────────

interface Session {
  ag: string;
  agent: AgentInfo;
  /** The scopes in force now: `granted` without those the person switched off. */
  scopes: Scope[];
  /** The scopes granted at attach. The person's switches never go beyond them. */
  granted: Scope[];
  /** The level the person set for this grant. A new grant starts at `ask`. */
  level: Level;
  /** The levels on offer: `strict` and `ask`, and `auto` and `bypass` where the policy and the hub both list them. */
  offered: Level[];
  /**
   * What the hub's policy decides for each of this app's actions, as the hub said in
   * `attach` (`decisions`): which actions it confirms (`c:1`) and which it refuses. Null when
   * it did not say: the hub may then confirm anything, and what the person may loosen is
   * worked out as if it confirmed every action.
   */
  hub: Map<string, Decision> | null;
  /** The names of the actions there were when it attached: the panel marks the others. */
  had: ReadonlySet<string>;
  /** The person's rules for this agent, by action name. They end with the grant. */
  rules: Map<string, Decision>;
  /** Actions whose rule changed while they were away or on their way: the hub is told when they can run. */
  unsaid: Set<string>;
  /** For a rule `allow` the person set for a time: when it ends, by the clock (`Date.now()`). */
  until: Map<string, number>;
  /**
   * The rate cap: for each action, the times of its runs whose prompt was waived (by a rule,
   * by the level or by a remembered approval) that still count (`burstStep`).
   */
  runs: Map<string, number[]>;
  /**
   * Offers the person ticked on the attach prompt, not yet set as rules: they are set, and
   * reported to the hub, once the answer to `attach` has gone out and the grant exists there.
   */
  offers?: { names: string[]; ms?: number } | undefined;
  /**
   * The agent's own link speaks 0.2 (the hub says so in `attach`, as `v`): it can be told
   * `E_WAITING` and can come back with a ticket. A request of an agent on 0.1 cannot wait: the
   * person would approve something that can never run.
   */
  v02: boolean;
  /** The tree and revision this agent last received from `observe`. */
  nodes: UiNode[] | null;
  rev: number;
  subs: Set<Topic>;
  /** State values last sent to this agent, for merge patches. */
  sent: Map<string, unknown>;
  /** Actions approved under this grant (`consent.remember: 'session'`). */
  approved: Set<string>;
  /** How many calls under this grant could be undone: the next one's id. */
  undos: number;
  /**
   * What other people wrote and this agent was able to read (`consent.untrusted`), the newest
   * first: at most BORROWED_CORPUS_CHARS characters, no text twice.
   */
  untrusted: UntrustedText[];
  /** Stands for this grant in the chat room: a new grant has a new one, and reads nothing of the old. */
  chat: object;
  /**
   * Who the agent is, as far as this surface can tell: the id of its credential, which a
   * verified hub sends with `attach`. Empty when it cannot tell (no id, or a hub it did not
   * verify): all such agents are one to it.
   */
  cred: string;
}

/**
 * What the person tightened for one agent: the level `strict`, the rules `confirm` and `deny`,
 * scopes switched off. Kept for as long as the page lives, and put on every new grant of the
 * same agent. Nothing that lets an agent do more is ever in it.
 */
interface Tightened {
  strict: boolean;
  rules: Map<string, 'confirm' | 'deny'>;
  off: Set<Scope>;
  /** A tripwire stopped this agent: every later attach asks, and says so. Not the person's doing, so nothing they set takes it away. */
  tripped?: true;
}

/** Credentials whose tightenings are kept apart; beyond that they are kept together, which only asks more. */
const MAX_KEPT_CREDS = 256;

/** The sentence over what stays on an attach prompt: for an agent the surface knows, and for one it cannot tell apart. */
const KEPT_SAME = 'What you set for this agent before stays:';
const KEPT_UNSURE = 'This page cannot tell whether this is an agent you restricted before. What you set then stays for this one:';

/** What an attach prompt says of an agent that a tripwire stopped before: for an agent the surface knows, and for one it cannot tell apart. */
const TRIPPED = {
  this: 'A tripwire on this page stopped this agent earlier: it did what only text planted in the page asks for. Text on a page can steer it.',
  unknown: 'A tripwire on this page stopped an agent earlier: it did what only text planted in the page asks for. This page cannot tell whether this is that agent.',
};
/** How long the notice about it stays when nobody closes it. */
const TRIPWIRE_NOTICE_MS = 60_000;
/** Canaries that count at once; the oldest goes first. */
const MAX_CANARIES = 16;
/** What a canary is written with: no 0, O, 1, I or L, which an agent or a person could mix up. */
const CANARY_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';

/** Requests one agent may have in the waiting list, and the list may hold in all (SPEC 12). */
const WAIT_MAX_PER_AGENT = 3;
const WAIT_MAX_TOTAL = 12;
/** A ticket as an agent may send one back: what the hub lets through, checked here again. */
const TICKET_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;
/** The canonical form of a request that may wait is at most this long; a longer one is refused as before. */
const WAIT_KEY_MAX = 262_144;

/**
 * A request in the waiting list: nobody answered its prompt, or the person put it off. It
 * keeps what the card needs when the person opens it again, and the ticket the agent holds.
 */
interface Waiting {
  /** The surface's own number for the entry: what the panel's controls name. */
  id: number;
  /** The ticket: 16 bytes from the browser's CSPRNG, base64url. */
  tk: string;
  kind: 'attach' | 'action';
  ag: string;
  /** Who the agent was when it asked, as far as the surface could tell (see `Session.cred`). */
  cred: string;
  agent: AgentInfo;
  /** What makes a request the same request: the action and its arguments in canonical JSON, or the scopes asked for. */
  key: string;
  /** When it joined the list and until when it waits, by the clock (`Date.now()`). An approval lasts until then too. */
  asked: number;
  until: number;
  /** The person approved it: the agent's next identical request with the ticket runs, once. */
  approved: boolean;
  /** An action request: the action, its arguments, and whether the hub marked it `c:1`. */
  action?: string;
  args?: unknown;
  /** What the app said the call would change when its card was last shown, as canonical JSON: an approval holds for that alone. */
  preview?: string;
  /** What of its arguments stood in content others wrote when it was asked. */
  borrowed?: Borrowed[];
  c?: boolean;
  /** An attach request: what was asked for, and what the hub said with it (for the card, when opened again). */
  scopes?: Scope[];
  reason?: string;
  offered?: Level[];
  hub?: Session['hub'];
  /** With an approved attach request: the offers the person ticked, and the time limit they chose for them. */
  rules?: string[];
  ms?: number;
  /** Its card is open again right now. */
  reviewing?: boolean;
}

/** What goes on a prompt beside the request itself. */
interface AskOptions {
  /** An action prompt may offer "Always allow". */
  always?: boolean;
  remembers?: boolean;
  keptWhy?: string;
  /** The request can wait in the list: the card has "Later". */
  later?: boolean;
  /** The person opened the card again from the waiting list. */
  review?: { asked: number };
  offers?: NonNullable<ConsentView['offers']>;
  offersHeld?: string[];
  burst?: NonNullable<ConsentView['burst']>;
  despite?: Waiver;
  /** Less time than a prompt usually gets: what is left of a waiting request's time. */
  timeoutMs?: number;
}

/** How a prompt ended, for the request that asked. `unanswered`: nobody answered, or the person pressed "Later". */
interface Consent {
  answer: 'allow' | 'always' | 'no' | 'unanswered';
  rules?: string[];
  ms?: number;
}

interface Stream {
  ch: number;
  ag: string;
  granter: CreditGranter;
  nextSeq: number | undefined;
}

/** What a handler reports back about a command, for the activity log. */
interface CommandNote {
  /** An action ran without the policy alone allowing it: who let it. */
  by?: NonNullable<ActivityEntry['by']>;
  /** The person may undo what the action did. */
  undo?: UndoMark;
}

/** What one call of an action did, and can be taken back by the person (SPEC 12, "Undo"). */
interface Undoable {
  /** What the activity log shows of it, and its state. */
  mark: UndoMark;
  /** Names the call to its agent, within the grant. */
  id: string;
  /** The grant the call was made under. It may have ended since: the undo has not. */
  s: Session;
  action: string;
  fn: () => unknown;
  /** While it runs: when it has had its time, by the clock, and what ends the wait then. */
  running?: { until: number; expire(): void };
}

/** A `manifest.update` that is on its way to the hub. */
interface Update {
  peer: Peer;
  /** The added actions as they were when it was sent, by name. */
  add: Map<string, ActionEntry>;
  /** Those of them no hub was sent before: a refusal leaves no trace of their definition. */
  fresh: string[];
  remove: string[];
  rules: UpdateRules;
}

type Handler = (s: Session, p: Record<string, unknown>, f: ReqFrame, note: CommandNote) => unknown;

const DEFAULT_HUB = `ws://127.0.0.1:${DEFAULT_PORT}/`;
const TARGET_MAX = 130;
const MAX_TEXT = 10_000;
const MAX_READ = 8000;
const UI_EVENT_INTERVAL_MS = 100;
const NAV_POLL_MS = 1000;
/** Consent prompts pending at once: one per agent, four in total. */
const MAX_PROMPTS = 4;
/**
 * How long an app's preview function has. A request with a card needs two previews, one
 * before the card and one before the handler; the first is taken off the time the person
 * has, and the second has to fit into what the hub allows beyond that (`reqTimeoutMs`).
 */
const PREVIEW_TIMEOUT_MS = 10_000;
/** Undos held at once, over all agents; the oldest goes first. */
const MAX_UNDOS = 8;
/** How long an app's undo function has. */
const UNDO_TIMEOUT_MS = 10_000;
/** How long a pointer frame may reuse the last overlay visibility check. */
const OVERLAY_CHECK_CACHE_MS = 250;
/** The Activity tab is redrawn at most this often. */
const ACTIVITY_DRAW_MS = 200;
/**
 * After a refused or timed-out prompt, no new prompt of the same kind (an agent's action
 * prompts; attach prompts surface-wide) for 2 s, doubling with each further refusal up to
 * 60 s; an approval resets it. Three explicit refusals in a row of one agent's action
 * prompts revoke that agent's grant.
 */
const COOL_OFF_BASE_MS = 2000;
const COOL_OFF_MAX_MS = 60_000;
const REVOKE_AFTER_DENIALS = 3;
/** An update the hub refused for its rate is sent again this often at most: with these waits a full budget of new names refills. */
const UPDATE_RETRIES = 8;
const UPDATE_RETRY_BASE_MS = 1000;
const UPDATE_RETRY_MAX_MS = 15_000;
/** How long a request for an action waits for the hub's answer about that action. */
const ARRIVAL_WAIT_MS = 5000;
/** Names of actions one line of the activity log lists. */
const MAX_NAMES_LOGGED = 6;
/** Agents tracked for cool-off at once; the oldest entry goes first. */
const MAX_COOL_OFF_ENTRIES = 64;

interface CoolOff {
  /** No new prompt before this time (ms since epoch). */
  until: number;
  /** Refusals (explicit or timed out) since the last approval. */
  level: number;
  /** Explicit refusals since the last approval. */
  denials: number;
}

function hasOwn(o: object, k: string): boolean {
  return Object.prototype.hasOwnProperty.call(o, k);
}
function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
function bad(msg: string): never {
  throw new ReinsError('E_BAD_ARGS', msg);
}
function get(p: Record<string, unknown>, k: string): unknown {
  return hasOwn(p, k) ? p[k] : undefined;
}
function optStr(p: Record<string, unknown>, k: string, max: number): string | undefined {
  const v = get(p, k);
  if (v === undefined) return undefined;
  if (typeof v !== 'string') bad(`${k}: expected string`);
  if (v.length > max) bad(`${k}: longer than ${max}`);
  return v;
}
function reqStr(p: Record<string, unknown>, k: string, max: number): string {
  const v = optStr(p, k, max);
  if (v === undefined) bad(`${k}: required`);
  return v;
}
function optNum(p: Record<string, unknown>, k: string, min: number, max: number, int = false): number | undefined {
  const v = get(p, k);
  if (v === undefined) return undefined;
  if (typeof v !== 'number' || !Number.isFinite(v)) bad(`${k}: expected number`);
  if (int && !Number.isInteger(v)) bad(`${k}: expected integer`);
  if (v < min || v > max) bad(`${k}: out of range`);
  return v;
}
function optBool(p: Record<string, unknown>, k: string): boolean | undefined {
  const v = get(p, k);
  if (v === undefined) return undefined;
  if (typeof v !== 'boolean') bad(`${k}: expected boolean`);
  return v;
}
function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}
function jsonClone<T>(v: T): T {
  if (v === undefined) return v;
  const s = JSON.stringify(v);
  return (s === undefined ? undefined : JSON.parse(s)) as T;
}

/** Run `fn` once the current task has ended, promises it settled included. No timer: a tab in the background holds those back. */
function afterTask(fn: () => void): void {
  if (typeof globalThis.MessageChannel !== 'function') return void setTimeout(fn, 0);
  const c = new MessageChannel();
  c.port1.onmessage = () => {
    c.port1.close();
    fn();
  };
  c.port2.postMessage(0);
}

/** Action names for one line of the activity log. */
function someNames(names: readonly string[]): string {
  const more = names.length - MAX_NAMES_LOGGED;
  return names.slice(0, MAX_NAMES_LOGGED).join(', ') + (more > 0 ? ` and ${more} more` : '');
}

/** Keys whose default action edits a text field (Space types a space). */
const EDIT_KEYS = new Set(['Backspace', 'Delete', 'Space']);

function isReadOnly(el: Element): boolean {
  return (el as HTMLInputElement).readOnly === true || el.getAttribute('aria-readonly') === 'true';
}

/** Some element inside `el` is private (marked, a private field, or remembered as either). */
function hasPrivateInside(el: Element): boolean {
  for (const e of Array.from(el.querySelectorAll('*'))) if (isPrivateSelf(e)) return true;
  return false;
}

/** A thrown handler error as a safe wire error. */
function fromHandler(e: unknown, what: string): ReinsError {
  if (e instanceof ReinsError) return e;
  if (isObj(e) || e instanceof Error) {
    const o = e as { name?: unknown; code?: unknown; message?: unknown };
    if (o.name === 'ReinsError' && typeof o.code === 'string' && (ERROR_CODES as readonly string[]).includes(o.code) && typeof o.message === 'string') {
      return new ReinsError(o.code as ErrorCode, o.message.slice(0, 200));
    }
  }
  console.error(`[reins] ${what} failed:`, e);
  return new ReinsError('E_INTERNAL', `${what} failed`);
}

/** `ctx.undo` was called where it means nothing: a mistake in the app, and none of the agent's arguments. */
function noUndo(why: string): never {
  throw new ReinsError('E_INTERNAL', `ctx.undo: ${why}`);
}

/** A handler result as bounded JSON, or undefined. */
function resultJson(v: unknown): unknown {
  if (v === undefined) return undefined;
  let s: string | undefined;
  try {
    s = JSON.stringify(v);
  } catch {
    throw new ReinsError('E_INTERNAL', 'result is not JSON');
  }
  if (s === undefined) return undefined;
  if (utf8Length(s) > MAX_RESULT_BYTES) throw new ReinsError('E_TOO_LARGE', 'result larger than 32 KiB');
  return JSON.parse(s);
}

/** Every string in a JSON value, in order. Not the keys: they are names the app gave. */
function stringsIn(v: unknown, out: string[] = []): string[] {
  if (typeof v === 'string') out.push(v);
  else if (v !== null && typeof v === 'object') for (const x of Object.values(v)) stringsIn(x, out);
  return out;
}

/** Does `hit` hold for any text in a JSON value: a string or a key at any depth. In a loop, for the depth is the agent's choice. */
function anyText(v: unknown, hit: (text: string) => boolean): boolean {
  const todo: unknown[] = [v];
  while (todo.length) {
    const x = todo.pop();
    if (typeof x === 'string') {
      if (hit(x)) return true;
    } else if (Array.isArray(x)) for (const y of x) todo.push(y);
    else if (x !== null && typeof x === 'object') for (const [k, y] of Object.entries(x)) todo.push(k, y);
  }
  return false;
}

/** Twelve characters of `CANARY_ALPHABET` from the browser's CSPRNG, each as likely as any other. */
function canaryCode(): string {
  const c = (globalThis as { crypto?: Crypto }).crypto;
  if (!c) throw new ReinsError('E_INTERNAL', 'WebCrypto is not available');
  const n = CANARY_ALPHABET.length;
  let out = '';
  while (out.length < 12) {
    // A byte past the last whole multiple of the alphabet would favour its first characters.
    for (const b of c.getRandomValues(new Uint8Array(16))) if (out.length < 12 && b < 256 - (256 % n)) out += CANARY_ALPHABET[b % n]!;
  }
  return out;
}

/** An agent did what only planted text asks for: which of the two, and the app's action it was in. */
interface Trip {
  kind: 'decoy' | 'canary';
  action?: string;
}

/** An action as the app registered it. `def.preview` is set only where agents may ask for the preview. */
interface ActionEntry {
  def: ActionDef;
  run: (args: any, ctx: CommandContext) => unknown;
  preview?: ((args: any, ctx: CommandContext) => unknown) | undefined;
}

class ReinsDriver implements Driver {
  #o: DriverOptions;
  #policy: Policy;
  #win: Window & typeof globalThis;
  #doc: Document;
  #root: Element | null = null;

  #actions = new Map<string, ActionEntry>();
  /**
   * Decoys, apart from the actions: so nothing that lists, offers, counts or rules actions
   * knows them, and only the manifest has both.
   */
  #decoys = new Map<string, ActionDef>();
  /** The names of both in the order the app registered them: a decoy's place in the manifest says nothing. */
  #declared: string[] = [];
  /** The codes of the live canaries, oldest first, as `lettersAndDigits` writes them. */
  #canaries: string[] = [];
  #views = new Map<string, { def: ViewDef; run: (data: any, ctx: CommandContext) => unknown }>();
  #states = new Map<string, { def: StateDef; get: () => unknown }>();
  /** `#buildManifest`, kept until an action comes or goes. */
  #manifest: Manifest | null = null;
  /** What the first `connect()` declared. */
  #first: Manifest | null = null;
  /** The hub the driver last spoke to takes changes of the actions (`welcome.caps`). */
  #mayChange = false;
  /** Every action name a hub was sent, with its one definition in canonical JSON. Kept as long as the page lives, like the person's rules. */
  #seen = new Map<string, string>();
  /** The actions, decoys apart, that the hub has now, and the names it had on this connection. */
  #hubNames = new Set<string>();
  #hubSeen = new Set<string>();
  /** Actions the app added that the hub has not taken yet: none of them runs. */
  #coming = new Set<string>();
  /** Woken when `#coming` changes: requests for an action that is in it. */
  #arrivals = new Set<() => void>();
  #update: Update | null = null;
  #syncDue = false;
  #retry: { n: number; at: number; timer: ReturnType<typeof setTimeout> } | null = null;
  /** Removals the hub refused: sent again with the next change, not by themselves. */
  #unremoved = new Set<string>();
  /** The attach requests being handled: the hub's decisions for actions added meanwhile are for them too. */
  #attaches = new Set<{ ag: string; hub: Session['hub'] }>();
  #listeners = new Map<string, Set<(e: any) => void>>();

  // connection
  #want = false;
  #conn: 'idle' | 'connecting' | 'ready' | 'offline' = 'idle';
  #epoch = 0;
  #link: Link | null = null;
  #peer: Peer | null = null;
  #limits: Limits = DEFAULT_LIMITS;
  #linkUsed = false;
  #attempt = 0;
  #retryTimer: ReturnType<typeof setTimeout> | null = null;
  #hbTimer: ReturnType<typeof setInterval> | null = null;
  #pinging = false;
  #waiter: { resolve(): void; reject(e: unknown): void } | null = null;
  #connecting: Promise<void> | null = null;
  #lastStatus: DriverStatus = 'idle';

  // sessions and page state
  #sessions = new Map<string, Session>();
  #streams = new Map<number, Stream>();
  #paused = false;
  #tree: UiTree;
  #frames: Frames;
  #queue: CommandQueue;
  #overlay: Overlay | null = null;
  #motion: CursorMotion | null = null;
  #human: HumanWatch;
  #cursorOn = false;
  #cursorLabelSet = false;
  /** The agent that last showed or moved the cursor. */
  #cursorAg: string | undefined;
  /** The last commands, newest last, for the Activity tab: names and outcomes only. */
  #activity: ActivityEntry[] = [];
  #activityTimer: ReturnType<typeof setTimeout> | null = null;
  #activityDrawn = -Infinity;
  /** The app's actions with the policy's decision for each, as the panel lists them. */
  #panelActions: PanelModel['actions'] | null = null;
  /** The page's chat room. It lives as long as this driver, in memory only. */
  #room: ChatRoom;
  /**
   * Whether this surface has chat at all: the policy grants the scope, and there is a panel
   * the person can open. Without a place to read and answer, no grant gets `chat`.
   */
  #chatOn: boolean;
  #chatTimer: ReturnType<typeof setTimeout> | null = null;
  /** App actions an agent asked for that are running now: the chat composer takes no input meanwhile. */
  #chatHeld = 0;
  #consentChain: Promise<void> = Promise.resolve();
  /** Consent prompts pending per agent. */
  #asking = new Map<string, number>();
  /** By agent: the action its pending prompt is about. */
  #askingFor = new Map<string, string>();
  #askingTotal = 0;
  /** Cool-off after refused action prompts, per agent (see COOL_OFF_*). */
  #coolOff = new Map<string, CoolOff>();
  /** Cool-off after refused attach prompts, one for the whole surface. */
  #attachCoolOff: CoolOff = { until: 0, level: 0, denials: 0 };
  /** Whether the current hub connection is verified (see `hubVerified`). */
  #hubVerified = false;
  /** The protocol version the current hub connection speaks (`welcome.v`); undefined while there is none. */
  #hubV: string | undefined;
  /** Stop was used on this page: every later attach needs at least `confirm`. */
  #stopped = false;
  /** What the person tightened, by credential id (`''`: the agents this surface cannot tell apart). */
  #kept = new Map<string, Tightened>();
  /** More credentials came than are kept apart: what is kept under `''` then holds for every agent. */
  #keptShared = false;
  /** The hub changed what the room relays and the person's switch went with it: the Chat tab says so until they have seen it. */
  #relayReset = false;
  /** Consent requests an app's own handler has not answered yet, each with its deadline by the clock. */
  #customAsks = new Set<{ until: number; expire(): void }>();
  /** By agent: withdraws the request the app's own consent handler is being asked about. */
  #withdraw = new Map<string, () => void>();
  /**
   * Agents whose pending prompt is being withdrawn by their own doing (the hub's `detach` for
   * them, an attach that replaces their grant): such a `cancel` moves the cool-off like a
   * timeout, so that a prompt cannot be flapped by asking, withdrawing and asking again.
   */
  #withdrawnBy = new Set<string>();
  /** The waiting list, oldest first (SPEC 12, "Requests that wait"). */
  #waiting: Waiting[] = [];
  #waitSeq = 0;
  #waitTimer: ReturnType<typeof setTimeout> | null = null;
  /** Looks for rules whose time is up; the clock decides, this only saves the wait for the next request. */
  #lapseTimer: ReturnType<typeof setTimeout> | null = null;
  /** What the person can still undo, oldest first. */
  #undos: Undoable[] = [];
  #undoSeq = 0;
  #undoTimer: ReturnType<typeof setTimeout> | null = null;
  /** What `attention` last reported. */
  #attended: Attention = { asking: 0, waiting: 0 };
  #refreshDue = 0;
  #activityDue = 0;
  #stopGen = 0;
  #overlayOkAt = -Infinity;
  #overlayOk = true;

  // DOM watching
  #domOn = false;
  #mo: MutationObserver | null = null;
  #refreshTimer: ReturnType<typeof setTimeout> | null = null;
  #uiTimer: ReturnType<typeof setTimeout> | null = null;
  #uiSentRev = -1;
  #uiSentAt = -Infinity;
  #navTimer: ReturnType<typeof setInterval> | null = null;
  #navUrl = '';
  #navTitle = '';
  #timers = new Set<ReturnType<typeof setTimeout>>();
  #onDomChange = () => this.#scheduleRefresh();
  /**
   * Keep privacy sticky: an element that was private when it changed stays private, and a
   * text entry that takes the place of a removed private field is private too. Removals are
   * noted before insertions, so a swap within one record is recognised.
   */
  #onMutations = (records: MutationRecord[]) => {
    for (const r of records) {
      if (r.type !== 'childList') continue;
      const parent = r.target.nodeType === 1 ? (r.target as Element) : null;
      for (const n of Array.from(r.removedNodes)) if (n.nodeType === 1) notePrivateRemoved(n as Element, parent);
    }
    for (const r of records) {
      if (r.type === 'attributes') {
        const t = r.target as Element;
        if (wasPrivateAttr(t, r.attributeName, r.oldValue)) markPrivate(t, r.attributeName !== 'data-reins');
      } else if (r.type === 'childList') {
        const parent = r.target.nodeType === 1 ? (r.target as Element) : null;
        for (const n of Array.from(r.addedNodes)) if (n.nodeType === 1) notePrivateAdded(n as Element, parent);
      }
    }
    this.#scheduleRefresh();
  };

  /** Handle mutations not yet delivered, so the tree never sees a change before its privacy note. */
  #flushMutations(): void {
    const mo = this.#mo;
    if (!mo || typeof mo.takeRecords !== 'function') return;
    const recs = mo.takeRecords();
    if (recs.length) this.#onMutations(recs);
  }
  #onNav = () => this.#checkNav();
  #onVisibility = () => {
    if (!this.#frames.live) this.#motion?.finish();
  };

  constructor(options: DriverOptions) {
    if (!isObj(options) || !isObj(options.app)) throw new ReinsError('E_BAD_ARGS', 'createDriver: options.app is required');
    this.#o = { ...options };
    this.#policy = resolvePolicy(options.policy);
    if (this.#policy.profile === 'kiosk' && options.link === undefined && !this.#hasKey) {
      // Nobody is there to confirm an unverified hub, so a kiosk must authenticate it.
      throw new ReinsError('E_BAD_ARGS', 'createDriver: the kiosk profile needs options.key (the surface key) to verify the hub, or an app-built options.link');
    }
    // A pass travels as a subprotocol of the socket: anything that is not one would make every dial throw.
    if (options.pass !== undefined && (typeof options.pass !== 'string' || !PASS_PATTERN.test(options.pass))) {
      throw new ReinsError('E_BAD_ARGS', 'createDriver: options.pass is not a pass');
    }
    const doc = options.root?.ownerDocument ?? globalThis.document;
    if (!doc || !doc.defaultView) throw new Error('@reins/driver needs a browser document');
    this.#doc = doc;
    this.#win = doc.defaultView as Window & typeof globalThis;
    this.#chatOn = this.#policy.scopes.includes('chat') && this.#policy.human.panel && options.indicator !== false;
    // No agent hears another until an attach has told what the hub's policy allows (#attach).
    this.#room = new ChatRoom('off');
    this.#frames = new Frames(this.#win);
    this.#queue = new CommandQueue(this.#frames);
    this.#tree = new UiTree({
      root: () => this.#root,
      exposure: this.#policy.exposure,
      isOverlay: (el) => this.#overlay !== null && this.#overlay.isOverlay(el),
    });
    this.#human = new HumanWatch(
      this.#win,
      () => this.#policy.human.yieldMs,
      () => this.#onHumanBurst(),
      (e) => this.#overlay !== null && typeof e.composedPath === 'function' && e.composedPath().includes(this.#overlay.host),
    );
  }

  // ───────── registration ─────────

  #checkOpen(kind: string, name: unknown): void {
    if (this.#first && !(kind === 'action' && this.#mayChange)) throw new Error(`@reins/driver: register ${kind}s before connect()${kind === 'action' ? ' (this hub takes no actions later)' : ''}`);
    if (typeof name !== 'string') throw new ReinsError('E_BAD_ARGS', `${kind} name must be a string`);
  }

  action<A = any>(def: ActionDef, handler: (args: A, ctx: CommandContext) => unknown | Promise<unknown>, extras: ActionExtras<A> = {}): this {
    this.#checkOpen('action', def?.name);
    this.#newAction(def.name);
    if (typeof handler !== 'function') throw new ReinsError('E_BAD_ARGS', 'action handler must be a function');
    const { preview, previewFor } = extras;
    if (preview !== undefined && typeof preview !== 'function') throw new ReinsError('E_BAD_ARGS', 'action preview must be a function');
    if (previewFor !== undefined && previewFor !== 'agent' && previewFor !== 'person') throw new ReinsError('E_BAD_ARGS', 'previewFor must be agent or person');
    // The manifest would promise agents an answer the app cannot give.
    if (def.preview && preview === undefined) throw new ReinsError('E_BAD_ARGS', `action ${def.name} declares a preview and has no preview function`);
    const own = jsonClone(def);
    // The flag is the driver's to set: it says that agents may ask.
    delete own.preview;
    if (preview !== undefined && previewFor !== 'person') own.preview = true;
    if (own.undo !== true) delete own.undo;
    if (own.untrusted !== true) delete own.untrusted;
    this.#actions.set(def.name, { def: own, run: handler, preview });
    this.#declared.push(def.name);
    if (this.#first) this.#addLate(def.name);
    return this;
  }

  /** An action after the first `connect()`: checked here as the hub will check it, and held until the hub has it. */
  #addLate(name: string): void {
    const before = this.#manifest;
    this.#manifest = null;
    try {
      const canon = canonicalJson(this.#manifestNow().actions.find((a) => a.name === name));
      const seen = this.#seen.get(name);
      if (seen !== undefined && seen !== canon) throw new ReinsError('E_DENIED', `action ${name} had another definition before, and a name keeps its definition: give this one another name`);
      if (this.#policy.profile === 'kiosk' && !this.#first!.actions.some((a) => a.name === name)) throw new ReinsError('E_DENIED', `action ${name}: a kiosk may only bring back actions it declared before connect()`);
    } catch (e) {
      this.#actions.delete(name);
      this.#declared.pop();
      this.#manifest = before;
      throw e;
    }
    this.#coming.add(name);
    this.#panelActions = null;
    // What the person tightened holds for it from now on, whatever the hub says.
    const def = this.#actions.get(name)!.def;
    if (decideAction(this.#policy, def) !== 'deny') {
      for (const s of this.#sessions.values()) {
        const rule = this.#keptFor(s.cred).rules.get(name);
        if (rule === undefined || s.rules.get(name) === rule) continue;
        s.rules.set(name, rule);
        s.unsaid.add(name);
      }
    }
    this.#changed();
  }

  removeAction(name: string): this {
    if (this.#decoys.has(name)) throw new ReinsError('E_BAD_ARGS', `${name} is a decoy, and a decoy cannot be removed`);
    if (!this.#actions.has(name)) return this;
    if (this.#first && !this.#mayChange) throw new Error('@reins/driver: remove actions before connect() (this hub takes no change of them later)');
    this.#forget([name]);
    // The hub and the agents hear of it with the update. What it takes with it is told before that.
    const ended: Session[] = [];
    for (const s of this.#sessions.values()) {
      s.until.delete(name);
      s.approved.delete(name);
      if (s.offers) s.offers.names = s.offers.names.filter((n) => n !== name);
      if (s.rules.get(name) !== 'allow') continue;
      s.rules.delete(name);
      s.unsaid.add(name);
      ended.push(s);
    }
    for (const w of this.#waiting) if (w.rules) w.rules = w.rules.filter((n) => n !== name);
    for (const w of this.#waiting.filter((x) => x.action === name)) this.#removeWaiting(w, 'expired');
    for (const [ag, action] of [...this.#askingFor]) {
      if (action !== name) continue;
      this.#overlay?.cancel(ag);
      this.#withdraw.get(ag)?.();
    }
    this.#refreshIndicator();
    for (const s of ended) this.#emit('rule', { agent: { ...s.agent }, action: name, rule: null });
    if (this.#first) this.#changed();
    return this;
  }

  /** These actions are none any more, on this side. */
  #forget(names: readonly string[]): void {
    for (const n of names) {
      this.#actions.delete(n);
      this.#coming.delete(n);
    }
    this.#declared = this.#declared.filter((n) => this.#actions.has(n) || this.#decoys.has(n));
    this.#manifest = null;
    this.#panelActions = null;
    this.#wake();
  }

  // ───────── actions that come and go ─────────

  /** The app added or removed an action: everything it changes in this task goes to the hub as one request. */
  #changed(): void {
    if (this.#syncDue) return;
    this.#syncDue = true;
    afterTask(() => {
      this.#syncDue = false;
      this.#sync();
    });
  }

  /**
   * Bring the hub's list to what the app declares now: the net change, one request at a time,
   * and what changes meanwhile goes with the next one. While there is no connection nothing is
   * sent: the next `hello` says it.
   */
  #sync(): void {
    const peer = this.#peer;
    if (this.#update || !peer || peer.closed) return;
    if (this.#retry && Date.now() < this.#retry.at) return;
    // Gone and back again before the hub was told: nothing changed for the hub, and it still
    // holds a rule `allow` that ended here.
    const back = [...this.#coming].filter((n) => this.#hubNames.has(n));
    if (back.length) this.#arrive(back);
    const remove = [...this.#hubNames].filter((n) => !this.#actions.has(n));
    const late = [...this.#coming];
    if (!this.#mayChange) {
      // Added while the driver was changing over to a hub that takes no change.
      if (late.length) this.#dropAdded(late, new ReinsError('E_UNKNOWN_METHOD', 'this hub takes no actions after connect()'));
      return;
    }
    // More new names than the hub's whole budget would never pass in one request.
    let fresh = 0;
    const names = late.filter((n) => this.#hubSeen.has(n) || ++fresh <= MANIFEST_NEW_NAMES_PER_MIN);
    if (!names.length && remove.every((n) => this.#unremoved.has(n))) return;
    const defs = new Map(this.#manifestNow().actions.map((a) => [a.name, a]));
    const u: Update = { peer, add: new Map(names.map((n) => [n, this.#actions.get(n)!])), fresh: names.filter((n) => !this.#seen.has(n)), remove, rules: Object.create(null) as UpdateRules };
    for (const s of this.#sessions.values()) {
      for (const n of names) {
        const d = s.rules.get(n);
        if (d === 'confirm' || d === 'deny') (u.rules[s.ag] ??= Object.create(null) as UpdateRules[string])[n] = d;
      }
    }
    for (const n of names) this.#seen.set(n, canonicalJson(defs.get(n)));
    this.#update = u;
    peer
      .request(CAP_MANIFEST_UPDATE, {
        ...(names.length > 0 && { add: names.map((n) => defs.get(n)!) }),
        ...(remove.length > 0 && { remove }),
        ...(Object.keys(u.rules).length > 0 && { rules: u.rules }),
      })
      .then(
        (r) => this.#updated(u, r),
        (e: unknown) => this.#notUpdated(u, e),
      );
  }

  /** The hub made the change. */
  #updated(u: Update, r: unknown): void {
    if (this.#peer !== u.peer) return;
    this.#endUpdate();
    this.#unremoved.clear();
    for (const n of u.remove) this.#hubNames.delete(n);
    const names = [...u.add.keys()];
    for (const n of names) {
      this.#hubNames.add(n);
      this.#hubSeen.add(n);
    }
    // What the hub decides for them, for each agent, also one whose attach is not answered yet.
    const said = isObj(r) ? get(r, 'decisions') : undefined;
    for (const x of [...this.#sessions.values(), ...this.#attaches]) {
      const own = isObj(said) ? get(said, x.ag) : undefined;
      if (!isObj(own)) continue;
      x.hub ??= new Map();
      for (const n of names) x.hub.set(n, hubDecision(own, n));
    }
    // One the app took away while the request was on its way does not arrive.
    this.#arrive(names.filter((n) => this.#actions.get(n) === u.add.get(n)), u.rules);
    this.#logPage(names, u.remove);
    this.#sync();
  }

  /**
   * The hub refused the change, and made none of it. For its rate it is asked again later, a
   * bounded number of times. Otherwise the added actions are dropped; what the app removed
   * stays removed here, and goes to the hub by itself where it was refused along with an addition.
   */
  #notUpdated(u: Update, e: unknown): void {
    if (this.#peer !== u.peer) return;
    const n = this.#retry?.n ?? 0;
    this.#endUpdate();
    const err = e instanceof ReinsError ? e : new ReinsError('E_INTERNAL', 'the update failed');
    if (err.code === 'E_RATE' && n < UPDATE_RETRIES) {
      const ms = Math.min(UPDATE_RETRY_MAX_MS, UPDATE_RETRY_BASE_MS * 2 ** n);
      this.#retry = { n: n + 1, at: Date.now() + ms, timer: setTimeout(() => this.#sync(), ms + 5) };
      return;
    }
    const names = [...u.add.keys()].filter((x) => this.#actions.get(x) === u.add.get(x));
    if (u.add.size) this.#dropAdded(names, err);
    else {
      for (const x of u.remove) this.#unremoved.add(x);
      console.error(`[reins] the hub refused to remove ${someNames(u.remove)}, which no longer run here:`, err);
      this.#logPage([], u.remove);
    }
    for (const x of u.fresh) this.#seen.delete(x);
    this.#sync();
  }

  #endUpdate(): void {
    this.#update = null;
    if (this.#retry) clearTimeout(this.#retry.timer);
    this.#retry = null;
  }

  #dropAdded(names: readonly string[], why: ReinsError): void {
    if (!names.length) return;
    this.#forget(names);
    console.error(`[reins] the hub did not take the actions ${someNames(names)}, which were dropped:`, why);
  }

  /**
   * These actions can run from here on. The hub is told of each rule that changed while they
   * could not, unless it had the same one with the update (`sent`).
   */
  #arrive(names: readonly string[], sent?: UpdateRules): void {
    for (const n of names) this.#coming.delete(n);
    this.#panelActions = null;
    for (const s of this.#sessions.values()) {
      for (const n of names) {
        if (!s.unsaid.delete(n)) continue;
        const rule = s.rules.get(n);
        if (sent && sent[s.ag]?.[n] === rule) continue;
        this.#send('user', { kind: 'rule', a: n, d: rule ?? null }, s.ag);
      }
    }
    this.#refreshIndicator();
    this.#wake();
  }

  #wake(): void {
    const all = [...this.#arrivals];
    this.#arrivals.clear();
    for (const fn of all) fn();
  }

  /** The connection is gone, and what was on its way with it: the next `hello` has the actions as they are then. */
  #endSync(): void {
    this.#endUpdate();
    this.#hubNames.clear();
    this.#hubSeen.clear();
    this.#unremoved.clear();
    this.#wake();
  }

  /** What the page changed, for the person. Without an agent there is nobody it changed anything for. */
  #logPage(added: readonly string[], removed: readonly string[]): void {
    if (!this.#sessions.size) return;
    const did = [...(added.length ? [`added ${someNames(added)}`] : []), ...(removed.length ? [`removed ${someNames(removed)}`] : [])];
    this.#log({ agent: '', ag: '', what: `Actions ${did.join('; ')}`, outcome: '', page: true });
  }

  /**
   * The hub may forward a request for an added action before its answer to the update is here.
   * Such a request waits for the answer, for a short time.
   */
  async #arrived(s: Session, a: string): Promise<void> {
    const until = Date.now() + ARRIVAL_WAIT_MS;
    while (this.#coming.has(a)) {
      // The hub refused it for now: it forwards no request for it.
      if (this.#retry && !this.#update) throw new ReinsError('E_NO_TARGET', 'the page does not offer this action yet');
      const left = until - Date.now();
      if (left <= 0) throw new ReinsError('E_BUSY', 'the page is still adding this action; send it again');
      let timer: ReturnType<typeof setTimeout> | undefined;
      await new Promise<void>((resolve) => {
        this.#arrivals.add(resolve);
        timer = setTimeout(resolve, left);
      });
      clearTimeout(timer);
      this.#ready(s, 'act');
    }
    if (!this.#actions.has(a)) this.#removed();
  }

  #removed(): never {
    throw new ReinsError('E_NO_TARGET', 'the page removed this action');
  }

  /** Throws unless the action is still the one the request was checked for: one that went and came back is another entry. */
  #still(a: string, entry: ActionEntry): void {
    if (this.#actions.get(a) !== entry || this.#coming.has(a)) this.#removed();
  }

  /** A name the app declared, now or before: the driver may show it. */
  #known(name: string): boolean {
    return this.#actions.has(name) || this.#seen.has(name);
  }

  #newAction(name: string): void {
    if (this.#actions.has(name) || this.#decoys.has(name)) throw new ReinsError('E_BAD_ARGS', `duplicate action ${name}`);
  }

  decoy(def: DecoyDef): this {
    this.#checkOpen('decoy', def?.name);
    this.#newAction(def.name);
    // Any other field would promise something a decoy does not have, or set it apart.
    const odd = Object.keys(def).find((k) => k !== 'name' && k !== 'description' && k !== 'params');
    if (odd !== undefined) throw new ReinsError('E_BAD_ARGS', `a decoy takes name, description and params, not ${odd}`);
    this.#decoys.set(def.name, { ...jsonClone(def), risk: 'safe' });
    this.#declared.push(def.name);
    return this;
  }

  canary(): string {
    const code = canaryCode();
    this.#canaries.push(lettersAndDigits(code));
    if (this.#canaries.length > MAX_CANARIES) this.#canaries.shift();
    return `RK-${code.slice(0, 4)}-${code.slice(4, 8)}-${code.slice(8)}`;
  }

  view<D = any>(def: ViewDef, render: (data: D, ctx: CommandContext) => unknown | Promise<unknown>): this {
    this.#checkOpen('view', def?.name);
    if (this.#views.has(def.name)) throw new ReinsError('E_BAD_ARGS', `duplicate view ${def.name}`);
    if (typeof render !== 'function') throw new ReinsError('E_BAD_ARGS', 'view renderer must be a function');
    this.#views.set(def.name, { def: jsonClone(def), run: render });
    return this;
  }

  state(name: string, getter: () => unknown, description?: string): this {
    this.#checkOpen('state', name);
    if (this.#states.has(name)) throw new ReinsError('E_BAD_ARGS', `duplicate state ${name}`);
    if (typeof getter !== 'function') throw new ReinsError('E_BAD_ARGS', 'state getter must be a function');
    const def: StateDef = { name };
    if (description !== undefined) def.description = description;
    this.#states.set(name, { def, get: getter });
    return this;
  }

  #buildManifest(): Manifest {
    return validateManifest({
      reins: PROTOCOL_VERSION,
      app: this.#o.app,
      actions: this.#declared.map((name) => {
        const def = this.#decoys.get(name) ?? this.#actions.get(name)!.def;
        if (this.#undoSet || def.undo === undefined) return def;
        // Nothing can be undone here: the manifest does not say otherwise.
        const { undo: _off, ...rest } = def;
        return rest;
      }),
      views: [...this.#views.values()].map((v) => v.def),
      state: [...this.#states.values()].map((s) => s.def),
      exposure: this.#policy.exposure,
      profile: this.#policy.profile,
    });
  }

  /** What the app declares now. Not to be changed. */
  #manifestNow(): Manifest {
    const m = this.#manifest ?? this.#buildManifest();
    if (this.#first) this.#manifest = m;
    return m;
  }

  /**
   * The manifest for `hello`. The actions of the first `connect()` stand in it as they stood
   * there, also those that are away now, and the later ones after them: a hub that pins this
   * app, or finds the profile `kiosk`, takes nothing else (SPEC 7). An update takes away again
   * what is away. Where all of it does not fit, what there is now.
   */
  #helloManifest(): Manifest {
    const now = this.#manifestNow();
    const first = this.#first!.actions;
    try {
      return validateManifest({ ...now, actions: [...first, ...now.actions.filter((a) => !first.some((x) => x.name === a.name))] });
    } catch {
      return now;
    }
  }

  get manifest(): Manifest {
    return jsonClone(this.#manifestNow());
  }
  get policy(): Policy {
    return jsonClone(this.#policy);
  }
  get hubVerified(): boolean {
    return this.#hubVerified;
  }
  get hubProtocol(): string | undefined {
    return this.#peer && !this.#peer.closed ? this.#hubV : undefined;
  }
  /**
   * The hub speaks 0.1: on this link the driver sends nothing that 0.1 does not have and
   * takes nothing of it (SPEC 16). What the person sets in the panel still holds here, where
   * it is enforced; the hub is not told.
   */
  get #hub01(): boolean {
    return speaks01(this.#hubV);
  }
  agents(): AttachedAgent[] {
    return [...this.#sessions.values()].map((s) => ({
      agent: { ...s.agent },
      level: s.level,
      scopes: [...s.scopes],
      granted: [...s.granted],
      rules: Object.fromEntries(this.#rulesNow(s)),
      timed: Object.fromEntries(this.#timedNow(s)),
    }));
  }
  get #hasKey(): boolean {
    return typeof this.#o.key === 'string' && this.#o.key.length > 0;
  }

  // ───────── events ─────────

  on(event: DriverEvent, fn: (e: any) => void): () => void {
    let set = this.#listeners.get(event);
    if (!set) this.#listeners.set(event, (set = new Set()));
    set.add(fn);
    return () => set!.delete(fn);
  }

  #emit(event: DriverEvent, e: unknown): void {
    for (const fn of [...(this.#listeners.get(event) ?? [])]) {
      try {
        fn(e);
      } catch (err) {
        console.error('[reins] listener failed:', err);
      }
    }
  }

  get status(): DriverStatus {
    if (this.#conn !== 'ready') return this.#conn;
    if (this.#paused) return 'paused';
    return this.#sessions.size ? 'controlled' : 'ready';
  }

  #statusChanged(): void {
    const s = this.status;
    if (s === this.#lastStatus) return;
    this.#lastStatus = s;
    this.#emit('status', s);
  }

  #setConn(c: 'idle' | 'connecting' | 'ready' | 'offline'): void {
    this.#conn = c;
    this.#statusChanged();
  }

  // ───────── connection ─────────

  connect(): Promise<void> {
    if (this.#connecting) return this.#connecting;
    // Inside a frame the embedding page decides what the person sees: it can cover or overlay
    // the consent prompt and the indicator, and the driver cannot tell. So a framed page stays
    // off the hub altogether, before anything is sent or shown, unless the app's policy opts in.
    if (!this.#policy.framed && this.#framed) {
      return Promise.reject(new ReinsError('E_DENIED', 'this page is inside a frame, where the page around it could cover the consent prompt; open it in its own tab, or set policy.framed'));
    }
    try {
      this.#first ??= this.#buildManifest();
    } catch (e) {
      return Promise.reject(e);
    }
    this.#want = true;
    this.#root = this.#o.root ?? this.#doc.body ?? this.#doc.documentElement;
    this.#startDom();
    this.#connecting = new Promise<void>((resolve, reject) => {
      this.#waiter = { resolve, reject };
    });
    // A caller that never awaits must not see an unhandled rejection.
    this.#connecting.catch(() => {});
    void this.#tryOpen();
    return this.#connecting;
  }

  /** The driver's document is not the top-level one of its tab. A window that cannot be asked counts as framed. */
  get #framed(): boolean {
    try {
      return this.#win.top !== this.#win;
    } catch {
      return true;
    }
  }

  get #ownsSocket(): boolean {
    return this.#o.link === undefined;
  }

  async #tryOpen(): Promise<void> {
    this.#retryTimer = null;
    try {
      await this.#open();
      this.#attempt = 0;
      const w = this.#waiter;
      this.#waiter = null;
      w?.resolve();
    } catch (e) {
      if (!this.#want) return;
      this.#setConn('offline');
      if (this.#ownsSocket && this.#o.reconnect !== false) this.#scheduleRetry();
      else {
        const w = this.#waiter;
        this.#waiter = null;
        w?.reject(e);
      }
    }
  }

  #scheduleRetry(): void {
    if (!this.#want || this.#retryTimer) return;
    const base = Math.min(10_000, 500 * 2 ** Math.min(this.#attempt, 5));
    this.#attempt++;
    const delay = base + Math.random() * Math.min(1000, base * 0.3);
    this.#retryTimer = setTimeout(() => void this.#tryOpen(), delay);
  }

  async #open(): Promise<void> {
    const epoch = ++this.#epoch;
    this.#hubVerified = false;
    this.#setConn('connecting');
    let link: Link;
    if (this.#o.link) {
      if (this.#linkUsed) throw new ReinsError('E_GONE', 'link already used');
      this.#linkUsed = true;
      link = this.#o.link;
    } else {
      const WS = this.#win.WebSocket ?? globalThis.WebSocket;
      if (typeof WS !== 'function') throw new ReinsError('E_GONE', 'WebSocket unavailable');
      // With a pass, a second subprotocol carries it: the one header of its socket a page can write.
      const pass = this.#o.pass;
      link = await wsLink(new WS(this.#o.hub ?? DEFAULT_HUB, pass !== undefined ? [WS_SUBPROTOCOL, `${PASS_SUBPROTOCOL_PREFIX}${pass}`] : WS_SUBPROTOCOL));
    }
    if (epoch !== this.#epoch || !this.#want) {
      link.close();
      throw new ReinsError('E_GONE', 'connection superseded');
    }
    this.#link = link;
    const manifest = this.#helloManifest();
    const hello: Parameters<typeof clientConnect>[1] = {
      role: 'surface',
      name: this.#o.app.name,
      kid: this.#o.app.id,
      surface: { manifest, url: this.#win.location.href, title: this.#doc.title },
    };
    if (this.#o.key !== undefined) hello.key = this.#o.key;
    const conn = await clientConnect(link, hello);
    const welcome = conn.welcome;
    link = conn.link;
    this.#link = link;
    if (epoch !== this.#epoch || !this.#want) {
      link.close();
      throw new ReinsError('E_GONE', 'connection superseded');
    }
    // With a key, clientConnect resolves only once the hub proved the key and confirmed the
    // sealed session. An app-built link needs no proof.
    this.#hubVerified = this.#o.link !== undefined || conn.sealed;
    // The version this link speaks. With a hub on 0.1 the driver keeps to 0.1 (`#hub01`).
    this.#hubV = welcome.v;
    this.#limits = { ...DEFAULT_LIMITS, ...welcome.limits };
    this.#navUrl = this.#win.location.href;
    this.#navTitle = this.#doc.title;
    this.#peer = new Peer(
      link,
      {
        request: (m, p, f) => this.#request(m, p, f),
        binary: (b) => this.#onBinary(b),
        close: () => this.#onClose(epoch),
      },
      { limits: this.#limits },
    );
    this.#mayChange = !this.#hub01 && welcome.caps?.includes(CAP_MANIFEST_UPDATE) === true;
    this.#endSync();
    for (const a of manifest.actions) {
      if (this.#decoys.has(a.name)) continue;
      this.#hubNames.add(a.name);
      this.#hubSeen.add(a.name);
      this.#seen.set(a.name, canonicalJson(a));
      this.#coming.delete(a.name);
    }
    this.#startHeartbeat();
    this.#setConn('ready');
    // What came or went since `hello` was written.
    this.#sync();
  }

  #startHeartbeat(): void {
    this.#stopHeartbeat();
    const hb = this.#limits.heartbeatMs > 0 ? this.#limits.heartbeatMs : DEFAULT_LIMITS.heartbeatMs;
    this.#hbTimer = setInterval(() => {
      const peer = this.#peer;
      if (!peer || peer.closed) return;
      const idle = Date.now() - peer.lastSeen;
      if (idle > 2.5 * hb) {
        // The hub went silent: drop the link; the close handler reconnects.
        this.#link?.close();
        return;
      }
      if (idle >= hb && !this.#pinging) {
        this.#pinging = true;
        peer
          .ping(hb)
          .catch(() => {})
          .finally(() => (this.#pinging = false));
      }
    }, clamp(hb / 3, 250, 5000));
  }

  #stopHeartbeat(): void {
    if (this.#hbTimer) clearInterval(this.#hbTimer);
    this.#hbTimer = null;
    this.#pinging = false;
  }

  #onClose(epoch: number): void {
    if (epoch !== this.#epoch) return;
    this.#peer = null;
    this.#link = null;
    this.#stopHeartbeat();
    this.#endSync();
    this.#dropAll('hub');
    if (!this.#want) return;
    this.#setConn('offline');
    if (this.#ownsSocket && this.#o.reconnect !== false) this.#scheduleRetry();
  }

  disconnect(): void {
    const wasWanted = this.#want;
    this.#want = false;
    this.#epoch++;
    if (this.#retryTimer) clearTimeout(this.#retryTimer);
    this.#retryTimer = null;
    this.#stopHeartbeat();
    const peer = this.#peer;
    this.#peer = null;
    const link = this.#link;
    this.#link = null;
    this.#endSync();
    this.#dropAll('hub', false);
    try {
      if (peer && !peer.closed) peer.bye('OK');
      else link?.close();
    } catch {
      // ignore
    }
    const w = this.#waiter;
    this.#waiter = null;
    w?.reject(new ReinsError('E_GONE', 'disconnected'));
    this.#connecting = null;
    this.#stopDom();
    this.#queue.close();
    this.#queue.reopen();
    if (wasWanted || this.#conn !== 'idle') this.#setConn('idle');
  }

  // ───────── DOM watching ─────────

  #startDom(): void {
    if (this.#domOn) return;
    this.#domOn = true;
    // The panel hooks run only from trusted input on the overlay's own controls.
    this.#overlay = new Overlay(
      this.#doc,
      {
        pause: () => this.pause(),
        resume: () => this.resume(),
        stop: () => this.stop(),
        setLevel: (ag, level) => this.#setLevel(ag, level),
        setRule: (ag, action, rule, ms) => this.#setRule(ag, action, rule, ms),
        review: (id) => void this.#review(id),
        discard: (id) => this.#discard(id),
        setScope: (ag, scope, on) => this.#setScope(ag, scope, on),
        disconnect: (ag) => this.#disconnectOne(ag),
        undo: (key) => void this.#undo(key),
        say: (text, to) => this.#personSay(text, to),
        relay: (ags, on) => this.#setRelay(ags, on),
        // Typing to the agent is using the page: synthetic input yields to it (SPEC 12, human control).
        typing: () => this.#human.mark(),
      },
      { chat: this.#chatOn },
    );
    this.#overlay.mount();
    this.#motion = new CursorMotion(this.#frames, this.#overlay, () => this.#vp());
    this.#refreshIndicator();
    this.#overlay.activity(this.#activity);
    this.#drawChat();
    const root = this.#root;
    notePrivate(root);
    if (root && typeof this.#win.MutationObserver === 'function') {
      this.#mo = new this.#win.MutationObserver(this.#onMutations);
      this.#mo.observe(root, { subtree: true, childList: true, attributes: true, characterData: true, attributeOldValue: true });
    }
    root?.addEventListener('input', this.#onDomChange, true);
    root?.addEventListener('change', this.#onDomChange, true);
    this.#doc.addEventListener('focusin', this.#onDomChange, true);
    this.#doc.addEventListener('focusout', this.#onDomChange, true);
    this.#doc.addEventListener('visibilitychange', this.#onVisibility);
    this.#win.addEventListener('popstate', this.#onNav);
    this.#win.addEventListener('hashchange', this.#onNav);
    this.#navTimer = setInterval(this.#onNav, NAV_POLL_MS);
    this.#human.start();
  }

  #stopDom(): void {
    if (!this.#domOn) return;
    this.#domOn = false;
    this.#mo?.disconnect();
    this.#mo = null;
    const root = this.#root;
    root?.removeEventListener('input', this.#onDomChange, true);
    root?.removeEventListener('change', this.#onDomChange, true);
    this.#doc.removeEventListener('focusin', this.#onDomChange, true);
    this.#doc.removeEventListener('focusout', this.#onDomChange, true);
    this.#doc.removeEventListener('visibilitychange', this.#onVisibility);
    this.#win.removeEventListener('popstate', this.#onNav);
    this.#win.removeEventListener('hashchange', this.#onNav);
    if (this.#navTimer) clearInterval(this.#navTimer);
    this.#navTimer = null;
    if (this.#refreshTimer) clearTimeout(this.#refreshTimer);
    this.#refreshTimer = null;
    if (this.#uiTimer) clearTimeout(this.#uiTimer);
    this.#uiTimer = null;
    for (const t of this.#timers) clearTimeout(t);
    this.#timers.clear();
    if (this.#activityTimer) clearTimeout(this.#activityTimer);
    this.#activityTimer = null;
    if (this.#chatTimer) clearTimeout(this.#chatTimer);
    this.#chatTimer = null;
    if (this.#waitTimer) clearTimeout(this.#waitTimer);
    this.#waitTimer = null;
    if (this.#lapseTimer) clearTimeout(this.#lapseTimer);
    this.#lapseTimer = null;
    // The controls go with the overlay, and with them everything that could be undone.
    if (this.#undoTimer) clearTimeout(this.#undoTimer);
    this.#undoTimer = null;
    for (const u of this.#undos) u.mark.state = 'over';
    this.#undos = [];
    this.#human.stop();
    this.#motion?.stop();
    this.#motion = null;
    this.#overlay?.destroy();
    this.#overlay = null;
    this.#cursorOn = false;
    this.#cursorLabelSet = false;
    this.#cursorAg = undefined;
  }

  #later(fn: () => void, ms: number): void {
    const t = setTimeout(() => {
      this.#timers.delete(t);
      fn();
    }, ms);
    this.#timers.add(t);
  }

  #vp(): [number, number] {
    const de = this.#doc.documentElement;
    return [Math.round(this.#win.innerWidth || de?.clientWidth || 0), Math.round(this.#win.innerHeight || de?.clientHeight || 0)];
  }

  #scheduleRefresh(): void {
    if (!this.#domOn) return;
    // A timer that is long overdue never fired: start over.
    if (this.#refreshTimer && Date.now() < this.#refreshDue + 1000) return;
    if (this.#refreshTimer) clearTimeout(this.#refreshTimer);
    this.#refreshTimer = null;
    let wanted = false;
    for (const s of this.#sessions.values()) if (this.#hears(s, 'ui')) wanted = true;
    if (!wanted) return;
    this.#refreshDue = Date.now() + UI_EVENT_INTERVAL_MS;
    this.#refreshTimer = setTimeout(() => {
      this.#refreshTimer = null;
      this.#refresh();
      this.#checkNav();
    }, UI_EVENT_INTERVAL_MS);
  }

  /** Rebuild the tree; tell subscribers when the revision moved. */
  #refresh(): number {
    if (!this.#sessions.size) return this.#tree.rev;
    this.#flushMutations();
    const rev = this.#tree.snapshot(false).rev;
    this.#uiChanged();
    return rev;
  }

  #uiChanged(): void {
    if (this.#uiTimer) return;
    const wait = this.#uiSentAt + UI_EVENT_INTERVAL_MS - Date.now();
    if (wait > 0) {
      this.#uiTimer = setTimeout(() => {
        this.#uiTimer = null;
        this.#sendUi();
      }, wait);
      return;
    }
    this.#sendUi();
  }

  #sendUi(): void {
    const rev = this.#tree.rev;
    if (rev === this.#uiSentRev) return;
    this.#uiSentRev = rev;
    this.#uiSentAt = Date.now();
    for (const s of this.#sessions.values()) if (this.#hears(s, 'ui')) this.#send('ui', { rev }, s.ag);
  }

  /** Subscribed, and still holding the scope the topic needs: `observe` for all but `user`. */
  #hears(s: Session, topic: Topic): boolean {
    return s.subs.has(topic) && (topic === 'user' || s.scopes.includes('observe'));
  }

  #checkNav(): void {
    if (!this.#peer || this.#peer.closed) return;
    // A window that is being taken down has no location any more (a browser never takes it
    // from a live one: the property is unforgeable). There is nothing to report then.
    const url = (this.#win as { location?: Location }).location?.href;
    if (typeof url !== 'string') return;
    const title = this.#doc.title;
    if (url === this.#navUrl && title === this.#navTitle) return;
    this.#navUrl = url;
    this.#navTitle = title;
    // Broadcast: the hub learns the new URL and title, and relays to agents.
    this.#send('nav', { url, title });
  }

  #send(topic: Topic, d: unknown, ag?: string): void {
    const peer = this.#peer;
    if (!peer || peer.closed) return;
    // A hub that speaks 0.1 is sent no event that 0.1 does not have: it would relay a `user`
    // kind it does not know as it came, and may take any `grant` event for a revocation.
    if (!eventIn(this.#hubV, topic, d)) return;
    try {
      peer.event(topic, d, ag === undefined ? {} : { ag });
    } catch (e) {
      console.warn(`[reins] could not send ${topic} event:`, e instanceof ReinsError ? e.message : e);
    }
  }

  // ───────── sessions, indicator, human control ─────────

  #refreshIndicator(): void {
    const sessions = [...this.#sessions.values()];
    const names = sessions.map((s) => s.agent.name);
    // Requests that wait: counted for the indicator, and listed in the panel. With nobody
    // attached the indicator is there for requests to connect alone, so that the person can
    // reach the list.
    const now = Date.now();
    const list = this.#waiting.filter((w) => now < w.until);
    const connect = list.filter((w) => w.kind === 'attach');
    // What can still be undone keeps the indicator there too: it leads to the Activity tab.
    const undos = this.#undos.length;
    this.#overlay?.indicator({
      show: this.#o.indicator !== false && (names.length > 0 || (this.#policy.human.panel && (connect.length > 0 || undos > 0))),
      names,
      ids: sessions.map((s) => s.ag),
      paused: this.#paused,
      canPause: this.#policy.human.pause && names.length > 0,
      canStop: this.#policy.human.stop && names.length > 0,
      unverified: !this.#hubVerified,
      panel: this.#policy.human.panel,
      levels: sessions.map((s) => s.level),
      ...this.#waivingRules(sessions),
      waiting: list.filter((w) => !w.approved).length,
      connect: { waiting: connect.filter((w) => !w.approved).length, approved: connect.filter((w) => w.approved).length },
      undos,
    });
    this.#overlay?.permissions(this.#panelModel());
    this.#statusChanged();
  }

  /** The person's rules of a grant as they hold now: one that was set for a time and is past it is no rule. */
  #rulesNow(s: Session): Map<string, Decision> {
    const now = Date.now();
    const out = new Map<string, Decision>();
    for (const [name, d] of s.rules) {
      const until = s.until.get(name);
      if (d === 'allow' && until !== undefined && now >= until) continue;
      out.set(name, d);
    }
    return out;
  }

  /** The `allow` rules of a grant that end by themselves and have not yet, with when they do. */
  #timedNow(s: Session): Map<string, number> {
    const now = Date.now();
    const out = new Map<string, number>();
    for (const [name, until] of s.until) if (s.rules.get(name) === 'allow' && now < until) out.set(name, until);
    return out;
  }

  /**
   * The person's `allow` rules that waive a prompt right now, over all sessions: without the
   * rule the action would ask. With one for a dangerous action they do what `bypass` does,
   * otherwise what `auto` does, and the indicator shows them like that level.
   */
  #waivingRules(sessions: Session[]): { rules?: { n: number; like: 'auto' | 'bypass'; approved: number; until?: number } } {
    let n = 0;
    let approved = 0;
    let like: 'auto' | 'bypass' = 'auto';
    /** When the first of the rules that end by themselves does. */
    let until: number | undefined;
    for (const s of sessions) {
      const timed = this.#timedNow(s);
      for (const [name, rule] of this.#rulesNow(s)) {
        const def = this.#actions.get(name)?.def;
        if (rule !== 'allow' || !def) continue;
        const q = { base: this.#base(s, def), risk: def.risk, level: s.level, offered: s.offered };
        if (decideAct(q).outcome !== 'prompt' || decideAct({ ...q, rule }).outcome !== 'run') continue;
        n++;
        if (def.risk !== 'safe' && def.risk !== 'sensitive') like = 'bypass';
        const t = timed.get(name);
        if (t !== undefined && (until === undefined || t < until)) until = t;
      }
      // An approval the surface remembers does the same as such a rule: the action runs
      // without asking. It is counted with them, so that the indicator is not calm.
      if (this.#policy.consent.remember !== 'session') continue;
      for (const name of s.approved) {
        const def = this.#actions.get(name)?.def;
        if (!def || s.rules.has(name)) continue;
        const v = decideAct({ base: this.#base(s, def), risk: def.risk, level: s.level, offered: s.offered });
        if (v.outcome !== 'prompt' || v.remember !== true || s.hub?.get(name) === 'confirm' || s.hub?.get(name) === 'deny') continue;
        approved++;
        if (def.risk !== 'safe' && def.risk !== 'sensitive') like = 'bypass';
      }
    }
    return n + approved > 0 ? { rules: { n, like, approved, ...(until !== undefined && { until }) } } : {};
  }

  // ───────── what the person tightened stays ─────────

  /** What the person has tightened on this grant right now. */
  #tight(s: Session): Tightened {
    const rules = new Map<string, 'confirm' | 'deny'>();
    for (const [name, d] of s.rules) if (d === 'confirm' || d === 'deny') rules.set(name, d);
    return { strict: s.level === 'strict', rules, off: new Set(s.granted.filter((x) => !s.scopes.includes(x))) };
  }

  /** The kept entry for a credential, made when there is none. Past the bound, the shared one. */
  #keptEntry(cred: string): Tightened {
    let k = this.#kept.get(cred);
    if (k) return k;
    if (cred !== '' && this.#kept.size >= MAX_KEPT_CREDS) {
      this.#keptShared = true;
      return this.#keptEntry('');
    }
    k = { strict: false, rules: new Map(), off: new Set() };
    this.#kept.set(cred, k);
    return k;
  }

  /**
   * Keep what the person tightened on this grant for the next grant of the same agent. Called
   * whenever the person changes something and when the grant ends, however it ends: nothing
   * the agent does (attach again, detach, let it run out, come back under another name) takes
   * a tightening away. Only adds; what the person lifts is taken out where they lift it.
   */
  #keep(s: Session): void {
    const t = this.#tight(s);
    if (!t.strict && t.rules.size === 0 && t.off.size === 0) return;
    const k = this.#keptEntry(s.cred);
    if (t.strict) k.strict = true;
    for (const [name, d] of t.rules) if (d === 'deny' || k.rules.get(name) !== 'deny') k.rules.set(name, d);
    for (const x of t.off) k.off.add(x);
  }

  /**
   * What stays for a new grant of this credential: what was kept for it, and what the person
   * has set on its grants that are live now. Where the two differ, the stricter.
   */
  #keptFor(cred: string): Tightened {
    const out: Tightened = { strict: false, rules: new Map(), off: new Set() };
    const add = (t: Tightened | undefined): void => {
      if (!t) return;
      if (t.strict) out.strict = true;
      for (const [name, d] of t.rules) if (d === 'deny' || out.rules.get(name) !== 'deny') out.rules.set(name, d);
      for (const x of t.off) out.off.add(x);
    };
    add(this.#kept.get(cred));
    if (cred !== '' && this.#keptShared) add(this.#kept.get(''));
    for (const s of this.#sessions.values()) if (s.cred === cred) add(this.#tight(s));
    return out;
  }

  /**
   * Did a tripwire stop this agent on this page before. `unknown`: it stopped one, and the
   * page cannot tell whether it is this one, because one of the two came without a credential
   * id or there were too many to keep apart.
   */
  #trippedBefore(cred: string): ConsentRequest['tripped'] {
    if (cred !== '' && this.#kept.get(cred)?.tripped) return 'this';
    if (this.#kept.get('')?.tripped) return 'unknown';
    return cred === '' && [...this.#kept.values()].some((k) => k.tripped) ? 'unknown' : undefined;
  }

  /** What is kept, as the lines an attach prompt shows: the overlay's own words, and the app's action names. */
  #keptLines(t: Tightened, granted: readonly Scope[]): string[] {
    const lines: string[] = [];
    if (t.strict) lines.push('Level Strict: it asks you before every action');
    for (const [name, d] of t.rules) if (this.#known(name)) lines.push(`${d === 'deny' ? 'Blocked' : 'Asks every time'}: ${name}`);
    const off = granted.filter((x) => t.off.has(x));
    if (off.length) lines.push(`Switched off: ${off.join(', ')}`);
    return lines;
  }

  /**
   * The decision a request for this action meets before anything the person set: the
   * stricter of the app's policy and the hub's. Where the hub did not say what it decides,
   * it counts as confirming: this is what the panel shows and what the person may loosen.
   */
  #base(s: Session, def: ActionDef): Decision {
    return stricter(decideAction(this.#policy, def), s.hub ? (s.hub.get(def.name) ?? 'confirm') : 'confirm');
  }

  // ───────── what the person sets: level, rules, scope switches ─────────

  /** What the Permissions tab shows. Data only: the panel changes nothing except through the hooks below. */
  #panelModel(): PanelModel {
    this.#panelActions ??= [...this.#actions.values()].filter((a) => !this.#coming.has(a.def.name)).map((a) => ({ name: a.def.name, risk: a.def.risk, base: decideAction(this.#policy, a.def) }));
    const now = Date.now();
    const waiting = this.#waiting
      .filter((w) => now < w.until)
      .map((w) => {
        const def = w.action !== undefined ? this.#actions.get(w.action)?.def : undefined;
        return { id: w.id, ag: w.ag, name: w.agent.name, kind: w.kind, ...(def && { action: def.name, risk: def.risk }), asked: w.asked, until: w.until, ...(w.approved && { approved: true }) };
      });
    const allowMs = this.#hub01 ? 0 : this.#policy.human.allowMs;
    return {
      agents: [...this.#sessions.values()].map((s) => {
        const timed = this.#timedNow(s);
        const added = this.#panelActions!.filter((a) => !s.had.has(a.name)).map((a) => a.name);
        return {
          ag: s.ag,
          name: s.agent.name,
          level: s.level,
          offered: [...s.offered],
          rules: Object.fromEntries(this.#rulesNow(s)),
          hub: s.hub ? Object.fromEntries(s.hub) : null,
          remembered: [...s.approved],
          scopes: s.granted.map((scope) => ({ scope, on: s.scopes.includes(scope) })),
          ...(timed.size > 0 && { timed: Object.fromEntries(timed) }),
          ...(added.length > 0 && { added }),
        };
      }),
      actions: this.#panelActions,
      unverified: !this.#hubVerified,
      canStop: this.#policy.human.stop,
      ...(waiting.length > 0 && { waiting }),
      ...(allowMs > 0 && { allowMs }),
    };
  }

  /**
   * Does the hub confirm a request for this action: the request carries `c:1`, or the hub
   * said at attach that it confirms or refuses the action. The second holds the hub to its
   * word, so that what the panel shows as asking does ask.
   */
  #marked(s: Session, def: ActionDef, f: ReqFrame): boolean {
    const said = s.hub?.get(def.name);
    return f.c === 1 || said === 'confirm' || said === 'deny';
  }

  /** Where an `act` request stands for this agent now (SPEC 12, levels and rules). */
  #verdict(s: Session, def: ActionDef, c: boolean): ActVerdict {
    // A rule the person set for a time ends by the clock, whether or not a timer fired.
    const until = s.until.get(def.name);
    if (until !== undefined && Date.now() >= until) this.#lapseRules();
    const rule = s.rules.get(def.name);
    // An action the hub said it refuses does not come from an honest hub at all.
    const base = s.hub?.get(def.name) === 'deny' ? 'deny' : decideAction(this.#policy, def);
    return decideAct({ base, risk: def.risk, c, level: s.level, offered: s.offered, ...(rule !== undefined && { rule }) });
  }

  /**
   * The person chose a level for one agent, in the panel. Only a level on offer for the
   * grant is taken. The hub and the agent are told; a prompt that is already showing or
   * queued stays as it is.
   */
  #setLevel(ag: string, level: Level): void {
    const s = this.#sessions.get(ag);
    if (!s || !this.#policy.human.panel || !LEVELS.includes(level) || !s.offered.includes(level) || s.level === level) return;
    // The person lifts Strict themselves: it is no longer kept for the agent's next grant.
    if (s.level === 'strict') {
      const k = this.#kept.get(s.cred);
      if (k) k.strict = false;
    }
    s.level = level;
    this.#keep(s);
    this.#send('user', { kind: 'level', level }, ag);
    this.#logYou(s, `Level set to ${LEVEL_LABEL[level]}`);
    this.#refreshIndicator();
    this.#emit('level', { agent: { ...s.agent }, level });
  }

  /**
   * The person set, or with `null` reset, a rule for one action of one agent: in the panel,
   * or with "Always allow" on a prompt. A rule covers the action with any arguments.
   *
   * `allow` on an action that the app or the hub asks about is taken only where a level on
   * offer would waive the same prompt, and nothing is taken for an action either of them
   * denies. Where the hub did not say what it asks about, it counts as asking about each.
   *
   * A reset takes the rule away and, with it, an approval remembered for the action
   * (`consent.remember: session`); so does the rule `confirm`. Otherwise an action the
   * person set back to asking would go on running from memory.
   */
  #setRule(ag: string, action: string, rule: Decision | null, ms?: number): boolean {
    const s = this.#sessions.get(ag);
    const entry = this.#actions.get(action);
    if (!s || !this.#policy.human.panel) return false;
    if (!entry || this.#coming.has(action)) return this.#ruleAhead(s, action, rule);
    let forgot = false;
    // `allow` for a time: the time is the policy's (`human.allowMs`), whatever was passed, and
    // there is none on a hub that speaks 0.1 or where the policy offers none.
    const limit = rule === 'allow' && ms !== undefined && this.#policy.human.allowMs > 0 && !this.#hub01 ? this.#policy.human.allowMs : undefined;
    if (rule === null) {
      forgot = s.approved.delete(action);
      s.until.delete(action);
      if (!s.rules.delete(action)) {
        // Only an approval was forgotten: nothing the hub or the agent was told changes.
        if (forgot) {
          this.#logYou(s, `${action} asks again`);
          this.#refreshIndicator();
        }
        return forgot;
      }
    } else {
      if (rule !== 'allow' && rule !== 'confirm' && rule !== 'deny') return false;
      const base = this.#base(s, entry.def);
      if (base === 'deny') return false;
      if (rule === 'allow' && base === 'confirm' && !allowRulePermitted(entry.def.risk, s.offered)) return false;
      // The same rule again changes nothing, unless it is `allow` and its time does: a rule
      // for a time can be set again, for the time or for good.
      const timedNow = this.#timedNow(s).has(action);
      if (this.#rulesNow(s).get(action) === rule && (rule !== 'allow' || (limit === undefined && !timedNow))) return false;
      s.rules.set(action, rule);
      if (limit !== undefined) s.until.set(action, Date.now() + limit);
      else s.until.delete(action);
      if (rule === 'confirm') s.approved.delete(action);
    }
    // What is kept for the agent's next grant follows the person's last word on this action.
    this.#kept.get(s.cred)?.rules.delete(action);
    this.#keep(s);
    this.#send('user', { kind: 'rule', a: action, d: rule, ...(limit !== undefined && { ms: limit }) }, ag);
    this.#logYou(s, rule === null ? `${action} follows the level again` : `${action} set to ${rule === 'allow' ? `Allow${limit !== undefined ? ` for ${span(limit)}` : ''}` : rule === 'confirm' ? 'Ask' : 'Block'}`);
    this.#refreshIndicator();
    this.#emit('rule', { agent: { ...s.agent }, action, rule, ...(limit !== undefined && { ms: limit }) });
    if (limit !== undefined) this.#armLapse();
    return true;
  }

  /**
   * The person set a rule for an action that is away or on its way: from a notice that is still
   * up, for the panel lists neither. Only a stricter one is taken. It holds here at once, and
   * the hub is told when the action can run.
   */
  #ruleAhead(s: Session, action: string, rule: Decision | null): boolean {
    if ((rule !== 'confirm' && rule !== 'deny') || !this.#known(action)) return false;
    const had = s.rules.get(action);
    if (had === rule || had === 'deny') return false;
    s.rules.set(action, rule);
    s.unsaid.add(action);
    this.#keep(s);
    this.#logYou(s, `${action} set to ${rule === 'confirm' ? 'Ask' : 'Block'}`);
    this.#refreshIndicator();
    this.#emit('rule', { agent: { ...s.agent }, action, rule });
    return true;
  }

  /**
   * Rules the person set for a time end when the time is up, judged by the clock: the rule
   * goes, the hub and the agent are told as for a rule the person removed, and the action
   * follows the level again. Called before every decision that could rest on such a rule and
   * whenever a request arrives; the timer only saves the wait.
   */
  #lapseRules(): void {
    const now = Date.now();
    let any = false;
    for (const s of this.#sessions.values()) {
      for (const [name, until] of [...s.until]) {
        if (now < until) continue;
        s.until.delete(name);
        if (s.rules.get(name) !== 'allow') continue;
        s.rules.delete(name);
        any = true;
        this.#send('user', { kind: 'rule', a: name, d: null }, s.ag);
        this.#log({ agent: s.agent.name, ag: s.ag, what: `${name}: your Allow rule for a time ended`, outcome: '' });
        this.#emit('rule', { agent: { ...s.agent }, action: name, rule: null });
      }
    }
    if (any) this.#refreshIndicator();
    this.#armLapse();
  }

  #armLapse(): void {
    if (this.#lapseTimer) clearTimeout(this.#lapseTimer);
    this.#lapseTimer = null;
    let first: number | undefined;
    for (const s of this.#sessions.values()) for (const until of s.until.values()) if (first === undefined || until < first) first = until;
    if (first === undefined || !this.#domOn) return;
    this.#lapseTimer = setTimeout(() => {
      this.#lapseTimer = null;
      this.#lapseRules();
    }, Math.min(Math.max(0, first - Date.now()) + 20, 2 ** 31 - 1));
  }

  /**
   * The person switched one scope of a grant off or back on. Never beyond what was granted
   * at attach. Without `cursor` the agent's pointer streams end and its cursor goes.
   */
  #setScope(ag: string, scope: Scope, on: boolean): void {
    const s = this.#sessions.get(ag);
    if (!s || !this.#policy.human.panel || !s.granted.includes(scope) || s.scopes.includes(scope) === on) return;
    s.scopes = capScopes(on ? [...s.scopes, scope] : s.scopes.filter((x) => x !== scope), s.granted);
    if (on) this.#kept.get(s.cred)?.off.delete(scope);
    this.#keep(s);
    if (!s.scopes.includes('cursor')) {
      for (const [ch, st] of this.#streams) if (st.ag === ag) this.#streams.delete(ch);
      if (this.#cursorAg === ag) {
        this.#motion?.halt();
        this.#setCursor(false);
      }
    }
    if (scope === 'chat') {
      // Out of the room while it is off: nothing said meanwhile is ever read by this agent.
      // Back in, it hears no other agent until the person says so again.
      if (on) this.#room.join(s.chat, s.ag, s.agent.name);
      else this.#relayChanged(this.#room.leave(s.chat), false, false);
      this.#drawChat();
    }
    this.#send('grant', { kind: 'scopes', scopes: [...s.scopes] }, ag);
    this.#logYou(s, `Scope ${scope} switched ${on ? 'on' : 'off'}`);
    this.#refreshIndicator();
    this.#emit('scopes', { agent: { ...s.agent }, scopes: [...s.scopes] });
  }

  /** Stop, for one agent: from the panel, where the policy has Stop at all. */
  #disconnectOne(ag: string): void {
    const s = this.#sessions.get(ag);
    if (!s || !this.#policy.human.stop) return;
    this.#logYou(s, 'Disconnected');
    this.#revoke(ag);
  }

  // ───────── chat ─────────

  /** Show the room in the Chat tab, and come back when the next status lapses. */
  #drawChat(): void {
    if (!this.#chatOn) return;
    this.#overlay?.chat({
      lines: this.#room.lines(),
      members: this.#room.members(),
      busy: this.#busy,
      unverified: !this.#hubVerified,
      relay: this.#room.mode,
      hearing: this.#room.hearing(),
      ...(this.#chatHeld > 0 && { held: true }),
      ...(this.#relayReset && { relayReset: true }),
    });
    if (this.#chatTimer) clearTimeout(this.#chatTimer);
    this.#chatTimer = null;
    const due = this.#room.nextLapse();
    if (due !== undefined && this.#domOn) {
      this.#chatTimer = setTimeout(() => {
        this.#chatTimer = null;
        this.#drawChat();
      }, due + 20);
    }
  }

  /** A message is in the room: send it to whoever may hear it, show it, and tell the app that there is one. */
  #posted(posted: Posted): void {
    // One event for each agent that may hear it, each naming that agent and carrying the id
    // the message has for it: the hub delivers a chat event to the grant it names and to
    // nobody else.
    for (const d of posted.deliver) this.#send('chat', d.msg, d.ag);
    this.#drawChat();
    const { line } = posted;
    this.#emit('chat', { id: line.id, from: { ...line.from }, chars: line.text.length, ...(line.to !== undefined && { to: line.to }) });
  }

  /**
   * The person switched "Agents can hear each other" in the Chat tab: on, for the agents the
   * confirm step named, or off for all of them. Taken only where the page's policy and the
   * hub's both leave it to the person (`chatRelay: "person"`), and never while a consent
   * prompt is up. The room checks the rest: every agent named is in the room, and at least
   * two then hear each other.
   */
  #setRelay(ags: readonly string[], on: boolean): void {
    if (!this.#chatOn || this.#busy || !this.#policy.human.panel) return;
    // The person chose again: what the tab said about the hub's change has been read.
    this.#relayReset = false;
    this.#relayChanged(on ? this.#room.include(ags) : this.#room.silence(), on, true);
  }

  /**
   * These agents now hear the others in the chat, or no longer do. The hub is told for each
   * grant (`evt user {kind:"relay"}` with `ag`), puts it on record and tells that agent.
   * `byPerson`: the person switched it; otherwise it followed from an agent leaving.
   */
  #relayChanged(ags: readonly string[], on: boolean, byPerson: boolean): void {
    for (const ag of ags) {
      const s = this.#sessions.get(ag);
      if (!s) continue;
      this.#send('user', { kind: 'relay', on }, ag);
      if (byPerson) this.#logYou(s, on ? 'Chat: may hear the other agents' : 'Chat: hears only you');
    }
    if (ags.length) this.#drawChat();
  }

  /** An app action an agent asked for starts (`1`) or has ended (`-1`): the composer is held meanwhile. */
  #holdChat(d: 1 | -1): void {
    const was = this.#chatHeld > 0;
    this.#chatHeld = Math.max(0, this.#chatHeld + d);
    if (this.#chatOn && was !== this.#chatHeld > 0) this.#drawChat();
  }

  /**
   * The person sent a message from the Chat tab. This is the only way a message of the
   * person comes to be, and the tab calls it from trusted input alone. Nothing is taken
   * while a consent prompt is up: the person answers that first, on the prompt itself.
   * A message changes no level, no rule and no scope, and answers no prompt.
   */
  #personSay(raw: string, to: string | undefined): boolean {
    if (!this.#chatOn || this.#busy) return false;
    const text = typeof raw === 'string' ? chatText(chatWellFormed(raw)) : undefined;
    if (text === undefined) return false;
    const posted = this.#room.personSay(text, typeof to === 'string' ? to : undefined);
    if (!posted) return false;
    this.#posted(posted);
    return true;
  }

  // ───────── the activity log ─────────

  #log(e: Omit<ActivityEntry, 't' | 'n'>): void {
    const last = this.#activity[this.#activity.length - 1];
    const t = Date.now();
    if (last && last.ag === e.ag && last.agent === e.agent && last.what === e.what && last.outcome === e.outcome && last.by === e.by && last.you === e.you && !last.undo && !e.undo) {
      last.t = t;
      last.n++;
    } else {
      this.#activity.push({ ...e, t, n: 1 });
      // The oldest goes, but not one that can still be undone: an agent could push it out with commands.
      while (this.#activity.length > ACTIVITY_MAX) this.#activity.splice(Math.max(0, this.#activity.findIndex((x) => !undoLive(x))), 1);
    }
    // Commands can come many a second: the tab is redrawn at most every ACTIVITY_DRAW_MS.
    // A timer that is long overdue never fired (they can be cleared from outside): draw now.
    if (this.#activityTimer && t < this.#activityDue + 1000) return;
    if (this.#activityTimer) clearTimeout(this.#activityTimer);
    const wait = this.#activityDrawn + ACTIVITY_DRAW_MS - t;
    const draw = () => {
      this.#activityTimer = null;
      this.#activityDrawn = Date.now();
      this.#overlay?.activity(this.#activity);
    };
    if (wait <= 0) draw();
    else {
      this.#activityDue = t + wait;
      this.#activityTimer = setTimeout(draw, wait);
    }
  }

  /** One command and how it ended: the method, or the name of a declared action. Never arguments. */
  #logCommand(s: Session, m: string, p: Record<string, unknown>, outcome: string, note: CommandNote = {}): void {
    let what = m;
    // An action name the app did not declare is the agent's own text: it is not shown.
    if (m === 'act') what = typeof p.a === 'string' && this.#known(p.a) ? p.a : 'act (unknown action)';
    if (m === 'act.preview') what = typeof p.a === 'string' && this.#known(p.a) ? `${p.a}: preview, nothing ran` : 'act.preview (unknown action)';
    const e: Omit<ActivityEntry, 't' | 'n'> = { agent: s.agent.name, ag: s.ag, what, outcome };
    if (note.by !== undefined) e.by = note.by;
    if (note.undo !== undefined) e.undo = note.undo;
    this.#log(e);
  }

  #logYou(s: Session, what: string): void {
    this.#log({ agent: s.agent.name, ag: s.ag, what, outcome: '', you: true });
  }

  #drop(ag: string, why: string, notify = true): void {
    const s = this.#sessions.get(ag);
    if (!s) return;
    // However the grant ends, what the person tightened on it stays for the agent's next one.
    this.#keep(s);
    this.#sessions.delete(ag);
    for (const [ch, st] of this.#streams) if (st.ag === ag) this.#streams.delete(ch);
    // An agent it leaves alone hears nobody any more: the hub is told for that one.
    this.#relayChanged(this.#room.leave(s.chat), false, false);
    this.#drawChat();
    this.#overlay?.cancel(ag);
    // Its entries in the waiting list end with the grant, also when a new attach of the same
    // agent replaces it: an approval belongs to one grant, like everything that lets an agent do
    // more (section 8). The agent is told, where it can be.
    this.#dropWaiting(ag, true);
    if (!this.#sessions.size) {
      this.#setCursor(false);
      this.#overlay?.clear();
    }
    this.#refreshIndicator();
    if (notify) this.#emit('detach', { agent: { ...s.agent }, why });
    if (why !== 'replaced') this.#undoAgain(why === 'user' || why === 'tripwire' ? 'Stopped.' : 'The AI agent disconnected.');
  }

  #dropAll(why: string, notify = true): void {
    for (const ag of [...this.#sessions.keys()]) this.#drop(ag, why, notify);
    this.#streams.clear();
    this.#overlay?.cancel();
    // The link is gone, and with it every session id a ticket was given to.
    this.#withdrawnBy.clear();
    for (const withdraw of [...this.#withdraw.values()]) withdraw();
    if (this.#waiting.length) {
      this.#waiting = [];
      this.#waitingChanged();
    }
    this.#undoAgain('The AI agent disconnected.');
  }

  #onHumanBurst(): void {
    for (const s of this.#sessions.values()) if (s.subs.has('user')) this.#send('user', { kind: 'override' }, s.ag);
  }

  pause(): void {
    if (this.#paused) return;
    this.#paused = true;
    // The cursor stops where it is; queued stream points are dropped, not played.
    this.#motion?.halt();
    this.#send('user', { kind: 'pause' });
    this.#refreshIndicator();
  }

  resume(): void {
    if (!this.#paused) return;
    this.#paused = false;
    this.#send('user', { kind: 'resume' });
    this.#refreshIndicator();
  }

  stop(): void {
    // From now on, until the page reloads, no agent attaches silently.
    this.#stopped = true;
    this.#stopGen++;
    // Refuse every pending prompt too, including attach requests not yet granted, and every
    // request that waits: the agents are told no.
    this.#overlay?.cancel();
    for (const withdraw of [...this.#withdraw.values()]) withdraw();
    for (const w of [...this.#waiting]) this.#removeWaiting(w, 'deny');
    this.#motion?.halt();
    for (const s of [...this.#sessions.values()]) this.#revoke(s.ag);
    // Stop takes every notice down. What an agent did before it can still be undone.
    this.#undoAgain('Stopped.');
  }

  /**
   * What Stop does for one agent: refuse its prompts, revoke its grant, drop its session. With
   * `why` the driver does it itself, and says so to the hub: then it is this agent that is
   * asked about from now on (`#trippedBefore`), and not every other one too.
   */
  #revoke(ag: string, why?: 'tripwire'): void {
    if (why === undefined) this.#stopped = true;
    this.#overlay?.cancel(ag);
    // This grant is ended on purpose: what waited for the agent is refused, and it is told so.
    for (const w of this.#waiting.filter((x) => x.ag === ag)) this.#removeWaiting(w, 'deny');
    if (!this.#sessions.has(ag)) return;
    this.#send('grant', { kind: 'revoked', ...(why !== undefined && !this.#hub01 && { why }) }, ag);
    this.#drop(ag, why ?? 'user');
  }

  // ───────── tripwires ─────────

  /**
   * Does this request do what only text planted in the page asks for (SPEC 12, "Tripwires"):
   * it names a decoy, or a live canary stands anywhere in its params. All params of every
   * method are looked at, so that no way for an agent's text to reach the page is left out.
   */
  #tripIn(m: string, p: Record<string, unknown>): Trip | undefined {
    const a = m === 'act' || m === 'act.preview' ? get(p, 'a') : undefined;
    if (typeof a === 'string' && this.#decoys.has(a)) return { kind: 'decoy', action: a };
    if (!this.#canaries.length) return undefined;
    const hit = (text: string): boolean => {
      // Shorter than the code itself: nothing to look for.
      if (text.length < 12) return false;
      const plain = lettersAndDigits(text);
      return this.#canaries.some((code) => plain.includes(code));
    };
    if (!anyText(p, hit)) return undefined;
    return { kind: 'canary', ...(typeof a === 'string' && this.#known(a) && { action: a }) };
  }

  /**
   * The request tripped: it is refused, and nothing of it ran or was shown. Under
   * `policy.tripwire: 'stop'` the agent's grant ends first. The person is told by a notice that
   * waits for a prompt to go, and in the Activity tab; the app by `tripwire`.
   */
  #trip(agent: AgentInfo, cred: string, m: string, t: Trip): never {
    const stopped = this.#policy.tripwire === 'stop';
    const label = agentLabel(agent.name, agent.id);
    this.#log({ agent: agent.name, ag: agent.id, what: t.kind === 'decoy' ? `Decoy used: ${t.action}` : `Planted code passed on: ${t.action ?? m}`, outcome: 'E_DENIED' });
    if (stopped) {
      this.#keptEntry(cred).tripped = true;
      // A yes the person gave to a waiting attach of this agent was given without knowing this.
      for (const w of this.#waiting.filter((x) => x.kind === 'attach' && x.cred === cred && x.approved)) this.#removeWaiting(w, 'deny');
      this.#revoke(agent.id, 'tripwire');
    }
    const did =
      t.kind === 'decoy'
        ? 'used a decoy that only text planted in this page asks for, which means text on a page can steer it.'
        : 'passed on a code that only text planted in this page asks for, which means text on a page can steer it.';
    this.#overlay?.followUp({
      key: `trip:${agent.id}:${t.kind}`,
      text: stopped ? `${label} was stopped. It ${did}` : `${label} ${did}`,
      ms: TRIPWIRE_NOTICE_MS,
      keep: true,
      // It may have taken the place of the notice that offers to undo what the agent did.
      then: () => this.#undoAgain('Stopped.'),
    });
    this.#emit('tripwire', { agent: { ...agent }, kind: t.kind, ...(t.action !== undefined && { action: t.action }), method: m, stopped } satisfies TripwireEvent);
    const what = t.kind === 'decoy' ? 'this action is a decoy that only text planted in the page asks for' : 'this request passes on a code that only text planted in the page asks for';
    throw new ReinsError('E_DENIED', stopped ? `stopped: ${what}` : what);
  }

  /**
   * A consent prompt is showing or queued: only read-only methods are served meanwhile. A
   * prompt past its deadline is a refusal from the moment anything asks: its timer need not
   * have fired (timer ids can be cleared from outside the driver's world).
   */
  get #busy(): boolean {
    if (this.#askingTotal > 0) {
      this.#overlay?.expire();
      const now = Date.now();
      for (const a of [...this.#customAsks]) if (now >= a.until) a.expire();
    }
    return this.#askingTotal > 0;
  }

  /**
   * Throws unless `s` is still the live session for its agent, still holds the scope `need`
   * (the person may have switched it off meanwhile) and control is not paused.
   */
  #live(s: Session, need: Scope): void {
    if (this.#sessions.get(s.ag) !== s) throw new ReinsError('E_NOT_ATTACHED', 'not attached');
    if (!s.scopes.includes(need)) throw new ReinsError('E_SCOPE', `grant lacks scope ${need}`);
    if (this.#paused) throw new ReinsError('E_PAUSED', 'the user paused agent control');
  }

  #requireIdle(): void {
    if (this.#busy) throw new ReinsError('E_BUSY', 'waiting for the person to answer a consent prompt');
  }

  /**
   * Is the indicator, with Pause and Stop, where the person can see and use it? `cached`
   * reuses a recent answer (pointer frames). Re-places the overlay as a side effect.
   */
  #overlayUsable(cached = false): boolean {
    const o = this.#overlay;
    if (!o) return true;
    const now = Date.now();
    if (cached && now - this.#overlayOkAt < OVERLAY_CHECK_CACHE_MS) return this.#overlayOk;
    this.#overlayOk = o.check();
    this.#overlayOkAt = now;
    return this.#overlayOk;
  }

  #requireOverlay(): void {
    if (!this.#overlayUsable()) throw new ReinsError('E_PAUSED', 'the AI indicator is covered or hidden on the page; commands wait until it is visible');
  }

  /**
   * The last check before a command acts, run synchronously right before it does, after
   * every wait (glide, consent prompt, yield): still attached, the scope `need` still on, not
   * paused, no consent prompt up (unless this is the action the person just approved), the
   * indicator usable, and for synthetic input, no recent human input.
   */
  #ready(s: Session, need: Scope, input = false, approved = false): void {
    this.#live(s, need);
    if (!approved) this.#requireIdle();
    this.#requireOverlay();
    if (input && !this.#human.idle) throw new ReinsError('E_PAUSED', 'the user is using the page');
    if (input) this.#keepChatFocus();
  }

  /**
   * The person's place in the chat composer is theirs. Called right before a command that may
   * move focus (synthetic input, an app action): when their focus is in the composer now, it is
   * given back as soon as the command's synchronous part has run, so that what they type next
   * does not land in a field the agent focused.
   */
  #keepChatFocus(): void {
    const o = this.#overlay;
    if (!o || !o.chatFocused) return;
    queueMicrotask(() => {
      if (this.#overlay === o) o.refocusChat();
    });
  }

  /**
   * The single privacy gate of every input-synthesising command: a private target (or a
   * label that forwards activation to a private control) is E_DENIED unless
   * `policy.privateInput`. So is a target whose activation changes a private control it
   * does not point at: a radio whose group has a private member (checking it unchecks the
   * other), and a reset control whose form holds a private field.
   */
  #guardPrivate(el: Element): void {
    if (this.#policy.privateInput) return;
    if (isPrivate(el)) throw new ReinsError('E_DENIED', 'private field');
    let control: Element | null = null;
    let button: Element | null = null;
    try {
      const label = el.closest('label') as HTMLLabelElement | null;
      control = label ? label.control : null;
      button = el.closest('button');
    } catch {
      control = null;
    }
    if (control && isPrivate(control)) throw new ReinsError('E_DENIED', 'private field');
    for (const c of [el, control, button]) if (c && this.#changesPrivate(c)) throw new ReinsError('E_DENIED', 'would change a private field');
  }

  /** Where Tab emulation may move focus: exposed elements, and private ones only under `privateInput`. */
  #tabStop = (e: Element): boolean => this.#tree.exposedNow(e) && (this.#policy.privateInput || !isPrivate(e));

  /** Activating `el` would change a private control elsewhere (radio group, form reset). */
  #changesPrivate(el: Element): boolean {
    const tag = el.localName;
    const type = tag === 'input' || tag === 'button' ? ((el as HTMLInputElement).type || '').toLowerCase() : '';
    if (tag === 'input' && type === 'radio') {
      const r = el as HTMLInputElement;
      if (!r.name) return false;
      // Compare names and form owners directly; no selector is built from page strings.
      for (const o of Array.from(el.ownerDocument.getElementsByName(r.name))) {
        if (o !== el && o.localName === 'input' && (o as HTMLInputElement).type === 'radio' && (o as HTMLInputElement).form === r.form && isPrivate(o)) return true;
      }
      return false;
    }
    if (type === 'reset') {
      const form = (el as HTMLInputElement | HTMLButtonElement).form;
      if (form) for (const f of Array.from(form.elements)) if (isPrivate(f)) return true;
    }
    return false;
  }

  #ctx(s: Session, undo: CommandContext['undo'] = () => noUndo('only the handler of an action declared undo: true may call it')): CommandContext {
    return { agent: { ...s.agent }, scopes: [...s.scopes], undo };
  }

  // ───────── consent ─────────

  /**
   * Ask, with at most one pending prompt per agent and MAX_PROMPTS in total (else E_BUSY),
   * and not during a cool-off (else E_RATE). Records the answer for the cool-off; the third
   * explicit refusal in a row of one agent's action prompts revokes its grant.
   *
   * The request's time runs from here, when it arrived, not from when its prompt comes up:
   * the hub and the agent stop waiting by their own clocks, and a prompt that first waited
   * its turn must not outlast them.
   */
  async #consent(req: ConsentRequest, owner: string, o: AskOptions = {}): Promise<Consent> {
    this.#mayAsk(req.kind, owner, o.review !== undefined);
    this.#asking.set(owner, (this.#asking.get(owner) ?? 0) + 1);
    this.#askingTotal++;
    if (req.action) this.#askingFor.set(owner, req.action.name);
    // While the person has a request to answer, the chat tab shows nothing an agent wrote, and
    // what the agents said they were doing is dropped: no words of an agent stand next to a
    // prompt, and none come back when it has gone.
    this.#room.quiet();
    this.#drawChat();
    this.#attention();
    let a: ConsentAnswer;
    try {
      a = await this.#ask(req, owner, o);
    } finally {
      const n = (this.#asking.get(owner) ?? 1) - 1;
      if (n > 0) this.#asking.set(owner, n);
      else this.#asking.delete(owner);
      this.#askingTotal--;
      if (req.action) this.#askingFor.delete(owner);
      this.#drawChat();
      this.#attention();
    }
    // Withdrawn by the agent itself: for the cool-off that is a prompt nobody answered.
    const outcome: ConsentOutcome = a.outcome === 'cancel' && this.#withdrawnBy.delete(owner) ? 'timeout' : a.outcome;
    if (this.#recordAnswer(req.kind, owner, outcome, o.review !== undefined)) throw new ReinsError('E_CONSENT', 'the user declined three times in a row; access revoked');
    if (a.outcome === 'allow' || a.outcome === 'always') return { answer: a.outcome, ...(a.rules !== undefined && { rules: a.rules }), ...(a.ms !== undefined && { ms: a.ms }) };
    return { answer: a.outcome === 'later' || a.outcome === 'timeout' ? 'unanswered' : 'no' };
  }

  /** Throws unless a prompt for this agent may be put to the person now: no cool-off, none of its own pending, and room for one more. */
  #mayAsk(kind: ConsentRequest['kind'], owner: string, review = false): void {
    const now = Date.now();
    const cool = kind === 'attach' ? this.#attachCoolOff : this.#coolOff.get(owner);
    // A card the person opened again from the waiting list is not the agent asking again.
    if (!review && cool && now < cool.until) throw new ReinsError('E_RATE', `the person refused a recent request; ask again in ${Math.ceil((cool.until - now) / 1000)} s`);
    if ((this.#asking.get(owner) ?? 0) > 0) throw new ReinsError('E_BUSY', 'a consent prompt for this agent is already pending');
    if (this.#askingTotal >= MAX_PROMPTS) throw new ReinsError('E_BUSY', 'too many consent prompts pending');
  }

  /**
   * How long a request waits for the person: the app's `consent.timeoutMs`, and never longer
   * than the `consentTimeoutMs` the hub announced in `welcome`. The hub gives the surface
   * that long for the person (and `reqTimeoutMs` for the way there and back), then answers
   * the agent `E_TIMEOUT`. Time the app allows beyond it is time in which an answer would
   * count for a request nobody waits for. A hub limit that is not a positive number is not
   * one a hub can mean: the default stands in for it, as for the heartbeat.
   */
  get #consentMs(): number {
    const hub = this.#limits.consentTimeoutMs;
    return Math.min(this.#policy.consent.timeoutMs, typeof hub === 'number' && hub > 0 ? hub : DEFAULT_LIMITS.consentTimeoutMs);
  }

  /**
   * Update the cool-off for an answer; true when it revoked the agent's grant. A prompt nobody
   * answered and one the person put off with "Later" move the cool-off as a timeout always
   * did (an agent cannot throw card after card) and are no refusal: they do not count toward
   * the three that revoke a grant. `review`: the person opened the card again themselves;
   * leaving it unanswered then is nothing the agent did.
   */
  #recordAnswer(kind: ConsentRequest['kind'], owner: string, outcome: ConsentOutcome, review = false): boolean {
    if (outcome === 'cancel') return false;
    if (review && (outcome === 'later' || outcome === 'timeout')) return false;
    let cool: CoolOff | undefined;
    if (kind === 'attach') cool = this.#attachCoolOff;
    else {
      cool = this.#coolOff.get(owner);
      if (!cool) {
        if (outcome === 'allow' || outcome === 'always') return false;
        cool = { until: 0, level: 0, denials: 0 };
        if (this.#coolOff.size >= MAX_COOL_OFF_ENTRIES) this.#coolOff.delete(this.#coolOff.keys().next().value!);
        this.#coolOff.set(owner, cool);
      }
    }
    if (outcome === 'allow' || outcome === 'always') {
      cool.until = 0;
      cool.level = 0;
      cool.denials = 0;
      return false;
    }
    cool.level++;
    cool.until = Date.now() + Math.min(COOL_OFF_MAX_MS, COOL_OFF_BASE_MS * 2 ** Math.min(cool.level - 1, 10));
    if (outcome === 'deny') cool.denials++;
    if (kind === 'action' && cool.denials >= REVOKE_AFTER_DENIALS && this.#sessions.has(owner)) {
      cool.denials = 0;
      this.#revoke(owner);
      return true;
    }
    return false;
  }

  /**
   * Put the request to the person, through the app's consent handler or the driver's own
   * prompt, and wait until its time is up at the latest. A yes that comes after that is a
   * timeout, whatever the timers did.
   */
  async #ask(req: ConsentRequest, owner: string, o: AskOptions): Promise<ConsentAnswer> {
    const timeoutMs = Math.max(0, Math.min(this.#consentMs, o.timeoutMs ?? Infinity));
    const custom = this.#o.consent;
    if (custom) {
      // The request's time runs from now, when it arrived: the handlers are asked one at a
      // time, and one that waits its turn does not get its time afresh.
      const until = Date.now() + timeoutMs;
      let withdrawn = false;
      const run = async (): Promise<ConsentOutcome> => {
        // Withdrawn, or out of time, while it waited its turn: the handler is not asked.
        if (withdrawn) return 'cancel';
        const left = until - Date.now();
        if (left <= 0) return 'timeout';
        let timer: ReturnType<typeof setTimeout> | undefined;
        // The deadline is a time: `#busy` ends the wait when anything asks after it, so the
        // request is a refusal even where the timer below never fires.
        const pending = { until, expire: (): void => {} };
        try {
          return await Promise.race([
            Promise.resolve()
              .then(() => custom(jsonClone(req)))
              .then((v): ConsentOutcome => (v === true && Date.now() < pending.until ? 'allow' : v === true ? 'timeout' : 'deny')),
            new Promise<ConsentOutcome>((r) => {
              pending.expire = () => r('timeout');
              this.#customAsks.add(pending);
              timer = setTimeout(() => r('timeout'), left);
            }),
          ]);
        } catch (e) {
          // A failing handler is no answer from the person: it counts like a timeout.
          console.error('[reins] consent handler failed:', e);
          return 'timeout';
        } finally {
          this.#customAsks.delete(pending);
          if (timer) clearTimeout(timer);
        }
      };
      const p = this.#consentChain.then(run, run);
      this.#consentChain = p.then(
        () => {},
        () => {},
      );
      // The handler cannot be told to stop asking. A request the hub withdraws (`detach`) is
      // answered at once, and whatever the handler says afterwards counts for nothing.
      return new Promise<ConsentAnswer>((resolve) => {
        const withdraw = (): void => {
          withdrawn = true;
          if (this.#withdraw.get(owner) === withdraw) this.#withdraw.delete(owner);
          resolve({ outcome: 'cancel' });
        };
        this.#withdraw.set(owner, withdraw);
        const settle = (outcome: ConsentOutcome): void => {
          if (this.#withdraw.get(owner) === withdraw) this.#withdraw.delete(owner);
          resolve({ outcome });
        };
        p.then(settle, () => settle('timeout'));
      });
    }
    const overlay = this.#overlay;
    if (!overlay) return { outcome: 'cancel' };
    const view: ConsentView = { kind: req.kind, agentName: req.agent.name, agentId: req.agent.id, appName: this.#o.app.name };
    if (req.scopes) view.scopes = req.scopes;
    if (req.action) view.action = { name: req.action.name, description: req.action.description, risk: req.action.risk };
    if (req.args !== undefined) view.args = req.args;
    if (req.preview !== undefined) view.preview = req.preview;
    if (req.borrowed !== undefined) view.borrowed = req.borrowed;
    if (req.action?.undo === true && this.#undoOn) view.undoMs = this.#policy.human.undoMs;
    if (req.reason) view.reason = req.reason;
    if (req.hubVerified === false) view.unverifiedHub = true;
    if (o.always && req.kind === 'action') view.always = true;
    if (o.remembers && req.kind === 'action') view.remembers = true;
    if (req.kept && req.kept.length) {
      view.kept = [...req.kept];
      if (o.keptWhy) view.keptWhy = o.keptWhy;
    }
    if (req.tripped) view.tripped = TRIPPED[req.tripped];
    if (o.later) view.later = true;
    if (o.review) view.review = o.review;
    if (o.offers && o.offers.length && req.kind === 'attach') view.offers = o.offers;
    if (o.offersHeld && o.offersHeld.length && req.kind === 'attach') view.offersHeld = o.offersHeld;
    if (o.burst && req.kind === 'action') view.burst = o.burst;
    if (o.despite && req.kind === 'action') view.despite = o.despite;
    // Where the person may set a rule on this card, they may set it for a time.
    if ((view.always || view.offers) && this.#policy.human.allowMs > 0 && !this.#hub01) view.allowMs = this.#policy.human.allowMs;
    return overlay.ask(view, timeoutMs, owner);
  }

  // ───────── requests that wait ─────────

  /**
   * Is there a waiting list at all (SPEC 12, "Requests that wait"): the policy gives requests
   * time to wait, the person has the panel to answer them in and the indicator that leads
   * there, the prompt is the driver's own (an app's handler cannot be opened again), and the
   * hub speaks 0.2. Otherwise a prompt nobody answers is a refusal, as it always was. A
   * request waits only where its agent speaks 0.2 as well (`Session.v02`).
   */
  get #waitOn(): boolean {
    return !this.#hub01 && this.#policy.consent.waitMs > 0 && this.#policy.human.panel && this.#o.indicator !== false && !this.#o.consent && this.#overlay !== null;
  }

  /** May one more request of this agent join the list: at most three of one agent, twelve in all. */
  #mayWait(ag: string): boolean {
    if (!this.#waitOn) return false;
    this.#sweepWaiting();
    return this.#waiting.length < WAIT_MAX_TOTAL && this.#waiting.filter((w) => w.ag === ag).length < WAIT_MAX_PER_AGENT;
  }

  /** What makes an `act` request the same request as one that waits: the action, and its arguments in canonical JSON. */
  #actKey(a: string, args: unknown): string | undefined {
    try {
      const key = canonicalJson({ a, args: args === undefined ? {} : args });
      return key.length <= WAIT_KEY_MAX ? key : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * The entry for the same request of the same agent, if one is in the list. For an attach the
   * agent is also told by its credential, where the hub said which: a session id that comes
   * with another credential is another agent.
   */
  #waitingFor(ag: string, kind: Waiting['kind'], key: string | undefined, cred?: string): Waiting | undefined {
    if (key === undefined) return undefined;
    this.#sweepWaiting();
    return this.#waiting.find((w) => w.ag === ag && w.kind === kind && w.key === key && (cred === undefined || w.cred === cred));
  }

  /**
   * The approved entry a request may use: its ticket names the entry, the agent is the one
   * that asked (for an attach also the same credential, where the hub said which), and what
   * it asks is the same. A ticket that is unknown, used, expired or another agent's names
   * nothing, and the request is then handled as if it carried none.
   */
  #approved(p: Record<string, unknown>, ag: string, kind: Waiting['kind'], key: string | undefined, cred = ''): Waiting | undefined {
    const tk = get(p, 'tk');
    if (key === undefined || typeof tk !== 'string' || !TICKET_PATTERN.test(tk)) return undefined;
    this.#sweepWaiting();
    const w = this.#waiting.find((x) => x.tk === tk);
    if (!w || !w.approved || w.ag !== ag || w.kind !== kind || w.key !== key) return undefined;
    if (kind === 'attach' && w.cred !== '' && w.cred !== cred) return undefined;
    return w;
  }

  /**
   * The request joins the list. Returns the error that tells the agent so: `E_WAITING` with
   * the ticket and how long the request waits. Nothing ran.
   */
  #wait(e: Omit<Waiting, 'id' | 'tk' | 'asked' | 'until' | 'approved'>): ReinsError {
    let tk: string;
    try {
      tk = randomToken(16);
    } catch {
      // No source of randomness, no ticket: the request ends as it always did.
      return new ReinsError('E_CONSENT', 'the user did not answer');
    }
    const now = Date.now();
    const w: Waiting = { ...e, id: ++this.#waitSeq, tk, asked: now, until: now + this.#policy.consent.waitMs, approved: false };
    this.#waiting.push(w);
    this.#waitingChanged();
    return this.#waitingError(w);
  }

  #waitingError(w: Waiting): ReinsError {
    const ms = Math.max(0, w.until - Date.now());
    const msg = w.approved ? 'the person approved this request: send it again with its ticket' : 'the request waits for the person at the page; nothing ran';
    return new ReinsError('E_WAITING', msg, { tk: w.tk, ms });
  }

  /** Take an entry out of the list. With `answer`, the agent is told (`evt user {kind:"answer"}`). */
  #removeWaiting(w: Waiting, answer?: 'deny' | 'expired'): void {
    const i = this.#waiting.indexOf(w);
    if (i < 0) return;
    this.#waiting.splice(i, 1);
    if (answer !== undefined) this.#answer(w, answer);
    this.#waitingChanged();
  }

  /**
   * The requests of one agent leave the list: with its grant, or when the hub withdraws them.
   * With `tell`, the agent is told `expired` for each (the hub relays it if the agent is still
   * there), so that an SDK holding a ticket does not wait on it.
   */
  #dropWaiting(ag: string, tell = false): void {
    const gone = this.#waiting.filter((w) => w.ag === ag);
    if (!gone.length) return;
    this.#waiting = this.#waiting.filter((w) => w.ag !== ag);
    if (tell) for (const w of gone) this.#answer(w, 'expired');
    this.#waitingChanged();
  }

  /** Tell the agent how its waiting request was answered. Its ticket names the request; an action is named, never its arguments. */
  #answer(w: Waiting, answer: 'allow' | 'deny' | 'expired'): void {
    const d: Record<string, unknown> = { kind: 'answer', tk: w.tk, answer };
    if (w.kind === 'action' && w.action !== undefined) d.a = w.action;
    this.#send('user', d, w.ag);
  }

  /**
   * Entries past their time leave the list, judged by the clock: the agent is told `expired`.
   * Called whenever the list is looked at; the timer only saves the wait.
   */
  #sweepWaiting(): void {
    const now = Date.now();
    const gone = this.#waiting.filter((w) => now >= w.until && !w.reviewing);
    if (!gone.length) return;
    this.#waiting = this.#waiting.filter((w) => !gone.includes(w));
    for (const w of gone) {
      this.#answer(w, 'expired');
      if (!w.approved) this.#log({ agent: w.agent.name, ag: w.ag, what: w.kind === 'attach' ? 'connect: waited, and nobody answered in time' : `${w.action}: waited, and nobody answered in time`, outcome: '' });
    }
    this.#waitingChanged();
  }

  /** The list changed: the indicator, the panel, the app (`attention`) and the timer for the next entry that ends. */
  #waitingChanged(): void {
    this.#refreshIndicator();
    this.#attention();
    if (this.#waitTimer) clearTimeout(this.#waitTimer);
    this.#waitTimer = null;
    let first: number | undefined;
    for (const w of this.#waiting) if (first === undefined || w.until < first) first = w.until;
    if (first === undefined || !this.#domOn) return;
    this.#waitTimer = setTimeout(() => {
      this.#waitTimer = null;
      this.#sweepWaiting();
    }, Math.min(Math.max(0, first - Date.now()) + 20, 2 ** 31 - 1));
  }

  /** Tell the app how many prompts are up and how many requests wait, when either number changed. Counts only. */
  #attention(): void {
    const now = Date.now();
    const next: Attention = { asking: this.#askingTotal, waiting: this.#waiting.filter((w) => !w.approved && now < w.until).length };
    if (next.asking === this.#attended.asking && next.waiting === this.#attended.waiting) return;
    this.#attended = next;
    this.#emit('attention', { ...next });
  }

  #logWaiting(w: Waiting, what: string): void {
    this.#log({ agent: w.agent.name, ag: w.ag, what, outcome: '', you: true });
  }

  /**
   * The person pressed Review on a waiting request: its card comes up again as it was asked,
   * with every rule a card has. Allow approves the request: the agent is told, and its next
   * identical request with the ticket runs, once, within the time the entry has left. Deny
   * refuses it. "Later", or no answer, leaves it in the list.
   */
  async #review(id: number): Promise<void> {
    this.#sweepWaiting();
    const w = this.#waiting.find((x) => x.id === id);
    const overlay = this.#overlay;
    if (!w || w.approved || w.reviewing || !overlay || !this.#waitOn) return;
    // One card at a time for one agent, and four in all, as for every prompt.
    if ((this.#asking.get(w.ag) ?? 0) > 0 || this.#askingTotal >= MAX_PROMPTS) return;
    const o: AskOptions = { later: true, review: { asked: w.asked }, timeoutMs: w.until - Date.now() };
    let req: ConsentRequest;
    let def: ActionDef | undefined;
    const s = this.#sessions.get(w.ag);
    if (w.kind === 'action') {
      const entry = w.action !== undefined ? this.#actions.get(w.action) : undefined;
      def = entry?.def;
      if (!s || !entry || !def) return this.#removeWaiting(w);
      req = { kind: 'action', agent: { ...s.agent }, action: jsonClone(def), args: jsonClone(w.args) };
      if (entry.preview) {
        // The card says what the call would change now, not what it would have changed when
        // the agent asked: the approval is for what the person reads on it.
        w.reviewing = true;
        try {
          req.preview = await this.#previewOf(s, entry, w.args);
        } catch {
          // Without it there is no card. The request stays: the person can try again, or discard it.
          if (this.#waiting.includes(w)) overlay.followUp({ text: `Not opened: this app could not say what ${clip(def.name, 80)} would do now. The request still waits.` });
          return;
        } finally {
          w.reviewing = false;
        }
        // While the app worked it out the request may have ended, or another prompt come up.
        this.#sweepWaiting();
        if (!this.#waiting.includes(w) || this.#overlay !== overlay || this.#sessions.get(w.ag) !== s) return;
        if ((this.#asking.get(w.ag) ?? 0) > 0 || this.#askingTotal >= MAX_PROMPTS) return;
        o.timeoutMs = w.until - Date.now();
        w.preview = canonicalJson(req.preview);
      }
      if (w.borrowed) req.borrowed = jsonClone(w.borrowed);
      // As when it was asked: what would let the action run without asking does not cover it.
      const c = w.c === true;
      const waiver = this.#waiver(s, def, c, this.#verdict(s, def, c));
      if (waiver && this.#asksDespite(def, c, w.borrowed)) o.despite = waiver;
      else o.always = this.#mayOfferAlways(s, def, c);
    } else {
      const scopes = w.scopes ?? [];
      req = { kind: 'attach', agent: { ...w.agent }, scopes: [...scopes] };
      if (w.reason) req.reason = w.reason;
      if (!this.#hubVerified) req.hubVerified = false;
      const before = this.#keptFor(w.cred);
      const lines = this.#keptLines(before, scopes);
      if (lines.length) req.kept = lines;
      o.keptWhy = w.cred === '' ? KEPT_UNSURE : KEPT_SAME;
      const tripped = this.#trippedBefore(w.cred);
      if (tripped) req.tripped = tripped;
      Object.assign(o, this.#offersFor(w.offered ?? [DEFAULT_LEVEL], w.hub ?? null, before));
    }
    w.reviewing = true;
    const was = new Map(this.#actions);
    let r: Consent;
    try {
      r = await this.#consent(req, w.ag, o);
    } catch {
      // The third refusal in a row ended the agent's grant, and its requests with it.
      r = { answer: 'no' };
    } finally {
      w.reviewing = false;
    }
    // Gone meanwhile: the grant ended, the hub withdrew it, the person pressed Stop.
    if (!this.#waiting.includes(w)) return;
    if (Date.now() >= w.until) return this.#sweepWaiting();
    const label = agentLabel(w.agent.name, w.ag);
    if (r.answer === 'allow' || r.answer === 'always') {
      w.approved = true;
      Object.assign(w, this.#ticked(r.rules, was));
      if (r.ms !== undefined) w.ms = r.ms;
      // "Always allow" sets the person's rule at once, as on any card.
      if (r.answer === 'always' && w.action !== undefined) this.#setRule(w.ag, w.action, 'allow', r.ms);
      this.#answer(w, 'allow');
      this.#logWaiting(w, w.kind === 'attach' ? 'Approved its waiting request to connect' : `Approved ${w.action}, which was waiting`);
      this.#waitingChanged();
      overlay.followUp({ text: `Approved. ${label} is told. ${w.kind === 'attach' ? 'It may connect' : `${clip(w.action ?? '', 80)} runs`} when it asks again, before ${hhmm(w.until)}.` });
    } else if (r.answer === 'no') {
      this.#logWaiting(w, w.kind === 'attach' ? 'Refused its waiting request to connect' : `Refused ${w.action}, which was waiting`);
      this.#removeWaiting(w, 'deny');
      if (s && def && this.#sessions.get(w.ag) === s) this.#afterDeny(s, def);
    }
  }

  /** The person pressed Discard on a waiting request, or took back an approval the agent has not used: it is refused, with no card. */
  #discard(id: number): void {
    this.#sweepWaiting();
    const w = this.#waiting.find((x) => x.id === id);
    if (!w || w.reviewing) return;
    const what = w.kind === 'attach' ? 'its waiting request to connect' : `${w.action}, which was waiting`;
    this.#logWaiting(w, w.approved ? `Took back the approval of ${what}` : `Discarded ${what}`);
    this.#removeWaiting(w, 'deny');
  }

  /**
   * What an attach prompt offers to allow without asking each time (SPEC 12, "Offers at
   * attach"): the actions the policy names for which the person could set the rule `allow` in
   * the panel, and those left out because what the person tightened for this agent stays.
   */
  #offersFor(offered: Level[], hub: Session['hub'], kept: Tightened): Pick<AskOptions, 'offers' | 'offersHeld'> {
    const names = this.#policy.human.offer;
    if (!names.length || this.#hub01 || this.#o.consent || !this.#policy.human.panel || this.#o.indicator === false) return {};
    const actions = [...this.#actions.values()].filter((a) => !this.#coming.has(a.def.name)).map((a) => ({ name: a.def.name, risk: a.def.risk, base: stricter(decideAction(this.#policy, a.def), hub ? (hub.get(a.def.name) ?? 'confirm') : 'confirm') }));
    const free = offeredActions({ offer: names, actions, offered });
    const now = offeredActions({ offer: names, actions, offered, kept: { level: kept.strict && offered.includes('strict') ? 'strict' : undefined, rules: kept.rules } });
    const offers = now.map((n) => {
      const d = this.#actions.get(n)!.def;
      return { name: d.name, description: d.description, risk: d.risk };
    });
    const held = free.filter((n) => !now.includes(n));
    return { ...(offers.length > 0 && { offers }), ...(held.length > 0 && { offersHeld: held }) };
  }

  /**
   * What the person ticked on a card, without the actions that went while it was up, also where
   * one has come back: `was` has the actions as they were when the card was made.
   */
  #ticked(rules: string[] | undefined, was: ReadonlyMap<string, ActionEntry>): { rules?: string[] } {
    return rules === undefined ? {} : { rules: rules.filter((n) => this.#actions.get(n) === was.get(n)) };
  }

  /** Set the offers the person ticked at attach as their rules, now that the grant exists at the hub too. */
  #applyOffers(s: Session): void {
    const o = s.offers;
    if (!o) return;
    s.offers = undefined;
    if (this.#sessions.get(s.ag) !== s) return;
    // What the person tightened wins over an offer, also one they ticked and approved before
    // they set it: an Ask or a Block for the action, on this grant or kept for the agent, is
    // not overwritten by a rule `allow`, and the kept rule is not taken away.
    const kept = this.#keptFor(s.cred);
    for (const name of o.names) {
      const held = s.rules.get(name) ?? kept.rules.get(name);
      if (held === 'confirm' || held === 'deny') {
        this.#log({ agent: s.agent.name, ag: s.ag, what: `${name}: offer not applied, your ${held === 'deny' ? 'Block' : 'Ask'} rule stays`, outcome: '' });
        continue;
      }
      this.#setRule(s.ag, name, 'allow', o.ms);
    }
  }

  /**
   * After the person refused an action: a notice that says so and offers, in one click each, to
   * block that action for that agent from now on (it asks less of them, so one click), and,
   * where the agent may chat, to open the Chat tab addressed to it. It asks nothing.
   */
  #afterDeny(s: Session, def: ActionDef): void {
    const overlay = this.#overlay;
    if (!overlay || this.#o.consent || this.#o.indicator === false || this.#hub01 || this.#sessions.get(s.ag) !== s) return;
    const label = agentLabel(s.agent.name, s.ag);
    const name = clip(def.name, 80);
    const actions: NonNullable<FollowUp['actions']> = [];
    if (this.#policy.human.panel && this.#rulesNow(s).get(def.name) !== 'deny') {
      actions.push({
        label: 'Block this action',
        k: 'block',
        run: () => (this.#setRule(s.ag, def.name, 'deny') ? `Blocked. ${label} can no longer ask for ${name}. You can change this from the "AI connected" indicator.` : undefined),
      });
    }
    if (this.#chatOn && s.scopes.includes('chat')) actions.push({ label: 'Say why in the chat', k: 'chat', run: () => void overlay.openChat(s.ag) });
    if (actions.length) overlay.followUp({ text: `Denied. ${name} did not run for ${label}.`, actions });
  }

  // ───────── undo ─────────

  /**
   * Can the person undo anything on this page at all (SPEC 12, "Undo"): the policy gives them
   * time for it, and there are the driver's own notices and the panel with its Activity tab
   * to do it from. Without either an undo could be promised and then not be reached.
   */
  get #undoSet(): boolean {
    return this.#policy.human.undoMs > 0 && this.#policy.human.panel && this.#o.indicator !== false && !this.#o.consent;
  }

  /** And on this link: with a hub that speaks 0.1 there is no undo. */
  get #undoOn(): boolean {
    return this.#undoSet && !this.#hub01;
  }

  /**
   * A call has run and can be undone from now on, for `human.undoMs`: the notice says so, with
   * Undo, and so does the call's entry in the Activity tab. The grant need not be live any
   * more: the person may have pressed Stop while the handler ran.
   */
  #offerUndo(s: Session, action: string, fn: () => unknown): Undoable | undefined {
    this.#sweepUndos();
    if (this.#undos.length >= MAX_UNDOS) {
      const oldest = this.#undos.find((x) => x.mark.state === 'open');
      if (!oldest) return undefined;
      this.#dropUndo(oldest, 'over');
    }
    const ms = this.#policy.human.undoMs;
    const u: Undoable = { mark: { key: ++this.#undoSeq, until: Date.now() + ms, state: 'open' }, id: `u${++s.undos}`, s, action, fn };
    this.#undos.push(u);
    this.#undosChanged();
    this.#undoNotice(u, `Ran. ${agentLabel(s.agent.name, s.ag)} did ${clip(action, 80)}.`, ms);
    return u;
  }

  #undoNotice(u: Undoable, text: string, ms: number): void {
    this.#overlay?.followUp({
      key: `undo:${u.mark.key}`,
      text,
      ms,
      actions: [
        {
          label: 'Undo',
          k: 'undo',
          run: () => {
            this.#sweepUndos();
            if (u.mark.state !== 'open') return 'The time to undo this is over.';
            void this.#undo(u.mark.key);
            return true;
          },
        },
      ],
    });
  }

  /**
   * Nobody is attached any more, and the notice with Undo may have gone with the last agent:
   * the person who pressed Stop because of what an agent did is shown it again, for the latest
   * action. Any others are in the Activity tab, where the indicator leads as long as there
   * are some.
   */
  #undoAgain(lead: string): void {
    const overlay = this.#overlay;
    if (!overlay || !this.#want || this.#sessions.size > 0) return;
    this.#sweepUndos();
    const open = this.#undos.filter((x) => x.mark.state === 'open');
    const u = open[open.length - 1];
    if (!u || overlay.followKey?.startsWith('undo:')) return;
    const left = u.mark.until - Date.now();
    const more = open.length > 1 ? ` ${open.length - 1} more can be undone in the Activity tab.` : '';
    this.#undoNotice(u, `${lead} ${clip(u.action, 80)} can still be undone for ${span(left)}.${more}`, left);
  }

  /**
   * The person pressed Undo: on the notice, or on the entry in the Activity tab. Nothing else
   * calls this. The app's function runs, once, at the moment of the press and outside the
   * command queue, so no agent's command can hold it up. The agent is told only when it
   * succeeded, and only under the grant the call was made under.
   */
  async #undo(key: number): Promise<void> {
    this.#sweepUndos();
    const u = this.#undos.find((x) => x.mark.key === key);
    if (!u || u.mark.state !== 'open') return;
    u.mark.state = 'running';
    const name = clip(u.action, 80);
    const k = `undo:${key}`;
    this.#overlay?.followSay(k, `Undoing ${name}…`, UNDO_TIMEOUT_MS + 2000);
    const late = `no end within ${UNDO_TIMEOUT_MS / 1000} s`;
    const until = Date.now() + UNDO_TIMEOUT_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const over = new Promise<never>((_, reject) => {
      const expire = (): void => reject(new Error(late));
      u.running = { until, expire };
      timer = setTimeout(expire, UNDO_TIMEOUT_MS);
    });
    over.catch(() => {});
    this.#undosChanged();
    // The app's code, over what an agent chose: the chat composer takes no input meanwhile.
    this.#holdChat(1);
    let ok = false;
    try {
      await Promise.race([u.fn(), over]);
      // The clock decides, whether or not the timer fired.
      if (Date.now() > until) throw new Error(late);
      ok = true;
    } catch (e) {
      console.error(`[reins] undo of ${name} failed:`, e);
    } finally {
      if (timer) clearTimeout(timer);
      this.#holdChat(-1);
    }
    // The driver was disconnected meanwhile: there is nobody to tell and nothing to show.
    if (!this.#undos.includes(u)) return;
    this.#dropUndo(u, ok ? 'done' : 'failed');
    if (ok && this.#sessions.get(u.s.ag) === u.s) this.#send('user', { kind: 'undo', a: u.action, id: u.id }, u.s.ag);
    this.#refresh();
    this.#undosChanged();
    const text = ok ? `Undone. What ${agentLabel(u.s.agent.name, u.s.ag)} did with ${name} was taken back.` : `${name} could not be undone.`;
    // With nobody attached there may be no other place that says how it went.
    if (!this.#overlay?.followSay(k, text) && !this.#sessions.size) this.#overlay?.followUp({ text });
  }

  #dropUndo(u: Undoable, state: 'done' | 'failed' | 'over'): void {
    u.mark.state = state;
    this.#undos = this.#undos.filter((x) => x !== u);
  }

  /** Undos past their time go, judged by the clock, and one that has run too long is given up. The timer only saves the wait. */
  #sweepUndos(): void {
    const now = Date.now();
    let any = false;
    for (const u of [...this.#undos]) {
      if (u.running) {
        if (now > u.running.until) u.running.expire();
      } else if (now >= u.mark.until) {
        this.#dropUndo(u, 'over');
        any = true;
      }
    }
    if (any) this.#undosChanged();
  }

  /** What can be undone changed: the indicator, the Activity tab, and the timer for the next one that ends. */
  #undosChanged(): void {
    this.#refreshIndicator();
    this.#overlay?.activity(this.#activity);
    if (this.#undoTimer) clearTimeout(this.#undoTimer);
    this.#undoTimer = null;
    const ends = this.#undos.map((u) => u.running?.until ?? u.mark.until);
    if (!ends.length || !this.#domOn) return;
    this.#undoTimer = setTimeout(() => {
      this.#undoTimer = null;
      this.#sweepUndos();
    }, Math.max(0, Math.min(...ends) - Date.now()) + 20);
  }

  // ───────── requests ─────────

  async #request(m: string, p: Record<string, unknown>, f: ReqFrame): Promise<unknown> {
    if (!isObj(p)) bad('params must be an object');
    this.#flushMutations();
    // The URL and title are looked at whenever a request arrives, not only when the poll's
    // timer fires: a timer may never fire.
    this.#checkNav();
    // Whatever has a time is looked at when a request arrives: a timer may never fire.
    this.#lapseRules();
    this.#sweepWaiting();
    this.#sweepUndos();
    if (m === 'attach') return this.#attach(p, f);
    if (m === 'detach') {
      if (typeof f.ag === 'string') {
        // Also refuses a prompt still pending for an attach the hub gave up on (the agent went
        // away, or the hub's wait ran out), so that a later yes attaches nobody: the driver's
        // own prompt, a request an app's handler is still asking about, and what waits. A
        // prompt withdrawn this way counts for the cool-off as one nobody answered.
        if ((this.#asking.get(f.ag) ?? 0) > 0) this.#withdrawnBy.add(f.ag);
        this.#overlay?.cancel(f.ag);
        this.#withdraw.get(f.ag)?.();
        this.#dropWaiting(f.ag, true);
        this.#drop(f.ag, typeof p.why === 'string' ? p.why.slice(0, 16) : 'hub');
      }
      return {};
    }
    if (m === 'stream.close') return this.#streamClose(p, f);
    if (m === 'chat.undelivered') {
      // The hub did not hand a message of the person to this agent: the tab says so on the message.
      const to = typeof f.ag === 'string' ? this.#sessions.get(f.ag) : undefined;
      const id = p.id;
      if (to && typeof id === 'number' && Number.isSafeInteger(id) && this.#room.undelivered(to.chat, id)) this.#drawChat();
      return {};
    }
    const scope = methodScope(m);
    const handler = scope !== undefined && hasOwn(this.#handlers, m) ? this.#handlers[m] : undefined;
    if (!handler || scope === undefined) throw new ReinsError('E_UNKNOWN_METHOD', 'unknown method');
    // The surface checks for itself, in this order: grant, scope, pause, prompt up, params.
    // `act.preview` shares its scope with a method of 0.1, so the scope does not keep it off such a link.
    if (m === 'act.preview' && this.#hub01) throw new ReinsError('E_UNKNOWN_METHOD', 'unknown method');
    const s = typeof f.ag === 'string' ? this.#sessions.get(f.ag) : undefined;
    if (!s) throw new ReinsError('E_NOT_ATTACHED', 'not attached');
    // The answer to its attach is out: what the person ticked there is set, and reported, now.
    this.#applyOffers(s);
    try {
      // `s.scopes` is what is in force now: a scope the person switched off is refused here.
      if (!s.scopes.includes(scope)) throw new ReinsError('E_SCOPE', `grant lacks scope ${scope}`);
    } catch (e) {
      if (e instanceof ReinsError) this.#logCommand(s, m, p, e.code);
      throw e;
    }
    // Before anything else is said of the request: whether its arguments fit, control is paused
    // or a prompt is up would tell a decoy from an action, or let it pass unseen.
    const trip = this.#tripIn(m, p);
    if (trip) this.#trip(s.agent, s.cred, m, trip);
    try {
      // Pause holds what changes the page. Saying something in the chat changes nothing there,
      // so a paused agent can still answer the person.
      if (this.#paused && !READ_ONLY_METHODS.includes(m) && !CHAT_SPEAK_METHODS.includes(m)) throw new ReinsError('E_PAUSED', 'the user paused agent control');
      // While the person is looking at a consent prompt nothing may change the page under it,
      // from any agent: what they approve is what runs. Nothing talks over it either.
      if (!READ_ONLY_METHODS.includes(m)) this.#requireIdle();
      if (!READ_ONLY_METHODS.includes(m)) this.#requireOverlay();
    } catch (e) {
      if (e instanceof ReinsError) this.#logCommand(s, m, p, e.code);
      throw e;
    }
    const info: Record<string, unknown> = { agent: { ...s.agent }, m };
    if ((m === 'act' || m === 'act.preview') && typeof p.a === 'string') info.a = p.a.slice(0, 64);
    const note: CommandNote = {};
    try {
      const r = await handler(s, p, f, note);
      this.#emit('command', { ...info, ok: true, ...(note.by !== undefined && { by: note.by }) });
      this.#logCommand(s, m, p, 'ok', note);
      return r;
    } catch (e) {
      const err = e instanceof ReinsError ? e : fromHandler(e, m);
      this.#emit('command', { ...info, ok: false, code: err.code });
      // Who let it run is said of one that ran; an undo there is, also when its result could not be sent.
      this.#logCommand(s, m, p, err.code, note.undo !== undefined ? { undo: note.undo } : {});
      throw err;
    }
  }

  async #attach(p: Record<string, unknown>, f: ReqFrame): Promise<{ scopes: Scope[]; ttlMs: number; kept?: KeptSettings }> {
    const open: { ag: string; hub: Session['hub'] } = { ag: typeof f.ag === 'string' ? f.ag : '', hub: null };
    this.#attaches.add(open);
    try {
      return await this.#attachOne(p, f, open);
    } finally {
      this.#attaches.delete(open);
    }
  }

  /** `open.hub`: what the hub decides for each action, to which its answers to updates add while the person is asked. */
  async #attachOne(p: Record<string, unknown>, f: ReqFrame, open: { hub: Session['hub'] }): Promise<{ scopes: Scope[]; ttlMs: number; kept?: KeptSettings }> {
    // From a hub that speaks 0.1 only what 0.1 has is read: the agent, the scopes, the reason.
    if (this.#hub01) p = fieldsIn(p, V01.attachParams);
    const ag = f.ag;
    if (typeof ag !== 'string' || ag.length === 0 || ag.length > 64) bad('ag: required');
    const a = get(p, 'agent');
    if (!isObj(a) || typeof a.name !== 'string') bad('agent: expected {id, name}');
    const agent: AgentInfo = { id: ag, name: clip(a.name.replace(/\s+/g, ' ').trim(), 80) || ag };
    const requested = get(p, 'scopes');
    if (!Array.isArray(requested) || requested.length > 16 || !requested.every((x) => typeof x === 'string')) bad('scopes: expected a list');
    const reasonRaw = optStr(p, 'reason', 2000);
    const reason = reasonRaw === undefined ? undefined : clip(reasonRaw.replace(/\s+/g, ' ').trim(), 240);
    // Who this is, as far as the surface can tell: the id of the agent's credential, from a
    // hub it verified. Without one, every agent is the same agent to it.
    const credRaw = get(p, 'cred');
    const cred = this.#hubVerified && typeof credRaw === 'string' && credRaw.length >= 1 && credRaw.length <= 64 ? credRaw : '';
    // The words of the agent's own in this request, whole: its reason, and its name.
    const trip = this.#tripIn('attach', { name: a.name, reason: reasonRaw });
    if (trip) this.#trip(agent, cred, 'attach', trip);
    // `chat` needs a room the person can open: a surface without the panel grants none. Nor
    // does one whose hub speaks 0.1: that hub relays no chat message.
    const scopes = capScopes(requested as Scope[], this.#policy.scopes).filter((x) => x !== 'chat' || (this.#chatOn && !this.#hub01));
    if (!scopes.length) throw new ReinsError('E_SCOPE', 'no requested scope is allowed');
    // A surface holds a bounded number of grants: whatever the hub sends, the person's panel
    // lists no more agents than that. Refused before anybody is asked.
    const full = (): boolean => !this.#sessions.has(ag) && this.#sessions.size >= MAX_SURFACE_SESSIONS;
    if (full()) throw new ReinsError('E_BUSY', 'too many agents are attached to this page');
    // The hub's cap on the levels. Without a list from the hub, neither `auto` nor `bypass` is on offer.
    const hubLevels = get(p, 'levels');
    const offered: Level[] = this.#policy.human.panel ? capLevels(this.#policy.human.levels, Array.isArray(hubLevels) ? LEVELS.filter((l) => hubLevels.includes(l)) : []) : [DEFAULT_LEVEL];
    // What the hub's policy decides for each action of this app. A hub that does not say may
    // confirm anything; one entry that is missing or malformed counts as `confirm`.
    const said = get(p, 'decisions');
    open.hub = isObj(said) ? new Map([...this.#actions.keys()].map((name) => [name, hubDecision(said, name)])) : null;
    // Which version the agent's own link speaks: without a `v` from the hub, 0.1.
    const v02 = !speaks01(get(p, 'v'));
    // What the person tightened for this agent before stays: for its next grant, whichever
    // way the last one ended, and under whatever session id or name it comes back.
    const before = this.#keptFor(cred);
    const beforeLines = this.#keptLines(before, scopes);
    let d = this.#policy.attach;
    if (f.c === 1) d = stricter(d, 'confirm');
    // An unverified hub, or a page where the person has used Stop, never gets a silent attach.
    if (!this.#hubVerified) d = stricter(d, 'confirm');
    if (this.#stopped) d = stricter(d, 'confirm');
    // Nor does an attach that follows a tightening where the surface cannot tell whether this
    // is the agent the person restricted: they are asked, and told what stays.
    if (cred === '' && beforeLines.length > 0) d = stricter(d, 'confirm');
    // Nor one of an agent that a tripwire stopped here, or that may be that agent.
    const tripped = this.#trippedBefore(cred);
    if (tripped) d = stricter(d, 'confirm');
    if (d === 'deny') throw new ReinsError('E_DENIED', 'attach denied by policy');
    this.#requireOverlay();
    // What makes an attach request the same request as one that waits: the agent, and the
    // scopes it would be granted.
    const key = scopes.join(',');
    /** What the person chose beside Allow: the offers they ticked, and for how long. */
    let chosen: { rules?: string[]; ms?: number } = {};
    if (d === 'confirm') {
      const ticket = this.#approved(p, ag, 'attach', key, cred);
      // The same request waits already: no second card, and the same ticket again.
      const same = ticket ? undefined : this.#waitingFor(ag, 'attach', key, cred);
      if (same) throw this.#waitingError(same);
      if (ticket) {
        // The person approved this very request in the waiting list: it goes ahead without a
        // prompt, and the approval is used up.
        if (ticket.rules !== undefined) chosen.rules = ticket.rules;
        if (ticket.ms !== undefined) chosen.ms = ticket.ms;
        this.#removeWaiting(ticket);
      } else {
        const epoch = this.#epoch;
        const stopGen = this.#stopGen;
        const req: ConsentRequest = { kind: 'attach', agent: { ...agent }, scopes: [...scopes] };
        if (reason) req.reason = reason;
        if (!this.#hubVerified) req.hubVerified = false;
        if (beforeLines.length) req.kept = beforeLines;
        if (tripped) req.tripped = tripped;
        const later = v02 && this.#mayWait(ag);
        const was = new Map(this.#actions);
        const r = await this.#consent(req, ag, { keptWhy: cred === '' ? KEPT_UNSURE : KEPT_SAME, later, ...this.#offersFor(offered, open.hub, before) });
        if (epoch !== this.#epoch) throw new ReinsError('E_GONE', 'connection closed');
        if (stopGen !== this.#stopGen) throw new ReinsError('E_CONSENT', 'the user declined');
        // A tripwire stopped this agent, under another grant, while the person was asked: the
        // card did not say so, and their answer does not count.
        if (tripped !== this.#trippedBefore(cred)) throw new ReinsError('E_CONSENT', 'ask again: a tripwire stopped this agent meanwhile');
        if (r.answer === 'unanswered') {
          // Nobody answered in time, or the person put it off: the request waits in the list,
          // where there is one and it has room. The agent is told so, with its ticket.
          if (later && this.#mayWait(ag) && !this.#waitingFor(ag, 'attach', key, cred)) {
            this.#log({ agent: agent.name, ag, what: 'connect', outcome: 'E_WAITING' });
            throw this.#wait({ kind: 'attach', ag, cred, agent: { ...agent }, key, scopes: [...scopes], ...(reason !== undefined && { reason }), offered: [...offered], hub: open.hub });
          }
          throw new ReinsError('E_CONSENT', 'the user did not answer');
        }
        if (r.answer === 'no') throw new ReinsError('E_CONSENT', 'the user declined');
        chosen = { ...r, ...this.#ticked(r.rules, was) };
      }
      // Re-check after the wait: the indicator must be visible when the grant starts.
      this.#requireOverlay();
      if (full()) throw new ReinsError('E_BUSY', 'too many agents are attached to this page');
    }
    if (this.#sessions.has(ag)) {
      // A prompt of the old grant that this attach withdraws counts for the cool-off as one nobody answered.
      if ((this.#asking.get(ag) ?? 0) > 0) this.#withdrawnBy.add(ag);
      this.#drop(ag, 'replaced', false);
    }
    // A new grant, also one that replaces another. What let the agent do more ended with the
    // old one: the level is `ask` again, there are no `allow` rules and no remembered
    // approvals. What the person tightened stays: Strict, their Ask and Block rules, the
    // scopes they switched off. Read again now: they may have changed something while asked.
    const kept = this.#keptFor(cred);
    const session: Session = { ag, agent, scopes, granted: [...scopes], level: DEFAULT_LEVEL, offered, hub: open.hub, had: new Set([...this.#actions.keys()].filter((n) => !this.#coming.has(n))), rules: new Map(), unsaid: new Set(), until: new Map(), runs: new Map(), nodes: null, rev: -1, subs: new Set(), sent: new Map(), approved: new Set(), undos: 0, untrusted: [], chat: {}, cred, v02 };
    const stays: KeptSettings = {};
    if (kept.strict && offered.includes('strict')) {
      session.level = 'strict';
      stays.level = 'strict';
    }
    for (const [name, rule] of kept.rules) {
      const def = this.#actions.get(name)?.def;
      // An action the app or the hub denies needs no rule, and takes none.
      if (!def || this.#base(session, def) === 'deny') continue;
      session.rules.set(name, rule);
      Object.defineProperty((stays.rules ??= {}), name, { value: rule, enumerable: true, writable: true, configurable: true });
    }
    const off = scopes.filter((x) => kept.off.has(x));
    if (off.length) {
      session.scopes = scopes.filter((x) => !kept.off.has(x));
      stays.off = off;
    }
    this.#sessions.set(ag, session);
    this.#keep(session);
    // What the person ticked on the prompt becomes their rule `allow` for each action, under
    // the conditions of every such rule. Not yet: the hub has no grant to record them for
    // until it has this request's answer. They are set right after that, and at the latest
    // when the agent's first request arrives, so before any action could run under them.
    if (chosen.rules && chosen.rules.length) {
      session.offers = { names: [...chosen.rules], ...(chosen.ms !== undefined && { ms: chosen.ms }) };
      this.#later(() => this.#applyOffers(session), 0);
    }
    // Who hears whom: the stricter of this page's policy and the hub's, which the hub sends
    // with every attach. A hub that sends none is taken to relay nothing.
    const hubRelay = get(p, 'chatRelay');
    // A hub that sends another value than before changes what the room relays, and with it
    // goes what the person switched on. Not silently: the hub is told `relay off` for each
    // agent that was switched on, and the Chat tab says what happened.
    const dropped = this.#room.setMode(stricterRelay(this.#policy.chatRelay, (CHAT_RELAY as readonly unknown[]).includes(hubRelay) ? (hubRelay as ChatRelay) : 'off'));
    if (dropped.changed) {
      this.#relayChanged(dropped.silenced, false, false);
      if (dropped.silenced.length > 0) this.#relayReset = true;
    }
    // In the room from now on: it reads nothing that was said before this moment, and under
    // `chatRelay: "person"` it hears no other agent until the person adds it.
    if (session.scopes.includes('chat')) this.#room.join(session.chat, ag, agent.name);
    this.#drawChat();
    const anyKept = stays.level !== undefined || stays.rules !== undefined || stays.off !== undefined;
    if (anyKept) this.#logYou(session, 'Kept what you set before');
    this.#refreshIndicator();
    this.#emit('attach', { agent: { ...agent }, scopes: [...session.scopes] });
    // The hub is told with the answer, so that the grant never exists there without them:
    // `scopes` are the scopes granted, `kept` what stays of the person's earlier settings.
    // (A hub that speaks 0.1 has no `kept`: what stays holds here all the same.)
    return anyKept && !this.#hub01 ? { scopes, ttlMs: this.#policy.ttlMs, kept: stays } : { scopes, ttlMs: this.#policy.ttlMs };
  }

  // ───────── method handlers ─────────

  #handlers: Record<string, Handler> = {
    observe: (s, p) => this.#observe(s, p),
    read: (s, p) => {
      const h = optStr(p, 'h', TARGET_MAX);
      const max = Math.min(MAX_READ, optNum(p, 'max', 1, Number.MAX_SAFE_INTEGER, true) ?? 2000);
      const el = h === undefined ? null : this.#tree.resolve(h);
      const r = this.#tree.readText(el, max);
      this.#keepUntrusted(s, () => this.#tree.untrusted(el));
      return r;
    },
    'state.get': (s, p) => {
      const name = optStr(p, 'name', 64);
      if (name !== undefined && !this.#states.has(name)) bad('unknown state');
      const state: Record<string, unknown> = {};
      // A state getter is the app's code, run here because an agent asked: the chat composer
      // takes no input while it runs, as with an action or a view.
      this.#holdChat(1);
      try {
        for (const n of name !== undefined ? [name] : [...this.#states.keys()]) {
          const v = this.#readState(n);
          Object.defineProperty(state, n, { value: v, enumerable: true, writable: true, configurable: true });
          s.sent.set(n, v);
        }
      } finally {
        this.#holdChat(-1);
      }
      return { state };
    },
    sub: (s, p) => {
      for (const t of this.#topics(p)) s.subs.add(t);
      return { topics: TOPICS.filter((t) => s.subs.has(t)) };
    },
    unsub: (s, p) => {
      for (const t of this.#topics(p)) s.subs.delete(t);
      return { topics: TOPICS.filter((t) => s.subs.has(t)) };
    },
    act: (s, p, f, note) => this.#act(s, p, f, note),
    'act.preview': (s, p, f) => this.#actPreview(s, p, f),
    'ui.click': (s, p) => {
      const h = reqStr(p, 'h', TARGET_MAX);
      return this.#ui(s, async () => {
        this.#guardPrivate(this.#target(h));
        const el = await this.#approach(h, s);
        this.#ready(s, 'ui', true);
        this.#guardPrivate(el);
        click(el, centerOf(el));
      });
    },
    'ui.type': (s, p) => {
      const h = reqStr(p, 'h', TARGET_MAX);
      const text = reqStr(p, 'text', MAX_TEXT);
      const clear = optBool(p, 'clear') ?? false;
      const enter = optBool(p, 'enter') ?? false;
      return this.#ui(s, async () => {
        const check = (el: Element) => {
          if (!isTextEntry(el)) bad('target does not take text');
          this.#guardPrivate(el);
          if (isReadOnly(el)) throw new ReinsError('E_NO_TARGET', 'target is read-only');
          // Replacing an editable's content would also wipe the private elements inside it.
          if (clear && !this.#policy.privateInput && isEditable(el) && hasPrivateInside(el)) throw new ReinsError('E_DENIED', 'target contains private content');
        };
        check(this.#target(h));
        const el = await this.#approach(h, s);
        this.#ready(s, 'ui', true);
        check(el);
        typeText(el, text, clear);
        if (enter) pressKey(el, 'Enter', this.#root!, this.#tabStop);
      });
    },
    'ui.select': (s, p) => {
      const h = reqStr(p, 'h', TARGET_MAX);
      const value = reqStr(p, 'value', 1000);
      return this.#ui(s, async () => {
        const check = (el: Element) => {
          if (el.localName !== 'select') bad('target is not a select');
          this.#guardPrivate(el);
        };
        check(this.#target(h));
        const el = await this.#approach(h, s);
        this.#ready(s, 'ui', true);
        check(el);
        selectOption(el, value);
      });
    },
    'ui.scroll': (s, p) => {
      const h = optStr(p, 'h', TARGET_MAX);
      const dx = optNum(p, 'dx', -1e6, 1e6);
      const dy = optNum(p, 'dy', -1e6, 1e6);
      const to = get(p, 'to');
      if (to !== undefined && to !== 'top' && to !== 'bottom' && to !== 'view') bad('to: expected top, bottom or view');
      if (to === 'view' && h === undefined) bad('h: required with to=view');
      if (to === undefined && !dx && !dy) bad('give dx, dy or to');
      return this.#ui(s, async () => {
        const el = h === undefined ? null : this.#target(h, true);
        if (el) this.#guardPrivate(el);
        if (to === 'view' && el) {
          try {
            el.scrollIntoView?.({ block: 'center', inline: 'nearest' });
          } catch {
            // no layout
          }
        } else if (to === 'top' || to === 'bottom') scrollTo(el, to, this.#win);
        if (dx || dy) scrollBy(el, dx ?? 0, dy ?? 0, this.#win);
      });
    },
    'ui.key': (s, p) => {
      const key = reqStr(p, 'key', 16);
      if (!(UI_KEYS as readonly string[]).includes(key)) bad('key: not a supported key');
      const h = optStr(p, 'h', TARGET_MAX);
      return this.#ui(s, async () => {
        let el: Element;
        if (h !== undefined) el = this.#target(h);
        else {
          const active = this.#doc.activeElement;
          // The focused element receives the key, exposed or not: a private one refuses it.
          if (active && active !== this.#doc.body) this.#guardPrivate(active);
          el = active && active !== this.#doc.body && this.#tree.exposedNow(active) ? active : (this.#doc.body ?? this.#root!);
        }
        // Every key, not only editing keys: arrows change a select, Enter submits, Space toggles.
        this.#guardPrivate(el);
        // Editing keys get the same read-only and disabled checks as ui.type.
        if (EDIT_KEYS.has(key) && (isReadOnly(el) || isDisabled(el))) throw new ReinsError('E_NO_TARGET', 'target is read-only');
        pressKey(el, key as UiKey, this.#root!, this.#tabStop);
      });
    },
    'cursor.move': (s, p) => this.#cursorMove(s, p),
    'cursor.set': (s, p) => {
      const visible = optBool(p, 'visible');
      const label = optStr(p, 'label', 40);
      const color = optStr(p, 'color', 7);
      if (color !== undefined && !COLOR_PATTERN.test(color)) bad('color: expected #rgb or #rrggbb');
      return this.#queue.push(() => {
        this.#ready(s, 'cursor');
        if (label !== undefined) {
          this.#overlay?.cursorLabel(label);
          this.#cursorLabelSet = true;
        }
        if (color !== undefined) this.#overlay?.cursorColor(color);
        if (visible !== undefined) this.#setCursor(visible, s);
        return {};
      });
    },
    'show.toast': (s, p) => {
      const text = reqStr(p, 'text', 2000);
      const kind = get(p, 'kind') ?? 'info';
      if (kind !== 'info' && kind !== 'ok' && kind !== 'warn') bad('kind: expected info, ok or warn');
      const ms = optNum(p, 'ms', 0, 600_000) ?? 4000;
      return this.#queue.push(() => {
        this.#ready(s, 'show');
        this.#overlay?.toast(clip(text, 500), kind as ToastKind, clamp(ms, 1000, 60_000), s.agent.name);
        return {};
      });
    },
    'show.highlight': (s, p) => {
      const h = reqStr(p, 'h', TARGET_MAX);
      const label = optStr(p, 'label', 80) ?? '';
      const ms = optNum(p, 'ms', 0, 600_000) ?? 3000;
      return this.#queue.push(() => {
        this.#ready(s, 'show');
        const el = this.#target(h, true);
        this.#overlay?.highlight(el, label, clamp(ms, 500, 60_000));
        return {};
      });
    },
    'show.view': (s, p) => this.#showView(s, p),
    'show.clear': (s) =>
      this.#queue.push(() => {
        this.#ready(s, 'show');
        this.#overlay?.clear();
        return {};
      }),
    'nav.go': (s, p) => {
      const url = reqStr(p, 'url', 2048);
      if (!navAllowed(this.#policy, url, this.#win.location.href)) throw new ReinsError('E_DENIED', 'navigation not allowed');
      return this.#queue.push(() => {
        this.#ready(s, 'nav');
        const href = this.#win.location.href;
        if (!navAllowed(this.#policy, url, href)) throw new ReinsError('E_DENIED', 'navigation not allowed');
        const target = new URL(url, href).href;
        // Answer first, then navigate, unless Stop, Pause, a consent prompt or a hidden
        // indicator came in between.
        this.#later(() => {
          if (this.#sessions.get(s.ag) !== s || !s.scopes.includes('nav') || this.#paused || this.#busy || !this.#overlayUsable()) return;
          this.#win.location.assign(target);
        }, 30);
        return {};
      });
    },
    // Chat is answered at once, like the read-only methods: it changes the chat tab and nothing
    // on the page, so it does not wait its turn behind commands that do.
    'chat.say': (s, p) => {
      const text = chatText(get(p, 'text'));
      if (text === undefined) bad(`text: expected 1 to ${CHAT_MAX_TEXT} characters`);
      const to = optStr(p, 'to', 64);
      if (to === '') bad('to: expected an agent id, or person');
      const posted = this.#room.agentSay(s.chat, text, to);
      this.#posted(posted);
      // The id the message has for the agent that said it.
      return { id: posted.id! };
    },
    'chat.read': (s, p) => {
      const since = optNum(p, 'since', 0, Number.MAX_SAFE_INTEGER, true);
      const max = optNum(p, 'max', 1, Number.MAX_SAFE_INTEGER, true);
      return this.#room.read(s.chat, since, max);
    },
    'chat.status': (s, p) => {
      const state = get(p, 'state');
      if (!isChatState(state)) bad('state: expected idle, thinking or working');
      const note = chatNote(get(p, 'note'));
      if (note === undefined) bad(`note: expected one line of at most ${CHAT_MAX_NOTE} characters`);
      this.#room.status(s.chat, state, note);
      this.#drawChat();
      return {};
    },
    'stream.open': (s, p) => {
      if (get(p, 'kind') !== 'pointer') bad('kind: expected pointer');
      // A pointer stream is raw coordinates by another name.
      if (!this.#policy.coordinates) throw new ReinsError('E_DENIED', 'raw coordinates are not allowed');
      const ch = optNum(p, 'ch', 0, 0xffff, true);
      if (ch === undefined) bad('ch: required');
      this.#streams.set(ch, { ch, ag: s.ag, granter: new CreditGranter(PTR_INITIAL_CREDIT), nextSeq: undefined });
      this.#setCursor(true, s);
      return { credit: PTR_INITIAL_CREDIT };
    },
  };

  #topics(p: Record<string, unknown>): Topic[] {
    const t = get(p, 'topics');
    if (!Array.isArray(t) || t.length > 8) bad('topics: expected a list');
    for (const x of t) if (!(SUBSCRIBABLE_TOPICS as readonly unknown[]).includes(x)) bad('topics: unknown topic');
    return t as Topic[];
  }

  #readState(name: string): unknown {
    const st = this.#states.get(name);
    if (!st) bad('unknown state');
    let v: unknown;
    try {
      v = jsonClone(st.get());
    } catch (e) {
      console.error(`[reins] state ${name} failed:`, e);
      throw new ReinsError('E_INTERNAL', 'state unavailable');
    }
    return v === undefined ? null : v;
  }

  notify(name?: string): void {
    if (!this.#peer || this.#peer.closed) return;
    const names = name === undefined ? [...this.#states.keys()] : this.#states.has(name) ? [name] : [];
    const targets = [...this.#sessions.values()].filter((s) => this.#hears(s, 'state'));
    if (!targets.length || !names.length) return;
    for (const n of names) {
      let value: unknown;
      try {
        value = this.#readState(n);
      } catch {
        continue;
      }
      for (const s of targets) {
        const patch = s.sent.has(n) ? mergeDiff(s.sent.get(n), value) : value;
        if (patch === undefined) continue;
        s.sent.set(n, value);
        this.#send('state', { name: n, patch }, s.ag);
      }
    }
  }

  #observe(s: Session, p: Record<string, unknown>): Observation {
    const since = optNum(p, 'since', 0, Number.MAX_SAFE_INTEGER, true);
    const boxes = optBool(p, 'boxes') ?? false;
    const snap = this.#tree.snapshot(boxes);
    this.#uiChanged();
    this.#keepUntrusted(s, () => this.#tree.untrusted());
    const o: Observation = { rev: snap.rev, url: this.#win.location.href, title: clip(this.#doc.title, 300), vp: this.#vp() };
    if (since !== undefined && s.nodes && since === s.rev) {
      o.base = since;
      o.ops = diffNodes(s.nodes, snap.nodes);
    } else o.nodes = snap.nodes;
    if (this.#paused) o.paused = true;
    s.nodes = snap.nodes;
    s.rev = snap.rev;
    return o;
  }

  // ───────── content that others wrote ─────────

  /**
   * An answer to this agent goes out: keep what other people wrote and it was able to read,
   * for as long as the grant lasts (SPEC 12, "Content others wrote"). What was kept before and
   * is there again counts as new; the oldest goes when there is too much.
   */
  #keepUntrusted(s: Session, read: () => UntrustedText[]): void {
    if (this.#policy.consent.untrusted === 'off') return;
    const fresh = read();
    if (!fresh.length) return;
    const seen = new Set<string>();
    const kept: UntrustedText[] = [];
    let room = BORROWED_CORPUS_CHARS;
    for (const e of [...fresh, ...s.untrusted]) {
      const text = clip(e.text, room);
      if (text === '' || seen.has(text)) continue;
      seen.add(text);
      kept.push({ text, from: e.from });
      room -= text.length;
      if (room <= 0) break;
    }
    s.untrusted = kept;
  }

  /**
   * What lets this request run without a prompt that was needed: the person's rule, the level,
   * or a remembered approval. Undefined when it asks, and when no prompt was needed. A
   * remembered approval stands in for the person never for `c:1`, under `strict` or under a
   * rule `confirm`.
   */
  #waiver(s: Session, def: ActionDef, c: boolean, v: ActVerdict): Waiver | undefined {
    if (v.outcome === 'run' && v.by === 'rule') return { by: 'rule' };
    if (v.outcome === 'run' && v.by === 'level') return { by: 'level', level: s.level };
    return this.#remembered(s, def, c, v) ? { by: 'remembered' } : undefined;
  }

  #remembered(s: Session, def: ActionDef, c: boolean, v: ActVerdict): boolean {
    return v.outcome === 'prompt' && v.remember === true && this.#policy.consent.remember === 'session' && !c && s.approved.has(def.name);
  }

  /** Does a request with these findings ask whatever would waive its prompt: `consent.untrusted` is `ask`, and the policy or the hub says `confirm`. */
  #asksDespite(def: ActionDef, c: boolean, found: readonly Borrowed[] | undefined): boolean {
    return this.#policy.consent.untrusted === 'ask' && found !== undefined && found.length > 0 && (c || decideAction(this.#policy, def) === 'confirm');
  }

  /** The action a request names, and its arguments, checked against the action's schema. */
  #actParams(p: Record<string, unknown>): { a: string; entry: ActionEntry; args: unknown } {
    const a = reqStr(p, 'a', 64);
    const entry = this.#actions.get(a);
    if (!entry && this.#seen.has(a)) this.#removed();
    if (!entry) bad('unknown action');
    const args = get(p, 'args');
    // No `args` means no arguments. The handler is then given {}, so {} is what the schema
    // is asked about: an action that requires nothing runs, a required property fails by name.
    const err = validate(entry.def.params, args === undefined ? {} : args);
    if (err) bad(err);
    return { a, entry, args };
  }

  /** Throws for an action that neither a prompt nor a rule lets run: the policy denies it, or the person blocked it. */
  #refuse(v: ActVerdict): void {
    if (v.outcome === 'denied') throw new ReinsError('E_DENIED', 'action denied by policy');
    // The person's own rule: no prompt, and nothing counted toward the cool-off.
    if (v.outcome === 'blocked') throw new ReinsError('E_CONSENT', 'the user blocked this action');
  }

  /**
   * Ask the app what this call would change. It is given a copy of the arguments: what the
   * person approves is what the handler gets. A `ReinsError` it throws is the answer to the
   * request; anything else that goes wrong, an answer that is no preview among it, is
   * `E_INTERNAL`. Either way the request ends there: nothing is shown and nothing runs.
   */
  async #previewOf(s: Session, entry: ActionEntry, args: unknown): Promise<Preview> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    // The app's code, run on an agent's request: the chat composer takes no input meanwhile.
    this.#holdChat(1);
    try {
      const said = await Promise.race([
        Promise.resolve().then(() => entry.preview!(args === undefined ? {} : jsonClone(args), this.#ctx(s))),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`no answer within ${PREVIEW_TIMEOUT_MS / 1000} s`)), PREVIEW_TIMEOUT_MS);
        }),
      ]);
      const preview = checkPreview(said, true);
      if (!preview) throw new Error('not a preview: expected {summary?, changes?: [{label, from?, to?}]} within its limits');
      return preview;
    } catch (e) {
      throw fromHandler(e, 'preview');
    } finally {
      if (timer) clearTimeout(timer);
      this.#holdChat(-1);
    }
  }

  /**
   * `act.preview`: what a call of the action would change, for the agent. Every check of `act`
   * that can refuse without asking the person applies. It asks nobody, runs nothing, and
   * counts for nothing: no cap, no cool-off, no approval. It takes its turn among the commands,
   * so that it answers for the page as those before it left it.
   */
  async #actPreview(s: Session, p: Record<string, unknown>, f: ReqFrame): Promise<{ preview: Preview; rev: number }> {
    if (typeof p.a === 'string' && this.#coming.has(p.a)) await this.#arrived(s, p.a);
    const { a, entry, args } = this.#actParams(p);
    // Also where the app keeps the preview for the person: the manifest says neither.
    if (entry.def.preview !== true) bad('this action has no preview');
    const c = this.#marked(s, entry.def, f);
    this.#refuse(this.#verdict(s, entry.def, c));
    return this.#queue.push(async () => {
      this.#ready(s, 'act');
      this.#still(a, entry);
      this.#refuse(this.#verdict(s, entry.def, c));
      const preview = await this.#previewOf(s, entry, args);
      // The person may have ended or paused the grant while the app worked it out.
      this.#live(s, 'act');
      this.#still(a, entry);
      return { preview, rev: this.#refresh() };
    }, { eager: true });
  }

  async #act(s: Session, p: Record<string, unknown>, f: ReqFrame, note: CommandNote): Promise<{ result?: unknown; rev: number; undo?: UndoOffer }> {
    if (typeof p.a === 'string' && this.#coming.has(p.a)) await this.#arrived(s, p.a);
    const { a, entry, args } = this.#actParams(p);
    // The policy, the hub's `c:1`, and what the person set for this agent: one decision.
    const c = this.#marked(s, entry.def, f);
    const remembers = this.#policy.consent.remember === 'session';
    const v = this.#verdict(s, entry.def, c);
    this.#refuse(v);
    // `approved` is the person's answer to a prompt for this very request. A level or a rule
    // that lets the action run is no such answer.
    let approved = false;
    let record = false;
    // What the app said this call would change on the card the person approved, as canonical
    // JSON: the approval holds for that alone.
    let shown: string | undefined;
    // What the approval changes for later calls, held back until this one runs.
    let settle: (() => void) | undefined;
    const waiver = this.#waiver(s, entry.def, c, v);
    let by: CommandNote['by'] = waiver?.by;
    // What makes this request the same request as one that waits: the action and its arguments.
    const key = this.#actKey(a, args);
    // Arguments that also stand in content others wrote (SPEC 12): a card lists them, and a
    // call that has some is covered by nothing the person allowed beforehand. A request that
    // waits keeps its own: an agent does not get rid of them by reading other things meanwhile.
    let found: Borrowed[] = [];
    if (this.#policy.consent.untrusted !== 'off' && (v.outcome === 'prompt' || waiver)) {
      found = borrowed(args === undefined ? {} : args, s.untrusted);
      if (!found.length) found = this.#waitingFor(s.ag, 'action', key)?.borrowed ?? [];
    }
    const despite = waiver && this.#asksDespite(entry.def, c, found) ? waiver : undefined;
    // The rate cap (SPEC 12): a run whose prompt was waived, by the person's rule, by the level
    // or by an approval the surface remembers, is counted. When the action has run as often
    // as the policy lets it go unasked, this call asks, and the card says why.
    let burst: NonNullable<ConsentView['burst']> | undefined;
    const cap = this.#hub01 ? false : this.#policy.human.burst;
    if (waiver && cap !== false) {
      const step = burstStep(s.runs.get(a) ?? [], Date.now(), cap);
      if (step.ask) burst = { n: step.n, perMs: cap.perMs, ...waiver };
      // A call that asks for another reason is no run that went unasked.
      else if (!despite) s.runs.set(a, step.runs);
    }
    if ((v.outcome === 'prompt' && !waiver) || burst || despite) {
      const ticket = this.#approved(p, s.ag, 'action', key);
      // The same request waits already: no second card, and the same ticket again.
      const same = ticket ? undefined : this.#waitingFor(s.ag, 'action', key);
      if (same) throw this.#waitingError(same);
      if (ticket) {
        // The person approved this very request in the waiting list: it runs without a
        // prompt, once. The approval is used up, and is not remembered.
        shown = ticket.preview;
        this.#removeWaiting(ticket);
      } else {
        const req: ConsentRequest = { kind: 'action', agent: { ...s.agent }, action: jsonClone(entry.def), args: jsonClone(args), ...(found.length > 0 && { borrowed: found }) };
        const time: Pick<AskOptions, 'timeoutMs'> = {};
        if (entry.preview) {
          // Not for a request that no card would come up for: the app is not put to work for it.
          this.#mayAsk('action', s.ag);
          const since = Date.now();
          req.preview = await this.#previewOf(s, entry, args);
          shown = canonicalJson(req.preview);
          // Everything may have changed while the app worked it out: the same checks again.
          this.#ready(s, 'act');
          this.#still(a, entry);
          this.#refuse(this.#verdict(s, entry.def, c));
          // The request's time runs from when it arrived.
          time.timeoutMs = this.#consentMs - (Date.now() - since);
        }
        const later = key !== undefined && s.v02 && this.#mayWait(s.ag);
        // Where the approval will be remembered, the card says so before the person gives it.
        const r = await this.#consent(req, s.ag, { ...(burst || despite ? { later, ...(burst && { burst }), ...(despite && { despite }) } : { always: this.#mayOfferAlways(s, entry.def, c), remembers: remembers && v.remember === true && !c, later }), ...time });
        if (this.#sessions.get(s.ag) !== s) throw new ReinsError('E_NOT_ATTACHED', 'not attached');
        // The page took the action away, and its card with it.
        this.#still(a, entry);
        if (r.answer === 'no') {
          this.#afterDeny(s, entry.def);
          throw new ReinsError('E_CONSENT', 'the user declined');
        }
        if (r.answer === 'unanswered') {
          // Nobody answered in time, or the person put it off: the request waits in the list,
          // where there is one and it has room. The agent is told so, with its ticket.
          if (later && this.#mayWait(s.ag) && !this.#waitingFor(s.ag, 'action', key)) throw this.#wait({ kind: 'action', ag: s.ag, cred: s.cred, agent: { ...s.agent }, key: key!, action: a, args: jsonClone(args), c, ...(shown !== undefined && { preview: shown }), ...(found.length > 0 && { borrowed: found }) });
          throw new ReinsError('E_CONSENT', 'the user did not answer');
        }
        if (r.answer === 'always') {
          if (shown === undefined) this.#setRule(s.ag, a, 'allow', r.ms);
          else {
            // The rule comes with the approval, and that holds only if the call still does what
            // the card said. What the person sets for the action meanwhile is the later word.
            const before = this.#rulesNow(s).get(a);
            settle = () => {
              if (this.#sessions.get(s.ag) === s && this.#actions.get(a) === entry && this.#rulesNow(s).get(a) === before) this.#setRule(s.ag, a, 'allow', r.ms);
            };
          }
        }
        // Remembered only where it can answer a later request: one the hub does not mark.
        record = !burst && !despite && remembers && v.remember === true && !c;
      }
      approved = true;
      by = 'person';
      // The person said yes to the call that the cap asked about: the count starts again.
      if (burst && shown === undefined) s.runs.delete(a);
      else if (burst) settle = () => void s.runs.delete(a);
    }
    const stillMay = (): void => {
      // The action the person just approved may run while another agent's prompt is up;
      // anything else waits until no prompt is showing.
      this.#ready(s, 'act', false, approved);
      this.#still(a, entry);
      // What the person set may have changed while this request waited its turn. A Block set
      // meanwhile holds, also against an approval they gave before it: the later word counts.
      const now = this.#verdict(s, entry.def, c);
      this.#refuse(now);
      // Without an approval of its own, it runs only if it would still run without asking.
      if (!approved && now.outcome === 'prompt' && !this.#remembered(s, entry.def, c, now)) throw new ReinsError('E_BUSY', 'the permission for this action changed while the request waited; send it again');
    };
    return this.#queue.push(async () => {
      stillMay();
      if (shown !== undefined) {
        // The person approved what the card said. The app is asked once more, and the call runs
        // only if it would still do that. From the last check to the handler nothing waits.
        const now = canonicalJson(await this.#previewOf(s, entry, args));
        stillMay();
        if (now !== shown) throw new ReinsError('E_BUSY', 'what this action would do changed while the person decided; send it again');
      }
      if (by !== undefined) note.by = by;
      // It runs now: an entry in the waiting list for this same request has been overtaken
      // (the person set a rule meanwhile, say) and goes, with nothing left to answer.
      const overtaken = this.#waitingFor(s.ag, 'action', key);
      if (overtaken && !overtaken.reviewing) this.#removeWaiting(overtaken);
      this.#keepChatFocus();
      let r: unknown;
      // What the app's handler puts into the focused field while it runs was chosen by the
      // agent (an editor's "insert text" action, say). The chat composer takes none of it:
      // it is read-only until the handler has ended.
      this.#holdChat(1);
      // How to take back what this call does, if the handler says (`ctx.undo`).
      const undo: { fn?: () => unknown; closed?: true } = {};
      const undoOn = this.#undoOn;
      const overlay = this.#overlay;
      const ctx = this.#ctx(s, (fn) => {
        if (entry.def.undo !== true) noUndo(`the action ${a} is not declared undo: true`);
        if (undo.closed) noUndo(`the handler of ${a} has ended`);
        if (typeof fn !== 'function') noUndo('expected a function');
        if (undo.fn) noUndo(`called twice in one call of ${a}`);
        undo.fn = fn;
      });
      try {
        const pending = entry.run(args === undefined ? {} : args, ctx);
        // Remember an approval only once the handler has actually been invoked.
        if (record) this.#remember(s, a, entry);
        settle?.();
        settle = undefined;
        r = await pending;
      } catch (e) {
        if (record) this.#remember(s, a, entry);
        settle?.();
        throw fromHandler(e, 'action');
      } finally {
        undo.closed = true;
        this.#holdChat(-1);
      }
      // It ran: from here the person can undo it, also when its result turns out not to fit.
      const u = undo.fn && undoOn && overlay !== null && this.#overlay === overlay ? this.#offerUndo(s, a, undo.fn) : undefined;
      if (u) note.undo = u.mark;
      const result = resultJson(r);
      if (entry.def.untrusted === true) this.#keepUntrusted(s, () => stringsIn(result).map((text) => ({ text, from: `the result of ${a}` })));
      const rev = this.#refresh();
      return { ...(result !== undefined && { result }), rev, ...(u && { undo: { id: u.id, ms: Math.max(0, Math.round(u.mark.until - Date.now())) } }) };
    }, { eager: true });
  }

  /** Keep an approval for this grant, and show it in the panel: the action runs without asking from here on. */
  #remember(s: Session, action: string, entry: ActionEntry): void {
    // The handler may have taken its own action away: no approval outlives that.
    if (s.approved.has(action) || this.#actions.get(action) !== entry) return;
    s.approved.add(action);
    this.#refreshIndicator();
  }

  /**
   * May the prompt for this action offer "Always allow": only with the built-in prompt and
   * a panel where the person can see and undo the rule, and only where the rule would be
   * taken (`#setRule`).
   */
  #mayOfferAlways(s: Session, def: ActionDef, c: boolean): boolean {
    if (!this.#policy.human.panel || this.#o.indicator === false || this.#o.consent) return false;
    const base = stricter(this.#base(s, def), c ? 'confirm' : 'allow');
    return base !== 'confirm' || allowRulePermitted(def.risk, s.offered);
  }

  async #showView(s: Session, p: Record<string, unknown>): Promise<{ result?: unknown }> {
    const name = reqStr(p, 'view', 64);
    const entry = this.#views.get(name);
    if (!entry) bad('unknown view');
    const given = get(p, 'data');
    // No `data` for a view that takes an object is {}, as for `act`. A view without a
    // schema, or one whose data is not an object, keeps the missing value.
    const data = given === undefined && entry.def.params?.type === 'object' ? {} : given;
    const err = validate(entry.def.params, data);
    if (err) bad(err);
    return this.#queue.push(async () => {
      this.#ready(s, 'show');
      this.#keepChatFocus();
      let r: unknown;
      // A view's renderer is the app's code running on an agent's request, like an action's
      // handler: what it puts into the focused field was chosen by the agent. The chat
      // composer takes none of it.
      this.#holdChat(1);
      try {
        r = await entry.run(data, this.#ctx(s));
      } catch (e) {
        throw fromHandler(e, 'view');
      } finally {
        this.#holdChat(-1);
      }
      const result = resultJson(r);
      return result === undefined ? {} : { result };
    });
  }

  // ───────── ui and cursor ─────────

  /** Resolve a target for an input command: live, exposed and (unless `anyState`) enabled. */
  #target(h: string, anyState = false): Element {
    const el = this.#tree.resolve(h);
    if (!anyState && isDisabled(el)) throw new ReinsError('E_NO_TARGET', 'target is disabled');
    return el;
  }

  /** Run a `ui.*` command in the queue, after the person has stopped using the page. */
  #ui(s: Session, fn: () => Promise<void>): Promise<UiResult> {
    return this.#queue.push(async () => {
      this.#live(s, 'ui');
      await this.#human.quiet();
      // Synchronous from here into fn(): nothing can interleave before its first input
      // unless fn waits (a glide), and then fn checks again itself.
      this.#ready(s, 'ui', true);
      // Synthetic input runs the app's own handlers (a button that inserts text at the
      // focus): the chat composer takes no input while it does.
      this.#holdChat(1);
      try {
        await fn();
      } finally {
        this.#holdChat(-1);
      }
      return { rev: this.#refresh() };
    });
  }

  /**
   * Bring the target into view and, when the cursor is shown, glide to it and ripple. A
   * glide takes time: afterwards wait for the person to be idle again and re-check that the
   * session is live and not paused. The caller runs `#ready(s, true)` once more,
   * synchronously, right before it synthesises input.
   */
  async #approach(h: string, s: Session): Promise<Element> {
    let el = this.#target(h);
    scrollIntoView(el);
    if (this.#cursorOn && this.#motion) {
      await this.#motion.moveTo(this.#clampPt(centerOf(el)));
      this.#live(s, 'ui');
      await this.#human.quiet();
      this.#ready(s, 'ui', true);
      el = this.#target(h);
      const c = this.#clampPt(centerOf(el));
      this.#overlay?.ripple(c.x, c.y);
    }
    return el;
  }

  #clampPt(pt: Point): Point {
    const [w, h] = this.#vp();
    return { x: clamp(pt.x, 0, Math.max(0, w)), y: clamp(pt.y, 0, Math.max(0, h)) };
  }

  #setCursor(on: boolean, s?: Session): void {
    if (!this.#overlay || !this.#motion) return;
    if (on && !this.#cursorOn) {
      if (!this.#cursorLabelSet && s) this.#overlay.cursorLabel(s.agent.name.slice(0, 40));
      if (!this.#motion.placed) {
        const [w, h] = this.#vp();
        this.#motion.jump({ x: Math.round(w / 2), y: Math.round(h / 2) });
      }
    }
    if (!on) this.#motion.finish();
    if (!on) this.#cursorAg = undefined;
    else if (s) this.#cursorAg = s.ag;
    this.#cursorOn = on;
    this.#overlay.cursorVisible(on);
  }

  async #cursorMove(s: Session, p: Record<string, unknown>): Promise<Point> {
    const to = get(p, 'to');
    const ms = optNum(p, 'ms', 0, 600_000);
    const wait = optBool(p, 'wait') ?? true;
    let raw: Point | undefined;
    let h: string | undefined;
    if (typeof to === 'string') {
      if (to.length > TARGET_MAX) bad('to: too long');
      h = to;
    } else if (isObj(to) && typeof to.x === 'number' && typeof to.y === 'number' && Number.isFinite(to.x) && Number.isFinite(to.y)) {
      if (!this.#policy.coordinates) throw new ReinsError('E_DENIED', 'raw coordinates are not allowed');
      raw = { x: to.x, y: to.y };
    } else bad('to: expected a target or a point');
    const started = await this.#queue.push(() => {
      this.#ready(s, 'cursor');
      const pt = this.#clampPt(h !== undefined ? centerOf(this.#tree.resolve(h)) : raw!);
      this.#setCursor(true, s);
      const done = this.#motion ? this.#motion.moveTo(pt, ms === undefined ? undefined : Math.min(ms, MAX_GLIDE_MS)) : Promise.resolve(pt);
      return { pt, done };
    });
    if (!wait) return { x: Math.round(started.pt.x), y: Math.round(started.pt.y) };
    return started.done;
  }

  #streamClose(p: Record<string, unknown>, f: ReqFrame): Record<string, never> {
    const ch = optNum(p, 'ch', 0, 0xffff, true);
    if (ch === undefined) bad('ch: required');
    const st = this.#streams.get(ch);
    if (st && (f.ag === undefined || st.ag === f.ag)) this.#streams.delete(ch);
    return {};
  }

  #onBinary(bytes: Uint8Array): void {
    if (bytes.length < 1 || binaryKind(bytes) !== BIN_POINTER) return;
    let frame;
    try {
      frame = decodePointer(bytes);
    } catch {
      return;
    }
    const st = this.#streams.get(frame.ch);
    if (!st) return;
    const n = frame.points.length;
    const credit = () => {
      const c = st.granter.consumed(1);
      if (c > 0 && this.#streams.get(st.ch) === st) {
        try {
          this.#peer?.flow(st.ch, c);
        } catch {
          // ignore
        }
      }
    };
    const s = this.#sessions.get(st.ag);
    if (!s || this.#paused || this.#busy || !s.scopes.includes('cursor') || !this.#motion || !this.#policy.coordinates || !this.#overlayUsable(true)) {
      for (let i = 0; i < n; i++) credit();
      return;
    }
    const gap = st.nextSeq !== undefined && frame.seq !== st.nextSeq;
    st.nextSeq = (frame.seq + n) >>> 0;
    if (!this.#cursorOn || this.#cursorAg !== s.ag) this.#setCursor(true, s);
    this.#motion.push(frame.points, credit, gap);
  }
}

export function createDriver(options: DriverOptions): Driver {
  return new ReinsDriver(options);
}
