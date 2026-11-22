/**
 * Requests that wait (SPEC 6, 8 and 12, protocol 0.2). An `act` or `attach` request that
 * needs the person's answer, and gets none in time or is put off with "Later", joins the
 * surface's waiting list and is answered `E_WAITING` with a ticket. The person answers in
 * the panel; the surface tells the agent with `evt user {kind:"answer"}`; an approved request
 * is repeated once with its ticket and runs without a prompt. The shapes and checks here are
 * shared by the hub, the agent SDK and the tools.
 */
import { ReinsError } from './protocol.js';
import { isPlainObject } from './util.js';

/** A ticket: 1 to 32 characters of `[A-Za-z0-9_-]`, made by the surface with at least 96 bits from a CSPRNG. */
export const TICKET_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;
export const TICKET_MAX_CHARS = 32;
/** A request waits at most this long: one day. A longer `ms` is not a time a person waits for. */
export const WAIT_MAX_MS = 86_400_000;
/** How long an agent waits for the person's answer when it was not told how long: ten minutes, however long the request stays in the list. */
export const DEFAULT_WAIT_CAP_MS = 600_000;

export function isTicket(v: unknown): v is string {
  return typeof v === 'string' && TICKET_PATTERN.test(v);
}

/** How the person answered a waiting request: in the panel, or not in time. */
export const ANSWERS = ['allow', 'deny', 'expired'] as const;
export type Answer = (typeof ANSWERS)[number];

/** The `data` of an `E_WAITING` error: the ticket and how long from now the request stays in the list. */
export interface WaitingData {
  tk: string;
  ms: number;
}

/** `d` as the data of an `E_WAITING` error, or undefined when it is not well formed. Only `tk` and `ms` are taken from it. */
export function waitingData(d: unknown): WaitingData | undefined {
  if (!isPlainObject(d) || !isTicket(d.tk)) return undefined;
  const ms = d.ms;
  if (typeof ms !== 'number' || !Number.isInteger(ms) || ms < 0 || ms > WAIT_MAX_MS) return undefined;
  return { tk: d.tk, ms };
}

/**
 * `E_WAITING` as an agent gets it: the request waits for the person's answer in the page's
 * window and nothing ran. `ticket` repeats the request once the person allowed it; `ms` is how
 * long from when the error was made the request stays in the list; `action` is the action
 * name for `act`, absent for an attach.
 */
export class WaitingError extends ReinsError {
  readonly ticket: string;
  readonly ms: number;
  readonly action?: string;
  constructor(msg: string, data: WaitingData, action?: string) {
    super('E_WAITING', msg, { tk: data.tk, ms: data.ms });
    this.name = 'WaitingError';
    this.ticket = data.tk;
    this.ms = data.ms;
    if (action !== undefined) this.action = action;
  }
}

/**
 * `e` as a `WaitingError`, when it is an `E_WAITING` error with well-formed data; undefined
 * for any other error. An `E_WAITING` without a usable ticket is no request that waits.
 */
export function asWaiting(e: unknown, action?: string): WaitingError | undefined {
  if (e instanceof WaitingError) return e;
  if (!(e instanceof ReinsError) || e.code !== 'E_WAITING') return undefined;
  const data = waitingData(e.data);
  return data === undefined ? undefined : new WaitingError(e.message, data, action);
}

/** `evt user {kind:"answer"}`: the person answered a waiting request, or it ran out of time. */
export interface AnswerEvent {
  kind: 'answer';
  tk: string;
  answer: Answer;
  /** The action name of an `act` request; absent for an attach request. */
  a?: string;
}

/** `d` as an answer event, built from its checked fields, or undefined when it is not one. */
export function answerEvent(d: unknown): AnswerEvent | undefined {
  if (!isPlainObject(d) || d.kind !== 'answer' || !isTicket(d.tk)) return undefined;
  const answer = ANSWERS.find((x) => x === d.answer);
  if (answer === undefined) return undefined;
  if (d.a !== undefined && (typeof d.a !== 'string' || d.a.length === 0 || d.a.length > 64)) return undefined;
  const out: AnswerEvent = { kind: 'answer', tk: d.tk, answer };
  if (typeof d.a === 'string') out.a = d.a;
  return out;
}

/** The time a request has left in the list, in whole seconds or minutes, for a sentence. */
export function waitWords(ms: number): string {
  if (ms < 1000) return 'less than a second';
  if (ms < 90_000) return `${Math.round(ms / 1000)} seconds`;
  if (ms < 5_400_000) {
    const min = Math.round(ms / 60_000);
    return min === 1 ? '1 minute' : `${min} minutes`;
  }
  const h = Math.round(ms / 3_600_000);
  return h === 1 ? '1 hour' : `${h} hours`;
}
