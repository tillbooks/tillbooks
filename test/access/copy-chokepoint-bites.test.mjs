/**
 * Clause 5 at the copier (critic V2, 18.12.2026): a person may copy a book's data into another environment only if they
 * are an owner of every book carried. The judge runs inside the copier for every book it carries (`judgeCopiedBook`,
 * asked by the plan gate `copyLevelRefusal` and by the snapshot loader `loadIntoNewWorkspaceGated`), so every copy path
 * answers alike: env_reset of a copy environment, env_copy, env_create policy=copy, and a masked copy.
 *
 * Each bite is refused in two cases, and each refusal carries the `clause` the copier stamps (the verb-level fail-fast
 * judges only the session's book and stamps none), so a bite passes only when the copier itself refused:
 *  - a person who owns book A and only manages book B, the session sitting in A;
 *  - the agent seat with access.agent_setup = person_only in B (A stays as_today, so the session's book lets it on).
 * Commenting out the judge call in `judgeCopiedBook` turns every bite red (proven by hand, 18.12.2026).
 *
 * The last test drives the engine directly with a judge that lets the plan through and refuses the load: the loader
 * refuses on its own, so the per-book judge at the load is a gate of its own, not an echo of the plan.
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
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen, systemIdGen } from '../../dist/core/ids.js';
import { createWorkspace } from '../../dist/core/setup/workspace.js';
import { envCreate, envReset } from '../../dist/core/landscape/index.js';
import { mintWorkspace, AT } from '../api/support.mjs';
import { fixtureDb } from '../support/access-fixture.mjs';

let keys = 0;
const key = (p) => `ccb-${p}-${++keys}`;
const run = (deps, actor, verb, input) => getAction(verb).run({ ...deps, actor }, input);
function must(r, what) {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r)}`);
  return r;
}

function landscape() {
  const dir = mkdtempSync(join(tmpdir(), 'till-ccb-env-'));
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

/** The workspace names in an environment's ledger (empty when it has none). */
function names(path) {
  if (!existsSync(path)) return [];
  const db = new Database(path, { readonly: true });
  try {
    return db.prepare('SELECT name FROM workspace ORDER BY name').all().map((r) => r.name);
  } finally {
    db.close();
  }
}

/** Rename the copied B in a throwaway target, so a reset that ran would show by bringing it back. */
function wipeBook(path, name) {
  const db = new Database(path);
  try {
    db.pragma('foreign_keys = OFF');
    const ws = db.prepare('SELECT id FROM workspace WHERE name = ?').get(name);
    if (ws !== undefined) db.prepare('UPDATE workspace SET name = ? WHERE id = ?').run('gelöscht', ws.id);
  } finally {
    db.close();
  }
}

function maskedOn(w) {
  for (const ws of [w.a, w.b]) must(run(w.deps, 'studio', 'settings_set', { workspaceId: ws, key: 'environments.masked_copies', value: 'on', idempotencyKey: key('mc') }), 'masked on');
}

function provision(w) {
  for (const ws of [w.a, w.b]) must(run(w.deps, 'studio', 'invite_member', { workspaceId: ws, email: `k.${ws}@muster.example`, role: 'viewer', idempotencyKey: key('p') }), 'provision');
}

/** Case 1: in B the studio person is then only a manager who may manage the landscape; she still owns A. */
function demoteInB(w) {
  const mgr = must(
    run(w.deps, 'studio', 'define_role', { workspaceId: w.b, name: 'Leitung', capabilities: ['landscape.manage', 'landscape.read', 'manage_members', 'read_members'], idempotencyKey: key('mgr') }),
    'role',
  );
  const studioUser = w.deps.store.db.prepare("SELECT id FROM user WHERE actor_id = 'studio'").get().id;
  fixtureDb(w.deps.store).prepare('UPDATE workspace_member SET role = ? WHERE workspace_id = ? AND user_id = ?').run(mgr.roleId, w.b, studioUser);
}

/** Case 2: the agent seat may not act on B's access (person_only), A stays as_today. */
function agentPersonOnlyInB(w) {
  must(run(w.deps, 'studio', 'settings_set', { workspaceId: w.b, key: 'access.agent_setup', value: 'person_only', idempotencyKey: key('ps') }), 'person_only');
}

/** The copier refused, naming B (case 1) or the agent setting (case 2), and the clause it stands for. */
function copierRefused(r, w, clause, kase) {
  assert.equal(r.ok, false, JSON.stringify(r).slice(0, 400));
  assert.equal(r.clause, clause, `the copier stamps the clause: ${JSON.stringify(r).slice(0, 400)}`);
  if (kase === 'owner') {
    assert.equal(r.error, 'owner_only', JSON.stringify(r));
    assert.equal(r.source, w.b, 'the refusal names the book she only manages');
  } else {
    assert.equal(r.error, 'person_only', JSON.stringify(r));
    assert.equal(r.why, 'agent_setup', JSON.stringify(r));
  }
}

const CASES = [
  { kase: 'owner', actor: 'studio', level: 'raw', masked: 'pseudonymize', setup: (w) => demoteInB(w) },
  { kase: 'agent', actor: 'agent', level: 'pseudonymize', masked: 'structure_synthetic', setup: (w) => agentPersonOnlyInB(w) },
];

for (const c of CASES) {
  test(`bite reset (${c.kase}): env_reset of a copy environment does not re-copy B`, () => {
    const w = landscape();
    try {
      maskedOn(w);
      // The copy environment is made while both books are the file holder's (allowed).
      must(run(w.deps, 'studio', 'env_create', { workspaceId: w.a, name: 'cp', policy: 'copy', source: 'main', sanitize: c.level, tierRank: 50, confirmed: true, idempotencyKey: key('cp') }), 'create copy env');
      provision(w);
      c.setup(w);
      if (c.level === 'raw') wipeBook(w.envDb('cp'), 'Beispiel GmbH');
      const before = names(w.envDb('cp'));
      for (const confirmed of [false, true]) {
        const r = run(w.deps, c.actor, 'env_reset', { workspaceId: w.a, name: 'cp', confirmed, idempotencyKey: key('reset') });
        copierRefused(r, w, 'env_reset', c.kase);
      }
      assert.deepEqual(names(w.envDb('cp')), before, 'the copy environment holds what it held');
    } finally {
      w.done();
    }
  });

  test(`bite copy (${c.kase}): an instance env_copy does not carry B`, () => {
    const w = landscape();
    try {
      maskedOn(w);
      must(run(w.deps, 'studio', 'env_create', { workspaceId: w.a, name: 'dst', policy: 'synthetic', seed: 'minimal', tierRank: 40, confirmed: true, idempotencyKey: key('dst') }), 'dst');
      provision(w);
      c.setup(w);
      const before = names(w.envDb('dst'));
      for (const confirmed of [false, true]) {
        const r = run(w.deps, c.actor, 'env_copy', { workspaceId: w.a, source: 'main', target: 'dst', sanitize: c.level, confirmed, idempotencyKey: key('c') });
        copierRefused(r, w, 'env_copy', c.kase);
      }
      assert.deepEqual(names(w.envDb('dst')), before, 'nothing was copied');
    } finally {
      w.done();
    }
  });

  test(`bite create policy=copy (${c.kase}): a new copy environment is not made from B`, () => {
    const w = landscape();
    try {
      maskedOn(w);
      provision(w);
      c.setup(w);
      for (const confirmed of [false, true]) {
        const r = run(w.deps, c.actor, 'env_create', { workspaceId: w.a, name: 'neu', policy: 'copy', source: 'main', sanitize: c.level, tierRank: 50, confirmed, idempotencyKey: key('neu') });
        copierRefused(r, w, 'env_create_copy', c.kase);
      }
      assert.equal(existsSync(w.envDb('neu')), false, 'no data root was written');
    } finally {
      w.done();
    }
  });

  test(`bite masked copy (${c.kase}): a masked env_copy (${c.masked}) does not carry B`, () => {
    const w = landscape();
    try {
      maskedOn(w);
      must(run(w.deps, 'studio', 'env_create', { workspaceId: w.a, name: 'dst', policy: 'synthetic', seed: 'minimal', tierRank: 40, confirmed: true, idempotencyKey: key('dst') }), 'dst');
      provision(w);
      c.setup(w);
      const before = names(w.envDb('dst'));
      for (const confirmed of [false, true]) {
        const r = run(w.deps, c.actor, 'env_copy', { workspaceId: w.a, source: 'main', target: 'dst', sanitize: c.masked, confirmed, idempotencyKey: key('m') });
        copierRefused(r, w, 'env_copy', c.kase);
      }
      assert.deepEqual(names(w.envDb('dst')), before, 'nothing was copied');
    } finally {
      w.done();
    }
  });
}

test('the load judges each carried book on its own: a judge that passes the plan and refuses the load stops the reset', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-ccb-load-'));
  try {
    const mainDb = join(dir, 'main', 'till.db');
    mkdirSync(join(dir, 'main'), { recursive: true });
    const main = new SqliteStore({ location: mainDb });
    const deps0 = { store: main, clock: fixedClock(AT), ids: systemIdGen, actor: 'owner' };
    const a = createWorkspace(deps0, { name: 'Quelle AG' });
    const b = createWorkspace(deps0, { name: 'Zweite GmbH' });
    assert.equal(a.ok && b.ok, true);
    main.close();
    const asks = [];
    let refuseLoad = false;
    const deps = {
      supportDir: dir,
      environmentsRoot: join(dir, 'environments'),
      mainDbPath: mainDb,
      actor: 'owner',
      now: () => AT,
      seeders: {},
      ids: systemIdGen,
      clock: fixedClock(AT),
      copyJudge: (ask) => {
        asks.push(ask);
        return refuseLoad && ask.phase === 'load' ? { ok: false, error: 'owner_only', source: ask.sourceWorkspaceId } : null;
      },
    };
    const created = envCreate(deps, { name: 'cp', policy: 'copy', source: 'main', sanitize: 'raw', tierRank: 50, confirmed: true });
    assert.equal(created.ok, true, JSON.stringify(created));
    const loads = asks.filter((x) => x.phase === 'load').map((x) => x.sourceWorkspaceId).sort();
    assert.deepEqual(loads, [a.workspaceId, b.workspaceId].sort(), 'the load asked the judge once per carried book');
    assert.ok(asks.every((x) => x.clause === 'env_create_copy'));
    const before = names(join(dir, 'environments', 'cp', 'till.db'));
    asks.length = 0;
    refuseLoad = true;
    const reset = envReset(deps, { name: 'cp', confirmed: true });
    assert.equal(reset.ok, false, JSON.stringify(reset));
    assert.equal(reset.error, 'owner_only');
    assert.equal(reset.clause, 'env_reset');
    assert.ok(asks.some((x) => x.phase === 'plan') && asks.some((x) => x.phase === 'load'), 'the plan passed, the load refused');
    assert.deepEqual(names(join(dir, 'environments', 'cp', 'till.db')), before, 'the environment holds what it held');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
