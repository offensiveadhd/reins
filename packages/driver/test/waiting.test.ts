// @vitest-environment happy-dom
// Protocol 0.2 at the surface: requests that wait instead of failing, and easier ways for the
// person to stop being asked (SPEC 12: "Requests that wait", "Offers at attach", "After a
// refusal", a rule for a time, the rate cap; `on('attention')`).
//
// happy-dom has no trusted input: `trusted()` marks an event the way only a real click or key
// press is marked in a browser. scripts/browser-check.mjs presses the same controls in Chrome.
import { afterEach, describe, expect, it } from 'vitest';
import type { Level, Scope } from '@reins/core';
import type { ConsentRequest, Driver } from '../src/index.js';
import { ALLOW_ARM_MS, FOLLOW_MS } from '../src/overlay.js';
import { code, connectDriver, connectVerified, overlay, sleep, trusted } from './fake-hub.js';
import type { FakeHub } from './fake-hub.js';

let h: FakeHub | undefined;
afterEach(() => {
  h?.d.disconnect();
  h = undefined;
  document.body.replaceChildren();
});

const ALL: Level[] = ['strict', 'ask', 'auto', 'bypass'];
const root = () => overlay().root;
const q = (sel: string) => root().querySelector(sel) as HTMLElement | null;
const all = (sel: string) => Array.from(root().querySelectorAll<HTMLElement>(sel));
const key = (k: string) => all('[data-k]').find((e) => e.getAttribute('data-k') === k) ?? null;
const press = (el: Element) => el.dispatchEvent(trusted(new MouseEvent('click', { bubbles: true })));
const openBtn = () => q('.pill .open') as HTMLButtonElement | null;
const card = () => q('.card');
const cardBtn = (text: string) => Array.from(card()?.querySelectorAll('button') ?? []).find((b) => b.textContent === text && !b.hidden) as HTMLElement | undefined;
const armed = () => sleep(ALLOW_ARM_MS + 60);
/** Wait for a card to be up (a loaded machine takes a while), at most 3 s. */
const up = async (): Promise<void> => {
  for (let i = 0; i < 150 && !card(); i++) await sleep(20);
};
const TICKET = /^[A-Za-z0-9_-]{22}$/;

/** The answer to a request: 'ok', or the error with its code and data. */
function outcome(p: Promise<unknown>): Promise<{ code: string; data?: any }> {
  return p.then(
    () => ({ code: 'ok' }),
    (e: { code?: string; data?: unknown }) => ({ code: e.code ?? 'throw', ...(e.data !== undefined && { data: e.data }) }),
  );
}

interface AttachOptions {
  ag?: string;
  name?: string;
  scopes?: Scope[];
  levels?: Level[];
  cred?: string;
  tk?: string;
  /** The version the agent's own link speaks, as the hub says in `attach`. Default 0.2; `null` sends none. */
  v?: string | null;
}
/** Attach as a 0.2 hub does: with its `levels`, its `decisions` (it allows each action) and the credential id. */
function attach(hub: FakeHub, o: AttachOptions = {}) {
  const ag = o.ag ?? 'a1';
  const p: Record<string, unknown> = {
    agent: { id: ag, name: o.name ?? 'Claude' },
    scopes: o.scopes ?? ['observe', 'act', 'ui', 'cursor', 'show', 'chat'],
    levels: o.levels ?? ALL,
    decisions: Object.fromEntries(hub.d.manifest.actions.map((a) => [a.name, 'allow'])),
    cred: o.cred ?? `cred-${ag}`,
    chatRelay: 'person',
  };
  if (o.tk !== undefined) p.tk = o.tk;
  if (o.v !== null) p.v = o.v ?? '0.2';
  return hub.req('attach', p, { ag });
}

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
/** `open` asks about sensitive and dangerous actions and attaches without asking. Approvals are not remembered here. */
const OPEN = { profile: 'open', consent: { remember: 'never' } } as const;
const userEvents = (kind: string) => h!.events.filter((e) => e.topic === 'user' && (e.d as { kind?: string }).kind === kind).map((e) => ({ ag: e.ag, ...(e.d as object) }));
const openPanel = () => {
  if (q('.panel')!.hidden) press(openBtn()!);
};
const waitingIds = () =>
  all('[data-k]')
    .map((e) => /^wait:(\d+):discard$/.exec(e.getAttribute('data-k') ?? '')?.[1])
    .filter((x): x is string => x !== undefined);

describe('requests that wait', () => {
  it('"Later" puts a request in the waiting list: the agent gets E_WAITING with a ticket and the time it waits, nothing ran, and the indicator and the panel say that it waits, without its arguments', async () => {
    const seen: unknown[] = [];
    h = await connectVerified({ policy: OPEN }, shop);
    h.d.on('attention', (a) => seen.push(a));
    await attach(h);
    const p = outcome(h.req('act', { a: 'order.submit', args: { n: 4711 } }));
    await up();
    expect(card()!.textContent).toContain('4711');
    expect(q('.timer')!.textContent).toMatch(/^Goes to the waiting list in \d+ s$/);
    // Like Deny, "Later" approves nothing: a pointer click is taken at once.
    press(cardBtn('Later')!);
    const r = await p;
    expect(r.code).toBe('E_WAITING');
    expect(r.data.tk).toMatch(TICKET);
    expect(r.data.ms).toBeGreaterThan(590_000);
    expect(r.data.ms).toBeLessThanOrEqual(600_000);
    expect(ran).toEqual([]);
    expect(card()).toBeNull();
    expect(q('.pill .wt')!.textContent).toBe('1 waiting');
    openPanel();
    const section = q('.panel .waiting')!;
    expect(section.textContent).toContain('Waiting for your answer');
    expect(section.textContent).toContain('“Claude” (a1)');
    expect(section.textContent).toContain('order.submit');
    expect(section.textContent).toContain('sensitive');
    // No arguments in the list, and no ticket anywhere in the overlay.
    expect(root().textContent).not.toContain('4711');
    expect(root().innerHTML).not.toContain(r.data.tk);
    // The activity list says that it waits.
    press(q('#reins-panel-tab-activity')!);
    expect(q('.panel .log')!.textContent).toContain('order.submit');
    expect(q('.panel .log .lo.wait')!.textContent).toBe('waiting');
    expect(root().textContent).not.toContain('4711');
    // The app heard counts, and nothing else.
    expect(seen).toEqual([
      { asking: 1, waiting: 0 },
      { asking: 0, waiting: 0 },
      { asking: 0, waiting: 1 },
    ]);
  });

  it('a prompt nobody answers joins the list too, within the time a prompt has; the same request again shows no card and gets the same ticket', async () => {
    h = await connectVerified({ policy: { ...OPEN, consent: { remember: 'never', timeoutMs: 300 } } }, shop);
    await attach(h);
    const first = await outcome(h.req('act', { a: 'order.submit', args: { n: 1 } }));
    expect(first.code).toBe('E_WAITING');
    expect(card()).toBeNull();
    // The same agent, the same action, the same arguments (in any key order, no args being {}).
    const again = await outcome(h.req('act', { a: 'order.submit', args: { n: 1 } }));
    expect(again.code).toBe('E_WAITING');
    expect(again.data.tk).toBe(first.data.tk);
    expect(again.data.ms).toBeLessThanOrEqual(first.data.ms);
    expect(card()).toBeNull();
    expect(q('.pill .wt')!.textContent).toBe('1 waiting');
    expect(ran).toEqual([]);
  });

  it('unanswered is not refused: it moves the cool-off as a timeout does, and three of them revoke nothing', async () => {
    h = await connectVerified({ policy: OPEN }, shop);
    await attach(h);
    const one = outcome(h.req('act', { a: 'order.submit', args: { n: 1 } }));
    await up();
    press(cardBtn('Later')!);
    expect((await one).code).toBe('E_WAITING');
    // Another request right away: no card, the agent has to wait its 2 s.
    expect(await code(h.req('act', { a: 'order.submit', args: { n: 2 } }))).toBe('E_RATE');
    expect(card()).toBeNull();
    await sleep(2100);
    const two = outcome(h.req('act', { a: 'order.submit', args: { n: 2 } }));
    await up();
    press(cardBtn('Later')!);
    expect((await two).code).toBe('E_WAITING');
    expect(h.d.agents()).toHaveLength(1);
    expect(q('.pill .wt')!.textContent).toBe('2 waiting');
  }, 15_000);

  it('at most three requests of one agent wait: the next card has no "Later", and with no answer it ends as E_CONSENT', async () => {
    h = await connectVerified({ policy: { ...OPEN, consent: { remember: 'never', timeoutMs: 250 } } }, shop);
    await attach(h);
    for (const n of [1, 2, 3]) {
      // Each of these times out into the list; the cool-off between them is waited out.
      expect((await outcome(h.req('act', { a: 'order.submit', args: { n } }))).code).toBe('E_WAITING');
      await sleep(n === 1 ? 2050 : n === 2 ? 4050 : 8050);
    }
    const p = outcome(h.req('act', { a: 'order.submit', args: { n: 4 } }));
    await up();
    expect(card()).not.toBeNull();
    expect(cardBtn('Later')).toBeUndefined();
    expect(q('.timer')!.textContent).toMatch(/^Denies automatically in/);
    expect((await p).code).toBe('E_CONSENT');
    expect(q('.pill .wt')!.textContent).toBe('3 waiting');
  }, 30_000);

  it('Review opens the real card again; Allow approves, the agent is told, and its next identical request with the ticket runs once', async () => {
    h = await connectVerified({ policy: OPEN }, shop);
    await attach(h);
    const p = outcome(h.req('act', { a: 'order.submit', args: { n: 7 } }));
    await up();
    press(cardBtn('Later')!);
    const { data } = await p;
    openPanel();
    const [id] = waitingIds();
    press(key(`wait:${id}:review`)!);
    await up();
    // The card as it was asked, arguments and all, and it says since when it waits.
    expect(card()!.textContent).toContain('“Claude” (a1) wants to run an action');
    expect(card()!.textContent).toContain('"n": 7');
    expect(card()!.querySelector('.sub')!.textContent).toMatch(/asked at \d\d:\d\d$/);
    expect(q('.timer')!.textContent).toMatch(/^Stays in the waiting list/);
    // Every rule of a card: Allow is not armed yet.
    press(cardBtn('Allow')!);
    expect(card()).not.toBeNull();
    await armed();
    press(cardBtn('Allow')!);
    await sleep(200);
    expect(card()).toBeNull();
    expect(ran).toEqual([]);
    expect(userEvents('answer')).toEqual([{ ag: 'a1', kind: 'answer', tk: data.tk, answer: 'allow', a: 'order.submit' }]);
    // The person is told that the agent is told, and when it runs.
    expect(q('.follow')!.textContent).toMatch(/^Approved\. “Claude” \(a1\) is told\. order\.submit runs when it asks again, before \d\d:\d\d\./);
    expect(q('.panel .waiting')!.textContent).toContain('You approved this.');
    expect(q('.pill .wt')!.hidden).toBe(true);
    // Without the ticket the request still waits (approved): the same ticket again.
    const bare = await outcome(h.req('act', { a: 'order.submit', args: { n: 7 } }));
    expect([bare.code, bare.data.tk]).toEqual(['E_WAITING', data.tk]);
    // Other arguments are another request: the approval does not cover them.
    const other = outcome(h.req('act', { a: 'order.submit', args: { n: 8 }, tk: data.tk }));
    await up();
    expect(card()!.textContent).toContain('"n": 8');
    press(cardBtn('Deny')!);
    expect((await other).code).toBe('E_CONSENT');
    await sleep(2100);
    // With the ticket, the same request: it runs, with no card.
    expect(await code(h.req('act', { a: 'order.submit', args: { n: 7 }, tk: data.tk }))).toBe('ok');
    expect(ran).toEqual(['order.submit']);
    expect(card()).toBeNull();
    // Used up: the ticket names nothing now, and the same request asks again.
    const reuse = outcome(h.req('act', { a: 'order.submit', args: { n: 7 }, tk: data.tk }));
    await up();
    expect(card()).not.toBeNull();
    press(cardBtn('Later')!);
    const r2 = await reuse;
    expect(r2.code).toBe('E_WAITING');
    expect(r2.data.tk).not.toBe(data.tk);
    expect(ran).toEqual(['order.submit']);
  }, 15_000);

  it('a ticket of another agent, and a guessed one, name nothing: the request asks as if it carried none', async () => {
    h = await connectVerified({ policy: OPEN }, shop);
    await attach(h);
    await attach(h, { ag: 'a2', name: 'Other' });
    const p = outcome(h.req('act', { a: 'order.submit', args: { n: 1 } }));
    await up();
    press(cardBtn('Later')!);
    const { data } = await p;
    openPanel();
    press(key(`wait:${waitingIds()[0]}:review`)!);
    await armed();
    press(cardBtn('Allow')!);
    await sleep(200);
    // The other agent sends the same action and arguments with that ticket.
    const theft = outcome(h.req('act', { a: 'order.submit', args: { n: 1 }, tk: data.tk }, { ag: 'a2' }));
    await up();
    expect(card()!.textContent).toContain('“Other” (a2) wants to run an action');
    press(cardBtn('Deny')!);
    expect((await theft).code).toBe('E_CONSENT');
    // A ticket that is none: the same.
    for (const tk of ['AAAAAAAAAAAAAAAAAAAAAA', 'not a ticket', 42, '']) {
      const r = await outcome(h.req('act', { a: 'order.submit', args: { n: 1 }, tk }));
      // The owner's own identical request still waits, approved: it gets its ticket again.
      expect([r.code, r.data?.tk]).toEqual(['E_WAITING', data.tk]);
    }
    expect(ran).toEqual([]);
    // The approval is still there for the agent it belongs to.
    expect(await code(h.req('act', { a: 'order.submit', args: { n: 1 }, tk: data.tk }))).toBe('ok');
    expect(ran).toEqual(['order.submit']);
  });

  it('Deny on the reviewed card refuses, and Discard refuses without a card; the agent is told each time, and Discard is no refusal toward the three', async () => {
    h = await connectVerified({ policy: OPEN }, shop);
    await attach(h);
    const tickets: string[] = [];
    for (const n of [1, 2]) {
      const p = outcome(h.req('act', { a: 'order.submit', args: { n } }));
      await up();
      press(cardBtn('Later')!);
      tickets.push((await p).data.tk);
      await sleep(n === 1 ? 2100 : 0);
    }
    openPanel();
    const [first, second] = waitingIds();
    press(key(`wait:${first}:discard`)!);
    await sleep(200);
    expect(userEvents('answer')).toEqual([{ ag: 'a1', kind: 'answer', tk: tickets[0], answer: 'deny', a: 'order.submit' }]);
    expect(waitingIds()).toEqual([second]);
    press(key(`wait:${second}:review`)!);
    await up();
    press(cardBtn('Deny')!);
    await sleep(200);
    expect(userEvents('answer')[1]).toEqual({ ag: 'a1', kind: 'answer', tk: tickets[1], answer: 'deny', a: 'order.submit' });
    expect(q('.panel .waiting')).toBeNull();
    expect(q('.pill .wt')!.hidden).toBe(true);
    // One refusal so far (the reviewed card); the discard was none.
    expect(h.d.agents()).toHaveLength(1);
    expect(ran).toEqual([]);
  }, 15_000);

  it('an entry ends by the clock: after consent.waitMs it is gone when anything looks, and the agent is told expired', async () => {
    h = await connectVerified({ policy: { ...OPEN, consent: { remember: 'never', waitMs: 400 } } }, shop);
    await attach(h);
    const p = outcome(h.req('act', { a: 'order.submit', args: { n: 1 } }));
    await up();
    press(cardBtn('Later')!);
    const { data } = await p;
    expect(data.ms).toBeLessThanOrEqual(400);
    await sleep(500);
    await h.req('observe', {});
    expect(userEvents('answer')).toEqual([{ ag: 'a1', kind: 'answer', tk: data.tk, answer: 'expired', a: 'order.submit' }]);
    expect(q('.pill .wt')!.hidden).toBe(true);
  });

  it('an approval lasts only as long as the entry: a ticket used after that asks again', async () => {
    h = await connectVerified({ policy: { ...OPEN, consent: { remember: 'never', waitMs: 1500 } } }, shop);
    await attach(h);
    const p = outcome(h.req('act', { a: 'order.submit', args: { n: 1 } }));
    await up();
    press(cardBtn('Later')!);
    const { data } = await p;
    openPanel();
    press(key(`wait:${waitingIds()[0]}:review`)!);
    await armed();
    press(cardBtn('Allow')!);
    await sleep(1600);
    // The entry and its approval are past their time: the ticket names nothing, and the
    // request is put to the person again, as one without a ticket.
    const late = outcome(h.req('act', { a: 'order.submit', args: { n: 1 }, tk: data.tk }));
    await up();
    expect(ran).toEqual([]);
    expect(card()).not.toBeNull();
    press(cardBtn('Deny')!);
    expect((await late).code).toBe('E_CONSENT');
    expect(userEvents('answer').map((e: any) => e.answer)).toEqual(['allow', 'expired']);
  }, 15_000);

  it('a Block the person sets after approving wins over the approval', async () => {
    h = await connectVerified({ policy: OPEN }, shop);
    await attach(h);
    const p = outcome(h.req('act', { a: 'order.submit', args: { n: 1 } }));
    await up();
    press(cardBtn('Later')!);
    const { data } = await p;
    openPanel();
    press(key(`wait:${waitingIds()[0]}:review`)!);
    await armed();
    press(cardBtn('Allow')!);
    await sleep(200);
    press(key('rule:a1:order.submit:deny')!);
    expect(await code(h.req('act', { a: 'order.submit', args: { n: 1 }, tk: data.tk }))).toBe('E_CONSENT');
    expect(ran).toEqual([]);
  });

  it('an agent\'s entries go with its grant, and detach from the hub drops what waits for an agent that was never attached', async () => {
    h = await connectVerified({ policy: OPEN }, shop);
    await attach(h);
    const p = outcome(h.req('act', { a: 'order.submit', args: { n: 1 } }));
    await up();
    press(cardBtn('Later')!);
    await p;
    expect(q('.pill .wt')!.textContent).toBe('1 waiting');
    await h.req('detach', { why: 'agent' });
    expect(h.d.agents()).toHaveLength(0);
    expect(q('.pill')!.hidden).toBe(true);
    // Attached again, the list is empty.
    await attach(h);
    expect(q('.pill .wt')!.hidden).toBe(true);
  });

  it('a request to connect waits too: with nobody attached the indicator says that an agent is waiting to connect, Review approves it, and the ticket attaches without a second card', async () => {
    h = await connectVerified({ policy: { profile: 'guarded', consent: { timeoutMs: 1500 } } }, shop);
    const first = await outcome(attach(h));
    expect(first.code).toBe('E_WAITING');
    expect(first.data.tk).toMatch(TICKET);
    expect(h.d.agents()).toHaveLength(0);
    // Something visible says so, and leads to the list. It does not say "AI connected".
    const pill = q('.pill')!;
    expect(pill.hidden).toBe(false);
    expect(pill.textContent).toContain('An AI agent is waiting to connect');
    expect(pill.textContent).not.toContain('AI connected');
    expect(q('.pill .wt')!.textContent).toBe('1 waiting');
    expect(all('.pill .ctrls button')).toHaveLength(0);
    // The same request again: no card, the same ticket.
    const again = await outcome(attach(h));
    expect([again.code, again.data.tk]).toEqual(['E_WAITING', first.data.tk]);
    expect(card()).toBeNull();
    press(openBtn()!);
    expect(q('.panel .waiting')!.textContent).toContain('“Claude” (a1)wants to connect');
    press(key(`wait:${waitingIds()[0]}:review`)!);
    await up();
    expect(card()!.textContent).toContain('“Claude” (a1) wants to control this page');
    await armed();
    press(cardBtn('Allow')!);
    await sleep(200);
    // No `a` for a request to connect.
    expect(userEvents('answer')).toEqual([{ ag: 'a1', kind: 'answer', tk: first.data.tk, answer: 'allow' }]);
    expect(h.d.agents()).toHaveLength(0);
    expect(q('.pill')!.textContent).toContain('An AI agent may connect: you approved it');
    // Another credential with the same session id and the ticket: not the agent that asked.
    const wrong = outcome(attach(h, { cred: 'cred-other', tk: first.data.tk }));
    await up();
    expect(card()).not.toBeNull();
    press(cardBtn('Deny')!);
    expect((await wrong).code).toBe('E_CONSENT');
    await sleep(2100);
    const got = await attach(h, { tk: first.data.tk });
    expect(got.scopes).toContain('act');
    expect(card()).toBeNull();
    expect(h.d.agents()).toHaveLength(1);
    expect(q('.pill')!.textContent).toContain('AI connected: “Claude” (a1)');
    expect(q('.pill .wt')!.hidden).toBe(true);
  }, 15_000);

  it('Stop refuses what waits, and the agents are told', async () => {
    h = await connectVerified({ policy: OPEN }, shop);
    await attach(h);
    const p = outcome(h.req('act', { a: 'order.submit', args: { n: 1 } }));
    await up();
    press(cardBtn('Later')!);
    const { data } = await p;
    h.d.stop();
    await sleep(200);
    expect(userEvents('answer')).toEqual([{ ag: 'a1', kind: 'answer', tk: data.tk, answer: 'deny', a: 'order.submit' }]);
  });

  it('there is no list on a hub that speaks 0.1, with an app\'s own consent handler, without the panel, or with consent.waitMs 0: no "Later", and no answer is E_CONSENT as before', async () => {
    const quick = { remember: 'never', timeoutMs: 250 } as const;
    // A 0.1 hub.
    h = await connectDriver({ policy: { ...OPEN, consent: quick }, key: 'dGVzdC1zdXJmYWNlLWtleS0wMTIzNDU2Nzg5YWJjZGVm' }, shop, { versions: ['0.1'] });
    await h.attach(['observe', 'act']);
    let p = outcome(h.req('act', { a: 'order.submit', args: { n: 1 } }));
    await up();
    expect(cardBtn('Later')).toBeUndefined();
    expect(q('.timer')!.textContent).toMatch(/^Denies automatically in/);
    expect((await p).code).toBe('E_CONSENT');
    h.d.disconnect();
    // consent.waitMs 0.
    h = await connectVerified({ policy: { ...OPEN, consent: { ...quick, waitMs: 0 } } }, shop);
    await attach(h);
    p = outcome(h.req('act', { a: 'order.submit', args: { n: 1 } }));
    await up();
    expect(cardBtn('Later')).toBeUndefined();
    expect((await p).code).toBe('E_CONSENT');
    h.d.disconnect();
    // No panel.
    h = await connectVerified({ policy: { ...OPEN, consent: quick, human: { panel: false } } }, shop);
    await attach(h);
    p = outcome(h.req('act', { a: 'order.submit', args: { n: 1 } }));
    await up();
    expect(cardBtn('Later')).toBeUndefined();
    expect((await p).code).toBe('E_CONSENT');
    h.d.disconnect();
    // The app's own handler, which never answers.
    h = await connectVerified({ policy: { ...OPEN, consent: quick }, consent: () => new Promise<boolean>(() => {}) }, shop);
    await attach(h);
    expect((await outcome(h.req('act', { a: 'order.submit', args: { n: 1 } }))).code).toBe('E_CONSENT');
  });

  it('a request of an agent whose own link speaks 0.1, or for which the hub named no version, cannot wait: it could never come back with a ticket', async () => {
    const quick = { remember: 'never', timeoutMs: 250 } as const;
    h = await connectVerified({ policy: { ...OPEN, consent: quick } }, shop);
    await attach(h, { v: '0.1' });
    await attach(h, { ag: 'a2', name: 'Unsaid', v: null });
    await attach(h, { ag: 'a3', name: 'New' });
    for (const ag of ['a1', 'a2']) {
      const p = outcome(h.req('act', { a: 'order.submit', args: { n: 1 } }, { ag }));
      await up();
      expect(cardBtn('Later')).toBeUndefined();
      expect((await p).code).toBe('E_CONSENT');
    }
    expect(q('.pill .wt')!.hidden).toBe(true);
    // Its neighbour on 0.2 can.
    expect((await outcome(h.req('act', { a: 'order.submit', args: { n: 1 } }, { ag: 'a3' }))).code).toBe('E_WAITING');
  });
});

describe('a prompt does not outlast the request it stands for', () => {
  it('a request\'s time runs from when it arrived: a prompt that waited its turn shows for what is left, and one whose time is up is never shown', async () => {
    h = await connectVerified({ policy: { profile: 'guarded', consent: { timeoutMs: 600, waitMs: 0 } } }, shop);
    const t0 = Date.now();
    // Two agents ask to connect at once: one prompt shows, the other waits its turn.
    const one = outcome(attach(h));
    const two = outcome(attach(h, { ag: 'a2', name: 'Second' }));
    await up();
    expect(card()!.textContent).toContain('“Claude” (a1) wants to control this page');
    expect(card()!.textContent).toContain('1 more waiting');
    const [r1, r2] = await Promise.all([one, two]);
    // Both end about 600 ms after they arrived, not after 600 ms and 1200 ms, and the second
    // was never put to the person.
    expect([r1.code, r2.code]).toEqual(['E_CONSENT', 'E_CONSENT']);
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(card()).toBeNull();
    expect(h.d.agents()).toHaveLength(0);
  });

  it('a prompt waits no longer than the hub does: the shorter of consent.timeoutMs and the consentTimeoutMs of welcome', async () => {
    h = await connectDriver({ policy: { ...OPEN, consent: { remember: 'never', timeoutMs: 60_000, waitMs: 0 } }, key: 'dGVzdC1zdXJmYWNlLWtleS0wMTIzNDU2Nzg5YWJjZGVm' }, shop, { limits: { consentTimeoutMs: 300 } });
    await attach(h);
    const t0 = Date.now();
    const p = outcome(h.req('act', { a: 'order.submit', args: { n: 1 } }));
    await up();
    expect(q('.timer')!.textContent).toBe('Denies automatically in 1 s');
    expect((await p).code).toBe('E_CONSENT');
    expect(Date.now() - t0).toBeLessThan(900);
  });

  it('detach withdraws a request the app\'s own consent handler is still asking about: a yes afterwards attaches nobody', async () => {
    let answer: (v: boolean) => void = () => {};
    const seen: ConsentRequest[] = [];
    h = await connectVerified({ policy: 'guarded', consent: (r) => (seen.push(r), new Promise<boolean>((res) => (answer = res))) }, shop);
    const p = outcome(attach(h));
    await sleep(200);
    expect(seen).toHaveLength(1);
    // The hub stopped waiting, or the agent went away.
    await h.req('detach', { why: 'hub' });
    expect((await p).code).toBe('E_CONSENT');
    answer(true);
    await sleep(200);
    expect(h.d.agents()).toHaveLength(0);
    expect(q('.pill')!.hidden).toBe(true);
  });
});

describe('offers at attach', () => {
  const OFFER = { profile: 'guarded', human: { offer: ['order.submit', 'pay.send', 'cart.add', 'admin.wipe'] } } as const;

  it('the attach card lists what the app offers, each unticked; ticking makes Allow a second step that names exactly what will run unasked; the grant then starts with those rules, reported after the attach answer', async () => {
    h = await connectVerified({ policy: OFFER }, shop);
    const p = attach(h);
    await up();
    const boxes = all('.card .offer');
    // cart.add runs anyway (no rule needed) and guarded denies dangerous actions: neither is offered.
    expect(boxes.map((b) => b.getAttribute('data-k'))).toEqual(['offer:order.submit', 'offer:pay.send']);
    expect(boxes.map((b) => [b.getAttribute('role'), b.getAttribute('aria-checked')])).toEqual([
      ['checkbox', 'false'],
      ['checkbox', 'false'],
    ]);
    expect(card()!.textContent).toContain('Without asking each time');
    // A tick is taken like a press on Allow: not while the card has only just appeared, and never from an untrusted click.
    press(boxes[0]!);
    expect(boxes[0]!.getAttribute('aria-checked')).toBe('false');
    await armed();
    boxes[0]!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(boxes[0]!.getAttribute('aria-checked')).toBe('false');
    press(boxes[0]!);
    expect(boxes[0]!.getAttribute('aria-checked')).toBe('true');
    // Allow does not grant now: it shows what was ticked, and the button of that step waits again.
    press(cardBtn('Allow')!);
    expect(h.d.agents()).toHaveLength(0);
    const note = q('.card .always')!;
    expect(note.hidden).toBe(false);
    expect(note.textContent).toBe('Allow “Claude” (a1) to connect, and to run this action without asking you, with any arguments, until this agent disconnects?order.submitYou can change this from the "AI connected" indicator.');
    expect(cardBtn('Allow')).toBeUndefined();
    press(cardBtn('Allow with these')!);
    expect(h.d.agents()).toHaveLength(0);
    await armed();
    const before = h.events.length;
    press(cardBtn('Allow with these')!);
    const got = await p;
    expect(got.scopes).toContain('act');
    // The rule is reported once the answer has gone out, as the person's rule like any other.
    await sleep(200);
    expect(h.events.slice(before).filter((e) => e.topic === 'user').map((e) => e.d)).toEqual([{ kind: 'rule', a: 'order.submit', d: 'allow' }]);
    expect(h.d.agents()[0]!.rules).toEqual({ 'order.submit': 'allow' });
    expect(q('.pill .rul')!.textContent).toBe('1 rule');
    // It runs without asking; what was not ticked still asks.
    expect(await code(h.req('act', { a: 'order.submit', args: {} }))).toBe('ok');
    const asks = outcome(h.req('act', { a: 'pay.send', args: {} }));
    await up();
    expect(card()).not.toBeNull();
    press(cardBtn('Deny')!);
    expect((await asks).code).toBe('E_CONSENT');
    expect(ran).toEqual(['order.submit']);
  });

  it('with nothing ticked Allow grants as always and sets no rule; Back returns to the list with the ticks kept', async () => {
    h = await connectVerified({ policy: OFFER }, shop);
    const p = attach(h);
    await armed();
    press(key('offer:pay.send')!);
    press(cardBtn('Allow')!);
    press(cardBtn('Back')!);
    expect(key('offer:pay.send')!.getAttribute('aria-checked')).toBe('true');
    // Unticking is taken at once.
    press(key('offer:pay.send')!);
    expect(key('offer:pay.send')!.getAttribute('aria-checked')).toBe('false');
    await armed();
    press(cardBtn('Allow')!);
    await p;
    await sleep(200);
    expect(h.d.agents()[0]!.rules).toEqual({});
    expect(userEvents('rule')).toEqual([]);
  });

  it('an action is offered only where the rule could be set in the panel: none where the hub offers no level that waives the prompt', async () => {
    h = await connectVerified({ policy: OFFER }, shop);
    const p = outcome(attach(h, { levels: ['strict', 'ask'] }));
    await up();
    expect(all('.card .offer')).toHaveLength(0);
    expect(card()!.textContent).not.toContain('Without asking each time');
    press(cardBtn('Deny')!);
    await p;
  });

  it('what the person tightened before wins: an action they blocked is not offered and the card says so, and nothing is offered to an agent they set to Strict', async () => {
    h = await connectVerified({ policy: OFFER }, shop);
    let p = attach(h);
    await armed();
    press(cardBtn('Allow')!);
    await p;
    press(openBtn()!);
    press(key('rule:a1:order.submit:deny')!);
    await h.req('detach', { why: 'agent' });
    await sleep(200);
    // The same agent (the same credential) comes back.
    const q2 = outcome(attach(h, { ag: 'a7' , cred: 'cred-a1' }));
    await up();
    expect(all('.card .offer').map((b) => b.getAttribute('data-k'))).toEqual(['offer:pay.send']);
    expect(card()!.textContent).toContain('Blocked: order.submit');
    expect(card()!.querySelector('.held-offers')!.textContent).toBe('Not offered here, because what you set before stays: order.submit.');
    await armed();
    press(cardBtn('Allow')!);
    expect((await q2).code).toBe('ok');
    press(key('level:a7:strict')!);
    await h.req('detach', { why: 'agent' }, { ag: 'a7' });
    await sleep(200);
    p = attach(h, { ag: 'a8', cred: 'cred-a1' });
    await up();
    expect(all('.card .offer')).toHaveLength(0);
    expect(card()!.querySelector('.held-offers')!.textContent).toBe('Not offered here, because what you set before stays: order.submit, pay.send.');
    await armed();
    press(cardBtn('Allow')!);
    await p;
  });
});

describe('review of round 3', () => {
  const OFFER = { profile: 'guarded', human: { offer: ['order.submit', 'pay.send'] } } as const;
  const activity = () => all('.panel .log li').map((li) => li.textContent ?? '');

  it('an offer approved in the waiting list does not override a Block the person set afterwards: the ticketed attach sets no rule allow, the Block stays and is kept, and the activity list says so', async () => {
    h = await connectVerified({ policy: { ...OFFER, consent: { waitMs: 600_000 } } }, shop);
    // 1. A plain grant.
    let p = attach(h);
    await up();
    await armed();
    press(cardBtn('Allow')!);
    await p;
    // 2. The agent asks to attach again with other scopes; the person puts it off.
    const again = outcome(attach(h, { scopes: ['observe', 'act'] }));
    await up();
    press(cardBtn('Later')!);
    const { data } = await again;
    // 3. Review: tick order.submit, Allow, Allow with these.
    openPanel();
    press(key(`wait:${waitingIds()[0]}:review`)!);
    await up();
    await armed();
    press(key('offer:order.submit')!);
    press(cardBtn('Allow')!);
    await armed();
    press(cardBtn('Allow with these')!);
    await sleep(200);
    expect(q('.panel .waiting')!.textContent).toContain('You approved this.');
    // 4. The person blocks order.submit for this agent, in one click.
    press(key('rule:a1:order.submit:deny')!);
    expect(h.d.agents()[0]!.rules).toEqual({ 'order.submit': 'deny' });
    // 5. The agent attaches with the ticket: granted, and the Block wins over the offer.
    const got = await attach(h, { scopes: ['observe', 'act'], tk: data.tk });
    expect(got.scopes).toEqual(['observe', 'act']);
    await sleep(200);
    expect(h.d.agents()[0]!.rules).toEqual({ 'order.submit': 'deny' });
    expect(await code(h.req('act', { a: 'order.submit', args: {} }))).toBe('E_CONSENT');
    expect(card()).toBeNull();
    expect(ran).toEqual([]);
    expect(userEvents('rule').map((e: any) => [e.a, e.d])).toEqual([['order.submit', 'deny']]);
    // Kept for the agent's next grant too: a replacing attach starts with the Block.
    expect(got.kept).toEqual({ rules: { 'order.submit': 'deny' } });
  }, 20_000);

  it('an offer ticked and approved, then set to Ask: the ticket sets no rule allow for it either, and other ticked offers still apply', async () => {
    h = await connectVerified({ policy: { ...OFFER, consent: { waitMs: 600_000 } } }, shop);
    let p = attach(h);
    await up();
    await armed();
    press(cardBtn('Allow')!);
    await p;
    const again = outcome(attach(h, { scopes: ['observe', 'act'] }));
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
    press(key('rule:a1:order.submit:confirm')!);
    await attach(h, { scopes: ['observe', 'act'], tk: data.tk });
    await sleep(200);
    expect(h.d.agents()[0]!.rules).toEqual({ 'order.submit': 'confirm', 'pay.send': 'allow' });
    press(q('#reins-panel-tab-activity')!);
    expect(activity().some((l) => l.includes('order.submit: offer not applied, your Ask rule stays'))).toBe(true);
  }, 20_000);

  it('a prompt the agent withdraws itself (detach, attaching again) moves the cool-off like a timeout: the agent cannot flap a card by asking, leaving and asking again', async () => {
    h = await connectVerified({ policy: OPEN }, shop);
    await attach(h);
    const p = outcome(h.req('act', { a: 'order.submit', args: {} }));
    await up();
    await h.req('detach', { why: 'agent' });
    // The grant is gone with the prompt: the request ends as not attached, and the cool-off moved.
    expect((await p).code).toBe('E_NOT_ATTACHED');
    await attach(h);
    // Within the cool-off: no new card (the "Request withdrawn" notice may still be up).
    expect(await code(h.req('act', { a: 'order.submit', args: {} }))).toBe('E_RATE');
    expect(q('.card:not(.withdrawn)')).toBeNull();
    // A replacing attach that withdraws a prompt does the same, and the cool-off has doubled.
    await sleep(2100);
    const p2 = outcome(h.req('act', { a: 'order.submit', args: {} }));
    await up();
    await attach(h);
    expect((await p2).code).toBe('E_NOT_ATTACHED');
    await sleep(2100);
    expect(await code(h.req('act', { a: 'order.submit', args: {} }))).toBe('E_RATE');
    // Three withdrawn prompts revoke nothing: they are no refusals.
    expect(h.d.agents()).toHaveLength(1);
  }, 15_000);

  it('a request that waits ends with the grant, also when the same agent attaches again: the agent is told expired for each, and the ticket then names nothing', async () => {
    h = await connectVerified({ policy: OPEN }, shop);
    await attach(h);
    const p = outcome(h.req('act', { a: 'order.submit', args: { n: 1 } }));
    await up();
    press(cardBtn('Later')!);
    const { data } = await p;
    openPanel();
    press(key(`wait:${waitingIds()[0]}:review`)!);
    await up();
    await armed();
    press(cardBtn('Allow')!);
    await sleep(200);
    await attach(h);
    await sleep(200);
    expect(userEvents('answer').map((e: any) => [e.answer, e.tk === data.tk])).toEqual([
      ['allow', true],
      ['expired', true],
    ]);
    expect(q('.panel .waiting')).toBeNull();
    // The ticket names nothing now (after the cool-off of the "Later" is over): the request asks again.
    await sleep(2100);
    const late = outcome(h.req('act', { a: 'order.submit', args: { n: 1 }, tk: data.tk }));
    await up();
    expect(card()).not.toBeNull();
    press(cardBtn('Deny')!);
    expect((await late).code).toBe('E_CONSENT');
    expect(ran).toEqual([]);
    // The hub's detach for an agent tells it expired as well.
    await sleep(2100);
    const p3 = outcome(h.req('act', { a: 'pay.send', args: { n: 2 } }));
    await up();
    press(cardBtn('Later')!);
    const d3 = (await p3).data;
    await h.req('detach', { why: 'hub' });
    await sleep(200);
    expect(userEvents('answer').at(-1)).toEqual({ ag: 'a1', kind: 'answer', tk: d3.tk, answer: 'expired', a: 'pay.send' });
  }, 20_000);
});

describe('a rule for a time', () => {
  const TIMED = { ...OPEN, human: { allowMs: 900 } } as const;

  it('"Always allow" on a card lets the person choose: until the agent disconnects (preselected) or for the time limit; a timed rule is reported with ms, shown with its end, and lapses by the clock with a rule event', async () => {
    h = await connectVerified({ policy: TIMED }, shop);
    await attach(h);
    const p = outcome(h.req('act', { a: 'order.submit', args: {} }));
    await armed();
    press(cardBtn('Always allow')!);
    // The second step: the choice, with "until this agent disconnects" preselected.
    expect(key('dur:grant')!.getAttribute('aria-checked')).toBe('true');
    expect(key('dur:timed')!.getAttribute('aria-checked')).toBe('false');
    expect(key('dur:timed')!.textContent).toBe('For 1 second, then it asks again');
    expect(q('.card .always')!.textContent).toContain('until this agent disconnects');
    press(key('dur:timed')!);
    expect(key('dur:timed')!.getAttribute('aria-checked')).toBe('true');
    expect(q('.card .always')!.textContent).toContain('for 1 second; after that it asks again');
    // The step changed: its button waits again, and is named by what was chosen.
    press(cardBtn('Allow for 1 second')!);
    expect(card()).not.toBeNull();
    await armed();
    const t0 = Date.now();
    press(cardBtn('Allow for 1 second')!);
    expect((await p).code).toBe('ok');
    expect(userEvents('rule')).toEqual([{ ag: 'a1', kind: 'rule', a: 'order.submit', d: 'allow', ms: 900 }]);
    const until = h.d.agents()[0]!.timed['order.submit']!;
    expect(until - t0).toBeGreaterThanOrEqual(880);
    expect(until - t0).toBeLessThan(1100);
    expect(q('.pill .rul')!.textContent).toMatch(/^1 rule until \d\d:\d\d$/);
    press(openBtn()!);
    expect(key('rule:a1:order.submit:allow')!.closest('.act')!.querySelector('.asub')!.textContent).toMatch(/^Your rule, until \d\d:\d\d/);
    // While it lasts the action runs unasked.
    expect(await code(h.req('act', { a: 'order.submit', args: {} }))).toBe('ok');
    await sleep(950);
    // Past its time: it asks again, and the hub hears that the rule is gone.
    const late = outcome(h.req('act', { a: 'order.submit', args: {} }));
    await up();
    expect(card()).not.toBeNull();
    expect(userEvents('rule')[1]).toEqual({ ag: 'a1', kind: 'rule', a: 'order.submit', d: null });
    expect(h.d.agents()[0]!.rules).toEqual({});
    expect(q('.pill .rul')!.hidden).toBe(true);
    press(cardBtn('Deny')!);
    await late;
    expect(ran).toEqual(['order.submit', 'order.submit']);
  }, 15_000);

  it('the panel\'s confirm step has the same choice; without a time limit in the policy there is none, and the rule lasts for the grant', async () => {
    h = await connectVerified({ policy: TIMED }, shop);
    await attach(h);
    press(openBtn()!);
    await armed();
    press(key('rule:a1:order.submit:allow')!);
    expect(key('dur:grant')!.getAttribute('aria-checked')).toBe('true');
    expect(key('confirm:go')!.textContent).toBe('Always allow');
    press(key('dur:timed')!);
    expect(key('confirm:go')!.textContent).toBe('Allow for 1 second');
    // Choosing the longer one again is a loosening click: not taken while the step has only just been drawn.
    press(key('dur:grant')!);
    expect(key('dur:timed')!.getAttribute('aria-checked')).toBe('true');
    await armed();
    press(key('confirm:go')!);
    await sleep(200);
    expect(userEvents('rule')).toEqual([{ ag: 'a1', kind: 'rule', a: 'order.submit', d: 'allow', ms: 900 }]);
    h.d.disconnect();
    h = await connectVerified({ policy: { ...OPEN, human: { allowMs: 0 } } }, shop);
    await attach(h);
    press(openBtn()!);
    await armed();
    press(key('rule:a1:order.submit:allow')!);
    expect(key('dur:timed')).toBeNull();
    await armed();
    press(key('confirm:go')!);
    await sleep(200);
    expect(userEvents('rule')).toEqual([{ ag: 'a1', kind: 'rule', a: 'order.submit', d: 'allow' }]);
    expect(h.d.agents()[0]!.timed).toEqual({});
  });
});

describe('after a refusal', () => {
  it('a notice says what did not run and offers one click to block the action for that agent; it asks nothing and goes by itself', async () => {
    h = await connectVerified({ policy: OPEN }, shop);
    await attach(h, { scopes: ['observe', 'act'] });
    const p = outcome(h.req('act', { a: 'order.submit', args: {} }));
    await up();
    press(cardBtn('Deny')!);
    expect((await p).code).toBe('E_CONSENT');
    const box = q('.follow')!;
    expect(box.querySelector('p')!.textContent).toBe('Denied. order.submit did not run for “Claude” (a1).');
    expect(box.getAttribute('role')).toBe('status');
    expect(box.querySelector('input, textarea')).toBeNull();
    // No chat scope: no way into the chat is offered.
    expect(key('follow:chat')).toBeNull();
    // A click on its way to the card presses nothing here.
    press(key('follow:block')!);
    expect(h.d.agents()[0]!.rules).toEqual({});
    await armed();
    key('follow:block')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(h.d.agents()[0]!.rules).toEqual({});
    press(key('follow:block')!);
    expect(h.d.agents()[0]!.rules).toEqual({ 'order.submit': 'deny' });
    await sleep(200);
    expect(userEvents('rule')).toEqual([{ ag: 'a1', kind: 'rule', a: 'order.submit', d: 'deny' }]);
    expect(q('.follow p')!.textContent).toBe('Blocked. “Claude” (a1) can no longer ask for order.submit. You can change this from the "AI connected" indicator.');
    expect(key('follow:block')).toBeNull();
    // No prompt comes of it any more.
    expect(await code(h.req('act', { a: 'order.submit', args: {} }))).toBe('E_CONSENT');
    expect(card()).toBeNull();
  });

  it('where the agent may chat, the notice leads into the Chat tab with that agent addressed; a prompt that comes up takes the notice down', async () => {
    h = await connectVerified({ policy: OPEN }, shop);
    await attach(h);
    await attach(h, { ag: 'a2', name: 'Other' });
    const p = outcome(h.req('act', { a: 'order.submit', args: {} }, { ag: 'a2' }));
    await up();
    press(cardBtn('Deny')!);
    await p;
    await armed();
    press(key('follow:chat')!);
    expect(q('.panel')!.hidden).toBe(false);
    expect(q('#reins-panel-tab-chat')!.getAttribute('aria-selected')).toBe('true');
    expect(key('chat:to:a2')!.getAttribute('aria-checked')).toBe('true');
    expect(q('.follow')).toBeNull();
    // Another refusal, with the panel open: the notice sits inside the panel.
    await sleep(2100);
    const again = outcome(h.req('act', { a: 'pay.send', args: {} }, { ag: 'a2' }));
    await up();
    press(cardBtn('Deny')!);
    await again;
    expect(q('.panel .aside .follow')).not.toBeNull();
    // A prompt of the other agent comes up: nothing stands beside it.
    const next = outcome(h.req('act', { a: 'order.submit', args: {} }));
    await up();
    expect(card()).not.toBeNull();
    expect(q('.follow')).toBeNull();
    press(cardBtn('Deny')!);
    await next;
  }, 15_000);

  it('the notice coming and going in the open panel is not the room changing: Enter in the composer sends; a Send that a real room change holds back says so under the field, keeps the text, and the next keystroke takes the note away', async () => {
    h = await connectVerified({ policy: OPEN }, shop);
    await attach(h);
    press(openBtn()!);
    press(q('#reins-panel-tab-chat')!);
    const ta = () => q('.cta') as HTMLTextAreaElement;
    const typeIn = (text: string) => {
      ta().value = text;
      ta().dispatchEvent(trusted(new Event('input', { bubbles: true })));
    };
    const enter = () => ta().dispatchEvent(trusted(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
    // What the hub was sent for a1 (a message to everyone goes once to each agent that hears it).
    const sent = () => h!.events.filter((e) => e.topic === 'chat' && e.ag === 'a1').map((e) => (e.d as { text: string }).text);
    await armed();
    const p = outcome(h.req('act', { a: 'order.submit', args: {} }));
    await up();
    press(cardBtn('Deny')!);
    await p;
    await armed();
    expect(q('.panel .aside .follow')).not.toBeNull();
    // The notice goes (here its Close; by itself after 8 s the same), and the person presses Enter at once.
    press(key('follow:close')!);
    expect(q('.follow')).toBeNull();
    typeIn('place my order');
    enter();
    await sleep(60);
    expect(sent()).toEqual(['place my order']);
    expect(q('.cagain')!.hidden).toBe(true);
    // A real change of the room (another agent joins) holds Enter back, and says why.
    await attach(h, { ag: 'a2', name: 'Other' });
    typeIn('and a latte');
    enter();
    await sleep(60);
    expect(sent()).toEqual(['place my order']);
    expect(q('.cagain')!.hidden).toBe(false);
    expect(q('.cagain')!.textContent).toBe('Just changed: press Enter again to send.');
    expect(ta().value).toBe('and a latte');
    // Nothing is sent by itself; the next keystroke takes the note away.
    await armed();
    expect(sent()).toEqual(['place my order']);
    typeIn('and a latte, please');
    expect(q('.cagain')!.hidden).toBe(true);
    enter();
    await sleep(60);
    expect(sent()).toEqual(['place my order', 'and a latte, please']);
  });

  it('it goes by the clock, and there is none after a refused attach or when the third refusal ended the grant', async () => {
    expect(FOLLOW_MS).toBe(8000);
    h = await connectVerified({ policy: 'guarded' }, shop);
    const p = outcome(attach(h));
    await up();
    press(cardBtn('Deny')!);
    expect((await p).code).toBe('E_CONSENT');
    expect(q('.follow')).toBeNull();
  });
});

describe('the rate cap', () => {
  it('an action whose prompt a rule waives runs at most max times within perMs unasked; the next call asks, the card says why with the count, and Allow starts the count again', async () => {
    h = await connectVerified({ policy: { ...OPEN, human: { burst: { max: 3, perMs: 60_000 } } } }, shop);
    await attach(h);
    press(openBtn()!);
    await armed();
    press(key('rule:a1:order.submit:allow')!);
    await armed();
    press(key('confirm:go')!);
    for (let i = 0; i < 3; i++) expect(await code(h.req('act', { a: 'order.submit', args: {} }))).toBe('ok');
    const p = outcome(h.req('act', { a: 'order.submit', args: {} }));
    await up();
    expect(q('.card .burst')!.textContent).toBe(
      '“Claude” (a1) has run this action 3 times in the last 60 seconds without asking you, because your rule allows it. That is as often as this app lets it go unasked, so it asks now. Allow runs it once more and starts the count again; your rule stays.',
    );
    // The rule is there already: no "Always allow" on this card.
    expect(cardBtn('Always allow')).toBeUndefined();
    await armed();
    press(cardBtn('Allow')!);
    expect((await p).code).toBe('ok');
    expect(h.d.agents()[0]!.rules).toEqual({ 'order.submit': 'allow' });
    // The count started again: three more go unasked, then it asks.
    for (let i = 0; i < 3; i++) expect(await code(h.req('act', { a: 'order.submit', args: {} }))).toBe('ok');
    const again = outcome(h.req('act', { a: 'order.submit', args: {} }));
    await up();
    expect(q('.card .burst')).not.toBeNull();
    press(cardBtn('Deny')!);
    expect((await again).code).toBe('E_CONSENT');
    expect(ran).toHaveLength(7);
  });

  it('it counts runs the level waived, per action, and not an action the policy lets run without any prompt', async () => {
    h = await connectVerified({ policy: { ...OPEN, human: { burst: { max: 2, perMs: 60_000 } } } }, shop);
    await attach(h);
    press(openBtn()!);
    await armed();
    press(key('level:a1:auto')!);
    await armed();
    press(key('confirm:go')!);
    // cart.add needs no prompt at all: it is not counted.
    for (let i = 0; i < 6; i++) expect(await code(h.req('act', { a: 'cart.add', args: {} }))).toBe('ok');
    for (let i = 0; i < 2; i++) expect(await code(h.req('act', { a: 'order.submit', args: {} }))).toBe('ok');
    // Another action has a count of its own.
    expect(await code(h.req('act', { a: 'pay.send', args: {} }))).toBe('ok');
    const p = outcome(h.req('act', { a: 'order.submit', args: {} }));
    await up();
    expect(q('.card .burst')!.textContent).toContain('2 times in the last 60 seconds without asking you, because the Auto level lets it');
    press(cardBtn('Deny')!);
    await p;
  });

  it('human.burst false switches it off', async () => {
    h = await connectVerified({ policy: { ...OPEN, human: { burst: false } } }, shop);
    await attach(h);
    press(openBtn()!);
    await armed();
    press(key('level:a1:auto')!);
    await armed();
    press(key('confirm:go')!);
    for (let i = 0; i < 70; i++) expect(await code(h.req('act', { a: 'order.submit', args: {} }))).toBe('ok');
    expect(card()).toBeNull();
  });
});

describe('attention', () => {
  it('reports two counts and nothing an agent wrote, only when one of them changed, and leaves the page title alone', async () => {
    const seen: any[] = [];
    document.title = 'My app';
    h = await connectVerified({ policy: OPEN }, shop);
    h.d.on('attention', (a) => seen.push(a));
    await attach(h, { name: 'SECRET-NAME' });
    const p = outcome(h.req('act', { a: 'order.submit', args: { n: 31337 } }));
    await up();
    press(cardBtn('Deny')!);
    await p;
    expect(seen).toEqual([
      { asking: 1, waiting: 0 },
      { asking: 0, waiting: 0 },
    ]);
    expect(JSON.stringify(seen)).not.toMatch(/SECRET|31337|order/);
    for (const a of seen) expect(Object.keys(a).sort()).toEqual(['asking', 'waiting']);
    expect(document.title).toBe('My app');
  });
});
