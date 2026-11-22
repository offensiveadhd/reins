/**
 * Requests that wait for the person (SPEC 6): what the SDK keeps of them, and how a request
 * that got `E_WAITING` is carried through to its result or to a clear error.
 *
 * The person answers in the page's window, at their own pace. The surface then reports
 * `evt user {kind:"answer"}` for the ticket, and an allowed request is repeated once with it.
 * The SDK keeps each ticket with the request it stands for, so that the same request made
 * again is the repeat, and waits for the answer no longer than the request stays in the list.
 */
import { DEFAULT_WAIT_CAP_MS, ReinsError, WaitingError, asWaiting, canonicalJson } from '@reins/core';
import type { Answer, AnswerEvent } from '@reins/core';
import { unref } from './emitter.js';

/** A request of this agent that waits for the person, as the SDK knows it. */
export interface WaitingRequest {
  /** The ticket the surface gave it. */
  readonly ticket: string;
  /** The action name of an `act` request; absent for an attach request. */
  readonly action?: string;
  /** When, by the clock, the request leaves the list (epoch milliseconds). */
  readonly until: number;
  /** The person's answer, once it came. An allowed request runs when it is repeated. */
  readonly answer?: Answer;
}

/** How long to wait for the person's answer when a request waits (SPEC 6). */
export interface WaitOptions {
  /**
   * `true` (the default): wait for the person's answer up to `DEFAULT_WAIT_CAP_MS` (ten
   * minutes), or as long as the request stays in the list if that is shorter, then run it if
   * they allowed it, and throw the `WaitingError` with the time it has left if not. A number:
   * wait at most that many milliseconds instead, more than the default if you like. `false`:
   * throw it at once.
   */
  wait?: boolean | number;
}

interface Rec {
  ticket: string;
  action?: string;
  /** What the request was, in canonical JSON: the same request again is the repeat. */
  key: string;
  until: number;
  answer?: Answer;
  wakers: Set<() => void>;
}

/** A little past the time the surface gave: an answer sent at the last moment still arrives. */
const SLACK_MS = 1000;
const MAX_TIMER_MS = 2_147_483_647;

/** The requests of one surface (for `act`) or of one client toward one surface (for attach) that wait. */
export class Waits {
  #recs = new Map<string, Rec>();

  /** What waits now, oldest first; lapsed entries are gone. */
  list(): WaitingRequest[] {
    this.#prune();
    return [...this.#recs.values()].map(({ ticket, action, until, answer }) => ({ ticket, until, ...(action !== undefined && { action }), ...(answer !== undefined && { answer }) }));
  }

  /** The person answered (`evt user {kind:"answer"}`): kept with the request, and whoever waits for it is woken. */
  answer(ev: AnswerEvent): Rec | undefined {
    const r = this.#recs.get(ev.tk);
    if (!r) return undefined;
    r.answer = ev.answer;
    for (const wake of [...r.wakers]) wake();
    return r;
  }

  /** Forget everything, and wake whoever waits: the grant ended, or the connection did. */
  clear(): void {
    for (const r of this.#recs.values()) for (const wake of [...r.wakers]) wake();
    this.#recs.clear();
  }

  /**
   * Make `send` with the care a request that may wait needs. `send(tk)` sends the request,
   * with the ticket when there is one. `key` says which request this is.
   */
  async request<R>(key: string, action: string | undefined, send: (tk?: string) => Promise<R>, opts: WaitOptions, gone: () => string | undefined): Promise<R> {
    this.#prune();
    // The same request was allowed earlier: this is the repeat the person is waiting for.
    let tk = [...this.#recs.values()].find((r) => r.key === key && r.answer === 'allow')?.ticket;
    const cap = opts.wait === undefined || opts.wait === true ? DEFAULT_WAIT_CAP_MS : opts.wait === false ? 0 : Math.max(0, opts.wait);
    const started = Date.now();
    // A request is repeated with its ticket at most once per allowance; the loop ends with a result or an error.
    for (let round = 0; round < 4; round++) {
      let w: WaitingError;
      try {
        const r = await send(tk);
        if (tk !== undefined) this.#recs.delete(tk);
        return r;
      } catch (e) {
        if (tk !== undefined) this.#recs.delete(tk);
        const got = asWaiting(e, action);
        if (got === undefined) throw e;
        w = got;
      }
      const rec = this.#add(w, key);
      const left = cap - (Date.now() - started);
      if (left <= 0) throw w;
      const answer = await this.#waitFor(rec, left);
      const why = gone();
      if (why !== undefined) throw new ReinsError('E_NOT_ATTACHED', `the surface is not attached (${why})`);
      if (answer === undefined) {
        // No answer in the time given: still waiting, with the time it has left.
        if (this.#recs.get(rec.ticket) !== rec) throw new ReinsError('E_CONSENT', 'the request waited for the person and is no longer in the list');
        throw new WaitingError(w.message, { tk: rec.ticket, ms: Math.max(0, rec.until - Date.now()) }, action);
      }
      if (answer !== 'allow') {
        this.#recs.delete(rec.ticket);
        throw new ReinsError('E_CONSENT', answer === 'deny' ? 'the person declined' : 'the person did not answer in time');
      }
      tk = rec.ticket;
    }
    throw new ReinsError('E_CONSENT', 'the request waited for the person again and again');
  }

  #add(w: WaitingError, key: string): Rec {
    const had = this.#recs.get(w.ticket);
    const until = Date.now() + w.ms;
    if (had) {
      // The surface says it waits again: whatever answer was kept for the ticket is no longer one.
      had.until = until;
      had.key = key;
      delete had.answer;
      return had;
    }
    const rec: Rec = { ticket: w.ticket, key, until, wakers: new Set(), ...(w.action !== undefined && { action: w.action }) };
    this.#recs.set(w.ticket, rec);
    return rec;
  }

  /** Resolve with the answer, or with undefined after `ms`, when the request leaves the list, or when everything is cleared. */
  #waitFor(rec: Rec, ms: number): Promise<Answer | undefined> {
    if (rec.answer !== undefined) return Promise.resolve(rec.answer);
    const wait = Math.min(ms, Math.max(0, rec.until + SLACK_MS - Date.now()), MAX_TIMER_MS);
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        rec.wakers.delete(done);
        resolve(rec.answer);
      };
      const timer = unref(setTimeout(done, wait));
      rec.wakers.add(done);
    });
  }

  #prune(): void {
    const now = Date.now();
    for (const [tk, r] of this.#recs) if (r.until + SLACK_MS < now && r.wakers.size === 0) this.#recs.delete(tk);
  }
}

/** The key of an `act` request: the action with its arguments, `{}` for none, as canonical JSON. */
export function actKey(action: string, args: unknown): string {
  return canonicalJson({ a: action, args: args ?? {} });
}

/** The key of an attach request: the scopes asked for. */
export function attachKey(scopes: readonly string[]): string {
  return canonicalJson({ scopes: [...scopes] });
}
