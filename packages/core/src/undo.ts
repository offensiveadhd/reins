/**
 * Undo (SPEC sections 9 and 12, protocol 0.2): what an agent is told of a call the person may
 * take back, and of one they did. The shapes and checks here are shared by the hub, the
 * agent SDK and the tools. There is no request in the protocol that undoes anything.
 */
import { UNDO_MAX_MS } from './protocol.js';
import type { UndoOffer } from './protocol.js';
import { isPlainObject } from './util.js';

/** The id of a call that may be undone: 1 to 32 characters of `[A-Za-z0-9_-]`, unique within the grant. */
const ID = /^[A-Za-z0-9_-]{1,32}$/;

/** `v` as the `undo` of an `act` result, rebuilt from its checked fields, or undefined when it is none. */
export function undoOffer(v: unknown): UndoOffer | undefined {
  if (!isPlainObject(v) || typeof v.id !== 'string' || !ID.test(v.id)) return undefined;
  const ms = v.ms;
  if (typeof ms !== 'number' || !Number.isInteger(ms) || ms < 0 || ms > UNDO_MAX_MS) return undefined;
  return { id: v.id, ms };
}

/** `evt user {kind:"undo"}`: the person took back what a call of the action `a` did, and the app says it is done. */
export interface UndoEvent {
  kind: 'undo';
  a: string;
  /** The `id` of the `undo` in the result of that call. */
  id: string;
}

/** `d` as an undo event, built from its checked fields, or undefined when it is not one. */
export function undoEvent(d: unknown): UndoEvent | undefined {
  if (!isPlainObject(d) || d.kind !== 'undo' || typeof d.id !== 'string' || !ID.test(d.id)) return undefined;
  if (typeof d.a !== 'string' || d.a.length === 0 || d.a.length > 64) return undefined;
  return { kind: 'undo', a: d.a, id: d.id };
}
