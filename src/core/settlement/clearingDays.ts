/**
 * WHICH CLEARING ACCOUNT A SOURCE HAS ON WHICH DAY («gilt ab», A42 section 18).
 *
 * The book is told, it does not guess: a list says from which day each account of a source counts. The first one is open
 * to the past, each ends the day before the next starts, so a gap, an overlap and two accounts on one day cannot be
 * written down (`settlement_clearing_day`, one version is the whole list). The last account of the list is the one the
 * template names: `set_settlement_template` writes both in one transaction.
 *
 * A source without a list whose template never changed its account has that account on every day. One whose template did
 * change it is UNCONFIRMED: today's account counts on every day, and its earlier ones are named, never counted.
 *
 * THE ONE READER. Nothing in the settlement engine takes the clearing account from a template for a booking or a figure
 * (`test/settlement/clearing-days-readers.test.mjs`).
 *
 * §H-TENANT on every query.
 */

import type { WorkspaceContext } from '../context.js';
import { VAT_ACCOUNT_NUMBERS } from '../banking/bankStandards.js';
import { OPENING_KEY_PREFIX } from '../ledger/openingBalances.js';
import { isLiveNow } from '../ledger/reversalChain.js';
import { bookedSince, clearingAccountNoted, OF_ANY, OF_SOURCE } from './clearingMoney.js';

/** From which day an account counts; null: from the beginning. */
export interface ClearingRow {
  accountId: string;
  from: string | null;
}

export interface ClearingList {
  system: string;
  processor: string;
  rows: ClearingRow[];
  /** False when the template changed its account and nobody said from which day. */
  confirmed: boolean;
  /**
   * Accounts that are on no day of the list, oldest first, each once. Unconfirmed: those the template had before. Confirmed: those
   * a change let go of (`beginning`, a day on or before an earlier one, a new list) and that a booking for the source, a payment of its sales by
   * another one or a move by hand between its accounts touched, so its money and its payouts there stay named. Not the account of a bank account: all of the bank's money stands there.
   */
  former: string[];
}

/** The account of a list on a day. */
export function accountAt(rows: readonly ClearingRow[], day: string): string {
  let at = (rows[0] as ClearingRow).accountId;
  for (const r of rows) if (r.from !== null && r.from <= day) at = r.accountId;
  return at;
}

/**
 * Whose clearing account it is on a day, seen from a source with the list `own`: the one that has it that day, else nobody where it
 * is on the source's own list, else the one that had it last before, else one that takes it later. ONE rule for where a sale goes
 * (`salePair.ts`) and for what a booked one is (`bookings.ts`): two would name a finding that is none.
 */
export function holderOf<T>(others: readonly T[], rowsOf: (o: T) => readonly ClearingRow[], own: readonly ClearingRow[], accountId: string, day: string): T | null {
  const now = others.find((o) => accountAt(rowsOf(o), day) === accountId);
  if (now !== undefined) return now;
  if (own.some((r) => r.accountId === accountId)) return null;
  const since = (o: T): string | null => rowsOf(o).reduce<string | null>((at, r) => (r.accountId === accountId && (r.from ?? '') <= day ? (r.from ?? '') : at), null);
  const had = others.map((o) => ({ o, since: since(o) })).filter((x): x is { o: T; since: string } => x.since !== null);
  if (had.length > 0) return had.reduce((a, b) => (b.since > a.since ? b : a)).o;
  return others.find((o) => rowsOf(o).some((r) => r.accountId === accountId)) ?? null;
}

const keyOf = (system: string, processor: string): string => JSON.stringify([system, processor]);

/** The lists of every source with a template, or of one. */
function readLists(ctx: WorkspaceContext, only?: { system: string; processor: string }): ClearingList[] {
  const db = ctx.store.db;
  const args = { ws: ctx.workspaceId, system: only?.system ?? null, processor: only?.processor ?? null };
  const of = (table: string): string => `${table}.workspace_id = @ws AND (@system IS NULL OR (${table}.source_system = @system AND ${table}.source_processor = @processor))`;
  const templates = db
    .prepare(
      `SELECT t.id, t.source_system AS system, t.source_processor AS processor, json_extract(t.template_json, '$.clearingAccountId') AS account
         FROM settlement_template t WHERE ${of('t')} AND json_valid(t.template_json) ORDER BY t.source_system, t.source_processor`,
    )
    .all(args) as { id: string; system: string; processor: string; account: unknown }[];
  const told = new Map<string, ClearingRow[]>();
  for (const r of db
    .prepare(
      `SELECT d.source_system AS system, d.source_processor AS processor, d.account_id AS accountId, d.starts_on AS startsOn
         FROM settlement_clearing_day d
        WHERE ${of('d')} AND d.version = (SELECT MAX(m.version) FROM settlement_clearing_day m
               WHERE m.workspace_id = d.workspace_id AND m.source_system = d.source_system AND m.source_processor = d.source_processor)
        ORDER BY d.source_system, d.source_processor, d.position`,
    )
    .all(args) as { system: string; processor: string; accountId: string; startsOn: string | null }[]) {
    const k = keyOf(r.system, r.processor);
    told.set(k, [...(told.get(k) ?? []), { accountId: r.accountId, from: r.startsOn }]);
  }
  const earlier = new Map<string, string[]>();
  for (const r of db
    .prepare(
      `SELECT DISTINCT d.source_system AS system, d.source_processor AS processor, d.account_id AS accountId FROM settlement_clearing_day d
        WHERE ${of('d')} ORDER BY d.version, d.position`,
    )
    .all(args) as { system: string; processor: string; accountId: string }[]) {
    const k = keyOf(r.system, r.processor);
    earlier.set(k, [...(earlier.get(k) ?? []), r.accountId]);
  }
  const bookedOn = db.prepare(
    `SELECT 1 FROM journal_line l WHERE l.account_id = @account
        AND l.entry_id IN (${OF_SOURCE}) LIMIT 1`,
  );
  const isBank = db.prepare('SELECT 1 FROM bank_account WHERE workspace_id = ? AND ledger_account_id = ?');
  const before = new Map<string, Set<string>>();
  for (const r of db
    .prepare(
      `SELECT c.template_id AS id, json_extract(c.old_json, '$.clearingAccountId') AS account
         FROM settlement_template_change c JOIN settlement_template t ON t.id = c.template_id AND t.workspace_id = c.workspace_id
        WHERE ${of('t')} AND json_valid(c.old_json) AND json_extract(c.old_json, '$.clearingAccountId') <> json_extract(c.new_json, '$.clearingAccountId')
        ORDER BY c.rowid`,
    )
    .all(args) as { id: string; account: string }[]) {
    before.set(r.id, (before.get(r.id) ?? new Set()).add(r.account));
  }
  return templates.flatMap((t): ClearingList[] => {
    if (typeof t.account !== 'string' || t.account.length === 0) return [];
    const rows = told.get(keyOf(t.system, t.processor));
    // A list that does not end with the template's account is not this template's: something else wrote the template.
    if (rows !== undefined && rows[rows.length - 1]?.accountId === t.account) {
      const letGo = [...new Set([...(before.get(t.id) ?? []), ...(earlier.get(keyOf(t.system, t.processor)) ?? [])])].filter((a) => !rows.some((r) => r.accountId === a));
      let hand: ReadonlySet<string> | null = null;
      const former = letGo.filter((account) => {
        if (isBank.get(ctx.workspaceId, account) !== undefined) return false;
        if (bookedOn.get({ ws: ctx.workspaceId, system: t.system, processor: t.processor, account }) !== undefined) return true;
        // A payout by hand alone keeps nothing: a till named by mistake and corrected «from the beginning» has those too.
        hand ??= movedByHand(ctx, t, rows);
        return hand.has(account);
      });
      return [{ system: t.system, processor: t.processor, rows, confirmed: true, former }];
    }
    const former = [...(before.get(t.id) ?? [])].filter((a) => a !== t.account);
    for (const r of rows ?? []) if (r.accountId !== t.account && !former.includes(r.accountId)) former.push(r.accountId);
    return [{ system: t.system, processor: t.processor, rows: [{ accountId: t.account, from: null }], confirmed: former.length === 0, former }];
  });
}

/** The list of one source, or null without a template. */
export function clearingListOf(ctx: WorkspaceContext, system: string, processor: string): ClearingList | null {
  return readLists(ctx, { system, processor })[0] ?? null;
}

/** The account a source's bookings of one day stand on, or null without a template. */
export function clearingOn(ctx: WorkspaceContext, system: string, processor: string, day: string): string | null {
  const list = clearingListOf(ctx, system, processor);
  return list === null ? null : accountAt(list.rows, day);
}

/** Every account a source has or had, today's first: what an old booking of it can stand on. */
export function clearingAccountsEver(list: ClearingList): string[] {
  return [...new Set([...[...list.rows].reverse().map((r) => r.accountId), ...[...list.former].reverse()])];
}

/**
 * The clearing account one booking of the source stands on, as it was kept (`clearingMoney.ts`). Where nobody can say, and for an
 * entry a person is about to link: that of its day when it has a line there, else the first one the source has or had that it touches.
 */
export function clearingAccountOfEntry(ctx: WorkspaceContext, list: ClearingList, entryId: string): string {
  const noted = clearingAccountNoted(ctx, list, entryId);
  if (noted !== null) return noted;
  const own = ctx.store.db
    .prepare('SELECT DISTINCT e.date, l.account_id AS accountId FROM journal_entry e JOIN journal_line l ON l.entry_id = e.id WHERE e.workspace_id = ? AND e.id = ?')
    .all(ctx.workspaceId, entryId) as { date: string; accountId: string }[];
  const day = accountAt(list.rows, own[0]?.date ?? '');
  const on = new Set(own.map((l) => l.accountId));
  return on.has(day) ? day : (clearingAccountsEver(list).find((id) => on.has(id)) ?? day);
}

export interface ClearingAccount {
  id: string;
  number: string;
  name: string;
}

export const settlementSourceKey = (s: { system: string; processor: string }): string => `settlement:${s.system}:${s.processor}`;

/** The clearing accounts of every source at once, read once per call. */
export class ClearingBook {
  readonly lists: readonly ClearingList[];
  /** Every account a source has or had. */
  readonly accounts: ReadonlyMap<string, ClearingAccount>;
  private readonly days: string[];
  private readonly sets = new Map<number, ReadonlySet<string>>();

  constructor(ctx: WorkspaceContext, lists?: readonly ClearingList[]) {
    this.lists = lists ?? readLists(ctx);
    const read = ctx.store.db.prepare('SELECT id, number, name FROM account WHERE workspace_id = ? AND id = ?');
    const accounts = new Map<string, ClearingAccount>();
    for (const l of this.lists) {
      for (const id of clearingAccountsEver(l)) {
        const a = accounts.has(id) ? undefined : (read.get(ctx.workspaceId, id) as ClearingAccount | undefined);
        if (a !== undefined) accounts.set(id, a);
      }
    }
    this.accounts = accounts;
    this.days = [...new Set(this.lists.flatMap((l) => l.rows.flatMap((r) => (r.from === null ? [] : [r.from]))))].sort();
  }

  /** The accounts that are some source's on this day. */
  on(day: string): ReadonlySet<string> {
    let i = 0;
    while (i < this.days.length && (this.days[i] as string) <= day) i += 1;
    const known = this.sets.get(i);
    if (known !== undefined) return known;
    const set = new Set(this.lists.map((l) => accountAt(l.rows, day)));
    this.sets.set(i, set);
    return set;
  }

  /** The accounts that are some source's on any day of the window, by number. */
  within(from: string, to: string): ClearingAccount[] {
    const ids = new Set([...this.on(from), ...this.days.filter((d) => d > from && d <= to).flatMap((d) => [...this.on(d)])]);
    return [...ids].flatMap((id) => this.accounts.get(id) ?? []).sort((a, b) => a.number.localeCompare(b.number));
  }

  /** An account that is nobody's on this day: some source has given it up, or none has taken it yet. */
  givenUp(accountId: string, day: string): boolean {
    return this.lists.some((l) => l.former.includes(accountId) || l.rows.some((r) => r.accountId === accountId && (r.from === null || r.from <= day)));
  }

  /** The sources that have or had the account. */
  sourcesOf(accountId: string): string[] {
    return this.lists.filter((l) => l.former.includes(accountId) || l.rows.some((r) => r.accountId === accountId)).map(settlementSourceKey);
  }
}

/** One line of an entry, positive when the money leaves the account. */
export interface MoneyLine {
  accountId: string;
  number: string;
  type: string;
  outMinor: number;
}

export interface PayoutRead {
  /** What left the clearing accounts of the day as a payout, by account; negative where it came back. */
  counted: Map<string, number>;
  /** What left an account that was no clearing account that day, and is no part of the figure. */
  named: Map<string, number>;
}

/** Shares `total` out over the accounts whose own movement runs the same way, in their order. */
function share(total: number, over: readonly [string, number][], into: Map<string, number>, sign: 1 | -1): void {
  let left = total;
  for (const [id, minor] of over) {
    if (left === 0) return;
    if (Math.sign(minor) !== Math.sign(left)) continue;
    const part = Math.abs(minor) < Math.abs(left) ? minor : left;
    into.set(id, (into.get(id) ?? 0) + part * sign);
    left -= part;
  }
}

/**
 * What one entry pays out (A42 section 18). `day` is the day of the first entry of its reversal chain and `sign` its
 * place in it: a reversal is read as the entry it takes back, and counts against it.
 *
 *  - What leaves the accounts of the day, net of what comes into them, is a payout when a balance account that is no VAT
 *    account stands on the other side. Rent paid from a till that clears a source is none.
 *  - Into an account given up before that day it is a payout as well; out of one it is the balance moving along.
 *  - From or into an account that starts later it is the balance moving along too, a day too early: named, not counted.
 *  - What leaves an account given up as a payout is named: the figure is without it.
 */
export function payoutOf(book: ClearingBook, day: string, sign: 1 | -1, lines: readonly MoneyLine[]): PayoutRead {
  const counted = new Map<string, number>();
  const named = new Map<string, number>();
  const now = book.on(day);
  const net = new Map<string, number>();
  const rest = new Map<string, { type: string; number: string; out: number }>();
  for (const l of lines) {
    const out = l.outMinor * sign;
    if (now.has(l.accountId) || book.accounts.has(l.accountId)) net.set(l.accountId, (net.get(l.accountId) ?? 0) + out);
    else {
      const r = rest.get(l.accountId) ?? { type: l.type, number: l.number, out: 0 };
      r.out += out;
      rest.set(l.accountId, r);
    }
  }
  const moved = [...net].filter(([, minor]) => minor !== 0);
  const ofNow = moved.filter(([id]) => now.has(id));
  const gone = moved.filter(([id]) => !now.has(id) && book.givenUp(id, day));
  const later = moved.filter(([id]) => !now.has(id) && !book.givenUp(id, day));
  const sum = (x: readonly [string, number][]): number => x.reduce((s, [, minor]) => s + minor, 0);
  /** Does the money that left (or came) stand on another balance account? */
  const elsewhere = (out: number): boolean =>
    [...rest.values()].some((r) => Math.sign(r.out) === -Math.sign(out) && r.type !== 'income' && r.type !== 'expense' && !VAT_ACCOUNT_NUMBERS.includes(r.number));
  const opposed = (a: number, b: number): number => (Math.sign(a) * Math.sign(b) === -1 ? Math.min(Math.abs(a), Math.abs(b)) : 0);

  let left = sum(ofNow);
  let old = sum(gone);
  let early = sum(later);
  const tooEarly = opposed(left, early);
  if (tooEarly !== 0) {
    share(-Math.sign(left) * tooEarly, later, named, sign === 1 ? -1 : 1);
    early += Math.sign(left) * tooEarly;
    left -= Math.sign(left) * tooEarly;
  }
  if (left < 0) {
    const along = opposed(left, old);
    left += along;
    old -= along;
  }
  const paidInto = left > 0 ? opposed(left, old) : 0;
  old += paidInto;
  if (left !== 0 && (paidInto > 0 || elsewhere(left))) share(left, ofNow, counted, sign);
  const without = old + early;
  if (without > 0 && elsewhere(without)) share(without, [...gone, ...later], named, sign);
  for (const m of [counted, named]) for (const [id, minor] of m) if (minor === 0) m.delete(id);
  return { counted, named };
}

/** `e`: a posted entry nobody booked for a source. Reversals, opening entries and the year close are left out. */
const BY_HAND = `e.workspace_id = @ws AND e.status = 'posted' AND e.reverses_entry_id IS NULL AND e.source <> 'close'
          AND (e.idempotency_key IS NULL OR e.idempotency_key NOT LIKE '${OPENING_KEY_PREFIX}:%') AND e.id NOT IN (${OF_ANY})`;

/** The entries by hand on one account, newest first, each with its lines. */
export function* handBookingsOn(ctx: WorkspaceContext, accountId: string): Generator<{ id: string; date: string; at: string; lines: MoneyLine[] }> {
  const lines = ctx.store.db.prepare(
    `SELECT l.account_id AS accountId, a.number, a.type, l.base_credit_minor - l.base_debit_minor AS outMinor
       FROM journal_line l JOIN account a ON a.id = l.account_id AND a.workspace_id = ? WHERE l.entry_id = ? ORDER BY l.rowid`,
  );
  for (const e of ctx.store.db
    .prepare(
      `SELECT e.id, e.date, e.created_at AS at FROM journal_entry e
        WHERE ${BY_HAND} AND e.id IN (SELECT l.entry_id FROM journal_line l WHERE l.account_id = @account) ORDER BY e.date DESC, e.rowid DESC`,
    )
    .all({ ws: ctx.workspaceId, account: accountId }) as { id: string; date: string; at: string }[]) {
    yield { ...e, lines: lines.all(ctx.workspaceId, e.id) as MoneyLine[] };
  }
}

/** Reads one account as the clearing account of every day, whatever the lists say. */
export const bookOfOne = (ctx: WorkspaceContext, accountId: string): ClearingBook =>
  new ClearingBook(ctx, [{ system: '', processor: '', rows: [{ accountId, from: null }], confirmed: true, former: [] }]);

/**
 * THE ACCOUNTS A PERSON'S MOVES TOUCHED (A42 section 18), for the figures alone: an account a change dropped stays known (`former`) when money of the
 * source was moved to it or off it by hand. The entries are read in the order they were booked. Money leaves the source where it is taken off
 * an account that was its own on that day (by the list in force then, or by today's), or on which its money stood by then; it moves
 * when it went to the account of that day by either list, or to one the list of then had from a later day. Into any other account it is a payout.
 */
function movedByHand(ctx: WorkspaceContext, s: { system: string; processor: string }, rows: readonly ClearingRow[]): ReadonlySet<string> {
  const moved = new Set<string>();
  const told = listsThen(ctx, s);
  const ever = new Set([...rows, ...told.flatMap((x) => x.rows)].map((x) => x.accountId));
  let since: ReadonlyMap<string, string> | null = null;
  const has = (list: readonly ClearingRow[], id: string, day: string): boolean => list.some((x) => x.accountId === id && (x.from === null || x.from <= day));
  let at = 0;
  let then = told[0]?.rows ?? rows;
  for (const e of handEntries(ctx, [...ever])) {
    for (; at < told.length && (told[at] as Told).at <= e.at; at += 1) then = (told[at] as Told).rows;
    const own = (id: string): boolean => {
      if (!ever.has(id)) return false;
      if (has(then, id, e.date) || has(rows, id, e.date) || moved.has(id)) return true;
      since ??= bookedSince(ctx, s);
      return (since.get(id) ?? '~') <= e.at;
    };
    const reached = (id: string): boolean => id === accountAt(then, e.date) || id === accountAt(rows, e.date) || then.some((x) => x.accountId === id && x.from !== null && x.from > e.date);
    const from = [...e.out].filter(([id, out]) => out > 0 && own(id)).map(([id]) => id);
    const to = [...e.out].filter(([id, out]) => out < 0 && reached(id)).map(([id]) => id);
    if (from.length > 0 && to.length > 0) for (const id of [...from, ...to]) moved.add(id);
  }
  return moved;
}

/** Every account any list or template of the source ever named, without the bank accounts. */
export function accountsEverNamed(ctx: WorkspaceContext, s: { system: string; processor: string }): ReadonlySet<string> {
  const isBank = ctx.store.db.prepare('SELECT 1 FROM bank_account WHERE workspace_id = ? AND ledger_account_id = ?');
  return new Set(listsThen(ctx, s).flatMap((x) => x.rows.map((r) => r.accountId)).filter((id) => isBank.get(ctx.workspaceId, id) === undefined));
}

interface Told {
  at: string;
  rows: ClearingRow[];
}

/** Every list a source had, oldest first, with the moment it came into force. One without days is the template's account on every day. */
function listsThen(ctx: WorkspaceContext, s: { system: string; processor: string }): Told[] {
  const args = { ws: ctx.workspaceId, system: s.system, processor: s.processor };
  const versions = new Map<number, Told>();
  for (const d of ctx.store.db
    .prepare(
      `SELECT d.version, d.at, d.account_id AS accountId, d.starts_on AS startsOn FROM settlement_clearing_day d
        WHERE d.workspace_id = @ws AND d.source_system = @system AND d.source_processor = @processor ORDER BY d.version, d.position`,
    )
    .all(args) as { version: number; at: string; accountId: string; startsOn: string | null }[]) {
    const v = versions.get(d.version) ?? { at: d.at, rows: [] };
    v.rows.push({ accountId: d.accountId, from: d.startsOn });
    versions.set(d.version, v);
  }
  const lists = [...versions.values()];
  const named = ctx.store.db
    .prepare(
      `SELECT c.at, json_extract(c.new_json, '$.clearingAccountId') AS id FROM settlement_template_change c JOIN settlement_template t ON t.workspace_id = c.workspace_id AND t.id = c.template_id
        WHERE c.workspace_id = @ws AND t.source_system = @system AND t.source_processor = @processor AND json_extract(c.new_json, '$.clearingAccountId') IS NOT NULL ORDER BY c.rowid`,
    )
    .all(args) as { at: string; id: string }[];
  // A template that names the account its list ends with changed something else, or was written with that list.
  const bare = named.filter((n) => {
    const list = lists.filter((l) => l.at <= n.at).pop();
    return list === undefined || list.rows[list.rows.length - 1]?.accountId !== n.id;
  });
  return [...bare.map((n) => ({ at: n.at, rows: [{ accountId: n.id, from: null }] })), ...lists].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
}

/** The entries by hand on any of these accounts, in the order they were booked, with what each took off every account it touches. */
function handEntries(ctx: WorkspaceContext, accounts: readonly string[]): { date: string; at: string; out: Map<string, number> }[] {
  const byId = new Map<string, { date: string; at: string; out: Map<string, number> }>();
  for (const l of ctx.store.db
    .prepare(
      `SELECT e.id, e.date, e.created_at AS at, l.account_id AS accountId, l.base_credit_minor - l.base_debit_minor AS outMinor FROM journal_entry e JOIN journal_line l ON l.entry_id = e.id
        WHERE ${BY_HAND} AND e.id IN (SELECT x.entry_id FROM journal_line x WHERE x.account_id IN (SELECT value FROM json_each(@accounts)))
        ORDER BY e.created_at, e.rowid`,
    )
    .all({ ws: ctx.workspaceId, accounts: JSON.stringify(accounts) }) as { id: string; date: string; at: string; accountId: string; outMinor: number }[]) {
    const e = byId.get(l.id) ?? { date: l.date, at: l.at, out: new Map<string, number>() };
    e.out.set(l.accountId, (e.out.get(l.accountId) ?? 0) + l.outMinor);
    byId.set(l.id, e);
  }
  return [...byId.values()];
}

export interface Standing {
  id: string;
  date: string;
  minor: number;
  byHand: boolean;
  /** Money went to another balance account (VAT aside): a payout, a payment by another source. False for a refund or a fee, which is owed less, not taken. */
  away: boolean;
}

/** What stands on one account, by day. An entry that was taken back and its Storno are left out. */
export function standingOn(ctx: WorkspaceContext, accountId: string): Standing[] {
  return (
    ctx.store.db
      .prepare(
        `SELECT e.id, e.date, SUM(l.base_debit_minor - l.base_credit_minor) AS minor, (${BY_HAND}) AS byHand,
                EXISTS (SELECT 1 FROM journal_entry v WHERE v.workspace_id = @ws AND v.reverses_entry_id = e.id) AS reversed,
                EXISTS (SELECT 1 FROM journal_line o JOIN account a ON a.id = o.account_id WHERE o.entry_id = e.id AND o.account_id <> @account AND o.base_debit_minor > o.base_credit_minor
                          AND a.type NOT IN ('income', 'expense') AND a.number NOT IN (SELECT value FROM json_each(@vat))) AS elsewhere
           FROM journal_entry e JOIN journal_line l ON l.entry_id = e.id
          WHERE e.workspace_id = @ws AND e.status = 'posted' AND e.reverses_entry_id IS NULL AND l.account_id = @account
          GROUP BY e.id ORDER BY e.date, e.rowid`,
      )
      .all({ ws: ctx.workspaceId, account: accountId, vat: JSON.stringify(VAT_ACCOUNT_NUMBERS) }) as { id: string; date: string; minor: number; byHand: number; reversed: number; elsewhere: number }[]
  )
    .filter((e) => e.reversed === 0 || isLiveNow(ctx, e.id))
    .map((e) => ({ id: e.id, date: e.date, minor: e.minor, byHand: e.byHand === 1, away: e.minor < 0 && e.elsewhere === 1 }));
}
