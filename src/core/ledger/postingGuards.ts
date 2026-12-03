/**
 * D243 R02 (ka-close-day): THE POSTING GUARD SEAM. A module that owns a reason to refuse a posting on some of its
 * own accounts (today: a closed Kassentag, `src/core/cash/count/close.ts`) REGISTERS a guard here, and
 * `previewPostingLines` asks every registered guard once, after the lines are validated and before the period check.
 * A02 knows nothing about cash: the rule lives with its owner, and this file is the one door.
 *
 * A guard is a READ: it gets the posting's date, source and prepared lines, answers a refusal (`Err`) or
 * `undefined`, and never writes. It must be tenant-scoped (§H-TENANT: `ctx.workspaceId` on every query) and cheap
 * when it has nothing to say (it runs on every posting). Registration is idempotent by name, so a module loaded
 * twice registers once. A guard that throws is a defect: the throw propagates and the post is refused by the
 * registry's throw guard rather than booked past a broken check.
 */
import type { WorkspaceContext } from '../context.js';
import type { Err } from '../result.js';

export interface PostingGuardInput {
  readonly date: string;
  readonly source: string;
  readonly reversesEntryId?: string | undefined;
  /** The prepared lines: account and, in transaction-currency minor units, debit and credit (D243 R01 reads them). */
  readonly lines: readonly { readonly account: string; readonly debit?: number; readonly credit?: number }[];
}

export type PostingGuard = (ctx: WorkspaceContext, input: PostingGuardInput) => Err | undefined;

const GUARDS = new Map<string, PostingGuard>();

/** Register (or replace) the guard named `name`. */
export function registerPostingGuard(name: string, guard: PostingGuard): void {
  GUARDS.set(name, guard);
}

/** The registered guard names, in registration order (for tests and diagnostics). */
export function postingGuardNames(): readonly string[] {
  return [...GUARDS.keys()];
}

/** The first refusal of any registered guard, or undefined. */
export function checkPostingGuards(ctx: WorkspaceContext, input: PostingGuardInput): Err | undefined {
  for (const guard of GUARDS.values()) {
    const refused = guard(ctx, input);
    if (refused !== undefined) return refused;
  }
  return undefined;
}
