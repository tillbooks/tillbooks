/**
 * Owner 02.12.2026 (G09 `fixed_assets`): the NON-POSTING H07 opening a Datenübernahme seats.
 *
 * WHY H07's OWN `assetOpeningBalance` IS NOT USED. It posts a balanced entry of its own (Dr cost,
 * Cr accumulated depreciation, Cr the offset). In a migration the cost and the accumulated depreciation
 * already arrive through A04's SINGLE opening entry (D86: a migrated record posts nothing), so a second
 * entry would double both control accounts. This seam writes the sub-ledger half ONLY: one
 * `asset_transaction` row of type `opening` whose `journal_entry_id` is the LIVE A04 opening entry that
 * carries the GL half. OP11 (H07's reconciliation) therefore holds by construction, the
 * `asset_transaction_one_opening` index still guards one baseline per asset, and depreciation resumes
 * after the Stichtag exactly as for an H07 opening (`openingResumeMonth` reads the row's date).
 *
 * The row names `source_document_type = 'migration_plan'`, which is how `asset_transaction_reverse`
 * recognises it and refuses (`migrated_opening`): it posted nothing, and mirroring the entry it names
 * would take back the whole opening balance. Its undo is the migration step's rollback, which writes the
 * compensating row below (posting nothing either) and closes the asset (the D170 baseline rule).
 *
 * Neither function asserts a capability or memoises: both run INSIDE `migration_commit_step` /
 * `migration_rollback_step`, whose six-leg gate (commit_migration, the approval bound to the check hash,
 * the backup) is the authorisation, and whose own idempotency scope replays them. §H-TENANT on every
 * read and write; append-only by the table's own triggers.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';

/** The `source_document_type` a migrated opening carries. */
export const MIGRATED_OPENING_SOURCE = 'migration_plan';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export interface AssetMigratedOpeningInput {
  assetId: string;
  /** The Übernahmestichtag. */
  date: string;
  costRappen: number;
  accumulatedDeprRappen: number;
  /** The live A04 opening entry that carries the cost and the accumulated depreciation. */
  openingEntryId: string;
  planId: string;
  description: string;
  idempotencyKey: string;
}

/** Seat the sub-ledger half of a migrated asset. Writes; posts nothing. */
export function assetMigratedOpening(ctx: WorkspaceContext, input: AssetMigratedOpeningInput): Result {
  if (!ISO_DATE.test(input.date)) return err('invalid_input', { field: 'date' });
  const cost = input.costRappen;
  const accum = input.accumulatedDeprRappen;
  if (!Number.isSafeInteger(cost) || cost <= 0) return err('invalid_input', { field: 'costRappen' });
  if (!Number.isSafeInteger(accum) || accum < 0 || accum > cost) {
    return err('invalid_input', { field: 'accumulatedDeprRappen', reason: 'must be an integer in 0..cost' });
  }
  const entry = ctx.store.db
    .prepare("SELECT id FROM journal_entry WHERE workspace_id = ? AND id = ? AND status = 'posted'")
    .get(ctx.workspaceId, input.openingEntryId) as { id: string } | undefined;
  if (entry === undefined) return err('needs_opening_balance', { openingEntryId: input.openingEntryId });

  const now = ctx.clock.now();
  const nbv = cost - accum;
  // The same guarded draft-to-active move as H07's opening: zero rows means the asset is no longer a
  // draft baseline candidate, and nothing below is written.
  const moved = ctx.store.db
    .prepare(
      `UPDATE asset SET status = 'active', life_started_on = CASE WHEN acquisition_date < ? THEN acquisition_date ELSE NULL END,
              acquisition_date = ?, acquisition_cost_rappen = ?,
              accumulated_depr_rappen = ?, net_book_value_rappen = ?, updated_at = ?
         WHERE workspace_id = ? AND id = ? AND status = 'draft'`,
    )
    .run(input.date, input.date, cost, accum, nbv, now, ctx.workspaceId, input.assetId);
  if (Number(moved.changes) !== 1) return err('already_opened', { assetId: input.assetId });

  const txnId = ctx.ids.next('atxn');
  ctx.store.db
    .prepare(
      `INSERT INTO asset_transaction (
         id, workspace_id, asset_id, type, date, delta_cost_rappen, delta_accum_depr_rappen,
         proceeds_rappen, gain_loss_rappen, journal_entry_id, source_document_type,
         source_document_id, description, created_at, created_by, idempotency_key
       ) VALUES (?, ?, ?, 'opening', ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(txnId, ctx.workspaceId, input.assetId, input.date, cost, accum, entry.id, MIGRATED_OPENING_SOURCE, input.planId, input.description, now, ctx.actor, input.idempotencyKey);
  ctx.audit.record({ entityKind: 'asset_transaction', entityId: txnId, action: 'post', actor: ctx.actor, at: now });
  return ok({ assetId: input.assetId, transactionId: txnId, openingEntryId: entry.id });
}

/** A standing (not compensated) migrated opening, as the classifier and the rollback read it. */
export interface MigratedOpeningRow {
  transactionId: string;
  assetId: string;
  assetNumber: string;
  date: string;
  costRappen: number;
  accumulatedDeprRappen: number;
  planId: string;
}

/** Every standing migrated opening in this workspace, optionally of one plan. §H-TENANT. */
export function standingMigratedOpenings(ctx: WorkspaceContext, planId?: string): MigratedOpeningRow[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT t.id, t.asset_id, a.number, t.date, t.delta_cost_rappen, t.delta_accum_depr_rappen, t.source_document_id
         FROM asset_transaction t JOIN asset a ON a.workspace_id = t.workspace_id AND a.id = t.asset_id
        WHERE t.workspace_id = ? AND t.type = 'opening' AND t.source_document_type = ?
          AND (? IS NULL OR t.source_document_id = ?)
          AND NOT EXISTS (SELECT 1 FROM asset_transaction r WHERE r.workspace_id = t.workspace_id
                            AND r.source_document_type = 'asset_transaction' AND r.source_document_id = t.id)
        ORDER BY a.number`,
    )
    .all(ctx.workspaceId, MIGRATED_OPENING_SOURCE, planId ?? null, planId ?? null) as Array<{
    id: string;
    asset_id: string;
    number: string;
    date: string;
    delta_cost_rappen: number;
    delta_accum_depr_rappen: number;
    source_document_id: string;
  }>;
  return rows.map((r) => ({
    transactionId: r.id,
    assetId: r.asset_id,
    assetNumber: r.number,
    date: r.date,
    costRappen: r.delta_cost_rappen,
    accumulatedDeprRappen: r.delta_accum_depr_rappen,
    planId: r.source_document_id,
  }));
}

/**
 * Take one migrated opening back: a compensating `opening_reversal` row (negated deltas, the same entry
 * named, dated the opening's own date so the reconciliation at the Stichtag nets it) and the asset
 * closed, archived with NBV 0. Refused `asset_moved_since` while any other event stands on the asset
 * (a depreciation, a capitalisation, a disposal): undo those first. Posts nothing.
 */
export function reverseMigratedOpening(ctx: WorkspaceContext, opening: MigratedOpeningRow, reason: string): Result {
  const others = ctx.store.db
    .prepare('SELECT id, type FROM asset_transaction WHERE workspace_id = ? AND asset_id = ? AND id != ? LIMIT 1')
    .get(ctx.workspaceId, opening.assetId, opening.transactionId) as { id: string; type: string } | undefined;
  if (others !== undefined) {
    return err('asset_moved_since', { assetId: opening.assetId, assetNumber: opening.assetNumber, transactionId: others.id, type: others.type });
  }
  const entry = ctx.store.db
    .prepare('SELECT journal_entry_id FROM asset_transaction WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, opening.transactionId) as { journal_entry_id: string };
  const now = ctx.clock.now();
  const closed = ctx.store.db
    .prepare(
      `UPDATE asset SET status = 'archived', net_book_value_rappen = 0, updated_at = ?
        WHERE workspace_id = ? AND id = ? AND status IN ('active', 'fully_depreciated')`,
    )
    .run(now, ctx.workspaceId, opening.assetId);
  if (Number(closed.changes) !== 1) return err('asset_moved_since', { assetId: opening.assetId, assetNumber: opening.assetNumber, reason: 'status' });
  const txnId = ctx.ids.next('atxn');
  ctx.store.db
    .prepare(
      `INSERT INTO asset_transaction (
         id, workspace_id, asset_id, type, date, delta_cost_rappen, delta_accum_depr_rappen,
         proceeds_rappen, gain_loss_rappen, journal_entry_id, source_document_type,
         source_document_id, description, created_at, created_by, idempotency_key
       ) VALUES (?, ?, ?, 'opening_reversal', ?, ?, ?, NULL, NULL, ?, 'asset_transaction', ?, ?, ?, ?, ?)`,
    )
    .run(
      txnId,
      ctx.workspaceId,
      opening.assetId,
      opening.date,
      -opening.costRappen,
      -opening.accumulatedDeprRappen,
      entry.journal_entry_id,
      opening.transactionId,
      reason,
      now,
      ctx.actor,
      `${opening.transactionId}:reverse`,
    );
  ctx.audit.record({ entityKind: 'asset_transaction', entityId: txnId, action: 'post', actor: ctx.actor, at: now });
  return ok({ assetId: opening.assetId, reversalTransactionId: txnId });
}
