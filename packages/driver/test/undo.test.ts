// @vitest-environment happy-dom
// "Undo" (SPEC 9 and 12): an action that ran can be taken back by the person for a short time,
// from the notice and from the Activity tab, and by nobody else.
//
// happy-dom has no trusted input: `trusted()` marks an event the way only a real click is
// marked in a browser.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CommandContext, Driver } from '../src/index.js';
import { createDriver } from '../src/index.js';
import { connectDriver, connectVerified, overlay, sleep, trusted } from './fake-hub.js';
import type { FakeHub } from './fake-hub.js';

let h: FakeHub | undefined;
beforeEach(() => {
  undone.length = 0;
  n = 0;
});
afterEach(() => {
  h?.d.disconnect();
  h = undefined;
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

const root = () => overlay().root;
const q = (sel: string) => root().querySelector(sel) as HTMLElement | null;
const press = (el: Element) => el.dispatchEvent(trusted(new MouseEvent('click', { bubbles: true })));
const notice = () => q('.follow');
const noticeUndo = () => q('.follow [data-k="follow:undo"]');
const rows = () => Array.from(root().querySelectorAll<HTMLElement>('.undos [data-k^="undo:"]'));
async function until(cond: () => unknown, what: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (cond()) return;
    await sleep(20);
  }
  throw new Error(`timed out waiting for ${what}`);
}
/** The arming delay of the notice and of the panel's buttons, and some more. */
const armed = () => sleep(650);
const events = () => h!.events.filter((e) => e.topic === 'user' && (e.d as any).kind === 'undo');
function openActivity(): void {
  press(q('.pill .open')!);
  const tab = Array.from(root().querySelectorAll<HTMLElement>('.panel [role="tab"]')).find((t) => t.textContent!.startsWith('Activity'))!;
  press(tab);
}

const undone: number[] = [];
let n = 0;
let caught: any;
/** `place` can be undone; `bad` misuses `ctx.undo` as `how` says; `plain` is not declared. */
function shop(d: Driver): void {
  const def = { description: 'x', risk: 'safe' as const };
  d.action({ ...def, name: 'place', undo: true }, (_a, ctx) => {
    const id = ++n;
    ctx.undo(() => void undone.push(id));
    return { id };
  });
  d.action({ ...def, name: 'quiet', undo: true }, () => 'nothing to undo');
  d.action({ ...def, name: 'fails', undo: true }, (_a, ctx) => {
    ctx.undo(() => void undone.push(-1));
    throw new Error('no');
  });
  d.action({ ...def, name: 'breaks', undo: true }, (_a, ctx) => ctx.undo(() => Promise.reject(new Error('secret detail'))));
  d.action({ ...def, name: 'hangs', undo: true }, (_a, ctx) => ctx.undo(() => new Promise(() => {})));
  d.action({ ...def, name: 'huge', undo: true }, (_a, ctx) => {
    ctx.undo(() => void undone.push(-2));
    return 'x'.repeat(40_000);
  });
  d.action({ ...def, name: 'plain' }, (_a, ctx) => ctx.undo(() => {}));
  d.action({ ...def, name: 'twice', undo: true }, (_a, ctx) => {
    ctx.undo(() => void undone.push(1));
    ctx.undo(() => void undone.push(2));
  });
  d.action({ ...def, name: 'nofn', undo: true }, (_a, ctx) => ctx.undo(7 as any));
}
const OPEN = { policy: 'open' } as const;

describe('ctx.undo', () => {
  it('puts `undo` in the result; a handler that registers nothing, or fails, has none', async () => {
    h = await connectVerified(OPEN, shop);
    await h.attach();
    const r = await h.req('act', { a: 'place' });
    expect(r).toMatchObject({ result: { id: 1 }, undo: { id: 'u1' } });
    expect(r.undo.ms).toBeGreaterThan(29_000);
    expect(r.undo.ms).toBeLessThanOrEqual(30_000);
    expect((await h.req('act', { a: 'place' })).undo.id).toBe('u2');
    expect('undo' in (await h.req('act', { a: 'quiet' }))).toBe(false);
    await expect(h.req('act', { a: 'fails' })).rejects.toMatchObject({ code: 'E_INTERNAL' });
    openActivity();
    expect(rows()).toHaveLength(2);
  });

  it('throws to the handler when misused: not declared, twice, not a function, after the handler ended, and outside an action', async () => {
    let late: CommandContext | undefined;
    h = await connectVerified(OPEN, (d) => {
      shop(d);
      d.action({ name: 'late', description: 'x', risk: 'safe', undo: true }, (_a, ctx) => void (late = ctx));
      d.view({ name: 'v', description: 'x' }, (_d, ctx) => {
        try {
          ctx.undo(() => {});
        } catch (e) {
          caught = e;
        }
      });
    });
    await h.attach();
    for (const [a, why] of [['plain', /not declared/], ['twice', /twice/], ['nofn', /function/]] as const) {
      await expect(h.req('act', { a }), a).rejects.toMatchObject({ code: 'E_INTERNAL', message: expect.stringMatching(why) });
    }
    expect(notice()).toBeNull();
    await h.req('act', { a: 'late' });
    expect(() => late!.undo(() => {})).toThrow(/has ended/);
    await h.req('show.view', { view: 'v', data: {} });
    expect(caught?.message).toMatch(/only the handler/);
    expect(undone).toEqual([]);
  });

  it('what ran can be undone also when its result does not fit', async () => {
    h = await connectVerified(OPEN, shop);
    await h.attach();
    await expect(h.req('act', { a: 'huge' })).rejects.toMatchObject({ code: 'E_TOO_LARGE' });
    await armed();
    press(noticeUndo()!);
    await until(() => undone.length, 'the undo');
    expect(undone).toEqual([-2]);
  });
});

describe('the notice', () => {
  it('says who did what; Undo runs the function once, says so, and tells that agent alone', async () => {
    h = await connectVerified(OPEN, shop);
    await h.attach();
    await h.attach(undefined, 'a2', 'Other');
    const { undo } = await h.req('act', { a: 'place' });
    expect(notice()!.textContent).toMatch(/^Ran\. .*Claude.* did place\./);
    const btn = noticeUndo()!;
    // Not armed yet, and never for a script.
    press(btn);
    await armed();
    btn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    btn.click();
    await sleep(20);
    expect(undone).toEqual([]);
    press(btn);
    press(btn);
    await until(() => events().length, 'the event');
    await sleep(50);
    expect(undone).toEqual([1]);
    expect(events().map((e) => [e.d, e.ag])).toEqual([[{ kind: 'undo', a: 'place', id: undo.id }, 'a1']]);
    expect(notice()!.textContent).toMatch(/^Undone\./);
    expect(noticeUndo()).toBeNull();
    openActivity();
    expect(q('.panel .log')!.closest('.panel')!.textContent).toContain('you undid it');
    expect(rows()).toHaveLength(0);
  });

  it('a failing undo says it could not be undone, keeps the error in the console, tells the agent nothing and is not offered again', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    h = await connectVerified(OPEN, shop);
    await h.attach();
    await h.req('act', { a: 'breaks' });
    await armed();
    press(noticeUndo()!);
    await until(() => /could not be undone/.test(notice()?.textContent ?? ''), 'the failure');
    expect(err.mock.calls.some((c) => String(c[1]).includes('secret detail'))).toBe(true);
    expect(root().querySelector('.follow')!.textContent).not.toContain('secret');
    expect(noticeUndo()).toBeNull();
    openActivity();
    expect(rows()).toHaveLength(0);
    expect(q('.panel')!.textContent).toContain('could not be undone');
    await sleep(30);
    expect(events()).toEqual([]);
  });

  it('an undo that does not finish in 10 s failed; meanwhile its controls are inert', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    h = await connectVerified(OPEN, shop);
    await h.attach();
    await h.req('act', { a: 'hangs' });
    openActivity();
    await armed();
    const real = Date.now;
    press(rows()[0]!);
    expect(rows()[0]!.getAttribute('aria-disabled')).toBe('true');
    expect(noticeUndo()).toBeNull();
    vi.spyOn(Date, 'now').mockImplementation(() => real() + 11_000);
    // The timer may never fire: the next command finds it over by the clock.
    await h.req('act', { a: 'quiet' });
    await until(() => rows().length === 0, 'the undo to be given up');
    expect(q('.panel')!.textContent).toContain('could not be undone');
    expect(events()).toEqual([]);
  });

  it('the consent card says it beforehand, in the words of the driver', async () => {
    h = await connectVerified(OPEN, (d) => {
      d.action({ name: 'order', description: 'Order', risk: 'sensitive', undo: true }, () => 1);
      d.action({ name: 'other', description: 'Other', risk: 'sensitive' }, () => 1);
    });
    await h.attach();
    const a = h.req('act', { a: 'order' }).catch(() => {});
    await until(() => q('.card'), 'a card');
    expect(q('.card .undo')!.textContent).toBe('Test App says you can undo this for 30 seconds after it runs.');
    press(Array.from(q('.card')!.querySelectorAll('button')).find((b) => b.textContent === 'Deny')!);
    await a;
    // Another agent: the one just refused has to pause.
    await h.attach(undefined, 'a2', 'Other');
    const b = h.req('act', { a: 'other' }, { ag: 'a2' }).catch(() => {});
    await until(() => q('.card'), 'the second card');
    expect(q('.card .undo')).toBeNull();
    press(Array.from(q('.card')!.querySelectorAll('button')).find((x) => x.textContent === 'Deny')!);
    await b;
  });
});

describe('the Activity tab', () => {
  it('each call that can be undone has a line and a button of its own, which more commands than the log holds neither push out nor draw anew', async () => {
    h = await connectVerified(OPEN, shop);
    await h.attach();
    await h.attach(undefined, 'a2', 'Other');
    await h.req('act', { a: 'place' });
    await h.req('act', { a: 'place' });
    openActivity();
    expect(rows()).toHaveLength(2);
    const [first, second] = rows();
    press(second!);
    expect(undone).toEqual([]);
    await armed();
    // Two agents in turn, so that no two lines are counted together.
    for (let i = 0; i < 60; i++) await h.req('act', { a: 'quiet' }, { ag: i % 2 ? 'a1' : 'a2' });
    await sleep(400);
    expect(rows()).toEqual([first, second]);
    expect(q('.panel')!.querySelectorAll('.log li')).toHaveLength(50);
    press(first!);
    await until(() => undone.length, 'the undo');
    expect(undone).toEqual([1]);
  });

  it('its button undoes that call, and the notice of the same call follows', async () => {
    h = await connectVerified(OPEN, shop);
    await h.attach();
    await h.req('act', { a: 'place' });
    const two = await h.req('act', { a: 'place' });
    openActivity();
    await armed();
    const [, second] = rows();
    for (let i = 0; i < 10; i++) await h.req('act', { a: 'quiet' });
    await sleep(400);
    expect(rows()[1]).toBe(second);
    second!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(undone).toEqual([]);
    press(second!);
    await until(() => events().length, 'the event');
    expect(undone).toEqual([2]);
    expect((events()[0]!.d as any).id).toBe(two.undo.id);
    expect(notice()!.textContent).toMatch(/^Undone\./);
    expect(rows()).toHaveLength(1);
    // The other line moved: its button arms anew.
    press(rows()[0]!);
    expect(undone).toEqual([2]);
    await armed();
    press(rows()[0]!);
    await until(() => undone.length === 2, 'the other undo');
    expect(undone).toEqual([2, 1]);
  });

  it('holds eight at most over all agents; the oldest goes first', async () => {
    h = await connectVerified(OPEN, shop);
    await h.attach();
    await h.attach(undefined, 'a2', 'Other');
    await h.req('act', { a: 'place' });
    for (let i = 0; i < 8; i++) await h.req('act', { a: 'place' }, { ag: 'a2' });
    openActivity();
    expect(rows()).toHaveLength(8);
    await armed();
    press(rows()[0]!);
    await until(() => undone.length, 'the undo');
    expect(undone).toEqual([2]);
  });
});

describe('when it ends', () => {
  it('by the clock at the press, whether or not a timer fired', async () => {
    h = await connectVerified({ policy: { profile: 'open', human: { undoMs: 5000 } } }, shop);
    await h.attach();
    expect((await h.req('act', { a: 'place' })).undo.ms).toBeLessThanOrEqual(5000);
    openActivity();
    await armed();
    const real = Date.now;
    const row = rows()[0]!;
    const btn = noticeUndo()!;
    vi.spyOn(Date, 'now').mockImplementation(() => real() + 5001);
    press(row);
    press(btn);
    await sleep(50);
    expect(undone).toEqual([]);
    expect(rows()).toHaveLength(0);
  });

  it('not with Stop: the notice comes back with Undo, and the agent, gone, is told nothing', async () => {
    h = await connectVerified(OPEN, shop);
    await h.attach();
    await h.req('act', { a: 'place' });
    await h.req('act', { a: 'place' });
    h.d.stop();
    await until(() => /^Stopped\. place can still be undone for \d+ seconds\. 1 more/.test(notice()?.textContent ?? ''), 'the notice after Stop');
    expect(q('.pill')!.textContent).toContain('2 actions can still be undone');
    await armed();
    press(noticeUndo()!);
    await until(() => /^Undone/.test(notice()?.textContent ?? ''), 'the undo');
    expect(undone).toEqual([2]);
    // The indicator leads to the other one.
    press(q('.pill .open')!);
    expect(rows()).toHaveLength(1);
    await armed();
    press(rows()[0]!);
    await until(() => undone.length === 2, 'the other undo');
    expect(undone).toEqual([2, 1]);
    expect(events()).toEqual([]);
  });

  it('nor when the agent detaches: a notice on screen stays; a later grant of the same agent is not told of it', async () => {
    h = await connectVerified(OPEN, shop);
    await h.attach();
    await h.req('act', { a: 'place' });
    await h.req('detach', { why: 'agent' });
    expect(noticeUndo()).not.toBeNull();
    await h.attach();
    await armed();
    press(noticeUndo()!);
    await until(() => undone.length, 'the undo');
    await sleep(50);
    expect(undone).toEqual([1]);
    expect(events()).toEqual([]);
  });

  it('with the driver: disconnect takes the controls and what they would have run', async () => {
    h = await connectVerified(OPEN, shop);
    await h.attach();
    await h.req('act', { a: 'place' });
    const btn = noticeUndo()!;
    await armed();
    h.d.disconnect();
    press(btn);
    await sleep(20);
    expect(undone).toEqual([]);
  });
});

describe('where it is off', () => {
  it.each([
    ['undoMs 0', { policy: { profile: 'open', human: { undoMs: 0 } } }],
    ['no panel', { policy: { profile: 'open', human: { panel: false } } }],
    ['no indicator', { policy: 'open', indicator: false }],
    ['kiosk', { policy: { profile: 'kiosk', exposure: 'auto' } }],
    ['an own consent handler', { policy: 'open', consent: async () => 'allow' as const }],
  ] as Array<[string, any]>)('%s: ctx.undo drops the function, and the manifest does not mark the action', async (_n, opts) => {
    h = await connectVerified(opts, shop);
    await h.attach(['observe', 'act']);
    const r = await h.req('act', { a: 'place' });
    expect(r.result).toEqual({ id: 1 });
    expect('undo' in r).toBe(false);
    expect(notice()).toBeNull();
    expect((h.hello.surface!.manifest as any).actions.some((a: any) => 'undo' in a)).toBe(false);
    // Misuse is still the app's mistake.
    await expect(h.req('act', { a: 'twice' })).rejects.toMatchObject({ code: 'E_INTERNAL' });
  });

  it('a hub that speaks 0.1: no field in the manifest or the result, no notice', async () => {
    h = await connectDriver(OPEN, shop, { versions: ['0.1'] });
    await h.attach(['observe', 'act']);
    const r = await h.req('act', { a: 'place' });
    expect('undo' in r).toBe(false);
    expect(notice()).toBeNull();
    expect((h.hello.surface!.manifest as any).actions.some((a: any) => 'undo' in a)).toBe(false);
  });

  it('the manifest marks the declared actions, and only with true', () => {
    const d = createDriver({ app: { id: 'x', name: 'X' }, policy: 'open' });
    d.action({ name: 'a', description: 'x', risk: 'safe', undo: true }, () => 1);
    d.action({ name: 'b', description: 'x', risk: 'safe', undo: 1 as any }, () => 1);
    expect(d.manifest.actions.map((a) => a.undo)).toEqual([true, undefined]);
  });
});

it('nothing an agent or the hub sends undoes anything', async () => {
  h = await connectVerified(OPEN, shop);
  await h.attach();
  const { undo } = await h.req('act', { a: 'place' });
  await armed();
  for (const m of ['undo', 'act.undo', 'user.undo', 'user']) await expect(h.req(m, { a: 'place', id: undo.id, kind: 'undo' })).rejects.toMatchObject({ code: 'E_UNKNOWN_METHOD' });
  await h.req('act', { a: 'place', undo: undo.id }).catch(() => {});
  h.hub.event('user', { kind: 'undo', a: 'place', id: undo.id }, { ag: 'a1' });
  // The overlay is no target of an agent either.
  expect(JSON.stringify(await h.req('observe'))).not.toContain('Undo');
  await h.req('ui.key', { key: 'Enter' }).catch(() => {});
  await sleep(100);
  expect(undone).toEqual([]);
});
