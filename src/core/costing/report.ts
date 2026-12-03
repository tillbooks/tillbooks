/**
 * D239 (area 09), pj-rep-time and pj-rep-utilisation: the hours report. Hours by customer, project, activity or
 * person for a period, with the billable share and what the billable hours are worth; grouped by person it can set
 * them against each person's capacity (pj-plan-capacity).
 *
 * A PURE READ: SELECTs only, every query fenced by `workspace_id` (§H-TENANT), nothing cached. The period is cut in
 * Swiss days (`time.zone`, `../time/day.ts`). The worth of an hour is B02's own value of it: `billedMinutesOf` (the
 * billable split, then the rounding) at the entry's snapshot rate, round-once per entry. Amounts stay in the
 * currency each entry was priced in, one total per currency, never francs and euros added (pj-bill-currency).
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { entryValueMinor, billedMinutesOf } from '../time/index.js';
import { readTimeRows, ALL_TIME_STATUSES, APPROVED_STATUSES } from './components.js';
import { TIME_REPORT_GROUPS } from './enums.js';
import type { TimeReportGroup } from './enums.js';
import { weeklyCapacityOf } from './plan/plan.js';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export interface TimeReportInput {
  from?: string;
  to?: string;
  groupBy?: string;
  projectId?: string;
  contactId?: string;
  userId?: string;
  /** `approved` (default: approved, locked, billed) or `all` (every status). */
  statuses?: string;
  /** Grouped by person: set each person's billable hours against their capacity in the period. */
  withCapacity?: boolean;
}

interface Bucket {
  key: string | null;
  minutes: number;
  billableMinutes: number;
  billedMinutes: number;
  entries: number;
  amounts: Map<string, number>;
}

function daysBetweenInclusive(from: string, to: string): number {
  const a = Date.parse(`${from}T12:00:00.000Z`);
  const b = Date.parse(`${to}T12:00:00.000Z`);
  return Math.floor((b - a) / 86_400_000) + 1;
}

/** Working days (Monday to Friday) in `[from, to]`. */
function workingDaysIn(from: string, to: string): number {
  let n = 0;
  const d = new Date(`${from}T12:00:00.000Z`);
  const end = Date.parse(`${to}T12:00:00.000Z`);
  while (d.getTime() <= end) {
    const dow = d.getUTCDay();
    if (dow !== 0 && dow !== 6) n += 1;
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return n;
}

function labelsFor(ctx: WorkspaceContext, group: TimeReportGroup, keys: readonly (string | null)[]): Map<string, string> {
  const ids = [...new Set(keys.filter((k): k is string => k !== null))];
  const out = new Map<string, string>();
  if (ids.length === 0 || group === 'person') return out;
  const marks = ids.map(() => '?').join(', ');
  const sql =
    group === 'customer'
      ? `SELECT id, name AS label FROM contact WHERE workspace_id = ? AND id IN (${marks})`
      : group === 'project'
        ? `SELECT id, code || ' ' || name AS label FROM project WHERE workspace_id = ? AND id IN (${marks})`
        : `SELECT id, name AS label FROM item WHERE workspace_id = ? AND id IN (${marks})`;
  for (const row of ctx.store.db.prepare(sql).all(ctx.workspaceId, ...ids) as { id: string; label: string }[]) out.set(row.id, row.label);
  return out;
}

/** `costing_time_report`: hours by customer, project, activity or person for a period. */
export function costingTimeReport(ctx: WorkspaceContext, input: TimeReportInput = {}): Result {
  const group = (input.groupBy ?? 'project') as TimeReportGroup;
  if (!(TIME_REPORT_GROUPS as readonly string[]).includes(group)) {
    return err('invalid_input', { field: 'groupBy', known: [...TIME_REPORT_GROUPS] });
  }
  if (input.from !== undefined && !ISO_DATE.test(input.from)) return err('invalid_input', { field: 'from' });
  if (input.to !== undefined && !ISO_DATE.test(input.to)) return err('invalid_input', { field: 'to' });
  if (input.from !== undefined && input.to !== undefined && input.from > input.to) return err('invalid_range', { from: input.from, to: input.to });
  if (input.statuses !== undefined && input.statuses !== 'approved' && input.statuses !== 'all') {
    return err('invalid_input', { field: 'statuses', known: ['approved', 'all'] });
  }
  if (input.withCapacity === true && group !== 'person') return err('invalid_input', { field: 'withCapacity', reason: 'person_only' });
  if (input.withCapacity === true && (input.from === undefined || input.to === undefined)) {
    return err('invalid_input', { field: input.from === undefined ? 'from' : 'to', reason: 'capacity_needs_a_period' });
  }

  const rows = readTimeRows(ctx, {
    projectId: input.projectId,
    contactId: input.contactId,
    userId: input.userId,
    from: input.from,
    asOf: input.to,
    statuses: input.statuses === 'all' ? ALL_TIME_STATUSES : APPROVED_STATUSES,
  });
  const contacts = new Map<string, string>();
  if (group === 'customer') {
    for (const p of ctx.store.db.prepare('SELECT id, contact_id FROM project WHERE workspace_id = ?').all(ctx.workspaceId) as { id: string; contact_id: string }[]) {
      contacts.set(p.id, p.contact_id);
    }
  }
  const keyOf = (row: (typeof rows)[number]): string | null =>
    group === 'project' ? row.project_id : group === 'person' ? row.user_id : group === 'activity' ? row.item_id : (contacts.get(row.project_id) ?? null);

  const buckets = new Map<string | null, Bucket>();
  const totals = { minutes: 0, billableMinutes: 0, billedMinutes: 0, entries: 0, amounts: new Map<string, number>() };
  for (const row of rows) {
    const key = keyOf(row);
    const b = buckets.get(key) ?? { key, minutes: 0, billableMinutes: 0, billedMinutes: 0, entries: 0, amounts: new Map<string, number>() };
    const billable = row.billable === 1;
    const billed = billable ? billedMinutesOf(ctx, row) : 0;
    const value = billable ? entryValueMinor(billed, row.rate_minor) : 0;
    for (const target of [b, totals]) {
      target.minutes += row.minutes;
      target.entries += 1;
      if (billable) {
        target.billableMinutes += row.minutes;
        target.billedMinutes += billed;
        target.amounts.set(row.rate_currency, (target.amounts.get(row.rate_currency) ?? 0) + value);
      }
    }
    buckets.set(key, b);
  }

  const labels = labelsFor(ctx, group, [...buckets.keys()]);
  const amountsOf = (m: Map<string, number>) => [...m.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([currency, valueMinor]) => ({ currency, valueMinor }));
  const weeks = input.from !== undefined && input.to !== undefined ? workingDaysIn(input.from, input.to) / 5 : null;
  const groups = [...buckets.values()]
    .map((b) => {
      const base = {
        key: b.key,
        label: b.key === null ? null : (labels.get(b.key) ?? null),
        minutes: b.minutes,
        hours: Math.round((b.minutes / 60) * 100) / 100,
        billableMinutes: b.billableMinutes,
        billedMinutes: b.billedMinutes,
        billableShareBp: b.minutes > 0 ? Math.round((b.billableMinutes * 10000) / b.minutes) : null,
        entries: b.entries,
        amounts: amountsOf(b.amounts),
      };
      if (input.withCapacity !== true || b.key === null || weeks === null) return base;
      // pj-rep-utilisation: capacity over the period's working days (a 42-hour week is 504 minutes a day), rounded
      // once; utilisation is the billable minutes against it.
      const weekly = weeklyCapacityOf(ctx, b.key).weeklyMinutes;
      const capacityMinutes = Math.round(weekly * (weeks as number));
      return {
        ...base,
        weeklyCapacityMinutes: weekly,
        capacityMinutes,
        utilisationBp: capacityMinutes > 0 ? Math.round((b.billableMinutes * 10000) / capacityMinutes) : null,
      };
    })
    .sort((a, b) => b.minutes - a.minutes || (a.key ?? '').localeCompare(b.key ?? ''));

  return ok({
    groupBy: group,
    from: input.from ?? null,
    to: input.to ?? null,
    days: input.from !== undefined && input.to !== undefined ? daysBetweenInclusive(input.from, input.to) : null,
    statuses: input.statuses ?? 'approved',
    groups,
    totals: {
      minutes: totals.minutes,
      hours: Math.round((totals.minutes / 60) * 100) / 100,
      billableMinutes: totals.billableMinutes,
      billedMinutes: totals.billedMinutes,
      entries: totals.entries,
      amounts: amountsOf(totals.amounts),
    },
  });
}
