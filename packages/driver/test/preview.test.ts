// @vitest-environment happy-dom
// "What the app says it will do" (SPEC 9 `act.preview`, SPEC 12): the preview on the consent
// card, for an agent that asks first, and the approval that holds only for what was shown.
//
// happy-dom has no trusted input: `trusted()` marks an event the way only a real click is
// marked in a browser.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ReinsError } from '@reins/core';
import type { Preview } from '@reins/core';
import { createDriver } from '../src/index.js';
import type { ActionExtras, ConsentRequest, Driver } from '../src/index.js';
import { previewLines } from '../src/overlay.js';
import { code, connectDriver, connectVerified, overlay, sleep, trusted } from './fake-hub.js';
import type { FakeHub } from './fake-hub.js';

let h: FakeHub | undefined;
afterEach(() => {
  h?.d.disconnect();
  h = undefined;
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

const root = () => overlay().root;
const q = (sel: string) => root().querySelector(sel) as HTMLElement | null;
const keyed = (re: RegExp) => Array.from(root().querySelectorAll<HTMLElement>('[data-k]')).find((e) => re.test(e.getAttribute('data-k') ?? ''));
const press = (el: Element) => el.dispatchEvent(trusted(new MouseEvent('click', { bubbles: true })));
const card = () => q('.card');
const button = (text: string) => Array.from(card()?.querySelectorAll('button') ?? []).find((b) => b.textContent === text && !b.hidden);
const shownLines = () => Array.from(card()!.querySelectorAll('.preview p')).map((p) => p.textContent);
/** Wait until `cond` holds (a loaded machine takes a while), at most 8 s. */
async function until(cond: () => unknown, what: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (cond()) return;
    await sleep(20);
  }
  throw new Error(`timed out waiting for ${what}`);
}
const up = () => until(card, 'a card');
/** Press a button that approves, once it has armed. */
async function approve(text = 'Allow'): Promise<void> {
  await until(() => button(text) && !button(text)!.classList.contains('wait'), `${text} to arm`);
  press(button(text)!);
}
const outcome = (p: Promise<unknown>): Promise<{ code: string; msg?: string; data?: any }> =>
  p.then(
    () => ({ code: 'ok' }),
    (e: ReinsError) => ({ code: e.code, msg: e.message, data: e.data }),
  );

const params = { type: 'object' as const, properties: { n: { type: 'integer' as const } } };
const ran: unknown[] = [];
let price = 10;
const quote = ({ n = 1 }: { n?: number }): Preview => ({ summary: `Buys ${n}`, changes: [{ label: 'Total', from: '0', to: String(price * n) }] });
/** One sensitive action, `buy`, with the preview `fn`. */
const shop =
  (fn: NonNullable<ActionExtras['preview']> = quote, extras: Omit<ActionExtras, 'preview'> = {}) =>
  (d: Driver): void => {
    ran.length = 0;
    price = 10;
    d.action({ name: 'buy', description: 'Buy it', risk: 'sensitive', params }, (a) => void ran.push(a), { preview: fn, ...extras });
    d.action({ name: 'look', description: 'Look', risk: 'safe' }, () => void ran.push('look'));
  };
const OPEN = { profile: 'open', consent: { remember: 'never' } } as const;
const SESSION = { profile: 'open', consent: { remember: 'session' } } as const;
/** Attach as a 0.2 hub does, so that "Later", the levels and "Always allow" are on offer. */
const attach = (ag = 'a1') =>
  h!.req('attach', { agent: { id: ag, name: 'Claude' }, scopes: ['observe', 'act', 'chat'], levels: ['strict', 'ask', 'auto', 'bypass'], decisions: { buy: 'allow', look: 'allow' }, cred: `cred-${ag}`, v: '0.2' }, { ag });

describe('declaring a preview', () => {
  const make = () => createDriver({ app: { id: 'x', name: 'X' }, policy: 'open' });
  const def = { name: 'buy', description: 'Buy it', risk: 'sensitive' as const };

  it('marks the action in the manifest, unless the preview is for the person alone', () => {
    const d = make();
    d.action(def, () => 1, { preview: quote });
    d.action({ ...def, name: 'own' }, () => 1, { preview: quote, previewFor: 'person' });
    d.action({ ...def, name: 'own2', preview: true }, () => 1, { preview: quote, previewFor: 'person' });
    d.action({ ...def, name: 'none' }, () => 1);
    expect(d.manifest.actions.map((a) => [a.name, 'preview' in a, a.preview])).toEqual([
      ['buy', true, true],
      ['own', false, undefined],
      ['own2', false, undefined],
      ['none', false, undefined],
    ]);
  });

  it('refuses a definition that promises a preview nobody gave, and extras that are none', () => {
    const d = make();
    expect(() => d.action({ ...def, preview: true }, () => 1)).toThrow(/no preview function/);
    expect(() => d.action(def, () => 1, { preview: 'text' as any })).toThrow(/must be a function/);
    expect(() => d.action(def, () => 1, { preview: quote, previewFor: 'all' as any })).toThrow(/agent or person/);
    expect(d.manifest.actions).toEqual([]);
  });
});

describe('the preview on the card', () => {
  it('stands below the arguments, inside the part that has to be scrolled through, under a line that says whose word it is', async () => {
    h = await connectVerified({ policy: OPEN }, shop());
    await attach();
    const p = code(h.req('act', { a: 'buy', args: { n: 3 } }));
    await up();
    expect(shownLines()).toEqual(['What Test App says this will do', 'Buys 3', 'Total: 0 → 30']);
    const box = card()!.querySelector('.body .preview')!;
    expect(card()!.querySelector('.body pre')!.compareDocumentPosition(box) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    press(button('Deny')!);
    expect(await p).toBe('E_CONSENT');
    expect(ran).toEqual([]);
  });

  it('writes each text on one line and escapes what does not show as itself', () => {
    expect(
      previewLines({
        summary: ' two\nlines\u0007 ',
        changes: [{ label: 'Name', from: 'a\u202eb', to: '' }, { label: 'Seat', to: '<b>12A</b>' }, { label: 'Hold', from: 'yes' }, { label: 'Log out' }],
      }),
    ).toEqual(['two lines', 'Name: a\\u{202E}b → (empty)', 'Seat: <b>12A</b>', 'Hold: yes → (nothing)', 'Log out']);
  });

  it('a preview that fails refuses the request before the person is asked: its own ReinsError passes, anything else is E_INTERNAL', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    let fn: () => any = () => {
      throw new ReinsError('E_BAD_ARGS', 'no such flight');
    };
    h = await connectVerified({ policy: OPEN }, shop(() => fn()));
    await attach();
    expect(await outcome(h.req('act', { a: 'buy' }))).toMatchObject({ code: 'E_BAD_ARGS', msg: 'no such flight' });
    expect(log).not.toHaveBeenCalled();
    const bad: Array<() => any> = [
      () => {
        throw new Error('secret path');
      },
      () => undefined,
      () => ({}),
      () => ({ changes: [] }),
      () => ({ summary: 'x'.repeat(201) }),
      () => ({ changes: Array.from({ length: 9 }, () => ({ label: 'x' })) }),
      () => ({ changes: [{ label: 'x'.repeat(61) }] }),
      () => ({ changes: [{ label: 'x', to: 'x'.repeat(121) }] }),
      () => ({ changes: [{ label: 'x', to: 5 }] }),
      () => ({ changes: [{ label: 'x', form: 'a misspelt from', to: 'b' }] }),
    ];
    for (const [i, f] of bad.entries()) {
      fn = f;
      const r = await outcome(h.req('act', { a: 'buy' }));
      expect(r.code, String(i)).toBe('E_INTERNAL');
      expect(r.msg).not.toContain('secret');
    }
    expect(log).toHaveBeenCalledTimes(bad.length);
    expect(card()).toBeNull();
    expect(ran).toEqual([]);
    // It counted as no refusal: the next request asks at once.
    fn = () => ({ summary: 'fine' });
    const p = code(h.req('act', { a: 'buy' }));
    await up();
    press(button('Deny')!);
    expect(await p).toBe('E_CONSENT');
  });

  it('the app\'s own consent handler gets the preview, and its yes is held to it as well', async () => {
    const seen: ConsentRequest[] = [];
    h = await connectVerified(
      {
        policy: OPEN,
        consent: async (r) => {
          seen.push(r);
          if (r.kind === 'action' && (r.args as { n: number }).n === 2) price = 99;
          return true;
        },
      },
      shop(),
    );
    await attach();
    expect(await code(h.req('act', { a: 'buy', args: { n: 1 } }))).toBe('ok');
    expect(seen.at(-1)!.preview).toEqual({ summary: 'Buys 1', changes: [{ label: 'Total', from: '0', to: '10' }] });
    expect(await code(h.req('act', { a: 'buy', args: { n: 2 } }))).toBe('E_BUSY');
    expect(ran).toEqual([{ n: 1 }]);
  });

  it('what the preview function does to its arguments does not reach the card or the handler', async () => {
    h = await connectVerified(
      { policy: OPEN },
      shop((a: any) => {
        a.n = 1000;
        return { summary: 'x' };
      }),
    );
    await attach();
    const p = code(h.req('act', { a: 'buy', args: { n: 1 } }));
    await up();
    expect(card()!.querySelector('pre')!.textContent).toContain('"n": 1');
    expect(card()!.textContent).not.toContain('1000');
    await approve();
    expect(await p).toBe('ok');
    expect(ran).toEqual([{ n: 1 }]);
  });

  it('a preview function that never answers is given up after 10 s, and holds up nothing after it', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    h = await connectVerified({ policy: OPEN }, shop(() => new Promise(() => {})));
    await attach();
    const p = code(h.req('act.preview', { a: 'buy' }));
    const next = code(h.req('act', { a: 'look' }));
    expect(await p).toBe('E_INTERNAL');
    expect(await next).toBe('ok');
    expect(log).toHaveBeenCalledTimes(1);
  }, 20_000);

  it('an agent in its cool-off does not put the app to work', async () => {
    const fn = vi.fn(quote);
    h = await connectVerified({ policy: OPEN }, shop(fn));
    await attach();
    const p = code(h.req('act', { a: 'buy' }));
    await up();
    press(button('Deny')!);
    expect(await p).toBe('E_CONSENT');
    fn.mockClear();
    expect(await code(h.req('act', { a: 'buy' }))).toBe('E_RATE');
    expect(fn).not.toHaveBeenCalled();
  });
});

describe('held to the preview', () => {
  it('unchanged, the approved call runs, and only then is the approval remembered', async () => {
    const fn = vi.fn(quote);
    h = await connectVerified({ policy: SESSION }, shop(fn));
    await attach();
    const p = code(h.req('act', { a: 'buy', args: { n: 2 } }));
    await up();
    await approve();
    expect(await p).toBe('ok');
    expect(ran).toEqual([{ n: 2 }]);
    expect(fn).toHaveBeenCalledTimes(2);
    // Remembered: it runs without asking, and is held to no preview.
    expect(await code(h.req('act', { a: 'buy', args: { n: 3 } }))).toBe('ok');
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('changed, it is E_BUSY: the handler does not run, nothing is remembered, and it is no refusal', async () => {
    h = await connectVerified({ policy: SESSION }, shop());
    await attach();
    const p = outcome(h.req('act', { a: 'buy' }));
    await up();
    price = 11;
    await approve();
    expect(await p).toMatchObject({ code: 'E_BUSY', msg: 'what this action would do changed while the person decided; send it again' });
    expect(ran).toEqual([]);
    // Sent again at once: no cool-off, and the card shows what it would do now.
    const again = code(h.req('act', { a: 'buy' }));
    await up();
    expect(shownLines()).toContain('Total: 0 → 11');
    await approve();
    expect(await again).toBe('ok');
    expect(ran).toHaveLength(1);
  }, 15_000);

  it('"Always allow" given with an approval that did not hold sets no rule; with one that held it does', async () => {
    h = await connectVerified({ policy: OPEN }, shop());
    await attach();
    const always = async (): Promise<void> => {
      await approve('Always allow');
      // The second step says what the rule means, and its button has to arm again.
      await until(() => keyed(/^dur:grant$/), 'the second step');
      await approve('Always allow');
    };
    const p = code(h.req('act', { a: 'buy' }));
    await up();
    price = 12;
    await always();
    expect(await p).toBe('E_BUSY');
    expect(h.d.agents()[0]!.rules).toEqual({});
    const again = code(h.req('act', { a: 'buy' }));
    await up();
    await always();
    expect(await again).toBe('ok');
    expect(h.d.agents()[0]!.rules).toEqual({ buy: 'allow' });
    expect(ran).toHaveLength(1);
  }, 15_000);

  it('a Pause pressed while the app is asked the second time holds', async () => {
    let calls = 0;
    h = await connectVerified(
      { policy: OPEN },
      shop(async () => {
        if (++calls === 2) h!.d.pause();
        return { summary: 'same' };
      }),
    );
    await attach();
    const p = code(h.req('act', { a: 'buy' }));
    await up();
    await approve();
    expect(await p).toBe('E_PAUSED');
    expect(ran).toEqual([]);
  });
});

describe('a request that waits', () => {
  const later = async (args: object): Promise<string> => {
    const p = outcome(h!.req('act', { a: 'buy', args }));
    await up();
    press(button('Later')!);
    const r = await p;
    expect(r.code).toBe('E_WAITING');
    return r.data.tk;
  };
  const review = (): void => {
    if (q('.panel')!.hidden) press(q('.pill .open')!);
    press(keyed(/^wait:\d+:review$/)!);
  };

  it('Review shows what the action would do now, and the approval holds for that', async () => {
    h = await connectVerified({ policy: OPEN }, shop());
    await attach();
    const tk = await later({ n: 1 });
    price = 20;
    review();
    await up();
    expect(shownLines()).toContain('Total: 0 → 20');
    await approve();
    await until(() => h!.events.some((e) => (e.d as { kind?: string }).kind === 'answer'), 'the answer');
    expect(await code(h.req('act', { a: 'buy', args: { n: 1 }, tk }))).toBe('ok');
    expect(ran).toEqual([{ n: 1 }]);
  }, 15_000);

  it('a difference after the approval uses the ticket up and runs nothing', async () => {
    h = await connectVerified({ policy: OPEN }, shop());
    await attach();
    const tk = await later({ n: 1 });
    review();
    await up();
    await approve();
    await until(() => h!.events.some((e) => (e.d as { kind?: string }).kind === 'answer'), 'the answer');
    price = 21;
    expect(await code(h.req('act', { a: 'buy', args: { n: 1 }, tk }))).toBe('E_BUSY');
    expect(ran).toEqual([]);
    const p = code(h.req('act', { a: 'buy', args: { n: 1 }, tk }));
    await up();
    press(button('Deny')!);
    expect(await p).toBe('E_CONSENT');
  }, 15_000);

  it('when the app cannot say it on Review, no card opens and the request stays in the list', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    let broken = false;
    h = await connectVerified(
      { policy: OPEN },
      shop(() => {
        if (broken) throw new Error('down');
        return { summary: 'x' };
      }),
    );
    await attach();
    await later({ n: 1 });
    broken = true;
    review();
    await until(() => q('.follow')?.textContent?.includes('could not say'), 'the notice');
    expect(card()).toBeNull();
    broken = false;
    review();
    await up();
    expect(shownLines()).toContain('x');
  });
});

describe('act.preview', () => {
  it('answers the preview, runs nothing, asks nobody, and leaves the next act to ask', async () => {
    h = await connectVerified({ policy: SESSION }, shop());
    await attach();
    const r = await h.req('act.preview', { a: 'buy', args: { n: 2 } });
    expect(r).toEqual({ preview: { summary: 'Buys 2', changes: [{ label: 'Total', from: '0', to: '20' }] }, rev: expect.any(Number) });
    expect([ran, card()]).toEqual([[], null]);
    const p = code(h.req('act', { a: 'buy', args: { n: 2 } }));
    await up();
    // The page is held while the person decides, for this method as for `act`.
    expect(await code(h.req('act.preview', { a: 'buy' }))).toBe('E_BUSY');
    press(button('Deny')!);
    expect(await p).toBe('E_CONSENT');
    // The cool-off is for prompts, and this shows none.
    expect(await code(h.req('act.preview', { a: 'buy' }))).toBe('ok');
  });

  it('refuses what act refuses without asking', async () => {
    h = await connectVerified({ policy: { ...OPEN, actions: { shut: 'deny' } } }, (d) => {
      shop()(d);
      d.action({ name: 'shut', description: 'Shut', risk: 'safe' }, () => void ran.push('shut'), { preview: quote });
    });
    await attach();
    expect(await outcome(h.req('act.preview', { a: 'look' }))).toMatchObject({ code: 'E_BAD_ARGS', msg: 'this action has no preview' });
    expect(await code(h.req('act.preview', { a: 'nope' }))).toBe('E_BAD_ARGS');
    expect(await code(h.req('act.preview', { a: 'buy', args: { n: 'x' } }))).toBe('E_BAD_ARGS');
    expect(await code(h.req('act.preview', { a: 'shut' }))).toBe('E_DENIED');
    press(q('.pill .open')!);
    press(keyed(/^rule:a1:buy:deny$/)!);
    expect(await code(h.req('act.preview', { a: 'buy' }))).toBe('E_CONSENT');
    expect([ran, card()]).toEqual([[], null]);
  });

  it('previewFor "person" keeps it from agents and still puts it on the card', async () => {
    h = await connectVerified({ policy: OPEN }, shop(quote, { previewFor: 'person' }));
    expect(JSON.stringify(h.hello.surface!.manifest)).not.toContain('preview');
    await attach();
    expect(await outcome(h.req('act.preview', { a: 'buy' }))).toMatchObject({ code: 'E_BAD_ARGS', msg: 'this action has no preview' });
    const p = code(h.req('act', { a: 'buy' }));
    await up();
    expect(shownLines()).toContain('Total: 0 → 10');
    press(button('Deny')!);
    expect(await p).toBe('E_CONSENT');
  });

  it('with a hub on 0.1 neither the field nor the method exists', async () => {
    h = await connectDriver({ policy: OPEN }, shop(), { versions: ['0.1'] });
    expect(JSON.stringify(h.hello.surface!.manifest)).not.toContain('preview');
    await h.attach(['observe', 'act']);
    expect(await code(h.req('act.preview', { a: 'buy' }))).toBe('E_UNKNOWN_METHOD');
    const p = code(h.req('act', { a: 'buy' }));
    await until(() => card()?.querySelector('.preview'), 'the preview on the card');
    press(button('Deny')!);
    expect(await p).toBe('E_CONSENT');
  }, 15_000);
});
