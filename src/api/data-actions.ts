/**
 * G04's eight verbs, defined here and spread into `ACTIONS` as one line (the `fxActions` precedent),
 * so several agents appending to the append-only registry at once collide over a line rather than a
 * block.
 *
 * FOUR ARE ctx verbs (they operate on an existing workspace and gate on `manage_data_export`):
 * `export_workspace`, `create_backup`, `list_backups`, `delete_backup`. FOUR are deps verbs, each
 * pre-workspace for a stated reason: `verify_backup` inspects an arbitrary file (no tenant to scope
 * to), `list_restorable_backups` lists the artefact directory of THIS machine (F-06, J7.2: what a
 * fresh install can see before it has a workspace, so the restore door can name the generation
 * before the act), `get_api_catalog` describes the software contract (not tenant data), and
 * `restore_backup` MINTS the tenant, so like `create_workspace`/`onboard_client` it cannot be
 * resolved against a workspace that does not exist yet (spec §0a.4). Restore's safety is instead the
 * never-overwrite rule, the P8 `confirmed` gate and the pre-commit invariant check inside the engine.
 *
 * `backupDir` is resolved per request from `deps.backupDir` (injected in tests / by the host) or
 * `resolveBackupDir()` (the env-honouring default), the same shape G08 uses for its support dir.
 * The helpers arrive as a parameter rather than an import, so the module graph stays acyclic:
 * `registry.ts` imports this file and this file must not import it back.
 */

import type { ActionDef, ActionInput, JsonSchema, ApiDeps } from './registry.js';
import type { WorkspaceContext } from '../core/context.js';
import type { Err, Result } from '../core/result.js';
import { err } from '../core/result.js';
import {
  CATALOG_MATCH_MODES,
  CATALOG_SYNONYM_DEFAULT,
  CATALOG_SYNONYM_MODES,
  CATALOG_TYPO_MODES,
  rankTools,
  searchSettingsCatalog,
  type CatalogHit,
  type CatalogMatchMode,
  type CatalogSynonymMode,
  type CatalogTypoMode,
} from '../core/search/catalogSearch.js';
import { CHANGE_KINDS, backupChanges, bookDays } from '../core/data/backupChanges.js';
import { backupScheduleState, scheduledBackupIds } from '../core/data/backupSchedule.js';
import { restoreDrill, tryBackup } from '../core/data/backupTry.js';
import { agentPowersOfBackup, checkBackup } from '../core/data/portability.js';
import { lastWayBackSaid } from '../core/agent/approving.js';
import type { PortDeps, CatalogAction } from '../core/data/index.js';
import {
  exportWorkspace,
  createBackup,
  listBackups,
  verifyBackup,
  restoreBackup,
  deleteBackup,
  RESTORE_OR_IMPORT,
  getApiCatalog,
  listRestorableBackups,
  exportReceipts,
  RECEIPT_LOCALES,
} from '../core/data/index.js';
import { MEMORY_DB, resolveBackupDir, resolveDbPath, resolveSupportDir } from './db-path.js';
import { isGovernedSeat } from '../core/access/capability.js';
import { isFileHolder } from '../core/access/accessWrite.js';
import { makeContext } from '../core/context.js';
import { compareLedgerFiles, landscapeExists, locateBookRoot, openLedgerPath, readLandscape, resolveRootInLedger } from '../core/landscape/index.js';
import type { RestoreClause5 } from '../core/data/portability.js';
import { RESTORE_NUMBERS_RULES } from '../core/data/restoreNumbers.js';
import { AGENT_POWER_KINDS, leaveRestoredAgentPowersOff, listRestoredAgentPowers, personOnly, RESTORE_AGENT_POWERS_RULES, switchOnRestoredAutobook } from '../core/data/restoredPowers.js';
import { applyRestoredAgentPowers, finishRestoreChoices } from '../core/data/restoredPowerChoices.js';
import { reopenRestoredAgentPowers } from '../core/data/restoredPowerReopen.js';
import { listWithAddable } from '../core/data/restoredPowerAddable.js';
import { applySavedView } from '../core/customization/index.js';
import type { ActionKind } from './actionKind.js';

export interface DataActionHelpers {
  ctxAction(
    name: string,
    kind: ActionKind,
    summary: string,
    inputSchema: JsonSchema,
    call: (ctx: WorkspaceContext, input: ActionInput, deps: ApiDeps) => Result,
  ): ActionDef;
  depsAction(
    name: string,
    kind: ActionKind,
    summary: string,
    inputSchema: JsonSchema,
    call: (deps: ApiDeps, input: ActionInput) => Result,
  ): ActionDef;
  ctxSchema(props?: Record<string, unknown>, required?: string[]): JsonSchema;
  depsSchema(props: Record<string, unknown>, required: string[]): JsonSchema;
  STR: { readonly type: 'string' };
  BOOL: { readonly type: 'boolean' };
  /** The whole tool surface, as catalog rows, resolved lazily so `ACTIONS` is fully built first. */
  catalogActions: () => CatalogAction[];
  /** Runs a verb through the transports' own dispatch, under the caller's seat. */
  governedRun: (deps: ApiDeps, tool: string, input: ActionInput) => Result;
  ctxOf: (deps: ApiDeps, input: ActionInput) => WorkspaceContext;
  INT: { readonly type: 'integer' };
}

/** What `get_api_catalog`'s filters keep: the tool rows (ranked under a query) and, under a query, every hit. */
export interface CatalogSearchAnswer {
  rows: CatalogAction[];
  /** Present only when a query was given: tools, settings and preferences, best first. */
  hits?: CatalogHit[];
}

/**
 * N01 US-N01.9 (D183: `get_api_catalog` gains filters instead of a `find_tools` verb), R8 of the MCP-first audit
 * (with the agent half of R6): what a caller asked for.
 *
 * `query` searches tools (name with `_` as a space, plus summary), workspace settings and person preferences
 * (labels, descriptions, keywords and value labels in both locales) with the ONE matcher the Studio's settings
 * field, Cmd K and /search use (`src/core/search/matcher.ts`): every word must hit, the tools come back ranked, and
 * `hits` lists all three kinds best first with a score. D172: `match` (`ranked` default | `all_words`, the rule
 * before R8: every word a substring) and `typos` (`one` default | `off`, as `search.typo_tolerance`) are per-call
 * choices. `names` keeps exactly those tools, settings or preferences; `kind` keeps reads or writes (tools only)
 * or settings or prefs (hits only). No filter keeps every tool, as before, and adds no `hits`.
 *
 * F11 of the AEO audit: `synonyms` (`on` default | `off`) widens the tool ranking to the words of the trade
 * (`src/core/search/catalogSynonyms.ts`), a per-call choice like `match` and `typos`.
 */
export function searchCatalog(rows: readonly CatalogAction[], input: ActionInput): CatalogSearchAnswer | Err {
  const match = input.match ?? 'ranked';
  if (!(CATALOG_MATCH_MODES as readonly unknown[]).includes(match)) return err('invalid_input', { field: 'match', allowed: [...CATALOG_MATCH_MODES] }) as Err;
  const typos = input.typos ?? 'one';
  if (!(CATALOG_TYPO_MODES as readonly unknown[]).includes(typos)) return err('invalid_input', { field: 'typos', allowed: [...CATALOG_TYPO_MODES] }) as Err;
  const synonyms = input.synonyms ?? CATALOG_SYNONYM_DEFAULT;
  if (!(CATALOG_SYNONYM_MODES as readonly unknown[]).includes(synonyms)) return err('invalid_input', { field: 'synonyms', allowed: [...CATALOG_SYNONYM_MODES] }) as Err;
  const options = { match: match as CatalogMatchMode, typos: typos as CatalogTypoMode, synonyms: synonyms as CatalogSynonymMode };
  const query = typeof input.query === 'string' ? input.query : '';
  const names = Array.isArray(input.names) ? new Set(input.names.filter((n): n is string => typeof n === 'string')) : undefined;
  const kind = ['read', 'write', 'setting', 'pref'].includes(input.kind as string) ? (input.kind as 'read' | 'write' | 'setting' | 'pref') : undefined;
  const toolsWanted = kind === undefined || kind === 'read' || kind === 'write';
  const kept = rows.filter((row) => (names === undefined || names.has(row.name)) && (kind === undefined || !toolsWanted || row.kind === kind));
  if (query.trim() === '') return { rows: toolsWanted ? kept : [] };
  const tools = toolsWanted ? rankTools(kept, query, options) : [];
  const settings = kind === undefined || kind === 'setting' || kind === 'pref' ? searchSettingsCatalog(query, options).filter((h) => (kind === undefined || h.kind === kind) && (names === undefined || names.has(h.key))) : [];
  const toolHits: CatalogHit[] = tools.map((t) => ({ kind: 'tool', name: t.row.name, score: t.score }));
  // One list, best first; at an equal score a tool before a setting, each kind in its own order.
  const hits = [...toolHits, ...settings].map((h, i) => ({ h, i })).sort((a, b) => b.h.score - a.h.score || a.i - b.i).map((x) => x.h);
  return { rows: tools.map((t) => t.row), hits };
}

/** The A24 capability gating the four workspace-scoped artifact verbs. */
export const MANAGE_DATA_EXPORT = 'manage_data_export';

function portDeps(store: ApiDeps['store'], clock: ApiDeps['clock'], ids: ApiDeps['ids'], actor: string, deps: ApiDeps): PortDeps {
  // M01/D111 (security review F2): thread `identitySource` so `restore_backup`'s composed
  // `createWorkspace` fires the served-mode D111 gate (deny a stranger, seat a member). Absent on a
  // local caller, so the single-machine flow is unchanged.
  return { store, clock, ids, actor, backupDir: deps.backupDir ?? resolveBackupDir(), backupDueOn: deps.backupDueOn, identitySource: deps.identitySource };
}

/**
 * M01 (security review F3): the two MACHINE-STATE reads are refused to a served subject. On a served
 * instance `list_restorable_backups` reads the whole machine backup directory (every tenant's bundle
 * path, id, timestamp and entry count) and `verify_backup` inspects an ARBITRARY absolute path (an
 * existence oracle for the container). Both were written for the single-machine first-run door where
 * the only actor is the file holder; across the served trust boundary they disclose §H-TENANT state
 * to any authenticated subject, strangers included. A served subject therefore sees NONE of it (its
 * own workspace's backups remain reachable through the workspace-scoped `list_backups`, gated on
 * `manage_data_export`). A LOCAL operator keeps the arbitrary-path behaviour the verbs were built for.
 */
function refuseServedMachineRead(deps: ApiDeps): Result | undefined {
  if (deps.identitySource === 'served_subject') {
    return err('permission_denied', { capability: MANAGE_DATA_EXPORT, role: null });
  }
  return undefined;
}

/**
 * M01 (security review F2/F3, D59 critic decision, fail-closed): `restore_backup` is refused to EVERY
 * served subject, member or stranger. Restore is a LOCAL operator action; a served browser subject has
 * no restore path in the rc. This fence sits at the TOP of the verb, BEFORE `restoreBackup` runs its
 * read-only `verifyBackup` pre-flight, so the UNCONFIRMED plan branch cannot become an existence oracle
 * (`/etc` vs `/nope`) or leak a foreign bundle's entry count (the F3 plan bypass), AND a served member
 * can no longer be SEATED as owner of a copy of another mandate's books (the F2 cross-tenant read).
 * Threading `identitySource` into the composed `createWorkspace` (portability.ts) still denies a
 * stranger as belt-and-braces, but the primary gate is here.
 *
 * DEFERRED (owner decision, not implemented in the rc): a looser policy could allow a served MEMBER to
 * restore ONLY a bundle whose manifest `workspaceId` they hold `manage_data_export` on. Until that is
 * decided in DECISIONS.md, served restore is denied outright.
 */
function refuseServedRestore(deps: ApiDeps): Result | undefined {
  if (deps.identitySource === 'served_subject') {
    return err('permission_denied', { capability: MANAGE_DATA_EXPORT, role: null });
  }
  return undefined;
}

/**
 * Clause 5 for `restore_backup`'s step 0 (re-cut 4.2, 10.1): whether this caller is the file holder (an explicit
 * `local_client` identity, the host's local-file grant, a seat that is not governed), and where a bundle's book has its
 * root on this install, read from the landscape control file (read only: no bootstrap). A control file that fails its
 * integrity check refuses (the locator answers `broken`), never "not on this install".
 */
function restoreClause5(deps: ApiDeps): RestoreClause5 {
  const ctx = makeContext(deps.store, {
    workspaceId: '',
    actor: deps.actor,
    ...(deps.identitySource !== undefined ? { identitySource: deps.identitySource } : {}),
    ...(deps.localFiles !== undefined ? { fileHolder: true } : {}),
  });
  const supportDir = deps.supportDir ?? resolveSupportDir();
  const holder = isFileHolder(ctx);
  return {
    fileHolder: holder,
    embedder: deps.embedder === true,
    locateRoot: (workspaceId) => {
      let file = null;
      try {
        file = landscapeExists(supportDir) ? readLandscape(supportDir) : null;
      } catch (e) {
        return { broken: `control_file_unreadable:${e instanceof Error ? e.message : String(e)}` };
      }
      // The session's own store first: it is the ledger this restore writes into. Its FILE (never the path a new session
      // would open: another book may have been adopted since) says which environment this is, however it was named.
      if (deps.store.db.prepare('SELECT 1 FROM workspace WHERE id = ?').get(workspaceId) !== undefined) {
        const open = openLedgerPath(deps.store.db);
        if (file === null || open === null) return { dbPath: open ?? MEMORY_DB, store: deps.store, workspaceId };
        const root = resolveRootInLedger(file, open, workspaceId, undefined, holder);
        return !('broken' in root) && compareLedgerFiles(root.dbPath, open) === 'same' ? { ...root, store: deps.store } : root;
      }
      return locateBookRoot(file, [resolveDbPath()], workspaceId, holder);
    },
  };
}

/** From a ctx verb: the workspace context already carries store/clock/ids/actor. */
function fromCtx(ctx: WorkspaceContext, deps: ApiDeps): PortDeps {
  return portDeps(ctx.store, ctx.clock, ctx.ids, ctx.actor, deps);
}

/** From a deps verb (pre-workspace): the raw deps carry store/clock/ids/actor. */
function fromDeps(deps: ApiDeps): PortDeps {
  return portDeps(deps.store, deps.clock, deps.ids, deps.actor, deps);
}

/** Who asks for a restore, for its write and for the read of its question alike. */
function restoreDeps(deps: ApiDeps): PortDeps & { readonly copyAuthority: typeof RESTORE_OR_IMPORT } {
  return { ...fromDeps(deps), governedSeat: isGovernedSeat(deps.store, deps.actor), copyAuthority: RESTORE_OR_IMPORT, restoreClause5: restoreClause5(deps) };
}

export function dataActions(h: DataActionHelpers): readonly ActionDef[] {
  const { ctxAction, depsAction, ctxSchema, depsSchema, STR, BOOL, INT, catalogActions, governedRun, ctxOf } = h;
  const ARR = { type: 'array', items: STR } as const;
  const POWER_KIND = { type: 'string', enum: [...AGENT_POWER_KINDS] } as const;
  /** The value of a right: a setting's, a ceiling, or the rhythm of a Dauerbuchung. The engine holds it against the right itself. */
  const POWER_VALUE = { type: ['string', 'number', 'boolean', 'object'] } as const;
  const defs: ActionDef[] = [
    ctxAction(
      'export_workspace',
      'write:reversible:derived',
      'Export the whole workspace to a documented, open .tillexport bundle (one JSONL file per table plus a manifest and FORMAT.md) a human can read without TILL. Optional scope names a subset of tables. Not a restore source. Under settlement.agent_whole_book_copy = refuse (default allow), refuses setting_locked for an agent that may not see payers while the book holds settlement events: a person makes the copy, or scope lists only tables the refusal lists in scopeAllowed. A book on payroll.gl_detail=summary also needs hr.payroll and hr.sensitive (SR-C): without them permission_denied names missingRights and nothing is written.',
      ctxSchema({ scope: ARR, idempotencyKey: STR }, ['idempotencyKey']),
      (ctx, input, deps) => exportWorkspace(fromCtx(ctx, deps), input as never),
    ),
    ctxAction(
      'receipts_export',
      'write:correctable:derived',
      'Put the receipts of a period (from, to: YYYY-MM-DD, a year for the auditor) into one folder a person reads without TILL: each file named by day, booking number and supplier (order: setting files.receipts_folder_names), and a list (CSV) with one line per booking and file: day, number, text, partner, amount, file, note. A booking without a receipt has its line too, with what stands in its place (own document, bank statement, reversal) or that there is none: withoutReceipt counts those. A file this caller may not open, or one over 25 MB, stays out and is named in leftOut with the reason: say so when you hand the folder over. artifactRef is the folder on the computer TILL runs on. locale de-CH (default) or en is the language of the list. Changes nothing in the book.',
      ctxSchema({ from: STR, to: STR, locale: { type: 'string', enum: [...RECEIPT_LOCALES] }, idempotencyKey: STR }, ['from', 'to', 'idempotencyKey']),
      (ctx, input, deps) => exportReceipts(ctx, input, deps.backupDir ?? resolveBackupDir()),
    ),
    ctxAction(
      'create_backup',
      'write:correctable:derived',
      'Take a point-in-time .tillbackup snapshot: a tenant-scoped SQLite file plus a re-hashed manifest, recorded in the backup history. The byte-perfect artifact restore_backup consumes. An optional planId links the backup to a Datenübernahme plan (once it has reached planned), satisfying the migration commit gate’s pre-migration-backup leg; a planId in another workspace refuses. Without planId the backup is linked to each planned plan with nothing committed yet; after the first commit the plan keeps the backup it has, and takes a new one only when it has none or that one is gone or damaged. partnerItemsLeftOut counts the invoices handed to or received from partner companies of a group (ic_mirror_status): they stand between two companies and are in no single company\'s backup. The invoice itself is in the sender\'s, a bill in the receiver\'s once it is captured there; an item still waiting in the inbox is in neither. Said only to a seat that may read them. Under settlement.agent_whole_book_copy = refuse (default allow), refuses setting_locked for an agent that may not see payers while the book holds settlement events: a person makes the copy. A book on payroll.gl_detail=summary also needs hr.payroll and hr.sensitive (SR-C): without them permission_denied names missingRights and nothing is written.',
      ctxSchema({ planId: STR, idempotencyKey: STR }, ['idempotencyKey']),
      (ctx, input, deps) => createBackup(fromCtx(ctx, deps), input as never),
    ),
    ctxAction(
      'list_backups',
      'read',
      'List this workspace`s backups and exports, newest first, with size, timestamp, actor and status. status is held against the disk on every call: complete, failed, missing (not found at its recorded path: gone, moved, or on a drive that is not plugged in, which TILL cannot tell apart), incomplete (a part is gone, the rest stands) or unreadable (it cannot be read, or was cut short); only complete is a backup one can count on. lastWayBack = true marks the only backup left that can still be restored: ask the person before you delete it. restorable says whether this TILL can restore it (a backup of an older schema generation needs the release that made it, tillVersion). lastCheck is the last check, null when nobody checked it. Optional kind (backup|export) or status narrows the list. unsaved counts the entries recorded since the newest backup that is still there and that no check found damaged, and since when. days (1 to 400) adds bookDays: how many entries were recorded on each of the last days, and today. schedule says whether this company is backed up by itself (mode off, daily or weekly, nextOn the next due day, last what became of the last one, error when it failed); it is set with settings_set backup.schedule, backup.hour, backup.weekday, backup.keep and backup.warn_days. bySchedule marks a backup made that way: only those are cleared by backup.keep. savedViewId applies a saved preset (G00): its stored filters are merged underneath any filter named explicitly here.',
      ctxSchema({ kind: STR, status: STR, savedViewId: STR, days: { type: 'integer' } }),
      (ctx, input, deps) => {
        // The G00 seam, one unconditional call, the shape `listAccounts`/`list_workspaces` use: the
        // `backup` kind (spec §6b) can store a saved preset over its history, and this is where it is
        // applied. An explicit filter named here wins over the stored one.
        const viewed = applySavedView(ctx, 'backup', {
          savedViewId: input.savedViewId as string | undefined,
          kind: input.kind as string | undefined,
          status: input.status as string | undefined,
        });
        if (!viewed.ok) return viewed;
        const listed = listBackups(fromCtx(ctx, deps), { workspaceId: ctx.workspaceId, ...viewed.filter } as never);
        if (!listed.ok) return listed;
        const own = scheduledBackupIds(ctx);
        const answer = {
          ...listed,
          backups: (listed.backups as { backupId: string }[]).map((b) => ({ ...b, bySchedule: own.has(b.backupId) })),
          schedule: backupScheduleState(ctx),
          restoreDrill: restoreDrill(ctx),
        };
        if (input.days === undefined) return answer;
        const days = bookDays(ctx, { days: input.days });
        return days.ok ? { ...answer, today: days.today, bookDays: days.bookDays } : days;
      },
    ),
    ctxAction(
      'backup_changes',
      'read',
'What the books did since a backup was taken: every table a backup carries, compared with the backup itself. This is what a restored copy will lack. Entries, documents, bills, bank lines, statements, payments, contacts, items, orders and projects are listed one by one, newest first, with number, name and amount; at and actor are the last act the books recorded of it since the backup (a verb that records none, such as renaming a contact, leaves none, and an earlier recorded act then stays the last; for gone only the deletion counts): change is new (the backup does not hold it), changed (it holds an older state) or gone (deleted since). Everything else (books, vat, payroll, expense, time, stock, purchase, sales, cash, bank, asset, file, crm, setting, other) is one row per area with its count and the time of the last change. counts says how many of each, total their sum; only logs, counters, caches and personal views are left out. Read postedDiffer first: entries that were posted when the backup was taken and read otherwise today. The books forbid that, so it is no change anybody made in TILL but a damaged file or one changed outside of it; tell the person. total counts them, entries (at most 50) carry number, date, text and differences (what the backup holds, what the books hold now, never which is right), more says how many differences are not listed. They are in no other count. notCompared names what the comparison cannot see (inhouse_payroll: the separate payroll file). Optional kind narrows the rows; limit (1 to 2000, default 100) and offset page them. A record the caller may not read is counted and carries withheld: <right>. An export is refused (restore_source_not_backup), a file that changed since it was written too (backup_corrupt).',
      ctxSchema({ backupId: STR, kind: { type: 'string', enum: [...CHANGE_KINDS] }, limit: { type: 'integer' }, offset: { type: 'integer' } }, ['backupId']),
      (ctx, input) => backupChanges(ctx, input as never),
    ),
    ctxAction(
      'check_backup',
      'write:reversible:internal',
      'Check one backup of the history (every file against its checksum, the schema generation, every posted entry in balance) and record the answer on its row. intact = false with a finding (backup_corrupt, incompatible_schema_version, schema_newer_than_runtime, unbalanced) means it must not be relied on. A backup_corrupt that only says the file could not be reached, or that the payroll file alone is not in order, is answered and not kept on the row. The books are not touched. verify_backup judges a file by its path and records nothing.',
      ctxSchema({ backupId: STR, idempotencyKey: STR }, ['backupId', 'idempotencyKey']),
      (ctx, input, deps) =>
        checkBackup(fromCtx(ctx, deps), { workspaceId: ctx.workspaceId, backupId: String(input.backupId ?? ''), idempotencyKey: input.idempotencyKey as string }),
    ),
    ctxAction(
      'try_backup',
      'write:reversible:internal',
      'Try one backup of the history: load it like restore_backup does, into a book of its own that is thrown away at once, and hold every account of the copy against the backup. restorable = false with a finding means it would not come back: make a new backup and try that. No company is made and nothing in the books changes; only the audit keeps who tried and how it went, and the reminder of backup.restore_drill starts anew after one that came back (a real restore of a listed backup counts as well). It takes as long as a restore. The payroll file beside the books is read, not judged: check_backup holds it against its checksum. restore_source_not_backup: an export is no backup.',
      ctxSchema({ backupId: STR, idempotencyKey: STR }, ['backupId', 'idempotencyKey']),
      (ctx, input, deps) =>
        tryBackup(fromCtx(ctx, deps), { workspaceId: ctx.workspaceId, backupId: String(input.backupId ?? ''), idempotencyKey: input.idempotencyKey as string }),
    ),
    ctxAction(
      'delete_backup',
      'write:final:erase',
      'Delete a local backup/export artifact and its history row. Storage housekeeping only: a backup file carries no legal retention lock of its own. There is no way back. last_way_back refuses the only backup left that can still be restored, with its facts (the other backups are read again for this): ask the person, and only on their yes call again with lastWayBackSeen true (in a proposal it counts for nothing, the approver is asked). file answers removed, or not_found (then only the row went). backup_file_not_removed (reason not_permitted, in_use, failed, or linked for a link to another place) means the file still stands or stands in part and the row stays: once the cause is gone, call it again. Reason not_found: nothing is at the recorded path, and the file may still stand somewhere (moved, a drive that is not plugged in); fileStays true removes only the row then, and is refused (within_reach) for a file that is found.',
      ctxSchema({ backupId: STR, idempotencyKey: STR, lastWayBackSeen: BOOL, fileStays: BOOL }, ['backupId', 'idempotencyKey']),
      (ctx, input, deps) =>
        deleteBackup(fromCtx(ctx, deps), {
          workspaceId: ctx.workspaceId,
          backupId: String(input.backupId ?? ''),
          idempotencyKey: input.idempotencyKey as string,
          lastWayBackSeen: lastWayBackSaid(ctx.origin, input.lastWayBackSeen),
          fileStays: input.fileStays === true,
        }),
    ),
    ctxAction(
      'list_restored_agent_powers',
      'read',
      'List what an agent might do on its own in the company this one was restored from, switched off by the restore and not decided since (empty in a company nobody restored): { id, kind: autobook | dial | setting | automation | grounding (what books or sends alone first), ref, name, was, allows, ceiling, switchOn: { verb, input } }, a setting also its schema, a Dauerbuchung its rhythm, and refused { error, reason, at } when the last try to switch it on failed. allows says, for a list of what always waits for a person, what that list had let go. switchOn is the call a person makes to switch it on again, behind its own right. notShown counts those you may not read. addable (one kind) also names what of that kind a person could add now, in any company: { kind, ref, name, now, wider, schema, ceiling, needs, switchOn, blocked }, blocked being the refusal the call would get today; search narrows by name, limit (50, at most 200) with more counting the rest.',
      ctxSchema({ addable: POWER_KIND, search: STR, limit: INT }),
      (ctx, input) => (input.addable === undefined ? listRestoredAgentPowers(ctx) : listWithAddable(ctx, input)),
    ),
    ctxAction(
      'apply_restored_agent_powers',
      'write:reversible:human-only',
      'Switch on several rights of the agent that a restore switched off, each with another value if wanted, and add rights that are not in the list. A person only (human_only). Each choice is { id } from list_restored_agent_powers or { kind, ref } (ref: the setting key, the booking rule, the Dauerbuchung or, for a new one, its Vorlage, the Serie, the contact, the automation rule, the dial family), plus an optional value: a setting`s value, a booking rule`s ceiling in minor units, or { every, anchorDay, start, end, asks } of a Dauerbuchung. Each runs the verb switchOn names, with its own right, refusals and audit row, in its own transaction: settings first, then the dial, then the rest. items answers one by one { index, ok, as, verb } or { index, ok: false, refusal }; a refused one stays in the list with refused. A booking rule outside the list must have earned it (grant_rule_autobook). The same call again does nothing twice. At most agent.batch_max_items.',
      ctxSchema(
        {
          choices: { type: 'array', items: { type: 'object', properties: { id: STR, kind: POWER_KIND, ref: STR, value: POWER_VALUE }, additionalProperties: false } },
          idempotencyKey: STR,
        },
        ['choices', 'idempotencyKey'],
      ),
      (ctx, input, deps) => applyRestoredAgentPowers(ctx, input, (verb, args) => governedRun(deps, verb, { ...args, workspaceId: ctx.workspaceId })),
    ),
    ctxAction(
      'switch_on_restored_autobook',
      'write:reversible:human-only',
      'Let a booking rule book its lines on its own again after a restore, up to the ceiling it had or another one you type (ceilingMinor, whole minor units of the same currency, a person`s own amount; under rules.autobook_typed_ceiling = up_to_earned at most what the rule had or earned: autobook_ceiling_above_earned) (id from list_restored_agent_powers, kind autobook). A person only (human_only). A new grant in the caller`s name; refused autobook_off, autobook_not_eligible or rule_not_found as grant_rule_autobook does, and restored_power_not_open when it is on, was left off, or its rule changed. revoke_rule_autobook ends it.',
      ctxSchema({ id: STR, ceilingMinor: INT, idempotencyKey: STR }, ['id', 'idempotencyKey']),
      (ctx, input) => switchOnRestoredAutobook(ctx, input),
    ),
    ctxAction(
      'leave_restored_agent_powers_off',
      'write:reversible:human-only',
      'Take restored permissions of the agent off the list and leave them switched off (ids from list_restored_agent_powers). A person only (human_only). Each can still be switched on where it is set anyway.',
      ctxSchema({ ids: { type: 'array', items: STR }, idempotencyKey: STR }, ['ids', 'idempotencyKey']),
      (ctx, input) => leaveRestoredAgentPowersOff(ctx, input),
    ),
    ctxAction(
      'reopen_restored_agent_powers',
      'write:reversible:human-only',
      'Put rights of the agent back into the list a restore left for a person: the way back from leave_restored_agent_powers_off, and from a right that was switched on and taken back. A person only (human_only). Nothing is switched on: each stands in the list again, off, with what it was in the backup, under a new id (listId), and is switched on by the same calls with the same limits. Needs manage_settings and the right its switch asks. items answers one by one { id, ok, listId, alreadyOpen } or { id, ok: false, refusal }: restored_power_on when the agent has it now (switch it off first), restored_power_changed when what it stood for was changed, removed or paused since, restored_power_unknown when no restore of this company listed it. The same call again does nothing twice.',
      ctxSchema({ ids: { type: 'array', items: STR }, idempotencyKey: STR }, ['ids', 'idempotencyKey']),
      (ctx, input) => reopenRestoredAgentPowers(ctx, input),
    ),
    depsAction(
      'verify_backup',
      'read',
      'Verify a .tillbackup/.tillexport file`s per-table checksums and schema-version compatibility without writing anything, reporting entry count, whether every posted entry balances, and danglingReferences when rows name rows the file does not hold (such a backup cannot be restored; without the field nothing was found, which is no promise). source is the resolved path, as list_backups names it (artifactRef). agentPowers: true adds, for a person who may restore this file (human_only otherwise), what a restore would do about the agent`s rights: { rule: off | as_backup | ask, powers (as agent_powers_to_decide names them), addable (under ask: what the backup holds and had not on; search narrows it), more }.',
      depsSchema({ source: STR, agentPowers: BOOL, search: STR }, ['source']),
      (deps, input) => {
        const source = String(input.source ?? '');
        if (input.agentPowers !== true) return refuseServedMachineRead(deps) ?? verifyBackup(fromDeps(deps), { source });
        const ctx = ctxOf(deps, {});
        return refuseServedRestore(deps) ?? personOnly(ctx) ?? agentPowersOfBackup(restoreDeps(deps), ctx, { source, search: input.search });
      },
    ),
    depsAction(
      'list_restorable_backups',
      'read',
      'List the .tillbackup bundles in this machine`s backup directory (the support dir`s backups/, or TILL_BACKUP_DIR), newest first, with each one`s creation time, schema generation, entry count and whether this runtime can restore it, plus the generation this runtime expects. workspaceName, createdBy and bySchedule (made by backup.schedule) tell two backups apart, each null where you may not open that company; proposedName is what restore_backup calls the copy when no name is given. Pre-workspace: the restore door on a fresh install reads it. Lists no exports (an export is not a restore source) and verifies nothing (verify_backup does). Also answers beforeUpgrade { mode, variable, folder }: what this TILL does before it upgrades a book an older TILL wrote (required: no copy, no upgrade; try: upgrade even when the copy fails; off: no copy), the environment variable the process was started with that carries the choice (TILL_PRE_UPGRADE_BACKUP), and the folder those copies go to. Read-only: no verb changes it.',
      depsSchema({}, []),
      (deps) => refuseServedMachineRead(deps) ?? listRestorableBackups(fromDeps(deps)),
    ),
    depsAction(
      'restore_backup',
      'write:correctable:pre-workspace',
      'Restore a .tillbackup into a brand-new workspace (without its place in a group and without the items handed between partner companies, which stay with the companies themselves): composes create_workspace, bulk-loads every table preserving ids, and re-verifies balance + referential integrity before commit (all-or-nothing). Agent-staged: pass confirmed:true to proceed, else it returns a plan and writes nothing. Never overwrites an existing workspace: the restored company stands beside the one it came from. newWorkspaceName left out = the proposed name (the company, the day and the time of the backup, numbered when that is taken); the plan names it as proposedName, and nameTaken says that a company you may open already has the name: ask the person for another, because two of one name are easily mixed up. A setting for this computer (a folder TILL reads, a token store, an hourly limit) lands no more open than its default here: settingsLeftOut names each one the backup had more open, for a person to set again. closingPeopleLeftOut counts the closing steps of open periods and the checklist steps of the company that lost their person because that user is not on this install (closing_assign and checklist_step_save name one again). documentNumbers names, invoices first, every number series that goes out to somebody: the next number, and sourceNumbers (ranges from, to; the last one is sourceLast) when the source company holds numbers this one would give again (backupTakenAt). A series without next is one whose list you may not open: ask a person. source says whether that could be read: read, not_here (the company is not on this install: compare the next number with the last one sent, documents.number_start.* sets a later start) or not_readable. The setting documents.restore_numbers of the source decides what happens: say (default: the numbers stay as in the backup) or after_source (each series that can goes on behind the last number the source gave, movedFrom says where it stood). The input documentNumbers overrides it for this restore, for a person only (human_only). What an agent might do on its own in that company lands switched off (agentPowersOff counts it; list_restored_agent_powers in the new company names each one with the call that switches it on): the setting access.restore_agent_powers of the source decides (off, the default; ask answers agent_powers_to_decide with count and powers (each right by name; staysOff marks a dial family, which no answer brings back) until agentPowers says off or as_backup; as_backup), and the input agentPowers overrides it for this restore, for a person only. agentPowerChoices says it right by right, for a person only and not beside as_backup: [{ kind, ref, on, value }] with kind and ref as powers names them (a right the backup did not have on may be added), value as in apply_restored_agent_powers; a faulty entry refuses the call by name before anything is written (agent_power_choices_invalid, problems), a dial family always. Everything still lands off and the chosen rights are switched on right after the restore, each by its own verb: agentPowerChoices in the answer says which went through and what refused the others, which wait in the list. An agent seat restores only a bundle this book recorded (create_backup); any other bundle is a raw copy of other books and answers raw_copy_needs_person (D258). A bundle of a book on this install is restored by a person only (person_only) unless that book switched on access.agent_restore (D291, D304): then the agent may restore it, naming a reason (1 to 500 characters), while its own seat in that book is active and holds manage_data_export (no owner seat needed; it wins over access.agent_setup person_only), and the audit chain of the copy records the reason, the book owner it acts for and the person who switched the setting on. The copy of an agent restore takes the books from the bundle and the access state from the source as it stands now: roles, blocked actions, owner bounds, approval rules and every setting (a grant withdrawn since the backup stays withdrawn; each replaced setting has a history row; settingsFromSource names each key and tablesFromSource each table of rules, because one may not fit the older books; only the start numbers of documents and vouchers, the bank account per currency and the stock account inventory.control_account stay the bundle\'s, with its bookings). It seats that owner (one without a last day whenever the book has one) and the agent in its role from the source, nobody else, and never holds the agent to more than its seat there (restore_invariant_failed otherwise; it needs a seated owner). Nothing runs by itself in it: automation.scheduler lands off, and so do auto-booking grants, automation rules, booking templates set to post, recurring invoices and bills, the QR auto-apply, plugins, a managed bank connection and the grounding consent of a contact. switchedOff counts them, and a person switches them on again. A restore by a person seats nobody, as before. Portal links come back closed (D161.2): every customer and supplier link that was live in the backup lands as a draft until a person hands it over again with portal_grant_send, and portalLinksAwaitingHandover says how many. A backup of a book on payroll.gl_detail=summary (read from the backup itself) needs hr.payroll and hr.sensitive in that book (SR-C); a book no longer on this install restores only for the file holder. A refusal names missingRights and mints nothing.',
      depsSchema({ source: STR, newWorkspaceName: STR, idempotencyKey: STR, confirmed: BOOL, reason: STR, documentNumbers: { type: 'string', enum: [...RESTORE_NUMBERS_RULES] }, agentPowers: { type: 'string', enum: [...RESTORE_AGENT_POWERS_RULES] }, agentPowerChoices: { type: 'array', items: { type: 'object', properties: { kind: POWER_KIND, ref: STR, on: BOOL, value: POWER_VALUE }, additionalProperties: false } } }, [
        'source',
      ]),
      // D258 (critic r1 #4): a bundle this book did not record is a raw copy across environments: a person's.
      // D258 (critic r1 #4): the engine refuses a governed seat a bundle this book did not record, before it
      // reads the bundle, and binds the decision to its one verify.
      (deps, input) => {
        const refused = refuseServedRestore(deps) ?? (input.agentPowerChoices === undefined ? undefined : personOnly(ctxOf(deps, {})));
        if (refused !== undefined) return refused;
        // Clause 5's named exemption (critic V2): the restorer becomes the new book's owner; a bundle of a book on this
        // install is still judged by the restore's own step 0 (`portability.ts`).
        const restored = restoreBackup(
          restoreDeps(deps),
          input as never,
        );
        const workspaceId = (restored as { workspaceId?: string }).workspaceId;
        if (!restored.ok || workspaceId === undefined) return restored;
        return finishRestoreChoices(ctxOf(deps, { workspaceId }), restored, input.agentPowerChoices, (verb, args) => governedRun(deps, verb, { ...args, workspaceId }));
      },
    ),
    depsAction(
      'get_api_catalog',
      'read',
      'Return an OpenAPI 3.x document of every MCP tool and its REST twin (route, input shape, read/write, required capability), generated from the live registry. query finds tools, settings and prefs by the words the Studio shows (both locales, ranked, the Studio\'s own matcher); then hits lists them best first: { kind: tool, name } or { kind: setting | pref, key, label, verb }. names: exact names or keys. kind: read | write | setting | pref. match: ranked | all_words. typos: one | off. synonyms: on | off (on: German, French and Italian words of the trade also find tools). With the essentials profile, run a found tool with call_tool.',
      depsSchema(
        {
          query: STR,
          names: { type: 'array', items: STR },
          kind: { type: 'string', enum: ['read', 'write', 'setting', 'pref'] },
          match: { type: 'string', enum: [...CATALOG_MATCH_MODES] },
          typos: { type: 'string', enum: [...CATALOG_TYPO_MODES] },
          synonyms: { type: 'string', enum: [...CATALOG_SYNONYM_MODES] },
        },
        [],
      ),
      (_deps, input) => {
        const found = searchCatalog(catalogActions(), input);
        if ('ok' in found) return found;
        const answer = getApiCatalog(found.rows);
        return answer.ok && found.hits !== undefined ? { ...answer, hits: found.hits } : answer;
      },
    ),
  ];
  // Each choice is dispatched by name and keeps its own key, so the verb itself claims none (`ActionDef.dispatches`).
  for (const def of defs) if (def.name === 'apply_restored_agent_powers') def.dispatches = true;
  return defs;
}
