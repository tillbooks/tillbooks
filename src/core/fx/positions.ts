/**
 * D330 (A22 §4a): which accounts of the book hold money in a foreign currency on a day, how much of it, and in francs.
 *
 * The one rule: money code never guesses a relation the book does not hold. What is certain is a position (or a
 * residual, the francs on an account whose currency is gone). What is not certain is named with its reason and left to
 * a person, through `account.fxRevaluation` (`auto` | `always` | `never`). What is no money at all is `leftOut`.
 *
 * Three sources, in this order (spec A22 §4a.1):
 *  1. 1100 and 2000: the open items of the day (A16, A17), never the foreign lines of the account, because a payment
 *     books francs only and would leave the EUR of a paid bill standing for good.
 *  2. Money held: the foreign lines of the account plus the payments recorded through it in its currency.
 *  3. Loans and other money owed: the foreign lines.
 *
 * Reads only, no rate and no valuation (`./revaluation.ts` does that). §H-TENANT on every query. Integer Rappen.
 */

import type { FxRevaluationMode } from '../accounts/accounts.js';
import type { WorkspaceContext } from '../context.js';
import { getSetting } from '../settings/settings.js';
import { VAT_ACCOUNTS } from '../ledger/vatTouch.js';
import { ROLE_ACCOUNT_NUMBER } from '../payments/accounts.js';
import { bookedByHand, chainRoots, documentOwned, onDifferencesOnly } from '../payments/controlMoney.js';
import { differenceAccounts } from '../payments/differenceAccounts.js';
import type { ForeignItems } from '../payments/controlMoney.js';
import { foreignReceivablesAsOf } from '../debtors/index.js';
import { foreignPayablesAsOf } from '../purchase/index.js';
import { PREPAYMENT_USES } from '../purchase/prepaymentFacts.js';
import { baseCurrencyOf } from './rates.js';

export type FxUnvaluedReason = 'needs_rate' | 'items_do_not_match' | 'hand_lines_unclear' | 'foreign_balance_unknown' | 'advance_rate_fixed' | 'kind_unknown';
export type FxLeftOutReason = 'account_setting' | 'vat' | 'not_money' | 'accrual' | 'value_adjustment' | 'securities' | 'transit' | 'book_currency_account';

/**
 * What the book proves about the francs without a foreign amount on file: every one of them was booked in the book
 * currency, or every one in another foreign currency, or both kinds are among them and it does not tell.
 */
export type FxUnknownCause = 'no_foreign_amount' | 'other_currency' | 'not_told';

interface AccountRef {
  readonly accountId: string;
  readonly accountNumber: string;
  readonly accountType: string;
  /** What a person decided about the account, `auto` while nobody did. */
  readonly mode: FxRevaluationMode;
}

/** An amount in a foreign currency on an account and the francs the books carry for it, both debit-positive. */
export interface FxHolding extends AccountRef {
  readonly currency: string;
  readonly fcAmountMinor: number;
  readonly bookChfMinor: number;
  /** Francs on the account nobody can put a foreign amount to, and what the book proves about them. Never on 1100 or 2000. */
  readonly unknownChfMinor?: number;
  readonly unknownCause?: FxUnknownCause;
  /**
   * 1100 and 2000: the account does not match its open items (and proven hand lines) by these francs, whatever currency
   * they belong to and whatever the cause. It reads like the check of the open items: items less account, a claim and a
   * debt both positive.
   */
  readonly gapChfMinor?: number;
}

export interface FxUncertain extends FxHolding {
  readonly reason: Exclude<FxUnvaluedReason, 'needs_rate'>;
}

export interface FxLeftOut extends FxHolding {
  readonly reason: FxLeftOutReason;
}

/** The currency of the account is gone and francs are left: realised, booked to zero for good. */
export interface FxResidual extends AccountRef {
  readonly currency: string;
  readonly bookChfMinor: number;
}

export interface FxHoldings {
  readonly positions: FxHolding[];
  readonly residuals: FxResidual[];
  readonly uncertain: FxUncertain[];
  readonly leftOut: FxLeftOut[];
}

type Ranges = readonly (readonly [number, number])[];
const within = (ranges: Ranges, first: number): boolean => ranges.some(([from, to]) => first >= from && first <= to);
const firstFour = (number: string): number => Number(/^\d{4}/.exec(number)?.[0] ?? '0');

/** Kontenrahmen KMU: money held (group 10) without its securities, by number, whether or not a register keeps the account. */
export const isMoneyAccount = (number: string): boolean => within([[1000, 1059], [1070, 1099]], firstFour(number));

/**
 * Kontenrahmen KMU by the first four digits, both ends included. Receivables and payables of the groups 11 and 20, loans
 * given and taken, other money owed. 117 and 118 (taxes, social insurance) and 2030 (an advance) are not in it.
 */
const OWED_RANGES: Ranges = [
  [1100, 1169],
  [1190, 1199],
  [1440, 1449],
  [2000, 2029],
  [2040, 2199],
  [2210, 2219],
  [2400, 2599],
];
/** The Delkredere and the other corrections of a receivable: an estimate in the book currency, no claim of its own. */
const VALUE_ADJUSTMENTS: ReadonlySet<number> = new Set([1109, 1149, 1199, 1449]);
/** What is certainly not valued, with the reason. An account in none of these lists is named, never passed over. */
const NOT_VALUED: readonly (readonly [FxLeftOutReason, Ranges])[] = [
  ['securities', [[1060, 1069], [1400, 1439]]],
  ['accrual', [[1300, 1399], [2300, 2329]]],
  ['not_money', [[1200, 1299], [1480, 1489], [1500, 1799]]],
];

interface AccountRow {
  id: string;
  number: string;
  type: string;
  mode: string | null;
}

interface LineRow {
  account_id: string;
  entry_id: string;
  currency: string;
  fc: number;
  base: number;
}

interface PaymentRow {
  id: string;
  direction: string;
  currency: string;
  amount_minor: number;
  bank_account_id: string;
  journal_entry_id: string;
}

interface Amounts {
  fc: number;
  base: number;
}

/** What one account's bookings say, entry chain by entry chain. */
interface AccountFacts {
  /** The foreign lines per currency. */
  readonly lines: Map<string, Amounts>;
  /** The payments through the account in a foreign currency: their cash, and the francs their entry booked here. */
  readonly payments: Map<string, Amounts>;
  /** Francs booked without any foreign amount moving: a residual, or a difference booked by hand. */
  neutral: number;
  /** Francs nobody can put a foreign amount to, and whether any such booking stands (a net of zero can still hide two). */
  unknown: number;
  unknownCount: number;
}

const NO_FACTS: AccountFacts = { lines: new Map(), payments: new Map(), neutral: 0, unknown: 0, unknownCount: 0 };

const add = (map: Map<string, Amounts>, currency: string, fc: number, base: number): void => {
  const row = map.get(currency) ?? { fc: 0, base: 0 };
  map.set(currency, { fc: row.fc + fc, base: row.base + base });
};

const isZero = (a: Amounts): boolean => a.fc === 0 && a.base === 0;

export function fxHoldingsAsOf(ctx: WorkspaceContext, asOf: string): FxHoldings {
  const db = ctx.store.db;
  const base = baseCurrencyOf(ctx);
  const accounts = db
    .prepare("SELECT id, number, type, fx_revaluation AS mode FROM account WHERE workspace_id = ? AND type IN ('asset', 'liability') ORDER BY number, id")
    .all(ctx.workspaceId) as AccountRow[];
  const registers = registerCurrencies(ctx);
  const facts = factsOf(ctx, asOf, base, registers);

  const transit = new Set(['cash.transit_account', 'bank.transfer_account'].map((key) => String(getSetting<string>(ctx, key) ?? '').trim()));
  const advances = new Set([
    String(getSetting<string>(ctx, 'bank.anzahlung_customer_account') ?? '').trim(),
    String(getSetting<string>(ctx, 'bank.anzahlung_supplier_account') ?? '').trim(),
  ]);
  const advancesAreMoney = getSetting<string>(ctx, 'bank.anzahlung_fx_mode') === 'foreign';

  const out: FxHoldings = { positions: [], residuals: [], uncertain: [], leftOut: [] };
  for (const a of accounts) {
    const mode = modeOf(a.mode);
    const ref: AccountRef = { accountId: a.id, accountNumber: a.number, accountType: a.type, mode };
    if (a.number === ROLE_ACCOUNT_NUMBER.receivable || a.number === ROLE_ACCOUNT_NUMBER.payable) {
      controlAccount(ctx, asOf, base, ref, mode, out);
      continue;
    }
    const f = facts.get(a.id);
    if (f === undefined) continue;
    const leaveOut = (reason: FxLeftOutReason): void => {
      for (const [currency, h] of merged(f)) if (h.fc !== 0) out.leftOut.push({ ...ref, currency, fcAmountMinor: h.fc, bookChfMinor: h.base, reason });
    };
    if (VAT_ACCOUNTS.has(a.number)) {
      leaveOut('vat');
      continue;
    }
    if (mode === 'never') {
      leaveOut('account_setting');
      continue;
    }
    const kept = registers.get(a.id);
    const first = firstFour(a.number);
    if (kept !== undefined && kept.size === 1 && kept.has(base)) {
      // The CHF bank pays EUR bills every day: only a foreign LINE on it is worth a word.
      if (f.lines.size === 0) continue;
      if (mode === 'always') owed(ref, f, true, out);
      else leaveOut('book_currency_account');
    } else if (kept !== undefined) {
      money(ref, f, kept, mode === 'always', out);
    } else if (mode !== 'always' && within([[1060, 1069]], first)) {
      leaveOut('securities');
    } else if (mode !== 'always' && transit.has(a.number)) {
      leaveOut('transit');
    } else if (first >= 1000 && first <= 1099) {
      // Without a register only foreign LINES say the account holds foreign money: a CHF bank pays EUR bills every day.
      if (f.lines.size > 0) money(ref, f, null, mode === 'always', out);
    } else if (f.lines.size === 0) {
      continue;
    } else if (mode === 'always') {
      owed(ref, f, true, out);
    } else if (advances.has(a.number)) {
      if (advancesAreMoney) owed(ref, f, false, out);
      else for (const [currency, h] of merged(f)) if (h.fc !== 0) out.uncertain.push({ ...ref, currency, fcAmountMinor: h.fc, bookChfMinor: h.base, reason: 'advance_rate_fixed' });
    } else if (VALUE_ADJUSTMENTS.has(first)) {
      leaveOut('value_adjustment');
    } else if (within(OWED_RANGES, first)) {
      owed(ref, f, false, out);
    } else {
      const reason = NOT_VALUED.find(([, ranges]) => within(ranges, first))?.[0];
      if (reason !== undefined) leaveOut(reason);
      else for (const [currency, h] of merged(f)) if (h.fc !== 0) out.uncertain.push({ ...ref, currency, fcAmountMinor: h.fc, bookChfMinor: h.base, reason: 'kind_unknown' });
    }
  }
  return out;
}

/** What an account holds, for the comparison with the bank (G22 §12.2). */
export interface HeldOnAccount {
  /**
   * Per currency of the account what it holds, null where nobody can tell. The whole map is null for an account of the book
   * currency alone: there the balance in francs is what it holds.
   */
  readonly held: ReadonlyMap<string, number | null> | null;
  /** On an account of the book currency alone: an amount booked in another currency is still standing. */
  readonly foreignLeft: boolean;
  /** What the amounts were read from: it changes with every booking that changes what is held, or what is unknown. */
  readonly basis: Record<string, unknown>;
}

/**
 * The money on the given accounts, by account id, read as the revaluation reads it. `accounts` names the currencies each
 * is kept in. Where it names none, the foreign lines do, and the book currency joins them when francs stand there that are
 * neither a revaluation, a difference nor a payment in a foreign currency; when nothing names one, it is the book currency.
 * `account.fxRevaluation` is not asked: it says what is valued, not what is there.
 */
export function heldOnAccounts(ctx: WorkspaceContext, asOf: string, accounts: ReadonlyMap<string, ReadonlySet<string>>): Map<string, HeldOnAccount> {
  const base = baseCurrencyOf(ctx);
  const facts = factsOf(ctx, asOf, base, accounts);
  const result = new Map<string, HeldOnAccount>();
  for (const [accountId, named] of accounts) {
    const f = facts.get(accountId) ?? NO_FACTS;
    const kept = new Set(named.size > 0 ? named : f.lines.keys());
    if (kept.size === 0 || (named.size === 0 && f.unknownCount > 0)) kept.add(base);
    const amounts = (map: Map<string, Amounts>): unknown[] => [...map].sort(([a], [b]) => (a < b ? -1 : 1)).map(([currency, a]) => [currency, a.fc, a.base]);
    const basis = { lines: amounts(f.lines), payments: amounts(f.payments), unknown: f.unknown, unknownCount: f.unknownCount, neutral: kept.size === 1 ? 0 : f.neutral };
    if (kept.size === 1 && kept.has(base)) {
      result.set(accountId, { held: null, foreignLeft: [...f.lines.values()].some((h) => h.fc !== 0), basis });
      continue;
    }
    const held = new Map<string, number | null>();
    if (kept.size === 1) {
      const [currency] = kept;
      const out: FxHoldings = { positions: [], residuals: [], uncertain: [], leftOut: [] };
      money({ accountId, accountNumber: '', accountType: '', mode: 'auto' }, f, kept, false, out);
      held.set(currency as string, out.uncertain.length > 0 ? null : (out.positions[0]?.fcAmountMinor ?? 0));
    } else {
      // Several currencies on one account: what is left of one cannot be told while anything is left at all.
      const left = f.neutral !== 0 || f.unknownCount > 0 || [...merged(f).values()].some((h) => !isZero(h));
      for (const currency of kept) held.set(currency, left ? null : 0);
    }
    result.set(accountId, { held, foreignLeft: false, basis });
  }
  return result;
}

const modeOf = (stored: string | null): FxRevaluationMode => (stored === 'always' || stored === 'never' ? stored : 'auto');

/** Lines and payments together, per currency. */
function merged(f: AccountFacts): Map<string, Amounts> {
  const all = new Map(f.lines);
  for (const [currency, p] of f.payments) add(all, currency, p.fc, p.base);
  return all;
}

/** Point 2: money held. `kept` is the currency (or currencies) its registers name, null for an account without one. */
function money(ref: AccountRef, f: AccountFacts, kept: ReadonlySet<string> | null, always: boolean, out: FxHoldings): void {
  const all = merged(f);
  const own = kept === null ? (f.lines.size === 1 ? ([...f.lines.keys()][0] as string) : null) : kept.size === 1 ? ([...kept][0] as string) : null;
  let unknown = f.unknown;
  let unknownCount = f.unknownCount;
  let otherCount = 0;
  if (own !== null) {
    // Another currency on an account of one currency was exchanged at a rate the book does not hold.
    for (const [currency, h] of all) {
      if (currency === own || isZero(h)) continue;
      unknown += h.base;
      unknownCount += 1;
      otherCount += 1;
    }
    const unknownCause: FxUnknownCause = otherCount === 0 ? 'no_foreign_amount' : otherCount === unknownCount ? 'other_currency' : 'not_told';
    const h = all.get(own) ?? { fc: 0, base: 0 };
    const francs = h.base + f.neutral;
    if (unknownCount === 0) {
      if (h.fc !== 0) out.positions.push({ ...ref, currency: own, fcAmountMinor: h.fc, bookChfMinor: francs });
      else if (francs !== 0) out.residuals.push({ ...ref, currency: own, bookChfMinor: francs });
    } else if (always) {
      out.positions.push({ ...ref, currency: own, fcAmountMinor: h.fc, bookChfMinor: francs, unknownChfMinor: unknown, unknownCause });
    } else {
      out.uncertain.push({ ...ref, currency: own, fcAmountMinor: h.fc, bookChfMinor: francs, reason: 'foreign_balance_unknown', unknownChfMinor: unknown, unknownCause });
    }
    return;
  }
  // Several currencies on one account: francs without a currency (a residual of an earlier day) belong to none of them.
  if (f.neutral !== 0) {
    unknown += f.neutral;
    unknownCount += 1;
  }
  for (const [currency, h] of all) {
    if (isZero(h)) continue;
    const holding = { ...ref, currency, fcAmountMinor: h.fc, bookChfMinor: h.base };
    if (unknownCount === 0 && (kept === null || always)) out.positions.push(holding);
    else if (always) out.positions.push({ ...holding, unknownChfMinor: unknown, unknownCause: 'no_foreign_amount' });
    else out.uncertain.push({ ...holding, reason: 'foreign_balance_unknown', unknownChfMinor: unknown, unknownCause: 'no_foreign_amount' });
  }
}

/** Point 3, and every account `always` was chosen for: the foreign amount on file against its own francs. */
function owed(ref: AccountRef, f: AccountFacts, always: boolean, out: FxHoldings): void {
  const all = merged(f);
  const single = [...all].filter(([, h]) => !isZero(h)).length <= 1;
  // A difference booked by hand belongs to the account's one currency; among several it belongs to none.
  const unknownCount = f.unknownCount + (!single && f.neutral !== 0 ? 1 : 0);
  const unknown = f.unknown + (single ? 0 : f.neutral);
  for (const [currency, h] of all) {
    const francs = h.base + (single ? f.neutral : 0);
    if (h.fc === 0 && francs === 0) continue;
    const holding = { ...ref, currency, fcAmountMinor: h.fc, bookChfMinor: francs };
    if (unknownCount === 0) out.positions.push(holding);
    else if (always) out.positions.push({ ...holding, unknownChfMinor: unknown, unknownCause: 'no_foreign_amount' });
    else if (h.fc !== 0) out.uncertain.push({ ...holding, reason: 'foreign_balance_unknown', unknownChfMinor: unknown, unknownCause: 'no_foreign_amount' });
  }
}

/**
 * Point 1: 1100 and 2000 from the open items of the day, and the hand lines where the book proves they stand beside them.
 *
 * A foreign hand line either opened migrated items, which the items already count, or stands beside them. Without a
 * migrated item in its currency it stands beside them. With one, the francs of the account decide (`readHandLines`).
 * What they leave open is named with its amount, whatever the setting: never dropped, never counted twice.
 */
function controlAccount(ctx: WorkspaceContext, asOf: string, base: string, ref: AccountRef, mode: FxRevaluationMode, out: FxHoldings): void {
  const items = ref.accountNumber === ROLE_ACCOUNT_NUMBER.receivable ? foreignReceivablesAsOf(ctx, asOf) : foreignPayablesAsOf(ctx, asOf);
  const held = new Map<string, Amounts>();
  for (const [currency, p] of items.positions) add(held, currency, p.fcMinor, p.baseMinor);
  /** The account's francs that neither the items nor the hand lines placed so far explain. */
  let gap = items.gapMinor;
  const asked: [string, Amounts][] = [];
  for (const [currency, h] of handLines(ctx, asOf, base, ref.accountId)) {
    if (isZero(h)) continue;
    if (items.openings.has(currency)) asked.push([currency, h]);
    else {
      add(held, currency, h.fc, h.base);
      gap -= h.base;
    }
  }
  const beside = readHandLines(items, asked, gap, (currency) => cancelledOpeningIsGone(ctx, asOf, base, ref.accountId, items, currency));
  if (beside !== null) {
    gap = 0;
    for (const [currency, h] of asked) if (beside.has(currency)) add(held, currency, h.fc, h.base);
  }

  const byCurrency = (rows: Iterable<[string, Amounts]>): [string, Amounts][] => [...rows].sort(([a], [b]) => (a < b ? -1 : 1));
  // The check of the open items says items less account; on 1100 that is the other way round than the francs of the account.
  const gapChfMinor = ref.accountNumber === ROLE_ACCOUNT_NUMBER.receivable ? 0 - gap : gap;
  const holding = (currency: string, h: Amounts): FxHolding => ({ ...ref, currency, fcAmountMinor: h.fc, bookChfMinor: h.base });
  for (const [currency, h] of byCurrency(held)) {
    if (isZero(h)) continue;
    if (mode === 'never') out.leftOut.push({ ...holding(currency, h), reason: 'account_setting' });
    else if (gap === 0) out.positions.push(holding(currency, h));
    else if (mode === 'always') out.positions.push({ ...holding(currency, h), gapChfMinor });
    else out.uncertain.push({ ...holding(currency, h), reason: 'items_do_not_match', gapChfMinor });
  }
  for (const [currency, h] of beside === null ? byCurrency(asked) : []) {
    if (mode === 'never') out.leftOut.push({ ...holding(currency, h), reason: 'account_setting' });
    else out.uncertain.push({ ...holding(currency, h), reason: 'hand_lines_unclear' });
  }
}

/**
 * Which hand lines stand beside the items, by currency, when exactly one reading fits the francs to the Rappen, else null.
 * Per currency there are two: the lines ARE the opening of its migrated items (the same foreign amount, no francs of
 * their own), or they stand beside them (their francs are in the gap). After a migrated item was cancelled, the second
 * proves nothing: its opening may still be on the account. The first then also holds with the cancelled items in the
 * lines, where `gone` says that somebody booked their opening off in francs.
 */
function readHandLines(items: ForeignItems, asked: readonly [string, Amounts][], gap: number, gone: (currency: string) => boolean): Set<string> | null {
  let found: Set<string> | null = null;
  for (let reading = 0; reading < 2 ** asked.length; reading += 1) {
    const beside = new Set(asked.filter((_, i) => Math.floor(reading / 2 ** i) % 2 === 1).map(([currency]) => currency));
    const possible = asked.every(([currency, h]) => {
      const opening = items.openings.get(currency)!;
      return beside.has(currency) ? !opening.cancelled : opening.fcMinor === h.fc || (opening.cancelled && opening.fcMinor + opening.cancelledMinor === h.fc && gone(currency));
    });
    if (!possible || asked.reduce((n, [currency, h]) => (beside.has(currency) ? n + h.base : n), 0) !== gap) continue;
    if (found !== null) return null;
    found = beside;
  }
  return found;
}

/**
 * Did the opening of the cancelled items of a currency stand in that currency? Then no francs were booked for it, so the
 * francs somebody booked on the account in the direction of an opening are exactly what was taken over in the book
 * currency. If there are others, the opening may have stood in francs, and the foreign lines are money of their own.
 */
function cancelledOpeningIsGone(ctx: WorkspaceContext, asOf: string, base: string, accountId: string, items: ForeignItems, currency: string): boolean {
  const direction = Math.sign(items.openings.get(currency)?.cancelledMinor ?? 0);
  const inFrancs = items.openings.get(base);
  const rows = ctx.store.db
    .prepare(
      `SELECT l.entry_id AS id, SUM(l.base_debit_minor - l.base_credit_minor) AS minor
         FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
        WHERE e.workspace_id = @ws AND e.status = 'posted' AND e.date <= @asOf AND l.account_id = @accountId AND l.currency = @base
        GROUP BY l.entry_id`,
    )
    .all({ ws: ctx.workspaceId, asOf, accountId, base }) as { id: string; minor: number }[];
  const rootOf = chainRoots(ctx);
  const isByHand = bookedByHand(ctx);
  const isDifference = onDifferencesOnly(ctx);
  const chains = new Map<string, number>();
  for (const row of rows) {
    const root = rootOf(row.id);
    if (!isByHand(root) || isDifference(root)) continue;
    chains.set(root, (chains.get(root) ?? 0) + row.minor);
  }
  const booked = [...chains.values()].reduce((n, minor) => (Math.sign(minor) === direction ? n + minor : n), 0);
  return booked === (inFrancs === undefined ? 0 : inFrancs.fcMinor + inFrancs.cancelledMinor);
}

/** The foreign lines of entries no invoice, credit note, bill or supplier credit owns, chain by chain: the reversal of an owned entry is owned. */
function handLines(ctx: WorkspaceContext, asOf: string, base: string, accountId: string): Map<string, Amounts> {
  const rows = ctx.store.db
    .prepare(
      `SELECT l.account_id, l.entry_id, l.currency, SUM(l.debit_minor - l.credit_minor) AS fc, SUM(l.base_debit_minor - l.base_credit_minor) AS base
         FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
        WHERE e.workspace_id = ? AND e.status = 'posted' AND e.date <= ? AND l.account_id = ? AND l.currency <> ?
        GROUP BY l.entry_id, l.currency`,
    )
    .all(ctx.workspaceId, asOf, accountId, base) as LineRow[];
  const isOwned = documentOwned(ctx);
  const rootOf = chainRoots(ctx);
  const hand = new Map<string, Amounts>();
  for (const row of rows) {
    if (isOwned(row.entry_id) || isOwned(rootOf(row.entry_id))) continue;
    add(hand, row.currency, row.fc, row.base);
  }
  return hand;
}

/** The currencies the registers (A19 Bankkonto, Kasse) name for a ledger account, archived ones included. */
function registerCurrencies(ctx: WorkspaceContext): Map<string, Set<string>> {
  const rows = ctx.store.db
    .prepare(
      `SELECT ledger_account_id AS id, currency FROM bank_account WHERE workspace_id = @ws AND ledger_account_id IS NOT NULL
       UNION SELECT ledger_account_id AS id, currency FROM cash_register WHERE workspace_id = @ws`,
    )
    .all({ ws: ctx.workspaceId }) as { id: string; currency: string }[];
  const map = new Map<string, Set<string>>();
  for (const r of rows) map.set(r.id, (map.get(r.id) ?? new Set<string>()).add(r.currency));
  return map;
}

/**
 * The entries in francs that a use of an Anzahlung books beside itself (its currency difference, a last Rappen), each with
 * the currency of its Anzahlung: they belong to that currency, also on an account that holds advances in several.
 */
function prepaymentDifferences(ctx: WorkspaceContext): Map<string, string> {
  const map = new Map<string, string>();
  for (const { table, more } of PREPAYMENT_USES) {
    for (const column of more) {
      const rows = ctx.store.db
        .prepare(`SELECT u.${column} AS id, p.currency FROM ${table} u JOIN supplier_prepayment p ON p.id = u.prepayment_id AND p.workspace_id = u.workspace_id WHERE u.workspace_id = ? AND u.${column} IS NOT NULL`)
        .all(ctx.workspaceId) as { id: string; currency: string }[];
      for (const r of rows) map.set(r.id, r.currency);
    }
  }
  // The last Rappen of a credit note on an Anzahlungsrechnung belongs to the same currency (O7).
  const credits = ctx.store.db
    .prepare('SELECT r.entry_id AS id, p.currency FROM supplier_prepayment_credit_rounding r JOIN supplier_prepayment p ON p.id = r.prepayment_id AND p.workspace_id = r.workspace_id WHERE r.workspace_id = ?')
    .all(ctx.workspaceId) as { id: string; currency: string }[];
  for (const r of credits) map.set(r.id, r.currency);
  return map;
}

/** Read every account that has a foreign line, a foreign payment or a foreign register, and sort its bookings. */
function factsOf(ctx: WorkspaceContext, asOf: string, base: string, registers: ReadonlyMap<string, ReadonlySet<string>>): Map<string, AccountFacts> {
  const db = ctx.store.db;
  const ws = ctx.workspaceId;
  const wanted = new Set<string>(
    (
      db
        .prepare(
          `SELECT DISTINCT l.account_id AS id FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
            WHERE e.workspace_id = ? AND e.status = 'posted' AND e.date <= ? AND l.currency <> ?`,
        )
        .all(ws, asOf, base) as { id: string }[]
    ).map((r) => r.id),
  );
  for (const [id, currencies] of registers) if ([...currencies].some((c) => c !== base)) wanted.add(id);

  const payments = new Map(
    (
      db
        .prepare(
          // D341: what a supplier paid back on a credit in another currency came in like a payment, on its entry's first line.
          `SELECT id, direction, currency, amount_minor, bank_account_id, journal_entry_id FROM payment WHERE workspace_id = @ws AND journal_entry_id IS NOT NULL
           UNION ALL
           SELECT r.id, 'incoming', c.currency, r.amount_minor,
                  (SELECT l.account_id FROM journal_line l WHERE l.entry_id = r.entry_id ORDER BY l.rowid LIMIT 1), r.entry_id
             FROM vendor_credit_refund r JOIN vendor_credit c ON c.id = r.credit_id AND c.workspace_id = r.workspace_id
            WHERE r.workspace_id = @ws AND r.entry_id IS NOT NULL`,
        )
        .all({ ws }) as PaymentRow[]
    ).map((p) => [p.journal_entry_id, p]),
  );
  const runs = db
    .prepare('SELECT entry_id, reversal_id, storno_entry_id, storno_reversal_id, residual_entry_id, residual_storno_entry_id FROM fx_revaluation WHERE workspace_id = ?')
    .all(ws) as Record<string, string | null>[];
  const valuation = new Set<string>();
  const residual = new Set<string>();
  for (const r of runs) {
    for (const id of [r.entry_id, r.reversal_id, r.storno_entry_id, r.storno_reversal_id]) if (id) valuation.add(id);
    for (const id of [r.residual_entry_id, r.residual_storno_entry_id]) if (id) residual.add(id);
  }

  const prepaymentCurrency = prepaymentDifferences(ctx);
  const rootOf = chainRoots(ctx);
  const lines = db.prepare(
    `SELECT l.account_id, l.entry_id, l.currency, SUM(l.debit_minor - l.credit_minor) AS fc, SUM(l.base_debit_minor - l.base_credit_minor) AS base
       FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
      WHERE e.workspace_id = ? AND e.status = 'posted' AND e.date <= ? AND l.account_id = ?
      GROUP BY l.entry_id, l.currency`,
  );
  const others = db.prepare(
    `SELECT DISTINCT a.number AS number FROM journal_line l JOIN account a ON a.id = l.account_id AND a.workspace_id = ?
      WHERE l.entry_id = ? AND l.account_id <> ?`,
  );
  const isDifferenceAccount = differenceAccounts(ctx);
  const onlyDifferences = (entryId: string, accountId: string): boolean => {
    const numbers = (others.all(ws, entryId, accountId) as { number: string }[]).map((r) => r.number);
    return numbers.length > 0 && numbers.every(isDifferenceAccount);
  };

  const out = new Map<string, AccountFacts>();
  for (const accountId of wanted) {
    const f: AccountFacts = { lines: new Map(), payments: new Map(), neutral: 0, unknown: 0, unknownCount: 0 };
    /** Book-currency francs per chain and, for a payment, how often it stands: an entry and its reversal are nothing. */
    const chains = new Map<string, { base: number; stands: number }>();
    for (const row of lines.all(ws, asOf, accountId) as LineRow[]) {
      if (valuation.has(row.entry_id)) continue;
      if (row.currency !== base) {
        add(f.lines, row.currency, row.fc, row.base);
        continue;
      }
      if (residual.has(row.entry_id)) {
        f.neutral += row.base;
        continue;
      }
      const root = rootOf(row.entry_id);
      const ofPrepayment = prepaymentCurrency.get(root);
      if (ofPrepayment !== undefined) {
        add(f.lines, ofPrepayment, 0, row.base);
        continue;
      }
      const chain = chains.get(root) ?? { base: 0, stands: 0 };
      chains.set(root, { base: chain.base + row.base, stands: chain.stands + (row.entry_id === root ? 1 : -1) });
    }
    for (const [root, chain] of chains) {
      const payment = payments.get(root);
      if (payment !== undefined && payment.currency !== base && payment.bank_account_id === accountId) {
        const cash = payment.direction === 'incoming' ? payment.amount_minor : -payment.amount_minor;
        if (chain.stands !== 0) add(f.payments, payment.currency, chain.stands * cash, chain.base);
        continue;
      }
      if (chain.base === 0) continue;
      if (onlyDifferences(root, accountId)) f.neutral += chain.base;
      else {
        f.unknown += chain.base;
        f.unknownCount += 1;
      }
    }
    out.set(accountId, f);
  }
  return out;
}
