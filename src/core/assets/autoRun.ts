/**
 * D241 an-run-auto (US-H04.12, decision a14): the depreciation run is PREPARED for the owner, never posted.
 *
 * WHAT "PREPARED" MEANS. Under `assets.auto_run` (off by default, D172) the run of the last finished
 * period, by `assets.run_frequency` (a month, a quarter or a year), is created as a DRAFT through H04's
 * own `assetDepreciationRunCreate`, the one door that calculates and persists a run. Nothing here posts:
 * the draft waits in Pendenzen (`assetRunPreparedProvider`) until a person, or the agent dial's `post`
 * right, posts it with `asset_depreciation_run_post`. The tick (`src/api/scheduler.ts`) calls the verb
 * once a day as the owner seat with its `post` right checked live, the A12/B04 autopilot shape; a G01
 * rule may call it too (`schedule.monthly` -> `asset_depreciation_run_prepare`), since it drafts only.
 *
 * IDEMPOTENT ON STATE AS WELL AS ON THE KEY. A period that already holds a live run (a draft or a posted
 * run, any selection) is answered `prepared: false` with that run, so a daily tick never stacks drafts;
 * a period with nothing to charge answers `prepared: false, reason: nothing_due` and writes nothing.
 * The inner create runs under a MINTED key (no caller can spend it first, K1), and the whole verb
 * memoises under the caller's key, so a replay answers the original result.
 *
 * Off answers `setting_off` and writes nothing, so a book that never turned it on behaves as before.
 * §H-TENANT: every query is fenced by `ctx.workspaceId`.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import type { AttentionItem, QueueProvider } from '../attention/types.js';
import { getSetting } from '../settings/settings.js';
import { assetDepreciationRunCreate, isStaleDraft } from './depreciationRun.js';
import { fiscalYearStartOf } from '../ledger/periods.js';
import { askedRunPeriod, monthsFrom, previousPeriod, runPeriodOf } from './depreciationSpan.js';
import { bookToday } from '../time/day.js';

export const AUTO_RUN_SETTING = 'assets.auto_run';

/** Hoisted const, so the audit-vocabulary scraper does not read the provider as an audit emitter. */
const RUN_ENTITY_KIND = 'asset_depreciation_run';

const ISO_DAY = /^\d{4}-\d{2}-\d{2}/;

/**
 * The run periods to prepare by `today` (YYYY-MM-DD), oldest first: the last one of the frequency that has ENDED. A
 * quarter the closing date falls into, or a business year from the middle of a month, has no run of its own: its ended
 * months are prepared one by one, so that none of them posts in the next business year.
 */
export function endedPeriods(ctx: WorkspaceContext, today: string): string[] {
  const lastMonth = previousPeriod(today.slice(0, 7));
  const own = runPeriodOf(ctx, lastMonth);
  const ended = own.end <= lastMonth ? own : runPeriodOf(ctx, previousPeriod(own.start));
  const splitQuarter = ended.kind === 'month' && getSetting<string>(ctx, 'assets.run_frequency') === 'quarterly' && fiscalYearStartOf(ctx).endsWith('-01');
  if (!splitQuarter) return [ended.label];
  const month = Number(ended.start.slice(5, 7));
  return monthsFrom(`${ended.start.slice(0, 5)}${String(month - ((month - 1) % 3)).padStart(2, '0')}`, ended.start);
}

interface LiveRunRow {
  id: string;
  period: string;
  period_start: string | null;
  period_end: string | null;
  status: string;
  total_amount_rappen: number;
  asset_count: number;
  calculated_at: string;
}

function liveRunFor(ctx: WorkspaceContext, period: string): LiveRunRow | undefined {
  const asked = askedRunPeriod(ctx, period);
  const [start, end] = 'ok' in asked ? [period, period] : [asked.start, asked.end];
  // A draft that can never post does not count as the period's run, so it never keeps the next one from being prepared.
  // One made under a name no run takes any more (a quarter over the closing date) counts for the months it holds.
  return (
    ctx.store.db
      .prepare(
        `SELECT id, period, period_start, period_end, status, total_amount_rappen, asset_count, calculated_at FROM asset_depreciation_run
          WHERE workspace_id = ? AND status != 'reversed' AND (period = ? OR (status = 'draft' AND period_start <= ? AND period_end >= ?))
          ORDER BY period = ? DESC, created_at DESC, id DESC`,
      )
      .all(ctx.workspaceId, period, start, end, period) as LiveRunRow[]
  ).find((r) => (r.period === period || 'ok' in askedRunPeriod(ctx, r.period)) && !isStaleDraft(ctx, r));
}

export interface RunPrepareInput {
  asOf?: string;
  idempotencyKey?: string;
}

/** `asset_depreciation_run_prepare`: draft the last ended period's run under `assets.auto_run`. Never posts. */
export function assetDepreciationRunPrepare(ctx: WorkspaceContext, input: RunPrepareInput): Result {
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) {
    return err('invalid_input', { field: 'idempotencyKey' });
  }
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'asset_depreciation_run_prepare');
  if (replayed !== undefined) return replayed;

  if (getSetting<boolean>(ctx, AUTO_RUN_SETTING) !== true) return err('setting_off', { setting: AUTO_RUN_SETTING });
  const now = bookToday(ctx);
  if (input.asOf !== undefined && (typeof input.asOf !== 'string' || !ISO_DAY.test(input.asOf))) {
    return err('invalid_input', { field: 'asOf' });
  }
  const today = typeof input.asOf === 'string' ? input.asOf.slice(0, 10) : now;
  // The `run_due_automations` clamp: a day after today would prepare a period that has not ended.
  if (today > now) return err('as_of_in_future', { asOf: today, now });

  return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'asset_depreciation_run_prepare', (): Result => {
    let answer: Result = err('invalid_period', { asOf: today });
    let locked: Result | null = null;
    for (const period of endedPeriods(ctx, today)) {
      const live = liveRunFor(ctx, period);
      if (live !== undefined) {
        answer = ok({ prepared: false, reason: live.status === 'posted' ? 'run_posted' : 'run_exists', period, runId: live.id, runStatus: live.status });
        // A draft waits for the person before the next month is prepared, which would charge its months again.
        if (live.status === 'draft') return answer;
        continue;
      }
      const created = assetDepreciationRunCreate(ctx, { period, idempotencyKey: `asset_run_prepare:${ctx.ids.next('arp')}` });
      // A refusal of the create (a locked period, a missing rate) is the person's to read: nothing was written. A locked
      // month of a split quarter does not hold back the open ones after it.
      if (!created.ok && created.error !== 'period_locked') return created;
      if (!created.ok) {
        locked = created;
        continue;
      }
      const run = (created as unknown as { run: { id: string } | null }).run;
      if (run !== null) return ok({ prepared: true, period, runId: run.id, runStatus: 'draft', run, lines: created.lines, warnings: created.warnings, skipped: created.skipped });
      answer = ok({ prepared: false, reason: 'nothing_due', period, runId: null, runStatus: null });
    }
    return locked ?? answer;
  });
}

/** The drafts waiting to be posted, oldest period first. Only listed while `assets.auto_run` is on. */
function draftRuns(ctx: WorkspaceContext): LiveRunRow[] {
  if (getSetting<boolean>(ctx, AUTO_RUN_SETTING) !== true) return [];
  // A draft whose assets another run has booked since can never post, so it waits for nobody (assets-3).
  return (ctx.store.db
    .prepare(
      `SELECT id, period, period_start, period_end, status, total_amount_rappen, asset_count, calculated_at FROM asset_depreciation_run
        WHERE workspace_id = ? AND status = 'draft' ORDER BY COALESCE(period_end, period), period, created_at, id`,
    )
    .all(ctx.workspaceId) as LiveRunRow[]).filter((r) => !isStaleDraft(ctx, r));
}

/** G15: a prepared draft run waits for a person to post it. A link to the run: it settles nothing itself. */
export const assetRunPreparedProvider: QueueProvider = {
  queueId: 'asset_run_prepared',
  labelKey: 'attention.queue.assetRunPrepared',
  area: 'accounting',
  kind: 'do',
  readCapability: 'read_books',
  rank: 29,
  freshness: 'live',
  dismissal: 'act_only',
  deepLinkRoute: '/depreciation-runs',
  count(ctx: WorkspaceContext): number {
    return draftRuns(ctx).length;
  },
  list(ctx: WorkspaceContext, opts: { limit: number }): AttentionItem[] {
    return draftRuns(ctx)
      .slice(0, opts.limit)
      .map(
        (r): AttentionItem => ({
          queueId: 'asset_run_prepared',
          entityKind: RUN_ENTITY_KIND,
          entityId: r.id,
          titleKey: 'attention.item.assetRunPrepared.title',
          titleParams: { period: r.period, count: r.asset_count },
          amountMinor: r.total_amount_rappen,
          currency: 'CHF',
          since: r.calculated_at,
          urgency: 'due',
          deepLink: { route: '/depreciation-runs', params: { run: r.id } },
          reasonCode: 'run_prepared',
        }),
      );
  },
};
