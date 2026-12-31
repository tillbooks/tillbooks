/**
 * A18's eight verbs, defined here and spread into `ACTIONS` as ONE line (the `fxActions` / `purchaseActions`
 * precedent), so several agents appending to the append-only registry at once collide over a line rather
 * than a block.
 *
 * FIVE WRITES, THREE READS. `set_creditor_bank_profile` is not in A18's spec stack-landing list; it exists
 * because A17 captures no creditor IBAN (see the reconciliation note atop `core/banking/pain001.ts`).
 * `get_payment_batch`/`list_payment_batches` are likewise additions beyond the spec's four named tools:
 * the GUI needs a way to re-read a batch it already created (after a navigation, a reload, or before
 * offering Mark paid on a batch generated in an earlier session), and §6b's own saved-view worked
 * examples ("Batches awaiting bank confirmation") presuppose a list to filter.
 *
 * `generate_pain001` IS A WRITE, not the `R` its own spec table row suggests. It flips
 * `payment_batch.status` from `draft` to `generated`, a real state mutation, and §6b names it as an
 * ACCEPTED automation action, which only a registered WRITE verb can be (`core/automation/events.ts`:
 * "the legal set of actions IS the write half of ACTIONS"). Declaring it `read` would make it both
 * un-automatable (contradicting §6b) and unable to emit `payment_batch.generated` (emission fires only
 * for `kind === 'write'`, `src/api/registry.ts`).
 *
 * As with `purchase-actions.ts`, the helpers arrive as a parameter so the module graph stays acyclic:
 * `registry.ts` imports this file and this file must not import it back.
 */

import type { ActionDef, ActionInput, JsonSchema } from './registry.js';
import type { WorkspaceContext } from '../core/context.js';
import type { Result } from '../core/result.js';
import {
  setCreditorBankProfile,
  listPayableOpenItems,
  createPaymentBatch,
  generatePain001,
  getPaymentBatch,
  listPaymentBatches,
  markBatchPaid,
  discardPaymentBatch,
  confirmCreditorIban,
  setCreditorPaymentOptions,
  getCreditorBankProfile,
  removePaymentBatchItem,
  releasePaymentBatch,
  importPain002,
  paymentBatchRemittance,
} from '../core/banking/index.js';
import type { ActionKind } from './actionKind.js';

export interface Pain001ActionHelpers {
  ctxAction(
    name: string,
    kind: ActionKind,
    summary: string,
    inputSchema: JsonSchema,
    call: (ctx: WorkspaceContext, input: ActionInput) => Result,
  ): ActionDef;
  ctxSchema(props?: Record<string, unknown>, required?: string[]): JsonSchema;
  STR: { readonly type: 'string' };
  INT: { readonly type: 'integer' };
  BOOL: { readonly type: 'boolean' };
}

/** Widen an `ActionInput` to the engine's own input shape (the same cast `registry.ts` uses). */
function as<T>(input: ActionInput): T {
  return input as unknown as T;
}

/** The A18 verbs, in append order. */
export function pain001Actions(h: Pain001ActionHelpers): readonly ActionDef[] {
  const { ctxAction, ctxSchema, STR, BOOL, INT } = h;

  return [
    ctxAction(
      'set_creditor_bank_profile',
      'write:reversible:books',
      "Set (or correct) the IBAN a vendor is paid at. A17's vendor bill carries no IBAN of its own; this is where a creditor's bank details live so create_payment_batch can build a pain.001 instruction. Validates the IBAN (A19's validateIban) and derives whether it is a QR-IBAN, which decides whether the bill's own vendorReference must be a QRR (a QR-IBAN never accepts free-text remittance). This alters who a future payment reaches: it is on the automation denylist (D65 leg f), mirroring update_bank_account and set_creditor_profile.",
      ctxSchema({ vendorId: STR, iban: STR, idempotencyKey: STR }, ['vendorId', 'iban', 'idempotencyKey']),
      (ctx, input) => setCreditorBankProfile(ctx, as(input)),
    ),
    ctxAction(
      'list_payable',
      'read',
      "The bills a payment run could pick up: every posted A17 vendor bill still open, each flagged with whether its vendor has a creditor_bank_profile, whether that IBAN is a QR-IBAN, what reference kind the bill's own vendorReference classifies as (qrr/scor/free_text/none), whether the currency is one create_payment_batch admits (CHF/EUR), and whether the bill already sits in a live (not yet paid) batch. dueBy filters to bills due on or before a date; vendorId to one vendor.",
      ctxSchema({ dueBy: STR, vendorId: STR }),
      (ctx, input) => listPayableOpenItems(ctx, as(input)),
    ),
    ctxAction(
      'create_payment_batch',
      'write:correctable:books',
      'Draft a payment batch from open A17 bills: validates the debtor account (A19, must not be a QR-IBAN, which is receive-only), that every bill is posted and open, that every bill shares one currency (CHF or EUR; a mixed selection is refused with mixed_currency), that every vendor has a creditor_bank_profile, and that a QR-IBAN vendor has a valid QRR reference on the bill. D237: items:[{vendorBillId, amountMinor}] pays a part of a bill (itemIds pays in full); a bill on hold, a direct-debit supplier, an IBAN waiting for confirmation or an unconfirmed first IBAN is refused with its code; an executionDate in the past is refused (execution_date_past) and a weekend or SIC/TARGET2 closing day moves to the next banking day (executionDateMoved); a run in another currency than the debit account is refused (debit_currency_mismatch) unless confirmConversion:true; a malformed RF reference is refused (invalid_scor_reference); a name or message outside the Swiss character set is replaced or refused (text_outside_charset); the QR-bill message travels as Strd/AddtlRmtInf; under creditor_payments.date_per_bill = on an item keeps its own executionDate (else its later due date) and the file carries one PmtInf per date. Snapshots each item so a later generate_pain001 is byte-reproducible even if the vendor profile changes afterward. Posts nothing.',
      ctxSchema(
        {
          bankAccountId: STR,
          itemIds: { type: 'array', items: STR },
          items: { type: 'array', items: { type: 'object', properties: { vendorBillId: STR, amountMinor: INT, skontoMinor: INT, skontoReason: STR, executionDate: STR } } },
          executionDate: STR,
          confirmConversion: BOOL,
          idempotencyKey: STR,
        },
        ['bankAccountId', 'executionDate', 'idempotencyKey'],
      ),
      (ctx, input) => createPaymentBatch(ctx, as(input)),
    ),
    ctxAction(
      'generate_pain001',
      'write:correctable:books',
      "Build (or rebuild) the batch's pain.001.001.09 XML, validate it, and flip the batch from draft to generated on first success; regenerating an already-generated batch reproduces byte-identical output (nothing about it changes after creation). Only a valid file is ever returned, and none (prepayment_open, naming bills and prepaymentIds) while an Anzahlung to a supplier of the run is open and the run does not leave it open on the bill: take the bill out of the run and set the Anzahlung off, or a person goes on with seenPrepaymentIds (person_only for an agent). NEVER transmits: always answers transmitted:false, with reason 'upload_in_ebanking' when an EBICS channel routes the batch's debtor account (the channel downloads statements only: the owner uploads the file in the bank's eBanking and releases it there, and the statement brings the debit) or 'no_channel' otherwise (the file-download path is then the floor).",
      ctxSchema(
        {
          batchId: STR,
          seenPrepaymentIds: { type: 'array', items: STR, description: 'Only from a person: the open Anzahlungen (prepaymentIds of prepayment_open) this run pays its bills beside.' },
          idempotencyKey: STR,
        },
        ['batchId', 'idempotencyKey'],
      ),
      (ctx, input) => generatePain001(ctx, as(input)),
    ),
    ctxAction(
      'get_payment_batch',
      'read',
      'Read one payment batch in full: its debtor account, execution date, status, control sum and every item with its vendor, amount, full and masked creditor IBAN (the destination a pre-upload review verifies) and settlement.',
      ctxSchema({ batchId: STR }, ['batchId']),
      (ctx, input) => getPaymentBatch(ctx, as(input)),
    ),
    ctxAction(
      'payment_batch_remittance',
      'read',
      'Das Zahlungsavis eines Zahlungslaufs (D237, kr-pay-remittance): for a generated or paid run, one advice per supplier (vendorId narrows to one) with the bills its transfer settles, the part paid and the Skonto of each, the reference, the execution dates, the total and a plain text in the supplier\'s language (de-CH, en, fr-CH, it-CH; else de-CH). A draft run is not_generated. Writes and sends nothing.',
      ctxSchema({ batchId: STR, vendorId: STR }, ['batchId']),
      (ctx, input) => paymentBatchRemittance(ctx, as(input)),
    ),
    ctxAction(
      'list_payment_batches',
      'read',
      "The payment-run history, newest first: every batch with its status, control sum and item count. status filters the lifecycle (draft/generated/paid). savedViewId applies a saved view (G00): its stored filters are merged underneath any filter named explicitly here (e.g. 'Batches awaiting bank confirmation' as status=generated, 'Paid this quarter' as status=paid with a date range on the client).",
      ctxSchema({ status: STR, savedViewId: STR }),
      (ctx, input) => listPaymentBatches(ctx, as(input)),
    ),
    ctxAction(
      'mark_batch_paid',
      'write:correctable:books',
      "Confirm the bank executed a generated batch: posts one outgoing payment per item through A14's recordPayment (debit 2000 Kreditoren / credit the debtor bank account), each settling its own vendor bill, atomically for the whole batch. Requires confirmation:true, because marking paid must reflect a genuine bank confirmation, never a side effect. Idempotent per batch: a re-confirm under the same key replays the same result and never double-pays.",
      ctxSchema(
        { batchId: STR, confirmation: BOOL, valueDate: STR, idempotencyKey: STR, bankTxnId: STR },
        ['batchId', 'confirmation', 'valueDate', 'idempotencyKey'],
      ),
      (ctx, input) => markBatchPaid(ctx, as(input)),
    ),
    ctxAction(
      'discard_payment_batch',
      'write:correctable:books',
      "Abandon a batch that must not be paid, moving it to the terminal 'discarded' status so its bills become payable again. A draft batch discards freely; a generated batch has already produced a pain.001 file, so discarding it requires confirmation:true. A paid batch cannot be discarded (already_paid) and a discarded one is already terminal (already_discarded). Deletes no row (append-only); this is the recovery path for a batch drafted against a mistyped IBAN or one whose generate step failed, without it the only forward move was to book a payment that was never made. Posts nothing.",
      ctxSchema({ batchId: STR, confirmation: BOOL, idempotencyKey: STR }, ['batchId', 'idempotencyKey']),
      (ctx, input) => discardPaymentBatch(ctx, as(input)),
    ),
    // D237 (area 07 Kreditoren und Zahlungen): the IBAN confirmation, the supplier's payment options, the
    // profile with its history, and taking one bill out of a run.
    ctxAction(
      'confirm_creditor_iban',
      'write:reversible:books',
      'Bestätige oder verwirf die IBAN, die bei einem Lieferanten wartet (D237): a changed IBAN (vendors.iban_change_confirm), one read off a QR-bill, one an agent proposed, or a new supplier\'s first IBAN (vendors.new_iban_confirm). confirm:true makes it the IBAN runs pay; confirm:false drops the proposal and keeps the old one. iban names the IBAN being decided (a different one waiting now is iban_changed). A person runs it: a governed seat is refused person_only and may draft it for a person to approve. Each decision leaves a history row (get_creditor_bank_profile).',
      ctxSchema({ vendorId: STR, confirm: BOOL, iban: STR, idempotencyKey: STR }, ['vendorId', 'confirm', 'iban', 'idempotencyKey']),
      (ctx, input) => confirmCreditorIban(ctx, as(input)),
    ),
    ctxAction(
      'set_creditor_payment_options',
      'write:reversible:books',
      'Set how a supplier is paid beside its IBAN (D237): directDebit:true when it collects by LSV+ or CH-DD, so its bills stay out of every run (direct_debit_supplier); paymentHold:"reason" sets a Zahlungssperre on the supplier, null lifts it (honoured when creditor_payments.vendor_hold is honor). Needs the supplier IBAN first.',
      ctxSchema({ vendorId: STR, directDebit: BOOL, paymentHold: STR, idempotencyKey: STR }, ['vendorId', 'idempotencyKey']),
      (ctx, input) => setCreditorPaymentOptions(ctx, as(input)),
    ),
    ctxAction(
      'get_creditor_bank_profile',
      'read',
      'Read one supplier\'s bank profile (D237): the IBAN runs pay, whether it is confirmed, an IBAN waiting for confirmation with who proposed it and from where (person, agent, capture), direct debit and hold, and the full IBAN history: every old and new IBAN with who and when.',
      ctxSchema({ vendorId: STR }, ['vendorId']),
      (ctx, input) => getCreditorBankProfile(ctx, as(input)),
    ),
    ctxAction(
      'remove_payment_batch_item',
      'write:correctable:books',
      'Nimm eine Rechnung aus einem Zahlungslauf (D237): the run is discarded and the remaining items form a new run with the same amounts, debit account and date (the next banking day if it passed), so nothing else is lost. A generated run needs confirmation:true: its file is void, upload only the new one. The last item out discards the run. Posts nothing.',
      ctxSchema({ batchId: STR, vendorBillId: STR, confirmation: BOOL, idempotencyKey: STR }, ['batchId', 'vendorBillId', 'idempotencyKey']),
      (ctx, input) => removePaymentBatchItem(ctx, as(input)),
    ),
    ctxAction(
      'release_payment_batch',
      'write:correctable:internal',
      'Gib einen Zahlungslauf frei (D237, off by default): above creditor_payments.release_threshold_minor (a run in a foreign currency always) generate_pain001 refuses needs_release until a person releases the draft run here. Under creditor_payments.release_by_other = on the run\'s creator is refused release_by_creator. A governed seat is refused person_only. Posts nothing; discard the run to undo.',
      ctxSchema({ batchId: STR, idempotencyKey: STR }, ['batchId', 'idempotencyKey']),
      (ctx, input) => releasePaymentBatch(ctx, as(input)),
    ),
    ctxAction(
      'import_pain002',
      'write:correctable:books',
      'Lies den Statusbericht der Bank (pain.002.001.10) zu einem Zahlungslauf (D237, kr-pay-status-report): xml or contentBase64. The run is found by its frozen MsgId (OrgnlMsgId) and each transfer by its EndToEndId; an unknown one is not_found. A rejected transfer (RJCT) of a run not yet paid leaves the run (the run is rewritten without it, so the bill is payable again); of a paid run its payment is reversed, so the bill reopens. A rejected file discards an unpaid run. Accepted statuses change nothing. The same report twice is already_imported. Each import leaves a status record with the bank\'s reasons.',
      ctxSchema({ xml: STR, contentBase64: STR, idempotencyKey: STR }, ['idempotencyKey']),
      (ctx, input) => importPain002(ctx, as(input)),
    ),
  ];
}
