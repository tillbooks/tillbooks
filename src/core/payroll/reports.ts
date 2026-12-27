/**
 * Q05 (D242), the payroll year: lo-rep-year (twelve months, run kinds, reversals, the booked wage cost),
 * lo-rep-headcount (people and full-time equivalents per month) and lo-ye-recon (the booked wage against the AHV wage
 * sum the payroll declared).
 *
 * A READ MODEL (P5) over A34's `wage_journal_posts`, A02's posted journal and E02's employees, plus ONE small write:
 * the declared AHV wage of a year, append-only (`payroll_ahv_declared`). Nothing here posts (P3) and nothing computes a
 * wage: every amount is a sum of what the ledger already holds, in integer Rappen (base CHF).
 *
 * §H-TENANT on every query: each statement names `workspace_id`, and the account join checks the account's too.
 */

import { jobSharesOf, shareOn } from '../hr/jobShares.js';
import type { JobShare } from '../hr/jobShares.js';
import type { WorkspaceContext } from '../context.js';
import { employedWithin, employmentsOfAll, employmentsOrRecord } from '../hr/employments.js';
import type { Employment } from '../hr/employments.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { wageJournalChain } from './reverse.js';

// --- Account lists (settings `payroll.cost_accounts`, `payroll.recon_accounts`) --------------------------------------

/** One inclusive range of account numbers; a single number is a range of one. */
export interface AccountRange {
  from: string;
  to: string;
}

const RANGE = /^(\d{1,10})(?:\s*-\s*(\d{1,10}))?$/;

/**
 * Parse an account list such as `5000-5099, 5800`. Returns null when any part does not parse, so the caller falls back
 * to the default rather than guessing. A range whose ends differ in length, or runs backwards, does not parse.
 */
export function parseAccountRanges(value: string): AccountRange[] | null {
  const parts = value.split(',').map((p) => p.trim()).filter((p) => p !== '');
  if (parts.length === 0) return null;
  const out: AccountRange[] = [];
  for (const p of parts) {
    const m = RANGE.exec(p);
    if (m === null) return null;
    const from = m[1] as string;
    const to = m[2] ?? from;
    if (from.length !== to.length || Number(from) > Number(to)) return null;
    out.push({ from, to });
  }
  return out;
}

/** Whether an account number falls in one of the ranges (numeric, same length, so `500` is never in `5000-5099`). */
export function inAccountRanges(number: string, ranges: readonly AccountRange[]): boolean {
  if (!/^\d+$/.test(number)) return false;
  const n = Number(number);
  return ranges.some((r) => number.length === r.from.length && n >= Number(r.from) && n <= Number(r.to));
}

function rangesSetting(ctx: WorkspaceContext, key: 'payroll.cost_accounts' | 'payroll.recon_accounts', fallback: string): { text: string; ranges: AccountRange[] } {
  const stored = getSetting<string>(ctx, key);
  const parsed = parseAccountRanges(stored);
  if (parsed !== null) return { text: stored, ranges: parsed };
  return { text: fallback, ranges: parseAccountRanges(fallback) as AccountRange[] };
}

// --- Dates ---------------------------------------------------------------------------------------------------------

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function lastDayOf(year: number, month: number): string {
  const days = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return `${year}-${pad2(month)}-${pad2(days)}`;
}

function validYear(v: unknown): v is number {
  return Number.isSafeInteger(v) && (v as number) >= 1900 && (v as number) <= 2999;
}

// --- The year --------------------------------------------------------------------------------------------------------

export const PAYROLL_RUN_KINDS_Q05 = ['regular', 'bonus', 'thirteenth', 'correction'] as const;
type RunKind = (typeof PAYROLL_RUN_KINDS_Q05)[number];

/** `payroll.headcount_basis`: employed on the month's last day, or on at least one day of the month. */
export type HeadcountBasis = 'month_end' | 'any_day';

export interface PayrollYearPosting {
  wageJournalPostId: string;
  postedEntryId: string;
  entryDate: string;
  runKind: string;
  reversed: boolean;
  wageCostRappen: number;
}

export interface PayrollYearMonth {
  month: string;
  postings: Record<RunKind, number>;
  standing: number;
  reversed: number;
  wageCostRappen: number;
  headcount: number;
  employmentPctSum: number;
  fte: number;
  entries: PayrollYearPosting[];
}

export interface PayrollRecon {
  year: number;
  accounts: string;
  bookedRappen: number;
  declaredRappen: number | null;
  differenceRappen: number | null;
  declaredAt: string | null;
  declaredBy: string | null;
  note: string | null;
  history: { amountRappen: number; note: string | null; actor: string; createdAt: string }[];
}

export type PayrollYearOk = {
  year: number;
  costAccounts: string;
  headcountBasis: HeadcountBasis;
  months: PayrollYearMonth[];
  totals: { postings: number; reversed: number; wageCostRappen: number };
  recon: PayrollRecon;
};

interface PostingRow {
  id: string;
  posted_entry_id: string;
  entry_date: string;
  run_kind: string;
}

interface LineRow {
  number: string;
  debit: number;
  credit: number;
}

/** The net (debit minus credit, base CHF) an entry puts on the ranges' accounts. */
function entryCost(ctx: WorkspaceContext, entryId: string, ranges: readonly AccountRange[]): number {
  const lines = ctx.store.db
    .prepare(
      `SELECT a.number AS number, l.base_debit_minor AS debit, l.base_credit_minor AS credit
         FROM journal_line l
         JOIN journal_entry e ON e.id = l.entry_id
         JOIN account a ON a.id = l.account_id
        WHERE e.workspace_id = ? AND a.workspace_id = ? AND e.id = ? AND e.status = 'posted'`,
    )
    .all(ctx.workspaceId, ctx.workspaceId, entryId) as LineRow[];
  let net = 0;
  for (const l of lines) if (inAccountRanges(l.number, ranges)) net += l.debit - l.credit;
  return net;
}

interface EmployeeRow {
  id: string;
  starts_on: string;
  ends_on: string | null;
  employment_pct: number;
  archived: number;
}

/** People and their summed employment percentage in one month, on the chosen basis. */
function headcountFor(employees: readonly (EmployeeRow & { readonly jobs: readonly Employment[]; readonly shares: readonly JobShare[] })[], first: string, last: string, basis: HeadcountBasis): { headcount: number; pctSum: number } {
  let headcount = 0;
  let pctSum = 0;
  for (const e of employees) {
    // Archived without an end date: gone on a day nobody recorded, so never counted (US-Q05.4 boundary).
    if (e.archived === 1 && e.ends_on === null) continue;
    const days = employedWithin(e.jobs, basis === 'month_end' ? last : first, last).at(-1);
    if (days === undefined) continue;
    headcount += 1;
    // The share of the last day they worked in the month: a later change leaves the month as it was.
    pctSum += shareOn(e.shares, days.to);
  }
  // Shares have two decimals at most; a sum of them has no more.
  return { headcount, pctSum: Math.round(pctSum * 100) / 100 };
}

/** The reconciliation of one year: the booked wage (every posted entry of the year) against the newest declaration. */
export function payrollRecon(ctx: WorkspaceContext, year: number): PayrollRecon {
  const { text, ranges } = rangesSetting(ctx, 'payroll.recon_accounts', '5000-5099');
  const lines = ctx.store.db
    .prepare(
      `SELECT a.number AS number, SUM(l.base_debit_minor) AS debit, SUM(l.base_credit_minor) AS credit
         FROM journal_line l
         JOIN journal_entry e ON e.id = l.entry_id
         JOIN account a ON a.id = l.account_id
        WHERE e.workspace_id = ? AND a.workspace_id = ? AND e.status = 'posted' AND e.date >= ? AND e.date <= ?
        GROUP BY a.number`,
    )
    .all(ctx.workspaceId, ctx.workspaceId, `${year}-01-01`, `${year}-12-31`) as LineRow[];
  let booked = 0;
  for (const l of lines) if (inAccountRanges(l.number, ranges)) booked += (l.debit ?? 0) - (l.credit ?? 0);

  const history = ctx.store.db
    .prepare('SELECT amount_rappen, note, actor, created_at FROM payroll_ahv_declared WHERE workspace_id = ? AND year = ? ORDER BY created_at DESC, rowid DESC')
    .all(ctx.workspaceId, year) as { amount_rappen: number; note: string | null; actor: string; created_at: string }[];
  const newest = history[0];
  return {
    year,
    accounts: text,
    bookedRappen: booked,
    declaredRappen: newest?.amount_rappen ?? null,
    differenceRappen: newest === undefined ? null : booked - newest.amount_rappen,
    declaredAt: newest?.created_at ?? null,
    declaredBy: newest?.actor ?? null,
    note: newest?.note ?? null,
    history: history.map((h) => ({ amountRappen: h.amount_rappen, note: h.note, actor: h.actor, createdAt: h.created_at })),
  };
}

export interface PayrollYearInput {
  year: number;
}

/** The twelve months of a year (lo-rep-year, lo-rep-headcount) and its reconciliation (lo-ye-recon). */
export function payrollYear(ctx: WorkspaceContext, input: PayrollYearInput): Result<PayrollYearOk> {
  if (!validYear(input.year)) return err('invalid_input', { field: 'year', reason: 'an integer year from 1900 to 2999' });
  const year = input.year;
  const cost = rangesSetting(ctx, 'payroll.cost_accounts', '5000-5999');
  const basis = getSetting<HeadcountBasis>(ctx, 'payroll.headcount_basis');

  const postings = ctx.store.db
    .prepare(
      `SELECT id, posted_entry_id, entry_date, run_kind FROM wage_journal_posts
        WHERE workspace_id = ? AND entry_date >= ? AND entry_date <= ? ORDER BY entry_date, created_at, rowid`,
    )
    .all(ctx.workspaceId, `${year}-01-01`, `${year}-12-31`) as PostingRow[];
  const states = employmentsOfAll(ctx);
  const people = ctx.store.db.prepare('SELECT id, starts_on, ends_on, employment_pct, archived FROM employee WHERE workspace_id = ?').all(ctx.workspaceId) as EmployeeRow[];
  const shares = jobSharesOf(ctx, people);
  const employees = people.map((e) => ({ ...e, jobs: employmentsOrRecord(states.get(e.id), e), shares: shares.get(e.id) as JobShare[] }));

  const months: PayrollYearMonth[] = [];
  for (let m = 1; m <= 12; m += 1) {
    const month = `${year}-${pad2(m)}`;
    const first = `${month}-01`;
    const last = lastDayOf(year, m);
    const hc = headcountFor(employees, first, last, basis);
    months.push({
      month,
      postings: { regular: 0, bonus: 0, thirteenth: 0, correction: 0 },
      standing: 0,
      reversed: 0,
      wageCostRappen: 0,
      headcount: hc.headcount,
      employmentPctSum: hc.pctSum,
      fte: Math.round(hc.pctSum) / 100,
      entries: [],
    });
  }

  let totalReversed = 0;
  let totalCost = 0;
  for (const p of postings) {
    const target = months[Number(p.entry_date.slice(5, 7)) - 1];
    if (target === undefined) continue;
    const kind = (PAYROLL_RUN_KINDS_Q05 as readonly string[]).includes(p.run_kind) ? (p.run_kind as RunKind) : 'regular';
    target.postings[kind] += 1;
    // D171: a journal stands while its chain of posted mirrors is even; a reversed one adds no cost.
    const reversed = wageJournalChain(ctx, p.posted_entry_id).links % 2 === 1;
    const wageCost = reversed ? 0 : entryCost(ctx, p.posted_entry_id, cost.ranges);
    if (reversed) {
      target.reversed += 1;
      totalReversed += 1;
    } else {
      target.standing += 1;
    }
    target.wageCostRappen += wageCost;
    totalCost += wageCost;
    target.entries.push({
      wageJournalPostId: p.id,
      postedEntryId: p.posted_entry_id,
      entryDate: p.entry_date,
      runKind: p.run_kind,
      reversed,
      wageCostRappen: wageCost,
    });
  }

  return ok<PayrollYearOk>({
    year,
    costAccounts: cost.text,
    headcountBasis: basis,
    months,
    totals: { postings: postings.length, reversed: totalReversed, wageCostRappen: totalCost },
    recon: payrollRecon(ctx, year),
  });
}

// --- The declared AHV wage ---------------------------------------------------------------------------------------

export interface PayrollAhvDeclaredSetInput {
  year: number;
  amountRappen: number;
  note?: string;
  idempotencyKey: string;
}

/** The static checks of a declaration (no state read), shared with the API's pre-draft validation. */
export function validateAhvDeclared(input: { year?: unknown; amountRappen?: unknown; note?: unknown }): Result | undefined {
  if (!validYear(input.year)) return err('invalid_input', { field: 'year', reason: 'an integer year from 1900 to 2999' });
  if (!Number.isSafeInteger(input.amountRappen) || (input.amountRappen as number) < 0) {
    return err('invalid_input', { field: 'amountRappen', reason: 'non-negative integer Rappen' });
  }
  if (input.note !== undefined && (typeof input.note !== 'string' || input.note.length > 500)) return err('invalid_input', { field: 'note' });
  return undefined;
}

/**
 * Record the AHV wage sum the payroll declared for a year (lo-ye-recon). Append-only: a second declaration is a new
 * row and the newest is compared. Not a posting. Gated on `hr.manage` (personnel administration).
 */
export function setAhvDeclared(ctx: WorkspaceContext, input: PayrollAhvDeclaredSetInput): Result {
  const capable = ctx.capabilities.assert('hr.manage');
  if (!capable.ok) return capable;
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey === '') return err('invalid_input', { field: 'idempotencyKey' });
  const invalid = validateAhvDeclared(input);
  if (invalid !== undefined) return invalid;
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'payroll_ahv_declared_set');
  if (replayed !== undefined) return replayed;
  return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'payroll_ahv_declared_set', () => {
    const id = ctx.ids.next('pad');
    const at = ctx.clock.now();
    const note = input.note === undefined || input.note.trim() === '' ? null : input.note.trim();
    ctx.store.db
      .prepare('INSERT INTO payroll_ahv_declared (id, workspace_id, year, amount_rappen, note, actor, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(id, ctx.workspaceId, input.year, input.amountRappen, note, ctx.actor, at);
    ctx.audit.record({ entityKind: 'payroll_ahv_declared', entityId: id, action: 'create', actor: ctx.actor, at });
    return ok({ declarationId: id, recon: payrollRecon(ctx, input.year) });
  });
}
