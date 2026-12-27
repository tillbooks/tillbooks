/**
 * Which account an exchange difference is booked on (A22 US-A22.10): 3806 for customers, 4906 for suppliers and 6949 for
 * the valuation at a period end, or the accounts the company names, gains and losses apart and per currency if it wants.
 */

import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Err, Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import {
  DIFFERENCE_ACCOUNT_SETTINGS,
  differenceAccountFor,
  differenceAccountSetting,
  readDifferenceAccounts,
  type DifferenceArea,
  type DifferenceSide,
} from '../settings/differenceAccountSettings.js';
import { ROLE_ACCOUNT_NUMBER } from './accounts.js';
import type { ResolvedAccount } from './accounts.js';

/** The account of each area while the company names none: a gain and a loss net on it. Asked, not kept: this file loads before `accounts.ts` is through. */
const ownAccounts = (): Readonly<Record<DifferenceArea, string>> => ({
  sales: ROLE_ACCOUNT_NUMBER.salesFxRealised,
  purchase: ROLE_ACCOUNT_NUMBER.purchaseFxRealised,
  valuation: '6949',
});

const ROLE_NAME: Readonly<Record<DifferenceArea, string>> = { sales: 'salesFxRealised', purchase: 'purchaseFxRealised', valuation: 'fxValuation' };

interface AccountRow {
  id: string;
  number: string;
  name: string;
  type: string;
  archived: number;
}

const accountRow = (ctx: WorkspaceContext, number: string): AccountRow | undefined =>
  ctx.store.db.prepare('SELECT id, number, name, type, archived FROM account WHERE workspace_id = ? AND number = ?').get(ctx.workspaceId, number) as AccountRow | undefined;

const problemOf = (row: AccountRow | undefined): string | null =>
  row === undefined ? 'missing' : row.archived === 1 ? 'archived' : row.type !== 'income' && row.type !== 'expense' ? 'not_a_result_account' : null;

/** The account for a gain or a loss in `currency`. A named account that cannot be booked on refuses: nothing is booked elsewhere unseen. */
export function resolveDifferenceAccount(ctx: WorkspaceContext, area: DifferenceArea, side: DifferenceSide, currency: string): ResolvedAccount | Result {
  const setting = differenceAccountSetting(area, side);
  const named = differenceAccountFor(String(getSetting<string>(ctx, setting) ?? ''), currency);
  const number = named ?? ownAccounts()[area];
  const row = accountRow(ctx, number);
  const reason = named === null ? (row === undefined ? 'missing' : row.archived === 1 ? 'archived' : null) : problemOf(row);
  if (reason !== null || row === undefined) return err('needs_account', { role: ROLE_NAME[area], number, reason: reason ?? 'missing', ...(named === null ? {} : { setting }) });
  return { id: row.id, number: row.number, label: row.name };
}

/** Why a value of one of the settings is refused: unreadable, or an account that is not there, archived, or no income or expense account. */
export function refuseDifferenceAccounts(ctx: WorkspaceContext, key: string, value: unknown): Err | null {
  const read = readDifferenceAccounts(String(value));
  if ('unreadable' in read) return err('invalid_setting_value', { key, value, unreadable: read.unreadable, expected: 'an account number, or one per currency: 6950, EUR 6951' }) as Err;
  for (const number of [read.other, ...read.byCurrency.values()]) {
    if (number === null) continue;
    const reason = problemOf(accountRow(ctx, number));
    if (reason !== null) return err('invalid_setting_value', { key, value, accountNumber: number, reason }) as Err;
  }
  return null;
}

/**
 * Is an account number one that exchange differences are booked on: TILL's three, and every account a setting names or ever
 * named, because the entries booked on it stay where they are.
 */
export function differenceAccounts(ctx: WorkspaceContext): (number: string) => boolean {
  const numbers = new Set<string>(Object.values(ownAccounts()));
  const add = (value: unknown): void => {
    const read = readDifferenceAccounts(String(value ?? ''));
    if ('unreadable' in read) return;
    for (const number of [read.other, ...read.byCurrency.values()]) if (number !== null) numbers.add(number);
  };
  for (const key of DIFFERENCE_ACCOUNT_SETTINGS) add(getSetting<string>(ctx, key));
  const past = ctx.store.db
    .prepare(`SELECT old_value_json AS o, new_value_json AS n FROM workspace_setting_change WHERE workspace_id = ? AND key IN (${DIFFERENCE_ACCOUNT_SETTINGS.map(() => '?').join(', ')})`)
    .all(ctx.workspaceId, ...DIFFERENCE_ACCOUNT_SETTINGS) as { o: string | null; n: string | null }[];
  for (const row of past) for (const json of [row.o, row.n]) if (json !== null) add(JSON.parse(json));
  return (number) => numbers.has(number);
}
