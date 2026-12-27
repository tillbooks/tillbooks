/**
 * Critic V2 probes (non-author, 18.12.2026) for the fix round e9d668210..9e66e09a1 on claude/build-verwaltung-1712.
 *
 * P1/P2 pin a gap: env_reset of a copy-policy environment re-copies EVERY book of its source environment, but the
 * api layer runs no clause 5 judge for it (copyRefusal is wired to env_copy and env_create policy=copy only). So a
 * person who owns one book and only manages the other, refused an instance env_copy, gets the same copy through
 * env_reset; and the agent seat under access.agent_setup = person_only, refused env_copy, still copies through it.
 * P3 checks that a role the agent defines under as_today cannot be handed out past the grant ceiling by a manager.
 * P4 checks that a tampered backup bundle cannot write access rows into ANOTHER book through the opened gates.
 *
 * Synthetic by construction: invented books in per-test temp directories (muster.example addresses).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';

import { getAction } from '../../dist/api/registry.js';
import { resolveServedActor } from '../../dist/api/session.js';
import { CAPABILITY_IDS } from '../../dist/core/access/capabilities.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { freshDeps, mintWorkspace, AT } from '../api/support.mjs';
import { fixtureDb } from '../support/access-fixture.mjs';

let keys = 0;
const key = (p) => `v2-${p}-${++keys}`;
const run = (deps, actor, verb, input) => getAction(verb).run({ ...deps, actor }, input);
function must(r, what) {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r)}`);
  return r;
}
const served = (deps, email) => {
  const id = resolveServedActor(deps.store, email);
  return { ...deps, actor: id.actor, subject: id.subject, identitySource: id.identitySource };
};

function landscape() {
  const dir = mkdtempSync(join(tmpdir(), 'till-v2-env-'));
  const mainDb = join(dir, 'main', 'till.db');
  mkdirSync(join(dir, 'main'), { recursive: true });
  const prevDb = process.env.TILL_DB_PATH;
  process.env.TILL_DB_PATH = mainDb;
  const store = new SqliteStore({ location: mainDb, clock: fixedClock(AT) });
  const deps = { store, clock: fixedClock(AT), ids: sequenceIdGen(), actor: 'studio', supportDir: join(dir, 'support'), backupDir: join(dir, 'backups'), embedder: /** @type {true} */ (true) }; // clause 5 re-cut 10.2: the harness declares itself
  const a = mintWorkspace(deps, 'Muster Treuhand AG', 'ws-a').workspaceId;
  const b = mintWorkspace(deps, 'Beispiel GmbH', 'ws-b').workspaceId;
  const envDb = (name) => join(deps.supportDir, 'environments', name, 'till.db');
  const done = () => {
    store.close();
    if (prevDb === undefined) delete process.env.TILL_DB_PATH;
    else process.env.TILL_DB_PATH = prevDb;
    rmSync(dir, { recursive: true, force: true });
  };
  return { deps, a, b, envDb, done };
}
const holds = (path, name) => {
  const db = new Database(path, { readonly: true });
  try {
    return db.prepare('SELECT COUNT(*) AS n FROM workspace WHERE name = ?').get(name).n > 0;
  } finally {
    db.close();
  }
};
const wipeBook = (path, name) => {
  // Drop the copied book from the target so the reset has to bring it back (a raw delete of a throwaway target).
  const db = new Database(path);
  try {
    db.pragma('foreign_keys = OFF');
    const ws = db.prepare('SELECT id FROM workspace WHERE name = ?').get(name);
    if (ws !== undefined) db.prepare('UPDATE workspace SET name = ? WHERE id = ?').run('gelöscht', ws.id);
  } finally {
    db.close();
  }
};

/** Provision both books; in B the studio person is then only a manager who may manage the landscape. */
function demoteInB(w) {
  for (const ws of [w.a, w.b]) must(run(w.deps, 'studio', 'invite_member', { workspaceId: ws, email: `k.${ws}@muster.example`, role: 'viewer', idempotencyKey: key('p') }), 'provision');
  const mgr = must(
    run(w.deps, 'studio', 'define_role', { workspaceId: w.b, name: 'Leitung', capabilities: ['landscape.manage', 'landscape.read', 'manage_members', 'read_members'], idempotencyKey: key('mgr') }),
    'role',
  );
  const studioUser = w.deps.store.db.prepare("SELECT id FROM user WHERE actor_id = 'studio'").get().id;
  fixtureDb(w.deps.store).prepare('UPDATE workspace_member SET role = ? WHERE workspace_id = ? AND user_id = ?').run(mgr.roleId, w.b, studioUser);
}

test('P1 (clause 5 via env_reset): a person refused an instance env_copy (owns A, only manages B) must not re-copy B through env_reset', () => {
  const w = landscape();
  try {
    // The copy environment is made while both books are still the file holder's (today's case: allowed).
    must(run(w.deps, 'studio', 'env_create', { workspaceId: w.a, name: 'cp', policy: 'copy', source: 'main', sanitize: 'raw', tierRank: 50, confirmed: true, idempotencyKey: key('cp') }), 'create copy env');
    assert.equal(holds(w.envDb('cp'), 'Beispiel GmbH'), true);
    demoteInB(w);
    // Control: the fixed env_copy refuses her whole, naming B.
    must(run(w.deps, 'studio', 'env_create', { workspaceId: w.a, name: 'dst', policy: 'synthetic', seed: 'minimal', tierRank: 40, confirmed: true, idempotencyKey: key('dst') }), 'dst');
    const copy = run(w.deps, 'studio', 'env_copy', { workspaceId: w.a, source: 'main', target: 'dst', sanitize: 'raw', confirmed: true, idempotencyKey: key('c') });
    assert.equal(copy.error, 'owner_only', JSON.stringify(copy));
    // The probe: B is removed from the copy env, then env_reset re-copies the source instance.
    wipeBook(w.envDb('cp'), 'Beispiel GmbH');
    const reset = run(w.deps, 'studio', 'env_reset', { workspaceId: w.a, name: 'cp', confirmed: true, idempotencyKey: key('reset') });
    assert.equal(reset.ok, false, `env_reset re-copied a book whose owner she is not: ${JSON.stringify(reset).slice(0, 300)}`);
    assert.equal(holds(w.envDb('cp'), 'Beispiel GmbH'), false, 'B was copied again');
  } finally {
    w.done();
  }
});

test('P2 (access.agent_setup person_only via env_reset): the agent seat refused env_copy must not copy through env_reset', () => {
  const w = landscape();
  try {
    for (const ws of [w.a, w.b]) {
      must(run(w.deps, 'studio', 'settings_set', { workspaceId: ws, key: 'environments.masked_copies', value: 'on', idempotencyKey: key('mc') }), 'masked on');
    }
    must(
      run(w.deps, 'studio', 'env_create', { workspaceId: w.a, name: 'cp', policy: 'copy', source: 'main', sanitize: 'pseudonymize', tierRank: 50, confirmed: true, idempotencyKey: key('cp') }),
      'create masked copy env',
    );
    for (const ws of [w.a, w.b]) must(run(w.deps, 'studio', 'invite_member', { workspaceId: ws, email: `k.${ws}@muster.example`, role: 'viewer', idempotencyKey: key('p') }), 'provision');
    for (const ws of [w.a, w.b]) must(run(w.deps, 'studio', 'settings_set', { workspaceId: ws, key: 'access.agent_setup', value: 'person_only', idempotencyKey: key('ps') }), 'person_only');
    must(run(w.deps, 'studio', 'env_create', { workspaceId: w.a, name: 'dst', policy: 'synthetic', seed: 'minimal', tierRank: 40, confirmed: true, idempotencyKey: key('dst') }), 'dst');
    const copy = run(w.deps, 'agent', 'env_copy', { workspaceId: w.a, source: 'main', target: 'dst', sanitize: 'pseudonymize', confirmed: true, idempotencyKey: key('c') });
    assert.equal(copy.ok, false, `control: the agent's env_copy under person_only is refused: ${JSON.stringify(copy)}`);
    wipeBook(w.envDb('cp'), 'Beispiel GmbH');
    const reset = run(w.deps, 'agent', 'env_reset', { workspaceId: w.a, name: 'cp', confirmed: true, idempotencyKey: key('reset') });
    assert.equal(reset.ok, false, `the agent re-copied the books under person_only: ${JSON.stringify(reset).slice(0, 300)}`);
  } finally {
    w.done();
  }
});

test('P3 (agent-defined role): a wide role the agent defines under as_today cannot be handed out past the grant ceiling', () => {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps, 'Muster AG');
  const mgr = must(run(deps, 'studio', 'define_role', { workspaceId, name: 'Manager', capabilities: ['manage_members', 'read_members'], idempotencyKey: key('r') }), 'mgr');
  const inv = must(run(deps, 'studio', 'invite_member', { workspaceId, email: 'm@muster.example', role: mgr.roleId, idempotencyKey: key('i') }), 'invite m');
  must(getAction('accept_invite').run(served(deps, 'm@muster.example'), { token: inv.token }), 'accept m');
  const inv2 = must(run(deps, 'studio', 'invite_member', { workspaceId, email: 'v@muster.example', role: 'viewer', idempotencyKey: key('i') }), 'invite v');
  must(getAction('accept_invite').run(served(deps, 'v@muster.example'), { token: inv2.token }), 'accept v');
  must(run(deps, 'studio', 'settings_set', { workspaceId, key: 'access.grant_ceiling', value: 'own_rights', idempotencyKey: key('gc') }), 'ceiling');
  const all = [...CAPABILITY_IDS];
  const wide = run(deps, 'agent', 'define_role', { workspaceId, name: 'Alles', capabilities: all, idempotencyKey: key('wide') });
  assert.equal(wide.ok, true, `as_today lets the agent define a role: ${JSON.stringify(wide)}`);
  assert.notEqual(wide.drafted, true);
  const m = served(deps, 'm@muster.example');
  const assign = getAction('set_role').run(m, { workspaceId, memberId: inv2.memberId, role: wide.roleId });
  assert.equal(assign.ok, false, `a manager handed out the agent's wide role: ${JSON.stringify(assign)}`);
  const row = deps.store.db.prepare('SELECT set_by_was_owner FROM role_owner_bound WHERE workspace_id = ? AND role_id = ?').get(workspaceId, wide.roleId);
  assert.equal(row, undefined, 'the agent wrote no owner bound for its role');
});

test('P4 (tampered bundle): a backup whose snapshot carries access rows of ANOTHER book writes nothing into that book', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-v2-bk-'));
  try {
    const deps = { ...freshDeps(), backupDir: join(dir, 'b') };
    const a = mintWorkspace(deps, 'Muster AG').workspaceId;
    const b = mintWorkspace(deps, 'Opfer GmbH').workspaceId;
    const bk = must(run(deps, 'studio', 'create_backup', { workspaceId: a, idempotencyKey: key('bk') }), 'backup');
    const snap = new Database(join(bk.artifactRef, 'data.sqlite'));
    try {
      snap.pragma('foreign_keys = OFF');
      const triggers = snap.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all();
      for (const t of triggers) snap.prepare(`DROP TRIGGER IF EXISTS "${t.name}"`).run();
      snap.prepare('INSERT INTO role_owner_bound (workspace_id, role_id, caps, blocks, set_by, set_by_was_owner, at) VALUES (?, ?, ?, ?, ?, 1, ?)').run(b, 'bookkeeper', '[]', '[]', 'studio', AT);
    } finally {
      snap.close();
    }
    const beforeB = deps.store.db.prepare('SELECT (SELECT COUNT(*) FROM role_owner_bound WHERE workspace_id = ?) AS ob, (SELECT COUNT(*) FROM role_def WHERE workspace_id = ?) AS rd').get(b, b);
    const rs = run(deps, 'studio', 'restore_backup', { source: bk.artifactRef, newWorkspaceName: 'Kopie AG', confirmed: true });
    const afterB = deps.store.db.prepare('SELECT (SELECT COUNT(*) FROM role_owner_bound WHERE workspace_id = ?) AS ob, (SELECT COUNT(*) FROM role_def WHERE workspace_id = ?) AS rd').get(b, b);
    assert.deepEqual(afterB, beforeB, `the restore (${rs.ok ? 'ran' : rs.error}) wrote access rows into another book`);
    console.log(`P4 restore outcome: ${rs.ok ? "ran" : rs.error}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
