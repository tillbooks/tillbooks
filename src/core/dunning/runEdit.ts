/**
 * D344 part 2 (US-A15.33): one reminder changed before it goes out.
 *
 * Only a PROPOSED run is touched, and only what a person may decide about one case: the level and the fee of one
 * invoice, a text of its own for one customer's letter, and whether an invoice (or a customer) is in this run at all.
 * The figures of the invoice are never an input. What stands on the item afterwards is what `issue_dunning_run`
 * freezes, books, prints and demands; its re-check against the open items still runs and keeps the change.
 *
 * Every change is one row in the append-only `dunning_run_edit` (`./editSchema.ts`) and one audit row, in the same
 * transaction as the item. A refusal rolls the transaction back and is never remembered under the key.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { optionalId, optionalText, requireString } from '../ledger/inputGuards.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { listOpenItems } from '../debtors/index.js';
import type { OpenItem } from '../debtors/index.js';
import { withDueDayAgreedNow } from '../debtors/dueDay.js';
import { getSetting } from '../settings/settings.js';
import { dayInZone, workZone } from '../time/day.js';
import { dunningLevelsOf } from './config.js';
import type { DunningLevelConfig } from './config.js';
import { askOf } from './credit.js';
import { splitHeldBack } from './heldBack.js';
import { earlierLetterHeld, heldLetterOf } from './heldLetter.js';
import { interestInputs, noteFor } from './interest.js';
import { readRun, runView } from './reads.js';
import type { ItemRow, RunRow } from './reads.js';
import { chaseableItems, highestIssuedLevelDate, intervalSatisfied, issuedLevels, minDaysLate, principalOf } from './issueCheck.js';
import { letterTextOf, readLetterText } from './letterText.js';
import { chosenLevels, editsOf, takenOutOf } from './runEditLog.js';
import type { EditRow, TakenOut } from './runEditLog.js';

const REASON_MAX = 500;

type Level = 1 | 2 | 3;

/** Thrown inside the transaction: rolls it back and answers `result`. */
class EditRefused extends Error {
  constructor(readonly result: Result) {
    super('dunning_run_edit_refused');
  }
}
const refuse = (error: string, details: Record<string, unknown>): never => {
  throw new EditRefused(err(error, details));
};

/** The one shape of both verbs: guarded, idempotent, on a run that is still a proposal. */
function onProposal(
  ctx: WorkspaceContext,
  verb: string,
  input: { runId?: string; idempotencyKey?: string; reason?: string },
  act: (run: RunRow, reason: string | null) => Record<string, unknown>,
): Result {
  const guard =
    requireString(input.runId, 'runId') ?? requireString(input.idempotencyKey, 'idempotencyKey') ?? optionalText(input.reason, 'reason');
  if (guard) return guard;
  const reason = typeof input.reason === 'string' && input.reason.trim() !== '' ? input.reason.trim() : null;
  if (reason !== null && reason.length > REASON_MAX) return err('invalid_input', { field: 'reason', maxLength: REASON_MAX });
  const key = JSON.stringify([input.runId, input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, verb);
  if (replayed !== undefined) return replayed;
  try {
    return ctx.store.rememberIdempotent(ctx.workspaceId, key, verb, () => {
      const run = readRun(ctx, input.runId as string);
      if (run === undefined) throw new EditRefused(err('not_found', { runId: input.runId }));
      if (run.status !== 'proposed') {
        throw new EditRefused(err('invalid_transition', { runId: run.id, from: run.status, reason: 'only_a_proposed_run_can_be_changed' }));
      }
      const extra = act(run, reason);
      return ok({ ...runView(ctx, run), ...extra });
    });
  } catch (e) {
    if (e instanceof EditRefused) return e.result;
    throw e;
  }
}

/** One change on the record: the append-only row and the audit row. The words of a letter are never in the audit log. */
function record(
  ctx: WorkspaceContext,
  run: RunRow,
  documentId: string,
  kind: EditRow['kind'],
  oldValue: string | null,
  newValue: string | null,
  reason: string | null,
): void {
  const now = ctx.clock.now();
  ctx.store.db
    .prepare(
      `INSERT INTO dunning_run_edit (id, workspace_id, run_id, document_id, seq, kind, old_value, new_value, reason, recorded_by, recorded_at)
       VALUES (?, ?, ?, ?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM dunning_run_edit WHERE workspace_id = ? AND run_id = ?), ?, ?, ?, ?, ?, ?)`,
    )
    .run(ctx.ids.next('dre'), ctx.workspaceId, run.id, documentId, ctx.workspaceId, run.id, kind, oldValue, newValue, reason, ctx.actor, now);
  // The invoice by its number: people read this line, and an internal id in it would name the original's row in a restored copy.
  const invoice = (ctx.store.db.prepare('SELECT number FROM document WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, documentId) as { number: string | null } | undefined)?.number ?? '';
  const what = `reminder_${kind}: ${invoice}${kind === 'level' || kind === 'fee' ? ` ${oldValue ?? ''} to ${newValue ?? ''}` : ''}`;
  ctx.audit.record({ entityKind: 'dunning_run', entityId: run.id, action: what, actor: ctx.actor, at: now });
}

function itemsOf(ctx: WorkspaceContext, run: RunRow, by: { documentId?: string; debtorId?: string }): ItemRow[] {
  const [column, id] = by.documentId !== undefined ? ['document_id', by.documentId] : ['debtor_id', by.debtorId];
  return ctx.store.db
    .prepare(`SELECT * FROM dunning_item WHERE workspace_id = ? AND run_id = ? AND ${column} = ? ORDER BY due_date, number, id`)
    .all(ctx.workspaceId, run.id, id) as ItemRow[];
}

/** Exactly one of the two names what is meant. */
function oneTarget(input: { documentId?: string; debtorId?: string }): Result | undefined {
  const bad = optionalId(input.documentId, 'documentId') ?? optionalId(input.debtorId, 'debtorId');
  if (bad) return bad;
  return (input.documentId === undefined) === (input.debtorId === undefined)
    ? err('invalid_input', { field: 'documentId', reason: 'name one invoice (documentId) or one customer (debtorId)' })
    : undefined;
}

/** The level a person chose, against the letters this invoice has already had. */
function checkLevel(ctx: WorkspaceContext, documentId: string, level: Level, levels: readonly DunningLevelConfig[]): void {
  const issued = issuedLevels(ctx).get(documentId) ?? 0;
  if (level <= issued) refuse('level_already_issued', { documentId, level, issuedLevel: issued });
  if (level > issued + 1 && !getSetting<boolean>(ctx, 'dunning.allow_level_skip')) {
    refuse('level_skip_not_allowed', { documentId, level, nextLevel: issued + 1, setting: 'dunning.allow_level_skip' });
  }
  if (issued === 0) return;
  const previous = highestIssuedLevelDate(ctx).get(documentId);
  if (!intervalSatisfied(level, previous, dayInZone(workZone(ctx), ctx.clock.now()), levels)) {
    refuse('level_too_soon', { documentId, level, previousLetterOn: previous ?? null, minIntervalDays: levels[level - 1]!.minIntervalDays });
  }
}

const booksItsFee = (cfg: DunningLevelConfig): boolean => cfg.bookFee && cfg.feeIncomeAccountId !== null;

/** The fee a person chose, against the level it goes out with: the letter demands exactly what books (C6). */
function checkFee(ctx: WorkspaceContext, item: ItemRow, cfg: DunningLevelConfig, feeMinor: number): void {
  if (feeMinor === 0) return;
  const base = baseCurrencyOf(ctx);
  if (item.currency !== base) refuse('fee_needs_base_currency', { documentId: item.document_id, currency: item.currency, baseCurrency: base });
  if (!booksItsFee(cfg)) refuse('needs_fee_income_account', { level: cfg.level });
  if (feeMinor > cfg.feeMinor && !getSetting<boolean>(ctx, 'dunning.allow_higher_fee')) {
    refuse('fee_above_level', { documentId: item.document_id, feeMinor, levelFeeMinor: cfg.feeMinor, setting: 'dunning.allow_higher_fee' });
  }
}

export interface EditDunningRunInput {
  runId?: string;
  documentId?: string;
  debtorId?: string;
  level?: number;
  feeMinor?: number;
  letterText?: string;
  reason?: string;
  idempotencyKey?: string;
}

/** `dunning_run_edit`: the level and the fee of one invoice, or the text of one customer's letter. */
export function editDunningRun(ctx: WorkspaceContext, input: EditDunningRunInput): Result {
  const capable = ctx.capabilities.assert('dun');
  if (!capable.ok) return capable;
  const target = oneTarget(input);
  if (target) return target;
  const { level, feeMinor, letterText } = input;
  if (input.documentId !== undefined) {
    if (letterText !== undefined) return err('invalid_input', { field: 'letterText', reason: 'the text belongs to a letter: name its customer (debtorId)' });
    if (level === undefined && feeMinor === undefined) return err('invalid_input', { field: 'level', reason: 'name a level or a fee' });
    if (level !== undefined && level !== 1 && level !== 2 && level !== 3) return err('invalid_input', { field: 'level', allowed: [1, 2, 3] });
    if (feeMinor !== undefined && (!Number.isSafeInteger(feeMinor) || feeMinor < 0)) return err('invalid_input', { field: 'feeMinor' });
    return onProposal(ctx, 'dunning_run_edit', input, (run, reason) => {
      const item = itemsOf(ctx, run, input)[0];
      if (item === undefined) return refuse('not_found', { runId: run.id, documentId: input.documentId });
      const levels = dunningLevelsOf(ctx);
      const newLevel = (level ?? item.level) as Level;
      if (newLevel !== item.level) checkLevel(ctx, item.document_id, newLevel, levels);
      const cfg = levels[newLevel - 1]!;
      // A new level brings its own fee, unless this call names one.
      const newFee =
        feeMinor ?? (newLevel === item.level ? item.fee_minor : item.currency === baseCurrencyOf(ctx) && booksItsFee(cfg) ? cfg.feeMinor : 0);
      if (feeMinor !== undefined) checkFee(ctx, item, cfg, feeMinor);
      if (newLevel === item.level && newFee === item.fee_minor) return { changed: false };
      const note = noteFor(ctx, interestInputs(ctx, levels), cfg, item.document_id, item.due_date, run.run_date, item.principal_minor);
      ctx.store.db
        .prepare(
          `UPDATE dunning_item SET level = ?, fee_minor = ?, deadline_days = ?, interest_minor = ?, interest_from = ?, interest_days = ?
            WHERE workspace_id = ? AND id = ?`,
        )
        .run(newLevel, newFee, cfg.deadlineDays, note.interestMinor, note.interestFrom, note.interestDays, ctx.workspaceId, item.id);
      if (newLevel !== item.level) record(ctx, run, item.document_id, 'level', String(item.level), String(newLevel), reason);
      if (newFee !== item.fee_minor) record(ctx, run, item.document_id, 'fee', String(item.fee_minor), String(newFee), reason);
      return { changed: true };
    });
  }

  if (level !== undefined || feeMinor !== undefined) return err('invalid_input', { field: 'debtorId', reason: 'a level and a fee belong to one invoice (documentId)' });
  if (typeof letterText !== 'string') return err('invalid_input', { field: 'letterText', reason: 'required' });
  const read = readLetterText(letterText);
  if ('ok' in read) return read;
  return onProposal(ctx, 'dunning_run_edit', input, (run, reason) => {
    const items = itemsOf(ctx, run, input);
    if (items.length === 0) return refuse('not_found', { runId: run.id, debtorId: input.debtorId });
    const moved = items.filter((i) => i.letter_text !== read.text);
    for (const item of moved) {
      ctx.store.db.prepare('UPDATE dunning_item SET letter_text = ? WHERE workspace_id = ? AND id = ?').run(read.text, ctx.workspaceId, item.id);
      record(ctx, run, item.document_id, 'text', item.letter_text, read.text, reason);
    }
    return { changed: moved.length > 0 };
  });
}

export interface ExcludeFromDunningRunInput {
  runId?: string;
  documentId?: string;
  debtorId?: string;
  putBack?: boolean;
  reason?: string;
  idempotencyKey?: string;
}

/** `dunning_run_exclude`: one invoice, or everything of one customer, out of this run, and back in. */
export function excludeFromDunningRun(ctx: WorkspaceContext, input: ExcludeFromDunningRunInput): Result {
  const capable = ctx.capabilities.assert('dun');
  if (!capable.ok) return capable;
  const target = oneTarget(input);
  if (target) return target;
  if (input.putBack !== undefined && typeof input.putBack !== 'boolean') return err('invalid_input', { field: 'putBack' });
  return onProposal(ctx, 'dunning_run_exclude', input, (run, reason) =>
    input.putBack === true ? putBack(ctx, run, input, reason) : takeOut(ctx, run, input, reason),
  );
}

function takeOut(ctx: WorkspaceContext, run: RunRow, by: { documentId?: string; debtorId?: string }, reason: string | null): Record<string, unknown> {
  const items = itemsOf(ctx, run, by);
  if (items.length === 0) return refuse('not_found', { runId: run.id, documentId: by.documentId, debtorId: by.debtorId });
  for (const item of items) {
    const was: Omit<TakenOut, 'documentId'> = { level: item.level as Level, feeMinor: item.fee_minor, letterText: item.letter_text, currency: item.currency, overdueMinor: item.overdue_minor, daysOverdue: item.days_overdue, dueDate: item.due_date };
    ctx.store.db.prepare('DELETE FROM dunning_item WHERE workspace_id = ? AND id = ?').run(ctx.workspaceId, item.id);
    record(ctx, run, item.document_id, 'taken_out', JSON.stringify(was), null, reason);
  }
  return { changedDocumentIds: items.map((i) => i.document_id) };
}

function putBack(ctx: WorkspaceContext, run: RunRow, by: { documentId?: string; debtorId?: string }, reason: string | null): Record<string, unknown> {
  const open = listOpenItems(ctx, { asOf: run.run_date });
  if (!open.ok) throw new EditRefused(open);
  const customerOf = ctx.store.db.prepare('SELECT contact_id AS id FROM document WHERE workspace_id = ? AND id = ?');
  const wanted = takenOutOf(editsOf(ctx, run.id)).filter((o) =>
    by.documentId !== undefined
      ? o.documentId === by.documentId
      : (customerOf.get(ctx.workspaceId, o.documentId) as { id: string | null } | undefined)?.id === by.debtorId,
  );
  if (wanted.length === 0) return refuse('not_found', { runId: run.id, documentId: by.documentId, debtorId: by.debtorId, reason: 'not_taken_out' });

  // The open item is read again: an invoice paid, extended or reminded by another run meanwhile does not come back.
  // Late enough on the day it counts from now: the proposal's own rule.
  const { chased, leftOut } = splitHeldBack(ctx, chaseableItems(withDueDayAgreedNow(ctx, open.items as OpenItem[], run.run_date)));
  const chaseable = new Map(chased.map((i) => [i.documentId as string, i]));
  const heldBack = new Map(leftOut.map((l) => [l.item.documentId as string, l.why]));
  const issued = issuedLevels(ctx);
  const levels = dunningLevelsOf(ctx);
  const held = heldLetterOf(ctx, open.items as OpenItem[]);
  const chosen = chosenLevels(ctx, run.id);
  const whyNot = (o: TakenOut): string | null => {
    const live = chaseable.get(o.documentId);
    const at = issued.get(o.documentId) ?? 0;
    if (live === undefined) return heldBack.get(o.documentId) ?? 'nothing_overdue';
    if (at >= o.level) return 'level_already_issued';
    if (earlierLetterHeld(held, issued, o.documentId) !== null) return 'earlier_letter_waits';
    if (o.level > at + 1 && chosen.get(o.documentId) !== o.level) return 'earlier_letter_taken_back';
    return live.daysOverdue < minDaysLate(levels, at, o.level) ? 'not_late_enough' : null;
  };
  const gone = wanted.flatMap((o) => {
    const why = whyNot(o);
    return why === null ? [] : [{ documentId: o.documentId, why }];
  });
  if (gone.length > 0) refuse('not_to_be_reminded_any_more', { runId: run.id, documentIds: gone.map((g) => g.documentId), why: gone });

  const interest = interestInputs(ctx, levels);
  for (const o of wanted) {
    const live = chaseable.get(o.documentId)!;
    const cfg = levels[o.level - 1]!;
    const principal = principalOf(live);
    const note = noteFor(ctx, interest, cfg, o.documentId, live.dueDate, run.run_date, principal);
    // One letter, one text: the text the customer's other invoices carry now, else the one this item had.
    const siblings = itemsOf(ctx, run, { debtorId: live.customerId as string });
    const text = siblings.length > 0 ? letterTextOf(siblings) : o.letterText;
    ctx.store.db
      .prepare(
        `INSERT INTO dunning_item
           (id, workspace_id, run_id, document_id, debtor_id, level, currency, overdue_minor, principal_minor, fee_minor,
            days_overdue, due_date, number, interest_minor, deadline_days, interest_from, interest_days, letter_text)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        ctx.ids.next('dit'), ctx.workspaceId, run.id, o.documentId, live.customerId, o.level, live.currency, askOf(live, 0), principal, o.feeMinor,
        live.daysOverdue, live.dueDate, live.number, note.interestMinor, cfg.deadlineDays, note.interestFrom, note.interestDays, text,
      );
    record(ctx, run, o.documentId, 'put_back', null, JSON.stringify({ level: o.level, feeMinor: o.feeMinor }), reason);
  }
  return { changedDocumentIds: wanted.map((o) => o.documentId) };
}
