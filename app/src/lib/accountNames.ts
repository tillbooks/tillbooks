/**
 * Where a list of bookings says an account's NAME beside its number (owner, 22.12.2026): the first time the account
 * comes in the list, never, or always. One rule for the Journal and the review page, by the one preference
 * `journal.account_names`, which follows the company's `journal.account_names_default` until a person chooses.
 */
export const ACCOUNT_NAMES_PREF = 'journal.account_names';
export type AccountNames = 'once' | 'number' | 'always';

/** A fresh reader of one list, asked in the order the list is drawn: does this account show its name here? */
export function accountNamer(names: AccountNames): (accountId: string) => boolean {
  const seen = new Set<string>();
  return (accountId) => {
    if (names !== 'once') return names === 'always';
    if (seen.has(accountId)) return false;
    seen.add(accountId);
    return true;
  };
}
