import { describe, expect, it } from 'vitest';
import { ReinsError, linkPair, portLink, wsLink } from '../src/index.js';
import type { Link, WebSocketLike } from '../src/index.js';

const tick = () => new Promise<void>((r) => setTimeout(r, 0));

function collect(link: Link): (string | Uint8Array)[] {
  const got: (string | Uint8Array)[] = [];
  link.onmessage = (d) => got.push(d);
  return got;
}

describe('linkPair', () => {
  it('delivers asynchronously and in order', async () => {
    const [a, b] = linkPair();
    const got = collect(b);
    for (let i = 0; i < 100; i++) a.send(String(i));
    expect(got).toEqual([]);
    await tick();
    expect(got).toEqual(Array.from({ length: 100 }, (_, i) => String(i)));
  });

  it('queues until a handler is assigned, then flushes before newer messages', async () => {
    const [a, b] = linkPair();
    a.send('1');
    a.send('2');
    await tick();
    const got: string[] = [];
    b.onmessage = (d) => got.push(d as string);
    a.send('3');
    await tick();
    expect(got).toEqual(['1', '2', '3']);
  });

  it('holds messages again while the handler is null', async () => {
    const [a, b] = linkPair();
    const got = collect(b);
    a.send('1');
    await tick();
    b.onmessage = null;
    a.send('2');
    await tick();
    expect(got).toEqual(['1']);
    b.onmessage = (d) => got.push(d);
    await tick();
    expect(got).toEqual(['1', '2']);
  });

  it('copies binary payloads', async () => {
    const [a, b] = linkPair();
    const got = collect(b);
    const buf = Uint8Array.from([1, 2, 3]);
    a.send(buf);
    buf[0] = 9;
    await tick();
    expect(got[0]).toEqual(Uint8Array.from([1, 2, 3]));
  });

  it('closing one end closes both, after in-flight messages, with onclose once', async () => {
    const [a, b] = linkPair();
    const events: string[] = [];
    b.onmessage = (d) => events.push(`msg ${d}`);
    b.onclose = () => events.push('b closed');
    let aCloses = 0;
    a.onclose = () => aCloses++;
    a.send('last');
    a.close();
    a.close();
    expect(a.open).toBe(false);
    a.send('dropped');
    await tick();
    expect(events).toEqual(['msg last', 'b closed']);
    expect(b.open).toBe(false);
    b.close();
    await tick();
    expect(aCloses).toBe(1);
    expect(events.filter((e) => e === 'b closed')).toHaveLength(1);
  });

  it('fires onclose when assigned after the close, and only after queued messages', async () => {
    const [a, b] = linkPair();
    a.send('x');
    a.close();
    await tick();
    expect(b.open).toBe(false);
    const events: string[] = [];
    b.onclose = () => events.push('closed');
    b.onmessage = (d) => events.push(`msg ${d}`);
    await tick();
    expect(events).toEqual(['msg x', 'closed']);
  });

  it('R2-H2 bounds the inbound queue by count and by bytes; limitInbound tightens and restores the bound', async () => {
    // Default: 4096 messages.
    {
      const [a, b] = linkPair();
      for (let i = 0; i < 4096; i++) a.send('x');
      await tick();
      expect(b.open).toBe(true);
      a.send('one too many');
      await tick();
      expect(b.open).toBe(false);
    }
    // Default: 16 MiB, whatever the count.
    {
      const [a, b] = linkPair();
      const big = 'y'.repeat(4 * 1024 * 1024);
      for (let i = 0; i < 4; i++) a.send(big);
      await tick();
      expect(b.open).toBe(true);
      a.send('z');
      await tick();
      expect(b.open).toBe(false);
    }
    // Tightened (as the hub does before authentication): 4 messages, 100 bytes.
    {
      const [a, b] = linkPair();
      b.limitInbound!(4, 100);
      for (let i = 0; i < 4; i++) a.send('m');
      await tick();
      expect(b.open).toBe(true);
      a.send('m');
      await tick();
      expect(b.open).toBe(false);
    }
    {
      const [a, b] = linkPair();
      b.limitInbound!(4, 100);
      a.send('é'.repeat(50)); // 100 UTF-8 bytes: fits exactly
      await tick();
      expect(b.open).toBe(true);
      a.send(Uint8Array.from([1]));
      await tick();
      expect(b.open).toBe(false);
    }
    // Restored: the default bound again, and the queue is still delivered in order.
    {
      const [a, b] = linkPair();
      b.limitInbound!(2, 10);
      b.limitInbound!();
      for (let i = 0; i < 100; i++) a.send(String(i));
      await tick();
      expect(b.open).toBe(true);
      const got = collect(b);
      await tick();
      expect(got).toHaveLength(100);
    }
    // Tightening below what is already queued closes at once.
    {
      const [a, b] = linkPair();
      for (let i = 0; i < 10; i++) a.send('q');
      await tick();
      b.limitInbound!(5, 1000);
      expect(b.open).toBe(false);
    }
  });

  it('a throwing handler does not stop delivery', async () => {
    const [a, b] = linkPair();
    const got: string[] = [];
    b.onmessage = (d) => {
      got.push(d as string);
      throw new Error('boom');
    };
    a.send('1');
    a.send('2');
    await tick();
    expect(got).toEqual(['1', '2']);
  });
});

describe('portLink', () => {
  it('carries text and binary over a MessageChannel and propagates close', async () => {
    const ch = new MessageChannel();
    const a = portLink(ch.port1);
    const b = portLink(ch.port2);
    const got: (string | Uint8Array)[] = [];
    let closed = 0;
    b.onmessage = (d) => got.push(d);
    b.onclose = () => closed++;
    a.send('hello');
    a.send(Uint8Array.from([7, 8]));
    await new Promise((r) => setTimeout(r, 20));
    expect(got[0]).toBe('hello');
    expect(got[1]).toBeInstanceOf(Uint8Array);
    expect(Array.from(got[1] as Uint8Array)).toEqual([7, 8]);
    a.close();
    await new Promise((r) => setTimeout(r, 20));
    expect(b.open).toBe(false);
    expect(closed).toBe(1);
  });
});

class FakeSocket implements WebSocketLike {
  readyState: number;
  binaryType = 'blob';
  bufferedAmount = 5;
  sent: (string | Uint8Array)[] = [];
  closedWith: number | undefined;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: unknown) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  constructor(state: number) {
    this.readyState = state;
  }
  send(d: string | Uint8Array) {
    this.sent.push(d);
  }
  close(code?: number) {
    this.closedWith = code;
    this.readyState = 3;
  }
}

describe('wsLink', () => {
  it('resolves at once for an open socket and converts binary types', async () => {
    const ws = new FakeSocket(1);
    const link = await wsLink(ws);
    expect(ws.binaryType).toBe('arraybuffer');
    expect(link.bufferedAmount).toBe(5);
    const got = collect(link);
    ws.onmessage!({ data: 'text' });
    ws.onmessage!({ data: Uint8Array.from([1, 2]).buffer });
    const backing = Uint8Array.from([9, 1, 2, 3, 9]);
    class BufferLike extends Uint8Array {}
    ws.onmessage!({ data: new BufferLike(backing.buffer, 1, 3) });
    ws.onmessage!({ data: new DataView(Uint8Array.from([4]).buffer) });
    ws.onmessage!({ data: { weird: true } });
    await tick();
    expect(got[0]).toBe('text');
    expect(Array.from(got[1] as Uint8Array)).toEqual([1, 2]);
    expect(Array.from(got[2] as Uint8Array)).toEqual([1, 2, 3]);
    expect(Object.getPrototypeOf(got[2])).toBe(Uint8Array.prototype);
    expect(Array.from(got[3] as Uint8Array)).toEqual([4]);
    expect(got).toHaveLength(4);
    link.send('out');
    expect(ws.sent).toEqual(['out']);
  });

  it('waits for open', async () => {
    const ws = new FakeSocket(0);
    const p = wsLink(ws);
    let done = false;
    void p.then(() => (done = true));
    await tick();
    expect(done).toBe(false);
    ws.readyState = 1;
    ws.onopen!({});
    const link = await p;
    expect(link.open).toBe(true);
  });

  it('rejects on error or close before open, and for a closed socket', async () => {
    const a = new FakeSocket(0);
    const pa = wsLink(a);
    a.onerror!({});
    await expect(pa).rejects.toBeInstanceOf(ReinsError);
    const b = new FakeSocket(0);
    const pb = wsLink(b);
    b.onclose!({});
    await expect(pb).rejects.toMatchObject({ code: 'E_GONE' });
    await expect(wsLink(new FakeSocket(3))).rejects.toMatchObject({ code: 'E_GONE' });
  });

  it('remote close fires onclose once; local close closes the socket', async () => {
    const ws = new FakeSocket(1);
    const link = await wsLink(ws);
    let n = 0;
    link.onclose = () => n++;
    ws.onclose!({});
    ws.onclose!({});
    await tick();
    expect(n).toBe(1);
    expect(link.open).toBe(false);

    const ws2 = new FakeSocket(1);
    const link2 = await wsLink(ws2);
    let m = 0;
    link2.onclose = () => m++;
    link2.close();
    ws2.onclose!({});
    await tick();
    expect(ws2.closedWith).toBe(1000);
    expect(m).toBe(1);
  });
});
