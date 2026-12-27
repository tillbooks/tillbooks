/**
 * US-A11.16, THE STORED MAILBOX: one per company. NOT WIRED YET: no verb, no screen and no sender reaches this module
 * before the screen is picked, so TILL stores no mailbox and sends nothing through one.
 *
 * WHO. Setting it up, changing it, taking it away and sending the test mail are the act of a person at the computer
 * that holds the book (`refuseIfNotHere`). Never an agent, a token, a rule, a released proposal or a person who came
 * over the network: the password would cross it, and whoever chooses the server reads every mail.
 *
 * THE PASSWORD never stands in the book, an answer, the audit or an error. The host keeps it together with what it is
 * for (`MailboxBinding`); a row that names another address, server or user, or a book that was copied or moved, finds no
 * password. The sender's name and the answer address are no part of that: they are only as safe as the book file.
 *
 * THE FIRST MAIL IS A TEST, from the mailbox to itself. Until the server took it, nothing leaves to anybody.
 *
 * The keychain and the server lie outside every transaction, so no function here may be called inside one.
 */

import { randomBytes } from 'node:crypto';

import { contentAuthor } from '../../access/contentAuthor.js';
import { isFileHolder } from '../../access/accessWrite.js';
import type { WorkspaceContext } from '../../context.js';
import { openLedgerPath } from '../../landscape/ledgerIdentity.js';
import { err, ok } from '../../result.js';
import type { Err, Result } from '../../result.js';
import { mailAddress, mailHostName, type OutgoingLetter } from './message.js';
import type { MailboxBinding, MailHostPort, MailSendAnswer } from './port.js';

export interface MailConnectionInput {
  address: string;
  fromName: string | null;
  replyTo: string | null;
  copyToSelf: boolean;
  host: string;
  port: number;
  username: string;
  /** Only when it is new or changed. */
  password?: string | undefined;
  /** The revision the person had in front of them, null for «there was none». */
  seenRevision: number | null;
}

interface Row {
  id: string;
  address: string;
  from_name: string | null;
  reply_to: string | null;
  copy_to_self: number;
  host: string;
  port: number;
  username: string;
  locator: string;
  revision: number;
  proved_at: string | null;
}

/** `needs_password`: this book holds none that fits. `unproved`: no test mail went since the last change. */
export type MailConnectionState = 'none' | 'needs_password' | 'unproved' | 'ready';

export type MailConnectionView = {
  state: MailConnectionState;
  /** Can this computer keep a password at all? */
  canKeepPassword: boolean;
  connection: { address: string; fromName: string | null; replyTo: string | null; copyToSelf: boolean; revision: number; provedAt: string | null; server?: { host: string; port: number; username: string } } | null;
};

const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const line = (v: unknown, max: number): v is string => typeof v === 'string' && v.length > 0 && v.length <= max && !CONTROL.test(v);

const readRow = (ctx: WorkspaceContext): Row | undefined =>
  ctx.store.db
    .prepare('SELECT id, address, from_name, reply_to, copy_to_self, host, port, username, locator, revision, proved_at FROM mail_connection WHERE workspace_id = ?')
    .get(ctx.workspaceId) as Row | undefined;

const bindingOf = (ctx: WorkspaceContext, bookPath: string, r: Pick<Row, 'address' | 'host' | 'port' | 'username'>): MailboxBinding => ({
  workspaceId: ctx.workspaceId,
  bookPath,
  address: r.address,
  host: r.host,
  port: r.port,
  username: r.username,
});

function outsideTransaction(ctx: WorkspaceContext): void {
  if (ctx.store.db.inTransaction) throw new Error('the mailbox is never used inside a transaction');
}

/** The person at the computer that holds the book, with the right to change settings. Everybody else is refused. */
function refuseIfNotHere(ctx: WorkspaceContext): Err | null {
  const right = ctx.capabilities.assert('manage_settings');
  if (!right.ok) return right;
  // `seat` first: a released proposal, a rule and a plugin may carry a person's name; over MCP it is always an agent that calls.
  if (ctx.origin.kind !== 'seat' || ctx.origin.via === 'mcp' || contentAuthor(ctx) !== 'person') return err('human_only', { reason: 'only a person sets up the mailbox TILL sends from' });
  if (!isFileHolder(ctx)) return err('local_only', { reason: 'the mailbox is set up at the computer that holds this book' });
  return null;
}

const visible = (r: Row | MailConnectionInput): Record<string, unknown> =>
  'from_name' in r
    ? { address: r.address, fromName: r.from_name, replyTo: r.reply_to, copyToSelf: r.copy_to_self === 1, host: r.host, port: r.port, username: r.username }
    : { address: r.address, fromName: r.fromName, replyTo: r.replyTo, copyToSelf: r.copyToSelf, host: r.host, port: r.port, username: r.username };

/** Inside the transaction of the change itself. */
function record(ctx: WorkspaceContext, action: 'set_up' | 'changed' | 'removed' | 'proved', id: string, before: Record<string, unknown> | null, after: Record<string, unknown> | null): void {
  const at = ctx.clock.now();
  ctx.store.db
    .prepare('INSERT INTO mail_connection_change (id, workspace_id, action, before_json, after_json, by_actor, at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(ctx.ids.next('mail'), ctx.workspaceId, action, before === null ? null : JSON.stringify(before), after === null ? null : JSON.stringify(after), ctx.actor, at);
  ctx.audit.record({ entityKind: 'mail_connection', entityId: id, action, actor: ctx.actor, at });
}

/** Named field by field: nothing else a caller sent, the password least of all, travels on. */
function readInput(input: MailConnectionInput): { input: MailConnectionInput } | { refused: Err } {
  const bad = (field: string): { refused: Err } => ({ refused: err('invalid_input', { field }) });
  const address = mailAddress(input.address);
  if (address === null) return bad('address');
  if (input.fromName !== null && typeof input.fromName !== 'string') return bad('fromName');
  const fromName = input.fromName === null || input.fromName.trim() === '' ? null : input.fromName.trim();
  if (fromName !== null && !line(fromName, 100)) return bad('fromName');
  const replyTo = input.replyTo === null || input.replyTo === '' ? null : mailAddress(input.replyTo);
  if (replyTo === null && input.replyTo !== null && input.replyTo !== '') return bad('replyTo');
  if (typeof input.copyToSelf !== 'boolean') return bad('copyToSelf');
  const host = mailHostName(input.host);
  if (host === null) return bad('host');
  if (input.port !== 465 && input.port !== 587) return bad('port');
  if (!line(input.username, 320)) return bad('username');
  if (input.password !== undefined && (!line(input.password, 512) || Buffer.byteLength(input.password, 'utf8') > 1024)) return bad('password');
  if (input.seenRevision !== null && !Number.isInteger(input.seenRevision)) return bad('seenRevision');
  return { input: { address, fromName, replyTo, copyToSelf: input.copyToSelf, host, port: input.port, username: input.username, password: input.password, seenRevision: input.seenRevision } };
}

/** What stands here now, for the screen and for whoever is about to send. The server and the user name only for who may change them. */
export function readMailConnection(ctx: WorkspaceContext, host: MailHostPort | undefined): Result<MailConnectionView> {
  const manages = ctx.capabilities.assert('manage_settings').ok;
  if (!manages) {
    const sends = ctx.capabilities.assert('send');
    if (!sends.ok) return sends;
  }
  const r = readRow(ctx);
  if (r === undefined) return ok<MailConnectionView>({ state: 'none', canKeepPassword: host !== undefined, connection: null });
  const book = openLedgerPath(ctx.store.db);
  const held = host !== undefined && book !== null && host.holds(r.locator, bindingOf(ctx, book, r));
  return ok<MailConnectionView>({
    state: !held ? 'needs_password' : r.proved_at === null ? 'unproved' : 'ready',
    canKeepPassword: host !== undefined,
    connection: {
      address: r.address,
      fromName: r.from_name,
      replyTo: r.reply_to,
      copyToSelf: r.copy_to_self === 1,
      revision: r.revision,
      provedAt: r.proved_at,
      ...(manages ? { server: { host: r.host, port: r.port, username: r.username } } : {}),
    },
  });
}

/** Set the mailbox up, or change it. A password that is no longer needed goes last, so a break leaves one that works. */
export function setMailConnection(ctx: WorkspaceContext, host: MailHostPort | undefined, raw: MailConnectionInput): Result<{ revision: number; oldPasswordLeft: boolean }> {
  outsideTransaction(ctx);
  const no = refuseIfNotHere(ctx);
  if (no !== null) return no;
  const read = readInput(raw);
  if ('refused' in read) return read.refused;
  const { input } = read;
  const book = openLedgerPath(ctx.store.db);
  if (host === undefined || book === null) return err('secret_store_unavailable', { reason: 'this computer has no keychain TILL can use' });
  const old = readRow(ctx);
  if ((old?.revision ?? null) !== input.seenRevision) return err('changed_meanwhile');

  const binding = bindingOf(ctx, book, input);
  const fits = old !== undefined && host.holds(old.locator, binding);
  if (input.password === undefined && !fits) return err('needs_password');
  let locator = old?.locator ?? '';
  if (input.password !== undefined) {
    locator = `mbx-${randomBytes(16).toString('hex')}`;
    const kept = host.keep(locator, binding, input.password);
    if (kept !== 'kept') return err('secret_store_unavailable', { reason: 'the keychain did not keep the password', passwordLeft: kept === 'left_behind' });
  }

  // The copy goes to the mailbox itself, so it needs no new test. Everything else does.
  const sameMailbox = old !== undefined && locator === old.locator && old.from_name === input.fromName && old.reply_to === input.replyTo;
  const revision = (old?.revision ?? 0) + 1;
  const id = old?.id ?? ctx.ids.next('mail');
  let written = false;
  let newPasswordLeft = false;
  try {
    written = ctx.store.tx(() => {
      const now = readRow(ctx);
      if (now?.id !== old?.id || now?.revision !== old?.revision) return false;
      if (old === undefined) {
        ctx.store.db
          .prepare(
            `INSERT INTO mail_connection (id, workspace_id, kind, address, from_name, reply_to, copy_to_self, host, port, username, locator, revision, added_by, added_at)
             VALUES (?, ?, 'password', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(id, ctx.workspaceId, input.address, input.fromName, input.replyTo, input.copyToSelf ? 1 : 0, input.host, input.port, input.username, locator, revision, ctx.actor, ctx.clock.now());
      } else {
        ctx.store.db
          .prepare(
            `UPDATE mail_connection SET address = ?, from_name = ?, reply_to = ?, copy_to_self = ?, host = ?, port = ?, username = ?, locator = ?, revision = ?, proved_at = ?
              WHERE workspace_id = ? AND id = ?`,
          )
          .run(input.address, input.fromName, input.replyTo, input.copyToSelf ? 1 : 0, input.host, input.port, input.username, locator, revision, sameMailbox ? old.proved_at : null, ctx.workspaceId, id);
      }
      record(ctx, old === undefined ? 'set_up' : 'changed', id, old === undefined ? null : visible(old), { ...visible(input), ...(input.password !== undefined ? { password: 'changed' } : {}) });
      return true;
    });
  } finally {
    // Nothing names the new password: it must not stay behind.
    if (!written && input.password !== undefined) newPasswordLeft = !host.forget(locator, binding);
  }
  if (!written) return err('changed_meanwhile', { passwordLeft: newPasswordLeft });
  const oldPasswordLeft = old !== undefined && locator !== old.locator && !host.forget(old.locator, binding);
  return ok({ revision, oldPasswordLeft });
}

/** Take the mailbox away: the password first, then the row. `passwordLeft` says that the keychain still holds one. */
export function removeMailConnection(ctx: WorkspaceContext, host: MailHostPort | undefined, seenRevision: number): Result<{ passwordLeft: boolean }> {
  outsideTransaction(ctx);
  const no = refuseIfNotHere(ctx);
  if (no !== null) return no;
  const r = readRow(ctx);
  if (r === undefined || r.revision !== seenRevision) return err('changed_meanwhile');
  const book = openLedgerPath(ctx.store.db);
  const gone = host !== undefined && book !== null && host.forget(r.locator, { workspaceId: ctx.workspaceId, bookPath: book });
  const removed = ctx.store.tx(() => {
    if (ctx.store.db.prepare('DELETE FROM mail_connection WHERE workspace_id = ? AND id = ? AND revision = ?').run(ctx.workspaceId, r.id, r.revision).changes === 0) return false;
    record(ctx, 'removed', r.id, visible(r), null);
    return true;
  });
  return removed ? ok({ passwordLeft: !gone }) : err('changed_meanwhile');
}

function post(ctx: WorkspaceContext, host: MailHostPort, r: Row, letter: Pick<OutgoingLetter, 'to' | 'subject' | 'body' | 'attachment' | 'claimId'>, copyToSelf: boolean): MailSendAnswer | { ok: false; reason: 'needs_password' } {
  const book = openLedgerPath(ctx.store.db);
  if (book === null) return { ok: false, reason: 'needs_password' };
  return host.send(r.locator, bindingOf(ctx, book, r), { ...letter, from: r.address, fromName: r.from_name, replyTo: r.reply_to, sentAt: new Date(ctx.clock.now()) }, copyToSelf);
}

/**
 * The test mail, from the mailbox to itself: nobody can name another address, so there is nothing to misuse. The words
 * are the caller's (the screen's language), never the person's. The server took it: the mailbox is proved, unless it
 * was changed while the mail went.
 */
export function sendMailConnectionTest(ctx: WorkspaceContext, host: MailHostPort | undefined, seenRevision: number, words: { subject: string; body: string }): Result<{ provedAt: string }> {
  outsideTransaction(ctx);
  const no = refuseIfNotHere(ctx);
  if (no !== null) return no;
  const r = readRow(ctx);
  if (r === undefined || r.revision !== seenRevision) return err('changed_meanwhile');
  if (host === undefined) return err('needs_password');
  let sent: ReturnType<typeof post>;
  try {
    sent = post(ctx, host, r, { to: r.address, ...words, attachment: null, claimId: `test-${randomBytes(12).toString('hex')}` }, false);
  } catch {
    // It may have arrived. To the mailbox itself, so a second try does no harm; proved it is not.
    return err('send_outcome_unknown');
  }
  if (!sent.ok) {
    if (sent.reason === 'needs_password') return err('needs_password');
    return err('mail_not_sent', { cause: sent.reason, ...('said' in sent && sent.said !== undefined ? { said: sent.said } : {}) });
  }
  const provedAt = ctx.clock.now();
  const proved = ctx.store.tx(() => {
    if (ctx.store.db.prepare('UPDATE mail_connection SET proved_at = ? WHERE workspace_id = ? AND id = ? AND revision = ?').run(provedAt, ctx.workspaceId, r.id, r.revision).changes === 0) return false;
    record(ctx, 'proved', r.id, null, null);
    return true;
  });
  return proved ? ok({ provedAt }) : err('changed_meanwhile');
}

/**
 * One letter to somebody else, through the mailbox as it stands at this moment. Keeps the contract of
 * `EmailRelayPort`: `ok: false` only when nothing left, a THROW when nobody knows. Who may send, and that a letter is
 * claimed before it goes, is judged by the caller. What the server said is not passed on: only a person who may
 * change the mailbox is shown it, at the test mail.
 */
export function sendThroughConnection(
  ctx: WorkspaceContext,
  host: MailHostPort | undefined,
  letter: Pick<OutgoingLetter, 'to' | 'subject' | 'body' | 'attachment' | 'claimId'>,
): { ok: true; messageId: string } | { ok: false; reason: string } {
  outsideTransaction(ctx);
  const r = readRow(ctx);
  if (r === undefined) return { ok: false, reason: 'needs_email_config' };
  if (host === undefined) return { ok: false, reason: 'needs_password' };
  if (r.proved_at === null) return { ok: false, reason: 'needs_mail_test' };
  const sent = post(ctx, host, r, letter, r.copy_to_self === 1);
  return sent.ok ? sent : { ok: false, reason: sent.reason };
}
