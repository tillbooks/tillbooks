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
// Part 2 of 3: one file ran close to the ten minutes a test file may take (split 26.12.2026, tests moved only).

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

test('T8: the agent restores a recorded bundle of a book on this ledger: step 0 refuses person_only', () => {
  const w = landscape();
  try {
    provision(w);
    const bk = must(run(w.deps, 'studio', 'create_backup', { workspaceId: w.b, idempotencyKey: key('bk') }), 'backup');
    const before = names(w.mainDb);
    const r = run(w.deps, 'agent', 'restore_backup', { source: bk.artifactRef, newWorkspaceName: 'Kopie Beispiel', confirmed: true });
    refused(r, 'person_only', 'agent restore of a recorded bundle');
    assert.deepEqual(names(w.mainDb), before, 'nothing minted');
  } finally {
    w.done();
  }
});

/**
 * The control file records a ledger's RESOLVED path; a session may be opened through any other name of the same file (macOS
 * `/var` is `/private/var`; any symlinked folder on Linux). Whichever name it is, main's B decides, never the copy's own B.
 */
for (const [how, nameOf] of [
  ['its recorded path', (w) => w.envDb('cp')],
  ['a symlinked folder', (w) => {
    symlinkSync(join(w.deps.supportDir, 'environments'), join(w.dir, 'umweg'));
    return join(w.dir, 'umweg', 'cp', 'till.db');
  }],
  // Only where the file system folds letter case (macOS by default): elsewhere this names no file, so there is nothing to open.
  ['another letter case', (w) => {
    const path = join(w.deps.supportDir, 'ENVIRONMENTS', 'cp', 'till.db');
    return existsSync(path) ? path : null;
  }],
]) {
  test(`T8b: an agent restore in a copy environment opened by ${how} is judged in main's book, not in the copy`, (t) => {
    const w = landscape({ ids: distinctIds() });
    try {
      must(run(w.deps, 'studio', 'env_create', { workspaceId: w.a, name: 'cp', policy: 'copy', source: 'main', sanitize: 'raw', tierRank: 50, confirmed: true, idempotencyKey: key('cp') }), 'cp');
      provision(w);
      const cpB = readLandscape(w.deps.supportDir).environments.cp.copy_provenance[w.b];
      const path = nameOf(w);
      if (path === null) return t.skip('this file system tells letter case apart');
      const s = servedFrom(w, 'cp', path);
      // In the copy a person seats the agent and switches agent restores on. Main's B has them off.
      must(run(s.deps, 'studio', 'invite_member', { workspaceId: cpB, email: 'k.cp@muster.example', role: 'viewer', idempotencyKey: key('p') }), 'provision the copy');
      must(run(s.deps, 'studio', 'settings_set', { workspaceId: cpB, key: 'access.agent_restore', value: 'on', idempotencyKey: key('ar') }), 'on in the copy');
      const bk = must(run(s.deps, 'studio', 'create_backup', { workspaceId: cpB, idempotencyKey: key('bk') }), 'backup in the copy');
      const restore = () => run(s.deps, 'agent', 'restore_backup', { source: bk.artifactRef, newWorkspaceName: 'Kopie dort', confirmed: true, reason: 'Stand prüfen', idempotencyKey: key('r') });
      const before = names(w.envDb('cp'));
      refused(restore(), 'person_only', 'off in main, on in the copy');
      assert.deepEqual(names(w.envDb('cp')), before, 'nothing minted');
      // Control: switched on in main's B, the same restore passes.
      process.env.TILL_DB_PATH = w.mainDb;
      must(run(w.deps, 'studio', 'settings_set', { workspaceId: w.b, key: 'access.agent_restore', value: 'on', idempotencyKey: key('ar') }), 'on in main');
      process.env.TILL_DB_PATH = path;
      must(restore(), 'on in main');
    } finally {
      w.done();
    }
  });
}

test('T9: a LAN bind gives no grant, so the studio seat is no file holder and a manager of B is refused owner_only', () => {
  const w = landscape();
  try {
    assert.equal(localFileGrantFor({ served: false, host: '0.0.0.0', home: w.dir }), undefined, 'a LAN bind gets no grant');
    maskedOn(w);
    provision(w);
    demoteInB(w);
    const lan = { ...w.deps, identitySource: 'local_client' }; // the Studio door, no `localFiles`
    assert.equal(isFileHolder(makeContext(w.deps.store, { workspaceId: w.a, actor: 'studio', identitySource: 'local_client' })), false);
    refused(run(lan, 'studio', 'env_create', { workspaceId: w.a, name: 'cp', policy: 'copy', source: 'main', sanitize: 'pseudonymize', tierRank: 50, confirmed: true, idempotencyKey: key('cp') }), 'owner_only', 'LAN studio copy');
    const bk = must(run(w.deps, 'studio', 'create_backup', { workspaceId: w.b, idempotencyKey: key('bk') }), 'backup');
    refused(run(lan, 'studio', 'restore_backup', { source: bk.artifactRef, newWorkspaceName: 'Kopie', confirmed: true }), 'owner_only', 'LAN studio restore');
  } finally {
    w.done();
  }
});

test('T13: scheduler deps (the grant, no identitySource) are not the file holder; absent is unknown, never local', () => {
  const w = landscape();
  try {
    maskedOn(w);
    provision(w);
    demoteInB(w);
    const sched = { ...w.deps, localFiles: { home: w.dir } }; // `till up` hands the scheduler `fileDeps`: grant, no identity
    assert.equal(isFileHolder(makeContext(w.deps.store, { workspaceId: w.a, actor: 'studio', fileHolder: true })), false);
    assert.equal(isFileHolder(makeContext(w.deps.store, { workspaceId: w.a, actor: 'agent', identitySource: 'local_client', fileHolder: true })), false, 'a governed seat is never the holder');
    assert.equal(isFileHolder(makeContext(w.deps.store, { workspaceId: w.a, actor: 'studio', identitySource: 'local_client', fileHolder: true })), true);
    refused(run(sched, 'studio', 'env_create', { workspaceId: w.a, name: 'cp', policy: 'copy', source: 'main', sanitize: 'pseudonymize', tierRank: 50, confirmed: true, idempotencyKey: key('cp') }), 'owner_only', 'scheduler deps copy');
  } finally {
    w.done();
  }
});

test('T10: an unreadable source ledger refuses copy_source_unreadable and copies nothing', () => {
  const w = landscape();
  try {
    maskedOn(w);
    must(run(w.holder(w.deps), 'studio', 'env_create', { workspaceId: w.a, name: 'cp', policy: 'copy', source: 'main', sanitize: 'pseudonymize', tierRank: 50, confirmed: true, idempotencyKey: key('cp') }), 'create cp');
    must(run(w.holder(w.deps), 'studio', 'env_create', { workspaceId: w.a, name: 'dst', policy: 'synthetic', seed: 'minimal', tierRank: 40, confirmed: true, idempotencyKey: key('dst') }), 'dst');
    const before = names(w.envDb('dst'));
    for (const suffix of ['', '-wal', '-shm']) rmSync(`${w.envDb('cp')}${suffix}`, { force: true });
    writeFileSync(w.envDb('cp'), 'not a ledger, synthetic garbage '.repeat(200));
    for (const deps of [w.deps, w.holder(w.deps)]) {
      const r = run(deps, 'studio', 'env_copy', { workspaceId: w.a, source: 'cp', target: 'dst', sanitize: 'pseudonymize', confirmed: true, idempotencyKey: key('c') });
      refused(r, 'copy_source_unreadable', 'copy from an unreadable source');
    }
    assert.deepEqual(names(w.envDb('dst')), before, 'nothing copied');
  } finally {
    w.done();
  }
});

test('T10b: a readable SQLite source without a workspace table refuses copy_source_unreadable (only the enumerator guard can say so)', () => {
  // Critic v4 F1: T10's garbage file fails in rawSchemaGeneration first, so it never reached the enumerator guard.
  // Here the file opens and has a schema generation; only `carriedWorkspaceIds` returning null refuses it.
  const w = landscape();
  try {
    maskedOn(w);
    must(run(w.holder(w.deps), 'studio', 'env_create', { workspaceId: w.a, name: 'cp', policy: 'copy', source: 'main', sanitize: 'pseudonymize', tierRank: 50, confirmed: true, idempotencyKey: key('cp') }), 'create cp');
    must(run(w.holder(w.deps), 'studio', 'env_create', { workspaceId: w.a, name: 'dst', policy: 'synthetic', seed: 'minimal', tierRank: 40, confirmed: true, idempotencyKey: key('dst') }), 'dst');
    const before = names(w.envDb('dst'));
    for (const suffix of ['', '-wal', '-shm']) rmSync(`${w.envDb('cp')}${suffix}`, { force: true });
    const db = new Database(w.envDb('cp'));
    db.exec('CREATE TABLE note (id TEXT PRIMARY KEY, body TEXT); INSERT INTO note VALUES (\'n1\', \'synthetic\');');
    db.pragma('user_version = 1');
    db.close();
    for (const deps of [w.deps, w.holder(w.deps)]) {
      const r = run(deps, 'studio', 'env_copy', { workspaceId: w.a, source: 'cp', target: 'dst', sanitize: 'pseudonymize', confirmed: true, idempotencyKey: key('c') });
      refused(r, 'copy_source_unreadable', 'copy from a ledger without a workspace table');
    }
    assert.deepEqual(names(w.envDb('dst')), before, 'nothing copied');
  } finally {
    w.done();
  }
});
