/**
 * D03 US-D03.43 (D350): what was taken of an agreement, and whether more may be. The leaf that `salesAgreements.ts` and
 * `salesOrders.ts` share, so a call-off and a later change of its order are judged by one rule.
 *
 * What is taken is never stored: it is the quantity on every order line that names the agreement's line, its order not
 * cancelled, counted in the agreement's unit as an exact fraction. So a cancelled or shortened order gives its quantity
 * back by itself. A draft counts, or two drafts would take the same rest. Goods that come back later were taken.
 */
import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Result } from '../result.js';
import { appendAuditLog } from '../ledger/auditLog.js';
import { getSetting } from '../settings/settings.js';
import { bookToday } from '../time/day.js';
import { liftOnce } from './companyRuleOverride.js';
import { addExact, ceilMilli, exactInUnit, factorsOf, floorMilli, isMore, lessExact, NOTHING, whole, type Exact } from './unitMath.js';

/** `off` (default) or `on`. */
export const CALL_OFF_SETTING = 'sales_orders.call_off';
/** `refuse` (default) or `warn`: more than agreed, or a day outside the agreement. */
export const CALL_OFF_OVER_SETTING = 'sales_orders.call_off_over';

export const callOffOn = (ctx: WorkspaceContext): boolean => getSetting<string>(ctx, CALL_OFF_SETTING) === 'on';

export interface AgreementLineRow {
  id: string;
  agreement_id: string;
  item_id: string | null;
  description: string | null;
  qty: number;
  unit: string | null;
  unit_num: number | null;
  unit_den: number | null;
  unit_price_rappen: number;
  tax_code: string | null;
  sort: number;
}

const unitOf = (l: { item_id: string | null; unit_num: number | null; unit_den: number | null }) => ({ itemId: l.item_id, ...factorsOf(l) });

interface DrawRow {
  item_id: string | null;
  unit_num: number | null;
  unit_den: number | null;
  qty: number;
  delivered_qty: number;
  invoiced_qty: number;
}

/** What order lines took of one agreement line, in its unit; of one order alone when it is named. */
export function drawnOf(ctx: WorkspaceContext, line: Pick<AgreementLineRow, 'id' | 'item_id' | 'unit_num' | 'unit_den'>, salesOrderId: string | null = null): { called: Exact; delivered: Exact; billed: Exact } {
  const rows = ctx.store.db
    .prepare(
      `SELECT l.item_id, l.unit_num, l.unit_den, l.qty, l.delivered_qty, l.invoiced_qty
         FROM so_line l JOIN sales_order o ON o.workspace_id = l.workspace_id AND o.id = l.sales_order_id
        WHERE l.workspace_id = ? AND l.agreement_line_id = ? AND o.status <> 'cancelled' AND (? IS NULL OR o.id = ?)`,
    )
    .all(ctx.workspaceId, line.id, salesOrderId, salesOrderId) as DrawRow[];
  const sum = (field: 'qty' | 'delivered_qty' | 'invoiced_qty'): Exact =>
    rows.reduce((n, r) => addExact(n, exactInUnit({ ...unitOf(r), quantityMilli: r[field] }, unitOf(line))), NOTHING);
  return { called: sum('qty'), delivered: sum('delivered_qty'), billed: sum('invoiced_qty') };
}

export const openOf = (line: Pick<AgreementLineRow, 'qty'>, called: Exact): Exact => lessExact(whole(line.qty), called);

/** What an order takes of each agreement line now: read before a change, so that only what the change adds is judged. */
export function drawsOfOrder(ctx: WorkspaceContext, salesOrderId: string): Map<string, Exact> {
  return new Map(linesDrawnBy(ctx, salesOrderId).map((l) => [l.id, drawnOf(ctx, l, salesOrderId).called]));
}

function linesDrawnBy(ctx: WorkspaceContext, salesOrderId: string): AgreementLineRow[] {
  return ctx.store.db
    .prepare(
      `SELECT * FROM sales_agreement_line a WHERE a.workspace_id = ? AND a.id IN
         (SELECT l.agreement_line_id FROM so_line l WHERE l.workspace_id = ? AND l.sales_order_id = ? AND l.agreement_line_id IS NOT NULL)
       ORDER BY a.agreement_id, a.sort`,
    )
    .all(ctx.workspaceId, ctx.workspaceId, salesOrderId) as AgreementLineRow[];
}

export interface OverAgreed {
  reason: 'quantity' | 'day';
  agreementLineId?: string;
  agreedQty?: number;
  calledQty?: number;
  overQty?: number;
  day?: string;
  validFrom?: string | null;
  validTo?: string | null;
}

/** The agreement lines an order takes more of now than before: what a call-off or a raised order is judged on. */
const raisedBy = (ctx: WorkspaceContext, salesOrderId: string, before: ReadonlyMap<string, Exact>): AgreementLineRow[] =>
  linesDrawnBy(ctx, salesOrderId).filter((line) => isMore(drawnOf(ctx, line, salesOrderId).called, before.get(line.id) ?? NOTHING));

/** A closed agreement gives nothing more, by a new call-off or by raising the order of an old one. Null when none is closed. */
export function closedAgreement(ctx: WorkspaceContext, salesOrderId: string, before: ReadonlyMap<string, Exact>): Result | null {
  const read = ctx.store.db.prepare('SELECT id FROM sales_agreement WHERE workspace_id = ? AND id = ? AND closed_at IS NOT NULL');
  for (const line of raisedBy(ctx, salesOrderId, before)) {
    if (read.get(ctx.workspaceId, line.agreement_id) !== undefined) return err('invalid_transition', { from: 'closed', to: 'called_off', agreementId: line.agreement_id, agreementLineId: line.id });
  }
  return null;
}

/**
 * Where an order takes more than is agreed: the agreement lines above their quantity, and the agreements whose days do not
 * hold `today`, among those it took less of before. A pure read.
 */
export function overAgreed(ctx: WorkspaceContext, salesOrderId: string, today: string, before: ReadonlyMap<string, Exact> = new Map()): OverAgreed[] {
  const over: OverAgreed[] = [];
  const raised = raisedBy(ctx, salesOrderId, before);
  for (const line of raised) {
    const { called } = drawnOf(ctx, line);
    if (!isMore(called, whole(line.qty))) continue;
    over.push({ reason: 'quantity', agreementLineId: line.id, agreedQty: line.qty, calledQty: ceilMilli(called), overQty: ceilMilli(lessExact(called, whole(line.qty))) });
  }
  const days = ctx.store.db.prepare('SELECT valid_from, valid_to FROM sales_agreement WHERE workspace_id = ? AND id = ?');
  for (const id of new Set(raised.map((l) => l.agreement_id))) {
    const { valid_from: from, valid_to: to } = days.get(ctx.workspaceId, id) as { valid_from: string | null; valid_to: string | null };
    if ((from !== null && today < from) || (to !== null && today > to)) over.push({ reason: 'day', day: today, validFrom: from, validTo: to });
  }
  return over;
}

/** The ask for one exception from `sales_orders.call_off_over` = refuse. */
export interface AgreedAsk {
  allowMoreThanAgreed?: unknown;
  overrideReason?: unknown;
}

/** The rule on what is over: null lets the act go on (under `warn` the answer names it), else the refusal. An exception is recorded. */
export function judgeOverAgreed(ctx: WorkspaceContext, salesOrderId: string, over: readonly OverAgreed[], ask: AgreedAsk): Result | null {
  if (over.length === 0 || getSetting<string>(ctx, CALL_OFF_OVER_SETTING) !== 'refuse') return null;
  const decided = liftOnce(
    ctx,
    { field: 'allowMoreThanAgreed', asked: ask.allowMoreThanAgreed, reason: ask.overrideReason },
    err('more_than_agreed', { over, setting: CALL_OFF_OVER_SETTING }),
  );
  if ('refusal' in decided) return decided.refusal;
  // The whole reason: the audit log is the only place that keeps it.
  appendAuditLog(
    { store: ctx.store, ids: ctx.ids, workspaceId: ctx.workspaceId },
    { entityKind: 'sales_order', entityId: salesOrderId, action: `more_than_agreed: ${decided.reason}`, actor: ctx.actor, at: ctx.clock.now() },
  );
  return null;
}

/** How a line stands, in its own unit: what is open rounds down and what was taken rounds up. */
export function lineStanding(ctx: WorkspaceContext, line: AgreementLineRow): { calledQty: number; openQty: number; deliveredQty: number; invoicedQty: number } {
  const { called, delivered, billed } = drawnOf(ctx, line);
  return { calledQty: ceilMilli(called), openQty: Math.max(0, floorMilli(openOf(line, called))), deliveredQty: floorMilli(delivered), invoicedQty: floorMilli(billed) };
}

/** Whether the days of an agreement hold today: an exception a person sees names the excess of that day. */
const holdsToday = (ctx: WorkspaceContext, a: { valid_from: string | null; valid_to: string | null }): boolean => {
  const today = bookToday(ctx, ctx.clock.now());
  return (a.valid_from === null || today >= a.valid_from) && (a.valid_to === null || today <= a.valid_to);
};

/** What was called off of each line of an agreement and whether it runs today, to compare by (`vorschlagPin.ts`). */
export function drawnOfAgreement(ctx: WorkspaceContext, agreementId: string): [string, number, boolean][] {
  const a = ctx.store.db.prepare('SELECT valid_from, valid_to FROM sales_agreement WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, agreementId) as { valid_from: string | null; valid_to: string | null };
  const lines = ctx.store.db.prepare('SELECT * FROM sales_agreement_line WHERE workspace_id = ? AND agreement_id = ? ORDER BY sort').all(ctx.workspaceId, agreementId) as AgreementLineRow[];
  return lines.map((l) => [l.id, ceilMilli(drawnOf(ctx, l).called), holdsToday(ctx, a)]);
}

/** The same of each agreement line an order draws on, with what is agreed and until when: raising the order is judged against all of it. */
export function drawnBesideOrder(ctx: WorkspaceContext, salesOrderId: string): [string, number, number, string | null, string | null, string | null, boolean][] {
  const head = ctx.store.db.prepare('SELECT valid_from, valid_to, closed_at FROM sales_agreement WHERE workspace_id = ? AND id = ?');
  return linesDrawnBy(ctx, salesOrderId).map((l) => {
    const a = head.get(ctx.workspaceId, l.agreement_id) as { valid_from: string | null; valid_to: string | null; closed_at: string | null };
    return [l.id, l.qty, ceilMilli(drawnOf(ctx, l).called), a.valid_from, a.valid_to, a.closed_at, holdsToday(ctx, a)];
  });
}

/**
 * Whether a change makes an existing agreement give more, or sets another price: more of a line, another price, VAT code, unit or item,
 * a line added, an earlier first or a later last day. An agent proposes such a change (`dialMap.ts`), or it could raise the
 * agreement and call off within it. A pure read; what is malformed the verb refuses itself.
 */
export function widensAgreement(ctx: WorkspaceContext, input: Readonly<Record<string, unknown>>): boolean {
  const was = ctx.store.db.prepare('SELECT currency, valid_from, valid_to FROM sales_agreement WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, input.agreementId) as
    | { currency: string; valid_from: string | null; valid_to: string | null }
    | undefined;
  if (was === undefined) return false;
  const { validFrom: from, validTo: to } = input;
  if (from !== undefined && was.valid_from !== null && (typeof from !== 'string' || from < was.valid_from)) return true;
  if (to !== undefined && was.valid_to !== null && (typeof to !== 'string' || to > was.valid_to)) return true;
  if (input.currency !== undefined && input.currency !== was.currency) return true;
  if (!Array.isArray(input.lines)) return false;
  const stored = ctx.store.db.prepare('SELECT * FROM sales_agreement_line WHERE workspace_id = ? AND agreement_id = ?').all(ctx.workspaceId, input.agreementId) as AgreementLineRow[];
  return (input.lines as (Record<string, unknown> | null)[]).some((l) => {
    const old = stored.find((s) => s.id === l?.agreementLineId);
    if (old === undefined || l === null) return true;
    return (
      (l.quantityMilli !== undefined && (typeof l.quantityMilli !== 'number' || l.quantityMilli > old.qty)) ||
      (l.unitPriceMinor !== undefined && l.unitPriceMinor !== old.unit_price_rappen) ||
      (l.itemId !== undefined && l.itemId !== old.item_id) ||
      (l.taxCode !== undefined && (l.taxCode || null) !== old.tax_code) ||
      (l.unit !== undefined && l.unit !== old.unit)
    );
  });
}
