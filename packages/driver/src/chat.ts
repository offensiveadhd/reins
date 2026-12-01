/**
 * Chat: the room of one page, and the panel's Chat tab (SPEC 12, "Chat").
 *
 * The room is the person at the page and every attached agent whose grant holds the `chat`
 * scope. It keeps the transcript, in memory only, and decides who may read each message at
 * the moment the message is posted: that set never grows afterwards, so an agent reads
 * nothing from before it attached, nothing said while the person had its `chat` scope
 * switched off, and nothing addressed to someone else. Every agent hears the person. Whether
 * agents hear each other is the policy's (`chatRelay`), and under `person` it is the
 * person's own switch in the tab: off until they turn it on for agents the tab names.
 *
 * The tab is the place a message of the person comes from. It takes the text from its own
 * textarea, which lives in the overlay's closed shadow root, and only as trusted input events
 * left it there; Send and Enter act on trusted events only. Nothing in the protocol, and
 * nothing in the driver's API, posts as the person. That keeps an agent out. It does not keep
 * the page out: the app, and every script the app loads, can read and alter this tab as it
 * can any field of its own page (docs/SECURITY.md).
 *
 * What an agent wrote is data here as everywhere in the overlay: inserted with `textContent`
 * through the overlay's escaping, set apart from the tab's own words (an agent is named as
 * `AI agent “name” (id)`, and what it says about itself is quoted), never made into a link,
 * and not shown at all while a consent prompt is up. A chat message grants nothing: no line
 * in this file touches a level, a rule, a scope or a consent prompt.
 */
import { CHAT_MAX_TEXT, CHAT_READ_BYTES, CHAT_READ_DEFAULT, CHAT_READ_MAX, CHAT_STATUS_TTL_MS, CHAT_TO_PERSON, CHAT_TRANSCRIPT_MAX, ReinsError, chatAudience, chatRelayMode, chatText, chatWellFormed, utf8Length } from '@reins/core';
import type { ChatFrom, ChatMessage, ChatReadResult, ChatRelay, ChatState } from '@reins/core';
import type { PanelKit, PanelTab } from './panel.js';
import { PANEL_ID } from './panel.js';
import { isTrusted, tick } from './primordials.js';
import { agentLabel } from './text.js';

// ───────────────────────────── the room ─────────────────────────────

/** One agent in the room, as the tab shows it. */
export interface ChatMemberView {
  ag: string;
  name: string;
  /** What the agent last said it is doing; `idle` again when it was not renewed in time. */
  state: ChatState;
  note: string;
}

/** One line of the transcript, as the tab shows it. */
export interface ChatLine {
  /** The room's own number for the line, counting up from 1. No agent is ever sent it. */
  id: number;
  from: ChatFrom;
  text: string;
  ts: number;
  /** The agent a message was addressed to, by id, or `person` on an agent's message for the person alone. */
  to?: string;
  /** The display name of the agent a message was addressed to, taken when it was posted. */
  toName?: string;
  /** The agents the hub said it did not deliver this message of the person to. */
  undelivered?: { ag: string; name: string }[];
}

interface Member {
  ag: string;
  name: string;
  state: ChatState;
  note: string;
  /** When the status was set, for its lapse. */
  at: number;
}

interface Entry {
  line: ChatLine;
  /** Who may read this message, fixed when it was posted: the members' keys, each with the id the message has for that agent. */
  ids: Map<object, number>;
}

/** A posted message, and what to send to whom (never to its own sender). */
export interface Posted {
  line: ChatLine;
  /** One event for each agent that hears it, carrying the id the message has for that agent. */
  deliver: { ag: string; msg: ChatMessage }[];
  /** On an agent's message: the id it has for the agent that said it. */
  id?: number;
}

/** Agent sessions whose message count the room remembers after they left. */
const COUNTS_MAX = 256;

export class ChatRoom {
  #mode: ChatRelay;
  #now: () => number;
  #seq = 0;
  #log: Entry[] = [];
  /** By key: an object that stands for one grant, so that a new grant of the same agent reads nothing of the old one. */
  #members = new Map<object, Member>();
  /** Under `person`: the grants the person let hear each other. Never one alone. */
  #heard = new Set<object>();
  /**
   * How many messages each agent session could read so far: the next one gets the next number.
   * Kept by session id, so that an agent's ids go on counting when its grant is replaced, and
   * say nothing about what was said to others.
   */
  #counts = new Map<string, number>();

  /**
   * `mode`: what the room relays between agents (`chatRelay`: the stricter of the page's
   * policy and the hub's). The person hears everyone, and everyone hears the person, either
   * way. `true` reads as `on` and `false` as `off`.
   */
  constructor(mode: ChatRelay | boolean, now: () => number = Date.now) {
    this.#mode = chatRelayMode(mode) ?? 'off';
    this.#now = now;
  }

  get mode(): ChatRelay {
    return this.#mode;
  }

  /**
   * The mode changed (the hub's policy arrived with an attach). What the person switched on
   * does not carry over. Returns whether it changed, and the ids of the agents the person had
   * switched on, which no longer hear each other by that switch.
   */
  setMode(mode: ChatRelay): { changed: boolean; silenced: string[] } {
    if (mode === this.#mode) return { changed: false, silenced: [] };
    this.#mode = mode;
    return { changed: true, silenced: this.silence() };
  }

  /** A grant with `chat` in force enters the room. The name is the one its grant carries. It hears no other agent until the mode, or the person, says so. */
  join(key: object, ag: string, name: string): void {
    if (!this.#members.has(key)) this.#members.set(key, { ag, name, state: 'idle', note: '', at: 0 });
  }

  /**
   * The grant ended, or the person switched its `chat` scope off. What it said stays in the
   * transcript. Returns the ids of the agents that no longer hear another because of it: the
   * one that left, when the person had switched it on, and the one it leaves alone.
   */
  leave(key: object): string[] {
    const m = this.#members.get(key);
    if (!m) return [];
    this.#members.delete(key);
    if (!this.#heard.delete(key)) return [];
    return [m.ag, ...this.#settle()];
  }

  /** One agent left alone hears nobody: the person's switch is off again. */
  #settle(): string[] {
    if (this.#heard.size >= 2) return [];
    return this.silence();
  }

  has(key: object): boolean {
    return this.#members.has(key);
  }

  /** The agents in the room, in the order they came. */
  members(): ChatMemberView[] {
    const now = this.#now();
    return [...this.#members.values()].map((m) => {
      const live = m.state !== 'idle' && now - m.at < CHAT_STATUS_TTL_MS;
      return { ag: m.ag, name: m.name, state: live ? m.state : 'idle', note: live ? m.note : '' };
    });
  }

  /** The ids of the agents that hear each other now, in room order: all under `on`, none under `off`, and under `person` the ones the person switched on. */
  hearing(): string[] {
    if (this.#mode === 'off') return [];
    const out: string[] = [];
    for (const [key, m] of this.#members) if (this.#mode === 'on' || this.#heard.has(key)) out.push(m.ag);
    return out;
  }

  /**
   * The person lets these agents hear each other, together with the ones already switched on.
   * Taken only under `person`, only when every id is an agent in the room now, and only when
   * at least two then hear each other. Returns the ids newly switched on: empty when nothing
   * was taken.
   */
  include(ags: readonly string[]): string[] {
    if (this.#mode !== 'person' || !Array.isArray(ags)) return [];
    const add: [object, Member][] = [];
    for (const ag of new Set(ags)) {
      const e = typeof ag === 'string' ? this.#memberByAg(ag) : undefined;
      if (!e) return [];
      if (!this.#heard.has(e[0])) add.push(e);
    }
    if (!add.length || this.#heard.size + add.length < 2) return [];
    for (const [key] of add) this.#heard.add(key);
    return add.map(([, m]) => m.ag);
  }

  /** The person switched it off: no agent hears another from now on. Returns the ids that were switched on. */
  silence(): string[] {
    const out: string[] = [];
    for (const key of this.#heard) {
      const m = this.#members.get(key);
      if (m) out.push(m.ag);
    }
    this.#heard.clear();
    return out;
  }

  /** When the next status lapses, in milliseconds from now, or undefined when none is set. */
  nextLapse(): number | undefined {
    const now = this.#now();
    let due: number | undefined;
    for (const m of this.#members.values()) {
      if (m.state === 'idle') continue;
      const left = m.at + CHAT_STATUS_TTL_MS - now;
      if (left > 0 && (due === undefined || left < due)) due = left;
    }
    return due;
  }

  /** The whole transcript, oldest first: what the person sees. */
  lines(): ChatLine[] {
    return this.#log.map((e) => e.line);
  }

  #memberByAg(ag: string): [object, Member] | undefined {
    for (const e of this.#members) if (e[1].ag === ag) return e;
    return undefined;
  }

  #ids(): string[] {
    return [...this.#members.values()].map((m) => m.ag);
  }

  /** The next id a message has for one agent session. */
  #nextId(ag: string): number {
    const n = (this.#counts.get(ag) ?? 0) + 1;
    this.#counts.set(ag, n);
    if (this.#counts.size > COUNTS_MAX) {
      for (const k of this.#counts.keys()) {
        if (this.#memberByAg(k)) continue;
        this.#counts.delete(k);
        break;
      }
    }
    return n;
  }

  /** The message as one agent gets it: under the id it has for that agent, without what only the tab shows. */
  #message(line: ChatLine, id: number): ChatMessage {
    const msg: ChatMessage = { id, from: line.from, text: line.text, ts: line.ts };
    if (line.to !== undefined) msg.to = line.to;
    return msg;
  }

  /**
   * Keep a message and say whom to send it to. `hear` are the ids `chatAudience` named; the
   * keys behind them, and the speaker's, are who may read the message from now on.
   */
  #post(from: ChatFrom, text: string, hear: string[], to: string | undefined, sender?: object): Posted {
    const line: ChatLine = { id: ++this.#seq, from, text, ts: this.#now() };
    if (to !== undefined) {
      line.to = to;
      if (to !== CHAT_TO_PERSON) line.toName = this.#memberByAg(to)![1].name;
    }
    const ids = new Map<object, number>();
    const give = (key: object): ChatMessage => {
      const id = this.#nextId(this.#members.get(key)!.ag);
      ids.set(key, id);
      return this.#message(line, id);
    };
    const own = sender ? give(sender).id : undefined;
    const deliver = hear.map((ag) => ({ ag, msg: give(this.#memberByAg(ag)![0]) }));
    this.#log.push({ line, ids });
    if (this.#log.length > CHAT_TRANSCRIPT_MAX) this.#log.splice(0, this.#log.length - CHAT_TRANSCRIPT_MAX);
    return own === undefined ? { line, deliver } : { line, deliver, id: own };
  }

  /**
   * The person said something: to one agent of the room (`to`, its id) or to all of them.
   * Undefined, and nothing is kept, when nobody is there to hear it: also when the agent
   * `to` names is not in the room. A message for one agent is never widened to the others.
   */
  personSay(text: string, to?: string): Posted | undefined {
    const a = chatAudience({ relay: this.hearing(), from: 'person', members: this.#ids(), ...(to !== undefined && { to }) });
    if (a.outcome !== 'post') return undefined;
    return this.#post({ kind: 'person' }, text, a.hear, to);
  }

  /**
   * An agent said something. The person sees it in any case. Another agent hears it only when
   * both are among the agents that hear each other, and with `to` only the one it names; with
   * `to: "person"` no agent does. Throws `E_DENIED` for any other `to` from an agent that no
   * agent hears (the answer then says nothing about who else is attached), and `E_BAD_ARGS`
   * for a `to` that names no agent that hears it.
   */
  agentSay(key: object, text: string, to?: string): Posted {
    const me = this.#members.get(key);
    if (!me) throw new ReinsError('E_SCOPE', 'grant lacks scope chat');
    const a = chatAudience({ relay: this.hearing(), from: { agent: me.ag }, members: this.#ids(), ...(to !== undefined && { to }) });
    if (a.outcome === 'refuse') {
      throw new ReinsError(a.code, a.code === 'E_DENIED' ? 'no other agent hears you on this page' : 'to: no agent with that id hears you here');
    }
    return this.#post({ kind: 'agent', id: me.ag, name: me.name }, text, a.outcome === 'post' ? a.hear : [], to, key);
  }

  /**
   * What one agent may read, oldest first, each message under the id it has for that agent:
   * without `since` the latest `max` messages, with it the first `max` after that id. An
   * answer also holds at most CHAT_READ_BYTES of JSON, so that it always fits a frame. Where
   * that cuts, the latest are cut at the front (what is left is the newest), and with `since`
   * at the end (`next` then lets the agent go on from there).
   */
  read(key: object, since?: number, max: number = CHAT_READ_DEFAULT): ChatReadResult {
    const limit = Math.max(1, Math.min(CHAT_READ_MAX, Math.floor(max)));
    const mine: ChatMessage[] = [];
    for (const e of this.#log) {
      const id = e.ids.get(key);
      if (id !== undefined && (since === undefined || id > since)) mine.push(this.#message(e.line, id));
    }
    const size = (m: ChatMessage): number => utf8Length(JSON.stringify(m));
    let messages: ChatMessage[];
    let bytes = 0;
    if (since === undefined) {
      const picked = mine.slice(-limit);
      let from = picked.length;
      while (from > 0) {
        const n = size(picked[from - 1]!);
        if (from < picked.length && bytes + n > CHAT_READ_BYTES) break;
        bytes += n;
        from--;
      }
      messages = picked.slice(from);
    } else {
      messages = [];
      for (const m of mine.slice(0, limit)) {
        const n = size(m);
        if (messages.length > 0 && bytes + n > CHAT_READ_BYTES) break;
        bytes += n;
        messages.push(m);
      }
    }
    const last = messages[messages.length - 1];
    return { messages, next: last ? last.id : (since ?? 0) };
  }

  /** What an agent says it is doing. Shown to the person; told to nobody else. */
  status(key: object, state: ChatState, note: string): void {
    const me = this.#members.get(key);
    if (!me) throw new ReinsError('E_SCOPE', 'grant lacks scope chat');
    me.state = state;
    me.note = state === 'idle' ? '' : note;
    me.at = this.#now();
  }

  /** A consent prompt came up: what the agents said they were doing is dropped, and is not shown again when the prompt has gone. */
  quiet(): void {
    for (const m of this.#members.values()) {
      m.state = 'idle';
      m.note = '';
    }
  }

  /**
   * The hub did not deliver a message of the person to one agent: `id` is the id the message
   * has for that agent. Returns whether a line was marked. Only a message of the person is.
   */
  undelivered(key: object, id: number): boolean {
    const m = this.#members.get(key);
    if (!m) return false;
    for (const e of this.#log) {
      if (e.ids.get(key) !== id || e.line.from.kind !== 'person') continue;
      const list = (e.line.undelivered ??= []);
      if (list.some((x) => x.ag === m.ag)) return false;
      list.push({ ag: m.ag, name: m.name });
      return true;
    }
    return false;
  }
}

// ───────────────────────────── the Chat tab ─────────────────────────────

/** What the tab shows. Data only: the tab changes nothing except through its hooks. */
export interface ChatModel {
  lines: readonly ChatLine[];
  members: readonly ChatMemberView[];
  /** A consent prompt is showing or queued: the tab shows nothing an agent wrote, and takes no message, until the person has answered it. */
  busy: boolean;
  /** The driver could not verify the hub: whoever is behind it is behind this chat. */
  unverified?: boolean;
  /** What the room relays between agents: the stricter of the page's policy and the hub's. */
  relay: ChatRelay;
  /** The agents that hear each other now, by id. */
  hearing: readonly string[];
  /** An app action that an agent asked for is running: the composer takes no input until it has ended. */
  held?: boolean;
  /**
   * The hub changed what this room relays between agents, and what the person had switched
   * on went with it: the tab says so, until they use the switch again.
   */
  relayReset?: boolean;
}

/** What the person does in the tab. The driver checks each call again. */
export interface ChatHooks {
  /** The person sent a message, to one agent (its id) or to all. Returns whether it was taken. */
  say(text: string, to: string | undefined): boolean;
  /** The person is typing in the composer: input-synthesising commands yield, as they do to typing on the page. */
  typing(): void;
  /**
   * The person lets these agents hear each other, together with the ones already switched on
   * (`on`), or switched "Agents can hear each other" off for all of them (`on` false; `ags`
   * is not read).
   */
  relay(ags: readonly string[], on: boolean): void;
}

/** The counter shows from here on. */
const COUNT_FROM = CHAT_MAX_TEXT - 400;
/** The transcript follows new messages while the person is this close to its end, in pixels. */
const STICK_PX = 40;

/**
 * What typing and editing in the tab fire, besides `keydown` (which the panel stops). They
 * stop at the tab, so that a page's ordinary hotkey and analytics listeners, which listen as
 * the events bubble, do not see them. A listener the page registered for the capture phase
 * on the window or the document runs before anything here can stop it: the page can read
 * this tab, as it can any field of its own.
 */
const QUIET_EVENTS = ['keyup', 'keypress', 'input', 'beforeinput', 'paste', 'copy', 'cut', 'compositionstart', 'compositionupdate', 'compositionend'] as const;

function clock(t: number): string {
  const d = new Date(t);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${two(d.getHours())}:${two(d.getMinutes())}`;
}

function escapeMark(c: string): string {
  return `\\u{${c.codePointAt(0)!.toString(16).toUpperCase()}}`;
}

/**
 * What an agent says about itself, inside a sentence of the tab: through the overlay's
 * escaping, and in quotation marks it cannot close. It reads as the agent's words, never as
 * the tab's.
 */
function quoted(kit: PanelKit, s: string, max: number): string {
  return `“${kit.show(s, max).replace(/[\u201C\u201D]/g, escapeMark)}”`;
}

/** The `data-k` of the control that holds focus inside `box`, or null. */
function heldKey(box: HTMLElement): string | null {
  const root = box.getRootNode() as ShadowRoot | Document;
  const active = root.activeElement as HTMLElement | null;
  return active && box.contains(active) ? active.getAttribute('data-k') : null;
}

function focusKey(box: HTMLElement, key: string | null): void {
  if (key === null) return;
  const again = Array.from(box.querySelectorAll<HTMLElement>('[data-k]')).find((e) => e.getAttribute('data-k') === key);
  try {
    again?.focus({ preventScroll: true });
  } catch {
    // ignore
  }
}

interface Drawn {
  id: number;
  el: HTMLElement;
  /** How many "not delivered" names the element shows. */
  marked: number;
}

export class ChatTab implements PanelTab {
  readonly id = 'chat';
  readonly label = 'Chat';
  #kit: PanelKit;
  #hooks: ChatHooks;
  #onUnread: (n: number) => void;
  #model: ChatModel = { lines: [], members: [], busy: false, relay: 'off', hearing: [] };
  /** Where the tab is drawn, while it is the one showing. */
  #body: HTMLElement | null = null;
  #log: HTMLElement | null = null;
  #empty: HTMLElement | null = null;
  #stat: HTMLElement | null = null;
  #warn: HTMLElement | null = null;
  #hear: HTMLElement | null = null;
  #gone: HTMLElement | null = null;
  #toRow: HTMLElement | null = null;
  #ta: HTMLTextAreaElement | null = null;
  #count: HTMLElement | null = null;
  #sendBtn: HTMLButtonElement | null = null;
  /** The messages drawn in the log, oldest first. */
  #drawn: Drawn[] = [];
  /** What the member row, the status line and the "who hears what" box were last drawn from. */
  #membersKey = '';
  #statKey = '';
  #hearKey = '';
  /**
   * The text the person has typed and not sent, as trusted input events left it. It survives
   * a change of tab. A textarea value that differs from it was not typed, and is never sent.
   */
  #draft = '';
  /** The agent the person addresses, by id. Undefined: everyone. */
  #to: string | undefined;
  /** The agent the person addressed has left: how the tab names it. Nothing is sent until they choose again. */
  #toGone: string | null = null;
  /** The highest message id the person has had in front of them. */
  #seen = 0;
  /** A confirm step is open: the agents it would let hear the others. */
  #pending: string[] | null = null;
  #armedAt = 0;
  #armTimer: ReturnType<typeof setTimeout> | undefined;
  #confirmBtn: HTMLButtonElement | null = null;
  /** Until then Send, Enter and the controls that let agents hear more ignore activation: the room just changed under the person. */
  #settleAt = 0;
  /** A hook is running: the change that comes back is the person's own. */
  #acting = false;

  /** `onUnread`: called with the unread count whenever it may have changed. */
  constructor(kit: PanelKit, hooks: ChatHooks, onUnread: (n: number) => void = () => {}) {
    this.#kit = kit;
    this.#hooks = hooks;
    this.#onUnread = onUnread;
  }

  /** Messages of agents that came while the tab was not showing. */
  get unread(): number {
    let n = 0;
    for (const l of this.#model.lines) if (l.id > this.#seen && l.from.kind === 'agent') n++;
    return n;
  }

  /** Whether the person's focus is in the composer. */
  get focused(): boolean {
    const ta = this.#ta;
    return ta !== null && ta.isConnected && (ta.getRootNode() as ShadowRoot | Document).activeElement === ta;
  }

  /**
   * The person asked to write to one agent (a control of the overlay that leads here, after
   * they refused a request of its): the message they type next is addressed to it. Only for an
   * agent that is in the room; the choice shows as it always does and can be changed.
   */
  address(ag: string): void {
    if (!this.#model.members.some((m) => m.ag === ag)) return;
    this.#to = ag;
    this.#toGone = null;
    if (this.#body) {
      this.#syncTo();
      this.#showComposer();
      this.refocus();
    }
  }

  /** Give the composer its focus back, when a command took it while the person was typing. */
  refocus(): void {
    const ta = this.#ta;
    if (!ta || !ta.isConnected || this.#model.members.length === 0 || this.focused) return;
    try {
      ta.focus({ preventScroll: true });
    } catch {
      // ignore
    }
  }

  /**
   * A new state from the driver. Draws only what changed, and only inside this tab: a message
   * that arrives moves no focus and redraws nothing the person may be about to press.
   */
  update(model: ChatModel): void {
    const prev = this.#model;
    this.#model = model;
    const room = (m: ChatModel): string => JSON.stringify([m.members.map((x) => [x.ag, x.name]), m.relay, m.hearing]);
    if (this.#to !== undefined && this.#toGone === null && !model.members.some((m) => m.ag === this.#to)) {
      // The agent the person was writing to left. The choice is not widened to everyone: it
      // stays, and nothing is sent until the person has chosen again.
      const was = prev.members.find((m) => m.ag === this.#to);
      this.#toGone = agentLabel(was?.name ?? '', this.#to, { lead: true });
    }
    if (room(prev) !== room(model)) {
      // Who is in the room, or who hears whom, changed. A confirm step that named the room as
      // it was is dropped, and a press aimed at what was there does not land on what is.
      this.#dropPending();
      if (this.#body && !this.#acting) this.#settleAt = tick() + this.#kit.armMs;
    }
    if (this.#body) {
      // A prompt came up or went: another view altogether.
      if (prev.busy !== model.busy) this.render(this.#body);
      else if (!model.busy) {
        this.#sync();
        this.#markSeen();
      }
    }
    this.#onUnread(this.unread);
  }

  #forget(): void {
    this.#log = this.#empty = this.#stat = this.#warn = this.#hear = this.#gone = this.#toRow = this.#count = this.#again = null;
    this.#ta = null;
    this.#sendBtn = null;
    this.#confirmBtn = null;
    this.#drawn = [];
    this.#membersKey = this.#statKey = this.#hearKey = '';
  }

  hidden(): void {
    this.#forget();
    this.#dropPending();
    this.#body = null;
    this.#settleAt = 0;
  }

  #markSeen(): void {
    const last = this.#model.lines[this.#model.lines.length - 1];
    if (last && last.id > this.#seen) this.#seen = last.id;
  }

  #settled(): boolean {
    return tick() >= this.#settleAt;
  }

  /** Until then a pointer press on Send is held: what is under the pointer moved without the room changing. */
  #layoutAt = 0;

  /** Says, under the field, that a Send or an Enter was not taken because the room had just changed. */
  #again: HTMLElement | null = null;
  #showAgain(byKey: boolean | null): void {
    const a = this.#again;
    if (!a) return;
    a.hidden = byKey === null;
    a.textContent = byKey === null ? '' : `Just changed: ${byKey ? 'press Enter' : 'press Send'} again to send.`;
  }

  /**
   * What is under the pointer changed without the person choosing it (a consent card went away
   * from over the panel, or the overlay was put back on top): for `armMs` Send, the "Send to"
   * choices and the controls that let agents hear more take no press.
   */
  settle(kind?: 'layout'): void {
    if (!this.#body) return;
    // A notice of the overlay's own coming or going above the tab moves what is under the
    // pointer; it is not the room changing. A press is held for it, Enter in the field is not.
    if (kind === 'layout') this.#layoutAt = tick() + this.#kit.armMs;
    else this.#settleAt = tick() + this.#kit.armMs;
  }

  /** Run one of the driver's hooks for a press of the person. */
  #apply(fn: () => void): void {
    this.#acting = true;
    try {
      fn();
    } finally {
      this.#acting = false;
    }
    this.#sync();
  }

  // ── the confirm step of "Agents can hear each other" ──

  #dropPending(): void {
    this.#pending = null;
    this.#confirmBtn = null;
    if (this.#armTimer) this.#kit.cancel(this.#armTimer);
    this.#armTimer = undefined;
    this.#armedAt = 0;
  }

  /** Start the arming delay of the confirm step again: the overlay moved, or the panel opened. */
  rearm(): void {
    if (!this.#pending) return;
    if (this.#armTimer) this.#kit.cancel(this.#armTimer);
    this.#armedAt = tick() + this.#kit.armMs;
    this.#armTimer = this.#kit.later(() => {
      this.#armTimer = undefined;
      // The delay has run: do not ask the clock again (a timer can fire a moment early).
      this.#armedAt = 0;
      this.#showArmed();
    }, this.#kit.armMs);
    this.#showArmed();
  }

  #showArmed(): void {
    const b = this.#confirmBtn;
    if (!b) return;
    const wait = tick() < this.#armedAt;
    b.classList.toggle('wait', wait);
    if (wait) b.setAttribute('aria-disabled', 'true');
    else b.removeAttribute('aria-disabled');
  }

  /** Would the confirm step still do what it says: under `person`, every agent it names in the room and not yet switched on, and at least two hearing each other afterwards. */
  #stillPending(p: readonly string[]): boolean {
    const m = this.#model;
    if (m.relay !== 'person' || p.length === 0) return false;
    if (!p.every((ag) => m.members.some((x) => x.ag === ag) && !m.hearing.includes(ag))) return false;
    return m.hearing.length + p.length >= 2;
  }

  /**
   * Open the confirm step for letting `ags` hear the others. Letting agents hear more is never
   * one press, and like every change that lets an agent do or hear more it is not taken while
   * the overlay cannot be relied on (`kit.sound`): the person may not be seeing this tab as it is.
   */
  #ask(ags: string[]): void {
    if (!this.#settled() || !this.#stillPending(ags) || !this.#kit.sound()) return;
    this.#pending = ags;
    this.#syncHear();
  }

  #toggleRelay(): void {
    if (this.#model.hearing.length >= 2) {
      // Switching off applies at once.
      this.#dropPending();
      this.#apply(() => this.#hooks.relay([], false));
      return;
    }
    if (this.#pending) return;
    this.#ask(this.#model.members.map((x) => x.ag));
  }

  #confirmBox(add: readonly string[]): HTMLElement {
    const kit = this.#kit;
    const m = this.#model;
    const already = m.members.filter((x) => m.hearing.includes(x.ag));
    const adding = m.members.filter((x) => add.includes(x.ag));
    const box = kit.el('div', 'confirm');
    const one = already.length > 0 && adding.length === 1;
    const title = one ? `Let ${agentLabel(adding[0]!.name, adding[0]!.ag, { lead: true })} hear the others?` : 'Let these agents hear each other?';
    box.setAttribute('role', 'group');
    box.setAttribute('aria-label', title);
    box.append(kit.el('p', 'chd', title));
    if (m.unverified) box.append(kit.el('p', 'warn', 'Unverified hub: this page cannot confirm who these agents are.'));
    box.append(kit.el('p', undefined, 'Each of these will then receive what the others write in this chat, and can write to them:'));
    const ul = kit.el('ul', 'cl');
    for (const x of [...already, ...adding]) ul.append(kit.el('li', 'ag', agentLabel(x.name, x.ag, { lead: true })));
    box.append(ul);
    box.append(
      kit.el('p', undefined, 'Nothing said so far is handed over. An agent that joins later is not included until you add it here.'),
      kit.el('p', undefined, 'It lasts until you switch it off, or until fewer than two of them are left.'),
    );
    const row = kit.el('div', 'cb');
    const cancel = kit.button('Cancel', 'sm', () => {
      this.#dropPending();
      this.#syncHear();
    });
    cancel.setAttribute('data-k', 'chat:relay:cancel');
    const go = kit.button(one ? 'Let it hear them' : 'Let them hear each other', 'primary sm', () => {
      if (tick() < this.#armedAt || !this.#kit.sound()) return;
      const p = this.#pending;
      this.#dropPending();
      if (p && this.#stillPending(p)) this.#apply(() => this.#hooks.relay(p, true));
      else this.#syncHear();
    });
    go.setAttribute('data-k', 'chat:relay:go');
    this.#confirmBtn = go;
    row.append(cancel, go);
    box.append(row);
    return box;
  }

  // ── drawing ──

  /** An agent as the tab names it in a sentence of its own: what it is, its name in quotation marks, its session id. */
  #label(x: { ag: string; name: string }): HTMLElement {
    return this.#kit.el('span', 'ag', agentLabel(x.name, x.ag, { lead: true }));
  }

  #list(ms: readonly { ag: string; name: string }[]): (string | Node)[] {
    const out: (string | Node)[] = [];
    ms.forEach((x, i) => {
      if (i) out.push(i === ms.length - 1 ? ' and ' : ', ');
      out.push(this.#label(x));
    });
    return out;
  }

  render(body: HTMLElement): void {
    const kit = this.#kit;
    this.#forget();
    this.#body = body;
    body.replaceChildren();
    const wrap = kit.el('div', 'chat');
    for (const type of QUIET_EVENTS) wrap.addEventListener(type, (e) => e.stopPropagation());

    if (this.#model.busy) {
      // A request is on screen. Nothing an agent wrote stands next to it: no transcript, no
      // status, no name. The draft is kept and comes back with the tab.
      this.#dropPending();
      const frozen = kit.el('p', 'cfrozen', 'Chat is hidden until you have answered the request on screen. Nothing typed here approves it.');
      frozen.setAttribute('role', 'status');
      wrap.append(frozen);
      body.append(wrap);
      this.#onUnread(this.unread);
      return;
    }

    // The same warning the consent prompt and the Permissions tab carry: with an unverified hub
    // the names in this chat are whatever answered on the hub's port says they are.
    const warn = kit.el('p', 'cwarn', 'Unverified hub: this page cannot confirm who is behind this chat. Any program on this computer could be writing here.');
    warn.hidden = true;
    this.#warn = warn;

    // Who hears what, in the tab's own words, and the person's switch where the policy leaves it to them.
    const hear = kit.el('div', 'chear');
    hear.hidden = true;
    this.#hear = hear;

    const log = kit.el('div', 'clog');
    log.id = `${PANEL_ID}-chat-log`;
    log.setAttribute('role', 'log');
    log.setAttribute('aria-live', 'polite');
    log.setAttribute('aria-relevant', 'additions');
    log.setAttribute('aria-label', 'Chat messages');
    log.tabIndex = 0;
    this.#log = log;
    this.#empty = kit.el('p', 'empty');

    const stat = kit.el('p', 'cstat');
    stat.setAttribute('role', 'status');
    this.#stat = stat;

    const gone = kit.el('p', 'cgone');
    gone.setAttribute('role', 'status');
    gone.hidden = true;
    this.#gone = gone;

    const form = kit.el('div', 'cform');
    const toRow = kit.el('div', 'cto');
    toRow.hidden = true;
    this.#toRow = toRow;

    const ta = kit.el('textarea', 'cta');
    ta.rows = 2;
    ta.setAttribute('autocomplete', 'off');
    ta.setAttribute('autocapitalize', 'sentences');
    ta.setAttribute('aria-describedby', `${PANEL_ID}-chat-hint`);
    ta.value = this.#draft;
    ta.addEventListener('input', (e) => {
      // The note about a Send that was not taken goes with the next thing the person types.
      if (isTrusted(e)) this.#showAgain(null);
      // Only what the person's own input left in the field is their text, and nothing is taken
      // while an action an agent asked for is running: what such an action puts into a focused
      // field is the agent's choice of words, not the person's.
      if (isTrusted(e) && this.#model.held !== true) {
        this.#draft = ta.value;
        this.#hooks.typing();
      } else ta.value = this.#draft;
      this.#showComposer();
    });
    ta.addEventListener('keydown', (e) => {
      if (!isTrusted(e)) return;
      this.#hooks.typing();
      // Enter sends, Shift+Enter is a line break, and Enter that ends an IME composition is the composition's.
      if (e.key !== 'Enter' || e.shiftKey || e.isComposing || e.keyCode === 229) return;
      e.preventDefault();
      this.#send(true);
    });
    this.#ta = ta;

    const foot = kit.el('div', 'cfoot');
    const hint = kit.el('span', 'chint', 'A message here never approves a request or changes a permission.');
    hint.id = `${PANEL_ID}-chat-hint`;
    const count = kit.el('span', 'ccount');
    count.setAttribute('aria-live', 'polite');
    count.hidden = true;
    this.#count = count;
    const send = kit.button('Send', 'primary sm', () => this.#send(false));
    send.setAttribute('data-k', 'chat:send');
    this.#sendBtn = send;
    foot.append(hint, count, send);
    const again = kit.el('p', 'cagain');
    again.setAttribute('role', 'status');
    again.hidden = true;
    this.#again = again;
    form.append(toRow, ta, again, foot);

    wrap.append(warn, hear, log, stat, gone, form);
    body.append(wrap);
    this.#sync();
    this.#markSeen();
    log.scrollTop = log.scrollHeight;
    this.#onUnread(this.unread);
  }

  /** Bring what is drawn in line with the model, touching only what differs. */
  #sync(): void {
    const kit = this.#kit;
    const log = this.#log;
    const m = this.#model;
    if (!log || !this.#empty || !this.#stat || m.busy) return;

    // ── transcript: drop what the room dropped, append what is new, mark what was not delivered ──
    const atEnd = log.scrollHeight - log.scrollTop - log.clientHeight <= STICK_PX;
    const first = m.lines[0]?.id ?? Infinity;
    while (this.#drawn.length && this.#drawn[0]!.id < first) this.#drawn.shift()!.el.remove();
    const lastDrawn = this.#drawn[this.#drawn.length - 1]?.id ?? 0;
    let added = false;
    for (const line of m.lines) {
      if (line.id <= lastDrawn) continue;
      const el = this.#message(line);
      log.append(el);
      this.#drawn.push({ id: line.id, el, marked: 0 });
      added = true;
    }
    for (const d of this.#drawn) {
      const line = m.lines.find((l) => l.id === d.id);
      const n = line?.undelivered?.length ?? 0;
      if (!line || n === d.marked) continue;
      d.marked = n;
      d.el.querySelector('.cu')?.remove();
      const note = kit.el('p', 'cu');
      note.append('Not delivered to ', ...this.#list(line.undelivered!), '. Send it again.');
      d.el.append(note);
    }
    if (m.lines.length === 0) {
      this.#empty.textContent = m.members.length ? 'No messages yet.' : 'No agent attached with chat.';
      if (!this.#empty.isConnected) log.prepend(this.#empty);
    } else this.#empty.remove();
    if (added && atEnd) log.scrollTop = log.scrollHeight;

    // ── what each agent says it is doing: its own words, quoted, after the tab's name for it ──
    const statKey = JSON.stringify(m.members.map((x) => [x.ag, x.name, x.state, x.note]));
    if (statKey !== this.#statKey) {
      this.#statKey = statKey;
      const stat = this.#stat;
      stat.replaceChildren();
      if (!m.members.length) stat.append('No agent attached with chat.');
      m.members
        .filter((x) => x.state !== 'idle')
        .forEach((x, i) => {
          if (i) stat.append(' · ');
          stat.append(this.#label(x), ` says it is ${x.state}`);
          if (x.note) stat.append(': ', kit.el('span', 'cq', quoted(kit, x.note, 80)));
          else stat.append('.');
        });
    }

    if (this.#warn) this.#warn.hidden = m.unverified !== true;
    this.#syncHear();
    this.#syncTo();
    this.#showComposer();
  }

  #message(line: ChatLine): HTMLElement {
    const kit = this.#kit;
    const el = kit.el('div', `cm ${line.from.kind === 'person' ? 'you' : 'ai'}`);
    const head = kit.el('p', 'cw');
    // An agent's caption starts with what it is, then the name it chose, in quotation marks,
    // and the id the hub gave it: an agent that calls itself "You" reads `AI agent “You” (a2)`,
    // and two agents with one name differ by the id. The name comes from its grant, as the
    // room recorded it, never from what it wrote.
    if (line.from.kind === 'agent') head.append(kit.el('span', 'ck', 'AI agent'), kit.el('span', 'cn', agentLabel(line.from.name, line.from.id)));
    else head.append(kit.el('span', 'cn', 'You'));
    if (line.to === CHAT_TO_PERSON) head.append(kit.el('span', 'cd', 'to you only'));
    else if (line.to !== undefined) head.append(kit.el('span', 'cd', `to ${agentLabel(line.toName ?? '', line.to)} only`));
    head.append(kit.el('time', 'ct', clock(line.ts)));
    // Text only, every line escaped: nothing here becomes markup or a link.
    const text = line.text
      .replace(/\r\n?/g, '\n')
      .split('\n')
      .map((l) => kit.show(l, CHAT_MAX_TEXT + 1))
      .join('\n');
    el.append(head, kit.el('p', 'cx', text));
    return el;
  }

  /**
   * Who hears what. Always there while an agent is in the room, and every agent is named, so
   * that the person is never surprised by who is listening. Under `chatRelay: "person"` it
   * also holds the switch, and for an agent that came after the switch was turned on, the
   * control that adds it.
   */
  #syncHear(): void {
    const box = this.#hear;
    const kit = this.#kit;
    if (!box) return;
    const m = this.#model;
    const key = JSON.stringify([m.members.map((x) => [x.ag, x.name]), m.relay, m.hearing, this.#pending, m.unverified === true, m.relayReset === true]);
    if (key === this.#hearKey) return;
    this.#hearKey = key;
    const held = heldKey(box);
    this.#confirmBtn = null;
    box.replaceChildren();
    box.hidden = m.members.length === 0;
    if (!m.members.length) return;
    const inSet = m.members.filter((x) => m.hearing.includes(x.ag));
    const alone = m.members.filter((x) => !m.hearing.includes(x.ag));
    const who = kit.el('p', 'cwho');
    if (inSet.length >= 2) who.append(...this.#list(inSet), m.relay === 'on' ? ' hear you and each other: this app is set up that way.' : ' hear you and each other, because you switched that on.');
    else if (inSet.length === 1) who.append(...this.#list(inSet), ' hears you. Agents that join this chat hear each other: this app is set up that way.');
    if (alone.length) {
      if (inSet.length) who.append(' ');
      who.append(...this.#list(alone), alone.length === 1 ? ' hears only you.' : ' each hear only you, not each other.');
    }
    box.append(who);
    // The hub sent another setting with a later attach, and the person's switch went with it.
    if (m.relayReset === true) {
      const reset = kit.el('p', 'creset', 'The hub changed how agents hear each other on this page. What you had switched on is off again: no agent hears another until you say so.');
      reset.setAttribute('role', 'status');
      box.append(reset);
    }
    if (m.relay === 'person' && m.members.length >= 2) {
      const on = inSet.length >= 2;
      const sw = kit.button('', 'sw', () => this.#toggleRelay());
      sw.setAttribute('role', 'switch');
      sw.setAttribute('aria-checked', String(on));
      sw.setAttribute('data-k', 'chat:relay');
      sw.append(kit.el('span', 'tr'), kit.el('span', 'sk', 'Agents can hear each other'), kit.el('span', 'sd', on ? 'On' : 'Off'));
      box.append(sw);
      // An agent that came after the switch was turned on is not in it until the person adds it.
      if (on) {
        for (const x of alone) {
          const add = kit.button(`Let ${agentLabel(x.name, x.ag)} hear them too`, 'sm cadd', () => this.#ask([x.ag]));
          add.setAttribute('data-k', `chat:include:${x.ag}`);
          box.append(add);
        }
      }
      if (this.#pending) {
        box.append(this.#confirmBox(this.#pending));
        this.rearm();
      }
    }
    focusKey(box, held);
  }

  /** The row that says whom the person addresses: there when more than one agent listens, or when the one addressed has left. */
  #syncTo(): void {
    const row = this.#toRow;
    const kit = this.#kit;
    if (!row) return;
    const members = this.#model.members;
    const key = JSON.stringify([members.map((x) => [x.ag, x.name]), this.#to ?? null, this.#toGone]);
    if (key === this.#membersKey) return;
    this.#membersKey = key;
    const held = heldKey(row);
    row.replaceChildren();
    const show = members.length >= 2 || (this.#toGone !== null && members.length >= 1);
    row.hidden = !show;
    if (this.#gone) {
      this.#gone.hidden = this.#toGone === null;
      this.#gone.textContent = this.#toGone === null ? '' : `${this.#toGone} left this chat. Your message was for it alone, so it was not sent: choose who gets it.`;
    }
    if (show) {
      row.setAttribute('role', 'radiogroup');
      row.setAttribute('aria-label', 'Send to');
      const option = (label: string, ag: string | undefined) => {
        const on = this.#toGone === null && this.#to === ag;
        const b = kit.button(label, 'cto-o', () => {
          // The room changed a moment ago and the choices moved: a press on its way to one
          // agent's name does not choose another's.
          if (!this.#settled()) return;
          this.#to = ag;
          this.#toGone = null;
          this.#syncTo();
          this.#showComposer();
        });
        b.setAttribute('role', 'radio');
        b.setAttribute('aria-checked', String(on));
        b.setAttribute('data-k', `chat:to:${ag ?? '*'}`);
        b.tabIndex = on || (this.#toGone !== null && ag === undefined) ? 0 : -1;
        row.append(b);
      };
      option('Everyone', undefined);
      for (const x of members) option(agentLabel(x.name, x.ag), x.ag);
    }
    focusKey(row, held);
  }

  /** The text that would be sent now, or undefined when nothing can be. */
  #sendable(): string | undefined {
    const m = this.#model;
    if (m.busy || m.members.length === 0 || this.#toGone !== null) return undefined;
    return chatText(chatWellFormed(this.#draft));
  }

  #showComposer(): void {
    const ta = this.#ta;
    const send = this.#sendBtn;
    const count = this.#count;
    if (!ta || !send || !count) return;
    const m = this.#model;
    const off = m.busy || m.members.length === 0;
    const target = m.members.find((x) => x.ag === this.#to) ?? (m.members.length === 1 ? m.members[0] : undefined);
    // While an action an agent asked for runs, the field takes no input: see the input listener.
    ta.readOnly = off || m.held === true;
    if (off) ta.setAttribute('aria-disabled', 'true');
    else ta.removeAttribute('aria-disabled');
    const label = m.members.length === 0 ? 'No agent attached with chat' : this.#toGone !== null ? 'Choose who gets your message' : `Message ${target ? agentLabel(target.name, target.ag, { lead: true }) : 'everyone'}`;
    ta.setAttribute('aria-label', label);
    ta.placeholder = label;
    const length = this.#draft.trim().length;
    count.hidden = length < COUNT_FROM;
    count.textContent = `${length} / ${CHAT_MAX_TEXT}`;
    count.classList.toggle('over', length > CHAT_MAX_TEXT);
    const ok = this.#sendable() !== undefined;
    send.classList.toggle('wait', !ok);
    if (ok) send.removeAttribute('aria-disabled');
    else send.setAttribute('aria-disabled', 'true');
  }

  /**
   * Send what the person typed. Reached from a trusted click on Send (`byKey` false) or a
   * trusted Enter (`byKey` true) only. One that is not taken because the room just changed
   * says so under the field, and the text stays where it is: it is never sent on its own.
   */
  #send(byKey: boolean): void {
    const ta = this.#ta;
    if (!ta) return;
    if (ta.value !== this.#draft) {
      // The field holds something no trusted input put there: it is not the person's text.
      ta.value = this.#draft;
      this.#showComposer();
      return;
    }
    // The room changed a moment ago: who would get this is not what the person last read. A
    // press on Send is held as well while what is under the pointer has just moved.
    if (!this.#settled() || (!byKey && tick() < this.#layoutAt)) {
      if (this.#sendable() !== undefined) this.#showAgain(byKey);
      return;
    }
    const text = this.#sendable();
    if (text === undefined) return;
    if (!this.#hooks.say(text, this.#to)) return;
    this.#showAgain(null);
    this.#draft = '';
    ta.value = '';
    this.#showComposer();
    const log = this.#log;
    if (log) log.scrollTop = log.scrollHeight;
  }
}

/**
 * Every rule is under `.chat`, so none reaches another tab. Agent-chosen text sits in boxes
 * that isolate its direction and clip what it paints outside its own lines (`.ag`, `.cn`,
 * `.cd`, `.cq`, `.cx`): right-to-left letters and stacked combining marks stay inside the
 * agent's own words. A message's caption stays at the top of the log while its text scrolls.
 */
export const CHAT_CSS = `
.vh{position:absolute;width:1px;height:1px;margin:-1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
.pill .unread{flex:none;min-width:18px;padding:0 5px;border-radius:999px;background:var(--r-accent);color:#fff;font-size:11px;font-weight:700;line-height:18px;text-align:center}
.panel .chat{display:flex;flex-direction:column;gap:8px;height:100%;min-height:0}
.panel .chat .ag,.panel .chat .cn,.panel .chat .cd,.panel .chat .cq,.panel .chat .cx,.panel .chat .cto-o{unicode-bidi:isolate}
.panel .chat .clog{flex:1 1 auto;min-height:72px;overflow:auto;overscroll-behavior:contain;display:flex;flex-direction:column;gap:8px;padding:0 2px 2px;border-radius:8px;scrollbar-width:thin;scrollbar-color:var(--r-soft-h) transparent}
.panel .chat .clog:focus-visible{outline:2px solid var(--r-accent);outline-offset:1px}
.panel .chat .cm{flex:none;max-width:88%;padding:0 10px 8px;border-radius:12px;background:var(--r-soft);overflow-wrap:anywhere}
.panel .chat .cm.you{align-self:flex-end;background:var(--r-accent);color:#fff}
.panel .chat .cm.ai{align-self:flex-start}
.panel .chat .cw{position:sticky;top:0;z-index:1;display:flex;flex-wrap:wrap;align-items:baseline;gap:2px 6px;margin:0;padding:7px 0 2px;border-radius:12px 12px 0 0;background:inherit;font-size:11px;line-height:1.3;overflow:hidden}
.panel .chat .cn{font-weight:700;overflow-wrap:anywhere}
.panel .chat .ck{flex:none;padding:0 5px;border-radius:999px;border:1px solid var(--r-line);color:var(--r-muted);font-size:10px;font-weight:650}
.panel .chat .cd,.panel .chat .ct{color:var(--r-muted)}
.panel .chat .cm.you .cd,.panel .chat .cm.you .ct{color:rgba(255,255,255,.82)}
.panel .chat .cx{margin:0;white-space:pre-wrap;font-size:13px;line-height:1.4;overflow:hidden}
.panel .chat .cu{margin:4px 0 0;padding:3px 7px;border-radius:7px;background:#fff;color:var(--r-danger);font-size:11.5px;font-weight:650;overflow:hidden}
.panel .chat .cstat{flex:none;min-height:16px;margin:0;color:var(--r-muted);font-size:12px;line-height:1.3;overflow-wrap:anywhere;overflow:hidden}
.panel .chat .cq{font-style:italic}
.panel .chat .cfrozen{flex:none;margin:0;padding:6px 9px;border-radius:8px;background:rgba(217,119,6,.15);color:var(--r-warn);font-size:12px;font-weight:600}
.panel .chat .cagain{margin:4px 0 0;color:var(--r-warn);font-size:12px;font-weight:600}
.panel .chat .cgone{flex:none;margin:0;padding:6px 9px;border-radius:8px;background:rgba(217,119,6,.15);color:var(--r-warn);font-size:12px;font-weight:600;overflow-wrap:anywhere;overflow:hidden}
.panel .chat .cwarn{flex:none;margin:0;padding:6px 9px;border-radius:8px;background:rgba(220,38,38,.12);color:var(--r-danger);font-size:12px;font-weight:600;overflow-wrap:anywhere}
.panel .chat .chear{flex:none;display:grid;gap:4px;padding:6px 8px;border-radius:8px;border:1px solid var(--r-line);font-size:12px;line-height:1.35;overflow:hidden}
.panel .chat .cwho{margin:0;color:var(--r-muted);overflow-wrap:anywhere}
.panel .chat .creset{margin:0;padding:4px 7px;border-radius:7px;background:rgba(217,119,6,.15);color:var(--r-warn);font-weight:600;overflow-wrap:anywhere}
.panel .chat .chear .sw{grid-template-columns:30px 1fr auto;padding:3px 2px}
.panel .chat .chear .sw .sk{min-width:0;font:600 12px/1.3 system-ui,sans-serif}
.panel .chat .cadd{justify-self:start;height:24px;max-width:100%;padding:0 10px;font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;display:inline-block;line-height:24px}
.panel .chat .confirm{margin:2px 0 0}
.panel .chat .confirm .chd{font-size:13px;font-weight:680}
.panel .chat .cform{flex:none;display:grid;gap:6px}
.panel .chat .cto{display:flex;flex-wrap:wrap;gap:4px}
.panel .chat .cto-o{height:24px;max-width:100%;padding:0 10px;font-size:12px;font-weight:600;color:var(--r-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;display:inline-block;line-height:24px}
.panel .chat .cto-o[aria-checked="true"]{background:var(--r-accent);color:#fff}
.panel .chat .cta{box-sizing:border-box;display:block;width:100%;min-height:46px;max-height:132px;margin:0;padding:8px 10px;resize:none;border-radius:10px;border:1px solid var(--r-line);background:var(--r-card);color:var(--r-fg);
font:13px/1.4 system-ui,sans-serif;outline:none}
.panel .chat .cta::placeholder{color:var(--r-muted);opacity:1}
.panel .chat .cta:focus-visible{border-color:var(--r-accent);box-shadow:0 0 0 2px rgba(91,91,246,.28)}
.panel .chat .cta[aria-disabled="true"]{background:var(--r-soft);color:var(--r-muted);cursor:not-allowed}
.panel .chat .cfoot{display:flex;flex-wrap:wrap;align-items:center;justify-content:flex-end;gap:4px 8px}
.panel .chat .chint{flex:1 1 150px;min-width:0;color:var(--r-muted);font-size:11px;line-height:1.3}
.panel .chat .ccount{flex:none;color:var(--r-muted);font-size:11.5px;font-variant-numeric:tabular-nums}
.panel .chat .ccount.over{color:var(--r-danger);font-weight:700}
`;
