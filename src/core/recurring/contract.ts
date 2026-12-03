/**
 * D234 W4, A12 US-A12.24 (rows life-notice, life-renew, life-end-reason): the contract terms of a Serie, SHOWN and
 * REMINDED, never enforced. A Serie may carry a notice period in days (`notice_days`), the end of its minimum term
 * (`minimum_term_end`) and a renewal term in months (`renewal_months`): with a renewal the term rolls on, and the last
 * day to give notice re-arms each term. An end before the term is over is never refused (the fold's choice 5, OR
 * Art. 404 for the mandate share of a contract): `end_recurring_schedule` asks `needs_confirmation` naming the term,
 * and records the reason. `recurring.end_reason_required` (off by default) makes a reason required.
 *
 * Pure date math over ISO days; the columns are nullable additive ones (NULL: no term, today's behaviour).
 */

import { addDays, addMonths, isIsoDate } from './dates.js';

/** The seeded end reasons (the codes; free text is accepted too). `other` is the catch-all. */
export const RECURRING_END_REASONS = ['price', 'service_missing', 'provider_switched', 'not_needed', 'job_done', 'other'] as const;

export interface ContractTerms {
  noticeDays: number | null;
  minimumTermEnd: string | null;
  renewalMonths: number | null;
}

export interface ContractView extends ContractTerms {
  /** The end of the term running today (the minimum term rolled on by the renewal), or null without a term. */
  termEnd: string | null;
  /** The last day to give notice for `termEnd` (termEnd minus the notice days), or null. */
  lastNoticeDay: string | null;
}

/** The term running on `today`: the minimum term end, rolled on by whole renewal terms while it lies before today. */
export function currentTermEnd(terms: ContractTerms, today: string): string | null {
  if (terms.minimumTermEnd === null) return null;
  let end = terms.minimumTermEnd;
  if (terms.renewalMonths !== null && terms.renewalMonths > 0) {
    // Bounded: at most 1200 renewals (a century of monthly terms).
    for (let i = 0; i < 1200 && end < today; i += 1) end = addMonths(end, terms.renewalMonths);
  }
  return end;
}

export function contractView(terms: ContractTerms, today: string): ContractView {
  const termEnd = currentTermEnd(terms, today);
  const lastNoticeDay = termEnd !== null && terms.noticeDays !== null ? addDays(termEnd, -terms.noticeDays) : null;
  return { ...terms, termEnd, lastNoticeDay };
}

/** Validate the contract members of a create or a patch. Undefined: not named; null clears. */
export function checkedContract(input: {
  noticeDays?: unknown;
  minimumTermEnd?: unknown;
  renewalMonths?: unknown;
}): { ok: true; value: Partial<ContractTerms> } | { ok: false; field: string } {
  const value: Partial<ContractTerms> = {};
  if (input.noticeDays !== undefined) {
    if (input.noticeDays !== null && (!Number.isInteger(input.noticeDays) || (input.noticeDays as number) < 0 || (input.noticeDays as number) > 730)) {
      return { ok: false, field: 'noticeDays' };
    }
    value.noticeDays = input.noticeDays as number | null;
  }
  if (input.minimumTermEnd !== undefined) {
    if (input.minimumTermEnd !== null && !isIsoDate(input.minimumTermEnd)) return { ok: false, field: 'minimumTermEnd' };
    value.minimumTermEnd = input.minimumTermEnd as string | null;
  }
  if (input.renewalMonths !== undefined) {
    if (input.renewalMonths !== null && (!Number.isInteger(input.renewalMonths) || (input.renewalMonths as number) < 1 || (input.renewalMonths as number) > 120)) {
      return { ok: false, field: 'renewalMonths' };
    }
    value.renewalMonths = input.renewalMonths as number | null;
  }
  return { ok: true, value };
}

/** An end reason: one of the seeded codes or free text, at most 200 characters; null when blank. */
export function checkedEndReason(reason: unknown): { ok: true; value: string | null } | { ok: false } {
  if (reason === undefined || reason === null) return { ok: true, value: null };
  if (typeof reason !== 'string') return { ok: false };
  const trimmed = reason.trim();
  if (trimmed.length > 200) return { ok: false };
  return { ok: true, value: trimmed.length === 0 ? null : trimmed };
}
