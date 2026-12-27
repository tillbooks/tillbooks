/**
 * A07 r-due-extend and r-check-belege / r-check-bank / r-all-rows (owner's pick, 12.12.2026): the per-period
 * extension of the MWST filing date, and the period's open work (bookings without a receipt, open bank lines,
 * a Ziffer's bookings paged).
 *
 * THE EXTENSION IS A PER-PERIOD VALUE, AUDITED, WITH AN OPTIONAL REASON (D204, brand/DESIGN.md "Nobody types
 * a reason": the change records who, what, when and with which permission; a reason is never required, and
 * the Studio offers the optional note only when `audit.ask_reason` is `optional`). The ESTV grants it (online,
 * ESTV-Portal «MWST abrechnen»); TILL only records that it was granted. It covers the FILING only and moves
 * nothing that is statutory:
 *  - the statutory date stays the period's date, with the extension shown beside it (`vat_periods`);
 *  - the payment stays due on the statutory date, and default interest runs from it (Art. 87 Abs. 1 MWSTG;
 *    ESTV mwst-bezahlen), so the payment checklist items and the liquidity forecast keep it.
 *
 * HISTORY, NEVER AN EDIT: `vat_due_extension` is append-only. Setting, changing and removing are each a new
 * row (`action` `set` or `remove`); the current extension of a period is its newest row when that row is a
 * `set`. Triggers refuse UPDATE and DELETE (the vat_settlement / audit shape). Every write stamps the audit
 * chain (`vat_due_extension`: `update` for set and change, `archive` for remove).
 *
 * §H-TENANT on every query; §H-IDEMPOTENT: the key replays the stored answer, and the table's
 * `(workspace_id, idempotency_key)` unique index makes a second row under one key impossible.
 */

import type { WorkspaceContext } from '../context.js';
import { entryTextFor } from '../settlement/entryText.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { receiptEvidenceOf, receiptFilesOf, type ReceiptPeriod } from '../files/entryReceipts.js';
import { openBankLinesIn } from '../banking/bankInbox.js';
import { isRealIsoDay, vatFilingDueDate } from './dueDate.js';
import { BOXES_IN_200, boxSign, type VatBoxEntry } from './boxEntries.js';
import { VAT_PERIOD_LABEL_EXPECTED, filingPeriodsOfYear, listedPeriodOf } from './filingCalendar.js';
import { vatDueDateFor } from './dueRule.js';
import { monthsOfVatPeriod, reductionsChoice } from './abrechnung.js';
import { keptNoticesFor, vatReturnFor } from './returnReaders.js';
import { resolveContactRef } from '../sales/contact.js';
import { reversalMethodFindings } from './reversalDay.js';
import { codeQuestions } from './missingCode.js';
import { oppositeSideOfPeriod } from './correctionSide.js';
import { linesAcrossChange } from './across/frame.js';
import { periodCheckRows } from './checks/rows.js';
import { ledgerDifferences } from './comparison.js';
import { taxedByFlatRate } from './flatRate.js';

export { VAT_DUE_EXTENSION_SCHEMA_SQL } from './dueExtensionSchema.js';
export { openBankLinesIn };

/** An optional reason, short enough for one line of the history. */
export const VAT_DUE_EXTENSION_REASON_MAX = 200;

export interface VatDueExtension {
  extendedUntil: string;
  reason: string | null;
  by: string;
  at: string;
}

export interface VatDueExtensionEvent {
  action: 'set' | 'remove';
  extendedUntil: string | null;
  reason: string | null;
  by: string;
  at: string;
}

interface ExtensionRow {
  period_label: string;
  action: 'set' | 'remove';
  extended_until: string | null;
  reason: string | null;
  actor: string;
  recorded_at: string;
}

/** Every event of a period, oldest first (rowid breaks a tie inside one clock tick). */
export function extensionHistoryOf(ctx: WorkspaceContext, periodLabel: string): VatDueExtensionEvent[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT period_label, action, extended_until, reason, actor, recorded_at FROM vat_due_extension
        WHERE workspace_id = ? AND period_label = ? ORDER BY recorded_at, rowid`,
    )
    .all(ctx.workspaceId, periodLabel) as ExtensionRow[];
  return rows.map((r) => ({ action: r.action, extendedUntil: r.extended_until, reason: r.reason, by: r.actor, at: r.recorded_at }));
}

/** The current extension of every period of the workspace that has one (newest row a `set`). */
export function currentExtensions(ctx: WorkspaceContext): Map<string, VatDueExtension> {
  const rows = ctx.store.db
    .prepare(
      `SELECT period_label, action, extended_until, reason, actor, recorded_at FROM vat_due_extension
        WHERE workspace_id = ? ORDER BY recorded_at, rowid`,
    )
    .all(ctx.workspaceId) as ExtensionRow[];
  const out = new Map<string, VatDueExtension>();
  for (const r of rows) {
    if (r.action === 'set' && r.extended_until !== null) {
      out.set(r.period_label, { extendedUntil: r.extended_until, reason: r.reason, by: r.actor, at: r.recorded_at });
    } else {
      out.delete(r.period_label);
    }
  }
  return out;
}

/** The first and last day of a filing period's label, or null when the label is not one. */
export function spanOf(label: string): { start: string; end: string } | null {
  const months = monthsOfVatPeriod(label);
  if (months === null) return null;
  const first = months[0] as string;
  const last = months[months.length - 1] as string;
  const [y, m] = last.split('-').map(Number) as [number, number];
  const day = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { start: `${first}-01`, end: `${last}-${String(day).padStart(2, '0')}` };
}

function periodIsFiled(ctx: WorkspaceContext, label: string): boolean {
  const months = monthsOfVatPeriod(label) ?? [];
  if (months.length === 0) return false;
  const locked = ctx.store.db
    .prepare(
      `SELECT COUNT(*) AS n FROM period_lock
        WHERE workspace_id = ? AND kind = 'hard' AND reason = 'vat_filed' AND period IN (${months.map(() => '?').join(', ')})`,
    )
    .get(ctx.workspaceId, ...months) as { n: number };
  return locked.n === months.length;
}

export interface VatDueExtendInput {
  period: unknown;
  extendedUntil?: unknown;
  remove?: unknown;
  reason: unknown;
  idempotencyKey: unknown;
}

/**
 * Record, change or remove the extension of one period's filing date. `extendedUntil` (an ISO day after the
 * statutory date) sets or changes it; `remove: true` takes it away. The reason is optional (D204).
 */
export function extendVatDueDate(ctx: WorkspaceContext, input: VatDueExtendInput): Result {
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) return err('invalid_input', { field: 'idempotencyKey' });
  const key = input.idempotencyKey;
  // A key reused for a DIFFERENT request is refused, never answered with the old result (critic of 12.12.2026;
  // the house rule of `record_payment` and `bankBooking`: an identical retry replays, a changed one conflicts).
  const holder = ctx.store.db
    .prepare('SELECT period_label, action, extended_until, reason FROM vat_due_extension WHERE workspace_id = ? AND idempotency_key = ?')
    .get(ctx.workspaceId, key) as { period_label: string; action: string; extended_until: string | null; reason: string | null } | undefined;
  if (holder !== undefined) {
    const sameRequest =
      holder.period_label === input.period &&
      holder.action === (input.remove === true ? 'remove' : 'set') &&
      (holder.extended_until ?? null) === (input.remove === true ? null : (input.extendedUntil ?? null)) &&
      (holder.reason ?? '') === (typeof input.reason === 'string' ? input.reason.trim() : '');
    if (!sameRequest) {
      return err('idempotency_key_conflict', {
        idempotencyKey: key,
        period: holder.period_label,
        reason: 'this key already recorded a different extension; a retry must repeat the same request',
      });
    }
  }
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, 'vat_due_extend');
  if (replayed !== undefined) return replayed;

  const label = typeof input.period === 'string' ? input.period : '';
  const span = spanOf(label);
  if (span === null) return err('invalid_period', { field: 'period', expected: `${VAT_PERIOD_LABEL_EXPECTED}, from 1995` });
  if (input.reason !== undefined && input.reason !== null && typeof input.reason !== 'string') return err('invalid_input', { field: 'reason', expected: 'string' });
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  if (reason.length > VAT_DUE_EXTENSION_REASON_MAX) return err('invalid_input', { field: 'reason', maxLength: VAT_DUE_EXTENSION_REASON_MAX });
  const remove = input.remove === true;
  if (input.remove !== undefined && typeof input.remove !== 'boolean') return err('invalid_input', { field: 'remove', expected: 'boolean' });
  const statutoryDueDate = vatDueDateFor(ctx, span.end);
  let extendedUntil: string | null = null;
  if (!remove) {
    if (!isRealIsoDay(input.extendedUntil)) {
      return err('invalid_input', { field: 'extendedUntil', expected: 'YYYY-MM-DD' });
    }
    extendedUntil = input.extendedUntil;
    if (extendedUntil <= statutoryDueDate) return err('extension_not_later', { period: label, statutoryDueDate, extendedUntil });
  } else if (input.extendedUntil !== undefined && input.extendedUntil !== null) {
    return err('invalid_input', { field: 'extendedUntil', hint: 'remove takes no date' });
  }
  if (periodIsFiled(ctx, label)) return err('period_filed', { period: label });
  // An extension of a period the book does not file would reach no list and no reminder. Taking one away stays possible.
  // The days a mid-year switch cut off are declared too, under the one label they belonged to.
  const year = filingPeriodsOfYear(ctx, label.slice(0, 4));
  if (!remove && !('needsConfig' in year) && ![...year.periods, ...year.stubs].some((p) => p.label === label)) {
    const stub = year.stubs.find((s) => s.periodStart <= span.end && s.periodEnd >= span.start);
    return err('not_a_filing_period', { period: label, filingPeriod: listedPeriodOf(ctx, span.start) ?? stub?.label ?? null });
  }

  const current = currentExtensions(ctx).get(label) ?? null;
  if (remove && current === null) return err('no_extension', { period: label });

  return ctx.store.rememberIdempotent(ctx.workspaceId, key, 'vat_due_extend', () => {
    const now = ctx.clock.now();
    ctx.store.db
      .prepare(
        `INSERT INTO vat_due_extension (id, workspace_id, period_label, action, extended_until, reason, idempotency_key, actor, recorded_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(ctx.ids.next('vatext'), ctx.workspaceId, label, remove ? 'remove' : 'set', extendedUntil, reason === '' ? null : reason, key, ctx.actor, now);
    ctx.audit.record({ entityKind: 'vat_due_extension', entityId: label, action: remove ? 'archive' : 'update', actor: ctx.actor, at: now });
    const extension = currentExtensions(ctx).get(label) ?? null;
    return ok({
      period: label,
      statutoryDueDate,
      extension,
      filingDueDate: vatFilingDueDate(statutoryDueDate, extension?.extendedUntil ?? null),
      interestFrom: statutoryDueDate,
      history: extensionHistoryOf(ctx, label),
    });
  });
}

// --- The period's open work -----------------------------------------------------------------------

/** One booking's receipt facts, by the one rule of `files/entryReceipts.ts` (the Journal and the Bank list read it too). */
export interface EntryReceipt {
  /** Current files that are its receipts: on the entry, or on the record it was booked from (bill, bank line, claim). */
  count: number;
  /**
   * No file AND nothing that stands in for one: not the statement (every other account it books is a
   * statement-is-voucher account), not an invoice or credit note TILL issued itself, not a reversal (`receiptEvidenceOf`).
   */
  needsReceipt: boolean;
}

/**
 * Each booking's receipts and whether it still needs one on the return of `period`: a reversal and the booking it takes
 * back cancel only inside it.
 */
export function receiptStatesOf(ctx: WorkspaceContext, entryIds: readonly string[], opts: { period?: ReceiptPeriod } = {}): Map<string, EntryReceipt> {
  return new Map([...receiptEvidenceOf(ctx, entryIds, opts)].map(([id, r]) => [id, { count: r.count, needsReceipt: r.stands === null }]));
}

/** How many receipt files each booking carries (`receiptStatesOf`'s count). */
export function receiptCountsOf(ctx: WorkspaceContext, entryIds: readonly string[]): Map<string, number> {
  const files = receiptFilesOf(ctx, entryIds);
  return new Map(entryIds.map((id) => [id, files.get(id)?.length ?? 0]));
}

/** The bookings that still need a receipt, on the return of `period`. */
export function entriesNeedingReceipt(ctx: WorkspaceContext, entryIds: readonly string[], opts: { period?: ReceiptPeriod } = {}): string[] {
  const states = receiptStatesOf(ctx, entryIds, opts);
  return entryIds.filter((id) => states.get(id)?.needsReceipt === true);
}

/** Who a booking is with: the contact of the document it posts, else the bank line's counterparty. A merged
 *  contact reads as its survivor (the merge identity), never under the name it had before the merge. */
export function counterpartyOf(ctx: WorkspaceContext, entryId: string): string | null {
  const doc = ctx.store.db
    .prepare(`SELECT contact_id AS contactId FROM document WHERE workspace_id = ? AND posted_entry_id = ? LIMIT 1`)
    .get(ctx.workspaceId, entryId) as { contactId: string | null } | undefined;
  const named = resolveContactRef(ctx, doc?.contactId)?.name ?? null;
  if (named !== null) return named;
  const row = ctx.store.db
    .prepare(
      `SELECT COALESCE(NULLIF(TRIM(dt.counterparty_name), ''), NULLIF(TRIM(t.payer_name), '')) AS name
         FROM bank_line_decision d
         JOIN bank_txn t ON t.id = d.bank_txn_id AND t.workspace_id = d.workspace_id
         LEFT JOIN bank_txn_detail dt ON dt.bank_txn_id = t.id AND dt.workspace_id = t.workspace_id
        WHERE d.workspace_id = ? AND d.entry_id = ? AND d.superseded_at IS NULL LIMIT 1`,
    )
    .get(ctx.workspaceId, entryId) as { name: string | null } | undefined;
  return row?.name ?? null;
}

export interface VatPeriodChecksInput {
  periodStart: unknown;
  periodEnd: unknown;
  code?: unknown;
  offset?: unknown;
  limit?: unknown;
  withoutReceiptOnly?: unknown;
}

/** One page of a Ziffer's bookings is at most this long. */
export const VAT_DRILL_PAGE_MAX = 200;
const VAT_DRILL_PAGE_DEFAULT = 50;

interface EntryHead {
  id: string;
  date: string;
  ref: string | null;
  description: string | null;
}

/** The turnover Ziffern: their lines carry every turnover booking, their drills only the ones with a share. */
const TURNOVER_ZIFFERN = new Set(['200', '220', '221', '230', '235', '289', '299']);

/** Is a month of the span under a filed VAT return? */
function holdsFiledMonth(ctx: WorkspaceContext, periodStart: string, periodEnd: string): boolean {
  return (
    ctx.store.db
      .prepare("SELECT 1 FROM period_lock WHERE workspace_id = ? AND kind = 'hard' AND reason = 'vat_filed' AND length(period) = 7 AND period >= ? AND period <= ?")
      .get(ctx.workspaceId, periodStart.slice(0, 7), periodEnd.slice(0, 7)) !== undefined
  );
}

/** US-A07.17: the part of a Ziffer no booking stands behind, signed as on the form. */
function enteredShare(code: string, saldo: boolean, entries: readonly VatBoxEntry[] = []): { entered?: { baseMinor: number; taxMinor: number } } {
  const mine = entries.filter((e) => e.code === code || ((code === '200' || code === '289') && BOXES_IN_200.includes(e.code)));
  if (mine.length === 0) return {};
  const of = (e: VatBoxEntry, column: 'base' | 'tax'): number => boxSign(e.code, saldo)[column] * e.amountMinor;
  return { entered: { baseMinor: mine.reduce((n, e) => n + of(e, 'base'), 0), taxMinor: mine.reduce((n, e) => n + of(e, 'tax'), 0) } };
}

/**
 * V4 of the VAT benchmark (US-A07.28): turnover booked without a MWST code is in no Ziffer, so Ziffer 200 is short by
 * it without a word (an invoice line «ohne MWST» stores no code, and the return reads coded lines only). The row names
 * it with its sum and its bookings. Which bookings ask is the ONE judge's answer (`codeQuestions`, `./missingCode.ts`:
 * income of a liable day, not taken back in the period), so this row, the checklist and `detect_anomalies` never
 * disagree; the sum is what those bookings put on income accounts without a code, credit positive, in the currency
 * of the books. A warning: it refuses nothing and changes no figure of the return. Null when there is none. §H-TENANT.
 */
/** The texts of the rows as every other row of the checks shows them (a hidden text stays hidden). */
function maskRows<T extends { rows: { id: string; description: string | null }[] }>(found: T | null, textFor: (id: string, description: string | null) => string | null): T | null {
  return found === null ? null : { ...found, rows: found.rows.map((r) => ({ ...r, description: textFor(r.id, r.description) })) };
}

function turnoverWithoutCodeOf(
  ctx: WorkspaceContext,
  periodStart: string,
  periodEnd: string,
  textFor: (id: string, description: string | null) => string | null,
): { sumMinor: number; total: number; rows: (EntryHead & { amountMinor: number })[] } | null {
  const ids = codeQuestions(ctx, { start: periodStart, end: periodEnd }).filter((q) => q.income).map((q) => q.entryId);
  if (ids.length === 0) return null;
  const rows: (EntryHead & { amountMinor: number })[] = [];
  for (let i = 0; i < ids.length; i += 500) {
    const part = ids.slice(i, i + 500);
    rows.push(
      ...(ctx.store.db
        .prepare(
          `SELECT e.id, e.date, e.ref, e.description, SUM(l.base_credit_minor - l.base_debit_minor) AS amountMinor
             FROM journal_entry e
             JOIN journal_line l ON l.entry_id = e.id
             JOIN account a ON a.id = l.account_id AND a.workspace_id = e.workspace_id
            WHERE e.workspace_id = ? AND e.id IN (${part.map(() => '?').join(', ')}) AND a.type = 'income' AND l.tax_code IS NULL
            GROUP BY e.id`,
        )
        .all(ctx.workspaceId, ...part) as unknown as (EntryHead & { amountMinor: number })[]),
    );
  }
  rows.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return {
    sumMinor: rows.reduce((n, r) => n + r.amountMinor, 0),
    total: rows.length,
    rows: rows.slice(0, VAT_DRILL_PAGE_MAX).map((r) => ({ ...r, description: textFor(r.id, r.description) })),
  };
}

/**
 * The checks «Belege» and «Bank» of one period, and (with `code`) one page of that Ziffer's bookings, each with
 * its receipt count. A pure read: it computes the return to learn which bookings it draws on.
 */
export function vatPeriodChecks(ctx: WorkspaceContext, input: VatPeriodChecksInput): Result {
  const periodStart = input.periodStart;
  const periodEnd = input.periodEnd;
  if (!isRealIsoDay(periodStart)) return err('invalid_input', { field: 'periodStart', expected: 'YYYY-MM-DD' });
  if (!isRealIsoDay(periodEnd)) return err('invalid_input', { field: 'periodEnd', expected: 'YYYY-MM-DD' });
  if (periodEnd < periodStart) return err('invalid_input', { field: 'periodEnd', hint: 'periodEnd is before periodStart' });
  const offset = input.offset === undefined ? 0 : input.offset;
  const limit = input.limit === undefined ? VAT_DRILL_PAGE_DEFAULT : input.limit;
  if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0) return err('invalid_input', { field: 'offset', expected: 'integer >= 0' });
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > VAT_DRILL_PAGE_MAX) {
    return err('invalid_input', { field: 'limit', expected: `integer 1..${VAT_DRILL_PAGE_MAX}` });
  }
  if (input.code !== undefined && typeof input.code !== 'string') return err('invalid_input', { field: 'code', expected: 'string' });
  if (input.withoutReceiptOnly !== undefined && typeof input.withoutReceiptOnly !== 'boolean') {
    return err('invalid_input', { field: 'withoutReceiptOnly', expected: 'boolean' });
  }

  const answer = vatReturnFor(ctx, 'vat_period_checks', { periodStart, periodEnd, perEntry: true });
  if (!answer.ok) return answer;
  // The bookings are read from the books of today; a filed period adds its kept form and what differs beside them.
  const keptForm = answer.basis === 'kept';
  const ret = (keptForm ? answer.computed : answer) as Result;
  if (!ret.ok) return ret;
  const lines = (ret as unknown as {
    lines: { code: string; entryIds: string[]; entryFigures?: Record<string, { baseMinor: number; taxMinor: number }> }[];
  }).lines;
  const all = [...new Set(lines.flatMap((l) => l.entryIds))];
  // A turnover Ziffer (200 to 299) carries every turnover booking on the return (its payload and hash stay as
  // they are), but its drill lists and counts only the bookings with a share in that Ziffer: a zero-rated sale
  // is in 220, not in 230. `ziffern` hands the same filtered set to the Studio's count mark and walk.
  const drillIdsOf = (l: (typeof lines)[number]): string[] =>
    TURNOVER_ZIFFERN.has(l.code) && l.entryFigures !== undefined ? l.entryIds.filter((id) => l.entryFigures?.[id] !== undefined) : l.entryIds;
  const ziffern: Record<string, string[]> = {};
  for (const l of lines) ziffern[l.code] = drillIdsOf(l);
  const receipts = receiptStatesOf(ctx, all, { period: { start: periodStart, end: periodEnd } });
  const counts = new Map([...receipts].map(([id, r]) => [id, r.count] as const));
  const without = all.filter((id) => receipts.get(id)?.needsReceipt === true);

  const textFor = entryTextFor(ctx);
  type DrillRow = EntryHead & { receiptCount: number; needsReceipt: boolean; counterparty: string | null; baseMinor: number | null; taxMinor: number | null };
  let drill: {
    code: string;
    total: number;
    offset: number;
    limit: number;
    rows: DrillRow[];
    /** The Ziffer's bookings summed (under the filter): the sum line under the list. `taxMinor` is null for a
     *  Ziffer with no Steuer box (200 to 299): no tax figure, never a 0.00 the form does not print. */
    sum: { baseMinor: number; taxMinor: number | null };
    /** US-A07.17: what a person entered into this Ziffer. No booking stands behind it, so `sum` is short by it. */
    entered?: { baseMinor: number; taxMinor: number };
  } | null = null;
  if (typeof input.code === 'string') {
    // A Ziffer only the kept form shows has no booking on it today: an empty list, since the person clicked a figure that is there.
    const onKeptForm = keptForm && (answer.lines as { code: string }[]).some((l) => l.code === input.code);
    const line = lines.find((l) => l.code === input.code) ?? (onKeptForm ? { code: input.code, entryIds: [], entryFigures: {} } : undefined);
    if (line === undefined) return err('not_found', { code: input.code });
    const head = ctx.store.db.prepare('SELECT id, date, ref, description FROM journal_entry WHERE workspace_id = ? AND id = ?');
    const heads = drillIdsOf(line)
      .map((id) => head.get(ctx.workspaceId, id) as EntryHead | undefined)
      .filter((h): h is EntryHead => h !== undefined)
      .filter((h) => input.withoutReceiptOnly !== true || receipts.get(h.id)?.needsReceipt === true)
      .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const figures = line.entryFigures ?? {};
    const noTax = TURNOVER_ZIFFERN.has(line.code);
    const sum: { baseMinor: number; taxMinor: number | null } = { baseMinor: 0, taxMinor: noTax ? null : 0 };
    for (const h of heads) {
      sum.baseMinor += figures[h.id]?.baseMinor ?? 0;
      if (sum.taxMinor !== null) sum.taxMinor += figures[h.id]?.taxMinor ?? 0;
    }
    drill = {
      code: line.code,
      total: heads.length,
      offset,
      limit,
      rows: heads.slice(offset, offset + limit).map((h) => ({
        ...h,
        description: textFor(h.id, h.description),
        receiptCount: counts.get(h.id) ?? 0,
        needsReceipt: receipts.get(h.id)?.needsReceipt === true,
        counterparty: counterpartyOf(ctx, h.id),
        baseMinor: figures[h.id]?.baseMinor ?? null,
        taxMinor: noTax ? null : (figures[h.id]?.taxMinor ?? null),
      })),
      sum,
      ...enteredShare(line.code, taxedByFlatRate(ret.method), ret.entered as VatBoxEntry[] | undefined),
    };
  }

  const { difference, inputDifference } = ledgerDifferences(ctx, answer, ret, textFor, VAT_DRILL_PAGE_MAX);

  // What marking this period as filed would keep (A07 §15): asked only while it holds a reduction and no month of it is
  // filed yet, since a filed month has its way for good.
  const reductions = holdsFiledMonth(ctx, periodStart, periodEnd) ? null : reductionsChoice(ctx, periodStart, periodEnd);

  return ok({
    periodStart,
    periodEnd,
    bookings: all.length,
    withoutReceipt: { count: without.length, entryIds: without },
    openBankLines: { count: openBankLinesIn(ctx, periodStart, periodEnd) },
    reversalMethods: reversalMethodFindings(ctx, periodStart, periodEnd),
    ziffern,
    drill,
    difference,
    inputDifference,
    turnoverWithoutCode: turnoverWithoutCodeOf(ctx, periodStart, periodEnd, textFor),
    correctionsOnOppositeSide: maskRows(oppositeSideOfPeriod(ctx, periodStart, periodEnd), textFor),
    acrossChange: linesAcrossChange(ctx, periodStart, periodEnd),
    checks: periodCheckRows(ctx, { periodStart, periodEnd, computed: ret, form: answer, textFor }),
    reductions,
    basis: answer.basis,
    ...(keptForm ? { kept: answer.kept, keptDifference: answer.keptDifference } : {}),
    keptNotices: keptNoticesFor(ctx, { periodStart, periodEnd }),
  });
}
