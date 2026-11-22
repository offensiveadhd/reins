// @vitest-environment happy-dom
// SPEC section 12, "No timer has to fire": every wait of the surface is a time, checked by
// the clock when something looks. Timer ids belong to the document, so anything that shares
// the document with the driver can clear its timers; nothing may get looser because of it.
//
// The global timer functions are wrapped before the driver's modules load, so that every
// timer the driver and its overlay set is known here and `killTimers()` can clear them all.
// The tests themselves wait with the real, unwrapped `setTimeout`.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Driver } from '@reins/driver';
import type { HubSide } from './lib/surface-hub.js';

const realSetTimeout = globalThis.setTimeout;
const realSetInterval = globalThis.setInterval;
const sleep = (ms: number) => new Promise<void>((r) => realSetTimeout(r, ms));
const handles = new Set<unknown>();
function killTimers(): number {
  const n = handles.size;
  for (const t of handles) {
    clearTimeout(t as never);
    clearInterval(t as never);
  }
  handles.clear();
  return n;
}

let lib: typeof import('./lib/surface-hub.js');
let shadowOf: (host: Element) => ShadowRoot | undefined;

beforeAll(async () => {
  const wrap = <F extends (...a: never[]) => unknown>(f: F): F =>
    function (this: unknown, ...args: never[]) {
      const t = f.apply(this, args);
      handles.add(t);
      return t;
    } as unknown as F;
  globalThis.setTimeout = wrap(realSetTimeout);
  globalThis.setInterval = wrap(realSetInterval);
  vi.resetModules();
  lib = await import('./lib/surface-hub.js');
  ({ shadowOf } = await import('../packages/driver/src/overlay.js'));
});
afterAll(() => {
  globalThis.setTimeout = realSetTimeout;
  globalThis.setInterval = realSetInterval;
});

let h: HubSide | undefined;
afterEach(() => {
  h?.d.disconnect();
  h = undefined;
  document.body.replaceChildren();
  handles.clear();
});

const ARM_MS = 500;
const root = (): ShadowRoot => shadowOf(Array.from(document.querySelectorAll('*')).find((e) => shadowOf(e) !== undefined)!)!;
const q = (sel: string) => root().querySelector(sel) as HTMLElement | null;
const key = (k: string) => Array.from(root().querySelectorAll<HTMLElement>('[data-k]')).find((e) => e.getAttribute('data-k') === k) ?? null;
/** A click by the person. */
function press(el: Element): void {
  const ev = new MouseEvent('click', { bubbles: true });
  Object.defineProperty(ev, 'isTrusted', { value: true });
  el.dispatchEvent(ev);
}
const card = () => q('.card');
const cardBtn = (text: string) => Array.from(card()?.querySelectorAll('button') ?? []).find((b) => b.textContent === text && !b.hidden) as HTMLElement | undefined;
function shop(ran: string[]) {
  return (d: Driver) => {
    d.action({ name: 'cart.add', description: 'Add', risk: 'safe' }, () => void ran.push('cart.add'));
    d.action({ name: 'order.submit', description: 'Order', risk: 'sensitive' }, () => void ran.push('order.submit'));
  };
}

describe('SPEC 12: no timer has to fire', () => {
  it('LV-34 with every timer of the surface cleared, a prompt past its deadline is a refusal when the person clicks it and when the next request asks, Allow and a confirm step arm by the clock and no earlier, and the cool-off still holds', async () => {
    const ran: string[] = [];
    h = await lib.connectSurface({ policy: { profile: 'open', consent: { remember: 'never', timeoutMs: 400 } } as never }, shop(ran));
    await h.ok('attach', { agent: { id: 'a1', name: 'Claude' }, scopes: ['observe', 'act'], levels: ['strict', 'ask', 'auto', 'bypass'], cred: 'c1' }, { ag: 'a1' });

    // A prompt, and then no timer left: not its timeout, not its countdown, not its arming.
    let p = h.code('act', { a: 'order.submit' });
    await sleep(40);
    expect(killTimers()).toBeGreaterThanOrEqual(3);
    // Allow is not armed yet, by the clock.
    press(cardBtn('Allow')!);
    await sleep(20);
    expect(card()).not.toBeNull();
    await sleep(700);
    // Past its deadline. The card is still on screen (that much is only left on screen); Allow approves nothing.
    expect(card()).not.toBeNull();
    press(cardBtn('Allow')!);
    expect(await p).toBe('E_CONSENT');
    expect(ran).toEqual([]);

    // The cool-off after that refusal is a time too: not over before 2 s, over after.
    killTimers();
    expect(await h.code('act', { a: 'order.submit' })).toBe('E_RATE');
    await sleep(2100);
    p = h.code('act', { a: 'order.submit' });
    await sleep(40);
    killTimers();
    await sleep(600);
    // This time nobody clicks: the next request finds the prompt past its time and ends it.
    expect(await h.code('act', { a: 'cart.add' })).toBe('E_BUSY');
    expect(await p).toBe('E_CONSENT');
    expect(await h.code('act', { a: 'cart.add' })).toBe('ok');
    expect(ran).toEqual(['cart.add']);

    // The confirm step of the panel: armed by the clock, with its timer gone.
    press(q('.pill .open')!);
    press(key('level:a1:bypass')!);
    killTimers();
    press(key('confirm:go')!);
    expect(h.d.agents()[0]!.level).toBe('ask');
    await sleep(ARM_MS + 60);
    press(key('confirm:go')!);
    expect(h.d.agents()[0]!.level).toBe('bypass');
  }, 20_000);
});
