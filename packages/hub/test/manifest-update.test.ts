// Actions that come and go while a surface is connected (`manifest.update`, SPEC 7 and 13):
// what the hub refuses, what it keeps, whom it tells, and what holds from the very next request.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MANIFEST_NEW_NAMES_PER_MIN, MANIFEST_SEEN_MAX, MANIFEST_UPDATE_BURST, applyManifestChange, manifestDigest } from '@reins/core';
import type { ActionDef, AttachResult, Decision, Manifest, SurfaceInfo } from '@reins/core';
import type { AuditRecord, Broker, BrokerConfig } from '../src/broker.js';
import { KEY, KEY2, connectAgent, connectSurface, defaultHandler, flush, makeBroker, manifest, rejectsWith, until } from './helpers.js';
import type { FakeAgent, FakeSurface } from './helpers.js';

let broker: Broker | undefined;
afterEach(() => {
  vi.restoreAllMocks();
  broker?.close();
  broker = undefined;
});

type Reply = { digest: string; decisions: Record<string, Record<string, Decision>> };
const def = (name: string, over: Partial<ActionDef> = {}): ActionDef => ({ name, description: `Does ${name}`, risk: 'safe', ...over });
const update = (s: FakeSurface, p: object): Promise<Reply> => s.peer.request<Reply>('manifest.update', p);
const attach = (a: FakeAgent, s: FakeSurface, scopes = ['observe', 'act']): Promise<AttachResult> => a.peer.request<AttachResult>('surface.attach', { s: s.session, scopes });
const listed = async (a: FakeAgent): Promise<SurfaceInfo> => (await a.peer.request<{ surfaces: SurfaceInfo[] }>('surfaces.list')).surfaces[0]!;
const told = (a: FakeAgent) => a.events.filter((e) => e.topic === 'surface' && (e.d as { kind: string }).kind === 'manifest').map((e) => e.d as { surface: SurfaceInfo; add: ActionDef[]; remove: string[] });
const acts = (s: FakeSurface) => s.reqs.filter((r) => r.m === 'act');

async function setup(over: Partial<BrokerConfig> = {}, m: Manifest = manifest()) {
  const made = makeBroker(over);
  broker = made.broker;
  const s = await connectSurface(broker, { manifest: m });
  return { broker, audit: made.audit, s, m };
}

describe('manifest.update', () => {
  it('is advertised in welcome to a surface on 0.2, and to no agent and no surface on 0.1, which gets E_UNKNOWN_METHOD', async () => {
    const { broker, s } = await setup();
    expect(s.welcome.caps).toEqual(['manifest.update']);
    const a = await connectAgent(broker);
    expect(a.welcome).not.toHaveProperty('caps');
    const old = await connectSurface(broker, { versions: ['0.1'] });
    expect(old.welcome).not.toHaveProperty('caps');
    await rejectsWith(update(old, { add: [def('late.one')] }), 'E_UNKNOWN_METHOD');
    await rejectsWith(s.peer.request('surfaces.list'), 'E_UNKNOWN_METHOD');
  });

  it('adds and removes in one request; an added action can be used at once', async () => {
    const { broker, s, m } = await setup();
    const a = await connectAgent(broker);
    await attach(a, s);
    const change = { add: [def('late.one')], remove: ['cart.add'] };
    const r = await update(s, change);
    expect(r.digest).toBe(await manifestDigest(applyManifestChange(m, change).manifest));
    await a.peer.request('act', { s: s.session, a: 'late.one' });
    expect(acts(s).map((x) => x.p)).toEqual([{ a: 'late.one' }]);
  });

  it('refuses a changed definition under a seen name, whatever changed, and takes the identical one back', async () => {
    const own = def('late.one', { undo: true });
    const { s } = await setup();
    await rejectsWith(update(s, { add: [{ ...manifest().actions[0]!, risk: 'dangerous' }] }), 'E_BAD_ARGS');
    await update(s, { add: [own], remove: ['order.submit'] });
    await update(s, { remove: ['late.one'] });
    const order = manifest().actions[1]!;
    const changes: ActionDef[] = [
      { ...order, risk: 'safe' },
      { ...order, description: 'Other words' },
      { ...order, params: { type: 'object', properties: {} } },
      { ...order, untrusted: true },
      { ...order, preview: true },
      { ...own, undo: undefined },
      { ...own, returns: 'x' },
    ];
    for (const c of changes) await rejectsWith(update(s, { add: [c] }), 'E_DENIED');
    // Key order and an undefined field are no difference.
    await update(s, { add: [{ risk: order.risk, description: order.description, name: order.name }, { ...own, preview: undefined }] });
  });

  it('is all or nothing: one bad entry and neither the additions nor the removals happen', async () => {
    const { broker, s, m } = await setup();
    const a = await connectAgent(broker);
    await attach(a, s);
    const bad: [object, string][] = [
      [{}, 'E_BAD_ARGS'],
      [{ add: [], remove: [] }, 'E_BAD_ARGS'],
      [{ add: 'x' }, 'E_BAD_ARGS'],
      [{ add: [def('late.one'), def('Bad Name')], remove: ['cart.add'] }, 'E_BAD_ARGS'],
      [{ add: [def('late.one'), def('late.one')], remove: ['cart.add'] }, 'E_BAD_ARGS'],
      [{ add: [def('late.one')], remove: ['cart.add', 'no.such'] }, 'E_BAD_ARGS'],
      [{ remove: ['cart.add', 'cart.add'] }, 'E_BAD_ARGS'],
      [{ add: [m.actions[0]], remove: ['cart.add'] }, 'E_BAD_ARGS'],
      [{ add: [def('late.one')], remove: ['cart.add'], rules: { a1: { 'late.one': 'allow' } } }, 'E_BAD_ARGS'],
      [{ add: [def('late.one')], rules: { a1: { 'cart.add': 'deny' } } }, 'E_BAD_ARGS'],
      [{ add: [def('late.one')], rules: [] }, 'E_BAD_ARGS'],
      [{ add: [def('late.big', { description: 'x'.repeat(66_000) })], remove: ['cart.add'] }, 'E_TOO_LARGE'],
      [{ add: Array.from({ length: 254 }, (_, i) => def(`n${i}`)) }, 'E_TOO_LARGE'],
    ];
    for (const [p, code] of bad) await rejectsWith(update(s, p), code);
    expect((await listed(a)).digest).toBe(await manifestDigest(m));
    expect(told(a)).toEqual([]);
    await a.peer.request('act', { s: s.session, a: 'cart.add', args: { sku: 'x' } });
    await rejectsWith(a.peer.request('act', { s: s.session, a: 'late.one' }), 'E_BAD_ARGS');
  });

  it.each(['a pinned app', 'a surface with the profile kiosk'])('%s may remove and bring back the actions of hello, and add no other name', async (which) => {
    const pinned = which === 'a pinned app';
    const m: Manifest = pinned ? manifest() : { ...manifest(), profile: 'kiosk' };
    const { broker, s } = await setup(pinned ? { surfaces: { origins: ['http://localhost:*'], pins: { 'brew-kiosk': await manifestDigest(m) } } } : {}, m);
    const a = await connectAgent(broker);
    await attach(a, s);
    await update(s, { remove: ['cart.add'] });
    await rejectsWith(a.peer.request('act', { s: s.session, a: 'cart.add' }), 'E_NO_TARGET');
    await rejectsWith(update(s, { add: [def('late.one')] }), 'E_DENIED');
    await rejectsWith(update(s, { add: [m.actions[0], def('late.one')] }), 'E_DENIED');
    await update(s, { add: [m.actions[0]] });
    await a.peer.request('act', { s: s.session, a: 'cart.add', args: { sku: 'x' } });
  });

  it('refuses new names over 64 a minute; names that come back do not count', async () => {
    let now = 1_000_000;
    const { s } = await setup({ now: () => now });
    const names = Array.from({ length: MANIFEST_NEW_NAMES_PER_MIN }, (_, i) => def(`n${i}`));
    await update(s, { add: names });
    await update(s, { remove: names.map((d) => d.name) });
    await update(s, { add: names });
    await rejectsWith(update(s, { add: [def('one.more')] }), 'E_RATE');
    now += 1_000;
    await update(s, { add: [def('one.more')] });
    await rejectsWith(update(s, { add: [def('two.more')] }), 'E_RATE');
  });

  it('remembers at most 1024 names of a connection, removed ones included, and refuses the request that goes beyond', async () => {
    let now = 1_000_000;
    const { s, m } = await setup({ now: () => now });
    let n = m.actions.length;
    for (let round = 0; n + MANIFEST_NEW_NAMES_PER_MIN <= MANIFEST_SEEN_MAX; round++, n += MANIFEST_NEW_NAMES_PER_MIN) {
      const names = Array.from({ length: MANIFEST_NEW_NAMES_PER_MIN }, (_, i) => def(`r${round}.n${i}`));
      await update(s, { add: names });
      await update(s, { remove: names.map((d) => d.name) });
      now += 60_000;
    }
    const rest = Array.from({ length: MANIFEST_SEEN_MAX - n }, (_, i) => def(`last.n${i}`));
    await rejectsWith(update(s, { add: [...rest, def('one.more')] }), 'E_TOO_LARGE');
    if (rest.length > 0) await update(s, { add: rest });
    await rejectsWith(update(s, { add: [def('one.more')] }), 'E_TOO_LARGE');
    await update(s, { add: [def('r0.n0')] });
  });

  it('refuses requests over the rate: a burst of 20, then 2 a second', async () => {
    let now = 1_000_000;
    const { s, m } = await setup({ now: () => now });
    const flip = (i: number) => update(s, i % 2 === 0 ? { remove: ['cart.add'] } : { add: [m.actions[0]] });
    for (let i = 0; i < MANIFEST_UPDATE_BURST; i++) await flip(i);
    await rejectsWith(flip(0), 'E_RATE');
    now += 1_000;
    await flip(0);
    await flip(1);
    await rejectsWith(flip(0), 'E_RATE');
  });

  it('is on record before it takes effect, with the new digest and the names; the connect record has the digest of hello', async () => {
    const records: AuditRecord[] = [];
    let atWrite: string | undefined;
    const { broker, s, m } = await setup({
      audit: {
        write: (r) => {
          records.push(r);
          if (r.kind === 'manifest' && r.outcome === 'accepted') atWrite = JSON.stringify(told(a));
        },
      },
    });
    const a = await connectAgent(broker);
    await attach(a, s);
    const r = await update(s, { add: [def('late.one')], remove: ['cart.add'] });
    await rejectsWith(update(s, { remove: ['no.such'] }), 'E_BAD_ARGS');
    await broker.flushAudit();
    expect(atWrite).toBe('[]');
    expect(records.find((x) => x.kind === 'connect' && x.role === 'surface')!.digest).toBe(await manifestDigest(m));
    const mine = records.filter((x) => x.kind === 'manifest');
    expect(mine.map((x) => x.outcome)).toEqual(['accepted', 'ok', 'E_BAD_ARGS']);
    expect(mine[0]).toMatchObject({ surface: s.session, method: 'manifest.update', digest: r.digest, added: ['late.one'], removed: ['cart.add'] });
    expect(mine[1]!.ref).toBe(mine[0]!.seq);
  });

  it('is refused while the audit log cannot be written, and nothing changed', async () => {
    let broken = false;
    const { broker, s, m } = await setup({
      audit: {
        write: () => {
          if (broken) throw new Error('disk full');
        },
      },
    });
    const a = await connectAgent(broker);
    await attach(a, s);
    await broker.flushAudit();
    broken = true;
    // The first finds out as its own record fails, the second is refused before it writes one.
    for (let i = 0; i < 2; i++) {
      const e = await rejectsWith(update(s, { add: [def('late.one')], remove: ['cart.add'] }), 'E_INTERNAL');
      expect(e.message).toBe('audit unavailable');
    }
    await flush();
    expect(told(a)).toEqual([]);
    const now = await listed(a);
    expect(now.attached).toBe(true);
    expect(now.digest).toBe(await manifestDigest(m));
  });

  it('answers with the hub\'s decision for each added action, for every live session and none that has no grant', async () => {
    const { broker, s } = await setup({ policy: { profile: 'open', actions: { 'late.no': 'deny' } } });
    const a = await connectAgent(broker);
    const b = await connectAgent(broker);
    await connectAgent(broker);
    await attach(a, s);
    await attach(b, s);
    const r = await update(s, { add: [def('late.yes'), def('late.ask', { risk: 'sensitive' }), def('late.no')], remove: ['cart.add'] });
    const each = { 'late.yes': 'allow', 'late.ask': 'confirm', 'late.no': 'deny' };
    expect(r.decisions).toEqual({ [a.session]: each, [b.session]: each });
    expect((await update(s, { remove: ['late.no'] })).decisions).toEqual({ [a.session]: {}, [b.session]: {} });
  });

  it('answers for a session whose attach is still open, and the grant that follows has the added actions', async () => {
    const { broker, s } = await setup();
    let answer!: () => void;
    s.handler = (m, p, f) => (m === 'attach' ? new Promise((r) => (answer = () => r({ scopes: p.scopes, ttlMs: 60_000, kept: { rules: { 'late.one': 'deny' } } }))) : defaultHandler(m, p, f));
    const a = await connectAgent(broker);
    const pending = attach(a, s);
    await until(() => s.reqs.some((r) => r.m === 'attach'), 'attach');
    // The answer overtakes the update: its rule for the action on its way is not lost.
    const up = update(s, { add: [def('late.one')] });
    answer();
    const [r, g] = await Promise.all([up, pending]);
    expect(r.decisions).toEqual({ [a.session]: { 'late.one': 'allow' } });
    expect(g.kept?.rules).toEqual({ 'late.one': 'deny' });
    await rejectsWith(a.peer.request('act', { s: s.session, a: 'late.one' }), 'E_CONSENT');
  });

  it('holds the very next act to the Ask and Block rules the request carries, whatever their number', async () => {
    const { broker, audit, s } = await setup();
    const a = await connectAgent(broker);
    const b = await connectAgent(broker);
    await attach(a, s);
    await attach(b, s);
    const more = Array.from({ length: 40 }, (_, i) => def(`n${i}`));
    const r = update(s, {
      add: [def('late.ask'), def('late.block', { preview: true }), ...more],
      rules: { [a.session]: { 'late.ask': 'confirm', 'late.block': 'deny', ...Object.fromEntries(more.map((d) => [d.name, 'deny'])) }, a99: { 'late.ask': 'deny' } },
    });
    await until(() => told(a).length === 1, 'the event');
    const act = (x: FakeAgent, name: string, m = 'act') => x.peer.request(m, { s: s.session, a: name });
    await rejectsWith(act(a, 'late.block'), 'E_CONSENT');
    await rejectsWith(act(a, 'late.block', 'act.preview'), 'E_CONSENT');
    await rejectsWith(act(a, 'n39'), 'E_CONSENT');
    await act(a, 'late.ask');
    await act(b, 'late.ask');
    await act(b, 'late.block');
    await r;
    expect(acts(s).map((x) => [x.frame.ag, x.p.a, x.frame.c])).toEqual([
      [a.session, 'late.ask', 1],
      [b.session, 'late.ask', undefined],
      [b.session, 'late.block', undefined],
    ]);
    // The agent they hold is told of each; the grant did not end over their number.
    expect(a.events.filter((e) => e.topic === 'user')).toHaveLength(42);
    expect(b.events.filter((e) => e.topic === 'user')).toHaveLength(0);
    expect(audit.records.filter((x) => x.kind === 'person' && x.outcome === 'kept')).toHaveLength(42);
    // What the person says next counts: the hub lets go when they lift the rule.
    s.peer.event('user', { kind: 'rule', a: 'late.block', d: null }, { ag: a.session });
    await act(a, 'late.block');
  });

  it('keeps Ask and Block over a removal, also when the request that brings the action back leaves them out or asks for less, and drops Allow', async () => {
    const { broker, s, m } = await setup();
    const a = await connectAgent(broker);
    await attach(a, s);
    const rule = (name: string, d: string) => s.peer.event('user', { kind: 'rule', a: name, d }, { ag: a.session });
    await update(s, { add: [def('late.one')] });
    rule('cart.add', 'deny');
    rule('late.one', 'deny');
    rule('order.submit', 'allow');
    await until(() => a.events.filter((e) => e.topic === 'user').length === 3, 'the rules');
    await update(s, { remove: ['cart.add', 'late.one', 'order.submit'] });
    await update(s, { add: [def('late.one'), ...m.actions.slice(0, 2)], rules: { [a.session]: { 'late.one': 'confirm' } } });
    await rejectsWith(a.peer.request('act', { s: s.session, a: 'cart.add', args: { sku: 'x' } }), 'E_CONSENT');
    await rejectsWith(a.peer.request('act', { s: s.session, a: 'late.one' }), 'E_CONSENT');
    // The rule `allow` went with the action: set again, it is a change and is told again.
    rule('order.submit', 'allow');
    await until(() => a.events.filter((e) => e.topic === 'user').length === 4, 'the rule told again');
  });

  it('tells every live grant, whatever its scopes, and no agent without one, which goes on seeing the digest of hello', async () => {
    const { broker, s, m } = await setup({ agents: [{ kid: 'default', key: KEY }, { kid: 'other', key: KEY2 }] });
    const a = await connectAgent(broker);
    const c = await connectAgent(broker);
    const out = await connectAgent(broker, { kid: 'other', key: KEY2 });
    await attach(a, s);
    await attach(c, s, ['cursor']);
    const add = [def('late.one', { undo: true, params: { type: 'object', properties: { n: { type: 'integer' } } } })];
    const r = await update(s, { add, remove: ['admin.refund'] });
    await flush();
    for (const x of [a, c]) {
      expect(told(x)).toEqual([{ kind: 'manifest', surface: expect.objectContaining({ s: s.session, digest: r.digest, attached: true }), add, remove: ['admin.refund'] }]);
      const seen = told(x)[0]!;
      expect(await manifestDigest(applyManifestChange(m, { add: seen.add, remove: seen.remove }).manifest)).toBe(r.digest);
      expect((await listed(x)).digest).toBe(r.digest);
    }
    expect(told(out)).toEqual([]);
    const hello = await manifestDigest(m);
    expect((await listed(out)).digest).toBe(hello);
    // Its attach gives it the manifest and the digest of now, and with the grant they go.
    const g = await attach(out, s);
    expect(g.surface.digest).toBe(r.digest);
    expect(await manifestDigest(g.manifest)).toBe(r.digest);
    await out.peer.request('surface.detach', { s: s.session });
    expect((await listed(out)).digest).toBe(hello);
  });

  it('sends an agent on 0.1 no such event, and gives it a digest and a manifest without what 0.1 does not have', async () => {
    const { broker, s, m } = await setup();
    const old = await connectAgent(broker, { versions: ['0.1'] });
    await attach(old, s);
    const before = old.events.length;
    await update(s, { add: [def('late.one', { untrusted: true })], remove: ['cart.add'] });
    await flush();
    expect(old.events.slice(before)).toEqual([]);
    const fits = applyManifestChange(m, { add: [def('late.one')], remove: ['cart.add'] }).manifest;
    expect((await listed(old)).digest).toBe(await manifestDigest(fits));
    expect((await attach(old, s)).manifest).toEqual(fits);
    await old.peer.request('act', { s: s.session, a: 'late.one' });
    await rejectsWith(old.peer.request('act', { s: s.session, a: 'cart.add' }), 'E_NO_TARGET');
  });

  it('answers E_NO_TARGET for act and act.preview of a removed action, E_BAD_ARGS for a name never seen, and asks the surface neither', async () => {
    const { broker, s } = await setup();
    const a = await connectAgent(broker);
    await attach(a, s);
    await update(s, { remove: ['cart.add'] });
    for (const m of ['act', 'act.preview']) {
      await rejectsWith(a.peer.request(m, { s: s.session, a: 'cart.add' }), 'E_NO_TARGET');
      await rejectsWith(a.peer.request(m, { s: s.session, a: 'never.seen' }), 'E_BAD_ARGS');
    }
    expect(s.reqs.map((r) => r.m)).toEqual(['attach']);
  });

  it('takes the report that a run of a removed action was undone', async () => {
    const { broker, audit, s } = await setup();
    const a = await connectAgent(broker);
    await attach(a, s);
    await update(s, { add: [def('late.undo', { undo: true }), def('late.plain')] });
    await update(s, { remove: ['late.undo', 'late.plain'] });
    s.peer.event('user', { kind: 'undo', a: 'late.plain', id: 'u0' }, { ag: a.session });
    s.peer.event('user', { kind: 'undo', a: 'never.seen', id: 'u0' }, { ag: a.session });
    s.peer.event('user', { kind: 'undo', a: 'late.undo', id: 'u1' }, { ag: a.session });
    await until(() => a.events.some((e) => e.topic === 'user'), 'the undo');
    expect(a.events.filter((e) => e.topic === 'user').map((e) => e.d)).toEqual([{ kind: 'undo', a: 'late.undo', id: 'u1' }]);
    await broker.flushAudit();
    expect(audit.records.filter((r) => r.outcome === 'undone').map((r) => r.action)).toEqual(['late.undo']);
  });

  it('two overlapping updates do not interleave: the second is checked against what the first left', async () => {
    const { broker, audit, s, m } = await setup();
    const a = await connectAgent(broker);
    await attach(a, s);
    const [one, two, three] = await Promise.allSettled([
      update(s, { add: [def('late.one'), def('late.two')] }),
      update(s, { remove: ['late.one'] }),
      update(s, { add: [def('late.one', { risk: 'dangerous' })] }),
    ]);
    expect([one.status, two.status]).toEqual(['fulfilled', 'fulfilled']);
    expect(three).toMatchObject({ status: 'rejected', reason: { code: 'E_DENIED' } });
    const first = applyManifestChange(m, { add: [def('late.one'), def('late.two')] }).manifest;
    const second = applyManifestChange(first, { remove: ['late.one'] }).manifest;
    await until(() => told(a).length === 2, 'both events');
    expect(told(a).map((d) => d.surface.digest)).toEqual([await manifestDigest(first), await manifestDigest(second)]);
    await broker.flushAudit();
    expect(audit.records.filter((r) => r.kind === 'manifest').map((r) => r.outcome)).toEqual(['accepted', 'ok', 'accepted', 'ok', 'E_DENIED']);
  });

  it('no act for an action reaches the surface after the hub said that the action went', async () => {
    const { broker, s } = await setup({ policy: { profile: 'open', rates: { act: 10_000 } } });
    const a = await connectAgent(broker);
    await attach(a, s);
    let gone = false;
    let late = 0;
    s.handler = (m, p, f) => {
      if (m === 'act' && gone) late++;
      return defaultHandler(m, p, f);
    };
    const ends: Promise<string>[] = [];
    const act = () => ends.push(a.peer.request('act', { s: s.session, a: 'cart.add', args: { sku: 'x' } }).then(() => 'ran', (e: { code: string }) => e.code));
    for (let i = 0; i < 10; i++) act();
    const up = update(s, { remove: ['cart.add'] }).then(() => (gone = true));
    // One more with every turn of the loop, so that some wait for their audit record as the action goes.
    while (!gone) {
      act();
      await flush(1);
    }
    await up;
    const all = await Promise.all(ends);
    expect(late).toBe(0);
    expect(all).toContain('E_NO_TARGET');
    expect(all.filter((x) => x !== 'ran' && x !== 'E_NO_TARGET')).toEqual([]);
  });

  it('refuses, with nothing changed, an update whose answer would not fit a frame', async () => {
    const m = { ...manifest(), actions: Array.from({ length: 60 }, (_, i) => def(`${'n'.repeat(40)}${i}`, { description: '' })) };
    const { broker, s } = await setup({ limits: { maxText: 8_192 } }, m);
    const agents = [await connectAgent(broker), await connectAgent(broker), await connectAgent(broker)];
    for (const a of agents) await attach(a, s);
    await update(s, { remove: m.actions.map((d) => d.name) });
    await rejectsWith(update(s, { add: [...m.actions] }), 'E_TOO_LARGE');
    await rejectsWith(agents[0]!.peer.request('act', { s: s.session, a: m.actions[1]!.name }), 'E_NO_TARGET');
    await update(s, { add: m.actions.slice(0, 20) });
  });

  it('a surface that never sends the request is served as before: attach, act, unknown action and rules reported live', async () => {
    const { broker, audit, s } = await setup();
    const a = await connectAgent(broker);
    const r = await attach(a, s);
    expect(r.surface.digest).toBe((await listed(a)).digest);
    s.peer.event('user', { kind: 'rule', a: 'cart.add', d: 'deny' }, { ag: a.session });
    await until(() => a.events.some((e) => e.topic === 'user'), 'the rule');
    // As before: a rule the surface reports is the surface's to enforce. The hub forwards.
    await a.peer.request('act', { s: s.session, a: 'cart.add', args: { sku: 'x' } });
    expect(acts(s).map((x) => x.frame.c)).toEqual([undefined]);
    await rejectsWith(a.peer.request('act', { s: s.session, a: 'late.one' }), 'E_BAD_ARGS');
    await broker.flushAudit();
    expect(audit.records.filter((x) => x.kind === 'manifest')).toEqual([]);
    expect(told(a)).toEqual([]);
  });
});
