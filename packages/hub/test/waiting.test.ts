// Requests that wait for the person (SPEC 6, 8, 13), as the hub handles them: the ticket an
// `E_WAITING` carries, the answer the surface reports, the request repeated with the ticket,
// what the hub refuses to do with a ticket, and what it tells a surface when it gives up on an
// attach or the agent leaves. The surface is the test's own end.
import { afterEach, describe, expect, it } from 'vitest';
import { ReinsError } from '@reins/core';
import type { Link } from '@reins/core';
import type { Broker } from '../src/broker.js';
import { KEY2, connectAgent, connectSurface, flush, makeBroker, manifest, rejectsWith, until } from './helpers.js';
import type { Handler } from './helpers.js';

let broker: Broker | undefined;
afterEach(() => {
  broker?.close();
  broker = undefined;
});

const TK = 'Tk_0123456789-abcdefXYZ';
const TK2 = 'second-ticket';
const WAIT = 600_000;
const act = (s: string, extra: Record<string, unknown> = {}) => ({ s, a: 'cart.add', args: { sku: 'latte' }, ...extra });

/** A surface whose `act` and `attach` wait, with the given tickets, until `release` is cleared. */
function waiting(opts: { actTk?: string; attachTk?: string; ms?: number; data?: (tk: string) => unknown } = {}): { handler: Handler; waits: { act: boolean; attach: boolean } } {
  const waits = { act: opts.actTk !== undefined, attach: opts.attachTk !== undefined };
  const data = opts.data ?? ((tk: string) => ({ tk, ms: opts.ms ?? WAIT }));
  const handler: Handler = (m, p) => {
    if (m === 'attach') {
      if (waits.attach && p.tk === undefined) throw new ReinsError('E_WAITING', 'waits for the person', data(opts.attachTk!));
      return { scopes: p.scopes, ttlMs: 60_000 };
    }
    if (m === 'act') {
      if (waits.act && p.tk === undefined) throw new ReinsError('E_WAITING', 'waits for the person', data(opts.actTk!));
      return { result: { ran: true, tk: p.tk ?? null }, rev: 1 };
    }
    return { rev: 1 };
  };
  return { handler, waits };
}

describe('E_WAITING from the surface', () => {
  it('reaches an agent on 0.2 as its code, text and {tk, ms}, and nothing else of the data; the request record carries the ticket', async () => {
    const made = makeBroker();
    broker = made.broker;
    const s = await connectSurface(broker, { handler: waiting({ actTk: TK, data: (tk) => ({ tk, ms: WAIT, extra: 'not for the agent', msg: 'nor this' }) }).handler });
    const a = await connectAgent(broker);
    await a.peer.request('surface.attach', { s: s.session, scopes: ['observe', 'act'] });
    const e = await rejectsWith(a.peer.request('act', act(s.session)), 'E_WAITING');
    expect([e.message, e.data]).toEqual(['waits for the person', { tk: TK, ms: WAIT }]);
    await broker.flushAudit();
    const rec = made.audit.records.find((r) => r.kind === 'request' && r.outcome === 'E_WAITING')!;
    expect([rec.method, rec.action, rec.ticket, rec.agent]).toEqual(['act', 'cart.add', TK, a.session]);
  });

  it('with no usable ticket, or on a request that cannot wait, is a bad answer from the surface: E_INTERNAL, nothing kept', async () => {
    broker = makeBroker().broker;
    let data: unknown = { tk: TK, ms: WAIT };
    let on = 'act';
    const s = await connectSurface(broker, {
      handler: (m) => {
        if (m === on) throw new ReinsError('E_WAITING', 'waits', data);
        return m === 'attach' ? { scopes: ['observe', 'act'], ttlMs: 60_000 } : { rev: 1 };
      },
    });
    const a = await connectAgent(broker);
    await a.peer.request('surface.attach', { s: s.session, scopes: ['observe', 'act'] });
    for (const bad of [undefined, null, 'tk', { ms: WAIT }, { tk: TK }, { tk: '', ms: WAIT }, { tk: 'has space', ms: WAIT }, { tk: 'x'.repeat(33), ms: WAIT }, { tk: TK, ms: -1 }, { tk: TK, ms: 1.5 }, { tk: TK, ms: '600000' }, { tk: TK, ms: 86_400_001 }, { tk: ['a'], ms: 1 }]) {
      data = bad;
      const e = await rejectsWith(a.peer.request('act', act(s.session)), 'E_INTERNAL');
      expect(e.message, JSON.stringify(bad)).toBe('bad answer from surface');
    }
    data = { tk: TK, ms: WAIT };
    on = 'observe';
    expect((await rejectsWith(a.peer.request('observe', { s: s.session }), 'E_INTERNAL')).message).toBe('bad answer from surface');
    // No ticket was kept from any of them: the ticket is nobody's.
    await rejectsWith(a.peer.request('act', act(s.session, { tk: TK })), 'E_BAD_ARGS');
  });
});

describe('the ticket on a repeated request', () => {
  it('is forwarded with the request, once: used, it is not a ticket of the agent any more, and a repeat without it waits anew', async () => {
    const made = makeBroker();
    broker = made.broker;
    const w = waiting({ actTk: TK });
    const s = await connectSurface(broker, { handler: w.handler });
    const a = await connectAgent(broker);
    await a.peer.request('surface.attach', { s: s.session, scopes: ['observe', 'act'] });
    await rejectsWith(a.peer.request('act', act(s.session)), 'E_WAITING');
    // The person allowed it (the surface says so below); the agent repeats with the ticket.
    const r = await a.peer.request<{ result: unknown }>('act', act(s.session, { tk: TK }));
    expect(r.result).toEqual({ ran: true, tk: TK });
    expect(s.reqs.filter((q) => q.m === 'act').map((q) => q.p)).toEqual([
      { a: 'cart.add', args: { sku: 'latte' } },
      { a: 'cart.add', args: { sku: 'latte' }, tk: TK },
    ]);
    await broker.flushAudit();
    const acts = made.audit.records.filter((r) => r.kind === 'request' && r.method === 'act').map((r) => [r.outcome, r.ticket]);
    expect(acts).toEqual([
      ['accepted', undefined],
      ['E_WAITING', TK],
      ['accepted', TK],
      ['ok', TK],
    ]);
    // Once is once.
    const again = await rejectsWith(a.peer.request('act', act(s.session, { tk: TK })), 'E_BAD_ARGS');
    expect(again.message).toBe('tk is not a ticket of yours for this request');
    expect(s.reqs.filter((q) => q.m === 'act')).toHaveLength(2);
  });

  it('is refused before anything reaches the surface when it is malformed, another agent\'s, for another action or kind of request, lapsed, or answered with anything but allow', async () => {
    let t = 1_000_000;
    broker = makeBroker({ now: () => t }).broker;
    // The request waits a second here, so that the clock can pass its time without passing the grant's.
    const s = await connectSurface(broker, { handler: waiting({ actTk: TK, ms: 1000 }).handler });
    const a = await connectAgent(broker);
    const b = await connectAgent(broker, { kid: 'default' });
    const old = await connectAgent(broker, { versions: ['0.1'] });
    for (const x of [a, b, old]) await x.peer.request('surface.attach', { s: s.session, scopes: ['observe', 'act'] });
    await rejectsWith(a.peer.request('act', act(s.session)), 'E_WAITING');
    const sent = () => s.reqs.filter((q) => q.m === 'act').length;
    let n = sent();
    const refused = async (agent: typeof a, p: Record<string, unknown>, msg: string) => {
      expect((await rejectsWith(agent.peer.request('act', p), 'E_BAD_ARGS')).message).toBe(msg);
      expect(sent()).toBe(n);
    };
    const notYours = 'tk is not a ticket of yours for this request';
    const malformed = 'tk must be a ticket: 1 to 32 letters, digits, "_" or "-"';
    for (const bad of ['', 'has space', 'x'.repeat(33), 7, null, ['t'], { tk: TK }, 'tk=TK']) await refused(a, act(s.session, { tk: bad }), malformed);
    // Another agent that saw the ticket (in a log, in a chat message) has no use for it.
    await refused(b, act(s.session, { tk: TK }), notYours);
    // Nor has an agent on 0.1, which is never given one.
    await refused(old, act(s.session, { tk: TK }), notYours);
    // The same agent, another action, or an attach with the ticket of an act.
    await refused(a, { s: s.session, a: 'order.submit', tk: TK }, notYours);
    expect((await rejectsWith(a.peer.request('surface.attach', { s: s.session, scopes: ['observe'], tk: TK }), 'E_BAD_ARGS')).message).toBe(notYours);
    // A ticket whose time is up, with the hub's own request wait as slack.
    t += 1000 + 15_000 + 1;
    await refused(a, act(s.session, { tk: TK }), notYours);
    // Answered with deny: forgotten.
    await rejectsWith(a.peer.request('act', act(s.session)), 'E_WAITING');
    n = sent();
    s.peer.event('user', { kind: 'answer', tk: TK, answer: 'deny', a: 'cart.add' }, { ag: a.session });
    await flush();
    await refused(a, act(s.session, { tk: TK }), notYours);
    // A ticket on an unknown action is still an unknown action; one on a surface the agent is not attached to is still E_NOT_ATTACHED.
    await rejectsWith(a.peer.request('act', { s: s.session, a: 'nothing', tk: TK }), 'E_BAD_ARGS');
    const other = await connectSurface(broker, { manifest: manifest('other-app') });
    await rejectsWith(a.peer.request('act', act(other.session, { tk: TK })), 'E_NOT_ATTACHED');
  });

  it('the hub keeps at most 3 tickets of one agent session on one surface: a fourth request that waits is E_BUSY, and the three stay the agent\'s (the caps in full: waiting-review.test.ts)', async () => {
    broker = makeBroker().broker;
    let n = 0;
    const s = await connectSurface(broker, {
      handler: (m, p) => {
        if (m === 'attach') return { scopes: p.scopes, ttlMs: 60_000 };
        if (m === 'act' && p.tk === undefined) throw new ReinsError('E_WAITING', 'waits', { tk: `t${++n}`, ms: WAIT });
        return { rev: 1 };
      },
    });
    const a = await connectAgent(broker);
    await a.peer.request('surface.attach', { s: s.session, scopes: ['observe', 'act'] });
    for (let i = 0; i < 3; i++) await rejectsWith(a.peer.request('act', { s: s.session, a: 'cart.add', args: { n: i } }), 'E_WAITING');
    await rejectsWith(a.peer.request('act', { s: s.session, a: 'cart.add', args: { n: 3 } }), 'E_BUSY');
    await a.peer.request('act', { s: s.session, a: 'cart.add', args: { n: 0 }, tk: 't1' });
    await a.peer.request('act', { s: s.session, a: 'cart.add', args: { n: 2 }, tk: 't3' });
  });
});

describe('the answer', () => {
  it('is relayed to the agent the ticket was given to, with its checked fields, also before any grant exists; recorded with the ticket; not relayed to an agent on 0.1', async () => {
    const made = makeBroker();
    broker = made.broker;
    const s = await connectSurface(broker, { handler: waiting({ actTk: TK, attachTk: TK2 }).handler });
    const a = await connectAgent(broker);
    const old = await connectAgent(broker, { versions: ['0.1'] });
    // An attach that waits: no grant, a ticket.
    expect((await rejectsWith(a.peer.request('surface.attach', { s: s.session, scopes: ['observe', 'act'] }), 'E_WAITING')).data).toEqual({ tk: TK2, ms: WAIT });
    s.peer.event('user', { kind: 'answer', tk: TK2, answer: 'allow', note: 'not relayed' }, { ag: a.session });
    await until(() => a.events.length === 1, 'the answer');
    expect(a.events[0]).toEqual({ t: 'evt', topic: 'user', s: s.session, d: { kind: 'answer', tk: TK2, answer: 'allow' } });
    // Allowed: the agent repeats the attach with the ticket, which goes to the surface with `v`.
    const r = await a.peer.request<{ grant: { scopes: string[] } }>('surface.attach', { s: s.session, scopes: ['observe', 'act'], tk: TK2 });
    expect(r.grant.scopes).toEqual(['observe', 'act']);
    expect(s.reqs.filter((q) => q.m === 'attach').map((q) => [q.p.tk, q.p.v])).toEqual([
      [undefined, '0.2'],
      [TK2, '0.2'],
    ]);
    // An act that waits, answered: the action is named.
    await rejectsWith(a.peer.request('act', act(s.session)), 'E_WAITING');
    s.peer.event('user', { kind: 'answer', tk: TK, answer: 'expired', a: 'cart.add' }, { ag: a.session });
    await until(() => a.events.length === 2, 'the second answer');
    expect(a.events[1]!.d).toEqual({ kind: 'answer', tk: TK, answer: 'expired', a: 'cart.add' });
    // An agent on 0.1 is given no ticket: its request ended as E_CONSENT, and an answer the surface sends it anyway is not relayed.
    await old.peer.request('surface.attach', { s: s.session, scopes: ['observe', 'act'] }).catch(() => undefined);
    s.peer.event('user', { kind: 'answer', tk: TK2, answer: 'allow' }, { ag: old.session });
    await flush();
    expect(old.events.filter((e) => e.topic === 'user')).toEqual([]);
    await broker.flushAudit();
    const answers = made.audit.records.filter((r) => r.kind === 'person' && r.method === 'answer').map((r) => [r.outcome, r.agent, r.value, r.action, r.ticket]);
    expect(answers).toEqual([
      ['ok', a.session, 'allow', undefined, TK2],
      ['ok', a.session, 'expired', 'cart.add', TK],
      ['refused', old.session, 'allow', undefined, TK2],
    ]);
  });

  it('for a ticket the hub did not give that agent, for another request than the ticket\'s, or malformed, is recorded as refused and relayed to nobody', async () => {
    const made = makeBroker({ agents: [{ kid: 'default', key: KEY2 }, { kid: 'other', key: KEY2 }] });
    broker = made.broker;
    const s = await connectSurface(broker, { handler: waiting({ actTk: TK, attachTk: TK2 }).handler });
    const a = await connectAgent(broker, { key: KEY2 });
    const b = await connectAgent(broker, { kid: 'other', key: KEY2 });
    // Both attaches wait and are allowed; then a's act waits, with the ticket TK, which b never got.
    for (const x of [a, b]) {
      await rejectsWith(x.peer.request('surface.attach', { s: s.session, scopes: ['observe', 'act'] }), 'E_WAITING');
      await x.peer.request('surface.attach', { s: s.session, scopes: ['observe', 'act'], tk: TK2 });
    }
    await rejectsWith(a.peer.request('act', act(s.session)), 'E_WAITING');
    const before = a.events.length + b.events.length;
    const bad: Array<[unknown, string | undefined]> = [
      [{ kind: 'answer', tk: TK, answer: 'allow' }, b.session], // another agent's ticket
      [{ kind: 'answer', tk: 'unknown', answer: 'allow' }, a.session],
      [{ kind: 'answer', tk: TK, answer: 'allow' }, undefined], // nobody named
      [{ kind: 'answer', tk: TK, answer: 'allow', a: 'order.submit' }, a.session], // another action
      [{ kind: 'answer', tk: TK, answer: 'allow' }, a.session], // an act's answer without its action
      [{ kind: 'answer', tk: TK, answer: 'maybe', a: 'cart.add' }, a.session],
      [{ kind: 'answer', tk: TK, a: 'cart.add' }, a.session],
      [{ kind: 'answer', tk: 7, answer: 'allow', a: 'cart.add' }, a.session],
      [{ kind: 'answer', tk: TK, answer: 'allow', a: 7 }, a.session],
      [{ kind: 'answer', tk: TK, answer: 'allow', a: 'x'.repeat(65) }, a.session],
    ];
    for (const [d, ag] of bad) s.peer.event('user', d, ag === undefined ? {} : { ag });
    await flush();
    expect(a.events.length + b.events.length).toBe(before);
    await broker.flushAudit();
    const refusedFor = made.audit.records.filter((r) => r.kind === 'person' && r.method === 'answer' && r.outcome === 'refused');
    // Well-formed answers that are nobody's are on record as refused; malformed ones are dropped unrecorded.
    expect(refusedFor.map((r) => [r.agent, r.ticket, r.action])).toEqual([
      [b.session, TK, undefined],
      [a.session, 'unknown', undefined],
      [a.session, TK, 'order.submit'],
      [a.session, TK, undefined],
    ]);
    // The ticket is still the agent's: the person has not answered it.
    await a.peer.request('act', act(s.session, { tk: TK }));
  });
});

describe('an attach that waits', () => {
  it('when the agent leaves, the surface is told detach {why:"hub"} for it; after an answer that is no allow, or once the attach is repeated, it is not', async () => {
    // The clock moves on between agents: one credential attaches to one surface three times in a burst.
    let t = 1_000_000;
    broker = makeBroker({ now: () => t }).broker;
    const w = waiting({ attachTk: TK2 });
    const s = await connectSurface(broker, { handler: w.handler });
    const detaches = () => s.reqs.filter((q) => q.m === 'detach').map((q) => [q.frame.ag, q.p.why]);
    const a = await connectAgent(broker);
    await rejectsWith(a.peer.request('surface.attach', { s: s.session, scopes: ['observe'] }), 'E_WAITING');
    a.peer.bye('OK');
    await until(() => detaches().length === 1, 'detach');
    expect(detaches()).toEqual([[a.session, 'hub']]);
    // Denied, then gone: nothing to drop.
    t += 10_000;
    const b = await connectAgent(broker);
    await rejectsWith(b.peer.request('surface.attach', { s: s.session, scopes: ['observe'] }), 'E_WAITING');
    s.peer.event('user', { kind: 'answer', tk: TK2, answer: 'deny' }, { ag: b.session });
    await flush();
    b.peer.bye('OK');
    await flush();
    expect(detaches()).toHaveLength(1);
    // Allowed and repeated: a grant, whose own end says detach {why:"agent"}.
    t += 10_000;
    const c = await connectAgent(broker);
    await rejectsWith(c.peer.request('surface.attach', { s: s.session, scopes: ['observe'] }), 'E_WAITING');
    await c.peer.request('surface.attach', { s: s.session, scopes: ['observe'], tk: TK2 });
    c.peer.bye('OK');
    await until(() => detaches().length === 2, 'the grant end');
    expect(detaches()[1]).toEqual([c.session, 'agent']);
    // The page goes: nothing is sent anywhere, and nothing is kept of its tickets.
    t += 10_000;
    const d = await connectAgent(broker);
    await rejectsWith(d.peer.request('surface.attach', { s: s.session, scopes: ['observe'] }), 'E_WAITING');
    s.peer.bye('OK');
    await flush();
    t += 10_000;
    const again = await connectSurface(broker, { handler: w.handler });
    await rejectsWith(d.peer.request('surface.attach', { s: again.session, scopes: ['observe'], tk: TK2 }), 'E_BAD_ARGS');
  });

  it('the hub gives up on an attach the surface does not answer: E_TIMEOUT for the agent, detach {why:"hub"} to the surface, and a grant the agent held there ends', async () => {
    broker = makeBroker({ limits: { reqTimeoutMs: 100, consentTimeoutMs: 100 } }).broker;
    let hold = false;
    const s = await connectSurface(broker, { handler: (m, p) => (m === 'attach' && hold ? new Promise(() => undefined) : m === 'attach' ? { scopes: p.scopes, ttlMs: 60_000 } : { rev: 1 }) });
    const a = await connectAgent(broker);
    await a.peer.request('surface.attach', { s: s.session, scopes: ['observe'] });
    await a.peer.request('observe', { s: s.session });
    hold = true;
    await rejectsWith(a.peer.request('surface.attach', { s: s.session, scopes: ['observe', 'act'] }), 'E_TIMEOUT');
    await until(() => s.reqs.some((q) => q.m === 'detach'), 'detach');
    expect(s.reqs.filter((q) => q.m === 'detach').map((q) => [q.frame.ag, q.p.why])).toEqual([[a.session, 'hub']]);
    await rejectsWith(a.peer.request('observe', { s: s.session }), 'E_NOT_ATTACHED');
    expect(a.events.filter((e) => e.topic === 'grant').map((e) => e.d)).toEqual([{ kind: 'revoked' }]);
  });
});

describe('what goes to the surface with attach', () => {
  it('v is the protocol version the agent speaks, on every attach, also toward a surface on 0.1', async () => {
    broker = makeBroker().broker;
    const s = await connectSurface(broker);
    const old = await connectSurface(broker, { manifest: manifest('other-app'), versions: ['0.1'] });
    const a = await connectAgent(broker);
    const b = await connectAgent(broker, { versions: ['0.1'] });
    for (const x of [a, b]) for (const y of [s, old]) await x.peer.request('surface.attach', { s: y.session, scopes: ['observe'], reason: 'r' });
    expect(s.reqs.filter((q) => q.m === 'attach').map((q) => q.p.v)).toEqual(['0.2', '0.1']);
    expect(old.reqs.filter((q) => q.m === 'attach').map((q) => Object.keys(q.p).sort())).toEqual([
      ['agent', 'reason', 'scopes', 'v'],
      ['agent', 'reason', 'scopes', 'v'],
    ]);
    expect(old.reqs.filter((q) => q.m === 'attach').map((q) => q.p.v)).toEqual(['0.2', '0.1']);
  });
});

describe('a rule for a time, and reports that come before the attach answer is taken in', () => {
  it('a rule allow with ms is kept, recorded with the time and told with it; a bad ms drops the report; ms on another rule is ignored', async () => {
    const made = makeBroker();
    broker = made.broker;
    const s = await connectSurface(broker);
    const a = await connectAgent(broker);
    await a.peer.request('surface.attach', { s: s.session, scopes: ['observe', 'act'] });
    await a.peer.request('sub', { s: s.session, topics: ['user'] });
    s.peer.event('user', { kind: 'rule', a: 'cart.add', d: 'allow', ms: 900_000 }, { ag: a.session });
    for (const bad of [0, -1, 1.5, '900000', 86_400_001]) s.peer.event('user', { kind: 'rule', a: 'order.submit', d: 'allow', ms: bad }, { ag: a.session });
    s.peer.event('user', { kind: 'rule', a: 'order.submit', d: 'deny', ms: 5000 }, { ag: a.session });
    // The same rule again, for a time: a change, for the time is new.
    s.peer.event('user', { kind: 'rule', a: 'cart.add', d: 'allow', ms: 60_000 }, { ag: a.session });
    s.peer.event('user', { kind: 'rule', a: 'cart.add', d: null }, { ag: a.session });
    await until(() => a.events.filter((e) => e.topic === 'user').length === 4, 'the rule events');
    expect(a.events.filter((e) => e.topic === 'user').map((e) => e.d)).toEqual([
      { kind: 'rule', a: 'cart.add', d: 'allow', ms: 900_000 },
      { kind: 'rule', a: 'order.submit', d: 'deny' },
      { kind: 'rule', a: 'cart.add', d: 'allow', ms: 60_000 },
      { kind: 'rule', a: 'cart.add', d: null },
    ]);
    await broker.flushAudit();
    expect(made.audit.records.filter((r) => r.kind === 'person' && r.method === 'rule').map((r) => [r.action, r.value, r.ms])).toEqual([
      ['cart.add', 'allow', 900_000],
      ['order.submit', 'deny', undefined],
      ['cart.add', 'allow', 60_000],
      ['cart.add', 'none', undefined],
    ]);
  });

  it('a rule or level reported right after the attach answer, before the hub has taken the answer in, is kept for the grant and told to the agent', async () => {
    const made = makeBroker();
    broker = made.broker;
    // The hub's end of the link hands the hub, right behind the attach answer and in the same
    // turn, the reports a surface sends when rules were ticked on the attach card.
    const follow = (inner: Link): Link => {
      const out: Link = {
        send: (d) => inner.send(d),
        close: () => inner.close(),
        get bufferedAmount() {
          return inner.bufferedAmount;
        },
        get open() {
          return inner.open;
        },
        onmessage: null,
        onclose: null,
      };
      Object.defineProperty(out, 'onmessage', {
        get: () => inner.onmessage,
        set: (fn: ((d: string | Uint8Array) => void) | null) => {
          inner.onmessage = fn === null ? null : (d) => {
            fn(d);
            if (typeof d === 'string' && d.includes('"t":"res"') && d.includes('"ttlMs"')) {
              const re = (JSON.parse(d) as { re: number }).re;
              const ag = agentOf.get(re);
              if (ag === undefined) return;
              fn(JSON.stringify({ t: 'evt', topic: 'user', d: { kind: 'rule', a: 'order.submit', d: 'allow', ms: 900_000 }, ag }));
              fn(JSON.stringify({ t: 'evt', topic: 'user', d: { kind: 'level', level: 'strict' }, ag }));
            }
          };
        },
      });
      Object.defineProperty(out, 'onclose', { get: () => inner.onclose, set: (fn) => (inner.onclose = fn) });
      return out;
    };
    const agentOf = new Map<number, string>();
    const s = await connectSurface(broker, {
      wrap: follow,
      handler: (m, p, f) => {
        if (m === 'attach') {
          agentOf.set(f.id, f.ag!);
          return { scopes: p.scopes, ttlMs: 60_000 };
        }
        return { rev: 1 };
      },
    });
    const a = await connectAgent(broker);
    await a.peer.request('sub', { s: s.session, topics: ['user'] }).catch(() => undefined);
    const r = await a.peer.request<{ grant: { id: string } }>('surface.attach', { s: s.session, scopes: ['observe', 'act'] });
    expect(r.grant.id).toBeDefined();
    await a.peer.request('sub', { s: s.session, topics: ['user'] });
    await until(() => a.events.filter((e) => e.topic === 'user').length === 2, 'the early reports');
    expect(a.events.filter((e) => e.topic === 'user').map((e) => e.d)).toEqual([
      { kind: 'rule', a: 'order.submit', d: 'allow', ms: 900_000 },
      { kind: 'level', level: 'strict' },
    ]);
    await broker.flushAudit();
    expect(made.audit.records.filter((x) => x.kind === 'person').map((x) => [x.method, x.value, x.outcome])).toEqual([
      ['rule', 'allow', 'ok'],
      ['level', 'strict', 'ok'],
    ]);
  });
});
