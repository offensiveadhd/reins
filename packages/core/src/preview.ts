/**
 * What an action would change (SPEC section 9, `act.preview`, and section 12, "What the app
 * says it will do"): the one check of its shape and limits, for the surface that shows it
 * and for the agent that reads it off the wire.
 */
import { PREVIEW_MAX_CHANGES, PREVIEW_MAX_LABEL, PREVIEW_MAX_SUMMARY, PREVIEW_MAX_VALUE } from './protocol.js';
import type { Preview, PreviewChange } from './protocol.js';
import { hasOwn, isPlainObject } from './util.js';

/** `v` is a text of at most `max` code points. Counted no further than the limit, however long it is. */
function fits(v: unknown, max: number): v is string {
  if (typeof v !== 'string') return false;
  if (v.length <= max) return true;
  // A code point is at most two units long.
  return v.length <= max * 2 && Array.from(v).length <= max;
}

/** `o` has no other own fields than these. */
function only(o: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(o).every((k) => keys.includes(k));
}

/**
 * A preview rebuilt from its checked fields, or undefined when `v` is none: a text over its
 * limit, more changes than allowed, a label with nothing in it, or nothing said at all. A
 * field that is undefined counts as absent, and an empty list of changes as none, so that
 * two previews that say the same are the same as canonical JSON.
 *
 * `exact` also refuses a field nobody knows: from the app that is a mistake (a misspelt
 * `from` would leave the person with half a sentence). Off the wire it is a field of a later
 * version, and is dropped like every unknown field.
 */
export function checkPreview(v: unknown, exact = false): Preview | undefined {
  if (!isPlainObject(v) || (exact && !only(v, ['summary', 'changes']))) return undefined;
  const out: Preview = {};
  const summary = hasOwn(v, 'summary') ? v.summary : undefined;
  if (summary !== undefined) {
    if (!fits(summary, PREVIEW_MAX_SUMMARY) || summary.trim() === '') return undefined;
    out.summary = summary;
  }
  const list = hasOwn(v, 'changes') ? v.changes : undefined;
  if (list !== undefined) {
    if (!Array.isArray(list) || list.length > PREVIEW_MAX_CHANGES) return undefined;
    const changes: PreviewChange[] = [];
    for (let i = 0; i < list.length; i++) {
      const c: unknown = list[i];
      if (!isPlainObject(c) || (exact && !only(c, ['label', 'from', 'to']))) return undefined;
      const label = hasOwn(c, 'label') ? c.label : undefined;
      if (!fits(label, PREVIEW_MAX_LABEL) || label.trim() === '') return undefined;
      const change: PreviewChange = { label };
      for (const k of ['from', 'to'] as const) {
        const t = hasOwn(c, k) ? c[k] : undefined;
        if (t === undefined) continue;
        if (!fits(t, PREVIEW_MAX_VALUE)) return undefined;
        change[k] = t;
      }
      changes.push(change);
    }
    if (changes.length > 0) out.changes = changes;
  }
  return out.summary === undefined && out.changes === undefined ? undefined : out;
}
