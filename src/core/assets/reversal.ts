/**
 * D170, the asset register's undo verb: `asset_transaction_reverse` takes back ONE financial event on an
 * asset (an acquisition, an additional capitalisation, an opening balance or a disposal) as a pair, in
 * ONE transaction: the faithful A02 mirror of the event's journal entry (`reverseOwnedEntry` under the
 * owner token, so the raw `reverse_entry` refuses the entry and its mirror) AND a compensating
 * `asset_transaction` row with the negated deltas, so the register and the GL stay reconciled (OP11).
 * Nothing is edited or deleted: the original row and entry stay, the correction sits beside them.
 *
 * WHAT EACH REVERSAL DOES TO THE ASSET
 *  - acquisition / opening (the BASELINE): the asset is closed, `archived` with NBV 0. The partial unique
 *    index `asset_transaction_one_acquisition` (and `_one_opening`) forbids a second primary event on the
 *    same record, so the corrected purchase is a fresh asset (the D168 rule: the correction of the
 *    business fact is a new record). Refused while the asset is disposed (`asset_disposed`: reverse the
 *    disposal first), while a capitalisation on it stands (`capitalisation_stands`), while a part split off later stands (`later_split_exists`) and while a posted
 *    depreciation run covers it (`depreciation_posted`: `asset_depreciation_run_reverse`, newest first).
 *  - additional capitalisation: cost and NBV fall by the amount; the status stays. Refused while the asset
 *    is disposed and while a posted run of the capitalisation's period or later covers it (that run
 *    charged depreciation on the raised base).
 *  - disposal: the asset returns to `active` (or `fully_depreciated` when its book value sits at the
 *    residual), `disposed_at` and the proceeds are cleared, NBV is cost minus accumulated again. D191:
 *    when the disposal names a proceeds document (an invoice or an incoming payment, on the row's
 *    source-document link), the reverse refuses `proceeds_settled` while that document stands (undo the
 *    money act first). An unlinked disposal keeps the D170 behaviour: there is nothing to check. The
 *    workspace setting `assets.proceeds_check` (D172 registry) decides: `refuse` (default), `warn`
 *    (reverse, naming the standing document in `warnings`) or `off`. Under `refuse`, one differing case
 *    passes `overrideProceedsCheck: true` with an optional `overrideReason` (D204), which is written onto the
 *    immutable compensating row and the mirror's text and audited.
 *
 * DATE: today (OR 957a: correct in the open period), the `reverse_entry` convention; a sealed today is
 * `period_locked`, pre-checked before anything is written.
 *
 * A BOOK WRITTEN BEFORE D170 (the D168 critic lesson): the raw `reverse_entry` could take the event's
 * entry out while the register kept it. The chain of POSTED mirrors from the entry decides. ODD: the
 * entry is gone, so the verb ADOPTS the standing mirror (`adopted: true`, nothing posted) and writes the
 * compensating row dated at that mirror, which closes the drift the raw Storno opened. EVEN and non-empty:
 * the entry stands again, and A02 reverses an entry once, so the mirror is posted against the chain's
 * last link (its owner walk ends at this verb). The forward acts that rely on a standing baseline
 * (capitalisation, disposal, depreciation) refuse `asset_posting_reversed` on such a book until it is
 * closed here (`rawReversedEvent`).
 *
 * IDEMPOTENT ON ROWS: the same key replays the memo; a new key on a reversed row answers
 * `already_reversed` naming the compensating row; the mirror's key is derived from the row and the link,
 * so two keys never mint two mirrors, and `asset_transaction_one_reversal` is the race guard underneath.
 * §H-TENANT on every read and write.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { reverseOwnedEntry, ASSET_TRANSACTION_REVERSAL_OWNER } from '../ledger/reverseEntry.js';
import { standingProceedsDocument, proceedsSettledRefusal } from './proceedsLink.js';
import type { ProceedsCheckMode } from './proceedsLink.js';
import { getSetting } from '../settings/settings.js';
import { reverseDisposalAbgrenzungWithin } from '../accruals/index.js';
import { bookToday } from '../time/day.js';
import { sharePostsSince } from './privateShare.js';
import { costReductionOf, floorOf, methodChangeCount, standingReductions } from './costReductionRows.js';
import type { CostReductionRow } from './costReductionRows.js';

/** The four event types this verb takes back. Depreciation has its own run reverse (H04). */
// D241 an-ch-extra: an extra depreciation or an impairment is taken back the same way.
export const REVERSIBLE_ASSET_TRANSACTION_TYPES = ['acquisition', 'additional_capitalisation', 'opening', 'disposal', 'extra_depreciation', 'impairment', 'split_out', 'expensed', 'cost_reduction'] as const;
type ReversibleType = (typeof REVERSIBLE_ASSET_TRANSACTION_TYPES)[number];

/** The compensating row's `source_document_type`: the row it corrects is its source. */
export const REVERSAL_SOURCE_DOCUMENT_TYPE = 'asset_transaction';

interface TxnRow {
  id: string;
  asset_id: string;
  type: string;
  date: string;
  delta_cost_rappen: number;
  delta_accum_depr_rappen: number;
  journal_entry_id: string;
  source_document_type: string | null;
  source_document_id: string | null;
}

interface AssetRow {
  depreciation_method: string;
  id: string;
  number: string;
  name: string;
  status: string;
  acquisition_cost_rappen: number;
  residual_value_rappen: number;
  accumulated_depr_rappen: number;
  net_book_value_rappen: number;
  input_tax_rappen: number | null;
  year_shift_year: string | null;
  year_shift_rappen: number | null;
}

function isReversible(type: string): type is ReversibleType {
  return (REVERSIBLE_ASSET_TRANSACTION_TYPES as readonly string[]).includes(type);
}

function readTxn(ctx: WorkspaceContext, id: string): TxnRow | undefined {
  return ctx.store.db
    .prepare(
      `SELECT id, asset_id, type, date, delta_cost_rappen, delta_accum_depr_rappen, journal_entry_id,
              source_document_type, source_document_id
         FROM asset_transaction WHERE workspace_id = ? AND id = ?`,
    )
    .get(ctx.workspaceId, id) as TxnRow | undefined;
}

function readAsset(ctx: WorkspaceContext, id: string): AssetRow | undefined {
  return ctx.store.db
    .prepare(
      `SELECT id, number, name, status, depreciation_method, acquisition_cost_rappen, residual_value_rappen,
              accumulated_depr_rappen, net_book_value_rappen, input_tax_rappen, year_shift_year, year_shift_rappen
         FROM asset WHERE workspace_id = ? AND id = ?`,
    )
    .get(ctx.workspaceId, id) as AssetRow | undefined;
}

/** The compensating row that took `transactionId` back, or undefined. */
export function reversalRowOf(ctx: WorkspaceContext, transactionId: string): { id: string; journal_entry_id: string } | undefined {
  return ctx.store.db
    .prepare(
      `SELECT id, journal_entry_id FROM asset_transaction
        WHERE workspace_id = ? AND source_document_type = ? AND source_document_id = ? LIMIT 1`,
    )
    .get(ctx.workspaceId, REVERSAL_SOURCE_DOCUMENT_TYPE, transactionId) as { id: string; journal_entry_id: string } | undefined;
}

/**
 * Walk the chain of POSTED mirrors from an event's entry: E, its reversal R1, R1's reversal R2, ... An
 * ODD chain means the posting is gone and `last` is the mirror that took it out; an EVEN chain (0
 * included) means it stands and `last` is the newest link in E's direction. §H-TENANT on every hop; the
 * bound is a guard, the chain is short by construction.
 */
export function postingChain(ctx: WorkspaceContext, entryId: string): { links: number; last: string } {
  let last = entryId;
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

/**
 * The first event of `types` on the asset whose entry a RAW Storno took out while the register kept it
 * (an odd chain and no compensating row), or null. A book written before D170 can carry one; the forward
 * acts that rely on the event refuse `asset_posting_reversed` until `asset_transaction_reverse` adopts it.
 */
export function rawReversedEvent(
  ctx: WorkspaceContext,
  assetId: string,
  types: readonly string[],
): { transactionId: string; type: string; reversalEntryId: string } | null {
  const rows = ctx.store.db
    .prepare(
      `SELECT t.id, t.type, t.journal_entry_id FROM asset_transaction t
        WHERE t.workspace_id = ? AND t.asset_id = ? AND t.type IN (${types.map(() => '?').join(', ')})
          AND NOT EXISTS (SELECT 1 FROM asset_transaction r WHERE r.workspace_id = t.workspace_id
                            AND r.source_document_type = ? AND r.source_document_id = t.id)
        ORDER BY t.date, t.created_at, t.id`,
    )
    .all(ctx.workspaceId, assetId, ...types, REVERSAL_SOURCE_DOCUMENT_TYPE) as { id: string; type: string; journal_entry_id: string }[];
  for (const row of rows) {
    const chain = postingChain(ctx, row.journal_entry_id);
    if (chain.links % 2 === 1) return { transactionId: row.id, type: row.type, reversalEntryId: chain.last };
  }
  return null;
}

/** The structured refusal the forward acts answer on such a book, one shape for all three. */
export function postingReversedRefusal(assetId: string, found: { transactionId: string; type: string; reversalEntryId: string }): Result {
  return err('asset_posting_reversed', {
    assetId,
    transactionId: found.transactionId,
    type: found.type,
    reversalEntryId: found.reversalEntryId,
    hint: 'this event\'s posting was reversed in the journal while the register kept it: close it with asset_transaction_reverse (it adopts the existing reversal), then continue',
  });
}

/** Posted (not reversed) depreciation runs covering the asset, optionally only from `fromPeriod` on. */
function postedRunsCovering(ctx: WorkspaceContext, assetId: string, fromPeriod: string | null): string[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT DISTINCT r.id AS id, r.period AS period FROM asset_depreciation_run r
         JOIN asset_depreciation_line l ON l.run_id = r.id AND l.workspace_id = r.workspace_id
        WHERE r.workspace_id = ? AND l.asset_id = ? AND r.status = 'posted'
          ${fromPeriod !== null ? 'AND COALESCE(r.period_end, r.period) >= ?' : ''}
        ORDER BY COALESCE(r.period_end, r.period) DESC, r.id`,
    )
    .all(...(fromPeriod !== null ? [ctx.workspaceId, assetId, fromPeriod] : [ctx.workspaceId, assetId])) as { id: string }[];
  return rows.map((r) => r.id);
}

/** Additional capitalisations on the asset that no compensating row took back. */
function standingCapitalisations(ctx: WorkspaceContext, assetId: string): string[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT t.id FROM asset_transaction t
        WHERE t.workspace_id = ? AND t.asset_id = ? AND t.type = 'additional_capitalisation'
          AND NOT EXISTS (SELECT 1 FROM asset_transaction r WHERE r.workspace_id = t.workspace_id
                            AND r.source_document_type = ? AND r.source_document_id = t.id)
        ORDER BY t.date, t.created_at, t.id`,
    )
    .all(ctx.workspaceId, assetId, REVERSAL_SOURCE_DOCUMENT_TYPE) as { id: string }[];
  return rows.map((r) => r.id);
}

function disposalOf(ctx: WorkspaceContext, assetId: string): string | null {
  const row = ctx.store.db
    .prepare(
      `SELECT t.id FROM asset_transaction t WHERE t.workspace_id = ? AND t.asset_id = ? AND t.type = 'disposal'
          AND NOT EXISTS (SELECT 1 FROM asset_transaction r WHERE r.workspace_id = t.workspace_id
                            AND r.source_document_type = ? AND r.source_document_id = t.id)
        LIMIT 1`,
    )
    .get(ctx.workspaceId, assetId, REVERSAL_SOURCE_DOCUMENT_TYPE) as { id: string } | undefined;
  return row?.id ?? null;
}

const LABEL: Readonly<Record<ReversibleType, string>> = {
  acquisition: 'Anschaffung',
  additional_capitalisation: 'Zusatzaktivierung',
  opening: 'Eröffnungsbilanz',
  disposal: 'Abgang',
  extra_depreciation: 'Zusätzliche Abschreibung',
  impairment: 'Wertberichtigung',
  split_out: 'Aufteilung',
  expensed: 'Aufwand unter der Aktivierungsgrenze',
  cost_reduction: 'Kaufpreisminderung',
};

/** D241 an-stamm-split: the asset a split created, and whether anything was built on it since. */
function splitTarget(ctx: WorkspaceContext, txn: TxnRow): AssetRow | undefined {
  if (txn.source_document_type !== 'asset' || typeof txn.source_document_id !== 'string') return undefined;
  return readAsset(ctx, txn.source_document_id);
}
/** The posted runs that charged the asset after this event was written. By order, not by month: a run of the month the
 * split is dated in may stand before it, and then the part only takes its share back. */
function postedRunsSince(ctx: WorkspaceContext, assetId: string, txnId: string): string[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT DISTINCT r.id FROM asset_transaction d
         JOIN asset_depreciation_run r ON r.workspace_id = d.workspace_id AND r.journal_entry_id = d.journal_entry_id
        WHERE d.workspace_id = ? AND d.asset_id = ? AND r.status = 'posted'
          AND d.rowid > (SELECT s.rowid FROM asset_transaction s WHERE s.workspace_id = d.workspace_id AND s.id = ?)`,
    )
    .all(ctx.workspaceId, assetId, txnId) as { id: string }[];
  return rows.map((r) => r.id);
}
/** The part a standing split took from the asset after this row was written, or undefined. The split shared out cost and
 * depreciation as they stood, so what they were built on is not taken back under it: the split is undone first. */
export function splitSince(ctx: WorkspaceContext, assetId: string, rowid: number): string | undefined {
  const split = ctx.store.db
    .prepare(
      `SELECT s.source_document_id AS part FROM asset_transaction s
        WHERE s.workspace_id = ? AND s.asset_id = ? AND s.type = 'split_out' AND s.rowid > ?
          AND NOT EXISTS (SELECT 1 FROM asset_transaction r WHERE r.workspace_id = s.workspace_id
                           AND r.source_document_type = ? AND r.source_document_id = s.id)
        ORDER BY s.rowid DESC LIMIT 1`,
    )
    .get(ctx.workspaceId, assetId, rowid, REVERSAL_SOURCE_DOCUMENT_TYPE) as { part: string } | undefined;
  return split?.part;
}
/** What still stands on a part since its split. A run taken back left nothing: neither its row nor the row that reversed it
 * counts (a run's reversal names no source, so the run's own state says it). */
function otherLiveEvents(ctx: WorkspaceContext, assetId: string): string[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT t.id FROM asset_transaction t
        WHERE t.workspace_id = ? AND t.asset_id = ? AND t.type NOT IN ('split_in', 'depreciation_reversal')
          AND t.source_document_type IS NOT ?
          AND NOT (t.type = 'depreciation' AND EXISTS (SELECT 1 FROM asset_depreciation_run d WHERE d.workspace_id = t.workspace_id
                                                         AND d.journal_entry_id = t.journal_entry_id AND d.status = 'reversed'))
          AND NOT EXISTS (SELECT 1 FROM asset_transaction r WHERE r.workspace_id = t.workspace_id
                            AND r.source_document_type = ? AND r.source_document_id = t.id)`,
    )
    .all(ctx.workspaceId, assetId, REVERSAL_SOURCE_DOCUMENT_TYPE, REVERSAL_SOURCE_DOCUMENT_TYPE) as { id: string }[];
  return rows.map((r) => r.id);
}

function mapAsset(row: Record<string, unknown>) {
  return {
    id: row.id,
    number: row.number,
    name: row.name,
    status: row.status,
    acquisitionCostRappen: row.acquisition_cost_rappen,
    residualValueRappen: row.residual_value_rappen,
    accumulatedDeprRappen: row.accumulated_depr_rappen,
    netBookValueRappen: row.net_book_value_rappen,
    disposedAt: row.disposed_at,
    disposalProceedsRappen: row.disposal_proceeds_rappen,
  };
}

class ReverseAbort {
  constructor(public readonly result: Result) {}
}

export interface AssetTransactionReverseInput {
  assetId?: string;
  transactionId?: string;
  reason?: string;
  idempotencyKey?: string;
  /** D191: take back ONE disposal although its proceeds document stands (audited; D204: no reason needed). */
  overrideProceedsCheck?: boolean;
  overrideReason?: string;
}

type StandingProceeds = NonNullable<ReturnType<typeof standingProceedsDocument>>;

/**
 * D191: the linked proceeds document that still stands, or null. Only a disposal that names one is
 * looked at, and nothing is read while the setting is `off`.
 */
function standingProceeds(ctx: WorkspaceContext, txn: TxnRow, mode: ProceedsCheckMode): StandingProceeds | null {
  if (txn.type !== 'disposal' || mode === 'off') return null;
  return standingProceedsDocument(ctx, txn.source_document_type, txn.source_document_id);
}

/** D191: the proceeds refusal, or null: a standing document under `refuse`, unless the call overrides it. */
function proceedsRefusal(ctx: WorkspaceContext, txn: TxnRow, overridden: boolean, mode: ProceedsCheckMode): Result | null {
  if (overridden || mode !== 'refuse') return null;
  const standing = standingProceeds(ctx, txn, mode);
  return standing === null ? null : proceedsSettledRefusal(txn.asset_id, txn.id, standing);
}

/** The pre-checks per type; a refusal Result, or null when the event may be taken back. Writes nothing. */
function refusalFor(ctx: WorkspaceContext, asset: AssetRow, txn: TxnRow & { type: ReversibleType }): Result | null {
  if (txn.type === 'disposal') {
    if (asset.status !== 'disposed') return err('invalid_transition', { assetId: asset.id, transactionId: txn.id, status: asset.status });
    return null;
  }
  // an-ch-capitalise-min: an expensed purchase is taken back while its asset stands archived by it.
  if (txn.type === 'expensed') {
    if (asset.status !== 'archived') return err('invalid_transition', { assetId: asset.id, transactionId: txn.id, status: asset.status });
    return null;
  }
  if (asset.status === 'disposed') {
    return err('asset_disposed', {
      assetId: asset.id,
      transactionId: txn.id,
      disposalTransactionId: disposalOf(ctx, asset.id),
      hint: 'the asset was disposed, which cleared this cost too: reverse the disposal first (asset_transaction_reverse on the disposal), then this event',
    });
  }
  if (asset.status !== 'active' && asset.status !== 'fully_depreciated') {
    return err('invalid_transition', { assetId: asset.id, transactionId: txn.id, status: asset.status });
  }
  if (txn.type !== 'split_out') {
    const row = ctx.store.db.prepare('SELECT rowid AS n FROM asset_transaction WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, txn.id) as { n: number };
    const part = splitSince(ctx, asset.id, row.n);
    if (part !== undefined) {
      return err('later_split_exists', { assetId: asset.id, transactionId: txn.id, splitAssetId: part, hint: 'a part was split off after this event and took its share of it: reverse the split first (asset_transaction_reverse on its split_out row), then this event' });
    }
  }
  const place = (ctx.store.db.prepare('SELECT rowid AS n FROM asset_transaction WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, txn.id) as { n: number }).n;
  const refunds = standingReductions(ctx, asset.id);
  const later = refunds.filter((r) => r.at > place);
  const standsOn = (r: CostReductionRow): Result =>
    err('later_cost_reduction_exists', { assetId: asset.id, transactionId: txn.id, reductionTransactionId: r.transaction_id, hint: 'a refund of the supplier was booked after this event: reverse the refund first (asset_transaction_reverse), then this event' });
  if (txn.type === 'extra_depreciation' || txn.type === 'impairment') {
    // The refund may have taken back part of this very charge, when the book value had no room for it.
    const took = later.find((r) => r.corrected_rappen > 0);
    return took !== undefined && asset.accumulated_depr_rappen < txn.delta_accum_depr_rappen ? standsOn(took) : null;
  }
  if (txn.type === 'cost_reduction') return refundRefusal(ctx, asset, txn, later, standsOn);
  if (txn.type !== 'split_out' && later[0] !== undefined) return standsOn(later[0]);
  if (txn.type === 'split_out') {
    // The merge back: the part returns only while nothing was built on either side since the split.
    const target = splitTarget(ctx, txn);
    if (target === undefined || (target.status !== 'active' && target.status !== 'fully_depreciated')) {
      return err('invalid_transition', { assetId: asset.id, transactionId: txn.id, reason: 'split_asset_not_active', splitAssetId: txn.source_document_id });
    }
    const runs = [...postedRunsSince(ctx, asset.id, txn.id), ...postedRunsSince(ctx, target.id, txn.id)];
    if (runs.length > 0) {
      return err('depreciation_posted', { assetId: asset.id, transactionId: txn.id, runIds: [...new Set(runs)], hint: 'a posted run charged either part since the split: reverse those runs first (newest first), then the split' });
    }
    const events = otherLiveEvents(ctx, target.id);
    if (events.length > 0) {
      return err('split_asset_has_events', { assetId: asset.id, transactionId: txn.id, splitAssetId: target.id, transactionIds: events, hint: 'reverse what was booked on the split part first' });
    }
    const row = ctx.store.db.prepare('SELECT rowid AS n FROM asset_transaction WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, txn.id) as { n: number };
    const shares = sharePostsSince(ctx, [asset.id, target.id], row.n);
    if (shares.length > 0) {
      return err('private_share_posted', { assetId: asset.id, transactionId: txn.id, postIds: shares, hint: 'the private share was booked on either part since the split: take those postings back first (asset_private_share_reverse), then the split' });
    }
    return null;
  }
  if (txn.type === 'additional_capitalisation') {
    const runs = postedRunsCovering(ctx, asset.id, txn.date.slice(0, 7));
    if (runs.length > 0) {
      return err('depreciation_posted', {
        assetId: asset.id,
        transactionId: txn.id,
        runIds: runs,
        hint: 'a posted depreciation run of this period or later charged depreciation on the raised cost: reverse those runs first (asset_depreciation_run_reverse, newest first), then this capitalisation, then run depreciation again',
      });
    }
    if (asset.acquisition_cost_rappen - txn.delta_cost_rappen - asset.accumulated_depr_rappen < 0) {
      return err('invalid_transition', { assetId: asset.id, transactionId: txn.id, reason: 'book_value_would_go_negative' });
    }
    return null;
  }
  // acquisition / opening: the baseline. Everything built on it goes first.
  const caps = standingCapitalisations(ctx, asset.id);
  if (caps.length > 0) {
    return err('capitalisation_stands', {
      assetId: asset.id,
      transactionId: txn.id,
      capitalisationIds: caps,
      hint: 'additional cost was capitalised on this asset: reverse those capitalisations first (asset_transaction_reverse), then the baseline',
    });
  }
  const runs = postedRunsCovering(ctx, asset.id, null);
  if (runs.length > 0) {
    return err('depreciation_posted', {
      assetId: asset.id,
      transactionId: txn.id,
      runIds: runs,
      hint: 'posted depreciation runs charged this asset: reverse them first (asset_depreciation_run_reverse, newest first), then the baseline',
    });
  }
  return null;
}

/** Gives the asset its cost, its depreciation and its earlier terms back, and reverses the correction's own entry. */
function takeBackRefund(ctx: WorkspaceContext, a: AssetRow, row: CostReductionRow, at: { date: string; now: string; reasonNote: string }): { changes: number | bigint } {
  if (row.correction_transaction_id !== null) {
    const correction = readTxn(ctx, row.correction_transaction_id) as TxnRow;
    const reversed = reverseOwnedEntry(
      ctx,
      {
        entryId: correction.journal_entry_id,
        date: at.date,
        description: `Storno Abschreibungskorrektur Anlage ${a.number}${at.reasonNote}`,
        idempotencyKey: JSON.stringify(['asset_transaction_reversal', correction.id, correction.journal_entry_id]),
      },
      ASSET_TRANSACTION_REVERSAL_OWNER,
    );
    if (!reversed.ok) throw new ReverseAbort(reversed);
    ctx.store.db
      .prepare(
        `INSERT INTO asset_transaction (id, workspace_id, asset_id, type, date, delta_cost_rappen, delta_accum_depr_rappen, proceeds_rappen,
           gain_loss_rappen, journal_entry_id, source_document_type, source_document_id, description, created_at, created_by, idempotency_key)
         VALUES (?, ?, ?, 'cost_reduction_depreciation_reversal', ?, 0, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(ctx.ids.next('atxn'), ctx.workspaceId, a.id, at.date, row.corrected_rappen, reversed.reversalId, REVERSAL_SOURCE_DOCUMENT_TYPE, correction.id, `Storno Abschreibungskorrektur${at.reasonNote}`, at.now, ctx.actor, `${correction.id}:reverse`);
  }
  const cost = a.acquisition_cost_rappen + row.refund_rappen;
  const accum = a.accumulated_depr_rappen + row.corrected_rappen;
  // What the refund took off the input tax comes back; a figure somebody changed in between stays changed.
  const taxOff = row.input_tax_before === null ? 0 : row.input_tax_before - Math.max(0, row.input_tax_before - row.input_tax_rappen);
  const inputTax = a.input_tax_rappen === null ? null : a.input_tax_rappen + taxOff;
  const status = accum > 0 && cost - accum <= floorOf(a.depreciation_method, a.residual_value_rappen) ? 'fully_depreciated' : 'active';
  return ctx.store.db
    .prepare(
      `UPDATE asset SET acquisition_cost_rappen = ?, accumulated_depr_rappen = ?, net_book_value_rappen = ?, status = ?, life_from = ?, units_corrected = ?,
              depreciation_start_date = ?, year_shift_year = ?, year_shift_rappen = ?, input_tax_rappen = ?, updated_at = ?
        WHERE workspace_id = ? AND id = ? AND status IN ('active', 'fully_depreciated') AND acquisition_cost_rappen = ? AND accumulated_depr_rappen = ?`,
    )
    .run(cost, accum, cost - accum, status, row.life_from_before, row.units_corrected_before, row.start_date_before, row.year_shift_year_before,
      row.year_shift_rappen_before, inputTax, at.now, ctx.workspaceId, a.id, a.acquisition_cost_rappen, a.accumulated_depr_rappen);
}

/** US-H02.15: a refund is taken back while its asset is as the refund left it. */
function refundRefusal(ctx: WorkspaceContext, asset: AssetRow, txn: TxnRow, later: readonly CostReductionRow[], standsOn: (r: CostReductionRow) => Result): Result | null {
  if (later[0] !== undefined) return standsOn(later[0]);
  const row = costReductionOf(ctx, txn.id) as CostReductionRow;
  if (row.vendor_credit_id !== null && postingChain(ctx, txn.journal_entry_id).links % 2 === 0) {
    return err('adopted_from_credit', { assetId: asset.id, transactionId: txn.id, vendorCreditId: row.vendor_credit_id, hint: 'the supplier credit note booked this refund: void it first (void_vendor_credit), then take the refund back here' });
  }
  const runs = postedRunsSince(ctx, asset.id, txn.id);
  if (runs.length > 0) {
    return err('depreciation_posted', { assetId: asset.id, transactionId: txn.id, runIds: runs, hint: 'a posted run charged the asset at the lower cost since: reverse those runs first (asset_depreciation_run_reverse, newest first), then the refund' });
  }
  if (methodChangeCount(ctx, asset.id) !== row.method_changes) {
    return err('later_change_exists', { assetId: asset.id, transactionId: txn.id, hint: 'the method or the useful life was changed after the refund, and spreads the lower cost' });
  }
  return null;
}

export function assetTransactionReverse(ctx: WorkspaceContext, input: AssetTransactionReverseInput): Result {
  const posting = ctx.capabilities.assert('post');
  if (!posting.ok) return posting;
  for (const field of ['assetId', 'transactionId', 'idempotencyKey'] as const) {
    const v = input[field];
    if (typeof v !== 'string' || v.length === 0) return err('invalid_input', { field });
  }
  // D204: the reason is optional; a blank one is absent.
  const reason = typeof input.reason === 'string' && input.reason.trim().length > 0 ? input.reason.trim().slice(0, 200) : null;
  if (input.overrideProceedsCheck !== undefined && typeof input.overrideProceedsCheck !== 'boolean') {
    return err('invalid_input', { field: 'overrideProceedsCheck' });
  }
  const overridden = input.overrideProceedsCheck === true;
  const overrideReason =
    overridden && typeof input.overrideReason === 'string' && input.overrideReason.trim().length > 0 ? input.overrideReason.trim().slice(0, 200) : null;
  const assetId = input.assetId as string;
  const transactionId = input.transactionId as string;

  const scopedKey = JSON.stringify(['asset_transaction_reverse', transactionId, input.idempotencyKey as string]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'asset_transaction_reverse');
  if (replayed !== undefined) return replayed;

  const txn = readTxn(ctx, transactionId);
  // §H-TENANT, and the pair must agree: a row of another asset answers exactly as an unknown one.
  if (txn === undefined || txn.asset_id !== assetId) return err('not_found', { assetId, transactionId });
  if (!isReversible(txn.type)) {
    return err('not_reversible', {
      transactionId,
      type: txn.type,
      hint: txn.type === 'depreciation'
        ? 'a depreciation row is taken back with its run: asset_depreciation_run_reverse'
        : txn.type === 'split_in'
          ? 'a split is taken back on the original asset: asset_transaction_reverse on its split_out row'
          : 'a correcting row is not reversed itself: book the event again',
    });
  }
  // D241 an-use-bill-double: an acquisition that ADOPTED a supplier bill's entry posted nothing of its
  // own; reversing it would reverse the bill (A17's entry). The bill is undone in Kreditoren (void or
  // credit note), never through the asset.
  const adopted = ctx.store.db
    .prepare('SELECT id FROM vendor_bill WHERE workspace_id = ? AND entry_id = ? LIMIT 1')
    .get(ctx.workspaceId, txn.journal_entry_id) as { id: string } | undefined;
  if (adopted !== undefined) {
    return err('adopted_from_bill', { transactionId, billId: adopted.id, hint: 'void_or_credit_the_bill' });
  }
  // Owner 02.12.2026 (G09 `fixed_assets`): a migrated opening posted nothing either; the entry it names is
  // A04's whole opening balance, which mirroring it would take back. Its undo is the migration step's
  // rollback (`migration_rollback_step`), the same shape as the adopted bill above.
  if (txn.type === 'opening' && txn.source_document_type === 'migration_plan') {
    return err('migrated_opening', { transactionId, planId: txn.source_document_id, hint: 'migration_rollback_step' });
  }
  const existing = reversalRowOf(ctx, transactionId);
  if (existing !== undefined) {
    return err('already_reversed', { assetId, transactionId, reversalTransactionId: existing.id, reversalEntryId: existing.journal_entry_id });
  }
  const asset = readAsset(ctx, assetId);
  if (asset === undefined) return err('not_found', { assetId });
  const typed = txn as TxnRow & { type: ReversibleType };
  const refused =
    refusalFor(ctx, asset, typed) ??
    proceedsRefusal(ctx, typed, overridden, getSetting<ProceedsCheckMode>(ctx, 'assets.proceeds_check'));
  if (refused !== null) return refused;

  const date = bookToday(ctx);
  // §H-PERIOD: pre-checked BEFORE the tx, a structured refusal with nothing written.
  const periodOpen = ctx.periods.assertOpen(date);
  if (!periodOpen.ok) return periodOpen;

  try {
    return ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'asset_transaction_reverse', () => {
      // Re-read inside the write lock: the friendly checks above ran outside it (D12).
      if (reversalRowOf(ctx, transactionId) !== undefined) {
        throw new ReverseAbort(err('already_reversed', { assetId, transactionId }));
      }
      const movedOn = refusalFor(ctx, readAsset(ctx, assetId) as AssetRow, typed);
      if (movedOn !== null) throw new ReverseAbort(movedOn);
      // D191: the proceeds document (and the setting) may have moved since the friendly check (D12):
      // re-read both here, after the idempotent replay, so a replay never reads the setting at all.
      const proceedsMode = getSetting<ProceedsCheckMode>(ctx, 'assets.proceeds_check');
      const standingNow = standingProceeds(ctx, typed, proceedsMode);
      const blocks = standingNow !== null && proceedsMode === 'refuse';
      if (blocks && !overridden) throw new ReverseAbort(proceedsSettledRefusal(assetId, typed.id, standingNow));
      // An override is recorded only when it bypassed a refusal: one that changed nothing is not an override.
      const bypassed = blocks && overridden;
      const overrideNote = !bypassed ? '' : overrideReason === null ? '; Erlösprüfung übersteuert' : `; Erlösprüfung übersteuert: ${overrideReason}`;
      const reasonNote = reason === null ? '' : `: ${reason}`;
      const chain = postingChain(ctx, typed.journal_entry_id);
      const adopted = chain.links % 2 === 1;
      let reversalEntryId: string;
      let rowDate = date;
      if (adopted) {
        reversalEntryId = chain.last;
        const mirror = ctx.store.db
          .prepare('SELECT date FROM journal_entry WHERE workspace_id = ? AND id = ?')
          .get(ctx.workspaceId, chain.last) as { date: string };
        // Dated with the GL's own correction, so the register agrees with the GL at every cut-off.
        rowDate = mirror.date;
      } else {
        const reversed = reverseOwnedEntry(
          ctx,
          {
            entryId: chain.last,
            date,
            description: `Storno ${LABEL[typed.type]} Anlage ${asset.number}${reasonNote}${overrideNote}`,
            // One mirror per row and link, whatever key the caller used: the identity is the event.
            idempotencyKey: JSON.stringify(['asset_transaction_reversal', typed.id, chain.last]),
          },
          ASSET_TRANSACTION_REVERSAL_OWNER,
        );
        if (!reversed.ok) throw new ReverseAbort(reversed);
        reversalEntryId = reversed.reversalId;
      }

      const now = ctx.clock.now();
      const fresh = readAsset(ctx, assetId) as AssetRow;
      let moved: { changes: number | bigint };
      if (typed.type === 'disposal') {
        const nbv = fresh.acquisition_cost_rappen - fresh.accumulated_depr_rappen;
        const status = fresh.accumulated_depr_rappen > 0 && nbv <= fresh.residual_value_rappen ? 'fully_depreciated' : 'active';
        moved = ctx.store.db
          .prepare(
            `UPDATE asset SET status = ?, disposed_at = NULL, disposal_proceeds_rappen = NULL,
                    net_book_value_rappen = ?, updated_at = ?
              WHERE workspace_id = ? AND id = ? AND status = 'disposed'`,
          )
          .run(status, nbv, now, ctx.workspaceId, assetId);
      } else if (typed.type === 'extra_depreciation' || typed.type === 'impairment') {
        // D241: the accumulated depreciation the correction took comes back; a fully depreciated asset
        // lifted above its residual is active again.
        const accum = fresh.accumulated_depr_rappen - typed.delta_accum_depr_rappen;
        const nbv = fresh.acquisition_cost_rappen - accum;
        const status = nbv > fresh.residual_value_rappen ? 'active' : fresh.status;
        moved = ctx.store.db
          .prepare(
            `UPDATE asset SET accumulated_depr_rappen = ?, net_book_value_rappen = ?, status = ?, updated_at = ?
              WHERE workspace_id = ? AND id = ? AND status IN ('active', 'fully_depreciated')`,
          )
          .run(accum, nbv, status, now, ctx.workspaceId, assetId);
      } else if (typed.type === 'expensed') {
        // The purchase is undone: the asset is a draft again, to acquire or archive anew.
        moved = ctx.store.db
          .prepare("UPDATE asset SET status = 'draft', updated_at = ? WHERE workspace_id = ? AND id = ? AND status = 'archived'")
          .run(now, ctx.workspaceId, assetId);
      } else if (typed.type === 'split_out') {
        // D241 an-stamm-split: cost, accumulated and residual return to the original; the part is closed
        // (archived, NBV 0, its figures kept for history, as a reversed baseline is), with its own row.
        const target = splitTarget(ctx, typed) as AssetRow;
        const part = -typed.delta_cost_rappen;
        const accumPart = -typed.delta_accum_depr_rappen;
        moved = ctx.store.db
          .prepare(
            `UPDATE asset SET acquisition_cost_rappen = acquisition_cost_rappen + ?, residual_value_rappen = residual_value_rappen + ?,
                    accumulated_depr_rappen = accumulated_depr_rappen + ?, net_book_value_rappen = net_book_value_rappen + ?,
                    status = CASE WHEN status = 'fully_depreciated' AND net_book_value_rappen + ? > residual_value_rappen + ? THEN 'active' ELSE status END,
                    updated_at = ?
              WHERE workspace_id = ? AND id = ? AND status IN ('active', 'fully_depreciated')`,
          )
          .run(part, target.residual_value_rappen, accumPart, part - accumPart, part - accumPart, target.residual_value_rappen, now, ctx.workspaceId, assetId);
        const closed = ctx.store.db
          .prepare(
            `UPDATE asset SET status = 'archived', net_book_value_rappen = 0, updated_at = ?
              WHERE workspace_id = ? AND id = ? AND status IN ('active', 'fully_depreciated')`,
          )
          .run(now, ctx.workspaceId, target.id);
        // The part's share of what refunds took back of this year's charges comes back with it.
        if (target.year_shift_rappen !== null) {
          ctx.store.db
            .prepare(
              `UPDATE asset SET year_shift_rappen = CASE WHEN year_shift_year = ? THEN year_shift_rappen + ? ELSE ? END, year_shift_year = ?
                WHERE workspace_id = ? AND id = ? AND (year_shift_year IS NULL OR year_shift_year <= ?)`,
            )
            .run(target.year_shift_year, target.year_shift_rappen, target.year_shift_rappen, target.year_shift_year, ctx.workspaceId, assetId, target.year_shift_year);
        }
        if (Number(closed.changes) !== 1) throw new ReverseAbort(err('invalid_transition', { assetId: target.id, transactionId, reason: 'asset_moved' }));
        const inRow = ctx.store.db
          .prepare("SELECT id, delta_cost_rappen, delta_accum_depr_rappen FROM asset_transaction WHERE workspace_id = ? AND asset_id = ? AND type = 'split_in' AND journal_entry_id = ? LIMIT 1")
          .get(ctx.workspaceId, target.id, typed.journal_entry_id) as { id: string; delta_cost_rappen: number; delta_accum_depr_rappen: number } | undefined;
        if (inRow !== undefined) {
          ctx.store.db
            .prepare(
              `INSERT INTO asset_transaction (
                 id, workspace_id, asset_id, type, date, delta_cost_rappen, delta_accum_depr_rappen,
                 proceeds_rappen, gain_loss_rappen, journal_entry_id, source_document_type,
                 source_document_id, description, created_at, created_by, idempotency_key
               ) VALUES (?, ?, ?, 'split_in_reversal', ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(ctx.ids.next('atxn'), ctx.workspaceId, target.id, rowDate, -inRow.delta_cost_rappen, -inRow.delta_accum_depr_rappen, reversalEntryId, REVERSAL_SOURCE_DOCUMENT_TYPE, inRow.id, `Storno Aufteilung${reasonNote}`, now, ctx.actor, `${inRow.id}:reverse`);
        }
      } else if (typed.type === 'cost_reduction') {
        moved = takeBackRefund(ctx, fresh, costReductionOf(ctx, typed.id) as CostReductionRow, { date, now, reasonNote });
      } else if (typed.type === 'additional_capitalisation') {
        moved = ctx.store.db
          .prepare(
            `UPDATE asset SET acquisition_cost_rappen = acquisition_cost_rappen - ?,
                    net_book_value_rappen = net_book_value_rappen - ?, updated_at = ?
              WHERE workspace_id = ? AND id = ? AND status IN ('active', 'fully_depreciated')
                AND acquisition_cost_rappen = ?`,
          )
          .run(typed.delta_cost_rappen, typed.delta_cost_rappen, now, ctx.workspaceId, assetId, fresh.acquisition_cost_rappen);
      } else {
        // The baseline: the asset is closed. Cost and accumulated stay for history (the disposal rule).
        moved = ctx.store.db
          .prepare(
            `UPDATE asset SET status = 'archived', net_book_value_rappen = 0, updated_at = ?
              WHERE workspace_id = ? AND id = ? AND status IN ('active', 'fully_depreciated')`,
          )
          .run(now, ctx.workspaceId, assetId);
      }
      if (Number(moved.changes) !== 1) {
        throw new ReverseAbort(err('invalid_transition', { assetId, transactionId, reason: 'asset_moved' }));
      }

      const reversalTxnId = ctx.ids.next('atxn');
      ctx.store.db
        .prepare(
          `INSERT INTO asset_transaction (
             id, workspace_id, asset_id, type, date, delta_cost_rappen, delta_accum_depr_rappen,
             proceeds_rappen, gain_loss_rappen, journal_entry_id, source_document_type,
             source_document_id, description, created_at, created_by, idempotency_key
           ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          reversalTxnId,
          ctx.workspaceId,
          assetId,
          `${typed.type}_reversal`,
          rowDate,
          -typed.delta_cost_rappen,
          -typed.delta_accum_depr_rappen,
          reversalEntryId,
          REVERSAL_SOURCE_DOCUMENT_TYPE,
          typed.id,
          `Storno ${LABEL[typed.type]}${reasonNote}${overrideNote}`,
          now,
          ctx.actor,
          `${typed.id}:reverse`,
        );
      // D192 point 11: a disposal across a year end posted its Abgrenzung; take it back in THIS transaction,
      // through A38's own reverse body, both Storno legs dated with this reverse (not at the accrual's
      // periodEnd: the disposal stays booked in the earlier year, so a Storno there would misstate both).
      let abgrenzungReversed: { accrualId: string; stornoEntryId: string; stornoReversalEntryId: string; stornoDate: string } | null = null;
      if (typed.type === 'disposal') {
        const taken = reverseDisposalAbgrenzungWithin(ctx, {
          disposalTransactionId: typed.id,
          date: rowDate,
          reason,
          idempotencyKey: `${typed.id}:abgrenzung-reverse`,
        });
        if (!taken.ok) throw new ReverseAbort(taken);
        if (taken.reversed !== null) {
          abgrenzungReversed = {
            accrualId: taken.reversed.accrualId,
            stornoEntryId: taken.reversed.stornoEntryId,
            stornoReversalEntryId: taken.reversed.stornoReversalEntryId,
            stornoDate: rowDate,
          };
        }
      }
      ctx.audit.record({ entityKind: 'asset_transaction', entityId: typed.id, action: 'reverse', actor: ctx.actor, at: now });
      if (bypassed) {
        // D191: the override is its own audited act; a given reason sits on the immutable correcting row.
        ctx.audit.record({ entityKind: 'asset_transaction', entityId: typed.id, action: 'override_proceeds_check', actor: ctx.actor, at: now });
      }

      const after = ctx.store.db
        .prepare('SELECT * FROM asset WHERE workspace_id = ? AND id = ?')
        .get(ctx.workspaceId, assetId) as Record<string, unknown>;
      return ok({
        assetId,
        transactionId: typed.id,
        type: typed.type,
        reversalTransactionId: reversalTxnId,
        reversalEntryId,
        postedEntryId: typed.journal_entry_id,
        adopted,
        reason,
        proceedsCheckOverridden: bypassed,
        overrideReason: bypassed ? overrideReason : null,
        abgrenzungReversed,
        // D191 `warn`: the reverse went ahead although the linked proceeds document stands; name it.
        warnings: standingNow !== null && proceedsMode === 'warn' ? [{ code: 'proceeds_document_stands', ...standingNow }] : [],
        asset: mapAsset(after),
      });
    });
  } catch (e) {
    if (e instanceof ReverseAbort) return e.result;
    throw e;
  }
}
