/**
 * Q04, the answers the Lohn checklists derive from the books (G22 `derive` keys): whether a month has a
 * person who joined or left, whether anyone is taxed at source, and whether the owner switched a step on.
 *
 * Each off-by-default step (lo-emp-register, lo-emp-exit-docs, lo-qst-nov, lo-elm-manual, lo-ye-2270) hangs on
 * a choice the engine answers `no` while its setting is `off`, so the step is excluded by derivation and the
 * run shows nothing to do. With the setting `on`, the books decide (a start date in the month, an end date
 * in the month, a profile with source tax), or the step is simply in (the portals, the 2270 check). Reads
 * only. §H-TENANT on every query.
 */

import type { WorkspaceContext } from '../context.js';
import { employmentsOfAll, employmentsOrRecord, joinedEmployments } from '../hr/employments.js';
import type { Employment } from '../hr/employments.js';
import { getSetting } from '../settings/settings.js';

export const PAYROLL_DERIVE_KEYS = ['payroll_new_person', 'payroll_exit', 'payroll_source_tax', 'payroll_elm_manual', 'payroll_check_2270'] as const;
export type PayrollDeriveKey = (typeof PAYROLL_DERIVE_KEYS)[number];

const SETTING_OF: Readonly<Record<PayrollDeriveKey, string>> = {
  payroll_new_person: 'payroll.checklist_register',
  payroll_exit: 'payroll.checklist_exit_docs',
  payroll_source_tax: 'payroll.checklist_qst_nov',
  payroll_elm_manual: 'payroll.checklist_elm_manual',
  payroll_check_2270: 'payroll.check_2270',
};

/** Everybody's employments: who left and came back joined twice; two without a free day between them are one. */
function stretches(ctx: WorkspaceContext): Employment[] {
  const states = employmentsOfAll(ctx);
  const rows = ctx.store.db.prepare('SELECT id, starts_on, ends_on FROM employee WHERE workspace_id = ?').all(ctx.workspaceId) as { id: string; starts_on: string; ends_on: string | null }[];
  return rows.flatMap((r) => joinedEmployments(employmentsOrRecord(states.get(r.id), r)));
}

/** `yes` or `no` for the run's period; never null (a setting always answers). */
export function payrollDeriveAnswer(ctx: WorkspaceContext, key: PayrollDeriveKey, period: { periodStart: string; periodEnd: string }): 'yes' | 'no' {
  if (getSetting<string>(ctx, SETTING_OF[key]) !== 'on') return 'no';
  const count = (sql: string, ...params: unknown[]): number => (ctx.store.db.prepare(sql).get(ctx.workspaceId, ...params) as { n: number }).n;
  const within = (day: string | null): boolean => day !== null && day >= period.periodStart && day <= period.periodEnd;
  switch (key) {
    case 'payroll_new_person':
      return stretches(ctx).some((j) => within(j.startsOn)) ? 'yes' : 'no';
    case 'payroll_exit':
      return stretches(ctx).some((j) => within(j.endsOn)) ? 'yes' : 'no';
    case 'payroll_source_tax':
      // Anyone whose profile version valid in the period carries source tax data.
      return count(
        `SELECT COUNT(*) AS n FROM payroll_profile WHERE workspace_id = ? AND valid_from <= ? AND json_extract(data, '$.sourceTax') IS NOT NULL`,
        period.periodEnd,
      ) > 0
        ? 'yes'
        : 'no';
    case 'payroll_elm_manual':
    case 'payroll_check_2270':
      return 'yes';
  }
}
