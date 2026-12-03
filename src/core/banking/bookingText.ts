/**
 * D216 W8: ONE BOOKING TEXT ON BANK AND PENDENZEN, AS BANK DOES IT.
 *
 * Bank books a line with the text the row shows: "<Gegenpartei>, <Text der Bank>" (the counterparty, else the
 * payer, then the bank's remittance text, else the entry reference), or "Bankbuchung <reference>" when the line
 * names neither (the Studio's `defaultBookingText`, `app/src/surfaces/Bank/rowState.ts`, which this restates for
 * the engine). An agent's Vorschlag on the same line used to post the agent's own drafted text when a person
 * approved it in Pendenzen, so one line read two ways depending on where it was booked.
 *
 * The workspace setting `bank.booking_text` (D172) decides it:
 *  - `bank_style` (the default): approving a bank-line Vorschlag (`approve_drafted_action`, one at a time or in a
 *    batch) posts the Bank-style text. The agent's drafted text stays on the Vorschlag as its proposal (the stored
 *    payload is never rewritten), so the card still shows what the agent suggested.
 *  - `agent`: the drafted text posts, as before (no text drafted: the engine's own default chain).
 * Either way, a text the PERSON edited (`approve_drafted_action { text }`, or a direct `book_bank_line { text }`)
 * always wins. Read fail-closed: any value other than `agent` is the default.
 *
 * The function below is the one place this is decided; `draftedActions.ts` (approve) and the Vorschlag listing
 * (`agent-actions.ts`, `postsText`) both call it. Pure reads, §H-TENANT on every query.
 */

import type { WorkspaceContext } from '../context.js';
import { getSetting } from '../settings/settings.js';
import { readRuleRow, recipeOfRow, restLegIndex } from './bankStandards.js';

/** The values of `bank.booking_text` (the registry entry is the schema). */
export const BANK_BOOKING_TEXT_MODES = ['bank_style', 'agent'] as const;
export type BankBookingTextMode = (typeof BANK_BOOKING_TEXT_MODES)[number];

/** The longest booking text a bank booking takes (`MAX_TEXT` in bankBooking.ts). */
const MAX_TEXT = 500;

/**
 * The verbs whose Vorschlag books a bank line with a text, and the field the text travels in: `book_bank_line`
 * (`text`, on a target that writes one: `accounts` or `rule`) and the A20 wrapper `create_entry_for_txn`
 * (`description`). Every other bank-line verb posts no text of its own.
 */
export const BOOKING_TEXT_FIELD: Readonly<Record<string, 'text' | 'description'>> = {
  book_bank_line: 'text',
  create_entry_for_txn: 'description',
};

export function bookingTextModeOf(ctx: WorkspaceContext): BankBookingTextMode {
  return getSetting<string>(ctx, 'bank.booking_text') === 'agent' ? 'agent' : 'bank_style';
}

/** The Bank-style text of one line, or null when the line is not this workspace's. */
export function bankStyleText(ctx: WorkspaceContext, bankTxnId: string): string | null {
  const row = ctx.store.db
    .prepare(
      `SELECT t.id, t.payer_name, t.entry_ref, d.counterparty_name, d.remittance_text
         FROM bank_txn t LEFT JOIN bank_txn_detail d ON d.bank_txn_id = t.id AND d.workspace_id = t.workspace_id
        WHERE t.workspace_id = ? AND t.id = ?`,
    )
    .get(ctx.workspaceId, bankTxnId) as
    | { id: string; payer_name: string | null; entry_ref: string | null; counterparty_name: string | null; remittance_text: string | null }
    | undefined;
  if (row === undefined) return null;
  const parts = [row.counterparty_name ?? row.payer_name, row.remittance_text ?? row.entry_ref].filter(
    (s): s is string => typeof s === 'string' && s.length > 0,
  );
  return (parts.length > 0 ? parts.join(', ') : `Bankbuchung ${row.entry_ref ?? row.id}`).slice(0, MAX_TEXT);
}

/**
 * The booking text a Buchungsregel carries for this target (D208 point 8): for a `rule` target the rest leg's
 * description of the live rule (this workspace's only), for an `accounts` target the rest leg's (the largest leg
 * in the line's direction, the convention `restLegText` reads). Null when it carries none.
 */
function ruleLegTextOf(ctx: WorkspaceContext, payload: Record<string, unknown>): string | null {
  const target = payload['target'];
  if (target === null || typeof target !== 'object') return null;
  const t = target as Record<string, unknown>;
  if (t['kind'] === 'rule' && typeof t['standardId'] === 'string') {
    const row = readRuleRow(ctx, t['standardId']);
    if (row === undefined) return null;
    const legs = recipeOfRow(row) ?? [];
    const rest = legs[restLegIndex(legs)];
    const text = rest?.description?.trim();
    return text === undefined || text === '' ? null : text;
  }
  if (t['kind'] === 'accounts' && Array.isArray(t['legs'])) {
    const legs = (t['legs'] as unknown[]).filter((l): l is { amountMinor: number; description?: unknown } => l !== null && typeof l === 'object' && typeof (l as { amountMinor?: unknown }).amountMinor === 'number');
    const along = legs.filter((l) => l.amountMinor > 0);
    const pool = along.length > 0 ? along : legs;
    let rest: { amountMinor: number; description?: unknown } | undefined;
    for (const l of pool) if (rest === undefined || Math.abs(l.amountMinor) > Math.abs(rest.amountMinor)) rest = l;
    const text = typeof rest?.description === 'string' ? rest.description.trim() : '';
    return text === '' ? null : text;
  }
  return null;
}

/** Does this Vorschlag's call post a booking text at all (the verb and, for `book_bank_line`, the target kind)? */
export function vorschlagTakesText(tool: string, payload: Record<string, unknown>): boolean {
  if (BOOKING_TEXT_FIELD[tool] === undefined) return false;
  if (tool !== 'book_bank_line') return true;
  const target = payload['target'];
  const kind = target !== null && typeof target === 'object' ? (target as Record<string, unknown>)['kind'] : undefined;
  return kind === 'accounts' || kind === 'rule';
}

/**
 * THE ONE DECISION: the text a bank-line Vorschlag posts when it is approved. `edited` is the person's own text
 * (it always wins); otherwise `bank_style` answers the line's Bank-style text and `agent` the drafted text.
 * Answers `{ field, text }` to put into the replayed call, or null when the call is to run as drafted (a verb or
 * target that posts no text, the `agent` mode with nothing edited, a line that is gone).
 */
export function vorschlagBookingText(
  ctx: WorkspaceContext,
  tool: string,
  payload: Record<string, unknown>,
  edited?: string,
): { field: 'text' | 'description'; text: string } | null {
  const field = BOOKING_TEXT_FIELD[tool];
  if (field === undefined || !vorschlagTakesText(tool, payload)) return null;
  const mine = typeof edited === 'string' ? edited.trim() : '';
  if (mine !== '') return { field, text: mine.slice(0, MAX_TEXT) };
  if (bookingTextModeOf(ctx) === 'agent') return null;
  // D216 critic F5: the explicit setting `bank.entry_text_from_leg` = `leg` (D208) wins over the Bank style: a
  // Buchungsregel's own booking text (its rest leg's description) posts, exactly as a person booking the rule in
  // Bank gets it. Only a target with no such text falls back to the Bank-style text.
  const legText = tool === 'book_bank_line' && getSetting<string>(ctx, 'bank.entry_text_from_leg') !== 'bank' ? ruleLegTextOf(ctx, payload) : null;
  if (legText !== null) return { field, text: legText.slice(0, MAX_TEXT) };
  const bankTxnId = payload['bankTxnId'];
  if (typeof bankTxnId !== 'string' || bankTxnId.length === 0) return null;
  const text = bankStyleText(ctx, bankTxnId);
  return text === null ? null : { field, text };
}
