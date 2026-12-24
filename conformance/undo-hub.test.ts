// SPEC sections 9, 13 and 16: what a hub does with an undo, and what a 0.1 link has of it.
// Black-box against a hub on port 0; agents and surfaces are raw sockets.
import { afterEach, describe, expect, it } from 'vitest';
import type { Frame } from './lib/wire.js';
import { ORIGIN, defaultSurfaceHandler, startTestHub, testManifest, until } from './lib/hub.js';
import type { TestHub } from './lib/hub.js';

let t: TestHub | undefined;
afterEach(async () => {
  await t?.close();
  t = undefined;
});

const handler = (f: Frame) => (f.m === 'act' ? { result: 1, rev: 1, undo: { id: 'u1', ms: 30000, more: true } } : defaultSurfaceHandler(f));
/** The test manifest, with `undo` on `cart.add` alone. */
const manifest = () => {
  const m = testManifest();
  m.actions.find((a: any) => a.name === 'cart.add').undo = true;
  return m;
};
const hello = (m = manifest()) => ({ handler, surface: { manifest: m, url: `${ORIGIN}/menu`, title: 'Brew' } });
const EV = { kind: 'undo', a: 'cart.add', id: 'u1' };
const undoEvents = (x: { frames: Frame[] }) => x.frames.filter((f) => f.t === 'evt' && f.topic === 'user' && f.d?.kind === 'undo').map((f) => f.d);

describe('SPEC 13: undo at the hub', () => {
  it('UN-4 the hub records an undo as a person record and relays it, rebuilt, to the agent it names alone; what is malformed or names no live grant is neither', async () => {
    t = await startTestHub({ policy: { profile: 'open' } });
    const s = await t.surface(hello());
    const a = await t.agent();
    const b = await t.agent();
    for (const x of [a, b]) await x.ok('surface.attach', { s: s.session, scopes: ['act'] });
    expect(await a.ok('act', { s: s.session, a: 'cart.add', args: { sku: 'x' } })).toEqual({ result: 1, rev: 1, undo: { id: 'u1', ms: 30000 } });
    for (const d of [{ ...EV, id: 'no id' }, { ...EV, a: 'order.submit' }, { ...EV, a: 'no.such' }]) s.send({ t: 'evt', topic: 'user', d, ag: a.session });
    s.send({ t: 'evt', topic: 'user', d: EV });
    s.send({ t: 'evt', topic: 'user', d: EV, ag: 'a-none' });
    s.send({ t: 'evt', topic: 'user', d: { ...EV, text: 'page words' }, ag: a.session });
    await until(() => undoEvents(a).length === 1, 'the event');
    // Answered after the event: whatever was relayed before it has arrived.
    await a.ok('hub.info');
    await b.ok('hub.info');
    expect([undoEvents(a), undoEvents(b)]).toEqual([[EV], []]);
    const recs = t.audit.records.filter((r) => r.kind === 'person');
    expect(recs.map((r) => [r.method, r.action, r.outcome, r.agent, r.surface])).toEqual([['undo', 'cart.add', 'undone', a.session, s.session]]);
  });
});

describe('SPEC 16: undo on a 0.1 link', () => {
  it('UN-5 on a 0.1 link the hub hands over no undo field, result member or event, and takes none', async () => {
    t = await startTestHub({ policy: { profile: 'open' } });
    const s2 = await t.surface(hello());
    const other = manifest();
    other.app = { id: 'other-app', name: 'Other' };
    const s1 = await t.surface({ ...hello(other), v: '0.1' });
    const old = await t.agent({ v: '0.1' });
    const r = await old.ok('surface.attach', { s: s2.session, scopes: ['act'] });
    expect(r.manifest).toEqual(testManifest());
    expect(await old.ok('act', { s: s2.session, a: 'cart.add', args: { sku: 'x' } })).toEqual({ result: 1, rev: 1 });
    s2.send({ t: 'evt', topic: 'user', d: EV, ag: old.session });
    // On record all the same: it happened.
    await until(() => t!.audit.records.some((x) => x.method === 'undo'), 'the record');
    const a = await t.agent();
    const r1 = await a.ok('surface.attach', { s: s1.session, scopes: ['act'] });
    expect(r1.manifest.actions.some((x: object) => 'undo' in x)).toBe(false);
    expect(await a.ok('act', { s: s1.session, a: 'cart.add', args: { sku: 'x' } })).toEqual({ result: 1, rev: 1 });
    s1.send({ t: 'evt', topic: 'user', d: EV, ag: a.session });
    await a.ok('act', { s: s1.session, a: 'cart.add', args: { sku: 'x' } });
    await old.ok('hub.info');
    expect([undoEvents(old), undoEvents(a)]).toEqual([[], []]);
    expect(t.audit.records.filter((x) => x.method === 'undo')).toHaveLength(1);
  });
});
