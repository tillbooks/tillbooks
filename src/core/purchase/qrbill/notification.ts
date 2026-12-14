/**
 * The notices of a "DO NOT USE FOR PAYMENT" QR-bill (IG v2.3 §4.4 Table 10; IG v2.4 adds Romansh, in force since
 * 1.1.2026), in capitals as the guideline prescribes ("Deviating entries may lead to misprocessing"). Such a bill
 * carries the amount 0.00, which is not the bill's amount: it is collected by direct debit or eBill.
 *
 * ONE definition (critic F1, 13.12.2026): the texts live in the builder, `QR_NOTIFICATION_TEXT` in
 * `src/core/sales/qrbill.ts`, and this set is derived from it, so the builder and both A31 readers (the strict
 * decoder `decode.ts` and the text-layer pass `captureParse.ts`) can never drift apart again.
 */
import { QR_NOTIFICATION_TEXT } from '../../sales/qrbill.js';

export const NOTIFICATION_NOTICES: ReadonlySet<string> = new Set(Object.values(QR_NOTIFICATION_TEXT));
