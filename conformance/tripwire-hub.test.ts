// SPEC sections 13 and 16: what a hub does with a grant that a surface ended because of a
// tripwire. Black-box against a hub on port 0; agents and surfaces are raw sockets.
import { afterEach, describe, expect, it } from 'vitest';
import type { Frame } from './lib/wire.js';
import { ORIGIN, defaultSurfaceHandler, startTestHub, testManifest, until } from './lib/hub.js';
import type { TestHub } from './lib/hub.js';

let t: TestHub | undefined;
afterEach(async () => {
  await t?.close();
  t = undefined;
});

const hello = (id = 'test-app') => {
  const manifest = testManifest();
  manifest.app = { id, name: id };
  return { handler: defaultSurfaceHandler, surface: { manifest, url: `${ORIGIN}/menu`, title: 'Brew' } };
};
const grants = (x: { frames: Frame[] }) => x.frames.filter((f) => f.t === 'evt' && f.topic === 'grant').map((f) => f.d);
const ends = () => t!.audit.records.filter((r) => r.kind === 'grant.end').map((r) => [r.agent, r.outcome]);

describe('SPEC 13: a tripwire at the hub', () => {
  it('TW-5 the hub ends the grant, records the reason tripwire, and tells that agent; any other reason is not passed on', async () => {
    t = await startTestHub({ policy: { profile: 'open' } });
    const s = await t.surface(hello());
    const a = await t.agent();
    const b = await t.agent();
    for (const x of [a, b]) await x.ok('surface.attach', { s: s.session, scopes: ['act'] });
    s.send({ t: 'evt', topic: 'grant', d: { kind: 'revoked', why: 'tripwire', text: 'page words' }, ag: a.session });
    await until(() => grants(a).length === 1, 'the event');
    s.send({ t: 'evt', topic: 'grant', d: { kind: 'revoked', why: 'page words' }, ag: b.session });
    await until(() => grants(b).length === 1, 'the second event');
    expect(grants(a)).toEqual([{ kind: 'revoked', why: 'tripwire' }]);
    expect(grants(b)).toEqual([{ kind: 'revoked' }]);
    expect(ends()).toEqual([[a.session, 'tripwire'], [b.session, 'revoked']]);
  });
});

describe('SPEC 16: a tripwire on a 0.1 link', () => {
  it('TW-6 the hub sends an agent on 0.1 no reason, and takes none from a surface on 0.1', async () => {
    t = await startTestHub({ policy: { profile: 'open' } });
    const s2 = await t.surface(hello());
    const s1 = await t.surface({ ...hello('other-app'), v: '0.1' });
    const old = await t.agent({ v: '0.1' });
    const a = await t.agent();
    await old.ok('surface.attach', { s: s2.session, scopes: ['act'] });
    await a.ok('surface.attach', { s: s1.session, scopes: ['act'] });
    s2.send({ t: 'evt', topic: 'grant', d: { kind: 'revoked', why: 'tripwire' }, ag: old.session });
    await until(() => grants(old).length === 1, 'the event');
    s1.send({ t: 'evt', topic: 'grant', d: { kind: 'revoked', why: 'tripwire' }, ag: a.session });
    await until(() => grants(a).length === 1, 'the second event');
    expect([grants(old), grants(a)]).toEqual([[{ kind: 'revoked' }], [{ kind: 'revoked' }]]);
    expect(ends()).toEqual([[old.session, 'tripwire'], [a.session, 'revoked']]);
  });
});
