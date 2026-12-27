/**
 * US-A14.29: the earlier payments a new one looks like, in one sentence for every place that says it: the Werkbank, a waiting
 * Vorschlag and the refusal of either. Without the right to read them (`withheld`) it says how many there are and that they
 * are not shown, no amount and no day.
 */
import { formatDate, formatMoney, type TParams } from '../i18n';

export interface EarlierPayment {
  id: string;
  date: string;
  amountMinor: number;
  currency: string;
  reference: string | null;
}

/** `payment_maybe_duplicate`, and the refusals that name the same payments. */
export interface EarlierPayments {
  count?: number;
  /** All of them; `payments` spells out the first few, the new ones first. */
  paymentIds?: string[];
  payments?: EarlierPayment[];
  withheld?: string;
}

export const earlierIds = (w: EarlierPayments | undefined): string[] => w?.paymentIds ?? (w?.payments ?? []).map((p) => p.id);

/** The sentence, or null when nothing is named. */
export function earlierPaymentsText(t: (key: string, params?: TParams) => string, w: EarlierPayments | undefined): string | null {
  const shown = w?.payments ?? [];
  const count = w?.count ?? shown.length;
  if (shown.length === 0) return count === 0 ? null : t('payment.duplicate.withheld', { count });
  const when = shown.map((p) => (p.reference === null ? formatDate(p.date) : `${formatDate(p.date)} (${p.reference})`));
  if (count > shown.length) when.push(t('payment.duplicate.more', { count: count - shown.length }));
  return t('payment.duplicate.warning', { amount: formatMoney(shown[0].amountMinor, shown[0].currency), when: when.join(', ') });
}
