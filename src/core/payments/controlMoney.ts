/**
 * D330 (A22 §4a.1): what the payments do on a control account (1100 or 2000) as of a day, beyond the items they settled.
 *
 * Two figures per payment, both in the base currency and both debit-positive on the account:
 *
 *  - PARKED: the cash the payment has not allocated, in its own currency times its own rate. An allocation to a target
 *    that is no item on that day (a January invoice read on 31 December) does not count: the money was still parked.
 *    What stands on the account for it is what it settled (`onAccountOf`): the bank's own charge never reached the
 *    account, and a Skonto taken with the payment did. Nor does an allocation to a document cancelled by the day count:
 *    the money is the customer's again (US-A14.26).
 *  - DIFFERENCE: what the payment's entry moved on the account, less the francs it released from items, less the francs
 *    still parked. `allocate_payment` posts nothing, so a credit of EUR 1'000 taken at 0.95 and set off against an
 *    invoice booked at 0.93 leaves CHF 20 on 1100 that no item explains. Only a payment in a foreign currency, or one on
 *    a foreign item, can carry such a difference; for every other payment it is not computed, so a real error stays a
 *    difference between the items and the ledger.
 *
 * Keyed on the entry's own leg on the account, never on `counterparty_kind` (A17-C5), and a sum of EVENTS (A17-R6): a
 * payment counts +1 from its date and its reversal -1 from the reversal's date.
 *
 * Reads only, §H-TENANT on every query. A leaf: the two readers bring their own idea of an item.
 */

import type { WorkspaceContext } from '../context.js';
import { parseRate, convertMinor } from '../fx/rateMath.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { CALLER_SOURCES } from '../ledger/postEntry.js';
import { ROLE_ACCOUNT_NUMBER } from './accounts.js';
import { differenceAccounts } from './differenceAccounts.js';
import { liveAllocation } from './allocationLive.js';

/** One allocation of a payment that moved the account. */
export interface ControlAllocation {
  readonly id: string;
  readonly payment_id: string;
  readonly target_kind: string;
  readonly target_id: string;
  readonly amount_minor: number;
  readonly payment_amount_minor: number;
  readonly base_amount_minor: number;
  readonly skonto_minor: number;
  readonly skonto_vat_minor: number;
  readonly writeoff_minor: number;
  readonly fee_minor: number;
  /** Our own bank's charge on a supplier payment (D342), in the payment's currency. */
  readonly bank_charge_minor?: number;
}

/** What an allocation settled, or null when its target is no item on the day. `later`: the cash still settled another item. */
export interface SettledItem {
  /** +1 for an item that is a debit on the account (an invoice), -1 for a credit (a bill, a credit note). */
  readonly sign: 1 | -1;
  readonly currency: string;
  /** The francs the allocation released off the account. */
  readonly releasedBaseMinor: number;
  /** US-A14.26: the item is cancelled by the day, so the cash is parked again. The francs of it that an item of its own names. */
  readonly cancelledKeepingMinor?: number;
}

export interface ControlPayment {
  readonly paymentId: string;
  readonly direction: string;
  readonly currency: string;
  readonly date: string;
  readonly counterpartyId: string | null;
  /** +1 while the payment stands on the day, -1 for a payment dated later whose reversal is already booked. */
  readonly weight: 1 | -1;
  /** Unallocated cash, debit-positive, in the payment's currency. */
  readonly parkedMinor: number;
  readonly parkedBaseMinor: number;
  /**
   * The explained rest (see above), debit-positive, and the foreign currency it belongs to: one figure per set-off after
   * the payment, where the entry proves which allocations came later.
   */
  readonly differenceParts: readonly number[];
  readonly differenceCurrency: string;
}

interface PaymentRow {
  id: string;
  direction: string;
  currency: string;
  fx_rate: string | null;
  amount_minor: number;
  date: string;
  counterparty_id: string | null;
  weight: number;
  moved: number;
}

/**
 * What an allocation left on the control account in the payment's currency while its target is no item yet. Cash and
 * target in one currency: what it settled, so with the Skonto, write-off and fee booked beside the cash, and never with the
 * bank's own charge or a recovery. A target in another currency: the cash without the charge, at the payment's rate. Booked
 * with its payment, the entry moved the target's francs instead; set off later, it moved the cash. The entry says which, so
 * what lies between is the payment's explained difference, as with a payment in a foreign currency.
 */
function onAccountOf(a: ControlAllocation, currency: string, targetCurrency: string | null): number {
  if (targetCurrency !== null && targetCurrency !== currency) return a.payment_amount_minor - (a.bank_charge_minor ?? 0);
  return a.amount_minor + a.skonto_minor + a.skonto_vat_minor + a.writeoff_minor + a.fee_minor;
}

/** The currency of a booked bill or document, frozen with its booking. Read only for a target that is no item on the day. */
function targetCurrencyOf(ctx: WorkspaceContext, a: ControlAllocation): string | null {
  const table = a.target_kind === 'vendor_bill' ? 'vendor_bill' : a.target_kind === 'document' ? 'document' : null;
  if (table === null) return null;
  const row = ctx.store.db.prepare(`SELECT currency FROM ${table} WHERE id = ? AND workspace_id = ?`).get(a.target_id, ctx.workspaceId) as
    | { currency: string }
    | undefined;
  return row?.currency ?? null;
}

/** Every allocation of the workspace that stands (US-A14.28), under its payment, in the order they were made. */
function allocationsByPayment(ctx: WorkspaceContext): Map<string, ControlAllocation[]> {
  const byPayment = new Map<string, ControlAllocation[]>();
  for (const a of ctx.store.db
    .prepare(
      `SELECT id, payment_id, target_kind, target_id, amount_minor, payment_amount_minor, base_amount_minor, skonto_minor,
              skonto_vat_minor, writeoff_minor, fee_minor, bank_charge_minor
         FROM payment_allocation a WHERE a.workspace_id = ? AND ${liveAllocation('a')} ORDER BY a.rowid`,
    )
    .all(ctx.workspaceId) as ControlAllocation[]) {
    const list = byPayment.get(a.payment_id);
    if (list === undefined) byPayment.set(a.payment_id, [a]);
    else list.push(a);
  }
  return byPayment;
}

export function paymentsOnControl(
  ctx: WorkspaceContext,
  accountNumber: string,
  asOf: string,
  settles: (allocation: ControlAllocation) => SettledItem | 'later' | null,
): ControlPayment[] {
  const base = baseCurrencyOf(ctx);
  const payments = ctx.store.db
    .prepare(
      `SELECT p.id, p.direction, p.currency, p.fx_rate, p.amount_minor, p.date, p.counterparty_id,
              (CASE WHEN p.date <= @asOf THEN 1 ELSE 0 END)
                - (CASE WHEN rev.date IS NOT NULL AND rev.date <= @asOf THEN 1 ELSE 0 END) AS weight,
              SUM(l.base_debit_minor - l.base_credit_minor) AS moved
         FROM payment p
         JOIN journal_line l ON l.entry_id = p.journal_entry_id
         JOIN account acc ON acc.id = l.account_id AND acc.workspace_id = p.workspace_id AND acc.number = @account
         LEFT JOIN journal_entry rev ON rev.id = p.reversal_entry_id AND rev.workspace_id = p.workspace_id
        WHERE p.workspace_id = @ws AND (p.date <= @asOf OR rev.date <= @asOf)
        GROUP BY p.id
        ORDER BY p.date, p.rowid`,
    )
    .all({ ws: ctx.workspaceId, asOf, account: accountNumber }) as PaymentRow[];

  const byPayment = allocationsByPayment(ctx);
  const out: ControlPayment[] = [];
  for (const p of payments) {
    if (p.weight === 0) continue;
    const weight = p.weight > 0 ? 1 : -1;
    const cash = p.direction === 'outgoing' ? 1 : -1;
    const { remainder, parkedBase, currency, parts } = paymentOnDay(ctx, p, base, byPayment.get(p.id) ?? [], settles);
    if (remainder === 0 && parts.every((part) => part.minor === 0)) continue;
    out.push({
      paymentId: p.id,
      direction: p.direction,
      currency: p.currency,
      date: p.date,
      counterpartyId: p.counterparty_id,
      weight,
      parkedMinor: weight * cash * remainder,
      parkedBaseMinor: weight * cash * parkedBase,
      differenceParts: parts.map((part) => weight * part.minor),
      differenceCurrency: currency,
    });
  }
  return out;
}

/** What one set-off, or the cancel of its document, left on the account. */
interface DifferencePart {
  /** The allocation (with ` back` for its cancel), or the payment where the entry does not tell them apart. */
  readonly source: string;
  readonly minor: number;
}

/** One payment with the set-offs of one day: the one calculation behind the reading of a day and that of every day. */
function paymentOnDay(
  ctx: WorkspaceContext,
  p: Pick<PaymentRow, 'id' | 'direction' | 'currency' | 'fx_rate' | 'amount_minor' | 'moved'>,
  base: string,
  allocations: readonly ControlAllocation[],
  settles: (allocation: ControlAllocation) => SettledItem | 'later' | null,
): { remainder: number; parkedBase: number; currency: string; parts: DifferencePart[] } {
  const cash = p.direction === 'outgoing' ? 1 : -1;
  let allocated = 0;
  let amount = p.amount_minor;
  let released = 0;
  let foreignItem: string | null = null;
  /** The currency of a target that is no item yet: it names the difference only where no item of the day does. */
  let ahead: string | null = null;
  const steps: Step[] = [];
  for (const a of allocations) {
    const item = settles(a);
    // US-A14.26: the same cash stands in an earlier allocation of this payment, so this one parks and explains nothing.
    if (item === 'later') continue;
    if (item === null) {
      const target = targetCurrencyOf(ctx, a);
      amount += onAccountOf(a, p.currency, target) - a.payment_amount_minor;
      // Francs booked with such a target released its francs, not the cash: what lies between is an explained difference.
      if (target !== null && target !== base) ahead ??= target;
      continue;
    }
    const set = { source: a.id, cash: a.payment_amount_minor, released: item.sign * item.releasedBaseMinor };
    const kept = item.cancelledKeepingMinor;
    const back = kept === undefined ? undefined : { source: `${a.id} back`, cash: -set.cash, released: item.sign * kept - set.released };
    allocated += set.cash + (back?.cash ?? 0);
    released += set.released + (back?.released ?? 0);
    steps.push({ ...set, back });
    if (item.currency !== base) foreignItem = item.currency;
  }
  const remainder = amount - allocated;
  const rate = p.fx_rate === null ? null : parseRate(p.fx_rate);
  const parkedAt = (minor: number): number => (rate === null ? minor : convertMinor(minor, rate));
  const parkedBase = parkedAt(remainder);
  const foreign = p.currency !== base ? p.currency : (foreignItem ?? ahead);
  const difference = foreign === null ? 0 : p.moved + released - cash * parkedBase;
  const parts = setOffDifferences(p.moved, cash, amount, steps, parkedAt) ?? [{ source: p.id, minor: difference }];
  return { remainder, parkedBase, currency: foreign ?? base, parts };
}

interface SetOff {
  readonly source: string;
  readonly cash: number;
  readonly released: number;
}

/** One set-off of a payment and, when its document is cancelled by the day, what the cancel gave back (US-A14.26). */
interface Step extends SetOff {
  readonly back?: SetOff | undefined;
}

/**
 * A payment set off in two steps left two differences, and somebody may have booked the first one away before the second
 * came: netted, the first is gone and that booking has nothing left to count against. The entry itself says which
 * allocations it was made with: with those, and no later one, it leaves nothing over. Where no such point exists (a
 * payment of the engine before D330) the answer is null and the difference stays one figure. A cancel is a later event
 * like a set-off: it is taken once the payment's own entry is matched.
 */
function setOffDifferences(moved: number, cash: 1 | -1, amount: number, steps: readonly Step[], parkedAt: (minor: number) => number): DifferencePart[] | null {
  let remainder = amount;
  let over = moved - cash * parkedAt(remainder);
  let parts: DifferencePart[] | null = over === 0 ? [] : null;
  let waiting: SetOff[] = [];
  const take = (step: SetOff): DifferencePart => {
    const before = over;
    over += step.released + cash * (parkedAt(remainder) - parkedAt(remainder - step.cash));
    remainder -= step.cash;
    return { source: step.source, minor: over - before };
  };
  for (const step of steps) {
    const part = take(step);
    if (step.back !== undefined) waiting.push(step.back);
    // Only the payment's own entry starts the list: a later step that happens to end on nothing is an event like any other.
    if (parts !== null) parts.push(part);
    else if (over === 0) parts = [];
    if (parts === null) continue;
    for (const back of waiting) parts.push(take(back));
    waiting = [];
  }
  return parts;
}

/** The entries of the revaluation runs that are taken back again, never a residual. Binds `@ws`. */
const RUN_ENTRIES = ['entry_id', 'reversal_id', 'storno_entry_id', 'storno_reversal_id']
  .map((column) => `SELECT ${column} FROM fx_revaluation WHERE workspace_id = @ws AND ${column} IS NOT NULL`)
  .join(' UNION ');

/** The unrealised revaluation standing on an account as of a day: the lines of run entries, never a residual (A22 §4a.5). */
export function revaluationOnAccount(ctx: WorkspaceContext, accountNumber: string, asOf: string): number {
  const row = ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) AS net
         FROM journal_line l
         JOIN journal_entry e ON e.id = l.entry_id
         JOIN account a ON a.id = l.account_id
        WHERE e.workspace_id = @ws AND a.workspace_id = @ws AND a.number = @account AND e.status = 'posted' AND e.date <= @asOf
          AND e.id IN (${RUN_ENTRIES})`,
    )
    .get({ ws: ctx.workspaceId, account: accountNumber, asOf }) as { net: number };
  return row.net;
}

/** The first entry of a reversal chain: an entry, its reversal, the reversal of that, all answer the same. */
export function chainRoots(ctx: WorkspaceContext): (entryId: string) => string {
  const parent = ctx.store.db.prepare('SELECT reverses_entry_id AS id FROM journal_entry WHERE workspace_id = ? AND id = ?');
  const memo = new Map<string, string>();
  return (entryId) => {
    const hit = memo.get(entryId);
    if (hit !== undefined) return hit;
    let root = entryId;
    for (;;) {
      const next = (parent.get(ctx.workspaceId, root) as { id: string | null } | undefined)?.id ?? null;
      if (next === null) break;
      root = next;
    }
    memo.set(entryId, root);
    return root;
  };
}

/** One foreign currency's part of a control account, debit-positive: the amount open and the francs it carries. */
export interface ControlPosition {
  fcMinor: number;
  baseMinor: number;
}

/** The migrated items of one currency as they were taken over, debit-positive, and those of them cancelled since. */
export interface ControlOpening {
  fcMinor: number;
  cancelled: boolean;
  /** The amount of the cancelled ones, debit-positive: not in `fcMinor`. */
  cancelledMinor: number;
}

/** What the open items say about 1100 or 2000 in foreign currencies, for the revaluation. */
export interface ForeignItems {
  readonly positions: ReadonlyMap<string, ControlPosition>;
  /** The francs of the account less all of its items and explained differences, debit-positive. */
  readonly gapMinor: number;
  /** The book currency has its row too: what was taken over in francs. */
  readonly openings: ReadonlyMap<string, ControlOpening>;
}

const NO_OPENING: ControlOpening = { fcMinor: 0, cancelled: false, cancelledMinor: 0 };

export function addOpening(openings: Map<string, ControlOpening>, currency: string, fcMinor: number): void {
  const row = openings.get(currency) ?? NO_OPENING;
  openings.set(currency, { ...row, fcMinor: row.fcMinor + fcMinor });
}

export function addCancelledOpening(openings: Map<string, ControlOpening>, currency: string, fcMinor: number): void {
  const row = openings.get(currency) ?? NO_OPENING;
  openings.set(currency, { ...row, cancelled: true, cancelledMinor: row.cancelledMinor + fcMinor });
}

/** Francs an item or a payment left on the control account with their reason known, and the currency they came from. */
export interface ExplainedDifference {
  readonly currency: string;
  /** Debit-positive, in the base currency. */
  readonly minor: number;
}

/** An explained difference with the days it stood: from the first, up to but not including the last. */
export interface DatedDifference extends ExplainedDifference {
  /** What left it, a set-off or an item: the same on every day it stands. */
  readonly source: string;
  readonly from: string;
  readonly until: string;
}

/** After every day a book can hold. */
export const NEVER = '9999-99-99';

/** What an allocation settles on each day. */
export interface DatedTarget {
  readonly currency: string;
  /** The days on which the answer may change. */
  readonly days: readonly string[];
  /** The answer `settles` of `paymentsOnControl` gives on a day. */
  readonly on: (day: string) => SettledItem | 'later' | null;
}

/**
 * The differences of `paymentsOnControl` on every day at once, for the payments that can leave one. A set-off counts from
 * the day its payment and its target both do, and the payment's reversal ends it; the cancel of its document is a
 * difference of its own from that day on (US-A14.26). A payment taken back before its own date left none: between the two
 * days only its reversal stands, and no booking by hand was made for that.
 */
export function paymentDifferencesOverTime(ctx: WorkspaceContext, accountNumber: string, targetOf: (allocation: ControlAllocation) => DatedTarget | null): DatedDifference[] {
  const base = baseCurrencyOf(ctx);
  const payments = ctx.store.db
    .prepare(
      `SELECT p.id, p.direction, p.currency, p.fx_rate, p.amount_minor, p.date, rev.date AS reversed_on, SUM(l.base_debit_minor - l.base_credit_minor) AS moved
         FROM payment p
         JOIN journal_line l ON l.entry_id = p.journal_entry_id
         JOIN account acc ON acc.id = l.account_id AND acc.workspace_id = p.workspace_id AND acc.number = @account
         LEFT JOIN journal_entry rev ON rev.id = p.reversal_entry_id AND rev.workspace_id = p.workspace_id
        WHERE p.workspace_id = @ws
        GROUP BY p.id
        ORDER BY p.date, p.rowid`,
    )
    .all({ ws: ctx.workspaceId, account: accountNumber }) as (Pick<PaymentRow, 'id' | 'direction' | 'currency' | 'fx_rate' | 'amount_minor' | 'date' | 'moved'> & { reversed_on: string | null })[];
  const byPayment = allocationsByPayment(ctx);
  const out: DatedDifference[] = [];
  for (const p of payments) {
    const allocations = byPayment.get(p.id) ?? [];
    const on = new Map<string, DatedTarget>();
    for (const a of allocations) {
      const target = targetOf(a);
      if (target !== null) on.set(a.id, target);
    }
    // A target that is an item on no day is read as on a day it is none yet, so its currency counts too.
    if (p.currency === base && allocations.every((a) => (on.get(a.id)?.currency ?? targetCurrencyOf(ctx, a) ?? base) === base)) continue;
    const reversedOn = p.reversed_on ?? NEVER;
    if (reversedOn <= p.date) continue;
    const days = [...new Set([p.date, ...[...on.values()].flatMap((target) => target.days).filter((day) => day > p.date && day < reversedOn)])].sort();
    let kept = new Map<string, number>();
    for (const [i, from] of days.entries()) {
      const { currency, parts } = paymentOnDay(ctx, p, base, allocations, (a) => on.get(a.id)?.on(from) ?? null);
      kept = keepEarlier(kept, parts, p.id, from);
      for (const [source, minor] of kept) if (minor !== 0) out.push({ source, currency, minor, from, until: days[i + 1] ?? reversedOn });
    }
  }
  return out;
}

/**
 * What an earlier event left stays as it was read then: the cash between two set-offs is converted anew when a cancel
 * comes in between, and a Rappen of rounding would make a right correction of the earlier one a Rappen too large. The
 * Rappen belongs to the event of the day, so the sum of a day is untouched.
 */
function keepEarlier(kept: ReadonlyMap<string, number>, parts: readonly DifferencePart[], paymentId: string, day: string): Map<string, number> {
  const out = new Map(parts.map((part) => [part.source, part.minor]));
  const total = parts.reduce((n, part) => n + part.minor, 0);
  const newest = parts.findLast((part) => !kept.has(part.source))?.source ?? `${paymentId} ${day}`;
  for (const [source, minor] of kept) {
    // The payment's one figure has just been told apart into its set-offs: nothing of the days before fits these names.
    if (!out.has(source) && !source.startsWith(`${paymentId} `)) return out;
    out.set(source, minor);
  }
  const rest = total - [...out.values()].reduce((n, minor) => n + minor, 0);
  return out.set(newest, (out.get(newest) ?? 0) + rest);
}

/** A difference as it stands on one day, in the direction of its side, less what was taken from it. */
interface StandingDifference {
  readonly source: string;
  readonly currency: string;
  minor: number;
}

/**
 * What of the explained differences still stands on the account (A22 §4a.1): somebody may have realised them by hand,
 * 1100 against 3806 or 2000 against 4906. One place for the two open-item checks and the revaluation.
 *
 * Each booking between the account and difference accounts (`handDifferences`) is judged ON ITS OWN DAY, against the
 * differences of the opposite direction that stood then (`overTime`), less what earlier bookings took. With one currency
 * standing it takes from that one. With several the book does not say which was meant: it waits until the bookings that
 * wait cover all of them. What a booking has too much, or what meets nothing on its day, is a gap that no later difference
 * swallows, and what it took counts only while that very difference still stands. The bookings of one day are read
 * together, so their order says nothing.
 */
export function differencesLeft(ctx: WorkspaceContext, accountNumber: string, asOf: string, explained: readonly ExplainedDifference[], overTime: () => readonly DatedDifference[]): Map<string, number> {
  const left = new Map<string, number>();
  for (const d of explained) if (d.minor !== 0) left.set(d.currency, (left.get(d.currency) ?? 0) + d.minor);
  const bookings = explained.some((d) => d.minor !== 0) ? handDifferences(ctx, accountNumber, asOf) : [];
  if (bookings.length === 0) return left;
  const dated = overTime().slice().sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0));
  for (const sign of [1, -1] as const) {
    const mine = bookings.filter((b) => Math.sign(b.minor) === sign);
    if (mine.length === 0) continue;
    const taken = new Map<string, number>();
    const against = dated.filter((d) => Math.sign(d.minor) === -sign);
    const standing = (day: string): StandingDifference[] =>
      against
        .filter((d) => d.from <= day && day < d.until)
        .map((d) => ({ source: d.source, currency: d.currency, minor: Math.abs(d.minor) - (taken.get(d.source) ?? 0) }))
        .filter((d) => d.minor > 0);
    const take = (d: StandingDifference, minor: number): void => {
      taken.set(d.source, (taken.get(d.source) ?? 0) + minor);
      d.minor -= minor;
    };
    let waiting: { amount: number; sources: ReadonlySet<string> }[] = [];
    /** Do the bookings that wait cover every difference they may have been meant for? Then they were meant for all of them. */
    const settleWaiting = (day: string): void => {
      const rows = standing(day).filter((d) => waiting.some((w) => w.sources.has(d.source)));
      const shares = new Map(rows.map((d) => [d, 0]));
      for (const w of waiting) {
        let rest = w.amount;
        for (const d of rows) {
          if (!w.sources.has(d.source)) continue;
          const share = Math.min(rest, d.minor - shares.get(d)!);
          shares.set(d, shares.get(d)! + share);
          rest -= share;
        }
      }
      if (rows.length === 0 || rows.some((d) => shares.get(d) !== d.minor)) return;
      for (const d of rows) take(d, d.minor);
      waiting = [];
    };
    for (const day of new Set(mine.map((b) => b.date))) {
      const amounts = mine.filter((b) => b.date === day).map((b) => Math.abs(b.minor)).sort((a, b) => b - a);
      const rows = standing(day);
      if (new Set(rows.map((d) => d.currency)).size === 1) {
        for (const amount of amounts) {
          // The one of just this amount, or else the oldest first.
          const exact = rows.find((d) => d.minor === amount);
          let rest = amount;
          for (const d of exact === undefined ? rows : [exact]) {
            const share = Math.min(rest, d.minor);
            take(d, share);
            rest -= share;
          }
        }
      } else if (rows.length > 0) {
        const sources = new Set(rows.map((d) => d.source));
        waiting.push(...amounts.map((amount) => ({ amount, sources })));
      }
      settleWaiting(day);
    }
    settleWaiting(asOf);
    for (const d of against) {
      if (d.from <= asOf && asOf < d.until) left.set(d.currency, (left.get(d.currency) ?? 0) + sign * Math.min(Math.abs(d.minor), taken.get(d.source) ?? 0));
    }
  }
  return left;
}

interface HandDifference {
  readonly date: string;
  /** Debit-positive on the account. */
  readonly minor: number;
}

/**
 * The francs of every hand booking that moved the account against difference accounts alone, one figure per chain of
 * reversals, in the order of their days. The entry of a document or a bill is an item, on whatever account it was coded.
 */
function handDifferences(ctx: WorkspaceContext, accountNumber: string, asOf: string): HandDifference[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT e.id, e.date, SUM(l.base_debit_minor - l.base_credit_minor) AS minor
         FROM journal_entry e
         JOIN journal_line l ON l.entry_id = e.id
         JOIN account a ON a.id = l.account_id AND a.workspace_id = @ws AND a.number = @account
        WHERE e.workspace_id = @ws AND e.status = 'posted' AND e.date <= @asOf AND l.currency = @base
        GROUP BY e.id
        ORDER BY e.date, e.rowid`,
    )
    .all({ ws: ctx.workspaceId, account: accountNumber, asOf, base: baseCurrencyOf(ctx) }) as { id: string; date: string; minor: number }[];
  const isDifference = onDifferencesOnly(ctx);
  const isByHand = bookedByHand(ctx);
  const rootOf = chainRoots(ctx);
  const chains = new Map<string, HandDifference>();
  for (const row of rows) {
    const root = rootOf(row.id);
    if (!isDifference(row.id) || !isByHand(root)) continue;
    const chain = chains.get(root);
    chains.set(root, { date: chain?.date ?? row.date, minor: (chain?.minor ?? 0) + row.minor });
  }
  return [...chains.values()].filter((chain) => chain.minor !== 0);
}

/**
 * Did somebody book the entry itself, not the engine for an item, a payment or a run of its own? Asked of the first entry
 * of a chain (`chainRoots`), as a reversal belongs to what it takes back. Told by the sources only the engine writes, so a
 * new kind of item is none without a line here; an invoice and a payment share theirs with a caller and are looked up.
 */
export function bookedByHand(ctx: WorkspaceContext): (entryId: string) => boolean {
  const isOwned = documentOwned(ctx);
  const entry = ctx.store.db.prepare(
    `SELECT source, EXISTS (SELECT 1 FROM payment WHERE workspace_id = @ws AND journal_entry_id = @id) AS paid
       FROM journal_entry WHERE workspace_id = @ws AND id = @id`,
  );
  return (id) => {
    const { source, paid } = entry.get({ ws: ctx.workspaceId, id }) as { source: string; paid: number };
    return CALLER_SOURCES.includes(source) && paid === 0 && !isOwned(id);
  };
}

/**
 * Does an invoice, a credit note, a bill, a supplier credit or the void of one of the two own the entry, or the set-off of
 * an Anzahlung, which the open list counts in the bill's own currency (A47)?
 */
export function documentOwned(ctx: WorkspaceContext): (entryId: string) => boolean {
  const owned = ctx.store.db.prepare(
    `SELECT EXISTS (SELECT 1 FROM document WHERE workspace_id = @ws AND posted_entry_id = @id)
         OR EXISTS (SELECT 1 FROM vendor_bill WHERE workspace_id = @ws AND (entry_id = @id OR reversal_entry_id = @id))
         OR EXISTS (SELECT 1 FROM vendor_credit WHERE workspace_id = @ws AND (entry_id = @id OR reversal_entry_id = @id))
         OR EXISTS (SELECT 1 FROM supplier_prepayment_application WHERE workspace_id = @ws AND @id IN (entry_id, difference_entry_id, rounding_entry_id)) AS owned`,
  );
  return (id) => (owned.get({ ws: ctx.workspaceId, id }) as { owned: number }).owned === 1;
}

interface EntrySide {
  readonly number: string;
  readonly debit: number;
  readonly credit: number;
}

/**
 * Does an entry stand between 1100, 2000 or both and difference accounts alone, and did nothing cross from one of the two
 * to the other? Nothing did when both move the same way, or when the difference accounts take, gross, exactly what the
 * two give and give what they take. An entry of 1100 against 2000 with only the rest on 6949 may as well be a set-off
 * between a customer and a supplier, so it is none.
 */
export function onDifferencesOnly(ctx: WorkspaceContext): (entryId: string) => boolean {
  const isDifferenceAccount = differenceAccounts(ctx);
  const sidesOf = ctx.store.db.prepare(
    `SELECT a.number, SUM(l.base_debit_minor) AS debit, SUM(l.base_credit_minor) AS credit
       FROM journal_line l JOIN account a ON a.id = l.account_id AND a.workspace_id = ? WHERE l.entry_id = ? GROUP BY a.number`,
  );
  return (entryId) => {
    const sides = sidesOf.all(ctx.workspaceId, entryId) as EntrySide[];
    const differences = sides.filter((s) => isDifferenceAccount(s.number));
    const controls = sides.filter((s) => !isDifferenceAccount(s.number));
    if (differences.length === 0 || !controls.every((s) => s.number === ROLE_ACCOUNT_NUMBER.receivable || s.number === ROLE_ACCOUNT_NUMBER.payable)) return false;
    const nets = controls.map((s) => s.debit - s.credit);
    const debits = nets.reduce((n, net) => n + Math.max(0, net), 0);
    const credits = nets.reduce((n, net) => n + Math.max(0, -net), 0);
    if (debits === 0 || credits === 0) return true;
    return differences.reduce((n, s) => n + s.credit, 0) === debits && differences.reduce((n, s) => n + s.debit, 0) === credits;
  };
}
