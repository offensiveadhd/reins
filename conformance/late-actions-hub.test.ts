// SPEC sections 5, 7 and 16: actions that come and go while a surface is connected
// (`manifest.update`), at the hub. Black-box against a hub on port 0; agents and surfaces are
// raw sockets.
import { afterEach, describe, expect, it } from 'vitest';
import { b64url, sha256 } from './lib/wire.js';
import type { Frame } from './lib/wire.js';
import { canonicalJson } from './lib/canon.js';
import { ORIGIN, startTestHub, testManifest, until } from './lib/hub.js';
import type { TestHub } from './lib/hub.js';

let t: TestHub | undefined;
afterEach(async () => {
  await t?.close();
  t = undefined;
});

const def = (name: string, over: object = {}) => ({ name, description: `Does ${name}`, risk: 'safe', ...over });
const update = 'manifest.update';
const hello = (m: object) => ({ surface: { manifest: m, url: `${ORIGIN}/menu`, title: 'Brew' } });
const told = (x: { frames: Frame[] }) => x.frames.filter((f) => f.t === 'evt' && f.topic === 'surface' && f.d?.kind === 'manifest').map((f) => f.d);
const digest = (m: object) => b64url(sha256(canonicalJson(m)));

describe('SPEC 7: actions that come and go, at the hub', () => {
  it('MAN-4 the hub validates the manifest that would result as it validates that of hello, and a refused request changes nothing', async () => {
    t = await startTestHub();
    const s = await t.surface();
    const a = await t.agent();
    await a.ok('surface.attach', { s: s.session, scopes: ['act'] });
    const good = def('late.one');
    for (const [p, code] of [
      [{ add: [good, def('Bad Name')], remove: ['cart.add'] }, 'E_BAD_ARGS'],
      [{ add: [good, def('late.two', { risk: 'mild' })], remove: ['cart.add'] }, 'E_BAD_ARGS'],
      [{ add: [good, good], remove: ['cart.add'] }, 'E_BAD_ARGS'],
      [{ add: [good], remove: ['no.such'] }, 'E_BAD_ARGS'],
      [{ add: [def('late.one', { description: 'x'.repeat(66_000) })], remove: ['cart.add'] }, 'E_TOO_LARGE'],
      [{ add: Array.from({ length: 254 }, (_, i) => def(`n${i}`)) }, 'E_TOO_LARGE'],
      [{}, 'E_BAD_ARGS'],
    ] as const) expect(await s.code(update, p as Record<string, unknown>), JSON.stringify(p).slice(0, 80)).toBe(code);
    expect(await a.code('act', { s: s.session, a: 'cart.add', args: { sku: 'x' } })).toBe('ok');
    expect(await a.code('act', { s: s.session, a: 'late.one' })).toBe('E_BAD_ARGS');
    expect(told(a)).toEqual([]);
    const m = testManifest();
    const next = { ...m, actions: [...m.actions.slice(1), good] };
    expect((await s.ok(update, { add: [good], remove: ['cart.add'] })).digest).toBe(digest(next));
  });

  it('MAN-5 the hub refuses a name it has seen with another definition, also after its removal, and takes the same definition back', async () => {
    t = await startTestHub();
    const s = await t.surface();
    const late = def('late.one', { undo: true });
    await s.ok(update, { add: [late] });
    await s.ok(update, { remove: ['late.one', 'order.submit'] });
    const order = testManifest().actions[1];
    for (const d of [{ ...order, risk: 'safe' }, { ...order, description: 'Other words' }, { ...order, untrusted: true }, { ...late, undo: false }, { ...late, params: { type: 'object', properties: {} } }]) {
      expect(await s.code(update, { add: [d] }), JSON.stringify(d)).toBe('E_DENIED');
    }
    // The order of the keys, and a field the section does not define, are no difference.
    expect(await s.code(update, { add: [{ risk: order.risk, name: order.name, description: order.description, note: 'x' }, late] })).toBe('ok');
  });

  it('MAN-6 a pinned app and a kiosk may remove and bring back the actions of hello, and add no other name', async () => {
    const pinned = testManifest();
    const kiosk = testManifest({ app: { id: 'other-app', name: 'Other' }, profile: 'kiosk' });
    t = await startTestHub({ surfaces: { origins: [ORIGIN], pins: { 'brew-kiosk': digest(pinned) } } });
    for (const m of [pinned, kiosk]) {
      const s = await t.surface(hello(m));
      expect(await s.code(update, { add: [def('late.one')] })).toBe('E_DENIED');
      expect(await s.code(update, { remove: ['cart.add'] })).toBe('ok');
      expect(await s.code(update, { add: [m.actions[0], def('late.one')] })).toBe('E_DENIED');
      expect(await s.code(update, { add: [m.actions[0]] })).toBe('ok');
    }
  });

  it('MAN-9 every live grant is told of a change, an agent without one is not and sees the digest of hello; a removed name is E_NO_TARGET, an unknown one E_BAD_ARGS', async () => {
    t = await startTestHub();
    const s = await t.surface();
    const a = await t.agent();
    const b = await t.agent();
    await a.ok('surface.attach', { s: s.session, scopes: ['cursor', 'act'] });
    const late = def('late.one');
    const { digest: now } = await s.ok(update, { add: [late], remove: ['cart.add'] });
    await until(() => told(a).length === 1, 'the event');
    expect(told(a)[0]).toMatchObject({ kind: 'manifest', surface: { s: s.session, digest: now }, add: [late], remove: ['cart.add'] });
    const seen = async (x: typeof a) => (await x.ok('surfaces.list')).surfaces[0].digest;
    expect([await seen(a), await seen(b)]).toEqual([now, digest(testManifest())]);
    expect(told(b)).toEqual([]);
    for (const m of ['act', 'act.preview']) {
      expect(await a.code(m, { s: s.session, a: 'cart.add' }), m).toBe('E_NO_TARGET');
      expect(await a.code(m, { s: s.session, a: 'no.such' }), m).toBe('E_BAD_ARGS');
    }
  });

  it('MAN-10 welcome lists manifest.update for a surface on 0.2 alone, and a surface on 0.1 is answered E_UNKNOWN_METHOD', async () => {
    t = await startTestHub();
    const s = await t.surface();
    const old = await t.surface({ v: '0.1' });
    const a = await t.agent();
    expect(s.hs.welcome!.caps).toContain(update);
    for (const x of [old, a]) expect(x.hs.welcome!.caps ?? []).not.toContain(update);
    expect(await old.code(update, { add: [def('late.one')] })).toBe('E_UNKNOWN_METHOD');
  });
});
