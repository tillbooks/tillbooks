/**
 * D344 part 2 (US-A16.23): note the amount a customer held back and why, change the note, end it.
 *
 * IT BOOKS NOTHING AND CLOSES NOTHING. The amount stays on the invoice and in 1100, the document row is not touched and
 * no letter changes its sum. Ending a record says how the matter ended; the money side of that end is a payment, a
 * credit note or a write-off, each with its own verb. Every state is one append-only row (`./caseSchema.ts`).
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { optionalId, optionalText, requireDate, requireString } from '../ledger/inputGuards.js';
import { workDayOf } from '../time/day.js';
import { membersForNaming } from '../access/members.js';
import { caseWords } from './caseWords.js';
import { writeCase } from './caseWrite.js';
import { heldBackReasons, issuedInvoice } from './caseCalls.js';
import { invoiceOpenMinor } from './dueExtension.js';
import { listOpenItems } from './openItems.js';
import type { OpenItem } from './openItems.js';
import { acceptedNotBooked, HELD_BACK_OUTCOMES, heldBackRows, invoicesWithAccepted, openOnInvoice, standingMinor } from './heldBackRead.js';
import type { HeldBackOutcome, HeldBackRow } from './heldBackRead.js';

const NOTE_MAX = 500;

/** What is open on each invoice itself (no reminder fee, net of its open credit notes), from one read of the open items. */
function openByInvoice(ctx: WorkspaceContext): Map<string, OpenItem> | Result {
  const open = listOpenItems(ctx, {});
  if (!open.ok) return open;
  return new Map(
    (open.items as OpenItem[])
      .filter((i) => i.kind === 'document' && i.direction === 'incoming' && i.documentId !== null)
      .map((i) => [i.documentId as string, i]),
  );
}

export interface HeldBackView {
  heldBackId: string;
  documentId: string;
  number: string | null;
  customerId: string | null;
  customerName: string | null;
  currency: string;
  amountMinor: number;
  /** What still counts today: the smaller of the noted amount and what is open on the invoice. 0 unless `state` is open. */
  standingMinor: number;
  /** What is open on the invoice itself today, without reminder fees: ending a record takes nothing off it. */
  openMinor: number;
  reasonCode: string;
  note: string | null;
  followUpOn: string | null;
  assigneeUserId: string | null;
  assigneeName: string | null;
  /** `closed`: nothing is open on the invoice any more, so there is nothing left to follow up. Nobody ended it. */
  state: 'open' | 'settled' | 'closed';
  closedReason: 'nothing_open' | null;
  outcome: HeldBackOutcome | null;
  settleNote: string | null;
  recordedBy: string;
  recordedAt: string;
}

/** The records with what the invoice says about them today. */
function views(ctx: WorkspaceContext, rows: readonly HeldBackRow[]): HeldBackView[] | Result {
  if (rows.length === 0) return [];
  const open = openByInvoice(ctx);
  if (!(open instanceof Map)) return open;
  const names = new Map(membersForNaming(ctx).map((m) => [m.userId, m.displayName ?? m.email]));
  const invoice = ctx.store.db.prepare(
    `SELECT d.number, d.currency, d.contact_id AS customerId, c.name AS customerName
       FROM document d LEFT JOIN contact c ON c.id = d.contact_id AND c.workspace_id = d.workspace_id
      WHERE d.workspace_id = ? AND d.id = ?`,
  );
  const words = caseWords(ctx);
  return rows.map((r) => {
    const doc = invoice.get(ctx.workspaceId, r.documentId) as { number: string | null; currency: string; customerId: string | null; customerName: string | null };
    const openMinor = openOnInvoice(open.get(r.documentId));
    const standing = r.state === 'open' ? standingMinor(r.amountMinor, openMinor) : 0;
    const closed = r.state === 'open' && standing === 0;
    return {
      heldBackId: r.heldBackId,
      documentId: r.documentId,
      number: doc.number,
      customerId: doc.customerId,
      customerName: doc.customerName,
      currency: doc.currency,
      amountMinor: r.amountMinor,
      standingMinor: standing,
      openMinor,
      reasonCode: r.reasonCode,
      note: words(r.documentId, r.note),
      followUpOn: r.followUpOn,
      assigneeUserId: r.assigneeUserId,
      assigneeName: r.assigneeUserId === null ? null : (names.get(r.assigneeUserId) ?? null),
      state: closed ? 'closed' : r.state,
      closedReason: closed ? 'nothing_open' : null,
      outcome: r.outcome,
      settleNote: words(r.documentId, r.settleNote),
      recordedBy: r.recordedBy,
      recordedAt: r.recordedAt,
    };
  });
}

type State = Pick<HeldBackRow, 'amountMinor' | 'reasonCode' | 'note' | 'assigneeUserId' | 'followUpOn' | 'state' | 'outcome' | 'settleNote'>;

/** One more state of a record: the append-only row and the audit row (which names no word of the note). */
function append(ctx: WorkspaceContext, heldBackId: string, documentId: string, state: State, act: string): void {
  const now = ctx.clock.now();
  const seq = (ctx.store.db
    .prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM invoice_held_back WHERE workspace_id = ? AND held_back_id = ?')
    .get(ctx.workspaceId, heldBackId) as { n: number }).n;
  ctx.store.db
    .prepare(
      `INSERT INTO invoice_held_back
         (id, workspace_id, held_back_id, seq, document_id, amount_minor, reason_code, note, assignee_user_id, follow_up_on,
          state, outcome, settle_note, recorded_on, recorded_by, recorded_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      // The first state carries the record's own id, so the record is found by it.
      seq === 1 ? heldBackId : ctx.ids.next('hbs'), ctx.workspaceId, heldBackId, seq, documentId, state.amountMinor, state.reasonCode, state.note,
      state.assigneeUserId, state.followUpOn, state.state, state.outcome, state.settleNote, workDayOf(ctx, now), ctx.actor, now,
    );
  ctx.audit.record({ entityKind: 'document', entityId: documentId, action: act, actor: ctx.actor, at: now });
}

function answer(ctx: WorkspaceContext, heldBackId: string): Result {
  const view = views(ctx, heldBackRows(ctx, { heldBackId }));
  return Array.isArray(view) ? ok({ heldBack: view[0] as unknown as Record<string, unknown> }) : view;
}

export interface RecordHeldBackInput {
  documentId?: string;
  heldBackId?: string;
  amountMinor?: number;
  reasonCode?: string;
  note?: string;
  followUpOn?: string;
  assigneeUserId?: string;
  /** Put an ended record back to open. */
  reopen?: boolean;
  idempotencyKey?: string;
}

/** `undefined` keeps what stands, an empty text takes it away. */
const changed = (given: string | undefined, before: string | null): string | null =>
  given === undefined ? before : given.trim() === '' ? null : given.trim();

export function recordHeldBack(ctx: WorkspaceContext, input: RecordHeldBackInput): Result {
  const capable = ctx.capabilities.assert('dun');
  if (!capable.ok) return capable;
  const guard =
    requireString(input.idempotencyKey, 'idempotencyKey') ??
    optionalId(input.documentId, 'documentId') ??
    optionalId(input.heldBackId, 'heldBackId') ??
    optionalText(input.note, 'note') ??
    optionalText(input.reasonCode, 'reasonCode') ??
    optionalText(input.assigneeUserId, 'assigneeUserId') ??
    optionalText(input.followUpOn, 'followUpOn') ??
    (typeof input.followUpOn === 'string' && input.followUpOn.trim() !== '' ? requireDate(input.followUpOn, 'followUpOn') : undefined);
  if (guard) return guard;
  if ((input.documentId === undefined) === (input.heldBackId === undefined)) {
    return err('invalid_input', { field: 'documentId', reason: 'name the invoice (documentId) for a new record, or the record to change (heldBackId)' });
  }
  if (input.reopen !== undefined && (typeof input.reopen !== 'boolean' || (input.reopen && input.heldBackId === undefined))) {
    return err('invalid_input', { field: 'reopen', reason: 'true, with the heldBackId of an ended record' });
  }
  if (input.amountMinor !== undefined && (!Number.isSafeInteger(input.amountMinor) || input.amountMinor <= 0)) {
    return err('invalid_input', { field: 'amountMinor', reason: 'a positive whole number of Rappen' });
  }
  if (typeof input.note === 'string' && input.note.trim().length > NOTE_MAX) return err('invalid_input', { field: 'note', maxLength: NOTE_MAX });

  const target = (input.heldBackId ?? input.documentId) as string;
  const key = JSON.stringify([target, input.idempotencyKey as string]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, 'record_held_back');
  if (replayed !== undefined) return replayed;

  return writeCase(ctx, key, 'record_held_back', () => {
    const before = input.heldBackId === undefined ? undefined : heldBackRows(ctx, { heldBackId: input.heldBackId })[0];
    if (input.heldBackId !== undefined) {
      if (before === undefined) return err('not_found', { heldBackId: input.heldBackId });
      if (before.state === 'settled' && input.reopen !== true) return err('already_settled', { heldBackId: input.heldBackId, outcome: before.outcome, reopenWith: 'reopen' });
      if (before.state === 'open' && input.reopen === true) return err('not_settled', { heldBackId: input.heldBackId });
    }
    const documentId = before?.documentId ?? (input.documentId as string);
    const invoice = issuedInvoice(ctx, documentId);
    if ('ok' in invoice) return invoice;

    const amountMinor = input.amountMinor ?? before?.amountMinor;
    if (amountMinor === undefined) return err('invalid_input', { field: 'amountMinor' });
    const reasonCode = input.reasonCode?.trim() ?? before?.reasonCode;
    const allowed = heldBackReasons(ctx);
    // A record keeps the reason it has, also when the list no longer offers it.
    if (reasonCode === undefined || (reasonCode !== before?.reasonCode && !allowed.includes(reasonCode))) {
      return err('unknown_reason', { field: 'reasonCode', allowed });
    }
    const assigneeUserId = changed(input.assigneeUserId, before?.assigneeUserId ?? null);
    if (assigneeUserId !== null && assigneeUserId !== before?.assigneeUserId) {
      // The person must be seated here now: a paused, lapsed or unanswered seat follows nothing up.
      const member = membersForNaming(ctx).find((m) => m.userId === assigneeUserId);
      if (member === undefined || member.status !== 'active') return err('unknown_person', { field: 'assigneeUserId', assigneeUserId });
    }
    const openMinor = invoiceOpenMinor(ctx, documentId);
    if (typeof openMinor !== 'number') return openMinor;
    if (openMinor <= 0) return err('nothing_open', { documentId, status: invoice.status });
    const others = heldBackRows(ctx, { documentId })
      .filter((r) => r.state === 'open' && r.heldBackId !== before?.heldBackId)
      .reduce((sum, r) => sum + r.amountMinor, 0);
    // An amount that starts to count now is checked: stated on this call, or on a record opened again. A note or a day can
    // still change after a part was paid.
    if ((input.amountMinor !== undefined || input.reopen === true) && others + amountMinor > openMinor) {
      return err('more_than_open', { documentId, amountMinor, openMinor, otherHeldBackMinor: others });
    }

    const heldBackId = before?.heldBackId ?? ctx.ids.next('hb');
    append(ctx, heldBackId, documentId, {
      amountMinor, reasonCode, assigneeUserId,
      note: changed(input.note, before?.note ?? null),
      followUpOn: changed(input.followUpOn, before?.followUpOn ?? null),
      state: 'open', outcome: null, settleNote: null,
    }, before === undefined ? 'held_back_recorded' : input.reopen === true ? 'held_back_reopened' : 'held_back_changed');
    return answer(ctx, heldBackId);
  });
}

export interface SettleHeldBackInput {
  heldBackId?: string;
  outcome?: string;
  note?: string;
  idempotencyKey?: string;
}

export function settleHeldBack(ctx: WorkspaceContext, input: SettleHeldBackInput): Result {
  const capable = ctx.capabilities.assert('dun');
  if (!capable.ok) return capable;
  const guard =
    requireString(input.heldBackId, 'heldBackId') ?? requireString(input.idempotencyKey, 'idempotencyKey') ?? optionalText(input.note, 'note');
  if (guard) return guard;
  if (!(HELD_BACK_OUTCOMES as readonly unknown[]).includes(input.outcome)) {
    return err('invalid_input', { field: 'outcome', allowed: [...HELD_BACK_OUTCOMES] });
  }
  if (typeof input.note === 'string' && input.note.trim().length > NOTE_MAX) return err('invalid_input', { field: 'note', maxLength: NOTE_MAX });
  const heldBackId = input.heldBackId as string;
  const key = JSON.stringify([heldBackId, input.idempotencyKey as string]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, 'settle_held_back');
  if (replayed !== undefined) return replayed;

  return writeCase(ctx, key, 'settle_held_back', () => {
    const before = heldBackRows(ctx, { heldBackId })[0];
    if (before === undefined) return err('not_found', { heldBackId });
    if (before.state === 'settled') return err('already_settled', { heldBackId, outcome: before.outcome });
    append(ctx, heldBackId, before.documentId, {
      ...before, state: 'settled', outcome: input.outcome as HeldBackOutcome, settleNote: changed(input.note, null),
    }, input.outcome === 'withdrawn' ? 'held_back_withdrawn' : 'held_back_settled');
    return answer(ctx, heldBackId);
  });
}

const LIST_STATES = ['open', 'settled', 'closed', 'all'] as const;

export function listHeldBack(ctx: WorkspaceContext, input: { documentId?: string; state?: string }): Result {
  const guard = optionalId(input.documentId, 'documentId');
  if (guard) return guard;
  const state = input.state ?? 'open';
  if (!(LIST_STATES as readonly string[]).includes(state)) return err('invalid_input', { field: 'state', allowed: [...LIST_STATES] });
  const all = views(ctx, heldBackRows(ctx, input.documentId === undefined ? {} : { documentId: input.documentId }));
  if (!Array.isArray(all)) return all;
  // Soonest follow-up first, the ones without a day last.
  const heldBack = all
    .filter((v) => state === 'all' || v.state === state)
    .sort((a, b) => (a.followUpOn ?? '9999-12-31').localeCompare(b.followUpOn ?? '9999-12-31'));
  if (input.documentId === undefined) return ok({ heldBack, state, reasons: heldBackReasons(ctx) });
  // For one invoice: how much is open on it, the most a new record can hold.
  const openMinor = invoiceOpenMinor(ctx, input.documentId);
  return typeof openMinor === 'number' ? ok({ heldBack, state, reasons: heldBackReasons(ctx), openMinor }) : openMinor;
}

/** The open records whose follow-up day has come, soonest first: what Pendenzen shows. */
export function heldBackDue(ctx: WorkspaceContext, today: string): HeldBackView[] {
  const due = heldBackRows(ctx).filter((r) => r.state === 'open' && r.followUpOn !== null && r.followUpOn <= today);
  const seen = views(ctx, due);
  if (!Array.isArray(seen)) throw new Error(`held back amounts unreadable: ${String((seen as { error?: unknown }).error)}`);
  return seen.filter((v) => v.state === 'open').sort((a, b) => (a.followUpOn as string).localeCompare(b.followUpOn as string));
}

export interface AcceptedOpen {
  documentId: string;
  number: string | null;
  customerName: string | null;
  currency: string;
  amountMinor: number;
  /** When the newest of its records was ended. */
  acceptedAt: string;
}

/** The invoices with an amount the company accepted and nothing has taken off yet, oldest first: what Pendenzen shows. */
export function acceptedStillOpen(ctx: WorkspaceContext): AcceptedOpen[] {
  const documentIds = invoicesWithAccepted(ctx);
  if (documentIds.size === 0) return [];
  const open = openByInvoice(ctx);
  if (!(open instanceof Map)) throw new Error(`open items unreadable: ${String((open as { error?: unknown }).error)}`);
  const left = acceptedNotBooked(ctx, (id) => openOnInvoice(open.get(id)));
  if (left.size === 0) return [];
  const seen = views(ctx, heldBackRows(ctx).filter((r) => r.outcome === 'accepted' && left.has(r.documentId)));
  if (!Array.isArray(seen)) throw new Error(`held back amounts unreadable: ${String((seen as { error?: unknown }).error)}`);
  const out = new Map<string, AcceptedOpen>();
  for (const v of seen) {
    const at = out.get(v.documentId)?.acceptedAt ?? '';
    out.set(v.documentId, {
      documentId: v.documentId, number: v.number, customerName: v.customerName, currency: v.currency,
      amountMinor: left.get(v.documentId) as number, acceptedAt: v.recordedAt > at ? v.recordedAt : at,
    });
  }
  return [...out.values()].sort((a, b) => a.acceptedAt.localeCompare(b.acceptedAt));
}
