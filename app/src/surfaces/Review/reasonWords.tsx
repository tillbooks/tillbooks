/** What a reason says: the short word in the list, its facts in the open entry. */
import { formatDate } from '../../i18n';
import type { ReviewEntry, ReviewReason } from './model';
import { dayOfMonth } from './words';

type T = (key: string, params?: Record<string, string | number>) => string;

const reasonWord = (t: T, reason: ReviewReason): string => t(`review.reason.${reason.check}`);

const usualRate = (reason: Extract<ReviewReason, { check: 'tax' }>): number => reason.usualRateBp ?? 0;
/** The usual code prices like this entry's own (a 0 % code, a code for investments): the rate would name no difference. */
const sameRate = (reason: Extract<ReviewReason, { check: 'tax' }>, entry: Pick<ReviewEntry, 'taxCodes'>): boolean =>
  usualRate(reason) === 0 ? entry.taxCodes.every((c) => c.rateBp === 0) : entry.taxCodes.some((c) => c.rateBp === usualRate(reason));

/** What the list says: not that something is odd, but compared to what. */
export function reasonShort(t: T, reason: ReviewReason, entry: Pick<ReviewEntry, 'taxCodes'>): string {
  switch (reason.check) {
    case 'account':
      return t('review.short.account', { account: reason.usualAccount.number });
    case 'tax':
      if (sameRate(reason, entry)) return reason.usualTaxCode === null ? t('review.short.taxNoCode') : t('review.short.taxCode', { code: reason.usualTaxCode });
      return usualRate(reason) === 0 ? t('review.short.taxNone') : t('review.short.tax', { rate: (usualRate(reason) / 100).toFixed(1) });
    case 'duplicate':
      return reason.twin.number === null ? t('review.short.duplicateOn', { date: dayOfMonth(reason.twin.date) }) : t('review.short.duplicate', { number: reason.twin.number });
    default:
      return reasonWord(t, reason);
  }
}

/** What the filter of the column finds: the kind and what the row says, so both can be typed. */
export function reasonFilterWord(t: T, reason: ReviewReason, entry: Pick<ReviewEntry, 'taxCodes'>): string {
  const [kind, short] = [reasonWord(t, reason), reasonShort(t, reason, entry)];
  return short.startsWith(kind) ? short : `${kind}: ${short}`;
}

/** How many reasons a row says in words; more are counted. A phone has room for one. */
export const reasonsInRow = (phone: boolean): number => (phone ? 1 : 2);
/** The reasons the row says in its last column: with columns, a missing receipt is said by its button instead. */
export const reasonsOfRow = (reasons: readonly ReviewReason[], narrow: boolean): ReviewReason[] => reasons.filter((r) => narrow || r.check !== 'receipt');

/** What the open entry adds: the evidence, and what the row had no room for. A bare word the row says is not said again. */
export function beyondRow(entry: Pick<ReviewEntry, 'status' | 'reasons'>, narrow: boolean, phone: boolean): { reason: ReviewReason; said: boolean }[] {
  // A marked entry's row says its note instead.
  return reasonsOfRow(entry.reasons, narrow)
    .map((reason, i) => ({ reason, said: entry.status === 'open' && i < reasonsInRow(phone) }))
    .filter(({ reason, said }) => !said || (reason.check !== 'receipt' && reason.check !== 'round'));
}

export function reasonSentence(t: T, reason: ReviewReason, entry: Pick<ReviewEntry, 'taxCodes' | 'codeQuestion'>): string {
  switch (reason.check) {
    case 'receipt':
      return t('review.reason.receipt');
    case 'account':
      return t('review.why.account', { account: `${reason.usualAccount.number} ${reason.usualAccount.name}`, times: reason.times });
    case 'tax':
      if (sameRate(reason, entry)) return reason.usualTaxCode === null ? t('review.why.taxNoCode', { times: reason.times }) : t('review.why.taxCode', { code: reason.usualTaxCode, times: reason.times });
      return usualRate(reason) === 0
        ? t('review.why.taxNone', { times: reason.times })
        : t('review.why.tax', { rate: (usualRate(reason) / 100).toFixed(1), times: reason.times });
    case 'foreign_supplier':
      return t('review.why.foreign_supplier', { country: reason.country });
    case 'no_code':
      return t(entry.codeQuestion?.income === true ? 'review.why.no_code_income' : 'review.why.no_code');
    case 'round':
      return t('review.reason.round');
    case 'duplicate':
      return t('review.why.duplicate', { date: formatDate(reason.twin.date) });
  }
}

/**
 * What a note says. `prepare_period` leaves a machine label (`duplicate_suspect: ...`), which reads as the check it
 * stands for, never as its raw text.
 */
export function noteWords(t: T, note: { text: string; source: string }): string {
  if (note.source !== 'prepare') return note.text;
  if (note.text.startsWith('duplicate_suspect')) return t('review.prepared.duplicate');
  if (note.text.startsWith('missing_tax_code')) return t('review.prepared.tax');
  return note.text;
}
