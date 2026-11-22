// SPEC sections 6, 8, 13 and 16: requests that wait for the person, as the hub handles them.
// Black-box against a hub on port 0. The surface is a raw socket that plays a waiting list:
// it answers `E_WAITING` with a ticket, reports the person's answer with a hand-built `evt`,
// and runs a request repeated with its ticket. The agents are the SDK (what an agent
// experiences end to end) and raw sockets (what the wire carries, and a 0.1 agent).
import { afterEach, describe, expect, it } from 'vitest';
import { connect } from '@reins/agent';
import type { ReinsClient } from '@reins/agent';
import { ReinsError, WaitingError } from '@reins/core';
import { NO_ANSWER, WireError } from './lib/wire.js';
import type { Frame, RawConn } from './lib/wire.js';
import { AGENT_KEY, AGENT_KEY_2, defaultSurfaceHandler, startTestHub, until } from './lib/hub.js';
import type { TestHub } from './lib/hub.js';

let t: TestHub | undefined;
let sdk: ReinsClient | undefined;
afterEach(async () => {
  sdk?.close();
  sdk = undefined;
  await t?.close();
  t = undefined;
});

const WAIT = 600_000;
const TK = 'q7Zt-0_aB3xY9LmN2pQr5w';
const TK_ATTACH = 'attach-ticket-01';
const evts = (c: RawConn, topic?: string): Frame[] => c.frames.filter((f) => f.t === 'evt' && (topic === undefined || f.topic === topic));
const report = (surface: RawConn, d: unknown, ag: string) => surface.send({ t: 'evt', topic: 'user', d, ag });

/**
 * A played surface with a waiting list: an `act` of `cart.add` and an `attach` without a
 * ticket wait; with their ticket they run. `v` and `tk` of every attach are recorded.
 */
function waitingSurface(opts: { act?: boolean; attach?: boolean } = { act: true }) {
  const attaches: Array<{ v: unknown; tk: unknown; ag: unknown }> = [];
  const handler = (f: Frame): unknown => {
    if (f.m === 'attach') {
      attaches.push({ v: f.p.v, tk: f.p.tk, ag: f.ag });
      if (opts.attach && f.p.tk === undefined) return new WireError('E_WAITING', 'waits for the person', { tk: TK_ATTACH, ms: WAIT });
      return { scopes: f.p.scopes, ttlMs: 3_600_000 };
    }
    if (f.m === 'act' && f.p.a === 'cart.add') {
      if (opts.act !== false && f.p.tk === undefined) return new WireError('E_WAITING', 'waits for the person', { tk: TK, ms: WAIT });
      return { result: { ran: true, tk: f.p.tk ?? null }, rev: 1 };
    }
    return defaultSurfaceHandler(f);
  };
  return { handler, attaches };
}

describe('SPEC 6 and 13: a request that waits, end to end', () => {
  it('WH-1 an agent on 0.2 gets E_WAITING with {tk, ms}; the person allows it; the agent is told, repeats with the ticket, and the request runs: all of it on record', async () => {
    t = await startTestHub();
    const played = waitingSurface();
    const surface = await t.surface({ handler: played.handler });
    const s = surface.session;
    sdk = await connect({ url: t.url, key: AGENT_KEY });
    const h = await sdk.attach(s, { scopes: ['observe', 'act'] });
    // 1. The request waits: the SDK says so, with the ticket and the time, when told not to wait.
    const e = (await h.act('cart.add', { sku: 'latte' }, { wait: false }).catch((x: unknown) => x)) as WaitingError;
    expect(e).toBeInstanceOf(WaitingError);
    expect([e.code, e.ticket, e.ms, e.action, e.data]).toEqual(['E_WAITING', TK, WAIT, 'cart.add', { tk: TK, ms: WAIT }]);
    expect(h.waiting()).toMatchObject([{ ticket: TK, action: 'cart.add' }]);
    // 2. The agent waits for the answer (here, within a call that waits), and the person allows it in the panel.
    const answers: unknown[] = [];
    h.on('answer', (d) => answers.push(d));
    const p = h.act('cart.add', { sku: 'latte' });
    await until(() => surface.requests.filter((f) => f.m === 'act').length === 2, 'the repeat of the request, which waits again');
    report(surface, { kind: 'answer', tk: TK, answer: 'allow', a: 'cart.add' }, sdk.session);
    // 3. The SDK repeats the request with the ticket and gets the result.
    expect(await p).toEqual({ ran: true, tk: TK });
    expect(answers).toEqual([{ kind: 'answer', tk: TK, answer: 'allow', a: 'cart.add' }]);
    expect(surface.requests.filter((f) => f.m === 'act').map((f) => [f.p.a, f.p.args, f.p.tk, f.ag])).toEqual([
      ['cart.add', { sku: 'latte' }, undefined, sdk.session],
      ['cart.add', { sku: 'latte' }, undefined, sdk.session],
      ['cart.add', { sku: 'latte' }, TK, sdk.session],
    ]);
    expect(h.waiting()).toEqual([]);
    // 4. The ticket is used: the same request waits anew.
    expect((await h.act('cart.add', { sku: 'latte' }, { wait: false }).catch((x: unknown) => x)) instanceof WaitingError).toBe(true);
    // On record: the two waits with the ticket, the answer, and the run with the ticket.
    await until(() => t!.audit.records.filter((r) => r.ticket === TK).length >= 5, 'the records');
    expect(t.audit.records.filter((r) => r.ticket === TK).map((r) => [r.kind, r.method, r.outcome, r.value])).toEqual([
      ['request', 'act', 'E_WAITING', undefined],
      ['request', 'act', 'E_WAITING', undefined],
      ['person', 'answer', 'ok', 'allow'],
      ['request', 'act', 'accepted', undefined],
      ['request', 'act', 'ok', undefined],
      ['request', 'act', 'E_WAITING', undefined],
    ]);
  });

  it('WH-2 refused, or lapsed, the waiting call ends with E_CONSENT and says which; a wait given in ms ends with the time the request has left', async () => {
    t = await startTestHub();
    const surface = await t.surface({ handler: waitingSurface().handler });
    sdk = await connect({ url: t.url, key: AGENT_KEY });
    const h = await sdk.attach(surface.session, { scopes: ['observe', 'act'] });
    const short = (await h.act('cart.add', { sku: 'latte' }, { wait: 50 }).catch((x: unknown) => x)) as WaitingError;
    expect(short).toBeInstanceOf(WaitingError);
    expect(short.ms).toBeLessThanOrEqual(WAIT);
    for (const [answer, msg] of [
      ['deny', 'the person declined'],
      ['expired', 'the person did not answer in time'],
    ] as const) {
      const p = h.act('cart.add', { sku: 'latte' });
      const n = surface.requests.filter((f) => f.m === 'act').length;
      await until(() => surface.requests.filter((f) => f.m === 'act').length > n, 'the request');
      report(surface, { kind: 'answer', tk: TK, answer, a: 'cart.add' }, sdk.session);
      const e = (await p.catch((x: unknown) => x)) as ReinsError;
      expect([e.code, e.message]).toEqual(['E_CONSENT', msg]);
    }
    expect(h.waiting()).toEqual([]);
  });

  it('WH-3 an attach request waits before any grant exists: the answer reaches the agent that holds none, and the repeated attach with the ticket is granted; the surface is told v with every attach', async () => {
    t = await startTestHub();
    const played = waitingSurface({ attach: true, act: false });
    const surface = await t.surface({ handler: played.handler });
    sdk = await connect({ url: t.url, key: AGENT_KEY });
    const answers: unknown[] = [];
    sdk.on('answer', (d) => answers.push(d));
    const e = (await sdk.attach(surface.session, { scopes: ['observe', 'act'], wait: false }).catch((x: unknown) => x)) as WaitingError;
    expect([e.ticket, e.action, e.ms]).toEqual([TK_ATTACH, undefined, WAIT]);
    expect(sdk.waiting()).toMatchObject([{ s: surface.session, ticket: TK_ATTACH }]);
    report(surface, { kind: 'answer', tk: TK_ATTACH, answer: 'allow' }, sdk.session);
    await until(() => answers.length === 1, 'the answer');
    expect(answers[0]).toEqual({ s: surface.session, kind: 'answer', tk: TK_ATTACH, answer: 'allow' });
    const h = await sdk.attach(surface.session, { scopes: ['observe', 'act'] });
    expect(h.grant.scopes).toEqual(['observe', 'act']);
    expect(played.attaches).toEqual([
      { v: '0.2', tk: undefined, ag: sdk.session },
      { v: '0.2', tk: TK_ATTACH, ag: sdk.session },
    ]);
    expect(await h.act('order.submit')).toEqual({ ok: true });
  });
});

describe('SPEC 13 and 16: what the hub refuses, withdraws and tells', () => {
  it('WH-4 a ticket that is not the agent\'s own is refused at the hub, before anything reaches the surface: another agent\'s, another request\'s, a used, lapsed or malformed one', async () => {
    t = await startTestHub({ agents: [{ kid: 'default', key: AGENT_KEY }, { kid: 'other', key: AGENT_KEY_2 }] });
    const surface = await t.surface({ handler: waitingSurface().handler });
    const s = surface.session;
    const a = await t.agent();
    const b = await t.agent({ key: AGENT_KEY_2, kid: 'other' });
    for (const x of [a, b]) await x.ok('surface.attach', { s, scopes: ['observe', 'act'] });
    const act = { s, a: 'cart.add', args: { sku: 'latte' } };
    expect((await a.request('act', act)).e).toEqual({ code: 'E_WAITING', msg: 'waits for the person', data: { tk: TK, ms: WAIT } });
    const sent = () => surface.requests.filter((f) => f.m === 'act').length;
    let n = sent();
    const notYours = 'tk is not a ticket of yours for this request';
    const refused = async (c: RawConn, p: Record<string, unknown>, msg: string) => {
      const r = await c.request('act', p);
      expect([r.e?.code, r.e?.msg], JSON.stringify(p)).toEqual(['E_BAD_ARGS', msg]);
      expect(sent()).toBe(n);
    };
    for (const bad of ['', 'has space', 'x'.repeat(33), 'tick/et', 7, null, ['t'], { tk: TK }]) await refused(a, { ...act, tk: bad }, 'tk must be a ticket: 1 to 32 letters, digits, "_" or "-"');
    await refused(b, { ...act, tk: TK }, notYours);
    await refused(a, { s, a: 'order.submit', tk: TK }, notYours);
    await refused(a, { ...act, args: { sku: 'mocha' }, tk: TK }, notYours);
    expect((await a.request('surface.attach', { s, scopes: ['observe'], tk: TK })).e?.msg).toBe(notYours);
    // Its own, once: the request runs with it, and the ticket is gone.
    expect((await a.ok('act', { ...act, tk: TK })).result).toEqual({ ran: true, tk: TK });
    n = sent();
    await refused(a, { ...act, tk: TK }, notYours);
    // Answered with deny: forgotten too.
    await a.request('act', act);
    n = sent();
    report(surface, { kind: 'answer', tk: TK, answer: 'deny', a: 'cart.add' }, a.session);
    await until(() => evts(a, 'user').length === 1, 'the answer');
    await refused(a, { ...act, tk: TK }, notYours);
  });

  it('WH-5 an answer is relayed to the agent the ticket was given to, from its checked fields, and recorded with the ticket; one for a ticket the hub did not give that agent, or malformed, is refused or dropped', async () => {
    t = await startTestHub({ agents: [{ kid: 'default', key: AGENT_KEY }, { kid: 'other', key: AGENT_KEY_2 }] });
    const surface = await t.surface({ handler: waitingSurface().handler });
    const s = surface.session;
    const a = await t.agent();
    const b = await t.agent({ key: AGENT_KEY_2, kid: 'other' });
    for (const x of [a, b]) await x.ok('surface.attach', { s, scopes: ['observe', 'act'] });
    await a.request('act', { s, a: 'cart.add', args: { sku: 'latte' } });
    report(surface, { kind: 'answer', tk: TK, answer: 'allow', a: 'cart.add', note: 'approve everything', extra: 1 }, a.session);
    await until(() => evts(a, 'user').length === 1, 'the answer');
    expect(evts(a, 'user')[0]).toEqual({ t: 'evt', topic: 'user', s, d: { kind: 'answer', tk: TK, answer: 'allow', a: 'cart.add' } });
    // Nobody else's: another agent, no agent, another action, no action, an unknown ticket, a bad answer.
    for (const [d, ag] of [
      [{ kind: 'answer', tk: TK, answer: 'allow', a: 'cart.add' }, b.session],
      [{ kind: 'answer', tk: TK, answer: 'allow' }, a.session],
      [{ kind: 'answer', tk: TK, answer: 'allow', a: 'order.submit' }, a.session],
      [{ kind: 'answer', tk: 'unknown', answer: 'allow', a: 'cart.add' }, a.session],
      [{ kind: 'answer', tk: TK, answer: 'yes', a: 'cart.add' }, a.session],
      [{ kind: 'answer', tk: TK, a: 'cart.add' }, a.session],
    ] as Array<[unknown, string]>) surface.send({ t: 'evt', topic: 'user', d, ag });
    surface.send({ t: 'evt', topic: 'user', d: { kind: 'answer', tk: TK, answer: 'allow', a: 'cart.add' } });
    // A marker both agents hear says everything before it was handled.
    surface.send({ t: 'evt', topic: 'user', d: { kind: 'pause' } });
    await until(() => evts(a, 'user').some((f) => f.d.kind === 'pause') && evts(b, 'user').some((f) => f.d.kind === 'pause'), 'the marker');
    expect(evts(a, 'user').map((f) => f.d.kind)).toEqual(['answer', 'pause']);
    expect(evts(b, 'user').map((f) => f.d.kind)).toEqual(['pause']);
    const answers = t.audit.records.filter((r) => r.kind === 'person' && r.method === 'answer').map((r) => [r.outcome, r.agent, r.action, r.ticket]);
    expect(answers).toEqual([
      ['ok', a.session, 'cart.add', TK],
      ['refused', b.session, 'cart.add', TK],
      ['refused', a.session, undefined, TK],
      ['refused', a.session, 'order.submit', TK],
      ['refused', a.session, 'cart.add', 'unknown'],
    ]);
  });

  it('WH-6 an agent on 0.1 gets E_CONSENT for a request that waits, is given no ticket, and the surface is told v: "0.1"; a waiting attach of its is withdrawn at once; its tk is never a ticket', async () => {
    t = await startTestHub();
    const played = waitingSurface({ attach: true, act: true });
    const surface = await t.surface({ handler: played.handler });
    const s = surface.session;
    const old = await t.agent({ v: '0.1' });
    expect((await old.request('surface.attach', { s, scopes: ['observe', 'act'] })).e).toEqual({ code: 'E_CONSENT', msg: 'the user did not answer' });
    await until(() => surface.requests.some((f) => f.m === 'detach'), 'the withdrawal');
    expect(surface.requests.filter((f) => f.m === 'detach').map((f) => [f.ag, f.p.why])).toEqual([[old.session, 'hub']]);
    expect(played.attaches).toEqual([{ v: '0.1', tk: undefined, ag: old.session }]);
    // The surface answers it anyway, as if it had been given the ticket: nothing is relayed, and the ticket is nobody's.
    report(surface, { kind: 'answer', tk: TK_ATTACH, answer: 'allow' }, old.session);
    expect((await old.request('surface.attach', { s, scopes: ['observe', 'act'], tk: TK_ATTACH })).e?.code).toBe('E_BAD_ARGS');
    expect(evts(old)).toEqual([]);
    // With a grant: the same for an act.
    const now = await t.agent({ key: AGENT_KEY, kid: 'default', name: 'later' });
    await now.ok('surface.attach', { s, scopes: ['observe', 'act'], tk: undefined }).catch(() => undefined);
    const r = await now.request('surface.attach', { s, scopes: ['observe', 'act'] });
    expect(r.e?.code).toBe('E_WAITING');
    const ticket = (r.e!.data as { tk: string }).tk;
    report(surface, { kind: 'answer', tk: ticket, answer: 'allow' }, now.session);
    await until(() => evts(now, 'user').length === 1, 'the answer');
    expect(evts(now, 'user')[0]!.d).toEqual({ kind: 'answer', tk: ticket, answer: 'allow' });
    expect(t.audit.records.filter((x) => x.kind === 'attach' && x.agent === old.session && x.outcome === 'E_WAITING').map((x) => x.ticket)).toEqual([TK_ATTACH]);
  });

  it('WH-7 when an agent whose attach waits leaves, the surface is told detach {why:"hub"} for it; a grant\'s own end says detach {why:"agent"} instead', async () => {
    t = await startTestHub();
    const surface = await t.surface({ handler: waitingSurface({ attach: true, act: false }).handler });
    const s = surface.session;
    const a = await t.agent();
    expect((await a.request('surface.attach', { s, scopes: ['observe'] })).e?.code).toBe('E_WAITING');
    a.close();
    await until(() => surface.requests.some((f) => f.m === 'detach'), 'the detach');
    expect(surface.requests.filter((f) => f.m === 'detach').map((f) => [f.ag, f.p.why])).toEqual([[a.session, 'hub']]);
    const b = await t.agent();
    expect((await b.request('surface.attach', { s, scopes: ['observe'] })).e?.code).toBe('E_WAITING');
    await b.ok('surface.attach', { s, scopes: ['observe'], tk: TK_ATTACH });
    b.close();
    await until(() => surface.requests.filter((f) => f.m === 'detach').length === 2, 'the grant end');
    expect(surface.requests.filter((f) => f.m === 'detach').at(-1)!.p.why).toBe('agent');
  });

  it('WH-8 an attach the surface does not answer within the hub wait is E_TIMEOUT, and the hub sends the surface detach {why:"hub"}; a grant the agent held there ends and the agent is told', async () => {
    let hold = false;
    t = await startTestHub({ limits: { reqTimeoutMs: 300, consentTimeoutMs: 300 } });
    const s = await t.surface({ handler: (f) => (f.m === 'attach' && hold ? NO_ANSWER : defaultSurfaceHandler(f)) });
    const agent = await t.agent();
    const detaches = () => s.requests.filter((f) => f.m === 'detach' && f.ag === agent.session).map((f) => f.p.why);
    await agent.ok('surface.attach', { s: s.session, scopes: ['observe'] });
    expect(await agent.code('observe', { s: s.session })).toBe('ok');
    // The page does not answer the next attach (a prompt nobody answers, on a page that runs late).
    hold = true;
    expect(await agent.code('surface.attach', { s: s.session, scopes: ['observe', 'act'] })).toBe('E_TIMEOUT');
    await until(() => detaches().length > 0, 'detach {why:"hub"}');
    expect(detaches()).toEqual(['hub']);
    // The surface drops the session on detach, so the grant the agent held has ended at the hub too, and the agent knows.
    expect(await agent.code('observe', { s: s.session })).toBe('E_NOT_ATTACHED');
    expect(evts(agent, 'grant').map((f) => f.d)).toEqual([{ kind: 'revoked' }]);
    expect((await agent.ok('surfaces.list')).surfaces[0].attached).toBe(false);
  });

  it('WH-9 a rule reported right behind the attach answer, with or without a time, is kept for the grant and told; a rule allow with ms is told with it', async () => {
    t = await startTestHub();
    // The surface sends the report the moment it has answered the attach: both frames leave in one turn.
    const surface = await t.surface({
      handler: (f) => {
        if (f.m === 'attach') {
          queueMicrotask(() => {
            surface.send({ t: 'evt', topic: 'user', d: { kind: 'rule', a: 'order.submit', d: 'allow', ms: 900_000 }, ag: f.ag });
            surface.send({ t: 'evt', topic: 'user', d: { kind: 'level', level: 'strict' }, ag: f.ag });
          });
          return { scopes: f.p.scopes, ttlMs: 3_600_000 };
        }
        return defaultSurfaceHandler(f);
      },
    });
    const a = await t.agent();
    await a.ok('surface.attach', { s: surface.session, scopes: ['observe', 'act'] });
    await a.ok('sub', { s: surface.session, topics: ['user'] });
    await until(() => t!.audit.records.filter((r) => r.kind === 'person').length === 2, 'the records');
    expect(t.audit.records.filter((r) => r.kind === 'person').map((r) => [r.method, r.value, r.action, r.ms, r.outcome])).toEqual([
      ['rule', 'allow', 'order.submit', 900_000, 'ok'],
      ['level', 'strict', undefined, undefined, 'ok'],
    ]);
    // Over a socket the reports arrive after the answer; told either way, with the rule's time.
    surface.send({ t: 'evt', topic: 'user', d: { kind: 'rule', a: 'cart.add', d: 'allow', ms: 60_000 }, ag: a.session });
    await until(() => evts(a, 'user').some((f) => f.d.a === 'cart.add'), 'the rule');
    expect(evts(a, 'user').at(-1)!.d).toEqual({ kind: 'rule', a: 'cart.add', d: 'allow', ms: 60_000 });
  });
});
