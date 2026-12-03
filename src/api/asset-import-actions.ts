/**
 * D241 an-io-import, the fixed-asset IMPORT verb, spread into `ACTIONS` as ONE line (the
 * `asset-reports-actions` precedent), so several agents appending to the append-only registry at once
 * collide over a line rather than a block. It is its OWN module because it is the one write of the area-11
 * report set: the register of a previous program, taken over at a cutover date through `asset_create` and
 * `asset_opening_balance` (D132). As with the sibling modules the helpers arrive as a parameter, so the
 * module graph stays acyclic.
 */

import type { ActionDef, ActionInput, JsonSchema } from './registry.js';
import type { WorkspaceContext } from '../core/context.js';
import type { Result } from '../core/result.js';
import { assetImport, assetImportCheck } from '../core/assets/importExport.js';
import type { ActionKind } from './actionKind.js';

export interface AssetImportActionHelpers {
  ctxAction(
    name: string,
    kind: ActionKind,
    summary: string,
    inputSchema: JsonSchema,
    call: (ctx: WorkspaceContext, input: ActionInput) => Result,
  ): ActionDef;
  ctxSchema(props?: Record<string, unknown>, required?: string[]): JsonSchema;
  STR: { readonly type: 'string' };
  INT: { readonly type: 'integer' };
  BOOL: { readonly type: 'boolean' };
}

function as<T>(input: ActionInput): T {
  return input as unknown as T;
}

export function assetImportActions(h: AssetImportActionHelpers): readonly ActionDef[] {
  const { ctxAction, ctxSchema, STR, INT, BOOL } = h;
  const ROW = {
    type: 'object',
    properties: {
      number: STR,
      name: STR,
      categoryCode: STR,
      acquisitionDate: STR,
      costRappen: INT,
      accumulatedDeprRappen: INT,
      method: STR,
      usefulLifeMonths: INT,
      decliningRateBp: INT,
      location: STR,
    },
  } as const;
  return [
    ctxAction(
      'asset_import',
      'write:correctable:books',
      'Take over the fixed-asset register of a previous program at a cutover date (D241 an-io-import). Input: csv (a header row; ; , or tab; columns number/Nummer, name/Bezeichnung, category/Kategorie (the category code), acquisitionDate/Anschaffungsdatum (ISO or 31.12.2019), cost/Anschaffungswert and accumulated/Kumulierte Abschreibung in CHF, method/Methode (linear, degressiv, keine, sofort or a method key), life/Nutzungsdauer in years or usefulLifeMonths, rate/Satz in percent or decliningRateBp, location/Standort (code or name)) OR rows (the same fields, amounts as costRappen/accumulatedDeprRappen), plus cutoverDate (ISO) and offsetAccountId (the equity or liability account that takes the net book value, required when a row has one). DRY RUN by default: returns { committed:false, rows: [{ index, number, name, status: create | exists | error, errors }], totals } and writes nothing (the rows that pass are written for real inside a transaction that is always rolled back, so the plan carries the engine\'s own refusals, e.g. period_locked). commit:true with an idempotencyKey creates each create row through asset_create and seats its opening balance through asset_opening_balance (one balanced journal + one append-only opening sub-ledger row per asset) in ONE transaction: any failing row rolls all back (import_row_failed), a plan with error rows is refused (import_has_errors) unless the setting assets.import_error_rows is skip (default refuse), which takes over the good rows and lists the others. Idempotent on idempotencyKey (a replay posts nothing) and per row (a number already in the register is exists and is skipped). §H-TENANT.',
      ctxSchema(
        {
          csv: STR,
          rows: { type: 'array', items: ROW },
          cutoverDate: STR,
          offsetAccountId: STR,
          commit: BOOL,
          idempotencyKey: STR,
        },
        ['cutoverDate', 'idempotencyKey'],
      ),
      (ctx, input) => assetImport(ctx, as(input)),
    ),
    ctxAction(
      'asset_import_check',
      'read',
      'The read twin of asset_import\'s dry run (D241 an-io-import): the same input (csv or rows, cutoverDate, offsetAccountId) and the same plan { committed:false, rows: [{ index, number, name, status: create | exists | error, errors }], totals }, but never a commit: commit and idempotencyKey are ignored. The rows that pass are written inside a transaction that is always rolled back, so the plan carries the engine\'s own refusals (period_locked, invalid_offset_account) while nothing is kept. Pure read, §H-TENANT.',
      ctxSchema({ csv: STR, rows: { type: 'array', items: ROW }, cutoverDate: STR, offsetAccountId: STR }, ['cutoverDate']),
      (ctx, input) => assetImportCheck(ctx, as(input)),
    ),
  ];
}
