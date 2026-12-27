/**
 * The `env_*` verb family: the agent + REST face of the environment landscape (D126, Phase A), defined
 * here and spread into `ACTIONS` as one line (the `dataActions` precedent), so several agents appending
 * to the append-only registry collide over a line rather than a block.
 *
 * WHY THESE ARE ctx VERBS THOUGH THE LANDSCAPE IS HOST-LEVEL. An environment sits ABOVE any single
 * workspace, so the operations themselves work on the host-level control file (via `deps.supportDir`),
 * not on the caller's ledger. But A24 resolves a capability only against a workspace, and the load
 * guard (`assertEveryActionIsGated`) forbids declaring a real capability on a pre-workspace
 * `depsAction` (it could never be enforced at the boundary). So the family is `ctxAction`: the caller
 * names its current workspace, `landscape.manage` / `landscape.read` are resolved against THAT
 * membership (managing the landscape is an owner act), and the op then ignores the ledger and works on
 * the control file. This is the only shape that gives the write verbs a real, enforced A24 gate.
 *
 * IDEMPOTENCY is host-level, under the `_system` pseudo-tenant (the `restore_backup` precedent), and
 * ONLY a successful confirmed write is memoized, so a failed seed never burns a key. The unconfirmed
 * (P8) call returns a plan and is never memoized. The engine owns every rule; this file only maps the
 * wire object to `LandscapeDeps` and threads idempotency.
 */

import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';

import type { ActionDef, ActionInput, JsonSchema, ApiDeps } from './registry.js';
import type { WorkspaceContext } from '../core/context.js';
import type { Result } from '../core/result.js';
import { err } from '../core/result.js';
import { resolveDbPath, resolveSupportDir } from './db-path.js';
import {
  envList,
  envStatus,
  envCurrent,
  envSwitch,
  envCreate,
  envReset,
  envDelete,
  envRename,
  envCopy,
  defaultSeeders,
  compareLedgerFiles,
  openLedgerPath,
  resolveCopiedBookRoot,
  type LandscapeDeps,
  type WholeCopyListAsk,
} from '../core/landscape/index.js';
import { capabilityFor, isGovernedSeat } from '../core/access/capability.js';
import { isFileHolder, judgeCopyInRootLedger } from '../core/access/accessWrite.js';
import { WHOLE_COPY_RIGHTS, missingWholeCopyRights, wholeCopyList } from '../core/access/wholeCopyList.js';
import type { CopyJudgeAsk } from '../core/data/index.js';
import { openLedgerReadOnly, rightsListedInAny } from '../core/data/portability.js';
import type { ActionKind } from './actionKind.js';

export interface EnvActionHelpers {
  ctxAction(
    name: string,
    kind: ActionKind,
    summary: string,
    inputSchema: JsonSchema,
    call: (ctx: WorkspaceContext, input: ActionInput, deps: ApiDeps) => Result,
  ): ActionDef;
  ctxSchema(props?: Record<string, unknown>, required?: string[]): JsonSchema;
  STR: { readonly type: 'string' };
  BOOL: { readonly type: 'boolean' };
  INT: { readonly type: 'integer' };
}

/** The A24 capabilities gating the family: management (writes) and read. */
export const LANDSCAPE_MANAGE = 'landscape.manage';
export const LANDSCAPE_READ = 'landscape.read';

/** The repo root, so the default `seeblick` seeder can find `scripts/seed-demo-rich.mjs` + `dist/`. */
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** The control-file fields of `LandscapeDeps` (no gates): enough to read the landscape for a root walk. */
function landscapeDepsBase(ctx: WorkspaceContext, supportDir: string): Omit<LandscapeDeps, 'copyJudge'> {
  return {
    supportDir,
    environmentsRoot: join(supportDir, 'environments'),
    mainDbPath: resolveDbPath(),
    openDbPath: openLedgerPath(ctx.store.db) ?? undefined,
    actor: ctx.actor,
    now: () => ctx.clock.now(),
    seeders: defaultSeeders(REPO_ROOT),
  };
}

/** Is this the ledger the session has open? By the file: another book may have been adopted since the session started. */
function isOpenLedger(ctx: WorkspaceContext, dbPath: string): boolean {
  const open = openLedgerPath(ctx.store.db);
  return open !== null && compareLedgerFiles(dbPath, open) === 'same';
}

/** Build the host-level `LandscapeDeps` for one request from the workspace context and the api deps. */
function landscapeDeps(ctx: WorkspaceContext, deps: ApiDeps): LandscapeDeps {
  const supportDir = deps.supportDir ?? resolveSupportDir();
  return {
    supportDir,
    environmentsRoot: join(supportDir, 'environments'),
    mainDbPath: resolveDbPath(),
    openDbPath: openLedgerPath(ctx.store.db) ?? undefined,
    actor: ctx.actor,
    now: () => ctx.clock.now(),
    seeders: defaultSeeders(REPO_ROOT),
    // Phase B (the copy path) reuses portability.ts, which re-mints ids and stamps the copy.
    ids: ctx.ids,
    clock: ctx.clock,
    // D258: the seat the one copy-level gate (`copyLevelRefusal`) reads, through the one `isGovernedSeat`
    // rule, so a plugin call or a served agent member counts too. The masked switch is NOT read here: the
    // gate reads it per moved workspace from the SOURCE ledger (§H-TENANT, critic r1).
    governedSeat: isGovernedSeat(ctx.store, ctx.actor),
    // D253 rebuild (D259): whether the caller may make a raw copy (the owner-only sub-gate), for env_reset.
    ownerActs: capabilityFor(ctx.store, ctx.workspaceId, ctx.actor, 'landscape.retain_secrets', ctx.identitySource),
    // Clause 5 (critic V2): the copier's judge. The copier asks it for every book it carries, in its plan gate and per
    // book it loads, so no copy verb (env_copy, env_create policy=copy, env_reset of a copy environment) can skip it.
    copyJudge: (ask) => judgeCopiedBookAtRoot(ctx, deps, ask),
    // Clause 3 (SR-C, A24 US-A24.85): the rights of a listed book the copier lacks, judged in the book's root ledger.
    listJudge: (ask) => listRightsAtRoot(ctx, deps, ask),
  };
}

/**
 * Clause 3 for one carried book (SR-C, A24 US-A24.85): the listed rights this caller does NOT hold in the book, by
 * `capabilityFor` in the book's ROOT ledger, resolved exactly as clause 5 resolves it (recorded provenance, never the
 * session). The list judged is the UNION of the source ledger's list (`ask.list`) and the root book's LIVE list, the
 * strictest answer wins (SR-C critic F1, as the restore does): a copy environment taken before the book switched to
 * `summary` carries its payroll rows and is guarded too. An empty union answers [] (today). Unlike clause 5 the file
 * holder is judged too: clause 3 is a rights rule over a role-gated verb, and `capabilityFor` already answers a local
 * caller on an unprovisioned book and an owner with every right. A chain that cannot be resolved, or a root ledger that
 * cannot be read, refuses `copy_root_unresolved` when the source list is not empty; with an empty source list it
 * answers [] (D278: a `per_person` copy whose provenance is broken is not newly refused; clause 5 judges provenance),
 * unless the root is `undecided` and a ledger that could hold it lists something or, for anyone but the file holder, cannot
 * be read.
 */
function listRightsAtRoot(ctx: WorkspaceContext, deps: ApiDeps, ask: WholeCopyListAsk): readonly string[] | Result {
  const supportDir = deps.supportDir ?? resolveSupportDir();
  const holder = isFileHolder(ctx);
  const root = resolveCopiedBookRoot({ ...landscapeDepsBase(ctx, supportDir), copyJudge: () => null }, ask.sourceEnv, ask.sourceWorkspaceId, holder);
  if ('broken' in root) {
    // Which ledger holds the root cannot be told: an empty source list proves nothing, so every possible root is asked.
    if (ask.list.length === 0 && (root.undecided === undefined || rightsListedInAny(root.undecided, holder).length === 0)) return [];
    return err('copy_root_unresolved', { source: ask.sourceEnv, workspaceId: ask.sourceWorkspaceId, reason: root.broken, clause: 'list' });
  }
  const judgeIn = (store: Parameters<typeof missingWholeCopyRights>[0]): readonly string[] => {
    const live = wholeCopyList(store.db, root.workspaceId);
    const union = WHOLE_COPY_RIGHTS.filter((r) => ask.list.includes(r) || (live as readonly string[]).includes(r));
    return union.length === 0 ? [] : missingWholeCopyRights(store, root.workspaceId, ctx.actor, union, ctx.identitySource);
  };
  if (isOpenLedger(ctx, root.dbPath)) return judgeIn(ctx.store);
  let opened: ReturnType<typeof openLedgerReadOnly> | undefined;
  try {
    opened = openLedgerReadOnly(root.dbPath);
    return judgeIn({ db: opened.db });
  } catch (e) {
    if (ask.list.length === 0) return [];
    return err('copy_root_unresolved', { source: ask.sourceEnv, workspaceId: ask.sourceWorkspaceId, reason: 'root_ledger_unreadable', detail: e instanceof Error ? e.message : String(e), clause: 'list' });
  } finally {
    opened?.close();
  }
}

/**
 * Clause 5 for one carried book (re-cut section 4). The file holder passes (`file_holder`, D278: `cp till.db` copies
 * every book with no judge on the way). Any other caller (a governed seat, a non-holder) is judged in the book's ROOT
 * ledger, resolved from the control file's recorded provenance (`source_env`, `copy_provenance`), never in the
 * session's database: a Studio opened on a copy environment's ledger answers exactly as one opened on main. A chain
 * that cannot be resolved refuses `copy_root_unresolved`. The change names the clause, so the refusal says which act.
 */
function judgeCopiedBookAtRoot(ctx: WorkspaceContext, deps: ApiDeps, ask: CopyJudgeAsk): Result | null {
  if (isFileHolder(ctx)) return null;
  const supportDir = deps.supportDir ?? resolveSupportDir();
  const root = resolveCopiedBookRoot(
    { ...landscapeDepsBase(ctx, supportDir), copyJudge: () => null },
    ask.sourceEnv,
    ask.sourceWorkspaceId,
  );
  if ('broken' in root) {
    return err('copy_root_unresolved', { source: ask.sourceEnv, workspaceId: ask.sourceWorkspaceId, reason: root.broken, clause: ask.clause });
  }
  // The root IS the ledger this session has open: judge it in the session's store, never re-opened by path.
  const own = isOpenLedger(ctx, root.dbPath);
  return judgeCopyInRootLedger(ctx, own ? { ...root, store: ctx.store } : root, ask.clause, openLedgerReadOnly);
}

/**
 * P8 + host-level idempotency for a confirmed landscape write. The unconfirmed call runs straight
 * through (the op returns a plan and changes nothing). A confirmed call with a key replays a prior
 * SUCCESS and otherwise runs once and memoizes ONLY on success, so a failed seed does not burn the key
 * and a duplicate delivery cannot re-run a reset. Keyed on `_system` (the `restore_backup` shape).
 */
function stagedWrite(ctx: WorkspaceContext, input: ActionInput, verb: string, run: () => Result): Result {
  // M01 (security review F1): THE LANDSCAPE IS A PROPERTY OF THE HOST, MANAGED BY THE FILE HOLDER.
  // Every `env_*` WRITE (env_switch, env_create, env_reset, env_delete, env_copy) funnels through here,
  // and each one operates on the host-level control file and arbitrary data roots, not on a tenant's
  // ledger. A served OWNER is a CUSTOMER of the instance, not its operator: `env_create dbPath=...`
  // renames a synthetic ledger over any host path and `env_delete` rmSyncs a registered root plus its
  // sidecars, so a served subject reaching these verbs is a host-level arbitrary write/delete. Refuse
  // the whole family (plan and confirmed alike) for a served subject, the same reasoning `served-mode.ts`
  // gives for trust configuration (spec §6b, D42). The three `landscape.read` verbs do NOT route through
  // here and stay available. A LOCAL caller (identitySource absent or `local_client`) is unaffected.
  if (ctx.identitySource === 'served_subject') {
    return err('permission_denied', { capability: LANDSCAPE_MANAGE, role: null, reason: 'landscape_is_host_scoped' });
  }
  const confirmed = input.confirmed === true;
  const key = typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0 ? input.idempotencyKey : undefined;
  if (!confirmed || key === undefined) return run();

  const prior = ctx.store.recallIdempotent<Result>('_system', key, verb);
  if (prior !== undefined) return prior;

  const result = run();
  if (result.ok) {
    // D165: this memo deliberately does NOT run under `withoutCommitMark`, unlike the store's
    // `rememberIdempotent` memo. The env act happens on disk, not in this database, so this row is the
    // only database trace that it ran: under an approval it is what marks the act, so a reject after it
    // is refused. It is written only on `ok`, never for a refusal. Do not scope it in a sweep.
    ctx.store.tx(() => {
      ctx.store.db
        .prepare('INSERT INTO idempotency (workspace_id, key, verb, result_json, created_at) VALUES (?, ?, ?, ?, ?)')
        .run('_system', key, verb, JSON.stringify(result), ctx.clock.now());
    });
  }
  return result;
}

export function envActions(h: EnvActionHelpers): readonly ActionDef[] {
  const { ctxAction, ctxSchema, STR, BOOL, INT } = h;
  return [
    ctxAction(
      'env_list',
      'read',
      'List every TILL environment in the landscape with its code channel, data policy, guard tier, runtime target, tier rank, last refresh, size and which one is current. Standard tiers (main, test, develop) are pinned first, then named environments. Fails loud if the landscape control file fails its integrity check.',
      ctxSchema(),
      (ctx, _input, deps) => envList(landscapeDeps(ctx, deps)),
    ),
    ctxAction(
      'env_status',
      'read',
      'Detail one environment: its data freshness, guard tier, runtime target, recorded code channel and drift against the built one, and whether its data root exists. Fails loud on a landscape integrity mismatch.',
      ctxSchema({ name: STR }, ['name']),
      (ctx, input, deps) => envStatus(landscapeDeps(ctx, deps), { name: input.name }),
    ),
    ctxAction(
      'env_current',
      'read',
      'The active environment for this face, and whether it is read-only (only a served/hosted env is read-only from a local face; a local main is the real books and stays writable, D135).',
      ctxSchema(),
      (ctx, _input, deps) => envCurrent(landscapeDeps(ctx, deps)),
    ),
    ctxAction(
      'env_switch',
      'write:reversible:ui-state',
      'Set the active environment for this face. Switching to a served (hosted) env records the pointer and marks the face read-only; a local main stays writable (D135). Destructive env-wide verbs stay refused on main regardless. Unconfirmed, returns a plan and changes nothing (P8).',
      ctxSchema({ name: STR, confirmed: BOOL, idempotencyKey: STR }, ['name']),
      (ctx, input, deps) => stagedWrite(ctx, input, 'env_switch', () => envSwitch(landscapeDeps(ctx, deps), input)),
    ),
    ctxAction(
      'env_create',
      'write:reversible:internal',
      'Create a new environment and populate its data root per its policy: synthetic (seeded, seed selectable, default the Seeblick golden ledger) or live (an empty ledger). policy=copy copies from source under sanitize, with env_copy`s D258 gate (masked levels refused masked_copy_unavailable unless every moved source workspace has environments.masked_copies on, a raw copy from an agent seat refused raw_copy_needs_person) and env_copy`s masking settings and overrides (maskScope, storedFiles, pseudonymKey, ahvNumbers, maskingReason). Refuses a data root that collides with an existing environment or aliases main`s volume. Unconfirmed, returns a plan and changes nothing (P8). A carried book on payroll.gl_detail=summary needs hr.payroll and hr.sensitive in that book at every level (SR-C): permission_denied names missingRights, also on the plan.',
      ctxSchema(
        {
          name: STR,
          policy: STR,
          codeChannel: STR,
          source: STR,
          seed: STR,
          dbPath: STR,
          guardTier: STR,
          runtimeTarget: STR,
          tierRank: INT,
          sanitize: STR,
          scope: STR,
          scaleFactor: INT,
          // D253 (D259): the per-copy overrides of the copies.* masking settings, and the reason an override needs.
          maskScope: STR,
          storedFiles: STR,
          pseudonymKey: STR,
          ahvNumbers: STR,
          maskingReason: STR,
          // NB: no `retainSecrets` here. The owner-only secret-retaining override lives ONLY on env_copy
          // (which carries the landscape.retain_secrets sub-gate); env_create policy=copy always
          // neutralizes and refuses a retainSecrets request (see copy.ts envCreateCopy).
          confirmed: BOOL,
          idempotencyKey: STR,
        },
        ['name', 'policy'],
      ),
      (ctx, input, deps) => stagedWrite(ctx, input, 'env_create', () => envCreate(landscapeDeps(ctx, deps), input)),
    ),
    ctxAction(
      'env_copy',
      'write:final:erase',
      'Copy data one-way from a source environment into a lower one, sanitized. scope is instance (every workspace) or mandate:<workspaceId> (one workspace, others in the target untouched). sanitize is raw (verbatim), pseudonymize (every text masked by the shape its column declares, amounts intact unless scaleFactor is given) or structure_synthetic (the same masking, every amount scaled by the fixed factor 7: the totals are not the real ones, but proportions and the factor are visible, so nothing is anonymised). How a masked copy masks is each copied book`s own copies.* settings (D253, D259), the most protective value winning across books: maskScope all_text (a value kept only when it has the shape its column declares; keys and references derived from data re-derived; stored file contents dropped by storedFiles) or name_patterns (the masking before D253), storedFiles drop, keep_pseudonymize or keep, pseudonymKey value (one fake per real value, keyed with a secret made for the copy) or row, ahvNumbers blank or synthetic. A person may override one per copy; an override that differs from the setting needs maskingReason, and the plan, the result and the landscape audit name the masking and any override. An agent seat cannot override (masking_override_needs_person) and always copies with the more protective of the default and the book`s setting. Build-then-swap: a failed copy leaves the prior target intact, and the swap is one atomic rename, refused (copy_swap_refused, reason target_in_use) while any other connection has the target open; an instance copy rebuilds a target whose ledger file is not a SQLite database, and any other failure to quiesce the target answers copy_swap_refused with reason target_quiesce_failed. A mandate copy into a target whose ledger file has gone missing answers target_data_missing (rebuild it first). A mandate copy into a target whose ledger an older TILL wrote upgrades that ledger, so TILL first saves it to pre-upgrade in the target environment`s own backup folder and the result names the file (targetCopyBeforeUpgrade); when that copy cannot be written the copy is refused copy_target_backup_failed, naming the folder and the cause, and the target holds what it held (the TILL process may be started with TILL_PRE_UPGRADE_BACKUP=try or off to decide otherwise). Refuses target=main and refuses a source whose tier rank is not strictly above the target (down-only). The SECRET FLOOR always neutralizes live access secrets (bank/EBICS/token) regardless of level; the owner-only retainSecrets override lifts it. Refuses a copy into the active env: switch away first (the serving process holds it open, so even a forced swap answers copy_swap_refused, reason target_in_use). D258: pseudonymize and structure_synthetic are refused masked_copy_unavailable (naming workspacesOff) unless every source workspace the copy moves has the setting environments.masked_copies on (off by default: the masking still leaks real data until the D253 rebuild); from an agent seat a raw copy is refused raw_copy_needs_person and retainSecrets retain_secrets_needs_person (a person makes them); all answer before the plan. Unconfirmed, returns the exact plan and changes nothing (P8). A carried book on payroll.gl_detail=summary needs hr.payroll and hr.sensitive in that book at every level (SR-C): permission_denied names missingRights, also on the plan.',
      ctxSchema(
        {
          source: STR,
          target: STR,
          scope: STR,
          sanitize: STR,
          scaleFactor: INT,
          retainSecrets: BOOL,
          // D253 (D259): the per-copy overrides of the copies.* masking settings, and the reason an override needs.
          maskScope: STR,
          storedFiles: STR,
          pseudonymKey: STR,
          ahvNumbers: STR,
          maskingReason: STR,
          force: BOOL,
          confirmed: BOOL,
          idempotencyKey: STR,
        },
        ['source', 'target'],
      ),
      (ctx, input, deps) => stagedWrite(ctx, input, 'env_copy', () => envCopy(landscapeDeps(ctx, deps), input)),
    ),
    ctxAction(
      'env_reset',
      'write:final:erase',
      'Wipe and repopulate an environment from its data policy, build-then-swap: a new db file is seeded and gated (foreign-key check plus a balance re-foot) and swapped in only on success by one atomic rename, so a failed reset leaves the prior environment intact; the swap is refused (swap_refused, reason target_in_use) while any other connection has the environment open. A ledger file that is not a SQLite database is rebuilt; any other failure to quiesce it answers swap_refused with reason target_quiesce_failed. Refused on main (by data root, not just name) and on the active env: switch away first (the serving process holds it open, so even a forced swap answers swap_refused, reason target_in_use). Reset of a copy-policy env re-copies from its source at its stored sanitization, through env_copy`s D258 gate (masked_copy_unavailable, raw_copy_needs_person). Unconfirmed, returns a plan and changes nothing (P8). A carried book on payroll.gl_detail=summary needs hr.payroll and hr.sensitive in that book at every level (SR-C): permission_denied names missingRights, also on the plan.',
      ctxSchema({ name: STR, seed: STR, force: BOOL, confirmed: BOOL, idempotencyKey: STR }, ['name']),
      (ctx, input, deps) => stagedWrite(ctx, input, 'env_reset', () => envReset(landscapeDeps(ctx, deps), input)),
    ),
    ctxAction(
      'env_rename',
      'write:reversible:internal',
      'Give a named environment another name (newName). Only the name changes: its books, backups and support folder stay where they are, the active environment stays the active one, and copies taken from it keep their source under the new name. main, test and develop keep their names (standard_tier), and a name that is taken is refused (environment_exists). The way back is the same call with the old name. While the renamed environment stands, a new one under the old name needs a dbPath of its own, because the old folder is still in use. Recorded in the landscape audit with the previous name. Unconfirmed, returns a plan and changes nothing (P8).',
      ctxSchema({ name: STR, newName: STR, confirmed: BOOL, idempotencyKey: STR }, ['name', 'newName']),
      (ctx, input, deps) => stagedWrite(ctx, input, 'env_rename', () => envRename(landscapeDeps(ctx, deps), input)),
    ),
    ctxAction(
      'env_delete',
      'write:final:erase',
      'Remove a named environment`s data root and its landscape entry. Refused on main always, on a standard tier without force (use reset), and on the active environment (switch away first). Unconfirmed, returns a plan and changes nothing (P8).',
      ctxSchema({ name: STR, force: BOOL, confirmed: BOOL, idempotencyKey: STR }, ['name']),
      (ctx, input, deps) => stagedWrite(ctx, input, 'env_delete', () => envDelete(landscapeDeps(ctx, deps), input)),
    ),
  ];
}
