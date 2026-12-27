/**
 * F00 + D178 point 13, THE ÜBERSICHT'S CHART SERIES: `dashboard_series`, one pure read (P5).
 *
 * Two answers, both the ledger's own:
 *
 *  - **Money in and out per calendar month**, over the A19 bank accounts' ledger accounts (archived
 *    ones included: money that moved in the past moved). Posted entries only, base-currency columns
 *    only (§H-FX), and NETTED PER JOURNAL ENTRY: an entry whose bank lines net to +x is x in, to -x is
 *    x out, so a transfer between two own bank accounts (or a booking that debits and credits banks
 *    in one entry) is neither. The engine's own opening postings (A04's `opening-balances:*` and A19's
 *    `bank-opening:*` keys, the predicate G22's `booksStartOf` uses) and their reversals are not money
 *    that moved, so they are left out. Hence the identity the suite asserts: Σ in − Σ out equals the
 *    bank accounts' net Kontoblatt movement over the window, minus those opening postings.
 *  - **The top expense accounts of the range**, read off A08's Erfolgsrechnung (`computeIncomeStatement`),
 *    never a second classification: every `expense`-type line with a debit balance, largest first, the
 *    first `top` of them named and the rest one `otherExpensesMinor`, so Σ top + other equals
 *    `grossExpenseMinor`. An expense account with a CREDIT balance in the range (an Aufwandminderung, a
 *    stock change booked against material) is not a part of a ring; it is summed into
 *    `expenseReductionsMinor` (zero or negative), so gross + reductions equals the statement's expense
 *    total, `expenseTotalMinor`, and nothing is dropped.
 *
 * §H-TENANT: the bank-account list is A19's (workspace-fenced), and the one query of its own fences both
 * `journal_entry.workspace_id` and `account.workspace_id`, the A08 `aggregate` posture. Nothing is
 * written, nothing is cached, nothing is emitted; `test/dashboards/read-only.test.mjs` scans this
 * directory for write SQL like every other F00 file.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { computeIncomeStatement } from '../reports/index.js';
import { listBankAccounts } from '../banking/index.js';
import { BANK_OPENING_KEY_PREFIX } from '../banking/bankAccounts.js';
import { bankShares } from './bankShares.js';
import type { BankShareRow } from './bankShares.js';
import { moneyAtHand } from '../liquidity/index.js';
import { bookToday } from '../time/day.js';
import { shiftMonths, shiftMonthsEnd } from './compare.js';
import { resolveContactRef } from '../sales/contact.js';
import { setOffCosts } from '../purchase/setOffCosts.js';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * A04's opening-balance key namespace (`OPENING_KEY_PREFIX` in the ledger module), restated because this
 * directory reaches no ledger module (`test/dashboards/read-only.test.mjs`); the series suite pins the two
 * to each other, so they cannot drift.
 */
export const LEDGER_OPENING_KEY_PREFIX = 'opening-balances';

/** The longest window the series answers, in calendar months. Five years of bars is already a wall. */
export const SERIES_MAX_MONTHS = 60;

/** How many expense accounts are named by default, and the most a caller may ask for. */
export const SERIES_TOP_DEFAULT = 5;
export const SERIES_TOP_MAX = 12;

export interface DashboardSeriesInput {
  from: string;
  to: string;
  top?: number | undefined;
}

export interface SeriesMonth {
  /** `YYYY-MM`. */
  month: string;
  /** The month clipped to the range. */
  from: string;
  to: string;
  inMinor: number;
  outMinor: number;
}

export interface SeriesExpense {
  accountId: string;
  number: string;
  name: string;
  amountMinor: number;
}

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

function lastDayOf(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** Every calendar month `[from, to]` touches, each clipped to the range, or null past the cap. */
function monthsOf(from: string, to: string): { month: string; from: string; to: string }[] | null {
  const out: { month: string; from: string; to: string }[] = [];
  let year = Number(from.slice(0, 4));
  let month = Number(from.slice(5, 7));
  const endKey = to.slice(0, 7);
  for (;;) {
    const key = `${year}-${pad(month)}`;
    const start = `${key}-01`;
    const end = `${key}-${pad(lastDayOf(year, month))}`;
    out.push({ month: key, from: start < from ? from : start, to: end > to ? to : end });
    if (out.length > SERIES_MAX_MONTHS) return null;
    if (key === endKey) return out;
    month += 1;
    if (month > 12) {
      month = 1;
      year += 1;
    }
  }
}

/**
 * The engine's own opening postings, as a SQL predicate over `e` (the `booksStartOf` rule): A04's and
 * A19's opening keys under `source = 'import'`. Keyed on the reserved key namespaces, never on
 * `source = 'import'` alone, which any `post_entry` caller may choose.
 */
const OPENING_ENTRY = `(source = 'import' AND (idempotency_key LIKE ? OR idempotency_key LIKE ?))`;

/** The bank accounts' net per posted entry in the window, opening postings and their reversals left out. */
function entryNets(ctx: WorkspaceContext, ledgerIds: readonly string[], from: string, to: string): { date: string; net: number }[] {
  if (ledgerIds.length === 0) return [];
  const marks = ledgerIds.map(() => '?').join(', ');
  const openingKeys = [`${LEDGER_OPENING_KEY_PREFIX}:%`, `${BANK_OPENING_KEY_PREFIX}:%`];
  return ctx.store.db
    .prepare(
      `SELECT e.date AS date, COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) AS net
         FROM journal_line l
         JOIN journal_entry e ON e.id = l.entry_id
         JOIN account a ON a.id = l.account_id
        WHERE e.status = 'posted' AND e.workspace_id = ? AND a.workspace_id = ?
          AND e.date >= ? AND e.date <= ?
          AND l.account_id IN (${marks})
          AND NOT (e.source = 'import' AND (e.idempotency_key LIKE ? OR e.idempotency_key LIKE ?))
          AND NOT (e.source = 'reversal' AND e.reverses_entry_id IN
                   (SELECT id FROM journal_entry WHERE workspace_id = ? AND ${OPENING_ENTRY}))
        GROUP BY e.id`,
    )
    .all(ctx.workspaceId, ctx.workspaceId, from, to, ...ledgerIds, ...openingKeys, ctx.workspaceId, ...openingKeys) as {
    date: string;
    net: number;
  }[];
}

/** `dashboard_series`: the monthly money in and out, and the top expenses of the range (D178 point 13). */
export function dashboardSeries(ctx: WorkspaceContext, input: DashboardSeriesInput): Result {
  const { from, to } = input;
  if (typeof from !== 'string' || !ISO_DATE.test(from)) return err('invalid_input', { field: 'from' });
  if (typeof to !== 'string' || !ISO_DATE.test(to)) return err('invalid_input', { field: 'to' });
  if (from > to) return err('invalid_range', { from, to });
  const top = input.top ?? SERIES_TOP_DEFAULT;
  if (!Number.isInteger(top) || top < 1 || top > SERIES_TOP_MAX) {
    return err('invalid_input', { field: 'top', min: 1, max: SERIES_TOP_MAX });
  }
  const windows = monthsOf(from, to);
  if (windows === null) return err('range_too_long', { maxMonths: SERIES_MAX_MONTHS });

  // The expense split first: a workspace with no chart answers A08's own `needs_chart`.
  const statement = computeIncomeStatement(ctx, { periodStart: from, periodEnd: to });
  if (!statement.ok) return statement;
  const sections = statement.sections as { lines: { account: { id: string; number: string; name: string; type: string }; amountMinor: number }[] }[];
  const expenses: SeriesExpense[] = [];
  for (const section of sections) {
    for (const line of section.lines) {
      if (line.account.type !== 'expense') continue;
      // The statement states a contribution to profit (credit - debit); an expense is its negation.
      expenses.push({ accountId: line.account.id, number: line.account.number, name: line.account.name, amountMinor: -line.amountMinor });
    }
  }
  expenses.sort((a, b) => b.amountMinor - a.amountMinor || a.number.localeCompare(b.number));
  const expenseTotalMinor = expenses.reduce((sum, e) => sum + e.amountMinor, 0);
  const debits = expenses.filter((e) => e.amountMinor > 0);
  const grossExpenseMinor = debits.reduce((sum, e) => sum + e.amountMinor, 0);
  const expenseReductionsMinor = expenseTotalMinor - grossExpenseMinor;
  const topExpenses = debits.slice(0, top);
  const otherExpensesMinor = grossExpenseMinor - topExpenses.reduce((sum, e) => sum + e.amountMinor, 0);

  // The money in and out, per entry, then per month.
  const listed = listBankAccounts(ctx, { includeArchived: true });
  if (!listed.ok) return listed;
  const ledgerIds = [...new Set((listed.bankAccounts as { ledgerAccountId: string }[]).map((b) => b.ledgerAccountId))];
  const months: SeriesMonth[] = windows.map((w) => ({ ...w, inMinor: 0, outMinor: 0 }));
  const byMonth = new Map(months.map((m) => [m.month, m]));
  for (const row of entryNets(ctx, ledgerIds, from, to)) {
    const bucket = byMonth.get(row.date.slice(0, 7));
    if (bucket === undefined) continue; // structurally unreachable: the window covers every date queried.
    if (row.net > 0) bucket.inMinor += row.net;
    else if (row.net < 0) bucket.outMinor += -row.net;
  }

  // D186: the Erfolgsrechnung per month and the same months a year earlier, the bank balance at each
  // month end, and the expenses by vendor.
  const result = windows.map((w) => ({ month: w.month, ...monthResult(ctx, w), previousYear: monthResult(ctx, { from: shiftMonths(w.from, -12), to: shiftMonthsEnd(w.to, -12) }) }));
  const base = statement.baseCurrency as string;
  // The statement balances and the bank lines' counterparties are `list_bank_inbox`'s to read (`read_sales`):
  // a seat with `read_books` alone gets the ledger's series and these two parts as null, said in `omitted`.
  const readsLines = ctx.capabilities.assert('read_sales').ok;
  // `atHandMinor`: the money at hand (the books, every Bankkonto) at the month end, today for the running month.
  const today = bookToday(ctx);
  const balances = readsLines ? windows.map((w) => ({ month: w.month, ...balanceAt(ctx, base, w.to), atHandMinor: moneyAtHand(ctx, w.to > today ? today : w.to).totalMinor })) : null;
  const vendors = readsLines ? vendorExpenses(ctx, from, to, top, grossExpenseMinor) : null;

  return ok({
    workspaceId: ctx.workspaceId,
    from,
    to,
    currency: statement.baseCurrency,
    result,
    balances,
    topVendors: vendors?.top ?? null,
    otherVendorsMinor: vendors?.otherMinor ?? null,
    unattributedExpenseMinor: vendors?.unattributedMinor ?? null,
    ...(readsLines ? {} : { omitted: ['balances', 'topVendors'] }),
    bankAccounts: (listed.bankAccounts as unknown[]).length,
    months,
    totals: {
      inMinor: months.reduce((sum, m) => sum + m.inMinor, 0),
      outMinor: months.reduce((sum, m) => sum + m.outMinor, 0),
    },
    topExpenses,
    otherExpensesMinor,
    grossExpenseMinor,
    expenseReductionsMinor,
    expenseTotalMinor,
  });
}

// --- D186 ------------------------------------------------------------------------------------------

/** One window's Nettoerlöse and expense accounts' net (A08, the series' own expense rule); 0 when A08 refuses. */
function monthResult(ctx: WorkspaceContext, w: { from: string; to: string }): { revenueMinor: number; expenseMinor: number } {
  const statement = computeIncomeStatement(ctx, { periodStart: w.from, periodEnd: w.to });
  if (!statement.ok) return { revenueMinor: 0, expenseMinor: 0 };
  const sections = statement.sections as { key: string; subtotalMinor: number; lines: { account: { type: string }; amountMinor: number }[] }[];
  let expenseMinor = 0;
  for (const section of sections) for (const line of section.lines) if (line.account.type === 'expense') expenseMinor -= line.amountMinor;
  return { revenueMinor: sections.find((x) => x.key === 'netto_erloese')?.subtotalMinor ?? 0, expenseMinor };
}

/**
 * The base-currency Bankkonten at a month end: the bank by A39's balance line at the latest statement up
 * to `day` (null for an account with none: `bankMinor` is then null unless every account has one), and
 * the books on the same day each account was judged (the statement date), else at `day`.
 */
function balanceAt(ctx: WorkspaceContext, base: string, day: string): { date: string; bankMinor: number | null; bookedMinor: number } {
  const rows = ctx.store.db
    .prepare('SELECT id, name, iban, currency, ledger_account_id, opening_entry_id, archived FROM bank_account WHERE workspace_id = ? AND archived = 0 AND currency = ? ORDER BY id')
    .all(ctx.workspaceId, base) as BankShareRow[];
  let bank = 0;
  let booked = 0;
  let complete = rows.length > 0;
  let date = '';
  // Two Bankkonten on one ledger account share its books (`bankShares`), so no month end counts them twice.
  for (const share of bankShares(ctx, rows, day, day)) {
    booked += share.bookedMinor;
    if (share.bankMinor === null) complete = false;
    else {
      bank += share.bankMinor;
      const at = share.balance.statementDate;
      if (at !== null && at > date) date = at;
    }
  }
  return { date: date === '' ? day : date, bankMinor: complete ? bank : null, bookedMinor: booked };
}

/**
 * The expense accounts' net of the window by vendor. A vendor bill's entry is the bill's contact, and so is what a set-off
 * of an Anzahlung booked on its cost (A47); an entry a
 * bank line booked to accounts is the line's counterparty (the statement's name, else the payer). Entries
 * a later reversal cancels are left out. Names are matched case-blind; what neither source names is
 * `unattributedMinor` (gross expense less the attributed), so nothing is dropped silently.
 */
function vendorExpenses(
  ctx: WorkspaceContext,
  from: string,
  to: string,
  top: number,
  grossExpenseMinor: number,
): { top: { name: string; contactId: string | null; amountMinor: number }[]; otherMinor: number; unattributedMinor: number } {
  const notReversed = `NOT EXISTS (SELECT 1 FROM journal_entry r WHERE r.workspace_id = e.workspace_id AND r.reverses_entry_id = e.id AND r.status = 'posted')`;
  const expenseOf = `(SELECT COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) FROM journal_line l JOIN account a ON a.id = l.account_id AND a.workspace_id = e.workspace_id WHERE l.entry_id = e.id AND a.type = 'expense')`;
  const rows = ctx.store.db
    .prepare(
      `SELECT c.id AS contact, c.name AS name, ${expenseOf} AS amount
         FROM vendor_bill v
         JOIN journal_entry e ON e.workspace_id = v.workspace_id AND e.id = v.entry_id AND e.status = 'posted'
         JOIN contact c ON c.workspace_id = v.workspace_id AND c.id = v.contact_id
        WHERE v.workspace_id = ? AND e.date >= ? AND e.date <= ? AND ${notReversed}
       UNION ALL
       SELECT NULL AS contact, COALESCE(NULLIF(TRIM(dt.counterparty_name), ''), NULLIF(TRIM(t.payer_name), '')) AS name, ${expenseOf} AS amount
         FROM bank_line_decision d
         JOIN bank_txn t ON t.workspace_id = d.workspace_id AND t.id = d.bank_txn_id
         LEFT JOIN bank_txn_detail dt ON dt.workspace_id = t.workspace_id AND dt.bank_txn_id = t.id
         JOIN journal_entry e ON e.workspace_id = d.workspace_id AND e.id = d.entry_id AND e.status = 'posted'
        WHERE d.workspace_id = ? AND d.superseded_at IS NULL AND d.state = 'booked' AND d.target_kind = 'accounts'
          AND e.date >= ? AND e.date <= ? AND ${notReversed}`,
    )
    .all(ctx.workspaceId, from, to, ctx.workspaceId, from, to) as { contact: string | null; name: string | null; amount: number }[];
  const isExpense = ctx.store.db.prepare("SELECT 1 FROM account WHERE workspace_id = ? AND id = ? AND type = 'expense'");
  for (const c of setOffCosts(ctx, { asOf: to })) {
    if (c.date < from || isExpense.get(ctx.workspaceId, c.accountId) === undefined) continue;
    rows.push({ contact: c.contactId, name: resolveContactRef(ctx, c.contactId)?.name ?? null, amount: c.netBaseMinor });
  }
  const byName = new Map<string, { name: string; contactId: string | null; amountMinor: number }>();
  for (const r of rows) {
    // K1 (code critic finding 4): a posted bill keeps naming a merged-away vendor; it counts under the
    // SURVIVOR's name, so one merged party is one row.
    if (r.contact !== null) {
      const party = resolveContactRef(ctx, r.contact);
      if (party !== null && party.mergedFrom !== null) {
        r.contact = party.id;
        r.name = party.name;
      }
    }
    if (r.name === null || r.amount === 0) continue;
    const key = r.name.toLocaleLowerCase('de-CH');
    const hit = byName.get(key);
    if (hit === undefined) byName.set(key, { name: r.name, contactId: r.contact, amountMinor: r.amount });
    else {
      hit.amountMinor += r.amount;
      if (hit.contactId === null && r.contact !== null) {
        hit.contactId = r.contact;
        hit.name = r.name;
      }
    }
  }
  const ranked = [...byName.values()].filter((v) => v.amountMinor > 0).sort((a, b) => b.amountMinor - a.amountMinor || a.name.localeCompare(b.name));
  const attributed = ranked.reduce((sum, v) => sum + v.amountMinor, 0);
  const named = ranked.slice(0, top);
  return {
    top: named,
    otherMinor: attributed - named.reduce((sum, v) => sum + v.amountMinor, 0),
    unattributedMinor: Math.max(0, grossExpenseMinor - attributed),
  };
}
