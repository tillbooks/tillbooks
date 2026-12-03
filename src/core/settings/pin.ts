/**
 * G23 (D230), U3: MONEY DEFAULTS NEVER MOVE UNDER A RUNNING BOOK. The helpers a DATA migration calls when a
 * build changes a setting's default (`../store/migrations.ts`, generation-gated, so they run once per book,
 * before any workspace of this build exists in it).
 *
 * `pinPreviousDefault`: every workspace that FOLLOWED the old default (no row, or a stale row that no longer
 * fits and so read as the default) gets the old default as an explicit row plus one history row (seat
 * `system`). An ask-first key is never pinned: a row would answer the open question (A41), so its suggestion
 * moves and the question stays open. A workspace created after the migration follows the new default.
 *
 * `renameSetting` (U2/U4): a key retired with a successor moves its stored rows to the successor and writes
 * one NEW history row per moved row; the history table is append-only and is never updated. Where a
 * workspace holds both, the successor's row wins and the retired row is removed with its own history row.
 *
 * Raw `db`, no WorkspaceContext: a migration runs inside the store's open, before a context exists. The A03
 * chain is not written here (it needs a store); the history row is the record, as for every data migration.
 */

import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';

import { settingDef, valueFitsSchema, type SettingDefaultChange, type RetiredSetting, type SettingValue } from './registry.js';

const SYSTEM = 'system';

function historyRow(
  db: Database.Database,
  workspaceId: string,
  key: string,
  oldJson: string | null,
  newJson: string | null,
  kind: 'set' | 'reset',
  reason: string,
  at: string,
): void {
  db.prepare(
    `INSERT INTO workspace_setting_change
       (id, workspace_id, key, kind, old_value_json, new_value_json, reason, actor, at, seat, via, approved_by, drafted_action_id, capability)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'system', 'direct', NULL, NULL, 'migration')`,
  ).run(`wsc_${randomUUID()}`, workspaceId, key, kind, oldJson, newJson, reason, SYSTEM, at);
}

function fits(key: string, json: string): boolean {
  const def = settingDef(key);
  if (def === undefined) return false;
  try {
    return valueFitsSchema(def.schema, JSON.parse(json));
  } catch {
    return false;
  }
}

/** U3: pin `change.from` for every workspace that followed it. Answers how many workspaces were pinned. */
export function pinPreviousDefault(db: Database.Database, change: SettingDefaultChange, at: string = new Date().toISOString()): number {
  const def = settingDef(change.key);
  if (def === undefined) throw new Error(`pinPreviousDefault: '${change.key}' is not live`);
  if (def.askFirst === true) return 0;
  const workspaces = db.prepare('SELECT id FROM workspace').all() as { id: string }[];
  const fromJson = JSON.stringify(change.from);
  let pinned = 0;
  for (const { id } of workspaces) {
    const row = db.prepare('SELECT value_json FROM workspace_setting WHERE workspace_id = ? AND key = ?').get(id, change.key) as
      | { value_json: string }
      | undefined;
    if (row !== undefined && fits(change.key, row.value_json)) continue;
    db.prepare(
      `INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(workspace_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
    ).run(id, change.key, fromJson, at, SYSTEM);
    historyRow(db, id, change.key, row?.value_json ?? null, fromJson, 'set', `U3: the default moved (${change.decision})`, at);
    pinned += 1;
  }
  return pinned;
}

/** U2/U4: move the stored rows of a retired key to its successor. Answers how many rows moved. */
export function renameSetting(db: Database.Database, retired: RetiredSetting, at: string = new Date().toISOString()): number {
  if (retired.successor === null) throw new Error(`renameSetting: '${retired.key}' has no successor`);
  const rows = db.prepare('SELECT workspace_id, value_json FROM workspace_setting WHERE key = ?').all(retired.key) as {
    workspace_id: string;
    value_json: string;
  }[];
  let moved = 0;
  for (const row of rows) {
    const has = db.prepare('SELECT 1 FROM workspace_setting WHERE workspace_id = ? AND key = ?').get(row.workspace_id, retired.successor);
    if (has === undefined) {
      let value: unknown;
      try {
        value = JSON.parse(row.value_json);
      } catch {
        value = undefined;
      }
      const mapped: SettingValue | undefined =
        typeof value === 'string' && retired.mapValue !== undefined && value in retired.mapValue ? retired.mapValue[value] : (value as SettingValue);
      const nextJson = JSON.stringify(mapped);
      db.prepare('INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)').run(
        row.workspace_id,
        retired.successor,
        nextJson,
        at,
        SYSTEM,
      );
      historyRow(db, row.workspace_id, retired.successor, null, nextJson, 'set', `U2: renamed from ${retired.key} (${retired.decision})`, at);
      moved += 1;
    }
    db.prepare('DELETE FROM workspace_setting WHERE workspace_id = ? AND key = ?').run(row.workspace_id, retired.key);
    historyRow(db, row.workspace_id, retired.key, row.value_json, null, 'reset', `U2: renamed to ${retired.successor} (${retired.decision})`, at);
  }
  return moved;
}
