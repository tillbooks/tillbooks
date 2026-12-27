/**
 * E04, the local mail store: index, thread reads, draft write-back.
 *
 * WHAT THIS MODULE IS. The floor of the local-correspondence cluster (E04–E07): it turns the mail
 * client the practitioner already runs into a readable index and a writable Drafts folder,
 * without opening a socket and without making a second copy of the mail (OP6). E05 learns a voice
 * from this corpus, E06 drafts against it, E07 proves the no-socket claim; without this module
 * none of them has anything to stand on (spec §1).
 *
 * WHAT THIS MODULE IS NOT. There is NO send verb and NO SMTP anywhere in this repo: the ONLY
 * write that leaves TILL's own storage is `draftWrite`, and it writes to a LOCAL Drafts folder,
 * never a wire (P8 by construction, spec §2 US-E04.4). It never touches the journal: no
 * `_rappen`, no `postEntry`, no `recordPayment` (P3 by absence, asserted by
 * `test/mail/no-egress-and-money-path.test.mjs`). It stamps NO audit rows (spec §7: §H-AUDIT
 * untouched, the G00 posture); the one attributable erasure rides C00's own `contact_anonymise`.
 *
 * THE STORE IS THE AUTHORITY, THE INDEX IS DERIVED. `reindex` deletes rows whose message vanished
 * from the store (self-healing, US-E04.2), `threadGet` reads bodies on demand from `store_ref`
 * and flags `stale:true` when the re-read hash disagrees with `body_sha256` (US-E04.3), and
 * `purgeForContact` erases the index rows referencing a person inside C00's own anonymise
 * transaction (US-E04.5) while the mail store itself stays untouched: TILL erases what TILL
 * derived, and the practitioner's mail client is not ours to delete from.
 *
 * TENANCY (§H-TENANT): every query filters on `ctx.workspaceId`, so a foreign account, thread or
 * draft id answers the same `not_found` a nonexistent one does.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { applySavedView } from '../customization/views.js';
import { getSetting } from '../settings/settings.js';
import { schemaShapeOf } from '../store/schemaShape.js';
import { ADAPTERS, bodySha256, directionOf, DraftGoneError, MailStoreBusyError, MailStoreChangedError, NoMailFolderError, parseHeaders, PreparedDraftWrite, recheckPreparedWrite } from './adapters.js';
import type { MailStoreAdapter, MboxClientGuard, WalkedMessage } from './adapters.js';
import { isMailAdapter, isMailBucket, MAIL_ADAPTERS, MAIL_BUCKETS } from './enums.js';
import type { MailAdapterKind, MailBucket } from './enums.js';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { resolve } from 'node:path';

export interface MailAccountRow {
  id: string;
  workspace_id: string;
  adapter: string;
  address: string;
  store_path: string;
  enabled: number;
  last_indexed_at: string | null;
  created_at: string;
  updated_at: string;
}

interface MailThreadRow {
  id: string;
  workspace_id: string;
  account_id: string;
  thread_key: string;
  subject: string | null;
  contact_id: string | null;
  created_at: string;
  updated_at: string;
}

interface MailMessageRow {
  id: string;
  workspace_id: string;
  account_id: string;
  thread_id: string;
  message_id: string;
  subject: string | null;
  from_address: string | null;
  to_address: string | null;
  direction: string;
  sent_at: string | null;
  store_ref: string;
  body_sha256: string;
  contact_id: string | null;
  indexed_at: string;
}

interface MailDraftRow {
  id: string;
  workspace_id: string;
  account_id: string;
  thread_id: string;
  draft_run_id: string | null;
  in_reply_to: string | null;
  store_ref: string;
  body_sha256: string;
  created_at: string;
}

function mapAccount(row: MailAccountRow) {
  return {
    id: row.id,
    adapter: row.adapter,
    address: row.address,
    storePath: row.store_path,
    enabled: row.enabled === 1,
    lastIndexedAt: row.last_indexed_at,
    createdAt: row.created_at,
  };
}

function mapDraft(row: MailDraftRow) {
  return {
    id: row.id,
    threadId: row.thread_id,
    draftRunId: row.draft_run_id,
    inReplyTo: row.in_reply_to,
    storeRef: row.store_ref,
    bodySha256: row.body_sha256,
    createdAt: row.created_at,
  };
}

function readAccount(ctx: WorkspaceContext, accountId: unknown): MailAccountRow | undefined {
  if (typeof accountId !== 'string' || accountId.length === 0) return undefined;
  return ctx.store.db
    .prepare('SELECT * FROM mail_account WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, accountId) as MailAccountRow | undefined;
}

function readThread(ctx: WorkspaceContext, threadId: unknown): MailThreadRow | undefined {
  if (typeof threadId !== 'string' || threadId.length === 0) return undefined;
  return ctx.store.db
    .prepare('SELECT * FROM mail_thread WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, threadId) as MailThreadRow | undefined;
}

/**
 * The refusal for a Drafts write that threw. Two are specific because their fix is specific:
 * `mail_store_busy` (a running mail client holds the Drafts mbox or its profile: close it, then
 * regenerate) and `mail_store_changed` (the Drafts file changed between TILL's read and its write,
 * for instance the client saved a draft: simply try again). A replace whose draft no longer proves
 * to be TILL's own is `draft_gone`. Anything else is `drafts_not_writable`. Nothing was written in
 * any of these cases.
 */
function draftWriteRefusal(e: unknown, storePath: string, draftId?: string): Result {
  if (e instanceof DraftGoneError) return err('draft_gone', { draftId });
  if (e instanceof NoMailFolderError) return err('needs_mailstore', { storePath });
  if (e instanceof MailStoreBusyError) {
    // D172: a check that could not answer is a choice the workspace can change, so the refusal names it.
    return err('mail_store_busy', { storePath, evidence: e.evidence, reason: e.reason, ...(e.reason === 'mail_client_unknown' ? { settingKey: 'mail.mbox_client_guard' } : {}) });
  }
  if (e instanceof MailStoreChangedError) return err('mail_store_changed', { storePath });
  return err('drafts_not_writable', { storePath });
}

function adapterOf(row: MailAccountRow): MailStoreAdapter {
  // The stored value passed `isMailAdapter` at connect time; a row edited behind the engine's back
  // still resolves or fails loudly rather than silently reading nothing.
  const adapter = ADAPTERS[row.adapter as keyof typeof ADAPTERS];
  if (adapter === undefined) throw new Error(`mail_account ${row.id} names unknown adapter '${row.adapter}'`);
  return adapter;
}

/* ------------------------------------------------------------------------------------------------
 * connect (US-E04.1)
 * ---------------------------------------------------------------------------------------------- */

export interface ConnectMailInput {
  adapter: string;
  storePath: string;
  address: string;
  /** Whose folder this is, when its letters do not say so by themselves: a restored account that waits for one, or `new`. */
  accountId?: string;
  idempotencyKey?: string;
}

/**
 * Point TILL at a mail store another application already writes. TAKES NO CREDENTIAL PARAMETER,
 * BY DESIGN (spec §4): there is no password to request because there is no provider to sign in
 * to. An unreadable path is `needs_mailstore`; a readable path that matches no adapter's shape is
 * `unknown_mail_adapter` (P9, never a 500).
 */
export function connectMailStore(ctx: WorkspaceContext, input: ConnectMailInput): Result {
  if (!isMailAdapter(input.adapter)) {
    return err('invalid_input', { field: 'adapter', allowed: [...MAIL_ADAPTERS] });
  }
  if (typeof input.storePath !== 'string' || input.storePath.length === 0) {
    return err('invalid_input', { field: 'storePath' });
  }
  if (typeof input.address !== 'string' || !input.address.includes('@')) {
    return err('invalid_input', { field: 'address' });
  }
  let readable = false;
  try {
    readable = existsSync(input.storePath) && statSync(input.storePath).isDirectory();
  } catch {
    readable = false;
  }
  if (!readable) return err('needs_mailstore', { storePath: input.storePath });
  if (!ADAPTERS[input.adapter].looksLike(input.storePath)) {
    return err('unknown_mail_adapter', { storePath: input.storePath, adapter: input.adapter });
  }

  const chosen = typeof input.accountId === 'string' ? input.accountId : undefined;
  const storePath = withoutEndSlash(input.storePath);
  const place = placeOf(storePath);
  // Read before the write lock, like a reindex, and only while a restored account waits for its folder.
  const wanted = chosen !== undefined && chosen !== NEW_ACCOUNT;
  const letters: ReadonlyMap<string, string> =
    wanted || (chosen === undefined && [...accountsWithoutFolder(ctx, input.adapter, input.address), ...accountsAwaitingLetters(ctx, input.adapter, input.address)].length > 0) ? lettersIn(input.adapter, input.storePath) : new Map();
  const run = (): Result => {
    // Natural idempotency beyond the key (US-E04.1 Boundary): the same store under the same
    // address is ONE account however often it is connected. A DIFFERENT store or address is a
    // second account; mail_account is many-per-workspace.
    const existing = (
      ctx.store.db.prepare(`SELECT * FROM mail_account WHERE workspace_id = ? AND adapter = ? AND ${SAME_ADDRESS}`).all(ctx.workspaceId, input.adapter, input.address) as MailAccountRow[]
    ).find((a) => a.store_path !== '' && placeOf(a.store_path) === place);
    if (existing !== undefined) {
      if (wanted && chosen !== existing.id) return err('invalid_input', { field: 'accountId', reason: 'folder_in_use', accountId: existing.id });
      return ok({ accountId: existing.id, account: mapAccount(existing), created: false });
    }
    // An account a restore brought in without its folder (G04 item 16) is the same mailbox: it takes the folder, so its
    // threads and drafts open again instead of standing beside a second, empty account.
    const waitingAccounts = accountsWithoutFolder(ctx, input.adapter, input.address);
    // By name, an account that still awaits letters can be given another folder: the first answer may have been the wrong one.
    const waiting =
      chosen === undefined
        ? (accountForFolder(ctx, waitingAccounts, letters) ?? (accountsMissing(ctx, input, letters).length > 0 ? 'unclear' : undefined))
        : [...waitingAccounts, ...accountsAwaitingLetters(ctx, input.adapter, input.address)].find((a) => a.id === chosen);
    if (wanted && waiting === undefined) return err('not_found', { accountId: chosen });
    // The letters do not say whose folder this is: nothing is written until the caller says so (critic F1).
    if (waiting === 'unclear') return err('invalid_input', { field: 'accountId', reason: 'account_unclear', newAccount: NEW_ACCOUNT });
    if (waiting !== undefined) {
      ctx.store.db.prepare('UPDATE mail_account SET store_path = ?, updated_at = ? WHERE id = ? AND workspace_id = ?').run(storePath, ctx.clock.now(), waiting.id, ctx.workspaceId);
      placeLetters(ctx, waiting.id, letters, waitingAccounts.every((a) => a.id !== waiting.id));
      return ok({ accountId: waiting.id, account: mapAccount(readAccount(ctx, waiting.id) as MailAccountRow), created: false });
    }
    const id = ctx.ids.next('mailacc');
    const now = ctx.clock.now();
    ctx.store.db
      .prepare(
        `INSERT INTO mail_account (id, workspace_id, adapter, address, store_path, enabled, last_indexed_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 1, NULL, ?, ?)`,
      )
      .run(id, ctx.workspaceId, input.adapter, input.address, storePath, now, now);
    const row = readAccount(ctx, id) as MailAccountRow;
    return ok({ accountId: id, account: mapAccount(row), created: true });
  };

  const result = typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0 ? ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'mail_connect', run) : ctx.store.tx(run);
  // The accounts that wait are named to a seat that may list them, and never kept under the key: another seat may repeat it (critic G3).
  if (!result.ok && result.reason === 'account_unclear' && ctx.capabilities.assert('mail.read').ok) {
    return { ...result, waiting: sharesOf(ctx, [...accountsWithoutFolder(ctx, input.adapter, input.address), ...accountsMissing(ctx, input, letters)], letters) };
  }
  return result;
}

/** `accountId` of a caller who wants an account of its own for a folder no restored account claims. */
const NEW_ACCOUNT = 'new';

/** One folder, one spelling: the slash at the end says nothing. */
const withoutEndSlash = (path: string): string => path.replace(/(?<=.)(?<!.\/)\/+$/, '');

/** The folder a path means, however it is spelled or linked (critic G4); a folder that is not here now is told by its spelling. */
function placeOf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/**
 * The locator of a letter that has not arrived in the folder its account was given: nothing lies there. A restored account
 * brings letters it knows from another folder, and a mail program that is still fetching has not put them here yet. Such a letter
 * was never deleted, so a reindex leaves it, with the drafts and field values of its thread, until it arrives (critic G1).
 */
const NOT_ARRIVED = '';

/** One mailbox, however its address is written: capitals say nothing. */
const SAME_ADDRESS = 'lower(address) = lower(?)';

/**
 * The threads something hangs on, beyond the index: a draft, a field value, a task, a file, a voice exemplar. The tables are read
 * from the book itself (every one that names a record by `entity_kind` and `entity_id`, or a thread by `thread_id`), so one that
 * is added later counts without a list to keep. The audit log is no work: it names what was, also when it is gone.
 * Only TILL's own tables (`schemaShapeOf`): what another tool keeps in the file says nothing about a letter.
 */
function threadsWithWork(ctx: WorkspaceContext): Set<string> {
  const { db } = ctx.store;
  const threads = new Set<string>();
  const add = (sql: string): void => (db.prepare(sql).pluck().all(ctx.workspaceId) as string[]).forEach((id) => threads.add(id));
  for (const [table, columns] of Object.entries(schemaShapeOf(db))) {
    const has = new Set(columns);
    if (!has.has('workspace_id') || table === 'audit_log' || table === 'mail_message') continue;
    if (has.has('entity_kind') && has.has('entity_id')) add(`SELECT DISTINCT entity_id FROM "${table}" WHERE workspace_id = ? AND entity_kind = 'mail_thread' AND entity_id IS NOT NULL`);
    if (has.has('thread_id')) add(`SELECT DISTINCT thread_id FROM "${table}" WHERE workspace_id = ? AND thread_id IS NOT NULL`);
  }
  add("SELECT DISTINCT m.thread_id FROM voice_exemplar e JOIN mail_message m ON m.workspace_id = e.workspace_id AND m.id = e.source_ref WHERE e.workspace_id = ? AND e.source_kind = 'sent_mail'");
  return threads;
}

/**
 * Give every letter the account knows its place in the folder it was just given, so nothing opens another letter's text before
 * the first reindex, and a letter that is here now and deleted before that reindex leaves with it. A letter that is not here has
 * not arrived. Only when the account had another folder before (the wrong one) does a letter read there leave its old place
 * standing, for the reindex to remove, unless something hangs on it.
 */
function placeLetters(ctx: WorkspaceContext, accountId: string, folder: ReadonlyMap<string, string>, hadFolder: boolean): void {
  const known = ctx.store.db
    .prepare('SELECT id, thread_id, message_id, store_ref FROM mail_message WHERE workspace_id = ? AND account_id = ?')
    .all(ctx.workspaceId, accountId) as { id: string; thread_id: string; message_id: string; store_ref: string }[];
  const work = hadFolder ? threadsWithWork(ctx) : undefined;
  const place = ctx.store.db.prepare('UPDATE mail_message SET store_ref = ? WHERE id = ? AND workspace_id = ?');
  for (const letter of known) {
    const here = folder.get(letter.message_id);
    if (here === undefined && work !== undefined && !work.has(letter.thread_id)) continue;
    if ((here ?? NOT_ARRIVED) !== letter.store_ref) place.run(here ?? NOT_ARRIVED, letter.id, ctx.workspaceId);
  }
}

/**
 * What the index calls a letter. A missing Message-ID is repaired rather than fatal: the content hash is a stable identity
 * for exactly as long as the message itself is unchanged, which is all the index promises.
 */
const letterId = (raw: string, messageId: string | undefined): string => messageId ?? `sha256:${bodySha256(raw)}`;

/** Every letter of a mail folder by the id a reindex gives it, with its place there; none when the folder cannot be read (connecting itself reads no letter). */
function lettersIn(adapter: MailAdapterKind, storePath: string): Map<string, string> {
  const found = new Map<string, string>();
  try {
    for (const m of ADAPTERS[adapter].walk(storePath)) {
      const id = letterId(m.raw, parseHeaders(m.raw)?.messageId ?? undefined);
      // The first of two copies is the letter, as in a reindex.
      if (!found.has(id)) found.set(id, m.storeRef);
    }
    return found;
  } catch {
    return new Map();
  }
}

/** The accounts of one address a restore brought in without their folder, the oldest first. */
function accountsWithoutFolder(ctx: WorkspaceContext, adapter: string, address: string): { id: string }[] {
  return ctx.store.db
    .prepare("SELECT id FROM mail_account WHERE workspace_id = ? AND adapter = ? AND lower(address) = lower(?) AND store_path = '' ORDER BY created_at, id")
    .all(ctx.workspaceId, adapter, address) as { id: string }[];
}

/** The accounts of one address that have a folder and still await letters of the backup they came with. */
function accountsAwaitingLetters(ctx: WorkspaceContext, adapter: string, address: string): { id: string }[] {
  return ctx.store.db
    .prepare(
      `SELECT id FROM mail_account WHERE workspace_id = ? AND adapter = ? AND ${SAME_ADDRESS} AND store_path <> ''
          AND EXISTS (SELECT 1 FROM mail_message m WHERE m.workspace_id = mail_account.workspace_id AND m.account_id = mail_account.id AND m.store_ref = '${NOT_ARRIVED}')`,
    )
    .all(ctx.workspaceId, adapter, address) as { id: string }[];
}

/** Of those, the ones whose missing letters lie in this folder: it may be the folder that was meant all along. */
function accountsMissing(ctx: WorkspaceContext, input: ConnectMailInput, folder: ReadonlyMap<string, string>): { id: string }[] {
  const missing = ctx.store.db.prepare('SELECT message_id FROM mail_message WHERE workspace_id = ? AND account_id = ? AND store_ref = ?').pluck();
  return accountsAwaitingLetters(ctx, input.adapter, input.address).filter(({ id }) => (missing.all(ctx.workspaceId, id, NOT_ARRIVED) as string[]).some((m) => folder.has(m)));
}

/** For each account how many letters its index knows (`letters`), how many of them lie in the folder (`found`), the date of its newest one, and whether it has a folder now. */
function sharesOf(ctx: WorkspaceContext, accounts: readonly { id: string }[], folder: ReadonlyMap<string, string>): { accountId: string; letters: number; found: number; newest: string | null; connected: boolean }[] {
  const known = ctx.store.db.prepare('SELECT message_id FROM mail_message WHERE workspace_id = ? AND account_id = ?').pluck();
  const newest = ctx.store.db.prepare('SELECT MAX(sent_at) FROM mail_message WHERE workspace_id = ? AND account_id = ?').pluck();
  const folderOf = ctx.store.db.prepare('SELECT store_path FROM mail_account WHERE workspace_id = ? AND id = ?').pluck();
  return accounts.map(({ id }) => {
    const own = known.all(ctx.workspaceId, id) as string[];
    return { accountId: id, letters: own.length, found: own.filter((m) => folder.has(m)).length, newest: newest.get(ctx.workspaceId, id) as string | null, connected: folderOf.get(ctx.workspaceId, id) !== '' };
  });
}

/**
 * Whose folder this is: the account with the largest share of its indexed letters in it, at least half. When none of the
 * accounts that wait ever read a letter, the oldest takes it. Anything else is `unclear` and the caller's to say (critic C4, D1,
 * D2, E1 to E3, F1, F2, G2). A letter is known by its id: fetched again on another computer, its text may differ.
 */
function accountForFolder(ctx: WorkspaceContext, waiting: readonly { id: string }[], folder: ReadonlyMap<string, string>): { id: string } | 'unclear' | undefined {
  if (waiting.length === 0) return undefined;
  const counted = sharesOf(ctx, waiting, folder);
  const share = (c: { letters: number; found: number }): number => (c.letters === 0 ? 0 : c.found / c.letters);
  const best = Math.max(...counted.map(share));
  const taker = best >= 0.5 ? counted.find((c) => share(c) === best) : counted.every((c) => c.letters === 0) ? counted[0] : undefined;
  return taker === undefined ? 'unclear' : { id: taker.accountId };
}

/** The connected accounts (P5). The GUI's Konto panel and every agent loop start here. */
export function listMailAccounts(ctx: WorkspaceContext): Result {
  const rows = ctx.store.db
    .prepare('SELECT * FROM mail_account WHERE workspace_id = ? ORDER BY created_at')
    .all(ctx.workspaceId) as MailAccountRow[];
  return ok({ accounts: rows.map(mapAccount), supportedAdapters: [...MAIL_ADAPTERS] });
}

/* ------------------------------------------------------------------------------------------------
 * reindex (US-E04.2)
 * ---------------------------------------------------------------------------------------------- */

/** Resolve a counterpart address to a live C00 contact, or null: an unknown sender is not an error. */
function resolveContact(ctx: WorkspaceContext, address: string | undefined): string | null {
  if (address === undefined) return null;
  const row = ctx.store.db
    .prepare(
      `SELECT id FROM contact
        WHERE workspace_id = ? AND merged_into_id IS NULL AND lower(email) = ?
        ORDER BY created_at LIMIT 1`,
    )
    .get(ctx.workspaceId, address.toLowerCase()) as { id: string } | undefined;
  return row?.id ?? null;
}

export interface ReindexInput {
  accountId: string;
  idempotencyKey?: string;
}

/**
 * What a reindex's walk is compared against (critic R5-2): the account's folder, its last index time and the
 * EXACT set of message ids in its index (a digest of the sorted list, so a fixed clock or a reused
 * rowid cannot hide a change). Read before the lock-free walk and again under the lock: the index can
 * only have moved in between if another connection committed to it.
 */
function indexStamp(ctx: WorkspaceContext, accountId: string): string {
  const account = ctx.store.db
    .prepare('SELECT last_indexed_at, store_path FROM mail_account WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, accountId) as { last_indexed_at: string | null; store_path: string } | undefined;
  const ids = ctx.store.db
    .prepare('SELECT message_id FROM mail_message WHERE workspace_id = ? AND account_id = ? ORDER BY message_id')
    .pluck()
    .all(ctx.workspaceId, accountId) as string[];
  return `${JSON.stringify(account?.store_path ?? '')}|${account?.last_indexed_at ?? ''}|${ids.length}|${bodySha256(ids.join('\n'))}`;
}

/**
 * Walk the store and derive the index: upsert `mail_message` (keyed `message_id` per account) and
 * `mail_thread`, storing a LOCATOR and a HASH only, never a body (OP6 "index, never copy").
 * A message the adapter cannot parse is skipped and counted, never fatal (one malformed `.emlx`
 * must not cost the user their morning); a message deleted in the mail client disappears from the
 * index because the store is the authority (self-healing, asserted by test). A letter that has not
 * arrived yet (`NOT_ARRIVED`) was not deleted: it stays, counted as `awaited`, unless the company
 * chose otherwise (`mail.letters_not_arrived`).
 */
export function reindexMailStore(ctx: WorkspaceContext, input: ReindexInput): Result {
  const account = readAccount(ctx, input.accountId);
  if (account === undefined) return err('not_found', { accountId: input.accountId });
  if (!existsSync(account.store_path)) return err('needs_mailstore', { storePath: account.store_path });
  const adapter = adapterOf(account);
  const key = typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0 ? input.idempotencyKey : undefined;
  // A replay answers the stored result without reading the mail store (as `rememberIdempotent` would).
  if (key !== undefined) {
    const prior = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, 'mail_reindex');
    if (prior !== undefined) return prior;
  }
  // The walk reads the mail client's files only, never the book, so it runs BEFORE the transaction
  // (critic R4-3). Inside it, the IMMEDIATE begin held the write lock through the whole file read
  // (160 to 630 ms at 3000 messages), and D12's second writer waited that long for nothing. The
  // index it will be compared against is stamped first (critic R5-2, see `indexStamp`).
  const stampBeforeWalk = indexStamp(ctx, account.id);
  const walkedBeforeLock: WalkedMessage[] = adapter.walk(account.store_path);

  const run = (): Result => {
    // Under the write lock now. When the index moved since the stamp (another process reindexed this
    // account while the walk ran), the walk is stale: the self-healing below would delete what the
    // other process just indexed, and the drafts and field values on its threads with it. So the rare
    // path walks again, here, under the lock; the common path keeps the walk taken outside it.
    // Its folder may be another one by now: a restored account can be given the right one in between.
    const folderNow = readAccount(ctx, account.id)?.store_path ?? '';
    if (folderNow !== account.store_path && !existsSync(folderNow)) return err('needs_mailstore', { storePath: folderNow });
    const walked = indexStamp(ctx, account.id) === stampBeforeWalk ? walkedBeforeLock : adapter.walk(folderNow);
    const now = ctx.clock.now();
    let indexed = 0;
    let skipped = 0;
    const skippedReasons: Record<string, number> = {};
    const skip = (reason: string) => {
      skipped += 1;
      skippedReasons[reason] = (skippedReasons[reason] ?? 0) + 1;
    };
    const seenMessageIds = new Set<string>();

    for (const message of walked) {
      if (message.raw.length === 0) {
        skip('unreadable');
        continue;
      }
      const headers = parseHeaders(message.raw);
      if (headers === undefined) {
        skip('unparseable');
        continue;
      }
      const messageId = letterId(message.raw, headers.messageId);
      if (seenMessageIds.has(messageId)) {
        skip('duplicate_message_id');
        continue;
      }
      seenMessageIds.add(messageId);

      const threadKey = headers.referenceRoot ?? headers.inReplyTo ?? messageId;
      const direction = directionOf(headers.fromAddress, account.address);
      const counterpart = direction === 'inbound' ? headers.fromAddress : headers.toAddress;
      const contactId = resolveContact(ctx, counterpart);

      let thread = ctx.store.db
        .prepare('SELECT * FROM mail_thread WHERE account_id = ? AND thread_key = ?')
        .get(account.id, threadKey) as MailThreadRow | undefined;
      if (thread === undefined) {
        const threadId = ctx.ids.next('mailthr');
        ctx.store.db
          .prepare(
            `INSERT INTO mail_thread (id, workspace_id, account_id, thread_key, subject, contact_id, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(threadId, ctx.workspaceId, account.id, threadKey, headers.subject ?? null, contactId, now, now);
        thread = ctx.store.db
          .prepare('SELECT * FROM mail_thread WHERE account_id = ? AND thread_key = ?')
          .get(account.id, threadKey) as MailThreadRow;
      } else if (thread.contact_id === null && contactId !== null) {
        ctx.store.db
          .prepare('UPDATE mail_thread SET contact_id = ?, updated_at = ? WHERE id = ?')
          .run(contactId, now, thread.id);
      }

      const sha = bodySha256(message.raw);
      const existing = ctx.store.db
        .prepare('SELECT id FROM mail_message WHERE account_id = ? AND message_id = ?')
        .get(account.id, messageId) as { id: string } | undefined;
      if (existing === undefined) {
        ctx.store.db
          .prepare(
            `INSERT INTO mail_message (
               id, workspace_id, account_id, thread_id, message_id, subject, from_address,
               to_address, direction, sent_at, store_ref, body_sha256, contact_id, indexed_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            ctx.ids.next('mailmsg'),
            ctx.workspaceId,
            account.id,
            thread.id,
            messageId,
            headers.subject ?? null,
            headers.fromAddress ?? null,
            headers.toAddress ?? null,
            direction,
            headers.sentAt ?? null,
            message.storeRef,
            sha,
            contactId,
            now,
          );
      } else {
        // The locator and the hash refresh on every walk: a message moved by the client (mbox
        // compaction, folder move) keeps ONE row that simply points at the new location.
        ctx.store.db
          .prepare(
            `UPDATE mail_message SET thread_id = ?, subject = ?, direction = ?, sent_at = ?,
                    store_ref = ?, body_sha256 = ?, contact_id = ?, indexed_at = ?
              WHERE id = ?`,
          )
          .run(thread.id, headers.subject ?? null, direction, headers.sentAt ?? null, message.storeRef, sha, contactId, now, existing.id);
      }
      indexed += 1;
    }

    // Self-healing: a message no longer in the store leaves the index (the user's own deletion
    // behaviour, honoured for free), then threads with no messages go, then drafts and custom
    // field values hung on those threads: derived state never outlives its source.
    const ids = [...seenMessageIds];
    const placeholders = ids.map(() => '?').join(', ');
    const kept = getSetting<string>(ctx, 'mail.letters_not_arrived') === 'remove' ? '' : ` AND store_ref <> '${NOT_ARRIVED}'`;
    const removed = ctx.store.db
      .prepare(
        ids.length === 0
          ? `DELETE FROM mail_message WHERE account_id = ?${kept}`
          : `DELETE FROM mail_message WHERE account_id = ? AND message_id NOT IN (${placeholders})${kept}`,
      )
      .run(account.id, ...ids).changes;
    // A letter that has not arrived is linked to its contact all the same, so an erasure of that person takes it too.
    const link = ctx.store.db.prepare('UPDATE mail_message SET contact_id = ? WHERE id = ? AND workspace_id = ?');
    const linkThread = ctx.store.db.prepare('UPDATE mail_thread SET contact_id = ?, updated_at = ? WHERE id = ? AND workspace_id = ? AND contact_id IS NULL');
    for (const letter of ctx.store.db
      .prepare('SELECT id, thread_id, direction, from_address, to_address FROM mail_message WHERE workspace_id = ? AND account_id = ? AND store_ref = ? AND contact_id IS NULL')
      .all(ctx.workspaceId, account.id, NOT_ARRIVED) as { id: string; thread_id: string; direction: string; from_address: string | null; to_address: string | null }[]) {
      const contactId = resolveContact(ctx, (letter.direction === 'inbound' ? letter.from_address : letter.to_address) ?? undefined);
      if (contactId === null) continue;
      link.run(contactId, letter.id, ctx.workspaceId);
      linkThread.run(contactId, now, letter.thread_id, ctx.workspaceId);
    }
    const emptyThreads = ctx.store.db
      .prepare(
        `SELECT id FROM mail_thread WHERE account_id = ?
           AND NOT EXISTS (SELECT 1 FROM mail_message m WHERE m.thread_id = mail_thread.id)`,
      )
      .all(account.id) as { id: string }[];
    for (const dead of emptyThreads) {
      ctx.store.db.prepare('DELETE FROM mail_draft WHERE thread_id = ?').run(dead.id);
      ctx.store.db
        .prepare(`DELETE FROM custom_field_value WHERE entity_kind = 'mail_thread' AND entity_id = ?`)
        .run(dead.id);
      ctx.store.db.prepare('DELETE FROM mail_thread WHERE id = ?').run(dead.id);
    }
    // E05 (spec US-E05.3): a voice exemplar is DERIVED from this index exactly as the index is
    // derived from the store, so an exemplar whose source message just left the index leaves with
    // it, in the same self-healing sweep. SQL only, deliberately no import of the voice module:
    // `voice_retrieve` is a pure read (conformance rule 4), so THIS write path is where the
    // corpus's dead rows are erased, and deletion in the mail client stays authoritative (OP6).
    ctx.store.db
      .prepare(
        `DELETE FROM voice_exemplar
          WHERE workspace_id = ? AND source_kind = 'sent_mail'
            AND source_ref NOT IN (SELECT id FROM mail_message WHERE workspace_id = ?)`,
      )
      .run(ctx.workspaceId, ctx.workspaceId);

    ctx.store.db
      .prepare('UPDATE mail_account SET last_indexed_at = ?, updated_at = ? WHERE id = ?')
      .run(now, now, account.id);
    const awaited = ctx.store.db.prepare('SELECT COUNT(*) FROM mail_message WHERE workspace_id = ? AND account_id = ? AND store_ref = ?').pluck().get(ctx.workspaceId, account.id, NOT_ARRIVED) as number;
    return ok({ accountId: account.id, indexed, skipped, removed, awaited, skippedReasons });
  };

  if (key !== undefined) return ctx.store.rememberIdempotent(ctx.workspaceId, key, 'mail_reindex', run);
  return ctx.store.tx(run);
}

/* ------------------------------------------------------------------------------------------------
 * thread reads (US-E04.3)
 * ---------------------------------------------------------------------------------------------- */

interface ThreadFacts {
  lastMessageAt: string | null;
  lastDirection: string | null;
  messageCount: number;
  latestDraftAt: string | null;
}

/** The derivation behind every bucket, stated once. */
function bucketOfThread(facts: ThreadFacts): Exclude<MailBucket, 'recent' | 'all'> {
  if (facts.lastDirection === 'inbound') {
    const answered =
      facts.latestDraftAt !== null &&
      (facts.lastMessageAt === null || facts.latestDraftAt >= facts.lastMessageAt);
    return answered ? 'drafted' : 'needs_reply';
  }
  return 'done';
}

export interface ThreadsListFilter {
  accountId?: string;
  bucket?: string;
  contactId?: string;
  savedViewId?: string;
}

/**
 * The thread queue (P5): a COMPUTED read model, never a cached table. `needs_reply` is derived at
 * query time from newest-message direction versus newest draft (spec §2), so it cannot go stale.
 * The G00 seam is one unconditional `applySavedView` call, the `listTasks` shape.
 */
export function listMailThreads(ctx: WorkspaceContext, filter: ThreadsListFilter = {}): Result {
  const viewed = applySavedView(ctx, 'mail_thread', filter);
  if (!viewed.ok) return viewed;
  filter = viewed.filter;

  if (filter.bucket !== undefined && !isMailBucket(filter.bucket)) {
    return err('invalid_input', { field: 'bucket', allowed: [...MAIL_BUCKETS] });
  }
  if (filter.accountId !== undefined && readAccount(ctx, filter.accountId) === undefined) {
    return err('not_found', { accountId: filter.accountId });
  }

  const clauses = ['t.workspace_id = ?'];
  const params: string[] = [ctx.workspaceId];
  if (filter.accountId !== undefined) {
    clauses.push('t.account_id = ?');
    params.push(filter.accountId);
  }
  if (filter.contactId !== undefined) {
    clauses.push('t.contact_id = ?');
    params.push(filter.contactId);
  }

  const rows = ctx.store.db
    .prepare(
      `SELECT t.*,
              (SELECT MAX(m.sent_at) FROM mail_message m WHERE m.thread_id = t.id) AS last_message_at,
              (SELECT m.direction FROM mail_message m WHERE m.thread_id = t.id
                ORDER BY m.sent_at DESC, m.indexed_at DESC LIMIT 1) AS last_direction,
              (SELECT COUNT(*) FROM mail_message m WHERE m.thread_id = t.id) AS message_count,
              (SELECT MAX(d.created_at) FROM mail_draft d WHERE d.thread_id = t.id) AS latest_draft_at
         FROM mail_thread t
        WHERE ${clauses.join(' AND ')}
        ORDER BY last_message_at DESC`,
    )
    .all(...params) as (MailThreadRow & {
    last_message_at: string | null;
    last_direction: string | null;
    message_count: number;
    latest_draft_at: string | null;
  })[];

  const items = rows.map((row) => {
    const facts: ThreadFacts = {
      lastMessageAt: row.last_message_at,
      lastDirection: row.last_direction,
      messageCount: row.message_count,
      latestDraftAt: row.latest_draft_at,
    };
    return {
      id: row.id,
      accountId: row.account_id,
      subject: row.subject,
      contactId: row.contact_id,
      lastMessageAt: facts.lastMessageAt,
      lastDirection: facts.lastDirection,
      messageCount: facts.messageCount,
      draftReady: facts.latestDraftAt !== null,
      bucket: bucketOfThread(facts),
    };
  });

  const bucket = filter.bucket;
  const filtered =
    bucket === undefined || bucket === 'all'
      ? items
      : bucket === 'recent'
        ? items.slice(0, 50)
        : items.filter((item) => item.bucket === bucket);
  return ok({ items: filtered, total: filtered.length });
}

/**
 * One thread with its messages, BODIES READ ON DEMAND from `store_ref`, never from SQLite (OP6).
 * A letter that has not arrived in the folder yet yields `error:'message_awaited'`.
 * A locator that no longer resolves yields `error:'message_moved'` for THAT message while the
 * thread still renders the rest; a body whose re-read hash disagrees with `body_sha256` comes
 * back flagged `stale:true`, because a draft built on it would be built on sand (US-E04.3).
 */
export function getMailThread(ctx: WorkspaceContext, input: { threadId: string }): Result {
  const thread = readThread(ctx, input.threadId);
  if (thread === undefined) return err('not_found', { threadId: input.threadId });
  const account = readAccount(ctx, thread.account_id);
  if (account === undefined) return err('not_found', { accountId: thread.account_id });
  const adapter = adapterOf(account);

  const rows = ctx.store.db
    .prepare(
      `SELECT * FROM mail_message WHERE workspace_id = ? AND thread_id = ?
        ORDER BY sent_at, indexed_at`,
    )
    .all(ctx.workspaceId, thread.id) as MailMessageRow[];

  const messages = rows.map((row) => {
    const base = {
      id: row.id,
      messageId: row.message_id,
      subject: row.subject,
      fromAddress: row.from_address,
      toAddress: row.to_address,
      direction: row.direction,
      sentAt: row.sent_at,
      contactId: row.contact_id,
      storeRef: row.store_ref,
    };
    const raw = adapter.readBody(account.store_path, row.store_ref);
    if (raw === undefined) return { ...base, body: null, error: row.store_ref === NOT_ARRIVED ? ('message_awaited' as const) : ('message_moved' as const) };
    const stale = bodySha256(raw) !== row.body_sha256;
    return stale ? { ...base, body: raw, stale: true as const } : { ...base, body: raw };
  });

  const drafts = ctx.store.db
    .prepare('SELECT * FROM mail_draft WHERE workspace_id = ? AND thread_id = ? ORDER BY created_at')
    .all(ctx.workspaceId, thread.id) as MailDraftRow[];

  return ok({
    thread: {
      id: thread.id,
      accountId: thread.account_id,
      subject: thread.subject,
      contactId: thread.contact_id,
    },
    messages,
    drafts: drafts.map(mapDraft),
  });
}

/* ------------------------------------------------------------------------------------------------
 * draft write-back (US-E04.4)
 * ---------------------------------------------------------------------------------------------- */

export interface DraftWriteInput {
  threadId: string;
  body: string;
  inReplyTo?: string;
  draftRunId?: string;
  idempotencyKey?: string;
  /**
   * Internal: the adapter's `prepareWrite` snapshot, taken by a composite (E06's draft_generate)
   * before ITS transaction opened. Only a real `PreparedDraftWrite` instance is honoured.
   */
  prepared?: PreparedDraftWrite | undefined;
}

/**
 * The adapter's ledger-free preparation of a Drafts write (the mail-client busy check and the read of
 * the user's mbox), taken BEFORE the ledger transaction opens so the write lock is never held across
 * an `lsof` spawn (critic R1-L4). A composite that already prepared outside its own transaction hands
 * its snapshot down; an object that is not a real snapshot is ignored and the write prepares again.
 */
export function prepareDraftWrite(
  adapter: MailStoreAdapter,
  storePath: string,
  storeRef?: string,
  given?: unknown,
  guard?: MboxClientGuard,
): PreparedDraftWrite | undefined {
  if (given instanceof PreparedDraftWrite) return given;
  return adapter.prepareWrite?.(storePath, storeRef, guard);
}

/** D172 (critic R2-M1): the workspace's `mail.mbox_client_guard` in force (a misfit stored value reads as the default). */
export function mboxClientGuardOf(ctx: WorkspaceContext): MboxClientGuard {
  return getSetting<MboxClientGuard>(ctx, 'mail.mbox_client_guard');
}

/**
 * Critic R2-L1: the busy check asked again right before the write, for a composite that prepared before
 * a slow step (E06's model call). See `recheckPreparedWrite`.
 */
export function recheckDraftWrite(prepared: PreparedDraftWrite | undefined): PreparedDraftWrite | undefined {
  return recheckPreparedWrite(prepared);
}

/**
 * What a write's result says when `mail.mbox_client_guard` is `refuse_running` and the busy check could
 * not answer: the write went ahead, and the caller is told the mail client was not ruled out.
 */
export function unansweredCheckWarning(prepared: PreparedDraftWrite | undefined): { warnings: { code: 'mail_client_unknown'; evidence: string; settingKey: 'mail.mbox_client_guard' }[] } | Record<string, never> {
  if (!(prepared instanceof PreparedDraftWrite) || prepared.unanswered === undefined) return {};
  return { warnings: [{ code: 'mail_client_unknown', evidence: prepared.unanswered, settingKey: 'mail.mbox_client_guard' }] };
}

/**
 * Render an RFC-5322 message into the mail client's own Drafts folder and persist the locator plus
 * the hash, NOT the body (OP6). The practitioner opens their mail app, reads it, edits it, presses
 * send: TILL HAS NO SEND VERB AND NO SMTP, so P8 holds by construction rather than by policy.
 * Re-submitting the same `idempotencyKey` returns the original row and writes NO second message
 * into Drafts: a duplicate draft in a therapist's Drafts folder is a real harm (§H-IDEMPOTENT).
 */
export function writeMailDraft(ctx: WorkspaceContext, input: DraftWriteInput): Result {
  const thread = readThread(ctx, input.threadId);
  if (thread === undefined) return err('not_found', { threadId: input.threadId });
  if (typeof input.body !== 'string' || input.body.trim().length === 0) {
    return err('invalid_input', { field: 'body' });
  }
  const account = readAccount(ctx, thread.account_id);
  if (account === undefined) return err('not_found', { accountId: thread.account_id });
  const adapter = adapterOf(account);
  const prepared = prepareDraftWrite(adapter, account.store_path, undefined, input.prepared, mboxClientGuardOf(ctx));

  const run = (): Result => {
    // The reply target: the counterpart of the newest inbound message, else the thread's last
    // known address. A thread with no resolvable recipient still drafts (the human fills To: in
    // their client); an index is not entitled to block a reply over derived metadata.
    const newestInbound = ctx.store.db
      .prepare(
        `SELECT * FROM mail_message WHERE thread_id = ? AND direction = 'inbound'
          ORDER BY sent_at DESC, indexed_at DESC LIMIT 1`,
      )
      .get(thread.id) as MailMessageRow | undefined;
    const to = newestInbound?.from_address ?? null;
    const inReplyTo = input.inReplyTo ?? newestInbound?.message_id ?? null;
    const subject = thread.subject ?? '';
    const replySubject = /^re:/i.test(subject) ? subject : `Re: ${subject}`.trim();
    const now = ctx.clock.now();
    const draftId = ctx.ids.next('maildft');

    const headers = [
      `From: ${account.address}`,
      ...(to === null ? [] : [`To: ${to}`]),
      `Subject: ${replySubject}`,
      `Date: ${new Date(now).toUTCString()}`,
      `Message-ID: <${draftId}@till.local>`,
      ...(inReplyTo === null ? [] : [`In-Reply-To: <${inReplyTo}>`, `References: <${thread.thread_key}>`]),
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
      'X-Unsent: 1',
    ];
    const raw = `${headers.join('\r\n')}\r\n\r\n${input.body}`;

    let storeRef: string;
    try {
      storeRef = adapter.writeDraft(account.store_path, raw, prepared);
    } catch (e) {
      // P9: an unwritable Drafts folder is a structured refusal, and the caller (E06's draft_runs)
      // records the failure so the work is not silently lost. A running mail client holding the mbox,
      // or a Drafts file that changed under the write, is its own refusal: nothing was written, and
      // the fix is different (close the client, or simply try again).
      return draftWriteRefusal(e, account.store_path);
    }

    ctx.store.db
      .prepare(
        `INSERT INTO mail_draft (id, workspace_id, account_id, thread_id, draft_run_id, in_reply_to, store_ref, body_sha256, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        draftId,
        ctx.workspaceId,
        account.id,
        thread.id,
        input.draftRunId ?? null,
        inReplyTo,
        storeRef,
        storedDraftSha256(adapter, account.store_path, storeRef, raw),
        now,
      );
    const row = ctx.store.db
      .prepare('SELECT * FROM mail_draft WHERE workspace_id = ? AND id = ?')
      .get(ctx.workspaceId, draftId) as MailDraftRow;
    return ok({ draftId, draft: mapDraft(row), ...unansweredCheckWarning(prepared) });
  };

  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'mail_draft_write', run);
  }
  return ctx.store.tx(run);
}

export interface DraftReplaceInput {
  draftId: string;
  body: string;
  draftRunId?: string;
  /** D161.2: replace a draft the person edited since TILL wrote it. Without it that is `draft_edited`. */
  overwriteEdits?: boolean;
  idempotencyKey?: string;
  /** Internal: as `DraftWriteInput.prepared`, for E06's draft_regenerate. */
  prepared?: PreparedDraftWrite | undefined;
}

/**
 * The hash of a draft AS THE STORE HOLDS IT, read straight back after the write (D161.2). The edit
 * check compares a later read with this, so it must hash what `readBody` returns, not what TILL handed
 * the adapter: the mbox dialect trims trailing newlines on read, so the written string and the read
 * one differ for a model answer that ends in a newline, and an untouched draft would read as edited.
 * For Maildir and Apple Mail the read-back is the written message byte for byte.
 */
function storedDraftSha256(adapter: MailStoreAdapter, storePath: string, storeRef: string, raw: string): string {
  return bodySha256(adapter.readBody(storePath, storeRef) ?? raw);
}

/**
 * D161.2: has the person edited this TILL-written draft in their own mail client since TILL last wrote
 * it? `mail_draft.body_sha256` is the hash of the message TILL wrote, as the store holds it (at
 * generation, and again at every replace, `storedDraftSha256`), so any change to the stored message, a
 * single character included, reads as an edit.
 * `undefined` when the draft is gone (sent or deleted).
 *
 * The draft is found BY IDENTITY (`locateDraft`: its `<id...@till.local>` Message-ID, else the body
 * hash), never by its locator alone: after the user's client compacts an mbox, `Drafts#n` names the
 * NEXT message, which may be the user's own draft, and a positional read would judge (and a replace
 * would overwrite) a message that is not TILL's.
 */
export function draftEditedSinceWritten(
  adapter: MailStoreAdapter,
  storePath: string,
  draft: { id: string; store_ref: string; body_sha256: string },
): boolean | undefined {
  const found = adapter.locateDraft(storePath, draft.store_ref, { draftId: draft.id, bodySha256: draft.body_sha256 });
  if (found === undefined) return undefined;
  return !sameModuloTrimmedNewlines(found.raw, draft.body_sha256);
}

/**
 * The most trailing newlines a draft written before the read-back hash can have lost to the store.
 * A model answer ends in one or two; the bound only limits the hashes tried, and a draft that differs
 * anywhere else, or by more newlines than this, still reads as edited.
 */
const MAX_TRIMMED_NEWLINES = 4;

/**
 * Does the stored message `current` match `storedSha` once trailing newlines are normalised (critic nit
 * on D161.2)? A draft written since `storedDraftSha256` is hashed as the store holds it, so it matches
 * `current` exactly. A draft written BEFORE it was hashed as handed to the adapter, and the mbox read
 * trims trailing newlines, so an untouched one would read as edited: it matches `current` with the
 * trimmed newlines put back. Only trailing newlines are forgiven, never a changed character.
 */
function sameModuloTrimmedNewlines(current: string, storedSha: string): boolean {
  let candidate = current;
  for (let i = 0; i <= MAX_TRIMMED_NEWLINES; i += 1) {
    if (bodySha256(candidate) === storedSha) return true;
    candidate = `${candidate}\n`;
  }
  return false;
}

/**
 * Replace an existing TILL-written draft in the mail client's Drafts folder (US-E06.4: regenerate
 * is ONE message, never a growing pile). Same composition as `writeMailDraft`, same OP6 posture
 * (locator + hash persisted, never a body), and the mail_draft ROW is updated in place so the
 * thread keeps one draft identity across regenerations. A draft that is no longer in the Drafts
 * folder (found by identity, not by its locator) is `draft_gone`: once the human sent or deleted it
 * in their own client, it is theirs, and TILL does not re-create it (the caller offers a fresh write
 * instead).
 */
export function replaceMailDraft(ctx: WorkspaceContext, input: DraftReplaceInput): Result {
  if (typeof input.draftId !== 'string' || input.draftId.length === 0) {
    return err('invalid_input', { field: 'draftId' });
  }
  if (typeof input.body !== 'string' || input.body.trim().length === 0) {
    return err('invalid_input', { field: 'body' });
  }
  const draft = ctx.store.db
    .prepare('SELECT * FROM mail_draft WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, input.draftId) as MailDraftRow | undefined;
  if (draft === undefined) return err('not_found', { draftId: input.draftId });
  const thread = readThread(ctx, draft.thread_id);
  if (thread === undefined) return err('not_found', { threadId: draft.thread_id });
  const account = readAccount(ctx, draft.account_id);
  if (account === undefined) return err('not_found', { accountId: draft.account_id });
  const adapter = adapterOf(account);

  if (input.overwriteEdits !== undefined && typeof input.overwriteEdits !== 'boolean') {
    return err('invalid_input', { field: 'overwriteEdits' });
  }
  const prepared = prepareDraftWrite(adapter, account.store_path, draft.store_ref, input.prepared, mboxClientGuardOf(ctx));

  const run = (): Result => {
    // The store is the authority: a draft the user already sent or deleted is gone, not re-minted.
    const edited = draftEditedSinceWritten(adapter, account.store_path, draft);
    if (edited === undefined) {
      return err('draft_gone', { draftId: draft.id });
    }
    // D161.2: a person's unsent edits are theirs. A draft that changed since TILL wrote it is replaced
    // only on the explicit `overwriteEdits: true`.
    if (edited && input.overwriteEdits !== true) {
      return err('draft_edited', { draftId: draft.id });
    }
    const newestInbound = ctx.store.db
      .prepare(
        `SELECT * FROM mail_message WHERE thread_id = ? AND direction = 'inbound'
          ORDER BY sent_at DESC, indexed_at DESC LIMIT 1`,
      )
      .get(thread.id) as MailMessageRow | undefined;
    const to = newestInbound?.from_address ?? null;
    const inReplyTo = draft.in_reply_to ?? newestInbound?.message_id ?? null;
    const subject = thread.subject ?? '';
    const replySubject = /^re:/i.test(subject) ? subject : `Re: ${subject}`.trim();
    const now = ctx.clock.now();

    const headers = [
      `From: ${account.address}`,
      ...(to === null ? [] : [`To: ${to}`]),
      `Subject: ${replySubject}`,
      `Date: ${new Date(now).toUTCString()}`,
      `Message-ID: <${draft.id}.${input.draftRunId ?? 'r'}@till.local>`,
      ...(inReplyTo === null ? [] : [`In-Reply-To: <${inReplyTo}>`, `References: <${thread.thread_key}>`]),
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
      'X-Unsent: 1',
    ];
    const raw = `${headers.join('\r\n')}\r\n\r\n${input.body}`;

    let storeRef: string;
    try {
      // The adapter re-proves the draft's identity on the very bytes it rewrites (Message-ID, else the
      // body hash) and answers DraftGoneError, writing nothing, when TILL's draft is no longer there.
      storeRef = adapter.replaceDraft(account.store_path, draft.store_ref, raw, { draftId: draft.id, bodySha256: draft.body_sha256 }, prepared);
    } catch (e) {
      return draftWriteRefusal(e, account.store_path, draft.id);
    }

    ctx.store.db
      .prepare(
        `UPDATE mail_draft SET store_ref = ?, body_sha256 = ?, draft_run_id = COALESCE(?, draft_run_id)
          WHERE workspace_id = ? AND id = ?`,
      )
      .run(storeRef, storedDraftSha256(adapter, account.store_path, storeRef, raw), input.draftRunId ?? null, ctx.workspaceId, draft.id);
    const row = ctx.store.db
      .prepare('SELECT * FROM mail_draft WHERE workspace_id = ? AND id = ?')
      .get(ctx.workspaceId, draft.id) as MailDraftRow;
    return ok({ draftId: draft.id, draft: mapDraft(row), ...unansweredCheckWarning(prepared) });
  };

  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'mail_draft_replace', run);
  }
  return ctx.store.tx(run);
}

/** The drafts TILL has written back, per thread or across the workspace (P5). */
export function listMailDrafts(ctx: WorkspaceContext, input: { threadId?: string } = {}): Result {
  if (input.threadId !== undefined && readThread(ctx, input.threadId) === undefined) {
    return err('not_found', { threadId: input.threadId });
  }
  const clauses = ['workspace_id = ?'];
  const params: string[] = [ctx.workspaceId];
  if (input.threadId !== undefined) {
    clauses.push('thread_id = ?');
    params.push(input.threadId);
  }
  const rows = ctx.store.db
    .prepare(`SELECT * FROM mail_draft WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC`)
    .all(...params) as MailDraftRow[];
  return ok({ drafts: rows.map(mapDraft), total: rows.length });
}

/* ------------------------------------------------------------------------------------------------
 * erasure (US-E04.5): internal, called INSIDE C00's anonymise transaction, never its own MCP tool
 * ---------------------------------------------------------------------------------------------- */

/**
 * Purge every index row referencing the given contact identity: the threads resolved to the
 * person, every message in them (and any stray message row carrying the contact id), the drafts
 * written against them, and the `custom_field_value` rows hung on those threads (§6b). The mail
 * STORE ITSELF IS UNTOUCHED: TILL erases what TILL derived; the practitioner's mail client is not
 * ours to delete from (spec §2 US-E04.5 Boundary). A mail index keyed to a person IS personal
 * data (revDSG Art. 6); leaving it behind would make C00's erasure a lie.
 *
 * DELIBERATELY NOT AN MCP TOOL: erasure is C00 `contacts_anonymise`'s single entry point, and
 * this runs inside that verb's transaction so a purge failure fails the whole anonymise rather
 * than half-erasing (a partial erasure is worse than a refused one because it reports success).
 */
export function purgeMailForContact(ctx: WorkspaceContext, contactIds: readonly string[]): {
  threads: number;
  messages: number;
  drafts: number;
  fieldValues: number;
} {
  if (contactIds.length === 0) return { threads: 0, messages: 0, drafts: 0, fieldValues: 0 };
  const placeholders = contactIds.map(() => '?').join(', ');
  const threadIds = (
    ctx.store.db
      .prepare(
        `SELECT DISTINCT t.id FROM mail_thread t
          WHERE t.workspace_id = ? AND (
            t.contact_id IN (${placeholders})
            OR EXISTS (SELECT 1 FROM mail_message m WHERE m.thread_id = t.id AND m.contact_id IN (${placeholders}))
          )`,
      )
      .all(ctx.workspaceId, ...contactIds, ...contactIds) as { id: string }[]
  ).map((r) => r.id);

  let threads = 0;
  let messages = 0;
  let drafts = 0;
  let fieldValues = 0;
  for (const threadId of threadIds) {
    fieldValues += ctx.store.db
      .prepare(`DELETE FROM custom_field_value WHERE workspace_id = ? AND entity_kind = 'mail_thread' AND entity_id = ?`)
      .run(ctx.workspaceId, threadId).changes;
    drafts += ctx.store.db
      .prepare('DELETE FROM mail_draft WHERE workspace_id = ? AND thread_id = ?')
      .run(ctx.workspaceId, threadId).changes;
    messages += ctx.store.db
      .prepare('DELETE FROM mail_message WHERE workspace_id = ? AND thread_id = ?')
      .run(ctx.workspaceId, threadId).changes;
    threads += ctx.store.db
      .prepare('DELETE FROM mail_thread WHERE workspace_id = ? AND id = ?')
      .run(ctx.workspaceId, threadId).changes;
  }
  // A stray message row whose thread resolved to nobody but whose own contact matched: erased too,
  // so no row referencing the person survives anywhere in this cluster.
  messages += ctx.store.db
    .prepare(`DELETE FROM mail_message WHERE workspace_id = ? AND contact_id IN (${placeholders})`)
    .run(ctx.workspaceId, ...contactIds).changes;
  return { threads, messages, drafts, fieldValues };
}
