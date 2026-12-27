/**
 * O01 §2e: THE REAL PORTS OF THE REPAIR INSTALLER, wired by `till up` and by nothing else.
 *
 * `core/releases/repairInstaller.ts` holds the order; this file is what its ports do on a person's computer:
 *
 *   - THE BACKUP is the copy `till-server upgrade` and the copy before a database upgrade take
 *     (`core/store/pre-upgrade-backup.ts`): `VACUUM INTO` through a second, read-only connection, so it is one
 *     consistent snapshot while TILL runs, into `<backup dir>/repair-install/<time>-<version>/till.db` with a
 *     `note.json`. THE PROOF opens the copy and nothing else: SQLite's integrity check, this build's book generation,
 *     as many journal entries as were counted in it (never fewer than the book held when the copy began), and the same SHA-256 read a second time.
 *     Nothing here ever deletes a copy.
 *   - THE PROOF ON THE COPY (`proveNewBuildOnCopy`): a working copy of the backup, put into WAL mode as a book is, is
 *     opened by the fetched build's own `prove` command (the bottom of this file, as that build ships it). The copy
 *     must be byte for byte the same afterwards. The real book is never handed to a build that is not proven.
 *   - THE FINAL BACKUP AND ITS PROOF (`finalBackupAndProof`) are the same two things once more, asked by the guard after
 *     the old TILL closed the book, so the copy holds the old TILL's last word.
 *   - NPM IS ASKED before a run begins and again before the switch (`askAboutRepair`): npmjs.org itself, never the memory.
 *   - THE FETCH is `npm install` of the exact version, without install scripts, into a folder of its own,
 *     `<support dir>/repair-install/versions/<version>/node_modules/tillbooks`, for an npx run and for a global install
 *     alike. It never writes into npx's cache folder of the running version nor into the global folder, so what runs
 *     is not replaced. (The global `till` command is moved by the guard, after the new version was released.)
 *   - THE SWITCH is the guard's (`api/up-guard.ts`): this file hands it the fetched, proven version.
 *   - A QUIET MOMENT: the last verb a person changed something with, or any verb of an agent, a token or a plugin,
 *     on this process, and the newest recorded agent call of the book (an agent's own stdio server is another process).
 *     A person who only reads does not count: the Studio reads by itself while a tab is open.
 *   - THE AUDIT LOG is the book's own (`core/ledger/auditLog.ts`), of the company that asked: entity `install`,
 *     the version, one row per step.
 *
 * ONE DECISION PER COMPUTER (`policy`): every company of the book is read, and the strictest one decides.
 *
 * NO SUITE STARTS NPM OR A SECOND TILL. `test/releases/repair-installer.test.mjs` drives the order with fakes and the
 * backup with a book of invented entries; `test/releases/repair-host.test.mjs` runs this file's ports with a pretend
 * child-process layer (`RepairHostOptions.spawn`), and the command at the bottom on invented books. The
 * switch itself runs with real processes in `test/releases/repair-switch.test.mjs`.
 */

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, openSync, closeSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import Database from 'better-sqlite3';

import type { ApiDeps } from './registry.js';
import { makeContext } from '../core/context.js';
import { syncLeaseCutoff } from '../core/banking/ebics/channel.js';
import { noteConnectionUse } from '../core/egress/connections.js';
import { appendAuditLog } from '../core/ledger/auditLog.js';
import { makeUnfinished } from '../core/data/bookScratch.js';
import { shadowSnapshotAll } from '../core/payroll/inhouse/shadowStore.js';
import { REPAIR_INSTALL_SETTING, REPAIR_QUIET_MINUTES_SETTING, repairInstallModeOf } from '../core/releases/repairInstall.js';
import {
  FETCH_INTERRUPTED,
  REPAIR_ANSWER_SECONDS_DEFAULT,
  REPAIR_ANSWER_SECONDS_SETTING,
  REPAIR_SYSTEM_ACTOR,
  createRepairInstaller,
  strictestChoices,
  type RepairChoices,
  type RepairInstaller,
  type RepairInstallerPorts,
} from '../core/releases/repairInstaller.js';
import { proveOnCopy, readPackageFacts, realProofIo } from '../core/releases/repairProof.js';
import { REPAIR_LOG_FILE, capRepairLog, recallRepairState, rememberRepairState, repairDir, type RepairMemory, type RepairRun } from '../core/releases/repairState.js';
import { NPM_PACKAGE, UPDATE_CHECK_SETTING, askAboutRepair, fetchReleaseFeed, readUpdateCache, runningInstallKind, type InstallKind, type ReleaseFeedPort } from '../core/releases/updateCheck.js';
import { WARNINGS_SETTING } from '../core/releases/versionWarning.js';
import { getSetting } from '../core/settings/index.js';
import { bookGenerationOf, refuseUpgrade } from '../core/store/generation.js';
import { holdFileFromEnv } from '../core/store/hold.js';
import { sha256OfFile } from '../core/store/pre-upgrade-backup.js';
import { SCHEMA_GENERATION } from '../core/store/schema.js';
import { SqliteStore, fsyncFile, makeDirectoryDurably, writeFileDurably } from '../core/store/sqlite-store.js';
import { TILL_PACKAGE_VERSION } from '../core/version.js';

/** The folder under the backup folder that holds the copies taken before a repair installs. */
export const REPAIR_BACKUP_DIR = 'repair-install';
/** How long `npm install` of one version may take before the fetch counts as failed. */
const FETCH_LIMIT_MS = 10 * 60 * 1000;
/** How often the host asks whether the moment is quiet. */
export const REPAIR_TICK_MS = 30_000;

const two = (n: number): string => String(n).padStart(2, '0');
const stamp = (d: Date): string => `${d.getUTCFullYear()}${two(d.getUTCMonth() + 1)}${two(d.getUTCDate())}T${two(d.getUTCHours())}${two(d.getUTCMinutes())}${two(d.getUTCSeconds())}Z`;

/** How many journal entries a book file holds, read through a connection of its own that cannot write. */
function entriesOf(db: Database.Database): number {
  const row = db.prepare('SELECT COUNT(*) AS n FROM journal_entry').get() as { n?: unknown } | undefined;
  if (typeof row?.n !== 'number') throw new Error('the journal cannot be counted');
  return row.n;
}

export interface RepairBackup {
  readonly path: string;
  readonly sha256: string;
  /** The journal entries the copy holds; never fewer than the book held when the copy began. */
  readonly entries: number;
}

/**
 * Copy the book at `dbPath` into `<backupDir>/repair-install/<time>-<label>/till.db`. The copy is one snapshot
 * (`VACUUM INTO` on a read-only connection); the folder takes its name only when the copy and its note are written.
 */
export function takeRepairBackup(dbPath: string, backupDir: string, label: string, now: Date = new Date()): RepairBackup {
  const root = join(backupDir, REPAIR_BACKUP_DIR);
  makeDirectoryDurably(root);
  // The copies are made without anybody asking, so they are for this person's account alone, however open the book lies.
  const tmp = makeUnfinished(root);
  try {
    const target = join(tmp, 'till.db');
    const src = new Database(dbPath, { readonly: true, fileMustExist: true });
    let before: number;
    try {
      before = entriesOf(src);
      src.prepare('VACUUM INTO ?').run(target);
    } finally {
      src.close();
    }
    chmodSync(target, 0o600);
    // Counted in the finished copy: another process may post between the count above and the copy.
    const copied = new Database(target, { readonly: true, fileMustExist: true });
    let entries: number;
    try {
      entries = entriesOf(copied);
    } finally {
      copied.close();
    }
    if (entries < before) throw new Error(`the copy holds ${entries} journal entries, the book held ${before}`);
    fsyncFile(target);
    shadowSnapshotAll(dbPath, tmp);
    const sha256 = sha256OfFile(target);
    writeFileDurably(join(tmp, 'note.json'), `${JSON.stringify({ what: 'TILL book, copied before a repair installed by itself', file: 'till.db', sha256, generation: SCHEMA_GENERATION, entries, takenAt: now.toISOString(), book: dbPath }, null, 1)}\n`);
    const base = `${stamp(now)}-${label.replace(/[^A-Za-z0-9._-]/g, '_')}`;
    for (let n = 1; ; n += 1) {
      const dir = join(root, n === 1 ? base : `${base}-${n}`);
      try {
        renameSync(tmp, dir);
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if ((code === 'ENOTEMPTY' || code === 'EEXIST' || code === 'EPERM' || code === 'EISDIR' || code === 'ENOTDIR') && n < 1000) continue;
        throw e;
      }
      return { path: join(dir, 'till.db'), sha256, entries };
    }
  } catch (e) {
    rmSync(tmp, { recursive: true, force: true });
    throw e;
  }
}

/** The proof, on the copy alone: a whole book of this build's format that holds the entries and reads the same twice. */
export function verifyRepairBackup(backup: RepairBackup): { ok: true } | { ok: false; reason: string } {
  try {
    const copy = new Database(backup.path, { readonly: true, fileMustExist: true });
    try {
      const check = copy.pragma('integrity_check', { simple: true });
      if (check !== 'ok') return { ok: false, reason: `integrity check: ${String(check)}` };
      const generation = bookGenerationOf(copy);
      if (generation !== SCHEMA_GENERATION) return { ok: false, reason: `generation ${generation}, this TILL writes ${SCHEMA_GENERATION}` };
      const entries = entriesOf(copy);
      if (entries < backup.entries) return { ok: false, reason: `${entries} journal entries, the book held ${backup.entries}` };
    } finally {
      copy.close();
    }
    if (sha256OfFile(backup.path) !== backup.sha256) return { ok: false, reason: 'the copy changed after it was written' };
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? (e.message.split('\n')[0] ?? e.name) : String(e) };
  }
}

/**
 * A WORKING COPY of a backup for the proof of a new build: the same book, in WAL mode as a live book is (a backup
 * written by `VACUUM INTO` is not, and the switch to WAL would be the one write an open is allowed). The backup
 * itself is never opened for writing.
 */
export function makeProofScratch(backupPath: string, scratch: string): string {
  for (const tail of ['', '-wal', '-shm']) rmSync(`${scratch}${tail}`, { force: true });
  mkdirSync(dirname(scratch), { recursive: true, mode: 0o700 });
  copyFileSync(backupPath, scratch);
  chmodSync(scratch, 0o600);
  const db = new Database(scratch, { fileMustExist: true });
  try {
    db.pragma('journal_mode = WAL');
  } finally {
    db.close();
  }
  return scratch;
}

/**
 * THE PROOF, FROM THE OLD TILL: the build in the package folder `dir` opens a working copy of `backup` and must
 * answer as `version`, with the entries the copy holds, and leave the copy byte for byte as it was.
 */
export function proveNewBuildOnCopy(input: { supportDir: string; runId: string; dir: string; version: string; backup: RepairBackup; spawn?: typeof spawn; signal?: AbortSignal }): Promise<{ ok: true } | { ok: false; reason: string }> {
  const scratch = join(repairDir(input.supportDir), `proof-${input.runId}.db`);
  try {
    makeProofScratch(input.backup.path, scratch);
  } catch (e) {
    return Promise.resolve({ ok: false, reason: `no working copy: ${e instanceof Error ? (e.message.split('\n')[0] ?? e.name) : String(e)}` });
  }
  capRepairLog(input.supportDir);
  return proveOnCopy({ dir: input.dir, scratch, version: input.version, entries: input.backup.entries }, realProofIo(join(repairDir(input.supportDir), REPAIR_LOG_FILE), input.spawn ?? spawn, input.signal));
}

/**
 * THE FINAL BACKUP AND ITS PROOF, asked by the guard once the old TILL closed the book: nobody of this TILL writes now, so
 * the copy holds its last word. Proven readable first, then the new build is proven on a copy of it. No proof: the new
 * build is not started.
 */
export async function finalBackupAndProof(input: { supportDir: string; dbPath: string; backupDir: string; run: Pick<RepairRun, 'id' | 'from' | 'version' | 'newDir'>; signal?: AbortSignal }): Promise<{ ok: true; backup: RepairBackup } | { ok: false; reason: string; backup?: RepairBackup }> {
  const { run } = input;
  if (run.newDir === null || readPackageFacts(run.newDir)?.version !== run.version) return { ok: false, reason: 'wrong_version_on_disk' };
  let backup: RepairBackup;
  try {
    backup = takeRepairBackup(input.dbPath, input.backupDir, `${run.from}-to-${run.version}`);
  } catch (e) {
    return { ok: false, reason: `final_backup_failed: ${e instanceof Error ? (e.message.split('\n')[0] ?? e.name) : String(e)}` };
  }
  const whole = verifyRepairBackup(backup);
  if (!whole.ok) return { ok: false, reason: `final_backup_failed: ${whole.reason}` };
  const proven = await proveNewBuildOnCopy({ supportDir: input.supportDir, runId: `${run.id}-final`, dir: run.newDir, version: run.version, backup, ...(input.signal === undefined ? {} : { signal: input.signal }) });
  return proven.ok ? { ok: true, backup } : { ok: false, reason: `not_proven_on_copy: ${proven.reason}`, backup };
}

/**
 * How npm is started without a shell: node with npm's own `npm-cli.js`. Under an npx run npm names itself in the
 * environment; otherwise it lies beside the node that runs. Null when neither is there: then nothing is fetched.
 */
export function npmCommand(env: NodeJS.ProcessEnv = process.env, execPath: string = process.execPath): string[] | null {
  const candidates: string[] = [];
  const given = env.npm_execpath;
  if (given !== undefined && /(npm|npx)-cli\.js$/.test(given)) candidates.push(join(dirname(given), 'npm-cli.js'));
  candidates.push(join(dirname(execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'), join(dirname(execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'));
  const found = candidates.find((c) => existsSync(c));
  return found === undefined ? null : [execPath, found];
}

/** The folder a version is fetched into, and the package folder inside it. */
export function stageOf(supportDir: string, version: string): { stage: string; dir: string } {
  const stage = join(repairDir(supportDir), 'versions', version);
  return { stage, dir: join(stage, 'node_modules', NPM_PACKAGE) };
}

/**
 * What npm needs to work, and no more: its way to node, its folders, the proxy, the certificates, its own settings, and what a
 * system needs to start a program. TILL's environment can hold tokens that are nobody's business there.
 */
export function npmEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const needed = /^(?:path|pathext|home|user|logname|userprofile|homedrive|homepath|appdata|localappdata|programdata|systemroot|systemdrive|windir|comspec|temp|tmp|tmpdir|lang|lc_[a-z]+|xdg_[a-z_]+|https?_proxy|no_proxy|all_proxy|node_extra_ca_certs|ssl_cert_file|ssl_cert_dir|npm_config_.+)$/i;
  return Object.fromEntries(Object.entries(env).filter(([name]) => needed.test(name)));
}

/** The checksum npm checked `tillbooks` against when it put it into `stage` (npm's own record of the folder), or null. */
export function fetchedIntegrity(stage: string): string | null {
  try {
    const record = JSON.parse(readFileSync(join(stage, 'node_modules', '.package-lock.json'), 'utf8')) as { packages?: Record<string, { integrity?: unknown } | undefined> };
    const integrity = record.packages?.[`node_modules/${NPM_PACKAGE}`]?.integrity;
    return typeof integrity === 'string' ? integrity : null;
  } catch {
    return null;
  }
}

/** Fetch exactly `version` beside what runs. Rejects on anything but a clean end of npm with the checksum npmjs.org published. */
function fetchVersion(supportDir: string, version: string, integrity: string, signal: AbortSignal, env: NodeJS.ProcessEnv, start: typeof spawn): Promise<{ dir: string }> {
  const npm = npmCommand(env);
  if (npm === null) return Promise.reject(new Error('npm was not found beside node'));
  const { stage, dir } = stageOf(supportDir, version);
  // A folder left by an earlier attempt is never trusted: it is fetched anew. Folders of other versions go too, but
  // never the one this TILL runs from (a TILL that an earlier repair started runs from such a folder).
  const running = runningPackageDir();
  const versions = dirname(stage);
  try {
    for (const name of readdirSync(versions)) {
      if (!running.startsWith(join(versions, name) + sep)) rmSync(join(versions, name), { recursive: true, force: true });
    }
  } catch {
    // No folder yet.
  }
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage, { recursive: true, mode: 0o700 });
  // Its own package file keeps npm from installing into a folder further up.
  writeFileSync(join(stage, 'package.json'), `${JSON.stringify({ private: true, description: 'TILL repair, fetched by TILL' })}\n`, 'utf8');
  noteConnectionUse('updates', 'https://registry.npmjs.org/');
  const [file, ...head] = npm;
  return new Promise((resolve, reject) => {
    capRepairLog(supportDir);
    const log = openSync(join(repairDir(supportDir), REPAIR_LOG_FILE), 'a');
    // An argument array and no shell: nothing of the version's text is ever read as a command. The time limit ends
    // npm with SIGKILL, so an end by SIGINT or SIGTERM is somebody stopping it (Ctrl-C in the terminal reaches npm
    // too), which is not a failed fetch.
    const child = start(file as string, [...head, 'install', '--prefix', stage, '--ignore-scripts', '--no-audit', '--no-fund', '--no-package-lock', '--save-exact', `${NPM_PACKAGE}@${version}`], {
      stdio: ['ignore', log, log],
      env: npmEnv(env),
      signal,
      timeout: FETCH_LIMIT_MS,
      killSignal: 'SIGKILL',
      shell: false,
    });
    closeSync(log);
    child.on('error', reject);
    child.on('exit', (code, ended) => {
      if (code === 0) {
        // npm may be set to ask another registry (a company's mirror). A mirror that sends the same package is fine; one
        // that sends another, or says no checksum, is not. Nothing of the package has run yet.
        const got = fetchedIntegrity(stage);
        if (got === integrity) return resolve({ dir });
        rmSync(stage, { recursive: true, force: true });
        return reject(new Error(got === null ? 'the package came without a checksum' : 'the package is not the one npmjs.org published'));
      }
      if (ended === 'SIGINT' || ended === 'SIGTERM') return reject(Object.assign(new Error(`npm was stopped (${ended})`), { code: FETCH_INTERRUPTED }));
      reject(new Error(`npm ended with ${String(code ?? ended)}`));
    });
  });
}

/** The package folder this code runs from (`<package>/dist/api/repair-install-host.js`). */
export function runningPackageDir(): string {
  return join(dirname(fileURLToPath(import.meta.url)), '..', '..');
}

export interface RepairHostOptions {
  store: SqliteStore;
  supportDir: string;
  /** The book file, which a second connection can open. */
  dbPath: string;
  backupDir: string;
  /** The engine's clock and id source, as the verbs use them. */
  clock: ApiDeps['clock'];
  ids: ApiDeps['ids'];
  /** Hand the fetched, proven version to the guard of this process. False: this TILL is closing already. */
  handOver: (run: RepairRun) => boolean;
  /** What this process remembers of failed and cancelled versions, whatever the disk says. The guard's. */
  memory: RepairMemory;
  /** Whether a bank worker of this process runs (an activation check leaves no mark in the book). */
  workerRunning?: () => boolean;
  served: boolean;
  env?: NodeJS.ProcessEnv;
  installKind?: InstallKind;
  /** Who asks npm about a version. The suites pass a pretend one. */
  releaseFeed?: ReleaseFeedPort;
  /** How a child process is started. The suites pass a pretend one; nothing else does. */
  spawn?: typeof spawn;
  log: (line: string) => void;
  /** The companies of the book, for the newest agent call. */
  listWorkspaceIds: () => string[];
}

export interface RepairHost {
  readonly installer: RepairInstaller;
  /** The real ports, for the suites: each guard of this file can be asked by itself. */
  readonly ports: RepairInstallerPorts;
  /** What `runGoverned` tells the host about every verb, so a quiet moment can be told. */
  verbSeen(seen: { name: string; kind: 'read' | 'write'; governed: boolean }): void;
  start(): void;
  /** This TILL was started for `run` and holds the book now. Call it before `start`. */
  released(run: RepairRun): void;
  stop(): void;
}

/** The installer with its real ports. Building it starts nothing; `start()` begins the ticks. */
export function createRepairHost(opts: RepairHostOptions): RepairHost {
  const env = opts.env ?? process.env;
  const { store, supportDir } = opts;
  let lastHere: string | null = null;
  let lastAgent: string | null = null;
  const taken = new Map<string, RepairBackup>();

  /** The newest recorded agent call of the book: an agent's own stdio server is another process. Read on a tick, kept. */
  const readLastAgentCall = (): void => {
    try {
      let newest: string | null = null;
      for (const workspaceId of opts.listWorkspaceIds()) {
        const row = store.db.prepare('SELECT at FROM agent_call WHERE workspace_id = ? ORDER BY rowid DESC LIMIT 1').get(workspaceId) as { at?: unknown } | undefined;
        if (typeof row?.at === 'string' && (newest === null || row.at > newest)) newest = row.at;
      }
      lastAgent = newest;
    } catch {
      // A book that cannot be read now says nothing about a quiet moment; the last answer stands.
    }
  };

  const start = opts.spawn ?? spawn;

  /**
   * ONE DECISION FOR THE COMPUTER. Every company of the book is read fresh. A company counts when its update check
   * is on and it shows warnings (only such a company shows the line at all); one whose check or warnings were turned
   * OFF says no, like `releases.repair_install` = `off`; one that never decided (`ask`) says nothing. The strictest
   * of those that count decides; when none counts, nothing installs by itself.
   */
  const policy = (): RepairChoices | null => {
    try {
      const said: RepairChoices[] = [];
      let wanted = false;
      for (const workspaceId of opts.listWorkspaceIds()) {
        const ctx = makeContext(store, { workspaceId, actor: REPAIR_SYSTEM_ACTOR, clock: opts.clock, ids: opts.ids });
        const seconds = getSetting<number>(ctx, REPAIR_ANSWER_SECONDS_SETTING);
        const check = getSetting<string>(ctx, UPDATE_CHECK_SETTING);
        const warnings = getSetting<string>(ctx, WARNINGS_SETTING);
        const refused = check === 'off' || warnings === 'off';
        const wants = check === 'on' && !refused;
        if (!wants && !refused) continue;
        wanted = wanted || wants;
        said.push({
          mode: refused ? 'off' : repairInstallModeOf(getSetting<string>(ctx, REPAIR_INSTALL_SETTING)),
          quietMinutes: getSetting<number>(ctx, REPAIR_QUIET_MINUTES_SETTING),
          answerSeconds: typeof seconds === 'number' ? seconds : REPAIR_ANSWER_SECONDS_DEFAULT,
        });
      }
      const strictest = strictestChoices(said);
      if (strictest === null || !wanted) return { mode: 'off', quietMinutes: strictest?.quietMinutes ?? 0, answerSeconds: strictest?.answerSeconds ?? REPAIR_ANSWER_SECONDS_DEFAULT };
      return strictest;
    } catch {
      return null;
    }
  };

  const ports: RepairInstallerPorts = {
    now: () => opts.clock.now(),
    facts: () => ({
      installed: TILL_PACKAGE_VERSION,
      installKind: opts.installKind ?? runningInstallKind(),
      served: opts.served,
      supervised: env.TILL_SUPERVISED === 'app',
      held: holdFileFromEnv(env) !== null || store.isHeld(),
      book: true,
      ownGeneration: SCHEMA_GENERATION,
      cache: readUpdateCache(supportDir),
    }),
    policy,
    lastRequestAt: () => (lastHere === null ? lastAgent : lastAgent === null || lastHere > lastAgent ? lastHere : lastAgent),
    jobRunning: () => {
      if (opts.workerRunning?.() === true) return true;
      try {
        for (const workspaceId of opts.listWorkspaceIds()) {
          // A fetch whose lease ran out was ended with its process (`core/banking/ebics/channel.ts`): it runs no more.
          const row = store.db.prepare('SELECT 1 AS one FROM ebics_connection WHERE workspace_id = ? AND sync_started_at >= ? LIMIT 1').get(workspaceId, syncLeaseCutoff(opts.clock.now()));
          if (row !== undefined) return true;
        }
        return false;
      } catch {
        // Cannot tell means not quiet.
        return true;
      }
    },
    askNpm: (version) => askAboutRepair({ installed: TILL_PACKAGE_VERSION, version, supportDir, now: opts.clock.now(), feed: opts.releaseFeed ?? fetchReleaseFeed }),
    takeBackup: (run) => {
      const backup = takeRepairBackup(opts.dbPath, opts.backupDir, `${run.from}-to-${run.version}`, new Date(opts.clock.now()));
      taken.set(backup.path, backup);
      return { path: backup.path, sha256: backup.sha256 };
    },
    verifyBackup: (backup) => {
      const whole = taken.get(backup.path);
      return whole === undefined || whole.sha256 !== backup.sha256 ? { ok: false, reason: 'not the copy this run took' } : verifyRepairBackup(whole);
    },
    fetchVersion: (version, integrity, signal) => fetchVersion(supportDir, version, integrity, signal, env, start),
    proveOnCopy: (run, dir, backup) => {
      const whole = taken.get(backup.path);
      if (whole === undefined || whole.sha256 !== backup.sha256) return Promise.resolve({ ok: false, reason: 'not the copy this run took' });
      return proveNewBuildOnCopy({ supportDir, runId: run.id, dir, version: run.version, backup: whole, spawn: start });
    },
    readPackage: (dir) => {
      const facts = readPackageFacts(dir);
      // Another package under the name of the folder is not TILL, whatever its version says.
      return facts === null || facts.name !== NPM_PACKAGE ? null : { version: facts.version, bookGeneration: facts.bookGeneration };
    },
    finalizeFor: (version, kind) => {
      if (kind !== 'global') return null;
      const npm = npmCommand(env);
      // Without npm the `till` command stays on the old version; the guard says that the command was not moved.
      return { command: npm === null ? [] : [...npm, 'install', '-g', '--ignore-scripts', '--no-audit', '--no-fund', `${NPM_PACKAGE}@${version}`], dir: runningPackageDir() };
    },
    readState: () => recallRepairState(supportDir, opts.memory),
    writeState: (state) => void rememberRepairState(supportDir, opts.memory, state),
    handOver: opts.handOver,
    sweep: () => {
      try {
        for (const name of readdirSync(repairDir(supportDir))) {
          if (/^proof-.+\.db(?:-wal|-shm)?$/.test(name)) rmSync(join(repairDir(supportDir), name), { force: true });
        }
      } catch {
        // No folder yet, or a file somebody holds: the next start tries again.
      }
    },
    audit: (run, step) => {
      if (run.workspaceId === null || !opts.listWorkspaceIds().includes(run.workspaceId)) return;
      const action = `repair_install_${step.step}`;
      // Each step once, whatever was counted: during a switch two TILLs may have held the book one after the other.
      const there = store.db.prepare("SELECT 1 AS one FROM audit_log WHERE workspace_id = ? AND actor = ? AND at = ? AND entity_kind = 'install' AND entity_id = ? AND action = ? LIMIT 1").get(run.workspaceId, run.actor, step.at, run.version, action);
      if (there !== undefined) return;
      appendAuditLog({ store, workspaceId: run.workspaceId, ids: opts.ids }, { entityKind: 'install', entityId: run.version, action, actor: run.actor, at: step.at });
    },
    newId: () => randomBytes(8).toString('hex'),
    log: opts.log,
  };

  const installer = createRepairInstaller(ports);
  let timer: ReturnType<typeof setInterval> | undefined;
  return {
    installer,
    ports,
    verbSeen: (seen) => {
      // A person who changes something, or any call of an agent, a token or a plugin. A read of the Studio is not
      // counted: an open tab reads by itself.
      if (seen.governed || seen.kind !== 'read') lastHere = opts.clock.now();
    },
    start: () => {
      readLastAgentCall();
      installer.atStart();
      timer = setInterval(() => {
        readLastAgentCall();
        installer.tick();
      }, REPAIR_TICK_MS);
      timer.unref?.();
    },
    released: (run) => installer.released(run),
    stop: () => {
      if (timer !== undefined) clearInterval(timer);
      timer = undefined;
      // TILL is closing: a run before its switch ends `interrupted` (no failure). A run that was handed over is the guard's.
      installer.interrupt();
    },
  };
}

/**
 * THE COMMAND OF THIS FILE, run as `node <package>/dist/api/repair-install-host.js prove <working copy>` by the TILL that
 * installs (`repairProof.ts`, `runHelper`): THIS build opens the copy with its ordinary open (schema pass included, no
 * hold) and says its version and how many journal entries it read, as one line of JSON. Whoever asked compares the copy's
 * bytes before and after. A copy of an older book format is refused, not upgraded.
 */
export function repairHelperMain(argv: readonly string[]): { code: number; said: Record<string, unknown> } {
  const [command, ...rest] = argv;
  try {
    if (command === 'prove' && rest[0] !== undefined) {
      const store = new SqliteStore({ location: rest[0], holdFile: null, beforeUpgrade: refuseUpgrade('The proof of a repair') });
      try {
        return { code: 0, said: { version: TILL_PACKAGE_VERSION, generation: SCHEMA_GENERATION, entries: entriesOf(store.db) } };
      } finally {
        store.close();
      }
    }
    return { code: 2, said: { failed: 'unknown command' } };
  } catch (e) {
    return { code: 1, said: { failed: e instanceof Error ? (e.message.split('\n')[0] ?? e.name) : String(e) } };
  }
}

// Only when this file itself is what node was started with, never when it is imported.
const started = process.argv[1];
if (started !== undefined && /repair-install-host\.js$/.test(started)) {
  let self = false;
  try {
    self = realpathSync(started) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    self = false;
  }
  if (self) {
    const { code, said } = repairHelperMain(process.argv.slice(2));
    process.stdout.write(`${JSON.stringify(said)}\n`);
    process.exitCode = code;
  }
}
