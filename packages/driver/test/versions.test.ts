// @vitest-environment happy-dom
// Protocol versions at the driver (SPEC 16): which version it speaks with its hub, and what it
// does differently when that hub speaks 0.1. There the driver sends nothing 0.1 does not have
// and reads nothing of it; what the person sets in the panel holds on the page all the same.
import { afterEach, describe, expect, it } from 'vitest';
import type { Scope } from '@reins/core';
import { TEST_KEY, code, connectDriver, overlay, sleep, trusted } from './fake-hub.js';
import type { DriverOptions } from '../src/index.js';
import type { FakeHub } from './fake-hub.js';

let h: FakeHub | undefined;
afterEach(() => {
  h?.d.disconnect();
  h = undefined;
  document.body.replaceChildren();
});

const ALL: Scope[] = ['observe', 'act', 'ui', 'cursor', 'show', 'nav', 'chat'];
const LEVELS = ['strict', 'ask', 'auto', 'bypass'];
const root = () => overlay().root;
const key = (k: string) => Array.from(root().querySelectorAll<HTMLElement>('[data-k]')).find((e) => e.getAttribute('data-k') === k) ?? null;
const press = (el: Element) => el.dispatchEvent(trusted(new MouseEvent('click', { bubbles: true })));
const openPanel = () => press(root().querySelector('.pill .open')!);
const pill = (text: string) => Array.from(root().querySelectorAll('.pill .ctrls button')).find((b) => b.textContent === text)!;

/** A driver on a hub that proved the surface key and lists `versions`. */
const on = (versions?: string[], opts: Partial<DriverOptions> = {}) =>
  connectDriver(
    { key: TEST_KEY, ...opts },
    (d) => {
      d.action({ name: 'cart.add', description: 'Add an item', risk: 'safe' }, () => ({}));
    },
    versions ? { versions } : {},
  );

/** The attach request as a hub that speaks 0.2 sends it: with what 0.2 added to it. */
const attach = (hub: FakeHub, scopes: Scope[] = ALL) =>
  hub.req<{ scopes: Scope[]; ttlMs: number; kept?: unknown }>('attach', { agent: { id: 'a1', name: 'Claude' }, scopes, reason: 'help', levels: LEVELS, decisions: { 'cart.add': 'allow' }, chatRelay: 'on', cred: 'cred-a1' });

const sent = (hub: FakeHub) => hub.events.filter((e) => e.topic !== 'ui' && e.topic !== 'nav' && e.topic !== 'state').map((e) => [e.topic, e.d, e.ag]);

describe('the version the driver speaks with its hub', () => {
  it('is the first one in the hub\'s list that it speaks; hubProtocol says which while the connection is up', async () => {
    for (const [versions, want] of [
      [undefined, '0.2'],
      [['0.2', '0.1'], '0.2'],
      [['0.1'], '0.1'],
      [['0.1', '0.2'], '0.1'],
      [['0.3', '0.2'], '0.2'],
    ] as Array<[string[] | undefined, string]>) {
      const hub = await on(versions);
      expect(hub.hello.v, JSON.stringify(versions)).toBe(want);
      expect(hub.d.hubProtocol).toBe(want);
      hub.d.disconnect();
      expect(hub.d.hubProtocol).toBeUndefined();
      document.body.replaceChildren();
    }
  });
});

describe('with a hub that speaks 0.1', () => {
  it('grants no chat and reads from the attach request only what 0.1 has: no level beyond ask is on offer', async () => {
    h = await on(['0.1']);
    expect((await attach(h)).scopes).toEqual(['observe', 'act', 'ui', 'cursor', 'show', 'nav']);
    expect(await code(h.req('chat.say', { text: 'hi' }))).toBe('E_SCOPE');
    openPanel();
    // `levels` was not read, and without a list from the hub neither auto nor bypass is offered.
    expect(LEVELS.map((l) => key(`level:a1:${l}`) !== null)).toEqual([true, true, false, false]);
    expect(h.d.agents()[0]).toMatchObject({ level: 'ask', scopes: ['observe', 'act', 'ui', 'cursor', 'show', 'nav'] });
    h.d.disconnect();
    document.body.replaceChildren();

    // The same driver and the same request on a hub that speaks 0.2: chat, and every level the hub lists.
    h = await on();
    expect((await attach(h)).scopes).toEqual(ALL);
    openPanel();
    expect(LEVELS.map((l) => key(`level:a1:${l}`) !== null)).toEqual([true, true, true, true]);
  });

  it('sends the hub no level, rule or scope switch, which 0.1 does not have; what the person set holds on the page', async () => {
    h = await on(['0.1']);
    await attach(h, ['observe', 'act', 'ui']);
    openPanel();
    press(key('level:a1:strict')!);
    press(key('scope:a1:ui')!);
    await sleep(20);
    expect(h.d.agents()[0]).toMatchObject({ level: 'strict', scopes: ['observe', 'act'], granted: ['observe', 'act', 'ui'] });
    // The hub was told nothing: it would relay a kind it does not know as it came, and may take any grant event for a revocation.
    expect(sent(h)).toEqual([]);
    // Enforced here, whatever the hub still believes.
    const e = await h.req('ui.click', { h: '#go' }).catch((x) => x);
    expect([e.code, e.message]).toEqual(['E_SCOPE', 'grant lacks scope ui']);
    expect(await code(h.req('observe'))).toBe('ok');

    // What 0.1 has is sent as before: pause, resume, and the end of every grant.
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

  it('answers attach without kept, which 0.1 does not have: what stays of the person\'s settings stays on the page', async () => {
    // The app answers consent requests itself here, so that the test presses nothing on a card.
    const asked: unknown[] = [];
    h = await on(['0.1'], { consent: async (req) => (asked.push(req.kind), true) });
    await attach(h, ['observe', 'act']);
    openPanel();
    press(key('level:a1:strict')!);
    await h.req('detach', { why: 'agent' });
    // `cred` is not read from a 0.1 hub, so the page cannot tell who comes back: it asks, and what was set stays.
    const r = await attach(h, ['observe', 'act']);
    expect(asked).toEqual(['attach']);
    expect(Object.keys(r).sort()).toEqual(['scopes', 'ttlMs']);
    expect(h.d.agents()[0]).toMatchObject({ level: 'strict' });
    expect(sent(h)).toEqual([]);
  });

  it('the same on a hub that speaks 0.2 is told: the level, the scopes in force, and kept in the attach answer', async () => {
    h = await on();
    await attach(h, ['observe', 'act', 'ui']);
    openPanel();
    press(key('level:a1:strict')!);
    press(key('scope:a1:ui')!);
    await sleep(20);
    expect(sent(h)).toEqual([
      ['user', { kind: 'level', level: 'strict' }, 'a1'],
      ['grant', { kind: 'scopes', scopes: ['observe', 'act'] }, 'a1'],
    ]);
    await h.req('detach', { why: 'agent' });
    const r = await attach(h, ['observe', 'act', 'ui']);
    expect(r.kept).toEqual({ level: 'strict', off: ['ui'] });
  });
});
