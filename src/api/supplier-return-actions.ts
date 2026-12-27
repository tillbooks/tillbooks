/**
 * A55's seventeen supplier-return verbs (twelve writes + five reads; D236 slice E added the render), defined here and
 * spread into `ACTIONS` as ONE line (the `receiptActions` precedent), so several agents appending to the append-only
 * registry at once collide over a line rather than a block. The registry helpers arrive as a parameter, so the module graph stays acyclic. Every write
 * carries `idempotencyKey` (§H-IDEMPOTENT). REST twins: `handleRest` resolves the same `ActionDef`.
 */

import type { ActionDef, ActionInput, JsonSchema } from './registry.js';
import type { WorkspaceContext } from '../core/context.js';
import type { Result } from '../core/result.js';
import {
  supplierReturnCreate,
  supplierReturnUpdate,
  supplierReturnSend,
  supplierReturnCancel,
  supplierReturnReverse,
  supplierReturnLinkCredit,
  supplierReturnClose,
  supplierReturnReopen,
  supplierReturnGet,
  supplierReturnList,
  supplierReturnReturnable,
  supplierBonusAgreementSet,
  supplierBonusAgreementList,
} from '../core/procurement/supplierReturn.js';
import { supplierReturnAgree, supplierReturnAsk, supplierReturnDecline } from '../core/procurement/supplierReturnAgree.js';
import { supplierBonusProgress } from '../core/procurement/supplierBonus.js';
import { supplierReturnRender } from '../core/procurement/supplierReturnPdf.js';
import type { ActionKind } from './actionKind.js';
import { WHOLE_QUANTITY } from './nested-schemas.js';

export interface SupplierReturnActionHelpers {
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
}

function as<T>(input: ActionInput): T {
  return input as unknown as T;
}

export function supplierReturnActions(h: SupplierReturnActionHelpers): readonly ActionDef[] {
  const { ctxAction, ctxSchema, STR, INT } = h;
  const LINES = {
    type: 'array',
    items: { type: 'object', properties: { grLineId: STR, ...WHOLE_QUANTITY, reasonCode: STR }, required: ['grLineId'] },
  } as const;
  const STR_OR_LIST = { anyOf: [{ type: 'string' }, { type: 'array', items: STR }] } as const;

  return [
    ctxAction(
      'supplier_return_create',
      'write:correctable:internal',
      'Erfasse eine Rücksendung an den Lieferanten als ENTWURF. kind goods (default): grId names a POSTED goods receipt (receipt_not_posted otherwise), lines [{ grLineId, qty, reasonCode? }] the receipt lines and whole quantities to send back; each quantity may not exceed what the line received minus what standing returns already took (return_exceeds_received), a rejected, held or reversed line is line_not_received, a receipt with nothing left is nothing_returnable. kind bonus (ek-ret-bonus): agreementId names a supplier bonus agreement; the lines are derived, one per VAT code of the supplier\'s posted bills of the agreement year, bonus net = volume x rateBp, VAT from that code (refused bonus_threshold_not_met below the threshold, bonus_already_requested for a second request). returnDate is THE date (period_locked in a locked period, return_before_receipt before the receipt). reasonCode must be on the workspace list supplier_returns.reasons (unknown_reason). The draft states the credit it expects (net in the order currency, VAT from the receipt line VAT code at the receipt date, CHF base at the receipt cost). Nothing moves yet. Number RS-YYYY-NNNN (supplier_returns.number_scheme). Idempotent under idempotencyKey.',
      ctxSchema(
        { kind: STR, grId: STR, agreementId: STR, returnDate: STR, reasonCode: STR, note: STR, lines: LINES, idempotencyKey: STR },
        ['returnDate', 'idempotencyKey'],
      ),
      (ctx, input) => supplierReturnCreate(ctx, as(input)),
    ),
    ctxAction(
      'supplier_return_update',
      'write:reversible:internal',
      'Change a DRAFT supplier return (Rücksende-Entwurf): returnDate, reasonCode, note and (goods only) the whole line set, under the same checks as supplier_return_create. A sent return is frozen (invalid_transition): its correction is supplier_return_reverse. Idempotent under idempotencyKey.',
      ctxSchema({ returnId: STR, returnDate: STR, reasonCode: STR, note: STR, lines: LINES, idempotencyKey: STR }, ['returnId', 'idempotencyKey']),
      (ctx, input) => supplierReturnUpdate(ctx, as(input)),
    ),
    ctxAction(
      'supplier_return_send',
      'write:correctable:books',
      'Sende die Rücksendung (draft -> sent) in ONE transaction: re-check every quantity against the live standing returns (return_exceeds_received), move each stock line OUT through J02 (movementType return, minus the quantity in main units (1 carton of 12 is 12 pieces), at the exact value of the receipt line, dated the return date, insufficient_stock if the goods are gone), and under supplier_returns.reopen_on_return = reopen (default) give the quantity back to the order (received_qty down, a negative trail row; the order may walk back from received to sent) so the replacement is an ordinary goods receipt; close leaves the order as received. Freezes the expected credit; under supplier_returns.request_credit = none the return closes at once. Posts NO journal entry and transmits nothing (transmitted:false). Answers sentReturnId. A replay under the same key writes nothing; a second send is invalid_transition. Under supplier_returns.agreement = required a return the supplier has not agreed to is agreement_required, and one they declined is return_declined under every value but off; withoutAgreement true sends it once anyway (a person, never an automation; audited, overrideReason kept, compulsory under required_reason).',
      ctxSchema({ returnId: STR, withoutAgreement: { type: 'boolean' }, overrideReason: STR, idempotencyKey: STR }, ['returnId', 'idempotencyKey']),
      (ctx, input) => supplierReturnSend(ctx, as(input)),
    ),
    // D353 (US-A55.8, buy-back): the supplier's yes before the goods leave.
    ctxAction(
      'supplier_return_ask',
      'write:reversible:internal',
      'Halte fest, dass du den Lieferanten um die Rücknahme gebeten hast (ask first, RMA): marks a DRAFT goods return as asked, with an optional note. TILL sends nothing itself: supplier_return_render gives the paper to send. Asked again after an agreement or a no, that answer and its agreed price fall away. Setting supplier_returns.agreement: off (default) is setting_off. Read back as supplierReturn.agreement { state, supplierRef, note, at, by }. Idempotent under idempotencyKey.',
      ctxSchema({ returnId: STR, note: STR, idempotencyKey: STR }, ['returnId', 'idempotencyKey']),
      (ctx, input) => supplierReturnAsk(ctx, as(input)),
    ),
    ctxAction(
      'supplier_return_agree',
      'write:reversible:internal',
      'Halte die Zusage des Lieferanten fest (the supplier agreed to take the goods back): supplierRef is their number (printed on the return paper), lines [{ grLineId, qty?, unitPriceMicro? }] what differs from what was asked: qty at most the asked quantity (agreed_qty_above_asked), 0 for a line they do not take (nothing_agreed when none is left), unitPriceMicro the NET credit per unit of the line in Rappen x 10000. It is written into the draft: quantities, askedQty beside them, and the expected credit at the agreed price; the goods still leave stock at the cost they came in at. A line not named stays as asked. Changing the lines afterwards (supplier_return_update) voids the agreement. invalid_transition unless a draft goods return that is not agreed yet. Books nothing. Idempotent under idempotencyKey.',
      ctxSchema(
        {
          returnId: STR,
          supplierRef: STR,
          note: STR,
          lines: { type: 'array', items: { type: 'object', properties: { grLineId: STR, qty: INT, unitPriceMicro: INT }, required: ['grLineId'] } },
          idempotencyKey: STR,
        },
        ['returnId', 'idempotencyKey'],
      ),
      (ctx, input) => supplierReturnAgree(ctx, as(input)),
    ),
    ctxAction(
      'supplier_return_decline',
      'write:reversible:internal',
      'Halte fest, dass der Lieferant die Rücknahme ablehnt (the supplier declined), with an optional reason. The draft stays: supplier_return_send then answers return_declined unless a person sends it anyway; supplier_return_agree or supplier_return_ask records a later answer. Books nothing. Idempotent under idempotencyKey.',
      ctxSchema({ returnId: STR, reason: STR, idempotencyKey: STR }, ['returnId', 'idempotencyKey']),
      (ctx, input) => supplierReturnDecline(ctx, as(input)),
    ),
    ctxAction(
      'supplier_return_cancel',
      'write:correctable:internal',
      'Verwirf einen Rücksende-ENTWURF (draft -> cancelled). Nothing had moved; the number stays taken so the series has no gap. A sent return is never cancelled (invalid_transition): it is reversed. reason is optional (D204). Idempotent under idempotencyKey.',
      ctxSchema({ returnId: STR, reason: STR, idempotencyKey: STR }, ['returnId', 'idempotencyKey']),
      (ctx, input) => supplierReturnCancel(ctx, as(input)),
    ),
    ctxAction(
      'supplier_return_reverse',
      'write:correctable:books',
      'Storniere eine gesendete Rücksendung: the ONE correction of an issued return. Per moved line a positive J02 return movement of the same quantity at the same unit cost and date, the received quantity taken again where the send had reopened it (a positive trail row), and the return marked reversed; nothing of the original is edited. Refused return_has_credit once a credit is linked, invalid_transition unless sent or closed, period_locked when the return date period is sealed. Answers reversedReturnId. Idempotent under idempotencyKey.',
      ctxSchema({ returnId: STR, reason: STR, idempotencyKey: STR }, ['returnId', 'idempotencyKey']),
      (ctx, input) => supplierReturnReverse(ctx, as(input)),
    ),
    ctxAction(
      'supplier_return_link_credit',
      'write:correctable:internal',
      'Verknüpfe die Gutschrift des Lieferanten mit einer gesendeten Rücksendung: creditRef (the supplier credit-note number, credit_already_linked twice on one return), amountMinor (its gross, in the return currency, > 0) and optionally entryId (the POSTED A02 entry that booked it; invalid_reference otherwise). A wrong figure is corrected, never edited: a NEGATIVE amountMinor with correctsCreditId naming the earlier link (correction_exceeds_credit beyond it), the earlier link stays; a correction may take a credited return back to sent. Books NOTHING: the credit note and its Vorsteuer correction (MWSTG Art. 41 Abs. 2) are booked by A49 or by post_entry. When the linked gross covers the expected gross the return is credited and the answer carries creditedReturnId. invalid_transition unless the return is sent (or credited, for a correction). Idempotent under idempotencyKey.',
      ctxSchema({ returnId: STR, creditRef: STR, amountMinor: INT, entryId: STR, correctsCreditId: STR, note: STR, idempotencyKey: STR }, ['returnId', 'creditRef', 'amountMinor', 'idempotencyKey']),
      (ctx, input) => supplierReturnLinkCredit(ctx, as(input)),
    ),
    ctxAction(
      'supplier_return_close',
      'write:reversible:internal',
      'Schliesse eine Rücksendung ab (sent or credited -> closed): the supplier refused, or a shortfall was settled elsewhere. Books nothing; reason is optional (D204). Answers closedReturnId. Its way back is supplier_return_reopen. Idempotent under idempotencyKey.',
      ctxSchema({ returnId: STR, reason: STR, idempotencyKey: STR }, ['returnId', 'idempotencyKey']),
      (ctx, input) => supplierReturnClose(ctx, as(input)),
    ),
    ctxAction(
      'supplier_return_reopen',
      'write:reversible:internal',
      'Reopen a closed supplier return (Rücksendung wieder öffnen: closed -> credited when its credits cover it, else sent, waiting for its credit). Books nothing; reason is optional (D204). invalid_transition unless closed. Answers reopenedReturnId. Idempotent under idempotencyKey.',
      ctxSchema({ returnId: STR, reason: STR, idempotencyKey: STR }, ['returnId', 'idempotencyKey']),
      (ctx, input) => supplierReturnReopen(ctx, as(input)),
    ),
    ctxAction(
      'supplier_bonus_agreement_set',
      'write:reversible:internal',
      'Erfasse den Jahresbonus eines Lieferanten (ek-ret-bonus): supplierContactId, year, rateBp (basis points of the CHF net purchase volume, 1 to 10000), thresholdRappen (the volume below which no bonus is due, default 0) steps[{fromRappen, rateBp}] above that threshold in rising order (left out: kept, [] takes them away), stepBasis (whole, the default: the rate of the step reached counts for the whole volume; above: each rate only for its own part, needs steps) and a note (left out: kept). One agreement per supplier and year; a second set changes the terms, refused agreement_in_use once a bonus return of it was sent. The request itself is supplier_return_create with kind bonus. Idempotent under idempotencyKey.',
      ctxSchema({ supplierContactId: STR, year: INT, rateBp: INT, thresholdRappen: INT, steps: { type: 'array', items: { type: 'object', properties: { fromRappen: INT, rateBp: INT }, required: ['fromRappen', 'rateBp'] } }, stepBasis: STR, note: STR, idempotencyKey: STR }, ['supplierContactId', 'year', 'rateBp', 'idempotencyKey']),
      (ctx, input) => supplierBonusAgreementSet(ctx, as(input)),
    ),
    ctxAction(
      'supplier_return_get',
      'read',
      'One supplier return: the header (status, the expected credit net, VAT, gross and CHF base, what credits have covered), its lines (receipt line, quantity, unit cost, VAT code, the stock movement out and its reversal, the quantity given back to the order), the linked credits and the append-only event trail. A foreign or unknown id is not_found.',
      ctxSchema({ returnId: STR }, ['returnId']),
      (ctx, input) => supplierReturnGet(ctx, as(input)),
    ),
    ctxAction(
      'supplier_return_list',
      'read',
      'The supplier returns, newest first, filtered by status (one value or a list), kind (goods | bonus), supplierContactId (the merge identity included), grId, fromDate / toDate (the return date) and q (number, note, supplier name). Each row carries the supplier name, the receipt number, the line count and the expected and credited amounts.',
      ctxSchema({ status: STR_OR_LIST, kind: STR, supplierContactId: STR, grId: STR, fromDate: STR, toDate: STR, q: STR }),
      (ctx, input) => supplierReturnList(ctx, as(input)),
    ),
    // --- D236 Einkauf (slice E): the return as a PDF, a read that files nothing.
    ctxAction(
      'supplier_return_render',
      'read',
      'Zeichne die Rücksendung als PDF (D236, the A55 return paper): number, return date, the receipt and order it came from, each line with its quantity, reason and expected credit, the expected net, VAT and gross, in the supplier\'s language (else de-CH), as base64. A READ: it files, books and mails nothing. Every status renders; a draft is marked Entwurf, a cancelled or reversed return Storniert. A foreign or unknown id is not_found.',
      ctxSchema({ returnId: STR }, ['returnId']),
      (ctx, input) => supplierReturnRender(ctx, as(input)),
    ),
    ctxAction(
      'supplier_return_returnable',
      'read',
      'What a goods receipt can still send back: per receipt line the received quantity (0 for a rejected, held or reversed line), what standing returns already took and the returnable rest, plus the workspace reason list. The input for supplier_return_create.',
      ctxSchema({ grId: STR }, ['grId']),
      (ctx, input) => supplierReturnReturnable(ctx, as(input)),
    ),
    ctxAction(
      'supplier_bonus_agreement_list',
      'read',
      'The supplier bonus agreements, newest year first, filtered by supplierContactId and year.',
      ctxSchema({ supplierContactId: STR, year: INT }),
      (ctx, input) => supplierBonusAgreementList(ctx, as(input)),
    ),
    ctxAction(
      'supplier_bonus_progress',
      'read',
      'How far you are towards a supplier\'s yearly bonus (D354): per agreement of the year (default the current one) billedRappen (posted bills, CHF net), orderedRappen (ordered, not billed yet, expected this year), the step reached, the next one with missingRappen and missingWithOrdersRappen, and bonusNetRappen, the net the request would claim today. unsettled names suppliers whose merged contacts each had an agreement, until one is set for the supplier. Filter by supplierContactId. Reads only.',
      ctxSchema({ supplierContactId: STR, year: INT }),
      (ctx, input) => supplierBonusProgress(ctx, as(input)),
    ),
  ];
}
