/**
 * D285 wo-report-pl (17.12.2026): the Erfolgsrechnung per cost centre, the report A01 US-A01.5 promised ("A08 can then
 * report by cost center") and no code delivered. A management report, never the filed statement: the filed
 * Erfolgsrechnung (`computeIncomeStatement`, OR Art. 959b) takes no alternate grouping, so this is a read of its own.
 *
 * One column per cost centre that moved, plus «ohne Kostenstelle» (key `none`) for every line that carries none, in
 * the same OR Art. 959b Abs. 2 sections, signed as contribution to profit. The year-close entry (`source='close'`)
 * is left out, as the Erfolgsrechnung leaves it out (non-author check F11): it zeroes P&L accounts without a cost
 * centre and would empty the «ohne Kostenstelle» column at year end. Everything else counts, so the columns add up
 * to the filed Erfolgsrechnung's result to the Rappen, and the answer says so (`reconciles`).
 *
 * `costCenterId` narrows to one column (a cost centre of this company, or `none`). §H-TENANT on every query: the
 * journal entry, the account and the cost centre are each fenced to the workspace.
 */
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { requireDate } from '../ledger/inputGuards.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { ERFOLG_SECTIONS, erfolgSectionFor } from './sections.js';
import { computeIncomeStatement } from './statements.js';

export interface IncomeStatementByCostCenterInput {
  periodStart: string;
  periodEnd: string;
  /** One column only: a cost centre id of this company, or `none` for the lines without one. */
  costCenterId?: string;
}

/** The column key of the lines without a cost centre. */
export const NO_COST_CENTER = 'none';

export function computeIncomeStatementByCostCenter(ctx: WorkspaceContext, input: IncomeStatementByCostCenterInput): Result {
  const guard = requireDate(input.periodStart, 'periodStart') ?? requireDate(input.periodEnd, 'periodEnd');
  if (guard) return guard;
  if (input.periodStart > input.periodEnd) return err('invalid_input', { field: 'periodEnd', reason: 'before periodStart' });
  const only = input.costCenterId;
  if (only !== undefined) {
    if (typeof only !== 'string' || only === '') return err('invalid_input', { field: 'costCenterId' });
    if (only !== NO_COST_CENTER) {
      const cc = ctx.store.db.prepare('SELECT 1 FROM cost_center WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, only);
      if (cc === undefined) return err('not_found', { field: 'costCenterId', costCenterId: only });
    }
  }

  const rows = ctx.store.db
    .prepare(
      `SELECT a.id AS account_id, a.number, a.name, a.type, l.cost_center_id AS cc,
              COALESCE(SUM(l.base_credit_minor - l.base_debit_minor), 0) AS amount
         FROM journal_line l
         JOIN journal_entry e ON e.id = l.entry_id
         JOIN account a ON a.id = l.account_id
        WHERE e.status = 'posted' AND e.workspace_id = ? AND a.workspace_id = ? AND e.source != 'close'
          AND e.date >= ? AND e.date <= ? AND a.type IN ('income', 'expense')
        GROUP BY a.id, l.cost_center_id
       HAVING amount <> 0
        ORDER BY a.number`,
    )
    .all(ctx.workspaceId, ctx.workspaceId, input.periodStart, input.periodEnd) as {
    account_id: string;
    number: string;
    name: string;
    type: string;
    cc: string | null;
    amount: number;
  }[];

  const keyOf = (cc: string | null) => cc ?? NO_COST_CENTER;
  const picked = only === undefined ? rows : rows.filter((r) => keyOf(r.cc) === only);

  // The columns: every cost centre that moved (in code order), then «ohne Kostenstelle».
  const ccRows = ctx.store.db
    .prepare('SELECT id, code, name, archived FROM cost_center WHERE workspace_id = ? ORDER BY code')
    .all(ctx.workspaceId) as { id: string; code: string; name: string; archived: number }[];
  const moved = new Set(picked.map((r) => keyOf(r.cc)));
  if (only !== undefined) moved.add(only);
  const columns: { key: string; costCenterId: string | null; code: string | null; name: string | null; archived: boolean; resultMinor: number }[] = [];
  for (const c of ccRows) if (moved.has(c.id)) columns.push({ key: c.id, costCenterId: c.id, code: c.code, name: c.name, archived: c.archived === 1, resultMinor: 0 });
  if (moved.has(NO_COST_CENTER)) columns.push({ key: NO_COST_CENTER, costCenterId: null, code: null, name: null, archived: false, resultMinor: 0 });
  const columnByKey = new Map(columns.map((c) => [c.key, c]));

  const sections = ERFOLG_SECTIONS.map((def) => ({
    key: def.key,
    nature: def.nature,
    labels: def.labels,
    lines: [] as { key: string; account: { id: string; number: string; name: string; type: string }; amountMinor: number; byCostCenter: Record<string, number> }[],
    subtotalMinor: 0,
    subtotalByCostCenter: {} as Record<string, number>,
  }));
  const sectionByKey = new Map(sections.map((s) => [s.key, s]));
  const lineOf = new Map<string, (typeof sections)[number]['lines'][number]>();
  for (const r of picked) {
    const section = sectionByKey.get(erfolgSectionFor({ number: r.number }));
    if (section === undefined) continue;
    let line = lineOf.get(r.account_id);
    if (line === undefined) {
      line = { key: r.number, account: { id: r.account_id, number: r.number, name: r.name, type: r.type }, amountMinor: 0, byCostCenter: {} };
      lineOf.set(r.account_id, line);
      section.lines.push(line);
    }
    const k = keyOf(r.cc);
    line.amountMinor += r.amount;
    line.byCostCenter[k] = (line.byCostCenter[k] ?? 0) + r.amount;
    section.subtotalMinor += r.amount;
    section.subtotalByCostCenter[k] = (section.subtotalByCostCenter[k] ?? 0) + r.amount;
    const col = columnByKey.get(k);
    if (col !== undefined) col.resultMinor += r.amount;
  }
  const resultMinor = sections.reduce((n, s) => n + s.subtotalMinor, 0);

  // The tie: across all columns, the result IS the filed Erfolgsrechnung's (same window, same close fence).
  let reconciles: boolean | null = null;
  if (only === undefined) {
    const filed = computeIncomeStatement(ctx, { periodStart: input.periodStart, periodEnd: input.periodEnd });
    reconciles = filed.ok === true && (filed as { reingewinnMinor?: number }).reingewinnMinor === resultMinor;
  }

  return ok({
    period: { start: input.periodStart, end: input.periodEnd },
    baseCurrency: baseCurrencyOf(ctx),
    ...(only !== undefined ? { costCenterId: only } : {}),
    columns,
    sections,
    resultMinor,
    noActivity: picked.length === 0,
    ...(reconciles !== null ? { reconciles } : {}),
  });
}
