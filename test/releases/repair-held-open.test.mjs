// @ts-check
/**
 * O01 §2e, critic round 1, finding 1: A NEW VERSION THAT IS HELD FOR A REPAIR WRITES NOTHING, NOT EVEN AT ITS OPEN.
 *
 * The upgrade hold of D263 (`core/store/hold.ts`) lets the open run its migration: that is what `till-server upgrade`
 * wants. A repair is the opposite: same book format, so the open has nothing to build, and whatever it would build is
 * a write before the version is confirmed. Under a `ParentHold` (the TILL that started this one holds it, in memory) the
 * book is opened as it is: no WAL switch, no schema build, the connection read-only until the release.
 *
 * Every book here is invented, in a temporary folder.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';

import { HeldOpenRefusedError, SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { SCHEMA_GENERATION } from '../../dist/core/store/schema.js';
import { BookHeldError, ParentHold } from '../../dist/core/store/hold.js';

/** One book of this build, built once (a new file costs seconds of durable commits); every case works on a copy. */
const TEMPLATE_DIR = mkdtempSync(join(tmpdir(), 'till-held-open-template-'));
const TEMPLATE = join(TEMPLATE_DIR, 'till.db');
new SqliteStore({ location: TEMPLATE }).close();
test.after(() => rmSync(TEMPLATE_DIR, { recursive: true, force: true }));
const freshBook = (/** @type {string} */ file) => (copyFileSync(TEMPLATE, file), file);

const sha = (/** @type {string} */ file) => createHash('sha256').update(readFileSync(file)).digest('hex');

/** A book of this build, closed, with one index dropped: what a build at open would put back. */
function bookWithDroppedIndex() {
  const dir = mkdtempSync(join(tmpdir(), 'till-held-open-'));
  const file = freshBook(join(dir, 'till.db'));
  const raw = new Database(file);
  raw.exec('DROP INDEX journal_line_entry');
  const schemaVersion = raw.pragma('schema_version', { simple: true });
  raw.close();
  const hold = join(dir, 'hold');
  writeFileSync(hold, 'run1\n');
  return { dir, file, hold, schemaVersion };
}
const indexThere = (/** @type {string} */ file) => {
  const raw = new Database(file, { readonly: true });
  try {
    return [raw.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'journal_line_entry'").get() !== undefined, raw.pragma('schema_version', { simple: true })];
  } finally {
    raw.close();
  }
};

test('the critic\'s case: a held open of the D263 kind builds the schema (that is its job), a held open of a repair does not', () => {
  // What the critic saw, kept as the contrast: the default hold lets the open migrate.
  const migrated = bookWithDroppedIndex();
  new SqliteStore({ location: migrated.file, holdFile: migrated.hold }).close();
  assert.equal(indexThere(migrated.file)[0], true, 'the upgrade hold of D263 still migrates at open');
  rmSync(migrated.dir, { recursive: true, force: true });

  const b = bookWithDroppedIndex();
  const before = sha(b.file);
  const store = new SqliteStore({ location: b.file, parentHold: new ParentHold() });
  try {
    assert.equal(store.isHeld(), true);
    // It reads.
    assert.equal(typeof (/** @type {any} */ (store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry').get()).n), 'number');
    // It writes nothing: through the store's chokepoint the hold answers, and under it the connection itself refuses.
    assert.throws(() => store.db.prepare("INSERT INTO workspace (id, name, created_at) VALUES ('w', 'Beispiel AG', '2026-12-28T08:00:00.000Z')").run(), BookHeldError);
    assert.throws(() => Database.prototype.exec.call(store.db, 'CREATE INDEX journal_line_entry ON journal_line (entry_id)'), /readonly/i, 'even a statement that slips past the chokepoint cannot write');
  } finally {
    store.close();
  }
  assert.equal(sha(b.file), before, 'the book file is byte for byte what it was');
  assert.deepEqual(indexThere(b.file), [false, b.schemaVersion], 'the dropped index is not back and schema_version did not move');
  rmSync(b.dir, { recursive: true, force: true });
});

test('a hold that is released already is an ordinary open, which builds', () => {
  const b = bookWithDroppedIndex();
  const hold = new ParentHold();
  hold.release();
  new SqliteStore({ location: b.file, parentHold: hold }).close();
  assert.equal(indexThere(b.file)[0], true);
  rmSync(b.dir, { recursive: true, force: true });
});

test('once the hold is released the same connection writes, with nothing built in between', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-held-open-'));
  const file = freshBook(join(dir, 'till.db'));
  const hold = new ParentHold();
  const store = new SqliteStore({ location: file, parentHold: hold });
  try {
    assert.throws(() => store.db.prepare("INSERT INTO workspace (id, name, created_at) VALUES ('w', 'Beispiel AG', '2026-12-28T08:00:00.000Z')").run(), BookHeldError);
    hold.release();
    assert.equal(store.isHeld(), false);
    store.db.prepare("INSERT INTO workspace (id, name, created_at) VALUES ('w', 'Beispiel AG', '2026-12-28T08:00:00.000Z')").run();
    assert.equal(/** @type {any} */ (store.db.prepare("SELECT name FROM workspace WHERE id = 'w'").get()).name, 'Beispiel AG');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a book this build would have to change is refused, unwritten: another generation, no WAL, no book at all', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-held-open-'));
  const hold = new ParentHold();

  // An older generation: an open would migrate it, so it is not the same book format.
  const older = freshBook(join(dir, 'older.db'));
  const raw = new Database(older);
  raw.pragma(`user_version = ${SCHEMA_GENERATION - 1}`);
  raw.close();
  const olderBefore = sha(older);
  assert.throws(() => new SqliteStore({ location: older, parentHold: hold }), HeldOpenRefusedError);
  assert.equal(sha(older), olderBefore);

  // Not in WAL mode: the switch would be a write.
  const plain = freshBook(join(dir, 'plain.db'));
  const p = new Database(plain);
  p.pragma('journal_mode = DELETE');
  p.close();
  const plainBefore = sha(plain);
  assert.throws(() => new SqliteStore({ location: plain, parentHold: hold }), HeldOpenRefusedError);
  assert.equal(sha(plain), plainBefore);

  // No file: a held repair never creates a book.
  const none = join(dir, 'none.db');
  assert.throws(() => new SqliteStore({ location: none, parentHold: hold }));
  assert.throws(() => readFileSync(none), /ENOENT/);
  rmSync(dir, { recursive: true, force: true });
});
