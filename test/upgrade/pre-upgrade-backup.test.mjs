// @ts-check
/**
 * THE COPY BEFORE A DATABASE UPGRADE.
 *
 * A host (`till up`, `till mcp`, `till serve`) opens the real book through `makeApiDeps`. When that book
 * was written by an older TILL, opening it migrates it, and an older TILL then refuses the file. So the
 * store calls the host back at the last moment the old book is still the old book
 * (`SqliteStoreOptions.beforeUpgrade`), and the host saves a copy (`hostBeforeUpgrade` in
 * `api/pre-upgrade-backup.ts`, which calls the copy in `core/store/pre-upgrade-backup.ts`). These
 * tests use the generation 19 book a published release wrote (`books/1.0.0-beta.5.sql.gz`): invented
 * data, rebuilt here from its SQL export. The other place that takes a copy, a mandate copy into an
 * environment, is tested with the copy itself (`test/landscape/copy.test.mjs`).
 *
 * What is held:
 *  - the copy exists before the migration, at the OLD generation, and holds exactly the old book;
 *  - taking it changes neither the book file nor its WAL;
 *  - the book still upgrades, and a second start writes no second copy;
 *  - when the copy cannot be written the book is NOT upgraded (the default), and the two other choices
 *    of `TILL_PRE_UPGRADE_BACKUP` do what they say;
 *  - a book whose writer died mid-transaction gets its copy too (critic R1 F3);
 *  - a new book, a current book, an in-memory book and a book held by a server upgrade get no copy, and the
 *    host reads the hold, the backup folder and the choice from one environment;
 *  - nothing in the copy folder is ever deleted, except this module's own abandoned work (critic R1 F1, F6);
 *  - an opener that is not a host never upgrades a book: the bank worker refuses (critic R2 N1).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';

import Database from 'better-sqlite3';

import { makeApiDeps } from '../../dist/api/mcp.js';
import { startUp } from '../../dist/api/up.js';
import { resetDeliveryRuntime } from '../../dist/api/runtime-state.js';
import { runBankSyncJob } from '../../dist/api/bank-sync-worker.js';
import { hostBeforeUpgrade } from '../../dist/api/pre-upgrade-backup.js';
import { ABANDONED_AFTER_MS, backupBeforeUpgrade, PreUpgradeBackupError, PRE_UPGRADE_DIR, proveCopy, sha256OfFile } from '../../dist/core/store/pre-upgrade-backup.js';
import { BookUpgradeRefusedError, refuseUpgrade, upgradeOfThrowawayCopy } from '../../dist/core/store/generation.js';
import { SCHEMA_GENERATION } from '../../dist/core/store/schema.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { bookDigest, restoreBook } from './lib/book-sql.mjs';

const BOOKS = new URL('./books/', import.meta.url);
const RELEASE = '1.0.0-beta.5';
const SQL = gunzipSync(readFileSync(new URL(`${RELEASE}.sql.gz`, BOOKS))).toString('utf8');
const NOTE = JSON.parse(readFileSync(new URL(`${RELEASE}.json`, BOOKS), 'utf8'));
const OLD = 19;
const DRIVER = createRequire(import.meta.url).resolve('better-sqlite3');

/** A folder with the old book in it. WAL mode is how a running TILL leaves it. */
function oldBook(/** @type {import('node:test').TestContext} */ t, mode = 'WAL') {
  const dir = mkdtempSync(join(tmpdir(), 'till-preupgrade-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const book = join(dir, 'till.db');
  const raw = new Database(book);
  restoreBook(raw, SQL);
  raw.pragma(`journal_mode = ${mode}`);
  const digest = bookDigest(raw);
  raw.close();
  return { dir, book, backupDir: join(dir, 'backups'), digest };
}

/** A backup folder that cannot be made: a FILE sits where it should be. */
function blockedDir(/** @type {string} */ dir) {
  const blocked = join(dir, 'blocked');
  writeFileSync(blocked, 'not a folder');
  return blocked;
}

const stateOf = (/** @type {string} */ file) => {
  const db = new Database(file, { readonly: true });
  try {
    return { digest: bookDigest(db), generation: Number(db.pragma('user_version', { simple: true })) };
  } finally {
    db.close();
  }
};

const bytesOf = (/** @type {string} */ file) => (existsSync(file) ? createHash('sha256').update(readFileSync(file)).digest('hex') : null);

const entriesIn = (/** @type {string} */ backupDir) => {
  const root = join(backupDir, PRE_UPGRADE_DIR);
  return existsSync(root) ? readdirSync(root).sort() : [];
};

/** Run `fn` with these environment variables, then put the old ones back. */
async function withEnv(/** @type {Record<string, string | undefined>} */ vars, /** @type {() => unknown} */ fn) {
  const before = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    await fn();
  } finally {
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

/** The host's environment for one test: its own backup folder, the default choice, no hold. */
const host = (/** @type {string} */ backupDir, /** @type {Record<string, string | undefined>} */ more = {}) => ({
  TILL_BACKUP_DIR: backupDir,
  TILL_PRE_UPGRADE_BACKUP: undefined,
  TILL_HOLD_FILE: undefined,
  ...more,
});

const quiet = { log: () => {} };

test('the fixture is an older book: generation 19, below this build', () => {
  assert.equal(NOTE.schemaGeneration, OLD);
  assert.ok(OLD < SCHEMA_GENERATION);
});

test('a host that opens an older book saves a copy of it first, at the old generation, and then upgrades', async (t) => {
  const { book, backupDir, digest } = oldBook(t);
  await withEnv(host(backupDir), () => {
    const { store } = makeApiDeps(book);
    try {
      assert.equal(Number(store.db.pragma('user_version', { simple: true })), SCHEMA_GENERATION, 'the book was upgraded');
    } finally {
      store.close();
    }
  });
  const copies = entriesIn(backupDir);
  assert.equal(copies.length, 1, 'one copy was saved, and no unfinished work is left beside it');
  const folder = copies[0] ?? '';
  assert.match(folder, /^\d{8}T\d{6}Z-generation-19$/, 'the folder names the time and the generation it holds');
  const copy = join(backupDir, PRE_UPGRADE_DIR, folder, 'till.db');
  const got = stateOf(copy);
  assert.equal(got.generation, OLD, 'the copy is the book BEFORE the upgrade');
  assert.equal(got.digest, digest, 'the copy holds exactly the old book: every table, row, index, trigger and view');
  assert.equal(got.digest, NOTE.bookDigest, 'and that is the book the release wrote');
  const note = JSON.parse(readFileSync(join(backupDir, PRE_UPGRADE_DIR, folder, 'note.json'), 'utf8'));
  assert.equal(note.fromGeneration, OLD);
  assert.equal(note.toGeneration, SCHEMA_GENERATION);
  assert.equal(note.file, 'till.db');
  assert.equal(note.sha256, bytesOf(copy), 'the note carries the checksum of the copy as it lies on disk');
  assert.equal(sha256OfFile(copy), bytesOf(copy), 'read in pieces, the checksum is the same');
});

test('the store calls the host once, before it changes anything, and only for a book it is about to upgrade', (t) => {
  const { dir, book } = oldBook(t, 'DELETE');
  const before = bytesOf(book);
  /** @type {unknown[]} */
  const calls = [];
  const store = new SqliteStore({
    location: book,
    beforeUpgrade: (b) => {
      calls.push(b);
      // nothing of this open has reached the file yet: not the WAL switch, not a schema statement, not the marker
      assert.equal(bytesOf(book), before, 'the book file is byte for byte what it was');
      assert.equal(existsSync(`${book}-wal`), false, 'and it has not been switched to WAL');
    },
  });
  assert.deepEqual(calls, [{ location: book, generation: OLD }]);
  assert.equal(Number(store.db.pragma('user_version', { simple: true })), SCHEMA_GENERATION);
  store.close();
  // the upgraded book is current, a new file is new, a memory book is no file: none of them calls
  const never = () => assert.fail('called for a book that is not being upgraded');
  new SqliteStore({ location: book, beforeUpgrade: never }).close();
  new SqliteStore({ location: join(dir, 'new.db'), beforeUpgrade: never }).close();
  new SqliteStore({ beforeUpgrade: never }).close();
  // a database file with no schema at all is a book about to be created, whatever its marker says
  const bare = join(dir, 'bare.db');
  const raw = new Database(bare);
  raw.pragma('journal_mode = WAL');
  raw.close();
  new SqliteStore({ location: bare, beforeUpgrade: never }).close();
});

test('a host that refuses in the callback leaves the book at its generation, holding what it held', (t) => {
  for (const mode of ['WAL', 'DELETE']) {
    const { book, digest } = oldBook(t, mode);
    const before = bytesOf(book);
    assert.throws(
      () =>
        new SqliteStore({
          location: book,
          beforeUpgrade: () => {
            throw new Error('no copy, no upgrade');
          },
        }),
      /no copy, no upgrade/,
    );
    // the refused open let go of the file: while a connection is open on a WAL book its `-shm` exists
    assert.equal(existsSync(`${book}-shm`), false, `${mode}: the refused open closed its connection`);
    assert.equal(existsSync(`${book}-wal`), false, `${mode}: and left no write-ahead log behind`);
    assert.deepEqual(stateOf(book), { digest, generation: OLD }, `${mode}: not upgraded, nothing lost`);
    assert.equal(bytesOf(book), before, `${mode}: the book file is byte for byte what it was`);
  }
});

test('a second start writes no second copy, and neither does a book that is new, current or in memory', async (t) => {
  const { dir, book, backupDir } = oldBook(t);
  await withEnv(host(backupDir), () => {
    makeApiDeps(book).store.close();
    assert.equal(entriesIn(backupDir).length, 1);
    makeApiDeps(book).store.close();
    assert.equal(entriesIn(backupDir).length, 1, 'the upgraded book is current: nothing to save');
    makeApiDeps(join(dir, 'brand-new.db')).store.close();
    makeApiDeps().store.close();
    makeApiDeps(':memory:').store.close();
    assert.equal(entriesIn(backupDir).length, 1, 'a new book and an in-memory book have nothing to save');
  });
  // and a current or a new book never meets the refusal, even where no copy could be written
  await withEnv(host(blockedDir(dir)), () => {
    makeApiDeps(book).store.close();
    makeApiDeps(join(dir, 'another-new.db')).store.close();
  });
});

test('the copy holds what a running TILL committed and never checkpointed, and taking it changes neither the book nor its WAL', (t) => {
  const { book, backupDir } = oldBook(t);
  // another process has the book open and has written since the last checkpoint: the row is in the WAL
  const other = new Database(book);
  try {
    other.pragma('wal_autocheckpoint = 0');
    other.exec("CREATE TABLE zz_marker (v TEXT); INSERT INTO zz_marker VALUES ('written by a running TILL')");
    // a table without a declared key, with gaps in its rowids: the copy must keep every row under its rowid
    other.exec("CREATE TABLE zz_rows (v TEXT); INSERT INTO zz_rows VALUES ('a'), ('b'), ('c'), ('d'), ('e'); DELETE FROM zz_rows WHERE v IN ('b', 'd'); INSERT INTO zz_rows (rowid, v) VALUES (900, 'z')");
    const rowsBefore = other.prepare('SELECT rowid, v FROM zz_rows ORDER BY rowid').all();
    const before = { main: bytesOf(book), wal: bytesOf(`${book}-wal`) };
    assert.ok(before.wal !== null && readFileSync(`${book}-wal`).length > 0, 'premise: the row sits in the WAL');
    const out = backupBeforeUpgrade(book, OLD, { backupDir, env: {}, ...quiet });
    assert.equal(out.taken, true);
    assert.deepEqual({ main: bytesOf(book), wal: bytesOf(`${book}-wal`) }, before, 'the copy was read, never written: no checkpoint, no byte moved');
    const db = new Database(/** @type {{ path: string }} */ (out).path, { readonly: true });
    try {
      assert.equal(db.prepare('SELECT v FROM zz_marker').pluck().get(), 'written by a running TILL');
      assert.deepEqual(db.prepare('SELECT rowid, v FROM zz_rows ORDER BY rowid').all(), rowsBefore, 'every row sits under the rowid it had');
      assert.equal(db.pragma('integrity_check', { simple: true }), 'ok');
    } finally {
      db.close();
    }
  } finally {
    other.close();
  }
});

test('when the copy cannot be written, the book is not upgraded and not changed (the default)', async (t) => {
  const { dir, book, digest } = oldBook(t);
  const before = bytesOf(book);
  const blocked = blockedDir(dir);
  await withEnv(host(blocked), () => {
    assert.throws(
      () => makeApiDeps(book),
      (e) => {
        assert.ok(e instanceof PreUpgradeBackupError);
        assert.equal(e.code, 'pre_upgrade_backup_failed');
        assert.match(e.message, /not upgraded/);
        assert.match(e.message, /TILL_PRE_UPGRADE_BACKUP=off/, 'the message names the way to go ahead without a copy');
        assert.ok(e.message.includes(blocked), 'and the folder it could not write');
        return true;
      },
    );
  });
  assert.deepEqual(stateOf(book), { digest, generation: OLD }, 'the refused book stays at its generation and holds what it held');
  assert.equal(bytesOf(book), before, 'byte for byte');
});

test('TILL_PRE_UPGRADE_BACKUP=try upgrades when the copy fails; =off takes none; an unknown value means the default', async (t) => {
  const a = oldBook(t);
  const blockedA = blockedDir(a.dir);
  /** @type {string[]} */
  const lines = [];
  const tried = backupBeforeUpgrade(a.book, OLD, { backupDir: blockedA, env: { TILL_PRE_UPGRADE_BACKUP: 'try' }, log: (l) => lines.push(l) });
  assert.equal(tried.taken, false);
  assert.equal(/** @type {{ why: string }} */ (tried).why, 'failed');
  assert.ok(lines.some((l) => /no copy/i.test(l)), 'going ahead without a copy is said out loud');
  await withEnv(host(blockedA, { TILL_PRE_UPGRADE_BACKUP: 'try' }), () => {
    const { store } = makeApiDeps(a.book);
    assert.equal(Number(store.db.pragma('user_version', { simple: true })), SCHEMA_GENERATION);
    store.close();
  });

  const b = oldBook(t);
  /** @type {string[]} */
  const offLines = [];
  const off = backupBeforeUpgrade(b.book, OLD, { backupDir: b.backupDir, env: { TILL_PRE_UPGRADE_BACKUP: ' OFF ' }, log: (l) => offLines.push(l) });
  assert.deepEqual(off, { taken: false, why: 'off' });
  assert.deepEqual(entriesIn(b.backupDir), []);
  assert.ok(offLines.some((l) => /no copy/i.test(l)), 'upgrading with no copy is said out loud too');

  const blockedB = blockedDir(b.dir);
  assert.throws(() => backupBeforeUpgrade(b.book, OLD, { backupDir: blockedB, env: { TILL_PRE_UPGRADE_BACKUP: 'sometimes' }, ...quiet }), PreUpgradeBackupError);
  assert.throws(() => backupBeforeUpgrade(b.book, OLD, { backupDir: blockedB, env: { TILL_PRE_UPGRADE_BACKUP: '' }, ...quiet }), PreUpgradeBackupError);
});

test('a book held by a server upgrade gets no second copy from the host: till-server took its own before it started this TILL', (t) => {
  const { dir, book, backupDir, digest } = oldBook(t);
  const hold = join(dir, '.till-hold');
  writeFileSync(hold, '');
  const env = { TILL_HOLD_FILE: hold, TILL_BACKUP_DIR: backupDir };
  // through the store, as a host opens it: the held book upgrades, and the host writes no copy
  const store = new SqliteStore({ location: book, beforeUpgrade: hostBeforeUpgrade(env) });
  store.close();
  assert.equal(stateOf(book).generation, SCHEMA_GENERATION);
  assert.deepEqual(entriesIn(backupDir), []);
  // a hold file that is configured and absent is the everyday case on a server: the copy is taken
  rmSync(hold);
  const second = oldBook(t);
  const env2 = { TILL_HOLD_FILE: hold, TILL_BACKUP_DIR: second.backupDir };
  hostBeforeUpgrade(env2)({ location: second.book, generation: OLD });
  const [folder] = entriesIn(second.backupDir);
  assert.match(folder ?? '', /-generation-19$/);
  assert.deepEqual(stateOf(join(second.backupDir, PRE_UPGRADE_DIR, folder ?? '', 'till.db')), { digest, generation: OLD });
});

test('the host reads the hold, the backup folder and the choice from ONE environment, never half from the process', async (t) => {
  const { dir, book, backupDir } = oldBook(t);
  const blocked = blockedDir(dir);
  // The process says "no copy needed" and names a folder that works; the environment handed to the host
  // names a folder that cannot be made and no choice. The host must refuse: it reads its own environment.
  await withEnv({ TILL_PRE_UPGRADE_BACKUP: 'off', TILL_BACKUP_DIR: backupDir, TILL_HOLD_FILE: undefined }, () => {
    assert.throws(() => hostBeforeUpgrade({ TILL_BACKUP_DIR: blocked })({ location: book, generation: OLD }), PreUpgradeBackupError);
    assert.deepEqual(entriesIn(backupDir), [], 'and nothing went to the folder the process named');
    // The other way round: the handed environment has a working folder, the process a blocked one.
    process.env.TILL_BACKUP_DIR = blocked;
    delete process.env.TILL_PRE_UPGRADE_BACKUP;
    hostBeforeUpgrade({ TILL_BACKUP_DIR: backupDir })({ location: book, generation: OLD });
    assert.equal(entriesIn(backupDir).length, 1);
  });
});

test('a book whose writer died mid-transaction is copied as it was last committed, and then upgraded', async (t) => {
  // a writer with a tiny cache spills pages into the main file, then dies: a hot rollback journal is left,
  // and only a writable open may roll it back (a read-only look cannot read this book at all)
  const crashInto = (/** @type {string} */ book) => {
    const child = `
      const D = require(${JSON.stringify(DRIVER)});
      const db = new D(${JSON.stringify(book)});
      db.pragma('cache_size = 2');
      db.exec('BEGIN');
      db.exec('CREATE TABLE zz_junk (v BLOB)');
      for (let i = 0; i < 400; i += 1) db.prepare('INSERT INTO zz_junk VALUES (randomblob(4000))').run();
      process.kill(process.pid, 'SIGKILL');`;
    spawnSync(process.execPath, ['-e', child]);
    assert.equal(existsSync(`${book}-journal`), true, 'premise: a hot journal is left behind');
    assert.throws(() => stateOf(book), 'premise: a read-only connection cannot read this book');
  };

  // no copy can be written: the default refuses, and the book is not upgraded
  const first = oldBook(t, 'DELETE');
  crashInto(first.book);
  await withEnv(host(blockedDir(first.dir)), () => {
    assert.throws(() => makeApiDeps(first.book), PreUpgradeBackupError);
  });
  assert.deepEqual(stateOf(first.book), { digest: first.digest, generation: OLD }, 'refused: rolled back to its last commit, as every opener must, and not upgraded');

  // a copy can be written: it is taken first, and it is the last committed book
  const second = oldBook(t, 'DELETE');
  crashInto(second.book);
  await withEnv(host(second.backupDir), () => {
    const { store } = makeApiDeps(second.book);
    assert.equal(Number(store.db.pragma('user_version', { simple: true })), SCHEMA_GENERATION, 'the book was upgraded');
    store.close();
  });
  const copies = entriesIn(second.backupDir);
  assert.equal(copies.length, 1, 'and it was copied first');
  assert.deepEqual(
    stateOf(join(second.backupDir, PRE_UPGRADE_DIR, copies[0] ?? '', 'till.db')),
    { digest: second.digest, generation: OLD },
    'the copy is the last committed book, without the dead writer`s half transaction',
  );
});

test('nothing in the copy folder is ever deleted, whatever it is called; only abandoned work of this module goes', (t) => {
  const { book, backupDir } = oldBook(t);
  const root = join(backupDir, PRE_UPGRADE_DIR);
  mkdirSync(root, { recursive: true });
  // copies of this and of other books, older and (by a clock that ran ahead) newer than now
  const others = ['20260101T000000Z-generation-7', '20260201T000000Z-generation-7', '20260301T000000Z-generation-10', '20260401T000000Z-generation-19', '20991231T235959Z-generation-19'];
  for (const name of others) {
    mkdirSync(join(root, name));
    writeFileSync(join(root, name, 'till.db'), `the only way back for ${name}`);
  }
  mkdirSync(join(root, 'my own folder'));
  writeFileSync(join(root, 'readme.txt'), 'mine');
  writeFileSync(join(backupDir, 'unrelated.tillbackup'), 'mine too');
  // unfinished work: one whose writer is gone, one of a live process, one that is not this module's
  const gone = spawnSync(process.execPath, ['-e', '']).pid;
  mkdirSync(join(root, `.tmp-${gone}-0a1b2c3d4e5f`));
  writeFileSync(join(root, `.tmp-${gone}-0a1b2c3d4e5f`, 'till.db'), 'half a copy');
  const longAgo = new Date(Date.now() - ABANDONED_AFTER_MS - 60_000);
  utimesSync(join(root, `.tmp-${gone}-0a1b2c3d4e5f`), longAgo, longAgo);
  // the same dead pid, touched just now: on a folder two computers share this is the other one's copy in progress
  mkdirSync(join(root, `.tmp-${gone}-ffffffffffff`));
  mkdirSync(join(root, `.tmp-${process.ppid}-0a1b2c3d4e5f`));
  mkdirSync(join(root, '.tmp-notes'));

  const now = new Date('2026-12-11T20:00:00Z');
  const first = backupBeforeUpgrade(book, OLD, { backupDir, env: { TILL_UPGRADE_KEEP_BACKUPS: '1' }, now, ...quiet });
  const second = backupBeforeUpgrade(book, OLD, { backupDir, env: {}, now, ...quiet });
  assert.equal(first.taken && second.taken, true);
  assert.deepEqual(
    entriesIn(backupDir),
    [`.tmp-${gone}-ffffffffffff`, `.tmp-${process.ppid}-0a1b2c3d4e5f`, '.tmp-notes', ...others, '20261211T200000Z-generation-19', '20261211T200000Z-generation-19-2', 'my own folder', 'readme.txt'].sort(),
    'every copy and every foreign entry is still there; two copies in one second each have their own folder',
  );
  for (const name of others) assert.equal(readFileSync(join(root, name, 'till.db'), 'utf8'), `the only way back for ${name}`);
  for (const out of [first, second]) assert.equal(stateOf(/** @type {{ path: string }} */ (out).path).generation, OLD, 'the path the answer names holds the copy');
  assert.ok(existsSync(join(backupDir, 'unrelated.tillbackup')));
});

test('the proof refuses a copy that is damaged or at another generation, and names a book another TILL already upgraded', (t) => {
  const { dir, book } = oldBook(t, 'DELETE');
  assert.equal(proveCopy(book, OLD), 'ok');
  assert.throws(() => proveCopy(book, 7), /generation 19, the book was at 7/);
  // damaged: bytes in the middle of the file are overwritten
  const damaged = join(dir, 'damaged.db');
  const bytes = readFileSync(book);
  bytes.fill(0xff, 8192, 8192 + 4096 * 6);
  writeFileSync(damaged, bytes);
  assert.throws(() => proveCopy(damaged, OLD));
  // upgraded meanwhile: the copy is at this build's generation, so there is no old book to keep
  new SqliteStore({ location: book }).close();
  assert.equal(proveCopy(book, OLD), 'current');
});

test('the copy is proven before the upgrade may go ahead: a copy that fails the proof is a refusal and leaves nothing behind', (t) => {
  const { book, backupDir, digest } = oldBook(t);
  // the caller says generation 7; the copy SQLite wrote is at 19. Only the proof inside the copy step can notice.
  assert.throws(
    () => backupBeforeUpgrade(book, 7, { backupDir, env: {}, ...quiet }),
    (e) => e instanceof PreUpgradeBackupError && /the copy is at generation 19, the book was at 7/.test(e.message),
  );
  assert.deepEqual(entriesIn(backupDir), [], 'no folder is left: not a finished one, not an unfinished one');
  const tried = backupBeforeUpgrade(book, 7, { backupDir, env: { TILL_PRE_UPGRADE_BACKUP: 'try' }, ...quiet });
  assert.equal(tried.taken, false);
  assert.equal(/** @type {{ why: string }} */ (tried).why, 'failed');
  assert.deepEqual(entriesIn(backupDir), []);
  assert.deepEqual(stateOf(book), { digest, generation: OLD });
});

test('an opener that is not a host never upgrades a book: the bank worker refuses an older one', async (t) => {
  const { book, backupDir, digest } = oldBook(t);
  const before = bytesOf(book);
  await withEnv(host(backupDir), async () => {
    for (const kind of /** @type {const} */ (['activation_check', 'bank_sync'])) {
      const result = await runBankSyncJob({ kind, dbPath: book, input: { workspaceId: 'ws_none', connectionId: 'none' }, actor: 'test' });
      assert.equal(result.ok, false, kind);
      const text = JSON.stringify(result);
      assert.match(text, /sync_worker_failed/, kind);
      assert.match(text, /book_upgrade_refused/, `${kind}: the answer names why`);
      assert.match(text, /never upgrades a book/, `${kind}: and says it in words`);
    }
  });
  assert.deepEqual(stateOf(book), { digest, generation: OLD }, 'the book is still the old book');
  assert.equal(bytesOf(book), before, 'byte for byte');
  assert.deepEqual(entriesIn(backupDir), [], 'and the worker took no copy: that is the host`s work');

  // the two answers an opener that is not a host may give
  assert.throws(() => new SqliteStore({ location: book, beforeUpgrade: refuseUpgrade('A test') }), (e) => e instanceof BookUpgradeRefusedError && e.bookGeneration === OLD && e.path === book);
  assert.deepEqual(stateOf(book), { digest, generation: OLD });
  new SqliteStore({ location: book, beforeUpgrade: upgradeOfThrowawayCopy }).close();
  assert.equal(stateOf(book).generation, SCHEMA_GENERATION, 'a throwaway copy is simply upgraded');
});

test('a backup folder without write permission is a refusal', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, (t) => {
  const { dir, book } = oldBook(t);
  const ro = join(dir, 'ro-backups');
  mkdirSync(ro);
  chmodSync(ro, 0o500);
  try {
    assert.throws(() => backupBeforeUpgrade(book, OLD, { backupDir: ro, env: {}, ...quiet }), PreUpgradeBackupError);
  } finally {
    chmodSync(ro, 0o700);
  }
});

test('till up on an adopted book tells the person the copy failed; it does not show the book as unreachable', async (t) => {
  const { dir, book, digest } = oldBook(t);
  const supportDir = join(dir, 'support');
  mkdirSync(supportDir);
  const pinned = process.env.TILL_DB_PATH;
  delete process.env.TILL_DB_PATH;
  t.after(() => {
    if (pinned !== undefined) process.env.TILL_DB_PATH = pinned;
  });
  const start = () => startUp({ dbPath: book, adoptedBook: { path: book }, host: '127.0.0.1', port: 0, supportDir, studioDir: null, open: false, tickMs: 60_000, openUrl: () => {}, log: () => {} });
  resetDeliveryRuntime();
  await withEnv(host(blockedDir(dir)), async () => {
    // a start that comes up here is the regression: close it, so the test fails instead of hanging on its server
    /** @type {unknown} */
    let outcome;
    try {
      const up = await start();
      if (up.started) await up.close();
      outcome = 'started';
    } catch (e) {
      outcome = e;
    }
    assert.ok(outcome instanceof PreUpgradeBackupError, `till up must pass the refusal through, got: ${String(outcome)}`);
  });
  assert.deepEqual(stateOf(book), { digest, generation: OLD });
  // the single-instance lock was let go: the next start, with a folder that can be written, comes up on the upgraded book
  resetDeliveryRuntime();
  await withEnv(host(join(dir, 'backups')), async () => {
    const handle = await start();
    assert.equal(handle.started, true);
    if (handle.started) await handle.close();
  });
  assert.equal(stateOf(book).generation, SCHEMA_GENERATION);
  assert.equal(entriesIn(join(dir, 'backups')).length, 1);
});
