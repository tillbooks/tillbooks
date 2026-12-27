/**
 * G04 data freedom, the portability engine (P1, pure verbs over the store).
 *
 * Six verbs round-trip a WHOLE workspace to and from local, documented artifacts:
 *   - `exportWorkspace`  -> a `.tillexport` bundle (jsonl_bundle): one `<table>.jsonl` per table plus
 *     a `manifest.json` and `FORMAT.md`, a human-readable copy that is NOT a restore source.
 *   - `createBackup`     -> a `.tillbackup` bundle (sqlite_snapshot): a tenant-scoped `data.sqlite`
 *     any SQLite client can open, the byte-perfect artifact `restoreBackup` consumes.
 *   - `listBackups`      -> the `backups` history read model (§H-TENANT).
 *   - `verifyBackup`     -> checksums + schema-version + a balance sanity-check, writing nothing.
 *   - `restoreBackup`    -> composes A00 `createWorkspace` into a BRAND-NEW workspace, re-mints every
 *     surrogate id, re-chains the audit log under the new identity, and re-verifies balance +
 *     referential integrity BEFORE commit; any failure rolls the whole thing back.
 *   - `deleteBackup`     -> removes a local artifact and its registry row (housekeeping only).
 *
 * THREE THINGS ARE LOAD-BEARING and each was a real trap (spec §0a):
 *
 * 1. A `.tillbackup` is a tenant-SCOPED SQLite file built by copying ONE workspace's rows into a
 *    fresh file, never a `VACUUM INTO` of the live multi-tenant database (which would copy every other
 *    tenant's books and break §H-TENANT).
 *
 * 2. Restore RE-MINTS every surrogate id through one consistent map. Preserving literal ids cannot be
 *    collision-free (a restore into a store that still holds the source, or a second restore of one
 *    backup, collides on a global primary key). Money, timestamps and plain text are copied verbatim;
 *    EVERY value that names a re-minted row follows it through ONE chokepoint (`./idRemap.ts`, spec
 *    §0c), whatever the column is called and whether the id is the whole value or sits inside JSON.
 *    The audit chain is VERIFIED at the source and only then re-hashed under the new workspace id (it
 *    is a hash input), reusing `auditHashRow`; a chain that did not verify is carried broken.
 *
 * 3. The invariant gate runs BEFORE commit and any failure THROWS. Returning `{ok:false}` inside a
 *    `store.tx(...)` would COMMIT the partial write (the tx-commit-on-err trap). So the pre-commit
 *    `foreign_key_check` and per-entry balance re-check throw, and the throw is translated to an `err`
 *    Result OUTSIDE the transaction.
 */

import { waitingAfterPause } from '../purchase/billSeries.js';
import { registerAccessGate, withBothGates } from '../access/accessGate.js';
import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { accessSync, constants, copyFileSync, lstatSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

import type { SqliteStore } from '../store/sqlite-store.js';
import { applyDurableSync, fsyncDirectory, fsyncTree, makeDirectoryDurably } from '../store/sqlite-store.js';
import type { Clock } from '../clock.js';
import type { IdGen } from '../ids.js';
import { SCHEMA_GENERATION } from '../store/schema.js';
import {
  copySchemaDdl,
  fingerprintMatches,
  isEmptyGap,
  schemaFingerprint,
  schemaShapeOf,
  shapeGap,
  tillTables,
} from '../store/schemaShape.js';
import type { SchemaShape } from '../store/schemaShape.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { createWorkspace } from '../setup/workspace.js';
import { makeBookScratch, makeUnfinished } from './bookScratch.js';
import { restoreNames } from './restoreName.js';
import {
  agentRestoreGrant,
  agentRestoreSeatOf,
  applyAccessChange,
  isDeclaredEmbedder,
  isFileHolder,
  judgeCopyInRootLedger,
  type AgentRestoreGrant,
  type AgentRestoreSeat,
  type CopyRoot,
} from '../access/accessWrite.js';
import { capabilityFor, isGovernedSeat, isProvisioned } from '../access/capability.js';
import { CAPABILITY_IDS } from '../access/capabilities.js';
import { actionBlockRefusal } from '../access/accessRules.js';
import { requiredCapabilitiesFor } from '../access/actionCapabilities.js';
import { WHOLE_COPY_RIGHTS, missingWholeCopyRights, wholeCopyList, wholeCopyRefusalDetail } from '../access/wholeCopyList.js';
import { makeContext, type WorkspaceContext } from '../context.js';
import type { IdentitySource } from '../access/index.js';
import { AUTOMATION_SCHEDULER_SETTING } from '../automation/schedulerSwitch.js';
import { landComputerSetting } from '../settings/computerSettings.js';
import { isActivationInProgress } from '../banking/ebics/activationCheck.js';
import { landAgentPower, widerValues } from '../settings/agentPowerSettings.js';
import { settingDef, type SettingValue } from '../settings/registry.js';
import { ACCESS_STATE_TABLES, isAccessStateSetting, type AccessState } from '../access/accessState.js';
import { dayInZone } from '../time/day.js';
import { auditCanonicalRow, auditHashRow, appendAuditLog, makeAuditPort, AUDIT_GENESIS_PREV } from '../ledger/auditLog.js';
import { fiscalYearOf } from '../ledger/periods.js';
import { bookThisYear } from '../time/day.js';
import { resetPublishDial } from '../sync/publishReset.js';
import { TILL_VERSION } from './catalog.js';
import { IC_OUTBOX_TABLE, icItemCount } from '../intercompany/outbox.js';
import { IC_INBOX_LINK_TABLE } from '../intercompany/inboxLink.js';
import { RestoreIdMap, AmbiguousReferenceError, CROSS_WORKSPACE_REFERENCE_COLUMNS, columnKey } from './idRemap.js';
import { SCHEMA_NEWER_THAN_RUNTIME, bookGenerationOf, newerGenerationRefusal } from '../store/generation.js';
import { SHADOW_BUNDLE_NAME, shadowExists, shadowOrUnread, shadowRestore, shadowWasRestored, shadowSnapshot, shadowSnapshotFromFile, writeShadowSnapshot, type ShadowRestoreHandle, type ShadowSnapshot } from '../payroll/inhouse/shadowStore.js';
import { getSetting } from '../settings/settings.js';
import { planRestoreNumbers, RESTORE_NUMBERS_RULES, RESTORE_NUMBERS_SETTING, type MayList, type NumberSource, type RestoredNumbersRecord, type RestoreNumbersPlan, type RestoreNumbersRule } from './restoreNumbers.js';
import { checkPowerChoices, choicesInCopy, type RememberedChoices, type Wanted } from './restoredPowerChoices.js';
import { addableInBackup } from './restoredPowerAddable.js';
import { agentPowersToDecide, landAgentPowers, landSchedule, powersInBackup, RESTORE_AGENT_POWERS_RULES, RESTORE_AGENT_POWERS_SETTING, type RestoreAgentPowersRule } from './restoredPowers.js';
import { AGENT_COPY_SETTING, agentCopyRefused } from '../settlement/payerCopy.js';
import { approvalSurvivesRestore, planRowWithoutLink, stepRowWithoutTrial } from '../migration/trialReset.js';

/**
 * What a portability verb is handed. It carries the store and the same `clock`/`ids`/`actor` a
 * `WorkspaceContext` would, plus `backupDir`, the directory artifact bundles are written under
 * (injected so a test never writes into the developer's real `~/.till/`). The api layer builds this
 * from a ctx verb's context or a deps verb's raw deps (`src/api/data-actions.ts`).
 */
export interface PortDeps {
  store: SqliteStore;
  clock: Clock;
  ids: IdGen;
  actor: string;
  backupDir: string;
  /** INTERNAL, the scheduler only: the day this backup is made for (`backups.due_on`). Never read from an input. */
  backupDueOn?: string | undefined;
  /**
   * M01/D111 (security review F2): HOW this request's identity was established (`served_subject` in
   * served mode, absent or `local_client` locally). `restoreBackup` composes `createWorkspace`, and
   * the D111 gate there DENIES a served stranger and SEATS a served member. Before this field was
   * threaded, `loadIntoNewWorkspace` built a `createWorkspace` deps object that DROPPED it, so a served
   * stranger minted an orphan copy of another mandate's books (the exact spam/cross-tenant door D111
   * closed for `create_workspace`). Absent on every local caller, so the single-machine flow is
   * unchanged.
   */
  identitySource?: IdentitySource | undefined;
  /**
   * INTERNAL, env_copy only (`landscape/copy.ts`), never read from MCP or REST input (the api layer
   * builds `PortDeps` field by field, `src/api/data-actions.ts`). A restore CLEARS
   * `migration_plan.testmandant_workspace_id` (the plan's Testmandant, a sibling workspace the copy
   * does not own: `RESTORE_ROW_TRANSFORMS`). An instance copy restores the sibling too and re-points
   * the link at it afterwards (`remapCopiedWorkspaceIds`), so it keeps the link through the restore
   * and sweeps whatever it could not re-point itself.
   */
  keepSiblingTestmandantLinks?: boolean | undefined;
  /**
   * D258 (critic r1 #4): the caller of `restore_backup` is a governed seat (`isGovernedSeat`, set by the api
   * layer). Such a seat restores only a bundle THIS book recorded (`recordedBundleSha`); any other bundle is
   * a raw copy of other books, refused `raw_copy_needs_person`. Absent for a person and for env_copy's own
   * internal restore, which the copy-level gate (`landscape/copy.ts`) has already judged.
   */
  governedSeat?: boolean | undefined;
  /**
   * Clause 5 (Verwaltung rebuild, critic V2): on whose authority the book in a snapshot is loaded into another
   * database. `restoreBackup` requires it by type, so no caller loads a book without naming one (`CopyAuthority`).
   */
  copyAuthority?: CopyAuthority | undefined;
  /** Re-cut 4.2: the restore's step 0 for a caller who is not the file holder. Set by the api layer only. */
  restoreClause5?: RestoreClause5 | undefined;
  /**
   * SR-C (A24 US-A24.85): INTERNAL, the landscape copier only (`landscape/copy.ts` `runCopy`), never read from MCP or
   * REST input (the api layer builds `PortDeps` field by field). The copy-level gate already judged clause 3 for every
   * book this copy carries, in the book's root ledger, so the copier's own snapshot does not judge it a second time in
   * a scratch copy of the source, where a different member list could answer otherwise.
   */
  wholeCopyListJudged?: 'copy_level_gate' | undefined;
  /**
   * Lohn L2 (Q00 "The seam", r7 critic M3): INTERNAL, the landscape copier only. `'caller'`: a restore that carries a
   * shadow payroll file stages it beside the book and hands the handle back (`shadowHandles`) instead of committing it,
   * so the copier commits after its own swap. Absent: the restore commits it after its own book transaction.
   */
  shadowStaging?: 'caller' | undefined;
  /** With `shadowStaging: 'caller'`: where the restore puts the staged handles it did not commit. */
  shadowHandles?: ShadowRestoreHandle[] | undefined;
  /**
   * Lohn L2 (r7 critic M3): INTERNAL, the landscape copier only. The shadow snapshot the copier took from the REAL
   * source book (its own snapshot store is a scratch copy, which has none) and the REAL target book path the staged
   * file belongs beside (never the `.building` file). The copier judged the rights in the root ledger.
   */
  shadowCarry?: { readonly snapshot: ShadowSnapshot; readonly bookPath: string } | undefined;
}

/**
 * Lohn L2 (Q00 "Backups and copies", D282 point 11 item 2): the two rights a seat needs for the workspace's shadow
 * payroll file to travel with a backup or a restore. Without them the file is left out and the answer says nothing.
 */
const SHADOW_RIGHTS = ['hr.payroll', 'hr.sensitive'] as const;

const workspaceExists = (deps: PortDeps, workspaceId: string): boolean => deps.store.db.prepare('SELECT 1 FROM workspace WHERE id = ?').get(workspaceId) !== undefined;

function holdsShadowRights(deps: PortDeps, workspaceId: string): boolean {
  return missingWholeCopyRights(deps.store, workspaceId, deps.actor, SHADOW_RIGHTS, deps.identitySource).length === 0;
}

/**
 * Does this company keep a payroll file of its own beside the book? `backup_changes` compares the book alone and says so; only
 * to a caller who holds the payroll rights, because everybody else is not told that there is one.
 */
export function payrollFileNotCompared(ctx: WorkspaceContext): boolean {
  return SHADOW_RIGHTS.every((right) => ctx.capabilities.assert(right).ok) && shadowExists(ctx.store, ctx.workspaceId);
}

/**
 * May this restore carry the payroll file? A person is judged in the source book where it is on this install, else in the new
 * one. An agent by its seat in the book whose grant let it through (`AgentRestoreSeat`, critic A2): inside an environment
 * the copied book has no members, so asked there it would hold every right.
 */
function mayCarryShadow(deps: PortDeps, srcWsId: string | undefined, newWsId: string, agentRestore: AgentRestoreLoad | undefined): boolean {
  if (agentRestore !== undefined) return SHADOW_RIGHTS.every((right) => agentRestore.seat.rights.includes(right));
  const here = srcWsId !== undefined && workspaceExists(deps, srcWsId);
  return holdsShadowRights(deps, here ? srcWsId : newWsId);
}

/** The payroll file of a bundle, or what SQLite puts beside it, however the name is spelled. */
const isPayrollFile = (name: string): boolean => name.toLowerCase().startsWith(SHADOW_BUNDLE_NAME);

/** The remembered answer of a backup for a seat that lost the payroll rights since it made it (critic A5). */
function withoutPayrollWord(made: Result): Result {
  const { warnings, manifest, ...rest } = made as Result & { warnings?: { code: string }[]; manifest: ArtifactManifest };
  const { payrollShadow: _payroll, ...said } = manifest;
  const others = (warnings ?? []).filter((w) => w.code !== 'shadow_not_carried');
  return {
    ...rest,
    manifest: { ...said, files: Object.fromEntries(Object.entries(said.files).filter(([name]) => !isPayrollFile(name))) },
    ...(others.length === 0 ? {} : { warnings: others }),
  } as Result;
}

/** The payroll files a load staged; `unread` when the bundle held one that could not be taken over. */
type ShadowStaging = ShadowRestoreHandle[] & { unread?: boolean };

/** `payroll.shadow_in_backup` of the workspace (`with_payroll_right` by default, or `never`). */
export function shadowInBackup(deps: Pick<PortDeps, 'store' | 'actor' | 'clock' | 'ids'>, workspaceId: string): string {
  const ctx = makeContext(deps.store, { workspaceId, actor: deps.actor, clock: deps.clock, ids: deps.ids });
  return getSetting<string>(ctx, 'payroll.shadow_in_backup');
}

/**
 * Clause 5 of the Verwaltung rebuild: a person may copy a book's data into another environment only if they are an
 * owner of every book carried. Which act a load stands for, so a refusal names it.
 */
export type CopyClause = 'env_copy' | 'env_create_copy' | 'env_reset';

/** What the copier asks per carried book: the book (its id in the SOURCE ledger), the act, and which phase asks. */
export interface CopiedBookAsk {
  readonly sourceWorkspaceId: string;
  readonly clause: CopyClause;
  readonly phase: 'plan' | 'load';
}

/**
 * What the clause 5 judge is asked (re-cut 4.1 step 2): the copier's ask plus WHERE the book lives, the source
 * environment and its ledger file, so the judge resolves the book's root by recorded provenance and never reads the
 * session's database for a source book.
 */
export interface CopyJudgeAsk extends CopiedBookAsk {
  readonly sourceDbPath: string;
  readonly sourceEnv: string;
}

/** The clause 5 judge, built by the api layer from the acting context: null lets the book through, a Result refuses. */
export type CopyJudge = (ask: CopyJudgeAsk) => Result | null;

/** The judge bound to one copy's source (`landscape/copy.ts` binds it): what the load asks per snapshot book. */
export type BoundCopyJudge = (ask: CopiedBookAsk) => Result | null;

/**
 * Clause 5 for the `restore_backup` verb's step 0 (re-cut 4.2), built by the api layer: whether the caller is the file
 * holder, and where a bundle's book has its root on this install (`undefined`: the book is on no ledger of this install).
 * Absent on an untyped direct engine call (a test), which acts as the person who holds the file, as `governedSeat` does.
 * `undecided` on a broken root: which registered environment the book's ledger belongs to cannot be told, so neither can the
 * member list its rights are judged by; it carries the ledgers that could hold the root (`rightsListedInAny`).
 */
export interface RestoreClause5 {
  readonly fileHolder: boolean;
  /** The host declared itself an embedder (`ApiDeps.embedder`): an import with no root keeps today's answer. */
  readonly embedder: boolean;
  readonly locateRoot: (workspaceId: string) => CopyRoot | { readonly broken: string; readonly undecided?: readonly string[] } | undefined;
}

/**
 * THE AUTHORITY A BOOK IS LOADED ON (critic V2, 18.12.2026). `loadIntoNewWorkspaceGated` is the one function that
 * reads a book's rows out of a snapshot into another database: the landscape copier (`env_copy`, `env_create
 * policy=copy`, `env_reset` of a copy environment, masked or raw, all through `landscape/copy.ts` `runCopy`) and the
 * `restore_backup` verb (a restore, or an import of a bundle from another install) reach it and nothing else does. So
 * clause 5 is judged there, for every book it carries, and a caller must say which rule applies:
 *
 *  - `clause5`: a landscape copy. The judge runs for the snapshot's book before a row is read; a refusal stops the
 *    copy and names the clause.
 *  - `exempt` / `restore_or_import`: the `restore_backup` verb. The restorer becomes the new book's owner (critic V,
 *    P4), so this is not clause 5's copy; a bundle whose book is on this install is still judged by the restore's own
 *    step 0 (`via: 'restore'`), and a bundle from elsewhere is today's case: holding the file is the boundary.
 *
 * There is no third value: a caller that skips the judge has to name the exemption.
 */
export type CopyAuthority =
  | { readonly kind: 'clause5'; readonly clause: CopyClause; readonly judge: BoundCopyJudge }
  | { readonly kind: 'exempt'; readonly exemption: 'restore_or_import' };

/** The named exemption of the `restore_backup` verb (restore, and import of a bundle from another install). */
export const RESTORE_OR_IMPORT: CopyAuthority = Object.freeze({ kind: 'exempt', exemption: 'restore_or_import' });

/**
 * THE JUDGE IN THE COPIER: clause 5 for one carried book. The landscape's plan gate (`copyLevelRefusal`) and the load
 * itself (`loadIntoNewWorkspaceGated`) both ask it, so the plan and the copy answer alike. A refusal carries the
 * clause it stands for.
 */
export function judgeCopiedBook(authority: CopyAuthority, sourceWorkspaceId: string, phase: 'plan' | 'load'): Result | null {
  if (authority.kind === 'exempt') return null;
  const refusal = authority.judge({ sourceWorkspaceId, clause: authority.clause, phase });
  if (refusal === null || refusal.ok) return null;
  return { ...refusal, clause: authority.clause } as Result;
}

/**
 * D258: the hashes this book recorded for the bundle at `source` (a complete `backups` row of kind
 * backup whose storage_ref is that path), or undefined when this book never made it.
 */
function recordedBundleSha(db: Database.Database, source: string): RecordedHashes | undefined {
  const row = recordedBundle(db, source);
  return row === undefined ? undefined : { book: row.sha256, payroll: row.payrollSha256 };
}

/** What this book recorded of a bundle: the hash of the books, and of the payroll file (null: none, or a backup older than the record). */
interface RecordedHashes {
  readonly book: string;
  readonly payroll: string | null;
}

/**
 * The `backups` row this ledger recorded for the bundle at `source`, read from the table only: `resolve` is string
 * work and opens nothing, so `explain_permission` can ask it of a caller-named path without a read oracle (L3).
 */
function recordedBundle(db: Database.Database, source: string): { sha256: string; payrollSha256: string | null; workspaceId: string } | undefined {
  const wanted = resolve(source);
  const rows = db.prepare("SELECT storage_ref, sha256, payroll_sha256, workspace_id FROM backups WHERE kind = 'backup' AND status = 'complete'").all() as {
    storage_ref: string;
    sha256: string;
    payroll_sha256: string | null;
    workspace_id: string;
  }[];
  const row = rows.find((r) => resolve(r.storage_ref) === wanted);
  return row === undefined ? undefined : { sha256: row.sha256, payrollSha256: row.payroll_sha256, workspaceId: row.workspace_id };
}

/** L3 (small-settings critic): the book a recorded bundle was made of, for `explain_permission`'s prediction. */
export function recordedBundleBook(db: Database.Database, source: string): string | undefined {
  return recordedBundle(db, source)?.workspaceId;
}

/** D291: the reason an agent restore must name, judged the same way at the call and in a prediction. */
export function agentRestoreReasonRefusal(reason: unknown): Result | null {
  const text = typeof reason === 'string' ? reason.trim() : '';
  if (text.length === 0) return err('invalid_input', { field: 'reason', setting: 'access.agent_restore' });
  if (text.length > RESTORE_REASON_MAX) return err('invalid_input', { field: 'reason', maxLength: RESTORE_REASON_MAX });
  return null;
}

/**
 * D258 (security review): open a bundle's snapshot READ-ONLY from its BYTES, so SQLite reads the file's own
 * content and nothing beside it: no `-wal`, `-shm` or `-journal` sidecar is ever consulted or created. (The
 * `immutable=1` URI flag would say the same, but this build of better-sqlite3 compiles with SQLITE_USE_URI=0;
 * an in-memory image of the bytes is the stricter form anyway.) A snapshot whose header still says WAL (bytes
 * 18 and 19 = 2) is read as a rollback-journal image, the documented way to load a WAL database's main file
 * without its sidecars: the content pages are unchanged.
 */
export function openSnapshot(sqlitePath: string): Database.Database {
  const bytes = readFileSync(sqlitePath);
  if (bytes.length > 19 && bytes[18] === 2 && bytes[19] === 2) {
    bytes[18] = 1;
    bytes[19] = 1;
  }
  return new Database(bytes, { readonly: true });
}

/** The files a bundle may hold: its manifest, its FORMAT.md, and exactly the files its manifest names. */
const BUNDLE_FRAME_FILES = ['manifest.json', 'FORMAT.md'];

/** Every regular file under `dir`, as a path relative to it with `/` separators. */
function filesUnder(dir: string): string[] {
  const out: string[] = [];
  const walk = (at: string): void => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      const full = join(at, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(relative(dir, full).split('\\').join('/'));
    }
  };
  walk(dir);
  return out;
}

/**
 * D258 (security review): STAGE a restore. The bundle is checked for files outside its manifest (above all a
 * `-wal`, `-shm` or `-journal` sidecar beside `data.sqlite`, which SQLite would otherwise read as part of the
 * snapshot) and then COPIED once into a private temp directory. The restore verifies, hashes and loads that
 * copy only, so the bytes it judged are the bytes it loads, whatever happens to the source path meanwhile.
 * Returns the staged directory (the caller removes it) or the refusal. A source that is not a readable bundle
 * is staged as is: `verifyBackup` names its fault.
 */
function stageBundle(source: string, recorded: RecordedHashes | undefined): { dir: string } | { refusal: Result } {
  const read = readBundleManifest(source);
  if (!read.ok) return { refusal: err('backup_corrupt', { reason: read.reason }) };
  const allowed = new Set([...BUNDLE_FRAME_FILES, ...Object.keys(read.manifest.files)]);
  let present: string[];
  try {
    present = filesUnder(source);
  } catch {
    return { refusal: err('backup_corrupt', { reason: 'source_unreadable' }) };
  }
  const stray = present.find((f) => !allowed.has(f) && !isPayrollFile(f));
  if (stray !== undefined) return { refusal: err('backup_corrupt', { reason: 'unexpected_file', file: stray }) };
  const dir = makeBookScratch('restore');
  try {
    for (const f of present) {
      if (isPayrollFile(f)) continue;
      const to = join(dir, f);
      mkdirSync(dirname(to), { recursive: true });
      copyFileSync(join(source, f), to);
    }
    // On its own (critic C1): a payroll file the disk cannot read is one that is missing, never a reason to keep the books back.
    // What lies beside it (`-wal`) is never read, so there is never a word about it.
    try {
      if (present.includes(SHADOW_BUNDLE_NAME)) copyFileSync(join(source, SHADOW_BUNDLE_NAME), join(dir, SHADOW_BUNDLE_NAME));
    } catch {
      rmSync(join(dir, SHADOW_BUNDLE_NAME), { force: true });
    }
    settlePayrollFile(dir, recorded);
  } catch {
    rmSync(dir, { recursive: true, force: true });
    return { refusal: err('backup_corrupt', { reason: 'source_unreadable' }) };
  }
  return { dir };
}

/**
 * R-L55 for the staged copy: whatever is wrong with the payroll file, the books are restored without it. One that is damaged,
 * missing, named by no manifest, or (an agent's restore, D258, critic A1) not the one this book recorded is taken out, and
 * the staged manifest says the backup left it out. That goes through the one path which tells it to a seat with the two rights
 * and to nobody else; a refusal naming the file told everyone (critic A3) and kept the owner's books back (A4).
 */
function settlePayrollFile(dir: string, recorded: RecordedHashes | undefined): void {
  const read = readBundleManifest(dir);
  if (!read.ok) return;
  const { manifest } = read;
  const path = join(dir, SHADOW_BUNDLE_NAME);
  const named = Object.keys(manifest.files).filter(isPayrollFile);
  if (named.length === 0 && !existsSync(path)) return;
  if (named.length === 1 && existsSync(path)) {
    const hash = sha256Hex(readFileSync(path));
    if (manifest.files[SHADOW_BUNDLE_NAME]?.sha256 === hash && (recorded === undefined || recorded.payroll === hash)) return;
  }
  rmSync(path, { force: true });
  const files = Object.fromEntries(Object.entries(manifest.files).filter(([name]) => !isPayrollFile(name)));
  const stagedPayrollSha = recorded?.payroll ?? manifest.files[SHADOW_BUNDLE_NAME]?.sha256;
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ ...manifest, files, payrollShadow: 'not_carried', stagedPayrollSha }));
}

/** D258: the refusal a governed seat gets for a bundle that is not this book's own. */
function foreignRestoreRefusal(): Result {
  return err('raw_copy_needs_person', {
    reason: 'this bundle was not made from this book, so restoring it is a raw copy of other books; only a person may make one',
  });
}

/** §H-ENUM single sources for the three `backups` enums (the D0 convention: no CHECK in the DDL). */
export const BACKUP_KINDS: readonly string[] = ['export', 'backup'];
export const BACKUP_FORMATS: readonly string[] = ['jsonl_bundle', 'sqlite_snapshot'];
/** What is stored. What a list ANSWERS for a complete one whose file is not in order any more is `BundleFileState` (`storedBackups`). */
export const BACKUP_STATUSES: readonly string[] = ['complete', 'failed'];

/**
 * Never carried across the tenant boundary in a scoped snapshot (spec §0a.8b): `user` has no
 * `workspace_id`, and copying the global roster into a single-workspace backup would carry other
 * workspaces' identities with it. A restored workspace is unprovisioned; whoever restores re-establishes
 * access. Workspace-scoped `role_def` IS kept (config, not identity) by NOT being on this list.
 */
// D264: `api_token` too. A token is a credential of one person in ONE workspace; a restore re-establishes
// access, so it never carries a token (nor its hash) into another tenant or an export.
// The Verwaltung rebuild's owner bounds and revocation tombstones are identity tables too (plan point 2, "Restore and
// copies"): a restore seats no member, so there is nothing to bound.
const IDENTITY_TABLES: ReadonlySet<string> = new Set(['user', 'workspace_member', 'invite', 'api_token', 'member_owner_bound', 'member_revocation']);

/**
 * Operational / machine-local state, excluded from a snapshot:
 *
 *  - `idempotency` rows are keyed to the source workspace and replaying them in a restored workspace
 *    would return stale results carrying old ids. A restored workspace starts with a clean ledger.
 *    `idempotency_args` (N01) is the same record's argument half and goes with it.
 *  - `backups` is the artifact REGISTRY, and every row's `storage_ref` is a machine-local directory
 *    path to the SOURCE workspace's artifacts. Copying those rows into a restored (or re-backed-up)
 *    workspace would make its history list ANOTHER workspace's files, and a later `deleteBackup` on
 *    such an inherited row would `rmSync` the ORIGINAL artifact directory. A backup's history of prior
 *    backups is not ledger data; the honest state for a fresh workspace is an empty backup history, so
 *    the registry is excluded rather than carried across with dangling, dangerous references.
 *  - `mail_connection` (US-A11.16) is the mailbox this book sends from, its password in this computer's keychain. A copy or
 *    a restored book that carried it would write to customers as this company.
 */
const OPERATIONAL_TABLES: ReadonlySet<string> = new Set(['idempotency', 'idempotency_args', 'backups', 'backup_schedule_failure', 'mail_connection', 'mail_connection_change']);

/**
 * A46 K3: what stands between two companies of a group belongs to no single company's backup, like the group's own rows
 * (which carry no company): a restored copy is a third company, neither the sender nor the addressee. `createBackup`
 * says how many items it left out; the invoice itself and the bill booked from it are rows of their company and travel.
 */
export const BETWEEN_COMPANIES_TABLES: ReadonlySet<string> = new Set([IC_OUTBOX_TABLE, IC_INBOX_LINK_TABLE]);

/**
 * A35/D103 (critic F7, 18.08.2026): `agent_dial` is EXCLUDED FROM A RESTORE, fail-closed. A dial
 * `auto` row is a standing GRANT of unattended agent execution, made by an attributed human act in
 * ONE workspace; a restore that carried it (still wearing that human's name) into a brand-new
 * tenant would be exactly the bulk, unattributed flip D103 forbids, reachable by the agent seat
 * itself (create_backup + restore_backup are pre-workspace/ungated). A restored workspace therefore
 * starts at `ask` on every capability, and whoever restores re-grants: the same posture as the
 * IDENTITY_TABLES above ("a restored workspace is unprovisioned; whoever restores re-establishes
 * access"), applied to the agent's autonomy. The rows still EXPORT (the bundle is the whole
 * workspace, and G04's data-freedom claim stays true); they are skipped on the way back IN.
 */
const RESTORE_EXCLUDED_TABLES: ReadonlySet<string> = new Set(['agent_dial']);

// --- Schema introspection (works off the live schema, so it never drifts from the DDL) ----------

interface ColumnMeta {
  name: string;
  type: string;
  pk: number;
  notnull: number;
}
interface FkMeta {
  from: string;
  table: string;
  to: string | null;
}

/**
 * Every TILL table of a connection, through the ONE chokepoint (`isTillTable` / `tillTables`): a
 * tool's table inside the file (Litestream's `_litestream_seq` / `_litestream_lock` on the owner's
 * replicated book) is never snapshotted, exported, wiped, loaded or fenced as if it were the book's.
 */
function allTables(db: Database.Database): string[] {
  return tillTables(db);
}

function columnsOf(db: Database.Database, table: string): ColumnMeta[] {
  return (db.pragma(`table_info("${table}")`) as { name: string; type: string; pk: number; notnull: number }[]).map(
    (c) => ({ name: c.name, type: c.type, pk: c.pk, notnull: c.notnull }),
  );
}

function foreignKeysOf(db: Database.Database, table: string): FkMeta[] {
  return (db.pragma(`foreign_key_list("${table}")`) as { from: string; table: string; to: string | null }[]).map(
    (f) => ({ from: f.from, table: f.table, to: f.to }),
  );
}

function hasColumn(cols: ColumnMeta[], name: string): boolean {
  return cols.some((c) => c.name === name);
}

/** A table's single-column TEXT surrogate primary key (`id`), or undefined for a natural/composite key. */
function surrogatePk(cols: ColumnMeta[]): string | undefined {
  const pks = cols.filter((c) => c.pk > 0);
  if (pks.length === 1 && pks[0]?.name === 'id') return 'id';
  // A log whose key is a counter over the whole install (`approval_decision.seq`) names its rows by `id` all the same.
  if (pks.length === 1 && /^INTEGER$/i.test(pks[0]?.type ?? '') && hasColumn(cols, 'id')) return 'id';
  return undefined;
}

/**
 * How a table is fenced to one workspace. Most tables carry `workspace_id` directly. A few do not and
 * are scoped through a foreign key: `journal_line` through its `entry_id` to `journal_entry` (its owner,
 * `OWNER_PARENT`; its `account_id` is held inside the workspace by the restore's foreign-reference gate,
 * `assertReferencesStayInside`), and `migration_map_template` through `created_in_workspace_id` to
 * `workspace`. Scoping journal_line by `workspace_id` would have SILENTLY DROPPED every posted line from
 * the backup (it has no such column), which is exactly the kind of "looks fine, loses money" defect this
 * whole spec exists to prevent.
 */
interface ScopeInfo {
  column: string;
  refTable?: string;
  refPk?: string;
}

/**
 * The parent that OWNS a row of a table without `workspace_id` that has more than one NOT NULL foreign key to a
 * workspace-scoped table. A journal line is its ENTRY's company's: the entry is the unit of the ledger and the amount
 * is that company's. Without this the first NOT NULL foreign key SQLite lists decided (`account_id`), so a line on
 * another workspace's entry that named an account here travelled in this workspace's backup and export, and the entry's
 * own backup restored one line short (docs/planning/2026-12-26-backup-journal-line-scope.md). The compare, both wipes
 * and the reports already went by entry. Applies only where the column is a foreign key in the schema at hand (a
 * bundle's schema is anybody's text). `test/data/scope-owner-parent.test.mjs` fails on a table with two such parents
 * and no entry here.
 */
export const OWNER_PARENT: Readonly<Record<string, string>> = Object.freeze({ journal_line: 'entry_id' });

function scopeInfoFor(db: Database.Database, table: string): ScopeInfo | undefined {
  return scopesFrom(db, table).get(table);
}

/**
 * The scope of `from` and of every table on its ways to the workspace. A bundle's schema is anybody's text and may go in
 * circles, so no table is asked on the way to another (critic G5, G7): first which tables have a way to the workspace at all and how far it is, then each takes its
 * preferred parent; where those choices close a circle, the tables on it take a parent that is nearer, which cannot.
 */
function scopesFrom(db: Database.Database, from: string): Map<string, ScopeInfo> {
  const parents = new Map<string, FkMeta[]>();
  const scopes = new Map<string, ScopeInfo>();
  const queue = [from];
  for (let i = 0; i < queue.length; i += 1) {
    const table = queue[i] as string;
    if (parents.has(table)) continue;
    parents.set(table, []);
    if (table === 'workspace') continue;
    const cols = columnsOf(db, table);
    const fks = foreignKeysOf(db, table);
    const toWorkspace = fks.find((f) => f.table === 'workspace');
    if (hasColumn(cols, 'workspace_id')) scopes.set(table, { column: 'workspace_id' });
    else if (toWorkspace !== undefined) scopes.set(table, { column: toWorkspace.from });
    else {
      // Indirect: fence through a foreign key to a table that is itself workspace-scoped. Prefer a NOT
      // NULL foreign key (a nullable one like `cost_center_id` would drop every row that left it empty).
      // A self-FK (reverses_entry_id) is not a scoping parent.
      const notNull = new Set(cols.filter((c) => c.notnull === 1).map((c) => c.name));
      const owner = OWNER_PARENT[table];
      const rank = (f: FkMeta): number => (f.from === owner ? 2 : Number(notNull.has(f.from)));
      const candidates = fks.filter((f) => f.table !== table).sort((x, y) => rank(y) - rank(x));
      parents.set(table, candidates);
      for (const f of candidates) queue.push(f.table);
    }
  }
  const far = new Map<string, number>([...scopes.keys()].map((t) => [t, 0]));
  for (let steps = 1, grew = true; grew; steps += 1) {
    const reached = [...parents].filter(([t, fks]) => !far.has(t) && fks.some((f) => far.has(f.table))).map(([t]) => t);
    for (const t of reached) far.set(t, steps);
    grew = reached.length > 0;
  }
  const choose = (table: string, fits: (parent: string) => boolean): void => {
    const fk = (parents.get(table) ?? []).find((f) => fits(f.table));
    if (fk !== undefined) scopes.set(table, { column: fk.from, refTable: fk.table, refPk: fk.to ?? 'id' });
  };
  const indirect = [...far].filter(([, steps]) => steps > 0).map(([t]) => t);
  for (const t of indirect) choose(t, (parent) => far.has(parent));
  for (const start of indirect) {
    const way: string[] = [];
    for (let at: string | undefined = start; at !== undefined; at = scopes.get(at)?.refTable) {
      const met = way.indexOf(at);
      if (met < 0) {
        way.push(at);
        continue;
      }
      for (const t of way.slice(met)) choose(t, (parent) => (far.get(parent) ?? Infinity) < (far.get(t) as number));
      way.length = 0; // walk on from here with the nearer parents
    }
  }
  return scopes;
}

/** The WHERE clause + params that select one workspace's rows of `table` (direct or via an FK chain). */
function scopedWhere(db: Database.Database, table: string, wsId: string): { clause: string; params: unknown[] } {
  const scopes = scopesFrom(db, table);
  const clauseOf = (t: string): string => {
    const info = scopes.get(t);
    if (info === undefined) return '1 = 0';
    if (info.refTable === undefined) return `"${info.column}" = ?`;
    return `"${info.column}" IN (SELECT "${info.refPk}" FROM "${info.refTable}" WHERE ${clauseOf(info.refTable)})`;
  };
  return { clause: clauseOf(table), params: scopes.has(table) ? [wsId] : [] };
}

/**
 * The WHERE clause + params selecting one workspace's rows of `table`, direct or through its FK chain:
 * the same scoping backup, restore and wipe use. Exported read-only for the list-free restore gate
 * (`test/data/restore-chokepoint.test.mjs`), which must scan exactly the rows a restore wrote.
 */
export function workspaceRowsWhere(db: Database.Database, table: string, wsId: string): { clause: string; params: unknown[] } {
  return scopedWhere(db, table, wsId);
}

/** The workspace-scoped tables a snapshot copies (directly or through an FK), minus identity/operational. */
export function snapshotTables(db: Database.Database): string[] {
  return allTables(db).filter((t) => {
    if (t === 'workspace') return false; // copied specially (the single row, by id)
    if (IDENTITY_TABLES.has(t) || OPERATIONAL_TABLES.has(t) || BETWEEN_COMPANIES_TABLES.has(t)) return false;
    return scopeInfoFor(db, t) !== undefined;
  });
}

/**
 * Load order for a set of tables. The ONE hard constraint is the posted-row immutability trigger
 * `journal_line_no_insert_posted`: it aborts a `journal_line` insert whose parent `journal_entry` is
 * already `posted`. Inserting every `journal_line` BEFORE its `journal_entry` (the parent is absent, so
 * the trigger's status subquery is NULL) sidesteps it; deferred FKs handle every other order.
 * The floor under a supplier credit (`vendor_credit_application_within_credit`) counts a set-off until a release of it
 * exists, so the releases load FIRST: an amount set off, released and set off again would else be refused as used twice.
 */
const LOADED_FIRST = ['vendor_credit_application_release'];

function loadOrder(tables: string[]): string[] {
  const rest = tables.filter((t) => t !== 'journal_entry' && !LOADED_FIRST.includes(t));
  return [...LOADED_FIRST.filter((t) => tables.includes(t)), ...rest, ...(tables.includes('journal_entry') ? ['journal_entry'] : [])];
}

// --- Row serialisation (Buffers survive a round-trip and hash stably) ---------------------------

type Row = Record<string, unknown>;

/** A canonical, Buffer-safe JSON of a table's rows, for the per-table manifest sha256. */
function canonicalRows(rows: Row[]): string {
  return JSON.stringify(
    rows.map((r) => {
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(r).sort()) {
        const v = r[key];
        out[key] = Buffer.isBuffer(v) ? { $b64: v.toString('base64') } : v;
      }
      return out;
    }),
  );
}

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

// --- Snapshot build (a scoped .tillbackup data.sqlite) ------------------------------------------

interface TableManifest {
  [table: string]: { rowCount: number; sha256: string };
}

/**
 * Copy ONE workspace's rows out of the live database into a fresh SQLite file at `destPath`. The
 * destination gets the live BOOK's own schema (`copySchemaDdl`, spec §0c item 6), not the schema this
 * runtime's code would create: a book a NEWER TILL has opened carries columns this runtime does not
 * know, and a snapshot built from this runtime's `SCHEMA_SQL` could not receive them (the copy threw
 * `no column named ...`, critic A31 R2-M1). Rows are inserted with foreign keys off and lines before
 * entries, so a posted ledger loads without tripping the immutability trigger. Returns the per-table
 * manifest and the snapshot's shape.
 *
 * DURABLE, AND ONE COMMIT. The connection gets the ledger's own durability contract
 * (`applyDurableSync`: synchronous EXTRA, F_FULLFSYNC on macOS) before any statement, and the whole
 * build (schema, every row) runs as ONE transaction, so the snapshot pays a single durable commit.
 * Row by row under F_FULLFSYNC the Seeblick ledger took 39 s instead of 2.1 s; as one transaction it
 * is a single flush, and a crash mid-build leaves an empty file in a temp directory, never a
 * half-written snapshot. The file's directory entry and the bundle around it are made durable by the
 * caller (`fsyncTree`) before the bundle is renamed into place.
 */
function writeScopedSqlite(srcDb: Database.Database, srcWsId: string, destPath: string): { tables: TableManifest; shape: SchemaShape; dangling: DanglingReferences | undefined } {
  const dest = new Database(destPath);
  applyDurableSync(dest);
  try {
    // Per-connection and a no-op inside a transaction, so it is set before the build begins.
    dest.pragma('foreign_keys = OFF');
    const build = (): TableManifest => {
      copySchemaDdl(srcDb, dest);
      dest.pragma(`user_version = ${SCHEMA_GENERATION}`);
      const manifest: TableManifest = {};

      // The single workspace row.
      const wsRow = srcDb.prepare('SELECT * FROM "workspace" WHERE id = ?').get(srcWsId) as Row | undefined;
      const wsRows = wsRow === undefined ? [] : [wsRow];
      insertRows(dest, 'workspace', columnsOf(srcDb, 'workspace'), wsRows);
      manifest['workspace'] = { rowCount: wsRows.length, sha256: sha256Hex(canonicalRows(wsRows)) };

      for (const table of loadOrder(snapshotTables(srcDb))) {
        const where = scopedWhere(srcDb, table, srcWsId);
        // In rowid order, always: without an ORDER BY SQLite may answer from any index, and `audit_log_by_actor`
        // (workspace, actor, at) then interleaves the hash chain by actor, so the copy no longer verifies once a book
        // has two actors (found 18.12.2026). The snapshot keeps the source's insertion order, the chain's own order.
        const rows = srcDb.prepare(`SELECT * FROM "${table}" WHERE ${where.clause} ORDER BY rowid`).all(...where.params) as Row[];
        insertRows(dest, table, columnsOf(srcDb, table), rows);
        manifest[table] = { rowCount: rows.length, sha256: sha256Hex(canonicalRows(rows)) };
      }
      return manifest;
    };
    // The snapshot carries the book's own triggers, the access gate's among them: register its functions on this
    // connection and open BOTH gates for the build (reason `backup_snapshot`), or every access row fails closed. The
    // owner-bound gate is the one `role_owner_bound` sits behind: an owner who narrowed a role must still be able to
    // back up her book (critic V, P4b), and the bound travels with the role it fences.
    registerAccessGate(dest);
    const tables = withBothGates(dest, 'backup_snapshot', () => dest.transaction(build).immediate());
    return { tables, shape: schemaShapeOf(dest), dangling: danglingReferencesOf(dest) };
  } finally {
    dest.close();
  }
}

function insertRows(db: Database.Database, table: string, cols: ColumnMeta[], rows: Row[]): void {
  if (rows.length === 0) return;
  const names = cols.map((c) => c.name);
  const sql = `INSERT INTO "${table}" (${names.map((n) => `"${n}"`).join(', ')}) VALUES (${names
    .map(() => '?')
    .join(', ')})`;
  const stmt = db.prepare(sql);
  for (const row of rows) stmt.run(...names.map((n) => row[n] ?? null));
}

// --- Manifest (the artifact's self-description) -------------------------------------------------

interface ArtifactManifest {
  format: string;
  kind: string;
  schemaVersion: number;
  tillVersion: string;
  workspaceId: string;
  createdAt: string;
  files: Record<string, { sha256: string; bytes: number }>;
  tables: TableManifest;
  entryCount: number;
  /**
   * The SHAPE the artifact was written from (spec §0c item 6): every table and its columns, and the
   * sha256 of that. Absent on an artifact made before 30.09.2026; `verify_backup` reads the shape of
   * the snapshot FILE either way, so the manifest copy is the record a listing shows.
   */
  schemaShape?: SchemaShape;
  schemaFingerprint?: string;
  /** The company's name when it was made (item 19), so a list on another computer can name it. Absent before 25.12.2026. */
  workspaceName?: string;
  /**
   * Lohn L2: whether the workspace's shadow payroll file travels in this bundle (`carried`, as the named second file)
   * or was left out under `payroll.shadow_in_backup = never` (`not_carried`). Written only for a seat with
   * `hr.payroll` and `hr.sensitive` and only when the workspace had a shadow file, so a seat without the rights learns
   * nothing; absent everywhere else (every bundle of today).
   */
  payrollShadow?: 'carried' | 'not_carried';
  /** Only in a restore's staged copy: what the payroll file was recorded as, when it was left out as damaged. */
  stagedPayrollSha?: string;
}

function countEntries(tables: TableManifest): number {
  return tables['journal_entry']?.rowCount ?? 0;
}

// --- Public verbs -------------------------------------------------------------------------------

/**
 * G04.2. Snapshot the workspace into a `.tillbackup` bundle and record a `backups` row. Idempotent per
 * key (a replay returns the first backup's row, never a second file). The artifact is written to a temp
 * directory and renamed into place, so a failed run never leaves a partial bundle at the final path.
 */
export function createBackup(
  deps: PortDeps,
  input: { workspaceId: string; idempotencyKey?: string; planId?: string },
): Result {
  // G18 R1: an optional `planId` links the backup to a Datenübernahme plan so the commit gate's
  // pre-migration-backup leg (seams.ts:hasPreMigrationBackup) can bind to a real row. The plan link
  // is validated BEFORE any artifact is produced, so a cross-workspace or unknown planId REFUSES
  // (§H-TENANT) without ever writing a backup file. Only a backup taken after the plan reached
  // `planned` satisfies the leg; the status filter is applied where `backup_ref` is written.
  if (input.planId !== undefined) {
    if (typeof input.planId !== 'string' || input.planId.length === 0) {
      return err('invalid_input', { field: 'planId' });
    }
    const plan = deps.store.db
      .prepare('SELECT id FROM migration_plan WHERE id = ? AND workspace_id = ?')
      .get(input.planId, input.workspaceId) as { id: string } | undefined;
    if (plan === undefined) return err('not_found', { planId: input.planId });
  }
  const refused = payerCopyRefusal(deps, input.workspaceId, undefined);
  if (refused !== null) return refused;
  const made = withKey(deps, input.workspaceId, input.idempotencyKey, 'create_backup', () =>
    // Inside the snapshot the row is written from: a day that has its backup gets no second one, whoever made the first.
    deps.backupDueOn !== undefined && dayHasBackup(deps.store.db, input.workspaceId, deps.backupDueOn)
      ? err('day_already_backed_up', { dueOn: deps.backupDueOn })
      : produceArtifact(deps, input.workspaceId, 'backup', undefined, input.planId),
  );
  return made.ok && !holdsShadowRights(deps, input.workspaceId) ? withoutPayrollWord(made) : made;
}

/**
 * G04.1. Export the workspace into a `.tillexport` bundle (one JSONL file per table + a copy of every
 * document blob + manifest + FORMAT.md), a human-readable, tool-neutral copy that is deliberately NOT a
 * restore source. Idempotent per key.
 */
export function exportWorkspace(
  deps: PortDeps,
  input: { workspaceId: string; scope?: string[]; idempotencyKey?: string },
): Result {
  return (
    payerCopyRefusal(deps, input.workspaceId, input.scope) ??
    withKey(deps, input.workspaceId, input.idempotencyKey, 'export_workspace', () =>
      produceArtifact(deps, input.workspaceId, 'export', input.scope),
    )
  );
}

/**
 * Run `compute` once per `(workspaceId, key)`; a key is required on both write verbs, so it is always set.
 *
 * IN A DEFERRED TRANSACTION (`snapshotTx`, critic R2-1). Every other verb's transaction takes the
 * write lock in its BEGIN; these two read the whole workspace first (seconds on a large book), and
 * holding the lock for that long would make the D12 second writer's posts wait out the backup. The
 * marker is still the first read, so the snapshot is one this build knows. What that costs is stated
 * on `snapshotTx`: a commit by the other process during the read makes the final write fail at once as
 * the retryable `store_busy`.
 *
 * NO BUNDLE WITHOUT ITS ROW (critic R1 F2). `produceArtifact` publishes the bundle (the rename) inside
 * the transaction that records its `backups` row. When that transaction does not commit after
 * `compute` returned (a failed COMMIT), the published bundle is removed here, so the directory
 * `list_restorable_backups` scans never offers a bundle no row describes. A failure INSIDE `compute`
 * after the rename (the row's INSERT meeting SQLITE_BUSY_SNAPSHOT) is cleaned by `produceArtifact`.
 */
function withKey(deps: PortDeps, workspaceId: string, key: string | undefined, verb: string, compute: () => Result): Result {
  if (typeof key !== 'string' || key.length === 0) return err('invalid_input', { field: 'idempotencyKey' });
  // SR-C (A24 US-A24.85): a whole-book copy of a listed book needs every listed right, judged HERE, before the deferred
  // snapshot and before the memo, so a refusal is never stored (SR-B's lesson) and a replay of an earlier backup is
  // refused to a caller who lacks the rights. The list is the book's own (`payroll.gl_detail = summary`); empty, today.
  const listRefusal = wholeCopyListRefusal(deps, workspaceId);
  if (listRefusal !== null) return listRefusal;
  let published: string | undefined;
  try {
    // `rememberIdempotent`'s own `tx` runs as a savepoint inside the deferred snapshot. A refusal (an unwritable
    // destination) is thrown out of the memo and answered outside, so a retry after the folder is fixed produces.
    return answerMemoRefusal(() =>
      deps.store.snapshotTx(() =>
        deps.store.rememberIdempotent(
          workspaceId,
          key,
          verb,
          successOnly(() => {
            const produced = compute();
            if (produced.ok && typeof produced.artifactRef === 'string') published = produced.artifactRef;
            return produced;
          }),
        ),
      ),
    );
  } catch (e) {
    if (published !== undefined) rmSync(published, { recursive: true, force: true });
    throw e;
  }
}

/**
 * SR-B's shape for the portability memos (coordinator, 20.12.2026, after SR-C): a memo never remembers a refusal.
 * `rememberIdempotent` stores whatever its callback returns, a refusal included, and then answers every retry under
 * that key with it: a person retrying after an agent was refused, a folder made writable, a right granted. So inside a
 * memo a refusal is THROWN as a `MemoRefusal` (which rolls the memo's transaction back, no idempotency row), and the
 * caller answers it outside (`answerMemoRefusal`). Only a success is remembered.
 */
class MemoRefusal extends Error {
  constructor(readonly result: Result) {
    super('memo_refusal');
    this.name = 'MemoRefusal';
  }
}

/** `compute`'s answer for a memo: a success as it is, a refusal thrown so the memo stores nothing. */
export function successOnly(compute: () => Result): () => Result {
  return () => {
    const r = compute();
    if (!r.ok) throw new MemoRefusal(r);
    return r;
  };
}

/** A backup of the list came back, or did not (`backupTry.ts`); the audit keeps it when the backup itself is long cleared. */
export const BACKUP_TRIED = 'restore_tried';
export const BACKUP_TRY_FAILED = 'restore_try_failed';
export function recordBackupTry(deps: PortDeps, workspaceId: string, backupId: string, action: typeof BACKUP_TRIED | typeof BACKUP_TRY_FAILED): string {
  const at = deps.clock.now();
  appendAuditLog({ store: deps.store, workspaceId, ids: deps.ids }, { entityKind: 'backup', entityId: backupId, action, actor: deps.actor, at });
  return at;
}

/** Run `memo`; a refusal thrown inside it (`successOnly`) is answered here, outside the rolled-back transaction. */
export function answerMemoRefusal(memo: () => Result): Result {
  try {
    return memo();
  } catch (e) {
    if (e instanceof MemoRefusal) return e.result;
    throw e;
  }
}

/**
 * SR-C (A24 US-A24.85): the copier of book `workspaceId` must hold every right on its list in that book, decided by
 * `capabilityFor` for this caller (the actor and identity the verb runs as). Null when the list is empty or every right
 * is held.
 */
function wholeCopyListRefusal(deps: PortDeps, workspaceId: string): Result | null {
  if (deps.wholeCopyListJudged === 'copy_level_gate') return null;
  const list = wholeCopyList(deps.store.db, workspaceId);
  if (list.length === 0) return null;
  const missing = missingWholeCopyRights(deps.store, workspaceId, deps.actor, list, deps.identitySource);
  return missing.length === 0 ? null : err('permission_denied', wholeCopyRefusalDetail(workspaceId, missing));
}

/**
 * The tables a scoped export carries no settlement payer in: master data and figures, no text of an entry, no settlement
 * row, no file, no store of whole inputs or answers. An ALLOWLIST: a table added later counts as holding payers until
 * someone decides it does not.
 */
const PAYER_FREE_TABLES: ReadonlySet<string> = new Set([
  'account', 'cost_center', 'tax_code', 'journal_line', 'journal_entry_number', 'period_lock', 'exchange_rate', 'bank_account', 'item', 'workspace_setting',
]);

/**
 * Does this caller's copy leave out who paid (S20, D319, `payerCopy.ts`): an agent seat on a book that refuses it whole
 * copies. A copy it proposes and a person approves runs as that person. The landscape copier is judged by its own gate (a
 * raw copy needs a person).
 */
function copyWithoutPayers(deps: PortDeps, workspaceId: string): boolean {
  if (deps.wholeCopyListJudged === 'copy_level_gate' || !isGovernedSeat(deps.store, deps.actor)) return false;
  return agentCopyRefused(makeContext(deps.store, { workspaceId, actor: deps.actor, clock: deps.clock, ids: deps.ids }));
}

/** Such a caller copies only tables without payers. */
function payerCopyRefusal(deps: PortDeps, workspaceId: string, scope: unknown): Result | null {
  if (Array.isArray(scope) && scope.length > 0 && scope.every((t) => typeof t === 'string' && PAYER_FREE_TABLES.has(t))) return null;
  if (!copyWithoutPayers(deps, workspaceId)) return null;
  return err('setting_locked', {
    key: AGENT_COPY_SETTING,
    value: 'refuse',
    scopeAllowed: [...PAYER_FREE_TABLES],
    reason: 'a copy of this book names who paid: a person makes it, or the export is scoped to the tables in scopeAllowed, or a person sets the setting to allow',
  });
}

/**
 * The shared producer for both artifact kinds. Builds the bundle in a temp directory, hashes what it
 * wrote, re-reads and re-hashes to catch a disk fault (spec US-G04.2 error path), renames into place,
 * and records the `backups` row. An unwritable destination degrades to `export_destination_unwritable`.
 */
function produceArtifact(deps: PortDeps, workspaceId: string, kind: 'backup' | 'export', scope?: string[], planId?: string): Result {
  const backupId = deps.ids.next(kind);
  const createdAt = deps.clock.now();
  const format = kind === 'backup' ? 'sqlite_snapshot' : 'jsonl_bundle';
  const suffix = kind === 'backup' ? '.tillbackup' : '.tillexport';
  const finalDir = join(deps.backupDir, `${backupId}${suffix}`);

  let tmpDir: string;
  let published = false;
  try {
    makeDirectoryDurably(deps.backupDir);
    tmpDir = makeUnfinished(deps.backupDir);
  } catch (e) {
    return err('export_destination_unwritable', { message: e instanceof Error ? e.message : String(e) });
  }

  try {
    const files: Record<string, { sha256: string; bytes: number }> = {};
    let tables: TableManifest;
    let topHash: string;
    let byteSize: number;
    // An export describes the live book's shape; a backup the shape of the snapshot it wrote (the same
    // DDL, `copySchemaDdl`).
    let shape: SchemaShape = schemaShapeOf(deps.store.db);
    let payrollShadow: 'carried' | 'not_carried' | undefined;
    let shadowUnread = false;
    let dangling: DanglingReferences | undefined;

    if (kind === 'backup') {
      const sqlitePath = join(tmpDir, 'data.sqlite');
      const snapshot = writeScopedSqlite(deps.store.db, workspaceId, sqlitePath);
      tables = snapshot.tables;
      shape = snapshot.shape;
      dangling = snapshot.dangling;
      const bytes = readFileSync(sqlitePath);
      // Re-hash what was actually written (spec: catch a disk fault before recording `complete`).
      const written = statSync(sqlitePath).size;
      topHash = sha256Hex(bytes);
      byteSize = written;
      files['data.sqlite'] = { sha256: topHash, bytes: written };
      // Lohn L2 (Q00 "Backups and copies"): the shadow payroll file, through the seam, as a named second file.
      if (holdsShadowRights(deps, workspaceId)) {
        if (shadowInBackup(deps, workspaceId) === 'never') {
          if (shadowExists(deps.store, workspaceId)) payrollShadow = 'not_carried';
        } else {
          // A test file that cannot be read never keeps the book from being backed up; the answer names it.
          const shadow = shadowOrUnread(() => shadowSnapshot(deps.store, workspaceId));
          if (shadow === 'unread') {
            shadowUnread = true;
            payrollShadow = 'not_carried';
          } else if (shadow !== null) {
            const shadowPath = join(tmpDir, SHADOW_BUNDLE_NAME);
            writeShadowSnapshot(shadow, shadowPath);
            files[SHADOW_BUNDLE_NAME] = { sha256: shadow.sha256, bytes: statSync(shadowPath).size };
            payrollShadow = 'carried';
          }
        }
      }
    } else {
      const result = writeJsonlBundle(deps.store.db, workspaceId, tmpDir, scope, !copyWithoutPayers(deps, workspaceId));
      tables = result.tables;
      files['__manifest_files__'] = { sha256: '', bytes: 0 }; // placeholder, replaced below
      delete files['__manifest_files__'];
      Object.assign(files, result.files);
      byteSize = Object.values(result.files).reduce((n, f) => n + f.bytes, 0);
      // The export's top hash binds every jsonl file together (there is no single data.sqlite).
      topHash = sha256Hex(
        Object.keys(result.files)
          .sort()
          .map((name) => `${name}:${result.files[name]?.sha256 ?? ''}`)
          .join('\n'),
      );
    }

    const manifest: ArtifactManifest = {
      format,
      kind,
      schemaVersion: SCHEMA_GENERATION,
      tillVersion: TILL_VERSION,
      workspaceId,
      workspaceName: (deps.store.db.prepare('SELECT name FROM workspace WHERE id = ?').get(workspaceId) as { name: string }).name,
      createdAt,
      files,
      tables,
      entryCount: countEntries(tables),
      schemaShape: shape,
      schemaFingerprint: schemaFingerprint(shape),
      ...(payrollShadow === undefined ? {} : { payrollShadow }),
    };
    writeFileSync(join(tmpDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
    writeFileSync(join(tmpDir, 'FORMAT.md'), formatDoc(kind, manifest));

    // Durable, atomic publish. Every file's bytes and every directory's entries in the temp bundle
    // reach the medium FIRST (`fsyncTree`), then one rename publishes the bundle, then the parent
    // directory is synced so the rename itself survives a power cut. Only after all of that does the
    // `backups` row below commit (durably, in `withKey`'s transaction), so the ledger can never record
    // a complete backup whose bundle a crash could still take back or tear.
    fsyncTree(tmpDir);
    renameSync(tmpDir, finalDir);
    published = true;
    fsyncDirectory(deps.backupDir);

    deps.store.db
      .prepare(
        `INSERT INTO backups
           (id, workspace_id, kind, format, storage_ref, sha256, payroll_sha256, byte_size, schema_version, till_version, table_manifest, status, created_by, created_at, due_on, checked_at, checked_by, check_result)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'complete', ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        backupId,
        workspaceId,
        kind,
        format,
        finalDir,
        topHash,
        files[SHADOW_BUNDLE_NAME]?.sha256 ?? null,
        byteSize,
        SCHEMA_GENERATION,
        TILL_VERSION,
        JSON.stringify(tables),
        deps.actor,
        createdAt,
        kind === 'backup' ? (deps.backupDueOn ?? null) : null,
        // A backup that cannot be played back says so in the list from the start, the schedule's too.
        ...(dangling === undefined ? [null, null, null] : [createdAt, deps.actor, DANGLING]),
      );

    // G18 R1: link the backup to the plan. Only a plan that has reached `planned` (or beyond, but
    // not `closed`/`abandoned`) accepts the link: a backup taken while the plan is still `draft`
    // does NOT satisfy the pre-migration-backup gate (the specced since-`planned` condition), so its
    // `backup_ref` stays null and the gate remains honestly unsatisfied. `backup_ref` records the
    // backup id, its top-level sha256 and when it was taken, which is what `hasPreMigrationBackup`
    // reads. §H-TENANT: the plan was already proven to be in this workspace by `createBackup`.
    let planLink: { planId: string; linked: boolean; reason?: string } | undefined;
    const refJson = (before: PlanBackupRef | null): string =>
      JSON.stringify({ backupId, sha256: topHash, createdAt, ...(before?.committedAt === undefined ? {} : { committedAt: before.committedAt }) });
    if (kind === 'backup' && planId !== undefined) {
      const plan = deps.store.db
        .prepare('SELECT id, status, backup_ref AS ref FROM migration_plan WHERE id = ? AND workspace_id = ?')
        .get(planId, workspaceId) as { id: string; status: string; ref: string | null } | undefined;
      if (plan === undefined) {
        planLink = { planId, linked: false, reason: 'plan_not_found' };
      } else if (plan.status === 'draft' || plan.status === 'closed' || plan.status === 'abandoned') {
        planLink = { planId, linked: false, reason: 'plan_not_planned' };
      } else if (dangling !== undefined) {
        planLink = { planId, linked: false, reason: 'backup_cannot_be_restored' };
      } else {
        deps.store.db
          .prepare('UPDATE migration_plan SET backup_ref = ? WHERE id = ? AND workspace_id = ?')
          .run(refJson(parseBackupRef(plan.ref)), planId, workspaceId);
        planLink = { planId, linked: true };
      }
    } else if (kind === 'backup' && dangling === undefined) {
      // Any backup of the book covers a move that waits for its first commit, also the one made on the page or by the
      // timer (gap betr-1): it holds the whole book as it stands before anything is moved in, and the newest one holds it
      // best. Once a step was committed the one on record stays, also after a rollback or a discarded trial: a later
      // backup already holds moved records. `committedAt` in the reference says so and outlives both; the state of the
      // steps says it for a plan committed before that mark existed. A backup that is gone or damaged protects nothing,
      // so it gives way at any time, and one that cannot be restored takes no place.
      const plans = deps.store.db
        .prepare(
          `SELECT p.id, p.backup_ref AS ref, EXISTS (
              SELECT 1 FROM migration_step s WHERE s.workspace_id = p.workspace_id AND s.plan_id = p.id
                 AND (s.committed_at IS NOT NULL OR s.status IN ('committed','verified','diverged','rolled_back'))) AS moved
             FROM migration_plan p WHERE p.workspace_id = ? AND p.status IN ('planned','trial','live')`,
        )
        .all(workspaceId) as { id: string; ref: string | null; moved: 0 | 1 }[];
      for (const plan of plans) {
        const held = parseBackupRef(plan.ref);
        if (held !== null && (plan.moved === 1 || held.committedAt !== undefined) && backupBundleOnDisk(deps.store.db, workspaceId, held).ok) continue;
        deps.store.db
          .prepare('UPDATE migration_plan SET backup_ref = ? WHERE id = ? AND workspace_id = ?')
          .run(refJson(held), plan.id, workspaceId);
      }
    }
    // Said only to a seat that may read both directions of `ic_mirror_status`, and only of a backup (an export is no way back).
    const maySee = kind === 'backup' && (['read_sales', 'read_master_data'] as const).every((c) => capabilityFor(deps.store, workspaceId, deps.actor, c, deps.identitySource));
    const partnerItemsLeftOut = maySee ? icItemCount(deps.store.db, workspaceId) : 0;

    return ok({
      backupId,
      ...(partnerItemsLeftOut === 0 ? {} : { partnerItemsLeftOut }),
      artifactRef: finalDir,
      kind,
      format,
      status: 'complete',
      manifest,
      ...(dangling === undefined ? {} : { danglingReferences: dangling }),
      ...(planLink === undefined ? {} : { planLink }),
      ...(shadowUnread ? { warnings: [{ code: 'shadow_not_carried', workspaceId, reason: 'the payroll test file could not be read' }] } : {}),
    });
  } catch (e) {
    // Clean up the temp bundle; the row was never written, so nothing partial persists. A failure
    // AFTER the rename (the row's INSERT refused, e.g. SQLITE_BUSY_SNAPSHOT because a newer TILL
    // committed meanwhile, critic R1 F2) must not leave the published bundle either. Only a bundle
    // THIS call published is removed: when the rename itself failed because `finalDir` already exists
    // (an id collision, which only a sequence-id test book can produce), that directory is another
    // artifact's, and deleting it would destroy a backup (found by the cross-runtime measurement).
    try {
      rmSync(tmpDir, { recursive: true, force: true });
      if (published) rmSync(finalDir, { recursive: true, force: true });
    } catch {
      // best effort
    }
    const message = e instanceof Error ? e.message : String(e);
    if (isFsError(e)) return err('export_destination_unwritable', { message });
    throw e;
  }
}

function isFsError(e: unknown): boolean {
  if (typeof e !== 'object' || e === null) return false;
  const code = (e as { code?: unknown }).code;
  return typeof code === 'string' && ['EACCES', 'ENOSPC', 'EROFS', 'ENOENT', 'EPERM'].includes(code);
}

/**
 * Write a `.tillexport` jsonl_bundle: one `<table>.jsonl` per table, plus a `documents/<sha256>.<bin>`
 * copy of every blob for external readability. `scope`, when given, narrows WHICH tables are written; it
 * never narrows how faithfully each row is copied (spec §6b Fixed). `documents` is false for a caller whose copy leaves
 * out who paid (`copyWithoutPayers`): a Beleg names its buyer.
 */
function writeJsonlBundle(
  srcDb: Database.Database,
  srcWsId: string,
  destDir: string,
  scope: string[] | undefined,
  documents: boolean,
): { files: Record<string, { sha256: string; bytes: number }>; tables: TableManifest } {
  const files: Record<string, { sha256: string; bytes: number }> = {};
  const tables: TableManifest = {};
  const scopeSet = scope && scope.length > 0 ? new Set(scope) : undefined;

  const write = (table: string, rows: Row[]): void => {
    if (scopeSet !== undefined && !scopeSet.has(table)) return;
    const lines = rows
      .map((r) => {
        const out: Record<string, unknown> = {};
        for (const key of Object.keys(r)) {
          const v = r[key];
          out[key] = Buffer.isBuffer(v) ? { $b64: v.toString('base64') } : v;
        }
        return JSON.stringify(out);
      })
      .join('\n');
    const body = lines.length > 0 ? `${lines}\n` : '';
    const name = `${table}.jsonl`;
    writeFileSync(join(destDir, name), body);
    files[name] = { sha256: sha256Hex(body), bytes: Buffer.byteLength(body) };
    tables[table] = { rowCount: rows.length, sha256: sha256Hex(canonicalRows(rows)) };
  };

  write('workspace', srcDb.prepare('SELECT * FROM "workspace" WHERE id = ?').all(srcWsId) as Row[]);
  for (const table of snapshotTables(srcDb)) {
    const where = scopedWhere(srcDb, table, srcWsId);
    write(table, srcDb.prepare(`SELECT * FROM "${table}" WHERE ${where.clause} ORDER BY rowid`).all(...where.params) as Row[]);
  }

  // A documents/ folder for external readers: the authoritative copy is still the stored_file_blob row
  // above, so this is a convenience, not the restore source (spec §0a.1).
  const blobs = !documents ? [] : srcDb
    .prepare('SELECT sha256, content FROM "stored_file_blob" WHERE workspace_id = ?')
    .all(srcWsId) as { sha256: string; content: Buffer }[];
  if (blobs.length > 0) {
    mkdirSync(join(destDir, 'documents'), { recursive: true });
    for (const blob of blobs) {
      writeFileSync(join(destDir, 'documents', `${blob.sha256}.bin`), blob.content);
    }
  }
  return { files, tables };
}

/**
 * G04.2 read model. This workspace's artifacts, newest first, with the fields a history list shows.
 */
export function listBackups(
  deps: PortDeps,
  input: { workspaceId: string; kind?: string; status?: string },
): Result {
  const all = storedBackups(deps.store.db, input.workspaceId);
  // Optional filters (a G00 saved preset resolves to these at the api boundary, spec §6b). Both match exactly what the list
  // answers; an unknown value simply lists nothing rather than erroring.
  const asked = (wanted: string | undefined, is: string): boolean => typeof wanted !== 'string' || wanted.length === 0 || wanted === is;
  const rows = all.filter((r) => asked(input.kind, r.kind) && asked(input.status, r.state));
  // Lohn L2 (R-L33): `shadowCarried` only to a seat with both rights and only for a backup whose manifest records a
  // shadow file (the workspace had one when it was taken); every other row reads as today.
  const shadowSeat = holdsShadowRights(deps, input.workspaceId);
  const shadowCarriedOf = (ref: string): { shadowCarried: boolean } | Record<string, never> => {
    if (!shadowSeat) return {};
    const read = readBundleManifest(ref);
    if (!read.ok || read.manifest.payrollShadow === undefined) return {};
    return { shadowCarried: read.manifest.payrollShadow === 'carried' };
  };
  const backups = rows.map((r) => ({
    backupId: r.id,
    kind: r.kind,
    format: r.format,
    artifactRef: r.storage_ref,
    sha256: r.sha256,
    byteSize: r.byte_size,
    schemaVersion: r.schema_version,
    tillVersion: r.till_version,
    // A restore takes only a backup of this TILL's own generation (`verifyBackup`): said here, before anybody asks for one.
    restorable: isRestorable(r),
    lastWayBack: isLastWayBack(all, r),
    status: r.state,
    createdBy: r.created_by,
    createdAt: r.created_at,
    lastCheck: r.checked_at === null ? null : { at: r.checked_at, by: r.checked_by, result: r.check_result },
    ...shadowCarriedOf(r.storage_ref),
  }));
  // Counted from the newest way back, whatever this call filters or how far back a page looks.
  const last = newestWayBack(all, deps.clock.now());
  const entries = deps.store.db.prepare("SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ? AND status <> 'draft' AND created_at > ?").get(input.workspaceId, last?.created_at ?? '') as { n: number };
  return ok({ backups, unsaved: { entries: entries.n, since: last?.created_at ?? null } });
}

/** One row of the history with the state its file is in now. */
export interface StoredBackup {
  id: string;
  kind: string;
  format: string;
  storage_ref: string;
  sha256: string;
  byte_size: number;
  schema_version: number;
  till_version: string;
  status: string;
  created_by: string | null;
  created_at: string;
  checked_at: string | null;
  checked_by: string | null;
  check_result: string | null;
  /** The day the schedule made it for; null when somebody asked for it. */
  due_on: string | null;
  /** `status` as stored, or for a complete one what became of its file. */
  state: string;
}

/**
 * This workspace's history, newest first, each complete row held against the disk. THE ONE reading of a backup's state: the
 * list, the reminder, the set-up steps and a Vorschlag to delete one all ask it, so none of them counts a file that is gone.
 */
export function storedBackups(db: Database.Database, workspaceId: string): StoredBackup[] {
  const rows = db
    .prepare(
      `SELECT id, kind, format, storage_ref, sha256, byte_size, schema_version, till_version, status, created_by, created_at,
              checked_at, checked_by, check_result, due_on
         FROM backups WHERE workspace_id = ? ORDER BY created_at DESC, rowid DESC`,
    )
    .all(workspaceId) as Omit<StoredBackup, 'state'>[];
  return rows.map((r) => {
    const file = r.status === 'complete' ? bundleFileState(r.storage_ref) : 'there';
    return { ...r, state: file === 'there' ? r.status : file };
  });
}

/** The finding of a check: a row of the backup names a row that is not in it. */
const DANGLING = 'dangling_reference';
/** What a check finds that no TILL can put right; the two other refusals only name the TILL that takes the backup. */
const DAMAGED: ReadonlySet<string> = new Set(['backup_corrupt', 'unbalanced', DANGLING]);
const OTHER_TILL: ReadonlySet<string> = new Set(['incompatible_schema_version', SCHEMA_NEWER_THAN_RUNTIME]);

/** The artifact is there and no check found it damaged. */
export const isSound = (r: StoredBackup): boolean => r.state === 'complete' && !(r.check_result !== null && DAMAGED.has(r.check_result));
/** A sound backup: some TILL plays it back. */
export const isWayBack = (r: StoredBackup): boolean => r.kind === 'backup' && isSound(r);
/** Whether the schedule made a backup for this day. */
export const dayHasBackup = (db: Database.Database, workspaceId: string, dueOn: string): boolean =>
  db.prepare("SELECT 1 FROM backups WHERE workspace_id = ? AND due_on = ? AND kind = 'backup'").get(workspaceId, dueOn) !== undefined;
/** How far ahead of the clock a time may lie and still be believed. */
export const CLOCK_SLACK_MS = 86_400_000;
/**
 * The newest sound backup whose date can be believed. One dated further ahead was made while the clock was wrong: it says
 * nothing about its age, so it never makes a company look saved.
 */
export const newestWayBack = (all: readonly StoredBackup[], now: string): StoredBackup | undefined =>
  all.find((r) => isWayBack(r) && Date.parse(r.created_at) <= Date.parse(now) + CLOCK_SLACK_MS);
/** Of this TILL's own generation, as far as its row and its last check say. */
const playsHere = (r: StoredBackup): boolean => isRestorable(r) && !(r.check_result !== null && OTHER_TILL.has(r.check_result));
const isRestorable = (r: StoredBackup): boolean => r.kind === 'backup' && r.state === 'complete' && r.schema_version === SCHEMA_GENERATION;

/**
 * Does the company lose its last way back with this row? One this TILL plays back is the last when no other such is left; one
 * that needs another TILL is it only while there is neither.
 */
export function isLastWayBack(all: readonly StoredBackup[], row: StoredBackup): boolean {
  if (!isWayBack(row)) return false;
  return !all.some((r) => r.id !== row.id && isWayBack(r) && (playsHere(r) || !playsHere(row)));
}

/**
 * The same question at the moment of deleting, when an answer costs something: here the content decides, not what was once
 * recorded. Another backup counts only when its books are read now and are the recorded ones, and one with an old finding
 * that its books are damaged is still a way back when they are not. One sound other is enough, so as a rule one is read.
 */
function goesLast(all: readonly StoredBackup[], backupId: string): boolean {
  const row = all.find((r) => r.id === backupId);
  if (row === undefined) return false;
  const wayBack = isWayBack(row) || (row.kind === 'backup' && row.state === 'complete' && row.check_result === 'backup_corrupt' && booksIntact(row.storage_ref));
  return wayBack && !all.some((r) => r.id !== row.id && isWayBack(r) && (playsHere(r) || !playsHere(row)) && booksIntact(r.storage_ref));
}

/** What a Vorschlag to delete a backup says of it; undefined when this workspace holds none of that id. */
export function backupFacts(db: Database.Database, workspaceId: string, backupId: string): { kind: string; createdAt: string; status: string; restorable: boolean; lastWayBack: boolean } | undefined {
  const all = storedBackups(db, workspaceId);
  const r = all.find((x) => x.id === backupId);
  return r === undefined ? undefined : { kind: r.kind, createdAt: r.created_at, status: r.state, restorable: isRestorable(r), lastWayBack: isLastWayBack(all, r) };
}

/** Nothing is at this path. Any other trouble (no right to look) is none of that, and is thrown. */
const NOT_THERE: ReadonlySet<string> = new Set(['ENOENT', 'ENOTDIR']);
const codeOf = (e: unknown): string => String((e as { code?: unknown } | null)?.code ?? '');

/** Does a look at this path find something? A link that leads nowhere finds nothing. Trouble other than that is thrown. */
function foundAt(path: string): boolean {
  try {
    statSync(path);
    return true;
  } catch (e) {
    if (NOT_THERE.has(codeOf(e))) return false;
    throw e;
  }
}

/** The files a manifest names, read again only when the manifest changed: a list of a year holds hundreds of them. */
const manifestFiles = new Map<string, { stamp: string; files: [name: string, bytes: number | undefined][] | null }>();
function filesOf(source: string): [name: string, bytes: number | undefined][] | null {
  const seen = statSync(join(source, 'manifest.json'));
  const stamp = `${seen.ino}:${seen.size}:${seen.mtimeMs}`;
  const kept = manifestFiles.get(source);
  if (kept?.stamp === stamp) {
    accessSync(join(source, 'manifest.json'), constants.R_OK);
    return kept.files;
  }
  const read = readBundleManifest(source);
  // A backup without its books is none, whatever else its manifest names.
  const whole = read.ok && (read.manifest.format !== 'sqlite_snapshot' || read.manifest.files['data.sqlite'] !== undefined);
  const files = whole ? Object.entries(read.manifest.files).filter(([name]) => !isPayrollFile(name)).map(([name, meta]): [string, number | undefined] => [name, typeof meta?.bytes === 'number' ? meta.bytes : undefined]) : null;
  if (files !== null) manifestFiles.set(source, { stamp, files });
  return files;
}

export type BundleFileState = 'there' | 'missing' | 'incomplete' | 'unreadable';

/**
 * Is the bundle still on this computer, as far as a look tells without reading its books: its folder, its manifest and every
 * file the manifest names, at the recorded size. `missing`: it is not found at its recorded path. Whether it is gone, moved
 * or on a drive that is not plugged in, a path cannot tell, so nothing here says it is gone. `incomplete`: a part is gone and
 * the rest stands. `unreadable`: it is there and cannot be read,
 * or was cut short. That the content is the recorded one is for `check_backup` to say.
 *
 * The payroll file is left out for every caller: the books come back without it (R-L55), and a word about it would tell a seat
 * without the payroll rights that there is one.
 */
export function bundleFileState(source: string): BundleFileState {
  try {
    if (!foundAt(source)) return 'missing';
    const files = filesOf(source);
    if (files === null) return 'unreadable';
    for (const [name, bytes] of files) {
      const file = join(source, name);
      const seen = statSync(file);
      if (!seen.isFile() || (bytes !== undefined && seen.size !== bytes)) return 'unreadable';
      accessSync(file, constants.R_OK);
    }
    return 'there';
  } catch (e) {
    return NOT_THERE.has(codeOf(e)) ? 'incomplete' : 'unreadable';
  }
}

/** Why a bundle on disk is not the intact bundle its manifest describes. */
type BundleFault = { ok: false; reason: string; file?: string };

/**
 * Read a bundle's `manifest.json`, writing nothing. The first half of the one integrity check that
 * both `verifyBackup` and G18's pre-migration-backup gate (`backupBundleOnDisk`) run, so the two can
 * never disagree about what an intact bundle is.
 */
function readBundleManifest(source: string): { ok: true; manifest: ArtifactManifest } | BundleFault {
  if (source.length === 0 || !existsSync(source)) return { ok: false, reason: 'source_missing' };
  const manifestPath = join(source, 'manifest.json');
  if (!existsSync(manifestPath)) return { ok: false, reason: 'manifest_missing' };
  let manifest: ArtifactManifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as ArtifactManifest;
  } catch {
    return { ok: false, reason: 'manifest_unreadable' };
  }
  if (manifest === null || typeof manifest !== 'object' || manifest.files === null || typeof manifest.files !== 'object') {
    return { ok: false, reason: 'manifest_unreadable' };
  }
  return { ok: true, manifest };
}

/** What the bundle says the book in it is, to hold against what `backups` recorded. */
export function bookOfBundle(source: string): string | undefined {
  const read = readBundleManifest(source);
  return read.ok ? read.manifest.files['data.sqlite']?.sha256 : undefined;
}

/** The second half: every file the manifest names is present and re-hashes to the recorded value. */
function rehashBundleFiles(source: string, manifest: ArtifactManifest): { ok: true } | (BundleFault & { file: string }) {
  for (const [name, meta] of Object.entries(manifest.files)) {
    const filePath = join(source, name);
    if (!existsSync(filePath)) return { ok: false, reason: 'file_missing', file: name };
    let hash: string;
    try {
      hash = sha256Hex(readFileSync(filePath));
    } catch {
      return { ok: false, reason: 'file_unreadable', file: name }; // never the system's own words: they name the path (critic D3)
    }
    // A manifest changed by hand may hold nothing here: the file is then not what was recorded.
    if (hash !== (meta as { sha256?: string } | null)?.sha256) return { ok: false, reason: 'checksum_mismatch', file: name };
  }
  return { ok: true };
}

/** Reasons that say how a file can be reached, not what is in it. */
const OUT_OF_REACH: ReadonlySet<string> = new Set(['file_missing', 'file_unreadable']);

/** Every file of a bundle but the payroll file, which is not of the books (R-L55), against its recorded hash. */
const rehashBooks = (source: string, manifest: ArtifactManifest): ReturnType<typeof rehashBundleFiles> =>
  rehashBundleFiles(source, { ...manifest, files: Object.fromEntries(Object.entries(manifest.files).filter(([name]) => !isPayrollFile(name))) });

/** The books of a bundle can be read now and are what was recorded. */
function booksIntact(source: string): boolean {
  const read = readBundleManifest(source);
  return read.ok && rehashBooks(source, read.manifest).ok;
}

/** The books of a bundle that did not pass can be read, and are not what was recorded. */
function booksDamaged(source: string): boolean {
  const read = readBundleManifest(source);
  if (!read.ok) return false;
  const files = rehashBooks(source, read.manifest);
  if (!files.ok) return !OUT_OF_REACH.has(files.reason);
  // Every file is as recorded: the finding is then about the books themselves, or only about the payroll file.
  return Object.keys(read.manifest.files).some(isPayrollFile) ? rehashBundleFiles(source, read.manifest).ok : true;
}

/** What a migration plan keeps of its backup. `committedAt` is the first commit into the real books since, and is never taken back. */
export interface PlanBackupRef {
  readonly backupId: string;
  readonly sha256: string;
  readonly committedAt?: string;
}

/** The plan's `backup_ref`, or null when it is empty or not the writer's shape. */
export function parseBackupRef(value: string | null | undefined): PlanBackupRef | null {
  if (value === null || value === undefined) return null;
  let ref: { backupId?: unknown; sha256?: unknown; committedAt?: unknown } | null;
  try {
    ref = JSON.parse(value) as typeof ref;
  } catch {
    return null;
  }
  if (ref === null || typeof ref !== 'object' || typeof ref.backupId !== 'string' || typeof ref.sha256 !== 'string') return null;
  return { backupId: ref.backupId, sha256: ref.sha256, ...(typeof ref.committedAt === 'string' ? { committedAt: ref.committedAt } : {}) };
}

/** A step landed in the real books: from now on the backup on record is the state before the move (`createBackup`). */
export function markPlanCommitted(db: Database.Database, workspaceId: string, planId: string, now: string): void {
  const row = db.prepare('SELECT backup_ref AS ref FROM migration_plan WHERE id = ? AND workspace_id = ?').get(planId, workspaceId) as { ref: string | null } | undefined;
  const held = parseBackupRef(row?.ref);
  if (row === undefined || held === null || held.committedAt !== undefined) return;
  db.prepare('UPDATE migration_plan SET backup_ref = ? WHERE id = ? AND workspace_id = ?')
    .run(JSON.stringify({ ...(JSON.parse(row.ref as string) as object), committedAt: now }), planId, workspaceId);
}

/**
 * G18's pre-migration-backup gate, bound to the DISK rather than to a column. `backup_ref` on a
 * migration plan records that a backup was taken; this proves the backup is still THERE and intact:
 * the `backups` row exists in this workspace (§H-TENANT) as a complete `.tillbackup`, the bundle it
 * points at still has its manifest, every file re-hashes to the manifest, and the snapshot's hash is
 * the one the plan recorded. A bundle deleted, moved, truncated or torn by a crash after the row
 * committed answers `ok: false` with the reason, so the first live money-path commit is refused
 * instead of proceeding without the backup the gate exists to guarantee.
 */
export function backupBundleOnDisk(
  db: Database.Database,
  workspaceId: string,
  ref: { backupId: string; sha256: string },
): { ok: true } | BundleFault {
  const row = db
    .prepare('SELECT storage_ref, sha256, kind, status, check_result FROM backups WHERE id = ? AND workspace_id = ?')
    .get(ref.backupId, workspaceId) as { storage_ref: string; sha256: string; kind: string; status: string; check_result: string | null } | undefined;
  if (row === undefined) return { ok: false, reason: 'backup_row_missing' };
  if (row.kind !== 'backup' || row.status !== 'complete') return { ok: false, reason: 'backup_not_complete' };
  if (row.sha256 !== ref.sha256) return { ok: false, reason: 'backup_ref_mismatch' };
  // The bytes are whole and yet no restore takes them: a net with a hole is none. (`backup_corrupt` is asked of the disk below.)
  if (row.check_result === DANGLING || row.check_result === 'unbalanced') return { ok: false, reason: 'backup_cannot_be_restored' };
  const read = readBundleManifest(row.storage_ref);
  if (!read.ok) return read;
  const files = rehashBundleFiles(row.storage_ref, read.manifest);
  if (!files.ok) return files;
  if (read.manifest.files['data.sqlite']?.sha256 !== ref.sha256) return { ok: false, reason: 'snapshot_hash_mismatch' };
  return { ok: true };
}

/**
 * G04.3. Check a `.tillbackup`/`.tillexport` bundle without writing anything: per-file checksums, an
 * EXACT schema-version match (spec §0a.6), and a per-entry balance sanity-check. `source` is a bundle
 * directory path.
 */
export function verifyBackup(deps: PortDeps, input: { source: string }): Result {
  const source = String(input.source ?? '');
  const read = readBundleManifest(source);
  if (!read.ok) return err('backup_corrupt', { reason: read.reason });
  const manifest = read.manifest;

  if (manifest.schemaVersion !== SCHEMA_GENERATION) {
    return err('incompatible_schema_version', {
      artifactSchemaVersion: manifest.schemaVersion,
      currentSchemaVersion: SCHEMA_GENERATION,
    });
  }

  // Every file the manifest names must re-hash to the recorded value.
  const files = rehashBundleFiles(source, manifest);
  if (!files.ok) {
    // Which file it is only goes to a caller who may know of a payroll file; that the bundle is damaged, to everyone. Whichever
    // file it is: leaving out only that one would name it (critic C2). An agent asked in a book without members (an
    // environment's copy) would hold every right there, so it is not asked (C7).
    const judged = workspaceExists(deps, manifest.workspaceId) && (isProvisioned(deps.store, manifest.workspaceId) || !isGovernedSeat(deps.store, deps.actor));
    const silent = judged ? !holdsShadowRights(deps, manifest.workspaceId) : isGovernedSeat(deps.store, deps.actor);
    return err('backup_corrupt', { reason: files.reason, ...(silent ? {} : { file: files.file }) });
  }

  // A balance sanity-check, read-only. For a sqlite_snapshot open data.sqlite and re-foot every posted
  // entry; a jsonl_bundle reports the manifest's entry count without opening a queryable ledger.
  let entryCount = manifest.entryCount;
  let balanceOk = true;
  let dangling: DanglingReferences | undefined;
  let fingerprint: string | undefined;
  if (manifest.format === 'sqlite_snapshot') {
    const sqlitePath = join(source, 'data.sqlite');
    let snap: Database.Database;
    try {
      snap = openSnapshot(sqlitePath);
    } catch {
      return err('backup_corrupt', { reason: 'file_unreadable' }); // gone since it was hashed, or no file at all
    }
    try {
      // The snapshot FILE's own generation, not only the manifest's claim about it, is held to the
      // same EXACT match (spec §0a.6, critic R1 F6) before a single row is read or restored: a
      // snapshot a newer TILL wrote is the named refusal (`../store/generation.ts`); an older one
      // under a manifest that claims the current generation would load unmigrated rows.
      const snapshotGeneration = bookGenerationOf(snap);
      const newer = newerGenerationRefusal(snapshotGeneration, sqlitePath);
      if (newer !== null) return err(SCHEMA_NEWER_THAN_RUNTIME, { ...newer });
      if (snapshotGeneration !== SCHEMA_GENERATION) {
        return err('incompatible_schema_version', {
          artifactSchemaVersion: snapshotGeneration,
          currentSchemaVersion: SCHEMA_GENERATION,
          reason: 'snapshot_generation_mismatch',
        });
      }
      // The SHAPE, read from the snapshot FILE (spec §0c item 6): every table and column it holds
      // needs a place in the book a restore would load it into, or the load dies half-way with a raw
      // SQLITE_ERROR. The generation does not catch this: an additive column does not move it.
      // TILL's tables only (`isTillTable`): a tool's table the file may carry (a backup taken from a
      // Litestream book before the chokepoint existed) is not a table this book must hold. Such a
      // backup's manifest fingerprinted the whole file, tool tables included, and `fingerprintMatches`
      // accepts that too; what verify REPORTS is the TILL shape's fingerprint, the comparable form.
      const snapShape = schemaShapeOf(snap);
      fingerprint = schemaFingerprint(snapShape);
      if (manifest.schemaFingerprint !== undefined && !fingerprintMatches(manifest.schemaFingerprint, snap)) {
        return err('backup_corrupt', { reason: 'schema_fingerprint_mismatch' });
      }
      const gap = shapeGap(schemaShapeOf(deps.store.db), snapShape);
      if (!isEmptyGap(gap)) return err(SCHEMA_NEWER_THAN_RUNTIME, shapeNewerRefusal(gap, sqlitePath, manifest, fingerprint, deps.store.db));
      if (['journal_entry', 'journal_line'].some((t) => columnsOf(snap, t).length === 0)) return err('backup_corrupt', { reason: 'ledger_table_missing' });
      if (!structureSound(snap)) return err('backup_corrupt', { reason: 'structure_damaged' });
      dangling = danglingReferencesOf(snap);
      const check = footPostedEntries(snap);
      entryCount = check.entryCount;
      balanceOk = check.balanceOk;
    } finally {
      snap.close();
    }
  }

  return ok({
    // The path as the history spells it, so a caller finds this file among the backups it lists.
    source: resolve(source),
    schemaVersion: manifest.schemaVersion,
    tillVersion: manifest.tillVersion,
    entryCount,
    balanceOk,
    ...(dangling === undefined ? {} : { danglingReferences: dangling }),
    format: manifest.format,
    ...(fingerprint === undefined ? {} : { schemaFingerprint: fingerprint }),
    // D258: the snapshot's hash the per-file re-hash above just held to the manifest (a restore binds to it).
    ...(manifest.format === 'sqlite_snapshot' && manifest.files['data.sqlite'] !== undefined ? { snapshotSha256: manifest.files['data.sqlite'].sha256 } : {}),
  });
}

/**
 * The refusal for a snapshot whose SHAPE this installation cannot hold (spec §0c item 6). It rides the
 * existing `schema_newer_than_runtime` code on purpose: that is the code every face already names for
 * "a database file newer than the runtime opening it", the Studio already words it ("update TILL, the
 * file was not changed"), and the remedy is the same. `reason` tells it apart from a generation
 * refusal, and the payload names every table and column that has no place here.
 */
function shapeNewerRefusal(
  gap: { tables: readonly string[]; columns: readonly string[] },
  path: string,
  manifest: ArtifactManifest,
  backupFingerprint: string,
  target: Database.Database,
): Record<string, unknown> {
  const missing = [...gap.tables.map((t) => `table ${t}`), ...gap.columns.map((c) => `column ${c}`)];
  const listed = missing.length > 6 ? `${missing.slice(0, 6).join(', ')} and ${missing.length - 6} more` : missing.join(', ');
  return {
    reason: 'schema_shape_newer',
    bookGeneration: SCHEMA_GENERATION,
    buildGeneration: SCHEMA_GENERATION,
    path,
    partial: false,
    completed: false,
    unknownTables: gap.tables,
    unknownColumns: gap.columns,
    backupTillVersion: manifest.tillVersion,
    backupSchemaFingerprint: backupFingerprint,
    runtimeSchemaFingerprint: schemaFingerprint(schemaShapeOf(target)),
    message:
      `This backup was made by a newer TILL: it holds ${listed}, which this TILL does not know. ` +
      `Update TILL to restore it; a backup taken before that update restores here. The backup was not changed: ${path}`,
  };
}

export interface DanglingReferences {
  /** Rows that name a row the file does not hold. */
  readonly count: number;
  /** Where, by table and column: never a value (§H-TENANT, it could be another company's id). */
  readonly columns: readonly { readonly table: string; readonly column: string; readonly references: string }[];
}

/**
 * The rows of a snapshot that name a row of a table it carries, and that row is not in it: no TILL restores such a
 * file (the restore's own gates refuse it). Said when a backup is made and checked, so nobody learns it on the day it
 * is needed. A ONE-WAY finding: undefined means nothing was found from the file alone, never that a restore succeeds.
 * A reference into a table no backup carries (members, sign-ins) and one to a sibling workspace are not findings.
 */
function danglingReferencesOf(snap: Database.Database): DanglingReferences | undefined {
  const carried = new Set(snapshotTables(snap));
  let hits: { table: string; parent: string; fkid: number }[];
  try {
    hits = snap.pragma('foreign_key_check') as typeof hits;
  } catch {
    return undefined; // a foreign key of the file that leads nowhere SQLite can follow: the restore names it
  }
  const at = new Map<string, DanglingReferences['columns'][number]>();
  let count = 0;
  for (const hit of hits) {
    if (!carried.has(hit.table) || !(carried.has(hit.parent) || hit.parent === 'workspace')) continue;
    const column = (snap.pragma(`foreign_key_list("${hit.table}")`) as { id: number; seq: number; from: string }[]).find((f) => f.id === hit.fkid && f.seq === 0)?.from ?? '';
    if (columnKey(hit.table, column) in CROSS_WORKSPACE_REFERENCE_COLUMNS) continue;
    count += 1;
    at.set(columnKey(hit.table, column), { table: hit.table, column, references: hit.parent });
  }
  return count === 0 ? undefined : { count, columns: [...at.values()] };
}

/**
 * Whether the file's own index and page structure is sound. The restore reads through the file's indexes, so an index
 * that lacks a line would leave it out in silence. What a CHECK or NOT NULL rule says about a value is not asked here:
 * the load into the book holds every row to those.
 */
function structureSound(snap: Database.Database): boolean {
  // Every message is read: SQLite stops after 100 by itself, and a hundred others would hide the one that counts.
  const said = (snap.pragma('integrity_check(1000000000)') as { integrity_check: string }[]).map((r) => r.integrity_check);
  return said.every((line) => line === 'ok' || /^(CHECK constraint failed|(non-)?\w+ value in )/i.test(line));
}

/** Σbase_debit == Σbase_credit per POSTED entry. Returns the count and whether every entry balances. */
function footPostedEntries(db: Database.Database): { entryCount: number; balanceOk: boolean } {
  const entries = db.prepare("SELECT id FROM \"journal_entry\" WHERE status = 'posted'").all() as { id: string }[];
  for (const entry of entries) {
    const sums = db
      .prepare(
        'SELECT COALESCE(SUM(base_debit_minor),0) AS d, COALESCE(SUM(base_credit_minor),0) AS c FROM "journal_line" WHERE entry_id = ?',
      )
      .get(entry.id) as { d: number; c: number };
    if (sums.d !== sums.c) return { entryCount: entries.length, balanceOk: false };
  }
  return { entryCount: entries.length, balanceOk: true };
}

/**
 * G04.3. Restore a `.tillbackup` into a BRAND-NEW workspace. Agent-staged (P8): without `confirmed`, it
 * returns a plan and writes nothing. With `confirmed`, it composes `createWorkspace`, re-mints every id,
 * re-chains the audit log, and re-verifies balance + referential integrity before commit; any failure
 * rolls the whole transaction back and the new workspace never existed.
 */
export function restoreBackup(
  // Clause 5: the authority is required by type, so no caller loads a book without naming one (`CopyAuthority`).
  deps: PortDeps & { readonly copyAuthority: CopyAuthority },
  input: { source: string; newWorkspaceName?: string; confirmed?: boolean; idempotencyKey?: string; reason?: string; documentNumbers?: RestoreNumbersRule; agentPowers?: RestoreAgentPowersRule; agentPowerChoices?: unknown },
): Result {
  const source = String(input.source ?? '');
  // Left out, the proposed name is used (item 19). Given but empty it stays a mistake.
  const name = input.newWorkspaceName === undefined ? undefined : String(input.newWorkspaceName);
  if (name !== undefined && name.trim().length === 0) return err('invalid_input', { field: 'newWorkspaceName' });
  if (input.documentNumbers !== undefined && !RESTORE_NUMBERS_RULES.includes(input.documentNumbers)) {
    return err('invalid_input', { field: 'documentNumbers', allowed: [...RESTORE_NUMBERS_RULES] });
  }
  if (input.agentPowers !== undefined && !RESTORE_AGENT_POWERS_RULES.includes(input.agentPowers)) {
    return err('invalid_input', { field: 'agentPowers', allowed: [...RESTORE_AGENT_POWERS_RULES] });
  }
  if (input.agentPowerChoices !== undefined) {
    if (deps.governedSeat === true) return choicesHumanOnly();
    if (input.agentPowers === 'as_backup') return err('invalid_input', { field: 'agentPowerChoices', reason: 'agentPowers as_backup already says that all of them come back' });
  }

  // D258 (critic r1 #4, security review): FAIL CLOSED for a governed seat, before the bundle is read at all.
  // A bundle this book did not record is refused whatever its content, valid, corrupt or not a backup.
  const recorded = deps.governedSeat === true ? recordedBundleSha(deps.store.db, source) : undefined;
  if (deps.governedSeat === true && recorded === undefined) return foreignRestoreRefusal();

  // D258 (security review): one private copy is the only thing verified, hashed and loaded.
  const staged = stageBundle(source, recorded);
  if ('refusal' in staged) return staged.refusal;
  try {
    return restoreStaged(deps, input, staged.dir, name, recorded?.book, resolve(source));
  } finally {
    rmSync(staged.dir, { recursive: true, force: true });
  }
}

/** The restore proper, over the STAGED copy (`stageBundle`): verify, the seat binding, the plan, the load. */
function restoreStaged(
  deps: PortDeps,
  input: { confirmed?: boolean; idempotencyKey?: string; reason?: string; documentNumbers?: RestoreNumbersRule; agentPowers?: RestoreAgentPowersRule; agentPowerChoices?: unknown },
  staged: string,
  givenName: string | undefined,
  recordedSha: string | undefined,
  /** Where the bundle stands, as the history of its company spells it. */
  source: string,
): Result {
  // Pre-flight, all read-only and OUTSIDE any transaction, so a rejection here writes nothing.
  const verified = verifyBackup(deps, { source: staged });
  // backup_corrupt / incompatible_schema_version / schema_newer_than_runtime pass straight through.
  if (!verified.ok) return verified;
  if ((verified as { format?: string }).format !== 'sqlite_snapshot') {
    // A .tillexport optimises for external readability, not reconstruction (spec §0a.5 / §6b Fixed).
    return err('restore_source_not_backup', { format: (verified as { format?: string }).format });
  }
  // D258: the staged snapshot's OWN hash must be the snapshot this book recorded at that path, so a recorded
  // path whose files were swapped for another book's is refused, and what is loaded below is what was hashed.
  if (deps.governedSeat === true && sha256Hex(readFileSync(join(staged, 'data.sqlite'))) !== recordedSha) {
    return foreignRestoreRefusal();
  }

  // SR-C (A24 US-A24.85): a backup of a listed book needs every listed right, judged BEFORE the memo below (a refusal
  // inside it would be stored and answer the retry after the right is granted) and before the plan, which would
  // already tell the entry count. It answers before clause 5's step 0 on purpose (SR-C critic L1): for a non-holder its
  // reason (`no_member_list`, a plain refusal, `member_list_unresolved`) tells whether the book is on this install, but
  // step 0 already answers that same caller `copy_root_unresolved`, so nothing new leaks. A reorder must keep that true.
  const listRefusal = restoreListRefusal(deps, staged);
  if (listRefusal !== null) return listRefusal;

  const names = restoreNames(deps);
  const proposed = (): string | null => {
    const read = readBundleManifest(staged);
    return read.ok ? names.proposed(read.manifest.workspaceId, read.manifest.workspaceName, read.manifest.createdAt) : null;
  };
  // A caller who may not know the company names the copy itself: a proposal would tell them what it is called.
  const proposedName = proposed();
  const name = givenName ?? proposedName;
  if (name === null) return err('invalid_input', { field: 'newWorkspaceName' });

  // P8: an unconfirmed restore returns a plan and writes nothing (minting a workspace is a human act).
  if (input.confirmed !== true) {
    return ok({
      staged: true,
      plan: {
        newWorkspaceName: name,
        nameTaken: names.taken(name),
        ...(proposedName === null ? {} : { proposedName }),
        entryCount: (verified as { entryCount?: number }).entryCount ?? 0,
        schemaVersion: (verified as { schemaVersion?: number }).schemaVersion ?? SCHEMA_GENERATION,
        tillVersion: (verified as { tillVersion?: string }).tillVersion ?? TILL_VERSION,
      },
    });
  }

  // Clause 5's step 0 (re-cut 4.2) BEFORE the memo (coordinator, 20.12.2026): judged inside it, an agent's refusal was
  // stored under its key and answered a person's retry with the same key. D291: an agent that passed on a live
  // `access.agent_restore` grant carries it (and its reason) into the load, which records and seats it.
  const stepZero = restoreStepZeroOfBundle(deps, staged, input.reason);
  if ('ok' in stepZero) return stepZero;
  const agentRestore = stepZero.agentRestore === undefined ? undefined : { ...stepZero.agentRestore, reason: String(input.reason).trim() };
  // G04 item 17: where a series goes on is a person's to choose; an agent's restore follows the setting of the source.
  if (agentRestore !== undefined && input.documentNumbers !== undefined) {
    return err('human_only', { field: 'documentNumbers', reason: 'only a person chooses where the numbers go on', setting: RESTORE_NUMBERS_SETTING });
  }
  // G04 item 18: what the agent may do again is a person's to say; an agent that restores never says it, not even when asked.
  if (agentRestore !== undefined && input.agentPowers !== undefined) {
    return err('human_only', { field: 'agentPowers', reason: 'only a person decides what an agent may do again after a restore', setting: RESTORE_AGENT_POWERS_SETTING });
  }
  if (agentRestore !== undefined && input.agentPowerChoices !== undefined) return choicesHumanOnly();
  // A copy into an environment (`env_copy`) is the live company's and keeps everything: no rule, no list (critic F1).
  const powers = deps.copyAuthority?.kind === 'clause5' ? undefined : agentPowersRule(deps, staged, input, agentRestore !== undefined);
  if (typeof powers === 'object') return powers;
  const choices = input.agentPowerChoices === undefined ? undefined : choicesForBundle(deps, staged, input.agentPowerChoices);
  if (choices !== undefined && 'refusal' in choices) return choices.refusal;

  // Any later refusal of the load (`copy_unjudged`, a refused `createWorkspace`) is thrown out of the memo, never stored.
  // Lohn L2 (r7 LOW o): a shadow payroll file the bundle carries is STAGED inside the load and committed only after the
  // book transaction committed; every other way out discards it, so no salary file names a workspace that never existed.
  const staging: ShadowStaging = [];
  let loaded = false;
  const doRestore = successOnly((): Result => {
    loaded = true;
    const nameTaken = names.taken(name);
    const made = loadIntoNewWorkspace(deps, staged, name, staging, agentRestore, input.documentNumbers, powers, choices);
    // A person's restore proves the backup as much as a try does. A landscape copy is none: it restores a snapshot of its own.
    // An agent's restore writes in no book but the copy, and nobody writes in a company they could not try the backup of.
    if (made.ok && deps.copyAuthority?.kind === 'exempt' && agentRestore === undefined) {
      const listed = deps.store.db.prepare('SELECT id, workspace_id, sha256 FROM backups WHERE storage_ref = ?').get(source) as { id: string; workspace_id: string; sha256: string } | undefined;
      // The proof is of the backup the list recorded, not of whatever lies in its place.
      if (listed !== undefined && bookOfBundle(staged) === listed.sha256 && capabilityFor(deps.store, listed.workspace_id, deps.actor, 'manage_data_export', deps.identitySource)) recordBackupTry(deps, listed.workspace_id, listed.id, BACKUP_TRIED);
    }
    return made.ok ? { ...made, name, nameTaken } : made;
  });
  const discardAll = (): void => {
    for (const h of staging) h.discard();
  };
  let answer: Result;
  try {
    answer = restoreInBook(deps, input, doRestore);
  } catch (e) {
    discardAll();
    throw e;
  }
  if (!answer.ok) {
    discardAll();
    return answer;
  }
  if (staging.length === 0 && staging.unread !== true) return loaded ? answer : { ...answer, ...replayedShadow(deps, staged, answer, agentRestore) };
  if (deps.shadowStaging === 'caller') {
    deps.shadowHandles?.push(...staging);
    return answer;
  }
  const notCarried = (): Result => {
    discardAll();
    const workspaceId = (answer as { workspaceId?: string }).workspaceId;
    return { ...answer, shadowCarried: false, warnings: [{ code: 'shadow_not_carried', workspaceId }] } as Result;
  };
  // An enclosing transaction could still roll the book back: nothing is committed under it.
  if (staging.unread === true || deps.store.db.inTransaction) return notCarried();
  try {
    for (const h of staging) h.commit();
  } catch {
    // The file may stand although its directory could not be synced: only a file that did not land is not carried.
    if (!staging.every((h) => h.committed())) return notCarried();
  }
  return { ...answer, shadowCarried: true } as Result;
}

/** Whether the workspace had a payroll test file that its backup left out (the bundle's own manifest says so). */
function leftOutOf(bundle: string): boolean {
  const read = readBundleManifest(bundle);
  return read.ok && read.manifest.payrollShadow === 'not_carried';
}

/**
 * What a REPLAYED restore says about the shadow payroll file (the memo holds the book's answer only, the file lands
 * after it): the same seat and bundle rule as the first call, and whether the file of this bundle stands now. Asking
 * lands the staging file of a restore that was killed in between.
 */
function replayedShadow(deps: PortDeps, staged: string, answer: Result, agentRestore: AgentRestoreLoad | undefined): Partial<{ shadowCarried: boolean; warnings: unknown[] }> {
  const workspaceId = (answer as { workspaceId?: string }).workspaceId;
  const leftOut = leftOutOf(staged);
  if (workspaceId === undefined || deps.shadowCarry !== undefined || (!leftOut && !existsSync(join(staged, SHADOW_BUNDLE_NAME)))) return {};
  if (deps.store.db.prepare('SELECT 1 FROM workspace WHERE id = ?').get(workspaceId) === undefined) return {};
  const source = readBundleManifest(staged);
  if (!mayCarryShadow(deps, source.ok ? source.manifest.workspaceId : undefined, workspaceId, agentRestore)) return {};
  // Asked of the copy by what the bundle records, not by the bundle's file: that one may have gone bad since (critic C3), and
  // another company's bundle says nothing about this copy (D4).
  const sha = source.ok ? (source.manifest.files[SHADOW_BUNDLE_NAME]?.sha256 ?? source.manifest.stagedPayrollSha) : undefined;
  const came = typeof sha === 'string' && shadowOrUnread(() => shadowWasRestored(deps.store, workspaceId, sha)) === true;
  return came ? { shadowCarried: true } : { shadowCarried: false, warnings: [{ code: 'shadow_not_carried', workspaceId }] };
}

/** The book half of a restore: the memo or one transaction, with the pre-commit gate's throws translated. */
function restoreInBook(deps: PortDeps, input: { idempotencyKey?: string }, doRestore: () => Result): Result {
  try {
    if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
      const key = input.idempotencyKey;
      return answerMemoRefusal(() => deps.store.rememberIdempotent('_system', key, 'restore_backup', doRestore));
    }
    return answerMemoRefusal(() => deps.store.tx(doRestore));
  } catch (e) {
    // The pre-commit invariant gate throws to roll the transaction back; translate it OUTSIDE the tx.
    if (e instanceof RestoreInvariantError) return err('restore_invariant_failed', { ...e.detail, reason: e.reason });
    // A constraint the load broke (a global UNIQUE natural key the restore did not foresee) rolled the
    // whole transaction back; say so cleanly instead of escaping as an unexpected error.
    if (isConstraintError(e)) {
      return err('restore_invariant_failed', { reason: 'constraint_violation', message: e instanceof Error ? e.message : String(e) });
    }
    throw e;
  }
}

/**
 * SR-C (A24 US-A24.85): the restore's list rule. The list is read from the STAGED snapshot, the bundle's hash-checked
 * `data.sqlite` (its own `payroll.gl_detail` row, as it stood when the backup was taken), never from `manifest.json`:
 * deleting the book does not lift the guard on its older backups. Where the source book is on this install (the
 * restore's own clause 5 locator; an untyped direct engine call looks in this ledger only), its LIVE list is read too
 * and the union decides, the strictest answer wins (security review of `85aa5a995`): a book switched to `summary` after
 * the backup was taken guards that backup as well. The rights are judged there, in the book's member list. With no
 * member list to judge against (the book was deleted, or the bundle comes from another install) the snapshot's list
 * stands alone and only the file holder passes it: holding the file is holding its contents. Fails closed: a snapshot
 * that cannot be read refuses; a listed book whose ledger cannot be read refuses a caller who is not the holder.
 */
function restoreListRefusal(deps: PortDeps, staged: string): Result | null {
  // A landscape copy's own restore (authority `clause5`): clause 3 judged it at the copy-level gate (`landscape/copy.ts`).
  if (deps.copyAuthority?.kind === 'clause5') return null;
  let snapWsId: string | undefined;
  let snapList: readonly string[];
  try {
    const snap = openSnapshot(join(staged, 'data.sqlite'));
    try {
      snapWsId = (snap.prepare('SELECT id FROM "workspace"').get() as { id: string } | undefined)?.id;
      snapList = snapWsId === undefined ? [] : wholeCopyList(snap, snapWsId);
    } finally {
      snap.close();
    }
  } catch {
    // verifyBackup opened this file a moment ago; a failure now is not a reason to wave the restore through.
    return err('permission_denied', wholeCopyRefusalDetail('', WHOLE_COPY_RIGHTS, { reason: 'snapshot_unreadable' }));
  }
  if (snapWsId === undefined) return null;
  const bookId = snapWsId;
  const clause5 = deps.restoreClause5;
  // The api layer computed `fileHolder` with `isFileHolder` (an explicit `local_client`, the host's local-file grant, a
  // seat that is not governed); an untyped direct engine call acts as the person who holds the file, as step 0 does.
  const holder = clause5 === undefined || clause5.fileHolder;
  let root: ReturnType<RestoreClause5['locateRoot']>;
  if (clause5 === undefined) {
    root = deps.store.db.prepare('SELECT 1 FROM workspace WHERE id = ?').get(bookId) === undefined ? undefined : { dbPath: '', store: deps.store, workspaceId: bookId };
  } else {
    try {
      root = clause5.locateRoot(bookId);
    } catch (e) {
      root = { broken: `locate_failed: ${e instanceof Error ? e.message : String(e)}` };
    }
  }
  // No member list here: the snapshot's list stands alone (an empty one is today's restore).
  const noMemberList = (reason: string): Result | null =>
    snapList.length === 0 || holder ? null : err('permission_denied', wholeCopyRefusalDetail(bookId, snapList, { reason }));
  if (root === undefined) return noMemberList('no_member_list');
  if ('broken' in root) {
    if (root.undecided === undefined) return noMemberList('member_list_unresolved');
    // The book is on this install and has a member list; which one cannot be told. A listed right refuses then, the
    // file holder's included, as an unreadable list below. Two empty local lists prove nothing either: the root's own list
    // decides, so every ledger that could hold it is asked. Nothing listed in any of them (D278) is not newly refused.
    const live: readonly string[] = deps.store.db.prepare('SELECT 1 FROM workspace WHERE id = ?').get(bookId) === undefined ? [] : wholeCopyList(deps.store.db, bookId);
    const elsewhere = rightsListedInAny(root.undecided, holder);
    const listed = WHOLE_COPY_RIGHTS.filter((r) => snapList.includes(r) || live.includes(r) || elsewhere.includes(r));
    return listed.length === 0 ? null : err('permission_denied', wholeCopyRefusalDetail(bookId, listed, { reason: 'member_list_unresolved' }));
  }
  const at = root;
  let opened: { readonly db: Database.Database; close(): void } | undefined;
  try {
    if (at.store === undefined) opened = openLedgerReadOnly(at.dbPath);
    const where: Pick<SqliteStore, 'db'> = at.store ?? { db: (opened as { db: Database.Database }).db };
    if (where.db.prepare('SELECT 1 FROM workspace WHERE id = ?').get(at.workspaceId) === undefined) return noMemberList('no_member_list');
    // The union of the backup's list and the live book's, in the order a refusal names them.
    const live = wholeCopyList(where.db, at.workspaceId);
    const list = WHOLE_COPY_RIGHTS.filter((r) => snapList.includes(r) || live.includes(r));
    if (list.length === 0) return null;
    const missing = missingWholeCopyRights(where, at.workspaceId, deps.actor, list, deps.identitySource);
    return missing.length === 0 ? null : err('permission_denied', wholeCopyRefusalDetail(bookId, missing));
  } catch {
    // The live list could not be read: fail closed for a caller who is not the holder, whatever the snapshot says.
    return holder && snapList.length === 0 ? null : err('permission_denied', wholeCopyRefusalDetail(bookId, WHOLE_COPY_RIGHTS, { reason: 'member_list_unreadable' }));
  } finally {
    opened?.close();
  }
}

/**
 * The rights ANY book in these ledgers lists, for a copied book whose root cannot be told: the root has another id than the
 * copy, so no single book can be asked. A ledger that cannot be read counts as listing every right (fail closed), except
 * for the person who holds the file (`holder`): "cannot be read" is no evidence that it lists one (D278).
 */
export function rightsListedInAny(ledgers: readonly string[], holder: boolean): readonly string[] {
  const found = new Set<string>();
  for (const path of ledgers) {
    let opened: ReturnType<typeof openLedgerReadOnly> | undefined;
    try {
      opened = openLedgerReadOnly(path);
      for (const { id } of opened.db.prepare('SELECT id FROM workspace').all() as { id: string }[]) {
        for (const right of wholeCopyList(opened.db, id)) found.add(right);
      }
    } catch {
      if (!holder) return WHOLE_COPY_RIGHTS;
    } finally {
      opened?.close();
    }
  }
  return WHOLE_COPY_RIGHTS.filter((r) => found.has(r));
}

/** A SQLite constraint failure (`SQLITE_CONSTRAINT_*`) thrown by the driver. */
function isConstraintError(e: unknown): boolean {
  const code = typeof e === 'object' && e !== null ? (e as { code?: unknown }).code : undefined;
  return typeof code === 'string' && code.startsWith('SQLITE_CONSTRAINT');
}

class RestoreInvariantError extends Error {
  constructor(
    readonly reason: string,
    readonly detail: Readonly<Record<string, unknown>> = {},
  ) {
    super(reason);
    this.name = 'RestoreInvariantError';
  }
}

/**
 * The transactional core of restore. Composes `createWorkspace`, wipes the seeded scaffold, loads the
 * snapshot with every surrogate id re-minted and every reference sent through the id chokepoint
 * (`./idRemap.ts`, spec §0c), carries the audit chain (verified, then re-sealed), and runs the
 * invariant gate. It runs inside `store.tx` (via `rememberIdempotent` or directly), so it THROWS on an
 * invariant failure to roll everything back, and never returns `{ok:false}` after a write.
 */
function loadIntoNewWorkspace(deps: PortDeps, source: string, newWorkspaceName: string, shadowStaging: ShadowStaging = [], agentRestore?: AgentRestoreLoad, documentNumbers?: RestoreNumbersRule, agentPowers?: RestoreAgentPowersRule, choices?: ChoicesOfRestore): Result {
  // The copy writes `role_def`, `role_action_right`, `role_owner_bound` and the `access.*` settings of a NEW
  // workspace: it opens both gates by name (reason `restore`) for its own span and no longer (Verwaltung rebuild
  // point 2). A role keeps its id through the restore, so its owner bound is carried verbatim and the restored book's
  // roles stay exactly as fenced as the source's (critic V, P4).
  return withBothGates(deps.store, 'restore', () => loadIntoNewWorkspaceGated(deps, source, newWorkspaceName, shadowStaging, agentRestore, documentNumbers, agentPowers, choices));
}

/**
 * Step 0 of a restore (re-cut 4.2): the bundle's book is a copy of a book on this install when it has a root here.
 * The file holder passes (`file_holder`). Any other caller is judged in the ROOT ledger, with `via: 'restore'`, so a
 * governed seat is refused `person_only` (`governedPassage`: a restore is always a person's) and a non-holder needs an
 * active human owner seat of the root book. A bundle whose book is on no ledger here is an import: refused to a
 * non-holder (no root to judge in), passed to the holder (holding the file is the boundary). A broken chain refuses.
 * An untyped direct engine call (no `restoreClause5`) judges in this ledger only, as the person who holds the file.
 */
/** Clause 5 re-cut 4.1: open a root ledger READ-ONLY by path for the root judge (`judgeCopyInRootLedger`). */
export function openLedgerReadOnly(dbPath: string): { readonly db: Database.Database; close(): void } {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  return { db, close: () => db.close() };
}

/**
 * D291: what a passed step 0 tells the load. `agentRestore` is the live `access.agent_restore` grant a governed seat
 * passed on and its own seat there (M-1 / S1: the copy is seated from it), both read in the book whose setting it is
 * (absent for a person, and for every refusal).
 */
interface StepZeroPass {
  readonly agentRestore?: { readonly grant: AgentRestoreGrant; readonly seat: AgentRestoreSeat };
}

/** D291: the most a restore's reason may hold; the agent's reason lands verbatim in the copy's audit chain. */
export const RESTORE_REASON_MAX = 500;

/**
 * D291 (owner, 18.12.2026): a governed seat that passed step 0 passed on a live `access.agent_restore` grant, or not
 * at all. Its restore names a reason (1 to `RESTORE_REASON_MAX` characters) before anything is minted. A pass with no
 * grant to show for it is refused as today's step 0 refuses (fail closed: no path should reach it).
 */
function agentRestorePass(deps: PortDeps, grant: AgentRestoreGrant | null, seat: AgentRestoreSeat | null, reason: unknown): Result | StepZeroPass {
  if (!isGovernedSeat(deps.store, deps.actor)) return {};
  // No grant, or (M-1 / S1) no active seat of its own to seat the copy from: fail closed, today's refusal.
  if (grant === null || seat === null) return err('person_only', { reason: 'governed_seat', why: 'grants_access', setting: 'access.agent_setup', kind: 'workspace.copy_from' });
  return agentRestoreReasonRefusal(reason) ?? { agentRestore: { grant, seat } };
}

function restoreStepZero(deps: PortDeps, snapWsId: string, reason: unknown): Result | StepZeroPass {
  const clause5 = deps.restoreClause5;
  const ctx = makeContext(deps.store, {
    workspaceId: snapWsId,
    actor: deps.actor,
    clock: deps.clock,
    ids: deps.ids,
    ...(deps.identitySource !== undefined ? { identitySource: deps.identitySource } : {}),
    ...(clause5?.fileHolder === true ? { fileHolder: true } : {}),
    ...(clause5?.embedder === true ? { embedder: true } : {}),
  });
  if (clause5 === undefined) {
    // An untyped direct engine call (no host wired the restore's clause 5): today's step 0 in this ledger, where an
    // unprovisioned book is the file holder's unless the caller is served or a governed seat.
    if (deps.store.db.prepare('SELECT 1 FROM workspace WHERE id = ?').get(snapWsId) === undefined) return {};
    if (!isProvisioned(deps.store, snapWsId) && deps.identitySource !== 'served_subject' && !isGovernedSeat(deps.store, deps.actor)) return {};
    const judged = applyAccessChange(ctx, { kind: 'workspace.copy_from', source: snapWsId, via: 'restore' });
    return judged.ok ? agentRestorePass(deps, agentRestoreGrant(ctx), agentRestoreSeatOf(ctx), reason) : judged;
  }
  if (isFileHolder(ctx)) return {};
  let root: CopyRoot | { readonly broken: string } | undefined;
  try {
    root = clause5.locateRoot(snapWsId);
  } catch (e) {
    root = { broken: `locate_failed: ${e instanceof Error ? e.message : String(e)}` };
  }
  // An import (the book is on no ledger here): the holder passed above, a DECLARED embedder keeps today's import; every
  // other non-holder is refused, fail closed (an absent identity included: absent is unknown, never a holder).
  if (root === undefined) return isDeclaredEmbedder(ctx) ? {} : err('copy_root_unresolved', { workspaceId: snapWsId, reason: 'not_on_this_install', via: 'restore' });
  if ('broken' in root) return err('copy_root_unresolved', { workspaceId: snapWsId, reason: root.broken, via: 'restore' });
  // D291: the grant is read in the ROOT book, in the same read-only open as the judge, so what let the agent through
  // and what the copy's audit row names are one reading; so is the agent's own seat there (M-1 / S1), which seats it
  // in the copy.
  let grant: AgentRestoreGrant | null = null;
  let seat: AgentRestoreSeat | null = null;
  const refusal = judgeCopyInRootLedger(ctx, root, 'restore', openLedgerReadOnly, (inRoot) => {
    grant = agentRestoreGrant(inRoot);
    seat = agentRestoreSeatOf(inRoot);
  });
  return refusal ?? agentRestorePass(deps, grant, seat, reason);
}

/**
 * Step 0 for the `restore_backup` verb, before its memo: the book the staged snapshot carries, judged by
 * `restoreStepZero`. Only for the verb's own authority (`exempt`); a landscape copy (`clause5`) is judged by its copier's
 * judge in the load, and a load without an authority is refused there (`copy_unjudged`). A snapshot that names no book
 * has nothing to judge, as before.
 */
function restoreStepZeroOfBundle(deps: PortDeps, staged: string, reason: unknown): Result | StepZeroPass {
  if (deps.copyAuthority?.kind !== 'exempt') return {};
  const snap = openSnapshot(join(staged, 'data.sqlite'));
  let snapWsId: string | undefined;
  try {
    snapWsId = (snap.prepare('SELECT id FROM "workspace"').get() as { id: string } | undefined)?.id;
  } finally {
    snap.close();
  }
  return snapWsId === undefined ? {} : restoreStepZero(deps, snapWsId, reason);
}

/** D291: an agent restore that passed step 0, what the load records and (M-1 / S1) seats in the copy. */
interface AgentRestoreLoad {
  readonly grant: AgentRestoreGrant;
  readonly seat: AgentRestoreSeat;
  readonly reason: string;
}

function loadIntoNewWorkspaceGated(
  deps: PortDeps,
  source: string,
  newWorkspaceName: string,
  shadowStaging: ShadowStaging,
  agentRestore?: AgentRestoreLoad,
  documentNumbers?: RestoreNumbersRule,
  // Item 18; absent for a copy into an environment, which keeps the live book's.
  agentPowers?: RestoreAgentPowersRule,
  // Option C of item 18: the rights a person wants on, checked. Only translated here; they are applied after the commit.
  choices?: ChoicesOfRestore,
): Result {
  const db = deps.store.db;
  const snap = openSnapshot(join(source, 'data.sqlite'));
  try {
    // 0. Clause 5 (Verwaltung rebuild): a bundle whose source book is on this install is a copy of that book. It
    //    needs an active human owner of the source (with the source's `access.self_binding` on), judged in the
    //    source before anything is minted; an agent, the source's live `access.agent_restore` grant and its own
    //    active seat holding the restore right there (`agentRestoreRefusal`, D291 / D304). A bundle from elsewhere is today's case: holding the file is the boundary.
    const snapWsId = (snap.prepare('SELECT id FROM "workspace"').get() as { id: string } | undefined)?.id;
    // Clause 5 (critic V2): THE COPIER'S JUDGE, for the book this snapshot carries, before a row of it is read into this
    // database. Every caller names its authority (`restoreBackup` requires it by type); only an untyped direct call can
    // leave it out, and that is the restore verb's own rule, never a landscape copy.
    // Re-cut 4.2: no untyped fallback. A caller that names no authority is refused, never waved through.
    if (deps.copyAuthority === undefined) return err('copy_unjudged', { reason: 'the load names no authority (CopyAuthority)' });
    const authority: CopyAuthority = deps.copyAuthority;
    if (authority.kind === 'clause5') {
      if (snapWsId === undefined) return err('copy_unjudged', { clause: authority.clause, reason: 'the snapshot names no book to judge' });
      const refusal = judgeCopiedBook(authority, snapWsId, 'load');
      if (refusal !== null) return refusal;
    }
    // The `exempt` authority (the `restore_backup` verb): step 0 was judged before the memo (`restoreStepZeroOfBundle`).
    // 1. Compose A00 createWorkspace (NO idempotency key: this function owns the outer idempotency).
    //    M01/D111 (security review F2): thread `identitySource` so the D111 served-mode gate FIRES.
    //    A served stranger is DENIED here (createWorkspace returns permission_denied, which this
    //    function returns straight through, minting nothing); a served member is SEATED as the owner
    //    of the restored copy (the F6 seating), instead of the orphan an unthreaded deps produced. A
    //    local caller leaves it absent and is unaffected.
    const created = createWorkspace(
      { store: deps.store, clock: deps.clock, ids: deps.ids, actor: deps.actor, identitySource: deps.identitySource },
      { name: newWorkspaceName },
    );
    if (!created.ok) return created; // createWorkspace rejected before any G04 write; safe to return.
    const newWsId = (created as unknown as { workspaceId: string }).workspaceId;

    // 2. Defer FK enforcement to commit, so lines can load before entries and the wipe order is free.
    db.pragma('defer_foreign_keys = ON');

    // 3. Wipe the seeded scaffold wholesale (chart, genesis audit, audit_head) for the new workspace.
    //    journal_line first (before its parent entries), so a seeded posted entry (there are none on a
    //    fresh workspace, but be safe) could not trip the delete trigger.
    for (const table of loadOrder(snapshotTables(db))) {
      const where = scopedWhere(db, table, newWsId);
      db.prepare(`DELETE FROM "${table}" WHERE ${where.clause}`).run(...where.params);
    }

    const srcWsId = (snap.prepare('SELECT id FROM "workspace"').get() as { id: string } | undefined)?.id;
    if (srcWsId === undefined) throw new RestoreInvariantError('snapshot_missing_workspace');

    // 4. Pass one: mint a fresh id for every surrogate primary key across every loaded table and for
    //    every audit row, into the per-table maps (declared foreign keys resolve through these) AND the
    //    one chokepoint map every other reference resolves through (spec §0c item 2).
    const loaded = restoreLoadTables(snap);
    assertBundleClaimsNoForeignTable(db, snap, loaded, srcWsId);
    assertOwnedRowsNotLeftBehind(snap, srcWsId);
    const idMap = new Map<string, Map<string, string>>();
    const remap = new RestoreIdMap();
    remap.add('workspace', srcWsId, newWsId);
    for (const table of [...loaded, AUDIT_TABLE]) {
      const pk = surrogatePk(columnsOf(snap, table));
      if (pk === undefined) continue;
      const where = scopedWhere(snap, table, srcWsId);
      const map = new Map<string, string>();
      const rows = snap.prepare(`SELECT "${pk}" AS id FROM "${table}" WHERE ${where.clause}`).all(...where.params) as { id: string }[];
      for (const r of rows) {
        const minted = mintRestoredId(deps.ids, table, String(r.id), srcWsId, newWsId);
        map.set(String(r.id), minted);
        remap.add(table, String(r.id), minted);
      }
      idMap.set(table, map);
    }
    // A line or part taken out of a draft names no row, but the draft's history can bring it back (A10 US-A10.27):
    // it gets the copy's own id here, or an undo in the copy would insert it under the original's.
    if (loaded.includes('document_revision')) {
      for (const [table, id] of rowsOnlyInHistory(snap, srcWsId)) {
        if (idMap.get(table)?.has(id) !== true) remap.add(table, id, mintRestoredId(deps.ids, table, id, srcWsId, newWsId));
      }
    }

    // 5. Update the new workspace row from the snapshot (keeping the caller's chosen name).
    updateWorkspaceRow(db, snap, srcWsId, newWsId, remap);

    // 6. Pass two: load every scoped row with ids/FKs/workspace_id remapped and every other value sent
    //    through the chokepoint.
    const rowCtx: RestoreRowContext = { now: deps.clock.now(), keepSiblingLinks: deps.keepSiblingTestmandantLinks === true, leftOut: [], columnsLeftOut: new Set(), closingSteps: new Map(), ownStepsLeftAlone: 0, agentRightsOff: agentPowers === 'off' };
    // Ruling S6: an agent's restore takes the ledger from the bundle and the access state from the live source.
    const live = agentRestore === undefined ? undefined : new AgentRestoreRows(agentRestore.seat.state, deps.actor, rowCtx.now);
    const written = loaded.map((table) => ({ table, rows: loadTable(db, snap, table, srcWsId, newWsId, idMap, remap, rowCtx, live) }));
    // The history of the copy names rows of the copy (critic B2); mapped before the fence below, so it sees these values too.
    const leftOut = rowCtx.leftOut.map((r) => ({ ...r, before: String(remap.remapValue('workspace_setting', 'value_json', r.before)) }));
    if (live !== undefined) live.insertSource(db, newWsId, remap);
    // After the LAST table: a table without a workspace column is counted through its parent, which may load after it.
    for (const { table, rows } of written) if (rows > 0) assertRowsLandedInside(db, table, newWsId, rows);
    // 6a. D161.2: no portal link comes back live (see `portalGrantsAwaitHandover`). The count rides
    //     the result (critic F2), so the person learns that links wait for them instead of finding out
    //     from a customer whose link stopped working.
    const portalLinksAwaitingHandover = portalGrantsAwaitHandover(db, newWsId, rowCtx.now);

    // 6b. The copy never inherits an ON egress dial nor the source's stream epoch (critic R1-M2): the
    //     same rule env_copy applies to its copies (`sync/publishReset.ts` `resetPublishDial`), here in the
    //     restore's own transaction. Egress is consent, and a fresh epoch makes the fork a consumer was
    //     following VISIBLE (`sync/outbox.ts` `remintEpoch`, the seam this restore is named in).
    resetPublishDial(db, deps.ids, [newWsId]);

    // 6c. Item 18: what the agent may do on its own lands off and is named, by the rule of the source or of the person.
    const powers =
      agentPowers === undefined
        ? undefined
        : landAgentPowers({
            store: deps.store,
            bundle: snap,
            sourceWorkspaceId: srcWsId,
            workspaceId: newWsId,
            newId: (table, id) => idMap.get(table)?.get(id),
            ids: deps.ids,
            at: rowCtx.now,
            actor: deps.actor,
            rule: agentPowers,
          });

    // 7. Carry the audit chain: verify it at the source, re-seal it under the new identity only if it
    //    verified, carry the break otherwise (spec §0c item 4).
    const auditChain = carryAuditChain(db, snap, srcWsId, newWsId, idMap.get(AUDIT_TABLE) ?? new Map(), remap);

    // 8. The invariant gate, BEFORE commit. Any failure THROWS to roll the whole restore back.
    const fkViolations = db.pragma('foreign_key_check') as unknown[];
    if (fkViolations.length > 0) throw new RestoreInvariantError('referential_integrity');
    // `foreign_key_check` is satisfied by ANY row with the id, another workspace's included. THE
    // TENANT FENCE is at the chokepoint (critic R2-M2): every minted-shape value the chokepoint met in
    // a reference position and left unmapped, whatever column it sits in, must not name a row of
    // another workspace. The declared-FK check (critic R1-M3) stays behind it as a second line.
    assertUnmappedStayInside(db, remap, newWsId, srcWsId, loaded);
    assertReferencesStayInside(db, loaded, newWsId);
    for (const entry of db
      .prepare("SELECT id FROM \"journal_entry\" WHERE workspace_id = ? AND status = 'posted'")
      .all(newWsId) as { id: string }[]) {
      const sums = db
        .prepare(
          'SELECT COALESCE(SUM(base_debit_minor),0) AS d, COALESCE(SUM(base_credit_minor),0) AS c FROM "journal_line" WHERE entry_id = ?',
        )
        .get(entry.id) as { d: number; c: number };
      if (sums.d !== sums.c) throw new RestoreInvariantError('unbalanced_entry');
    }

    // 9. The restore is itself on record in the copy's chain (critic R1-L1), appended AFTER the carried
    //    rows through the one append path, so a verified copy still verifies and a broken one stays broken.
    //    Item 17: with it, which series go on behind the source's last number. A copy into an environment says nothing.
    const numbers = authority.kind === 'exempt' ? restoredNumbers(deps, source, srcWsId, newWsId, rowCtx.now, documentNumbers, (id) => idMap.get('cash_register')?.get(id)) : undefined;
    recordRestoreInChain(deps, newWsId, auditChain, agentRestore, numbers?.record, agentPowers);
    numbers?.apply();

    if (live !== undefined) recordReplacedSettings(deps, newWsId, live.replaced(), 'agent_restore: the value in force in the source book', rowCtx.now);
    recordReplacedSettings(deps, newWsId, leftOut, 'restore: set for another computer', rowCtx.now);
    if (powers !== undefined) recordReplacedSettings(deps, newWsId, powers.settings, 'restore: a right of the agent, off until a person switches it on', rowCtx.now);

    // 10. M-1 / rulings S1, S6: an agent restore never widens the agent. Its copy is seated here, in this transaction,
    //     after the restore row: the owner it acts for as owner and the agent in its source role, nothing more. A
    //     person's restore seats no one (D278: today's bytes).
    if (agentRestore !== undefined) seatAgentRestoreCopy(deps, newWsId, agentRestore);

    // 11. Lohn L2 (Q00 "The seam"): the shadow payroll file the bundle carries, for a seat with `hr.payroll` and
    //     `hr.sensitive` (`mayCarryShadow`), re-minted through the same chokepoint and STAGED; the caller commits it after the book transaction (`restoreStaged`).
    const carry = deps.shadowCarry;
    // Whatever is wrong with that file (unreadable, a newer TILL's, a broken audit chain), the BOOK is restored without
    // it and the answer says so (R-L55). One thing refuses the whole restore: a file of another workspace (§H-TENANT).
    const maySee = (): boolean => mayCarryShadow(deps, srcWsId, newWsId, agentRestore);
    if (carry === undefined && leftOutOf(source)) {
      // The backup itself left the file out: the restore says so too, to a seat that may know.
      if (maySee()) shadowStaging.unread = true;
    } else if (carry !== undefined || (existsSync(join(source, SHADOW_BUNDLE_NAME)) && maySee())) {
      const shadow = shadowOrUnread(() => (carry !== undefined ? carry.snapshot : shadowSnapshotFromFile(join(source, SHADOW_BUNDLE_NAME))));
      if (shadow !== null && shadow !== 'unread' && shadow.workspaceId !== srcWsId) throw new RestoreInvariantError('shadow_invalid', { message: 'the payroll file of another workspace' });
      const handle = shadow === null || shadow === 'unread' ? shadow : shadowOrUnread(() => shadowRestore(carry !== undefined ? carry.bookPath : deps.store, newWsId, remap, shadow));
      if (handle === 'unread') shadowStaging.unread = true;
      else if (handle !== null) shadowStaging.push(handle);
    }

    return ok({ workspaceId: newWsId, auditChain, portalLinksAwaitingHandover, ...(numbers === undefined ? {} : { documentNumbers: numbers.answer(numbers.mayListInCopy) }), ...settingsLeftOut(rowCtx), ...closingPeopleLeftOut(db, newWsId, rowCtx), ...(powers === undefined || powers.waits === 0 ? {} : { agentPowersOff: powers.waits }), ...(choices === undefined ? {} : { agentPowerChoices: { given: choices.given, on: choicesInCopy(db, newWsId, choices.on, (table, id) => idMap.get(table)?.get(id)) } satisfies RememberedChoices }), ...(live === undefined ? {} : live.answer()) });
  } catch (e) {
    // A value the chokepoint cannot resolve without guessing refuses the whole restore (spec §0c).
    if (e instanceof AmbiguousReferenceError) {
      throw new RestoreInvariantError('ambiguous_reference');
    }
    throw e;
  } finally {
    snap.close();
  }
}

/**
 * Item 18: how the agent's rights land. A person's word for this restore counts first, then the setting of the source
 * company on this install, then `off`. `as_backup` counts for a backup that company made itself: a file under its id from
 * somewhere else is only a file (critic F8). Under `ask` a person who said nothing is asked, before the memo, so the answer goes
 * through under the same key; a repeated call answers what it did, and nothing to decide is no question. An agent's restore
 * cannot answer, so it gets `off`.
 */
function agentPowersRule(deps: PortDeps, staged: string, input: { agentPowers?: RestoreAgentPowersRule; agentPowerChoices?: unknown; idempotencyKey?: string }, byAgent: boolean): RestoreAgentPowersRule | Result {
  if (input.agentPowers !== undefined) return input.agentPowers;
  // Right by right (option C): all of them land off, and the chosen ones are switched on afterwards by their own verbs.
  if (input.agentPowerChoices !== undefined) return 'off';
  const snap = openSnapshot(join(staged, 'data.sqlite'));
  try {
    const srcWsId = String((snap.prepare('SELECT id FROM "workspace"').get() as { id: string } | undefined)?.id ?? '');
    const rule = agentPowersSettingFor(deps, srcWsId, staged);
    if (rule !== 'ask') return rule;
    if (byAgent) return 'off';
    if (typeof input.idempotencyKey === 'string' && deps.store.recallIdempotent('_system', input.idempotencyKey, 'restore_backup') !== undefined) return 'off';
    const powers = agentPowersToDecide(deps.store, snap, srcWsId);
    return powers.length === 0 ? 'off' : err('agent_powers_to_decide', { field: 'agentPowers', allowed: [...RESTORE_AGENT_POWERS_RULES], count: powers.length, powers, setting: RESTORE_AGENT_POWERS_SETTING });
  } finally {
    snap.close();
  }
}

/** What the source company says about the agent's rights in THIS backup; `as_backup` only for one it made itself. */
function agentPowersSettingFor(deps: PortDeps, srcWsId: string, bundle: string): RestoreAgentPowersRule | 'ask' {
  const rule = settingOfSource(deps, srcWsId, RESTORE_AGENT_POWERS_SETTING);
  if (rule === 'as_backup') return madeBySource(deps, srcWsId, bundle) ? 'as_backup' : 'off';
  return rule === 'ask' ? 'ask' : 'off';
}

/**
 * `verify_backup {agentPowers: true}`: what a restore of this file would ask or do about the agent's rights, before anything is written. It passes the
 * gates the restore passes (`restoreStaged`, in its order), so it tells nobody what the restore would not tell them; the caller has
 * been held to be a person. `ctx` is the caller's, for what could be added.
 */
export function agentPowersOfBackup(deps: PortDeps, ctx: WorkspaceContext, input: { source: string; search?: unknown }): Result {
  if (input.search !== undefined && typeof input.search !== 'string') return err('invalid_input', { field: 'search' });
  const verified = verifyBackup(deps, { source: input.source });
  if (!verified.ok) return verified;
  if ((verified as { format?: string }).format !== 'sqlite_snapshot') return err('restore_source_not_backup', { format: (verified as { format?: string }).format });
  const listRefusal = restoreListRefusal(deps, input.source);
  if (listRefusal !== null) return listRefusal;
  const stepZero = restoreStepZeroOfBundle(deps, input.source, undefined);
  if ('ok' in stepZero) return stepZero;
  const snap = openSnapshot(join(input.source, 'data.sqlite'));
  try {
    const srcWsId = String((snap.prepare('SELECT id FROM "workspace"').get() as { id: string } | undefined)?.id ?? '');
    const powers = powersInBackup(deps.store, snap, srcWsId);
    const said = agentPowersSettingFor(deps, srcWsId, input.source);
    const rule = said === 'ask' && agentPowersToDecide(deps.store, snap, srcWsId).length === 0 ? 'off' : said;
    const added = rule === 'ask' ? addableInBackup(ctx, snap, srcWsId, powers, input.search ?? '') : { addable: [], more: 0 };
    return { ...verified, agentPowers: { rule, powers: powers.map((p) => ({ ...p, ...widerThanLanded(p) })), ...added } } as Result;
  } finally {
    snap.close();
  }
}

/** What a person may choose instead of a setting's value in the backup: all that gives the agent more than what lands. */
function widerThanLanded(p: { readonly kind: string; readonly ref: string; readonly was?: SettingValue }): { wider?: readonly SettingValue[] } {
  if (p.kind !== 'setting' || p.was === undefined) return {};
  const landed = landAgentPower(p.ref, JSON.stringify(p.was));
  const wider = widerValues(p.ref, (landed.off ? landed.value : p.was) ?? settingDef(p.ref)!.default);
  return wider === undefined ? {} : { wider };
}

/** The choices of one restore: as given, and the rights to switch on, still with the ids of the backup. */
type ChoicesOfRestore = { readonly given: string; readonly on: readonly Wanted[] };

const choicesHumanOnly = (): Result => err('human_only', { field: 'agentPowerChoices', reason: 'only a person decides what an agent may do again after a restore', setting: RESTORE_AGENT_POWERS_SETTING });

/** Item 18, option C: the choices held against the backup, before anything is written. */
function choicesForBundle(deps: PortDeps, staged: string, given: unknown): ChoicesOfRestore | { refusal: Result } {
  const snap = openSnapshot(join(staged, 'data.sqlite'));
  try {
    const srcWsId = String((snap.prepare('SELECT id FROM "workspace"').get() as { id: string } | undefined)?.id ?? '');
    const checked = checkPowerChoices(deps.store, snap, srcWsId, given);
    return 'refusal' in checked ? checked : { given: JSON.stringify(given), on: checked.on };
  } finally {
    snap.close();
  }
}

/** A setting of the company the backup was taken of, where that company is on this install and readable; else undefined. */
function settingOfSource(deps: PortDeps, srcWsId: string, key: string): unknown {
  return readSource(deps, srcWsId, (ctx) => getSetting(ctx, key));
}

/** Did the company the backup names, as it stands on this install, make exactly this backup? By the hash of the books it recorded. */
function madeBySource(deps: PortDeps, srcWsId: string, staged: string): boolean {
  const sha = sha256Hex(readFileSync(join(staged, 'data.sqlite')));
  const row = (ctx: WorkspaceContext): unknown => ctx.store.db.prepare("SELECT 1 FROM backups WHERE workspace_id = ? AND kind = 'backup' AND status = 'complete' AND sha256 = ?").get(ctx.workspaceId, sha);
  return readSource(deps, srcWsId, row) !== undefined;
}

/** Reads the company a backup names where it is on this install and readable; else undefined. */
function readSource<T>(deps: PortDeps, srcWsId: string, read: (ctx: WorkspaceContext) => T): T | undefined {
  let opened: ReturnType<typeof openLedgerReadOnly> | undefined;
  try {
    const clause5 = deps.restoreClause5;
    const root = clause5 === undefined ? (workspaceExists(deps, srcWsId) ? { dbPath: '', store: deps.store, workspaceId: srcWsId } : undefined) : clause5.locateRoot(srcWsId);
    if (root === undefined || 'broken' in root) return undefined;
    if (root.store === undefined) opened = openLedgerReadOnly(root.dbPath);
    const store = root.store ?? ({ db: opened!.db } as unknown as SqliteStore);
    return read(makeContext(store, { actor: deps.actor, clock: deps.clock, ids: deps.ids, workspaceId: root.workspaceId }));
  } catch {
    return undefined;
  } finally {
    opened?.close();
  }
}

/** The instant a bundle's manifest names, or null when it names no real one (a hand-edited manifest; critic F5). */
function realInstant(value: unknown): string | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(value)) return null;
  const at = new Date(value);
  // `Date` rolls 30 February over into March: the same second must come back.
  return Number.isNaN(at.getTime()) || at.toISOString().slice(0, 19) !== value.slice(0, 19) ? null : value;
}

/**
 * Item 17: the numbers of the copy against those the source has used by now (`./restoreNumbers.ts`). The source is the book
 * step 0 judged (`locateRoot`; an untyped direct call: this ledger). The file holder is told every series, anybody else
 * (a member, the agent, a token, a plugin) those whose list the engine's own check opens to them in both books.
 */
function restoredNumbers(
  deps: PortDeps,
  bundle: string,
  srcWsId: string,
  newWsId: string,
  now: string,
  override: RestoreNumbersRule | undefined,
  copyPlace: (registerId: string) => string | undefined,
): RestoreNumbersPlan & { readonly mayListInCopy: MayList } {
  const base = { actor: deps.actor, clock: deps.clock, ids: deps.ids };
  const copy = makeContext(deps.store, { ...base, workspaceId: newWsId, audit: makeAuditPort({ store: deps.store, workspaceId: newWsId, ids: deps.ids }) });
  const manifest = readBundleManifest(bundle);
  const taken = manifest.ok ? manifest.manifest.createdAt : undefined;
  const plan = (source: NumberSource): RestoreNumbersPlan =>
    planRestoreNumbers({
      copy,
      year: bookThisYear(copy, now),
      now,
      backupTakenAt: realInstant(taken),
      source,
      override,
      copyPlace,
    });
  const clause5 = deps.restoreClause5;
  const holder = clause5 === undefined ? !isGovernedSeat(deps.store, deps.actor) : clause5.fileHolder;
  const mayListIn =
    (book: WorkspaceContext): MayList =>
    (door) =>
      holder ||
      (requiredCapabilitiesFor(door, {}).every((c) => capabilityFor(book.store, book.workspaceId, deps.actor, c, deps.identitySource)) &&
        actionBlockRefusal(book, deps.actor, door) === null);
  let opened: ReturnType<typeof openLedgerReadOnly> | undefined;
  try {
    let source: NumberSource;
    try {
      const root = clause5 === undefined ? (workspaceExists(deps, srcWsId) ? { dbPath: '', store: deps.store, workspaceId: srcWsId } : undefined) : clause5.locateRoot(srcWsId);
      if (root === undefined) source = 'not_here';
      else if ('broken' in root) source = 'not_readable';
      else {
        if (root.store === undefined) opened = openLedgerReadOnly(root.dbPath);
        // Only `store.db` is read, as in `judgeCopyInRootLedger`.
        const store = root.store ?? ({ db: opened!.db } as unknown as SqliteStore);
        const ctx = makeContext(store, { ...base, workspaceId: root.workspaceId });
        source = { ctx, mayList: mayListIn(ctx) };
      }
    } catch {
      source = 'not_readable';
    }
    return { ...plan(source), mayListInCopy: mayListIn(copy) };
  } finally {
    opened?.close();
  }
}

/**
 * WHOSE A TABLE IS, IS TILL'S TO SAY, NEVER THE BUNDLE'S (instance roles critic H1, 22.12.2026). `restoreLoadTables` has to
 * read the snapshot's own schema (an older bundle knows fewer tables), and there one added `REFERENCES workspace(id)` makes
 * any table look like a company's. A crafted bundle so wrote `instance.admins`, the people who administer the whole
 * install, and could write the groups and their grants (`group_*`) the same way: the names and columns stay TILL's, so the
 * shape check passes, and the manifest's sha256 is a checksum, not a signature.
 *
 * So a table the LIVE schema gives to no workspace is never loaded, whatever the bundle declares. No table is named here: an
 * install-wide table added later is covered by being one. A bundle that brings rows of such a table was not written by
 * TILL and refuses whole (`table_of_no_workspace`); an empty one says nothing and is skipped by having no rows.
 */
function assertBundleClaimsNoForeignTable(live: Database.Database, snap: Database.Database, tables: readonly string[], srcWsId: string): void {
  for (const table of tables) {
    if (scopeInfoFor(live, table) !== undefined) continue;
    const where = scopedWhere(snap, table, srcWsId);
    if (snap.prepare(`SELECT 1 FROM "${table}" WHERE ${where.clause} LIMIT 1`).get(...where.params) !== undefined) {
      throw new RestoreInvariantError('table_of_no_workspace', { table });
    }
  }
}

/**
 * The other half: a table that IS a company's, but fenced through another column in the bundle than in TILL
 * (`journal_line` has no `workspace_id`). Every row written has to be the new workspace's by the LIVE schema.
 */
function assertRowsLandedInside(live: Database.Database, table: string, newWsId: string, written: number): void {
  const where = scopedWhere(live, table, newWsId);
  const { n } = live.prepare(`SELECT COUNT(*) AS n FROM "${table}" WHERE ${where.clause}`).get(...where.params) as { n: number };
  if (n < written) throw new RestoreInvariantError('row_outside_workspace', { table });
}

/**
 * RULING S6 (the re-cut of S1, a security invariant, no setting): what an agent's restore writes instead of the bundle's
 * rows. Three cuts, each before a row lands, so nothing the bundle says about access is ever in the copy:
 *
 *  1. The access tables (`ACCESS_STATE_TABLES`: roles, their blocks and owner bounds, the approval rules, the settings
 *     that live in a table of their own) are the source's rows, whole, also where the bundle is older than the table.
 *  2. EVERY `workspace_setting` row is the source's, or absent where the source stores none (ruling S14), but the
 *     keys the registry marks as facts of the books, which stay the bundle's (`isAccessStateSetting`).
 *  3. NOTHING RUNS BY ITSELF in the copy until a person says so, whatever the source says: the posture the agent dial has
 *     had since D103 (`agent_dial` is excluded from every restore). The scheduler's one switch lands off
 *     (`AUTOMATION_SCHEDULER_SETTING`, so a step added later is covered too), and so does each standing permission that
 *     acts without the scheduler (`STANDING_PERMISSIONS`). `switchedOff` counts them for the answer.
 */
class AgentRestoreRows {
  readonly switchedOff: Record<string, number> = {};
  constructor(
    private readonly state: AccessState,
    private readonly actor: string,
    private readonly now: string,
  ) {
    // The book's day, as `bookToday` cuts it: the copy keeps the source's `time.zone`, and no context of the copy stands yet.
    this.today = dayInZone(state.settings.find((r) => r['key'] === 'time.zone')?.['value_json'] === '"UTC"' ? 'UTC' : 'Europe/Zurich', now);
  }
  private readonly today: string;

  /** The bundle's rows of `table` that may land, as they land. */
  fromBundle(table: string, bundle: Row[]): Row[] {
    if (ACCESS_STATE_TABLES.includes(table)) {
      this.bundleTables.set(table, bundle);
      return [];
    }
    if (table === 'workspace_setting') {
      for (const r of bundle) if (isAccessStateSetting(String(r['key']))) this.replacedBy(String(r['key'])).before = String(r['value_json']);
      return bundle.filter((r) => !isAccessStateSetting(String(r['key'])));
    }
    return bundle.map((row) => this.asleep(table, row));
  }

  /** Cut 3: `row` as it lands, switched off and counted where it is a standing permission that was on. */
  private asleep(table: string, row: Row): Row {
    const next = STANDING_PERMISSIONS[table]?.(row, this.now, this.actor, this.today) ?? row;
    if (next !== row) this.switchedOff[table] = (this.switchedOff[table] ?? 0) + 1;
    return next;
  }

  /** Cuts 1 and 2: the source's rows, every value through the restore's one remap, so an id follows its row. */
  insertSource(db: Database.Database, newWsId: string, remap: RestoreIdMap): void {
    const scheduler = this.state.settings.find((r) => r['key'] === AUTOMATION_SCHEDULER_SETTING);
    if (scheduler?.['value_json'] !== '"off"') this.switchedOff[AUTOMATION_SCHEDULER_SETTING] = 1;
    const settings: Row[] = [
      ...this.state.settings.filter((r) => r !== scheduler),
      { workspace_id: newWsId, key: AUTOMATION_SCHEDULER_SETTING, value_json: '"off"', updated_at: this.now, updated_by: this.actor },
    ];
    for (const r of settings) this.replacedBy(String(r['key'])).after = String(r['value_json']);
    // O1 of the round 3 critic: the history of the copy names rows of the copy. Here and not where the history is written, so
    // the tenant fence sees both values too.
    const mapped = (v: string | null): string | null => (v === null ? null : String(remap.remapValue('workspace_setting', 'value_json', v)));
    for (const v of this.settings.values()) Object.assign(v, { before: mapped(v.before), after: mapped(v.after) });
    for (const [table, sourceRows] of [...Object.entries(this.state.tables), ['workspace_setting', settings] as const]) {
      const rows = sourceRows.map((row) => this.asleep(table, row));
      const known = new Set(columnsOf(db, table).map((c) => c.name));
      for (const row of rows) {
        const names = Object.keys(row);
        // A source ledger newer than this runtime holds something about access this runtime cannot say: fail closed.
        const unknown = names.find((n) => !known.has(n));
        if (unknown !== undefined) throw new RestoreInvariantError('access_state_unknown', { table, column: unknown });
        db.prepare(`INSERT INTO "${table}" (${names.map((n) => `"${n}"`).join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).run(
          ...names.map((n) => (n === 'workspace_id' ? newWsId : remap.remapValue(table, n, row[n] ?? null))),
        );
      }
    }
  }

  /** The keys whose stored value is not the bundle's: `before` the bundle's, `after` the source's (null: none stored). */
  replaced(): ReplacedSetting[] {
    return [...this.settings].map(([key, v]) => ({ key, ...v })).filter((v) => v.before !== v.after).sort((x, y) => (x.key < y.key ? -1 : 1));
  }

  /**
   * What the answer of an agent restore says about them: what lands off, and which settings the source replaced (N2 of the
   * round 2 critic: a rule set since the backup may not fit the older books, and a person has to know where to look).
   * `tablesFromSource`: the same for the rules that live in a table of their own and have no key (O2 of round 3).
   */
  answer(): { switchedOff: Record<string, number>; settingsFromSource: string[]; tablesFromSource: string[] } {
    return {
      switchedOff: this.switchedOff,
      settingsFromSource: this.replaced().map((r) => r.key).filter((k) => k !== AUTOMATION_SCHEDULER_SETTING),
      tablesFromSource: Object.keys(this.state.tables).filter((t) => this.differs(t)).sort(),
    };
  }

  /** Does the source say something else in `table` than the bundle? Read over the columns both have, without who and when. */
  private differs(table: string): boolean {
    const [was, is] = [this.bundleTables.get(table) ?? [], this.state.tables[table] ?? []];
    if (was.length !== is.length) return true;
    if (was.length === 0) return false;
    const shared = Object.keys(was[0]!).filter((c) => c in is[0]! && !['workspace_id', 'idempotency_key', 'updated_at', 'updated_by'].includes(c)).sort();
    const said = (rows: readonly Row[]): string => JSON.stringify(rows.map((row) => JSON.stringify(shared.map((c) => row[c] ?? null))).sort());
    return said(was) !== said(is);
  }

  private readonly bundleTables = new Map<string, Row[]>();

  private readonly settings = new Map<string, { before: string | null; after: string | null }>();

  private replacedBy(key: string): { before: string | null; after: string | null } {
    const held = this.settings.get(key) ?? { before: null, after: null };
    this.settings.set(key, held);
    return held;
  }
}

/**
 * Ruling S6 cut 3: each standing permission that acts without the scheduler, or that a person or an agent could drive by
 * hand, and what it looks like switched off (the row itself: already off).
 */
const STANDING_PERMISSIONS: Readonly<Record<string, (row: Row, now: string, actor: string, today: string) => Row>> = {
  // N04: a learned rule a person let book on its own.
  rule_autobook_grant: (row, now, actor) => (row['revoked_at'] != null || row['suspended_at'] != null ? row : { ...row, revoked_at: now, revoked_by: actor }),
  // G01: a firing acts as the person who wrote the rule.
  automation_rule: (row, now) => (Number(row['enabled']) === 1 && Number(row['archived']) !== 1 ? { ...row, enabled: 0, updated_at: now } : row),
  // N04 Dauerbuchung: `post` books on its own, `propose` leaves a Vorschlag for a person.
  vorlage_schedule: (row) => (row['status'] === 'active' && row['mode'] === 'post' ? { ...row, mode: 'propose', post_version_id: null } : row),
  // A12: a Serie generates, and may issue, as the person who set it up.
  recurring_schedule: (row, now) => (row['status'] === 'active' ? { ...row, status: 'paused', updated_at: now } : row),
  // D236: a recurring supplier bill.
  bill_series: (row, _now, _actor, today) => (row['status'] === 'active' ? { ...row, waiting_periods: waitingAfterPause(row), status: 'paused', paused_from: today, resumed_on: null } : row),
  // A firing that was running when the backup was taken: `retry_automation_run` would drive it as the rule's person.
  // One that waited for its day would act in the copy and in the original (US-G01.6).
  automation_run: (row, now) =>
    row['status'] === 'running' || row['status'] === 'waiting'
      ? { ...row, status: row['status'] === 'waiting' ? 'cancelled' : 'failed', error_code: 'restored_copy', finished_at: now }
      : row,
  // A09: the QR match books a payment without asking.
  qr_match_config: (row) => (Number(row['auto_apply']) === 1 ? { ...row, auto_apply: 0 } : row),
  // The managed bank channel: the consent belongs to the source book, which may have withdrawn it since.
  managed_connection: (row, now) => (row['state'] === 'retired' ? row : { ...row, state: 'retired', consent_ref: null, updated_at: now }),
  // A contact's consent that the agent grounds a draft on its books.
  contact: (row) => (Number(row['ledger_grounding_enabled']) === 1 ? { ...row, ledger_grounding_enabled: 0 } : row),
  // F05: a plugin calls verbs under the permissions a person granted it.
  plugin_manifests: (row, now) => (row['status'] === 'installed' ? { ...row, status: 'disabled', updated_at: now } : row),
};

/** What the answer says of the settings for another computer: their keys and names, or nothing when every one came along. */
function settingsLeftOut(ctx: RestoreRowContext): { settingsLeftOut?: { key: string; label: unknown }[] } {
  const named = [
    ...ctx.leftOut.map(({ key }) => ({ key, label: settingDef(key)?.label ?? key })),
    ...[...ctx.columnsLeftOut].map((key) => ({ key, label: COMPUTER_COLUMN_LABELS[key] })),
  ];
  return named.length === 0 ? {} : { settingsLeftOut: named };
}

/**
 * How many closing steps want a person again, because the one they had is not on this install; nothing when none does. A step of
 * a locked month or year is not one of them: nobody can be named there any more (`closing_assign`, `period_locked`).
 */
function closingPeopleLeftOut(db: Database.Database, wsId: string, ctx: RestoreRowContext): { closingPeopleLeftOut?: number } {
  const start = (db.prepare('SELECT fiscal_year_start AS s FROM workspace WHERE id = ?').get(wsId) as { s: string }).s;
  const locked = new Set(db.prepare('SELECT period FROM period_lock WHERE workspace_id = ?').pluck().all(wsId) as string[]);
  const open = (period: string): boolean => !locked.has(period) && !(MONTH_LABEL.test(period) && locked.has(fiscalYearOf(`${period}-31`, start)));
  const steps = [...ctx.closingSteps].filter(([step, lost]) => lost && open(String((JSON.parse(step) as unknown[])[0]))).length;
  const all = steps + ctx.ownStepsLeftAlone;
  return all === 0 ? {} : { closingPeopleLeftOut: all };
}

const MONTH_LABEL = /^\d{4}-\d{2}$/;

/** A setting that lands otherwise than the bundle has it (null: none stored). */
interface ReplacedSetting {
  readonly key: string;
  readonly before: string | null;
  readonly after: string | null;
}

/**
 * Ruling S6: each setting the source replaced (and the scheduler, off in every copy), and each one that stayed out because it was
 * set for another computer (K2), leaves a history row in the copy (`seat` system, the reason below)
 * and an `update` row on its chain, as every setting change does, so the history says why the value differs from the
 * last one the bundle recorded.
 */
function recordReplacedSettings(deps: PortDeps, newWsId: string, settings: readonly ReplacedSetting[], why: string, at: string): void {
  const insert = deps.store.db.prepare(
    `INSERT INTO workspace_setting_change (id, workspace_id, key, kind, old_value_json, new_value_json, reason, actor, at, seat)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'system')`,
  );
  for (const r of settings) {
    const reason =
      r.key === AUTOMATION_SCHEDULER_SETTING
        ? 'agent_restore: nothing runs by itself in the copy until a person says so'
        : why;
    insert.run(deps.ids.next('wsc'), newWsId, r.key, r.after === null ? 'reset' : 'set', r.before, r.after, reason, deps.actor, at);
    appendAuditLog({ store: deps.store, workspaceId: newWsId, ids: deps.ids }, { entityKind: 'workspace_setting', entityId: r.key, action: 'update', actor: deps.actor, at });
  }
}

/**
 * M-1 / rulings S1, S6 (a security invariant, no setting): seat an agent restore's copy through the one access writer
 * (`system.seat_agent_restore`). The roles and the access settings are already the source's own (`AgentRestoreRows`), so
 * the comparison after it is a belt that finds nothing: every right the agent holds in the copy, and every action open
 * to it, is one its seat in the source had (`AgentRestoreSeat`, read live at step 0). Either failing THROWS, so the whole
 * restore rolls back and nothing is minted (`agent_role_missing`, `agent_widened`).
 */
function seatAgentRestoreCopy(deps: PortDeps, newWsId: string, agent: AgentRestoreLoad): void {
  const ctx = makeContext(deps.store, {
    workspaceId: newWsId,
    actor: deps.actor,
    clock: deps.clock,
    ids: deps.ids,
    audit: makeAuditPort({ store: deps.store, workspaceId: newWsId, ids: deps.ids }),
  });
  const seated = applyAccessChange(ctx, {
    kind: 'system.seat_agent_restore',
    owner: agent.grant.actsFor,
    ownerExpiresOn: agent.grant.actsForExpiresOn,
    agentRole: agent.seat.role,
    agentExpiresOn: agent.seat.expiresOn,
    memberBounds: agent.seat.state.memberBounds,
  });
  if (!seated.ok) {
    const { ok: _ok, error, ...detail } = seated as unknown as { ok: false; error: string } & Record<string, unknown>;
    throw new RestoreInvariantError(error === 'agent_role_missing' ? 'agent_role_missing' : 'agent_seat_refused', { ...detail, refusal: error });
  }
  const widened = CAPABILITY_IDS.filter((c) => !agent.seat.rights.includes(c) && capabilityFor(deps.store, newWsId, deps.actor, c));
  const unblocked = agent.seat.blocks.filter((a) => actionBlockRefusal(ctx, deps.actor, a) === null);
  if (widened.length > 0 || unblocked.length > 0) throw new RestoreInvariantError('agent_widened', { role: agent.seat.role, rights: widened, actions: unblocked });
}

/** The audit log: loaded by `carryAuditChain`, never by the generic `loadTable`. */
const AUDIT_TABLE = 'audit_log';

/**
 * A journal line is its entry's company's (`OWNER_PARENT`), and only the rows the scope selects are read from a
 * backup. A bundle holds ONE company, so every row of such a table in the file must be selected: a line that hangs
 * on another company's entry, on a missing one or on none would otherwise simply not be restored, and the restore
 * would succeed one line short. A hand-edited bundle, or one written before the owner rule, can hold such a line.
 * It refuses the restore, `foreign_reference` on the owner column (never naming a value: §H-TENANT).
 *
 * `IS NOT TRUE`, never `NOT (...)`: SQLite allows a NULL id in a TEXT primary key, and one such parent row turns
 * `x IN (...)` into NULL for every row it does not match, which `NOT` leaves NULL and the line unseen.
 */
function assertOwnedRowsNotLeftBehind(snap: Database.Database, srcWsId: string): void {
  // Asked of the file, not of the tables the restore loads: one whose foreign keys were taken out has no scope and is not loaded.
  for (const [table, owner] of Object.entries(OWNER_PARENT)) {
    if (columnsOf(snap, table).length === 0) continue;
    const own = scopedWhere(snap, table, srcWsId);
    const left = snap.prepare(`SELECT 1 AS hit FROM "${table}" WHERE (${own.clause}) IS NOT TRUE LIMIT 1`).get(...own.params);
    if (left === undefined) continue;
    const references = foreignKeysOf(snap, table).find((f) => f.from === owner)?.table;
    throw new RestoreInvariantError('foreign_reference', { table, column: owner, ...(references === undefined ? {} : { references }) });
  }
}

/**
 * The foreign-reference gate (critic R1-M3). A declared foreign key the per-table maps do not resolve
 * falls through the chokepoint and lands VERBATIM, and `PRAGMA foreign_key_check` accepts any row with
 * that id, including one of ANOTHER workspace of this book. A hand-edited backup (the manifest sha256
 * is a checksum, not a signature) could so point a restored row into a neighbouring tenant: the probe's
 * copy held an entry reversing another tenant's posted entry, and that tenant could no longer reverse
 * its own (the one-reversal index is global).
 *
 * So every declared foreign key of every restored table, read from the schema's own metadata (no table
 * list: a table added later is covered by being restorable at all), must resolve to a row of the NEW
 * workspace: a reference to `workspace` is the new workspace itself, a reference to a workspace-scoped
 * table is a row inside the new workspace's scope (direct or through its FK chain, `scopedWhere`). A
 * reference to a table no workspace owns (a global catalogue) is existence only, which
 * `foreign_key_check` already holds. A failure refuses the restore, `restore_invariant_failed` with
 * reason `foreign_reference`, naming the table and column but never the foreign value (§H-TENANT: it
 * would name another tenant's row).
 */
function assertReferencesStayInside(db: Database.Database, tables: readonly string[], newWsId: string): void {
  for (const table of [...tables, 'workspace']) {
    const own = table === 'workspace' ? { clause: '"id" = ?', params: [newWsId] as unknown[] } : scopedWhere(db, table, newWsId);
    for (const fk of foreignKeysOf(db, table)) {
      const target = referenceScope(db, fk.table, newWsId);
      if (target === undefined) continue; // a global table: existence is foreign_key_check's
      const to = fk.to ?? surrogatePk(columnsOf(db, fk.table)) ?? 'id';
      const outside = db
        .prepare(
          `SELECT 1 AS hit FROM "${table}" AS __row WHERE ${own.clause} AND __row."${fk.from}" IS NOT NULL
             AND NOT EXISTS (SELECT 1 FROM "${fk.table}" WHERE "${fk.table}"."${to}" = __row."${fk.from}" AND ${target.clause}) LIMIT 1`,
        )
        .get(...own.params, ...target.params) as { hit: number } | undefined;
      if (outside !== undefined) {
        throw new RestoreInvariantError('foreign_reference', { table, column: fk.from, references: fk.table });
      }
    }
  }
}

/**
 * THE TENANT FENCE, at the chokepoint (critic R2-M2). The declared-FK check below reads the schema's
 * DECLARED keys, and a column that names a row without declaring it (149 such columns at the last
 * census, `capture_fields.capture_id` among them) crossed the tenant boundary exactly as R1-M3 did: a
 * hand-edited backup planted a field row on ANOTHER tenant's capture, and that tenant's own extract then
 * died on the global `capture_fields_live` index. Declaring one more foreign key would close that
 * instance only.
 *
 * So the fence reads what the chokepoint itself saw. Every value `RestoreIdMap.remapValue` met in a
 * reference position (a whole value, a JSON string, a token of a structured value, a declared FK the
 * per-table map did not resolve) that has the minted id shape and named no row of the backup is on its
 * `unmappedReferences` list. Each one that names an existing row OUTSIDE the new workspace refuses the
 * restore, `restore_invariant_failed` / `foreign_reference`, naming the table and column that held it
 * and the table it pointed into (never the value: §H-TENANT). "Outside" means a row of another
 * workspace (`workspace` itself, or any workspace-scoped table, through `scopedWhere`); a row of a table
 * no workspace owns is not a tenant's, and a value naming nothing is a dangling reference, not a
 * crossing. Three crossings are legitimate, and each is bounded:
 *
 *  - a column naming a SIBLING WORKSPACE, `CROSS_WORKSPACE_REFERENCE_COLUMNS` (G18's test mandate),
 *    exempt for the `workspace` table only;
 *  - a reference into a table the restore deliberately does NOT carry (the identity and operational
 *    tables, spec §0a.8b: a restored workspace is unprovisioned) whose row belongs to the SOURCE
 *    workspace. Nothing can re-map it, and beside the original it names the source's own row (the
 *    audit trail's `workspace_member` entities, measured by the gate worlds). A row of a table the
 *    restore DOES carry is never exempt: every one the backup holds was re-minted, so a value still
 *    naming one outside the new workspace was put there by hand;
 *  - the same in the AUDIT TRAIL, whichever workspace the row belongs to (critic X1, 22.12.2026). A copy's trail keeps the
 *    member ids of the FIRST book for good, so the backup of any restored copy was refused beside that book. A trail row
 *    is history and moves nothing: every reader of `audit_log` asks for one workspace and for the ids of its own rows.
 *
 * No table or column is named here: a table added later is fenced by being restorable at all.
 *
 * Exported for the fence's volume test (`test/data/restore-tenant-fence.test.mjs`); the restore is its
 * only production caller.
 */
export function assertUnmappedStayInside(
  db: Database.Database,
  remap: RestoreIdMap,
  newWsId: string,
  srcWsId: string,
  loaded: readonly string[],
): void {
  const refs = remap.unmappedReferences();
  if (refs.length === 0) return;
  // What a restore carries is TILL's to say too, never the bundle's (critic P1): a bundle that leaves a table out carries it all the same.
  const carried = new Set([...loaded, ...restoreLoadTables(db), AUDIT_TABLE]);
  // THE COST (critic R3-L1): one lookup per table, whatever the volume. The distinct tokens go into a
  // temp table ONCE, with the minted PREFIX each carries; per table, one query finds which of those
  // prefixes the table's ids carry at all (a primary-key range probe per prefix), and only tokens of a
  // carried prefix are joined against the table, once. A token whose prefix no table carries (the
  // `vbk_` run inside an idempotency key, measured as one per posted entry) costs nothing further. The
  // old shape ran an `IN` query per table per 400 tokens: 31 s at 100'000 tokens, inside the write lock.
  const tokens = new Map<string, string>(); // token -> its minted prefix
  for (const ref of refs) {
    const prefix = mintedPrefix(ref.token);
    if (prefix !== undefined) tokens.set(ref.token, prefix);
  }
  if (tokens.size === 0) return;
  const foreign = new Map<string, string>(); // token -> the table holding it outside the new workspace
  db.exec('CREATE TEMP TABLE IF NOT EXISTS g04_fence_token (g04_token TEXT PRIMARY KEY, g04_prefix TEXT NOT NULL) WITHOUT ROWID');
  db.exec('CREATE TEMP TABLE IF NOT EXISTS g04_fence_prefix (g04_prefix TEXT PRIMARY KEY, g04_lo TEXT NOT NULL, g04_hi TEXT NOT NULL) WITHOUT ROWID');
  try {
    db.exec('DELETE FROM temp.g04_fence_token; DELETE FROM temp.g04_fence_prefix');
    const putToken = db.prepare('INSERT INTO temp.g04_fence_token (g04_token, g04_prefix) VALUES (?, ?)');
    const putPrefix = db.prepare('INSERT OR IGNORE INTO temp.g04_fence_prefix (g04_prefix, g04_lo, g04_hi) VALUES (?, ?, ?)');
    for (const [token, prefix] of tokens) {
      putToken.run(token, prefix);
      // Every id of this prefix sorts in [prefix_, prefix`): `_` is 0x5F and the backtick 0x60.
      putPrefix.run(prefix, `${prefix}_`, `${prefix}\``);
    }
    for (const table of ['workspace', ...allTables(db)]) {
      if (table.startsWith('g04_fence_')) continue;
      const pk = table === 'workspace' ? 'id' : surrogatePk(columnsOf(db, table));
      if (pk === undefined) continue;
      const scope = referenceScope(db, table, newWsId);
      if (scope === undefined) continue; // a table no workspace owns: not a tenant's row
      const prefixes = (
        db
          .prepare(
            `SELECT p.g04_prefix AS prefix FROM temp.g04_fence_prefix AS p
              WHERE EXISTS (SELECT 1 FROM "${table}" WHERE "${pk}" >= p.g04_lo AND "${pk}" < p.g04_hi)`,
          )
          .all() as { prefix: string }[]
      ).map((r) => r.prefix);
      if (prefixes.length === 0) continue;
      const marks = prefixes.map(() => '?').join(', ');
      const join = `FROM temp.g04_fence_token AS k JOIN "${table}" ON "${table}"."${pk}" = k.g04_token WHERE k.g04_prefix IN (${marks})`;
      const hits = db.prepare(`SELECT k.g04_token AS id ${join}`).all(...prefixes) as { id: string }[];
      if (hits.length === 0) continue;
      const within = (clause: { clause: string; params: unknown[] }): Set<string> =>
        new Set((db.prepare(`SELECT k.g04_token AS id ${join} AND ${clause.clause}`).all(...prefixes, ...clause.params) as { id: string }[]).map((r) => r.id));
      const inside = within(scope);
      // A table the restore does not carry: its source-workspace rows are the by-design dangling kind.
      const sourceSide = table !== 'workspace' && !carried.has(table) ? within(scopedWhere(db, table, srcWsId)) : new Set<string>();
      for (const hit of hits) {
        if (inside.has(hit.id) || sourceSide.has(hit.id) || foreign.has(hit.id)) continue;
        foreign.set(hit.id, table);
      }
    }
  } finally {
    db.exec('DELETE FROM temp.g04_fence_token; DELETE FROM temp.g04_fence_prefix');
  }
  for (const ref of refs) {
    const into = foreign.get(ref.token);
    if (into === undefined) continue;
    if (into === 'workspace' && CROSS_WORKSPACE_REFERENCE_COLUMNS[columnKey(ref.table, ref.column)] !== undefined) continue;
    if (ref.table === AUDIT_TABLE && into !== 'workspace' && !carried.has(into)) continue;
    // A setting is the source's as it stands (S14), so it may name a row made after the backup: say which one to change.
    const setting =
      ref.table !== 'workspace_setting'
        ? undefined
        : (db.prepare('SELECT key FROM workspace_setting WHERE workspace_id = ? AND instr(value_json, ?) > 0 ORDER BY key').get(newWsId, ref.token) as { key: string } | undefined)?.key;
    throw new RestoreInvariantError('foreign_reference', { table: ref.table, column: ref.column, references: into, ...(setting === undefined ? {} : { setting }) });
  }
}

/** The minted prefix of a minted-shape token (`<prefix>_<suffix>`), the part before its last `_`. */
function mintedPrefix(token: string): string | undefined {
  const at = token.lastIndexOf('_');
  return at > 0 ? token.slice(0, at) : undefined;
}

/** The rows of `table` that belong to workspace `wsId`, or undefined for a table no workspace owns. */
function referenceScope(db: Database.Database, table: string, wsId: string): { clause: string; params: unknown[] } | undefined {
  if (table === 'workspace') return { clause: '"id" = ?', params: [wsId] };
  if (scopeInfoFor(db, table) === undefined) return undefined;
  return scopedWhere(db, table, wsId);
}

/**
 * Put the restore itself on record in the copy's audit chain (critic R1-L1). Every carried hash is new
 * (the identity is a hash input), so without this row nothing in the copy says it was re-sealed, or
 * from which head: an auditor holding the source's externally anchored head (A03, the OP4 archive) could
 * not tie the copy back to it. The row names the SOURCE anchor it was re-sealed from (the `audit_head`
 * hash the source stored, which is what an external anchor holds), the verdict, and the source row
 * count, as one JSON value in `entity_id`; it is `workspace` / `import` in the A03 vocabulary (a
 * workspace brought in from a backup), so every surface already words it.
 *
 * It goes through `appendAuditLog`, the one append path, which chains off the carried head. A verified
 * copy therefore still verifies; a chain carried broken stays broken (the append cannot mend an earlier
 * link, and it chains off the carried, mismatching head, so the anchor check fails as before).
 */
function recordRestoreInChain(
  deps: PortDeps,
  newWsId: string,
  chain: CarriedAuditChain,
  // D291: an agent restore under `access.agent_restore` adds the book owner it acts for (D304 point 4), the person who
  // switched the setting on and when, and the agent's reason; a person's restore writes exactly the row it wrote before.
  agent?: { readonly grant: AgentRestoreGrant; readonly reason: string },
  numbers?: RestoredNumbersRecord | null,
  agentPowers?: RestoreAgentPowersRule,
): void {
  appendAuditLog(
    { store: deps.store, workspaceId: newWsId, ids: deps.ids },
    {
      entityKind: 'workspace',
      entityId: JSON.stringify({
        restoredFrom: {
          chain: chain.verified ? 'verified' : 'broken',
          sourceHead: chain.sourceHeadHash,
          sourceRows: chain.rows,
          ...(chain.brokenAtRow === undefined ? {} : { brokenAtRow: chain.brokenAtRow }),
        },
        ...(agent === undefined
          ? {}
          : { agentRestore: { actsFor: agent.grant.actsFor, switchedOnBy: agent.grant.grantedBy, grantedAt: agent.grant.grantedAt, setting: 'access.agent_restore', reason: agent.reason } }),
        ...(numbers == null ? {} : { documentNumbers: numbers }),
        // Written only where a person kept them: the default is what every restored company starts with.
        ...(agentPowers === 'as_backup' ? { agentPowers } : {}),
      }),
      action: 'import',
      actor: deps.actor ?? 'system',
      at: deps.clock.now(),
    },
  );
}

/**
 * The tables a restore loads through `loadTable`, in load order: every scoped table of the snapshot
 * but the audit pair (carried by `carryAuditChain`) and the restore-excluded ones. Exported for the
 * list-free gate, which scans exactly what a restore wrote.
 */
export function restoreLoadTables(snap: Database.Database): string[] {
  return loadOrder(
    snapshotTables(snap).filter((t) => t !== AUDIT_TABLE && t !== 'audit_head' && !RESTORE_EXCLUDED_TABLES.has(t)),
  );
}

/**
 * N00 `env_copy`: a copied workspace that names ANOTHER workspace of the same source instance.
 *
 * A backup holds one workspace, so its restore can only re-map that workspace's own ids: a value naming
 * a DIFFERENT workspace (G18: `migration_plan.testmandant_workspace_id`, the plan's test mandate) is
 * cleared by a single restore (`RESTORE_ROW_TRANSFORMS`: beside the original it names the ORIGINAL's
 * Testmandant), and kept only for env_copy (`PortDeps.keepSiblingTestmandantLinks`). An instance copy restores EVERY workspace, one after the other, so once all of them exist
 * the copy knows where each source workspace went (`pairs`, source workspace id to target workspace
 * id) and sends the rows of `scope` through the SAME chokepoint again with exactly those pairs. Found by
 * the list-free gate over an env_copy target (30.09.2026). The audit chain is not touched (its content
 * is sealed; a cross-workspace audit entity would need a re-seal, and the gate would name it).
 * Returns how many cells changed. The caller holds the transaction and any trigger suspension.
 */
/**
 * A41.3 follow-ups: the cells `remapCopiedWorkspaceIds` never writes, whatever value they hold: a file's link and
 * every column of the receipt-assignment tables (the A41.3 SQL writer guard asserts this check precedes the write).
 */
export const REMAP_NEVER_WRITES: Readonly<Record<string, readonly string[] | '*'>> = {
  stored_file: ['entity_kind', 'entity_id'],
  beleg_assignment: '*',
  beleg_assignment_file: '*',
};

/** Is `table.column` a cell the workspace-id re-map must never write (`REMAP_NEVER_WRITES`)? */
export function remapNeverWrites(table: string, column: string): boolean {
  const cols = REMAP_NEVER_WRITES[table];
  return cols === '*' || (cols !== undefined && cols.includes(column));
}

export function remapCopiedWorkspaceIds(
  db: Database.Database,
  pairs: Readonly<Record<string, string>>,
  scope: readonly string[],
): number {
  const remap = new RestoreIdMap();
  for (const [source, target] of Object.entries(pairs)) remap.add('workspace', source, target);
  let changed = 0;
  for (const wsId of scope) {
    for (const table of restoreLoadTables(db)) {
      const names = columnsOf(db, table).map((c) => c.name);
      const where = scopedWhere(db, table, wsId);
      const rows = db.prepare(`SELECT rowid AS "__rowid", * FROM "${table}" WHERE ${where.clause}`).all(...where.params) as Row[];
      for (const row of rows) {
        for (const name of names) {
          const before = row[name];
          if (typeof before !== 'string') continue;
          const after = remap.remapValue(table, name, before);
          if (after === before) continue;
          // A41.3 follow-ups (code critic LOW a): this pass re-maps WORKSPACE ids only, so it never re-points a
          // receipt: a file's link (`stored_file.entity_kind` / `entity_id`) and the assignment tables are not
          // its to change. A cell there that would change is refused before the write (the copy rolls back).
          if (remapNeverWrites(table, name)) {
            throw new Error(`remapCopiedWorkspaceIds: ${table}.${name} is a receipt link or assignment, never re-mapped as a workspace id`);
          }
          db.prepare(`UPDATE "${table}" SET "${name}" = ? WHERE rowid = ?`).run(after, row['__rowid']);
          changed += 1;
        }
      }
    }
  }
  return changed;
}

/**
 * The restored id for one source surrogate id. An id DERIVED from the workspace id (it carries the
 * workspace id as one of its delimited tokens: `<prefix>:<workspaceId>`, the seeded G22 autostart
 * rules, `core/checklists/autostart.ts`) is RE-DERIVED under the new workspace id, so it keeps the
 * meaning the engine reads back out of it (the rule's template, a run's provenance) and stays unique
 * (the new workspace id is fresh); every other id is freshly minted.
 */
function mintRestoredId(ids: IdGen, table: string, sourceId: string, srcWsId: string, newWsId: string): string {
  const tokens: string[] = sourceId.match(/[A-Za-z0-9_-]+/g) ?? [];
  if (tokens.length > 1 && tokens.includes(srcWsId)) {
    return sourceId.replace(/[A-Za-z0-9_-]+/g, (t) => (t === srcWsId ? newWsId : t));
  }
  return ids.next(RESTORE_ID_PREFIX[table] ?? table);
}

/**
 * The tables whose restored ids carry ANOTHER table's prefix, each with its reason. A restored id is
 * otherwise minted under its own table's name.
 *
 * `stored_file_pending` (N02, critic round 2): a pending file's id BECOMES its `stored_file` id when its
 * Vorschlag is approved (`releasePendingFile`), so it is minted as a stored-file id and reads as one for
 * the life of the file.
 */
const RESTORE_ID_PREFIX: Readonly<Record<string, string>> = {
  stored_file_pending: 'stored_file',
};

/**
 * Copy the snapshot's workspace fields onto the freshly-minted workspace row, keeping id + chosen name.
 * Every copied value passes the chokepoint like any other restored value (a workspace default that
 * names one of its own rows follows that row).
 */
function updateWorkspaceRow(
  db: Database.Database,
  snap: Database.Database,
  srcWsId: string,
  newWsId: string,
  remap: RestoreIdMap,
): void {
  const srcRow = snap.prepare('SELECT * FROM "workspace" WHERE id = ?').get(srcWsId) as Row | undefined;
  if (srcRow === undefined) return;
  // The name stays the caller's choice; everything else (currency, fiscal year, vat config, created_at)
  // is the source's, so the restored books are configured identically.
  const cols = columnsOf(snap, 'workspace')
    .map((c) => c.name)
    .filter((n) => n !== 'id' && n !== 'name');
  if (cols.length === 0) return;
  db.prepare(`UPDATE "workspace" SET ${cols.map((c) => `"${c}" = ?`).join(', ')} WHERE id = ?`).run(
    ...cols.map((c) => remap.remapValue('workspace', c, srcRow[c] ?? null) ?? null),
    newWsId,
  );
}

/**
 * Insert every row of one scoped table into the live db. The tenant key becomes the new workspace, the
 * primary key and every declared foreign key resolve through their own table's map, and EVERY other
 * value goes through the one chokepoint (`RestoreIdMap.remapValue`, spec §0c): no column needs to be
 * named for its references to follow their rows. Returns how many rows it wrote.
 */
function loadTable(
  db: Database.Database,
  snap: Database.Database,
  table: string,
  srcWsId: string,
  newWsId: string,
  idMap: Map<string, Map<string, string>>,
  remap: RestoreIdMap,
  rowCtx: RestoreRowContext,
  /** Ruling S6: an agent's restore drops the bundle's access rows and switches standing permissions off (`AgentRestoreRows`). */
  live?: AgentRestoreRows,
): number {
  const cols = columnsOf(snap, table);
  const pk = surrogatePk(cols);
  const fks = new Map<string, FkMeta>();
  for (const fk of foreignKeysOf(snap, table)) fks.set(fk.from, fk);
  const where = scopedWhere(snap, table, srcWsId);
  // In the order they were written (critic G6): a counter over the install is given anew, and several readers go by write order.
  const select = `SELECT * FROM "${table}" WHERE ${where.clause}`;
  let ordered: Database.Statement;
  try {
    ordered = snap.prepare(`${select} ORDER BY rowid`);
  } catch {
    ordered = snap.prepare(select); // a table WITHOUT ROWID, which no TILL table is
  }
  // A text column takes text (critic G3): bytes that read the same are not equal to it for SQLite or for a comparison here, so a
  // locator, an id or a state written as bytes passed every check and was still used as the text it spells. Read as text before
  // anything looks at the row.
  const columnTypes = new Map(columnsOf(db, table).map((c) => [c.name, c.type.toUpperCase()]));
  const bundle = (ordered.all(...where.params) as Row[]).map((row) => {
    const bytes = Object.keys(row).filter((n) => Buffer.isBuffer(row[n]) && columnTypes.get(n) === 'TEXT');
    return bytes.length === 0 ? row : { ...row, ...Object.fromEntries(bytes.map((n) => [n, (row[n] as Buffer).toString('utf8')])) };
  });
  const rows = live === undefined ? bundle : live.fromBundle(table, bundle);
  if (rows.length === 0) return 0;

  const remapValue = (colName: string, value: unknown): unknown => {
    if (value === null || value === undefined) return null;
    if (colName === 'workspace_id') return newWsId;
    if (colName === pk) return idMap.get(table)?.get(String(value)) ?? value;
    const fk = fks.get(colName);
    if (fk !== undefined) {
      if (fk.table === 'workspace') return newWsId;
      const mapped = idMap.get(fk.table)?.get(String(value));
      if (mapped !== undefined) return mapped;
    }
    // THE CHOKEPOINT: every other value, whatever its column is called (money, timestamps and plain
    // text come back unchanged; a value naming a re-minted row comes back as the restored id).
    return remap.remapValue(table, colName, value);
  };

  const names = cols.map((c) => c.name);
  const added = (row: Row): string[] => Object.keys(row).filter((n) => !names.includes(n) && columnTypes.has(n));
  const statements = new Map<string, Database.Statement>();
  const insert = (row: Row): number => {
    // What the restore itself sets is written whether or not the bundle has the column (critic G1): a bundle from before it, or
    // one that left it out, never decides that a mark is missing.
    const columns = [...names, ...added(row)];
    const key = columns.join(',');
    let stmt = statements.get(key);
    if (stmt === undefined) {
      stmt = db.prepare(
        `INSERT INTO "${table}" (${columns.map((n) => `"${n}"`).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
      );
      statements.set(key, stmt);
    }
    return stmt.run(...columns.map((n) => row[n] ?? null)).changes;
  };
  const transform = RESTORE_ROW_TRANSFORMS[table];
  const sourceTransform = RESTORE_SOURCE_ROW_TRANSFORMS[table];
  let written = 0;
  for (const source of rows) {
    const row = sourceTransform === undefined ? source : sourceTransform(snap, source, rowCtx);
    if (row === null) continue; // a row the restore drops (see RESTORE_SOURCE_ROW_TRANSFORMS)
    const values: Row = {};
    for (const n of [...names, ...added(row)]) values[n] = remapValue(n, row[n]);
    written += insert(transform === undefined ? values : transform(db, values, rowCtx));
  }
  return written;
}

/** The document lines and parts a workspace's draft histories name (`document_revision`), stored now or taken out. */
function rowsOnlyInHistory(snap: Database.Database, srcWsId: string): [table: string, id: string][] {
  const ids = (sql: string): string[] => (snap.prepare(sql).all(srcWsId) as { id: string | null }[]).flatMap((r) => (typeof r.id === 'string' ? [r.id] : []));
  const from = (column: string, path: string, key: string): string[] =>
    ids(
      `SELECT DISTINCT json_extract(e.value, '$.${key}') AS id FROM document_revision r, json_each(CASE WHEN json_valid(r.${column}) THEN r.${column} ELSE '{}' END, '${path}') e
        WHERE r.workspace_id = ? AND e.type = 'object'`,
    );
  const named = (table: string, list: string[]): [string, string][] => [...new Set(list)].map((id) => [table, id]);
  return [
    ...named('document_line', [...from('state_json', '$.lines', 'id'), ...from('changes_json', '$', 'lineId')]),
    ...named('document_part', [...from('state_json', '$.parts', 'id'), ...from('changes_json', '$', 'partId')]),
  ];
}

/**
 * Per-table STATE rules a restored row needs before it lands (its references are already remapped by
 * the chokepoint). These are the only per-table entries left after the chokepoint retired
 * `RESTORE_NAMED_REFS` (spec §0c item 3), because what they express is not a reference:
 *
 * `ebics_connection` (A36 §4.2): a restored book is older than the bank's view of it, so an `active`
 * connection lands `bank_keys_changed` with its keys and pin KEPT: the reviewed bank-key confirm resumes
 * it, and whatever ZKB delivered after the snapshot comes back as gaps the owner fills from eBanking.
 * When the database already holds a live connection for the same subscriber (a restore beside the
 * original, the one-live-per-subscriber index of §4.5), the restored one lands `retired` with its key
 * locator cleared, so it can never feed or destroy the live connection's keys. The same for a locator any other
 * connection of the install holds, whatever the row says about bank and subscriber (instance roles critic F2, 22.12.2026):
 * the two are the bundle's word, and a space behind the host id made them another subscriber with the same key.
 *
 * `migration_map_template` (critic F1, G1, H1, paper `docs/planning/restore-recut-2212.md`): the one table that belongs to the
 * OPERATOR and crosses companies by design; its workspace column only says where it was made. A restored template is proposed
 * by itself in the restored company alone (`own_company_only`). Elsewhere a person applies it by name; saving what they
 * applied makes a template of their own. env_copy's rows are the live book's, not a bundle's, and stay as they are.
 *
 * `approval_decision` (critic F4): `seq` counts over the whole install, so the row takes the next one; the order is kept.
 *
 * `portal_grant` (F02/F03): `token_hash` is a GLOBAL unique key (a portal link resolves by the token
 * alone). Restored into an empty book, a grant keeps its hash, so the link the customer or vendor holds
 * can work on the new machine again once a person hands it over anew (D161.2: it lands a draft, see
 * `portalGrantsAwaitHandover`). Restored BESIDE the original, the same hash is already live: the
 * copy used to collide on the UNIQUE constraint and the whole restore died with a raw SQLite error
 * (found by the list-free gate, 30.09.2026). One link cannot open two workspaces, so the COPY's grant
 * lands revoked at the restore time, its hash replaced by a marker no token can hash to (a SHA-256 hex
 * digest never contains a colon); the original's link is untouched and the copy keeps the grant's
 * history (the revDSG access trail).
 *
 * `file_drop_link` (N02, critic F3): `token_hash` is GLOBAL unique too (the drop page resolves a link by
 * the token alone). A drop link is a one-time invitation of a day or so, never worth carrying into
 * another set of books, so EVERY restored link lands used at the restore time with its hash replaced by
 * the same colon marker: beside the original the copy no longer collides, and in an empty book no old
 * link opens the restored books. The receipt a used link brought stays where it was linked.
 */
/** A change record's JSON with a TILL locator (bare or as a minted reference) in `tokenRef` floored (critic F3). */
function floorTokenRefJson(json: unknown): unknown {
  if (typeof json !== 'string') return json;
  try {
    const parsed = JSON.parse(json) as Record<string, unknown>;
    const ref = parsed['tokenRef'];
    if (typeof ref === 'string' && /^(?:keychain:till-settlement-feed\/)?stl-[0-9a-f]{8,64}$/.test(ref)) {
      return JSON.stringify({ ...parsed, tokenRef: 'restored-copy' });
    }
    return json;
  } catch {
    return json;
  }
}

interface RestoreRowContext {
  /** The restore's own time (the clock of the restoring runtime). */
  readonly now: string;
  /** env_copy only: keep the Testmandant links for its re-point and sweep (`PortDeps`). */
  readonly keepSiblingLinks: boolean;
  /** The settings for another computer that did not come along (`landComputerSetting`), in the order met. */
  readonly leftOut: ReplacedSetting[];
  /** The same for what is no setting but a column (`COMPUTER_COLUMN_LABELS`), each named once. */
  readonly columnsLeftOut: Set<ComputerColumn>;
  /** Each closing step (period and step) with a row, and whether its newest row lost its person (`closing_assignment`). */
  readonly closingSteps: Map<string, boolean>;
  /** The company's own checklist steps that lost the person planned for them (`checklist_own_step`). */
  ownStepsLeftAlone: number;
  /** Item 18: what acts without a person comes back off (`restoredPowers.ts`). */
  readonly agentRightsOff: boolean;
}

/**
 * What a row, not a setting, says about the computer it was made on, and what reaches a server with nobody asking (critic B1,
 * B5; G04 item 16). The transforms below take it out of a restored company; the answer names it by these labels. The columns
 * that name a place and were judged are held to the schema by `test/data/restore-computer-settings.test.mjs`.
 */
const COMPUTER_COLUMN_LABELS = {
  'mail_account.store_path': { en: 'Mail folder', 'de-CH': 'Mail-Ordner' },
  'runtime_selection.gguf_path': { en: 'Own language model', 'de-CH': 'Eigenes Sprachmodell' },
  'ebics_connection.auto_sync_mode': { en: 'Automatic bank fetch', 'de-CH': 'Automatischer Bankabruf' },
} as const;
type ComputerColumn = keyof typeof COMPUTER_COLUMN_LABELS;

const userHere = (db: Database.Database, id: unknown): boolean => db.prepare('SELECT 1 FROM user WHERE id = ?').get(id) !== undefined;

const RESTORE_ROW_TRANSFORMS: Readonly<Record<string, (db: Database.Database, row: Row, ctx: RestoreRowContext) => Row>> = {
  // G12 (owner decision 11.10.2026): a restored plan does not own the Testmandant its link names. Beside
  // the original that sandbox is the ORIGINAL's, and in an empty book it does not exist. So the link is
  // cleared, and what only existed because a trial ran is reset with it: `trial` goes back to `planned`
  // and a `trial_loaded`/`checked` step back to `mapped` (`migration/trialReset.ts`), after ANY restore,
  // a disaster recovery included. Maps and checks survive; `live`, `closed` and `abandoned` keep their
  // status. The chokepoint saw the value before this runs, which is why the column stays on
  // `CROSS_WORKSPACE_REFERENCE_COLUMNS`. env_copy keeps the link and re-points it instead.
  migration_plan: (_db, row, ctx) => (ctx.keepSiblingLinks ? row : planRowWithoutLink(row)),
  migration_map_template: (_db, row, ctx) => (ctx.keepSiblingLinks ? row : { ...row, own_company_only: 1 }),
  approval_decision: (_db, row) => ({ ...row, seq: null }),
  // US-A12.29: a copy never mails a customer by itself, beside the original least of all. The switch stays visible, and nobody stands
  // behind it until a person of this copy turns it on again.
  recurring_schedule: (_db, row) => ({ ...row, auto_send_by: null }),
  vorlage_schedule: (db, row, ctx) => (ctx.agentRightsOff ? landSchedule(db, row) : row),
  // The person of a closing step (G22 §11.5) is a `user` of the install, and a bundle never carries those. On another install
  // they do not exist: the step keeps its date and lands with nobody, a value the column has, and the answer counts it. Beside
  // the original the person stays: the page names members of the company only, and does so again once they are invited.
  closing_assignment: (db, row, ctx) => {
    const lost = row['user_id'] != null && !userHere(db, row['user_id']);
    ctx.closingSteps.set(JSON.stringify([row['period'], row['step_id']]), lost);
    return lost ? { ...row, user_id: null } : row;
  },
  // The person of a step of the company's own (G22 §13), in the plan and as a list asked it: the same rule, counted once, in the plan.
  checklist_own_step: (db, row, ctx) => {
    if (row['user_id'] == null || userHere(db, row['user_id'])) return row;
    if (row['removed_at'] === null) ctx.ownStepsLeftAlone += 1;
    return { ...row, user_id: null };
  },
  checklist_run_own_step: (db, row) => (row['user_id'] == null || userHere(db, row['user_id']) ? row : { ...row, user_id: null }),
  // Critic B1: a bundle named any folder here, and an agent read files in it as mail and wrote its Drafts there. The account
  // comes back without a folder (`''`, which the adapters never resolve) until a person connects it again (`mail_connect`).
  mail_account: (_db, row, ctx) => {
    if (ctx.keepSiblingLinks || row['store_path'] === '') return row;
    ctx.columnsLeftOut.add('mail_account.store_path');
    return { ...row, store_path: '' };
  },
  portal_grant: (db, row, ctx) => {
    const taken = db.prepare('SELECT 1 AS taken FROM portal_grant WHERE token_hash = ? LIMIT 1').get(row['token_hash']) as
      | { taken: number }
      | undefined;
    if (taken === undefined) return row;
    return { ...row, token_hash: `restored-copy:${String(row['id'])}`, revoked_at: row['revoked_at'] ?? ctx.now, updated_at: ctx.now };
  },
  file_drop_link: (_db, row, ctx) => ({
    ...row,
    token_hash: `restored-copy:${String(row['id'])}`,
    used_at: row['used_at'] ?? ctx.now,
    used_by: row['used_by'] ?? 'restore',
    memo_scrubbed: 1,
  }),
  // D213 R2: a paste link is a ten-minute invitation, never worth carrying into another set of books, and its
  // token_hash is GLOBAL unique (the page finds the session by the token alone): every restored session lands
  // closed, its hash replaced by the colon marker no token hashes to, as a drop link. An open one is expired at
  // the restore time rather than marked used: `used_at` records a real paste (the binding of its locator to
  // the address it was pasted for), so a restore never invents one.
  // Security review (second round): a restore never carries a BINDING either. The locator is rewritten to a
  // value no Keychain item and no minted reference can have, and the row lands consumed, so a backup can never
  // let a non-owner in the restored books name the original's pasted token.
  // D213 R2 (security review, third round): a restored source names no token. Its token_ref (a locator, or a
  // reference to a vault entry or another book's pasted item) and the address it was bound to are nulled, as
  // the landscape secret floor does for a copy: the restored books pull nothing and delete nothing of the
  // original's until a person saves the token again.
  settlement_source: (_db, row) => ({ ...row, token_ref: null, token_address: null }),
  // Critic F3: the source's change history names the locators of TILL's own Keychain items (`tokenRef` in
  // old_json and new_json). A restored or copied book must not learn the original's locators from it, so a
  // locator or a minted reference is floored to a marker; a foreign reference (the owner's vault path) stays,
  // since naming it again is the owner's act anyway. The history keeps its shape and every other field.
  settlement_source_change: (_db, row) => ({
    ...row,
    old_json: floorTokenRefJson(row['old_json']),
    new_json: floorTokenRefJson(row['new_json']),
  }),
  secret_paste_session: (_db, row, ctx) => ({
    ...row,
    token_hash: `restored-copy:${String(row['id'])}`,
    locator: `restored-copy:${String(row['id'])}`,
    expires_at: row['used_at'] === null || row['used_at'] === undefined ? ctx.now : row['expires_at'],
    consumed_at: row['consumed_at'] ?? ctx.now,
  }),
  // P00 (D229), the secret_paste_session precedent: a restored book never owns the source book's shop Keychain
  // items. Its paste sessions are marked as carried in, so `shopCredentialOwnedHere` proves no channel locator,
  // and a disconnect in the copy never deletes the original's credential.
  shop_paste_session: (_db, row, ctx) => ({
    ...row,
    token_hash: `restored-copy:${String(row['id'])}`,
    locator: `restored-copy:${String(row['id'])}`,
    expires_at: row['used_at'] === null || row['used_at'] === undefined ? ctx.now : row['expires_at'],
  }),
  // Critic R2 m6 (decided 23.11.2026: fix now): a restored book never pushes to the live store on its own. Like a
  // settlement source that loses its token, every channel still live lands `needs_attention` with the reason
  // `restored_copy` and no running push: the copy pushes nothing until a person disconnects and connects it again
  // (both person-only), which mints a credential this book owns.
  shop_channel: (_db, row) =>
    row['status'] === 'disconnected' ? row : { ...row, status: 'needs_attention', status_reason: 'restored_copy', push_started_at: null },
  ebics_connection: (db, input, ctx) => {
    // D142: a restored book never inherits the lease of a sync that was running when it was saved.
    const row: Row = 'sync_started_at' in input ? { ...input, sync_started_at: null, sync_lease_owner: null } : input;
    const held = row['key_ref'] != null && db.prepare('SELECT 1 FROM ebics_connection WHERE key_ref = ? LIMIT 1').get(row['key_ref']) !== undefined;
    if (held) return { ...row, state: 'retired', key_ref: null, sync_rule_id: null };
    if (row['state'] === 'retired') return row;
    const live = db
      .prepare("SELECT 1 AS live FROM ebics_connection WHERE host_id = ? AND partner_id = ? AND user_id_ebics = ? AND state != 'retired' LIMIT 1")
      .get(row['host_id'], row['partner_id'], row['user_id_ebics']) as { live: number } | undefined;
    if (live !== undefined) return { ...row, state: 'retired', key_ref: null, sync_rule_id: null };
    if (row['state'] === 'active') return { ...row, state: 'bank_keys_changed' };
    // Critic B5: an activation in progress is asked about once a day by itself, at the address the bundle names. That waits
    // for a person here, as the reviewed key confirm of an active one does. The daily fetch has the same switch, so it stays
    // off after the activation too until they turn it on; the answer names it (critic C5).
    if (!ctx.keepSiblingLinks && isActivationInProgress(String(row['state'])) && row['auto_sync_mode'] !== 'off') {
      ctx.columnsLeftOut.add('ebics_connection.auto_sync_mode');
      return { ...row, auto_sync_mode: 'off' };
    }
    return row;
  },
};

/**
 * D161.2: a restore never makes a revoked or expired portal link live again. A backup is a picture
 * of one moment, and a link the owner revoked AFTER it (it leaked, the customer left) is still live in
 * the picture; nothing the restore can read tells it about the later revocation. Restored into an
 * empty book (the disaster recovery) the grant kept its token hash and its hand-over, so the revoked
 * link opened the restored book again.
 *
 * So every restored grant that is not revoked lands as a DRAFT again, the D157 liveness rule: the
 * engine-written marker `minted_draft = 1` and no `sent_at`, so `isLive` is false and the token
 * resolves to `grant_denied` until a person hands it over again with `portal_grant_send` (governed
 * under `share`), which refuses a revoked or expired grant. The token hash is kept, so the person may
 * reopen the very link the customer or supplier already holds. The original hand-over stays on record
 * in the carried audit chain (its `send` row). A revoked grant keeps its `revoked_at`; an expired one
 * stays expired (expiry is a date, never a state). This runs AFTER the load, on the target's own
 * columns, so an old-shaped snapshot that has no `minted_draft` column (its rows read the DDL DEFAULT 0,
 * live) is covered the same way. Beside the original the copy already lands revoked
 * (`RESTORE_ROW_TRANSFORMS.portal_grant`), and this leaves it so.
 *
 * Returns how many links now wait for a new hand-over; `restore_backup` reports it as
 * `portalLinksAwaitingHandover` (critic F2: D157.1, nothing breaks silently). It counts the links a
 * person can hand over again: an expired grant lands a draft like the rest but is not counted, because
 * the send refuses it and only a new grant gives that customer or supplier access again.
 */
function portalGrantsAwaitHandover(db: Database.Database, newWsId: string, now: string): number {
  const liveInBackup = "workspace_id = ? AND revoked_at IS NULL AND (sent_at IS NOT NULL OR minted_draft = 0)";
  const awaiting = (
    db.prepare(`SELECT COUNT(*) AS n FROM portal_grant WHERE ${liveInBackup} AND expires_at >= ?`).get(newWsId, now.slice(0, 10)) as { n: number }
  ).n;
  db.prepare(`UPDATE portal_grant SET sent_at = NULL, minted_draft = 1, updated_at = ? WHERE ${liveInBackup}`).run(now, newWsId);
  return awaiting;
}

/**
 * Per-table rules applied to the SOURCE row BEFORE the chokepoint reads it, for a value the restore
 * drops rather than re-maps, so the tenant fence never records it as a reference.
 *
 * `migration_step` (G12, owner decision 11.10.2026): the trial reset that goes with the cleared
 * Testmandant link (`migration_plan` above). A trial-loaded step's counts name the Testmandant it
 * wrote into (`trialTarget`); beside the original that is the original's sandbox, a foreign workspace,
 * and the fence refused the whole restore of any book that had ever trial-loaded. The step drops it
 * and leaves `trial_loaded`/`checked` for `mapped` (`migration/trialReset.ts`), and the approvals on
 * such a step are dropped with it. env_copy keeps all three, and re-points or sweeps them afterwards
 * (the sweep voids the approvals of what it resets).
 */
const RESTORE_SOURCE_ROW_TRANSFORMS: Readonly<Record<string, (snap: Database.Database, row: Row, ctx: RestoreRowContext) => Row | null>> = {
  // Restore critic K2: what a person allowed on another computer is not allowed on this one.
  workspace_setting: (_snap, row, ctx) => {
    if (ctx.keepSiblingLinks) return row;
    const key = String(row['key']);
    const { valueJson, leftOut } = landComputerSetting(key, String(row['value_json']));
    if (leftOut) ctx.leftOut.push({ key, before: String(row['value_json']), after: valueJson });
    return valueJson === null ? null : { ...row, value_json: valueJson };
  },
  // A model file on the computer the bundle was made on; a model of the shipped catalog names no file.
  runtime_selection: (_snap, row, ctx) => {
    if (ctx.keepSiblingLinks || (row['source'] === 'catalog' && row['gguf_path'] == null)) return row;
    ctx.columnsLeftOut.add('runtime_selection.gguf_path');
    return null;
  },
  // Critic J2: every company reads all templates, so one nobody can read broke the list in each. TILL writes none; it stays out.
  migration_map_template: (_snap, row) => (readsAs(row['kinds'], Array.isArray) && readsAs(row['entries'], isPlainRecord) ? row : null),
  migration_step: (_snap, row, ctx) => (ctx.keepSiblingLinks ? row : stepRowWithoutTrial(row, ctx.now)),
  // The approvals on a step the reset returns to `mapped` are voided with it (canon blocker 6, the
  // `steps.ts` returnToMapped rule): the row is not loaded at all (`null`). Read off the backup's own
  // step, so the order the tables load in does not matter.
  migration_approval: (snap, row, ctx) => {
    if (ctx.keepSiblingLinks) return row;
    const step = snap.prepare('SELECT status FROM migration_step WHERE id = ?').get(row['step_id']) as { status: string } | undefined;
    return step === undefined || approvalSurvivesRestore(step.status) ? row : null;
  },
};

const isPlainRecord = (v: unknown): boolean => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Is `json` readable JSON of the shape `is` asks for? */
function readsAs(json: unknown, is: (value: unknown) => boolean): boolean {
  try {
    return is(JSON.parse(String(json)));
  } catch {
    return false;
  }
}

/** What a restore reports about the audit chain it carried. */
export interface CarriedAuditChain {
  /** True when the SOURCE chain verified (every link and the head anchor) and was re-sealed. */
  readonly verified: boolean;
  /** Rows carried. */
  readonly rows: number;
  /** Zero-based position of the first source row that did not verify, when a link broke. */
  readonly brokenAtRow?: number;
  /** The SOURCE chain's stored anchor (`audit_head.head_hash`), or null when the source had none. */
  readonly sourceHeadHash: string | null;
}

/**
 * Carry the audit log into the restored workspace (spec §0c item 4). `workspace_id` and `entity_id`
 * are hash inputs (`auditCanonicalRow`), so a copy under a new identity must be re-hashed; re-hashing
 * blindly would also turn a TAMPERED source chain into a clean one. So the source chain is walked
 * first, exactly as `getAuditLog` walks it (each link, then the `audit_head` count and hash):
 *
 *  - VERIFIED at the source: every row is re-hashed from `AUDIT_GENESIS_PREV` with `auditHashRow` (the
 *    one source of truth for the chain hash) and the head is rebuilt, so the copy verifies.
 *  - BROKEN at row k: rows before k are re-hashed; rows from k on keep their SOURCE `prev_hash` and
 *    `hash`, which cannot match the new chain, so the copy breaks at the same row.
 *  - HEAD mismatched (a truncated or head-tampered log): the source's count, and its head hash where it
 *    did not match, are carried, so the copy's anchor check fails the same way; a missing head stays
 *    missing.
 *
 * Every text field goes through the chokepoint like any restored value (`entity_id` names a restored
 * row); the audit ids come from pass one's map, so a reference to an audit row elsewhere follows it.
 */
function carryAuditChain(
  db: Database.Database,
  snap: Database.Database,
  srcWsId: string,
  newWsId: string,
  auditIds: Map<string, string>,
  remap: RestoreIdMap,
): CarriedAuditChain {
  const rows = snap
    .prepare(
      'SELECT id, entity_kind, entity_id, action, actor, at, prev_hash, hash FROM "audit_log" WHERE workspace_id = ? ORDER BY rowid ASC',
    )
    .all(srcWsId) as {
    id: string;
    entity_kind: string;
    entity_id: string;
    action: string;
    actor: string;
    at: string;
    prev_hash: string | null;
    hash: string;
  }[];
  const head = snap.prepare('SELECT row_count, head_hash FROM "audit_head" WHERE workspace_id = ?').get(srcWsId) as
    | { row_count: number; head_hash: string }
    | undefined;

  // Walk the SOURCE chain under the SOURCE identity (the getAuditLog walk).
  let srcPrev = AUDIT_GENESIS_PREV;
  let brokenAt = -1;
  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i] as (typeof rows)[number];
    const canonical = auditCanonicalRow({
      id: r.id,
      workspaceId: srcWsId,
      entityKind: r.entity_kind,
      entityId: r.entity_id,
      action: r.action,
      actor: r.actor,
      at: r.at,
    });
    if ((r.prev_hash ?? AUDIT_GENESIS_PREV) !== srcPrev || r.hash !== auditHashRow(srcPrev, canonical)) {
      brokenAt = i;
      break;
    }
    srcPrev = r.hash;
  }
  const headCount = head?.row_count ?? 0;
  const headHash = head?.head_hash ?? AUDIT_GENESIS_PREV;
  const headMatches = brokenAt === -1 && headCount === rows.length && headHash === srcPrev;

  const insert = db.prepare(
    `INSERT INTO "audit_log" (id, workspace_id, entity_kind, entity_id, action, actor, at, prev_hash, hash)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  let prev = AUDIT_GENESIS_PREV;
  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i] as (typeof rows)[number];
    const newId = auditIds.get(r.id);
    if (newId === undefined) throw new RestoreInvariantError('audit_row_unmapped');
    const text = (column: string, value: string): string => String(remap.remapValue(AUDIT_TABLE, column, value));
    const content = {
      id: newId,
      workspaceId: newWsId,
      entityKind: text('entity_kind', r.entity_kind),
      entityId: text('entity_id', r.entity_id),
      action: text('action', r.action),
      actor: text('actor', r.actor),
      at: text('at', r.at),
    };
    let storedPrev: string | null;
    let hash: string;
    if (brokenAt === -1 || i < brokenAt) {
      storedPrev = i === 0 ? null : prev;
      hash = auditHashRow(prev, auditCanonicalRow(content));
    } else {
      // Carried broken: the source's own link values, which the re-sealed prefix cannot match.
      storedPrev = r.prev_hash;
      hash = r.hash;
    }
    insert.run(content.id, newWsId, content.entityKind, content.entityId, content.action, content.actor, content.at, storedPrev, hash);
    prev = hash;
  }

  if (head !== undefined) {
    // A verified chain gets its rebuilt anchor. An anchor that did not match at the source keeps its
    // count, and its hash wherever that hash was not the chain's real tail, so it mismatches again.
    const carriedHash = headMatches || (brokenAt === -1 && headHash === srcPrev) ? prev : headHash;
    const carriedCount = headMatches ? rows.length : headCount;
    db.prepare('INSERT INTO "audit_head" (workspace_id, row_count, head_hash) VALUES (?, ?, ?)').run(newWsId, carriedCount, carriedHash);
  }

  return {
    verified: brokenAt === -1 && headMatches,
    rows: rows.length,
    ...(brokenAt === -1 ? {} : { brokenAtRow: brokenAt }),
    sourceHeadHash: head?.head_hash ?? null,
  };
}

/**
 * G04.2. Delete a local artifact and its registry row (housekeeping only: a backup file carries no
 * legal retention lock of its own, spec §6b). Idempotent per key: a replay returns the first result.
 *
 * The file goes first and the row only after it: a file that holds the whole book and stands in no list is what must not
 * happen. So a removal that does not work is refused (`backup_file_not_removed`, with a reason, never the system's own words:
 * they name the path) and the row stays; if the transaction fails after the file went, the row reads `missing`. A file that is
 * not found may still stand somewhere (`missing`), and no path can tell: refused as `not_found`, unless the caller says that a
 * file that turns up stays (`fileStays`). Then only the row goes, and the answer and the audit say no more than that.
 *
 * The last way back goes only after somebody was told that it is the last (`last_way_back`, with the facts). In the approval
 * of a proposal that is the approver, never the seat that proposed it (the api hands over which of the two counts).
 */
export function deleteBackup(
  deps: PortDeps,
  input: { workspaceId: string; backupId: string; idempotencyKey?: string; lastWayBackSeen?: boolean; fileStays?: boolean },
): Result {
  const key = input.idempotencyKey;
  if (typeof key !== 'string' || key.length === 0) return err('invalid_input', { field: 'idempotencyKey' });
  // `rememberIdempotent`, so `store.tx`: IMMEDIATE, like every write but the two long reads (critic
  // R3-3). Through `withKey` this ran in the DEFERRED `snapshotTx`, which read first and so could not
  // wait for the D12 second writer's lock: a delete met a held lock with `store_busy` at once.
  // A refusal (`backup_not_found`) is thrown out of the memo and answered outside: only a delete is remembered.
  return answerMemoRefusal(() => deps.store.rememberIdempotent(input.workspaceId, key, 'delete_backup', successOnly(() => {
    const row = deps.store.db
      .prepare('SELECT storage_ref FROM backups WHERE id = ? AND workspace_id = ?')
      .get(input.backupId, input.workspaceId) as { storage_ref: string } | undefined;
    if (row === undefined) return err('backup_not_found', { backupId: input.backupId });
    const facts = backupFacts(deps.store.db, input.workspaceId, input.backupId);
    const last = goesLast(storedBackups(deps.store.db, input.workspaceId), input.backupId);
    if (last && input.lastWayBackSeen !== true) return err('last_way_back', { backupId: input.backupId, backup: { ...facts, lastWayBack: true } });
    const removed = removeBundle(row.storage_ref, input.fileStays === true);
    if (!removed.ok) return err('backup_file_not_removed', { backupId: input.backupId, reason: removed.reason });
    deps.store.db.prepare('DELETE FROM backups WHERE id = ? AND workspace_id = ?').run(input.backupId, input.workspaceId);
    // The row is gone, so the audit is what says who took it off, and which of the two exceptions they asked for.
    appendAuditLog(
      { store: deps.store, workspaceId: input.workspaceId, ids: deps.ids },
      { entityKind: 'backup', entityId: input.backupId, action: removed.file === 'not_found' ? 'delete_entry_only' : last ? 'delete_last' : 'delete', actor: deps.actor, at: deps.clock.now() },
    );
    return ok({ backupId: input.backupId, deleted: true, file: removed.file });
  })));
}

const REMOVAL_REASONS: Readonly<Record<string, string>> = { EACCES: 'not_permitted', EPERM: 'not_permitted', EROFS: 'not_permitted', EBUSY: 'in_use' };

function removeBundle(path: string, stays: boolean): { ok: true; file: 'removed' | 'not_found' } | { ok: false; reason: string } {
  try {
    if (!foundAt(path)) return stays ? { ok: true, file: 'not_found' } : { ok: false, reason: 'not_found' };
    // Said of a file that is within reach, it would leave a whole book that stands in no list.
    if (stays) return { ok: false, reason: 'within_reach' };
    // Only the link would go, and the book it leads to would stand in no list. Where it leads is not ours to empty.
    if (lstatSync(path).isSymbolicLink()) return { ok: false, reason: 'linked' };
    rmSync(path, { recursive: true, force: true });
    return foundAt(path) ? { ok: false, reason: 'failed' } : { ok: true, file: 'removed' };
  } catch (e) {
    return { ok: false, reason: REMOVAL_REASONS[codeOf(e)] ?? 'failed' };
  }
}

/**
 * Check one backup of the history and keep the answer on its row, so «geprüft» says when and by whom. The judgement is
 * `verifyBackup`'s, on the path the row records; a damaged artifact is an answer (`intact: false`, with the finding), not a
 * failure of the check. Idempotent per key.
 */
export function checkBackup(deps: PortDeps, input: { workspaceId: string; backupId: string; idempotencyKey?: string }): Result {
  const key = input.idempotencyKey;
  if (typeof key !== 'string' || key.length === 0) return err('invalid_input', { field: 'idempotencyKey' });
  return answerMemoRefusal(() => deps.store.rememberIdempotent(input.workspaceId, key, 'check_backup', successOnly(() => {
    const row = deps.store.db
      .prepare('SELECT storage_ref FROM backups WHERE id = ? AND workspace_id = ?')
      .get(input.backupId, input.workspaceId) as { storage_ref: string } | undefined;
    if (row === undefined) return err('backup_not_found', { backupId: input.backupId });
    const seen = verifyBackup(deps, { source: row.storage_ref });
    const finding = !seen.ok ? seen.error : seen.balanceOk === false ? 'unbalanced' : seen.danglingReferences !== undefined ? DANGLING : 'intact';
    const checkedAt = deps.clock.now();
    // Kept is what the content of the books says. Trouble in reaching them passes by itself, and a list looks at the disk
    // every time: kept, it would call a backup damaged that is back in order. An older answer goes too, it was not confirmed.
    const kept = finding !== 'backup_corrupt' || booksDamaged(row.storage_ref);
    deps.store.db
      .prepare('UPDATE backups SET checked_at = ?, checked_by = ?, check_result = ? WHERE id = ? AND workspace_id = ?')
      .run(kept ? checkedAt : null, kept ? deps.actor : null, kept ? finding : null, input.backupId, input.workspaceId);
    return ok({
      backupId: input.backupId,
      intact: finding === 'intact',
      finding,
      checkedAt,
      ...(seen.ok ? { ...(seen.danglingReferences === undefined ? {} : { danglingReferences: seen.danglingReferences }), entryCount: seen.entryCount, schemaVersion: seen.schemaVersion, format: seen.format } : { reason: seen.reason ?? null }),
    });
  })));
}

/** The human-readable FORMAT.md that ships in every bundle (GeBüV Art. 9/10: readable across systems). */
function formatDoc(kind: 'backup' | 'export', manifest: ArtifactManifest): string {
  const header =
    kind === 'backup'
      ? '# TILL backup (.tillbackup, sqlite_snapshot)\n\nA tenant-scoped SQLite snapshot any standard SQLite client can open. This is the byte-perfect artifact `restore_backup` consumes.'
      : '# TILL export (.tillexport, jsonl_bundle)\n\nOne JSON-lines file per table (one JSON object per row), a human-readable copy. Not a restore source: it optimises for external readability, not reconstruction.';
  const tables = Object.keys(manifest.tables)
    .sort()
    .map((t) => `- \`${t}\`: ${manifest.tables[t]?.rowCount ?? 0} rows`)
    .join('\n');
  return [
    header,
    '',
    `Schema version: ${manifest.schemaVersion}`,
    `TILL version: ${manifest.tillVersion}`,
    `Created: ${manifest.createdAt}`,
    '',
    '## Files',
    '- `manifest.json`: schema_version, till_version, per-file sha256, per-table row counts.',
    kind === 'backup'
      ? '- `data.sqlite`: the scoped SQLite snapshot (every money column is a stored integer Rappen; ids are re-minted on restore).'
      : '- `<table>.jsonl`: one JSON object per row. `documents/<sha256>.bin`: document blobs, byte-identical.',
    '',
    '## Tables',
    tables,
    '',
  ].join('\n');
}
