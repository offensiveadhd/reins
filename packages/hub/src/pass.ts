/**
 * Passes (SPEC 3, "A page with a pass"). Node only.
 *
 * A page that was not built for Reins gets the driver by having its person paste code into
 * its console (`reins-tab paste`). The page then opens the socket itself, and all the hub
 * learns about it from the browser is its origin. An allowlist of origins would have to
 * name every site the person ever pastes into, or all of them.
 *
 * A pass is what the pasted code carries instead: a short text, signed with a key that only
 * the hub and the person's own tools hold, which says "made on this machine, a moment ago,
 * for one page". The hub admits the page that presents it, whatever its origin.
 *
 *   p1.<end, base 36>.<nonce>.<mac>
 *
 * - It has to be used first within `PASS_TTL_MS` of being made.
 * - Its first use ties it to the origin it came from. From then on only that origin can
 *   present it (a driver dials again after a dropped connection), for `PASS_BOUND_MS`.
 * - Nothing of a pass is kept on disk, and a hub that starts anew knows none: the page is
 *   pasted again.
 *
 * The pasted code runs in the page's own world, so the page's scripts can read the pass.
 * What they hold is the right of their own origin to be listed, which the paste had just
 * given it, and nothing that works anywhere else.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const VERSION = 'p1';
/** How long a pass waits for its first use. */
export const PASS_TTL_MS = 10 * 60_000;
/** How long the origin that used a pass first may go on presenting it. */
export const PASS_BOUND_MS = 12 * 3_600_000;
/** Passes in use that a hub remembers at once, at most. */
export const PASS_HELD_MAX = 512;
/** A pass that claims to end later than this after now was not made by `mintPass`. */
const END_SLACK_MS = 5_000;

const NONCE = /^[A-Za-z0-9_-]{22}$/;
const MAC = /^[A-Za-z0-9_-]{43}$/;
const END = /^[0-9a-z]{1,11}$/;

function sign(key: string, end: number, nonce: string): string {
  return createHmac('sha256', key).update(`reins.v1.pass\n${end}\n${nonce}`).digest('base64url');
}

/** Make a pass under `key`: good for a first use within ten minutes, or within `ttlMs` when that is less. */
export function mintPass(key: string, o: { now?: number; ttlMs?: number } = {}): string {
  if (typeof key !== 'string' || key.length < 32) throw new TypeError('a pass is signed with a key of at least 32 characters');
  const ttl = typeof o.ttlMs === 'number' && o.ttlMs > 0 ? Math.min(o.ttlMs, PASS_TTL_MS) : PASS_TTL_MS;
  const end = Math.floor((o.now ?? Date.now()) + ttl);
  const nonce = randomBytes(16).toString('base64url');
  return `${VERSION}.${end.toString(36)}.${nonce}.${sign(key, end, nonce)}`;
}

/**
 * Why a pass was not taken. `forged`: not signed with this hub's key, or not a pass at all.
 * `expired`: its first use came too late, or its origin's time with it is over.
 * `elsewhere`: it was used first from another origin. `full`: the hub holds as many as it will.
 */
export type PassRefusal = 'forged' | 'expired' | 'elsewhere' | 'full';

/** The passes a hub has taken, and the check of one that is presented. */
export class PassBook {
  readonly #key: string;
  readonly #now: () => number;
  /** By nonce: the origin a pass was first used from, and until when that origin may use it. */
  readonly #held = new Map<string, { origin: string; until: number }>();

  constructor(key: string, now: () => number = Date.now) {
    if (typeof key !== 'string' || key.length < 32) throw new TypeError('pasteKey must be a string of at least 32 characters');
    this.#key = key;
    this.#now = now;
  }

  /** How many passes are in use now. */
  get held(): number {
    return this.#held.size;
  }

  /**
   * Take `pass` as presented from `origin`, the origin the browser stated. A first use
   * ties the pass to that origin; a later one is good from that origin only.
   */
  take(pass: string, origin: string): { ok: true; first: boolean } | { ok: false; why: PassRefusal } {
    if (typeof pass !== 'string' || pass.length > 128 || typeof origin !== 'string' || origin === '') return { ok: false, why: 'forged' };
    const parts = pass.split('.');
    if (parts.length !== 4 || parts[0] !== VERSION || !END.test(parts[1]!) || !NONCE.test(parts[2]!) || !MAC.test(parts[3]!)) return { ok: false, why: 'forged' };
    const end = parseInt(parts[1]!, 36);
    const nonce = parts[2]!;
    const given = Buffer.from(parts[3]!, 'base64url');
    const expected = Buffer.from(sign(this.#key, end, nonce), 'base64url');
    if (!Number.isSafeInteger(end) || given.length !== expected.length || !timingSafeEqual(given, expected)) return { ok: false, why: 'forged' };
    const now = this.#now();
    // Signed with the key, and still not one the hub's tools make: no pass lasts longer than passes last.
    if (end > now + PASS_TTL_MS + END_SLACK_MS) return { ok: false, why: 'forged' };
    const held = this.#held.get(nonce);
    if (held !== undefined) {
      if (held.origin !== origin) return { ok: false, why: 'elsewhere' };
      if (now > held.until) {
        this.#held.delete(nonce);
        return { ok: false, why: 'expired' };
      }
      return { ok: true, first: false };
    }
    if (now > end) return { ok: false, why: 'expired' };
    if (this.#held.size >= PASS_HELD_MAX) {
      for (const [n, h] of this.#held) if (now > h.until) this.#held.delete(n);
      if (this.#held.size >= PASS_HELD_MAX) return { ok: false, why: 'full' };
    }
    this.#held.set(nonce, { origin, until: now + PASS_BOUND_MS });
    return { ok: true, first: true };
  }
}
