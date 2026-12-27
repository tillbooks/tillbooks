/**
 * A07 §3.1b: THE DAY A REVERSAL REPORTS ON (MWST-Info 19 Ziff. 2.5.1 and 2.5.3: a reduction of the consideration carries
 * the rate of the Leistung it reduces; MWSTG Art. 41 Abs. 1: in the period it is booked in).
 *
 * A reversal mirrors its whole target, `journal_line.supply_date` included. A line with a Leistungsdatum therefore finds
 * its rate by itself; a line WITHOUT one fell back to the reversal's own date, and a sale of December 2023 at 7.7 %
 * reversed in February 2024 stood on Ziffer 303 (8.1 %). `journal_entry.reversed_day` holds what the book knows and no
 * column said: the undated lines of this reversal undo a booking of that day. `postEntry` alone writes it, at the post,
 * and only across a change of the statutory rates. An entry from before the column has none, so no filed period moves.
 *
 * THE METHOD IS ASKED AT THE READ, never at the post: the order in which a change of method and a reversal are entered
 * does not matter. Where the day of the Leistung and the day of the reversal lie under DIFFERENT methods, no published
 * rule of the ESTV was found (MWST-Info 12 Ziff. 2.2.4 and 3.2.4 say nothing about reductions). TILL then changes no
 * figure, names the entry (`reversalMethodFindings`), and a person states the day that counts (`stateReversalMethod`).
 * That holds within one set of rates too, where the line carries a Leistungsdatum: unanswered, such a line is resolved
 * under the method of that day and can stand on a Ziffer the return's own form does not have.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { entryTextFor } from '../settlement/entryText.js';
import { vatRatesOn } from './rateEras.js';
import { methodOn } from './saldoGenerations.js';
import { countedIn, countingDayOf } from './dutyWindow.js';
import { acrossAnswers, stateAcrossChange } from './across/frame.js';
import { taxedByFlatRate } from './flatRate.js';

export const REVERSAL_ANSWERS = ['supply_day', 'reversal_day'] as const;
export type ReversalAnswer = (typeof REVERSAL_ANSWERS)[number];

/** Every answer `state_reversal_method` knows: those of a reversal, and what the stories of `across/` add. */
export function statementAnswers(): string[] {
  return [...REVERSAL_ANSWERS, ...acrossAnswers()];
}

/** An optional reason, short enough for one line of the history. */
export const REVERSAL_STATEMENT_REASON_MAX = 200;

/** Whether two days lie in two eras of the statutory rates TILL knows. A day before the first known era answers no. */
function ratesDiffer(a: string, b: string): boolean {
  const [x, y] = [vatRatesOn(a), vatRatesOn(b)];
  return x !== null && y !== null && x.effectiveFrom !== y.effectiveFrom;
}

/** `journal_entry.reversed_day` of an entry about to be posted: the day its target booked, or undid in its turn. */
export function reversedDayFor(ctx: WorkspaceContext, reversesEntryId: string | undefined, date: string): string | null {
  if (reversesEntryId === undefined) return null;
  const target = ctx.store.db
    .prepare('SELECT COALESCE(reversed_day, date) AS day FROM journal_entry WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, reversesEntryId) as { day: string } | undefined;
  return target !== undefined && ratesDiffer(target.day, date) ? target.day : null;
}

/** What a tagged line knows about its day. */
export interface DatedLine {
  readonly entry_id: string;
  /** The entry's own date. */
  readonly date: string;
  /** The Leistungsdatum stated on the line. */
  readonly supply_date: string | null;
  /** The day the entry undoes (`journal_entry.reversed_day`). */
  readonly reversed_day: string | null;
  readonly reverses_entry_id: string | null;
  readonly tax_code: string;
}

export interface ReversalStatement {
  readonly answer: ReversalAnswer;
  readonly reason: string | null;
  readonly by: string;
  readonly at: string;
}

/** The statement in force per entry: its newest, unless that took it back. */
export function reversalStatements(ctx: WorkspaceContext): Map<string, ReversalStatement> {
  const rows = ctx.store.db
    .prepare('SELECT entry_id, answer, reason, actor, recorded_at FROM vat_reversal_statement WHERE workspace_id = ? ORDER BY rowid')
    .all(ctx.workspaceId) as { entry_id: string; answer: ReversalAnswer | 'withdrawn'; reason: string | null; actor: string; recorded_at: string }[];
  const out = new Map<string, ReversalStatement>();
  for (const r of rows) {
    if (r.answer === 'withdrawn') out.delete(r.entry_id);
    else out.set(r.entry_id, { answer: r.answer, reason: r.reason, by: r.actor, at: r.recorded_at });
  }
  return out;
}

const TURNOVER_KINDS = "('output', 'zero', 'exempt')";
/** The kinds whose Ziffer or rate depends on the day; Vorsteuer and import are claimed as booked, whatever the day. */
const DAY_KINDS = { effektiv: "('output', 'reverse_charge')", saldo: "('output', 'zero', 'exempt', 'reverse_charge')" };

/**
 * Whether the return this entry is booked in can compute the day of the Leistung: the Saldosteuersatz taxes the turnover
 * of its period as ONE sum on its own Ziffer, so a reversed turnover has no other place on that form.
 */
function supplyDayComputable(ctx: WorkspaceContext, entryId: string, method: string): boolean {
  if (!taxedByFlatRate(method)) return true;
  return (
    ctx.store.db
      .prepare(
        `SELECT 1 FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
           JOIN tax_code c ON c.workspace_id = e.workspace_id AND c.code = l.tax_code
          WHERE e.workspace_id = ? AND e.id = ? AND c.kind IN ${TURNOVER_KINDS}`,
      )
      .get(ctx.workspaceId, entryId) === undefined
  );
}

/** The statement that counts: `supply_day` counts for nothing once a later change of method put the entry on a form without it. */
function counting(ctx: WorkspaceContext, entryId: string, statement: ReversalStatement | undefined, method: string): ReversalStatement | null {
  if (statement === undefined) return null;
  return statement.answer === 'reversal_day' || supplyDayComputable(ctx, entryId, method) ? statement : null;
}

export interface VatDays {
  /**
   * The day a line reports on: it picks the Ziffer, the rate and the rate era. `regime` is the day whose METHOD resolves
   * its code: the same day, or the reversal's own once a person stated the day, since the return knows one method.
   */
  of(line: DatedLine): { day: string; regime: string };
  /** The day of the Leistung of a reversal's line, where it lies under another method than the reversal; else null. */
  open(line: DatedLine): string | null;
}

/** One reading of the lines of a return: methods and statements are looked up once. */
export function vatDays(ctx: WorkspaceContext): VatDays {
  const methods = new Map<string, string>();
  const method = (day: string): string => {
    let m = methods.get(day);
    if (m === undefined) {
      m = methodOn(ctx, day).method;
      methods.set(day, m);
    }
    return m;
  };
  const isReverseCharge = (code: string): boolean =>
    ctx.store.db.prepare("SELECT 1 FROM tax_code WHERE workspace_id = ? AND code = ? AND kind = 'reverse_charge'").get(ctx.workspaceId, code) !== undefined;
  let stated: Map<string, ReversalStatement> | null = null;
  const answers = new Map<string, ReversalAnswer | null>();
  /** The day a line counts on stands wherever its own date would (`dutyWindow.ts`). */
  const counts = (line: DatedLine): string => countingDayOf(ctx, line);
  const answerOf = (line: DatedLine): ReversalAnswer | null => {
    let answer = answers.get(line.entry_id);
    if (answer === undefined) {
      stated ??= reversalStatements(ctx);
      answer = counting(ctx, line.entry_id, stated.get(line.entry_id), method(counts(line)))?.answer ?? null;
      answers.set(line.entry_id, answer);
    }
    return answer;
  };
  const open = (line: DatedLine): string | null => {
    if (line.reverses_entry_id === null) return null;
    const day = line.supply_date ?? line.reversed_day;
    return day !== null && method(day) !== method(counts(line)) ? day : null;
  };
  const on = (day: string) => ({ day, regime: day });
  return {
    open,
    of(line) {
      const between = open(line);
      if (between !== null) {
        const answer = answerOf(line);
        if (answer !== null) return { day: answer === 'supply_day' ? between : counts(line), regime: counts(line) };
      }
      if (line.supply_date !== null) return on(line.supply_date);
      // One method on both days, or nothing moves. Under Saldo the flat rate taxes the turnover of a period as one sum,
      // so only the Bezugsteuer, which is never part of it, keeps the rate of its day.
      if (line.reversed_day === null || method(line.reversed_day) !== method(counts(line))) return on(counts(line));
      return on(method(counts(line)) === 'effektiv' || isReverseCharge(line.tax_code) ? line.reversed_day : counts(line));
    },
  };
}

export interface ReversedAmount {
  readonly baseMinor: number;
  readonly taxMinor: number;
}

/** A reversal between two methods, for the check before filing. */
export interface ReversalMethodFinding {
  readonly entryId: string;
  readonly date: string;
  readonly description: string | null;
  /** The day of the Leistung it takes back, and the method that governed it. */
  readonly supplyDay: string;
  readonly supplyMethod: string;
  readonly method: string;
  /** The consideration and the tax it takes back in the base currency, signed as booked: sales and purchases apart. */
  readonly sales: ReversedAmount | null;
  readonly purchases: ReversedAmount | null;
  /** Whether the return can compute `supply_day`; false: only `reversal_day` can be stated. */
  readonly supplyDayComputable: boolean;
  /** What a person stated, or null: then every figure stays as if nobody had asked. */
  readonly statement: ReversalStatement | null;
}

/** Every reversal booked in the period (or the one `entryId`) whose Leistung lies under another method and whose Ziffer hangs on the day, oldest first. */
export function reversalMethodFindings(ctx: WorkspaceContext, periodStart: string, periodEnd: string, entryId?: string): ReversalMethodFinding[] {
  const counted = countedIn(ctx, 'e', periodStart, periodEnd);
  const rows = ctx.store.db
    .prepare(
      `SELECT e.id AS entry_id, e.date, e.description, e.reversed_day, e.reverses_entry_id, l.supply_date, l.tax_code, c.kind,
              l.base_debit_minor, l.base_credit_minor, l.tax_base_minor, l.tax_amount_minor
         FROM journal_entry e
         JOIN journal_line l ON l.entry_id = e.id
         JOIN tax_code c ON c.workspace_id = e.workspace_id AND c.code = l.tax_code
        WHERE e.workspace_id = ? AND e.status = 'posted' AND e.reverses_entry_id IS NOT NULL AND ${counted.sql}${entryId === undefined ? '' : ' AND e.id = ?'}
        ORDER BY e.date, e.id, l.rowid`,
    )
    .all(ctx.workspaceId, ...counted.params, ...(entryId === undefined ? [] : [entryId])) as (DatedLine & {
    description: string | null;
    kind: string;
    base_debit_minor: number;
    base_credit_minor: number;
    tax_base_minor: number | null;
    tax_amount_minor: number | null;
  })[];
  const days = vatDays(ctx);
  const textFor = entryTextFor(ctx);
  const stated = reversalStatements(ctx);
  const found = new Map<string, { -readonly [K in keyof ReversalMethodFinding]: ReversalMethodFinding[K] }>();
  for (const r of rows) {
    const day = days.open(r);
    if (day === null) continue;
    const method = methodOn(ctx, countingDayOf(ctx, r)).method;
    if (!DAY_KINDS[taxedByFlatRate(method) ? 'saldo' : 'effektiv'].includes(`'${r.kind}'`)) continue;
    const creditNatural = r.kind === 'output' || r.kind === 'zero' || r.kind === 'exempt';
    const base = creditNatural ? r.base_credit_minor - r.base_debit_minor : r.base_debit_minor - r.base_credit_minor;
    // The trace is in the currency of the line: scaled to francs by the line itself, rounded once.
    const trace = r.tax_base_minor ?? 0;
    const tax = trace === 0 ? 0 : Math.round(((r.tax_amount_minor ?? 0) / trace) * base);
    const at = found.get(r.entry_id) ?? {
      entryId: r.entry_id,
      date: r.date,
      // Withheld from a seat that may not see payers.
      description: textFor(r.entry_id, r.description),
      supplyDay: day,
      supplyMethod: methodOn(ctx, day).method,
      method,
      sales: null,
      purchases: null,
      supplyDayComputable: supplyDayComputable(ctx, r.entry_id, method),
      statement: counting(ctx, r.entry_id, stated.get(r.entry_id), method),
    };
    const side = creditNatural ? 'sales' : 'purchases';
    at[side] = { baseMinor: (at[side]?.baseMinor ?? 0) + base, taxMinor: (at[side]?.taxMinor ?? 0) + tax };
    if (day < at.supplyDay) at.supplyDay = day;
    found.set(r.entry_id, at);
  }
  return [...found.values()];
}

export interface StateReversalMethodInput {
  entryId: unknown;
  answer?: unknown;
  withdraw?: unknown;
  reason?: unknown;
  idempotencyKey: unknown;
}

/**
 * A person states on which day a reversal between two methods reports: the day of the Leistung (`supply_day`) or the day
 * of the reversal (`reversal_day`); `withdraw: true` takes the statement back. Append-only. It never posts, so it asks
 * for the lock itself: refused once the return that carries the reversal is filed.
 */
export function stateReversalMethod(ctx: WorkspaceContext, input: StateReversalMethodInput): Result {
  const { entryId, idempotencyKey: key } = input;
  if (typeof key !== 'string' || key.length === 0) return err('invalid_input', { field: 'idempotencyKey' });
  if (typeof entryId !== 'string' || entryId.length === 0) return err('invalid_input', { field: 'entryId' });
  // A line of the list across a change is its story's; everything else is a reversal between two methods, below.
  const own = stateAcrossChange(ctx, input);
  if (own !== undefined) return own;
  if (input.withdraw !== undefined && typeof input.withdraw !== 'boolean') return err('invalid_input', { field: 'withdraw', expected: 'boolean' });
  const withdraw = input.withdraw === true;
  if (withdraw ? input.answer !== undefined && input.answer !== null : !REVERSAL_ANSWERS.includes(input.answer as ReversalAnswer)) {
    return err('invalid_input', { field: 'answer', expected: withdraw ? 'none with withdraw' : REVERSAL_ANSWERS.join(' | ') });
  }
  if (input.reason !== undefined && input.reason !== null && typeof input.reason !== 'string') return err('invalid_input', { field: 'reason', expected: 'string' });
  const reason = typeof input.reason === 'string' && input.reason.trim() !== '' ? input.reason.trim() : null;
  if (reason !== null && reason.length > REVERSAL_STATEMENT_REASON_MAX) return err('invalid_input', { field: 'reason', maxLength: REVERSAL_STATEMENT_REASON_MAX });
  const answer = withdraw ? 'withdrawn' : (input.answer as ReversalAnswer);

  // A key reused for a different request is refused, never answered with the old result (`vat_due_extend`'s rule).
  const holder = ctx.store.db
    .prepare('SELECT entry_id, answer, reason FROM vat_reversal_statement WHERE workspace_id = ? AND idempotency_key = ?')
    .get(ctx.workspaceId, key) as { entry_id: string; answer: string; reason: string | null } | undefined;
  if (holder !== undefined && (holder.entry_id !== entryId || holder.answer !== answer || holder.reason !== reason)) {
    return err('idempotency_key_conflict', { idempotencyKey: key, reason: 'this key already recorded a different statement; a retry must repeat the same request' });
  }
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, 'state_reversal_method');
  if (replayed !== undefined) return replayed;

  const entry = ctx.store.db
    .prepare("SELECT date FROM journal_entry WHERE workspace_id = ? AND id = ? AND status = 'posted'")
    .get(ctx.workspaceId, entryId) as { date: string } | undefined;
  if (entry === undefined) return err('not_found', { entryId });
  // The period that COUNTS the line decides, not the month it is dated in.
  const counts = countingDayOf(ctx, { entry_id: entryId, date: entry.date });
  const before = reversalMethodFindings(ctx, counts, counts, entryId)[0];
  if (before === undefined) return err('nothing_to_state', { entryId, reason: 'Not a reversal whose Leistung has a known day under another MWST method than its own, on a line whose Ziffer depends on the day.' });
  const period = counts.slice(0, 7);
  const filed = ctx.store.db
    .prepare("SELECT 1 FROM period_lock WHERE workspace_id = ? AND period = ? AND kind = 'hard' AND reason = 'vat_filed'")
    .get(ctx.workspaceId, period);
  if (filed !== undefined) return err('period_filed', { period, entryId });
  if (withdraw && before.statement === null) return err('no_statement', { entryId });

  if (answer === 'supply_day' && !before.supplyDayComputable) {
    return err('supply_day_not_computable', {
      entryId,
      reason: 'The return the reversal is booked in uses the Saldosteuersatz: it taxes the turnover of its period as one sum, so TILL cannot put a reversed turnover on the Ziffer or the rate of the day of the Leistung.',
      hint: 'State reversal_day, or file this period in the ESTV ePortal by hand once the Treuhänder has settled the day of the Leistung.',
    });
  }

  return ctx.store.rememberIdempotent(ctx.workspaceId, key, 'state_reversal_method', () => {
    const now = ctx.clock.now();
    ctx.store.db
      .prepare('INSERT INTO vat_reversal_statement (id, workspace_id, entry_id, answer, reason, idempotency_key, actor, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(ctx.ids.next('vatrev'), ctx.workspaceId, entryId, answer, reason, key, ctx.actor, now);
    ctx.audit.record({ entityKind: 'vat_reversal_statement', entityId: entryId, action: withdraw ? 'archive' : 'update', actor: ctx.actor, at: now });
    // Facts of the statement only: this answer is kept and replayed to any seat, and a booking's text can name a payer.
    return ok({ entryId, statement: withdraw ? null : { answer, reason, by: ctx.actor, at: now } });
  });
}
