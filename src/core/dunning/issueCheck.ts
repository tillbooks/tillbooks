/**
 * Which lines of a run still go out: the one check the issue makes before a letter exists. The proposal reads the parts of
 * it; the review's credit marks and an agent's pin (US-A15.20) ask it whole, so what they show is what the issue would do.
 */

import type { WorkspaceContext } from '../context.js';
import type { OpenItem } from '../debtors/index.js';
import { splitHeldBack } from './heldBack.js';
import { earlierLetterHeld, heldLetterOf, LETTER_STANDS } from './heldLetter.js';
import { moreTimeVerdict } from './moreTime.js';
import { dayInZone, workZone } from '../time/day.js';
import { dunningLevelsOf } from './config.js';
import type { DunningLevelConfig } from './config.js';
import { daysBetween } from './interest.js';
import { chosenLevels } from './runEditLog.js';

/**
 * The highest ISSUED level per document: THE escalation state, and it is deliberately NOT as-of.
 *
 * Critic C2: the first build bounded this query by the proposal's `asOf`, so a backdated proposal
 * read the state as it stood weeks ago and re-proposed a level that had already been issued,
 * including a fourth letter on a terminal invoice. The state machine is MONOTONIC: what has been
 * issued has been issued, whatever date the caller is asking the OVERDUE question about. `asOf`
 * governs the money facts (D64); it never governs the escalation state.
 */
export function issuedLevels(ctx: WorkspaceContext): Map<string, number> {
  const rows = ctx.store.db
    .prepare(
      `SELECT i.document_id AS documentId, MAX(i.level) AS level
         FROM dunning_item i
         JOIN dunning_run r ON r.id = i.run_id AND r.workspace_id = i.workspace_id
        WHERE i.workspace_id = ? AND r.status IN ('issued', 'sent') AND ${LETTER_STANDS}
        GROUP BY i.document_id`,
    )
    .all(ctx.workspaceId) as { documentId: string; level: number }[];
  return new Map(rows.map((r) => [r.documentId, r.level]));
}

/**
 * The ISSUE DATE of each document's HIGHEST issued level: the anchor the K-60 minimum-interval gate
 * measures from. `issued_at` is stamped once, at issue (`ctx.clock.now()`), on the run that carries
 * the level, so its day (cut in the book's `time.zone`) is the day the PREVIOUS letter actually went out. Same §H-TENANT scope and
 * same `('issued', 'sent')` status set as `issuedLevels`, so the two maps always agree on which
 * level is current; this one adds when it was reached. A run in that status set always has a
 * non-null `issued_at` (issue writes both together), but a null is carried through honestly rather
 * than defaulted, so the gate can fail SAFE on it.
 */
export function highestIssuedLevelDate(ctx: WorkspaceContext): Map<string, string | null> {
  const rows = ctx.store.db
    .prepare(
      `SELECT i.document_id AS documentId, i.level AS level, r.issued_at AS issuedAt
         FROM dunning_item i
         JOIN dunning_run r ON r.id = i.run_id AND r.workspace_id = i.workspace_id
        WHERE i.workspace_id = ? AND r.status IN ('issued', 'sent') AND ${LETTER_STANDS}`,
    )
    .all(ctx.workspaceId) as { documentId: string; level: number; issuedAt: string | null }[];
  const best = new Map<string, { level: number; issuedAt: string | null }>();
  for (const row of rows) {
    const cur = best.get(row.documentId);
    if (cur === undefined || row.level > cur.level) {
      best.set(row.documentId, { level: row.level, issuedAt: row.issuedAt });
    }
  }
  // The owner's answer after the D254 landing (08.12.2026): the day the previous letter was issued is cut in the
  // book's own `time.zone` (D172), the zone `asOf` is cut in, so the interval counts local days on both ends.
  const zone = workZone(ctx);
  const out = new Map<string, string | null>();
  for (const [documentId, v] of best) {
    out.set(documentId, v.issuedAt === null ? null : dayInZone(zone, v.issuedAt));
  }
  return out;
}

/**
 * The K-60 minimum-interval gate: may an item ADVANCE to `next` yet?
 *
 * Level 1 has no previous issued level, so it is gated by its absolute `daysOverdue` threshold alone
 * and this returns true. For level 2 or 3, at least `minIntervalDays[next]` calendar days must have
 * passed since the PREVIOUS level's letter was issued.
 *
 * FAIL SAFE: a `next >= 2` with no recorded previous-level issue date cannot happen under the
 * monotonic invariant (a level-2 candidate means level 1 was issued, and issue always stamps
 * `issued_at`), but if it ever did, the gate REFUSES to advance rather than guess the spacing: never
 * escalate on a date the record cannot vouch for.
 */
export function intervalSatisfied(
  next: 1 | 2 | 3,
  prevLevelIssueDate: string | null | undefined,
  asOf: string,
  levels: readonly DunningLevelConfig[],
): boolean {
  if (next <= 1) return true;
  if (prevLevelIssueDate === null || prevLevelIssueDate === undefined) return false;
  return daysBetween(prevLevelIssueDate, asOf) >= levels[next - 1]!.minIntervalDays;
}

/**
 * The invoice's OWN open amount on an A16 row: what the row carries minus the booked Mahngebühren
 * riding it, and minus its linked credit notes' open offsets (D68: a 90%-credited invoice is
 * dunned for its NET, never the gross the row model keeps for the ledger tie). The letter machine
 * escalates on THIS figure and only this one.
 */
export function principalOf(item: OpenItem): number {
  return item.openMinor - item.dunningFeeMinor - item.creditedOpenMinor;
}

/**
 * The overdue DOCUMENT items a run can chase: A16's rows, narrowed to what a letter can name.
 *
 * THE PRINCIPAL FILTER IS CRITICS C3 AND C4 IN ONE PREDICATE. A16 folds booked Mahngebühren into
 * `openMinor` (that is what keeps the 1100 reconciliation true), so a FULLY PAID invoice whose fee
 * is still open, and a CANCELLED invoice whose fee survives as an orphan row, both look "open" to a
 * naive read. Neither is dunnable: a letter that names an invoice asserts THAT INVOICE is unpaid,
 * and mailing that assertion about a paid or cancelled invoice, under its own number and QRR
 * reference, is the worst sentence this product can produce. A residual fee balance is chased by no
 * letter: it stays visible on the OP-Liste as `dunningFeeMinor`, and its honest remedies are
 * `dunning_fee_reverse` on the run (a mistaken or waived fee, D169) or ordinary collection outside the
 * escalation machine. The spec §4 records this presentation decision.
 */
export function chaseableItems(items: readonly OpenItem[]): OpenItem[] {
  // A parked Guthaben is not chased (it is the customer's money), and a document with no customer
  // has no one to address a letter to: both are absences from the run, not errors.
  return items.filter(
    (i) =>
      i.kind === 'document' &&
      i.overdue &&
      principalOf(i) > 0 &&
      i.documentId !== null &&
      i.customerId !== null,
  );
}

/** The level an overdue invoice is reminded with on `asOf`, or null: not late enough, too soon after the last, or done. */
export function dueLevel(
  item: Pick<OpenItem, 'documentId' | 'daysOverdue'>,
  issued: ReadonlyMap<string, number>,
  issueDates: ReadonlyMap<string, string | null>,
  asOf: string,
  levels: readonly DunningLevelConfig[],
): 1 | 2 | 3 | null {
  const at = issued.get(item.documentId as string) ?? 0;
  if (at >= 3) return null; // terminal: the next step is Betreibung, not a fourth letter
  const next = (at + 1) as 1 | 2 | 3;
  if (item.daysOverdue < minDaysLate(levels, at, next)) return null;
  // K-60: the absolute threshold is met, but a step INTO level 2 or 3 also waits out the minimum
  // spacing since the previous letter issued. An invoice already past every threshold no longer
  // races up the ladder in consecutive daily runs; it advances one letter per interval.
  return intervalSatisfied(next, issueDates.get(item.documentId as string), asOf, levels) ? next : null;
}

/**
 * How many days late an invoice must be for a reminder of `level`: the level's own days. A level a person chose by
 * skipping one (D344, US-A15.33) asks what the reminder it replaces asks for, the next one after `issuedLevel`.
 * The proposal, the issue and putting an invoice back all ask here.
 */
export function minDaysLate(levels: readonly DunningLevelConfig[], issuedLevel: number, level: number): number {
  return levels[Math.min(level, issuedLevel + 1) - 1]!.daysOverdue;
}

/**
 * Why a proposed line does not go out: its level went out already, the interval is not over, or it is no longer owed;
 * D344: the customer has more time and is not late enough on the agreed day, only a held back part is open, the letter
 * of the level before is held and never left, or it was taken back since the proposal and nobody chose this level.
 */
export type IssueDrop = 'stale' | 'too_soon' | 'settled' | 'more_time' | 'held_back' | 'letter_waits' | 'letter_taken_back';

/** What the check reads of a proposed line. */
export type CheckedLine = { document_id: string; level: number; due_date: string | null; days_overdue: number };

/**
 * The issue's check for one proposed line, against the book as of `today`: the live A16 row with the due day the letter
 * names, or why it drops. `letterDay` is the run's own date, which the letter carries.
 */
export function issueCheck(
  ctx: WorkspaceContext,
  items: readonly OpenItem[],
  today: string,
  letterDay: string,
  runId: string,
): (item: CheckedLine) => { row: OpenItem; dueDate: string | null; daysOverdue: number } | { drop: IssueDrop } {
  // D344 (US-A16.23): under `dunning.held_back = leave_out`, what is open on nothing but a held back part leaves the run.
  const { chased, leftOut } = splitHeldBack(ctx, chaseableItems(items));
  const rows = new Map(chased.map((i) => [i.documentId as string, i]));
  const heldBack = new Set(leftOut.map((l) => l.item.documentId));
  // D344 (US-A16.22): the invoices still open, late or not: the due day may have moved since the proposal.
  const stillOpen = new Map(
    items.filter((i) => i.kind === 'document' && i.documentId !== null && principalOf(i) > 0).map((i) => [i.documentId as string, i]),
  );
  const issued = issuedLevels(ctx);
  const issueDates = highestIssuedLevelDate(ctx);
  const levels = dunningLevelsOf(ctx);
  const held = heldLetterOf(ctx, items);
  const chosen = chosenLevels(ctx, runId);
  return (item) => {
    // THE INVOICE-LEVEL INVARIANT: this level (or a higher one) has already been issued for this
    // document by another run, so issuing it again would be the duplicate letter and the duplicate
    // Mahngebühr the invariant exists to forbid.
    const issuedLevel = issued.get(item.document_id) ?? 0;
    if (issuedLevel >= item.level) return { drop: 'stale' };
    // K-60, defense in depth: propose already applied the minimum-interval gate, but re-evaluate it
    // at the last write in case the policy TIGHTENED between propose and issue (a wider spacing was
    // configured while the draft sat). At issue the document's highest issued level is this item's
    // previous level, so its issue date is the anchor. Level 1 is never interval-gated.
    // D344 (US-A16.22): the proposal is never more than one level up, so a wider step means that the letter before it was
    // taken back since. Only a level a person chose on this run goes out over a gap: that is on the record, never inferred.
    if (item.level > issuedLevel + 1 && chosen.get(item.document_id) !== item.level) return { drop: 'letter_taken_back' };
    // D344 (US-A15.33): a person who let the first letter begin at a higher level has no letter before it to space from.
    const firstSkipped = issuedLevel === 0 && item.level > 1;
    if (!firstSkipped && !intervalSatisfied(item.level as 1 | 2 | 3, issueDates.get(item.document_id), today, levels)) return { drop: 'too_soon' };
    const moved = moreTimeVerdict(item, stillOpen.get(item.document_id), letterDay, minDaysLate(levels, issuedLevel, item.level));
    if (moved?.drop === true) return { drop: 'more_time' };
    const row = rows.get(item.document_id);
    if (row === undefined) return { drop: heldBack.has(item.document_id) ? 'held_back' : 'settled' };
    if (earlierLetterHeld(held, issued, item.document_id) !== null) return { drop: 'letter_waits' };
    return { row, dueDate: moved === null ? item.due_date : moved.dueDate, daysOverdue: moved === null ? item.days_overdue : moved.daysOverdue };
  };
}
