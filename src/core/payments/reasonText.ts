/**
 * The two reasons a person types on a payment (US-A14.29, US-A14.28), read by one rule, the one `refundReason` has: characters
 * nobody can see are no reason, and a sentence has an end. A leaf.
 */
import { err } from '../result.js';
import type { Err } from '../result.js';
import { optionalText } from '../ledger/inputGuards.js';

export const PAYMENT_REASON_MAX = 500;

/** What was said, or '' when nothing was. */
export function reasonText(value: string | undefined): string {
  const said = (value ?? '').trim();
  return said.replace(/[\s\p{Cf}]/gu, '') === '' ? '' : said;
}

export function reasonShape(value: unknown, field: string): Err | null {
  const bad = optionalText(value, field);
  if (bad !== null) return bad;
  return typeof value === 'string' && value.trim().length > PAYMENT_REASON_MAX ? err('invalid_input', { field, maxLength: PAYMENT_REASON_MAX }) : null;
}
