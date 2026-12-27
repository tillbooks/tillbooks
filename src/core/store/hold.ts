/**
 * THE UPGRADE HOLD (D263 Phase 1, unit 3; design: docs/planning/2026-12-08-selfhost-install-upgrade-design.md).
 *
 * `till-server upgrade` starts a new TILL version on the live book with a hold file present. While the
 * file exists the store refuses every write at its one chokepoint, so the only change the new version
 * can make to the book is the migration its open ran, and a failed upgrade restores the pre-upgrade
 * copy without discarding anything a person wrote.
 *
 * The setting is `TILL_HOLD_FILE` (D172): unset by default, which is today's behaviour, no hold. The
 * self-host compose sets `/data/.till-hold`.
 *
 * "Held" FAILS CLOSED: the file missing (ENOENT, or ENOTDIR on the way to it) means not held; any other
 * answer from `stat` (EACCES, EIO, ...) means held. A disk that cannot say whether the hold is there
 * must not let a write through.
 *
 * THE OTHER HOLD, IN MEMORY (O01 §2e, `ParentHold`): the TILL that starts a new version as its child holds it until it says
 * `release` over the channel between the two (`api/up-guard.ts`). No file: nothing to leave behind and nothing to misread.
 */
import { statSync } from 'node:fs';

/** The machine code of the refusal, on every surface (`503 {"ok":false,"error":"held"}`). */
export const BOOK_HELD = 'held';

/** The env var that names the hold file. Empty or unset: no hold. */
export const HOLD_FILE_ENV = 'TILL_HOLD_FILE';

/** Thrown at the store's chokepoint when a write meets a held book. The write never lands. */
export class BookHeldError extends Error {
  readonly code = BOOK_HELD;
  readonly holdFile: string;

  constructor(holdFile: string) {
    super(`The book is held by an upgrade (${holdFile}); writes are refused until it is released.`);
    this.name = 'BookHeldError';
    this.holdFile = holdFile;
  }
}

/** The hold file this process honours, from the environment, or null when none is set. */
export function holdFileFromEnv(env: NodeJS.ProcessEnv = process.env): string | null {
  const value = env[HOLD_FILE_ENV];
  return value === undefined || value.trim() === '' ? null : value;
}

/**
 * The hold of a TILL that another TILL started (`TILL_HELD_BY=parent`, read by `api/up-guard.ts` alone). It is held from
 * birth, released once, and never held again.
 */
export class ParentHold {
  private open = false;
  get held(): boolean {
    return !this.open;
  }
  release(): void {
    this.open = true;
  }
}

/** What `BookHeldError.holdFile` says for a `ParentHold`. */
export const HELD_BY_PARENT = 'the TILL that started this one';

/** Is the book held right now? Fails closed (see the module note). */
export function isHeldAt(holdFile: string | null): boolean {
  if (holdFile === null) return false;
  try {
    statSync(holdFile);
    return true;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return !(code === 'ENOENT' || code === 'ENOTDIR');
  }
}
