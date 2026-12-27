/**
 * `settlement_clearing_question` (A42 section 18): what a person needs before the clearing account of a source changes, and
 * what a change left behind. A pure read; the act is `set_settlement_template`, the transfer an ordinary `post_entry`.
 *
 *  - `asks`, `lastDay`, `from`: whether a day has to be said at all, the last booking, and the day after it.
 *  - `days`, `confirmed`, `then`: the list now, and after the change with the day proposed, or with the one given.
 *  - `closedPeriods`: the locked months and years whose payout figure would be another. No entry and no VAT moves.
 *  - `rules`: the bank rules and Vorlagen that book against an account the list gives up. They are named, not changed.
 *  - `left`: what still stands on the accounts given up, and the entry that would move it. TILL never books it by itself.
 *
 * WITHOUT A SOURCE (`settlementClearingOffers`) it answers `where` (the setting `settlement.clearing_left_pendenz`) and `offers`: every entry offered now, of every source.
 *
 * THE TRANSFER IS SHOWN ONLY WHERE NOTHING IN THE BOOK SAYS THE MONEY IS NOT THIS SOURCE'S: nothing but TILL's bookings for it put money there. Anything else, another
 * source, another currency or an archived account names the balance and says why (`why`). `docs/planning/lane-rulings/ui87-books-clearing-offer.md`.
 *
 * §H-TENANT on every query.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Err, Result } from '../result.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { fiscalYearStartOf, nextOpenDate } from '../ledger/periods.js';
import { getSetting } from '../settings/index.js';
import { bookToday } from '../time/day.js';
import { yearRange } from '../reports/statementPeriod.js';
import { describeDays, dayAfter, lastUse, planClearing, proposedDays, refusedAsClearing } from './clearingChange.js';
import type { ClearingInput } from './clearingChange.js';
import { accountAt, accountsEverNamed, ClearingBook, clearingListOf, standingOn } from './clearingDays.js';
import { bookedMoneyOn } from './clearingMoney.js';
import type { ClearingList, ClearingRow, Standing } from './clearingDays.js';
import { checkClearingAccount, readSource } from './template.js';
import type { TemplateDays } from './template.js';
import { readWindow } from './turnover.js';

export interface SettlementClearingQuestionInput extends ClearingInput {
  system?: unknown;
  processor?: unknown;
  /** The account the source is about to take; left out: the one it has. */
  clearingAccountId?: unknown;
}

type Days = TemplateDays['clearingDays'];

export type SettlementClearingQuestionOk = {
  system: string;
  processor: string;
  /** The currency of the book, which every figure here is in. */
  currency: string;
  /** False: no booking and no payout a day could divide, so the account is simply replaced. */
  asks: boolean;
  lastDay: string | null;
  from: string | null;
  days: Days;
  confirmed: boolean;
  then: Days;
  closedPeriods: { period: string; payoutsMinor: number; thenMinor: number }[];
  /** `label` is null and `labelHidden` true for a seat without the right to read the bank rules (`read_sales`). */
  rules: { id: string; label: string | null; labelHidden?: true; scope: string; accountNumber: string }[];
  left: {
    accountId: string;
    accountNumber: string;
    accountName: string;
    /** What stands on it over all days, positive on the debit side. */
    balanceMinor: number;
    transfer: { date: string; lines: { account: string; debit?: number; credit?: number }[] } | null;
    /** With a transfer: the account it goes to, and what stands there now. */
    to?: { accountId: string; accountNumber: string | null; accountName: string; balanceMinor: number };
    why: 'other_source' | 'other_bookings' | 'other_currency' | 'account_archived' | null;
    /** With `other_source`: another source has the account today and last in its list, so the money is its business. */
    heldByOther?: true;
  }[];
};

type Left = SettlementClearingQuestionOk['left'][number];

/** Where a person meets the offer (`settlement.clearing_left_pendenz`). */
export type ClearingLeftPlace = 'show' | 'book' | 'account' | 'hide';

export function clearingLeftPlace(ctx: WorkspaceContext): ClearingLeftPlace {
  try {
    return getSetting<ClearingLeftPlace>(ctx, 'settlement.clearing_left_pendenz');
  } catch {
    return 'show';
  }
}

/** One offered entry, with its source. */
export type ClearingOffer = Left & { system: string; processor: string; transfer: NonNullable<Left['transfer']> };

export type SettlementClearingOffersOk = { currency: string; where: ClearingLeftPlace; offers: ClearingOffer[] };

const isErr = (x: unknown): x is Err => typeof x === 'object' && x !== null && (x as { ok?: unknown }).ok === false;

/** The locked months and years in which the two lists name another account on some day, with the payouts by each. */
function closedPeriodsOf(ctx: WorkspaceContext, list: ClearingList, then: readonly ClearingRow[]): SettlementClearingQuestionOk['closedPeriods'] {
  const bounds = [...list.rows, ...then].flatMap((r) => (r.from === null ? [] : [r.from]));
  const start = fiscalYearStartOf(ctx);
  const locks = ctx.store.db.prepare('SELECT DISTINCT period FROM period_lock WHERE workspace_id = ? ORDER BY period').all(ctx.workspaceId) as { period: string }[];
  const now = new ClearingBook(ctx);
  const after = new ClearingBook(
    ctx,
    now.lists.map((l) => (l.system === list.system && l.processor === list.processor ? { ...l, rows: [...then], confirmed: true, former: [] } : l)),
  );
  return locks.flatMap(({ period }) => {
    const { from, to } = period.length === 7 ? { from: `${period}-01`, to: `${period}-31` } : yearRange(Number(period), start);
    if (![from, ...bounds.filter((d) => d > from && d <= to)].some((d) => accountAt(list.rows, d) !== accountAt(then, d))) return [];
    const [payoutsMinor, thenMinor] = [now, after].map((book) => readWindow(ctx, from, to, book).figures.payouts.amountMinor) as [number, number];
    return payoutsMinor === thenMinor ? [] : [{ period, payoutsMinor, thenMinor }];
  });
}

/** The live bank rules and Vorlagen with a leg or a way through one of these accounts. */
function rulesOn(ctx: WorkspaceContext, accounts: readonly string[]): SettlementClearingQuestionOk['rules'] {
  return ctx.store.db
    .prepare(
      `SELECT DISTINCT s.id, COALESCE(s.label, s.counterparty_label) AS label, s.scope, a.number AS accountNumber
         FROM bank_standard s JOIN json_each(@accounts) x JOIN account a ON a.id = x.value AND a.workspace_id = s.workspace_id
        WHERE s.workspace_id = @ws AND s.superseded_at IS NULL AND s.outcome = 'legs'
          AND (s.via_account_id = x.value OR (s.legs_json IS NULL AND s.account_id = x.value)
               OR EXISTS (SELECT 1 FROM json_each(COALESCE(s.legs_json, '[]')) g WHERE json_extract(g.value, '$.accountId') = x.value))
        ORDER BY label, s.id`,
    )
    .all({ ws: ctx.workspaceId, accounts: JSON.stringify(accounts) }) as SettlementClearingQuestionOk['rules'];
}

/**
 * What stands on the accounts the source leaves (A42 section 18). OFFERED only where nothing but TILL's bookings for this source put money there and nothing
 * taken off once a person booked there left it below 0; read by day. Every other balance on an account the source ever had is NAMED, whatever put it there: TILL
 * never decides that a balance is not worth a word. A till named by mistake is named with its own cash; that line is the price.
 * The accounts are walked here by themselves: `former` belongs to the figures.
 */
function leftOn(ctx: WorkspaceContext, list: ClearingList, then: readonly ClearingRow[]): SettlementClearingQuestionOk['left'] {
  const db = ctx.store.db;
  const last = then[then.length - 1] as ClearingRow;
  const today = bookToday(ctx);
  const balanceOf = db.prepare(
    `SELECT a.id AS accountId, a.number AS accountNumber, a.name AS accountName, COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) AS balanceMinor
       FROM account a LEFT JOIN journal_line l ON l.account_id = a.id
         AND EXISTS (SELECT 1 FROM journal_entry e WHERE e.id = l.entry_id AND e.workspace_id = a.workspace_id AND e.status = 'posted')
      WHERE a.workspace_id = ? AND a.id = ?`,
  );
  const others = new ClearingBook(ctx).lists.filter((l) => l.system !== list.system || l.processor !== list.processor);
  const ever = new Set([...[...list.rows, ...then].map((r) => r.accountId), ...accountsEverNamed(ctx, list)]);
  const left = [...ever].filter((id) => id !== last.accountId).flatMap((id): SettlementClearingQuestionOk['left'] => {
    const a = db
      .prepare(
        `SELECT a.number, a.name, a.archived, COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) AS balanceMinor, COALESCE(MAX(l.currency <> ?), 0) AS foreignLine
           FROM account a LEFT JOIN journal_line l ON l.account_id = a.id
             AND EXISTS (SELECT 1 FROM journal_entry e WHERE e.id = l.entry_id AND e.workspace_id = a.workspace_id AND e.status = 'posted')
          WHERE a.workspace_id = ? AND a.id = ?`,
      )
      .get(baseCurrencyOf(ctx), ctx.workspaceId, id) as { number: string | null; name: string; archived: number; balanceMinor: number; foreignLine: number };
    if (a.number === null || a.balanceMinor === 0) return [];
    const at = { accountId: id, accountNumber: a.number, accountName: a.name, balanceMinor: a.balanceMinor };
    const without = (why: SettlementClearingQuestionOk['left'][number]['why']): SettlementClearingQuestionOk['left'] => [{ ...at, transfer: null, why }];

    const booked = bookedMoneyOn(ctx, list, id);
    const entries = standingOn(ctx, id);
    if (others.some((l) => l.former.includes(id) || l.rows.some((r) => r.accountId === id) || accountsEverNamed(ctx, l).has(id))) {
      const [named] = without('other_source');
      return named === undefined ? [] : [others.some((l) => accountAt(l.rows, today) === id && l.rows[l.rows.length - 1]?.accountId === id) ? { ...named, heldByOther: true as const } : named];
    }
    if (a.foreignLine !== 0) return without('other_currency');
    if (booked.unknown || !onlyBooked(entries, booked.entries)) return without('other_bookings');
    if (a.archived === 1) return without('account_archived');
    const amount = Math.abs(a.balanceMinor);
    const date = nextOpenDate(ctx, last.from ?? dayAfter(lastUse(ctx, list, id) ?? today), { touchesVat: false });
    const lines = a.balanceMinor > 0 ? [{ account: last.accountId, debit: amount }, { account: id, credit: amount }] : [{ account: id, debit: amount }, { account: last.accountId, credit: amount }];
    const to = balanceOf.get(ctx.workspaceId, last.accountId) as NonNullable<Left['to']>;
    return [{ ...at, transfer: { date, lines }, to, why: null }];
  });
  return left.sort((a, b) => a.accountNumber.localeCompare(b.accountNumber));
}

/**
 * Is everything there TILL's booking for this source, or taken off by hand, and did the provider still owe what was taken? Once a person booked there, no day on which money
 * was taken off, by hand or by a payout TILL booked, may end below 0: more than stood there was not the source's. A refund or a fee that
 * comes later may, that is owed back.
 */
function onlyBooked(entries: readonly Standing[], booked: ReadonlyMap<string, number>): boolean {
  let balance = 0;
  let byHand = false;
  let taken = false;
  for (const [i, e] of entries.entries()) {
    if (e.byHand ? e.minor > 0 : (booked.get(e.id) ?? 0) !== e.minor) return false;
    balance += e.minor;
    byHand ||= e.byHand && e.minor !== 0;
    taken ||= e.minor < 0 && (e.byHand || e.away);
    if (entries[i + 1]?.date === e.date) continue;
    if (byHand && taken && balance < 0) return false;
    taken = false;
  }
  return true;
}

export function settlementClearingQuestion(ctx: WorkspaceContext, input: SettlementClearingQuestionInput): Result<SettlementClearingQuestionOk> {
  const capable = ctx.capabilities.assert('read_books');
  if (!capable.ok) return capable;
  const source = readSource(input);
  if (isErr(source)) return source;
  const list = clearingListOf(ctx, source.system, source.processor);
  if (list === null) return err('settlement_template_missing', { reason: 'the source has no booking template yet, so it has no clearing account to change', system: source.system, processor: source.processor }) as Err;
  const now = (list.rows[list.rows.length - 1] as ClearingRow).accountId;
  const next = input.clearingAccountId ?? now;
  if (typeof next !== 'string' || next.length === 0) return err('invalid_input', { field: 'clearingAccountId' }) as Err;
  if (ctx.store.db.prepare('SELECT 1 FROM account WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, next) === undefined) return err('invalid_account', { field: 'clearingAccountId', account: next, reason: 'no_such_account' }) as Err;
  if (next !== now) {
    const refused = checkClearingAccount(ctx, next) ?? refusedAsClearing(ctx, next);
    if (refused !== null) return refused;
  }
  const used = [now, ...list.former].map((id) => lastUse(ctx, list, id)).filter((d) => d !== null).sort();
  const lastDay = used[used.length - 1] ?? null;
  let then: ClearingRow[] = proposedDays(ctx, list, next);
  if ((input.clearingFrom !== undefined && input.clearingFrom !== null) || (input.clearingDays !== undefined && input.clearingDays !== null)) {
    const plan = planClearing(ctx, source, next, input);
    if (isErr(plan)) return plan;
    then = plan.rows ?? list.rows;
  }
  const gone = [...new Set([...list.former, ...list.rows.map((r) => r.accountId), ...then.map((r) => r.accountId)])].filter((id) => id !== (then[then.length - 1] as ClearingRow).accountId);
  return ok<SettlementClearingQuestionOk>({
    system: source.system,
    processor: source.processor,
    currency: baseCurrencyOf(ctx),
    asks: lastDay !== null,
    lastDay,
    from: lastDay === null ? null : dayAfter(lastDay),
    days: describeDays(ctx, list.rows),
    confirmed: list.confirmed,
    then: describeDays(ctx, then),
    closedPeriods: closedPeriodsOf(ctx, list, then),
    rules: ctx.capabilities.assert('read_sales').ok ? rulesOn(ctx, gone) : rulesOn(ctx, gone).map((r) => ({ ...r, label: null, labelHidden: true as const })),
    left: leftOn(ctx, list, then),
  });
}

/**
 * The offers of every source as its list stands (the Pendenz «Rest auf altem Durchlaufkonto», 26.12.2026): what `left` OFFERS to move.
 * Never an amount of 0.00, never a balance the question only names (`why`): those are no offer, and nothing a person does
 * here would take them away. Never before the day the last account of the list starts: until then the old one is in use. Read only, one workspace (section H-TENANT).
 */
export function clearingOffers(ctx: WorkspaceContext): ClearingOffer[] {
  const today = bookToday(ctx);
  return new ClearingBook(ctx).lists.flatMap((list) => {
    // A change that starts on a later day: the old account is still the one in use, and its balance is no remainder yet.
    const lastFrom = (list.rows[list.rows.length - 1] as ClearingRow).from;
    if (lastFrom !== null && lastFrom > today) return [];
    return leftOn(ctx, list, list.rows).flatMap((l) => (l.transfer === null || l.balanceMinor === 0 || l.heldByOther === true ? [] : [{ system: list.system, processor: list.processor, ...l, transfer: l.transfer }]));
  });
}

/** `settlement_clearing_question` that names nothing: where the company wants to meet the offers, and all of them. */
export function settlementClearingOffers(ctx: WorkspaceContext): Result<SettlementClearingOffersOk> {
  const capable = ctx.capabilities.assert('read_books');
  if (!capable.ok) return capable;
  return ok<SettlementClearingOffersOk>({ currency: baseCurrencyOf(ctx), where: clearingLeftPlace(ctx), offers: clearingOffers(ctx) });
}
