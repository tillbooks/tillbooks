/**
 * US-A12.31 (row cust-renewal): the notice before a Serie bills a year or longer.
 *
 * `recurring.renewal_notice_days` (0 = none, the default) is the window. Inside it the Serie shows under Pendenzen, and the
 * tick raises `recurring.renewal_soon` once per run date, for a rule that tells the customer. TILL sends nothing by itself.
 * Which run comes next, and for how much, is the run's own answer (`comingInvoices`): a skipped period, a paused Serie or a
 * draft that was made already gives no notice.
 */

import type { WorkspaceContext } from '../context.js';
import type { TickSource } from '../automation/tick.js';
import type { AutomationEvent, RuleRow } from '../automation/fire.js';
import { getSetting } from '../settings/settings.js';
import { bookDayOf } from '../time/day.js';
import { addDays } from './dates.js';
import { comingInvoices, netOf, schedulePeriodEnd } from './recurring.js';

export interface RenewalSoon {
  scheduleId: string;
  /** The Serie's name, else the customer's. */
  name: string | null;
  contactId: string;
  currency: string | null;
  periodKey: string;
  periodEnd: string;
  dueOn: string;
  /** The day the notice starts. */
  noticeFrom: string;
  amountMinor: number;
}

/** The next yearly or longer run of each active Serie, where it falls within the notice window from `today`. */
export function renewalsSoon(ctx: WorkspaceContext, today: string): RenewalSoon[] {
  const days = getSetting<number>(ctx, 'recurring.renewal_notice_days');
  if (typeof days !== 'number' || days <= 0) return [];
  const seen = new Set<string>();
  const out: RenewalSoon[] = [];
  for (const run of comingInvoices(ctx, addDays(today, days), true)) {
    if (run.outcome !== 'due' || seen.has(run.scheduleId)) continue;
    const end = schedulePeriodEnd(ctx, run.scheduleId, run.periodKey);
    if (end === undefined) continue;
    seen.add(run.scheduleId);
    // A run that is due already, or whose draft waits, is no notice ahead of it.
    if (run.dueOn <= today || run.waiting === true) continue;
    out.push({
      scheduleId: run.scheduleId,
      name: run.name,
      contactId: run.contactId,
      currency: run.currency,
      periodKey: run.periodKey,
      periodEnd: addDays(end, -1),
      dueOn: run.dueOn,
      noticeFrom: addDays(run.dueOn, -days),
      amountMinor: netOf(run.lines),
    });
  }
  return out.sort((a, b) => (a.dueOn < b.dueOn ? -1 : a.dueOn > b.dueOn ? 1 : 0));
}

/** G01: `recurring.renewal_soon`, fired from `run_due_automations` (`TICK_SOURCES`), once per Serie and run date. */
export const renewalSoonTickSource: TickSource = {
  events: ['recurring.renewal_soon'],

  due(ctx: WorkspaceContext, _rule: RuleRow, _lastFiredAt: string | null, asOf: string): AutomationEvent[] {
    return renewalsSoon(ctx, bookDayOf(ctx, asOf)).map((renewal) => ({
      event: 'recurring.renewal_soon',
      entityKind: 'recurring_schedule',
      entityId: renewal.scheduleId,
      payload: { input: {}, result: { renewal }, renewal },
      eventRef: `recurring.renewal_soon:${renewal.scheduleId}:${renewal.dueOn}`,
      emittedBy: '',
    }));
  },
};
