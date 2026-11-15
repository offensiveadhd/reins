/**
 * The driver's own UI: one host element on <html>, marked `data-reins="ignore"`, with a
 * closed shadow root holding the cursor, the control indicator, consent prompts, toasts
 * and highlights.
 *
 * Built for a strict CSP (`style-src 'self'`): styles come from a constructable
 * stylesheet, and positions are set through the CSSOM (`style.setProperty`), never
 * through a `style` attribute. Every dynamic string is inserted with `textContent`.
 * Controls act on trusted input only, so neither an agent nor synthetic events can
 * press them.
 */
import { COLOR_PATTERN } from '@reins/core';
import type { Risk, Scope, ToastKind } from '@reins/core';
import type { CursorView } from './motion.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

/** Test hook: the closed shadow root behind a host. Not exported from the package. */
const shadows = new WeakMap<Element, ShadowRoot>();
export function shadowOf(host: Element): ShadowRoot | undefined {
  return shadows.get(host);
}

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
.pill{position:fixed;right:16px;bottom:16px;display:flex;align-items:center;gap:10px;max-width:min(480px,calc(100vw - 32px));padding:5px 5px 5px 13px;border-radius:999px;
background:var(--r-glass);-webkit-backdrop-filter:blur(14px) saturate(1.5);backdrop-filter:blur(14px) saturate(1.5);border:1px solid var(--r-line);box-shadow:var(--r-shadow);pointer-events:auto;animation:r-rise .28s cubic-bezier(.2,.8,.2,1)}
.pill .dot{flex:none;width:9px;height:9px;border-radius:50%;background:var(--r-ok);box-shadow:0 0 0 0 rgba(22,163,74,.55);animation:r-pulse 2s infinite}
.pill.paused .dot{background:var(--r-warn);animation:none}
.pill .text{min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:var(--r-muted)}
.pill .who{color:var(--r-fg);font-weight:650}
.pill .state{flex:none;font-size:11px;font-weight:700;letter-spacing:.04em;text-transform:uppercase;color:var(--r-warn)}
.pill .ctrls{flex:none;display:flex;gap:5px}
.pill .ctrls:empty{display:none}
@keyframes r-pulse{0%{box-shadow:0 0 0 0 rgba(22,163,74,.5)}70%{box-shadow:0 0 0 7px rgba(22,163,74,0)}100%{box-shadow:0 0 0 0 rgba(22,163,74,0)}}
@keyframes r-rise{from{transform:translateY(12px);opacity:0}to{transform:none;opacity:1}}
.backdrop{position:fixed;inset:0;display:flex;align-items:center;justify-content:center;padding:16px;background:rgba(8,8,18,.48);pointer-events:auto;animation:r-fade .16s ease-out}
.card{width:min(440px,100%);max-height:calc(100vh - 32px);overflow:auto;padding:22px 22px 18px;border-radius:18px;background:var(--r-card);color:var(--r-fg);
border:1px solid var(--r-line);box-shadow:0 30px 80px rgba(0,0,0,.35);animation:r-pop .2s cubic-bezier(.2,.8,.2,1)}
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
.card pre{margin:0 0 14px;max-height:190px;overflow:auto;padding:10px 12px;border-radius:10px;background:var(--r-soft);font:12px/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;white-space:pre-wrap;overflow-wrap:anywhere}
.card .reason{margin:0 0 14px;padding:8px 12px;border-left:3px solid var(--r-line);color:var(--r-muted);font-style:italic;overflow-wrap:anywhere}
.card .foot{display:flex;align-items:center;gap:8px;margin-top:4px}
.card .timer{margin-right:auto;color:var(--r-muted);font-size:12px}
.card .queue{color:var(--r-muted);font-size:12px}
@keyframes r-fade{from{opacity:0}to{opacity:1}}
@keyframes r-pop{from{transform:translateY(8px) scale(.97);opacity:0}to{transform:none;opacity:1}}
.toasts{position:fixed;top:16px;left:50%;transform:translateX(-50%);width:min(420px,calc(100vw - 32px));display:flex;flex-direction:column;align-items:center;gap:8px}
.toast{max-width:100%;padding:10px 15px 10px 13px;border-radius:12px;background:var(--r-glass);-webkit-backdrop-filter:blur(14px) saturate(1.5);backdrop-filter:blur(14px) saturate(1.5);
border:1px solid var(--r-line);border-left:4px solid var(--r-accent);box-shadow:var(--r-shadow);overflow-wrap:anywhere;white-space:pre-wrap;animation:r-drop .24s cubic-bezier(.2,.8,.2,1);transition:opacity .3s,transform .3s}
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
}

export interface IndicatorState {
  show: boolean;
  names: string[];
  paused: boolean;
  canPause: boolean;
  canStop: boolean;
}

export interface OverlayHooks {
  pause(): void;
  resume(): void;
  stop(): void;
}

interface Prompt {
  view: ConsentView;
  timeoutMs: number;
  owner: string | undefined;
  resolve(ok: boolean): void;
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

function truncate(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** Arguments as indented JSON text, truncated. Never markup. */
export function prettyArgs(args: unknown, max = 1500): string {
  let s: string;
  try {
    s = JSON.stringify(args, null, 2) ?? '';
  } catch {
    s = '(arguments cannot be shown)';
  }
  return truncate(s, max);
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
  #pillCtrls: HTMLElement;
  #pauseBtn: HTMLButtonElement;
  #stopBtn: HTMLButtonElement;
  #paused = false;
  #toasts: HTMLElement;
  #hls: HTMLElement;
  #highlights: Highlight[] = [];
  #prompts: Prompt[] = [];
  #current: { prompt: Prompt; close(ok: boolean): void } | null = null;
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
    this.#pillCtrls = this.#el('span', 'ctrls');
    this.#pauseBtn = this.#button('Pause', '', () => (this.#paused ? this.#hooks.resume() : this.#hooks.pause()));
    this.#stopBtn = this.#button('Stop', 'danger', () => this.#hooks.stop());
    this.#stopBtn.setAttribute('aria-label', 'Stop the AI agent and revoke its access');
    this.#pill.append(dot, this.#pillText, this.#pillState, this.#pillCtrls);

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
    this.host.remove();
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
    this.#chip.textContent = label;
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
    const names = s.names.map((n) => truncate(n, 40));
    this.#pillWho.textContent = names.length <= 2 ? names.join(', ') : `${names.slice(0, 2).join(', ')} +${names.length - 2}`;
    this.#pillState.hidden = !s.paused;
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

  /** Ask the person. One prompt at a time; the rest wait their turn. Resolves false on timeout. */
  ask(view: ConsentView, timeoutMs: number, owner?: string): Promise<boolean> {
    if (this.#destroyed) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      this.#prompts.push({ view, timeoutMs, owner, resolve });
      if (!this.#current) this.#next();
      else this.#updateQueueNote();
    });
  }

  /** Refuse queued and showing prompts, for one owner or all. */
  cancel(owner?: string): void {
    const keep: Prompt[] = [];
    for (const p of this.#prompts) {
      if (owner === undefined || p.owner === owner) p.resolve(false);
      else keep.push(p);
    }
    this.#prompts = keep;
    if (this.#current && (owner === undefined || this.#current.prompt.owner === owner)) this.#current.close(false);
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
    const agent = truncate(v.agentName || 'An AI agent', 60);
    const h2 = this.#el('h2', undefined, v.kind === 'attach' ? `${agent} wants to control this page` : `${agent} wants to run an action`);
    h2.id = 'reins-consent-title';
    const sub = this.#el('p', 'sub', `${truncate(v.appName, 60)} · AI agent request`);
    titles.append(h2, sub);
    head.append(badge, titles);
    card.append(head);

    if (v.kind === 'attach') {
      card.append(this.#el('p', 'lead', 'It asks to:'));
      const ul = this.#el('ul');
      for (const s of v.scopes ?? []) {
        const li = this.#el('li');
        li.append(this.#el('span', 'k', s), this.#el('span', undefined, SCOPE_MEANING[s] ?? s));
        ul.append(li);
      }
      card.append(ul);
    } else if (v.action) {
      const name = this.#el('p', 'action', truncate(v.action.name, 80));
      if (v.action.risk !== 'safe') name.append(this.#el('span', `risk ${v.action.risk}`, v.action.risk));
      card.append(name);
      if (v.action.description) card.append(this.#el('p', 'desc', truncate(v.action.description, 300)));
      if (v.args !== undefined && !(typeof v.args === 'object' && v.args !== null && Object.keys(v.args).length === 0)) {
        card.append(this.#el('pre', undefined, prettyArgs(v.args)));
      }
    }
    if (v.reason) card.append(this.#el('p', 'reason', `“${truncate(v.reason, 240)}”`));

    const foot = this.#el('div', 'foot');
    const timer = this.#el('span', 'timer');
    this.#queueNote = this.#el('span', 'queue');
    let finished = false;
    const deny = this.#button('Deny', '', () => close(false));
    const allow = this.#button('Allow', 'primary', () => close(true));
    foot.append(timer, this.#queueNote, deny, allow);
    card.append(foot);
    this.#updateQueueNote();

    const deadline = Date.now() + prompt.timeoutMs;
    const tick = () => {
      const left = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
      timer.textContent = `Denies automatically in ${left} s`;
    };
    tick();
    const interval = setInterval(tick, 1000);
    const timeout = this.#later(() => close(false), prompt.timeoutMs);

    const onKey = (e: KeyboardEvent) => {
      if (!e.isTrusted) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        close(false);
      }
    };
    // Keys inside the card stay inside; Escape anywhere denies while the prompt is up.
    card.addEventListener('keydown', (e) => e.stopPropagation());
    card.addEventListener('keydown', onKey);
    doc.addEventListener('keydown', onKey, true);
    backdrop.addEventListener('click', (e) => e.stopPropagation());

    const close = (ok: boolean) => {
      if (finished) return;
      finished = true;
      clearInterval(interval);
      clearTimeout(timeout);
      this.#timers.delete(timeout);
      doc.removeEventListener('keydown', onKey, true);
      backdrop.remove();
      this.#current = null;
      this.#queueNote = null;
      prompt.resolve(ok);
      try {
        if (previous && previous.isConnected && typeof previous.focus === 'function') previous.focus({ preventScroll: true });
      } catch {
        // ignore
      }
      if (this.#prompts.length) this.#next();
    };
    this.#current = { prompt, close };
    this.#root.append(backdrop);
    try {
      deny.focus({ preventScroll: true });
    } catch {
      // ignore
    }
  }

  // ───────── toasts and highlights ─────────

  toast(text: string, kind: ToastKind, ms: number): void {
    const t = this.#el('div', `toast ${kind}`, text);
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
    box.append(this.#el('span', 'tag', label));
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
