/**
 * A backup and an export of a book of any size (error repair of 31.12.2026): about 385 MB of receipts stopped both with
 * «Invalid string length». The pieces are made small here. Every name, figure and file is invented.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getAction } from '../../dist/api/registry.js';
import { BIG_BOOK, RowsChecksum, TextSink } from '../../dist/core/data/bigBook.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const sha = (data) => createHash('sha256').update(data).digest('hex');
const ok = (r) => (assert.equal(r.ok, true, JSON.stringify(r).slice(0, 500)), r);
const cell = (v) => (Buffer.isBuffer(v) ? { $b64: v.toString('base64') } : v);
/** The text the checksum was taken of before: the reference every backup ever made is held to. */
const oldText = (rows) => JSON.stringify(rows.map((r) => Object.fromEntries(Object.keys(r).sort().map((k) => [k, cell(r[k])]))));
const oldLines = (rows) => rows.map((r) => `${JSON.stringify(Object.fromEntries(Object.entries(r).map(([k, v]) => [k, cell(v)])))}\n`).join('');
const shipped = BIG_BOOK.pieceBytes;

test('the checksum of rows and the lines of an export are those of before, and never one text', () => {
  const rows = [
    { z: 'Grösse «ä» "x"\n', a: 0, m: -4.5, n: null, file: randomBytes(50) },
    { z: '😀😀', a: 1, m: 1e21, n: '\ud800 half', file: Buffer.alloc(0) },
    ...[1, 2, 3, 4, 5].map((n) => ({ z: 'x'.repeat(n), a: n, m: Infinity, n: null, file: randomBytes(n) })),
  ];
  try {
    for (const pieceBytes of [1, 3, 4, 7, shipped]) {
      BIG_BOOK.pieceBytes = pieceBytes;
      for (const some of [[], rows]) {
        const sum = new RowsChecksum();
        some.forEach((r) => sum.add(r));
        assert.deepEqual(sum.done(), { rowCount: some.length, sha256: sha(oldText(some)) });
        const lines = new TextSink();
        for (const r of some) {
          lines.addRow(r, Object.keys(r));
          lines.add('\n');
        }
        assert.deepEqual([lines.digest(), lines.bytes], [sha(oldLines(some)), Buffer.byteLength(oldLines(some))]);
      }
    }
    BIG_BOOK.pieceBytes = 1000;
    const long = new RowsChecksum();
    for (let i = 0; i < 100; i += 1) {
      long.add({ id: i, file: Buffer.alloc(9_000, i) });
      assert.ok(long.sink.pending.length < 3_000);
    }
  } finally {
    BIG_BOOK.pieceBytes = shipped;
  }
});

test('in small pieces: backup, check, restore and export', () => {
  const deps = freshDeps();
  deps.backupDir = mkdtempSync(join(tmpdir(), 'till-big-book-'));
  const { workspaceId } = mintWorkspace(deps);
  const call = (verb, input) => getAction(verb).run({ ...deps, actor: 'studio' }, { workspaceId, ...input });
  BIG_BOOK.pieceBytes = 7;
  try {
    const bytes = randomBytes(70_001);
    ok(call('files_upload', { contentBase64: bytes.toString('base64'), filename: 'beleg.bin', title: 'Beleg', idempotencyKey: 'f' }));
    const made = ok(call('create_backup', { idempotencyKey: 'b' }));
    ok(call('verify_backup', { source: made.artifactRef }));
    const back = ok(call('restore_backup', { source: made.artifactRef, confirmed: true, newWorkspaceName: 'Zurück AG', idempotencyKey: 'r' }));
    assert.deepEqual(deps.store.db.prepare('SELECT content FROM stored_file_blob WHERE workspace_id = ?').pluck().get(back.workspaceId), bytes);
    const out = ok(call('export_workspace', { idempotencyKey: 'e' }));
    const rows = deps.store.db.prepare('SELECT * FROM stored_file_blob WHERE workspace_id = ?').all(workspaceId);
    assert.equal(readFileSync(join(out.artifactRef, 'stored_file_blob.jsonl'), 'utf8'), oldLines(rows));
    ok(call('verify_backup', { source: out.artifactRef }));
  } finally {
    BIG_BOOK.pieceBytes = shipped;
    rmSync(deps.backupDir, { recursive: true, force: true });
  }
});
