import { describe, expect, it } from 'vitest';
import {
  CreditGranter,
  CreditWindow,
  PointerCoalescer,
  ReinsError,
  TokenBucket,
  b64urlDecode,
  b64urlEncode,
  hmacSha256,
  hubProof,
  mergeApply,
  mergeDiff,
  peerProof,
  playbackRate,
  randomToken,
  sha256,
  timingSafeEqual,
} from '../src/index.js';

describe('merge patch (RFC 7396)', () => {
  it('applies the RFC examples', () => {
    const cases: [unknown, unknown, unknown][] = [
      [{ a: 'b' }, { a: 'c' }, { a: 'c' }],
      [{ a: 'b' }, { b: 'c' }, { a: 'b', b: 'c' }],
      [{ a: 'b' }, { a: null }, {}],
      [{ a: 'b', b: 'c' }, { a: null }, { b: 'c' }],
      [{ a: ['b'] }, { a: 'c' }, { a: 'c' }],
      [{ a: 'c' }, { a: ['b'] }, { a: ['b'] }],
      [{ a: { b: 'c' } }, { a: { b: 'd', c: null } }, { a: { b: 'd' } }],
      [{ a: [{ b: 'c' }] }, { a: [1] }, { a: [1] }],
      [['a', 'b'], ['c', 'd'], ['c', 'd']],
      [{ a: 'b' }, ['c'], ['c']],
      [{ a: 'foo' }, null, null],
      [{ a: 'foo' }, 'bar', 'bar'],
      [{ e: null }, { a: 1 }, { e: null, a: 1 }],
      [[1, 2], { a: 'b', c: null }, { a: 'b' }],
      [{}, { a: { bb: { ccc: null } } }, { a: { bb: {} } }],
    ];
    for (const [t, p, r] of cases) expect(mergeApply(t, p)).toEqual(r);
  });

  it('round-trips mergeApply(from, mergeDiff(from, to)) == to', () => {
    const pairs: [unknown, unknown][] = [
      [{ a: 1, b: { c: 2, d: [1, 2] } }, { a: 1, b: { c: 3, d: [1, 2] }, e: 'x' }],
      [{ a: 1, b: 2 }, { a: 1 }],
      [{ a: { b: { c: 1 } } }, { a: { b: {} } }],
      [{ a: 1 }, { a: { nested: true } }],
      [{ a: { x: 1 } }, { a: 5 }],
      [1, { a: 1 }],
      [{ a: 1 }, [1, 2]],
      [{ items: [{ sku: 'latte' }] }, { items: [{ sku: 'latte' }, { sku: 'tea' }], total: 9 }],
    ];
    for (const [from, to] of pairs) {
      const patch = mergeDiff(from, to);
      expect(patch).not.toBeUndefined();
      expect(mergeApply(from, patch)).toEqual(to);
    }
  });

  it('mergeDiff is undefined when equal and minimal otherwise', () => {
    expect(mergeDiff({ a: [1, { b: 2 }] }, { a: [1, { b: 2 }] })).toBeUndefined();
    expect(mergeDiff(3, 3)).toBeUndefined();
    expect(mergeDiff({ a: 1, b: 2 }, { a: 1, b: 3 })).toEqual({ b: 3 });
    expect(mergeDiff({ a: 1, b: 2 }, { a: 1 })).toEqual({ b: null });
  });

  it('a property whose value is null reads as absent on both sides of a diff', () => {
    // Unchanged: nothing to send, however often it is asked.
    expect(mergeDiff({ lab: null }, { lab: null })).toBeUndefined();
    expect(mergeDiff({ lab: null, runs: 1 }, { lab: null, runs: 1 })).toBeUndefined();
    expect(mergeDiff({ a: { lab: null } }, { a: { lab: null } })).toBeUndefined();
    expect(mergeDiff({ lab: null }, {})).toBeUndefined();
    expect(mergeDiff({}, { lab: null })).toBeUndefined();
    // Changed next to a null: only the change.
    expect(mergeDiff({ lab: null, runs: 1 }, { lab: null, runs: 2 })).toEqual({ runs: 2 });
    // A value appearing or going away is still told.
    expect(mergeDiff({ lab: null }, { lab: 'x' })).toEqual({ lab: 'x' });
    expect(mergeDiff({ lab: null }, { lab: { id: 1 } })).toEqual({ lab: { id: 1 } });
    expect(mergeDiff({ lab: 'x' }, { lab: null })).toEqual({ lab: null });
  });

  it('does not pollute prototypes', () => {
    const patch = JSON.parse('{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}}}');
    const out = mergeApply({}, patch) as Record<string, unknown>;
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(out, '__proto__')).toBe(true);
    expect((out as { polluted?: unknown }).polluted).toBeUndefined();
    const d = mergeDiff({}, JSON.parse('{"__proto__":{"x":1}}')) as Record<string, unknown>;
    expect(Object.getPrototypeOf(d)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).x).toBeUndefined();
  });

  it('does not mutate inputs', () => {
    const t = { a: { b: 1 } };
    const p = { a: { c: 2 } };
    mergeApply(t, p);
    expect(t).toEqual({ a: { b: 1 } });
    expect(p).toEqual({ a: { c: 2 } });
  });

  it('refuses absurd nesting', () => {
    let deep: unknown = 1;
    for (let i = 0; i < 300; i++) deep = { a: deep };
    expect(() => mergeApply({}, deep)).toThrow(ReinsError);
  });
});

describe('TokenBucket', () => {
  it('allows a one-second burst then refills at the rate', () => {
    let t = 0;
    const b = new TokenBucket(10, undefined, () => t);
    for (let i = 0; i < 10; i++) expect(b.take()).toBe(true);
    expect(b.take()).toBe(false);
    t += 100;
    expect(b.take()).toBe(true);
    expect(b.take()).toBe(false);
    t += 10_000;
    let n = 0;
    while (b.take()) n++;
    expect(n).toBe(10);
  });

  it('honours an explicit burst and multi-token takes', () => {
    let t = 0;
    const b = new TokenBucket(2, 4, () => t);
    expect(b.take(5)).toBe(false);
    expect(b.take(4)).toBe(true);
    expect(b.take(1)).toBe(false);
    t += 500;
    expect(b.take(1)).toBe(true);
  });

  it('rate 0 refuses everything; clock going back does not mint tokens', () => {
    let t = 1000;
    expect(new TokenBucket(0, undefined, () => t).take()).toBe(false);
    const b = new TokenBucket(1, 1, () => t);
    expect(b.take()).toBe(true);
    t = 0;
    expect(b.take()).toBe(false);
  });
});

describe('credit', () => {
  it('CreditWindow consumes and grants', () => {
    const w = new CreditWindow();
    expect(w.available).toBe(512);
    expect(w.consume(500)).toBe(true);
    expect(w.consume(13)).toBe(false);
    expect(w.available).toBe(12);
    w.grant(100);
    w.grant(-5);
    expect(w.available).toBe(112);
    expect(w.consume(112)).toBe(true);
    expect(w.available).toBe(0);
    expect(new CreditWindow(3).available).toBe(3);
  });

  it('CreditGranter returns credit once a quarter of the window is consumed', () => {
    const g = new CreditGranter(512);
    expect(g.consumed(100)).toBe(0);
    expect(g.consumed(27)).toBe(0);
    expect(g.consumed(1)).toBe(128);
    expect(g.consumed(200)).toBe(200);
    expect(g.consumed(0)).toBe(0);
  });

  it('window and granter together never exceed the window', () => {
    const w = new CreditWindow(64);
    const g = new CreditGranter(64);
    let outstanding = 0;
    for (let i = 0; i < 1000; i++) {
      if (w.consume(1)) outstanding++;
      expect(outstanding).toBeLessThanOrEqual(64);
      if (i % 3 === 0 && outstanding > 0) {
        outstanding--;
        const c = g.consumed(1);
        if (c) w.grant(c);
      }
    }
  });
});

describe('PointerCoalescer', () => {
  it('keeps first and last points and the total duration', () => {
    const c = new PointerCoalescer(16);
    let total = 0;
    for (let i = 0; i < 100; i++) {
      const p = { x: i / 100, y: 0.5, dt: 8 };
      total += p.dt;
      c.push(p);
    }
    expect(c.size).toBeLessThanOrEqual(16);
    expect(c.dropped).toBe(100 - c.size);
    const pts = c.take(1000);
    expect(pts[0]).toEqual({ x: 0, y: 0.5, dt: 8 });
    expect(pts[pts.length - 1]!.x).toBe(0.99);
    expect(pts.reduce((s, p) => s + p.dt, 0)).toBe(total);
    expect(c.size).toBe(0);
  });

  it('take returns at most max in order', () => {
    const c = new PointerCoalescer();
    for (let i = 0; i < 5; i++) c.push({ x: i, y: 0, dt: 1 });
    expect(c.take(2).map((p) => p.x)).toEqual([0, 1]);
    expect(c.size).toBe(3);
    expect(c.take(-1)).toEqual([]);
  });

  it('never folds past 65535 ms', () => {
    const c = new PointerCoalescer(3);
    for (let i = 0; i < 6; i++) c.push({ x: i, y: 0, dt: 40_000 });
    const pts = c.take(100);
    expect(pts.every((p) => p.dt <= 65535)).toBe(true);
    expect(pts.reduce((s, p) => s + p.dt, 0)).toBe(240_000);
  });
});

describe('playbackRate', () => {
  it('is 1 up to 120 ms, linear to 4 at 600 ms', () => {
    expect(playbackRate(0)).toBe(1);
    expect(playbackRate(120)).toBe(1);
    expect(playbackRate(360)).toBe(2.5);
    expect(playbackRate(600)).toBe(4);
    expect(playbackRate(10_000)).toBe(4);
    expect(playbackRate(Number.NaN)).toBe(1);
  });
});

function hex(s: string): string {
  return Array.from(b64urlDecode(s), (b) => b.toString(16).padStart(2, '0')).join('');
}

describe('crypto', () => {
  it('R2-A3 a proof field with a lone surrogate is refused', async () => {
    // Encoded as UTF-8 it would be U+FFFD, the same bytes as a different field.
    const lone = String.fromCharCode(0xd800);
    const key = 'k'.repeat(43);
    const f = { role: 'agent' as const, kid: 'default', nonce: 'n', cnonce: 'c' };
    for (const bad of [{ ...f, kid: `k${lone}` }, { ...f, nonce: `${lone}n` }, { ...f, cnonce: `c${lone}` }]) {
      await expect(peerProof(key, bad)).rejects.toMatchObject({ code: 'E_AUTH' });
      await expect(hubProof(key, bad)).rejects.toMatchObject({ code: 'E_AUTH' });
    }
    expect(await peerProof(key, { ...f, kid: `k${String.fromCodePoint(0x1f600)}` })).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it('HMAC-SHA256 matches RFC 4231 test case 2', async () => {
    expect(hex(await hmacSha256('Jefe', 'what do ya want for nothing?'))).toBe('5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843');
  });

  it('SHA-256 known answers', async () => {
    expect(hex(await sha256('abc'))).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(await sha256(new TextEncoder().encode('abc'))).toBe(await sha256('abc'));
  });

  it('base64url round trips and rejects junk', () => {
    for (let len = 0; len < 40; len++) {
      const bytes = Uint8Array.from({ length: len }, (_, i) => (i * 37 + len) & 0xff);
      const s = b64urlEncode(bytes);
      expect(s).toMatch(/^[A-Za-z0-9_-]*$/);
      expect(b64urlDecode(s)).toEqual(bytes);
    }
    expect(b64urlEncode(Uint8Array.from([0xfb, 0xff]))).toBe('-_8');
    expect(b64urlDecode('-_8=')).toEqual(Uint8Array.from([0xfb, 0xff]));
    expect(() => b64urlDecode('ab+c')).toThrow(ReinsError);
    expect(() => b64urlDecode('abcde')).toThrow(ReinsError);
    expect(() => b64urlDecode('a===')).toThrow(ReinsError);
  });

  it('randomToken is 32 bytes by default and unique', () => {
    const a = randomToken();
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(b64urlDecode(a).length).toBe(32);
    expect(randomToken()).not.toBe(a);
    expect(b64urlDecode(randomToken(16)).length).toBe(16);
  });

  it('timingSafeEqual', () => {
    expect(timingSafeEqual('abc', 'abc')).toBe(true);
    expect(timingSafeEqual('abc', 'abd')).toBe(false);
    expect(timingSafeEqual('abc', 'abcd')).toBe(false);
    expect(timingSafeEqual('', '')).toBe(true);
    expect(timingSafeEqual('a', undefined as never)).toBe(false);
  });

  it('peer and hub proofs follow the spec formula and differ', async () => {
    const f = { role: 'agent' as const, kid: 'default', nonce: 'N', cnonce: 'C' };
    expect(await peerProof('k', f)).toBe(await hmacSha256('k', 'reins.v1.auth\nagent\ndefault\nN\nC'));
    expect(await hubProof('k', f)).toBe(await hmacSha256('k', 'reins.v1.hub\nagent\ndefault\nN\nC'));
    expect(await peerProof('k', f)).not.toBe(await hubProof('k', f));
    await expect(peerProof('k', { ...f, kid: 'a\nb' })).rejects.toThrow(ReinsError);
  });
});
