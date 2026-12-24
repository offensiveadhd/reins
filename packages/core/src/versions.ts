/**
 * Protocol versions (SPEC section 16): which one a link speaks, and what an implementation of
 * a later version leaves out on a link that speaks an earlier one.
 *
 * One rule covers every case: **on a link that negotiated 0.1, both ends keep to 0.1.** An
 * implementation of 0.2 sends nothing there that 0.1 does not have, and takes nothing of it
 * from the peer. A 0.1 receiver ignores unknown fields and unknown event topics, but not an
 * unknown `kind` on a topic it knows, nor a scope or a method it never heard of: so the
 * tables below say what 0.1 has, and everything else stays off such a link. Whatever a later
 * version adds is left out the same way, without a change here.
 */
import { ReinsError, SUPPORTED_VERSIONS } from './protocol.js';
import type { ActionDef, Manifest } from './protocol.js';
import { hasOwn, isPlainObject } from './util.js';

/**
 * The version a peer picks from the list in `challenge.v`: the first one in the hub's list
 * that the peer speaks. The hub lists newest first, so two ends that both speak 0.2 speak
 * 0.2. Undefined when they have none in common (`E_VERSION`).
 */
export function pickVersion(offered: unknown, mine: readonly string[] = SUPPORTED_VERSIONS): string | undefined {
  if (!Array.isArray(offered)) return undefined;
  return offered.find((v): v is string => typeof v === 'string' && mine.includes(v));
}

/** `major.minor` as two numbers, or undefined for anything else. */
function parts(v: unknown): [number, number] | undefined {
  const m = typeof v === 'string' ? /^(\d{1,4})\.(\d{1,4})$/.exec(v) : null;
  return m ? [Number(m[1]), Number(m[2])] : undefined;
}

/** Is version `v` the version `min` or a later one. False for a text that is no version. */
export function versionAtLeast(v: unknown, min: string): boolean {
  const a = parts(v);
  const b = parts(min);
  if (!a || !b) return false;
  return a[0] > b[0] || (a[0] === b[0] && a[1] >= b[1]);
}

/** The link negotiated a version before 0.2: what the tables below hold is all it has. */
export function speaks01(v: unknown): boolean {
  return !versionAtLeast(v, '0.2');
}

/**
 * What protocol 0.1 has, where 0.2 has more. `events` gives, for each topic of 0.1, the
 * kinds its events carry, or null for a topic whose events have no kind.
 */
export const V01: {
  readonly scopes: readonly string[];
  /** Methods an agent may call. */
  readonly methods: readonly string[];
  /** Requests a hub sends a surface besides the forwarded ones. */
  readonly surfaceMethods: readonly string[];
  readonly events: Readonly<Record<string, readonly string[] | null>>;
  /** The params of the hub's `attach` request to a surface, and the fields of its answer. */
  readonly attachParams: readonly string[];
  readonly attachAnswer: readonly string[];
  /** The fields of the answer an agent gets to `surface.attach`. */
  readonly attachResult: readonly string[];
  /** The fields of an action in a manifest. */
  readonly actionFields: readonly string[];
  /** The error codes. */
  readonly errors: readonly string[];
} = Object.freeze({
  scopes: Object.freeze(['observe', 'act', 'ui', 'cursor', 'show', 'nav']),
  methods: Object.freeze([
    'hub.info',
    'surfaces.list',
    'surface.attach',
    'surface.detach',
    'stream.open',
    'stream.close',
    'observe',
    'read',
    'state.get',
    'sub',
    'unsub',
    'act',
    'ui.click',
    'ui.type',
    'ui.select',
    'ui.scroll',
    'ui.key',
    'cursor.move',
    'cursor.set',
    'show.toast',
    'show.highlight',
    'show.view',
    'show.clear',
    'nav.go',
  ]),
  surfaceMethods: Object.freeze(['attach', 'detach', 'stream.open', 'stream.close']),
  events: Object.freeze({
    ui: null,
    state: null,
    nav: null,
    user: Object.freeze(['override', 'pause', 'resume']),
    grant: Object.freeze(['revoked', 'expired']),
    surface: Object.freeze(['added', 'gone', 'changed']),
  }),
  attachParams: Object.freeze(['agent', 'scopes', 'reason']),
  attachAnswer: Object.freeze(['scopes', 'ttlMs']),
  attachResult: Object.freeze(['grant', 'surface', 'manifest']),
  actionFields: Object.freeze(['name', 'description', 'params', 'risk', 'returns']),
  errors: Object.freeze([
    'E_BAD_FRAME',
    'E_VERSION',
    'E_AUTH',
    'E_ORIGIN',
    'E_TOO_LARGE',
    'E_UNKNOWN_METHOD',
    'E_BAD_ARGS',
    'E_NO_SURFACE',
    'E_NOT_ATTACHED',
    'E_SCOPE',
    'E_DENIED',
    'E_CONSENT',
    'E_PAUSED',
    'E_RATE',
    'E_NO_TARGET',
    'E_TIMEOUT',
    'E_GONE',
    'E_BUSY',
    'E_INTERNAL',
  ]),
});

/** The scopes of `list` that a link of version `v` has: on 0.1, without `chat`. Order is kept. */
export function scopesIn<T extends string>(v: unknown, list: readonly T[]): T[] {
  return speaks01(v) ? list.filter((s) => V01.scopes.includes(s)) : [...list];
}

/** May an agent call method `m` on a link of version `v`: on 0.1, only what 0.1 has. */
export function methodIn(v: unknown, m: string): boolean {
  return !speaks01(v) || V01.methods.includes(m);
}

/**
 * Does an event with this topic and payload exist on a link of version `v`. On 0.1: only the
 * topics of 0.1, and on `user`, `grant` and `surface` only the kinds 0.1 has. An end that
 * speaks 0.2 neither sends another event on such a link nor acts on one that arrives.
 */
export function eventIn(v: unknown, topic: string, d: unknown): boolean {
  if (!speaks01(v)) return true;
  if (!hasOwn(V01.events, topic)) return false;
  const kinds = V01.events[topic];
  if (kinds === null || kinds === undefined) return true;
  const kind = isPlainObject(d) ? d.kind : undefined;
  return typeof kind === 'string' && kinds.includes(kind);
}

/**
 * The error a peer on a link of version `v` is sent for `e`. On 0.1 a code that 0.1 has goes
 * as it is, with its `data`. `E_WAITING` goes as `E_CONSENT`, which is how the same request
 * ended before a request could wait: nobody said yes, and nothing ran. Its `data` (the
 * ticket) is left out, for 0.1 has no use for it. Any other code 0.1 does not have goes as
 * `E_INTERNAL`, which is how a 0.1 receiver reads a code it does not know.
 */
export function errorIn(v: unknown, e: ReinsError): ReinsError {
  if (!speaks01(v) || V01.errors.includes(e.code)) return e;
  if (e.code === 'E_WAITING') return new ReinsError('E_CONSENT', 'the user did not answer');
  return new ReinsError('E_INTERNAL', e.message);
}

/**
 * The manifest as a link of version `v` has it: on 0.1, its actions without the fields 0.1
 * does not have. The same object where nothing has to go.
 */
export function manifestIn(v: unknown, m: Manifest): Manifest {
  if (!speaks01(v) || !Array.isArray(m?.actions)) return m;
  const extra = (a: unknown): boolean => isPlainObject(a) && Object.keys(a).some((k) => !V01.actionFields.includes(k));
  if (!m.actions.some(extra)) return m;
  return { ...m, actions: m.actions.map((a) => (extra(a) ? (fieldsIn(a as unknown as Record<string, unknown>, V01.actionFields) as unknown as ActionDef) : a)) };
}

/** `o` with only the fields named in `keep`: what a link of an earlier version is sent of an object. */
export function fieldsIn(o: Record<string, unknown>, keep: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of keep) if (hasOwn(o, k) && o[k] !== undefined) out[k] = o[k];
  return out;
}
