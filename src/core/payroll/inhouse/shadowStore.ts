/**
 * D282 points 11 and 12 (Lohn L2, Q00 "Shadow payroll", "The shadow file, one per workspace", "The seam", "The shadow
 * file's own schema and upgrades"): THE SHADOW STORE. The only file under `src/` that opens a shadow file.
 *
 * WHERE: one SQLite file per workspace beside the book, `<book>.payroll-shadow.<workspaceId>.sqlite`, its location a
 * function of the BOOK's canonical path (`shadowPathOf`, resolved the way `confineDataRoot` resolves a ledger path), so
 * a `.building` file or a scratch copy never names shadow files of its own: the copier passes the real book path. For
 * an in-memory book, a second in-memory database per workspace owned by the same store object (a `WeakMap` keyed by
 * the book connection). Created on the workspace's first shadow write that commits, never before: a read of a
 * workspace without a file reads nothing and creates nothing.
 *
 * NEVER ATTACHED. The book connection never sees a shadow table: the shadow is its own connection, so `sqlite_master`,
 * every schema walker, every reader and the book's idempotency and audit stores never meet a shadow row.
 *
 * §H-TENANT: every row carries `workspace_id`; every read and write here names it, and a row of another workspace in a
 * file is refused (`ShadowTenantError`). Archive, restore, backup, copy and delete act on one workspace's file only.
 *
 * GENERATION: the file carries its own `user_version` (`SHADOW_GENERATION`). A file of a newer generation is refused
 * (`ShadowGenerationNewerError`, answered `shadow_generation_newer`); an older one is copied into the same `pre-upgrade/`
 * folder under the same `TILL_PRE_UPGRADE_BACKUP` choice as the book before it is migrated (r7 LOW n).
 *
 * THE SEAM (the only book-side doors, census (a) (4) pins their callers): `shadowSnapshot`, `shadowSnapshotAll`,
 * `shadowRestore` (staged, through the one id chokepoint the caller hands in, `data/idRemap.ts`), `shadowDelete`,
 * `shadowFilesOf`, `shadowDeleteAllExcept`, `isShadowFileName` (a name only, no file is opened), and the bundle name `SHADOW_BUNDLE_NAME`.
 */

import { createHash, randomBytes } from 'node:crypto';
import { constants, copyFileSync, existsSync, linkSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

import Database from 'better-sqlite3';

import { auditCanonicalRow, auditHashRow } from '../../ledger/auditLog.js';
import type { ArgsIdentity } from '../../store/idempotencyArgs.js';
import { PRE_UPGRADE_DIR, preUpgradeBackupMode } from '../../store/pre-upgrade-backup.js';
import { applyDurableSync, fsyncDirectory, fsyncFile, makeDirectoryDurably, switchToWal, writeFileDurably } from '../../store/sqlite-store.js';
import { INHOUSE_TABLES, columnsMissing, renewPersonPay, shadowName, SHADOW_AUDIT_TABLE, SHADOW_REPLAYS_TABLE, shadowSchemaSql, shadowTableNames, shadowTablesDdl } from './schema.js';
import { textPattern } from '../../text/pattern.js';

/** The shadow file's own generation (its `user_version`). Moves only when a shadow table changes. */
export const SHADOW_GENERATION = 5;

/** This build's own steps, by the generation they lead to. 4: what a pension fund notified (L6). 5: the answer «not insured». */
const SHADOW_MIGRATIONS: Readonly<Record<number, (db: Database.Database) => void>> = {
  4: (db) => {
    for (const t of INHOUSE_TABLES) for (const c of columnsMissing(db, t.name, shadowName(t.name))) db.exec(c.ddl);
  },
  5: (db) => {
    for (const c of columnsMissing(db, 'person_pay', shadowName('person_pay'))) db.exec(c.ddl);
    renewPersonPay(db, 'shadow');
  },
};

/** The name of the shadow file inside a backup bundle (the one place the suffix is spelled, census (a) (3)). */
export const SHADOW_BUNDLE_NAME = 'payroll-shadow.sqlite';

const SUFFIX = 'payroll-shadow';

/** A book: its file path, or the store (a file-backed store is reduced to its path; an in-memory one is its own key). */
export type ShadowBook = string | { readonly db: Database.Database };

/** A shadow file of a newer generation than this build knows. */
export class ShadowGenerationNewerError extends Error {
  constructor(
    readonly fileGeneration: number,
    readonly path: string,
  ) {
    super(`shadow_generation_newer: ${path} is generation ${fileGeneration}, this build knows ${SHADOW_GENERATION}`);
  }
}

/** A row of another workspace inside a workspace's shadow file (§H-TENANT). */
export class ShadowTenantError extends Error {
  constructor(readonly table: string) {
    super(`a row of another workspace in ${table}`);
  }
}

/** A shadow audit chain that does not verify. */
export class ShadowAuditBrokenError extends Error {
  constructor(readonly workspaceId: string) {
    super(`the shadow audit chain of ${workspaceId} does not verify`);
  }
}

/** A shadow file SQLite cannot read (damaged, or not a database at all). */
export class ShadowUnreadableError extends Error {
  constructor(
    readonly path: string,
    readonly detail: string,
  ) {
    super(`shadow_unreadable: ${path} (${detail})`);
  }
}

/** SQLite's codes for a file that is damaged, is no database, or cannot be opened or read at all. */
const UNREADABLE = /^SQLITE_(NOTADB|CORRUPT|CANTOPEN|IOERR|PERM|READONLY|AUTH)/;

/** Another process holds the file: the one trouble that passes by itself (the caller answers the retryable `store_busy`). */
const LOCKED = /^SQLITE_(BUSY|LOCKED)/;

const codeOf = (e: unknown): string => String((e as { code?: unknown } | null)?.code ?? '');
const textOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Run `fn` on a shadow file; SQLite saying the file is unreadable becomes `ShadowUnreadableError`. */
function readingFile<T>(path: string, fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    if (UNREADABLE.test(codeOf(e))) throw new ShadowUnreadableError(path, textOf(e));
    throw e;
  }
}

/**
 * The rule of every act on the BOOK that takes the payroll test file along (R-L55): whatever is wrong with that file,
 * the act on the book goes on without it and says so. `unread` stands for any error but a lock.
 */
export function shadowOrUnread<T>(take: () => T): T | 'unread' {
  try {
    return take();
  } catch (e) {
    if (LOCKED.test(codeOf(e))) throw e;
    return 'unread';
  }
}

const WS_ID = /^[A-Za-z0-9_-]+$/;

function assertWorkspaceId(workspaceId: string): void {
  if (!WS_ID.test(workspaceId)) throw new Error(`invalid workspace id for a shadow file: ${JSON.stringify(workspaceId)}`);
}

/** The canonical path of a book file (the `confineDataRoot` resolution: realpath of the nearest existing ancestor). */
export function canonicalBookPath(bookPath: string): string {
  let cur = resolve(bookPath);
  const tail: string[] = [];
  while (!existsSync(cur)) {
    tail.unshift(basename(cur));
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  try {
    cur = realpathSync(cur);
  } catch {
    // keep the lexical resolution
  }
  return tail.length > 0 ? join(cur, ...tail) : cur;
}

/** The shadow file of one workspace beside a book. */
export function shadowPathOf(bookPath: string, workspaceId: string): string {
  assertWorkspaceId(workspaceId);
  return `${canonicalBookPath(bookPath)}.${SUFFIX}.${workspaceId}.sqlite`;
}

/** Is this the name of a file this module keeps beside a book (live, archive, staging, sidecar)? In any letter case. */
export function isShadowFileName(path: string): boolean {
  return basename(path).toLowerCase().includes(`.${SUFFIX}.`);
}

/** The archive a switch writes (L12): `<book>.payroll-shadow.<workspaceId>.<promotionId>.sqlite`. */
export function shadowArchivePathOf(bookPath: string, workspaceId: string, promotionId: string): string {
  assertWorkspaceId(promotionId);
  return `${canonicalBookPath(bookPath).concat(`.${SUFFIX}.`)}${workspaceId}.${promotionId}.sqlite`;
}

const stagingOf = (path: string): string => `${path}.staging`;

/** A book connection's file path, or null for an in-memory book. */
function filePathOf(db: Database.Database): string | null {
  if (db.memory || db.name === ':memory:' || db.name === '') return null;
  return db.name;
}

type BookKey = { kind: 'file'; path: string } | { kind: 'memory'; db: Database.Database };

function keyOf(book: ShadowBook): BookKey {
  if (typeof book === 'string') return book === ':memory:' || book === '' ? { kind: 'memory', db: undefined as never } : { kind: 'file', path: book };
  const path = filePathOf(book.db);
  return path === null ? { kind: 'memory', db: book.db } : { kind: 'file', path };
}

// --- in-memory shadows ----------------------------------------------------------------------------------------------

const MEMORY = new WeakMap<Database.Database, Map<string, Database.Database>>();

function memoryShadow(book: Database.Database, workspaceId: string): Database.Database | undefined {
  return MEMORY.get(book)?.get(workspaceId);
}

function setMemoryShadow(book: Database.Database, workspaceId: string, db: Database.Database | undefined): void {
  let map = MEMORY.get(book);
  if (map === undefined) {
    map = new Map();
    MEMORY.set(book, map);
  }
  const old = map.get(workspaceId);
  if (old !== undefined && old !== db && old.open) old.close();
  if (db === undefined) map.delete(workspaceId);
  else map.set(workspaceId, db);
}

// --- opening and the generation --------------------------------------------------------------------------------------

/** Options of `prepareShadowDb`; the defaults are this build's. A test passes a later generation and its steps. */
export interface ShadowOpenOptions {
  readonly generation?: number;
  /** Steps that bring a file from generation n-1 to n, keyed by n (n >= 2). */
  readonly migrations?: Readonly<Record<number, (db: Database.Database) => void>>;
  readonly env?: NodeJS.ProcessEnv;
}

function generationOf(db: Database.Database): number {
  return Number(db.pragma('user_version', { simple: true }));
}

function hasTable(db: Database.Database, name: string): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
}

/** Whether the connection holds any shadow table yet (a new file has none). */
function hasTables(db: Database.Database): boolean {
  return shadowTableNames().some((name) => hasTable(db, name));
}

/** The backup folder the pre-upgrade copies go into: the host's (`TILL_BACKUP_DIR`, `TILL_SUPPORT_DIR/backups`), else beside the book. */
function backupDirFor(path: string, env: NodeJS.ProcessEnv): string {
  const configured = env.TILL_BACKUP_DIR?.trim();
  if (configured !== undefined && configured !== '') return configured;
  const support = env.TILL_SUPPORT_DIR?.trim();
  if (support !== undefined && support !== '') return join(support, 'backups');
  return join(dirname(path), 'backups');
}

function assertGenerationReadable(db: Database.Database, path: string | null, target: number): void {
  const current = generationOf(db);
  if (current > target) throw new ShadowGenerationNewerError(current, path ?? ':memory:');
}

/**
 * Bring a shadow connection to this build's generation: create the schema on a fresh file; refuse a newer file; copy
 * an older file into `pre-upgrade/` (under `TILL_PRE_UPGRADE_BACKUP`) and then migrate it with the same schema function.
 */
export function prepareShadowDb(db: Database.Database, path: string | null, opts: ShadowOpenOptions = {}): void {
  const target = opts.generation ?? SHADOW_GENERATION;
  assertGenerationReadable(db, path, target);
  const current = generationOf(db);
  if (current === target) return;
  if (current === 0 && !hasTables(db)) {
    db.transaction(() => {
      db.exec(shadowSchemaSql());
      db.pragma(`user_version = ${target}`);
    })();
    return;
  }
  if (path !== null) {
    const env = opts.env ?? process.env;
    const mode = preUpgradeBackupMode(env);
    if (mode !== 'off') {
      try {
        shadowCopyInto(db, join(backupDirFor(path, env), PRE_UPGRADE_DIR, `${stampOf(new Date())}-shadow-generation-${current}`), basename(path));
      } catch (e) {
        if (mode === 'required') throw e;
      }
    }
  }
  db.transaction(() => {
    // Read again under the write lock: another process may have migrated the file since (its steps never run twice).
    const from = generationOf(db);
    if (from >= target) return;
    for (let n = from + 1; n <= target; n += 1) (opts.migrations ?? SHADOW_MIGRATIONS)[n]?.(db);
    // A table a later generation adds is created here; the ones the file holds stay as the migration left them.
    for (const t of shadowTablesDdl()) if (!hasTable(db, t.name)) db.exec(t.sql);
    db.pragma(`user_version = ${target}`);
  }).immediate();
}

function stampOf(now: Date): string {
  return now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

/** A consistent copy of an open shadow connection (WAL included) into `dir/name`. */
function shadowCopyInto(db: Database.Database, dir: string, name: string): string {
  makeDirectoryDurably(dir);
  const path = join(dir, name);
  writeFileDurably(path, db.serialize());
  return path;
}

/** How long a shadow connection waits for another process's lock. */
const BUSY_MS = 5000;

/** Open an EXISTING shadow file (a new one is only ever put in place whole, `placeNewFile`). */
function openFile(path: string, opts: ShadowOpenOptions = {}): Database.Database {
  return readingFile(path, () => openReadable(path, opts));
}

function openReadable(path: string, opts: ShadowOpenOptions): Database.Database {
  const db = new Database(path, { timeout: BUSY_MS, fileMustExist: true });
  try {
    // First of all: a file of a newer generation is left as it was, and the switch to WAL would write its header.
    assertGenerationReadable(db, path, opts.generation ?? SHADOW_GENERATION);
    switchToWal(db, BUSY_MS);
    applyDurableSync(db);
    prepareShadowDb(db, path, opts);
    return db;
  } catch (e) {
    db.close();
    throw e;
  }
}

/**
 * Open a serialized image in memory. An image of a WAL-mode file says so in its header (bytes 18 and 19 = 2), which an
 * in-memory database cannot honour ("unable to open database file"), so the copy is read as a rollback-journal image.
 */
function fromImage(bytes: Buffer): Database.Database {
  const copy = Buffer.from(bytes);
  if (copy.length > 19 && copy[18] === 2 && copy[19] === 2) {
    copy[18] = 1;
    copy[19] = 1;
  }
  return new Database(copy);
}

function openMemory(bytes?: Buffer): Database.Database {
  const db = bytes === undefined ? new Database(':memory:') : fromImage(bytes);
  prepareShadowDb(db, null);
  return db;
}

/**
 * Finish a restore that was killed between the book's commit and the shadow's: a complete staging file of a workspace
 * the BOOK already holds is that workspace's payroll file. Everyone who asks for a shadow asks on behalf of a workspace
 * of the book, and before the book commits no one knows the restored id, so the first to look lands it. A staging file
 * is only ever written whole (`writeFileDurably`).
 */
function finishKilledRestore(path: string): void {
  if (existsSync(path) || !existsSync(stagingOf(path))) return;
  try {
    renameSync(stagingOf(path), path);
    fsyncDirectory(dirname(path));
  } catch (e) {
    // The restore itself, still running, landed it a moment earlier.
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
}

// --- the engine's own doors (only `realm.ts` calls them) -------------------------------------------------------------

/** Whether the workspace has a shadow file (or an in-memory shadow). */
export function shadowExists(book: ShadowBook, workspaceId: string): boolean {
  const k = keyOf(book);
  if (k.kind === 'memory') return k.db !== undefined && memoryShadow(k.db, workspaceId) !== undefined;
  const path = shadowPathOf(k.path, workspaceId);
  finishKilledRestore(path);
  return existsSync(path);
}

/**
 * Read a workspace's shadow: `fn` gets the connection, or null when the workspace has no shadow (nothing is created).
 * Throws `ShadowGenerationNewerError` for a file this build cannot read.
 */
export function withShadowRead<T>(book: ShadowBook, workspaceId: string, fn: (db: Database.Database | null) => T): T {
  assertWorkspaceId(workspaceId);
  const k = keyOf(book);
  if (k.kind === 'memory') return fn(k.db === undefined ? null : (memoryShadow(k.db, workspaceId) ?? null));
  const path = shadowPathOf(k.path, workspaceId);
  finishKilledRestore(path);
  if (!existsSync(path)) return fn(null);
  const db = openFile(path);
  try {
    readingFile(path, () => assertOneTenant(db, workspaceId));
    return fn(db);
  } finally {
    db.close();
  }
}

/** Run `fn` in one `BEGIN IMMEDIATE` transaction on `db`: commit when it says so, else (or on a throw) roll back. */
function inShadowTx<T>(db: Database.Database, fn: (db: Database.Database) => { commit: boolean; value: T }): { commit: boolean; value: T } {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn(db);
    if (out.commit) db.exec('COMMIT');
    return out;
  } finally {
    if (db.inTransaction) db.exec('ROLLBACK');
  }
}

/**
 * Put a NEW shadow file in place, whole, or answer false when another process put one there first. The bytes are
 * written and synced under a name of this process's own and LINKED to the final one, which fails when the name is
 * taken: a first write never replaces, and never deletes, what a second process committed in the meantime.
 */
function placeNewFile(path: string, bytes: Buffer): boolean {
  const own = join(dirname(path), `.${basename(path)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    writeFileDurably(own, bytes);
    try {
      linkSync(own, path);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? '';
      // A file system without hard links: an exclusive copy, which also refuses a taken name.
      if (!NO_HARD_LINKS.has(code)) throw e;
      copyFileSync(own, path, constants.COPYFILE_EXCL);
      fsyncFile(path);
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw e;
  } finally {
    rmSync(own, { force: true });
  }
  fsyncDirectory(dirname(path));
  return true;
}

const NO_HARD_LINKS: ReadonlySet<string> = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EMLINK']);

/**
 * Write a workspace's shadow in ONE transaction. `fn` answers whether to commit (`commit: true`) and a value; anything
 * else, or a throw, rolls back.
 *
 * An existing file: its write lock is taken first (`BEGIN IMMEDIATE`), then `fn` runs. A workspace with NO file: the
 * first write is computed in memory and put in place whole (`placeNewFile`), so a refused first write never touches the
 * disk; when another process placed the file first, the write starts over on that file. (The switch of L12 creates the
 * file before it takes the lock, so a first write racing it starts over too and reads the mode under that lock.)
 */
export function withShadowWrite<T>(book: ShadowBook, workspaceId: string, fn: (db: Database.Database) => { commit: boolean; value: T }): T {
  assertWorkspaceId(workspaceId);
  const k = keyOf(book);
  if (k.kind === 'memory') {
    if (k.db === undefined) throw new Error('an in-memory shadow needs its book connection');
    const existing = memoryShadow(k.db, workspaceId);
    const db = existing ?? openMemory();
    let kept = existing !== undefined;
    try {
      const out = inShadowTx(db, fn);
      if (out.commit && !kept) {
        setMemoryShadow(k.db, workspaceId, db);
        kept = true;
      }
      return out.value;
    } finally {
      if (!kept) db.close();
    }
  }
  const path = shadowPathOf(k.path, workspaceId);
  finishKilledRestore(path);
  if (!existsSync(path)) {
    const db = openMemory();
    try {
      const out = inShadowTx(db, fn);
      if (!out.commit || placeNewFile(path, db.serialize())) return out.value;
    } finally {
      db.close();
    }
  }
  const db = openFile(path);
  try {
    return inShadowTx(db, (conn) => {
      readingFile(path, () => assertOneTenant(conn, workspaceId));
      return fn(conn);
    }).value;
  } finally {
    db.close();
  }
}

/** §H-TENANT: a shadow file holds rows of its own workspace only. */
function assertOneTenant(db: Database.Database, workspaceId: string): void {
  for (const table of shadowTableNames()) {
    const other = db.prepare(`SELECT 1 FROM ${table} WHERE workspace_id <> ? LIMIT 1`).get(workspaceId);
    if (other !== undefined) throw new ShadowTenantError(table);
  }
}

// --- the shadow audit (A03 chain) and the replays --------------------------------------------------------------------

const GENESIS = '';

export interface ShadowAuditEvent {
  readonly entityKind: string;
  readonly entityId: string;
  readonly action: string;
  readonly actor: string;
  readonly at: string;
}

/** Append one row to the workspace's shadow audit chain (inside the caller's shadow transaction). */
export function appendShadowAudit(db: Database.Database, workspaceId: string, id: string, event: ShadowAuditEvent): string {
  const head = db.prepare(`SELECT hash FROM ${SHADOW_AUDIT_TABLE} WHERE workspace_id = ? ORDER BY rowid DESC LIMIT 1`).get(workspaceId) as
    | { hash: string }
    | undefined;
  const prev = head?.hash ?? GENESIS;
  const hash = auditHashRow(prev, auditCanonicalRow({ id, workspaceId, ...event }));
  db.prepare(
    `INSERT INTO ${SHADOW_AUDIT_TABLE} (id, workspace_id, entity_kind, entity_id, action, actor, at, prev_hash, hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, workspaceId, event.entityKind, event.entityId, event.action, event.actor, event.at, head === undefined ? null : prev, hash);
  return hash;
}

interface AuditRow {
  id: string;
  workspace_id: string;
  entity_kind: string;
  entity_id: string;
  action: string;
  actor: string;
  at: string;
  prev_hash: string | null;
  hash: string;
}

/** Whether the workspace's shadow audit chain verifies; the head hash with it. */
export function verifyShadowAudit(db: Database.Database, workspaceId: string): { ok: boolean; rows: number; head: string | null } {
  const rows = db.prepare(`SELECT * FROM ${SHADOW_AUDIT_TABLE} WHERE workspace_id = ? ORDER BY rowid`).all(workspaceId) as AuditRow[];
  let prev = GENESIS;
  for (const [i, r] of rows.entries()) {
    if ((i === 0 ? null : prev) !== r.prev_hash) return { ok: false, rows: rows.length, head: null };
    const hash = auditHashRow(prev, auditCanonicalRow({ id: r.id, workspaceId: r.workspace_id, entityKind: r.entity_kind, entityId: r.entity_id, action: r.action, actor: r.actor, at: r.at }));
    if (hash !== r.hash) return { ok: false, rows: rows.length, head: null };
    prev = hash;
  }
  return { ok: true, rows: rows.length, head: rows.length === 0 ? null : prev };
}

/** What a shadow verb's key was spent on (its argument identity) and the answer it gave, or undefined. */
export function shadowReplayOf(db: Database.Database, workspaceId: string, verb: string, key: string): { args: ArgsIdentity; answer: unknown } | undefined {
  const row = db.prepare(`SELECT args_json, answer_json FROM ${SHADOW_REPLAYS_TABLE} WHERE workspace_id = ? AND verb = ? AND idem_key = ?`).get(workspaceId, verb, key) as
    | { args_json: string; answer_json: string }
    | undefined;
  return row === undefined ? undefined : { args: JSON.parse(row.args_json) as ArgsIdentity, answer: JSON.parse(row.answer_json) };
}

/** Record a shadow verb's key, its argument identity and its answer (inside the caller's shadow transaction). */
export function recordShadowReplay(db: Database.Database, workspaceId: string, verb: string, key: string, args: ArgsIdentity, answer: unknown, at: string): void {
  db.prepare(`INSERT INTO ${SHADOW_REPLAYS_TABLE} (workspace_id, verb, idem_key, args_json, answer_json, at) VALUES (?, ?, ?, ?, ?, ?)`).run(
    workspaceId,
    verb,
    key,
    JSON.stringify(args),
    JSON.stringify(answer),
    at,
  );
}

// --- files beside a book ---------------------------------------------------------------------------------------------

export interface ShadowFile {
  readonly path: string;
  readonly workspaceId: string;
  readonly kind: 'live' | 'archive' | 'staging';
  /** `-wal`, `-shm` or `-journal` for a sidecar, else null. */
  readonly sidecar: '-wal' | '-shm' | '-journal' | null;
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Every shadow file beside a book (live, archived and staging, sidecars included), with its workspace id. */
export function shadowFilesOf(bookPath: string): ShadowFile[] {
  const canon = canonicalBookPath(bookPath);
  const dir = dirname(canon);
  if (!existsSync(dir)) return [];
  // The temporary name of a durable write that was killed (`.<name>.<pid>.<hex>.tmp`) counts as staging.
  const re = textPattern(`^\\.{0,2}${escapeRe(basename(canon))}\\.${SUFFIX}\\.([A-Za-z0-9_-]+)(\\.[A-Za-z0-9_-]+)?\\.sqlite(\\.staging)?((?:\\.\\d+\\.[0-9a-f]+\\.tmp)*)(-wal|-shm|-journal)?$`);
  const out: ShadowFile[] = [];
  for (const name of readdirSync(dir).sort()) {
    const m = re.exec(name);
    if (m === null || m[1] === undefined) continue;
    out.push({
      path: join(dir, name),
      workspaceId: m[1],
      kind: m[3] !== undefined || m[4] !== '' ? 'staging' : m[2] !== undefined ? 'archive' : 'live',
      sidecar: (m[5] as ShadowFile['sidecar'] | undefined) ?? null,
    });
  }
  return out;
}

/** Remove a workspace's shadow: its live file, its archives and any staging file, each with `-wal` and `-shm`. */
export function shadowDelete(book: ShadowBook, workspaceId: string): number {
  assertWorkspaceId(workspaceId);
  const k = keyOf(book);
  if (k.kind === 'memory') {
    if (k.db === undefined || memoryShadow(k.db, workspaceId) === undefined) return 0;
    setMemoryShadow(k.db, workspaceId, undefined);
    return 1;
  }
  let removed = 0;
  for (const f of shadowFilesOf(k.path)) {
    if (f.workspaceId !== workspaceId) continue;
    rmSync(f.path, { force: true });
    removed += 1;
  }
  return removed;
}

/** What a sweep did: the workspaces whose files are gone, and the ones whose files could not be removed. */
export interface ShadowSweep {
  readonly removed: readonly string[];
  readonly left: readonly string[];
}

/**
 * Remove every shadow file beside a book whose workspace is not in `workspaceIds` (staging files included). It runs after
 * the book was already swapped, reset or deleted, so a file that cannot be removed never throws: it is named in `left`
 * and the caller says so.
 */
export function shadowDeleteAllExcept(bookPath: string, workspaceIds: readonly string[]): ShadowSweep {
  const keep = new Set(workspaceIds);
  return sweep(bookPath, new Set(shadowFilesOf(bookPath).map((f) => f.workspaceId).filter((ws) => !keep.has(ws))));
}

function sweep(bookPath: string, workspaceIds: ReadonlySet<string>): ShadowSweep {
  const removed: string[] = [];
  const left: string[] = [];
  for (const ws of [...workspaceIds].sort()) {
    try {
      shadowDelete(bookPath, ws);
      removed.push(ws);
    } catch {
      left.push(ws);
    }
  }
  return { removed, left };
}

/**
 * Remove the shadow of a workspace the book no longer holds, asked AFTER the transaction that deleted it committed (a
 * discard that rolls back keeps its file). A workspace that still stands keeps its file, whoever asks. Answers false
 * when a file is left; asking again (a replay of the discard) tries again.
 */
export function shadowDeleteGone(book: { readonly db: Database.Database }, workspaceId: string): boolean {
  if (book.db.prepare('SELECT 1 FROM workspace WHERE id = ?').get(workspaceId) !== undefined) return true;
  try {
    shadowDelete(book, workspaceId);
    return true;
  } catch {
    return false;
  }
}

/**
 * When a book opens: finish or clear what a killed restore left. A staging file of a workspace the book holds is
 * landed; one of a workspace it does not hold, untouched for `olderThanMs`, is removed (a restore still running in
 * another process keeps its own). A finished file is never touched here, even when the book does not know its
 * workspace: the person may have put an older book in place for a while. Never throws.
 */
export function shadowTidy(book: { readonly db: Database.Database }, olderThanMs: number): void {
  try {
    const k = keyOf(book);
    if (k.kind === 'memory') return;
    const held = book.db.prepare('SELECT 1 FROM workspace WHERE id = ?');
    for (const f of shadowFilesOf(k.path)) {
      if (f.kind !== 'staging') continue;
      if (held.get(f.workspaceId) !== undefined) finishKilledRestore(shadowPathOf(k.path, f.workspaceId));
      if (existsSync(f.path) && untouchedFor(f.path, olderThanMs)) rmSync(f.path, { force: true });
    }
  } catch {
    // Tidying is never a reason not to open the book.
  }
}

/**
 * Remove the staging shadow files beside a book that nobody has written for `olderThanMs` (a copy or a restore killed
 * mid-way leaves none for long; one still running in another process keeps its own).
 */
export function shadowDiscardStaging(bookPath: string, olderThanMs: number): number {
  let n = 0;
  for (const f of shadowFilesOf(bookPath)) {
    if (f.kind !== 'staging' || !untouchedFor(f.path, olderThanMs)) continue;
    rmSync(f.path, { force: true });
    n += 1;
  }
  return n;
}

function untouchedFor(path: string, ms: number): boolean {
  try {
    return Date.now() - statSync(path).mtimeMs > ms;
  } catch {
    return false;
  }
}

// --- the seam: snapshot, snapshot-all, restore ----------------------------------------------------------------------

/** A consistent copy of one workspace's shadow, taken through the connection (the WAL included). */
export interface ShadowSnapshot {
  readonly workspaceId: string;
  readonly bytes: Buffer;
  readonly sha256: string;
}

/**
 * A consistent copy of one workspace's shadow, or null when the workspace has none. A file whose audit chain is broken
 * is refused here, when it is taken, so a backup never promises a file its restore would have to leave out.
 */
export function shadowSnapshot(book: ShadowBook, workspaceId: string): ShadowSnapshot | null {
  return withShadowRead(book, workspaceId, (db) => {
    if (db === null) return null;
    if (!verifyShadowAudit(db, workspaceId).ok) throw new ShadowAuditBrokenError(workspaceId);
    const bytes = db.serialize();
    return { workspaceId, bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
  });
}

/** A snapshot from the bytes a backup bundle carries (the named second file). */
export function shadowSnapshotFromFile(path: string): ShadowSnapshot | null {
  if (!existsSync(path)) return null;
  return readingFile(path, () => snapshotOfBytes(readFileSync(path)));
}

function snapshotOfBytes(bytes: Buffer): ShadowSnapshot | null {
  const db = fromImage(bytes);
  try {
    const row = db.prepare(`SELECT workspace_id FROM ${SHADOW_AUDIT_TABLE} LIMIT 1`).get() as { workspace_id: string } | undefined;
    const ws =
      row?.workspace_id ??
      (shadowTableNames()
        .map((t) => (db.prepare(`SELECT workspace_id FROM ${t} LIMIT 1`).get() as { workspace_id: string } | undefined)?.workspace_id)
        .find((w) => w !== undefined) as string | undefined);
    if (ws === undefined) return null;
    return { workspaceId: ws, bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
  } finally {
    db.close();
  }
}

/** Write a snapshot's bytes to a file (the second file of a backup bundle). */
export function writeShadowSnapshot(snapshot: ShadowSnapshot, path: string): void {
  writeFileDurably(path, snapshot.bytes);
}

/**
 * A copy of every shadow file beside the book (live and archived) into `dir`, each under its own name. The pre-upgrade
 * copy calls it, which knows a book path and never a workspace id (r7 LOW n). A file SQLite cannot read is copied as it
 * lies, sidecars included, so nothing is lost; one that cannot be read at all is named in `unread`, because it must
 * never stop the book's own upgrade (which does not touch it). Only a copy that cannot be WRITTEN throws.
 */
export function shadowSnapshotAll(bookPath: string, dir: string): { readonly copied: readonly string[]; readonly unread: readonly string[] } {
  const copied: string[] = [];
  const unread: string[] = [];
  for (const f of shadowFilesOf(bookPath)) {
    if (f.sidecar !== null || f.kind === 'staging') continue;
    const parts = bytesOfFile(f.path);
    if (parts === null) {
      unread.push(f.path);
      continue;
    }
    makeDirectoryDurably(dir);
    for (const p of parts) writeFileDurably(join(dir, `${basename(f.path)}${p.suffix}`), p.bytes);
    copied.push(join(dir, basename(f.path)));
  }
  return { copied, unread };
}

/** The bytes of a shadow file: consistent through SQLite, else as they lie with their sidecars, else null. */
function bytesOfFile(path: string): { readonly suffix: string; readonly bytes: Buffer }[] | null {
  try {
    const db = new Database(path, { readonly: true, fileMustExist: true });
    try {
      // `serialize` alone would run out of memory on a damaged file: a first read makes SQLite say so.
      hasTable(db, SHADOW_AUDIT_TABLE);
      return [{ suffix: '', bytes: db.serialize() }];
    } finally {
      db.close();
    }
  } catch {
    try {
      return ['', '-wal', '-shm', '-journal'].filter((x) => x === '' || existsSync(`${path}${x}`)).map((x) => ({ suffix: x, bytes: readFileSync(`${path}${x}`) }));
    } catch {
      return null;
    }
  }
}

/** The id chokepoint a restore hands in (`RestoreIdMap` of `data/idRemap.ts`). */
export interface ShadowIdRemap {
  remapValue(table: string, column: string, value: unknown): unknown;
}

/** A staged shadow restore: nothing is visible under the final name until `commit()`. */
export interface ShadowRestoreHandle {
  readonly workspaceId: string;
  readonly rows: number;
  commit(): void;
  discard(): void;
  /** Whether `commit()` put the file under its final name. */
  committed(): boolean;
}

/** The mark a restored file carries in its header (`application_id`): which bundle file it came from. Never 0. */
const markOf = (sha256: string): number => parseInt(sha256.slice(0, 8), 16) | 1 | 0;

/**
 * Whether the workspace's shadow stands and came with its restore: a file the person began themselves after a restore that
 * did not land carries no mark, one from another bundle another mark. `sha256` is what the bundle's manifest records.
 */
export function shadowWasRestored(book: ShadowBook, workspaceId: string, sha256: string): boolean {
  return withShadowRead(book, workspaceId, (db) => db !== null && Number(db.pragma('application_id', { simple: true })) === markOf(sha256));
}

/**
 * Restore a snapshot into `targetWorkspaceId`'s shadow beside `book`: every `workspace_id` becomes the target, every
 * other text value goes through the restore's id chokepoint (so a cost centre the book re-minted is followed), the
 * source audit chain is VERIFIED (a broken chain refuses, `ShadowAuditBrokenError`) and RE-CHAINED under the target.
 * Written under a STAGING name; `commit()` renames it into place, `discard()` removes it. Refuses a target that already
 * holds a shadow (a restore mints a new workspace).
 */
export function shadowRestore(book: ShadowBook, targetWorkspaceId: string, idMap: ShadowIdRemap, snapshot: ShadowSnapshot): ShadowRestoreHandle {
  assertWorkspaceId(targetWorkspaceId);
  const src = fromImage(snapshot.bytes);
  const out = new Database(':memory:');
  let rows = 0;
  try {
    prepareShadowDb(src, null);
    if (!verifyShadowAudit(src, snapshot.workspaceId).ok) throw new ShadowAuditBrokenError(snapshot.workspaceId);
    prepareShadowDb(out, null);
    out.exec('BEGIN');
    for (const table of shadowTableNames()) {
      const all = src.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all() as Record<string, unknown>[];
      for (const row of all) {
        if (row.workspace_id !== snapshot.workspaceId) throw new ShadowTenantError(table);
        const next: Record<string, unknown> = {};
        for (const [c, v] of Object.entries(row)) {
          next[c] = c === 'workspace_id' ? targetWorkspaceId : idMap.remapValue(table, c, v);
        }
        if (table === SHADOW_AUDIT_TABLE) continue;
        const cols = Object.keys(next);
        out.prepare(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map((c) => next[c]));
        rows += 1;
      }
    }
    // The audit chain, re-sealed under the target workspace in its source order.
    for (const r of src.prepare(`SELECT * FROM ${SHADOW_AUDIT_TABLE} ORDER BY rowid`).all() as AuditRow[]) {
      appendShadowAudit(out, targetWorkspaceId, r.id, {
        entityKind: r.entity_kind,
        entityId: String(idMap.remapValue(SHADOW_AUDIT_TABLE, 'entity_id', r.entity_id)),
        action: r.action,
        actor: r.actor,
        at: r.at,
      });
      rows += 1;
    }
    out.exec('COMMIT');
  } catch (e) {
    out.close();
    throw e;
  } finally {
    src.close();
  }
  out.pragma(`application_id = ${markOf(snapshot.sha256)}`);
  const bytes = out.serialize();
  out.close();
  const k = keyOf(book);
  if (k.kind === 'memory') {
    if (k.db === undefined) throw new Error('an in-memory shadow needs its book connection');
    const bookDb = k.db;
    if (memoryShadow(bookDb, targetWorkspaceId) !== undefined) throw new Error('the target workspace already holds a shadow');
    let done = false;
    let landed = false;
    return {
      workspaceId: targetWorkspaceId,
      rows,
      commit() {
        if (done) return;
        done = true;
        landed = true;
        setMemoryShadow(bookDb, targetWorkspaceId, openMemory(bytes));
      },
      discard() {
        done = true;
      },
      committed: () => landed,
    };
  }
  const final = shadowPathOf(k.path, targetWorkspaceId);
  if (existsSync(final)) throw new Error('the target workspace already holds a shadow file');
  // A sidecar without its file would be replayed into the new one. The name is new, so nobody else has it open.
  for (const s of ['-wal', '-shm', '-journal']) rmSync(`${final}${s}`, { force: true });
  const staging = stagingOf(final);
  writeFileDurably(staging, bytes);
  let done = false;
  let landed = false;
  return {
    workspaceId: targetWorkspaceId,
    rows,
    commit() {
      if (done) return;
      try {
        renameSync(staging, final);
      } catch (e) {
        // A reader of the committed book found the staging file first and landed it (`finishKilledRestore`).
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT' || !existsSync(final)) throw e;
      }
      // Only a rename that happened counts: a failed one leaves the staging file to `discard()`.
      done = true;
      landed = true;
      fsyncDirectory(dirname(final));
    },
    discard() {
      if (done) return;
      done = true;
      rmSync(staging, { force: true });
    },
    committed: () => landed,
  };
}
