/**
 * Which posted entries lack a MWST code where one belongs: the one answer behind the review's reason `no_code`, the
 * closing and MWST checklists (`no_missing_tax_codes`) and `detect_anomalies`. It points, it changes nothing.
 *
 * - Effektiv: income, and a cost somebody typed (by hand, the agent, a bank line, an import). A bill, a claim or a
 *   payout asked for its code where it was made, and «none» is an answer there.
 * - Saldosteuersatz: income, and money typed onto the credit side of a cost account (it may be turnover). A cost
 *   itself carries no input tax.
 * - Not registered on the day: nothing. The day is the supply's; a closed era answers by its own method.
 *
 * Income always asks, on every account: interest without a code is missing in Ziffer 200 and 230 too, and nobody can say
 * it away here, a code without tax is its answer. A cost is quiet on accounts that never carry a code (wages and social
 * insurance, depreciation, interest and bank charges, direct taxes), and where a person or an agent SAID that it has no
 * MWST (`vat_no_code_state`). TILL never concludes that from what was booked before (two critics, 23.12.2026).
 *
 * An entry taken back asks nothing, if the reversal is dated up to `end` and stands itself. One taken back later still
 * asks: the return of its period lacks it.
 */

import type { WorkspaceContext } from '../context.js';
import { entryTextHidden } from '../settlement/entryText.js';
import { VAT_FREE_ENTRY_SOURCES } from '../ledger/postEntry.js';
import { vatRegisteredOn } from './needsTaxCode.js';
import { methodOn } from './saldoGenerations.js';

/** The sources whose cost lines a person or an agent typed without being asked for a code: all of `post_entry`, and the bank. */
export const TYPED_SOURCES: readonly string[] = ['manual', 'invoice', 'payment', 'import', 'agent', 'camt'];
/** Cost groups of the Kontenrahmen KMU: wages and social insurance, depreciation, finance, direct taxes. */
const NEVER_CODED = ['50', '51', '52', '53', '54', '55', '56', '57', '68', '69', '89'] as const;

/** What somebody said and nobody took back. */
export interface NoCodeStatement {
  readonly id: string;
  readonly scope: 'entry' | 'supplier';
  /** The booking it was said on: the only one it answers for, or the one that names the supplier. */
  readonly entryId: string;
  readonly accountId: string | null;
  /** The bank line that prints the supplier's name; null for one booking. */
  readonly bankTxnId: string | null;
  readonly reason: string | null;
  readonly by: string;
  readonly at: string;
}

/** An entry with a line that should carry a code and does not, and what was said about it. */
export interface CodeQuestion {
  readonly entryId: string;
  /** An income line without a code: only a correction answers it. */
  readonly income: boolean;
  /** Its cost accounts without a code, each with the statement that answers for it. */
  readonly costs: readonly { readonly accountId: string; readonly statementId: string | null; /** Money only went out: a word on whom the bank paid can answer it. */ readonly onlyPaid: boolean }[];
}

export interface CodeQuestionRange {
  start: string;
  end: string;
  /** Only this entry. */
  entryId?: string;
  /** Count a reversal dated after `end` too: what the books say now, and not what the period's return holds. */
  reversedLater?: boolean;
}

/** One account of an entry, once per side, day and with or without a code: a payroll of 2000 lines is a handful of these. */
interface Leg {
  entry_id: string;
  source: string;
  day: string;
  account_id: string;
  number: string;
  type: string;
  debit: number;
  coded: number;
}

const neverCoded = (number: string): boolean => NEVER_CODED.some((g) => number.startsWith(g));
const DAY_WITHOUT_END = '9999-12-31';

/** The entries that a reversal dated up to `end` took back, unless that reversal was itself taken back. */
function takenBack(ctx: WorkspaceContext, end: string): (id: string) => boolean {
  const rows = ctx.store.db
    .prepare("SELECT id, reverses_entry_id AS of FROM journal_entry WHERE workspace_id = ? AND status = 'posted' AND date <= ? AND reverses_entry_id IS NOT NULL")
    .all(ctx.workspaceId, end) as { id: string; of: string }[];
  const by = new Map(rows.map((r) => [r.of, r.id]));
  return (id) => {
    // Reversal of a reversal of ...: an odd number of them takes the entry back.
    let hops = 0;
    for (let at = by.get(id); at !== undefined && hops <= rows.length; at = by.get(at)) hops += 1;
    return hops % 2 === 1;
  };
}

/** Every statement that stands, in the order said. */
export function standingNoCode(ctx: WorkspaceContext): NoCodeStatement[] {
  return ctx.store.db
    .prepare(
      `SELECT s.id, s.scope, s.entry_id AS entryId, s.account_id AS accountId, s.bank_txn_id AS bankTxnId, s.reason, s.actor AS by, s.recorded_at AS at
         FROM vat_no_code_statement s
        WHERE s.workspace_id = ? AND s.action = 'stated'
          AND NOT EXISTS (SELECT 1 FROM vat_no_code_statement w WHERE w.workspace_id = s.workspace_id AND w.withdraws = s.id)
        ORDER BY s.rowid`,
    )
    .all(ctx.workspaceId) as unknown as NoCodeStatement[];
}

/** One printed name: letter case, spaces and signs nobody sees do not count, anything else does. Null when it names nobody. */
function printedName(raw: string | null): { key: string; name: string } | null {
  const name = (raw ?? '').replace(/\p{Cf}/gu, '').replace(/\s+/g, ' ').trim();
  // ISO 20022 fills an empty field with NOTPROVIDED; a dash alone is nobody either.
  if (!/[\p{L}\p{N}]/u.test(name) || /^not ?provided$/i.test(name)) return null;
  return { key: name.toLocaleLowerCase('de-CH'), name };
}

/**
 * The payee a bank line prints, or null: no name, two names, or money that came in. The debtor of a debit is the company itself, so it is
 * never read. A returned movement keeps the roles of the original (SIX, R-transactions), its creditor is the company, so it names nobody.
 */
function payeeOfLines(ctx: WorkspaceContext, where: string, id: string): BankPayee | null {
  const rows = ctx.store.db
    .prepare(
      `SELECT DISTINCT t.id AS line, t.credit_debit = 'DBIT' AND t.reversal_ind = 0 AS paid, dt.counterparty_name AS name
         FROM bank_txn t
         LEFT JOIN bank_line_decision d ON d.bank_txn_id = t.id AND d.workspace_id = t.workspace_id
         LEFT JOIN bank_txn_detail dt ON dt.bank_txn_id = t.id AND dt.workspace_id = t.workspace_id
        WHERE t.workspace_id = ? AND ${where}
        ORDER BY t.id`,
    )
    .all(ctx.workspaceId, id) as { line: string; paid: number; name: string | null }[];
  const names = rows.map((r) => (r.paid === 1 ? printedName(r.name) : null));
  const first = names[0];
  if (first === undefined || first === null || names.some((p) => p === null || p.key !== first.key)) return null;
  return { ...first, bankTxnId: rows[0]!.line };
}

export interface BankPayee {
  readonly key: string;
  readonly name: string;
  /** The bank line that prints it. */
  readonly bankTxnId: string;
}

/**
 * Whom the bank paid with this booking, as the bank printed it: the one name of its outgoing lines, or null when there is no
 * bank line, a line without a name, or two names. A line somebody matched to the booking and took off again says nothing; one
 * the booking was made from still does, because that booking was then reversed as it stood.
 */
export const bankPayeeOf = (ctx: WorkspaceContext, entryId: string): BankPayee | null =>
  payeeOfLines(ctx, "d.entry_id = ? AND (d.superseded_at IS NULL OR d.state = 'booked')", entryId);

/** Whom a supplier word was said for: the name on its own bank line, whatever became of the booking since. */
export const statedPayeeOf = (ctx: WorkspaceContext, bankTxnId: string): BankPayee | null => payeeOfLines(ctx, 't.id = ?', bankTxnId);

/** The entries of the range with a line that lacks its code, in the order booked, answered ones included. */
export function codeQuestions(ctx: WorkspaceContext, range: CodeQuestionRange): CodeQuestion[] {
  const marks = (list: readonly string[]) => list.map(() => '?').join(', ');
  const legs = ctx.store.db
    .prepare(
      `SELECT l.entry_id, e.source, COALESCE(l.supply_date, e.date) AS day, l.account_id, a.number, a.type,
              l.base_debit_minor > 0 AS debit, l.tax_code IS NOT NULL AS coded
         FROM journal_entry e
         JOIN journal_line l ON l.entry_id = e.id
         JOIN account a ON a.id = l.account_id AND a.workspace_id = e.workspace_id
        WHERE e.workspace_id = ? AND e.status = 'posted' AND e.date BETWEEN ? AND ? AND e.reverses_entry_id IS NULL
          AND e.source NOT IN (${marks(VAT_FREE_ENTRY_SOURCES)})
          AND a.type IN ('income', 'expense')
          AND (l.base_debit_minor > 0 OR l.base_credit_minor > 0)
          ${range.entryId === undefined ? '' : 'AND e.id = ?'}
        GROUP BY e.rowid, l.account_id, debit, coded, day
        ORDER BY e.date, e.created_at, e.rowid`,
    )
    .all(ctx.workspaceId, range.start, range.end, ...VAT_FREE_ENTRY_SOURCES, ...(range.entryId === undefined ? [] : [range.entryId])) as Leg[];

  const methods = new Map<string, string>();
  const methodOf = (day: string): string => {
    let held = methods.get(day);
    if (held === undefined) methods.set(day, (held = vatRegisteredOn(ctx, day) ? methodOn(ctx, day).method : 'none'));
    return held;
  };
  const costAsks = (l: Leg): boolean => {
    if (l.type !== 'expense' || !TYPED_SOURCES.includes(l.source) || neverCoded(l.number)) return false;
    const method = methodOf(l.day);
    return method === 'effektiv' || (method !== 'none' && l.debit === 0);
  };

  const reversed = takenBack(ctx, range.reversedLater === true ? DAY_WITHOUT_END : range.end);
  const byEntry = new Map<string, string>();
  const bySupplier = new Map<string, string>();
  for (const s of standingNoCode(ctx)) {
    if (s.scope === 'entry') byEntry.set(s.entryId, s.id);
    else {
      const payee = statedPayeeOf(ctx, s.bankTxnId as string);
      if (payee !== null) bySupplier.set(`${s.accountId}|${payee.key}`, s.id);
    }
  }

  const out: CodeQuestion[] = [];
  for (let i = 0; i < legs.length; ) {
    const id = legs[i]!.entry_id;
    const open: Leg[] = [];
    for (; i < legs.length && legs[i]!.entry_id === id; i += 1) if (legs[i]!.coded === 0) open.push(legs[i]!);
    const income = open.some((l) => l.type === 'income' && methodOf(l.day) !== 'none');
    const costs = open.filter(costAsks);
    if ((!income && costs.length === 0) || reversed(id)) continue;
    const said = byEntry.get(id);
    const payee = said === undefined && bySupplier.size > 0 && costs.length > 0 ? bankPayeeOf(ctx, id) : null;
    const accounts = [...new Set(costs.map((l) => l.account_id))];
    out.push({
      entryId: id,
      income,
      costs: accounts.map((accountId) => {
        // Money that came back from a supplier is another question: a word about their costs does not answer it.
        const onlyPaid = costs.every((l) => l.account_id !== accountId || l.debit === 1);
        return { accountId, onlyPaid, statementId: said ?? (payee !== null && onlyPaid ? bySupplier.get(`${accountId}|${payee.key}`) : undefined) ?? null };
      }),
    });
  }
  return out;
}

/**
 * What one posted entry asks at any point its period may be read from: on its own day, or once a later reversal of it was
 * taken back or not yet dated. Undefined when it asks at none.
 */
export function codeQuestionOf(ctx: WorkspaceContext, entryId: string, date: string): CodeQuestion | undefined {
  const turns = ctx.store.db
    .prepare(
      `WITH RECURSIVE chain(id, date) AS (
         SELECT id, date FROM journal_entry WHERE workspace_id = @ws AND id = @id
         UNION SELECT r.id, r.date FROM journal_entry r JOIN chain c ON r.reverses_entry_id = c.id WHERE r.workspace_id = @ws AND r.status = 'posted')
       SELECT DISTINCT date FROM chain WHERE date > @date ORDER BY date`,
    )
    .all({ ws: ctx.workspaceId, id: entryId, date }) as { date: string }[];
  for (const end of [date, ...turns.map((t) => t.date)]) {
    const question = codeQuestions(ctx, { start: date, end, entryId })[0];
    if (question !== undefined) return question;
  }
  return undefined;
}

/** For which bookings this reader may see whom the bank paid: the right of the bank's own pages (`list_bank_inbox`), and the entry's text. */
export function payeeReader(ctx: WorkspaceContext): (entryId: string) => boolean {
  if (!ctx.capabilities.assert('read_sales').ok) return () => false;
  const hidden = entryTextHidden(ctx);
  return (entryId) => !hidden(entryId);
}

/** Whether something in it still waits for a code or a word. */
export const isOpenQuestion = (q: CodeQuestion): boolean => q.income || q.costs.some((c) => c.statementId === null);

/** The entries dated `start` to `end` with a line that should carry a code and does not, in the order booked. */
export function entriesMissingCode(ctx: WorkspaceContext, start: string, end: string): string[] {
  return codeQuestions(ctx, { start, end }).filter(isOpenQuestion).map((q) => q.entryId);
}
