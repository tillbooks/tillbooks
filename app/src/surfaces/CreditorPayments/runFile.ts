/** What the two makers of a payment file (the run and the plan) say about a refusal. */
import type { Err } from '../../lib/client';
import { formatDate, formatMoney } from '../../i18n';
import { refusalText } from '../../components/states';

type Translate = (key: string, params?: Record<string, string | number>) => string;

/** The open Anzahlungen a `prepayment_open` names, each once: supplier, amount and day. */
function prepaidNames(error: Err): string {
  const bills = Array.isArray(error.bills) ? (error.bills as { vendorName: string | null; prepayments: { supplierPrepaymentId: string; date: string; openMinor: number; currency: string }[] }[]) : [];
  const each = new Map(bills.flatMap((b) => b.prepayments.map((p) => [p.supplierPrepaymentId, `${b.vendorName ?? ''} (${formatMoney(p.openMinor, p.currency)}, ${formatDate(p.date)})`] as const)));
  return [...each.values()].join(', ');
}

/** The Anzahlungen a person has read in a `prepayment_open`, for `seenPrepaymentIds`; null for any other refusal. */
export function prepaymentsRead(error: Err | null): string[] | null {
  return error?.error === 'prepayment_open' && Array.isArray(error.prepaymentIds) ? (error.prepaymentIds as string[]) : null;
}

/**
 * Every refusal of the run verbs in words (US-A18.8, US-A18.9, US-A18.11 to US-A18.13), through the
 * shared `refusalText`: the surface's own `pay.error.<code>` sentence with the engine's detail (the
 * date, the currencies, the next banking day), else the shared `errors.<code>`, else the code itself
 * in a neutral line, never a retry sentence for a refusal a retry will not change.
 */
export function payErrorMessage(t: Translate, error: Err): string {
  const day = (value: unknown) => (typeof value === 'string' ? formatDate(value) : '');
  // A48: the Skonto refusals carry their fix in `reason`, under the general `invalid_input`.
  const reason = typeof error.reason === 'string' ? error.reason : '';
  const skontoKey =
    error.error === 'invalid_input' && reason === 'skonto_above_terms'
      ? 'pay.skonto.aboveTerms'
      : error.error === 'invalid_input' && reason === 'skonto_needs_full_settlement'
        ? 'pay.skonto.needsFull'
        : undefined;
  return refusalText(t, error, {
    own: 'pay.error',
    ...(skontoKey === undefined ? {} : { keys: { invalid_input: skontoKey } }),
    params: {
      until: day(error.untilDate),
      date: day(error.executionDate),
      next: day(error.nextBankingDay),
      runCurrency: typeof error.runCurrency === 'string' ? error.runCurrency : '',
      accountCurrency: typeof error.accountCurrency === 'string' ? error.accountCurrency : '',
      prepaid: prepaidNames(error),
    },
    fallbackText: t('pay.error.unmapped', { code: error.error }),
  });
}
