/**
 * Critic V3 probes (18.12.2026, non-author) for the clause 5 judge inside the copier (`9e66e09a1..b63e7fc31`).
 *
 * Clause 5: a person may copy a book's data into another environment only as an owner of every book carried.
 * Each probe asserts the SECURE answer, so a red probe is a finding:
 *  - V3-P1: the copier's judge (`judgeCopiedBookInPlace`, `src/api/env-actions.ts`) reads the SESSION's database. A
 *    Studio served from a copy environment (its books re-minted) does not hold the source environment's book ids, so the
 *    judge answers "not on this install" for every book of `main` and lets the copy through.
 *  - V3-P2: `create_backup` of a book she only manages, then `restore_backup` of that bundle: refused in the book's own
 *    environment, and (the probe) in a copy environment of the same install.
 *  - V3-P3: TOCTOU across two calls: the plan passes, she is demoted, the confirmed call is refused by the copier.
 *  - V3-P4: the money path: an owner's env_create policy=copy, env_reset and restore of a book with posted entries keep
 *    the journal identical and the audit chain verified.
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
import { sequenceIdGen } from '../../dist/core/ids.js';
import { mintWorkspace, AT } from '../api/support.mjs';
import { fixtureDb } from '../support/access-fixture.mjs';

let keys = 0;
const key = (p) => `cv3-${p}-${++keys}`;
const run = (deps, actor, verb, input) => getAction(verb).run({ ...deps, actor }, input);
function must(r, what) {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r).slice(0, 600)}`);
  return r;
}

function landscape() {
  const dir = mkdtempSync(join(tmpdir(), 'till-cv3-env-'));
  const mainDb = join(dir, 'main', 'till.db');
  mkdirSync(join(dir, 'main'), { recursive: true });
  const prevDb = process.env.TILL_DB_PATH;
  process.env.TILL_DB_PATH = mainDb;
  const store = new SqliteStore({ location: mainDb, clock: fixedClock(AT) });
  const deps = { store, clock: fixedClock(AT), ids: sequenceIdGen(), actor: 'studio', supportDir: join(dir, 'support'), backupDir: join(dir, 'backups'), embedder: /** @type {true} */ (true) }; // clause 5 re-cut 10.2: the harness declares itself
  const a = mintWorkspace(deps, 'Muster Treuhand AG', 'ws-a');
  const b = mintWorkspace(deps, 'Beispiel GmbH', 'ws-b');
  const envDb = (name) => join(deps.supportDir, 'environments', name, 'till.db');
  const extra = [];
  const done = () => {
    for (const s of extra) s.close();
    store.close();
    if (prevDb === undefined) delete process.env.TILL_DB_PATH;
    else process.env.TILL_DB_PATH = prevDb;
    rmSync(dir, { recursive: true, force: true });
  };
  return { deps, a: a.workspaceId, b: b.workspaceId, accB: b.accId, envDb, extra, mainDb, done };
}

function names(path) {
  if (!existsSync(path)) return [];
  const db = new Database(path, { readonly: true });
  try {
    return db.prepare('SELECT name FROM workspace ORDER BY name').all().map((r) => r.name);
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

/** In B the studio person becomes a manager (landscape + export rights, no ownership); she still owns A. */
function demoteInB(w) {
  const mgr = must(
    run(w.deps, 'studio', 'define_role', {
      workspaceId: w.b,
      name: 'Leitung',
      capabilities: ['landscape.manage', 'landscape.read', 'manage_members', 'read_members', 'manage_data_export'],
      idempotencyKey: key('mgr'),
    }),
    'role',
  );
  const studioUser = w.deps.store.db.prepare("SELECT id FROM user WHERE actor_id = 'studio'").get().id;
  fixtureDb(w.deps.store).prepare('UPDATE workspace_member SET role = ? WHERE workspace_id = ? AND user_id = ?').run(mgr.roleId, w.b, studioUser);
}

/** A Studio served from environment `name` (TILL_DB_PATH pinned to its ledger, the same support dir). */
function servedFrom(w, name) {
  const store = new SqliteStore({ location: w.envDb(name), clock: fixedClock(AT) });
  w.extra.push(store);
  process.env.TILL_DB_PATH = w.envDb(name);
  const session = store.db.prepare('SELECT id FROM workspace ORDER BY name LIMIT 1').get().id;
  return { deps: { ...w.deps, store }, session };
}

function refusedAsOwnerOnly(r, what) {
  assert.equal(r.ok, false, `${what}: clause 5 let a manager copy B: ${JSON.stringify(r).slice(0, 500)}`);
  assert.equal(r.error, 'owner_only', `${what}: ${JSON.stringify(r).slice(0, 500)}`);
}

test('critic-v3 P1: from a Studio served by a copy environment, env_create policy=copy of main still refuses the book she only manages', () => {
  const w = landscape();
  try {
    maskedOn(w);
    must(run(w.deps, 'studio', 'env_create', { workspaceId: w.a, name: 'cp', policy: 'copy', source: 'main', sanitize: 'pseudonymize', tierRank: 50, confirmed: true, idempotencyKey: key('cp') }), 'create cp');
    provision(w);
    demoteInB(w);
    // Precondition: from main itself the copier refuses (the author's bites).
    refusedAsOwnerOnly(run(w.deps, 'studio', 'env_create', { workspaceId: w.a, name: 'cp2', policy: 'copy', source: 'main', sanitize: 'pseudonymize', tierRank: 60, confirmed: true, idempotencyKey: key('c2') }), 'from main');
    // The probe: the same request from a Studio whose ledger is the copy environment's.
    const s = servedFrom(w, 'cp');
    const r = run(s.deps, 'studio', 'env_create', { workspaceId: s.session, name: 'cp3', policy: 'copy', source: 'main', sanitize: 'pseudonymize', tierRank: 70, confirmed: true, idempotencyKey: key('c3') });
    refusedAsOwnerOnly(r, `served from cp (cp3 now holds ${JSON.stringify(names(w.envDb('cp3')))})`);
  } finally {
    w.done();
  }
});

test('critic-v3 P2: a manager backs up B and restores the bundle: refused in main and in a copy environment of the same install', () => {
  const w = landscape();
  try {
    maskedOn(w);
    must(run(w.deps, 'studio', 'env_create', { workspaceId: w.a, name: 'cp', policy: 'copy', source: 'main', sanitize: 'pseudonymize', tierRank: 50, confirmed: true, idempotencyKey: key('cp') }), 'create cp');
    provision(w);
    demoteInB(w);
    const bk = run(w.deps, 'studio', 'create_backup', { workspaceId: w.b, idempotencyKey: key('bk') });
    if (!bk.ok) return; // a manager cannot back B up: nothing to restore, the exemption is not reachable this way
    refusedAsOwnerOnly(run(w.deps, 'studio', 'restore_backup', { source: bk.artifactRef, newWorkspaceName: 'Kopie Beispiel', confirmed: true }), 'restore in main');
    const s = servedFrom(w, 'cp');
    refusedAsOwnerOnly(run(s.deps, 'studio', 'restore_backup', { source: bk.artifactRef, newWorkspaceName: 'Kopie Beispiel', confirmed: true }), 'restore in cp');
  } finally {
    w.done();
  }
});

test('critic-v3 P3: TOCTOU across calls: the plan passes, she is demoted, the confirmed copy is refused by the copier', () => {
  const w = landscape();
  try {
    maskedOn(w);
    provision(w);
    const plan = run(w.deps, 'studio', 'env_create', { workspaceId: w.a, name: 'cp', policy: 'copy', source: 'main', sanitize: 'pseudonymize', tierRank: 50, idempotencyKey: key('plan') });
    must(plan, 'plan while owner');
    demoteInB(w);
    const r = run(w.deps, 'studio', 'env_create', { workspaceId: w.a, name: 'cp', policy: 'copy', source: 'main', sanitize: 'pseudonymize', tierRank: 50, confirmed: true, idempotencyKey: key('go') });
    refusedAsOwnerOnly(r, 'confirm after demotion');
    assert.equal(r.clause, 'env_create_copy', 'the copier refused, not the verb fail-fast');
    assert.deepEqual(names(w.envDb('cp')), [], 'no environment ledger was written');
  } finally {
    w.done();
  }
});

function journalOf(path, name) {
  const db = new Database(path, { readonly: true });
  try {
    const ws = db.prepare('SELECT id FROM workspace WHERE name = ?').get(name);
    if (ws === undefined) return null;
    return db
      .prepare(
        `SELECT e.date, e.status, a.number, l.debit_minor, l.credit_minor, l.currency
           FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id JOIN account a ON a.id = l.account_id
          WHERE e.workspace_id = ? ORDER BY e.date, a.number, l.debit_minor, l.credit_minor`,
      )
      .all(ws.id);
  } finally {
    db.close();
  }
}

function chainVerified(path, name) {
  const store = new SqliteStore({ location: path, clock: fixedClock(AT) });
  try {
    const ws = store.db.prepare('SELECT id FROM workspace WHERE name = ?').get(name).id;
    const r = getAction('get_audit_log').run({ store, clock: fixedClock(AT), ids: sequenceIdGen(), actor: 'studio' }, { workspaceId: ws });
    return { ok: r.ok, chainVerified: r.chainVerified, rows: (r.rows ?? r.entries ?? []).length };
  } finally {
    store.close();
  }
}

test('critic-v3 P4 (money path): an owner copy, reset and restore of a book with posted entries keep the journal and the audit chain', () => {
  const w = landscape();
  try {
    maskedOn(w);
    for (const [i, amt] of [12500, 7300, 990].entries()) {
      must(
        run(w.deps, 'studio', 'post_entry', {
          workspaceId: w.b,
          date: `2026-03-0${i + 1}`,
          description: 'Büromaterial bar bezahlt',
          source: 'manual',
          idempotencyKey: key('post'),
          lines: [
            { account: w.accB('6500'), debit: amt },
            { account: w.accB('1000'), credit: amt },
          ],
        }),
        'post',
      );
    }
    provision(w);
    const src = journalOf(w.mainDb, 'Beispiel GmbH');
    assert.equal(src.length, 6);
    must(run(w.deps, 'studio', 'env_create', { workspaceId: w.a, name: 'cp', policy: 'copy', source: 'main', sanitize: 'raw', tierRank: 50, confirmed: true, idempotencyKey: key('cp') }), 'owner copy');
    assert.deepEqual(journalOf(w.envDb('cp'), 'Beispiel GmbH'), src, 'copy: identical journal');
    assert.equal(chainVerified(w.envDb('cp'), 'Beispiel GmbH').chainVerified, true, 'copy: chain verified');
    must(run(w.deps, 'studio', 'env_reset', { workspaceId: w.a, name: 'cp', confirmed: true, idempotencyKey: key('reset') }), 'owner reset');
    assert.deepEqual(journalOf(w.envDb('cp'), 'Beispiel GmbH'), src, 'reset: identical journal');
    assert.equal(chainVerified(w.envDb('cp'), 'Beispiel GmbH').chainVerified, true, 'reset: chain verified');
    const bk = must(run(w.deps, 'studio', 'create_backup', { workspaceId: w.b, idempotencyKey: key('bk') }), 'backup');
    must(run(w.deps, 'studio', 'restore_backup', { source: bk.artifactRef, newWorkspaceName: 'Beispiel Kopie', confirmed: true }), 'owner restore');
    assert.deepEqual(journalOf(w.mainDb, 'Beispiel Kopie'), src, 'restore: identical journal');
    assert.equal(chainVerified(w.mainDb, 'Beispiel Kopie').chainVerified, true, 'restore: chain verified');
    assert.equal(chainVerified(w.mainDb, 'Beispiel GmbH').chainVerified, true, 'source chain still verified');
  } finally {
    w.done();
  }
});
