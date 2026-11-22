// @vitest-environment happy-dom
// A timer may never fire. Timer ids belong to the document, not to a JavaScript world: in an
// app that `reins-electron` adopted, the driver runs in an isolated world, and a script of the
// page's own world can still run `clearTimeout(i)` and `clearInterval(i)` for every i and take
// the driver's timers away. Nothing may get looser because of it: every deadline is a time,
// checked by the clock whenever something looks (SPEC 12, "No timer has to fire").
//
// Here every timer the driver and its overlay set is recorded, by wrapping the global timer
// functions before the driver's modules load, and `killTimers()` clears them all, as such a
// script would. The tests wait with the real, unwrapped `setTimeout`.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Driver } from '../src/index.js';
import type { FakeHub } from './fake-hub.js';

const realSetTimeout = globalThis.setTimeout;
const realSetInterval = globalThis.setInterval;
const sleep = (ms: number) => new Promise<void>((r) => realSetTimeout(r, ms));
const handles = new Set<unknown>();
/** Clear every timer set since the modules loaded: what a script outside the driver's world can do. */
function killTimers(): number {
  const n = handles.size;
  for (const t of handles) {
    clearTimeout(t as never);
    clearInterval(t as never);
  }
  handles.clear();
  return n;
}

let hub: typeof import('./fake-hub.js');
let ALLOW_ARM_MS = 500;
let WITHDRAWN_MS = 1500;

beforeAll(async () => {
  const wrap = <F extends (...a: never[]) => unknown>(f: F): F =>
    function (this: unknown, ...args: never[]) {
      const t = f.apply(this, args);
      handles.add(t);
      return t;
    } as unknown as F;
  globalThis.setTimeout = wrap(realSetTimeout);
  globalThis.setInterval = wrap(realSetInterval);
  // The driver's modules are loaded now, so that what they keep of the timer functions is the wrapped pair.
  vi.resetModules();
  hub = await import('./fake-hub.js');
  const ov = await import('../src/overlay.js');
  ALLOW_ARM_MS = ov.ALLOW_ARM_MS;
  WITHDRAWN_MS = ov.WITHDRAWN_MS;
});
afterAll(() => {
  globalThis.setTimeout = realSetTimeout;
  globalThis.setInterval = realSetInterval;
});

let h: FakeHub | undefined;
afterEach(() => {
  h?.d.disconnect();
  h = undefined;
  document.body.replaceChildren();
  handles.clear();
});

const root = () => hub.overlay().root;
const q = (sel: string) => root().querySelector(sel) as HTMLElement | null;
const key = (k: string) => Array.from(root().querySelectorAll<HTMLElement>('[data-k]')).find((e) => e.getAttribute('data-k') === k) ?? null;
const press = (el: Element) => el.dispatchEvent(hub.trusted(new MouseEvent('click', { bubbles: true })));
const card = () => q('.card');
const cardBtn = (text: string) => Array.from(card()?.querySelectorAll('button') ?? []).find((b) => b.textContent === text && !b.hidden) as HTMLElement | undefined;
const code = (p: Promise<unknown>) => hub.code(p);
const OPEN = { profile: 'open', consent: { remember: 'never' } } as const;
function shop(ran: string[] = []) {
  return (d: Driver) => {
    d.action({ name: 'cart.add', description: 'Add', risk: 'safe' }, () => void ran.push('cart.add'));
    d.action({ name: 'order.submit', description: 'Order', risk: 'sensitive' }, () => void ran.push('order.submit'));
  };
}
const level = () => h!.d.agents()[0]!.level;

describe('no timer has to fire: with every timer cleared, nothing gets looser', () => {
  it('the wrapper sees the timers of the driver and of its overlay', async () => {
    h = await hub.connectVerified({ policy: OPEN }, shop());
    await h.attach(['observe', 'act']);
    const p = code(h.req('act', { a: 'order.submit' }));
    await sleep(30);
    // The prompt's own timeout, its countdown, its arming timer, the nav poll, the heartbeat.
    expect(killTimers()).toBeGreaterThanOrEqual(4);
    press(cardBtn('Deny')!);
    expect(await p).toBe('E_CONSENT');
  });

  it('a prompt past its deadline is a refusal: a click on Allow does not approve it', async () => {
    const ran: string[] = [];
    h = await hub.connectVerified({ policy: { profile: 'open', consent: { remember: 'never', timeoutMs: 400 } } }, shop(ran));
    await h.attach(['observe', 'act']);
    const p = code(h.req('act', { a: 'order.submit' }));
    await sleep(40);
    killTimers();
    await sleep(700);
    // Nothing fired: the card is still on screen, long past its time and armed by the clock.
    expect(card()).not.toBeNull();
    press(cardBtn('Allow')!);
    expect(await p).toBe('E_CONSENT');
    expect(card()).toBeNull();
    expect(ran).toEqual([]);
  });

  it('and it ends as soon as anything asks whether a prompt is up: the next command finds none', async () => {
    const ran: string[] = [];
    h = await hub.connectVerified({ policy: { profile: 'open', consent: { remember: 'never', timeoutMs: 400 } } }, shop(ran));
    await h.attach(['observe', 'act']);
    const p = code(h.req('act', { a: 'order.submit' }));
    await sleep(40);
    killTimers();
    await sleep(600);
    expect(card()).not.toBeNull();
    // The command that asks is itself still answered as busy; the prompt is over from then on.
    expect(await code(h.req('act', { a: 'cart.add' }))).toBe('E_BUSY');
    expect(await p).toBe('E_CONSENT');
    expect(card()).toBeNull();
    expect(await code(h.req('act', { a: 'cart.add' }))).toBe('ok');
    expect(ran).toEqual(['cart.add']);
  });

  it('an app\'s own consent handler that never answers is a refusal after the deadline too', async () => {
    const ran: string[] = [];
    h = await hub.connectVerified({ policy: { profile: 'open', consent: { remember: 'never', timeoutMs: 300 } }, consent: () => new Promise<boolean>(() => {}) }, shop(ran));
    await h.attach(['observe', 'act']);
    const p = code(h.req('act', { a: 'order.submit' }));
    await sleep(40);
    killTimers();
    await sleep(500);
    expect(await code(h.req('act', { a: 'cart.add' }))).toBe('E_BUSY');
    expect(await p).toBe('E_CONSENT');
    expect(ran).toEqual([]);
  });

  it('Allow arms by the clock, not by a callback: no earlier, and no later', async () => {
    const ran: string[] = [];
    h = await hub.connectVerified({ policy: OPEN }, shop(ran));
    await h.attach(['observe', 'act']);
    const p = code(h.req('act', { a: 'order.submit' }));
    await sleep(30);
    killTimers();
    press(cardBtn('Allow')!);
    await sleep(30);
    expect(card()).not.toBeNull();
    expect(ran).toEqual([]);
    await sleep(ALLOW_ARM_MS + 40);
    // The button still looks inactive (the timer that redraws it is gone): that is left on screen. It works.
    press(cardBtn('Allow')!);
    expect(await p).toBe('ok');
    expect(ran).toEqual(['order.submit']);
  });

  it('the confirm step of the panel and the settle delay are times too', async () => {
    h = await hub.connectVerified({ policy: OPEN }, shop());
    await h.req('attach', { agent: { id: 'a1', name: 'Claude' }, scopes: ['observe', 'act'], levels: ['strict', 'ask', 'auto', 'bypass'], cred: 'c1' });
    press(q('.pill .open')!);
    press(key('level:a1:bypass')!);
    expect(key('confirm:go')).not.toBeNull();
    killTimers();
    press(key('confirm:go')!);
    expect(level()).toBe('ask');
    await sleep(ALLOW_ARM_MS + 40);
    press(key('confirm:go')!);
    expect(level()).toBe('bypass');
    // Right after the confirm click, what came up under the pointer takes no click that loosens.
    press(key('level:a1:strict')!);
    expect(level()).toBe('strict');
    press(key('level:a1:bypass')!);
    expect(key('confirm:go')).toBeNull();
    await sleep(ALLOW_ARM_MS + 40);
    press(key('level:a1:bypass')!);
    expect(key('confirm:go')).not.toBeNull();
  });

  it('the cool-off after a refusal ends by the clock, and not before', async () => {
    h = await hub.connectVerified({ policy: OPEN }, shop());
    await h.attach(['observe', 'act']);
    const p = code(h.req('act', { a: 'order.submit' }));
    await sleep(30);
    press(cardBtn('Deny')!);
    expect(await p).toBe('E_CONSENT');
    killTimers();
    expect(await code(h.req('act', { a: 'order.submit' }))).toBe('E_RATE');
    await sleep(2100);
    const again = code(h.req('act', { a: 'order.submit' }));
    await sleep(30);
    expect(card()).not.toBeNull();
    press(cardBtn('Deny')!);
    expect(await again).toBe('E_CONSENT');
  });

  it('a "Request withdrawn" notice whose timer is gone makes way when anything asks; meanwhile nothing is approved in its place', async () => {
    const ran: string[] = [];
    h = await hub.connectVerified({ policy: OPEN }, shop(ran));
    await h.attach(['observe', 'act']);
    await h.attach(['observe', 'act'], 'a2', 'Two');
    const first = code(h.req('act', { a: 'order.submit' }, { ag: 'a2' }));
    await sleep(ALLOW_ARM_MS + 40);
    // The hub gives up on a2: its prompt is withdrawn while it shows.
    await h.req('detach', { why: 'agent' }, { ag: 'a2' });
    expect(await first).not.toBe('ok');
    expect(card()!.textContent).toContain('Request withdrawn');
    killTimers();
    // Another agent's request waits behind the notice: no card of its own, nothing to press.
    const next = code(h.req('act', { a: 'order.submit' }));
    await sleep(60);
    expect(card()!.textContent).toContain('Request withdrawn');
    expect(cardBtn('Allow')).toBeUndefined();
    await sleep(WITHDRAWN_MS + 100);
    // Something asks: the notice has had its time, and the next card comes up, armed afresh.
    expect(await code(h.req('act', { a: 'cart.add' }))).toBe('E_BUSY');
    expect(card()!.textContent).toContain('order.submit');
    press(cardBtn('Allow')!);
    await sleep(30);
    expect(ran).toEqual([]);
    await sleep(ALLOW_ARM_MS + 40);
    press(cardBtn('Allow')!);
    expect(await next).toBe('ok');
  });

  it('a toast and a highlight whose timers are gone stay on screen until something looks, and then go: that much is only left on screen', async () => {
    document.body.innerHTML = '<button data-reins-id="go">Go</button>';
    h = await hub.connectVerified({ policy: OPEN }, shop());
    await h.attach(['observe', 'act', 'show']);
    await h.req('show.toast', { text: 'one second', ms: 1000 });
    await h.req('show.highlight', { h: '#go', label: 'here', ms: 500 });
    killTimers();
    await sleep(1500);
    expect([q('.toast') !== null, q('.hl') !== null]).toEqual([true, true]);
    expect(await code(h.req('act', { a: 'cart.add' }))).toBe('ok');
    expect([q('.toast'), q('.hl')]).toEqual([null, null]);
  });

  it('a command that waits for the person to stop typing never runs when its timer is gone: it hangs, it does not go ahead', async () => {
    document.body.innerHTML = '<button data-reins-id="go">Go</button>';
    let clicks = 0;
    document.querySelector('button')!.addEventListener('click', () => clicks++);
    h = await hub.connectVerified({ policy: { profile: 'open', consent: { remember: 'never' }, human: { yieldMs: 300 } } }, shop());
    await h.attach(['observe', 'ui']);
    document.body.dispatchEvent(hub.trusted(new KeyboardEvent('keydown', { key: 'a', bubbles: true })));
    const p = code(h.req('ui.click', { h: '#go' }));
    await sleep(20);
    killTimers();
    expect(await Promise.race([p, sleep(900).then(() => 'still waiting')])).toBe('still waiting');
    expect(clicks).toBe(0);
  });
});
