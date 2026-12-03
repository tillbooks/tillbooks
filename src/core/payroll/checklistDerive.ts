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

/** `yes` or `no` for the run's period; never null (a setting always answers). */
export function payrollDeriveAnswer(ctx: WorkspaceContext, key: PayrollDeriveKey, period: { periodStart: string; periodEnd: string }): 'yes' | 'no' {
  if (getSetting<string>(ctx, SETTING_OF[key]) !== 'on') return 'no';
  const count = (sql: string, ...params: unknown[]): number => (ctx.store.db.prepare(sql).get(ctx.workspaceId, ...params) as { n: number }).n;
  switch (key) {
    case 'payroll_new_person':
      return count('SELECT COUNT(*) AS n FROM employee WHERE workspace_id = ? AND starts_on BETWEEN ? AND ?', period.periodStart, period.periodEnd) > 0 ? 'yes' : 'no';
    case 'payroll_exit':
      return count('SELECT COUNT(*) AS n FROM employee WHERE workspace_id = ? AND ends_on BETWEEN ? AND ?', period.periodStart, period.periodEnd) > 0 ? 'yes' : 'no';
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
