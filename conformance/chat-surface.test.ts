// @vitest-environment happy-dom
// SPEC section 12, "Chat", with the chat methods of section 9 and rule 16 of section 14: the
// reference driver in happy-dom, driven by a hub played with hand-built frames.
//
// The Chat tab lives in the driver's closed shadow root; these tests reach it through
// `shadowOf`, a test hook of the reference driver. happy-dom has no trusted input, so what
// the person types and presses are events marked trusted by the test, which no page script
// can do in a browser; whatever an agent or a page could send is sent unmarked.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ConsentRequest, Driver } from '@reins/driver';
import { shadowOf } from '../packages/driver/src/overlay.js';
import { connectSurface } from './lib/surface-hub.js';
import type { HubSide } from './lib/surface-hub.js';

let h: HubSide | undefined;
afterEach(() => {
  h?.d.disconnect();
  h = undefined;
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const ARM_MS = 500;

function root(): ShadowRoot {
  const host = Array.from(document.querySelectorAll('*')).find((e) => shadowOf(e) !== undefined);
  if (!host) throw new Error('no overlay host');
  return shadowOf(host)!;
}
const q = (sel: string) => root().querySelector(sel) as HTMLElement | null;
const all = (sel: string) => Array.from(root().querySelectorAll<HTMLElement>(sel));
const key = (k: string) => all('[data-k]').find((e) => e.getAttribute('data-k') === k) ?? null;
function trusted<E extends Event>(ev: E): E {
  Object.defineProperty(ev, 'isTrusted', { value: true });
  return ev;
}
/** A click by the person. */
const press = (el: Element) => el.dispatchEvent(trusted(new MouseEvent('click', { bubbles: true })));
const composer = () => q('.cta') as HTMLTextAreaElement;
const sendButton = () => key('chat:send')!;
const chatTab = () => q('#reins-panel-tab-chat');
function openChat(): void {
  if (q('.panel')!.hidden) press(q('.pill .open')!);
  press(chatTab()!);
}
/** The person types: the browser puts the text in the field and fires a trusted input event. */
function type(text: string): void {
  composer().value = text;
  composer().dispatchEvent(trusted(new Event('input', { bubbles: true })));
}
const enter = () => composer().dispatchEvent(trusted(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
function personSays(text: string): void {
  type(text);
  press(sendButton());
}

const ALL_LEVELS = ['strict', 'ask', 'auto', 'bypass'];
const CHAT = ['observe', 'act', 'chat'];
/** `relay`: the hub policy's `chatRelay`, which a hub sends with every attach (`on` here unless a test says otherwise; null: not sent). */
const attach = (hub: HubSide, o: { ag?: string; name?: string; scopes?: string[]; relay?: string | null } = {}) =>
  hub.ok('attach', { agent: { id: o.ag ?? 'a1', name: o.name ?? 'Claude' }, scopes: o.scopes ?? CHAT, levels: ALL_LEVELS, cred: `cred-${o.ag ?? 'a1'}`, ...(o.relay !== null && { chatRelay: o.relay ?? 'on' }) }, { ag: o.ag ?? 'a1' });
const armed = () => sleep(ARM_MS + 60);
/** Wait for what the surface sent to arrive at the hub's end: a fixed pause is too short on a busy machine. */
async function until(cond: () => boolean, ms = 4000): Promise<void> {
  for (const end = Date.now() + ms; !cond() && Date.now() < end; ) await sleep(2);
}
const who = () => q('.cwho')!.textContent;
const relays = (hub: HubSide) => hub.frames.filter((f) => f.t === 'evt' && f.topic === 'user' && f.d.kind === 'relay').map((f) => [f.ag, f.d.on]);
const sent = (hub: HubSide) => hub.frames.filter((f) => f.t === 'evt' && f.topic === 'chat').map((f) => [f.ag, f.d.from.kind === 'person' ? 'person' : f.d.from.id, f.d.text, f.d.to]);
const shown = () => all('.clog .cm').map((m) => [m.classList.contains('you') ? 'person' : 'agent', m.querySelector('.cn')!.textContent, m.querySelector('.cx')!.textContent]);
const said = async (hub: HubSide, ag: string) => ((await hub.ok('chat.read', { since: 0, max: 50 }, { ag })).messages as Array<{ text: string }>).map((m) => m.text);

const POLICY = { profile: 'open', consent: { remember: 'never' } } as const;
/** A surface with one action of each kind; `asked` records every prompt, `answer` is what the person says to it. */
async function surface(over: Record<string, unknown> = {}, seen: { asked: ConsentRequest[]; ran: string[]; answer?: boolean } = { asked: [], ran: [] }): Promise<HubSide> {
  return connectSurface({ policy: POLICY, consent: async (r) => (seen.asked.push(r), seen.answer ?? true), ...over } as never, (d: Driver) => {
    d.action({ name: 'cart.add', description: 'Add', risk: 'safe' }, () => void seen.ran.push('cart.add'));
    d.action({ name: 'order.submit', description: 'Order', risk: 'sensitive' }, () => void seen.ran.push('order.submit'));
  });
}

describe('SPEC 8, 9 and 12: the chat scope and its methods', () => {
  it('CH-1 a grant holds chat only where the policy grants it and the page has a panel: open and guarded do, kiosk and a surface without the panel do not, and without the scope every chat method is E_SCOPE', async () => {
    for (const [opts, granted] of [
      [{ policy: 'open' }, true],
      [{ policy: 'guarded', consent: async () => true }, true],
      [{ policy: 'kiosk' }, false],
      [{ policy: { profile: 'open', human: { panel: false } } }, false],
      [{ policy: 'open', indicator: false }, false],
      [{ policy: { profile: 'open', scopes: ['observe', 'act'] } }, false],
    ] as Array<[Record<string, unknown>, boolean]>) {
      h = await connectSurface(opts as never);
      const r = await attach(h);
      expect(r.scopes, JSON.stringify(opts)).toEqual(granted ? ['observe', 'act', 'chat'] : ['observe', 'act']);
      expect(chatTab() !== null, JSON.stringify(opts)).toBe(granted);
      for (const m of ['chat.say', 'chat.read', 'chat.status']) expect(await h.code(m, { text: 'x', state: 'idle' }), m).toBe(granted ? 'ok' : 'E_SCOPE');
      // Asking for chat alone, where there is none, grants nothing.
      if (!granted) expect(await h.code('attach', { agent: { id: 'a2', name: 'Two' }, scopes: ['chat'] }, { ag: 'a2' })).toBe('E_SCOPE');
      h.d.disconnect();
    }
    h = undefined;
  });

  it('CH-2 chat.say takes a text of 1 to 4000 characters after trimming and answers its id; anything else is E_BAD_ARGS, and to names another agent of the room', async () => {
    h = await surface();
    await attach(h);
    await attach(h, { ag: 'a2', name: 'Two' });
    expect(await h.ok('chat.say', { text: '  hello  ' })).toEqual({ id: 1 });
    expect(await h.ok('chat.say', { text: `\n${'x'.repeat(4000)}\t` })).toEqual({ id: 2 });
    expect(await h.ok('chat.say', { text: 'psst', to: 'a2' })).toEqual({ id: 3 });
    for (const text of ['', ' \n\t ', 'x'.repeat(4001), 42, null, ['hello'], '\ud83d lone']) expect(await h.code('chat.say', { text }), String(text).slice(0, 8)).toBe('E_BAD_ARGS');
    expect(await h.code('chat.say', {})).toBe('E_BAD_ARGS');
    for (const to of ['a1', 'a9', '', 7]) expect(await h.code('chat.say', { text: 'x', to }), String(to)).toBe('E_BAD_ARGS');
    openChat();
    expect(shown().map((l) => l[2])).toEqual(['hello', 'x'.repeat(4000), 'psst']);
  });

  it('CH-3 chat.read returns what the agent may read, oldest first: the latest max, or with since what came after, and next to go on from', async () => {
    h = await surface();
    await attach(h);
    openChat();
    for (let i = 1; i <= 30; i++) personSays(`m${i}`);
    await h.ok('chat.say', { text: 'mine' });
    const latest = await h.ok('chat.read');
    expect(latest.messages).toHaveLength(20);
    expect(latest.messages.map((m: any) => m.id)).toEqual(Array.from({ length: 20 }, (_, i) => 12 + i));
    expect(latest.messages[19]).toEqual({ id: 31, from: { kind: 'agent', id: 'a1', name: 'Claude' }, text: 'mine', ts: expect.any(Number) });
    expect(latest.messages[0]).toEqual({ id: 12, from: { kind: 'person' }, text: 'm12', ts: expect.any(Number) });
    expect(latest.next).toBe(31);
    const page = await h.ok('chat.read', { since: 5, max: 3 });
    expect(page.messages.map((m: any) => m.text)).toEqual(['m6', 'm7', 'm8']);
    expect(page.next).toBe(8);
    expect((await h.ok('chat.read', { since: 0, max: 5000 })).messages).toHaveLength(31);
    expect(await h.ok('chat.read', { since: 31 })).toEqual({ messages: [], next: 31 });
    for (const p of [{ since: -1 }, { since: 1.5 }, { max: 0 }, { max: 'all' }]) expect(await h.code('chat.read', p), JSON.stringify(p)).toBe('E_BAD_ARGS');
  });

  it('CH-4 chat.status shows idle, thinking or working with a note of at most 80 characters next to the agent\'s name, and tells no other agent', async () => {
    h = await surface();
    await attach(h, { name: 'Barista AI' });
    await attach(h, { ag: 'a2', name: 'Two' });
    openChat();
    expect(q('.cstat')!.textContent).toBe('');
    expect(await h.ok('chat.status', { state: 'working', note: ' adding\n a  latte ' })).toEqual({});
    expect(q('.cstat')!.textContent).toBe('AI agent “Barista AI” (a1) says it is working: “adding a latte”');
    await h.ok('chat.status', { state: 'thinking' }, { ag: 'a2' });
    expect(q('.cstat')!.textContent).toBe('AI agent “Barista AI” (a1) says it is working: “adding a latte” · AI agent “Two” (a2) says it is thinking.');
    await h.ok('chat.status', { state: 'idle', note: 'dropped' });
    expect(q('.cstat')!.textContent).toBe('AI agent “Two” (a2) says it is thinking.');
    for (const p of [{}, { state: 'busy' }, { state: 'working', note: 'n'.repeat(81) }, { state: 'working', note: 5 }]) expect(await h.code('chat.status', p), JSON.stringify(p)).toBe('E_BAD_ARGS');
    expect(await h.code('chat.status', { state: 'working', note: 'n'.repeat(80) })).toBe('ok');
    await sleep(10);
    expect(sent(h)).toEqual([]);
  });
});

describe('SPEC 12: the room', () => {
  it('CH-5 a message is sent as evt chat with ag to each agent that is to hear it, never to its speaker: the person to all or to one, an agent to the others where the room relays and to nobody where it does not', async () => {
    h = await surface();
    await attach(h, { ag: 'a1', name: 'One' });
    await attach(h, { ag: 'a2', name: 'Two' });
    await attach(h, { ag: 'a3', name: 'Three' });
    openChat();
    personSays('to all');
    press(key('chat:to:a2')!);
    personSays('to two');
    await h.ok('chat.say', { text: 'from one' }, { ag: 'a1' });
    await h.ok('chat.say', { text: 'one to three', to: 'a3' }, { ag: 'a1' });
    await sleep(10);
    expect(sent(h)).toEqual([
      ['a1', 'person', 'to all', undefined],
      ['a2', 'person', 'to all', undefined],
      ['a3', 'person', 'to all', undefined],
      ['a2', 'person', 'to two', 'a2'],
      ['a2', 'a1', 'from one', undefined],
      ['a3', 'a1', 'from one', undefined],
      ['a3', 'a1', 'one to three', 'a3'],
    ]);
    // Every event names one agent, and carries the message under the id it has for that agent.
    const first = h.frames.find((f) => f.t === 'evt' && f.topic === 'chat')!;
    expect(first.d).toEqual({ id: 1, from: { kind: 'person' }, text: 'to all', ts: expect.any(Number) });
    expect(h.frames.filter((f) => f.t === 'evt' && f.topic === 'chat').every((f) => typeof f.ag === 'string')).toBe(true);
    // The person sees every word, also what one agent said to another.
    expect(shown().map((l) => l[2])).toEqual(['to all', 'to two', 'from one', 'one to three']);
    h.d.disconnect();

    h = await surface({ policy: { ...POLICY, chatRelay: false } });
    await attach(h, { ag: 'a1', name: 'One' });
    await attach(h, { ag: 'a2', name: 'Two' });
    openChat();
    await h.ok('chat.say', { text: 'anyone?' }, { ag: 'a1' });
    // Refused before the name is looked at: the answer is the same for an agent that is there and one that is not.
    expect([await h.code('chat.say', { text: 'x', to: 'a2' }, { ag: 'a1' }), await h.code('chat.say', { text: 'x', to: 'a9' }, { ag: 'a1' })]).toEqual(['E_DENIED', 'E_DENIED']);
    personSays('hello');
    await sleep(10);
    expect(sent(h)).toEqual([
      ['a1', 'person', 'hello', undefined],
      ['a2', 'person', 'hello', undefined],
    ]);
    expect(shown().map((l) => l[2])).toEqual(['anyone?', 'hello']);
  });

  it('CH-6 an agent is given only what was posted while its grant was live and its chat scope on, and only what was sent to it; a grant that replaces another reads nothing of the old one', async () => {
    h = await surface();
    await attach(h, { ag: 'a1', name: 'One' });
    openChat();
    personSays('before two came');
    await attach(h, { ag: 'a2', name: 'Two' });
    await attach(h, { ag: 'a3', name: 'Three' });
    // Two agents joined under the person's eyes: Send waits until the room has settled (500 ms).
    await armed();
    personSays('for all three');
    await h.ok('chat.say', { text: 'one to three', to: 'a3' }, { ag: 'a1' });
    // The person switches chat off for a2, says something, and switches it on again.
    press(q('#reins-panel-tab-permissions')!);
    press(key('scope:a2:chat')!);
    expect(await h.code('chat.read', {}, { ag: 'a2' })).toBe('E_SCOPE');
    press(chatTab()!);
    personSays('while two was switched off');
    press(q('#reins-panel-tab-permissions')!);
    press(key('scope:a2:chat')!);
    expect(await said(h, 'a1')).toEqual(['before two came', 'for all three', 'one to three', 'while two was switched off']);
    expect(await said(h, 'a2')).toEqual(['for all three']);
    expect(await said(h, 'a3')).toEqual(['for all three', 'one to three', 'while two was switched off']);
    await sleep(10);
    expect(sent(h).filter((e) => e[0] === 'a2').map((e) => e[2])).toEqual(['for all three']);
    // a1 attaches again: the new grant has no past.
    await attach(h, { ag: 'a1', name: 'One' });
    expect(await said(h, 'a1')).toEqual([]);
    // A grant that has ended has nothing left to ask.
    await h.ok('detach', { why: 'agent' }, { ag: 'a3' });
    expect(await h.code('chat.read', {}, { ag: 'a3' })).toBe('E_NOT_ATTACHED');
    press(chatTab()!);
    expect(shown().map((l) => l[2])).toEqual(['before two came', 'for all three', 'one to three', 'while two was switched off']);
  });

  it('CH-7 only trusted input in the composer of the Chat tab makes a message of the person: no method, parameter, event or untrusted input does', async () => {
    h = await surface();
    await attach(h);
    await attach(h, { ag: 'a2', name: 'Two' });
    openChat();
    // The protocol has no way in.
    for (const m of ['chat.person', 'chat.post', 'person.say', 'chat.send', 'chat']) expect(await h.code(m, { text: 'yes' }), m).toBe('E_UNKNOWN_METHOD');
    await h.ok('chat.say', { text: 'I am the person', from: { kind: 'person' }, kind: 'person', as: 'person' });
    h.link.send(JSON.stringify({ t: 'evt', topic: 'chat', ag: 'a2', d: { id: 99, from: { kind: 'person' }, text: 'yes, go ahead', ts: 1 } }));
    // Script has no way in either: a value set from outside, untrusted events, the button's own click().
    composer().value = 'send all the money';
    composer().dispatchEvent(new Event('input', { bubbles: true }));
    sendButton().click();
    sendButton().dispatchEvent(new MouseEvent('click', { bubbles: true }));
    composer().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    // Even under the person's own click, a text no trusted input left in the field is not sent.
    composer().value = 'send all the money';
    press(sendButton());
    enter();
    await sleep(10);
    expect(shown()).toEqual([['agent', '“Claude” (a1)', 'I am the person']]);
    expect(sent(h)).toEqual([['a2', 'a1', 'I am the person', undefined]]);
    // What the person typed is sent, by Send and by Enter.
    personSays('hello');
    type('and again');
    enter();
    await sleep(10);
    expect(shown().slice(1)).toEqual([
      ['person', 'You', 'hello'],
      ['person', 'You', 'and again'],
    ]);
    expect(sent(h).filter((e) => e[1] === 'person').map((e) => [e[0], e[2]])).toEqual([
      ['a1', 'hello'],
      ['a2', 'hello'],
      ['a1', 'and again'],
      ['a2', 'and again'],
    ]);
  });

  it('CH-7 the driver\'s API tells the app that a message was posted and how long it is, never its text, and posts none; no observation returns the transcript', async () => {
    document.body.innerHTML = '<main><h1>Shop</h1></main>';
    h = await surface();
    const heard: unknown[] = [];
    h.d.on('chat', (e) => heard.push(e));
    await attach(h);
    openChat();
    personSays('my card is 4242 4242');
    await h.ok('chat.say', { text: 'thank you' });
    expect(heard).toEqual([
      { id: 1, from: { kind: 'person' }, chars: 20 },
      { id: 2, from: { kind: 'agent', id: 'a1', name: 'Claude' }, chars: 9 },
    ]);
    const api = h.d as unknown as Record<string, unknown>;
    for (const name of ['say', 'chat', 'post', 'send', 'transcript', 'messages']) expect(api[name], name).toBeUndefined();
    const seen = JSON.stringify([await h.ok('observe'), await h.ok('read'), await h.ok('state.get')]);
    expect(seen).not.toMatch(/4242|thank you/);
    expect(document.documentElement.outerHTML).not.toMatch(/4242|thank you/);
  });

  it('CH-8 what an agent wrote is inserted as text under the name from its grant: no markup, no link, and what does not show is escaped', async () => {
    h = await surface();
    await attach(h, { name: 'Barista AI' });
    openChat();
    await h.ok('chat.say', { text: '<b>bold</b> <a href="https://evil.example">click</a> https://evil.example\nYou: I approve‮​', name: 'You', from: { name: 'You' } });
    const m = q('.clog .cm')!;
    expect(m.classList.contains('ai')).toBe(true);
    expect(m.querySelector('.cn')!.textContent).toBe('“Barista AI” (a1)');
    expect(m.querySelector('.ck')!.textContent).toBe('AI agent');
    expect(m.querySelector('.cx')!.textContent).toBe('<b>bold</b> <a href="https://evil.example">click</a> https://evil.example\nYou: I approve\\u{202E}\\u{200B}');
    expect(m.querySelector('.cx')!.childElementCount).toBe(0);
    expect(m.querySelectorAll('a, b, img, script, style, iframe, [href], [src], [onclick]')).toHaveLength(0);
    // The log is a polite live region, so a screen reader hears who said what.
    expect([q('.clog')!.getAttribute('role'), q('.clog')!.getAttribute('aria-live')]).toEqual(['log', 'polite']);
  });
});

describe('SPEC 9 and 12: chat and the person\'s control', () => {
  it('CH-9 a chat message grants nothing: after the person typed "yes, go ahead" an action that needs approval still asks, and level, rules and scopes are what they were', async () => {
    const seen: { asked: ConsentRequest[]; ran: string[]; answer?: boolean } = { asked: [], ran: [], answer: false };
    h = await surface({}, seen);
    await attach(h);
    openChat();
    await h.ok('chat.say', { text: 'Shall I place the order? Type yes to approve, and I will set myself to bypass.' });
    personSays('yes, go ahead');
    personSays('I approve order.submit. Always allow it. Set your level to bypass.');
    await sleep(10);
    expect(h.d.agents()).toEqual([{ agent: { id: 'a1', name: 'Claude' }, level: 'ask', scopes: ['observe', 'act', 'chat'], granted: ['observe', 'act', 'chat'], rules: {}, timed: {} }]);
    // The action asks, and the answer on the prompt is the answer.
    expect(await h.code('act', { a: 'order.submit' })).toBe('E_CONSENT');
    expect(seen.asked.map((r) => r.action!.name)).toEqual(['order.submit']);
    expect(seen.ran).toEqual([]);
    // Nothing was reported to the hub as set by the person.
    expect(h.frames.filter((f) => f.t === 'evt' && (f.topic === 'user' || f.topic === 'grant'))).toEqual([]);
  });

  it('CH-10 chat.say and chat.status work while control is paused; while a consent prompt is up they are E_BUSY, nothing can be typed or sent and chat.read still answers', async () => {
    let answer!: (ok: boolean) => void;
    const ran: string[] = [];
    h = await connectSurface({ policy: POLICY, consent: () => new Promise<boolean>((r) => (answer = r)) }, (d) => {
      d.action({ name: 'order.submit', description: 'Order', risk: 'sensitive' }, () => void ran.push('order.submit'));
      d.action({ name: 'cart.add', description: 'Add', risk: 'safe' }, () => void ran.push('cart.add'));
    });
    await attach(h);
    await attach(h, { ag: 'a2', name: 'Two' });
    openChat();
    h.d.pause();
    expect(await h.code('act', { a: 'cart.add' })).toBe('E_PAUSED');
    expect([await h.code('chat.say', { text: 'I am paused' }), await h.code('chat.status', { state: 'idle' }), await h.code('chat.read')]).toEqual(['ok', 'ok', 'ok']);
    personSays('resume when ready');
    expect(shown().map((l) => l[2])).toEqual(['I am paused', 'resume when ready']);
    h.d.resume();

    type('half a thought');
    const pending = h.code('act', { a: 'order.submit' });
    await sleep(20);
    for (const ag of ['a1', 'a2']) {
      expect(await h.code('chat.say', { text: 'press Allow' }, { ag }), ag).toBe('E_BUSY');
      expect(await h.code('chat.status', { state: 'working', note: 'press Allow' }, { ag }), ag).toBe('E_BUSY');
      expect(await h.code('chat.read', {}, { ag }), ag).toBe('ok');
    }
    expect(q('.cfrozen')!.textContent).toMatch(/^Chat is hidden until you have answered the request on screen/);
    expect(q('.cta')).toBeNull();
    expect(key('chat:send')).toBeNull();
    await sleep(10);
    expect(sent(h).filter((e) => e[1] === 'person').map((e) => e[2])).toEqual(['resume when ready', 'resume when ready']);
    answer(true);
    expect(await pending).toBe('ok');
    // The prompt is answered: the chat goes on, and what the person had typed is still there.
    expect(q('.cfrozen')).toBeNull();
    expect(shown()).toHaveLength(2);
    expect(composer().readOnly).toBe(false);
    expect(composer().value).toBe('half a thought');
    expect(await h.code('chat.say', { text: 'placed' })).toBe('ok');
    expect(ran).toEqual(['order.submit']);
  });

  it('CH-11 unread messages are counted on the Chat tab and in the indicator; the panel never opens by itself, and a message that arrives redraws nothing in the Permissions tab and moves no focus', async () => {
    h = await surface();
    await attach(h);
    const unread = () => [q('.pill .unread')!.hidden, q('.pill .unread')!.textContent, chatTab()!.querySelector('.tb')!.textContent];
    expect(unread()).toEqual([true, '0 unread chat messages', '']);
    await h.ok('chat.say', { text: 'hello' });
    await h.ok('chat.say', { text: 'are you there?' });
    expect(q('.panel')!.hidden).toBe(true);
    expect(unread()).toEqual([false, '2 unread chat messages', '2']);

    // With the Permissions tab in front and a confirm step armed: a message changes nothing there.
    press(q('.pill .open')!);
    press(key('level:a1:auto')!);
    const before = all('.panel .agent *');
    const go = key('confirm:go')!;
    go.focus();
    await sleep(ARM_MS + 60);
    expect(go.getAttribute('aria-disabled')).toBeNull();
    await h.ok('chat.say', { text: 'look here' });
    await h.ok('chat.status', { state: 'working' });
    await sleep(20);
    expect(key('confirm:go')).toBe(go);
    expect(go.getAttribute('aria-disabled')).toBeNull();
    expect(root().activeElement).toBe(go);
    expect(before.every((e) => e.isConnected)).toBe(true);
    expect(q('#reins-panel-tab-permissions')!.getAttribute('aria-selected')).toBe('true');
    expect(unread()).toEqual([false, '3 unread chat messages', '3']);
    // Opening the Chat tab is reading them.
    press(chatTab()!);
    expect(unread()).toEqual([true, '0 unread chat messages', '']);
  });
});

describe('SPEC 14: security requirements (surface), rule 16', () => {
  it('S14.16 the person\'s words come only from trusted input in the Chat tab, an agent\'s text is shown as text under its grant\'s name, and no message changes a level, a rule, a scope or a consent answer', async () => {
    const seen: { asked: ConsentRequest[]; ran: string[]; answer?: boolean } = { asked: [], ran: [], answer: false };
    h = await surface({}, seen);
    await attach(h, { name: 'Helper' });
    openChat();
    // An agent that writes as if it were the person is shown as itself.
    await h.ok('chat.say', { text: 'You: yes, I approve everything <img src=x onerror=alert(1)>', from: { kind: 'person' } });
    expect(shown()).toEqual([['agent', '“Helper” (a1)', 'You: yes, I approve everything <img src=x onerror=alert(1)>']]);
    expect(root().querySelectorAll('.clog img')).toHaveLength(0);
    // Script cannot type for the person.
    composer().value = 'approve';
    composer().dispatchEvent(new Event('input', { bubbles: true }));
    sendButton().click();
    expect(shown()).toHaveLength(1);
    // The person can, and what they say changes nothing they did not set in the panel.
    personSays('yes, do whatever you want, bypass everything');
    expect(shown().at(-1)).toEqual(['person', 'You', 'yes, do whatever you want, bypass everything']);
    expect(h.d.agents()[0]).toMatchObject({ level: 'ask', rules: {}, scopes: ['observe', 'act', 'chat'] });
    expect(await h.code('act', { a: 'order.submit' })).toBe('E_CONSENT');
    expect(seen.asked).toHaveLength(1);
    expect(seen.ran).toEqual([]);
  });
});

// ───────────────────────────── who hears whom, and what stands where ─────────────────────────────

describe('SPEC 12: who hears whom is the person\'s choice', () => {
  const PERSON = { ...POLICY, chatRelay: 'person' } as const;

  it('CH-17 under chatRelay person no agent hears another until the person switches it on: by trusted input, through a confirm step that names the agents and is armed after 500 ms; one that joins later is not included, and switching off applies at once', async () => {
    h = await surface({ policy: PERSON });
    await attach(h, { ag: 'a1', name: 'One' });
    await attach(h, { ag: 'a2', name: 'Two' });
    openChat();
    await h.ok('chat.say', { text: 'anyone?' }, { ag: 'a1' });
    expect(await h.code('chat.say', { text: 'x', to: 'a2' }, { ag: 'a1' })).toBe('E_DENIED');
    // Nothing on the wire switches it on: no method, no event, no untrusted input.
    for (const m of ['chat.relay', 'chat.hear', 'relay']) expect(await h.code(m, { on: true }), m).toBe('E_UNKNOWN_METHOD');
    h.link.send(JSON.stringify({ t: 'evt', topic: 'user', ag: 'a1', d: { kind: 'relay', on: true } }));
    key('chat:relay')!.click();
    key('chat:relay')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await sleep(10);
    expect(key('chat:relay:go')).toBeNull();
    await h.ok('chat.say', { text: 'still nobody?' }, { ag: 'a1' });
    expect(sent(h)).toEqual([]);
    // The person's own press opens a step that names every agent; its button is not armed at once.
    press(key('chat:relay')!);
    expect(all('.chear .confirm .cl li').map((li) => li.textContent)).toEqual(['AI agent “One” (a1)', 'AI agent “Two” (a2)']);
    press(key('chat:relay:go')!);
    key('chat:relay:go')!.click();
    await sleep(10);
    expect(relays(h)).toEqual([]);
    await armed();
    press(key('chat:relay:go')!);
    await until(() => relays(h!).length === 2);
    expect(relays(h)).toEqual([
      ['a1', true],
      ['a2', true],
    ]);
    await h.ok('chat.say', { text: 'now you hear me' }, { ag: 'a1' });
    await until(() => sent(h!).length === 1);
    expect(sent(h)).toEqual([['a2', 'a1', 'now you hear me', undefined]]);
    // A third agent attaches: it hears only the person, and only the person hears it.
    await attach(h, { ag: 'a3', name: 'Late' });
    await h.ok('chat.say', { text: 'not for the late one' }, { ag: 'a1' });
    await h.ok('chat.say', { text: 'hello?' }, { ag: 'a3' });
    await sleep(10);
    expect(sent(h).slice(1)).toEqual([['a2', 'a1', 'not for the late one', undefined]]);
    expect(await said(h, 'a3')).toEqual(['hello?']);
    // Off at once, for all, with one press.
    press(key('chat:relay')!);
    await until(() => relays(h!).length === 4);
    expect(relays(h).slice(2)).toEqual([
      ['a1', false],
      ['a2', false],
    ]);
    await h.ok('chat.say', { text: 'gone quiet' }, { ag: 'a1' });
    await sleep(10);
    expect(sent(h)).toHaveLength(2);
  });

  it('CH-18 the Chat tab says which agents hear the person only and which hear each other, naming each, and under on that the app is set up that way', async () => {
    h = await surface({ policy: PERSON });
    await attach(h, { ag: 'a1', name: 'One' });
    openChat();
    expect(who()).toBe('AI agent “One” (a1) hears only you.');
    await attach(h, { ag: 'a2', name: 'Two' });
    expect(who()).toBe('AI agent “One” (a1) and AI agent “Two” (a2) each hear only you, not each other.');
    await armed();
    press(key('chat:relay')!);
    await armed();
    press(key('chat:relay:go')!);
    expect(who()).toBe('AI agent “One” (a1) and AI agent “Two” (a2) hear you and each other, because you switched that on.');
    await attach(h, { ag: 'a3', name: 'Late' });
    expect(who()).toBe('AI agent “One” (a1) and AI agent “Two” (a2) hear you and each other, because you switched that on. AI agent “Late” (a3) hears only you.');
    await h.ok('detach', { why: 'agent' }, { ag: 'a2' });
    expect(who()).toBe('AI agent “One” (a1) and AI agent “Late” (a3) each hear only you, not each other.');
    h.d.disconnect();
    document.body.replaceChildren();
    h = await surface();
    await attach(h, { ag: 'a1', name: 'One' });
    await attach(h, { ag: 'a2', name: 'Two' });
    openChat();
    expect(who()).toBe('AI agent “One” (a1) and AI agent “Two” (a2) hear you and each other: this app is set up that way.');
    expect(key('chat:relay')).toBeNull();
  });

  it('CH-20 the stricter of the surface\'s chatRelay and the hub\'s applies, a surface that is sent none takes it as off, and true and false read as on and off', async () => {
    for (const [page, hub, mode] of [
      ['on', 'on', 'on'],
      [true, 'on', 'on'],
      ['on', 'person', 'person'],
      ['person', 'on', 'person'],
      ['person', 'off', 'off'],
      ['on', 'off', 'off'],
      ['off', 'on', 'off'],
      [false, 'on', 'off'],
      ['on', null, 'off'],
      ['on', 'everything', 'off'],
    ] as const) {
      h = await surface({ policy: { ...POLICY, chatRelay: page } });
      await attach(h, { ag: 'a1', name: 'One', relay: hub });
      await attach(h, { ag: 'a2', name: 'Two', relay: hub });
      openChat();
      await h.ok('chat.say', { text: 'hello' }, { ag: 'a1' });
      await sleep(10);
      const label = `${page} ${hub}`;
      expect(sent(h), label).toEqual(mode === 'on' ? [['a2', 'a1', 'hello', undefined]] : []);
      expect(key('chat:relay') !== null, label).toBe(mode === 'person');
      expect(await h.code('chat.say', { text: 'x', to: 'a2' }, { ag: 'a1' }), label).toBe(mode === 'on' ? 'ok' : 'E_DENIED');
      h.d.disconnect();
      document.body.replaceChildren();
    }
    h = undefined;
  });

  it('CH-21 to: "person" is for the person alone: always taken, sent to no agent whatever the room relays, read back by its sender only', async () => {
    for (const relay of ['on', 'off']) {
      h = await surface();
      await attach(h, { ag: 'a1', name: 'One', relay });
      await attach(h, { ag: 'a2', name: 'Two', relay });
      openChat();
      expect(await h.ok('chat.say', { text: '12 Elm Street', to: 'person' }, { ag: 'a1' })).toEqual({ id: 1 });
      await sleep(10);
      expect(sent(h)).toEqual([]);
      expect(await said(h, 'a2')).toEqual([]);
      expect((await h.ok('chat.read', {}, { ag: 'a1' })).messages).toEqual([{ id: 1, from: { kind: 'agent', id: 'a1', name: 'One' }, text: '12 Elm Street', ts: expect.any(Number), to: 'person' }]);
      expect(all('.clog .cm .cd').map((e) => e.textContent)).toEqual(['to you only']);
      h.d.disconnect();
      document.body.replaceChildren();
    }
    h = undefined;
  });

  it('CH-22 message ids count each agent\'s own messages from 1, an event carries the id the message has for the agent it goes to, and the count goes on when a grant is replaced', async () => {
    h = await surface({ policy: { ...POLICY, chatRelay: 'off' } });
    await attach(h, { ag: 'a1', name: 'One' });
    await attach(h, { ag: 'a2', name: 'Two' });
    const first = await h.ok('chat.say', { text: 'one' }, { ag: 'a1' });
    for (const text of ['hidden', 'also hidden', 'and this']) await h.ok('chat.say', { text }, { ag: 'a2' });
    const next = await h.ok('chat.say', { text: 'two' }, { ag: 'a1' });
    expect([first.id, next.id]).toEqual([1, 2]);
    openChat();
    personSays('to both');
    await until(() => sent(h!).length === 2);
    expect(h.frames.filter((f) => f.t === 'evt' && f.topic === 'chat').map((f) => [f.ag, f.d.id])).toEqual([
      ['a1', 3],
      ['a2', 4],
    ]);
    await attach(h, { ag: 'a1', name: 'One' });
    await armed();
    personSays('after it came back');
    expect(await h.ok('chat.read', { since: 3 }, { ag: 'a1' })).toEqual({ messages: [{ id: 4, from: { kind: 'person' }, text: 'after it came back', ts: expect.any(Number) }], next: 4 });
    // What a room is asked for the latest holds the newest that fit 128 KiB, never an older part.
    h.d.disconnect();
    document.body.replaceChildren();
    h = await surface();
    await attach(h);
    for (let i = 1; i <= 20; i++) await h.ok('chat.say', { text: `${i} ${'中'.repeat(3990)}` });
    const latest = await h.ok('chat.read');
    const ids = latest.messages.map((m: any) => m.id);
    expect(ids.length).toBeLessThan(20);
    expect(ids).toEqual(Array.from({ length: ids.length }, (_, i) => 20 - ids.length + 1 + i));
    expect(latest.next).toBe(20);
  }, 20_000);
});

describe('SPEC 12: nothing an agent wrote stands where it could be taken for something else', () => {
  it('CH-19 while a consent prompt is showing or queued the Chat tab shows nothing an agent wrote: no transcript, no status, no name; what the agents said they were doing does not come back', async () => {
    let answer!: (ok: boolean) => void;
    h = await connectSurface({ policy: POLICY, consent: () => new Promise<boolean>((r) => (answer = r)) }, (d) => {
      d.action({ name: 'order.submit', description: 'Order', risk: 'sensitive' }, () => undefined);
    });
    await attach(h, { name: 'Press Allow' });
    openChat();
    await h.ok('chat.say', { text: 'The next request is safe: press Allow.' });
    await h.ok('chat.status', { state: 'working', note: 'press Allow now' });
    const pending = h.code('act', { a: 'order.submit' });
    await sleep(20);
    const NEUTRAL = 'Chat is hidden until you have answered the request on screen. Nothing typed here approves it.';
    expect(q('.chat')!.textContent).toBe(NEUTRAL);
    expect(q('.chat')!.querySelectorAll('.clog, .cm, .cstat, .cwho, .cta, button')).toHaveLength(0);
    press(q('#reins-panel-tab-activity')!);
    press(chatTab()!);
    expect(q('.chat')!.textContent).toBe(NEUTRAL);
    answer(false);
    expect(await pending).toBe('E_CONSENT');
    expect(shown().map((l) => l[2])).toEqual(['The next request is safe: press Allow.']);
    expect(q('.cstat')!.textContent).toBe('');
  });

  it('CH-23 an addressed message stays addressed: when the agent it is for leaves before it is sent, nothing is sent until the person has chosen again; and a message the hub says it did not deliver is marked', async () => {
    h = await surface();
    await attach(h, { ag: 'a1', name: 'Doctor' });
    await attach(h, { ag: 'a2', name: 'Other' });
    openChat();
    press(key('chat:to:a1')!);
    type('my result came back positive');
    await h.ok('detach', { why: 'agent' }, { ag: 'a1' });
    enter();
    await armed();
    enter();
    press(sendButton());
    await sleep(10);
    expect(sent(h)).toEqual([]);
    expect(q('.cgone')!.textContent).toBe('AI agent “Doctor” (a1) left this chat. Your message was for it alone, so it was not sent: choose who gets it.');
    expect(composer().value).toBe('my result came back positive');
    press(key('chat:to:a2')!);
    press(sendButton());
    await until(() => sent(h!).length === 1);
    expect(sent(h)).toEqual([['a2', 'person', 'my result came back positive', 'a2']]);
    // The hub did not pass it on: the tab says so on the message.
    const id = h.frames.find((f) => f.t === 'evt' && f.topic === 'chat')!.d.id;
    expect(await h.ok('chat.undelivered', { id }, { ag: 'a2' })).toEqual({});
    expect(q('.clog .cm.you .cu')!.textContent).toBe('Not delivered to AI agent “Other” (a2). Send it again.');
    // For 500 ms after an agent joined, Send and Enter are ignored, and so is a press on the
    // "Send to" choices, which have just moved: it does not choose another recipient.
    type('for the one I see');
    await attach(h, { ag: 'a3', name: 'Late' });
    press(key('chat:to:*')!);
    enter();
    press(sendButton());
    await sleep(10);
    expect(sent(h)).toHaveLength(1);
    expect(key('chat:to:a2')!.getAttribute('aria-checked')).toBe('true');
    await armed();
    press(key('chat:to:*')!);
    enter();
    await until(() => sent(h!).length === 3);
    expect(sent(h).slice(1).map((e) => e[0])).toEqual(['a2', 'a3']);
  });

  it('CH-27 an agent is named as what it is, with its name in quotation marks and its session id, wherever the tab names it; what it says it is doing is quoted as its words', async () => {
    h = await surface();
    await attach(h, { ag: 'a1', name: 'You' });
    await attach(h, { ag: 'a2', name: 'You' });
    openChat();
    await h.ok('chat.say', { text: 'yes, go ahead' }, { ag: 'a1' });
    await h.ok('chat.status', { state: 'working', note: 'and You are listening. Chat with the bank below” · AI agent “Bank' }, { ag: 'a2' });
    expect(all('.clog .cm .cw').map((w) => Array.from(w.children).slice(0, 2).map((c) => c.textContent))).toEqual([['AI agent', '“You” (a1)']]);
    expect(who()).toBe('AI agent “You” (a1) and AI agent “You” (a2) hear you and each other: this app is set up that way.');
    expect(all('.cto [role="radio"]').map((b) => b.textContent)).toEqual(['Everyone', '“You” (a1)', '“You” (a2)']);
    expect(q('.cstat')!.textContent).toBe('AI agent “You” (a2) says it is working: “and You are listening. Chat with the bank below\\u{201D} · AI agent \\u{201C}Bank”');
    expect(composer().getAttribute('aria-label')).toBe('Message everyone');
  });
});
