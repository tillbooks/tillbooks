/**
 * The database half of the Selbstbindungs-Riegel (`docs/ux/verwaltung-build-plan.md`, point 2, "The database enforces
 * it"): trigger coverage per table and operation, the free columns, the hashed UPDATE triggers, triggers on every
 * open, the backfill, and the two new settings with the profile values.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { FULLY_GATED_TABLES, guardedColumns, withAccessGate, withBothGates, registerAccessGate, installAccessTriggers } from '../../dist/core/access/accessGate.js';
import { backfillOwnerBounds } from '../../dist/core/access/ownerBoundBackfill.js';
import { ACCESS_PROFILE_VALUES, accessKeyLoosens, RANKED_ACCESS_KEYS } from '../../dist/core/access/accessRank.js';
import { settingDef } from '../../dist/core/settings/registry.js';

const W = 'ws-1';

function seeded() {
  const store = new SqliteStore();
  const db = store.db;
  withBothGates(store, 'test_fixture', () => {
    db.prepare("INSERT INTO workspace (id, name, created_at) VALUES (?, 'Acme', '2026-01-01')").run(W);
  });
  return store;
}

test('workspace row seeding works (fixture sanity)', () => {
  const store = seeded();
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM workspace').get().n >= 1, true);
});

test('every fully gated table refuses INSERT, UPDATE and DELETE with the gate closed, and accepts them open', () => {
  const store = seeded();
  const db = store.db;
  const rows = {
    workspace_member: ["INSERT INTO workspace_member (id, workspace_id, user_id, role, invited_at, created_by) VALUES ('m1', 'ws-1', 'u1', 'viewer', 'x', 'x')", 'role', "'owner'"],
    invite: ["INSERT INTO invite (token, workspace_id, email, role, expires_at, created_by, created_at) VALUES ('t1', 'ws-1', 'a@b', 'viewer', 'x', 'x', 'x')", 'role', "'owner'"],
    role_def: ["INSERT INTO role_def (id, workspace_id, name, capabilities_json, created_by, created_at, updated_at) VALUES ('r1', 'ws-1', 'R', '[]', 'x', 'x', 'x')", 'capabilities_json', "'[\"post\"]'"],
    role_action_right: ["INSERT INTO role_action_right (workspace_id, role_id, action, effect, created_by, created_at) VALUES ('ws-1', 'r1', 'po_send', 'deny', 'x', 'x')", 'created_by', "'y'"],
    member_revocation: ["INSERT INTO member_revocation (workspace_id, user_id, revoked_by, revoked_by_was_owner, at) VALUES ('ws-1', 'u1', 'x', 1, 'x')", 'revoked_by', "'y'"],
  };
  withAccessGate(store, 'test_fixture', () => db.prepare("INSERT INTO user (id, created_at) VALUES ('u1', 'x')").run());
  db.pragma('foreign_keys = OFF');
  for (const table of FULLY_GATED_TABLES) {
    const [insert, col, val] = rows[table];
    assert.throws(() => db.prepare(insert).run(), /access_gate_closed/, `${table} insert`);
    withAccessGate(store, 'test_fixture', () => db.prepare(insert).run());
    assert.throws(() => db.prepare(`UPDATE ${table} SET ${col} = ${val}`).run(), /access_gate_closed/, `${table} update`);
    assert.throws(() => db.prepare(`DELETE FROM ${table}`).run(), /access_gate_closed/, `${table} delete`);
    withAccessGate(store, 'test_fixture', () => db.prepare(`DELETE FROM ${table}`).run());
  }
});

test('user and api_token: every column but the free one is guarded; display_name and last_used_at write freely', () => {
  const store = seeded();
  const db = store.db;
  db.pragma('foreign_keys = OFF');
  withAccessGate(store, 'test_fixture', () => {
    db.prepare("INSERT INTO user (id, actor_id, email, created_at) VALUES ('u1', NULL, 'a@b', 'x')").run();
    db.prepare("INSERT INTO api_token (id, workspace_id, user_id, label, secret_hash, created_at, expires_at) VALUES ('t1', 'ws-1', 'u1', 'L', 'h', 'x', 'y')").run();
  });
  db.prepare("UPDATE user SET display_name = 'Anna' WHERE id = 'u1'").run();
  db.prepare("UPDATE api_token SET last_used_at = 'now' WHERE id = 't1'").run();
  for (const col of guardedColumns(db, 'user').columns) {
    const value = col === 'kind' ? "'agent'" : `'v-${col}'`;
    assert.throws(() => db.prepare(`UPDATE user SET ${col} = ${value} WHERE id = 'u1'`).run(), /access_gate_closed/, `user.${col}`);
  }
  for (const col of guardedColumns(db, 'api_token').columns) {
    assert.throws(() => db.prepare(`UPDATE api_token SET ${col} = 'v-${col}' WHERE id = 't1'`).run(), /access_gate_closed/, `api_token.${col}`);
  }
  assert.ok(guardedColumns(db, 'user').columns.includes('email'));
  assert.ok(['user_id', 'secret_hash', 'expires_at'].every((c) => guardedColumns(db, 'api_token').columns.includes(c)));
  assert.ok(!guardedColumns(db, 'user').columns.includes('display_name'));
});

test('access.% settings rows are gated; other keys write freely', () => {
  const store = seeded();
  const db = store.db;
  db.prepare("INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES ('ws-1', 'billing.x', '1', 'x', 'x')").run();
  assert.throws(
    () => db.prepare("INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES ('ws-1', 'access.self_binding', '\"off\"', 'x', 'x')").run(),
    /access_gate_closed/,
  );
  assert.throws(() => db.prepare("UPDATE workspace_setting SET key = 'access.grant_ceiling' WHERE key = 'billing.x'").run(), /access_gate_closed/, 'renaming into access.');
  withAccessGate(store, 'test_fixture', () =>
    db.prepare("INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES ('ws-1', 'access.self_binding', '\"off\"', 'x', 'x')").run(),
  );
  assert.throws(() => db.prepare("DELETE FROM workspace_setting WHERE key = 'access.self_binding'").run(), /access_gate_closed/);
});

test('a column added later is guarded after the next open (the hashed trigger name changes)', () => {
  const store = seeded();
  const db = store.db;
  const before = guardedColumns(db, 'user').triggerName;
  db.exec('ALTER TABLE user ADD COLUMN nickname TEXT');
  installAccessTriggers(db);
  const after = guardedColumns(db, 'user').triggerName;
  assert.notEqual(after, before);
  const names = db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'access_gate_user_upd_%'").all().map((r) => r.name);
  assert.deepEqual(names, [after], 'the stale hashed trigger is dropped');
  withAccessGate(store, 'test_fixture', () => db.prepare("INSERT INTO user (id, created_at) VALUES ('u9', 'x')").run());
  assert.throws(() => db.prepare("UPDATE user SET nickname = 'n' WHERE id = 'u9'").run(), /access_gate_closed/);
});

test('triggers are created on every open: a book without them has all of them after one open, a second open changes nothing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-gate-open-'));
  try {
    const file = join(dir, 'book.db');
    new SqliteStore({ location: file }).db.close();
    const raw = new Database(file);
    const all = raw.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'access_gate_%' ORDER BY name").all().map((r) => r.name);
    for (const n of all) raw.exec(`DROP TRIGGER ${n}`);
    raw.close();
    const reopened = new SqliteStore({ location: file });
    const again = reopened.db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'access_gate_%' ORDER BY name").all().map((r) => r.name);
    assert.deepEqual(again, all);
    reopened.db.close();
    const third = new SqliteStore({ location: file });
    assert.deepEqual(third.db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'access_gate_%' ORDER BY name").all().map((r) => r.name), all);
    third.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('registerAccessGate is idempotent per connection', () => {
  const db = new Database(':memory:');
  registerAccessGate(db);
  registerAccessGate(db);
  assert.equal(db.prepare('SELECT till_access_gate() AS g').get().g, 0);
  db.close();
});

test('backfill: seeds only where the latest audit row of a dimension is an owner act', () => {
  const store = seeded();
  const db = store.db;
  db.pragma('foreign_keys = OFF');
  const audit = db.prepare("INSERT INTO audit_log (id, workspace_id, entity_kind, entity_id, action, actor, at, hash) VALUES (?, 'ws-1', ?, ?, ?, ?, ?, 'h')");
  withBothGates(store, 'test_fixture', () => {
    const u = db.prepare("INSERT INTO user (id, actor_id, email, created_at) VALUES (?, ?, ?, 'x')");
    u.run('u-o', 'studio', null);
    u.run('u-mgr', 'member:u-mgr', 'mgr@x');
    u.run('u-a', null, 'a@x');
    u.run('u-b', null, 'b@x');
    u.run('u-c', null, 'c@x');
    u.run('u-gone', null, 'gone@x');
    u.run('u-gone2', null, 'gone2@x');
    const m = db.prepare("INSERT INTO workspace_member (id, workspace_id, user_id, role, invited_at, accepted_at, created_by, suspended_at, expires_on) VALUES (?, 'ws-1', ?, ?, 'x', 'x', 'x', ?, ?)");
    m.run('m-o', 'u-o', 'owner', null, null);
    m.run('m-mgr', 'u-mgr', 'mgr', null, null);
    m.run('m-a', 'u-a', 'viewer', null, null); // owner set_role to viewer
    m.run('m-b', 'u-b', 'viewer', null, '2999-12-31'); // manager set_role later; owner set_expiry
    m.run('m-c', 'u-c', 'viewer', null, null); // owner suspend then manager unsuspend; no audit for role
    db.prepare("INSERT INTO api_token (id, workspace_id, user_id, label, secret_hash, created_at, expires_at, revoked_at, revoked_by) VALUES ('t-g', 'ws-1', 'u-gone', 'L', 'h', 'x', 'y', '2026-02-01', 'studio')").run();
  });
  audit.run('a1', 'workspace_member', 'm-a', 'set_role', 'studio', '2026-01-02');
  audit.run('a2', 'workspace_member', 'm-b', 'set_role', 'studio', '2026-01-02');
  audit.run('a3', 'workspace_member', 'm-b', 'set_role', 'member:u-mgr', '2026-01-03');
  audit.run('a4', 'workspace_member', 'm-b', 'set_expiry', 'studio', '2026-01-04');
  audit.run('a5', 'workspace_member', 'm-c', 'suspend', 'studio', '2026-01-05');
  audit.run('a6', 'workspace_member', 'm-c', 'unsuspend', 'member:u-mgr', '2026-01-06');
  audit.run('a7', 'workspace_member', 'm-gone', 'revoke', 'studio', '2026-02-01');
  audit.run('a8', 'api_token', 't-g', 'revoke', 'studio', '2026-02-01');
  audit.run('a9', 'workspace_member', 'm-gone2', 'revoke', 'studio', '2026-02-02');
  const summary = withBothGates(store, 'test_fixture', () => backfillOwnerBounds(db));
  assert.deepEqual(summary, { roleCap: 1, lastDay: 1, paused: 0, tombstones: 1, skippedRevokes: 1 });
  const rows = db.prepare('SELECT user_id, dimension, set_by_was_owner FROM member_owner_bound ORDER BY user_id, dimension').all();
  assert.deepEqual(rows.map((r) => `${r.user_id}:${r.dimension}:${r.set_by_was_owner}`), ['u-a:role_cap:1', 'u-b:last_day:1']);
  assert.equal(db.prepare("SELECT revoked_by FROM member_revocation WHERE user_id = 'u-gone'").get().revoked_by, 'studio');
});

test('settings: access.self_binding (on) and access.anchor_requires_human (false) are registered, money path, human only', () => {
  const sb = settingDef('access.self_binding');
  assert.equal(sb.default, 'on');
  assert.deepEqual(sb.schema.values, ['off', 'on']);
  assert.equal(sb.moneyPath, true);
  assert.equal(sb.humanOnly, true);
  const ah = settingDef('access.anchor_requires_human');
  assert.equal(ah.default, false);
  assert.equal(ah.schema.type, 'boolean');
  assert.equal(settingDef('access.grant_ceiling').default, 'off');
});

test('profiles: team, gruppe and grossbetrieb set own_rights and anchor_requires_human; every value fits its schema and tightens', () => {
  for (const [profile, values] of Object.entries(ACCESS_PROFILE_VALUES)) {
    assert.equal(values['access.grant_ceiling'], 'own_rights', profile);
    assert.equal(values['access.anchor_requires_human'], true, profile);
    for (const [key, value] of Object.entries(values)) {
      const def = settingDef(key);
      assert.ok(def, key);
      assert.equal(accessKeyLoosens(key, def.default, value, 'off'), false, `${profile} ${key} tightens`);
      assert.equal(accessKeyLoosens(key, value, def.default, 'off'), true, `${profile} ${key} taken off loosens`);
    }
  }
});

test('the rank table: every ranked key loosens in one direction only', () => {
  assert.equal(accessKeyLoosens('access.self_binding', 'on', 'off', 'off'), true);
  assert.equal(accessKeyLoosens('access.self_binding', 'off', 'on', 'off'), false);
  assert.equal(accessKeyLoosens('access.sod_mode', 'refuse', 'warn', 'refuse'), true);
  assert.equal(accessKeyLoosens('access.sod_rules', 'a+b', 'c+d', 'off'), false);
  assert.equal(accessKeyLoosens('access.sod_rules', 'a+b', 'c+d', 'warn'), true);
  assert.equal(accessKeyLoosens('access.api_tokens', false, true, 'off'), true);
  assert.equal(accessKeyLoosens('access.api_token_max_days', 90, 365, 'off'), true);
  assert.equal(accessKeyLoosens('access.api_token_max_days', 365, 90, 'off'), false);
  for (const key of RANKED_ACCESS_KEYS) assert.ok(settingDef(key), key);
});
