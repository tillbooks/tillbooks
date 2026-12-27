/**
 * O01 §2e: THE GUARD OF `till up`: it owns the process. It starts TILL, keeps the signal handlers, switches to a repair,
 * opens the old TILL again when that does not work, and exits. `bin/till.mjs up` only calls it.
 * The design is docs/planning/2026-12-26-repair-installer-redesign.md; the rules in short:
 *
 * THE OLD TILL DOES NOT END BEFORE THE NEW ONE STANDS. This process (P) closes the book, starts the new TILL (N) as its own
 * child and listens to it on the channel Node opens between the two. If anything goes wrong it opens the book again itself,
 * with the code it already has in memory (`back`). No third process, no hand-over file, nothing to guess.
 *
 *   P: close, final backup and its proof, start N (`TILL_HELD_BY=parent`), wait for `ready` {version, book}, send `release`,
 *   wait for `released`, move the global `till` command, then stay as N's quiet parent and end with its exit code.
 *
 * THE POINT OF NO RETURN is the moment before `release` is sent. Until then N cannot write (`ParentHold`), and P may end it.
 * From then on N may write: P never ends N and never starts beside it. Only N's own end before `released` opens the old TILL
 * again; an end after `released` is the end of TILL.
 *
 * N, HELD: the hold is in N's memory alone. A channel that closes before `release` came (P was killed) ends N at once; it
 * never wrote. After the release a closed channel means nothing.
 *
 * SIGNALS. Ctrl-C reaches P and N both (one terminal, one group), and so does a service manager's SIGTERM. P never passes
 * SIGINT on, and SIGTERM only when N is still there a moment later. Both keep their handlers: a second signal while closing
 * changes nothing. A signal before the release means the person wants TILL to end: P ends N, then itself.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { constants } from 'node:os';
import { join } from 'node:path';

import { readPackageFacts } from '../core/releases/repairProof.js';
import { REPAIR_LOG_FILE, capRepairLog, readRepairState, recallRepairState, rememberRepairState, repairDir, type RepairMemory, type RepairRun } from '../core/releases/repairState.js';
import { ParentHold } from '../core/store/hold.js';
import { TILL_PACKAGE_VERSION } from '../core/version.js';
import { ensureDbChoice, resolveSupportDir } from './db-path.js';
import { finalBackupAndProof, npmEnv } from './repair-install-host.js';
import { resolvePortEnv } from './serve.js';
import { releaseLock } from './up-lock.js';
import { LockNotWrittenError, openStudioLink, redactStudioLink, startUp, type UpHandle, type UpOptions, type UpResult } from './up.js';

/** Set to `parent` for a TILL that another TILL starts and holds. Read once and removed: nothing started later inherits it. */
export const HELD_BY_ENV = 'TILL_HELD_BY';

/** The deadlines of the switch. Constants; the suites pass shorter ones. */
export interface GuardLimits {
  /** How long the new TILL has to end after SIGTERM, and again after SIGKILL. */
  endMs: number;
  /** How long a SIGTERM waits before it is passed on: a service manager has usually sent it to the new TILL too. */
  passOnMs: number;
  /** How long a lock file that cannot be written keeps the old TILL from opening again, and how often it is tried. */
  lockForMs: number;
  lockEveryMs: number;
  /** How long the global `npm install -g` may take. */
  commandMs: number;
  /** How long the new TILL has to run before the `till` command is moved to it: until then the old one is what starts by hand. */
  commandAfterMs: number;
  /** How soon after its release the new TILL has to fail for its version to count as failed: it is not installed again. */
  soonMs: number;
  /** A second signal after this long is a second Ctrl-C; a sooner one is the first, heard twice (npx passes it on). */
  againMs: number;
}
export const GUARD_LIMITS: GuardLimits = { endMs: 5000, passOnMs: 1000, lockForMs: 60_000, lockEveryMs: 2000, commandMs: 10 * 60_000, commandAfterMs: 60_000, soonMs: 60 * 60_000, againMs: 500 };

export interface GuardOptions {
  /** The suites' way in: shorter deadlines, another program than this node for the new TILL, a fixture for `till up`. */
  limits?: Partial<GuardLimits>;
  execPath?: string;
  up?: Pick<UpOptions, 'drainMs' | 'studioDir' | 'releaseFeed'>;
}

/** Where the book, its copies and the machine's files lie: what the old TILL had open. */
export interface GuardBook {
  readonly path: string;
  readonly backupDir: string;
  readonly supportDir: string;
}

export interface Guard {
  /** Take a fetched, proven version. False: this TILL is closing, or a switch goes on already. */
  handOver(run: RepairRun, book: GuardBook): boolean;
}

type Ready = { version: unknown; book: unknown };
type End = { code: number | null; signal: NodeJS.Signals | null; error: string | null };

/** The new TILL, as its parent sees it. `error` and `exit` are heard from the first moment; the first one counts. */
interface NewTill {
  readonly child: ChildProcess;
  readonly ended: Promise<End>;
  readonly ready: Promise<Ready>;
  readonly released: Promise<void>;
}

const say = (line: string): void => console.error(line);
const words = (e: unknown): string => (e instanceof Error ? (e.message.split('\n')[0] ?? e.name) : String(e));
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** The promise's value, or null when `ms` passed first. */
async function within<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), ms)))]);
  } finally {
    clearTimeout(timer);
  }
}

function listenTo(child: ChildProcess): NewTill {
  let end: (e: End) => void = () => undefined;
  let ready: (r: Ready) => void = () => undefined;
  let released: () => void = () => undefined;
  const till: NewTill = {
    child,
    ended: new Promise((resolve) => (end = resolve)),
    ready: new Promise((resolve) => (ready = resolve)),
    released: new Promise((resolve) => (released = resolve)),
  };
  // A program that is not there gives `error` and never `exit`. An error of a process that did start (a signal or a message
  // that could not be delivered) says nothing about its end: `exit` does.
  child.on('error', (e) => {
    if (child.pid === undefined) end({ code: null, signal: null, error: words(e) });
  });
  child.on('exit', (code, signal) => end({ code, signal, error: null }));
  child.on('message', (message: unknown) => {
    const said = message as { till?: unknown; version?: unknown; book?: unknown } | null;
    if (said?.till === 'ready') ready({ version: said.version, book: said.book });
    if (said?.till === 'released') released();
  });
  return till;
}

/** Signals somebody sends to end a program: no failure of the program. */
const ASKING: ReadonlySet<NodeJS.Signals> = new Set(['SIGINT', 'SIGTERM', 'SIGHUP']);
const howItEnded = (e: End): string => e.error ?? (e.signal !== null ? String(e.signal) : `exit ${String(e.code)}`);
const exitCodeOf = (e: End): number => e.code ?? (e.signal === null ? 1 : 128 + (constants.signals[e.signal] ?? 0));

/** Run `till up` in this process, for as long as it lives. Resolves once TILL runs; a start that fails ends the process. */
export async function guardUp(opts: GuardOptions = {}): Promise<Guard> {
  const limits: GuardLimits = { ...GUARD_LIMITS, ...opts.limits };
  const heldBy = process.env[HELD_BY_ENV];
  delete process.env[HELD_BY_ENV];
  const hold = heldBy === 'parent' ? new ParentHold() : null;
  if (hold !== null && process.send === undefined) {
    say(`till up: ${HELD_BY_ENV}=parent is set, but no TILL started this one. It does not start. Remove the variable and start TILL again.`);
    process.exit(1);
  }
  const noOpen = process.argv.includes('--no-open') || process.env.TILL_NO_OPEN === '1';
  const memory: RepairMemory = { state: null };

  /** The TILL of this process, while it runs. */
  let till: UpHandle | null = null;
  /** A person or a service manager asked for the end. Never taken back. */
  let endAsked = false;
  /** When it was asked first. */
  let endAskedAt = 0;
  /** The TILL that closes right now: a second Ctrl-C cuts what its close still waits for. */
  let closingTill: UpHandle | null = null;
  /** This TILL closes, to end or to start again on another book. */
  let leaving = false;
  /** A restart asked for before the start has returned is queued and run as soon as it has (critic L3 of D166). */
  let restartQueued = false;
  /** The switch that goes on, and what wakes it when somebody asks for the end. */
  let switching: { stop: AbortController; restart: boolean } | null = null;
  /** The new TILL once it may write: from then on it is TILL, and this process only waits for it. */
  let successor: NewTill | null = null;
  /** A SIGTERM is on its way to it: one is enough. */
  let passedOn = false;
  /** A new TILL that cannot be ended is still there, held: nothing is opened, and a signal ends this process at once. */
  let stuck = false;

  /** Close and end, once. */
  const leave = (handle: UpHandle, code: number): void => {
    if (leaving) return;
    leaving = true;
    closingTill = handle;
    void handle
      .close()
      .catch(() => undefined)
      .then(() => process.exit(code));
  };

  const onSignal = (signal: 'SIGINT' | 'SIGTERM'): void => {
    const again = endAsked && Date.now() - endAskedAt >= limits.againMs;
    if (!endAsked) endAskedAt = Date.now();
    endAsked = true;
    if (again) closingTill?.cut();
    if (successor !== null) {
      if (again) say(`till up: TILL still runs (process ${String(successor.child.pid)}). If it does not end, end that process.`);
      // It got the signal too, or it gets this one: never a SIGINT, and a SIGTERM only when it is still there in a moment.
      const { child } = successor;
      if (signal === 'SIGTERM' && !passedOn) {
        passedOn = true;
        setTimeout(() => void child.kill('SIGTERM'), limits.passOnMs).unref();
      }
      return;
    }
    if (stuck) process.exit(1);
    if (switching !== null) return switching.stop.abort();
    if (till !== null) leave(till, 0);
  };

  /**
   * D166 point 8: the Studio adopted an existing book (`POST /studio/adopt-book`, after the answer is out) and this process
   * must come back on it, without a terminal. The book path is re-resolved on the next start (`resolveDbPath` reads the
   * adopted book), so a restart is all it takes:
   *   - under TILL.app (`TILL_SUPERVISED=app`, set by the app for its child), close and exit 75: the app sees its server go
   *     and starts it again, then reloads its window signed in;
   *   - otherwise (a terminal, a launcher), close (which frees the lock and the port), then start a DETACHED successor with
   *     the same node, flags, arguments and environment plus TILL_NO_OPEN=1 (the tab that asked reloads itself), and exit 0.
   *     Being detached, the successor outlives the terminal's job: stop it with the TILL icon's Quit or a plain kill, as any
   *     background server.
   */
  const restartUp = (): void => {
    if (switching !== null) {
      // The book was adopted while the switch closed this TILL: the switch stops, and the start again opens that book.
      switching.restart = true;
      return switching.stop.abort();
    }
    if (till === null) {
      restartQueued = true;
      return;
    }
    if (leaving) return;
    leaving = true;
    closingTill = till;
    const supervised = process.env.TILL_SUPERVISED === 'app';
    void till
      .close()
      .catch(() => undefined)
      .then(() => {
        // Asked to end while it closed: it ends, and starts nothing.
        if (endAsked) process.exit(0);
        if (supervised) process.exit(75);
        try {
          const child = spawn(process.execPath, [...process.execArgv, ...process.argv.slice(1)], {
            detached: true,
            stdio: 'inherit',
            env: { ...process.env, TILL_NO_OPEN: '1' },
          });
          child.unref();
        } catch (e) {
          say(`till up: could not restart by itself (${e instanceof Error ? e.message : String(e)}). Start TILL again to open the adopted book.`);
          process.exit(1);
        }
        say('till up: restarting to open the adopted book.');
        process.exit(0);
      });
  };

  /** Start TILL in this process: the first time and, after a switch that did not work, again. Same function, same process. */
  const open = (again: boolean, withoutLock = false): Promise<UpResult> => {
    const port = resolvePortEnv(process.env.TILL_PORT);
    // D166: the Studio link (a one-time ticket) goes to a terminal only, never into a log file.
    // D166 point 8 (critic F1/F2): an adopted book that is missing, or that fails to open, starts the
    // Studio on its "not reachable" page (an in-memory book that writes nowhere), never on another book.
    const choice = ensureDbChoice();
    return startUp({
      ...opts.up,
      dbPath: choice.path,
      port,
      host: process.env.TILL_HOST ?? '127.0.0.1',
      open: !again && !noOpen && hold === null,
      announceStudioLink: process.stderr.isTTY === true,
      onRestartRequested: restartUp,
      repair: { memory, handOver },
      ...(hold === null ? {} : { parentHold: hold }),
      ...(withoutLock ? { withoutLock } : {}),
      ...(choice.source === 'adopted'
        ? {
            adoptedBook:
              choice.adoptedUnavailable !== undefined
                ? { path: choice.adoptedUnavailable.path, unavailable: choice.adoptedUnavailable.reason }
                : { path: choice.path },
          }
        : {}),
    });
  };

  const sayWhere = (handle: UpHandle): void => {
    // The Studio opens through the #k= link (D162), which TILL.app and a terminal banner hand over (D166).
    say(`till up: engine at ${handle.url}${handle.studioServed ? '' : ' (Studio not built)'}`);
    say(`till up: MCP over HTTP at ${handle.url}/mcp, REST at ${handle.url}/api`);
  };

  /** Append a step to the run and remember it. The file decides nothing: a write that fails changes nothing here. */
  const note = (run: RepairRun, supportDir: string, step: string, detail?: string): void => {
    run.steps.push({ at: new Date().toISOString(), step, ...(detail === undefined ? {} : { detail }) });
    rememberRepairState(supportDir, memory, { ...recallRepairState(supportDir, memory), run });
  };

  /** End the new TILL while it is held. False: it is still there. */
  const endNew = async (n: NewTill): Promise<boolean> => {
    for (const signal of process.platform === 'win32' ? (['SIGKILL'] as const) : (['SIGTERM', 'SIGKILL'] as const)) {
      n.child.kill(signal);
      if ((await within(n.ended, limits.endMs)) !== null) return true;
    }
    return false;
  };

  /**
   * STEPS 1 TO 6. Returns why it did not work, with the new TILL gone and the book free; or the new TILL, released. Whoever
   * asks for the end in between is answered by `back`.
   */
  const attempt = async (run: RepairRun, book: GuardBook, old: UpHandle, stop: AbortSignal): Promise<{ why: string } | { released: NewTill }> => {
    const stopped = new Promise<'stopped'>((resolve) => stop.addEventListener('abort', () => resolve('stopped'), { once: true }));
    // 1. No new request, the running ones end, the book is closed, the lock given back.
    closingTill = old;
    await old.close();
    closingTill = null;
    note(run, book.supportDir, 'old_closed');
    if (stop.aborted) return { why: 'stopped' };

    // 2. The final backup, and the new build proven on a copy of it.
    const proof = await finalBackupAndProof({ ...book, dbPath: book.path, run, signal: stop });
    if (proof.backup !== undefined) run.finalBackup = { path: proof.backup.path, sha256: proof.backup.sha256 };
    if (stop.aborted) return { why: 'stopped' };
    if (!proof.ok) return { why: proof.reason };
    note(run, book.supportDir, 'proven_on_final_copy', proof.backup.path);

    // 3. The new TILL, held, as a child of this process: same arguments, same terminal, and a channel.
    const n = listenTo(
      spawn(opts.execPath ?? process.execPath, [...process.execArgv, join(run.newDir ?? '', 'bin', 'till.mjs'), ...process.argv.slice(2)], {
        stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
        env: { ...process.env, [HELD_BY_ENV]: 'parent', TILL_NO_OPEN: '1' },
      }),
    );
    if (n.child.pid !== undefined) note(run, book.supportDir, 'new_started', run.version);

    // 4. It says its version and the book it opened, both exactly what is expected, within the time limit.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<'late'>((resolve) => (timer = setTimeout(() => resolve('late'), run.answerSeconds * 1000)));
    const first = await Promise.race([n.ended.then((ended) => ({ ended })), n.ready.then((ready) => ({ ready })), late, stopped]);
    clearTimeout(timer);
    let why: string | null = null;
    if (first === 'late') why = 'new_did_not_answer';
    else if (first === 'stopped') why = 'stopped';
    else if ('ended' in first) why = `${first.ended.error === null ? 'new_ended' : 'new_not_started'}: ${howItEnded(first.ended)}`;
    else if (first.ready.version !== run.version) why = `new_answered_as: ${String(first.ready.version)}`;
    else if (first.ready.book !== book.path) why = `new_opened_another_book: ${String(first.ready.book)}`;
    if (why === null) note(run, book.supportDir, 'new_answered', run.version);
    // Asked last, right before the point of no return: nothing runs between this line and the message.
    if (why === null && stop.aborted) why = 'stopped';
    if (why !== null) {
      if ((typeof first === 'object' && 'ended' in first) || (await endNew(n))) {
        if (n.child.pid !== undefined) releaseLock(book.supportDir, n.child.pid);
        return { why };
      }
      // It does not go. It is held and never wrote, and nothing is opened beside it: its channel closes, so it ends or stays held.
      say(`till up: TILL ${run.version} did not answer and cannot be ended (process ${String(n.child.pid)}). TILL ${run.from} opens again as soon as it is gone; end it by hand, or close this TILL.`);
      if (n.child.connected) n.child.disconnect();
      if (endAsked) process.exit(1);
      stuck = true;
      await n.ended;
      stuck = false;
      return { why: `new_did_not_stop (${why})` };
    }

    // 5. THE POINT OF NO RETURN. From here this process never ends the new TILL and never opens the book beside it.
    successor = n;
    n.child.send({ till: 'release', run }, () => undefined);

    // 6. It holds the book and did its start work; or it ended before it said so, and then the book is free again.
    const silent = setTimeout(
      () => say(`till up: TILL ${run.version} has the book and is not ready yet (process ${String(n.child.pid)}). TILL ${run.from} waits for it, and opens again if it ends.`),
      run.answerSeconds * 1000,
    );
    const last = await Promise.race([n.released.then(() => null), n.ended]);
    clearTimeout(silent);
    if (last === null) return { released: n };
    if (endAsked) process.exit(exitCodeOf(last));
    successor = null;
    if (n.child.pid !== undefined) releaseLock(book.supportDir, n.child.pid);
    // What it wrote down before it ended is part of the run: the steps, and how many the audit log holds.
    const theirs = readRepairState(book.supportDir).run;
    if (theirs !== null && theirs.id === run.id && theirs.steps.length >= run.steps.length) {
      run.steps = theirs.steps;
      run.audited = theirs.audited;
    }
    return { why: `new_ended_after_release: ${howItEnded(last)}` };
  };

  /** R: THE OLD TILL OPENS AGAIN, in this process, with the code it has. The book is closed and the new TILL is gone. */
  const back = async (run: RepairRun, book: GuardBook, why: string, restart: boolean): Promise<void> => {
    run.phase = endAsked || restart ? 'interrupted' : 'failed';
    run.reason = run.phase === 'failed' ? why : null;
    note(run, book.supportDir, run.phase === 'failed' ? 'failed' : 'interrupted_during_switch', why);
    if (endAsked) process.exit(0);
    say(`till up: TILL ${run.version} was not installed (${why}). TILL ${run.from} opens again.`);
    let result: UpResult | null = null;
    const until = Date.now() + limits.lockForMs;
    while (result === null) {
      try {
        result = await open(true, Date.now() >= until);
      } catch (e) {
        if (!(e instanceof LockNotWrittenError)) {
          say(`till up: TILL ${run.from} could not open the book again: ${e instanceof Error ? e.message : String(e)}`);
          process.exit(1);
        }
        await sleep(Math.max(0, Math.min(limits.lockEveryMs, until - Date.now())));
        if (endAsked) process.exit(0);
      }
    }
    if (!result.started) {
      say(`till up: another TILL was started in the meantime, at ${redactStudioLink(result.holder.url)} (pid ${result.holder.pid}). This one ends.`);
      process.exit(0);
    }
    till = result;
    switching = null;
    sayWhere(result);
    if (endAsked) leave(result, 0);
  };

  /**
   * The new TILL failed soon after its release, and nobody asked it to end: its version is written down as failed, so that the
   * old TILL, started again by hand, does not install it a second time. Its own end is over, so the state file is free. What
   * another run wrote since is left alone.
   */
  const fellSoon = (run: RepairRun, book: GuardBook, ended: End): void => {
    const state = readRepairState(book.supportDir);
    const theirs = state.run?.id === run.id ? state.run : null;
    if (theirs === null && state.run !== null) return;
    const last = theirs ?? run;
    last.phase = 'failed';
    last.reason = `new_ended_soon: ${howItEnded(ended)}`;
    note(last, book.supportDir, 'failed', last.reason);
    say(`till up: TILL ${run.version} ended by itself (${howItEnded(ended)}). This version is not installed again by itself.`);
  };

  /**
   * STEP 7: a global install's `till` command moves to the new version, once that has run for a while. A new TILL that falls
   * before or during the move leaves the command where it is: `stop` ends the npm that runs, and `over` waits until it is gone.
   * What else fails here is said, no more: TILL runs already.
   */
  const moveCommand = (run: RepairRun, book: GuardBook, n: NewTill): { stop(): void; over: Promise<void> } => {
    let stopped = false;
    let npm: ChildProcess | null = null;
    let wake: () => void = () => undefined;
    const stop = (): void => {
      stopped = true;
      wake();
      npm?.kill('SIGTERM');
    };
    const move = async (): Promise<void> => {
      if (run.finalize === null) return;
      const [file, ...args] = run.finalize.command;
      await within(new Promise<void>((resolve) => (wake = resolve)), limits.commandAfterMs);
      if (stopped) return;
      const ran =
        file === undefined
          ? false
          : await new Promise<boolean>((resolve) => {
              capRepairLog(book.supportDir);
              let log: number | null = null;
              try {
                log = openSync(join(repairDir(book.supportDir), REPAIR_LOG_FILE), 'a');
              } catch {
                // A log that cannot be opened is no reason not to move the command.
              }
              npm = spawn(file, args, { env: npmEnv(process.env), stdio: ['ignore', log ?? 'ignore', log ?? 'ignore'], timeout: limits.commandMs });
              if (log !== null) closeSync(log);
              npm.on('error', () => resolve(false));
              npm.on('exit', (code) => resolve(code === 0));
            });
      const moved = ran && readPackageFacts(run.finalize.dir)?.version === run.version;
      if (n.child.connected) n.child.send({ till: 'command', moved }, () => undefined);
    };
    return { stop, over: move().catch(() => undefined) };
  };

  const switchTo = async (run: RepairRun, book: GuardBook, old: UpHandle, state: { stop: AbortController; restart: boolean }): Promise<void> => {
    let out: Awaited<ReturnType<typeof attempt>>;
    try {
      out = await attempt(run, book, old, state.stop.signal);
    } catch (e) {
      out = { why: `error: ${words(e)}` };
    }
    if ('why' in out) return back(run, book, out.why, state.restart);
    // 8. The quiet parent: it ends when TILL ends, and as TILL ended.
    const n = out.released;
    memory.state = null;
    const releasedAt = Date.now();
    const command = moveCommand(run, book, n);
    void n.ended.then(async (ended) => {
      const asked = endAsked || (ended.signal !== null && ASKING.has(ended.signal));
      if (!asked && exitCodeOf(ended) !== 0) {
        // The `till` command stays on a version that ran: npm is gone before this process is.
        command.stop();
        await within(command.over, limits.endMs);
        if (Date.now() - releasedAt < limits.soonMs) fellSoon(run, book, ended);
      }
      process.exit(exitCodeOf(ended));
    });
  };

  function handOver(run: RepairRun, book: GuardBook): boolean {
    if (till === null || leaving || endAsked || switching !== null) return false;
    const old = till;
    till = null;
    switching = { stop: new AbortController(), restart: false };
    void switchTo(run, book, old, switching);
    return true;
  }

  // THE CHANNEL, for a TILL that another one holds. Heard before the book is opened: a parent that is gone ends this one at once.
  if (hold !== null) {
    const orphaned = (): void => {
      if (!hold.held) return;
      releaseLock(resolveSupportDir(), process.pid);
      process.exit(1);
    };
    process.on('disconnect', orphaned);
    process.on('message', (message: unknown) => {
      const said = message as { till?: unknown; run?: unknown; moved?: unknown } | null;
      if (till === null || leaving) return;
      if (said?.till === 'command') till.commandMoved(said.moved === true);
      if (said?.till !== 'release' || !hold.held) return;
      try {
        till.release(said.run as RepairRun);
      } catch (e) {
        // As at any start: a TILL whose start work fails does not run. The one that started it opens the book again.
        say(`till up: the start work failed: ${e instanceof Error ? e.message : String(e)}`);
        return leave(till, 1);
      }
      process.send?.({ till: 'released' }, undefined, undefined, () => undefined);
    });
    if (!process.connected) orphaned();
  }

  let result: UpResult;
  try {
    result = await open(false);
  } catch (e) {
    say(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
  if (!result.started) {
    // A live instance already owns the machine: point at it, open the browser there, and exit 0.
    // Starting a second scheduler on one database is the exact double-fire the lock prevents.
    // The holder URL carries a one-time ticket derived from the key file (D166): print it to a
    // terminal only, and open it through `openStudioLink`, which keeps it off every command line (D162).
    const shown = process.stderr.isTTY === true ? result.holder.url : redactStudioLink(result.holder.url);
    say(`till up: already running at ${shown} (pid ${result.holder.pid}). ${hold === null ? 'Opening it.' : 'This one does not start.'}`);
    if (hold !== null) process.exit(1);
    if (!noOpen) openStudioLink(result.holder.url);
    process.exit(0);
  }
  till = result;
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  if (restartQueued) restartUp();
  sayWhere(result);
  if (hold !== null) process.send?.({ till: 'ready', version: TILL_PACKAGE_VERSION, book: result.bookPath }, undefined, undefined, () => undefined);
  return { handOver };
}
