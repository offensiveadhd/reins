// @vitest-environment happy-dom
// SPEC sections 7 and 15: actions that come and go, at the surface. The reference driver in
// happy-dom, driven by a hub played with hand-built frames. The person is played as in
// levels-surface.test.ts: through `shadowOf`, with events marked trusted.
import { afterEach, describe, expect, it } from 'vitest';
import type { Driver } from '@reins/driver';
import { shadowOf } from '../packages/driver/src/overlay.js';
import { connectSurface } from './lib/surface-hub.js';
import type { HubSide } from './lib/surface-hub.js';

let h: HubSide | undefined;
const ran: string[] = [];
afterEach(() => {
  h?.d.disconnect();
  h = undefined;
  ran.length = 0;
  document.body.replaceChildren();
});

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function until(cond: () => unknown, what: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (cond()) return;
    await sleep(10);
  }
  throw new Error(`timed out waiting for ${what}`);
}
const root = (): ShadowRoot => shadowOf(Array.from(document.querySelectorAll('*')).find((e) => shadowOf(e) !== undefined)!)!;
const key = (k: string) => Array.from(root().querySelectorAll<HTMLElement>('[data-k]')).find((e) => e.getAttribute('data-k') === k);
function press(el: Element): void {
  const ev = new MouseEvent('click', { bubbles: true });
  Object.defineProperty(ev, 'isTrusted', { value: true });
  el.dispatchEvent(ev);
}

const CAPS = ['manifest.update'];
const def = (name: string) => ({ name, description: name, risk: 'safe' as const });
const add = (d: Driver, name: string) => void d.action(def(name), () => void ran.push(name));
const updates = () => h!.frames.filter((f) => f.t === 'req' && f.m === 'manifest.update');
/** Take the `n`th update, once it came, as a hub does that allows everything. */
async function take(n: number): Promise<any> {
  await until(() => updates().length >= n, `update ${n}`);
  const f = updates()[n - 1];
  const names = (f.p.add ?? []).map((x: { name: string }) => [x.name, 'allow']);
  h!.link.send(JSON.stringify({ t: 'res', re: f.id, ok: true, r: { digest: 'x', decisions: { a1: Object.fromEntries(names) } } }));
  await sleep(20);
  return f.p;
}

describe('SPEC 7: actions that come and go, at the surface', () => {
  it('MAN-7 a rule the person set is on the session before a returned action can run, and goes out with the update', async () => {
    h = await connectSurface({ policy: 'open' }, (d) => add(d, 'x'), undefined, CAPS);
    await h.attach();
    press(root().querySelector('.pill .open')!);
    press(key('rule:a1:x:deny')!);
    h.d.removeAction('x');
    expect(await take(1)).toEqual({ remove: ['x'] });
    add(h.d, 'x');
    await until(() => updates().length === 2, 'the second update');
    expect(updates()[1].p).toEqual({ add: [def('x')], rules: { a1: { x: 'deny' } } });
    expect(h.d.agents()[0]!.rules).toEqual({ x: 'deny' });
    // A call that comes before the answer of the hub, and one after it.
    const early = h.code('act', { a: 'x' });
    await take(2);
    expect([await early, await h.code('act', { a: 'x' })]).toEqual(['E_CONSENT', 'E_CONSENT']);
    expect(ran).toEqual([]);
  });

  it('MAN-8 a request that is queued or waits for its prompt never runs once its action was removed, also when the action is back', async () => {
    let go: (() => void) | undefined;
    h = await connectSurface(
      { policy: { profile: 'open', actions: { asks: 'confirm' } } },
      (d) => {
        d.action(def('slow'), () => new Promise<void>((r) => (go = r)));
        add(d, 'x');
        add(d, 'asks');
      },
      undefined,
      CAPS,
    );
    await h.attach();
    const prompted = h.code('act', { a: 'asks' });
    await until(() => root().querySelector('.card'), 'the prompt');
    h.d.removeAction('asks');
    add(h.d, 'asks');
    expect(await prompted).toBe('E_NO_TARGET');
    const slow = h.code('act', { a: 'slow' });
    await until(() => go, 'the slow action');
    const queued = h.code('act', { a: 'x' });
    await sleep(20);
    h.d.removeAction('x');
    add(h.d, 'x');
    go!();
    expect([await slow, await queued]).toEqual(['ok', 'E_NO_TARGET']);
    expect(ran).toEqual([]);
  });

  it('MAN-11 against a hub that does not list manifest.update a late action and a removal throw, and nothing is sent', async () => {
    h = await connectSurface({ policy: 'open' }, (d) => add(d, 'x'));
    await h.attach();
    expect(() => add(h!.d, 'late.one')).toThrow();
    expect(() => h!.d.removeAction('x')).toThrow();
    await sleep(30);
    expect(updates()).toEqual([]);
    expect(await h.code('act', { a: 'x' })).toBe('ok');
  });
});
