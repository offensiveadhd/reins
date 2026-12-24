// @vitest-environment happy-dom
// SPEC sections 9 and 12 in protocol 0.2: "Undo". The reference driver in happy-dom, driven
// by a hub played with hand-built frames. The person is played as in waiting-surface.test.ts:
// through `shadowOf`, with events marked trusted.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Driver } from '@reins/driver';
import { shadowOf } from '../packages/driver/src/overlay.js';
import { connectSurface } from './lib/surface-hub.js';
import type { HubSide } from './lib/surface-hub.js';

let h: HubSide | undefined;
let ran = 0;
let undone = 0;
afterEach(() => {
  h?.d.disconnect();
  h = undefined;
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const root = (): ShadowRoot => shadowOf(Array.from(document.querySelectorAll('*')).find((e) => shadowOf(e) !== undefined)!)!;
const notice = () => root().querySelector('.follow') as HTMLElement | null;
const undo = () => Array.from(notice()?.querySelectorAll('button') ?? []).find((b) => b.textContent === 'Undo');
function press(el: Element): void {
  const ev = new MouseEvent('click', { bubbles: true });
  Object.defineProperty(ev, 'isTrusted', { value: true });
  el.dispatchEvent(ev);
}
/** The control takes a press once it has armed. */
const armed = () => sleep(650);
/** Wait until the notice says `re`, at most 5 s. */
async function says(re: RegExp): Promise<void> {
  for (let i = 0; i < 250 && !re.test(notice()?.textContent ?? ''); i++) await sleep(20);
  expect(notice()?.textContent).toMatch(re);
}
const events = () => h!.frames.filter((f) => f.t === 'evt' && f.topic === 'user' && f.d?.kind === 'undo');

function desk(d: Driver): void {
  ran = undone = 0;
  d.action({ name: 'seat.book', description: 'Book', risk: 'safe', undo: true }, (_a, ctx) => {
    ran++;
    ctx.undo(() => void undone++);
  });
  d.action({ name: 'seat.stuck', description: 'Book for good', risk: 'safe', undo: true }, (_a, ctx) => {
    ctx.undo(() => {
      throw new Error('internal detail');
    });
  });
}
const POLICY = { profile: 'open', human: { undoMs: 20_000 } } as const;

describe('SPEC 12: undo', () => {
  it('UN-1 only the press of the person runs the undo function: no request, event or script does', async () => {
    h = await connectSurface({ policy: POLICY }, desk);
    await h.attach();
    const r = await h.ok('act', { a: 'seat.book' });
    expect(r.undo.id).toMatch(/^[A-Za-z0-9_-]{1,32}$/);
    expect(r.undo.ms).toBeGreaterThan(0);
    expect(r.undo.ms).toBeLessThanOrEqual(20_000);
    await armed();
    for (const m of ['undo', 'act.undo', 'user']) expect(await h.code(m, { a: 'seat.book', id: r.undo.id }, { ag: 'a1' })).toBe('E_UNKNOWN_METHOD');
    for (const ag of ['a1', undefined]) h.link.send(JSON.stringify({ t: 'evt', topic: 'user', d: { kind: 'undo', a: 'seat.book', id: r.undo.id }, ...(ag && { ag }) }));
    undo()!.click();
    undo()!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await sleep(50);
    expect([ran, undone]).toEqual([1, 0]);
    press(undo()!);
    await says(/^Undone/);
    expect(undone).toBe(1);
  });

  it('UN-2 the surface reports an undo that succeeded to the agent of the call, and one that failed to nobody', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    h = await connectSurface({ policy: POLICY }, desk);
    await h.attach();
    await h.attach(['act'], 'a2');
    await h.ok('act', { a: 'seat.stuck' });
    await armed();
    press(undo()!);
    await says(/could not be undone/);
    expect(undo()).toBeUndefined();
    const r = await h.ok('act', { a: 'seat.book' });
    await armed();
    expect(events()).toEqual([]);
    press(undo()!);
    press(undo() ?? notice()!);
    await says(/^Undone/);
    await sleep(50);
    expect(undone).toBe(1);
    expect(events().map((f) => [f.d, f.ag])).toEqual([[{ kind: 'undo', a: 'seat.book', id: r.undo.id }, 'a1']]);
  });

  it('UN-3 the time to undo ends by the clock, and not with Stop', async () => {
    h = await connectSurface({ policy: POLICY }, desk);
    await h.attach();
    await h.ok('act', { a: 'seat.book' });
    await armed();
    const real = Date.now;
    const b = undo()!;
    const late = vi.spyOn(Date, 'now').mockImplementation(() => real() + 20_001);
    press(b);
    await sleep(50);
    expect([ran, undone]).toEqual([1, 0]);
    late.mockRestore();
    await h.ok('act', { a: 'seat.book' });
    h.d.stop();
    await says(/^Stopped\. seat\.book can still be undone/);
    await armed();
    press(undo()!);
    await says(/^Undone/);
    expect([ran, undone]).toEqual([2, 1]);
    // The grant of the call is over: there is nobody to tell.
    expect(events()).toEqual([]);
  });
});

describe('SPEC 16: undo on a surface with a 0.1 link', () => {
  it('UN-5 a surface on a 0.1 link leaves the undo field out of its manifest and its results, and offers no undo', async () => {
    h = await connectSurface({ policy: POLICY }, desk, ['0.1']);
    expect(h.hello.surface.manifest.actions.some((a: object) => 'undo' in a)).toBe(false);
    await h.attach();
    const r = await h.ok('act', { a: 'seat.book' });
    expect('undo' in r).toBe(false);
    expect(notice()).toBeNull();
    h.d.disconnect();
    h = await connectSurface({ policy: POLICY }, desk);
    expect(h.hello.surface.manifest.actions.every((a: { undo?: boolean }) => a.undo === true)).toBe(true);
  });
});
