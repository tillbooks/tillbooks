/**
 * WHICH MWST PERIODS SOMEBODY SAID ARE PAID, and which ended ones nobody did. TILL never finds out by itself that a period is
 * paid: it matches no payment, reads no balance and sees no money come back (owner, 23.12.2026: «Yes, one click»; the
 * versions that tried are in `docs/planning/lane-rulings/walk-money.md`).
 *
 * A word stands until it is taken back or the booking it names is reversed, and nothing else ends it. A Storno of that Storno does
 * not bring it back. A change of the rhythm or of the method does not end it: it goes on speaking for its months (`paidCover`). Where words
 * lie on the same months, the latest one speaks (`paidWords`).
 */
import type { WorkspaceContext } from '../context.js';
import { baseBooksStartOf, periodPredatesBooks } from '../checklists/periods.js';
import type { BooksStart } from '../checklists/periods.js';
import { BANK_OPENING_KEY_PREFIX } from '../banking/bankAccounts.js';
import { OPENING_KEY_PREFIX } from '../ledger/openingBalances.js';
import { isLiveNow } from '../ledger/reversalChain.js';
import { bookToday } from '../time/day.js';
import { listVatPeriods, monthsOfVatPeriod, MWST_FIRST_YEAR } from './abrechnung.js';
import { vatReturnFor } from './returnReaders.js';
import { vatDueFrom } from './dueFrom.js';
import { periodOf } from './filingCalendar.js';
import type { VatPeriod } from './filingCalendar.js';

export interface PaidWord {
  /** Its row. */
  id: string;
  /** The statement it belongs to: its own row, or the first one of a statement for several periods. */
  statementId: string;
  label: string;
  /** The method its period was filed under then; null on a row from before the column whose label does not say it. */
  method: string | null;
  entryId: string | null;
  /** What the return said then, a credit below zero; null when it was refused. */
  netMinor: number | null;
  reason: string | null;
  by: string;
  at: string;
}

/** Every word that stands, oldest first: not taken back, and its booking not reversed. */
export function standingWords(ctx: WorkspaceContext): PaidWord[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT m.id AS id, COALESCE(m.said_with, m.id) AS statementId, m.period_label AS label, m.vat_method AS method, m.entry_id AS entryId, m.net_minor AS netMinor,
              m.reason AS reason, m.actor AS by, m.recorded_at AS at
         FROM vat_paid_mark m
        WHERE m.workspace_id = ? AND m.action = 'paid'
          AND NOT EXISTS (SELECT 1 FROM vat_paid_mark b WHERE b.workspace_id = m.workspace_id AND b.withdraws = m.id)
          AND NOT EXISTS (SELECT 1 FROM journal_entry r WHERE r.workspace_id = m.workspace_id AND r.reverses_entry_id = m.entry_id AND r.status = 'posted')
        ORDER BY m.rowid`,
    )
    .all(ctx.workspaceId) as unknown as PaidWord[];
  // Only effektiv ever files quarters and months, only Saldo halves (`rhythmLabels`); a year can be either.
  return rows.map((r) => ({ ...r, method: r.method ?? (/-[QM]/.test(r.label) ? 'effektiv' : /-H/.test(r.label) ? 'saldo' : null) }));
}

/** The words that speak today: one whose every month a later word speaks for has been answered by it. */
export function paidWords(ctx: WorkspaceContext, standing: readonly PaidWord[] = standingWords(ctx)): Map<string, PaidWord> {
  const spoken = new Set<string>();
  const speaking: PaidWord[] = [];
  for (const w of [...standing].reverse()) {
    const months = monthsOf(w.label);
    if (months.every((m) => spoken.has(m))) continue;
    months.forEach((m) => spoken.add(m));
    speaking.unshift(w);
  }
  return new Map(speaking.map((w) => [w.label, w]));
}

const monthsOf = (label: string): string[] => monthsOfVatPeriod(label) ?? [];

/** The words on the months of `label`: the one with its name or a longer one around it, or those inside it, oldest months first. Labels only ever nest. */
export function wordsOn(words: ReadonlyMap<string, PaidWord>, label: string): { whole: PaidWord | null; inside: PaidWord[]; full: boolean } {
  const months = monthsOf(label);
  const whole = words.get(label) ?? [...words.values()].find((w) => months.length > 0 && months.every((m) => monthsOf(w.label).includes(m)));
  if (whole !== undefined) return { whole, inside: [], full: true };
  const spoken = new Set<string>();
  const inside: PaidWord[] = [];
  for (const w of [...words.values()].sort((a, b) => monthsOf(b.label).length - monthsOf(a.label).length)) {
    const mine = monthsOf(w.label);
    if (!mine.every((m) => months.includes(m)) || mine.some((m) => spoken.has(m))) continue;
    mine.forEach((m) => spoken.add(m));
    inside.push(w);
  }
  inside.sort((a, b) => (monthsOf(a.label)[0] as string).localeCompare(monthsOf(b.label)[0] as string));
  return { whole: null, inside, full: inside.length > 0 && spoken.size === months.length };
}

/** What the standing words say about one period of today. */
export interface PaidCover {
  /** Nothing of it is asked for any more. */
  marked: boolean;
  /** The words that speak for it. */
  words: PaidWord[];
  /** Words speak for it and something is still asked for: how much of its return they cover and what is left, null when nobody can say it. */
  paidMinor?: number | null;
  restMinor?: number | null;
  /** The other periods of today that a longer word of another method speaks for: whoever marks this one settles them with it. */
  settles?: EndedPeriod[];
}

/**
 * A word speaks for the MONTHS of its period, not for its name: after another rhythm the same days have other periods, and what was said to
 * be paid is not asked for again. After another METHOD the same months owe another sum, so there a word counts as the sum it stated and what
 * is left is asked for (critic P1, 24.12.2026). Where a longer word of another method holds several periods of today, only the
 * last of them asks, for all of them: how a sum falls on each is recorded nowhere.
 */
export function paidCover(ctx: WorkspaceContext, words: ReadonlyMap<string, PaidWord>, p: EndedPeriod): PaidCover {
  const { whole, inside, full } = wordsOn(words, p.label);
  const speaking = whole === null ? inside : [whole];
  if (speaking.length === 0) return { marked: false, words: [] };
  const moved = (w: PaidWord): boolean => w.method !== null && w.method !== p.method;
  if (full && !speaking.some(moved)) return { marked: true, words: speaking };
  const held = whole === null ? [p] : periodsOfYear(ctx, Number(p.label.slice(0, 4))).filter((q) => monthsOf(q.label).every((m) => monthsOf(whole.label).includes(m)));
  if (held[held.length - 1]?.label !== p.label) return { marked: true, words: speaking };
  const filled = whole === null || held.flatMap((q) => monthsOf(q.label)).length === monthsOf(whole.label).length;
  const owed = filled ? sum(held.map((q) => netOfReturn(ctx, q).netMinor)) : null;
  const paid = sum(speaking.map((w) => w.netMinor ?? (moved(w) ? null : netOfReturn(ctx, periodOf(w.label) as VatPeriod).netMinor)));
  const restMinor = owed === null || paid === null ? null : owed - paid;
  if (full && restMinor === 0) return { marked: true, words: speaking };
  const own = netOfReturn(ctx, p).netMinor;
  return { marked: false, words: speaking, restMinor, paidMinor: own === null || restMinor === null ? null : own - restMinor, settles: held.filter((q) => q.label !== p.label) };
}

/** Null as soon as one of them is unknown. */
const sum = (minors: readonly (number | null)[]): number | null => minors.reduce<number | null>((all, m) => (all === null || m === null ? null : all + m), 0);

export interface EndedPeriod {
  label: string;
  periodStart: string;
  periodEnd: string;
  method: string;
  filed: boolean;
  /** The statutory date: the payment is due then, an extension moves only the filing. */
  dueDate: string;
}

/** The start of the books: the Stichtag or the creation day, or an earlier first booking that still stands. */
function firstBookDay(ctx: WorkspaceContext): BooksStart {
  const base = baseBooksStartOf(ctx);
  const rows = ctx.store.db
    .prepare(
      `SELECT id, date FROM journal_entry
        WHERE workspace_id = ? AND status = 'posted' AND reverses_entry_id IS NULL AND date <= ?
          AND NOT (source = 'import' AND (idempotency_key LIKE ? OR idempotency_key LIKE ?))
        ORDER BY date, rowid`,
    )
    .iterate(ctx.workspaceId, base.date, `${OPENING_KEY_PREFIX}:%`, `${BANK_OPENING_KEY_PREFIX}:%`) as IterableIterator<{ id: string; date: string }>;
  for (const r of rows) {
    if (r.date === base.date && base.source !== 'workspace_created') break;
    if (isLiveNow(ctx, r.id)) return { date: r.date.slice(0, 10), source: 'first_posting', inclusive: true };
  }
  return base;
}

/**
 * The ended periods nobody said are paid, OLDEST FIRST, from `vat.due_from` or else the first period of the books. Filed or not:
 * the two are different questions. A year without a MWST method has none.
 */
export function unpaidPeriods(ctx: WorkspaceContext): EndedPeriod[] {
  const today = bookToday(ctx);
  const from = vatDueFrom(ctx);
  const start = firstBookDay(ctx);
  const outside = (periodEnd: string): boolean => (from !== null ? periodEnd < from : periodPredatesBooks(periodEnd, start));
  const words = paidWords(ctx);
  const out: EndedPeriod[] = [];
  for (let y = Math.max(MWST_FIRST_YEAR, Number((from ?? start.date).slice(0, 4))); y <= Number(today.slice(0, 4)); y += 1) {
    out.push(...periodsOfYear(ctx, y).filter((p) => p.periodEnd < today && !outside(p.periodEnd) && !paidCover(ctx, words, p).marked));
  }
  return out.sort((a, b) => a.periodEnd.localeCompare(b.periodEnd));
}

/** The whole periods of a year (none without a MWST method). */
export function periodsOfYear(ctx: WorkspaceContext, year: number): EndedPeriod[] {
  const listed = listVatPeriods(ctx, { year: String(year) });
  if (!listed.ok) return [];
  return (listed.periods as (Omit<EndedPeriod, 'dueDate'> & { statutoryDueDate: string })[]).map((p) => ({
    label: p.label, periodStart: p.periodStart, periodEnd: p.periodEnd, method: p.method, filed: p.filed, dueDate: p.statutoryDueDate,
  }));
}

/** The net sum exactly as the return says it, a credit below zero, or its refusal and no sum. */
export function netOfReturn(ctx: WorkspaceContext, p: Pick<EndedPeriod, 'periodStart' | 'periodEnd'>): { netMinor: number; refusal: null } | { netMinor: null; refusal: string } {
  const r = vatReturnFor(ctx, 'vat_paid', { periodStart: p.periodStart, periodEnd: p.periodEnd });
  return r.ok ? { netMinor: Number(r.payableMinor) - Number(r.creditMinor), refusal: null } : { netMinor: null, refusal: r.error };
}

/**
 * MWST booked in the period WITHOUT A TAX CODE, which the return leaves out: over the standing bookings in which no line carries a code,
 * what each made 2200/2201 grow by plus what it made 1170/1171 grow by. Growth only, per booking: a payment, a refund of Vorsteuer and
 * a transfer between the accounts come to 0 by arithmetic, and a payment never hides a sale of the same sum. Left out by a stored fact:
 * the opening entry (its key) and the A38 settlement (its source). It is a figure about bookings and says nothing about what they were for.
 */
export function withoutTaxCodeMinor(ctx: WorkspaceContext, periodStart: string, periodEnd: string): number {
  const rows = ctx.store.db
    .prepare(
      `SELECT e.id AS id,
              SUM(CASE WHEN a.number IN ('2200', '2201') THEN l.base_credit_minor - l.base_debit_minor ELSE 0 END) AS output,
              SUM(CASE WHEN a.number IN ('1170', '1171') THEN l.base_debit_minor - l.base_credit_minor ELSE 0 END) AS input
         FROM journal_entry e
         JOIN journal_line l ON l.entry_id = e.id
         JOIN account a ON a.id = l.account_id AND a.workspace_id = e.workspace_id
        WHERE e.workspace_id = ? AND e.status = 'posted' AND e.date >= ? AND e.date <= ?
          AND e.reverses_entry_id IS NULL AND e.source <> 'vat_settlement'
          AND NOT (e.source = 'import' AND e.idempotency_key LIKE ?)
        GROUP BY e.id
       HAVING MAX(CASE WHEN l.tax_code IS NOT NULL THEN 1 ELSE 0 END) = 0 AND (output > 0 OR input > 0)`,
    )
    .all(ctx.workspaceId, periodStart, periodEnd, `${OPENING_KEY_PREFIX}:%`) as { id: string; output: number; input: number }[];
  return rows.filter((r) => isLiveNow(ctx, r.id)).reduce((sum, r) => sum + Math.max(0, r.output) + Math.max(0, r.input), 0);
}
