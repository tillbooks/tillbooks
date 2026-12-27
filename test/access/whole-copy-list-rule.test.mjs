// @ts-nocheck
/**
 * SR-C (A24 US-A24.85, D296): a whole-book copy of a book on `payroll.gl_detail = summary` needs every listed right
 * (`hr.payroll`, `hr.sensitive`) held by the copier in that book, judged before any memo and before a file is written:
 * `create_backup` and `export_workspace` (`withKey`), `env_create policy=copy`, `env_copy` and `env_reset` of a copy
 * environment (clause 3 of `copyLevelRefusal`), and `restore_backup` (`restoreStaged`, the list read from the backup's
 * own `data.sqlite`). A `per_person` book (today, the default) has the empty list and every verb answers as today.
 *
 * Synthetic by construction: invented books in per-test temp directories, the canary person invented (muster.example).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';

import { getAction } from '../../dist/api/registry.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { mintWorkspace, AT } from '../api/support.mjs';
import { fixtureDb } from '../support/access-fixture.mjs';

const CANARY = Object.freeze({ first: 'Zelda', last: 'Kanarienvogel-Muster' });
const RIGHTS = ['hr.payroll', 'hr.sensitive'];

let keys = 0;
const key = (p) => `src-${p}-${++keys}`;
const run = (deps, actor, verb, input) => getAction(verb).run({ ...deps, actor }, input);
function must(r, what) {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r).slice(0, 700)}`);
  return r;
}
/** A list refusal: permission_denied naming every missing right and the book, and nothing else about it. */
function listRefused(r, workspaceId, what, missing = RIGHTS) {
  assert.equal(r.ok, false, `${what}: let through: ${JSON.stringify(r).slice(0, 500)}`);
  assert.equal(r.error, 'permission_denied', `${what}: ${JSON.stringify(r).slice(0, 500)}`);
  assert.deepEqual(r.missingRights, missing, `${what}: missingRights`);
  assert.equal(r.capability, missing[0], `${what}: capability names the first missing right`);
  assert.equal(r.workspaceId, workspaceId, `${what}: the book`);
}

/**
 * Main ledger with two books: A (unprovisioned, `per_person`) and B (provisioned, the canary employee). In B `studio`
 * is first the owner, sets B up, defines two roles, and is then moved to `Export` (the copy rights, no payroll right).
 * `grant()` moves her to `ExportLohn` (the same plus `hr.payroll` and `hr.sensitive`), `revoke()` back.
 */
function world({ gl = 'summary', ids = sequenceIdGen() } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'till-src-'));
  const mainDb = join(dir, 'main', 'till.db');
  mkdirSync(join(dir, 'main'), { recursive: true });
  const prevDb = process.env.TILL_DB_PATH;
  process.env.TILL_DB_PATH = mainDb;
  const store = new SqliteStore({ location: mainDb, clock: fixedClock(AT) });
  const deps = { store, clock: fixedClock(AT), ids, actor: 'studio', supportDir: join(dir, 'support'), backupDir: join(dir, 'backups'), embedder: true };
  const a = mintWorkspace(deps, 'Muster Treuhand AG', 'ws-a').workspaceId;
  const b = mintWorkspace(deps, 'Beispiel GmbH', 'ws-b').workspaceId;
  const as = (ws) => (verb, input) => run(deps, 'studio', verb, { workspaceId: ws, ...input });
  for (const ws of [a, b]) must(as(ws)('settings_set', { key: 'environments.masked_copies', value: 'on', idempotencyKey: key('mc') }), 'masked on');
  must(as(b)('invite_member', { email: 'k.b@muster.example', role: 'viewer', idempotencyKey: key('p') }), 'provision B');
  // Clause 5 judges a copy of B as an owner's act while `access.self_binding` is on; SR-C is about the rights rule, so
  // B turns it off and clause 5 lets a non-owner through (the case where clause 3 is the only fence).
  must(as(b)('settings_set', { key: 'access.self_binding', value: 'off', idempotencyKey: key('sb') }), 'self binding off');
  must(as(b)('hr_employee_upsert', { employee: { firstName: CANARY.first, lastName: CANARY.last, employmentPct: 100, startsOn: '2026-01-01' }, idempotencyKey: key('e') }), 'canary employee');
  must(as(b)('settings_set', { key: 'payroll.gl_detail', value: gl, idempotencyKey: key('gl') }), `gl_detail ${gl}`);
  const copyRights = ['landscape.manage', 'landscape.read', 'manage_data_export', 'read_members'];
  const role = (name, caps) => must(as(b)('define_role', { name, capabilities: caps, idempotencyKey: key('r') }), name).roleId;
  const exportRole = role('Export', copyRights);
  const lohnRole = role('ExportLohn', [...copyRights, ...RIGHTS]);
  const studioUser = store.db.prepare("SELECT id FROM user WHERE actor_id = 'studio'").get().id;
  const seat = (roleId) => fixtureDb(store).prepare('UPDATE workspace_member SET role = ? WHERE workspace_id = ? AND user_id = ?').run(roleId, b, studioUser);
  seat(exportRole);
  const holder = (d) => ({ ...d, identitySource: 'local_client', localFiles: { home: dir } });
  const envDb = (name) => join(deps.supportDir, 'environments', name, 'till.db');
  const bundles = () => (existsSync(deps.backupDir) ? readdirSync(deps.backupDir).filter((f) => !f.startsWith('.')) : []);
  const done = () => {
    store.close();
    if (prevDb === undefined) delete process.env.TILL_DB_PATH;
    else process.env.TILL_DB_PATH = prevDb;
    rmSync(dir, { recursive: true, force: true });
  };
  return { dir, deps, a, b, holder, envDb, bundles, grant: () => seat(lohnRole), revoke: () => seat(exportRole), owner: () => seat('owner'), done };
}

/** The employees of every book in a ledger or snapshot file, read straight from SQLite. */
function employeesIn(path) {
  if (!existsSync(path)) return null;
  const db = new Database(path, { readonly: true });
  try {
    return db.prepare('SELECT first_name, last_name FROM employee ORDER BY rowid').all();
  } finally {
    db.close();
  }
}
const hasCanary = (rows) => rows !== null && rows.some((r) => r.last_name === CANARY.last);

// --- The portability verbs -------------------------------------------------------------------------------------------

test('US-A24.85 create_backup and export_workspace: a copier without the payroll rights is refused, nothing is written; granted, the same key succeeds', () => {
  const w = world();
  try {
    for (const verb of ['create_backup', 'export_workspace']) {
      const k = key(verb);
      const rowsBefore = w.deps.store.db.prepare('SELECT COUNT(*) AS c FROM backups WHERE workspace_id = ?').get(w.b).c;
      listRefused(run(w.deps, 'studio', verb, { workspaceId: w.b, idempotencyKey: k }), w.b, verb);
      assert.deepEqual(w.bundles(), [], `${verb}: no bundle in the backup folder`);
      assert.equal(w.deps.store.db.prepare('SELECT COUNT(*) AS c FROM backups WHERE workspace_id = ?').get(w.b).c, rowsBefore, `${verb}: no backups row`);
      w.grant();
      const done = must(run(w.deps, 'studio', verb, { workspaceId: w.b, idempotencyKey: k }), `${verb}: same key after the grant (the refusal was not stored)`);
      if (verb === 'create_backup') assert.ok(hasCanary(employeesIn(join(done.artifactRef, 'data.sqlite'))), 'the backup carries the canary person');
      rmSync(w.deps.backupDir, { recursive: true, force: true });
      w.revoke();
    }
  } finally {
    w.done();
  }
});

test('US-A24.85 create_backup: a replay of an earlier backup is refused to a caller without the rights (the check is outside the memo)', () => {
  const w = world();
  try {
    w.grant();
    const k = key('bk');
    must(run(w.deps, 'studio', 'create_backup', { workspaceId: w.b, idempotencyKey: k }), 'the backup');
    w.revoke();
    listRefused(run(w.deps, 'studio', 'create_backup', { workspaceId: w.b, idempotencyKey: k }), w.b, 'replay without the rights');
  } finally {
    w.done();
  }
});

test('US-A24.85 default (D278): a per_person book backs up and exports for the same role, as today', () => {
  const w = world({ gl: 'per_person' });
  try {
    const bk = must(run(w.deps, 'studio', 'create_backup', { workspaceId: w.b, idempotencyKey: key('bk') }), 'per_person backup');
    assert.ok(hasCanary(employeesIn(join(bk.artifactRef, 'data.sqlite'))));
    must(run(w.deps, 'studio', 'export_workspace', { workspaceId: w.b, idempotencyKey: key('ex') }), 'per_person export');
  } finally {
    w.done();
  }
});

// --- The landscape (clause 3) ----------------------------------------------------------------------------------------

test('US-A24.85 env_create policy=copy, env_copy and env_reset: clause 3 refuses a copier without the rights at a masked level, on the plan too', () => {
  const w = world();
  try {
    const create = (k, confirmed = true) =>
      run(w.holder(w.deps), 'studio', 'env_create', { workspaceId: w.a, name: 'cp', policy: 'copy', source: 'main', sanitize: 'pseudonymize', tierRank: 50, confirmed, idempotencyKey: k });
    // The holder is judged by capabilityFor in B: she holds the copy rights there, not the payroll ones.
    listRefused(create(key('plan'), false), w.b, 'env_create plan');
    const k = key('cp');
    const r = create(k);
    listRefused(r, w.b, 'env_create confirmed');
    assert.equal(r.clause, 'env_create_copy');
    assert.equal(employeesIn(w.envDb('cp')), null, 'no ledger written for the copy');
    w.grant();
    must(create(k), 'same key after the grant');
    const copied = employeesIn(w.envDb('cp'));
    assert.ok(copied !== null && copied.length === 1, 'the copy carries the employee (masked)');

    w.revoke();
    // env_reset of the copy-policy environment re-copies B from main: the path round 1 missed.
    const reset = run(w.holder(w.deps), 'studio', 'env_reset', { workspaceId: w.a, name: 'cp', confirmed: true, idempotencyKey: key('reset') });
    listRefused(reset, w.b, 'env_reset');
    assert.equal(reset.clause, 'env_reset');

    // env_copy into an existing target that does not hold B: the list is read from the SOURCE, never the target.
    w.grant();
    must(run(w.holder(w.deps), 'studio', 'env_create', { workspaceId: w.a, name: 'dst', policy: 'synthetic', seed: 'minimal', tierRank: 40, confirmed: true, idempotencyKey: key('dst') }), 'dst');
    w.revoke();
    const before = employeesIn(w.envDb('dst'));
    const cp = run(w.holder(w.deps), 'studio', 'env_copy', { workspaceId: w.a, source: 'main', target: 'dst', sanitize: 'pseudonymize', confirmed: true, idempotencyKey: key('copy') });
    listRefused(cp, w.b, 'env_copy');
    assert.deepEqual(employeesIn(w.envDb('dst')), before, 'the target is untouched');
  } finally {
    w.done();
  }
});

test('US-A24.85 default (D278): a per_person book copies into an environment for the same role, as today', () => {
  const w = world({ gl: 'per_person' });
  try {
    must(run(w.holder(w.deps), 'studio', 'env_create', { workspaceId: w.a, name: 'cp', policy: 'copy', source: 'main', sanitize: 'pseudonymize', tierRank: 50, confirmed: true, idempotencyKey: key('cp') }), 'per_person copy');
    must(run(w.holder(w.deps), 'studio', 'env_reset', { workspaceId: w.a, name: 'cp', confirmed: true, idempotencyKey: key('reset') }), 'per_person reset');
  } finally {
    w.done();
  }
});

// --- restore_backup --------------------------------------------------------------------------------------------------

test('US-A24.85 restore_backup: a backup of a summary book needs the rights in the source book; the same key succeeds once they are held', () => {
  const w = world();
  try {
    w.grant();
    const bk = must(run(w.deps, 'studio', 'create_backup', { workspaceId: w.b, idempotencyKey: key('bk') }), 'backup');
    w.revoke();
    const workspaces = () => w.deps.store.db.prepare('SELECT COUNT(*) AS c FROM workspace').get().c;
    const before = workspaces();
    const k = key('rs');
    const restore = (d) => run(d, 'studio', 'restore_backup', { source: bk.artifactRef, newWorkspaceName: 'Kopie Beispiel', confirmed: true, idempotencyKey: k });
    // Red today: with self binding off, clause 5 lets her restore, and she becomes the owner of a copy with every salary.
    listRefused(restore(w.deps), w.b, 'restore by a caller without the rights');
    listRefused(run(w.deps, 'studio', 'restore_backup', { source: bk.artifactRef, newWorkspaceName: 'Kopie Beispiel' }), w.b, 'the plan too');
    // The file holder is judged too where the book has a member list.
    listRefused(restore(w.holder(w.deps)), w.b, 'the holder without the rights');
    assert.equal(workspaces(), before, 'no workspace minted');
    w.grant();
    const done = must(restore(w.deps), 'same key after the grant (the refusal was not stored)');
    assert.equal(workspaces(), before + 1);
    assert.ok(done.workspaceId);
  } finally {
    w.done();
  }
});

test('US-A24.85 restore_backup: the list travels in the backup; with no member list here only the file holder restores; per_person as today', () => {
  const src = world();
  const per = world({ gl: 'per_person' });
  let other;
  try {
    src.grant();
    const listed = must(run(src.deps, 'studio', 'create_backup', { workspaceId: src.b, idempotencyKey: key('bk') }), 'summary backup');
    const plain = must(run(per.deps, 'studio', 'create_backup', { workspaceId: per.b, idempotencyKey: key('bk') }), 'per_person backup');
    // Another install: B is on no ledger here (the book was deleted, or the bundle came from elsewhere: the same case).
    // Its own id sequence: `sequenceIdGen` repeats ids per ledger, and B's id must not name a book of this install.
    let n = 0;
    other = world({ gl: 'per_person', ids: { next: (prefix) => `${prefix}_other${++n}` } });
    const restore = (d, source, k) => run(d, 'studio', 'restore_backup', { source, newWorkspaceName: 'Fremd', confirmed: true, idempotencyKey: k });
    const r = restore(other.deps, listed.artifactRef, key('rs'));
    listRefused(r, src.b, 'a non-holder, no member list');
    assert.equal(r.reason, 'no_member_list');
    must(restore(other.holder(other.deps), listed.artifactRef, key('rs')), 'the file holder restores it');
    must(restore(other.deps, plain.artifactRef, key('rs')), 'a per_person backup restores as today');
  } finally {
    other?.done();
    per.done();
    src.done();
  }
});

test('US-A24.85 restore_backup (security review of 85aa5a995): a book switched to summary after its backup guards that backup too', () => {
  const w = world({ gl: 'per_person' });
  try {
    const bk = must(run(w.deps, 'studio', 'create_backup', { workspaceId: w.b, idempotencyKey: key('bk') }), 'per_person backup');
    // The live book makes the promise after the snapshot was taken: the snapshot's own list is empty.
    w.owner();
    must(run(w.deps, 'studio', 'settings_set', { workspaceId: w.b, key: 'payroll.gl_detail', value: 'summary', idempotencyKey: key('gl') }), 'live switch to summary');
    w.revoke();
    const k = key('rs');
    const restore = () => run(w.deps, 'studio', 'restore_backup', { source: bk.artifactRef, newWorkspaceName: 'Kopie Beispiel', confirmed: true, idempotencyKey: k });
    listRefused(restore(), w.b, 'the live list joins the snapshot list');
    w.grant();
    must(restore(), 'same key after the grant');
  } finally {
    w.done();
  }
});
