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
import { assetDepreciationRunCreate } from './depreciationRun.js';
import { bookToday } from '../time/day.js';

export const AUTO_RUN_SETTING = 'assets.auto_run';

/** Hoisted const, so the audit-vocabulary scraper does not read the provider as an audit emitter. */
const RUN_ENTITY_KIND = 'asset_depreciation_run';

const ISO_DAY = /^\d{4}-\d{2}-\d{2}/;

/**
 * The last period that has ENDED by `today` (YYYY-MM-DD), in the run's own vocabulary: the previous
 * month `YYYY-MM`, the previous quarter `YYYY-Qn` or the previous year `YYYY`.
 */
export function lastEndedPeriod(frequency: string, today: string): string {
  const y = Number(today.slice(0, 4));
  const m = Number(today.slice(5, 7));
  if (frequency === 'yearly') return String(y - 1);
  if (frequency === 'quarterly') {
    const q = Math.floor((m - 1) / 3) + 1;
    return q === 1 ? `${y - 1}-Q4` : `${y}-Q${q - 1}`;
  }
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
}

interface LiveRunRow {
  id: string;
  period: string;
  status: string;
  total_amount_rappen: number;
  asset_count: number;
  calculated_at: string;
}

function liveRunFor(ctx: WorkspaceContext, period: string): LiveRunRow | undefined {
  return ctx.store.db
    .prepare(
      `SELECT id, period, status, total_amount_rappen, asset_count, calculated_at FROM asset_depreciation_run
        WHERE workspace_id = ? AND period = ? AND status != 'reversed'
        ORDER BY created_at DESC, id DESC LIMIT 1`,
    )
    .get(ctx.workspaceId, period) as LiveRunRow | undefined;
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

  const frequency = getSetting<string>(ctx, 'assets.run_frequency');
  const period = lastEndedPeriod(typeof frequency === 'string' ? frequency : 'monthly', today);

  return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'asset_depreciation_run_prepare', (): Result => {
    const live = liveRunFor(ctx, period);
    if (live !== undefined) {
      return ok({ prepared: false, reason: live.status === 'posted' ? 'run_posted' : 'run_exists', period, runId: live.id, runStatus: live.status });
    }
    const created = assetDepreciationRunCreate(ctx, { period, idempotencyKey: `asset_run_prepare:${ctx.ids.next('arp')}` });
    if (!created.ok) {
      // A refusal of the create (a locked period, a missing rate) is the person's to read: nothing was written.
      return created;
    }
    const run = (created as unknown as { run: { id: string } | null }).run;
    if (run === null) return ok({ prepared: false, reason: 'nothing_due', period, runId: null, runStatus: null });
    return ok({ prepared: true, period, runId: run.id, runStatus: 'draft', run, lines: created.lines, warnings: created.warnings, skipped: created.skipped });
  });
}

/** The drafts waiting to be posted, oldest period first. Only listed while `assets.auto_run` is on. */
function draftRuns(ctx: WorkspaceContext): LiveRunRow[] {
  if (getSetting<boolean>(ctx, AUTO_RUN_SETTING) !== true) return [];
  return ctx.store.db
    .prepare(
      `SELECT id, period, status, total_amount_rappen, asset_count, calculated_at FROM asset_depreciation_run
        WHERE workspace_id = ? AND status = 'draft' ORDER BY period, created_at, id`,
    )
    .all(ctx.workspaceId) as LiveRunRow[];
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
