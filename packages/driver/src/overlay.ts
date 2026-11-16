/**
 * The driver's own UI: one host element on <html>, marked `data-reins="ignore"`, with a
 * closed shadow root holding the cursor, the control indicator, consent prompts, toasts
 * and highlights.
 *
 * Built for a strict CSP (`style-src 'self'`): styles come from a constructable
 * stylesheet, and positions are set through the CSSOM (`style.setProperty`), never
 * through a `style` attribute. Every dynamic string is inserted with `textContent`, and
 * every string an agent or the hub wrote is passed through `visible` first.
 * Controls act on trusted input only, so neither an agent nor synthetic events can
 * press them.
 */
import { COLOR_PATTERN, ReinsError } from '@reins/core';
import type { Risk, Scope, ToastKind } from '@reins/core';
import type { CursorView } from './motion.js';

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

/** Allow ignores activation for this long after a card appears (or moves). */
export const ALLOW_ARM_MS = 500;

export const SCOPE_MEANING: Record<Scope, string> = {
  observe: 'See what is on this page',
  act: "Use this app's own actions",
  ui: 'Click, type and scroll for you',
  cursor: 'Show its pointer on screen',
  show: 'Show messages and panels',
  nav: 'Open other pages of this app',
};

const CSS = `
:host{all:initial!important;position:fixed!important;inset:0!important;z-index:2147483647!important;pointer-events:none!important;display:block!important;
--r-fg:#16161d;--r-muted:#5c5d6e;--r-glass:rgba(255,255,255,.86);--r-card:#fff;--r-line:rgba(22,22,40,.12);--r-soft:#f0f0f5;--r-soft-h:#e5e5ee;
--r-accent:#5b5bf6;--r-accent-h:#4a49e6;--r-ok:#16a34a;--r-warn:#d97706;--r-danger:#dc2626;--r-danger-h:#c11f1f;
--r-shadow:0 10px 30px rgba(16,16,48,.16),0 2px 6px rgba(16,16,48,.10);
font:13px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif!important;color:var(--r-fg)!important;-webkit-font-smoothing:antialiased!important}
@media (prefers-color-scheme:dark){:host{--r-fg:#f1f1f6;--r-muted:#a3a4b5;--r-glass:rgba(30,30,38,.86);--r-card:#1d1d25;--r-line:rgba(255,255,255,.12);--r-soft:#2b2b36;--r-soft-h:#363644;
--r-accent:#7c7cff;--r-accent-h:#8f8fff;--r-shadow:0 10px 30px rgba(0,0,0,.45),0 2px 6px rgba(0,0,0,.35)}}
*,*::before,*::after{box-sizing:border-box}
[hidden]{display:none!important}
button{all:unset;box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;gap:6px;height:30px;padding:0 13px;border-radius:999px;
font:600 12.5px/1 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;cursor:pointer;background:var(--r-soft);color:var(--r-fg);transition:background .15s,transform .1s;user-select:none}
button:hover{background:var(--r-soft-h)}button:active{transform:scale(.97)}
button:focus-visible{outline:2px solid var(--r-accent);outline-offset:2px}
button.primary{background:var(--r-accent);color:#fff}button.primary:hover{background:var(--r-accent-h)}
button.danger{background:var(--r-danger);color:#fff}button.danger:hover{background:var(--r-danger-h)}
.cursor{position:fixed;left:0;top:0;width:0;height:0;opacity:0;transition:opacity .25s ease;will-change:transform;--c:var(--reins-cursor,#5b5bf6);--cf:var(--reins-cursor-fg,#fff)}
.cursor.on{opacity:1}
.cursor svg{position:absolute;left:-4px;top:-3px;width:26px;height:26px;overflow:visible;filter:drop-shadow(0 2px 3px rgba(0,0,0,.28))}
.cursor path{fill:var(--c);stroke:#fff;stroke-width:1.6;stroke-linejoin:round}
.chip{position:absolute;left:17px;top:21px;max-width:240px;padding:3px 9px;border-radius:999px;background:var(--c);color:var(--cf);font-weight:600;font-size:12px;line-height:18px;
white-space:nowrap;overflow:hidden;text-overflow:ellipsis;box-shadow:0 2px 8px rgba(0,0,0,.22)}
.chip:empty{display:none}
.cursor.flip-x .chip{left:auto;right:12px}
.cursor.flip-y .chip{top:auto;bottom:10px}
.ripple{position:fixed;left:0;top:0;width:34px;height:34px;margin:-17px 0 0 -17px;border-radius:50%;border:2px solid var(--reins-cursor,#5b5bf6);opacity:0;animation:r-ripple .55s ease-out}
@keyframes r-ripple{0%{transform:scale(.3);opacity:.9}100%{transform:scale(1.5);opacity:0}}
.pill{position:fixed;z-index:3;right:16px;bottom:16px;display:flex;align-items:center;gap:10px;max-width:min(480px,calc(100vw - 32px));padding:5px 5px 5px 13px;border-radius:999px;
background:var(--r-glass);-webkit-backdrop-filter:blur(14px) saturate(1.5);backdrop-filter:blur(14px) saturate(1.5);border:1px solid var(--r-line);box-shadow:var(--r-shadow);pointer-events:auto;animation:r-rise .28s cubic-bezier(.2,.8,.2,1)}
.pill .dot{flex:none;width:9px;height:9px;border-radius:50%;background:var(--r-ok);box-shadow:0 0 0 0 rgba(22,163,74,.55);animation:r-pulse 2s infinite}
.pill.paused .dot{background:var(--r-warn);animation:none}
.pill .text{min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:var(--r-muted)}
.pill .who{color:var(--r-fg);font-weight:650}
.pill .state{flex:none;font-size:11px;font-weight:700;letter-spacing:.04em;text-transform:uppercase;color:var(--r-warn)}
.pill .flag{flex:none;padding:1px 7px;border-radius:999px;font-size:11px;font-weight:700;line-height:17px;background:rgba(220,38,38,.14);color:var(--r-danger)}
.pill .ctrls{flex:none;display:flex;gap:5px}
.pill .ctrls:empty{display:none}
@keyframes r-pulse{0%{box-shadow:0 0 0 0 rgba(22,163,74,.5)}70%{box-shadow:0 0 0 7px rgba(22,163,74,0)}100%{box-shadow:0 0 0 0 rgba(22,163,74,0)}}
@keyframes r-rise{from{transform:translateY(12px);opacity:0}to{transform:none;opacity:1}}
.backdrop{position:fixed;z-index:2;inset:0;display:flex;align-items:center;justify-content:center;padding:16px 16px 72px;background:rgba(8,8,18,.48);pointer-events:auto;animation:r-fade .16s ease-out}
.card{display:flex;flex-direction:column;width:min(440px,100%);max-height:calc(100vh - 88px);overflow:hidden;padding:22px 22px 18px;border-radius:18px;background:var(--r-card);color:var(--r-fg);
border:1px solid var(--r-line);box-shadow:0 30px 80px rgba(0,0,0,.35);animation:r-pop .2s cubic-bezier(.2,.8,.2,1)}
.card .body{flex:1 1 auto;min-height:0;overflow:auto;overscroll-behavior:contain}
.card .body:focus-visible{outline:2px solid var(--r-accent);outline-offset:2px}
.card .more{margin:8px 0 0;color:var(--r-warn);font-size:12px;font-weight:600}
.card .head{display:flex;gap:12px;align-items:flex-start;margin-bottom:14px}
.card .badge{flex:none;display:flex;align-items:center;justify-content:center;width:38px;height:38px;border-radius:12px;background:var(--r-accent);color:#fff}
.card .badge svg{width:20px;height:20px}
.card h2{margin:0;font-size:16px;line-height:1.3;font-weight:680;overflow-wrap:anywhere}
.card .sub{margin:2px 0 0;color:var(--r-muted);font-size:12.5px;overflow-wrap:anywhere}
.card .lead{margin:0 0 8px;font-weight:600}
.card ul{list-style:none;margin:0 0 14px;padding:0;display:grid;gap:7px}
.card li{display:flex;gap:9px;align-items:baseline}
.card li .k{flex:none;min-width:58px;padding:1px 7px;border-radius:6px;background:var(--r-soft);font:600 11.5px/18px ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;text-align:center}
.card .action{margin:0 0 6px;font:650 14px/1.4 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;overflow-wrap:anywhere}
.card .desc{margin:0 0 12px;color:var(--r-muted);overflow-wrap:anywhere}
.card .risk{display:inline-block;margin-left:8px;padding:1px 7px;border-radius:999px;font:700 10.5px/17px system-ui,sans-serif;text-transform:uppercase;letter-spacing:.04em;vertical-align:2px;background:var(--r-soft);color:var(--r-muted)}
.card .risk.sensitive{background:rgba(217,119,6,.15);color:var(--r-warn)}.card .risk.dangerous{background:rgba(220,38,38,.14);color:var(--r-danger)}
.card .warn{margin:0 0 14px;padding:8px 12px;border-radius:10px;background:rgba(220,38,38,.12);color:var(--r-danger);font-weight:600;overflow-wrap:anywhere}
button.primary.wait,button.primary.wait:hover{background:var(--r-soft);color:var(--r-muted);cursor:default;transform:none}
.card pre{margin:0 0 14px;padding:10px 12px;border-radius:10px;background:var(--r-soft);font:12px/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;white-space:pre-wrap;overflow-wrap:anywhere}
.card .reason{margin:0 0 14px;padding:8px 12px;border-left:3px solid var(--r-line);color:var(--r-muted);font-style:italic;overflow-wrap:anywhere}
.card .foot{display:flex;align-items:center;gap:8px;margin-top:4px}
.card .timer{margin-right:auto;color:var(--r-muted);font-size:12px}
.card .queue{color:var(--r-muted);font-size:12px}
@keyframes r-fade{from{opacity:0}to{opacity:1}}
@keyframes r-pop{from{transform:translateY(8px) scale(.97);opacity:0}to{transform:none;opacity:1}}
.toasts{position:fixed;top:16px;left:50%;transform:translateX(-50%);width:min(420px,calc(100vw - 32px));display:flex;flex-direction:column;align-items:center;gap:8px}
.toast{max-width:100%;padding:10px 15px 10px 13px;border-radius:12px;background:var(--r-glass);-webkit-backdrop-filter:blur(14px) saturate(1.5);backdrop-filter:blur(14px) saturate(1.5);
border:1px solid var(--r-line);border-left:4px solid var(--r-accent);box-shadow:var(--r-shadow);overflow-wrap:anywhere;white-space:pre-wrap;animation:r-drop .24s cubic-bezier(.2,.8,.2,1);transition:opacity .3s,transform .3s}
.toast .from{display:block;margin:0 0 2px;color:var(--r-muted);font-size:11px;font-weight:650;letter-spacing:.02em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.toast.ok{border-left-color:var(--r-ok)}.toast.warn{border-left-color:var(--r-warn)}
.toast.out{opacity:0;transform:translateY(-6px)}
@keyframes r-drop{from{transform:translateY(-10px);opacity:0}to{transform:none;opacity:1}}
.hl{position:fixed;left:0;top:0;border-radius:9px;border:2px solid var(--reins-cursor,var(--r-accent));box-shadow:0 0 0 4px rgba(91,91,246,.22);animation:r-glow 1.1s ease-in-out infinite alternate;transition:opacity .25s}
.hl.out{opacity:0}
.hl .tag{position:absolute;left:-2px;bottom:100%;margin-bottom:5px;max-width:280px;padding:2px 8px;border-radius:7px;background:var(--reins-cursor,var(--r-accent));color:var(--reins-cursor-fg,#fff);
font-weight:600;font-size:12px;line-height:18px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.hl .tag:empty{display:none}
@keyframes r-glow{from{box-shadow:0 0 0 3px rgba(91,91,246,.18)}to{box-shadow:0 0 0 7px rgba(91,91,246,.06)}}
@media (prefers-reduced-motion:reduce){*,*::before,*::after{animation:none!important;transition:none!important}}
`;

export interface ConsentView {
  kind: 'attach' | 'action';
  agentName: string;
  appName: string;
  scopes?: Scope[];
  action?: { name: string; description: string; risk: Risk };
  args?: unknown;
  reason?: string;
  /** The driver could not verify the hub: say so plainly on the card. */
  unverifiedHub?: boolean;
}

export interface IndicatorState {
  show: boolean;
  names: string[];
  paused: boolean;
  canPause: boolean;
  canStop: boolean;
  /** Show the "unverified hub" mark. */
  unverified?: boolean;
}

export interface OverlayHooks {
  pause(): void;
  resume(): void;
  stop(): void;
}

/**
 * How a prompt ended: Allow, an explicit refusal (Deny or Escape), the timeout, or
 * cancelled by the driver (agent detached, Stop, disconnect) without the person answering.
 */
export type ConsentOutcome = 'allow' | 'deny' | 'timeout' | 'cancel';

/** How long a withdrawn prompt shows "Request withdrawn" before any next card. */
export const WITHDRAWN_MS = 1500;

interface Prompt {
  view: ConsentView;
  /** The complete argument listing, rendered once when the prompt was queued. */
  argsText: string | undefined;
  timeoutMs: number;
  owner: string | undefined;
  resolve(outcome: ConsentOutcome): void;
}

interface Highlight {
  target: Element;
  box: HTMLElement;
  timer: ReturnType<typeof setTimeout>;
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

/** At most `max` code points (never splitting a surrogate pair), with an ellipsis when shortened. */
function truncate(s: string, max: number): string {
  const cps = Array.from(s);
  return cps.length > max ? `${cps.slice(0, max - 1).join('')}…` : s;
}

/**
 * Code points that do not show as themselves: every control, format, surrogate, private-use
 * and unassigned code point (\p{C}), every separator but the plain space (\p{Z}: no-break and
 * other look-alike spaces, line and paragraph separators), every default-ignorable code point
 * (zero-width and joiner characters, bidi controls, variation selectors, tag characters,
 * fillers) and U+2800, the blank braille pattern. An allowlist by exclusion: anything in
 * these classes is escaped, whatever new code points Unicode adds to them.
 */
const UNSEEN = new RegExp('[\\p{C}\\p{Z}\\p{Default_Ignorable_Code_Point}\\u2800]', 'gu');

/**
 * `s` with every code point that would not show as itself written as a visible `\u{XXXX}`
 * escape, so what the person reads cannot differ from what the string holds. Used for every
 * string an agent or the hub wrote that the overlay displays.
 */
export function visible(s: string): string {
  return s.replace(UNSEEN, (c) => (c === ' ' ? c : `\\u{${c.codePointAt(0)!.toString(16).toUpperCase()}}`));
}

/** `visible`, keeping line breaks as line breaks (for multi-line text such as toasts). */
function visibleLines(s: string): string {
  return s.split('\n').map(visible).join('\n');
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
  #pillText: HTMLElement;
  #pillWho: HTMLElement;
  #pillState: HTMLElement;
  #pillFlag: HTMLElement;
  #pillCtrls: HTMLElement;
  /** Top-layer elements (modal dialogs, fullscreen) in the order they were first seen open. */
  #topOrder = new Map<Element, number>();
  #topSeq = 0;
  #placedOk = true;
  #mo: MutationObserver | null = null;
  #onTopChange = () => this.place();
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
  /** A withdrawn prompt's "Request withdrawn" card, holding back the next card for a moment. */
  #hold: { backdrop: HTMLElement; timer: ReturnType<typeof setTimeout> } | null = null;
  #timers = new Set<ReturnType<typeof setTimeout>>();
  #onScroll = () => this.#placeHighlights();
  #destroyed = false;

  constructor(doc: Document, hooks: OverlayHooks) {
    this.#doc = doc;
    this.#hooks = hooks;
    this.host = doc.createElement('div');
    this.host.setAttribute('data-reins', 'ignore');
    // Belt and braces next to the :host rule, in case page CSS targets the host.
    const hs = this.host.style;
    hs.setProperty('position', 'fixed', 'important');
    hs.setProperty('inset', '0', 'important');
    hs.setProperty('z-index', '2147483647', 'important');
    hs.setProperty('pointer-events', 'none', 'important');
    hs.setProperty('display', 'block', 'important');
    this.#root = this.host.attachShadow({ mode: 'closed' });
    shadows.set(this.host, this.#root);
    this.#style();

    // Cursor
    this.#cursor = this.#el('div', 'cursor');
    const svg = doc.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    const path = doc.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', 'M4 2.6v17.2l4.5-4.1 2.9 6.6 3.2-1.4-2.9-6.5h6.2z');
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
    const dot = this.#el('span', 'dot');
    this.#pillText = this.#el('span', 'text');
    this.#pillWho = this.#el('span', 'who');
    this.#pillText.append(this.#doc.createTextNode('AI connected: '), this.#pillWho);
    this.#pillState = this.#el('span', 'state', 'Paused');
    this.#pillState.hidden = true;
    this.#pillFlag = this.#el('span', 'flag', 'Unverified hub');
    this.#pillFlag.title = 'This page could not verify the Reins hub it is connected to';
    this.#pillFlag.hidden = true;
    this.#pillCtrls = this.#el('span', 'ctrls');
    this.#pauseBtn = this.#button('Pause', '', () => (this.#paused ? this.#hooks.resume() : this.#hooks.pause()));
    this.#stopBtn = this.#button('Stop', 'danger', () => this.#hooks.stop());
    this.#stopBtn.setAttribute('aria-label', 'Stop the AI agent and revoke its access');
    this.#pill.append(dot, this.#pillText, this.#pillFlag, this.#pillState, this.#pillCtrls);

    this.#root.append(this.#hls, this.#cursor, this.#toasts, this.#pill);
  }

  #style(): void {
    const win = this.#doc.defaultView as (Window & typeof globalThis) | null;
    try {
      const Sheet = win?.CSSStyleSheet;
      if (Sheet && 'adoptedStyleSheets' in this.#root) {
        const sheet = new Sheet();
        sheet.replaceSync(CSS);
        this.#root.adoptedStyleSheets = [sheet];
        return;
      }
    } catch {
      // fall through to a <style> element
    }
    const style = this.#doc.createElement('style');
    style.textContent = CSS;
    this.#root.append(style);
  }

  #el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
    const e = this.#doc.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }

  /** A button that reacts to trusted activation only. */
  #button(label: string, cls: string, act: () => void): HTMLButtonElement {
    const b = this.#el('button', cls, label);
    b.type = 'button';
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      if (!e.isTrusted) return;
      act();
    });
    return b;
  }

  #later(fn: () => void, ms: number): ReturnType<typeof setTimeout> {
    const t = setTimeout(() => {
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
    this.#doc.addEventListener('fullscreenchange', this.#onTopChange);
    this.#doc.addEventListener('webkitfullscreenchange', this.#onTopChange);
    this.place();
  }

  isOverlay(el: Element): boolean {
    return el === this.host;
  }

  destroy(): void {
    this.#destroyed = true;
    this.cancel();
    this.clear();
    for (const t of this.#timers) clearTimeout(t);
    this.#timers.clear();
    this.#mo?.disconnect();
    this.#mo = null;
    this.#doc.removeEventListener('fullscreenchange', this.#onTopChange);
    this.#doc.removeEventListener('webkitfullscreenchange', this.#onTopChange);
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
   * subtree), else on <html>. Structural only; `check()` also verifies it on screen.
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
      try {
        active?.focus({ preventScroll: true });
      } catch {
        // ignore
      }
      // A card that jumps to a new place must not take a click aimed at what was there.
      this.#armAllow?.();
    }
  }

  /**
   * Place the host, then verify that it is connected, not inert, covers the viewport, is
   * not faded out by an ancestor, and that the indicator (when shown) is what is actually
   * hit at its own centre. Engines without layout skip the geometric checks.
   */
  check(): boolean {
    if (this.#destroyed) return false;
    this.place();
    if (!this.#placedOk) return false;
    const host = this.host;
    if (!host.isConnected) return false;
    try {
      if (host.closest('[inert]')) return false;
    } catch {
      // ignore
    }
    const doc = this.#doc;
    const win = doc.defaultView;
    if (!win) return true;
    let r: DOMRect;
    let page: DOMRect | null = null;
    try {
      r = host.getBoundingClientRect();
      page = doc.documentElement?.getBoundingClientRect() ?? null;
    } catch {
      return true;
    }
    const layout = r.width > 0 || r.height > 0 || (page !== null && (page.width > 0 || page.height > 0));
    if (!layout) return true; // no layout engine (tests, prerender): structure is all we have
    const vw = win.innerWidth || 0;
    const vh = win.innerHeight || 0;
    // Scrollbars may take up to ~30 px; a transformed or clipped ancestor makes it far smaller.
    if (r.left > 1 || r.top > 1 || r.right < vw - 30 || r.bottom < vh - 30) return false;
    if (typeof win.getComputedStyle === 'function') {
      for (let e = host.parentElement; e; e = e.parentElement) {
        try {
          const op = parseFloat(win.getComputedStyle(e).opacity);
          if (Number.isFinite(op) && op < 0.1) return false;
        } catch {
          // ignore
        }
      }
    }
    if (!this.#pill.hidden && typeof doc.elementFromPoint === 'function') {
      try {
        const p = this.#pill.getBoundingClientRect();
        if (p.width > 0 && p.height > 0) {
          const x = p.left + p.width / 2;
          const y = p.top + p.height / 2;
          // Inert content is skipped by hit testing, so an inert or covered indicator
          // does not hit the host.
          if (x >= 0 && y >= 0 && x < vw && y < vh && doc.elementFromPoint(x, y) !== host) return false;
        }
      } catch {
        // ignore
      }
    }
    return true;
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
    this.#chip.textContent = visible(label);
  }
  /** `color` must already match COLOR_PATTERN; anything else is ignored. */
  cursorColor(color: string): void {
    if (!COLOR_PATTERN.test(color)) return;
    this.host.style.setProperty('--reins-cursor', color);
    this.host.style.setProperty('--reins-cursor-fg', textOn(color));
  }
  ripple(x: number, y: number): void {
    const r = this.#el('div', 'ripple');
    r.style.setProperty('left', `${x.toFixed(1)}px`);
    r.style.setProperty('top', `${y.toFixed(1)}px`);
    this.#root.append(r);
    this.#later(() => r.remove(), 650);
  }

  // ───────── indicator ─────────

  indicator(s: IndicatorState): void {
    this.#paused = s.paused;
    this.#pill.hidden = !s.show;
    this.#pill.classList.toggle('paused', s.paused);
    const names = s.names.map((n) => visible(truncate(n, 40)));
    this.#pillWho.textContent = names.length <= 2 ? names.join(', ') : `${names.slice(0, 2).join(', ')} +${names.length - 2}`;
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
    return this.#current !== null;
  }

  /**
   * Ask the person. One prompt at a time; the rest wait their turn. Resolves false on
   * timeout. Rejects with E_TOO_LARGE, without asking, when the action's arguments cannot
   * be shown on the card in full.
   */
  ask(view: ConsentView, timeoutMs: number, owner?: string): Promise<ConsentOutcome> {
    if (this.#destroyed) return Promise.resolve('cancel');
    let argsText: string | undefined;
    if (view.kind === 'action' && view.args !== undefined && !(typeof view.args === 'object' && view.args !== null && !Array.isArray(view.args) && Object.keys(view.args).length === 0)) {
      const t = renderArgs(view.args);
      if (t === null) return Promise.reject(new ReinsError('E_TOO_LARGE', 'the arguments are too large to show for confirmation'));
      argsText = t;
    }
    return new Promise<ConsentOutcome>((resolve) => {
      this.#prompts.push({ view, argsText, timeoutMs, owner, resolve });
      if (!this.#current && !this.#hold) this.#next();
      else this.#updateQueueNote();
    });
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
      if (owner === undefined || p.owner === owner) p.resolve('cancel');
      else keep.push(p);
    }
    this.#prompts = keep;
    if (this.#current && (owner === undefined || this.#current.prompt.owner === owner)) this.#current.close('cancel', owner !== undefined);
    if (owner === undefined && this.#hold) {
      clearTimeout(this.#hold.timer);
      this.#timers.delete(this.#hold.timer);
      this.#hold.backdrop.remove();
      this.#hold = null;
    }
    this.#updateQueueNote();
  }

  #queueNote: HTMLElement | null = null;
  #updateQueueNote(): void {
    if (this.#queueNote) this.#queueNote.textContent = this.#prompts.length ? `${this.#prompts.length} more waiting` : '';
  }

  #next(): void {
    const prompt = this.#prompts.shift();
    if (!prompt || this.#destroyed) return;
    const v = prompt.view;
    const doc = this.#doc;
    const previous = doc.activeElement as HTMLElement | null;

    const backdrop = this.#el('div', 'backdrop');
    const card = this.#el('div', 'card');
    card.setAttribute('role', 'alertdialog');
    card.setAttribute('aria-modal', 'true');
    card.setAttribute('aria-labelledby', 'reins-consent-title');
    backdrop.append(card);

    const head = this.#el('div', 'head');
    const badge = this.#el('div', 'badge');
    const icon = doc.createElementNS(SVG_NS, 'svg');
    icon.setAttribute('viewBox', '0 0 24 24');
    icon.setAttribute('aria-hidden', 'true');
    const ip = doc.createElementNS(SVG_NS, 'path');
    ip.setAttribute('d', 'M5 3.5v15l3.8-3.4 2.4 5.5 2.7-1.2-2.4-5.4h5.2z');
    ip.setAttribute('fill', 'currentColor');
    icon.append(ip);
    badge.append(icon);
    const titles = this.#el('div');
    // The agent's name and reason come from the agent (through the hub): shown escaped.
    const agent = visible(truncate(v.agentName || 'An AI agent', 60));
    const h2 = this.#el('h2', undefined, v.kind === 'attach' ? `${agent} wants to control this page` : `${agent} wants to run an action`);
    h2.id = 'reins-consent-title';
    const sub = this.#el('p', 'sub', `${truncate(v.appName, 60)} · AI agent request`);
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
    } else if (v.action) {
      const name = this.#el('p', 'action', truncate(v.action.name, 80));
      if (v.action.risk !== 'safe') name.append(this.#el('span', `risk ${v.action.risk}`, v.action.risk));
      body.append(name);
      if (v.action.description) body.append(this.#el('p', 'desc', truncate(v.action.description, 300)));
      // The complete listing: every key and every value in full, invisible characters escaped.
      if (prompt.argsText !== undefined) body.append(this.#el('pre', undefined, prompt.argsText));
    }
    if (v.reason) body.append(this.#el('p', 'reason', `“${visible(truncate(v.reason, 240))}”`));

    const more = this.#el('p', 'more', 'Scroll to the end to review everything before allowing.');
    more.hidden = true;
    const foot = this.#el('div', 'foot');
    const timer = this.#el('span', 'timer');
    this.#queueNote = this.#el('span', 'queue');
    let finished = false;
    const deny = this.#button('Deny', '', () => close('deny'));
    // Allow ignores activation (pointer or keyboard) until it is armed, so a click or key
    // press already under way when the card appears cannot approve it, and, while the body
    // overflows, until the person has scrolled it to the end. Without layout (scrollHeight
    // 0) nothing overflows and only the arming delay applies.
    let armedAt = 0;
    let armTimer: ReturnType<typeof setTimeout> | undefined;
    let seenEnd = false;
    const overflows = () => body.scrollHeight - body.clientHeight > 2;
    const unread = () => overflows() && !seenEnd;
    const refresh = () => {
      const wait = Date.now() < armedAt || unread();
      allow.classList.toggle('wait', wait);
      if (wait) allow.setAttribute('aria-disabled', 'true');
      else allow.removeAttribute('aria-disabled');
      more.hidden = !unread();
      if (overflows()) body.tabIndex = 0;
    };
    const allow = this.#button('Allow', 'primary', () => {
      if (Date.now() < armedAt || unread()) return;
      close('allow');
    });
    body.addEventListener(
      'scroll',
      () => {
        if (body.scrollTop + body.clientHeight >= body.scrollHeight - 2) seenEnd = true;
        refresh();
      },
      { passive: true },
    );
    const arm = () => {
      armedAt = Date.now() + ALLOW_ARM_MS;
      if (armTimer) {
        clearTimeout(armTimer);
        this.#timers.delete(armTimer);
      }
      armTimer = this.#later(() => {
        armTimer = undefined;
        // The delay has run. Do not ask the clock again: a timer can fire a moment before
        // Date.now() reaches the time it was set for, and Allow would then look inactive for good.
        armedAt = 0;
        refresh();
      }, ALLOW_ARM_MS);
      refresh();
    };
    arm();
    this.#armAllow = arm;
    foot.append(timer, this.#queueNote, deny, allow);
    card.append(more, foot);
    this.#updateQueueNote();

    const deadline = Date.now() + prompt.timeoutMs;
    const tick = () => {
      const left = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
      timer.textContent = `Denies automatically in ${left} s`;
    };
    tick();
    const interval = setInterval(tick, 1000);
    const timeout = this.#later(() => close('timeout'), prompt.timeoutMs);

    const onKey = (e: KeyboardEvent) => {
      if (!e.isTrusted) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        close('deny');
      }
    };
    // Keys inside the card stay inside; Escape anywhere denies while the prompt is up.
    card.addEventListener('keydown', (e) => e.stopPropagation());
    card.addEventListener('keydown', onKey);
    doc.addEventListener('keydown', onKey, true);
    backdrop.addEventListener('click', (e) => e.stopPropagation());
    const win = doc.defaultView;
    win?.addEventListener('resize', refresh, { passive: true });

    const close = (outcome: ConsentOutcome, withdrawn = false) => {
      if (finished) return;
      finished = true;
      clearInterval(interval);
      clearTimeout(timeout);
      this.#timers.delete(timeout);
      if (armTimer) {
        clearTimeout(armTimer);
        this.#timers.delete(armTimer);
      }
      this.#armAllow = null;
      doc.removeEventListener('keydown', onKey, true);
      win?.removeEventListener('resize', refresh);
      this.#current = null;
      this.#queueNote = null;
      if (withdrawn && !this.#destroyed) this.#withdrawn(backdrop, card);
      else backdrop.remove();
      prompt.resolve(outcome);
      try {
        if (previous && previous.isConnected && typeof previous.focus === 'function') previous.focus({ preventScroll: true });
      } catch {
        // ignore
      }
      if (this.#prompts.length && !this.#hold) this.#next();
    };
    this.#current = { prompt, close };
    // Below the indicator (also by z-index), so Pause and Stop stay visible and usable.
    this.#root.insertBefore(backdrop, this.#pill);
    refresh();
    try {
      deny.focus({ preventScroll: true });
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
      clearTimeout(this.#hold.timer);
      this.#timers.delete(this.#hold.timer);
      this.#hold.backdrop.remove();
    }
    card.className = 'card withdrawn';
    card.removeAttribute('aria-labelledby');
    card.setAttribute('aria-label', 'Request withdrawn');
    const head = this.#el('div', 'head');
    const titles = this.#el('div');
    titles.append(this.#el('h2', undefined, 'Request withdrawn'), this.#el('p', 'sub', 'The agent withdrew this request. Nothing was approved.'));
    head.append(titles);
    card.replaceChildren(head);
    const timer = this.#later(() => {
      if (this.#hold?.timer !== timer) return;
      this.#hold = null;
      backdrop.remove();
      if (this.#prompts.length && !this.#current) this.#next();
    }, WITHDRAWN_MS);
    this.#hold = { backdrop, timer };
  }

  // ───────── toasts and highlights ─────────

  /** A toast always carries a caption naming the agent, so it cannot pass as the app's or the browser's. */
  toast(text: string, kind: ToastKind, ms: number, from: string): void {
    const t = this.#el('div', `toast ${kind}`);
    t.append(this.#el('span', 'from', `From AI agent ${visible(truncate(from || 'unnamed', 40))}`), this.#el('span', 'msg', visibleLines(text)));
    this.#toasts.append(t);
    while (this.#toasts.childElementCount > 4) this.#toasts.firstElementChild?.remove();
    this.#later(() => {
      t.classList.add('out');
      this.#later(() => t.remove(), 320);
    }, ms);
  }

  highlight(target: Element, label: string, ms: number): void {
    const existing = this.#highlights.find((h) => h.target === target);
    if (existing) this.#dropHighlight(existing);
    const box = this.#el('div', 'hl');
    box.append(this.#el('span', 'tag', visible(label)));
    this.#hls.append(box);
    const h: Highlight = { target, box, timer: this.#later(() => this.#dropHighlight(h, true), ms) };
    this.#highlights.push(h);
    if (this.#highlights.length === 1) {
      const win = this.#doc.defaultView;
      win?.addEventListener('scroll', this.#onScroll, { capture: true, passive: true });
      win?.addEventListener('resize', this.#onScroll, { passive: true });
    }
    this.#placeHighlights();
  }

  #dropHighlight(h: Highlight, fade = false): void {
    clearTimeout(h.timer);
    this.#timers.delete(h.timer);
    const i = this.#highlights.indexOf(h);
    if (i >= 0) this.#highlights.splice(i, 1);
    if (fade) {
      h.box.classList.add('out');
      this.#later(() => h.box.remove(), 260);
    } else h.box.remove();
    if (!this.#highlights.length) {
      const win = this.#doc.defaultView;
      win?.removeEventListener('scroll', this.#onScroll, { capture: true });
      win?.removeEventListener('resize', this.#onScroll);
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
  }
}
