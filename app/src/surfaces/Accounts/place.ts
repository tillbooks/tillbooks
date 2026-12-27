/**
 * Where an account stands on the page: in the list, behind its group's «archiviert» or «ohne Betrag» line, or nowhere
 * until the Status filter asks for it. One rule above the settings: an account that carries an amount is never out of
 * the page, because its group's sum holds that amount.
 */
import type { Account } from './model';
import { hasAmount, type Figures } from './figures';

export type Fold = 'archived' | 'empty';
export type Place = 'list' | Fold | 'hidden';

export interface PlaceRules {
  /** The figures were read: only then is «no amount» known. */
  figures: boolean;
  /** `accounts.archived`. */
  archived: 'filter' | 'line';
  /** The Status filter is set: archived accounts are rows like the others. */
  stateFilterSet: boolean;
  /** The Status filter is on the page. Without it (a phone, filters switched off) the line is the way to them. */
  stateFilterInReach: boolean;
  /** Accounts without any amount are folded now: never under a search or a filter, nor in a book without amounts. */
  foldEmpty: boolean;
  /** Created since the page opened: a new account is seen, though it carries nothing yet. */
  fresh: ReadonlySet<string>;
}

export function placeOf(account: Account, sums: Figures, rules: PlaceRules): Place {
  const carries = rules.figures && hasAmount(sums);
  if (account.archived === true) {
    if (rules.stateFilterSet || (rules.archived === 'filter' && carries)) return 'list';
    return rules.archived === 'line' || !rules.stateFilterInReach ? 'archived' : 'hidden';
  }
  return rules.figures && rules.foldEmpty && !carries && !rules.fresh.has(account.id) ? 'empty' : 'list';
}
