// @vitest-environment happy-dom
// SPEC section 16 at the surface: the reference driver in happy-dom, with a hub played by
// hand-built frames that lists 0.1 alone in its challenge. On such a link the driver sends
// nothing that 0.1 does not have and reads nothing of it; what the person sets in the panel
// holds on the page, where every request is checked against it.
//
// The panel is reached through `shadowOf`, a test hook of the reference driver, and the
// person's clicks are events the test marks trusted, as in `levels-surface.test.ts`.
import { afterEach, describe, expect, it } from 'vitest';
import type { Driver } from '@reins/driver';
import { shadowOf } from '../packages/driver/src/overlay.js';
import { connectSurface } from './lib/surface-hub.js';
import type { HubSide } from './lib/surface-hub.js';

let h: HubSide | undefined;
afterEach(() => {
  h?.d.disconnect();
  h = undefined;
  document.body.replaceChildren();
  document.head.replaceChildren();
});

const ALL = ['observe', 'act', 'ui', 'cursor', 'show', 'nav', 'chat'];
const ALL_01 = ['observe', 'act', 'ui', 'cursor', 'show', 'nav'];
const LEVELS = ['strict', 'ask', 'auto', 'bypass'];
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function root(): ShadowRoot {
  const el = Array.from(document.querySelectorAll('*')).find((e) => shadowOf(e) !== undefined);
  if (!el) throw new Error('no overlay host');
  return shadowOf(el)!;
}
const key = (k: string) => Array.from(root().querySelectorAll<HTMLElement>('[data-k]')).find((e) => e.getAttribute('data-k') === k) ?? null;
/** A click by the person. */
function press(el: Element): void {
  const ev = new MouseEvent('click', { bubbles: true });
  Object.defineProperty(ev, 'isTrusted', { value: true });
  el.dispatchEvent(ev);
}
const openPanel = () => press(root().querySelector('.pill .open')!);
const pill = (text: string) => Array.from(root().querySelectorAll('.pill .ctrls button')).find((b) => b.textContent === text)!;

const shop = (d: Driver) => {
  d.action({ name: 'cart.add', description: 'Add an item', risk: 'safe' }, () => ({}));
};
/** The attach request as a hub that speaks 0.2 sends it, with everything 0.2 added to it. */
const attach = (hub: HubSide, scopes = ALL) => hub.ok('attach', { agent: { id: 'a1', name: 'Claude' }, scopes, reason: 'help', levels: LEVELS, decisions: { 'cart.add': 'allow' }, chatRelay: 'on', cred: 'cred-a1' });
/** What the driver sent the hub as events, without those that only say the page changed. */
const sent = (hub: HubSide) => hub.frames.filter((f) => f.t === 'evt' && !['ui', 'nav', 'state'].includes(f.topic)).map((f) => [f.topic, f.d, f.ag]);

describe('SPEC 16: the surface', () => {
  it('VER-6 the surface names in hello the first version of the hub\'s list that it speaks, and says which it speaks while connected', async () => {
    for (const [versions, want] of [
      [undefined, '0.2'],
      [['0.2', '0.1'], '0.2'],
      [['0.1'], '0.1'],
      [['0.1', '0.2'], '0.1'],
      [['0.3', '0.2'], '0.2'],
    ] as Array<[string[] | undefined, string]>) {
      const hub = await connectSurface({}, shop, versions);
      expect(hub.hello.v, JSON.stringify(versions)).toBe(want);
      expect(hub.d.hubProtocol).toBe(want);
      hub.d.disconnect();
      expect(hub.d.hubProtocol).toBeUndefined();
      document.body.replaceChildren();
    }
  });

  it('VER-12 on a hub that lists 0.1 alone the surface grants no chat and reads only the agent, the scopes and the reason of attach: no level beyond ask is offered', async () => {
    h = await connectSurface({}, shop, ['0.1']);
    expect(await attach(h)).toEqual({ scopes: ALL_01, ttlMs: expect.any(Number) });
    expect(await h.code('chat.say', { text: 'hi' })).toBe('E_SCOPE');
    openPanel();
    // `levels` was not read: without a list from the hub, neither auto nor bypass is on offer.
    expect(LEVELS.map((l) => key(`level:a1:${l}`) !== null)).toEqual([true, true, false, false]);
    h.d.disconnect();
    document.body.replaceChildren();

    // The same surface and the same request on a hub that speaks 0.2: chat, and every level the hub lists.
    h = await connectSurface({}, shop);
    expect((await attach(h)).scopes).toEqual(ALL);
    openPanel();
    expect(LEVELS.map((l) => key(`level:a1:${l}`) !== null)).toEqual([true, true, true, true]);
  });

  it('VER-12 on a hub that lists 0.1 alone the surface reports no level and no scope switch, which hold on the page all the same; pause, resume and Stop are sent as in 0.1', async () => {
    h = await connectSurface({}, shop, ['0.1']);
    await attach(h, ['observe', 'act', 'ui']);
    openPanel();
    press(key('level:a1:strict')!);
    press(key('scope:a1:ui')!);
    await sleep(20);
    expect(h.d.agents()[0]).toMatchObject({ level: 'strict', scopes: ['observe', 'act'], granted: ['observe', 'act', 'ui'] });
    // Nothing went to the hub: a 0.1 hub relays a user kind it does not know as it came, and may take any grant event for a revocation.
    expect(sent(h)).toEqual([]);
    // Enforced here, whatever the hub still believes.
    const r = await h.send('ui.click', { h: '#go' });
    expect([r.ok, r.e?.code, r.e?.msg]).toEqual([false, 'E_SCOPE', 'grant lacks scope ui']);
    expect(await h.code('observe')).toBe('ok');

    press(pill('Pause'));
    press(pill('Resume'));
    press(pill('Stop'));
    await sleep(20);
    expect(sent(h)).toEqual([
      ['user', { kind: 'pause' }, undefined],
      ['user', { kind: 'resume' }, undefined],
      ['grant', { kind: 'revoked' }, 'a1'],
    ]);
  });

  it('VER-12 on a hub that lists 0.1 alone the attach answer has no kept; what stays of the person\'s settings stays on the page', async () => {
    // The app answers consent requests itself here, so that the test presses nothing on a card.
    const asked: string[] = [];
    h = await connectSurface({ consent: async (req) => (asked.push(req.kind), true) }, shop, ['0.1']);
    await attach(h, ['observe', 'act']);
    openPanel();
    press(key('level:a1:strict')!);
    await h.ok('detach', { why: 'agent' });
    // `cred` is not read from a 0.1 hub, so the page cannot tell who comes back: it asks, and what was set stays.
    expect(await attach(h, ['observe', 'act'])).toEqual({ scopes: ['observe', 'act'], ttlMs: expect.any(Number) });
    expect(asked).toEqual(['attach']);
    expect(h.d.agents()[0]).toMatchObject({ level: 'strict' });
    expect(sent(h)).toEqual([]);
  });

  it('VER-12 the same on a hub that speaks 0.2 is told: the level, the scopes in force, and kept in the attach answer', async () => {
    h = await connectSurface({}, shop);
    await attach(h, ['observe', 'act', 'ui']);
    openPanel();
    press(key('level:a1:strict')!);
    press(key('scope:a1:ui')!);
    await sleep(20);
    expect(sent(h)).toEqual([
      ['user', { kind: 'level', level: 'strict' }, 'a1'],
      ['grant', { kind: 'scopes', scopes: ['observe', 'act'] }, 'a1'],
    ]);
    await h.ok('detach', { why: 'agent' });
    expect((await attach(h, ['observe', 'act', 'ui'])).kept).toEqual({ level: 'strict', off: ['ui'] });
  });
});
