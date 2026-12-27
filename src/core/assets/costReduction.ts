/**
 * THE SUPPLIER GIVES MONEY BACK LATER, AND THE ASSET COSTS LESS (H02, US-H02.13 to US-H02.15).
 *
 * One refund is one `cost_reduction` row naming the entry that credited the asset account: an entry of its own, or the
 * supplier credit note's (`vendorCreditId`), which is then never booked a second time. What it does to the depreciation
 * already booked is the company's choice (`assets.refund_depreciation`):
 *
 *  - `spread`: booked months stay, the lower rest goes over the months left. The asset gets the month its life counts
 *    from (`termsBasis.ts`), so the run spreads what is left, as it does after a corrected life.
 *  - `at_once`: what the refunded part caused so far is taken back by a second entry and a `cost_reduction_depreciation`
 *    row. From then on every method charges as if the asset had cost less from the first day.
 *  - `ask` (default): where the two differ, a person says which. Nothing is booked until then.
 *
 * The preview and the booking read ONE plan (`planOf`), and the booking makes it inside its write lock, so what was shown
 * is what is booked or it is refused.
 *
 * Posted entries and rows are append-only; the undo is `asset_transaction_reverse`. Every query is scoped to
 * `ctx.workspaceId`.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Err, Result } from '../result.js';
import { isGovernedSeat } from '../access/capability.js';
import { automationFireOrigin } from '../access/accessWrite.js';
import { INPUT_VAT_ACCOUNTS } from '../vat/abrechnung.js';
import { getSetting } from '../settings/settings.js';
import { postEvent } from '../ledger/postingRules/door.js';
import { readVendorCreditRow } from '../purchase/vendorCredit.js';
import { inputTaxPlan } from './acquisition.js';
import { statedStart } from './corrections.js';
import { costCenterFor, projectRuns } from './runCharge.js';
import { partsOn } from './costCenterShares.js';
import type { ChargeAssetRow } from './runCharge.js';
import { businessYearOf, daysInPeriod } from './depreciation/engine.js';
import { lineMonthAmounts, nextDueMonth, spanOptions, unitsOnLines } from './depreciationSpan.js';
import type { LineMonthsRow } from './depreciationSpan.js';
import { fiscalYearStartOf } from '../ledger/periods.js';
import { keepBasis, lifeFromOf, unitsBefore } from './termsBasis.js';
import type { AtSplit } from './splitHistory.js';
import { NOW, residualAfter, splitOrigin } from './splitHistory.js';
import { chargeTermsOf } from './chargeTerms.js';
import { postingReversedRefusal, rawReversedEvent } from './reversal.js';
import { causedAtTakeover, causedInMonths, COST_EVENTS, floorOf, methodChangeCount, standingReductions } from './costReductionRows.js';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export type RefundTreatment = 'spread' | 'at_once';

interface AssetRow extends ChargeAssetRow {
  number: string;
  gl_asset_account_id: string;
  gl_accum_depr_account_id: string;
  gl_depr_expense_account_id: string;
  input_tax_rappen: number | null;
}

export interface AssetReduceCostInput {
  assetId?: string;
  date?: string;
  amountRappen?: number;
  debitAccountId?: string;
  vendorCreditId?: string;
  refundOf?: string;
  taxCode?: string | null;
  inputTaxRappen?: number | null;
  vatAccountId?: string | null;
  treatment?: string;
  correctionAccountId?: string;
  depreciationStartDate?: string;
  description?: string | null;
  reason?: string | null;
  idempotencyKey?: string;
}

class ReduceAbort {
  constructor(public readonly result: Result) {}
}

const text = (v: unknown, max = 200): string | null => (typeof v === 'string' && v.trim().length > 0 ? v.trim().slice(0, max) : null);
const refused = (v: object): v is Err => 'ok' in v && (v as { ok: unknown }).ok === false;

function isDay(v: string): boolean {
  const at = new Date(`${v}T00:00:00Z`);
  return ISO_DATE.test(v) && !Number.isNaN(at.getTime()) && at.toISOString().slice(0, 10) === v;
}

function readAsset(ctx: WorkspaceContext, id: unknown): AssetRow | undefined {
  if (typeof id !== 'string' || id.length === 0) return undefined;
  return ctx.store.db.prepare('SELECT * FROM asset WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, id) as AssetRow | undefined;
}

function accountType(ctx: WorkspaceContext, id: string): string | undefined {
  return (ctx.store.db.prepare('SELECT type FROM account WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, id) as { type: string } | undefined)?.type;
}

// --- What the refunded part has caused so far ---------------------------------------------------------------------------

interface HistoryRow {
  at: number;
  id: string;
  type: string;
  date: string;
  dc: number;
  da: number;
  stands: number;
  run_status: string | null;
  amount_rappen: number | null;
  from_period: string | null;
  months: number | null;
  month_amounts: string | null;
  period: string | null;
  period_end: string | null;
}

/** The asset's rows in the order they were written, each depreciation row with its run line. */
function historyOf(ctx: WorkspaceContext, assetId: string): HistoryRow[] {
  return ctx.store.db
    .prepare(
      `SELECT t.rowid AS at, t.id, t.type, t.date, t.delta_cost_rappen AS dc, t.delta_accum_depr_rappen AS da,
              NOT EXISTS (SELECT 1 FROM asset_transaction r WHERE r.workspace_id = t.workspace_id
                           AND r.source_document_type = 'asset_transaction' AND r.source_document_id = t.id) AS stands,
              d.status AS run_status, l.amount_rappen, l.from_period, l.months, l.month_amounts, d.period, d.period_end
         FROM asset_transaction t
         LEFT JOIN asset_depreciation_run d ON t.type = 'depreciation' AND d.workspace_id = t.workspace_id AND d.journal_entry_id = t.journal_entry_id
         LEFT JOIN asset_depreciation_line l ON l.workspace_id = d.workspace_id AND l.run_id = d.id AND l.asset_id = t.asset_id
        WHERE t.workspace_id = ? AND t.asset_id = ? ORDER BY t.rowid`,
    )
    .all(ctx.workspaceId, assetId) as unknown as HistoryRow[];
}

/** The asset a part was split from, with its history up to the split. */
function wholeOf(ctx: WorkspaceContext, a: AssetRow): { asset: AssetRow; rows: HistoryRow[] } | null {
  const split = splitOrigin(ctx, a.id);
  const asset = split === null ? undefined : readAsset(ctx, split.assetId);
  if (split === null || asset === undefined) return null;
  return { asset, rows: historyOf(ctx, asset.id).filter((r) => r.at < split.at) };
}

const SCALE = 1_000_000n;
const rounded = (micro: bigint): number => Number((2n * micro + SCALE) / (2n * SCALE));

/** How the cost an asset holds after `rows` divides among the events that gave it: a refund lowers its own, a split all alike. */
function costByEvent(ctx: WorkspaceContext, assetId: string, rows: readonly HistoryRow[]): Map<number, bigint> {
  const refunded = new Map(standingReductions(ctx, assetId).map((r) => [r.at, rows.find((e) => e.id === r.refund_of_transaction_id)?.at]));
  const held = new Map<number, bigint>();
  let cost = 0n;
  for (const row of rows) {
    if (row.stands !== 1) continue;
    if (COST_EVENTS.includes(row.type)) {
      held.set(row.at, BigInt(row.dc) * SCALE);
    } else if (row.type === 'split_out' && cost > 0n) {
      for (const [at, v] of held) held.set(at, (v * (cost + BigInt(row.dc) * SCALE)) / cost);
    } else if (row.type === 'cost_reduction') {
      const of = refunded.get(row.at);
      if (of !== undefined) held.set(of, (held.get(of) ?? 0n) + BigInt(row.dc) * SCALE);
    } else {
      continue;
    }
    cost += BigInt(row.dc) * SCALE;
  }
  return held;
}

/** The method an asset had when it was taken over: what stood before its first change, else today's. */
function takenOverBy(ctx: WorkspaceContext, a: AssetRow): string {
  const first = ctx.store.db.prepare('SELECT old_method AS m FROM asset_method_change WHERE workspace_id = ? AND asset_id = ? ORDER BY rowid LIMIT 1').get(ctx.workspaceId, a.id) as { m: string } | undefined;
  return first?.m ?? a.depreciation_method;
}

/**
 * What a part of the cost (`whole`, in millionths of a Rappen) has caused in depreciation since the event it belongs to,
 * and how much of that in the months of `inYear`. Read row by row from what was booked and from the terms kept with each
 * charge (`asset_charge_terms`), never from what a formula would say today:
 *
 *  - linear and by output charge a share of the base, so the part carries its share of the base at that time;
 *  - a linear asset whose life was corrected, one whose units were, and the share of a Sofortabschreibung charge a share
 *    of what is left above the floor, so the part carries its share of that;
 *  - degressive, and what follows the share of a Sofortabschreibung, charge a share of the whole book value.
 *
 * When an asset was charged down to its floor, all of the part is charged. An extra depreciation or an impairment is a
 * figure somebody named: it stays, and moves only the book value the later shares are taken from. For a part of a split the
 * months before it are read in the history of the asset it was split from.
 */
function causedBy(ctx: WorkspaceContext, a: AssetRow, rows: readonly HistoryRow[], eventAt: number, whole: bigint, inYear: string): { total: bigint; year: bigint; atSplits: { cost: bigint; accumulated: bigint }[]; estimated: string[] } {
  const termsOf = chargeTermsOf(ctx, a.id);
  const start = fiscalYearStartOf(ctx);
  let cost = 0;
  let accum = 0;
  let caused = 0n;
  let year = 0n;
  const estimated: string[] = [];
  let atSplits: { cost: bigint; accumulated: bigint }[] = [];
  for (const row of rows) {
    if (row.type === 'split_out' && row.stands === 1) atSplits.unshift({ cost: row.at > eventAt ? whole : 0n, accumulated: caused });
    if (row.at === eventAt && row.type === 'split_in') {
      const before = wholeOf(ctx, a);
      if (before !== null) {
        const held = costByEvent(ctx, before.asset.id, before.rows);
        const sum = [...held.values()].reduce((n, v) => n + v, 0n);
        for (const [at, v] of held) {
          if (sum <= 0n) break;
          const part = causedBy(ctx, before.asset, before.rows, at, (whole * v) / sum, inYear);
          caused += part.total;
          year += part.year;
          estimated.push(...part.estimated);
          atSplits = part.atSplits.map((x, i) => ({ cost: x.cost + (atSplits[i]?.cost ?? 0n), accumulated: x.accumulated + (atSplits[i]?.accumulated ?? 0n) }));
        }
      }
      atSplits.unshift({ cost: whole, accumulated: caused });
    } else if (row.at === eventAt && row.da > 0) {
      // Taken over with depreciation: the part's share of it.
      caused = causedAtTakeover(takenOverBy(ctx, a), residualAfter(ctx, a.id, row.at), row, whole);
    } else if (row.at > eventAt && row.run_status === 'posted' && row.amount_rappen !== null && row.da > 0) {
      const terms = termsOf.get(row.id);
      if (terms === undefined) throw new ReduceAbort(err('charge_terms_missing', { assetId: a.id, period: row.period }));
      if (terms.estimated) estimated.push(row.period as string);
      const charged = lineMonthAmounts({ ...row, amount_rappen: row.amount_rappen, period: row.period as string } as LineMonthsRow);
      const after = causedInMonths(terms, cost, cost - accum, charged, whole, caused);
      charged.forEach(([month], i) => {
        if (businessYearOf(month, start) === inYear) year += (after[i] as bigint) - (i === 0 ? caused : (after[i - 1] as bigint));
      });
      caused = after.at(-1) ?? caused;
    }
    cost += row.dc;
    accum += row.da;
  }
  return { total: caused, year, atSplits, estimated };
}

// --- The plan ----------------------------------------------------------------------------------------------------------

/** One treatment's outcome, as a person compares it. */
interface Outcome {
  /** Depreciation taken back on the day of the refund. */
  correctedRappen: number;
  accumulatedDeprRappen: number;
  netBookValueRappen: number;
  /** What the next due month charges, and that month. Null where nothing is left, or a figure is missing (units). */
  nextMonthRappen: number | null;
  nextPeriod: string | null;
  /** The last month that charges, null where the method has no end. */
  lastPeriod: string | null;
  /** The terms the asset gets. */
  after: AssetRow;
}

interface Plan {
  asset: AssetRow;
  date: string;
  refund: number;
  refundOf: string;
  credit: { id: string; entryId: string; date: string } | null;
  debitAccountId: string | null;
  tax: { taxCode: string; amountRappen: number; accountId: string } | null;
  taxRappen: number;
  setting: string;
  spread: Outcome | Err;
  atOnce: Outcome;
  /** The two differ, so somebody has to choose. */
  differ: boolean;
  correctionAccountId: string;
  /** The day the depreciation taken back is booked on: the refund's, or the end of the last month charged when that is later. */
  correctionDate: string;
  /** What the refund means at each split behind the asset (`asset_cost_reduction.at_splits`). */
  atSplits: AtSplit[];
  warnings: { code: string; [k: string]: unknown }[];
}

/** What is still open of a credit note's credit on `accountId`. */
function creditLineOf(ctx: WorkspaceContext, entryId: string, accountId: string): { booked: number; open: number } {
  const booked = (ctx.store.db
    .prepare('SELECT COALESCE(SUM(base_credit_minor - base_debit_minor), 0) AS n FROM journal_line WHERE entry_id = ? AND account_id = ?')
    .get(entryId, accountId) as { n: number }).n;
  const used = (ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(-t.delta_cost_rappen), 0) AS n FROM asset_transaction t
         JOIN asset a ON a.id = t.asset_id AND a.workspace_id = t.workspace_id
        WHERE t.workspace_id = ? AND t.journal_entry_id = ? AND t.type = 'cost_reduction' AND a.gl_asset_account_id = ?
          AND NOT EXISTS (SELECT 1 FROM asset_transaction r WHERE r.workspace_id = t.workspace_id
                           AND r.source_document_type = 'asset_transaction' AND r.source_document_id = t.id)`,
    )
    .get(ctx.workspaceId, entryId, accountId) as { n: number }).n;
  return { booked, open: booked - used };
}

/** The periods from the next due month on that were charged, reversed and not booked again, before a split too. They are told and decide nothing. */
function reversedMonths(ctx: WorkspaceContext, assetId: string, due: string): string[] {
  const lines = ctx.store.db.prepare(
    `SELECT DISTINCT COALESCE(r.period_end, r.period) AS p FROM asset_depreciation_line l
       JOIN asset_depreciation_run r ON r.id = l.run_id AND r.workspace_id = l.workspace_id
      WHERE l.workspace_id = ? AND l.asset_id = ? AND r.status = 'reversed' AND l.amount_rappen > 0 AND COALESCE(r.period_end, r.period) >= ?
        AND EXISTS (SELECT 1 FROM asset_transaction d WHERE d.workspace_id = l.workspace_id AND d.asset_id = l.asset_id AND d.journal_entry_id = r.journal_entry_id AND d.rowid < ?)`,
  );
  const out = new Set<string>();
  let until = NOW;
  for (let id: string | null = assetId; id !== null; ) {
    for (const { p } of lines.all(ctx.workspaceId, id, due, until) as { p: string }[]) out.add(p);
    const origin = splitOrigin(ctx, id);
    until = origin?.at ?? 0;
    id = origin?.assetId ?? null;
  }
  return [...out].sort();
}

/** The input tax the entry of a credit note took back for `refund` of its net. A book on Saldosteuersatz booked none. */
function inputTaxOf(ctx: WorkspaceContext, entryId: string, refund: number): number {
  const rows = ctx.store.db
    .prepare(
      `SELECT a.number, SUM(l.base_credit_minor - l.base_debit_minor) AS n FROM journal_line l JOIN account a ON a.id = l.account_id AND a.workspace_id = ?
        WHERE l.entry_id = ? GROUP BY a.id`,
    )
    .all(ctx.workspaceId, entryId) as { number: string; n: number }[];
  const tax = rows.reduce((n, r) => n + (INPUT_VAT_ACCOUNTS.includes(r.number) ? r.n : 0), 0);
  const net = rows.reduce((n, r) => n + (r.n > 0 && !INPUT_VAT_ACCOUNTS.includes(r.number) ? r.n : 0), 0);
  return tax > 0 && net > 0 ? Math.round((tax * refund) / net) : 0;
}

function outcome(ctx: WorkspaceContext, a: AssetRow, refund: number, corrected: number, terms: Partial<AssetRow>): Outcome {
  const cost = a.acquisition_cost_rappen - refund;
  const accum = a.accumulated_depr_rappen - corrected;
  const after: AssetRow = { ...a, ...terms, acquisition_cost_rappen: cost, accumulated_depr_rappen: accum, net_book_value_rappen: cost - accum };
  after.status = accum > 0 && after.net_book_value_rappen <= floorOf(a.depreciation_method, a.residual_value_rappen) ? 'fully_depreciated' : 'active';
  const opts = spanOptions(ctx);
  const lines = after.status === 'active' && a.depreciation_method !== 'units_of_production' ? projectRuns(ctx, after, opts, nextDueMonth(ctx, after, opts.proRata), undefined, undefined).lines : [];
  const charged = lines.filter((l) => l.amountRappen > 0);
  return {
    correctedRappen: corrected,
    accumulatedDeprRappen: accum,
    netBookValueRappen: cost - accum,
    nextMonthRappen: charged[0]?.amountRappen ?? null,
    nextPeriod: charged[0]?.period ?? null,
    lastPeriod: charged.at(-1)?.isFinal === true ? (charged.at(-1)?.period ?? null) : null,
    after,
  };
}

/** The spread's terms: the month the life counts from for a linear asset, the units made for one that goes by output. */
function spreadTerms(ctx: WorkspaceContext, a: AssetRow, start: string | null): Partial<AssetRow> | Err {
  const dated: AssetRow = start === null ? a : { ...a, depreciation_start_date: start };
  if (a.depreciation_method === 'straight_line') {
    const from = lifeFromOf(ctx, dated, a.depreciation_method, start !== null);
    if (from !== null && typeof from === 'object') return from;
    return { life_from: from, depreciation_start_date: dated.depreciation_start_date };
  }
  if (a.depreciation_method === 'units_of_production') {
    const before = unitsBefore(ctx, a);
    const total = a.total_estimated_units;
    if (before !== null && total !== null && before + unitsOnLines(ctx, a.id).units < total) return { units_made_before: before, units_corrected: 1 };
  }
  return {};
}

function planOf(ctx: WorkspaceContext, input: AssetReduceCostInput): Plan | Err {
  try {
    return plan(ctx, input);
  } catch (e) {
    if (e instanceof ReduceAbort) return e.result as Err;
    throw e;
  }
}

function plan(ctx: WorkspaceContext, input: AssetReduceCostInput): Plan | Err {
  const asset = readAsset(ctx, input.assetId);
  if (asset === undefined) return err('not_found', { assetId: input.assetId });
  if (asset.status === 'disposed') return err('asset_disposed', { assetId: asset.id, hint: 'a refund after the sale belongs to the result of the sale: book it there, or reverse the disposal first' });
  if (asset.status !== 'active' && asset.status !== 'fully_depreciated') return err('invalid_transition', { assetId: asset.id, status: asset.status });
  const raw = rawReversedEvent(ctx, asset.id, [...COST_EVENTS, 'cost_reduction']);
  if (raw !== null) return postingReversedRefusal(asset.id, raw) as Err;

  const rows = historyOf(ctx, asset.id);
  const events = rows.filter((r) => COST_EVENTS.includes(r.type) && r.stands === 1);
  const event = input.refundOf === undefined || input.refundOf === '' ? events[0] : events.find((r) => r.id === input.refundOf);
  if (event === undefined) {
    return input.refundOf === undefined || input.refundOf === '' ? err('not_acquired', { assetId: asset.id }) : err('invalid_reference', { field: 'refundOf', refundOf: input.refundOf, allowed: events.map((r) => r.id) });
  }

  // The refund itself: an entry of its own, or the one of the supplier's credit note.
  let credit: Plan['credit'] = null;
  let refund = input.amountRappen;
  let taxRappen = 0;
  let tax: Plan['tax'] = null;
  if (typeof input.vendorCreditId === 'string' && input.vendorCreditId.length > 0) {
    const note = readVendorCreditRow(ctx, input.vendorCreditId);
    if (note === undefined) return err('not_found', { vendorCreditId: input.vendorCreditId });
    if (note.status !== 'posted' || note.entry_id === null) return err('invalid_transition', { vendorCreditId: note.id, status: note.status });
    for (const field of ['debitAccountId', 'taxCode', 'inputTaxRappen'] as const) {
      if (input[field] !== undefined && input[field] !== null) return err('invalid_input', { field, reason: 'the_credit_note_booked_it' });
    }
    const line = creditLineOf(ctx, note.entry_id, asset.gl_asset_account_id);
    if (line.booked <= 0) return err('credit_not_on_asset_account', { vendorCreditId: note.id, assetAccountId: asset.gl_asset_account_id });
    if (line.open <= 0) return err('credit_already_used', { vendorCreditId: note.id });
    if (refund === undefined) refund = line.open;
    if (typeof refund === 'number' && refund > line.open) return err('amount_exceeds_credit_line', { vendorCreditId: note.id, openRappen: line.open, amountRappen: refund });
    credit = { id: note.id, entryId: note.entry_id, date: note.credit_date };
    if (typeof refund === 'number') taxRappen = inputTaxOf(ctx, note.entry_id, refund);
  }
  if (typeof refund !== 'number' || !Number.isSafeInteger(refund) || refund <= 0) return err('invalid_input', { field: 'amountRappen' });

  const date = typeof input.date === 'string' && input.date.trim().length > 0 ? input.date.trim() : (credit?.date ?? '');
  if (!isDay(date)) return err('invalid_input', { field: 'date' });
  if (date < event.date) return err('invalid_input', { field: 'date', reason: 'before_the_cost_event', from: event.date });
  if (credit !== null && credit.date < event.date) return err('invalid_input', { field: 'vendorCreditId', reason: 'before_the_cost_event', from: event.date });
  if (credit !== null && date < credit.date) return err('invalid_input', { field: 'date', reason: 'before_the_credit_note', from: credit.date });

  let debitAccountId: string | null = null;
  if (credit === null) {
    debitAccountId = typeof input.debitAccountId === 'string' ? input.debitAccountId : '';
    const type = accountType(ctx, debitAccountId);
    if (type === undefined) return err('invalid_debit_account', { debitAccountId: input.debitAccountId ?? null, reason: debitAccountId === '' ? 'missing' : 'not_found' });
    if ((type !== 'asset' && type !== 'liability') || debitAccountId === asset.gl_asset_account_id || debitAccountId === asset.gl_accum_depr_account_id) {
      return err('invalid_debit_account', { debitAccountId, type, reason: 'not_where_money_comes_to' });
    }
    const planned = inputTaxPlan(ctx, input, date);
    if (planned !== undefined && 'ok' in planned) return planned as Err;
    if (planned !== undefined) {
      tax = planned;
      taxRappen = planned.amountRappen;
    }
  }

  const refundedBefore = standingReductions(ctx, asset.id).reduce((n, r) => n + (r.refund_of_transaction_id === event.id ? r.refund_rappen : 0), 0);
  if (refund > event.dc - refundedBefore) return err('exceeds_cost', { refundOf: event.id, amountRappen: refund, costRappen: event.dc, refundedRappen: refundedBefore });
  const most = asset.acquisition_cost_rappen - asset.residual_value_rappen;
  if (refund > most) return err('below_residual', { amountRappen: refund, mostRappen: most });
  if (refund === asset.acquisition_cost_rappen) return err('exceeds_cost', { amountRappen: refund, hint: 'the whole cost given back is no refund: reverse the acquisition (asset_transaction_reverse)' });

  let correctionAccountId = asset.gl_depr_expense_account_id;
  if (typeof input.correctionAccountId === 'string' && input.correctionAccountId.length > 0) {
    const type = accountType(ctx, input.correctionAccountId);
    if (type !== 'expense' && type !== 'income') return err('invalid_account_type', { field: 'correctionAccountId', expected: ['expense', 'income'] });
    correctionAccountId = input.correctionAccountId;
  }

  const due = nextDueMonth(ctx, asset, spanOptions(ctx).proRata);
  const year = businessYearOf(due, fiscalYearStartOf(ctx));
  const part = causedBy(ctx, asset, rows, event.at, BigInt(refund) * SCALE, year);
  const caused = { total: rounded(part.total), year: rounded(part.year) };
  const atSplits = part.atSplits.map((x): AtSplit => ({ cost: rounded(x.cost), accumulated: rounded(x.accumulated) }));
  // The book value never falls below the floor: what the refund takes beyond it comes out of the depreciation at once.
  const room = Math.max(0, asset.net_book_value_rappen - floorOf(asset.depreciation_method, asset.residual_value_rappen));
  const beyond = Math.min(asset.accumulated_depr_rappen, Math.max(0, refund - room));
  const corrected = Math.min(asset.accumulated_depr_rappen, Math.max(caused.total, beyond));
  const shift = caused.year > 0 ? { year_shift_year: year, year_shift_rappen: caused.year + (asset.year_shift_year === year ? (asset.year_shift_rappen ?? 0) : 0) } : {};
  const atOnce = outcome(ctx, asset, refund, corrected, { ...shift, planned_refund: atSplits });
  const stated = statedStart(ctx, asset, input.depreciationStartDate, due);
  if (stated !== null && typeof stated === 'object') return stated;
  const terms = corrected === beyond ? {} : spreadTerms(ctx, asset, stated);
  const spread = refused(terms) ? terms : outcome(ctx, asset, refund, beyond, terms);

  // What is taken back was charged up to the last month booked, so it is never taken back in an earlier one.
  const last = asset.last_depreciation_period;
  const correctionDate = last !== null && last > date.slice(0, 7) ? `${last}-${String(daysInPeriod(last)).padStart(2, '0')}` : date;
  const warnings: Plan['warnings'] = [];
  if (correctionDate !== date && corrected > 0) {
    warnings.push({ code: 'depreciated_past_refund', correctionDate, lastDepreciationPeriod: last, hint: 'later months are already depreciated: what is taken back is booked at the end of the last of them. To have it on the day of the refund, reverse the later runs first (newest first) and book them again after it' });
  }
  const open = reversedMonths(ctx, asset.id, due);
  if (open.length > 0) warnings.push({ code: 'charges_reversed', periods: open, hint: 'these months were charged, reversed and not booked again: they will be charged on the lower cost whatever is chosen here' });
  if (part.estimated.length > 0) warnings.push({ code: 'older_charges_estimated', periods: part.estimated, hint: 'these charges were posted before TILL kept their terms, and no terms on record give their amount: compare what is taken back' });
  if (credit === null && tax === null && (asset.input_tax_rappen ?? 0) > 0) {
    warnings.push({ code: 'input_tax_not_corrected', inputTaxRappen: asset.input_tax_rappen, hint: 'the purchase claimed input tax: a refund with MWST lowers it too (taxCode, inputTaxRappen)' });
  }
  return {
    asset, date, refund, refundOf: event.id, credit, debitAccountId, tax, taxRappen, correctionAccountId, warnings, atOnce, spread,
    setting: getSetting<string>(ctx, 'assets.refund_depreciation'),
    differ: corrected !== beyond,
    correctionDate,
    atSplits,
  };
}

const told = (o: Outcome | Err) => {
  if (refused(o)) return { needs: typeof o.field === 'string' ? o.field : o.error, error: o.error };
  const { after, ...figures } = o;
  return { ...figures, status: after.status };
};

const planView = (p: Plan) => ({
  assetId: p.asset.id,
  date: p.date,
  correctionDate: p.correctionDate,
  refundRappen: p.refund,
  refundOf: p.refundOf,
  vendorCreditId: p.credit?.id ?? null,
  inputTaxRappen: p.taxRappen,
  costBeforeRappen: p.asset.acquisition_cost_rappen,
  costAfterRappen: p.asset.acquisition_cost_rappen - p.refund,
  netBookValueBeforeRappen: p.asset.net_book_value_rappen,
  setting: p.setting,
  spread: told(p.spread),
  atOnce: told(p.atOnce),
});

/** The treatment this call books, or the refusal that asks for it. */
function chosen(ctx: WorkspaceContext, p: Plan, input: AssetReduceCostInput): RefundTreatment | 'same' | Err {
  const said = input.treatment;
  if (said !== undefined && said !== 'spread' && said !== 'at_once') return err('invalid_input', { field: 'treatment', allowed: ['spread', 'at_once'] });
  // Under `ask` a refund is a person's act. This looks at the setting and the seat and at nothing in the books: what the
  // books say today (nothing charged, both equal) an agent could bring about itself, by reversing a run or by a split.
  if (p.setting === 'ask' && (isGovernedSeat(ctx.store, ctx.actor) || automationFireOrigin() !== null)) {
    return err('person_only', { reason: 'refund_treatment_needed', settingKey: 'assets.refund_depreciation', ...planView(p), hint: 'in this book a person books a refund and chooses what happens to the depreciation: show them both results. Once a person has set assets.refund_depreciation to spread or at_once, an agent can book it too' });
  }
  if (!p.differ) return 'same';
  if (p.setting !== 'ask') return said ?? (p.setting as RefundTreatment);
  if (said === undefined) return err('refund_treatment_needed', { field: 'treatment', allowed: ['spread', 'at_once'], ...planView(p) });
  return said;
}

/** The figures of a refund, both ways, and whether somebody has to choose. Books nothing. */
export function assetReduceCostPreview(ctx: WorkspaceContext, input: AssetReduceCostInput): Result {
  const p = planOf(ctx, input);
  if (refused(p)) return p;
  const said = input.treatment;
  if (said !== undefined && said !== 'spread' && said !== 'at_once') return err('invalid_input', { field: 'treatment', allowed: ['spread', 'at_once'] });
  const treatment = !p.differ ? 'same' : (said ?? (p.setting === 'ask' ? null : p.setting));
  return ok({ ...planView(p), treatment, question: treatment === null, warnings: p.warnings });
}

/**
 * What an agent hears before its refund becomes a proposal: a refusal the booking would give, and under `ask` the question
 * itself. The card of a proposal shows what was asked for and not both results, so the choice is never drafted.
 */
export function prevalidateAssetReduceCost(ctx: WorkspaceContext, input: AssetReduceCostInput): Err | undefined {
  if (typeof input.idempotencyKey === 'string' && ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'asset_reduce_cost') !== undefined) return undefined;
  const p = planOf(ctx, input);
  if (refused(p)) return p;
  const treatment = chosen(ctx, p, input);
  if (typeof treatment === 'object') return treatment;
  const result = treatment === 'spread' ? p.spread : p.atOnce;
  return refused(result) ? result : undefined;
}

/** Books the refund (US-H02.13), and what the chosen treatment takes back of the depreciation (US-H02.14). */
export function assetReduceCost(ctx: WorkspaceContext, input: AssetReduceCostInput): Result {
  const key = typeof input.idempotencyKey === 'string' ? input.idempotencyKey : '';
  if (key.length === 0) return err('invalid_input', { field: 'idempotencyKey' });
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, 'asset_reduce_cost');
  if (replayed !== undefined) return replayed;
  try {
    return ctx.store.rememberIdempotent(ctx.workspaceId, key, 'asset_reduce_cost', () => {
      const p = planOf(ctx, input);
      if (refused(p)) throw new ReduceAbort(p);
      const treatment = chosen(ctx, p, input);
      if (typeof treatment === 'object') throw new ReduceAbort(treatment);
      const result = treatment === 'spread' ? p.spread : p.atOnce;
      if (refused(result)) throw new ReduceAbort(result);
      return book(ctx, p, treatment, result, input, key);
    });
  } catch (e) {
    if (e instanceof ReduceAbort) return e.result;
    throw e;
  }
}

function writeRow(ctx: WorkspaceContext, p: Plan, row: { type: string; date: string; dc: number; da: number; entryId: string; sourceType: string | null; sourceId: string | null; description: string; key: string }): string {
  const id = ctx.ids.next('atxn');
  ctx.store.db
    .prepare(
      `INSERT INTO asset_transaction (id, workspace_id, asset_id, type, date, delta_cost_rappen, delta_accum_depr_rappen, proceeds_rappen,
         gain_loss_rappen, journal_entry_id, source_document_type, source_document_id, description, created_at, created_by, idempotency_key)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, ctx.workspaceId, p.asset.id, row.type, row.date, row.dc, row.da, row.entryId, row.sourceType, row.sourceId, row.description, ctx.clock.now(), ctx.actor, row.key);
  ctx.audit.record({ entityKind: 'asset_transaction', entityId: id, action: 'post', actor: ctx.actor, at: ctx.clock.now() });
  return id;
}

function book(ctx: WorkspaceContext, p: Plan, treatment: RefundTreatment | 'same', result: Outcome, input: AssetReduceCostInput, key: string): Result {
  const { asset } = p;
  const now = ctx.clock.now();
  const reason = text(input.reason);
  const words = text(input.description) ?? `Kaufpreisminderung ${asset.number}`;
  for (const day of [...(p.credit === null ? [p.date] : []), ...(result.correctedRappen > 0 ? [p.correctionDate] : [])]) {
    const open = ctx.periods.assertOpen(day);
    if (!open.ok) throw new ReduceAbort(open);
  }
  let entryId = p.credit?.entryId ?? '';
  if (p.credit === null) {
    const posted = postEvent(ctx, 'asset cost reduced', {
      date: p.date,
      source: 'asset_acquisition',
      description: words,
      idempotencyKey: JSON.stringify(['asset_cost_reduction_entry', ctx.ids.next('acre')]),
      lines: [
        { account: p.debitAccountId as string, debit: p.refund + p.taxRappen },
        { account: asset.gl_asset_account_id, credit: p.refund, ...(p.tax === null ? {} : { taxCode: p.tax.taxCode, taxAmount: p.tax.amountRappen }) },
        ...(p.tax === null ? [] : [{ account: p.tax.accountId, credit: p.tax.amountRappen }]),
      ],
    });
    if (!posted.ok) throw new ReduceAbort(posted);
    entryId = posted.entryId;
  }
  // What is behind the asset is stored against the old base first (`termsBasis.ts`).
  keepBasis(ctx, asset.id);
  const main = writeRow(ctx, p, {
    type: 'cost_reduction', date: p.credit?.date ?? p.date, dc: -p.refund, da: 0, entryId,
    sourceType: p.credit === null ? 'manual' : 'vendor_credit', sourceId: p.credit?.id ?? null, description: words, key,
  });
  let correctionEntryId: string | null = null;
  let correction: string | null = null;
  if (result.correctedRappen > 0) {
    const centre = costCenterFor(ctx, asset);
    const label = `Abschreibungskorrektur ${asset.number} nach Kaufpreisminderung${reason === null ? '' : `: ${reason}`}`;
    const posted = postEvent(ctx, 'asset depreciation corrected after refund', {
      date: p.correctionDate,
      source: 'asset_depreciation',
      description: label,
      idempotencyKey: JSON.stringify(['asset_cost_reduction_correction', ctx.ids.next('acrc')]),
      lines: [
        { account: asset.gl_accum_depr_account_id, debit: result.correctedRappen },
        // anlagen-4: an asset that serves several cost centres gives each its share back, by the shares of that day.
        ...partsOn(ctx, asset.id, p.correctionDate, result.correctedRappen, centre).map((part) => ({ account: p.correctionAccountId, credit: part.amountRappen, ...(part.costCenterId === null ? {} : { costCenter: part.costCenterId }) })),
      ],
    });
    if (!posted.ok) throw new ReduceAbort(posted);
    correctionEntryId = posted.entryId;
    correction = writeRow(ctx, p, { type: 'cost_reduction_depreciation', date: p.correctionDate, dc: 0, da: -result.correctedRappen, entryId: posted.entryId, sourceType: 'manual', sourceId: null, description: label, key: `${key}:depreciation` });
  }
  ctx.store.db
    .prepare(
      `INSERT INTO asset_cost_reduction (transaction_id, correction_transaction_id, workspace_id, asset_id, refund_of_transaction_id, vendor_credit_id,
         treatment, setting, refund_rappen, corrected_rappen, input_tax_rappen, at_splits, life_from_before, units_corrected_before, start_date_before,
         year_shift_year_before, year_shift_rappen_before, input_tax_before, method_changes, reason, created_at, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(main, correction, ctx.workspaceId, asset.id, p.refundOf, p.credit?.id ?? null, treatment, p.setting, p.refund, result.correctedRappen, p.taxRappen, JSON.stringify(treatment === 'spread' ? [] : p.atSplits),
      asset.life_from, asset.units_corrected, asset.depreciation_start_date, asset.year_shift_year, asset.year_shift_rappen, asset.input_tax_rappen,
      methodChangeCount(ctx, asset.id), reason, now, ctx.actor);
  const after = result.after;
  const inputTax = asset.input_tax_rappen === null ? null : Math.max(0, asset.input_tax_rappen - p.taxRappen);
  ctx.store.db
    .prepare(
      `UPDATE asset SET acquisition_cost_rappen = ?, accumulated_depr_rappen = ?, net_book_value_rappen = ?, status = ?, life_from = ?, units_corrected = ?,
              depreciation_start_date = ?, year_shift_year = ?, year_shift_rappen = ?, input_tax_rappen = ?, updated_at = ?
        WHERE workspace_id = ? AND id = ?`,
    )
    .run(after.acquisition_cost_rappen, after.accumulated_depr_rappen, after.net_book_value_rappen, after.status, after.life_from, after.units_corrected,
      after.depreciation_start_date, after.year_shift_year, after.year_shift_rappen, inputTax, now, ctx.workspaceId, asset.id);
  if (treatment !== 'same' && p.setting !== 'ask' && treatment !== p.setting) {
    ctx.audit.record({ entityKind: 'asset', entityId: asset.id, action: 'override_refund_depreciation', actor: ctx.actor, at: now });
  }
  return ok({
    ...planView(p),
    treatment,
    transactionId: main,
    correctionTransactionId: correction,
    journalEntryId: entryId,
    correctionEntryId,
    adoptedCreditEntry: p.credit !== null,
    correctedRappen: result.correctedRappen,
    accumulatedDeprRappen: after.accumulated_depr_rappen,
    netBookValueRappen: after.net_book_value_rappen,
    status: after.status,
    reason,
    warnings: p.warnings,
  });
}
