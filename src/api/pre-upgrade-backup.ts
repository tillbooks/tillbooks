/**
 * A HOST'S COPY BEFORE A DATABASE UPGRADE.
 *
 * A host (`till up`, `till mcp`, `till serve`, the Studio dev bridge) opens the person's book. When
 * that book was written by an older TILL, the store asks before it upgrades it
 * (`SqliteStoreOptions.beforeUpgrade`), and this is the host's answer: save a proven copy first
 * (`core/store/pre-upgrade-backup.ts`), into the host's backup folder.
 *
 * ONE EXCEPTION, the host's own: a book held by a server upgrade (`TILL_HOLD_FILE` present) gets no
 * copy here. `till-server upgrade` took and proved its own before it started this TILL, and sized the
 * volume for that one.
 *
 * One environment answers all three questions (is the book held, where do backups go, what did the
 * person choose), so they can never be read from different places (paper critic, required change 3).
 */

import { holdFileFromEnv, isHeldAt } from '../core/store/hold.js';
import { backupBeforeUpgrade } from '../core/store/pre-upgrade-backup.js';
import { resolveBackupDir } from './db-path.js';

/** The `beforeUpgrade` every host passes to the store. */
export function hostBeforeUpgrade(env: NodeJS.ProcessEnv = process.env): (book: { location: string; generation: number }) => void {
  return ({ location, generation }) => {
    if (isHeldAt(holdFileFromEnv(env))) return;
    backupBeforeUpgrade(location, generation, { backupDir: resolveBackupDir(env), env });
  };
}
