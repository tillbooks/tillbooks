/**
 * D177 (A39 §16.1, critic D177-R4-1 and the R4 INFO): the history of a bank-line Vorschlag's SYSTEM
 * closures. Two closures are made by the engine, not by a person's "no":
 *
 * - `superseded`: a newer Vorschlag of the same seat for the same line replaced it (reason "ersetzt");
 * - `line_decided`: the line was decided by anyone (reason "Zeile entschieden").
 *
 * A `line_decided` closure is the ONE rejection that can return to `pending`, and only through the reopen
 * of the very decision that made it (`reviveLineDraftsOnReopen`). So that a revived row never reads as
 * never touched, every closure, revive and failed revive appends one entry to `agent_action.history_json`
 * (append-only by construction: entries are only ever added), and `closure_kind` marks a row whose CURRENT
 * rejection is a system closure, which the trust read model does not count against the agent (a person's
 * rejection is the evidence there, `trust.ts`).
 *
 * No A03 chain row: `agent_action` is governance state, `reject_drafted_action` writes none either, and a
 * new chain entity kind needs the Studio's audit vocabulary (Studio-owned). No imports beyond the context
 * type, so the banking module writes it without a cycle.
 */

import type { WorkspaceContext } from '../context.js';

/** Why the engine (not a person) closed a Vorschlag. */
export const SYSTEM_CLOSURE_KINDS = ['superseded', 'line_decided'] as const;
export type SystemClosureKind = (typeof SYSTEM_CLOSURE_KINDS)[number];

/** One entry of a Vorschlag's history. */
export type DraftHistoryEntry =
  | { event: 'closed'; kind: SystemClosureKind; at: string; by: string; reason: string; linkId?: string; replacedBy?: string }
  | { event: 'revived'; at: string; by: string; undoneLinkId: string }
  | { event: 'not_revived'; at: string; by: string; undoneLinkId: string; reason: string }
  // Pick u4 (23.12.2026): the approval was taken back (`undo_bookings`), and the same proposal waits again as `refiledAs`
  // (null when it can no longer be booked as it was). The row stays `executed`: the act and its undo are both on record.
  | { event: 'undone'; at: string; by: string; refiledAs: string | null }
  | { event: 'refiled'; at: string; by: string; undoneActionId: string }
  // D196: the agent decided this Vorschlag itself, under the owner's grant (`decisionGrant.ts`).
  | { event: 'decided_under_grant'; decision: 'approved' | 'rejected'; at: string; by: string; scope: 'reject' | 'decide'; grantedBy: string; grantedAt: string }
  // A proposal nobody asked for as a person (the agent's, a rule's) met the second person for cancelling: `by` said yes first
  // and counts as the one who asks from then on (`access/secondPerson.ts`).
  | { event: 'first_yes'; at: string; by: string }
  // D209: the agent approved this Vorschlag on the owner's word (`decisionGrant.ts`): the words, verbatim, when
  // they were said, and the setting `agent.approve_on_owner_word` it rode (who switched it on, and when).
  | { event: 'decided_on_owner_word'; decision: 'approved'; at: string; by: string; quote: string; saidAt: string; grantedBy: string; grantedAt: string };

/** Append one entry to the row's history (tenant-bound). */
export function appendDraftHistory(ctx: WorkspaceContext, actionId: string, entry: DraftHistoryEntry): void {
  ctx.store.db
    .prepare("UPDATE agent_action SET history_json = json_insert(COALESCE(history_json, '[]'), '$[#]', json(?)) WHERE workspace_id = ? AND id = ?")
    .run(JSON.stringify(entry), ctx.workspaceId, actionId);
}

/** The row's history, oldest first (an unreadable or absent one reads as empty). */
export function draftHistoryOf(raw: string | null): DraftHistoryEntry[] {
  if (raw === null) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as DraftHistoryEntry[]) : [];
  } catch {
    return [];
  }
}
