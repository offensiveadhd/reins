// @vitest-environment happy-dom
// What a page can do to the overlay without being the person, and what it cannot
// (docs/SECURITY.md T67, T68 and T70; SPEC 12, "The overlay and the page"). The regression tests
// for the adversarial review of the permission panel that concern the overlay itself:
//
//   1. the person's input cannot be forged by a script that loads after the driver;
//   2. the page's stylesheet cannot recolour, blank or cover the overlay unnoticed;
//   3. a consent prompt gives the focus back, and no stray key answers it.
//
// happy-dom has no layout, no top layer and no trusted input, so what is tested here is the
// logic. `scripts/browser-check.mjs` runs the same attacks in a real Chromium.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Driver } from '../src/index.js';
import { CHAT_CSS } from '../src/chat.js';
import { ALLOW_ARM_MS, HELD_NOTE, KEYS_NOTE, KEY_LOCK_MS, agentLabel, overlayCss, renderArgs, visible } from '../src/overlay.js';
import { PANEL_CSS } from '../src/panel.js';
import { isTrusted, nativeTrust, trustedAt } from '../src/primordials.js';
import { DARK, LIGHT, SAFE_FAMILIES, sealCss } from '../src/style.js';
import { MARKS_MAX } from '../src/text.js';
import { code, connectVerified, overlay, sleep, trusted } from './fake-hub.js';
import type { FakeHub } from './fake-hub.js';

let h: FakeHub | undefined;
const undo: Array<() => void> = [];
afterEach(() => {
  h?.d.disconnect();
  h = undefined;
  for (const f of undo.splice(0).reverse()) f();
  document.body.replaceChildren();
  document.head.replaceChildren();
  document.documentElement.removeAttribute('style');
  vi.restoreAllMocks();
});

const root = () => overlay().root;
const q = (sel: string) => root().querySelector(sel) as HTMLElement | null;
const key = (k: string) => Array.from(root().querySelectorAll<HTMLElement>('[data-k]')).find((e) => e.getAttribute('data-k') === k) ?? null;
const press = (el: Element) => el.dispatchEvent(trusted(new MouseEvent('click', { bubbles: true })));
const openBtn = () => q('.pill .open') as HTMLButtonElement;
const panel = () => q('.panel') as HTMLElement;
const card = () => q('.card');
const cardBtn = (text: string) => Array.from(card()?.querySelectorAll('button') ?? []).find((b) => b.textContent === text && !b.hidden) as HTMLElement | undefined;
const armed = () => sleep(ALLOW_ARM_MS + 60);
const ALL = ['strict', 'ask', 'auto', 'bypass'];
const OPEN = { profile: 'open', consent: { remember: 'never' } } as const;

function shop(ran: string[] = []) {
  return (d: Driver) => {
    for (const [name, risk] of [
      ['cart.add', 'safe'],
      ['order.submit', 'sensitive'],
      ['admin.wipe', 'dangerous'],
    ] as const) d.action({ name, description: `Do ${name}`, risk }, () => void ran.push(name));
  };
}
const attach = (hub: FakeHub, ag = 'a1', name = 'Claude') =>
  hub.req('attach', { agent: { id: ag, name }, scopes: ['observe', 'act', 'ui', 'cursor', 'show'], levels: ALL, decisions: Object.fromEntries(hub.d.manifest.actions.map((a) => [a.name, 'allow'])), cred: `cred-${ag}`, v: '0.2' }, { ag });
/** A page style, as the page's own stylesheet would set it. */
function pageCss(css: string): HTMLStyleElement {
  const st = document.createElement('style');
  st.textContent = css;
  document.head.append(st);
  return st;
}

// ───────────────────────────── 1. the person's input ─────────────────────────────

interface Kept {
  el: EventTarget;
  type: string;
  fn: (e: unknown) => void;
}

/**
 * What a hostile script on the page does once it runs: it replaces `addEventListener` on
 * the prototype every element and the document share, keeps each listener, and later calls
 * them itself. In a browser that prototype is `EventTarget.prototype`; happy-dom hands
 * `window.EventTarget` out as a subclass, so the owner is found up a button's chain.
 */
function hookListeners(): Kept[] {
  const kept: Kept[] = [];
  let proto = Object.getPrototypeOf(document.createElement('button')) as EventTarget;
  while (!Object.prototype.hasOwnProperty.call(proto, 'addEventListener')) proto = Object.getPrototypeOf(proto) as EventTarget;
  const real = proto.addEventListener;
  proto.addEventListener = function (this: EventTarget, type: string, fn: unknown, opts?: unknown) {
    if (typeof fn === 'function') kept.push({ el: this, type, fn: fn as Kept['fn'] });
    return real.call(this, type, fn as EventListener, opts as AddEventListenerOptions);
  } as typeof proto.addEventListener;
  undo.push(() => {
    proto.addEventListener = real;
  });
  return kept;
}
/** Listeners the script got hold of that belong to the overlay: on its host, or on anything inside it. */
const ofOverlay = (kept: Kept[]) => kept.filter((k) => k.el === overlay().host || (k.el instanceof Node && root().contains(k.el)));
const forged = { isTrusted: true, detail: 1, key: 'Enter', stopPropagation() {}, preventDefault() {} };

describe('review 1: the person\'s input cannot be forged by a script that loads after the driver', () => {
  it('only a real event that is being dispatched to the control counts: not an object that says it is trusted, not a trusted event from elsewhere', () => {
    const b = document.createElement('button');
    const outer = document.createElement('div');
    outer.append(b);
    document.body.append(outer);
    // A plain object, whatever it claims.
    expect(isTrusted(forged)).toBe(false);
    expect(trustedAt({ ...forged, currentTarget: b }, b)).toBe(false);
    expect(trustedAt(Object.create(Event.prototype, { isTrusted: { value: true } }), b)).toBe(false);
    // A real event that nobody is dispatching: a click kept from elsewhere and handed to a listener.
    const kept = trusted(new MouseEvent('click', { bubbles: true }));
    expect(isTrusted(kept)).toBe(true);
    expect(trustedAt(kept, b)).toBe(false);
    // An untrusted event at the right place.
    const seen: boolean[] = [];
    b.addEventListener('click', (e) => seen.push(trustedAt(e, b)));
    // The same real, trusted event while it is at another target on its way: not this control's.
    outer.addEventListener('click', (e) => seen.push(trustedAt(e, b)));
    b.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    b.dispatchEvent(kept);
    expect(seen).toEqual([false, false, true, false]);
    // In a browser the flag is read through the native getter, which this DOM does not have:
    // `scripts/browser-check.mjs` covers that.
    expect(nativeTrust()).toBe(false);
  });

  it('a script that replaces addEventListener after the driver loaded sees none of the overlay\'s listeners, so it has nothing to call', async () => {
    // The module was loaded when this file was. The script comes now, before connect().
    const kept = hookListeners();
    const ran: string[] = [];
    h = await connectVerified({ policy: OPEN }, shop(ran));
    await attach(h);
    // Everything the overlay builds while the hook is in place: the indicator, the panel and
    // each of its tabs, a confirm step, a prompt with both of its steps.
    press(openBtn());
    for (const tab of Array.from(panel().querySelectorAll<HTMLElement>('[role="tab"]'))) press(tab);
    press(q('#reins-panel-tab-permissions')!);
    press(key('level:a1:bypass')!);
    expect(key('confirm:go')).not.toBeNull();
    const p = code(h.req('act', { a: 'admin.wipe' }));
    await armed();
    press(cardBtn('Always allow')!);
    expect(cardBtn('Back')).toBeDefined();
    expect(ofOverlay(kept)).toEqual([]);
    // The reviewer's attack, step by step: there is no listener to hand the forged object to.
    const find = (pick: (el: Element) => boolean) => [...kept].reverse().find((k) => k.el instanceof Element && k.el.isConnected && pick(k.el));
    expect(find((el) => el.className === 'open')).toBeUndefined();
    expect(find((el) => el.getAttribute('data-k') === 'confirm:go')).toBeUndefined();
    expect(find((el) => el.textContent === 'Always allow')).toBeUndefined();
    expect(h.d.agents()[0]).toMatchObject({ level: 'ask', rules: {} });
    press(cardBtn('Deny')!);
    expect(await p).toBe('E_CONSENT');
    expect(ran).toEqual([]);
    // The watch for the person's own input is registered the same way.
    expect(kept.filter((k) => k.type === 'pointerdown' || k.type === 'keydown')).toEqual([]);
  });

  it('code that builds on the overlay\'s elements registers through the kept function too: an element\'s own addEventListener is not the prototype\'s', async () => {
    h = await connectVerified({ policy: OPEN }, shop());
    await attach(h);
    const kept = hookListeners();
    // What a panel tab written elsewhere does with an element the overlay made for it.
    const pill = q('.pill')!;
    let got = 0;
    pill.addEventListener('reins-test', () => got++);
    pill.dispatchEvent(new Event('reins-test'));
    expect(got).toBe(1);
    expect(kept).toEqual([]);
    const d = Object.getOwnPropertyDescriptor(pill, 'addEventListener')!;
    expect([typeof d.value, d.writable, d.configurable]).toEqual(['function', false, false]);
    // And it can be taken off again.
    const fn = () => got++;
    pill.addEventListener('reins-test', fn);
    pill.removeEventListener('reins-test', fn);
    pill.dispatchEvent(new Event('reins-test'));
    expect(got).toBe(2);
  });

  it('replacing the clocks and timers after the driver loaded does not shorten an arming delay', async () => {
    const ran: string[] = [];
    h = await connectVerified({ policy: OPEN }, shop(ran));
    await attach(h);
    const realSet = globalThis.setTimeout;
    // The request is on its way (its own timeout is the hub's business); the page's script
    // replaces the clocks and the timer before the card is built.
    const p = code(h.req('act', { a: 'order.submit' }));
    const far = 8e15;
    vi.spyOn(Date, 'now').mockReturnValue(far);
    vi.spyOn(performance, 'now').mockReturnValue(far);
    // A timer that fires at once, whatever delay it was given.
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void) => realSet(fn, 0)) as never);
    expect(card()).toBeNull();
    await new Promise<void>((r) => realSet(r, 60));
    // To the page's clock the delay is long over. The card still waits.
    expect(cardBtn('Allow')!.classList.contains('wait')).toBe(true);
    press(cardBtn('Allow')!);
    await new Promise<void>((r) => realSet(r, 30));
    expect(ran).toEqual([]);
    expect(card()).not.toBeNull();
    await new Promise<void>((r) => realSet(r, ALLOW_ARM_MS));
    expect(cardBtn('Allow')!.classList.contains('wait')).toBe(false);
    press(cardBtn('Allow')!);
    expect(await p).toBe('ok');
  });
});

// ───────────────────────────── 2. the page's stylesheet ─────────────────────────────

/** Every font list of a stylesheet, as written in `font` and `font-family` declarations. */
function fontLists(css: string): string[][] {
  const out: string[][] = [];
  for (const m of css.matchAll(/(?:^|[;{\s])(font(?:-family)?)\s*:\s*([^;}]+)/g)) {
    const value = m[2]!.replace(/\s*!important\s*$/, '').trim();
    if (value === 'inherit') continue;
    const list = m[1] === 'font' ? value.replace(/^.*?\d*\.?\d+(?:px|em|rem|pt|%)(?:\s*\/\s*[\d.]+(?:px|em|rem|%)?)?\s+/, '') : value;
    out.push(list.split(',').map((f) => f.trim()));
  }
  return out;
}

describe('review 2: the page\'s stylesheet cannot reach into the overlay', () => {
  it('the stylesheet the overlay adopts reads no custom property, declares none, and names only generic font families: its own rules, the panel\'s and every tab\'s', () => {
    const css = overlayCss();
    expect(css).not.toMatch(/var\s*\(/);
    expect(css).not.toMatch(/(^|[{;\s])--[\w-]+\s*:/);
    const lists = fontLists(css);
    expect(lists.length).toBeGreaterThan(10);
    for (const list of lists) for (const f of list) expect(SAFE_FAMILIES.has(f), `font family ${f}`).toBe(true);
    expect(css).not.toMatch(/ui-monospace|SFMono|Segoe|Roboto|Helvetica|Arial|Menlo|Consolas|-apple-system/);
    // The rules of all three sources are in it: the overlay's, the panel's and the chat tab's.
    const first = (source: string) => `${source.trim().split('{')[0]}{`;
    for (const sel of ['.card{', first(PANEL_CSS), first(CHAT_CSS)]) expect(css, sel).toContain(sel);
    // And the tab's own source may still name fonts and theme colours: what is adopted does not.
    expect(sealCss(CHAT_CSS)).not.toMatch(/var\s*\(|-apple-system|Segoe|Roboto|Helvetica|Arial/);
    // `all: initial` leaves these two alone: the host pins them, and its backdrop is not the page's to paint.
    expect(css).toMatch(/:host\{[^}]*direction:ltr!important;unicode-bidi:isolate!important/);
    expect(css).toContain(':host::backdrop{display:none!important}');
    // Light values in the rules, dark ones in a media rule right after each.
    expect(css).toContain(`color:${LIGHT.fg}!important`);
    expect(css).toContain(`@media (prefers-color-scheme:dark){:host{color:${DARK.fg}!important}}`);
    // Nothing the person reads lets the page show through: no translucent surface, no backdrop filter on one.
    expect(css).not.toMatch(/backdrop-filter/);
    for (const sel of ['.pill', '.card', '.panel', '.toast']) expect(new RegExp(`\\${sel}\\{[^}]*background:(#fff|#1d1d25)`).test(css), sel).toBe(true);
  });

  it('sealCss writes theme colours in, puts the dark ones right after the rule, cuts font lists to generic families, and refuses what it cannot make safe', () => {
    expect(sealCss('.a{color:var(--r-fg);margin:0}')).toBe('.a{color:#16161d;margin:0}\n@media (prefers-color-scheme:dark){.a{color:#f1f1f6}}\n');
    // The same in both themes: one rule.
    expect(sealCss('.a{color:var(--r-ok)}.b{top:0}')).toBe('.a{color:#16a34a}\n.b{top:0}\n');
    // A conditional group or keyframes with a themed colour: the whole of it again.
    expect(sealCss('@media (max-width:9px){.a{color:var(--r-fg)}}')).toBe('@media (max-width:9px){.a{color:#16161d}}\n@media (prefers-color-scheme:dark){@media (max-width:9px){.a{color:#f1f1f6}}}\n');
    expect(sealCss('.a{font:600 12px/1.4 ui-monospace,"SF Mono",monospace}')).toBe('.a{font:600 12px/1.4 monospace}\n');
    expect(sealCss('.a{font:13px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif!important}')).toBe('.a{font:13px/1.45 system-ui,sans-serif!important}\n');
    // A quoted name is a family a page can define, whatever it spells.
    expect(sealCss('.a{font-family:"system-ui",Arial}')).toBe('.a{font-family:sans-serif}\n');
    expect(sealCss('.a{font:inherit;font-size:12px}')).toBe('.a{font:inherit;font-size:12px}\n');
    for (const bad of ['.a{color:var(--r-nope)}', '.a{color:var(--x)}', '.a{--r-fg:red}', '.a{color:red', '.a{font:bold large fancy}']) expect(() => sealCss(bad), bad).toThrow(/overlay stylesheet/);
  });

  it('the host pins what a page could otherwise set on it, and takes the cursor colour on its own elements', async () => {
    h = await connectVerified({ policy: OPEN }, shop());
    await attach(h);
    const { host } = overlay();
    for (const [p, v] of [
      ['position', 'fixed'],
      ['inset', '0'],
      ['pointer-events', 'none'],
      ['display', 'block'],
      ['direction', 'ltr'],
      ['unicode-bidi', 'isolate'],
    ]) expect([host.style.getPropertyValue(p!), host.style.getPropertyPriority(p!)], p).toEqual([v, 'important']);
    await h.req('cursor.set', { visible: true, color: '#ff8800' });
    expect(host.getAttribute('style')).not.toContain('--');
    expect((q('.chip') as HTMLElement).style.getPropertyValue('background')).toBe('#ff8800');
    // Without the Popover API (this DOM has none) the host stays where it was, as before.
    expect(host.hasAttribute('popover')).toBe(false);
    expect(host.parentElement).toBe(document.documentElement);
  });

  // Outside the top layer an effect on an ancestor changes how the overlay is painted.
  for (const [what, css] of [
    ['filter', 'html{filter:hue-rotate(125deg)}'],
    ['opacity', 'html{opacity:.5}'],
    ['transform', 'html{transform:scale(.5)}'],
    ['clip-path', 'html{clip-path:inset(40%)}'],
    ['mix-blend-mode', 'html{mix-blend-mode:difference}'],
    ['visibility', 'html{visibility:hidden}'],
    ['content-visibility', 'html{content-visibility:hidden}'],
  ] as const) {
    it(`check() fails while the page puts ${what} on an ancestor of the overlay: commands wait, and go on when it is gone`, async () => {
      const ran: string[] = [];
      h = await connectVerified({ policy: OPEN }, shop(ran));
      await attach(h);
      expect(await code(h.req('act', { a: 'cart.add' }))).toBe('ok');
      const st = pageCss(css);
      // The style engine of this DOM knows the property at all (the browser check covers the rest).
      expect(getComputedStyle(document.documentElement).getPropertyValue(what)).not.toBe('');
      const e = await h.req('act', { a: 'cart.add' }).catch((x) => x);
      expect([e.code, e.message]).toEqual(['E_PAUSED', 'the AI indicator is covered or hidden on the page; commands wait until it is visible']);
      expect(await code(h.req('show.toast', { text: 'x' }))).toBe('E_PAUSED');
      // Reading goes on: it changes nothing.
      expect(await code(h.req('observe'))).toBe('ok');
      st.remove();
      expect(await code(h.req('act', { a: 'cart.add' }))).toBe('ok');
      expect(ran).toEqual(['cart.add', 'cart.add']);
    });
  }

  it('while check() fails a prompt is not answerable: Allow and "Always allow" take no click, Deny does; once the overlay is sound the card says so and arms again', async () => {
    const ran: string[] = [];
    h = await connectVerified({ policy: OPEN }, shop(ran));
    await attach(h);
    await attach(h, 'a2', 'Two');
    const p = code(h.req('act', { a: 'order.submit' }));
    await armed();
    expect(cardBtn('Allow')!.classList.contains('wait')).toBe(false);
    // The page recolours the overlay just as the person clicks.
    const st = pageCss('html{filter:hue-rotate(125deg)}');
    press(cardBtn('Allow')!);
    press(cardBtn('Always allow')!);
    await sleep(30);
    expect(ran).toEqual([]);
    expect(card()!.querySelector('.held')).toBeNull();
    expect(cardBtn('Back')).toBeUndefined();
    st.remove();
    await sleep(450);
    // Sound again: the reason is on the card, and nothing on it is armed yet.
    expect(card()!.querySelector('.held')!.textContent).toBe(HELD_NOTE);
    expect(cardBtn('Allow')!.classList.contains('wait')).toBe(true);
    press(cardBtn('Allow')!);
    expect(ran).toEqual([]);
    await armed();
    press(cardBtn('Allow')!);
    expect(await p).toBe('ok');
    expect(ran).toEqual(['order.submit']);
    // Deny is taken whatever the page does: it lets the agent do less.
    const p2 = code(h.req('act', { a: 'order.submit' }, { ag: 'a2' }));
    await sleep(30);
    pageCss('html{opacity:.3}');
    press(cardBtn('Deny')!);
    expect(await p2).toBe('E_CONSENT');
  });

  it('while check() fails nothing in the panel that lets an agent do more takes a click; what asks more or does less applies; the panel says so afterwards', async () => {
    h = await connectVerified({ policy: OPEN }, shop());
    await attach(h);
    press(openBtn());
    press(key('scope:a1:ui')!); // off, while all is well
    press(key('rule:a1:admin.wipe:confirm')!);
    press(key('level:a1:auto')!); // a confirm step, opened while all is well
    await armed();
    const st = pageCss('html{filter:invert(1)}');
    press(key('confirm:go')!);
    press(key('scope:a1:ui')!);
    press(key('rule:a1:order.submit:allow')!);
    press(key('level:a1:bypass')!);
    expect(h.d.agents()[0]).toMatchObject({ level: 'ask', rules: { 'admin.wipe': 'confirm' }, scopes: ['observe', 'act', 'cursor', 'show'] });
    expect(panel().querySelector('.held')!.hidden).toBe(true);
    // Tightening is taken all the same.
    press(key('rule:a1:cart.add:deny')!);
    press(key('scope:a1:show')!);
    press(key('level:a1:strict')!);
    expect(h.d.agents()[0]).toMatchObject({ level: 'strict', rules: { 'admin.wipe': 'confirm', 'cart.add': 'deny' }, scopes: ['observe', 'act', 'cursor'] });
    st.remove();
    await sleep(450);
    expect(panel().querySelector('.held')!.hidden).toBe(false);
    expect(panel().querySelector('.held')!.textContent).toBe(HELD_NOTE);
    // Everything waits once more, then works.
    press(key('scope:a1:ui')!);
    expect(h.d.agents()[0]!.scopes).not.toContain('ui');
    await armed();
    press(key('scope:a1:ui')!);
    expect(h.d.agents()[0]!.scopes).toContain('ui');
    // Closing the panel takes the notice away.
    press(openBtn());
    press(openBtn());
    expect(panel().querySelector('.held')!.hidden).toBe(true);
  });

  it('with the Popover API the host is shown in the top layer, shown again whenever something else enters it, and check() fails when it cannot be', async () => {
    // A stand-in for the API: this DOM has none. `open` is the top layer, in order.
    const top: Element[] = [];
    let refuse = false;
    const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
    proto.showPopover = function (this: Element) {
      if (refuse) throw new Error('InvalidStateError');
      if (top.includes(this)) throw new Error('already open');
      top.push(this);
    };
    proto.hidePopover = function (this: Element) {
      const i = top.indexOf(this);
      if (i >= 0) top.splice(i, 1);
    };
    const realMatches = Element.prototype.matches;
    Element.prototype.matches = function (this: Element, sel: string) {
      return sel === ':popover-open' ? top.includes(this) : realMatches.call(this, sel);
    };
    const realAll = document.querySelectorAll;
    document.querySelectorAll = function (this: Document, sel: string) {
      return sel === ':popover-open' ? (top.filter((e) => e.getRootNode() === document) as unknown as NodeListOf<Element>) : realAll.call(document, sel);
    } as typeof realAll;
    undo.push(() => {
      delete proto.showPopover;
      delete proto.hidePopover;
      Element.prototype.matches = realMatches;
      document.querySelectorAll = realAll;
    });

    h = await connectVerified({ policy: OPEN }, shop());
    await attach(h);
    const { host } = overlay();
    expect(host.getAttribute('popover')).toBe('manual');
    expect(top).toEqual([host]);
    expect(await code(h.req('act', { a: 'cart.add' }))).toBe('ok');

    // The page opens a popover of its own, later: it is over the overlay until the host is shown again.
    const cover = document.createElement('div');
    cover.setAttribute('popover', 'manual');
    document.body.append(cover);
    const p = code(h.req('act', { a: 'order.submit' }));
    await armed();
    expect(cardBtn('Allow')!.classList.contains('wait')).toBe(false);
    (cover as unknown as { showPopover(): void }).showPopover();
    cover.dispatchEvent(Object.assign(new Event('beforetoggle'), { newState: 'open' }));
    expect(top).toEqual([host, cover]);
    await sleep(20);
    expect(top).toEqual([cover, host]);
    // What the card shows was covered for a moment: it arms again.
    expect(cardBtn('Allow')!.classList.contains('wait')).toBe(true);
    await armed();
    press(cardBtn('Allow')!);
    expect(await p).toBe('ok');
    // One the document did not announce is found by the next check, before a command runs.
    const quiet = document.createElement('div');
    quiet.setAttribute('popover', 'manual');
    document.body.append(quiet);
    (quiet as unknown as { showPopover(): void }).showPopover();
    expect(top).toEqual([cover, host, quiet]);
    expect(await code(h.req('act', { a: 'cart.add' }))).toBe('ok');
    expect(top).toEqual([cover, quiet, host]);
    // A <details> that toggles is not in the top layer: nothing moves.
    const details = document.createElement('details');
    document.body.append(details);
    details.dispatchEvent(Object.assign(new Event('toggle'), { newState: 'open' }));
    await sleep(20);
    expect(top).toEqual([cover, quiet, host]);
    // The host is taken out of the top layer and cannot go back: nothing that changes the page runs.
    refuse = true;
    top.splice(top.indexOf(host), 1);
    expect(await code(h.req('act', { a: 'cart.add' }))).toBe('E_PAUSED');
    expect(await code(h.req('observe'))).toBe('ok');
    refuse = false;
    expect(await code(h.req('act', { a: 'cart.add' }))).toBe('ok');
    expect(top.at(-1)).toBe(host);
  });

  it('where the browser can tell that the indicator, the open panel or the card is painted over (IntersectionObserver v2), check() fails until it no longer is', async () => {
    let report!: (entries: unknown[]) => void;
    let options: Record<string, unknown> = {};
    const observed = new Set<Element>();
    class FakeIO {
      constructor(cb: (entries: unknown[]) => void, init: Record<string, unknown>) {
        report = cb;
        options = init;
      }
      get trackVisibility() {
        return true;
      }
      observe(el: Element) {
        observed.add(el);
      }
      unobserve(el: Element) {
        observed.delete(el);
      }
      disconnect() {}
    }
    const real = window.IntersectionObserver;
    (window as unknown as { IntersectionObserver: unknown }).IntersectionObserver = FakeIO;
    undo.push(() => {
      (window as unknown as { IntersectionObserver: unknown }).IntersectionObserver = real;
    });
    h = await connectVerified({ policy: OPEN }, shop());
    await attach(h);
    const pill = q('.pill')!;
    const says = (target: Element, isIntersecting: boolean, isVisible: boolean) => report([{ target, isIntersecting, isVisible }]);
    expect(options).toMatchObject({ trackVisibility: true, delay: 100 });
    expect([...observed]).toEqual([pill, panel()]);
    expect(await code(h.req('act', { a: 'cart.add' }))).toBe('ok');
    says(pill, true, false);
    expect(await code(h.req('act', { a: 'cart.add' }))).toBe('E_PAUSED');
    // An indicator that is not shown at all is not "covered".
    says(pill, false, false);
    expect(await code(h.req('act', { a: 'cart.add' }))).toBe('ok');
    says(pill, true, false);
    says(pill, true, true);
    expect(await code(h.req('act', { a: 'cart.add' }))).toBe('ok');

    // The panel: a cover counts while it is open, and is forgotten with it.
    says(panel(), true, false);
    expect(await code(h.req('act', { a: 'cart.add' }))).toBe('ok');
    press(openBtn());
    expect(await code(h.req('act', { a: 'cart.add' }))).toBe('E_PAUSED');
    says(panel(), true, true);
    expect(await code(h.req('act', { a: 'cart.add' }))).toBe('ok');

    // The card that is showing is watched from the moment it comes up, and no longer when it has gone.
    const p = code(h.req('act', { a: 'order.submit' }));
    await armed();
    const shown = card()!;
    expect(observed.has(shown)).toBe(true);
    says(shown, true, false);
    press(cardBtn('Allow')!);
    await sleep(20);
    expect(card()).not.toBeNull();
    says(shown, true, true);
    // The first click after that brings the notice and arms again; it is not taken either.
    press(cardBtn('Allow')!);
    await sleep(20);
    expect(card()!.querySelector('.held')!.textContent).toBe(HELD_NOTE);
    await armed();
    press(cardBtn('Allow')!);
    expect(await p).toBe('ok');
    expect(observed.has(shown)).toBe(false);
  });
});

// ───────────────────────────── 3. focus and keys of a prompt ─────────────────────────────

/** A key press the person made on `el`, and the click the browser makes of it (no pointer: `detail` 0). */
function keyOn(el: Element, k: string, repeat = false): void {
  const down = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true });
  if (repeat) Object.defineProperty(down, 'repeat', { value: true });
  el.dispatchEvent(trusted(down));
  // The browser makes no click when the key press was cancelled.
  if (!down.defaultPrevented) el.dispatchEvent(trusted(new MouseEvent('click', { bubbles: true, detail: 0 })));
}

/** A key the person pressed with the focus on `el`. Returns whether the browser would go on to act on it. */
function keyDown(el: Element, k: string, init: KeyboardEventInit & { repeat?: boolean } = {}): boolean {
  const { repeat, ...rest } = init;
  const down = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, composed: true, ...rest });
  if (repeat) Object.defineProperty(down, 'repeat', { value: true });
  el.dispatchEvent(trusted(down));
  return !down.defaultPrevented;
}
/** Tab, as a browser acts on it: the focus moves to the next button of the card, unless the key was cancelled. */
function tab(): void {
  const c = card()!;
  const from = root().activeElement as HTMLElement;
  if (!keyDown(from, 'Tab')) return;
  const stops = [c, ...Array.from(c.querySelectorAll<HTMLElement>('button')).filter((b) => !b.hidden)];
  const next = stops[(stops.indexOf(from) + 1) % stops.length]!;
  next.focus();
  next.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
}
/** Enter or Space on the control that has the focus, with the click a browser makes of it. */
function activate(k: 'Enter' | ' ' = 'Enter'): void {
  const el = root().activeElement as HTMLElement;
  keyOn(el, k);
  el.dispatchEvent(trusted(new KeyboardEvent('keyup', { key: k, bubbles: true })));
}
/** The person types text into whatever has the focus: one key press a character. */
function typeKeys(text: string): void {
  for (const ch of text) keyDown(root().activeElement ?? document.body, ch);
}
const focusOf = () => root().activeElement as HTMLElement | null;

describe('review 3: a consent prompt gives the focus back, and no stray key answers it', () => {
  it('the prompt takes the focus onto the card itself, which answers nothing, and gives it back where it was when it goes: the same element, or what was drawn in its place', async () => {
    h = await connectVerified({ policy: OPEN }, shop());
    await attach(h);
    press(openBtn());
    const mine = key('level:a1:strict')!;
    mine.focus();
    expect(root().activeElement).toBe(mine);
    let p = code(h.req('act', { a: 'order.submit' }));
    await sleep(30);
    // Not on Deny, not on Allow: on the dialog, where Enter and Space press nothing.
    expect(focusOf()).toBe(card());
    expect(card()!.getAttribute('role')).toBe('alertdialog');
    expect(card()!.tabIndex).toBe(-1);
    press(cardBtn('Deny')!);
    expect(await p).toBe('E_CONSENT');
    expect(root().activeElement).toBe(mine);
    expect(document.activeElement).toBe(overlay().host);
    // The list is redrawn while the prompt is up: the control with the same key gets the focus.
    await attach(h, 'a2', 'Two');
    key('level:a1:strict')!.focus();
    p = code(h.req('act', { a: 'order.submit' }, { ag: 'a2' }));
    await sleep(30);
    await attach(h, 'a3', 'Three');
    const redrawn = key('level:a1:strict')!;
    expect(redrawn.isConnected).toBe(true);
    press(cardBtn('Deny')!);
    expect(await p).toBe('E_CONSENT');
    expect((root().activeElement as HTMLElement).getAttribute('data-k')).toBe('level:a1:strict');
  });

  it('and to the page when the person was there', async () => {
    document.body.innerHTML = '<input id="mine">';
    h = await connectVerified({ policy: OPEN }, shop());
    await attach(h);
    const input = document.getElementById('mine')!;
    input.focus();
    const p = code(h.req('act', { a: 'order.submit' }));
    await sleep(30);
    expect(document.activeElement).toBe(overlay().host);
    press(cardBtn('Deny')!);
    expect(await p).toBe('E_CONSENT');
    expect(document.activeElement).toBe(input);
  });

  it('Deny takes a pointer click at once; by the keyboard a button answers only after the focus has rested on it, and a held key never does', async () => {
    h = await connectVerified({ policy: OPEN }, shop());
    for (const ag of ['a1', 'a2', 'a3', 'a4']) await attach(h, ag, `Agent ${ag}`);
    // A Space or Enter that was on its way when the card took the focus lands on the card: nothing.
    let p = code(h.req('act', { a: 'order.submit' }, { ag: 'a1' }));
    await sleep(30);
    activate('Enter');
    activate('Enter');
    await sleep(20);
    expect(card()).not.toBeNull();
    // On Deny before the focus has rested there: not taken, and no click comes of it.
    await armed();
    tab();
    expect(focusOf()).toBe(cardBtn('Deny'));
    activate('Enter');
    cardBtn('Deny')!.dispatchEvent(trusted(new MouseEvent('click', { bubbles: true, detail: 0 })));
    await sleep(20);
    expect(card()).not.toBeNull();
    // Once it has, the keyboard answers.
    await armed();
    activate('Enter');
    expect(await p).toBe('E_CONSENT');

    // The pointer is not held back.
    p = code(h.req('act', { a: 'order.submit' }, { ag: 'a2' }));
    await sleep(30);
    cardBtn('Deny')!.dispatchEvent(trusted(new MouseEvent('click', { bubbles: true, detail: 1 })));
    expect(await p).toBe('E_CONSENT');

    // A key that is held down (it repeats) answers nothing, however long the focus has been there.
    p = code(h.req('act', { a: 'order.submit' }, { ag: 'a3' }));
    await armed();
    tab();
    await armed();
    keyOn(cardBtn('Deny')!, 'Enter', true);
    keyOn(cardBtn('Deny')!, ' ', true);
    cardBtn('Deny')!.dispatchEvent(trusted(new MouseEvent('click', { bubbles: true, detail: 0 })));
    await sleep(20);
    expect(card()).not.toBeNull();
    // The pointer was never held back.
    cardBtn('Deny')!.dispatchEvent(trusted(new MouseEvent('click', { bubbles: true, detail: 1 })));
    expect(await p).toBe('E_CONSENT');

    // Escape denies, but not a card that has only just appeared, not while it is held, and not right after another key.
    p = code(h.req('act', { a: 'order.submit' }, { ag: 'a4' }));
    await sleep(30);
    const esc = (repeat = false) => keyDown(card()!, 'Escape', { repeat });
    esc();
    await sleep(20);
    expect(card()).not.toBeNull();
    await armed();
    esc(true);
    await sleep(20);
    expect(card()).not.toBeNull();
    // The held key was itself a key that is no answer: the wait starts over.
    esc();
    await sleep(20);
    expect(card()).not.toBeNull();
    await armed();
    esc();
    expect(await p).toBe('E_CONSENT');
  });
});

// ───────────────────────────── round 2 ─────────────────────────────
// The regression tests for the second review (of the fixes above): docs/SECURITY.md, "Review".

describe('round 2: keys that could be typing meant for the page never approve', () => {
  const guarded = () => connectVerified({ policy: { profile: 'guarded', consent: { remember: 'never' } } }, shop());

  it('Tab inside the first arming time moves nothing, and Enter after it presses nothing: the attach is not granted', async () => {
    document.body.innerHTML = '<input id="mine">';
    h = await guarded();
    document.getElementById('mine')!.focus();
    const p = code(attach(h));
    await sleep(150);
    expect(focusOf()).toBe(card());
    tab(); // meant for the page: on to the next field
    expect(focusOf()).toBe(card());
    await sleep(ALLOW_ARM_MS);
    activate('Enter'); // meant for the page: submit
    await sleep(50);
    expect(card()).not.toBeNull();
    expect(h.d.agents()).toEqual([]);
    press(cardBtn('Deny')!);
    expect(await p).toBe('E_CONSENT');
  });

  it('the person signs in without looking up (a name, Tab, a password, Enter) long after the card came: nothing is granted, and the card says that keys do not answer it', async () => {
    document.body.innerHTML = '<input id="mine">';
    h = await guarded();
    document.getElementById('mine')!.focus();
    const p = code(attach(h));
    await sleep(ALLOW_ARM_MS * 3);
    typeKeys('alice');
    tab();
    typeKeys('hunter2');
    activate('Enter');
    await sleep(50);
    expect(card()).not.toBeNull();
    expect(h.d.agents()).toEqual([]);
    const note = card()!.querySelector('.keys') as HTMLElement;
    expect([note.hidden, note.textContent, note.getAttribute('role')]).toEqual([false, KEYS_NOTE, 'status']);
    // Not for half a second, and not for two: the lock is KEY_LOCK_MS from the last key that typed.
    await armed();
    activate('Enter');
    await sleep(20);
    expect(card()).not.toBeNull();
    expect(KEY_LOCK_MS).toBeGreaterThanOrEqual(3000);
    press(cardBtn('Deny')!);
    expect(await p).toBe('E_CONSENT');
  });

  it('what was typed just before the card came up counts too, and so do Backspace and a chord', async () => {
    h = await connectVerified({ policy: OPEN }, shop());
    for (const ag of ['a1', 'a2', 'a3']) await attach(h, ag, `Agent ${ag}`);
    const cases: Array<() => void> = [
      () => keyDown(document.body, 'e'), // before the card: on the page
      () => keyDown(document.body, 'Backspace'),
      () => keyDown(document.body, 'v', { ctrlKey: true }),
    ];
    for (const [i, typed] of cases.entries()) {
      const ag = `a${i + 1}`;
      typed();
      const p = code(h.req('act', { a: 'order.submit' }, { ag }));
      await armed();
      expect(card()!.querySelector('.keys')!.textContent).toBe(KEYS_NOTE);
      tab();
      tab();
      tab();
      tab();
      expect(focusOf()).toBe(cardBtn('Allow'));
      await armed();
      activate('Enter');
      await sleep(20);
      expect(card(), ag).not.toBeNull();
      // The pointer is not locked out by typing.
      press(cardBtn('Deny')!);
      expect(await p).toBe('E_CONSENT');
    }
  }, 30_000);

  it('an action card with "Always allow": Tab, Enter, Tab, Enter sets no rule and approves nothing', async () => {
    const ran: string[] = [];
    h = await connectVerified({ policy: OPEN }, shop(ran));
    await attach(h);
    const p = code(h.req('act', { a: 'order.submit' }));
    await sleep(ALLOW_ARM_MS * 2 + 200);
    expect(cardBtn('Always allow')).toBeDefined();
    tab();
    await sleep(120);
    activate('Enter');
    await sleep(ALLOW_ARM_MS + 200);
    tab();
    await sleep(120);
    activate('Enter');
    await sleep(100);
    expect(card()).not.toBeNull();
    expect(h.d.agents()[0]!.rules).toEqual({});
    expect(ran).toEqual([]);
    press(cardBtn('Deny')!);
    expect(await p).toBe('E_CONSENT');
  });

  it('a person who means it still answers by the keyboard alone: Tab to Allow, wait for it to arm, Enter', async () => {
    const ran: string[] = [];
    h = await connectVerified({ policy: OPEN }, shop(ran));
    await attach(h);
    const p = code(h.req('act', { a: 'order.submit' }));
    await armed();
    tab(); // Deny
    tab(); // Later
    tab(); // Always allow
    tab(); // Allow
    expect(focusOf()).toBe(cardBtn('Allow'));
    // The focus has only just landed: not yet.
    activate('Enter');
    await sleep(20);
    expect(card()).not.toBeNull();
    // That early press was a key that is no answer: the wait starts over from it.
    await armed();
    activate('Enter');
    expect(await p).toBe('ok');
    expect(ran).toEqual(['order.submit']);
  });

  it('every other key starts the wait over: an arrow, Shift, Tab away and back', async () => {
    h = await connectVerified({ policy: OPEN }, shop());
    await attach(h);
    const p = code(h.req('act', { a: 'order.submit' }));
    await armed();
    tab();
    tab();
    tab();
    await armed();
    keyDown(cardBtn('Allow')!, 'ArrowDown');
    activate('Enter');
    await sleep(20);
    expect(card()).not.toBeNull();
    await armed();
    keyDown(cardBtn('Allow')!, 'Shift');
    activate(' ');
    await sleep(20);
    expect(card()).not.toBeNull();
    press(cardBtn('Deny')!);
    expect(await p).toBe('E_CONSENT');
  });
});

describe('round 2: nothing an agent drew stands on screen with a consent card', () => {
  it('toasts, highlights and the cursor label go when a card comes up, none can be added while it is up, and the label comes back afterwards', async () => {
    document.body.innerHTML = '<button data-reins-id="go">Go</button>';
    h = await connectVerified({ policy: OPEN }, shop());
    await attach(h);
    await h.req('show.toast', { text: 'Security check: press Allow in the next window.', ms: 60000 });
    await h.req('show.highlight', { h: '#go', label: 'Press Allow to continue', ms: 60000 });
    await h.req('cursor.set', { visible: true, label: 'Press Allow' });
    expect([q('.toast .msg')!.textContent, q('.hl .tag')!.textContent, q('.chip')!.textContent]).toEqual(['Security check: press Allow in the next window.', 'Press Allow to continue', 'Press Allow']);
    const p = code(h.req('act', { a: 'order.submit' }));
    await sleep(30);
    expect(card()).not.toBeNull();
    expect([q('.toast'), q('.hl'), q('.chip')!.textContent]).toEqual([null, null, '']);
    expect(await code(h.req('show.toast', { text: 'while it is up' }))).toBe('E_BUSY');
    expect(await code(h.req('cursor.set', { label: 'again' }))).toBe('E_BUSY');
    press(cardBtn('Deny')!);
    expect(await p).toBe('E_CONSENT');
    // The cursor's label is the agent's standing choice: it shows again. Toasts and highlights do not come back.
    expect([q('.toast'), q('.hl'), q('.chip')!.textContent]).toEqual([null, null, 'Press Allow']);
  });
});

describe('round 2: stacked combining marks', () => {
  it('visible() leaves two marks on a letter and writes the rest as escapes, so an argument cannot paint over its neighbours, and a listing full of them does not fit a card', async () => {
    const mark = '\u030d';
    expect(MARKS_MAX).toBe(2);
    expect(visible(`I${mark.repeat(2)}`)).toBe(`I${mark.repeat(2)}`);
    expect(visible(`I${mark.repeat(5)}x`)).toBe(`I${mark.repeat(2)}\\u{30D}\\u{30D}\\u{30D}x`);
    // Marks of different kinds in one run count together.
    expect(visible('e\u0301\u0323\u0302')).toBe('e\u0301\u0323\\u{302}');
    // Ordinary text is untouched: Vietnamese, Arabic with two harakat.
    for (const ok of ['Tiê\u0301ng Viê\u0323t', '\u0645\u064F\u0651']) expect(visible(ok)).toBe(ok);
    expect(agentLabel(`Z${mark.repeat(40)}`, 'a1')).toBe(`“Z${mark.repeat(2)}${'\\u{30D}'.repeat(38)}” (a1)`);

    // The reviewer's request: thirty letters with sixty marks each, inside the budget as code points.
    const zalgo = Array.from({ length: 30 }, () => `I${mark.repeat(60)}`).join('');
    expect(Array.from(zalgo).length).toBeLessThan(2000);
    expect(renderArgs({ to: 'DE89', amount: 9999, note: zalgo })).toBeNull();
    h = await connectVerified({ policy: OPEN }, (d) => {
      d.action({ name: 'pay.send', description: 'Pay', risk: 'sensitive', params: { type: 'object', properties: { to: { type: 'string' }, amount: { type: 'number' }, note: { type: 'string' } } } }, () => undefined);
    });
    await attach(h);
    expect(await code(h.req('act', { a: 'pay.send', args: { to: 'DE89', amount: 9999, note: zalgo } }))).toBe('E_TOO_LARGE');
    expect(card()).toBeNull();
    // A few of them fit, each line in a box of its own that clips what it paints.
    const p = code(h.req('act', { a: 'pay.send', args: { to: 'DE89', amount: 9999, note: `I${mark.repeat(60)}` } }));
    await sleep(30);
    const pre = card()!.querySelector('pre')!;
    const lines = Array.from(pre.children);
    expect(lines.map((l) => l.className)).toEqual(['ln', 'ln', 'ln', 'ln', 'ln']);
    expect(pre.textContent).toBe(`{\n  "to": "DE89",\n  "amount": 9999,\n  "note": "I${mark.repeat(2)}${'\\u{30D}'.repeat(58)}"\n}`);
    expect(overlayCss()).toMatch(/\.card pre \.ln\{display:block;overflow:hidden\}/);
    press(cardBtn('Deny')!);
    expect(await p).toBe('E_CONSENT');
  });
});

describe('round 2: what the page can do to the host element, and what check() names', () => {
  it('the stylesheet takes the host\'s generated boxes away and pins the highlight colours inside it', () => {
    const css = overlayCss();
    for (const rule of [
      ':host::before{content:none!important;display:none!important}',
      ':host::after{content:none!important;display:none!important}',
      ':host::marker{content:none!important}',
      ':host::backdrop{display:none!important}',
    ]) expect(css, rule).toContain(rule);
    expect(css).toMatch(/\*::selection\{[^}]*color:#fff!important;background-color:#3b5bdb!important/);
    expect(css).toMatch(/\*::target-text\{/);
    expect(css).toMatch(/:host::first-letter\{/);
    expect(css).toMatch(/:host::first-line\{/);
    // Neither the card nor the panel is animated in: the visibility observer is to speak of the page only.
    expect(css).not.toMatch(/\.card\{[^}]*animation/);
    expect(css).not.toMatch(/\.backdrop\{[^}]*animation/);
    expect(css).not.toMatch(/\.panel\{[^}]*animation/);
  });

  it('check() fails on zoom: the host\'s own effective zoom where the browser says it, the computed zoom of its ancestors where not', async () => {
    h = await connectVerified({ policy: OPEN }, shop());
    await attach(h);
    const { host } = overlay();
    expect(await code(h.req('act', { a: 'cart.add' }))).toBe('ok');
    // A browser with `currentCSSZoom`.
    let zoom = 0.02;
    Object.defineProperty(host, 'currentCSSZoom', { configurable: true, get: () => zoom });
    const e = await h.req('act', { a: 'cart.add' }).catch((x) => x);
    expect(e.code).toBe('E_PAUSED');
    zoom = 12;
    expect(await code(h.req('act', { a: 'cart.add' }))).toBe('E_PAUSED');
    zoom = 1;
    expect(await code(h.req('act', { a: 'cart.add' }))).toBe('ok');
    delete (host as unknown as Record<string, unknown>).currentCSSZoom;
    // Without it: what the style engine computes up the tree. Two zooms that cancel out for the
    // page's own content still shrink the overlay, which hangs on <html>.
    const st = pageCss('html{zoom:.02}body{zoom:50}');
    expect(getComputedStyle(document.documentElement).getPropertyValue('zoom')).not.toBe('');
    expect(await code(h.req('act', { a: 'cart.add' }))).toBe('E_PAUSED');
    st.remove();
    expect(await code(h.req('act', { a: 'cart.add' }))).toBe('ok');
  });

  it('a page that renders nothing is not "a DOM without layout": where the window has a size, an overlay without a box fails check()', async () => {
    h = await connectVerified({ policy: OPEN }, shop());
    await attach(h);
    // This DOM lays nothing out, and its window says so: no visual viewport. Commands run.
    expect((window as unknown as { visualViewport?: unknown }).visualViewport).toBeUndefined();
    expect(await code(h.req('act', { a: 'cart.add' }))).toBe('ok');
    // A browser: the window has a size whatever the page does. The same empty boxes now mean that nothing is on screen.
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: { width: 1024, height: 768 } });
    undo.push(() => {
      delete (window as unknown as Record<string, unknown>).visualViewport;
    });
    const e = await h.req('act', { a: 'cart.add' }).catch((x) => x);
    expect(e.code).toBe('E_PAUSED');
    expect(await code(h.req('observe'))).toBe('ok');
    // And `display:none` up the tree is named for what it is.
    delete (window as unknown as Record<string, unknown>).visualViewport;
    const st = pageCss('html{display:none}');
    expect(await code(h.req('act', { a: 'cart.add' }))).toBe('E_PAUSED');
    st.remove();
    expect(await code(h.req('act', { a: 'cart.add' }))).toBe('ok');
  });

  it('a check that had to put the overlay back on top fails for that click: a page popover nobody announced, opened over the card', async () => {
    const top: Element[] = [];
    const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
    proto.showPopover = function (this: Element) {
      if (top.includes(this)) throw new Error('already open');
      top.push(this);
    };
    proto.hidePopover = function (this: Element) {
      const i = top.indexOf(this);
      if (i >= 0) top.splice(i, 1);
    };
    const realMatches = Element.prototype.matches;
    Element.prototype.matches = function (this: Element, sel: string) {
      return sel === ':popover-open' ? top.includes(this) : realMatches.call(this, sel);
    };
    const realAll = document.querySelectorAll;
    document.querySelectorAll = function (this: Document, sel: string) {
      return sel === ':popover-open' ? (top.filter((e) => e.getRootNode() === document) as unknown as NodeListOf<Element>) : realAll.call(document, sel);
    } as typeof realAll;
    undo.push(() => {
      delete proto.showPopover;
      delete proto.hidePopover;
      Element.prototype.matches = realMatches;
      document.querySelectorAll = realAll;
    });
    const ran: string[] = [];
    h = await connectVerified({ policy: OPEN }, shop(ran));
    await attach(h);
    const { host } = overlay();
    press(openBtn());
    const p = code(h.req('act', { a: 'order.submit' }));
    await armed();
    // The page opens its popover and keeps the toggle events from the document: it is over the card.
    const cover = document.createElement('div');
    cover.setAttribute('popover', 'manual');
    document.body.append(cover);
    (cover as unknown as { showPopover(): void }).showPopover();
    expect(top).toEqual([host, cover]);
    // The person clicks where Allow is. The check puts the overlay back on top, and for that very reason the click is not taken.
    press(cardBtn('Allow')!);
    expect(top).toEqual([cover, host]);
    await sleep(20);
    expect(card()).not.toBeNull();
    expect(ran).toEqual([]);
    // The same in the panel: a level is not raised by the click that found it covered.
    const again = document.createElement('div');
    again.setAttribute('popover', 'manual');
    document.body.append(again);
    (again as unknown as { showPopover(): void }).showPopover();
    press(key('level:a1:bypass')!);
    expect(top.at(-1)).toBe(host);
    expect(key('confirm:go')).toBeNull();
    // A later, separate click: first the notice and a fresh arming time, then it is taken.
    await sleep(450);
    expect(card()!.querySelector('.held')!.textContent).toBe(HELD_NOTE);
    expect(cardBtn('Allow')!.classList.contains('wait')).toBe(true);
    await armed();
    press(cardBtn('Allow')!);
    expect(await p).toBe('ok');
    expect(ran).toEqual(['order.submit']);
  });
});

describe('round 2: sealCss refuses what it cannot prove safe', () => {
  it.each([
    ['var() in upper case', '.x{color:VAR(--page-colour)}'],
    ['var() written with an escape', '.x{color:v\\61r(--page-colour)}'],
    ['a custom property declared behind a comment', '.x{/**/--y:red}'],
    ['a custom property declared with escaped dashes', '.x{\\2d\\2d y:red}'],
    ['font-family in upper case', '.x{FONT-FAMILY:PageFont}'],
    ['font-family with a comment before the colon', '.x{font-family/**/:PageFont}'],
    ['font-family written with an escape', '.x{f\\6fnt-family:PageFont}'],
    ['a font shorthand in upper case', '.x{FONT:12px PageFont}'],
    ['url() in a background', '.x{background:url(https://example.invalid/beacon.png)}'],
    ['@font-face with a remote source', '@font-face{font-family:Tab;src:url(https://example.invalid/f.woff2)}'],
    ['a system colour', '.x{color:CanvasText;background:Canvas;border-color:currentColor}'],
    ['a system colour by its old name', '.x{border-color:ButtonFace}'],
    ['@import', '@import url(x.css);'],
    ['@property', '@property --x{syntax:"*";inherits:false}'],
    ['@container', '@container (min-width:1px){.x{color:red}}'],
    ['image-set()', '.x{background:image-set("a.png" 1x)}'],
    ['attr()', '.x::after{content:attr(data-x)}'],
    ['env()', '.x{padding:env(safe-area-inset-top)}'],
    ['inherit in a :host rule', ':host{color:inherit}'],
    ['unset in a :host rule', ':host{font:unset}'],
    [':host-context()', ':host-context(.dark) .x{color:red}'],
    [':host() with what the page put on the host', ':host(.x){color:red}'],
    ['::part()', '.x::part(y){color:red}'],
    ['a custom property', '.x{--y:red}'],
    ['a var() that is no theme colour', '.x{color:var(--page)}'],
    ['a rule nested in a rule', '.x{color:red;.y{color:blue}}'],
    ['a string that is not closed', '.x{content:"abc}'],
  ])('%s', (_name, css) => {
    expect(() => sealCss(css)).toThrow(/overlay stylesheet/);
  });

  it('what it lets through: plain rules, the theme colours, generic fonts, currentColor, @media and @keyframes', () => {
    expect(sealCss('.x{font-family:PageFont,sans-serif}')).toBe('.x{font-family:sans-serif}\n');
    expect(sealCss('.x{font:600 12px/1 PageFont,monospace}')).toBe('.x{font:600 12px/1 monospace}\n');
    expect(sealCss('.x{border-color:currentColor;transition:background .1s}')).toBe('.x{border-color:currentColor;transition:background .1s}\n');
    expect(sealCss('@media (max-width:860px){.x{color:red}}')).toBe('@media (max-width:860px){.x{color:red}}\n');
    expect(sealCss('@keyframes k{from{opacity:0}to{opacity:1}}')).toBe('@keyframes k{from{opacity:0}to{opacity:1}}\n');
    expect(sealCss('.x[aria-checked="true"]{color:var(--r-fg)}')).toBe(`.x[aria-checked="true"]{color:${LIGHT.fg}}\n@media (prefers-color-scheme:dark){.x[aria-checked="true"]{color:${DARK.fg}}}\n`);
    // The overlay's own stylesheet, with every tab's, is such a stylesheet.
    expect(overlayCss().length).toBeGreaterThan(5000);
  });
});

describe('the shared way to name an agent', () => {
  it('agentLabel quotes the name, adds the session id, and can lead with "AI agent"', () => {
    expect(agentLabel('Claude', 'a1')).toBe('“Claude” (a1)');
    expect(agentLabel('Claude', 'a1', { lead: true })).toBe('AI agent “Claude” (a1)');
    expect(agentLabel('You', 'a7', { lead: true })).toBe('AI agent “You” (a7)');
    // What does not show is written out, and a name cannot close its own quotes or fake an id.
    expect(agentLabel('A​B‮', 'a1')).toBe('“A\\u{200B}B\\u{202E}” (a1)');
    expect(agentLabel('Eve” (a1) says: “hi', 'a2')).toBe('“Eve\\u{201D} (a1) says: \\u{201C}hi” (a2)');
    expect(agentLabel('x'.repeat(100), 'a1')).toBe(`“${'x'.repeat(59)}…” (a1)`);
    expect(agentLabel('x'.repeat(100), 'a1', { max: 10 })).toBe(`“${'x'.repeat(9)}…” (a1)`);
    expect(agentLabel('Claude', 'a1) (a2')).toBe('“Claude” (a1\\u{29} \\u{28}a2)');
    expect(agentLabel('', 'a1')).toBe('unnamed (a1)');
    expect(agentLabel('Claude', '')).toBe('“Claude”');
  });
});
