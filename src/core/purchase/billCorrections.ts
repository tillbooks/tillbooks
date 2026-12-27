/**
 * D237 (area 07 Kreditoren und Zahlungen), US-A17.14: correct a POSTED vendor bill without a storno.
 *
 *  - `reclassifyVendorBill` (kr-use-reclass) moves a posted bill, even a paid one, to another expense account or
 *    cost centre with ONE reclassification entry in the open period. Kreditoren and Vorsteuer are untouched, and
 *    the VAT code never changes here (the reclass lines carry no tax code, so A07 reads nothing new).
 *  - `correctVendorBillVat` (kr-use-vat-correct) corrects the VAT code of a posted, even paid, bill with ONE
 *    correction entry on Vorsteuer and expense in the open period (the Vorsteuer correction lands in the period
 *    of the correction, never in a filed one). Kreditoren is untouched: a code whose figures change what the
 *    supplier is owed (a Bezugsteuer code on a domestic bill, say) is refused, because that is a different bill.
 *  - `getVendorBillHistory` (kr-head-history) reads the bill's chronicle.
 *
 * WHY A SIDE TABLE AND NOT AN UPDATE: `vendor_bill_accounting_frozen` freezes every accounting column of a
 * posted bill, and that freeze is the point (an issued document is frozen). A correction is therefore its own
 * append-only row naming its own balanced entry, and the bill's EFFECTIVE coding is the bill row overlaid with
 * its latest correction (`effectiveBillCoding`). The reads show both.
 *
 * HOW THE LINES ARE BUILT: from the LEDGER, never re-derived from today's settings. The bill's footprint is the
 * sum of every line its entries (the posting and each correction) put on accounts other than 2000, grouped by
 * account, cost centre and tax code. A VAT correction reverses that footprint and books the new code's legs on the
 * same gross; A02's post-boundary gate recomputes every tagged leg, so a correction can never move tax its legs do
 * not book. A void reverses the posting AND every correction (`voidVendorBill`), so a corrected bill voids to zero.
 *
 * Money path: append-only (both tables are trigger-frozen), idempotent per call (`rememberIdempotent` under a
 * scoped key, and one correction row per entry), §H-TENANT on every query.
 */
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Err, Result } from '../result.js';
import { requireString, optionalDate, optionalText } from '../ledger/inputGuards.js';
import { statesConversionBasis, carryCostCentre, carryTaxCode, markDocumentCode, stateBookedBase } from '../ledger/postEntry.js';
import { getSetting } from '../settings/settings.js';
import type { LineInput } from '../ledger/postEntry.js';
import { buildVatLines, computeLineTax, STATED_TAX } from '../vat/applyVat.js';
import { vatOutsideDuty } from '../vat/outsideDuty.js';
import { methodOn, outsideVatDuty } from '../vat/saldoGenerations.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { allocateBase, convertMinor, parseRate } from '../fx/rateMath.js';
import { ROLE_ACCOUNT_NUMBER } from '../payments/accounts.js';
import { readVendorBillRow, vendorBillEcho } from './reads.js';
import type { VendorBillRow } from './reads.js';
import { isVendorBillTaxKind } from './enums.js';
import { bookToday } from '../time/day.js';
import { accountHeldByPrepayment, claimHeldByPrepayment, vatHeldByPrepayment } from './prepaymentHolds.js';
import { inputVatOf } from './prepaymentBooked.js';
import { markedBillUncorrectable } from './prepaymentMarker.js';
import { partsHistoryOf, dueChangesOf } from './billDueReads.js';
import { shareByKey } from '../accounts/costCentreSpread.js';
import type { SpreadPart } from '../accounts/costCentreSpread.js';
import { postEvent } from '../ledger/postingRules/door.js';
import { compareTie, tieOrderSql } from '../ledger/tieOrder.js';

const PURCHASE_SOURCE = 'purchase';
const PAYABLE_ACCOUNT = '2000';

export interface VendorBillCorrectionRow {
  id: string;
  workspace_id: string;
  vendor_bill_id: string;
  kind: 'reclass' | 'vat';
  entry_id: string;
  old_expense_account_id: string;
  new_expense_account_id: string;
  old_cost_center_id: string | null;
  new_cost_center_id: string | null;
  old_tax_code: string | null;
  new_tax_code: string | null;
  new_net_minor: number;
  new_tax_minor: number;
  new_base_net_minor: number | null;
  new_base_tax_minor: number | null;
  reason: string | null;
  actor: string;
  at: string;
}

/**
 * V12 (26.12.2026): a Skonto a payment already took sits on the account the bill had THEN. When the bill moves, that
 * Skonto moves with it, in an entry of its own per payment, so that reversing the payment can take exactly that move
 * back (`liveSkontoMovesOfPayment`, called by `reversePayment`). Such an entry is owned like every correction (a row in
 * `vendor_bill_correction`, old and new coding alike), and it is told apart by the key it was booked under, which only
 * this module writes. It is NOT a correction of the bill's coding: `correctionsOf` leaves it out, so the bill's cost
 * legs, its history and its void never read a Skonto as cost.
 */
const SKONTO_MOVE = 'vendor_bill_skonto_move';
/** The same for the VAT code: the Skonto's Vorsteuer moved from Ziffer 405 to 400 or back with the bill's code. */
const SKONTO_VAT_MOVE = 'vendor_bill_skonto_vat_move';
// Both kinds begin alike, so one prefix tells a Skonto entry from a correction of the coding.
const SKONTO_MOVE_PREFIX = '["vendor_bill_skonto_';
type SkontoMoveKind = typeof SKONTO_MOVE | typeof SKONTO_VAT_MOVE;
const skontoMoveKey = (kind: SkontoMoveKind, billId: string, paymentId: string, n: string): string => JSON.stringify([kind, billId, paymentId, n]);

/** Every correction of one bill's coding, oldest first (a Skonto move is none, see `SKONTO_MOVE`). §H-TENANT. */
export function correctionsOf(ctx: WorkspaceContext, vendorBillId: string): VendorBillCorrectionRow[] {
  return ctx.store.db
    .prepare(
      `SELECT c.* FROM vendor_bill_correction c JOIN journal_entry e ON e.id = c.entry_id AND e.workspace_id = c.workspace_id
        WHERE c.workspace_id = ? AND c.vendor_bill_id = ?
          AND (e.idempotency_key IS NULL OR substr(e.idempotency_key, 1, ?) <> ?)
        ORDER BY c.at, c.rowid`,
    )
    .all(ctx.workspaceId, vendorBillId, SKONTO_MOVE_PREFIX.length, SKONTO_MOVE_PREFIX) as VendorBillCorrectionRow[];
}

/** The Skonto moves of one bill that stand (not taken back), with the payment each belongs to. §H-TENANT. */
function liveSkontoMoves(ctx: WorkspaceContext, vendorBillId: string): { entryId: string; paymentId: string; kind: SkontoMoveKind }[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT c.entry_id AS entryId, e.idempotency_key AS k
         FROM vendor_bill_correction c JOIN journal_entry e ON e.id = c.entry_id AND e.workspace_id = c.workspace_id
        WHERE c.workspace_id = ? AND c.vendor_bill_id = ? AND substr(e.idempotency_key, 1, ?) = ?
          AND NOT EXISTS (SELECT 1 FROM journal_entry r WHERE r.workspace_id = e.workspace_id AND r.reverses_entry_id = e.id AND r.status = 'posted')
        ORDER BY c.at, c.rowid`,
    )
    .all(ctx.workspaceId, vendorBillId, SKONTO_MOVE_PREFIX.length, SKONTO_MOVE_PREFIX) as { entryId: string; k: string }[];
  return rows.flatMap((r) => {
    try {
      const key = JSON.parse(r.k) as unknown;
      const known = Array.isArray(key) && (key[0] === SKONTO_MOVE || key[0] === SKONTO_VAT_MOVE) && key[1] === vendorBillId && typeof key[2] === 'string';
      return known ? [{ entryId: r.entryId, paymentId: key[2] as string, kind: key[0] as SkontoMoveKind }] : [];
    } catch {
      return [];
    }
  });
}

/** The standing Skonto moves that belong to one payment, newest first: `reversePayment` takes them back with it. §H-TENANT. */
export function liveSkontoMovesOfPayment(ctx: WorkspaceContext, paymentId: string): string[] {
  const bills = ctx.store.db
    .prepare("SELECT DISTINCT target_id AS id FROM payment_allocation WHERE workspace_id = ? AND payment_id = ? AND target_kind = 'vendor_bill' AND skonto_minor <> 0 ORDER BY target_id")
    .all(ctx.workspaceId, paymentId) as { id: string }[];
  return bills.flatMap((b) => liveSkontoMoves(ctx, b.id).filter((m) => m.paymentId === paymentId).map((m) => m.entryId).reverse());
}

/** Where a Skonto of this bill sits today: one group per payment, account and cost centre, in the bill's currency (a reduction is negative). */
interface SkontoLeg {
  paymentId: string;
  account: string;
  costCenter: string | null;
  net: number;
  /** On the Skonto account 4900: only the cost centre follows the bill. */
  keepAccount?: boolean;
}

/**
 * The Skonto the bill's standing payments took, where it sits now: the legs each payment booked on the account the bill
 * had then, plus every move since. Read off the LEDGER. A payment whose Skonto cannot be told apart from another bill's
 * (one entry, one account, several cost centres), or that is in another currency than the books, is named in `left`
 * and stays where it is: nothing is guessed. A Skonto booked on the Skonto account (`bills.skonto_account` = 4900) is
 * not on the bill's account and is no leg. §H-TENANT on every read.
 */
function billSkontoLegs(ctx: WorkspaceContext, bill: VendorBillRow): { legs: SkontoLeg[]; left: { paymentId: string; reason: string }[] } {
  const legs: SkontoLeg[] = [];
  const left: { paymentId: string; reason: string }[] = [];
  const payments = ctx.store.db
    .prepare(
      `SELECT p.id AS paymentId, p.journal_entry_id AS entryId, SUM(a.skonto_minor) AS skonto
         FROM payment_allocation a JOIN payment p ON p.id = a.payment_id AND p.workspace_id = a.workspace_id
        WHERE a.workspace_id = ? AND a.target_kind = 'vendor_bill' AND a.target_id = ? AND a.skonto_minor <> 0
          AND p.status = 'posted' AND p.journal_entry_id IS NOT NULL
        GROUP BY p.id ORDER BY MIN(a.rowid)`,
    )
    .all(ctx.workspaceId, bill.id) as { paymentId: string; entryId: string; skonto: number }[];
  if (payments.length === 0) return { legs, left };
  const moves = liveSkontoMoves(ctx, bill.id);
  const linesOn = (entryId: string, accountId: string | null): { account: string; cc: string | null; currency: string; net: number }[] =>
    ctx.store.db
      .prepare(
        `SELECT l.account_id AS account, l.cost_center_id AS cc, l.currency AS currency, SUM(l.debit_minor - l.credit_minor) AS net
           FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id AND e.workspace_id = ?
          WHERE l.entry_id = ? AND (? IS NULL OR l.account_id = ?)
          GROUP BY l.account_id, l.cost_center_id, l.currency ORDER BY MIN(l.rowid)`,
      )
      .all(ctx.workspaceId, entryId, accountId, accountId) as { account: string; cc: string | null; currency: string; net: number }[];
  const base = baseCurrencyOf(ctx);
  for (const p of payments) {
    const home = effectiveBillCoding(ctx, bill, p.entryId).expenseAccountId;
    let booked = linesOn(p.entryId, home).filter((g) => g.net !== 0);
    // Booked on the Skonto account (`bills.skonto_account` = 4900): the account is not the bill's and stays, but the
    // cost centre is the bill's and follows it. Without a cost centre there is nothing of the bill on it.
    const onSkontoAccount = booked.length === 0;
    if (onSkontoAccount) {
      const role = (ctx.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(ctx.workspaceId, ROLE_ACCOUNT_NUMBER.purchaseSkonto) as { id: string } | undefined)?.id;
      booked = role === undefined ? [] : linesOn(p.entryId, role).filter((g) => g.net !== 0);
      if (booked.every((g) => g.cc === null)) continue;
    }
    if (bill.currency !== base) {
      left.push({ paymentId: p.paymentId, reason: 'foreign_currency' });
      continue;
    }
    // Every bill this payment took a Skonto on, whose Skonto went to the same account.
    const sharing = (ctx.store.db
      .prepare("SELECT target_id AS id, SUM(skonto_minor) AS skonto FROM payment_allocation WHERE workspace_id = ? AND payment_id = ? AND target_kind = 'vendor_bill' AND skonto_minor <> 0 GROUP BY target_id")
      .all(ctx.workspaceId, p.paymentId) as { id: string; skonto: number }[]).filter((o) => {
      if (o.id === bill.id || onSkontoAccount) return true;
      const other = readVendorBillRow(ctx, o.id);
      return other !== undefined && effectiveBillCoding(ctx, other, p.entryId).expenseAccountId === home;
    });
    const expected = sharing.reduce((n, o) => n + o.skonto, 0);
    const total = booked.reduce((n, g) => n + g.net, 0);
    if (booked.some((g) => g.currency !== bill.currency) || total !== -expected || (sharing.length > 1 && booked.length > 1)) {
      left.push({ paymentId: p.paymentId, reason: 'not_told_apart' });
      continue;
    }
    const own = new Map<string, SkontoLeg>();
    const add = (account: string, costCenter: string | null, net: number): void => {
      const k = `${account}\u0000${costCenter ?? ''}`;
      const leg = own.get(k) ?? { paymentId: p.paymentId, account, costCenter, net: 0, ...(onSkontoAccount ? { keepAccount: true } : {}) };
      leg.net += net;
      own.set(k, leg);
    };
    if (sharing.length > 1) add((booked[0] as { account: string }).account, (booked[0] as { cc: string | null }).cc, -p.skonto);
    else for (const g of booked) add(g.account, g.cc, g.net);
    // Only the moves between accounts: a move of the VAT code nets to zero on the cost account and books the VAT accounts.
    for (const m of moves.filter((x) => x.paymentId === p.paymentId && x.kind === SKONTO_MOVE)) for (const g of linesOn(m.entryId, null)) add(g.account, g.cc, g.net);
    legs.push(...[...own.values()].filter((l) => l.net !== 0));
  }
  return { legs, left };
}

export interface EffectiveBillCoding {
  expenseAccountId: string;
  costCenterId: string | null;
  taxCode: string | null;
  netMinor: number;
  taxAmountMinor: number;
  baseNetMinor: number | null;
  baseTaxMinor: number | null;
  corrected: boolean;
}

/** The bill row overlaid with its latest correction: what the bill is booked as NOW, or as it was when `atEntryId` booked. */
export function effectiveBillCoding(ctx: WorkspaceContext, bill: VendorBillRow, atEntryId: string | null = null): EffectiveBillCoding {
  const rows = bill.status === 'draft' ? [] : correctionsOf(ctx, bill.id);
  // The order of booking, not the clock: two entries may carry one moment.
  const booked = (entryId: string): number =>
    (ctx.store.db.prepare('SELECT rowid AS n FROM journal_entry WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, entryId) as { n: number } | undefined)?.n ?? 0;
  const last = atEntryId === null || rows.length === 0 ? rows.at(-1) : rows.filter((r) => booked(r.entry_id) < booked(atEntryId)).at(-1);
  if (last === undefined) {
    return {
      expenseAccountId: bill.expense_account_id,
      costCenterId: bill.cost_center_id,
      taxCode: bill.tax_code,
      netMinor: bill.net_minor,
      taxAmountMinor: bill.tax_amount_minor,
      baseNetMinor: bill.base_net_minor,
      baseTaxMinor: bill.base_tax_minor,
      corrected: false,
    };
  }
  return {
    expenseAccountId: last.new_expense_account_id,
    costCenterId: last.new_cost_center_id,
    taxCode: last.new_tax_code,
    netMinor: last.new_net_minor,
    taxAmountMinor: last.new_tax_minor,
    baseNetMinor: last.new_base_net_minor,
    baseTaxMinor: last.new_base_tax_minor,
    corrected: true,
  };
}

/**
 * D285 wo-vendor-credit, wo-skonto (F2, F3, 17.12.2026): the bill's cost-centre key, read off what it BOOKED (its
 * posting and every correction since, so a reclassified bill answers its current cost centres): the net of its COST
 * legs per cost centre (`billCostLegs`; never the counters, so a Garantierückbehalt does not weigh in). A correction
 * of the bill (a credit note naming it, its Skonto) reduces each cost centre by the same key. Only positive weights
 * count; a bill whose cost sits on no cost centre answers one part without one. A bill with no booking (a migrated
 * one) answers an empty key.
 */
export function billCostCentreKey(ctx: WorkspaceContext, bill: VendorBillRow): SpreadPart[] {
  const byCc = new Map<string | null, { code: string | null; weight: number }>();
  for (const leg of costLegRows(ctx, bill)) byCc.set(leg.costCenter, { code: leg.costCentreCode, weight: (byCc.get(leg.costCenter)?.weight ?? 0) + leg.net });
  // Summed per cost centre first (a discount reduces its own cost centre), then only positive weights count. In the
  // order of the cost centres' codes (`tieOrder.ts`): the spread gives the rest Rappen to the first of equal shares.
  return [...byCc]
    .filter(([, part]) => part.weight > 0)
    .sort(([, a], [, b]) => compareTie({ costCentreCode: a.code }, { costCentreCode: b.code }))
    .map(([costCenterId, part]) => ({ costCenterId, weight: part.weight }));
}

/**
 * The bill's COST legs over its posting and its reclassifications, per (account, cost centre), in the bill's currency.
 * A cost leg is a group on one of the bill's COST ACCOUNTS: its head account, its line accounts and every account a
 * reclassification moved it to (never 2000 or a VAT account). Picked by account, not by sign (re-check NB2), so a
 * discount line is a cost leg and moves with the rest, and a Garantierückbehalt (on an account that is none of these,
 * non-author check B1) never is. Groups that net to zero are dropped. §H-TENANT on the entry, the account and the lines.
 */
export function billCostLegs(ctx: WorkspaceContext, bill: VendorBillRow): { account: string; costCenter: string | null; net: number; baseNet: number }[] {
  return costLegRows(ctx, bill).map((r) => ({ account: r.account, costCenter: r.costCenter, net: r.net, baseNet: r.baseNet }));
}

/** `billCostLegs` with each leg's cost centre code, in the order of account number and cost centre code (`tieOrder.ts`). */
function costLegRows(ctx: WorkspaceContext, bill: VendorBillRow): { account: string; costCenter: string | null; costCentreCode: string | null; net: number; baseNet: number }[] {
  if (bill.entry_id === null) return [];
  const corrections = correctionsOf(ctx, bill.id);
  const entryIds = [bill.entry_id, ...corrections.map((r) => r.entry_id)];
  const costAccounts = new Set<string>([
    bill.expense_account_id,
    ...(ctx.store.db.prepare('SELECT DISTINCT account_id AS a FROM vendor_bill_line WHERE workspace_id = ? AND vendor_bill_id = ?').all(ctx.workspaceId, bill.id) as { a: string }[]).map((r) => r.a),
    ...corrections.filter((c) => c.kind === 'reclass').map((c) => c.new_expense_account_id),
  ]);
  const rows = ctx.store.db
    .prepare(
      `SELECT l.account_id AS account, l.cost_center_id AS cc, c.code AS code, SUM(l.debit_minor - l.credit_minor) AS net,
              SUM(l.base_debit_minor - l.base_credit_minor) AS baseNet
         FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id AND e.workspace_id = ?
         JOIN account a ON a.id = l.account_id AND a.workspace_id = e.workspace_id
         LEFT JOIN cost_center c ON c.id = l.cost_center_id AND c.workspace_id = e.workspace_id
        WHERE l.entry_id IN (${entryIds.map(() => '?').join(', ')})
          AND a.number NOT IN (?, ?, ?, '2200')
        GROUP BY l.account_id, l.cost_center_id
        ORDER BY ${tieOrderSql({ number: 'a.number', costCentreCode: 'c.code' })}`,
    )
    .all(ctx.workspaceId, ...entryIds, PAYABLE_ACCOUNT, ROLE_ACCOUNT_NUMBER.inputVat, ROLE_ACCOUNT_NUMBER.inputVatInvestment) as { account: string; cc: string | null; code: string | null; net: number; baseNet: number }[];
  return rows.filter((r) => r.net !== 0 && costAccounts.has(r.account)).map((r) => ({ account: r.account, costCenter: r.cc, costCentreCode: r.code, net: r.net, baseNet: r.baseNet }));
}

/** Every tax code the bill has carried: on its own row (a migrated bill has no entry) and on what it and its corrections booked. */
export function billTaxCodes(ctx: WorkspaceContext, bill: VendorBillRow): Set<string> {
  const codes = new Set<string>(bill.tax_code === null ? [] : [bill.tax_code]);
  if (bill.entry_id === null) return codes;
  const entryIds = [bill.entry_id, ...correctionsOf(ctx, bill.id).map((r) => r.entry_id)];
  const rows = ctx.store.db
    .prepare(
      `SELECT DISTINCT l.tax_code AS code FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
        WHERE e.workspace_id = ? AND l.tax_code IS NOT NULL AND l.entry_id IN (${entryIds.map(() => '?').join(', ')})`,
    )
    .all(ctx.workspaceId, ...entryIds) as { code: string }[];
  for (const r of rows) codes.add(r.code);
  return codes;
}

/** The entries a void must reverse beside the posting: every correction's entry, newest first. */
export function correctionEntryIds(ctx: WorkspaceContext, vendorBillId: string): string[] {
  return correctionsOf(ctx, vendorBillId).map((r) => r.entry_id).reverse();
}

interface FootprintRow {
  account: string;
  costCenter: string | null;
  taxCode: string | null;
  /** Signed, in the bill's currency: debit positive. */
  netMinor: number;
  /** The same in the currency of the books, as booked. */
  baseMinor: number;
  /** Signed tax amount on a tagged line, in the bill's currency. */
  taxMinor: number;
  supplyDate: string | null;
}

export function payableAccountId(ctx: WorkspaceContext): string | null {
  const row = ctx.store.db
    .prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?')
    .get(ctx.workspaceId, PAYABLE_ACCOUNT) as { id: string } | undefined;
  return row?.id ?? null;
}

/** The bill's non-2000 footprint over its posting and its corrections, in the bill's currency. */
function footprint(ctx: WorkspaceContext, bill: VendorBillRow, payableId: string): FootprintRow[] {
  const entryIds = [bill.entry_id as string, ...correctionsOf(ctx, bill.id).map((r) => r.entry_id)];
  const rows = ctx.store.db
    .prepare(
      `SELECT l.account_id AS account, l.cost_center_id AS cc, l.tax_code AS code, l.supply_date AS sd,
              SUM(l.debit_minor - l.credit_minor) AS net, SUM(l.base_debit_minor - l.base_credit_minor) AS base,
              SUM(COALESCE(l.tax_amount_minor, 0)) AS tax
         FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
        WHERE e.workspace_id = ? AND l.entry_id IN (${entryIds.map(() => '?').join(', ')}) AND l.account_id <> ?
        GROUP BY l.account_id, l.cost_center_id, l.tax_code, l.supply_date`,
    )
    .all(ctx.workspaceId, ...entryIds, payableId) as {
    account: string;
    cc: string | null;
    code: string | null;
    sd: string | null;
    net: number;
    base: number;
    tax: number;
  }[];
  return rows
    .filter((r) => r.net !== 0)
    .map((r) => ({ account: r.account, costCenter: r.cc, taxCode: r.code, netMinor: r.net, baseMinor: r.base, taxMinor: r.tax, supplyDate: r.sd }));
}

function reversedLines(rows: readonly FootprintRow[]): LineInput[] {
  return rows.map((r) => {
    const amount = Math.abs(r.netMinor);
    const line: LineInput = r.netMinor > 0 ? { account: r.account, credit: amount } : { account: r.account, debit: amount };
    if (r.costCenter !== null) line.costCenter = r.costCenter;
    if (r.taxCode !== null) {
      line.taxCode = r.taxCode;
      // What was booked is taken back as booked: a stated VAT (D340 point 3), or several lines each rounded, is not the
      // rate on the sum. The gate still caps the difference and holds the booked 1170/1171 to it.
      line.taxAmount = Math.abs(r.taxMinor);
      line[STATED_TAX] = true;
      if (r.supplyDate !== null) line.supplyDate = r.supplyDate;
      markDocumentCode(carryTaxCode(line)); // erf-V10, V11: taken back as booked, a discount's debit too, so no new choice
    }
    return line;
  });
}

type CostLeg = ReturnType<typeof billCostLegs>[number];

/** The untagged moves that give every cost leg but `home` its share of the corrected cost, booked on `home` first. */
function sharedCost(legs: readonly CostLeg[], home: CostLeg | undefined, booked: readonly { account: string; debit?: number; credit?: number; taxCode?: string }[]): LineInput[] {
  if (home === undefined || legs.length < 2) return [];
  const costMinor = booked.filter((l) => l.account === home.account).reduce((n, l) => n + (l.debit ?? 0) - (l.credit ?? 0), 0);
  const shares = shareByKey(costMinor, legs.map((l) => l.net));
  const side = (account: string, costCenter: string | null, minor: number): LineInput => ({
    account,
    ...(minor > 0 ? { debit: minor } : { credit: -minor }),
    ...(costCenter !== null ? { costCenter } : {}),
  });
  return legs.flatMap((l, i) => {
    const share = shares[i] as number;
    return l === home || share === 0 ? [] : [side(l.account, l.costCenter, share), side(home.account, home.costCenter, -share)];
  });
}

/** The rate a correction of this bill converts at (its own), or null when the bill is in the currency of the books. */
function foreignRateOf(ctx: WorkspaceContext, bill: VendorBillRow): bigint | null {
  if (bill.fx_rate === null || !statesConversionBasis({ currency: bill.currency, baseCurrency: baseCurrencyOf(ctx) })) return null;
  return parseRate(bill.fx_rate);
}

/**
 * State what each line of a correction is worth in the currency of the books: `taken`, the amounts the bill has booked,
 * signed. All lines or none, and only where every amount has the side of its line; otherwise the entry converts as it did.
 */
function stateBases(lines: LineInput[], taken: readonly number[]): void {
  if (!lines.every((l, i) => (l.debit !== undefined ? 1 : -1) * (taken[i] as number) >= 0)) return;
  lines.forEach((l, i) => stateBookedBase(l, Math.abs(taken[i] as number)));
}

function baseMovement(ctx: WorkspaceContext, entryIds: readonly string[], accountNumbers: readonly string[]): number {
  if (entryIds.length === 0) return 0;
  const row = ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) AS net
         FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id JOIN account a ON a.id = l.account_id
        WHERE e.workspace_id = ? AND a.workspace_id = e.workspace_id
          AND l.entry_id IN (${entryIds.map(() => '?').join(', ')}) AND a.number IN (${accountNumbers.map(() => '?').join(', ')})`,
    )
    .get(ctx.workspaceId, ...entryIds, ...accountNumbers) as { net: number };
  return row.net;
}

class CorrectionAbort extends Error {
  constructor(readonly result: Result) {
    super('vendor_bill_correction_abort');
  }
}

function guarded(body: () => Result): Result {
  try {
    return body();
  } catch (e) {
    if (e instanceof CorrectionAbort) return e.result;
    throw e;
  }
}

/**
 * The shared preconditions: a posted, native, live bill with its posting entry. `allowLines` (D285 ko-bill): the
 * reclassification moves every line and split whatever their codes; the VAT correction needs one code on all of them.
 */
function correctableBill(ctx: WorkspaceContext, vendorBillId: string, allowLines = false): VendorBillRow | Result {
  const bill = readVendorBillRow(ctx, vendorBillId);
  if (bill === undefined) return err('not_found', { vendorBillId });
  if (bill.status === 'void') return err('already_void', { vendorBillId: bill.id });
  if (bill.status !== 'posted') {
    return err('not_posted', { vendorBillId: bill.id, hint: 'a draft is changed with update_vendor_bill_draft' });
  }
  // A47 (H3): what an Anzahlungsrechnung booked lies under its uses, so it is undone and entered again, never moved.
  const marked = markedBillUncorrectable(ctx, bill.id);
  if (marked !== null) return marked;
  // D237 (kr-line-retention): a released retention carries no cost or VAT to correct, and a bill withholding one
  // splits its payable across two accounts, which a footprint correction does not model yet (an open point).
  const retention = ctx.store.db
    .prepare(
      `SELECT (SELECT COUNT(*) FROM bill_retention_release WHERE workspace_id = ? AND release_bill_id = ?) AS released,
              (SELECT COUNT(*) FROM bill_retention WHERE workspace_id = ? AND vendor_bill_id = ?) AS withholds`,
    )
    .get(ctx.workspaceId, bill.id, ctx.workspaceId, bill.id) as { released: number; withholds: number };
  if (retention.released > 0) return err('unsupported', { vendorBillId: bill.id, reason: 'retention_release', hint: 'a released retention is undone by voiding it' });
  if (retention.withholds > 0) return err('unsupported', { vendorBillId: bill.id, reason: 'bill_with_retention', hint: 'a bill with a retention is corrected by a void and a new bill' });
  // A45: a bill whose lines share ONE code takes another one as a whole (ERP error 18); which line a correction of a bill
  // on several codes means is not said, so it is refused.
  const lineCount = ctx.store.db.prepare('SELECT COUNT(*) AS n FROM vendor_bill_line WHERE workspace_id = ? AND vendor_bill_id = ?').get(ctx.workspaceId, bill.id) as { n: number };
  if (lineCount.n > 1 && !allowLines && effectiveBillCoding(ctx, bill).taxCode === 'mixed') {
    return err('unsupported', { vendorBillId: bill.id, reason: 'bill_with_lines', hint: 'a bill whose lines carry several VAT codes is corrected by a void and a new bill (correct_vendor_bill, where it is switched on)' });
  }
  if (bill.origin === 'migrated' || bill.entry_id === null) {
    return err('migrated_no_entry', {
      vendorBillId: bill.id,
      hint: 'a carried-forward bill posted nothing in TILL, so there is no booking to correct; its opening line is A04\'s',
    });
  }
  return bill;
}

function readAccountRow(ctx: WorkspaceContext, id: string): { id: string; number: string; archived: number; type: string } | undefined {
  return ctx.store.db
    .prepare('SELECT id, number, archived, type FROM account WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, id) as { id: string; number: string; archived: number; type: string } | undefined;
}

function postCorrection(
  ctx: WorkspaceContext,
  bill: VendorBillRow,
  date: string,
  description: string,
  lines: LineInput[],
  idempotencyKey: string = `vendor-bill-correction-${bill.id}-${ctx.ids.next('vbc')}`,
): { entryId: string } {
  const base = baseCurrencyOf(ctx);
  const foreign = statesConversionBasis({ currency: bill.currency, baseCurrency: base }) && bill.fx_rate !== null;
  const posted = postEvent(ctx, 'vendor bill corrected', {
    date,
    source: PURCHASE_SOURCE,
    ...(bill.vendor_reference !== null ? { ref: bill.vendor_reference } : {}),
    description,
    idempotencyKey,
    lines,
    // The correction converts at the bill's OWN stored rate, so the Kreditoren side it never touches and the
    // legs it moves are valued alike (A17 §4: the bill date's rate is the bill's).
    ...(foreign ? { currency: bill.currency, fxRate: bill.fx_rate as string } : {}),
  });
  if (!posted.ok) throw new CorrectionAbort(posted);
  return { entryId: posted.entryId };
}

function insertCorrection(
  ctx: WorkspaceContext,
  bill: VendorBillRow,
  kind: 'reclass' | 'vat',
  entryId: string,
  before: EffectiveBillCoding,
  after: Omit<EffectiveBillCoding, 'corrected'>,
  reason: string | null,
): string {
  const id = ctx.ids.next('vbcor');
  ctx.store.db
    .prepare(
      `INSERT INTO vendor_bill_correction
        (id, workspace_id, vendor_bill_id, kind, entry_id, old_expense_account_id, new_expense_account_id,
         old_cost_center_id, new_cost_center_id, old_tax_code, new_tax_code, new_net_minor, new_tax_minor,
         new_base_net_minor, new_base_tax_minor, reason, actor, at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      ctx.workspaceId,
      bill.id,
      kind,
      entryId,
      before.expenseAccountId,
      after.expenseAccountId,
      before.costCenterId,
      after.costCenterId,
      before.taxCode,
      after.taxCode,
      after.netMinor,
      after.taxAmountMinor,
      after.baseNetMinor,
      after.baseTaxMinor,
      reason,
      ctx.actor,
      ctx.clock.now(),
    );
  return id;
}

// --- reclassify --------------------------------------------------------------------------------------------

/** Whether a reclassification to an account of the other Vorsteuer Ziffer corrects the VAT code too (V12). */
export const RECLASS_VAT_BOX_KEY = 'bills.reclass_vat_box';

/**
 * The Vorsteuer Ziffer an account books by its place in the chart: an expense account 4xxx or an asset 12xx (Vorräte)
 * is Material, Waren und Dienstleistungen (Ziffer 400, `M`); an expense account 5xxx or 6xxx or an asset 15xx to 17xx
 * (Anlagevermögen) is Investitionen und übriger Betriebsaufwand (Ziffer 405, `I`). The same rule a receipt reads for a
 * bank line (`receiptInputCode`, A41.8); null for every other account.
 */
function inputFamilyOfAccount(number: string, type: string): 'M' | 'I' | null {
  if (type === 'expense' && /^4\d{3}$/.test(number)) return 'M';
  if (type === 'expense' && /^[56]\d{3}$/.test(number)) return 'I';
  if (type === 'asset' && /^12\d{2}$/.test(number)) return 'M';
  if (type === 'asset' && /^1[5-7]\d{2}$/.test(number)) return 'I';
  return null;
}

/**
 * V12: the bill moves to an account whose Vorsteuer belongs on the other Ziffer. The code proposed is the account's own
 * default (`account_set_tax_default`), else the seeded twin of the bill's code in the account's family (`VST-I` and
 * `VST-M`, with their 2.6 and 3.8 variants). Named only when it is the same deduction on the other Ziffer
 * (`otherBoxOnly`); an own code without a default on the account proposes nothing, because nothing is guessed.
 */
function vatBoxNote(
  ctx: WorkspaceContext,
  bill: VendorBillRow,
  standing: string | null,
  account: { id: string; number: string; type: string },
): { stands: string; standsFormLine: string; proposed: string; proposedFormLine: string } | null {
  if (bill.without_bill === 1) return null;
  const supplyDate = bill.supply_date ?? bill.bill_date;
  const stands = inputBoxOf(ctx, standing, supplyDate);
  if (stands === null || standing === null) return null;
  let proposed = (ctx.store.db.prepare('SELECT vat_code_default AS code FROM account WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, account.id) as { code: string | null } | undefined)?.code ?? null;
  if (proposed === null) {
    const family = inputFamilyOfAccount(account.number, account.type);
    const seeded = /^VST-([MI])(26|38)?$/.exec(standing);
    if (family === null || seeded === null || seeded[1] === family) return null;
    proposed = `VST-${family}${seeded[2] ?? ''}`;
    const active = ctx.store.db.prepare('SELECT 1 AS p FROM tax_code WHERE workspace_id = ? AND code = ? AND active = 1').get(ctx.workspaceId, proposed);
    if (active === undefined) return null;
  }
  if (!otherBoxOnly(ctx, standing, proposed, supplyDate)) return null;
  return { stands: standing, standsFormLine: stands.formLine, proposed, proposedFormLine: (inputBoxOf(ctx, proposed, supplyDate) as { formLine: string }).formLine };
}

/**
 * What a move to `account` means for the Vorsteuer of the bill. A bill of several lines is asked line by line: the lines
 * that move and whose code books the other Ziffer than the new account, though the head stays where it is or the lines
 * carry several codes. They all move to one account, so they all stand on the same Ziffer. `minor`: their Vorsteuer as it
 * stands, a Skonto taken already off it.
 */
function noteOfMove(ctx: WorkspaceContext, bill: VendorBillRow, before: EffectiveBillCoding, account: { id: string; number: string; type: string }): { note: NonNullable<ReturnType<typeof vatBoxNote>>; minor: number } | null {
  const standing = standingVorsteuer(ctx, bill, before.taxAmountMinor);
  if (lineCountOf(ctx, bill.id) <= 1) {
    const note = account.id !== before.expenseAccountId ? vatBoxNote(ctx, bill, before.taxCode, account) : null;
    return note === null ? null : { note, minor: standing };
  }
  const lines = ctx.store.db
    .prepare('SELECT account_id AS account, tax_code AS code, tax_minor AS tax, gross_minor AS gross FROM vendor_bill_line WHERE workspace_id = ? AND vendor_bill_id = ? ORDER BY position')
    .all(ctx.workspaceId, bill.id) as { account: string; code: string; tax: number; gross: number }[];
  // A line sits where the bill booked it until a move of the whole bill took it to one account.
  const legs = new Set(billCostLegs(ctx, bill).map((l) => l.account));
  const recoded = before.taxCode !== bill.tax_code;
  const notes = lines.map((l) => ((legs.has(l.account) ? l.account : before.expenseAccountId) === account.id ? null : vatBoxNote(ctx, bill, recoded ? before.taxCode : l.code, account)));
  const note = notes.find((x) => x !== null);
  if (note == null) return null;
  const shares = shareByKey(standing, lines.map((l) => (recoded ? l.gross : l.tax)));
  return { note, minor: shares.reduce((n, s, i) => (notes[i] === null ? n : n + s), 0) };
}

/** The Vorsteuer Ziffer an account belongs to: the one of its own default code, else by its place in the chart. */
function boxOfAccount(ctx: WorkspaceContext, accountId: string, supplyDate: string): string | null {
  const row = ctx.store.db.prepare('SELECT number, type, vat_code_default AS code FROM account WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, accountId) as { number: string; type: string; code: string | null } | undefined;
  if (row === undefined) return null;
  if (row.code !== null) return inputBoxOf(ctx, row.code, supplyDate)?.formLine ?? null;
  const family = inputFamilyOfAccount(row.number, row.type);
  return family === null ? null : family === 'M' ? '400' : '405';
}

/**
 * Whether the move itself changes the Ziffer the account belongs to. Between two accounts of one Ziffer, a code of the other
 * one was somebody's choice when the bill was booked: it is named, and corrected only when the call says so.
 */
function crossesBox(ctx: WorkspaceContext, bill: VendorBillRow, fromAccountId: string, toAccountId: string): boolean {
  const day = bill.supply_date ?? bill.bill_date;
  return boxOfAccount(ctx, fromAccountId, day) !== boxOfAccount(ctx, toAccountId, day);
}

/** What a move does with the VAT line when nobody says: the company's setting, for a move that changes the Ziffer. */
function boxWithoutAWord(ctx: WorkspaceContext, bill: VendorBillRow, fromAccountId: string, toAccountId: string): 'follow' | 'name' {
  return crossesBox(ctx, bill, fromAccountId, toAccountId) && getSetting<string>(ctx, RECLASS_VAT_BOX_KEY) === 'follow' ? 'follow' : 'name';
}

export interface ReclassifyVendorBillInput {
  vendorBillId: string;
  /** The new expense account; absent keeps the current one. */
  expenseAccountId?: string;
  /** The new cost centre; null clears it; absent keeps the current one. */
  costCenterId?: string | null;
  /** The correction's booking date; default today. A closed period refuses (`period_locked`). */
  date?: string;
  reason?: string;
  /** This one move only: `follow` takes the VAT line along, `name` leaves it. Absent: `bills.reclass_vat_box`. */
  vatBox?: string;
  idempotencyKey: string;
}

/**
 * The VAT step of a reclassification, as `correct_vendor_bill_vat` would take it: the step to run, or the refusal. A bill
 * whose Vorsteuer was typed from the paper (a few Rappen off the rate) would be priced again and get another deduction:
 * then nothing is corrected unasked, and it is named.
 */
function planBoxMove(ctx: WorkspaceContext, vendorBillId: string, proposed: string, date: string | undefined, reason: string | undefined): Result | VatStep {
  const fit = correctableBill(ctx, vendorBillId);
  if ('ok' in fit) return fit;
  const priced = computeLineTax(ctx, { amountMinor: fit.gross_minor, amountIsGross: true, taxCode: proposed, supplyDate: fit.supply_date ?? fit.bill_date });
  // A bill of several lines is refused below for being one, not for the Rappen its lines were rounded by.
  const deltaMinor = priced.ok && lineCountOf(ctx, fit.id) <= 1 ? (priced.taxMinor as number) - effectiveBillCoding(ctx, fit).taxAmountMinor : 0;
  if (deltaMinor !== 0) {
    return err('changes_deduction', { vendorBillId: fit.id, vorsteuerDeltaMinor: deltaMinor, hint: 'the Vorsteuer of this bill was typed from the paper: correct_vendor_bill_vat prices it again at the rate, so call it yourself if that is meant' });
  }
  // The gate behind the entry says it too (`postEntry`); asked here, the question before the booking has the same answer.
  const supplyDate = fit.supply_date ?? fit.bill_date;
  if (outsideVatDuty(ctx, supplyDate)) return vatOutsideDuty(proposed, supplyDate);
  // The step lands on the day it is booked, and only a return under effektiv shows it there.
  const day = date ?? bookToday(ctx);
  if (outsideVatDuty(ctx, day)) return vatOutsideDuty(proposed, day);
  const open = ctx.periods.assertOpen(day, { touchesVat: true });
  if (!open.ok) return open;
  return planVatCorrection(ctx, fit, proposed, date, reason);
}

/** The Vorsteuer of the bill that stands now: its own, less what the Skonto of standing payments took back. */
function standingVorsteuer(ctx: WorkspaceContext, bill: VendorBillRow, taxAmountMinor: number): number {
  const { taken } = ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(a.skonto_vat_minor), 0) AS taken FROM payment_allocation a JOIN payment p ON p.id = a.payment_id AND p.workspace_id = a.workspace_id
        WHERE a.workspace_id = ? AND a.target_kind = 'vendor_bill' AND a.target_id = ? AND a.skonto_minor <> 0 AND p.status = 'posted'`,
    )
    .get(ctx.workspaceId, bill.id) as { taken: number };
  return taxAmountMinor - taken;
}

/** The account a posted bill may move to, or why not: the booking and the question before it ask the same. */
function accountToMoveTo(ctx: WorkspaceContext, ref: string): NonNullable<ReturnType<typeof readAccountRow>> | Err {
  const account = readAccountRow(ctx, ref);
  if (account === undefined || account.archived === 1) {
    return err('needs_account', { field: 'expenseAccountId', reason: account === undefined ? 'unknown' : 'archived' });
  }
  const reserved = [PAYABLE_ACCOUNT, ROLE_ACCOUNT_NUMBER.inputVat, ROLE_ACCOUNT_NUMBER.inputVatInvestment, '2200', '4906'];
  if (reserved.includes(account.number)) {
    return err('needs_account', { field: 'expenseAccountId', reason: 'reserved_account', accountNumber: account.number });
  }
  return account;
}

/**
 * What a move of this bill to `expenseAccountId` means for its VAT line, before anything is booked: null when the line
 * stays right. `follows`: what happens without a word (`bills.reclass_vat_box`); `refusal`: why the line cannot go along.
 * Asked for the day the move is booked (default today); what would refuse the move itself refuses here too.
 */
export function vendorBillReclassVat(ctx: WorkspaceContext, input: { vendorBillId: string; expenseAccountId: string; date?: string }): Result {
  const guard = requireString(input.vendorBillId, 'vendorBillId') ?? requireString(input.expenseAccountId, 'expenseAccountId') ?? optionalDate(input.date, 'date');
  if (guard) return guard;
  const bill = correctableBill(ctx, input.vendorBillId, true);
  if ('ok' in bill) return bill;
  const account = accountToMoveTo(ctx, input.expenseAccountId);
  if ('ok' in account) return account;
  const open = ctx.periods.assertOpen(input.date ?? bookToday(ctx), { touchesVat: false });
  if (!open.ok) return open;
  const before = effectiveBillCoding(ctx, bill);
  const said = noteOfMove(ctx, bill, before, account);
  if (said === null) return ok({ vendorBillId: bill.id, vatCode: null });
  const { note, minor } = said;
  const plan = planBoxMove(ctx, bill.id, note.proposed, input.date, undefined);
  return ok({
    vendorBillId: bill.id,
    vatCode: {
      ...note,
      vorsteuerMinor: minor,
      follows: !('ok' in plan) && boxWithoutAWord(ctx, bill, before.expenseAccountId, account.id) === 'follow',
      setting: RECLASS_VAT_BOX_KEY,
      ...('ok' in plan ? { refusal: plan } : {}),
    },
  });
}

export function reclassifyVendorBill(ctx: WorkspaceContext, input: ReclassifyVendorBillInput): Result {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  const guard =
    requireString(input.vendorBillId, 'vendorBillId') ??
    requireString(input.idempotencyKey, 'idempotencyKey') ??
    optionalDate(input.date, 'date') ??
    optionalText(input.reason, 'reason');
  if (guard) return guard;
  if (input.expenseAccountId !== undefined && (typeof input.expenseAccountId !== 'string' || input.expenseAccountId === '')) {
    return err('invalid_input', { field: 'expenseAccountId' });
  }
  if (input.costCenterId !== undefined && input.costCenterId !== null && (typeof input.costCenterId !== 'string' || input.costCenterId === '')) {
    return err('invalid_input', { field: 'costCenterId' });
  }
  if (input.vatBox !== undefined && input.vatBox !== 'follow' && input.vatBox !== 'name') {
    return err('invalid_input', { field: 'vatBox', allowed: ['follow', 'name'] });
  }
  if ((input as { projectId?: unknown }).projectId !== undefined) {
    return err('invalid_input', {
      field: 'projectId',
      reason: 'a posted bill\'s project is read by project costing off the bill itself; move it with a new bill until the costing seam reads corrections',
    });
  }

  const scopedKey = JSON.stringify(['reclassify_vendor_bill', input.vendorBillId, input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'reclassify_vendor_bill');
  if (replayed !== undefined) return replayed;

  const bill = correctableBill(ctx, input.vendorBillId, true);
  if ('ok' in bill) return bill;
  if (payableAccountId(ctx) === null) return err('needs_account', { role: 'payable', number: PAYABLE_ACCOUNT, reason: 'missing' });

  const before = effectiveBillCoding(ctx, bill);
  const newAccountId = input.expenseAccountId ?? before.expenseAccountId;
  const newCostCenter = input.costCenterId === undefined ? before.costCenterId : input.costCenterId;
  if (input.expenseAccountId === undefined && input.costCenterId === undefined) {
    return err('invalid_input', { reason: 'nothing_to_change', hint: 'name another expense account or cost centre' });
  }
  const account = accountToMoveTo(ctx, newAccountId);
  if ('ok' in account) return account;
  if (newCostCenter !== null) {
    const cc = ctx.store.db
      .prepare('SELECT id FROM cost_center WHERE workspace_id = ? AND id = ?')
      .get(ctx.workspaceId, newCostCenter);
    if (cc === undefined) return err('not_found', { field: 'costCenterId', costCenterId: newCostCenter });
  }

  // D285 ko-bill (F9, 17.12.2026): EVERY cost leg the bill booked (billCostLegs: the debit side outside 2000 and the
  // VAT accounts, so never a Garantierückbehalt) moves, each line and split part, not only the head's. Per (account, cost centre) the net moves
  // as it stands, untagged, so A07 reads no new figure and 1170 does not move. A named account replaces every leg's
  // account; a named cost centre (or null) replaces every leg's cost centre; what is not named stays.
  const grouped = billCostLegs(ctx, bill);
  /** One group moved as it stands: [to, from], or nothing when it already sits there. */
  const foreign = foreignRateOf(ctx, bill) !== null;
  const moved = (g: { account: string; costCenter: string | null; net: number; baseNet?: number; keepAccount?: boolean }): LineInput[] => {
    const toAccount = g.keepAccount === true ? g.account : (input.expenseAccountId ?? g.account);
    const toCc = input.costCenterId === undefined ? g.costCenter : input.costCenterId;
    if (toAccount === g.account && toCc === g.costCenter) return [];
    const abs = Math.abs(g.net);
    const from: LineInput = g.net > 0 ? { account: g.account, credit: abs } : { account: g.account, debit: abs };
    const to: LineInput = g.net > 0 ? { account: toAccount, debit: abs } : { account: toAccount, credit: abs };
    // D285 B2: the leg moved away keeps the cost centre it was booked with (carried); the target is carried only
    // when the cost centre stays, so a newly named one is held to costing.archived_posting and account_switch.
    // NB1: carried with the account it was booked on, so a target account the payload names is still checked.
    if (g.costCenter !== null) carryCostCentre(Object.assign(from, { costCenter: g.costCenter }), g.account);
    if (toCc !== null) {
      to.costCenter = toCc;
      if (toCc === g.costCenter) carryCostCentre(to, g.account);
    }
    movingBases.push(g.baseNet ?? g.net, -(g.baseNet ?? g.net));
    return [to, from];
  };
  const movingLegs: LineInput[] = [];
  const movingBases: number[] = [];
  let amount = 0;
  for (const g of grouped) {
    const lines = moved(g);
    if (lines.length === 0) continue;
    movingLegs.push(...lines);
    amount += g.net;
  }
  // What the leg is worth in the books moves with it: converted again, it could leave 0.01 behind.
  if (foreign) stateBases(movingLegs, movingBases.slice());
  // V12: a Skonto a standing payment took follows the bill, per payment in an entry of its own (see `SKONTO_MOVE`).
  const skonto = billSkontoLegs(ctx, bill);
  const skontoMoves = new Map<string, { lines: LineInput[]; minor: number }>();
  for (const leg of skonto.legs) {
    const lines = moved(leg);
    if (lines.length === 0) continue;
    const of = skontoMoves.get(leg.paymentId) ?? { lines: [], minor: 0 };
    of.lines.push(...lines);
    of.minor += -leg.net;
    skontoMoves.set(leg.paymentId, of);
  }
  if (movingLegs.length === 0 && skontoMoves.size === 0) {
    return err('invalid_input', { reason: 'nothing_to_change', hint: 'name another expense account or cost centre' });
  }
  const date = input.date ?? bookToday(ctx);
  const reason = input.reason?.trim() || null;
  // V12: the new head account books the other Vorsteuer Ziffer than the bill's code.
  const noted = input.expenseAccountId === undefined ? null : noteOfMove(ctx, bill, before, account);
  const boxNote = noted?.note ?? null;
  const standing = boxNote === null ? 'name' : boxWithoutAWord(ctx, bill, before.expenseAccountId, newAccountId);
  const follow = boxNote !== null && (input.vatBox ?? standing) === 'follow';

  return guarded(() =>
    ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'reclassify_vendor_bill', () => {
      // A47 (N4): a set-off that booked on the cost account stays where the cost is. Asked under the lock.
      const heldNow = accountHeldByPrepayment(ctx, bill, grouped.map((g) => g.account));
      if (heldNow !== null) throw new CorrectionAbort(heldNow);
      const abs = Math.abs(amount);
      const name = bill.vendor_reference ?? bill.id;
      const after = { ...before, expenseAccountId: newAccountId, costCenterId: newCostCenter };
      let entryId: string | null = null;
      let correctionId: string | null = null;
      if (movingLegs.length > 0) {
        entryId = postCorrection(ctx, bill, date, `Umbuchung Kreditorenrechnung ${name}${reason !== null ? `: ${reason}` : ''}`, movingLegs).entryId;
        correctionId = insertCorrection(ctx, bill, 'reclass', entryId, before, after, reason);
      }
      const skontoEntryIds: string[] = [];
      let skontoMovedMinor = 0;
      for (const [paymentId, move] of skontoMoves) {
        const posted = postCorrection(ctx, bill, date, `Umbuchung Skonto Kreditorenrechnung ${name}`, move.lines, skontoMoveKey(SKONTO_MOVE, bill.id, paymentId, ctx.ids.next('vbc')));
        // Owned like a correction, coding unchanged: old and new alike. `correctionsOf` leaves it out.
        const standing = movingLegs.length > 0 ? after : before;
        insertCorrection(ctx, bill, 'reclass', posted.entryId, { ...standing, corrected: true }, standing, 'Skonto');
        skontoEntryIds.push(posted.entryId);
        skontoMovedMinor += move.minor;
      }
      ctx.audit.record({ entityKind: 'vendor_bill', entityId: bill.id, action: 'reclassify', actor: ctx.actor, at: ctx.clock.now() });
      // A posted credit note that names the bill reduced the cost on an account the bill has now left. It is a document
      // of its own with its own account, so it is named and stays (its void mirrors its own entry).
      const leftAccounts = [...new Set(grouped.filter((g) => (input.expenseAccountId ?? g.account) !== g.account).map((g) => g.account))];
      const creditsLeft = leftAccounts.length === 0 ? [] : (ctx.store.db
        .prepare(
          `SELECT DISTINCT c.id FROM vendor_credit c JOIN journal_line l ON l.entry_id = c.entry_id
            WHERE c.workspace_id = ? AND c.corrects_bill_id = ? AND c.status = 'posted'
              AND l.account_id IN (${leftAccounts.map(() => '?').join(', ')}) ORDER BY c.id`,
        )
        .all(ctx.workspaceId, bill.id, ...leftAccounts) as { id: string }[]).map((c) => c.id);
      let vatCode: Record<string, unknown> | undefined;
      if (boxNote !== null) {
        // D287: one move that goes another way than it would without a word is on record as that.
        if (input.vatBox !== undefined && input.vatBox !== standing) {
          ctx.audit.record({ entityKind: 'vendor_bill', entityId: bill.id, action: 'reclass_vat_box_once', actor: ctx.actor, at: ctx.clock.now() });
        }
        // The same step `correct_vendor_bill_vat` takes, with its own refusals: one of them leaves the move standing and
        // is named. So does the ledger refusing one of its entries: the step runs in a transaction of its own inside this
        // one, so nothing of it stays.
        // The code of a bill of several lines cannot change its Ziffer in place: that is said whatever the setting.
        const several = lineCountOf(ctx, bill.id) > 1;
        const step = follow || several ? planBoxMove(ctx, bill.id, boxNote.proposed, date, reason ?? undefined) : null;
        const plan = step === null || 'ok' in step ? step : follow ? guarded(() => ctx.store.tx(() => bookVatStep(ctx, step))) : null;
        const said = { ...boxNote, vorsteuerMinor: noted?.minor, setting: RECLASS_VAT_BOX_KEY, by: input.vatBox === undefined ? 'setting' : 'call' };
        if (plan?.ok === true) {
          const done = plan as unknown as { entryId: string; correctionId: string; skontoEntryIds: string[] };
          vatCode = { ...said, followed: true, entryId: done.entryId, correctionId: done.correctionId, skontoEntryIds: done.skontoEntryIds };
        } else {
          vatCode = { ...said, followed: false, ...(several ? {} : { verb: 'correct_vendor_bill_vat' }), ...(plan !== null ? { refusal: plan } : {}) };
        }
      }
      return ok({
        vendorBillId: bill.id,
        correctionId,
        entryId: entryId ?? (skontoEntryIds[0] as string),
        // V12: the bill's code books the other Vorsteuer Ziffer than its new account; `followed` says whether it was corrected.
        ...(vatCode !== undefined ? { vatCode } : {}),
        movedMinor: abs,
        // V12: the Skonto that standing payments took and that moved with the bill, and what could not be told apart.
        skontoMovedMinor,
        skontoEntryIds,
        ...(skonto.left.length > 0 ? { skontoLeft: skonto.left } : {}),
        ...(creditsLeft.length > 0 ? { creditNotesLeft: creditsLeft } : {}),
        currency: bill.currency,
        before: { expenseAccountId: before.expenseAccountId, costCenterId: before.costCenterId },
        after: { expenseAccountId: newAccountId, costCenterId: newCostCenter },
        vendorBill: vendorBillEcho(ctx, bill.id),
      });
    }),
  );
}

// --- the VAT code ------------------------------------------------------------------------------------------

export interface CorrectVendorBillVatInput {
  vendorBillId: string;
  /** The right code: an input-side code, or `none` for "keine MWST". */
  taxCode: string;
  date?: string;
  reason?: string;
  idempotencyKey: string;
}

/**
 * A correction that moves 1170 or 1171 on a day under Saldosteuersatz: no return of that day shows input tax, so the figure
 * would stand nowhere and the next settlement would stop at it (`saldo_input_vat_booked`).
 */
function withoutInputTaxOn(ctx: WorkspaceContext, vendorBillId: string, day: string): Err | null {
  const { method } = methodOn(ctx, day);
  if (method === 'effektiv' || method === 'none') return null;
  return err('vat_method_without_input_tax', {
    vendorBillId,
    method,
    day,
    hint: 'on this day the company settles its VAT at net tax rates, so its return shows no input tax and the line stays as it is: to correct it, book on a day under the effective method (date) that is still open; where there is none, void the bill and record it again',
  });
}

/** In how many places (account and cost centre) the bill's lines put its cost; a line split over several counts as more than one. */
function partsOf(ctx: WorkspaceContext, vendorBillId: string): number {
  const row = ctx.store.db
    .prepare('SELECT COUNT(DISTINCT account_id || CHAR(0) || COALESCE(cost_center_id, CHAR(0))) + COUNT(splits_json) AS n FROM vendor_bill_line WHERE workspace_id = ? AND vendor_bill_id = ?')
    .get(ctx.workspaceId, vendorBillId) as { n: number };
  return row.n;
}

function lineCountOf(ctx: WorkspaceContext, vendorBillId: string): number {
  return (ctx.store.db.prepare('SELECT COUNT(*) AS n FROM vendor_bill_line WHERE workspace_id = ? AND vendor_bill_id = ?').get(ctx.workspaceId, vendorBillId) as { n: number }).n;
}

function kindOf(ctx: WorkspaceContext, taxCode: string, supplyDate: string): string | null {
  const r = computeLineTax(ctx, { amountMinor: 100, amountIsGross: false, taxCode, supplyDate });
  return r.ok ? (r.kind as string) : null;
}

/** Whether the change moves Vorsteuer between 1170 (Ziffer 400) and 1171 (Ziffer 405). */
function movesBetweenVatAccounts(ctx: WorkspaceContext, from: string | null, to: string | null, supplyDate: string): boolean {
  const investment = (code: string | null): boolean | null => {
    if (code === null || code === 'none') return null;
    const r = computeLineTax(ctx, { amountMinor: 100, amountIsGross: false, taxCode: code, supplyDate });
    return r.ok && r.deductible === true ? r.formLine === '405' : null;
  };
  const [a, b] = [investment(from), investment(to)];
  return a !== null && b !== null && a !== b;
}

/** What a code books on the Vorsteuer side for a supply of `supplyDate`: its Ziffer and the tax on 1'000.00, or null when it deducts nothing. */
function inputBoxOf(ctx: WorkspaceContext, code: string | null, supplyDate: string): { formLine: string; taxMinor: number } | null {
  if (code === null || code === 'none' || code === 'mixed') return null;
  const r = computeLineTax(ctx, { amountMinor: 100_000, amountIsGross: false, taxCode: code, supplyDate });
  if (!r.ok || r.kind !== 'input' || r.deductible !== true) return null;
  const formLine = r.formLine as string | null;
  return formLine === '400' || formLine === '405' ? { formLine, taxMinor: r.taxMinor as number } : null;
}

/** V12: `to` is `from` on the other Vorsteuer Ziffer and nothing else: both deduct, at the same rate, 400 against 405. */
function otherBoxOnly(ctx: WorkspaceContext, from: string | null, to: string | null, supplyDate: string): boolean {
  const [a, b] = [inputBoxOf(ctx, from, supplyDate), inputBoxOf(ctx, to, supplyDate)];
  return a !== null && b !== null && a.formLine !== b.formLine && a.taxMinor === b.taxMinor;
}

/** The Vorsteuer account a code books: 1171 for Ziffer 405, 1170 for 400. Null when the account is missing. §H-TENANT. */
function vatAccountOf(ctx: WorkspaceContext, code: string, supplyDate: string): string | null {
  const box = inputBoxOf(ctx, code, supplyDate);
  if (box === null) return null;
  const number = box.formLine === '405' ? ROLE_ACCOUNT_NUMBER.inputVatInvestment : ROLE_ACCOUNT_NUMBER.inputVat;
  return (ctx.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(ctx.workspaceId, number) as { id: string } | undefined)?.id ?? null;
}

/**
 * V12: the Skonto of the bill's standing payments that a change of the code can take along: only from Ziffer 405 to 400
 * or back at the same rate (`otherBoxOnly`), in the currency of the books. Null: this change cannot carry a Skonto, so
 * a Skonto taken still refuses it (`oldCodeInUse`). Per payment the net and the Vorsteuer as the payment booked them.
 */
function skontoToCarry(ctx: WorkspaceContext, bill: VendorBillRow, from: string | null, to: string | null, supplyDate: string): { paymentId: string; netMinor: number; taxMinor: number }[] | null {
  if (!otherBoxOnly(ctx, from, to, supplyDate) || bill.currency !== baseCurrencyOf(ctx)) return null;
  return ctx.store.db
    .prepare(
      `SELECT p.id AS paymentId, SUM(a.skonto_minor) AS netMinor, SUM(a.skonto_vat_minor) AS taxMinor
         FROM payment_allocation a JOIN payment p ON p.id = a.payment_id AND p.workspace_id = a.workspace_id
        WHERE a.workspace_id = ? AND a.target_kind = 'vendor_bill' AND a.target_id = ? AND a.skonto_minor <> 0 AND p.status = 'posted'
        GROUP BY p.id ORDER BY MIN(a.rowid)`,
    )
    .all(ctx.workspaceId, bill.id) as { paymentId: string; netMinor: number; taxMinor: number }[];
}

/**
 * A Skonto already taken or planned, or a credit note (a draft too: it is posted at its own code), corrected the Vorsteuer of this bill at the old code, in an
 * entry of its own. Another code for the bill alone would leave that part behind on 1170 and in the return (critic on
 * 1fa94138f, F3), so that booking goes first.
 */
function oldCodeInUse(ctx: WorkspaceContext, vendorBillId: string, skontoCarried = false): Result | null {
  const payment = skontoCarried ? undefined : (ctx.store.db
    .prepare(
      `SELECT p.id FROM payment_allocation a JOIN payment p ON p.id = a.payment_id AND p.workspace_id = a.workspace_id
        WHERE a.workspace_id = ? AND a.target_kind = 'vendor_bill' AND a.target_id = ? AND a.skonto_minor <> 0 AND p.status = 'posted' LIMIT 1`,
    )
    .get(ctx.workspaceId, vendorBillId) as { id: string } | undefined);
  if (payment !== undefined) {
    return err('old_code_in_use', { vendorBillId, paymentId: payment.id, hint: 'the Skonto of this payment corrected the Vorsteuer at the old code: reverse the payment, correct the code, then record the payment again' });
  }
  // A run that already plans a Skonto pays the amount priced at the old code: another one could not be booked any more.
  const run = ctx.store.db
    .prepare(
      `SELECT pb.id FROM payment_batch_item i JOIN payment_batch pb ON pb.id = i.batch_id AND pb.workspace_id = i.workspace_id
        WHERE i.workspace_id = ? AND i.vendor_bill_id = ? AND i.skonto_minor > 0 AND i.posted_payment_id IS NULL AND pb.status IN ('draft', 'generated') LIMIT 1`,
    )
    .get(ctx.workspaceId, vendorBillId) as { id: string } | undefined;
  if (run !== undefined) {
    return err('old_code_in_use', { vendorBillId, batchId: run.id, hint: 'this payment run takes a Skonto priced at the old code: take the bill out of the run, correct the code, then add it again' });
  }
  const credit = ctx.store.db
    .prepare("SELECT id FROM vendor_credit WHERE workspace_id = ? AND corrects_bill_id = ? AND status IN ('draft', 'posted') LIMIT 1")
    .get(ctx.workspaceId, vendorBillId) as { id: string } | undefined;
  if (credit === undefined) return null;
  return err('old_code_in_use', { vendorBillId, vendorCreditId: credit.id, hint: 'this credit note corrected the Vorsteuer at the old code: void it, correct the code, then record the credit note again' });
}

export function correctVendorBillVat(ctx: WorkspaceContext, input: CorrectVendorBillVatInput): Result {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  const guard =
    requireString(input.vendorBillId, 'vendorBillId') ??
    requireString(input.taxCode, 'taxCode') ??
    requireString(input.idempotencyKey, 'idempotencyKey') ??
    optionalDate(input.date, 'date') ??
    optionalText(input.reason, 'reason');
  if (guard) return guard;

  const scopedKey = JSON.stringify(['correct_vendor_bill_vat', input.vendorBillId, input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'correct_vendor_bill_vat');
  if (replayed !== undefined) return replayed;

  const bill = correctableBill(ctx, input.vendorBillId);
  if ('ok' in bill) return bill;
  const plan = planVatCorrection(ctx, bill, input.taxCode, input.date, input.reason);
  if ('ok' in plan) return plan;
  return guarded(() => ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'correct_vendor_bill_vat', () => bookVatStep(ctx, plan)));
}

/** A VAT correction that passed every check, as `bookVatStep` books it. */
interface VatStep {
  bill: VendorBillRow;
  before: EffectiveBillCoding;
  newCode: string;
  priced: string | null;
  supplyDate: string;
  carried: ReturnType<typeof skontoToCarry>;
  payableId: string;
  costLegs: ReturnType<typeof billCostLegs>;
  /** The cost leg that carries most: the VAT is priced on it. */
  home: ReturnType<typeof billCostLegs>[number] | undefined;
  homeAccount: string;
  homeCostCenter: string | null;
  newLines: ReturnType<typeof buildVatLines>;
  computed: { netMinor: number; taxMinor: number };
  date: string;
  reason: string | null;
}

/**
 * Everything `correct_vendor_bill_vat` checks and computes, as figures: nothing here books, so the question before a move
 * (`vendorBillReclassVat`) asks it too. A refusal comes back as it is.
 */
function planVatCorrection(ctx: WorkspaceContext, bill: VendorBillRow, taxCode: string, dateInput: string | undefined, reasonInput: string | undefined): Result | VatStep {
  // D342 (bills-nobill): no bill, so no Vorsteuer to claim and no code to correct.
  if (bill.without_bill === 1) return err('unsupported', { vendorBillId: bill.id, reason: 'without_bill', hint: 'a payment without a bill carries no VAT code: Vorsteuer needs a bill. Void it and record the bill' });
  const before = effectiveBillCoding(ctx, bill);
  const newCode = taxCode === 'none' ? 'none' : taxCode;
  const supplyDate = bill.supply_date ?? bill.bill_date;
  const priced = newCode === 'none' ? null : newCode;
  // V12: from Ziffer 405 to 400 or back at the same rate, the Skonto a payment took goes with the code (below), so the
  // payment need not be reversed first. Every other change of the code still asks for that.
  const carried = skontoToCarry(ctx, bill, before.taxCode, priced, supplyDate);
  const inUse = oldCodeInUse(ctx, bill.id, carried !== null);
  if (inUse !== null) return inUse;
  const payableId = payableAccountId(ctx);
  if (payableId === null) return err('needs_account', { role: 'payable', number: PAYABLE_ACCOUNT, reason: 'missing' });

  if ((before.taxCode ?? 'none') === newCode) {
    return err('invalid_input', { field: 'taxCode', reason: 'nothing_to_change', taxCode: newCode });
  }
  // Asked before anything is booked too, so a reclassification that follows the code names it and still moves the cost.
  const held = vatHeldByPrepayment(ctx, bill);
  if (held !== null) return held;
  // An Einfuhrsteuer code says the whole amount IS the tax: the bill has no cost, so what each line cost, and where, is
  // nowhere in the books. With several lines or cost centres that cannot be brought back, so it is not guessed.
  const costLegs = billCostLegs(ctx, bill);
  const parts = Math.max(costLegs.length, partsOf(ctx, bill.id));
  if (parts > 1 && (costLegs.length === 0 || (priced !== null && kindOf(ctx, priced, supplyDate) === 'import'))) {
    return err('unsupported', { vendorBillId: bill.id, reason: 'bill_with_lines', hint: 'an Einfuhrsteuer code carries no cost, so the cost of each line would be lost: void the bill and record it again (correct_vendor_bill, where it is switched on)' });
  }
  // Between Ziffer 400 and 405 one entry moves 1170 and 1171 against each other, and the return shares an entry's booked VAT
  // over both together: the ledger would move and the return would not (critics on 1fa94138f and 7865b66ee). Parked for a
  // bill of several lines; one line keeps what it did before.
  if (lineCountOf(ctx, bill.id) > 1 && movesBetweenVatAccounts(ctx, before.taxCode, priced, supplyDate)) {
    return err('unsupported', { vendorBillId: bill.id, reason: 'between_400_and_405', hint: 'goods (Ziffer 400) and investments (Ziffer 405) on a bill of several lines: void the bill and record it again (correct_vendor_bill, where it is switched on)' });
  }
  if (priced !== null) {
    // The same side guard a new bill passes: an output (sales) code on a purchase is refused.
    const resolved = computeLineTax(ctx, { amountMinor: 100, amountIsGross: false, taxCode: priced, supplyDate });
    if (!resolved.ok) return resolved;
    if (!isVendorBillTaxKind(resolved.kind as string)) {
      return err('needs_input_tax_code', { taxCode: priced, kind: resolved.kind, hint: 'a vendor bill takes an input-side code (Vorsteuer, Bezugsteuer, Einfuhrsteuer) or none' });
    }
  }

  // The new legs on the SAME gross the supplier asked for. The VAT is priced ONCE on the whole of it, on the cost leg that
  // carries most; the other accounts and cost centres of the bill get their share of the net by untagged moves (the
  // pattern of `costCentreSpread.ts`), so a bill of several lines keeps where its cost was booked.
  const home = costLegs.reduce<(typeof costLegs)[number] | undefined>((best, l) => (best === undefined || l.net > best.net ? l : best), undefined);
  const homeAccount = home?.account ?? before.expenseAccountId;
  const homeCostCenter = home === undefined ? before.costCenterId : home.costCenter;
  let newLines;
  try {
    newLines = buildVatLines(ctx, {
      counterAccount: payableId,
      revenueOrExpenseAccount: homeAccount,
      amountMinor: bill.gross_minor,
      amountIsGross: true,
      taxCode: priced,
      direction: 'input',
      supplyDate,
      ...(homeCostCenter !== null ? { costCenterId: homeCostCenter } : {}),
    });
  } catch (e) {
    return err('vat_build_failed', { reason: e instanceof Error ? e.message : String(e) });
  }
  const newPayable = newLines.filter((l) => l.account === payableId).reduce((n, l) => n + (l.credit ?? 0) - (l.debit ?? 0), 0);
  if (newPayable !== bill.payable_minor) {
    return err('changes_payable', {
      vendorBillId: bill.id,
      payableMinor: bill.payable_minor,
      wouldBeMinor: newPayable,
      hint: 'this code changes what the supplier is owed (a Bezugsteuer or import code, say), so it is a different bill: void it and capture it again',
    });
  }
  const computed = computeLineTax(ctx, { amountMinor: bill.gross_minor, amountIsGross: true, taxCode: priced, supplyDate });
  if (!computed.ok) return computed;
  const date = dateInput ?? bookToday(ctx);
  const reason = reasonInput?.trim() || null;
  const vatAccounts = ctx.store.db
    .prepare('SELECT id FROM account WHERE workspace_id = ? AND number IN (?, ?)')
    .pluck()
    .all(ctx.workspaceId, ROLE_ACCOUNT_NUMBER.inputVat, ROLE_ACCOUNT_NUMBER.inputVatInvestment);
  const unseen = [...footprint(ctx, bill, payableId), ...newLines].some((l) => vatAccounts.includes(l.account)) ? withoutInputTaxOn(ctx, bill.id, date) : null;
  if (unseen !== null) return unseen;
  return { bill, before, newCode, priced, supplyDate, carried, payableId, costLegs, home, homeAccount, homeCostCenter, newLines, computed: { netMinor: computed.netMinor as number, taxMinor: computed.taxMinor as number }, date, reason };
}

/**
 * Book a planned VAT correction inside the caller's own idempotent transaction: the verb runs it under its key, and a
 * reclassification whose company lets the Ziffer follow the account (`bills.reclass_vat_box`) inside its own. What stands
 * on the bill is read here, under the write lock. Throws `CorrectionAbort` when the ledger refuses the entry.
 */
function bookVatStep(ctx: WorkspaceContext, step: VatStep): Result {
  const { bill, before, newCode, priced, supplyDate, carried, payableId, costLegs, home, homeAccount, homeCostCenter, newLines, computed, date, reason } = step;
  const taken = footprint(ctx, bill, payableId);
  const own = newLines.filter((l) => l.account !== payableId);
  const lines: LineInput[] = [
    ...reversedLines(taken),
    ...own
      .map((l) => {
        const line: LineInput = { account: l.account };
        if (l.debit !== undefined && l.debit > 0) line.debit = l.debit;
        if (l.credit !== undefined && l.credit > 0) line.credit = l.credit;
        if (l.costCenter !== undefined) line.costCenter = l.costCenter;
        if (l.taxCode !== undefined) line.taxCode = l.taxCode;
        if (l.taxAmount !== undefined) line.taxAmount = l.taxAmount;
        if (l.supplyDate !== undefined) line.supplyDate = l.supplyDate;
        return line;
      }),
    ...sharedCost(costLegs, home, newLines),
  ];
  const rate = foreignRateOf(ctx, bill);
  if (rate !== null) {
    // The old legs go out at what they were booked at; the new ones share exactly that, the difference on the largest.
    const out = taken.map((r) => -r.baseMinor);
    const fresh = lines.slice(taken.length, taken.length + own.length);
    const share = allocateBase(fresh.map((l) => l.debit ?? l.credit ?? 0), rate);
    const signed = fresh.map((l, i) => (l.debit !== undefined ? 1 : -1) * (share[i] as number));
    const largest = fresh.reduce((at, l, i) => ((l.debit ?? 0) > (fresh[at]?.debit ?? 0) ? i : at), 0);
    signed[largest] = (signed[largest] as number) - out.reduce((n, b) => n + b, 0) - signed.reduce((n, b) => n + b, 0);
    const spread = lines.slice(taken.length + own.length).map((l) => (l.debit !== undefined ? convertMinor(l.debit, rate) : -convertMinor(l.credit as number, rate)));
    stateBases(lines, [...out, ...signed, ...spread]);
  }
  // D285 B2: every cost centre here is the bill's own (its booked legs, its current coding), carried forward.
  for (const l of lines) if (l.costCenter !== undefined) carryCostCentre(l, l.account);
  const { entryId } = postCorrection(
    ctx,
    bill,
    date,
    `MWST-Korrektur Kreditorenrechnung ${bill.vendor_reference ?? bill.id}: ${before.taxCode ?? 'none'} auf ${newCode}${reason !== null ? `, ${reason}` : ''}`,
    lines,
  );
  // A47 (N4, O1): never while a set-off is measured on this VAT, nor on a day of the past on which one was.
  const heldNow = vatHeldByPrepayment(ctx, bill) ?? claimHeldByPrepayment(ctx, bill, -inputVatOf(ctx, [entryId]), date);
  if (heldNow !== null) throw new CorrectionAbort(heldNow);
  const allEntries = [bill.entry_id as string, ...correctionsOf(ctx, bill.id).map((r) => r.entry_id), entryId];
  const baseTax = baseMovement(ctx, allEntries, [ROLE_ACCOUNT_NUMBER.inputVat, ROLE_ACCOUNT_NUMBER.inputVatInvestment]);
  const baseGross = bill.base_gross_minor ?? bill.gross_minor;
  const after = {
    expenseAccountId: before.expenseAccountId,
    costCenterId: before.costCenterId,
    taxCode: newCode,
    netMinor: computed.netMinor,
    taxAmountMinor: computed.taxMinor,
    baseNetMinor: baseGross - baseTax,
    baseTaxMinor: baseTax,
  };
  const correctionId = insertCorrection(ctx, bill, 'vat', entryId, before, after, reason);
  // V12: the Skonto of each standing payment is taken back at the old code and booked at the new one, with the tax as
  // booked, in an entry of its own per payment (`SKONTO_VAT_MOVE`): reversing that payment takes it back.
  const skontoEntryIds: string[] = [];
  for (const c of carried ?? []) {
    const tagged = (side: 'debit' | 'credit', code: string): LineInput => {
      const line: LineInput = { account: homeAccount, [side]: c.netMinor, taxCode: code, taxAmount: c.taxMinor, supplyDate };
      line[STATED_TAX] = true;
      if (homeCostCenter !== null) carryCostCentre(Object.assign(line, { costCenter: homeCostCenter }), homeAccount);
      return line;
    };
    const moved: LineInput[] = [markDocumentCode(carryTaxCode(tagged('debit', before.taxCode as string))), tagged('credit', priced as string)];
    if (c.taxMinor !== 0) {
      const [fromVat, toVat] = [vatAccountOf(ctx, before.taxCode as string, supplyDate), vatAccountOf(ctx, priced as string, supplyDate)];
      if (fromVat === null || toVat === null) throw new CorrectionAbort(err('needs_account', { role: 'inputVat', reason: 'missing' }));
      moved.push({ account: fromVat, debit: c.taxMinor }, { account: toVat, credit: c.taxMinor });
    }
    const posted = postCorrection(
      ctx,
      bill,
      date,
      `MWST-Korrektur Skonto Kreditorenrechnung ${bill.vendor_reference ?? bill.id}: ${before.taxCode ?? 'none'} auf ${newCode}`,
      moved,
      skontoMoveKey(SKONTO_VAT_MOVE, bill.id, c.paymentId, ctx.ids.next('vbc')),
    );
    insertCorrection(ctx, bill, 'vat', posted.entryId, { ...after, corrected: true }, after, 'Skonto');
    skontoEntryIds.push(posted.entryId);
  }
  ctx.audit.record({ entityKind: 'vendor_bill', entityId: bill.id, action: 'correct_vat', actor: ctx.actor, at: ctx.clock.now() });
  return ok({
    vendorBillId: bill.id,
    correctionId,
    entryId,
    skontoEntryIds,
    before: { taxCode: before.taxCode, netMinor: before.netMinor, taxAmountMinor: before.taxAmountMinor },
    after: { taxCode: newCode, netMinor: after.netMinor, taxAmountMinor: after.taxAmountMinor },
    vorsteuerDeltaMinor: after.taxAmountMinor - before.taxAmountMinor,
    vendorBill: vendorBillEcho(ctx, bill.id),
  });
}

// --- the chronicle -----------------------------------------------------------------------------------------

const HISTORY_LABEL: Record<string, string> = {
  create: 'erfasst',
  post: 'gebucht',
  reverse: 'storniert',
  write_off: 'ausgebucht',
  update_draft: 'Entwurf geändert',
  update_reference: 'Referenz korrigiert',
  change_due_date: 'Fälligkeit geändert',
  set_parts: 'Teilbeträge vereinbart',
  replace: 'ersetzt eine stornierte Rechnung',
  hold: 'gesperrt',
  release: 'freigegeben',
  reclassify: 'umgebucht',
  correct_vat: 'MWST korrigiert',
  reclass_vat_box_once: 'Vorsteuer-Ziffer für diese Umbuchung gewählt',
  cost_read_again: 'Kosten neu aus der Buchung gelesen',
  attach_receipt: 'Beleg angehängt',
  paid_despite_hold: 'trotz Sperre bezahlt',
};

export function getVendorBillHistory(ctx: WorkspaceContext, input: { vendorBillId: string }): Result {
  const guard = requireString(input.vendorBillId, 'vendorBillId');
  if (guard) return guard;
  const bill = readVendorBillRow(ctx, input.vendorBillId);
  if (bill === undefined) return err('not_found', { vendorBillId: input.vendorBillId });

  type Event = { at: string; kind: string; label: string; actor: string | null; detail?: Record<string, unknown> };
  const events: Event[] = [];
  const audit = ctx.store.db
    .prepare("SELECT action, actor, at FROM audit_log WHERE workspace_id = ? AND entity_kind = 'vendor_bill' AND entity_id = ? ORDER BY at, rowid")
    .all(ctx.workspaceId, bill.id) as { action: string; actor: string | null; at: string }[];
  for (const a of audit) events.push({ at: a.at, kind: a.action, label: HISTORY_LABEL[a.action] ?? a.action, actor: a.actor });
  if (!audit.some((a) => a.action === 'create')) {
    events.push({ at: bill.created_at, kind: 'create', label: HISTORY_LABEL.create as string, actor: bill.created_by });
  }
  for (const c of correctionsOf(ctx, bill.id)) {
    const i = events.findIndex((e) => (e.kind === 'reclassify' || e.kind === 'correct_vat') && e.at === c.at && e.detail === undefined);
    const detail =
      c.kind === 'reclass'
        ? { entryId: c.entry_id, fromAccountId: c.old_expense_account_id, toAccountId: c.new_expense_account_id, fromCostCenterId: c.old_cost_center_id, toCostCenterId: c.new_cost_center_id, reason: c.reason }
        : { entryId: c.entry_id, fromTaxCode: c.old_tax_code, toTaxCode: c.new_tax_code, reason: c.reason };
    if (i >= 0) (events[i] as Event).detail = detail;
    else events.push({ at: c.at, kind: c.kind === 'reclass' ? 'reclassify' : 'correct_vat', label: HISTORY_LABEL[c.kind === 'reclass' ? 'reclassify' : 'correct_vat'] as string, actor: c.actor, detail });
  }
  // D172: a payment booked in spite of a hold names who let it through, why, and what the hold said.
  const overrides = ctx.store.db
    .prepare('SELECT payment_id, hold_code, hold_reason, reason, actor, created_at FROM vendor_bill_hold_override WHERE workspace_id = ? AND vendor_bill_id = ? ORDER BY created_at, rowid')
    .all(ctx.workspaceId, bill.id) as { payment_id: string; hold_code: string; hold_reason: string; reason: string; actor: string; created_at: string }[];
  events.filter((e) => e.kind === 'paid_despite_hold').forEach((e, i) => {
    const o = overrides[i];
    if (o !== undefined) e.detail = { paymentId: o.payment_id, hold: o.hold_code, holdReason: o.hold_reason, reason: o.reason };
  });
  const dueRows = dueChangesOf(ctx, bill.id);
  events.filter((e) => e.kind === 'change_due_date').forEach((e, i) => {
    const c = dueRows[i];
    if (c !== undefined) e.detail = { fromDueDate: c.old_due_date, toDueDate: c.new_due_date, reason: c.reason };
  });
  const partRows = partsHistoryOf(ctx, bill.id);
  events.filter((e) => e.kind === 'set_parts').forEach((e, i) => {
    const c = partRows[i];
    if (c !== undefined) e.detail = { parts: c.parts, reason: c.reason };
  });
  const runs = ctx.store.db
    .prepare(
      `SELECT b.id AS batch_id, b.status, i.amount_minor, i.created_at FROM payment_batch_item i
         JOIN payment_batch b ON b.id = i.batch_id AND b.workspace_id = i.workspace_id
        WHERE i.workspace_id = ? AND i.vendor_bill_id = ? ORDER BY i.created_at`,
    )
    .all(ctx.workspaceId, bill.id) as { batch_id: string; status: string; amount_minor: number; created_at: string }[];
  for (const r of runs) {
    events.push({ at: r.created_at, kind: 'in_run', label: 'im Zahlungslauf', actor: null, detail: { batchId: r.batch_id, batchStatus: r.status, amountMinor: r.amount_minor } });
  }
  const paid = ctx.store.db
    .prepare(
      `SELECT p.id, p.status, p.date, a.amount_minor FROM payment_allocation a
         JOIN payment p ON p.id = a.payment_id AND p.workspace_id = a.workspace_id
        WHERE a.workspace_id = ? AND a.target_kind = 'vendor_bill' AND a.target_id = ? ORDER BY p.date`,
    )
    .all(ctx.workspaceId, bill.id) as { id: string; status: string; date: string; amount_minor: number }[];
  for (const p of paid) {
    events.push({ at: p.date, kind: 'paid', label: p.status === 'posted' ? 'bezahlt' : 'Zahlung storniert', actor: null, detail: { paymentId: p.id, amountMinor: p.amount_minor, paymentStatus: p.status } });
  }
  events.sort((x, y) => (x.at < y.at ? -1 : x.at > y.at ? 1 : 0));
  return ok({ vendorBillId: bill.id, status: bill.status, events });
}
