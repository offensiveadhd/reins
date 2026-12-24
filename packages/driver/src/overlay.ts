/**
 * The driver's own UI: one host element on <html>, marked `data-reins="ignore"`, with a
 * closed shadow root holding the cursor, the control indicator, consent prompts, toasts
 * and highlights.
 *
 * Built for a strict CSP (`style-src 'self'`): styles come from a constructable
 * stylesheet, and positions are set through the CSSOM (`style.setProperty`), never
 * through a `style` attribute. Every dynamic string is inserted with `textContent`, and
 * every string an agent or the hub wrote is passed through `visible` first.
 *
 * What the page's own stylesheet can do to it is kept small. The stylesheet reads no custom
 * property and names no font family a page could define (`sealCss`), the host pins the
 * properties `all` leaves alone, and where the browser has the Popover API the host is shown
 * in the top layer, last, where no page content paints over it. `check()` says whether the
 * overlay can be relied on right now; while it cannot, no control that lets an agent do more
 * takes a click.
 *
 * Controls act on the person's input only: a real event, natively trusted, being dispatched
 * to the control itself (`primordials.ts`). An agent has no such event to give, and a script
 * in the page cannot forge one or hand a borrowed one to the overlay's listeners. That is the
 * whole of it: script that runs in the page's own JavaScript realm can defeat the overlay in
 * other ways, whichever loaded first, and is outside what this defends (docs/SECURITY.md).
 *
 * Keys are the person's input too, and often not meant for the overlay: a prompt takes the
 * focus while they type. No key answers a card unless the person plainly means the card
 * (`#next`). And no wait in here relies on a timer firing: every one is a time, compared with
 * the clock when a click, a key or a request arrives (`#sweep`).
 * The panel the indicator opens is in `panel.ts`.
 */
import { COLOR_PATTERN, LEVELS, ReinsError } from '@reins/core';
import type { Borrowed, Level, Preview, Risk, Scope, ToastKind } from '@reins/core';
import type { CursorView } from './motion.js';
import { CHAT_CSS, ChatTab } from './chat.js';
import type { ChatHooks, ChatModel } from './chat.js';
import { ActivityTab, LEVEL_LABEL, PANEL_CSS, PANEL_ID, Panel, PermissionsTab, SCOPE_MEANING, durationChoice } from './panel.js';
import type { ActivityEntry, PanelHooks, PanelKit, PanelModel, PanelTab, TabHandle } from './panel.js';
import { attachShadow, cancelEvery, cancelLater, createElement, createElementNS, createTextNode, every, isTrusted, later, listen, prevent, stop, tick, trustedAt, unlisten } from './primordials.js';
import type { Timer } from './primordials.js';
import { sealCss } from './style.js';
import { agentLabel, hhmm, quoted, span, truncate, visible, visibleLines } from './text.js';

export { SCOPE_MEANING } from './panel.js';
export { agentLabel, visible } from './text.js';
export type { AgentLabelOptions } from './text.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const HTML_NS = 'http://www.w3.org/1999/xhtml';

/**
 * Test hook: the closed shadow root behind a host. Not exported from the package entry
 * point, so a bundle of `index.ts` drops it; the WeakMap itself is module-private and
 * unreachable from page script.
 */
const shadows = new WeakMap<Element, ShadowRoot>();
export function shadowOf(host: Element): ShadowRoot | undefined {
  return shadows.get(host);
}

/**
 * Test hook, like `shadowOf`: whether the overlay behind a host can be relied on right now
 * (`Overlay.check`), and why not. `scripts/browser-check.mjs` asks a real browser this way.
 */
const checks = new WeakMap<Element, () => string>();
export function soundOf(host: Element): string | undefined {
  return checks.get(host)?.();
}

/**
 * Allow ignores activation for this long after a card appears (or moves). So does the confirm
 * button of every step that lets an agent do more without asking: "Always allow" on a card,
 * and the confirm step in the panel.
 */
export const ALLOW_ARM_MS = 500;


/**
 * The source of the overlay's styles. `var(--r-name)` stands for a theme colour and never
 * reaches the browser: `sealCss` (style.ts) writes the values in. No rule here declares a
 * custom property or names a font family other than a generic one.
 *
 * `all: initial` leaves `direction` and `unicode-bidi` alone, so the host pins them. Every
 * surface the person reads is opaque: nothing the page paints underneath shows through.
 *
 * The indicator, the panel and a consent card keep clear of each other, shadows included:
 * the visibility observer (`#watch`) takes a shadow that is painted over what it watches for
 * a cover, as it takes anything else. Hence the gaps: the panel sits 46 px above the
 * indicator, a card ends 72 px above the bottom edge (the indicator has only a tight shadow
 * while one is up) and, with the panel open on a wide screen, 64 px to the left of it. A
 * follow-up notice sits 14 px above the indicator with a tight shadow of its own, and inside
 * the panel while that is open. None of them is animated in, for the same reason: while an
 * element fades or slides, the observer reports it as not visible.
 */
const CSS = `
:host{all:initial!important;position:fixed!important;inset:0!important;z-index:2147483647!important;pointer-events:none!important;display:block!important;
direction:ltr!important;unicode-bidi:isolate!important;
font:13px/1.45 system-ui,sans-serif!important;color:var(--r-fg)!important;-webkit-font-smoothing:antialiased!important}
:host::backdrop{display:none!important}
:host::before{content:none!important;display:none!important}
:host::after{content:none!important;display:none!important}
:host::marker{content:none!important}
:host::first-line{color:var(--r-fg)!important;background:none!important;font:13px/1.45 system-ui,sans-serif!important;text-decoration:none!important;text-shadow:none!important}
:host::first-letter{color:var(--r-fg)!important;background:none!important;font:13px/1.45 system-ui,sans-serif!important;text-decoration:none!important;text-shadow:none!important;float:none!important;margin:0!important;padding:0!important;border:0!important}
*::selection{color:#fff!important;background-color:#3b5bdb!important;text-shadow:none!important;text-decoration:none!important}
*::target-text{color:#16161d!important;background-color:#ffe066!important;text-shadow:none!important;text-decoration:none!important}
*::search-text{color:#16161d!important;background-color:#ffe066!important;text-shadow:none!important;text-decoration:none!important}
*::spelling-error{color:currentColor!important;background-color:transparent!important;text-shadow:none!important}
*::grammar-error{color:currentColor!important;background-color:transparent!important;text-shadow:none!important}
*,*::before,*::after{box-sizing:border-box}
[hidden]{display:none!important}
button{all:unset;box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;gap:6px;height:30px;padding:0 13px;border-radius:999px;
font:600 12.5px/1 system-ui,sans-serif;cursor:pointer;background:var(--r-soft);color:var(--r-fg);transition:background .15s,transform .1s;user-select:none}
button:hover{background:var(--r-soft-h)}button:active{transform:scale(.97)}
button:focus-visible{outline:2px solid var(--r-accent);outline-offset:2px}
button.primary{background:var(--r-accent);color:#fff}button.primary:hover{background:var(--r-accent-h)}
button.danger{background:var(--r-danger);color:#fff}button.danger:hover{background:var(--r-danger-h)}
.cursor{position:fixed;left:0;top:0;width:0;height:0;opacity:0;transition:opacity .25s ease;will-change:transform}
.cursor.on{opacity:1}
.cursor svg{position:absolute;left:-4px;top:-3px;width:26px;height:26px;overflow:visible;filter:drop-shadow(0 2px 3px rgba(0,0,0,.28))}
.cursor path{fill:#5b5bf6;stroke:#fff;stroke-width:1.6;stroke-linejoin:round}
.chip{position:absolute;left:17px;top:21px;max-width:240px;padding:3px 9px;border-radius:999px;background:#5b5bf6;color:#fff;font-weight:600;font-size:12px;line-height:18px;
white-space:nowrap;overflow:hidden;text-overflow:ellipsis;box-shadow:0 2px 8px rgba(0,0,0,.22)}
.chip:empty{display:none}
.cursor.flip-x .chip{left:auto;right:12px}
.cursor.flip-y .chip{top:auto;bottom:10px}
.ripple{position:fixed;left:0;top:0;width:34px;height:34px;margin:-17px 0 0 -17px;border-radius:50%;border:2px solid #5b5bf6;opacity:0;animation:r-ripple .55s ease-out}
@keyframes r-ripple{0%{transform:scale(.3);opacity:.9}100%{transform:scale(1.5);opacity:0}}
.pill{position:fixed;z-index:3;right:16px;bottom:16px;display:flex;align-items:center;gap:10px;max-width:min(560px,calc(100vw - 32px));padding:5px 5px 5px 13px;border-radius:999px;
background:var(--r-card);border:1px solid var(--r-line);box-shadow:var(--r-shadow);pointer-events:auto}
.pill .dot{flex:none;width:9px;height:9px;border-radius:50%;background:var(--r-ok);box-shadow:0 0 0 0 rgba(22,163,74,.55);animation:r-pulse 2s infinite}
.pill.paused .dot{background:var(--r-warn);animation:none}
.pill .text{min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:var(--r-muted)}
.pill .who{color:var(--r-fg);font-weight:650}
.pill .state{flex:none;font-size:11px;font-weight:700;letter-spacing:.04em;text-transform:uppercase;color:var(--r-warn)}
.pill .flag{flex:none;padding:1px 7px;border-radius:999px;font-size:11px;font-weight:700;line-height:17px;background:rgba(220,38,38,.14);color:var(--r-danger)}
.pill .ctrls{flex:none;display:flex;gap:5px}
.pill .ctrls:empty{display:none}
@keyframes r-pulse{0%{box-shadow:0 0 0 0 rgba(22,163,74,.5)}70%{box-shadow:0 0 0 7px rgba(22,163,74,0)}100%{box-shadow:0 0 0 0 rgba(22,163,74,0)}}
@keyframes r-pulse-a{0%{box-shadow:0 0 0 0 rgba(217,119,6,.5)}70%{box-shadow:0 0 0 7px rgba(217,119,6,0)}100%{box-shadow:0 0 0 0 rgba(217,119,6,0)}}
@keyframes r-pulse-b{0%{box-shadow:0 0 0 0 rgba(220,38,38,.5)}70%{box-shadow:0 0 0 7px rgba(220,38,38,0)}100%{box-shadow:0 0 0 0 rgba(220,38,38,0)}}
.card .held,.panel .held,.card .keys,.card .kept{margin:8px 0 0;padding:8px 12px;border-radius:10px;background:rgba(217,119,6,.15);color:var(--r-warn);font-weight:600;overflow-wrap:anywhere}
.card .kept{margin:0 0 14px;background:var(--r-soft);color:var(--r-fg)}
.card .remember{margin:8px 0 0;color:var(--r-muted);font-size:12px}
.panel .held{flex:none;margin:8px 10px 0}
.backdrop{position:fixed;z-index:2;inset:0;display:flex;align-items:center;justify-content:center;padding:16px 16px 72px;background:rgba(8,8,18,.48);pointer-events:auto}
.backdrop~.pill{box-shadow:0 1px 3px rgba(0,0,0,.3)}
.card{display:flex;flex-direction:column;width:min(440px,100%);max-height:calc(100vh - 88px);overflow:hidden;padding:22px 22px 18px;border-radius:18px;background:var(--r-card);color:var(--r-fg);
border:1px solid var(--r-line);box-shadow:0 30px 80px rgba(0,0,0,.35)}
.card:focus{outline:none}
.card .body{flex:1 1 auto;min-height:0;overflow:auto;overscroll-behavior:contain}
.card .body:focus-visible{outline:2px solid var(--r-accent);outline-offset:2px}
.card .more{margin:8px 0 0;color:var(--r-warn);font-size:12px;font-weight:600}
.card .head{display:flex;gap:12px;align-items:flex-start;margin-bottom:14px}
.card .badge{flex:none;display:flex;align-items:center;justify-content:center;width:38px;height:38px;border-radius:12px;background:var(--r-accent);color:#fff}
.card .badge svg{width:20px;height:20px}
.card h2{margin:0;font-size:16px;line-height:1.3;font-weight:680;overflow-wrap:anywhere;overflow:hidden}
.card .sub{margin:2px 0 0;color:var(--r-muted);font-size:12.5px;overflow-wrap:anywhere;overflow:hidden}
.card .lead{margin:0 0 8px;font-weight:600}
.card ul{list-style:none;margin:0 0 14px;padding:0;display:grid;gap:7px}
.card li{display:flex;gap:9px;align-items:baseline}
.card li .k{flex:none;min-width:58px;padding:1px 7px;border-radius:6px;background:var(--r-soft);font:600 11.5px/18px monospace;text-align:center}
.card .action{margin:0 0 6px;font:650 14px/1.4 monospace;overflow-wrap:anywhere;overflow:hidden}
.card .desc{margin:0 0 12px;color:var(--r-muted);overflow-wrap:anywhere;overflow:hidden}
.card .risk{display:inline-block;margin-left:8px;padding:1px 7px;border-radius:999px;font:700 10.5px/17px system-ui,sans-serif;text-transform:uppercase;letter-spacing:.04em;vertical-align:2px;background:var(--r-soft);color:var(--r-muted)}
.card .risk.sensitive{background:rgba(217,119,6,.15);color:var(--r-warn)}.card .risk.dangerous{background:rgba(220,38,38,.14);color:var(--r-danger)}
.card .warn{margin:0 0 14px;padding:8px 12px;border-radius:10px;background:rgba(220,38,38,.12);color:var(--r-danger);font-weight:600;overflow-wrap:anywhere}
button.primary.wait,button.primary.wait:hover{background:var(--r-soft);color:var(--r-muted);cursor:default;transform:none}
button.wait:not(.primary),button.wait:not(.primary):hover{background:var(--r-soft);color:var(--r-muted);opacity:.6;cursor:default;transform:none}
.card .always{margin:8px 0 0;padding:8px 12px;border-radius:10px;background:var(--r-soft);font-weight:600;overflow-wrap:anywhere}
.card pre{margin:0 0 14px;padding:10px 12px;border-radius:10px;background:var(--r-soft);font:12px/1.5 monospace;white-space:pre-wrap;overflow-wrap:anywhere;overflow:hidden}
.card pre .ln{display:block;overflow:hidden}
.card .preview{margin:0 0 14px;padding:10px 12px;border-radius:10px;border:1px solid var(--r-line)}
.card .preview .lead{margin:0 0 4px;overflow-wrap:anywhere;overflow:hidden}
.card .preview .ln{margin:2px 0 0;overflow-wrap:anywhere;overflow:hidden}
.card .borrowed{margin:0 0 14px;padding:10px 12px;border-radius:10px;border:1px solid var(--r-warn)}
.card .borrowed .lead{margin:0 0 4px;font-weight:600}
.card .borrowed .ln{margin:2px 0 0;overflow-wrap:anywhere;overflow:hidden}
.card .undo{margin:0 0 14px;overflow-wrap:anywhere;overflow:hidden}
.card .reason{margin:0 0 14px;padding:8px 12px;border-left:3px solid var(--r-line);color:var(--r-muted);font-style:italic;overflow-wrap:anywhere;overflow:hidden}
.card .foot{display:flex;flex-direction:column;gap:8px;margin-top:4px}
.card .meta{display:flex;flex-wrap:wrap;justify-content:space-between;gap:2px 10px}
.card .timer{color:var(--r-muted);font-size:12px}
.card .queue{color:var(--r-muted);font-size:12px}
.card .btns{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:8px}
.card .bl,.card .br{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.card .br{margin-left:auto;justify-content:flex-end}
button.quiet{background:transparent;color:var(--r-muted)}
button.quiet:hover{background:var(--r-soft);color:var(--r-fg)}
.card .offers{margin:0 0 14px;padding:10px 12px;border-radius:10px;border:1px solid var(--r-line)}
.card .offers .lead{margin:0 0 2px}
.card .offers .note{margin:0 0 8px;color:var(--r-muted);font-size:12px}
.card .offer{display:grid;grid-template-columns:18px 1fr auto;column-gap:9px;row-gap:1px;justify-content:stretch;align-items:start;width:100%;height:auto;padding:6px 8px;border-radius:9px;background:transparent;text-align:left;font-weight:400;line-height:1.35}
.card .offer:hover,.card .offer[aria-checked="true"]{background:var(--r-soft)}
.card .offer:active{transform:none}
.card .offer .bx{width:15px;height:15px;margin-top:2px;border-radius:4px;border:2px solid var(--r-muted)}
.card .offer[aria-checked="true"] .bx{border-color:var(--r-accent);background:var(--r-accent);box-shadow:inset 0 0 0 2px var(--r-card)}
.card .offer .on{font:600 12.5px/1.4 monospace;overflow-wrap:anywhere;overflow:hidden}
.card .offer .risk{margin-left:0;vertical-align:0}
.card .offer .od{grid-column-start:2;grid-column-end:4;color:var(--r-muted);font-size:12px;overflow-wrap:anywhere;overflow:hidden}
.card .held-offers{margin:-6px 0 14px;color:var(--r-muted);font-size:12px;overflow-wrap:anywhere}
.card .burst{margin:0 0 12px;padding:8px 12px;border-radius:10px;background:rgba(217,119,6,.15);color:var(--r-warn);font-weight:600;overflow-wrap:anywhere}
.card .always ul{margin:6px 0 0;font:12px/1.5 monospace;font-weight:600}
.card .dur{margin:8px 0 0}
.card .dur .du:hover,.card .dur .du[aria-checked="true"]{background:var(--r-soft)}
.follow{position:fixed;z-index:3;right:16px;bottom:72px;width:min(380px,calc(100vw - 32px));padding:10px 12px;border-radius:12px;background:var(--r-card);color:var(--r-fg);border:1px solid var(--r-line);box-shadow:0 1px 3px rgba(0,0,0,.3);pointer-events:auto}
.panel .aside .follow{position:static;width:auto;box-shadow:none;background:var(--r-soft)}
.follow p{margin:0 0 8px;overflow-wrap:anywhere}
.follow .fb{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:8px}
.follow.warn{border-left:4px solid var(--r-danger)}
.follow button{height:26px;padding:0 11px;font-size:12px}
.pill .wt{flex:none;padding:1px 7px;border-radius:999px;font-size:11px;font-weight:700;line-height:17px;background:rgba(217,119,6,.16);color:var(--r-warn)}
.pill.idle .dot{background:var(--r-warn);animation-name:r-pulse-a}
.toasts{position:fixed;top:16px;left:50%;transform:translateX(-50%);width:min(420px,calc(100vw - 32px));display:flex;flex-direction:column;align-items:center;gap:8px}
.toast{max-width:100%;padding:10px 15px 10px 13px;border-radius:12px;background:var(--r-card);
border:1px solid var(--r-line);border-left:4px solid var(--r-accent);box-shadow:var(--r-shadow);overflow-wrap:anywhere;white-space:pre-wrap;animation:r-drop .24s cubic-bezier(.2,.8,.2,1);transition:opacity .3s,transform .3s}
.toast .from{display:block;margin:0 0 2px;color:var(--r-muted);font-size:11px;font-weight:650;letter-spacing:.02em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.toast.ok{border-left-color:var(--r-ok)}.toast.warn{border-left-color:var(--r-warn)}
.toast.out{opacity:0;transform:translateY(-6px)}
@keyframes r-drop{from{transform:translateY(-10px);opacity:0}to{transform:none;opacity:1}}
.hl{position:fixed;left:0;top:0;border-radius:9px;border:2px solid var(--r-accent);box-shadow:0 0 0 4px rgba(91,91,246,.22);animation:r-glow 1.1s ease-in-out infinite alternate;transition:opacity .25s}
.hl.out{opacity:0}
.hl .tag{position:absolute;left:-2px;bottom:100%;margin-bottom:5px;max-width:280px;padding:2px 8px;border-radius:7px;background:var(--r-accent);color:#fff;
font-weight:600;font-size:12px;line-height:18px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.hl .tag:empty{display:none}
@keyframes r-glow{from{box-shadow:0 0 0 3px rgba(91,91,246,.18)}to{box-shadow:0 0 0 7px rgba(91,91,246,.06)}}
@media (prefers-reduced-motion:reduce){*,*::before,*::after{animation:none!important;transition:none!important}}
`;

let sealed: string | undefined;
/**
 * The stylesheet the overlay adopts: its own styles and those of the panel's tabs, with the
 * theme colours written in and font lists cut down to generic families (`sealCss`). It reads
 * no custom property and names no font a page could define.
 */
export function overlayCss(): string {
  return (sealed ??= sealCss(CSS + PANEL_CSS + CHAT_CSS));
}

export interface ConsentView {
  kind: 'attach' | 'action';
  agentName: string;
  /** The agent's session id, shown next to its name: two agents with one name differ by it. */
  agentId?: string;
  appName: string;
  scopes?: Scope[];
  action?: { name: string; description: string; risk: Risk };
  args?: unknown;
  /** On an action prompt: what the app says this call would change. Its words, and through them perhaps the agent's. */
  preview?: Preview;
  /** On an action prompt: arguments that also stand in content others wrote and the agent was able to read (`borrowed`). */
  borrowed?: Borrowed[];
  /** On an action prompt: the app says the person can undo the action for this long after it ran. */
  undoMs?: number;
  reason?: string;
  /** The driver could not verify the hub: say so plainly on the card. */
  unverifiedHub?: boolean;
  /** An action prompt may offer "Always allow": the person's rule `allow` for this action and agent. */
  always?: boolean;
  /** Allowing this action is remembered for the grant (`consent.remember: session`): the card says so. */
  remembers?: boolean;
  /**
   * On an attach prompt: what the person tightened for this agent before and that stays for the
   * new grant, one line each in the overlay's own words ("Level: Strict", "Blocked: order.submit").
   */
  kept?: string[];
  /** The sentence over `kept`, when it is not the plain one: the surface could not tell whether this is the same agent. */
  keptWhy?: string;
  /** On an attach prompt: a tripwire stopped this agent, or perhaps this one, on this page before. The driver's own sentence. */
  tripped?: string;
  /** The request can wait in the panel's list: the card has "Later", and one nobody answers goes there. */
  later?: boolean;
  /**
   * The card is one the person opened again from the waiting list: it says since when the
   * request waits, and "Later" or no answer leaves it there.
   */
  review?: { asked: number };
  /**
   * On an attach prompt: the app's actions the person may tick, each unticked, to let this
   * agent run them without asking each time. The names and descriptions are the app's.
   */
  offers?: { name: string; description: string; risk: Risk }[];
  /** Names the app offers that are not on the card, because what the person set before for this agent stays. */
  offersHeld?: string[];
  /** How long a time-limited rule lasts, where the person may choose one (`human.allowMs`). Absent or 0: no choice. */
  allowMs?: number;
  /**
   * The action would have run without asking, and asks because of the rate cap: it ran `n`
   * times within `perMs` unasked, by the person's rule, by the level (which one) or by an
   * approval the surface remembers.
   */
  burst?: { n: number; perMs: number } & Waiver;
  /** The action would have run without asking, and asks because of what `borrowed` lists. */
  despite?: Waiver;
}

/** What let an action run without asking: the person's rule, the level (which one), or an approval the surface remembers. */
export interface Waiver {
  by: 'rule' | 'level' | 'remembered';
  level?: Level;
}

export interface IndicatorState {
  show: boolean;
  names: string[];
  /** The session id of each attached agent, in the order of `names`. */
  ids?: string[];
  paused: boolean;
  canPause: boolean;
  canStop: boolean;
  /** Show the "unverified hub" mark. */
  unverified?: boolean;
  /** The indicator opens the permissions panel (`policy.human.panel`). */
  panel?: boolean;
  /** The level of each attached agent, in the order of `names`. */
  levels?: Level[];
  /**
   * The person's `allow` rules that waive a prompt right now, over all attached agents: how
   * many, and the level that would waive the same (`bypass` when one of them is for a
   * dangerous action, else `auto`). Shown on the indicator like that level.
   */
  rules?: {
    n: number;
    like: 'auto' | 'bypass';
    /**
     * Actions that run without asking because the person approved them once and the surface
     * remembers it (`consent.remember: session`): they do what such a rule does, and are
     * shown next to the rules.
     */
    approved?: number;
    /** Some of the rules end by themselves: when the first of them does, in epoch milliseconds. */
    until?: number;
  };
  /** Requests in the waiting list that still need the person's answer. */
  waiting?: number;
  /**
   * With no agent attached: requests to connect that are in the list, waiting for an answer or
   * approved and not used yet. The indicator is then there for them alone, and says so.
   */
  connect?: { waiting: number; approved: number };
  /** Actions the person can still undo. With no agent attached the indicator is there for them too: it leads to the Activity tab. */
  undos?: number;
}

export interface OverlayHooks extends PanelHooks, ChatHooks {
  pause(): void;
  resume(): void;
  stop(): void;
}

export interface OverlayOptions {
  /** The panel has a Chat tab: the policy grants the `chat` scope. */
  chat?: boolean;
}

/**
 * How a prompt ended: Allow, "Always allow" (allow, and the person's rule `allow` for the
 * action), an explicit refusal (Deny or Escape), "Later" (the person put it off), the timeout,
 * or cancelled by the driver (agent detached, Stop, disconnect) without the person answering.
 */
export type ConsentOutcome = 'allow' | 'always' | 'deny' | 'later' | 'timeout' | 'cancel';

/** The person's answer to a prompt, with what they chose beside it. */
export interface ConsentAnswer {
  outcome: ConsentOutcome;
  /** With `allow` on an attach prompt: the offered actions the person ticked and confirmed. */
  rules?: string[];
  /** With `always`, or with `rules`: the time limit the person chose for the rule, in milliseconds. Absent: until the agent disconnects. */
  ms?: number;
}

/**
 * A short notice of the overlay's own, shown after the person answered something: what
 * happened, and at most two things they may do about it. It asks nothing and goes by itself.
 */
export interface FollowUp {
  /** The overlay's own words; a name in it is quoted by the caller (`agentLabel`). */
  text: string;
  /** Names the notice, for `followSay` and `followKey`. */
  key?: string;
  actions?: {
    label: string;
    /** A stable key for the button. */
    k: string;
    /**
     * Returns what the notice says afterwards, or nothing when the notice should go. `true`:
     * the notice was already given its next words (`followSay`), and stays as it is.
     */
    run(): string | true | void;
  }[];
  /** How long it stays; default FOLLOW_MS. */
  ms?: number;
  /**
   * The person has to see it: while a prompt is up it waits, a prompt or Stop that takes it
   * down only puts it off, and no other notice takes its place. It needs a `key`: a second
   * one with the same key while the first is there or waits is the same notice.
   */
  keep?: boolean;
  /** For a notice with `keep`: called when it has gone and no other such notice follows. */
  then?(): void;
}

/** Notices with `keep` that wait at once; what they report is in the Activity tab too. */
const MAX_KEPT_NOTICES = 16;

/** How long a follow-up notice stays when nobody touches it, and how long after one of its buttons was used. */
export const FOLLOW_MS = 8000;
export const FOLLOW_DONE_MS = 4000;

/** How long a withdrawn prompt shows "Request withdrawn" before any next card. */
export const WITHDRAWN_MS = 1500;

/**
 * After a key that types (a character, Backspace or Delete, a chord with Ctrl, Alt or Meta), no
 * key answers a consent card for this long: the person is typing, and what they type is meant
 * for the page. Counted from the last such key, also one pressed just before the card came up.
 */
export const KEY_LOCK_MS = 3000;

/** Shown on a card while keys that type have locked the keyboard out of answering it. */
export const KEYS_NOTE = 'Keys do not answer this request right now, because something was just typed. Use the pointer, or wait a moment and press the key again.';

/** A key that types text or edits it, as opposed to one that moves the focus or presses a control. */
function typesText(e: KeyboardEvent, onButton: boolean): boolean {
  const k = typeof e.key === 'string' ? e.key : '';
  // A modifier by itself types nothing; the key that follows it does.
  if (k === 'Shift' || k === 'Control' || k === 'Alt' || k === 'Meta' || k === 'AltGraph' || k === 'CapsLock' || k === 'NumLock' || k === 'Fn') return false;
  if (e.ctrlKey || e.altKey || e.metaKey) return true;
  if (k === 'Backspace' || k === 'Delete' || k === 'Process' || k === 'Dead' || k === 'Unidentified' || k === '') return true;
  // Space on a button presses it; anywhere else it is a space.
  if (k === ' ' || k === 'Spacebar') return !onButton;
  return Array.from(k).length === 1;
}

/** Shown where a click was not taken because the overlay could not be relied on at that moment. */
export const HELD_NOTE = 'A click here was not taken: for a moment this page covered these controls or changed how they are shown. Check what you see, then choose again.';

interface Prompt {
  view: ConsentView;
  /** The complete argument listing, rendered once when the prompt was queued. */
  argsText: string | undefined;
  /**
   * When the request stops waiting for an answer, by `tick()`. Counted from when it was put
   * to the overlay, so a prompt that waits its turn does not get its time afresh when it shows.
   */
  deadline: number;
  /** Ends the prompt at its deadline, showing or not. The clock decides; this only saves the wait for a look. */
  timer: Timer | undefined;
  owner: string | undefined;
  resolve(answer: ConsentAnswer): void;
}

interface Highlight {
  target: Element;
  box: HTMLElement;
  timer: Timer;
  /** When it is due to go, by the clock: the timer may never fire. */
  until: number;
}

/** Readable text colour on a `#rgb`/`#rrggbb` background. */
function textOn(color: string): string {
  let hex = color.slice(1);
  if (hex.length === 3) hex = hex.replace(/./g, (c) => c + c);
  const n = parseInt(hex, 16);
  const lin = (v: number) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  const L = 0.2126 * lin((n >> 16) & 255) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255);
  return L > 0.42 ? '#111118' : '#ffffff';
}

/** Limits of what a consent card shows (SPEC 12, consent). */
export const ARGS_MAX_ENTRIES = 40;
export const ARGS_MAX_DEPTH = 4;
/** Budget for the complete rendered listing, in code points, escapes and indentation included. */
export const ARGS_MAX_CODE_POINTS = 2000;

function showString(s: string): string {
  // JSON quoting escapes quotes, backslashes, C0 controls and lone surrogates; `visible`
  // escapes everything else that would not show.
  return visible(JSON.stringify(s));
}

/**
 * Arguments as indented JSON-like text for a consent card, never markup. Every key, every
 * array entry and every string is shown in full; nothing is shortened. Returns null when the
 * complete listing does not fit on a card (more than 40 entries in total, nesting deeper
 * than 4, or more than 2000 code points): the caller must then refuse rather than ask,
 * because the person would approve something they cannot see.
 */
export function renderArgs(args: unknown): string | null {
  let entries = 0;
  let tooBig = false;
  const render = (v: unknown, depth: number): string => {
    if (tooBig) return '';
    if (v === null) return 'null';
    if (typeof v === 'string') return showString(v);
    if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'null';
    if (typeof v === 'boolean') return String(v);
    if (typeof v !== 'object') {
      tooBig = true; // not JSON: cannot be shown truthfully
      return '';
    }
    const arr = Array.isArray(v);
    const keys = arr ? (v as unknown[]).map((_, i) => i) : Object.keys(v as object);
    if (!keys.length) return arr ? '[]' : '{}';
    entries += keys.length;
    if (entries > ARGS_MAX_ENTRIES || depth + 1 > ARGS_MAX_DEPTH) {
      tooBig = true;
      return '';
    }
    const pad = '  '.repeat(depth + 1);
    const lines: string[] = [];
    for (const k of keys) {
      const item = (v as Record<string | number, unknown>)[k];
      lines.push(`${pad}${arr ? '' : `${showString(String(k))}: `}${render(item, depth + 1)}`);
      if (tooBig) return '';
    }
    return `${arr ? '[' : '{'}\n${lines.join(',\n')}\n${'  '.repeat(depth)}${arr ? ']' : '}'}`;
  };
  let s: string;
  try {
    s = render(args, 0);
  } catch {
    return null;
  }
  if (tooBig) return null;
  let cps = 0;
  for (const _ of s) if (++cps > ARGS_MAX_CODE_POINTS) return null;
  return s;
}

/** White space and control characters as one space: a text of the app on one line. */
function oneLine(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/[\u0000-\u001f\u007f-\u009f\s]+/g, ' ').trim();
}

/**
 * A preview as the lines of a consent card. What it says may hold what the agent sent (a
 * name out of the arguments, say), so whatever does not show as itself is escaped, as in the
 * arguments. A value with nothing in it is said to be empty, not left out.
 */
export function previewLines(p: Preview): string[] {
  const show = (s: string): string => visible(oneLine(s));
  const value = (s: string): string => show(s) || '(empty)';
  const out: string[] = [];
  if (p.summary !== undefined) out.push(show(p.summary));
  for (const c of p.changes ?? []) {
    const label = show(c.label);
    if (c.from !== undefined) out.push(`${label}: ${value(c.from)} → ${c.to === undefined ? '(nothing)' : value(c.to)}`);
    else out.push(c.to !== undefined ? `${label}: ${value(c.to)}` : label);
  }
  return out;
}

/**
 * What `borrowed` found, as the lines of a consent card. They say that the same text stands in
 * both places, which is all that is known, and not that the agent copied it. The piece, the
 * label and the names in the path are chosen by the agent, the page or whoever wrote the
 * content, so each is clipped and escaped, and what could read as a sentence is in quotes.
 */
export function borrowedLines(found: readonly Borrowed[]): string[] {
  return found.map((b) => {
    const path = b.path === '' ? 'arguments' : visible(truncate(b.path, 80));
    const from = quoted(oneLine(b.from), 80);
    return b.how === 'whole' ? `${path}: this value also appears in ${from}.` : `${path}: contains ${quoted(b.piece, 80)}, which also appears in ${from}.`;
  });
}

/** Elements that cannot render an HTML child, so cannot host the overlay. */
const NO_CHILDREN = new Set([
  'video', 'audio', 'canvas', 'img', 'picture', 'iframe', 'embed', 'object', 'input', 'textarea', 'select', 'button', 'br', 'hr', 'area', 'base', 'col', 'meta', 'link', 'source', 'track', 'wbr', 'template', 'slot',
]);

function canHost(el: Element): boolean {
  return el.namespaceURI === HTML_NS && !NO_CHILDREN.has(el.localName);
}

function isModalDialog(d: Element): boolean {
  try {
    return d.matches(':modal');
  } catch {
    // `:modal` unsupported: the hit test in `check()` still catches an inert overlay.
    return false;
  }
}

export class Overlay implements CursorView {
  readonly host: HTMLElement;
  #doc: Document;
  #root: ShadowRoot;
  #hooks: OverlayHooks;
  #cursor: HTMLElement;
  #chip: HTMLElement;
  #pill: HTMLElement;
  #pillDot: HTMLElement;
  #pillText: HTMLElement;
  #pillWho: HTMLElement;
  #pillLevel: HTMLElement;
  #pillState: HTMLElement;
  #pillFlag: HTMLElement;
  #pillCtrls: HTMLElement;
  /** The part of the indicator that opens the panel: a real button, there only when the policy has a panel. */
  #openBtn: HTMLButtonElement;
  #panelOn: boolean | undefined;
  #panel: Panel;
  #permissions: PermissionsTab;
  #permissionsTab: TabHandle;
  #activity: ActivityTab;
  #activityTab: TabHandle;
  /** The Chat tab, where the policy has chat at all. */
  #chat: ChatTab | null = null;
  #chatTab: TabHandle | null = null;
  /** Unread chat messages, next to the indicator's text. */
  #pillUnread: HTMLElement;
  #pillUnreadN: HTMLElement;
  /** The mark for `allow` rules that waive a prompt: the indicator is not calm while there are any. */
  #pillRules: HTMLElement;
  /** The mark for requests that wait for the person's answer. */
  #pillWait: HTMLElement;
  /** The words before the agents' names: "AI connected: ", or what the indicator is there for when nobody is attached. */
  #pillLead: Text;
  /** How many requests wait: the indicator's button then opens the panel where the list is. */
  #waitingN = 0;
  /** Nobody is attached, and there is something to undo: the button then opens the Activity tab. */
  #undoOnly = false;
  /** What the overlay lends its panel and every part that is built like it. */
  #kit: PanelKit;
  /** The follow-up notice that is showing, with the time it is due to go. */
  #follow: { el: HTMLElement; until: number; timer: Timer; key: string | undefined; say(text: string, ms: number): void; kept?: FollowUp | undefined } | null = null;
  /** Notices with `keep` that are not on screen yet, or not any more, oldest first. */
  #keptNotices: FollowUp[] = [];
  #cursorPath: Element;
  /** The agent's cursor colour and the text colour on it, once one was set. */
  #cursorTint: { bg: string; fg: string } | null = null;
  /** Top-layer elements (modal dialogs, fullscreen) in the order they were first seen open. */
  #topOrder = new Map<Element, number>();
  #topSeq = 0;
  #placedOk = true;
  #mo: MutationObserver | null = null;
  #onTopChange = () => this.place();
  /** The browser has the Popover API: the host is shown in the top layer, last, where no page content paints over it. */
  #popover: boolean;
  /** The other top-layer elements (open popovers, modal dialogs, a fullscreen element) that were there when the host was last raised. */
  #below = new Set<Element>();
  /** A popover was toggled somewhere since: the host may no longer be last. */
  #stale = true;
  /** The API was there but the host could not be shown once: it is used no further. */
  #shownOnce = false;
  #onToggle = (e: Event): void => {
    if (this.#destroyed) return;
    const t = e.target as Element | null;
    // The host's own toggles, and those of things that are not in the top layer (<details>).
    if (!t || t === this.host || typeof t.hasAttribute !== 'function' || !(t.hasAttribute('popover') || t.localName === 'dialog')) return;
    if ((e as Event & { newState?: string }).newState === 'closed') return;
    this.#stale = true;
    // `beforetoggle` comes before the other element is shown: raise after it is.
    this.#later(() => this.place(), 0);
  };
  /**
   * IntersectionObserver v2, where the browser has it: is the indicator, the open panel or the
   * card that is showing painted over, or drawn under an effect? What it last said for each.
   */
  #io: IntersectionObserver | null = null;
  #seenCovered = new Map<Element, boolean>();
  /**
   * How often the host had to be put back: shown again in the top layer, or moved to another
   * place. A check that had to do that did not find the overlay as the person saw it.
   */
  #repairs = 0;
  /** When the person last pressed a key that types, anywhere on the page. */
  #typedAt = Number.NEGATIVE_INFINITY;
  /** The card that is showing, and what a key pressed outside it means for it. */
  #cardEl: HTMLElement | null = null;
  #cardKey: ((e: KeyboardEvent) => void) | null = null;
  #onAnyKey = (e: KeyboardEvent): void => {
    if (this.#destroyed || !isTrusted(e)) return;
    const card = this.#cardEl;
    const inCard = card !== null && card.contains(this.#root.activeElement);
    if (typesText(e, false)) this.#typedAt = tick();
    // With the focus in the card, the card's own listener sees the key and its real target.
    if (!inCard) this.#cardKey?.(e);
  };
  /** The label an agent gave its cursor. It is not shown while a consent card is up. */
  #chipText = '';
  /** Toasts on screen, each with the time it is due to go. */
  #toastList: { el: HTMLElement; until: number }[] = [];
  /** Why the overlay cannot be relied on right now; empty when it can. */
  #unsound = '';
  /** A click that would have let an agent do more was not taken while the overlay could not be relied on. */
  #held = false;
  #heldTimer: Timer | undefined;
  /** Says so on the card that is showing, once the overlay can be relied on again. */
  #cardHeld: (() => void) | null = null;
  /** Re-arms Allow on the card showing now (after it appears or moves). */
  #armAllow: (() => void) | null = null;
  #pauseBtn: HTMLButtonElement;
  #stopBtn: HTMLButtonElement;
  #paused = false;
  #toasts: HTMLElement;
  #hls: HTMLElement;
  #highlights: Highlight[] = [];
  #prompts: Prompt[] = [];
  #current: { prompt: Prompt; close(outcome: ConsentOutcome, withdrawn?: boolean): void } | null = null;
  /** A withdrawn prompt's "Request withdrawn" card, holding back the next card until `until`. */
  #hold: { backdrop: HTMLElement; timer: Timer; until: number } | null = null;
  #timers = new Set<Timer>();
  #onScroll = () => this.#placeHighlights();
  #destroyed = false;

  constructor(doc: Document, hooks: OverlayHooks, options: OverlayOptions = {}) {
    this.#doc = doc;
    this.#hooks = hooks;
    this.host = createElement(doc, 'div');
    this.host.setAttribute('data-reins', 'ignore');
    // Belt and braces next to the :host rule, in case page CSS targets the host.
    const hs = this.host.style;
    hs.setProperty('position', 'fixed', 'important');
    hs.setProperty('inset', '0', 'important');
    hs.setProperty('z-index', '2147483647', 'important');
    hs.setProperty('pointer-events', 'none', 'important');
    hs.setProperty('display', 'block', 'important');
    hs.setProperty('direction', 'ltr', 'important');
    hs.setProperty('unicode-bidi', 'isolate', 'important');
    // A manual popover: shown by the driver alone, never dismissed by a click or by Escape, and
    // painted in the top layer. Without the Popover API the host stays where it always was.
    this.#popover = typeof (this.host as HTMLElement & { showPopover?: unknown }).showPopover === 'function' && typeof (this.host as HTMLElement & { hidePopover?: unknown }).hidePopover === 'function';
    if (this.#popover) this.host.setAttribute('popover', 'manual');
    this.#root = attachShadow(this.host, { mode: 'closed' });
    shadows.set(this.host, this.#root);
    checks.set(this.host, () => (this.check(), this.#unsound));
    this.#style();

    // Cursor
    this.#cursor = this.#el('div', 'cursor');
    const svg = createElementNS(doc, SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    const path = createElementNS(doc, SVG_NS, 'path');
    path.setAttribute('d', 'M4 2.6v17.2l4.5-4.1 2.9 6.6 3.2-1.4-2.9-6.5h6.2z');
    this.#cursorPath = path;
    svg.append(path);
    this.#chip = this.#el('div', 'chip');
    this.#cursor.append(svg, this.#chip);

    // Highlights and toasts
    this.#hls = this.#el('div', 'hls');
    this.#toasts = this.#el('div', 'toasts');
    this.#toasts.setAttribute('role', 'status');
    this.#toasts.setAttribute('aria-live', 'polite');

    // Indicator
    this.#pill = this.#el('div', 'pill');
    this.#pill.setAttribute('role', 'status');
    this.#pill.hidden = true;
    this.#pillDot = this.#el('span', 'dot');
    this.#pillText = this.#el('span', 'text');
    this.#pillWho = this.#el('span', 'who');
    this.#pillLead = createTextNode(doc, 'AI connected: ');
    this.#pillText.append(this.#pillLead, this.#pillWho);
    // The level, whenever it is not `ask`: the person always sees that an agent is not being asked.
    this.#pillLevel = this.#el('span', 'lvl');
    this.#pillLevel.hidden = true;
    // And the person's own `allow` rules that waive a prompt: they do what a level would.
    this.#pillRules = this.#el('span', 'rul');
    this.#pillRules.hidden = true;
    // Requests nobody answered: a count, as for chat. The panel never opens by itself.
    this.#pillWait = this.#el('span', 'wt');
    this.#pillWait.hidden = true;
    // Chat messages the person has not had in front of them. A count: the panel never opens by itself.
    this.#pillUnread = this.#el('span', 'unread');
    this.#pillUnread.hidden = true;
    this.#pillUnreadN = this.#el('span');
    this.#pillUnread.append(this.#pillUnreadN, this.#el('span', 'vh', ' unread chat messages'));
    this.#pillState = this.#el('span', 'state', 'Paused');
    this.#pillState.hidden = true;
    this.#pillFlag = this.#el('span', 'flag', 'Unverified hub');
    this.#pillFlag.title = 'This page could not verify the Reins hub it is connected to';
    this.#pillFlag.hidden = true;
    this.#pillCtrls = this.#el('span', 'ctrls');
    this.#pauseBtn = this.#button('Pause', '', () => (this.#paused ? this.#hooks.resume() : this.#hooks.pause()));
    this.#stopBtn = this.#button('Stop', 'danger', () => {
      this.#hooks.stop();
      // The person ended everything: nothing is left for the panel to show.
      this.#panel.close();
    });
    this.#stopBtn.setAttribute('aria-label', 'Stop the AI agent and revoke its access');

    // The panel: opened and closed by the person only, from this button.
    // While requests wait, it opens where their list is.
    this.#openBtn = this.#button('', 'open', () => (this.#panel.isOpen ? this.#panel.close(true) : this.#waitingN > 0 ? this.#panel.show(this.#permissions.id) : this.#undoOnly ? this.#panel.show(this.#activity.id) : this.#panel.open()));
    this.#openBtn.setAttribute('aria-expanded', 'false');
    this.#openBtn.setAttribute('aria-haspopup', 'dialog');
    this.#openBtn.setAttribute('aria-controls', PANEL_ID);
    this.#openBtn.title = options.chat ? 'Permissions, activity and chat' : 'Permissions and activity';
    const pill = this.#pill;
    listen(pill, 'keydown', (e: KeyboardEvent) => {
      if (!trustedAt(e, pill) || e.key !== 'Escape' || !this.#panel.isOpen) return;
      prevent(e);
      stop(e);
      this.#panel.close(true);
    });
    const kit: PanelKit = {
      doc,
      el: (tag, cls, text) => this.#el(tag, cls, text),
      button: (label, cls, act) => this.#button(label, cls, act),
      later: (fn, ms) => this.#later(fn, ms),
      cancel: (t) => {
        cancelLater(t);
        this.#timers.delete(t);
      },
      show: (text, max) => visible(truncate(text, max)),
      armMs: ALLOW_ARM_MS,
      now: tick,
      sound: () => this.#mayLoosen(),
    };
    this.#kit = kit;
    this.#panel = new Panel(kit, (open, byPerson) => {
      this.#openBtn.setAttribute('aria-expanded', String(open));
      if (open) listen(doc, 'keydown', this.#onPanelKey, true);
      else unlisten(doc, 'keydown', this.#onPanelKey, true);
      // What was said about a click that was not taken is for the panel that was open then.
      if (!open) this.#panel.notice(null);
      // A card that is showing makes room for the panel, or takes the room back.
      this.#arrange();
      // A follow-up notice moves into the panel, or back out over the indicator.
      this.#placeFollow();
      this.#armAllow?.();
      if (!open && byPerson && this.#openBtn.isConnected) {
        try {
          this.#openBtn.focus({ preventScroll: true });
        } catch {
          // ignore
        }
      }
    });
    this.#permissions = new PermissionsTab(kit, hooks);
    this.#permissionsTab = this.#panel.addTab(this.#permissions);
    this.#activity = new ActivityTab(kit, hooks);
    this.#activityTab = this.#panel.addTab(this.#activity);
    if (options.chat) {
      // The third tab, through the same tab API. Its hooks run only from trusted input in the tab.
      this.#chat = new ChatTab(kit, hooks, (n) => this.#showUnread(n));
      this.#chatTab = this.#panel.addTab(this.#chat);
      this.#panel.el.setAttribute('aria-label', 'AI agent permissions, activity and chat');
    }
    this.#layoutPill(false);

    this.#root.append(this.#hls, this.#cursor, this.#toasts, this.#panel.el, this.#pill);
  }

  /** The indicator's children, with the opening button around the first of them when there is a panel. */
  #layoutPill(panel: boolean): void {
    if (this.#panelOn === panel) return;
    this.#panelOn = panel;
    if (panel) {
      const caret = this.#el('span', 'car');
      caret.setAttribute('aria-hidden', 'true');
      this.#openBtn.replaceChildren(this.#pillDot, this.#pillText, this.#pillLevel, this.#pillRules, this.#pillWait, this.#pillUnread, caret);
      this.#pill.replaceChildren(this.#openBtn, this.#pillFlag, this.#pillState, this.#pillCtrls);
    } else {
      this.#panel.close();
      this.#pill.replaceChildren(this.#pillDot, this.#pillText, this.#pillLevel, this.#pillRules, this.#pillWait, this.#pillFlag, this.#pillState, this.#pillCtrls);
    }
  }

  /**
   * Escape with the panel open and focus on the page itself (not in a page control, which
   * keeps its own Escape, and not while a consent prompt is up, where Escape denies).
   * Focus inside the overlay is handled there.
   */
  #onPanelKey = (e: KeyboardEvent): void => {
    if (!trustedAt(e, this.#doc) || e.key !== 'Escape' || this.#current || !this.#panel.isOpen) return;
    const a = this.#doc.activeElement;
    if (a && a !== this.#doc.body && a !== this.#doc.documentElement) return;
    prevent(e);
    stop(e);
    this.#panel.close();
  };

  /**
   * A consent card and the open panel on one screen. On a wide viewport the card moves aside
   * (`beside`), so both can be read and used. On a narrow one there is no room for both: the
   * panel goes under the backdrop (`under`) until the prompt is answered. It is not closed.
   */
  #arrange(): void {
    const prompting = this.#current !== null || this.#hold !== null;
    this.#panel.el.classList.toggle('under', prompting);
    for (const b of Array.from(this.#root.querySelectorAll('.backdrop'))) b.classList.toggle('beside', this.#panel.isOpen);
  }

  /** Focus is in the open panel, or on the button that opens it. */
  #panelFocused(): boolean {
    const a = this.#root.activeElement;
    return this.#panel.isOpen && a !== null && (a === this.#openBtn || this.#panel.el.contains(a));
  }

  /** A further tab for the panel (the tab API of `panel.ts`). */
  addPanelTab(tab: PanelTab): TabHandle {
    return this.#panel.addTab(tab);
  }

  get panelOpen(): boolean {
    return this.#panel.isOpen;
  }

  /** What the Permissions tab shows. Changes nothing by itself: only the person's clicks do. */
  permissions(model: PanelModel): void {
    if (this.#destroyed) return;
    if (this.#permissions.update(model)) this.#permissionsTab.refresh();
  }

  /** The activity log, newest last. */
  activity(entries: readonly ActivityEntry[]): void {
    if (this.#destroyed) return;
    this.#activity.update(entries);
    this.#activityTab.refresh();
  }

  /**
   * What the Chat tab shows. The tab draws what changed inside itself and nothing else: no
   * other tab is redrawn or armed again, no focus moves, and the panel does not open.
   */
  chat(model: ChatModel): void {
    if (this.#destroyed) return;
    this.#chat?.update(model);
  }

  /** The unread count: a mark on the Chat tab and a small number in the indicator. */
  #showUnread(n: number): void {
    this.#chatTab?.badge(n > 0 ? String(n) : '');
    this.#pillUnread.hidden = n <= 0;
    this.#pillUnreadN.textContent = n > 99 ? '99+' : String(n);
    this.#pillUnread.title = n === 1 ? '1 unread chat message' : `${n} unread chat messages`;
  }

  /** The person's focus is in the chat composer. */
  get chatFocused(): boolean {
    return this.#chat !== null && this.#chat.focused;
  }

  /** Put focus back in the chat composer, after a command took it from the person while they typed. */
  refocusChat(): void {
    if (!this.#destroyed) this.#chat?.refocus();
  }

  #style(): void {
    const css = overlayCss();
    const win = this.#doc.defaultView as (Window & typeof globalThis) | null;
    try {
      const Sheet = win?.CSSStyleSheet;
      if (Sheet && 'adoptedStyleSheets' in this.#root) {
        const sheet = new Sheet();
        sheet.replaceSync(css);
        this.#root.adoptedStyleSheets = [sheet];
        return;
      }
    } catch {
      // fall through to a <style> element
    }
    const style = createElement(this.#doc, 'style');
    style.textContent = css;
    this.#root.append(style);
  }

  /** An element of the overlay. Its listeners go through the functions kept at load (`primordials.ts`). */
  #el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
    const e = createElement(this.#doc, tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }

  /**
   * A button that reacts to the person's own activation only: a natively trusted click that
   * is being dispatched to this very button. Not a synthetic event, not an object that says
   * it is trusted, and not a real click that was made somewhere else.
   */
  #button(label: string, cls: string, act: (e: MouseEvent) => void): HTMLButtonElement {
    const b = this.#el('button', cls, label);
    b.type = 'button';
    listen(b, 'click', (e: MouseEvent) => {
      const mine = trustedAt(e, b);
      // Whatever this was, it goes no further.
      stop(e);
      if (mine) act(e);
    });
    return b;
  }

  #later(fn: () => void, ms: number): Timer {
    const t = later(() => {
      this.#timers.delete(t);
      fn();
    }, ms);
    this.#timers.add(t);
    return t;
  }

  mount(): void {
    if (this.#destroyed) return;
    const parent = this.#doc.documentElement;
    if (parent && this.host.parentNode !== parent) parent.append(this.host);
    // Follow the top layer: a modal dialog or a fullscreen element makes everything else,
    // the overlay on <html> included, inert or hidden underneath it.
    const win = this.#doc.defaultView as (Window & typeof globalThis) | null;
    if (!this.#mo && win && typeof win.MutationObserver === 'function' && parent) {
      this.#mo = new win.MutationObserver(this.#onTopChange);
      // `open` flips on showModal()/close(); childList catches an open dialog being removed.
      this.#mo.observe(parent, { subtree: true, childList: true, attributes: true, attributeFilter: ['open'] });
    }
    listen(this.#doc, 'fullscreenchange', this.#onTopChange);
    listen(this.#doc, 'webkitfullscreenchange', this.#onTopChange);
    if (this.#popover) {
      // A popover that opens after the host is painted over it. Its events do not bubble, but
      // they pass the document on the way down.
      listen(this.#doc, 'beforetoggle', this.#onToggle, true);
      listen(this.#doc, 'toggle', this.#onToggle, true);
    }
    // Every key the person presses, wherever the focus is: what they type is not an answer
    // to a card, and a card that comes up while they type knows that they were typing.
    if (win) listen(win, 'keydown', this.#onAnyKey, true);
    this.#watch(win);
    this.place();
  }

  /**
   * IntersectionObserver v2, where the browser has it, says whether what the person has to read
   * is painted over or drawn under an effect: the indicator, the open panel and the card that is
   * showing. It also sees things a hit test passes through, and top-layer elements the document
   * does not list (a popover inside a shadow root). An extra signal: without it `check()` rests
   * on the rest.
   *
   * None of the three is animated in (no opacity, no transform), so that what the observer says
   * about them is about the page and not about the overlay's own entrance.
   */
  #watch(win: (Window & typeof globalThis) | null): void {
    const IO = win?.IntersectionObserver;
    if (this.#io || typeof IO !== 'function' || !('trackVisibility' in IO.prototype)) return;
    try {
      const init = { trackVisibility: true, delay: 100, threshold: [0, 1] } as IntersectionObserverInit;
      this.#io = new IO((entries) => {
        if (this.#destroyed) return;
        let news = false;
        for (const e of entries) {
          const covered = e.isIntersecting && (e as IntersectionObserverEntry & { isVisible?: boolean }).isVisible === false;
          if (covered && this.#seenCovered.get(e.target) !== true) news = true;
          this.#seenCovered.set(e.target, covered);
        }
        if (news && this.#coveredNow() !== '') {
          // Something is over it that the document did not announce: go last again.
          this.#stale = true;
          this.place();
        }
      }, init);
      this.#io.observe(this.#pill);
      this.#io.observe(this.#panel.el);
    } catch {
      this.#io = null;
    }
  }

  /** Watch one more element (the card that is showing), or stop watching it. */
  #observe(el: Element, on: boolean): void {
    if (!on) this.#seenCovered.delete(el);
    try {
      if (on) this.#io?.observe(el);
      else this.#io?.unobserve(el);
    } catch {
      // ignore
    }
  }

  /** Which of the things the observer watches is painted over or under an effect right now; '' for none. */
  #coveredNow(): string {
    if (this.#seenCovered.get(this.#pill) === true) return 'the indicator is covered or drawn under an effect';
    const card = this.#cardEl;
    if (card && this.#seenCovered.get(card) === true) return 'the request on screen is covered or drawn under an effect';
    // On a narrow screen the open panel is under the prompt's own backdrop while a prompt is up.
    if (this.#panel.isOpen && this.#seenCovered.get(this.#panel.el) === true && !this.#panelUnder()) return 'the panel is covered or drawn under an effect';
    return '';
  }

  /** The panel is under a prompt's backdrop right now (`.panel.under` on a narrow viewport): the overlay's own doing. */
  #panelUnder(): boolean {
    if (this.#current === null && this.#hold === null) return false;
    try {
      return this.#doc.defaultView?.matchMedia?.('(max-width:860px)').matches === true;
    } catch {
      return false;
    }
  }

  isOverlay(el: Element): boolean {
    return el === this.host;
  }

  destroy(): void {
    this.#destroyed = true;
    this.cancel();
    this.#dropFollow();
    this.clear();
    this.#panel.close();
    for (const t of this.#timers) cancelLater(t);
    this.#timers.clear();
    cancelEvery(this.#heldTimer);
    this.#heldTimer = undefined;
    this.#mo?.disconnect();
    this.#mo = null;
    this.#io?.disconnect();
    this.#io = null;
    unlisten(this.#doc, 'fullscreenchange', this.#onTopChange);
    unlisten(this.#doc, 'webkitfullscreenchange', this.#onTopChange);
    unlisten(this.#doc, 'beforetoggle', this.#onToggle, true);
    unlisten(this.#doc, 'toggle', this.#onToggle, true);
    unlisten(this.#doc, 'keydown', this.#onPanelKey, true);
    const win = this.#doc.defaultView;
    if (win) unlisten(win, 'keydown', this.#onAnyKey, true);
    this.host.remove();
  }

  // ───────── placement (top layer) ─────────

  /** The topmost open modal dialog or fullscreen element, or null. */
  #topLayer(): Element | null {
    const doc = this.#doc;
    const found: Element[] = [];
    const d = doc as Document & { webkitFullscreenElement?: Element | null };
    const fs = doc.fullscreenElement ?? d.webkitFullscreenElement ?? null;
    if (fs && fs.isConnected) found.push(fs);
    let dialogs: Element[] = [];
    try {
      dialogs = Array.from(doc.querySelectorAll('dialog[open]'));
    } catch {
      dialogs = [];
    }
    for (const el of dialogs) if (isModalDialog(el)) found.push(el);
    // Forget elements that left the top layer; one that comes back goes on top again.
    for (const el of [...this.#topOrder.keys()]) if (!found.includes(el)) this.#topOrder.delete(el);
    let top: Element | null = null;
    let best = -1;
    for (const el of found) {
      let n = this.#topOrder.get(el);
      if (n === undefined) this.#topOrder.set(el, (n = ++this.#topSeq));
      if (n > best) {
        best = n;
        top = el;
      }
    }
    return top;
  }

  /**
   * Put the host where the person can see and use it: inside the topmost modal dialog or
   * fullscreen element while one is open (so it shares that element's non-inert top-layer
   * subtree), else on <html>; and, with the Popover API, last in the top layer. Structural
   * only; `check()` also verifies it on screen.
   */
  place(): void {
    if (this.#destroyed) return;
    const root = this.#doc.documentElement;
    if (!root) return;
    const top = this.#topLayer();
    let parent: Element = root;
    this.#placedOk = true;
    if (top && top !== root) {
      if (canHost(top)) parent = top;
      else this.#placedOk = false; // e.g. a fullscreen <video>: nothing can be drawn over it
    }
    if (this.host.parentNode !== parent) {
      const active = this.#root.activeElement as HTMLElement | null;
      parent.append(this.host);
      this.#repairs++;
      // Moving the host took it out of the top layer.
      this.#raise();
      try {
        active?.focus({ preventScroll: true });
      } catch {
        // ignore
      }
      // A card that jumps to a new place must not take a click aimed at what was there.
      // The same goes for a confirm step in the panel.
      this.#armAllow?.();
      this.#panel.rearm();
    } else this.#raise();
  }

  /** The host is shown as a popover right now. */
  #inTopLayer(): boolean {
    try {
      return this.#popover && this.host.matches(':popover-open');
    } catch {
      return false;
    }
  }

  /**
   * The elements in the top layer other than the host, as far as the document tells: open
   * popovers, modal dialogs, a fullscreen element. One inside another shadow root is not
   * listed; `#watch` is the signal for that.
   */
  #others(): Set<Element> {
    const out = new Set<Element>();
    const doc = this.#doc;
    try {
      for (const el of Array.from(doc.querySelectorAll(':popover-open'))) if (el !== this.host) out.add(el);
    } catch {
      // no Popover API
    }
    try {
      for (const el of Array.from(doc.querySelectorAll('dialog[open]'))) if (isModalDialog(el)) out.add(el);
    } catch {
      // ignore
    }
    const fs = doc.fullscreenElement ?? (doc as Document & { webkitFullscreenElement?: Element | null }).webkitFullscreenElement ?? null;
    if (fs && fs.isConnected) out.add(fs);
    return out;
  }

  /**
   * Show the host in the top layer, and show it again whenever something else has entered
   * the top layer since: what is shown last is painted last, over everything. A page's own
   * content, whatever its z-index, is below the top layer altogether.
   */
  #raise(): void {
    if (!this.#popover || !this.host.isConnected) return;
    const others = this.#others();
    const open = this.#inTopLayer();
    let behind = this.#stale || !open;
    for (const el of others) if (!this.#below.has(el)) behind = true;
    this.#below = others;
    this.#stale = false;
    if (!behind) return;
    const host = this.host as HTMLElement & { showPopover(): void; hidePopover(): void };
    const active = this.#root.activeElement as HTMLElement | null;
    // It was shown before and is shown again: until now it was not last, or not there at all.
    if (this.#shownOnce) this.#repairs++;
    try {
      if (open) host.hidePopover();
      host.showPopover();
      this.#shownOnce = true;
    } catch {
      // An engine that has the methods and cannot show this host: go on without the top
      // layer, as where the API is missing. Once it has worked, a failure is `check()`'s to report.
      if (!this.#shownOnce) {
        this.#popover = false;
        host.removeAttribute('popover');
      }
    }
    if (!open) return;
    // It was up, and something came over it: what it shows is new to the person again.
    try {
      active?.focus({ preventScroll: true });
    } catch {
      // ignore
    }
    this.#armAllow?.();
    this.#panel.rearm();
  }

  /**
   * Can the overlay be relied on right now: is it where the person sees it as it was drawn,
   * and can use it? Places the host, then verifies that it is connected, not inert, last in
   * the top layer (where there is one), at its own size (no zoom), under no effect that changes
   * how it is painted, not painted over (where the browser can tell: the indicator, the open
   * panel, the card that is showing), covering the viewport, and that the indicator (when
   * shown) is what is hit at its own centre. Where the window has no layout at all (a test
   * DOM, a prerenderer) the geometry is skipped; a page that hides everything is not that.
   *
   * A check that had to put the overlay back passes: it is where it belongs now. Whether the
   * person's click may be taken is another question, which `#mayLoosen` answers.
   */
  check(): boolean {
    this.#sweep();
    this.#unsound = this.#why();
    return this.#unsound === '';
  }

  /** Why `check()` last failed, for an error message; empty when it passed. */
  get unsound(): string {
    return this.#unsound;
  }

  /**
   * Is there a layout engine behind this window at all? Asked of the window, not of the
   * overlay's boxes: `html{display:none}` leaves every box empty in a real browser too.
   * Undefined where the window cannot say (no visual viewport: a test DOM, an old engine).
   */
  #windowHasLayout(win: Window): boolean | undefined {
    const vv = (win as Window & { visualViewport?: { width?: unknown; height?: unknown } | null }).visualViewport;
    if (vv === undefined || vv === null) return undefined;
    return typeof vv.width === 'number' && typeof vv.height === 'number' && vv.width > 0 && vv.height > 0;
  }

  #why(): string {
    if (this.#destroyed) return 'the overlay is gone';
    // What the observer saw covered is put back on top first; whether that helped, it says later.
    const covered = this.#coveredNow();
    if (covered !== '') this.#stale = true;
    this.place();
    if (!this.#placedOk) return 'the element in fullscreen cannot show the overlay';
    const host = this.host;
    if (!host.isConnected) return 'the overlay is not in the page';
    try {
      if (host.closest('[inert]')) return 'the overlay is inert';
    } catch {
      // ignore
    }
    const doc = this.#doc;
    const win = doc.defaultView;
    if (!win) return '';
    const top = this.#inTopLayer();
    if (this.#popover) {
      if (!top) return 'the overlay is not in the top layer';
      for (const el of this.#others()) if (!this.#below.has(el)) return 'the overlay is not last in the top layer';
    }
    if (this.#zoomed(win)) return 'the page puts zoom on the overlay';
    const fx = this.#effect(win, top);
    if (fx) return `the page puts ${fx} on the overlay`;
    if (covered !== '') return covered;
    let r: DOMRect;
    let page: DOMRect | null = null;
    try {
      r = host.getBoundingClientRect();
      page = doc.documentElement?.getBoundingClientRect() ?? null;
    } catch {
      return '';
    }
    // A browser says so itself. Only where it cannot do the boxes decide whether there is
    // any layout to check.
    const layout = this.#windowHasLayout(win) ?? (r.width > 0 || r.height > 0 || (page !== null && (page.width > 0 || page.height > 0)));
    if (!layout) return '';
    const vw = win.innerWidth || 0;
    const vh = win.innerHeight || 0;
    // Scrollbars may take up to ~30 px; a transformed or clipped ancestor makes it far smaller,
    // and nothing is left of it where the page renders nothing at all.
    if (r.left > 1 || r.top > 1 || r.right < vw - 30 || r.bottom < vh - 30) return 'the overlay does not cover the page';
    if (!this.#pill.hidden && typeof doc.elementFromPoint === 'function') {
      try {
        const p = this.#pill.getBoundingClientRect();
        if (p.width > 0 && p.height > 0) {
          const x = p.left + p.width / 2;
          const y = p.top + p.height / 2;
          // Inert content is skipped by hit testing, so an inert or covered indicator
          // does not hit the host.
          if (x >= 0 && y >= 0 && x < vw && y < vh && doc.elementFromPoint(x, y) !== host) return 'the indicator is covered';
        } else return 'the indicator has no size';
      } catch {
        // ignore
      }
    }
    return '';
  }

  /**
   * The host is not drawn at its own size: `zoom` on an ancestor multiplies down the tree,
   * into the top layer as well, and shrinks the overlay to a dot or blows it up past the
   * screen while the page puts its own content back to size.
   */
  #zoomed(win: Window): boolean {
    const off = (z: number): boolean => Number.isFinite(z) && Math.abs(z - 1) > 0.01;
    try {
      const z = (this.host as HTMLElement & { currentCSSZoom?: unknown }).currentCSSZoom;
      if (typeof z === 'number') return off(z);
    } catch {
      // fall through to the computed values
    }
    if (typeof win.getComputedStyle !== 'function') return false;
    let total = 1;
    for (let e: Element | null = this.host; e; e = e.parentElement) {
      try {
        const cs = win.getComputedStyle(e) as CSSStyleDeclaration & { zoom?: string };
        const v = (cs.getPropertyValue('zoom') || cs.zoom || '').trim();
        const n = v !== '' && v !== 'normal' ? (v.endsWith('%') ? parseFloat(v) / 100 : parseFloat(v)) : 1;
        if (off(n)) return true;
        if (Number.isFinite(n)) total *= n;
      } catch {
        // ignore
      }
    }
    return off(total);
  }

  /**
   * A style that changes how the overlay is painted, by name, or '' when there is none: on
   * the host itself, and on its ancestors where their effects reach it. An element in the top
   * layer is painted apart from its ancestors: their filter, opacity, transform, mask, clip
   * path and blend mode do not touch it, and only what stops them rendering their content at
   * all does. Outside the top layer every one of them counts.
   */
  #effect(win: Window, top: boolean): string {
    if (typeof win.getComputedStyle !== 'function') return '';
    for (let e: Element | null = this.host; e; e = e.parentElement) {
      let cs: CSSStyleDeclaration;
      try {
        cs = win.getComputedStyle(e);
      } catch {
        continue;
      }
      const v = (p: string): string => {
        try {
          return (cs.getPropertyValue(p) || '').trim();
        } catch {
          return '';
        }
      };
      const set = (p: string, none: string): boolean => {
        const x = v(p);
        // A browser computes a value. A DOM without a style engine may hand back a keyword or nothing.
        return x !== '' && x !== none && x !== 'initial' && x !== 'inherit' && x !== 'unset' && x !== 'revert';
      };
      if (v('content-visibility') === 'hidden') return 'content-visibility';
      // Nothing of an element that is not rendered is on screen, and neither is anything inside it.
      if (v('display') === 'none') return 'display';
      if (top && e !== this.host) continue;
      const opacity = parseFloat(v('opacity'));
      if (Number.isFinite(opacity) && opacity < 1) return 'opacity';
      if (set('visibility', 'visible')) return 'visibility';
      for (const p of ['filter', 'backdrop-filter', '-webkit-backdrop-filter', 'clip-path', 'mask-image', '-webkit-mask-image', 'transform', 'translate', 'rotate', 'scale']) if (set(p, 'none')) return p.replace('-webkit-', '');
      if (set('mix-blend-mode', 'normal')) return 'mix-blend-mode';
    }
    return '';
  }

  /**
   * May a control that lets an agent do more take this click? Only when the overlay can be
   * relied on and was found that way: a check that had to put the overlay back on top, or
   * move it, found it covered or out of place, and the person made this click on what they saw
   * then. That click is not taken; a later, separate one is. The same holds for the first
   * click after a time in which the overlay could not be relied on: it brings the notice and
   * starts every arming delay over, and is itself not taken. No timer is needed for any of it.
   */
  #mayLoosen(): boolean {
    const before = this.#repairs;
    const sound = this.check();
    if (sound && this.#repairs === before) {
      if (!this.#held) return true;
      // The first click since: say what happened, arm everything anew, and wait for the next.
      this.#recovered();
      return false;
    }
    this.#held = true;
    if (this.#heldTimer === undefined) {
      // A courtesy: the notice comes up by itself once the overlay is sound, without a click.
      this.#heldTimer = every(() => {
        if (this.#destroyed || !this.#held) {
          cancelEvery(this.#heldTimer);
          this.#heldTimer = undefined;
          return;
        }
        const seen = this.#repairs;
        if (this.check() && this.#repairs === seen) this.#recovered();
      }, 400);
    }
    return false;
  }

  /** The overlay can be relied on again after a click was not taken: say so, and arm everything anew. */
  #recovered(): void {
    cancelEvery(this.#heldTimer);
    this.#heldTimer = undefined;
    this.#held = false;
    this.#cardHeld?.();
    if (this.#panel.isOpen) this.#panel.notice(HELD_NOTE);
    this.#armAllow?.();
    this.#panel.rearm();
    this.#panel.settle();
  }

  /**
   * What is past its time goes, by the clock: a prompt past its deadline is a refusal, a
   * "Request withdrawn" notice makes way, a toast or a highlight is taken down. Each of these
   * also has a timer, and a timer may never fire: timer ids belong to the document, and in an
   * app that `reins-electron` adopted a script of the page's own world can clear them all.
   * So nothing here waits on a callback to stop being answerable.
   */
  #sweep(): void {
    if (this.#destroyed) return;
    const t = tick();
    const cur = this.#current;
    if (cur && t >= cur.prompt.deadline) cur.close('timeout');
    // One that waits its turn has its own time too: it ends unshown.
    for (const q of [...this.#prompts]) if (t >= q.deadline) this.#expire(q);
    const hold = this.#hold;
    if (hold && t >= hold.until) this.#endHold(hold);
    if (this.#follow && t >= this.#follow.until) this.#endFollow();
    for (const x of [...this.#toastList]) if (t >= x.until) this.#dropToast(x.el);
    for (const h of [...this.#highlights]) if (t >= h.until) this.#dropHighlight(h);
  }

  // ───────── cursor ─────────

  position(x: number, y: number): void {
    this.#cursor.style.setProperty('transform', `translate3d(${x.toFixed(1)}px,${y.toFixed(1)}px,0)`);
    const el = this.#doc.documentElement;
    const w = el?.clientWidth ?? 0;
    const h = el?.clientHeight ?? 0;
    this.#cursor.classList.toggle('flip-x', w > 0 && x > w - 270);
    this.#cursor.classList.toggle('flip-y', h > 0 && y > h - 56);
  }
  cursorVisible(on: boolean): void {
    this.#cursor.classList.toggle('on', on);
  }
  get cursorShown(): boolean {
    return this.#cursor.classList.contains('on');
  }
  cursorLabel(label: string): void {
    this.#chipText = visible(label);
    this.#showChip();
  }
  /** The cursor's label is the agent's text: it is not on screen while a consent card or its notice is. */
  #showChip(): void {
    this.#chip.textContent = this.#current !== null || this.#hold !== null ? '' : this.#chipText;
  }
  /**
   * `color` must already match COLOR_PATTERN; anything else is ignored. The colour goes on
   * the cursor's own elements through the CSSOM, never into a custom property.
   */
  cursorColor(color: string): void {
    if (!COLOR_PATTERN.test(color)) return;
    const fg = textOn(color);
    this.#cursorTint = { bg: color, fg };
    (this.#cursorPath as SVGElement).style.setProperty('fill', color);
    this.#chip.style.setProperty('background', color);
    this.#chip.style.setProperty('color', fg);
    for (const h of this.#highlights) this.#tint(h.box);
  }
  /** The cursor colour on a highlight box and its tag. */
  #tint(box: HTMLElement): void {
    const t = this.#cursorTint;
    if (!t) return;
    box.style.setProperty('border-color', t.bg);
    const tag = box.firstElementChild as HTMLElement | null;
    tag?.style.setProperty('background', t.bg);
    tag?.style.setProperty('color', t.fg);
  }
  ripple(x: number, y: number): void {
    const r = this.#el('div', 'ripple');
    if (this.#cursorTint) r.style.setProperty('border-color', this.#cursorTint.bg);
    r.style.setProperty('left', `${x.toFixed(1)}px`);
    r.style.setProperty('top', `${y.toFixed(1)}px`);
    this.#root.append(r);
    this.#later(() => r.remove(), 650);
  }

  // ───────── indicator ─────────

  indicator(s: IndicatorState): void {
    this.#paused = s.paused;
    this.#layoutPill(s.panel === true);
    this.#pill.hidden = !s.show;
    this.#pill.classList.toggle('paused', s.paused);
    // Requests that wait: a count next to the names, as for unread chat messages.
    const waiting = Math.max(0, Math.floor(s.waiting ?? 0));
    this.#waitingN = waiting;
    this.#pillWait.hidden = waiting === 0;
    this.#pillWait.textContent = waiting === 0 ? '' : `${waiting} waiting`;
    this.#pillWait.title = waiting === 0 ? '' : waiting === 1 ? 'One request is waiting for your answer' : `${waiting} requests are waiting for your answer`;
    // With nobody attached the indicator is there only for requests to connect, or for actions
    // that can still be undone, and says so:
    // it does not say "AI connected", and it is not calm.
    const idle = s.names.length === 0;
    const c = s.connect ?? { waiting: 0, approved: 0 };
    this.#pill.classList.toggle('idle', idle);
    const undos = Math.max(0, Math.floor(s.undos ?? 0));
    this.#undoOnly = idle && undos > 0;
    this.#pillLead.data = !idle
      ? 'AI connected: '
      : c.waiting > 1
        ? `${c.waiting} requests to connect are waiting`
        : c.waiting === 1
          ? 'An AI agent is waiting to connect'
          : c.approved > 0
            ? 'An AI agent may connect: you approved it'
            : undos > 0
              ? `No AI agent connected. ${undos === 1 ? '1 action' : `${undos} actions`} can still be undone`
              : 'No AI agent connected';
    // Each name in quotation marks with its session id, as everywhere a name stands in a
    // sentence of the overlay's: it cannot finish "AI connected: ...", and two agents with one
    // name are two entries.
    const names = s.names.map((n, i) => agentLabel(n, s.ids?.[i] ?? '', { max: 40 }));
    this.#pillWho.textContent = names.length <= 2 ? names.join(', ') : `${names.slice(0, 2).join(', ')} +${names.length - 2}`;
    // The chip names the most permissive level any attached agent has, and how many have it.
    const levels = (s.levels ?? []).filter((l) => LEVELS.includes(l));
    const top = levels.reduce<Level>((a, l) => (LEVELS.indexOf(l) > LEVELS.indexOf(a) ? l : a), 'strict');
    const shown: Level = levels.some((l) => l === 'auto' || l === 'bypass') ? top : levels.includes('strict') ? 'strict' : 'ask';
    const count = levels.filter((l) => l === shown).length;
    this.#pillLevel.hidden = shown === 'ask';
    this.#pillLevel.className = `lvl ${shown}`;
    this.#pillLevel.textContent = shown === 'ask' ? '' : count < levels.length ? `${LEVEL_LABEL[shown]} (${count} of ${levels.length})` : LEVEL_LABEL[shown];
    this.#pillLevel.title = shown === 'ask' ? '' : `Permission level: ${LEVEL_LABEL[shown]}`;
    // The person's own Allow rules that waive a prompt do what a level would, so the indicator
    // shows them the way it shows that level: it is calm only when every prompt is still asked.
    const approved = s.rules?.approved ?? 0;
    const rules = s.rules && s.rules.n + approved > 0 ? s.rules : undefined;
    this.#pillRules.hidden = rules === undefined;
    this.#pillRules.className = `rul ${rules?.like ?? ''}`.trim();
    const parts: string[] = [];
    if (rules && rules.n > 0) parts.push(rules.n === 1 ? '1 rule' : `${rules.n} rules`);
    if (rules && approved > 0) parts.push(`${approved} approved`);
    // A rule that ends by itself: the indicator says when the first one does.
    const until = rules && rules.n > 0 && typeof rules.until === 'number' ? rules.until : undefined;
    this.#pillRules.textContent = parts.join(', ') + (until === undefined ? '' : ` until ${hhmm(until)}`);
    const why: string[] = [];
    if (rules && rules.n > 0) why.push(`${rules.n === 1 ? 'One of your Allow rules lets an action' : `${rules.n} of your Allow rules let actions`} run without asking you`);
    if (rules && approved > 0) why.push(`${approved === 1 ? 'One action runs' : `${approved} actions run`} without asking because you approved ${approved === 1 ? 'it' : 'them'} earlier`);
    if (until !== undefined) why.push(`${rules!.n === 1 ? 'The rule ends' : 'The first of them ends'} by itself at ${hhmm(until)}`);
    this.#pillRules.title = why.join('. ');
    const calm: Level = shown === 'bypass' || rules?.like === 'bypass' ? 'bypass' : shown === 'auto' || rules?.like === 'auto' ? 'auto' : 'ask';
    this.#pill.classList.toggle('lv-auto', calm === 'auto');
    this.#pill.classList.toggle('lv-bypass', calm === 'bypass');
    this.#pillState.hidden = !s.paused;
    this.#pillFlag.hidden = !s.unverified;
    this.#pauseBtn.textContent = s.paused ? 'Resume' : 'Pause';
    this.#pauseBtn.className = s.paused ? 'primary' : '';
    this.#pauseBtn.setAttribute('aria-label', s.paused ? 'Resume AI control' : 'Pause AI control');
    const ctrls: HTMLElement[] = [];
    if (s.canPause) ctrls.push(this.#pauseBtn);
    if (s.canStop) ctrls.push(this.#stopBtn);
    this.#pillCtrls.replaceChildren(...ctrls);
  }

  // ───────── consent ─────────

  get prompting(): boolean {
    this.#sweep();
    return this.#current !== null;
  }

  /**
   * Let what is past its time go now (`#sweep`): a prompt past its deadline is a refusal. The
   * driver calls this whenever it asks whether a prompt is up, so no timer has to fire for a
   * prompt to end.
   */
  expire(): void {
    this.#sweep();
  }

  /**
   * Ask the person. One prompt at a time; the rest wait their turn. The request's time runs
   * from this call, not from when its card comes up: a card that shows late shows for what is
   * left, and one whose time is up before its turn is never shown. It then ends as `timeout`,
   * as does one nobody answers. Rejects with E_TOO_LARGE, without asking, when the action's
   * arguments cannot be shown on the card in full.
   */
  ask(view: ConsentView, timeoutMs: number, owner?: string): Promise<ConsentAnswer> {
    if (this.#destroyed) return Promise.resolve({ outcome: 'cancel' });
    let argsText: string | undefined;
    if (view.kind === 'action' && view.args !== undefined && !(typeof view.args === 'object' && view.args !== null && !Array.isArray(view.args) && Object.keys(view.args).length === 0)) {
      const t = renderArgs(view.args);
      if (t === null) return Promise.reject(new ReinsError('E_TOO_LARGE', 'the arguments are too large to show for confirmation'));
      argsText = t;
    }
    this.#sweep();
    const ms = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 0;
    return new Promise<ConsentAnswer>((resolve) => {
      const prompt: Prompt = { view, argsText, deadline: tick() + ms, timer: undefined, owner, resolve };
      prompt.timer = this.#later(() => {
        prompt.timer = undefined;
        this.#expire(prompt);
      }, ms);
      this.#prompts.push(prompt);
      if (!this.#current && !this.#hold) this.#next();
      else this.#updateQueueNote();
    });
  }

  /** Answer a prompt's request and stop its deadline timer. */
  #settle(p: Prompt, answer: ConsentAnswer): void {
    if (p.timer !== undefined) {
      cancelLater(p.timer);
      this.#timers.delete(p.timer);
      p.timer = undefined;
    }
    p.resolve(answer);
  }

  /** A prompt's time is up: its card closes if it is the one showing, else it leaves the queue unshown. */
  #expire(p: Prompt): void {
    if (this.#current?.prompt === p) {
      this.#current.close('timeout');
      return;
    }
    const i = this.#prompts.indexOf(p);
    if (i < 0) return;
    this.#prompts.splice(i, 1);
    this.#settle(p, { outcome: 'timeout' });
    this.#updateQueueNote();
  }

  /** Prompts waiting or showing, for one owner or all. */
  pending(owner?: string): number {
    let n = 0;
    for (const p of this.#prompts) if (owner === undefined || p.owner === owner) n++;
    if (this.#current && (owner === undefined || this.#current.prompt.owner === owner)) n++;
    return n;
  }

  /**
   * Refuse queued and showing prompts, for one owner or all. A showing prompt withdrawn for
   * one owner turns into a "Request withdrawn" card for WITHDRAWN_MS before any next card, so
   * a different request cannot take its place under the person's pointer. Cancelling all
   * (Stop, disconnect) closes everything at once.
   */
  cancel(owner?: string): void {
    const keep: Prompt[] = [];
    for (const p of this.#prompts) {
      if (owner === undefined || p.owner === owner) this.#settle(p, { outcome: 'cancel' });
      else keep.push(p);
    }
    this.#prompts = keep;
    if (this.#current && (owner === undefined || this.#current.prompt.owner === owner)) this.#current.close('cancel', owner !== undefined);
    if (owner === undefined && this.#hold) {
      cancelLater(this.#hold.timer);
      this.#timers.delete(this.#hold.timer);
      this.#hold.backdrop.remove();
      this.#hold = null;
      this.#panel.settle();
    }
    if (owner === undefined) this.#putOffFollow();
    this.#updateQueueNote();
    this.#arrange();
    this.#showChip();
    this.#nextNotice();
  }

  #queueNote: HTMLElement | null = null;
  #updateQueueNote(): void {
    if (this.#queueNote) this.#queueNote.textContent = this.#prompts.length ? `${this.#prompts.length} more waiting` : '';
  }

  /**
   * Show the next prompt as a card.
   *
   * What answers a card. A pointer click on Deny, at once. A pointer click on a button that
   * approves, once the card has been up (or has moved) for ALLOW_ARM_MS and the overlay can be
   * relied on. The keyboard only when the person plainly means the card: Enter or Space on a
   * button that has the focus, or Escape to deny, and only when at least ALLOW_ARM_MS have
   * passed since the card came up, since the focus landed on that button and since any other
   * key was pressed, and at least KEY_LOCK_MS since the last key that types. So keys on their
   * way to the page answer nothing: the card takes the focus itself, not a button; Tab does
   * nothing while the card has only just appeared; and while the person goes on typing, the
   * card says that keys do not answer it. Nothing here waits on a timer to be safe: every
   * wait is a time, compared with the clock when a click or a key arrives.
   */
  #next(): void {
    if (this.#destroyed) return;
    // A prompt whose time ran out while it waited its turn (its timer is late, or a notice
    // held it back) is not put to the person.
    let due = this.#prompts.shift();
    while (due && tick() >= due.deadline) {
      this.#settle(due, { outcome: 'timeout' });
      due = this.#prompts.shift();
    }
    if (!due) return;
    const prompt = due;
    const v = prompt.view;
    /** What the person chose beside the answer: offers ticked, and a time limit for a rule. */
    const ticked = new Set<string>();
    const offerBoxes: HTMLButtonElement[] = [];
    let timed = false;
    const doc = this.#doc;
    // Where the person was: in the page, or in the overlay itself (the chat composer, a
    // control of the panel). The prompt takes the focus, and gives it back when it goes.
    const previous = doc.activeElement as HTMLElement | null;
    const previousInner = this.#root.activeElement as HTMLElement | null;
    const previousKey = previousInner?.getAttribute('data-k') ?? null;

    // Nothing an agent drew stays on screen with the card: no toast, no highlight and its
    // label, and (below) no cursor label. What an agent says is on the card, under its name.
    // A notice of the overlay's own about the last answer makes way too.
    this.clear();
    this.#putOffFollow();

    const backdrop = this.#el('div', 'backdrop');
    const card = this.#el('div', 'card');
    card.setAttribute('role', 'alertdialog');
    card.setAttribute('aria-modal', 'true');
    card.setAttribute('aria-labelledby', 'reins-consent-title');
    // The card takes the focus itself: nothing a key could press.
    card.tabIndex = -1;
    backdrop.append(card);

    const head = this.#el('div', 'head');
    const badge = this.#el('div', 'badge');
    const icon = createElementNS(doc, SVG_NS, 'svg');
    icon.setAttribute('viewBox', '0 0 24 24');
    icon.setAttribute('aria-hidden', 'true');
    const ip = createElementNS(doc, SVG_NS, 'path');
    ip.setAttribute('d', 'M5 3.5v15l3.8-3.4 2.4 5.5 2.7-1.2-2.4-5.4h5.2z');
    ip.setAttribute('fill', 'currentColor');
    icon.append(ip);
    badge.append(icon);
    const titles = this.#el('div');
    // The agent's name and reason come from the agent (through the hub). The name is shown
    // quoted, with the agent's session id: it reads as a name, whatever it says, and two
    // agents with one name differ.
    const agent = agentLabel(v.agentName, v.agentId ?? '');
    const h2 = this.#el('h2', undefined, v.kind === 'attach' ? `${agent} wants to control this page` : `${agent} wants to run an action`);
    h2.id = 'reins-consent-title';
    const sub = this.#el('p', 'sub', `${truncate(v.appName, 60)} · AI agent request${v.review ? ` · asked at ${hhmm(v.review.asked)}` : ''}`);
    titles.append(h2, sub);
    head.append(badge, titles);
    card.append(head);
    // Everything between the head and the buttons scrolls when the card is taller than the
    // viewport; Allow then waits until the person has scrolled to the end.
    const body = this.#el('div', 'body');
    card.append(body);
    if (v.unverifiedHub) {
      body.append(
        this.#el(
          'p',
          'warn',
          'Unverified hub: this page cannot confirm that this request comes from your Reins hub. Any program on this computer could be sending it. Allow only if you started this agent yourself.',
        ),
      );
    }

    if (v.kind === 'attach') {
      body.append(this.#el('p', 'lead', 'It asks to:'));
      const ul = this.#el('ul');
      for (const s of v.scopes ?? []) {
        const li = this.#el('li');
        li.append(this.#el('span', 'k', s), this.#el('span', undefined, SCOPE_MEANING[s] ?? s));
        ul.append(li);
      }
      body.append(ul);
      if (v.tripped) body.append(this.#el('p', 'warn', v.tripped));
      // What the person tightened before stays, whatever the agent calls itself now. The words
      // are the overlay's; an action's name is the app's.
      if (v.kept && v.kept.length) {
        const kept = this.#el('div', 'kept');
        kept.append(this.#el('p', 'lead', v.keptWhy ?? 'What you set before stays for this agent:'));
        const kl = this.#el('ul');
        for (const line of v.kept) kl.append(this.#el('li', undefined, visible(truncate(line, 120))));
        kept.append(kl);
        body.append(kept);
      }
      // What the app offers to allow without asking each time: every box unticked, and a tick
      // changes nothing until Allow has been confirmed on the step that names what was ticked.
      if (v.offers && v.offers.length) {
        const box = this.#el('div', 'offers');
        box.setAttribute('role', 'group');
        box.setAttribute('aria-label', 'Without asking each time');
        box.append(this.#el('p', 'lead', 'Without asking each time'), this.#el('p', 'note', `Optional. Tick an action to let ${agent} run it without asking you, with any arguments. Nothing is ticked for you.`));
        for (const o of v.offers) {
          const b = this.#button('', 'offer', (e) => toggleOffer(o.name, b, e));
          b.setAttribute('role', 'checkbox');
          b.setAttribute('aria-checked', 'false');
          b.setAttribute('data-k', `offer:${o.name}`);
          b.append(this.#el('span', 'bx'), this.#el('span', 'on', truncate(o.name, 80)));
          if (o.risk !== 'safe') b.append(this.#el('span', `risk ${o.risk}`, o.risk));
          if (o.description) b.append(this.#el('span', 'od', truncate(o.description, 160)));
          box.append(b);
          offerBoxes.push(b);
        }
        body.append(box);
      }
      if (v.offersHeld && v.offersHeld.length) {
        body.append(this.#el('p', 'held-offers', `Not offered here, because what you set before stays: ${v.offersHeld.map((n) => truncate(n, 80)).join(', ')}.`));
      }
    } else if (v.action) {
      const name = this.#el('p', 'action', truncate(v.action.name, 80));
      if (v.action.risk !== 'safe') name.append(this.#el('span', `risk ${v.action.risk}`, v.action.risk));
      body.append(name);
      if (v.action.description) body.append(this.#el('p', 'desc', truncate(v.action.description, 300)));
      // The rate cap: the action would have run unasked, and has done so as often as the app
      // lets it. The words are the overlay's.
      const whyOf = (b: Waiver): string => (b.by === 'rule' ? 'your rule allows it' : b.by === 'remembered' ? 'you approved it earlier' : `the ${LEVEL_LABEL[b.level ?? 'auto']} level lets it`);
      const staysOf = (b: Waiver): string => (b.by === 'rule' ? 'your rule stays' : b.by === 'remembered' ? 'your earlier approval stays' : 'the level stays');
      if (v.burst) {
        const b = v.burst;
        const why = whyOf(b);
        const stays = staysOf(b);
        body.append(
          this.#el(
            'p',
            'burst',
            `${agent} has run this action ${b.n} times in the last ${span(b.perMs)} without asking you, because ${why}. That is as often as this app lets it go unasked, so it asks now. Allow runs it once more and starts the count again; ${stays}.`,
          ),
        );
      }
      // Nothing that lets the action run unasked covers a call with a value from content others
      // wrote. The words are the overlay's here too.
      if (v.despite) {
        body.append(
          this.#el(
            'p',
            'burst despite',
            `${agent} may run this action without asking you, because ${whyOf(v.despite)}. This call asks because a value in it also appears in content others wrote. Allow runs this one call; ${staysOf(v.despite)}.`,
          ),
        );
      }
      // The complete listing: every key and every value in full, invisible characters escaped.
      // Each line is a box of its own that clips what it paints: nothing in one argument
      // reaches over another.
      if (prompt.argsText !== undefined) {
        const pre = this.#el('pre');
        const lines = prompt.argsText.split('\n');
        lines.forEach((line, i) => pre.append(this.#el('span', 'ln', i < lines.length - 1 ? `${line}\n` : line)));
        body.append(pre);
      }
      // Which of those values also stand in content others wrote. Like the preview it is in the
      // part of the card that has to be read to its end.
      if (v.borrowed && v.borrowed.length) {
        const box = this.#el('div', 'borrowed');
        box.append(this.#el('p', 'lead', 'Also in content others wrote, which this agent was able to read:'));
        for (const line of borrowedLines(v.borrowed)) box.append(this.#el('p', 'ln', line));
        body.append(box);
      }
      // What the call would change, as the app tells it: said to be the app's word, one line
      // for the summary and one for each change. It stands in the part of the card that has
      // to be read to its end before Allow is active.
      if (v.preview) {
        const box = this.#el('div', 'preview');
        box.append(this.#el('p', 'lead', `What ${visible(truncate(oneLine(v.appName), 60))} says this will do`));
        for (const line of previewLines(v.preview)) box.append(this.#el('p', 'ln', line));
        body.append(box);
      }
      // Said to be the app's word as well: only the app can make it true.
      if (v.undoMs !== undefined && v.undoMs > 0) {
        body.append(this.#el('p', 'undo', `${visible(truncate(oneLine(v.appName), 60))} says you can undo this for ${span(v.undoMs)} after it runs.`));
      }
    }
    if (v.reason) body.append(this.#el('p', 'reason', `“${visible(truncate(v.reason, 240))}”`));

    const more = this.#el('p', 'more', 'Scroll to the end to review everything before allowing.');
    more.hidden = true;
    const foot = this.#el('div', 'foot');
    const timer = this.#el('span', 'timer');
    this.#queueNote = this.#el('span', 'queue');
    let finished = false;
    const shownAt = tick();
    // What is left of the request's time: it ran while the prompt waited its turn.
    const deadline = prompt.deadline;
    /** Past its deadline the card is no longer answerable, whether or not its timer ever fired. */
    const over = (): boolean => {
      if (finished) return true;
      if (tick() < deadline) return false;
      close('timeout');
      return true;
    };
    // Allow ignores activation (pointer or keyboard) until it is armed, so a click or key
    // press already under way when the card appears cannot approve it, and, while the body
    // overflows, until the person has scrolled to the end of it. What they have read stays
    // read: when the body grows (the second step is drawn inside it), only what is new has
    // to be scrolled to. Without layout (scrollHeight 0) nothing overflows and only the
    // arming delay applies.
    let armedAt = 0;
    let armTimer: Timer | undefined;
    /** How far down the body the person has seen, in its own coordinates. */
    let readTo = 0;
    const overflows = () => body.scrollHeight - body.clientHeight > 2;
    /** What is in view has been seen. */
    const noteRead = (): void => {
      readTo = Math.max(readTo, body.scrollTop + body.clientHeight);
    };
    const unread = () => overflows() && readTo < body.scrollHeight - 2;
    const arming = () => tick() < armedAt;
    const waiting = () => arming() || unread();

    // ── the keyboard ──
    /** From when a key may answer the card. Every key that is not itself an answer moves it on. */
    let keysAt = shownAt + ALLOW_ARM_MS;
    /** Until when keys that type keep the keyboard from answering. What was typed just before the card came up counts. */
    let lockUntil = this.#typedAt + KEY_LOCK_MS;
    if (lockUntil > keysAt) keysAt = lockUntil;
    /** A key press that was not taken is under way: a click it still makes is not taken either. */
    let keyOff = false;
    let keyTimer: Timer | undefined;
    let keysNote: HTMLElement | null = null;
    /** Every button of the card, on either step. */
    const buttons: HTMLButtonElement[] = [];
    const keysOpen = (): boolean => tick() >= keysAt;
    const showKeys = (): void => {
      if (finished) return;
      const locked = tick() < lockUntil;
      if (locked && !keysNote) {
        keysNote = this.#el('p', 'keys', KEYS_NOTE);
        keysNote.setAttribute('role', 'status');
        card.insertBefore(keysNote, foot);
      }
      if (keysNote) keysNote.hidden = !locked;
      refresh();
      if (keyTimer) {
        cancelLater(keyTimer);
        this.#timers.delete(keyTimer);
        keyTimer = undefined;
      }
      // Look again when the wait is over. The clock decides what a key does; this only redraws.
      const left = Math.max(keysAt, lockUntil) - tick();
      if (left > 0) {
        keyTimer = this.#later(() => {
          keyTimer = undefined;
          showKeys();
        }, left + 5);
      }
    };
    const delay = (ms: number): void => {
      const t = tick() + ms;
      if (t > keysAt) keysAt = t;
      showKeys();
    };
    const lock = (): void => {
      lockUntil = tick() + KEY_LOCK_MS;
      delay(KEY_LOCK_MS);
    };
    /** A click the keyboard made (`detail` 0) from a key press that was not taken. */
    const fromRefusedKey = (e: MouseEvent): boolean => keyOff && e.detail === 0;

    // Deny takes a pointer click at once. By the keyboard it follows the rule above, like
    // every button of the card.
    const deny = this.#button('Deny', '', (e) => {
      if (fromRefusedKey(e) || over()) return;
      close('deny');
    });
    // "Later" puts the request off: it waits in the panel's list, and nothing runs. Like Deny
    // it approves nothing, so a pointer click is taken at once.
    const later = v.later
      ? this.#button('Later', 'quiet', (e) => {
          if (fromRefusedKey(e) || over()) return;
          close('later');
        })
      : null;
    if (later) later.title = v.review ? 'Leave this request in the waiting list' : 'Put this request in the waiting list and answer it later';
    // A tick on an offer. Unticking takes effect at once; ticking is taken like a press on
    // Allow: not while the card has only just appeared or moved, and not while the overlay
    // cannot be relied on.
    const toggleOffer = (name: string, b: HTMLButtonElement, e: MouseEvent): void => {
      if (fromRefusedKey(e) || over() || step !== 'main') return;
      const on = !ticked.has(name);
      if (on && (arming() || !this.#mayLoosen())) return;
      if (on) ticked.add(name);
      else ticked.delete(name);
      b.setAttribute('aria-checked', String(on));
    };
    // Says so, once the page no longer covers the card, when a click on it was not taken.
    let heldNote: HTMLElement | null = null;
    const showHeld = (): void => {
      if (heldNote || finished) return;
      heldNote = this.#el('p', 'held', HELD_NOTE);
      heldNote.setAttribute('role', 'status');
      card.insertBefore(heldNote, foot);
    };
    this.#cardHeld = showHeld;
    /** Every button that approves something, on either step of the card. */
    const approving: HTMLButtonElement[] = [];
    /** The button has the keyboard's focus and keys do not answer yet: it shows as waiting. */
    const keyWait = (b: HTMLButtonElement): boolean => {
      if (keysOpen() || this.#root.activeElement !== b) return false;
      try {
        return b.matches(':focus-visible');
      } catch {
        return false;
      }
    };
    const refresh = () => {
      noteRead();
      const wait = waiting();
      for (const b of approving) {
        const w = wait || keyWait(b);
        b.classList.toggle('wait', w);
        if (w) b.setAttribute('aria-disabled', 'true');
        else b.removeAttribute('aria-disabled');
      }
      more.hidden = !unread();
      if (overflows()) body.tabIndex = 0;
    };
    // Nothing on this card approves while the overlay cannot be relied on (`check()`): what
    // the person would be approving may not be what they see.
    // Whatever lets the agent do more than this one request takes two presses: the first
    // shows what will run without asking, the second, armed again, sets it. That is "Always
    // allow" on an action card (the person's rule `allow` for this action and agent), and
    // Allow on an attach card where offers are ticked. On the second step the person also
    // chooses how long, where the app has a time limit: until this agent disconnects, or for
    // that time.
    let step: 'main' | 'more' = 'main';
    const allowMs = typeof v.allowMs === 'number' && v.allowMs > 0 ? v.allowMs : 0;
    const allow = this.#button('Allow', 'primary', (e) => {
      if (fromRefusedKey(e) || over() || waiting() || !this.#mayLoosen()) return;
      if (ticked.size > 0) setStep('more');
      else close('allow');
    });
    approving.push(allow);
    const extra: HTMLButtonElement[] = [];
    const moreNote = this.#el('div', 'always');
    moreNote.hidden = true;
    /** The choice of how long, drawn afresh whenever it changes: its buttons are buttons of the card. */
    let durButtons: HTMLButtonElement[] = [];
    let durEl: HTMLElement | null = null;
    const offersOn = v.kind === 'attach' && offerBoxes.length > 0;
    const alwaysOn = v.kind === 'action' && v.action !== undefined && v.always === true;
    const back = this.#button('Back', '', (e) => {
      if (fromRefusedKey(e) || over()) return;
      setStep('main');
    });
    back.hidden = true;
    const confirmMore = this.#button(offersOn ? 'Allow with these' : 'Always allow', 'primary', (e) => {
      if (fromRefusedKey(e) || over() || waiting() || !this.#mayLoosen()) return;
      close(offersOn ? 'allow' : 'always');
    });
    confirmMore.hidden = true;
    const always = alwaysOn
      ? this.#button('Always allow', '', (e) => {
          if (fromRefusedKey(e) || over() || waiting() || !this.#mayLoosen()) return;
          setStep('more');
        })
      : null;
    /** What the second step says: what will run without asking, for whom and how long. */
    const drawMore = (): void => {
      const how = timed ? `for ${span(allowMs)}; after that it asks again` : 'until this agent disconnects';
      const kids: Node[] = [];
      if (alwaysOn && v.action) {
        kids.push(createTextNode(doc, `Always allow ${truncate(v.action.name, 80)} for ${agent}? It will then run without asking you, with any arguments, ${how}. You can change this from the "AI connected" indicator.`));
      } else {
        const names = (v.offers ?? []).map((o) => o.name).filter((n) => ticked.has(n));
        kids.push(createTextNode(doc, `Allow ${agent} to connect, and to run ${names.length === 1 ? 'this action' : 'these actions'} without asking you, with any arguments, ${how}?`));
        const ul = this.#el('ul');
        for (const n of names) ul.append(this.#el('li', undefined, truncate(n, 80)));
        kids.push(ul, createTextNode(doc, 'You can change this from the "AI connected" indicator.'));
      }
      moreNote.replaceChildren(...kids);
      confirmMore.textContent = offersOn ? 'Allow with these' : timed ? `Allow for ${span(allowMs)}` : 'Always allow';
      // The choice of how long is drawn again: what is checked changed.
      for (const b of durButtons) {
        const i = buttons.indexOf(b);
        if (i >= 0) buttons.splice(i, 1);
      }
      durButtons = [];
      if (allowMs > 0) {
        const choice = durationChoice(this.#kit, allowMs, timed, (t, e) => {
          if (fromRefusedKey(e) || over() || step !== 'more' || t === timed) return;
          // The longer of the two lets the agent do more: taken like a press on Allow.
          if (!t && (arming() || !this.#mayLoosen())) return;
          timed = t;
          drawMore();
          arm();
          delay(ALLOW_ARM_MS);
        });
        durButtons = choice.buttons;
        buttons.push(...durButtons);
        if (durEl) durEl.replaceWith(choice.el);
        else moreNote.after(choice.el);
        durEl = choice.el;
        durEl.hidden = step !== 'more';
      }
    };
    const setStep = (to: 'main' | 'more'): void => {
      step = to;
      const on = to === 'more';
      if (on) drawMore();
      moreNote.hidden = !on;
      if (durEl) durEl.hidden = !on;
      if (always) always.hidden = on;
      allow.hidden = on;
      if (later) later.hidden = on;
      back.hidden = !on;
      confirmMore.hidden = !on;
      if (rememberNote) rememberNote.hidden = on;
      // The step is the last thing in the body: bring its top into view. What was read above
      // it stays read; where the step is taller than the body, the rest has to be scrolled to.
      if (on) {
        try {
          body.scrollTop += moreNote.getBoundingClientRect().top - body.getBoundingClientRect().top;
        } catch {
          // no layout
        }
      }
      arm();
      delay(ALLOW_ARM_MS);
      // The buttons changed places: the focus goes back to the card, which answers nothing.
      try {
        card.focus({ preventScroll: true });
      } catch {
        // ignore
      }
    };
    if (always) {
      approving.push(always);
      extra.push(always);
    }
    if (alwaysOn || offersOn) {
      approving.push(confirmMore);
      extra.push(back, confirmMore);
    }
    // With `consent.remember: session` an approval is kept: say so where the person approves.
    let rememberNote: HTMLElement | null = null;
    if (v.kind === 'action' && v.action && v.remembers) {
      rememberNote = this.#el('p', 'remember', `Allow is remembered: ${agent} may then run ${truncate(v.action.name, 80)} again without asking, with any arguments, until it disconnects. The "AI connected" indicator shows it, and you can take it back there.`);
    }
    buttons.push(deny, ...(later ? [later] : []), ...extra, allow, ...offerBoxes);
    listen(
      body,
      'scroll',
      () => refresh(),
      { passive: true },
    );
    const arm = () => {
      armedAt = tick() + ALLOW_ARM_MS;
      if (armTimer) {
        cancelLater(armTimer);
        this.#timers.delete(armTimer);
      }
      armTimer = this.#later(() => {
        armTimer = undefined;
        // The delay has run. Do not ask the clock again: a timer can fire a moment before
        // the clock reaches the time it was set for, and Allow would then look inactive for good.
        armedAt = 0;
        refresh();
      }, ALLOW_ARM_MS);
      refresh();
    };
    arm();
    // The card moved, or was put back on top: what it shows is new to the person again.
    this.#armAllow = () => {
      arm();
      delay(ALLOW_ARM_MS);
    };
    // The foot: what happens if nobody answers, then the buttons. What refuses or puts off is
    // on the left, what approves on the right, the plain Allow last.
    const meta = this.#el('div', 'meta');
    meta.append(timer, this.#queueNote);
    const btns = this.#el('div', 'btns');
    const refusing = this.#el('span', 'bl');
    refusing.append(deny, ...(later ? [later] : []));
    const approves = this.#el('span', 'br');
    approves.append(...extra, allow);
    btns.append(refusing, approves);
    foot.append(meta, btns);
    // The second step, and the choice of how long under it, are drawn inside the body: they
    // scroll with it, and leave the card's foot where it is on a short screen.
    if (alwaysOn || offersOn) body.append(moreNote);
    card.append(more);
    if (rememberNote) card.append(rememberNote);
    card.append(foot);
    this.#updateQueueNote();

    const countdown = () => {
      if (over()) return;
      const left = Math.max(0, Math.ceil((deadline - tick()) / 1000));
      // What happens when nobody answers: it stays in the list, it goes there, or it is refused.
      timer.textContent = v.review ? `Stays in the waiting list. This closes in ${left} s` : v.later ? `Goes to the waiting list in ${left} s` : `Denies automatically in ${left} s`;
    };
    const interval = every(countdown, 1000);

    /**
     * A key was pressed while the card is up. `inside`: the focus is in the card, and this is
     * the card's own listener, which sees the key's real target. A key is an answer only as
     * the rule above says; any other key starts the wait over, and one that types starts the
     * longer one.
     */
    const onKey = (e: KeyboardEvent, inside: boolean): void => {
      if (over()) return;
      const k = e.key;
      const target = inside ? (e.target as Element | null) : null;
      const onButton = target !== null && buttons.includes(target as HTMLButtonElement);
      const activates = k === 'Enter' || k === ' ' || k === 'Spacebar';
      const answers = (inside && activates && onButton) || (k === 'Escape' && !this.#panelFocused());
      if (answers && !e.repeat && keysOpen()) {
        keyOff = false;
        return;
      }
      if (typesText(e, onButton)) lock();
      else delay(ALLOW_ARM_MS);
      if (!inside) return;
      // While the card has only just appeared Tab moves nothing: the focus stays on the card.
      if (k === 'Tab' && tick() < shownAt + ALLOW_ARM_MS) prevent(e);
      // No click comes of a key press that was not taken; should the browser make one all
      // the same, that is not taken either.
      if (activates && onButton) {
        keyOff = true;
        prevent(e);
      }
    };
    // One key press is looked at once, by whichever listener meets it first: the window's
    // (focus outside the card), the document's (Escape, which it handles before the card
    // does), or the card's own on the way down, before any button sees the key.
    let seenKey: KeyboardEvent | null = null;
    const noteKey = (e: KeyboardEvent, inside: boolean): void => {
      if (seenKey === e) return;
      seenKey = e;
      onKey(e, inside);
    };
    this.#cardKey = (e) => noteKey(e, false);
    listen(card, 'keydown', (e: KeyboardEvent) => {
      if (trustedAt(e, card)) noteKey(e, true);
    }, true);
    listen(card, 'keyup', (e: KeyboardEvent) => {
      // Space presses on release: only after that is a key press that was not taken over.
      if (trustedAt(e, card)) this.#later(() => (keyOff = false), 0);
    }, true);
    // The focus landing on a button starts its wait afresh, however it got there.
    listen(card, 'focusin', (e: FocusEvent) => {
      if (buttons.includes(e.target as HTMLButtonElement)) delay(ALLOW_ARM_MS);
    });

    // Escape denies while the prompt is up, wherever the focus is, under the same rule as
    // every other key: not on a card that has only just appeared, not while the person is
    // typing, and never from a key that is held down.
    const escape = (e: KeyboardEvent) => {
      // With focus in the open panel, Escape closes the panel and answers nothing.
      if (this.#panelFocused() || e.key !== 'Escape') return;
      prevent(e);
      stop(e);
      if (e.repeat || !keysOpen() || over()) return;
      close('deny');
    };
    const onCardKey = (e: KeyboardEvent) => {
      // Keys inside the card stay inside.
      stop(e);
      if (!trustedAt(e, card)) return;
      noteKey(e, true);
      escape(e);
    };
    const onDocKey = (e: KeyboardEvent) => {
      if (!trustedAt(e, doc) || e.key !== 'Escape') return;
      // Escape stops here: it is counted as a key press before it is, or is not, an answer.
      noteKey(e, card.contains(this.#root.activeElement));
      escape(e);
    };
    listen(card, 'keydown', onCardKey);
    listen(doc, 'keydown', onDocKey, true);
    listen(backdrop, 'click', stop);
    const win = doc.defaultView;
    if (win) listen(win, 'resize', refresh, { passive: true });

    const close = (outcome: ConsentOutcome, withdrawn = false) => {
      if (finished) return;
      finished = true;
      cancelEvery(interval);
      if (armTimer) {
        cancelLater(armTimer);
        this.#timers.delete(armTimer);
      }
      if (keyTimer) {
        cancelLater(keyTimer);
        this.#timers.delete(keyTimer);
      }
      this.#armAllow = null;
      if (this.#cardHeld === showHeld) this.#cardHeld = null;
      if (this.#cardEl === card) {
        this.#cardEl = null;
        this.#cardKey = null;
      }
      this.#observe(card, false);
      unlisten(doc, 'keydown', onDocKey, true);
      if (win) unlisten(win, 'resize', refresh);
      this.#current = null;
      this.#queueNote = null;
      if (withdrawn && !this.#destroyed) this.#withdrawn(backdrop, card);
      else backdrop.remove();
      this.#arrange();
      this.#showChip();
      // What was under the card is under the pointer now: a click that was on its way to the
      // card must not land on a control of the panel that lets an agent do more.
      this.#panel.settle();
      const answer: ConsentAnswer = { outcome };
      if (outcome === 'allow' && step === 'more' && ticked.size > 0) answer.rules = (v.offers ?? []).map((o) => o.name).filter((n) => ticked.has(n));
      if ((outcome === 'always' || answer.rules !== undefined) && timed && allowMs > 0) answer.ms = allowMs;
      this.#settle(prompt, answer);
      // Give the focus back to where the person was: in the overlay (the chat composer, a
      // control of the panel, or what was drawn in its place), else in the page.
      let back: HTMLElement | null = null;
      if (previousInner && previousInner.isConnected && this.#root.contains(previousInner)) back = previousInner;
      else if (previousKey !== null) back = Array.from(this.#root.querySelectorAll<HTMLElement>('[data-k]')).find((x) => x.getAttribute('data-k') === previousKey) ?? null;
      if (!back && previousInner && this.#panel.isOpen) back = this.#openBtn;
      if (!back && previous && previous !== this.host && previous.isConnected) back = previous;
      try {
        if (back && typeof back.focus === 'function') back.focus({ preventScroll: true });
      } catch {
        // ignore
      }
      if (this.#prompts.length && !this.#hold) this.#next();
      this.#nextNotice();
    };
    this.#current = { prompt, close };
    this.#cardEl = card;
    // Below the indicator (also by z-index), so Pause and Stop stay visible and usable. The
    // card ends 72 px above the bottom edge and the indicator, which comes after the backdrop,
    // has only a tight shadow while one is there (`.backdrop~.pill`): the visibility observer
    // counts what an element paints outside its box, a wide shadow over the card included.
    this.#root.insertBefore(backdrop, this.#pill);
    this.#observe(card, true);
    this.#arrange();
    this.#showChip();
    countdown();
    showKeys();
    try {
      card.focus({ preventScroll: true });
    } catch {
      // ignore
    }
  }

  /**
   * Replace a withdrawn prompt's card with a "Request withdrawn" notice that has no Allow
   * button, and hold any next card back for WITHDRAWN_MS: a click or key press aimed at the
   * old card cannot approve a different request that appears in its place.
   */
  #withdrawn(backdrop: HTMLElement, card: HTMLElement): void {
    if (this.#hold) {
      cancelLater(this.#hold.timer);
      this.#timers.delete(this.#hold.timer);
      this.#hold.backdrop.remove();
    }
    card.className = 'card withdrawn';
    card.removeAttribute('aria-labelledby');
    card.setAttribute('aria-label', 'Request withdrawn');
    const head = this.#el('div', 'head');
    const titles = this.#el('div');
    titles.append(this.#el('h2', undefined, 'Request withdrawn'), this.#el('p', 'sub', 'This request is no longer waiting for an answer. Nothing was approved.'));
    head.append(titles);
    card.replaceChildren(head);
    const hold = {
      backdrop,
      until: tick() + WITHDRAWN_MS,
      timer: this.#later(() => this.#endHold(hold), WITHDRAWN_MS),
    };
    this.#hold = hold;
    this.#showChip();
  }

  /** The "Request withdrawn" notice has had its time: it goes, and the next card may come. */
  #endHold(hold: { backdrop: HTMLElement; timer: Timer; until: number }): void {
    if (this.#hold !== hold) return;
    cancelLater(hold.timer);
    this.#timers.delete(hold.timer);
    this.#hold = null;
    hold.backdrop.remove();
    this.#arrange();
    this.#showChip();
    // The notice is gone from over the panel: nothing there takes a click that was meant for it.
    this.#panel.settle();
    if (this.#prompts.length && !this.#current) this.#next();
    this.#nextNotice();
  }

  // ───────── follow-up notices ─────────

  /**
   * Say what just happened, in the overlay's own words, with at most two things the person may
   * do about it. It asks nothing: it is no dialog, takes no focus, holds nothing back and goes
   * by itself after `FOLLOW_MS`, judged by the clock. It is not shown next to a prompt, and a
   * prompt that comes up takes it down. Its buttons take the person's own click, and none for
   * the first ALLOW_ARM_MS: a click on its way to the card that was just answered presses
   * nothing here. One with `keep` is not lost to any of this (see `FollowUp.keep`).
   */
  followUp(f: FollowUp): void {
    if (this.#destroyed) return;
    this.#sweep();
    if (f.keep) {
      const same = (x: FollowUp | undefined): boolean => x !== undefined && x.key === f.key;
      if (same(this.#follow?.kept) || this.#keptNotices.some(same) || this.#keptNotices.length >= MAX_KEPT_NOTICES) return;
      this.#keptNotices.push(f);
      this.#nextNotice();
      return;
    }
    if (this.#promptUp || this.#follow?.kept) return;
    this.#showFollow(f);
  }

  get #promptUp(): boolean {
    return this.#current !== null || this.#hold !== null || this.#prompts.length > 0;
  }

  /** Show the oldest notice with `keep` that waits, unless a prompt or another such notice is there. */
  #nextNotice(): void {
    if (this.#destroyed || this.#promptUp || this.#follow?.kept) return;
    const f = this.#keptNotices.shift();
    if (f) this.#showFollow(f);
  }

  /** The notice makes way for a prompt or for Stop. One with `keep` comes back afterwards, for its whole time. */
  #putOffFollow(): void {
    const kept = this.#follow?.kept;
    this.#dropFollow();
    if (kept) this.#keptNotices.unshift(kept);
  }

  /** The notice has had its time, or the person closed it: the next one with `keep` comes. */
  #endFollow(): void {
    const kept = this.#follow?.kept;
    this.#dropFollow();
    this.#nextNotice();
    if (kept && !this.#follow) kept.then?.();
  }

  #showFollow(f: FollowUp): void {
    this.#dropFollow();
    const box = this.#el('div', f.keep ? 'follow warn' : 'follow');
    box.setAttribute('role', 'status');
    const text = this.#el('p', undefined, f.text);
    const row = this.#el('div', 'fb');
    const shown = tick();
    const mine = (): boolean => this.#follow?.el === box && tick() >= shown + ALLOW_ARM_MS;
    const close = this.#button('Close', 'quiet', () => {
      // One that comes up by itself is not closed by a click that was meant for what was there before.
      if (f.keep && !mine()) return;
      if (this.#follow?.el === box) this.#endFollow();
    });
    close.setAttribute('data-k', 'follow:close');
    const say = (said: string, ms: number): void => {
      text.textContent = said;
      row.replaceChildren(close);
      this.#stayFollow(box, ms);
    };
    for (const a of (f.actions ?? []).slice(0, 2)) {
      const b = this.#button(a.label, '', () => {
        if (!mine()) return;
        const said = a.run();
        if (said === true) return;
        if (typeof said !== 'string') {
          this.#endFollow();
          return;
        }
        // Done: it says so for a moment, with nothing left to press but Close.
        say(said, FOLLOW_DONE_MS);
      });
      b.setAttribute('data-k', `follow:${a.k}`);
      row.append(b);
    }
    row.append(close);
    box.append(text, row);
    this.#follow = { el: box, until: 0, timer: this.#later(() => {}, 0), key: f.key, say, kept: f.keep ? f : undefined };
    this.#stayFollow(box, typeof f.ms === 'number' && f.ms > 0 ? f.ms : FOLLOW_MS);
    this.#placeFollow();
  }

  /** The key of the follow-up notice that is showing, when it has one. */
  get followKey(): string | undefined {
    this.#sweep();
    return this.#follow?.key;
  }

  /**
   * The notice with this key now says something else, with nothing left to press but Close, and
   * goes after `ms`. Returns false when it is not showing: nothing is shown then.
   */
  followSay(key: string, text: string, ms = FOLLOW_DONE_MS): boolean {
    if (this.#destroyed || this.followKey !== key) return false;
    this.#follow!.say(text, ms);
    return true;
  }

  /** The follow-up notice stays this long from now. */
  #stayFollow(box: HTMLElement, ms: number): void {
    const f = this.#follow;
    if (!f || f.el !== box) return;
    cancelLater(f.timer);
    this.#timers.delete(f.timer);
    f.until = tick() + ms;
    f.timer = this.#later(() => {
      if (this.#follow?.el === box) this.#endFollow();
    }, ms);
  }

  /** Where the follow-up notice is: inside the open panel, else over the indicator. */
  #placeFollow(): void {
    const f = this.#follow;
    if (!f) return;
    if (this.#panel.isOpen) this.#panel.aside(f.el);
    else {
      this.#panel.aside(null);
      this.#root.insertBefore(f.el, this.#pill);
    }
  }

  #dropFollow(): void {
    const f = this.#follow;
    if (!f) return;
    this.#follow = null;
    cancelLater(f.timer);
    this.#timers.delete(f.timer);
    this.#panel.aside(null);
    f.el.remove();
  }

  /**
   * Open the panel on the Chat tab with one agent addressed. Called from a click of the person
   * on a control of the overlay (the follow-up after a refusal), never by itself.
   */
  openChat(ag: string): void {
    if (this.#destroyed || !this.#chat) return;
    this.#panel.show(this.#chat.id);
    this.#chat.address(ag);
  }

  // ───────── toasts and highlights ─────────

  /** A toast always carries a caption naming the agent, so it cannot pass as the app's or the browser's. */
  toast(text: string, kind: ToastKind, ms: number, from: string): void {
    this.#sweep();
    // Nothing an agent drew stands on screen with a consent card.
    if (this.#current !== null || this.#hold !== null) return;
    const t = this.#el('div', `toast ${kind}`);
    t.append(this.#el('span', 'from', `From AI agent ${visible(truncate(from || 'unnamed', 40))}`), this.#el('span', 'msg', visibleLines(text)));
    this.#toasts.append(t);
    this.#toastList.push({ el: t, until: tick() + ms + 320 });
    while (this.#toastList.length > 4) this.#dropToast(this.#toastList[0]!.el);
    this.#later(() => {
      t.classList.add('out');
      this.#later(() => this.#dropToast(t), 320);
    }, ms);
  }

  #dropToast(el: HTMLElement): void {
    el.remove();
    const i = this.#toastList.findIndex((x) => x.el === el);
    if (i >= 0) this.#toastList.splice(i, 1);
  }

  highlight(target: Element, label: string, ms: number): void {
    this.#sweep();
    if (this.#current !== null || this.#hold !== null) return;
    const existing = this.#highlights.find((h) => h.target === target);
    if (existing) this.#dropHighlight(existing);
    const box = this.#el('div', 'hl');
    box.append(this.#el('span', 'tag', visible(label)));
    this.#tint(box);
    this.#hls.append(box);
    const h: Highlight = { target, box, until: tick() + ms + 260, timer: this.#later(() => this.#dropHighlight(h, true), ms) };
    this.#highlights.push(h);
    if (this.#highlights.length === 1) {
      const win = this.#doc.defaultView;
      if (win) {
        listen(win, 'scroll', this.#onScroll, { capture: true, passive: true });
        listen(win, 'resize', this.#onScroll, { passive: true });
      }
    }
    this.#placeHighlights();
  }

  #dropHighlight(h: Highlight, fade = false): void {
    cancelLater(h.timer);
    this.#timers.delete(h.timer);
    const i = this.#highlights.indexOf(h);
    if (i >= 0) this.#highlights.splice(i, 1);
    if (fade) {
      h.box.classList.add('out');
      this.#later(() => h.box.remove(), 260);
    } else h.box.remove();
    if (!this.#highlights.length) {
      const win = this.#doc.defaultView;
      if (win) {
        unlisten(win, 'scroll', this.#onScroll, { capture: true });
        unlisten(win, 'resize', this.#onScroll);
      }
    }
  }

  #placeHighlights(): void {
    for (const h of [...this.#highlights]) {
      if (!h.target.isConnected) {
        this.#dropHighlight(h);
        continue;
      }
      const r = h.target.getBoundingClientRect();
      const s = h.box.style;
      s.setProperty('transform', `translate(${(r.left - 4).toFixed(1)}px,${(r.top - 4).toFixed(1)}px)`);
      s.setProperty('width', `${(r.width + 8).toFixed(1)}px`);
      s.setProperty('height', `${(r.height + 8).toFixed(1)}px`);
    }
  }

  clear(): void {
    for (const h of [...this.#highlights]) this.#dropHighlight(h);
    this.#toasts.replaceChildren();
    this.#toastList = [];
  }
}
