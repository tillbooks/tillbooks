/**
 * TAKING BACK SEVERAL BOOKINGS (owner picks u3 and u4, 23.12.2026): the core of `undo_bookings`. Nothing is deleted and
 * nothing is reversed here: each booking goes back through the verb that already owns its reversal, dispatched as the
 * caller (`governedRun`, handed in as `call`), so its rights, dial, period locks and refusals all hold.
 *
 *  - a journal entry nothing else holds: `reverse_entry`;
 *  - an entry a bank line booked: `reopen_bank_line` (the line is open again). Only while the decision that holds the
 *    entry is the one that POSTED it: where a line was merely matched with the entry, reopening would undo somebody's
 *    match and leave the booking standing, so nothing happens and the answer says so;
 *  - an approved Vorschlag on a bank line: `reopen_bank_line`, only while the line still carries the decision this very
 *    approval made. The same proposal then waits again as a NEW Vorschlag of the same seat with a key of its own: the
 *    approved row and its answer stay, because the key it carried is spent and would replay the old act;
 *  - every other booking (a payment, a bill, a run) is taken back in its own place: `not_undoable` names the verb.
 *
 * THERE IS NO «BOOK AGAIN» HERE, on purpose (three money critics, 23.12.2026): what hangs on a booking beside its journal
 * lines (the handled marks of a payout, a set-off, a day of takings) ends with its reversal and does not come back by
 * reversing that. It stood again in the journal alone, and the record behind it was then booked a second time. For the
 * same reason an entry that is itself a reversal is refused (`is_reversal`).
 *
 * One item is one transaction: the reversal, the check that it reached the booking and the new Vorschlag commit
 * together or not at all. A second call finds the booking reversed and answers `alreadyUndone`.
 */
import type { WorkspaceContext } from '../context.js';
import { bankDecisionOf } from './bankDecision.js';
import { SECOND_PERSON_NEEDED } from '../access/secondPerson.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { BANK_BATCHABLE_VERBS } from '../banking/bankLines.js';
import { prevalidateBookBankLine, prevalidateIgnoreBankLine } from '../banking/bankBooking.js';
import type { BookBankLineInput, IgnoreBankLineInput } from '../banking/bankBooking.js';
import { reversalOwnerOf } from '../ledger/reverseEntry.js';
import { appendDraftHistory, draftHistoryOf } from './draftHistory.js';
import { pinFor } from './vorschlagPin.js';
import { WAY_BACK } from './wayBack.js';

/** Dispatches one verb through the governed seam, under the caller's seat. */
export type UndoCall = (verb: 'reverse_entry' | 'reopen_bank_line', input: Record<string, unknown>) => Result;

export type UndoOk = {
  /** The entries this act itself reversed. What their own verb took back behind them (a payment, a clearing) may be missing. */
  reversedEntryIds: string[];
  /** The bank line that is open again. */
  bankTxnId: string | null;
  /** The Vorschlag that waits again; null when there was none, or when it can no longer be booked as it was. */
  refiledActionId: string | null;
  alreadyUndone: boolean;
  /** The caller's dial asks first: a Vorschlag to take the booking back was filed, nothing happened yet. */
  drafted?: true;
};

const DONE: UndoOk = { reversedEntryIds: [], bankTxnId: null, refiledActionId: null, alreadyUndone: true };

class RolledBack extends Error {
  constructor(readonly answer: Result) {
    super('undo_bookings: rolled back');
  }
}

/** Everything of one item commits together; a refusal inside takes back what the item wrote. */
function atOnce(ctx: WorkspaceContext, run: () => Result): Result {
  try {
    return ctx.store.tx(() => {
      const answer = run();
      if (!answer.ok) throw new RolledBack(answer);
      return answer;
    });
  } catch (e) {
    if (e instanceof RolledBack) return e.answer;
    throw e;
  }
}

/**
 * MINTED keys only: a key built from an entry or a line id is one a caller can read and spend first on `reverse_entry`
 * itself, and its stored answer would come back here as "taken back" while nothing was. What makes a second call write
 * nothing is the state read first (`chainOf`, the live decision), and for a proposal the one that already waits.
 */
const mint = (ctx: WorkspaceContext): string => `undo_bookings:${ctx.ids.next('undo')}`;

/** This seat's own Vorschlag for this very act already waits: a second call files no second one. */
function proposed(ctx: WorkspaceContext, verb: 'reverse_entry' | 'reopen_bank_line', field: 'entryId' | 'bankTxnId', id: string): boolean {
  return (
    ctx.store.db
      .prepare(`SELECT 1 FROM agent_action WHERE workspace_id = ? AND status = 'pending' AND actor = ? AND action_tool = ? AND json_extract(payload_json, '$.' || ?) = ? LIMIT 1`)
      .get(ctx.workspaceId, ctx.actor, verb, field, id) !== undefined
  );
}

const drafted = (answer: Result): boolean => (answer as { drafted?: unknown }).drafted === true;

/** Under a second person for cancelling the seam filed the caller's request: it waits as a Vorschlag does, and must not be rolled back. */
const asking = (call: UndoCall): UndoCall => (verb, input) => {
  const answer = call(verb, input);
  return !answer.ok && answer.error === SECOND_PERSON_NEEDED && answer.requested === true ? ok({ drafted: true }) : answer;
};

/** The last link of an entry's chain of reversals, and whether the booking stands: an even number of reversals does. */
function chainOf(ctx: WorkspaceContext, entryId: string): { tip: string; stands: boolean } {
  let tip = entryId;
  let stands = true;
  for (let next = reversalOf(ctx, tip); next !== null; next = reversalOf(ctx, tip)) {
    tip = next;
    stands = !stands;
  }
  return { tip, stands };
}

function reversalOf(ctx: WorkspaceContext, entryId: string): string | null {
  const row = ctx.store.db
    .prepare("SELECT id FROM journal_entry WHERE workspace_id = ? AND reverses_entry_id = ? AND status = 'posted' LIMIT 1")
    .get(ctx.workspaceId, entryId) as { id: string } | undefined;
  return row?.id ?? null;
}

export function undoEntry(ctx: WorkspaceContext, call: UndoCall, entryId: string, reason: string | undefined): Result {
  const entry = ctx.store.db.prepare('SELECT status, reverses_entry_id AS reverses FROM journal_entry WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, entryId) as { status: string; reverses: string | null } | undefined;
  if (entry === undefined) return err('not_found', { entryId });
  if (entry.status !== 'posted') return err('not_posted', { entryId, status: entry.status });
  // Taking back a reversal IS booking again (see above), so it never happens here.
  if (entry.reverses !== null) return err('not_undoable', { entryId, reason: 'is_reversal', reversesEntryId: entry.reverses });
  const { tip, stands } = chainOf(ctx, entryId);
  if (!stands) return ok<UndoOk>(DONE);
  return atOnce(ctx, () => {
    const owner = reversalOwnerOf(ctx, entryId);
    if (owner === null) {
      if (proposed(ctx, 'reverse_entry', 'entryId', tip)) return ok<UndoOk>({ ...DONE, alreadyUndone: false, drafted: true });
      const answer = asking(call)('reverse_entry', { entryId: tip, idempotencyKey: mint(ctx), ...(reason !== undefined ? { description: reason } : {}) });
      if (!answer.ok) return answer;
      return drafted(answer) ? ok<UndoOk>({ ...DONE, alreadyUndone: false, drafted: true }) : ok<UndoOk>({ ...DONE, reversedEntryIds: [entryId], alreadyUndone: false });
    }
    if (owner.verb !== 'reopen_bank_line') return err('not_undoable', { entryId, reason: 'own_place', wayBack: [owner.verb] });
    const held = bankDecisionOf(ctx, entryId, true);
    if (held === undefined) return err('not_undoable', { entryId, reason: 'own_place', wayBack: [owner.verb] });
    if (proposed(ctx, 'reopen_bank_line', 'bankTxnId', held.line)) return ok<UndoOk>({ ...DONE, bankTxnId: held.line, alreadyUndone: false, drafted: true });
    const answer = asking(call)('reopen_bank_line', { bankTxnId: held.line, idempotencyKey: mint(ctx), ...(reason !== undefined ? { reason } : {}) });
    if (!answer.ok) return answer;
    if (drafted(answer)) return ok<UndoOk>({ ...DONE, bankTxnId: held.line, alreadyUndone: false, drafted: true });
    // The line only pointed at the booking: its decision goes back to where it was, and the booking is named.
    if (reversalOf(ctx, entryId) === null) return err('not_undoable', { entryId, reason: 'matched_line', bankTxnId: held.line, wayBack: ['reopen_bank_line', 'reverse_entry'] });
    return ok<UndoOk>({ reversedEntryIds: [...new Set([entryId, ...((answer as { reversedEntryIds?: string[] }).reversedEntryIds ?? [])])], bankTxnId: held.line, refiledActionId: null, alreadyUndone: false });
  });
}

interface ApprovedRow {
  id: string;
  actor: string;
  dial_capability: string | null;
  action_tool: string;
  payload_json: string;
  status: string;
  result_json: string | null;
  history_json: string | null;
  filing_origin_json: string | null;
  needs_json: string | null;
}

/** The same proposal, waiting again: a new row of the seat that made it. Null when it can no longer be booked as it was. */
function refile(ctx: WorkspaceContext, row: ApprovedRow, payload: Record<string, unknown>): string | null {
  const again = { ...payload, idempotencyKey: mint(ctx) };
  const refused =
    row.action_tool === 'book_bank_line'
      ? prevalidateBookBankLine(ctx, again as BookBankLineInput)
      : row.action_tool === 'ignore_bank_line'
        ? prevalidateIgnoreBankLine(ctx, again as IgnoreBankLineInput)
        : undefined;
  if (refused !== undefined) return null;
  // One pending Vorschlag per seat and line (D177): one the reopen gave back, or one filed since, stays the only one.
  const waits = ctx.store.db
    .prepare(
      `SELECT 1 FROM agent_action WHERE workspace_id = ? AND status = 'pending' AND actor = ? AND action_tool IN (${BANK_BATCHABLE_VERBS.map(() => '?').join(', ')})
          AND json_extract(payload_json, '$.bankTxnId') = ? LIMIT 1`,
    )
    .get(ctx.workspaceId, row.actor, ...BANK_BATCHABLE_VERBS, payload.bankTxnId);
  if (waits !== undefined) return null;
  const pin = pinFor(ctx, row.action_tool, again);
  const id = ctx.ids.next('agent_action');
  const at = ctx.clock.now();
  ctx.store.db
    .prepare(
      `INSERT INTO agent_action
         (id, workspace_id, actor, dial_capability, action_tool, payload_json, status, idempotency_key, created_at, pin_digest, pin_json, filing_origin_json, needs_json)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, ctx.workspaceId, row.actor, row.dial_capability, row.action_tool, JSON.stringify(again), again.idempotencyKey, at, pin?.digest ?? null, pin === undefined ? null : JSON.stringify(pin.figures), row.filing_origin_json, row.needs_json);
  appendDraftHistory(ctx, id, { event: 'refiled', at, by: ctx.actor, undoneActionId: row.id });
  return id;
}

export function undoApproval(ctx: WorkspaceContext, call: UndoCall, actionId: string, reason: string | undefined): Result {
  const row = ctx.store.db
    .prepare(
      `SELECT id, actor, dial_capability, action_tool, payload_json, status, result_json, history_json, filing_origin_json, needs_json
         FROM agent_action WHERE workspace_id = ? AND id = ?`,
    )
    .get(ctx.workspaceId, actionId) as ApprovedRow | undefined;
  if (row === undefined) return err('not_found', { actionId });
  const undone = draftHistoryOf(row.history_json).find((e) => e.event === 'undone');
  if (undone !== undefined && undone.event === 'undone') return ok<UndoOk>({ ...DONE, refiledActionId: undone.refiledAs });
  if (row.status !== 'executed') return err('not_approved', { actionId, status: row.status });
  if (!BANK_BATCHABLE_VERBS.includes(row.action_tool)) return err('not_undoable', { actionId, reason: 'own_place', wayBack: [...(WAY_BACK[row.action_tool] ?? [])] });
  let payload: Record<string, unknown>;
  let made: string | null;
  try {
    payload = JSON.parse(row.payload_json) as Record<string, unknown>;
    const result = JSON.parse(row.result_json ?? 'null') as { linkId?: unknown } | null;
    made = typeof result?.linkId === 'string' ? result.linkId : null;
  } catch {
    return err('corrupt_drafted_action', { actionId });
  }
  const line = payload.bankTxnId;
  // Which decision this approval made is read off its own stored answer, never off what the line carries today.
  if (typeof line !== 'string' || made === null) return err('not_undoable', { actionId, reason: 'decision_unknown', wayBack: ['reopen_bank_line'] });
  return atOnce(ctx, () => {
    const live = ctx.store.db.prepare('SELECT link_id AS link FROM bank_line_decision WHERE workspace_id = ? AND bank_txn_id = ? AND superseded_at IS NULL').get(ctx.workspaceId, line) as { link: string } | undefined;
    if (live === undefined) return ok<UndoOk>({ ...DONE, bankTxnId: line });
    if (live.link !== made) return err('line_not_open', { actionId, bankTxnId: line, linkId: live.link, reason: 'the line was decided again after this approval' });
    if (proposed(ctx, 'reopen_bank_line', 'bankTxnId', line)) return ok<UndoOk>({ ...DONE, bankTxnId: line, alreadyUndone: false, drafted: true });
    const answer = asking(call)('reopen_bank_line', { bankTxnId: line, idempotencyKey: mint(ctx), ...(reason !== undefined ? { reason } : {}) });
    if (!answer.ok) return answer;
    if (drafted(answer)) return ok<UndoOk>({ ...DONE, bankTxnId: line, alreadyUndone: false, drafted: true });
    const refiledActionId = refile(ctx, row, payload);
    appendDraftHistory(ctx, row.id, { event: 'undone', at: ctx.clock.now(), by: ctx.actor, refiledAs: refiledActionId });
    return ok<UndoOk>({ reversedEntryIds: ((answer as { reversedEntryIds?: string[] }).reversedEntryIds ?? []).slice(), bankTxnId: line, refiledActionId, alreadyUndone: false });
  });
}
