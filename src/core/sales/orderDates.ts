/**
 * D03 US-D03.37 (D349): `sales_order_set_dates`, the one act that changes the days of an order and nothing else: the
 * wish and the promise of the order, and those of each line (`orderDays.ts` says what each day means and which setting
 * opens it).
 *
 * It works on a draft and on every order that is not cancelled, also while `sales_orders.edit_after_confirm` is
 * `locked`: a day carries no price and no quantity, posts nothing and moves no goods. What it does move is the order's
 * turn in the reservation queue, so the backlogs of its items are taken again as after every other change of an order.
 *
 * Every refusal is a pure read before the write, inside the write transaction (a second process waits for it). One audit
 * row names each day that changed, old and new; a call that changes no day writes nothing.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { bookToday } from '../time/day.js';
import { changedSince, orderView, readLines, readOrder, retakeBacklogs, stockItemsOf } from './salesOrders.js';
import { recordOrderChange, type OrderChange } from './orderTrail.js';
import { DATE_PROPOSAL_SETTING, dayInput, dayOptions, LINE_DATES_SETTING, lineDaysInput, WANTED_DATE_SETTING, writeLineDays, type LineDays } from './orderDays.js';

export interface SetOrderDatesInput {
  salesOrderId?: string;
  wantedOn?: string | null;
  expectedOn?: string | null;
  /** US-D03.51: the version read with the order; when somebody changed the order since, nothing is written. */
  expectedVersion?: unknown;
  lines?: { soLineId?: string; wantedOn?: string | null; promisedOn?: string | null }[];
  idempotencyKey?: string;
}

const VERB = 'sales_order_set_dates';

export function setOrderDates(ctx: WorkspaceContext, input: SetOrderDatesInput): Result {
  return ctx.store.tx(() => setOrderDatesLocked(ctx, input));
}

function setOrderDatesLocked(ctx: WorkspaceContext, input: SetOrderDatesInput): Result {
  const key = typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0 ? input.idempotencyKey : undefined;
  if (key !== undefined) {
    const replay = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, VERB);
    if (replay !== undefined) return replay;
  }
  const options = dayOptions(ctx);
  const settings = [WANTED_DATE_SETTING, LINE_DATES_SETTING, DATE_PROPOSAL_SETTING];
  if (!options.wanted && !options.lines && getSetting<string>(ctx, DATE_PROPOSAL_SETTING) !== 'on') return err('setting_off', { setting: WANTED_DATE_SETTING, settings });
  const order = readOrder(ctx, input.salesOrderId);
  if (order === undefined) return err('not_found', { salesOrderId: input.salesOrderId });
  if (order.status === 'cancelled') return err('invalid_transition', { from: order.status, to: 'dates_set', salesOrderId: order.id });

  const changedBy = changedSince(ctx, order, input.expectedVersion);
  if (changedBy !== null) return changedBy;

  /** What changes, for the audit row: the field, its old day and its new one. */
  const changed: OrderChange[] = [];
  const note = (field: string, from: string | null | undefined, to: string | null, line?: number): boolean => {
    if ((from ?? null) === to) return false;
    changed.push({ field, ...(line === undefined ? {} : { line }), from: from ?? null, to });
    return true;
  };

  const header: { column: 'wanted_on' | 'expected_on'; day: string | null }[] = [];
  if (input.wantedOn !== undefined) {
    if (!options.wanted) return err('setting_off', { setting: WANTED_DATE_SETTING, field: 'wantedOn' });
    const d = dayInput(input.wantedOn, 'wantedOn');
    if ('ok' in d) return d;
    if (note('wantedOn', order.wanted_on, d.day)) header.push({ column: 'wanted_on', day: d.day });
  }
  if (input.expectedOn !== undefined) {
    const d = dayInput(input.expectedOn, 'expectedOn');
    if ('ok' in d) return d;
    if (note('expectedOn', order.expected_on, d.day)) header.push({ column: 'expected_on', day: d.day });
  }

  const lineChanges: { id: string; days: LineDays }[] = [];
  if (input.lines !== undefined) {
    if (!Array.isArray(input.lines)) return err('invalid_input', { field: 'lines', reason: 'a list' });
    const byId = new Map(readLines(ctx, order.id).map((l) => [l.id, l]));
    const seen = new Set<string>();
    for (const [index, l] of input.lines.entries()) {
      const at = `lines[${index}]`;
      const was = typeof l?.soLineId === 'string' ? byId.get(l.soLineId) : undefined;
      if (was === undefined) return err('unknown_line', { position: index + 1, soLineId: l?.soLineId ?? null });
      if (seen.has(was.id)) return err('invalid_input', { field: `${at}.soLineId`, soLineId: was.id, reason: 'named twice' });
      seen.add(was.id);
      const d = lineDaysInput(options, l as { wantedOn?: unknown; promisedOn?: unknown }, at);
      if ('ok' in d) return d;
      const days: LineDays = {};
      if (d.days.wanted_on !== undefined && note('wantedOn', was.wanted_on, d.days.wanted_on, was.sort)) days.wanted_on = d.days.wanted_on;
      if (d.days.promised_on !== undefined && note('promisedOn', was.promised_on, d.days.promised_on, was.sort)) days.promised_on = d.days.promised_on;
      if (Object.keys(days).length > 0) lineChanges.push({ id: was.id, days });
    }
  }

  const run = (): Result => {
    const at = ctx.clock.now();
    if (changed.length > 0) {
      for (const h of header) {
        const sql = h.column === 'wanted_on' ? 'UPDATE sales_order SET wanted_on = ? WHERE workspace_id = ? AND id = ?' : 'UPDATE sales_order SET expected_on = ? WHERE workspace_id = ? AND id = ?';
        ctx.store.db.prepare(sql).run(h.day, ctx.workspaceId, order.id);
      }
      for (const l of lineChanges) writeLineDays(ctx, l.id, l.days);
      recordOrderChange(ctx, order.id, 'dates', changed, at);
      if (order.status !== 'draft') retakeBacklogs(ctx, stockItemsOf(ctx, order.id));
    }
    return ok({ ...(orderView(ctx, order.id, bookToday(ctx, at)) as unknown as Record<string, unknown>), changedDays: changed.length });
  };
  return key !== undefined ? ctx.store.rememberIdempotent(ctx.workspaceId, key, VERB, run) : run();
}
