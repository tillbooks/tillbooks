/**
 * Lohn L4 (R-L87): WHOSE WAGE OF WHICH MONTH IS SETTLED, AND BY WHICH RUN. The one definition; whoever asks whether a
 * person was paid for a month (the guard against a second payment, the paid state of an in-house run, the limit of an
 * advance, the declared dates of a waiver, the list of runs) asks here, so no reader can know a way of settling another
 * one does not.
 *
 * A run settled the wage of a person when it stands (its entry is live now, `isLiveNow`) and it
 *  - wired any part of it: to the person, to a second account, to a garnishment office,
 *  - kept it for an open advance or for a net-pay claim, wholly or in part, or
 *  - carried it, being below zero, as a claim on the person (a net-pay run or a claim-only run).
 * A transfer that pays a returned one again (US-Q02.21) settles nothing of its own: the run it repeats stands as long as
 * it does (`resendChain.ts`), and settled the wage.
 * Spesen are no wage. They only ever ride beside a wage that one of the three settled, so they decide nothing here.
 *
 * Read only. §H-TENANT: every table is read with the workspace.
 */

import type { WorkspaceContext } from '../context.js';
import { isLiveNow } from '../ledger/reversalChain.js';
import type { GarnishTerms, MonthPayment } from './offsets.js';
import { correctionPayments } from './runLinks.js';

export interface SettledWage {
  readonly runId: string;
  readonly kind: 'net_pay' | 'claim_only';
  readonly entryId: string;
  readonly runMonth: string;
  /** The run's pay day; for a claim-only run the day of its entry (R-L62). */
  readonly paidOn: string;
  readonly employeeId: string;
  /** The net the run settled: below zero for a wage carried as a claim. */
  readonly netMinor: number;
  /** What reached a bank account of it, garnishment and split included; Spesen are not in it. */
  readonly wiredMinor: number;
  /** The payment of a correction computed in TILL: a difference, not the wage of the month. */
  readonly correction: boolean;
}

interface PartRow {
  run_id: string;
  kind: SettledWage['kind'];
  entry_id: string;
  run_month: string;
  paid_on: string;
  created_at: string;
  employee_id: string;
  /** The person's whole net as the row states it, or null for a row that is only a part of it. */
  net: number | null;
  part: number;
  wired: number;
}

/** Every settled wage, by month and by the order the runs were made; `by` narrows to a person, a month or both. */
export function settledWages(ctx: WorkspaceContext, by: { readonly employeeId?: string; readonly runMonth?: string }): SettledWage[] {
  const where = `${by.employeeId === undefined ? '' : ' AND p.employee_id = @employeeId'}${by.runMonth === undefined ? '' : ' AND r.run_month = @runMonth'}`;
  const ofRun = (part: string): string =>
    `SELECT r.id AS run_id, 'net_pay' AS kind, r.entry_id, r.run_month, r.execution_date AS paid_on, r.created_at, p.employee_id, p.net, p.part, p.wired
       FROM payroll_net_pay_runs r JOIN (${part}) p ON p.run_id = r.id WHERE r.workspace_id = @ws${where}`;
  const rows = ctx.store.db
    .prepare(
      `${ofRun("SELECT run_id, employee_id, net_minor AS net, 0 AS part, amount_minor AS wired FROM payroll_net_pay_items WHERE workspace_id = @ws AND kind <> 'spesen' AND resends_item_id IS NULL")}
       UNION ALL
       ${ofRun('SELECT o.run_id, a.employee_id, NULL AS net, o.amount_minor AS part, 0 AS wired FROM payroll_advance_offsets o JOIN payroll_advances a ON a.workspace_id = o.workspace_id AND a.id = o.advance_id WHERE o.workspace_id = @ws')}
       UNION ALL
       ${ofRun("SELECT m.run_id, c.employee_id, NULL AS net, m.amount_minor AS part, 0 AS wired FROM payroll_net_claim_moves m JOIN payroll_net_claims c ON c.workspace_id = m.workspace_id AND c.id = m.claim_id WHERE m.workspace_id = @ws AND m.kind = 'offset_by_run'")}
       UNION ALL
       ${ofRun('SELECT run_id, employee_id, net_minor AS net, 0 AS part, 0 AS wired FROM payroll_net_claim_lines WHERE workspace_id = @ws')}
       UNION ALL
       SELECT r.id, 'claim_only', r.entry_id, r.run_month, e.date, r.created_at, p.employee_id, p.net_minor, 0, 0
         FROM payroll_net_claim_runs r
         JOIN journal_entry e ON e.workspace_id = r.workspace_id AND e.id = r.entry_id
         JOIN payroll_net_claim_lines p ON p.workspace_id = r.workspace_id AND p.claim_run_id = r.id
        WHERE r.workspace_id = @ws${where}
        ORDER BY 4, 6, 1`,
    )
    .all({ ws: ctx.workspaceId, ...by }) as PartRow[];
  const corrections = correctionPayments(ctx);
  const stands = new Map<string, boolean>();
  const out = new Map<string, { -readonly [K in keyof SettledWage]: SettledWage[K] } & { stated: boolean }>();
  for (const r of rows) {
    if (!stands.has(r.entry_id)) stands.set(r.entry_id, isLiveNow(ctx, r.entry_id));
    if (stands.get(r.entry_id) !== true) continue;
    const key = JSON.stringify([r.run_id, r.employee_id]);
    const w = out.get(key) ?? { runId: r.run_id, kind: r.kind, entryId: r.entry_id, runMonth: r.run_month, paidOn: r.paid_on, employeeId: r.employee_id, netMinor: 0, wiredMinor: 0, correction: corrections.has(r.run_id), stated: false };
    // A transfer and a claim line state the whole net; a wage kept entirely is the sum of what it was kept for.
    if (r.net !== null) {
      w.netMinor = r.net;
      w.stated = true;
    } else if (!w.stated) w.netMinor += r.part;
    w.wiredMinor += r.wired;
    out.set(key, w);
  }
  return [...out.values()].map(({ stated: _s, ...w }) => w);
}

/**
 * What the standing runs of a month paid a person so far, oldest first: the net less what was kept for an advance or a claim of
 * another month (a claim of this month is wage that was taken off it already), and the garnishment in it. `terms`: today's order.
 */
export function monthPayments(ctx: WorkspaceContext, employeeId: string, runMonth: string, terms: GarnishTerms): MonthPayment[] {
  const sumOf = (sql: string, ...more: string[]): number => (ctx.store.db.prepare(sql).get(ctx.workspaceId, ...more) as { n: number }).n;
  const spell = (t: GarnishTerms): string => JSON.stringify([t.garnish_iban, t.garnish_amount_minor, t.garnish_share_bp, t.garnish_floor_minor]);
  const orderAt = (w: SettledWage): boolean => {
    const { at } = ctx.store.db.prepare(`SELECT created_at AS at FROM ${w.kind === 'net_pay' ? 'payroll_net_pay_runs' : 'payroll_net_claim_runs'} WHERE workspace_id = ? AND id = ?`).get(ctx.workspaceId, w.runId) as { at: string };
    const then = ctx.store.db.prepare('SELECT * FROM payroll_payout_profiles WHERE workspace_id = ? AND employee_id = ? AND created_at <= ? ORDER BY version DESC LIMIT 1').get(ctx.workspaceId, employeeId, at) as GarnishTerms | undefined;
    return then !== undefined && spell(then) === spell(terms) && (then.garnish_until === null || w.paidOn <= then.garnish_until);
  };
  return settledWages(ctx, { employeeId, runMonth }).map((w) => {
    const advances = sumOf('SELECT COALESCE(SUM(o.amount_minor), 0) AS n FROM payroll_advance_offsets o JOIN payroll_advances a ON a.workspace_id = o.workspace_id AND a.id = o.advance_id WHERE o.workspace_id = ? AND o.run_id = ? AND a.employee_id = ?', w.runId, employeeId);
    const claims = sumOf("SELECT COALESCE(SUM(m.amount_minor), 0) AS n FROM payroll_net_claim_moves m JOIN payroll_net_claims c ON c.workspace_id = m.workspace_id AND c.id = m.claim_id WHERE m.workspace_id = ? AND m.run_id = ? AND m.kind = 'offset_by_run' AND c.employee_id = ? AND c.claim_month <> ?", w.runId, employeeId, runMonth);
    const garnishedMinor = sumOf("SELECT COALESCE(SUM(amount_minor), 0) AS n FROM payroll_net_pay_items WHERE workspace_id = ? AND run_id = ? AND employee_id = ? AND kind = 'garnish' AND resends_item_id IS NULL", w.runId, employeeId);
    return { payableMinor: w.netMinor - advances - claims, garnishedMinor, underOrder: orderAt(w) };
  });
}
