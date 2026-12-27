/**
 * Small-settings critic round 2, the remediating author's tests (20.12.2026). Ruling S1 (`lane-rulings/access.md`,
 * "Small settings"): an agent restore never widens the agent. In the restore's own transaction the copy is seated: the
 * book owner the restore acts for (`actsFor`, D304 point 4) as owner and the agent in its SOURCE role, nothing more. A
 * person's restore is unchanged (D278). Rulings S2 and S3, and author pins for the critic's mutants MX-4, MX-5, MX-7 and
 * MX-8, which only critic probes killed.
 *
 *  AS-1  The seated copy: exactly two seats, the owner it acts for as owner and the agent in its source role.
 *  AS-2  A narrowed agent (a role defined after the backup was taken) holds in the copy exactly its source rights: it
 *        cannot post, change a setting or invite there; the role is written in with its definition.
 *  AS-3  A custom role unchanged since the backup: the agent is seated in it.
 *  AS-4  A role wider in the bundle than in the source now (narrowed after the backup): the copy takes the source's
 *        (ruling S6, the re-cut of S1: the access state comes from the live source, so nothing is refused).
 *  AS-5  The role's blocked actions (access.action_rights on) are blocked in the copy too.
 *  AS-6  The agent's last day is carried; actsFor (not the first D13 seat) is the owner seated, nobody else.
 *  AS-7  A person's restore is unchanged: no seat, no seating row, the restore row keeps only `restoredFrom`.
 *  AS-8  Ruling S2: explain_permission predicts execute and names what only the call judges (CR-9, as ruled).
 *  AS-9  Ruling S3: no seated human owner, the agent restore fails closed; the setting text says it needs one.
 *  AS-10 The faces agree (the conformance scenario for an agent restore): registry, MCP and REST seat the copy alike.
 *  MX-4  The owner lookup reads a pause and a lapsed last day: no active human owner, no grant.
 *  MX-5  No owner to act for fails closed with today's bytes (never a copy seated for nobody).
 *  MX-7  A person who is not the file holder still meets clause 5's owner seat (only the agent skips it).
 *  MX-8  A person's refusal is never memoised: the same key restores once the cause is gone.
 *
 * Synthetic by construction: invented books in per-test temp directories (muster.example addresses).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getAction } from '../../dist/api/registry.js';
import { callTool } from '../../dist/api/mcp.js';
import { handleRest } from '../../dist/api/rest.js';
import { capabilityFor, isProvisioned } from '../../dist/core/access/capability.js';
import { CAPABILITY_IDS } from '../../dist/core/access/capabilities.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { settingDef } from '../../dist/core/settings/registry.js';
import { manualPost, mintWorkspace, AT } from '../api/support.mjs';
import { fixtureDb } from '../support/access-fixture.mjs';

const KEY = 'access.agent_restore';
const TODAYS_REFUSAL =
  '{"reason":"governed_seat","why":"grants_access","setting":"access.agent_setup","kind":"workspace.copy_from","ok":false,"error":"person_only"}';

let keys = 0;
const key = (p) => `as-${p}-${++keys}`;
const run = (deps, actor, verb, input) => getAction(verb).run({ ...deps, actor }, input);
function must(r, what) {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r).slice(0, 600)}`);
  return r;
}

/** Two books on one ledger; B provisioned (studio and agent seated as owners by D13, a viewer invited). */
function world({ backupNow = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'till-as-'));
  const mainDb = join(dir, 'main', 'till.db');
  mkdirSync(join(dir, 'main'), { recursive: true });
  const prevDb = process.env.TILL_DB_PATH;
  process.env.TILL_DB_PATH = mainDb;
  const store = new SqliteStore({ location: mainDb, clock: fixedClock(AT) });
  const deps = { store, clock: fixedClock(AT), ids: sequenceIdGen(), actor: 'studio', supportDir: join(dir, 'support'), backupDir: join(dir, 'backups'), embedder: /** @type {true} */ (true) };
  const a = mintWorkspace(deps, 'Muster Treuhand AG', 'ws-a').workspaceId;
  const b = mintWorkspace(deps, 'Beispiel GmbH', 'ws-b').workspaceId;
  must(run(deps, 'studio', 'invite_member', { workspaceId: b, email: 'k.b@muster.example', role: 'viewer', idempotencyKey: key('p') }), 'provision');
  const w = { dir, deps, store, a, b, backup: '' };
  w.takeBackup = () => (w.backup = must(run(deps, 'studio', 'create_backup', { workspaceId: b, idempotencyKey: key('bk') }), 'backup of B').artifactRef);
  if (backupNow) w.takeBackup();
  w.done = () => {
    store.close();
    if (prevDb === undefined) delete process.env.TILL_DB_PATH;
    else process.env.TILL_DB_PATH = prevDb;
    rmSync(dir, { recursive: true, force: true });
  };
  w.books = () => store.db.prepare('SELECT id, name FROM workspace ORDER BY id').all();
  w.set = (ws, k, value, actor = 'studio') => run(deps, actor, 'settings_set', { workspaceId: ws, key: k, value, idempotencyKey: key('set') });
  w.input = (more = {}) => ({ source: w.backup, newWorkspaceName: `Kopie ${++keys}`, confirmed: true, reason: 'Stand prüfen', ...more });
  w.agentRestore = (more = {}) => run(deps, 'agent', 'restore_backup', w.input(more));
  w.memberOf = (ws, actor) =>
    store.db.prepare('SELECT m.id FROM workspace_member m JOIN user u ON u.id = m.user_id WHERE m.workspace_id = ? AND u.actor_id = ?').get(ws, actor)?.id;
  /** Every seat of a book: actor, role, accepted, last day (sorted by actor). */
  w.seats = (ws) =>
    store.db
      .prepare(
        `SELECT u.actor_id AS actor, m.role, m.accepted_at IS NOT NULL AS accepted, m.expires_on AS expiresOn
           FROM workspace_member m JOIN user u ON u.id = m.user_id WHERE m.workspace_id = ? ORDER BY u.actor_id`,
      )
      .all(ws);
  w.rights = (ws, actor) => CAPABILITY_IDS.filter((c) => capabilityFor(store, ws, actor, c));
  w.seatEva = (role = 'owner') => {
    const inv = must(run(deps, 'studio', 'invite_member', { workspaceId: b, email: 'eva@muster.example', role, idempotencyKey: key('eva') }), 'invite eva');
    must(run(deps, 'eva', 'accept_invite', { token: inv.token, idempotencyKey: key('acc') }), 'eva accepts');
    return w.memberOf(b, 'eva');
  };
  w.defineRole = (name, capabilities) => must(run(deps, 'studio', 'define_role', { workspaceId: b, name, capabilities, idempotencyKey: key('role') }), `role ${name}`).roleId;
  w.setRole = (actor, role) => must(run(deps, 'studio', 'set_role', { workspaceId: b, memberId: w.memberOf(b, actor), role }), `${actor} to ${role}`);
  return w;
}

// --- AS-1 .. AS-6: the seated copy (ruling S1) ------------------------------------------------------------------------

test('AS-1: an agent restore seats the copy: the owner it acts for as owner and the agent in its source role, nobody else', () => {
  const w = world();
  try {
    must(w.set(w.b, KEY, 'on'), 'on');
    const r = must(w.agentRestore(), 'agent restore');
    assert.deepEqual(w.seats(r.workspaceId), [
      { actor: 'agent', role: 'owner', accepted: 1, expiresOn: null },
      { actor: 'studio', role: 'owner', accepted: 1, expiresOn: null },
    ]);
    assert.equal(isProvisioned(w.store, r.workspaceId), true, 'the copy is provisioned');
    // The viewer of B is not seated: the copy names no one the restore does not act for.
    assert.equal(w.store.db.prepare('SELECT COUNT(*) AS n FROM workspace_member WHERE workspace_id = ?').get(r.workspaceId).n, 2);
    // The seating is on the copy's chain, by the agent, after the restore row and the settings the copy does not hold as the
    // backup had them: the one the source replaced (S6), the scheduler the copy lands with off (S15), and once more the one the
    // source replaced, because a right of the agent lands off (G04 item 18). The chain still verifies.
    const rows = w.store.db.prepare('SELECT action, actor, entity_kind, entity_id FROM audit_log WHERE workspace_id = ? ORDER BY rowid').all(r.workspaceId);
    const at = rows.findIndex((x) => x.action === 'import');
    assert.deepEqual(rows.slice(at).map((x) => [x.action, x.actor]), [['import', 'agent'], ['update', 'agent'], ['update', 'agent'], ['update', 'agent'], ['seat_agent_restore', 'agent'], ['seat_agent_restore', 'agent']]);
    const changed = rows.slice(at).filter((x) => x.action === 'update');
    assert.deepEqual(changed.map((x) => [x.entity_kind, x.entity_id]).sort(), [['workspace_setting', KEY], ['workspace_setting', KEY], ['workspace_setting', 'automation.scheduler']].sort());
    assert.equal(w.store.db.prepare('SELECT COUNT(*) AS n FROM workspace_setting WHERE workspace_id = ? AND key = ?').get(r.workspaceId, KEY).n, 0, 'the copy starts with the agent not restoring');
    const why = w.store.db.prepare("SELECT key, reason FROM workspace_setting_change WHERE workspace_id = ? AND reason LIKE 'agent_restore:%' ORDER BY key").all(r.workspaceId);
    assert.deepEqual(why.map((x) => [x.key, x.reason]).sort(), [
      [KEY, 'agent_restore: the value in force in the source book'],
      ['automation.scheduler', 'agent_restore: nothing runs by itself in the copy until a person says so'],
    ].sort());
    assert.equal(must(run(w.deps, 'studio', 'get_audit_log', { workspaceId: r.workspaceId }), 'audit').chainVerified, true);
  } finally {
    w.done();
  }
});

test('AS-2: a narrowed agent holds in the copy exactly its source rights; it cannot post, set or invite there', () => {
  const w = world();
  try {
    must(w.set(w.b, KEY, 'on'), 'on');
    // The role is defined AFTER the backup was taken, so the bundle does not carry it: the copy gets it as it stands now.
    const role = w.defineRole('Sicherung', ['read_master_data', 'manage_data_export']);
    w.setRole('agent', role);
    const source = w.rights(w.b, 'agent');
    const r = must(w.agentRestore(), 'the narrowed agent restores (D304: no owner seat needed)');
    assert.deepEqual(w.rights(r.workspaceId, 'agent'), source, 'the same rights, no more');
    assert.deepEqual(
      w.seats(r.workspaceId).map((s) => [s.actor, s.role]),
      [['agent', role], ['studio', 'owner']],
    );
    const def = w.store.db.prepare('SELECT name, capabilities_json, is_builtin FROM role_def WHERE workspace_id = ? AND id = ?').get(r.workspaceId, role);
    assert.deepEqual([def.name, JSON.parse(def.capabilities_json).sort(), def.is_builtin], ['Sicherung', ['manage_data_export', 'read_master_data'], 0]);
    for (const c of ['post_entry', 'manage_settings', 'manage_members', 'manage_master_data']) assert.equal(capabilityFor(w.store, r.workspaceId, 'agent', c), false, c);
    // The doors answer the same: a setting and an invite in the copy are refused and nothing is stored.
    const before = w.store.db.prepare('SELECT COUNT(*) AS n FROM workspace_setting WHERE workspace_id = ?').get(r.workspaceId).n;
    const set = run(w.deps, 'agent', 'settings_set', { workspaceId: r.workspaceId, key: 'access.profile_hint', value: 'off', idempotencyKey: key('s') });
    assert.notEqual(set.ok, true, JSON.stringify(set).slice(0, 300));
    assert.equal(w.store.db.prepare('SELECT COUNT(*) AS n FROM workspace_setting WHERE workspace_id = ?').get(r.workspaceId).n, before);
    const inv = run(w.deps, 'agent', 'invite_member', { workspaceId: r.workspaceId, email: 'x@muster.example', role: 'owner', idempotencyKey: key('i') });
    assert.notEqual(inv.ok, true);
    const acc = (n) => w.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(r.workspaceId, n).id;
    const entries = () => w.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(r.workspaceId).n;
    const posted = entries();
    const post = run(w.deps, 'agent', 'post_entry', { workspaceId: r.workspaceId, ...manualPost(acc, key('pe')) });
    assert.equal(post.ok, false);
    assert.equal(entries(), posted, 'nothing posted');
    assert.equal(post.error, 'permission_denied', JSON.stringify(post).slice(0, 300));
  } finally {
    w.done();
  }
});

test('AS-3: a custom role unchanged since the backup: the agent is seated in it', () => {
  const w = world({ backupNow: false });
  try {
    const role = w.defineRole('Export', ['read_master_data', 'manage_data_export', 'read_books']);
    w.setRole('agent', role);
    w.takeBackup();
    must(w.set(w.b, KEY, 'on'), 'on');
    const r = must(w.agentRestore(), 'restore');
    assert.deepEqual(w.seats(r.workspaceId).find((s) => s.actor === 'agent').role, role);
    assert.deepEqual(w.rights(r.workspaceId, 'agent'), w.rights(w.b, 'agent'));
    assert.equal(w.store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ? AND entity_kind = 'role_def' AND action = 'seat_agent_restore'").get(r.workspaceId).n, 0);
  } finally {
    w.done();
  }
});

test('AS-4 (S6): a role wider in the bundle than in the source now: the copy holds the source\'s role', () => {
  const w = world({ backupNow: false });
  try {
    const role = w.defineRole('Export', ['read_master_data', 'manage_data_export', 'manage_master_data']);
    w.setRole('agent', role);
    w.takeBackup();
    // Narrowed after the backup: the bundle's definition would hand the agent manage_master_data back.
    must(run(w.deps, 'studio', 'define_role', { workspaceId: w.b, roleId: role, capabilities: ['read_master_data', 'manage_data_export'], idempotencyKey: key('narrow') }), 'narrow');
    must(w.set(w.b, KEY, 'on'), 'on');
    const r = must(w.agentRestore(), 'restore');
    assert.deepEqual(w.rights(r.workspaceId, 'agent'), w.rights(w.b, 'agent'));
    assert.equal(capabilityFor(w.store, r.workspaceId, 'agent', 'manage_master_data'), false);
  } finally {
    w.done();
  }
});

test('AS-5: the role\'s blocked actions (access.action_rights on) stay blocked for the agent in the copy', () => {
  const w = world();
  try {
    must(w.set(w.b, 'access.action_rights', 'on'), 'action rights on');
    must(w.set(w.b, KEY, 'on'), 'on');
    w.takeBackup(); // carries action_rights on, not the role below
    const role = w.defineRole('Export', ['read_master_data', 'manage_data_export', 'manage_master_data']);
    must(run(w.deps, 'studio', 'set_role_action_rights', { workspaceId: w.b, roleId: role, blocked: ['create_contact'] }), 'block');
    w.setRole('agent', role);
    const r = must(w.agentRestore(), 'restore');
    const blocks = w.store.db.prepare('SELECT action FROM role_action_right WHERE workspace_id = ? AND role_id = ?').all(r.workspaceId, role).map((x) => x.action);
    assert.deepEqual(blocks, ['create_contact']);
    const c = run(w.deps, 'agent', 'create_contact', { workspaceId: r.workspaceId, name: 'Muster AG', idempotencyKey: key('c') });
    assert.equal(c.ok, false);
    assert.equal(c.actionBlocked, true, JSON.stringify(c).slice(0, 300));
  } finally {
    w.done();
  }
});

test('AS-6: the agent keeps its last day; the owner seated is actsFor, not the first D13 seat', () => {
  const w = world();
  try {
    const eva = w.seatEva('owner');
    must(w.set(w.b, KEY, 'on', 'eva'), 'eva switches it on');
    must(run(w.deps, 'eva', 'set_member_expiry', { workspaceId: w.b, memberId: w.memberOf(w.b, 'agent'), expiresOn: '2099-12-31' }), 'last day');
    // studio steps aside (paused by eva), so the earliest-seated ACTIVE human owner is eva.
    must(run(w.deps, 'eva', 'set_member_suspended', { workspaceId: w.b, memberId: w.memberOf(w.b, 'studio'), suspended: true, reason: 'Ferien' }), 'pause studio');
    assert.ok(eva);
    const r = must(w.agentRestore(), 'restore');
    assert.deepEqual(w.seats(r.workspaceId), [
      { actor: 'agent', role: 'owner', accepted: 1, expiresOn: '2099-12-31' },
      { actor: 'eva', role: 'owner', accepted: 1, expiresOn: null },
    ]);
  } finally {
    w.done();
  }
});

// --- AS-7: a person's restore is today's (D278) ----------------------------------------------------------------------

test('AS-7: a person\'s restore, the setting on, seats nobody and writes the restore row it always wrote', () => {
  const w = world();
  try {
    must(w.set(w.b, KEY, 'on'), 'on');
    const holder = { ...w.deps, identitySource: 'local_client', localFiles: { home: w.dir } };
    const r = must(run(holder, 'studio', 'restore_backup', { source: w.backup, newWorkspaceName: 'Kopie Person', confirmed: true }), 'person restore');
    // Golden: the result's shape, the copy unprovisioned, the restore row with `restoredFrom` alone, no seating row.
    assert.deepEqual(Object.keys(r).sort(), ['auditChain', 'documentNumbers', 'name', 'nameTaken', 'ok', 'portalLinksAwaitingHandover', 'workspaceId']);
    assert.deepEqual(w.seats(r.workspaceId), []);
    assert.equal(isProvisioned(w.store, r.workspaceId), false);
    const rows = w.store.db.prepare('SELECT action, actor, entity_id FROM audit_log WHERE workspace_id = ? ORDER BY rowid').all(r.workspaceId);
    const last = rows.at(-1);
    assert.deepEqual([last.action, last.actor], ['import', 'studio']);
    assert.deepEqual(Object.keys(JSON.parse(last.entity_id)), ['restoredFrom']);
    assert.equal(rows.filter((x) => x.action === 'seat_agent_restore').length, 0);
  } finally {
    w.done();
  }
});

// --- AS-8: ruling S2, explain_permission names what the call judges ---------------------------------------------------

test('AS-8 (CR-9 as ruled): swapped bundle files: explain predicts execute and names bundle_files and root_book as judged at the call', () => {
  const w = world();
  try {
    must(w.set(w.b, KEY, 'on'), 'on');
    must(w.set(w.a, KEY, 'on'), 'on in A');
    const backupA = must(run(w.deps, 'studio', 'create_backup', { workspaceId: w.a, idempotencyKey: key('bka') }), 'backup of A').artifactRef;
    for (const f of readdirSync(backupA)) copyFileSync(join(backupA, f), join(w.backup, f));
    const i = w.input({ idempotencyKey: key('xp') });
    const p = must(run(w.deps, 'agent', 'explain_permission', { workspaceId: w.a, verb: 'restore_backup', input: i }), 'explain');
    const r = w.agentRestore(i);
    assert.equal(r.ok, false, 'the engine refuses the swapped files');
    assert.equal(r.error, 'raw_copy_needs_person');
    // Ruling S2: the prediction reads no file; it says what only the call judges instead of predicting it.
    assert.equal(p.verdict, 'execute');
    assert.deepEqual(p.checkedAtCall, ['bundle_files', 'root_book']);
    assert.equal(p.rootBookJudgesAtCall, true);
  } finally {
    w.done();
  }
});

// --- AS-9: ruling S3 ---------------------------------------------------------------------------------------------------

test('AS-9: no seated human owner: the switch is accepted, the agent restore fails closed; the text says it needs one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-as9-'));
  const prevDb = process.env.TILL_DB_PATH;
  process.env.TILL_DB_PATH = join(dir, 'till.db');
  const store = new SqliteStore({ location: join(dir, 'till.db'), clock: fixedClock(AT) });
  try {
    const deps = { store, clock: fixedClock(AT), ids: sequenceIdGen(), actor: 'studio', supportDir: join(dir, 'support'), backupDir: join(dir, 'backups'), embedder: /** @type {true} */ (true) };
    const b = mintWorkspace(deps, 'Beispiel GmbH', 'ws-b').workspaceId;
    const backup = must(run(deps, 'studio', 'create_backup', { workspaceId: b, idempotencyKey: key('bk') }), 'backup').artifactRef;
    must(run(deps, 'studio', 'settings_set', { workspaceId: b, key: KEY, value: 'on', idempotencyKey: key('on') }), 'no refusal at switch-on');
    const before = store.db.prepare('SELECT COUNT(*) AS n FROM workspace').get().n;
    const r = run(deps, 'agent', 'restore_backup', { source: backup, newWorkspaceName: 'Kopie', confirmed: true, reason: 'Probe' });
    assert.equal(JSON.stringify(r), TODAYS_REFUSAL);
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM workspace').get().n, before);
  } finally {
    store.close();
    if (prevDb === undefined) delete process.env.TILL_DB_PATH;
    else process.env.TILL_DB_PATH = prevDb;
    rmSync(dir, { recursive: true, force: true });
  }
  const d = settingDef(KEY).description;
  assert.match(d.en, /needs a person seated as owner of this book/);
  assert.match(d['de-CH'], /braucht das Buch eine eingetragene Inhaberin oder einen eingetragenen Inhaber/);
  assert.match(d.en, /seats only that owner and the agent, in its role from here/);
});

// --- MX-4, MX-5: actsFor reads the owner's state live and fails closed ------------------------------------------------

/** eva switches it on as owner, then steps down to a role that keeps manage_members: the grant stays, studio is the owner. */
function grantorStepsDown(w) {
  const mgr = w.defineRole('Leitung', ['manage_members', 'read_members', 'manage_settings', 'read_master_data']);
  w.seatEva('owner');
  must(w.set(w.b, KEY, 'on', 'eva'), 'eva switches it on');
  w.setRole('eva', mgr);
  must(w.agentRestore(), 'control: eva keeps the grant, studio is the owner to act for');
}

test('MX-4: the only human owner paused: no owner to act for, today\'s refusal, nothing minted', () => {
  const w = world();
  try {
    grantorStepsDown(w);
    // The last-owner rail keeps an active owner, so the fixture writes past it.
    fixtureDb(w.store).prepare('UPDATE workspace_member SET suspended_at = ? WHERE id = ?').run(AT, w.memberOf(w.b, 'studio'));
    const before = w.books();
    assert.equal(JSON.stringify(w.agentRestore()), TODAYS_REFUSAL);
    assert.deepEqual(w.books(), before);
  } finally {
    w.done();
  }
});

test('MX-4b: the only human owner past the last day: no owner to act for, today\'s refusal', () => {
  const w = world();
  try {
    grantorStepsDown(w);
    fixtureDb(w.store).prepare('UPDATE workspace_member SET expires_on = ? WHERE id = ?').run('2001-01-31', w.memberOf(w.b, 'studio'));
    assert.equal(JSON.stringify(w.agentRestore()), TODAYS_REFUSAL);
  } finally {
    w.done();
  }
});

test('MX-5: no human owner at all (the only one revoked past the rail): fail closed with today\'s bytes, never a copy for nobody', () => {
  const w = world();
  try {
    grantorStepsDown(w);
    fixtureDb(w.store).prepare('DELETE FROM workspace_member WHERE id = ?').run(w.memberOf(w.b, 'studio'));
    const before = w.books();
    const r = w.agentRestore();
    assert.equal(JSON.stringify(r), TODAYS_REFUSAL);
    assert.deepEqual(w.books(), before);
  } finally {
    w.done();
  }
});

// --- MX-7, MX-8: a person's restore keeps clause 5 and is never memoised when refused ---------------------------------

test('MX-7: a person who is no owner of the book and not the file holder is refused (only the agent skips the owner seat)', () => {
  const w = world();
  try {
    must(w.set(w.b, KEY, 'on'), 'on: it changes nothing for a person');
    w.seatEva('viewer');
    const before = w.books();
    const r = run(w.deps, 'eva', 'restore_backup', w.input());
    assert.equal(r.ok, false, JSON.stringify(r).slice(0, 300));
    assert.notEqual(r.error, 'restore_invariant_failed');
    assert.deepEqual(w.books(), before);
  } finally {
    w.done();
  }
});

test('MX-8: a person refused under a key leaves no memo; the same key restores once she is an owner', () => {
  const w = world();
  try {
    const eva = w.seatEva('viewer');
    const k = key('person');
    const input = w.input({ idempotencyKey: k });
    const first = run(w.deps, 'eva', 'restore_backup', input);
    assert.equal(first.ok, false);
    assert.equal(w.store.db.prepare('SELECT COUNT(*) AS n FROM idempotency WHERE key = ?').get(k).n, 0, 'no memo row');
    must(run(w.deps, 'studio', 'set_role', { workspaceId: w.b, memberId: eva, role: 'owner' }), 'eva owner');
    const second = must(run(w.deps, 'eva', 'restore_backup', input), 'same key after the promotion');
    assert.deepEqual(w.seats(second.workspaceId), [], 'a person\'s copy seats nobody');
  } finally {
    w.done();
  }
});

// --- AS-10: the faces agree ------------------------------------------------------------------------------------------

test('AS-10: registry, MCP and REST: each agent restore seats its copy alike, and a replay mints nothing', () => {
  const w = world();
  try {
    must(w.set(w.b, KEY, 'on'), 'on');
    const role = w.defineRole('Sicherung', ['read_master_data', 'manage_data_export']);
    w.setRole('agent', role);
    const agentDeps = { ...w.deps, actor: 'agent' };
    const doors = {
      registry: (i) => run(w.deps, 'agent', 'restore_backup', i),
      mcp: (i) => JSON.parse(callTool(agentDeps, 'restore_backup', i).content[0].text),
      rest: (i) => handleRest('restore_backup', i, agentDeps).body,
    };
    const shapes = {};
    for (const [door, call] of Object.entries(doors)) {
      const i = w.input({ idempotencyKey: key(door) });
      const r = must(call(i), door);
      const count = w.books().length;
      assert.equal(must(call(i), `${door} replay`).workspaceId, r.workspaceId, `${door}: the replay answers the same book`);
      assert.equal(w.books().length, count, `${door}: no second book`);
      shapes[door] = w.seats(r.workspaceId).map((x) => [x.actor, x.role]);
    }
    assert.deepEqual(shapes.mcp, shapes.registry);
    assert.deepEqual(shapes.rest, shapes.registry);
    assert.deepEqual(shapes.registry, [['agent', role], ['studio', 'owner']]);
  } finally {
    w.done();
  }
});
