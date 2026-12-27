/**
 * D243, cluster R (Kasse), R04 and R05, the counter sale and vouchers: the slice's verbs, spread into `ACTIONS` as
 * ONE line. R04 (Verkauf am Tresen, Belege und Quittungen, Rückgabe und Storno) owns the `pos_*` verbs below; every
 * one but `pos_payment_receipt` answers `module_disabled` while `pos.enabled` is off.
 */
import type { ActionDef } from './registry.js';
import type { CashActionHelpers } from './cash-actions.js';
import {
  posDayReceipts,
  posDayVoids,
  posFiscalSign,
  posPaymentReceipt,
  posReceiptEmail,
  posReceiptReprint,
  posRefundPost,
  posSaleGet,
  posSalePost,
  posSalesList,
  posSaleVoid,
} from '../core/cash/pos/index.js';
import { POS_GWG, UNIT_QUANTITY } from './nested-schemas.js';
import { CUSTOMER_REASON } from './customer-standing-inputs.js';

export function posActions(h: CashActionHelpers): ActionDef[] {
  const { ctxAction, ctxSchema, STR, BOOL, INT } = h;
  const NUM = { type: 'number' } as const;
  const SALE_LINE = {
    type: 'object',
    properties: {
      itemId: STR,
      description: STR,
      ...UNIT_QUANTITY,
      unitPriceMinor: INT,
      taxCode: STR,
      discountMinor: INT,
      discountPercent: NUM,
      takeawayEligible: BOOL,
    },
  } as const;
  const TENDER = { type: 'object', properties: { tender: STR, amountMinor: INT, voucherNo: STR } } as const;
  const REFUND_LINE = { type: 'object', properties: { saleLineId: STR, ...UNIT_QUANTITY, description: STR, amountMinor: INT, taxCode: STR } } as const;
  return [
    ctxAction(
      'pos_sale_post',
      'write:correctable:books',
      "Ring up a counter sale (Verkauf am Tresen) on a Kasse and book it as ONE balanced entry: revenue per VAT rate (the rate resolved from each line's code and the sale date), the tenders on their accounts (cash on the Kasse, card on the card account, TWINT on its clearing account, a voucher on the voucher liability with its voucherNo), and a frozen till receipt numbered without gaps per Kasse. lines: [{ itemId or description, quantity, unitPriceMinor (gross or net per pos.price_mode; omitted, the item's price), taxCode?, discountMinor or discountPercent? }]; tenders: [{ tender cash|card|twint|voucher, amountMinor, voucherNo? }]; their sum must equal the total, cash may exceed it and the change is returned. Optional: discountMinor or discountPercent on the whole sale (pos.discount), consumption onsite|takeaway (pos.takeaway_toggle), contactId, buyerName and buyerAddress (offered or required above CHF 400), onAccount (the sale becomes an A10 invoice instead of a cash entry; the only way to sell a container with a deposit, with taxCode none on its line, else container_not_at_till), gwg { dealRef, idCopyFileId, beneficialOwnerFileId } above the GwG cash limit. Also the seam a till app or card terminal posts through. In training mode (pos.training_mode) the sale is stored as ÜBUNG and never booked. Off until pos.enabled is on (module_disabled).",
      ctxSchema(
        {
          registerId: STR,
          date: STR,
          lines: { type: 'array', items: SALE_LINE },
          tenders: { type: 'array', items: TENDER },
          discountMinor: INT,
          discountPercent: NUM,
          consumption: STR,
          contactId: STR,
          buyerName: STR,
          buyerAddress: STR,
          onAccount: BOOL,
          gwg: POS_GWG,
          overrideReason: CUSTOMER_REASON,
          idempotencyKey: STR,
        },
        ['lines', 'idempotencyKey'],
      ),
      (ctx, input) => posSalePost(ctx, input),
    ),
    ctxAction(
      'pos_refund_post',
      'write:correctable:books',
      "Book a return at the counter (Rückgabe) as a NEW entry that reduces revenue and VAT at the original sale's rate and pays back on the tender (cash by default); the sale itself is never changed. With saleId: lines [{ saleLineId, quantity }] (omitted, everything not yet refunded); never more back than sold, per line and across partial returns (refund_exceeds_sale). Without saleId: free lines [{ description, amountMinor, taxCode? }] and a reason are required, and pos.refund_needs_original decides whether it warns or refuses. tenders [{ tender cash|card|twint, amountMinor }] must equal the refund. A frozen Rückgabe receipt is numbered in the Kasse's series. Off until pos.enabled is on.",
      ctxSchema(
        { registerId: STR, saleId: STR, date: STR, lines: { type: 'array', items: REFUND_LINE }, tenders: { type: 'array', items: TENDER }, reason: STR, idempotencyKey: STR },
        ['idempotencyKey'],
      ),
      (ctx, input) => posRefundPost(ctx, input),
    ),
    ctxAction(
      'pos_sale_void',
      'write:correctable:books',
      "Void (stornieren) a counter sale on its own day: its entry is reversed by a mirror entry (never edited or deleted), any stock it issued comes back, and a Storno record with its own receipt number stays visible beside the sale for the day's Z report. A reason is required. Refused for a sale of another day (refund it instead), a sale with a refund, a sale on account (credit note) or one already voided. Off until pos.enabled is on.",
      ctxSchema({ saleId: STR, reason: STR, idempotencyKey: STR }, ['saleId', 'reason', 'idempotencyKey']),
      (ctx, input) => posSaleVoid(ctx, input),
    ),
    ctxAction(
      'pos_sales_list',
      'read',
      "List one day's counter sales, returns and voids of a Kasse (registerId, default the default Kasse; date, default today) with lines, tenders and totals (sales, refunds, voids, net). Training records are listed only with training: true and never with the real ones. Reads only.",
      ctxSchema({ registerId: STR, date: STR, training: BOOL }),
      (ctx, input) => posSalesList(ctx, input),
    ),
    ctxAction(
      'pos_sale_get',
      'read',
      'Read one counter sale, return or void by saleId: lines with what is still refundable, tenders, change, the VAT per rate, the frozen receipt text, the refunds against it, the void that cancelled it, and the fiscal receipt id and signature a plugin stored (null until then). Reads only.',
      ctxSchema({ saleId: STR }, ['saleId']),
      (ctx, input) => posSaleGet(ctx, input),
    ),
    ctxAction(
      'pos_day_voids',
      'read',
      "Read the voids (Stornos) of one day of a Kasse with the sale each cancels, its amount, the cash it took back, the reason and who voided it: what the Z report shows beside the takings. Training voids are never in it. Reads only.",
      ctxSchema({ registerId: STR, date: STR }),
      (ctx, input) => posDayVoids(ctx, input),
    ),
    ctxAction(
      'pos_day_receipts',
      'read',
      "Read the till roll of one day of a Kasse: every real receipt (sale, return, void) as frozen at issue, with the sale record and the entry it belongs to. Kept with the books (OR 958f). Reads only.",
      ctxSchema({ registerId: STR, date: STR }),
      (ctx, input) => posDayReceipts(ctx, input),
    ),
    ctxAction(
      'pos_receipt_reprint',
      'write:correctable:internal',
      'Print a counter receipt again: returns the frozen receipt text marked KOPIE with its copy number (for a print port) and records the reprint. Changes no booking. Off until pos.enabled is on.',
      ctxSchema({ saleId: STR, idempotencyKey: STR }, ['saleId', 'idempotencyKey']),
      (ctx, input) => posReceiptReprint(ctx, input),
    ),
    ctxAction(
      'pos_receipt_email',
      'write:final:outbound',
      "Send a counter receipt by e-mail (to email, or the sale's contact) through the configured mail relay; refused setting_off while pos.receipt_email is off, and answers needs_email_transport without a relay. Every attempt is recorded. Changes no booking.",
      ctxSchema({ saleId: STR, email: STR, idempotencyKey: STR }, ['saleId', 'idempotencyKey']),
      (ctx, input) => posReceiptEmail(ctx, input),
    ),
    ctxAction(
      'pos_fiscal_sign',
      'write:final:internal',
      "Store the receipt id and signature a foreign fiscal signing unit (a plugin) gave a counter sale, once per sale (already_signed afterwards). Switzerland has no such duty; the fields stay null until a plugin fills them. Changes no booking.",
      ctxSchema({ saleId: STR, fiscalReceiptId: STR, signature: STR, idempotencyKey: STR }, ['saleId', 'fiscalReceiptId', 'signature', 'idempotencyKey']),
      (ctx, input) => posFiscalSign(ctx, input),
    ),
    ctxAction(
      'pos_payment_receipt',
      'write:final:internal',
      "Issue a Quittung for an incoming payment received in cash (a payment on a Kasse account): the business, the date, the amount, the payer and the invoices it settled, frozen at first issue; a second call answers the same receipt. Changes no booking.",
      ctxSchema({ paymentId: STR, idempotencyKey: STR }, ['paymentId', 'idempotencyKey']),
      (ctx, input) => posPaymentReceipt(ctx, input),
    ),
  ];
}
