/**
 * D169 / D174: WHETHER A RUN'S MAHNGEBÜHR STANDS, AND WHO REVERSED IT. One source of truth.
 *
 * A leaf module (it imports the workspace context type only). The run engine (`./run.ts`: the fee reversal and a
 * send's lazy re-freeze of a fee a raw Storno reversed before D169), the read model (`./reads.ts`) and the content pin
 * of an agent proposal (`../agent/vorschlagPin.ts`, D252: a send that will re-issue its unsent letters pins the
 * re-issue rules) read the same three functions, so the pin can never decide "this send re-issues" differently from
 * the send itself (D252 critic F5).
 */

import type { WorkspaceContext } from '../context.js';

/**
 * D169: the chain of POSTED mirrors from a run's fee entry: F, its reversal R1, R1's reversal R2, and
 * so on. Before D169 the raw `reverse_entry` could reverse F (and a later raw call its mirror). An ODD
 * chain means the fee is gone and `last` is the mirror that took it out; an EVEN chain (0 included)
 * means it stands, and `last` is the newest link standing in F's direction. §H-TENANT on every hop;
 * the bound is a guard, the chain is short by construction (owned since D169, so it stops growing).
 */
export function feePostingChain(ctx: WorkspaceContext, feeEntryId: string): { links: number; last: string } {
  let last = feeEntryId;
  let links = 0;
  for (let hops = 0; hops < 16; hops += 1) {
    const next = ctx.store.db
      .prepare("SELECT id FROM journal_entry WHERE workspace_id = ? AND reverses_entry_id = ? AND status = 'posted' ORDER BY rowid LIMIT 1")
      .get(ctx.workspaceId, last) as { id: string } | undefined;
    if (next === undefined) break;
    last = next.id;
    links += 1;
  }
  return { links, last };
}

/** The mirror that took a run's fee out, or null while the fee stands (or none ever booked). D169. */
export function feeReversalOf(ctx: WorkspaceContext, run: { readonly fee_entry_id: string | null }): string | null {
  if (run.fee_entry_id === null) return null;
  const chain = feePostingChain(ctx, run.fee_entry_id);
  return chain.links % 2 === 1 ? chain.last : null;
}

/**
 * D254 critic r3: the mirror that had taken a run's fee out AS OF `asOf` (an ISO day), or null. The same chain as
 * `feeReversalOf`, walked only through links whose entry `date` is on or before `asOf`, so a letter that left before
 * the Storno was booked is judged on the fee as it then stood. §H-TENANT on every hop.
 */
export function feeReversalAsOf(ctx: WorkspaceContext, run: { readonly fee_entry_id: string | null }, asOf: string): string | null {
  if (run.fee_entry_id === null) return null;
  let last = run.fee_entry_id;
  let links = 0;
  for (let hops = 0; hops < 16; hops += 1) {
    const next = ctx.store.db
      .prepare("SELECT id, date FROM journal_entry WHERE workspace_id = ? AND reverses_entry_id = ? AND status = 'posted' ORDER BY rowid LIMIT 1")
      .get(ctx.workspaceId, last) as { id: string; date: string } | undefined;
    if (next === undefined || next.date.slice(0, 10) > asOf) break;
    last = next.id;
    links += 1;
  }
  return links % 2 === 1 ? last : null;
}

/**
 * The payments standing against a run's fees, oldest id first: while one stands, the fee entry cannot be reversed
 * (`dunning_fee_reverse`, and the send that takes a letter back). A reversed payment settles nothing. §H-TENANT on every
 * table of the join.
 */
export function feePaymentsOf(ctx: WorkspaceContext, runId: string): string[] {
  return (ctx.store.db
    .prepare(
      `SELECT DISTINCT p.id AS id
         FROM payment_allocation a
         JOIN payment p ON p.id = a.payment_id AND p.workspace_id = a.workspace_id
         JOIN dunning_item i ON i.id = a.target_id AND i.workspace_id = a.workspace_id
        WHERE a.workspace_id = ? AND a.target_kind = 'dunning_fee' AND i.run_id = ?
          AND p.reversal_entry_id IS NULL
        ORDER BY p.id`,
    )
    .all(ctx.workspaceId, runId) as { id: string }[]).map((r) => r.id);
}

/** D174: whether this run's fee was reversed by `dunning_fee_reverse` (not a legacy raw Storno). */
// Its `workspace_id` predicate is defence in depth: run ids are unique across books, so it is unobservable.
export function reversedByVerb(ctx: WorkspaceContext, runId: string): boolean {
  return (
    ctx.store.db
      .prepare(
        "SELECT 1 FROM audit_log WHERE workspace_id = ? AND entity_kind = 'dunning_run' AND entity_id = ? AND action = 'fee_reverse' LIMIT 1",
      )
      .get(ctx.workspaceId, runId) !== undefined
  );
}

/**
 * The client key `dunning_fee_reverse` reverses one link of a run's fee chain under: one mirror per run and link,
 * whatever key the caller used. Shared by the verb (which posts it) and `verbFeeMirrorDay` (which finds it again).
 */
export function verbFeeMirrorKey(runId: string, linkId: string): string {
  return JSON.stringify(['dunning_fee_reversal', runId, linkId]);
}

/**
 * D254 (coordinator call on critic r1, 08.12.2026): the DATE of the mirror `dunning_fee_reverse` posted for this run's
 * fee, or null when the verb never reversed it (a legacy raw Storno, or a fee that stands). Walks the posting chain
 * from the fee entry and stops at the link whose stored key is the verb's: A02's `reverseEntry` stores an owning
 * verb's reversal under `JSON.stringify([target, clientKey])` (`scopedKey`, no internal scope), so the identity is
 * exact and no other link of the chain can be taken for it. The entry is immutable, so the day it returns never moves.
 * §H-TENANT on every read; the bound is a guard.
 */
export function verbFeeMirrorDay(ctx: WorkspaceContext, runId: string): string | null {
  const run = ctx.store.db
    .prepare('SELECT fee_entry_id FROM dunning_run WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, runId) as { fee_entry_id: string | null } | undefined;
  if (run === undefined || run.fee_entry_id === null) return null;
  let last = run.fee_entry_id;
  for (let hops = 0; hops < 16; hops += 1) {
    const next = ctx.store.db
      .prepare("SELECT id, date, idempotency_key FROM journal_entry WHERE workspace_id = ? AND reverses_entry_id = ? AND status = 'posted' ORDER BY rowid LIMIT 1")
      .get(ctx.workspaceId, last) as { id: string; date: string; idempotency_key: string | null } | undefined;
    if (next === undefined) return null;
    if (next.idempotency_key === JSON.stringify([last, verbFeeMirrorKey(runId, last)])) return next.date.slice(0, 10);
    last = next.id;
  }
  return null;
}
