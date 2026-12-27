/**
 * D254 item 5 (owner, 27.11.2026): A REMINDER SENT BY POST COUNTS LIKE AN EMAILED ONE.
 *
 * The MIT core ships no mail transport, so the honest way a reminder leaves is often the downloaded PDF in an
 * envelope. Until now nothing recorded that it left: the letter stayed "not sent" for ever, so the liquidity
 * forecast (`liquidity.dunned_receipt_account`) never followed its account and the Verzugszins start under
 * `dunning.interest_first_reminder = sent` never saw it. `mark_dunning_letter_posted` records the fact.
 *
 * WHAT IT WRITES, in ONE transaction:
 *  - one `dunning_posting` row per item of the debtor's letter, with the day it went into the post (`posted_on`,
 *    default today, never later than today and never before the letter's own date), append-only by trigger and
 *    UNIQUE per item, so a letter is posted at most once (idempotent on rows, whatever the key);
 *  - the items' `sent_at`, the module's one "this letter has left" state, stamped with the moment of recording, so a
 *    posted letter is a sent letter everywhere: `send_dunning_run` answers `already_sent` and never emails it too, a
 *    fee reversal never re-freezes it (D174), and the run turns `sent` once every letter has left;
 *  - one audit row per item (`dunning_item` / `posted`), hash-chained.
 *
 * WHAT IT REFUSES, writing nothing: a governed seat (`human_only`: only a person knows a letter went into the
 * post, so an agent cannot claim it and a rule cannot fire it); a run that is not issued (`illegal_transition`, the
 * `send_dunning_run` shape); a debtor with no letter in the run (`not_found`); a letter already emailed
 * (`already_sent`) or already posted (`already_posted`, naming its day); a posting day after today or before the
 * letter date (`invalid_input`). "Today" is the book's calendar day in its own `time.zone` setting (D172; Europe/Zurich by
 * default, critic r2 minor 5), the day the Studio offers, never a fixed zone. A sent letter is never rewritten.
 * §H-TENANT on every statement.
 *
 * A LETTER WHOSE INVOICES CHANGED SINCE ISSUE (owner 28.11.2026, answer C) is refused like the send: the send's own
 * check (`dunningRunChangesSinceIssue`, paid, partially paid, credited, cancelled, or a reversed fee the letter still
 * demands), judged as of the posting day (the day the letter left, as the send judges the moment it leaves), answers
 * `changed_since_issue` naming each changed invoice and its cause (`changedItems`) and writes nothing. A person may
 * still record it with an explicit `reason` (an empty one is `invalid_input`): the posting row keeps the reason and
 * the changes, and each item gets a `posted_despite_changes: <causes>: <reason>` audit row beside its `posted` one.
 *
 * A LETTER POSTED BEFORE A FEE REVERSAL RE-FROZE IT (owner's answer 2 after the D254 landing, 08.12.2026, "Yes, ask a
 * reason"): the paper that went out was the original letter, with the fee, while the record now holds the letter
 * re-frozen without it (D174). A `postedOn` before the re-freeze day (its audit row's day in the book's `time.zone`)
 * adds the cause `letter_refrozen` to `changedItems`, so the posting needs a reason exactly as above, under both
 * `dunning.letter_date` values: the earliest posting day is the run's own date (the original letter's), never the
 * re-issued letter's, so neither the old hard `before_letter_date` refusal (under `today`) nor the old silent accept
 * (under `run_date`) remains. A posting on or after the re-freeze day is unaffected.
 *
 * A LETTER WHOSE CUSTOMER WAS GIVEN MORE TIME (D344, US-A16.22): posted on a day after the day of the agreement it is
 * refused (`letter_held_for_more_time`), whatever the reason says. Posted on that day or earlier it left rightly: the
 * cause `more_time` joins `changedItems`, so recording it once the agreement is in the book needs a reason as above.
 *
 * A LETTER WHOSE EMAIL OUTCOME IS UNKNOWN (`dispatching`, owner 27.11.2026, answer A) CAN be posted: the person knows
 * it went into the post, and the posting day is then when it left. The posting settles the marker and stamps
 * `sent_at`; an email the relay confirms afterwards is recorded (its `sent` dispatch row and a
 * `delivered_after_posting` audit row per item, `recordDeliveryAfterPosting`) but never overwrites the posting:
 * `send_dunning_run` stamps `sent_at` only where it is still null, in the same transaction. Because the posting clears
 * the marker, its row keeps `email_in_flight = 1` (critic r2 MAJOR): until a dispatch record of the letter settles it,
 * the liquidity forecast (A40) treats that email as possibly reaching the customer, and a later delivered email counts
 * by its own day (owner answer B), never cut off by an earlier posting date.
 *
 * Every check runs again INSIDE the transaction, under the write lock, so a send or a second posting committed
 * between the first read and the write refuses instead of writing twice (the `discardDunningRun` shape). A replay
 * under the same key answers the stored result.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { optionalDate, requireString } from '../ledger/inputGuards.js';
import { isGovernedSeat } from '../access/capability.js';
import { dayInZone, workZone } from '../time/day.js';
import { agreedLaterThan, dueExtensions } from '../debtors/dueDay.js';
import { onTheWire } from './heldLetter.js';
import { verbFeeMirrorDay } from './feeChain.js';
import {
  addDaysIso,
  readRun,
  letterDateOf,
  dunningRunChangesSinceIssue,
  REFREEZE_WITHOUT_FEE_ACTION,
  REFREEZE_WITHOUT_FEE_REDATED_ACTION,
} from './reads.js';
import type { ItemRow, DunningItemChange } from './reads.js';

export const MARK_DUNNING_LETTER_POSTED = 'mark_dunning_letter_posted';
/** The audit action one posted item writes. */
export const DUNNING_POSTED_ACTION = 'posted';

export interface MarkDunningLetterPostedInput {
  runId?: string;
  debtorId?: string;
  /** The day the letter went into the post (`YYYY-MM-DD`); default today. */
  postedOn?: string;
  /** Owner answer C: why the letter is recorded although an invoice it names changed since issue (required then, audited). */
  reason?: string;
  idempotencyKey?: string;
}

/** Thrown inside the transaction to roll it back and answer `result` instead. */
class PostingRefused extends Error {
  constructor(readonly result: Result) {
    super('posting_refused');
    this.name = 'PostingRefused';
  }
}

/** The posting day of each item of one run that went into the post, keyed by item id. §H-TENANT. */
export function postingsOfRun(ctx: WorkspaceContext, runId: string): Map<string, string> {
  const rows = ctx.store.db
    .prepare('SELECT item_id AS itemId, posted_on AS postedOn FROM dunning_posting WHERE workspace_id = ? AND run_id = ?')
    .all(ctx.workspaceId, runId) as { itemId: string; postedOn: string }[];
  return new Map(rows.map((r) => [r.itemId, r.postedOn] as const));
}

/** Why one debtor's letter cannot be posted now, or null. Reads the group as it stands. */
function refusalOf(ctx: WorkspaceContext, runId: string, debtorId: string, group: readonly ItemRow[]): Result | null {
  const posted = postingsOfRun(ctx, runId);
  const already = group.map((i) => posted.get(i.id)).find((d) => d !== undefined);
  if (already !== undefined) return err('already_posted', { runId, debtorId, postedOn: already });
  const back = group.find((i) => i.taken_back_on !== null);
  if (back !== undefined) return err('letter_taken_back', { runId, debtorId, takenBackOn: back.taken_back_on });
  const sent = group.find((i) => i.sent_at !== null);
  if (sent !== undefined) return err('already_sent', { runId, debtorId, sentAt: sent.sent_at });
  // A `dispatching` group (its email outcome unknown) is NOT refused (owner answer A): the posting is when it left.
  return null;
}

/**
 * Why one item of a posted letter is named in `changedItems`: the send's causes (owner answer C) or, for a letter posted
 * before a fee reversal re-froze it, `letter_refrozen` (owner's answer 2 after the D254 landing).
 */
export type PostingChange = DunningItemChange | 'letter_refrozen';

/**
 * The day each item of a letter was re-frozen without the reversed fee (D174), keyed by item id; an item never re-frozen
 * is absent. A re-freeze happens at most once per item (it matches only a letter still demanding the fee), the first row
 * is the day it stopped carrying the fee. The day is the one `letterDateOf` gives the re-issued letter: the date of the
 * mirror `dunning_fee_reverse` posted in the same transaction, else (a send's lazy re-freeze after a legacy raw Storno)
 * the audit row's instant cut in the book's own `time.zone` (D172). §H-TENANT: the audit rows are read in this
 * workspace only (the item ids come from this workspace's group).
 */
function refrozenDays(ctx: WorkspaceContext, runId: string, group: readonly ItemRow[]): Map<string, string> {
  const zone = workZone(ctx);
  const mirrorDay = verbFeeMirrorDay(ctx, runId);
  const stmt = ctx.store.db.prepare(
    `SELECT MIN(at) AS at FROM audit_log
      WHERE workspace_id = ? AND entity_kind = 'dunning_item' AND entity_id = ? AND action IN (?, ?)`,
  );
  const out = new Map<string, string>();
  for (const item of group) {
    const row = stmt.get(ctx.workspaceId, item.id, REFREEZE_WITHOUT_FEE_ACTION, REFREEZE_WITHOUT_FEE_REDATED_ACTION) as { at: string | null };
    if (row.at !== null) out.set(item.id, mirrorDay ?? dayInZone(zone, row.at));
  }
  return out;
}

/** The invoices of a letter whose customer had been given more time than it says before the day it was posted. */
function agreedBeforePosting(ctx: WorkspaceContext, group: readonly ItemRow[], postedOn: string): Set<string> {
  const before = dueExtensions(ctx, addDaysIso(postedOn, -1));
  return new Set(group.filter((i) => agreedLaterThan(before, i.document_id, i.due_date)).map((i) => i.document_id));
}

/** The audit action prefix of a letter recorded although its invoices changed since issue (owner answer C). */
export const DUNNING_POSTED_DESPITE_CHANGES_ACTION = 'posted_despite_changes';

/** The longest reason kept: the posting row keeps 500 characters, the audit action 200 (the `send_without_payment_part` shape). */
const REASON_MAX = 500;
const AUDIT_REASON_MAX = 200;

/** The audit action an email confirmed after its letter was posted writes on each item (owner answer A). */
export const DUNNING_DELIVERED_AFTER_POSTING_ACTION = 'delivered_after_posting';

/**
 * Owner answer A (27.11.2026): the relay confirmed an email of a letter a person marked posted while the email was on
 * the wire. Called by `send_dunning_run` INSIDE the transaction that records the email's success (its `sent` dispatch
 * row), after the stamp that skips a posted item: one `delivered_after_posting` audit row per posted item of the
 * letter, so the late success is kept beside the posting it never overwrites. Returns whether the letter was posted.
 * §H-TENANT. Idempotent per item: a replay writes nothing more.
 */
export function recordDeliveryAfterPosting(ctx: WorkspaceContext, runId: string, debtorId: string): boolean {
  const posted = ctx.store.db
    .prepare(
      `SELECT i.id AS id FROM dunning_item i
         JOIN dunning_posting p ON p.item_id = i.id AND p.workspace_id = i.workspace_id
        WHERE i.workspace_id = ? AND i.run_id = ? AND i.debtor_id = ? ORDER BY i.id`,
    )
    .all(ctx.workspaceId, runId, debtorId) as { id: string }[];
  for (const { id } of posted) {
    const recorded = ctx.store.db
      .prepare("SELECT 1 FROM audit_log WHERE workspace_id = ? AND entity_kind = 'dunning_item' AND entity_id = ? AND action = ?")
      .get(ctx.workspaceId, id, DUNNING_DELIVERED_AFTER_POSTING_ACTION);
    if (recorded !== undefined) continue;
    ctx.audit.record({ entityKind: 'dunning_item', entityId: id, action: DUNNING_DELIVERED_AFTER_POSTING_ACTION, actor: ctx.actor, at: ctx.clock.now() });
  }
  return posted.length > 0;
}

/** Record that one debtor's letter of an issued run went into the post (D254 item 5). */
export function markDunningLetterPosted(ctx: WorkspaceContext, input: MarkDunningLetterPostedInput): Result {
  const guard =
    requireString(input.runId, 'runId') ??
    requireString(input.debtorId, 'debtorId') ??
    requireString(input.idempotencyKey, 'idempotencyKey') ??
    optionalDate(input.postedOn, 'postedOn');
  if (guard) return guard;
  // Owner answer C: an override reason, when given, is a real one.
  if (input.reason !== undefined && (typeof input.reason !== 'string' || input.reason.trim() === '')) {
    return err('invalid_input', { field: 'reason', reason: 'empty: a letter recorded despite a change needs a reason, which is audited' });
  }
  const reason = input.reason === undefined ? null : input.reason.trim().slice(0, REASON_MAX);
  const runId = input.runId as string;
  const debtorId = input.debtorId as string;
  const key = JSON.stringify([runId, debtorId, input.idempotencyKey as string]);

  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, MARK_DUNNING_LETTER_POSTED);
  if (replayed !== undefined) return replayed;

  // Only a person knows the letter went into the post: an agent seat (or a plugin call) and the `system` actor (a rule,
  // the scheduler) are refused before any read (critic minor 2, the `config_apply` shape).
  if (isGovernedSeat(ctx.store, ctx.actor) || ctx.actor === 'system') {
    return err('human_only', { reason: 'only a person records that a reminder letter went into the post' });
  }

  // The book's calendar day in its own `time.zone` (critic minor 4, r2 minor 5; D172): the Studio offers the same day,
  // and under the default Europe/Zurich a letter posted after local midnight is posted on the new day, whatever the
  // UTC date still says.
  const today = dayInZone(workZone(ctx), ctx.clock.now());
  const postedOn = input.postedOn ?? today;
  const readGroup = (): ItemRow[] =>
    ctx.store.db
      .prepare('SELECT * FROM dunning_item WHERE workspace_id = ? AND run_id = ? AND debtor_id = ? ORDER BY id')
      .all(ctx.workspaceId, runId, debtorId) as ItemRow[];

  type Checked = { letterDate: string; group: ItemRow[]; changedItems: { documentId: string; reason: PostingChange }[] };
  const check = (): Checked | Result => {
    const run = readRun(ctx, runId);
    if (run === undefined) return err('not_found', { runId });
    if (run.status === 'proposed') return err('illegal_transition', { runId, from: run.status, to: 'posted' });
    const group = readGroup();
    if (group.length === 0) return err('not_found', { runId, debtorId, reason: 'no letter for this debtor in the run' });
    const refused = refusalOf(ctx, runId, debtorId, group);
    if (refused !== null) return refused;
    const letterDate = letterDateOf(ctx, run, debtorId);
    if (postedOn > today) return err('invalid_input', { field: 'postedOn', reason: 'after_today', today });
    // Owner's answer 2 after the D254 landing: the earliest day is the original letter's (the run date). A letter
    // re-dated by a re-freeze (`dunning.letter_date = today`) posted between the two is the `letter_refrozen` case below.
    if (postedOn < run.run_date) return err('invalid_input', { field: 'postedOn', reason: 'before_letter_date', letterDate: run.run_date });
    // Owner answer C: the send's own check, as of the day the letter left. A changed letter needs a reason.
    // Critic r3: the fee reversal too is judged as of the posting day, by the date of its Storno.
    const changes = dunningRunChangesSinceIssue(ctx, run, postedOn, { feeReversalAsOf: true });
    const changedItems: { documentId: string; reason: PostingChange }[] = group
      .filter((i) => changes.has(i.document_id))
      .map((i) => ({ documentId: i.document_id, reason: changes.get(i.document_id) as DunningItemChange }));
    // D344 (US-A16.22): the customer had more time before the day named, so this letter must not go out; no reason lets it.
    // One whose email outcome is unknown may have left before the agreement: that stays a change with a reason.
    const agreedBefore = agreedBeforePosting(ctx, group, postedOn);
    const wire = onTheWire(group);
    if (!wire && changedItems.some((c) => c.reason === 'more_time' && agreedBefore.has(c.documentId))) {
      return err('letter_held_for_more_time', { runId, debtorId, postedOn, changedItems, takeBackWith: 'send_dunning_run' });
    }
    // Posted on the day of the agreement or earlier it left rightly. The agreement is in the book now, so recording it
    // afterwards needs a reason.
    const named = new Set(changedItems.map((c) => c.documentId));
    const agreed = dueExtensions(ctx);
    for (const i of group) {
      if (!named.has(i.document_id) && agreedLaterThan(agreed, i.document_id, i.due_date)) changedItems.push({ documentId: i.document_id, reason: 'more_time' });
    }
    // Owner's answer 2 after the D254 landing: posted before the re-freeze, the paper carried the fee the record no
    // longer shows. Named per item, beside any other cause of the same invoice.
    const refrozen = refrozenDays(ctx, run.id, group);
    for (const i of group) {
      const day = refrozen.get(i.id);
      if (day !== undefined && postedOn < day) changedItems.push({ documentId: i.document_id, reason: 'letter_refrozen' });
    }
    if (changedItems.length > 0 && reason === null) {
      return err('changed_since_issue', { runId, debtorId, postedOn, changedItems, needs: 'reason' });
    }
    return { letterDate, group, changedItems };
  };

  const first = check();
  if ('ok' in first) return first;

  try {
    return ctx.store.rememberIdempotent(ctx.workspaceId, key, MARK_DUNNING_LETTER_POSTED, () => {
      // THE AUTHORITY: the same checks under the write lock. A send or a posting that committed meanwhile refuses.
      const current = check();
      if ('ok' in current) throw new PostingRefused(current);
      const now = ctx.clock.now();
      const insert = ctx.store.db.prepare(
        `INSERT INTO dunning_posting
           (id, workspace_id, run_id, item_id, posted_on, recorded_by, recorded_at, email_in_flight, changed_items, reason)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      // Critic r2 MAJOR: the email of this letter is on the wire (its outcome unknown). The stamp below clears the
      // marker, so the posting keeps the fact for the forecast (A40).
      const emailInFlight = current.group.some((i) => i.sent_at === null && i.send_error === 'dispatching') ? 1 : 0;
      const changedJson = current.changedItems.length > 0 ? JSON.stringify(current.changedItems) : null;
      const causes = [...new Set(current.changedItems.map((c) => c.reason))].join(',');
      const stamp = ctx.store.db.prepare(
        'UPDATE dunning_item SET sent_at = ?, send_error = NULL WHERE workspace_id = ? AND id = ? AND sent_at IS NULL',
      );
      for (const item of current.group) {
        insert.run(ctx.ids.next('dpost'), ctx.workspaceId, runId, item.id, postedOn, ctx.actor, now, emailInFlight, changedJson, reason);
        // Never a sent letter rewritten: the guard re-states it on the row itself.
        if (stamp.run(now, ctx.workspaceId, item.id).changes !== 1) {
          throw new PostingRefused(err('already_sent', { runId, debtorId }));
        }
        ctx.audit.record({ entityKind: 'dunning_item', entityId: item.id, action: DUNNING_POSTED_ACTION, actor: ctx.actor, at: now });
        if (current.changedItems.length > 0 && reason !== null) {
          // Owner answer C: the override is on the hash-chained trail, with what changed and the person's words.
          ctx.audit.record({
            entityKind: 'dunning_item',
            entityId: item.id,
            action: `${DUNNING_POSTED_DESPITE_CHANGES_ACTION}: ${causes}: ${reason.slice(0, AUDIT_REASON_MAX)}`,
            actor: ctx.actor,
            at: now,
          });
        }
      }
      // The run is sent once every letter has left, by email or by post (the `send_dunning_run` rule).
      const remaining = ctx.store.db
        .prepare('SELECT COUNT(*) AS n FROM dunning_item WHERE workspace_id = ? AND run_id = ? AND sent_at IS NULL AND taken_back_on IS NULL')
        .get(ctx.workspaceId, runId) as { n: number };
      if (remaining.n === 0) {
        ctx.store.db
          .prepare(`UPDATE dunning_run SET status = 'sent', sent_at = ? WHERE workspace_id = ? AND id = ? AND status = 'issued'`)
          .run(now, ctx.workspaceId, runId);
      }
      const run = readRun(ctx, runId);
      return ok({
        runId,
        debtorId,
        postedOn,
        letterDate: current.letterDate,
        itemIds: current.group.map((i) => i.id),
        runStatus: run?.status ?? 'issued',
        // Owner answer C: what the person recorded the letter despite (empty when nothing had changed), and why.
        changedItems: current.changedItems,
        reason,
      });
    });
  } catch (e) {
    if (e instanceof PostingRefused) return e.result;
    throw e;
  }
}
