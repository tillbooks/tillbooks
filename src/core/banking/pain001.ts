/**
 * A18, creditor payments: select open A17 bills, generate a pain.001.001.09 credit-transfer
 * initiation, and mark them paid through A14's own settlement path.
 *
 * SPEC RECONCILIATION (this module's first commit corrected the spec against the engine it depends
 * on; the finding is recorded here because it shapes every function below):
 *
 *  1. **A17 captures no creditor IBAN.** The spec assumed "each creditor's IBAN/QR-IBAN + QRR
 *     reference (captured on the vendor bill in A17)". `core/purchase/schema.ts`'s `vendor_bill`
 *     table has no IBAN column, and neither does `contact`. A pain.001 file cannot exist without a
 *     creditor IBAN, so this module adds the one fact that was missing: `creditor_bank_profile`, one
 *     row per vendor, written by `setCreditorBankProfile`. This is a NEW A18-owned verb the spec's
 *     stack-landing did not name; see the denylist sweep below for why it exists and where it lands.
 *  2. **The QRR/SCOR reference is derived from A17's `vendor_reference` field, never invented.**
 *     `vendor_reference` is free text (A17's own words: "what a Kreditoren list is searched by and
 *     what a payment reference quotes"). If it happens to be a valid 27-digit QRR or a valid ISO
 *     11649 SCOR string, `classifyReference` (A14's own, reused rather than reimplemented) says so
 *     and this module uses it structured; otherwise the amount is remitted with unstructured text.
 *     A QR-IBAN creditor account WITHOUT a valid QRR in `vendor_reference` is refused
 *     (`needs_qrr_reference`) rather than guessed, because the SIX Implementation Guidelines forbid
 *     unstructured remittance in combination with a QR-IBAN (CH17) and forbid a QRR reference on a
 *     plain IBAN (RmtInf/Strd/CdtrRefInf/Tp/CdOrPrtry/Cd=SCOR is the only code the plain-IBAN branch
 *     accepts). There is currently no A17 verb that lets an operator correct `vendor_reference` after
 *     a bill is created (`attach_receipt` only ever touches `receipt_ref`), so this is a real,
 *     honestly-stated limitation rather than a defect this module owns: the fix is recording the
 *     bill again with the correct reference, and A17 owes the missing edit path.
 *  3. **`markBatchPaid` calls A14's `recordPayment` ONCE PER ITEM, with the item's allocation INLINE
 *     in that same call**, not a `recordPayment` + `allocatePayment` pair. `recordPayment` already
 *     allocates in the same transaction (its `allocations` input), which is the exact shape A17's own
 *     "Zahlung erfassen" (US-A17.3) uses. A separate `allocatePayment` call is for allocating an
 *     EXISTING parked Guthaben, which is not this batch's situation. The spec's §4 prose ("calls
 *     recordPayment + allocatePayment") described the two VERBS A14 owns, not two calls this module
 *     makes; the code is the more precise statement and this comment corrects the prose.
 *  4. **Only CHF and EUR bills are batchable**, matching the SIX Swiss Payment Standards "payment
 *     type D (domestic)" table exactly (Business Rules SPS 2025 v3.2, Table 3: "V1: CHF/EUR"). A
 *     bill in another currency is refused with `unsupported_currency` rather than silently emitted
 *     as a cross-border "X" payment type, which this module does not implement.
 *  5. **`generatePain001` requires an `idempotencyKey`** (the spec's §5 prose, "all four A18-owned
 *     tools take workspace_id + idempotency_key", though the individual per-tool table row omits
 *     it). It is not strictly load-bearing: regenerating a `generated` batch is naturally idempotent
 *     (the XML is a pure function of immutable stored rows), but the key is still accepted and
 *     memoised for uniformity with the other three writes and so a client never has to special-case
 *     one A18 tool's call shape.
 *  6. **Two reads beyond the spec's four named tools: `getPaymentBatch` and `listPaymentBatches`.**
 *     The GUI needs to re-open a batch it already drafted (after a reload, or before offering Mark
 *     paid on a batch generated in an earlier session), and §6b's own saved-view worked examples
 *     ("Batches awaiting bank confirmation", "Paid this quarter") presuppose a list to filter. G00's
 *     `payment_batch` entity-kind registration (§6b) is unreachable from the GUI without one, so this
 *     is not scope creep, it is what makes the §6b registration real rather than decorative.
 *
 * §H-AUDIT: `payment_batch`/`payment_batch_item` are append-only past `generated` (DB triggers in
 * `./pain001Schema.ts`); the only further write is `markBatchPaid` stamping `posted_payment_id`,
 * which itself delegates every ledger effect to A14 (P3, no second posting path).
 *
 * NO TRANSMIT PATH IN A18 (§7 tripwire, D29). Nothing in this file opens a socket, calls `fetch`, or
 * reaches any transport. `generatePain001` always answers `transmitted:false`. Since A36 (D-A36.11) the
 * EBICS channel downloads statements only, so `reason` is `'upload_in_ebanking'` when an EBICS channel
 * routes the batch's debtor account (the owner uploads the file in the bank's eBanking and releases it
 * there; the statement brings the debit) and `'no_channel'` otherwise (`hasEbicsChannel` below). A37's
 * managed rail keeps its own `payment_batch_transmit` path and is not named here.
 */

import { baseCurrencyOf } from '../fx/rates.js';
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Err, Result } from '../result.js';
import { requireString, requireDate, optionalDate, optionalId } from '../ledger/inputGuards.js';
import { getBankAccount, validateIban } from './bankAccounts.js';
import { listVendorBills, getVendorBill } from '../purchase/index.js';
import { billReferenceRefusal, classifyBillReference, isValidQrrReference, isValidScorReference, type BillReferenceFields } from '../payments/reference.js';
import { isAllZeroQrrReference } from '../sales/qrbill.js';
import { recordPayment, PAYMENT_INTENTS } from '../payments/index.js';
import { purchaseSkontoVatMinor, planRefusal } from '../payments/payment.js';
import { getCompanyProfile } from '../setup/companyProfile.js';
import { resolveContactRef } from '../sales/contact.js';
import { applySavedView } from '../customization/views.js';
import { REFERENCE_MAX_LEN, compactReference, isBlankName, mintFrozenReference, referenceTakenIn } from './pain001Refs.js';
// D236 Einkauf (match slice, ek-use-pay-gate): the match mark in the run and the hold of purchasing.match_pay_gate.
import { matchPayGate, matchHoldRefusal } from '../procurement/threeWayMatch.js';
import { prepaymentsPaidOver } from '../purchase/prepaymentPaidOver.js';
import { getSetting } from '../settings/settings.js';
import { isGovernedSeat, samePerson } from '../access/capability.js';
import { nextBankingDay, settlementSystemFor, isBankingDay } from './bankingCalendar.js';
import { runAsBatchSettlement } from '../payments/batchSettlement.js';
import { bookToday } from '../time/day.js';

// --- §H-ENUM: payment_batch.status, single point -----------------------------------------------

export const PAYMENT_BATCH_STATUSES = ['draft', 'generated', 'paid', 'discarded'] as const;
export type PaymentBatchStatus = (typeof PAYMENT_BATCH_STATUSES)[number];

/** The two currencies the SIX "payment type D (domestic)" table admits (Business Rules SPS 2025 v3.2, Table 3). */
const BATCHABLE_CURRENCIES: ReadonlySet<string> = new Set(['CHF', 'EUR']);

/** Abort a write transaction with a structured cause, so nothing is memoised on a rejection. */
class BatchAbort {
  constructor(public readonly result: Result) {}
}

function runGuarded(body: () => Result): Result {
  try {
    return body();
  } catch (e) {
    if (e instanceof BatchAbort) return e.result;
    throw e;
  }
}

// --- Money-safe decimal helpers (Pattern P2: no floats on the money path) -----------------------

/** Integer Rappen to a fixed two-decimal string ("4820" -> "48.20"), with NO float arithmetic. */
export function minorToDecimalString(minor: number): string {
  const sign = minor < 0 ? '-' : '';
  const abs = Math.abs(minor);
  const major = Math.trunc(abs / 100);
  const cents = abs % 100;
  return `${sign}${major}.${String(cents).padStart(2, '0')}`;
}

/** The inverse: a decimal amount string ("48.20") to integer Rappen (4820), or null if malformed. */
export function decimalStringToMinor(value: string): number | null {
  const m = /^(-?)(\d+)\.(\d{2})$/.exec(value.trim());
  if (m === null) return null;
  const sign = m[1] === '-' ? -1 : 1;
  return sign * (Number(m[2]) * 100 + Number(m[3]));
}

// --- XML-safety helpers --------------------------------------------------------------------------

/**
 * XML text escaping for element content. `&`, `<` and `>` are all replaced (`&` first, so an already
 * escaped entity is not double-escaped); `'` and `"` need no escaping in element text. Escaping `>`
 * is not strictly required in content but is the conventional, always-safe choice and is what the
 * code does, so the comment now matches it (N3).
 */
export function escapeXmlText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// The four bank references (MsgId, PmtInfId, InstrId, EndToEndId) are minted ONCE, at batch creation,
// and FROZEN on the rows; the XML is built only from the stored values. The minting rules, the SIX
// limits they were verified against and the reason (a restore re-mints every id) live in the leaf
// module `./pain001Refs.ts`, re-exported here so existing importers keep their names.
export { toReferenceSafe, REFERENCE_MAX_LEN, compactReference } from './pain001Refs.js';

/**
 * The Swiss "BC number" (bank clearing number, the SAME 5-digit field SIX calls the IID), extracted
 * from a CH/LI IBAN's positions 5-9 (chars 4..9, 0-indexed): `CH93 00762 011623852957` -> `00762`.
 * This is how `DbtrAgt`'s mandatory `ClrSysMmbId`/`MmbId` is resolved WITHOUT a stored BIC: the
 * Implementation Guideline states the Creditor Agent may be omitted and derived from the IBAN, and
 * the same derivation is exactly what a Swiss bank does with the debtor's own IBAN at execution.
 * Returns null for anything that is not a 21-character CH/LI IBAN.
 */
export function swissBcNumberFromIban(iban: string): string | null {
  const normalized = iban.replace(/\s+/g, '').toUpperCase();
  if (normalized.length !== 21) return null;
  if (!normalized.startsWith('CH') && !normalized.startsWith('LI')) return null;
  return normalized.slice(4, 9);
}

// --- setCreditorBankProfile -----------------------------------------------------------------------

export interface SetCreditorBankProfileInput {
  vendorId: string;
  iban: string;
  idempotencyKey: string;
}

interface VendorRow {
  id: string;
  name: string;
  party_role: string;
  archived: number;
  merged_into_id: string | null;
}

/** The vendor, §H-TENANT, merge-tombstone-aware exactly as A14/A17 resolve a counterparty. */
function resolveVendorForProfile(ctx: WorkspaceContext, vendorId: unknown): VendorRow | Result {
  if (typeof vendorId !== 'string' || vendorId.length === 0) {
    return err('needs_vendor', { field: 'vendorId', reason: 'missing' });
  }
  const row = ctx.store.db
    .prepare('SELECT id, name, party_role, archived, merged_into_id FROM contact WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, vendorId) as VendorRow | undefined;
  if (row === undefined) return err('needs_vendor', { field: 'vendorId', reason: 'unknown' });
  if (row.merged_into_id !== null) {
    return err('needs_vendor', {
      field: 'vendorId',
      reason: 'merged',
      vendorId,
      survivorId: resolveContactRef(ctx, vendorId)?.id ?? row.merged_into_id,
    });
  }
  if (row.archived === 1) return err('needs_vendor', { field: 'vendorId', reason: 'archived' });
  if (row.party_role !== 'vendor' && row.party_role !== 'both') {
    return err('needs_vendor', { field: 'vendorId', reason: 'party_role', partyRole: row.party_role });
  }
  return row;
}

/**
 * Store, or correct, the IBAN A18 pays a vendor at (§H-ENUM finding 1 above). ONE row per vendor,
 * upserted. `set_creditor_bank_profile` is a D65 leg-(f) verb: it decides who a batch's money
 * ultimately reaches, exactly as `update_bank_account`/`set_creditor_profile` already do for the
 * WORKSPACE's own accounts, so it is on the automation denylist (`core/automation/denylist.ts`)
 * for the identical reason.
 */
export function setCreditorBankProfile(ctx: WorkspaceContext, input: SetCreditorBankProfileInput): Result {
  const guard = requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;

  const scopedKey = JSON.stringify(['set_creditor_bank_profile', input.vendorId, input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'set_creditor_bank_profile');
  if (replayed !== undefined) return replayed;

  const vendor = resolveVendorForProfile(ctx, input.vendorId);
  if ('ok' in vendor) return vendor;

  const validated = validateIban(input.iban);
  if (!validated.ok) return validated;
  const iban = validated.iban as string;
  const isQrIban = validated.isQrIban === true;

  return ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'set_creditor_bank_profile', () =>
    writeCreditorIban(ctx, vendor.id, iban, isQrIban, isGovernedSeat(ctx.store, ctx.actor) ? 'agent' : 'person'),
  );
}

/**
 * D237 THE ONE IBAN WRITER (kr-ven-iban-history, Fehler; kr-ven-iban-approve; kr-ven-new-confirm;
 * kr-use-capture-iban). Every IBAN a supplier gets passes here and leaves one append-only
 * `creditor_bank_profile_change` row with the old and the new IBAN, who and when.
 *
 *  - No profile yet: the IBAN is stored. It is payable at once unless `vendors.new_iban_confirm` asks for a
 *    confirmation or the source is an agent (decision 4: from the agent always a proposal).
 *  - The same IBAN: nothing changes (`unchanged`).
 *  - Another IBAN: a person under `vendors.iban_change_confirm = direct` changes it at once (`applied`);
 *    otherwise (the default, an agent, a QR-bill) it waits as `pending_iban` until a person confirms it
 *    (`confirm_creditor_iban`). The paying IBAN stays the old one, and a run refuses the supplier's bills
 *    (`iban_change_pending`) until the person decides, so no run pays either IBAN by accident.
 */
function writeCreditorIban(
  ctx: WorkspaceContext,
  vendorId: string,
  iban: string,
  isQrIban: boolean,
  source: 'person' | 'agent' | 'capture',
): Result {
  const at = ctx.clock.now();
  const existing = ctx.store.db
    .prepare('SELECT id, iban, pending_iban FROM creditor_bank_profile WHERE workspace_id = ? AND contact_id = ?')
    .get(ctx.workspaceId, vendorId) as { id: string; iban: string; pending_iban: string | null } | undefined;
  const history = (oldIban: string | null, outcome: string): void => {
    ctx.store.db
      .prepare(
        `INSERT INTO creditor_bank_profile_change (id, workspace_id, contact_id, old_iban, new_iban, outcome, source, actor, at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(ctx.ids.next('cbpc'), ctx.workspaceId, vendorId, oldIban, iban, outcome, source, ctx.actor, at);
  };
  if (existing === undefined) {
    const id = ctx.ids.next('cbp');
    const confirmed = source === 'person' && getSetting<string>(ctx, 'vendors.new_iban_confirm') !== 'confirm';
    ctx.store.db
      .prepare(
        `INSERT INTO creditor_bank_profile (id, workspace_id, contact_id, iban, is_qr_iban, updated_by, updated_at, confirmed)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, ctx.workspaceId, vendorId, iban, isQrIban ? 1 : 0, ctx.actor, at, confirmed ? 1 : 0);
    history(null, confirmed ? 'created' : 'proposed');
    ctx.audit.record({ entityKind: 'creditor_bank_profile', entityId: id, action: 'create', actor: ctx.actor, at });
    return ok({ creditorBankProfileId: id, vendorId, iban, isQrIban, status: confirmed ? 'created' : 'proposed', pendingConfirmation: !confirmed });
  }
  if (existing.iban === iban) {
    return ok({ creditorBankProfileId: existing.id, vendorId, iban, isQrIban, status: 'unchanged', pendingConfirmation: false });
  }
  const direct = source === 'person' && getSetting<string>(ctx, 'vendors.iban_change_confirm') === 'direct';
  if (direct) {
    ctx.store.db
      .prepare(
        `UPDATE creditor_bank_profile SET iban = ?, is_qr_iban = ?, updated_by = ?, updated_at = ?,
                pending_iban = NULL, pending_is_qr_iban = NULL, pending_by = NULL, pending_at = NULL, pending_source = NULL
          WHERE id = ?`,
      )
      .run(iban, isQrIban ? 1 : 0, ctx.actor, at, existing.id);
    history(existing.iban, 'applied');
    ctx.audit.record({ entityKind: 'creditor_bank_profile', entityId: existing.id, action: 'update', actor: ctx.actor, at });
    return ok({ creditorBankProfileId: existing.id, vendorId, iban, isQrIban, previousIban: existing.iban, status: 'applied', pendingConfirmation: false });
  }
  if (existing.pending_iban === iban) {
    return ok({ creditorBankProfileId: existing.id, vendorId, iban: existing.iban, proposedIban: iban, status: 'proposed', pendingConfirmation: true });
  }
  ctx.store.db
    .prepare(
      `UPDATE creditor_bank_profile SET pending_iban = ?, pending_is_qr_iban = ?, pending_by = ?, pending_at = ?, pending_source = ?
        WHERE id = ?`,
    )
    .run(iban, isQrIban ? 1 : 0, ctx.actor, at, source, existing.id);
  history(existing.iban, 'proposed');
  ctx.audit.record({ entityKind: 'creditor_bank_profile', entityId: existing.id, action: 'propose', actor: ctx.actor, at });
  return ok({ creditorBankProfileId: existing.id, vendorId, iban: existing.iban, proposedIban: iban, status: 'proposed', pendingConfirmation: true });
}

/**
 * D237 (kr-use-capture-iban): the IBAN a QR-bill names, offered to its supplier through the one writer.
 * A governed seat's capture is an agent proposal. Called inside `capture_commit`'s transaction.
 */
export function proposeCreditorIbanFromCapture(ctx: WorkspaceContext, vendorId: string, ibanRaw: string): Result {
  const validated = validateIban(ibanRaw);
  if (!validated.ok) return validated;
  return writeCreditorIban(ctx, vendorId, validated.iban as string, validated.isQrIban === true, isGovernedSeat(ctx.store, ctx.actor) ? 'agent' : 'capture');
}

export interface ConfirmCreditorIbanInput {
  vendorId: string;
  /** true releases the waiting IBAN (or the unconfirmed first one), false turns the proposal down. */
  confirm: boolean;
  /** The IBAN being decided, as the person saw it. A different IBAN waiting now is refused `iban_changed`, so an
   *  approved proposal never confirms an IBAN that arrived after it (the Vorschlag pin, D237). */
  iban: string;
  idempotencyKey: string;
}

/**
 * D237 (kr-ven-iban-approve, kr-ven-new-confirm): a PERSON releases or rejects a waiting IBAN. Refused to a
 * governed seat (`person_only`): an agent never confirms where money goes. History rows `confirmed` or
 * `rejected`.
 */
export function confirmCreditorIban(ctx: WorkspaceContext, input: ConfirmCreditorIbanInput): Result {
  const guard = requireString(input.vendorId, 'vendorId') ?? requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  if (typeof input.confirm !== 'boolean') return err('invalid_input', { field: 'confirm' });
  if (isGovernedSeat(ctx.store, ctx.actor)) {
    return err('person_only', { reason: 'a person confirms the IBAN a supplier is paid at; an agent may only propose one' });
  }
  const scopedKey = JSON.stringify(['confirm_creditor_iban', input.vendorId, input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'confirm_creditor_iban');
  if (replayed !== undefined) return replayed;
  const vendor = resolveVendorForProfile(ctx, input.vendorId);
  if ('ok' in vendor) return vendor;
  const row = ctx.store.db
    .prepare('SELECT id, iban, confirmed, pending_iban, pending_is_qr_iban FROM creditor_bank_profile WHERE workspace_id = ? AND contact_id = ?')
    .get(ctx.workspaceId, vendor.id) as { id: string; iban: string; confirmed: number; pending_iban: string | null; pending_is_qr_iban: number | null } | undefined;
  if (row === undefined) return err('needs_creditor_iban', { vendorId: vendor.id });
  if (row.pending_iban === null && row.confirmed === 1) return err('nothing_to_confirm', { vendorId: vendor.id, iban: row.iban });
  const deciding = row.pending_iban ?? row.iban;
  const named = typeof input.iban === 'string' ? input.iban.replace(/\s+/g, '').toUpperCase() : '';
  if (named === '') return err('invalid_input', { field: 'iban', reason: 'name the IBAN you decide on' });
  if (named !== deciding.replace(/\s+/g, '').toUpperCase()) {
    return err('iban_changed', { vendorId: vendor.id, waitingIban: deciding, namedIban: named, hint: 'the IBAN waiting now is not the one you decided on: read the profile again' });
  }
  return ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'confirm_creditor_iban', () => {
    const at = ctx.clock.now();
    const history = (oldIban: string | null, newIban: string, outcome: string): void => {
      ctx.store.db
        .prepare(
          `INSERT INTO creditor_bank_profile_change (id, workspace_id, contact_id, old_iban, new_iban, outcome, source, actor, at)
           VALUES (?, ?, ?, ?, ?, ?, 'person', ?, ?)`,
        )
        .run(ctx.ids.next('cbpc'), ctx.workspaceId, vendor.id, oldIban, newIban, outcome, ctx.actor, at);
    };
    if (row.pending_iban !== null) {
      if (input.confirm) {
        ctx.store.db
          .prepare(
            `UPDATE creditor_bank_profile SET iban = pending_iban, is_qr_iban = COALESCE(pending_is_qr_iban, 0), confirmed = 1,
                    updated_by = ?, updated_at = ?, pending_iban = NULL, pending_is_qr_iban = NULL, pending_by = NULL,
                    pending_at = NULL, pending_source = NULL WHERE id = ?`,
          )
          .run(ctx.actor, at, row.id);
      } else {
        ctx.store.db
          .prepare('UPDATE creditor_bank_profile SET pending_iban = NULL, pending_is_qr_iban = NULL, pending_by = NULL, pending_at = NULL, pending_source = NULL WHERE id = ?')
          .run(row.id);
      }
      history(row.iban, row.pending_iban, input.confirm ? 'confirmed' : 'rejected');
    } else {
      // An unconfirmed FIRST IBAN (vendors.new_iban_confirm, or proposed by an agent): confirm or reject it.
      if (input.confirm) ctx.store.db.prepare('UPDATE creditor_bank_profile SET confirmed = 1, updated_by = ?, updated_at = ? WHERE id = ?').run(ctx.actor, at, row.id);
      history(null, row.iban, input.confirm ? 'confirmed' : 'rejected');
    }
    ctx.audit.record({ entityKind: 'creditor_bank_profile', entityId: row.id, action: input.confirm ? 'confirm' : 'reject', actor: ctx.actor, at });
    return ok({ vendorId: vendor.id, confirmed: input.confirm, bankProfile: creditorBankProfileView(ctx, vendor.id) });
  });
}

export interface SetCreditorPaymentOptionsInput {
  vendorId: string;
  /** The supplier collects by direct debit (LSV+, CH-DD): its bills stay out of every run (kr-pay-direct-debit). */
  directDebit?: boolean;
  /** A Zahlungssperre on the supplier with its reason; null lifts it (kr-pay-hold-vendor). */
  paymentHold?: string | null;
  idempotencyKey: string;
}

/** D237 (kr-pay-direct-debit, kr-pay-hold-vendor): how a supplier is paid, beside its IBAN. */
export function setCreditorPaymentOptions(ctx: WorkspaceContext, input: SetCreditorPaymentOptionsInput): Result {
  const guard = requireString(input.vendorId, 'vendorId') ?? requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  if (input.directDebit !== undefined && typeof input.directDebit !== 'boolean') return err('invalid_input', { field: 'directDebit' });
  if (input.paymentHold !== undefined && input.paymentHold !== null && (typeof input.paymentHold !== 'string' || input.paymentHold.trim() === '')) {
    return err('needs_reason', { field: 'paymentHold' });
  }
  const scopedKey = JSON.stringify(['set_creditor_payment_options', input.vendorId, input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'set_creditor_payment_options');
  if (replayed !== undefined) return replayed;
  const vendor = resolveVendorForProfile(ctx, input.vendorId);
  if ('ok' in vendor) return vendor;
  const row = readCreditorProfile(ctx, vendor.id);
  if (row === undefined) return err('needs_creditor_iban', { vendorId: vendor.id, hint: 'store the supplier IBAN first (set_creditor_bank_profile)' });
  return ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'set_creditor_payment_options', () => {
    if (input.directDebit !== undefined) ctx.store.db.prepare('UPDATE creditor_bank_profile SET direct_debit = ? WHERE id = ?').run(input.directDebit ? 1 : 0, row.id);
    if (input.paymentHold !== undefined) ctx.store.db.prepare('UPDATE creditor_bank_profile SET payment_hold_reason = ? WHERE id = ?').run(input.paymentHold === null ? null : input.paymentHold.trim(), row.id);
    ctx.audit.record({ entityKind: 'creditor_bank_profile', entityId: row.id, action: 'update', actor: ctx.actor, at: ctx.clock.now() });
    return ok({ vendorId: vendor.id, bankProfile: creditorBankProfileView(ctx, vendor.id) });
  });
}

/** D237: a supplier's bank profile with its history, for `get_creditor_bank_profile` and the echoes. */
export function creditorBankProfileView(ctx: WorkspaceContext, vendorId: string): Record<string, unknown> | null {
  const row = ctx.store.db
    .prepare('SELECT * FROM creditor_bank_profile WHERE workspace_id = ? AND contact_id = ?')
    .get(ctx.workspaceId, vendorId) as Record<string, unknown> | undefined;
  if (row === undefined) return null;
  const history = ctx.store.db
    .prepare('SELECT old_iban, new_iban, outcome, source, actor, at FROM creditor_bank_profile_change WHERE workspace_id = ? AND contact_id = ? ORDER BY at, rowid')
    .all(ctx.workspaceId, vendorId) as Record<string, unknown>[];
  return {
    vendorId,
    iban: row.iban,
    isQrIban: row.is_qr_iban === 1,
    confirmed: row.confirmed === 1,
    pendingIban: row.pending_iban ?? null,
    pendingBy: row.pending_by ?? null,
    pendingAt: row.pending_at ?? null,
    pendingSource: row.pending_source ?? null,
    directDebit: row.direct_debit === 1,
    paymentHold: row.payment_hold_reason ?? null,
    updatedBy: row.updated_by,
    updatedAt: row.updated_at,
    history: history.map((h) => ({ oldIban: h.old_iban, newIban: h.new_iban, outcome: h.outcome, source: h.source, actor: h.actor, at: h.at })),
  };
}

/** D237: read one supplier's bank profile and its IBAN history (kr-ven-iban-history). */
export function getCreditorBankProfile(ctx: WorkspaceContext, input: { vendorId: string }): Result {
  const guard = requireString(input.vendorId, 'vendorId');
  if (guard) return guard;
  const vendor = resolveVendorForProfile(ctx, input.vendorId);
  if ('ok' in vendor) return vendor;
  return ok({ bankProfile: creditorBankProfileView(ctx, vendor.id) });
}

interface CreditorProfileRow {
  id: string;
  iban: string;
  is_qr_iban: number;
  confirmed: number;
  pending_iban: string | null;
  direct_debit: number;
  payment_hold_reason: string | null;
  updated_at: string;
}

function readCreditorProfile(ctx: WorkspaceContext, vendorId: string): CreditorProfileRow | undefined {
  return ctx.store.db
    .prepare('SELECT id, iban, is_qr_iban, confirmed, pending_iban, direct_debit, payment_hold_reason, updated_at FROM creditor_bank_profile WHERE workspace_id = ? AND contact_id = ?')
    .get(ctx.workspaceId, vendorId) as CreditorProfileRow | undefined;
}

/** The last 4 characters of an IBAN, for display without exposing the whole number needlessly. */
function maskIban(iban: string): string {
  return iban.length <= 4 ? iban : `•••• ${iban.slice(-4)}`;
}

// --- listPayableOpenItems --------------------------------------------------------------------------

export interface ListPayableOpenItemsInput {
  dueBy?: string;
  vendorId?: string;
}

/**
 * The live (draft or generated) run a bill is an item of, or null. Exported for A39's `open_item` guard:
 * a bill a live run pays is settled by that run, never a second time from a bank line (spec §4.3).
 */
export function liveBatchOfBill(ctx: WorkspaceContext, vendorBillId: string): string | null {
  return liveBatchFor(ctx, vendorBillId);
}

/** Is this vendor bill already sitting in a LIVE batch (draft or generated, not yet paid)? */
function liveBatchFor(ctx: WorkspaceContext, vendorBillId: string): string | null {
  const row = ctx.store.db
    .prepare(
      `SELECT pb.id AS batch_id FROM payment_batch_item pbi
         JOIN payment_batch pb ON pb.id = pbi.batch_id AND pb.workspace_id = pbi.workspace_id
        WHERE pbi.workspace_id = ? AND pbi.vendor_bill_id = ? AND pb.status IN ('draft', 'generated')`,
    )
    .get(ctx.workspaceId, vendorBillId) as { batch_id: string } | undefined;
  return row?.batch_id ?? null;
}

/** A17's open Kreditoren, read through A17's OWN read model (P5), plus what A18 adds: payability. */
export function listPayableOpenItems(ctx: WorkspaceContext, input: ListPayableOpenItemsInput = {}): Result {
  const guard = optionalDate(input.dueBy, 'dueBy') ?? optionalId(input.vendorId, 'vendorId');
  if (guard) return guard;

  // C7: every open bill, no ceiling: a ceiling cut over every posted bill dropped the oldest open ones.
  const listed = listVendorBills(
    ctx,
    { status: 'posted', ...(input.vendorId !== undefined ? { vendorId: input.vendorId } : {}) },
    { openOnly: true },
  );
  if (!listed.ok) return listed;

  const bills = (listed.bills as ReadonlyArray<Record<string, unknown>>).filter((b) => isPayable(b, input.dueBy));

  const items = bills.map((b) => {
    const vendorId = b.vendorId as string;
    const profile = readCreditorProfile(ctx, vendorId);
    // D237: the stated reference first, the same rule the draft applies (classifyBillReference).
    const classified = classifyBillReference(b as BillReferenceFields);
    return {
      billId: b.id as string,
      vendorId,
      vendorName: b.vendorName as string | null,
      currency: b.currency as string,
      amountMinor: b.openMinor as number,
      dueDate: b.dueDate as string | null,
      vendorReference: b.vendorReference as string | null,
      hasCreditorProfile: profile !== undefined,
      // F7: an agent that wrote a creditor profile must be able to read back the full IBAN it stored,
      // not only a four-character mask, before it commits a batch to that destination.
      creditorIban: profile === undefined ? null : profile.iban,
      creditorIbanMasked: profile === undefined ? null : maskIban(profile.iban),
      isQrIban: profile === undefined ? null : profile.is_qr_iban === 1,
      referenceKind: classified.kind,
      referenceValid: classified.valid,
      batchable: BATCHABLE_CURRENCIES.has(b.currency as string) && payBlock(ctx, b, profile) === null,
      alreadyBatchedInto: liveBatchFor(ctx, b.id as string),
      matchGate: matchPayGate(ctx.store.db, ctx.workspaceId, b.id as string), // D236 ek-use-pay-gate (match slice)
      // D237: why a bill cannot go into a run, in one code (kr-pay-hold-bill, kr-pay-hold-vendor,
      // kr-pay-direct-debit, kr-ven-iban-approve, kr-ven-new-confirm), null when nothing stands in the way.
      blockedBy: payBlock(ctx, b, profile),
      holdReason: (b.holdReason as string | null) ?? null,
      directDebit: profile?.direct_debit === 1,
      ibanPending: profile?.pending_iban ?? null,
      paymentReferenceKind: (b.paymentReferenceKind as string | null) ?? null,
      paymentReference: (b.paymentReference as string | null) ?? null,
      paymentMessage: (b.paymentMessage as string | null) ?? null,
      openMinor: b.openMinor as number,
    };
  });

  return ok({ items, total: items.length, asOf: listed.asOf, baseCurrency: listed.baseCurrency });
}

/**
 * D237: what keeps a payable bill out of a run, or null. ONE rule, read by `list_payable` (to show it) and
 * by `create_payment_batch` (to refuse it): a hold on the bill, a supplier that collects by direct debit,
 * a hold on the supplier under `creditor_payments.vendor_hold = honor`, an IBAN change waiting for a
 * person, an unconfirmed first IBAN.
 */
function payBlock(
  ctx: WorkspaceContext,
  b: Record<string, unknown>,
  profile: CreditorProfileRow | undefined,
): 'bill_on_hold' | 'direct_debit_supplier' | 'vendor_on_hold' | 'iban_change_pending' | 'iban_unconfirmed' | null {
  if (typeof b.holdReason === 'string' && b.holdReason.length > 0) return 'bill_on_hold';
  if (profile === undefined) return null;
  if (profile.direct_debit === 1) return 'direct_debit_supplier';
  if (profile.payment_hold_reason !== null && getSetting<string>(ctx, 'creditor_payments.vendor_hold') === 'honor') return 'vendor_on_hold';
  if (profile.pending_iban !== null) return 'iban_change_pending';
  if (profile.confirmed !== 1) return 'iban_unconfirmed';
  return null;
}

/** The ONE rule `listPayableOpenItems` and `countPayableOpenItems` share: a posted bill still open, due by `dueBy`. */
function isPayable(b: Record<string, unknown>, dueBy: string | undefined): boolean {
  const openMinor = b.openMinor as number;
  if (openMinor <= 0) return false;
  if (dueBy !== undefined) {
    const dueDate = b.dueDate as string | null;
    if (dueDate === null || dueDate > dueBy) return false;
  }
  return true;
}

/**
 * D211: how many bills `listPayableOpenItems({})` lists, without the per-bill creditor profile and
 * reference reads the list adds (the area figure needs the number, not the rows). Same A17 source, same
 * rule, so it equals the list's `total` by construction. An A17 refusal comes back as A17's own result
 * (the area figures land it in `failed`, never as a zero).
 */
export function countPayableOpenItems(ctx: WorkspaceContext): Result {
  const listed = listVendorBills(ctx, { status: 'posted' }, { openOnly: true });
  if (!listed.ok) return listed;
  const n = (listed.bills as ReadonlyArray<Record<string, unknown>>).filter((b) => isPayable(b, undefined)).length;
  return ok({ n });
}

// --- createPaymentBatch --------------------------------------------------------------------------

export interface CreatePaymentBatchInput {
  bankAccountId: string;
  /** The bills to pay in full. Either this, or `items`, or both (a bill at most once). */
  itemIds?: string[];
  /** D237 (kr-pay-partial): a bill with the part to pay now; absent `amountMinor`, the open amount. */
  items?: { vendorBillId: string; amountMinor?: number; skontoMinor?: number; skontoReason?: string; executionDate?: string }[];
  executionDate: string;
  /** D237 (kr-pay-debit-ccy): the person confirms the bank converts a run in another currency than the account. */
  confirmConversion?: boolean;
  idempotencyKey: string;
}

interface PreparedItem {
  /** D237 (kr-ch-address): the creditor's structured address as the file carries it, snapshotted like the name. */
  creditorAddress: CreditorAddress | null;
  /** D237 / A48 (kr-pay-skonto): the NET Skonto the run's payment takes; the transfer pays open less it and its Vorsteuer. */
  skontoMinor: number;
  skontoReason?: string | undefined;
  /** D237: the AddtlRmtInf (beside a structured reference) or nothing. */
  message: string | null;
  /** D237 (kr-pay-date-per-bill): the item's own execution date, or null for the run's. */
  executionDate: string | null;
  openMinor: number;
  billId: string;
  vendorId: string;
  amountMinor: number;
  currency: string;
  creditorIban: string;
  isQrIban: boolean;
  referenceKind: 'qrr' | 'scor' | 'none';
  referenceValue: string | null;
  /** The Cdtr/Nm to snapshot (D148): the vendor's name, a merge tombstone followed to its survivor. */
  creditorName: string;
}

function prepareBatchItems(
  ctx: WorkspaceContext,
  selection: readonly { billId: string; amountMinor?: number | undefined; skontoMinor?: number | undefined; skontoReason?: string | undefined; executionDate?: string | undefined }[],
  runExecutionDate: string,
  ledgerAccountId: string,
): PreparedItem[] | Result {
  const prepared: PreparedItem[] = [];
  let batchCurrency: string | null = null;

  for (const { billId, amountMinor: askedAmount, skontoMinor: askedSkonto, skontoReason, executionDate: itemDate } of selection) {
    const executionDate = itemDate ?? runExecutionDate;
    let askedMinor = askedAmount;
    const open = openBillOf(ctx, billId);
    if ('refusal' in open) return open.refusal.result;
    const bill = open.bill;
    const openMinor = bill.openMinor as number;
    // D237 / A48 (kr-pay-skonto): the transfer pays the open amount less the net Skonto and its Vorsteuer; the
    // plan A14 will book at mark paid is checked now (window, terms, full settlement), so a run never carries a
    // Skonto its settlement would refuse.
    const skontoMinor = askedSkonto ?? 0;
    if (!Number.isSafeInteger(skontoMinor) || skontoMinor < 0) {
      return err('invalid_input', { field: 'items.skontoMinor', vendorBillId: billId });
    }
    if (skontoMinor > 0) {
      const vat = purchaseSkontoVatMinor(ctx, billId, skontoMinor, executionDate, skontoReason);
      if (typeof vat !== 'number') return vat;
      askedMinor ??= openMinor - skontoMinor - vat;
      const refusal = planRefusal(ctx, {
        direction: 'outgoing',
        date: executionDate,
        amountMinor: askedMinor,
        currency: bill.currency as string,
        bankAccountId: ledgerAccountId,
        counterpartyKind: 'supplier',
        allocations: [{ vendorBillId: billId, amountMinor: askedMinor, skontoMinor, ...(skontoReason !== undefined ? { skontoReason } : {}) }],
        intent: PAYMENT_INTENTS.record,
        // A plan only (nothing is written), so a constant key: a derived one would read as an inner write (K1).
        idempotencyKey: 'skonto-plan-check',
      });
      if (refusal !== null) return refusal;
    }
    // D237 (kr-pay-partial): a part of the open amount, never more and never nothing.
    if (askedMinor !== undefined && (!Number.isSafeInteger(askedMinor) || askedMinor <= 0 || askedMinor > openMinor)) {
      return err('invalid_amount', { vendorBillId: billId, amountMinor: askedMinor, openMinor, reason: 'a part of the open amount: more than 0 and at most what is open' });
    }
    const currency = bill.currency as string;
    if (batchCurrency === null) batchCurrency = currency;
    else if (batchCurrency !== currency) {
      return err('mixed_currency', { expected: batchCurrency, found: currency, vendorBillId: billId });
    }
    // D237: every rule that refuses ONE bill whatever else the run holds is one function (payeeOfBill), the
    // same the liquidity plan's draft asks (billRunRefusal), so a line it calls draftable is never refused here.
    const payee = payeeOfBill(ctx, billId, bill);
    if ('refusal' in payee) return payee.refusal.result;
    prepared.push({
      ...payee,
      executionDate: itemDate ?? null,
      billId,
      openMinor,
      amountMinor: askedMinor ?? openMinor,
      skontoMinor,
      skontoReason,
      currency,
    });
  }

  return prepared;
}

/**
 * §H-ENUM: why a payment run refuses ONE bill whatever else the run holds. The codes are the per-bill rules of
 * `prepareBatchItems`, named for the liquidity plan's `notDrafted` (A40): `no_longer_open` (not found, not
 * posted, nothing open), the D237 pay blocks, the D236 match hold, the creditor name, IBAN and reference rules,
 * and the SPS text and address rules (`text_too_long` whatever `creditor_payments.text_outside_charset` says,
 * `text_outside_charset` under `refuse`, `invalid_creditor_address` for any refused part of the address). The
 * run-level checks (the part paid, the Skonto plan, a second currency in one run, the run's date) are not here.
 * Under `creditor_payments.date_per_bill = on` an item's own date is checked per bill in `createPaymentBatch`; the
 * liquidity plan's draft names each item's date (the plan's, a clearing day), so that check never refuses it.
 */
export const BILL_RUN_REFUSALS = [
  'no_longer_open',
  'unsupported_currency',
  'already_batched',
  'match_variance_held',
  'creditor_name_missing',
  'needs_creditor_iban',
  'bill_on_hold',
  'direct_debit_supplier',
  'vendor_on_hold',
  'iban_change_pending',
  'iban_unconfirmed',
  'invalid_scor_reference',
  'needs_qrr_reference',
  'invalid_reference',
  'text_too_long',
  'text_outside_charset',
  'invalid_creditor_address',
] as const;
export type BillRunRefusalCode = (typeof BILL_RUN_REFUSALS)[number];

/** One bill refused: the code a reader sorts by, and the very refusal `create_payment_batch` returns for it. */
export interface BillRunRefusal {
  code: BillRunRefusalCode;
  result: Err;
}

/** What the file carries for one bill's creditor, once every per-bill rule passed. */
type PreparedPayee = Pick<PreparedItem, 'vendorId' | 'creditorName' | 'creditorAddress' | 'creditorIban' | 'isQrIban' | 'referenceKind' | 'referenceValue' | 'message'>;

const refuse = (code: BillRunRefusalCode, result: Err): { refusal: BillRunRefusal } => ({ refusal: { code, result } });

/** A paymentText refusal by its kind: too long (any setting) or a character outside the SPS set (`refuse`). */
const textCode = (refused: Record<string, unknown>): BillRunRefusalCode => (refused.reason === 'too_long' ? 'text_too_long' : 'text_outside_charset');

/** The bill as A17 reads it, if a run may still pay it: found, posted, something open. */
function openBillOf(ctx: WorkspaceContext, billId: string): { bill: Record<string, unknown> } | { refusal: BillRunRefusal } {
  const got = getVendorBill(ctx, { vendorBillId: billId });
  if (!got.ok) return refuse('no_longer_open', err('not_found', { vendorBillId: billId }));
  const bill = got.vendorBill as Record<string, unknown>;
  if (bill.status !== 'posted') {
    return refuse('no_longer_open', err('not_payable', { vendorBillId: billId, reason: 'not_posted', status: bill.status }));
  }
  if ((bill.openMinor as number) <= 0) {
    return refuse('no_longer_open', err('not_payable', { vendorBillId: billId, reason: 'already_settled' }));
  }
  return { bill };
}

/**
 * The per-bill rules of a payment run (D237, D236, D148): the bill's creditor as the file carries it, or why the
 * run refuses this bill whatever else it holds. ONE function, read by `prepareBatchItems` (to build the run) and
 * by `billRunRefusal` (the liquidity plan's draft, A40), so the two never disagree on a bill.
 */
function payeeOfBill(ctx: WorkspaceContext, billId: string, bill: Record<string, unknown>): PreparedPayee | { refusal: BillRunRefusal } {
  const currency = bill.currency as string;
  if (!BATCHABLE_CURRENCIES.has(currency)) {
    return refuse('unsupported_currency', err('unsupported_currency', { vendorBillId: billId, currency, allowed: [...BATCHABLE_CURRENCIES] }));
  }

  const existingBatch = liveBatchFor(ctx, billId);
  if (existingBatch !== null) {
    return refuse('already_batched', err('already_batched', { vendorBillId: billId, batchId: existingBatch }));
  }
  const held = matchHoldRefusal(ctx.store.db, ctx.workspaceId, billId); // D236 ek-use-pay-gate (match slice)
  if (held !== undefined) return refuse('match_variance_held', held);

  const vendorId = bill.vendorId as string;
  // D148 (G04 critic merge note): the creditor name is snapshotted into the file the bank receives, so
  // a vendor without one is REFUSED here. The old renderer fell back to the vendor's database id, and a
  // surrogate id must never reach a bank as a creditor name (a restore would also rewrite it).
  const creditorName = resolveContactRef(ctx, vendorId)?.name ?? null;
  if (creditorName === null || isBlankName(creditorName)) {
    return refuse('creditor_name_missing', err('creditor_name_missing', {
      vendorBillId: billId,
      vendorId,
      reason: 'vendor_unnamed',
      hint: 'give this vendor a name in the contacts before batching this bill',
    }));
  }
  const profile = readCreditorProfile(ctx, vendorId);
  if (profile === undefined) {
    return refuse('needs_creditor_iban', err('needs_creditor_iban', {
      vendorBillId: billId,
      vendorId,
      hint: 'call set_creditor_bank_profile with this vendor and their IBAN before batching this bill',
    }));
  }
  const blocked = payBlock(ctx, bill, profile);
  if (blocked !== null) {
    return refuse(blocked, err(blocked, {
      vendorBillId: billId,
      vendorId,
      ...(blocked === 'bill_on_hold' ? { holdReason: bill.holdReason } : {}),
      ...(blocked === 'vendor_on_hold' ? { holdReason: profile.payment_hold_reason } : {}),
      ...(blocked === 'iban_change_pending' ? { pendingIban: profile.pending_iban, hint: 'confirm or reject the new IBAN (confirm_creditor_iban) first' } : {}),
      ...(blocked === 'iban_unconfirmed' ? { hint: 'confirm the supplier IBAN (confirm_creditor_iban) first' } : {}),
      ...(blocked === 'direct_debit_supplier' ? { hint: 'this supplier collects by direct debit; the bank line settles the bill' } : {}),
    }));
  }
  const isQrIban = profile.is_qr_iban === 1;

  // D237 (kr-use-capture-ref, kr-pay-invalid-scor): the bill's own payment reference wins (the capture or a
  // person stated it and it was checked then); a bill written before D237 classifies its invoice number as
  // it always did. Whether the reference is refused is ONE rule (billReferenceRefusal): an RF reference
  // failing its check digits is never sent as free text.
  const message = (bill.paymentMessage as string | null) ?? null;
  // A stated reference is checked again (classifyBillReference): one stored before 13.12.2026 may be the
  // all-zero QRR SIX forbids (IG v2.3 ch. 2.12.1), which generate_pain001 would refuse only after release.
  const refused = billReferenceRefusal(bill as BillReferenceFields, isQrIban);
  const classified = refused?.classified ?? classifyBillReference(bill as BillReferenceFields);
  if (refused?.code === 'invalid_scor_reference') {
    return refuse('invalid_scor_reference', err('invalid_scor_reference', {
      vendorBillId: billId,
      reference: classified.value ?? bill.vendorReference,
      hint: 'the RF reference fails its check digits: correct it (update_vendor_bill_reference) from the paper bill',
    }));
  }
  let referenceKind: 'qrr' | 'scor' | 'none';
  let referenceValue: string | null;
  if (isQrIban) {
    // SIX IG (pain.001) CH16/CH17: a QR-IBAN creditor account MUST carry a QRR reference and MUST
    // NOT carry unstructured remittance. Nothing here invents one.
    if (refused?.code === 'needs_qrr_reference') {
      const zeros = classified.kind === 'qrr' && isAllZeroQrrReference(classified.value ?? '');
      return refuse('needs_qrr_reference', err('needs_qrr_reference', {
        vendorBillId: billId,
        ...(zeros ? { reason: 'qrr_all_zeros' } : {}),
        hint: zeros
          ? 'the stored QR reference is zeros only, which SIX does not allow (IG v2.3); ask the supplier for the bill again and correct it (update_vendor_bill_reference)'
          : "this bill's vendorReference is not a valid QRR; record it as the 27-digit reference printed on the paper QR-bill",
      }));
    }
    referenceKind = 'qrr';
    referenceValue = classified.value;
  } else if (classified.kind === 'scor' && classified.valid) {
    referenceKind = 'scor';
    referenceValue = classified.value;
  } else if (refused?.code === 'invalid_reference') {
    // A QRR reference is only legal against a QR-IBAN (SIX IG CH16). Refused rather than downgraded.
    return refuse('invalid_reference', err('invalid_reference', { vendorBillId: billId, reason: 'qrr_reference_on_plain_iban' }));
  } else {
    referenceKind = 'none';
    // SIX IG: Ustrd is max 140 characters, one occurrence. D237: the QR-bill's message first, else the
    // invoice number, as it always was.
    const text = message ?? (bill.vendorReference as string | null) ?? null;
    referenceValue = text === null ? null : text.slice(0, 140);
  }
  const textRule = getSetting<string>(ctx, 'creditor_payments.text_outside_charset');
  const name = paymentText(creditorName, 70, textRule);
  if ('refused' in name) {
    return refuse(textCode(name.refused), err('text_outside_charset', { vendorBillId: billId, field: 'creditorName', text: creditorName, ...name.refused }));
  }
  const ustrd = referenceKind === 'none' && referenceValue !== null ? paymentText(referenceValue, 140, textRule) : null;
  if (ustrd !== null && 'refused' in ustrd) {
    return refuse(textCode(ustrd.refused), err('text_outside_charset', { vendorBillId: billId, field: 'message', text: referenceValue, ...ustrd.refused }));
  }
  const addtl = referenceKind !== 'none' && message !== null ? paymentText(message, 140, textRule) : null;
  if (addtl !== null && 'refused' in addtl) {
    return refuse(textCode(addtl.refused), err('text_outside_charset', { vendorBillId: billId, field: 'message', text: message, ...addtl.refused }));
  }

  const address = creditorAddressOf(ctx, vendorId, textRule);
  if (address !== null && 'refused' in address) {
    return refuse('invalid_creditor_address', err(address.refused.error as string, { vendorBillId: billId, vendorId, ...address.refused }));
  }
  return {
    vendorId,
    creditorName: name.text,
    creditorAddress: address,
    creditorIban: profile.iban,
    isQrIban,
    referenceKind,
    referenceValue: ustrd !== null && 'text' in ustrd ? ustrd.text : referenceValue,
    message: addtl !== null && 'text' in addtl ? addtl.text : null,
  };
}

/**
 * D237 / A40: would a payment run refuse this bill whatever else it holds, and why (null: the run takes it).
 * The liquidity plan's draft asks this before it calls `create_payment_batch`, so a line it drafts is never
 * refused by the run, which would roll back every run of the plan draft. It reads what the run reads, through
 * the very function the run builds its items with (`payeeOfBill`), so the two cannot drift apart.
 */
export function billRunRefusal(ctx: WorkspaceContext, billId: string): BillRunRefusal | null {
  const open = openBillOf(ctx, billId);
  if ('refusal' in open) return open.refusal;
  const payee = payeeOfBill(ctx, billId, open.bill);
  return 'refusal' in payee ? payee.refusal : null;
}

/**
 * D237 (kr-ch-text-rules, Fehler): the SIX Swiss Payment Standards character set for pain.001 text
 * (the Latin set the Implementation Guidelines list: letters a to z, digits, space, the punctuation
 * `. , ; : ' + - / ( ) ? * [ ] { } \ ` ´ ~ ! " # % & < > = @ _ $ £ ^` and the Latin-1 letters with
 * diacritics such as ä ö ü è é à ç ñ and their capitals). Umlauts and accents stay; a character outside the set is
 * replaced by a full stop, or the run is refused (`creditor_payments.text_outside_charset`). Never
 * transliterated: `ü` never becomes `ue`. A text longer than its limit (a name 70, a message 140) is refused,
 * never cut silently, because a cut name may name another party.
 */
const SPS_ALLOWED = /[A-Za-z0-9 .,;:'+\-/()?*[\]{}\\`´~!"#%&<>=@_$£^À-ÖØ-öø-ÿŒœŠšŸŽž€]/u;

function paymentText(value: string, max: number, rule: string): { text: string } | { refused: Record<string, unknown> } {
  const chars = [...value.normalize('NFC')];
  const outside = chars.filter((c) => !SPS_ALLOWED.test(c));
  if (outside.length > 0 && rule === 'refuse') return { refused: { characters: [...new Set(outside)], reason: 'outside_sps_charset' } };
  const text = chars.map((c) => (SPS_ALLOWED.test(c) ? c : '.')).join('');
  if (chars.length > max) return { refused: { length: chars.length, max, reason: 'too_long' } };
  return { text };
}

/** D237 (kr-appr-release): whether this run needs a release under `creditor_payments.release_threshold_minor`. */
function needsRelease(ctx: WorkspaceContext, batch: BatchRow, items: readonly BatchItemRow[]): boolean {
  const threshold = getSetting<number>(ctx, 'creditor_payments.release_threshold_minor') ?? 0;
  if (threshold <= 0) return false;
  const currency = items[0]?.currency ?? baseCurrencyOf(ctx);
  if (currency !== baseCurrencyOf(ctx)) return true;
  void batch;
  return items.reduce((n, it) => n + it.amount_minor, 0) > threshold;
}

export interface ReleasePaymentBatchInput {
  batchId: string;
  idempotencyKey: string;
}

/**
 * D237 (kr-appr-release): a person releases a draft run above the threshold, so its file can be made. Under
 * `creditor_payments.release_by_other = on` the person who created the run may not release it. A governed seat
 * never releases (`person_only`): the release is the second pair of eyes. The bank's signature in e-banking stays
 * the control outside TILL.
 */
export function releasePaymentBatch(ctx: WorkspaceContext, input: ReleasePaymentBatchInput): Result {
  const capable = ctx.capabilities.assert('pay');
  if (!capable.ok) return capable;
  const guard = requireString(input.batchId, 'batchId') ?? requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  if (isGovernedSeat(ctx.store, ctx.actor)) {
    return err('person_only', { reason: 'a person releases a payment run; an agent may draft one' });
  }
  const scopedKey = JSON.stringify(['release_payment_batch', input.batchId, input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'release_payment_batch');
  if (replayed !== undefined) return replayed;
  const batch = readBatchRow(ctx, input.batchId);
  if (batch === undefined) return err('not_found', { batchId: input.batchId });
  if (batch.status !== 'draft') return err('invalid_input', { field: 'batchId', reason: 'only a draft run is released', status: batch.status });
  if ((batch.released_at ?? null) !== null) return err('already_released', { batchId: batch.id, releasedBy: batch.released_by ?? null });
  const createdBy = (batch as BatchRow & { created_by?: string | null }).created_by ?? null;
  if (getSetting<string>(ctx, 'creditor_payments.release_by_other') === 'on' && samePerson(ctx.store, ctx.workspaceId, createdBy, ctx.actor)) {
    return err('release_by_creator', { batchId: batch.id, hint: 'another person releases this run' });
  }
  return ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'release_payment_batch', () => {
    ctx.store.db
      .prepare('UPDATE payment_batch SET released_by = ?, released_at = ? WHERE workspace_id = ? AND id = ?')
      .run(ctx.actor, ctx.clock.now(), ctx.workspaceId, batch.id);
    ctx.audit.record({ entityKind: 'payment_batch', entityId: batch.id, action: 'release', actor: ctx.actor, at: ctx.clock.now() });
    return ok({ batchId: batch.id, releasedBy: ctx.actor, batch: batchEcho(ctx, batch.id) });
  });
}

/** D237 (kr-ch-address): a structured postal address, the CH1 order StrtNm, BldgNb, PstCd, TwnNm, Ctry. */
interface CreditorAddress {
  street: string | null;
  houseNo: string | null;
  zip: string | null;
  town: string;
  country: string;
}

/**
 * D237 (kr-ch-address): the supplier's address from the contact, structured, whenever it has a town and a country
 * (TwnNm and Ctry are mandatory in a structured address since November 2025, SIX IG SPS 2025). No town or no
 * country: the file names the creditor only (allowed for type D). The text rules apply as they do to the name; a
 * country that is not two capital letters (ISO 3166-1) is refused.
 */
function creditorAddressOf(
  ctx: WorkspaceContext,
  vendorId: string,
  textRule: string,
): CreditorAddress | { refused: Record<string, unknown> } | null {
  const survivor = resolveContactRef(ctx, vendorId)?.id ?? vendorId;
  const row = ctx.store.db
    .prepare('SELECT address_street, address_house_no, address_zip, address_city, address_country FROM contact WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, survivor) as
    | { address_street: string | null; address_house_no: string | null; address_zip: string | null; address_city: string | null; address_country: string | null }
    | undefined;
  if (row === undefined) return null;
  const town = row.address_city?.trim() ?? '';
  const country = row.address_country?.trim().toUpperCase() ?? '';
  if (town === '' || country === '') return null;
  if (!/^[A-Z]{2}$/.test(country)) return { refused: { error: 'invalid_input', field: 'address.country', country, reason: 'an ISO 3166-1 country code' } };
  const part = (value: string | null, max: number, field: string): string | null | { refused: Record<string, unknown> } => {
    const v = value?.trim() ?? '';
    if (v === '') return null;
    const t = paymentText(v, max, textRule);
    return 'refused' in t ? { refused: { error: 'text_outside_charset', field, text: v, ...t.refused } } : t.text;
  };
  const street = part(row.address_street, 70, 'address.street');
  const houseNo = part(row.address_house_no, 16, 'address.houseNo');
  const zip = part(row.address_zip, 16, 'address.zip');
  const townText = part(town, 35, 'address.town');
  for (const p of [street, houseNo, zip, townText]) if (p !== null && typeof p === 'object') return p;
  return { street: street as string | null, houseNo: houseNo as string | null, zip: zip as string | null, town: townText as string, country };
}

function postalAddressXml(address: CreditorAddress | null): string {
  if (address === null) return '';
  const el = (tag: string, v: string | null) => (v === null ? '' : `<${tag}>${escapeXmlText(v)}</${tag}>`);
  return `<PstlAdr>${el('StrtNm', address.street)}${el('BldgNb', address.houseNo)}${el('PstCd', address.zip)}${el('TwnNm', address.town)}${el('Ctry', address.country)}</PstlAdr>`;
}

/** Read one batch row, §H-TENANT. */
export interface BatchRow {
  id: string;
  workspace_id: string;
  bank_account_id: string;
  execution_date: string;
  status: PaymentBatchStatus;
  ctrl_sum_minor: number | null;
  nb_of_txs: number | null;
  /** The frozen pain.001 MsgId, stamped at creation (NULL only on a row no code path writes). */
  msg_id: string | null;
  /** The frozen pain.001 PmtInfId, stamped at creation alongside `msg_id`. */
  pmt_inf_id: string | null;
  /** The InitgPty/Dbtr name the file carries, frozen at creation (critic r1 C2). */
  debtor_name: string | null;
  /** The DbtrAcct/IBAN the file carries, frozen at creation (critic r2 R2-1). */
  debtor_iban: string | null;
  /** When the batch first produced a file, frozen once set (critic r3 R3-2). */
  generated_at: string | null;
  /** D237: the date asked for when a weekend or holiday moved the run. */
  requested_execution_date?: string | null;
  /** D237 (kr-appr-release): who released the run, and when. */
  released_by?: string | null;
  released_at?: string | null;
  /** D237 (kr-pay-batch-booking, kr-pay-charges): the file options frozen at creation; NULL renders as before. */
  batch_booking?: number | null;
  charge_bearer?: string | null;
  debit_conversion_confirmed?: number;
  cre_dt_tm: string;
  idempotency_key: string;
  created_by: string | null;
  created_at: string;
}

function readBatchRow(ctx: WorkspaceContext, batchId: unknown): BatchRow | undefined {
  if (typeof batchId !== 'string' || batchId.length === 0) return undefined;
  return ctx.store.db
    .prepare('SELECT * FROM payment_batch WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, batchId) as BatchRow | undefined;
}

export interface BatchItemRow {
  id: string;
  batch_id: string;
  vendor_bill_id: string;
  vendor_id: string;
  amount_minor: number;
  currency: string;
  creditor_iban: string;
  is_qr_iban: number;
  reference_kind: 'qrr' | 'scor' | 'none';
  reference_value: string | null;
  posted_payment_id: string | null;
  /** The frozen pain.001 InstrId and EndToEndId, stamped when the item is written. */
  instr_id: string | null;
  end_to_end_id: string | null;
  /** The item's frozen position in the batch (1..n), the CdtTrfTxInf order. */
  seq: number | null;
  /** The Cdtr/Nm the file carries, snapshotted at creation like `creditor_iban` (D148). */
  creditor_name: string | null;
  /** D237: the AddtlRmtInf snapshot, and the bill's open amount when the item was written. */
  message?: string | null;
  open_minor_at_batch?: number | null;
  /** D237 (kr-ch-address): the creditor's structured address, JSON, frozen at creation; NULL names only. */
  creditor_address?: string | null;
  /** D237 / A48: the net Skonto the item's payment takes, and the reason a late one was granted. */
  skonto_minor?: number | null;
  skonto_reason?: string | null;
  /** D237 (kr-pay-date-per-bill): the item's own execution date; null rides on the run's. */
  execution_date?: string | null;
}

function readBatchItems(ctx: WorkspaceContext, batchId: string): BatchItemRow[] {
  return ctx.store.db
    // By the FROZEN position, never by rowid: a restore does not preserve row order (critic r1 C2).
    .prepare('SELECT * FROM payment_batch_item WHERE workspace_id = ? AND batch_id = ? ORDER BY seq, rowid')
    .all(ctx.workspaceId, batchId) as BatchItemRow[];
}

/** The read model both the write echoes and `get_payment_batch` answers with. */
function batchEcho(ctx: WorkspaceContext, batchId: string): Record<string, unknown> | null {
  const row = readBatchRow(ctx, batchId);
  if (row === undefined) return null;
  const items = readBatchItems(ctx, batchId);
  return {
    id: row.id,
    bankAccountId: row.bank_account_id,
    executionDate: row.execution_date,
    status: row.status,
    ctrlSumMinor: row.ctrl_sum_minor,
    nbOfTxs: row.nb_of_txs,
    msgId: row.msg_id,
    pmtInfId: row.pmt_inf_id,
    createdBy: row.created_by,
    createdAt: row.created_at,
    requestedExecutionDate: row.requested_execution_date ?? null,
    debitConversionConfirmed: row.debit_conversion_confirmed === 1,
    // D237 (kr-pay-mixed-total): one run is one currency; its total is stated in it.
    currency: items[0]?.currency ?? null,
    items: items.map((it) => {
      const vendor = resolveContactRef(ctx, it.vendor_id);
      return {
        message: it.message ?? null,
        // D237 (kr-pay-partial): the open amount when the item was written; less than it is a part payment.
        openMinorAtBatch: it.open_minor_at_batch ?? null,
        // D237 / A48: the net Skonto this item takes beside the transfer.
        skontoMinor: it.skonto_minor ?? 0,
        // D237 (kr-pay-date-per-bill): the date this transfer executes on.
        executionDate: it.execution_date ?? row.execution_date,
        // A Skonto item pays less than open and still closes the bill (bills.skonto_part_payment = off).
        partial: !(it.skonto_minor ?? 0) && it.open_minor_at_batch !== null && it.open_minor_at_batch !== undefined && it.amount_minor < it.open_minor_at_batch,
        // D237 (kr-dup-new-iban): the first payment to this IBAN, or an IBAN set or changed lately.
        newIban: isNewIban(ctx, it.vendor_id, it.creditor_iban, row.created_at),
        id: it.id,
        vendorBillId: it.vendor_bill_id,
        vendorId: it.vendor_id,
        vendorName: vendor?.name ?? null,
        amountMinor: it.amount_minor,
        currency: it.currency,
        // F7: the destination of the money is the one fact a pre-upload review exists to verify, so
        // the FULL snapshotted IBAN is exposed here (the masked form stays for incidental display).
        creditorIban: it.creditor_iban,
        creditorIbanMasked: maskIban(it.creditor_iban),
        // D148: the name the payment file carries, as snapshotted (`vendorName` above is the contact now).
        creditorName: it.creditor_name,
        isQrIban: it.is_qr_iban === 1,
        referenceKind: it.reference_kind,
        instrId: it.instr_id,
        endToEndId: it.end_to_end_id,
        postedPaymentId: it.posted_payment_id,
      };
    }),
  };
}

/**
 * Draft a batch: validate the debtor account and every item, snapshot each item's creditor IBAN and
 * reference (finding 1/2 above), and write a `draft` batch. No posting, no XML yet (spec §4).
 *
 * The four pain.001 references are FROZEN here, in the same insert, beside `cre_dt_tm` (the F6
 * precedent: a value the file carries is stamped once when the batch is drafted, never recomputed at
 * render). Creation rather than first generation, for three reasons: it is the point `cre_dt_tm`
 * already uses, so every value `buildPain001Xml` reads is fixed by the same write; generation stays a
 * pure status flip that never touches an item row (items remain write-once until `markBatchPaid`
 * stamps `posted_payment_id`); and there is no window, however short, in which a batch exists whose
 * references still depend on an id a restore could re-mint. The cost is that a discarded draft retires
 * the references it was given, which uniqueness never minds. Each value starts from the id-derived
 * seed and is disambiguated when this workspace already holds it (`mintFrozenReference`): a batch
 * restored from a book with other ids keeps the reference the bank saw, and a new batch can derive the
 * very same value from its fresh id.
 */
export function createPaymentBatch(ctx: WorkspaceContext, input: CreatePaymentBatchInput): Result {
  const guard =
    requireString(input.bankAccountId, 'bankAccountId') ??
    requireDate(input.executionDate, 'executionDate') ??
    requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  if (input.itemIds !== undefined && !Array.isArray(input.itemIds)) return err('invalid_input', { field: 'itemIds' });
  if (input.items !== undefined && !Array.isArray(input.items)) return err('invalid_input', { field: 'items' });
  // D237 (kr-pay-partial): `items` names a bill with the part to pay; `itemIds` pays a bill in full.
  const selection: { billId: string; amountMinor?: number | undefined; skontoMinor?: number; skontoReason?: string; executionDate?: string }[] = [
    ...(input.itemIds ?? []).map((id) => ({ billId: id })),
    ...(input.items ?? []).map((it) => {
      const item = it as { vendorBillId?: unknown; amountMinor?: number; skontoMinor?: number; skontoReason?: string; executionDate?: string };
      return {
        billId: item?.vendorBillId as string,
        amountMinor: item?.amountMinor,
        ...(item?.executionDate !== undefined ? { executionDate: item.executionDate } : {}),
        // D237 / A48 (kr-pay-skonto): the net Skonto the run's payment takes.
        ...(item?.skontoMinor !== undefined ? { skontoMinor: item.skontoMinor } : {}),
        ...(item?.skontoReason !== undefined ? { skontoReason: item.skontoReason } : {}),
      };
    }),
  ];
  if (selection.length === 0) {
    return err('nothing_selected');
  }
  if (!selection.every((it) => typeof it.billId === 'string' && it.billId.length > 0)) {
    return err('invalid_input', { field: input.items !== undefined ? 'items' : 'itemIds' });
  }
  if (input.confirmConversion !== undefined && typeof input.confirmConversion !== 'boolean') return err('invalid_input', { field: 'confirmConversion' });
  const selectedIds = selection.map((it) => it.billId);
  // F1: the same bill twice in one selection would emit two <CdtTrfTxInf> and the bank would pay the
  // vendor twice. Refused at the door, before anything is read or written. The UNIQUE index on
  // payment_batch_item(workspace_id, batch_id, vendor_bill_id) is the DB floor behind this guard.
  if (new Set(selectedIds).size !== selectedIds.length) {
    const seen = new Set<string>();
    const duplicates = [...new Set(selectedIds.filter((id) => (seen.has(id) ? true : (seen.add(id), false))))];
    return err('duplicate_item', {
      field: 'itemIds',
      duplicates,
      reason: 'a bill may appear at most once in a batch; two instructions for one bill would pay it twice',
    });
  }

  const scopedKey = JSON.stringify(['create_payment_batch', input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'create_payment_batch');
  if (replayed !== undefined) return replayed;

  const holder = ctx.store.db
    .prepare('SELECT id FROM payment_batch WHERE workspace_id = ? AND idempotency_key = ?')
    .get(ctx.workspaceId, input.idempotencyKey) as { id: string } | undefined;
  if (holder !== undefined) {
    return err('idempotency_key_conflict', {
      idempotencyKey: input.idempotencyKey,
      batchId: holder.id,
      reason: 'this key already created a different batch; a retry must repeat the same selection',
    });
  }

  const account = getBankAccount(ctx, { bankAccountId: input.bankAccountId });
  if (!account.ok) return err('needs_bank_account', { reason: 'unknown' });
  const bankAccount = account.bankAccount as Record<string, unknown>;
  if (bankAccount.archived === true) return err('needs_bank_account', { reason: 'archived' });
  if (bankAccount.receiveOnly === true) {
    return err('needs_bank_account', {
      reason: 'receive_only_qr_iban',
      hint: 'a QR-IBAN may only be credited (SIX IG §3.1/§3.3.1); register a plain-IBAN account as the debtor account',
    });
  }

  // D237 (kr-pay-date-per-bill, off by default): under `creditor_payments.date_per_bill = on` every item keeps its
  // own execution date (the one it names, else its bill's due date when that is later than the run's), each checked
  // like the run's (never past, a closing day moves or refuses). The file then carries one PmtInf per date.
  const perBill = getSetting<string>(ctx, 'creditor_payments.date_per_bill') === 'on';
  const todayIso = bookToday(ctx);
  const itemDatesMoved: { vendorBillId: string; from: string; to: string }[] = [];
  for (const it of selection) {
    if (!perBill) {
      if (it.executionDate !== undefined) {
        return err('invalid_input', { field: 'items.executionDate', vendorBillId: it.billId, reason: 'one date per run', hint: 'set creditor_payments.date_per_bill = on for a date per bill' });
      }
      continue;
    }
    if (it.executionDate !== undefined && (typeof it.executionDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(it.executionDate))) {
      return err('invalid_input', { field: 'items.executionDate', vendorBillId: it.billId });
    }
    const got = getVendorBill(ctx, { vendorBillId: it.billId });
    if (!got.ok) continue;
    const bill = got.vendorBill as { dueDate?: string | null; currency?: string };
    let date = it.executionDate ?? (typeof bill.dueDate === 'string' && bill.dueDate > input.executionDate ? bill.dueDate : input.executionDate);
    if (date < todayIso) return err('execution_date_past', { vendorBillId: it.billId, executionDate: date, today: todayIso, hint: 'pick today or a later banking day' });
    const itemSystem = settlementSystemFor(bill.currency ?? 'CHF');
    if (!isBankingDay(itemSystem, date)) {
      const next = nextBankingDay(itemSystem, date);
      if (getSetting<string>(ctx, 'creditor_payments.non_banking_day') === 'refuse') {
        return err('not_a_banking_day', { vendorBillId: it.billId, executionDate: date, system: itemSystem, nextBankingDay: next });
      }
      itemDatesMoved.push({ vendorBillId: it.billId, from: date, to: next });
      date = next;
    }
    it.executionDate = date;
  }
  const prepared = prepareBatchItems(ctx, selection, input.executionDate, bankAccount.ledgerAccountId as string);
  if (!Array.isArray(prepared)) return prepared;
  const runCurrency = prepared[0]?.currency ?? 'CHF';
  // D237 (kr-pay-batch-booking, kr-pay-charges): the file options, frozen on the run so a re-render is the
  // same file. A EUR (SEPA) run allows only SLEV or SHAR.
  const batchBooking = getSetting<string>(ctx, 'creditor_payments.batch_booking') !== 'per_payment';
  const chargeBearer = getSetting<string>(ctx, 'creditor_payments.charge_bearer') ?? 'SLEV';
  if (runCurrency === 'EUR' && chargeBearer === 'DEBT') {
    return err('invalid_input', { field: 'creditor_payments.charge_bearer', chargeBearer, reason: 'a EUR (SEPA) payment allows only SLEV or SHAR' });
  }

  // D237 (kr-pay-exec-date, Fehler; decision 11): never in the past; a weekend or a closing day of the
  // run's settlement system (SIC for CHF, TARGET2 for EUR) moves to the next banking day and says so.
  const today = todayIso; // the act's one book day (critic EBD-3 sweep): the per-bill and the run check agree
  if (input.executionDate < today) {
    return err('execution_date_past', { executionDate: input.executionDate, today, hint: 'pick today or a later banking day' });
  }
  const system = settlementSystemFor(runCurrency);
  let executionDate = input.executionDate;
  if (!isBankingDay(system, executionDate)) {
    const next = nextBankingDay(system, executionDate);
    if (getSetting<string>(ctx, 'creditor_payments.non_banking_day') === 'refuse') {
      return err('not_a_banking_day', { executionDate, system, nextBankingDay: next });
    }
    executionDate = next;
  }

  // D237 (kr-pay-debit-ccy, Fehler; decision 16): a EUR run comes from a EUR account. Another currency is
  // refused until the person confirms the bank converts (`creditor_payments.debit_currency = ask`).
  const accountCurrency = (bankAccount.currency as string | undefined) ?? 'CHF';
  if (accountCurrency !== runCurrency) {
    const rule = getSetting<string>(ctx, 'creditor_payments.debit_currency');
    if (rule === 'refuse' || input.confirmConversion !== true) {
      return err('debit_currency_mismatch', {
        runCurrency,
        accountCurrency,
        bankAccountId: input.bankAccountId,
        hint: rule === 'refuse'
          ? 'pick a debit account in the run currency'
          : 'pick a debit account in the run currency, or pass confirmConversion:true if the bank converts',
      });
    }
  }

  // D237 (kr-ch-xsd, Fehler): DbtrAgt is mandatory in the Swiss pain.001, and TILL derives it only from a CH
  // or LI IBAN (the clearing number). A debit account abroad is refused rather than sent without it.
  if (swissBcNumberFromIban(bankAccount.iban as string) === null) {
    return err('debtor_agent_unknown', {
      bankAccountId: input.bankAccountId,
      reason: 'the debit account is not a Swiss or Liechtenstein IBAN, so its bank cannot be named in the file',
    });
  }

  return ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'create_payment_batch', () => {
    const batchId = ctx.ids.next('pbatch');
    const db = ctx.store.db;
    const msgId = mintFrozenReference(
      compactReference('M', batchId),
      referenceTakenIn(db, ctx.workspaceId, { table: 'payment_batch', column: 'msg_id' }),
    );
    const pmtInfId = mintFrozenReference(
      compactReference('P', batchId),
      referenceTakenIn(db, ctx.workspaceId, { table: 'payment_batch', column: 'pmt_inf_id' }),
    );
    ctx.store.db
      .prepare(
        `INSERT INTO payment_batch
           (id, workspace_id, bank_account_id, execution_date, status, ctrl_sum_minor, nb_of_txs, msg_id,
            pmt_inf_id, debtor_name, debtor_iban, cre_dt_tm, idempotency_key, created_by, created_at,
            requested_execution_date, debit_conversion_confirmed, batch_booking, charge_bearer)
         VALUES (?, ?, ?, ?, 'draft', NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        batchId,
        ctx.workspaceId,
        input.bankAccountId,
        executionDate,
        msgId,
        pmtInfId,
        debtorNameOf(ctx),
        // Critic r2 R2-1: the debtor IBAN as the account holds it now, the value the renderer reads.
        bankAccount.iban as string,
        ctx.clock.now(),
        input.idempotencyKey,
        ctx.actor,
        ctx.clock.now(),
        executionDate !== input.executionDate ? input.executionDate : null,
        accountCurrency !== runCurrency ? 1 : 0,
        batchBooking ? 1 : 0,
        chargeBearer,
      );
    const instrTaken = referenceTakenIn(db, ctx.workspaceId, { table: 'payment_batch_item', column: 'instr_id' });
    const endToEndTaken = referenceTakenIn(db, ctx.workspaceId, { table: 'payment_batch_item', column: 'end_to_end_id' });
    for (const [index, item] of prepared.entries()) {
      const itemId = ctx.ids.next('pbitem');
      ctx.store.db
        .prepare(
          `INSERT INTO payment_batch_item
             (id, batch_id, workspace_id, vendor_bill_id, vendor_id, amount_minor, currency,
              creditor_iban, is_qr_iban, reference_kind, reference_value, posted_payment_id,
              instr_id, end_to_end_id, seq, creditor_name, created_at, message, open_minor_at_batch, skonto_minor, skonto_reason, creditor_address,
              execution_date)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          itemId,
          batchId,
          ctx.workspaceId,
          item.billId,
          item.vendorId,
          item.amountMinor,
          item.currency,
          item.creditorIban,
          item.isQrIban ? 1 : 0,
          item.referenceKind,
          item.referenceValue,
          mintFrozenReference(compactReference('I', itemId), instrTaken),
          mintFrozenReference(compactReference('E', itemId), endToEndTaken),
          index + 1,
          // D148: snapshotted like the IBAN (resolved and checked in `prepareBatchItems`), so a rename or
          // an erasure never changes a generated file.
          item.creditorName,
          ctx.clock.now(),
          item.message,
          item.openMinor,
          item.skontoMinor,
          item.skontoReason ?? null,
          item.creditorAddress === null ? null : JSON.stringify(item.creditorAddress),
          item.executionDate,
        );
    }
    ctx.audit.record({ entityKind: 'payment_batch', entityId: batchId, action: 'create', actor: ctx.actor, at: ctx.clock.now() });
    return ok({
      batchId,
      batch: batchEcho(ctx, batchId),
      ...(executionDate !== input.executionDate ? { executionDateMoved: { from: input.executionDate, to: executionDate, system } } : {}),
      ...(itemDatesMoved.length > 0 ? { itemDatesMoved } : {}),
    });
  });
}

// --- generatePain001 -------------------------------------------------------------------------------

/**
 * The name a pain.001 carries for InitgPty and Dbtr: the company profile's creditor name, else the
 * workspace name. Read ONCE, at batch creation, and frozen on `payment_batch.debtor_name` (critic r1
 * C2); generation 9 backfilled older batches with this same rule, spelled in SQL.
 */
function debtorNameOf(ctx: WorkspaceContext): string {
  const profile = getCompanyProfile(ctx);
  if (!profile.ok) return 'TILL';
  const p = profile.profile as Record<string, unknown>;
  return (p.creditorName as string | null) ?? (p.name as string);
}

/**
 * Is the batch's debtor account routed over a NON-retired EBICS connection (the `ebics_connection_account`
 * join the channel resolves on)? Since A36 that channel is download only (D-A36.11): for such an account
 * `generatePain001` answers `upload_in_ebanking`, because the file goes to the bank through the owner's
 * own eBanking upload and release, never through TILL. A18 still never transmits anything.
 */
function hasEbicsChannel(ctx: WorkspaceContext, bankAccountId: string): boolean {
  const row = ctx.store.db
    .prepare(
      `SELECT 1 FROM ebics_connection_account a
         JOIN ebics_connection c ON c.id = a.connection_id AND c.workspace_id = a.workspace_id
        WHERE a.workspace_id = ? AND a.bank_account_id = ? AND c.state != 'retired'
        LIMIT 1`,
    )
    .get(ctx.workspaceId, bankAccountId) as { 1: number } | undefined;
  return row !== undefined;
}

export interface XmlBuildResult {
  xml: string;
  ctrlSumMinor: number;
  nbOfTxs: number;
}

/** A batch and its items with every frozen reference present, the only shape `buildPain001Xml` renders. */
export interface FrozenBatch {
  batch: BatchRow & { msg_id: string; pmt_inf_id: string; debtor_name: string; debtor_iban: string };
  items: readonly (BatchItemRow & { instr_id: string; end_to_end_id: string; seq: number; creditor_name: string })[];
}

/**
 * Narrow a batch to its frozen references, or name what is missing. Every row `createPaymentBatch`
 * writes carries all four, and generation 9 backfilled every row written before; a row that still
 * lacks one was written around the engine, and deriving a value from its id now would hand the bank a
 * reference nobody froze, which is the exact defect this refuses to reintroduce.
 */
function frozenBatch(batch: BatchRow, items: readonly BatchItemRow[]): { frozen: FrozenBatch } | { refused: Result } {
  const missing: string[] = [];
  if (batch.msg_id === null) missing.push('msg_id');
  if (batch.pmt_inf_id === null) missing.push('pmt_inf_id');
  if (batch.debtor_name === null) missing.push('debtor_name');
  if (batch.debtor_iban === null) missing.push('debtor_iban');
  const itemsMissing = items.filter((it) => it.instr_id === null || it.end_to_end_id === null || it.seq === null).map((it) => it.id);
  if (missing.length > 0 || itemsMissing.length > 0) {
    return { refused: err('references_not_frozen', { batchId: batch.id, missing, itemIds: itemsMissing }) };
  }
  // A DRAFT written before D148 whose vendor had no name was left without one by generation 9 (never the
  // id): it cannot be generated, and the way out is to discard it and batch the bills again. The blank
  // rule is the one creation applies (`isBlankName`, critic r2 R2-2), so a whitespace name never reaches
  // a FIRST file. A batch that already has a file re-renders it as sent (byte-identity with what the bank
  // holds), so only a missing (NULL) name stops it.
  const unnamed = items
    .filter((it) => (batch.status === 'draft' ? isBlankName(it.creditor_name) : it.creditor_name === null))
    .map((it) => it.id);
  if (unnamed.length > 0) {
    return {
      refused: err('creditor_name_missing', {
        batchId: batch.id,
        itemIds: unnamed,
        // Critic r2 R2-3: the way out differs from creation's. Re-batching the bill is refused
        // `already_batched` until this draft is discarded, so the guidance names that step first.
        reason: 'draft_needs_rebatch',
        hint: 'discard this draft first, then give the vendor a name in the contacts and batch the bills again',
      }),
    };
  }
  return { frozen: { batch, items } as FrozenBatch };
}

/**
 * Build the pain.001.001.09 XML: a pure function of the batch row (its stored `cre_dt_tm` (F6), its
 * stored references and `debtor_name`), its items (their stored references, `seq`, `creditor_name` and
 * IBAN snapshot) and the debtor account's IBAN. It reads no contact and no company profile (D148).
 * Regenerating a `generated` batch reproduces byte-identical output because none of those inputs
 * change after `createPaymentBatch`: `CreDtTm` is the timestamp frozen at creation, not the wall clock
 * at build time, and MsgId/PmtInfId/InstrId/EndToEndId are the values frozen at creation, never
 * re-derived from a database id. A G04 restore or an `env_copy` re-mints every id; because nothing
 * here reads one, the restored book renders the identical file and the bank's MsgId duplicate check
 * (SIX IG SPS 2025 §3.8) catches a re-upload (D73 precedent: what was generated is what re-renders).
 */
/** D237 (kr-use-capture-ref): the QR-bill's message beside a structured reference (SIX IG: Strd/AddtlRmtInf). */
function addtl(message: string | null | undefined): string {
  return typeof message === 'string' && message.length > 0 ? `<AddtlRmtInf>${escapeXmlText(message)}</AddtlRmtInf>` : '';
}

/**
 * D237 (kr-dup-new-iban): an item is flagged when its IBAN was never paid before by a paid run of this
 * workspace, or when it was set or changed within `creditor_payments.flag_new_iban_days` of the run. 0 turns it off.
 */
function isNewIban(ctx: WorkspaceContext, vendorId: string, iban: string, runCreatedAt: string): boolean {
  const days = getSetting<number>(ctx, 'creditor_payments.flag_new_iban_days');
  if (days === 0) return false;
  const paidBefore = ctx.store.db
    .prepare(
      `SELECT 1 FROM payment_batch_item pbi JOIN payment_batch pb ON pb.id = pbi.batch_id AND pb.workspace_id = pbi.workspace_id
        WHERE pbi.workspace_id = ? AND pbi.creditor_iban = ? AND pb.status = 'paid' AND pb.created_at < ? LIMIT 1`,
    )
    .get(ctx.workspaceId, iban, runCreatedAt);
  if (paidBefore === undefined) return true;
  const since = new Date(Date.parse(runCreatedAt) - days * 86_400_000).toISOString();
  const changed = ctx.store.db
    .prepare(
      `SELECT 1 FROM creditor_bank_profile_change WHERE workspace_id = ? AND contact_id = ? AND new_iban = ?
          AND outcome IN ('created', 'applied', 'confirmed') AND at >= ? LIMIT 1`,
    )
    .get(ctx.workspaceId, vendorId, iban, since);
  return changed !== undefined;
}

export function buildPain001Xml(frozen: FrozenBatch): XmlBuildResult {
  const { batch, items } = frozen;
  // Critic r2 R2-1: the debtor IBAN and name are the batch's snapshots; DbtrAgt's clearing number is
  // derived from the frozen IBAN, so it is frozen with it.
  const debtorIban = batch.debtor_iban;
  const debtorName = batch.debtor_name;
  const msgId = batch.msg_id;
  const pmtInfId = batch.pmt_inf_id;
  // F6: stamped once at batch creation and stored, so regeneration is genuinely byte-identical. The
  // items arrive in their frozen `seq` order (`readBatchItems`), so the CdtTrfTxInf order is fixed too.
  const creDtTm = batch.cre_dt_tm;
  const ctrlSumMinor = items.reduce((n, it) => n + it.amount_minor, 0);
  const nbOfTxs = items.length;
  const currency = items[0]?.currency ?? 'CHF';
  const debtorBc = swissBcNumberFromIban(debtorIban);

  const txLine = (it: FrozenBatch['items'][number]): string => {
      const instrId = it.instr_id;
      const endToEndId = it.end_to_end_id;
      const amt = minorToDecimalString(it.amount_minor);
      const cdtrIban = it.creditor_iban.replace(/\s+/g, '').toUpperCase();
      const cdtrName = escapeXmlText(it.creditor_name);
      const rmtInf =
        it.reference_kind === 'none'
          ? it.reference_value === null
            ? ''
            : `<RmtInf><Ustrd>${escapeXmlText(it.reference_value)}</Ustrd></RmtInf>`
          : it.reference_kind === 'qrr'
            ? `<RmtInf><Strd><CdtrRefInf><Tp><CdOrPrtry><Prtry>QRR</Prtry></CdOrPrtry></Tp><Ref>${it.reference_value}</Ref></CdtrRefInf>${addtl(it.message)}</Strd></RmtInf>`
            : `<RmtInf><Strd><CdtrRefInf><Tp><CdOrPrtry><Cd>SCOR</Cd></CdOrPrtry></Tp><Ref>${it.reference_value}</Ref></CdtrRefInf>${addtl(it.message)}</Strd></RmtInf>`;
      return (
        `<CdtTrfTxInf>` +
        `<PmtId><InstrId>${instrId}</InstrId><EndToEndId>${endToEndId}</EndToEndId></PmtId>` +
        `<Amt><InstdAmt Ccy="${currency}">${amt}</InstdAmt></Amt>` +
        `<Cdtr><Nm>${cdtrName}</Nm>${postalAddressXml(it.creditor_address ? (JSON.parse(it.creditor_address) as CreditorAddress) : null)}</Cdtr>` +
        `<CdtrAcct><Id><IBAN>${cdtrIban}</IBAN></Id></CdtrAcct>` +
        rmtInf +
        `</CdtTrfTxInf>`
      );
  };

  const debtorAgt =
    debtorBc === null
      ? ''
      : `<DbtrAgt><FinInstnId><ClrSysMmbId><ClrSysId><Cd>CHBCC</Cd></ClrSysId><MmbId>${debtorBc}</MmbId></ClrSysMmbId></FinInstnId></DbtrAgt>`;

  // D237 (kr-pay-date-per-bill): one PmtInf per execution date, earliest first, the items in their frozen order.
  // A run whose items all ride on its date renders exactly as before (one PmtInf).
  const groups: { date: string; items: FrozenBatch['items'][number][] }[] = [];
  for (const it of items) {
    const date = it.execution_date ?? batch.execution_date;
    const g = groups.find((x) => x.date === date);
    if (g === undefined) groups.push({ date, items: [it] });
    else g.items.push(it);
  }
  groups.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

  const xml =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<Document xmlns="urn:iso:std:iso:20022:tech:xsd:pain.001.001.09">` +
    `<CstmrCdtTrfInitn>` +
    `<GrpHdr>` +
    `<MsgId>${msgId}</MsgId>` +
    `<CreDtTm>${creDtTm}</CreDtTm>` +
    `<NbOfTxs>${nbOfTxs}</NbOfTxs>` +
    `<CtrlSum>${minorToDecimalString(ctrlSumMinor)}</CtrlSum>` +
    `<InitgPty><Nm>${escapeXmlText(debtorName)}</Nm></InitgPty>` +
    `</GrpHdr>` +
    groups
      .map(
        (g, n) =>
          `<PmtInf>` +
          // The first group keeps the frozen PmtInfId; a later date's group extends it with `/n`, a form no
          // frozen reference takes (they disambiguate with `-n`), so it stays unique and re-renders the same.
          `<PmtInfId>${n === 0 ? pmtInfId : `${pmtInfId.slice(0, REFERENCE_MAX_LEN - `/${n + 1}`.length)}/${n + 1}`}</PmtInfId>` +
          `<PmtMtd>TRF</PmtMtd>` +
          `<BtchBookg>${batch.batch_booking === 0 ? 'false' : 'true'}</BtchBookg>` +
          `<NbOfTxs>${g.items.length}</NbOfTxs>` +
          `<CtrlSum>${minorToDecimalString(g.items.reduce((s, it) => s + it.amount_minor, 0))}</CtrlSum>` +
          `<ReqdExctnDt><Dt>${g.date}</Dt></ReqdExctnDt>` +
          `<Dbtr><Nm>${escapeXmlText(debtorName)}</Nm></Dbtr>` +
          `<DbtrAcct><Id><IBAN>${debtorIban.replace(/\s+/g, '').toUpperCase()}</IBAN></Id></DbtrAcct>` +
          debtorAgt +
          `<ChrgBr>${batch.charge_bearer ?? 'SLEV'}</ChrgBr>` +
          g.items.map(txLine).join('') +
          `</PmtInf>`,
      )
      .join('') +
    `</CstmrCdtTrfInitn>` +
    `</Document>`;

  return { xml, ctrlSumMinor, nbOfTxs };
}

/**
 * Independent validation over the PRODUCED TEXT, not the numbers used to build it (the A17
 * `verifyEntryIsOurs` discipline applied to a string instead of DB rows). Checks: the required
 * elements and the namespace are present, BOTH the A-level (GrpHdr) and B-level (PmtInf)
 * `NbOfTxs`/`CtrlSum` occurrences equal what the text's own `CdtTrfTxInf`/`InstdAmt` occurrences
 * sum to, the four reference elements fit `Max35Text` (F2), every IBAN validates (A19's own
 * `validateIban`, not reimplemented), every QRR/SCOR reference passes its check digit (A11's own
 * validators, reused through A14's re-export), and the routing shape is exclusive per transaction
 * (a QRR only against a QR-IBAN, SCOR/Ustrd only against a plain IBAN: SIX IG CH16/CH17).
 *
 * THIS IS NOT A FULL XSD VALIDATOR, but it no longer understates what it does not do. Full XSD
 * conformance against SIX's published schema (`pain.001.001.09.ch.03.xsd`) requires an XML schema
 * engine this MIT-core Node project does not depend on and a network fetch of the schema this test
 * suite cannot perform offline; §8's "Live/compliance verify" against the real XSD is out of scope
 * for this landing and is recorded as such rather than silently claimed. What this function checks
 * is the arithmetic (AM10 CtrlSum, AM18 NbOfTxs), the check digits (CH16 reference), the IBANs
 * (AC01), the `Max35Text` ceilings and the routing-shape exclusivity, independently re-derived from
 * the string A18 is about to hand out: the class of defect that actually broke in production (F2)
 * is now inside that set, where before it was not.
 */
export function validatePain001(xml: string): Result {
  const errors: Record<string, unknown>[] = [];

  if (!xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>')) {
    errors.push({ code: 'missing_xml_declaration' });
  }
  if (!xml.includes('xmlns="urn:iso:std:iso:20022:tech:xsd:pain.001.001.09"')) {
    errors.push({ code: 'wrong_namespace' });
  }
  for (const required of ['<GrpHdr>', '<MsgId>', '<CreDtTm>', '<PmtInf>', '<PmtMtd>TRF</PmtMtd>', '<CdtTrfTxInf>']) {
    if (!xml.includes(required)) errors.push({ code: 'missing_element', element: required });
  }

  // Max35Text on the four reference elements (F2). This is the class of schema rule an XSD run
  // enforces and the one this landing actually broke in production, so the honest XSD substitute has
  // to look at it. `EndToEndId` is matched before `InstrId` cannot shadow it: both are distinct tags.
  for (const tag of ['MsgId', 'PmtInfId', 'InstrId', 'EndToEndId']) {
    for (const m of xml.matchAll(new RegExp(`<${tag}>([^<]*)</${tag}>`, 'g'))) {
      const value = m[1] as string;
      if (value.length > REFERENCE_MAX_LEN) {
        errors.push({ code: 'reference_too_long', element: tag, length: value.length, max: REFERENCE_MAX_LEN });
      }
    }
  }

  // A pain.001 writes NbOfTxs/CtrlSum TWICE: at A level (GrpHdr) and at B level (PmtInf). The old
  // validator used `.exec` (first match only), so a B level that contradicted the single instruction
  // passed (F3). Re-derive against BOTH occurrences with `matchAll`.
  const nbOfTxsMatches = [...xml.matchAll(/<NbOfTxs>(\d+)<\/NbOfTxs>/g)];
  const ctrlSumMatches = [...xml.matchAll(/<CtrlSum>(-?\d+\.\d{2})<\/CtrlSum>/g)];

  // D237 (kr-pay-date-per-bill): with several PmtInf, the A level states the file's totals and every B level its own
  // group's, so each declaration is checked against the transfers it covers.
  const scopes: { xml: string }[] = [
    { xml: xml.replace(/<PmtInf>[\s\S]*?<\/PmtInf>/g, '') + [...xml.matchAll(/<CdtTrfTxInf>[\s\S]*?<\/CdtTrfTxInf>/g)].map((m) => m[0]).join('') },
    ...[...xml.matchAll(/<PmtInf>[\s\S]*?<\/PmtInf>/g)].map((m) => ({ xml: m[0] })),
  ];
  if (nbOfTxsMatches.length === 0) {
    errors.push({ code: 'missing_element', element: 'NbOfTxs' });
  }
  if (ctrlSumMatches.length === 0) {
    errors.push({ code: 'missing_element', element: 'CtrlSum' });
  }
  for (const scope of scopes) {
    const own = scope.xml.replace(/<CdtTrfTxInf>[\s\S]*?<\/CdtTrfTxInf>/g, '');
    const count = (scope.xml.match(/<CdtTrfTxInf>/g) ?? []).length;
    const sum = [...scope.xml.matchAll(/<InstdAmt Ccy="[A-Z]{3}">(-?\d+\.\d{2})<\/InstdAmt>/g)].reduce((n, m) => n + (decimalStringToMinor(m[1] as string) ?? 0), 0);
    for (const m of own.matchAll(/<NbOfTxs>(\d+)<\/NbOfTxs>/g)) {
      if (Number(m[1]) !== count) errors.push({ code: 'nb_of_txs_mismatch', declared: Number(m[1]), actual: count });
    }
    for (const m of own.matchAll(/<CtrlSum>(-?\d+\.\d{2})<\/CtrlSum>/g)) {
      if (decimalStringToMinor(m[1] as string) !== sum) errors.push({ code: 'ctrlsum_mismatch', declared: m[1], actualMinor: sum });
    }
  }

  for (const m of xml.matchAll(/<IBAN>([A-Z0-9]+)<\/IBAN>/g)) {
    const validated = validateIban(m[1] as string);
    if (!validated.ok) errors.push({ code: 'invalid_iban', iban: m[1] });
  }
  for (const m of xml.matchAll(/<Prtry>QRR<\/Prtry><\/CdOrPrtry><\/Tp><Ref>(\d+)<\/Ref>/g)) {
    if (!isValidQrrReference(m[1] as string)) errors.push({ code: 'invalid_reference', reference: m[1] });
  }
  for (const m of xml.matchAll(/<Cd>SCOR<\/Cd><\/CdOrPrtry><\/Tp><Ref>([A-Z0-9]+)<\/Ref>/g)) {
    if (!isValidScorReference(m[1] as string)) errors.push({ code: 'invalid_reference', reference: m[1] });
  }

  // Routing-shape exclusivity, re-derived from the PRODUCED TEXT rather than trusted from the input
  // guard (F3/DQ3): SIX IG CH16/CH17. A QRR reference may only accompany a QR-IBAN (CH-IID in
  // 30000-31999); Cd=SCOR and unstructured Ustrd may only accompany a plain IBAN. Each transaction
  // carries its own IBAN and its own RmtInf, so the rule is checkable per <CdtTrfTxInf>.
  for (const tx of xml.split('<CdtTrfTxInf>').slice(1)) {
    const ibanMatch = /<IBAN>([A-Z0-9]+)<\/IBAN>/.exec(tx);
    if (ibanMatch === null) continue;
    const iban = ibanMatch[1] as string;
    const validated = validateIban(iban);
    const creditorIsQrIban = validated.ok && validated.isQrIban === true;
    const carriesQrr = tx.includes('<Prtry>QRR</Prtry>');
    const carriesScor = tx.includes('<Cd>SCOR</Cd>');
    const carriesUstrd = tx.includes('<Ustrd>');
    if (carriesQrr && !creditorIsQrIban) {
      errors.push({ code: 'qrr_on_plain_iban', iban });
    }
    if (creditorIsQrIban && (carriesScor || carriesUstrd || !carriesQrr)) {
      errors.push({ code: 'qr_iban_needs_qrr', iban });
    }
  }

  if (errors.length > 0) return err('invalid_pain001', { errors });
  return ok({});
}

export interface GeneratePain001Input {
  batchId: string;
  /** The open Anzahlungen a person saw (`prepayment_open`) and pays the bills of this run beside, by their ids. */
  seenPrepaymentIds?: string[];
  idempotencyKey: string;
}

/** A governed seat never answers the question for a person: refused before anything is drafted (`agent-gate.ts`) and here. */
export const seenPrepaymentIdsRefusal = (): Err =>
  err('person_only', { field: 'seenPrepaymentIds', reason: 'a person pays a bill beside an open Anzahlung; an agent may take the bill out of the run or set the Anzahlung off' });

/**
 * A47, an error repair: a run that pays a bill although an Anzahlung to its supplier stands open pays that money twice. It
 * is asked where the money leaves TILL, at the first file, so it holds for every way a run is made and for an Anzahlung
 * recorded after the run. A person who saw it goes on; an agent never says that for them.
 */
function prepaymentsNotSeen(ctx: WorkspaceContext, batchId: string, seen: readonly string[]): { refusal: Err | null; paidBeside: boolean } {
  const paidOver = prepaymentsPaidOver(ctx, readBatchItems(ctx, batchId).map((it) => ({ vendorBillId: it.vendor_bill_id, amountMinor: it.amount_minor, skontoMinor: it.skonto_minor ?? 0 })));
  const bills = paidOver.filter((b) => b.prepayments.some((p) => !seen.includes(p.supplierPrepaymentId)));
  if (bills.length === 0) return { refusal: null, paidBeside: paidOver.length > 0 };
  return {
    paidBeside: false,
    refusal: err('prepayment_open', {
      batchId,
      bills,
      prepaymentIds: [...new Set(paidOver.flatMap((b) => b.prepayments.map((p) => p.supplierPrepaymentId)))],
      hint: 'money to this supplier may already have left: take the bill out of the run (remove_payment_batch_item) and set the Anzahlung off (apply_supplier_prepayment; one in another currency than the bill cannot be set off), then pay the rest; a person who pays the bill all the same passes seenPrepaymentIds with these prepaymentIds',
    }),
  };
}

/**
 * Build (or REBUILD) the pain.001.001.09 file for a batch, validate it, and flip `draft` to
 * `generated` on first success. Regenerating an already-`generated` batch reproduces the identical
 * bytes and does not re-flip anything (D73 precedent). `generate_pain001` NEVER transmits (§7).
 */
export function generatePain001(ctx: WorkspaceContext, input: GeneratePain001Input): Result {
  const guard = requireString(input.batchId, 'batchId') ?? requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  const seenPrepaymentIds = input.seenPrepaymentIds;
  if (seenPrepaymentIds !== undefined) {
    if (!Array.isArray(seenPrepaymentIds) || seenPrepaymentIds.some((x) => typeof x !== 'string')) return err('invalid_input', { field: 'seenPrepaymentIds' });
    if (isGovernedSeat(ctx.store, ctx.actor)) return seenPrepaymentIdsRefusal();
  }

  const scopedKey = JSON.stringify(['generate_pain001', input.batchId, input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'generate_pain001');
  if (replayed !== undefined) return replayed;

  const batch = readBatchRow(ctx, input.batchId);
  if (batch === undefined) return err('not_found', { batchId: input.batchId });
  // F5: a PAID batch still handed out a fully valid pain.001 with no signal that the money already
  // moved. Re-uploading that file is a second execution. Only draft/generated may generate; a paid
  // or discarded batch is refused so no second file is ever produced.
  if (batch.status === 'paid') {
    return err('already_paid', {
      batchId: batch.id,
      reason: 'this batch is already paid; regenerating would hand out a file that re-uploads as a second payment',
    });
  }
  if (batch.status === 'discarded') {
    return err('batch_discarded', { batchId: batch.id });
  }
  const items = readBatchItems(ctx, batch.id);
  if (items.length === 0) return err('nothing_selected', { batchId: batch.id });
  // D237 (kr-appr-release, off by default): a run above the threshold waits for a person's release before its
  // FIRST file. A run in another currency than the book counts as above it (no rate is guessed).
  if (batch.status === 'draft' && needsRelease(ctx, batch, items) && (batch.released_at ?? null) === null) {
    return err('needs_release', {
      batchId: batch.id,
      thresholdMinor: getSetting<number>(ctx, 'creditor_payments.release_threshold_minor'),
      totalMinor: items.reduce((n, it) => n + it.amount_minor, 0),
      hint: 'a person releases this run first (release_payment_batch)',
    });
  }
  const beside = batch.status === 'draft' ? prepaymentsNotSeen(ctx, batch.id, seenPrepaymentIds ?? []) : { refusal: null, paidBeside: false };
  if (beside.refusal !== null) return beside.refusal;
  const checked = frozenBatch(batch, items);
  if ('refused' in checked) return checked.refused;
  const { frozen } = checked;

  // No live read of the debtor account (critic r2 R2-1): the file is built from the batch's snapshots.
  const built = buildPain001Xml(frozen);
  const validated = validatePain001(built.xml);
  if (!validated.ok) return validated;

  const transmitted = false;
  const reason: 'upload_in_ebanking' | 'no_channel' = hasEbicsChannel(ctx, batch.bank_account_id) ? 'upload_in_ebanking' : 'no_channel';

  return ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'generate_pain001', () => {
    if (batch.status === 'draft') {
      ctx.store.db
        .prepare(
          "UPDATE payment_batch SET status = 'generated', ctrl_sum_minor = ?, nb_of_txs = ?, generated_at = ? WHERE workspace_id = ? AND id = ?",
        )
        .run(built.ctrlSumMinor, built.nbOfTxs, ctx.clock.now(), ctx.workspaceId, batch.id);
      ctx.audit.record({ entityKind: 'payment_batch', entityId: batch.id, action: 'update', actor: ctx.actor, at: ctx.clock.now() });
      if (beside.paidBeside) ctx.audit.record({ entityKind: 'payment_batch', entityId: batch.id, action: 'paid_beside_prepayment', actor: ctx.actor, at: ctx.clock.now() });
    }
    return ok({
      batchId: batch.id,
      xmlBase64: Buffer.from(built.xml, 'utf8').toString('base64'),
      filename: `pain001-${batch.id}.xml`,
      valid: true,
      warnings: [],
      ctrlSumMinor: built.ctrlSumMinor,
      nbOfTxs: built.nbOfTxs,
      transmitted,
      reason,
      batch: batchEcho(ctx, batch.id),
    });
  });
}

// --- getPaymentBatch / listPaymentBatches -----------------------------------------------------------

/** Read one batch in full: the debtor account, execution date, status, and every item. */
export function getPaymentBatch(ctx: WorkspaceContext, input: { batchId: string }): Result {
  const guard = requireString(input.batchId, 'batchId');
  if (guard) return guard;
  const echo = batchEcho(ctx, input.batchId);
  if (echo === null) return err('not_found', { batchId: input.batchId });
  return ok({ batch: echo });
}

export interface ListPaymentBatchesInput {
  status?: string;
  savedViewId?: string;
}

/** The batch history (finding 6 above): every batch, newest first, optionally filtered by status. */
export function listPaymentBatches(ctx: WorkspaceContext, input: ListPaymentBatchesInput = {}): Result {
  if (input.status !== undefined && !(PAYMENT_BATCH_STATUSES as readonly string[]).includes(input.status)) {
    return err('invalid_input', { field: 'status', allowed: [...PAYMENT_BATCH_STATUSES] });
  }
  const viewed = applySavedView(ctx, 'payment_batch', input);
  if (!viewed.ok) return viewed;
  const filter = viewed.filter;

  const clauses = ['workspace_id = ?'];
  const params: string[] = [ctx.workspaceId];
  if (filter.status !== undefined) {
    clauses.push('status = ?');
    params.push(filter.status);
  }

  const rows = ctx.store.db
    .prepare(`SELECT id FROM payment_batch WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC, rowid DESC`)
    .all(...params) as { id: string }[];

  const batches = rows.map((r) => batchEcho(ctx, r.id)).filter((b): b is Record<string, unknown> => b !== null);
  return ok({ batches, total: batches.length });
}

// --- markBatchPaid ----------------------------------------------------------------------------------

export interface MarkBatchPaidInput {
  batchId: string;
  confirmation: boolean;
  valueDate: string;
  idempotencyKey: string;
  /**
   * Refused when present (A39 L2, `use_bank_inbox`): an imported bank line is decided only on the bank
   * inbox (`book_bank_line` with target `payment_batch`), which marks a generated run paid itself.
   */
  bankTxnId?: string;
}

/**
 * Confirm the bank executed a `generated` batch: post ONE outgoing payment per item through A14's
 * `recordPayment` (finding 3 above), each settling its own vendor bill, in ONE outer transaction
 * (better-sqlite3 nests `rememberIdempotent`'s `tx()` as a SAVEPOINT), so a rejection on item 3
 * leaves items 1-2 unposted too: the batch is genuinely atomic, not merely retry-safe. A re-confirm
 * under the same key replays the memoised result; re-confirming a `paid` batch under a NEW key is
 * refused with `already_paid`, never a second payment.
 */
export function markBatchPaid(ctx: WorkspaceContext, input: MarkBatchPaidInput): Result {
  const guard =
    requireString(input.batchId, 'batchId') ??
    requireDate(input.valueDate, 'valueDate') ??
    requireString(input.idempotencyKey, 'idempotencyKey') ??
    optionalId(input.bankTxnId, 'bankTxnId');
  if (guard) return guard;
  // A39 L2: one door per imported line. A run paid by a camt line is booked on the bank inbox, which
  // calls this verb WITHOUT a line and records the decision itself; marking it paid by hand stays open.
  if (input.bankTxnId !== undefined) {
    return err('use_bank_inbox', {
      bankTxnId: input.bankTxnId,
      batchId: input.batchId,
      reason: 'a bank line is booked on the bank inbox: book_bank_line with target payment_batch marks the run paid',
    });
  }
  if (input.confirmation !== true) {
    return err('confirmation_required', {
      field: 'confirmation',
      reason: 'marking paid reflects a genuine bank confirmation, stated deliberately',
    });
  }

  const scopedKey = JSON.stringify(['mark_batch_paid', input.batchId, input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'mark_batch_paid');
  if (replayed !== undefined) return replayed;

  const batch = readBatchRow(ctx, input.batchId);
  if (batch === undefined) return err('not_found', { batchId: input.batchId });
  if (batch.status === 'draft') {
    return err('needs_generation', { batchId: batch.id, hint: 'call generate_pain001 before marking paid' });
  }
  if (batch.status === 'paid') {
    return err('already_paid', { batchId: batch.id });
  }

  // A19's `bankAccountId` (a `bank_account` row) is NOT A14's field of the same name (the LEDGER
  // account money moves on, e.g. account 1020). `recordPayment` resolves its `bankAccountId` against
  // the `account` table, so the A19 row's OWN `ledgerAccountId` is what has to travel through.
  const account = getBankAccount(ctx, { bankAccountId: batch.bank_account_id });
  if (!account.ok) return err('needs_bank_account', { reason: 'unknown' });
  const ledgerAccountId = (account.bankAccount as Record<string, unknown>).ledgerAccountId as string;

  const items = readBatchItems(ctx, batch.id);

  return runGuarded(() =>
    ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'mark_batch_paid', () => {
      const paymentIds: string[] = [];
      for (const item of items) {
        // D237 (kr-pay-double): the run's own settlement is the one door past `bill_in_payment_run`.
        const posted = runAsBatchSettlement(() => recordPayment(ctx, {
          direction: 'outgoing',
          // D237 (kr-pay-date-per-bill): an item whose own date is later than the value date executed on it.
          date: typeof item.execution_date === 'string' && item.execution_date > input.valueDate ? item.execution_date : input.valueDate,
          amountMinor: item.amount_minor,
          currency: item.currency,
          bankAccountId: ledgerAccountId,
          counterpartyKind: 'supplier',
          // K1 (code critic finding 7): the item snapshot keeps the vendor as named at batch creation, and
          // a book merged before K1 can hold a live item on a tombstone, which `recordPayment` refuses. The
          // payment names the SURVIVOR; the item row and its D148 snapshot stay as they were.
          counterpartyId: resolveContactRef(ctx, item.vendor_id)?.id ?? item.vendor_id,
          ...(item.reference_value !== null ? { reference: item.reference_value } : {}),
          allocations: [{
            vendorBillId: item.vendor_bill_id,
            amountMinor: item.amount_minor,
            // D237 / A48 (kr-pay-skonto): the run paid the reduced amount; the discount books with it.
            ...(item.skonto_minor ? { skontoMinor: item.skonto_minor } : {}),
            ...(item.skonto_reason ? { skontoReason: item.skonto_reason } : {}),
          }],
          intent: PAYMENT_INTENTS.record,
          source: 'manual',
          idempotencyKey: `pain001-item-${item.id}`,
        }));
        if (!posted.ok) throw new BatchAbort(posted);
        const paymentId = (posted as unknown as { paymentId: string }).paymentId;
        ctx.store.db
          .prepare('UPDATE payment_batch_item SET posted_payment_id = ? WHERE workspace_id = ? AND id = ?')
          .run(paymentId, ctx.workspaceId, item.id);
        paymentIds.push(paymentId);
      }
      ctx.store.db
        .prepare("UPDATE payment_batch SET status = 'paid' WHERE workspace_id = ? AND id = ?")
        .run(ctx.workspaceId, batch.id);
      ctx.audit.record({ entityKind: 'payment_batch', entityId: batch.id, action: 'update', actor: ctx.actor, at: ctx.clock.now() });
      return ok({ batchId: batch.id, paymentIds, batch: batchEcho(ctx, batch.id) });
    }),
  );
}

// --- discardPaymentBatch ----------------------------------------------------------------------------

export interface DiscardPaymentBatchInput {
  batchId: string;
  confirmation?: boolean;
  idempotencyKey: string;
}

/**
 * Abandon a batch that must not be paid (F4), moving it to the terminal `discarded` status. Without
 * this verb a bill drafted against a mistyped-but-check-digit-valid IBAN, or a batch whose second
 * (generate) step failed in the Studio flow, was trapped forever: `payment_batch_status_is_one_way`
 * forbids generated -> draft, `payment_batch_no_delete` forbids removal, and `liveBatchFor` kept the
 * bill flagged `already_batched`, so the only forward move was `mark_batch_paid`, i.e. booking a
 * payment that was never made.
 *
 * A `draft` batch discards freely. A `generated` batch has already produced a file an operator may
 * hold, so discarding it requires `confirmation: true`, the same deliberate-act discipline
 * `mark_batch_paid` uses. A `paid` batch cannot be discarded (the money moved); a `discarded` batch
 * is already terminal. Because `liveBatchFor` selects only `draft`/`generated`, a discarded batch's
 * bills become payable again immediately, with no row deleted (§H-AUDIT append-only).
 */
export interface RemovePaymentBatchItemInput {
  batchId: string;
  vendorBillId: string;
  /** Required when the run already produced a file: that file must not be uploaded any more. */
  confirmation?: boolean;
  idempotencyKey: string;
}

/**
 * D237 (kr-pay-item-remove): take one bill out of a draft or generated run without losing the rest. A run's
 * items are append-only and its references frozen, so the run is discarded and the remaining items form a
 * NEW run (new MsgId, the same amounts, debit account and execution date, or the next banking day when that
 * date has passed). A generated run needs `confirmation`: its file is void and the new run's file replaces
 * it. The last item out discards the run and creates nothing. Both writes run inside this composite.
 */
/**
 * Critic 2511-07 F2: the frozen fact a run item's Skonto rests on. `create_payment_batch` checked the window at the
 * item's own execution date, else the date the run asked for (before a weekend moved it), else the run's date.
 */
function skontoDecidedAtRunCreation(batch: BatchRow, item: { execution_date?: string | null }): string {
  const decidedOn = item.execution_date ?? batch.requested_execution_date ?? batch.execution_date;
  return `Skonto-Fenster beim Erstellen des Zahlungslaufs ${batch.id} geprüft (Ausführung ${decidedOn})`;
}

export function removePaymentBatchItem(ctx: WorkspaceContext, input: RemovePaymentBatchItemInput): Result {
  const guard = requireString(input.batchId, 'batchId') ?? requireString(input.vendorBillId, 'vendorBillId') ?? requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  const scopedKey = JSON.stringify(['remove_payment_batch_item', input.batchId, input.vendorBillId, input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'remove_payment_batch_item');
  if (replayed !== undefined) return replayed;
  const batch = readBatchRow(ctx, input.batchId);
  if (batch === undefined) return err('not_found', { batchId: input.batchId });
  if (batch.status === 'paid') return err('already_paid', { batchId: batch.id });
  if (batch.status === 'discarded') return err('batch_discarded', { batchId: batch.id });
  if (batch.status === 'generated' && input.confirmation !== true) {
    return err('confirmation_required', { field: 'confirmation', reason: 'this run already produced a file; after the change only the new file may be uploaded' });
  }
  const items = readBatchItems(ctx, batch.id);
  if (!items.some((it) => it.vendor_bill_id === input.vendorBillId)) return err('not_in_batch', { batchId: batch.id, vendorBillId: input.vendorBillId });
  const rest = items.filter((it) => it.vendor_bill_id !== input.vendorBillId);
  return runGuarded(() =>
    ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'remove_payment_batch_item', () => {
      const discarded = ctx.store.innerWrite('remove_payment_batch_item', () =>
        discardPaymentBatch(ctx, { batchId: batch.id, confirmation: true, idempotencyKey: `${input.idempotencyKey}:discard` }),
      );
      if (!discarded.ok) throw new BatchAbort(discarded);
      if (rest.length === 0) return ok({ discardedBatchId: batch.id, batchId: null, removedVendorBillId: input.vendorBillId });
      const today = bookToday(ctx);
      const created = ctx.store.innerWrite('remove_payment_batch_item', () =>
        createPaymentBatch(ctx, {
          bankAccountId: batch.bank_account_id,
          items: rest.map((it) => ({
            vendorBillId: it.vendor_bill_id,
            amountMinor: it.amount_minor,
            ...(it.skonto_minor ? { skontoMinor: it.skonto_minor } : {}),
            // Critic 2511-07 F2: the Skonto window was decided when the first run was created, at that run's
            // execution date. The rebuilt run may start today, after the window: it carries the decision as the
            // item's recorded reason instead of re-deciding it (and dropping a discount the supplier granted).
            ...(it.skonto_reason
              ? { skontoReason: it.skonto_reason }
              : it.skonto_minor
                ? { skontoReason: skontoDecidedAtRunCreation(batch, it) }
                : {}),
            ...(typeof it.execution_date === 'string' ? { executionDate: it.execution_date < today ? today : it.execution_date } : {}),
          })),
          executionDate: batch.execution_date < today ? today : batch.execution_date,
          ...(batch.debit_conversion_confirmed === 1 ? { confirmConversion: true } : {}),
          idempotencyKey: `${input.idempotencyKey}:rebatch:${batch.id}`,
        }),
      );
      if (!created.ok) throw new BatchAbort(created);
      return ok({
        discardedBatchId: batch.id,
        batchId: (created as unknown as { batchId: string }).batchId,
        removedVendorBillId: input.vendorBillId,
        batch: (created as unknown as { batch: unknown }).batch,
      });
    }),
  );
}

export function discardPaymentBatch(ctx: WorkspaceContext, input: DiscardPaymentBatchInput): Result {
  const guard = requireString(input.batchId, 'batchId') ?? requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;

  const scopedKey = JSON.stringify(['discard_payment_batch', input.batchId, input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'discard_payment_batch');
  if (replayed !== undefined) return replayed;

  const batch = readBatchRow(ctx, input.batchId);
  if (batch === undefined) return err('not_found', { batchId: input.batchId });
  if (batch.status === 'paid') {
    return err('already_paid', { batchId: batch.id, reason: 'a paid batch cannot be discarded; the money has moved' });
  }
  if (batch.status === 'discarded') {
    return err('already_discarded', { batchId: batch.id });
  }
  if (batch.status === 'generated' && input.confirmation !== true) {
    return err('confirmation_required', {
      field: 'confirmation',
      reason: 'this batch already produced a pain.001 file; discarding it is a deliberate act',
    });
  }

  return ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'discard_payment_batch', () => {
    ctx.store.db
      .prepare("UPDATE payment_batch SET status = 'discarded' WHERE workspace_id = ? AND id = ?")
      .run(ctx.workspaceId, batch.id);
    ctx.audit.record({ entityKind: 'payment_batch', entityId: batch.id, action: 'update', actor: ctx.actor, at: ctx.clock.now() });
    return ok({ batchId: batch.id, batch: batchEcho(ctx, batch.id) });
  });
}
