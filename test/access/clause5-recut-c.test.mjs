/**
 * Clause 5 re-cut (`docs/ux/verwaltung-clause5-recut.md`, revision 2 plus the build's closure check, section 10).
 *
 * Clause 5: a person may copy a book's data into another environment only as an owner of every book carried. The re-cut
 * binds the callers who cannot hold the ledger files (a governed seat, a served subject, a local caller who is not the
 * file holder) and judges them in the carried book's ROOT ledger, resolved by recorded provenance. The file holder
 * (an explicit `local_client` identity, the host's local-file grant, a seat that is not governed) passes as
 * `file_holder`: `cp till.db` copies every book with no judge on the way (D278).
 *
 * One test per row of the paper's section 7 (T1 to T14). The earlier probes stay as they are: critic-v3 P1 to P3 and
 * critic-v2 P1 run with an absent identity, which is not a file holder (section 2.1), so they keep biting the root
 * judge; T5 to T7 below are their recasts for a governed seat and the stated decision for the file holder.
 *
 * Synthetic by construction: invented books in per-test temp directories (muster.example addresses).
 */
// Part 3 of 3: one file ran close to the ten minutes a test file may take (split 26.12.2026, tests moved only).

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { getAction } from '../../dist/api/registry.js';
import { resolveServedActor } from '../../dist/api/session.js';
import { localFileGrantFor } from '../../dist/api/up.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { makeContext } from '../../dist/core/context.js';
import { isFileHolder, judgeCopyInRootLedger } from '../../dist/core/access/accessWrite.js';
import { resolveRootBook, landscapeExists, readLandscape } from '../../dist/core/landscape/index.js';
import { openLedgerReadOnly } from '../../dist/core/data/portability.js';
import { mintWorkspace, AT } from '../api/support.mjs';
import { fixtureDb } from '../support/access-fixture.mjs';

import {
  keys, key, run, must, distinctIds, landscape, names, maskedOn, provision, personOnlyInB, demoteInB, servedFrom, refused, served, servedOwner,
} from './clause5-recut-support.mjs';

test('T11: the agent copies from a copy environment and from a copy of a copy: resolved to main\'s B, refused person_only', () => {
  const w = landscape({ ids: distinctIds() });
  try {
    maskedOn(w);
    must(run(w.deps, 'studio', 'env_create', { workspaceId: w.a, name: 'cp', policy: 'copy', source: 'main', sanitize: 'raw', tierRank: 50, confirmed: true, idempotencyKey: key('cp') }), 'cp');
    must(run(w.deps, 'studio', 'env_create', { workspaceId: w.a, name: 'cp2', policy: 'copy', source: 'cp', sanitize: 'raw', tierRank: 40, confirmed: true, idempotencyKey: key('cp2') }), 'cp2 from cp');
    provision(w);
    // The copies' books are unprovisioned (no identity tables travel) and carry fresh ids: the old judge passed them.
    const file = readLandscape(w.deps.supportDir);
    const cpB = file.environments.cp.copy_provenance[w.b];
    const cp2B = file.environments.cp2.copy_provenance[cpB];
    assert.ok(cpB !== undefined && cp2B !== undefined && cpB !== w.b && cp2B !== cpB, `distinct ids per ledger: ${JSON.stringify(file.environments.cp2.copy_provenance)}`);
    assert.deepEqual(resolveRootBook(file, 'cp2', cp2B), { dbPath: w.mainDb, workspaceId: w.b, env: 'main' }, 'two hops back to main');
    // Control: under as_today the agent's masked copy of a copy passes (today's D258 copy).
    must(run(w.deps, 'agent', 'env_create', { workspaceId: w.a, name: 'cp3', policy: 'copy', source: 'cp2', sanitize: 'pseudonymize', tierRank: 30, idempotencyKey: key('plan') }), 'agent plan under as_today');
    personOnlyInB(w);
    refused(run(w.deps, 'agent', 'env_create', { workspaceId: w.a, name: 'cp3', policy: 'copy', source: 'cp', sanitize: 'pseudonymize', tierRank: 30, confirmed: true, idempotencyKey: key('c3') }), 'person_only', 'agent from cp');
    refused(run(w.deps, 'agent', 'env_create', { workspaceId: w.a, name: 'cp3', policy: 'copy', source: 'cp2', sanitize: 'pseudonymize', tierRank: 30, confirmed: true, idempotencyKey: key('c4') }), 'person_only', 'agent from cp2');
    assert.equal(existsSync(w.envDb('cp3')), false, 'no cp3 ledger');
  } finally {
    w.done();
  }
});

test('T11 (masked hop): a copy of a masked copy cannot be traced (its map keys are re-keyed), so the agent is refused, fail closed', () => {
  const w = landscape({ ids: distinctIds() });
  try {
    maskedOn(w);
    must(run(w.deps, 'studio', 'env_create', { workspaceId: w.a, name: 'cp', policy: 'copy', source: 'main', sanitize: 'pseudonymize', tierRank: 50, confirmed: true, idempotencyKey: key('cp') }), 'cp');
    // A non-holder is already refused here: the masked copy re-keys cp's books, so its map no longer describes its ledger.
    const r0 = run(w.deps, 'studio', 'env_create', { workspaceId: w.a, name: 'cp2', policy: 'copy', source: 'cp', sanitize: 'pseudonymize', tierRank: 40, confirmed: true, idempotencyKey: key('cp2x') });
    refused(r0, 'copy_root_unresolved', 'non-holder copy of a masked copy');
    must(run(w.holder(w.deps), 'studio', 'env_create', { workspaceId: w.a, name: 'cp2', policy: 'copy', source: 'cp', sanitize: 'pseudonymize', tierRank: 40, confirmed: true, idempotencyKey: key('cp2') }), 'the holder makes cp2 from cp');
    provision(w);
    const r = run(w.deps, 'agent', 'env_create', { workspaceId: w.a, name: 'cp3', policy: 'copy', source: 'cp2', sanitize: 'pseudonymize', tierRank: 30, confirmed: true, idempotencyKey: key('c4') });
    assert.equal(r.ok, false, `the agent copied an untraceable book: ${JSON.stringify(r).slice(0, 300)}`);
    assert.ok(['copy_root_unresolved', 'not_a_member'].includes(r.error), JSON.stringify(r).slice(0, 300));
    assert.equal(existsSync(w.envDb('cp3')), false, 'no cp3 ledger');
  } finally {
    w.done();
  }
});

test('T11 (broken chain): the root walk refuses a missing map, a stale entry, a cycle, a missing environment; the judge fails closed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-c5r-walk-'));
  try {
    const ledger = (name, ids) => {
      const p = join(dir, `${name}.db`);
      const db = new Database(p);
      db.exec('CREATE TABLE workspace (id TEXT PRIMARY KEY, name TEXT)');
      for (const id of ids) db.prepare('INSERT INTO workspace VALUES (?, ?)').run(id, `Buch ${id}`);
      db.close();
      return p;
    };
    const env = (name, db_path, source_env, copy_provenance) => ({ name, db_path, source_env, copy_provenance });
    const main = ledger('main', ['m-b']);
    const cp = ledger('cp', ['c-b', 'c-new']);
    const file = (envs) => ({ environments: Object.fromEntries(envs.map((e) => [e.name, e])) });
    const good = file([env('main', main, null, null), env('cp', cp, 'main', { 'm-b': 'c-b' })]);
    assert.deepEqual(resolveRootBook(good, 'cp', 'c-b'), { dbPath: main, workspaceId: 'm-b', env: 'main' });
    assert.deepEqual(resolveRootBook(good, 'cp', 'c-new'), { dbPath: cp, workspaceId: 'c-new', env: 'cp' }, 'a book made inside the copy env is its own root');
    assert.match(resolveRootBook(file([env('main', main, null, null), env('cp', cp, 'main', null)]), 'cp', 'c-b').broken, /^no_copy_provenance/, 'an old copy env (no map) refuses; env_reset is the remedy');
    assert.match(resolveRootBook(file([env('main', main, null, null), env('cp', cp, 'main', { 'm-gone': 'c-b' })]), 'cp', 'c-b').broken, /^stale_provenance/, 'a re-sourced map entry refuses');
    assert.match(resolveRootBook(file([env('cp', cp, 'cp2', { x: 'c-b' }), env('cp2', cp, 'cp', { 'c-b': 'x' })]), 'cp', 'c-b').broken, /^(provenance_cycle|stale_provenance)/);
    assert.match(resolveRootBook(file([env('cp', cp, 'main', { 'm-b': 'c-b' })]), 'cp', 'c-b').broken, /^source_environment_missing/);
    assert.match(resolveRootBook(good, 'gone', 'c-b').broken, /^environment_missing/);
    // The root judge fails closed: a root ledger that cannot be opened, a root book that is not in it.
    const store = new SqliteStore({ location: join(dir, 'session.db'), clock: fixedClock(AT) });
    try {
      const ctx = makeContext(store, { workspaceId: 'm-b', actor: 'agent', clock: fixedClock(AT) });
      assert.equal(judgeCopyInRootLedger(ctx, { dbPath: join(dir, 'missing.db'), workspaceId: 'm-b' }, 'env_copy', openLedgerReadOnly).error, 'copy_root_unresolved');
      assert.equal(judgeCopyInRootLedger(ctx, { dbPath: main, workspaceId: 'nope' }, 'env_copy', openLedgerReadOnly).error, 'copy_root_unresolved');
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('T14 (money path): the file holder\'s copy, reset and restore keep the journal identical', () => {
  const w = landscape();
  try {
    maskedOn(w);
    for (const [i, amt] of [12500, 7300].entries()) {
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
    const journal = (path, name) => {
      const db = new Database(path, { readonly: true });
      try {
        const ws = db.prepare('SELECT id FROM workspace WHERE name = ?').get(name);
        return db
          .prepare('SELECT e.date, a.number, l.debit_minor, l.credit_minor FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id JOIN account a ON a.id = l.account_id WHERE e.workspace_id = ? ORDER BY e.date, a.number, l.debit_minor')
          .all(ws.id);
      } finally {
        db.close();
      }
    };
    const src = journal(w.mainDb, 'Beispiel GmbH');
    assert.equal(src.length, 4);
    must(run(w.holder(w.deps), 'studio', 'env_create', { workspaceId: w.a, name: 'cp', policy: 'copy', source: 'main', sanitize: 'raw', tierRank: 50, confirmed: true, idempotencyKey: key('cp') }), 'copy');
    assert.deepEqual(journal(w.envDb('cp'), 'Beispiel GmbH'), src);
    must(run(w.holder(w.deps), 'studio', 'env_reset', { workspaceId: w.a, name: 'cp', confirmed: true, idempotencyKey: key('reset') }), 'reset');
    assert.deepEqual(journal(w.envDb('cp'), 'Beispiel GmbH'), src);
    const bk = must(run(w.deps, 'studio', 'create_backup', { workspaceId: w.b, idempotencyKey: key('bk') }), 'backup');
    must(run(w.holder(w.deps), 'studio', 'restore_backup', { source: bk.artifactRef, newWorkspaceName: 'Beispiel Kopie', confirmed: true }), 'restore');
    assert.deepEqual(journal(w.mainDb, 'Beispiel Kopie'), src);
    assert.equal(landscapeExists(w.deps.supportDir), true);
  } finally {
    w.done();
  }
});

test('fail closed: a restore with no identitySource, no declared embedder and an unresolved root (an import) is refused', () => {
  const w = landscape();
  const dir = mkdtempSync(join(tmpdir(), 'till-c5r-import-'));
  const target = new SqliteStore({ location: join(dir, 'other.db'), clock: fixedClock(AT) });
  try {
    const bk = must(run(w.deps, 'studio', 'create_backup', { workspaceId: w.b, idempotencyKey: key('bk') }), 'backup');
    const bare = { store: target, clock: fixedClock(AT), ids: sequenceIdGen(), backupDir: join(dir, 'b'), supportDir: join(dir, 'support') };
    process.env.TILL_DB_PATH = join(dir, 'other.db');
    const r = run(bare, 'studio', 'restore_backup', { source: bk.artifactRef, newWorkspaceName: 'Import', confirmed: true });
    refused(r, 'copy_root_unresolved', 'absent identity, import');
    assert.equal(r.reason, 'not_on_this_install');
    assert.equal(target.db.prepare('SELECT COUNT(*) AS n FROM workspace').get().n, 0, 'nothing minted');
    // The explicit opt-in keeps today's import; the file holder passes as file_holder.
    must(run({ ...bare, embedder: /** @type {true} */ (true) }, 'studio', 'restore_backup', { source: bk.artifactRef, newWorkspaceName: 'Import E', confirmed: true }), 'declared embedder');
    must(run({ ...bare, identitySource: 'local_client', localFiles: { home: dir } }, 'studio', 'restore_backup', { source: bk.artifactRef, newWorkspaceName: 'Import H', confirmed: true }), 'file holder');
  } finally {
    target.close();
    rmSync(dir, { recursive: true, force: true });
    w.done();
  }
});
