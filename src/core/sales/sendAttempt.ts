/**
 * THE CLAIM OF A PAPER THAT IS MAILED: an order, a delivery note, an order to a supplier, a till receipt. The rule of
 * `send_invoice` (A11-G1, US-A12.29), for papers that may be mailed again on purpose. The INTENT to call the transport is
 * committed in its own transaction BEFORE the call, for the paper and not only for the key, so a call without a key, one
 * with another key and one from another program all see it:
 *  - the transport answers `{ok:false}` (nothing left): this call's own record is cleared, an older doubt stays;
 *  - it THROWS, or the program dies: the record stays `dispatching`, nobody knows whether the mail left. That key answers
 *    `send_outcome_unknown` for good. Another call meets `send_running` for ten minutes; after that a person who presses
 *    again decides it, an agent or a rule never does;
 *  - it answers ok: the record moves to `transmitted` BEFORE the verb writes its own records (D235 re-critic MINOR 2).
 *    When those fail, the next send of the paper lands them first; to the same address it then mails nothing.
 * Landing a mail settles the attempts it answers for: they hold nobody any more, and a late repeat of one of those keys
 * gets an answer and never mails. Everything a decision rests on is read in the transaction that writes it, because
 * another program may have mailed while this one made the PDF. §H-TENANT on every query.
 */

import { randomUUID } from 'node:crypto';
import { personsOwnAct } from '../access/contentAuthor.js';
import type { EmailRelayPort, WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Result } from '../result.js';

export type SendAttempt = Mail & { phase: 'dispatching' | 'transmitted' };
/** A later call brought the matter to an end; `answer` is what the key says from now on. */
type SettledAttempt = { phase: 'settled'; answer: Result };

/** How long an open attempt counts as a mail that is leaving right now. */
const SEND_RUNS_MS = 10 * 60 * 1000;

/** The attempt verb of a send verb: its own idempotency scope, never the completed result's. */
const attemptVerb = (verb: string): string => `${verb}_attempt`;

/** Every attempt's key starts with the paper: `[paperId, key]`, or `[paperId, null, id]` for a call without a key. */
const OF_PAPER = `workspace_id = ? AND verb LIKE ? AND (CASE WHEN json_valid(key) THEN json_extract(key, '$[0]') END) = ?`;

/** What is mailed, and how its mail is recorded. */
export interface MailedPaper {
  verb: string;
  paperId: string;
  /** `[paperId, key]`; undefined for a call without a key. */
  scopedKey: string | undefined;
  /** The key the verb's finished answer is kept under, when it is not `scopedKey`: then the bare key inside it. */
  memoKey?: string;
  /** Write the records of a mail that left, and answer. Runs in a transaction, once for each mail. */
  record: (mail: Mail) => Result;
}
/** `artifactDocumentId`: the filed version that left, so its records name exactly that one. */
export type Mail = { to: string; artifactDocumentId?: string };

/** The attempt a prior call left under this key, if any. */
export function readSendAttempt(ctx: WorkspaceContext, verb: string, scopedKey: string): SendAttempt | SettledAttempt | undefined {
  return ctx.store.recallIdempotent<SendAttempt | SettledAttempt>(ctx.workspaceId, scopedKey, attemptVerb(verb));
}

/** `n`: the order the attempts were claimed in. */
type OpenAttempt = SendAttempt & { n: number; key: string; at: string };

/**
 * What is not settled yet. An attempt whose key has its finished answer is: until 27.12.2026 a recorded send left its
 * `transmitted` row standing, and books hold such rows for good.
 */
function openAttempts(ctx: WorkspaceContext, paper: MailedPaper): OpenAttempt[] {
  const rows = ctx.store.db
    .prepare(`SELECT rowid AS n, key, verb, created_at AS at, result_json AS attempt FROM idempotency WHERE ${OF_PAPER} ORDER BY rowid`)
    .all(ctx.workspaceId, `%${attemptVerb(paper.verb)}`, paper.paperId) as { n: number; key: string; verb: string; at: string; attempt: string }[];
  const answered = ctx.store.db.prepare('SELECT 1 FROM idempotency WHERE workspace_id = ? AND verb = ? AND key = ?');
  const finished = (key: string, verb: string): boolean => {
    const memo: unknown = paper.memoKey === undefined ? key : JSON.parse(key)[1];
    return typeof memo === 'string' && answered.get(ctx.workspaceId, verb.slice(0, -'_attempt'.length), memo) !== undefined;
  };
  return rows.flatMap((r) => {
    const a = JSON.parse(r.attempt) as SendAttempt | SettledAttempt;
    return a.phase === 'settled' || finished(r.key, r.verb) ? [] : [{ ...a, n: r.n, key: r.key, at: r.at }];
  });
}

const update = (ctx: WorkspaceContext, n: number, attempt: SendAttempt | SettledAttempt): void => {
  ctx.store.db.prepare('UPDATE idempotency SET result_json = ? WHERE workspace_id = ? AND rowid = ?').run(JSON.stringify(attempt), ctx.workspaceId, n);
};
const sameAddress = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();
const sameMail = (a: Mail, b: Mail): boolean => sameAddress(a.to, b.to) && a.artifactDocumentId === b.artifactDocumentId;

/** Record the mail of one attempt, and settle it with every older doubt about the same address. In a transaction. */
function landAttempt(ctx: WorkspaceContext, paper: MailedPaper, left: OpenAttempt): Result {
  const answer = paper.record({ to: left.to, ...(left.artifactDocumentId !== undefined ? { artifactDocumentId: left.artifactDocumentId } : {}) });
  update(ctx, left.n, { phase: 'settled', answer });
  for (const a of openAttempts(ctx, paper)) {
    // A younger one is another mail, perhaps leaving right now.
    if (a.phase === 'dispatching' && a.n < left.n && sameAddress(a.to, left.to)) {
      update(ctx, a.n, { phase: 'settled', answer: err('send_outcome_unknown', { transmitted: null, reason: 'nobody knows whether this mail left; the paper was mailed again since' }) });
    }
  }
  return answer;
}

/** The mail of this attempt left: land its records, unless somebody else has done so since. Mails nothing. */
export function landMail(ctx: WorkspaceContext, paper: MailedPaper, attemptKey = paper.scopedKey): Result {
  const memoKey = paper.memoKey ?? paper.scopedKey;
  const land = (): Result => {
    const own = attemptKey === undefined ? undefined : readSendAttempt(ctx, paper.verb, attemptKey);
    if (own?.phase === 'settled') return own.answer;
    const left = openAttempts(ctx, paper).find((a) => a.key === attemptKey && a.phase === 'transmitted');
    if (left === undefined) throw new Error('landMail: no mail of this call has left');
    const answer = landAttempt(ctx, paper, left);
    // The finished answer is kept under the caller's own key, and a call without one is never asked again.
    ctx.store.db.prepare('DELETE FROM idempotency WHERE workspace_id = ? AND rowid = ?').run(ctx.workspaceId, left.n);
    return answer;
  };
  return ctx.store.tx(() => (memoKey === undefined ? land() : ctx.store.rememberIdempotent(ctx.workspaceId, memoKey, paper.verb, land)));
}

/** D165: a transport that threw may have sent, so an approval replaying the send counts as having run. */
export function markUnknownOutcome(ctx: WorkspaceContext): void {
  try {
    ctx.store.commitMarkNow();
  } catch {
    // The transport's own error is the one the caller sees.
  }
}

export type PaperMail =
  /** Another call is mailing this paper, or nobody knows whether it did. Nothing was mailed now. */
  | { state: 'open'; error: 'send_running' | 'send_outcome_unknown' }
  /** The mail is out and recorded, by this call or by one before it. */
  | { state: 'mailed'; answer: Result }
  /** The server took nothing. */
  | { state: 'refused'; reason: string };

/** What stands open for the paper, read in the transaction that writes the claim: two senders at once mail it once. */
function claim(ctx: WorkspaceContext, paper: MailedPaper, attemptKey: string, mail: Mail): Exclude<PaperMail, { state: 'refused' }> | null {
  const memoKey = paper.memoKey ?? paper.scopedKey;
  const answered = memoKey === undefined ? undefined : ctx.store.recallIdempotent<Result>(ctx.workspaceId, memoKey, paper.verb);
  if (answered !== undefined) return { state: 'mailed', answer: answered };
  const own = readSendAttempt(ctx, paper.verb, attemptKey);
  if (own?.phase === 'settled') return { state: 'mailed', answer: own.answer };
  if (own?.phase === 'transmitted') return { state: 'mailed', answer: landMail(ctx, paper) };

  // Mails that left and were never recorded are recorded before another one leaves.
  let same: Result | undefined;
  for (const left of openAttempts(ctx, paper).filter((a) => a.phase === 'transmitted')) {
    if (sameMail(left, mail)) same = landAttempt(ctx, paper, left);
    else {
      // Another mail's records are no act of this call, which may still be refused below; and when they cannot be written
      // they stay to be written and hold up nobody.
      try {
        ctx.store.withoutCommitMark(() => ctx.store.tx(() => landAttempt(ctx, paper, left)));
      } catch (e) {
        // An error that ended the whole transaction ends the claim with it.
        if (!ctx.store.db.inTransaction) throw e;
      }
    }
  }
  if (same !== undefined) {
    const answer = same;
    return { state: 'mailed', answer: memoKey === undefined ? answer : ctx.store.rememberIdempotent(ctx.workspaceId, memoKey, paper.verb, () => answer) };
  }

  const doubtful = openAttempts(ctx, paper).filter((a) => a.phase === 'dispatching');
  // The distance and not the age: an attempt from a day the clock was wrong lies in the future and holds nobody up.
  if (doubtful.some((o) => Math.abs(Date.parse(ctx.clock.now()) - Date.parse(o.at)) < SEND_RUNS_MS)) return { state: 'open', error: 'send_running' };
  if (own !== undefined || (doubtful.length > 0 && !personsOwnAct(ctx))) return { state: 'open', error: 'send_outcome_unknown' };
  // The intent is the send's own bookkeeping and never marks an approval's act as run (D165); that the mail left does.
  ctx.store.withoutCommitMark(() =>
    ctx.store.db
      .prepare('INSERT INTO idempotency (workspace_id, key, verb, result_json, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(ctx.workspaceId, attemptKey, ctx.store.idempotencyScope(attemptVerb(paper.verb)), JSON.stringify({ ...mail, phase: 'dispatching' }), ctx.clock.now()),
  );
  return null;
}

/** Claim the paper, call the transport outside every transaction, and record what became of it. */
export function mailPaper(ctx: WorkspaceContext, paper: MailedPaper, mail: Mail, transport: () => ReturnType<EmailRelayPort['send']>): PaperMail {
  const attemptKey = paper.scopedKey ?? JSON.stringify([paper.paperId, null, randomUUID()]);
  const own = [ctx.workspaceId, ctx.store.idempotencyScope(attemptVerb(paper.verb)), attemptKey];
  const before = ctx.store.tx(() => claim(ctx, paper, attemptKey, mail));
  if (before !== null) return before;
  let sent: ReturnType<EmailRelayPort['send']>;
  try {
    sent = transport();
  } catch (e) {
    markUnknownOutcome(ctx);
    throw e;
  }
  if (!sent.ok) {
    ctx.store.withoutCommitMark(() => ctx.store.tx(() => ctx.store.db.prepare('DELETE FROM idempotency WHERE workspace_id = ? AND verb = ? AND key = ?').run(...own)));
    return { state: 'refused', reason: sent.reason };
  }
  // Also when somebody gave this mail up in the meantime: it did leave, and says so.
  ctx.store.tx(() => ctx.store.db.prepare('UPDATE idempotency SET result_json = ? WHERE workspace_id = ? AND verb = ? AND key = ?').run(JSON.stringify({ ...mail, phase: 'transmitted' }), ...own));
  return { state: 'mailed', answer: landMail(ctx, paper, attemptKey) };
}
