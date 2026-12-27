/**
 * D343 (C00 §2d), MAY THIS CUSTOMER STILL ORDER: the one judgement every way a sales document comes into being asks.
 *
 * Two kinds of answer, kept apart:
 *   a STOP    a person decided it for this customer: a block (`customer_blocked`), an end day (`customer_inactive`), a
 *             pause (`customer_paused`). The document is refused until a reason is given (`contacts.override_standing`
 *             says who may give one).
 *   a NOTICE  the book worked it out: the customer is late (`customer_late`), the document takes them over their limit
 *             (`customer_over_limit`). Off by default; `warn` says it in the answer, `reason` asks for a reason first.
 *
 * Every reason that holds is named, never only the first. A credit note is never judged, nor a payment, a reminder, a
 * delivery or a migrated document: they end something, or record what happened.
 *
 * Every day is the book's own calendar day (`bookToday`, setting `time.zone`). Nothing here writes, except
 * `recordCustomerOverride`, which runs inside the transaction of the document it belongs to.
 */

import { erasedContactRefusal } from './erasedContacts.js';
import type { WorkspaceContext } from '../context.js';
import { isGovernedSeat } from '../access/capability.js';
import { automationFireOrigin } from '../access/accessWrite.js';
import { customerBalance, type OpenItem } from '../debtors/openItems.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { err, ok } from '../result.js';
import type { Err, Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { bookToday } from '../time/day.js';
import { resolveContactRef } from './contact.js';
import { exposureOf, type AddedAmount } from './customerExposure.js';
import { lastTakenBackAt } from './orderTrail.js';

export const OVERRIDE_STANDING_SETTING = 'contacts.override_standing';
export const BLOCK_REACH_SETTING = 'contacts.block_reach';
export const OVERRIDE_REASONS_SETTING = 'contacts.override_reasons';
export const LATE_NOTICE_SETTING = 'contacts.late_notice';
export const LATE_AFTER_SETTING = 'contacts.late_after_days';
export const LIMIT_NOTICE_SETTING = 'contacts.limit_notice';
export const LIMIT_APPROVAL_SETTING = 'contacts.limit_approval';

/** The reach of a block, each holding the one before it. */
export const BLOCK_SCOPES = ['orders', 'invoices', 'all'] as const;
export type BlockScope = (typeof BLOCK_SCOPES)[number];
/** The documents a customer can be stopped for. A credit note is not among them. */
export const JUDGED_DOCUMENTS = ['quote', 'order', 'invoice'] as const;
export type JudgedDocument = (typeof JUDGED_DOCUMENTS)[number];

export const isJudgedDocument = (type: unknown): type is JudgedDocument => (JUDGED_DOCUMENTS as readonly unknown[]).includes(type);
export const isBlockScope = (v: unknown): v is BlockScope => (BLOCK_SCOPES as readonly unknown[]).includes(v);

const STOPPED_BY: Readonly<Record<BlockScope, readonly JudgedDocument[]>> = {
  orders: ['order'],
  invoices: ['order', 'invoice'],
  all: ['quote', 'order', 'invoice'],
};

/**
 * In-process mark of a run nobody sits in front of (the recurring tick): late and over the limit are then told in the
 * answer and never ask for a reason. A `Symbol` key, so no JSON, MCP or REST input can carry it (the `ISSUE_DAY`
 * pattern); a block, an end day and a pause stop such a run as they stop a person.
 */
export const UNATTENDED: unique symbol = Symbol('till.sales.unattended');

export interface StandingRow {
  id: string;
  contact_id: string;
  block_scope: string | null;
  block_reason: string | null;
  blocked_by: string | null;
  blocked_at: string | null;
  active_until: string | null;
  paused_from: string | null;
  paused_to: string | null;
  remark: string | null;
  credit_limit_minor: number | null;
  updated_by: string | null;
  updated_at: string;
}

export function readStanding(ctx: WorkspaceContext, contactId: string): StandingRow | undefined {
  return ctx.store.db.prepare('SELECT * FROM contact_standing WHERE workspace_id = ? AND contact_id = ?').get(ctx.workspaceId, contactId) as StandingRow | undefined;
}

/** Whether a change of the standing opens something that is closed now (the agent dial asks). Unknown values count as opening. */
export function standingOpens(ctx: WorkspaceContext, contactId: string, input: Readonly<Record<string, unknown>>): boolean {
  const row = readStanding(ctx, resolveContactRef(ctx, contactId)?.id ?? contactId);
  if (row === undefined) return false;
  const rank = (scope: unknown): number => (isBlockScope(scope) ? BLOCK_SCOPES.indexOf(scope) : -1);
  if (input.blockScope !== undefined && rank(input.blockScope) < rank(row.block_scope)) return true;
  if (row.active_until !== null && input.activeUntil !== undefined && (typeof input.activeUntil !== 'string' || input.activeUntil > row.active_until)) return true;
  if (row.paused_from !== null && input.pausedFrom !== undefined && (typeof input.pausedFrom !== 'string' || input.pausedFrom > row.paused_from)) return true;
  return row.paused_to !== null && input.pausedTo !== undefined && (typeof input.pausedTo !== 'string' || input.pausedTo < row.paused_to);
}

/** Whether a limit is higher than the one in force; none is the highest. A call that names no limit is refused, not drafted. */
export function limitRises(ctx: WorkspaceContext, contactId: string, next: unknown): boolean {
  if (next === undefined) return false;
  const before = readStanding(ctx, resolveContactRef(ctx, contactId)?.id ?? contactId)?.credit_limit_minor ?? null;
  return before !== null && (typeof next !== 'number' || next > before);
}

/** One reason, by its code, with what a reader needs to understand it. */
export type StandingReason = { readonly code: string } & Readonly<Record<string, unknown>>;

/** The stops in force today for a document of this kind. */
export function stopsOf(row: StandingRow | undefined, document: JudgedDocument, today: string): StandingReason[] {
  if (row === undefined) return [];
  const out: StandingReason[] = [];
  if (isBlockScope(row.block_scope) && STOPPED_BY[row.block_scope].includes(document)) {
    out.push({ code: 'customer_blocked', scope: row.block_scope, reason: row.block_reason, since: row.blocked_at });
  }
  if (row.active_until !== null && today > row.active_until) {
    out.push({ code: 'customer_inactive', activeUntil: row.active_until, remark: row.remark });
  }
  if (row.paused_from !== null && row.paused_to !== null && today >= row.paused_from && today <= row.paused_to) {
    out.push({ code: 'customer_paused', pausedFrom: row.paused_from, pausedTo: row.paused_to, remark: row.remark });
  }
  return out;
}

type NoticeMode = 'off' | 'warn' | 'reason';
const modeOf = (ctx: WorkspaceContext, key: string): NoticeMode => getSetting<NoticeMode>(ctx, key);

/** How late the customer is, from the open items as they stand (A16). An invoice a credit note covers is not late. */
function lateOf(ctx: WorkspaceContext, contactId: string): StandingReason | null {
  const balance = customerBalance(ctx, { customerId: contactId });
  if (!balance.ok) return null;
  const after = getSetting<number>(ctx, LATE_AFTER_SETTING);
  const { items } = balance as unknown as { items: OpenItem[] };
  const late = items.filter((i) => i.kind === 'document' && i.overdue && i.daysOverdue > after && i.openMinor - i.creditedOpenMinor > 0);
  if (late.length === 0) return null;
  const documentIds = late.map((i) => i.documentId);
  // What is really late: an open credit note linked to one of these invoices comes off, at its own booked rate.
  const counted = [...late, ...items.filter((i) => i.creditedDocumentId !== null && documentIds.includes(i.creditedDocumentId))];
  return {
    code: 'customer_late',
    count: late.length,
    oldestDays: Math.max(...late.map((i) => i.daysOverdue)),
    openMinor: counted.reduce((n, i) => n + i.baseOpenMinor, 0),
    currency: baseCurrencyOf(ctx),
    documentIds,
  };
}

/**
 * What is past its due day today, in the base currency: every open invoice whose day has passed, less the open credit
 * notes linked to them (the figure of `lateOf` without the days of grace of `contacts.late_after`). Null when unreadable.
 */
export function overdueOf(ctx: WorkspaceContext, contactId: string): number | null {
  const balance = customerBalance(ctx, { customerId: contactId });
  if (!balance.ok) return null;
  const { items } = balance as unknown as { items: OpenItem[] };
  const late = items.filter((i) => i.kind === 'document' && i.overdue && i.openMinor - i.creditedOpenMinor > 0);
  const documentIds = late.map((i) => i.documentId);
  return [...late, ...items.filter((i) => i.creditedDocumentId !== null && documentIds.includes(i.creditedDocumentId))].reduce((n, i) => n + i.baseOpenMinor, 0);
}

/** Whether what stands plus this document passes the limit. A part nobody can convert is said, never guessed. */
function limitOf(ctx: WorkspaceContext, contactId: string, limitMinor: number, added: AddedAmount, ask: Pick<CustomerAsk, 'moment' | 'counted' | 'entity'>): StandingReason[] {
  // The draft that is judged stands beside the figure: what it bills above its order is in `added`.
  const exposure = exposureOf(ctx, contactId, ask.entity?.kind === 'document' ? ask.entity.id : undefined);
  if ('ok' in exposure) return [];
  const currency = exposure.baseCurrency;
  const documentMinor = added.minor ?? 0;
  const standsMinor = exposure.totalMinor - (ask.counted === true ? documentMinor : 0);
  const over = standsMinor + documentMinor - limitMinor;
  const out: StandingReason[] = [];
  // Issuing what an order already counts adds nothing and raises nothing. A new document says it even while it is empty.
  if (over > 0 && (documentMinor > 0 || ask.moment === 'new')) {
    out.push({ code: 'customer_over_limit', limitMinor, exposureMinor: standsMinor, documentMinor, overMinor: over, currency });
  }
  if (out.length === 0 && (added.minor === null || !exposure.complete)) {
    out.push({ code: 'customer_limit_incomplete', limitMinor, exposureMinor: standsMinor, documentConverted: added.minor !== null, currency, notConverted: exposure.notConverted });
  }
  return out;
}

export interface CustomerAsk {
  document: JudgedDocument;
  /** `new`: the document comes into being, or changes its customer. `finish`: a draft is issued, an order confirmed. */
  moment: 'new' | 'finish';
  /** What the document adds to what the customer owes; asked only when a limit is judged. */
  amount: () => AddedAmount;
  /** The work is already done, or nobody sits in front of it: late and limit are told and ask for nothing. */
  tellOnly?: boolean;
  /** What stands holds the amount already (a confirmed order that grew, judged after the write). */
  counted?: boolean;
  /** On `finish`: the document whose own accepted reason may still count. */
  entity?: { kind: 'document' | 'sales_order'; id: string };
}

export interface CustomerVerdict {
  /** What a person decided: refused without a reason. */
  stops: StandingReason[];
  /** What the book worked out and the setting wants a reason for. */
  asks: StandingReason[];
  /** What is only told. */
  tells: StandingReason[];
}

const NOTHING_TO_SAY: CustomerVerdict = { stops: [], asks: [], tells: [] };

/** The judgement. `contactId` is a live contact of this workspace. With no row and both notices off it reads one row. */
export function judgeCustomer(ctx: WorkspaceContext, contactId: string, ask: CustomerAsk): CustomerVerdict {
  const row = readStanding(ctx, contactId);
  const lateMode = ask.moment === 'new' ? modeOf(ctx, LATE_NOTICE_SETTING) : 'off';
  const limitMode = row?.credit_limit_minor == null ? 'off' : modeOf(ctx, LIMIT_NOTICE_SETTING);
  if (row === undefined && lateMode === 'off') return NOTHING_TO_SAY;

  let stops = stopsOf(row, ask.document, bookToday(ctx));
  if (ask.moment === 'finish') {
    // A draft stays finishable when the customer is only paused or no longer active: only a block asks again, unless
    // the reason that let this very document through is younger than the block.
    stops = getSetting<string>(ctx, BLOCK_REACH_SETTING) === 'new_only' ? [] : stops.filter((s) => s.code === 'customer_blocked');
    if (stops.length > 0 && ask.entity !== undefined && blockAnswered(ctx, contactId, ask.entity, row?.blocked_at ?? null)) stops = [];
  }
  const asks: StandingReason[] = [];
  const tells: StandingReason[] = [];
  const sort = (mode: NoticeMode, reason: StandingReason) => (mode === 'reason' && ask.tellOnly !== true && reason.code !== 'customer_limit_incomplete' ? asks : tells).push(reason);
  if (lateMode !== 'off') {
    const late = lateOf(ctx, contactId);
    if (late !== null) sort(lateMode, late);
  }
  if (limitMode !== 'off') {
    const added = ask.amount();
    for (const reason of limitOf(ctx, contactId, row?.credit_limit_minor as number, added, ask)) {
      const answered = ask.moment === 'finish' && ask.entity !== undefined && reason.code === 'customer_over_limit' && limitAnswered(ctx, contactId, ask.entity, reason.overMinor as number);
      if (answered) tells.push(reason);
      else sort(limitMode, reason);
    }
  }
  return { stops, asks, tells };
}

type Entity = NonNullable<CustomerAsk['entity']>;

/**
 * The reasons accepted for this very document ABOUT THIS CUSTOMER: a draft that moved to another one answers anew, and so
 * does an order whose confirmation was taken back (US-D03.56): the reasons up to then stay on record and count no more.
 */
function answersFor(ctx: WorkspaceContext, contactId: string, entity: Entity, code: string): { over_minor: number | null; actor: string | null; at: string }[] {
  const rows = ctx.store.db
    .prepare('SELECT codes, over_minor, actor, at FROM customer_override WHERE workspace_id = ? AND entity_kind = ? AND entity_id = ? AND contact_id = ?')
    .all(ctx.workspaceId, entity.kind, entity.id, contactId) as { codes: string; over_minor: number | null; actor: string | null; at: string }[];
  const spent = entity.kind === 'sales_order' ? lastTakenBackAt(ctx, entity.id) : null;
  return rows.filter((r) => (spent === null || r.at > spent) && (JSON.parse(r.codes) as string[]).includes(code));
}

/** A block is answered by a reason given since it was set, by somebody whose reason would still count today. */
function blockAnswered(ctx: WorkspaceContext, contactId: string, entity: Entity, since: string | null): boolean {
  const rule = getSetting<string>(ctx, OVERRIDE_STANDING_SETTING);
  if (rule === 'never') return false;
  return answersFor(ctx, contactId, entity, 'customer_blocked').some((r) => (since === null || r.at >= since) && (rule !== 'person' || (r.actor !== null && !isGovernedSeat(ctx.store, r.actor))));
}

/**
 * A limit is answered for the amount over it that the reason was given for, and never for more: a limit lowered since,
 * other debt that grew, a dearer document ask again, as a newer block does.
 */
function limitAnswered(ctx: WorkspaceContext, contactId: string, entity: Entity, overMinor: number): boolean {
  return answersFor(ctx, contactId, entity, 'customer_over_limit').some((r) => r.over_minor !== null && overMinor <= r.over_minor);
}

/** Who may go past a stop here: anyone with a reason, only a person, or nobody. */
export function overrideRefusal(ctx: WorkspaceContext): 'never' | 'person_only' | null {
  const rule = getSetting<string>(ctx, OVERRIDE_STANDING_SETTING);
  if (rule === 'never') return 'never';
  if (rule === 'person' && (automationFireOrigin() !== null || isGovernedSeat(ctx.store, ctx.actor))) return 'person_only';
  return null;
}

/** The reasons the company offers for going past a block or a pause, in its order. A page offers them; any words are kept. */
export function overrideReasons(ctx: WorkspaceContext): string[] {
  return [...new Set(String(getSetting<string>(ctx, OVERRIDE_REASONS_SETTING) ?? '').split(',').map((s) => s.trim()).filter((s) => s !== ''))];
}

/** The refusal that names every reason. `overrideWith` is absent where no reason helps. */
export function standingRefusal(ctx: WorkspaceContext, contactId: string, reasons: readonly StandingReason[], overrideWith: string): Err {
  const stopped = reasons.some((r) => STOP_CODES.has(r.code));
  const closed = stopped ? overrideRefusal(ctx) : null;
  return err((reasons[0] as StandingReason).code, {
    field: 'contactId',
    contactId,
    warning: closed === null,
    ...(closed === null ? { overrideWith } : { override: closed, setting: OVERRIDE_STANDING_SETTING }),
    reasons: reasons.map((r) => ({ ...r })),
  }) as Err;
}

const STOP_CODES: ReadonlySet<string> = new Set(['customer_blocked', 'customer_inactive', 'customer_paused']);

/** What a caller writes down once its document exists: the reasons that were answered, and the notices to pass on. */
export interface StandingPass {
  codes: string[];
  reason: string | null;
  amountMinor: number | null;
  /** How much over the limit the reason accepted; null when the limit was not among the reasons. */
  overMinor: number | null;
  warnings: Record<string, unknown>[];
}

/** Write an accepted reason down: its own row, the contact's timeline and the audit trail, in the document's transaction. */
export function recordCustomerOverride(ctx: WorkspaceContext, input: { contactId: string; kind: 'document' | 'sales_order'; id: string; label: string; pass: StandingPass | null }): void {
  const { pass } = input;
  if (pass === null || pass.codes.length === 0 || pass.reason === null) return;
  const at = ctx.clock.now();
  ctx.store.db
    .prepare('INSERT INTO customer_override (id, workspace_id, contact_id, entity_kind, entity_id, codes, amount_minor, over_minor, reason, actor, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(ctx.ids.next('custoverride'), ctx.workspaceId, input.contactId, input.kind, input.id, JSON.stringify(pass.codes), pass.amountMinor, pass.overMinor, pass.reason, ctx.actor, at);
  noteOnTimeline(ctx, input.contactId, `${input.label} trotz ${pass.codes.map((c) => REASON_WORDS[c] ?? c).join(', ')}. Grund: ${pass.reason}`, at);
  ctx.audit.record({ entityKind: input.kind, entityId: input.id, action: 'customer_standing_override', actor: ctx.actor, at });
}

/** The reasons in the words of the contact's timeline (stored text, German like the archived override's). */
const REASON_WORDS: Readonly<Record<string, string>> = {
  customer_blocked: 'Sperre',
  customer_inactive: 'Kunde nicht mehr aktiv',
  customer_paused: 'Pause',
  customer_late: 'überfälliger Rechnungen',
  customer_over_limit: 'überschrittener Kreditlimite',
};

/** One note on the contact's timeline (OP5): who and when come with the row. */
export function noteOnTimeline(ctx: WorkspaceContext, contactId: string, body: string, at: string): void {
  ctx.store.db
    .prepare(
      `INSERT INTO contact_activity (id, workspace_id, contact_id, deal_id, kind, body, occurred_at, user_id, created_at)
       VALUES (?, ?, ?, NULL, 'note', ?, ?, ?, ?)`,
    )
    .run(ctx.ids.next('activity'), ctx.workspaceId, contactId, body, at, ctx.actor, at);
}

/**
 * The second question, when a draft is issued or an order confirmed. A reason alone answers other questions on those
 * calls (a price that differs from the order, more than the free stock), so going past the customer's own state needs
 * `overrideCustomer: true` beside it. Call it under the write lock, before the first write.
 */
export function finishGuard(
  ctx: WorkspaceContext,
  input: { contactId: string; ask: Omit<CustomerAsk, 'moment'>; overrideCustomer: unknown; overrideReason: unknown },
): { refusal: Result } | { pass: StandingPass | null } {
  // US-C00.6: a draft that still names an erased contact is never finished, whatever reason comes with it.
  const erased = erasedContactRefusal(ctx, input.contactId);
  if (erased !== null) return { refusal: erased };
  let amountMinor: number | null = null;
  const verdict = judgeCustomer(ctx, input.contactId, {
    ...input.ask,
    moment: 'finish',
    amount: () => {
      const added = input.ask.amount();
      amountMinor = added.minor;
      return added;
    },
  });
  const needs = [...verdict.stops, ...verdict.asks];
  if (needs.length === 0 && verdict.tells.length === 0) return { pass: null };
  const reason = typeof input.overrideReason === 'string' ? input.overrideReason.trim() : '';
  if (needs.length > 0 && (input.overrideCustomer !== true || reason === '' || (verdict.stops.length > 0 && overrideRefusal(ctx) !== null))) {
    return { refusal: standingRefusal(ctx, input.contactId, needs, 'overrideCustomer, overrideReason') };
  }
  if (reason.length > REASON_MAX) return { refusal: err('invalid_input', { field: 'overrideReason', maxLength: REASON_MAX }) };
  return { pass: passOf(needs, verdict.tells, needs.length > 0 ? reason : null, amountMinor) };
}

/** The longest reason or remark kept beside a customer. */
export const REASON_MAX = 500;

export function passOf(needs: readonly StandingReason[], tells: readonly StandingReason[], reason: string | null, amountMinor: number | null): StandingPass {
  return {
    codes: needs.map((n) => n.code),
    reason,
    amountMinor,
    overMinor: (needs.find((n) => n.code === 'customer_over_limit')?.overMinor as number | undefined) ?? null,
    warnings: [...needs.map((n) => ({ ...n, overrideReason: reason })), ...tells.map((x) => ({ ...x }))],
  };
}

/** What stands about a contact, for a reader. */
export function standingView(row: StandingRow | undefined, today: string): Record<string, unknown> {
  const blocked = isBlockScope(row?.block_scope);
  const inactive = row?.active_until != null && today > row.active_until;
  const paused = row?.paused_from != null && row.paused_to != null && today >= row.paused_from && today <= row.paused_to;
  return {
    block: blocked ? { scope: row?.block_scope, reason: row?.block_reason ?? null, by: row?.blocked_by ?? null, at: row?.blocked_at ?? null } : null,
    activeUntil: row?.active_until ?? null,
    pausedFrom: row?.paused_from ?? null,
    pausedTo: row?.paused_to ?? null,
    remark: row?.remark ?? null,
    creditLimitMinor: row?.credit_limit_minor ?? null,
    state: blocked ? 'blocked' : inactive ? 'inactive' : paused ? 'paused' : 'active',
  };
}

/**
 * `contacts_standing`: the fields, the limit that waits for a second person, and, with `documentType`, exactly what a
 * new document of that kind would be answered now (the same judgement, so a page that asks first never says something
 * else than the save). `amountMinor` is that document's gross amount in the base currency.
 */
export function customerStanding(ctx: WorkspaceContext, input: { contactId: string; documentType?: string; amountMinor?: number; salesOrderId?: string }): Result {
  if (input.documentType !== undefined && !isJudgedDocument(input.documentType)) return err('invalid_input', { field: 'documentType', allowed: [...JUDGED_DOCUMENTS] });
  if (input.amountMinor !== undefined && (!Number.isSafeInteger(input.amountMinor) || input.amountMinor < 0)) return err('invalid_input', { field: 'amountMinor' });
  const contact = resolveContactRef(ctx, input.contactId);
  if (contact === null || contact.name === null) return err('not_found', { contactId: input.contactId });
  const waiting = ctx.store.db
    .prepare("SELECT id, before_minor, limit_minor, reason, asked_by, asked_at FROM contact_limit_change WHERE workspace_id = ? AND contact_id = ? AND status = 'pending'")
    .get(ctx.workspaceId, contact.id) as { id: string; before_minor: number | null; limit_minor: number | null; reason: string | null; asked_by: string; asked_at: string } | undefined;
  const answer: Record<string, unknown> = {
    contactId: contact.id,
    mergedFrom: contact.mergedFrom,
    baseCurrency: baseCurrencyOf(ctx),
    ...standingView(readStanding(ctx, contact.id), bookToday(ctx)),
    overdueMinor: overdueOf(ctx, contact.id),
    limitWaiting: waiting === undefined ? null : { requestId: waiting.id, beforeMinor: waiting.before_minor, limitMinor: waiting.limit_minor, reason: waiting.reason, askedBy: waiting.asked_by, askedAt: waiting.asked_at },
  };
  if (input.salesOrderId !== undefined && (typeof input.salesOrderId !== 'string' || input.documentType !== 'order')) return err('invalid_input', { field: 'salesOrderId', reason: 'names a draft order: send documentType order with it' });
  if (input.documentType === undefined) return ok(answer);
  // With a draft order named, the question is the one its confirmation asks: a reason already given for this very order
  // since the block still counts, and `contacts.block_reach` decides whether a draft from before the block is reached.
  if (input.salesOrderId !== undefined) {
    const order = ctx.store.db.prepare('SELECT contact_id FROM sales_order WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, input.salesOrderId) as { contact_id: string | null } | undefined;
    if (order === undefined || order.contact_id === null || resolveContactRef(ctx, order.contact_id)?.id !== contact.id) return err('not_found', { salesOrderId: input.salesOrderId });
  }
  const verdict = judgeCustomer(ctx, contact.id, {
    document: input.documentType,
    moment: input.salesOrderId === undefined ? 'new' : 'finish',
    amount: () => ({ minor: input.amountMinor ?? 0 }),
    ...(input.salesOrderId === undefined ? {} : { entity: { kind: 'sales_order' as const, id: input.salesOrderId } }),
  });
  const closed = verdict.stops.length > 0 ? overrideRefusal(ctx) : null;
  return ok({
    ...answer,
    newDocument: {
      documentType: input.documentType,
      refused: verdict.stops.length > 0 && closed !== null,
      needsReason: closed === null && verdict.stops.length + verdict.asks.length > 0,
      ...(closed !== null ? { override: closed } : {}),
      ...(closed === null && verdict.stops.length + verdict.asks.length > 0 ? { overrideReasons: overrideReasons(ctx) } : {}),
      reasons: [...verdict.stops, ...verdict.asks, ...verdict.tells],
    },
  });
}
