/**
 * D258 (security review): A RESTORE LOADS EXACTLY THE BYTES IT VERIFIED. `restoreBackup` (src/core/data/
 * portability.ts) stages the bundle: it refuses any file outside the manifest (above all a `-wal`, `-shm` or
 * `-journal` sidecar beside `data.sqlite`, which SQLite would read as part of the snapshot), copies the bundle
 * once into a private temp directory, and verifies, hashes and loads that copy only, opened read-only and
 * immutable. Synthetic by construction: invented books in a per-test temp directory.
 *
 * BITE: load from `source` instead of the staged directory and the swap test reddens (the swapped book is
 * restored); drop the stray-file check and the sidecar tests redden.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import { getAction } from '../../dist/api/registry.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

/** A book holding one contact named `contact`, backed up; returns its deps and the bundle path. */
function bookWithBackup(dir, tag, contact) {
  const deps = freshDeps();
  deps.backupDir = join(dir, `${tag}-backups`);
  const { workspaceId } = mintWorkspace(deps, `${tag} AG`, `${tag}-ws`);
  deps.store.db
    .prepare("INSERT INTO contact (id, workspace_id, party_role, name, created_at, kind) VALUES (?, ?, 'customer', ?, '2026-01-01', 'company')")
    .run(`ct_${tag}`, workspaceId, contact);
  const b = getAction('create_backup').run({ ...deps, actor: 'studio' }, { workspaceId, idempotencyKey: `${tag}-bkp` });
  assert.equal(b.ok, true, JSON.stringify(b));
  return { deps, bundle: b.artifactRef };
}

const restoreAsPerson = (deps, source, extra = {}) =>
  getAction('restore_backup').run({ ...deps, actor: 'studio' }, { source, newWorkspaceName: 'Wiederhergestellt AG', ...extra });

test('D258: a bundle with a SQLite sidecar or any file outside its manifest is refused before anything is read into the book', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-d256-stage-'));
  try {
    const { deps, bundle } = bookWithBackup(dir, 'quelle', 'Quelle Kontakt');
    const target = freshDeps();
    const before = target.store.db.prepare('SELECT COUNT(*) AS n FROM workspace').get().n;
    for (const stray of ['data.sqlite-wal', 'data.sqlite-shm', 'data.sqlite-journal', 'extra.bin']) {
      const copy = join(dir, `with-${stray}`);
      cpSync(bundle, copy, { recursive: true });
      writeFileSync(join(copy, stray), Buffer.from('not part of the manifest'));
      for (const confirmed of [false, true]) {
        const r = restoreAsPerson(target, copy, { confirmed, idempotencyKey: `${stray}-${confirmed}` });
        assert.equal(r.error, 'backup_corrupt', `${stray}: ${JSON.stringify(r)}`);
        assert.equal(r.reason, 'unexpected_file');
        assert.equal(r.file, stray);
      }
    }
    assert.equal(target.store.db.prepare('SELECT COUNT(*) AS n FROM workspace').get().n, before, 'nothing was restored');
    // The clean bundle still restores.
    assert.equal(restoreAsPerson(target, bundle, { confirmed: true, idempotencyKey: 'clean' }).ok, true);
    deps.store.close();
    target.store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('D258: a snapshot swapped at the source after staging is NOT what is loaded: the staged copy is', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-d256-stage-'));
  const realCopy = fs.copyFileSync;
  try {
    const original = bookWithBackup(dir, 'quelle', 'Quelle Kontakt');
    const other = bookWithBackup(dir, 'fremd', 'Fremd Kontakt');
    const target = freshDeps();

    // The moment the restore has copied data.sqlite into its private stage, another book's snapshot is put
    // in its place at the source (a swap between the check and the load).
    let swapped = false;
    fs.copyFileSync = (from, to, ...rest) => {
      realCopy(from, to, ...rest);
      if (!swapped && basename(String(from)) === 'data.sqlite' && String(from).startsWith(original.bundle)) {
        realCopy(join(other.bundle, 'data.sqlite'), join(original.bundle, 'data.sqlite'));
        swapped = true;
      }
    };
    syncBuiltinESMExports();

    const r = restoreAsPerson(target, original.bundle, { confirmed: true, idempotencyKey: 'swap' });
    assert.equal(swapped, true, 'the probe swapped the source during the restore');
    assert.equal(r.ok, true, JSON.stringify(r));
    const names = target.store.db.prepare('SELECT name FROM contact WHERE workspace_id = ?').all(r.workspaceId).map((c) => c.name);
    assert.ok(names.includes('Quelle Kontakt'), `the staged (verified) snapshot is loaded: ${names}`);
    assert.equal(names.includes('Fremd Kontakt'), false, 'the swapped-in book is never loaded');
    original.deps.store.close();
    other.deps.store.close();
    target.store.close();
  } finally {
    fs.copyFileSync = realCopy;
    syncBuiltinESMExports();
    rmSync(dir, { recursive: true, force: true });
  }
});
