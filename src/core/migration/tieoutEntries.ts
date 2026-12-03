/**
 * Critic B1, round 2 (02.12.2026): THE ENTRIES A SUB-LEDGER STEP TIED OUT AGAINST, recorded, never guessed.
 *
 * A migrated stock or asset opening posts nothing. Its commit re-reads the J06 / H07 reconciliation inside
 * its own transaction and refuses unless the sub-ledger equals the GL balance of the control accounts at the
 * Stichtag, to the Rappen. That balance is the sum of EVERY posted entry with a line on those accounts dated
 * on or before the Stichtag: an A04 opening of any year, a manual `post_entry`, an H02 acquisition, a
 * reversal. The first two rounds inferred which entry the register "stood on" (the asset's pointer, then the
 * newest live A04 opening by date) and both were dodged (R7: the lines sat in an older A04; R8: no A04 at
 * all). So the commit RECORDS that exact set in the same transaction (`recordTieoutEntries`), and A02's
 * `reverse` refuses every recorded entry `owned_by migration_rollback_step` for EVERY caller while the step
 * stands, whatever the entry's source. The step's rollback releases its set (`releaseTieoutEntries`), after
 * which the entries are reversible again.
 *
 * ONE CHOKEPOINT (critic round 3, item 2): the hold is checked where every reversal passes, the
 * `reversesEntryId` validation of A02's `postEntry` (`tieoutHoldRefusal`), so a composite that posts its own
 * mirror through `postEntryInternalChecked` (the landed-cost reversal) is refused exactly like `reverse`.
 *
 * D172 (critic round 3, item 3): warn, don't block. A PERSON may reverse one held entry on `reverse_entry`
 * with a required `overrideReason`; that releases the entry's rows (`releaseTieoutHoldFor`, the reason and the
 * person on the row) and the act is audited. An agent seat is refused. The reconciliation then shows the
 * difference: J06 / H07 read the GL as it is.
 *
 * This module imports no poster and nothing from A02, so `ledger/postEntry.ts` and `ledger/reverseEntry.ts`
 * read it without an import cycle. §H-TENANT on every query.
 */

import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Err } from '../result.js';

/** The owner token a recorded entry carries (the verb whose rollback releases it). */
export const MIGRATION_ROLLBACK_OWNER = 'migration_rollback_step';

/**
 * Record the posted entries with a line on `accountIds` dated on or before `asOf` against `stepId`: the
 * entries whose sum the tie-out just matched. Runs inside the commit's transaction, after that re-read.
 * Returns how many it recorded.
 */
export function recordTieoutEntries(ctx: WorkspaceContext, stepId: string, accountIds: readonly string[], asOf: string): number {
  const ids = [...new Set(accountIds)];
  if (ids.length === 0) return 0;
  const entries = ctx.store.db
    .prepare(
      `SELECT DISTINCT e.id FROM journal_entry e JOIN journal_line l ON l.entry_id = e.id
        WHERE e.workspace_id = ? AND e.status = 'posted' AND e.date <= ?
          AND l.account_id IN (${ids.map(() => '?').join(', ')})
        ORDER BY e.id`,
    )
    .all(ctx.workspaceId, asOf, ...ids) as Array<{ id: string }>;
  const insert = ctx.store.db.prepare(
    'INSERT INTO migration_tieout_entry (id, workspace_id, step_id, entry_id, recorded_at, released_at) VALUES (?, ?, ?, ?, ?, NULL)',
  );
  const now = ctx.clock.now();
  for (const e of entries) insert.run(ctx.ids.next('migtie'), ctx.workspaceId, stepId, e.id, now);
  return entries.length;
}

/** Release a step's recorded set (its rollback). Returns how many rows it released. */
export function releaseTieoutEntries(ctx: WorkspaceContext, stepId: string): number {
  const res = ctx.store.db
    .prepare('UPDATE migration_tieout_entry SET released_at = ? WHERE workspace_id = ? AND step_id = ? AND released_at IS NULL')
    .run(ctx.clock.now(), ctx.workspaceId, stepId);
  return Number(res.changes);
}

/** The steps whose standing recorded set holds `entryId`, sorted; empty when none does. */
export function tieoutHoldersOf(ctx: WorkspaceContext, entryId: string): string[] {
  const rows = ctx.store.db
    .prepare('SELECT DISTINCT step_id FROM migration_tieout_entry WHERE workspace_id = ? AND entry_id = ? AND released_at IS NULL ORDER BY step_id')
    .all(ctx.workspaceId, entryId) as Array<{ step_id: string }>;
  return rows.map((r) => r.step_id);
}

/** The per-call override field a person passes to reverse a held entry (D172). */
export const TIEOUT_OVERRIDE_FIELD = 'overrideReason';

/**
 * The refusal for reversing `entryId` while a step's recorded set holds it, or undefined when nothing does.
 * Called from the `reversesEntryId` check in `postEntry` (every reversal passes it) and from `reverse`.
 */
export function tieoutHoldRefusal(ctx: WorkspaceContext, entryId: string, source?: string): Err | undefined {
  const stepIds = tieoutHoldersOf(ctx, entryId);
  if (stepIds.length === 0) return undefined;
  // The classes of the holding steps (inventory, fixed_assets), so a surface can name the step in words.
  const dataClasses = (
    ctx.store.db
      .prepare(`SELECT DISTINCT data_class FROM migration_step WHERE workspace_id = ? AND id IN (${stepIds.map(() => '?').join(', ')}) ORDER BY data_class`)
      .all(ctx.workspaceId, ...stepIds) as Array<{ data_class: string }>
  ).map((r) => r.data_class);
  return err('owned_by', {
    verb: MIGRATION_ROLLBACK_OWNER,
    stepIds,
    dataClasses,
    entryId,
    ownedEntryId: entryId,
    ...(source !== undefined ? { source, ownedSource: source } : {}),
    override: TIEOUT_OVERRIDE_FIELD,
    reason:
      'a data migration step tied its stock or asset register out against this entry: roll that step back under migration_rollback_step, or, as a person, reverse it on reverse_entry with overrideReason (audited; the reconciliation then shows the difference)',
  }) as Err;
}

/**
 * Release the hold on ONE entry for every step that holds it: a person's audited override (D172). Writes who
 * and why onto the rows. Returns the step ids it released. Runs inside the reversal's transaction.
 */
export function releaseTieoutHoldFor(ctx: WorkspaceContext, entryId: string, reason: string): string[] {
  const stepIds = tieoutHoldersOf(ctx, entryId);
  if (stepIds.length === 0) return [];
  ctx.store.db
    .prepare(
      'UPDATE migration_tieout_entry SET released_at = ?, released_by = ?, release_reason = ? WHERE workspace_id = ? AND entry_id = ? AND released_at IS NULL',
    )
    .run(ctx.clock.now(), ctx.actor, reason, ctx.workspaceId, entryId);
  return stepIds;
}
