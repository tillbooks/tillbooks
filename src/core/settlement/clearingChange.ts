/**
 * CHANGING A SOURCE'S CLEARING ACCOUNT («gilt ab», A42 section 18): from which day the new one counts, what that does to
 * the list, and what the change leaves behind.
 *
 *  - `planClearing`: the list after a save of the template, or the refusal. Pure on the book, so the save, the draft of an
 *    agent's call and the question answer the same.
 *  - `writeClearing`: one version, the whole list. Only `set_settlement_template` calls it, in its own transaction.
 *  - `lastUse`: the last booking of the source on the account. The day after it is what TILL proposes, tomorrow included.
 *
 * A day is never guessed: an account that was in use is let go only from a day somebody said (`clearing_from_required`),
 * and where the template changed its account before days were kept, the whole list is asked for with TILL's proposal
 * beside it (`clearing_days_required`).
 *
 * §H-TENANT on every query.
 */

import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Err } from '../result.js';
import { isLiveNow } from '../ledger/reversalChain.js';
import { getSetting } from '../settings/settings.js';
import { bookOfOne, clearingListOf, handBookingsOn, payoutOf } from './clearingDays.js';
import type { ClearingList, ClearingRow } from './clearingDays.js';
import { OF_SOURCE } from './clearingMoney.js';
import { isSettlementDay } from './format.js';

export const CLEARING_REFUSALS: Readonly<Record<string, string>> = {
  clearing_from_required: 'the account changes and the one before was in use: say from which day the new one counts (clearingFrom, a day or beginning)',
  clearing_days_required: 'the account changed before and nobody said from which day: send the whole list (clearingDays), the proposal is one',
  clearing_days_not_rising: 'every account starts on a later day than the one before it',
  clearing_days_last: 'the last account of the list is the one the template names',
  clearing_account_is_bank: 'this is the account of a bank account: a payout arrives there, so it cannot be the clearing account (setting settlement.clearing_on_bank_account: a provider whose balance is kept as a bank account)',
};

const refuse = (code: string, more: Record<string, unknown> = {}): Err => err(code, { reason: CLEARING_REFUSALS[code] ?? code, ...more }) as Err;
const invalid = (field: string, reason: string): Err => err('invalid_input', { field, reason }) as Err;

/** More accounts than this is no list a person made. */
export const CLEARING_DAYS_MAX = 50;
export const FROM_BEGINNING = 'beginning';

export interface ClearingInput {
  clearingFrom?: unknown;
  clearingDays?: unknown;
  clearingReason?: unknown;
}

export interface ClearingPlan {
  /** The list after the save; null: it stays as it is. */
  rows: ClearingRow[] | null;
  reason: string | null;
}

export const dayAfter = (day: string): string => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
};

const numberOf = (ctx: WorkspaceContext, id: string): string | null =>
  (ctx.store.db.prepare('SELECT number FROM account WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, id) as { number: string } | undefined)?.number ?? null;

/** The account of a bank account, unless the company clears on one (`settlement.clearing_on_bank_account`). */
const isBankLedger = (ctx: WorkspaceContext, id: string): boolean =>
  getSetting<string>(ctx, 'settlement.clearing_on_bank_account') !== 'allow' &&
  ctx.store.db.prepare('SELECT 1 FROM bank_account WHERE workspace_id = ? AND ledger_account_id = ?').get(ctx.workspaceId, id) !== undefined;

/** Why a save would refuse this account as the next clearing account, or null: the question says the same as the save. */
export const refusedAsClearing = (ctx: WorkspaceContext, id: string): Err | null =>
  isBankLedger(ctx, id) ? refuse('clearing_account_is_bank', { field: 'clearingAccountId', account: numberOf(ctx, id) }) : null;

/** Two neighbours never name the same account: the later one would say nothing. */
const joined = (rows: readonly ClearingRow[]): ClearingRow[] => rows.filter((r, i) => i === 0 || (rows[i - 1] as ClearingRow).accountId !== r.accountId);

const sameRows = (a: readonly ClearingRow[], b: readonly ClearingRow[]): boolean => a.length === b.length && a.every((r, i) => r.accountId === b[i]?.accountId && r.from === b[i]?.from);

/** An answer's list, by number as well as by id. */
export const describeDays = (ctx: WorkspaceContext, rows: readonly ClearingRow[]): { accountId: string; accountNumber: string | null; from: string | null }[] =>
  rows.map((r) => ({ accountId: r.accountId, accountNumber: numberOf(ctx, r.accountId), from: r.from }));

/** The list with `accountId` counting from a day: every stretch that starts on or after it is let go. */
export function withFrom(rows: readonly ClearingRow[], accountId: string, from: string): ClearingRow[] {
  if (from === FROM_BEGINNING) return [{ accountId, from: null }];
  return joined([...rows.filter((r) => r.from === null || r.from < from), { accountId, from }]);
}

/**
 * The day of the last standing booking of the source, a payment of its sales by another source included, or of the last payout off the account, by hand included. Null when
 * there is none. `until`: only what was booked before that moment, and only what stands on the account: how long an account
 * was in use before the template changed.
 */
export function lastUse(ctx: WorkspaceContext, source: { system: string; processor: string }, accountId: string, until: string | null = null): string | null {
  const booked = ctx.store.db
    .prepare(
      `SELECT e.id, e.date FROM journal_entry e
        WHERE e.workspace_id = @ws AND e.status = 'posted' AND e.id IN (${OF_SOURCE})
          AND (@until IS NULL OR (e.created_at <= @until AND EXISTS (SELECT 1 FROM journal_line l WHERE l.entry_id = e.id AND l.account_id = @account)))
        ORDER BY e.date DESC, e.rowid DESC`,
    )
    .all({ ws: ctx.workspaceId, system: source.system, processor: source.processor, account: accountId, until }) as { id: string; date: string }[];
  let last: string | null = booked.find((e) => isLiveNow(ctx, e.id))?.date ?? null;
  const one = bookOfOne(ctx, accountId);
  for (const e of handBookingsOn(ctx, accountId)) {
    if (last !== null && e.date <= last) break;
    if (until !== null && e.at > until) continue;
    if (payoutOf(one, e.date, 1, e.lines).counted.size === 0 || !isLiveNow(ctx, e.id)) continue;
    last = e.date;
    break;
  }
  return last;
}

interface Change {
  account: string;
  /** The moment the template took it; null for the first. */
  at: string | null;
}

/** The accounts the template named, oldest first, without the bank accounts it named by mistake. */
function historyOf(ctx: WorkspaceContext, source: { system: string; processor: string }): Change[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT json_extract(c.new_json, '$.clearingAccountId') AS account, c.at FROM settlement_template_change c
         JOIN settlement_template t ON t.id = c.template_id AND t.workspace_id = c.workspace_id
        WHERE c.workspace_id = ? AND t.source_system = ? AND t.source_processor = ? ORDER BY c.rowid`,
    )
    .all(ctx.workspaceId, source.system, source.processor) as { account: string; at: string }[];
  const out: Change[] = [];
  for (const r of rows) {
    if (isBankLedger(ctx, r.account) || out[out.length - 1]?.account === r.account) continue;
    out.push({ account: r.account, at: out.length === 0 ? null : r.at });
  }
  return out;
}

/**
 * TILL's proposal of the whole list, for a person to take or change: each account from the day after the last booking on
 * the one before. An account that was never used falls out. `next`: the account the template is about to take.
 */
export function proposedDays(ctx: WorkspaceContext, list: ClearingList, next: string): ClearingRow[] {
  const steps: Change[] = list.confirmed ? [] : historyOf(ctx, list);
  let rows: ClearingRow[] = list.confirmed ? [...list.rows] : steps.slice(0, 1).map((s) => ({ accountId: s.account, from: null }));
  const change = (accountId: string, last: string | null): void => {
    const prev = rows[rows.length - 1] as ClearingRow;
    if (prev.accountId === accountId) return;
    rows = last === null ? joined([...rows.slice(0, -1), { accountId, from: prev.from }]) : withFrom(rows, accountId, dayAfter(last));
  };
  for (const s of steps.slice(1)) change(s.account, lastUse(ctx, list, (rows[rows.length - 1] as ClearingRow).accountId, s.at));
  const now = (list.rows[list.rows.length - 1] as ClearingRow).accountId;
  if (rows.length === 0) rows = [{ accountId: now, from: null }];
  // What the template names today is the last of the list, a bank account too: the person sees it and changes it.
  change(now, lastUse(ctx, list, (rows[rows.length - 1] as ClearingRow).accountId, null));
  if (next !== now) change(next, lastUse(ctx, list, now));
  return rows;
}

function readDays(ctx: WorkspaceContext, given: unknown, last: string): ClearingRow[] | Err {
  if (!Array.isArray(given) || given.length === 0 || given.length > CLEARING_DAYS_MAX) return invalid('clearingDays', `the whole list: 1 to ${CLEARING_DAYS_MAX} of { accountId, from }, the first without a day`);
  const rows: ClearingRow[] = [];
  for (const [i, x] of given.entries()) {
    const at = `clearingDays[${i}]`;
    const { accountId, from } = (typeof x === 'object' && x !== null ? x : {}) as { accountId?: unknown; from?: unknown };
    if (typeof accountId !== 'string' || accountId.length === 0) return invalid(`${at}.accountId`, 'an account');
    if (i === 0 ? from !== null && from !== undefined : !isSettlementDay(from)) return invalid(`${at}.from`, i === 0 ? 'the first account counts from the beginning: leave the day out' : 'the first day it counts, YYYY-MM-DD');
    const account = ctx.store.db.prepare('SELECT number, type FROM account WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, accountId) as { number: string; type: string } | undefined;
    if (account === undefined) return err('invalid_account', { field: `${at}.accountId`, account: accountId, reason: 'no_such_account' }) as Err;
    if (account.type !== 'asset' && account.type !== 'liability') return err('invalid_account', { field: `${at}.accountId`, account: account.number, reason: 'the clearing account holds the processor balance, so it must be a balance account (asset or liability)' }) as Err;
    if (isBankLedger(ctx, accountId)) return refuse('clearing_account_is_bank', { field: `${at}.accountId`, account: account.number });
    const before = rows[i - 1];
    if (before !== undefined && before.from !== null && (from as string) <= before.from) return refuse('clearing_days_not_rising', { field: `${at}.from`, from, before: before.from });
    if (before !== undefined && before.accountId === accountId) return invalid(`${at}.accountId`, 'the account before it is the same one: leave the row out');
    rows.push({ accountId, from: i === 0 ? null : (from as string) });
  }
  if ((rows[rows.length - 1] as ClearingRow).accountId !== last) return refuse('clearing_days_last', { field: 'clearingDays' });
  return rows;
}

/** The list after a save of the template with `accountId`, or why it cannot be saved (module header). */
export function planClearing(ctx: WorkspaceContext, source: { system: string; processor: string }, accountId: string, input: ClearingInput): ClearingPlan | Err {
  const given = (x: unknown): boolean => x !== undefined && x !== null;
  const { clearingFrom: from, clearingDays: days, clearingReason: why } = input;
  if (given(from) && given(days)) return invalid('clearingFrom', 'either clearingFrom or clearingDays');
  if (given(why) && (typeof why !== 'string' || why.length > 500)) return invalid('clearingReason', 'why, in a line (at most 500 characters)');
  if (given(why) && !given(from) && !given(days)) return invalid('clearingReason', 'only beside clearingFrom or clearingDays');
  if (given(from) && from !== FROM_BEGINNING && !isSettlementDay(from)) return invalid('clearingFrom', `the first day the account counts, YYYY-MM-DD, or ${FROM_BEGINNING}`);
  const reason = typeof why === 'string' && why.trim().length > 0 ? why.trim() : null;
  const list = clearingListOf(ctx, source.system, source.processor);
  const last = list === null ? null : (list.rows[list.rows.length - 1] as ClearingRow);
  const told = (rows: ClearingRow[]): ClearingPlan => ({ rows: list !== null && list.confirmed && sameRows(list.rows, rows) ? null : rows, reason });

  if (given(days)) {
    const rows = readDays(ctx, days, accountId);
    return 'ok' in rows ? rows : told(rows);
  }
  const changes = last === null || last.accountId !== accountId;
  if (changes && isBankLedger(ctx, accountId)) return refuse('clearing_account_is_bank', { field: 'clearingAccountId', account: numberOf(ctx, accountId) });
  if (list === null || last === null) return given(from) && from !== FROM_BEGINNING ? invalid('clearingFrom', 'the source has no account before this one: it counts from the beginning') : { rows: null, reason: null };
  if (from === FROM_BEGINNING) return told([{ accountId, from: null }]);
  if (!given(from)) {
    if (!changes) return { rows: null, reason: null };
    // Never used, neither this account nor one before it: there is no booking a day could divide.
    const used = [last.accountId, ...list.former].map((id) => lastUse(ctx, list, id)).reduce((a, b) => (a === null || (b !== null && b > a) ? b : a), null);
    if (used === null) return told(list.confirmed ? joined([...list.rows.slice(0, -1), { accountId, from: last.from }]) : [{ accountId, from: null }]);
    const proposed = describeDays(ctx, proposedDays(ctx, list, accountId));
    if (!list.confirmed) return refuse('clearing_days_required', { field: 'clearingDays', proposed });
    return refuse('clearing_from_required', { field: 'clearingFrom', account: numberOf(ctx, last.accountId), lastDay: used, from: dayAfter(used) });
  }
  if (!list.confirmed) return refuse('clearing_days_required', { field: 'clearingDays', proposed: describeDays(ctx, proposedDays(ctx, list, accountId)) });
  if (!changes && list.rows.length === 1) return invalid('clearingFrom', 'the source has had one account only: it counts from the beginning');
  return told(withFrom(changes ? list.rows : list.rows.slice(0, -1), accountId, from as string));
}

/** One version of the list, written whole. The template is written in the same transaction, by the caller. */
export function writeClearing(ctx: WorkspaceContext, source: { system: string; processor: string }, plan: ClearingPlan): void {
  if (plan.rows === null) return;
  const db = ctx.store.db;
  const { version } = db
    .prepare('SELECT COALESCE(MAX(version), 0) + 1 AS version FROM settlement_clearing_day WHERE workspace_id = ? AND source_system = ? AND source_processor = ?')
    .get(ctx.workspaceId, source.system, source.processor) as { version: number };
  const insert = db.prepare(
    `INSERT INTO settlement_clearing_day (id, workspace_id, source_system, source_processor, version, position, account_id, starts_on, reason, actor, at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const now = ctx.clock.now();
  for (const [i, r] of plan.rows.entries()) insert.run(ctx.ids.next('stlclr'), ctx.workspaceId, source.system, source.processor, version, i, r.accountId, r.from, plan.reason, ctx.actor, now);
}
