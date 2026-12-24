// SPEC sections 13 and 16: what a hub does with `act.preview`, and what a 0.1 link has of it.
// Black-box against a hub on port 0; agents and surfaces are raw sockets.
import { afterEach, describe, expect, it } from 'vitest';
import { b64url, sha256 } from './lib/wire.js';
import type { Frame } from './lib/wire.js';
import { ORIGIN, defaultSurfaceHandler, startTestHub, testManifest, until } from './lib/hub.js';
import type { TestHub } from './lib/hub.js';
import { canonicalJson } from './lib/canon.js';

let t: TestHub | undefined;
afterEach(async () => {
  await t?.close();
  t = undefined;
});

const PREVIEW = { summary: 'Places the order' };
const handler = (f: Frame) => (f.m === 'act.preview' ? { preview: PREVIEW, rev: 1 } : defaultSurfaceHandler(f));
/** The test manifest, with a preview on each of its actions. */
const manifest = () => {
  const m = testManifest();
  for (const a of m.actions) a.preview = true;
  return m;
};
const hello = (m = manifest()) => ({ handler, surface: { manifest: m, url: `${ORIGIN}/menu`, title: 'Brew' } });

describe('SPEC 13: act.preview at the hub', () => {
  it('PV-4 the hub refuses act.preview for an action its policy denies, forwards the rest without c:1, and records each', async () => {
    t = await startTestHub({ policy: { profile: 'open', actions: { 'admin.refund': 'deny', 'order.submit': 'confirm' } } });
    const s = await t.surface(hello());
    const a = await t.agent();
    await a.ok('surface.attach', { s: s.session, scopes: ['observe', 'act'] });
    expect(await a.ok('act.preview', { s: s.session, a: 'order.submit', args: { x: 1 }, dry: true })).toEqual({ preview: PREVIEW, rev: 1 });
    expect(await a.code('act.preview', { s: s.session, a: 'admin.refund' })).toBe('E_DENIED');
    expect(await a.code('act.preview', { s: s.session, a: 'no.such' })).toBe('E_BAD_ARGS');
    const seen = s.requests.filter((f) => f.m === 'act.preview');
    expect(seen.map((f) => [f.p, f.c])).toEqual([[{ a: 'order.submit', args: { x: 1 } }, undefined]]);
    // How each ended; the one that was forwarded also has its `accepted` record from before.
    const records = () => t!.audit.records.filter((r) => r.method === 'act.preview' && r.outcome !== 'accepted');
    await until(() => records().length === 3, 'the records');
    expect(records().map((r) => [r.action, r.outcome])).toEqual([
      ['order.submit', 'ok'],
      ['admin.refund', 'E_DENIED'],
      ['no.such', 'E_BAD_ARGS'],
    ]);
    const b = await t.agent();
    await b.ok('surface.attach', { s: s.session, scopes: ['observe'] });
    expect(await b.code('act.preview', { s: s.session, a: 'order.submit' })).toBe('E_SCOPE');
  });
});

describe('SPEC 16: act.preview on a 0.1 link', () => {
  it('PV-5 on a 0.1 link the hub has no act.preview and hands over no preview field', async () => {
    t = await startTestHub();
    const s2 = await t.surface(hello());
    const other = manifest();
    other.app = { id: 'other-app', name: 'Other' };
    const s1 = await t.surface({ ...hello(other), v: '0.1' });
    const digest = (m: unknown) => b64url(sha256(canonicalJson(m)));
    const plain = testManifest();

    const old = await t.agent({ v: '0.1' });
    const r1 = await old.ok('surface.attach', { s: s2.session, scopes: ['observe', 'act'] });
    expect(r1.manifest).toEqual(plain);
    expect(r1.surface.digest).toBe(digest(plain));
    expect(await old.code('act.preview', { s: s2.session, a: 'cart.add', args: { sku: 'x' } })).toBe('E_UNKNOWN_METHOD');

    const a = await t.agent();
    const r2 = await a.ok('surface.attach', { s: s2.session, scopes: ['observe', 'act'] });
    expect(r2.manifest).toEqual(manifest());
    expect(r2.surface.digest).toBe(digest(manifest()));
    // Of a surface on 0.1 the hub takes no preview, and it asks it none.
    const r3 = await a.ok('surface.attach', { s: s1.session, scopes: ['observe', 'act'] });
    expect(r3.manifest.actions.some((x: object) => 'preview' in x)).toBe(false);
    expect(await a.code('act.preview', { s: s1.session, a: 'cart.add', args: { sku: 'x' } })).toBe('E_UNKNOWN_METHOD');
    expect([...s1.requests, ...s2.requests].some((f) => f.m === 'act.preview')).toBe(false);
  });
});
