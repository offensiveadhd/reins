// @vitest-environment happy-dom
// SPEC section 12 in protocol 0.2: "Requests that wait", "Offers at attach", "After a refusal",
// a rule for a time, the rate cap and "Attention", and the time a prompt has ("A request's
// time runs from when it arrived"). The reference driver in happy-dom, driven by a hub played
// with hand-built frames that speaks 0.2 and says so for each agent (`v` in `attach`).
//
// The overlay lives in the driver's closed shadow root; these tests reach it through
// `shadowOf`, a test hook of the reference driver, and play the person with events they mark
// trusted, which no page script can do in a browser.
import { afterEach, describe, expect, it } from 'vitest';
import type { ConsentRequest, Driver } from '@reins/driver';
import { shadowOf } from '../packages/driver/src/overlay.js';
import { connectSurface } from './lib/surface-hub.js';
import type { HubSide } from './lib/surface-hub.js';

let h: HubSide | undefined;
afterEach(() => {
  h?.d.disconnect();
  h = undefined;
  document.body.replaceChildren();
});

const ALL_LEVELS = ['strict', 'ask', 'auto', 'bypass'];
const ARM_MS = 500;
const TICKET = /^[A-Za-z0-9_-]{16,32}$/;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const armed = () => sleep(ARM_MS + 60);
const root = (): ShadowRoot => shadowOf(Array.from(document.querySelectorAll('*')).find((e) => shadowOf(e) !== undefined)!)!;
const q = (sel: string) => root().querySelector(sel) as HTMLElement | null;
const all = (sel: string) => Array.from(root().querySelectorAll<HTMLElement>(sel));
const key = (k: string) => all('[data-k]').find((e) => e.getAttribute('data-k') === k) ?? null;
function person<E extends Event>(ev: E): E {
  Object.defineProperty(ev, 'isTrusted', { value: true });
  return ev;
}
const press = (el: Element): void => void el.dispatchEvent(person(new MouseEvent('click', { bubbles: true })));
const card = () => q('.card');
const cardBtn = (text: string) => Array.from(card()?.querySelectorAll('button') ?? []).find((b) => b.textContent === text && !b.hidden) as HTMLElement | undefined;
/** Wait for a prompt to be up, at most 3 s. */
const up = async (): Promise<void> => {
  for (let i = 0; i < 150 && !card(); i++) await sleep(20);
};
const waitingIds = () =>
  all('[data-k]')
    .map((e) => /^wait:(\d+):discard$/.exec(e.getAttribute('data-k') ?? '')?.[1])
    .filter((x): x is string => x !== undefined);
const openPanel = (): void => {
  if (q('.panel')!.hidden) press(q('.pill .open')!);
};

const ran: string[] = [];
function shop(d: Driver): void {
  ran.length = 0;
  for (const [name, risk] of [
    ['cart.add', 'safe'],
    ['order.submit', 'sensitive'],
    ['pay.send', 'sensitive'],
    ['admin.wipe', 'dangerous'],
  ] as const) {
    d.action({ name, description: `Do ${name}`, risk, params: { type: 'object', properties: { n: { type: 'integer' } } } }, () => void ran.push(name));
  }
}
const OPEN = { profile: 'open', consent: { remember: 'never' } } as const;

interface AttachOptions {
  ag?: string;
  name?: string;
  scopes?: string[];
  levels?: string[];
  cred?: string;
  tk?: string;
  v?: string | null;
}
/** The frame a 0.2 hub sends for an attach: its levels and decisions, the credential id, and the agent's version. */
function attachFrame(hub: HubSide, o: AttachOptions = {}): Promise<any> {
  const ag = o.ag ?? 'a1';
  const p: Record<string, unknown> = {
    agent: { id: ag, name: o.name ?? 'Claude' },
    scopes: o.scopes ?? ['observe', 'act', 'ui', 'cursor', 'show', 'chat'],
    levels: o.levels ?? ALL_LEVELS,
    decisions: Object.fromEntries(hub.d.manifest.actions.map((a) => [a.name, 'allow'])),
    cred: o.cred ?? `cred-${ag}`,
    chatRelay: 'person',
  };
  if (o.tk !== undefined) p.tk = o.tk;
  if (o.v !== null) p.v = o.v ?? '0.2';
  return hub.send('attach', p, { ag });
}
const attach = async (hub: HubSide, o: AttachOptions = {}) => {
  const r = await attachFrame(hub, o);
  if (!r.ok) throw new Error(`attach: ${r.e.code}`);
  return r.r;
};
/** A request's answer as the hub sees it: 'ok' or the error's code, with the error's data. */
const answer = async (p: Promise<any>): Promise<{ code: string; data?: any }> => {
  const r = await p;
  return r.ok ? { code: 'ok' } : { code: r.e.code, ...(r.e.data !== undefined && { data: r.e.data }) };
};
const act = (a: string, args: object = {}, o: { ag?: string; tk?: string } = {}) => answer(h!.send('act', { a, args, ...(o.tk !== undefined && { tk: o.tk }) }, { ag: o.ag ?? 'a1' }));
const userEvents = (kind: string) => h!.frames.filter((f) => f.t === 'evt' && f.topic === 'user' && f.d.kind === kind).map((f) => ({ ag: f.ag, ...f.d }));
/** Put a request off with "Later" and return what the agent was told. */
async function putOff(a: string, args: object = {}, ag = 'a1') {
  const p = act(a, args, { ag });
  await up();
  press(cardBtn('Later')!);
  return p;
}
/** Open the reviewed card of the first waiting request and approve it. */
async function approveFirst(): Promise<void> {
  openPanel();
  press(key(`wait:${waitingIds()[0]}:review`)!);
  await up();
  await armed();
  press(cardBtn('Allow')!);
  await sleep(100);
}

describe('SPEC 12: a prompt does not outlast the request it stands for', () => {
  it('CT-1 a request\'s time runs from when it reached the surface: a prompt that waits its turn ends with the one before it and is never shown', async () => {
    h = await connectSurface({ policy: { profile: 'guarded', consent: { timeoutMs: 600, waitMs: 0 } } }, shop);
    const t0 = Date.now();
    const one = answer(attachFrame(h));
    const two = answer(attachFrame(h, { ag: 'a2', name: 'Second' }));
    await up();
    expect(card()!.textContent).toContain('“Claude” (a1) wants to control this page');
    expect(card()!.textContent).toContain('1 more waiting');
    const [r1, r2] = await Promise.all([one, two]);
    expect([r1.code, r2.code]).toEqual(['E_CONSENT', 'E_CONSENT']);
    // Both about 600 ms after they arrived, not 600 ms and 1200 ms.
    expect(Date.now() - t0).toBeLessThan(1100);
    expect(card()).toBeNull();
    expect(h.d.agents()).toHaveLength(0);
  });

  it('CT-2 a prompt waits no longer than the hub: the shorter of consent.timeoutMs and the consentTimeoutMs of welcome', async () => {
    // The played hub announces 60 s; the app allows its prompts ten minutes.
    h = await connectSurface({ policy: { ...OPEN, consent: { remember: 'never', timeoutMs: 600_000, waitMs: 0 } } }, shop);
    await attach(h);
    const p = act('order.submit');
    await up();
    expect(q('.timer')!.textContent).toMatch(/^Denies automatically in (60|59) s$/);
    press(cardBtn('Deny')!);
    expect((await p).code).toBe('E_CONSENT');
  });

  it('CT-3 detach withdraws a request the app\'s own consent handler is still asking about: a yes afterwards attaches nobody', async () => {
    let yes: (v: boolean) => void = () => {};
    const asked: ConsentRequest[] = [];
    h = await connectSurface({ policy: 'guarded', consent: (r) => (asked.push(r), new Promise<boolean>((res) => (yes = res))) }, shop);
    const p = answer(attachFrame(h));
    await sleep(60);
    expect(asked).toHaveLength(1);
    expect(await h.code('detach', { why: 'hub' })).toBe('ok');
    expect((await p).code).toBe('E_CONSENT');
    yes(true);
    await sleep(60);
    expect(h.d.agents()).toHaveLength(0);
  });
});

describe('SPEC 12: requests that wait', () => {
  it('WT-1 a prompt the person put off with Later, and one nobody answered, join the waiting list: E_WAITING with a ticket and the time it waits in data, nothing ran, and the indicator and the panel say that it waits without its arguments', async () => {
    h = await connectSurface({ policy: { ...OPEN, consent: { remember: 'never', timeoutMs: 900 } } }, shop);
    await attach(h);
    const first = await putOff('order.submit', { n: 4711 });
    expect(first.code).toBe('E_WAITING');
    expect(first.data.tk).toMatch(TICKET);
    expect(first.data.ms).toBeGreaterThan(590_000);
    expect(first.data.ms).toBeLessThanOrEqual(600_000);
    // Nobody answers the next one (after the cool-off): it joins too, inside the prompt's time.
    await sleep(2100);
    const second = await act('pay.send', { n: 2 });
    expect(second.code).toBe('E_WAITING');
    expect(second.data.tk).not.toBe(first.data.tk);
    expect(ran).toEqual([]);
    expect(q('.pill .wt')!.textContent).toBe('2 waiting');
    openPanel();
    const list = q('.panel .waiting')!;
    expect(list.textContent).toContain('“Claude” (a1)');
    expect(list.textContent).toContain('order.submit');
    expect(list.textContent).toContain('pay.send');
    // No arguments in the list or the activity, and the ticket is nowhere in the overlay.
    press(q('#reins-panel-tab-activity')!);
    expect(q('.panel .log .lo.wait')!.textContent).toBe('waiting');
    expect(root().textContent).not.toContain('4711');
    expect(root().innerHTML).not.toContain(first.data.tk);
  }, 15_000);

  it('WT-2 the same request from the same agent shows no second prompt and gets the same ticket and the time left; other arguments are another request', async () => {
    h = await connectSurface({ policy: OPEN }, shop);
    await attach(h);
    const first = await putOff('pay.send', { n: 1 });
    const again = await act('pay.send', { n: 1 });
    expect([again.code, again.data.tk]).toEqual(['E_WAITING', first.data.tk]);
    expect(again.data.ms).toBeLessThanOrEqual(first.data.ms);
    expect(card()).toBeNull();
    expect(q('.pill .wt')!.textContent).toBe('1 waiting');
    // Another argument is another request: it is put to the person (once the cool-off is over).
    await sleep(2100);
    const other = act('pay.send', { n: 2 });
    await up();
    expect(card()!.textContent).toContain('"n": 2');
    press(cardBtn('Deny')!);
    expect((await other).code).toBe('E_CONSENT');
  }, 15_000);

  it('WT-3 the list is bounded: an entry ends by the clock with the answer expired, and where a request cannot wait its prompt has no Later and ends as E_CONSENT', async () => {
    h = await connectSurface({ policy: { ...OPEN, consent: { remember: 'never', timeoutMs: 300, waitMs: 700 } } }, shop);
    await attach(h);
    const first = await act('order.submit', { n: 1 });
    expect(first.code).toBe('E_WAITING');
    expect(first.data.ms).toBeLessThanOrEqual(700);
    await sleep(800);
    // Past its time: gone when anything looks, and the agent is told.
    await h.ok('observe', {});
    await sleep(60);
    expect(userEvents('answer')).toEqual([{ ag: 'a1', kind: 'answer', tk: first.data.tk, answer: 'expired', a: 'order.submit' }]);
    expect(q('.pill .wt')!.hidden).toBe(true);
    h.d.disconnect();
    // An agent whose own link speaks 0.1 could never come back with a ticket: no Later, and E_CONSENT.
    h = await connectSurface({ policy: { ...OPEN, consent: { remember: 'never', timeoutMs: 300 } } }, shop);
    await attach(h, { v: '0.1' });
    const p = act('order.submit', { n: 1 });
    await up();
    expect(cardBtn('Later')).toBeUndefined();
    expect(q('.timer')!.textContent).toMatch(/^Denies automatically in/);
    expect((await p).code).toBe('E_CONSENT');
  });

  it('WT-4 Review opens the prompt again as it was asked; Allow tells the agent with evt user answer allow and the person that the agent is told; Deny and Discard tell it deny', async () => {
    h = await connectSurface({ policy: OPEN }, shop);
    await attach(h);
    const one = await putOff('order.submit', { n: 7 });
    await sleep(2100);
    const two = await putOff('pay.send', { n: 8 });
    openPanel();
    const [a, b] = waitingIds();
    press(key(`wait:${a}:review`)!);
    await up();
    expect(card()!.textContent).toContain('“Claude” (a1) wants to run an action');
    expect(card()!.textContent).toContain('"n": 7');
    expect(card()!.querySelector('.sub')!.textContent).toMatch(/asked at \d\d:\d\d$/);
    // Every rule of a prompt: Allow is not armed yet.
    press(cardBtn('Allow')!);
    expect(card()).not.toBeNull();
    await armed();
    press(cardBtn('Allow')!);
    await sleep(100);
    expect(ran).toEqual([]);
    expect(userEvents('answer')).toEqual([{ ag: 'a1', kind: 'answer', tk: one.data.tk, answer: 'allow', a: 'order.submit' }]);
    expect(q('.follow')!.textContent).toMatch(/^Approved\. “Claude” \(a1\) is told\. order\.submit runs when it asks again, before \d\d:\d\d\./);
    expect(q('.panel .waiting')!.textContent).toContain('You approved this.');
    // Discard refuses the other without a prompt.
    press(key(`wait:${b}:discard`)!);
    await sleep(100);
    expect(userEvents('answer')[1]).toEqual({ ag: 'a1', kind: 'answer', tk: two.data.tk, answer: 'deny', a: 'pay.send' });
    expect(card()).toBeNull();
    expect(h.d.agents()).toHaveLength(1);
  }, 15_000);

  it('WT-5 an approved request goes ahead on its ticket once: the same agent session, the same action and arguments; the approval is then used up, and a Block set meanwhile wins', async () => {
    h = await connectSurface({ policy: OPEN }, shop);
    await attach(h);
    const { data } = await putOff('order.submit', { n: 7 });
    await approveFirst();
    // Without its ticket the request still waits, approved: the same ticket once more.
    const bare = await act('order.submit', { n: 7 });
    expect([bare.code, bare.data.tk]).toEqual(['E_WAITING', data.tk]);
    expect((await act('order.submit', { n: 7 }, { tk: data.tk })).code).toBe('ok');
    expect(ran).toEqual(['order.submit']);
    expect(card()).toBeNull();
    // Used up: the same request with the same ticket is put to the person again.
    await sleep(2100);
    const reuse = act('order.submit', { n: 7 }, { tk: data.tk });
    await up();
    expect(card()).not.toBeNull();
    press(cardBtn('Later')!);
    const again = await reuse;
    expect(again.code).toBe('E_WAITING');
    expect(again.data.tk).not.toBe(data.tk);
    // An approval outranks nothing the person says later.
    await approveFirst();
    press(key('rule:a1:order.submit:deny')!);
    expect((await act('order.submit', { n: 7 }, { tk: again.data.tk })).code).toBe('E_CONSENT');
    expect(ran).toEqual(['order.submit']);
  }, 20_000);

  it('WT-6 a ticket that is unknown, another agent\'s, or for other arguments names nothing: the request is handled as if it carried none', async () => {
    h = await connectSurface({ policy: OPEN }, shop);
    await attach(h);
    await attach(h, { ag: 'a2', name: 'Other' });
    const { data } = await putOff('order.submit', { n: 1 });
    await approveFirst();
    // Another agent, the same action and arguments, that ticket: it is asked about.
    const theft = act('order.submit', { n: 1 }, { ag: 'a2', tk: data.tk });
    await up();
    expect(card()!.textContent).toContain('“Other” (a2) wants to run an action');
    press(cardBtn('Deny')!);
    expect((await theft).code).toBe('E_CONSENT');
    // The owner with other arguments: asked about as well (after its own cool-off is over).
    await sleep(2100);
    const other = act('order.submit', { n: 2 }, { tk: data.tk });
    await up();
    expect(card()!.textContent).toContain('"n": 2');
    press(cardBtn('Deny')!);
    expect((await other).code).toBe('E_CONSENT');
    // Tickets that are none: the owner's own request still waits, approved.
    for (const tk of ['AAAAAAAAAAAAAAAAAAAAAA', 'not a ticket', 42, '']) {
      const r = await answer(h.send('act', { a: 'order.submit', args: { n: 1 }, tk }));
      expect([r.code, r.data?.tk]).toEqual(['E_WAITING', data.tk]);
    }
    expect(ran).toEqual([]);
    expect((await act('order.submit', { n: 1 }, { tk: data.tk })).code).toBe('ok');
    expect(ran).toEqual(['order.submit']);
  }, 20_000);

  it('WT-7 a request to connect waits too: with nobody attached the indicator says that an agent is waiting to connect, and the approved ticket attaches the same credential without a prompt', async () => {
    h = await connectSurface({ policy: { profile: 'guarded', consent: { timeoutMs: 1500 } } }, shop);
    const first = await answer(attachFrame(h));
    expect(first.code).toBe('E_WAITING');
    expect(first.data.tk).toMatch(TICKET);
    expect(h.d.agents()).toHaveLength(0);
    const pill = q('.pill')!;
    expect(pill.hidden).toBe(false);
    expect(pill.textContent).toContain('An AI agent is waiting to connect');
    expect(pill.textContent).not.toContain('AI connected');
    expect(q('.pill .wt')!.textContent).toBe('1 waiting');
    const again = await answer(attachFrame(h));
    expect([again.code, again.data.tk]).toEqual(['E_WAITING', first.data.tk]);
    expect(card()).toBeNull();
    press(q('.pill .open')!);
    expect(q('.panel .waiting')!.textContent).toContain('wants to connect');
    press(key(`wait:${waitingIds()[0]}:review`)!);
    await up();
    expect(card()!.textContent).toContain('“Claude” (a1) wants to control this page');
    await armed();
    press(cardBtn('Allow')!);
    await sleep(100);
    // No `a` for a request to connect, and nobody is attached yet.
    expect(userEvents('answer')).toEqual([{ ag: 'a1', kind: 'answer', tk: first.data.tk, answer: 'allow' }]);
    expect(h.d.agents()).toHaveLength(0);
    // The same session id with another credential is another agent: it is asked about.
    const wrong = answer(attachFrame(h, { cred: 'cred-other', tk: first.data.tk }));
    await up();
    press(cardBtn('Deny')!);
    expect((await wrong).code).toBe('E_CONSENT');
    await sleep(2100);
    const got = await attach(h, { tk: first.data.tk });
    expect(got.scopes).toContain('act');
    expect(card()).toBeNull();
    expect(q('.pill')!.textContent).toContain('AI connected: “Claude” (a1)');
    // The hub drops what waits for an agent with detach.
    await sleep(100);
    const late = await answer(attachFrame(h, { ag: 'a5', name: 'Late' }));
    expect(late.code).toBe('E_WAITING');
    expect(q('.pill .wt')!.textContent).toBe('1 waiting');
    await h.ok('detach', { why: 'hub' }, { ag: 'a5' });
    expect(q('.pill .wt')!.hidden).toBe(true);
  }, 20_000);

  it('WT-8 not answered is not refused: Later moves the cool-off as a timeout does and revokes nothing; and there is no list on a hub that speaks 0.1, with an app\'s own consent handler, without the panel or with consent.waitMs 0', async () => {
    h = await connectSurface({ policy: OPEN }, shop);
    await attach(h);
    expect((await putOff('order.submit', { n: 1 })).code).toBe('E_WAITING');
    expect((await act('order.submit', { n: 2 })).code).toBe('E_RATE');
    await sleep(2100);
    expect((await putOff('order.submit', { n: 2 })).code).toBe('E_WAITING');
    expect((await act('order.submit', { n: 3 })).code).toBe('E_RATE');
    expect(h.d.agents()).toHaveLength(1);
    h.d.disconnect();
    const quick = { remember: 'never', timeoutMs: 250 } as const;
    const cases: Array<[Record<string, unknown>, string[] | undefined]> = [
      [{ policy: { ...OPEN, consent: quick } }, ['0.1']],
      [{ policy: { ...OPEN, consent: { ...quick, waitMs: 0 } } }, undefined],
      [{ policy: { ...OPEN, consent: quick, human: { panel: false } } }, undefined],
      [{ policy: { ...OPEN, consent: quick }, consent: () => new Promise<boolean>(() => {}) }, undefined],
    ];
    for (const [opts, versions] of cases) {
      h = await connectSurface(opts as never, shop, versions);
      await attach(h, { scopes: ['observe', 'act'] });
      const p = act('order.submit', { n: 1 });
      await sleep(80);
      expect(cardBtn('Later')).toBeUndefined();
      expect((await p).code).toBe('E_CONSENT');
      h.d.disconnect();
    }
    h = undefined;
  }, 20_000);
});

describe('SPEC 12: offers at attach', () => {
  const OFFER = { profile: 'guarded', human: { offer: ['order.submit', 'pay.send', 'cart.add', 'admin.wipe'] } } as const;

  it('OF-1 the attach prompt offers the actions the policy names, each unticked, only where the rule allow could be set in the panel; what the person tightened before is left out and the prompt says so', async () => {
    h = await connectSurface({ policy: OFFER }, shop);
    const p = attachFrame(h);
    await up();
    const boxes = all('.card .offer');
    // cart.add runs anyway and guarded denies dangerous actions: neither is offered.
    expect(boxes.map((b) => [b.getAttribute('data-k'), b.getAttribute('role'), b.getAttribute('aria-checked')])).toEqual([
      ['offer:order.submit', 'checkbox', 'false'],
      ['offer:pay.send', 'checkbox', 'false'],
    ]);
    await armed();
    press(cardBtn('Allow')!);
    await p;
    await sleep(60);
    expect(h.d.agents()[0]!.rules).toEqual({});
    // The person blocks one action; the same agent (the same credential) comes back.
    openPanel();
    press(key('rule:a1:order.submit:deny')!);
    await h.ok('detach', { why: 'agent' });
    const back = attachFrame(h, { ag: 'a7', cred: 'cred-a1' });
    await up();
    expect(all('.card .offer').map((b) => b.getAttribute('data-k'))).toEqual(['offer:pay.send']);
    expect(card()!.querySelector('.held-offers')!.textContent).toBe('Not offered here, because what you set before stays: order.submit.');
    press(cardBtn('Deny')!);
    await back;
    h.d.disconnect();
    // Where the hub offers no level that would waive the prompt, nothing is offered.
    h = await connectSurface({ policy: OFFER }, shop);
    const none = attachFrame(h, { levels: ['strict', 'ask'] });
    await up();
    expect(all('.card .offer')).toHaveLength(0);
    press(cardBtn('Deny')!);
    await none;
  });

  it('OF-2 a tick alone changes nothing: with a box ticked Allow opens a second step that names exactly the ticked actions, and only its button, armed anew, grants', async () => {
    h = await connectSurface({ policy: OFFER }, shop);
    const p = attachFrame(h);
    await up();
    // A tick is taken like a press on Allow: not on a card that has only just appeared, and never from script.
    press(key('offer:order.submit')!);
    expect(key('offer:order.submit')!.getAttribute('aria-checked')).toBe('false');
    await armed();
    key('offer:order.submit')!.click();
    expect(key('offer:order.submit')!.getAttribute('aria-checked')).toBe('false');
    press(key('offer:order.submit')!);
    expect(key('offer:order.submit')!.getAttribute('aria-checked')).toBe('true');
    press(cardBtn('Allow')!);
    expect(h.d.agents()).toHaveLength(0);
    expect(q('.card .always')!.textContent).toBe('Allow “Claude” (a1) to connect, and to run this action without asking you, with any arguments, until this agent disconnects?order.submitYou can change this from the "AI connected" indicator.');
    press(cardBtn('Allow with these')!);
    expect(h.d.agents()).toHaveLength(0);
    await armed();
    press(cardBtn('Allow with these')!);
    expect((await p).ok).toBe(true);
    expect(h.d.agents()).toHaveLength(1);
  });

  it('OF-3 the grant starts with the rule allow for each ticked action, reported with a rule event after the attach answer and before any action runs under it', async () => {
    h = await connectSurface({ policy: OFFER }, shop);
    const p = attachFrame(h);
    await up();
    await armed();
    press(key('offer:order.submit')!);
    press(cardBtn('Allow')!);
    await armed();
    const before = h.frames.length;
    press(cardBtn('Allow with these')!);
    await p;
    // The answer to attach is out; the hub sends the agent's first action at once.
    const first = await act('order.submit');
    expect(first.code).toBe('ok');
    const sent = h.frames.slice(before).filter((f) => f.t === 'evt' && f.topic === 'user').map((f) => f.d);
    expect(sent).toEqual([{ kind: 'rule', a: 'order.submit', d: 'allow' }]);
    expect(h.d.agents()[0]!.rules).toEqual({ 'order.submit': 'allow' });
    expect(q('.pill .rul')!.textContent).toBe('1 rule');
    expect(ran).toEqual(['order.submit']);
  });
});

describe('SPEC 12: what the person tightened wins over an offer; entries and withdrawn prompts end with the grant', () => {
  const OFFER = { profile: 'guarded', human: { offer: ['order.submit', 'pay.send'] }, consent: { waitMs: 600_000 } } as const;

  it('OF-4 an offer the person ticked and approved in the waiting list sets no rule allow for an action they set to Block or Ask before the ticket was used: the Block stays, is kept, and the activity list says why', async () => {
    h = await connectSurface({ policy: OFFER }, shop);
    let p = attachFrame(h);
    await up();
    await armed();
    press(cardBtn('Allow')!);
    await p;
    const again = answer(attachFrame(h, { scopes: ['observe', 'act'] }));
    await up();
    press(cardBtn('Later')!);
    const { data } = await again;
    openPanel();
    press(key(`wait:${waitingIds()[0]}:review`)!);
    await up();
    await armed();
    press(key('offer:order.submit')!);
    press(key('offer:pay.send')!);
    press(cardBtn('Allow')!);
    await armed();
    press(cardBtn('Allow with these')!);
    await sleep(200);
    press(key('rule:a1:order.submit:deny')!);
    const got = await attach(h, { scopes: ['observe', 'act'], tk: data.tk });
    expect(got.kept).toEqual({ rules: { 'order.submit': 'deny' } });
    await sleep(200);
    expect(h.d.agents()[0]!.rules).toEqual({ 'order.submit': 'deny', 'pay.send': 'allow' });
    expect((await act('order.submit')).code).toBe('E_CONSENT');
    expect(card()).toBeNull();
    expect(ran).toEqual([]);
    expect(userEvents('rule').map((e: any) => [e.a, e.d])).toEqual([
      ['order.submit', 'deny'],
      ['pay.send', 'allow'],
    ]);
    press(q('#reins-panel-tab-activity')!);
    expect(all('.panel .log li').some((li) => li.textContent!.includes('order.submit: offer not applied, your Block rule stays'))).toBe(true);
  }, 20_000);

  it('WT-9 a prompt the agent withdraws moves the cool-off like a timeout; an agent\'s entries end with its grant, a replacing attach included, and the agent is told expired', async () => {
    h = await connectSurface({ policy: OPEN }, shop);
    await attach(h);
    const p = act('order.submit');
    await up();
    await h.ok('detach', { why: 'agent' });
    // The grant is gone with the prompt: not attached, and the cool-off moved.
    expect((await p).code).toBe('E_NOT_ATTACHED');
    await attach(h);
    expect((await act('order.submit')).code).toBe('E_RATE');
    expect(q('.card:not(.withdrawn)')).toBeNull();
    await sleep(2100);
    const { data } = await putOff('pay.send', { n: 1 });
    await approveFirst();
    await attach(h);
    await sleep(200);
    expect(userEvents('answer').map((e: any) => [e.answer, e.tk === data.tk])).toEqual([
      ['allow', true],
      ['expired', true],
    ]);
    expect(q('.panel .waiting')).toBeNull();
    expect(h.d.agents()).toHaveLength(1);
  }, 15_000);
});

describe('SPEC 12: a rule for a time, the rate cap, after a refusal, attention', () => {
  it('RT-1 a rule allow for a time is reported with ms, shown with when it ends, and ends by the clock: past its time the action asks again and the hub is told d null', async () => {
    h = await connectSurface({ policy: { ...OPEN, human: { allowMs: 900 } } }, shop);
    await attach(h);
    const p = act('order.submit');
    await up();
    await armed();
    press(cardBtn('Always allow')!);
    // The choice: until the agent disconnects is preselected, the time limit is the other.
    expect([key('dur:grant')!.getAttribute('aria-checked'), key('dur:timed')!.getAttribute('aria-checked')]).toEqual(['true', 'false']);
    press(key('dur:timed')!);
    await armed();
    press(cardBtn('Allow for 1 second')!);
    expect((await p).code).toBe('ok');
    await sleep(60);
    expect(userEvents('rule')).toEqual([{ ag: 'a1', kind: 'rule', a: 'order.submit', d: 'allow', ms: 900 }]);
    expect(q('.pill .rul')!.textContent).toMatch(/^1 rule until \d\d:\d\d$/);
    expect((await act('order.submit')).code).toBe('ok');
    await sleep(950);
    const late = act('order.submit');
    await up();
    expect(card()).not.toBeNull();
    expect(userEvents('rule')[1]).toEqual({ ag: 'a1', kind: 'rule', a: 'order.submit', d: null });
    expect(h.d.agents()[0]!.rules).toEqual({});
    press(cardBtn('Deny')!);
    await late;
    expect(ran).toEqual(['order.submit', 'order.submit']);
  }, 15_000);

  it('RC-1 at most max runs whose prompt was waived go unasked within perMs; the next call asks with the count in the surface\'s own words and no Always allow, and Allow starts the count again', async () => {
    h = await connectSurface({ policy: { ...OPEN, human: { burst: { max: 2, perMs: 60_000 } } } }, shop);
    await attach(h);
    openPanel();
    await armed();
    press(key('rule:a1:order.submit:allow')!);
    await armed();
    press(key('confirm:go')!);
    // An action that needs no prompt is not counted.
    for (let i = 0; i < 5; i++) expect((await act('cart.add')).code).toBe('ok');
    for (let i = 0; i < 2; i++) expect((await act('order.submit')).code).toBe('ok');
    const p = act('order.submit');
    await up();
    expect(q('.card .burst')!.textContent).toBe(
      '“Claude” (a1) has run this action 2 times in the last 60 seconds without asking you, because your rule allows it. That is as often as this app lets it go unasked, so it asks now. Allow runs it once more and starts the count again; your rule stays.',
    );
    expect(cardBtn('Always allow')).toBeUndefined();
    await armed();
    press(cardBtn('Allow')!);
    expect((await p).code).toBe('ok');
    for (let i = 0; i < 2; i++) expect((await act('order.submit')).code).toBe('ok');
    const again = act('order.submit');
    await up();
    expect(q('.card .burst')).not.toBeNull();
    press(cardBtn('Deny')!);
    expect((await again).code).toBe('E_CONSENT');
    expect(h.d.agents()[0]!.rules).toEqual({ 'order.submit': 'allow' });
  }, 15_000);

  it('AD-1 after a refused action a notice offers one click to block it for that agent and, where the agent may chat, a way into the Chat tab; it asks nothing, has no text field, and a prompt that comes up takes it down', async () => {
    h = await connectSurface({ policy: OPEN }, shop);
    await attach(h);
    await attach(h, { ag: 'a2', name: 'Other' });
    const p = act('order.submit', {}, { ag: 'a2' });
    await up();
    press(cardBtn('Deny')!);
    expect((await p).code).toBe('E_CONSENT');
    const box = q('.follow')!;
    expect(box.querySelector('p')!.textContent).toBe('Denied. order.submit did not run for “Other” (a2).');
    expect(box.getAttribute('role')).toBe('status');
    expect(box.querySelector('input, textarea, [contenteditable]')).toBeNull();
    // A click on its way to the card presses nothing here, and script presses nothing ever.
    press(key('follow:block')!);
    await armed();
    key('follow:block')!.click();
    expect(h.d.agents().find((a) => a.agent.id === 'a2')!.rules).toEqual({});
    press(key('follow:chat')!);
    expect(q('#reins-panel-tab-chat')!.getAttribute('aria-selected')).toBe('true');
    expect(key('chat:to:a2')!.getAttribute('aria-checked')).toBe('true');
    expect(q('.follow')).toBeNull();
    // Refused again: this time the person blocks it, in one click.
    await sleep(2100);
    const again = act('pay.send', {}, { ag: 'a2' });
    await up();
    press(cardBtn('Deny')!);
    await again;
    await armed();
    press(key('follow:block')!);
    await sleep(60);
    expect(userEvents('rule')).toEqual([{ ag: 'a2', kind: 'rule', a: 'pay.send', d: 'deny' }]);
    expect((await act('pay.send', {}, { ag: 'a2' })).code).toBe('E_CONSENT');
    expect(card()).toBeNull();
    // A prompt of the other agent comes up: the notice is gone.
    const next = act('order.submit');
    await up();
    expect(q('.follow')).toBeNull();
    press(cardBtn('Deny')!);
    await next;
  }, 20_000);

  it('AT-1 attention reports how many prompts are up and how many requests wait, and nothing an agent wrote; the driver leaves the page title alone', async () => {
    const seen: any[] = [];
    document.title = 'My app';
    h = await connectSurface({ policy: OPEN }, shop);
    h.d.on('attention', (a: unknown) => seen.push(a));
    await attach(h, { name: 'SECRET-NAME' });
    await putOff('order.submit', { n: 31337 });
    expect(seen).toEqual([
      { asking: 1, waiting: 0 },
      { asking: 0, waiting: 0 },
      { asking: 0, waiting: 1 },
    ]);
    expect(JSON.stringify(seen)).not.toMatch(/SECRET|31337|order/);
    for (const a of seen) expect(Object.keys(a).sort()).toEqual(['asking', 'waiting']);
    expect(document.title).toBe('My app');
  });
});
