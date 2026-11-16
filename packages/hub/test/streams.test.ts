import { afterEach, describe, expect, it, vi } from 'vitest';
import { PTR_FLAG_DROPPABLE, PTR_FLAG_END, clientConnect, decodePointer, encodePointer, linkPair } from '@reins/core';
import type { PointerPoint } from '@reins/core';
import type { Broker } from '../src/broker.js';
import { KEY, PressureLink, connectAgent, connectSurface, flush, makeBroker, rejectsWith, until } from './helpers.js';
import type { FakeAgent, FakeSurface } from './helpers.js';

let broker: Broker | undefined;
afterEach(() => {
  broker?.close();
  broker = undefined;
  vi.useRealTimers();
});

const pts = (n: number): PointerPoint[] => Array.from({ length: n }, (_, i) => ({ x: i / 100, y: 0.5, dt: 8 }));
const frame = (ch: number, n: number, flags = 0, seq = 0) => encodePointer({ ch, seq, flags, points: pts(n) });

async function setup(opts: Parameters<typeof makeBroker>[0] = {}, credit = 512, wrap?: (l: import('@reins/core').Link) => import('@reins/core').Link) {
  const made = makeBroker(opts);
  broker = made.broker;
  const a = await connectAgent(broker);
  const s = await connectSurface(broker, {
    wrap,
    handler: (m, p) => {
      if (m === 'attach') return { scopes: p.scopes, ttlMs: 60_000 };
      if (m === 'stream.open') return { credit };
      return {};
    },
  });
  await a.peer.request('surface.attach', { s: 's1', scopes: ['observe', 'cursor'] });
  return { a, s, audit: made.audit };
}

async function open(a: FakeAgent): Promise<{ ch: number; credit: number }> {
  return a.peer.request<{ ch: number; credit: number }>('stream.open', { s: 's1', kind: 'pointer' });
}

const closesOf = (s: FakeSurface) => s.reqs.filter((x) => x.m === 'stream.close');

describe('pointer streams', () => {
  it('opens a stream and relays frames and flow', async () => {
    const { a, s } = await setup();
    const r = await open(a);
    expect(r).toEqual({ ch: 1, credit: 512 });
    const fwd = s.reqs.find((x) => x.m === 'stream.open')!;
    expect(fwd.p).toEqual({ kind: 'pointer', ch: 1 });
    expect(fwd.frame.ag).toBe('a1');
    a.peer.sendBinary(frame(r.ch, 10));
    await until(() => s.bins.length === 1);
    expect(decodePointer(s.bins[0]!).points).toHaveLength(10);
    s.peer.flow(r.ch, 128);
    await until(() => a.flows.length === 1);
    expect(a.flows[0]).toEqual({ t: 'flow', ch: 1, credit: 128 });
    const r2 = await open(a);
    expect(r2.ch).toBe(2);
    expect(await a.peer.request('stream.close', { ch: r.ch })).toEqual({});
    await until(() => closesOf(s).length === 1);
    expect(closesOf(s)[0]!.p).toEqual({ ch: 1 });
  });

  it('needs the cursor scope', async () => {
    const made = makeBroker();
    broker = made.broker;
    const a = await connectAgent(broker);
    await connectSurface(broker);
    await rejectsWith(open(a), 'E_NOT_ATTACHED');
    await a.peer.request('surface.attach', { s: 's1', scopes: ['observe'] });
    await rejectsWith(open(a), 'E_SCOPE');
  });

  it('closes a stream that overruns its credit, then answers stream.close with E_RATE', async () => {
    const { a, s, audit } = await setup({}, 8);
    const { ch } = await open(a);
    a.peer.sendBinary(frame(ch, 6));
    a.peer.sendBinary(frame(ch, 6));
    a.peer.sendBinary(frame(ch, 1));
    await until(() => closesOf(s).length === 1);
    await flush();
    expect(s.bins).toHaveLength(1);
    await rejectsWith(a.peer.request('stream.close', { ch }), 'E_RATE');
    await until(() => audit.records.some((r) => r.kind === 'stream' && r.outcome === 'E_RATE'));
  });

  it('credit returned by flow lets the stream go on', async () => {
    const { a, s } = await setup({}, 8);
    const { ch } = await open(a);
    a.peer.sendBinary(frame(ch, 8));
    await until(() => s.bins.length === 1);
    s.peer.flow(ch, 8);
    await until(() => a.flows.length === 1);
    a.peer.sendBinary(frame(ch, 8));
    await until(() => s.bins.length === 2);
    expect(closesOf(s)).toHaveLength(0);
  });

  it('closes a stream that exceeds policy.pointerRate', async () => {
    const t = 1_000_000;
    const { a, s } = await setup({ now: () => t, policy: { profile: 'open', pointerRate: 10 } });
    const { ch } = await open(a);
    a.peer.sendBinary(frame(ch, 10));
    a.peer.sendBinary(frame(ch, 1));
    a.peer.sendBinary(frame(ch, 1));
    await until(() => closesOf(s).length === 1);
    await flush();
    expect(s.bins).toHaveLength(1);
    await rejectsWith(a.peer.request('stream.close', { ch }), 'E_RATE');
  });

  it("drops frames on another agent's channel", async () => {
    const { a, s } = await setup();
    const b = await connectAgent(broker!);
    await b.peer.request('surface.attach', { s: 's1', scopes: ['cursor'] });
    const { ch } = await open(a);
    b.peer.sendBinary(frame(ch, 3));
    await flush();
    expect(s.bins).toHaveLength(0);
    await rejectsWith(b.peer.request('stream.close', { ch }), 'E_BAD_ARGS');
    a.peer.sendBinary(frame(ch, 3));
    await until(() => s.bins.length === 1);
  });

  it('drops droppable frames, never END frames, while the surface is backed up', async () => {
    let link: PressureLink | undefined;
    const { a, s } = await setup({}, 512, (l) => (link = new PressureLink(l)));
    const { ch } = await open(a);
    link!.pressure = 300 * 1024;
    a.peer.sendBinary(frame(ch, 5, PTR_FLAG_DROPPABLE, 0));
    a.peer.sendBinary(frame(ch, 5, 0, 5));
    a.peer.sendBinary(frame(ch, 5, PTR_FLAG_DROPPABLE | PTR_FLAG_END, 10));
    await until(() => s.bins.length === 2);
    await flush();
    expect(s.bins.map((b) => decodePointer(b).seq)).toEqual([5, 10]);
    // The dropped points' credit goes back to the agent.
    await until(() => a.flows.length === 1);
    expect(a.flows[0]).toEqual({ t: 'flow', ch, credit: 5 });
    link!.pressure = 0;
    a.peer.sendBinary(frame(ch, 5, PTR_FLAG_DROPPABLE, 15));
    await until(() => s.bins.length === 3);
  });

  it('limits open streams per agent', async () => {
    const { a } = await setup({ maxStreams: 2 });
    await open(a);
    await open(a);
    await rejectsWith(open(a), 'E_BUSY');
  });

  it('closes streams when the grant ends', async () => {
    const { a, s } = await setup();
    const { ch } = await open(a);
    s.peer.event('grant', { kind: 'revoked' }, { ag: 'a1' });
    await until(() => a.events.some((e) => e.topic === 'grant'));
    a.peer.sendBinary(frame(ch, 3));
    await flush();
    expect(s.bins).toHaveLength(0);
    await rejectsWith(a.peer.request('stream.close', { ch }), 'E_BAD_ARGS');
  });

  it('ignores binary frames from surfaces', async () => {
    const { a, s } = await setup();
    const { ch } = await open(a);
    s.peer.sendBinary(frame(ch, 3));
    await flush();
    expect(a.link.open).toBe(true);
  });
});

describe('heartbeat', () => {
  it('pings an idle peer and drops one silent for 2.5 x heartbeatMs', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    let t = 1_000_000;
    const made = makeBroker({ now: () => t, limits: { heartbeatMs: 1_000 } });
    broker = made.broker;
    const live = await connectAgent(broker);
    // A silent agent: handshake done, nobody reads or answers.
    const [hubSide, mine] = linkPair();
    broker.accept(hubSide);
    await clientConnect(mine, { role: 'agent', name: 'silent', key: KEY });
    expect(broker.info().agents).toBe(2);

    t += 1_001;
    vi.advanceTimersByTime(250);
    await flush(); // the live agent answers the ping
    // Sealed frames take a WebCrypto round trip each, so a fixed number of turns is not enough
    // to be sure the pong has reached the hub. A request sent after it is answered only after it.
    await live.peer.request('hub.info');
    t += 1_600;
    vi.advanceTimersByTime(250);
    await until(() => broker!.info().agents === 1, 'silent agent dropped');
    expect(live.closed).toBeUndefined();
    // The hub seals its bye before it closes the socket, so the close lands a moment later.
    await until(() => !mine.open, 'silent agent link closed');
  });
});
