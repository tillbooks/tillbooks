/**
 * D241 an-run-auto and an-mnt-warranty, the fixed-asset AUTOMATION verbs, spread into `ACTIONS` as ONE
 * line (the `asset-import-actions` precedent), so several agents appending to the append-only registry at
 * once collide over a line rather than a block. Its own module because the asset register's own
 * `asset-actions.ts` is busy with the area's other rows. As with the sibling modules the helpers arrive
 * as a parameter, so the module graph stays acyclic.
 */

import type { ActionDef, ActionInput, JsonSchema } from './registry.js';
import type { WorkspaceContext } from '../core/context.js';
import type { Result } from '../core/result.js';
import { assetDepreciationRunPrepare } from '../core/assets/autoRun.js';
import { assetWarrantyDueList } from '../core/assets/warranty.js';
import type { ActionKind } from './actionKind.js';

export interface AssetAutomationActionHelpers {
  ctxAction(
    name: string,
    kind: ActionKind,
    summary: string,
    inputSchema: JsonSchema,
    call: (ctx: WorkspaceContext, input: ActionInput) => Result,
  ): ActionDef;
  ctxSchema(props?: Record<string, unknown>, required?: string[]): JsonSchema;
  STR: { readonly type: 'string' };
}

function as<T>(input: ActionInput): T {
  return input as unknown as T;
}

export function assetAutomationActions(h: AssetAutomationActionHelpers): readonly ActionDef[] {
  const { ctxAction, ctxSchema, STR } = h;
  return [
    ctxAction(
      'asset_depreciation_run_prepare',
      'write:correctable:internal',
      'Prepare the depreciation run of the last ended period as a DRAFT for the owner (D241 an-run-auto, decision a14). Only while the setting assets.auto_run is on (default off: setting_off, nothing written). The period follows assets.run_frequency: the previous month (YYYY-MM), the previous quarter (YYYY-Qn) or the previous business year (YYYY, or YYYY/YY where it is not the calendar year) as of asOf (an ISO date, default today; a day after today is as_of_in_future). A quarter the closing date falls into, and a business year that begins in the middle of a month, are prepared month by month, the earliest open month first. The draft is made by asset_depreciation_run_create and NOTHING is posted: posting stays asset_depreciation_run_post, a person or the dial\'s post right. Returns { prepared: true, period, runId, run, lines, warnings, skipped } for a new draft, or { prepared: false, reason, period, runId } when the period already holds a live run (reason run_exists for a draft, run_posted for a posted one; no second draft is stacked) or has nothing to charge (reason nothing_due, runId null, nothing written). A refusal of the create (period_locked, missing_declining_rate) is returned as is. The tick calls it once a day as the owner seat, its post right checked live. Idempotent on idempotencyKey (a replay answers the original result). §H-TENANT.',
      ctxSchema({ asOf: STR, idempotencyKey: STR }, ['idempotencyKey']),
      (ctx, input) => assetDepreciationRunPrepare(ctx, as(input)),
    ),
    ctxAction(
      'asset_warranty_due_list',
      'read',
      'The assets whose warranty ends soon (D241 an-mnt-warranty): every active or fully depreciated asset whose warrantyUntil lies between asOf (an ISO date, default today) and asOf plus the setting assets.warranty_reminder_days (default 0: off, the list is empty), soonest first, as { asOf, reminderDays, assets: [{ assetId, number, name, warrantyUntil }], total }. The same rows Pendenzen shows and the G01 event asset.warranty_due fires for (once per asset and warranty date; a changed date re-arms it). Reads only. §H-TENANT.',
      ctxSchema({ asOf: STR }),
      (ctx, input) => assetWarrantyDueList(ctx, as(input)),
    ),
  ];
}
