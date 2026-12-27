/**
 * What an invoice's PAPER lacks when a company holds the issue back for it (A11 US-A11.6, US-A11.7). The entry stands by
 * the time these are judged, so `issue_preview` lists them as questions beside the booking (US-A11.35).
 */

/** Preflight codes that issue without a payment part under `allow` and refuse under `refuse` (US-A11.6). */
export const PREFLIGHT_CODES: ReadonlySet<string> = new Set([
  'needs_qr_iban',
  'needs_creditor_address',
  'needs_customer_address',
  'needs_customer',
  'qr_iban_chf_only',
  'invalid_qr_bill',
  'swiss_qr_payload_too_long',
]);

/** The company's VAT number is missing and `invoices.issue_without_vat_number` refuses (US-A11.7). */
export const NEEDS_VAT_NUMBER = 'needs_vat_number';

export const isPaperGap = (code: string): boolean => code === NEEDS_VAT_NUMBER || PREFLIGHT_CODES.has(code);
