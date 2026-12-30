/**
 * The panel the person opens from the indicator: a small tabbed dialog in the overlay's
 * closed shadow root. Two tabs today. Permissions shows, per attached agent, the level, the
 * app's actions with the person's rules, and the scopes of the grant. Activity lists the
 * last commands.
 *
 * Nothing in the protocol reaches this file. The panel opens, closes and changes only on
 * the person's own input: every control is built with the overlay's button, which takes a
 * natively trusted click dispatched to itself and nothing else (`primordials.ts`), so
 * neither an agent nor a synthetic event can press one.
 *
 * Whatever lets an agent do more without asking goes through a confirm step whose button
 * is armed after a delay: a level under which an action stops asking, a rule `allow`, and a
 * reset after which an action runs unasked. Such a click is also not taken while the list
 * has just changed under the pointer (`settle`), or while the overlay cannot be relied on
 * (`kit.sound`). Whatever makes an agent ask more, or do less, applies at once.
 *
 * What the panel shows as happening is what happens: it reasons from the stricter of the
 * app's decision and the hub's for each action (the hub says which actions it confirms, at
 * attach), from the person's rules, and from approvals the driver remembers.
 *
 * Built like the rest of the overlay: `textContent` only, styles from the overlay's
 * constructable stylesheet, no `style` attribute.
 */
import { LEVELS, allowRulePermitted, decideAct, stricter } from '@reins/core';
import type { Decision, Level, Risk, Scope } from '@reins/core';
import { listen, prevent, stop, trustedAt } from './primordials.js';
import type { Timer } from './primordials.js';
import { agentLabel, hhmm, span } from './text.js';

// ───────────────────────────── the tab API ─────────────────────────────

/** One tab of the panel. A later tab (chat) registers the same way. */
export interface PanelTab {
  /** Stable id, used for element ids: lowercase letters. */
  id: string;
  label: string;
  /** Build the tab's content into `body`. Called when the tab is shown and on `refresh()`. */
  render(body: HTMLElement): void;
  /** The overlay moved, or the panel opened: restart every arming delay in the tab. */
  rearm?(): void;
  /**
   * What is under the pointer just changed without the person choosing it (a consent card
   * went away from over the panel): controls that let an agent do more take no click for
   * `kit.armMs`. `layout`: only where things stand on screen moved (a notice of the overlay's
   * own came or went above the tab), nothing the tab shows changed: what a pointer press
   * meets is held, what a key in a field of the tab does is not.
   */
  settle?(kind?: 'layout'): void;
  /** The tab is no longer showing (another tab was chosen, or the panel closed). */
  hidden?(): void;
}

export interface TabHandle {
  /** Render the tab again, if it is the one showing. */
  refresh(): void;
  /** A short mark next to the tab's label, such as an unread count. Empty removes it. */
  badge(text: string): void;
  /** Whether this tab is the one showing in an open panel. */
  readonly showing: boolean;
}

/** What the overlay lends the panel: element and timer helpers, and its trusted-only button. */
export interface PanelKit {
  doc: Document;
  el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K];
  /** A button that reacts to the person's own activation only: a trusted click dispatched to it. */
  button(label: string, cls: string, act: (e: MouseEvent) => void): HTMLButtonElement;
  later(fn: () => void, ms: number): Timer;
  cancel(t: Timer): void;
  /** A string an agent or the hub wrote, made safe to display (`visible`, shortened). */
  show(s: string, max: number): string;
  /** How long a confirm button ignores activation after it appears or moves. */
  armMs: number;
  /** A clock for arming delays: it does not go back, and a page cannot move it. */
  now(): number;
  /**
   * May a control that lets an agent do more take this click: can the overlay be relied on
   * right now (`Overlay.check`)? When not, the click is not taken and the overlay says so
   * once it can.
   */
  sound(): boolean;
}

interface TabRec {
  tab: PanelTab;
  btn: HTMLButtonElement;
  mark: HTMLElement;
  body: HTMLElement;
}

export const PANEL_ID = 'reins-panel';

export class Panel {
  readonly el: HTMLElement;
  #kit: PanelKit;
  #tablist: HTMLElement;
  #closeBtn: HTMLButtonElement;
  #tabs: TabRec[] = [];
  #active: string | undefined;
  #open = false;
  #onToggle: (open: boolean, byPerson: boolean) => void;
  /** A line under the tabs, from the overlay: why a click was not taken. */
  #notice: HTMLElement;
  /** Under that: room for a short notice of the overlay's own that has buttons (`aside`). */
  #aside: HTMLElement;

  /** `onToggle(open, byPerson)`: `byPerson` is true when the panel was closed from inside (Escape, the close button). */
  constructor(kit: PanelKit, onToggle: (open: boolean, byPerson: boolean) => void) {
    this.#kit = kit;
    this.#onToggle = onToggle;
    this.el = kit.el('div', 'panel');
    this.el.id = PANEL_ID;
    this.el.setAttribute('role', 'dialog');
    this.el.setAttribute('aria-label', 'AI agent permissions and activity');
    this.el.hidden = true;
    const head = kit.el('div', 'tabs');
    this.#tablist = kit.el('div', 'tablist');
    this.#tablist.setAttribute('role', 'tablist');
    this.#closeBtn = kit.button('×', 'x', () => this.close(true));
    this.#closeBtn.setAttribute('aria-label', 'Close');
    head.append(this.#tablist, this.#closeBtn);
    this.#notice = kit.el('p', 'held');
    this.#notice.setAttribute('role', 'status');
    this.#notice.hidden = true;
    this.#aside = kit.el('div', 'aside');
    this.#aside.hidden = true;
    this.el.append(head, this.#notice, this.#aside);
    // Keys typed in the panel stay in the panel; Escape closes it.
    const el = this.el;
    listen(el, 'keydown', (e: KeyboardEvent) => {
      const mine = trustedAt(e, el);
      stop(e);
      if (!mine) return;
      if (e.key === 'Escape') {
        prevent(e);
        this.close(true);
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'ArrowLeft' || e.key === 'ArrowRight') this.#arrow(e);
    });
    listen(el, 'click', stop);
  }

  /** Show a line under the tabs, or with `null` take it away. The overlay's words, never an agent's. */
  notice(text: string | null): void {
    this.#notice.textContent = text ?? '';
    this.#notice.hidden = text === null;
  }

  /**
   * Put a notice of the overlay's own (with its buttons) under the tabs, or with `null` take
   * it away. What is below moves, so nothing there that lets an agent do more takes a click
   * for a moment.
   */
  aside(node: Node | null): void {
    if (node === null && this.#aside.hidden) return;
    this.#aside.replaceChildren(...(node ? [node] : []));
    this.#aside.hidden = node === null;
    this.settle('layout');
  }

  get isOpen(): boolean {
    return this.#open;
  }

  /** Open the panel on one tab. Called from a click of the person on a control of the overlay, never by itself. */
  show(id: string): void {
    if (!this.#rec(id)) return;
    if (!this.#open) {
      this.#active = id;
      this.open();
    } else this.#select(id, true);
  }

  addTab(tab: PanelTab): TabHandle {
    const kit = this.#kit;
    const btn = kit.button(tab.label, 'tab', () => this.#select(tab.id, true));
    btn.id = `${PANEL_ID}-tab-${tab.id}`;
    btn.setAttribute('role', 'tab');
    btn.setAttribute('aria-controls', `${PANEL_ID}-body-${tab.id}`);
    const mark = kit.el('span', 'tb');
    mark.hidden = true;
    btn.append(mark);
    const body = kit.el('div', 'pbody');
    body.id = `${PANEL_ID}-body-${tab.id}`;
    body.setAttribute('role', 'tabpanel');
    body.setAttribute('aria-labelledby', btn.id);
    body.hidden = true;
    const rec: TabRec = { tab, btn, mark, body };
    this.#tabs.push(rec);
    this.#tablist.append(btn);
    this.el.append(body);
    if (this.#active === undefined) this.#active = tab.id;
    this.#sync();
    const showing = () => this.#open && this.#active === tab.id;
    return {
      refresh: () => {
        if (showing()) tab.render(body);
      },
      badge: (text: string) => {
        mark.textContent = text;
        mark.hidden = text === '';
      },
      get showing() {
        return showing();
      },
    };
  }

  #rec(id: string | undefined): TabRec | undefined {
    return this.#tabs.find((t) => t.tab.id === id);
  }

  #sync(): void {
    for (const t of this.#tabs) {
      const on = t.tab.id === this.#active;
      t.btn.setAttribute('aria-selected', String(on));
      t.btn.tabIndex = on ? 0 : -1;
      t.body.hidden = !on;
    }
  }

  #select(id: string, focus = false): void {
    const next = this.#rec(id);
    if (!next) return;
    if (this.#active !== id) this.#rec(this.#active)?.tab.hidden?.();
    this.#active = id;
    this.#sync();
    if (this.#open) {
      next.tab.render(next.body);
      next.tab.rearm?.();
    }
    if (focus) this.#focus(next.btn);
  }

  #focus(el: HTMLElement | null | undefined): void {
    try {
      el?.focus({ preventScroll: true });
    } catch {
      // ignore
    }
  }

  /**
   * Arrow keys move focus inside a tab list or a radio group and choose nothing: choosing is
   * a click, Enter or Space on the control, which the browser delivers as a trusted click.
   */
  #arrow(e: KeyboardEvent): void {
    const from = (this.el.getRootNode() as ShadowRoot | Document).activeElement as HTMLElement | null;
    const group = from?.closest('[role="tablist"],[role="radiogroup"]');
    if (!from || !group) return;
    const items = Array.from(group.querySelectorAll<HTMLElement>('[role="tab"],[role="radio"]'));
    const i = items.indexOf(from);
    if (i < 0) return;
    prevent(e);
    const step = e.key === 'ArrowDown' || e.key === 'ArrowRight' ? 1 : -1;
    this.#focus(items[(i + step + items.length) % items.length]);
  }

  open(): void {
    if (this.#open || !this.#tabs.length) return;
    this.#open = true;
    this.el.hidden = false;
    const cur = this.#rec(this.#active) ?? this.#tabs[0]!;
    this.#active = cur.tab.id;
    this.#sync();
    cur.tab.render(cur.body);
    cur.tab.rearm?.();
    this.#onToggle(true, false);
    this.#focus(cur.btn);
  }

  /** `byPerson`: closed from inside the panel, so focus goes back to the control that opened it. */
  close(byPerson = false): void {
    if (!this.#open) return;
    this.#open = false;
    this.el.hidden = true;
    for (const t of this.#tabs) {
      t.tab.hidden?.();
      t.body.replaceChildren();
    }
    this.#onToggle(false, byPerson);
  }

  /** The overlay moved to another place on screen: nothing armed may take a click aimed at what was there. */
  rearm(): void {
    if (this.#open) this.#rec(this.#active)?.tab.rearm?.();
  }

  /**
   * What is under the pointer changed without the person choosing it: a consent card or its
   * backdrop went away from over the panel. For a moment, nothing in the tab that is showing
   * that lets an agent do more takes a click.
   */
  settle(kind?: 'layout'): void {
    if (this.#open) this.#rec(this.#active)?.tab.settle?.(kind);
  }
}

// ───────────────────────────── the Permissions tab ─────────────────────────────

export interface PanelAction {
  name: string;
  risk: Risk;
  /** What the app's policy says for the action. */
  base: Decision;
}

export interface PanelAgent {
  ag: string;
  name: string;
  level: Level;
  /** The levels on offer for this grant, least to most permissive. */
  offered: Level[];
  /** The person's rules for this agent, by action name. */
  rules: Record<string, Decision>;
  /**
   * What the hub's policy decides for each action, by name, as the hub said when the agent
   * attached: which actions it confirms and which it refuses. Null when it did not say; the
   * hub may then confirm any action, and the panel reasons as if it confirmed each.
   */
  hub: Record<string, Decision> | null;
  /**
   * Actions the person approved on a prompt and the driver remembers for this grant
   * (`consent.remember: session`): they run without asking again.
   */
  remembered: string[];
  /** Every scope granted at attach, and whether it is switched on now. */
  scopes: { scope: Scope; on: boolean }[];
  /** The person's `allow` rules that end by themselves: when, in epoch milliseconds, by action name. */
  timed?: Record<string, number>;
  /** Actions there were not when this agent attached: the page added them since. */
  added?: string[];
}

/** One request in the waiting list. It holds no arguments: those are on the card that Review opens. */
export interface WaitingItem {
  /** The surface's own number for the entry. Not the ticket, which never reaches the page's DOM. */
  id: number;
  ag: string;
  name: string;
  kind: 'attach' | 'action';
  /** For an action request: the name the app declared, and its risk. */
  action?: string;
  risk?: Risk;
  /** When it was asked, and until when it waits (an approval lasts until then too): epoch milliseconds. */
  asked: number;
  until: number;
  /** The person approved it; it runs when the agent asks again. */
  approved?: boolean;
}

export interface PanelModel {
  agents: PanelAgent[];
  actions: PanelAction[];
  /** The driver could not verify the hub. */
  unverified: boolean;
  /** The policy lets the person end a grant (`human.stop`). */
  canStop: boolean;
  /** Requests that wait for the person's answer, oldest first. */
  waiting?: WaitingItem[];
  /** How long a time-limited rule `allow` lasts (`human.allowMs`); absent or 0 where none is offered. */
  allowMs?: number;
}

/** What the person does in the panel. The driver checks each call again before it applies. */
export interface PanelHooks {
  setLevel(ag: string, level: Level): void;
  /**
   * `null` resets: the person's rule goes, and so does a remembered approval, and the action
   * follows the level again. `ms`, with `allow`: the rule ends by itself after that long.
   */
  setRule(ag: string, action: string, rule: Decision | null, ms?: number): void;
  /** Open the card of a waiting request again, as it was asked. */
  review(id: number): void;
  /** Refuse a waiting request without a card, or take back an approval that was not used yet. */
  discard(id: number): void;
  setScope(ag: string, scope: Scope, on: boolean): void;
  disconnect(ag: string): void;
  /** Undo what one call of an action did: `key` is that of its entry in the activity log. */
  undo(key: number): void;
}

export const LEVEL_LABEL: Record<Level, string> = { strict: 'Strict', ask: 'Ask', auto: 'Auto', bypass: 'Bypass' };

/** One plain line per level, as the panel shows it. */
export const LEVEL_MEANING: Record<Level, string> = {
  strict: 'Asks you before every action.',
  ask: 'Asks you when the app or the hub says an action needs your approval.',
  auto: 'Runs actions without asking, except those marked dangerous.',
  bypass: 'Runs every action without asking. Actions the app or the hub blocks stay blocked.',
};

const UNVERIFIED_HUB =
  'Unverified hub: this page cannot confirm that this agent comes through your Reins hub. Any program on this computer could be behind it. Continue only if you started this agent yourself.';

type Pending = { ag: string; kind: 'level'; level: Level } | { ag: string; kind: 'rule'; action: string; timed: boolean } | { ag: string; kind: 'reset'; action: string };

/** What the two choices of a time limit say, as every confirm step words them. */
export function durationLabels(allowMs: number): { timed: string; grant: string } {
  return { timed: `For ${span(allowMs)}, then it asks again`, grant: 'Until this agent disconnects' };
}

/**
 * The choice a confirm step offers wherever the person sets the rule `allow`: for the time
 * limit, or until the agent disconnects. Two radio buttons; `choose` is called with what the
 * person pressed, and the caller draws the step again with it.
 */
export function durationChoice(kit: Pick<PanelKit, 'el' | 'button'>, allowMs: number, timed: boolean, choose: (timed: boolean, e: MouseEvent) => void): { el: HTMLElement; buttons: HTMLButtonElement[] } {
  const labels = durationLabels(allowMs);
  const group = kit.el('div', 'dur');
  group.setAttribute('role', 'radiogroup');
  group.setAttribute('aria-label', 'How long it runs without asking');
  const buttons: HTMLButtonElement[] = [];
  for (const [isTimed, label] of [
    [false, labels.grant],
    [true, labels.timed],
  ] as const) {
    const on = isTimed === timed;
    const b = kit.button('', 'du', (e) => choose(isTimed, e));
    b.setAttribute('role', 'radio');
    b.setAttribute('aria-checked', String(on));
    b.setAttribute('data-k', isTimed ? 'dur:timed' : 'dur:grant');
    b.tabIndex = on ? 0 : -1;
    b.append(kit.el('span', 'mk'), kit.el('span', 'dl', label));
    buttons.push(b);
    group.append(b);
  }
  return { el: group, buttons };
}

function rankOf(l: Level): number {
  return LEVELS.indexOf(l);
}

/** An own entry of a record keyed by action name: an action may be called `constructor`. */
function own<T>(o: Record<string, T> | null | undefined, k: string): T | undefined {
  return o && Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined;
}

/** The hub's decision for an action. Where the hub did not say, `confirm`: it may ask about anything. */
export function hubOf(agent: PanelAgent, name: string): Decision {
  const d = own(agent.hub, name);
  return d === 'allow' || d === 'confirm' || d === 'deny' ? d : 'confirm';
}

/**
 * The decision the panel reasons from for an action and an agent: the stricter of the
 * app's and the hub's. A request for an action the hub confirms arrives marked `c:1`, and
 * one for an action the hub denies never arrives.
 */
export function baseOf(a: PanelAction, agent: PanelAgent): Decision {
  return stricter(a.base, hubOf(agent, a.name));
}

/** What happens when an agent calls an action: `decideAct`'s outcome, or `run` by an approval the driver remembers. */
export interface Standing {
  outcome: 'run' | 'prompt' | 'denied' | 'blocked';
  by?: 'policy' | 'level' | 'rule' | 'remembered';
}

/**
 * What happens to an action now when this agent calls it: the decision procedure as the
 * driver runs it, from the stricter of the app's decision and the hub's, the person's rule
 * and level, and the approvals the driver remembers. `over` asks about a change instead.
 */
export function standing(a: PanelAction, agent: PanelAgent, over: { level?: Level; rule?: Decision | null; forget?: boolean } = {}): Standing {
  const rule = over.rule === null ? undefined : (over.rule ?? own(agent.rules, a.name));
  const q: Parameters<typeof decideAct>[0] = { base: baseOf(a, agent), risk: a.risk, level: over.level ?? agent.level, offered: agent.offered };
  if (rule !== undefined) q.rule = rule;
  const v = decideAct(q);
  // An approval is remembered only from a request the hub did not mark, and answers only such requests.
  if (v.outcome === 'prompt' && v.remember === true && !over.forget && agent.remembered.includes(a.name)) return { outcome: 'run', by: 'remembered' };
  return v;
}

/**
 * The actions that do not run without asking now (they ask, or the person blocked them) and
 * would after the change: a level, a rule for one action, or with `d: null` its reset.
 */
export function stopsAsking(model: PanelModel, agent: PanelAgent, change: { level?: Level; rule?: { action: string; d: Decision | null } }): string[] {
  const out: string[] = [];
  for (const a of model.actions) {
    const now = standing(a, agent).outcome;
    if (now === 'run' || now === 'denied') continue;
    const r = change.rule;
    const after = r && r.action === a.name ? standing(a, agent, { rule: r.d, forget: r.d === null }) : standing(a, agent, change.level === undefined ? {} : { level: change.level });
    if (after.outcome === 'run') out.push(a.name);
  }
  return out;
}

export class PermissionsTab implements PanelTab {
  readonly id = 'permissions';
  readonly label = 'Permissions';
  #kit: PanelKit;
  #hooks: PanelHooks;
  #model: PanelModel = { agents: [], actions: [], unverified: false, canStop: false };
  #pending: Pending | null = null;
  #armedAt = 0;
  #armTimer: Timer | undefined;
  #confirmBtn: HTMLButtonElement | null = null;
  /** Where the tab is drawn, while it is the one showing. */
  #body: HTMLElement | null = null;
  #seq = 0;
  /** A hook is running: the change that comes back is the person's own. */
  #acting = false;
  /** Until then the controls that let an agent do more ignore activation: what is under the pointer just changed. */
  #settleAt = 0;
  /** A confirm step was just opened: the next draw scrolls it into view. */
  #reveal = false;

  constructor(kit: PanelKit, hooks: PanelHooks) {
    this.#kit = kit;
    this.#hooks = hooks;
  }

  /** A new state from the driver. Returns whether anything the tab shows changed. */
  update(model: PanelModel): boolean {
    const changed = JSON.stringify(model) !== JSON.stringify(this.#model);
    this.#model = model;
    // Something other than the person's own click redrew the list while it was showing (an
    // agent attached or left): a click aimed at what was there must not land on what is.
    if (changed && !this.#acting && this.#body) this.settle();
    // A confirm step for an agent that left, or for a change that no longer applies, is dropped.
    if (this.#pending && !this.#stillPending(this.#pending)) this.#drop();
    return changed;
  }

  /**
   * What is under the pointer changed, or is about to, without the person aiming at it: the
   * list was redrawn, a confirm step or a consent card went away. For `armMs` no control
   * that lets an agent do more takes a click, so neither a click on its way nor the second
   * half of a double click lands on one.
   */
  settle(): void {
    this.#settleAt = this.#kit.now() + this.#kit.armMs;
  }

  #agent(ag: string): PanelAgent | undefined {
    return this.#model.agents.find((a) => a.ag === ag);
  }

  #find(name: string): PanelAction | undefined {
    return this.#model.actions.find((x) => x.name === name);
  }

  #stillPending(p: Pending): boolean {
    const agent = this.#agent(p.ag);
    if (!agent) return false;
    if (p.kind === 'level') return agent.offered.includes(p.level) && agent.level !== p.level;
    const a = this.#find(p.action);
    if (a === undefined || baseOf(a, agent) === 'deny') return false;
    if (p.kind === 'reset') return own(agent.rules, p.action) !== undefined || agent.remembered.includes(p.action);
    return !this.#allowedForGood(agent, p.action) && this.#mayAllow(a, agent);
  }

  /** The person's rule `allow` for this action stands with no time limit: there is nothing more to allow. */
  #allowedForGood(agent: PanelAgent, action: string): boolean {
    return own(agent.rules, action) === 'allow' && own(agent.timed, action) === undefined;
  }

  /**
   * May the person set the rule `allow` for this action: never where the app or the hub
   * denies it, and where either asks about it only if a level on offer would waive the same
   * prompt. Where the hub did not say what it asks about, it counts as asking.
   */
  #mayAllow(a: PanelAction, agent: PanelAgent): boolean {
    const base = baseOf(a, agent);
    return base === 'allow' || (base === 'confirm' && allowRulePermitted(a.risk, agent.offered));
  }

  /**
   * Open the confirm step for a change that lets an agent do more. It comes up under or
   * near the pointer and moves what is there, so nothing else that loosens takes a click for
   * a moment; its own button is armed after the same delay.
   */
  #ask(p: Pending): void {
    this.#pending = p;
    this.#reveal = true;
    this.settle();
    this.#redraw();
  }

  /**
   * May a control that lets an agent do more take this click: not while what is under the
   * pointer has just changed, and not while the overlay cannot be relied on.
   */
  #mayLoosen(): boolean {
    return this.#settled() && this.#kit.sound();
  }

  #drop(): void {
    this.#pending = null;
    this.#confirmBtn = null;
    if (this.#armTimer) this.#kit.cancel(this.#armTimer);
    this.#armTimer = undefined;
    this.#armedAt = 0;
  }

  hidden(): void {
    this.#drop();
    this.#body = null;
    this.#settleAt = 0;
  }

  /** Run one of the driver's hooks for a click of the person. */
  #apply(fn: () => void): void {
    this.#acting = true;
    try {
      fn();
    } finally {
      this.#acting = false;
    }
    // Whether or not the driver took it, the tab shows what is true now.
    this.#redraw();
  }

  #settled(): boolean {
    return this.#kit.now() >= this.#settleAt;
  }

  /** Start the arming delay of the confirm step again. */
  rearm(): void {
    if (!this.#pending) return;
    if (this.#armTimer) this.#kit.cancel(this.#armTimer);
    this.#armedAt = this.#kit.now() + this.#kit.armMs;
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
    const wait = this.#kit.now() < this.#armedAt;
    b.classList.toggle('wait', wait);
    if (wait) b.setAttribute('aria-disabled', 'true');
    else b.removeAttribute('aria-disabled');
  }

  #redraw(): void {
    if (this.#body) this.render(this.#body);
  }

  render(body: HTMLElement): void {
    const kit = this.#kit;
    this.#body = body;
    // Keep the person's place: the control that had focus gets it back by its key.
    const root = body.getRootNode() as ShadowRoot | Document;
    const active = root.activeElement as HTMLElement | null;
    const key = active && body.contains(active) ? active.getAttribute('data-k') : null;
    const scroll = body.scrollTop;
    this.#confirmBtn = null;
    body.replaceChildren();
    const waiting = this.#model.waiting ?? [];
    if (waiting.length) body.append(this.#waiting(waiting));
    if (!this.#model.agents.length) body.append(kit.el('p', 'empty', 'No AI agent is connected.'));
    for (const agent of this.#model.agents) body.append(this.#section(agent));
    if (this.#pending) this.rearm();
    body.scrollTop = scroll;
    // A confirm step that has just come up is brought into view: the person reads what they confirm.
    if (this.#reveal) {
      this.#reveal = false;
      try {
        // Drawing the sections set the button of the step that is showing.
        (this.#confirmBtn as HTMLButtonElement | null)?.closest('.confirm')?.scrollIntoView({ block: 'nearest' });
      } catch {
        // no layout
      }
    }
    if (key !== null) {
      const again = Array.from(body.querySelectorAll<HTMLElement>('[data-k]')).find((e) => e.getAttribute('data-k') === key);
      try {
        again?.focus({ preventScroll: true });
      } catch {
        // ignore
      }
    }
  }

  #heading(text: string): HTMLElement {
    const h = this.#kit.el('h4', undefined, text);
    h.id = `${PANEL_ID}-h${++this.#seq}`;
    return h;
  }

  /**
   * The waiting list: requests nobody answered, or that the person put off. Each line says who
   * asks, for what (the name the app declared, or "to connect"), how risky the app says it is,
   * and since when. No arguments: those are on the card, which Review opens again as it was
   * asked, with every rule a card has. Discard refuses without a card.
   */
  #waiting(items: readonly WaitingItem[]): HTMLElement {
    const kit = this.#kit;
    const sec = kit.el('section', 'waiting');
    const h = this.#heading('Waiting for your answer');
    sec.setAttribute('aria-labelledby', h.id);
    sec.append(h, kit.el('p', 'note', 'Nothing here has run. Review shows a request as it was asked; Discard refuses it.'));
    const list = kit.el('ul', 'waits');
    for (const w of items) {
      const name = agentLabel(w.name, w.ag);
      const li = kit.el('li', w.approved ? 'wait ok' : 'wait');
      const row = kit.el('div', 'wrow');
      row.append(kit.el('span', 'wn', name));
      if (w.kind === 'attach') row.append(kit.el('span', 'ww', 'wants to connect'));
      else {
        row.append(kit.el('span', 'an', kit.show(w.action ?? '', 80)));
        if (w.risk) row.append(kit.el('span', `risk ${w.risk}`, w.risk));
      }
      li.append(row);
      const what = w.kind === 'attach' ? 'It may connect' : 'The action runs';
      li.append(
        kit.el(
          'p',
          'wsub',
          w.approved ? `You approved this. ${name} is told. ${what} when it asks again, before ${hhmm(w.until)}.` : `Asked at ${hhmm(w.asked)}. Waits until ${hhmm(w.until)}.`,
        ),
      );
      const btns = kit.el('div', 'wb');
      const subject = w.kind === 'attach' ? `the request of ${name} to connect` : `${kit.show(w.action ?? '', 80)} for ${name}`;
      const discard = kit.button(w.approved ? 'Take back' : 'Discard', 'sm', () => this.#apply(() => this.#hooks.discard(w.id)));
      discard.setAttribute('aria-label', w.approved ? `Take back your approval of ${subject}` : `Discard ${subject}`);
      discard.setAttribute('data-k', `wait:${w.id}:discard`);
      btns.append(discard);
      if (!w.approved) {
        const review = kit.button('Review', 'primary sm', () => this.#apply(() => this.#hooks.review(w.id)));
        review.setAttribute('aria-label', `Review ${subject}`);
        review.setAttribute('data-k', `wait:${w.id}:review`);
        btns.append(review);
      }
      li.append(btns);
      list.append(li);
    }
    sec.append(list);
    return sec;
  }

  #section(agent: PanelAgent): HTMLElement {
    const kit = this.#kit;
    // The agent's own name, quoted, and its session id: two agents with one name are two headings.
    const name = agentLabel(agent.name, agent.ag);
    const sec = kit.el('section', 'agent');
    sec.setAttribute('aria-label', name);

    const head = kit.el('div', 'ahead');
    head.append(kit.el('h3', undefined, name));
    if (this.#model.unverified) {
      const flag = kit.el('span', 'flag', 'Unverified hub');
      flag.title = 'This page could not verify the Reins hub it is connected to';
      head.append(flag);
    }
    if (this.#model.canStop) {
      const off = kit.button('Disconnect', 'danger sm', () => this.#apply(() => this.#hooks.disconnect(agent.ag)));
      off.setAttribute('aria-label', `Disconnect ${name} and revoke its access`);
      off.setAttribute('data-k', `off:${agent.ag}`);
      head.append(off);
    }
    sec.append(head);

    // ── level ──
    const lh = this.#heading('How much it asks you');
    const group = kit.el('div', 'opts');
    group.setAttribute('role', 'radiogroup');
    group.setAttribute('aria-labelledby', lh.id);
    for (const level of agent.offered) {
      const on = level === agent.level;
      const b = kit.button('', `opt l-${level}`, () => this.#chooseLevel(agent.ag, level));
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', String(on));
      b.setAttribute('data-k', `level:${agent.ag}:${level}`);
      b.tabIndex = on ? 0 : -1;
      b.append(kit.el('span', 'mk'), kit.el('span', 'ol', LEVEL_LABEL[level]), kit.el('span', 'od', LEVEL_MEANING[level]));
      group.append(b);
    }
    sec.append(lh, group);
    if (!agent.offered.includes('auto') && !agent.offered.includes('bypass')) sec.append(kit.el('p', 'note', 'This app or its hub offers no level that asks less.'));
    const p = this.#pending;
    if (p && p.ag === agent.ag && p.kind === 'level') sec.append(this.#confirmLevel(agent, p.level));

    // ── actions ──
    if (this.#model.actions.length) {
      const limit = (this.#model.allowMs ?? 0) > 0 ? ' or, where you chose a time limit, until that time' : '';
      sec.append(this.#heading('Actions'), kit.el('p', 'note', `A rule you set here covers that action with any arguments, until this agent disconnects${limit}.`));
      if (agent.hub === null) sec.append(kit.el('p', 'note', 'This hub did not say which actions it asks about, so each is shown as asking.'));
      const list = kit.el('ul', 'acts');
      for (const a of this.#model.actions) list.append(this.#action(agent, a));
      sec.append(list);
    }

    // ── scopes ──
    if (agent.scopes.length) {
      sec.append(this.#heading('What it may do'));
      const list = kit.el('ul', 'scopes');
      for (const s of agent.scopes) {
        const li = kit.el('li');
        const sw = kit.button('', 'sw', () => {
          // Switching off always applies. Switching back on lets the agent do more.
          if (!s.on && !this.#mayLoosen()) return;
          this.#apply(() => this.#hooks.setScope(agent.ag, s.scope, !s.on));
        });
        sw.setAttribute('role', 'switch');
        sw.setAttribute('aria-checked', String(s.on));
        sw.setAttribute('data-k', `scope:${agent.ag}:${s.scope}`);
        sw.append(kit.el('span', 'tr'), kit.el('span', 'sk', s.scope), kit.el('span', 'sd', SCOPE_MEANING[s.scope] ?? s.scope));
        li.append(sw);
        list.append(li);
      }
      sec.append(list);
    }
    return sec;
  }

  #action(agent: PanelAgent, a: PanelAction): HTMLElement {
    const kit = this.#kit;
    const li = kit.el('li', 'act');
    const row = kit.el('div', 'arow');
    row.append(kit.el('span', 'an', kit.show(a.name, 80)), kit.el('span', `risk ${a.risk}`, a.risk));
    li.append(row);
    if (agent.added?.includes(a.name)) li.append(kit.el('p', 'why late', 'The page added this action after the agent connected.'));
    // The stricter of the app's decision and the hub's is what the request meets.
    if (baseOf(a, agent) === 'deny') {
      row.append(kit.el('span', 'blocked', a.base === 'deny' ? 'Blocked by app' : 'Blocked by hub'));
      return li;
    }
    const hubAsks = a.base === 'allow' && hubOf(agent, a.name) === 'confirm';
    const st = standing(a, agent);
    const now: Decision = st.outcome === 'run' ? 'allow' : st.outcome === 'prompt' ? 'confirm' : 'deny';
    const rule = own(agent.rules, a.name);
    const mayAllow = this.#mayAllow(a, agent);
    const seg = kit.el('span', 'seg');
    seg.setAttribute('role', 'group');
    seg.setAttribute('aria-label', `${kit.show(a.name, 80)}: what happens when ${agentLabel(agent.name, agent.ag, { lead: true })} calls it`);
    const choices: [Decision, string][] = [
      ['allow', 'Allow'],
      ['confirm', 'Ask'],
      ['deny', 'Block'],
    ];
    for (const [d, label] of choices) {
      const b = kit.button(label, `b-${d}`, () => this.#chooseRule(agent.ag, a, d));
      b.setAttribute('aria-pressed', String(now === d));
      b.setAttribute('data-k', `rule:${agent.ag}:${a.name}:${d}`);
      if (d === 'allow' && !mayAllow) {
        b.setAttribute('aria-disabled', 'true');
        b.title = 'Not available for this action here';
      }
      seg.append(b);
    }
    row.append(seg);

    // Why it stands as it does: the person's rule, an approval the driver remembers, or the
    // level. Reset takes away the first two.
    const sub = kit.el('div', 'asub');
    const remembered = rule === undefined && st.by === 'remembered';
    const until = rule === 'allow' ? own(agent.timed, a.name) : undefined;
    if (rule !== undefined) sub.append(kit.el('span', until === undefined ? 'src' : 'src timed', until === undefined ? 'Your rule' : `Your rule, until ${hhmm(until)}`));
    else if (remembered) sub.append(kit.el('span', 'src', agent.hub === null ? 'You approved it earlier. The hub may still ask' : 'You approved it earlier'));
    else sub.append(kit.el('span', 'src', 'Follows the level'));
    if (hubAsks && agent.hub !== null) sub.append(kit.el('span', 'src', 'The hub asks about it'));
    if (rule !== undefined || remembered) {
      const reset = kit.button('Reset', 'link', () => this.#chooseRule(agent.ag, a, null));
      reset.setAttribute('aria-label', `Reset ${kit.show(a.name, 80)} to follow the level`);
      reset.setAttribute('data-k', `rule:${agent.ag}:${a.name}:reset`);
      sub.append(reset);
    }
    li.append(sub);
    if (!mayAllow) {
      const need = a.risk === 'dangerous' ? LEVEL_LABEL.bypass : LEVEL_LABEL.auto;
      const who = a.base === 'confirm' ? 'the app asks about this action' : agent.hub === null ? 'the hub may ask about this action' : 'the hub asks about this action';
      li.append(kit.el('p', 'why', `Allow is off: ${who}, and only the ${need} level could waive that. This app or its hub does not offer it.`));
    }
    const p = this.#pending;
    if (p && p.ag === agent.ag && p.kind !== 'level' && p.action === a.name) {
      if (p.kind === 'rule') li.append(this.#confirmRule(agent, a));
      else if (p.kind === 'reset') li.append(this.#confirmReset(agent, a));
    }
    return li;
  }

  // ── choosing ──

  /**
   * Every click that can make an action run without asking takes the confirm step, armed
   * after a delay: there is no exception, so no single click loosens anything. That is the
   * levels `auto` and `bypass` above the present one, any level under which an action that
   * asks now would stop asking (`ask` after `strict`), the rule `allow`, and a reset after
   * which the action runs unasked. Everything else applies at once.
   */
  #chooseLevel(ag: string, level: Level): void {
    const agent = this.#agent(ag);
    if (!agent || !agent.offered.includes(level)) return;
    if (level === agent.level) {
      if (this.#pending) {
        this.#drop();
        this.#redraw();
      }
      return;
    }
    const up = rankOf(level) > rankOf(agent.level);
    if ((up && (level === 'auto' || level === 'bypass')) || stopsAsking(this.#model, agent, { level }).length > 0) {
      if (!this.#mayLoosen()) return;
      this.#ask({ ag, kind: 'level', level });
      return;
    }
    this.#drop();
    this.#apply(() => this.#hooks.setLevel(ag, level));
  }

  #chooseRule(ag: string, a: PanelAction, d: Decision | null): void {
    const agent = this.#agent(ag);
    if (!agent || baseOf(a, agent) === 'deny') return;
    const now = standing(a, agent).outcome;
    if (d === 'allow') {
      // A rule that ends by itself can be set again, for longer; one without a limit is all there is.
      if (!this.#mayAllow(a, agent) || this.#allowedForGood(agent, a.name)) return;
      // Whatever it waives today, the rule lets the action run unasked from here on, also
      // under a stricter level: always confirmed.
      if (!this.#mayLoosen()) return;
      this.#ask({ ag, kind: 'rule', action: a.name, timed: false });
      return;
    }
    // Reset takes the person's rule away, and an approval the driver remembers. Where the
    // action then runs without asking (their own Ask or Block was all that held it), that is
    // a change like Allow.
    if (d === null && now !== 'run' && standing(a, agent, { rule: null, forget: true }).outcome === 'run') {
      if (!this.#mayLoosen()) return;
      this.#ask({ ag, kind: 'reset', action: a.name });
      return;
    }
    // Ask, Block, and a reset after which the action asks. Lifting a Block lets the agent do
    // more, so it waits for the list to settle; the rest applies at once.
    if (d !== 'deny' && now === 'blocked' && !this.#mayLoosen()) return;
    this.#drop();
    this.#apply(() => this.#hooks.setRule(ag, a.name, d));
  }

  // ── the confirm step ──

  #confirmBox(title: string, lines: (string | string[] | HTMLElement)[], action: string, apply: () => void): HTMLElement {
    const kit = this.#kit;
    const box = kit.el('div', 'confirm');
    box.setAttribute('role', 'group');
    box.setAttribute('aria-label', title);
    box.append(kit.el('p', 'ct', title));
    if (this.#model.unverified) box.append(kit.el('p', 'warn', UNVERIFIED_HUB));
    for (const l of lines) {
      if (typeof l === 'string') box.append(kit.el('p', undefined, l));
      else if (!Array.isArray(l)) box.append(l);
      else {
        const ul = kit.el('ul', 'cl');
        for (const x of l) ul.append(kit.el('li', undefined, x));
        box.append(ul);
      }
    }
    const row = kit.el('div', 'cb');
    // When this box goes, what was below it comes under the pointer: `settle` keeps the
    // second half of a double click from landing on a control that lets the agent do more.
    const cancel = kit.button('Cancel', 'sm', () => {
      this.#drop();
      this.settle();
      this.#redraw();
    });
    cancel.setAttribute('data-k', 'confirm:cancel');
    const go = kit.button(action, 'primary sm', () => {
      if (kit.now() < this.#armedAt || !kit.sound()) return;
      const p = this.#pending;
      this.#drop();
      this.settle();
      if (p && this.#stillPending(p)) apply();
      else this.#redraw();
    });
    go.setAttribute('data-k', 'confirm:go');
    this.#confirmBtn = go;
    row.append(cancel, go);
    box.append(row);
    return box;
  }

  #confirmLevel(agent: PanelAgent, level: Level): HTMLElement {
    const kit = this.#kit;
    const name = agentLabel(agent.name, agent.ag);
    // Every action that asks now and would not: also those only the hub asks about.
    const stops = stopsAsking(this.#model, agent, { level }).map((n) => kit.show(n, 80));
    const lines: (string | string[])[] = [];
    if (stops.length) {
      lines.push(`${name} will then run ${stops.length === 1 ? 'this action' : 'these actions'} without asking you, with any arguments:`, stops);
    } else lines.push(`No action of this app asks you about ${name} right now, so nothing changes at once.`);
    lines.push(
      level === 'auto'
        ? 'Actions marked dangerous still ask. Actions the app or the hub blocks stay blocked, and your own Ask and Block rules stay.'
        : level === 'bypass'
          ? 'This includes actions marked dangerous. Actions the app or the hub blocks stay blocked, and your own Ask and Block rules stay.'
          : 'Actions the app or the hub wants confirmed still ask, and your own Ask and Block rules stay.',
      'It lasts until this agent disconnects or you change it here.',
    );
    return this.#confirmBox(`Set ${name} to ${LEVEL_LABEL[level]}?`, lines, `Set to ${LEVEL_LABEL[level]}`, () => this.#apply(() => this.#hooks.setLevel(agent.ag, level)));
  }

  #confirmRule(agent: PanelAgent, a: PanelAction): HTMLElement {
    const kit = this.#kit;
    const name = agentLabel(agent.name, agent.ag);
    const action = kit.show(a.name, 80);
    const lines: (string | HTMLElement)[] = [`${name} will then run ${action} without asking you, with any arguments${a.risk === 'safe' ? '' : `. The app marks this action ${a.risk}`}.`];
    if (a.base === 'allow' && hubOf(agent, a.name) === 'confirm') lines.push(agent.hub === null ? 'The hub may want this action confirmed. This rule answers that for you from now on.' : 'The hub wants this action confirmed. This rule answers that for you from now on.');
    // Where the app has a time limit, the person chooses: for that long, or until the agent
    // disconnects. Choosing draws the step again, and its button waits again.
    const allowMs = this.#model.allowMs ?? 0;
    const p = this.#pending;
    const timed = allowMs > 0 && p !== null && p.kind === 'rule' && p.timed;
    if (allowMs > 0) {
      lines.push(
        durationChoice(kit, allowMs, timed, (t) => {
          const cur = this.#pending;
          if (!cur || cur.kind !== 'rule' || cur.timed === t) return;
          // The longer of the two lets the agent do more: like every such click.
          if (!t && !this.#mayLoosen()) return;
          this.#pending = { ...cur, timed: t };
          this.settle();
          this.#redraw();
        }).el,
      );
    }
    lines.push(timed ? `After ${span(allowMs)} it asks again. Until then the rule holds whatever the level, unless you change it here or this agent disconnects.` : 'It lasts until this agent disconnects or you change it here, whatever the level.');
    return this.#confirmBox(timed ? `Allow ${action} for ${span(allowMs)}?` : `Always allow ${action}?`, lines, timed ? `Allow for ${span(allowMs)}` : 'Always allow', () =>
      this.#apply(() => (timed ? this.#hooks.setRule(agent.ag, a.name, 'allow', allowMs) : this.#hooks.setRule(agent.ag, a.name, 'allow'))),
    );
  }

  /** Reset, where the action would then run without asking: the person's own Ask or Block is all that holds it. */
  #confirmReset(agent: PanelAgent, a: PanelAction): HTMLElement {
    const kit = this.#kit;
    const name = agentLabel(agent.name, agent.ag);
    const action = kit.show(a.name, 80);
    const after = standing(a, agent, { rule: null, forget: true });
    const lines = [
      `Your rule for ${action} goes. ${name} will then run it without asking you, with any arguments: ${after.by === 'level' ? `the ${LEVEL_LABEL[agent.level]} level lets it` : 'nothing else asks about it'}${a.risk === 'safe' ? '' : `. The app marks this action ${a.risk}`}.`,
      'It lasts until this agent disconnects or you change it here.',
    ];
    return this.#confirmBox(`Reset ${action}?`, lines, 'Reset', () => this.#apply(() => this.#hooks.setRule(agent.ag, a.name, null)));
  }
}

// ───────────────────────────── the Activity tab ─────────────────────────────

/** The undo of one entry of the activity log. The driver changes `state` in place. */
export interface UndoMark {
  /** The surface's own number for it: what the control names. */
  key: number;
  /** When the window ends, in epoch milliseconds. The driver judges it when the control is pressed. */
  until: number;
  /** `open`: it can be undone. `running`: the app is undoing it. Then `done` or `failed`; `over`: the time passed unused. */
  state: 'open' | 'running' | 'done' | 'failed' | 'over';
}

/** The person can still undo this entry, or its undo is running. */
export function undoLive(e: ActivityEntry): boolean {
  return e.undo !== undefined && (e.undo.state === 'open' || e.undo.state === 'running');
}

/**
 * One line of the activity log. It holds a time, the agent's name, a method or action name
 * and an outcome: never arguments, results or page text.
 */
export interface ActivityEntry {
  /** Epoch milliseconds of the latest occurrence. */
  t: number;
  /** The agent's display name. */
  agent: string;
  /** The agent's session id: two agents with one name are two agents here too. */
  ag: string;
  /** A protocol method, the name of a declared action, or what the person changed. */
  what: string;
  /** `ok`, an error code, or empty for a change the person made. */
  outcome: string;
  /** For an action that ran: who let it. The person on a prompt, the level, a rule, or an earlier approval. */
  by?: 'person' | 'level' | 'rule' | 'remembered';
  /** The person did this in the panel (a level, a rule, a scope switch). */
  you?: boolean;
  /** The page did this: it added or removed actions. `agent` and `ag` are empty. */
  page?: boolean;
  /** The person may take back what this action did. Such an entry stands for one call and is never counted together with another. */
  undo?: UndoMark;
  /** How many times in a row. */
  n: number;
}

export const ACTIVITY_MAX = 50;

const BY_TEXT: Record<NonNullable<ActivityEntry['by']>, string> = {
  person: 'you approved',
  level: 'allowed by the level',
  rule: 'allowed by your rule',
  remembered: 'approved earlier',
};

function clock(t: number): string {
  const d = new Date(t);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
}

export class ActivityTab implements PanelTab {
  readonly id = 'activity';
  readonly label = 'Activity';
  #kit: PanelKit;
  #hooks: Pick<PanelHooks, 'undo'>;
  #entries: readonly ActivityEntry[] = [];
  /**
   * What can still be undone, above the rest of the log and oldest first. An agent that goes on
   * sending commands redraws the log all the time; these lines are kept as they are and where
   * they are, so that it can neither move an Undo button from under the pointer nor take the
   * person's click away by having the button drawn anew.
   */
  #box: HTMLElement | null = null;
  #list: HTMLElement | null = null;
  #rest: HTMLElement | null = null;
  /** The lines in `#list` by key, each with the time from which its button takes a click. */
  #rows = new Map<number, { li: HTMLElement; btn: HTMLButtonElement; at: number }>();

  constructor(kit: PanelKit, hooks: Pick<PanelHooks, 'undo'>) {
    this.#kit = kit;
    this.#hooks = hooks;
  }

  hidden(): void {
    this.#box = this.#list = this.#rest = null;
    this.#rows.clear();
  }

  /** The buttons moved, or what was over them went: none takes a click that was on its way to something else. */
  settle(): void {
    const at = this.#kit.now() + this.#kit.armMs;
    for (const r of this.#rows.values()) r.at = at;
  }

  rearm(): void {
    this.settle();
  }

  /** The log, newest last, at most ACTIVITY_MAX entries. */
  update(entries: readonly ActivityEntry[]): void {
    this.#entries = entries;
  }

  render(body: HTMLElement): void {
    const kit = this.#kit;
    const scroll = body.scrollTop;
    if (!this.#box || !this.#rest || this.#rest.parentNode !== body) {
      this.#rows.clear();
      this.#box = kit.el('div', 'undos');
      this.#list = kit.el('ul', 'log');
      this.#box.append(kit.el('h4', undefined, 'You can still undo'), this.#list);
      this.#rest = kit.el('div');
      body.replaceChildren(this.#rest);
    }
    this.#undos();
    const rest = this.#rest;
    rest.replaceChildren();
    if (!this.#entries.length) {
      rest.append(kit.el('p', 'empty', 'Nothing yet. Commands from AI agents show up here.'));
      return;
    }
    rest.append(kit.el('p', 'note', `The last ${ACTIVITY_MAX} commands, newest first. Arguments and page content are not kept here.`));
    const list = kit.el('ul', 'log');
    for (let i = this.#entries.length - 1; i >= 0; i--) {
      const e = this.#entries[i]!;
      if (!undoLive(e)) list.append(this.#line(e));
    }
    rest.append(list);
    body.scrollTop = scroll;
  }

  /** Bring the lines that carry an Undo button up to date, touching only those that changed. */
  #undos(): void {
    const kit = this.#kit;
    const live = this.#entries.filter(undoLive);
    let moved = false;
    for (const [key, r] of [...this.#rows]) {
      if (live.some((e) => e.undo!.key === key)) continue;
      r.li.remove();
      this.#rows.delete(key);
      moved = true;
    }
    if (moved) this.settle();
    for (const e of live) {
      const { key, until } = e.undo!;
      let r = this.#rows.get(key);
      if (!r) {
        const li = this.#line(e);
        const btn = kit.button('Undo', 'sm', () => {
          const row = this.#rows.get(key);
          if (row && kit.now() >= row.at) this.#hooks.undo(key);
        });
        btn.setAttribute('data-k', `undo:${key}`);
        btn.setAttribute('aria-label', `Undo ${kit.show(e.what, 80)}`);
        li.insertBefore(btn, li.querySelector('.la'));
        li.append(kit.el('span', 'lb', `until ${clock(until)}`));
        this.#list!.append(li);
        r = { li, btn, at: kit.now() + kit.armMs };
        this.#rows.set(key, r);
      }
      const running = e.undo!.state === 'running';
      r.btn.textContent = running ? 'Undoing…' : 'Undo';
      if (running) r.btn.setAttribute('aria-disabled', 'true');
    }
    // There only while there is something to undo.
    if (!live.length) this.#box!.remove();
    else if (!this.#box!.parentNode) this.#rest!.before(this.#box!);
  }

  #line(e: ActivityEntry): HTMLElement {
    const kit = this.#kit;
    const li = kit.el('li', e.you ? 'you' : '');
    const time = kit.el('time', 'lt', clock(e.t));
    const what = kit.el('span', 'lw', `${kit.show(e.what, e.page ? 500 : 80)}${e.n > 1 ? ` ×${e.n}` : ''}`);
    // The name in quotation marks with the session id, as wherever the overlay names an agent.
    const name = agentLabel(e.agent, e.ag, { max: 40 });
    const who = kit.el('span', 'la', e.page ? 'This page' : e.you ? `You, for ${name}` : name);
    li.append(time, what);
    // A request that waits has not failed: nothing ran, and it is in the waiting list.
    if (e.outcome === 'E_WAITING') li.append(kit.el('span', 'lo wait', 'waiting'));
    else if (e.outcome) li.append(kit.el('span', `lo ${e.outcome === 'ok' ? 'ok' : 'err'}`, e.outcome === 'ok' ? 'ok' : kit.show(e.outcome, 24)));
    li.append(who);
    if (e.by) li.append(kit.el('span', 'lb', BY_TEXT[e.by]));
    if (e.undo?.state === 'done') li.append(kit.el('span', 'lb', 'you undid it'));
    else if (e.undo?.state === 'failed') li.append(kit.el('span', 'lb', 'could not be undone'));
    return li;
  }
}

// ───────────────────────────── shared text and styles ─────────────────────────────

export const SCOPE_MEANING: Record<Scope, string> = {
  observe: 'See what is on this page',
  act: "Use this app's own actions",
  ui: 'Click, type and scroll for you',
  cursor: 'Show its pointer on screen',
  show: 'Show messages and panels',
  nav: 'Open other pages of this app',
  chat: 'Send you chat messages and read what you type to it',
};

export const PANEL_CSS = `
.pill .open{flex:0 1 auto;min-width:0;display:flex;justify-content:flex-start;gap:10px;height:30px;padding:0 9px 0 8px;margin:0 0 0 -8px;border-radius:999px;background:transparent;font:inherit;color:inherit}
.pill .open:hover,.pill .open[aria-expanded="true"]{background:var(--r-soft)}
.pill .open .car{flex:none;width:7px;height:7px;margin:0 1px 3px 0;border:solid var(--r-muted);border-width:0 0 2px 2px;transform:rotate(135deg);transition:transform .15s}
.pill .open[aria-expanded="true"] .car{margin:3px 1px 0 0;transform:rotate(-45deg)}
.pill .lvl,.pill .rul{flex:none;padding:1px 7px;border-radius:999px;font-size:11px;font-weight:700;line-height:17px;background:var(--r-soft);color:var(--r-muted)}
.pill .lvl.auto,.pill .rul.auto{background:rgba(217,119,6,.16);color:var(--r-warn)}
.pill .lvl.bypass,.pill .rul.bypass{background:rgba(220,38,38,.14);color:var(--r-danger)}
.pill.lv-auto .dot{background:var(--r-warn);animation-name:r-pulse-a}
.pill.lv-bypass .dot{background:var(--r-danger);animation-name:r-pulse-b}
.backdrop.beside{padding-right:calc(min(400px,100vw - 32px) + 80px)}
@media (max-width:860px){.backdrop.beside{padding-right:16px}.panel.under{z-index:1}}
.panel{position:fixed;z-index:3;right:16px;bottom:104px;display:flex;flex-direction:column;width:min(400px,calc(100vw - 32px));height:min(620px,calc(100vh - 128px));overflow:hidden;border-radius:16px;
background:var(--r-card);color:var(--r-fg);border:1px solid var(--r-line);box-shadow:var(--r-shadow);pointer-events:auto}
.panel .tabs{flex:none;display:flex;align-items:flex-end;gap:6px;padding:8px 8px 0 10px;border-bottom:1px solid var(--r-line)}
.panel .tablist{display:flex;gap:2px}
.panel .tab{height:32px;padding:0 12px;border-radius:9px 9px 0 0;background:transparent;color:var(--r-muted)}
.panel .tab:hover{background:var(--r-soft)}
.panel .tab[aria-selected="true"]{color:var(--r-fg);box-shadow:inset 0 -2px 0 var(--r-accent)}
.panel .tb{padding:0 6px;border-radius:999px;background:var(--r-accent);color:#fff;font-size:10.5px;line-height:16px}
.panel .x{margin:0 0 4px auto;width:28px;height:28px;padding:0;background:transparent;color:var(--r-muted);font-size:17px;font-weight:400}
.panel .x:hover{background:var(--r-soft)}
.panel .pbody{flex:1 1 auto;min-height:0;overflow:auto;overscroll-behavior:contain;padding:12px 14px 14px}
.panel ul{list-style:none;margin:0;padding:0}
.panel p{margin:0}
.panel h3{margin:0;font-size:14px;line-height:1.3;font-weight:680;overflow-wrap:anywhere}
.panel h4{margin:14px 0 6px;font-size:11px;line-height:1.3;font-weight:700;letter-spacing:.05em;text-transform:uppercase;color:var(--r-muted)}
.panel .agent+.agent{margin-top:16px;padding-top:14px;border-top:1px solid var(--r-line)}
.panel .ahead{display:flex;align-items:center;gap:8px}
.panel .ahead h3{flex:1 1 auto;min-width:0}
.panel .flag{flex:none;padding:1px 7px;border-radius:999px;font-size:11px;font-weight:700;line-height:17px;background:rgba(220,38,38,.14);color:var(--r-danger)}
.panel button.sm{flex:none;height:26px;padding:0 11px;font-size:12px}
.panel .opts{display:grid;gap:3px}
.panel .opt{display:grid;grid-template-columns:16px 1fr;column-gap:9px;justify-content:stretch;align-items:start;height:auto;padding:7px 10px;border-radius:10px;background:transparent;text-align:left;font-weight:400;line-height:1.35;user-select:none}
.panel .opt:hover,.panel .opt[aria-checked="true"]{background:var(--r-soft)}
.panel .opt:active{transform:none}
.panel .opt .mk{width:14px;height:14px;margin-top:2px;border-radius:50%;border:2px solid var(--r-muted)}
.panel .opt[aria-checked="true"] .mk{border-color:var(--r-accent);background:var(--r-accent);box-shadow:inset 0 0 0 2.5px var(--r-card)}
.panel .opt .ol{font-size:13px;font-weight:650}
.panel .opt.l-auto .ol{color:var(--r-warn)}
.panel .opt.l-bypass .ol{color:var(--r-danger)}
.panel .opt .od{grid-column:2;color:var(--r-muted);font-size:12px}
.panel .note{margin:0 0 6px;color:var(--r-muted);font-size:12px}
.panel .act{padding:7px 0;border-top:1px solid var(--r-line)}
.panel .act:first-child{border-top:0}
.panel .arow{display:flex;align-items:center;gap:8px}
.panel .an{flex:1 1 auto;min-width:0;font:600 12.5px/1.4 monospace;overflow-wrap:anywhere}
.panel .risk{flex:none;padding:1px 7px;border-radius:999px;font:700 10px/16px system-ui,sans-serif;text-transform:uppercase;letter-spacing:.04em;background:var(--r-soft);color:var(--r-muted)}
.panel .risk.sensitive{background:rgba(217,119,6,.15);color:var(--r-warn)}
.panel .risk.dangerous{background:rgba(220,38,38,.14);color:var(--r-danger)}
.panel .seg{flex:none;display:inline-flex;gap:2px;padding:2px;border-radius:9px;background:var(--r-soft)}
.panel .seg button{height:24px;padding:0 9px;border-radius:7px;background:transparent;font-size:12px;color:var(--r-muted)}
.panel .seg button:hover{color:var(--r-fg)}
.panel .seg button[aria-pressed="true"]{background:var(--r-card);color:var(--r-fg);box-shadow:0 1px 2px rgba(0,0,0,.2)}
.panel .seg button.b-allow[aria-pressed="true"]{color:var(--r-ok)}
.panel .seg button.b-deny[aria-pressed="true"]{color:var(--r-danger)}
.panel .seg button[aria-disabled="true"],.panel .seg button[aria-disabled="true"]:hover{opacity:.45;cursor:not-allowed;color:var(--r-muted);transform:none}
.panel .blocked{flex:none;color:var(--r-danger);font-size:12px;font-weight:650}
.panel .asub{display:flex;flex-wrap:wrap;align-items:center;gap:2px 8px;margin-top:2px;color:var(--r-muted);font-size:11.5px}
.panel .link{height:auto;padding:1px 2px;border-radius:4px;background:transparent;color:var(--r-accent);font-size:11.5px}
.panel .link:hover{background:transparent;text-decoration:underline}
.panel .why{margin-top:2px;color:var(--r-muted);font-size:11.5px}
.panel .sw{display:grid;grid-template-columns:30px auto 1fr;column-gap:10px;justify-content:stretch;align-items:center;width:100%;height:auto;padding:5px 6px;border-radius:9px;background:transparent;text-align:left;font-weight:400}
.panel .sw:hover{background:var(--r-soft)}
.panel .sw:active{transform:none}
.panel .sw .tr{position:relative;width:30px;height:18px;border-radius:999px;background:var(--r-soft-h);box-shadow:inset 0 0 0 1px var(--r-line);transition:background .15s}
.panel .sw .tr::after{content:"";position:absolute;left:2px;top:2px;width:14px;height:14px;border-radius:50%;background:#fff;box-shadow:0 1px 2px rgba(0,0,0,.3);transition:transform .15s}
.panel .sw[aria-checked="true"] .tr{background:var(--r-ok)}
.panel .sw[aria-checked="true"] .tr::after{transform:translateX(12px)}
.panel .sw .sk{min-width:52px;font:600 12px/1.3 monospace}
.panel .sw .sd{color:var(--r-muted);font-size:12px;line-height:1.3}
.panel .confirm{margin:8px 0 2px;padding:10px 12px;border-radius:12px;border:1px solid var(--r-line);background:var(--r-soft)}
.panel .confirm p{margin:0 0 6px;font-size:12.5px;overflow-wrap:anywhere}
.panel .confirm .ct{font-size:13px;font-weight:680}
.panel .confirm .warn{padding:6px 9px;border-radius:8px;background:rgba(220,38,38,.12);color:var(--r-danger);font-weight:600}
.panel .confirm .cl{max-height:92px;overflow:auto;margin:0 0 6px;padding:4px 9px;border-radius:8px;background:var(--r-card);font:12px/1.5 monospace;overflow-wrap:anywhere}
.panel .confirm .cb{display:flex;justify-content:flex-end;gap:8px;margin-top:8px}
.panel .empty{margin:6px 0;color:var(--r-muted)}
.panel .aside{flex:none;margin:8px 10px 0}
.panel .waiting{margin:0 0 14px;padding:0 0 12px;border-bottom:1px solid var(--r-line)}
.panel .waiting h4{margin-top:2px;color:var(--r-warn)}
.panel .wait{padding:8px 0;border-top:1px solid var(--r-line)}
.panel .wait:first-child{border-top:0}
.panel .wrow{display:flex;flex-wrap:wrap;align-items:center;gap:4px 8px}
.panel .wn{font-weight:650;overflow-wrap:anywhere}
.panel .ww{color:var(--r-muted)}
.panel .wrow .an{flex:0 1 auto}
.panel .wsub{margin-top:2px;color:var(--r-muted);font-size:12px;overflow-wrap:anywhere}
.panel .wait.ok .wsub{color:var(--r-ok);font-weight:600}
.panel .wb{display:flex;justify-content:flex-end;gap:8px;margin-top:6px}
.panel .src.timed{color:var(--r-warn);font-weight:600}
.panel .log .lo.wait{color:var(--r-warn)}
.dur{display:grid;gap:3px;margin:0 0 8px}
.dur .du{display:grid;grid-template-columns:16px 1fr;column-gap:9px;justify-content:stretch;align-items:start;height:auto;padding:6px 9px;border-radius:9px;background:transparent;text-align:left;font-weight:400;line-height:1.35}
.dur .du:hover,.dur .du[aria-checked="true"]{background:var(--r-card)}
.dur .du:active{transform:none}
.dur .mk{width:14px;height:14px;margin-top:2px;border-radius:50%;border:2px solid var(--r-muted)}
.dur .du[aria-checked="true"] .mk{border-color:var(--r-accent);background:var(--r-accent);box-shadow:inset 0 0 0 2.5px var(--r-card)}
.dur .dl{font-size:12.5px}
.panel .log li{display:flex;flex-wrap:wrap;align-items:baseline;gap:2px 8px;padding:6px 0;border-top:1px solid var(--r-line);font-size:12px}
.panel .log li:first-child{border-top:0}
.panel .log .lt{flex:none;color:var(--r-muted);font-variant-numeric:tabular-nums}
.panel .log .lw{flex:1 1 auto;min-width:0;font:600 12px/1.4 monospace;overflow-wrap:anywhere}
.panel .undos{margin:0 0 12px;padding:0 0 10px;border-bottom:1px solid var(--r-line)}
.panel .undos h4{margin-top:2px}
.panel .log button[aria-disabled="true"]{opacity:.55;cursor:default}
.panel .log .you .lw{font:600 12px/1.4 system-ui,sans-serif}
.panel .log .lo{flex:none;font-weight:700}
.panel .log .lo.ok{color:var(--r-ok)}
.panel .log .lo.err{color:var(--r-danger)}
.panel .log .la{flex:1 1 100%;color:var(--r-muted);overflow-wrap:anywhere}
.panel .log .la+.lb{flex:1 1 100%;margin-top:-2px}
.panel .log .lb{color:var(--r-muted);font-style:italic}
`;
