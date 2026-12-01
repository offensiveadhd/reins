// Passes (SPEC 3, "A page with a pass"): what the hub takes, from whom, and for how long.
import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { PASS_PATTERN, randomToken } from '@reins/core';
import { PASS_BOUND_MS, PASS_TTL_MS, PassBook, mintPass } from '../src/index.js';
import { PASS_HELD_MAX } from '../src/pass.js';

const KEY = randomToken(32);
const SHOP = 'https://shop.example';
const BANK = 'https://bank.example';

function book(start = 1_800_000_000_000) {
  let now = start;
  const b = new PassBook(KEY, () => now);
  return { b, at: () => now, wait: (ms: number) => void (now += ms), mint: (ttlMs?: number) => mintPass(KEY, { now, ...(ttlMs !== undefined && { ttlMs }) }) };
}

/** A pass with fields of the test's choosing, signed as `mintPass` signs. */
function forge(key: string, end: number, nonce = 'A'.repeat(22)): string {
  const mac = createHmac('sha256', key).update(`reins.v1.pass\n${end}\n${nonce}`).digest('base64url');
  return `p1.${end.toString(36)}.${nonce}.${mac}`;
}

describe('mintPass', () => {
  it('makes a text that can stand in a header as a subprotocol, different every time, ending within ten minutes', () => {
    const now = 1_800_000_000_000;
    const a = mintPass(KEY, { now });
    const b = mintPass(KEY, { now });
    expect(a).not.toBe(b);
    for (const p of [a, b]) {
      expect(PASS_PATTERN.test(p), p).toBe(true);
      expect(p.length).toBeLessThan(100);
      const [v, end, nonce, mac] = p.split('.');
      expect(v).toBe('p1');
      expect(parseInt(end!, 36)).toBe(now + PASS_TTL_MS);
      expect(nonce).toMatch(/^[A-Za-z0-9_-]{22}$/);
      expect(mac).toMatch(/^[A-Za-z0-9_-]{43}$/);
    }
    // A shorter life can be asked for; a longer one cannot.
    expect(parseInt(mintPass(KEY, { now, ttlMs: 30_000 }).split('.')[1]!, 36)).toBe(now + 30_000);
    expect(parseInt(mintPass(KEY, { now, ttlMs: 24 * 3_600_000 }).split('.')[1]!, 36)).toBe(now + PASS_TTL_MS);
    // The key never shows in it.
    expect(a.includes(KEY)).toBe(false);
  });

  it('refuses a key that is no key', () => {
    for (const k of ['', 'short', 'x'.repeat(31), undefined as unknown as string]) {
      expect(() => mintPass(k), String(k)).toThrow(/32 characters/);
      expect(() => new PassBook(k), String(k)).toThrow(/32 characters/);
    }
  });
});

describe('PassBook', () => {
  it('takes a pass on its first use and ties it to the origin it came from', () => {
    const { b, mint } = book();
    const p = mint();
    expect(b.take(p, SHOP)).toEqual({ ok: true, first: true });
    // The same page dials again: the pass is good from that origin, and from that one only.
    expect(b.take(p, SHOP)).toEqual({ ok: true, first: false });
    expect(b.take(p, BANK)).toEqual({ ok: false, why: 'elsewhere' });
    expect(b.take(p, 'http://shop.example')).toEqual({ ok: false, why: 'elsewhere' });
    expect(b.take(p, 'https://shop.example:8443')).toEqual({ ok: false, why: 'elsewhere' });
    expect(b.take(p, SHOP)).toEqual({ ok: true, first: false });
    expect(b.held).toBe(1);
  });

  it('wants the first use within ten minutes, and gives the origin twelve hours from then', () => {
    const late = book();
    const p1 = late.mint();
    late.wait(PASS_TTL_MS + 1);
    expect(late.b.take(p1, SHOP)).toEqual({ ok: false, why: 'expired' });
    expect(late.b.held).toBe(0);

    const { b, mint, wait } = book();
    const p = mint();
    wait(PASS_TTL_MS - 1);
    expect(b.take(p, SHOP)).toEqual({ ok: true, first: true });
    // Long after the pass's own end, its origin still dials with it.
    wait(PASS_BOUND_MS - 1000);
    expect(b.take(p, SHOP)).toEqual({ ok: true, first: false });
    wait(2000);
    expect(b.take(p, SHOP)).toEqual({ ok: false, why: 'expired' });
    // And that was its end: it is not a first use again, from anywhere.
    expect(b.take(p, SHOP)).toEqual({ ok: false, why: 'expired' });
    expect(b.take(p, BANK)).toEqual({ ok: false, why: 'expired' });
    expect(b.held).toBe(0);
  });

  it('takes nothing that was not signed with its key, or that is not a pass', () => {
    const { b, mint, at } = book();
    const good = mint();
    const [v, end, nonce, mac] = good.split('.') as [string, string, string, string];
    const flip = (s: string): string => `${s.slice(0, -1)}${s.endsWith('A') ? 'B' : 'A'}`;
    const bad = [
      mintPass(randomToken(32), { now: at() }), // another hub's key
      `${v}.${end}.${nonce}.${flip(mac)}`,
      `${v}.${end}.${flip(nonce)}.${mac}`,
      `${v}.${(parseInt(end, 36) + 1).toString(36)}.${nonce}.${mac}`, // a later end, under the old mac
      `p2.${end}.${nonce}.${mac}`,
      `${v}.${end}.${nonce}`,
      `${good}.extra`,
      `${v}.${end.toUpperCase()}.${nonce}.${mac}`,
      '',
      'p1...',
      'x'.repeat(200),
      `${v}.${end}.${nonce}.${mac.slice(0, 42)}`,
    ];
    for (const p of bad) expect(b.take(p, SHOP), p).toEqual({ ok: false, why: 'forged' });
    expect(b.take(good, '')).toEqual({ ok: false, why: 'forged' });
    expect(b.held).toBe(0);
    // The untouched one is still good afterwards: a wrong guess uses nothing up.
    expect(b.take(good, SHOP)).toEqual({ ok: true, first: true });
  });

  it('takes no pass that claims to last longer than passes last, though the key signed it', () => {
    const { b, at } = book();
    // Whoever holds the key could sign any end. A pass that says "good for a year" is not one the tools make.
    expect(b.take(forge(KEY, at() + 365 * 24 * 3_600_000), SHOP)).toEqual({ ok: false, why: 'forged' });
    expect(b.take(forge(KEY, at() + PASS_TTL_MS + 60_000, 'B'.repeat(22)), SHOP)).toEqual({ ok: false, why: 'forged' });
    expect(b.take(forge(KEY, at() + PASS_TTL_MS, 'C'.repeat(22)), SHOP)).toEqual({ ok: true, first: true });
  });

  it('holds a bounded number of passes, and makes room when their time is over', () => {
    const { b, mint, wait } = book();
    for (let i = 0; i < PASS_HELD_MAX; i++) expect(b.take(mint(), `https://site${i}.example`).ok).toBe(true);
    expect(b.held).toBe(PASS_HELD_MAX);
    const one = mint();
    expect(b.take(one, SHOP)).toEqual({ ok: false, why: 'full' });
    // Refused for room, it was not used up: when the others have run out it is taken, if it is still in time.
    wait(PASS_TTL_MS - 1000);
    expect(b.take(one, SHOP)).toEqual({ ok: false, why: 'full' });
    wait(PASS_BOUND_MS);
    const fresh = mint();
    expect(b.take(fresh, SHOP)).toEqual({ ok: true, first: true });
    expect(b.held).toBe(1);
  });
});
