/**
 * D00 US-D00.25 (item plan row A05): THE HISTORY OF THE ITEM MASTER, one append-only row per changed field.
 *
 * WRITTEN BY THE DATABASE, NOT BY THE WRITERS. Every connection the store opens gets three TEMP triggers on `item`
 * (`installItemHistory`), built from `PRAGMA table_info(item)` at that moment. No writer can forget the history, and a
 * column added later is recorded from the first open after it, without a list to maintain. TEMP, not main schema, on
 * purpose: the triggers ask the application function `till_item_act` who is writing, and a trigger in the file would
 * make every item write of an older TILL (or a tool) on this book fail with "no such function".
 *
 * WHO AND THROUGH WHAT come from the act that is running on the connection (`withItemAct`). The registry opens one
 * around every write verb; the item writers open one themselves (`joinItemAct`) when nobody did. A write outside any
 * act is still recorded, with `actor` and `verb` null: unattributed, never lost.
 *
 * WHOLE-BOOK PATHS RECORD NOTHING: a restore, a backup snapshot, a landscape copy, a migration and the removal of a
 * Testmandant carry rows, they do not change an item. They already name themselves at the access gate, so its open
 * reasons are read here instead of a second flag.
 *
 * The store calls this module while it opens a book, so it imports nothing of the engine but types and that gate.
 */
import { randomUUID } from 'node:crypto';

import type Database from 'better-sqlite3';

import { accessGateReasonOpen } from '../access/accessGate.js';
import type { AccessGateReason } from '../access/accessGate.js';
import type { WorkspaceContext } from '../context.js';
import type { DispatchOrigin } from '../origin.js';

export const ITEM_HISTORY_SCHEMA_SQL = `
-- D00 US-D00.25: who changed which field of an item, from what to what, when and through what. item_id carries no
-- foreign key: the history outlives a hard delete. old_value and new_value keep the type the column stores.
CREATE TABLE IF NOT EXISTS item_history (
  id           TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspace(id),
  seq          INTEGER NOT NULL,
  item_id      TEXT NOT NULL,
  -- created | changed | deleted. field is null except for changed; a deleted row keeps the name in old_value.
  kind         TEXT NOT NULL,
  field        TEXT,
  old_value,
  new_value,
  -- Null when the write ran outside every act (unattributed).
  actor        TEXT,
  at           TEXT NOT NULL,
  verb         TEXT,
  -- Where the act began (DispatchOrigin.kind) and what it names: the seat's transport, step, rule, Vorschlag or plugin.
  origin       TEXT,
  origin_ref   TEXT,
  -- One act = one change set.
  change_set   TEXT NOT NULL,
  reason       TEXT,
  -- The row this one put back (item_history_restore).
  restores     TEXT,
  UNIQUE (workspace_id, seq)
);
CREATE INDEX IF NOT EXISTS item_history_by_item ON item_history (workspace_id, item_id, seq);
CREATE TRIGGER IF NOT EXISTS item_history_no_update
BEFORE UPDATE ON item_history
BEGIN
  SELECT RAISE(ABORT, 'item_history_immutable');
END;
CREATE TRIGGER IF NOT EXISTS item_history_no_delete
BEFORE DELETE ON item_history
BEGIN
  SELECT RAISE(ABORT, 'item_history_immutable');
END;
`;

/** The item columns no row is written for, each with why. Every other column is recorded. */
export const ITEM_HISTORY_WAIVED: Readonly<Record<string, string>> = {
  id: 'the row key, never changes',
  workspace_id: 'the tenant, never changes',
  created_at: 'when the row was made, never changes',
  track_stock: 'follows stock_type (itemSiteSchema.ts), which is recorded',
  cost_exact_minor: 'the exact figure behind cost_price_minor, which is recorded; itemCostFollow.ts audits what it learns, a cost typed at the same amount clears it unrecorded',
  cost_exact_milli: 'the quantity cost_exact_minor is for, never read or changed without it',
};

/** Columns whose null READS as a value: compared and recorded as read, so filling the null in is no change. */
const READS_AS: Readonly<Record<string, (row: string) => string>> = {
  status: (r) => `COALESCE(${r}.status, 'active')`,
  stock_type: (r) => `COALESCE(NULLIF(${r}.stock_type, ''), CASE WHEN ${r}.track_stock = 1 THEN 'stocked' ELSE 'not_stocked' END)`,
};

/** The SQL that reads `column` of `row` (an alias or a table name) the way the history records it. */
export function itemHistoryRead(column: string, row: string): string {
  return READS_AS[column]?.(row) ?? `${row}."${column}"`;
}

export interface ItemColumn {
  name: string;
  /** `INTEGER NOT NULL DEFAULT 0|1` and no amount by its name: a yes or no, answered as a boolean. */
  flag: boolean;
}

/** Amounts, quantities and rates by the house naming, so an amount with a default of 0 is no flag. */
const COUNTS = /_(minor|rappen|qty|milli|bp|days|num|den)$/;

/** The recorded columns of this book's `item`, read from the table, never from a list. */
export function itemHistoryColumns(db: Database.Database): ItemColumn[] {
  const info = db.pragma('table_info(item)') as { name: string; type: string; notnull: number; dflt_value: string | null }[];
  return info
    .filter((c) => ITEM_HISTORY_WAIVED[c.name] === undefined)
    .map((c) => ({ name: c.name, flag: c.type.toUpperCase() === 'INTEGER' && c.notnull === 1 && !COUNTS.test(c.name) && (c.dflt_value === '0' || c.dflt_value === '1') }));
}

// --- the act ------------------------------------------------------------------------------------------

interface ItemAct {
  readonly workspaceId: string;
  readonly actor: string;
  readonly verb: string;
  readonly origin: string;
  readonly originRef: string | null;
  readonly reason: string | null;
  readonly restores: string | null;
  readonly now: () => string;
  /** Both settled by the first row the act writes, so an act that changes no item costs nothing. */
  at: string | null;
  changeSet: string | null;
  /** The items this act created: what it writes to them next belongs to the creation. */
  readonly made: Set<string>;
}

const ACTS = new WeakMap<Database.Database, ItemAct[]>();

function actsOf(db: Database.Database): ItemAct[] {
  let acts = ACTS.get(db);
  if (acts === undefined) {
    acts = [];
    ACTS.set(db, acts);
  }
  return acts;
}

function originRefOf(origin: DispatchOrigin): string | null {
  switch (origin.kind) {
    case 'seat':
      return origin.via;
    case 'scheduled':
      return origin.step;
    case 'rule':
      return origin.ruleId;
    case 'release':
      return origin.actionId;
    case 'plugin':
      return origin.pluginId;
    case 'host':
      return null;
  }
}

/** Run `fn` as the act `verb` of `ctx`: every item change inside it is one change set. A nested act is its own. */
export function withItemAct<T>(ctx: WorkspaceContext, verb: string, fn: () => T, more: { reason?: unknown; restores?: string } = {}): T {
  const acts = actsOf(ctx.store.db);
  acts.push({
    workspaceId: ctx.workspaceId,
    actor: ctx.actor,
    verb,
    origin: ctx.origin.kind,
    originRef: originRefOf(ctx.origin),
    reason: typeof more.reason === 'string' && more.reason.trim().length > 0 ? more.reason.trim() : null,
    restores: more.restores ?? null,
    now: () => ctx.clock.now(),
    at: null,
    changeSet: null,
    made: new Set(),
  });
  try {
    return fn();
  } finally {
    acts.pop();
  }
}

/** `withItemAct`, unless this caller's act is already running (then `fn` belongs to it). For the item writers. */
export function joinItemAct<T>(ctx: WorkspaceContext, verb: string, fn: () => T): T {
  const top = actsOf(ctx.store.db).at(-1);
  return top !== undefined && top.workspaceId === ctx.workspaceId && top.actor === ctx.actor ? fn() : withItemAct(ctx, verb, fn);
}

// --- the triggers -------------------------------------------------------------------------------------

/** The paths that carry a whole book: what they write to `item` is no change of an item. */
const CARRIES: readonly AccessGateReason[] = ['migration', 'restore', 'backup_snapshot', 'testmandant_discard', 'landscape_copy'];

function registerItemAct(db: Database.Database): void {
  const acts = actsOf(db);
  db.function('till_item_act', { deterministic: false }, (part: unknown) => {
    if (part === 'records') return accessGateReasonOpen(db, CARRIES) ? 0 : 1;
    if (part === 'id') return `ih_${randomUUID()}`;
    const act = acts.at(-1);
    if (part === 'at') return act === undefined ? new Date().toISOString() : (act.at ??= act.now());
    if (part === 'change_set') return act === undefined ? `ics_${randomUUID()}` : (act.changeSet ??= `ics_${randomUUID()}`);
    if (act === undefined) return null;
    if (part === 'actor') return act.actor;
    if (part === 'verb') return act.verb;
    if (part === 'origin') return act.origin;
    if (part === 'origin_ref') return act.originRef;
    if (part === 'reason') return act.reason;
    if (part === 'restores') return act.restores;
    return null;
  });
  // (id, 1) notes that the running act created the item; (id, 0) asks whether it did.
  db.function('till_item_made', { deterministic: false }, (id: unknown, note: unknown) => {
    const made = acts.at(-1)?.made;
    if (note === 1) made?.add(String(id));
    return made?.has(String(id)) === true ? 1 : 0;
  });
}

const COLUMNS = 'id, workspace_id, seq, item_id, kind, field, old_value, new_value, actor, at, verb, origin, origin_ref, change_set, reason, restores';
const ACT = ['actor', 'at', 'verb', 'origin', 'origin_ref', 'change_set', 'reason', 'restores'].map((part) => `till_item_act('${part}')`).join(', ');

/** `field`, `before` and `after` are SQL; `nth` numbers the rows of one statement from 1. */
function insertRows(row: 'NEW' | 'OLD', kind: string, nth: string, field: string, before: string, after: string, from = ''): string {
  return `INSERT INTO item_history (${COLUMNS})
    SELECT till_item_act('id'), ${row}.workspace_id, (SELECT COALESCE(MAX(h.seq), 0) FROM item_history h WHERE h.workspace_id = ${row}.workspace_id) + ${nth},
      ${row}.id, '${kind}', ${field}, ${before}, ${after}, ${ACT}${from};`;
}

/**
 * Give this connection the three recording triggers. The store calls it once per open, after the schema is current.
 *
 * The update trigger is ONE statement over one `UNION ALL` arm per column, and asks the act (not the table) which items
 * it created: SQLite compiles the whole trigger into every statement that updates `item`, and one statement per column
 * made that and each run many times dearer (spec D00, US-D00.25 as built, measured).
 */
export function installItemHistory(db: Database.Database): void {
  registerItemAct(db);
  const arms = itemHistoryColumns(db).map(({ name }, i) => {
    const before = itemHistoryRead(name, 'OLD');
    const after = itemHistoryRead(name, 'NEW');
    return `SELECT ${i} AS n, '${name}' AS field, ${before} AS before, ${after} AS after WHERE ${after} IS NOT ${before}`;
  });
  db.exec(`
CREATE TEMP TRIGGER item_history_on_insert AFTER INSERT ON main.item WHEN till_item_act('records') = 1
BEGIN
  SELECT till_item_made(NEW.id, 1);
  ${insertRows('NEW', 'created', '1', 'NULL', 'NULL', 'NULL')}
END;
CREATE TEMP TRIGGER item_history_on_update AFTER UPDATE ON main.item WHEN till_item_act('records') = 1 AND till_item_made(NEW.id, 0) = 0
BEGIN
  ${insertRows('NEW', 'changed', 'ROW_NUMBER() OVER (ORDER BY c.n)', 'c.field', 'c.before', 'c.after', ` FROM (${arms.join('\n      UNION ALL ')}) c`)}
END;
CREATE TEMP TRIGGER item_history_on_delete AFTER DELETE ON main.item WHEN till_item_act('records') = 1
BEGIN
  ${insertRows('OLD', 'deleted', '1', 'NULL', 'OLD.name', 'NULL')}
END;`);
}

const PREPARED = new WeakMap<Database.Database, Map<string, Database.Statement>>();
const PREPARED_MAX = 64;

/** A prepared write to `item`, kept per connection, so a loop over many items compiles the triggers once per shape. */
export function itemStatement(db: Database.Database, sql: string): Database.Statement {
  let kept = PREPARED.get(db);
  if (kept === undefined) PREPARED.set(db, (kept = new Map()));
  let statement = kept.get(sql);
  if (statement === undefined) {
    if (kept.size >= PREPARED_MAX) kept.clear();
    kept.set(sql, (statement = db.prepare(sql)));
  }
  return statement;
}
