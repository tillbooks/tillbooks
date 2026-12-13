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
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { IS_HEAD } from '../files/head.js';
import { LINE_STATE_EXPR, LINE_STATE_JOINS } from '../banking/bankLines.js';
import { STATEMENT_COVERS_SQL } from '../banking/bankInbox.js';
import { isRealIsoDay, vatFilingDueDate } from './dueDate.js';
import { vatDueDateFor } from './dueRule.js';
import { computeVatReturn, monthsOfVatPeriod } from './abrechnung.js';
import { resolveContactRef } from '../sales/contact.js';

export { VAT_DUE_EXTENSION_SCHEMA_SQL } from './dueExtensionSchema.js';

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

/** The first and last day of a `YYYY-Qn` / `YYYY-Hn` label, or null when the label is not one. */
function spanOf(label: string): { start: string; end: string } | null {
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
  if (span === null) return err('invalid_period', { field: 'period', expected: 'YYYY-Qn or YYYY-Hn, from 1995' });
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

/** One booking's receipt facts, by the Bank list's own rule (`list_bank_inbox` `needsReceipt`). */
export interface EntryReceipt {
  /** Current files on the entry and on the bank line it was booked from. */
  count: number;
  /**
   * No file AND the statement is not the voucher. A booking from a bank line is covered when every other
   * account it books is a statement-is-voucher account (`STATEMENT_COVERS_SQL`, the inbox's predicate); a
   * booking with no bank line has no statement to stand in, so it needs its receipt when it has none.
   */
  needsReceipt: boolean;
}

/** Each booking's receipts and whether it still needs one: ONE rule with the Bank list (point 5, 12.12.2026). */
export function receiptStatesOf(ctx: WorkspaceContext, entryIds: readonly string[]): Map<string, EntryReceipt> {
  const out = new Map<string, EntryReceipt>();
  if (entryIds.length === 0) return out;
  const onEntry = ctx.store.db.prepare(
    `SELECT COUNT(*) AS n FROM stored_file f
      WHERE f.workspace_id = ? AND ${IS_HEAD('f')} AND f.entity_kind = 'journal_entry' AND f.entity_id = ?`,
  );
  const onLine = ctx.store.db.prepare(
    `SELECT COUNT(*) AS n FROM stored_file f
      WHERE f.workspace_id = ? AND ${IS_HEAD('f')} AND f.entity_kind = 'bank_txn'
        AND f.entity_id IN (SELECT d.bank_txn_id FROM bank_line_decision d
                             WHERE d.workspace_id = ? AND d.entry_id = ? AND d.superseded_at IS NULL)`,
  );
  const covered = ctx.store.db.prepare(
    `SELECT EXISTS (
       SELECT 1 FROM bank_line_decision d
         JOIN bank_txn t ON t.id = d.bank_txn_id AND t.workspace_id = d.workspace_id
        WHERE d.workspace_id = ? AND d.entry_id = ? AND d.superseded_at IS NULL AND d.target_kind = 'accounts'
          AND ${STATEMENT_COVERS_SQL('d.entry_id', 't.bank_account_id', 't.workspace_id')}) AS c`,
  );
  for (const id of entryIds) {
    const a = (onEntry.get(ctx.workspaceId, id) as { n: number }).n;
    const b = (onLine.get(ctx.workspaceId, ctx.workspaceId, id) as { n: number }).n;
    const count = a + b;
    const statement = count === 0 && (covered.get(ctx.workspaceId, id) as { c: number }).c === 1;
    out.set(id, { count, needsReceipt: count === 0 && !statement });
  }
  return out;
}

/** How many receipt files each booking carries (`receiptStatesOf`'s count). */
export function receiptCountsOf(ctx: WorkspaceContext, entryIds: readonly string[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const [id, r] of receiptStatesOf(ctx, entryIds)) out.set(id, r.count);
  return out;
}

/** The bookings that still need a receipt by the Bank list's rule. */
export function entriesNeedingReceipt(ctx: WorkspaceContext, entryIds: readonly string[]): string[] {
  const states = receiptStatesOf(ctx, entryIds);
  return entryIds.filter((id) => states.get(id)?.needsReceipt === true);
}

/** Who a booking is with: the contact of the document it posts, else the bank line's counterparty. A merged
 *  contact reads as its survivor (the merge identity), never under the name it had before the merge. */
function counterpartyOf(ctx: WorkspaceContext, entryId: string): string | null {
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

/** Bank lines dated inside the period with no decision yet, on accounts in use (the inbox's own state rule). */
export function openBankLinesIn(ctx: WorkspaceContext, periodStart: string, periodEnd: string): number {
  const lineDate = `COALESCE(t.booking_date, t.value_date, substr(t.created_at, 1, 10))`;
  const row = ctx.store.db
    .prepare(
      `SELECT COUNT(*) AS n FROM bank_txn t ${LINE_STATE_JOINS('t')}
         JOIN bank_account a ON a.id = t.bank_account_id AND a.workspace_id = t.workspace_id AND a.archived = 0
        WHERE t.workspace_id = ? AND ${lineDate} >= ? AND ${lineDate} <= ? AND ${LINE_STATE_EXPR('t')} = 'open'`,
    )
    .get(ctx.workspaceId, periodStart, periodEnd) as { n: number };
  return row.n;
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
const TURNOVER_ZIFFERN = new Set(['200', '220', '221', '230', '289', '299']);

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

  const ret = computeVatReturn(ctx, { periodStart, periodEnd, perEntry: true });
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
  const receipts = receiptStatesOf(ctx, all);
  const counts = new Map([...receipts].map(([id, r]) => [id, r.count] as const));
  const without = all.filter((id) => receipts.get(id)?.needsReceipt === true);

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
  } | null = null;
  if (typeof input.code === 'string') {
    const line = lines.find((l) => l.code === input.code);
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
        receiptCount: counts.get(h.id) ?? 0,
        needsReceipt: receipts.get(h.id)?.needsReceipt === true,
        counterparty: counterpartyOf(ctx, h.id),
        baseMinor: figures[h.id]?.baseMinor ?? null,
        taxMinor: noTax ? null : (figures[h.id]?.taxMinor ?? null),
      })),
      sum,
    };
  }

  // The Differenz behind «Abstimmung offen» (round 4, the owner: "no dead ends"): the bookings whose 2200
  // movement the form does not carry, each with its share. The shares come from the return itself
  // (`reconciliation.driftByEntry`), so they sum to the difference; any rest is `unattributedMinor`.
  const rec = (ret as unknown as { reconciliation?: { applicable: boolean; driftMinor: number; driftByEntry?: Record<string, number> } }).reconciliation;
  let difference: {
    differenceMinor: number;
    total: number;
    rows: (EntryHead & { amountMinor: number })[];
    unattributedMinor: number;
  } | null = null;
  if (rec !== undefined && rec.applicable && rec.driftMinor !== 0) {
    const head = ctx.store.db.prepare('SELECT id, date, ref, description FROM journal_entry WHERE workspace_id = ? AND id = ?');
    const rows = Object.entries(rec.driftByEntry ?? {})
      .map(([id, amountMinor]) => {
        const h = head.get(ctx.workspaceId, id) as EntryHead | undefined;
        return h === undefined ? null : { ...h, amountMinor };
      })
      .filter((r): r is EntryHead & { amountMinor: number } => r !== null)
      .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const attributed = rows.reduce((a, r) => a + r.amountMinor, 0);
    difference = {
      differenceMinor: rec.driftMinor,
      total: rows.length,
      rows: rows.slice(0, VAT_DRILL_PAGE_MAX),
      unattributedMinor: rec.driftMinor - attributed,
    };
  }

  return ok({
    periodStart,
    periodEnd,
    bookings: all.length,
    withoutReceipt: { count: without.length, entryIds: without },
    openBankLines: { count: openBankLinesIn(ctx, periodStart, periodEnd) },
    ziffern,
    drill,
    difference,
  });
}
