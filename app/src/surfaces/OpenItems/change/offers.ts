/**
 * The first offers of the open items line, each the company's own choice (D172, 26.12.2026). They only shape what is
 * offered first: another day stays one pick away, and the engine judges every act as before.
 * While a setting is unread, or this person may not read it, the default is offered.
 */
import { addDays } from '../../../lib/bookDay';
import { useMemo } from 'react';

import { useSetting } from '../../../lib/useSetting';

export const MORE_TIME_DAYS_SETTING = 'open_items.more_time_days';
export const PAUSE_UNTIL_SETTING = 'contacts.pause_until';
export const BLOCK_SCOPE_SETTING = 'contacts.block_scope';

const DEFAULT_DAYS = [14, 30, 60];

/** The steps for more time, in days from today: whole days 1 to 365, each once, rising. One step that is not such a day, and the default is offered: never half a list. */
export function moreDaysOf(value: unknown): number[] {
  if (typeof value !== 'string') return DEFAULT_DAYS;
  const parts = value.split(',').map((part) => part.trim()).filter((part) => part !== '');
  if (parts.length === 0 || !parts.every((part) => /^[0-9]{1,3}$/.test(part) && Number(part) >= 1 && Number(part) <= 365)) return DEFAULT_DAYS;
  return [...new Set(parts.map(Number))].sort((a, b) => a - b);
}

export type PauseUntil = 'end_of_month' | 'end_of_next_month' | 'days_30' | 'days_90';
const PAUSES: readonly string[] = ['end_of_month', 'end_of_next_month', 'days_30', 'days_90'];
export const pauseUntilOf = (value: unknown): PauseUntil => (typeof value === 'string' && PAUSES.includes(value) ? (value as PauseUntil) : 'end_of_next_month');

/** The day a pause first offers to run to. */
export function pauseDefault(today: string, until: PauseUntil = 'end_of_next_month'): string {
  if (until === 'days_30') return addDays(today, 30);
  if (until === 'days_90') return addDays(today, 90);
  const [y, m] = [Number(today.slice(0, 4)), Number(today.slice(5, 7))];
  // Day 0 of a month is the last day of the month before it; `m` counts from 1, Date.UTC's month from 0.
  return new Date(Date.UTC(y, until === 'end_of_month' ? m : m + 1, 0, 12)).toISOString().slice(0, 10);
}

export type BlockScope = 'all' | 'orders' | 'invoices';
export const blockScopeOf = (value: unknown): BlockScope => (value === 'orders' || value === 'invoices' ? value : 'all');
/** The engine's order of what a block stops: orders, then orders and invoices, then quotes too. */
const REACH: readonly string[] = ['orders', 'invoices', 'all'];
/** The scope the line sends: the company's, but never narrower than a block already in force. */
export function blockScopeToSend(setting: BlockScope, inForce: string | null): BlockScope {
  return inForce !== null && REACH.indexOf(inForce) > REACH.indexOf(setting) ? (inForce as BlockScope) : setting;
}

/** The three first offers of one book. */
export interface Offers {
  moreDays: number[];
  pauseUntil: PauseUntil;
  blockScope: BlockScope;
}
export const DEFAULT_OFFERS: Offers = { moreDays: DEFAULT_DAYS, pauseUntil: 'end_of_next_month', blockScope: 'all' };

/** Read once for a page, and only for somebody who may change something: a reader asks the engine nothing. */
export function useOffers(workspaceId: string | null): Offers {
  const moreDays = moreDaysOf(useSetting(workspaceId, MORE_TIME_DAYS_SETTING));
  const pauseUntil = pauseUntilOf(useSetting(workspaceId, PAUSE_UNTIL_SETTING));
  const blockScope = blockScopeOf(useSetting(workspaceId, BLOCK_SCOPE_SETTING));
  const days = moreDays.join(',');
  // eslint-disable-next-line react-hooks/exhaustive-deps -- the list is new on every render, its content is the dependency
  return useMemo(() => ({ moreDays, pauseUntil, blockScope }), [days, pauseUntil, blockScope]);
}
