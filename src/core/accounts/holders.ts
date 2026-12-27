/**
 * Which account may be deleted (US-A01.4): one a person added, that carries no booking and that nothing in the book names.
 * Every other account is archived. An account of TILL's own chart stays even when nothing names it, because the next year
 * close, payment or expense looks for it by its number.
 *
 * Nobody keeps a list of what names an account: the delete reads every column of every table. A new table is covered the
 * day it is made, and what only looks like the account is refused too, because archiving is always possible.
 */

import type { Database } from 'better-sqlite3';

import type { WorkspaceContext } from '../context.js';
import { SETTINGS } from '../settings/registry.js';
import { tillTables } from '../store/schemaShape.js';
import { KMU_CORE_SEED } from './kmuSeed.js';
import { textPattern } from '../text/pattern.js';

/** Booked on by number and made on demand, so not in the seed: bank fees and the opening balance. */
const MADE_ON_DEMAND = ['6940', '9100'];

/** The accounts of TILL's own chart: the seed, those it makes on demand, and the defaults of the settings that name one. */
export const TILL_CHART: ReadonlySet<string> = new Set([
  ...KMU_CORE_SEED.map((account) => account.number),
  ...MADE_ON_DEMAND,
  ...SETTINGS.filter((def) => /account/.test(def.key)).flatMap((def) => JSON.stringify(def.default ?? null).match(/\b\d{4}\b/g) ?? []),
]);

/** The verbs that are about the account itself: their own record of the call names it and holds nothing. */
const OWN_VERBS = "('create_account', 'update_account', 'archive_account', 'unarchive_account', 'delete_account', 'account_axis_rule_set')";
const PASSED_OVER: Readonly<Record<string, string>> = {
  account: '0',
  agent_call: '0', // what an agent asked for, reads included; what it wrote stands in the book
  agent_action: `action_tool NOT IN ${OWN_VERBS}`,
  idempotency: `verb NOT IN ${OWN_VERBS}`,
  audit_log: "entity_kind <> 'account'", // what somebody decided about the account itself (D330)
};

/** The records of what somebody did, read after what it did; the memo of past calls after everything. */
const READ_LAST: readonly string[] = ['agent_action', 'config_change', 'idempotency'];

/** The first thing in the workspace that names the account by its id or its number, now or in a record of the past. */
export function namedBy(ctx: WorkspaceContext, account: { id: string; number: string }, among: readonly Scanned[] = tablesOf(ctx.store.db)): string | null {
  const { db } = ctx.store;
  const says = matcher(account);
  for (const { table, columns, where, byNumber } of among) {
    const found = db
      .prepare(`SELECT ${columns.join(', ')} FROM "${table}" WHERE ${where} AND (${columns.map((c) => `instr(${c}, @id) > 0 OR instr(${c}, @number) > 0`).join(' OR ')})`)
      .iterate({ id: account.id, number: account.number, ...(where.includes('@ws') ? { ws: ctx.workspaceId } : {}) }) as IterableIterator<Record<string, unknown>>;
    for (const row of found) {
      if (Object.entries(row).some(([column, value]) => says(column, value, byNumber, table))) return table;
    }
  }
  return null;
}

export interface Scanned {
  table: string;
  columns: string[];
  where: string;
  /** Whether the number counts too. */
  byNumber: boolean;
}

/**
 * Every table of TILL in the store with the columns to read, but for the account's own row and an agent's calls. The memo of
 * past calls comes last: it repeats what a record says, and the record is the better answer. A table that a backup tool keeps
 * in the same file is not part of the book.
 */
export function tablesOf(db: Database): Scanned[] {
  const names = tillTables(db);
  const inOrder = [...names.filter((name) => !READ_LAST.includes(name)), ...READ_LAST.filter((name) => names.includes(name))];
  return inOrder.flatMap((table) => {
    if (PASSED_OVER[table] === '0') return [];
    const all = db.prepare(`PRAGMA table_info("${table}")`).all() as { name: string; type: string }[];
    const columns = all.filter((c) => c.type.toUpperCase() !== 'BLOB').map((c) => `"${c.name}"`);
    const mine = table === 'workspace' ? ['id'] : all.map((c) => c.name).filter((c) => /workspace_id$/.test(c));
    if (columns.length === 0) return [];
    const where = [mine.length === 0 ? '1' : `(${mine.map((c) => `"${c}" = @ws`).join(' OR ')})`, ...(PASSED_OVER[table] === undefined ? [] : [PASSED_OVER[table]])];
    // Without a column that says whose the row is, the number could be another company's. The memo of past calls is full of
    // running numbers (the entry 6950 is not the account 6950). In both only the id counts.
    return [{ table, columns, where: where.join(' AND '), byNumber: mine.length > 0 && table !== 'idempotency' }];
  });
}

/**
 * Whether a value names the account. The id counts wherever it stands. The number counts where the place is about accounts: in
 * a column or a setting of theirs (in a list too), and inside a JSON as a text of its own or in a list under a name that says
 * account or value. Alone in any other column it is something else: the running number of an entry or an item, an amount, a
 * code, a postcode, an id of the old program.
 */
function matcher({ id, number }: { id: string; number: string }): (column: string, value: unknown, byNumber: boolean, table: string) => boolean {
  const part = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const idAlone = textPattern(`(?<![A-Za-z0-9_-])${part(id)}(?![A-Za-z0-9_-])`);
  const numberAlone = textPattern(`(?<![0-9A-Za-z])${part(number)}(?![0-9A-Za-z])`);
  const inJson = textPattern(`(?:"([^"]*)"\\s*:\\s*)?"${part(number)}"|"[^"]*(?:account|(?<!s)konto|value)[^"]*"\\s*:\\s*(?:${part(number)}(?![0-9.])|"(?:[^"]*[^0-9A-Za-z"])?${part(number)}(?![0-9A-Za-z])[^"]*")`, 'gi');
  const postcode = /zip|postal|postcode|plz/i;
  return (column, raw, byNumber, table) => {
    const value = String(raw ?? '');
    if (idAlone.test(value)) return true;
    if (!byNumber || postcode.test(column)) return false;
    if (/account|(?<!s)konto|rule_default/i.test(column) || /setting/.test(table)) return numberAlone.test(value);
    if (typeof raw !== 'string' || !/^\s*[[{"]/.test(value)) return false;
    return [...value.matchAll(inJson)].some((hit) => !postcode.test(hit[1] ?? ''));
  };
}
