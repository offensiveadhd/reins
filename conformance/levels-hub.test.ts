// SPEC sections 6, 8, 12 and 13: what the person set for a grant, as the hub handles it.
// Black-box against a hub on port 0; the agents and the surface are raw sockets, and the
// surface's reports are hand-built `evt` frames.
import { afterEach, describe, expect, it } from 'vitest';
import type { Frame, RawConn } from './lib/wire.js';
import { AGENT_KEY, AGENT_KEY_2, defaultSurfaceHandler, startTestHub, until } from './lib/hub.js';
import type { TestHub } from './lib/hub.js';

let t: TestHub | undefined;
afterEach(async () => {
  await t?.close();
  t = undefined;
});

const ALL = ['observe', 'act', 'ui', 'cursor', 'show', 'nav'];

async function attached(over: Parameters<typeof startTestHub>[0] = {}, scopes = ALL) {
  t = await startTestHub(over);
  const surface = await t.surface();
  const agent = await t.agent();
  const grant = await agent.ok('surface.attach', { s: surface.session, scopes });
  return { t, surface, agent, s: surface.session, grant };
}

const report = (surface: RawConn, topic: 'user' | 'grant', d: unknown, ag?: string) => surface.send({ t: 'evt', topic, d, ...(ag !== undefined && { ag }) });
const evts = (c: RawConn, topic: string): Frame[] => c.frames.filter((f) => f.t === 'evt' && f.topic === topic);
const person = (hub: TestHub) => hub.audit.records.filter((r) => r.kind === 'person');

describe('SPEC 8 and 12: the hub caps the levels', () => {
  it('LV-10 the hub sends its policy\'s human.levels to the surface in attach', async () => {
    const { surface } = await attached({ policy: { profile: 'open', human: { levels: ['auto', 'strict'] } } });
    expect(surface.requests.find((f) => f.m === 'attach')!.p.levels).toEqual(['strict', 'auto']);
    await t!.close();
    const kiosk = await attached({ policy: 'kiosk' }, ['observe', 'act']);
    expect(kiosk.surface.requests.find((f) => f.m === 'attach')!.p.levels).toEqual([]);
  });

  it('LV-10 the hub sends what its policy decides for each action of the surface in attach, and acts as it said', async () => {
    // guarded: a sensitive action is confirmed, a dangerous one denied; an override by name comes first.
    const { surface, agent, s } = await attached({ policy: { profile: 'guarded', actions: { 'cart.add': 'confirm' } } });
    expect(surface.requests.find((f) => f.m === 'attach')!.p.decisions).toEqual({ 'cart.add': 'confirm', 'order.submit': 'confirm', 'admin.refund': 'deny' });
    // Confirm is the mark on the forwarded request; deny is the hub's own refusal.
    expect(await agent.code('act', { s, a: 'cart.add', args: { sku: 'x' } })).toBe('ok');
    expect(surface.requests.filter((f) => f.m === 'act').map((f) => [f.p.a, f.c])).toEqual([['cart.add', 1]]);
    expect(await agent.code('act', { s, a: 'admin.refund' })).toBe('E_DENIED');
    await t!.close();
    const open = await attached();
    expect(open.surface.requests.find((f) => f.m === 'attach')!.p.decisions).toEqual({ 'cart.add': 'allow', 'order.submit': 'confirm', 'admin.refund': 'confirm' });
    expect(await open.agent.code('act', { s: open.s, a: 'cart.add', args: { sku: 'x' } })).toBe('ok');
    expect(open.surface.requests.find((f) => f.m === 'act')!.c).toBeUndefined();
  });

  it('LV-2 the hub takes strict and ask whatever its policy lists: neither lets an agent do more', async () => {
    const { surface, agent } = await attached({ policy: { profile: 'open', human: { levels: [] } } });
    report(surface, 'user', { kind: 'level', level: 'strict' }, agent.session);
    report(surface, 'user', { kind: 'level', level: 'ask' }, agent.session);
    await until(() => evts(agent, 'user').length === 2, 'level events');
    expect(evts(agent, 'user').map((f) => f.d)).toEqual([
      { kind: 'level', level: 'strict' },
      { kind: 'level', level: 'ask' },
    ]);
    expect(evts(agent, 'grant')).toEqual([]);
  });

  it('LV-10 the hub ends the grant when the surface reports auto or bypass that its policy does not offer: detach {why:"hub"}, evt grant revoked, both recorded', async () => {
    for (const [levels, reported] of [
      [['strict', 'ask'], 'auto'],
      [['strict', 'ask', 'auto'], 'bypass'],
    ] as const) {
      const { surface, agent, s } = await attached({ policy: { profile: 'open', human: { levels: [...levels] } } });
      report(surface, 'user', { kind: 'level', level: reported }, agent.session);
      await until(() => evts(agent, 'grant').length > 0, 'grant revoked');
      expect(evts(agent, 'grant').map((f) => [f.s, f.d])).toEqual([[s, { kind: 'revoked' }]]);
      expect(evts(agent, 'user')).toEqual([]);
      await until(() => surface.requests.some((f) => f.m === 'detach'), 'detach');
      expect(surface.requests.filter((f) => f.m === 'detach').map((f) => [f.p.why, f.ag])).toEqual([['hub', agent.session]]);
      expect(await agent.code('observe', { s })).toBe('E_NOT_ATTACHED');
      await until(() => t!.audit.records.some((r) => r.kind === 'grant.end'), 'grant.end record');
      expect(person(t!).map((r) => [r.outcome, r.method, r.value, r.agent, r.surface])).toEqual([['refused', 'level', reported, agent.session, s]]);
      expect(t!.audit.records.filter((r) => r.kind === 'grant.end').map((r) => r.outcome)).toEqual(['level']);
      await t!.close();
    }
  });

  it('LV-11 a rule allow the hub\'s policy would not let waive anything is recorded as refused and neither kept nor relayed; the grant goes on', async () => {
    // open: order.submit (sensitive) and admin.refund (dangerous) are `confirm` at the hub; auto is on offer, bypass is not.
    const { surface, agent, s } = await attached({ policy: { profile: 'open', actions: { 'cart.add': 'deny' }, human: { levels: ['strict', 'ask', 'auto'] } } });
    report(surface, 'user', { kind: 'rule', a: 'order.submit', d: 'allow' }, agent.session); // auto would waive it: taken
    report(surface, 'user', { kind: 'rule', a: 'admin.refund', d: 'allow' }, agent.session); // would need bypass
    report(surface, 'user', { kind: 'rule', a: 'cart.add', d: 'allow' }, agent.session); // the hub denies the action
    report(surface, 'user', { kind: 'rule', a: 'admin.refund', d: 'confirm' }, agent.session); // tightens: taken
    await until(() => evts(agent, 'user').length === 2, 'the two rules that were taken');
    await until(() => person(t!).length === 4, 'person records');
    expect(evts(agent, 'user').map((f) => f.d)).toEqual([
      { kind: 'rule', a: 'order.submit', d: 'allow' },
      { kind: 'rule', a: 'admin.refund', d: 'confirm' },
    ]);
    expect(person(t!).map((r) => [r.outcome, r.action, r.value])).toEqual([
      ['ok', 'order.submit', 'allow'],
      ['refused', 'admin.refund', 'allow'],
      ['refused', 'cart.add', 'allow'],
      ['ok', 'admin.refund', 'confirm'],
    ]);
    // No grant ended over it, and the hub still marks or refuses each request itself.
    expect(evts(agent, 'grant')).toEqual([]);
    expect(t!.audit.records.some((r) => r.kind === 'grant.end')).toBe(false);
    expect(await agent.code('act', { s, a: 'admin.refund' })).toBe('ok');
    expect(surface.requests.find((f) => f.m === 'act')!.c).toBe(1);
    expect(await agent.code('act', { s, a: 'cart.add', args: { sku: 'x' } })).toBe('E_DENIED');
  });

  it('LV-22 a change of what the person set is always recorded; repeats are recorded at most 20 a second per surface and never relayed; a grant that reports more than 20 changes in a second is ended', async () => {
    const { surface, agent, s } = await attached();
    // Forty reports that repeat what the hub holds (a new grant is at ask), then a change.
    for (let i = 0; i < 40; i++) report(surface, 'user', { kind: 'level', level: 'ask' }, agent.session);
    report(surface, 'user', { kind: 'level', level: 'bypass' }, agent.session);
    await until(() => evts(agent, 'user').length === 1, 'the change');
    await until(() => person(t!).some((r) => r.value === 'bypass'), 'its record');
    // The repeats used up their records; the change has its own, and it alone was relayed.
    expect(evts(agent, 'user').map((f) => f.d)).toEqual([{ kind: 'level', level: 'bypass' }]);
    expect(person(t!).filter((r) => r.value === 'ask' && r.outcome === 'ok')).toHaveLength(20);
    expect(person(t!).filter((r) => r.value === 'bypass').map((r) => r.outcome)).toEqual(['ok']);
    // More changes in a second than a person makes: the grant ends, and the one that went too far is not relayed.
    for (let i = 0; i < 30; i++) report(surface, 'user', { kind: 'level', level: i % 2 ? 'bypass' : 'auto' }, agent.session);
    await until(() => evts(agent, 'grant').length > 0, 'grant revoked');
    expect(evts(agent, 'grant').map((f) => f.d)).toEqual([{ kind: 'revoked' }]);
    expect(evts(agent, 'user').length).toBeLessThanOrEqual(20);
    await until(() => surface.requests.some((f) => f.m === 'detach'), 'detach');
    expect(surface.requests.filter((f) => f.m === 'detach').map((f) => [f.p.why, f.ag])).toEqual([['hub', agent.session]]);
    await until(() => t!.audit.records.some((r) => r.kind === 'grant.end'), 'grant.end record');
    expect(t!.audit.records.filter((r) => r.kind === 'grant.end').map((r) => r.outcome)).toEqual(['reports']);
    expect(person(t!).filter((r) => r.outcome === 'refused')).toHaveLength(1);
    expect(await agent.code('observe', { s })).toBe('E_NOT_ATTACHED');
  });

  it('LV-11 level and rule reports reach the named agent alone, built from the checked values, and are recorded', async () => {
    t = await startTestHub();
    const surface = await t.surface();
    const one = await t.agent();
    const two = await t.agent({ key: AGENT_KEY_2, kid: 'other' });
    await one.ok('surface.attach', { s: surface.session, scopes: ['observe', 'act'] });
    await two.ok('surface.attach', { s: surface.session, scopes: ['observe', 'act'] });
    report(surface, 'user', { kind: 'level', level: 'bypass', note: 'not relayed' }, one.session);
    report(surface, 'user', { kind: 'rule', a: 'order.submit', d: 'deny', note: 'not relayed' }, one.session);
    report(surface, 'user', { kind: 'rule', a: 'order.submit', d: null }, one.session);
    await until(() => evts(one, 'user').length === 3, 'events for the named agent');
    expect(evts(one, 'user').map((f) => [f.s, f.d])).toEqual([
      [surface.session, { kind: 'level', level: 'bypass' }],
      [surface.session, { kind: 'rule', a: 'order.submit', d: 'deny' }],
      [surface.session, { kind: 'rule', a: 'order.submit', d: null }],
    ]);
    await two.ok('hub.info');
    expect(evts(two, 'user')).toEqual([]);
    await until(() => person(t!).length === 3, 'person records');
    expect(person(t!).map((r) => [r.outcome, r.agent, r.method, r.action, r.value])).toEqual([
      ['ok', one.session, 'level', undefined, 'bypass'],
      ['ok', one.session, 'rule', 'order.submit', 'deny'],
      ['ok', one.session, 'rule', 'order.submit', 'none'],
    ]);
    expect(person(t!).every((r) => r.args === undefined)).toBe(true);
  });

  it('LV-11 malformed reports, reports without ag and grant events of an unknown kind are dropped and not relayed', async () => {
    const { surface, agent, s } = await attached();
    report(surface, 'user', { kind: 'level', level: 'bypass' }); // no ag
    report(surface, 'user', { kind: 'level', level: 'root' }, agent.session);
    report(surface, 'user', { kind: 'level', level: 'bypass' }, 'a99');
    report(surface, 'user', { kind: 'rule', a: 'no.such.action', d: 'allow' }, agent.session);
    report(surface, 'user', { kind: 'rule', a: 'order.submit', d: 'always' }, agent.session);
    report(surface, 'grant', { kind: 'scopes', scopes: ['observe'] }); // no ag
    report(surface, 'grant', { kind: 'scopes', scopes: 'observe' }, agent.session);
    report(surface, 'grant', { kind: 'level', level: 'bypass' }, agent.session);
    report(surface, 'grant', { kind: 'expired' }, agent.session);
    // A marker that is relayed, so that everything before it has been handled.
    report(surface, 'user', { kind: 'pause' });
    await until(() => evts(agent, 'user').length > 0, 'pause event');
    expect(evts(agent, 'user').map((f) => f.d)).toEqual([{ kind: 'pause' }]);
    expect(evts(agent, 'grant')).toEqual([]);
    expect(person(t!)).toEqual([]);
    expect(await agent.code('ui.click', { s, h: 'e1' })).toBe('ok');
  });
});

describe('SPEC 8: scope switches', () => {
  it('LV-9 the hub lets a grant carry only the reported scopes that were granted at attach, and refuses the rest with E_SCOPE', async () => {
    const { surface, agent, s } = await attached({}, ['observe', 'act', 'ui']);
    report(surface, 'grant', { kind: 'scopes', scopes: ['act', 'nav', 'show', 'cursor', 'bogus'] }, agent.session);
    await until(() => evts(agent, 'grant').length === 1, 'scopes event');
    expect(evts(agent, 'grant').map((f) => [f.s, f.d])).toEqual([[s, { kind: 'scopes', scopes: ['act'] }]]);
    const before = surface.requests.length;
    expect(await agent.code('observe', { s })).toBe('E_SCOPE');
    expect(await agent.code('ui.click', { s, h: 'e1' })).toBe('E_SCOPE');
    expect(await agent.code('nav.go', { s, url: '/menu' })).toBe('E_SCOPE');
    expect(await agent.code('show.toast', { s, text: 'x' })).toBe('E_SCOPE');
    expect(surface.requests.length).toBe(before);
    expect(await agent.code('act', { s, a: 'cart.add', args: { sku: 'latte' } })).toBe('ok');
    // Every scope off: the grant is still there, and comes back when the person switches it on.
    report(surface, 'grant', { kind: 'scopes', scopes: [] }, agent.session);
    await until(() => evts(agent, 'grant').length === 2, 'scopes event');
    expect(await agent.code('act', { s, a: 'cart.add', args: { sku: 'latte' } })).toBe('E_SCOPE');
    report(surface, 'grant', { kind: 'scopes', scopes: ['ui', 'act', 'observe', 'nav'] }, agent.session);
    await until(() => evts(agent, 'grant').length === 3, 'scopes event');
    expect(evts(agent, 'grant').at(-1)!.d).toEqual({ kind: 'scopes', scopes: ['observe', 'act', 'ui'] });
    expect(await agent.code('observe', { s })).toBe('ok');
    await until(() => person(t!).length === 3, 'person records');
    expect(person(t!).map((r) => [r.method, r.value, r.outcome])).toEqual([
      ['scopes', 'act', 'ok'],
      ['scopes', 'none', 'ok'],
      ['scopes', 'observe act ui', 'ok'],
    ]);
  });

  it('LV-9 when cursor is switched off the hub closes that agent\'s pointer streams on the surface', async () => {
    t = await startTestHub();
    const surface = await t.surface();
    const one = await t.agent();
    const two = await t.agent({ key: AGENT_KEY_2, kid: 'other' });
    await one.ok('surface.attach', { s: surface.session, scopes: ['observe', 'cursor'] });
    await two.ok('surface.attach', { s: surface.session, scopes: ['cursor'] });
    const mine = await one.ok('stream.open', { s: surface.session, kind: 'pointer' });
    const theirs = await two.ok('stream.open', { s: surface.session, kind: 'pointer' });
    report(surface, 'grant', { kind: 'scopes', scopes: ['observe'] }, one.session);
    await until(() => surface.requests.some((f) => f.m === 'stream.close'), 'stream.close');
    expect(surface.requests.filter((f) => f.m === 'stream.close').map((f) => [f.p.ch, f.ag])).toEqual([[mine.ch, one.session]]);
    expect(await one.code('stream.open', { s: surface.session, kind: 'pointer' })).toBe('E_SCOPE');
    expect(await two.code('stream.close', { ch: theirs.ch })).toBe('ok');
  });

  it('LV-6 a grant that replaces another starts clean at the hub: every granted scope is on again', async () => {
    const { surface, agent, s } = await attached({}, ['observe', 'act']);
    report(surface, 'grant', { kind: 'scopes', scopes: [] }, agent.session);
    await until(() => evts(agent, 'grant').length === 1, 'scopes event');
    expect(await agent.code('observe', { s })).toBe('E_SCOPE');
    const again = await agent.ok('surface.attach', { s, scopes: ['observe', 'act'] });
    expect(again.grant.scopes).toEqual(['observe', 'act']);
    expect(await agent.code('observe', { s })).toBe('ok');
  });
});

describe('SPEC 8 and 13: what the person tightened stays with the agent', () => {
  it('LV-27 the hub sends the id of the agent\'s credential in attach, and starts a grant with what the surface answers as kept: Strict, the rules confirm and deny, scopes switched off; never with anything that lets the agent do more', async () => {
    t = await startTestHub();
    const kept = { level: 'strict', rules: { 'order.submit': 'deny', 'cart.add': 'confirm' }, off: ['ui'] };
    const surface = await t.surface({ handler: (f) => (f.m === 'attach' ? { scopes: f.p.scopes, ttlMs: 3_600_000, kept } : defaultSurfaceHandler(f)) });
    const agent = await t.agent();
    const r = await agent.ok('surface.attach', { s: surface.session, scopes: ['observe', 'act', 'ui'] });
    // The credential's id: what stays the same when the agent comes back under another session id or name.
    expect(surface.requests.find((f) => f.m === 'attach')!.p.cred).toBe('default');
    // The grant carries the scopes in force, and the result says what stays of the level and the rules.
    expect(r.grant.scopes).toEqual(['observe', 'act']);
    expect(r.kept).toEqual({ level: 'strict', rules: { 'cart.add': 'confirm', 'order.submit': 'deny' } });
    expect(await agent.code('ui.click', { s: surface.session, h: 'e1' })).toBe('E_SCOPE');
    await until(() => person(t!).length === 4, 'the records of what is kept');
    expect(person(t!).map((x) => [x.outcome, x.method, x.action, x.value])).toEqual([
      ['kept', 'level', undefined, 'strict'],
      ['kept', 'rule', 'cart.add', 'confirm'],
      ['kept', 'rule', 'order.submit', 'deny'],
      ['kept', 'scopes', undefined, 'observe act'],
    ]);
    await t.close();

    // What would let the agent do more is not read from the answer at all.
    t = await startTestHub();
    const loose = { level: 'bypass', rules: { 'order.submit': 'allow', 'no.such.action': 'deny' }, off: ['nav', 7] };
    const s2 = await t.surface({ handler: (f) => (f.m === 'attach' ? { scopes: f.p.scopes, ttlMs: 3_600_000, kept: loose } : defaultSurfaceHandler(f)) });
    const a2 = await t.agent();
    const r2 = await a2.ok('surface.attach', { s: s2.session, scopes: ['observe', 'act'] });
    expect(r2.grant.scopes).toEqual(['observe', 'act']);
    expect(r2.kept).toBeUndefined();
    expect(person(t)).toEqual([]);
  });
});

describe('SPEC 13: fail closed', () => {
  it('LV-33 while the audit log cannot be written, a report that lets an agent do more ends the grant, and one that only tightens is taken', async () => {
    const { surface, agent, s } = await attached();
    const write = t!.audit.write;
    t!.audit.write = () => {
      throw new Error('disk full');
    };
    // One audited request finds out.
    expect(await agent.code('act', { s, a: 'cart.add', args: { sku: 'x' } })).toBe('E_INTERNAL');
    report(surface, 'user', { kind: 'level', level: 'strict' }, agent.session);
    report(surface, 'user', { kind: 'rule', a: 'cart.add', d: 'deny' }, agent.session);
    report(surface, 'grant', { kind: 'scopes', scopes: ['observe', 'act'] }, agent.session);
    await until(() => evts(agent, 'user').length === 2 && evts(agent, 'grant').length === 1, 'the tightenings');
    expect(evts(agent, 'user').map((f) => f.d)).toEqual([
      { kind: 'level', level: 'strict' },
      { kind: 'rule', a: 'cart.add', d: 'deny' },
    ]);
    expect(evts(agent, 'grant').map((f) => f.d)).toEqual([{ kind: 'scopes', scopes: ['observe', 'act'] }]);
    // The surface has put the grant at bypass already. The hub cannot put that on record: the grant ends.
    report(surface, 'user', { kind: 'level', level: 'bypass' }, agent.session);
    await until(() => evts(agent, 'grant').some((f) => f.d.kind === 'revoked'), 'the grant to end');
    expect(evts(agent, 'user')).toHaveLength(2);
    expect(surface.requests.filter((f) => f.m === 'detach').map((f) => [f.p, f.ag])).toEqual([[{ why: 'hub' }, agent.session]]);
    expect(await agent.code('observe', { s })).toBe('E_NOT_ATTACHED');
    t!.audit.write = write;
  });
});

describe('SPEC 14: security requirements (hub), rule 15', () => {
  it('S14.15 the hub ends a grant whose surface reports a level beyond the hub\'s policy, and never widens a grant on a surface\'s word', async () => {
    const { surface, agent, s } = await attached({ policy: { profile: 'guarded', human: { levels: [] } }, agents: [{ kid: 'default', key: AGENT_KEY, scopes: ['observe', 'act'] }] });
    // The credential caps the grant at observe and act: a report cannot add ui. What is left
    // of it is what the grant carries already, so nothing changes and nothing is told.
    report(surface, 'grant', { kind: 'scopes', scopes: ['observe', 'act', 'ui', 'nav'] }, agent.session);
    await until(() => person(t!).length === 1, 'the record of the report');
    expect(person(t!).map((r) => [r.method, r.value])).toEqual([['scopes', 'observe act']]);
    expect(evts(agent, 'grant')).toEqual([]);
    expect(await agent.code('ui.click', { s, h: 'e1' })).toBe('E_SCOPE');
    // The hub's policy denies dangerous actions: no report changes that, and the hub does
    // not pass such a rule on as if it held.
    report(surface, 'user', { kind: 'rule', a: 'admin.refund', d: 'allow' }, agent.session);
    await until(() => person(t!).length === 2, 'the record of the report');
    expect(person(t!).at(-1)).toMatchObject({ outcome: 'refused', method: 'rule', action: 'admin.refund', value: 'allow' });
    expect(evts(agent, 'user')).toEqual([]);
    expect(await agent.code('act', { s, a: 'admin.refund' })).toBe('E_DENIED');
    report(surface, 'user', { kind: 'level', level: 'bypass' }, agent.session);
    await until(() => evts(agent, 'grant').some((f) => f.d.kind === 'revoked'), 'grant revoked');
    expect(await agent.code('act', { s, a: 'cart.add', args: { sku: 'x' } })).toBe('E_NOT_ATTACHED');
  });
});
