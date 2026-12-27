// @ts-check
/**
 * O01 §2e: THE REAL PORTS OF THE REPAIR INSTALLER (`api/repair-install-host.ts`), each guard asked by itself, and the
 * whole order up to the switch once with a PRETEND CHILD-PROCESS LAYER: npm and the new build's proof are a recorder that
 * writes what the real ones would leave on disk. No suite starts npm, reaches a network or restarts a TILL. The one
 * real child is this build's own `prove` command on a throwaway copy of an invented book.
 *
 * Critic round 1 (26.12.2026), finding 4: these guards had no test that failed without them.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import Database from 'better-sqlite3';

import { createRepairHost, finalBackupAndProof, makeProofScratch, proveNewBuildOnCopy, repairHelperMain, runningPackageDir, stageOf, takeRepairBackup, verifyRepairBackup } from '../../dist/api/repair-install-host.js';
import { repairHostWanted } from '../../dist/api/up.js';
import { proveOnCopy, realProofIo } from '../../dist/core/releases/repairProof.js';
import { capRepairLog, readRepairState, repairDir, REPAIR_LOG_FILE } from '../../dist/core/releases/repairState.js';
import { channelOf, VERSION_LIST_URL, versionDocUrl, writeUpdateCache } from '../../dist/core/releases/updateCheck.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { refuseUpgrade } from '../../dist/core/store/generation.js';
import { SCHEMA_GENERATION } from '../../dist/core/store/schema.js';
import { TILL_PACKAGE_VERSION } from '../../dist/core/version.js';
import { getAction } from '../../dist/api/registry.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { mintWorkspace } from '../api/support.mjs';

const T0 = '2026-12-28T08:00:00.000Z';
const TEXT = 'Beispiel: Skonto wird in der MWST-Abrechnung doppelt abgezogen.';
const FIX = `${TILL_PACKAGE_VERSION}.1`;
const sha = (/** @type {string} */ file) => createHash('sha256').update(readFileSync(file)).digest('hex');

/** One book of this build with two invented companies, built once; every case works on a copy of the file. */
const TEMPLATE_DIR = mkdtempSync(join(tmpdir(), 'till-repair-host-template-'));
const TEMPLATE = join(TEMPLATE_DIR, 'till.db');
/** @type {{ a: string, b: string }} */
const WS = (() => {
  const store = new SqliteStore({ location: TEMPLATE, clock: fixedClock(T0), beforeUpgrade: refuseUpgrade('test') });
  /** @type {any} */
  const deps = { store, clock: fixedClock(T0), ids: sequenceIdGen(), actor: 'studio', embedder: true };
  const a = /** @type {any} */ (mintWorkspace(deps, 'Beispiel AG', 'ws-a'));
  const b = /** @type {any} */ (mintWorkspace(deps, 'Muster GmbH', 'ws-b'));
  for (const n of [1, 2, 3]) {
    const posted = /** @type {any} */ (getAction('post_entry')?.run(deps, { workspaceId: a.workspaceId, date: '2026-11-0' + n, source: 'manual', idempotencyKey: `e${n}`, lines: [{ account: a.accId('1020'), debit: 1000 * n }, { account: a.accId('3200'), credit: 1000 * n }] }));
    assert.equal(posted.ok, true, JSON.stringify(posted));
  }
  store.close();
  return { a: a.workspaceId, b: b.workspaceId };
})();
test.after(() => rmSync(TEMPLATE_DIR, { recursive: true, force: true }));

/** The checksum npmjs.org publishes for the invented repair, and npm's own record of what it put into a folder. */
const SUM = `sha512-${'A'.repeat(86)}==`;
const npmRecord = (/** @type {string} */ stage, /** @type {string | null} */ integrity = SUM) => writeFileSync(join(stage, 'node_modules', '.package-lock.json'), JSON.stringify({ packages: { 'node_modules/tillbooks': { version: FIX, ...(integrity === null ? {} : { integrity }) } } }));
/** What npmjs.org says: the list of versions with its tags and marks, and the document of the repair. */
const npmAnswers = (/** @type {{ tag?: string, deprecated?: unknown, dist?: unknown, warned?: string }} */ o = {}) => (/** @type {string} */ url) =>
  url === VERSION_LIST_URL
    ? { 'dist-tags': { beta: o.tag ?? FIX, latest: o.tag ?? FIX }, versions: { [TILL_PACKAGE_VERSION]: { deprecated: o.warned ?? `${TEXT} [till fix=${FIX}]` }, [FIX]: { ...('deprecated' in o ? { deprecated: o.deprecated } : {}) } } }
    : { version: FIX, till: { bookGeneration: SCHEMA_GENERATION }, dist: 'dist' in o ? o.dist : { integrity: SUM } };

/**
 * A pretend computer around the REAL host: a book file, a support folder, npm's last answer, and a child-process
 * layer that records every start and leaves on disk what the real child would.
 * @param {{ npm?: (stage: string, version: string) => { code: number | null, signal?: string }, proof?: (scratch: string) => Record<string, unknown> | null }} [o]
 */
function computer(o = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'till-repair-host-'));
  // The template's ids came from a counter that began at 1: this book goes on with ids of its own.
  const seq = sequenceIdGen();
  const ids = { next: (/** @type {string} */ prefix) => `${seq.next(prefix)}_host` };
  const dbPath = join(dir, 'till.db');
  copyFileSync(TEMPLATE, dbPath);
  const supportDir = join(dir, 'support');
  const backupDir = join(dir, 'backups');
  mkdirSync(supportDir);
  // npm names itself in the environment under an npx run; this file only has to exist.
  const npmCli = join(dir, 'npm', 'bin', 'npm-cli.js');
  mkdirSync(join(dir, 'npm', 'bin'), { recursive: true });
  writeFileSync(npmCli, '// pretend\n');
  const store = new SqliteStore({ location: dbPath, clock: fixedClock(T0), beforeUpgrade: refuseUpgrade('test') });
  /** @type {any} */
  const deps = { store, clock: fixedClock(T0), ids, actor: 'studio', embedder: true };
  let n = 0;
  const set = (/** @type {string} */ workspaceId, /** @type {string} */ key, /** @type {unknown} */ value) => {
    const said = /** @type {any} */ (getAction('settings_set')?.run(deps, { workspaceId, key, value, reason: 'Test', idempotencyKey: `set-${(n += 1)}` }));
    assert.equal(said.ok, true, `${key}: ${JSON.stringify(said)}`);
  };
  writeUpdateCache(supportDir, { installed: TILL_PACKAGE_VERSION, channel: channelOf(TILL_PACKAGE_VERSION), attemptedAt: T0, checkedAt: T0, latest: FIX, bookGeneration: SCHEMA_GENERATION, securityVersion: null, warnings: { [TILL_PACKAGE_VERSION]: `${TEXT} [till fix=${FIX}]` }, warningsCheckedAt: T0 });

  /** @type {{ file: string, args: string[], options: any }[]} */
  const spawned = [];
  /** @type {string[]} */
  const did = [];
  const entries = () => /** @type {any} */ (store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry').get()).n;
  /** @type {any} */
  const spawn = (/** @type {string} */ file, /** @type {string[]} */ args, /** @type {any} */ options) => {
    spawned.push({ file, args, options });
    const child = /** @type {any} */ (new EventEmitter());
    child.pid = 4000 + spawned.length;
    child.unref = () => undefined;
    child.stdout = Object.assign(new EventEmitter(), { setEncoding: () => undefined });
    if (args.includes('install')) {
      did.push('npm');
      const stage = args[args.indexOf('--prefix') + 1] ?? '';
      const version = (args.at(-1) ?? '').split('@').at(-1) ?? '';
      const ended = /** @type {{ code: number | null, signal?: string }} */ ((o.npm ?? ((s, v) => {
        mkdirSync(join(s, 'node_modules', 'tillbooks'), { recursive: true });
        writeFileSync(join(s, 'node_modules', 'tillbooks', 'package.json'), JSON.stringify({ name: 'tillbooks', version: v, till: { bookGeneration: SCHEMA_GENERATION } }));
        npmRecord(s);
        return { code: 0 };
      }))(stage, version));
      setImmediate(() => child.emit('exit', ended.code, ended.signal ?? null));
    } else if (args[1] === 'prove') {
      did.push('prove');
      const said = o.proof === undefined ? { version: FIX, generation: SCHEMA_GENERATION, entries: entries() } : o.proof(args[2] ?? '');
      setImmediate(() => {
        if (said !== null) child.stdout.emit('data', `${JSON.stringify(said)}\n`);
        child.emit('close', said === null ? 1 : 0);
      });
    }
    return child;
  };
  /** @type {{ state: any }} */
  const memory = { state: null };
  /** @type {any[]} */
  const handed = [];
  const worker = { runs: false };
  /** @type {string[]} */
  const asks = [];
  const feed = { answer: /** @type {(url: string) => any} */ (npmAnswers()) };
  const host = createRepairHost({
    store, supportDir, dbPath, backupDir,
    clock: fixedClock(T0), ids,
    memory,
    handOver: (run) => (did.push('hand over'), handed.push(run), true),
    workerRunning: () => worker.runs,
    served: false,
    env: { npm_execpath: npmCli, PATH: '/usr/bin', HTTPS_PROXY: 'http://proxy.example.com:8080', npm_config_registry: 'https://mirror.example.com/', BEISPIEL_TOKEN: 'geheim', ANTHROPIC_API_KEY: 'geheim' },
    releaseFeed: { getJson: async (url) => (asks.push(url), feed.answer(url)) },
    installKind: 'npx',
    spawn,
    log: () => undefined,
    listWorkspaceIds: () => /** @type {{ id: string }[]} */ (store.db.prepare('SELECT id FROM workspace WHERE archived = 0').all()).map((r) => r.id),
  });
  const start = () => host.installer.port.start({ version: FIX, actor: 'studio', now: T0, workspaceId: WS.a });
  return { asks, feed, dir, dbPath, supportDir, backupDir, npmCli, store, set, spawned, did, host, start, handed, worker, memory, run: () => readRepairState(supportDir).run, done: () => (store.close(), rmSync(dir, { recursive: true, force: true })) };
}

test('the whole order through the real ports: npm is started without a shell, as an argument array, for exactly the version', async () => {
  const c = computer();
  try {
    c.set(WS.a, 'releases.update_check', 'on');
    assert.equal(c.start().state, 'running');
    await c.host.installer.idle();
    assert.deepEqual(c.did, ['npm', 'prove', 'hand over']);

    const npm = c.spawned[0];
    assert.ok(npm !== undefined);
    assert.equal(npm.file, process.execPath, 'node itself, never a shell and never a name looked up on the PATH');
    assert.equal(Array.isArray(npm.args), true);
    const stage = stageOf(c.supportDir, FIX).stage;
    assert.deepEqual(npm.args, [c.npmCli, 'install', '--prefix', stage, '--ignore-scripts', '--no-audit', '--no-fund', '--no-package-lock', '--save-exact', `tillbooks@${FIX}`], 'one argument per word, and the version exact: no range, no tag');
    assert.notEqual(npm.options.shell, true);
    assert.deepEqual(npm.options.env, { PATH: '/usr/bin', HTTPS_PROXY: 'http://proxy.example.com:8080', npm_config_registry: 'https://mirror.example.com/' }, 'its own settings, and none of the tokens');
    assert.deepEqual(c.asks, [VERSION_LIST_URL, versionDocUrl(FIX), VERSION_LIST_URL, versionDocUrl(FIX)], 'npmjs.org is asked before the start and again before the switch');
    assert.equal(typeof npm.options.signal?.aborted, 'boolean', '«Abbrechen» can stop it');
    assert.equal(stage.startsWith(repairDir(c.supportDir)), true, 'into a folder of its own, never where a TILL runs from');

    // The proof: the fetched build, on a working copy in the support folder, never on the book.
    const prove = c.spawned[1];
    assert.ok(prove !== undefined);
    assert.deepEqual([prove.file, prove.args[0], prove.args[1]], [process.execPath, join(stageOf(c.supportDir, FIX).dir, 'dist', 'api', 'repair-install-host.js'), 'prove']);
    assert.notEqual(prove.args[2], c.dbPath);
    assert.equal(String(prove.args[2]).startsWith(repairDir(c.supportDir)), true);
    assert.equal(existsSync(String(prove.args[2])), false, 'the working copy is thrown away');
    assert.deepEqual([prove.options.env?.TILL_HOLD_FILE, prove.options.env?.TILL_HELD_BY], [undefined, undefined]);

    assert.equal(c.spawned.length, 2, 'npm and the proof, and no other process');

    const run = /** @type {any} */ (c.run());
    assert.deepEqual([run.phase, run.newDir, run.trigger], ['switching', stageOf(c.supportDir, FIX).dir, 'person']);
    assert.deepEqual(c.handed, [run], 'the guard gets the run as the file holds it');
    assert.deepEqual(verifyRepairBackup({ ...run.backup, entries: 3 }), { ok: true }, 'the first copy is a whole book with the three invented entries');
    // The steps reached the audit log of the company that asked.
    const rows = /** @type {any[]} */ (c.store.db.prepare("SELECT action FROM audit_log WHERE workspace_id = ? AND entity_kind = 'install' ORDER BY rowid").all(WS.a)).map((r) => r.action);
    assert.deepEqual(rows, ['started', 'backup_verified', 'fetched', 'proven_on_copy', 'handed_over'].map((s) => `repair_install_${s}`));
  } finally { c.done(); }
});

test('the package name is checked: another package under the folder\'s name is not TILL, whatever its version says', async () => {
  const c = computer({
    npm: (stage, version) => {
      mkdirSync(join(stage, 'node_modules', 'tillbooks'), { recursive: true });
      writeFileSync(join(stage, 'node_modules', 'tillbooks', 'package.json'), JSON.stringify({ name: 'tillbooks-nachbau', version, till: { bookGeneration: SCHEMA_GENERATION } }));
      npmRecord(stage);
      return { code: 0 };
    },
  });
  try {
    c.start();
    await c.host.installer.idle();
    assert.deepEqual([c.run()?.phase, c.run()?.reason, c.did], ['failed', 'wrong_version_on_disk: unreadable', ['npm']], 'no proof, no switch');
    // The port by itself, on a folder that is TILL and one that is not.
    assert.deepEqual(c.host.ports.readPackage(runningPackageDir()), { version: TILL_PACKAGE_VERSION, bookGeneration: SCHEMA_GENERATION });
    assert.equal(c.host.ports.readPackage(stageOf(c.supportDir, FIX).dir), null);
  } finally { c.done(); }
});

test('the copy that is proven is the copy this run took: another path, or another SHA-256, is not verified and not used for the proof', async () => {
  const c = computer();
  try {
    const mine = c.host.ports.takeBackup({ id: 'run1', from: TILL_PACKAGE_VERSION, version: FIX });
    assert.deepEqual(c.host.ports.verifyBackup(mine), { ok: true });
    assert.deepEqual(c.host.ports.verifyBackup({ path: mine.path, sha256: 'ab'.repeat(32) }), { ok: false, reason: 'not the copy this run took' });
    // A whole, valid book that this host did not take (somebody laid it there).
    const foreign = takeRepairBackup(c.dbPath, join(c.dir, 'elsewhere'), 'fremd');
    assert.deepEqual(verifyRepairBackup(foreign), { ok: true });
    assert.deepEqual(c.host.ports.verifyBackup({ path: foreign.path, sha256: foreign.sha256 }), { ok: false, reason: 'not the copy this run took' });
    assert.deepEqual(await c.host.ports.proveOnCopy({ id: 'run1', version: FIX }, runningPackageDir(), { path: foreign.path, sha256: foreign.sha256 }), { ok: false, reason: 'not the copy this run took' });
    assert.deepEqual(c.did, [], 'nothing was started for a copy that is not this run\'s');
    // The bytes of the copy change after it was taken: the same SHA no longer verifies.
    appendFileSync(mine.path, 'x');
    assert.equal(c.host.ports.verifyBackup(mine).ok, false);
  } finally { c.done(); }
});

test('a build that would change the book fails the proof through the real ports, before anything stops', async () => {
  // The pretend new build does what a build with a schema change does at its open: it writes into the copy.
  const c = computer({
    proof: (scratch) => {
      const db = new Database(scratch);
      db.exec('CREATE INDEX beispiel_neu ON journal_line (entry_id, account_id)');
      const n = /** @type {any} */ (db.prepare('SELECT COUNT(*) AS n FROM journal_entry').get()).n;
      db.close();
      return { version: FIX, entries: n };
    },
  });
  try {
    const before = sha(c.dbPath);
    c.start();
    await c.host.installer.idle();
    assert.deepEqual([c.run()?.phase, c.run()?.reason, c.did], ['failed', 'not_proven_on_copy: book_would_be_changed', ['npm', 'prove']]);
    assert.equal(sha(c.dbPath), before, 'the book itself was never touched');
    assert.equal(c.host.installer.port.status({ version: FIX, mode: 'quiet', quietMinutes: 10, now: T0, workspaceId: WS.a }).state, 'unavailable');
  } finally { c.done(); }
});

test('npm stopped by Ctrl-C is an interrupted run, not a failed one; npm that fails is a failed one', async () => {
  const c = computer({ npm: () => ({ code: null, signal: 'SIGINT' }) });
  try {
    c.start();
    await c.host.installer.idle();
    assert.deepEqual([c.run()?.phase, c.run()?.reason], ['interrupted', null]);
  } finally { c.done(); }
  const d = computer({ npm: () => ({ code: 1 }) });
  try {
    d.start();
    await d.host.installer.idle();
    assert.deepEqual([d.run()?.phase, d.run()?.reason], ['failed', 'fetch_failed: npm ended with 1']);
  } finally { d.done(); }
  // The host closing (`till up` going down) interrupts a run before its switch.
  const e = computer({ npm: () => ({ code: null, signal: 'SIGTERM' }) });
  try {
    e.start();
    await new Promise((resolve) => setImmediate(resolve));
    e.host.stop();
    await e.host.installer.idle();
    assert.equal(e.run()?.phase, 'interrupted');
  } finally { e.done(); }
});

test('one decision per computer, read from every company: the strictest wins, and a company that turned the check or the warnings off says no', () => {
  const c = computer();
  try {
    const policy = () => c.host.ports.policy();
    assert.equal(policy()?.mode, 'off', 'no company has the update check on: nothing installs by itself');
    c.set(WS.a, 'releases.update_check', 'on');
    assert.deepEqual(policy(), { mode: 'quiet', quietMinutes: 10, answerSeconds: 90 }, 'company B never decided about the check: it says nothing');
    assert.equal(c.host.installer.port.status({ version: FIX, mode: 'quiet', quietMinutes: 10, now: T0, workspaceId: WS.a }).state, 'planned');

    c.set(WS.b, 'releases.update_check', 'on');
    c.set(WS.b, 'releases.repair_quiet_minutes', 45);
    c.set(WS.b, 'releases.repair_install', 'next_start');
    assert.deepEqual(policy(), { mode: 'next_start', quietMinutes: 45, answerSeconds: 90 }, 'next_start beats quiet, the longest minutes count');
    assert.deepEqual(c.host.installer.port.status({ version: FIX, mode: 'quiet', quietMinutes: 10, now: T0, workspaceId: WS.a }), { state: 'planned', plannedAt: null });

    c.set(WS.b, 'releases.repair_install', 'off');
    assert.equal(policy()?.mode, 'off');
    assert.deepEqual(c.host.installer.port.status({ version: FIX, mode: 'quiet', quietMinutes: 10, now: T0, workspaceId: WS.a }), { state: 'none', plannedAt: null }, 'off in company B holds while company A asks with quiet');
    c.host.installer.tick();
    assert.deepEqual([c.did, c.run()], [[], null]);

    c.set(WS.b, 'releases.repair_install', 'quiet');
    assert.equal(policy()?.mode, 'quiet');
    c.set(WS.b, 'releases.warnings', 'off');
    assert.equal(policy()?.mode, 'off', 'warnings turned off in one company');
    c.set(WS.b, 'releases.warnings', 'on');
    c.set(WS.a, 'releases.update_check', 'off');
    assert.equal(policy()?.mode, 'off', 'the update check turned off in one company');
  } finally { c.done(); }
});

test('the command of the file: prove opens a copy with the ordinary open and changes nothing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-repair-commands-'));
  try {
    const book = join(dir, 'till.db');
    copyFileSync(TEMPLATE, book);
    const before = sha(book);
    const scratch = join(dir, 'support', 'repair-install', 'proof-run1-final.db');
    const said = takeRepairBackup(book, join(dir, 'backups'), 'alt-to-neu');
    assert.equal(makeProofScratch(said.path, scratch), scratch);
    assert.deepEqual([said.entries, sha(said.path)], [3, said.sha256]);
    assert.equal(sha(book), before, 'the book is read, never written');
    assert.deepEqual(verifyRepairBackup({ path: said.path, sha256: said.sha256, entries: 3 }), { ok: true });
    const raw = new Database(scratch, { readonly: true });
    assert.equal(raw.pragma('journal_mode', { simple: true }), 'wal', 'the working copy is in WAL mode, as a live book is');
    raw.close();
    const backupSha = sha(said.path);

    // `prove`, in this process: the ordinary open of an up-to-date copy leaves it byte for byte as it was.
    const copySha = sha(scratch);
    assert.deepEqual(repairHelperMain(['prove', scratch]), { code: 0, said: { version: TILL_PACKAGE_VERSION, generation: SCHEMA_GENERATION, entries: 3 } });
    assert.equal(sha(scratch), copySha);

    // The same as the real child process, through the real proof: this build proves itself on the copy.
    assert.deepEqual(await proveOnCopy({ dir: runningPackageDir(), scratch, version: TILL_PACKAGE_VERSION, entries: 3 }, realProofIo(join(dir, 'log.txt'))), { ok: true });
    assert.equal(existsSync(scratch), false);

    // A copy this build has something to build on (an index it expects is gone): the real open puts it back, so the
    // copy changed, so this is not a repair of the same book format.
    const changed = makeProofScratch(said.path, join(dir, 'changed.db'));
    const drop = new Database(changed);
    drop.exec('DROP INDEX journal_line_entry');
    drop.close();
    assert.deepEqual(await proveOnCopy({ dir: runningPackageDir(), scratch: changed, version: TILL_PACKAGE_VERSION, entries: 3 }, realProofIo(join(dir, 'log.txt'))), { ok: false, reason: 'book_would_be_changed' });
    assert.equal(sha(said.path), backupSha, 'the backup itself is never opened for writing');

    // A copy of an older book format is refused by `prove`, not upgraded.
    const older = makeProofScratch(said.path, join(dir, 'older.db'));
    const down = new Database(older);
    down.pragma(`user_version = ${SCHEMA_GENERATION - 1}`);
    down.close();
    const olderSha = sha(older);
    assert.equal(repairHelperMain(['prove', older]).code, 1);
    assert.equal(sha(older), olderSha);

    assert.equal(repairHelperMain(['prove', join(dir, 'kein-ordner', 'nichts.db')]).code, 1);
    assert.equal(repairHelperMain(['etwas']).code, 2);
    // And the whole proof from the old TILL's side.
    const backup = { path: said.path, sha256: said.sha256, entries: 3 };
    assert.deepEqual(await proveNewBuildOnCopy({ supportDir: join(dir, 'support'), runId: 'run2', dir: runningPackageDir(), version: TILL_PACKAGE_VERSION, backup }), { ok: true });
    assert.deepEqual(await proveNewBuildOnCopy({ supportDir: join(dir, 'support'), runId: 'run2', dir: runningPackageDir(), version: FIX, backup }), { ok: false, reason: `copy_opened_by: ${TILL_PACKAGE_VERSION}` });
    // The two things of the switch together: this build is its own next version here.
    const run = { id: 'run3', from: 'alt', version: TILL_PACKAGE_VERSION, newDir: runningPackageDir() };
    const at = { supportDir: join(dir, 'support'), dbPath: book, backupDir: join(dir, 'backups') };
    const whole = await finalBackupAndProof({ ...at, run });
    assert.ok(whole.ok);
    assert.deepEqual([whole.backup.entries, sha(whole.backup.path)], [3, whole.backup.sha256]);
    assert.deepEqual(await finalBackupAndProof({ ...at, run: { ...run, newDir: join(dir, 'weg') } }), { ok: false, reason: 'wrong_version_on_disk' });
    const none = await finalBackupAndProof({ ...at, dbPath: join(dir, 'nichts.db'), run });
    assert.match(String(!none.ok && none.reason), /^final_backup_failed: /);
    assert.equal(sha(book), before);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('where the installer is wired in at all: only a local TILL on a book file that the CLI started, not under the desktop app', () => {
  const yes = { local: true, bookAvailable: true, bookIsAFile: true, canStopItself: true, supervised: false };
  assert.equal(repairHostWanted(yes), true);
  for (const [name, at] of /** @type {[string, any][]} */ ([
    ['served or cloud mode', { ...yes, local: false }],
    ['the adopted book is not reachable', { ...yes, bookAvailable: false }],
    ['the in-memory stand-in', { ...yes, bookIsAFile: false }],
    ['started by something that cannot be asked to stop', { ...yes, canStopItself: false }],
    ['under the desktop app', { ...yes, supervised: true }],
  ])) {
    assert.equal(repairHostWanted(at), false, name);
  }
  // `till up` builds the host behind that answer and nowhere else.
  const up = readFileSync(join(runningPackageDir(), 'src', 'api', 'up.ts'), 'utf8');
  assert.equal(up.split('createRepairHost(').length - 1, 1, 'one place builds the host');
  assert.match(up, /const repairWanted = repairHostWanted\(\{ local, bookAvailable: unavailable === null, bookIsAFile: isSharableDbPath\(dbPath\), canStopItself: guard !== undefined, supervised: process\.env\.TILL_SUPERVISED === 'app' \}\);\s+const repairHost =\s+repairWanted && /);
});

test('the log does not grow without bound: past the limit it is laid aside, and one older file is kept', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-repair-log-'));
  try {
    mkdirSync(repairDir(dir), { recursive: true });
    const log = join(repairDir(dir), REPAIR_LOG_FILE);
    writeFileSync(log, 'a'.repeat(900));
    assert.equal(capRepairLog(dir, 1000), false);
    assert.equal(statSync(log).size, 900);
    appendFileSync(log, 'b'.repeat(200));
    assert.equal(capRepairLog(dir, 1000), true);
    assert.deepEqual([existsSync(log), statSync(join(repairDir(dir), 'log.1.txt')).size], [false, 1100]);
    assert.equal(capRepairLog(join(dir, 'nichts')), false, 'no log, no error');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('round 2: a bank fetch that runs holds the repair back; one whose process died counts only until its lease ran out', () => {
  const c = computer();
  try {
    c.set(WS.a, 'releases.update_check', 'on');
    c.store.db.pragma('foreign_keys = OFF');
    const columns = /** @type {{ name: string, notnull: number, dflt_value: unknown, type: string }[]} */ (c.store.db.prepare('PRAGMA table_info(ebics_connection)').all());
    /** @type {Record<string, unknown>} */
    const row = { id: 'conn-1', workspace_id: WS.b };
    for (const col of columns) if (col.notnull === 1 && col.dflt_value === null && !(col.name in row)) row[col.name] = /INT/i.test(col.type) ? 1 : 'x';
    const names = Object.keys(row);
    c.store.db.pragma('ignore_check_constraints = ON');
    c.store.db.prepare(`INSERT INTO ebics_connection (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).run(...Object.values(row));
    const began = (/** @type {number} */ minutesAgo) => c.store.db.prepare('UPDATE ebics_connection SET sync_started_at = ?').run(new Date(Date.parse(T0) - minutesAgo * 60_000).toISOString());
    c.host.installer.port.status({ version: FIX, mode: 'quiet', quietMinutes: 10, now: T0, workspaceId: WS.a });
    began(2);
    c.host.installer.tick();
    assert.equal(c.run(), null, 'the fetch of another company of the same book counts too');
    began(24 * 60);
    c.host.installer.tick();
    assert.equal(c.run()?.version, FIX);
  } finally {
    c.done();
  }
});

test('round 2: what counts as a request: a change by a person and any verb of an agent, never a person who reads', () => {
  for (const [seen, begins] of /** @type {const} */ ([
    [{ name: 'post_entry', kind: 'write', governed: false }, false],
    [{ name: 'list_accounts', kind: 'read', governed: true }, false],
    [{ name: 'list_accounts', kind: 'read', governed: false }, true],
  ])) {
    const c = computer();
    try {
      c.set(WS.a, 'releases.update_check', 'on');
      c.host.installer.port.status({ version: FIX, mode: 'quiet', quietMinutes: 10, now: T0, workspaceId: WS.a });
      c.host.verbSeen(seen);
      c.host.installer.tick();
      assert.equal(c.run() !== null, begins, JSON.stringify(seen));
    } finally {
      c.done();
    }
  }
});

test('an audit row is written once, whatever was counted: two TILLs may have held the book one after the other', async () => {
  const c = computer({ npm: () => ({ code: 1 }) });
  try {
    c.start();
    await c.host.installer.idle();
    const rows = () => /** @type {any} */ (c.store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE entity_kind = 'install'").get()).n;
    const before = rows();
    assert.ok(before >= 2);
    const run = /** @type {any} */ (c.run());
    for (const step of run.steps) c.host.ports.audit(run, step);
    assert.equal(rows(), before);
  } finally { c.done(); }
});

test('a bank worker of this process is a job too: an activation check leaves no mark in the book', () => {
  const c = computer();
  try {
    assert.equal(c.host.ports.jobRunning(), false);
    c.worker.runs = true;
    assert.equal(c.host.ports.jobRunning(), true);
  } finally { c.done(); }
});

test('round 2: a start sweeps the working copies of the book that a TILL which went down left, and nothing else', () => {
  const c = computer();
  try {
    mkdirSync(repairDir(c.supportDir), { recursive: true });
    for (const name of ['proof-r1.db', 'proof-r1-final.db', 'proof-r1.db-wal', 'state.json.keep', 'log.txt']) writeFileSync(join(repairDir(c.supportDir), name), 'x');
    c.host.installer.atStart();
    assert.deepEqual(readdirSync(repairDir(c.supportDir)).sort(), ['log.txt', 'state.json.keep']);
  } finally {
    c.done();
  }
});

test('H1: npm is asked at the moment of the install, whatever was remembered: a version the publisher took back installs nothing', async () => {
  /** @type {[string, (url: string) => any, string][]} */
  const cases = [
    ['a warning on it', npmAnswers({ deprecated: 'Zurückgezogen' }), 'no_longer: withdrawn'],
    ['a mark without words', npmAnswers({ deprecated: true }), 'no_longer: withdrawn'],
    ['only invisible words', npmAnswers({ deprecated: '\u200b' }), 'no_longer: withdrawn'],
    ['the tag moved back', npmAnswers({ tag: TILL_PACKAGE_VERSION }), 'no_longer: withdrawn'],
    ['the warning about this version taken back', npmAnswers({ warned: '' }), 'no_longer: no_warning'],
    ['no checksum published', npmAnswers({ dist: {} }), 'no_longer: no_checksum'],
  ];
  for (const [name, answer, reason] of cases) {
    const c = computer();
    try {
      // The memory still says that the repair is fine.
      c.feed.answer = answer;
      c.start();
      await c.host.installer.idle();
      assert.deepEqual([c.run()?.phase, c.run()?.reason, c.did], ['failed', reason, []], name);
    } finally { c.done(); }
  }
  // Taken back while it was fetched: nothing is handed over.
  const d = computer({ npm: (stage, version) => {
    mkdirSync(join(stage, 'node_modules', 'tillbooks'), { recursive: true });
    writeFileSync(join(stage, 'node_modules', 'tillbooks', 'package.json'), JSON.stringify({ name: 'tillbooks', version, till: { bookGeneration: SCHEMA_GENERATION } }));
    npmRecord(stage);
    d.feed.answer = npmAnswers({ deprecated: 'Zurückgezogen' });
    return { code: 0 };
  } });
  try {
    d.start();
    await d.host.installer.idle();
    assert.deepEqual([d.run()?.reason, d.did], ['no_longer: withdrawn', ['npm', 'prove']]);
  } finally { d.done(); }
});

test('H1: npm that does not answer is no yes and no failure: nothing begins, and a click may try again', async () => {
  for (const url of [VERSION_LIST_URL, versionDocUrl(FIX)]) {
    const c = computer();
    try {
      c.feed.answer = (asked) => { if (asked === url) throw new Error('offline'); return npmAnswers()(asked); };
      c.start();
      await c.host.installer.idle();
      assert.deepEqual([c.run()?.phase, c.did], ['interrupted', []], url);
      c.feed.answer = npmAnswers();
      assert.equal(c.start().state, 'running');
      await c.host.installer.idle();
      assert.equal(c.did.at(-1), 'hand over');
    } finally { c.done(); }
  }
});

test('M1: what arrived must have the checksum npmjs.org published: another package, or one without a checksum, is thrown away unopened', async () => {
  for (const [integrity, reason] of /** @type {[string | null, string][]} */ ([[`sha512-${'B'.repeat(86)}==`, 'the package is not the one npmjs.org published'], [null, 'the package came without a checksum']])) {
    const c = computer({ npm: (stage, version) => {
      mkdirSync(join(stage, 'node_modules', 'tillbooks'), { recursive: true });
      writeFileSync(join(stage, 'node_modules', 'tillbooks', 'package.json'), JSON.stringify({ name: 'tillbooks', version, till: { bookGeneration: SCHEMA_GENERATION } }));
      npmRecord(stage, integrity);
      return { code: 0 };
    } });
    try {
      c.start();
      await c.host.installer.idle();
      assert.deepEqual([c.run()?.phase, c.run()?.reason, c.did], ['failed', `fetch_failed: ${reason}`, ['npm']]);
      assert.equal(existsSync(stageOf(c.supportDir, FIX).stage), false);
    } finally { c.done(); }
  }
});

test('M2: the copies of the book are for this account alone, however open the book lies', { skip: process.platform === 'win32' }, () => {
  const c = computer();
  try {
    chmodSync(c.dbPath, 0o644);
    const mode = (/** @type {string} */ file) => (statSync(file).mode & 0o777).toString(8);
    const backup = takeRepairBackup(c.dbPath, c.backupDir, 'probe');
    assert.deepEqual([mode(backup.path), mode(dirname(backup.path)), backup.entries], ['600', '700', 3]);
    const scratch = makeProofScratch(backup.path, join(repairDir(c.supportDir), 'proof-x.db'));
    assert.deepEqual([mode(scratch), mode(dirname(scratch))], ['600', '700']);
  } finally { c.done(); }
});

test('the global command runs no install script either, and names exactly the version', () => {
  const c = computer();
  try {
    assert.deepEqual(c.host.ports.finalizeFor(FIX, 'global')?.command.slice(1), [c.npmCli, 'install', '-g', '--ignore-scripts', '--no-audit', '--no-fund', `tillbooks@${FIX}`]);
  } finally { c.done(); }
});
