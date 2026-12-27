/**
 * A00 §12 (US-A00.7, row sales-terms): how the days of a Zahlungsfrist are COUNTED. A leaf module: it imports nothing,
 * so the Studio computes a due date with the same lines as the engine instead of a copy of them.
 *
 *  - `days`: the document date plus N days (what every book of before this rule does);
 *  - `month_end_days`: the end of the document's month plus N days (0 is the end of the month itself);
 *  - `days_month_end`: the document date plus N days, then the end of THAT month.
 *
 * `days` is stored as NULL, and an answer names a rule only when it is another one: a row written before the rule
 * existed, and a book that never uses it, read exactly as before.
 */

export const PAYMENT_TERMS_RULES = ['days', 'month_end_days', 'days_month_end'] as const;
export type PaymentTermsRule = (typeof PAYMENT_TERMS_RULES)[number];

const DAY_MS = 86_400_000;
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

export function isPaymentTermsRule(value: unknown): value is PaymentTermsRule {
  return typeof value === 'string' && (PAYMENT_TERMS_RULES as readonly string[]).includes(value);
}

/** The rule a stored or answered value stands for: absent, NULL and anything unknown count `days`. */
export function paymentTermsRuleOf(value: unknown): PaymentTermsRule {
  return isPaymentTermsRule(value) ? value : 'days';
}

/** The last day of the month `at` lies in, both as UTC midnights. */
function monthEnd(at: number): number {
  const d = new Date(at);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0);
}

/**
 * The due date of a document dated `documentDate` (ISO day) with `days` counted by `rule`. UTC calendar days. Never
 * throws and never answers anything but a calendar day: a date that cannot be read comes back as it was given.
 */
export function dueDateByRule(documentDate: string, days: number, rule: PaymentTermsRule): string {
  const at = Date.parse(`${documentDate}T00:00:00.000Z`);
  if (Number.isNaN(at) || (rule === 'days' && days === 0)) return documentDate;
  const due =
    rule === 'month_end_days' ? monthEnd(at) + days * DAY_MS : rule === 'days_month_end' ? monthEnd(at + days * DAY_MS) : at + days * DAY_MS;
  const day = new Date(due);
  if (Number.isNaN(day.getTime())) return documentDate;
  const iso = day.toISOString().slice(0, 10);
  return ISO_DAY.test(iso) ? iso : documentDate;
}
