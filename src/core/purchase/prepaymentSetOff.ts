/**
 * A47: an Anzahlung set off against the supplier's bill, by a person or agent (`applySupplierPrepayment`) or by itself when
 * the bill posts (`setOffOnPosting`, `bills.prepayment_apply`).
 *
 * The bill owes the amount less; the Anzahlung leaves the prepayment account. Where the Anzahlung claimed input VAT, the same
 * booking gives it back, because the bill claims it again. Where the bill does not, the caller decides (`inputVat`).
 * A bill that shows only the rest (`billShows: 'rest'`) keeps its open amount and gets the missing cost instead.
 *
 * IN ANOTHER CURRENCY the set-off books at the rate of the BILL, because it takes the bill's francs off 2000; what the
 * prepayment account carried beside that is the realised difference, in an entry of its own (`bills.prepayment_fx_difference`).
 * The rules and their cases: docs/planning/design/supplier-prepayment-paper.md, §3, §5, §6 and §9.
 */
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { optionalDate, requireString } from '../ledger/inputGuards.js';
import type { LineInput } from '../ledger/postEntry.js';
import { postEvent } from '../ledger/postingRules/door.js';
import { liveRunOfBill } from '../payments/batchSettlement.js';
import { targetsStillHold } from '../payments/settlementTargets.js';
import { mergeIdentityRows, resolveContactRef } from '../sales/contact.js';
import { getSetting } from '../settings/settings.js';
import { billCostLegs } from './billCorrections.js';
import { heldSetOffRefusal, holdOfBill, holdStops } from './billHold.js';
import { claimedInputVat, openOf, prepaymentOfBill, readPrepaymentRow, bookedLegs } from './prepaymentBooked.js';
import type { BookedLeg, PrepaymentRow } from './prepaymentBooked.js';
import { vatSurplus } from './prepaymentLegs.js';
import { markerOf } from './prepaymentMarker.js';
import {
  billShare, bookDifference, bookedDayOf, carriedShare, creditedBase, guarded, held, notOpenFor, openUnderLock, payableId, prepaymentEcho, PrepaymentAbort, PURCHASE_SOURCE,
  releaseLines, takesOf, unpaidOf, useDay, writeLegs,
} from './prepaymentPosting.js';
import type { UseOnBill } from './prepaymentPosting.js';
import { readVendorBillRow, vendorBillEcho } from './reads.js';
import type { VendorBillRow } from './reads.js';

const VERB = 'apply_supplier_prepayment';

export interface ApplySupplierPrepaymentInput {
  supplierPrepaymentId: string;
  vendorBillId: string;
  amountMinor: number;
  /** Without it today; with input VAT the bill's own booking day, or the first open day after it. */
  date?: string;
  /** `full` (default): the bill shows the whole amount. `rest`: it shows only what is left after the Anzahlung. */
  billShows?: string;
  /** Asked for (`needs_vat_choice`) where the Anzahlung claimed input VAT that the bill does not: give it back, or keep it. */
  inputVat?: string;
  /** With `billShows: 'rest'` on a bill with several cost accounts: the one that gets the cost. */
  accountId?: string;
  idempotencyKey: string;
}

type VatChoice = 'give_back' | 'keep';
type CostLine = Pick<LineInput, 'account' | 'costCenter'>;

/** Everything a set-off books, worked out before the lock and again under it. */
interface Plan {
  readonly rest: boolean;
  readonly takes: readonly BookedLeg[];
  /** The input VAT of the takes that stays claimed. */
  readonly keptMinor: number;
  readonly givenBackMinor: number;
  /** Of what is given back, what the bill had not claimed: by choice. */
  readonly surplusMinor: number;
  readonly choice: VatChoice | null;
  readonly cost: CostLine | null;
  readonly lines: LineInput[];
  readonly on: UseOnBill;
}

const sum = (values: readonly number[]): number => values.reduce((n, v) => n + v, 0);

export function applySupplierPrepayment(ctx: WorkspaceContext, input: ApplySupplierPrepaymentInput): Result {
  const capable = ctx.capabilities.assert('pay');
  if (!capable.ok) return capable;
  const guard =
    requireString(input.supplierPrepaymentId, 'supplierPrepaymentId') ??
    requireString(input.vendorBillId, 'vendorBillId') ??
    requireString(input.idempotencyKey, 'idempotencyKey') ??
    optionalDate(input.date, 'date');
  if (guard) return guard;
  if (!Number.isSafeInteger(input.amountMinor) || input.amountMinor <= 0) return err('invalid_input', { field: 'amountMinor' });
  if (input.billShows !== undefined && input.billShows !== 'full' && input.billShows !== 'rest') return err('invalid_input', { field: 'billShows', allowed: ['full', 'rest'] });
  if (input.inputVat !== undefined && input.inputVat !== 'give_back' && input.inputVat !== 'keep') return err('invalid_input', { field: 'inputVat', allowed: ['give_back', 'keep'] });
  if (input.accountId !== undefined && input.billShows !== 'rest') return err('invalid_input', { field: 'accountId', reason: 'only with billShows = rest' });
  const scopedKey = JSON.stringify([VERB, input.supplierPrepaymentId, input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, VERB);
  if (replayed !== undefined) return replayed;
  const row = readPrepaymentRow(ctx, input.supplierPrepaymentId);
  if (row === undefined) return err('not_found', { supplierPrepaymentId: input.supplierPrepaymentId });
  const bill = readVendorBillRow(ctx, input.vendorBillId);
  if (bill === undefined) return err('not_found', { vendorBillId: input.vendorBillId });
  const refused = refusalOf(ctx, row, bill, input);
  if (refused !== null) return refused;
  const plan = planOf(ctx, row, bill, input);
  if ('ok' in plan) return plan;
  const day = useDay(ctx, row, plan.on, input.amountMinor, input.date, plan.lines);
  if ('ok' in day) return day;

  return guarded(() =>
    ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, VERB, () => {
      const booked = bookSetOff(ctx, row, bill, input);
      return ok({
        supplierPrepaymentId: row.id,
        applicationId: booked.applicationId,
        entryId: booked.entryId,
        date: booked.date,
        ...booked.said,
        supplierPrepayment: prepaymentEcho(ctx, row.id),
        vendorBill: vendorBillEcho(ctx, bill.id),
      });
    }),
  );
}

/** Whether these two meet at all, and for this amount. Asked before the lock; what can change is asked again under it. */
function refusalOf(ctx: WorkspaceContext, row: PrepaymentRow, bill: VendorBillRow, input: ApplySupplierPrepaymentInput): Result | null {
  const rest = input.billShows === 'rest';
  if (row.status !== 'posted') return err('invalid_input', { field: 'supplierPrepaymentId', reason: 'void' });
  if (bill.status !== 'posted') return err('invalid_input', { field: 'vendorBillId', reason: 'not_posted' });
  const identity = mergeIdentityRows(ctx, resolveContactRef(ctx, row.contact_id)?.id ?? row.contact_id);
  if (!identity.includes(bill.contact_id)) return err('invalid_input', { field: 'vendorBillId', reason: 'another supplier\'s bill' });
  if (bill.currency !== row.currency) return err('invalid_input', { field: 'vendorBillId', reason: 'another currency' });
  if (markerOf(ctx, bill.id) !== undefined && (row.source_bill_id !== null || rest)) {
    return err('invalid_input', {
      field: 'vendorBillId',
      reason: 'an Anzahlungsrechnung',
      supplierPrepaymentId: prepaymentOfBill(ctx, bill.id)?.id ?? null,
      hint: 'only money paid without an invoice (create_supplier_prepayment) is set off against an Anzahlungsrechnung; set this one off against the final bill',
    });
  }
  // D172: a hold stops the set-off too, where the company says so (`bills.hold_stops`).
  const hold = holdStops(ctx) === 'payment_and_set_off' ? holdOfBill(ctx, bill) : null;
  if (hold !== null) return heldSetOffRefusal(hold, bill.id);
  if (!rest) {
    const live = liveRunOfBill(ctx, bill.id);
    if (live !== null) return err('in_payment_run', { vendorBillId: bill.id, batchId: live, hint: 'the run already pays this bill: take it out of the run first' });
    const billOpen = unpaidOf(ctx, bill);
    if (input.amountMinor > billOpen) return err('invalid_input', { field: 'amountMinor', reason: 'above the bill\'s open amount', openMinor: billOpen });
  }
  if (row.fx_rate !== null && bill.base_payable_minor === null) return err('invalid_input', { field: 'vendorBillId', reason: 'the bill carries no francs' });
  return notOpenFor(row, input.amountMinor, openOf(ctx, row));
}

function planOf(ctx: WorkspaceContext, row: PrepaymentRow, bill: VendorBillRow, input: ApplySupplierPrepaymentInput): Plan | Result {
  const takes = takesOf(ctx, row, input.amountMinor);
  if ('ok' in takes) return takes;
  const taxMinor = sum(takes.map((t) => t.taxMinor));
  const rest = input.billShows === 'rest';
  if (rest) return planOfRest(ctx, row, bill, input, takes);

  const payable = payableId(ctx);
  if (typeof payable !== 'string') return payable;
  const claimed = taxMinor === 0 ? 0 : claimedInputVat(ctx, bill);
  const surplus = vatSurplus(takes, claimed);
  if (surplus > 0 && input.inputVat === undefined) {
    return err('needs_vat_choice', {
      field: 'inputVat',
      allowed: ['give_back', 'keep'],
      supplierPrepaymentId: row.id,
      vendorBillId: bill.id,
      currency: row.currency,
      inputVatMinor: taxMinor,
      claimedOnBillMinor: Math.max(0, claimed),
      surplusMinor: surplus,
      hint: 'the Anzahlung claimed more input VAT than this bill claims: give_back takes all of it back; keep leaves the difference claimed and lowers the cost of the bill by it',
    });
  }
  const choice = surplus > 0 ? (input.inputVat as VatChoice) : null;
  const keptMinor = choice === 'keep' ? surplus : 0;
  // The largest cost of the bill takes what the kept input VAT lowers it by, and the difference under `cost`.
  const cost = largestCost(ctx, bill);
  if (keptMinor > 0 && cost === null) return err('invalid_input', { field: 'inputVat', reason: 'the bill has no cost account to lower', vendorBillId: bill.id });
  const lines: LineInput[] = [
    { account: payable, debit: input.amountMinor },
    ...releaseLines(row, takes, keptMinor),
    ...(keptMinor > 0 && cost !== null ? [{ ...cost, credit: keptMinor }] : []),
  ];
  const givenBackMinor = taxMinor - keptMinor;
  const surplusMinor = choice === 'give_back' ? surplus : 0;
  return { rest: false, takes, keptMinor, givenBackMinor, surplusMinor, choice, cost, lines, on: { bill, lowers: true, giveBackMinor: givenBackMinor - surplusMinor, onItsDay: taxMinor > 0 } };
}

/** The bill shows only the rest: the missing cost, against the Anzahlung. Nothing on 2000 and no input VAT. */
function planOfRest(ctx: WorkspaceContext, row: PrepaymentRow, bill: VendorBillRow, input: ApplySupplierPrepaymentInput, takes: readonly BookedLeg[]): Plan | Result {
  const taxMinor = sum(takes.map((t) => t.taxMinor));
  const marker = row.source_bill_id === null ? undefined : markerOf(ctx, row.source_bill_id);
  if (marker !== undefined && marker.printed_vat_minor > 0 && marker.input_vat === 'on_final_bill') {
    return err('prepayment_without_vat', {
      supplierPrepaymentId: row.id,
      printedInputVatMinor: marker.printed_vat_minor,
      hint: 'the input VAT of this Anzahlung was never claimed and a bill that shows only the rest does not show it: record the final bill with its full amount and VAT, then set off with billShows = full',
    });
  }
  const cost = costOfRest(ctx, bill, input.accountId);
  if ('ok' in cost) return cost;
  const baseMinor = sum(takes.map((t) => t.baseMinor));
  const lines: LineInput[] = [{ ...cost, debit: baseMinor }, ...releaseLines(row, takes, taxMinor)];
  return { rest: true, takes, keptMinor: taxMinor, givenBackMinor: 0, surplusMinor: 0, choice: null, cost, lines, on: { bill, lowers: false, giveBackMinor: 0, onItsDay: true } };
}

const costLine = (leg: { account: string; costCenter: string | null }): CostLine => ({ account: leg.account, ...(leg.costCenter !== null ? { costCenter: leg.costCenter } : {}) });

const largestCost = (ctx: WorkspaceContext, bill: VendorBillRow): CostLine | null => {
  const legs = [...billCostLegs(ctx, bill)].sort((a, b) => b.net - a.net);
  return legs[0] === undefined ? null : costLine(legs[0]);
};

function costOfRest(ctx: WorkspaceContext, bill: VendorBillRow, asked: string | undefined): CostLine | Result {
  const legs = [...billCostLegs(ctx, bill)].sort((a, b) => b.net - a.net);
  const accounts = [...new Set(legs.map((l) => l.account))];
  if (asked === undefined && accounts.length !== 1) {
    return err('invalid_input', { field: 'accountId', reason: accounts.length === 0 ? 'the bill has no cost account' : 'the bill has several cost accounts: name the one', vendorBillId: bill.id, accountIds: accounts });
  }
  const leg = legs.find((l) => l.account === (asked ?? accounts[0]));
  return leg === undefined ? err('invalid_input', { field: 'accountId', reason: 'not a cost account of the bill', vendorBillId: bill.id, accountIds: accounts }) : costLine(leg);
}

interface Booked {
  readonly applicationId: string;
  readonly entryId: string;
  readonly date: string;
  readonly said: Record<string, unknown>;
}

/** Books one set-off under the write lock, everything read again. Throws `PrepaymentAbort` with the refusal. */
function bookSetOff(ctx: WorkspaceContext, row: PrepaymentRow, seen: VendorBillRow, input: ApplySupplierPrepaymentInput): Booked {
  // K0 re-critic R2-H1: the Anzahlung and the bill judged again under the lock (one table, `payments/settlementTargets.ts`),
  // and both open amounts, so nothing is set off against a document another process voided or settled meanwhile. A refusal
  // rolls back and is never memoised.
  const rest = input.billShows === 'rest';
  const moved = targetsStillHold(ctx, [{ kind: 'vendor_bill', id: seen.id, expected: seen.status }]);
  if (moved !== null) throw new PrepaymentAbort(moved);
  // Read again: a hold set since the first look counts.
  const bill = readVendorBillRow(ctx, seen.id) as VendorBillRow;
  const billOpenNow = unpaidOf(ctx, bill);
  const openNow = openUnderLock(ctx, row, input.amountMinor);
  if (!rest && input.amountMinor > billOpenNow) {
    throw new PrepaymentAbort(err('open_amount_changed', { supplierPrepaymentId: row.id, vendorBillId: bill.id, billOpenMinor: billOpenNow, openMinor: openNow, hint: 'the bill was settled since it was read: read its open amount again' }));
  }
  const refusedNow = refusalOf(ctx, row, bill, input);
  if (refusedNow !== null) throw new PrepaymentAbort(refusedNow);
  const plan = held(planOf(ctx, row, bill, input));
  const { date } = held(useDay(ctx, row, plan.on, input.amountMinor, input.date, plan.lines));

  const foreign = row.fx_rate !== null;
  const billBase = foreign && !rest ? billShare(ctx, bill, input.amountMinor, billOpenNow) : null;
  const carriedBase = carriedShare(ctx, row, plan.takes, openNow);
  const description = `Verrechnung Anzahlung mit Kreditorenrechnung ${bill.vendor_reference ?? bill.id}`;
  const posted = postEvent(ctx, 'supplier prepayment applied', {
    date,
    source: PURCHASE_SOURCE,
    ...(bill.vendor_reference !== null ? { ref: bill.vendor_reference } : {}),
    description,
    idempotencyKey: `supplier-prepayment-apply-${ctx.ids.next('spk')}`,
    // At the rate of the bill, whose francs leave 2000; a carried-over bill may name its francs without a rate, and a bill
    // that shows only the rest has none of them: then the rate of the Anzahlung.
    ...(foreign ? { currency: row.currency, fxRate: (rest ? row.fx_rate : (bill.fx_rate ?? row.fx_rate)) as string } : {}),
    lines: plan.lines,
  });
  if (!posted.ok) throw new PrepaymentAbort(posted);

  let differenceEntryId: string | null = null;
  let roundingEntryId: string | null = null;
  if (foreign && carriedBase !== null) {
    const difference = { date, description: `Kursdifferenz ${description}` };
    const onPrepayment = carriedBase - creditedBase(ctx, posted.entryId, row.prepayment_account_id);
    // Against an Anzahlungsrechnung the cost account is the prepayment account itself, so there it is always the result (N8).
    const inCost = !rest && plan.cost !== null && markerOf(ctx, bill.id) === undefined && getSetting<string>(ctx, 'bills.prepayment_fx_difference') === 'cost';
    differenceEntryId = bookDifference(ctx, { ...difference, accountId: row.prepayment_account_id, creditMinor: onPrepayment, ...(inCost ? { costLine: plan.cost as CostLine } : {}) });
    if (billBase !== null) {
      const payable = held(payableId(ctx));
      const onPayable = billBase + creditedBase(ctx, posted.entryId, payable);
      roundingEntryId = bookDifference(ctx, { ...difference, accountId: payable, creditMinor: -onPayable });
    }
  }
  const id = ctx.ids.next('spapp');
  const hasVat = bookedLegs(ctx, row).some((l) => l.taxCode !== null);
  ctx.store.db
    .prepare(
      `INSERT INTO supplier_prepayment_application (id, workspace_id, prepayment_id, vendor_bill_id, amount_minor, application_date, bill_base_minor, carried_base_minor,
         difference_entry_id, rounding_entry_id, bill_shows, vat_choice, tax_minor, surplus_minor, entry_id, actor, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id, ctx.workspaceId, row.id, bill.id, input.amountMinor, date, billBase, carriedBase, differenceEntryId, roundingEntryId, rest ? 'rest' : 'full', plan.choice,
      hasVat ? plan.givenBackMinor : null, hasVat ? plan.surplusMinor : null, posted.entryId, ctx.actor, ctx.clock.now(),
    );
  writeLegs(ctx, row.id, id, plan.takes, plan.keptMinor);
  ctx.audit.record({ entityKind: 'vendor_bill', entityId: bill.id, action: 'prepayment_applied', actor: ctx.actor, at: ctx.clock.now() });
  return { applicationId: id, entryId: posted.entryId, date, said: saidOf(ctx, row, bill, plan, date) };
}

/** What the caller should know beside the figures: a quarter with the input VAT twice, an Anzahlung nobody has paid yet. */
function saidOf(ctx: WorkspaceContext, row: PrepaymentRow, bill: VendorBillRow, plan: Plan, date: string): Record<string, unknown> {
  const from = bookedDayOf(ctx, bill);
  const source = row.source_bill_id === null ? undefined : readVendorBillRow(ctx, row.source_bill_id);
  const unpaid = source === undefined ? 0 : unpaidOf(ctx, source);
  return {
    ...(plan.givenBackMinor !== 0 ? { inputVatGivenBackMinor: plan.givenBackMinor } : {}),
    ...(plan.givenBackMinor !== 0 && date > from ? { inputVatClaimedTwiceFrom: from, inputVatClaimedTwiceUntil: date } : {}),
    ...(unpaid > 0 ? { prepaymentUnpaidMinor: unpaid } : {}),
  };
}

// --- by itself, when a bill posts --------------------------------------------------------------------------

/** One open Anzahlung of the supplier of a bill. */
export interface OpenPrepayment {
  readonly supplierPrepaymentId: string;
  readonly date: string;
  readonly openMinor: number;
  readonly currency: string;
  readonly purchaseOrderId: string | null;
}

/** The supplier's open Anzahlungen a bill could take, the oldest first. A bill that is itself one takes only transfers. */
export function openPrepaymentsFor(ctx: WorkspaceContext, bill: VendorBillRow): OpenPrepayment[] {
  const identity = mergeIdentityRows(ctx, resolveContactRef(ctx, bill.contact_id)?.id ?? bill.contact_id);
  const marked = markerOf(ctx, bill.id) !== undefined;
  const rows = ctx.store.db
    .prepare(
      `SELECT * FROM supplier_prepayment WHERE workspace_id = ? AND status = 'posted' AND currency = ? AND contact_id IN (${identity.map(() => '?').join(', ')})
        ${marked ? 'AND source_bill_id IS NULL' : ''} ORDER BY prepayment_date, rowid`,
    )
    .all(ctx.workspaceId, bill.currency, ...identity) as PrepaymentRow[];
  return rows
    .map((r) => ({ supplierPrepaymentId: r.id, date: r.prepayment_date, openMinor: openOf(ctx, r), currency: r.currency, purchaseOrderId: r.purchase_order_id }))
    .filter((p) => p.openMinor > 0);
}

/** The orders a bill was drafted for, matched with or takes its lines from. */
function ordersOfBill(ctx: WorkspaceContext, vendorBillId: string): Set<string> {
  const rows = ctx.store.db
    .prepare(
      `SELECT po_id AS id FROM po_bill_link WHERE workspace_id = @ws AND bill_id = @bill
       UNION SELECT po_id FROM three_way_match WHERE workspace_id = @ws AND bill_id = @bill
       UNION SELECT p.po_id FROM three_way_match_po p JOIN three_way_match m ON m.id = p.match_id AND m.workspace_id = p.workspace_id WHERE p.workspace_id = @ws AND m.bill_id = @bill
       UNION SELECT pl.po_id FROM vendor_bill_line l JOIN po_line pl ON pl.id = l.po_line_id AND pl.workspace_id = l.workspace_id WHERE l.workspace_id = @ws AND l.vendor_bill_id = @bill
       UNION SELECT purchase_order_id FROM vendor_bill_prepayment WHERE workspace_id = @ws AND vendor_bill_id = @bill AND purchase_order_id IS NOT NULL`,
    )
    .all({ ws: ctx.workspaceId, bill: vendorBillId }) as { id: string }[];
  return new Set(rows.map((r) => r.id));
}

/**
 * A bill was just posted: name the supplier's open Anzahlungen, and under `bills.prepayment_apply = auto_oldest` set them
 * off, the oldest first, where the order is the same or neither names one. Runs in the transaction that posted the bill. One
 * that would need a choice, or whose day does not hold, stays open and is named with the reason: the bill posts all the same.
 */
export function setOffOnPosting(ctx: WorkspaceContext, vendorBillId: string): Record<string, unknown> {
  const bill = readVendorBillRow(ctx, vendorBillId);
  if (bill === undefined || bill.status !== 'posted') return {};
  const open = openPrepaymentsFor(ctx, bill);
  if (open.length === 0) return {};
  if (getSetting<string>(ctx, 'bills.prepayment_apply') !== 'auto_oldest') return { openPrepayments: open };
  if (!ctx.capabilities.assert('pay').ok) return { openPrepayments: open.map((p) => ({ ...p, notSetOff: 'needs the right to pay' })) };

  const orders = ordersOfBill(ctx, bill.id);
  const setOff: Record<string, unknown>[] = [];
  const left: Record<string, unknown>[] = [];
  for (const prepayment of open) {
    const amountMinor = Math.min(prepayment.openMinor, unpaidOf(ctx, bill));
    const sameOrder = prepayment.purchaseOrderId === null ? orders.size === 0 : orders.has(prepayment.purchaseOrderId);
    if (!sameOrder || amountMinor <= 0) {
      left.push({ ...prepayment, notSetOff: sameOrder ? 'nothing is left open on the bill' : 'another purchase order' });
      continue;
    }
    // Its own savepoint, so a refusal leaves nothing of this one and all of the bill.
    const answer = guarded(() =>
      ctx.store.tx(() => {
        const row = readPrepaymentRow(ctx, prepayment.supplierPrepaymentId) as PrepaymentRow;
        const booked = bookSetOff(ctx, row, bill, { supplierPrepaymentId: row.id, vendorBillId: bill.id, amountMinor, idempotencyKey: '' });
        return ok({ supplierPrepaymentId: row.id, applicationId: booked.applicationId, entryId: booked.entryId, date: booked.date, amountMinor, ...booked.said });
      }),
    );
    if (answer.ok) setOff.push(answer);
    else left.push({ ...prepayment, notSetOff: answer.error, reason: answer });
  }
  const stillOpen = left.filter((p) => (p.openMinor as number) > 0);
  return { ...(setOff.length > 0 ? { prepaymentsSetOff: setOff } : {}), ...(stillOpen.length > 0 ? { openPrepayments: stillOpen } : {}) };
}
