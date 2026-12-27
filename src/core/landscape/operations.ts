/**
 * The environment landscape OPERATIONS: the engine behind the `env_*` verb family (Phase A).
 *
 * These are pure functions over `LandscapeDeps` (the support dir where the control file lives, the
 * local environments root, the PROTECTED main data root, the actor, a clock, and the injectable seed
 * registry). They return `Result`; the api layer (`src/api/env-actions.ts`) wraps the confirmed writes
 * in idempotency and A24, and does not re-implement any of this.
 *
 * The invariants they enforce, each a canon finding folded into the build spec (section 10):
 *   - #2  the control file is tamper-evident and every mutation is audited; a read FAILS LOUD on a
 *         mismatch (`readOrBootstrap` -> `readLandscape` throws -> `integrityError`).
 *   - #3  `main` protection keys on the DATA ROOT, not the name: create refuses a db_path that
 *         collides with an existing env's root or resolves to `main`'s volume, and reset/delete refuse
 *         when the resolved target root IS `main`'s, whatever the name argument says.
 *   - #5  reset is BUILD-THEN-SWAP: seed a new file, run `foreign_key_check` + a balance re-foot, and
 *         swap only on success, so a failed reset leaves the prior env intact (matrix E3a).
 *   - #10 each env carries a tier rank; `canCopyDown` (tierRank.ts) is ready for Phase B's `env.copy`.
 *   - #11 reset/delete on the ACTIVE env require switching away first (`force` cannot quiesce the
 *     ledger the serving face holds open, R1-L3).
 *   - P8  every write returns a PLAN when unconfirmed and changes nothing.
 *
 * `copy` policy (env.create policy=copy, and reset of a copy-policy env) is PHASE B: it needs the
 * sanitize + secret-neutralization + build-then-swap copy path a concurrent agent owns. Phase A
 * refuses it with a clear `phase_b_not_implemented`, and synthetic + live work fully.
 */

import Database from 'better-sqlite3';
import { existsSync, mkdirSync, rmSync, realpathSync } from 'node:fs';
import { statSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';

import { ok, err, type Result } from '../result.js';
import type { Clock } from '../clock.js';
import type { IdGen } from '../ids.js';
import type { CopyJudge } from '../data/portability.js';
import { refuseUpgrade } from '../store/generation.js';
import { SqliteStore } from '../store/sqlite-store.js';
import {
  landscapeExists,
  readLandscape,
  writeLandscape,
  LandscapeIntegrityError,
} from './controlFile.js';
import {
  isStandardEnvironment,
  type Environment,
  type GuardTier,
  type LandscapeControlFile,
  type RuntimeTarget,
} from './model.js';
import { DEFAULT_SEED, type SeederRegistry } from './seed.js';
// Phase B copy verbs. A value import that forms a cycle with copy.ts`s type-only import of
// `LandscapeDeps` and value import of `readOrBootstrap`; safe because every use is inside a function
// body (lazy), never at module-init time.
import { envCreateCopy, envResetCopy, swapInto, LandscapeSwapError } from './copy.js';
import { WAL_SIDECARS, buildingOf, isLedgerSideFile } from '../store/ledgerFiles.js';
import { ledgerFilePresent } from './ledgerGuard.js';
import { certainlyOutside, compareLedgerFiles, environmentsOnLedger } from './ledgerIdentity.js';
import { WHOLE_COPY_RIGHTS } from '../access/wholeCopyList.js';
import { isShadowFileName, shadowDeleteAllExcept, shadowFilesOf } from '../payroll/inhouse/shadowStore.js';
import {
  RANK_DEVELOP,
  RANK_MAIN,
  RANK_TEST,
  STANDARD_TIER_RANKS,
  resolveTierRank,
} from './tierRank.js';

/** What the operations need. Everything is injectable so a unit test never touches the real machine. */
export interface LandscapeDeps {
  /** Where `environments.json` + `environments.audit.jsonl` live (resolved from TILL_SUPPORT_DIR). */
  readonly supportDir: string;
  /** Where local (non-main) environment data roots are created (`<supportDir>/environments` by default). */
  readonly environmentsRoot: string;
  /** The PROTECTED `main` data root (the real ledger path). Protection keys on this, not on the name. */
  readonly mainDbPath: string;
  /**
   * The ledger file this session HAS open (`openLedgerPath`), protected like `main`'s. It is not always `mainDbPath`:
   * that one is the book a new session would open, and another book may have been adopted since this one started.
   */
  readonly openDbPath?: string | undefined;
  /** The stamping actor for the host-level audit record. */
  readonly actor: string;
  /** ISO-8601 UTC now, from the injected clock. */
  now(): string;
  /** The synthetic seed vocabulary (`env_create`/`env_reset` validate the `seed` input against it). */
  readonly seeders: SeederRegistry;
  /** The code channel THIS process was built from, for `env_status` drift; undefined = not probed. */
  readonly currentCodeChannel?: string | undefined;
  /**
   * Phase B (the copy path) reuses the proven `portability.ts` snapshot/restore, which needs a real
   * id generator and clock (to re-mint ids and stamp the copy). Phase A`s synthetic/live paths do not,
   * so these are optional; `copy.ts` refuses with a clear internal error if a copy is attempted without
   * them, and the api layer always supplies `ctx.ids` / `ctx.clock`.
   */
  readonly ids?: IdGen | undefined;
  readonly clock?: Clock | undefined;
  /**
   * D258: the caller is a governed seat (`isGovernedSeat`: the local agent, a served agent member, a plugin
   * call), which may not make a raw or a secret-keeping copy. The api layer always sets it; a direct engine
   * caller that leaves it out acts as the person who holds the file. (Whether the MASKED levels are open is
   * not a dep: the gate reads `environments.masked_copies` from the source ledger itself.)
   */
  readonly governedSeat?: boolean | undefined;
  /**
   * D253 rebuild (D259, security review): the caller holds the owner-only `landscape.retain_secrets` sub-gate. A raw
   * copy is the owner's; `env_copy` and `env_create` decide it from their input at the A24 boundary, but `env_reset`
   * of a copy-policy environment re-copies at its STORED level, which only the engine sees, so it asks this. The api
   * layer always sets it; a direct engine caller that leaves it out acts as the person who holds the file.
   */
  readonly ownerActs?: boolean | undefined;
  /**
   * Clause 5 (Verwaltung rebuild, critic V2): the judge of every book a copy carries, built by the api layer from the
   * acting context. Required by type: a copy path cannot be wired without it. The copier asks it in the plan gate
   * (`copyLevelRefusal`) and for each book it loads (`portability.ts` `loadIntoNewWorkspaceGated`), so `env_copy`,
   * `env_create policy=copy` and `env_reset` of a copy environment answer alike. Only an untyped direct engine call
   * (a test) can leave it out, and then acts as the person who holds the file, as `governedSeat` and `ownerActs` do.
   */
  readonly copyJudge: CopyJudge;
  /**
   * SR-C (A24 US-A24.85), clause 3 of the copy-level gate: which rights of a carried book's list the copier does NOT
   * hold in that book, built by the api layer from the acting context (`capabilityFor` in the book's ROOT ledger, the
   * one clause 5 resolves). Asked only for a book whose list is not empty (`payroll.gl_detail = summary`), so a copy
   * of a `per_person` book never needs it. A copy of a listed book without a judge is refused (`copy_unjudged`): an
   * untyped direct engine call cannot copy a listed book.
   */
  readonly listJudge?: WholeCopyListJudge | undefined;
}

/** What clause 3 asks per carried book: the book, where it lives, and its list. */
export interface WholeCopyListAsk {
  readonly sourceWorkspaceId: string;
  readonly sourceDbPath: string;
  readonly sourceEnv: string;
  readonly list: readonly string[];
}

/** Clause 3's judge: the rights of the list the copier lacks in that book (empty: all held), or a refusal. */
export type WholeCopyListJudge = (ask: WholeCopyListAsk) => readonly string[] | Result;

// --- inputs (loose; the api layer maps the wire object straight through) ------------------------

interface CreateInput {
  name?: unknown;
  policy?: unknown;
  codeChannel?: unknown;
  source?: unknown;
  seed?: unknown;
  dbPath?: unknown;
  guardTier?: unknown;
  runtimeTarget?: unknown;
  tierRank?: unknown;
  sanitize?: unknown;
  confirmed?: unknown;
}
interface ResetInput {
  name?: unknown;
  seed?: unknown;
  force?: unknown;
  confirmed?: unknown;
}
interface SwitchInput {
  name?: unknown;
  confirmed?: unknown;
}
interface DeleteInput {
  name?: unknown;
  force?: unknown;
  confirmed?: unknown;
}

// --- shared helpers ----------------------------------------------------------------------------

function integrityError(e: unknown): Result {
  if (e instanceof LandscapeIntegrityError) return err('landscape_integrity_failed', { reason: e.reason });
  throw e;
}

/** Read the control file, bootstrapping the three standard tiers on first use. May throw (tamper). */
/** Exported so `copy.ts` (Phase B) reads-or-bootstraps through the SAME path, one source of truth. */
export function readOrBootstrap(deps: LandscapeDeps): LandscapeControlFile {
  if (landscapeExists(deps.supportDir)) return readLandscape(deps.supportDir);
  const environments = standardEnvironments(deps);
  return writeLandscape(
    deps.supportDir,
    // D135: a fresh landscape opens on `main`, the real books, not on `develop`. Defaulting to a
    // synthetic sandbox hid the one environment the owner actually works in. Existing installs keep
    // their stored active pointer; only a first-ever bootstrap is affected.
    { version: 1, environments, active: 'main' },
    { at: deps.now(), actor: deps.actor, action: 'bootstrap', target: 'landscape', outcome: 'bootstrap' },
    null,
  );
}

/** The three standard environments a fresh landscape is seeded with (section 2's table). */
function standardEnvironments(deps: LandscapeDeps): Record<string, Environment> {
  const now = deps.now();
  const local = (name: string): string => join(deps.environmentsRoot, name);
  return {
    main: {
      name: 'main',
      code_channel: 'main',
      db_path: deps.mainDbPath,
      support_dir: deps.supportDir,
      backup_dir: join(deps.supportDir, 'backups'),
      data_policy: 'live',
      source_env: null,
      sanitization: null,
      guard_tier: 'protected',
      // D135: main runs LOCALLY on a local-first desktop install (the process writes its books to
      // resolveDbPath() regardless of tier). `served` was a leftover of the superseded D126 physical
      // model and no code binds to a remote endpoint; a served/hosted deployment declares itself at
      // runtime via TILL_SERVED_MODE, never via this landscape row. Keeping it `served` made a fresh
      // install, now defaulting to main, report the real ledger as read-only to both the Studio and
      // the MCP agent.
      runtime_target: 'local',
      tier_rank: RANK_MAIN,
      created_at: now,
      last_refresh_at: null,
      seed: null,
    },
    test: {
      name: 'test',
      code_channel: 'staging',
      db_path: join(local('test'), 'till.db'),
      support_dir: join(local('test'), 'support'),
      backup_dir: join(local('test'), 'backups'),
      data_policy: 'copy',
      source_env: 'main',
      sanitization: 'pseudonymize',
      guard_tier: 'open',
      runtime_target: 'local',
      tier_rank: RANK_TEST,
      created_at: now,
      last_refresh_at: null,
      seed: null,
    },
    develop: {
      name: 'develop',
      code_channel: 'develop',
      db_path: join(local('develop'), 'till.db'),
      support_dir: join(local('develop'), 'support'),
      backup_dir: join(local('develop'), 'backups'),
      data_policy: 'synthetic',
      source_env: null,
      sanitization: null,
      guard_tier: 'open',
      runtime_target: 'local',
      tier_rank: RANK_DEVELOP,
      created_at: now,
      last_refresh_at: null,
      seed: DEFAULT_SEED,
    },
  };
}

/**
 * An environment is read-only from a local face only when it is SERVED (a remote/hosted instance the
 * local process cannot write through). A `protected` tier (main) is NOT read-only: it forbids env-wide
 * destructive ops, but ordinary book writes go to the real ledger. Conflating the two (D135) made a
 * local main report read-only to the Studio and the MCP agent even though every post lands. The
 * enforcement of main's protection lives in the env-wide verbs (`env_reset`/`env_delete`/`env_copy`),
 * not in this flag; nothing gates a write on it.
 */
function isReadOnly(env: Environment): boolean {
  return env.runtime_target === 'served';
}

/** The resolved size of an environment's db file, or null when it has not been populated yet. */
function dbSize(dbPath: string): number | null {
  try {
    return statSync(dbPath).size;
  } catch {
    return null;
  }
}

/** A stable public view of one environment (no secret is carried; a data root is machine topology). */
function envView(env: Environment, active: string): Record<string, unknown> {
  return {
    name: env.name,
    codeChannel: env.code_channel,
    dbPath: env.db_path,
    dataPolicy: env.data_policy,
    sourceEnv: env.source_env,
    sanitization: env.sanitization,
    guardTier: env.guard_tier,
    runtimeTarget: env.runtime_target,
    tierRank: env.tier_rank,
    createdAt: env.created_at,
    lastRefreshAt: env.last_refresh_at,
    seed: env.seed,
    current: env.name === active,
    readOnly: isReadOnly(env),
    // Agrees with the ledger guard (critic R3 nit): a 0-byte file is no ledger, so it does not exist.
    exists: ledgerFilePresent(env.db_path),
    sizeBytes: dbSize(env.db_path),
  };
}

/** Standard tiers pinned first (main, test, develop), then named envs sorted (matrix E5b). */
function orderedNames(environments: Readonly<Record<string, Environment>>): string[] {
  const named = Object.keys(environments)
    .filter((n) => !isStandardEnvironment(n))
    .sort();
  const standard = ['main', 'test', 'develop'].filter((n) => n in environments);
  return [...standard, ...named];
}

/** The ledgers no environment verb may touch: `main`'s, and the one this session has open. */
function ledgersInUse(deps: LandscapeDeps): string[] {
  return deps.openDbPath === undefined ? [deps.mainDbPath] : [deps.mainDbPath, deps.openDbPath];
}

/**
 * DATA ROOT protection of an act that REPLACES or REMOVES an environment's ledger (finding #3): `env_reset`,
 * `env_delete` and a copy into it. Refused when the file is `main`'s or the one this session has open, whatever path
 * either was named by, and when ANOTHER registered environment uses the same file: the act would take that one's books
 * along. Installs made before the collision check knew letter case can hold such a pair. "Cannot be told" refuses too.
 */
export function ledgerActRefusal(
  deps: LandscapeDeps,
  environments: Readonly<Record<string, Environment>>,
  env: Environment,
  protectedReason: string,
): Result | undefined {
  if (env.guard_tier === 'protected') return err('environment_protected', { name: env.name, reason: protectedReason });
  for (const ledger of ledgersInUse(deps)) {
    const match = compareLedgerFiles(env.db_path, ledger);
    if (match === 'same') return err('environment_protected', { name: env.name, reason: protectedReason });
    if (match === 'unknown') return err('environment_protected', { name: env.name, reason: 'ledger_unreadable', dbPath: env.db_path });
  }
  return sharedLedgerRefusal(environments, env.db_path, env.name);
}

/** Refuse when a registered environment other than `except` has its ledger at this file, or it cannot be told. */
function sharedLedgerRefusal(environments: Readonly<Record<string, Environment>>, dbPath: string, except: string): Result | undefined {
  const on = environmentsOnLedger(environments, dbPath);
  const other = (list: readonly Environment[]): Environment | undefined => list.find((e) => e.name !== except);
  const shared = other(on.same);
  if (shared !== undefined) return err('data_root_collision', { name: except, dbPath, collidesWith: shared.name, reason: 'another environment uses this ledger file' });
  const unsure = other(on.unknown);
  if (unsure !== undefined) return err('data_root_collision', { name: except, dbPath, collidesWith: unsure.name, reason: 'ledger_unreadable' });
  return undefined;
}

/**
 * DATA ROOT protection of a NEW environment (finding #3), shared by `env_create` and `env_create policy=copy`: its
 * ledger may not be, or on this disk become, `main`'s file, the one this session has open, or another environment's.
 */
export function newDataRootRefusal(deps: LandscapeDeps, environments: Readonly<Record<string, Environment>>, name: string, dbPath: string): Result | undefined {
  for (const ledger of ledgersInUse(deps)) {
    const match = compareLedgerFiles(dbPath, ledger);
    if (match === 'same') return err('data_root_is_main', { dbPath, reason: 'a non-main environment may not point its data root at main`s volume' });
    if (match === 'unknown') return err('data_root_is_main', { dbPath, reason: 'ledger_unreadable' });
  }
  // A person's new ledger is not refused because an unrelated record cannot be looked at: nothing is there yet that could be
  // lost (`data_root_exists`), and an act on either record is refused while the two cannot be told apart. The agent waits.
  if (deps.governedSeat === true) return sharedLedgerRefusal(environments, dbPath, name);
  const unrelated = (e: Environment): boolean => compareLedgerFiles(e.db_path, dbPath) === 'unknown' && certainlyOutside(dbPath, e.db_path);
  return sharedLedgerRefusal(Object.fromEntries(Object.entries(environments).filter(([, e]) => !unrelated(e))), dbPath, name);
}

/**
 * The real absolute path of `p`, resolving a symlinked ANCESTOR (the deepest existing one) and then
 * appending the not-yet-existing tail. Used so the confinement below compares the target and the
 * environments root under the SAME symlink resolution: macOS `/var` -> `/private/var`, and a `..`
 * routed through a planted symlink under the root, both collapse consistently instead of slipping the
 * lexical prefix check. `resolve()` first so a lexical `..` is collapsed before any realpath.
 */
function realDir(p: string): string {
  let cur = resolve(p);
  const tail: string[] = [];
  while (!existsSync(cur)) {
    tail.unshift(basename(cur));
    const parent = dirname(cur);
    if (parent === cur) break; // reached the filesystem root
    cur = parent;
  }
  try {
    cur = realpathSync(cur);
  } catch {
    // keep the lexical resolution if realpath cannot stat the ancestor
  }
  return tail.length > 0 ? join(cur, ...tail) : cur;
}

/**
 * PATH CONFINEMENT (M01 security review F1, D59 critic). A caller-supplied `dbPath` is confined to
 * the environments root for EVERY create path: synthetic, live AND `policy:'copy'` (the critic found
 * the copy path skipped this and overwrote a host file with a sanitised copy of `main`). Returns the
 * RESOLVED path to build and store from (a trailing-slash `dbPath` is refused rather than left to
 * `EISDIR` mid-build), or a Result rejection. It fences EVERY face, not just the served one (the served
 * fence in `env-actions.ts` already stops a served subject reaching these verbs): a LOCAL agent seat
 * holding `landscape.manage` had the same arbitrary-host-write primitive over stdio.
 */
export function confineDataRoot(
  dbPath: string,
  environmentsRoot: string,
): { resolvedDb: string } | { rejected: Result } {
  if (dbPath.endsWith('/') || dbPath.endsWith(sep) || basename(dbPath).length === 0) {
    return { rejected: err('invalid_input', { field: 'dbPath', reason: 'a data root is a file path, not a directory' }) };
  }
  const resolvedDb = realDir(dbPath);
  const rootCanon = realDir(environmentsRoot);
  const underRoot = resolvedDb === rootCanon || resolvedDb.startsWith(rootCanon + sep);
  if (!underRoot) {
    return { rejected: err('data_root_outside_environments_root', { dbPath, environmentsRoot }) };
  }
  // Every name TILL uses beside a ledger, whoever's ledger it is: a reset, a copy or a delete there would take it along.
  if (isLedgerSideFile(resolvedDb) || isShadowFileName(resolvedDb)) return { rejected: err('data_root_is_sidecar', { dbPath }) };
  if (existsSync(resolvedDb)) {
    return { rejected: err('data_root_exists', { dbPath }) };
  }
  return { resolvedDb };
}

/** Remove a db file and its WAL/SHM sidecars, best effort. */
function removeDbFiles(dbPath: string): void {
  for (const suffix of ['', ...WAL_SIDECARS]) {
    try {
      rmSync(dbPath + suffix, { force: true });
    } catch {
      // best effort: a missing sidecar is fine.
    }
  }
}

/**
 * BUILD a fresh db at `targetPath` per the data policy, THEN gate it (foreign_key_check + a per-entry
 * balance re-foot). Throws `BuildError` on any failure, so the caller's build-then-swap can leave the
 * prior file untouched (finding #5 / matrix E3a). `synthetic` runs the named seeder; `live` writes an
 * empty schema-only ledger.
 */
class BuildError extends Error {
  constructor(readonly reason: string, readonly phase: 'seed' | 'gate') {
    super(reason);
    this.name = 'BuildError';
  }
}

function buildDb(deps: LandscapeDeps, policy: 'synthetic' | 'live', seedName: string, targetPath: string): void {
  mkdirSync(dirname(targetPath), { recursive: true });
  removeDbFiles(targetPath); // a stale building file from a prior crashed attempt

  if (policy === 'synthetic') {
    const seeder = deps.seeders[seedName];
    if (seeder === undefined) throw new BuildError('unknown_seed', 'seed');
    try {
      seeder(targetPath);
    } catch (e) {
      throw new BuildError(e instanceof Error ? e.message : String(e), 'seed');
    }
  } else {
    // live: an empty, valid ledger (schema only). Opening the store applies the schema.
    try {
      const store = new SqliteStore({ location: targetPath, beforeUpgrade: refuseUpgrade('An environment build') });
      store.close();
    } catch (e) {
      throw new BuildError(e instanceof Error ? e.message : String(e), 'seed');
    }
  }

  gateDb(targetPath);
}

/** The invariant gate over a freshly-built db: referential integrity + every posted entry balances. */
function gateDb(dbPath: string): void {
  const db = new Database(dbPath, { readonly: true });
  try {
    const fk = db.pragma('foreign_key_check') as unknown[];
    if (fk.length > 0) throw new BuildError('referential_integrity', 'gate');
    const entries = db.prepare("SELECT id FROM \"journal_entry\" WHERE status = 'posted'").all() as {
      id: string;
    }[];
    for (const entry of entries) {
      const sums = db
        .prepare(
          'SELECT COALESCE(SUM(base_debit_minor),0) AS d, COALESCE(SUM(base_credit_minor),0) AS c FROM "journal_line" WHERE entry_id = ?',
        )
        .get(entry.id) as { d: number; c: number };
      if (sums.d !== sums.c) throw new BuildError('unbalanced_entry', 'gate');
    }
  } finally {
    db.close();
  }
}

// --- the reads ---------------------------------------------------------------------------------

/** `env_list`: every environment with its status, standard tiers pinned first. FAILS LOUD on tamper. */
export function envList(deps: LandscapeDeps): Result {
  let file: LandscapeControlFile;
  try {
    file = readOrBootstrap(deps);
  } catch (e) {
    return integrityError(e);
  }
  // `current` is the environment set active, `open` the one whose book this session has open: they differ until a restart.
  const open = deps.openDbPath === undefined ? [] : environmentsOnLedger(file.environments, deps.openDbPath).same;
  const environments = orderedNames(file.environments).map((n) => ({ ...envView(file.environments[n]!, file.active), open: open.some((e) => e.name === n) }));
  return ok({ environments, active: file.active, count: environments.length });
}

/** `env_status`: detail one environment (freshness, guard, code-channel drift). FAILS LOUD on tamper. */
export function envStatus(deps: LandscapeDeps, input: { name?: unknown }): Result {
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
  // Code-channel drift (D-ENV-6): compare the recorded channel to the one this process was built from,
  // when known. v1 records and WARNS; it does not auto-provision a matching build.
  const drift =
    deps.currentCodeChannel === undefined
      ? 'unknown'
      : deps.currentCodeChannel === env.code_channel
        ? 'none'
        : 'drifted';
  return ok({
    environment: envView(env, file.active),
    current: env.name === file.active,
    codeChannelDrift: drift,
    builtCodeChannel: deps.currentCodeChannel ?? null,
  });
}

/** `env_current`: the active environment for this face, and whether it is read-only. */
export function envCurrent(deps: LandscapeDeps): Result {
  let file: LandscapeControlFile;
  try {
    file = readOrBootstrap(deps);
  } catch (e) {
    return integrityError(e);
  }
  const env = file.environments[file.active];
  if (env === undefined) {
    // The active pointer names a missing env: report it rather than silently inventing one.
    return err('active_environment_missing', { active: file.active });
  }
  return ok({ active: file.active, environment: envView(env, file.active), readOnly: isReadOnly(env) });
}

// --- the writes (P8: unconfirmed returns a plan and changes nothing) ---------------------------

/** `env_switch`: set the active environment for the local face. Switching to a served/main env is */
/** allowed but marks the face read-only (finding #13); destructive verbs stay refused on `main`. */
export function envSwitch(deps: LandscapeDeps, input: SwitchInput): Result {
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

  if (input.confirmed !== true) {
    return ok({ staged: true, plan: { from: file.active, to: name, readOnly: isReadOnly(env) } });
  }

  try {
    const written = writeLandscape(
      deps.supportDir,
      { version: 1, environments: file.environments, active: name },
      { at: deps.now(), actor: deps.actor, action: 'env_switch', target: name, outcome: 'switched' },
      file.audit_head,
    );
    return ok({ active: written.active, previous: file.active, readOnly: isReadOnly(env) });
  } catch (e) {
    return integrityError(e);
  }
}

/** `env_create`: provision a new environment's data root and populate it per its policy. */
export function envCreate(deps: LandscapeDeps, input: CreateInput): Result {
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (name.length === 0) return err('invalid_input', { field: 'name' });
  // A name is an id and part of a filesystem path: no separators, no traversal.
  if (/[\\/]/.test(name) || name === '.' || name === '..') return err('invalid_input', { field: 'name' });

  const policy = input.policy;
  if (policy !== 'synthetic' && policy !== 'copy' && policy !== 'live') {
    return err('invalid_input', { field: 'policy', allowed: ['synthetic', 'copy', 'live'] });
  }
  if (policy === 'copy') {
    // Phase B: compose the create checks + the copy + sanitize + secret-neutralization path.
    return envCreateCopy(deps, input);
  }

  let file: LandscapeControlFile;
  try {
    file = readOrBootstrap(deps);
  } catch (e) {
    return integrityError(e);
  }
  if (name in file.environments) return err('environment_exists', { name });

  const tierRank = resolveTierRank(name, input.tierRank);
  if (tierRank === undefined) return err('invalid_input', { field: 'tierRank' });

  const runtimeTarget: RuntimeTarget = input.runtimeTarget === 'served' ? 'served' : 'local';
  const guardTier: GuardTier = 'open'; // only `main` is ever protected (section 2).
  const dbPath =
    typeof input.dbPath === 'string' && input.dbPath.trim().length > 0
      ? input.dbPath.trim()
      : join(deps.environmentsRoot, name, 'till.db');

  const taken = newDataRootRefusal(deps, file.environments, name, dbPath);
  if (taken !== undefined) return taken;

  // PATH CONFINEMENT (M01 security review F1, D59 critic): confine the data root to the environments
  // root and build from the RESOLVED path, so a trailing slash or a symlinked ancestor cannot slip
  // the check or EISDIR mid-build. The copy path is confined too, in `envCreateCopy` (copy.ts).
  const confined = confineDataRoot(dbPath, deps.environmentsRoot);
  if ('rejected' in confined) return confined.rejected;
  const resolvedDb = confined.resolvedDb;

  const seedName = policy === 'synthetic' ? (typeof input.seed === 'string' && input.seed.length > 0 ? input.seed : DEFAULT_SEED) : null;
  if (policy === 'synthetic' && seedName !== null && deps.seeders[seedName] === undefined) {
    return err('unknown_seed', { seed: seedName, available: Object.keys(deps.seeders).sort() });
  }

  const codeChannel = typeof input.codeChannel === 'string' && input.codeChannel.length > 0 ? input.codeChannel : name;

  if (input.confirmed !== true) {
    return ok({
      staged: true,
      plan: { name, policy, codeChannel, dbPath: resolvedDb, dataPolicy: policy, tierRank, runtimeTarget, seed: seedName },
    });
  }

  // BUILD-THEN-SWAP even on create: build into a temp file, gate, then move into place, so a failed
  // seed leaves no half-written data root and never records an env that does not have a valid ledger.
  // Build/rename use the RESOLVED path (never the raw `dbPath`), so a trailing slash cannot EISDIR.
  const building = buildingOf(resolvedDb);
  try {
    buildDb(deps, policy as 'synthetic' | 'live', seedName ?? '', building);
  } catch (e) {
    removeDbFiles(building);
    if (e instanceof BuildError) {
      return e.reason === 'unknown_seed'
        ? err('unknown_seed', { seed: seedName, available: Object.keys(deps.seeders).sort() })
        : err('seed_failed', { phase: e.phase, reason: e.reason });
    }
    throw e;
  }
  const swapped = swapOrRefuse(building, resolvedDb, name, false);
  if (swapped !== undefined) return swapped;

  const now = deps.now();
  const env: Environment = {
    name,
    code_channel: codeChannel,
    db_path: resolvedDb,
    support_dir: join(deps.environmentsRoot, name, 'support'),
    backup_dir: join(deps.environmentsRoot, name, 'backups'),
    data_policy: policy,
    source_env: null,
    sanitization: null,
    guard_tier: guardTier,
    runtime_target: runtimeTarget,
    tier_rank: tierRank,
    created_at: now,
    last_refresh_at: now,
    seed: seedName,
  };
  try {
    const written = writeLandscape(
      deps.supportDir,
      { version: 1, environments: { ...file.environments, [name]: env }, active: file.active },
      { at: now, actor: deps.actor, action: 'env_create', target: name, outcome: 'created' },
      file.audit_head,
    );
    return ok({ environment: envView(written.environments[name]!, written.active), created: true });
  } catch (e) {
    return integrityError(e);
  }
}

/** `env_reset`: wipe and repopulate an environment from its data policy, BUILD-THEN-SWAP (finding #5). */
export function envReset(deps: LandscapeDeps, input: ResetInput): Result {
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

  // main protection by DATA ROOT (finding #3) AND by guard tier: either makes reset refuse.
  const inUse = ledgerActRefusal(deps, file.environments, env, 'main is protected against reset (the landscape law)');
  if (inUse !== undefined) return inUse;
  // Active-env guard (finding #11): reset the active env only after switching away. A forced call goes
  // on to the swap, whose quiesce refuses the ledger the serving face holds (target_in_use, R1-L3).
  if (name === file.active && input.force !== true) {
    return err('environment_active', { name, hint: 'switch away first' });
  }
  // copy policy is Phase B: reset of a copy-policy env re-copies from its recorded source (build-then-swap).
  if (env.data_policy === 'copy') {
    return envResetCopy(deps, input);
  }

  const seedName =
    env.data_policy === 'synthetic'
      ? typeof input.seed === 'string' && input.seed.length > 0
        ? input.seed
        : (env.seed ?? DEFAULT_SEED)
      : null;
  if (env.data_policy === 'synthetic' && seedName !== null && deps.seeders[seedName] === undefined) {
    return err('unknown_seed', { seed: seedName, available: Object.keys(deps.seeders).sort() });
  }

  if (input.confirmed !== true) {
    return ok({ staged: true, plan: { name, dataPolicy: env.data_policy, seed: seedName, willRebuild: true } });
  }

  // BUILD-THEN-SWAP: build into a temp file and gate it. On ANY failure the prior env db is untouched
  // and still selectable (matrix E3a); only a passing build is swapped into place.
  const building = buildingOf(env.db_path);
  try {
    buildDb(deps, env.data_policy as 'synthetic' | 'live', seedName ?? '', building);
  } catch (e) {
    removeDbFiles(building);
    if (e instanceof BuildError) {
      return e.reason === 'unknown_seed'
        ? err('unknown_seed', { seed: seedName, available: Object.keys(deps.seeders).sort() })
        : err('seed_failed', { phase: e.phase, reason: e.reason });
    }
    throw e;
  }
  // env_reset IS the rebuild: a ledger file that is not a database is replaced (R1-M1).
  const told = shadowFilesOf(env.db_path).filter((f) => mayKnowShadow(deps, env, f.workspaceId)).map((f) => f.workspaceId);
  const left: string[] = [];
  const swapped = swapOrRefuse(building, env.db_path, name, true, left);
  if (swapped !== undefined) return swapped;

  const now = deps.now();
  const updated: Environment = { ...env, last_refresh_at: now, seed: seedName };
  try {
    const written = writeLandscape(
      deps.supportDir,
      { version: 1, environments: { ...file.environments, [name]: updated }, active: file.active },
      { at: now, actor: deps.actor, action: 'env_reset', target: name, outcome: 'reset' },
      file.audit_head,
    );
    return ok({ name, reset: true, seed: seedName, environment: envView(written.environments[name]!, written.active), ...notRemoved(left.filter((ws) => told.includes(ws))) });
  } catch (e) {
    return integrityError(e);
  }
}

/**
 * Whether this caller may be told about a workspace's payroll test file: both payroll rights in that book, judged as a
 * raw copy is (clause 3's judge). Without them the answer says nothing of it (Q00 "Backups and copies").
 */
export function mayKnowShadow(deps: LandscapeDeps, env: Pick<Environment, 'db_path' | 'name'>, workspaceId: string): boolean {
  const judged = deps.listJudge?.({ sourceWorkspaceId: workspaceId, sourceDbPath: env.db_path, sourceEnv: env.name, list: WHOLE_COPY_RIGHTS });
  return Array.isArray(judged) && judged.length === 0;
}

/** Payroll test files that outlived their book because they could not be removed, named in the answer (never silent). */
function notRemoved(workspaceIds: readonly string[]): { warnings?: { code: 'shadow_not_removed'; workspaceIds: readonly string[] }[] } {
  return workspaceIds.length === 0 ? {} : { warnings: [{ code: 'shadow_not_removed', workspaceIds }] };
}

/**
 * Swap a gated build into place (`swapInto`, the one atomic, durable swap shared with the copy path),
 * or refuse: on a refused swap the build is dropped and the prior ledger stays exactly as it was. `left` collects the
 * workspaces whose payroll test file could not be removed.
 */
function swapOrRefuse(building: string, target: string, environment: string, rebuild: boolean, left: string[] = []): Result | undefined {
  try {
    swapInto(building, target, { replaceUnreadable: rebuild });
    // Lohn L2 (r7 critic M3): a reset rebuilt the book, so no shadow file of a workspace it no longer holds stays.
    left.push(...shadowDeleteAllExcept(target, workspaceIdsIn(target)).left);
    return undefined;
  } catch (e) {
    removeDbFiles(building);
    // The environment's NAME rides along (as `name` and `target`, the copy path's field), so a surface
    // can say which environment is open elsewhere instead of rendering an empty «».
    if (e instanceof LandscapeSwapError) return err('swap_refused', { reason: e.reason, name: environment, target: environment });
    throw e;
  }
}

/** The workspace ids of a ledger file, read-only. */
function workspaceIdsIn(dbPath: string): string[] {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    return (db.prepare('SELECT id FROM "workspace"').all() as { id: string }[]).map((r) => r.id);
  } finally {
    db.close();
  }
}

/** `env_delete`: remove a named env's data root and landscape entry (guarded, P8). */
export function envDelete(deps: LandscapeDeps, input: DeleteInput): Result {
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

  // main is always refused, by guard tier AND by data root (E7, finding #3).
  const inUse = ledgerActRefusal(deps, file.environments, env, 'main is protected against deletion');
  if (inUse !== undefined) return inUse;
  // A standard tier is structural: refuse without force, and point at reset (E9a).
  if (isStandardEnvironment(name) && input.force !== true) {
    return err('standard_tier', { name, hint: 'the three tiers are structural; use reset, or pass force' });
  }
  // The active env cannot be deleted out from under the face (E9b).
  if (name === file.active) {
    return err('environment_active', { name, hint: 'switch away first, then delete' });
  }

  if (input.confirmed !== true) {
    return ok({ staged: true, plan: { name, willRemoveDataRoot: env.db_path } });
  }

  // Asked while the environment's books still stand.
  const told = shadowFilesOf(env.db_path).filter((f) => mayKnowShadow(deps, env, f.workspaceId)).map((f) => f.workspaceId);
  removeDbFiles(env.db_path);
  // Lohn L2 (r7 critic M3): the environment's shadow payroll files go with its book.
  const swept = shadowDeleteAllExcept(env.db_path, []);
  const remaining: Record<string, Environment> = { ...file.environments };
  delete remaining[name];
  try {
    const written = writeLandscape(
      deps.supportDir,
      { version: 1, environments: remaining, active: file.active },
      { at: deps.now(), actor: deps.actor, action: 'env_delete', target: name, outcome: 'deleted' },
      file.audit_head,
    );
    return ok({ name, deleted: true, count: Object.keys(written.environments).length, ...notRemoved(swept.left.filter((ws) => told.includes(ws))) });
  } catch (e) {
    return integrityError(e);
  }
}

interface RenameInput {
  name?: unknown;
  newName?: unknown;
  confirmed?: unknown;
}

/**
 * `env_rename` (be-env-rename): another name for a named environment. Only the record changes: its books, backups and
 * support folder stay where they are, so nothing a running TILL has open moves. Every other record that names it follows
 * (the switch pointer, and the source of the copies taken from it), so a reset still finds where its data came from.
 */
export function envRename(deps: LandscapeDeps, input: RenameInput): Result {
  const name = typeof input.name === 'string' ? input.name : '';
  if (name.length === 0) return err('invalid_input', { field: 'name' });
  const newName = typeof input.newName === 'string' ? input.newName.trim() : '';
  // The rule of `env_create`: a name can become part of a path.
  if (newName.length === 0 || /[\\/]/.test(newName) || newName === '.' || newName === '..' || newName === '__proto__') return err('invalid_input', { field: 'newName' });
  let file: LandscapeControlFile;
  try {
    file = readOrBootstrap(deps);
  } catch (e) {
    return integrityError(e);
  }
  const env = Object.hasOwn(file.environments, name) ? file.environments[name] : undefined;
  if (env === undefined) return err('environment_not_found', { name });
  // The three tiers are found by their names (`isStandardEnvironment`), so those never move, and nobody else takes one.
  if (isStandardEnvironment(name)) return err('standard_tier', { name, hint: 'main, test and develop keep their names; only a named environment can be renamed' });
  if (isStandardEnvironment(newName) || Object.hasOwn(file.environments, newName)) return err('environment_exists', { name: newName });

  const copies = Object.values(file.environments).filter((e) => e.source_env === name).map((e) => e.name).sort();
  const active = file.active === name;
  if (input.confirmed !== true) return ok({ staged: true, plan: { from: name, to: newName, active, copiesThatFollow: copies, dataRootStays: env.db_path } });

  const environments: Record<string, Environment> = {};
  for (const e of Object.values(file.environments)) {
    const own = e.name === name ? newName : e.name;
    environments[own] = { ...e, name: own, source_env: e.source_env === name ? newName : e.source_env };
  }
  try {
    writeLandscape(
      deps.supportDir,
      { version: 1, environments, active: active ? newName : file.active },
      { at: deps.now(), actor: deps.actor, action: 'env_rename', target: newName, outcome: 'renamed', detail: { previousName: name } },
      file.audit_head,
    );
    return ok({ name: newName, previousName: name, active, copiesThatFollow: copies.map((c) => (c === name ? newName : c)) });
  } catch (e) {
    return integrityError(e);
  }
}

// Re-exported so a caller (and a test) can read the standard ranks without importing tierRank too.
export { RANK_MAIN, RANK_TEST, RANK_DEVELOP, STANDARD_TIER_RANKS };
