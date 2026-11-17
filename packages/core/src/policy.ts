import { METHOD_SCOPE, NAME_PATTERN, POLICY_PRESETS, ReinsError, SCOPES } from './protocol.js';
import type { Decision, Exposure, Policy, PolicyInput, PolicyProfile, Risk, Scope } from './protocol.js';
import { hasOwn, isPlainObject } from './util.js';

const DECISIONS: readonly Decision[] = ['allow', 'confirm', 'deny'];
const PROFILES: readonly PolicyProfile[] = ['open', 'guarded', 'kiosk'];
const EXPOSURES: readonly Exposure[] = ['auto', 'annotated', 'none'];
const RISKS: readonly Risk[] = ['safe', 'sensitive', 'dangerous'];
const PREFIX_PATTERN = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*\.\*$/;

const TOP_KEYS = ['profile', 'scopes', 'attach', 'risk', 'actions', 'exposure', 'privateInput', 'coordinates', 'framed', 'nav', 'rates', 'pointerRate', 'ttlMs', 'idleMs', 'human', 'consent'];

function fail(field: string, why: string): never {
  throw new ReinsError('E_BAD_ARGS', `policy.${field}: ${why}`);
}

function clonePolicy(p: Policy): Policy {
  return {
    ...p,
    scopes: [...p.scopes],
    risk: { ...p.risk },
    actions: { ...p.actions },
    nav: [...p.nav],
    rates: { ...p.rates },
    human: { ...p.human },
    consent: { ...p.consent },
  };
}

function decision(v: unknown, field: string): Decision {
  if (!DECISIONS.includes(v as Decision)) fail(field, 'must be allow, confirm or deny');
  return v as Decision;
}
function bool(v: unknown, field: string): boolean {
  if (typeof v !== 'boolean') fail(field, 'must be a boolean');
  return v;
}
function nonNeg(v: unknown, field: string): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) fail(field, 'must be a non-negative number');
  return v;
}
function positive(v: unknown, field: string): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) fail(field, 'must be a positive number');
  return v;
}
function subObject(v: unknown, field: string, keys: readonly string[]): Record<string, unknown> {
  if (!isPlainObject(v)) fail(field, 'must be an object');
  for (const k of Object.keys(v)) if (!keys.includes(k)) fail(`${field}.${k}`, 'unknown field');
  return v;
}

/**
 * A validated deep copy of a preset with overrides applied. No input means `guarded`.
 * An object input starts from `input.profile` (default `guarded`); nested objects merge
 * one level deep, arrays replace. Unknown fields and bad values throw `E_BAD_ARGS`.
 */
export function resolvePolicy(input?: PolicyInput): Policy {
  if (input === undefined) return clonePolicy(POLICY_PRESETS.guarded);
  if (typeof input === 'string') {
    if (!PROFILES.includes(input)) fail('profile', 'unknown profile');
    return clonePolicy(POLICY_PRESETS[input]);
  }
  if (!isPlainObject(input)) fail('profile', 'policy must be a profile name or an object');
  const o = input as Record<string, unknown>;
  for (const k of Object.keys(o)) if (!TOP_KEYS.includes(k)) fail(k, 'unknown field');

  const profile = o.profile === undefined ? 'guarded' : (o.profile as PolicyProfile);
  if (!PROFILES.includes(profile)) fail('profile', 'unknown profile');
  const p = clonePolicy(POLICY_PRESETS[profile]);

  if (o.scopes !== undefined) {
    if (!Array.isArray(o.scopes) || !o.scopes.every((s) => SCOPES.includes(s as Scope))) fail('scopes', 'must list known scopes');
    p.scopes = capScopes(o.scopes as Scope[]);
  }
  if (o.attach !== undefined) p.attach = decision(o.attach, 'attach');
  if (o.risk !== undefined) {
    const r = subObject(o.risk, 'risk', RISKS);
    for (const k of Object.keys(r)) if (r[k] !== undefined) p.risk[k as Risk] = decision(r[k], `risk.${k}`);
  }
  if (o.actions !== undefined) {
    if (!isPlainObject(o.actions)) fail('actions', 'must be an object');
    const a = o.actions;
    for (const k of Object.keys(a)) {
      // NAME_PATTERN never admits __proto__; `constructor` is stored as an own key and read with hasOwn.
      if (k.length > 66 || (!NAME_PATTERN.test(k) && !PREFIX_PATTERN.test(k))) fail(`actions[${JSON.stringify(k.slice(0, 64))}]`, 'must be an action name or a prefix ending in .*');
      Object.defineProperty(p.actions, k, { value: decision(a[k], `actions.${k}`), enumerable: true, writable: true, configurable: true });
    }
  }
  if (o.exposure !== undefined) {
    if (!EXPOSURES.includes(o.exposure as Exposure)) fail('exposure', 'must be auto, annotated or none');
    p.exposure = o.exposure as Exposure;
  }
  if (o.privateInput !== undefined) p.privateInput = bool(o.privateInput, 'privateInput');
  if (o.coordinates !== undefined) p.coordinates = bool(o.coordinates, 'coordinates');
  if (o.framed !== undefined) p.framed = bool(o.framed, 'framed');
  if (o.nav !== undefined) {
    if (!Array.isArray(o.nav) || !o.nav.every((x) => typeof x === 'string' && x.startsWith('/') && !x.startsWith('//'))) fail('nav', 'must be path prefixes starting with /');
    p.nav = [...(o.nav as string[])];
  }
  if (o.rates !== undefined) {
    const r = subObject(o.rates, 'rates', SCOPES);
    for (const k of Object.keys(r)) if (r[k] !== undefined) p.rates[k as Scope] = nonNeg(r[k], `rates.${k}`);
  }
  if (o.pointerRate !== undefined) p.pointerRate = nonNeg(o.pointerRate, 'pointerRate');
  if (o.ttlMs !== undefined) p.ttlMs = positive(o.ttlMs, 'ttlMs');
  if (o.idleMs !== undefined) p.idleMs = positive(o.idleMs, 'idleMs');
  if (o.human !== undefined) {
    const h = subObject(o.human, 'human', ['yieldMs', 'pause', 'stop']);
    if (h.yieldMs !== undefined) p.human.yieldMs = nonNeg(h.yieldMs, 'human.yieldMs');
    if (h.pause !== undefined) p.human.pause = bool(h.pause, 'human.pause');
    if (h.stop !== undefined) p.human.stop = bool(h.stop, 'human.stop');
  }
  if (o.consent !== undefined) {
    const c = subObject(o.consent, 'consent', ['timeoutMs', 'remember']);
    if (c.timeoutMs !== undefined) p.consent.timeoutMs = positive(c.timeoutMs, 'consent.timeoutMs');
    if (c.remember !== undefined) {
      if (c.remember !== 'never' && c.remember !== 'session') fail('consent.remember', 'must be never or session');
      p.consent.remember = c.remember;
    }
  }
  return p;
}

/** Strictness order: allow < confirm < deny. Anything unrecognised counts as deny. */
function rank(d: Decision): number {
  const i = DECISIONS.indexOf(d);
  return i < 0 ? 2 : i;
}

export function stricter(a: Decision, b: Decision): Decision {
  return DECISIONS[Math.max(rank(a), rank(b))]!;
}

/** Override by exact name, then by the longest matching `prefix.*`, then by risk tier. Fails closed to `deny`. */
export function decideAction(policy: Policy, action: { name: string; risk: Risk }): Decision {
  const overrides = policy.actions;
  if (hasOwn(overrides, action.name)) return DECISIONS[rank(overrides[action.name]!)]!;
  let best: string | undefined;
  for (const key of Object.keys(overrides)) {
    if (!key.endsWith('.*')) continue;
    const prefix = key.slice(0, -1); // keeps the dot: "cart."
    if (action.name.startsWith(prefix) && (best === undefined || key.length > best.length)) best = key;
  }
  if (best !== undefined) return DECISIONS[rank(overrides[best]!)]!;
  return hasOwn(policy.risk, action.risk) ? DECISIONS[rank(policy.risk[action.risk])]! : 'deny';
}

/** Intersection of `requested` with every given cap, in canonical scope order. An undefined cap does not restrict. */
export function capScopes(requested: Scope[], ...caps: (Scope[] | undefined)[]): Scope[] {
  return SCOPES.filter((s) => requested.includes(s) && caps.every((c) => c === undefined || c.includes(s)));
}

export function methodScope(m: string): Scope | undefined {
  return hasOwn(METHOD_SCOPE, m) ? METHOD_SCOPE[m] : undefined;
}

function pathUnder(path: string, prefix: string): boolean {
  if (prefix.endsWith('/')) return path.startsWith(prefix);
  return path === prefix || path.startsWith(`${prefix}/`);
}

/**
 * May `nav.go` open `url` from a page at `pageUrl`. The URL is resolved against the page
 * and must be `http:`/`https:`, same-origin, without credentials, and its normalised path
 * must sit under one of `policy.nav` (`/shop` covers `/shop` and `/shop/x`, not `/shopping`).
 * Paths carrying encoded dots, slashes or backslashes are refused.
 */
export function navAllowed(policy: Policy, url: string, pageUrl: string): boolean {
  if (!Array.isArray(policy.nav) || policy.nav.length === 0) return false;
  if (typeof url !== 'string' || typeof pageUrl !== 'string') return false;
  let page: URL;
  let target: URL;
  try {
    page = new URL(pageUrl);
    target = new URL(url, page);
  } catch {
    return false;
  }
  const web = (u: URL) => u.protocol === 'http:' || u.protocol === 'https:';
  if (!web(page) || !web(target)) return false;
  if (target.origin !== page.origin) return false;
  if (target.username || target.password) return false;
  const path = target.pathname;
  if (/%(2e|2f|5c)/i.test(path)) return false;
  return policy.nav.some((prefix) => typeof prefix === 'string' && prefix.startsWith('/') && pathUnder(path, prefix));
}

/** Serialised origin of `s`, or null when `s` is not a bare origin (path, query, credentials or opaque). */
function bareOrigin(s: string, allowSlash: boolean): string | null {
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (u.origin === 'null' || u.username || u.password || u.search || u.hash) return null;
  if (u.pathname !== '/' && u.pathname !== '') return null;
  if (!allowSlash && s.endsWith('/')) return null;
  return u.origin;
}

const PORT_WILDCARD = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/(\[[0-9a-fA-F:.]+\]|[^/:@\[\]]+):\*$/;

/**
 * Does `origin` match one of `patterns`: an exact origin, `scheme://host:*` for any
 * port of that host, or `*`. `*` does not match the opaque origin `null`; only the
 * literal pattern `null` does.
 */
export function originAllowed(origin: string, patterns: string[]): boolean {
  if (typeof origin !== 'string' || !Array.isArray(patterns)) return false;
  if (origin === 'null') return patterns.includes('null');
  const o = bareOrigin(origin, false);
  if (o === null) return false;
  const u = new URL(o);
  for (const p of patterns) {
    if (typeof p !== 'string') continue;
    if (p === '*') return true;
    const m = PORT_WILDCARD.exec(p);
    if (m) {
      let host: URL;
      try {
        host = new URL(`${m[1]}://${m[2]}`);
      } catch {
        continue;
      }
      if (host.protocol === u.protocol && host.hostname === u.hostname) return true;
      continue;
    }
    const exact = bareOrigin(p, true);
    if (exact !== null && exact === o) return true;
  }
  return false;
}
