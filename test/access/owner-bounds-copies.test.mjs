/**
 * Every path that copies or rewrites a book under the two access gates, with BOTH kinds of owner bound set (critic V,
 * 18.12.2026, class 1). Before the fix `role_owner_bound` was copied by the backup snapshot with only the access gate
 * open, so an owner who narrowed a role could no longer back up her book (`owner_bound_gate_closed`), and every path
 * built on the snapshot (restore, import onto another install, env_copy, env_reset of a copy environment) failed with
 * it.
 *
 * The model: `role_owner_bound` travels with the `role_def` rows it fences (a role keeps its id through a restore), so
 * a copied book's roles stay exactly as fenced as the source's. `member_owner_bound` is an identity table: no copy
 * seats a member, so no copy carries a person's bound. The Testmandant create mints an empty book (nothing carried);
 * its discard deletes both kinds of bound with the book.
 *
 * Also here: clause 5 judges EVERY book an env copy carries (security review, 18.12.2026), enumerated from the source
 * environment's own workspace rows, so an instance copy by a person who owns one book and only manages another is
 * refused whole.
 *
 * Synthetic by construction: invented books in per-test temp directories (muster.example addresses).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';

import { getAction } from '../../dist/api/registry.js';
import { resolveServedActor } from '../../dist/api/session.js';
import { BUILTIN_ROLE_DEFAULTS } from '../../dist/core/access/capabilities.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen, systemIdGen } from '../../dist/core/ids.js';
import { freshDeps, mintWorkspace, AT } from '../api/support.mjs';
import { fixtureDb } from '../support/access-fixture.mjs';

let keys = 0;
const key = (p) => `${p}-${++keys}`;
function must(r, what) {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r)}`);
  return r;
}
const run = (deps, actor, verb, input) => getAction(verb).run({ ...deps, actor }, input);

/** Bound the book both ways as its owner (the Studio seat): a member's last day and a narrowed built-in role. */
function bound(deps, workspaceId) {
  const inv = must(run(deps, 'studio', 'invite_member', { workspaceId, email: `m.${workspaceId}@muster.example`, role: 'viewer', idempotencyKey: key('inv') }), 'invite');
  const id = resolveServedActor(deps.store, `m.${workspaceId}@muster.example`);
  must(getAction('accept_invite').run({ ...deps, actor: id.actor, subject: id.subject, identitySource: id.identitySource }, { token: inv.token }), 'accept');
  must(run(deps, 'studio', 'set_member_expiry', { workspaceId, memberId: inv.memberId, expiresOn: '2999-12-31' }), 'expiry');
  const narrowed = [...BUILTIN_ROLE_DEFAULTS.get('bookkeeper')].filter((c) => c !== 'post');
  must(run(deps, 'studio', 'define_role', { workspaceId, roleId: 'bookkeeper', capabilities: narrowed, idempotencyKey: key('narrow') }), 'narrow');
  const db = deps.store.db;
  assert.ok(db.prepare('SELECT COUNT(*) AS n FROM member_owner_bound WHERE workspace_id = ?').get(workspaceId).n > 0, 'precondition: a person bound');
  assert.ok(db.prepare('SELECT COUNT(*) AS n FROM role_owner_bound WHERE workspace_id = ?').get(workspaceId).n > 0, 'precondition: a role bound');
}

const roleBounds = (db, workspaceId) =>
  db.prepare('SELECT role_id, caps, blocks, set_by, set_by_was_owner FROM role_owner_bound WHERE workspace_id = ? ORDER BY role_id').all(workspaceId);
const personBounds = (db, workspaceId) => db.prepare('SELECT COUNT(*) AS n FROM member_owner_bound WHERE workspace_id = ?').get(workspaceId).n;

test('backup and restore beside the source: the role bound is carried exactly, no person bound, chain verified', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-obc-'));
  try {
    const deps = { ...freshDeps(), backupDir: join(dir, 'b') };
    const { workspaceId } = mintWorkspace(deps, 'Muster AG');
    bound(deps, workspaceId);
    const bk = must(run(deps, 'studio', 'create_backup', { workspaceId, idempotencyKey: key('bk') }), 'backup');
    const rs = must(run(deps, 'studio', 'restore_backup', { source: bk.artifactRef, newWorkspaceName: 'Kopie AG', confirmed: true }), 'restore');
    assert.equal(rs.auditChain.verified, true, JSON.stringify(rs.auditChain));
    assert.deepEqual(roleBounds(deps.store.db, rs.workspaceId), roleBounds(deps.store.db, workspaceId));
    assert.equal(personBounds(deps.store.db, rs.workspaceId), 0, 'a restore seats no member, so it carries no person bound');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('import onto another install (a restore into an empty book file): the role bound is carried exactly', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-obc-'));
  const other = new SqliteStore({ location: join(dir, 'other.sqlite'), clock: fixedClock(AT) });
  try {
    const deps = { ...freshDeps(), backupDir: join(dir, 'b') };
    const { workspaceId } = mintWorkspace(deps, 'Muster AG');
    bound(deps, workspaceId);
    const bk = must(run(deps, 'studio', 'create_backup', { workspaceId, idempotencyKey: key('bk') }), 'backup');
    const target = { store: other, clock: fixedClock(AT), ids: systemIdGen, backupDir: deps.backupDir, embedder: /** @type {true} */ (true) }; // clause 5 re-cut 10.2
    const rs = must(run(target, 'studio', 'restore_backup', { source: bk.artifactRef, newWorkspaceName: 'Import AG', confirmed: true }), 'import');
    assert.deepEqual(roleBounds(other.db, rs.workspaceId), roleBounds(deps.store.db, workspaceId));
    assert.equal(personBounds(other.db, rs.workspaceId), 0);
  } finally {
    other.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Testmandant: created from a bounded book, bounded itself, then discarded: both kinds of bound go with it', () => {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps, 'Quelle GmbH');
  bound(deps, workspaceId);
  const call = (verb, input) => run(deps, 'studio', verb, { workspaceId, ...input });
  const planId = must(call('migration_create_plan', { sourceSystem: 'csv', cutoverDate: '2020-01-01', localePack: 'ch', idempotencyKey: key('plan') }), 'plan').planId;
  const t = must(call('migration_create_testmandant', { planId, idempotencyKey: key('t') }), 'create');
  assert.equal(roleBounds(deps.store.db, t.workspaceId).length, 0, 'a Testmandant is a fresh book: nothing is carried');
  bound(deps, t.workspaceId);
  must(call('discard_testmandant', { planId, confirmed: true, idempotencyKey: key('dis') }), 'discard');
  assert.equal(roleBounds(deps.store.db, t.workspaceId).length, 0);
  assert.equal(personBounds(deps.store.db, t.workspaceId), 0);
  assert.ok(roleBounds(deps.store.db, workspaceId).length > 0, 'the source keeps its own bounds');
});

/** `main` is a file-backed ledger at TILL_DB_PATH with two books; `dst` a synthetic target environment. */
function landscape() {
  const dir = mkdtempSync(join(tmpdir(), 'till-obc-env-'));
  const mainDb = join(dir, 'main', 'till.db');
  mkdirSync(join(dir, 'main'), { recursive: true });
  const prevDb = process.env.TILL_DB_PATH;
  process.env.TILL_DB_PATH = mainDb;
  const store = new SqliteStore({ location: mainDb, clock: fixedClock(AT) });
  const deps = { store, clock: fixedClock(AT), ids: sequenceIdGen(), actor: 'studio', supportDir: join(dir, 'support'), backupDir: join(dir, 'backups'), embedder: /** @type {true} */ (true) }; // clause 5 re-cut 10.2: the harness declares itself
  const a = mintWorkspace(deps, 'Muster Treuhand AG', 'ws-a').workspaceId;
  const b = mintWorkspace(deps, 'Beispiel GmbH', 'ws-b').workspaceId;
  must(run(deps, 'studio', 'env_create', { workspaceId: a, name: 'dst', policy: 'synthetic', seed: 'minimal', tierRank: 40, confirmed: true, idempotencyKey: key('dst') }), 'dst');
  const envDb = (name) => join(deps.supportDir, 'environments', name, 'till.db');
  const done = () => {
    store.close();
    if (prevDb === undefined) delete process.env.TILL_DB_PATH;
    else process.env.TILL_DB_PATH = prevDb;
    rmSync(dir, { recursive: true, force: true });
  };
  return { deps, a, b, envDb, done };
}

/** The role bounds of the copy of book `name` in an environment's ledger (workspace ids are re-minted). */
function copiedRoleBounds(path, name) {
  const db = new Database(path, { readonly: true });
  try {
    const ws = db.prepare('SELECT id FROM workspace WHERE name = ?').get(name);
    assert.ok(ws !== undefined, `the copy holds ${name}`);
    return { role: roleBounds(db, ws.id), person: personBounds(db, ws.id) };
  } finally {
    db.close();
  }
}

for (const scope of ['instance', 'mandate']) {
  test(`env_copy (${scope}) of books with both kinds of bound: the copy runs and carries the role bound exactly`, () => {
    const w = landscape();
    try {
      bound(w.deps, w.a);
      bound(w.deps, w.b);
      const r = run(w.deps, 'studio', 'env_copy', {
        workspaceId: w.a,
        source: 'main',
        target: 'dst',
        sanitize: 'raw',
        ...(scope === 'mandate' ? { scope: `mandate:${w.a}` } : {}),
        confirmed: true,
        idempotencyKey: key('copy'),
      });
      must(r, 'env_copy');
      const copied = copiedRoleBounds(w.envDb('dst'), 'Muster Treuhand AG');
      assert.deepEqual(copied.role, roleBounds(w.deps.store.db, w.a));
      assert.equal(copied.person, 0);
    } finally {
      w.done();
    }
  });
}

test('env_reset of a copy environment re-copies books with both kinds of bound: the role bound is carried, never dropped', () => {
  const w = landscape();
  try {
    bound(w.deps, w.a);
    must(run(w.deps, 'studio', 'env_create', { workspaceId: w.a, name: 'cp', policy: 'copy', source: 'main', sanitize: 'raw', tierRank: 50, confirmed: true, idempotencyKey: key('cp') }), 'create copy env');
    assert.deepEqual(copiedRoleBounds(w.envDb('cp'), 'Muster Treuhand AG').role, roleBounds(w.deps.store.db, w.a));
    // The owner narrows a second role at the source; the reset carries the new bound, and the old one is not lost.
    const narrowed = [...BUILTIN_ROLE_DEFAULTS.get('treuhaender')].slice(1);
    must(run(w.deps, 'studio', 'define_role', { workspaceId: w.a, roleId: 'treuhaender', capabilities: narrowed, idempotencyKey: key('n2') }), 'narrow 2');
    assert.equal(roleBounds(w.deps.store.db, w.a).length, 2, 'two roles bound at the source');
    must(run(w.deps, 'studio', 'env_reset', { workspaceId: w.a, name: 'cp', confirmed: true, idempotencyKey: key('reset') }), 'env_reset');
    const after = copiedRoleBounds(w.envDb('cp'), 'Muster Treuhand AG');
    assert.deepEqual(after.role, roleBounds(w.deps.store.db, w.a));
    assert.equal(after.person, 0);
  } finally {
    w.done();
  }
});

test('security review: an instance env_copy is refused whole when the person owns one book and only manages the other', () => {
  const w = landscape();
  try {
    // Both books provisioned by the person; in B she is then only a manager (a role that may manage the landscape).
    for (const ws of [w.a, w.b]) must(run(w.deps, 'studio', 'invite_member', { workspaceId: ws, email: `k.${ws}@muster.example`, role: 'viewer', idempotencyKey: key('p') }), 'provision');
    const mgr = must(run(w.deps, 'studio', 'define_role', { workspaceId: w.b, name: 'Leitung', capabilities: ['landscape.manage', 'landscape.read', 'manage_members', 'read_members'], idempotencyKey: key('mgr') }), 'role');
    const studioUser = w.deps.store.db.prepare("SELECT id FROM user WHERE actor_id = 'studio'").get().id;
    fixtureDb(w.deps.store).prepare('UPDATE workspace_member SET role = ? WHERE workspace_id = ? AND user_id = ?').run(mgr.roleId, w.b, studioUser);
    const before = existsSync(w.envDb('dst')) ? new Database(w.envDb('dst'), { readonly: true }) : null;
    const countBefore = before?.prepare('SELECT COUNT(*) AS n FROM workspace').get().n ?? 0;
    before?.close();
    for (const confirmed of [false, true]) {
      const r = run(w.deps, 'studio', 'env_copy', { workspaceId: w.a, source: 'main', target: 'dst', sanitize: 'raw', confirmed, idempotencyKey: key('c') });
      assert.equal(r.ok, false, JSON.stringify(r));
      assert.equal(r.error, 'owner_only', JSON.stringify(r));
      assert.equal(r.source, w.b, 'the refusal names the book the session never judged');
    }
    const after = new Database(w.envDb('dst'), { readonly: true });
    assert.equal(after.prepare('SELECT COUNT(*) AS n FROM workspace').get().n, countBefore, 'nothing was copied');
    after.close();
    // A mandate copy of the book she owns still runs.
    must(run(w.deps, 'studio', 'env_copy', { workspaceId: w.a, source: 'main', target: 'dst', sanitize: 'raw', scope: `mandate:${w.a}`, confirmed: true, idempotencyKey: key('m') }), 'mandate copy of her own book');
  } finally {
    w.done();
  }
});
