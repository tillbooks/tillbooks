/**
 * D03 US-D03.37 (D349; rows orders-date, orders-prom): THE DAYS OF AN ORDER, the leaf every reader and writer of them
 * shares. Two kinds of day, kept apart so that both stay true when one changes:
 *
 *  - WANTED (`sales_order.wanted_on`, `so_line.wanted_on`): the day the customer asked for. It is a wish: it is shown and
 *    printed, and it moves nothing.
 *  - PROMISED (`sales_order.expected_on`, `so_line.promised_on`): the day we promised. A line without a day of its own
 *    follows the order. The promise orders the reservation queue (`stock/itemStock.ts`).
 *
 * Neither is the Leistungsdatum: the VAT follows the ship day (US-D03.12), and no invoice reads a day from here.
 *
 * Two settings, both off by default (today): `sales_orders.wanted_date` opens the wish, `sales_orders.line_dates` the day
 * per line. While one is off its input is refused `setting_off`, its fields are in no answer and no reader uses what was
 * stored; the stored days are kept and come back with the setting.
 */

import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { isCalendarDay } from '../time/day.js';

/** `off` (default) or `on`: the customer's wish beside the promise. */
export const WANTED_DATE_SETTING = 'sales_orders.wanted_date';
/** `off` (default) or `on`: a day of its own per order line. */
export const LINE_DATES_SETTING = 'sales_orders.line_dates';
/** `off` (default) or `on`: a day that can be kept is proposed from the stock (US-D03.38). */
export const DATE_PROPOSAL_SETTING = 'sales_orders.date_proposal';
/** Days for packing and the way, added to the day the goods are there; 0 by default. Calendar days. */
export const HANDLING_DAYS_SETTING = 'sales_orders.handling_days';

/** Which days this company keeps. Read once per act and handed on, so one act never sees two answers. */
export interface DayOptions {
  readonly wanted: boolean;
  readonly lines: boolean;
}

export function dayOptions(ctx: WorkspaceContext): DayOptions {
  return { wanted: getSetting<string>(ctx, WANTED_DATE_SETTING) === 'on', lines: getSetting<string>(ctx, LINE_DATES_SETTING) === 'on' };
}

/** A stated day: a calendar day or null (which clears it). Anything else is refused naming the field. */
export function dayInput(value: unknown, field: string): Result | { day: string | null } {
  if (value === null) return { day: null };
  if (typeof value !== 'string' || !isCalendarDay(value)) return err('invalid_input', { field, reason: 'an ISO day, YYYY-MM-DD' });
  return { day: value };
}

/** The days of a line a call states: a key that is absent was not stated and stays as it is. */
export interface LineDays {
  wanted_on?: string | null;
  promised_on?: string | null;
}

/** The days one line of a call names, refused by the setting that opens them before anything is written. */
export function lineDaysInput(options: DayOptions, line: { wantedOn?: unknown; promisedOn?: unknown }, at: string): Result | { days: LineDays } {
  const days: LineDays = {};
  if (line.promisedOn !== undefined) {
    if (!options.lines) return err('setting_off', { setting: LINE_DATES_SETTING, field: `${at}.promisedOn` });
    const d = dayInput(line.promisedOn, `${at}.promisedOn`);
    if ('ok' in d) return d;
    days.promised_on = d.day;
  }
  if (line.wantedOn !== undefined) {
    if (!options.lines) return err('setting_off', { setting: LINE_DATES_SETTING, field: `${at}.wantedOn` });
    if (!options.wanted) return err('setting_off', { setting: WANTED_DATE_SETTING, field: `${at}.wantedOn` });
    const d = dayInput(line.wantedOn, `${at}.wantedOn`);
    if ('ok' in d) return d;
    days.wanted_on = d.day;
  }
  return { days };
}

/** Write the stated days of one line, within the caller's transaction. An unstated day keeps its value. */
export function writeLineDays(ctx: WorkspaceContext, lineId: string, days: LineDays): void {
  if (days.wanted_on !== undefined) ctx.store.db.prepare('UPDATE so_line SET wanted_on = ? WHERE workspace_id = ? AND id = ?').run(days.wanted_on, ctx.workspaceId, lineId);
  if (days.promised_on !== undefined) ctx.store.db.prepare('UPDATE so_line SET promised_on = ? WHERE workspace_id = ? AND id = ?').run(days.promised_on, ctx.workspaceId, lineId);
}

/** The wish on an order's answer: only while the setting is on, so an answer with it off is the answer of before. */
export function orderDayFields(options: DayOptions, order: { wanted_on?: string | null }): { wantedOn?: string | null } {
  return options.wanted ? { wantedOn: order.wanted_on ?? null } : {};
}

/** The line's own days on an answer. `promisedOn: null` means the line follows the order's `expectedOn`. */
export function lineDayFields(options: DayOptions, line: { wanted_on?: string | null; promised_on?: string | null }): { promisedOn?: string | null; wantedOn?: string | null } {
  if (!options.lines) return {};
  return { promisedOn: line.promised_on ?? null, ...(options.wanted ? { wantedOn: line.wanted_on ?? null } : {}) };
}
