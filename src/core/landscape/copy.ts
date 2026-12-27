/**
 * The COPY + SANITIZE engine (Phase B, D126 section 4). MONEY-PATH ADJACENT: it moves real Swiss
 * client financial data and access secrets across a trust boundary, so it is built to survive an
 * adversarial critic and lands behind one.
 *
 * `env_copy` is a one-way copy source -> target. It REUSES the proven `portability.ts` snapshot/restore
 * (`createBackup` + `restoreBackup`), which already re-mints every surrogate id, re-chains the audit log
 * under the new identity, and gates balance + referential integrity before commit. On top of that it
 * adds the three net-new passes the concept requires:
 *
 *   1. THE SECRET FLOOR (D-ENV-5): `neutralizeSecrets` strips every live access secret from the target
 *      regardless of sanitization level, so a copy can never touch a real bank or move real money. Only
 *      the owner-only `retainSecrets` override (gated in the api layer) lifts it.
 *   2. SANITIZATION (`applySanitization`): raw / pseudonymize / structure_synthetic. D258: how a copy may
 *      move data out is decided by ONE gate, `copyLevelRefusal` (masked levels off until every moved
 *      workspace switches them on; a raw or secret-keeping copy is a person's).
 *   3. CROSS-CHANNEL MIGRATION (finding #6): a copy REFUSES when the source schema generation is newer
 *      than this (target) build, and otherwise the target is rebuilt at the current generation.
 *
 * BUILD-THEN-SWAP (finding #5, matrix E2a): the whole copy is assembled in a `<target>.building` file
 * and the target is only replaced on success, so a failed copy leaves the prior target intact and
 * selectable. The source is NEVER mutated: it is byte-copied to a scratch file first, so the snapshot`s
 * bookkeeping writes land in the throwaway, never in `main`.
 *
 * P8 (finding, section 6): an unconfirmed call returns the exact plan (source, target, scope,
 * sanitization, workspaces affected, secrets action) and changes nothing.
 */

import Database from 'better-sqlite3';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { ok, err, type Result } from '../result.js';
import { upgradeOfThrowawayCopy } from '../store/generation.js';
import { backupBeforeUpgrade, PreUpgradeBackupError } from '../store/pre-upgrade-backup.js';
import { SqliteStore, applyDurableSync, fsyncDirectory, fsyncFile, isBusyError } from '../store/sqlite-store.js';
import { SQLITE_SIDECARS, WAL_SIDECARS, buildingOf, vacuumOf } from '../store/ledgerFiles.js';
import { ledgerFilePresent } from './ledgerGuard.js';
import { environmentsOnLedger, ledgerAbsent } from './ledgerIdentity.js';
import { carryInstanceTables } from '../instance/carry.js';
import { isAccessTrigger, withBothGates } from '../access/accessGate.js';
import { SCHEMA_GENERATION } from '../store/schema.js';
import { tillTables } from '../store/schemaShape.js';
import { createBackup, restoreBackup, remapCopiedWorkspaceIds, judgeCopiedBook, shadowInBackup, type CopyAuthority, type CopyClause } from '../data/portability.js';
import { shadowDeleteAllExcept, shadowDiscardStaging, shadowExists, shadowOrUnread, shadowSnapshot, type ShadowRestoreHandle, type ShadowSnapshot } from '../payroll/inhouse/shadowStore.js';
import type { CopyRoot } from '../access/accessWrite.js';
import { WHOLE_COPY_RIGHTS, wholeCopyList, wholeCopyRefusalDetail } from '../access/wholeCopyList.js';
import { sweepUnpairedTestmandantLinks, unlinkPlanTestmandant } from '../migration/trialReset.js';
import { owningPlan } from '../migration/testmandant.js';
import { writeLandscape, LandscapeIntegrityError } from './controlFile.js';
import { type Environment, type LandscapeControlFile, type Sanitization } from './model.js';
import { canCopyDown, resolveTierRank } from './tierRank.js';
import { applySanitization, workspaceScope } from './sanitize.js';
import { MaskWriteError } from './maskShape.js';
import { neutralizeSecrets, type NeutralizeSummary } from './secrets.js';
import { resolveCopyMaskPolicy, forGovernedSeat, namesMaskingOverride, maskingAuditDetail, type CopyMaskPolicy, type ResolvedMaskPolicy } from './maskPolicy.js';
// FINDING #2 (a copy never inherits an ON egress dial or the source's stream epoch): the rule lives in
// sync/, beside `remintEpoch`, and G04 `restoreBackup` applies the same function to its own workspace.
import { resetPublishDial, type PublishResetSummary } from '../sync/publishReset.js';
// `readOrBootstrap` is a VALUE import from operations.ts, and operations.ts value-imports this module`s
// copy verbs: a cycle that is safe because every use on both sides is inside a function body (lazy),
// never at module-init time. `LandscapeDeps` is a type-only import (erased at runtime).
import { readOrBootstrap, confineDataRoot, ledgerActRefusal, mayKnowShadow, newDataRootRefusal, type LandscapeDeps } from './operations.js';

// --- inputs ------------------------------------------------------------------------------------

/** D253 (D259): the per-copy overrides of the `copies.*` settings and the reason an override needs. */
interface MaskingOverrides {
  maskScope?: unknown;
  storedFiles?: unknown;
  pseudonymKey?: unknown;
  ahvNumbers?: unknown;
  maskingReason?: unknown;
}

interface CopyInput extends MaskingOverrides {
  source?: unknown;
  target?: unknown;
  scope?: unknown;
  sanitize?: unknown;
  scaleFactor?: unknown;
  retainSecrets?: unknown;
  force?: unknown;
  confirmed?: unknown;
}

interface CreateCopyInput extends MaskingOverrides {
  name?: unknown;
  source?: unknown;
  scope?: unknown;
  sanitize?: unknown;
  scaleFactor?: unknown;
  retainSecrets?: unknown;
  codeChannel?: unknown;
  dbPath?: unknown;
  runtimeTarget?: unknown;
  tierRank?: unknown;
  confirmed?: unknown;
}

interface ResetCopyInput {
  name?: unknown;
  force?: unknown;
  confirmed?: unknown;
}

export type CopyScope = { kind: 'instance' } | { kind: 'mandate'; workspaceId: string };

const SANITIZE_LEVELS: readonly Sanitization[] = ['raw', 'pseudonymize', 'structure_synthetic'];

// --- small primitives (self-contained so this module has no runtime cycle with operations.ts) ---

class GateError extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = 'GateError';
  }
}

function integrityError(e: unknown): Result {
  if (e instanceof LandscapeIntegrityError) return err('landscape_integrity_failed', { reason: e.reason });
  throw e;
}

/** The raw stored schema generation of a db FILE, without opening a store (which would migrate it). */
function rawSchemaGeneration(dbPath: string): number {
  const db = new Database(dbPath, { readonly: true });
  try {
    return db.pragma('user_version', { simple: true }) as number;
  } finally {
    db.close();
  }
}

/** Byte-copy a db file and its WAL/SHM sidecars (best effort on the sidecars). */
function copyDbFiles(src: string, dest: string): void {
  mkdirSync(join(dest, '..'), { recursive: true });
  copyFileSync(src, dest);
  for (const suffix of WAL_SIDECARS) {
    if (existsSync(src + suffix)) copyFileSync(src + suffix, dest + suffix);
  }
}

/** Remove a db file and its WAL/SHM sidecars, best effort. */
function removeDbFiles(dbPath: string): void {
  for (const suffix of ['', ...WAL_SIDECARS]) {
    try {
      rmSync(dbPath + suffix, { force: true });
    } catch {
      // best effort
    }
  }
}

/** A swap that could not be made safely. The prior target is untouched; the caller drops the build. */
export class LandscapeSwapError extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = 'LandscapeSwapError';
  }
}

/** True when a `-wal` sidecar exists and holds frames (a header-only or empty WAL holds none). */
function walHasContent(dbPath: string): boolean {
  try {
    return statSync(dbPath + '-wal').size > 0;
  } catch {
    return false;
  }
}

/** How long the quiesce probe waits for another connection to let go before refusing the swap. */
const QUIESCE_TIMEOUT_MS = 1000;

/**
 * Quiesce an EXISTING target before it is replaced: prove that NO other connection has it open, and
 * fold its write-ahead log into its main file so its sidecars can be dropped without losing a commit.
 *
 * Both come from ONE statement: switching the journal out of WAL (`journal_mode = DELETE`) needs the
 * database to itself. SQLite checkpoints the whole WAL into the main file and removes the WAL, and it
 * answers SQLITE_BUSY when any other connection has the file open, even an IDLE one that is not in a
 * transaction (it still holds its shared lock on the WAL index). A plain TRUNCATE checkpoint only
 * noticed a connection that was mid-read, so an idle `till up` on the target let the swap through
 * and its next write went into the unlinked old file, silently lost. Such a target is live: the swap
 * is refused with `target_in_use` and nothing is touched. The connection is made durable on its very
 * next statement, so the fold syncs the main file (F_FULLFSYNC on macOS). Every TILL ledger runs in
 * WAL mode (`SqliteStore`), which is what makes an idle connection visible here.
 *
 * A file that is not a SQLite database at all answers SQLITE_NOTADB (`target_not_a_ledger`); the
 * rebuild verbs replace it (`SwapOptions.replaceUnreadable`). Every other failure is the named
 * `target_quiesce_failed`, so a verb answers `swap_refused` / `copy_swap_refused`, never a raw error.
 */
function quiesceTarget(target: string): void {
  let db: Database.Database | undefined;
  try {
    db = new Database(target, { timeout: QUIESCE_TIMEOUT_MS });
    applyDurableSync(db);
    const mode = db.pragma('journal_mode = DELETE', { simple: true });
    if (mode !== 'delete') throw new LandscapeSwapError('target_in_use');
  } catch (e) {
    if (e instanceof LandscapeSwapError) throw e;
    if (isBusyError(e)) throw new LandscapeSwapError('target_in_use');
    if (isNotADatabaseError(e)) throw new LandscapeSwapError('target_not_a_ledger');
    // Any other failure (a permission error, an I/O error, a corrupt page) is a NAMED refusal: the
    // target is left exactly as it was and the caller drops the build.
    throw new LandscapeSwapError('target_quiesce_failed');
  } finally {
    try {
      db?.close();
    } catch {
      // best effort: a connection that failed to open has nothing to close
    }
  }
  if (walHasContent(target)) throw new LandscapeSwapError('target_wal_not_folded');
}

/** SQLITE_NOTADB: the file is not a SQLite database (torn header, foreign bytes). */
function isNotADatabaseError(e: unknown): boolean {
  return typeof e === 'object' && e !== null && (e as { code?: unknown }).code === 'SQLITE_NOTADB';
}

/** How `swapInto` treats an existing target. */
export interface SwapOptions {
  /**
   * The rebuild verbs (`env_reset`, an instance `env_copy`) set this: a target whose file is NOT a
   * SQLite database (SQLITE_NOTADB: a torn file, a half-restored disk, a foreign file at the data root)
   * is replaced instead of refused. No SQLite connection can hold a file that is not a database, so
   * there is nothing to quiesce and nothing that could keep writing into the replaced inode. Without
   * it (`env_create`, the probes) such a target is refused with `target_not_a_ledger`.
   */
  readonly replaceUnreadable?: boolean;
  /**
   * Called once, after the old target is quiesced (no other connection, its WAL folded into its main
   * file) and before anything of it is removed or replaced. A mandate copy saves the target's book
   * here when the swap is also its upgrade. Throwing refuses the swap; the target is as it was. What
   * it saved stays even if the rename then fails: a copy of a book that was not replaced, harmless.
   * The target is quiesced once more after it returns, so a connection opened meanwhile refuses the swap.
   */
  readonly beforeReplace?: () => void;
}

/**
 * Move a gated `.building` ledger over the target in ONE atomic rename, durably.
 *
 * The old swap deleted the target first and renamed after, with no directory sync: a crash between
 * the two left NO ledger at the target, the next open silently created an empty one, and the next
 * build deleted the surviving `.building` file. Now:
 *
 *   1. The build must be self-contained. Every builder checkpoints (TRUNCATE) and closes its store
 *      before the swap, so its WAL is empty; a build whose WAL still holds frames is refused, because
 *      two files cannot move in one atomic step.
 *   2. The OLD target is quiesced (`quiesceTarget`): any other open connection refuses the swap, and
 *      its WAL is folded into its main file, so its sidecars can go without losing a commit. A stale
 *      `-wal` left beside the NEW file would be replayed into it on the next open and corrupt it,
 *      which is why the sidecars go BEFORE the rename.
 *   3. The build's bytes are fsynced, `rename(building, target)` replaces the target atomically (no
 *      delete first: at every instant the target path names either the old ledger or the new one),
 *      and the directory is fsynced so the rename survives a power cut.
 *
 * A crash anywhere leaves a valid ledger at the target (old or new), never none. Shared by env_copy,
 * env_create and env_reset (`operations.ts` imports it), so there is one swap, not two.
 */
export function swapInto(building: string, target: string, options: SwapOptions = {}): void {
  if (walHasContent(building)) throw new LandscapeSwapError('building_wal_not_folded');
  for (const suffix of WAL_SIDECARS) rmSync(building + suffix, { force: true });
  if (existsSync(target)) {
    let quiesced = false;
    try {
      quiesceTarget(target);
      quiesced = true;
    } catch (e) {
      const unreadable = e instanceof LandscapeSwapError && e.reason === 'target_not_a_ledger';
      if (!(unreadable && options.replaceUnreadable === true)) throw e;
    }
    if (options.beforeReplace !== undefined) {
      options.beforeReplace();
      // What `beforeReplace` does takes time (a whole copy of the target). A TILL that opened the target
      // meanwhile would be swapped over, so the target is quiesced again right before the rename: the
      // gap is back to what it was without the hook (critic R4 N15).
      if (quiesced) quiesceTarget(target);
    }
  }
  for (const suffix of WAL_SIDECARS) rmSync(target + suffix, { force: true });
  fsyncFile(building);
  renameSync(building, target);
  fsyncDirectory(dirname(resolve(target)));
}

/**
 * The invariant gate over the freshly-built target FILE (a fresh readonly connection, so it sees the
 * committed, checkpointed state): referential integrity + every posted entry balances. Throws
 * `GateError` on any violation, so the caller`s build-then-swap can leave the prior target intact.
 */
function gateDbFile(dbPath: string): void {
  const db = new Database(dbPath, { readonly: true });
  try {
    const fk = db.pragma('foreign_key_check') as unknown[];
    if (fk.length > 0) throw new GateError('referential_integrity');
    // D253 rebuild: the file was rebuilt (`compactBuild`), so no page is free; one would be a page nothing rewrote.
    if ((db.pragma('freelist_count', { simple: true }) as number) !== 0) throw new GateError('free_pages_left');
    // An `ANALYZE` statistics table samples real index keys: a copy carries none (`compactBuild` empties them).
    for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'sqlite_stat%'").all() as { name: string }[]) {
      if (db.prepare(`SELECT 1 FROM "${name}" LIMIT 1`).get() !== undefined) throw new GateError('statistics_rows_left');
    }
    const entries = db.prepare("SELECT id FROM \"journal_entry\" WHERE status = 'posted'").all() as { id: string }[];
    for (const entry of entries) {
      const sums = db
        .prepare(
          'SELECT COALESCE(SUM(base_debit_minor),0) AS d, COALESCE(SUM(base_credit_minor),0) AS c FROM "journal_line" WHERE entry_id = ?',
        )
        .get(entry.id) as { d: number; c: number };
      if (sums.d !== sums.c) throw new GateError('unbalanced_entry');
    }
  } finally {
    db.close();
  }
}

/**
 * D253 rebuild: REBUILD THE BUILT FILE so no freed page keeps a value the copy deleted or overwrote. SQLite keeps an
 * overwritten or deleted value in a freed page, or in the free space inside a page, until that space is reused, so a
 * copy that masked every cell (or a mandate refresh that dropped an earlier raw copy) can still carry the source's
 * names, IBANs and stored files in its raw bytes.
 *
 * `VACUUM INTO` writes a NEW file (a fresh inode that never held an old page) from the live b-trees, with temp data
 * held in memory (`temp_store = MEMORY`, so no temp file on disk carries a page either). The new file is switched to
 * a rollback journal (`journal_mode = DELETE`), so it has no `-wal` or `-shm` beside it; the old build file and its
 * sidecars are removed and the new one takes its name. The caller's gate then reads the rebuilt file, and the swap
 * moves exactly it. A failure leaves the caller's build-then-swap to drop both files. Every copy runs it, raw too.
 */
function compactBuild(building: string): void {
  const vacuumed = vacuumOf(building);
  removeDbFiles(vacuumed);
  const src = new Database(building);
  applyDurableSync(src);
  try {
    src.pragma('temp_store = MEMORY');
    // Nothing in TILL runs ANALYZE, but a tool may have: its statistics sample real index keys.
    for (const { name } of src.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'sqlite_stat%'").all() as { name: string }[]) {
      src.exec(`DELETE FROM "${name}"`);
    }
    src.prepare('VACUUM INTO ?').run(vacuumed);
  } finally {
    src.close();
  }
  const out = new Database(vacuumed);
  applyDurableSync(out);
  try {
    out.pragma('temp_store = MEMORY');
    out.pragma('journal_mode = DELETE');
  } finally {
    out.close();
  }
  removeDbFiles(building);
  for (const suffix of SQLITE_SIDECARS) rmSync(vacuumed + suffix, { force: true });
  renameSync(vacuumed, building);
}

/**
 * The SHAPE of an immutability / append-only guard trigger: a body that RAISEs ABORT. Every such guard
 * in the schema matches this, whichever module owns it: the journal `posted_immutable` guards
 * (store/schema.ts), `payment_immutable` / `payment_allocation_immutable` (payments), the payment-batch
 * `payment_batch_immutable` / `payment_batch_item_immutable` / `..._status_is_one_way` (banking/pain001),
 * `vendor_bill_immutable`, the asset / inventory / payroll / HR / procurement / migration append-only
 * guards, and any future one. Whitespace between RAISE and `(` is tolerated so a re-formatting never
 * silently drops a guard out of the set.
 *
 * `withImmutabilitySuspended` derives the set from sqlite_master at RUNTIME with this shape, so it is
 * SELF-MAINTAINING: a new immutability trigger anywhere in the schema is covered the moment it exists,
 * with no hardcoded list to drift (the earlier hardcoded 5-journal-trigger list is exactly what let
 * `payment_batch_item_immutable` abort a real-ledger copy). `test/landscape/copy.test.mjs` asserts the
 * derived set is non-empty, covers the payment-batch guards, and is recreated IDENTICALLY on the target.
 */
const IMMUTABILITY_TRIGGER_SHAPE = /RAISE\s*\(\s*ABORT/i;

/** Every trigger in `db` whose body RAISEs ABORT (an immutability / append-only guard), name + its own SQL. */
function immutabilityTriggers(db: Database.Database): { name: string; sql: string }[] {
  return (
    db
      .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND sql IS NOT NULL")
      .all() as { name: string; sql: string }[]
  ).filter((t) => IMMUTABILITY_TRIGGER_SHAPE.test(t.sql) && !isAccessTrigger(t.name));
}

/**
 * Run `fn` with EVERY immutability / append-only guard trigger dropped, then RECREATE them ALL from their
 * own stored SQL. Used only while CONSTRUCTING a sanitized/scaled clone on the throwaway building db, and
 * for the mandate-refresh delete of a prior copy: the transform rewrites masked/scaled values into, and
 * deletes, posted and otherwise-frozen rows (a posted journal line, a payment-batch item with a posted
 * payment, a filed VAT figure, ...), which the live append protection would otherwise ABORT with an
 * opaque unexpected_error. The guards are the SAME class of protection at every table, so ALL of them are
 * suspended, not a hand-picked few. They are restored before the copy`s invariant gate + swap, so the
 * shipped target carries the identical trigger set and stays append-only; a throw inside `fn` still runs
 * the finally (guards recreated) and leaves the building db discarded by the caller`s build-then-swap.
 */
function withImmutabilitySuspended<T>(db: Database.Database, fn: () => T): T {
  // The access gate's own triggers stay in place (Verwaltung rebuild, M3): the clone's writes to the access tables
  // (the prior copy's delete, the secret floor on `api_token.secret_hash`) pass by the named reason instead.
  const saved = immutabilityTriggers(db);
  for (const t of saved) db.exec(`DROP TRIGGER IF EXISTS "${t.name}"`);
  try {
    return withBothGates(db, 'landscape_copy', fn);
  } finally {
    for (const t of saved) db.exec(t.sql);
  }
}

/**
 * A36 §4.2: every EBICS connection a copy carries lands `retired`, whatever the sanitization level and
 * whatever the (owner-only) `retainSecrets` override: a copied environment never fetches from the bank,
 * because a second feed for one ZKB subscriber would split its statements. `SECRET_COLUMNS` already
 * nulls `key_ref` and the pin (unless the owner kept them for a full-fidelity debug); this closes the
 * state too, which no verb reopens, so even a copy that kept its locator never fetches. Returns the
 * number of connections retired.
 */
function retireCopiedEbicsConnections(db: Database.Database, wsIds: readonly string[]): number {
  const has = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'ebics_connection'").get();
  if (has === undefined) return 0;
  const idList = wsIds.length > 0 ? wsIds.map(() => '?').join(', ') : null;
  const scope = idList !== null ? ` AND workspace_id IN (${idList})` : '';
  const info = db
    .prepare(`UPDATE ebics_connection SET state = 'retired' WHERE state != 'retired'${scope}`)
    .run(...(idList !== null ? [...wsIds] : []));
  return info.changes;
}

/**
 * Delete a workspace and all of its scoped rows from a building db (for the mandate replace-on-refresh).
 * TILL's tables only (`tillTables`): a tool's table in the target (a `_`-prefixed one, even with a
 * `workspace_id`) is the tool's to keep, and the refresh never deletes from it.
 */
function deleteWorkspace(db: Database.Database, wsId: string): void {
  const tables = tillTables(db);

  // CAPTURE the victim rowids per table AGAINST THE INTACT DB, before deleting anything. `workspaceScope`
  // can fence a table TRANSITIVELY through a parent (e.g. journal_line via entry_id -> journal_entry); if we
  // deleted table-by-table in name order, `journal_entry` would be emptied before `journal_line`, whose scope
  // subquery would then match nothing and leave orphan lines that fail the commit-time FK check. Snapshot
  // the rowids first so deletion ORDER is irrelevant. No table is WITHOUT ROWID, so rowid is always present.
  const victims: { table: string; rids: number[] }[] = [];
  for (const table of tables) {
    if (table === 'workspace') continue;
    const scope = workspaceScope(db, table, [wsId]);
    if (scope.clause === '1 = 0' || scope.clause === '1 = 1') continue;
    const rids = (
      db.prepare(`SELECT rowid AS rid FROM "${table}" WHERE ${scope.clause}`).all(...scope.params) as { rid: number }[]
    ).map((r) => r.rid);
    if (rids.length > 0) victims.push({ table, rids });
  }

  db.pragma('defer_foreign_keys = ON');
  db.transaction(() => {
    for (const { table, rids } of victims) {
      const del = db.prepare(`DELETE FROM "${table}" WHERE rowid = ?`);
      for (const rid of rids) del.run(rid);
    }
    db.prepare('DELETE FROM "workspace" WHERE id = ?').run(wsId);
  })();
}

// --- the core copy (no control-file write; the callers own that) --------------------------------

interface CopyPlanOpts {
  /** Clause 5: the act this copy stands for, so the copier's judge names it in a refusal. */
  readonly clause: CopyClause;
  readonly scope: CopyScope;
  readonly sanitize: Sanitization;
  readonly retainSecrets: boolean;
  readonly scaleFactor?: number | undefined;
  /** D253 (D259): how a masked copy masks (absent for a raw copy). */
  readonly policy?: CopyMaskPolicy | undefined;
  /**
   * The target env`s recorded copy provenance (SOURCE workspace id -> the TARGET workspace id its last
   * copy produced), so a mandate refresh can drop the prior copy BY ID rather than by the maskable name.
   * Empty for a fresh env or a first copy.
   */
  readonly priorProvenance: Readonly<Record<string, string>>;
}

interface CopyRunResult {
  readonly workspacesCopied: number;
  readonly sanitize: ReturnType<typeof applySanitization>;
  readonly secrets: NeutralizeSummary;
  readonly targetSizeBytes: number | null;
  /** SOURCE workspace id -> the TARGET workspace id minted for it THIS run (the fresh provenance). */
  readonly provenance: Readonly<Record<string, string>>;
  /** The publish-dial reset (finding #2): how many copied workspaces had publishing forced off + epoch reminted. */
  readonly publishReset: PublishResetSummary;
  /** A36: how many copied EBICS connections were retired (a copy never fetches from the bank). */
  readonly ebicsConnectionsRetired: number;
  /**
   * The copy of the target's book saved before this copy upgraded it (a mandate copy into a book an
   * older TILL wrote), as a path; null when the target was not older, or the person chose no copy.
   */
  readonly targetCopyBeforeUpgrade: string | null;
  /**
   * D161.2 (critic F2): how many portal links in the copy wait for a new hand-over. The restore lands
   * every live grant a draft; with the secrets neutralised (the default) the token hashes are random,
   * so no held link can open the copy at all and the count is 0.
   */
  readonly portalLinksAwaitingHandover: number;
  /**
   * Lohn L2 (r8 LOW e, R-L28, R-L33): whether the copied workspaces' shadow payroll files reached the target. Present
   * only when a raw copy by a seat with `hr.payroll` and `hr.sensitive` staged one; absent on every other copy.
   */
  readonly shadowCarried?: boolean;
  /** `shadow_not_carried` naming the workspaces, when the staged files could not be committed after the swap. */
  /** `shadow_not_removed`: payroll test files of workspaces the target no longer holds that could not be removed. */
  readonly warnings?: readonly { readonly code: 'shadow_not_carried' | 'shadow_not_removed'; readonly workspaceIds: readonly string[] }[];
}

/**
 * Lohn L2 (Q00 "Backups and copies", r7 critic M3): the shadow payroll file of a copied workspace, snapshotted from the
 * REAL source book, only at the level `raw` and only for a copier who holds `hr.payroll` and `hr.sensitive` in the
 * book's root ledger (the copy's own rights judge); null otherwise (a masked level, no judge, a missing right, no file).
 * `payroll.shadow_in_backup = never` of the source workspace holds here too (`withheld`), and a file this build cannot
 * read never stops the copy of the book (`unread`, named in the answer).
 */
function shadowToCarry(deps: LandscapeDeps, srcEnv: Environment, srcStore: SqliteStore, level: Sanitization, workspaceId: string): ShadowSnapshot | 'withheld' | 'unread' | null {
  if (level !== 'raw' || !mayKnowShadow(deps, srcEnv, workspaceId)) return null;
  if (shadowInBackup({ store: srcStore, actor: deps.actor, clock: deps.clock!, ids: deps.ids! }, workspaceId) === 'never') {
    return shadowExists(srcEnv.db_path, workspaceId) ? 'withheld' : null;
  }
  return shadowOrUnread(() => shadowSnapshot(srcEnv.db_path, workspaceId));
}

/** The workspace ids of a ledger file, read-only. */
function workspaceIdsOf(dbPath: string): string[] {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    return (db.prepare('SELECT id FROM "workspace"').all() as { id: string }[]).map((r) => r.id);
  } finally {
    db.close();
  }
}

/**
 * Assemble the target in `<target>.building`, gate it, and swap it into place. Returns a Result: an
 * `err` here means the prior target is untouched (nothing was swapped). The source env`s db is only
 * ever READ (byte-copied to scratch first). `phaseOnError` names where a failure happened, for the
 * four-phase progress the api surfaces.
 */
/** A copy's leftovers older than this are abandoned whatever their marker says (a reused pid). */
const STALE_LEFTOVER_MS = 6 * 60 * 60 * 1000;

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function olderThan(path: string, ms: number): boolean {
  try {
    return Date.now() - statSync(path).mtimeMs > ms;
  } catch {
    return false;
  }
}

/**
 * D253 rebuild (D259, paper critic M7): A CRASHED COPY LEAVES NOTHING OF THE BOOKS BEHIND for long. A copy that is killed never
 * runs its `finally`, so its scratch directory (`.copy-*`: the byte copy of the source and the backup bundles) and the
 * target's `.building` / `.vacuum` files (the data before or during masking) would stay. Before every copy, a scratch
 * directory whose owner process is dead, or that is older than six hours, is removed, and so is a build file beside
 * any environment's ledger that is older than six hours. Best effort: a sweep never fails a copy.
 */
function sweepCopyLeftovers(supportDir: string, ledgerPaths: readonly string[]): void {
  let names: string[] = [];
  try {
    names = readdirSync(supportDir);
  } catch {
    names = [];
  }
  for (const name of names) {
    if (!name.startsWith('.copy-')) continue;
    const dir = join(supportDir, name);
    let stale = olderThan(dir, STALE_LEFTOVER_MS);
    try {
      const pid = Number(readFileSync(join(dir, 'owner.pid'), 'utf8').trim());
      if (Number.isInteger(pid) && pid > 0 && !processAlive(pid)) stale = true;
    } catch {
      // no marker yet: only the age decides
    }
    if (stale) rmSync(dir, { recursive: true, force: true });
  }
  for (const ledger of ledgerPaths) {
    for (const base of [buildingOf(ledger), vacuumOf(ledger)]) {
      if (existsSync(base) && olderThan(base, STALE_LEFTOVER_MS)) removeDbFiles(base);
    }
    // Lohn L2: a shadow file a killed copy or restore staged beside the ledger.
    shadowDiscardStaging(ledger, STALE_LEFTOVER_MS);
  }
}

/** Every environment's ledger path the control file names (empty when it cannot be read). */
function ledgerPathsOf(deps: LandscapeDeps): string[] {
  try {
    return Object.values(readOrBootstrap(deps).environments).map((e) => e.db_path);
  } catch {
    return [];
  }
}

function runCopy(deps: LandscapeDeps, srcEnv: Environment, tgtEnv: Environment, opts: CopyPlanOpts): Result {
  const ids = deps.ids;
  const clock = deps.clock;
  if (ids === undefined || clock === undefined) {
    // A programming error, not a user one: the api layer always supplies these.
    return err('landscape_copy_unconfigured', { reason: 'copy requires ids and clock deps' });
  }
  // D258: the one caller of `applySanitization` re-asserts the copy-level gate before any file is touched.
  const levelRefusal = copyLevelRefusal(deps, { clause: opts.clause, level: opts.sanitize, retainSecrets: opts.retainSecrets, sourceDbPath: srcEnv.db_path, sourceEnv: srcEnv.name, scope: opts.scope });
  if (levelRefusal !== undefined) return levelRefusal;

  mkdirSync(deps.supportDir, { recursive: true });
  try {
    sweepCopyLeftovers(deps.supportDir, ledgerPathsOf(deps));
  } catch {
    // best effort
  }
  const scratch = mkdtempSync(join(deps.supportDir, '.copy-'));
  writeFileSync(join(scratch, 'owner.pid'), String(process.pid));
  const srcCopyPath = join(scratch, 'source.db');
  const bundleDir = join(scratch, 'bundles');
  const building = buildingOf(tgtEnv.db_path);

  let srcStore: SqliteStore | undefined;
  let buildingStore: SqliteStore | undefined;
  let swapped = false;
  /** The generation of the target's book when this copy is also its upgrade; null otherwise. */
  let targetGenerationBefore = null as number | null;
  /** Where the copy of the target's book went, when one was saved before the swap. */
  let targetCopyBeforeUpgrade = null as string | null;
  /** Lohn L2: the shadow files staged beside the TARGET book, committed only after the swap. */
  const shadowHandles: ShadowRestoreHandle[] = [];
  /** Workspaces of the target whose payroll test file did not come along although the copier may carry it. */
  const shadowNotCarried: string[] = [];
  let shadowWithheld = false;
  /** Whether the copier may be told about payroll test files: both rights in every book this copy carries. */
  let shadowTold = true;

  try {
    mkdirSync(bundleDir, { recursive: true });

    // PHASE 1 snapshot: byte-copy the source (never mutate it), open a throwaway store over the copy.
    copyDbFiles(srcEnv.db_path, srcCopyPath);
    srcStore = new SqliteStore({ location: srcCopyPath, beforeUpgrade: upgradeOfThrowawayCopy });
    // D253 rebuild: no temp file on disk carries a page of the real books (sorts, temp b-trees stay in memory).
    srcStore.db.pragma('temp_store = MEMORY');
    srcStore.checkpoint();

    let sources: { id: string; name: string }[];
    if (opts.scope.kind === 'mandate') {
      const row = srcStore.db.prepare('SELECT id, name FROM "workspace" WHERE id = ?').get(opts.scope.workspaceId) as
        | { id: string; name: string }
        | undefined;
      if (row === undefined) {
        const available = srcStore.db.prepare('SELECT id, name FROM "workspace" ORDER BY rowid').all() as {
          id: string;
          name: string;
        }[];
        return err('mandate_not_found', { workspaceId: opts.scope.workspaceId, available });
      }
      sources = [row];
    } else {
      sources = srcStore.db.prepare('SELECT id, name FROM "workspace" ORDER BY rowid').all() as {
        id: string;
        name: string;
      }[];
    }

    // PHASE 2 restore: prepare the building file. A mandate copy preserves the existing target`s other
    // workspaces (byte-copy the target first); an instance copy builds a fresh target from scratch. The
    // data-root directory may not exist yet (env_create policy=copy provisions a brand-new env), so make it.
    mkdirSync(join(building, '..'), { recursive: true });
    removeDbFiles(building);
    if (opts.scope.kind === 'mandate' && ledgerFilePresent(tgtEnv.db_path)) {
      copyDbFiles(tgtEnv.db_path, building);
    }
    // A mandate copy builds on a byte copy of the TARGET's book and swaps it in. When that book was
    // written by an older TILL, opening the build file upgrades it, so the swap below is the target's
    // upgrade. Here the open only notes the generation; the copy of the target's book is taken right
    // before the swap replaces it (`beforeReplace`), so a copy that fails for another reason leaves no
    // copy behind. A fresh build file never asks.
    buildingStore = new SqliteStore({
      location: building,
      beforeUpgrade: ({ generation }) => {
        targetGenerationBefore = generation;
      },
    });
    buildingStore.db.pragma('temp_store = MEMORY');
    buildingStore.checkpoint();

    if (opts.scope.kind === 'mandate') {
      // FINDING #1: replace-ON-REFRESH by a STABLE SOURCE-PROVENANCE key, NOT by `workspace.name`.
      // `workspace.name` is a masked PII column (sanitize.ts): under pseudonymize / structure_synthetic
      // a name-match on the refresh finds nothing and `restoreBackup` would APPEND a second copy of the
      // mandate, silently doubling instance-wide totals while the verb still returns ok:true. Instead we
      // look up the prior TARGET workspace id this same SOURCE mandate produced last time (recorded at
      // the host level in the control file) and delete THAT workspace by id. The delete runs with ALL the
      // immutability / append-only guard triggers suspended (finding #1b): a prior copy holds posted
      // journal rows AND other frozen rows (e.g. a payment-batch item with a posted payment, whose
      // `payment_batch_item_no_delete` guard fires on DELETE), and removing them would otherwise throw
      // SQLITE_CONSTRAINT_TRIGGER as an opaque unexpected_error. This is the throwaway building db (ids
      // re-minted, audit re-chained); the guards are restored before the gate + swap, so the shipped
      // target stays append-only.
      const priorTargetWs = opts.priorProvenance[opts.scope.workspaceId];
      if (priorTargetWs !== undefined) {
        const exists = buildingStore.db.prepare('SELECT 1 FROM "workspace" WHERE id = ?').get(priorTargetWs);
        if (exists !== undefined) {
          withImmutabilitySuspended(buildingStore.db, () => deleteWorkspace(buildingStore!.db, priorTargetWs));
        }
      }
    }

    // G12 (critic, 11.10.2026): a copy carries a Testmandant link only for the plan that OWNS it. Books
    // restored before the fix can hold a copy's plan linking the original's sandbox; copied as is, the
    // target (no creation receipts, rowids in copy order) could resolve that copy-of-copy as the owner.
    // The link is cleared, with the trial reset, in the throwaway source copy before its backup.
    const sourceStore: SqliteStore = srcStore;
    sourceStore.tx(() => {
      for (const ws of sources) {
        const plans = sourceStore.db
          .prepare('SELECT id, workspace_id, testmandant_workspace_id FROM migration_plan WHERE workspace_id = ? AND testmandant_workspace_id IS NOT NULL')
          .all(ws.id) as { id: string; workspace_id: string; testmandant_workspace_id: string | null }[];
        for (const plan of plans) {
          if (owningPlan({ store: sourceStore }, plan) === 'not_owner') unlinkPlanTestmandant(sourceStore.db, ws.id, plan.id, clock.now());
        }
      }
    });

    const newWsIds: string[] = [];
    const provenance: Record<string, string> = {};
    let idx = 0;
    let portalLinksAwaitingHandover = 0;
    for (const ws of sources) {
      // K1: the key is the same on EVERY copy (`env-copy-cb-<idx>`), and the snapshot is a byte copy of
      // the source book, idempotency table included, so a `create_backup` made first on the source under
      // that key (an old snapshot) used to be replayed here and restored as the copy. The backup runs in
      // this composite's own idempotency scope, which no source book can hold a record in.
      const snapshotStore = srcStore;
      const cb = snapshotStore.innerWrite('env_copy', () =>
        createBackup(
          // SR-C: clause 3 judged this copy at the gate above (`copyLevelRefusal`, asserted again at the top of runCopy).
          { store: snapshotStore, clock, ids, actor: deps.actor, backupDir: bundleDir, wholeCopyListJudged: 'copy_level_gate' },
          { workspaceId: ws.id, idempotencyKey: `env-copy-cb-${idx}` },
        ),
      );
      if (!cb.ok) return err('copy_snapshot_failed', { workspace: ws.id, cause: cb });
      // Lohn L2: the shadow file comes from the REAL source path and is staged beside the REAL target path.
      const carry = shadowToCarry(deps, srcEnv, srcStore, opts.sanitize, ws.id);
      const shadow = typeof carry === 'string' ? null : carry;
      const rb = restoreBackup(
        // The Testmandant links survive this restore (an ordinary restore clears them) so the re-point
        // below can send each one to its Testmandant's copy; the sweep clears the rest.
        // Clause 5 (critic V2): the load judges this book on the caller's authority before a row of it is read.
        {
          store: buildingStore, clock, ids, actor: deps.actor, backupDir: bundleDir, keepSiblingTestmandantLinks: true, copyAuthority: landscapeAuthority(deps, opts.clause, srcEnv),
          ...(shadow !== null ? { shadowStaging: 'caller' as const, shadowHandles, shadowCarry: { snapshot: shadow, bookPath: tgtEnv.db_path } } : {}),
        },
        { source: (cb as unknown as { artifactRef: string }).artifactRef, newWorkspaceName: ws.name, confirmed: true },
      );
      // A clause 5 refusal is the answer itself (it names the book and the clause), never a failed restore.
      if (!rb.ok && (rb as { clause?: unknown }).clause === opts.clause) return rb;
      if (!rb.ok) return err('copy_restore_failed', { workspace: ws.id, cause: rb });
      const newWsId = (rb as unknown as { workspaceId: string }).workspaceId;
      portalLinksAwaitingHandover += (rb as unknown as { portalLinksAwaitingHandover?: number }).portalLinksAwaitingHandover ?? 0;
      newWsIds.push(newWsId);
      if (carry === 'withheld') shadowWithheld = true;
      if (!mayKnowShadow(deps, srcEnv, ws.id)) shadowTold = false;
      if (carry === 'unread' || (shadow !== null && !shadowHandles.some((h) => h.workspaceId === newWsId))) shadowNotCarried.push(newWsId);
      provenance[ws.id] = newWsId; // SOURCE workspace id -> the TARGET id minted for it this run.
      idx += 1;
    }

    // G04 §0c: each restore re-maps ONE workspace's ids, so a copied workspace that names ANOTHER
    // workspace of the source (G18: a migration plan names its test mandate) still named the SOURCE
    // workspace. Now every copied workspace exists, so it is re-pointed at that workspace's copy: this
    // run's and, for a mandate refresh, the earlier copies still in the target. Only the workspaces this
    // run copied are touched (a mandate copy leaves the target's other workspaces byte-identical).
    const knownPairs: Record<string, string> = {};
    for (const [src, tgt] of Object.entries({ ...opts.priorProvenance, ...provenance })) {
      if (buildingStore.db.prepare('SELECT 1 FROM "workspace" WHERE id = ?').get(tgt) !== undefined) knownPairs[src] = tgt;
    }
    const copyStore: SqliteStore = buildingStore;
    // Then the SWEEP (G12, owner decision 11.10.2026): a plan whose Testmandant was NOT copied (a
    // mandate copy of the parent alone) still names the SOURCE instance's workspace, which this target
    // does not hold. Such a link is cleared with the trial reset an ordinary restore applies, so no
    // copied plan ever points outside the copies this target holds. A sandbox copied without its plan
    // lands with no plan linking it, and `discard_testmandant {workspaceId}` is its exit.
    const copiedTargets = new Set(Object.values(knownPairs));
    const repoint = (): number => {
      const changed = remapCopiedWorkspaceIds(copyStore.db, knownPairs, newWsIds);
      return changed + sweepUnpairedTestmandantLinks(copyStore.db, copiedTargets, newWsIds, clock.now());
    };
    withImmutabilitySuspended(copyStore.db, () => copyStore.tx<number>(repoint));

    // PHASE 3 sanitize: scope to the copied workspace(s). An instance copy built a fresh target, so
    // every row is a copy and whole-instance scope ([] ) is correct and cheaper; a mandate copy must
    // touch ONLY its new workspace so the target`s other workspaces stay byte-identical (H-TENANT).
    const scopeIds = opts.scope.kind === 'mandate' ? newWsIds : [];
    // The sanitize + secret passes rewrite masked/scaled values into frozen rows: POSTED journal entries,
    // and money-adjacent columns of a payment-batch item with a posted payment (`payment_batch_item.
    // creditor_iban` is a masked PII column and `amount_minor` is scaled by structure_synthetic), which
    // the append-only immutability guards forbid mutating. That protection is about the LIVE ledger`s
    // append path; here we are CONSTRUCTING a transformed clone (ids already re-minted, audit re-chained),
    // so ALL immutability guards are suspended on the throwaway building db for the transform and RESTORED
    // before the swap, and the invariant gate re-foots every posted entry afterwards. A failure in the
    // block still discards the whole building file (build-then-swap), so nothing partial can ship.
    const db = buildingStore.db;
    const { sanitize, secrets } = withImmutabilitySuspended(db, () => {
      const san = applySanitization(db, { level: opts.sanitize, workspaceIds: scopeIds, scaleFactor: opts.scaleFactor, policy: opts.policy });
      let sec: NeutralizeSummary = { columnsProcessed: 0, rowsNeutralized: 0, perColumn: {} };
      if (!opts.retainSecrets) sec = neutralizeSecrets(db, scopeIds);
      return { sanitize: san, secrets: sec };
    });

    // FINDING #2: force the egress publish dial OFF and re-mint the stream epoch on the copied
    // workspace(s), so a copy is never primed to egress the source`s ledger under the LIVE epoch. This
    // touches no money column and no posted row, so it needs no trigger suspension; it runs regardless of
    // sanitization level and regardless of the (owner-only) retainSecrets override, because publishing is
    // an EGRESS capability, not a stored secret: a full-fidelity debug clone must still not egress.
    const publishReset = resetPublishDial(db, ids, scopeIds);
    const ebicsConnectionsRetired = retireCopiedEbicsConnections(db, scopeIds);

    // M01 (critic L1): an instance copy rebuilds the target file, but the target's instance table (who administers
    // this environment, and its append-only log) belongs to the environment, not to the copied books. It is carried
    // across the rebuild, after the sanitize pass, so the target keeps its own admins and its log as they were. The
    // source's instance rows never travel (no restore carries them). A mandate copy builds on the target's own file.
    if (opts.scope.kind === 'instance' && ledgerFilePresent(tgtEnv.db_path)) carryInstanceTables(tgtEnv.db_path, buildingStore);

    // PHASE 4 verify: the built payload must be at THIS build`s schema generation (finding #6: a source
    // newer than the target is refused earlier; here we assert the rebuilt target is current), then the
    // invariant gate runs on the checkpointed file, and only a passing build is swapped in.
    const builtGeneration = buildingStore.db.pragma('user_version', { simple: true }) as number;
    buildingStore.checkpoint();
    buildingStore.close();
    buildingStore = undefined;
    srcStore.close();
    srcStore = undefined;

    if (builtGeneration !== SCHEMA_GENERATION) {
      return err('copy_schema_generation_mismatch', { built: builtGeneration, expected: SCHEMA_GENERATION });
    }
    compactBuild(building);
    gateDbFile(building); // throws GateError -> caught below
    // D253 rebuild: the REBUILT file is the one swapped in, so its generation is checked too (paper critic minor).
    const rebuiltGeneration = rawSchemaGeneration(building);
    if (rebuiltGeneration !== SCHEMA_GENERATION) return err('copy_schema_generation_mismatch', { built: rebuiltGeneration, expected: SCHEMA_GENERATION });

    // An instance copy replaces the whole target, so it is a rebuild: a target that is not a ledger
    // at all is replaced. A mandate copy merges into the target and never reaches here with one.
    const olderTarget = targetGenerationBefore;
    swapInto(building, tgtEnv.db_path, {
      replaceUnreadable: opts.scope.kind === 'instance',
      ...(olderTarget !== null
        ? {
            // The copy before an upgrade (`store/pre-upgrade-backup.ts`): the target's book as it is now,
            // into the target environment's own backup folder. No copy, no swap (the default choice).
            beforeReplace: (): void => {
              const saved = backupBeforeUpgrade(tgtEnv.db_path, olderTarget, { backupDir: tgtEnv.backup_dir });
              if (saved.taken) targetCopyBeforeUpgrade = saved.path;
            },
          }
        : {}),
    });
    swapped = true;

    // Lohn L2: the staged files land first, then no shadow file outlives its workspace in the target (r7 critic M3: an
    // instance copy replaced them all, a mandate refresh deleted its prior copy, a stale target was re-copied without
    // one). The swapped book cannot be undone, so neither step turns the copy into a failure: what did not land and
    // what could not be removed is named in the answer (R-L28).
    for (const h of shadowHandles) {
      try {
        h.commit();
      } catch {
        if (!h.committed()) shadowNotCarried.push(h.workspaceId);
      }
    }
    const swept = shadowDeleteAllExcept(tgtEnv.db_path, workspaceIdsOf(tgtEnv.db_path));
    const shadowWarnings = [
      ...(shadowNotCarried.length > 0 ? [{ code: 'shadow_not_carried' as const, workspaceIds: shadowNotCarried }] : []),
      ...(shadowTold && swept.left.length > 0 ? [{ code: 'shadow_not_removed' as const, workspaceIds: swept.left }] : []),
    ];
    const shadowAnswer: Pick<CopyRunResult, 'shadowCarried' | 'warnings'> = {
      ...(shadowHandles.length > 0 || shadowNotCarried.length > 0 || shadowWithheld ? { shadowCarried: shadowNotCarried.length === 0 && !shadowWithheld } : {}),
      ...(shadowWarnings.length > 0 ? { warnings: shadowWarnings } : {}),
    };

    const targetSizeBytes = (() => {
      try {
        return statSync(tgtEnv.db_path).size;
      } catch {
        return null;
      }
    })();

    const runResult: CopyRunResult = {
      workspacesCopied: sources.length,
      sanitize,
      secrets,
      targetSizeBytes,
      provenance,
      publishReset,
      ebicsConnectionsRetired,
      portalLinksAwaitingHandover: opts.retainSecrets ? portalLinksAwaitingHandover : 0,
      targetCopyBeforeUpgrade,
      ...shadowAnswer,
    };
    return ok({ run: runResult });
  } catch (e) {
    if (e instanceof GateError) {
      return err('copy_gate_failed', { reason: e.reason });
    }
    if (e instanceof LandscapeSwapError) {
      return err('copy_swap_refused', { reason: e.reason, target: tgtEnv.name });
    }
    if (e instanceof MaskWriteError) {
      return err('copy_mask_failed', { table: e.table, columns: e.columns, reason: e.reason });
    }
    if (e instanceof PreUpgradeBackupError) {
      // The target's book is older and its copy could not be saved: nothing was swapped. The folder and
      // the cause are fields of their own, so a face can say them in its own sentence (critic R4 N13).
      return err('copy_target_backup_failed', { target: tgtEnv.name, folder: e.folder, cause: e.detail, message: e.message });
    }
    throw e;
  } finally {
    try {
      buildingStore?.close();
    } catch {
      // best effort
    }
    try {
      srcStore?.close();
    } catch {
      // best effort
    }
    if (!swapped) {
      removeDbFiles(building);
      removeDbFiles(vacuumOf(building));
    }
    // Lohn L2: a staged shadow file that was not committed is discarded on every way out.
    for (const h of shadowHandles) {
      try {
        h.discard();
      } catch {
        // best effort
      }
    }
    try {
      rmSync(scratch, { recursive: true, force: true });
    } catch {
      // best effort
    }
  }
}

/** The four named phases (finding #12), surfaced so Phase C`s dialog can show progress. */
function phases(current: 'snapshot' | 'restore' | 'sanitize' | 'verify'): Record<string, unknown> {
  const order = ['snapshot', 'restore', 'sanitize', 'verify'] as const;
  return {
    current,
    steps: order.map((p) => ({ phase: p, status: 'done' as const })),
  };
}

// --- shared validation -------------------------------------------------------------------------

function parseScope(scope: unknown): CopyScope | { error: string } {
  if (scope === undefined || scope === null || scope === 'instance') return { kind: 'instance' };
  if (typeof scope !== 'string') return { error: 'scope' };
  if (scope === 'instance') return { kind: 'instance' };
  if (scope.startsWith('mandate:')) {
    const workspaceId = scope.slice('mandate:'.length);
    if (workspaceId.length === 0) return { error: 'scope' };
    return { kind: 'mandate', workspaceId };
  }
  return { error: 'scope' };
}

function resolveSanitize(sanitize: unknown): Sanitization | undefined {
  // finding #8: an omitted sanitize resolves to the D-ENV-4 default (raw, with the secret floor still
  // applied), and can NEVER silently resolve to a secret-retaining raw.
  if (sanitize === undefined || sanitize === null) return 'raw';
  if (SANITIZE_LEVELS.includes(sanitize as Sanitization)) return sanitize as Sanitization;
  return undefined;
}

/** D258: the workspace setting that brings the masked copy levels back. */
export const MASKED_COPIES_SETTING = 'environments.masked_copies';

/** What the copy-level gate judges: the level, the secret override, and the workspaces whose data moves. */
export interface CopyLevelAsk {
  /** Clause 5: the act this copy stands for (`env_copy`, `env_create_copy`, `env_reset`). */
  readonly clause: CopyClause;
  readonly level: Sanitization;
  readonly retainSecrets: boolean;
  /** The SOURCE environment's ledger file: the workspaces in scope and their settings are read from it. */
  readonly sourceDbPath: string;
  /** The SOURCE environment's name: the clause 5 judge resolves each book's root from it (re-cut 4.1). */
  readonly sourceEnv: string;
  readonly scope: CopyScope;
}

/**
 * D258: the workspaces of `scope` in the SOURCE ledger whose `environments.masked_copies` is not `on`.
 * Read-only, from the source file, because that is where the data that moves lives and where its owner set
 * the switch: an `instance` copy names every workspace there, a `mandate:<id>` copy the one it names (absent
 * from the source, it reads `off`). A ledger without the settings table, or one that cannot be read, reads
 * every workspace `off` (fail closed).
 */
function workspacesWithoutMaskedCopies(sourceDbPath: string, scope: CopyScope): string[] {
  if (!ledgerFilePresent(sourceDbPath)) return scope.kind === 'mandate' ? [scope.workspaceId] : [];
  let db: Database.Database | undefined;
  try {
    db = new Database(sourceDbPath, { readonly: true });
    const ids =
      scope.kind === 'mandate'
        ? [scope.workspaceId]
        : (db.prepare('SELECT id FROM "workspace" ORDER BY id').all() as { id: string }[]).map((r) => r.id);
    const hasTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'workspace_setting'").get() !== undefined;
    if (!hasTable) return ids;
    const read = db.prepare('SELECT value_json FROM workspace_setting WHERE workspace_id = ? AND key = ?');
    return ids.filter((id) => {
      const row = read.get(id, MASKED_COPIES_SETTING) as { value_json: string } | undefined;
      if (row === undefined) return true;
      try {
        return JSON.parse(row.value_json) !== 'on';
      } catch {
        return true;
      }
    });
  } catch {
    return scope.kind === 'mandate' ? [scope.workspaceId] : ['*'];
  } finally {
    db?.close();
  }
}

/**
 * D258 (owner, 30.11.2026): THE COPY-LEVEL GATE, the one rule over how a copy may move data out of an
 * environment. Every copy path reaches it before it returns a plan (P8) and before it writes anything:
 * `env_copy`, `env_create policy=copy`, and `env_reset` of a copy-policy environment, whose level is the
 * STORED `sanitization` (the bootstrap `test` tier stores `pseudonymize`). `runCopy`, the only caller of
 * `applySanitization`, asserts it again before it touches a file, so no future path can skip it.
 *
 *  1. A GOVERNED SEAT (`isGovernedSeat`: the local agent, a served agent member, a plugin call) never moves
 *     data out unmasked or with secrets, whatever any setting says: `retainSecrets` is refused
 *     `retain_secrets_needs_person` (a clone that keeps live bank and EBICS secrets can move real money),
 *     and a RAW copy `raw_copy_needs_person` (it carries the real books verbatim). The `retainSecrets` A24
 *     sub-gate cannot do this alone: `seatFirstOwner` seats the local agent as owner, so a capability never
 *     told the agent from the person. This is the human-only rule (D183), not a setting.
 *  2. A MASKED level (`pseudonymize`, `structure_synthetic`) is refused `masked_copy_unavailable` unless
 *     EVERY workspace whose data moves set `environments.masked_copies` to `on`, read from the SOURCE
 *     ledger (`workspacesWithoutMaskedCopies`), the most restrictive answer wins, as the instance-wide dial
 *     does for the env verbs (`INSTANCE_WIDE_DIAL_ACTIONS`). The masking still leaks real data (D253: free
 *     text, stored files, camt.053 payer names and amounts in `content_hash` / `entry_key`, raw file pages
 *     without VACUUM) and returns with the D253 rebuild. Fails closed: an unread switch is `off`.
 *  3. SR-C (A24 US-A24.85): a carried book on `payroll.gl_detail = summary` needs the copier to hold every right on its
 *     list (`hr.payroll`, `hr.sensitive`) in that book, at every level (`wholeCopyListRefusal`).
 */
export function copyLevelRefusal(deps: LandscapeDeps, ask: CopyLevelAsk): Result | undefined {
  // Clause 5 first (critic V2): every book the copy would carry, enumerated from the SOURCE ledger, is judged by the
  // copier's judge, so the plan answers what the load will (the load asks it again per book, `portability.ts`).
  const authority = landscapeAuthority(deps, ask.clause, { name: ask.sourceEnv, db_path: ask.sourceDbPath });
  // Re-cut 4.1 step 1: an unreadable source enumerates nothing, so it refuses instead of judging nothing.
  const carried = carriedWorkspaceIds(ask.sourceDbPath, ask.scope);
  if (carried === null) {
    return err('copy_source_unreadable', { source: ask.sourceEnv, path: ask.sourceDbPath, clause: ask.clause, reason: 'the source ledger cannot be read, so the books it carries cannot be judged' });
  }
  for (const id of carried) {
    const refusal = judgeCopiedBook(authority, id, 'plan');
    if (refusal !== null) return refusal;
  }
  // Clause 3 (SR-C, A24 US-A24.85): a carried book whose list is not empty needs every listed right, at every level.
  const listRefusal = wholeCopyListRefusal(deps, ask, carried);
  if (listRefusal !== undefined) return listRefusal;
  if (deps.governedSeat === true && ask.retainSecrets) {
    return err('retain_secrets_needs_person', {
      reason: 'a copy that keeps live bank and access secrets can reach a real bank, so only a person may make one',
    });
  }
  if (deps.governedSeat === true && ask.level === 'raw') {
    return err('raw_copy_needs_person', {
      sanitize: 'raw',
      reason: 'a raw copy carries the real books verbatim, so only a person may make one',
    });
  }
  if (ask.level !== 'raw') {
    const off = workspacesWithoutMaskedCopies(ask.sourceDbPath, ask.scope);
    if (off.length > 0) {
      return err('masked_copy_unavailable', {
        sanitize: ask.level,
        setting: MASKED_COPIES_SETTING,
        workspacesOff: off,
        reason: 'masked environment copies are off for a workspace whose data would move: they can still carry real data, and they return with the D253 rebuild. Copy raw as a person, or a person sets environments.masked_copies to on in every workspace the copy moves',
      });
    }
  }
  return undefined;
}

/**
 * CLAUSE 3 (SR-C, A24 US-A24.85, D296): a whole-book copy of a listed book needs every listed right. For every book the
 * copy carries, the list is read from the SOURCE ledger, where the data that moves lives (`wholeCopyList`; an
 * unreadable ledger counts as filled), and the api layer's judge (`listJudge`) unions it with the LIVE list of the
 * book's root, where its owner sets `payroll.gl_detail` (SR-C critic F1: the strictest answer wins, as for the restore;
 * a copy environment taken before the switch to `summary` still carries the book's payroll rows). The judge answers
 * which rights the copier lacks in that book, by `capabilityFor` in the root ledger; any missing right refuses
 * `permission_denied` naming the rights and the book, before a file is written. The level does not matter: a masked
 * copy still carries amounts and payer names (the D253 note above). `runCopy` asserts this gate again, so `env_copy`,
 * `env_create policy=copy` and `env_reset` of a copy environment all meet it. With both lists empty (today,
 * `per_person`) the judge answers [] and nothing is refused; without a judge an empty source list is not asked.
 */
function wholeCopyListRefusal(deps: LandscapeDeps, ask: CopyLevelAsk, carried: readonly string[]): Result | undefined {
  const lists = carriedLists(ask.sourceDbPath, carried);
  for (const id of carried) {
    const list = lists.get(id) ?? WHOLE_COPY_RIGHTS;
    if (deps.listJudge === undefined) {
      if (list.length === 0) continue;
      return err('copy_unjudged', { clause: ask.clause, workspaceId: id, reason: 'a copy of a listed book needs the rights judge (listJudge)' });
    }
    // Asked for EVERY carried book, an empty source list included (SR-C critic F1): the judge unions in the root book's
    // LIVE list, so a copy environment taken before the book switched to `summary` does not carry it onward.
    const judged = deps.listJudge({ sourceWorkspaceId: id, sourceDbPath: ask.sourceDbPath, sourceEnv: ask.sourceEnv, list });
    if (!Array.isArray(judged)) return judged as Result;
    if (judged.length > 0) return err('permission_denied', wholeCopyRefusalDetail(id, judged, { clause: ask.clause, source: ask.sourceEnv }));
  }
  return undefined;
}

/** The list of every carried book, read in one read-only open of the source ledger; unreadable: every list filled. */
function carriedLists(sourceDbPath: string, carried: readonly string[]): Map<string, readonly string[]> {
  const out = new Map<string, readonly string[]>();
  let db: Database.Database | undefined;
  try {
    db = new Database(sourceDbPath, { readonly: true, fileMustExist: true });
    for (const id of carried) out.set(id, wholeCopyList(db, id));
  } catch {
    for (const id of carried) out.set(id, WHOLE_COPY_RIGHTS);
  } finally {
    db?.close();
  }
  return out;
}

/**
 * Clause 5 (critic V2): the authority this copier loads books on. The api layer's judge, required by type on
 * `LandscapeDeps`; an untyped direct engine call (a test) that leaves it out acts as the person who holds the file.
 */
function landscapeAuthority(deps: LandscapeDeps, clause: CopyClause, source: Pick<Environment, 'name' | 'db_path'>): CopyAuthority {
  const judge = (deps as { copyJudge?: LandscapeDeps['copyJudge'] }).copyJudge ?? (() => null);
  // Re-cut 4.1 step 2: the judge is told where the book lives, so it resolves the root and never reads the session.
  return { kind: 'clause5', clause, judge: (ask) => judge({ ...ask, sourceDbPath: source.db_path, sourceEnv: source.name }) };
}

/**
 * Re-cut 4.1 step 1: the books a copy of `scope` carries, read from the source ledger, or null when it cannot be read
 * (a missing file, an unreadable one). The mandate shortcut opens the ledger too, so an unreadable source refuses
 * whatever the scope; a mandate id the ledger does not hold is still carried and judged (its root refuses).
 */
function carriedWorkspaceIds(sourceDbPath: string, scope: CopyScope): string[] | null {
  if (!ledgerFilePresent(sourceDbPath)) return null;
  let db: Database.Database | undefined;
  try {
    db = new Database(sourceDbPath, { readonly: true, fileMustExist: true });
    const all = (db.prepare('SELECT id FROM "workspace" ORDER BY id').all() as { id: string }[]).map((r) => r.id);
    return scope.kind === 'mandate' ? [scope.workspaceId] : all;
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

/** One hop's ledger answer: whether the book is there, or the ledger cannot be read. */
function bookInLedger(dbPath: string, workspaceId: string): boolean | 'unreadable' {
  if (!ledgerFilePresent(dbPath)) return 'unreadable';
  let db: Database.Database | undefined;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    return db.prepare('SELECT 1 FROM "workspace" WHERE id = ?').get(workspaceId) !== undefined;
  } catch {
    return 'unreadable';
  } finally {
    db?.close();
  }
}

/**
 * A root that could not be resolved. `undecided`: it cannot be told which registered environment the ledger belongs to (one
 * could not be looked at, or two on this file disagree), as opposed to a recorded chain that is known to be broken. It then
 * carries the ledgers that could hold the root, so a rights rule can ask whether anything is listed in one of them.
 */
export interface BrokenRoot {
  readonly broken: string;
  readonly undecided?: readonly string[];
}

/**
 * Every ledger here that could hold a book's root: of an environment that is no copy, or that another one was copied from.
 * One that was never filled holds nothing and is left out; `main`'s always counts, so a missing one is not read as empty.
 */
function possibleRoots(file: LandscapeControlFile): string[] {
  const envs = Object.values(file.environments);
  const sources = new Set(envs.map((e) => e.source_env));
  return envs
    .filter((e) => (e.source_env === null || sources.has(e.name)) && (e.guard_tier === 'protected' || !ledgerAbsent(e.db_path)))
    .map((e) => e.db_path);
}

/** The source ids whose recorded copy in `env` is this book. */
const sourcesOf = (env: Environment, workspaceId: string): string[] =>
  Object.entries(env.copy_provenance ?? {}).filter(([, target]) => target === workspaceId).map(([source]) => source);

/**
 * WHICH REGISTERED ENVIRONMENT SPEAKS for a book in the ledger at `dbPath`, asked of ALL environments on that file: two
 * records can share one file on a disk that folds letter case (`Develop` beside the tier `develop`, before the create check
 * knew). In this order:
 *
 *   1. the one whose `copy_provenance` holds this book: a recorded copy is positive evidence, whatever else is there;
 *   2. else a copy environment (`source_env`), once EVERY copy environment on the file has a map that describes this ledger,
 *      so that "not in the map" does mean "made here" (re-cut 10.3);
 *   3. else any of them: no record says the book is a copy, so it is its own root.
 *
 * It refuses only a real ambiguity: two records that name different sources for the same book. Refusing every shared file
 * would take a restore that main allows from exactly the installs that cannot separate the two themselves.
 *
 * A copy environment whose ledger cannot be looked at refuses only where it could change the answer: its map names this
 * book; or nothing else decides, and either no readable record has this file or it has no map to go by. `named` is the
 * environment the control file itself led to: when that one is no copy, an unreadable copy elsewhere says nothing about it.
 *
 * For the person who HOLDS THE FILE (`holder`, `isFileHolder`) only the first counts: a map that names this book. A folder
 * that may not be opened is no evidence that the open file, whose real path is known, lies in it, and the tier `test` is a
 * copy environment without a map on every install (D278: critic r2, F1). Everybody else is refused while it is undecided.
 */
function recordFor(file: LandscapeControlFile, dbPath: string, workspaceId: string, named: string | undefined, holder: boolean): { readonly record: Environment | undefined } | BrokenRoot {
  const { same, unknown } = environmentsOnLedger(file.environments, dbPath);
  const isCopy = (e: Environment): boolean => e.source_env !== null;
  const holds = (e: Environment): boolean => isCopy(e) && sourcesOf(e, workspaceId).length > 0;
  const holders = same.filter(holds);
  const decided = holders.length > 0 || (named !== undefined && file.environments[named]?.source_env === null);
  const hidden = unknown.find((e) => isCopy(e) && (holds(e) || (!holder && !decided && (same.length === 0 || (e.copy_provenance ?? null) === null))));
  if (hidden !== undefined) return { broken: `ledger_unreadable:${hidden.name}`, undecided: possibleRoots(file) };
  if (holders.length > 0) {
    const origins = new Set(holders.map((e) => JSON.stringify([e.source_env, sourcesOf(e, workspaceId).sort()])));
    if (origins.size > 1) return { broken: `ambiguous_environment:${holders.map((e) => e.name).sort().join(',')}`, undecided: possibleRoots(file) };
    return { record: holders[0] };
  }
  const copies = same.filter(isCopy);
  for (const env of copies) {
    const map = env.copy_provenance;
    if (map === undefined || map === null) return { broken: `no_copy_provenance:${env.name}` };
    // Every recorded target must be in the ledger. A map whose targets are gone (re-keyed or rebuilt since) cannot prove
    // that a book is not a copy: refuse.
    for (const target of Object.values(map)) {
      const there = bookInLedger(dbPath, target);
      if (there === 'unreadable') return { broken: `ledger_unreadable:${env.name}` };
      if (!there) return { broken: `provenance_targets_absent:${env.name}` };
    }
  }
  return { record: copies[0] ?? same[0] };
}

/**
 * Re-cut 4.1 step 3: the ROOT of a book in the ledger at `dbPath`, by the provenance the host recorded in the control
 * file (`source_env`, `copy_provenance`), never by session input. Walk: take the record that speaks for the book in this
 * file (`recordFor`), find the source id whose recorded copy it is, step to `source_env`, prove the source is in that
 * ledger, repeat until an environment with no source. A book no map lists was made inside that environment and is its own
 * root (re-cut 10.3), and so is a book in a ledger no environment is registered for. Refuses (`broken`) a missing
 * environment, a copy environment with no map (made before `copy_provenance`, 07.09.2026: `env_reset` records it), a
 * stale entry (a mandate re-source keeps old entries, re-cut 10.2), an ambiguous map, a cycle, an unreadable ledger.
 * `holder`: the caller holds the ledger files; the strict answer is the default (`recordFor`).
 */
export function resolveRootInLedger(file: LandscapeControlFile, dbPath: string, workspaceId: string, envName?: string, holder = false): CopyRoot | BrokenRoot {
  const seen = new Set<string>();
  let at: { readonly dbPath: string; readonly name?: string | undefined } = { dbPath, name: envName };
  let id = workspaceId;
  for (;;) {
    const found = recordFor(file, at.dbPath, id, at.name, holder);
    if ('broken' in found) return found;
    const env = found.record;
    if (env === undefined || env.source_env === null) return { dbPath: at.dbPath, workspaceId: id, env: at.name ?? env?.name };
    if (seen.has(env.name)) return { broken: 'provenance_cycle' };
    seen.add(env.name);
    const sources = sourcesOf(env, id);
    if (sources.length === 0) return { dbPath: at.dbPath, workspaceId: id, env: at.name ?? env.name };
    if (sources.length > 1) return { broken: `ambiguous_provenance:${env.name}` };
    const parent = file.environments[env.source_env];
    if (parent === undefined) return { broken: `source_environment_missing:${env.source_env}` };
    const present = bookInLedger(parent.db_path, sources[0]!);
    if (present === 'unreadable') return { broken: `ledger_unreadable:${parent.name}` };
    if (!present) return { broken: `stale_provenance:${env.name}` };
    at = { dbPath: parent.db_path, name: parent.name };
    id = sources[0]!;
  }
}

/** The root of a book in environment `envName` (`resolveRootInLedger` from that environment's ledger). */
export function resolveRootBook(file: LandscapeControlFile, envName: string, workspaceId: string, holder = false): CopyRoot | BrokenRoot {
  const env = file.environments[envName];
  return env === undefined ? { broken: `environment_missing:${envName}` } : resolveRootInLedger(file, env.db_path, workspaceId, envName, holder);
}

/** Re-cut 4.1: the root of a carried book, reading the control file read-only (a copy never reaches here without one). */
export function resolveCopiedBookRoot(deps: LandscapeDeps, envName: string, workspaceId: string, holder = false): CopyRoot | BrokenRoot {
  let file: LandscapeControlFile;
  try {
    file = readOrBootstrap(deps);
  } catch (e) {
    return { broken: `control_file_unreadable:${e instanceof Error ? e.message : String(e)}` };
  }
  return resolveRootBook(file, envName, workspaceId, holder);
}

/**
 * Re-cut 4.2: where a bundle's book has its root on this install, for the restore's step 0, when the ledger the session has
 * OPEN does not hold it (the caller asked its own store: that is the file actually open, not the path a new session would
 * open). Asks the other ledgers of this install: `ledgers` first (the book this computer opens next, which may have been
 * adopted since the session started), then every registered environment's by name; the one that holds the book starts the walk.
 * `undefined` when no ledger here holds it (an import); `broken` when the walk breaks or a ledger that might hold it
 * cannot be read (fail closed). A ledger that does not exist holds no book: absent, not unreadable.
 */
export function locateBookRoot(file: LandscapeControlFile | null, ledgers: readonly string[], workspaceId: string, holder = false): CopyRoot | BrokenRoot | undefined {
  const envs = Object.values(file?.environments ?? {}).sort((a, b) => a.name.localeCompare(b.name));
  const places: { dbPath: string; name?: string }[] = [...ledgers.map((dbPath) => ({ dbPath })), ...envs.map((e) => ({ dbPath: e.db_path, name: e.name }))];
  let unreadable: string | undefined;
  for (const { dbPath, name } of places) {
    if (ledgerAbsent(dbPath)) continue;
    const present = bookInLedger(dbPath, workspaceId);
    if (present === 'unreadable') unreadable ??= name ?? 'configured';
    else if (present) return file === null ? { dbPath, workspaceId } : resolveRootInLedger(file, dbPath, workspaceId, name, holder);
  }
  return unreadable !== undefined ? { broken: `ledger_unreadable:${unreadable}` } : undefined;
}

/**
 * Clause 5 (Verwaltung rebuild, security review 18.12.2026): EVERY workspace a copy request would carry, enumerated
 * from the SOURCE environment's own ledger (the control file names it; a `mandate:<id>` scope carries that one book),
 * never from the caller's session. The api layer judges each one, so a book the judge never saw cannot ride along in
 * an instance copy. Null when the request names no known source or scope (the copy itself answers that error).
 */
export function copySourceWorkspaceIds(deps: LandscapeDeps, input: { source?: unknown; scope?: unknown }): string[] | null {
  const sourceName = typeof input.source === 'string' ? input.source : '';
  if (sourceName.length === 0) return null;
  const scope = parseScope(input.scope);
  if ('error' in scope) return null;
  let file: LandscapeControlFile;
  try {
    file = readOrBootstrap(deps);
  } catch {
    return null;
  }
  const srcEnv = file.environments[sourceName];
  if (srcEnv === undefined) return null;
  return sourceWorkspaceIds(srcEnv.db_path, scope);
}

/** The SOURCE workspaces a copy of `scope` moves, read from the source ledger (empty when it cannot be read). */
function sourceWorkspaceIds(sourceDbPath: string, scope: CopyScope): string[] {
  if (scope.kind === 'mandate') return [scope.workspaceId];
  if (!ledgerFilePresent(sourceDbPath)) return [];
  let db: Database.Database | undefined;
  try {
    db = new Database(sourceDbPath, { readonly: true });
    return (db.prepare('SELECT id FROM "workspace" ORDER BY id').all() as { id: string }[]).map((r) => r.id);
  } catch {
    return [];
  } finally {
    db?.close();
  }
}

/**
 * D253 rebuild (D259): HOW THIS COPY MASKS. The copied books' own `copies.*` settings, read from the SOURCE ledger
 * (the most protective value wins across books), and the request's per-copy overrides with their reason. A GOVERNED
 * SEAT never overrides (`masking_override_needs_person`) and always gets the more protective of the default and the
 * book's setting per field (paper critic M6), so neither an override nor a loosened setting is the way round the
 * human-only rule. Null for a raw copy (nothing is masked). Read only; called before the plan (P8).
 */
export function resolveCopyMasking(
  deps: LandscapeDeps,
  ask: { level: Sanitization; sourceDbPath: string; scope: CopyScope; input: Record<string, unknown> },
): ResolvedMaskPolicy | null | Result {
  if (ask.level === 'raw') return null;
  if (deps.governedSeat === true && namesMaskingOverride(ask.input)) {
    return err('masking_override_needs_person', {
      reason: 'how a copy masks is a person\'s setting (copies.*), so only a person may override it for one copy',
    });
  }
  let db: Database.Database | undefined;
  try {
    db = new Database(ask.sourceDbPath, { readonly: true });
    const resolved = resolveCopyMaskPolicy(db, sourceWorkspaceIds(ask.sourceDbPath, ask.scope), ask.input);
    if ('error' in resolved) return err('invalid_input', resolved.detail);
    return deps.governedSeat === true ? forGovernedSeat(resolved) : resolved;
  } catch {
    // An unreadable source: the most protective policy (fails closed), no override honoured.
    return {
      policy: { maskScope: 'all_text', storedFiles: 'drop', pseudonymKey: 'row', ahvNumbers: 'blank' },
      sources: { maskScope: 'setting', storedFiles: 'setting', pseudonymKey: 'setting', ahvNumbers: 'setting' },
      settings: { maskScope: 'all_text', storedFiles: 'drop', pseudonymKey: 'row', ahvNumbers: 'blank' },
      overridden: [],
      reason: null,
    };
  } finally {
    db?.close();
  }
}

function isResult(x: unknown): x is Result {
  return x !== null && typeof x === 'object' && 'ok' in (x as Record<string, unknown>);
}

/** The secrets action string for a plan / result: neutralized (the floor) or owner-retained. */
function secretsAction(retain: boolean): 'neutralized' | 'retained_owner_override' {
  return retain ? 'retained_owner_override' : 'neutralized';
}

/** Guard the target of a copy: never `main` or a ledger in use (`ledgerActRefusal`), and down-only by tier rank. */
function guardCopyTarget(deps: LandscapeDeps, file: LandscapeControlFile, srcEnv: Environment, tgtEnv: Environment): Result | undefined {
  const inUse = ledgerActRefusal(deps, file.environments, tgtEnv, 'main is protected against copy INTO (the landscape law)');
  return inUse ?? guardCopyDown(srcEnv, tgtEnv);
}

/** Data flows down only, by tier rank. All a NEW target needs: `newDataRootRefusal` judged its place. */
function guardCopyDown(srcEnv: Environment, tgtEnv: Environment): Result | undefined {
  if (!canCopyDown(srcEnv.tier_rank, tgtEnv.tier_rank)) {
    return err('copy_not_down', {
      source: srcEnv.name,
      target: tgtEnv.name,
      sourceRank: srcEnv.tier_rank,
      targetRank: tgtEnv.tier_rank,
      reason: 'data flows down only: the source rank must be strictly above the target`s',
    });
  }
  return undefined;
}

/** The source must exist on disk and not be newer than this build (finding #6). */
function guardSource(srcEnv: Environment): Result | undefined {
  if (!ledgerFilePresent(srcEnv.db_path)) {
    return err('source_data_missing', { source: srcEnv.name, dbPath: srcEnv.db_path });
  }
  let gen: number;
  try {
    gen = rawSchemaGeneration(srcEnv.db_path);
    // Re-cut 4.1 step 1: a file SQLite opens lazily but cannot read is unreadable, not an unexpected error.
    if (carriedWorkspaceIds(srcEnv.db_path, { kind: 'instance' }) === null) throw new Error('the workspace table cannot be read');
  } catch (e) {
    return err('copy_source_unreadable', { source: srcEnv.name, path: srcEnv.db_path, reason: e instanceof Error ? e.message : String(e) });
  }
  if (gen > SCHEMA_GENERATION) {
    return err('source_schema_newer', {
      source: srcEnv.name,
      sourceGeneration: gen,
      targetGeneration: SCHEMA_GENERATION,
      reason: 'the source was written by a newer code channel than the target; refuse rather than reinterpret',
    });
  }
  return undefined;
}

// --- env_copy ----------------------------------------------------------------------------------

export function envCopy(deps: LandscapeDeps, input: CopyInput): Result {
  const sourceName = typeof input.source === 'string' ? input.source : '';
  const targetName = typeof input.target === 'string' ? input.target : '';
  if (sourceName.length === 0) return err('invalid_input', { field: 'source' });
  if (targetName.length === 0) return err('invalid_input', { field: 'target' });
  if (sourceName === targetName) return err('invalid_input', { field: 'target', reason: 'source and target must differ' });

  const scope = parseScope(input.scope);
  if ('error' in scope) return err('invalid_input', { field: scope.error });
  const sanitize = resolveSanitize(input.sanitize);
  if (sanitize === undefined) return err('invalid_input', { field: 'sanitize', allowed: SANITIZE_LEVELS });
  const retainSecrets = input.retainSecrets === true;
  const scaleFactor = typeof input.scaleFactor === 'number' ? input.scaleFactor : undefined;

  let file: LandscapeControlFile;
  try {
    file = readOrBootstrap(deps);
  } catch (e) {
    return integrityError(e);
  }

  const srcEnv = file.environments[sourceName];
  if (srcEnv === undefined) return err('environment_not_found', { name: sourceName, role: 'source' });
  const tgtEnv = file.environments[targetName];
  if (tgtEnv === undefined) return err('environment_not_found', { name: targetName, role: 'target' });

  const targetGuard = guardCopyTarget(deps, file, srcEnv, tgtEnv);
  if (targetGuard !== undefined) return targetGuard;
  const srcGuard = guardSource(srcEnv);
  if (srcGuard !== undefined) return srcGuard;

  // A mandate copy MERGES into the target's existing ledger. When a target that was populated before
  // has lost its ledger file, building "fresh" would silently produce a target holding this one
  // mandate and none of the others it held: fail loud and point at the rebuild instead. (An instance
  // copy replaces the whole target, so it is itself the rebuild and needs no such guard.)
  if (scope.kind === 'mandate' && tgtEnv.last_refresh_at !== null && !ledgerFilePresent(tgtEnv.db_path)) {
    return err('target_data_missing', {
      target: targetName,
      dbPath: tgtEnv.db_path,
      hint: 'the target ledger is missing or empty (0 bytes): rebuild it with env_reset or an instance copy, then copy the mandate',
    });
  }

  // finding #11: a copy INTO the active env requires switching away first. force does not help: the
  // serving face holds the active ledger open, so the swap's quiesce answers target_in_use (R1-L3).
  if (targetName === file.active && input.force !== true) {
    return err('environment_active', {
      name: targetName,
      hint: 'switch away first: the serving process holds the active environment open, so a swap into it is always refused',
    });
  }

  // D258: the copy-level gate, before the plan so an unconfirmed call shows the refusal too.
  const levelRefusal = copyLevelRefusal(deps, { clause: 'env_copy', level: sanitize, retainSecrets, sourceDbPath: srcEnv.db_path, sourceEnv: srcEnv.name, scope });
  if (levelRefusal !== undefined) return levelRefusal;
  // D253 (D259): how the copy masks, also before the plan.
  const masking = resolveCopyMasking(deps, { level: sanitize, sourceDbPath: srcEnv.db_path, scope, input: input as Record<string, unknown> });
  if (isResult(masking)) return masking;
  const maskingDetail = masking === null ? undefined : maskingAuditDetail(masking);

  const affected = scope.kind === 'mandate' ? 1 : countWorkspaces(srcEnv.db_path);

  // P8: an unconfirmed call returns the exact plan and changes nothing.
  if (input.confirmed !== true) {
    return ok({
      staged: true,
      plan: {
        source: sourceName,
        target: targetName,
        scope: scope.kind === 'mandate' ? `mandate:${scope.workspaceId}` : 'instance',
        sanitize,
        workspacesAffected: affected,
        secrets: secretsAction(retainSecrets),
        ...(maskingDetail ?? {}),
      },
    });
  }

  const priorProvenance = tgtEnv.copy_provenance ?? {};
  const copied = runCopy(deps, srcEnv, tgtEnv, { clause: 'env_copy', scope, sanitize, retainSecrets, scaleFactor, priorProvenance, policy: masking?.policy });
  if (!copied.ok) return copied;
  const run = (copied as unknown as { run: CopyRunResult }).run;

  // Record the refresh: the target becomes a copy-policy env sourced from `source` under `sanitize`.
  // A mandate copy MERGES the refreshed mandate`s provenance over the prior map (other mandates keep
  // their recorded target ids); an instance copy rebuilt the whole target, so its map fully REPLACES.
  const now = deps.now();
  const copyProvenance = scope.kind === 'mandate' ? { ...priorProvenance, ...run.provenance } : { ...run.provenance };
  const updated: Environment = {
    ...tgtEnv,
    data_policy: 'copy',
    source_env: sourceName,
    sanitization: sanitize,
    last_refresh_at: now,
    seed: null,
    copy_provenance: copyProvenance,
  };
  try {
    writeLandscape(
      deps.supportDir,
      { version: 1, environments: { ...file.environments, [targetName]: updated }, active: file.active },
      { at: now, actor: deps.actor, action: 'env_copy', target: targetName, outcome: 'copied', ...(maskingDetail !== undefined ? { detail: maskingDetail } : {}) },
      file.audit_head,
    );
  } catch (e) {
    return integrityError(e);
  }

  return ok({
    copied: true,
    source: sourceName,
    target: targetName,
    // Only when this copy upgraded an older target: where the copy of that book was saved first.
    ...(run.targetCopyBeforeUpgrade !== null ? { targetCopyBeforeUpgrade: run.targetCopyBeforeUpgrade } : {}),
    scope: scope.kind === 'mandate' ? `mandate:${scope.workspaceId}` : 'instance',
    sanitize,
    secrets: secretsAction(retainSecrets),
    phases: phases('verify'),
    // Lohn L2 (R-L28, R-L33): only when a raw copy by a seat with both rights staged a shadow payroll file.
    ...(run.shadowCarried !== undefined ? { shadowCarried: run.shadowCarried } : {}),
    ...(run.warnings !== undefined ? { warnings: run.warnings } : {}),
    summary: {
      workspacesCopied: run.workspacesCopied,
      piiCellsMasked: run.sanitize.piiCellsMasked,
      ibansReplaced: run.sanitize.ibansReplaced,
      freeTextRedacted: run.sanitize.freeTextRedacted,
      amountsScaled: run.sanitize.amountsScaled,
      ...(run.sanitize.maskScope !== undefined
        ? { maskScope: run.sanitize.maskScope, filesDropped: run.sanitize.filesDropped, auditChainsResealed: run.sanitize.auditChainsResealed, shapeMismatches: run.sanitize.shapeMismatches }
        : {}),
      ...(maskingDetail ?? {}),
      secretColumnsProcessed: run.secrets.columnsProcessed,
      secretRowsNeutralized: run.secrets.rowsNeutralized,
      secretsPerColumn: run.secrets.perColumn,
      publishWorkspacesReset: run.publishReset.workspacesReset,
      publishEpochsReminted: run.publishReset.epochsReminted,
      portalLinksAwaitingHandover: run.portalLinksAwaitingHandover,
    },
  });
}

// --- env_create policy=copy --------------------------------------------------------------------

export function envCreateCopy(deps: LandscapeDeps, input: CreateCopyInput): Result {
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (name.length === 0) return err('invalid_input', { field: 'name' });
  if (/[\\/]/.test(name) || name === '.' || name === '..') return err('invalid_input', { field: 'name' });

  const sourceName = typeof input.source === 'string' ? input.source : '';
  if (sourceName.length === 0) return err('invalid_input', { field: 'source', reason: 'policy=copy requires a source' });
  if (sourceName === name) return err('invalid_input', { field: 'source', reason: 'source and target must differ' });

  const scope = parseScope(input.scope);
  if ('error' in scope) return err('invalid_input', { field: scope.error });
  const sanitize = resolveSanitize(input.sanitize);
  if (sanitize === undefined) return err('invalid_input', { field: 'sanitize', allowed: SANITIZE_LEVELS });
  // SECURITY: the owner-only secret-RETAINING override lives ONLY on env_copy, which carries the
  // landscape.retain_secrets A24 sub-gate. env_create policy=copy is gated on landscape.manage (not
  // owner-only), so it must NEVER honour retainSecrets: that would let a non-owner with landscape.manage
  // mint a secret-retaining clone through the create door. Requesting it here is refused outright; the
  // owner path is `env_create` (neutralized) then `env_copy retainSecrets=true`.
  if (input.retainSecrets === true) {
    return err('retain_secrets_not_allowed_on_create', {
      reason: 'the secret-retaining override is owner-only and lives on env_copy; create then copy with retainSecrets',
    });
  }
  const retainSecrets = false;
  const scaleFactor = typeof input.scaleFactor === 'number' ? input.scaleFactor : undefined;

  let file: LandscapeControlFile;
  try {
    file = readOrBootstrap(deps);
  } catch (e) {
    return integrityError(e);
  }
  if (name in file.environments) return err('environment_exists', { name });

  const srcEnv = file.environments[sourceName];
  if (srcEnv === undefined) return err('environment_not_found', { name: sourceName, role: 'source' });

  const tierRank = resolveTierRank(name, input.tierRank);
  if (tierRank === undefined) return err('invalid_input', { field: 'tierRank' });

  const dbPath =
    typeof input.dbPath === 'string' && input.dbPath.trim().length > 0
      ? input.dbPath.trim()
      : join(deps.environmentsRoot, name, 'till.db');

  const taken = newDataRootRefusal(deps, file.environments, name, dbPath);
  if (taken !== undefined) return taken;

  // PATH CONFINEMENT (M01 security review F1, D59 critic): the copy path is confined too. Without this,
  // `env_create policy:'copy' dbPath:<anywhere>` wrote a sanitised copy of `main` onto any host path the
  // process could reach (the critic's F1 bypass). Same fence as the synthetic/live path in `envCreate`.
  const confined = confineDataRoot(dbPath, deps.environmentsRoot);
  if ('rejected' in confined) return confined.rejected;
  const resolvedDb = confined.resolvedDb;

  const codeChannel = typeof input.codeChannel === 'string' && input.codeChannel.length > 0 ? input.codeChannel : name;
  const runtimeTarget = input.runtimeTarget === 'served' ? 'served' : 'local';

  // Compose the target env record (not yet persisted) so the down-only + source guards can run.
  const now = deps.now();
  const tgtEnv: Environment = {
    name,
    code_channel: codeChannel,
    db_path: resolvedDb,
    support_dir: join(deps.environmentsRoot, name, 'support'),
    backup_dir: join(deps.environmentsRoot, name, 'backups'),
    data_policy: 'copy',
    source_env: sourceName,
    sanitization: sanitize,
    guard_tier: 'open',
    runtime_target: runtimeTarget,
    tier_rank: tierRank,
    created_at: now,
    last_refresh_at: null,
    seed: null,
  };

  const targetGuard = guardCopyDown(srcEnv, tgtEnv);
  if (targetGuard !== undefined) return targetGuard;
  const srcGuard = guardSource(srcEnv);
  if (srcGuard !== undefined) return srcGuard;
  // D258: the copy-level gate, before the plan and before the new data root is written.
  const levelRefusal = copyLevelRefusal(deps, { clause: 'env_create_copy', level: sanitize, retainSecrets, sourceDbPath: srcEnv.db_path, sourceEnv: srcEnv.name, scope });
  if (levelRefusal !== undefined) return levelRefusal;
  // D253 (D259): how the copy masks, also before the plan.
  const masking = resolveCopyMasking(deps, { level: sanitize, sourceDbPath: srcEnv.db_path, scope, input: input as Record<string, unknown> });
  if (isResult(masking)) return masking;
  const maskingDetail = masking === null ? undefined : maskingAuditDetail(masking);

  const affected = scope.kind === 'mandate' ? 1 : countWorkspaces(srcEnv.db_path);

  if (input.confirmed !== true) {
    return ok({
      staged: true,
      plan: {
        name,
        policy: 'copy',
        source: sourceName,
        scope: scope.kind === 'mandate' ? `mandate:${scope.workspaceId}` : 'instance',
        sanitize,
        dbPath,
        tierRank,
        runtimeTarget,
        workspacesAffected: affected,
        secrets: secretsAction(retainSecrets),
        ...(maskingDetail ?? {}),
      },
    });
  }

  const copied = runCopy(deps, srcEnv, tgtEnv, { clause: 'env_create_copy', scope, sanitize, retainSecrets, scaleFactor, priorProvenance: {}, policy: masking?.policy });
  if (!copied.ok) return copied;
  const run = (copied as unknown as { run: CopyRunResult }).run;

  // A fresh env has no prior copy: record this run`s provenance (SOURCE ws id -> TARGET ws id) so a
  // later mandate refresh into it dedups by id, not by the maskable name.
  const created: Environment = { ...tgtEnv, last_refresh_at: now, copy_provenance: { ...run.provenance } };
  try {
    writeLandscape(
      deps.supportDir,
      { version: 1, environments: { ...file.environments, [name]: created }, active: file.active },
      { at: now, actor: deps.actor, action: 'env_create', target: name, outcome: 'created', ...(maskingDetail !== undefined ? { detail: maskingDetail } : {}) },
      file.audit_head,
    );
  } catch (e) {
    // The data root exists but the record did not persist: remove the orphan so no unregistered root lingers.
    removeDbFiles(dbPath);
    return integrityError(e);
  }

  return ok({
    created: true,
    environment: { name, dataPolicy: 'copy', sourceEnv: sourceName, sanitization: sanitize, dbPath, tierRank, runtimeTarget },
    source: sourceName,
    sanitize,
    secrets: secretsAction(retainSecrets),
    phases: phases('verify'),
    // Lohn L2 (R-L28, R-L33): only when a raw copy by a seat with both rights staged a shadow payroll file.
    ...(run.shadowCarried !== undefined ? { shadowCarried: run.shadowCarried } : {}),
    ...(run.warnings !== undefined ? { warnings: run.warnings } : {}),
    summary: {
      workspacesCopied: run.workspacesCopied,
      piiCellsMasked: run.sanitize.piiCellsMasked,
      ibansReplaced: run.sanitize.ibansReplaced,
      freeTextRedacted: run.sanitize.freeTextRedacted,
      amountsScaled: run.sanitize.amountsScaled,
      secretColumnsProcessed: run.secrets.columnsProcessed,
      secretRowsNeutralized: run.secrets.rowsNeutralized,
      portalLinksAwaitingHandover: run.portalLinksAwaitingHandover,
    },
  });
}

// --- env_reset of a copy-policy env (re-copy from its recorded source) --------------------------

export function envResetCopy(deps: LandscapeDeps, input: ResetCopyInput): Result {
  const name = typeof input.name === 'string' ? input.name : '';
  if (name.length === 0) return err('invalid_input', { field: 'name' });

  let file: LandscapeControlFile;
  try {
    file = readOrBootstrap(deps);
  } catch (e) {
    return integrityError(e);
  }
  const env = file.environments[name];
  if (env === undefined) return err('environment_not_found', { name });
  if (env.data_policy !== 'copy') {
    return err('not_a_copy_environment', { name, dataPolicy: env.data_policy });
  }
  const inUse = ledgerActRefusal(deps, file.environments, env, 'main is protected against reset');
  if (inUse !== undefined) return inUse;
  if (name === file.active && input.force !== true) {
    return err('environment_active', { name, hint: 'switch away first' });
  }
  const sourceName = env.source_env;
  if (sourceName === null || sourceName === undefined || file.environments[sourceName] === undefined) {
    return err('copy_source_missing', { name, sourceEnv: sourceName ?? null });
  }
  const srcEnv = file.environments[sourceName];

  const sanitize: Sanitization = (env.sanitization as Sanitization | null) ?? 'raw';
  const scope: CopyScope = { kind: 'instance' };

  const targetGuard = guardCopyTarget(deps, file, srcEnv, env);
  if (targetGuard !== undefined) return targetGuard;
  const srcGuard = guardSource(srcEnv);
  if (srcGuard !== undefined) return srcGuard;
  // D258: a reset re-copies at the environment's STORED level (the bootstrap `test` tier stores
  // pseudonymize), so the same copy-level gate decides it, plan included.
  const levelRefusal = copyLevelRefusal(deps, { clause: 'env_reset', level: sanitize, retainSecrets: false, sourceDbPath: srcEnv.db_path, sourceEnv: srcEnv.name, scope });
  if (levelRefusal !== undefined) return levelRefusal;
  // D253 rebuild (D259, security review): a raw reset refreshes the real books into the environment, the owner's act
  // as a raw env_copy is (the A24 boundary cannot see the stored level, so the engine asks the caller's grant).
  if (sanitize === 'raw' && deps.ownerActs === false) {
    return err('permission_denied', { capability: 'landscape.retain_secrets', reason: 'a raw copy carries the real books verbatim, so the owner makes it' });
  }
  // D253 (D259): a reset masks by the source books' settings as they stand now (no per-copy override).
  const masking = resolveCopyMasking(deps, { level: sanitize, sourceDbPath: srcEnv.db_path, scope, input: {} });
  if (isResult(masking)) return masking;
  const maskingDetail = masking === null ? undefined : maskingAuditDetail(masking);

  if (input.confirmed !== true) {
    return ok({
      staged: true,
      plan: {
        name,
        dataPolicy: 'copy',
        source: sourceName,
        scope: 'instance',
        sanitize,
        secrets: secretsAction(false),
        willRebuild: true,
      },
    });
  }

  const copied = runCopy(deps, srcEnv, env, { clause: 'env_reset', scope, sanitize, retainSecrets: false, priorProvenance: env.copy_provenance ?? {}, policy: masking?.policy });
  if (!copied.ok) return copied;
  const run = (copied as unknown as { run: CopyRunResult }).run;

  // A reset is a whole-instance rebuild, so its provenance fully replaces the prior map.
  const now = deps.now();
  const updated: Environment = { ...env, last_refresh_at: now, copy_provenance: { ...run.provenance } };
  try {
    writeLandscape(
      deps.supportDir,
      { version: 1, environments: { ...file.environments, [name]: updated }, active: file.active },
      { at: now, actor: deps.actor, action: 'env_reset', target: name, outcome: 'reset', ...(maskingDetail !== undefined ? { detail: maskingDetail } : {}) },
      file.audit_head,
    );
  } catch (e) {
    return integrityError(e);
  }

  return ok({
    name,
    reset: true,
    source: sourceName,
    sanitize,
    phases: phases('verify'),
    // Lohn L2 (R-L28, R-L33): only when a raw copy by a seat with both rights staged a shadow payroll file.
    ...(run.shadowCarried !== undefined ? { shadowCarried: run.shadowCarried } : {}),
    ...(run.warnings !== undefined ? { warnings: run.warnings } : {}),
    summary: {
      workspacesCopied: run.workspacesCopied,
      secretRowsNeutralized: run.secrets.rowsNeutralized,
      portalLinksAwaitingHandover: run.portalLinksAwaitingHandover,
    },
  });
}

// --- helpers -----------------------------------------------------------------------------------

/** Count the workspaces in a source db FILE (read-only), for the plan`s `workspacesAffected`. */
function countWorkspaces(dbPath: string): number {
  if (!ledgerFilePresent(dbPath)) return 0;
  const db = new Database(dbPath, { readonly: true });
  try {
    const row = db.prepare('SELECT COUNT(*) AS n FROM "workspace"').get() as { n: number };
    return row.n;
  } catch {
    return 0;
  } finally {
    db.close();
  }
}
