/**
 * THE ONE ANSWER to "do these two paths name the same ledger file?".
 *
 * Rights and data hang on it: which registered environment a session is in (and so whose book decides an agent's
 * restore), whether a new environment would land on another one's ledger, and whether `env_reset`, `env_delete` or a
 * copy would replace the ledger a session has open. A path's TEXT cannot answer it: a symlinked folder (macOS `/var`
 * is `/private/var`), another letter case or another Unicode form names the same file on many disks. Every such
 * question goes through `compareLedgerFiles`; do not compare two ledger paths by hand.
 *
 * Three answers, because two are not enough: a ledger that cannot be looked at (a folder without permission, a disk
 * error) is `unknown`, and an unknown never passes a check about rights or about replacing a file. A ledger that does
 * not exist yet is normal (a standard tier nobody has filled) and is never `unknown` for that reason.
 *
 * Read only: nothing here creates, opens or changes a file.
 */

import { normalizeText } from '../text/normalize.js';
import { lstatSync, readdirSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';

import type { Environment } from './model.js';

/** Whether two paths name one file: yes, no, or it cannot be told (the caller refuses). */
export type LedgerMatch = 'same' | 'different' | 'unknown';

/** How many dangling links are followed before a path counts as unreadable (a loop). */
const MAX_LINKS = 40;

type Look =
  /** The file is there. `id` is device and inode, or null where the file system gives none. */
  | { readonly kind: 'file'; readonly real: string; readonly id: string | null }
  /** Nothing is there yet: the deepest folder that exists, and the names a file made at this path would add below it. */
  | { readonly kind: 'absent'; readonly dir: string; readonly id: string | null; readonly tail: readonly string[] }
  | { readonly kind: 'unreadable' };

/** "There is no such name", as opposed to every other failure ("I may not look"). */
function saysAbsent(e: unknown): boolean {
  const code = (e as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/** Device and inode. A file system that has no inode numbers answers 0, which identifies nothing. */
function identityOf(path: string): string | null {
  const st = statSync(path, { bigint: true });
  return st.ino === 0n ? null : `${st.dev}:${st.ino}`;
}

/** The real path as the disk spells it (`native` also restores the stored letter case on macOS). */
function realName(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return realpathSync(path);
  }
}

function look(path: string): Look {
  let at = resolve(path);
  try {
    for (let links = 0; links < MAX_LINKS; links += 1) {
      try {
        return { kind: 'file', id: identityOf(at), real: realName(at) };
      } catch (e) {
        if (!saysAbsent(e)) return { kind: 'unreadable' };
      }
      // Absent: climb to the deepest name that exists.
      const tail: string[] = [];
      let cur = at;
      let isLink = false;
      for (;;) {
        try {
          isLink = lstatSync(cur).isSymbolicLink();
          break;
        } catch (e) {
          const parent = dirname(cur);
          if (!saysAbsent(e) || parent === cur) return { kind: 'unreadable' };
          tail.unshift(basename(cur));
          cur = parent;
        }
      }
      try {
        return { kind: 'absent', id: identityOf(cur), dir: realName(cur), tail };
      } catch (e) {
        // A link whose target is missing: a file made through it would appear at the target.
        if (!saysAbsent(e) || !isLink) return { kind: 'unreadable' };
        at = join(resolve(realName(dirname(cur)), readlinkSync(cur)), ...tail);
      }
    }
  } catch {
    // A name that went away between two looks, or one that may not be read.
  }
  return { kind: 'unreadable' };
}

/** One spelling for every letter case and Unicode form of a name (full folding, as APFS does it: `ß` is `SS`). */
const folded = (name: string): string => normalizeText(normalizeText(name, 'NFD').toUpperCase(), 'NFD');

const swapCase = (name: string): string => name.replace(/[a-z]/gi, (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()));

/**
 * Does the disk treat two letter cases of a name in `dir` as one? Asked of names already there, so nothing is written:
 * a name that also answers in the other case is folded. A folder with no usable name asks its parent on the same
 * device. Undefined when no name can tell.
 */
function foldsLetterCase(dir: string): boolean | undefined {
  let device: bigint | undefined;
  for (let cur = dir; ; cur = dirname(cur)) {
    try {
      const here = statSync(cur, { bigint: true }).dev;
      if (device !== undefined && here !== device) return undefined;
      device = here;
      const names = new Set(readdirSync(cur));
      for (const name of names) {
        const other = swapCase(name);
        if (other === name) continue;
        if (names.has(other)) return false;
        try {
          lstatSync(join(cur, other));
          return true;
        } catch (e) {
          if (saysAbsent(e)) return false;
        }
      }
    } catch {
      // A folder that may not be listed says nothing: ask the one above.
    }
    if (dirname(cur) === cur) return undefined;
  }
}

/** Would these two names, neither of them there yet, become one file below `dir`? */
function futureNamesMatch(dir: string, a: string, b: string): LedgerMatch {
  if (a === b) return 'same';
  if (folded(a) !== folded(b)) return 'different';
  if (normalizeText(a, 'NFC') !== normalizeText(b, 'NFC')) {
    const folds = foldsLetterCase(dir);
    if (folds === false) return 'different';
    if (folds === undefined) return 'unknown';
  }
  // Still apart once letter case is set aside: they differ in Unicode form, which macOS folds and others may.
  return a.toUpperCase() === b.toUpperCase() || process.platform === 'darwin' ? 'same' : 'unknown';
}

/** Without inode numbers only the real names are left: names that differ by spelling alone prove nothing. */
function realNamesMatch(a: string, b: string): LedgerMatch {
  if (a === b) return 'same';
  return folded(a) === folded(b) ? 'unknown' : 'different';
}

function placesMatch(a: { real: string; id: string | null }, b: { real: string; id: string | null }): LedgerMatch {
  if (a.real === b.real) return 'same';
  // One side with an identity and one without are on two file systems.
  if (a.id !== null || b.id !== null) return a.id === b.id ? 'same' : 'different';
  return realNamesMatch(a.real, b.real);
}

/** Is this a path at all? An in-memory book is no file, and two of them are two books. */
const isFilePath = (path: string): boolean => path !== '' && path !== ':memory:';

/**
 * Do two paths name one ledger file, now or once it is made? By device and inode, so a symlink, a hard link, a letter
 * case or a Unicode form does not matter; for a file that does not exist yet, by the folder it would be made in and
 * whether that disk would fold the two names into one.
 */
export function compareLedgerFiles(a: string, b: string): LedgerMatch {
  if (!isFilePath(a) || !isFilePath(b)) return 'different';
  if (resolve(a) === resolve(b)) return 'same';
  const x = look(a);
  const y = look(b);
  if (x.kind === 'unreadable' || y.kind === 'unreadable') return 'unknown';
  if (x.kind === 'file' && y.kind === 'file') return placesMatch(x, y);
  // One is there and the other name finds nothing on this disk: a file made there is another one.
  if (x.kind === 'file' || y.kind === 'file') return 'different';
  if (x.tail.length !== y.tail.length) return 'different';
  const folder = placesMatch({ real: x.dir, id: x.id }, { real: y.dir, id: y.id });
  if (folder === 'different') return 'different';
  const names = futureNamesMatch(x.dir, join(...x.tail), join(...y.tail));
  return names === 'same' ? folder : names;
}

/**
 * Does `path` certainly lie outside the part of the disk that hides `unreadable`? True only when the real path of the first
 * is known and is not at or below the deepest folder of the second that can still be looked at. It says where the two
 * PATHS lie, not that they are two files: a link inside the closed folder could still lead back out. So it may let a file
 * be MADE where none is, and never one be replaced or removed.
 */
export function certainlyOutside(path: string, unreadable: string): boolean {
  const seen = look(path);
  if (seen.kind === 'unreadable') return false;
  const place = folded(seen.kind === 'file' ? seen.real : join(seen.dir, ...seen.tail));
  for (let cur = resolve(unreadable); ; cur = dirname(cur)) {
    try {
      statSync(cur);
      const closed = folded(realName(cur));
      return place !== closed && !place.startsWith(closed.endsWith(sep) ? closed : closed + sep);
    } catch {
      if (dirname(cur) === cur) return false;
    }
  }
}

/** Is there certainly no file at `path`? False when one is there AND when it cannot be told. */
export function ledgerAbsent(path: string): boolean {
  return look(path).kind === 'absent';
}

/** The file a session's store has open, or null for an in-memory book. Never the path a NEW session would open. */
export function openLedgerPath(db: { readonly name: string; readonly memory: boolean }): string | null {
  return db.memory || !isFilePath(db.name) ? null : resolve(db.name);
}

/** The registered environments whose ledger is this file, and those of which that cannot be told. */
export function environmentsOnLedger(
  environments: Readonly<Record<string, Environment>>,
  ledgerPath: string,
): { readonly same: readonly Environment[]; readonly unknown: readonly Environment[] } {
  const same: Environment[] = [];
  const unknown: Environment[] = [];
  for (const env of Object.values(environments)) {
    const match = compareLedgerFiles(env.db_path, ledgerPath);
    if (match === 'same') same.push(env);
    else if (match === 'unknown') unknown.push(env);
  }
  return { same, unknown };
}
