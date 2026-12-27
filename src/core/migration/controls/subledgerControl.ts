/**
 * G11, `stock_control` and `asset_control` (owner 02.12.2026, the sub-ledger opening classes): the
 * migrated stock position and the migrated asset register, each against its control-account line in
 * A04's opening entry, at ZERO tolerance.
 *
 * Both are STRUCTURAL (`declarable: false`): the module computes both sides itself, the sub-ledger by
 * running the commit's own writer inside a transaction that is always rolled back
 * (`subledgerOpening.dryRunTieOut`), the GL side by J06's / H07's own reconciliation read in that same
 * transaction. So the figure the check approves is the figure the commit will produce, and a
 * one-Rappen difference is `failed` and refuses G09's commit at gate condition 2.
 *
 * FAIL CLOSED: a reconciliation that cannot be read, or a row the writer refuses, is one `failed`
 * finding on scope `workspace` naming the reason, never an empty (and therefore silent) result. The
 * audited way past a deliberate difference is `migration_waive_control`, with its reason.
 */

import type { WorkspaceContext } from '../../context.js';
import type { PlanRow, StepRow } from '../plan.js';
import type { ParsedRow } from '../adapters/parse.js';
import type { ControlFinding, ControlModule } from './registry.js';
import { dryRunTieOut } from '../subledgerOpening.js';

function chf(minor: number): string {
  const sign = minor < 0 ? '-' : '';
  const abs = Math.abs(minor);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

function findingsFor(ctx: WorkspaceContext, plan: PlanRow, step: StepRow, rows: readonly ParsedRow[]): ControlFinding[] {
  const tie = dryRunTieOut(ctx, plan, step, rows);
  if (!tie.ok) {
    return [
      {
        scope: 'workspace',
        computedMinor: null,
        inputsPresent: true,
        selfStatus: 'failed',
        detail: `${tie.reason}: ${JSON.stringify(tie.detail)}`,
      },
    ];
  }
  return tie.findings.map((f) => ({
    scope: f.scope,
    computedMinor: f.differenceMinor,
    inputsPresent: true,
    selfStatus: f.differenceMinor === 0 ? ('passed' as const) : ('failed' as const),
    detail:
      f.differenceMinor === 0
        ? `Nebenbuch ${chf(f.subLedgerMinor)} == Hauptbuch ${chf(f.glMinor)}`
        : `Nebenbuch ${chf(f.subLedgerMinor)}, Hauptbuch ${chf(f.glMinor)}, Differenz ${chf(f.differenceMinor)}${f.reason === undefined ? '' : ` (${f.reason})`}`,
  }));
}

export const stockControl: ControlModule = {
  kind: 'stock_control',
  declarable: false,
  appliesTo: (step) => step.data_class === 'inventory',
  compute(ctx, plan, step, env) {
    return findingsFor(ctx, plan, step, env.rows);
  },
};

export const assetControl: ControlModule = {
  kind: 'asset_control',
  declarable: false,
  appliesTo: (step) => step.data_class === 'fixed_assets',
  compute(ctx, plan, step, env) {
    return findingsFor(ctx, plan, step, env.rows);
  },
};
