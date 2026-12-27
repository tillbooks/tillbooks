/**
 * A08, the financial statements: Saldenbilanz, Bilanz, Erfolgsrechnung and Kontoblatt as pure read
 * models over the journal A02 wrote (Pattern P5).
 *
 * A08 ADDS NO MUTATION. There is no `INSERT`, `UPDATE` or `DELETE` anywhere in this module and no
 * table belongs to it; every figure is recomputed from `journal_entry` + `journal_line` on each
 * call, so a statement cannot drift from the ledger the way a cached total can. That absence is the
 * §7 tripwire, and `test/reports/surface.test.mjs` holds it up by counting rows before and after
 * every read.
 *
 * ## What the reconciliation flags do and do not catch
 *
 * A07 shipped four filing-grade defects that every one of them reported `reconciled: true`, because
 * the check summed the same numbers it had just distributed. So each flag below says what it is
 * comparing, and none of them is a restatement of the thing it checks:
 *
 *  - `debitEqualsCredit` (Saldenbilanz). Close to an IDENTITY and worth little on its own: `postEntry`
 *    refuses an unbalanced entry, so any book written through the product satisfies it by
 *    construction. It earns its place as a guard on the paths that DO NOT go through `postEntry`: a
 *    restored file, a migration, a future importer. Treat a red one as a corrupt database rather
 *    than a reporting bug.
 *  - `closingTiesToLedger` (Saldenbilanz and Kontoblatt). Genuinely two derivations. The report
 *    builds a closing balance as `opening + debit - credit`, from a windowed aggregate and a carry;
 *    the check reads a CUMULATIVE aggregate with its own date fence. They agree only if both fences
 *    are right, so an off-by-one on a period boundary shows. It CANNOT catch an error common to both
 *    queries (a wrong `status` filter, a wrong tenant fence): those are what the tests are for. And
 *    there is deliberately no second "the opening column ties out" flag beside it, because
 *    `closing == cumulative` and `opening == cumulative - movement` are one equation rearranged.
 *  - `aktivenEqualPassiven` (Bilanz). NOT an identity here, and this is the flag that carries real
 *    weight: it holds only if every account reached exactly one section AND the two computed equity
 *    positions really do capture the whole result. A section-map bug that drops one account breaks
 *    it immediately.
 *  - `ledgerNetsToZero` (Bilanz). One aggregate over every posted line, with no section map in the
 *    way. Read it TOGETHER with the flag above: if the ledger nets to zero but Aktiven and Passiven
 *    disagree, the bug is in this file's bucketing, not in the books. If both are red, the database
 *    is.
 *  - `resultTiesToLedger` (Erfolgsrechnung). The Reingewinn built by summing the eleven positions,
 *    against an aggregate taken by account TYPE with no number ranges involved. That is a real
 *    second opinion: it is exactly the comparison that catches a position rendered twice, which was
 *    one of A07's four. It is the ONE flag here that NO database state can turn red, and that is a
 *    property of it rather than a gap in the tests: both derivations read the same population under
 *    the same fences, so they can only disagree if this file's arithmetic is wrong. Measured, not
 *    assumed: adding every position to a second section as well drives it to `false` on the
 *    ordinary fixture (reingewinn 1'080'000 against a ledger saying 540'000). Read it as a
 *    self-check on the bucketing, never as evidence about the data.
 *  - `everyAccountClassifiedOnce` / `everyAccountRenderedOnce` (all three statements). Counts the
 *    accounts the LEDGER says belong on the report against the account-backed lines actually
 *    rendered, in one grouped query with no section map in the way. A drop and a duplicate are the
 *    two defects that survive every total-level check, because the total moves with them.
 *
 * ALL OF THIS USED TO BE UNTESTED. Every A08 assertion was `assert.equal(reconciles, true)` and not
 * one had ever observed a flag as `false`, so all four survived being replaced by the literal
 * `true`. They were unexercised rather than fake, and the reason they looked unreachable is that the
 * `posted_immutable` triggers refuse a `DELETE` of a posted line and an `INSERT` into a posted
 * entry. They do not refuse what an IMPORTER does: write the entry as a draft, write its lines, flip
 * it to posted. That is the "corrupt database" the first bullet names, `test/reports/support.mjs`
 * now builds it, and six of the seven flags are observed red against it.
 *
 * A green reconciliation is evidence about coverage and about the date fences. It is not evidence
 * that an account sits in the RIGHT section: a chart where 6800 was filed under Personalaufwand
 * would foot, tie out, and be wrong. The section map is held by fixture instead
 * (`test/reports/or-structure.test.mjs`), against the OR text itself.
 *
 * NOR is it evidence that the report is about the right ROWS. Every flag above compares two
 * derivations over the same population, so a fence that is wrong in both is invisible to all of
 * them: that is exactly how a closed year's Erfolgsrechnung read all zeroes with both of its flags
 * green (the closing entry zeroed the accounts, and the independent check dutifully agreed that
 * nothing was nothing). What catches that class is a fixture that knows what the year actually held,
 * which is what `test/reports/statements.test.mjs` now carries for the close.
 *
 * ## Which statements see the closing entry
 *
 * A03 posts a `source='close'` entry on the last day of a closed fiscal year. The **Erfolgsrechnung
 * excludes it** and every flag it reports takes the same fence (see `computeIncomeStatement`). The
 * other three read a year AS IT WAS CLOSED FROM (D331): the closing entry of the fiscal year the
 * reported day lies in stays out, every earlier one stays in, because its result stands on 2970 by
 * then. So the Bilanz of 31.12. shows the result of the year before the seal and after it, and the
 * one of 1.1. shows it carried. The company may choose the closing entry in the Saldenbilanz and the
 * Kontoblatt (`reports.trial_closing_entry` = `after`); the Bilanz has no such choice, because OR
 * Art. 959a Abs. 2 Ziff. 3 lit. g asks for the result of the year. What a report leaves out is named
 * in the answer (`closingEntryLeftOut`).
 *
 * ## An earlier year nobody closed yet
 *
 * Until its close the result of a year stays on the income and expense accounts. The Saldenbilanz and
 * the Kontoblatt open those accounts at the start of the fiscal year of the first day all the same,
 * and what stands before it is ONE line, the Bilanz's own `ergebnisvortrag` (D331,
 * `reports.open_prior_year`). A window over two fiscal years restarts nothing inside it; an earlier
 * year in it that is closed shows its closing entry as movement, so its result stands on 2970.
 *
 * ## Signs, stated once
 *
 * The ledger is debit-positive: a line's contribution is `base_debit_minor - base_credit_minor`.
 * The three read models present that differently and deliberately:
 *
 *  - **Saldenbilanz and Kontoblatt** stay RAW debit-positive. They are working papers, and a
 *    bookkeeper reading a Saldenbilanz wants the ledger's own sign.
 *  - **Bilanz** presents each line positive on its OWN side: `debit - credit` on the Aktiven,
 *    `credit - debit` on the Passiven. Printing the raw net would show every liability as negative,
 *    and the statement would still foot, because the error cancels inside the Passiven total.
 *  - **Erfolgsrechnung** presents every position as its CONTRIBUTION TO PROFIT, `credit - debit`.
 *    Revenue is positive, expense is negative, and `reingewinnMinor` is the plain sum. This is the
 *    one convention under which the three MIXED positions of OR Art. 959b Abs. 2 (Ziff. 7, 8 and 9
 *    each name an Aufwand AND an Ertrag) have an unambiguous value. A `Math.abs` anywhere in here
 *    would declare a loss as a profit, which is the shape of the sign defect A07 shipped, so the
 *    sections carry a `nature` for a GUI to flip the DISPLAY sign and the figure itself is never
 *    made positive.
 *
 * ## Money is read in the BASE currency, always
 *
 * Every sum is over `base_debit_minor` / `base_credit_minor` (§H-FX), never the transaction amounts.
 * A statement is what the BOOKS hold. Summing `debit_minor` on a EUR entry would print euros under a
 * franc heading and foot perfectly, because both legs carry the same wrong unit.
 */

import type { WorkspaceContext } from '../context.js';
import { entryTextFor } from '../settlement/entryText.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { requireDate, requireString, optionalId } from '../ledger/inputGuards.js';
import { fiscalYearOf } from '../ledger/periods.js';
import { baseCurrencyOf } from '../fx/rates.js';
import type { AccountType } from '../accounts/kmuSeed.js';
import {
  BILANZ_SECTIONS,
  COMPUTED_EQUITY_LINES,
  ERFOLG_SECTIONS,
  KMU_CLASS_LABELS,
  bilanzPlace,
  erfolgSectionFor,
  kmuClassOf,
} from './sections.js';
import type { BilanzSide, SectionLabels } from './sections.js';
import { getSetting } from '../settings/settings.js';
import { listRegisters } from '../cash/registers.js';
import { IMPLICIT_BANK_ACCOUNT_NUMBER } from '../cash/book/moneyAccounts.js';

/** The four report kinds, single-sourced (§H-ENUM) so `export_statement` cannot invent a fifth. */
export const STATEMENT_KINDS: readonly string[] = ['trial', 'balance', 'income', 'ledger'];

/**
 * The one `groupBy` value A08 can honour today (§6b).
 *
 * The spec's alternate groupings re-bucket by an account-level `select`/`multiselect` custom field,
 * which is A01 §6b + G00 and does not exist: there is no `custom_field_values` table in the schema.
 * So any other value is REJECTED as unsupported rather than silently ignored, the same shape
 * `list_payments` uses for its reserved `savedViewId`. Accepting and ignoring it would hand back a
 * KMU-grouped report under a management-view label, which is worse than a refusal.
 */
export const SUPPORTED_GROUP_BY: readonly string[] = ['kmu'];

interface AccountRow {
  id: string;
  number: string;
  name: string;
  type: AccountType;
  /** D283 point 5 (OR Art. 959a Abs. 4): `owners`, `participations`, or null. */
  related_party: string | null;
}

interface AggregateRow {
  account_id: string;
  debit: number;
  credit: number;
}

/** The calendar day before an ISO `YYYY-MM-DD`. Pure date arithmetic, no wall-clock read. */
function dayBefore(isoDate: string): string {
  const d = new Date(`${isoDate}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

/**
 * D283 point 5: the wording of the OR Art. 959a Abs. 4 positions per side (a receivable on the Aktiven, a payable on
 * the Passiven), from the article's own words: "Forderungen und Verbindlichkeiten gegenüber direkt oder indirekt
 * Beteiligten und Organen sowie gegenüber Unternehmen, an denen direkt oder indirekt eine Beteiligung besteht".
 */
const RELATED_PARTY_ORDER = ['owners', 'participations'];
const RELATED_PARTY_LABELS: Record<string, Record<BilanzSide, SectionLabels>> = {
  owners: {
    aktiven: { de: 'davon Forderungen gegenüber Beteiligten und Organen', fr: 'dont créances envers les détenteurs de participations et les organes', it: 'di cui crediti verso partecipanti e organi', en: 'of which receivables from shareholders and governing bodies' },
    passiven: { de: 'davon Verbindlichkeiten gegenüber Beteiligten und Organen', fr: 'dont dettes envers les détenteurs de participations et les organes', it: 'di cui debiti verso partecipanti e organi', en: 'of which payables to shareholders and governing bodies' },
  },
  participations: {
    aktiven: { de: 'davon Forderungen gegenüber Beteiligungen', fr: 'dont créances envers des participations', it: 'di cui crediti verso partecipazioni', en: 'of which receivables from participations' },
    passiven: { de: 'davon Verbindlichkeiten gegenüber Beteiligungen', fr: 'dont dettes envers des participations', it: 'di cui debiti verso partecipazioni', en: 'of which payables to participations' },
  },
};

/** Every account in the workspace, by id. §H-TENANT: fenced on `workspace_id`. */
function chartOf(ctx: WorkspaceContext): Map<string, AccountRow> {
  const rows = ctx.store.db
    .prepare('SELECT id, number, name, type, related_party FROM account WHERE workspace_id = ? ORDER BY number')
    .all(ctx.workspaceId) as AccountRow[];
  return new Map(rows.map((row) => [row.id, row]));
}

/**
 * The window every aggregate below is taken over.
 *
 * `excludeClose` drops `source='close'` entries, which ONLY the Erfolgsrechnung asks for. See
 * `computeIncomeStatement` for why it is not the default, and why the Bilanz must never set it.
 */
interface Window {
  from?: string;
  to: string;
  excludeClose?: boolean;
  /** Leave out the closing entry dated on or after this day, and its reversal (D331): the year `to` lies in. */
  closeOutFrom?: string;
  /** Income and expense accounts count from this day only (D331); every other account counts from the start. */
  resultFrom?: string;
}

/** The `source='close'` fence, written once so the three queries that take it cannot disagree. */
const NOT_A_CLOSE_ENTRY = "e.source != 'close'";

/**
 * D331: the closing entries dated on or after the bound day stay out. The mirror of one, which only a book of before D328
 * can hold, is an ordinary entry of the year it stands in: the next close carries it too, and it is taken back in the
 * journal (A08 §12), so no report hides it.
 */
const CLOSE_OUT_FROM = "NOT (e.source = 'close' AND e.date >= ?)";

/** Which entries a balance through a day counts (D331). `{}` is the ledger as it stands. */
type Cut = Pick<Window, 'closeOutFrom' | 'resultFrom'>;

function cutClauses(cut: Cut, clauses: string[], params: string[]): void {
  if (cut.closeOutFrom !== undefined) {
    clauses.push(CLOSE_OUT_FROM);
    params.push(cut.closeOutFrom);
  }
  if (cut.resultFrom !== undefined) {
    clauses.push("(a.type NOT IN ('income', 'expense') OR e.date >= ?)");
    params.push(cut.resultFrom);
  }
}

/**
 * Posted debit/credit totals per account over a date window, in BASE currency.
 *
 * `from` absent means "everything up to `to`", which is how a cumulative balance is taken. Both
 * `account.workspace_id` and `journal_entry.workspace_id` are fenced: the two are the same tenant
 * for every row a writer produced, and asserting both means neither alone is load-bearing.
 *
 * THAT LAST CLAIM IS NOW MEASURED, because it is the kind of claim that is usually wrong. Deleting
 * this function's tenant fences and running the A08 suite: 0 failures. Deleting `chartOf`'s instead:
 * also 0 failures. Deleting BOTH: 5 failures. So the two really are defence in depth rather than one
 * fence and one decoration, and the reason neither can be killed alone is structural: a leaked
 * aggregate row is only ever read back by `netOf(agg, account.id)` for an account `chartOf` returned,
 * and a leaked chart account finds no row in a fenced aggregate, so it nets to zero and is skipped.
 *
 * The queries that do NOT have a partner are a different matter and each one is killable on its own:
 * `resultByType` (2 failures), `countBalanceSheetAccounts` (22), and the Kontoblatt's account lookup
 * (1). `ledgerNetThrough` was the exception and was untested until `tenant.test.mjs` grew a neighbour
 * whose ledger does not net to zero, because a balanced neighbour summed into a balanced book still
 * nets to zero and hides a dead fence completely.
 */
function aggregate(ctx: WorkspaceContext, window: Window): Map<string, AggregateRow> {
  const clauses = ["e.status = 'posted'", 'e.workspace_id = ?', 'a.workspace_id = ?', 'e.date <= ?'];
  const params: string[] = [ctx.workspaceId, ctx.workspaceId, window.to];
  if (window.from !== undefined) {
    clauses.push('e.date >= ?');
    params.push(window.from);
  }
  if (window.excludeClose === true) clauses.push(NOT_A_CLOSE_ENTRY);
  cutClauses(window, clauses, params);
  const rows = ctx.store.db
    .prepare(
      `SELECT l.account_id AS account_id,
              COALESCE(SUM(l.base_debit_minor), 0) AS debit,
              COALESCE(SUM(l.base_credit_minor), 0) AS credit
         FROM journal_line l
         JOIN journal_entry e ON e.id = l.entry_id
         JOIN account a ON a.id = l.account_id
        WHERE ${clauses.join(' AND ')}
        GROUP BY l.account_id`,
    )
    .all(...params) as AggregateRow[];
  return new Map(rows.map((row) => [row.account_id, row]));
}

/** Debit minus credit for an account in an aggregate, or 0 when it did not move. */
function netOf(agg: Map<string, AggregateRow>, accountId: string): number {
  const row = agg.get(accountId);
  return row === undefined ? 0 : row.debit - row.credit;
}

/**
 * The posted net of every income and expense account in a window, taken by TYPE.
 *
 * The INDEPENDENT derivation of the result: no section map, no number ranges, no per-account
 * grouping. Returned as a contribution to profit (`credit - debit`), which is the Erfolgsrechnung's
 * convention.
 */
function resultByType(ctx: WorkspaceContext, window: Window): number {
  const clauses = [
    "e.status = 'posted'",
    'e.workspace_id = ?',
    'a.workspace_id = ?',
    "a.type IN ('income', 'expense')",
    'e.date <= ?',
  ];
  const params: string[] = [ctx.workspaceId, ctx.workspaceId, window.to];
  if (window.from !== undefined) {
    clauses.push('e.date >= ?');
    params.push(window.from);
  }
  if (window.excludeClose === true) clauses.push(NOT_A_CLOSE_ENTRY);
  cutClauses(window, clauses, params);
  const row = ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(l.base_credit_minor - l.base_debit_minor), 0) AS net
         FROM journal_line l
         JOIN journal_entry e ON e.id = l.entry_id
         JOIN account a ON a.id = l.account_id
        WHERE ${clauses.join(' AND ')}`,
    )
    .get(...params) as { net: number };
  return row.net;
}

/** The whole posted ledger's net through a date. Zero in any book double entry actually produced. */
function ledgerNetThrough(ctx: WorkspaceContext, to: string): number {
  const row = ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) AS net
         FROM journal_line l
         JOIN journal_entry e ON e.id = l.entry_id
         JOIN account a ON a.id = l.account_id
        WHERE e.status = 'posted' AND e.workspace_id = ? AND a.workspace_id = ? AND e.date <= ?`,
    )
    .get(ctx.workspaceId, ctx.workspaceId, to) as { net: number };
  return row.net;
}

/** The workspace's fiscal-year start as `MM-DD`, defaulting to the calendar year (A00). */
function fiscalYearStartOf(ctx: WorkspaceContext): string {
  const row = ctx.store.db
    .prepare('SELECT fiscal_year_start FROM workspace WHERE id = ?')
    .get(ctx.workspaceId) as { fiscal_year_start: string } | undefined;
  return row?.fiscal_year_start ?? '01-01';
}

/** The first day of the fiscal year a date falls in. */
function fiscalYearStartFor(ctx: WorkspaceContext, date: string): string {
  const monthDay = fiscalYearStartOf(ctx);
  return `${fiscalYearOf(date, monthDay)}-${monthDay}`;
}

/** `needs_chart` (P9): a workspace with no accounts cannot produce a statement, and says so. */
function requireChart(ctx: WorkspaceContext): Result | null {
  const row = ctx.store.db
    .prepare('SELECT COUNT(*) AS n FROM account WHERE workspace_id = ?')
    .get(ctx.workspaceId) as { n: number };
  return row.n === 0 ? err('needs_chart') : null;
}

/** A `{periodStart, periodEnd}` pair: both real calendar dates, in order. */
function requirePeriod(input: { periodStart?: unknown; periodEnd?: unknown }, prefix = ''): Result | null {
  const guard =
    requireDate(input.periodStart, `${prefix}periodStart`) ?? requireDate(input.periodEnd, `${prefix}periodEnd`);
  if (guard) return guard;
  if ((input.periodStart as string) > (input.periodEnd as string)) {
    return err('invalid_period', { periodStart: input.periodStart, periodEnd: input.periodEnd });
  }
  return null;
}

/** `groupBy` (§6b): absent or `'kmu'` today; anything else is an honest refusal, never ignored. */
function requireGroupBy(groupBy: unknown): Result | null {
  const guard = optionalId(groupBy, 'groupBy');
  if (guard) return guard;
  if (groupBy === undefined || SUPPORTED_GROUP_BY.includes(groupBy as string)) return null;
  return err('unsupported_group_by', {
    groupBy,
    supported: SUPPORTED_GROUP_BY,
    reason: 'account-level custom fields are a G00 capability and do not exist yet',
  });
}

/** The account identity every report row carries, so a caller can drill without a second read. */
function accountRef(account: AccountRow) {
  return { id: account.id, number: account.number, name: account.name, type: account.type };
}

/**
 * One account whose figure in the report differs from an independent query over the same journal (A08 §11). Both
 * figures carry the report's own sign, so a reader compares like with like.
 */
export interface MismatchedAccount {
  account: { id: string; number: string; name: string; type: AccountType };
  reportMinor: number;
  journalMinor: number;
  differenceMinor: number;
}

function mismatch(account: AccountRow, reportMinor: number, journalMinor: number): MismatchedAccount {
  return { account: accountRef(account), reportMinor, journalMinor, differenceMinor: reportMinor - journalMinor };
}

/** Present only when an account can be named: an absent field is not a claim that every account was compared. */
function namedMismatches(list: readonly MismatchedAccount[]): { mismatchedAccounts?: readonly MismatchedAccount[] } {
  return list.length === 0 ? {} : { mismatchedAccounts: list };
}

/** Every account of the chart whose rendered figure is not what the independent query says. */
function compareToJournal(
  chart: ReadonlyMap<string, AccountRow>,
  rendered: ReadonlyMap<string, number>,
  journal: ReadonlyMap<string, number>,
): MismatchedAccount[] {
  const out: MismatchedAccount[] = [];
  for (const account of chart.values()) {
    const reportMinor = rendered.get(account.id) ?? 0;
    const journalMinor = journal.get(account.id) ?? 0;
    if (reportMinor !== journalMinor) out.push(mismatch(account, reportMinor, journalMinor));
  }
  return out;
}

// --- US-A08.1, Saldenbilanz ----------------------------------------------------------------------

export interface TrialBalanceInput {
  periodStart: string;
  periodEnd: string;
  compareTo?: { periodStart: string; periodEnd: string };
  groupBy?: string;
}

/**
 * D331: how the Saldenbilanz and the Kontoblatt read the turn of a year. `ledger` is the raw journal: for a reader that
 * wants what an account HOLDS (a guard, the cutover controls), never what a year brought.
 */
export interface StatementView {
  ledger?: boolean;
}

const OPEN_PRIOR_YEAR = 'reports.open_prior_year';
const CLOSING_ENTRY = 'reports.trial_closing_entry';

function cutOf(ctx: WorkspaceContext, from: string, to: string, view: StatementView, closingEntry?: string): Cut {
  if (view.ledger === true) return {};
  return {
    ...((closingEntry ?? getSetting<string>(ctx, CLOSING_ENTRY)) === 'after' ? {} : { closeOutFrom: fiscalYearStartFor(ctx, to) }),
    ...(getSetting<string>(ctx, OPEN_PRIOR_YEAR) === 'run_on' ? {} : { resultFrom: fiscalYearStartFor(ctx, from) }),
  };
}

/** The entries of the close a report through `to` leaves out, so no reader has to guess why 2970 differs from the journal. */
function closingEntryLeftOut(ctx: WorkspaceContext, cut: Cut, to: string, accountId?: string): { closingEntryLeftOut?: { date: string; entryIds: string[] } } {
  if (cut.closeOutFrom === undefined) return {};
  const rows = ctx.store.db
    .prepare(
      `SELECT e.id AS id, e.date AS date FROM journal_entry e
        WHERE e.workspace_id = ? AND e.status = 'posted' AND e.source = 'close' AND e.date >= ? AND e.date <= ?
          ${accountId === undefined ? '' : 'AND EXISTS (SELECT 1 FROM journal_line l WHERE l.entry_id = e.id AND l.account_id = ?)'}
        ORDER BY e.date, e.rowid`,
    )
    .all(ctx.workspaceId, cut.closeOutFrom, to, ...(accountId === undefined ? [] : [accountId])) as { id: string; date: string }[];
  const last = rows.at(-1);
  return last === undefined ? {} : { closingEntryLeftOut: { date: last.date, entryIds: rows.map((row) => row.id) } };
}

/**
 * The Saldenbilanz: every account's opening, period debit, period credit and closing.
 *
 * Rows are limited to accounts that actually carry something (an opening, a movement, or a closing
 * balance). A chart's worth of zero rows is not "the structure", it is noise: the statutory
 * structure lives on the Bilanz and the Erfolgsrechnung, which do render their sections at zero.
 */
export function computeTrialBalance(ctx: WorkspaceContext, input: TrialBalanceInput, view: StatementView = {}): Result {
  const guard = requirePeriod(input) ?? requireGroupBy(input.groupBy);
  if (guard) return guard;
  if (input.compareTo !== undefined) {
    const compareGuard = requirePeriod(input.compareTo, 'compareTo.');
    if (compareGuard) return compareGuard;
  }
  const chartGuard = requireChart(ctx);
  if (chartGuard) return chartGuard;

  const chart = chartOf(ctx);
  const openingTo = dayBefore(input.periodStart);
  const cut = cutOf(ctx, input.periodStart, input.periodEnd, view);
  const opening = aggregate(ctx, { to: openingTo, ...cut });
  const movement = aggregate(ctx, { from: input.periodStart, to: input.periodEnd, ...cut });
  // The independent second derivation: a CUMULATIVE aggregate with its own date fence, against which
  // `opening + debit - credit` is checked. See the reconciliation note at the top of this file.
  const cumulative = aggregate(ctx, { to: input.periodEnd, ...cut });
  const compareCut = input.compareTo === undefined ? {} : cutOf(ctx, input.compareTo.periodStart, input.compareTo.periodEnd, view);
  const compare =
    input.compareTo === undefined ? null : aggregate(ctx, { to: input.compareTo.periodEnd, ...compareCut });

  const rows: Record<string, unknown>[] = [];
  const totals = { openingMinor: 0, debitMinor: 0, creditMinor: 0, closingMinor: 0 };
  let closingTies = true;
  const mismatched: MismatchedAccount[] = [];
  let compareTotalMinor = 0;

  for (const account of chart.values()) {
    const openingMinor = netOf(opening, account.id);
    const move = movement.get(account.id);
    const debitMinor = move?.debit ?? 0;
    const creditMinor = move?.credit ?? 0;
    const closingMinor = openingMinor + debitMinor - creditMinor;
    // An account that only the comparison carries has a row too, or the comparison's total misses it (D331).
    const compareClosingMinor = compare === null ? undefined : netOf(compare, account.id);
    if (openingMinor === 0 && debitMinor === 0 && creditMinor === 0 && closingMinor === 0 && (compareClosingMinor ?? 0) === 0) continue;

    if (closingMinor !== netOf(cumulative, account.id)) {
      closingTies = false;
      mismatched.push(mismatch(account, closingMinor, netOf(cumulative, account.id)));
    }

    totals.openingMinor += openingMinor;
    totals.debitMinor += debitMinor;
    totals.creditMinor += creditMinor;
    totals.closingMinor += closingMinor;

    compareTotalMinor += compareClosingMinor ?? 0;
    rows.push({
      account: accountRef(account),
      kmuClass: kmuClassOf(account.number),
      openingMinor,
      debitMinor,
      creditMinor,
      closingMinor,
      ...(compareClosingMinor !== undefined
        ? { compareClosingMinor, deltaMinor: closingMinor - compareClosingMinor }
        : {}),
    });
  }

  const priorYears = openPriorYears(ctx, cut, input.compareTo === undefined ? null : compareCut);
  if (priorYears !== null) {
    totals.openingMinor += priorYears.openingMinor;
    totals.closingMinor += priorYears.closingMinor;
    compareTotalMinor += priorYears.compareClosingMinor ?? 0;
  }
  // D331: the comparison is checked like the rest. Double entry nets a whole ledger to zero through any day.
  const comparisonTiesToLedger = input.compareTo === undefined || compareTotalMinor === ledgerNetThrough(ctx, input.compareTo.periodEnd);

  // There is NO separate "the opening column ties out" flag, and its absence is deliberate. Closing
  // is defined as `opening + debit - credit`, so `closing == cumulative` and
  // `opening == cumulative - (debit - credit)` are the same equation rearranged: reporting both
  // would be one check wearing two badges, which is exactly the kind of padded reconciliation A07's
  // critic found. `closingTiesToLedger` validates the opening carry too.
  const debitEqualsCredit = totals.debitMinor === totals.creditMinor;
  const everyAccountRenderedOnce = rows.length === countTrialBalanceAccounts(ctx, input, cut, compareCut);
  // The rows and the line of the open years together are the whole ledger, so nothing the cut took out is lost.
  const totalTies = totals.closingMinor === ledgerNetThrough(ctx, input.periodEnd);
  return ok({
    period: { start: input.periodStart, end: input.periodEnd },
    ...(input.compareTo !== undefined ? { compareTo: { start: input.compareTo.periodStart, end: input.compareTo.periodEnd } } : {}),
    baseCurrency: baseCurrencyOf(ctx),
    groupBy: input.groupBy ?? 'kmu',
    rows,
    ...(priorYears === null ? {} : { priorYears }),
    groups: groupByKmuClass(rows, compare !== null, priorYears),
    totals:
      compare === null
        ? totals
        : { ...totals, compareClosingMinor: compareTotalMinor, deltaMinor: totals.closingMinor - compareTotalMinor },
    noActivity: rows.length === 0 && priorYears === null,
    ...closingEntryLeftOut(ctx, cut, input.periodEnd),
    reconciles: debitEqualsCredit && closingTies && totalTies && everyAccountRenderedOnce && comparisonTiesToLedger,
    reconciliation: {
      debitEqualsCredit,
      closingTiesToLedger: closingTies && totalTies,
      everyAccountRenderedOnce,
      ...(compare === null ? {} : { comparisonTiesToLedger }),
    },
    ...namedMismatches(mismatched),
  });
}

/** The one line for the result of earlier fiscal years nobody closed (D331), debit-positive like every row beside it. */
export interface PriorYearsLine {
  key: 'ergebnisvortrag';
  labels: SectionLabels;
  cite: string;
  kmuClass: string;
  openingMinor: number;
  debitMinor: 0;
  creditMinor: 0;
  closingMinor: number;
  compareClosingMinor?: number;
  deltaMinor?: number;
}

/** What the cut left out of the income and expense accounts: the Bilanz's own `ergebnisvortrag`, read by account type. */
function openPriorYears(ctx: WorkspaceContext, cut: Cut, compareCut: Cut | null): PriorYearsLine | null {
  const before = (c: Cut): number => (c.resultFrom === undefined ? 0 : -resultByType(ctx, { to: dayBefore(c.resultFrom) }) + 0);
  const openingMinor = before(cut);
  const compareClosingMinor = compareCut === null ? undefined : before(compareCut);
  if (openingMinor === 0 && (compareClosingMinor ?? 0) === 0) return null;
  const def = COMPUTED_EQUITY_LINES.find((line) => line.key === 'ergebnisvortrag')!;
  return {
    key: 'ergebnisvortrag',
    labels: def.labels,
    cite: def.cite,
    kmuClass: '2',
    openingMinor,
    debitMinor: 0,
    creditMinor: 0,
    closingMinor: openingMinor,
    ...(compareClosingMinor === undefined ? {} : { compareClosingMinor, deltaMinor: openingMinor - compareClosingMinor }),
  };
}

/**
 * How many accounts BELONG on the Saldenbilanz for a window, counted in grouped queries of their own.
 *
 * The predicate is the row-inclusion rule stated in SQL rather than in the loop above: an account
 * earns a row when it closes at something, when it moved inside the window, or when the comparison
 * closes at something. Compared against `rows.length` this is the coverage check, and it is what
 * catches an account the report never reached (a tenant fence that quietly excluded it, a chart read
 * that missed it). Neither a drop nor a duplicate moves any TOTAL on its own, which is why the totals
 * cannot be asked about it.
 */
function countTrialBalanceAccounts(ctx: WorkspaceContext, input: TrialBalanceInput, cut: Cut, compareCut: Cut): number {
  const seen = new Set<string>();
  const take = (to: string, c: Cut, movedFrom: string | null): void => {
    const clauses = ["e.status = 'posted'", 'e.workspace_id = ?', 'a.workspace_id = ?', 'e.date <= ?'];
    const params: string[] = [ctx.workspaceId, ctx.workspaceId, to];
    cutClauses(c, clauses, params);
    const rows = ctx.store.db
      .prepare(
        `SELECT l.account_id AS id
           FROM journal_line l
           JOIN journal_entry e ON e.id = l.entry_id
           JOIN account a ON a.id = l.account_id
          WHERE ${clauses.join(' AND ')}
          GROUP BY l.account_id
         HAVING COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) <> 0
             ${movedFrom === null ? '' : 'OR COALESCE(SUM(CASE WHEN e.date >= ? THEN l.base_debit_minor + l.base_credit_minor ELSE 0 END), 0) <> 0'}`,
      )
      .all(...params, ...(movedFrom === null ? [] : [movedFrom])) as { id: string }[];
    for (const row of rows) seen.add(row.id);
  };
  take(input.periodEnd, cut, input.periodStart);
  if (input.compareTo !== undefined) take(input.compareTo.periodEnd, compareCut, null);
  return seen.size;
}

/**
 * The `groupBy='kmu'` bucketing (§6b): the SAME rows and the SAME totals, under a section label.
 *
 * Purely presentational, and that is the invariant §7 pins: re-bucketing may change which header a
 * row sits under and nothing else. The rows themselves are not copied into the groups, only their
 * account numbers, so a grouping bug cannot duplicate a figure. Each bucket sums the same four figures
 * a row carries, the opening included, so a header reads like its rows: opening + debit - credit = closing.
 */
function groupByKmuClass(rows: readonly Record<string, unknown>[], compared: boolean, priorYears: PriorYearsLine | null) {
  const buckets = new Map<string, { accounts: string[]; openingMinor: number; debitMinor: number; creditMinor: number; closingMinor: number; compareMinor: number }>();
  for (const row of rows) {
    const key = row.kmuClass as string;
    const bucket = buckets.get(key) ?? { accounts: [], openingMinor: 0, debitMinor: 0, creditMinor: 0, closingMinor: 0, compareMinor: 0 };
    bucket.accounts.push((row.account as { number: string }).number);
    bucket.openingMinor += row.openingMinor as number;
    bucket.debitMinor += row.debitMinor as number;
    bucket.creditMinor += row.creditMinor as number;
    bucket.closingMinor += row.closingMinor as number;
    bucket.compareMinor += (row.compareClosingMinor as number | undefined) ?? 0;
    buckets.set(key, bucket);
  }
  // The line of the open years is no account, so it counts in its class and is not in `accounts` (D331).
  if (priorYears !== null) {
    const bucket = buckets.get(priorYears.kmuClass) ?? { accounts: [], openingMinor: 0, debitMinor: 0, creditMinor: 0, closingMinor: 0, compareMinor: 0 };
    bucket.openingMinor += priorYears.openingMinor;
    bucket.closingMinor += priorYears.closingMinor;
    bucket.compareMinor += priorYears.compareClosingMinor ?? 0;
    buckets.set(priorYears.kmuClass, bucket);
  }
  return [...buckets.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, { compareMinor, ...bucket }]) => ({
      key,
      labels: KMU_CLASS_LABELS[key] ?? KMU_CLASS_LABELS['?'],
      ...bucket,
      // A08 §11: the group's own comparison, so no reader has to add or subtract figures.
      ...(compared ? { compareClosingMinor: compareMinor, deltaMinor: bucket.closingMinor - compareMinor } : {}),
    }));
}

// --- US-A08.2, Bilanz ----------------------------------------------------------------------------

export interface BalanceSheetInput {
  asOf: string;
  /**
   * The prior reporting DATE the comparison column is drawn at (US-A08.5).
   *
   * An object carrying one date rather than a bare string, so `compareTo` has ONE declared type
   * across all four tools. The registry's schema gate requires every property to declare a type, and
   * a field that is an object on three verbs and a string on the fourth cannot be typed on
   * `export_statement`, which forwards whichever of them it was asked for.
   */
  compareTo?: { asOf: string };
}

/**
 * The accounts whose credit balance is a debt to a bank (D333): the chart's asset accounts a bank account of the company
 * is booked on, archived ones too, and 1020 while none is registered. Never one a Kasse uses: a till below zero is a
 * mistake to find, not a debt. Two bank accounts on one account of the chart cannot be told apart, so its net decides.
 * Empty when the company keeps the balance among its assets (`reports.overdrawn_bank` = assets).
 */
export function overdraftAccounts(ctx: WorkspaceContext): ReadonlySet<string> {
  if (getSetting<string>(ctx, 'reports.overdrawn_bank') === 'assets') return new Set();
  const banks = ctx.store.db
    .prepare(
      `SELECT DISTINCT a.id FROM bank_account b JOIN account a ON a.workspace_id = b.workspace_id AND a.id = b.ledger_account_id
        WHERE b.workspace_id = ? AND a.type = 'asset'`,
    )
    .all(ctx.workspaceId) as { id: string }[];
  const implicit = banks.length > 0 || ctx.store.db.prepare('SELECT 1 FROM bank_account WHERE workspace_id = ? LIMIT 1').get(ctx.workspaceId) !== undefined
    ? []
    : (ctx.store.db.prepare("SELECT id FROM account WHERE workspace_id = ? AND number = ? AND type = 'asset'").all(ctx.workspaceId, IMPLICIT_BANK_ACCOUNT_NUMBER) as { id: string }[]);
  const out = new Set([...banks, ...implicit].map((a) => a.id));
  for (const till of listRegisters(ctx)) out.delete(till.ledgerAccountId);
  return out;
}

/**
 * The Bilanz grouped into the FIRST LEVEL of OR Art. 959a, with the result carried into Eigenkapital.
 *
 * This docblock used to open "The Bilanz in the OR Art. 959a minimum structure", and it is the
 * docblock of the function the `balance_sheet` tool calls. The tool description was corrected and
 * this sentence was left standing three files away, which is how the claim survived its own
 * retraction. A08 §10 forbids it in terms.
 *
 * What is actually modelled: seven first-level groupings, five citing an Absatz and a Ziffer of
 * OR Art. 959a and two the residual of Abs. 3, plus the two computed equity lines of Abs. 2 Ziff. 3
 * lit. f and lit. g. The 24 sub-positions Abs. 1 and Abs. 2 prescribe "einzeln und in der
 * vorgegebenen Reihenfolge" are NOT modelled, which `OR_ARTICLE_COVERAGE` in `sections.ts` records
 * as 0 of 10 and 2 of 14 and `test/reports/statutory-claims.test.mjs` holds every description to.
 *
 * NO `groupBy` (§6b, fixed): this is the statement a Treuhänder, an auditor or the FTA reads, and a
 * management view that re-shapes it is a different document. The parameter is not accepted at all
 * rather than accepted and refused, so the contract itself says the answer.
 */
export function computeBalanceSheet(ctx: WorkspaceContext, input: BalanceSheetInput): Result {
  const guard =
    requireDate(input.asOf, 'asOf') ??
    (input.compareTo === undefined ? null : requireDate(input.compareTo.asOf, 'compareTo.asOf'));
  if (guard) return guard;
  const chartGuard = requireChart(ctx);
  if (chartGuard) return chartGuard;

  const chart = chartOf(ctx);
  // D331: the closing entry of the year the day lies in stays out, so its result stands as lit. g before the seal and
  // after it. No choice here: the article asks for that line. The entry nets to zero, so the foot does not move.
  const closeOutFrom = fiscalYearStartFor(ctx, input.asOf);
  const compareCloseOutFrom = input.compareTo === undefined ? undefined : fiscalYearStartFor(ctx, input.compareTo.asOf);
  const balances = aggregate(ctx, { to: input.asOf, closeOutFrom });
  const compare =
    input.compareTo === undefined || compareCloseOutFrom === undefined ? null : aggregate(ctx, { to: input.compareTo.asOf, closeOutFrom: compareCloseOutFrom });

  const sections = BILANZ_SECTIONS.map((def) => ({
    key: def.key,
    side: def.side,
    labels: def.labels,
    cite: def.cite,
    lines: [] as Record<string, unknown>[],
    subtotalMinor: 0,
    ...(compare === null ? {} : { compareSubtotalMinor: 0 }),
  }));
  const byKey = new Map(sections.map((section) => [section.key, section]));
  let accountLines = 0;
  const rendered = new Map<string, number>();
  // A08 §11: what is owed, by account type and not by section, so a liability in «Übrige Passiven» counts; and a bank
  // account below zero (D333).
  const overdrafts = overdraftAccounts(ctx);
  let fremdkapitalMinor = 0;
  let compareFremdkapitalMinor = 0;
  const showRelated = getSetting<string>(ctx, 'reports.related_party_positions') !== 'off';
  const relatedBySection = new Map<string, { kind: string; balanceMinor: number; compareBalanceMinor: number; accountIds: string[] }[]>();

  for (const account of chart.values()) {
    if (account.type === 'income' || account.type === 'expense') continue;
    const home = bilanzPlace(account, 0, overdrafts).section;
    const now = bilanzPlace(account, netOf(balances, account.id), overdrafts);
    const then = compare === null ? undefined : bilanzPlace(account, netOf(compare, account.id), overdrafts);
    if (now.amountMinor === 0 && (then?.amountMinor ?? 0) === 0) continue;
    accountLines += 1;
    // One position, or two when the bank account was a debt on one of the two dates only.
    const places = [now, ...(then === undefined ? [] : [then])].filter((p) => p.amountMinor !== 0).map((p) => p.section);
    for (const key of new Set(places)) {
      const section = byKey.get(key);
      if (section === undefined) continue;
      // Positive on the side it stands on. `credit - debit` for a liability or equity account, so a
      // Kreditor of 6'850.00 reads as +685000 and not as the ledger's -685000.
      const balanceMinor = now.section === key ? now.amountMinor : 0;
      const compareBalanceMinor = then === undefined ? undefined : then.section === key ? then.amountMinor : 0;
      const overdrawn = key !== home;
      if (account.type === 'liability' || overdrawn) {
        fremdkapitalMinor += balanceMinor;
        compareFremdkapitalMinor += compareBalanceMinor ?? 0;
      }
      // The check against the journal reads the account on its own side.
      rendered.set(account.id, (rendered.get(account.id) ?? 0) + (overdrawn ? -balanceMinor : balanceMinor));
      section.subtotalMinor += balanceMinor;
      if (compare !== null) {
        (section as { compareSubtotalMinor: number }).compareSubtotalMinor += compareBalanceMinor ?? 0;
      }
      const related = showRelated && account.related_party !== null && RELATED_PARTY_LABELS[account.related_party] !== undefined ? account.related_party : null;
      section.lines.push({
        key: account.number,
        account: accountRef(account),
        balanceMinor,
        ...(compareBalanceMinor !== undefined
          ? { compareBalanceMinor, deltaMinor: balanceMinor - compareBalanceMinor }
          : {}),
        ...(overdrawn ? { overdrawn: true } : {}),
        ...(related !== null ? { relatedParty: related } : {}),
      });
      if (related !== null) {
        const list = relatedBySection.get(section.key) ?? [];
        let pos = list.find((p) => p.kind === related);
        if (pos === undefined) {
          pos = { kind: related, balanceMinor: 0, compareBalanceMinor: 0, accountIds: [] };
          list.push(pos);
          relatedBySection.set(section.key, list);
        }
        pos.balanceMinor += balanceMinor;
        pos.compareBalanceMinor += compareBalanceMinor ?? 0;
        pos.accountIds.push(account.id);
      }
    }
  }

  // D283 point 5, OR Art. 959a Abs. 4: within each position, what the marked accounts hold toward shareholders and
  // organs, and toward participations, each shown separately ("jeweils gesondert"). A breakdown of the position, not a
  // second total: the subtotal and the Aktiven/Passiven foot are unchanged. Owners first, then participations.
  for (const section of sections) {
    const list = relatedBySection.get(section.key);
    if (list === undefined) continue;
    list.sort((a, b) => RELATED_PARTY_ORDER.indexOf(a.kind) - RELATED_PARTY_ORDER.indexOf(b.kind));
    (section as Record<string, unknown>).relatedParty = list.map((p) => ({
      key: p.kind,
      labels: (RELATED_PARTY_LABELS[p.kind] as Record<BilanzSide, SectionLabels>)[section.side],
      cite: 'OR Art. 959a Abs. 4',
      balanceMinor: p.balanceMinor,
      ...(compare !== null ? { compareBalanceMinor: p.compareBalanceMinor, deltaMinor: p.balanceMinor - p.compareBalanceMinor } : {}),
      accountIds: p.accountIds,
    }));
  }

  // OR Art. 959a Abs. 2 Ziff. 3 lit. f and lit. g: the result belongs on the Bilanz, as equity. See
  // COMPUTED_EQUITY_LINES for why it is two positions and not one.
  const fyStart = closeOutFrom;
  const equity = byKey.get('eigenkapital');
  const computed: Record<string, number> = {
    ergebnisvortrag: resultByType(ctx, { to: dayBefore(fyStart) }),
    jahresergebnis: resultByType(ctx, { from: fyStart, to: input.asOf, closeOutFrom }),
  };
  const compareComputed: Record<string, number> = {};
  if (compare !== null && input.compareTo !== undefined && compareCloseOutFrom !== undefined) {
    const compareFyStart = compareCloseOutFrom;
    compareComputed.ergebnisvortrag = resultByType(ctx, { to: dayBefore(compareFyStart) });
    compareComputed.jahresergebnis = resultByType(ctx, { from: compareFyStart, to: input.compareTo.asOf, closeOutFrom: compareFyStart });
  }
  if (equity !== undefined) {
    for (const def of COMPUTED_EQUITY_LINES) {
      const balanceMinor = computed[def.key] ?? 0;
      equity.subtotalMinor += balanceMinor;
      const compareBalanceMinor = compare === null ? undefined : (compareComputed[def.key] ?? 0);
      if (compare !== null) {
        (equity as { compareSubtotalMinor: number }).compareSubtotalMinor += compareBalanceMinor ?? 0;
      }
      equity.lines.push({
        key: def.key,
        // Computed, not an account: `null` rather than a fabricated account reference, so a caller
        // that tries to drill into it gets nothing instead of a plausible wrong entry list.
        account: null,
        labels: def.labels,
        cite: def.cite,
        balanceMinor,
        ...(compareBalanceMinor !== undefined
          ? { compareBalanceMinor, deltaMinor: balanceMinor - compareBalanceMinor }
          : {}),
      });
    }
  }

  const aktivenMinor = sections.filter((s) => s.side === 'aktiven').reduce((sum, s) => sum + s.subtotalMinor, 0);
  const passivenMinor = sections.filter((s) => s.side === 'passiven').reduce((sum, s) => sum + s.subtotalMinor, 0);

  const { moved: movedAccounts, nets } = balanceSheetAccounts(ctx, input.asOf, input.compareTo?.asOf);
  const aktivenEqualPassiven = aktivenMinor === passivenMinor;
  const ledgerNetsToZero = ledgerNetThrough(ctx, input.asOf) === 0;
  const everyAccountClassifiedOnce = accountLines === movedAccounts;
  // The independent net per account, signed the way its side is, against what the sections rendered.
  const journal = new Map<string, number>();
  for (const [id, net] of nets) {
    const account = chart.get(id);
    if (account === undefined) continue;
    journal.set(id, account.type === 'asset' ? net : -net);
  }
  if (compare !== null) {
    for (const section of sections) {
      (section as Record<string, unknown>).subtotalDeltaMinor =
        section.subtotalMinor - ((section as { compareSubtotalMinor?: number }).compareSubtotalMinor ?? 0);
    }
  }
  const compareSide = (side: BilanzSide): number =>
    sections
      .filter((s) => s.side === side)
      .reduce((sum, s) => sum + ((s as { compareSubtotalMinor?: number }).compareSubtotalMinor ?? 0), 0);

  return ok({
    asOf: input.asOf,
    ...(input.compareTo !== undefined ? { compareTo: input.compareTo.asOf } : {}),
    baseCurrency: baseCurrencyOf(ctx),
    sections,
    aktivenMinor,
    passivenMinor,
    fremdkapitalMinor,
    ...(compare === null
      ? {}
      : {
          compareAktivenMinor: compareSide('aktiven'),
          comparePassivenMinor: compareSide('passiven'),
          aktivenDeltaMinor: aktivenMinor - compareSide('aktiven'),
          passivenDeltaMinor: passivenMinor - compareSide('passiven'),
          compareFremdkapitalMinor,
          fremdkapitalDeltaMinor: fremdkapitalMinor - compareFremdkapitalMinor,
        }),
    noActivity: accountLines === 0,
    ...closingEntryLeftOut(ctx, { closeOutFrom }, input.asOf),
    reconciles: aktivenEqualPassiven && ledgerNetsToZero && everyAccountClassifiedOnce,
    reconciliation: { aktivenEqualPassiven, ledgerNetsToZero, everyAccountClassifiedOnce },
    ...namedMismatches(compareToJournal(chart, rendered, journal)),
  });
}

/**
 * How many balance-sheet accounts carry a non-zero balance, counted independently of the section map.
 *
 * Compared against the lines actually rendered, this is the coverage check: a dropped account and a
 * duplicated one both move the count, and neither moves any total on its own.
 */
function balanceSheetAccounts(ctx: WorkspaceContext, asOf: string, compareTo?: string): { moved: number; nets: Map<string, number> } {
  const dates = compareTo === undefined ? [asOf] : [asOf, compareTo];
  const seen = new Set<string>();
  const nets = new Map<string, number>();
  for (const date of dates) {
    const closeOutFrom = fiscalYearStartFor(ctx, date);
    const rows = ctx.store.db
      .prepare(
        `SELECT l.account_id AS account_id, SUM(l.base_debit_minor - l.base_credit_minor) AS net
           FROM journal_line l
           JOIN journal_entry e ON e.id = l.entry_id
           JOIN account a ON a.id = l.account_id
          WHERE e.status = 'posted' AND e.workspace_id = ? AND a.workspace_id = ? AND e.date <= ?
            AND a.type IN ('asset', 'liability', 'equity') AND ${CLOSE_OUT_FROM}
          GROUP BY l.account_id
         HAVING COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) <> 0`,
      )
      .all(ctx.workspaceId, ctx.workspaceId, date, closeOutFrom) as { account_id: string; net: number }[];
    for (const row of rows) {
      seen.add(row.account_id);
      if (date === asOf) nets.set(row.account_id, row.net);
    }
  }
  return { moved: seen.size, nets };
}

// --- US-A08.3, Erfolgsrechnung -------------------------------------------------------------------

export interface IncomeStatementInput {
  periodStart: string;
  periodEnd: string;
  compareTo?: { periodStart: string; periodEnd: string };
}

/**
 * The Erfolgsrechnung in the OR Art. 959b Abs. 2 Gesamtkostenverfahren layout.
 *
 * NO `groupBy` (§6b, fixed), for the same reason as the Bilanz. The Absatzerfolgsrechnung of
 * Abs. 3 (Umsatzkostenverfahren) is a different layout that needs a cost-of-sales attribution the
 * ledger does not carry, and A08 does not pretend to offer it.
 *
 * ## THE CLOSING ENTRY IS NOT A TRANSACTION, and this statement excludes it
 *
 * A03's `hardCloseYear` posts a real `source='close'` journal entry, dated the LAST DAY of the
 * fiscal year, whose entire purpose is to zero every P&L account into 2979 and carry that into 2970.
 * It is bookkeeping machinery, not trade. Summing it back into the Erfolgsrechnung made the closed
 * year's statement read
 *
 *     reingewinn=0  netto_erloese=0  personalaufwand=0  noActivity=true  reconciles=true
 *
 * on a year that had turned CHF 5'000.00 of revenue against CHF 2'000.00 of wages. Both flags were
 * green because they compared a zeroed report against a zeroed ledger: the check summed the same
 * rows it had just distributed, which is precisely the failure A07 shipped four of. A blank
 * Erfolgsrechnung for a closed year is the single worst document this module can produce, because a
 * closed year is exactly the year a Treuhänder files.
 *
 * `yearClose.ts` has always excluded its own entries when it computes the result (`AND e.source !=
 * 'close'`); this statement now agrees with it. The exclusion is UNCONDITIONAL rather than scoped to
 * the window, because a close entry carries nothing an Erfolgsrechnung should ever show, whichever
 * period it falls in.
 *
 * THE BILANZ MUST NOT DO THIS for every close. An earlier year's is real movement: it put that result
 * into 2970, a genuine equity account that appears as an ordinary line, and without it the result
 * would stand nowhere. Only the closing entry of the year the day lies in stays out there (D331), the
 * WHOLE entry, its leg on 2970 included, so nothing is counted twice and the statement foots.
 *
 * The one thing this cannot defend against is a caller posting ordinary trade with `source='close'`
 * through `postEntry`. That is the same assumption `yearClose.ts` makes, and `source` is a
 * classification the writer chooses; a book that mislabels its revenue as a closing entry is
 * mislabelled at the ledger, not misreported here.
 */
export function computeIncomeStatement(ctx: WorkspaceContext, input: IncomeStatementInput): Result {
  const guard = requirePeriod(input);
  if (guard) return guard;
  if (input.compareTo !== undefined) {
    const compareGuard = requirePeriod(input.compareTo, 'compareTo.');
    if (compareGuard) return compareGuard;
  }
  const chartGuard = requireChart(ctx);
  if (chartGuard) return chartGuard;

  const chart = chartOf(ctx);
  const movement = aggregate(ctx, { from: input.periodStart, to: input.periodEnd, excludeClose: true });
  const compare =
    input.compareTo === undefined
      ? null
      : aggregate(ctx, { from: input.compareTo.periodStart, to: input.compareTo.periodEnd, excludeClose: true });

  const sections = ERFOLG_SECTIONS.map((def) => ({
    key: def.key,
    nature: def.nature,
    labels: def.labels,
    cite: def.cite,
    lines: [] as Record<string, unknown>[],
    subtotalMinor: 0,
    ...(compare === null ? {} : { compareSubtotalMinor: 0 }),
  }));
  const byKey = new Map(sections.map((section) => [section.key, section]));
  let accountLines = 0;
  const rendered = new Map<string, number>();

  for (const account of chart.values()) {
    if (account.type !== 'income' && account.type !== 'expense') continue;
    // Contribution to profit, `credit - debit`. Never an absolute value: a loss is a negative here.
    const amountMinor = -netOf(movement, account.id);
    const compareAmountMinor = compare === null ? undefined : -netOf(compare, account.id);
    if (amountMinor === 0 && (compareAmountMinor ?? 0) === 0) continue;
    const section = byKey.get(erfolgSectionFor(account));
    if (section === undefined) continue;
    accountLines += 1;
    rendered.set(account.id, amountMinor);
    section.subtotalMinor += amountMinor;
    if (compare !== null) {
      (section as { compareSubtotalMinor: number }).compareSubtotalMinor += compareAmountMinor ?? 0;
    }
    section.lines.push({
      key: account.number,
      account: accountRef(account),
      amountMinor,
      ...(compareAmountMinor !== undefined
        ? { compareAmountMinor, deltaMinor: amountMinor - compareAmountMinor }
        : {}),
    });
  }

  const reingewinnMinor = sections.reduce((sum, section) => sum + section.subtotalMinor, 0);
  // The independent opinion: by account TYPE, with no number range and no section map involved. It
  // takes the SAME close fence as the sections above, because a flag that compared a close-excluding
  // report against a close-including ledger would go red on every properly closed year.
  const resultTiesToLedger =
    reingewinnMinor === resultByType(ctx, { from: input.periodStart, to: input.periodEnd, excludeClose: true });
  const { moved: movedAccounts, nets: journal } = resultAccounts(ctx, input.periodStart, input.periodEnd, input.compareTo);
  const everyAccountClassifiedOnce = accountLines === movedAccounts;
  const compareReingewinnMinor = sections.reduce(
    (sum, s) => sum + ((s as { compareSubtotalMinor?: number }).compareSubtotalMinor ?? 0),
    0,
  );
  if (compare !== null) {
    for (const section of sections) {
      (section as Record<string, unknown>).subtotalDeltaMinor =
        section.subtotalMinor - ((section as { compareSubtotalMinor?: number }).compareSubtotalMinor ?? 0);
    }
  }

  return ok({
    period: { start: input.periodStart, end: input.periodEnd },
    ...(input.compareTo !== undefined
      ? { compareTo: { start: input.compareTo.periodStart, end: input.compareTo.periodEnd } }
      : {}),
    baseCurrency: baseCurrencyOf(ctx),
    sections,
    reingewinnMinor,
    ...(compare === null
      ? {}
      : { compareReingewinnMinor, reingewinnDeltaMinor: reingewinnMinor - compareReingewinnMinor }),
    noActivity: accountLines === 0,
    reconciles: resultTiesToLedger && everyAccountClassifiedOnce,
    reconciliation: { resultTiesToLedger, everyAccountClassifiedOnce },
    ...namedMismatches(compareToJournal(chart, rendered, journal)),
  });
}

/**
 * How many income/expense accounts moved in the window, counted without the section map.
 *
 * Takes the same `source='close'` fence the statement does. Without it, a closed year counted the
 * P&L accounts the closing entry touched and the coverage flag went red on a correct report.
 */
function resultAccounts(
  ctx: WorkspaceContext,
  from: string,
  to: string,
  compareTo?: { periodStart: string; periodEnd: string },
): { moved: number; nets: Map<string, number> } {
  const windows = compareTo === undefined ? [[from, to]] : [[from, to], [compareTo.periodStart, compareTo.periodEnd]];
  const seen = new Set<string>();
  const nets = new Map<string, number>();
  for (const [index, [start, end]] of windows.entries()) {
    const rows = ctx.store.db
      .prepare(
        `SELECT l.account_id AS account_id, SUM(l.base_credit_minor - l.base_debit_minor) AS net
           FROM journal_line l
           JOIN journal_entry e ON e.id = l.entry_id
           JOIN account a ON a.id = l.account_id
          WHERE e.status = 'posted' AND e.workspace_id = ? AND a.workspace_id = ?
            AND ${NOT_A_CLOSE_ENTRY}
            AND e.date >= ? AND e.date <= ? AND a.type IN ('income', 'expense')
          GROUP BY l.account_id
         HAVING COALESCE(SUM(l.base_credit_minor - l.base_debit_minor), 0) <> 0`,
      )
      .all(ctx.workspaceId, ctx.workspaceId, start, end) as { account_id: string; net: number }[];
    for (const row of rows) {
      seen.add(row.account_id);
      if (index === 0) nets.set(row.account_id, row.net);
    }
  }
  return { moved: seen.size, nets };
}

// --- US-A08.4, Kontoblatt ------------------------------------------------------------------------

export interface GeneralLedgerInput {
  accountId: string;
  periodStart: string;
  periodEnd: string;
  groupBy?: string;
  /** Only the newest `latest` lines (1 to LEDGER_LATEST_MAX); the rest comes back as one count and one net. */
  latest?: number;
  /**
   * `true` leaves every year-close entry out, as the Erfolgsrechnung does, so its line and its bookings agree. `false`
   * shows them all. Absent: as the Saldenbilanz reads the year (`reports.trial_closing_entry`, D331).
   */
  withoutClose?: boolean;
  /**
   * This one read's own answer to `reports.trial_closing_entry` (D331): `before` leaves the closing entry of the year the
   * window ends in out, `after` keeps it. The bookings behind a line of the Bilanz ask for `before`, as the Bilanz reads.
   */
  closingEntry?: string;
}

/** The most lines `latest` may ask for. */
export const LEDGER_LATEST_MAX = 200;

/** What an income or expense account still holds from earlier years nobody closed: left out of its opening, said here. */
function openResultBefore(ctx: WorkspaceContext, cut: Cut, account: AccountRow): { priorYearsMinor?: number } {
  if (cut.resultFrom === undefined || (account.type !== 'income' && account.type !== 'expense')) return {};
  const priorYearsMinor = netOf(aggregate(ctx, { to: dayBefore(cut.resultFrom) }), account.id);
  return priorYearsMinor === 0 ? {} : { priorYearsMinor };
}

interface LedgerLineRow {
  entry_id: string;
  date: string;
  /** The entry's Belegnummer display (A02 §4b, D178 point 2), or null when it has none. */
  number: string | null;
  ref: string | null;
  description: string | null;
  source: string;
  debit: number;
  credit: number;
}

/**
 * The Kontoblatt: one account's opening carry, every posting in the window, and a running balance.
 *
 * Debit-positive throughout, like the Saldenbilanz: this is a working paper. `naturalSide` says
 * which way the account is expected to lean so a GUI can present it without inferring a sign.
 */
export function computeGeneralLedger(ctx: WorkspaceContext, input: GeneralLedgerInput, view: StatementView = {}): Result {
  const guard =
    requireString(input.accountId, 'accountId') ?? requirePeriod(input) ?? requireGroupBy(input.groupBy);
  if (guard) return guard;
  const { latest } = input;
  if (latest !== undefined && (!Number.isInteger(latest) || latest < 1 || latest > LEDGER_LATEST_MAX)) {
    return err('invalid_input', { field: 'latest', min: 1, max: LEDGER_LATEST_MAX });
  }
  if (input.withoutClose !== undefined && typeof input.withoutClose !== 'boolean') {
    return err('invalid_input', { field: 'withoutClose' });
  }
  if (input.closingEntry !== undefined && input.closingEntry !== 'before' && input.closingEntry !== 'after') {
    return err('invalid_input', { field: 'closingEntry', allowed: ['before', 'after'] });
  }
  // Both say which closing entries show, so together they could contradict each other.
  if (input.closingEntry !== undefined && input.withoutClose !== undefined) {
    return err('invalid_input', { field: 'closingEntry', reason: 'send withoutClose or closingEntry, not both' });
  }
  const excludeClose = input.withoutClose === true;

  const account = ctx.store.db
    .prepare('SELECT id, number, name, type FROM account WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, input.accountId) as AccountRow | undefined;
  if (account === undefined) return err('not_found', { accountId: input.accountId });

  const { closeOutFrom, ...rest } = cutOf(ctx, input.periodStart, input.periodEnd, view, input.closingEntry);
  const cut: Cut = input.withoutClose === undefined && closeOutFrom !== undefined ? { ...rest, closeOutFrom } : rest;
  const opening = aggregate(ctx, { to: dayBefore(input.periodStart), excludeClose, ...cut });
  const openingMinor = netOf(opening, account.id);

  const clauses = excludeClose ? [NOT_A_CLOSE_ENTRY] : [];
  const cutParams: string[] = [];
  cutClauses(cut, clauses, cutParams);
  const rows = ctx.store.db
    .prepare(
      `SELECT l.entry_id AS entry_id, e.date AS date, n.display AS number, e.ref AS ref, e.description AS description,
              e.source AS source, l.base_debit_minor AS debit, l.base_credit_minor AS credit
         FROM journal_line l
         JOIN journal_entry e ON e.id = l.entry_id
         JOIN account a ON a.id = l.account_id
         LEFT JOIN journal_entry_number n ON n.entry_id = e.id AND n.workspace_id = e.workspace_id
        WHERE e.status = 'posted' AND e.workspace_id = ? AND a.workspace_id = ? AND l.account_id = ?
          AND e.date >= ? AND e.date <= ?${clauses.map((c) => ` AND ${c}`).join('')}
        ORDER BY e.date, e.created_at, e.id, l.rowid`,
    )
    .all(ctx.workspaceId, ctx.workspaceId, account.id, input.periodStart, input.periodEnd, ...cutParams) as LedgerLineRow[];

  const textFor = entryTextFor(ctx);
  let running = openingMinor;
  const lines = rows.map((row) => {
    running += row.debit - row.credit;
    return {
      date: row.date,
      entryId: row.entry_id,
      number: row.number,
      ref: row.ref,
      description: textFor(row.entry_id, row.description),
      source: row.source,
      debitMinor: row.debit,
      creditMinor: row.credit,
      runningMinor: running,
    };
  });

  const closingMinor = running;
  // The same two-derivation check the Saldenbilanz makes, for one account: the running balance is
  // built by accumulation, the target by a single cumulative aggregate.
  const closingTiesToLedger = closingMinor === netOf(aggregate(ctx, { to: input.periodEnd, excludeClose, ...cut }), account.id);
  const dropped = latest === undefined ? 0 : Math.max(0, lines.length - latest);

  return ok({
    account: accountRef(account),
    naturalSide: account.type === 'asset' || account.type === 'expense' ? 'debit' : 'credit',
    period: { start: input.periodStart, end: input.periodEnd },
    baseCurrency: baseCurrencyOf(ctx),
    groupBy: input.groupBy ?? 'kmu',
    kmuClass: kmuClassOf(account.number),
    openingMinor,
    lines: dropped === 0 ? lines : lines.slice(dropped),
    // The lines `latest` left out: what they moved, so the newest lines and this add up to the period's movement.
    ...(latest === undefined
      ? {}
      : { earlier: { count: dropped, netMinor: dropped === 0 ? 0 : (lines[dropped - 1] as { runningMinor: number }).runningMinor - openingMinor } }),
    closingMinor,
    noActivity: lines.length === 0,
    ...closingEntryLeftOut(ctx, cut, input.periodEnd, account.id),
    ...openResultBefore(ctx, cut, account),
    reconciles: closingTiesToLedger,
    reconciliation: { closingTiesToLedger },
  });
}
