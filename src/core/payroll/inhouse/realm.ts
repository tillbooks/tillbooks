/**
 * D282 points 10 and 11 (Lohn L2, Q00 "Two realms, one engine"): THE ONE BINDING OF THE IN-HOUSE ENGINE TO ITS TABLES.
 *
 * `payrollRealm` answers `shadow` under `payroll.mode = handoff`, `live` under `inhouse`, and refuses `payroll_mode_off`
 * under `off`. The shadow realm is the workspace's shadow connection plus a frozen map of its table names; the live
 * realm is the book connection plus the live names. A realm object carries NO posting, payment, file, mail or event
 * handle (its type has none), so a compute path under `handoff` has nothing to call that reaches the ledger, a bank row
 * or a file. The shadow READS the book through `ctx` (employees, cost centres, accounts) and WRITES only through the
 * shadow connection.
 *
 * A shadow write (`realmWrite`):
 *  1. takes the shadow file's write lock FIRST (`BEGIN IMMEDIATE` on the shadow connection) and only then reads
 *     `payroll.mode` from the book (r7 LOW m), so a write racing the switch is answered in the realm it lands in;
 *  2. answers a spent key from `payroll_shadow_replays` (the registry skipped the book's claim for `realm: 'shadow'`),
 *     refusing the same key with other arguments `idempotency_key_conflict` naming the fields (`keyedRealmCall` asks
 *     the same before the verb reads its input, where the registry claims a book verb's arguments);
 *  3. runs the verb, and on success appends its A03 rows to `payroll_shadow_audit` and its key to the replays, all in
 *     the one shadow transaction; a refusal rolls everything back (a refused first write leaves no file).
 * Nothing is written in the book: no `audit_log`, no `idempotency`, no `idempotency_args`, no event.
 */

import type Database from 'better-sqlite3';

import type { WorkspaceContext } from '../../context.js';
import { err } from '../../result.js';
import type { Result } from '../../result.js';
import { effectivePayrollMode } from '../mode.js';
import { freeTextPolicy, verbArgsIdentity } from '../../agent/argsIdentity.js';
import { appendAuditLog } from '../../ledger/auditLog.js';
import { claimIdempotencyArgs, differingArgs, excludedFreeText, idempotencyKeyConflict } from '../../store/idempotencyArgs.js';
import { INHOUSE_TABLES, LIVE_TABLES as LIVE_SCHEMA, columnsMissing, liveName, liveTablesDdl, renewPersonPay, shadowName } from './schema.js';
import {
  ShadowGenerationNewerError,
  ShadowTenantError,
  ShadowUnreadableError,
  appendShadowAudit,
  recordShadowReplay,
  shadowReplayOf,
  withShadowRead,
  withShadowWrite,
} from './shadowStore.js';

export type PayrollMode = 'off' | 'handoff' | 'inhouse';

/** The table names of one realm, by logical name (`wagetypes` -> `payroll_shadow_wagetypes` or `payroll_wagetypes`). */
export type RealmTables = Readonly<Record<string, string>>;

/** A realm: a connection and its table names. No posting, payment, file, mail or event handle. */
export interface PayrollRealm {
  readonly kind: 'shadow' | 'live';
  readonly workspaceId: string;
  readonly db: Database.Database;
  readonly tables: RealmTables;
}

const SHADOW_TABLES: RealmTables = Object.freeze(Object.fromEntries(INHOUSE_TABLES.map((t) => [t.name, shadowName(t.name)])));
const LIVE_TABLES: RealmTables = Object.freeze(Object.fromEntries(LIVE_SCHEMA.map((t) => [t.name, liveName(t.name)])));

/**
 * The EFFECTIVE payroll mode of the book, read only through `effectivePayrollMode` (`../mode.ts`, rulings R-L35 and
 * R-L37): `off` when stored off, else `handoff` until a completed switch record exists. A stored `inhouse` never
 * makes a book live in-house.
 */
export function payrollModeOf(ctx: WorkspaceContext): PayrollMode {
  return effectivePayrollMode(ctx);
}

/** Which realm a set-up or compute verb acts in, or the refusal under `off`. */
export function payrollRealm(ctx: WorkspaceContext): 'shadow' | 'live' | Result {
  const mode = payrollModeOf(ctx);
  if (mode === 'off') return modeOff();
  return mode === 'inhouse' ? 'live' : 'shadow';
}

const modeOff = (): Result => err('payroll_mode_off', { reason: 'payroll is switched off for this book' });

function shadowFault(e: unknown): Result | undefined {
  if (e instanceof ShadowGenerationNewerError) {
    return err('shadow_generation_newer', { fileGeneration: e.fileGeneration, reason: 'the shadow payroll file was written by a newer TILL; update TILL' });
  }
  if (e instanceof ShadowUnreadableError) {
    return err('shadow_unreadable', { reason: 'the payroll test file of this book is damaged; the book itself is not affected' });
  }
  if (e instanceof ShadowTenantError) return err('shadow_tenant_mismatch', { table: e.table });
  return undefined;
}

function liveTableExists(db: Database.Database, name: string): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
}

/**
 * The live tables as a read names them, or null while the book holds none. A table an earlier build did not know reads as
 * empty until the next write adds it (`liveWrite`), a column as its default: a read creates nothing, and hides none of the rows that are there.
 */
function liveTablesForRead(db: Database.Database): Record<string, string> | null {
  const held = new Set(LIVE_SCHEMA.map((t) => t.name).filter((n) => liveTableExists(db, liveName(n))));
  if (held.size === 0) return null;
  const empty = (columns: readonly string[]): string => `(SELECT ${['rowid', ...columns].map((c) => `NULL AS ${c}`).join(', ')} WHERE 0)`;
  const whole = (table: string): string => {
    const missing = columnsMissing(db, table, liveName(table));
    return missing.length === 0 ? liveName(table) : `(SELECT rowid AS rowid, *, ${missing.map((c) => `${c.reads} AS ${c.name}`).join(', ')} FROM ${liveName(table)})`;
  };
  return Object.fromEntries(LIVE_SCHEMA.map((t) => [t.name, held.has(t.name) ? whole(t.name) : empty(t.columns.map((c) => c.name))]));
}

/**
 * Read in the realm of the book's mode. `fn` gets the realm, or null when the realm holds nothing yet (no shadow
 * file; no live tables). Creates nothing.
 */
export function realmRead(ctx: WorkspaceContext, fn: (realm: PayrollRealm | null) => Result): Result {
  const which = payrollRealm(ctx);
  if (typeof which !== 'string') return which;
  if (which === 'live') {
    const db = ctx.store.db;
    const tables = liveTablesForRead(db);
    return fn(tables === null ? null : { kind: 'live', workspaceId: ctx.workspaceId, db, tables });
  }
  try {
    return withShadowRead(ctx.store, ctx.workspaceId, (db) => fn(db === null ? null : { kind: 'shadow', workspaceId: ctx.workspaceId, db, tables: SHADOW_TABLES }));
  } catch (e) {
    const fault = shadowFault(e);
    if (fault !== undefined) return fault;
    throw e;
  }
}

/** What a realm write records: its A03 events, in order. */
export interface RealmAudit {
  record(entityKind: string, entityId: string, action: string): void;
}

const keyOf = (input: Record<string, unknown>): string | undefined => (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0 ? input.idempotencyKey : undefined);

/**
 * What a shadow verb answers under a key it already spent, or undefined for a fresh key: the first answer for the same
 * arguments, `idempotency_key_conflict` naming the fields for others. The identity, the version and the free-text policy
 * (`idempotency.hash_free_text`) are the book's own (N01 US-N01.5), so one key means the same on both sides.
 */
function answerOfKey(ctx: WorkspaceContext, db: Database.Database, verb: string, key: string, input: Record<string, unknown>): Result | undefined {
  const spent = shadowReplayOf(db, ctx.workspaceId, verb, key);
  if (spent === undefined) return undefined;
  const fields = differingArgs(spent.args, verbArgsIdentity(verb, input), excludedFreeText(verb, freeTextPolicy(ctx)));
  return fields.length > 0 ? idempotencyKeyConflict(key, verb, fields) : (spent.answer as Result);
}

/**
 * The door of every write of this engine (N01 US-N01.5, where the registry claims a book verb's arguments): a spent key
 * is answered BEFORE the verb reads its input. Under `handoff` the workspace's shadow file holds the keys (`realmWrite`
 * asks again under its lock); in the live realm the book's own claim does.
 */
export function keyedRealmCall(ctx: WorkspaceContext, verb: string, input: Record<string, unknown>, run: () => Result): Result {
  const key = keyOf(input);
  const which = payrollRealm(ctx);
  // Switched off is the whole answer, whatever the input names.
  if (typeof which !== 'string') return which;
  if (key === undefined) return run();
  if (which === 'live') return claimIdempotencyArgs(ctx.store, { verb, workspaceId: ctx.workspaceId, input }, () => verbArgsIdentity(verb, input), () => freeTextPolicy(ctx), run);
  try {
    const known = withShadowRead(ctx.store, ctx.workspaceId, (db) => (db === null ? undefined : answerOfKey(ctx, db, verb, key, input)));
    if (known !== undefined) return known;
  } catch (e) {
    const fault = shadowFault(e);
    if (fault !== undefined) return fault;
    throw e;
  }
  return run();
}

/**
 * Write in the realm of the book's mode (see the module note). `fn` gets the realm and an audit sink and answers the
 * verb's Result; only an ok answer commits. `preview` runs the same steps and commits nothing: no row, no file, no key.
 */
export function realmWrite(
  ctx: WorkspaceContext,
  verb: string,
  input: Record<string, unknown>,
  fn: (realm: PayrollRealm, audit: RealmAudit) => Result,
  opts: { readonly preview?: boolean } = {},
): Result {
  const preview = opts.preview === true;
  const key = preview ? undefined : keyOf(input);
  const at = ctx.clock.now();
  try {
    const shadowAnswer = withShadowWrite(ctx.store, ctx.workspaceId, (db): { commit: boolean; value: Result | 'live' } => {
      // The lock is held; only now is the mode read (r7 LOW m).
      const which = payrollRealm(ctx);
      if (typeof which !== 'string') return { commit: false, value: which };
      if (which === 'live') return { commit: false, value: 'live' };
      if (key !== undefined) {
        const known = answerOfKey(ctx, db, verb, key, input);
        if (known !== undefined) return { commit: false, value: known };
      }
      const events: { entityKind: string; entityId: string; action: string }[] = [];
      const outcome = fn({ kind: 'shadow', workspaceId: ctx.workspaceId, db, tables: SHADOW_TABLES }, { record: (entityKind, entityId, action) => void events.push({ entityKind, entityId, action }) });
      if (!outcome.ok || preview) return { commit: false, value: outcome };
      for (const e of events) appendShadowAudit(db, ctx.workspaceId, ctx.ids.next('psh_audit'), { ...e, actor: ctx.actor, at });
      if (key !== undefined) recordShadowReplay(db, ctx.workspaceId, verb, key, verbArgsIdentity(verb, input), outcome, at);
      return { commit: true, value: outcome };
    });
    if (shadowAnswer !== 'live') return shadowAnswer;
  } catch (e) {
    const fault = shadowFault(e);
    if (fault !== undefined) return fault;
    throw e;
  }
  return liveWrite(ctx, verb, key, fn, preview);
}

/** The live realm (`inhouse`): the book connection, the book's own memo and audit (unreachable before L12). */
function liveWrite(ctx: WorkspaceContext, verb: string, key: string | undefined, fn: (realm: PayrollRealm, audit: RealmAudit) => Result, preview: boolean): Result {
  const compute = (): Result =>
    ctx.store.tx(() => {
      // Only the tables the book lacks: a later slice adds its own to a book that holds the earlier ones.
      for (const t of liveTablesDdl()) if (!liveTableExists(ctx.store.db, t.name)) ctx.store.db.exec(t.sql);
      for (const t of LIVE_SCHEMA) for (const c of columnsMissing(ctx.store.db, t.name, liveName(t.name))) ctx.store.db.exec(c.ddl);
      renewPersonPay(ctx.store.db, 'live');
      const events: { entityKind: string; entityId: string; action: string }[] = [];
      const outcome = fn(
        { kind: 'live', workspaceId: ctx.workspaceId, db: ctx.store.db, tables: LIVE_TABLES },
        { record: (entityKind, entityId, action) => void events.push({ entityKind, entityId, action }) },
      );
      if (!outcome.ok || preview) throw new RefusedLiveWrite(outcome);
      for (const e of events) appendAuditLog({ store: ctx.store, workspaceId: ctx.workspaceId, ids: ctx.ids }, { ...e, actor: ctx.actor, at: ctx.clock.now() });
      return outcome;
    });
  try {
    return key === undefined ? compute() : ctx.store.rememberIdempotent(ctx.workspaceId, key, verb, compute);
  } catch (e) {
    if (e instanceof RefusedLiveWrite) return e.result;
    throw e;
  }
}

class RefusedLiveWrite extends Error {
  constructor(readonly result: Result) {
    super('refused');
  }
}
