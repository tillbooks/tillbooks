/**
 * The private folders that hold a copy of a book for a moment: a restore's staged bundle, the try of a backup, a
 * backup or a folder of receipts that is still being written.
 *
 * Whoever makes one removes it in a `finally`. A process that is killed, or a computer that loses its power, never
 * gets there, and a whole book with its documents and wages would lie in the temporary folder until somebody finds
 * it. So the name carries the process that made it, and every new one, and every start of TILL, first removes what
 * a dead process left.
 *
 * Only a folder this module could have made is touched: the exact name, a real folder (never a link), of this
 * account. Best effort: tidying never keeps a restore, a backup or a start from going on.
 */
import { createHash } from 'node:crypto';
import { lstatSync, mkdtempSync, readdirSync, readlinkSync, rmSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';

import { SHADOW_BUNDLE_NAME } from '../payroll/inhouse/shadowStore.js';

const HOUR_MS = 60 * 60 * 1000;
/**
 * How long the folder of a process that looks dead stays when it was not numbered here. A process number means
 * something in one place only: a container that shares the temporary folder, or a second computer on the same backup
 * folder, has its own numbers, and its work in progress looks dead from here.
 */
const ELSEWHERE_MS = HOUR_MS;
/** What a TILL that did not write its process into the name left. */
const UNNUMBERED_MS = 24 * HOUR_MS;
/** A process with that number lives, but nobody works on one copy for a week: another program has the number now. */
const REUSED_MS = 7 * 24 * HOUR_MS;

/** Where process numbers are ours: this computer, and on Linux this container. */
const HERE = createHash('sha256').update(`${hostname()} ${processSpace()}`).digest('hex').slice(0, 8);
/** Read once: a clock that is set or a computer that sleeps would move it. */
const STARTED_AT = Date.now() - process.uptime() * 1000;
/** Every folder this process made. None of them is a leftover while it runs, whatever the clock says. */
const own = new Set<string>();

function processSpace(): string {
  try {
    return readlinkSync('/proc/self/ns/pid');
  } catch {
    return '';
  }
}

const SHAPES = {
  restore: /^till-restore-(?:(?<here>[0-9a-f]{8})-(?<pid>\d+)-)?[A-Za-z0-9]{6}$/,
  try: /^till-try-(?:(?<here>[0-9a-f]{8})-(?<pid>\d+)-)?[A-Za-z0-9]{6}$/,
  unfinished: /^\.tmp-(?:(?<pid>\d+)-(?:[A-Za-z0-9]{6}|[0-9a-f]{12})|[A-Za-z0-9]{6})$/,
};
/** All that a backup writes. A backup folder is the person's, so a name without a number is not enough there. */
const BACKUP_FILES: ReadonlySet<string> = new Set(['data.sqlite', 'data.sqlite-journal', 'data.sqlite-wal', 'data.sqlite-shm', SHADOW_BUNDLE_NAME, 'manifest.json', 'FORMAT.md']);

/** True when the process that made the folder cannot be at work in it any more. */
function writerIsGone(pid: number, touchedAt: number): boolean {
  // Our own number, but older than we are: the TILL before us had it (in a container every TILL is process 1).
  if (pid === process.pid) return touchedAt < STARTED_AT - 1000;
  try {
    process.kill(pid, 0);
    return false;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

function isLeftover(dir: string, found: RegExpExecArray, touchedAt: number): boolean {
  const age = Date.now() - touchedAt;
  const { pid, here } = found.groups ?? {};
  if (pid === undefined) {
    if (age <= UNNUMBERED_MS) return false;
    if (!found[0].startsWith('.')) return true;
    const inside = readdirSync(dir);
    return inside.includes('data.sqlite') && inside.every((f) => BACKUP_FILES.has(f));
  }
  if (age > REUSED_MS) return true;
  return writerIsGone(Number(pid), touchedAt) && (here === HERE || age > ELSEWHERE_MS);
}

function sweep(root: string, shape: RegExp): void {
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return;
  }
  const uid = process.getuid?.();
  for (const name of names) {
    const found = shape.exec(name);
    const dir = join(root, name);
    if (found === null || own.has(dir)) continue;
    try {
      const st = lstatSync(dir);
      if (!st.isDirectory() || (uid !== undefined && st.uid !== uid)) continue;
      if (isLeftover(dir, found, st.mtimeMs)) rmSync(dir, { recursive: true, force: true });
    } catch {
      // another process swept it first, or it is not ours to touch
    }
  }
}

function make(root: string, prefix: string): string {
  const dir = mkdtempSync(join(root, `${prefix}${process.pid}-`));
  own.add(dir);
  return dir;
}

/** What a killed restore or try left in the temporary folder. Runs before each of them and when TILL starts. */
export function sweepBookLeftovers(): void {
  sweep(tmpdir(), SHAPES.restore);
  sweep(tmpdir(), SHAPES.try);
}

/** A private folder in the temporary folder for the copy of a book. The caller removes it. */
export function makeBookScratch(kind: 'restore' | 'try'): string {
  sweepBookLeftovers();
  return make(tmpdir(), `till-${kind}-${HERE}-`);
}

/** A folder beside its finished place for a backup or an export still being written. The caller renames or removes it. */
export function makeUnfinished(root: string): string {
  sweep(root, SHAPES.unfinished);
  return make(root, '.tmp-');
}
