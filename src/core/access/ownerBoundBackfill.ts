/**
 * Generation 34, the backfill of the owner bounds (`docs/ux/verwaltung-build-plan.md`, point 2, "Backfill").
 *
 * The audit log records who acted, on what and when, but no value, so the backfill seeds a bound only where the
 * member row's CURRENT value is provably an owner's: the LATEST audit row for that member and dimension has an owner
 * as actor. "An owner's" means the actor's membership role in that workspace is `owner` today (stored
 * `set_by_was_owner = 1`), or the actor holds no membership there any more (stored `0`: it errs toward the bound, and
 * an owner lifts it with one act). Rows with no audit, or whose last act was a non-owner's, get nothing: today's
 * behaviour. `suspended_by` is never read.
 *
 * The tombstone: the member row of a revoke is deleted and `invite` keeps no member id, so the one trace of the
 * person is a token the same revoke closed (an `api_token` / `revoke` audit row with the same actor and instant,
 * whose `api_token` row carries `user_id`). A revoke with no such row cannot be tied to a person: it is skipped and
 * counted.
 *
 * Runs inside the migration span, which opens both gates (reason `migration`). Writes nothing on an unprovisioned
 * book. Reads the raw connection: no engine context exists at upgrade time.
 */

import type Database from 'better-sqlite3';
import type { Capability } from './capabilities.js';
import { CAPABILITY_IDS, OWNER_ROLE, VIEWER_CAPABILITIES, VIEWER_ROLE, defaultCapabilitiesFor, isCapability } from './capabilities.js';

export interface BackfillSummary {
  roleCap: number;
  lastDay: number;
  paused: number;
  tombstones: number;
  skippedRevokes: number;
}

function rightsJson(db: Database.Database, workspaceId: string, roleId: string): string {
  let caps: readonly Capability[];
  let blocks: string[] = [];
  if (roleId === OWNER_ROLE) caps = CAPABILITY_IDS;
  else if (roleId === VIEWER_ROLE) caps = VIEWER_CAPABILITIES;
  else {
    const row = db.prepare('SELECT capabilities_json FROM role_def WHERE workspace_id = ? AND id = ?').get(workspaceId, roleId) as
      | { capabilities_json: string }
      | undefined;
    if (row !== undefined) {
      let parsed: unknown = [];
      try {
        parsed = JSON.parse(row.capabilities_json);
      } catch {
        parsed = [];
      }
      caps = Array.isArray(parsed) ? parsed.filter(isCapability) : [];
    } else caps = defaultCapabilitiesFor(roleId) ?? [];
    blocks = (
      db.prepare("SELECT action FROM role_action_right WHERE workspace_id = ? AND role_id = ? AND effect = 'deny'").all(workspaceId, roleId) as { action: string }[]
    ).map((r) => r.action);
  }
  return JSON.stringify({ caps: [...caps].sort(), blocks: [...blocks].sort() });
}

/** 1 = the actor is an owner here today, 0 = holds no membership here (errs toward the bound), null = not an owner. */
function ownerness(db: Database.Database, workspaceId: string, actor: string | null): 1 | 0 | null {
  if (actor === null) return null;
  const row = db
    .prepare(
      `SELECT m.role FROM workspace_member m JOIN user u ON u.id = m.user_id
        WHERE m.workspace_id = ? AND (u.actor_id = ? OR ('member:' || u.id) = ?)`,
    )
    .get(workspaceId, actor, actor) as { role: string } | undefined;
  if (row === undefined) {
    if (actor.startsWith('token:')) {
      const tok = db
        .prepare('SELECT m.role FROM api_token t JOIN workspace_member m ON m.workspace_id = t.workspace_id AND m.user_id = t.user_id WHERE t.id = ? AND t.workspace_id = ?')
        .get(actor.slice('token:'.length), workspaceId) as { role: string } | undefined;
      if (tok !== undefined) return tok.role === OWNER_ROLE ? 1 : null;
    }
    return 0;
  }
  return row.role === OWNER_ROLE ? 1 : null;
}

function latest(db: Database.Database, workspaceId: string, memberId: string, actions: readonly string[]): { action: string; actor: string | null; at: string } | undefined {
  const marks = actions.map(() => '?').join(', ');
  return db
    .prepare(
      `SELECT action, actor, at FROM audit_log WHERE workspace_id = ? AND entity_kind = 'workspace_member' AND entity_id = ?
         AND action IN (${marks}) ORDER BY at DESC, rowid DESC LIMIT 1`,
    )
    .get(workspaceId, memberId, ...actions) as { action: string; actor: string | null; at: string } | undefined;
}

export function backfillOwnerBounds(db: Database.Database): BackfillSummary {
  const summary: BackfillSummary = { roleCap: 0, lastDay: 0, paused: 0, tombstones: 0, skippedRevokes: 0 };
  const has = (t: string): boolean => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t) !== undefined;
  if (!has('member_owner_bound') || !has('workspace_member') || !has('audit_log')) return summary;
  const bound = db.prepare(
    `INSERT OR IGNORE INTO member_owner_bound (workspace_id, user_id, dimension, bound, set_by, set_by_was_owner, at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  const workspaces = (db.prepare('SELECT DISTINCT workspace_id FROM workspace_member').all() as { workspace_id: string }[]).map((r) => r.workspace_id);
  for (const ws of workspaces) {
    const members = db.prepare('SELECT id, user_id, role, suspended_at, expires_on FROM workspace_member WHERE workspace_id = ?').all(ws) as {
      id: string;
      user_id: string;
      role: string;
      suspended_at: string | null;
      expires_on: string | null;
    }[];
    for (const m of members) {
      const role = latest(db, ws, m.id, ['set_role']);
      const roleOwner = role === undefined ? null : ownerness(db, ws, role.actor);
      if (role !== undefined && roleOwner !== null) {
        if (bound.run(ws, m.user_id, 'role_cap', rightsJson(db, ws, m.role), role.actor, roleOwner, role.at).changes > 0) summary.roleCap += 1;
      }
      const expiry = latest(db, ws, m.id, ['set_expiry']);
      const expiryOwner = expiry === undefined ? null : ownerness(db, ws, expiry.actor);
      if (expiry !== undefined && expiryOwner !== null && m.expires_on !== null) {
        if (bound.run(ws, m.user_id, 'last_day', m.expires_on, expiry.actor, expiryOwner, expiry.at).changes > 0) summary.lastDay += 1;
      }
      const pause = latest(db, ws, m.id, ['suspend', 'unsuspend']);
      const pauseOwner = pause === undefined ? null : ownerness(db, ws, pause.actor);
      if (pause !== undefined && pause.action === 'suspend' && pauseOwner !== null && m.suspended_at !== null) {
        if (bound.run(ws, m.user_id, 'paused', '1', pause.actor, pauseOwner, pause.at).changes > 0) summary.paused += 1;
      }
    }
    // Tombstones, tied to a person through a token the same revoke closed.
    const revokes = db
      .prepare("SELECT actor, at FROM audit_log WHERE workspace_id = ? AND entity_kind = 'workspace_member' AND action = 'revoke' ORDER BY at, rowid")
      .all(ws) as { actor: string | null; at: string }[];
    for (const r of revokes) {
      const person = db
        .prepare(
          `SELECT t.user_id FROM audit_log a JOIN api_token t ON t.id = a.entity_id AND t.workspace_id = a.workspace_id
            WHERE a.workspace_id = ? AND a.entity_kind = 'api_token' AND a.action = 'revoke' AND a.actor IS ? AND a.at = ? LIMIT 1`,
        )
        .get(ws, r.actor, r.at) as { user_id: string } | undefined;
      if (person === undefined || r.actor === null) {
        summary.skippedRevokes += 1;
        continue;
      }
      const owner = ownerness(db, ws, r.actor);
      db.prepare('INSERT INTO member_revocation (workspace_id, user_id, revoked_by, revoked_by_was_owner, at) VALUES (?, ?, ?, ?, ?)').run(
        ws,
        person.user_id,
        r.actor,
        owner === null ? 0 : 1,
        r.at,
      );
      summary.tombstones += 1;
    }
  }
  return summary;
}
