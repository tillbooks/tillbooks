/** D243 R04, Verkauf am Tresen: the slice's public surface. */
export { posSalePost, posRefundPost, posSaleVoid } from './sale.js';
export type { PosResult } from './sale.js';
export { posSalesList, posSaleGet, posDayVoids, posDayReceipts, posReceiptReprint, posReceiptEmail, posFiscalSign, posPaymentReceipt } from './receipts.js';
export { spread } from './pricing.js';
export { renderReceipt, rateText, chf } from './shared.js';
export type { SaleView, VatGroupView } from './shared.js';
