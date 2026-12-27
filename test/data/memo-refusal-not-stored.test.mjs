// @ts-nocheck
/**
 * A portability memo never remembers a refusal (SR-B's shape, applied to the backup, export, delete and restore memos
 * after SR-C; coordinator, 20.12.2026). `rememberIdempotent` stores whatever its callback returns, so a refusal
 * returned inside it answered every retry under the same key: a person retrying after an agent was refused, a folder
 * made writable. Now clause 5's step 0 is judged before the restore's memo, and every other refusal is thrown out of
 * the memo and answered outside it. Bite: the refused call writes no idempotency row, and the same key then succeeds.
 *
 * Synthetic by construction: invented books in per-test temp directories.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getAction } from '../../dist/api/registry.js';
import { createBackup, restoreBackup, RESTORE_OR_IMPORT } from '../../dist/core/data/portability.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { mintWorkspace, AT } from '../api/support.mjs';

const run = (deps, actor, verb, input) => getAction(verb).run({ ...deps, actor }, input);
function must(r, what) {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r).slice(0, 600)}`);
  return r;
}

function world() {
  const dir = mkdtempSync(join(tmpdir(), 'till-memo-'));
  const mainDb = join(dir, 'main', 'till.db');
  mkdirSync(join(dir, 'main'), { recursive: true });
  const prevDb = process.env.TILL_DB_PATH;
  process.env.TILL_DB_PATH = mainDb;
  const store = new SqliteStore({ location: mainDb, clock: fixedClock(AT) });
  const deps = { store, clock: fixedClock(AT), ids: sequenceIdGen(), actor: 'studio', supportDir: join(dir, 'support'), backupDir: join(dir, 'backups'), embedder: true };
  const b = mintWorkspace(deps, 'Beispiel GmbH', 'ws-b').workspaceId;
  must(run(deps, 'studio', 'invite_member', { workspaceId: b, email: 'k.b@muster.example', role: 'viewer', idempotencyKey: 'p' }), 'provision');
  const holder = (d) => ({ ...d, identitySource: 'local_client', localFiles: { home: dir } });
  const memo = (key) => store.db.prepare('SELECT verb, result_json FROM idempotency WHERE key = ?').all(key);
  const done = () => {
    store.close();
    if (prevDb === undefined) delete process.env.TILL_DB_PATH;
    else process.env.TILL_DB_PATH = prevDb;
    rmSync(dir, { recursive: true, force: true });
  };
  return { dir, deps, b, holder, memo, done };
}

test('restore_backup: the agent is refused under key K and nothing is remembered; the person retries with K and restores', () => {
  const w = world();
  try {
    const bk = must(run(w.deps, 'studio', 'create_backup', { workspaceId: w.b, idempotencyKey: 'bk' }), 'backup this book recorded');
    const input = { source: bk.artifactRef, newWorkspaceName: 'Kopie Beispiel', confirmed: true, idempotencyKey: 'rs-K' };
    const refused = run(w.deps, 'agent', 'restore_backup', input);
    assert.equal(refused.ok, false, `the agent let through: ${JSON.stringify(refused).slice(0, 400)}`);
    assert.equal(refused.error, 'person_only', JSON.stringify(refused).slice(0, 400));
    assert.deepEqual(w.memo('rs-K'), [], 'a refused restore writes no idempotency row');
    const done = must(run(w.holder(w.deps), 'studio', 'restore_backup', input), 'the person, same key');
    assert.ok(done.workspaceId);
    assert.equal(w.memo('rs-K').length, 1, 'the success is remembered');
    assert.deepEqual(run(w.holder(w.deps), 'studio', 'restore_backup', input), done, 'and replayed');
  } finally {
    w.done();
  }
});

test('restore (engine): a load refusal inside the memo (copy_unjudged) is not remembered; the same key then restores', () => {
  const w = world();
  try {
    const bk = must(createBackup({ ...w.deps }, { workspaceId: w.b, idempotencyKey: 'bk' }), 'backup');
    const input = { source: bk.artifactRef, newWorkspaceName: 'Kopie', confirmed: true, idempotencyKey: 'rs-U' };
    const refused = restoreBackup({ ...w.deps }, input);
    assert.equal(refused.error, 'copy_unjudged');
    assert.deepEqual(w.memo('rs-U'), [], 'no idempotency row for the refusal');
    must(restoreBackup({ ...w.deps, copyAuthority: RESTORE_OR_IMPORT }, input), 'same key with an authority');
  } finally {
    w.done();
  }
});

test('create_backup and export_workspace: an unwritable destination is not remembered; the same key produces once it is fixed', () => {
  const w = world();
  try {
    const blocked = join(w.dir, 'blocked');
    writeFileSync(blocked, 'a file where the backup folder should be');
    for (const verb of ['create_backup', 'export_workspace']) {
      const k = `${verb}-K`;
      const refused = run({ ...w.deps, backupDir: blocked }, 'studio', verb, { workspaceId: w.b, idempotencyKey: k });
      assert.equal(refused.error, 'export_destination_unwritable', `${verb}: ${JSON.stringify(refused).slice(0, 300)}`);
      assert.deepEqual(w.memo(k), [], `${verb}: no idempotency row for the refusal`);
      must(run(w.deps, 'studio', verb, { workspaceId: w.b, idempotencyKey: k }), `${verb}: same key, writable folder`);
    }
  } finally {
    w.done();
  }
});

test('delete_backup: backup_not_found writes no idempotency row', () => {
  const w = world();
  try {
    const r = run(w.deps, 'studio', 'delete_backup', { workspaceId: w.b, backupId: 'backup_none', idempotencyKey: 'del-K' });
    assert.equal(r.error, 'backup_not_found');
    assert.deepEqual(w.memo('del-K'), [], 'no idempotency row for the refusal');
  } finally {
    w.done();
  }
});
