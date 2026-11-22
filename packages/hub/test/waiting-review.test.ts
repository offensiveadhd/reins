// Requests that wait, after the round-3 review of the hub (findings 1 to 6): the ticket used up
// before anything is awaited, the replay of early reports as one change, early reports of an
// attach that failed, an early scope switch, an E_WAITING from a surface on 0.1, and the caps on
// tickets. Each test is the reviewer's scenario (`.review/round3/tools`).
import { afterEach, describe, expect, it } from 'vitest';
import { ReinsError } from '@reins/core';
import type { Broker } from '../src/broker.js';
import { connectAgent, connectSurface, flush, makeBroker, manifest, rejectsWith, until } from './helpers.js';
import type { Handler } from './helpers.js';

let broker: Broker | undefined;
afterEach(() => {
  broker?.close();
  broker = undefined;
});

const WAIT = 600_000;
const act = (s: string, sku = 'latte', extra: Record<string, unknown> = {}) => ({ s, a: 'cart.add', args: { sku }, ...extra });

/** A surface whose `act` waits with one ticket per sku until repeated with it; its attach can be held until released. */
function played(): { handler: Handler; release: () => void; held: () => boolean } {
  let release: (() => void) | undefined;
  let hold = false;
  const handler: Handler = (m, p) => {
    if (m === 'attach') {
      if (!hold) return { scopes: p.scopes, ttlMs: 3_600_000 };
      return new Promise((r) => (release = () => r({ scopes: p.scopes, ttlMs: 3_600_000 })));
    }
    if (m === 'act') {
      if (p.tk === undefined) throw new ReinsError('E_WAITING', 'waits', { tk: `tk-${(p.args as { sku: string }).sku}`, ms: WAIT });
      return { result: { ran: true, tk: p.tk }, rev: 1 };
    }
    return { rev: 1 };
  };
  return {
    handler,
    release: () => {
      hold = false;
      release?.();
    },
    held: () => {
      hold = true;
      return true;
    },
  };
}

describe('review round 3: tickets', () => {
  it('1. a ticket is used up before anything is awaited: of three repeats at once exactly one is forwarded', async () => {
    broker = makeBroker().broker;
    const s = await connectSurface(broker, { handler: played().handler });
    const a = await connectAgent(broker);
    await a.peer.request('surface.attach', { s: s.session, scopes: ['observe', 'act'] });
    await rejectsWith(a.peer.request('act', act(s.session)), 'E_WAITING');
    const mark = s.reqs.length;
    const answers = await Promise.all([1, 2, 3].map(() => a.peer.request('act', act(s.session, 'latte', { tk: 'tk-latte' })).then(() => 'ok', (e: ReinsError) => e.code)));
    expect(answers.sort()).toEqual(['E_BAD_ARGS', 'E_BAD_ARGS', 'ok']);
    expect(s.reqs.slice(mark).filter((q) => q.m === 'act' && q.p.tk === 'tk-latte')).toHaveLength(1);
  });

  it('5. an E_WAITING from a surface on 0.1 is a bad answer: E_INTERNAL, no ticket', async () => {
    broker = makeBroker().broker;
    const s = await connectSurface(broker, { versions: ['0.1'], handler: played().handler });
    const a = await connectAgent(broker);
    await a.peer.request('surface.attach', { s: s.session, scopes: ['observe', 'act'] });
    expect((await rejectsWith(a.peer.request('act', act(s.session)), 'E_INTERNAL')).message).toBe('bad answer from surface');
    await rejectsWith(a.peer.request('act', act(s.session, 'latte', { tk: 'tk-latte' })), 'E_BAD_ARGS');
  });

  it('6. over 3 waiting requests on one surface, or 16 in all, the agent is told E_BUSY and no ticket is forgotten', async () => {
    broker = makeBroker().broker;
    const s = await connectSurface(broker, { handler: played().handler });
    const a = await connectAgent(broker);
    await a.peer.request('surface.attach', { s: s.session, scopes: ['observe', 'act'] });
    for (const sku of ['a', 'b', 'c']) await rejectsWith(a.peer.request('act', act(s.session, sku)), 'E_WAITING');
    const e = await rejectsWith(a.peer.request('act', act(s.session, 'd')), 'E_BUSY');
    expect(e.message).toBe('too many requests of yours wait for the person already (at most 3 on one page, 16 in all): wait for an answer before asking more');
    // The same request again is no new ticket: still E_WAITING. The first three are still the agent's.
    await rejectsWith(a.peer.request('act', act(s.session, 'a')), 'E_WAITING');
    await a.peer.request('act', act(s.session, 'a', { tk: 'tk-a' }));
    // Across surfaces: 16 in all.
    const more = [];
    for (let i = 0; i < 5; i++) more.push(await connectSurface(broker, { manifest: manifest(`app-${i}`), handler: played().handler }));
    let waiting = 2;
    for (const x of more) {
      await a.peer.request('surface.attach', { s: x.session, scopes: ['observe', 'act'] });
      for (const sku of ['a', 'b', 'c']) {
        const code = await a.peer.request('act', act(x.session, sku)).then(() => 'ok', (err: ReinsError) => err.code);
        expect(code, `${waiting} waiting`).toBe(waiting < 16 ? 'E_WAITING' : 'E_BUSY');
        if (code === 'E_WAITING') waiting++;
      }
    }
    expect(waiting).toBe(16);
  });
});

describe('review round 3: reports before the attach answer', () => {
  it('2. forty early rule reports are replayed as one change: the grant stands, at most 32 are told; the bound on live changes still holds', async () => {
    const made = makeBroker();
    broker = made.broker;
    const sf = played();
    const s = await connectSurface(broker, { handler: sf.handler });
    const a = await connectAgent(broker);
    sf.held();
    const p = a.peer.request<{ grant: { scopes: string[] } }>('surface.attach', { s: s.session, scopes: ['observe', 'act'] });
    await until(() => s.reqs.some((q) => q.m === 'attach'), 'the attach at the surface');
    const names = ['cart.add', 'order.submit', 'admin.refund'];
    const rules = ['confirm', 'deny', null];
    for (let i = 0; i < 40; i++) s.peer.event('user', { kind: 'rule', a: names[i % 3], d: rules[Math.floor(i / 3) % 3] }, { ag: a.session });
    await flush();
    expect(a.events.filter((e) => e.topic === 'user')).toEqual([]);
    sf.release();
    const r = await p;
    expect(r.grant.scopes).toEqual(['observe', 'act']);
    await flush();
    await broker.flushAudit();
    const told = a.events.filter((e) => e.topic === 'user');
    expect(told.length).toBeGreaterThan(20);
    expect(told.length).toBeLessThanOrEqual(32);
    expect(made.audit.records.filter((x) => x.kind === 'grant.end')).toEqual([]);
    expect(a.events.filter((e) => e.topic === 'grant')).toEqual([]);
    await a.peer.request('act', act(s.session, 'live', { tk: undefined })).catch(() => undefined);
    // Live reports are still bounded: more than 20 changes in a second end the grant.
    for (let i = 0; i < 21; i++) s.peer.event('user', { kind: 'level', level: i % 2 ? 'strict' : 'ask' }, { ag: a.session });
    await until(() => made.audit.records.some((x) => x.kind === 'grant.end'), 'the grant end');
    await broker.flushAudit();
    expect(made.audit.records.filter((x) => x.kind === 'grant.end').map((x) => x.outcome)).toEqual(['reports']);
  });

  it('3. reports that came in during an attach that ends without a grant are dropped, not replayed onto the next grant', async () => {
    const made = makeBroker();
    broker = made.broker;
    let refuse = true;
    let release: (() => void) | undefined;
    const s = await connectSurface(broker, {
      handler: (m, p) => {
        if (m === 'attach') return new Promise((r) => (release = () => r({ scopes: refuse ? [] : p.scopes, ttlMs: 3_600_000 })));
        return { rev: 1 };
      },
    });
    const a = await connectAgent(broker);
    const p1 = a.peer.request('surface.attach', { s: s.session, scopes: ['observe', 'act'] });
    await until(() => s.reqs.some((q) => q.m === 'attach'), 'the attach');
    s.peer.event('user', { kind: 'level', level: 'strict' }, { ag: a.session });
    s.peer.event('user', { kind: 'rule', a: 'cart.add', d: 'deny' }, { ag: a.session });
    await flush();
    release!();
    await rejectsWith(p1, 'E_SCOPE');
    refuse = false;
    const p2 = a.peer.request('surface.attach', { s: s.session, scopes: ['observe', 'act'] });
    await until(() => s.reqs.filter((q) => q.m === 'attach').length === 2, 'the second attach');
    release!();
    await p2;
    await a.peer.request('sub', { s: s.session, topics: ['user'] });
    await flush();
    await broker.flushAudit();
    expect(a.events.filter((e) => e.topic === 'user')).toEqual([]);
    expect(made.audit.records.filter((x) => x.kind === 'person')).toEqual([]);
  });

  it('4. a scope switch reported before the attach answer is kept: the grant starts without the scope, and the result says so', async () => {
    broker = makeBroker().broker;
    const sf = played();
    const s = await connectSurface(broker, { handler: sf.handler });
    const a = await connectAgent(broker);
    sf.held();
    const p = a.peer.request<{ grant: { scopes: string[] } }>('surface.attach', { s: s.session, scopes: ['observe', 'act'] });
    await until(() => s.reqs.some((q) => q.m === 'attach'), 'the attach');
    s.peer.event('grant', { kind: 'scopes', scopes: ['observe'] }, { ag: a.session });
    await flush();
    sf.release();
    const r = await p;
    expect(r.grant.scopes).toEqual(['observe']);
    await rejectsWith(a.peer.request('act', act(s.session)), 'E_SCOPE');
    await a.peer.request('observe', { s: s.session });
  });
});
