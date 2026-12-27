/**
 * D233 (US-A15.9): WHERE A REMINDER'S VERZUGSZINS NOTE STARTS, AND THE DATE A LETTER PRINTS. One source of truth.
 *
 * A leaf module: it imports the workspace context type and the dunning config readers only, never the run engine,
 * the read model or the renderer. Two callers read it and must never disagree:
 *  - the run engine (`./run.ts`): `propose_dunning_run` and `issue_dunning_run` compute and freeze each item's note;
 *  - the content pin of an agent proposal (`../agent/vorschlagPin.ts`, D252 after D251): an `issue_dunning_run`
 *    Vorschlag digests where each note will start, so a first reminder sent or re-dated after the proposal makes the
 *    approval ask again. Before the D252 critic F5 the pin held a copy of these functions, held equal by a test only.
 *
 * `letterDateOf` lives here for the same reason: the note counts from the first reminder's letter date, and the read
 * model (`./reads.ts`) and the renderer (`./pdf.ts`) re-export and read the same function.
 */

import type { WorkspaceContext } from '../context.js';
import { dunningInterestFromOf, dunningInterestFirstReminderOf, DEFAULT_DEADLINE_DAYS } from './config.js';
import type { DunningLevelConfig, DunningInterestFrom, DunningInterestFirstReminder } from './config.js';
// D254 critic r2 minor 5: the day an email left is cut in the book's own `time.zone` (a leaf: it reads the setting only).
import { dayInZone, workZone } from '../time/day.js';
import { verbFeeMirrorDay } from './feeChain.js';
import { dueExtensions } from '../debtors/dueDay.js';
import type { DueExtension, InterestAfterExtension } from '../debtors/dueDay.js';
import { getSetting } from '../settings/settings.js';
import { LETTER_STANDS } from './heldLetter.js';

/**
 * D174 (owner Q9): the audit action of an item's re-freeze without the reversed fee under `dunning.letter_date =
 * today`. The letter is then dated the day of this audit row; the row fixes the choice, so changing the setting later
 * re-dates nothing.
 */
export const REFREEZE_WITHOUT_FEE_REDATED_ACTION = 'refreeze_without_fee_redated';

/** `YYYY-MM-DD` plus whole days (UTC calendar arithmetic, no time-of-day). */
export function addDaysIso(iso: string, days: number): string {
  const t = Date.parse(`${iso.slice(0, 10)}T00:00:00.000Z`) + days * 86400000;
  return new Date(t).toISOString().slice(0, 10);
}

/** Whole calendar days from an earlier ISO date to a later one (both `YYYY-MM-DD`, UTC midnight). */
export function daysBetween(fromDate: string, toDate: string): number {
  const from = Date.parse(`${fromDate.slice(0, 10)}T00:00:00.000Z`);
  const to = Date.parse(`${toDate.slice(0, 10)}T00:00:00.000Z`);
  return Math.floor((to - from) / 86400000);
}

/** Round half away from zero in exact integer arithmetic (P2), the shared engine idiom. */
function roundHalfAwayFromZero(numer: number, denom: number): number {
  const sign = numer < 0 ? -1 : 1;
  const a = Math.abs(numer);
  return sign * Math.floor((a + Math.trunc(denom / 2)) / denom);
}

/**
 * The Verzugszins NOTE for one item: principal x rate x actualDays/365, rounded once (P2).
 *
 * ACT/365, and the first build's comment claiming 30/360 while dividing an ACTUAL day count by 360
 * was critic nit N1: ACT/360 overstates by ~1.39% on a figure printed under "Art. 104 OR". Swiss
 * Verzugszins practice (the calculators a Betreibungsamt or a court actually accepts) charges the
 * per-annum rate on actual elapsed days over a 365-day year, so that is the convention, stated
 * truthfully. The BASE is the PRINCIPAL in Verzug, never a Mahngebühr (critic C5): Art. 104 OR
 * gives default interest on the debt, and a contractual reminder charge is not the debt. The figure
 * is informational (this suite never books it) and is frozen on the item at issue so the letter a
 * debtor holds is the letter the record shows.
 */
export function interestNoteMinor(principalMinor: number, interestBp: number, daysOverdue: number): number {
  return roundHalfAwayFromZero(principalMinor * interestBp * daysOverdue, 10000 * 365);
}

/**
 * The date a debtor's letter in this run carries: the run date, or (D174 Q9) the day it was re-issued
 * when that re-freeze was recorded under `dunning.letter_date = today`. §H-TENANT on both sides of the
 * join.
 *
 * Which day (D254, the owner's answer after the landing and the coordinator's call on critic r1, 08.12.2026):
 * - re-frozen by `dunning_fee_reverse` (the run's `fee_reverse` audit row; the re-freeze ran in the same transaction
 *   as the mirror): the DATE OF THAT MIRROR ENTRY. It is immutable, so a letter re-dated before this change keeps the
 *   day it was printed with and the "zahlbar bis" counted from it (the mirror was then dated on the UTC day, as was the
 *   audit row), and a new one carries the book's local day, the day the mirror now posts on;
 * - re-frozen lazily by a send, after a legacy raw Storno (no mirror of its own): the audit row's instant cut in the
 *   book's `time.zone` (D172).
 * The two never mix on one run: the verb reverses only a fee that stands and the raw path is refused since D169, so a
 * run whose fee the verb reversed never had a lazy re-freeze, and the send skips the lazy one once the verb ran. The
 * verb's mirror is found by its own idempotency identity, so a later link of the chain cannot be taken for it.
 */
export function letterDateOf(ctx: WorkspaceContext, run: { readonly id: string; readonly run_date: string }, debtorId: string): string {
  const row = ctx.store.db
    .prepare(
      `SELECT MAX(a.at) AS at FROM audit_log a
         JOIN dunning_item i ON i.id = a.entity_id AND i.workspace_id = a.workspace_id
        WHERE a.workspace_id = ? AND a.entity_kind = 'dunning_item' AND a.action = ?
          AND i.run_id = ? AND i.debtor_id = ?`,
    )
    .get(ctx.workspaceId, REFREEZE_WITHOUT_FEE_REDATED_ACTION, run.id, debtorId) as { at: string | null };
  if (row.at === null) return run.run_date;
  return verbFeeMirrorDay(ctx, run.id) ?? dayInZone(workZone(ctx), row.at);
}

/**
 * D233 (US-A15.9): each document's FIRST issued reminder (its level-1 item on an issued or sent run, or the earliest
 * item when a person let the letters begin at a higher level, D344), the
 * anchor `dunning.interest_from` measures from. Like `issuedLevels` this is the escalation record and is not
 * read as-of: what was issued was issued. Section H-TENANT on both sides of the join.
 */
export interface FirstReminder {
  runId: string;
  runDate: string;
  debtorId: string;
  deadlineDays: number | null;
  sentAt: string | null;
  /** D254 item 5: the day a person posted this letter, or null. Its dispatch day, where `sentAt` is when it was recorded. */
  postedOn: string | null;
}

export function firstReminders(ctx: WorkspaceContext, which: DunningInterestFirstReminder): Map<string, FirstReminder> {
  // Minor 4c (`dunning.interest_first_reminder`): under `sent` only a first reminder that went out (default `issued`).
  const sentOnly = which === 'sent' ? 'AND i.sent_at IS NOT NULL' : '';
  const rows = ctx.store.db
    .prepare(
      `SELECT i.document_id AS documentId, i.run_id AS runId, r.run_date AS runDate, i.debtor_id AS debtorId,
              i.deadline_days AS deadlineDays, i.sent_at AS sentAt, p.posted_on AS postedOn
         FROM dunning_item i
         JOIN dunning_run r ON r.id = i.run_id AND r.workspace_id = i.workspace_id
         LEFT JOIN dunning_posting p ON p.item_id = i.id AND p.workspace_id = i.workspace_id
        WHERE i.workspace_id = ? AND r.status IN ('issued', 'sent') AND ${LETTER_STANDS} ${sentOnly}
          -- D344 (US-A15.33): a person may let the first letter begin at a higher level; it is then the first reminder.
          AND (i.level = 1 OR NOT EXISTS (
                 SELECT 1 FROM dunning_item f
                   JOIN dunning_run fr ON fr.id = f.run_id AND fr.workspace_id = f.workspace_id
                  WHERE f.workspace_id = i.workspace_id AND f.document_id = i.document_id AND f.level = 1
                    AND f.taken_back_on IS NULL AND fr.status IN ('issued', 'sent')))
        ORDER BY r.run_date, i.sent_at`,
    )
    .all(ctx.workspaceId) as (FirstReminder & { documentId: string })[];
  const out = new Map<string, FirstReminder>();
  for (const row of rows) {
    if (!out.has(row.documentId)) out.set(row.documentId, row);
  }
  return out;
}

/**
 * D233 (US-A15.9): the Verzugszins start for one item under `dunning.interest_from`, as the LAST day not
 * counted (the anchor), or null when no note runs yet.
 *
 * - `first_reminder_deadline` (default): the deadline the first reminder named, its letter date plus its
 *   frozen window. A first reminder issued before P2 has no frozen window; it reads the level-1 window in
 *   force, so the note never starts earlier than the policy says.
 * - `first_reminder`: the day the first reminder was dispatched (`sent_at`, or the posting day of a letter a person
 *   posted, D254 item 5), else its letter date.
 *
 * Under `dunning.interest_first_reminder` = `sent` (minor 4c; the default is `issued`) the first reminder is a SENT one and
 * its start day is its dispatch, never earlier than its letter date: the deadline then runs from the later
 * of the two, so a letter mailed late never starts interest before the debtor could have it. Under `issued`
 * the letter date stands, as before.
 * - `due_date`: the due date (a book whose terms agree a Verfalltag, Art. 102 Abs. 2 OR).
 *
 * A level-1 item has no earlier reminder, so under the two reminder modes it shows no interest: the letter
 * that puts the debtor in default cannot already charge for the default.
 */
export function interestAnchor(
  ctx: WorkspaceContext,
  mode: DunningInterestFrom,
  which: DunningInterestFirstReminder,
  dueDate: string | null,
  first: FirstReminder | undefined,
  level1DeadlineDays: number,
): string | null {
  if (mode === 'due_date') return dueDate === null ? null : dueDate.slice(0, 10);
  if (first === undefined) return null;
  const firstLetterDate = letterDateOf(ctx, { id: first.runId, run_date: first.runDate }, first.debtorId);
  // D254 item 5: a posted letter was dispatched on its posting day, not on the day the posting was recorded. Critic r2
  // minor 5: an emailed one on the day of its `sent_at` in the book's own `time.zone` (D172), the zone the posting day
  // is read in too, never the UTC day: under the default Europe/Zurich an email sent just after local midnight is the
  // new day's, so its interest starts one day later than the UTC cut gave.
  const sentDay = first.postedOn !== null ? first.postedOn : first.sentAt !== null ? dayInZone(workZone(ctx), first.sentAt) : null;
  if (mode === 'first_reminder') return sentDay ?? firstLetterDate;
  const from = which === 'sent' && sentDay !== null && sentDay > firstLetterDate ? sentDay : firstLetterDate;
  return addDaysIso(from, first.deadlineDays ?? level1DeadlineDays);
}

/** The note for one item: the start day, the days counted (anchor exclusive, letter date inclusive), the figure. */
export function interestFor(
  anchor: string | null,
  letterDate: string,
  principalMinor: number,
  interestBp: number,
): { interestFrom: string | null; interestDays: number | null; interestMinor: number | null } {
  if (anchor === null) return { interestFrom: null, interestDays: null, interestMinor: null };
  const days = daysBetween(anchor, letterDate);
  if (days <= 0) return { interestFrom: null, interestDays: null, interestMinor: null };
  return {
    interestFrom: addDaysIso(anchor, 1),
    interestDays: days,
    // ACT/365 on the PRINCIPAL, never on a fee (C5), rounded once (P2).
    interestMinor: interestNoteMinor(principalMinor, interestBp, days),
  };
}

/** Everything the interest start needs, read once per propose or issue. */
export interface InterestInputs {
  mode: DunningInterestFrom;
  which: DunningInterestFirstReminder;
  first: ReadonlyMap<string, FirstReminder>;
  level1DeadlineDays: number;
  /** D344 (US-A16.22): the invoices whose customer was given more time, and whose day the note counts from then. */
  extensions: ReadonlyMap<string, DueExtension>;
  afterExtension: InterestAfterExtension;
}

export function interestInputs(ctx: WorkspaceContext, levels: readonly DunningLevelConfig[]): InterestInputs {
  const which = dunningInterestFirstReminderOf(ctx);
  return {
    mode: dunningInterestFromOf(ctx),
    which,
    first: firstReminders(ctx, which),
    level1DeadlineDays: levels[0]?.deadlineDays ?? DEFAULT_DEADLINE_DAYS,
    extensions: dueExtensions(ctx),
    afterExtension: getSetting<InterestAfterExtension>(ctx, 'dunning.interest_after_extension'),
  };
}

/** The note an item carries under its level config, at `letterDate`. */
export function noteFor(
  ctx: WorkspaceContext,
  interest: InterestInputs,
  cfg: DunningLevelConfig,
  documentId: string,
  dueDate: string | null,
  letterDate: string,
  principalMinor: number,
): { interestFrom: string | null; interestDays: number | null; interestMinor: number | null } {
  if (!cfg.showInterest) return { interestFrom: null, interestDays: null, interestMinor: null };
  // D344 (US-A16.22): after more time was given, `new_day` counts no day up to the agreed one, wherever the note would
  // start; `original_day` counts as if nothing had been agreed. One agreement may decide it for itself.
  const agreed = interest.extensions.get(documentId);
  const fromNewDay = agreed !== undefined && (agreed.interestDay ?? interest.afterExtension) === 'new_day';
  const due = agreed === undefined ? dueDate : fromNewDay ? agreed.newDay : agreed.originalDay;
  let anchor = interestAnchor(ctx, interest.mode, interest.which, due, interest.first.get(documentId), interest.level1DeadlineDays);
  if (fromNewDay && anchor !== null && anchor < agreed.newDay) anchor = agreed.newDay;
  return interestFor(anchor, letterDate, principalMinor, cfg.interestBp);
}
