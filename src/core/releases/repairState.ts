/**
 * O01 §2e: WHAT IS REMEMBERED OF A REPAIR'S INSTALL (docs/planning/2026-12-26-repair-installer-redesign.md).
 *
 * The file `<support dir>/repair-install/state.json` keeps three facts: the last run (with a version that failed, never
 * tried again unasked, and the steps for the audit log), a repair noted for the next start, and a version a person
 * cancelled. IT DECIDES NOTHING DURING THE SWITCH: which TILL runs is known to the old TILL alone, which starts the new
 * one as its child and listens to it (`api/up-guard.ts`). A write that fails costs the memory after a restart and nothing
 * else: `RepairMemory` keeps the same facts in the process for as long as it lives.
 */

import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** The folder under the support folder that holds the state, the fetched versions and the log. */
export const REPAIR_DIR = 'repair-install';
export const REPAIR_STATE_FILE = 'state.json';
export const REPAIR_LOG_FILE = 'log.txt';

/** The log may grow to this size; then it is moved to `log.1.txt` (one older file is kept) and begun anew. */
export const REPAIR_LOG_MAX_BYTES = 1024 * 1024;

/**
 * Where a run stands. `backup`, `fetching`, `fetched`, `proving`, `waiting`: the old TILL runs and nothing is
 * replaced; «Abbrechen» works. `waiting`: everything is ready and the run waits for its moment (the fetched folder is
 * kept). `switching`: the guard has the run; there is no button back. `done`, `failed`, `cancelled`, `interrupted`: over.
 * `interrupted` (TILL was closed or went down before the end) and `cancelled` are not failures: the same version may
 * install later.
 */
export type RepairPhase = 'backup' | 'fetching' | 'fetched' | 'proving' | 'waiting' | 'switching' | 'done' | 'failed' | 'cancelled' | 'interrupted';

/** What began a run: a person's click, the quiet moment, or the start of TILL. */
export type RepairTrigger = 'person' | 'quiet' | 'next_start';

export interface RepairStep {
  readonly at: string;
  readonly step: string;
  readonly detail?: string;
}

/** One run, as the state file holds it. No environment and no secret is ever written here, and no process number. */
export interface RepairRun {
  readonly id: string;
  /** The version that is installed by this run, and the one that ran when it began. */
  readonly version: string;
  readonly from: string;
  readonly kind: 'npx' | 'global';
  phase: RepairPhase;
  /** Why a run failed, as a short code; null otherwise. */
  reason: string | null;
  readonly startedAt: string;
  /** What began it. A person's click on a run that waits makes it `person`: it waits no longer. */
  trigger: RepairTrigger;
  /**
   * The time the install was first planned for (ISO), or null when it never was (a click with no plan, `next_start`).
   * Kept while the run goes, so the screens can still say «heute um HH:MM» while the state is `running`.
   */
  readonly plannedAt: string | null;
  /** Who started it: a person's actor, or `system` for the quiet moment and the next start. */
  readonly actor: string;
  /** The company whose audit log takes the steps, or null. */
  readonly workspaceId: string | null;
  /** The package folder the new version was fetched into. */
  newDir: string | null;
  /** Seconds the new TILL has to answer with its version. */
  readonly answerSeconds: number;
  /** The copy taken first, while the old TILL ran: what the new build was proven on before anything stopped. */
  backup: { path: string; sha256: string } | null;
  /** The copy taken at the switch, after the old TILL closed the book and before the new one may write. */
  finalBackup: { path: string; sha256: string } | null;
  /** For a global install: the command that moves the `till` command to the new version, and its package folder. */
  finalize: { command: readonly string[]; dir: string } | null;
  steps: RepairStep[];
  /** How many of `steps` the book's audit log holds already. */
  audited: number;
}

export interface RepairState {
  readonly v: 1;
  run: RepairRun | null;
  /** `releases.repair_install` = `next_start`: the repair that installs when TILL is next started. */
  nextStart: { version: string; workspaceId: string | null } | null;
  /** The repair a person said «Abbrechen» to while it was planned: it does not plan itself again. */
  cancelled: string | null;
}

export const EMPTY_REPAIR_STATE: RepairState = { v: 1, run: null, nextStart: null, cancelled: null };

export function repairDir(supportDir: string): string {
  return join(supportDir, REPAIR_DIR);
}

/** The state, or the empty one when the file is missing or not ours. Never throws. */
export function readRepairState(supportDir: string): RepairState {
  try {
    const parsed = JSON.parse(readFileSync(join(repairDir(supportDir), REPAIR_STATE_FILE), 'utf8')) as Partial<RepairState> | null;
    if (parsed === null || typeof parsed !== 'object' || parsed.v !== 1) return { ...EMPTY_REPAIR_STATE };
    const run = parsed.run ?? null;
    const whole = run !== null && typeof run === 'object' && typeof run.version === 'string' && typeof run.from === 'string' && typeof run.phase === 'string' && Array.isArray(run.steps);
    const next = parsed.nextStart ?? null;
    return {
      v: 1,
      run: whole ? run : null,
      nextStart: next !== null && typeof next === 'object' && typeof next.version === 'string' ? { version: next.version, workspaceId: typeof next.workspaceId === 'string' ? next.workspaceId : null } : null,
      cancelled: typeof parsed.cancelled === 'string' ? parsed.cancelled : null,
    };
  } catch {
    return { ...EMPTY_REPAIR_STATE };
  }
}

/** Write the state whole: a temporary file, then a rename, so a reader never sees half of it. */
export function writeRepairState(supportDir: string, state: RepairState): void {
  const dir = repairDir(supportDir);
  // For this person's account alone: working copies of the book lie here for a moment.
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, REPAIR_STATE_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 1)}\n`, { encoding: 'utf8', mode: 0o600 });
  renameSync(tmp, file);
}

/**
 * WHAT THIS PROCESS KNOWS, WHATEVER THE DISK SAYS. It belongs to the guard and is handed to every start in the process,
 * so a version that failed or was cancelled stays so even when the state file could not be written.
 */
export interface RepairMemory {
  state: RepairState | null;
}

/** The state as this process knows it: its own memory, else the file. A copy: nobody shares the objects. */
export function recallRepairState(supportDir: string, memory: RepairMemory): RepairState {
  return structuredClone(memory.state ?? readRepairState(supportDir));
}

/** Remember the state, then write it. False when only the memory holds it (a full disk, a folder nobody may write). */
export function rememberRepairState(supportDir: string, memory: RepairMemory, state: RepairState): boolean {
  memory.state = structuredClone(state);
  try {
    writeRepairState(supportDir, state);
    return true;
  } catch {
    return false;
  }
}

/** Keep the log small: past the limit it becomes `log.1.txt`. Called before every open of the log. Never throws. */
export function capRepairLog(supportDir: string, maxBytes: number = REPAIR_LOG_MAX_BYTES): boolean {
  const file = join(repairDir(supportDir), REPAIR_LOG_FILE);
  try {
    if (statSync(file).size <= maxBytes) return false;
    renameSync(file, join(repairDir(supportDir), 'log.1.txt'));
    return true;
  } catch {
    return false;
  }
}
