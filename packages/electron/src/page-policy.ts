/**
 * The policy of an adopted page, shared by the page side (page.ts, in the browser) and the
 * command that hosts a hub for it (run.ts, in Node). No imports but types, so that neither
 * side pulls in the other's code.
 */
import type { Level, PolicyInput, Scope } from '@reins/core';

export interface PagePolicyOptions {
  /** The levels the person may set in the panel beyond `strict` and `ask`, which are always there: `auto`, `bypass`. Default none. */
  levels?: Level[];
  /** The scopes an agent may be granted. Default: those of the `guarded` profile. */
  scopes?: Scope[];
}

/**
 * `guarded`, with the levels and scopes whoever adopted the app chose. A permission level
 * decides declared actions only (SPEC 12), and an adopted app declares none, so unless
 * told otherwise the panel offers no level that loosens anything: `strict` and `ask`.
 */
export function pagePolicy(o: PagePolicyOptions = {}): PolicyInput {
  return { profile: 'guarded', human: { levels: [...(o.levels ?? [])] }, ...(o.scopes !== undefined && { scopes: [...o.scopes] }) };
}
