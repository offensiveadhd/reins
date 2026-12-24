// The policy keys and pure rules of protocol 0.2's consent features: requests that wait,
// offers at attach, a rule for a time, and the rate cap on runs whose prompt was waived.
import { describe, expect, it } from 'vitest';
import { MAX_OFFERS, POLICY_PRESETS, ReinsError, burstStep, offeredActions, resolvePolicy } from '../src/index.js';
import type { Decision, Level, Risk } from '../src/index.js';

function code(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (e) {
    return e instanceof ReinsError ? e.code : 'not-reins';
  }
  return undefined;
}

const MIN = 60_000;

describe('policy keys: consent.waitMs, human.offer, human.allowMs, human.burst', () => {
  it('the presets: a waiting list of ten minutes and a rate cap where there is a person to ask, neither at a kiosk; nothing is offered unless the app says so', () => {
    expect(resolvePolicy('open')).toMatchObject({ consent: { waitMs: 10 * MIN }, human: { offer: [], allowMs: 15 * MIN, burst: { max: 60, perMs: 10 * MIN } } });
    expect(resolvePolicy('guarded')).toMatchObject({ consent: { waitMs: 10 * MIN }, human: { offer: [], allowMs: 15 * MIN, burst: { max: 20, perMs: 10 * MIN } } });
    expect(resolvePolicy('kiosk')).toMatchObject({ consent: { waitMs: 0 }, human: { offer: [], allowMs: 15 * MIN, burst: false } });
  });

  it('overrides are taken, copied and never shared with the preset', () => {
    const p = resolvePolicy({ consent: { waitMs: 0 }, human: { offer: ['order.submit', 'cart.add', 'order.submit'], allowMs: 0, burst: { max: 3, perMs: 1000 } } });
    expect(p.consent.waitMs).toBe(0);
    expect(p.human).toMatchObject({ offer: ['order.submit', 'cart.add'], allowMs: 0, burst: { max: 3, perMs: 1000 } });
    p.human.offer.push('x.y');
    (p.human.burst as { max: number }).max = 99;
    expect(POLICY_PRESETS.guarded.human.offer).toEqual([]);
    expect(POLICY_PRESETS.guarded.human.burst).toEqual({ max: 20, perMs: 10 * MIN });
    expect(resolvePolicy({ human: { burst: false } }).human.burst).toBe(false);
    // The other keys of the same object keep the preset's value.
    expect(resolvePolicy({ consent: { waitMs: 5 } }).consent).toEqual({ timeoutMs: 60_000, remember: 'never', waitMs: 5, untrusted: 'ask' });
  });

  it('consent.untrusted: a call with a value from content others wrote asks where there is a person to ask, and a kiosk keeps nothing', () => {
    expect((['open', 'guarded', 'kiosk'] as const).map((p) => resolvePolicy(p).consent.untrusted)).toEqual(['ask', 'ask', 'off']);
    for (const untrusted of ['ask', 'mark', 'off'] as const) expect(resolvePolicy({ profile: 'kiosk', consent: { untrusted } }).consent).toMatchObject({ untrusted, waitMs: 0 });
  });

  it('malformed values are refused, and a mistyped key never means "off"', () => {
    const cases: unknown[] = [
      { consent: { waitMs: -1 } },
      { consent: { waitMs: '10' } },
      { consent: { waitms: 0 } },
      { human: { offer: 'order.submit' } },
      { human: { offer: ['Order Submit'] } },
      { human: { offer: ['order.*'] } },
      { human: { offer: [7] } },
      { human: { offer: Array.from({ length: MAX_OFFERS + 1 }, (_, i) => `a.b${i}`) } },
      { human: { allowMs: -5 } },
      { human: { allowMs: Infinity } },
      { human: { undoMs: -1 } },
      { consent: { untrusted: 'yes' } },
      { consent: { untrusted: true } },
      { human: { undoMs: '30' } },
      { human: { undoMs: 600_001 } },
      { human: { burst: true } },
      { human: { burst: {} } },
      { human: { burst: { max: 0, perMs: 1000 } } },
      { human: { burst: { max: 1.5, perMs: 1000 } } },
      { human: { burst: { max: 3, perMs: 0 } } },
      { human: { burst: { max: 3, perMs: 1000, per: 1 } } },
      { human: { bursts: false } },
    ];
    for (const c of cases) expect(code(() => resolvePolicy(c as never)), JSON.stringify(c)).toBe('E_BAD_ARGS');
    expect(MAX_OFFERS).toBe(8);
  });
});

describe('offeredActions: what an attach prompt may offer', () => {
  const ALL: Level[] = ['strict', 'ask', 'auto', 'bypass'];
  const act = (name: string, risk: Risk, base: Decision) => ({ name, risk, base });
  const actions = [act('cart.add', 'safe', 'allow'), act('order.submit', 'sensitive', 'confirm'), act('pay.send', 'dangerous', 'confirm'), act('staff.only', 'sensitive', 'deny'), act('note.add', 'safe', 'confirm')];

  it('only an action that asks, that the app declares, and whose prompt a level on offer would waive', () => {
    const offer = ['order.submit', 'cart.add', 'staff.only', 'not.declared', 'pay.send', 'note.add'];
    // An action that runs anyway needs no rule; a denied one takes none; a dangerous one needs bypass on offer.
    expect(offeredActions({ offer, actions, offered: ALL })).toEqual(['order.submit', 'pay.send', 'note.add']);
    expect(offeredActions({ offer, actions, offered: ['strict', 'ask', 'auto'] })).toEqual(['order.submit', 'note.add']);
    expect(offeredActions({ offer, actions, offered: ['strict', 'ask'] })).toEqual([]);
    expect(offeredActions({ offer: [], actions, offered: ALL })).toEqual([]);
  });

  it('in the order the policy names them, each once, at most MAX_OFFERS', () => {
    expect(offeredActions({ offer: ['note.add', 'order.submit', 'note.add'], actions, offered: ALL })).toEqual(['note.add', 'order.submit']);
    const many = Array.from({ length: 12 }, (_, i) => act(`a.b${i}`, 'safe', 'confirm'));
    expect(offeredActions({ offer: many.map((a) => a.name), actions: many, offered: ALL })).toHaveLength(MAX_OFFERS);
  });

  it('what the person tightened before wins: nothing under a kept Strict, and no action that keeps their rule', () => {
    const offer = ['order.submit', 'note.add'];
    expect(offeredActions({ offer, actions, offered: ALL, kept: { level: 'strict' } })).toEqual([]);
    expect(offeredActions({ offer, actions, offered: ALL, kept: { rules: new Map([['order.submit', 'deny']]) } })).toEqual(['note.add']);
    expect(offeredActions({ offer, actions, offered: ALL, kept: { rules: new Map([['note.add', 'confirm']]) } })).toEqual(['order.submit']);
    expect(offeredActions({ offer, actions, offered: ALL, kept: {} })).toEqual(offer);
  });

  it('anything malformed offers nothing', () => {
    expect(offeredActions(undefined as never)).toEqual([]);
    expect(offeredActions({ offer: 'order.submit', actions, offered: ALL } as never)).toEqual([]);
    expect(offeredActions({ offer: ['order.submit'], actions: null, offered: ALL } as never)).toEqual([]);
    expect(offeredActions({ offer: ['order.submit'], actions, offered: null } as never)).toEqual([]);
    expect(offeredActions({ offer: [null, 'order.submit'], actions: [act('order.submit', 'weird' as Risk, 'confirm')], offered: ['strict', 'ask', 'auto'] } as never)).toEqual([]);
    expect(offeredActions({ offer: ['order.submit'], actions: [act('order.submit', 'safe', 'maybe' as Decision)], offered: ALL })).toEqual([]);
  });
});

describe('burstStep: the rate cap on runs whose prompt was waived', () => {
  const cap = { max: 3, perMs: 1000 };

  it('at most max runs within perMs go unasked; the next one asks, and says how many there were', () => {
    let runs: number[] = [];
    for (const t of [0, 100, 200]) {
      const r = burstStep(runs, t, cap);
      expect(r.ask).toBe(false);
      runs = r.runs;
    }
    expect(runs).toEqual([0, 100, 200]);
    expect(burstStep(runs, 300, cap)).toEqual({ ask: true, n: 3, runs: [0, 100, 200] });
    // Asking counts nothing: the same call asks again until the window has moved on.
    expect(burstStep(runs, 999, cap).ask).toBe(true);
    // A run leaves the window perMs after it happened.
    expect(burstStep(runs, 1000, cap)).toEqual({ ask: false, n: 3, runs: [100, 200, 1000] });
    expect(burstStep(runs, 5000, cap)).toEqual({ ask: false, n: 1, runs: [5000] });
  });

  it('after an approval the count starts again from nothing', () => {
    expect(burstStep([], 300, cap)).toEqual({ ask: false, n: 1, runs: [300] });
  });

  it('without a cap, or with a malformed one, nothing is counted and nothing asks', () => {
    expect(burstStep([0, 1, 2, 3, 4], 5, false)).toEqual({ ask: false, n: 0, runs: [] });
    expect(burstStep([0, 1, 2], 3, { max: 0, perMs: 1000 })).toEqual({ ask: false, n: 0, runs: [] });
    expect(burstStep([0, 1, 2], 3, { max: 3, perMs: 0 })).toEqual({ ask: false, n: 0, runs: [] });
    expect(burstStep([0, 1, 2], NaN, cap)).toEqual({ ask: false, n: 0, runs: [] });
    expect(burstStep(null as never, 3, cap)).toEqual({ ask: false, n: 1, runs: [3] });
  });

  it('a clock that was set back does not empty the window', () => {
    // The runs lie in the future of `now`: they still count.
    expect(burstStep([5000, 5100, 5200], 10, cap).ask).toBe(true);
    expect(burstStep(['x' as never, 0, 1], 2, cap)).toEqual({ ask: false, n: 3, runs: [0, 1, 2] });
  });
});
