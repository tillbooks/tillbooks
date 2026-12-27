/**
 * D344 part 2 (US-A16.22): taking back the letters of a run that wait because their customer was given more time
 * (`./heldLetter.ts`). Called by `send_dunning_run` before it mails anything.
 *
 * NOTHING POSTED IS CHANGED. The run's fee is one entry over every letter (D69), and the one way to take a fee out is
 * the reversing entry of `dunning_fee_reverse`, against that whole entry. So a letter that carries a booked fee is taken
 * back only when every fee of the run stands on letters taken back now. A letter that shares the entry stays held with
 * `fee_shared`: nothing is posted, nothing is taken back, and the answer says so. A letter without a fee goes back freely.
 */

import type { WorkspaceContext } from '../context.js';
import type { Result } from '../result.js';
import { dayInZone, workZone } from '../time/day.js';
import { feePaymentsOf, feeReversalOf } from './feeChain.js';
import type { DunningItemChange, ItemRow, RunRow } from './reads.js';
import { onTheWire } from './heldLetter.js';

/** The audit action on every line of a letter taken back. */
export const DUNNING_LETTER_TAKEN_BACK_ACTION = 'letter_taken_back_more_time';

export interface LetterTakenBack {
  debtorId: string;
  documentIds: string[];
  /** The entry that took the letter's fee out, or null when it carried none. */
  feeReversalEntryId: string | null;
}

export interface LetterStillHeld {
  debtorId: string;
  documentIds: string[];
  /**
   * Why it could not be taken back: its fee is booked with the fee of other letters (`fee_shared`), a fee of the run is
   * paid (`fee_settled`), the reversal was refused, or the agreement came while this very send was running (`agreed_while_sending`: the next send does it).
   */
  reason: string;
}

export interface TakeBackResult {
  takenBack: LetterTakenBack[];
  stillHeld: LetterStillHeld[];
}

/** The letters of the run held for more time, by customer: unsent, not on the wire, not taken back yet. */
export function lettersHeldForMoreTime(
  letters: ReadonlyMap<string, readonly ItemRow[]>,
  changes: ReadonlyMap<string, DunningItemChange>,
): Map<string, readonly ItemRow[]> {
  return new Map(
    [...letters].filter(
      ([, lines]) =>
        lines.every((i) => i.sent_at === null && i.taken_back_on === null) && !onTheWire(lines) && lines.some((i) => changes.get(i.document_id) === 'more_time'),
    ),
  );
}

/** Runs inside the caller's transaction, over lines read inside it. */
export function takeBackLetters(
  ctx: WorkspaceContext,
  run: RunRow,
  items: readonly ItemRow[],
  held: ReadonlyMap<string, readonly ItemRow[]>,
  /** The reversal of the run's whole fee, the one `dunning_fee_reverse` books (`./run.ts`). */
  reverseFee: () => Result,
): TakeBackResult {
  const out: TakeBackResult = { takenBack: [], stillHeld: [] };
  const booked = (i: ItemRow): boolean => i.fee_booked === 1 && i.fee_minor > 0;
  const feeStands = run.fee_entry_id !== null && feeReversalOf(ctx, run) === null;
  const withFee = feeStands ? [...held].filter(([, lines]) => lines.some(booked)).map(([debtorId]) => debtorId) : [];
  let why: string | null = null;
  let reversalId: string | null = null;
  if (withFee.length > 0) {
    if (items.some((i) => booked(i) && !held.has(i.debtor_id))) why = feePaymentsOf(ctx, run.id).length > 0 ? 'fee_settled' : 'fee_shared';
    else {
      const reversed = reverseFee();
      if (reversed.ok) reversalId = String(reversed.reversalEntryId);
      else why = String(reversed.error);
    }
  }
  const now = ctx.clock.now();
  const mark = ctx.store.db.prepare(
    'UPDATE dunning_item SET taken_back_on = ? WHERE workspace_id = ? AND id = ? AND sent_at IS NULL AND taken_back_on IS NULL',
  );
  for (const [debtorId, lines] of held) {
    const documentIds = lines.map((i) => i.document_id);
    const carriesFee = withFee.includes(debtorId);
    if (carriesFee && why !== null) {
      out.stillHeld.push({ debtorId, documentIds, reason: why });
      continue;
    }
    for (const i of lines) {
      if (mark.run(dayInZone(workZone(ctx), now), ctx.workspaceId, i.id).changes === 0) continue;
      ctx.audit.record({ entityKind: 'dunning_item', entityId: i.id, action: DUNNING_LETTER_TAKEN_BACK_ACTION, actor: ctx.actor, at: now });
    }
    out.takenBack.push({ debtorId, documentIds, feeReversalEntryId: carriesFee ? reversalId : null });
  }
  // A fee a locked period kept off the books (C8) is not booked later for a letter that no longer exists.
  if (out.takenBack.length > 0 && run.fee_skipped_reason !== null) {
    ctx.store.db
      .prepare(
        `UPDATE dunning_run SET fee_skipped_reason = NULL
          WHERE workspace_id = ? AND id = ?
            AND NOT EXISTS (SELECT 1 FROM dunning_item i WHERE i.workspace_id = dunning_run.workspace_id AND i.run_id = dunning_run.id
                               AND i.fee_minor > 0 AND i.fee_booked = 0 AND i.taken_back_on IS NULL)`,
      )
      .run(ctx.workspaceId, run.id);
  }
  return out;
}
