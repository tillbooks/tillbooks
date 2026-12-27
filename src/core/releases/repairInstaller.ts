/**
 * O01 §2e (the owner's answer on I1, 26.12.2026: «TILL repairs it by itself»): THE INSTALLER BEHIND THE PORT.
 *
 * `repairInstall.ts` says which version repairs a warning and what the screens are told; this file is what answers
 * through `RepairInstallPort` once a host wired it in (`api/repair-install-host.ts`, by `till up` alone). Every outside
 * effect (npm, the backup, processes, the clock, the state file, the audit log) is a port, so the whole order runs in
 * the suites with fakes: no network, no npm, no restart.
 *
 * WHAT MAY INSTALL. Only the version the warning about the running TILL NAMES as its repair (`fix=`), newer than the
 * one that runs, the newest of its channel (the one version whose book format is known), with the same book format,
 * on an npm install (`npx`, `global`), in a local TILL: never served, never under the desktop app, never while an
 * upgrade holds the book. `repairEligibility` says so from this computer's own cache, a second time and independent of
 * what the caller computed: the answer is asked at the start AND again right before the old TILL is stopped.
 *
 * THE ORDER, so that nothing writes before it is safe:
 *   0. NPM IS ASKED NOW (`askNpm`): is this version still offered, unwarned, and with which checksum? A version the
 *      publisher took back is never installed from memory. No answer: nothing begins, and it is no failure.
 *   1. BACKUP. A copy of the book is written and then PROVEN readable. No proof, no fetch: the run ends `failed` and
 *      nothing left the machine.
 *   2. FETCH, while the old TILL runs. The exact version goes into a folder of its own (never over the running files),
 *      without running any install script, and its checksum must be the one npm just said.
 *      Then the folder's own `package.json` is read: its version must be exactly the repair and its book format this
 *      build's.
 *   3. THE PROOF ON THE COPY, while the old TILL still runs. The new build opens a working copy of the backup with its
 *      ordinary open and answers with its version; the copy must be byte for byte what it was. A build that has
 *      something to build or to migrate is not a repair of the same book format: the run ends `failed` here, the old
 *      TILL was never stopped, and the new build never met the real book.
 *   4. THE LAST QUESTIONS, right before the old TILL closes: is this still the repair the warning names (npm is asked a second
 *      time), does no job and no bank worker run (a person's click waits for that too), and, for a run nobody clicked,
 *      does the computer still want it (`policy`) and is the moment still quiet? If not, the run WAITS (`waiting`), the
 *      fetched folder is kept, and a later tick asks again. The fetch can take minutes, and somebody may have begun to
 *      work in them.
 *   5. THE SWITCH is not in this file. The fetched, proven version is handed to the guard of this process
 *      (`api/up-guard.ts`, `handOver`), which closes this TILL, starts the new one as its child and opens this one again
 *      when anything goes wrong. This file knows no process numbers and starts nothing.
 *   6. Every step is appended to the state file and copied into the book's audit log by the TILL that holds the book.
 *
 * «ABBRECHEN» works in steps 1 to 4. Once the run is `switching` there is no button back: the way back is automatic.
 *
 * ONE INSTALL PER COMPUTER, SO ONE DECISION PER COMPUTER (`strictestChoices`). The setting is a company's, the install
 * is the computer's. The strictest company of the book decides what happens unasked: one company on `off` (or with
 * the update check or the warnings turned off) and nothing installs by itself; else one on `next_start` and it waits
 * for the next start; the longest quiet minutes count. A person's «Jetzt installieren» still runs.
 *
 * WHEN IT STARTS BY ITSELF. `quiet`: on a tick of the host, when the last request of a person or an agent is older than
 * `releases.repair_quiet_minutes` and no job runs; asked again at step 4. `next_start`: the repair is noted in the
 * state file and the run begins when TILL is next started (`atStart`), never by a tick; at step 4 it waits for a job
 * that runs (the start's own bank catch-up). `off`: never by itself. A person's start does not wait for a quiet moment.
 *
 * ONE RUN. A second start while one runs answers `running` and begins nothing. A run that FAILED stays failed for that
 * version: the port answers `unavailable`, the screens show the line to copy, and neither a tick nor a click tries
 * again (a repair that cannot install must not restart TILL in a loop). A newer repair gets a fresh run. A run that
 * was CANCELLED, called off or INTERRUPTED (TILL closed during the fetch, Ctrl-C, a crash before the switch) is not a
 * failure: nothing was replaced, and the version may install later.
 *
 * `done` MEANS THE REPAIR RUNS. A run that ended `done` answers `done` only while the TILL that reads it IS that
 * version. When the old version runs again (a global install whose `till` command could not be moved, started by
 * hand), the answer is what it would be with no run: the repair is planned again.
 *
 * AFTER A CRASH (`reconcile`, at every start and tick). A run without an end that this process did not begin is closed as
 * `interrupted`, wherever it stood: the book is whole (one version of one format closed or wrote it), the last backup is
 * there, and the version may install later.
 */

import { compareVersions, isVersion } from './notes.js';
import { formatChangeOf, type InstallKind, type RepairWord, type UpdateCache } from './updateCheck.js';
import { warningFor } from './versionWarning.js';
import { repairOf, type RepairInstallAnswer, type RepairInstallMode, type RepairInstallPort } from './repairInstall.js';
import type { RepairRun, RepairState, RepairStep } from './repairState.js';

/** How long the new version has to answer with its version before TILL goes back (workspace setting, seconds). */
export const REPAIR_ANSWER_SECONDS_SETTING = 'releases.repair_answer_seconds';
export const REPAIR_ANSWER_SECONDS_DEFAULT = 90;

/** The actor of a run nobody clicked: the quiet moment, or the next start. */
export const REPAIR_SYSTEM_ACTOR = 'system';

export type RepairRefusal = 'served' | 'supervised' | 'held' | 'install_kind' | 'no_book' | 'no_warning' | 'not_named_repair' | 'not_newer' | 'book_format';

/** What this computer knows about itself and about npm's last answer. */
export interface RepairHostFacts {
  /** The version of the code that runs. */
  readonly installed: string;
  readonly installKind: InstallKind;
  /** True in served or cloud mode: a proxy stands between the person and this process. */
  readonly served: boolean;
  /** True under the desktop app, which starts and stops its own server. */
  readonly supervised: boolean;
  /** True while somebody else holds the book: an upgrade (`TILL_HOLD_FILE`), or the TILL that started this one. */
  readonly held: boolean;
  /** True when the open book is a file other processes can open (not the in-memory stand-in). */
  readonly book: boolean;
  /** This build's book generation. */
  readonly ownGeneration: number;
  /** What npm last said (`updateCheck.ts`), or null. */
  readonly cache: UpdateCache | null;
}

/**
 * Whether `version` may install by itself on this computer. Reads only what it is given. The order of the refusals is
 * the order a person would care about: where TILL runs, how it was installed, then what the warning says.
 */
export function repairEligibility(version: string, facts: RepairHostFacts): { ok: true } | { ok: false; reason: RepairRefusal } {
  const no = (reason: RepairRefusal): { ok: false; reason: RepairRefusal } => ({ ok: false, reason });
  if (facts.served) return no('served');
  if (facts.supervised) return no('supervised');
  if (facts.held) return no('held');
  if (facts.installKind !== 'npx' && facts.installKind !== 'global') return no('install_kind');
  if (!facts.book) return no('no_book');
  const cache = facts.cache;
  if (cache === null || cache.warningsCheckedAt === null) return no('no_warning');
  const warning = warningFor(cache.warnings, facts.installed);
  if (warning === null) return no('no_warning');
  if (!isVersion(version) || !isVersion(facts.installed) || compareVersions(version, facts.installed) <= 0) return no('not_newer');
  // The newest version counts only when npm's answer was about this install's own version and channel.
  const latest = cache.installed === facts.installed ? cache.latest : null;
  const newer = latest !== null && isVersion(latest) && compareVersions(latest, facts.installed) > 0;
  const formatChange = newer ? formatChangeOf(cache.bookGeneration, facts.ownGeneration) : 'unknown';
  const repair = repairOf(warning, { installed: facts.installed, latest, formatChange, warned: cache.warnings });
  if (repair === null || !repair.named || repair.version !== version) return no('not_named_repair');
  // The book format is declared for the newest version alone; any other version, or one that does not say, never installs.
  if (version !== latest || formatChange !== false) return no('book_format');
  return { ok: true };
}

/** The three choices of Einstellungen › Versionen: one company's, or the computer's (`strictestChoices`). */
export interface RepairChoices {
  readonly mode: RepairInstallMode;
  readonly quietMinutes: number;
  readonly answerSeconds: number;
}

const MODE_RANK: Readonly<Record<RepairInstallMode, number>> = { quiet: 0, next_start: 1, off: 2 };

/**
 * ONE DECISION FOR THE COMPUTER out of what its companies chose: the strictest. `off` beats `next_start` beats
 * `quiet`; the longest quiet minutes and the longest answer time count. Null when no company said anything.
 */
export function strictestChoices(all: readonly RepairChoices[]): RepairChoices | null {
  let out: RepairChoices | null = null;
  for (const c of all) {
    out =
      out === null
        ? c
        : {
            mode: MODE_RANK[c.mode] > MODE_RANK[out.mode] ? c.mode : out.mode,
            quietMinutes: Math.max(out.quietMinutes, c.quietMinutes),
            answerSeconds: Math.max(out.answerSeconds, c.answerSeconds),
          };
  }
  return out;
}

/** How long nothing begins unasked after npm gave no answer; twice as long after each further silence, up to the longest. */
export const NPM_SILENT_MS = 15 * 60_000;
export const NPM_SILENT_MAX_MS = 6 * 60 * 60_000;

/** What a fetch that was stopped from outside (TILL closing, Ctrl-C reaching npm) rejects with: not a failure. */
export const FETCH_INTERRUPTED = 'interrupted';

/** Every outside effect of the installer. */
export interface RepairInstallerPorts {
  now(): string;
  facts(): RepairHostFacts;
  /**
   * What THE COMPUTER decided, read fresh from every company of the book (`strictestChoices`; a company whose update
   * check or warnings are off counts as `off`). Null when it cannot be read: then nothing installs unasked.
   */
  policy(): RepairChoices | null;
  /** When a person or an agent last asked this TILL for something (ISO), or null when nobody did. */
  lastRequestAt(): string | null;
  /** True while a job or a bank worker runs: then nothing is switched, whoever asked. */
  jobRunning(): boolean;
  /** Ask npm now, whatever was remembered: is `version` still offered, and with which checksum (`askAboutRepair`)? */
  askNpm(version: string): Promise<RepairWord>;
  /** Write a copy of the book and say where. */
  takeBackup(run: Pick<RepairRun, 'id' | 'from' | 'version'>): { path: string; sha256: string };
  /** Prove the copy: a whole book that can be read, at this build's format. */
  verifyBackup(backup: { path: string; sha256: string }): { ok: true } | { ok: false; reason: string };
  /**
   * Fetch exactly `version` into a folder of its own, beside what runs, and say the package folder. Rejects when what
   * arrived does not have the checksum `integrity`. A fetch that was
   * stopped from outside rejects with an error whose `code` is `FETCH_INTERRUPTED`.
   */
  fetchVersion(version: string, integrity: string, signal: AbortSignal): Promise<{ dir: string }>;
  /** What a package folder's own `package.json` says, or null. */
  readPackage(dir: string): { version: string; bookGeneration: number | null } | null;
  /**
   * Let the build in `dir` open a working copy of `backup` and answer as `version` (`repairProof.ts`,
   * `proveOnCopy`): ok only when the copy is byte for byte what it was afterwards. Never the real book.
   */
  proveOnCopy(run: Pick<RepairRun, 'id' | 'version'>, dir: string, backup: { path: string; sha256: string }): Promise<{ ok: true } | { ok: false; reason: string }>;
  /** For a global install: how the `till` command is moved once the new version answered; null for npx. */
  finalizeFor(version: string, kind: 'npx' | 'global'): { command: readonly string[]; dir: string } | null;
  readState(): RepairState;
  /** Remember the state. Never throws: a file that cannot be written costs the memory after a restart, nothing else. */
  writeState(state: RepairState): void;
  /**
   * Hand the fetched, proven version to the guard, which begins to close this TILL before this call returns. False: this
   * TILL is closing already for another reason, and nothing was begun.
   */
  handOver(run: RepairRun): boolean;
  /** Remove working copies of the book that a TILL which went down left behind. */
  sweep(): void;
  /** One step into the book's audit log. Throws when the book cannot be written now (then it is tried again later). */
  audit(run: RepairRun, step: RepairStep): void;
  newId(): string;
  log(line: string): void;
}

export interface RepairInstaller {
  /** What `ApiDeps.repairInstall` carries. */
  readonly port: RepairInstallPort;
  /** Once, when the host has started: finish what a crash left, write the audit rows, begin a `next_start` install. */
  atStart(): void;
  /** Every half minute while the host runs: a quiet moment begins the planned install, or lets a waiting one go on. */
  tick(): void;
  /**
   * This TILL was started for the run and has been released: it holds the book now, so the run is `done` and its steps
   * go into the audit log. `command` (later, a global install): whether the `till` command was moved.
   */
  released(run: RepairRun): void;
  commandMoved(moved: boolean): void;
  /** TILL is closing (Ctrl-C, a stop): a run before its switch ends `interrupted`, which is not a failure. */
  interrupt(): void;
  /** The run in flight, for the suites: resolves when the steps of this process are over. */
  idle(): Promise<void>;
}

const BEFORE_SWITCH: ReadonlySet<string> = new Set(['backup', 'fetching', 'fetched', 'proving', 'waiting']);
const ACTIVE: ReadonlySet<string> = new Set([...BEFORE_SWITCH, 'switching']);

const UNAVAILABLE: RepairInstallAnswer = { state: 'unavailable', plannedAt: null };
const NONE: RepairInstallAnswer = { state: 'none', plannedAt: null };

interface Flight {
  readonly run: RepairRun;
  readonly abort: AbortController;
  cancelled: boolean;
  interrupted: boolean;
  over: Promise<void>;
}

export function createRepairInstaller(ports: RepairInstallerPorts): RepairInstaller {
  let state: RepairState = ports.readState();
  /** The repair the screens last asked about: what a tick may begin. `plannedAt` is the time last shown for it. */
  let plan: { version: string; workspaceId: string | null; plannedAt: string | null } | null = null;
  /** What each company that asked said it chose: the computer's decision where `policy` cannot be read. */
  const asked = new Map<string, RepairChoices>();
  /** The run whose steps this process is doing, and its «Abbrechen». */
  let flight: Flight | null = null;

  /** When npm last gave no answer: nothing begins or goes on unasked for a while. */
  let silentAt: string | null = null;
  /** How often in a row. A computer that stays offline for days must not fill the book's audit log with attempts. */
  let silences = 0;
  const npmSilent = (): boolean => silentAt !== null && Date.parse(ports.now()) - Date.parse(silentAt) < Math.min(NPM_SILENT_MS * 2 ** (silences - 1), NPM_SILENT_MAX_MS);

  const save = (): void => ports.writeState(state);
  const note = (run: RepairRun, step: string, detail?: string): void => {
    run.steps.push({ at: ports.now(), step, ...(detail === undefined ? {} : { detail }) });
    save();
    flushAudit();
  };
  /** The runs this very process began: any other half-done one is a TILL's that is gone. */
  const begun = new Set<string>();
  const running = (run: RepairRun): RepairInstallAnswer => ({ state: 'running', plannedAt: run.plannedAt ?? null });
  const decide = (): RepairChoices | null => ports.policy() ?? strictestChoices([...asked.values()]);
  const isQuiet = (minutes: number): boolean => {
    const last = ports.lastRequestAt();
    return last === null || Date.parse(ports.now()) - Date.parse(last) >= minutes * 60_000;
  };
  const earliest = (minutes: number, now: string): string => {
    const last = ports.lastRequestAt();
    return new Date(last === null ? Date.parse(now) : Math.max(Date.parse(last) + minutes * 60_000, Date.parse(now))).toISOString();
  };

  /** Copy the steps the audit log does not hold yet. Never fatal. */
  function flushAudit(): void {
    const run = state.run;
    if (run === null || run.audited >= run.steps.length) return;
    try {
      while (run.audited < run.steps.length) {
        const step = run.steps[run.audited];
        if (step !== undefined) ports.audit(run, step);
        run.audited += 1;
      }
    } catch (e) {
      // A held or busy book: the rows follow at the next tick. The state file keeps every step until then.
      ports.log(`repair install: audit rows wait (${e instanceof Error ? e.message : String(e)})`);
    }
    save();
  }

  function fail(run: RepairRun, reason: string): void {
    run.phase = 'failed';
    run.reason = reason;
    ports.log(`repair install: ${run.version} was not installed (${reason}). TILL ${run.from} keeps running.`);
    note(run, 'failed', reason);
  }

  /** End a run before its switch without calling it a failure: nothing was replaced, the version may install later. */
  function end(run: RepairRun, phase: 'cancelled' | 'interrupted', step: string, detail?: string): void {
    run.phase = phase;
    note(run, step, detail);
  }

  /** A run without an end that this process did not begin: the TILL that did it is gone. Nothing is decided by it. */
  function reconcile(): void {
    // Held, this TILL is the new one of a switch that goes on: the run is the old TILL's until it lets go.
    if (ports.facts().held) return;
    state = flight === null ? ports.readState() : state;
    const run = state.run;
    if (run === null || flight !== null || !ACTIVE.has(run.phase) || begun.has(run.id)) return;
    end(run, 'interrupted', run.phase === 'switching' ? 'interrupted_during_switch' : 'interrupted_before_switch');
  }

  /** Whether a run that ended `done` is the truth now: the TILL that reads it IS the repair. */
  const doneHolds = (run: RepairRun): boolean => ports.facts().installed === run.version;

  function fly(run: RepairRun, from: 'backup' | 'gate'): Flight {
    const mine: Flight = { run, abort: new AbortController(), cancelled: false, interrupted: false, over: Promise.resolve() };
    flight = mine;
    mine.over = steps(mine, from).finally(() => {
      if (flight === mine) flight = null;
    });
    return mine;
  }

  /** Begin a run. The caller has decided that it may; this asks once more, by itself. */
  function begin(version: string, actor: string, workspaceId: string | null, answerSeconds: number, trigger: RepairRun['trigger']): RepairInstallAnswer {
    reconcile();
    const last = state.run;
    if (flight !== null) return running(flight.run);
    if (last !== null && ACTIVE.has(last.phase) && last.phase !== 'waiting') return running(last);
    if (last !== null && last.version === version && last.phase === 'failed') return UNAVAILABLE;
    if (last !== null && last.version === version && last.phase === 'done' && doneHolds(last)) return { state: 'done', plannedAt: null };
    const facts = ports.facts();
    const may = repairEligibility(version, facts);
    if (!may.ok) {
      ports.log(`repair install: ${version} does not install by itself here (${may.reason}).`);
      return UNAVAILABLE;
    }
    // A run that waited for a quiet moment for another version is over: this one takes its place.
    if (last !== null && last.phase === 'waiting') end(last, 'cancelled', 'called_off', `replaced by ${version}`);
    const kind = facts.installKind === 'global' ? 'global' : 'npx';
    const run: RepairRun = {
      id: ports.newId(),
      version,
      from: facts.installed,
      kind,
      phase: 'backup',
      reason: null,
      startedAt: ports.now(),
      trigger,
      plannedAt: plan !== null && plan.version === version ? plan.plannedAt : null,
      actor,
      workspaceId,
      newDir: null,
      answerSeconds: Number.isFinite(answerSeconds) && answerSeconds > 0 ? Math.round(answerSeconds) : REPAIR_ANSWER_SECONDS_DEFAULT,
      backup: null,
      finalBackup: null,
      finalize: ports.finalizeFor(version, kind),
      steps: [],
      audited: 0,
    };
    // The steps of the run before this one reach the audit log before its record is replaced.
    flushAudit();
    begun.add(run.id);
    state = { ...state, run, cancelled: null, nextStart: null };
    note(run, 'started', `${run.from} -> ${run.version} (${kind}, ${actor})`);
    fly(run, 'backup');
    return running(run);
  }

  /** Steps 1 to 4, and the hand-over to the guard. `from: 'gate'` is a run that waited: it begins at step 4. */
  async function steps(mine: Flight, from: 'backup' | 'gate'): Promise<void> {
    const run = mine.run;
    /** True when the run was ended from outside («Abbrechen», TILL closing): the steps stop where they are. */
    const stopped = (): boolean => {
      if (mine.interrupted) return true;
      if (!mine.cancelled) return false;
      if (run.phase !== 'cancelled') end(run, 'cancelled', 'cancelled');
      return true;
    };
    /** What is on disk is read from the package's own file, never assumed from what was asked of npm. */
    const onDiskOk = (dir: string): boolean => {
      const onDisk = ports.readPackage(dir);
      if (onDisk === null || onDisk.version !== run.version) return fail(run, `wrong_version_on_disk: ${onDisk?.version ?? 'unreadable'}`), false;
      if (onDisk.bookGeneration !== ports.facts().ownGeneration) return fail(run, `book_format_on_disk: ${String(onDisk.bookGeneration)}`), false;
      return true;
    };
    try {
      // The answer to the click goes out first: the copy of a large book takes a moment.
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (stopped()) return;
      /** NPM, NOW. Null when the run is over: the version was taken back, npm is silent, or somebody stopped the run. */
      const askedNpm = async (): Promise<string | null> => {
        const said = await ports.askNpm(run.version).catch((): RepairWord => ({ ok: false, reason: 'no_answer' }));
        if (stopped()) return null;
        if (!said.ok && said.reason === 'no_answer') {
          silentAt = ports.now();
          silences += 1;
          if (run.trigger !== 'person' && run.newDir !== null) {
            // Fetched and proven already: it keeps its folder and asks again later.
            if (run.phase !== 'waiting') {
              run.phase = 'waiting';
              note(run, 'waiting_for_npm');
            }
            return null;
          }
          // The next start asks again; a planned install begins again by itself; a person clicks again.
          if (run.trigger === 'next_start') state = { ...state, nextStart: { version: run.version, workspaceId: run.workspaceId } };
          return end(run, 'interrupted', 'npm_gave_no_answer'), null;
        }
        silentAt = null;
        silences = 0;
        if (!said.ok) return fail(run, `no_longer: ${said.reason}`), null;
        const still = repairEligibility(run.version, ports.facts());
        if (!still.ok) return fail(run, `no_longer: ${still.reason}`), null;
        return said.integrity;
      };
      if (from === 'backup') {
        // 0. IS IT STILL OFFERED? Never answered from memory.
        const integrity = await askedNpm();
        if (integrity === null) return;
        // 1. THE BACKUP, PROVEN, BEFORE ANYTHING ELSE.
        let backup: { path: string; sha256: string };
        try {
          backup = ports.takeBackup(run);
        } catch (e) {
          return fail(run, `backup_failed: ${e instanceof Error ? e.message : String(e)}`);
        }
        const proof = ports.verifyBackup(backup);
        if (!proof.ok) return fail(run, `backup_not_verified: ${proof.reason}`);
        run.backup = backup;
        note(run, 'backup_verified', backup.path);
        if (stopped()) return;

        // 2. THE NEW VERSION, BESIDE WHAT RUNS.
        run.phase = 'fetching';
        save();
        let fetched: { dir: string };
        try {
          fetched = await ports.fetchVersion(run.version, integrity, mine.abort.signal);
        } catch (e) {
          if (stopped()) return;
          // npm was stopped from outside (Ctrl-C reaches it before it reaches this process): a stop is no failure.
          if ((e as { code?: unknown } | null)?.code === FETCH_INTERRUPTED) return end(run, 'interrupted', 'interrupted_before_switch', 'fetch');
          return fail(run, `fetch_failed: ${e instanceof Error ? e.message : String(e)}`);
        }
        if (stopped()) return;
        if (!onDiskOk(fetched.dir)) return;
        run.newDir = fetched.dir;
        run.phase = 'fetched';
        note(run, 'fetched', fetched.dir);

        // 3. THE NEW BUILD ON A COPY OF THE BOOK, while the old TILL still runs and nothing is replaced.
        run.phase = 'proving';
        save();
        const proven = await ports.proveOnCopy(run, fetched.dir, backup).catch((e: unknown) => ({ ok: false as const, reason: e instanceof Error ? e.message : String(e) }));
        if (stopped()) return;
        if (!proven.ok) return fail(run, `not_proven_on_copy: ${proven.reason}`);
        note(run, 'proven_on_copy');
      } else if (run.newDir === null || !onDiskOk(run.newDir)) {
        // A run that waited: the folder it kept is read again before anything goes on.
        if (run.phase !== 'failed') fail(run, 'wrong_version_on_disk: unreadable');
        return;
      }

      // 4. THE LAST QUESTIONS, right before the old TILL stops: does the computer still want it, is the moment free?
      const mayNow = (): boolean => {
        const still = repairEligibility(run.version, ports.facts());
        if (!still.ok) return fail(run, `no_longer: ${still.reason}`), false;
        let quiet = true;
        if (run.trigger !== 'person') {
          // Nobody clicked: the computer must still want it, and the moment must be quiet NOW, not when the run began.
          const policy = ports.policy();
          if (policy !== null && policy.mode !== run.trigger) {
            if (plan !== null && plan.version === run.version && policy.mode === 'off') plan = null;
            return end(run, 'cancelled', 'called_off', `the setting reads ${policy.mode}`), false;
          }
          // What cannot be read is no yes: the run waits.
          quiet = policy !== null && (run.trigger !== 'quiet' || isQuiet(policy.quietMinutes));
        }
        // A job or a bank worker writes into the book on its own: the switch waits for it, whoever asked for the repair.
        if (quiet && !ports.jobRunning()) return true;
        if (run.phase !== 'waiting') {
          run.phase = 'waiting';
          note(run, run.trigger === 'person' ? 'waiting_for_job' : 'waiting_for_quiet');
        }
        return false;
      };
      if (stopped() || !mayNow()) return;
      // Then npm once more, because the fetch or the wait took its time; and the moment again, because npm did.
      if ((await askedNpm()) === null || !mayNow()) return;
      run.phase = 'switching';
      note(run, 'handed_over');
      // Nothing may come between the questions above and this call: the guard begins to close this TILL inside it.
      if (!ports.handOver(structuredClone(run))) end(run, 'interrupted', 'interrupted_before_switch', 'TILL is closing');
    } catch (e) {
      if (!ACTIVE.has(run.phase) || run.phase === 'switching') return;
      fail(run, `error: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** The time limit of a person's run: the computer's, read fresh; else what the verb just read from the company. */
  function answerSecondsOf(given?: number): number {
    return ports.policy()?.answerSeconds ?? given ?? strictestChoices([...asked.values()])?.answerSeconds ?? REPAIR_ANSWER_SECONDS_DEFAULT;
  }

  /** What the last run says about `version`, or null when it says nothing. */
  function ofRun(version: string, now: string): RepairInstallAnswer | null {
    const run = flight?.run ?? state.run;
    if (run === null || run === undefined) return null;
    if (run.phase === 'waiting') {
      // Everything is ready and the run waits for its moment: to the screens that is `planned`, with the new time.
      if (run.version !== version) return null;
      // Clicked, and it goes on as soon as the job is over.
      if (run.trigger === 'person') return running(run);
      const policy = decide();
      return { state: 'planned', plannedAt: run.trigger === 'quiet' && policy !== null ? earliest(policy.quietMinutes, now) : null };
    }
    if (ACTIVE.has(run.phase)) return running(run);
    if (run.version !== version) return null;
    if (run.phase === 'failed') return UNAVAILABLE;
    // `done` is said only while the repair is what runs. The old version started again by hand is not `done`.
    if (run.phase === 'done' && doneHolds(run)) return { state: 'done', plannedAt: null };
    return null;
  }

  const port: RepairInstallPort = {
    status(input) {
      const workspaceId = input.workspaceId ?? null;
      // What this company chose is remembered whatever the answer: it is part of the computer's decision.
      asked.set(workspaceId ?? '', { mode: input.mode, quietMinutes: input.quietMinutes, answerSeconds: input.answerSeconds ?? REPAIR_ANSWER_SECONDS_DEFAULT });
      const said = ofRun(input.version, input.now);
      if (said !== null) return said;
      if (!repairEligibility(input.version, ports.facts()).ok) return UNAVAILABLE;
      // ONE decision for the computer: a company that says `quiet` does not undo another one's `off`.
      const policy = decide();
      if (policy === null || policy.mode === 'off') {
        plan = null;
        return NONE;
      }
      if (state.cancelled === input.version) return NONE;
      if (policy.mode === 'next_start') {
        plan = { version: input.version, workspaceId, plannedAt: null };
        return { state: 'planned', plannedAt: null };
      }
      const at = earliest(policy.quietMinutes, input.now);
      plan = { version: input.version, workspaceId, plannedAt: at };
      return { state: 'planned', plannedAt: at };
    },
    start(input) {
      reconcile();
      if (ports.facts().held && state.run !== null && ACTIVE.has(state.run.phase)) return running(state.run);
      const waits = flight === null ? state.run : flight.run;
      if (waits !== null && waits.version === input.version && BEFORE_SWITCH.has(waits.phase) && waits.trigger !== 'person') {
        // A person's «Jetzt» on a run that began by itself: it waits for no quiet moment any more.
        waits.trigger = 'person';
        note(waits, 'started_by_person', input.actor);
        if (flight === null && waits.phase === 'waiting') fly(waits, 'gate');
        return running(waits);
      }
      return begin(input.version, input.actor, input.workspaceId ?? null, answerSecondsOf(input.answerSeconds), 'person');
    },
    cancel(input) {
      if (flight !== null && flight.run.version === input.version) {
        // Once the run is the guard's, the old TILL is closing: there is no way back by a button.
        if (!BEFORE_SWITCH.has(flight.run.phase)) return running(flight.run);
        flight.cancelled = true;
        flight.abort.abort();
        state.cancelled = input.version;
        plan = null;
        save();
        return NONE;
      }
      const run = state.run;
      if (run !== null && run.version === input.version && run.phase === 'waiting') {
        // The run that waits for a quiet moment is called off; the folder it fetched is fetched anew another time.
        plan = null;
        state = { ...state, cancelled: input.version, nextStart: null };
        end(run, 'cancelled', 'cancelled');
        return NONE;
      }
      const said = ofRun(input.version, input.now);
      if (said !== null) return said;
      if (!repairEligibility(input.version, ports.facts()).ok) return UNAVAILABLE;
      // «Abbrechen» of a planned install: it does not plan itself again, until a person starts it.
      plan = null;
      state = { ...state, cancelled: input.version, nextStart: null };
      save();
      return NONE;
    },
  };

  const forgetNextStart = (): void => {
    if (state.nextStart === null) return;
    state = { ...state, nextStart: null };
    save();
  };

  function tick(): void {
    try {
      reconcile();
      flushAudit();
      if (flight !== null) return;
      const waits = state.run;
      if (waits !== null && waits.phase === 'waiting') {
        if (npmSilent()) return;
        // The run that waits asks its last questions again; they let it go on, wait longer, or call it off.
        fly(waits, 'gate');
        return;
      }
      const policy = ports.policy();
      // Settings that cannot be read are no yes: nothing begins, and the next tick reads them again.
      if (policy === null) return;
      if (policy.mode === 'off') {
        // No company asks, or one said no (the setting, or the check or the warnings turned off): the plan ends.
        plan = null;
        forgetNextStart();
        return;
      }
      if (plan === null) return;
      if (state.cancelled === plan.version) return forgetNextStart();
      if (ofRun(plan.version, ports.now()) !== null || !repairEligibility(plan.version, ports.facts()).ok) return;
      if (policy.mode === 'next_start') {
        // Never while TILL runs: only the note for the next start.
        if (state.nextStart?.version !== plan.version || state.nextStart.workspaceId !== plan.workspaceId) {
          state = { ...state, nextStart: { version: plan.version, workspaceId: plan.workspaceId } };
          save();
        }
        return;
      }
      forgetNextStart();
      if (npmSilent() || ports.jobRunning() || !isQuiet(policy.quietMinutes)) return;
      begin(plan.version, REPAIR_SYSTEM_ACTOR, plan.workspaceId, policy.answerSeconds, 'quiet');
    } catch (e) {
      ports.log(`repair install: tick failed (${e instanceof Error ? e.message : String(e)})`);
    }
  }

  function atStart(): void {
    try {
      reconcile();
      if (state.run === null || !ACTIVE.has(state.run.phase)) ports.sweep();
      flushAudit();
      const next = state.nextStart;
      if (next === null || flight !== null) return;
      // The computer's decision, read fresh: at a start nobody has asked yet, so it cannot come from the screens.
      const policy = ports.policy();
      // The note is used once. A computer that chose otherwise in the meantime gets no install at this start.
      state = { ...state, nextStart: null };
      save();
      if (policy === null || policy.mode !== 'next_start' || state.cancelled === next.version) return;
      begin(next.version, REPAIR_SYSTEM_ACTOR, next.workspaceId, policy.answerSeconds, 'next_start');
    } catch (e) {
      ports.log(`repair install: start check failed (${e instanceof Error ? e.message : String(e)})`);
    }
  }

  function released(run: RepairRun): void {
    begun.add(run.id);
    state = { ...state, run };
    run.phase = 'done';
    run.reason = null;
    note(run, 'done', run.version);
  }

  function commandMoved(moved: boolean): void {
    const run = state.run;
    if (run === null || run.phase !== 'done' || run.finalize === null) return;
    note(run, moved ? 'command_moved' : 'command_not_moved', run.finalize.dir);
    if (!moved) ports.log(`repair install: TILL ${run.version} runs, but the \`till\` command could not be moved to it.`);
  }

  function interrupt(): void {
    try {
      const mine = flight;
      if (mine === null || mine.interrupted || !BEFORE_SWITCH.has(mine.run.phase)) return;
      // Said and written at once: the process may be gone before the fetch notices that it was stopped.
      mine.interrupted = true;
      end(mine.run, 'interrupted', 'interrupted_before_switch', 'TILL was closed');
      mine.abort.abort();
    } catch (e) {
      ports.log(`repair install: the stop could not be noted (${e instanceof Error ? e.message : String(e)})`);
    }
  }

  return { port, atStart, tick, released, commandMoved, interrupt, idle: () => flight?.over ?? Promise.resolve() };
}
