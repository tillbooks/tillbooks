/**
 * The company's OWN VAT number, one reading for every verb that stores it (`update_company_profile`, `vat_configure`, the
 * bootstrap). It is the UID of the registered business with a suffix in one of the three languages (MWSTG Art. 26 lit. a,
 * UIDG), so it answers to the same check digit as the UID and under the same setting (`company.uid_check`). Stored in one
 * form, `CHE-123.456.788 MWST`: an invoice prints the suffix in its own language.
 */
import type { WorkspaceContext } from '../context.js';
import { getSetting } from '../settings/settings.js';
import { readUid, uidCheckDigitValid } from './uid.js';

const SUFFIX = /(?:MWST|TVA|IVA)$/i;

/** The stored form, or why there is none. A number that is on file already is not judged again. */
export function readOwnVatNumber(ctx: WorkspaceContext, typed: unknown): { value: string } | { reason: 'form' | 'check_digit' } {
  const text = typeof typed === 'string' ? typed.trim() : '';
  const uid = SUFFIX.test(text) ? readUid(text) : null;
  if (uid === null) return { reason: 'form' };
  const { mwst_no: stored } = ctx.store.db.prepare('SELECT mwst_no FROM workspace WHERE id = ?').get(ctx.workspaceId) as { mwst_no: string | null };
  // The same digits in another form (an older book, a foreign row) are on file too.
  if (uid !== readUid(stored ?? '') && getSetting<string>(ctx, 'company.uid_check') === 'check_digit' && !uidCheckDigitValid(uid.replace(/[^A-Z0-9]/g, ''))) return { reason: 'check_digit' };
  return { value: `${uid} MWST` };
}

/** The details of a refusal, the same for each verb. */
export const ownVatNumberExpected = (reason: 'form' | 'check_digit'): Record<string, string> =>
  reason === 'form'
    ? { expected: 'CHE-###.###.### MWST (or TVA, IVA)' }
    : { reason, expected: 'a number whose ninth digit is the check digit of the first eight', setting: 'company.uid_check' };
