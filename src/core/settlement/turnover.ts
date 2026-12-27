/**
 * D203, THE TURNOVER FROM THE BOOKS: `turnover_summary`, `turnover_entries` and `settlement_periods`, the reads the Umsatz page's
 * figures stand on (A42 section 16).
 *
 * THE FIGURES ARE THE BOOKS (D203 point 2). Every figure is a sum over POSTED journal entries dated in the
 * window, the year-end close excluded exactly as the Erfolgsrechnung excludes it (`source != 'close'`), so the
 * turnover equals the income statement's 3xxx lines to the Rappen (the invariant
 * `test/settlement/turnover-summary.test.mjs` pins). Nothing here reads a processor payout as turnover, nothing
 * reads the settlement feed, and nothing recomputes an event: an event counts once the import booked it.
 *
 *  - Turnover excl. VAT: credit minus debit on the revenue accounts, the Erfolgsrechnung's own position 1
 *    Nettoerlöse (`erfolgSectionFor` = `netto_erloese`: 30xx to 38xx of type income or expense, so an
 *    Erlösminderung on 38xx lowers it and 39xx Bestandesänderungen stay out; critic r1 L1, one source of truth).
 *  - Output VAT (RE-CUT after critic r3, three FAILs): credit minus debit on 2200 ONLY in the entries attributed
 *    through `settlement_event.entry_id` (its one writer is `import_settlement`) to a `sale` or `refund` event,
 *    plus their reversal chains, which inherit the attribution WITHOUT a sign flip (a reversal's lines are
 *    already mirrored, `reverseEntry.ts`). No other entry is read for it, so neither the MWST-Saldierung (whose
 *    Saldo form books its difference to 3809, a revenue account) nor an invoice reaches it. Its form lines are
 *    those of the tax codes on those entries' revenue lines.
 *  - Fee input VAT: debit minus credit on 1170 and 1171, the same way, over `processing_fee` and `service_fee`
 *    chains only (a `third_party_payout`'s input VAT is no fee). Null under the Saldo or Pauschal method, which
 *    deducts no input VAT (`vatMethod` names the method).
 *  - Sales: ONE set read from `settlement_event` joined to its `journal_entry` (both workspace-fenced, posted,
 *    no close, the window on the ENTRY's date): kind `sale`, carrying a revenue line with a positive revenue net,
 *    and standing through the window's end by its reversal chain (`reversalChainOf` and `signedCountThrough`,
 *    multi-hop, a reversal dated before its target included). Never the feed, a test flag or an inclusion row.
 *    The average is that set's revenue net divided by its count. Refunds and negative nets go to the reductions.
 *  - `settlementTurnoverMinor`: the part of the turnover the settlement sources carry (their `bySource` rows),
 *    by construction at most the turnover's settlement share and summed from the same entries.
 *  - A payout booked from its bank line carries its events in one entry (`breakdown`) or in entries of their own
 *    (`members_via_clearing`), tied by `settlement_event_override.entry_id`: `payoutParts.ts` reads such an entry back
 *    into one part per event, and everything here counts a part as it counts an entry of the import (23.12.2026).
 *  - Payouts: for such an entry what reached the bank account; for any other what left the clearing accounts OF ITS DAY
 *    (`clearingDays.ts`, `payoutOf`) for another balance account, in an entry with no revenue line that the settlement
 *    import did not book (the bank's payout booking, 1020 against 1095), plus an import's own `bank_payout` booking where
 *    a template books one. Money that left an account which counts for nobody that day is not in the figure: `moved`. A reversal nets with the payout it reverses (critic r1
 *    L2): one payout per chain, counted only while it is not zero. Never turnover: a payout-only window sums
 *    to zero.
 *
 * WHERE IT CAME FROM (`bySource`). An entry the import booked is its settlement source (system, processor); an
 * A11/A13 document's entry (or an entry of source `invoice` / `credit_note`) is `invoices`, and so is what the payment
 * of one took off (Skonto, a loss, an exchange difference), under the customer of the invoice; every other entry is `other`. A reversal belongs where the entry it reverses belongs. The sources and the months each sum to the
 * total by construction (one attribution per entry).
 *
 * WHO BOUGHT (`byCustomer`). A settlement event's payer refs (`refs.counterpartyName`, `refs.counterpartyEmail`,
 * else its counterparty text) or the document's contact. A governed seat sees a settlement payer masked unless
 * `settlement.agent_sees_email` is `shown` (A42 section 3); a contact name needs `read_master_data`.
 *
 * `settlement_periods` answers, per period of a unit, whether TILL observed settlement events there and whether
 * any of them waits (observed, never booked, its latest import outcome refused or waiting for a person, and no
 * active ignore or handled-outside answer): `to_book`, `booked` or `empty`. It reads what an import or a pull
 * recorded; a period nobody pulled yet is `empty` (the review of that period fetches it).
 *
 * THE BOOKINGS BEHIND A FIGURE (`turnover_entries`, turnover-2 of the Studio audit). One figure of the summary, or one
 * part of its turnover (a month, a source, a customer, the customers summed as the rest), as the posted entries it is
 * made of. Both reads take an entry's share from ONE function (`amountIn`) over the same window read, so the rows
 * always add up to the figure to the Rappen (`test/settlement/turnover-entries.test.mjs`).
 *
 * All are reads (capability `read_books`), write nothing, and name the workspace on every query (§H-TENANT).
 * The line query names it ONCE, on the entry (`e.workspace_id = ?`), and joins the account to the entry's own
 * workspace, so that one predicate is the fence a test can watch fail (critic r1 L4).
 */

import type { WorkspaceContext } from '../context.js';
import { liveAllocation } from '../payments/allocationLive.js';
import { ok, err } from '../result.js';
import type { Err, Result } from '../result.js';
import { computeLineTax } from '../vat/applyVat.js';
import { methodOn, methodsGoverning } from '../vat/saldoGenerations.js';
import { isRevenueAccount, PAYOUT_KINDS } from './revenueAccounts.js';
import { zurichParts } from '../banking/ebics/autoSync.js';
import { isSettlementDay } from './format.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { fiscalYearStartOf } from '../ledger/periods.js';
import { fiscalYearStartFor, yearRange } from '../reports/statementPeriod.js';
import { OPENING_KEY_PREFIX } from '../ledger/openingBalances.js';
import { reversalChainOf, signedCountThrough } from '../ledger/reversalChain.js';
import { activeOverridesOf } from './overrides.js';
import { seesPayers } from './entryText.js';
import { payoutBookingModeOf } from './payoutBreakdown.js';
import { payoutEntriesOf } from './payoutParts.js';
import { ClearingBook, payoutOf } from './clearingDays.js';
import type { ClearingAccount, MoneyLine } from './clearingDays.js';
import type { PayoutUnread } from './payoutParts.js';
import { emailOf, periodAround, reviewPeriodOf, REVIEW_PERIODS } from './review.js';
import type { ReviewPeriodUnit } from './review.js';
import { TURNOVER_MAX_DAYS } from './turnoverSpec.js';
import { taxedByFlatRate } from '../vat/flatRate.js';

export const TURNOVER_COMPARE = ['previous_period', 'previous_year', 'none'] as const;
export type TurnoverCompare = (typeof TURNOVER_COMPARE)[number];

export { TURNOVER_MAX_DAYS } from './turnoverSpec.js';
/** How many customers the summary names before it sums the rest. */
export const TURNOVER_TOP_DEFAULT = 10;
export const TURNOVER_TOP_MAX = 50;

const OUTPUT_VAT_NUMBERS = ['2200'];
const INPUT_VAT_NUMBERS = ['1170', '1171'];

export interface TurnoverSummaryInput {
  from?: unknown;
  to?: unknown;
  compare?: unknown;
  top?: unknown;
}

export interface TurnoverFigures {
  turnoverNetMinor: number;
  /** The part of the turnover the settlement sources carry (sum of their `bySource` rows). */
  settlementTurnoverMinor: number;
  /** The VAT on the settlement sources' sales and refunds (2200), never an invoice's or the Saldierung's. */
  outputVat: { amountMinor: number; formLines: string[] };
  /** The input VAT on the processor's fees; null when every method of the period is Saldo or Pauschal, which deduct none. */
  feeInputVat: { amountMinor: number; formLines: string[] } | null;
  sales: { count: number; netMinor: number; averageMinor: number | null };
  /** The revenue net of the entries that lower the turnover (refunds, credit notes, reversals), negative. */
  reductionsMinor: number;
  payouts: { count: number; amountMinor: number };
  /** Posted entries that carry a revenue line. */
  entries: number;
}

export interface TurnoverSourceFigure {
  key: string;
  kind: 'settlement' | 'invoices' | 'other';
  system: string | null;
  processor: string | null;
  turnoverNetMinor: number;
  salesCount: number;
}

export interface TurnoverMonth {
  month: string;
  turnoverNetMinor: number;
  bySource: Record<string, number>;
}

export interface TurnoverCustomer {
  key: string;
  name: string | null;
  email: string | null;
  masked: boolean;
  turnoverNetMinor: number;
  salesCount: number;
}

export type TurnoverSummaryOk = {
  period: { from: string; to: string };
  /** The book's own currency: every amount here is in it. */
  currency: string;
  /** The VAT method on the last day of the period (`effektiv`, `saldo`, `pauschal`, `none`): the Studio words the VAT tile by it. */
  vatMethod: string;
  compare: { mode: TurnoverCompare; from: string; to: string } | null;
  totals: TurnoverFigures;
  previous: TurnoverFigures | null;
  byMonth: TurnoverMonth[];
  /** The months of the compare window in order (the first beside the first of `byMonth`), or null without one. */
  previousByMonth: { month: string; turnoverNetMinor: number }[] | null;
  bySource: TurnoverSourceFigure[];
  byCustomer: { top: TurnoverCustomer[]; rest: { customers: number; turnoverNetMinor: number } };
  accounts: { revenue: string; outputVat: string[]; inputVat: string[]; clearing: string[] };
  /**
   * The payouts of the period that were booked with their events in one entry and cannot be read event by event (their
   * lines do not add up to what the events stated, or the feed never showed an event). Such an entry counts with its
   * revenue and VAT lines, but no sale, no payer and no kind of event is read from it. Empty in a book TILL wrote.
   */
  payoutsNotRead: PayoutNotReadRow[];
};

export interface PayoutNotReadRow extends PayoutNotRead {
  /** The entry's number in the journal; null while it has none. */
  number: string | null;
}

function isErr<T>(x: T | Err): x is Err {
  return x !== null && (x as { ok?: unknown }).ok === false;
}

const iso = (d: Date): string => d.toISOString().slice(0, 10);
const dayOf = (s: string): Date => new Date(`${s}T00:00:00.000Z`);
const addDays = (s: string, n: number): string => iso(new Date(dayOf(s).getTime() + n * 86_400_000));
const daysBetween = (a: string, b: string): number => Math.round((dayOf(b).getTime() - dayOf(a).getTime()) / 86_400_000);
const lastOfMonth = (y: number, m0: number): string => iso(new Date(Date.UTC(y, m0 + 1, 0)));

/** The same window a year earlier (29.02 becomes 28.02). */
function minusYear(day: string): string {
  const y = Number(day.slice(0, 4)) - 1;
  const md = day.slice(5);
  if (md === '02-29') return `${y}-02-28`;
  return `${y}-${md}`;
}

/**
 * The comparison window, the same length as the window (D203: each KPI against the previous period):
 * `previous_period` steps back by the window's whole months when it is made of whole months, else by its
 * number of days; `previous_year` is the same dates a year earlier. A whole business year (`yearStart`) is compared with
 * the one before it, whatever day it starts on and however many days February had.
 */
export function compareWindowOf(from: string, to: string, mode: TurnoverCompare, yearStart: string): { from: string; to: string } | null {
  if (mode === 'none') return null;
  const year = Number(fiscalYearStartFor(from, yearStart).slice(0, 4));
  const whole = yearRange(year, yearStart);
  if (whole.from === from && whole.to === to) return yearRange(year - 1, yearStart);
  if (mode === 'previous_year') {
    const ty0 = Number(to.slice(0, 4));
    const tm0 = Number(to.slice(5, 7)) - 1;
    // Whole months stay whole a year earlier (February's last day); any other window keeps its dates.
    return { from: minusYear(from), to: from.slice(8) === '01' && to === lastOfMonth(ty0, tm0) ? lastOfMonth(ty0 - 1, tm0) : minusYear(to) };
  }
  const fy = Number(from.slice(0, 4));
  const fm = Number(from.slice(5, 7)) - 1;
  const ty = Number(to.slice(0, 4));
  const tm = Number(to.slice(5, 7)) - 1;
  if (from.slice(8) === '01' && to === lastOfMonth(ty, tm)) {
    const months = (ty - fy) * 12 + (tm - fm) + 1;
    const start = new Date(Date.UTC(fy, fm - months, 1));
    return { from: iso(start), to: addDays(from, -1) };
  }
  const days = daysBetween(from, to) + 1;
  return { from: addDays(from, -days), to: addDays(from, -1) };
}

interface LineRow {
  entry_id: string;
  date: string;
  source: string;
  reverses_entry_id: string | null;
  number: string;
  name: string;
  type: string;
  account_id: string;
  d: number;
  c: number;
  tax_code: string | null;
}

export interface EntryAgg {
  id: string;
  /** Its place in a window's maps: the entry's id, with the number of the part for a payout booked with its events. */
  key: string;
  /** Which part of its entry this is, from 1; null for an entry read whole. */
  part: number | null;
  /** A payout's part whose event states the same amounts as another one on another account or tax code (`payoutParts.ts`). */
  eventUnsure: boolean;
  date: string;
  source: string;
  reverses: string | null;
  revenueLines: number;
  turnoverMinor: number;
  outputVatMinor: number;
  inputVatMinor: number;
  clearingMinor: number;
  /** For a part of a payout entry what reached the bank with it (`payoutParts.ts`); null where the clearing account tells. */
  paidMinor: number | null;
  revenueCodes: Set<string>;
  otherCodes: Set<string>;
  /** The turnover by revenue account number; the values add up to `turnoverMinor`. */
  revenueBy: Map<string, { name: string; minor: number }>;
  /** What left each clearing account as a payout (`readPayouts`), by account id; the values add up to `clearingMinor`. For a payout's part, the bank's. */
  clearingBy: Map<string, { number: string; name: string; minor: number }>;
}

export interface Attribution {
  kind: 'settlement' | 'invoices' | 'other';
  system: string | null;
  processor: string | null;
  eventKind: string | null;
  customer: { key: string; name: string | null; email: string | null; masked: boolean } | null;
  /**
   * Who bought, whoever reads: the key a person sees. A reader who may not see it gets the masked `customer`; this one
   * never leaves the engine. It is what a person's saved filter is matched with, so a chart shows an agent the same
   * figures without the name.
   */
  buyer: string | null;
  /** The payer's name as the feed gives it, in small letters; like `buyer` it never leaves the engine. */
  called: string | null;
}

/**
 * A filter's key as the books carry it today. A contact merged into another is that other, whose bookings they now are;
 * a source and a payer are written in small letters. Read, never rewritten, so it holds for a stored filter and for one
 * sent along alike (§H-TENANT: a contact of another book is followed nowhere).
 */
export function keyToday(ctx: WorkspaceContext, dimension: 'source' | 'account' | 'customer', key: string): string {
  if (dimension === 'account') return key;
  if (dimension === 'source' || !/^\s*contact:/i.test(key)) return key.trim().toLowerCase();
  const into = ctx.store.db.prepare('SELECT merged_into_id AS id FROM contact WHERE workspace_id = ? AND id = ?');
  const seen = new Set<string>();
  let id = key.trim().slice('contact:'.length);
  for (let next: string | null | undefined = id; next != null && !seen.has(next); next = (into.get(ctx.workspaceId, id) as { id: string | null } | undefined)?.id) {
    id = next;
    seen.add(id);
  }
  return `contact:${id}`;
}

/** Every name the feed gives the payer of one key: the key itself, or the names that came with this e-mail. */
export function namesOfPayer(ctx: WorkspaceContext, key: string): Set<string> {
  const who = key.slice('payer:'.length);
  if (emailOf(who) === null) return new Set([who]);
  const rows = ctx.store.db
    .prepare(
      `SELECT DISTINCT counterparty, json_extract(refs_json, '$.counterpartyName') AS name, json_extract(refs_json, '$.counterpartyEmail') AS email
         FROM settlement_event WHERE workspace_id = @ws AND json_valid(refs_json)
        UNION
       SELECT f.counterparty, json_extract(f.refs_json, '$.counterpartyName'), json_extract(f.refs_json, '$.counterpartyEmail')
         FROM settlement_event_override o
         JOIN settlement_feed_event f ON f.workspace_id = o.workspace_id AND f.source_system = o.source_system
              AND f.source_processor = o.source_processor AND f.event_id = o.event_id
        WHERE o.workspace_id = @ws AND o.entry_id IS NOT NULL AND json_valid(f.refs_json)`,
    )
    .all({ ws: ctx.workspaceId }) as { counterparty: string | null; name: unknown; email: unknown }[];
  return new Set(rows.flatMap((r) => {
    const name = textOf(r.name, 200) ?? textOf(r.counterparty, 200);
    return name !== null && emailOf(r.email)?.toLowerCase() === who ? [name.toLowerCase()] : [];
  }));
}

/**
 * Every posted, non-close line of the window on a result, VAT or clearing account (§H-TENANT on each table). No
 * account NUMBER filter for revenue (critic r2 L1): the Erfolgsrechnung reads a number by its leading integer
 * (`accountNumberValue`, so "03200" and " 3210" are Nettoerlöse there), and a `LIKE '3%'` prefilter dropped them
 * here. Every income or expense line is read; `isRevenueAccount` alone decides.
 */
function linesOf(ctx: WorkspaceContext, from: string, to: string, clearingIds: readonly string[]): LineRow[] {
  return ctx.store.db
    .prepare(
      `SELECT e.id AS entry_id, e.date, e.source, e.reverses_entry_id, a.number, a.name, a.type, a.id AS account_id,
              l.base_debit_minor AS d, l.base_credit_minor AS c, l.tax_code
         FROM journal_entry e
         JOIN journal_line l ON l.entry_id = e.id
         JOIN account a ON a.id = l.account_id AND a.workspace_id = e.workspace_id
        WHERE e.workspace_id = ? AND e.status = 'posted' AND e.source != 'close' AND e.date >= ? AND e.date <= ?
          AND (a.type IN ('income', 'expense')
               OR a.number IN ('2200', '1170', '1171')
               OR a.id IN (SELECT value FROM json_each(?)))
        ORDER BY e.date, e.id`,
    )
    .all(ctx.workspaceId, from, to, JSON.stringify(clearingIds)) as LineRow[];
}

/** A revenue line (`revenueAccounts.ts`): the only thing that decides (the query reads every result line). */
const isRevenue = isRevenueAccount;

function emptyEntry(e: { id: string; date: string; source: string; reverses: string | null }, part: number | null): EntryAgg {
  return { id: e.id, key: part === null ? e.id : `${e.id}#${part}`, part, eventUnsure: false, date: e.date, source: e.source, reverses: e.reverses, revenueLines: 0, turnoverMinor: 0, outputVatMinor: 0, inputVatMinor: 0, clearingMinor: 0, paidMinor: part === null ? null : 0, revenueCodes: new Set(), otherCodes: new Set(), revenueBy: new Map(), clearingBy: new Map() };
}

function addResultLine(e: EntryAgg, l: { number: string; name: string; type: string; d: number; c: number; tax_code: string | null }): void {
  if (isRevenue(l)) {
    e.revenueLines += 1;
    e.turnoverMinor += l.c - l.d;
    e.revenueBy.set(l.number, { name: l.name, minor: (e.revenueBy.get(l.number)?.minor ?? 0) + l.c - l.d });
    if (l.tax_code !== null) e.revenueCodes.add(l.tax_code);
  } else if (OUTPUT_VAT_NUMBERS.includes(l.number)) {
    e.outputVatMinor += l.c - l.d;
  } else if (INPUT_VAT_NUMBERS.includes(l.number)) {
    e.inputVatMinor += l.d - l.c;
  }
}

function addClearingLine(e: EntryAgg, id: string, number: string, name: string, minor: number): void {
  e.clearingBy.set(id, { number, name, minor: (e.clearingBy.get(id)?.minor ?? 0) + minor });
}

/** The entries of a window, and which of them touch a clearing account. */
function aggregateEntries(lines: readonly LineRow[], clearing: ReadonlySet<string>): { entries: Map<string, EntryAgg>; touching: Set<string> } {
  const out = new Map<string, EntryAgg>();
  const touching = new Set<string>();
  for (const l of lines) {
    let e = out.get(l.entry_id);
    if (e === undefined) {
      e = emptyEntry({ id: l.entry_id, date: l.date, source: l.source, reverses: l.reverses_entry_id }, null);
      out.set(l.entry_id, e);
    }
    addResultLine(e, l);
    if (clearing.has(l.account_id)) touching.add(l.entry_id);
  }
  return { entries: out, touching };
}

/** What a payout figure is without: money that left an account which is no clearing account on that day. */
export interface MovedPayout {
  entryId: string;
  account: ClearingAccount;
  minor: number;
}

/** Whether an entry can be a payout by its lines: no revenue, and none of the import's sales or fees. */
const canPayOut = (e: EntryAgg, a: Attribution): boolean => e.revenueLines === 0 && (a.kind !== 'settlement' || (a.eventKind !== null && PAYOUT_KINDS.has(a.eventKind)));

/**
 * What the entries that touch a clearing account pay out (`payoutOf`), and what they pay out of an account that counts
 * for nobody that day. Read with the first entry of the reversal chain, so an entry and its reversal cancel wherever they
 * stand. The opening entry is no payout.
 */
function readPayouts(ctx: WorkspaceContext, entries: ReadonlyMap<string, EntryAgg>, attributions: ReadonlyMap<string, Attribution>, touching: ReadonlySet<string>, book: ClearingBook): MovedPayout[] {
  const asked = [...touching].flatMap((id) => {
    const e = entries.get(id);
    return e !== undefined && canPayOut(e, attributions.get(e.key) as Attribution) ? [e] : [];
  });
  if (asked.length === 0) return [];
  const db = ctx.store.db;
  const lines = new Map<string, MoneyLine[]>();
  for (const l of db
    .prepare(
      `SELECT l.entry_id AS entry, l.account_id AS accountId, a.number, a.type, l.base_credit_minor - l.base_debit_minor AS outMinor
         FROM json_each(?) w
        CROSS JOIN journal_line l ON l.entry_id = w.value
        CROSS JOIN journal_entry e ON e.id = l.entry_id AND e.workspace_id = ?
        CROSS JOIN account a ON a.id = l.account_id AND a.workspace_id = e.workspace_id`,
    )
    .all(JSON.stringify(asked.map((e) => e.id)), ctx.workspaceId) as (MoneyLine & { entry: string })[]) {
    const list = lines.get(l.entry);
    if (list === undefined) lines.set(l.entry, [l]);
    else list.push(l);
  }
  const above = db.prepare('SELECT date, reverses_entry_id AS reverses, idempotency_key AS key FROM journal_entry WHERE workspace_id = ? AND id = ?');
  const moved: MovedPayout[] = [];
  for (const e of asked) {
    let at = above.get(ctx.workspaceId, e.id) as { date: string; reverses: string | null; key: string | null };
    let depth = 0;
    while (at.reverses !== null && depth < 64) {
      const up = above.get(ctx.workspaceId, at.reverses) as typeof at | undefined;
      if (up === undefined) break;
      at = up;
      depth += 1;
    }
    if (at.key !== null && at.key.startsWith(`${OPENING_KEY_PREFIX}:`)) continue;
    const { counted, named } = payoutOf(book, at.date, depth % 2 === 0 ? 1 : -1, lines.get(e.id) ?? []);
    for (const [id, minor] of counted) {
      const a = book.accounts.get(id) as ClearingAccount;
      e.clearingMinor += minor;
      addClearingLine(e, id, a.number, a.name, minor);
    }
    for (const [id, minor] of named) moved.push({ entryId: e.id, account: book.accounts.get(id) as ClearingAccount, minor });
  }
  return moved;
}

/**
 * The payouts a bank line booked with their events, in place of the entries read whole: one part per event with its own
 * attribution, and the part that reached the bank, which is the payout (`payoutParts.ts`).
 */
function splitPayouts(ctx: WorkspaceContext, from: string, to: string, entries: Map<string, EntryAgg>, attributions: Map<string, Attribution>): PayoutNotRead[] {
  const showPayer = seesPayers(ctx);
  const notRead: PayoutNotRead[] = [];
  for (const p of payoutEntriesOf(ctx, from, to)) {
    if (p.unread !== null) notRead.push({ entryId: p.id, date: p.date, reason: p.unread });
    entries.delete(p.id);
    attributions.delete(p.id);
    p.parts.forEach((part, i) => {
      const e = emptyEntry(p, i + 1);
      e.eventUnsure = part.unsure;
      for (const l of part.lines) {
        const minor = l.debitMinor - l.creditMinor;
        if (part.role === 'bank') {
          e.paidMinor = (e.paidMinor ?? 0) + minor;
          addClearingLine(e, l.accountId, l.number, l.name, minor);
          continue;
        }
        addResultLine(e, { number: l.number, name: l.name, type: l.type, d: l.debitMinor, c: l.creditMinor, tax_code: l.taxCode });
        if (l.taxCode !== null) e.otherCodes.add(l.taxCode);
      }
      entries.set(e.key, e);
      attributions.set(e.key, settlementAttribution({ system: p.system, processor: p.processor, kind: part.role === 'bank' ? 'bank_payout' : (part.event?.kind ?? null), counterparty: part.event?.counterparty ?? null, refsJson: part.event?.refsJson ?? null }, showPayer));
    });
  }
  return notRead;
}

/** The tax codes on an entry's other lines (a fee's expense line), for the fee input VAT's form lines. */
function otherCodesOf(ctx: WorkspaceContext, entryId: string): string[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT DISTINCT l.tax_code FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
        WHERE e.workspace_id = ? AND l.entry_id = ? AND l.tax_code IS NOT NULL`,
    )
    .all(ctx.workspaceId, entryId) as { tax_code: string }[];
  return rows.map((r) => r.tax_code);
}

function textOf(v: unknown, max: number): string | null {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return s.length > 0 && s.length <= max ? s : null;
}

/** Thrown when two settlement events name one entry: the summary refuses rather than guess. */
class AmbiguousAttribution extends Error {
  constructor(readonly entryId: string) {
    super('settlement_event_ambiguous');
  }
}

/** A settlement event as the origin of a booking: its source, its kind and who paid, for this reader. */
function settlementAttribution(s: { system: string; processor: string; kind: string | null; counterparty: string | null; refsJson: string | null }, showPayer: boolean): Attribution {
  let refs: Record<string, unknown> = {};
  try {
    const v = s.refsJson === null ? null : (JSON.parse(s.refsJson) as unknown);
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) refs = v as Record<string, unknown>;
  } catch {
    refs = {};
  }
  const email = emailOf(refs['counterpartyEmail']);
  const name = textOf(refs['counterpartyName'], 200) ?? textOf(s.counterparty, 200);
  const who = email ?? name;
  const customer =
    who === null
      ? null
      : showPayer
        ? { key: `payer:${who.toLowerCase()}`, name, email, masked: false }
        : { key: 'payer:masked', name: null, email: null, masked: true };
  return { kind: 'settlement', system: s.system, processor: s.processor, eventKind: s.kind, customer, buyer: who === null ? null : `payer:${who.toLowerCase()}`, called: name?.toLowerCase() ?? null };
}

/** Where each entry came from and who bought, one attribution per entry; a reversal inherits its original's. */
function attributionsOf(ctx: WorkspaceContext, entries: ReadonlyMap<string, EntryAgg>): Map<string, Attribution> {
  const showPayer = seesPayers(ctx);
  const showContact = ctx.capabilities.assert('read_master_data').ok;
  const settlement = ctx.store.db.prepare(
    'SELECT source_system, source_processor, kind, counterparty, refs_json FROM settlement_event WHERE workspace_id = ? AND entry_id = ? LIMIT 2',
  );
  const documentOf = ctx.store.db.prepare(
    `SELECT c.id AS contact_id, c.name FROM document d
       LEFT JOIN contact c ON c.id = d.contact_id AND c.workspace_id = d.workspace_id
      WHERE d.workspace_id = ? AND d.posted_entry_id = ? LIMIT 1`,
  );
  // What a payment takes from turnover (Skonto, a loss, an exchange difference) belongs to whom it was taken from.
  // Certain only while the payment settles the invoices of ONE customer: a head office may pay for several branches at once
  // (US-C00.H1), and an invoice it was taken off again (US-A14.28) says nothing. And only while it settles nothing else: a
  // dunning fee is booked in one entry for a whole run and so has no customer, and the one entry of a payment that settles
  // both cannot be divided. Such a payment names nobody, whatever it took off or gave back. Read once for the window, from the allocations: a query per entry walked every one of the book.
  let settledRows: Map<string, { contact_id: string | null; name: string | null }> | null = null;
  const settledFor = (id: string): { contact_id: string | null; name: string | null } | undefined => {
    settledRows ??= new Map(
      (
        ctx.store.db
          .prepare(
            `SELECT p.journal_entry_id AS entry,
                    CASE WHEN COUNT(DISTINCT COALESCE(d.contact_id, '')) = 1 THEN MAX(c.id) END AS contact_id,
                    CASE WHEN COUNT(DISTINCT COALESCE(d.contact_id, '')) = 1 THEN MAX(c.name) END AS name
               FROM payment_allocation a
               JOIN payment p ON p.id = a.payment_id AND p.workspace_id = a.workspace_id
               JOIN document d ON d.id = a.target_id AND d.workspace_id = a.workspace_id
               LEFT JOIN contact c ON c.id = d.contact_id AND c.workspace_id = d.workspace_id
              WHERE a.workspace_id = @ws AND a.target_kind = 'document' AND p.journal_entry_id IS NOT NULL
                AND ${liveAllocation('a')}
                AND a.payment_id NOT IN (SELECT f.payment_id FROM payment_allocation f WHERE f.workspace_id = @ws AND f.target_kind <> 'document')
              GROUP BY p.id`,
          )
          .all({ ws: ctx.workspaceId }) as { entry: string; contact_id: string | null; name: string | null }[]
      ).map(({ entry, ...who }) => [entry, who]),
    );
    return settledRows.get(id);
  };
  const entryOf = ctx.store.db.prepare('SELECT source, reverses_entry_id FROM journal_entry WHERE workspace_id = ? AND id = ?');
  const cache = new Map<string, Attribution>();
  const invoiceOf = (who: { contact_id: string | null; name: string | null } | undefined): Attribution => {
    const id = who?.contact_id ?? null;
    const customer =
      id === null
        ? null
        : showContact
          ? { key: `contact:${id}`, name: who?.name ?? null, email: null, masked: false }
          : { key: 'contact:masked', name: null, email: null, masked: true };
    return { kind: 'invoices', system: null, processor: null, eventKind: null, customer, buyer: id === null ? null : `contact:${id}`, called: null };
  };
  const own = (id: string, source: string): Attribution => {
    const found = settlement.all(ctx.workspaceId, id) as { source_system: string; source_processor: string; kind: string; counterparty: string | null; refs_json: string | null }[];
    // One event per entry (the import books one entry per event; critic r3 L, schema.ts has no unique index on
    // the entry): two events on one entry would make every attribution here a guess, so the read refuses.
    if (found.length > 1) throw new AmbiguousAttribution(id);
    const s = found[0];
    if (s !== undefined) return settlementAttribution({ system: s.source_system, processor: s.source_processor, kind: s.kind, counterparty: s.counterparty, refsJson: s.refs_json }, showPayer);
    const doc = documentOf.get(ctx.workspaceId, id) as { contact_id: string | null; name: string | null } | undefined;
    if (doc !== undefined || source === 'invoice' || source === 'credit_note') return invoiceOf(doc);
    const settled = settledFor(id);
    if (settled !== undefined) return invoiceOf(settled);
    return { kind: 'other', system: null, processor: null, eventKind: null, customer: null, buyer: null, called: null };
  };
  const resolve = (id: string, source: string, reverses: string | null, depth: number): Attribution => {
    const hit = cache.get(id);
    if (hit !== undefined) return hit;
    let a = own(id, source);
    if (a.kind === 'other' && reverses !== null && depth < 16) {
      const orig = entryOf.get(ctx.workspaceId, reverses) as { source: string; reverses_entry_id: string | null } | undefined;
      if (orig !== undefined) a = resolve(reverses, orig.source, orig.reverses_entry_id, depth + 1);
    }
    cache.set(id, a);
    return a;
  };
  const out = new Map<string, Attribution>();
  for (const e of entries.values()) out.set(e.key, resolve(e.id, e.source, e.reverses, 0));
  return out;
}

export const sourceKeyOf = (a: Attribution): string => (a.kind === 'settlement' ? `settlement:${a.system ?? ''}:${a.processor ?? ''}` : a.kind);

function formLinesOf(ctx: WorkspaceContext, codes: ReadonlySet<string>, day: string): string[] {
  const lines = new Set<string>();
  for (const code of codes) {
    const probe = computeLineTax(ctx, { amountMinor: 10000, amountIsGross: false, taxCode: code, supplyDate: day });
    const line = probe.ok ? ((probe as unknown as { formLine?: string | null }).formLine ?? null) : null;
    if (line !== null && line.length > 0) lines.add(line);
  }
  return [...lines].sort();
}

/** A payout booked with its events whose lines do not add up to them: read whole, so no sale and no sale's VAT is counted from it. */
export interface PayoutNotRead {
  entryId: string;
  date: string;
  reason: PayoutUnread;
}

export interface WindowRead {
  figures: TurnoverFigures;
  /** The payout entries of the window that could not be read event by event. */
  payoutsNotRead: PayoutNotRead[];
  entries: Map<string, EntryAgg>;
  attributions: Map<string, Attribution>;
  /** The counted sales by the key of their entry, each with its revenue net. */
  sales: ReadonlyMap<string, number>;
  /** Payouts of the window the payout figure is without (`readPayouts`). */
  moved: readonly MovedPayout[];
}

/** The figures `turnover_entries` opens (§H-ENUM, owned here). */
export const TURNOVER_FIGURES = ['turnover', 'output_vat', 'fee_input_vat', 'sales', 'payouts'] as const;
export type TurnoverFigure = (typeof TURNOVER_FIGURES)[number];

/**
 * What one entry adds to one figure, or null when it is no part of it. THE ONE DEFINITION: the summary sums it and
 * `turnover_entries` lists it, so a figure and the bookings behind it cannot disagree.
 */
export function amountIn(figure: TurnoverFigure, e: EntryAgg, a: Attribution, sales: ReadonlyMap<string, number>): number | null {
  const event = a.kind === 'settlement' ? a.eventKind : null;
  switch (figure) {
    case 'turnover':
      return e.revenueLines > 0 ? e.turnoverMinor : null;
    case 'output_vat':
      // THE VAT IS THE SETTLEMENT EVENTS' OWN (re-cut): only entries attributed to a sale or refund event, or a
      // reversal in such a chain, whose lines are already mirrored (no sign flip here).
      return event !== null && OUTPUT_VAT_KINDS.has(event) && e.outputVatMinor !== 0 ? e.outputVatMinor : null;
    case 'fee_input_vat':
      return event !== null && FEE_KINDS.has(event) && e.inputVatMinor !== 0 ? e.inputVatMinor : null;
    case 'sales':
      return sales.get(e.key) ?? null;
    case 'payouts':
      if (e.paidMinor !== null) return e.paidMinor !== 0 ? e.paidMinor : null;
      return e.clearingMinor !== 0 && canPayOut(e, a) ? e.clearingMinor : null;
  }
}

/** The kinds whose 2200 the VAT tile sums, and the kinds whose 1170/1171 is a fee's input VAT. */
const OUTPUT_VAT_KINDS: ReadonlySet<string> = new Set(['sale', 'refund']);
const FEE_KINDS: ReadonlySet<string> = new Set(['processing_fee', 'service_fee']);

/** Saldo and Pauschal deduct no input VAT (MWSTG Art. 37). */
function deductsInputVat(method: string): boolean {
  return !taxedByFlatRate(method);
}

/** Whether any VAT method of these days deducts input VAT; without days, whether any this book ever had does. */
export function inputVatDeductedIn(ctx: WorkspaceContext, from = '0001-01-01', to = '9999-12-31'): boolean {
  return methodsGoverning(ctx, from, to).some((e) => deductsInputVat(e.method));
}

/**
 * THE SALES (module header): one set, read from `settlement_event` joined to its posted, non-close entry dated in
 * the window, kind `sale`, with each entry's lines, so the revenue net is the entry's own. A sale counts when its
 * revenue net is positive and its reversal chain stands through the window's end.
 */
function salesOf(ctx: WorkspaceContext, from: string, to: string): Map<string, number> {
  const rows = ctx.store.db
    .prepare(
      `SELECT s.entry_id, a.number, a.type, l.base_debit_minor AS d, l.base_credit_minor AS c
         FROM settlement_event s
         JOIN journal_entry e ON e.id = s.entry_id AND e.workspace_id = s.workspace_id
         JOIN journal_line l ON l.entry_id = e.id
         JOIN account a ON a.id = l.account_id AND a.workspace_id = e.workspace_id
        WHERE s.workspace_id = ? AND s.kind = 'sale' AND e.status = 'posted' AND e.source != 'close'
          AND e.date >= ? AND e.date <= ?`,
    )
    .all(ctx.workspaceId, from, to) as { entry_id: string; number: string; type: string; d: number; c: number }[];
  const net = new Map<string, { lines: number; minor: number }>();
  for (const r of rows) {
    const x = net.get(r.entry_id) ?? { lines: 0, minor: 0 };
    if (isRevenue(r)) {
      x.lines += 1;
      x.minor += r.c - r.d;
    }
    net.set(r.entry_id, x);
  }
  const out = new Map<string, number>();
  for (const [entryId, x] of net) {
    if (x.lines === 0 || x.minor <= 0) continue;
    const chain = reversalChainOf(ctx, entryId);
    // The chain walk is fenced on this workspace: an entry the join found but the walk does not is a tenant
    // breach, never a sale (critic r3, §H-TENANT on both tables).
    if (chain.length === 0) throw new Error(`settlement sale ${entryId} is not an entry of this workspace`);
    if (signedCountThrough(chain, to) >= 1) out.set(entryId, x.minor);
  }
  return out;
}

/** The day of the booking a chain of reversals starts from; `date` when nothing is reversed. Scoped to this workspace. */
function bookedDayOf(ctx: WorkspaceContext, reverses: string | null, date: string): string {
  const read = ctx.store.db.prepare('SELECT date, reverses_entry_id FROM journal_entry WHERE workspace_id = ? AND id = ?');
  let day = date;
  for (let up = reverses, depth = 0; up !== null && depth < 16; depth += 1) {
    const row = read.get(ctx.workspaceId, up) as { date: string; reverses_entry_id: string | null } | undefined;
    if (row === undefined) break;
    day = row.date;
    up = row.reverses_entry_id;
  }
  return day;
}

/** The figures of one window, from the books (module header). */
export function readWindow(ctx: WorkspaceContext, from: string, to: string, book: ClearingBook): WindowRead {
  const clearingIds = new Set(book.accounts.keys());
  const { entries, touching } = aggregateEntries(linesOf(ctx, from, to, [...clearingIds]), clearingIds);
  const attributions = attributionsOf(ctx, entries);
  const payoutsNotRead = splitPayouts(ctx, from, to, entries, attributions);
  // Each entry by the method of its own day: a year can end effektiv and the next one start under Saldo. A reversal by the day of
  // the booking it takes back, so the two cancel out.
  if (methodsGoverning(ctx, '0001-01-01', to).some((e) => !deductsInputVat(e.method))) {
    for (const e of entries.values()) {
      if (e.inputVatMinor === 0) continue;
      if (!deductsInputVat(methodOn(ctx, bookedDayOf(ctx, e.reverses ?? null, e.date)).method)) e.inputVatMinor = 0;
    }
  }
  const moved = readPayouts(ctx, entries, attributions, touching, book);
  const sales = salesOf(ctx, from, to);
  for (const e of entries.values()) {
    // The entry the event was booked in counts, never a reversal of a reversal of it: its chain is read from there.
    if (e.part === null || e.reverses !== null || attributions.get(e.key)?.eventKind !== 'sale' || e.revenueLines === 0 || e.turnoverMinor <= 0) continue;
    if (signedCountThrough(reversalChainOf(ctx, e.id), to) >= 1) sales.set(e.key, e.turnoverMinor);
  }
  const counted = new Set<string>();
  const outCodes = new Set<string>();
  const inCodes = new Set<string>();
  // A payout and its reversals net per chain (critic r1 L2): keyed by the entry the chain starts from.
  const payoutChains = new Map<string, number>();
  const feeInputVat = { amountMinor: 0, formLines: [] as string[] };
  const f: TurnoverFigures = {
    turnoverNetMinor: 0,
    settlementTurnoverMinor: 0,
    outputVat: { amountMinor: 0, formLines: [] },
    feeInputVat: null,
    sales: { count: sales.size, netMinor: [...sales.values()].reduce((x, y) => x + y, 0), averageMinor: null },
    reductionsMinor: 0,
    payouts: { count: 0, amountMinor: 0 },
    entries: 0,
  };
  for (const e of entries.values()) {
    const a = attributions.get(e.key) as Attribution;
    const turnover = amountIn('turnover', e, a, sales);
    if (turnover !== null) {
      counted.add(e.id);
      f.turnoverNetMinor += turnover;
      if (a.kind === 'settlement') f.settlementTurnoverMinor += turnover;
      if (turnover < 0) f.reductionsMinor += turnover;
    }
    const outputVat = amountIn('output_vat', e, a, sales);
    if (outputVat !== null) {
      f.outputVat.amountMinor += outputVat;
      for (const c of e.revenueCodes) outCodes.add(c);
    }
    const inputVat = amountIn('fee_input_vat', e, a, sales);
    if (inputVat !== null) {
      feeInputVat.amountMinor += inputVat;
      for (const c of e.part === null ? otherCodesOf(ctx, e.id) : e.otherCodes) inCodes.add(c);
    }
    const payout = amountIn('payouts', e, a, sales);
    if (payout !== null) {
      const root = e.reverses ?? e.id;
      payoutChains.set(root, (payoutChains.get(root) ?? 0) + payout);
      f.payouts.amountMinor += payout;
    }
  }
  f.entries = counted.size;
  f.payouts.count = [...payoutChains.values()].filter((v) => v !== 0).length;
  f.outputVat.formLines = formLinesOf(ctx, outCodes, to);
  if (inputVatDeductedIn(ctx, from, to)) {
    feeInputVat.formLines = formLinesOf(ctx, inCodes, to);
    f.feeInputVat = feeInputVat;
  }
  f.sales.averageMinor = f.sales.count === 0 ? null : Math.round(f.sales.netMinor / f.sales.count);
  return { figures: f, payoutsNotRead, entries, attributions, sales, moved };
}

function monthsOf(from: string, to: string): string[] {
  const out: string[] = [];
  let y = Number(from.slice(0, 4));
  let m = Number(from.slice(5, 7));
  const endKey = to.slice(0, 7);
  for (let guard = 0; guard < 40; guard += 1) {
    const key = `${y}-${String(m).padStart(2, '0')}`;
    out.push(key);
    if (key >= endKey) break;
    m += 1;
    if (m === 13) {
      m = 1;
      y += 1;
    }
  }
  return out;
}

function readDay(v: unknown, field: string): string | Err {
  if (typeof v !== 'string' || !isSettlementDay(v)) return err('invalid_input', { field, reason: 'YYYY-MM-DD' }) as Err;
  return v;
}

/** The window both turnover reads take: two real days in order, at most `TURNOVER_MAX_DAYS` apart. */
export function readRange(input: { from?: unknown; to?: unknown }): { from: string; to: string } | Err {
  const from = readDay(input.from, 'from');
  if (isErr(from)) return from;
  const to = readDay(input.to, 'to');
  if (isErr(to)) return to;
  if (from > to) return err('invalid_input', { field: 'to', reason: 'to lies before from' }) as Err;
  if (daysBetween(from, to) + 1 > TURNOVER_MAX_DAYS) return err('invalid_input', { field: 'to', reason: `at most ${TURNOVER_MAX_DAYS} days` }) as Err;
  return { from, to };
}

/** Two events on one entry (`attributionsOf`) refuse the read; anything else is thrown on. */
export function ambiguous(x: unknown): Err {
  if (!(x instanceof AmbiguousAttribution)) throw x;
  return err('settlement_event_ambiguous', { entryId: x.entryId, reason: 'two settlement events name one journal entry, so the entry cannot be attributed; the import books one entry per event' }) as Err;
}

const NO_CUSTOMER = { key: 'none', name: null, email: null, masked: false };
export const customerOf = (a: Attribution): { key: string; name: string | null; email: string | null; masked: boolean } => a.customer ?? NO_CUSTOMER;

/** The customers of a window by turnover: the `top` named ones, and the rest with the entries that name nobody. */
function customersOf(now: WindowRead, top: number): { top: TurnoverCustomer[]; rest: TurnoverCustomer[] } {
  const customers = new Map<string, TurnoverCustomer>();
  for (const e of now.entries.values()) {
    const a = now.attributions.get(e.key) as Attribution;
    const minor = amountIn('turnover', e, a, now.sales);
    if (minor === null) continue;
    const who = customerOf(a);
    const c = customers.get(who.key) ?? { ...who, turnoverNetMinor: 0, salesCount: 0 };
    c.turnoverNetMinor += minor;
    if (now.sales.has(e.key)) c.salesCount += 1;
    customers.set(who.key, c);
  }
  const ranked = [...customers.values()].sort((a, b) => b.turnoverNetMinor - a.turnoverNetMinor || a.key.localeCompare(b.key));
  const named = ranked.filter((c) => c.key !== NO_CUSTOMER.key);
  return { top: named.slice(0, top), rest: [...named.slice(top), ...ranked.filter((c) => c.key === NO_CUSTOMER.key)] };
}

/** `turnover_summary` (module header). */
export function turnoverSummary(ctx: WorkspaceContext, input: TurnoverSummaryInput): Result<TurnoverSummaryOk> {
  const capable = ctx.capabilities.assert('read_books');
  if (!capable.ok) return capable as Result<TurnoverSummaryOk>;
  const range = readRange(input);
  if (isErr(range)) return range;
  const { from, to } = range;
  const mode = input.compare === undefined || input.compare === null ? 'previous_period' : input.compare;
  if (typeof mode !== 'string' || !(TURNOVER_COMPARE as readonly string[]).includes(mode)) {
    return err('invalid_input', { field: 'compare', reason: `one of ${TURNOVER_COMPARE.join(', ')}` }) as Err;
  }
  const top = boundedInt(input.top, 'top', TURNOVER_TOP_MAX, TURNOVER_TOP_DEFAULT);
  if (isErr(top)) return top;
  const clearing = new ClearingBook(ctx);
  const window = compareWindowOf(from, to, mode as TurnoverCompare, fiscalYearStartOf(ctx));
  let now: WindowRead;
  let before: WindowRead | null;
  try {
    now = readWindow(ctx, from, to, clearing);
    before = window === null ? null : readWindow(ctx, window.from, window.to, clearing);
  } catch (x) {
    return ambiguous(x);
  }

  const sources = new Map<string, TurnoverSourceFigure>();
  const months = new Map<string, TurnoverMonth>(monthsOf(from, to).map((m) => [m, { month: m, turnoverNetMinor: 0, bySource: {} }]));
  for (const e of now.entries.values()) {
    const a = now.attributions.get(e.key) as Attribution;
    const minor = amountIn('turnover', e, a, now.sales);
    if (minor === null) continue;
    const key = sourceKeyOf(a);
    const s = sources.get(key) ?? { key, kind: a.kind, system: a.system, processor: a.processor, turnoverNetMinor: 0, salesCount: 0 };
    s.turnoverNetMinor += minor;
    if (now.sales.has(e.key)) s.salesCount += 1;
    sources.set(key, s);
    const month = months.get(monthOf(e));
    if (month !== undefined) {
      month.turnoverNetMinor += minor;
      month.bySource[key] = (month.bySource[key] ?? 0) + minor;
    }
  }
  const order = { settlement: 0, invoices: 1, other: 2 } as const;
  const bySource = [...sources.values()].sort((a, b) => order[a.kind] - order[b.kind] || b.turnoverNetMinor - a.turnoverNetMinor || a.key.localeCompare(b.key));
  const customers = customersOf(now, top);
  return ok<TurnoverSummaryOk>({
    period: { from, to },
    currency: baseCurrencyOf(ctx),
    vatMethod: methodOn(ctx, to).method,
    compare: window === null ? null : { mode: mode as TurnoverCompare, ...window },
    totals: now.figures,
    previous: before === null ? null : before.figures,
    byMonth: [...months.values()],
    previousByMonth: window === null || before === null ? null : monthTotals(before, window.from, window.to),
    bySource,
    byCustomer: { top: customers.top, rest: { customers: customers.rest.length, turnoverNetMinor: customers.rest.reduce((s, c) => s + c.turnoverNetMinor, 0) } },
    accounts: { revenue: '3xxx', outputVat: [...OUTPUT_VAT_NUMBERS], inputVat: [...INPUT_VAT_NUMBERS], clearing: clearing.within(from, to).map((c) => c.number) },
    payoutsNotRead: notReadRows(ctx, now.payoutsNotRead),
  });
}

/** The entries read whole, with their journal numbers, oldest first. */
function notReadRows(ctx: WorkspaceContext, list: readonly PayoutNotRead[]): PayoutNotReadRow[] {
  const numberOf = ctx.store.db.prepare('SELECT display FROM journal_entry_number WHERE workspace_id = ? AND entry_id = ?');
  return [...list]
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.entryId < b.entryId ? -1 : a.entryId > b.entryId ? 1 : 0))
    .map((p) => ({ ...p, number: (numberOf.get(ctx.workspaceId, p.entryId) as { display: string } | undefined)?.display ?? null }));
}

const monthOf = (e: EntryAgg): string => e.date.slice(0, 7);

/** The turnover of each month of a window, a month without any at zero. */
function monthTotals(w: WindowRead, from: string, to: string): { month: string; turnoverNetMinor: number }[] {
  const months = new Map<string, number>(monthsOf(from, to).map((m) => [m, 0]));
  for (const e of w.entries.values()) {
    const minor = amountIn('turnover', e, w.attributions.get(e.key) as Attribution, w.sales);
    if (minor !== null) months.set(monthOf(e), (months.get(monthOf(e)) ?? 0) + minor);
  }
  return [...months].map(([month, turnoverNetMinor]) => ({ month, turnoverNetMinor }));
}

// --- turnover_entries -------------------------------------------------------------------------------------

/** How many bookings one answer carries, by default and at most. */
export const TURNOVER_ENTRIES_DEFAULT = 50;
export const TURNOVER_ENTRIES_MAX = 200;
/** The customer key of everyone the summary did not name (its `rest`). */
export const TURNOVER_REST = 'rest';

export interface TurnoverEntriesInput {
  from?: unknown;
  to?: unknown;
  figure?: unknown;
  month?: unknown;
  source?: unknown;
  customer?: unknown;
  top?: unknown;
  limit?: unknown;
  offset?: unknown;
}

export interface TurnoverEntry {
  entryId: string;
  /** Which part of the entry this row is, from 1, where a payout was booked with its events in one entry; else null. */
  part: number | null;
  /** True for a part whose event states the same amounts as another event of the entry on another account or tax code: the book does not record which of the two these lines are. The amounts are the lines' either way. */
  eventUnsure: boolean;
  /** The entry's number in the journal; null while it has none. */
  number: string | null;
  date: string;
  /** The booking text; null while this reader may not see who paid or bought (it can carry the name). */
  text: string | null;
  /** What this booking adds to the figure, negative when it lowers it. */
  amountMinor: number;
  source: string;
  sourceKind: 'settlement' | 'invoices' | 'other';
  system: string | null;
  processor: string | null;
  /** The kind of the settlement event it goes back to (sale, refund, a fee), whatever its sign; null for any other booking. */
  eventKind: string | null;
  customer: { key: string; name: string | null; email: string | null; masked: boolean } | null;
  /** The document this very entry posted (an invoice, a credit note), or null. */
  document: { id: string; type: string; number: string | null } | null;
  reversesEntryId: string | null;
  /** The accounts this booking counts on: its revenue accounts; for a payout its clearing account, or the bank account it was booked on with its events. */
  accounts: { number: string; name: string }[];
}

export type TurnoverEntriesOk = {
  period: { from: string; to: string };
  /** The book's own currency: every amount here is in it. */
  currency: string;
  figure: TurnoverFigure;
  rows: TurnoverEntry[];
  /** Every booking of the figure, not only the ones in this answer. */
  count: number;
  totalMinor: number;
  limit: number;
  offset: number;
  /** As in `turnover_summary`: the payouts of the window that cannot be read event by event. */
  payoutsNotRead: PayoutNotReadRow[];
};

function readText(v: unknown, field: string): string | null | Err {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string' || v.length === 0 || v.length > 500) return err('invalid_input', { field, reason: 'a key from turnover_summary' }) as Err;
  return v;
}

/** The accounts one booking counts on in a figure. */
export function accountsIn(figure: TurnoverFigure, e: EntryAgg): { number: string; name: string }[] {
  if (figure === 'payouts') return [...e.clearingBy.values()].map(({ number, name }) => ({ number, name }));
  return [...e.revenueBy].map(([number, { name }]) => ({ number, name }));
}

/** One booking as a row, for this reader: the text and the payer withheld where `seesPayers` says so. */
export function entryRowOf(ctx: WorkspaceContext): (e: EntryAgg, a: Attribution, minor: number, accounts: { number: string; name: string }[]) => TurnoverEntry {
  const textOfEntry = ctx.store.db.prepare('SELECT description FROM journal_entry WHERE workspace_id = ? AND id = ?');
  const numberOf = ctx.store.db.prepare('SELECT display FROM journal_entry_number WHERE workspace_id = ? AND entry_id = ?');
  const documentOf = ctx.store.db.prepare('SELECT id, type, number FROM document WHERE workspace_id = ? AND posted_entry_id = ? LIMIT 1');
  const showPayer = seesPayers(ctx);
  return (e, a, minor, accounts) => {
    const doc = documentOf.get(ctx.workspaceId, e.id) as { id: string; type: string; number: string | null } | undefined;
    const text = (textOfEntry.get(ctx.workspaceId, e.id) as { description: string | null } | undefined)?.description ?? null;
    return {
      entryId: e.id,
      part: e.part,
      eventUnsure: e.eventUnsure,
      number: (numberOf.get(ctx.workspaceId, e.id) as { display: string } | undefined)?.display ?? null,
      date: e.date,
      text: a.customer?.masked === true || (a.kind === 'settlement' && !showPayer) ? null : text,
      amountMinor: minor,
      source: sourceKeyOf(a),
      sourceKind: a.kind,
      system: a.system,
      processor: a.processor,
      eventKind: a.eventKind,
      customer: a.customer,
      document: doc === undefined ? null : { id: doc.id, type: doc.type, number: doc.number },
      reversesEntryId: e.reverses,
      accounts,
    };
  };
}

/** `turnover_entries` (module header). */
export function turnoverEntries(ctx: WorkspaceContext, input: TurnoverEntriesInput): Result<TurnoverEntriesOk> {
  const capable = ctx.capabilities.assert('read_books');
  if (!capable.ok) return capable as Result<TurnoverEntriesOk>;
  const range = readRange(input);
  if (isErr(range)) return range;
  const { from, to } = range;
  const asked = input.figure === undefined || input.figure === null ? 'turnover' : input.figure;
  if (typeof asked !== 'string' || !(TURNOVER_FIGURES as readonly string[]).includes(asked)) {
    return err('invalid_input', { field: 'figure', reason: `one of ${TURNOVER_FIGURES.join(', ')}` }) as Err;
  }
  const figure = asked as TurnoverFigure;
  const month = readText(input.month, 'month');
  if (isErr(month)) return month;
  if (month !== null && !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return err('invalid_input', { field: 'month', reason: 'YYYY-MM' }) as Err;
  const askedSource = readText(input.source, 'source');
  if (isErr(askedSource)) return askedSource;
  const source = askedSource === null ? null : keyToday(ctx, 'source', askedSource);
  const askedCustomer = readText(input.customer, 'customer');
  if (isErr(askedCustomer)) return askedCustomer;
  const customer = askedCustomer === null ? null : keyToday(ctx, 'customer', askedCustomer);
  const top = boundedInt(input.top, 'top', TURNOVER_TOP_MAX, TURNOVER_TOP_DEFAULT);
  if (isErr(top)) return top;
  const limit = boundedInt(input.limit, 'limit', TURNOVER_ENTRIES_MAX, TURNOVER_ENTRIES_DEFAULT);
  if (isErr(limit)) return limit;
  const offset = boundedInt(input.offset, 'offset', Number.MAX_SAFE_INTEGER, 0);
  if (isErr(offset)) return offset;
  if (figure === 'fee_input_vat' && !inputVatDeductedIn(ctx, from, to)) {
    return err('invalid_input', { field: 'figure', reason: `no input VAT is deducted under ${methodOn(ctx, to).method}, so turnover_summary has no such figure` }) as Err;
  }

  let now: WindowRead;
  try {
    now = readWindow(ctx, from, to, new ClearingBook(ctx));
  } catch (x) {
    return ambiguous(x);
  }
  const rest = customer === TURNOVER_REST ? new Set(customersOf(now, top).rest.map((c) => c.key)) : null;
  const part: { e: EntryAgg; a: Attribution; minor: number }[] = [];
  for (const e of now.entries.values()) {
    const a = now.attributions.get(e.key) as Attribution;
    const minor = amountIn(figure, e, a, now.sales);
    if (minor === null) continue;
    if (month !== null && monthOf(e) !== month) continue;
    if (source !== null && sourceKeyOf(a) !== source) continue;
    if (customer !== null && !(rest !== null ? rest.has(customerOf(a).key) : customerOf(a).key === customer)) continue;
    part.push({ e, a, minor });
  }
  part.sort((x, y) => y.e.date.localeCompare(x.e.date) || y.e.id.localeCompare(x.e.id) || (x.e.part ?? 0) - (y.e.part ?? 0));

  const row = entryRowOf(ctx);
  const rows = part.slice(offset, offset + limit).map(({ e, a, minor }) => row(e, a, minor, accountsIn(figure, e)));
  return ok<TurnoverEntriesOk>({ period: { from, to }, currency: baseCurrencyOf(ctx), figure, rows, count: part.length, totalMinor: part.reduce((s, x) => s + x.minor, 0), limit, offset, payoutsNotRead: notReadRows(ctx, now.payoutsNotRead) });
}

// --- settlement_periods -----------------------------------------------------------------------------------

export interface SettlementPeriodsInput {
  unit?: unknown;
  around?: unknown;
  before?: unknown;
  after?: unknown;
}

/** `to_book`: a person has something to do; `waits_payout`: sales or fees are seen and in no booking until their payout comes. */
export type SettlementPeriodState = 'to_book' | 'waits_payout' | 'booked' | 'empty';

export interface SettlementPeriod {
  from: string;
  to: string;
  state: SettlementPeriodState;
  /** Settlement events booked with a day in the period. */
  booked: number;
  /** Observed events of the period that wait: never booked, refused or left to a person, not ignored. */
  waiting: number;
  /** Observed events of the period no booking holds yet, because their payout books them and has not come. */
  waitingForPayout: number;
  /** Events TILL observed in the period (an import or a pull). */
  observed: number;
}

export type SettlementPeriodsOk = { unit: ReviewPeriodUnit; /** The day the business year starts, `MM-DD`: a year here is one of those. */ yearStart: string; /** The book's own currency. */ currency: string; periods: SettlementPeriod[] };

/** The period of `unit` that starts right after (dir 1) or ends right before (dir -1) the given one. */
function stepPeriod(p: { from: string; to: string }, unit: ReviewPeriodUnit, dir: 1 | -1, yearStart: string): { from: string; to: string } {
  return periodAround(dir === 1 ? addDays(p.to, 1) : addDays(p.from, -1), unit, yearStart);
}

export function boundedInt(v: unknown, field: string, max: number, fallback: number): number | Err {
  if (v === undefined || v === null) return fallback;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > max) return err('invalid_input', { field, reason: `an integer from 0 to ${max}` }) as Err;
  return v;
}

/** `settlement_periods` (module header). */
export function settlementPeriods(ctx: WorkspaceContext, input: SettlementPeriodsInput): Result<SettlementPeriodsOk> {
  const capable = ctx.capabilities.assert('read_books');
  if (!capable.ok) return capable as Result<SettlementPeriodsOk>;
  let unit: ReviewPeriodUnit = reviewPeriodOf(ctx);
  if (input.unit !== undefined && input.unit !== null) {
    if (typeof input.unit !== 'string' || !(REVIEW_PERIODS as readonly string[]).includes(input.unit)) {
      return err('invalid_input', { field: 'unit', reason: `one of ${REVIEW_PERIODS.join(', ')}` }) as Err;
    }
    unit = input.unit as ReviewPeriodUnit;
  }
  let around = zurichParts(ctx.clock.now()).date;
  if (input.around !== undefined && input.around !== null) {
    const d = readDay(input.around, 'around');
    if (isErr(d)) return d;
    around = d;
  }
  const before = boundedInt(input.before, 'before', 36, 8);
  if (isErr(before)) return before;
  const after = boundedInt(input.after, 'after', 12, 4);
  if (isErr(after)) return after;

  const yearStart = fiscalYearStartOf(ctx);
  const shown = periodAround(around, unit, yearStart);
  const list: { from: string; to: string }[] = [shown];
  for (let k = 0; k < before; k += 1) list.unshift(stepPeriod(list[0] as { from: string; to: string }, unit, -1, yearStart));
  for (let k = 0; k < after; k += 1) list.push(stepPeriod(list[list.length - 1] as { from: string; to: string }, unit, 1, yearStart));
  const first = (list[0] as { from: string }).from;
  const last = (list[list.length - 1] as { to: string }).to;

  const bookedRows = ctx.store.db
    .prepare(`SELECT day FROM settlement_event WHERE workspace_id = ? AND day >= ? AND day <= ?`)
    .all(ctx.workspaceId, first, last) as { day: string }[];
  const observedRows = ctx.store.db
    .prepare(
      `SELECT f.source_system AS system, f.source_processor AS processor, f.event_id, f.day,
              EXISTS (SELECT 1 FROM settlement_event s
                       WHERE s.workspace_id = f.workspace_id AND s.source_system = f.source_system
                         AND s.source_processor = f.source_processor AND s.event_id = f.event_id) AS booked,
              (SELECT o.outcome || '|' || ifnull(o.code, '') FROM settlement_feed_outcome o
                WHERE o.workspace_id = f.workspace_id AND o.source_system = f.source_system
                  AND o.source_processor = f.source_processor AND o.event_id = f.event_id
                  AND o.outcome <> 'restated' AND NOT (o.outcome = 'skipped' AND o.code IN ('handled_outside', 'ignored'))
                ORDER BY o.rowid DESC LIMIT 1) AS latest
         FROM settlement_feed_event f
        WHERE f.workspace_id = ? AND f.day >= ? AND f.day <= ?`,
    )
    .all(ctx.workspaceId, first, last) as { system: string; processor: string; event_id: string; day: string; booked: number; latest: string | null }[];
  // `latest` is the last answer about the booking: not the note that the source sent other figures (`restated`), nor the
  // trace of a mark (`handled_outside`, `ignored`). While a mark stands the overrides say so; once it is gone (a payout's
  // bank line reopened) the answer before it counts.
  const overrides = new Map<string, ReturnType<typeof activeOverridesOf>>();
  const overriddenIn = (system: string, processor: string): ReturnType<typeof activeOverridesOf> => {
    const k = JSON.stringify([system, processor]);
    let s = overrides.get(k);
    if (s === undefined) {
      s = activeOverridesOf(ctx, system, processor);
      overrides.set(k, s);
    }
    return s;
  };
  const payoutBooks = payoutBookingModeOf(ctx) !== 'transfer_only';
  const waits = (r: (typeof observedRows)[number]): boolean => {
    if (r.booked === 1) return false;
    if (overriddenIn(r.system, r.processor).has(r.event_id)) return false;
    const [outcome, code] = (r.latest ?? '|').split('|');
    return outcome === 'refused' || (outcome === 'skipped' && (code === 'needs_attention' || code === 'invoice_waits' || code === 'pair_waits' || (code === 'with_payout' && !payoutBooks)));
  };
  /** Seen and in no booking: its payout books it (`with_payout`), and that has not happened yet. Where the company has since
   *  turned that way off, no payout ever will: a person books it. */
  const waitsForPayout = (r: (typeof observedRows)[number]): boolean =>
    payoutBooks && r.booked === 0 && r.latest === 'skipped|with_payout' && !overriddenIn(r.system, r.processor).has(r.event_id);
  const periods = list.map((p) => {
    const inP = (day: string) => day >= p.from && day <= p.to;
    const obs = observedRows.filter((r) => inP(r.day));
    // Booked by the import, or with its payout's bank line (a mark that names the entry).
    const withPayout = obs.filter((r) => r.booked === 0 && (overriddenIn(r.system, r.processor).get(r.event_id)?.entryId ?? null) !== null);
    const booked = bookedRows.filter((r) => inP(r.day)).length + withPayout.length;
    const waiting = obs.filter(waits).length;
    const underWay = obs.filter(waitsForPayout).length;
    const state: SettlementPeriodState = waiting > 0 ? 'to_book' : underWay > 0 ? 'waits_payout' : booked > 0 || obs.length > 0 ? 'booked' : 'empty';
    return { from: p.from, to: p.to, state, booked, waiting, waitingForPayout: underWay, observed: obs.length };
  });
  return ok<SettlementPeriodsOk>({ unit, yearStart, currency: baseCurrencyOf(ctx), periods });
}
