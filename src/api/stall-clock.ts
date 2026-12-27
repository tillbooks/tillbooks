/**
 * The stall clock (D361): the last line behind the length limit, the pattern check and the timing sweep. Those three
 * can never be complete, because tomorrow's code adds a reader. TILL does all its work on one thread, so ONE call that
 * computes without end holds the book for everybody until somebody notices and restarts it. The clock notices.
 *
 * A watcher thread looks once a second. While a command runs, it counts the seconds in which the process was BUSY
 * (it used most of a second of processor time). After `server.stall_seconds` of them it writes one line to the error
 * output, with the command's name, and then, where `server.stall_action` allows it and something will start TILL
 * again, ends the process.
 *
 *  - Busy seconds, not seconds on the wall: a command that WAITS (for the bank, the keychain, a plugin, another
 *    program) uses no processor and is never counted, and neither is the time a laptop slept.
 *  - Only between the start and the end of a command. Work at start-up (an upgrade of the book) is not a command.
 *  - The watcher is started by the host at start-up (`startStallClock`), or else by the first command.
 *  - Commands that are long by what they do (`LONG_BY_NATURE`: a backup, a restore, a copy of a whole book) are not
 *    watched.
 *  - Ending the process loses nothing of the book: the call that hung had not committed (SQLite, WAL). What a command
 *    already sent out of the house is another matter, which is why it only ever follows many busy seconds, never a wait.
 *  - It ENDS the process only when `TILL_SUPERVISED` says that something starts it again: the desktop app sets it for
 *    its server (`app`), the instance's compose file for its container (`container`). In a terminal, over stdio, in
 *    the Studio's dev server and in tests it only writes the line.
 */
import { Worker } from 'node:worker_threads';

export const STALL_SECONDS_SETTING = 'server.stall_seconds';
export const STALL_ACTION_SETTING = 'server.stall_action';
export const STALL_SECONDS_DEFAULT = 120;
/** The shortest watch a setting can ask for, apart from 0 (off): below this an honest command on a large book could look stalled. */
export const STALL_SECONDS_MIN = 30;
export type StallAction = 'log' | 'end_if_restarted';

/** Commands that are long by what they do, not by what they are given: never watched. The timing sweep leaves out the same. */
export const LONG_BY_NATURE: readonly string[] = ['env_copy', 'env_create', 'env_reset', 'restore_backup', 'create_backup', 'check_backup', 'try_backup', 'export_workspace', 'import_workspace'];

const NAME_BYTES = 96;
/** `[0]` the running command's number (0: none), `[1]` the limit in busy seconds, `[2]` 1 to end the process. */
let state: Int32Array | undefined;
let nameBytes: Uint8Array | undefined;
let watcher: Worker | undefined;
let unavailable = false;
let running = 0;
let serial = 0;

/**
 * The watcher. It shares no code with the engine and touches nothing but the three numbers, the name, the error
 * output and, at the very end, the process. `fs.writeSync(2, ...)`: never the standard output, which is the MCP wire.
 */
const WATCHER = `
const { workerData } = require('node:worker_threads');
const { writeSync } = require('node:fs');
const state = new Int32Array(workerData.state);
const name = new Uint8Array(workerData.name);
const busyShare = workerData.busyShare;
let seen = 0, busy = 0, told = 0;
let before = process.cpuUsage();
let at = process.hrtime.bigint();
setInterval(() => {
  const used = process.cpuUsage(before);
  const now = process.hrtime.bigint();
  const wall = Number(now - at) / 1000;
  before = process.cpuUsage();
  at = now;
  const command = Atomics.load(state, 0);
  if (command === 0 || command !== seen) { seen = command; busy = 0; return; }
  // A second in which the process computed. A tick that came late (the machine slept) counts once at most.
  if (wall > 0 && (used.user + used.system) / wall >= busyShare) busy += 1;
  if (busy < Atomics.load(state, 1) || told === command) return;
  told = command;
  const end = Atomics.load(state, 2) === 1;
  let label = '';
  for (let i = 0; i < name.length && name[i] !== 0; i += 1) label += String.fromCharCode(name[i]);
  try {
    writeSync(2, JSON.stringify({ level: 'error', event: 'stalled_command', command: label, busySeconds: busy, action: end ? 'process ended' : 'logged only', pid: process.pid, at: new Date().toISOString() }) + '\\n');
  } catch {}
  if (end) process.kill(process.pid, 'SIGKILL');
}, workerData.tickMs);
`;

function start(): boolean {
  if (watcher !== undefined) return true;
  if (unavailable) return false;
  try {
    state = new Int32Array(new SharedArrayBuffer(12));
    nameBytes = new Uint8Array(new SharedArrayBuffer(NAME_BYTES));
    const tickMs = Number(process.env.TILL_STALL_TICK_MS) > 0 ? Number(process.env.TILL_STALL_TICK_MS) : 1000;
    // On a machine full of other work a command gets a part of a processor only, and the clock spares it: production keeps
    // 0.8. The tests, which run beside many others, set a lower share as they set a shorter tick.
    const busyShare = Number(process.env.TILL_STALL_BUSY_SHARE) > 0 ? Number(process.env.TILL_STALL_BUSY_SHARE) : 0.8;
    // `execArgv: []`: the watcher takes none of the host's Node flags (one that reads its source as a module would stop it).
    watcher = new Worker(WATCHER, { eval: true, execArgv: [], workerData: { state: state.buffer, name: nameBytes.buffer, tickMs, busyShare }, stdout: false, stderr: false });
    watcher.unref();
    watcher.on('error', () => {
      watcher = undefined;
      unavailable = true;
    });
    return true;
  } catch {
    // No thread to be had here: TILL runs as before, without the clock.
    unavailable = true;
    return false;
  }
}

/** What the clock is set to for one command; `seconds` 0 turns it off. */
export interface StallRule {
  seconds: number;
  action: StallAction;
}

/** Whether something starts TILL again after it ended: said by whoever starts it (the container, the desktop app). */
export const isSupervised = (): boolean => (process.env.TILL_SUPERVISED ?? '') !== '';

/**
 * Run one command under the clock. A command inside a command (one verb calling another) is under the outer one's
 * clock. The rule is asked only when the clock would start, so a nested call reads no setting.
 */
export function underStallClock<T>(command: string, rule: () => StallRule, run: () => T): T {
  if (running > 0 || LONG_BY_NATURE.includes(command)) return run();
  let set: StallRule;
  try {
    set = rule();
  } catch {
    set = { seconds: STALL_SECONDS_DEFAULT, action: 'end_if_restarted' };
  }
  if (!(set.seconds > 0) || !start() || state === undefined || nameBytes === undefined) return run();
  nameBytes.fill(0);
  for (let i = 0; i < command.length && i < NAME_BYTES - 1; i += 1) nameBytes[i] = command.charCodeAt(i) & 0x7f;
  Atomics.store(state, 1, Math.max(1, Math.floor(set.seconds)));
  Atomics.store(state, 2, set.action === 'end_if_restarted' && isSupervised() ? 1 : 0);
  serial = serial >= 0x7ffffff0 ? 1 : serial + 1;
  running += 1;
  Atomics.store(state, 0, serial);
  try {
    return run();
  } finally {
    Atomics.store(state, 0, 0);
    running -= 1;
  }
}

/** Start the watcher now. A host that serves commands (`till up`, `till serve`) calls this once at start, so the thread is up before the first command. */
export function startStallClock(): void {
  start();
}

/** For a shutting-down host and for tests: stop the watcher thread. The next command starts it again. */
export function stopStallClock(): void {
  const w = watcher;
  watcher = undefined;
  if (w !== undefined) void w.terminate();
}
