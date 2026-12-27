/**
 * D344 part 2 (US-A16.22): a reminder letter that was issued, has not left and may not leave.
 *  - The customer was given more time on an invoice it names: `send_dunning_run` takes it back (`./takeBack.ts`).
 *  - Under `dunning.held_back = leave_out`, nothing but an amount held back is open on an invoice it names (US-A16.23).
 * The customer never got it, so its invoices are not reminded at the next level while it is held.
 *
 * `dunning_item.taken_back_on` (the book's day) marks every line of a letter taken back. The run keeps the letter as a
 * record; for the level, the spacing and the interest it never existed, so every reader of those asks `LETTER_STANDS`.
 */

import type { WorkspaceContext } from '../context.js';
import type { OpenItem } from '../debtors/index.js';
import { agreedLaterThan, dueExtensions } from '../debtors/dueDay.js';
import { dayInZone, workZone } from '../time/day.js';
import { feePaymentsOf, feeReversalOf } from './feeChain.js';
import { leavesHeldBackOut, splitHeldBack } from './heldBack.js';

/** The letter of a `dunning_item i` was not taken back: the condition of every reader of the escalation state. */
export const LETTER_STANDS = 'i.taken_back_on IS NULL';

/** Its outcome is unknown: it counts as sent, and is neither mailed again nor taken back. */
export const onTheWire = (lines: readonly { readonly sent_at: string | null; readonly send_error: string | null }[]): boolean =>
  lines.some((i) => i.sent_at === null && i.send_error === 'dispatching');

interface Line {
  run_id: string;
  debtor_id: string;
  document_id: string;
  due_date: string | null;
  sent_at: string | null;
  send_error: string | null;
  level: number;
  fee_minor: number;
  fee_booked: number;
  fee_entry_id: string | null;
  run_date: string;
}

/**
 * What decides whether a letter is held, as one short mark: it changes with every agreement, every amount held back (both
 * append-only) and the setting. The send compares it right before each letter and reads the letters again when it moved.
 */
export function holdMark(ctx: WorkspaceContext): string {
  const rows = (table: string): number => (ctx.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?`).get(ctx.workspaceId) as { n: number }).n;
  return [rows('invoice_due_extension'), rows('invoice_held_back'), leavesHeldBackOut(ctx)].join();
}

/** An issued letter that is not allowed to leave, seen from one invoice on it. */
export interface HeldLetter {
  runId: string;
  /** The date that run carries, which is how a person knows it. */
  runDate: string;
  debtorId: string;
  /** The level this letter gives the invoice, which never reached the customer. */
  level: number;
  /** More time was given (the next send takes the letter back), or only an amount held back is open (`dunning.held_back`). */
  waitsFor: 'more_time' | 'held_back';
  /** Its fee is one booking with the fees of letters that are not held: it goes back only once the run's fees are reversed. */
  feeShared: boolean;
  /** A fee of that run is paid: the fee entry cannot be reversed, so the letter cannot be taken back. */
  feePaid: boolean;
  /** What a person does about it, in words. */
  wayOut: string;
}

/** What stands between a letter held for more time and the send that takes it back. */
interface FeeInTheWay {
  readonly feeShared: boolean;
  readonly feePaid: boolean;
  /** The fee stands and today lies in a locked period, so no reversal can be booked today. */
  readonly locked: boolean;
}

const POSTED_ALREADY = 'with mark_dunning_letter_posted, naming the day and a reason';

/** The way out of a held letter, in words. The same sentence in every answer that names one, and only steps that work. */
export function wayOutOf(waitsFor: HeldLetter['waitsFor'], fee: FeeInTheWay): string {
  if (waitsFor === 'held_back') {
    return `The letter can go out again when the amount held back is ended and settled (settle_held_back). If it went by post already, a person records that ${POSTED_ALREADY}.`;
  }
  if (fee.feePaid) {
    return `A reminder fee of that run is paid, so the letter cannot be taken back. If it went by post before the agreement, a person records that ${POSTED_ALREADY}. Otherwise withdraw the agreement (extend_invoice_due_date with takeBack): the letter can go out again.`;
  }
  const first = fee.locked ? 'Today lies in a locked period, so the fee cannot be reversed: open the period first (unlock_period). ' : '';
  const back = fee.feeShared
    ? 'The fees of that run are one booking. Reverse them with dunning_fee_reverse, then send the run again with send_dunning_run: the send takes the letter back.'
    : 'Send that run with send_dunning_run: the send takes the letter back, with its fee.';
  return `${first}${back} If it went by post before the agreement, a person records that instead ${POSTED_ALREADY}.`;
}

/** The invoices named on a letter that is held, by invoice. `open` are the open items as of now. §H-TENANT. */
export function heldLetterOf(ctx: WorkspaceContext, open: readonly OpenItem[]): Map<string, HeldLetter> {
  const out = new Map<string, HeldLetter>();
  const agreed = dueExtensions(ctx);
  if (agreed.size === 0 && !leavesHeldBackOut(ctx)) return out;
  const owed = open.filter((i) => i.kind === 'document' && i.documentId !== null && i.openMinor - i.dunningFeeMinor - i.creditedOpenMinor > 0);
  const owedIds = new Set(owed.map((i) => i.documentId));
  const nothingElse = new Set(splitHeldBack(ctx, owed).leftOut.map((l) => l.item.documentId));
  const lines = ctx.store.db
    .prepare(
      `SELECT i.run_id, i.debtor_id, i.document_id, i.due_date, i.sent_at, i.send_error, i.level, i.fee_minor, i.fee_booked, r.fee_entry_id, r.run_date
         FROM dunning_item i
         JOIN dunning_run r ON r.id = i.run_id AND r.workspace_id = i.workspace_id
        WHERE i.workspace_id = ? AND r.status = 'issued' AND i.sent_at IS NULL AND ${LETTER_STANDS}
        ORDER BY r.run_date, i.id`,
    )
    .all(ctx.workspaceId) as Line[];
  const letters = new Map<string, Line[]>();
  for (const line of lines) {
    const key = JSON.stringify([line.run_id, line.debtor_id]);
    letters.set(key, [...(letters.get(key) ?? []), line]);
  }
  const held: { letter: Line[]; waitsFor: HeldLetter['waitsFor'] }[] = [];
  for (const letter of letters.values()) {
    if (onTheWire(letter)) continue;
    if (letter.some((i) => owedIds.has(i.document_id) && agreedLaterThan(agreed, i.document_id, i.due_date))) held.push({ letter, waitsFor: 'more_time' });
    else if (letter.some((i) => nothingElse.has(i.document_id))) held.push({ letter, waitsFor: 'held_back' });
  }
  const booked = (i: Pick<Line, 'fee_booked' | 'fee_minor'>): boolean => i.fee_booked === 1 && i.fee_minor > 0;
  const goesBack = new Set(held.filter((h) => h.waitsFor === 'more_time').map((h) => JSON.stringify([h.letter[0]!.run_id, h.letter[0]!.debtor_id])));
  const withFee = ctx.store.db.prepare('SELECT DISTINCT debtor_id AS id FROM dunning_item WHERE workspace_id = ? AND run_id = ? AND fee_booked = 1 AND fee_minor > 0');
  for (const { letter, waitsFor } of held) {
    const run = letter[0]!;
    // The fee has to be reversed before the letter can go back, unless it carries none or none stands any more.
    const feeStands = waitsFor === 'more_time' && letter.some(booked) && feeReversalOf(ctx, run) === null;
    const fee: FeeInTheWay = {
      feeShared:
        feeStands && (withFee.all(ctx.workspaceId, run.run_id) as { id: string }[]).some((d) => !goesBack.has(JSON.stringify([run.run_id, d.id]))),
      feePaid: feeStands && feePaymentsOf(ctx, run.run_id).length > 0,
      locked: feeStands && !ctx.periods.assertOpen(dayInZone(workZone(ctx), ctx.clock.now())).ok,
    };
    // A letter goes or stays whole.
    for (const i of letter) {
      out.set(i.document_id, { runId: i.run_id, runDate: i.run_date, debtorId: i.debtor_id, level: i.level, waitsFor, feeShared: fee.feeShared, feePaid: fee.feePaid, wayOut: wayOutOf(waitsFor, fee) });
    }
  }
  return out;
}

/**
 * The held letter that keeps an invoice from its next level, or null: the letter that gave the invoice the level it
 * stands on never left. A letter nobody sent and nothing holds is no reason, and neither is one a later letter overtook.
 */
export function earlierLetterHeld(held: ReadonlyMap<string, HeldLetter>, issued: ReadonlyMap<string, number>, documentId: string): HeldLetter | null {
  const letter = held.get(documentId);
  return letter !== undefined && letter.level >= (issued.get(documentId) ?? 0) ? letter : null;
}
