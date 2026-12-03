/**
 * D234 slice W0, US-B04.12: THE ONE ELIGIBILITY CHOKEPOINT THAT KNOWS THE MANDAT. B02's hourly billing
 * (`timeBilling.ts`, its eligibility query) asks this module which approved entries a running Mandat
 * covers, and leaves them out, so "Nicht verrechnet" never offers a Mandat's included time at the full
 * hourly rate (the customer would pay it twice: in the Pauschale and by the hour).
 *
 * An entry is COVERED when an ACTIVE Mandat of this book reaches it (the Mandat's project, or any project
 * of its contact when the Mandat names none), its rate is in the Mandat's currency (critic 0424 round 4: a
 * foreign-currency entry is left to B02 and named on the Mandat's generate result), it was worked on or
 * after the Mandat's first period began, and either
 *  - its own period is not billed yet (the Mandat bills it, US-B04.2), or
 *  - its period is billed and `retainers.late_time` = `next_period` (default): it draws into the next
 *    open period as a Nachtrag (`draws.ts`).
 * With `hourly` a late entry is NOT covered and B02 bills it by the hour. An ENDED Mandat covers nothing:
 * late time after the end bills by the hour whatever the setting (no next period exists).
 *
 * READS only, every query scoped to `ctx.workspaceId` (§H-TENANT).
 */

import type { WorkspaceContext } from '../context.js';
import { getSetting } from '../settings/settings.js';
import { workDayOf } from '../time/day.js';
import type { RetainerPeriod } from './enums.js';
import { periodKeyOf, periodStart } from './periods.js';

/** The fields of a time entry the coverage question reads. */
export interface CoverableEntry {
  project_id: string;
  project_contact_id: string | null;
  started_at: string;
  /** Critic 0424 round 4: time at a rate in another currency than the Mandat's is not the Mandat's (B02 bills it). */
  rate_currency: string;
}

interface ActiveMandate {
  id: string;
  contact_id: string;
  project_id: string | null;
  currency: string;
  period: RetainerPeriod;
  firstStart: string;
  /** US-B04.20: the agreed last day; time after it is not the Mandat's. */
  endsOn: string | null;
  billed: Set<string>;
}

/**
 * A predicate over entries: true when an active Mandat covers the entry (B02 must leave it out). Loads
 * the book's active Mandate once, so a list of entries is judged with two reads.
 */
export function mandateCoverage(ctx: WorkspaceContext): (entry: CoverableEntry) => boolean {
  const rows = ctx.store.db
    .prepare("SELECT id, contact_id, project_id, currency, period, starts_on, ends_on FROM retainer WHERE workspace_id = ? AND status = 'active'")
    .all(ctx.workspaceId) as { id: string; contact_id: string; project_id: string | null; currency: string; period: string; starts_on: string; ends_on: string | null }[];
  if (rows.length === 0) return () => false;
  const lateNext = getSetting<string>(ctx, 'retainers.late_time') !== 'hourly';
  // D234 W1 (US-B04.19): "billed" for time means the period's TIME is settled: an advance fee bills
  // before its period's time, so the fee draw alone no longer says the time was billed.
  const billedRows = ctx.store.db
    .prepare(
      `SELECT d.retainer_id AS retainer_id, d.period_key AS period_key FROM retainer_draws_live d
         JOIN retainer r ON r.id = d.retainer_id AND r.workspace_id = d.workspace_id
        WHERE d.workspace_id = ? AND d.kind = 'fee' AND d.fee_timing IS NULL AND r.status = 'active'
       UNION
       SELECT s.retainer_id, s.period_key FROM retainer_time_settlement_live s
         JOIN retainer r ON r.id = s.retainer_id AND r.workspace_id = s.workspace_id
        WHERE s.workspace_id = ? AND r.status = 'active'`,
    )
    .all(ctx.workspaceId, ctx.workspaceId) as { retainer_id: string; period_key: string }[];
  const mandates: ActiveMandate[] = rows.map((r) => {
    const period = r.period as RetainerPeriod;
    return {
      id: r.id,
      contact_id: r.contact_id,
      project_id: r.project_id,
      currency: r.currency,
      period,
      firstStart: periodStart(period, periodKeyOf(period, r.starts_on)),
      endsOn: r.ends_on ?? null,
      billed: new Set(billedRows.filter((b) => b.retainer_id === r.id).map((b) => b.period_key)),
    };
  });
  return (entry) => {
    // Critic 2511 finding 4 (pj-te-timezone): the entry's work day in `time.zone`, the day B02 and the draws cut.
    const day = workDayOf(ctx, entry.started_at);
    return mandates.some((m) => {
      const reaches = m.project_id !== null ? m.project_id === entry.project_id : m.contact_id === entry.project_contact_id;
      if (!reaches || day < m.firstStart) return false;
      // Critic 0424 round 4: a foreign-currency rate is never the Mandat's, so it can never block the Mandat.
      if (entry.rate_currency !== m.currency) return false;
      if (m.endsOn !== null && day > m.endsOn) return false;
      if (!m.billed.has(periodKeyOf(m.period, day))) return true;
      return lateNext;
    });
  };
}

/**
 * D234 W1 (US-B04.19): the periods of a Mandat whose TIME is settled. A fee draw billed in arrears
 * (`fee_timing` NULL, every draw from before W1) settles its own period; an advance fee draw does not;
 * a `retainer_time_settlement` row settles its period. Tenant-scoped.
 */
export function settledPeriodKeys(ctx: WorkspaceContext, retainerId: string): Set<string> {
  const rows = ctx.store.db
    .prepare(
      `SELECT period_key FROM retainer_draws_live WHERE workspace_id = ? AND retainer_id = ? AND kind = 'fee' AND fee_timing IS NULL
       UNION
       SELECT period_key FROM retainer_time_settlement_live WHERE workspace_id = ? AND retainer_id = ?`,
    )
    .all(ctx.workspaceId, retainerId, ctx.workspaceId, retainerId) as { period_key: string }[];
  return new Set(rows.map((r) => r.period_key));
}
