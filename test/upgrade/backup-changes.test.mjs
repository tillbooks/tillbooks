// G04 §0d: what a backup made by an older TILL says after the upgrade. An upgrade adds columns and rows; it changes no entry
// that was posted, so none may be told as changed. The books and the backups are those of published releases, invented data.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';

import Database from 'better-sqlite3';

import { makeApiDeps } from '../../dist/api/mcp.js';
import { getAction } from '../../dist/api/registry.js';
import { restoreBook } from './lib/book-sql.mjs';

const text = (path) => gunzipSync(readFileSync(new URL(path, import.meta.url))).toString();
function file(path, sql) {
  const db = new Database(path);
  restoreBook(db, sql);
  db.pragma('journal_mode = DELETE');
  db.close();
  return path;
}

/** A book opened by this code, and `seen(snapshot, workspaceId)`: the comparison with a file as its backup. */
function upgraded(t, release, book = `./books/${release}.sql.gz`) {
  const dir = mkdtempSync(join(tmpdir(), 'till-upg-'));
  const before = process.env.TILL_BACKUP_DIR;
  process.env.TILL_BACKUP_DIR = join(dir, 'copies'); // the copy before the upgrade stays with the test
  const { store, deps } = makeApiDeps(file(join(dir, 'till.db'), text(book)));
  t.after(() => {
    if (before === undefined) delete process.env.TILL_BACKUP_DIR;
    else process.env.TILL_BACKUP_DIR = before;
    store.close?.();
    rmSync(dir, { recursive: true, force: true });
  });
  let n = 0;
  const seen = (sql, workspaceId) => {
    const ref = join(dir, `backup-${(n += 1)}`);
    mkdirSync(ref);
    const snapshot = file(join(ref, 'data.sqlite'), sql);
    const id = `bk_${n}`;
    store.db
      .prepare(
        `INSERT INTO backups (id, workspace_id, kind, format, storage_ref, sha256, byte_size, schema_version, till_version, table_manifest, status, created_by, created_at)
         VALUES (?, ?, 'backup', 'sqlite_snapshot', ?, ?, 1, 33, ?, '{}', 'complete', 'studio', '2026-12-01T00:00:00.000Z')`,
      )
      .run(id, workspaceId, ref, createHash('sha256').update(readFileSync(snapshot)).digest('hex'), release);
    const r = getAction('backup_changes').run({ ...deps, actor: 'studio' }, { workspaceId, backupId: id, limit: 2000 });
    assert.equal(r.ok, true, JSON.stringify(r));
    return r;
  };
  return { db: store.db, seen };
}
const told = (r) => Object.fromEntries(Object.entries(r.counts).filter(([, n]) => n > 0));

/** What the upgrade itself wrote, per release and company: everything else is as it was. */
const WROTE = {
  // Settings a migration wrote down so that the company keeps what it had, and in the demo company the VAT code AUSLAND0.
  // One of them is generation 62's `bills.hold_stops`, one generation 63's `fx.rate_check_percent` (SA-S5), in every company. The third company had chosen `creditor_payments.vendor_hold` itself, so one row fewer is written there.
  // Each company of each release gained one with `inventory.lot.number_change` = always (J01 US-J01.16): the number of a
  // lot could always be changed in those releases, and stays so.
  // And one with `stock.lot_reservation` = off (J01 US-J01.19): no order named or planned a lot in those releases.
  // And one with `bills.reclass_vat_box` = name (V12).
  '1.0.0-beta.5': [{ setting: 15, vat: 1 }, { setting: 15 }, { setting: 15 }],
  '1.0.0-beta.8': [{ setting: 11 }, { setting: 11 }, { setting: 10 }],
  '1.0.0-beta.9': [{ setting: 11 }, { setting: 11 }, { setting: 10 }],
  '1.0.0-beta.10': [{ setting: 10 }, { setting: 10 }, { setting: 9 }],
  '1.0.0-beta.11': [{ setting: 10 }, { setting: 10 }, { setting: 9 }],
};
for (const [release, wrote] of Object.entries(WROTE)) {
  test(`the book of ${release} after the upgrade: no posted entry differs, no entry is told as changed`, (t) => {
    const { db, seen } = upgraded(t, release);
    const sql = text(`./books/${release}.sql.gz`);
    const companies = db.prepare('SELECT id FROM workspace ORDER BY created_at, rowid').pluck().all();
    const all = companies.map((ws) => seen(sql, ws));
    assert.deepEqual(all.map((r) => [r.postedDiffer.total, r.counts.entry]), companies.map(() => [0, 0]));
    assert.deepEqual(all.map(told), wrote);
  });
}

// Made of the small book that lies beside them (./backups/README.md).
test('backups made by the published 1.0.0-beta.11 itself: nothing but the settings the upgrade wrote', (t) => {
  const { db, seen } = upgraded(t, '1.0.0-beta.11', './backups/1.0.0-beta.11.book.sql.gz');
  const files = readdirSync(new URL('./backups/', import.meta.url)).filter((f) => /^1\.0\.0-beta\.11\.\d+\.sql\.gz$/.test(f));
  assert.equal(files.length, 3);
  let posted = 0;
  const wrote = [];
  for (const f of files) {
    const sql = text(`./backups/${f}`);
    const probe = new Database(':memory:');
    restoreBook(probe, sql);
    const ws = probe.prepare('SELECT id FROM workspace').pluck().get();
    posted += probe.prepare("SELECT COUNT(*) FROM journal_entry WHERE status = 'posted'").pluck().get();
    probe.close();
    const r = seen(sql, ws);
    assert.deepEqual([r.total, r.postedDiffer], [r.counts.setting, { total: 0, entries: [] }]);
    wrote.push(r.counts.setting);
  }
  assert.deepEqual(wrote, WROTE['1.0.0-beta.11'].map((w) => w.setting));
  assert.ok(posted > 0, 'there were entries to compare');
  assert.equal(db.prepare("SELECT COUNT(*) FROM journal_entry WHERE status = 'posted'").pluck().get(), posted, 'all of them');
});
