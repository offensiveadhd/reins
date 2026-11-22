// What the person set on the page, as the hub handles it (SPEC 8 "Scope switches", 12
// "Levels and rules", 13 "What the person set"; rule 15 of section 14): the cap on the
// levels, the reports a surface sends, the audit records, and what reaches the agent.
import { afterEach, describe, expect, it } from 'vitest';
import type { AttachResult } from '@reins/core';
import type { Broker } from '../src/broker.js';
import { verifyAuditChain } from '../src/broker.js';
import { AUDIT_KEY, KEY, KEY2, connectAgent, connectSurface, flush, makeBroker, rejectsWith, until } from './helpers.js';
import type { FakeAgent, FakeSurface } from './helpers.js';

let broker: Broker | undefined;
afterEach(() => {
  broker?.close();
  broker = undefined;
});

const ALL = ['observe', 'act', 'ui', 'cursor', 'show', 'nav'];
const TWO = [
  { kid: 'default', key: KEY, name: 'default' },
  { kid: 'other', key: KEY2, name: 'other' },
];

async function attached(over: Parameters<typeof makeBroker>[0] = {}, scopes = ALL) {
  const made = makeBroker(over);
  broker = made.broker;
  const a = await connectAgent(broker);
  const s = await connectSurface(broker);
  const r = await a.peer.request<AttachResult>('surface.attach', { s: 's1', scopes });
  return { ...made, a, s, r };
}

const person = (audit: { records: any[] }) => audit.records.filter((r) => r.kind === 'person').map(({ seq: _s, ts: _t, prev: _p, hash: _h, kind: _k, ...rest }) => rest);
/** Audit records are written after the event is handled: wait for the log to hold `n` person records. */
const recorded = (audit: { records: any[] }, n: number) => until(() => person(audit).length >= n, `${n} person records`);
const evts = (a: FakeAgent, topic: string) => a.events.filter((e) => e.topic === topic).map((e) => e.d);
const say = (s: FakeSurface, topic: 'user' | 'grant', d: unknown, ag?: string) => s.peer.event(topic, d, ag === undefined ? {} : { ag });

describe('the hub caps the levels', () => {
  it('attach carries the hub policy\'s human.levels to the surface', async () => {
    const { s } = await attached({ policy: { profile: 'open', human: { levels: ['auto', 'strict'] } } });
    expect(s.reqs.find((x) => x.m === 'attach')!.p.levels).toEqual(['strict', 'auto']);
    broker!.close();
    const k = await attached({ policy: 'kiosk' }, ['observe', 'act']);
    expect(k.s.reqs.find((x) => x.m === 'attach')!.p.levels).toEqual([]);
  });

  it('attach carries what the hub\'s policy decides for each action of the surface, so that the panel knows what the hub confirms and refuses', async () => {
    // open: a sensitive or dangerous action is confirmed (the request then carries c:1).
    const { s } = await attached();
    expect(s.reqs.find((x) => x.m === 'attach')!.p.decisions).toEqual({ 'cart.add': 'allow', 'order.submit': 'confirm', 'admin.refund': 'confirm' });
    broker!.close();
    // guarded denies dangerous actions; an override by name comes first.
    const g = await attached({ policy: { profile: 'guarded', actions: { 'cart.add': 'confirm' } } });
    const decisions = g.s.reqs.find((x) => x.m === 'attach')!.p.decisions as Record<string, string>;
    expect(decisions).toEqual({ 'cart.add': 'confirm', 'order.submit': 'confirm', 'admin.refund': 'deny' });
    // What it says is what it does: the mark on a forwarded request, and its own refusal.
    await g.a.peer.request('act', { s: 's1', a: 'cart.add', args: { sku: 'x' } });
    expect(g.s.reqs.find((x) => x.m === 'act')!.frame.c).toBe(1);
    await rejectsWith(g.a.peer.request('act', { s: 's1', a: 'admin.refund' }), 'E_DENIED');
  });

  it('a level it offers is recorded and told to that agent alone', async () => {
    const { audit, a, s } = await attached({ agents: TWO });
    const b = await connectAgent(broker!, { kid: 'other', key: KEY2 });
    await b.peer.request('surface.attach', { s: 's1', scopes: ['observe'] });
    say(s, 'user', { kind: 'level', level: 'auto', extra: 'not relayed' }, 'a1');
    await until(() => evts(a, 'user').length === 1, 'level event');
    await flush();
    expect(a.events.filter((e) => e.topic === 'user')).toEqual([{ t: 'evt', topic: 'user', s: 's1', d: { kind: 'level', level: 'auto' } }]);
    expect(evts(b, 'user')).toEqual([]);
    await recorded(audit, 1);
    expect(person(audit)).toEqual([{ outcome: 'ok', agent: 'a1', surface: 's1', method: 'level', value: 'auto' }]);
    // The grant goes on.
    await a.peer.request('observe', { s: 's1' });
    for (const level of ['bypass', 'strict', 'ask']) say(s, 'user', { kind: 'level', level }, 'a1');
    await until(() => evts(a, 'user').length === 4, 'level events');
    await recorded(audit, 4);
    expect(person(audit).map((r) => r.value)).toEqual(['auto', 'bypass', 'strict', 'ask']);
    expect((await verifyAuditChain(audit.records, { key: AUDIT_KEY })).ok).toBe(true);
  });

  it('ends the grant when the surface reports auto or bypass and the hub policy does not offer it', async () => {
    for (const [levels, reported] of [
      [['strict', 'ask'], 'auto'],
      [['strict', 'ask', 'auto'], 'bypass'],
      [[], 'bypass'],
    ] as const) {
      const { audit, a, s } = await attached({ policy: { profile: 'open', human: { levels: [...levels] } } });
      say(s, 'user', { kind: 'level', level: reported }, 'a1');
      await until(() => evts(a, 'grant').length === 1, 'grant revoked');
      await flush();
      expect(evts(a, 'grant')).toEqual([{ kind: 'revoked' }]);
      expect(evts(a, 'user')).toEqual([]);
      expect(s.reqs.filter((x) => x.m === 'detach').map((x) => [x.p, x.frame.ag])).toEqual([[{ why: 'hub' }, 'a1']]);
      await rejectsWith(a.peer.request('observe', { s: 's1' }), 'E_NOT_ATTACHED');
      await until(() => audit.records.some((r) => r.kind === 'grant.end'), 'grant.end record');
      expect(person(audit)).toEqual([{ outcome: 'refused', agent: 'a1', surface: 's1', method: 'level', value: reported }]);
      expect(audit.records.filter((r) => r.kind === 'grant.end').map((r) => r.outcome)).toEqual(['level']);
      broker!.close();
    }
  });

  it('strict and ask are never refused, whatever the hub lists', async () => {
    const { audit, a, s } = await attached({ policy: { profile: 'open', human: { levels: [] } } });
    say(s, 'user', { kind: 'level', level: 'strict' }, 'a1');
    say(s, 'user', { kind: 'level', level: 'ask' }, 'a1');
    await until(() => evts(a, 'user').length === 2, 'level events');
    expect(evts(a, 'grant')).toEqual([]);
    await recorded(audit, 2);
    expect(person(audit).map((r) => [r.outcome, r.value])).toEqual([
      ['ok', 'strict'],
      ['ok', 'ask'],
    ]);
  });

  it('a rule is recorded and relayed; allow for an action the hub wants confirmed needs a level the hub offers', async () => {
    // open: order.submit and admin.refund are `confirm` at the hub.
    const { audit, a, s } = await attached({ policy: { profile: 'open', human: { levels: ['strict', 'ask', 'auto'] } } });
    say(s, 'user', { kind: 'rule', a: 'order.submit', d: 'deny' }, 'a1');
    say(s, 'user', { kind: 'rule', a: 'order.submit', d: 'allow' }, 'a1'); // sensitive: auto covers it
    say(s, 'user', { kind: 'rule', a: 'cart.add', d: 'allow' }, 'a1'); // the hub allows it anyway
    say(s, 'user', { kind: 'rule', a: 'admin.refund', d: 'confirm' }, 'a1');
    say(s, 'user', { kind: 'rule', a: 'order.submit', d: null }, 'a1');
    await until(() => evts(a, 'user').length === 5, 'rule events');
    expect(evts(a, 'user')).toEqual([
      { kind: 'rule', a: 'order.submit', d: 'deny' },
      { kind: 'rule', a: 'order.submit', d: 'allow' },
      { kind: 'rule', a: 'cart.add', d: 'allow' },
      { kind: 'rule', a: 'admin.refund', d: 'confirm' },
      { kind: 'rule', a: 'order.submit', d: null },
    ]);
    await recorded(audit, 5);
    expect(person(audit).map((r) => [r.method, r.action, r.value, r.outcome])).toEqual([
      ['rule', 'order.submit', 'deny', 'ok'],
      ['rule', 'order.submit', 'allow', 'ok'],
      ['rule', 'cart.add', 'allow', 'ok'],
      ['rule', 'admin.refund', 'confirm', 'ok'],
      ['rule', 'order.submit', 'none', 'ok'],
    ]);
    // Dangerous, and bypass is not on offer here: that rule is more than the hub's policy
    // allows. It is recorded as refused and neither kept nor told to the agent, and the
    // grant goes on: the hub still marks every request for the action itself.
    say(s, 'user', { kind: 'rule', a: 'admin.refund', d: 'allow' }, 'a1');
    await recorded(audit, 6);
    expect(person(audit).at(-1)).toEqual({ outcome: 'refused', agent: 'a1', surface: 's1', method: 'rule', action: 'admin.refund', value: 'allow' });
    await flush();
    expect(evts(a, 'user')).toHaveLength(5);
    expect(evts(a, 'grant')).toEqual([]);
    expect(audit.records.some((r) => r.kind === 'grant.end')).toBe(false);
    await a.peer.request('act', { s: 's1', a: 'admin.refund' });
    expect(s.reqs.filter((x) => x.m === 'act').map((x) => [x.p.a, x.frame.c])).toEqual([['admin.refund', 1]]);
  });

  it('a rule allow for an action the hub itself refuses is not taken: recorded as refused, not relayed, and the action stays refused', async () => {
    const { audit, a, s } = await attached({ policy: { profile: 'open', actions: { 'order.submit': 'deny' } } });
    say(s, 'user', { kind: 'rule', a: 'order.submit', d: 'allow' }, 'a1');
    await recorded(audit, 1);
    await flush();
    expect(evts(a, 'user')).toEqual([]);
    expect(person(audit)).toEqual([{ outcome: 'refused', agent: 'a1', surface: 's1', method: 'rule', action: 'order.submit', value: 'allow' }]);
    expect(audit.records.some((r) => r.kind === 'grant.end')).toBe(false);
    await rejectsWith(a.peer.request('act', { s: 's1', a: 'order.submit' }), 'E_DENIED');
    // What only tightens is taken for any declared action.
    say(s, 'user', { kind: 'rule', a: 'order.submit', d: 'deny' }, 'a1');
    await until(() => evts(a, 'user').length === 1, 'rule event');
    expect(evts(a, 'user')).toEqual([{ kind: 'rule', a: 'order.submit', d: 'deny' }]);
  });

  it('drops reports that are malformed, name no live grant, or name an action the surface did not declare', async () => {
    const { audit, a, s } = await attached();
    const bad: [unknown, string | undefined][] = [
      [{ kind: 'level', level: 'bypass' }, undefined], // no ag: a level is one agent's
      [{ kind: 'level', level: 'bypass' }, 'a9'],
      [{ kind: 'level', level: 'root' }, 'a1'],
      [{ kind: 'level' }, 'a1'],
      [{ kind: 'level', level: ['bypass'] }, 'a1'],
      [{ kind: 'rule', a: 'no.such.action', d: 'allow' }, 'a1'],
      [{ kind: 'rule', a: 'order.submit', d: 'yes' }, 'a1'],
      [{ kind: 'rule', a: 'order.submit' }, 'a1'],
      [{ kind: 'rule', a: 7, d: 'deny' }, 'a1'],
      [{ kind: 'rule', a: 'order.submit', d: 'deny' }, undefined],
    ];
    for (const [d, ag] of bad) say(s, 'user', d, ag);
    say(s, 'grant', { kind: 'scopes', scopes: ['observe'] }); // no ag
    say(s, 'grant', { kind: 'scopes', scopes: 'observe' }, 'a1');
    say(s, 'grant', { kind: 'level', level: 'bypass' }, 'a1'); // an unknown kind of grant event
    say(s, 'grant', { kind: 'expired' }, 'a1');
    say(s, 'grant', 'revoked', 'a1');
    await flush();
    expect(a.events.filter((e) => e.topic === 'user' || e.topic === 'grant')).toEqual([]);
    expect(person(audit)).toEqual([]);
    const r = await a.peer.request<{ rev: number }>('ui.click', { s: 's1', h: 'e1' });
    expect(r).toEqual({ rev: 1 });
  });

  it('a new grant starts at ask: a replacing attach is told nothing of the old level', async () => {
    const { audit, a, s } = await attached();
    say(s, 'user', { kind: 'level', level: 'bypass' }, 'a1');
    await until(() => evts(a, 'user').length === 1, 'level event');
    const again = await a.peer.request<AttachResult>('surface.attach', { s: 's1', scopes: ['observe', 'act'] });
    expect(again.grant.scopes).toEqual(['observe', 'act']);
    expect(Object.keys(again.grant).sort()).toEqual(['exp', 'id', 's', 'scopes']);
    await flush();
    expect(evts(a, 'user')).toHaveLength(1);
    await recorded(audit, 1);
    expect(person(audit)).toHaveLength(1);
  });

  it('a report that repeats what the hub holds changes nothing: it is not relayed, and such records are bounded and summarised', async () => {
    const now = 1_000_000;
    const { audit, a, s } = await attached({ now: () => now });
    // A new grant is at ask, has no rules and every scope: all of these repeat that.
    for (let i = 0; i < 30; i++) say(s, 'user', { kind: 'level', level: 'ask' }, 'a1');
    for (let i = 0; i < 20; i++) say(s, 'user', { kind: 'rule', a: 'cart.add', d: null }, 'a1');
    for (let i = 0; i < 10; i++) say(s, 'grant', { kind: 'scopes', scopes: ALL }, 'a1');
    await recorded(audit, 20);
    await flush();
    expect(a.events.filter((e) => e.topic === 'user' || e.topic === 'grant')).toEqual([]);
    expect(person(audit).filter((r) => r.outcome === 'ok')).toHaveLength(20);
    // The surface disconnecting flushes the summary.
    s.link.close();
    await until(() => audit.records.some((r) => r.kind === 'person' && r.outcome === 'suppressed'), 'summary');
    expect(audit.records.find((r) => r.kind === 'person' && r.outcome === 'suppressed')).toMatchObject({ surface: 's1', count: 40 });
  });

  it('a change is always recorded, whatever else the surface sent in the same second: repeats cannot use up its record', async () => {
    const now = 1_000_000;
    const { audit, a, s } = await attached({ now: () => now });
    for (let i = 0; i < 40; i++) say(s, 'user', { kind: 'level', level: 'ask' }, 'a1');
    say(s, 'user', { kind: 'level', level: 'bypass' }, 'a1');
    say(s, 'user', { kind: 'rule', a: 'order.submit', d: 'allow' }, 'a1');
    say(s, 'grant', { kind: 'scopes', scopes: ['observe'] }, 'a1');
    await until(() => evts(a, 'user').length === 2 && evts(a, 'grant').length === 1, 'the three changes');
    await until(() => person(audit).some((r) => r.method === 'scopes'), 'their records');
    // Each value the hub keeps and tells the agent is on record.
    expect(evts(a, 'user')).toEqual([
      { kind: 'level', level: 'bypass' },
      { kind: 'rule', a: 'order.submit', d: 'allow' },
    ]);
    expect(person(audit).filter((r) => r.value !== 'ask').map((r) => [r.outcome, r.method, r.action, r.value])).toEqual([
      ['ok', 'level', undefined, 'bypass'],
      ['ok', 'rule', 'order.submit', 'allow'],
      ['ok', 'scopes', undefined, 'observe'],
    ]);
    expect(person(audit).filter((r) => r.value === 'ask')).toHaveLength(20);
    expect((await verifyAuditChain(audit.records, { key: AUDIT_KEY })).ok).toBe(true);
  });

  it('a grant whose surface reports more changes in a second than a person makes is ended; the report that went too far is not kept or relayed', async () => {
    const now = 1_000_000;
    const { audit, a, s } = await attached({ now: () => now });
    // 20 changes are taken (a person does not make that many in a second); the 21st ends the grant.
    for (let i = 0; i < 25; i++) say(s, 'user', { kind: 'level', level: i % 2 ? 'ask' : 'auto' }, 'a1');
    await until(() => evts(a, 'grant').length === 1, 'grant revoked');
    await until(() => audit.records.some((r) => r.kind === 'grant.end'), 'grant.end record');
    await flush();
    expect(evts(a, 'user')).toHaveLength(20);
    expect(evts(a, 'grant')).toEqual([{ kind: 'revoked' }]);
    expect(s.reqs.filter((x) => x.m === 'detach').map((x) => [x.p, x.frame.ag])).toEqual([[{ why: 'hub' }, 'a1']]);
    const records = person(audit);
    expect(records.filter((r) => r.outcome === 'ok')).toHaveLength(20);
    expect(records.filter((r) => r.outcome === 'refused')).toEqual([{ outcome: 'refused', agent: 'a1', surface: 's1', method: 'level', value: 'auto' }]);
    expect(audit.records.filter((r) => r.kind === 'grant.end').map((r) => r.outcome)).toEqual(['reports']);
    await rejectsWith(a.peer.request('observe', { s: 's1' }), 'E_NOT_ATTACHED');
  });
});

describe('scope switches at the hub', () => {
  it('the grant carries the reported scopes that were granted at attach, never more; requests outside them are E_SCOPE', async () => {
    const { audit, a, s } = await attached({}, ['observe', 'act', 'ui']);
    expect((await a.peer.request<{ surfaces: any[] }>('surfaces.list', {})).surfaces[0].url).toBe('http://localhost:5173/');
    say(s, 'grant', { kind: 'scopes', scopes: ['act', 'nav', 'show', 'cursor', 'bogus', 7] }, 'a1');
    await until(() => evts(a, 'grant').length === 1, 'scopes event');
    // nav, show and cursor were never granted: the report cannot add them.
    expect(evts(a, 'grant')).toEqual([{ kind: 'scopes', scopes: ['act'] }]);
    await rejectsWith(a.peer.request('observe', { s: 's1' }), 'E_SCOPE');
    await rejectsWith(a.peer.request('ui.click', { s: 's1', h: 'e1' }), 'E_SCOPE');
    await rejectsWith(a.peer.request('nav.go', { s: 's1', url: '/x' }), 'E_SCOPE');
    await a.peer.request('act', { s: 's1', a: 'cart.add', args: { sku: 'latte' } });
    expect(s.reqs.filter((x) => x.m !== 'attach').map((x) => x.m)).toEqual(['act']);
    // Without observe the agent sees the reduced listing again, and hears no ui events.
    const changed = () => a.events.filter((e) => e.topic === 'surface' && (e.d as any).kind === 'changed').map((e) => (e.d as any).surface);
    await until(() => changed().length === 1, 'surface changed');
    expect(changed()[0]).toMatchObject({ url: 'http://localhost:5173', title: 'Brew Kiosk', attached: true });
    s.peer.event('ui', { rev: 3 });
    await flush();
    expect(evts(a, 'ui')).toEqual([]);

    // Everything off: the grant stays, and comes back when the person switches it on.
    say(s, 'grant', { kind: 'scopes', scopes: [] }, 'a1');
    await until(() => evts(a, 'grant').length === 2, 'scopes event');
    await rejectsWith(a.peer.request('act', { s: 's1', a: 'cart.add', args: { sku: 'latte' } }), 'E_SCOPE');
    say(s, 'grant', { kind: 'scopes', scopes: ['ui', 'observe', 'act'] }, 'a1');
    await until(() => evts(a, 'grant').length === 3, 'scopes event');
    expect(evts(a, 'grant').at(-1)).toEqual({ kind: 'scopes', scopes: ['observe', 'act', 'ui'] });
    await a.peer.request('observe', { s: 's1' });
    await recorded(audit, 3);
    expect(person(audit).map((r) => [r.method, r.value, r.outcome])).toEqual([
      ['scopes', 'act', 'ok'],
      ['scopes', 'none', 'ok'],
      ['scopes', 'observe act ui', 'ok'],
    ]);
  });

  it('without cursor the agent\'s pointer streams on the surface are closed', async () => {
    const { a, s } = await attached({ agents: TWO }, ['observe', 'cursor']);
    const b = await connectAgent(broker!, { kid: 'other', key: KEY2 });
    await b.peer.request('surface.attach', { s: 's1', scopes: ['cursor'] });
    const mine = await a.peer.request<{ ch: number }>('stream.open', { s: 's1', kind: 'pointer' });
    const theirs = await b.peer.request<{ ch: number }>('stream.open', { s: 's1', kind: 'pointer' });
    say(s, 'grant', { kind: 'scopes', scopes: ['observe'] }, 'a1');
    await until(() => s.reqs.some((x) => x.m === 'stream.close'), 'stream.close');
    await flush();
    expect(s.reqs.filter((x) => x.m === 'stream.close').map((x) => [x.p.ch, x.frame.ag])).toEqual([[mine.ch, 'a1']]);
    await rejectsWith(a.peer.request('stream.open', { s: 's1', kind: 'pointer' }), 'E_SCOPE');
    await rejectsWith(a.peer.request('cursor.move', { s: 's1', to: 'e1' }), 'E_SCOPE');
    // The other agent's stream is untouched.
    await b.peer.request('stream.close', { ch: theirs.ch });
  });
});

// ───────────────────────────── round 2 ─────────────────────────────
// The regression tests for the second review (of the fixes): docs/SECURITY.md, "Review".

describe('round 2: what the person tightened stays with the agent', () => {
  it('attach tells the surface which credential the agent holds, whatever session id or name it has this time', async () => {
    const made = makeBroker({ agents: TWO });
    broker = made.broker;
    const s = await connectSurface(broker);
    const a = await connectAgent(broker);
    const b = await connectAgent(broker, { kid: 'other', key: KEY2 });
    const again = await connectAgent(broker);
    for (const x of [a, b, again]) await x.peer.request<AttachResult>('surface.attach', { s: 's1', scopes: ['observe'] });
    expect(s.reqs.filter((x) => x.m === 'attach').map((x) => [x.frame.ag, x.p.cred])).toEqual([
      ['a1', 'default'],
      ['a2', 'other'],
      ['a3', 'default'],
    ]);
  });

  it('a grant starts with what the surface says is kept: Strict, the rules confirm and deny, scopes switched off; on record, in the attach result, and in force at the hub', async () => {
    const made = makeBroker();
    broker = made.broker;
    const a = await connectAgent(broker);
    const kept = { level: 'strict', rules: { 'order.submit': 'deny', 'cart.add': 'confirm' }, off: ['ui', 'cursor'] };
    const s = await connectSurface(broker, { handler: (m, p) => (m === 'attach' ? { scopes: p.scopes, ttlMs: 60_000, kept } : {}) });
    const r = await a.peer.request<AttachResult>('surface.attach', { s: 's1', scopes: ALL });
    // The scopes in force, and what stays of the level and the rules.
    expect(r.grant.scopes).toEqual(['observe', 'act', 'show', 'nav']);
    expect(r.kept).toEqual({ level: 'strict', rules: { 'cart.add': 'confirm', 'order.submit': 'deny' } });
    // A switched-off scope is refused by the hub from the first request on.
    await rejectsWith(a.peer.request('ui.click', { s: 's1', h: 'e1' }), 'E_SCOPE');
    await rejectsWith(a.peer.request('stream.open', { s: 's1', kind: 'pointer' }), 'E_SCOPE');
    expect(s.reqs.filter((x) => x.m === 'ui.click')).toEqual([]);
    await recorded(made.audit, 4);
    expect(person(made.audit)).toEqual([
      { outcome: 'kept', agent: 'a1', surface: 's1', method: 'level', value: 'strict' },
      { outcome: 'kept', agent: 'a1', surface: 's1', method: 'rule', value: 'confirm', action: 'cart.add' },
      { outcome: 'kept', agent: 'a1', surface: 's1', method: 'rule', value: 'deny', action: 'order.submit' },
      { outcome: 'kept', agent: 'a1', surface: 's1', method: 'scopes', value: 'observe act show nav' },
    ]);
    // The person switches a scope back on: it comes back, never beyond the grant.
    say(s, 'grant', { kind: 'scopes', scopes: ['observe', 'act', 'ui', 'show', 'nav', 'chat'] }, 'a1');
    await until(() => evts(a, 'grant').length === 1, 'the scopes event');
    expect(evts(a, 'grant')).toEqual([{ kind: 'scopes', scopes: ['observe', 'act', 'ui', 'show', 'nav'] }]);
  });

  it('nothing that lets an agent do more is read from it: no level but strict, no rule allow, no scope beyond the grant, no undeclared action', async () => {
    const made = makeBroker();
    broker = made.broker;
    const a = await connectAgent(broker);
    for (const kept of [
      { level: 'bypass', rules: { 'order.submit': 'allow', 'no.such': 'deny', __proto__: 'deny' }, off: ['nav', 'no-scope', 7] },
      { level: 'auto' },
      'strict',
      ['strict'],
      { rules: ['deny'], off: 'ui' },
      null,
    ]) {
      const s = await connectSurface(broker, { handler: (m, p) => (m === 'attach' ? { scopes: p.scopes, ttlMs: 60_000, kept } : {}) });
      const sid = s.session;
      const r = await a.peer.request<AttachResult>('surface.attach', { s: sid, scopes: ['observe', 'act'] });
      expect(r.grant.scopes, JSON.stringify(kept)).toEqual(['observe', 'act']);
      expect(r.kept, JSON.stringify(kept)).toBeUndefined();
      s.link.close();
      await flush();
    }
    expect(person(made.audit)).toEqual([]);
  });
});

describe('round 2: what the hub does when it cannot write its log', () => {
  const CHAT = ['observe', 'act', 'chat'];
  async function room(policy: Record<string, unknown>) {
    // A clock that stands still: the bound on records is per second.
    const now = 1_000_000;
    const made = makeBroker({ agents: TWO, policy: policy as never, now: () => now });
    broker = made.broker;
    const s = await connectSurface(broker);
    const a = await connectAgent(broker);
    const b = await connectAgent(broker, { kid: 'other', key: KEY2 });
    await a.peer.request<AttachResult>('surface.attach', { s: 's1', scopes: CHAT });
    await b.peer.request<AttachResult>('surface.attach', { s: 's1', scopes: CHAT });
    return { ...made, s, a, b };
  }
  const from = (ag: string, text: string, id = 1) => ({ id, from: { kind: 'agent', id: ag, name: 'x' }, text, ts: 1_700_000_000_000 });
  const chats = (x: FakeAgent) => x.events.filter((e) => e.topic === 'chat');

  it('a relay the hub\'s policy refuses is on record, within the bound for dropped relays', async () => {
    const { s, a, b, audit } = await room({ profile: 'open', chatRelay: 'person' });
    for (let i = 1; i <= 50; i++) s.peer.event('chat', from('a1', `secret ${i}`, i), { ag: 'a2' });
    s.peer.event('user', { kind: 'pause' });
    await until(() => a.events.some((e) => e.topic === 'user'), 'marker');
    await until(() => audit.records.filter((r) => r.kind === 'chat').length >= 20, 'the records');
    await broker!.flushAudit();
    await flush();
    expect(chats(b)).toEqual([]);
    const recs = audit.records.filter((r) => r.kind === 'chat');
    // The agent that spoke, the surface, that it was a relay and that it was refused. Never the text.
    expect(recs.length).toBe(20);
    expect(recs.every((r) => r.outcome === 'refused' && r.agent === 'a1' && r.surface === 's1' && r.method === 'relay')).toBe(true);
    expect(JSON.stringify(recs)).not.toContain('secret');
  });

  it('fails closed: with the log down, a report that lets an agent do or hear more ends the grant, one that only tightens is taken, and no agent\'s words are relayed', async () => {
    const { s, a, b, audit } = await room({ profile: 'open', chatRelay: 'person' });
    // Both hear each other while the log works.
    s.peer.event('user', { kind: 'relay', on: true }, { ag: 'a1' });
    s.peer.event('user', { kind: 'relay', on: true }, { ag: 'a2' });
    await until(() => b.events.some((e) => e.topic === 'user'), 'relay on');
    // The log breaks; one audited request trips it.
    const write = audit.write;
    audit.write = () => {
      throw new Error('disk full');
    };
    await rejectsWith(a.peer.request('act', { s: 's1', a: 'cart.add', args: { sku: 'x' } }), 'E_INTERNAL');
    // An agent's words are not relayed while nothing can be put on record, like the person's own.
    s.peer.event('chat', from('a1', 'heard while the log is down'), { ag: 'a2' });
    // Tightening is taken: Strict for a1, relay off for a2.
    s.peer.event('user', { kind: 'level', level: 'strict' }, { ag: 'a1' });
    s.peer.event('user', { kind: 'relay', on: false }, { ag: 'a2' });
    await until(() => evts(a, 'user').some((d) => (d as { kind?: string }).kind === 'level'), 'strict told');
    await until(() => evts(b, 'user').some((d) => (d as { kind?: string; on?: boolean }).kind === 'relay' && (d as { on?: boolean }).on === false), 'relay off told');
    expect(chats(b)).toEqual([]);
    expect(evts(a, 'grant')).toEqual([]);
    // Loosening is not: the surface has applied it already, so the grant ends.
    s.peer.event('user', { kind: 'level', level: 'bypass' }, { ag: 'a1' });
    s.peer.event('user', { kind: 'relay', on: true }, { ag: 'a2' });
    await until(() => evts(a, 'grant').length === 1 && evts(b, 'grant').length === 1, 'both grants ended');
    expect(evts(a, 'grant')).toEqual([{ kind: 'revoked' }]);
    expect(evts(a, 'user').filter((d) => (d as { level?: string }).level === 'bypass')).toEqual([]);
    expect(evts(b, 'user').filter((d) => (d as { on?: boolean }).on === true)).toHaveLength(1); // the one from before the log broke
    expect(s.reqs.filter((x) => x.m === 'detach').map((x) => [x.p, x.frame.ag])).toEqual([
      [{ why: 'hub' }, 'a1'],
      [{ why: 'hub' }, 'a2'],
    ]);
    await rejectsWith(a.peer.request('observe', { s: 's1' }), 'E_NOT_ATTACHED');
    audit.write = write;
  });
});
