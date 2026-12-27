/**
 * D343 (C00 §2d), the only writers of what stands about a customer: the block and the days (`setCustomerStanding`), the
 * credit limit (`setCreditLimit`, `decideCreditLimit`), and what a contact merge and an erasure do with them.
 *
 * Absent means «leave it», null means «take it away». Every change is one row on the contact's timeline with who and
 * when, and one audit record; a call that changes nothing writes nothing.
 */

import type { WorkspaceContext } from '../context.js';
import { isGovernedSeat, samePerson } from '../access/capability.js';
import { automationFireOrigin } from '../access/accessWrite.js';
import { fourEyesOn } from '../access/fourEyes.js';
import { err, ok } from '../result.js';
import type { Result } from '../result.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { bookToday, isCalendarDay } from '../time/day.js';
import { resolveContactRef } from './contact.js';
import { BLOCK_SCOPES, isBlockScope, LIMIT_APPROVAL_SETTING, noteOnTimeline, readStanding, REASON_MAX, standingView, type StandingRow } from './customerStanding.js';

interface ContactState {
  id: string;
  merged_into_id: string | null;
}

/** The live contact a write names, or its refusal: a merged one is refused naming the survivor (US-C00.4). */
function liveContact(ctx: WorkspaceContext, contactId: unknown): ContactState | Result {
  if (typeof contactId !== 'string' || contactId.length === 0) return err('invalid_input', { field: 'contactId' });
  const row = ctx.store.db.prepare('SELECT id, merged_into_id FROM contact WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, contactId) as ContactState | undefined;
  if (row === undefined) return err('not_found', { contactId });
  if (row.merged_into_id !== null) return err('contact_merged', { contactId, survivorId: resolveContactRef(ctx, contactId)?.id });
  return row;
}

type Fields = Omit<StandingRow, 'id' | 'contact_id' | 'updated_by' | 'updated_at'>;

/** THE one write of the row: made when the first thing is said about a customer. */
function writeStanding(ctx: WorkspaceContext, contactId: string, fields: Partial<Fields>, at: string): void {
  const names = Object.keys(fields) as (keyof Fields)[];
  if (names.length === 0) return;
  if (readStanding(ctx, contactId) === undefined) {
    ctx.store.db.prepare('INSERT INTO contact_standing (id, workspace_id, contact_id, updated_at) VALUES (?, ?, ?, ?)').run(ctx.ids.next('standing'), ctx.workspaceId, contactId, at);
  }
  ctx.store.db
    .prepare(`UPDATE contact_standing SET ${names.map((n) => `${n} = ?`).join(', ')}, updated_by = ?, updated_at = ? WHERE workspace_id = ? AND contact_id = ?`)
    .run(...names.map((n) => fields[n] ?? null), ctx.actor, at, ctx.workspaceId, contactId);
}

function keyed(ctx: WorkspaceContext, key: string | undefined, verb: string, run: () => Result): Result {
  if (typeof key !== 'string' || key.length === 0) return ctx.store.tx(run);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, verb);
  if (replayed !== undefined) return replayed;
  // A refusal is thrown out of the memo, so the same key works once its cause is gone.
  try {
    return ctx.store.rememberIdempotent(ctx.workspaceId, key, verb, () => {
      const res = run();
      if (!res.ok) throw new Refused(res);
      return res;
    });
  } catch (e) {
    if (e instanceof Refused) return e.result;
    throw e;
  }
}

class Refused extends Error {
  constructor(readonly result: Result) {
    super('refused');
  }
}

const SCOPE_WORDS: Readonly<Record<string, string>> = { orders: 'neue Aufträge', invoices: 'neue Aufträge und Rechnungen', all: 'alle neuen Belege' };
const dayWords = (iso: string): string => `${iso.slice(8, 10)}.${iso.slice(5, 7)}.${iso.slice(0, 4)}`;

export interface SetStandingInput {
  contactId: string;
  /** orders | invoices | all; null lifts the block. */
  blockScope?: string | null;
  /** Required with a block. When a block is lifted: why, kept on the timeline. */
  blockReason?: string | null;
  activeUntil?: string | null;
  pausedFrom?: string | null;
  pausedTo?: string | null;
  remark?: string | null;
  idempotencyKey?: string;
}

/** `contacts_set_standing`: block a customer, end or pause them, with a remark. */
export function setCustomerStanding(ctx: WorkspaceContext, input: SetStandingInput): Result {
  return keyed(ctx, input.idempotencyKey, 'contacts_set_standing', () => {
    const contact = liveContact(ctx, input.contactId);
    if ('ok' in contact) return contact;
    const before = readStanding(ctx, contact.id);
    const at = ctx.clock.now();
    const next: Partial<Fields> = {};
    const said: string[] = [];
    const acts: string[] = [];

    for (const [field, value] of [['blockReason', input.blockReason], ['remark', input.remark]] as const) {
      if (value === undefined || value === null) continue;
      if (typeof value !== 'string') return err('invalid_input', { field, reason: 'a text' });
      if (value.trim().length > REASON_MAX) return err('invalid_input', { field, maxLength: REASON_MAX });
    }
    for (const [field, value] of [['activeUntil', input.activeUntil], ['pausedFrom', input.pausedFrom], ['pausedTo', input.pausedTo]] as const) {
      if (value === undefined || value === null) continue;
      if (typeof value !== 'string' || !isCalendarDay(value)) return err('invalid_input', { field, reason: 'a calendar day (YYYY-MM-DD)' });
    }

    const reason = typeof input.blockReason === 'string' ? input.blockReason.trim() : '';
    const blocked = before?.block_scope ?? null;
    if (input.blockScope !== undefined && input.blockScope !== null) {
      if (!isBlockScope(input.blockScope)) return err('invalid_input', { field: 'blockScope', allowed: [...BLOCK_SCOPES] });
      const why = reason !== '' ? reason : input.blockScope === blocked ? (before?.block_reason ?? '') : '';
      if (why === '') return err('block_reason_required', { field: 'blockReason', contactId: contact.id });
      if (input.blockScope !== blocked || why !== before?.block_reason) {
        Object.assign(next, { block_scope: input.blockScope, block_reason: why, blocked_by: ctx.actor, blocked_at: at });
        said.push(`Gesperrt für ${SCOPE_WORDS[input.blockScope]}. Grund: ${why}`);
        acts.push('customer_block');
      }
    } else if (input.blockScope === null && blocked !== null) {
      Object.assign(next, { block_scope: null, block_reason: null, blocked_by: null, blocked_at: null });
      said.push(`Sperre aufgehoben${reason === '' ? '' : `. Grund: ${reason}`}`);
      acts.push('customer_unblock');
    } else if (input.blockScope === undefined && reason !== '') {
      return err('invalid_input', { field: 'blockScope', reason: 'a reason belongs to a block', allowed: [...BLOCK_SCOPES] });
    }

    const days: Partial<Fields> = {};
    if (input.activeUntil !== undefined && input.activeUntil !== (before?.active_until ?? null)) {
      days.active_until = input.activeUntil;
      said.push(input.activeUntil === null ? 'Wieder ohne Enddatum aktiv' : `Aktiv bis ${dayWords(input.activeUntil)}`);
    }
    const from = input.pausedFrom !== undefined ? input.pausedFrom : (before?.paused_from ?? null);
    const to = input.pausedTo !== undefined ? input.pausedTo : (before?.paused_to ?? null);
    if (from !== (before?.paused_from ?? null) || to !== (before?.paused_to ?? null)) {
      if ((from === null) !== (to === null)) return err('invalid_input', { field: from === null ? 'pausedFrom' : 'pausedTo', reason: 'a pause has a first and a last day' });
      if (from !== null && to !== null && to < from) return err('invalid_input', { field: 'pausedTo', reason: 'the last day is before the first' });
      days.paused_from = from;
      days.paused_to = to;
      said.push(from === null || to === null ? 'Pause aufgehoben' : `Pausiert vom ${dayWords(from)} bis ${dayWords(to)}`);
    }
    const remark = input.remark === undefined ? undefined : input.remark === null || input.remark.trim() === '' ? null : input.remark.trim();
    if (remark !== undefined && remark !== (before?.remark ?? null)) {
      days.remark = remark;
      if (remark !== null) said.push(`Bemerkung: ${remark}`);
    }
    if (Object.keys(days).length > 0) acts.push('customer_days');
    Object.assign(next, days);

    if (Object.keys(next).length > 0) {
      writeStanding(ctx, contact.id, next, at);
      if (said.length > 0) noteOnTimeline(ctx, contact.id, said.join('. '), at);
      for (const action of acts) ctx.audit.record({ entityKind: 'contact', entityId: contact.id, action, actor: ctx.actor, at });
    }
    return ok({ contactId: contact.id, changed: Object.keys(next).length > 0, ...standingView(readStanding(ctx, contact.id), bookToday(ctx, at)) });
  });
}

/** No limit is the highest limit there is. */
const isHigher = (next: number | null, before: number | null): boolean => (before === null ? false : next === null || next > before);

const money = (ctx: WorkspaceContext, minor: number | null): string =>
  minor === null ? 'ohne Limite' : `${baseCurrencyOf(ctx)} ${Math.trunc(minor / 100).toString().replace(/\B(?=(\d{3})+(?!\d))/g, "'")}.${String(minor % 100).padStart(2, '0')}`;

/**
 * What waits for a second person and was asked by somebody else is not an agent's or a rule's to take back, neither by
 * naming the limit in force nor by asking for another one: a person decides it, or withdraws it.
 */
function waitingForPeople(ctx: WorkspaceContext, contactId: string): Result | null {
  if (automationFireOrigin() === null && !isGovernedSeat(ctx.store, ctx.actor)) return null;
  const waiting = ctx.store.db.prepare("SELECT id, limit_minor, asked_by FROM contact_limit_change WHERE workspace_id = ? AND contact_id = ? AND status = 'pending'").get(ctx.workspaceId, contactId) as
    | { id: string; limit_minor: number | null; asked_by: string }
    | undefined;
  if (waiting === undefined || (waiting.asked_by === ctx.actor && automationFireOrigin() === null)) return null;
  return err('limit_request_waiting', { contactId, requestId: waiting.id, limitMinor: waiting.limit_minor, hint: 'a person asked for this limit; a person decides or withdraws it' });
}

/** Take a waiting request back: a newer word about the same limit stands instead. */
function withdrawWaiting(ctx: WorkspaceContext, contactId: string, at: string, note: string): number {
  return ctx.store.db
    .prepare("UPDATE contact_limit_change SET status = 'withdrawn', decided_by = ?, decided_at = ?, note = ? WHERE workspace_id = ? AND contact_id = ? AND status = 'pending'")
    .run(ctx.actor, at, note, ctx.workspaceId, contactId).changes;
}

/**
 * `contacts_set_credit_limit`: a limit in the base currency, null for none. It counts at once, unless
 * `contacts.limit_approval` asks for a second person and it is higher than the one in force: then it waits as a request
 * and the limit in force stands.
 */
export function setCreditLimit(ctx: WorkspaceContext, input: { contactId: string; limitMinor: number | null; reason?: string; idempotencyKey?: string }): Result {
  return keyed(ctx, input.idempotencyKey, 'contacts_set_credit_limit', () => {
    const contact = liveContact(ctx, input.contactId);
    if ('ok' in contact) return contact;
    const next = input.limitMinor;
    if (next !== null && (!Number.isSafeInteger(next) || next < 0)) return err('invalid_input', { field: 'limitMinor', reason: 'whole Rappen from 0, or null for no limit' });
    if (input.reason !== undefined && input.reason !== null && (typeof input.reason !== 'string' || input.reason.trim().length > REASON_MAX)) return err('invalid_input', { field: 'reason', maxLength: REASON_MAX });
    const reason = typeof input.reason === 'string' && input.reason.trim() !== '' ? input.reason.trim() : null;
    const waiting = waitingForPeople(ctx, contact.id);
    if (waiting !== null) return waiting;
    const before = readStanding(ctx, contact.id)?.credit_limit_minor ?? null;
    const at = ctx.clock.now();
    const why = reason === null ? '' : `. Grund: ${reason}`;

    if (next === before) {
      // Saying the limit in force again takes a waiting request back, and is no change otherwise.
      const withdrawn = withdrawWaiting(ctx, contact.id, at, 'the limit in force was confirmed');
      if (withdrawn > 0) ctx.audit.record({ entityKind: 'contact', entityId: contact.id, action: 'credit_limit_withdraw', actor: ctx.actor, at });
      return ok({ contactId: contact.id, changed: false, creditLimitMinor: before, waiting: false, requestId: null });
    }
    const waits = isHigher(next, before) && fourEyesOn(ctx, 'credit_limit');
    withdrawWaiting(ctx, contact.id, at, 'a newer limit was named');
    const id = ctx.ids.next('limitchange');
    ctx.store.db
      .prepare('INSERT INTO contact_limit_change (id, workspace_id, contact_id, before_minor, limit_minor, status, reason, asked_by, asked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, ctx.workspaceId, contact.id, before, next, waits ? 'pending' : 'applied', reason, ctx.actor, at);
    if (waits) {
      noteOnTimeline(ctx, contact.id, `Höhere Kreditlimite beantragt: ${money(ctx, before)} auf ${money(ctx, next)}${why}`, at);
      ctx.audit.record({ entityKind: 'contact', entityId: contact.id, action: 'credit_limit_ask', actor: ctx.actor, at });
      return ok({ contactId: contact.id, changed: false, creditLimitMinor: before, waiting: true, requestId: id, limitMinor: next });
    }
    writeStanding(ctx, contact.id, { credit_limit_minor: next }, at);
    noteOnTimeline(ctx, contact.id, `Kreditlimite: ${money(ctx, before)} auf ${money(ctx, next)}${why}`, at);
    ctx.audit.record({ entityKind: 'contact', entityId: contact.id, action: 'credit_limit_set', actor: ctx.actor, at });
    return ok({ contactId: contact.id, changed: true, creditLimitMinor: next, waiting: false, requestId: null });
  });
}

/**
 * `contacts_decide_credit_limit`: a second person agrees to a waiting limit or refuses it. The person who asked never
 * decides (a personal token counts as its owner), nor does an agent seat or a rule. Judged by the request, not by the
 * setting of the moment: a request exists only because the rule was on when it was made, so switching the rule off
 * never lets the asker through. One guarded statement, so two decisions write one.
 */
export function decideCreditLimit(ctx: WorkspaceContext, input: { requestId: string; decision: string; note?: string; idempotencyKey?: string }): Result {
  return keyed(ctx, input.idempotencyKey, 'contacts_decide_credit_limit', () => {
    if (typeof input.requestId !== 'string' || input.requestId.length === 0) return err('invalid_input', { field: 'requestId' });
    if (input.decision !== 'accept' && input.decision !== 'reject') return err('invalid_input', { field: 'decision', allowed: ['accept', 'reject'] });
    if (input.note !== undefined && input.note !== null && (typeof input.note !== 'string' || input.note.trim().length > REASON_MAX)) return err('invalid_input', { field: 'note', maxLength: REASON_MAX });
    const row = ctx.store.db.prepare('SELECT * FROM contact_limit_change WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, input.requestId) as
      | { id: string; contact_id: string; before_minor: number | null; limit_minor: number | null; status: string; asked_by: string }
      | undefined;
    if (row === undefined) return err('not_found', { requestId: input.requestId });
    if (row.status !== 'pending') return err('limit_request_decided', { requestId: row.id, status: row.status });
    if (automationFireOrigin() !== null || isGovernedSeat(ctx.store, ctx.actor)) {
      return err('agent_cannot_approve', { requestId: row.id, hint: 'an agent may ask for a limit; a person agrees to it' });
    }
    if (samePerson(ctx.store, ctx.workspaceId, row.asked_by, ctx.actor)) {
      return err('approval_by_submitter', { requestId: row.id, setting: LIMIT_APPROVAL_SETTING, hint: 'another person decides this limit' });
    }
    const at = ctx.clock.now();
    const note = typeof input.note === 'string' && input.note.trim() !== '' ? input.note.trim() : null;
    const status = input.decision === 'accept' ? 'accepted' : 'rejected';
    const moved = ctx.store.db
      .prepare("UPDATE contact_limit_change SET status = ?, decided_by = ?, decided_at = ?, note = ? WHERE workspace_id = ? AND id = ? AND status = 'pending'")
      .run(status, ctx.actor, at, note, ctx.workspaceId, row.id).changes;
    if (moved !== 1) return err('limit_request_decided', { requestId: row.id });
    if (status === 'accepted') writeStanding(ctx, row.contact_id, { credit_limit_minor: row.limit_minor }, at);
    noteOnTimeline(ctx, row.contact_id, `Kreditlimite ${money(ctx, row.limit_minor)} ${status === 'accepted' ? 'freigegeben' : 'abgelehnt'}${note === null ? '' : `. ${note}`}`, at);
    ctx.audit.record({ entityKind: 'contact', entityId: row.contact_id, action: status === 'accepted' ? 'credit_limit_accept' : 'credit_limit_reject', actor: ctx.actor, at });
    return ok({ requestId: row.id, contactId: row.contact_id, status, creditLimitMinor: readStanding(ctx, row.contact_id)?.credit_limit_minor ?? null });
  });
}

/**
 * What a contact merge does (US-C00.4), inside its transaction: the survivor takes the stricter block and the lower
 * limit, so a merge never opens what somebody closed. Its own days and remark stay; the duplicate's are answered when
 * they differ. A request the duplicate waits with is withdrawn: it was asked about another figure. A block that comes
 * over is as old as the merge: a reason somebody gave the survivor before never knew it.
 */
export function mergeStanding(ctx: WorkspaceContext, sourceId: string, targetId: string): { block: 'source' | null; creditLimit: 'source' | null; daysNotMoved: Record<string, unknown> | null } {
  const source = readStanding(ctx, sourceId);
  const at = ctx.clock.now();
  withdrawWaiting(ctx, sourceId, at, 'the contact was merged into another');
  if (source === undefined) return { block: null, creditLimit: null, daysNotMoved: null };
  const target = readStanding(ctx, targetId);
  const rank = (scope: string | null | undefined): number => (isBlockScope(scope) ? BLOCK_SCOPES.indexOf(scope) : -1);
  const next: Partial<Fields> = {};
  const block = rank(source.block_scope) > rank(target?.block_scope);
  if (block) Object.assign(next, { block_scope: source.block_scope, block_reason: source.block_reason, blocked_by: source.blocked_by, blocked_at: at });
  const limit = source.credit_limit_minor !== null && isHigher(target?.credit_limit_minor ?? null, source.credit_limit_minor);
  if (limit) {
    next.credit_limit_minor = source.credit_limit_minor;
    // A request the survivor waits with was asked against its own former limit.
    withdrawWaiting(ctx, targetId, at, 'a merge brought a lower limit');
    ctx.store.db
      .prepare("INSERT INTO contact_limit_change (id, workspace_id, contact_id, before_minor, limit_minor, status, asked_by, asked_at, note) VALUES (?, ?, ?, ?, ?, 'applied', ?, ?, 'merge')")
      .run(ctx.ids.next('limitchange'), ctx.workspaceId, targetId, target?.credit_limit_minor ?? null, source.credit_limit_minor, ctx.actor, at);
  }
  writeStanding(ctx, targetId, next, at);
  const days = { activeUntil: source.active_until, pausedFrom: source.paused_from, pausedTo: source.paused_to, remark: source.remark };
  const own = { activeUntil: target?.active_until ?? null, pausedFrom: target?.paused_from ?? null, pausedTo: target?.paused_to ?? null, remark: target?.remark ?? null };
  const differs = Object.values(days).some((v) => v !== null) && JSON.stringify(days) !== JSON.stringify(own);
  return { block: block ? 'source' : null, creditLimit: limit ? 'source' : null, daysNotMoved: differs ? days : null };
}
