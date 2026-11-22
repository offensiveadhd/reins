// Protocol versions at the hub (SPEC 16): which version each link speaks, and what a hub that
// speaks 0.2 leaves out toward a peer that speaks 0.1. The 0.1 peers here are the test's own
// ends, told to pick 0.1 from the hub's list; they record every frame they are sent.
import { afterEach, describe, expect, it } from 'vitest';
import { ReinsError, linkPair } from '@reins/core';
import type { Broker } from '../src/broker.js';
import { Broker as BrokerClass } from '../src/broker.js';
import { KEY, connectAgent, connectSurface, flush, makeBroker, manifest, rejectsWith, until } from './helpers.js';

let broker: Broker | undefined;
afterEach(() => {
  broker?.close();
  broker = undefined;
});

const OLD = { versions: ['0.1'] };
const ALL = ['observe', 'act', 'ui', 'cursor', 'show', 'nav', 'chat'];

describe('negotiation', () => {
  it('lists every version, newest first; each link speaks the first one in that list its peer speaks, and the hub knows which', async () => {
    const made = makeBroker();
    broker = made.broker;
    expect(broker.info().v).toEqual(['0.2', '0.1']);
    const s = await connectSurface(broker);
    const old = await connectSurface(broker, OLD);
    const a = await connectAgent(broker);
    const b = await connectAgent(broker, OLD);
    expect([s.welcome.v, old.welcome.v, a.welcome.v, b.welcome.v]).toEqual(['0.2', '0.1', '0.2', '0.1']);
    // Where the hub's owner looks: the record of each connection says which version it speaks.
    await broker.flushAudit();
    const connects = made.audit.records.filter((r) => r.kind === 'connect' && r.outcome === 'ok');
    expect(connects.map((r) => [r.role, r.surface ?? r.agent, r.v])).toEqual([
      ['surface', s.session, '0.2'],
      ['surface', old.session, '0.1'],
      ['agent', a.session, '0.2'],
      ['agent', b.session, '0.1'],
    ]);
    // Where an agent looks: the listing says which version a surface speaks, to an agent that speaks 0.2.
    const list = (await a.peer.request<{ surfaces: Array<{ s: string; v?: string }> }>('surfaces.list', {})).surfaces;
    expect(list.map((x) => [x.s, x.v])).toEqual([
      [s.session, '0.2'],
      [old.session, '0.1'],
    ]);
    // An agent that speaks 0.1 is sent the listing 0.1 has.
    const plain = (await b.peer.request<{ surfaces: Array<Record<string, unknown>> }>('surfaces.list', {})).surfaces;
    expect(plain.every((x) => !('v' in x))).toBe(true);
    expect((await b.peer.request<{ v: string[] }>('hub.info', {})).v).toEqual(['0.2', '0.1']);
  });

  it('a hub told to offer 0.1 alone lists it alone, and a peer that names another version is refused with E_VERSION', async () => {
    const made = makeBroker({ versions: ['0.1'] });
    broker = made.broker;
    expect(broker.info().v).toEqual(['0.1']);
    const a = await connectAgent(broker);
    expect(a.welcome.v).toBe('0.1');
    // A peer that only speaks 0.2 has nothing in common with it, and says so before it sends hello.
    const [hubSide, mine] = linkPair();
    broker.accept(hubSide, {});
    const { clientConnect } = await import('@reins/core');
    await rejectsWith(clientConnect(mine, { role: 'agent', name: 'new', kid: 'default', key: KEY }, { versions: ['0.2'] }), 'E_VERSION');
    // One that names a version the hub did not list is refused by the hub.
    const [hubSide2, mine2] = linkPair();
    broker.accept(hubSide2, {});
    const frames: string[] = [];
    mine2.onmessage = (d) => {
      frames.push(d as string);
      if (frames.length === 1) mine2.send(JSON.stringify({ t: 'hello', v: '0.2', role: 'agent', name: 'x', cnonce: 'c'.repeat(43), auth: { kid: 'default', proof: 'p'.repeat(43) } }));
    };
    await until(() => frames.length === 2, 'the refusal');
    expect(JSON.parse(frames[0]!).v).toEqual(['0.1']);
    expect(JSON.parse(frames[1]!)).toMatchObject({ t: 'bye', code: 'E_VERSION' });
  });

  it('versions is a list of versions this implementation speaks, at least one, kept in its own order', () => {
    const base = { agents: [{ kid: 'default', key: KEY }], surfaces: { origins: ['http://localhost:*'] } };
    for (const bad of [[], ['0.3'], ['0.1', '9.9'], '0.1', [1]]) expect(() => new BrokerClass({ ...base, versions: bad as never }), JSON.stringify(bad)).toThrow(/versions must be a list/);
    const b = new BrokerClass({ ...base, versions: ['0.1', '0.2'] });
    expect(b.info().v).toEqual(['0.2', '0.1']);
    b.close();
  });
});

describe('toward an agent that speaks 0.1', () => {
  it('a scope switch narrows the grant and is not sent as a grant event; the surface event that follows is', async () => {
    broker = makeBroker().broker;
    const s = await connectSurface(broker);
    const old = await connectAgent(broker, OLD);
    const now = await connectAgent(broker);
    for (const a of [old, now]) await a.peer.request('surface.attach', { s: s.session, scopes: ['observe', 'act'] });
    for (const a of [old, now]) s.peer.event('grant', { kind: 'scopes', scopes: ['observe'] }, { ag: a.session });
    await flush();
    // The 0.2 agent is told the scopes now in force. The 0.1 agent would end its handle on that event: it gets none.
    expect(now.events.filter((e) => e.topic === 'grant').map((e) => e.d)).toEqual([{ kind: 'scopes', scopes: ['observe'] }]);
    expect(old.events.filter((e) => e.topic === 'grant')).toEqual([]);
    // Both are told that the surface changed, which 0.1 has; and for both the scope is off.
    for (const a of [old, now]) {
      expect(a.events.filter((e) => e.topic === 'surface' && (e.d as { kind: string }).kind === 'changed')).toHaveLength(1);
      await rejectsWith(a.peer.request('act', { s: s.session, a: 'cart.add', args: { sku: 'x' } }), 'E_SCOPE');
      await a.peer.request('observe', { s: s.session });
    }
    // The end of a grant is an event 0.1 has: sent to both.
    s.peer.event('grant', { kind: 'revoked' });
    await flush();
    for (const a of [old, now]) expect(a.events.filter((e) => e.topic === 'grant').at(-1)!.d).toEqual({ kind: 'revoked' });
  });

  it('what the person set (a level, a rule, who hears whom) is kept and recorded, and not sent: a 0.1 agent knows three kinds of user event', async () => {
    const made = makeBroker();
    broker = made.broker;
    const s = await connectSurface(broker);
    const old = await connectAgent(broker, OLD);
    const now = await connectAgent(broker);
    for (const a of [old, now]) await a.peer.request('surface.attach', { s: s.session, scopes: ['observe', 'act', 'chat'] });
    for (const a of [old, now]) {
      s.peer.event('user', { kind: 'level', level: 'strict' }, { ag: a.session });
      s.peer.event('user', { kind: 'rule', a: 'cart.add', d: 'deny' }, { ag: a.session });
      s.peer.event('user', { kind: 'relay', on: true }, { ag: a.session });
      s.peer.event('user', { kind: 'pause' }, { ag: a.session });
    }
    await flush();
    expect(now.events.filter((e) => e.topic === 'user').map((e) => (e.d as { kind: string }).kind)).toEqual(['level', 'rule', 'relay', 'pause']);
    expect(old.events.filter((e) => e.topic === 'user').map((e) => (e.d as { kind: string }).kind)).toEqual(['pause']);
    // On record for both all the same: the hub holds what the person set, whoever it tells.
    await broker.flushAudit();
    const person = (ag: string) => made.audit.records.filter((r) => r.kind === 'person' && r.agent === ag).map((r) => `${r.method} ${r.value}`);
    expect(person(old.session)).toEqual(['level strict', 'rule deny']);
    expect(person(now.session)).toEqual(['level strict', 'rule deny', 'relay on']);
  });

  it('has no chat: the scope is not asked of the surface for it, the methods are unknown, and no chat event reaches it', async () => {
    broker = makeBroker().broker;
    const s = await connectSurface(broker);
    const old = await connectAgent(broker, OLD);
    const r = await old.peer.request<{ grant: { scopes: string[] } }>('surface.attach', { s: s.session, scopes: ALL });
    expect(r.grant.scopes).toEqual(['observe', 'act', 'ui', 'cursor', 'show', 'nav']);
    expect(s.reqs.at(-1)!.p.scopes).toEqual(['observe', 'act', 'ui', 'cursor', 'show', 'nav']);
    for (const m of ['chat.say', 'chat.read', 'chat.status']) {
      const e = await rejectsWith(old.peer.request(m, { s: s.session, text: 'hi', state: 'idle' }), 'E_UNKNOWN_METHOD');
      expect(e.message).toBe(`unknown method ${m}`);
    }
    // Unknown whatever the params, as every unknown method is: no surface id is looked at.
    await rejectsWith(old.peer.request('chat.say', {}), 'E_UNKNOWN_METHOD');
    s.peer.event('chat', { id: 1, from: { kind: 'person' }, text: 'hello', ts: 1 }, { ag: old.session });
    await flush();
    expect(old.events.filter((e) => e.topic === 'chat')).toEqual([]);
    // Asking for chat alone leaves nothing to ask for.
    await rejectsWith(old.peer.request('surface.attach', { s: s.session, scopes: ['chat'] }), 'E_SCOPE');
    // An agent that speaks 0.2 has all of it on the same surface.
    const now = await connectAgent(broker);
    expect((await now.peer.request<{ grant: { scopes: string[] } }>('surface.attach', { s: s.session, scopes: ALL })).grant.scopes).toContain('chat');
    await now.peer.request('chat.status', { s: s.session, state: 'idle' });
  });

  it('is not sent what stays of the person\'s earlier settings: they hold for its grant all the same', async () => {
    broker = makeBroker().broker;
    const s = await connectSurface(broker, { handler: (m, p) => (m === 'attach' ? { scopes: p.scopes, ttlMs: 60_000, kept: { level: 'strict', rules: { 'cart.add': 'deny' }, off: ['act'] } } : { rev: 1 }) });
    const old = await connectAgent(broker, OLD);
    const now = await connectAgent(broker);
    const a = await old.peer.request<Record<string, unknown>>('surface.attach', { s: s.session, scopes: ['observe', 'act'] });
    const b = await now.peer.request<Record<string, unknown>>('surface.attach', { s: s.session, scopes: ['observe', 'act'] });
    expect(Object.keys(a).sort()).toEqual(['grant', 'manifest', 'surface']);
    expect(b.kept).toEqual({ level: 'strict', rules: { 'cart.add': 'deny' } });
    // The scope that stays off is off for both: the grant an agent is given lists the scopes in force.
    for (const r of [a, b]) expect((r.grant as { scopes: string[] }).scopes).toEqual(['observe']);
    await rejectsWith(old.peer.request('act', { s: s.session, a: 'cart.add', args: { sku: 'x' } }), 'E_SCOPE');
  });
});

describe('toward a surface that speaks 0.1', () => {
  it('asks as 0.1 asks: the agent, the scopes without chat, the reason, and nothing 0.2 added', async () => {
    broker = makeBroker().broker;
    const old = await connectSurface(broker, OLD);
    const now = await connectSurface(broker, { manifest: manifest('other-app') });
    const a = await connectAgent(broker);
    const r = await a.peer.request<{ grant: { scopes: string[] }; surface: { v?: string } }>('surface.attach', { s: old.session, scopes: ALL, reason: 'help' });
    // And `v`, the agent's version, which a surface on 0.1 ignores like every field it does not know (SPEC 16).
    expect(old.reqs.at(-1)!.p).toEqual({ agent: { id: a.session, name: 'default' }, scopes: ['observe', 'act', 'ui', 'cursor', 'show', 'nav'], reason: 'help', v: '0.2' });
    expect(r.grant.scopes).not.toContain('chat');
    expect(r.surface.v).toBe('0.1');
    // A surface that speaks 0.2 is told what the hub's policy offers and who the agent is.
    await a.peer.request('surface.attach', { s: now.session, scopes: ALL });
    expect(Object.keys(now.reqs.at(-1)!.p).sort()).toEqual(['agent', 'chatRelay', 'cred', 'decisions', 'levels', 'scopes', 'v']);
    // Chat on the 0.1 surface: the grant has no such scope, and the surface is never asked.
    await rejectsWith(a.peer.request('chat.say', { s: old.session, text: 'hi' }), 'E_SCOPE');
    expect(old.reqs.some((q) => q.m.startsWith('chat.'))).toBe(false);
  });

  it('grants no chat even to a surface that answers with it, and reads no kept settings from its answer', async () => {
    broker = makeBroker().broker;
    // A surface that echoes more than it was asked for, and claims settings 0.1 does not have.
    const old = await connectSurface(broker, { ...OLD, handler: (m) => (m === 'attach' ? { scopes: ALL, ttlMs: 60_000, kept: { level: 'strict', off: ['act'] } } : { rev: 1, result: 1 }) });
    const a = await connectAgent(broker);
    const r = await a.peer.request<Record<string, unknown>>('surface.attach', { s: old.session, scopes: ALL });
    expect((r.grant as { scopes: string[] }).scopes).toEqual(['observe', 'act', 'ui', 'cursor', 'show', 'nav']);
    expect(r.kept).toBeUndefined();
    await a.peer.request('act', { s: old.session, a: 'cart.add', args: { sku: 'x' } });
  });

  it('takes from it what 0.1 has and nothing else: no level, rule, scope switch, relay switch or chat message', async () => {
    const made = makeBroker();
    broker = made.broker;
    const old = await connectSurface(broker, OLD);
    const a = await connectAgent(broker);
    await a.peer.request('surface.attach', { s: old.session, scopes: ALL });
    await a.peer.request('sub', { s: old.session, topics: ['user', 'ui'] });
    old.peer.event('grant', { kind: 'scopes', scopes: ['observe'] }, { ag: a.session });
    old.peer.event('user', { kind: 'level', level: 'bypass' }, { ag: a.session });
    old.peer.event('user', { kind: 'rule', a: 'cart.add', d: 'allow' }, { ag: a.session });
    old.peer.event('user', { kind: 'relay', on: true }, { ag: a.session });
    old.peer.event('chat', { id: 1, from: { kind: 'person' }, text: 'hello', ts: 1 }, { ag: a.session });
    old.peer.event('user', { kind: 'pause' }, { ag: a.session });
    old.peer.event('ui', { rev: 2 });
    await flush();
    expect(a.events.map((e) => [e.topic, (e.d as { kind?: string }).kind])).toEqual([
      ['user', 'pause'],
      ['ui', undefined],
    ]);
    // The grant is as it was: every scope, no setting on record.
    await a.peer.request('act', { s: old.session, a: 'cart.add', args: { sku: 'x' } });
    await broker.flushAudit();
    expect(made.audit.records.filter((r) => r.kind === 'person')).toEqual([]);
    // Stop is 0.1: the grant ends.
    old.peer.event('grant', { kind: 'revoked' }, { ag: a.session });
    await flush();
    await rejectsWith(a.peer.request('observe', { s: old.session }), 'E_NOT_ATTACHED');
  });
});

describe('errors', () => {
  it('a surface\'s error reaches the agent with its data unchanged; a request that waits is E_CONSENT, without the ticket, for an agent that speaks 0.1', async () => {
    const made = makeBroker();
    broker = made.broker;
    const ticket = { tk: 'Tk_0123456789-abcdef', ms: 600_000 };
    const detail = { h: 'e9', why: [1, { x: null }], n: 0.5 };
    let waitAttach = false;
    const s = await connectSurface(broker, {
      handler: (m, p) => {
        if (m === 'attach') {
          if (waitAttach) throw new ReinsError('E_WAITING', 'waits for the person', ticket);
          return { scopes: p.scopes, ttlMs: 60_000 };
        }
        if (m === 'act') throw new ReinsError('E_WAITING', 'waits for the person', ticket);
        if (m === 'ui.click') throw new ReinsError('E_NO_TARGET', 'no such element', detail);
        return { rev: 1 };
      },
    });
    const old = await connectAgent(broker, OLD);
    const now = await connectAgent(broker);
    for (const a of [old, now]) await a.peer.request('surface.attach', { s: s.session, scopes: ['observe', 'act', 'ui'] });
    const act = { s: s.session, a: 'cart.add', args: { sku: 'x' } };

    // An agent that speaks 0.2 gets the surface's error as it came: code, text, data.
    const e = await rejectsWith(now.peer.request('act', act), 'E_WAITING');
    expect([e.message, e.data]).toEqual(['waits for the person', ticket]);
    // An agent that speaks 0.1 has no such code and no use for a ticket: it gets what the same request ended as in 0.1.
    const o = await rejectsWith(old.peer.request('act', act), 'E_CONSENT');
    expect([o.message, o.data]).toEqual(['the user did not answer', undefined]);
    // An error both versions have goes to both unchanged, data and all.
    for (const a of [old, now]) {
      const t = await rejectsWith(a.peer.request('ui.click', { s: s.session, h: 'e9' }), 'E_NO_TARGET');
      expect([t.message, t.data]).toEqual(['no such element', detail]);
    }
    // The same for an attach request that waits.
    waitAttach = true;
    const other = await connectSurface(broker, { manifest: manifest('other-app'), handler: s.handler });
    expect((await rejectsWith(now.peer.request('surface.attach', { s: other.session, scopes: ['observe'] }), 'E_WAITING')).data).toEqual(ticket);
    expect((await rejectsWith(old.peer.request('surface.attach', { s: other.session, scopes: ['observe'] }), 'E_CONSENT')).data).toBeUndefined();

    // The record says how each request ended, whatever the agent was told.
    await broker.flushAudit();
    const ended = made.audit.records.filter((r) => (r.kind === 'request' || r.kind === 'attach') && r.outcome.startsWith('E_')).map((r) => [r.agent, r.method, r.outcome]);
    expect(ended).toEqual([
      [now.session, 'act', 'E_WAITING'],
      [old.session, 'act', 'E_WAITING'],
      [old.session, 'ui.click', 'E_NO_TARGET'],
      [now.session, 'ui.click', 'E_NO_TARGET'],
      [now.session, 'surface.attach', 'E_WAITING'],
      [old.session, 'surface.attach', 'E_WAITING'],
    ]);
  });
});
