/**
 * The database half of the one Selbstbindungs-Riegel (`docs/ux/verwaltung-build-plan.md`, point 2, "The database
 * enforces it", M3).
 *
 * TWO PER-CONNECTION GATES. `till_access_gate()` and `till_owner_bound_gate()` are application functions the store
 * registers on every connection it opens (`registerAccessGate`). Each answers 1 while its counter on that connection
 * is above zero and 0 otherwise. BEFORE INSERT / UPDATE / DELETE triggers on every access table ask the function and
 * abort with `access_gate_closed` (or `owner_bound_gate_closed`) while it answers 0. A main-schema trigger may not read
 * a TEMP table, which is why the gate is a function and not a temp row. A connection that never registered the
 * function (a raw `sqlite3` shell, a stray `new Database`) gets "no such function" on any access write: it FAILS
 * CLOSED.
 *
 * WHO OPENS THEM. `openAccessGate(target, reason)` and `openOwnerBoundGate(target, reason)` return a closer the caller
 * runs in a `finally`. The reasons are a closed list, so every call site names why it may write. The drift test pins
 * the call sites by file; the reason is kept on the connection for the error message.
 *
 * THE GUARDED COLUMNS of `user` and `api_token` are every column but one (`display_name`, `last_used_at`), read from
 * `PRAGMA table_info` when the store opens, never typed by hand: a column added later is guarded from the first open
 * after it. The UPDATE trigger of each carries a short hash of its column list in its name, so a new column replaces
 * the trigger on the next open.
 *
 * This module imports nothing from the engine: the store calls it while it builds the schema.
 */

import type Database from 'better-sqlite3';

/** Why a span may write the access tables (a closed list; the drift test pins every call site and its reason). */
export const ACCESS_GATE_REASONS = [
  'access_change',
  'migration',
  'restore',
  'backup_snapshot',
  'testmandant_discard',
  'landscape_copy',
  'test_fixture',
] as const;
export type AccessGateReason = (typeof ACCESS_GATE_REASONS)[number];

/**
 * Why a span may write `member_owner_bound` / `role_owner_bound`: only the owner branch and whole-workspace paths.
 * `backup_snapshot` and `restore` carry `role_owner_bound` with the `role_def` rows it fences (a role keeps its id
 * through a restore, so the bound keeps meaning the same role); `member_owner_bound` stays an identity table that
 * neither carries (a restore seats no member, so there is no person to bound).
 */
export const OWNER_BOUND_GATE_REASONS = ['owner_act', 'migration', 'backup_snapshot', 'restore', 'testmandant_discard', 'landscape_copy', 'test_fixture'] as const;
export type OwnerBoundGateReason = (typeof OWNER_BOUND_GATE_REASONS)[number];

interface GateState {
  access: number;
  owner: number;
  reasons: string[];
}

const STATE = new WeakMap<Database.Database, GateState>();

type GateTarget = Database.Database | { readonly db: Database.Database };

function dbOf(target: GateTarget): Database.Database {
  return 'prepare' in target ? target : target.db;
}

/** Register both gate functions on a connection (idempotent). Every TILL-opened connection that writes calls it. */
export function registerAccessGate(db: Database.Database): void {
  if (STATE.has(db)) return;
  const state: GateState = { access: 0, owner: 0, reasons: [] };
  STATE.set(db, state);
  db.function('till_access_gate', { deterministic: false }, () => (state.access > 0 ? 1 : 0));
  db.function('till_owner_bound_gate', { deterministic: false }, () => (state.owner > 0 ? 1 : 0));
}

function stateOf(db: Database.Database): GateState {
  const state = STATE.get(db);
  if (state === undefined) throw new Error('access_gate_unregistered: this connection never registered the access gate');
  return state;
}

/** Open the access gate on this connection for the span of one write; run the closer in a `finally`. */
export function openAccessGate(target: GateTarget, reason: AccessGateReason): () => void {
  if (!(ACCESS_GATE_REASONS as readonly string[]).includes(reason)) throw new Error(`access_gate_reason_unknown: ${String(reason)}`);
  const state = stateOf(dbOf(target));
  state.access += 1;
  state.reasons.push(reason);
  let closed = false;
  return () => {
    if (closed) return;
    closed = true;
    state.access -= 1;
    const at = state.reasons.lastIndexOf(reason);
    if (at >= 0) state.reasons.splice(at, 1);
  };
}

/** Open the owner-bound gate (`member_owner_bound`, `role_owner_bound`). Only the owner branch and named paths. */
export function openOwnerBoundGate(target: GateTarget, reason: OwnerBoundGateReason): () => void {
  if (!(OWNER_BOUND_GATE_REASONS as readonly string[]).includes(reason)) throw new Error(`owner_bound_gate_reason_unknown: ${String(reason)}`);
  const state = stateOf(dbOf(target));
  state.owner += 1;
  let closed = false;
  return () => {
    if (closed) return;
    closed = true;
    state.owner -= 1;
  };
}

/** Run `fn` with the access gate open, closing it whatever happens. */
export function withAccessGate<T>(target: GateTarget, reason: AccessGateReason, fn: () => T): T {
  const close = openAccessGate(target, reason);
  try {
    return fn();
  } finally {
    close();
  }
}

/** Run `fn` with both gates open (migrations and whole-workspace paths only). */
export function withBothGates<T>(target: GateTarget, reason: AccessGateReason & OwnerBoundGateReason, fn: () => T): T {
  const closeAccess = openAccessGate(target, reason);
  const closeOwner = openOwnerBoundGate(target, reason);
  try {
    return fn();
  } finally {
    closeOwner();
    closeAccess();
  }
}

/** Is the access gate open on this connection right now (for tests and diagnostics)? */
export function accessGateOpen(target: GateTarget): boolean {
  return (STATE.get(dbOf(target))?.access ?? 0) > 0;
}

/** Is the access gate open on this connection for one of these reasons (`sales/itemHistoryLedger.ts` reads the whole-book ones)? */
export function accessGateReasonOpen(target: GateTarget, reasons: readonly AccessGateReason[]): boolean {
  return STATE.get(dbOf(target))?.reasons.some((r) => (reasons as readonly string[]).includes(r)) ?? false;
}

// --- The triggers ------------------------------------------------------------------------------------------------

/** Every access table whose every write is gated (all columns). */
export const FULLY_GATED_TABLES: readonly string[] = ['workspace_member', 'invite', 'role_def', 'role_action_right', 'member_revocation'];

/** The two tables with one free column each, and that column. */
export const ONE_FREE_COLUMN: Readonly<Record<string, string>> = { user: 'display_name', api_token: 'last_used_at' };

/** The tables behind the owner-bound gate. */
export const OWNER_BOUND_TABLES: readonly string[] = ['member_owner_bound', 'role_owner_bound'];

const ACCESS_RAISE = "SELECT RAISE(ABORT, 'access_gate_closed') WHERE till_access_gate() = 0;";
const OWNER_RAISE = "SELECT RAISE(ABORT, 'owner_bound_gate_closed') WHERE till_owner_bound_gate() = 0;";

function tableExists(db: Database.Database, table: string): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== undefined;
}

function columnsOf(db: Database.Database, table: string): string[] {
  return (db.pragma(`table_info(${table})`) as { name: string }[]).map((c) => c.name);
}

/**
 * Ten hex digits naming a column list (two FNV-1a 32-bit passes). Pure JS on purpose: this module is in the
 * runtime closure of the Studio's settings code, which never reaches Node-only modules (node:crypto).
 */
function shortHash(text: string): string {
  let a = 0x811c9dc5;
  let b = 0x01000193 ^ text.length;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193) >>> 0;
    b = Math.imul(b ^ c ^ (a & 0xff), 0x01000193) >>> 0;
  }
  return (a.toString(16).padStart(8, '0') + b.toString(16).padStart(8, '0')).slice(0, 10);
}

/** The guarded columns of a one-free-column table and the hashed trigger name they produce. */
export function guardedColumns(db: Database.Database, table: string): { columns: string[]; triggerName: string } {
  const free = ONE_FREE_COLUMN[table];
  const columns = columnsOf(db, table).filter((c) => c !== free);
  const hash = shortHash(columns.join(','));
  return { columns, triggerName: `access_gate_${table}_upd_${hash}` };
}

/**
 * Create every access trigger `IF NOT EXISTS`. Run on every open, after the additive columns, so a book created
 * before this build, a restored file and a Testmandant carry them from their first open. Idempotent: a second run
 * changes nothing.
 */
export function installAccessTriggers(db: Database.Database): void {
  const statements: string[] = [];
  for (const table of FULLY_GATED_TABLES) {
    if (!tableExists(db, table)) continue;
    for (const op of ['INSERT', 'UPDATE', 'DELETE']) {
      statements.push(`CREATE TRIGGER IF NOT EXISTS access_gate_${table}_${op.toLowerCase()} BEFORE ${op} ON ${table} BEGIN ${ACCESS_RAISE} END;`);
    }
  }
  for (const table of Object.keys(ONE_FREE_COLUMN)) {
    if (!tableExists(db, table)) continue;
    statements.push(`CREATE TRIGGER IF NOT EXISTS access_gate_${table}_insert BEFORE INSERT ON ${table} BEGIN ${ACCESS_RAISE} END;`);
    statements.push(`CREATE TRIGGER IF NOT EXISTS access_gate_${table}_delete BEFORE DELETE ON ${table} BEGIN ${ACCESS_RAISE} END;`);
    const { columns, triggerName } = guardedColumns(db, table);
    const stale = (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE ? AND name <> ?").all(`access_gate_${table}_upd_%`, triggerName) as {
        name: string;
      }[]
    ).map((r) => r.name);
    for (const name of stale) statements.push(`DROP TRIGGER IF EXISTS ${name};`);
    const changed = columns.map((c) => `NEW.${c} IS NOT OLD.${c}`).join(' OR ');
    statements.push(
      `CREATE TRIGGER IF NOT EXISTS ${triggerName} BEFORE UPDATE ON ${table} WHEN till_access_gate() = 0 AND (${changed}) BEGIN SELECT RAISE(ABORT, 'access_gate_closed'); END;`,
    );
  }
  if (tableExists(db, 'workspace_setting')) {
    statements.push(
      `CREATE TRIGGER IF NOT EXISTS access_gate_setting_insert BEFORE INSERT ON workspace_setting WHEN NEW.key LIKE 'access.%' BEGIN ${ACCESS_RAISE} END;`,
      `CREATE TRIGGER IF NOT EXISTS access_gate_setting_update BEFORE UPDATE ON workspace_setting WHEN NEW.key LIKE 'access.%' OR OLD.key LIKE 'access.%' BEGIN ${ACCESS_RAISE} END;`,
      `CREATE TRIGGER IF NOT EXISTS access_gate_setting_delete BEFORE DELETE ON workspace_setting WHEN OLD.key LIKE 'access.%' BEGIN ${ACCESS_RAISE} END;`,
    );
  }
  for (const table of OWNER_BOUND_TABLES) {
    if (!tableExists(db, table)) continue;
    for (const op of ['INSERT', 'UPDATE', 'DELETE']) {
      statements.push(`CREATE TRIGGER IF NOT EXISTS access_gate_${table}_${op.toLowerCase()} BEFORE ${op} ON ${table} BEGIN ${OWNER_RAISE} END;`);
    }
  }
  db.transaction(() => {
    for (const s of statements) db.exec(s);
  })();
}

/** Is this trigger one of the access triggers (the discard and the landscape copy skip or keep them by name)? */
export function isAccessTrigger(name: string): boolean {
  return name.startsWith('access_gate_');
}
