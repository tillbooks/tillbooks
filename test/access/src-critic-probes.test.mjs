// @ts-nocheck
/**
 * SR-C critic probes (non-author, 20.12.2026). Each probe asserts the SOUND behaviour, so `not ok` is a finding.
 * Report: docs/planning/critics/src-code-critic-2012.md.
 *
 * Synthetic by construction: invented books in per-test temp directories, an invented person (muster.example).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';

import { getAction } from '../../dist/api/registry.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { mintWorkspace, AT } from '../api/support.mjs';
import { fixtureDb } from '../support/access-fixture.mjs';

const CANARY = Object.freeze({ first: 'Quirin', last: 'Probestein-Muster' });
const RIGHTS = ['hr.payroll', 'hr.sensitive'];

let keys = 0;
const key = (p) => `srcc-${p}-${++keys}`;
const run = (deps, actor, verb, input) => getAction(verb).run({ ...deps, actor }, input);
function must(r, what) {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r).slice(0, 700)}`);
  return r;
}

/** The author's fixture shape (whole-copy-list-rule.test.mjs): A unprovisioned, B provisioned with one employee. */
function world({ gl = 'per_person' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'till-srcc-'));
  const mainDb = join(dir, 'main', 'till.db');
  mkdirSync(join(dir, 'main'), { recursive: true });
  const prevDb = process.env.TILL_DB_PATH;
  process.env.TILL_DB_PATH = mainDb;
  const store = new SqliteStore({ location: mainDb, clock: fixedClock(AT) });
  const deps = { store, clock: fixedClock(AT), ids: sequenceIdGen(), actor: 'studio', supportDir: join(dir, 'support'), backupDir: join(dir, 'backups'), embedder: true };
  const a = mintWorkspace(deps, 'Muster Probe AG', 'ws-a').workspaceId;
  const b = mintWorkspace(deps, 'Probe Beispiel GmbH', 'ws-b').workspaceId;
  const as = (ws) => (verb, input) => run(deps, 'studio', verb, { workspaceId: ws, ...input });
  for (const ws of [a, b]) must(as(ws)('settings_set', { key: 'environments.masked_copies', value: 'on', idempotencyKey: key('mc') }), 'masked on');
  must(as(b)('invite_member', { email: 'p.b@muster.example', role: 'viewer', idempotencyKey: key('p') }), 'provision B');
  must(as(b)('settings_set', { key: 'access.self_binding', value: 'off', idempotencyKey: key('sb') }), 'self binding off');
  must(as(b)('hr_employee_upsert', { employee: { firstName: CANARY.first, lastName: CANARY.last, employmentPct: 73, startsOn: '2026-02-03' }, idempotencyKey: key('e') }), 'employee');
  must(as(b)('settings_set', { key: 'payroll.gl_detail', value: gl, idempotencyKey: key('gl') }), `gl_detail ${gl}`);
  const copyRights = ['landscape.manage', 'landscape.read', 'manage_data_export', 'read_members'];
  const role = (name, caps) => must(as(b)('define_role', { name, capabilities: caps, idempotencyKey: key('r') }), name).roleId;
  const exportRole = role('Export', copyRights);
  const studioUser = store.db.prepare("SELECT id FROM user WHERE actor_id = 'studio'").get().id;
  const seat = (roleId) => fixtureDb(store).prepare('UPDATE workspace_member SET role = ? WHERE workspace_id = ? AND user_id = ?').run(roleId, b, studioUser);
  seat(exportRole);
  const holder = (d) => ({ ...d, identitySource: 'local_client', localFiles: { home: dir } });
  const envDb = (name) => join(deps.supportDir, 'environments', name, 'till.db');
  const done = () => {
    store.close();
    if (prevDb === undefined) delete process.env.TILL_DB_PATH;
    else process.env.TILL_DB_PATH = prevDb;
    rmSync(dir, { recursive: true, force: true });
  };
  return { dir, deps, a, b, as, holder, envDb, revoke: () => seat(exportRole), owner: () => seat('owner'), done };
}

function employeesIn(path) {
  if (!existsSync(path)) return null;
  const db = new Database(path, { readonly: true });
  try {
    return db.prepare('SELECT rowid AS r FROM employee ORDER BY rowid').all();
  } finally {
    db.close();
  }
}

/**
 * P1 (landscape, stale source). The restore reads the backup's list AND the live book's list (security review of
 * 85aa5a995: "a book switched to summary after the backup was taken guards that backup as well"). A copy environment
 * is the landscape's backup: `cp` was made while B was per_person, then B switched to summary in main. A copier
 * without the payroll rights in B copies `cp` onward. SOUND: refused, as the restore of a pre-switch backup is.
 */
test('P1 env_copy from a copy environment taken before the switch to summary: refused to a copier without the rights', () => {
  const w = world({ gl: 'per_person' });
  try {
    must(run(w.holder(w.deps), 'studio', 'env_create', { workspaceId: w.a, name: 'cp', policy: 'copy', source: 'main', sanitize: 'pseudonymize', tierRank: 50, confirmed: true, idempotencyKey: key('cp') }), 'cp while per_person');
    must(run(w.holder(w.deps), 'studio', 'env_create', { workspaceId: w.a, name: 'dst', policy: 'synthetic', seed: 'minimal', tierRank: 40, confirmed: true, idempotencyKey: key('dst') }), 'dst');
    assert.ok(employeesIn(w.envDb('cp'))?.length === 1, 'cp carries the employee row');
    w.owner();
    must(w.as(w.b)('settings_set', { key: 'payroll.gl_detail', value: 'summary', idempotencyKey: key('gl') }), 'main B switches to summary');
    w.revoke();
    // Control: the same copier copying from main is refused (the author's rule works on the live source).
    const fromMain = run(w.holder(w.deps), 'studio', 'env_copy', { workspaceId: w.a, source: 'main', target: 'dst', sanitize: 'pseudonymize', confirmed: true, idempotencyKey: key('m') });
    assert.equal(fromMain.error, 'permission_denied', `control from main: ${JSON.stringify(fromMain).slice(0, 300)}`);
    const before = employeesIn(w.envDb('dst'));
    const r = run(w.holder(w.deps), 'studio', 'env_copy', { workspaceId: w.a, source: 'cp', target: 'dst', sanitize: 'pseudonymize', confirmed: true, idempotencyKey: key('c') });
    assert.equal(r.ok, false, `copied B's pre-switch payroll rows onward without hr.payroll/hr.sensitive: ${JSON.stringify(r).slice(0, 300)}`);
    assert.equal(r.error, 'permission_denied');
    assert.deepEqual(r.missingRights, RIGHTS);
    assert.deepEqual(employeesIn(w.envDb('dst')), before, 'dst untouched');
  } finally {
    w.done();
  }
});

/** P1b: the same through env_create policy=copy with the copy environment as its source. */
test('P1b env_create policy=copy from a pre-switch copy environment: refused to a copier without the rights', () => {
  const w = world({ gl: 'per_person' });
  try {
    must(run(w.holder(w.deps), 'studio', 'env_create', { workspaceId: w.a, name: 'cp', policy: 'copy', source: 'main', sanitize: 'pseudonymize', tierRank: 50, confirmed: true, idempotencyKey: key('cp') }), 'cp while per_person');
    w.owner();
    must(w.as(w.b)('settings_set', { key: 'payroll.gl_detail', value: 'summary', idempotencyKey: key('gl') }), 'main B switches to summary');
    w.revoke();
    const r = run(w.holder(w.deps), 'studio', 'env_create', { workspaceId: w.a, name: 'cp2', policy: 'copy', source: 'cp', sanitize: 'pseudonymize', tierRank: 30, confirmed: true, idempotencyKey: key('cp2') });
    assert.equal(r.ok, false, `env_create copied B onward: ${JSON.stringify(r).slice(0, 300)}`);
    assert.equal(r.error, 'permission_denied');
    assert.equal(employeesIn(w.envDb('cp2')), null, 'no ledger written');
  } finally {
    w.done();
  }
});

/** P2 (existence): the refusal carries the setting's verdict and nothing about the book's contents. */
test('P2 a list refusal names only the rights, the book and the reason: no counts, no employee, no table', () => {
  const w = world({ gl: 'summary' });
  try {
    for (const verb of ['create_backup', 'export_workspace']) {
      const r = run(w.deps, 'studio', verb, { workspaceId: w.b, idempotencyKey: key(verb) });
      assert.equal(r.error, 'permission_denied');
      const keysOf = Object.keys(r).filter((k) => !['ok', 'error', 'capability', 'missingRights', 'workspaceId', 'reason', 'message', 'hint', 'partial', 'unchanged', 'bookUnchanged'].includes(k));
      assert.deepEqual(keysOf, [], `${verb}: extra keys ${JSON.stringify(r).slice(0, 400)}`);
      assert.ok(!JSON.stringify(r).includes(CANARY.last), `${verb}: names the person`);
    }
  } finally {
    w.done();
  }
});

/** P3 (D278): per_person throughout, a copy from a copy environment is today's answer. */
test('P3 per_person: env_copy from a copy environment passes as today', () => {
  const w = world({ gl: 'per_person' });
  try {
    must(run(w.holder(w.deps), 'studio', 'env_create', { workspaceId: w.a, name: 'cp', policy: 'copy', source: 'main', sanitize: 'pseudonymize', tierRank: 50, confirmed: true, idempotencyKey: key('cp') }), 'cp');
    must(run(w.holder(w.deps), 'studio', 'env_create', { workspaceId: w.a, name: 'dst', policy: 'synthetic', seed: 'minimal', tierRank: 40, confirmed: true, idempotencyKey: key('dst') }), 'dst');
    must(run(w.holder(w.deps), 'studio', 'env_copy', { workspaceId: w.a, source: 'cp', target: 'dst', sanitize: 'pseudonymize', confirmed: true, idempotencyKey: key('c') }), 'cp -> dst as today');
  } finally {
    w.done();
  }
});

// --- Round 2 (after 2c94a5383) ---------------------------------------------------------------------------------------

/** P1c: env_reset of an environment whose source is the pre-switch copy environment takes the same gate. */
test('P1c env_reset of an environment sourced from a pre-switch copy environment: refused to a copier without the rights', () => {
  const w = world({ gl: 'per_person' });
  try {
    must(run(w.holder(w.deps), 'studio', 'env_create', { workspaceId: w.a, name: 'cp', policy: 'copy', source: 'main', sanitize: 'pseudonymize', tierRank: 50, confirmed: true, idempotencyKey: key('cp') }), 'cp while per_person');
    must(run(w.holder(w.deps), 'studio', 'env_create', { workspaceId: w.a, name: 'cp2', policy: 'copy', source: 'cp', sanitize: 'pseudonymize', tierRank: 30, confirmed: true, idempotencyKey: key('cp2') }), 'cp2 from cp while per_person');
    w.owner();
    must(w.as(w.b)('settings_set', { key: 'payroll.gl_detail', value: 'summary', idempotencyKey: key('gl') }), 'main B switches to summary');
    w.revoke();
    const r = run(w.holder(w.deps), 'studio', 'env_reset', { workspaceId: w.a, name: 'cp2', confirmed: true, idempotencyKey: key('reset') });
    assert.equal(r.ok, false, `env_reset re-copied B from cp: ${JSON.stringify(r).slice(0, 300)}`);
    assert.equal(r.error, 'permission_denied');
    assert.deepEqual(r.missingRights, RIGHTS);
    assert.equal(r.clause, 'env_reset');
  } finally {
    w.done();
  }
});

/**
 * P4 (switch back, not forever): B on summary, `cp` made by the owner; then main B switches BACK to per_person. A
 * copier without the rights copies from main as today; from `cp` she is refused by cp's OWN stored summary (that copy's
 * promise); `env_reset cp` (source main, now per_person) passes and lifts it, after which `cp -> dst` passes.
 */
test('P4 switched back to per_person: main copies as today, the old summary copy env guards itself until reset, then passes', () => {
  const w = world({ gl: 'summary' });
  try {
    w.owner();
    must(run(w.holder(w.deps), 'studio', 'env_create', { workspaceId: w.a, name: 'cp', policy: 'copy', source: 'main', sanitize: 'pseudonymize', tierRank: 50, confirmed: true, idempotencyKey: key('cp') }), 'cp by the owner under summary');
    must(run(w.holder(w.deps), 'studio', 'env_create', { workspaceId: w.a, name: 'dst', policy: 'synthetic', seed: 'minimal', tierRank: 40, confirmed: true, idempotencyKey: key('dst') }), 'dst');
    must(w.as(w.b)('settings_set', { key: 'payroll.gl_detail', value: 'per_person', idempotencyKey: key('gl') }), 'main B switches back');
    w.revoke();
    must(run(w.holder(w.deps), 'studio', 'env_copy', { workspaceId: w.a, source: 'main', target: 'dst', sanitize: 'pseudonymize', confirmed: true, idempotencyKey: key('m') }), 'main -> dst as today');
    const stale = run(w.holder(w.deps), 'studio', 'env_copy', { workspaceId: w.a, source: 'cp', target: 'dst', sanitize: 'pseudonymize', confirmed: true, idempotencyKey: key('c1') });
    assert.equal(stale.error, 'permission_denied', `cp carries its own summary: ${JSON.stringify(stale).slice(0, 300)}`);
    must(run(w.holder(w.deps), 'studio', 'env_reset', { workspaceId: w.a, name: 'cp', confirmed: true, idempotencyKey: key('reset') }), 'env_reset cp from per_person main');
    must(run(w.holder(w.deps), 'studio', 'env_copy', { workspaceId: w.a, source: 'cp', target: 'dst', sanitize: 'pseudonymize', confirmed: true, idempotencyKey: key('c2') }), 'cp -> dst after the reset');
  } finally {
    w.done();
  }
});
