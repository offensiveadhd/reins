// Sealed sessions against the real Broker: transcript binding and key confirmation.
import { afterEach, describe, expect, it } from 'vitest';
import { Peer, clientConnect, decodeFrame, encodeFrame, linkPair, peerProof, randomToken } from '@reins/core';
import type { EvtFrame, Frame, Link } from '@reins/core';
import type { Broker } from '../src/broker.js';
import { KEY, ORIGIN, SURFACE_KEY, connectAgent, connectSurface, makeBroker, manifest, rejectsWith, until } from './helpers.js';

let broker: Broker | undefined;
afterEach(() => broker?.close());

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const keyedSurfaces = { origins: ['http://localhost:*'], keys: { 'brew-kiosk': SURFACE_KEY } };

type Rewrite = (frame: Record<string, any>) => void;

/**
 * Connect through a relay that forwards everything, but rewrites the peer's `hello` with
 * `hello` and the hub's `welcome` with `welcome` (re-serialised; the proofs still verify,
 * since they cover only role, kid and the nonces).
 */
function viaRelay(b: Broker, meta: { origin?: string }, edits: { hello?: Rewrite; welcome?: Rewrite }) {
  const [peerSide, relayDown] = linkPair();
  const [relayUp, hubSide] = linkPair();
  const rewrite = (d: string | Uint8Array, t: string, edit?: Rewrite): string | Uint8Array => {
    if (!edit || typeof d !== 'string' || !d.startsWith(`{"t":"${t}"`)) return d;
    const f = JSON.parse(d) as Record<string, any>;
    edit(f);
    return JSON.stringify(f);
  };
  relayDown.onmessage = (d) => relayUp.send(rewrite(d, 'hello', edits.hello));
  relayUp.onmessage = (d) => relayDown.send(rewrite(d, 'welcome', edits.welcome));
  relayDown.onclose = () => relayUp.close();
  relayUp.onclose = () => relayDown.close();
  b.accept(hubSide, meta);
  return peerSide;
}

const connects = (records: { kind: string; outcome: string; role?: string }[], role: string, outcome: string) =>
  records.filter((r) => r.kind === 'connect' && r.role === role && r.outcome === outcome).length;

describe('sealed sessions: happy paths', () => {
  it('an agent is sealed, confirmed, registered and audited', async () => {
    const made = makeBroker();
    broker = made.broker;
    const [hubSide, mine] = linkPair();
    broker.accept(hubSide, {});
    const r = await clientConnect(mine, { role: 'agent', name: 'bot', key: KEY });
    expect(r.sealed).toBe(true);
    expect(r.welcome.session).toBe('a1');
    expect(broker.info().agents).toBe(1);
    await until(() => connects(made.audit.records, 'agent', 'ok') === 1, 'connect record');
    const peer = new Peer(r.link, {});
    expect(await peer.request('hub.info')).toMatchObject({ agents: 1 });
  });

  it('a keyed surface is sealed and its agent sees it; an unkeyed one stays unsealed and works', async () => {
    ({ broker } = makeBroker({ surfaces: keyedSurfaces }));
    const a = await connectAgent(broker);
    const keyed = await connectSurface(broker, { key: SURFACE_KEY });
    expect(keyed.sealed).toBe(true);
    const plain = await connectSurface(broker, { manifest: manifest('other-app') });
    expect(plain.sealed).toBe(false);
    expect(broker.info().surfaces).toBe(2);
    await until(() => a.events.filter((e) => e.topic === 'surface').length === 2, 'surface added events');
    for (const s of ['s1', 's2']) {
      await a.peer.request('surface.attach', { s, scopes: ['act'] });
      await a.peer.request('act', { s, a: 'cart.add', args: { sku: 'latte' } });
    }
    expect(keyed.reqs.map((x) => x.m)).toEqual(['attach', 'act']);
    expect(plain.reqs.map((x) => x.m)).toEqual(['attach', 'act']);
  });
});

describe('sealed sessions: review H8 against the real broker', () => {
  it('a relay that forwards the handshake untouched cannot speak as the agent afterwards', async () => {
    ({ broker } = makeBroker());
    const s = await connectSurface(broker);
    const [hubSide, relayUp] = linkPair();
    const [relayDown, agentSide] = linkPair();
    broker.accept(hubSide, {});
    let hijacked = false;
    const fromHub: string[] = [];
    let upClosed = false;
    relayUp.onclose = () => (upClosed = true);
    relayUp.onmessage = (d) => {
      if (hijacked) fromHub.push(d as string);
      else relayDown.send(d);
    };
    relayDown.onmessage = (d) => {
      if (!hijacked) relayUp.send(d);
    };
    const honest = await clientConnect(agentSide, { role: 'agent', name: 'honest', kid: 'default', key: KEY });
    expect(honest.sealed).toBe(true);
    expect(broker.info().agents).toBe(1);
    hijacked = true;
    relayUp.send(JSON.stringify({ t: 'req', id: 1, m: 'surface.attach', p: { s: 's1', scopes: ['observe', 'act', 'ui'] } }));
    relayUp.send(JSON.stringify({ t: 'req', id: 2, m: 'ui.click', p: { s: 's1', h: 'e1' } }));
    await until(() => upClosed, 'hub drops the session');
    await until(() => broker!.info().agents === 0, 'agent gone');
    expect(s.reqs).toEqual([]);
    expect(fromHub.some((f) => f.includes('"re":'))).toBe(false);
  });
});

describe('sealed sessions: a relay that rewrites the handshake is caught', () => {
  const agentCases: [string, { hello?: Rewrite; welcome?: Rewrite }][] = [
    ['hello.name', { hello: (f) => (f.name = 'Your bank (verified)') }],
    ['welcome.limits', { welcome: (f) => (f.limits = { ...f.limits, reqTimeoutMs: 1 }) }],
    ['welcome.session', { welcome: (f) => (f.session = 'a7') }],
  ];
  for (const [what, edits] of agentCases) {
    it(`agent, ${what}: the agent fails with E_AUTH and the hub never registers it`, async () => {
      const made = makeBroker();
      broker = made.broker;
      const link = viaRelay(broker, {}, edits);
      await rejectsWith(clientConnect(link, { role: 'agent', name: 'bot', key: KEY }), 'E_AUTH');
      await until(() => connects(made.audit.records, 'agent', 'E_AUTH') === 1, 'failed connect record');
      expect(broker.info().agents).toBe(0);
      expect(connects(made.audit.records, 'agent', 'ok')).toBe(0);
      // The hub's slot is free again: an honest agent gets in.
      await connectAgent(broker);
    });
  }

  const surfaceCases: [string, Rewrite][] = [
    ['manifest', (f) => (f.surface.manifest.actions.find((x: { name: string }) => x.name === 'admin.refund').risk = 'safe')],
    ['url', (f) => (f.surface.url = `${ORIGIN}/elsewhere`)],
    ['name', (f) => (f.name = 'other')],
  ];
  for (const [what, edit] of surfaceCases) {
    it(`keyed surface, hello ${what}: nothing in the forged hello is acted on`, async () => {
      const made = makeBroker({ surfaces: keyedSurfaces });
      broker = made.broker;
      const a = await connectAgent(broker);
      const link = viaRelay(broker, { origin: ORIGIN }, { hello: edit });
      const hello = { role: 'surface' as const, name: 'surface', kid: 'brew-kiosk', key: SURFACE_KEY, surface: { manifest: manifest(), url: `${ORIGIN}/`, title: 'Brew' } };
      await rejectsWith(clientConnect(link, hello), 'E_AUTH');
      await until(() => connects(made.audit.records, 'surface', 'E_AUTH') === 1, 'failed connect record');
      expect(broker.info().surfaces).toBe(0);
      expect(connects(made.audit.records, 'surface', 'ok')).toBe(0);
      const list = await a.peer.request<{ surfaces: unknown[] }>('surfaces.list');
      expect(list.surfaces).toEqual([]);
      expect(a.events.filter((e: EvtFrame) => e.topic === 'surface')).toEqual([]);
    });
  }
});

describe('sealed sessions: key confirmation', () => {
  it('a peer that never sends the sealed ping is dropped after 5 s and never registered', async () => {
    const made = makeBroker();
    broker = made.broker;
    const a = await connectAgent(broker);
    const [hubSide, mine] = linkPair();
    const got: Frame[] = [];
    mine.onmessage = (d) => got.push(decodeFrame(d as string));
    broker.accept(hubSide, {});
    await until(() => got.length === 1, 'challenge');
    const ch = got[0]!;
    if (ch.t !== 'challenge') throw new Error('expected challenge');
    const cnonce = randomToken(32);
    const proof = await peerProof(KEY, { role: 'agent', kid: 'default', nonce: ch.nonce, cnonce });
    mine.send(encodeFrame({ t: 'hello', v: '0.1', role: 'agent', name: 'quiet', cnonce, auth: { kid: 'default', proof } }));
    await until(() => got.length === 2, 'welcome');
    expect(got[1]).toMatchObject({ t: 'welcome', session: 'a2' });
    // Welcomed but not confirmed: not registered, not announced.
    await sleep(200);
    expect(broker.info().agents).toBe(1);
    expect(connects(made.audit.records, 'agent', 'ok')).toBe(1);
    const t0 = Date.now();
    while (mine.open && Date.now() - t0 < 6_000) await sleep(50);
    expect(mine.open).toBe(false);
    expect(Date.now() - t0).toBeGreaterThan(4_000);
    expect(broker.info().agents).toBe(1);
    await until(() => connects(made.audit.records, 'agent', 'E_AUTH') === 1, 'failed connect record');
    expect(connects(made.audit.records, 'agent', 'ok')).toBe(1);
    expect(a.closed).toBeUndefined();
  }, 12_000);

  it('a confirming peer holds its handshake slot until confirmation finishes', async () => {
    ({ broker } = makeBroker());
    // Sixteen peers that are welcomed but never confirm fill every slot.
    const links: Link[] = [];
    for (let i = 0; i < 16; i++) {
      const [hubSide, mine] = linkPair();
      const got: Frame[] = [];
      mine.onmessage = (d) => got.push(decodeFrame(d as string));
      broker.accept(hubSide, {});
      await until(() => got.length === 1, 'challenge');
      const ch = got[0]!;
      if (ch.t !== 'challenge') throw new Error('expected challenge');
      const cnonce = randomToken(32);
      const proof = await peerProof(KEY, { role: 'agent', kid: 'default', nonce: ch.nonce, cnonce });
      mine.send(encodeFrame({ t: 'hello', v: '0.1', role: 'agent', name: `q${i}`, cnonce, auth: { kid: 'default', proof } }));
      await until(() => got.length === 2, 'welcome');
      links.push(mine);
    }
    await rejectsWith(connectAgent(broker), 'E_BUSY');
    for (const l of links) l.close();
    await until(() => true);
    await sleep(20);
    await connectAgent(broker);
  });
});
