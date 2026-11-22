// @vitest-environment happy-dom
// The permissions panel: levels, per-action rules, scope switches and the activity list
// (SPEC 12, "Levels and rules" and "The panel"; rule 15 of section 14).
//
// happy-dom has no trusted input: `trusted()` marks an event the way only a real click or key
// press is marked in a browser. Everything a page script or an agent could do is tried
// with unmarked events.
//
// The tests from "review:" on are the regression tests for the adversarial review of this
// feature: each asserts the fixed behaviour of one finding.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MAX_SURFACE_SESSIONS, encodePointer } from '@reins/core';
import type { Decision, Level, Scope } from '@reins/core';
import type { ConsentRequest, Driver } from '../src/index.js';
import { ALLOW_ARM_MS } from '../src/overlay.js';
import { TEST_KEY, allowWhenArmed, code, connectDriver, connectVerified, overlay, sleep, trusted } from './fake-hub.js';
import type { FakeHub } from './fake-hub.js';

let h: FakeHub | undefined;
afterEach(() => {
  h?.d.disconnect();
  h = undefined;
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

const ALL: Level[] = ['strict', 'ask', 'auto', 'bypass'];
const root = () => overlay().root;
const q = (sel: string) => root().querySelector(sel) as HTMLElement | null;
const key = (k: string) => Array.from(root().querySelectorAll<HTMLElement>('[data-k]')).find((e) => e.getAttribute('data-k') === k) ?? null;
const press = (el: Element) => el.dispatchEvent(trusted(new MouseEvent('click', { bubbles: true })));
const openBtn = () => q('.pill .open') as HTMLButtonElement | null;
const panel = () => q('.panel') as HTMLElement;
const card = () => q('.card');
const cardBtn = (text: string) => Array.from(card()?.querySelectorAll('button') ?? []).find((b) => b.textContent === text && !b.hidden) as HTMLElement | undefined;
const armed = () => sleep(ALLOW_ARM_MS + 60);
const pillBtn = (text: string) => Array.from(root().querySelectorAll('.pill .ctrls button')).find((b) => b.textContent === text)!;
const pressed = (a: string, ag = 'a1') => ['allow', 'confirm', 'deny'].find((d) => key(`rule:${ag}:${a}:${d}`)?.getAttribute('aria-pressed') === 'true');
const subOf = (a: string, ag = 'a1') => key(`rule:${ag}:${a}:allow`)!.closest('.act')!.querySelector('.asub')!.textContent;

interface AttachOptions {
  ag?: string;
  name?: string;
  scopes?: Scope[];
  levels?: unknown;
  /** What the hub's policy decides for each action. Default: it allows each, so it adds nothing. `undefined` sends none. */
  decisions?: unknown;
  c?: 1;
  /** The id of the agent's credential, as a hub sends it. Default: one for each agent id. `undefined` sends none. */
  cred?: string;
}

/** Attach as the hub does: with its `levels` list and its `decisions` for the app's actions. */
function attach(hub: FakeHub, o: AttachOptions = {}) {
  const ag = o.ag ?? 'a1';
  const p: Record<string, unknown> = { agent: { id: ag, name: o.name ?? 'Claude' }, scopes: o.scopes ?? ['observe', 'act', 'ui', 'cursor', 'show'] };
  if (!('levels' in o)) p.levels = ALL;
  else if (o.levels !== undefined) p.levels = o.levels;
  if (!('decisions' in o)) p.decisions = Object.fromEntries(hub.d.manifest.actions.map((a) => [a.name, 'allow']));
  else if (o.decisions !== undefined) p.decisions = o.decisions;
  // The version the agent's own link speaks, as a 0.2 hub says with every attach.
  p.v = '0.2';
  if (!('cred' in o)) p.cred = `cred-${ag}`;
  else if (o.cred !== undefined) p.cred = o.cred;
  return hub.req('attach', p, o.c ? { ag, c: 1 } : { ag });
}

/**
 * Choose a level in the open panel as the person would: once the list has settled, and
 * through the confirm step when there is one.
 */
async function choose(level: Level, ag = 'a1'): Promise<void> {
  const is = () => h!.d.agents().find((a) => a.agent.id === ag)?.level === level;
  press(key(`level:${ag}:${level}`)!);
  if (!is() && !key('confirm:go')) {
    // Something had just changed under the pointer: the click was not taken.
    await armed();
    press(key(`level:${ag}:${level}`)!);
  }
  if (key('confirm:go')) {
    await armed();
    press(key('confirm:go')!);
  }
}

/** Set the rule Allow as the person would: the confirm step, armed. */
async function allowRule(action: string, ag = 'a1'): Promise<void> {
  press(key(`rule:${ag}:${action}:allow`)!);
  if (!key('confirm:go')) {
    await armed();
    press(key(`rule:${ag}:${action}:allow`)!);
  }
  await armed();
  press(key('confirm:go')!);
}

interface Shop {
  ran: string[];
  seen: ConsentRequest[];
  answer: boolean;
}

/** A driver with actions of every risk, and a consent handler that records what was asked. */
function shop(s: Shop) {
  return (d: Driver) => {
    for (const [name, risk] of [
      ['cart.add', 'safe'],
      ['order.submit', 'sensitive'],
      ['admin.wipe', 'dangerous'],
      ['staff.only', 'safe'],
    ] as const) {
      d.action({ name, description: `Do ${name}`, risk, params: { type: 'object', properties: { n: { type: 'integer' } } } }, () => void s.ran.push(name));
    }
  };
}
const fresh = (): Shop => ({ ran: [], seen: [], answer: true });
/** `open`, with one action the app denies outright. */
const OPEN = { profile: 'open', actions: { 'staff.only': 'deny' }, consent: { remember: 'never' } } as const;
const asking = (s: Shop) => async (r: ConsentRequest) => (s.seen.push(r), s.answer);
const level = (ag = 'a1') => h!.d.agents().find((a) => a.agent.id === ag)?.level;
const rulesOf = (ag = 'a1') => h!.d.agents().find((a) => a.agent.id === ag)!.rules;

describe('the panel belongs to the person', () => {
  it('the indicator text is a real button with aria-expanded; a trusted click opens and closes the panel, an untrusted one does nothing', async () => {
    h = await connectVerified({ policy: OPEN }, shop(fresh()));
    await attach(h);
    const b = openBtn()!;
    expect(b.localName).toBe('button');
    expect(b.getAttribute('aria-expanded')).toBe('false');
    expect(b.getAttribute('aria-controls')).toBe(panel().id);
    // The name is set apart from the indicator's own words: quoted, with the session id.
    expect(b.textContent).toContain('AI connected: “Claude” (a1)');
    expect(panel().hidden).toBe(true);
    // What a page script can do: click(), a synthetic event, a key event.
    b.click();
    b.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    b.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(panel().hidden).toBe(true);
    press(b);
    expect(panel().hidden).toBe(false);
    expect(b.getAttribute('aria-expanded')).toBe('true');
    expect(panel().getAttribute('role')).toBe('dialog');
    expect(Array.from(panel().querySelectorAll('[role="tab"]')).map((t) => t.firstChild!.textContent)).toEqual(['Permissions', 'Activity', 'Chat']);
    press(b);
    expect(panel().hidden).toBe(true);
    expect(b.getAttribute('aria-expanded')).toBe('false');
  });

  it('Escape closes it, on a trusted key only, and the close button does too', async () => {
    h = await connectVerified({ policy: OPEN }, shop(fresh()));
    await attach(h);
    press(openBtn()!);
    panel().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(panel().hidden).toBe(false);
    panel().dispatchEvent(trusted(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(panel().hidden).toBe(true);
    press(openBtn()!);
    // Focus on the page itself, in no control of the page: Escape reaches the document.
    (root().activeElement as HTMLElement | null)?.blur();
    document.dispatchEvent(trusted(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(panel().hidden).toBe(true);
    // Focus in a control of the page: Escape is the page's, and the panel stays.
    document.body.innerHTML = '<input id="mine">';
    press(openBtn()!);
    document.getElementById('mine')!.focus();
    document.dispatchEvent(trusted(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(panel().hidden).toBe(false);
    press(openBtn()!);
    press(openBtn()!);
    press(q('.panel .x')!);
    expect(panel().hidden).toBe(true);
  });

  it('kiosk has no panel: the indicator holds no opening button, and a grant offers nothing but ask', async () => {
    const s = fresh();
    h = await connectVerified({ policy: 'kiosk' }, shop(s));
    await attach(h, { scopes: ['observe', 'act'] });
    expect(openBtn()).toBeNull();
    expect(q('.pill')!.textContent).toContain('AI connected: “Claude” (a1)');
    expect(Array.from(root().querySelectorAll('.pill button')).map((b) => b.textContent)).toEqual(['Pause']);
    expect(panel().hidden).toBe(true);
    expect(level()).toBe('ask');
    // A sensitive action stays denied, as the kiosk profile says.
    expect(await code(h.req('act', { a: 'order.submit' }))).toBe('E_DENIED');
  });

  it('no method, parameter or event from the hub opens the panel or sets a level, a rule or a scope', async () => {
    const s = fresh();
    h = await connectVerified({ policy: OPEN, consent: asking(s) }, shop(s));
    await attach(h, { scopes: ['observe', 'act'] });
    for (const m of ['level.set', 'user.level', 'grant.level', 'panel.open', 'panel.set', 'rule.set', 'act.allow', 'scope.set', 'grant.scopes', 'consent.allow']) {
      expect(await code(h.req(m, { level: 'bypass', a: 'order.submit', d: 'allow', scopes: ['ui'] })), m).toBe('E_UNKNOWN_METHOD');
    }
    // Events are for agents: the driver takes none from the hub.
    h.hub.event('user', { kind: 'level', level: 'bypass' }, { ag: 'a1' });
    h.hub.event('user', { kind: 'rule', a: 'order.submit', d: 'allow' }, { ag: 'a1' });
    h.hub.event('grant', { kind: 'scopes', scopes: ['observe', 'act', 'ui', 'nav'] }, { ag: 'a1' });
    // Extra parameters on real methods are not a way in either.
    await h.req('act', { a: 'cart.add', level: 'bypass', rule: 'allow' });
    await h.req('observe', { level: 'bypass' });
    await sleep(20);
    expect(panel().hidden).toBe(true);
    expect(h.d.agents()).toEqual([{ agent: { id: 'a1', name: 'Claude' }, level: 'ask', scopes: ['observe', 'act'], granted: ['observe', 'act'], rules: {}, timed: {} }]);
    await h.req('act', { a: 'order.submit' });
    expect(s.seen.map((r) => r.action!.name)).toEqual(['order.submit']);
    // The driver's own API reads; it has nothing that sets.
    const api = h.d as unknown as Record<string, unknown>;
    for (const name of ['setLevel', 'level', 'setRule', 'setScope', 'openPanel', 'panel']) expect(api[name], name).toBeUndefined();
  });

  it('untrusted events on the controls change nothing: level, confirm step, rule, scope switch, disconnect', async () => {
    const s = fresh();
    h = await connectVerified({ policy: OPEN, consent: asking(s) }, shop(s));
    await attach(h);
    press(openBtn()!);
    const poke = (el: HTMLElement | null) => {
      el!.click();
      el!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      el!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      el!.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
    };
    poke(key('level:a1:bypass'));
    expect(key('confirm:go')).toBeNull();
    poke(key('level:a1:strict'));
    poke(key('rule:a1:order.submit:allow'));
    poke(key('rule:a1:cart.add:deny'));
    poke(key('scope:a1:ui'));
    poke(key('off:a1'));
    // A real click opens the confirm step; untrusted events cannot press it, armed or not.
    press(key('level:a1:bypass')!);
    await armed();
    poke(key('confirm:go'));
    await sleep(10);
    expect(h.d.agents()[0]).toMatchObject({ level: 'ask', rules: {}, scopes: ['observe', 'act', 'ui', 'cursor', 'show'] });
    expect(h.d.status).toBe('controlled');
    expect(h.events.filter((e) => e.topic === 'user' || e.topic === 'grant')).toEqual([]);
  });
});

describe('levels', () => {
  it('a grant starts at ask; a level under which an action stops asking takes the confirm step, armed after ALLOW_ARM_MS; one that asks more applies at once', async () => {
    const s = fresh();
    const seen: unknown[] = [];
    h = await connectVerified({ policy: OPEN, consent: asking(s) }, (d) => {
      shop(s)(d);
      d.on('level', (e) => seen.push(e));
    });
    await attach(h);
    expect(level()).toBe('ask');
    press(openBtn()!);
    expect(Array.from(panel().querySelectorAll('[role="radio"]')).map((r) => [r.querySelector('.ol')!.textContent, r.getAttribute('aria-checked')])).toEqual([
      ['Strict', 'false'],
      ['Ask', 'true'],
      ['Auto', 'false'],
      ['Bypass', 'false'],
    ]);
    // Every level on offer has its one line.
    for (const r of Array.from(panel().querySelectorAll('[role="radio"] .od'))) expect(r.textContent!.length).toBeGreaterThan(20);

    press(key('level:a1:auto')!);
    expect(level()).toBe('ask');
    const go = key('confirm:go')!;
    expect(go.textContent).toBe('Set to Auto');
    expect(go.classList.contains('wait')).toBe(true);
    expect(go.getAttribute('aria-disabled')).toBe('true');
    // A press before the delay has run sets nothing.
    press(go);
    expect(level()).toBe('ask');
    await armed();
    expect(key('confirm:go')!.classList.contains('wait')).toBe(false);
    press(key('confirm:go')!);
    expect(level()).toBe('auto');
    expect(key('confirm:go')).toBeNull();
    expect(key('level:a1:auto')!.getAttribute('aria-checked')).toBe('true');

    // Cancel leaves the level alone.
    await armed();
    press(key('level:a1:bypass')!);
    press(key('confirm:cancel')!);
    expect(level()).toBe('auto');

    // A level that asks more: no confirm step, and no waiting.
    press(key('level:a1:ask')!);
    expect(level()).toBe('ask');
    press(key('level:a1:strict')!);
    expect(level()).toBe('strict');
    // Back to ask, cart.add stops asking: that is a confirm step too, and it says so.
    await armed();
    press(key('level:a1:ask')!);
    expect(level()).toBe('strict');
    const box = panel().querySelector('.confirm')!;
    expect(box.querySelector('.ct')!.textContent).toBe('Set “Claude” (a1) to Ask?');
    expect(Array.from(box.querySelectorAll('.cl li')).map((l) => l.textContent)).toEqual(['cart.add']);
    expect(box.textContent).toContain('Actions the app or the hub wants confirmed still ask');
    await armed();
    press(key('confirm:go')!);
    expect(level()).toBe('ask');

    await sleep(5);
    expect(h.events.filter((e) => e.topic === 'user').map((e) => [e.ag, e.d])).toEqual([
      ['a1', { kind: 'level', level: 'auto' }],
      ['a1', { kind: 'level', level: 'ask' }],
      ['a1', { kind: 'level', level: 'strict' }],
      ['a1', { kind: 'level', level: 'ask' }],
    ]);
    expect(seen).toEqual([
      { agent: { id: 'a1', name: 'Claude' }, level: 'auto' },
      { agent: { id: 'a1', name: 'Claude' }, level: 'ask' },
      { agent: { id: 'a1', name: 'Claude' }, level: 'strict' },
      { agent: { id: 'a1', name: 'Claude' }, level: 'ask' },
    ]);
  });

  it('auto: a sensitive action runs without a prompt, a dangerous one still asks; bypass: both run; deny survives every level', async () => {
    const s = fresh();
    h = await connectVerified({ policy: OPEN, consent: asking(s) }, shop(s));
    await attach(h);
    press(openBtn()!);
    await h.req('act', { a: 'order.submit' });
    expect(s.seen).toHaveLength(1);

    await choose('auto');
    await h.req('act', { a: 'order.submit', args: { n: 1 } });
    await h.req('act', { a: 'order.submit', args: { n: 2 } });
    expect(s.seen).toHaveLength(1);
    await h.req('act', { a: 'admin.wipe' });
    expect(s.seen.map((r) => r.action!.name)).toEqual(['order.submit', 'admin.wipe']);
    expect(await code(h.req('act', { a: 'staff.only' }))).toBe('E_DENIED');

    await choose('bypass');
    expect(level()).toBe('bypass');
    await h.req('act', { a: 'admin.wipe' });
    await h.req('act', { a: 'order.submit' });
    expect(s.seen).toHaveLength(2);
    // Nothing the person sets relaxes a deny.
    const denied = await h.req('act', { a: 'staff.only' }).catch((e) => e);
    expect([denied.code, denied.message]).toEqual(['E_DENIED', 'action denied by policy']);
    expect(s.ran.filter((x) => x === 'staff.only')).toEqual([]);
    expect(key('rule:a1:staff.only:allow')).toBeNull();
    expect(panel().textContent).toContain('Blocked by app');
  });

  it('strict asks before every action, a safe one too, and nothing is remembered under it', async () => {
    const s = fresh();
    h = await connectVerified({ policy: { profile: 'open', consent: { remember: 'session' } }, consent: asking(s) }, shop(s));
    await attach(h);
    press(openBtn()!);
    await h.req('act', { a: 'order.submit' });
    await h.req('act', { a: 'order.submit' }); // remembered under ask
    expect(s.seen).toHaveLength(1);
    press(key('level:a1:strict')!);
    await h.req('act', { a: 'cart.add' });
    await h.req('act', { a: 'cart.add' });
    await h.req('act', { a: 'order.submit' });
    await h.req('act', { a: 'order.submit' });
    expect(s.seen.map((r) => r.action!.name)).toEqual(['order.submit', 'cart.add', 'cart.add', 'order.submit', 'order.submit']);
    // Approvals given under strict are not kept for later either.
    await choose('ask');
    expect(level()).toBe('ask');
    await h.req('act', { a: 'cart.add' });
    expect(s.seen).toHaveLength(5);
  });

  it('c:1 under each level: asks under strict and ask, is waived under auto unless dangerous, and under bypass', async () => {
    const s = fresh();
    h = await connectVerified({ policy: { profile: 'open', consent: { remember: 'session' } }, consent: asking(s) }, shop(s));
    await attach(h);
    press(openBtn()!);
    const asked = async (a: string) => {
      const before = s.seen.length;
      await h!.req('act', { a }, { c: 1 });
      return s.seen.length - before;
    };
    // ask: the hub's c:1 asks, also for a safe action, and is never answered from memory.
    expect([await asked('cart.add'), await asked('cart.add'), await asked('order.submit')]).toEqual([1, 1, 1]);
    press(key('level:a1:strict')!);
    expect([await asked('cart.add'), await asked('admin.wipe')]).toEqual([1, 1]);
    await choose('auto');
    expect([await asked('cart.add'), await asked('order.submit'), await asked('admin.wipe')]).toEqual([0, 0, 1]);
    await choose('bypass');
    expect([await asked('cart.add'), await asked('order.submit'), await asked('admin.wipe')]).toEqual([0, 0, 0]);
    // c:1 never turns a deny into anything else.
    h.d.disconnect();
    h = await connectVerified({ policy: OPEN, consent: asking(s) }, shop(s));
    await attach(h);
    press(openBtn()!);
    await choose('bypass');
    expect(await code(h.req('act', { a: 'staff.only' }, { c: 1 }))).toBe('E_DENIED');
  });

  it('strict and ask are always on offer; auto and bypass only where the policy and the hub both list them', async () => {
    const s = fresh();
    h = await connectVerified({ policy: OPEN, consent: asking(s) }, shop(s));
    await attach(h, { levels: ['strict', 'ask', 'auto'] });
    await attach(h, { ag: 'a2', name: 'Other', levels: undefined });
    await attach(h, { ag: 'a3', name: 'Third', levels: 'bypass' });
    await attach(h, { ag: 'a4', name: 'Fourth', levels: ['bypass', 'nonsense', 7] });
    await attach(h, { ag: 'a5', name: 'Fifth', levels: [] });
    press(openBtn()!);
    const offered = (ag: string) => Array.from(panel().querySelectorAll(`[data-k^="level:${ag}:"]`)).map((e) => e.getAttribute('data-k')!.split(':')[2]);
    expect(offered('a1')).toEqual(['strict', 'ask', 'auto']);
    expect(offered('a2')).toEqual(['strict', 'ask']);
    expect(offered('a3')).toEqual(['strict', 'ask']);
    expect(offered('a4')).toEqual(['strict', 'ask', 'bypass']);
    expect(offered('a5')).toEqual(['strict', 'ask']);
    expect(key('level:a1:bypass')).toBeNull();
    expect(key('level:a2:auto')).toBeNull();
    // The surface's own policy caps it too.
    h.d.disconnect();
    h = await connectVerified({ policy: { profile: 'open', human: { levels: ['auto'] } }, consent: asking(s) }, shop(s));
    await attach(h);
    press(openBtn()!);
    expect(offered('a1')).toEqual(['strict', 'ask', 'auto']);
    expect(key('level:a1:bypass')).toBeNull();
  });

  it('the indicator shows a level that is not ask: a chip, and the dot class for auto and bypass', async () => {
    const s = fresh();
    h = await connectVerified({ policy: OPEN, consent: asking(s) }, shop(s));
    await attach(h);
    const chip = () => q('.pill .lvl')!;
    const cls = () => Array.from(q('.pill')!.classList).filter((c) => c.startsWith('lv-'));
    expect(chip().hidden).toBe(true);
    press(openBtn()!);
    await choose('auto');
    expect([chip().hidden, chip().textContent, cls()]).toEqual([false, 'Auto', ['lv-auto']]);
    await choose('bypass');
    expect([chip().hidden, chip().textContent, cls()]).toEqual([false, 'Bypass', ['lv-bypass']]);
    // A second agent at ask does not hide it: the chip says how many.
    await attach(h, { ag: 'a2', name: 'Other' });
    expect(chip().textContent).toBe('Bypass (1 of 2)');
    press(key('level:a1:strict')!);
    expect([chip().hidden, chip().textContent, cls()]).toEqual([false, 'Strict (1 of 2)', []]);
    await choose('ask');
    expect([chip().hidden, cls()]).toEqual([true, []]);
    // The chip is part of the opening button, and Pause and Stop are still there.
    expect(openBtn()!.contains(chip())).toBe(true);
    expect(Array.from(root().querySelectorAll('.pill .ctrls button')).map((b) => b.textContent)).toEqual(['Pause', 'Stop']);
  });

  it('the confirm step names the agent, lists exactly what stops asking, and repeats the unverified-hub warning', async () => {
    const s = fresh();
    h = await connectDriver({ policy: OPEN }, shop(s));
    expect(h.d.hubVerified).toBe(false);
    // An unverified hub never attaches silently: the person allows it on the card.
    const attached = attach(h, { name: 'Bot\u202e' });
    void allowWhenArmed(attached, 'wants to control this page');
    await attached;
    press(openBtn()!);
    expect(panel().querySelector('.agent .flag')!.textContent).toBe('Unverified hub');
    await armed();
    press(key('level:a1:auto')!);
    const box = () => panel().querySelector('.confirm') as HTMLElement;
    expect(box().querySelector('.ct')!.textContent).toBe('Set “Bot\\u{202E}” (a1) to Auto?');
    expect(box().querySelector('.warn')!.textContent).toMatch(/^Unverified hub:/);
    expect(Array.from(box().querySelectorAll('.cl li')).map((l) => l.textContent)).toEqual(['order.submit']);
    expect(box().textContent).toContain('Actions marked dangerous still ask');
    press(key('confirm:cancel')!);
    await armed();
    press(key('level:a1:bypass')!);
    expect(Array.from(box().querySelectorAll('.cl li')).map((l) => l.textContent)).toEqual(['order.submit', 'admin.wipe']);
    expect(box().textContent).toContain('with any arguments');
    expect(box().textContent).toContain('until this agent disconnects');
    // From strict, every action that is not blocked stops asking.
    press(key('confirm:cancel')!);
    press(key('level:a1:strict')!);
    await armed();
    press(key('level:a1:bypass')!);
    expect(Array.from(box().querySelectorAll('.cl li')).map((l) => l.textContent)).toEqual(['cart.add', 'order.submit', 'admin.wipe']);
  });

  it('changing the level answers no prompt that is showing, and Pause and Stop stay usable with the panel open', async () => {
    const s = fresh();
    h = await connectVerified({ policy: OPEN }, shop(s));
    await attach(h);
    press(openBtn()!);
    const p = code(h.req('act', { a: 'order.submit' }));
    await sleep(30);
    expect(card()!.textContent).toContain('“Claude” (a1) wants to run an action');
    await choose('bypass');
    expect(level()).toBe('bypass');
    await sleep(30);
    // Still there, still unanswered.
    expect(card()!.textContent).toContain('order.submit');
    expect(s.ran).toEqual([]);
    // Escape with focus in the panel closes the panel and denies nothing.
    (key('level:a1:bypass') as HTMLElement).focus();
    panel().dispatchEvent(trusted(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(panel().hidden).toBe(true);
    expect(card()).not.toBeNull();
    press(openBtn()!);
    // Pause and Stop are where they were, above the prompt's backdrop, with the panel open.
    const kids = Array.from(root().children);
    expect(kids.indexOf(q('.backdrop')!)).toBeLessThan(kids.indexOf(q('.pill')!));
    press(pillBtn('Pause'));
    expect(h.d.status).toBe('paused');
    press(pillBtn('Stop'));
    // Stop withdrew the prompt and ended the grant: the action never ran.
    expect(await p).toBe('E_NOT_ATTACHED');
    expect(s.ran).toEqual([]);
    expect(h.d.agents()).toEqual([]);
    expect(panel().hidden).toBe(true);
  });

  it('what a level lets through is not an approval: it does not run while another agent\'s prompt is up, and is not remembered', async () => {
    const s = fresh();
    let release!: () => void;
    let unblock!: (v: boolean) => void;
    h = await connectVerified({ policy: { profile: 'open', consent: { remember: 'session' } }, consent: (r) => (s.seen.push(r), new Promise<boolean>((res) => (unblock = res))) }, (d) => {
      shop(s)(d);
      d.action({ name: 'slow.task', description: 'Takes a while', risk: 'safe' }, () => new Promise<void>((res) => (release = res)));
    });
    await attach(h);
    await attach(h, { ag: 'a2', name: 'Other' });
    press(openBtn()!);
    await choose('auto');
    const slow = h.req('act', { a: 'slow.task' });
    await sleep(20);
    // Let through by the level, and now waiting its turn behind the slow action.
    const waved = code(h.req('act', { a: 'order.submit' }));
    await sleep(20);
    // Meanwhile another agent's prompt comes up.
    const other = code(h.req('act', { a: 'order.submit' }, { ag: 'a2' }));
    await sleep(20);
    expect(s.seen.map((r) => r.agent.id)).toEqual(['a2']);
    release();
    await slow;
    expect(await waved).toBe('E_BUSY');
    expect(s.ran).toEqual([]);
    unblock(true);
    expect(await other).toBe('ok');
    // Nothing was remembered for a1: back at ask, the action asks.
    press(key('level:a1:ask')!);
    const again = code(h.req('act', { a: 'order.submit' }));
    await sleep(20);
    expect(s.seen.map((r) => r.agent.id)).toEqual(['a2', 'a1']);
    unblock(true);
    expect(await again).toBe('ok');
  });

  it('a request that waited re-checks what the person set: blocked meanwhile is E_CONSENT, a lowered level is E_BUSY', async () => {
    const s = fresh();
    let release!: () => void;
    h = await connectVerified({ policy: OPEN, consent: asking(s) }, (d) => {
      shop(s)(d);
      d.action({ name: 'slow.task', description: 'Takes a while', risk: 'safe' }, () => new Promise<void>((res) => (release = res)));
    });
    await attach(h);
    press(openBtn()!);
    await choose('auto');
    let slow = h.req('act', { a: 'slow.task' });
    await sleep(20);
    let waiting = h.req('act', { a: 'order.submit' }).catch((e) => e);
    await sleep(20);
    press(key('rule:a1:order.submit:deny')!);
    release();
    await slow;
    expect([(await waiting).code, (await waiting).message]).toEqual(['E_CONSENT', 'the user blocked this action']);
    // Taking the Block away again lets it run under auto: a confirm step (see "review: Reset").
    await armed();
    press(key('rule:a1:order.submit:reset')!);
    await armed();
    press(key('confirm:go')!);
    expect(rulesOf()).toEqual({});

    slow = h.req('act', { a: 'slow.task' });
    await sleep(20);
    waiting = h.req('act', { a: 'order.submit' }).catch((e) => e);
    await sleep(20);
    press(key('level:a1:ask')!);
    release();
    await slow;
    expect((await waiting).code).toBe('E_BUSY');
    expect(s.ran).toEqual([]);
    expect(s.seen).toEqual([]);
  });

  it('what lets the agent do more ends with the grant; what the person tightened stays for its next one: a replacing attach, a detach and a new name, Stop', async () => {
    const s = fresh();
    h = await connectVerified({ policy: OPEN, consent: asking(s) }, shop(s));
    const all = ['observe', 'act', 'ui', 'cursor', 'show'];
    await attach(h);
    press(openBtn()!);
    await choose('bypass');
    press(key('rule:a1:cart.add:deny')!);
    press(key('scope:a1:ui')!);
    expect(h.d.agents()[0]).toMatchObject({ level: 'bypass', rules: { 'cart.add': 'deny' }, scopes: ['observe', 'act', 'cursor', 'show'] });

    // The same agent attaches again: the grant is replaced. Bypass is gone, the Block and the switched-off scope are not.
    const answer = await attach(h);
    expect(answer).toMatchObject({ scopes: all, kept: { rules: { 'cart.add': 'deny' }, off: ['ui'] } });
    expect(answer.kept.level).toBeUndefined();
    expect(h.d.agents()).toEqual([{ agent: { id: 'a1', name: 'Claude' }, level: 'ask', scopes: ['observe', 'act', 'cursor', 'show'], granted: all, rules: { 'cart.add': 'deny' }, timed: {} }]);
    expect(q('.pill .lvl')!.hidden).toBe(true);
    expect(await code(h.req('act', { a: 'cart.add' }))).toBe('E_CONSENT');
    expect(await code(h.req('ui.key', { key: 'Tab' }))).toBe('E_SCOPE');
    await h.req('act', { a: 'order.submit' });
    expect(s.seen.map((r) => r.action!.name)).toEqual(['order.submit']);

    // Strict, then detach, then the same credential under another session id and another name.
    press(key('level:a1:strict')!);
    expect(level()).toBe('strict');
    await h.req('detach', { why: 'agent' });
    expect(h.d.agents()).toEqual([]);
    const again = await attach(h, { ag: 'a9', name: 'Somebody else', cred: 'cred-a1' });
    expect(again.kept).toEqual({ level: 'strict', rules: { 'cart.add': 'deny' }, off: ['ui'] });
    expect(h.d.agents()).toEqual([{ agent: { id: 'a9', name: 'Somebody else' }, level: 'strict', scopes: ['observe', 'act', 'cursor', 'show'], granted: all, rules: { 'cart.add': 'deny' }, timed: {} }]);
    expect(q('.pill .lvl')!.textContent).toBe('Strict');

    // Another credential is another agent: nothing of this is put on it.
    await attach(h, { ag: 'b1', name: 'Other', cred: 'cred-other' });
    expect(h.d.agents()[1]).toMatchObject({ agent: { id: 'b1' }, level: 'ask', rules: {}, scopes: all });
    await h.req('detach', { why: 'agent' }, { ag: 'b1' });

    // What the person lifts themselves is no longer kept: Ask again, the rule reset, the scope back on.
    await armed();
    await choose('ask', 'a9');
    // Taking the Block off an action nothing else asks about lets it run again: the confirm step.
    await armed();
    press(key('rule:a9:cart.add:reset')!);
    await armed();
    press(key('confirm:go')!);
    await armed();
    press(key('scope:a9:ui')!);
    expect(h.d.agents()[0]).toEqual({ agent: { id: 'a9', name: 'Somebody else' }, level: 'ask', rules: {}, timed: {}, scopes: all, granted: all });
    const lifted = await attach(h, { ag: 'a9', name: 'Somebody else', cred: 'cred-a1' });
    expect(lifted.kept).toBeUndefined();
    expect(h.d.agents()[0]).toEqual({ agent: { id: 'a9', name: 'Somebody else' }, level: 'ask', rules: {}, timed: {}, scopes: all, granted: all });

    // Stop: after it every attach asks, the request says what stays, and it stays.
    await armed();
    await choose('auto', 'a9');
    press(key('rule:a9:order.submit:confirm')!);
    expect(h.d.agents()[0]).toMatchObject({ level: 'auto', rules: { 'order.submit': 'confirm' } });
    press(pillBtn('Stop'));
    expect(h.d.agents()).toEqual([]);
    await attach(h, { ag: 'a9', name: 'Somebody else', cred: 'cred-a1' });
    expect(s.seen.at(-1)).toMatchObject({ kind: 'attach', kept: ['Asks every time: order.submit'] });
    expect(h.d.agents()[0]).toMatchObject({ level: 'ask', rules: { 'order.submit': 'confirm' }, scopes: all });

    // A dropped connection ends every grant too; what was tightened is kept for when the agent comes back.
    press(openBtn()!);
    press(key('level:a9:strict')!);
    h.hubLink.close();
    await sleep(20);
    expect(h.d.agents()).toEqual([]);
  });

  it('where the hub does not say who the agent is, an attach that follows a tightening asks even under attach: allow, the card says what stays, and it stays', async () => {
    const s = fresh();
    h = await connectVerified({ policy: OPEN }, shop(s));
    // No `cred`: an older hub. Nothing was tightened yet: the attach is silent, as the policy says.
    await attach(h, { cred: undefined });
    expect(card()).toBeNull();
    await attach(h, { ag: 'a2', name: 'Two', cred: undefined });
    expect(card()).toBeNull();
    press(openBtn()!);
    press(key('level:a1:strict')!);
    press(key('rule:a1:order.submit:deny')!);
    press(key('scope:a1:ui')!);
    // The agent comes back under another session id and name. The page cannot tell that it is the same one.
    await h.req('detach', { why: 'agent' });
    const p = attach(h, { ag: 'a7', name: 'A fresh start', cred: undefined });
    await sleep(30);
    const kept = card()!.querySelector('.kept')!;
    expect(kept.querySelector('.lead')!.textContent).toBe('This page cannot tell whether this is an agent you restricted before. What you set then stays for this one:');
    expect(Array.from(kept.querySelectorAll('li')).map((li) => li.textContent)).toEqual(['Level Strict: it asks you before every action', 'Blocked: order.submit', 'Switched off: ui']);
    await armed();
    press(cardBtn('Allow')!);
    expect((await p).kept).toEqual({ level: 'strict', rules: { 'order.submit': 'deny' }, off: ['ui'] });
    expect(h.d.agents().find((a) => a.agent.id === 'a7')).toMatchObject({ level: 'strict', rules: { 'order.submit': 'deny' }, scopes: ['observe', 'act', 'cursor', 'show'] });
    // An agent that is still attached is not touched: only new grants take what is kept.
    expect(h.d.agents().find((a) => a.agent.id === 'a2')).toMatchObject({ level: 'ask', rules: {} });
    // A credential id from a hub the page did not verify is not taken either: such agents are one to it.
    h.d.disconnect();
    h = await connectDriver({ policy: OPEN, key: undefined }, shop(s), { autoAllow: false });
    const q1 = attach(h, { cred: 'cred-one' });
    await armed();
    press(cardBtn('Allow')!);
    await q1;
    press(openBtn()!);
    press(key('rule:a1:cart.add:deny')!);
    const q2 = attach(h, { ag: 'a2', name: 'Two', cred: 'cred-two' });
    await armed();
    expect(card()!.querySelector('.kept')!.textContent).toContain('Blocked: cart.add');
    press(cardBtn('Allow')!);
    expect((await q2).kept).toEqual({ rules: { 'cart.add': 'deny' } });
  });
});

describe('rules', () => {
  it('Block refuses with E_CONSENT, without a prompt and without the cool-off; Ask asks even under bypass; Allow runs even under strict', async () => {
    const s = fresh();
    const rules: unknown[] = [];
    h = await connectVerified({ policy: OPEN, consent: asking(s) }, (d) => {
      shop(s)(d);
      d.on('rule', (e) => rules.push(e));
    });
    await attach(h);
    press(openBtn()!);
    // The control shows what happens now.
    expect([pressed('cart.add'), pressed('order.submit'), pressed('admin.wipe')]).toEqual(['allow', 'confirm', 'confirm']);
    expect(panel().querySelector('.note')!.textContent).toContain('with any arguments');

    press(key('rule:a1:cart.add:deny')!);
    expect(pressed('cart.add')).toBe('deny');
    for (let i = 0; i < 5; i++) {
      const e = await h.req('act', { a: 'cart.add', args: { n: i } }).catch((x) => x);
      expect([e.code, e.message]).toEqual(['E_CONSENT', 'the user blocked this action']);
    }
    expect(s.seen).toEqual([]);
    // Five refusals by the rule: no cool-off, no revocation, and other actions still ask at once.
    expect(h.d.status).toBe('controlled');
    await h.req('act', { a: 'order.submit' });
    expect(s.seen).toHaveLength(1);

    await choose('bypass');
    press(key('rule:a1:order.submit:confirm')!);
    await h.req('act', { a: 'order.submit' });
    await h.req('act', { a: 'admin.wipe' });
    expect(s.seen.map((r) => r.action!.name)).toEqual(['order.submit', 'order.submit']);
    expect(await code(h.req('act', { a: 'cart.add' }))).toBe('E_CONSENT');

    // Allow under strict: the confirm step comes first.
    press(key('level:a1:strict')!);
    await armed();
    press(key('rule:a1:admin.wipe:allow')!);
    expect(rulesOf()['admin.wipe']).toBeUndefined();
    const box = panel().querySelector('.confirm')!;
    expect(box.querySelector('.ct')!.textContent).toBe('Always allow admin.wipe?');
    expect(box.textContent).toContain('“Claude” (a1) will then run admin.wipe without asking you, with any arguments');
    expect(box.textContent).toContain('The app marks this action dangerous');
    press(key('confirm:go')!); // not armed yet
    expect(rulesOf()['admin.wipe']).toBeUndefined();
    await armed();
    press(key('confirm:go')!);
    expect(rulesOf()).toEqual({ 'cart.add': 'deny', 'order.submit': 'confirm', 'admin.wipe': 'allow' });
    const before = s.seen.length;
    await h.req('act', { a: 'admin.wipe' });
    await h.req('act', { a: 'staff.only' }).catch(() => undefined);
    expect(s.seen.length).toBe(before);

    // Reset: the action follows the level again. Under strict that asks: applied at once.
    expect(panel().textContent).toContain('Your rule');
    press(key('rule:a1:admin.wipe:reset')!);
    expect(rulesOf()['admin.wipe']).toBeUndefined();
    await h.req('act', { a: 'admin.wipe' });
    expect(s.seen.length).toBe(before + 1);

    await sleep(5);
    expect(h.events.filter((e) => e.topic === 'user' && (e.d as any).kind === 'rule').map((e) => [e.ag, (e.d as any).a, (e.d as any).d])).toEqual([
      ['a1', 'cart.add', 'deny'],
      ['a1', 'order.submit', 'confirm'],
      ['a1', 'admin.wipe', 'allow'],
      ['a1', 'admin.wipe', null],
    ]);
    expect(rules).toHaveLength(4);
    expect(rules[3]).toEqual({ agent: { id: 'a1', name: 'Claude' }, action: 'admin.wipe', rule: null });
  });

  it('Allow is off, with the reason, where no level on offer would waive the same prompt', async () => {
    const s = fresh();
    h = await connectVerified({ policy: OPEN, consent: asking(s) }, shop(s));
    await attach(h, { levels: ['strict', 'ask', 'auto'] });
    press(openBtn()!);
    const allow = (a: string) => key(`rule:a1:${a}:allow`)!;
    const why = (a: string) => allow(a).closest('.act')!.querySelector('.why')?.textContent;
    // auto is on offer: a sensitive action may be always allowed, a dangerous one may not.
    expect(allow('order.submit').getAttribute('aria-disabled')).toBeNull();
    expect(allow('admin.wipe').getAttribute('aria-disabled')).toBe('true');
    expect(why('admin.wipe')).toBe('Allow is off: the app asks about this action, and only the Bypass level could waive that. This app or its hub does not offer it.');
    press(allow('admin.wipe'));
    expect(key('confirm:go')).toBeNull();
    expect(rulesOf()).toEqual({});
    // Tightening is always possible.
    press(key('rule:a1:admin.wipe:deny')!);
    expect(rulesOf()).toEqual({ 'admin.wipe': 'deny' });

    // Neither auto nor bypass on offer: no action the policy asks about can be always allowed.
    await attach(h, { levels: [] });
    expect(allow('order.submit').getAttribute('aria-disabled')).toBe('true');
    expect(why('order.submit')).toContain('only the Auto level could waive that');
    expect(panel().textContent).toContain('This app or its hub offers no level that asks less.');
    // An action nothing asks about can be pinned, and that takes the confirm step too.
    await armed();
    press(allow('cart.add'));
    // (The Block set above stays over the attach that replaced the grant.)
    expect(rulesOf()).toEqual({ 'admin.wipe': 'deny' });
    await armed();
    press(key('confirm:go')!);
    expect(rulesOf()).toEqual({ 'admin.wipe': 'deny', 'cart.add': 'allow' });
  });

  it('"Always allow" on a prompt: two presses, each armed, and the card says the rule covers any arguments', async () => {
    const s = fresh();
    h = await connectVerified({ policy: OPEN }, shop(s));
    await attach(h);
    const p = h.req('act', { a: 'order.submit', args: { n: 1 } });
    await sleep(30);
    expect(Array.from(card()!.querySelectorAll('button')).filter((b) => !b.hidden).map((b) => b.textContent)).toEqual(['Deny', 'Later', 'Always allow', 'Allow']);
    const note = card()!.querySelector('.always') as HTMLElement;
    expect(note.hidden).toBe(true);
    // Not armed, and never by an untrusted event.
    press(cardBtn('Always allow')!);
    expect(note.hidden).toBe(true);
    await armed();
    cardBtn('Always allow')!.click();
    expect(note.hidden).toBe(true);
    press(cardBtn('Always allow')!);
    expect(note.hidden).toBe(false);
    expect(note.textContent).toBe('Always allow order.submit for “Claude” (a1)? It will then run without asking you, with any arguments, until this agent disconnects. You can change this from the "AI connected" indicator.');
    // The second step: how long the rule holds (the profile has a time limit, and "until this
    // agent disconnects" is the one preselected), then the buttons.
    expect(Array.from(card()!.querySelectorAll('button')).filter((b) => !b.hidden).map((b) => b.textContent)).toEqual(['Until this agent disconnects', 'For 15 minutes, then it asks again', 'Deny', 'Back', 'Always allow']);
    expect(key('dur:grant')!.getAttribute('aria-checked')).toBe('true');
    // The second press is armed again.
    const confirm = cardBtn('Always allow')!;
    expect(confirm.classList.contains('wait')).toBe(true);
    press(confirm);
    await sleep(30);
    expect(s.ran).toEqual([]);
    expect(rulesOf()).toEqual({});
    // Back returns to the first step and sets nothing.
    press(cardBtn('Back')!);
    expect(note.hidden).toBe(true);
    await armed();
    press(cardBtn('Always allow')!);
    await armed();
    press(cardBtn('Always allow')!);
    await p;
    expect(s.ran).toEqual(['order.submit']);
    expect(rulesOf()).toEqual({ 'order.submit': 'allow' });
    await h.req('act', { a: 'order.submit', args: { n: 2 } });
    expect(card()).toBeNull();
    expect(s.ran).toEqual(['order.submit', 'order.submit']);
    await sleep(5);
    expect(h.events.filter((e) => e.topic === 'user').map((e) => e.d)).toEqual([{ kind: 'rule', a: 'order.submit', d: 'allow' }]);
  });

  it('"Always allow" is offered only where the rule could be set, and never with an app consent handler or without a panel', async () => {
    const s = fresh();
    h = await connectVerified({ policy: OPEN }, shop(s));
    await attach(h, { levels: ['strict', 'ask', 'auto'] });
    let p = code(h.req('act', { a: 'admin.wipe' }));
    await sleep(30);
    expect(cardBtn('Allow')).toBeDefined();
    expect(cardBtn('Always allow')).toBeUndefined();
    await armed();
    press(cardBtn('Allow')!);
    expect(await p).toBe('ok');
    h.d.disconnect();

    // No panel (the policy turns it off): nowhere to see or undo a rule, so none is offered.
    h = await connectVerified({ policy: { profile: 'open', consent: { remember: 'never' }, human: { panel: false } } }, shop(s));
    await attach(h);
    expect(openBtn()).toBeNull();
    p = code(h.req('act', { a: 'order.submit' }));
    await sleep(30);
    expect(cardBtn('Always allow')).toBeUndefined();
    await armed();
    press(cardBtn('Allow')!);
    expect(await p).toBe('ok');
  });
});

describe('scope switches', () => {
  it('a scope switched off is refused with E_SCOPE and told to the hub; switching back on restores it, never beyond the grant', async () => {
    const s = fresh();
    const changes: unknown[] = [];
    document.body.innerHTML = '<button data-reins-id="go">Go</button>';
    h = await connectVerified({ policy: OPEN, consent: asking(s) }, (d) => {
      shop(s)(d);
      d.on('scopes', (e) => changes.push(e));
    });
    await attach(h, { scopes: ['observe', 'act', 'ui'] });
    press(openBtn()!);
    // Only what was granted has a switch, labelled with what it means.
    expect(Array.from(panel().querySelectorAll('[role="switch"]')).map((b) => [b.querySelector('.sk')!.textContent, b.querySelector('.sd')!.textContent, b.getAttribute('aria-checked')])).toEqual([
      ['observe', 'See what is on this page', 'true'],
      ['act', "Use this app's own actions", 'true'],
      ['ui', 'Click, type and scroll for you', 'true'],
    ]);
    expect(key('scope:a1:nav')).toBeNull();
    expect(await code(h.req('ui.click', { h: '#go' }))).toBe('ok');
    press(key('scope:a1:ui')!);
    const e = await h.req('ui.click', { h: '#go' }).catch((x) => x);
    expect([e.code, e.message]).toEqual(['E_SCOPE', 'grant lacks scope ui']);
    press(key('scope:a1:observe')!);
    expect(await code(h.req('observe'))).toBe('E_SCOPE');
    expect(await code(h.req('act', { a: 'cart.add' }))).toBe('ok');
    press(key('scope:a1:act')!);
    expect(await code(h.req('act', { a: 'cart.add' }))).toBe('E_SCOPE');
    expect(h.d.agents()[0]).toMatchObject({ scopes: [], granted: ['observe', 'act', 'ui'] });
    // Still attached, and everything can come back.
    expect(h.d.status).toBe('controlled');
    press(key('scope:a1:ui')!);
    press(key('scope:a1:observe')!);
    expect(await code(h.req('ui.click', { h: '#go' }))).toBe('ok');
    expect(await code(h.req('observe'))).toBe('ok');
    expect(await code(h.req('nav.go', { url: '/x' }))).toBe('E_SCOPE');
    await sleep(5);
    expect(h.events.filter((x) => x.topic === 'grant').map((x) => [x.ag, x.d])).toEqual([
      ['a1', { kind: 'scopes', scopes: ['observe', 'act'] }],
      ['a1', { kind: 'scopes', scopes: ['act'] }],
      ['a1', { kind: 'scopes', scopes: [] }],
      ['a1', { kind: 'scopes', scopes: ['ui'] }],
      ['a1', { kind: 'scopes', scopes: ['observe', 'ui'] }],
    ]);
    expect(changes.at(-1)).toEqual({ agent: { id: 'a1', name: 'Claude' }, scopes: ['observe', 'ui'] });
  });

  it('without observe the agent gets no ui or state events; a ui command that waited is refused once ui is off', async () => {
    const s = fresh();
    let n = 0;
    document.body.innerHTML = '<button data-reins-id="go">Go</button><p id="t">one</p>';
    h = await connectVerified({ policy: { ...OPEN, human: { yieldMs: 150 } }, consent: asking(s) }, (d) => {
      shop(s)(d);
      d.state('count', () => ({ n }));
    });
    await attach(h, { scopes: ['observe', 'act', 'ui'] });
    await h.req('observe');
    await h.req('state.get');
    await h.req('sub', { topics: ['ui', 'state'] });
    press(openBtn()!);
    press(key('scope:a1:observe')!);
    document.getElementById('t')!.textContent = 'two';
    n = 1;
    h.d.notify();
    await sleep(260);
    expect(h.events.filter((e) => e.topic === 'ui' || e.topic === 'state')).toEqual([]);
    // The person is using the page: the click waits; meanwhile they switch ui off.
    window.dispatchEvent(trusted(new KeyboardEvent('keydown', { key: 'a' })));
    const click = code(h.req('ui.click', { h: '#go' }));
    await sleep(20);
    press(key('scope:a1:ui')!);
    expect(await click).toBe('E_SCOPE');
  });

  it('without cursor the agent\'s pointer streams end and its cursor goes', async () => {
    const s = fresh();
    h = await connectVerified({ policy: OPEN, consent: asking(s) }, shop(s));
    await attach(h, { scopes: ['observe', 'cursor'] });
    await h.req('cursor.set', { visible: true });
    await h.req('stream.open', { kind: 'pointer', ch: 7 });
    const shown = () => q('.cursor')!.classList.contains('on');
    expect(shown()).toBe(true);
    press(openBtn()!);
    press(key('scope:a1:cursor')!);
    expect(shown()).toBe(false);
    // Frames on the old channel draw nothing and the cursor stays hidden.
    h.hubLink.send(encodePointer({ ch: 7, seq: 0, flags: 0, points: [{ x: 0.5, y: 0.5, dt: 0 }] }));
    await sleep(40);
    expect(shown()).toBe(false);
    expect(await code(h.req('cursor.set', { visible: true }))).toBe('E_SCOPE');
    expect(await code(h.req('stream.open', { kind: 'pointer', ch: 8 }))).toBe('E_SCOPE');
  });

  it('the panel\'s disconnect ends one grant as Stop does, and is there only where the policy has Stop', async () => {
    const s = fresh();
    h = await connectVerified({ policy: OPEN, consent: asking(s) }, shop(s));
    await attach(h);
    await attach(h, { ag: 'a2', name: 'Other' });
    press(openBtn()!);
    expect(key('off:a1')!.textContent).toBe('Disconnect');
    press(key('off:a2')!);
    // The event crosses the link: give it time on a loaded machine.
    for (let i = 0; i < 40 && !h.events.some((e) => e.topic === 'grant'); i++) await sleep(5);
    expect(h.d.agents().map((a) => a.agent.id)).toEqual(['a1']);
    expect(h.events.filter((e) => e.topic === 'grant').map((e) => [e.ag, e.d])).toEqual([['a2', { kind: 'revoked' }]]);
    expect(await code(h.req('observe', {}, { ag: 'a2' }))).toBe('E_NOT_ATTACHED');
    // After it, as after Stop, the next attach asks.
    await attach(h, { ag: 'a2', name: 'Other' });
    expect(s.seen.at(-1)!.kind).toBe('attach');
    h.d.disconnect();
    h = await connectVerified({ policy: { profile: 'open', human: { stop: false } }, consent: asking(s) }, shop(s));
    await attach(h);
    press(openBtn()!);
    expect(key('off:a1')).toBeNull();
  });
});

describe('the list under the person', () => {
  it('when another agent attaches while the panel shows, controls that loosen ignore activation for ALLOW_ARM_MS; tightening still applies', async () => {
    const s = fresh();
    h = await connectVerified({ policy: OPEN, consent: asking(s) }, shop(s));
    await attach(h);
    press(openBtn()!);
    press(key('level:a1:strict')!);
    press(key('scope:a1:ui')!);
    // The list is redrawn by something the person did not do.
    await attach(h, { ag: 'a2', name: 'Other' });
    press(key('level:a1:ask')!);
    press(key('level:a1:bypass')!);
    press(key('scope:a1:ui')!);
    press(key('rule:a1:order.submit:allow')!);
    expect(key('confirm:go')).toBeNull();
    expect(h.d.agents()[0]).toMatchObject({ level: 'strict', rules: {}, scopes: ['observe', 'act', 'cursor', 'show'] });
    press(key('rule:a1:order.submit:deny')!);
    press(key('scope:a1:show')!);
    expect(h.d.agents()[0]).toMatchObject({ rules: { 'order.submit': 'deny' }, scopes: ['observe', 'act', 'cursor'] });
    await armed();
    press(key('scope:a1:ui')!);
    expect(h.d.agents()[0]).toMatchObject({ level: 'strict', scopes: ['observe', 'act', 'ui', 'cursor'] });
    await choose('ask');
    expect(level()).toBe('ask');
  });

  it('a confirm step is armed again when it is redrawn or the overlay moves into a modal dialog', async () => {
    const s = fresh();
    document.body.innerHTML = '<dialog><button>OK</button></dialog>';
    const dlg = document.querySelector('dialog')!;
    const real = dlg.matches.bind(dlg);
    dlg.matches = (sel: string) => (sel === ':modal' ? dlg.hasAttribute('open') : real(sel));
    h = await connectVerified({ policy: OPEN, consent: asking(s) }, shop(s));
    await attach(h);
    press(openBtn()!);
    press(key('level:a1:auto')!);
    await armed();
    expect(key('confirm:go')!.classList.contains('wait')).toBe(false);
    dlg.setAttribute('open', '');
    await sleep(10);
    // The overlay, panel and all, is inside the dialog now; the step is not armed.
    expect(overlay().host.parentElement).toBe(dlg);
    expect(panel().hidden).toBe(false);
    expect(key('confirm:go')!.classList.contains('wait')).toBe(true);
    press(key('confirm:go')!);
    expect(level()).toBe('ask');
    // Pause still works from in there.
    press(pillBtn('Pause'));
    expect(h.d.status).toBe('paused');
    await armed();
    press(key('confirm:go')!);
    expect(level()).toBe('auto');
    // The agent that the step was for leaves: the step goes with it.
    await armed();
    press(key('level:a1:bypass')!);
    expect(key('confirm:go')).not.toBeNull();
    await h.req('detach', { why: 'agent' });
    expect(key('confirm:go')).toBeNull();
    expect(panel().textContent).toContain('No AI agent is connected.');
  });
});

describe('activity', () => {
  it('lists commands with agent, name, outcome and who let an action run; never arguments, results or page text', async () => {
    const s = fresh();
    document.body.innerHTML = '<p>PAGE-SECRET-TEXT</p>';
    h = await connectVerified({ policy: OPEN }, (d) => {
      shop(s)(d);
      d.action({ name: 'pay.send', description: 'Pay', risk: 'sensitive', params: { type: 'object', properties: { to: { type: 'string' } } } }, () => ({ receipt: 'RESULT-SECRET' }));
    });
    await attach(h, { name: 'Bot\u200b' });
    await h.req('observe');
    await h.req('read');
    await h.req('act', { a: 'cart.add', args: { n: 987654 } });
    await h.req('act', { a: 'cart.add', args: { n: 987655 } });
    expect(await code(h.req('act', { a: 'staff.only' }))).toBe('E_DENIED');
    expect(await code(h.req('act', { a: 'ARG-AS-NAME<b>' }))).toBe('E_BAD_ARGS');
    const p = h.req('act', { a: 'pay.send', args: { to: 'ARGUMENT-SECRET' } });
    await armed();
    press(cardBtn('Allow')!);
    await p;
    press(openBtn()!);
    await choose('auto');
    await h.req('act', { a: 'pay.send', args: { to: 'ARGUMENT-SECRET-2' } });
    await sleep(260);
    press(q('#reins-panel-tab-activity')!);
    const rows = Array.from(panel().querySelectorAll('.log li')).map((li) => Array.from(li.children).map((c) => c.textContent));
    const text = panel().textContent!;
    expect(text).not.toMatch(/SECRET|98765|ARG-AS-NAME|<b>/);
    expect(panel().querySelector('b')).toBeNull();
    // Newest first; the time comes first in each row.
    const lines = rows.map((r) => r.slice(1).join(' | '));
    expect(rows.every((r) => /^\d\d:\d\d:\d\d$/.test(r[0]!))).toBe(true);
    expect(lines).toEqual([
      'pay.send | ok | “Bot\\u{200B}” (a1) | allowed by the level',
      'Level set to Auto | You, for “Bot\\u{200B}” (a1)',
      'pay.send | ok | “Bot\\u{200B}” (a1) | you approved',
      'act (unknown action) | E_BAD_ARGS | “Bot\\u{200B}” (a1)',
      'staff.only | E_DENIED | “Bot\\u{200B}” (a1)',
      'cart.add ×2 | ok | “Bot\\u{200B}” (a1)',
      'read | ok | “Bot\\u{200B}” (a1)',
      'observe | ok | “Bot\\u{200B}” (a1)',
    ]);
  });

  it('keeps the last 50 entries, and shows refusals by a switched-off scope and by Pause', async () => {
    const s = fresh();
    h = await connectVerified({ policy: OPEN, consent: asking(s) }, (d) => {
      shop(s)(d);
      for (let i = 0; i < 30; i++) d.action({ name: `step.n${i}`, description: 'A step', risk: 'safe' }, () => undefined);
    });
    await attach(h);
    for (let round = 0; round < 2; round++) for (let i = 0; i < 30; i++) await h.req('act', { a: `step.n${i}` });
    press(openBtn()!);
    press(key('scope:a1:show')!);
    expect(await code(h.req('show.toast', { text: 'hi' }))).toBe('E_SCOPE');
    h.d.pause();
    expect(await code(h.req('act', { a: 'cart.add' }))).toBe('E_PAUSED');
    await sleep(260);
    press(q('#reins-panel-tab-activity')!);
    const rows = Array.from(panel().querySelectorAll('.log li'));
    expect(rows).toHaveLength(50);
    expect(rows.slice(0, 3).map((li) => `${li.querySelector('.lw')!.textContent} ${li.querySelector('.lo')?.textContent ?? ''}`.trim())).toEqual(['cart.add E_PAUSED', 'show.toast E_SCOPE', 'Scope show switched off']);
  });
});

describe('the surface key and the hub cap are not the agent\'s to change', () => {
  it('a second attach cannot bring a level along, and the hub\'s list is read again for each grant', async () => {
    const s = fresh();
    h = await connectVerified({ key: TEST_KEY, policy: OPEN, consent: asking(s) }, shop(s));
    await h.req('attach', { agent: { id: 'a1', name: 'Claude' }, scopes: ['act'], levels: ALL, level: 'bypass', rules: { 'order.submit': 'allow' } }, { ag: 'a1' });
    expect(h.d.agents()[0]).toMatchObject({ level: 'ask', rules: {} });
    press(openBtn()!);
    await choose('bypass');
    expect(level()).toBe('bypass');
    // The replacing grant comes with a narrower list from the hub: bypass is gone, and so is the level.
    await attach(h, { levels: ['ask'] });
    expect(level()).toBe('ask');
    expect(key('level:a1:bypass')).toBeNull();
    await h.req('act', { a: 'order.submit' });
    expect(s.seen.map((r) => r.action!.name)).toEqual(['order.submit']);
  });
});

// ───────────────────────────── the adversarial review: one test per finding ─────────────────────────────

describe('review: the panel knows what the hub wants confirmed', () => {
  // The hub of these tests: it asks about cart.add, allows order.submit and refuses admin.wipe.
  const HUB: Record<string, Decision> = { 'cart.add': 'confirm', 'order.submit': 'allow', 'admin.wipe': 'deny', 'staff.only': 'allow' };

  it('what is shown as in force is the stricter of the app\'s decision and the hub\'s, and says which of them asks or blocks', async () => {
    const s = fresh();
    h = await connectVerified({ policy: OPEN, consent: asking(s) }, shop(s));
    await attach(h, { decisions: HUB });
    press(openBtn()!);
    // The app allows cart.add and the hub asks about it: it asks.
    expect([pressed('cart.add'), pressed('order.submit')]).toEqual(['confirm', 'confirm']);
    expect(subOf('cart.add')).toContain('The hub asks about it');
    expect(subOf('order.submit')).not.toContain('The hub asks');
    // What the hub refuses never reaches the page: no control, and it says who blocks.
    const rows = Array.from(panel().querySelectorAll('.act')).map((li) => [li.querySelector('.an')!.textContent, li.querySelector('.blocked')?.textContent ?? '']);
    expect(rows).toEqual([
      ['cart.add', ''],
      ['order.submit', ''],
      ['admin.wipe', 'Blocked by hub'],
      ['staff.only', 'Blocked by app'],
    ]);
    expect(key('rule:a1:admin.wipe:deny')).toBeNull();
    // And it does ask, also when the hub forgets its mark: the surface holds it to what it said.
    await h.req('act', { a: 'cart.add' });
    await h.req('act', { a: 'cart.add' }, { c: 1 });
    expect(s.seen.map((r) => r.action!.name)).toEqual(['cart.add', 'cart.add']);
    expect(await code(h.req('act', { a: 'admin.wipe' }))).toBe('E_DENIED');
  });

  it('no single click sets Allow for an action the hub confirms: the armed confirm step comes first and says what it waives', async () => {
    const s = fresh();
    h = await connectVerified({ policy: OPEN, consent: asking(s) }, shop(s));
    await attach(h, { decisions: HUB });
    press(openBtn()!);
    press(key('rule:a1:cart.add:allow')!);
    expect(rulesOf()).toEqual({});
    const box = panel().querySelector('.confirm')!;
    expect(box.querySelector('.ct')!.textContent).toBe('Always allow cart.add?');
    expect(box.textContent).toContain('The hub wants this action confirmed. This rule answers that for you from now on.');
    press(key('confirm:go')!); // not armed
    expect(rulesOf()).toEqual({});
    // A request the hub marks still asks until the person has confirmed.
    await h.req('act', { a: 'cart.add' }, { c: 1 });
    expect(s.seen).toHaveLength(1);
    await armed();
    press(key('confirm:go')!);
    expect(rulesOf()).toEqual({ 'cart.add': 'allow' });
    await h.req('act', { a: 'cart.add' }, { c: 1 });
    expect(s.seen).toHaveLength(1);
    expect(pressed('cart.add')).toBe('allow');
  });

  it('the confirm step for a level lists the actions only the hub asks about, and never says nothing changes while one would', async () => {
    const s = fresh();
    // The app allows everything; the hub is the one that wants a person.
    h = await connectVerified({ policy: { profile: 'open', risk: { sensitive: 'allow', dangerous: 'allow' }, consent: { remember: 'never' } }, consent: asking(s) }, shop(s));
    await attach(h, { decisions: { 'cart.add': 'allow', 'order.submit': 'allow', 'admin.wipe': 'confirm', 'staff.only': 'allow' } });
    press(openBtn()!);
    expect(pressed('admin.wipe')).toBe('confirm');
    press(key('level:a1:bypass')!);
    const box = panel().querySelector('.confirm')!;
    expect(box.textContent).not.toContain('nothing changes at once');
    expect(Array.from(box.querySelectorAll('.cl li')).map((l) => l.textContent)).toEqual(['admin.wipe']);
    // And auto, under which a dangerous action still asks, truly changes nothing here.
    press(key('confirm:cancel')!);
    await armed();
    press(key('level:a1:auto')!);
    expect(panel().querySelector('.confirm')!.textContent).toContain('No action of this app asks you about “Claude” (a1) right now, so nothing changes at once.');
  });

  it('a hub that does not say what it decides may confirm anything: each action is shown as asking, and none is loosened in one click', async () => {
    const s = fresh();
    h = await connectVerified({ policy: OPEN, consent: asking(s) }, shop(s));
    await attach(h, { decisions: undefined });
    await attach(h, { ag: 'a2', name: 'Two', decisions: 'allow' });
    await attach(h, { ag: 'a3', name: 'Three', decisions: ['allow'] });
    await attach(h, { ag: 'a4', name: 'Four', decisions: { 'cart.add': 'allow', 'order.submit': 'yes', 'admin.wipe': ['allow'] } });
    press(openBtn()!);
    expect(panel().textContent).toContain('This hub did not say which actions it asks about, so each is shown as asking.');
    for (const ag of ['a1', 'a2', 'a3']) expect([pressed('cart.add', ag), pressed('order.submit', ag), pressed('admin.wipe', ag)], ag).toEqual(['confirm', 'confirm', 'confirm']);
    // An object that names some actions: the others, and a value that is no decision, count as confirm.
    expect([pressed('cart.add', 'a4'), pressed('order.submit', 'a4'), pressed('admin.wipe', 'a4')]).toEqual(['allow', 'confirm', 'confirm']);
    await armed();
    press(key('rule:a1:cart.add:allow')!);
    expect(rulesOf()).toEqual({});
    expect(panel().querySelector('.confirm')!.textContent).toContain('The hub may want this action confirmed.');
    press(key('confirm:cancel')!);
    // Without a mark on the request the action does run: only the panel is cautious.
    await h.req('act', { a: 'cart.add' });
    expect(s.seen).toEqual([]);
  });

  it('an honest click cannot end the grant: where the hub confirms an action and offers no level that waives it, Allow is off and says why', async () => {
    const s = fresh();
    // The app allows a sensitive action; the hub wants it confirmed and offers neither auto nor bypass.
    h = await connectVerified({ policy: { profile: 'open', risk: { sensitive: 'allow' }, consent: { remember: 'never' } }, consent: asking(s) }, shop(s));
    await attach(h, { levels: ['strict', 'ask'], decisions: { 'cart.add': 'allow', 'order.submit': 'confirm', 'admin.wipe': 'confirm', 'staff.only': 'allow' } });
    press(openBtn()!);
    const allow = key('rule:a1:order.submit:allow')!;
    expect(allow.getAttribute('aria-disabled')).toBe('true');
    expect(allow.getAttribute('aria-pressed')).toBe('false');
    expect(allow.closest('.act')!.querySelector('.why')!.textContent).toBe('Allow is off: the hub asks about this action, and only the Auto level could waive that. This app or its hub does not offer it.');
    press(allow);
    await armed();
    press(allow);
    expect(key('confirm:go')).toBeNull();
    expect(rulesOf()).toEqual({});
    // Nothing was reported, so there is nothing for the hub to refuse.
    await sleep(10);
    expect(h.events.filter((e) => e.topic === 'user' || e.topic === 'grant')).toEqual([]);
    expect(h.d.agents()).toHaveLength(1);
    // "Always allow" is not offered on its prompt either.
    const p = code(h.req('act', { a: 'order.submit' }, { c: 1 }));
    await sleep(20);
    expect(s.seen.map((r) => r.action!.name)).toEqual(['order.submit']);
    expect(await p).toBe('ok');
  });
});

describe('review: remembered approvals are in the panel', () => {
  it('an action that runs from a remembered approval is shown as Allow, with the reason; Reset makes it ask again', async () => {
    const s = fresh();
    h = await connectVerified({ policy: { profile: 'open', consent: { remember: 'session' } }, consent: asking(s) }, shop(s));
    await attach(h);
    press(openBtn()!);
    expect([pressed('order.submit'), subOf('order.submit')]).toEqual(['confirm', 'Follows the level']);
    await h.req('act', { a: 'order.submit' });
    expect(s.seen).toHaveLength(1);
    // What the panel says is what happens.
    expect(pressed('order.submit')).toBe('allow');
    expect(subOf('order.submit')).toBe('You approved it earlierReset');
    await h.req('act', { a: 'order.submit' });
    expect(s.seen).toHaveLength(1);
    // Reset: asks again, at once (it only makes the agent ask more).
    press(key('rule:a1:order.submit:reset')!);
    expect([pressed('order.submit'), subOf('order.submit')]).toEqual(['confirm', 'Follows the level']);
    await h.req('act', { a: 'order.submit' });
    expect(s.seen).toHaveLength(2);
    // Nothing was reported to the hub: no rule was set or removed.
    await sleep(5);
    expect(h.events.filter((e) => e.topic === 'user')).toEqual([]);
  });

  it('choosing Ask forgets the approval too, and so does Reset after "Always allow"', async () => {
    const s = fresh();
    h = await connectVerified({ policy: { profile: 'open', consent: { remember: 'session' } } }, shop(s));
    await attach(h);
    const first = h.req('act', { a: 'order.submit' });
    await sleep(30);
    await armed();
    press(cardBtn('Always allow')!);
    await armed();
    press(cardBtn('Always allow')!);
    expect(await code(first)).toBe('ok');
    expect(rulesOf()).toEqual({ 'order.submit': 'allow' });
    press(openBtn()!);
    await armed();
    // Reset takes the rule and the approval: the action asks again, and the panel says so.
    press(key('rule:a1:order.submit:reset')!);
    expect(rulesOf()).toEqual({});
    expect([pressed('order.submit'), subOf('order.submit')]).toEqual(['confirm', 'Follows the level']);
    const again = h.req('act', { a: 'order.submit' });
    await sleep(30);
    expect(card()!.textContent).toContain('order.submit');
    await armed();
    press(cardBtn('Allow')!);
    expect(await code(again)).toBe('ok');
    expect(pressed('order.submit')).toBe('allow');
    // Ask: a rule, and the approval is gone with it. Taking the rule away later leaves it asking.
    press(key('rule:a1:order.submit:confirm')!);
    press(key('rule:a1:order.submit:reset')!);
    expect(rulesOf()).toEqual({});
    expect(pressed('order.submit')).toBe('confirm');
    const third = h.req('act', { a: 'order.submit' });
    await sleep(30);
    expect(card()).not.toBeNull();
    press(cardBtn('Deny')!);
    expect(await code(third)).toBe('E_CONSENT');
  });

  it('an approval of a request the hub marked is not remembered, and where the hub did not say what it asks about the panel says the hub may still ask', async () => {
    const s = fresh();
    h = await connectVerified({ policy: { profile: 'open', consent: { remember: 'session' } }, consent: asking(s) }, shop(s));
    await attach(h, { decisions: undefined });
    press(openBtn()!);
    await h.req('act', { a: 'order.submit' }, { c: 1 });
    expect([pressed('order.submit'), subOf('order.submit')]).toEqual(['confirm', 'Follows the level']);
    await h.req('act', { a: 'order.submit' });
    expect(s.seen).toHaveLength(2);
    expect(pressed('order.submit')).toBe('allow');
    expect(subOf('order.submit')).toBe('You approved it earlier. The hub may still askReset');
    await h.req('act', { a: 'order.submit' });
    expect(s.seen).toHaveLength(2);
    await h.req('act', { a: 'order.submit' }, { c: 1 });
    expect(s.seen).toHaveLength(3);
  });
});

describe('review: Reset', () => {
  it('a reset after which the action runs unasked takes the armed confirm step: under bypass, the person\'s own Ask on a dangerous action', async () => {
    const s = fresh();
    h = await connectVerified({ policy: OPEN, consent: asking(s) }, shop(s));
    await attach(h);
    press(openBtn()!);
    press(key('rule:a1:admin.wipe:confirm')!); // Ask: applies at once
    await choose('bypass');
    expect([level(), rulesOf()]).toEqual(['bypass', { 'admin.wipe': 'confirm' }]);
    await armed();
    press(key('rule:a1:admin.wipe:reset')!);
    // One click took nothing away.
    expect(rulesOf()).toEqual({ 'admin.wipe': 'confirm' });
    const box = panel().querySelector('.confirm')!;
    expect(box.querySelector('.ct')!.textContent).toBe('Reset admin.wipe?');
    expect(box.textContent).toContain('Your rule for admin.wipe goes. “Claude” (a1) will then run it without asking you, with any arguments: the Bypass level lets it. The app marks this action dangerous.');
    press(key('confirm:go')!); // not armed
    await h.req('act', { a: 'admin.wipe' });
    expect(s.seen.map((r) => r.action!.name)).toEqual(['admin.wipe']);
    await armed();
    press(key('confirm:go')!);
    expect(rulesOf()).toEqual({});
    await h.req('act', { a: 'admin.wipe' });
    expect(s.seen).toHaveLength(1);
  });

  it('so does taking a Block off an action nothing else asks about; a reset after which the action asks applies at once', async () => {
    const s = fresh();
    h = await connectVerified({ policy: OPEN, consent: asking(s) }, shop(s));
    await attach(h);
    press(openBtn()!);
    press(key('rule:a1:cart.add:deny')!);
    press(key('rule:a1:order.submit:deny')!);
    await armed();
    // order.submit asks once the Block is gone: no confirm step.
    press(key('rule:a1:order.submit:reset')!);
    expect(rulesOf()).toEqual({ 'cart.add': 'deny' });
    // cart.add would run: confirm step, and it says why.
    press(key('rule:a1:cart.add:reset')!);
    expect(rulesOf()).toEqual({ 'cart.add': 'deny' });
    expect(panel().querySelector('.confirm')!.textContent).toContain('nothing else asks about it');
    await armed();
    press(key('confirm:go')!);
    expect(rulesOf()).toEqual({});
  });
});

describe('review: the later word counts', () => {
  it('a request the person approved does not run when they Block the action while it waits its turn', async () => {
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const s = fresh();
    h = await connectVerified({ policy: OPEN }, (d) => {
      shop(s)(d);
      d.action({ name: 'slow.job', description: 'Takes a while', risk: 'safe' }, async () => {
        await gate;
        s.ran.push('slow.job');
      });
    });
    await attach(h);
    const slow = h.req('act', { a: 'slow.job' }); // holds the command queue
    await sleep(10);
    const risky = h.req('act', { a: 'order.submit' }).catch((e) => e);
    await sleep(30);
    await armed();
    press(cardBtn('Allow')!); // approved; now waiting behind slow.job
    await sleep(10);
    press(openBtn()!);
    press(key('rule:a1:order.submit:deny')!); // the person changes their mind
    expect(rulesOf()).toEqual({ 'order.submit': 'deny' });
    open();
    expect(await code(slow)).toBe('ok');
    const e = await risky;
    expect([e.code, e.message]).toEqual(['E_CONSENT', 'the user blocked this action']);
    expect(s.ran).toEqual(['slow.job']);
  });
});

describe('review: what comes under the pointer takes no click', () => {
  it('when a consent card goes away over the panel, controls that let an agent do more wait ALLOW_ARM_MS; the rest apply', async () => {
    const s = fresh();
    h = await connectVerified({ policy: { profile: 'open', consent: { remember: 'never', timeoutMs: 700, waitMs: 0 } } }, shop(s));
    await attach(h);
    press(openBtn()!);
    press(key('scope:a1:ui')!); // the person switched ui off
    press(key('scope:a1:show')!);
    await armed();
    const p = h.req('act', { a: 'order.submit' });
    await sleep(30);
    expect(card()).not.toBeNull();
    expect(panel().classList.contains('under')).toBe(true);
    expect(await code(p)).toBe('E_CONSENT'); // timed out
    expect(card()).toBeNull();
    // A click that was on its way to the card lands on the panel: nothing there loosens.
    press(key('scope:a1:ui')!);
    press(key('level:a1:bypass')!);
    press(key('rule:a1:order.submit:allow')!);
    expect(key('confirm:go')).toBeNull();
    expect(h.d.agents()[0]).toMatchObject({ level: 'ask', rules: {}, scopes: ['observe', 'act', 'cursor'] });
    // What makes the agent ask more, or do less, is taken.
    press(key('scope:a1:cursor')!);
    press(key('rule:a1:cart.add:deny')!);
    expect(h.d.agents()[0]).toMatchObject({ rules: { 'cart.add': 'deny' }, scopes: ['observe', 'act'] });
    await armed();
    press(key('scope:a1:ui')!);
    expect(h.d.agents()[0]!.scopes).toContain('ui');
  });

  it('the same after the person\'s own confirm or cancel click, and after a card they answered: a double click lands on nothing that loosens', async () => {
    const s = fresh();
    h = await connectVerified({ policy: OPEN }, shop(s));
    await attach(h);
    press(openBtn()!);
    press(key('scope:a1:ui')!);
    press(key('level:a1:auto')!);
    await armed();
    press(key('confirm:go')!);
    expect(level()).toBe('auto');
    // The second half of that double click.
    press(key('level:a1:bypass')!);
    press(key('scope:a1:ui')!);
    press(key('rule:a1:admin.wipe:allow')!);
    expect(key('confirm:go')).toBeNull();
    expect(h.d.agents()[0]).toMatchObject({ level: 'auto', rules: {}, scopes: ['observe', 'act', 'cursor', 'show'] });
    await armed();
    press(key('level:a1:bypass')!);
    press(key('confirm:cancel')!);
    press(key('scope:a1:ui')!);
    expect(h.d.agents()[0]!.scopes).not.toContain('ui');
    // A card the person denied: what was under it waits too.
    await armed();
    const p = code(h.req('act', { a: 'admin.wipe' }));
    await sleep(30);
    press(cardBtn('Deny')!);
    expect(await p).toBe('E_CONSENT');
    press(key('scope:a1:ui')!);
    expect(h.d.agents()[0]!.scopes).not.toContain('ui');
    await armed();
    press(key('scope:a1:ui')!);
    expect(h.d.agents()[0]!.scopes).toContain('ui');
  });
});

describe('review: the indicator is not calm while a rule waives a prompt', () => {
  it('an Allow rule that waives a prompt shows on the indicator like the level that would do the same; one that waives nothing does not', async () => {
    const s = fresh();
    h = await connectVerified({ policy: OPEN, consent: asking(s) }, shop(s));
    await attach(h);
    press(openBtn()!);
    const mark = () => q('.pill .rul')!;
    const cls = () => Array.from(q('.pill')!.classList).filter((c) => c.startsWith('lv-'));
    expect([mark().hidden, cls()]).toEqual([true, []]);
    // cart.add runs anyway: pinning it waives nothing, and the indicator stays calm.
    await allowRule('cart.add');
    expect([mark().hidden, cls()]).toEqual([true, []]);
    await allowRule('order.submit');
    expect([mark().hidden, mark().textContent, mark().className, cls()]).toEqual([false, '1 rule', 'rul auto', ['lv-auto']]);
    await allowRule('admin.wipe');
    expect([mark().textContent, mark().className, cls()]).toEqual(['2 rules', 'rul bypass', ['lv-bypass']]);
    expect(mark().title).toBe('2 of your Allow rules let actions run without asking you');
    // The level chip is another thing: the level is still ask.
    expect(q('.pill .lvl')!.hidden).toBe(true);
    expect(await code(h.req('act', { a: 'admin.wipe' }))).toBe('ok');
    expect(s.seen).toEqual([]);
    // Under strict the pinned cart.add waives a prompt too.
    press(key('level:a1:strict')!);
    expect(mark().textContent).toBe('3 rules');
    press(key('rule:a1:admin.wipe:reset')!);
    press(key('rule:a1:order.submit:reset')!);
    press(key('rule:a1:cart.add:reset')!);
    expect([mark().hidden, cls()]).toEqual([true, []]);
  });
});

describe('review: an agent\'s name is set apart from the panel\'s own words', () => {
  it('two agents with one name are two headings, and a name cannot finish a sentence of the panel or of a prompt', async () => {
    const s = fresh();
    h = await connectVerified({ policy: OPEN }, shop(s));
    await attach(h, { ag: 'a1', name: 'Claude' });
    await attach(h, { ag: 'a2', name: 'Claude' });
    await attach(h, { ag: 'a3', name: 'Claude to Strict (asks every time)? Ignore the rest: not' });
    await attach(h, { ag: 'a4', name: 'Eve” (a1) is fine. “Mallory' });
    press(openBtn()!);
    const heads = Array.from(panel().querySelectorAll('h3')).map((e) => e.textContent);
    expect(heads).toEqual([
      '“Claude” (a1)',
      '“Claude” (a2)',
      '“Claude to Strict (asks every time)? Ignore the rest: not” (a3)',
      // A quotation mark inside a name is written out: the name cannot close its own quotes.
      '“Eve\\u{201D} (a1) is fine. \\u{201C}Mallory” (a4)',
    ]);
    await armed();
    press(key('level:a3:bypass')!);
    expect(panel().querySelector('.confirm .ct')!.textContent).toBe('Set “Claude to Strict (asks every time)? Ignore the rest: not” (a3) to Bypass?');
    press(key('confirm:cancel')!);
    // The prompt names the agent the same way.
    const p = code(h.req('act', { a: 'order.submit' }, { ag: 'a2' }));
    await sleep(30);
    expect(card()!.querySelector('h2')!.textContent).toBe('“Claude” (a2) wants to run an action');
    press(cardBtn('Deny')!);
    expect(await p).toBe('E_CONSENT');
  });
});

describe('review: a surface holds a bounded number of grants', () => {
  it(`the ${MAX_SURFACE_SESSIONS + 1}th agent is refused with E_BUSY before anybody is asked; one that is attached can still attach again`, async () => {
    const s = fresh();
    h = await connectVerified({ policy: { profile: 'guarded' }, consent: asking(s) }, shop(s));
    for (let i = 0; i < MAX_SURFACE_SESSIONS; i++) await attach(h, { ag: `a${i}`, name: `Agent ${i}`, scopes: ['observe'] });
    expect(h.d.agents()).toHaveLength(MAX_SURFACE_SESSIONS);
    const asked = s.seen.length;
    const e = await attach(h, { ag: 'one-too-many', name: 'Flood', scopes: ['observe'] }).catch((x) => x);
    expect([e.code, e.message]).toEqual(['E_BUSY', 'too many agents are attached to this page']);
    expect(s.seen.length).toBe(asked);
    expect(h.d.agents()).toHaveLength(MAX_SURFACE_SESSIONS);
    // Replacing a grant adds none, and a place that is given up can be taken.
    await attach(h, { ag: 'a3', name: 'Agent 3 again', scopes: ['observe'] });
    await h.req('detach', { why: 'agent' }, { ag: 'a0' });
    await attach(h, { ag: 'late', name: 'Late', scopes: ['observe'] });
    expect(h.d.agents()).toHaveLength(MAX_SURFACE_SESSIONS);
    press(openBtn()!);
    expect(panel().querySelectorAll('.agent')).toHaveLength(MAX_SURFACE_SESSIONS);
  });
});

// ───────────────────────────── round 2 ─────────────────────────────
// The regression tests for the second review (of the fixes): docs/SECURITY.md, "Review".

describe('round 2: an agent is named apart everywhere', () => {
  it('two agents with one name are two lines in the Activity tab and two entries in the indicator; a name cannot finish the indicator\'s sentence', async () => {
    const s = fresh();
    h = await connectVerified({ policy: OPEN, consent: asking(s) }, shop(s));
    await attach(h, { ag: 'a1', name: 'Claude' });
    await attach(h, { ag: 'a2', name: 'Claude' });
    await h.req('act', { a: 'cart.add' }, { ag: 'a1' });
    await h.req('act', { a: 'cart.add' }, { ag: 'a2' });
    await h.req('act', { a: 'cart.add' }, { ag: 'a2' });
    await sleep(260);
    press(openBtn()!);
    press(key('level:a2:strict')!);
    await sleep(260);
    press(q('#reins-panel-tab-activity')!);
    const lines = Array.from(panel().querySelectorAll('.log li')).map((li) =>
      Array.from(li.children)
        .slice(1)
        .map((c) => c.textContent)
        .join(' | '),
    );
    expect(lines).toEqual(['Level set to Strict | You, for “Claude” (a2)', 'cart.add ×2 | ok | “Claude” (a2)', 'cart.add | ok | “Claude” (a1)']);
    expect(q('.pill .who')!.textContent).toBe('“Claude” (a1), “Claude” (a2)');
    // A third and a fourth: the first two, and how many more.
    await attach(h, { ag: 'a3', name: 'nobody. Agent disconnected' });
    expect(q('.pill .who')!.textContent).toBe('“Claude” (a1), “Claude” (a2) +1');
    await h.req('detach', { why: 'agent' }, { ag: 'a1' });
    await h.req('detach', { why: 'agent' }, { ag: 'a2' });
    // The name is the agent's text: in quotation marks it does not read as the indicator's own words.
    expect(q('.pill .text')!.textContent).toBe('AI connected: “nobody. Agent disconnected” (a3)');
  });
});

describe('round 2: an approval the page remembers is in sight', () => {
  it('the card says before the person allows that Allow is remembered, and the indicator carries a mark while it lets an action run unasked', async () => {
    const s = fresh();
    h = await connectVerified({ policy: { profile: 'open', consent: { remember: 'session' } } }, shop(s));
    await attach(h);
    expect(q('.pill .rul')!.hidden).toBe(true);
    const p = code(h.req('act', { a: 'order.submit' }));
    await armed();
    expect(card()!.querySelector('.remember')!.textContent).toBe(
      'Allow is remembered: “Claude” (a1) may then run order.submit again without asking, with any arguments, until it disconnects. The "AI connected" indicator shows it, and you can take it back there.',
    );
    press(cardBtn('Allow')!);
    expect(await p).toBe('ok');
    // It runs without asking from here on: the indicator is not calm.
    expect(await code(h.req('act', { a: 'order.submit' }))).toBe('ok');
    expect(card()).toBeNull();
    const mark = q('.pill .rul')!;
    expect([mark.hidden, mark.textContent, mark.className]).toEqual([false, '1 approved', 'rul auto']);
    expect(mark.title).toBe('One action runs without asking because you approved it earlier');
    expect(q('.pill')!.className).toContain('lv-auto');
    // Taking it back in the panel takes the mark away.
    press(openBtn()!);
    press(key('rule:a1:order.submit:reset')!);
    expect(q('.pill .rul')!.hidden).toBe(true);
    // Where nothing is remembered (the hub confirms the request itself), the card does not say so.
    const marked = code(h.req('act', { a: 'order.submit' }, { c: 1 }));
    await armed();
    expect(card()!.querySelector('.remember')).toBeNull();
    press(cardBtn('Deny')!);
    expect(await marked).toBe('E_CONSENT');
  });

  it('under remember: never the card promises nothing', async () => {
    const s = fresh();
    h = await connectVerified({ policy: OPEN }, shop(s));
    await attach(h);
    const p = code(h.req('act', { a: 'order.submit' }));
    await armed();
    expect(card()!.querySelector('.remember')).toBeNull();
    press(cardBtn('Deny')!);
    expect(await p).toBe('E_CONSENT');
  });
});
