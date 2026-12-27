// A killed restore, try, backup or receipts folder leaves a copy of a book behind: the next one, and the next start,
// clear it away. Only what this module could have made goes. Everything here is invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chownSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import { getAction } from '../../dist/api/registry.js';
import { makeApiDeps } from '../../dist/api/mcp.js';
import { takeRepairBackup } from '../../dist/api/repair-install-host.js';
import { makeBookScratch, makeUnfinished, sweepBookLeftovers } from '../../dist/core/data/bookScratch.js';
import { fixture } from '../api/conformance-contract.mjs';

// A temporary folder of this file's own: other test files restore books at the same moment.
const own = mkdtempSync(join(tmpdir(), 'till-book-scratch-test-'));
process.env.TMPDIR = own;
process.on('exit', () => rmSync(own, { recursive: true, force: true }));

/** How this computer (and container) marks its folders, read from one it makes. */
const HERE = basename(makeBookScratch('try')).split('-')[2];
const ELSEWHERE = HERE === '00000000' ? '11111111' : '00000000';

const HOUR = 60 * 60 * 1000;
/** The number of a process that has ended. */
const gone = spawnSync(process.execPath, ['-e', '']).pid;

function lay(root, name, ageMs = 0) {
  const dir = join(root, name);
  mkdirSync(join(dir, 'files'), { recursive: true });
  writeFileSync(join(dir, 'data.sqlite'), 'the invented book of Muster AG');
  writeFileSync(join(dir, 'files', 'a.pdf'), 'an invented receipt');
  const at = new Date(Date.now() - ageMs);
  utimesSync(dir, at, at);
  return dir;
}
const ok = (r) => (assert.equal(r.ok, true, JSON.stringify(r).slice(0, 400)), r);
const clean = () => { for (const f of readdirSync(own)) rmSync(join(own, f), { recursive: true, force: true }); };

test('what a dead process left goes at once, what a living one is working in stays', () => {
  clean();
  const dead = [lay(own, `till-restore-${HERE}-${gone}-aB3xY9`), lay(own, `till-try-${HERE}-${gone}-aB3xY9`)];
  const alive = [lay(own, `till-restore-${HERE}-${process.ppid}-aB3xY9`), lay(own, `till-try-${HERE}-${process.pid}-aB3xY9`)];
  sweepBookLeftovers();
  assert.deepEqual(dead.map(existsSync), [false, false]);
  assert.deepEqual(alive.map(existsSync), [true, true]);
});

test('a process that is really killed leaves its copy, and the next start takes it away', () => {
  clean();
  const code = `import { writeFileSync } from 'node:fs'; import { makeBookScratch } from '${new URL('../../dist/core/data/bookScratch.js', import.meta.url).href}';
    writeFileSync(makeBookScratch('restore') + '/data.sqlite', 'the invented book'); process.kill(process.pid, 'SIGKILL'); setInterval(() => {}, 1000);`;
  spawnSync(process.execPath, ['--input-type=module', '-e', code], { env: { ...process.env, TMPDIR: own } });
  assert.equal(readdirSync(own).filter((f) => f.startsWith('till-restore-')).length, 1, 'the kill left the copy');
  makeApiDeps(':memory:').store.db.close();
  assert.deepEqual(readdirSync(own), []);
});

test('a container that shares the temporary folder has its own numbers: what looks dead there keeps an hour', () => {
  clean();
  const names = [`till-restore-${ELSEWHERE}-${gone}`, `till-try-${ELSEWHERE}-${process.pid}`];
  const fresh = names.map((n) => lay(own, `${n}-aB3xY9`, HOUR / 2));
  const old = names.map((n) => lay(own, `${n}-zzzzzz`, 3 * HOUR));
  sweepBookLeftovers();
  assert.deepEqual([...fresh, old[0]].map(existsSync), [true, true, false]);
});

test('a folder this process made is never a leftover, whatever the clock says', () => {
  clean();
  const mine = [makeBookScratch('try'), makeBookScratch('restore')];
  for (const dir of mine) utimesSync(dir, new Date(0), new Date(0));
  sweepBookLeftovers();
  assert.deepEqual(mine.map(existsSync), [true, true]);
});

test('the folder of another account stays', { skip: process.getuid?.() !== 0 && 'only root can hand a folder over' }, () => {
  clean();
  const dir = lay(own, `till-restore-${HERE}-${gone}-aB3xY9`, 30 * 24 * HOUR);
  chownSync(dir, 12345, 12345);
  sweepBookLeftovers();
  assert.equal(existsSync(dir), true);
});

test('a process we may not signal lives', { skip: (process.platform === 'win32' || process.getuid?.() === 0) && 'root may signal every process' }, () => {
  clean();
  const dir = lay(own, `till-restore-${HERE}-1-aB3xY9`, 2 * HOUR);
  sweepBookLeftovers();
  assert.equal(existsSync(dir), true);
});

test('a number used again hides nothing: our own from before this start, and any other after a week', () => {
  clean();
  const before = lay(own, `till-restore-${HERE}-${process.pid}-aB3xY9`, process.uptime() * 1000 + 60_000);
  const other = lay(own, `till-restore-${HERE}-${process.ppid}-aB3xY9`, 6 * 24 * HOUR);
  const otherOld = lay(own, `till-restore-${HERE}-${process.ppid}-zzzzzz`, 8 * 24 * HOUR);
  sweepBookLeftovers();
  assert.deepEqual([before, other, otherOld].map(existsSync), [false, true, false]);
});

test('the name an older TILL gave carries no process: a day decides', () => {
  clean();
  const fresh = lay(own, 'till-restore-aB3xY9', 23 * HOUR);
  const old = [lay(own, 'till-restore-zzzzzz', 25 * HOUR), lay(own, 'till-try-zzzzzz', 25 * HOUR)];
  sweepBookLeftovers();
  assert.deepEqual([fresh, ...old].map(existsSync), [true, false, false]);
});

test('nothing else is touched: other names, a file, a link and what it points to', () => {
  clean();
  const others = ['till-restore-', `till-restore-${HERE}-${gone}-aB3xY9-notes`, `my-till-restore-${HERE}-${gone}-aB3xY9`, 'till-restored-aB3xY9', `.tmp-${gone}-aB3xY9`].map((n) => lay(own, n, 48 * HOUR));
  const file = join(own, `till-restore-${HERE}-${gone}-ffffff`);
  writeFileSync(file, 'a file');
  const target = lay(own, 'papers', 48 * HOUR);
  const link = join(own, `till-try-${HERE}-${gone}-llllll`);
  symlinkSync(target, link);
  // A link INSIDE a leftover goes with it; what it points to stays.
  symlinkSync(target, join(lay(own, `till-try-${HERE}-${gone}-iiiiii`), 'link'));
  sweepBookLeftovers();
  for (const path of [...others, file, join(target, 'data.sqlite')]) assert.equal(existsSync(path), true, path);
  assert.equal(lstatSync(link).isSymbolicLink(), true);
  assert.equal(existsSync(join(own, `till-try-${HERE}-${gone}-iiiiii`)), false);
});

test('a folder of our own is private, carries our number, and a sweep beside it leaves it', () => {
  clean();
  const dir = makeBookScratch('restore');
  assert.match(dir, new RegExp(`till-restore-[0-9a-f]{8}-${process.pid}-[A-Za-z0-9]{6}$`));
  if (process.platform !== 'win32') assert.equal(lstatSync(dir).mode & 0o777, 0o700);
  makeBookScratch('try');
  sweepBookLeftovers();
  assert.equal(readdirSync(own).length, 2);
});

test('a restore, a try and a start clear what a killed one left, and leave nothing themselves', () => {
  clean();
  const fx = fixture();
  let n = 0;
  const S = (verb, input = {}) => ok(getAction(verb).run({ ...fx.deps, actor: 'studio' }, { workspaceId: fx.workspaceId, idempotencyKey: `bs-${++n}`, ...input }));
  const { backupId, artifactRef } = S('create_backup');
  clean();
  const acts = {
    restore: () => S('restore_backup', { source: artifactRef, newWorkspaceName: 'Muster zurück', confirmed: true }),
    try: () => S('try_backup', { backupId }),
    start: () => makeApiDeps(':memory:').store.db.close(),
  };
  for (const [name, act] of Object.entries(acts)) {
    lay(own, `till-restore-${HERE}-${gone}-aB3xY9`);
    lay(own, `till-try-${HERE}-${gone}-aB3xY9`);
    act();
    assert.deepEqual(readdirSync(own).filter((f) => /^till-(restore|try)-/.test(f)), [], name);
  }
});

test('in a backup folder a dead process keeps its hour: another computer may be at work there', () => {
  clean();
  const root = join(own, 'backups');
  mkdirSync(root);
  const fresh = lay(root, `.tmp-${gone}-aB3xY9`, HOUR / 2);
  const old = lay(root, `.tmp-${gone}-zzzzzz`, 2 * HOUR);
  const alive = lay(root, `.tmp-${process.ppid}-aB3xY9`, 2 * HOUR);
  const foreign = [lay(root, '.tmp-aB3xY9', 48 * HOUR), lay(root, '.tmp-notes', 48 * HOUR), join(root, '.tmp-empty0'), lay(root, 'backup_1.tillbackup', 48 * HOUR)];
  // An older TILL wrote no number: only what holds a backup's own files, and nothing else, is surely its work.
  const half = join(root, '.tmp-zzzzzz');
  mkdirSync(half);
  for (const f of ['data.sqlite', 'data.sqlite-journal', 'manifest.json']) writeFileSync(join(half, f), 'half a backup');
  utimesSync(half, new Date(0), new Date(0));
  mkdirSync(join(root, '.tmp-empty0'));
  utimesSync(join(root, '.tmp-empty0'), new Date(0), new Date(0));
  const made = makeUnfinished(root);
  assert.deepEqual([old, half].map(existsSync), [false, false]);
  for (const path of [fresh, alive, ...foreign, made]) assert.equal(existsSync(path), true, path);
});

test('a backup, a folder of receipts and the copy before a repair clear their own place first', () => {
  clean();
  const fx = fixture();
  const deps = { ...fx.deps, actor: 'studio' };
  const S = (verb, input = {}) => ok(getAction(verb).run(deps, { workspaceId: fx.workspaceId, ...input }));
  const root = join(S('create_backup', { idempotencyKey: 'one' }).artifactRef, '..');
  const left = lay(root, `.tmp-${gone}-zzzzzz`, 2 * HOUR);
  S('create_backup', { idempotencyKey: 'two' });
  assert.equal(existsSync(left), false, 'backup');

  mkdirSync(join(root, 'receipts'), { recursive: true });
  const papers = lay(join(root, 'receipts'), `.tmp-${gone}-zzzzzz`, 2 * HOUR);
  S('receipts_export', { idempotencyKey: 'three', from: '2026-01-01', to: '2026-12-31' });
  assert.equal(existsSync(papers), false, 'receipts');

  const book = join(own, 'book.db');
  makeApiDeps(book).store.db.close();
  const place = join(own, 'copies');
  const first = join(takeRepairBackup(book, place, 'one').path, '..', '..');
  // As the copies before a repair were named until now.
  const half = lay(first, `.tmp-${gone}-0a1b2c3d4e5f`, 2 * HOUR);
  takeRepairBackup(book, place, 'two');
  assert.equal(existsSync(half), false, 'repair');
  assert.equal(readdirSync(first).filter((f) => f.startsWith('.tmp-')).length, 0);
});
