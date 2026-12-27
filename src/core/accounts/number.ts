/**
 * An account number as it is stored, and when two of them look the same. A chart with «1020» and «10 20» has two
 * accounts a reader cannot tell apart, and a booking on the wrong one shows nowhere.
 */
import { normalizeText } from '../text/normalize.js';
import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Result } from '../result.js';

/** Spaces, breaks and characters that show nothing. */
const UNSEEN = /[\s\p{Cc}\p{Cf}\p{Z}]/gu;

/** The text without what shows nothing at its ends. */
export function cutEnds(value: string): string {
  return value.replace(/^[\s\p{Cc}\p{Cf}\p{Z}]+|(?<![\s\p{Cc}\p{Cf}\p{Z}])[\s\p{Cc}\p{Cf}\p{Z}]+$/gu, '');
}

/** Wide characters as the ordinary ones they show, every dash as «-». Nothing else is rewritten: a raised ² is no 2. */
function ordinary(value: string): string {
  return normalizeText(value, 'NFC')
    .replace(/[\uff01-\uff5e]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/[\p{Pd}\u2212]/gu, '-');
}

/** What two numbers that look the same share: no space, no sign at the end, one case. */
export function accountNumberKey(value: string): string {
  return ordinary(value).replace(UNSEEN, '').replace(/^[^\p{L}\p{N}]+|(?<![^\p{L}\p{N}])[^\p{L}\p{N}]+$/gu, '').toLowerCase();
}

/** The number to store, or the refusal: never empty, no space inside, no digit but 0 to 9, a letter or a digit at both ends. */
export function readAccountNumber(value: string): { number: string } | Result {
  const number = cutEnds(ordinary(value));
  if (number === '') return err('invalid_input', { field: 'number', reason: 'empty' });
  if (number.search(UNSEEN) !== -1) return err('invalid_input', { field: 'number', reason: 'space_inside', number });
  if (/(?![0-9])\p{N}/u.test(number)) return err('invalid_input', { field: 'number', reason: 'other_digits', number });
  if (!/^[\p{L}\p{N}](?:.*[\p{L}\p{N}])?$/u.test(number)) return err('invalid_input', { field: 'number', reason: 'sign_at_the_end', number });
  return { number };
}

/** The account whose number looks like this one, an older one stored with a space included. */
export function accountLookingLike(ctx: WorkspaceContext, number: string): { id: string; number: string } | undefined {
  const exact = ctx.store.db.prepare('SELECT id, number FROM account WHERE workspace_id = ? AND number = ?').get(ctx.workspaceId, number) as { id: string; number: string } | undefined;
  if (exact !== undefined) return exact;
  const key = accountNumberKey(number);
  const rows = ctx.store.db.prepare('SELECT id, number FROM account WHERE workspace_id = ?').all(ctx.workspaceId) as { id: string; number: string }[];
  return rows.find((row) => accountNumberKey(row.number) === key);
}

export interface NamedAccount {
  id: string;
  number: string;
  name: string;
}

/**
 * Every account a number written down somewhere names, for a setting that is read back. Older versions stored the number
 * of an account and the text of a setting as they were typed, so both sides are compared by what a reader sees. Two
 * accounts that look alike are both the answer, and the caller refuses: a pick would book on one of them unseen. An
 * archived one nothing was ever booked on is no answer beside another, which is the way out of the refusal.
 */
export function accountsNamed(ctx: WorkspaceContext, number: string): NamedAccount[] {
  const key = accountNumberKey(number);
  const rows = ctx.store.db.prepare('SELECT id, number, name, archived FROM account WHERE workspace_id = ? ORDER BY number, id').all(ctx.workspaceId) as (NamedAccount & { archived: number })[];
  const alike = rows.filter((row) => row.number === number || (key !== '' && accountNumberKey(row.number) === key));
  const booked = ctx.store.db.prepare('SELECT 1 FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id WHERE e.workspace_id = ? AND l.account_id = ? LIMIT 1');
  const live = alike.length < 2 ? alike : alike.filter((a) => a.archived === 0 || booked.get(ctx.workspaceId, a.id) !== undefined);
  return (live.length === 0 ? alike : live).map(({ id, number: stored, name }) => ({ id, number: stored, name }));
}
