/**
 * A47 (D237, area 07 Kreditoren und Zahlungen): the Anzahlung to a supplier, row kr-cr-prepay.
 *
 *  - `createSupplierPrepayment` records money that left without an invoice: debit the prepayment account
 *    (`bank.anzahlung_supplier_account`, 1190 by default), credit the bank. The record names the supplier and,
 *    optionally, the purchase order, so 1190 has an owner (US-A47.1). One with an invoice: `prepaymentInvoice.ts`.
 *  - `prepaymentSetOff.ts` sets it off against the supplier's bill (US-A47.2).
 *  - `refundSupplierPrepayment` books the supplier's refund: debit the bank, credit 1190 (US-A47.4).
 *  - `writeOffSupplierPrepayment` books one that nobody will deliver against or pay back as a loss.
 *  - `prepaymentRelease.ts` takes one of these three back, with every entry it booked (US-A47.5, US-A47.7).
 *  - `voidSupplierPrepayment` reverses an Anzahlung that is not used.
 *
 * A use whose entry is reversed (a raw reverse_entry, the A02 way back) stops counting, so the bill and the Anzahlung
 * reopen with the ledger (`prepaymentFacts.ts`).
 *
 * An Anzahlung that claimed input VAT gives it back with a refund, and with a write-off if the company says so. In another
 * currency both book at the rate of the Anzahlung; the part that uses it up takes the francs that are left, so no Rappen
 * stays on 1190. The paper: docs/planning/design/supplier-prepayment-paper.md.
 *
 * Money path: append-only (the uses are trigger-frozen), idempotent on rows, §H-TENANT.
 */
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { requireString, requireDate, optionalDate, optionalText } from '../ledger/inputGuards.js';
import { postEvent } from '../ledger/postingRules/door.js';
import { reverseOwnedEntry, SUPPLIER_PREPAYMENT_REVERSAL_OWNER } from '../ledger/reverseEntry.js';
import { baseCurrencyOf, resolveFxRate } from '../fx/rates.js';
import { convertMinor, parseRate } from '../fx/rateMath.js';
import { resolveContactRef, mergeIdentityRows } from '../sales/contact.js';
import { getSetting } from '../settings/settings.js';
import { openOf, readPrepaymentRow, sourceBillOf } from './prepaymentBooked.js';
import type { PrepaymentRow } from './prepaymentBooked.js';
import { usesOfPrepayment } from './prepaymentFacts.js';
import { RELEASE_ANY_USE } from './prepaymentHolds.js';
import { markerOf, prepaymentAccount } from './prepaymentMarker.js';
import {
  accountRow, bankLedger, bookDifference, carriedShare, creditedBase, currenciesOfAccount, guarded, held, keptInAnother, notFreeFor, notOpenFor, openUnderLock, prepaymentEcho,
  prepaymentView, PrepaymentAbort, PURCHASE_SOURCE, releaseLines, takesOf, useDay, writeLegs,
} from './prepaymentPosting.js';
import { bookToday } from '../time/day.js';
import { judgePostedCancel, expectationRefusal } from '../automation/cancelPostedFire.js';
import { moveStatus } from '../customization/process/statusDoor.js';

// --- create ------------------------------------------------------------------------------------------------

export interface CreateSupplierPrepaymentInput {
  vendorId: string;
  amountMinor: number;
  date: string;
  /** The LEDGER bank account the money left (1020, say). */
  bankAccountId: string;
  /** The currency that left the bank; without it the book currency. */
  currency?: string;
  /** The rate of another currency; without it the recorded rate of the day. */
  fxRate?: string;
  purchaseOrderId?: string;
  text?: string;
  idempotencyKey: string;
}

export function createSupplierPrepayment(ctx: WorkspaceContext, input: CreateSupplierPrepaymentInput): Result {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  const guard =
    requireString(input.vendorId, 'vendorId') ??
    requireDate(input.date, 'date') ??
    requireString(input.bankAccountId, 'bankAccountId') ??
    requireString(input.idempotencyKey, 'idempotencyKey') ??
    optionalText(input.text, 'text') ??
    optionalText(input.currency, 'currency') ??
    optionalText(input.fxRate, 'fxRate');
  if (guard) return guard;
  if (!Number.isSafeInteger(input.amountMinor) || input.amountMinor <= 0) return err('invalid_input', { field: 'amountMinor', reason: 'a positive amount in minor units' });
  const scopedKey = JSON.stringify(['create_supplier_prepayment', input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'create_supplier_prepayment');
  if (replayed !== undefined) return replayed;

  const vendor = resolveContactRef(ctx, input.vendorId);
  if (vendor === undefined || vendor === null) return err('not_found', { field: 'vendorId', vendorId: input.vendorId });
  const role = ctx.store.db.prepare('SELECT party_role FROM contact WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, vendor.id) as { party_role: string } | undefined;
  if (role === undefined || (role.party_role !== 'vendor' && role.party_role !== 'both')) return err('needs_vendor', { vendorId: vendor.id });
  if (input.purchaseOrderId !== undefined) {
    const po = ctx.store.db.prepare('SELECT 1 AS p FROM purchase_order WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, input.purchaseOrderId);
    if (po === undefined) return err('not_found', { field: 'purchaseOrderId', purchaseOrderId: input.purchaseOrderId });
  } else if (getSetting<string>(ctx, 'bills.prepayment_required_link') === 'order') {
    return err('invalid_input', { field: 'purchaseOrderId', reason: 'bills.prepayment_required_link = order: an Anzahlung names its purchase order' });
  }
  const bank = bankLedger(ctx, input.bankAccountId);
  if ('ok' in bank) return bank;
  const account = prepaymentAccount(ctx);
  if ('ok' in account) return account;
  const currency = input.currency ?? baseCurrencyOf(ctx);
  const resolved = resolveFxRate(ctx, { currency, date: input.date, ...(input.fxRate !== undefined ? { explicitRate: input.fxRate } : {}) });
  if (!resolved.ok) return resolved;
  const fxRate = currency === baseCurrencyOf(ctx) ? null : resolved.resolved.rate;
  const elsewhere = keptInAnother(ctx, bank, currency, 'the money left an account of another currency: record the supplier\'s invoice as a bill and pay it from there');
  if (elsewhere !== null) return elsewhere;
  // Francs named for an account that is kept in euros only: the euros that left it would stand nowhere.
  if (fxRate === null) {
    const kept = currenciesOfAccount(ctx, bank.id);
    if (kept.length > 0 && !kept.includes(currency)) return err('invalid_input', { field: 'currency', reason: 'the account is kept in another currency', accountNumber: bank.number, currencies: kept, hint: 'name the currency that left the account, with its rate' });
  }

  return guarded(() =>
    ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'create_supplier_prepayment', () => {
      const posted = postEvent(ctx, 'supplier prepayment paid', {
        date: input.date,
        source: PURCHASE_SOURCE,
        description: `Anzahlung an ${vendor.name}${input.text ? `: ${input.text.trim()}` : ''}`,
        idempotencyKey: `supplier-prepayment-${ctx.ids.next('spk')}`,
        ...(fxRate !== null ? { currency, fxRate } : {}),
        lines: [
          { account: account.id, debit: input.amountMinor },
          { account: bank.id, credit: input.amountMinor },
        ],
      });
      if (!posted.ok) throw new PrepaymentAbort(posted);
      const id = ctx.ids.next('sprep');
      ctx.store.db
        .prepare(
          `INSERT INTO supplier_prepayment (id, workspace_id, contact_id, prepayment_date, amount_minor, currency, fx_rate, base_amount_minor, prepayment_account_id,
             bank_account_id, purchase_order_id, text, status, entry_id, created_by, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'posted', ?, ?, ?)`,
        )
        .run(id, ctx.workspaceId, vendor.id, input.date, input.amountMinor, currency, fxRate, fxRate === null ? null : creditedBase(ctx, posted.entryId, bank.id), account.id, bank.id, input.purchaseOrderId ?? null, input.text?.trim() || null, posted.entryId, ctx.actor, ctx.clock.now());
      ctx.audit.record({ entityKind: 'supplier_prepayment', entityId: id, action: 'create', actor: ctx.actor, at: ctx.clock.now() });
      return ok({ supplierPrepaymentId: id, entryId: posted.entryId, supplierPrepayment: prepaymentEcho(ctx, id) });
    }),
  );
}

// --- refund and write-off ----------------------------------------------------------------------------------

export function refundSupplierPrepayment(
  ctx: WorkspaceContext,
  input: { supplierPrepaymentId: string; amountMinor: number; bankAccountId: string; date: string; idempotencyKey: string },
): Result {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  const guard =
    requireString(input.supplierPrepaymentId, 'supplierPrepaymentId') ??
    requireString(input.bankAccountId, 'bankAccountId') ??
    requireDate(input.date, 'date') ??
    requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  if (!Number.isSafeInteger(input.amountMinor) || input.amountMinor <= 0) return err('invalid_input', { field: 'amountMinor' });
  const scopedKey = JSON.stringify(['refund_supplier_prepayment', input.supplierPrepaymentId, input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'refund_supplier_prepayment');
  if (replayed !== undefined) return replayed;
  const row = readPrepaymentRow(ctx, input.supplierPrepaymentId);
  if (row === undefined) return err('not_found', { supplierPrepaymentId: input.supplierPrepaymentId });
  const tooMuch = notOpenFor(row, input.amountMinor, openOf(ctx, row)) ?? notFreeFor(ctx, row, input.amountMinor);
  if (tooMuch !== null) return tooMuch;
  const takes = takesOf(ctx, row, input.amountMinor);
  if ('ok' in takes) return takes;
  const bank = bankLedger(ctx, input.bankAccountId);
  if ('ok' in bank) return bank;
  const elsewhere = keptInAnother(ctx, bank, row.currency, 'the money arrived in another currency: record a credit note of the supplier (create_vendor_credit) and refund that (refund_vendor_credit), which books what arrived');
  if (elsewhere !== null) return elsewhere;
  // The day is a fact of the bank: it holds also where a set-off taken back only later still counted (§3 of the paper).
  if (input.date < row.prepayment_date) return err('invalid_input', { field: 'date', reason: 'before the Anzahlung', earliestDate: row.prepayment_date });
  let arrivedBase: number | null = null;
  if (row.fx_rate !== null) {
    const rate = resolveFxRate(ctx, { currency: row.currency, date: input.date });
    if (!rate.ok) return rate;
    arrivedBase = convertMinor(input.amountMinor, rate.resolved.rateScaled);
  }

  return guarded(() =>
    ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'refund_supplier_prepayment', () => {
      const openNow = openUnderLock(ctx, row, input.amountMinor);
      const notFree = notFreeFor(ctx, row, input.amountMinor);
      if (notFree !== null) throw new PrepaymentAbort(notFree);
      const takesNow = held(takesOf(ctx, row, input.amountMinor));
      const taxMinor = takesNow.reduce((n, t) => n + t.taxMinor, 0);
      const carriedBase = carriedShare(ctx, row, takesNow, openNow);
      const description = `Rückzahlung Anzahlung ${row.id}`;
      const posted = postEvent(ctx, 'supplier prepayment refunded', {
        date: input.date,
        source: PURCHASE_SOURCE,
        description,
        idempotencyKey: `supplier-prepayment-refund-${ctx.ids.next('spk')}`,
        ...(row.fx_rate !== null ? { currency: row.currency, fxRate: row.fx_rate } : {}),
        // Money that comes back lowers the consideration (MWSTG Art. 41 Abs. 2): the input VAT goes back with it.
        lines: [{ account: bank.id, debit: input.amountMinor }, ...releaseLines(row, takesNow, 0)],
      });
      if (!posted.ok) throw new PrepaymentAbort(posted);
      let differenceEntryId: string | null = null;
      let roundingEntryId: string | null = null;
      if (arrivedBase !== null && carriedBase !== null) {
        const rest = { date: input.date, description: `Kursdifferenz ${description}` };
        const onBank = arrivedBase + creditedBase(ctx, posted.entryId, bank.id);
        differenceEntryId = bookDifference(ctx, { ...rest, accountId: bank.id, creditMinor: -onBank });
        const onPrepayment = carriedBase - creditedBase(ctx, posted.entryId, row.prepayment_account_id);
        roundingEntryId = bookDifference(ctx, { ...rest, accountId: row.prepayment_account_id, creditMinor: onPrepayment });
      }
      const id = ctx.ids.next('spref');
      ctx.store.db
        .prepare(
          `INSERT INTO supplier_prepayment_refund (id, workspace_id, prepayment_id, amount_minor, refund_date, carried_base_minor, difference_entry_id, rounding_entry_id, tax_minor, entry_id, actor, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, ctx.workspaceId, row.id, input.amountMinor, input.date, carriedBase, differenceEntryId, roundingEntryId, taxMinor === 0 ? null : taxMinor, posted.entryId, ctx.actor, ctx.clock.now());
      writeLegs(ctx, row.id, id, takesNow, 0);
      ctx.audit.record({ entityKind: 'supplier_prepayment', entityId: row.id, action: 'refund', actor: ctx.actor, at: ctx.clock.now() });
      return ok({ supplierPrepaymentId: row.id, refundId: id, entryId: posted.entryId, ...(taxMinor !== 0 ? { inputVatGivenBackMinor: taxMinor } : {}), supplierPrepayment: prepaymentEcho(ctx, row.id) });
    }),
  );
}

/** The expense account a loss books on: the call's, else `bills.prepayment_loss_account`. */
function lossAccount(ctx: WorkspaceContext, asked: string | undefined): { id: string; number: string } | Result {
  const number = String(getSetting<string>(ctx, 'bills.prepayment_loss_account') ?? '6700');
  const found = (asked === undefined
    ? ctx.store.db.prepare('SELECT id, number, type, archived FROM account WHERE workspace_id = ? AND number = ?').get(ctx.workspaceId, number)
    : accountRow(ctx, asked)) as { id: string; number: string; type: string; archived: number } | undefined;
  if (found === undefined || found.archived === 1) return err('needs_account', { role: 'prepayment_loss', number: found?.number ?? number, reason: found === undefined ? 'missing' : 'archived' });
  return found.type === 'expense' ? found : err('invalid_input', { field: 'lossAccountId', reason: 'not an expense account', accountNumber: found.number });
}

export interface WriteOffSupplierPrepaymentInput {
  supplierPrepaymentId: string;
  /** All that is open, or a part of it. */
  amountMinor: number;
  date?: string;
  lossAccountId?: string;
  costCenterId?: string;
  /** For an Anzahlung with claimed input VAT: `keep` it or `give_back`; without it `bills.prepayment_loss_vat`. */
  inputVat?: string;
  reason?: string;
  idempotencyKey: string;
}

/** What a write-off takes and what it costs, with the choice on its input VAT made. */
interface LossPlan {
  readonly takes: ReturnType<typeof takesOf>;
  readonly keptMinor: number;
  readonly lossMinor: number;
  readonly choice: 'give_back' | 'keep' | null;
}

/**
 * The input VAT of a lost Anzahlung is a real question: the invoice stood and was paid (MWSTG Art. 28) and nobody lowered the
 * price (Art. 41), but nothing was delivered. The company answers it once (`bills.prepayment_loss_vat`) or each time.
 */
function lossPlan(ctx: WorkspaceContext, row: PrepaymentRow, input: WriteOffSupplierPrepaymentInput): LossPlan | Result {
  const takes = takesOf(ctx, row, input.amountMinor);
  if ('ok' in takes) return takes;
  const taxMinor = takes.reduce((n, t) => n + t.taxMinor, 0);
  if (taxMinor === 0) return { takes, keptMinor: 0, lossMinor: input.amountMinor, choice: null };
  const choice = input.inputVat ?? getSetting<string>(ctx, 'bills.prepayment_loss_vat');
  if (choice !== 'keep' && choice !== 'give_back') {
    const rate = row.fx_rate === null ? null : parseRate(row.fx_rate);
    const francs = (minor: number): number => (rate === null ? minor : convertMinor(minor, rate));
    const lossKept = francs(input.amountMinor - taxMinor);
    return err('needs_vat_choice', {
      field: 'inputVat',
      allowed: ['keep', 'give_back'],
      supplierPrepaymentId: row.id,
      currency: baseCurrencyOf(ctx),
      outcomes: { keep: { lossMinor: lossKept, inputVatGivenBackMinor: 0 }, give_back: { lossMinor: francs(input.amountMinor), inputVatGivenBackMinor: francs(input.amountMinor) - lossKept } },
      hint: 'say whether the claimed input VAT stays claimed (keep) or goes back in the period of the write-off (give_back); bills.prepayment_loss_vat answers it once for all',
    });
  }
  const keptMinor = choice === 'keep' ? taxMinor : 0;
  return { takes, keptMinor, lossMinor: input.amountMinor - keptMinor, choice };
}

/** The input VAT the paper printed on this part and nobody claimed: with the loss it is gone, so the answer names it (L5). */
function unclaimedVat(ctx: WorkspaceContext, row: PrepaymentRow, amountMinor: number): number {
  const bill = sourceBillOf(ctx, row);
  const marker = bill === undefined ? undefined : markerOf(ctx, bill.id);
  if (marker === undefined || marker.input_vat !== 'on_final_bill') return 0;
  return Math.round((marker.printed_vat_minor * amountMinor) / row.amount_minor);
}

/** Nobody will deliver against the Anzahlung or pay it back: debit the loss, credit 1190 (US-A47.6). */
export function writeOffSupplierPrepayment(ctx: WorkspaceContext, input: WriteOffSupplierPrepaymentInput): Result {
  const VERB = 'write_off_supplier_prepayment';
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  const guard =
    requireString(input.supplierPrepaymentId, 'supplierPrepaymentId') ??
    requireString(input.idempotencyKey, 'idempotencyKey') ??
    optionalDate(input.date, 'date') ??
    optionalText(input.lossAccountId, 'lossAccountId') ??
    optionalText(input.costCenterId, 'costCenterId') ??
    optionalText(input.reason, 'reason');
  if (guard) return guard;
  if (!Number.isSafeInteger(input.amountMinor) || input.amountMinor <= 0) return err('invalid_input', { field: 'amountMinor' });
  if (input.inputVat !== undefined && input.inputVat !== 'keep' && input.inputVat !== 'give_back') return err('invalid_input', { field: 'inputVat', allowed: ['keep', 'give_back'] });
  const scopedKey = JSON.stringify([VERB, input.supplierPrepaymentId, input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, VERB);
  if (replayed !== undefined) return replayed;
  const row = readPrepaymentRow(ctx, input.supplierPrepaymentId);
  if (row === undefined) return err('not_found', { supplierPrepaymentId: input.supplierPrepaymentId });
  const tooMuch = notOpenFor(row, input.amountMinor, openOf(ctx, row)) ?? notFreeFor(ctx, row, input.amountMinor);
  if (tooMuch !== null) return tooMuch;
  const loss = lossAccount(ctx, input.lossAccountId);
  if ('ok' in loss) return loss;
  const asked = lossPlan(ctx, row, input);
  if ('ok' in asked) return asked;
  const day = useDay(ctx, row, null, input.amountMinor, input.date);
  if ('ok' in day) return day;

  return guarded(() =>
    ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, VERB, () => {
      const openNow = openUnderLock(ctx, row, input.amountMinor);
      const notFree = notFreeFor(ctx, row, input.amountMinor);
      if (notFree !== null) throw new PrepaymentAbort(notFree);
      const { date } = held(useDay(ctx, row, null, input.amountMinor, input.date));
      const plan = held(lossPlan(ctx, row, input));
      const takes = held(plan.takes);
      const givenBackMinor = takes.reduce((n, t) => n + t.taxMinor, 0) - plan.keptMinor;
      const carriedBase = carriedShare(ctx, row, takes, openNow);
      const vendorName = resolveContactRef(ctx, row.contact_id)?.name;
      const description = `Abschreibung Anzahlung${vendorName ? ` an ${vendorName}` : ` ${row.id}`}`;
      const posted = postEvent(ctx, 'supplier prepayment written off', {
        date,
        source: PURCHASE_SOURCE,
        description,
        idempotencyKey: `supplier-prepayment-write-off-${ctx.ids.next('spk')}`,
        ...(row.fx_rate !== null ? { currency: row.currency, fxRate: row.fx_rate } : {}),
        lines: [
          { account: loss.id, debit: plan.lossMinor, ...(input.costCenterId !== undefined ? { costCenter: input.costCenterId } : {}) },
          ...releaseLines(row, takes, plan.keptMinor),
        ],
      });
      if (!posted.ok) throw new PrepaymentAbort(posted);
      const roundingEntryId = carriedBase === null || row.fx_rate === null
        ? null
        : bookDifference(ctx, {
            date,
            description: `Kursdifferenz ${description}`,
            accountId: row.prepayment_account_id,
            creditMinor: carriedBase - creditedBase(ctx, posted.entryId, row.prepayment_account_id),
          });
      const id = ctx.ids.next('spwo');
      ctx.store.db
        .prepare(
          `INSERT INTO supplier_prepayment_write_off (id, workspace_id, prepayment_id, amount_minor, write_off_date, loss_account_id, carried_base_minor, rounding_entry_id, vat_choice, tax_minor, entry_id, reason, actor, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, ctx.workspaceId, row.id, input.amountMinor, date, loss.id, carriedBase, roundingEntryId, plan.choice, plan.choice === null ? null : givenBackMinor, posted.entryId, input.reason?.trim() || null, ctx.actor, ctx.clock.now());
      writeLegs(ctx, row.id, id, takes, plan.keptMinor);
      const unclaimedInputVatMinor = unclaimedVat(ctx, row, input.amountMinor);
      ctx.audit.record({ entityKind: 'supplier_prepayment', entityId: row.id, action: 'write_off', actor: ctx.actor, at: ctx.clock.now() });
      return ok({ supplierPrepaymentId: row.id, writeOffId: id, entryId: posted.entryId, ...(plan.choice !== null ? { inputVat: plan.choice, inputVatGivenBackMinor: givenBackMinor } : {}), ...(unclaimedInputVatMinor > 0 ? { unclaimedInputVatMinor } : {}), supplierPrepayment: prepaymentEcho(ctx, row.id) });
    }),
  );
}

// --- void --------------------------------------------------------------------------------------------------

/** Used now, or `date` lies before the day the last use was taken back, or before the Anzahlung itself. */
function notVoidable(ctx: WorkspaceContext, row: PrepaymentRow, date: string): Result | null {
  if (row.source_bill_id !== null) {
    return err('unsupported', { supplierPrepaymentId: row.id, vendorBillId: row.source_bill_id, reason: 'it came with an invoice', hint: 'void its Anzahlungsrechnung (void_vendor_bill): the Anzahlung is void with it' });
  }
  const uses = usesOfPrepayment(ctx, row.id);
  const standing = uses.filter((u) => u.undoneOn === null);
  if (standing.length > 0) return err('already_settled', { supplierPrepaymentId: row.id, useIds: standing.map((u) => u.id), hint: `take them back first: ${RELEASE_ANY_USE}` });
  const earliestDate = [row.prepayment_date, ...uses.map((u) => u.undoneOn as string)].sort().at(-1) as string;
  return date < earliestDate ? err('invalid_input', { field: 'date', reason: earliestDate === row.prepayment_date ? 'before the Anzahlung' : 'before its last use was taken back', earliestDate }) : null;
}

export function voidSupplierPrepayment(
  ctx: WorkspaceContext,
  input: { supplierPrepaymentId: string; date?: string; idempotencyKey: string; expectStatus?: string },
): Result {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  const guard = requireString(input.supplierPrepaymentId, 'supplierPrepaymentId') ?? requireString(input.idempotencyKey, 'idempotencyKey') ?? optionalDate(input.date, 'date');
  if (guard) return guard;
  const scopedKey = JSON.stringify(['void_supplier_prepayment', input.supplierPrepaymentId, input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'void_supplier_prepayment');
  if (replayed !== undefined) return replayed;
  const row = readPrepaymentRow(ctx, input.supplierPrepaymentId);
  if (row === undefined) return err('not_found', { supplierPrepaymentId: input.supplierPrepaymentId });
  // K0 re-critic R2-L1: a stated expectation (the rule-drafted void Vorschlag states the status it saw) is judged first;
  // the transaction below judges the status again under the lock. Not stated: not judged.
  const unexpected = expectationRefusal(input, 'supplierPrepaymentId', row.id, { status: row.status });
  if (unexpected !== null) return unexpected;
  if (row.status === 'void') return err('already_void', { supplierPrepaymentId: row.id });
  const today = bookToday(ctx);
  const lastUndone = usesOfPrepayment(ctx, row.id).flatMap((u) => (u.undoneOn === null ? [] : [u.undoneOn]));
  const date = input.date ?? ([today, row.prepayment_date, ...lastUndone].sort().at(-1) as string);
  const held = notVoidable(ctx, row, date);
  if (held !== null) return held;
  // K0 fix-rule-cancel (lane ruling R4, D306: the same class of act gets the same setting): a prepayment is posted
  // when it is recorded, so its void is a reversal of a posted document. Inside a G01 rule firing or its retry it
  // follows `automation.cancel_posted` (refused by default, a Vorschlag a person releases under `propose`, run under
  // `allow`). After the guards above, before the memo, so a person's release replays the void fresh.
  const judged = judgePostedCancel(
    ctx,
    'void_supplier_prepayment',
    { supplierPrepaymentId: row.id, idempotencyKey: input.idempotencyKey, ...(input.date !== undefined ? { date: input.date } : {}) },
    { supplierPrepaymentId: row.id, status: row.status },
  );
  if (judged !== null) return judged;
  return guarded(() =>
    ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'void_supplier_prepayment', () => {
      // K0 re-critic R2-H1, the mirror order: the guards above ran before the write lock, so a use (or a void) another
      // process committed in between is judged again here, before the reversal posts.
      if (readPrepaymentRow(ctx, row.id)?.status !== row.status) {
        throw new PrepaymentAbort(err('status_changed', { targetKind: 'supplier_prepayment', supplierPrepaymentId: row.id, expected: row.status, current: readPrepaymentRow(ctx, row.id)?.status ?? null, to: 'void' }));
      }
      const heldNow = notVoidable(ctx, row, date);
      if (heldNow !== null) throw new PrepaymentAbort(heldNow);
      const reversed = reverseOwnedEntry(ctx, { entryId: row.entry_id, date, idempotencyKey: JSON.stringify(['supplier_prepayment_reversal', row.id]) }, SUPPLIER_PREPAYMENT_REVERSAL_OWNER);
      if (!reversed.ok) throw new PrepaymentAbort(reversed);
      // K6: the void through the one status door (`posted -> void`).
      moveStatus(ctx, { family: 'supplier_prepayment', id: row.id, from: row.status, to: 'void', set: { reversal_entry_id: reversed.reversalId, void_date: date } });
      ctx.audit.record({ entityKind: 'supplier_prepayment', entityId: row.id, action: 'reverse', actor: ctx.actor, at: ctx.clock.now() });
      return ok({ supplierPrepaymentId: row.id, reversalEntryId: reversed.reversalId, supplierPrepayment: prepaymentEcho(ctx, row.id) });
    }),
  );
}

/** Every Anzahlung, no cap: the total, in the book currency, is what the prepayment account should hold, and a payment run asks here for the open ones. */
export function listSupplierPrepayments(ctx: WorkspaceContext, input: { vendorId?: string; openOnly?: boolean } = {}): Result {
  const clauses = ['workspace_id = ?'];
  const params: string[] = [ctx.workspaceId];
  if (input.vendorId !== undefined) {
    const identity = mergeIdentityRows(ctx, resolveContactRef(ctx, input.vendorId)?.id ?? input.vendorId);
    clauses.push(`contact_id IN (${identity.map(() => '?').join(', ')})`);
    params.push(...identity);
  }
  const rows = ctx.store.db
    .prepare(`SELECT * FROM supplier_prepayment WHERE ${clauses.join(' AND ')} ORDER BY prepayment_date DESC, rowid DESC`)
    .all(...params) as PrepaymentRow[];
  let items = rows.map((r) => prepaymentView(ctx, r));
  if (input.openOnly === true) items = items.filter((p) => (p.openMinor as number) > 0);
  return ok({ prepayments: items, total: items.length, openMinor: items.reduce((n, p) => n + (p.openBaseMinor as number), 0) });
}

/** The open prepayments to these suppliers (merged contacts are one), for a payment run that names them and uses none (A18 US-A18.24). */
export function openPrepaymentsOfVendors(ctx: WorkspaceContext, vendorIds: readonly string[]): { prepaymentId: string; vendorId: string; vendorName: string | null; date: string; openMinor: number; currency: string }[] {
  const survivors = [...new Set(vendorIds.map((id) => resolveContactRef(ctx, id)?.id ?? id))];
  return survivors.flatMap((vendorId) => {
    const listed = listSupplierPrepayments(ctx, { vendorId, openOnly: true });
    if (!listed.ok) return [];
    return (listed.prepayments as { id: string; date: string; openMinor: number; currency: string }[]).map((p) => ({
      prepaymentId: p.id,
      vendorId,
      vendorName: resolveContactRef(ctx, vendorId)?.name ?? null,
      date: p.date,
      openMinor: p.openMinor,
      currency: p.currency,
    }));
  });
}
