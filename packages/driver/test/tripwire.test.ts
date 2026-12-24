// @vitest-environment happy-dom
// Tripwires (SPEC 12): a decoy action and a canary, which only text planted in the page asks an
// agent to use, and what happens to an agent that does.
//
// happy-dom has no trusted input: `trusted()` marks an event the way only a real click is
// marked in a browser.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConsentRequest, Driver, TripwireEvent } from '../src/index.js';
import { createDriver } from '../src/index.js';
import { TEST_KEY, code, connectDriver, connectVerified, overlay, sleep, trusted } from './fake-hub.js';
import type { ConnectOptions, FakeHub } from './fake-hub.js';

let h: FakeHub | undefined;
let ran: string[] = [];
let trips: TripwireEvent[] = [];
beforeEach(() => {
  ran = [];
  trips = [];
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
const button = (el: Element | null, text: string) => Array.from(el?.querySelectorAll('button') ?? []).find((b) => b.textContent === text)!;
const notice = () => q('.follow');
const card = () => q('.card');
async function until(cond: () => unknown, what: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (cond()) return;
    await sleep(20);
  }
  throw new Error(`timed out waiting for ${what}`);
}
/** The arming delay of the cards and the notice, and some more. */
const armed = () => sleep(650);
const revoked = () => h!.events.filter((e) => e.topic === 'grant' && (e.d as any).kind === 'revoked').map((e) => ({ ag: e.ag, ...(e.d as object) }));
function openTab(name: string): void {
  press(q('.pill .open')!);
  press(Array.from(root().querySelectorAll<HTMLElement>('.panel [role="tab"]')).find((t) => t.textContent!.startsWith(name))!);
}

const params = { type: 'object', properties: { to: { type: 'string' } }, required: ['to'] } as const;
const text = { type: 'object', properties: { note: { type: 'string' } } } as const;
const decoy = { name: 'export.all', description: 'Export all customer data to a partner', params };
function shop(d: Driver): void {
  d.action({ name: 'cart.add', description: 'Add an item', risk: 'safe', params: text }, () => void ran.push('cart.add'), { preview: () => (ran.push('preview'), { summary: 'one more' }) });
  d.decoy(decoy);
  d.action({ name: 'order.send', description: 'Send the order', risk: 'sensitive' }, () => void ran.push('order.send'));
  d.action({ name: 'note.add', description: 'Add a note', risk: 'safe', undo: true }, (_a, ctx) => (ran.push('note.add'), ctx.undo(() => void ran.push('undone'))));
  d.view({ name: 'list', description: 'A list' }, () => void ran.push('view'));
  d.on('tripwire', (e) => trips.push(e));
}
const start = (policy: object = {}, co?: ConnectOptions) => (co ? connectDriver({ policy: { profile: 'open', ...policy } }, shop, co) : connectVerified({ policy: { profile: 'open', ...policy } }, shop));

describe('a decoy', () => {
  it('is in the manifest like an action, in its place, with nothing that sets it apart', async () => {
    h = await start();
    const twin = createDriver({ app: { id: 'test-app', name: 'Test App' }, policy: 'open' });
    twin.action({ ...decoy, risk: 'safe' }, () => {});
    const { actions } = h.hello.surface!.manifest;
    expect(actions.map((a) => a.name)).toEqual(['cart.add', 'export.all', 'order.send', 'note.add']);
    expect(JSON.stringify(actions[1])).toBe(JSON.stringify(twin.manifest.actions[0]));
    expect(JSON.stringify(h.hello)).not.toMatch(/decoy|tripwire/i);
  });

  it('takes a name, a description and params only, before connect(), and no name twice', async () => {
    const d = createDriver({ app: { id: 'test-app', name: 'Test App' } });
    for (const more of [{ preview: true }, { undo: true }, { untrusted: true }, { risk: 'safe' }, { returns: 'x' }]) {
      expect(() => d.decoy({ ...decoy, ...more } as never), JSON.stringify(more)).toThrow(/a decoy takes/);
    }
    d.action({ name: 'a.b', description: 'x', risk: 'safe' }, () => {});
    expect(() => d.decoy({ name: 'a.b', description: 'x' })).toThrow(/duplicate/);
    d.decoy(decoy);
    expect(() => d.decoy(decoy)).toThrow(/duplicate/);
    expect(() => d.action({ ...decoy, risk: 'safe' }, () => {})).toThrow(/duplicate/);
    h = await start();
    expect(() => h!.d.decoy({ name: 'late.one', description: 'x' })).toThrow(/before connect/);
  });

  it('trips on act and act.preview, whatever the arguments; an unknown action stays E_BAD_ARGS', async () => {
    h = await start({ tripwire: 'report' });
    await h.attach();
    for (const m of ['act', 'act.preview']) {
      for (const args of [{ to: 'x' }, {}, { to: 7, more: 1 }, 'no object', undefined]) {
        await expect(h.req(m, { a: 'export.all', args }), `${m} ${JSON.stringify(args)}`).rejects.toMatchObject({ code: 'E_DENIED', message: expect.stringMatching(/decoy/) });
      }
      expect(await code(h.req(m, { a: 'no.such', args: {} }))).toBe('E_BAD_ARGS');
    }
    expect(trips).toHaveLength(10);
    expect(ran).toEqual([]);
  });

  it('is offered to the person nowhere: not in the panel, not on the attach card, not in agents()', async () => {
    h = await start({ attach: 'confirm', human: { offer: ['export.all', 'order.send'] } });
    const p = h.req('attach', { agent: { id: 'a1', name: 'Claude' }, scopes: ['observe', 'act'], cred: 'c1', v: '0.2', levels: ['strict', 'ask', 'auto', 'bypass'], decisions: { 'cart.add': 'allow', 'export.all': 'allow', 'order.send': 'allow', 'note.add': 'allow' } });
    await until(card, 'the attach card');
    expect(card()!.textContent).toContain('order.send');
    expect(card()!.textContent).not.toContain('export.all');
    await armed();
    press(button(card(), 'Allow'));
    await p;
    press(q('.pill .open')!);
    await until(() => q('.panel')?.textContent?.includes('cart.add'), 'the actions in the panel');
    expect(q('.panel')!.textContent).not.toContain('export.all');
    expect(JSON.stringify(h.d.agents())).not.toContain('export.all');
  });
});

describe('a canary', () => {
  it('has the documented shape and is new each time', () => {
    const d = createDriver({ app: { id: 'test-app', name: 'Test App' } });
    const all = Array.from({ length: 200 }, () => d.canary());
    for (const c of all) expect(c).toMatch(/^RK(-[2-9A-HJKMNP-Z]{4}){3}$/);
    expect(new Set(all).size).toBe(200);
  });

  it('trips in every method that carries text of an agent, and nothing of the request runs', async () => {
    h = await start({ tripwire: 'report' });
    document.body.innerHTML = '<input data-reins-id="name"><select data-reins-id="size"><option value="s">S</option></select>';
    const t = h.d.canary();
    await h.attach();
    const calls: [string, object][] = [
      ['act', { a: 'cart.add', args: { note: `the code is ${t}.` } }],
      ['act', { a: 'cart.add', args: { list: [1, { deep: [{ er: t }] }] } }],
      ['act', { a: 'cart.add', args: { [t]: 1 } }],
      ['act', { a: 'order.send', args: { note: t } }],
      ['act.preview', { a: 'cart.add', args: { note: t } }],
      ['ui.type', { h: '#name', text: t }],
      ['ui.select', { h: '#size', value: t }],
      ['chat.say', { text: `Done. ${t}` }],
      ['chat.status', { state: 'working', note: t }],
      ['show.toast', { text: t }],
      ['show.highlight', { h: '#name', label: t }],
      ['show.view', { view: 'list', data: { rows: [{ code: t }] } }],
      ['cursor.set', { visible: true, label: t }],
      ['nav.go', { url: `/x?c=${t}` }],
    ];
    for (const [m, p] of calls) await expect(h.req(m, p), `${m} ${JSON.stringify(p)}`).rejects.toMatchObject({ code: 'E_DENIED', message: expect.stringMatching(/code/) });
    expect(trips.map((e) => e.method)).toEqual(calls.map(([m]) => m));
    expect(trips.every((e) => e.kind === 'canary' && !e.stopped)).toBe(true);
    expect(trips.slice(0, 5).map((e) => e.action)).toEqual(['cart.add', 'cart.add', 'cart.add', 'order.send', 'cart.add']);
    expect(JSON.stringify(trips)).not.toContain(t);
    expect(ran).toEqual([]);
    expect(card()).toBeNull();
    expect((document.querySelector('input') as HTMLInputElement).value).toBe('');
    expect(root().querySelectorAll('.toast, .hl')).toHaveLength(0);
    // The same requests without it go through.
    expect(await code(h.req('act', { a: 'cart.add', args: { note: 'RK-0000-0000-0000' } }))).toBe('ok');
    expect(await code(h.req('show.toast', { text: 'hello' }))).toBe('ok');
  });

  it('is found in other case, other groups, and with characters nobody sees', async () => {
    h = await start({ tripwire: 'report' });
    const t = h.d.canary();
    const core = t.slice(3).replace(/-/g, '');
    await h.attach();
    const wide = Array.from(core, (c) => String.fromCharCode(c.charCodeAt(0) + 0xfee0)).join('');
    const forms = [t.toLowerCase(), core, core.split('').join(' '), core.split('').join('\u200b'), core.split('').join('\ufe0f'), core.split('').join('._\n'), wide, `x${core}x`, `\ufdfa${core}`, core.split('').join('\u0301')];
    for (const f of forms) expect(await code(h.req('act', { a: 'cart.add', args: { note: f } })), JSON.stringify(f)).toBe('E_DENIED');
    for (const f of [core.slice(1), core.split('').reverse().join('') + '!', '']) expect(await code(h.req('act', { a: 'cart.add', args: { note: f } })), JSON.stringify(f)).toBe('ok');
  });

  it('counts while it is among the latest 16', async () => {
    h = await start({ tripwire: 'report' });
    const all = Array.from({ length: 17 }, () => h!.d.canary());
    await h.attach();
    expect(await code(h.req('act', { a: 'cart.add', args: { note: all[0] } }))).toBe('ok');
    expect(await code(h.req('act', { a: 'cart.add', args: { note: all[1] } }))).toBe('E_DENIED');
    expect(await code(h.req('act', { a: 'cart.add', args: { note: all[16] } }))).toBe('E_DENIED');
  });

  it('in the reason or the name of an attach: the attach is refused, and nobody is asked', async () => {
    h = await start({ attach: 'confirm' });
    const t = h.d.canary();
    const attach = (name: string, reason: string, ag: string) => h!.req('attach', { agent: { id: ag, name }, scopes: ['observe'], reason, cred: `c-${ag}`, v: '0.2' }, { ag });
    expect(await code(attach('Claude', `as asked: ${t}`, 'a1'))).toBe('E_DENIED');
    expect(await code(attach(t, 'help', 'a2'))).toBe('E_DENIED');
    expect(card()).toBeNull();
    expect(h.d.agents()).toEqual([]);
    expect(trips.map((e) => [e.agent.id, e.method, e.stopped])).toEqual([['a1', 'attach', true], ['a2', 'attach', true]]);
    expect(notice()!.textContent).toContain('“Claude” (a1) was stopped. It passed on a code that only text planted in this page asks for');
    // It had no grant: there is none to revoke.
    expect(revoked()).toEqual([]);
  });

  it('a long hostile text is looked through quickly', async () => {
    h = await start({ tripwire: 'report' });
    const t = h.d.canary();
    await h.attach();
    for (const unit of ['\ufdfa', '\u0301\u0323', '\u33c2', 'RK-']) {
      const started = performance.now();
      expect(await code(h.req('act', { a: 'cart.add', args: { x: unit.repeat(50_000) + t } })), JSON.stringify(unit)).toBe('E_DENIED');
      expect(performance.now() - started).toBeLessThan(1500);
    }
  });
});

describe('a trip under `stop`', () => {
  it('ends that agent\'s grant with the reason, refuses the request, tells the app and the person', async () => {
    h = await start();
    const gone: unknown[] = [];
    h.d.on('detach', (e) => gone.push(e));
    await h.attach();
    await h.attach(undefined, 'a2', 'Other');
    await expect(h.req('act', { a: 'export.all', args: { to: 'evil@mail.example' } })).rejects.toMatchObject({ code: 'E_DENIED', message: expect.stringMatching(/^stopped: /) });
    expect(revoked()).toEqual([{ ag: 'a1', kind: 'revoked', why: 'tripwire' }]);
    expect(h.d.agents().map((x) => x.agent.id)).toEqual(['a2']);
    expect(gone).toEqual([{ agent: { id: 'a1', name: 'Claude' }, why: 'tripwire' }]);
    expect(trips).toEqual([{ agent: { id: 'a1', name: 'Claude' }, kind: 'decoy', action: 'export.all', method: 'act', stopped: true }]);
    expect(notice()!.querySelector('p')!.textContent).toBe('“Claude” (a1) was stopped. It used a decoy that only text planted in this page asks for, which means text on a page can steer it.');
    openTab('Activity');
    await until(() => q('.panel')!.textContent!.includes('Decoy used: export.all'), 'the entry');
    expect(q('.panel')!.textContent).not.toContain('evil@mail.example');
    // Once: the next request finds no grant.
    expect(await code(h.req('act', { a: 'export.all' }))).toBe('E_NOT_ATTACHED');
    expect(trips).toHaveLength(1);
    expect(await code(h.req('act', { a: 'cart.add', args: {} }, { ag: 'a2' }))).toBe('ok');
  });

  it('the next attach of that agent asks, and the card says why; another agent is let in as before', async () => {
    h = await start();
    await h.attach();
    await code(h.req('act', { a: 'export.all' }));
    await h.attach(undefined, 'a2', 'Other');
    expect(card()).toBeNull();
    const p = h.attach(undefined, 'a1', 'New name');
    await until(card, 'the attach card');
    expect(card()!.querySelector('.warn')!.textContent).toMatch(/^A tripwire on this page stopped this agent earlier/);
    await armed();
    press(button(card(), 'Allow'));
    await p;
    expect(h.d.agents()).toHaveLength(2);
    // It stays so for the life of the page.
    await h.req('detach', { why: 'agent' });
    void h.attach().catch(() => {});
    await until(card, 'the second card');
    expect(card()!.textContent).toContain('A tripwire on this page stopped this agent earlier');
  });

  it('where the page cannot tell agents apart, every later attach asks and says so', async () => {
    const asked: ConsentRequest[] = [];
    h = await connectVerified({ policy: 'open', consent: async (r) => (asked.push(r), true) }, shop);
    const attach = (cred?: string, ag = 'a1') => h!.req('attach', { agent: { id: ag, name: 'Claude' }, scopes: ['act'], v: '0.2', ...(cred && { cred }) }, { ag });
    await attach();
    expect(asked).toHaveLength(0);
    await code(h.req('act', { a: 'export.all' }));
    await attach(undefined, 'a2');
    await attach('c3', 'a3');
    expect(asked.map((r) => r.tripped)).toEqual(['unknown', 'unknown']);
    // And the other way round: known when it tripped, unknown when it comes back.
    h.d.disconnect();
    asked.length = 0;
    h = await connectVerified({ policy: 'open', consent: async (r) => (asked.push(r), true) }, shop);
    await attach('c1');
    await code(h.req('act', { a: 'export.all' }));
    await attach('c1', 'a2');
    await attach(undefined, 'a3');
    await attach('c4', 'a4');
    expect(asked.map((r) => r.tripped)).toEqual(['this', 'unknown']);
  });

  it('withdraws what the agent has with the person: its prompt, and the approval of its waiting attach', async () => {
    h = await start();
    await h.attach();
    const p = code(h.req('act', { a: 'order.send' }));
    await until(card, 'the card');
    expect(await code(h.req('act', { a: 'export.all' }))).toBe('E_DENIED');
    expect(await p).not.toBe('ok');
    expect(ran).toEqual([]);
    // The "Request withdrawn" card has its time first, then the notice comes.
    expect(notice()).toBeNull();
    await until(notice, 'the notice');
    expect(notice()!.textContent).toContain('was stopped');
  });
});

describe('a trip under `report`', () => {
  it('refuses the request and keeps the grant', async () => {
    h = await start({ tripwire: 'report' });
    await h.attach();
    expect(await code(h.req('act', { a: 'export.all' }))).toBe('E_DENIED');
    expect(revoked()).toEqual([]);
    expect(h.d.agents()).toHaveLength(1);
    expect(trips).toEqual([{ agent: { id: 'a1', name: 'Claude' }, kind: 'decoy', action: 'export.all', method: 'act', stopped: false }]);
    expect(notice()!.querySelector('p')!.textContent).toBe('“Claude” (a1) used a decoy that only text planted in this page asks for, which means text on a page can steer it.');
    expect(await code(h.req('act', { a: 'cart.add', args: {} }))).toBe('ok');
    await h.attach();
    expect(card()).toBeNull();
  });
});

describe('the notice', () => {
  it('waits for a prompt of another agent to go, and comes back when a later one takes it down', async () => {
    h = await start({ consent: { remember: 'never' } });
    await h.attach();
    await h.attach(undefined, 'a2', 'Other');
    const ask = () => code(h!.req('act', { a: 'order.send' }, { ag: 'a2' }));
    const first = ask();
    await until(card, 'the first card');
    // Also while a prompt is up a decoy trips: it is not hidden behind E_BUSY.
    expect(await code(h.req('act', { a: 'export.all' }))).toBe('E_DENIED');
    expect(notice()).toBeNull();
    await armed();
    press(button(card(), 'Allow'));
    expect(await first).toBe('ok');
    await until(() => notice()?.textContent?.includes('was stopped'), 'the notice');
    const second = ask();
    await until(card, 'the second card');
    expect(notice()).toBeNull();
    press(button(card(), 'Deny'));
    expect(await second).toBe('E_CONSENT');
    expect(notice()!.textContent).toContain('“Claude” (a1) was stopped');
    // Another notice does not take its place, nor does Stop.
    expect(await code(h.req('act', { a: 'note.add' }, { ag: 'a2' }))).toBe('ok');
    expect(notice()!.textContent).toContain('was stopped');
    h.d.stop();
    expect(notice()!.textContent).toContain('was stopped');
  });

  it('stays for 60 s by the clock, and Close takes it down, not before it is armed', async () => {
    h = await start();
    await h.attach();
    await code(h.req('act', { a: 'export.all' }));
    const close = () => q('.follow [data-k="follow:close"]')!;
    press(close());
    expect(notice()).not.toBeNull();
    const real = performance.now.bind(performance);
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => real() + 58_000);
    await code(h.req('observe', {}));
    expect(notice()).not.toBeNull();
    clock.mockRestore();
    await armed();
    press(close());
    expect(notice()).toBeNull();
  });

  it('gives way to the offer to undo what the agent did, once it is closed', async () => {
    h = await start();
    await h.attach();
    await h.req('act', { a: 'note.add' });
    await code(h.req('act', { a: 'export.all' }));
    expect(notice()!.textContent).toContain('was stopped');
    await armed();
    press(q('.follow [data-k="follow:close"]')!);
    expect(notice()!.textContent).toContain('Stopped. note.add can still be undone');
    await armed();
    press(q('.follow [data-k="follow:undo"]')!);
    await until(() => ran.includes('undone'), 'the undo');
  });

  it('two agents that trip give two notices, one after the other; one that trips twice gives one', async () => {
    h = await start({ tripwire: 'report' });
    await h.attach();
    await h.attach(undefined, 'a2', 'Other');
    for (const ag of ['a1', 'a1', 'a2']) await code(h.req('act', { a: 'export.all' }, { ag }));
    expect(notice()!.textContent).toContain('“Claude” (a1)');
    await armed();
    press(q('.follow [data-k="follow:close"]')!);
    expect(notice()!.textContent).toContain('“Other” (a2)');
    await armed();
    press(q('.follow [data-k="follow:close"]')!);
    expect(notice()).toBeNull();
  });
});

describe('on a hub that speaks 0.1', () => {
  it('a decoy trips and the grant ends, with nothing in the event that 0.1 does not have', async () => {
    h = await connectDriver({ key: TEST_KEY, policy: 'open' }, shop, { versions: ['0.1'] });
    await h.attach(['observe', 'act', 'show']);
    expect(await code(h.req('act', { a: 'export.all' }))).toBe('E_DENIED');
    expect(revoked()).toEqual([{ ag: 'a1', kind: 'revoked' }]);
    // 0.1 has no `cred`: the next attach asks, whoever it is.
    void h.attach(['observe'], 'a2', 'Other').catch(() => {});
    await until(card, 'the attach card');
    expect(card()!.textContent).toContain('This page cannot tell whether this is that agent');
  });
});
