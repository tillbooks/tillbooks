/**
 * The validations (spec G22 §10.4): named plausibility checks with a formula, the figures behind it
 * and a result, composing EXISTING reads (P5): A08's Bilanz and Saldenbilanz, A16's OP-Liste, A17's
 * as-of payables halves, H04's posted lines and A03's locks. Each answers `pass`, `fail` or
 * `unavailable` (with a reason); a `warn` row's acknowledgement binds `hash`, so a figure that moves
 * voids it by derivation.
 *
 * `formula` is an i18n key (`checklists.validation.<key>.formula`), never on-screen text; `explanation`
 * is the engine's own compact sentence with the figures in base minor, meant for the agent prompt and
 * the audit trail. A validation that throws reads `unavailable` with its reason: an unavailable row is
 * never a dead end (it carries the same fixLink as a failure and an "Erneut prüfen" control).
 *
 * The A38 half (N4, 2026-09-10): `accruals_reversed` reads 1300 and 2300 on the first day after the
 * period end; `vat_accounts_zero` reads the three tax accounts at the period end and REPORTS 2201 beside
 * the last settlement's net; `vat_declared_equals_books` and `umsatzabstimmung` read A38's
 * `vat_annual_reconciliation` of the calendar year; `tax_provision_plausible` compares the posted
 * `steuern` provision with the helper's gross figure net of the OTHER instalments (the preview's own
 * instalment figure includes the posted provision's 8900 line). `bank_balance_matches` compares every bank
 * account, line by line (§12, `./bankCheck.ts`).
 */

import type { WorkspaceContext } from '../context.js';
import { computeBalanceSheet, computeTrialBalance } from '../reports/index.js';
import { listOpenItems } from '../debtors/index.js';
import { payableTieAsOf } from '../purchase/index.js';
import { fiscalYearOf } from '../ledger/index.js';
import { canonicalHashOf } from './hash.js';
import { periodLockOf } from './checks.js';
import { taxProvisionPreview, vatAnnualReconciliation } from '../accruals/index.js';
import { addDays, addMonths } from './deadlines.js';
import { fiscalYearBounds, fiscalYearStartOf, bookMonthsBetween, monthsBetween, type ChecklistPeriod } from './periods.js';
import { accountNetAsOf } from './balances.js';
import { bankPoint, bankPointByOldRule } from './bankCheck.js';
import type { ChecklistValidationKey } from './types.js';
import { lineMonthAmounts, type LineMonthsRow } from '../assets/depreciationSpan.js';
import { chargeTermsOf, type ChargeTerms } from '../assets/chargeTerms.js';

export type ValidationOutcome = 'pass' | 'fail' | 'unavailable';

export interface ValidationResult {
  readonly key: ChecklistValidationKey;
  readonly result: ValidationOutcome;
  /** The i18n key of the formula text. */
  readonly formula: string;
  readonly figures: Record<string, unknown>;
  readonly explanation: string;
  readonly reason?: string;
  /** The hash an acknowledgement binds: the key, the result and the figures, canonical. */
  readonly hash: string;
}

/** D129 Q5: the Vorjahresvergleich warns only when the change exceeds BOTH bounds. */
export const PRIOR_YEAR_PCT_BAND = 50;
export const PRIOR_YEAR_MINOR_BAND = 500_000;

/** Art. 725a OR: a Kapitalverlust when equity covers less than half of Kapital plus gesetzliche Reserven. */
export const CAPITAL_LOSS_RATIO = 0.5;

function formulaKey(key: ChecklistValidationKey): string {
  return `checklists.validation.${key}.formula`;
}

function finish(key: ChecklistValidationKey, result: ValidationOutcome, figures: Record<string, unknown>, explanation: string, reason?: string): ValidationResult {
  const hash = canonicalHashOf({ key, result, figures });
  return reason === undefined
    ? { key, result, formula: formulaKey(key), figures, explanation, hash }
    : { key, result, formula: formulaKey(key), figures, explanation, reason, hash };
}

function unavailable(key: ChecklistValidationKey, reason: string, figures: Record<string, unknown> = {}): ValidationResult {
  return finish(key, 'unavailable', figures, `${key}: unavailable (${reason})`, reason);
}

// --- The implemented validations --------------------------------------------------------------

function locksOnAllMonths(ctx: WorkspaceContext, period: ChecklistPeriod): ValidationResult {
  const key = 'locks_on_all_months';
  const months = bookMonthsBetween(ctx, period).slice(0, -1);
  const locked = months.filter((m) => periodLockOf(ctx, m) !== undefined);
  const missing = months.filter((m) => !locked.includes(m));
  const figures = { months, locked, missing };
  return finish(key, missing.length === 0 ? 'pass' : 'fail', figures, `${locked.length} of ${months.length} months locked; missing: ${missing.join(', ') || 'none'}`);
}

/**
 * The two terms only a book with foreign currency has (A22 §4a.5): the unrealised revaluation standing on the account and
 * the francs a credit applied at another rate left there. Named when not zero, and left out otherwise: the figures are
 * hashed, and an acknowledgement given before must keep its hash in a book that has neither.
 */
function foreignTerms(from: object): Record<string, number> {
  const { revaluationMinor, settlementDifferenceMinor } = from as { revaluationMinor?: number; settlementDifferenceMinor?: number };
  return {
    ...(revaluationMinor ? { revaluationMinor } : {}),
    ...(settlementDifferenceMinor ? { settlementDifferenceMinor } : {}),
  };
}

function openItemsDebtors(ctx: WorkspaceContext, period: ChecklistPeriod): ValidationResult {
  const key = 'open_items_debtors';
  const res = listOpenItems(ctx, { asOf: period.periodEnd });
  if (!res.ok) return unavailable(key, res.error ?? 'list_open_items refused');
  const openMinor = Number(res.workspaceBaseTotalOpenMinor ?? 0);
  const ledgerMinor = Number(res.receivablesBalanceMinor ?? 0);
  const differenceMinor = Number(res.reconciliationDifferenceMinor ?? 0);
  const figures = { asOf: period.periodEnd, openItemsMinor: openMinor, ledger1100Minor: ledgerMinor, differenceMinor, ...foreignTerms(res) };
  return finish(key, differenceMinor === 0 ? 'pass' : 'fail', figures, `open items ${openMinor} vs 1100 ${ledgerMinor}: difference ${differenceMinor}`);
}

function openItemsCreditors(ctx: WorkspaceContext, period: ChecklistPeriod): ValidationResult {
  const key = 'open_items_creditors';
  const asOf = period.periodEnd;
  const tie = payableTieAsOf(ctx, asOf);
  const { openMinor, onAccountMinor, payablesBalanceMinor: ledgerMinor, differenceMinor } = tie;
  const figures = { asOf, openBillsMinor: openMinor, onAccountMinor, ledger2000Minor: ledgerMinor, differenceMinor, ...foreignTerms(tie) };
  return finish(key, differenceMinor === 0 ? 'pass' : 'fail', figures, `open bills ${openMinor} less on-account ${onAccountMinor} vs 2000 ${ledgerMinor}: difference ${differenceMinor}`);
}

interface ChargedLineRow extends LineMonthsRow {
  asset_id: string;
  number: string;
  depreciation_method: string;
  /** The cost when the line was booked: a later addition, split or refund does not judge it. */
  cost_rappen: number;
  /** The line's row in the asset register, which its terms are kept under. */
  transaction_id: string;
  useful_life_months: number | null;
  declining_rate_bp: number | null;
  accumulated_before_rappen: number;
}

/**
 * Per asset charged in the period: the charge may not exceed the asset's own resolved rate on the
 * right base, pro rata to the months charged. Declining balance: `declining_rate_bp` on the Buchwert
 * the engine took (`asset_charge_terms.opening_base`: the value at the start of the business year, else
 * the value before each month); straight line: `12 / useful_life_months` on the Anschaffungswert
 * (the Merkblatt A 1995 halving rule, applied to a rate that is already the straight-line one). A
 * charge above that is what the H04 override path or a hand-posted line produces, and it warns. The
 * tolerance is one percent plus one Rappen for rounding.
 *
 * A run line is read by its MONTHS (`lineMonthAmounts`, critic 25.11 P1), never by the run's name: a
 * catch-up line of November to February puts two months into each year, a quarterly or a yearly run
 * (`2026-Q1`, `2026`) counts in the windows its months fall in, and the month count is months, not
 * lines.
 */
function depreciationWithinLimit(ctx: WorkspaceContext, period: ChecklistPeriod): ValidationResult {
  const key = 'depreciation_within_limit';
  const months = monthsBetween(period.periodStart, period.periodEnd);
  const first = months[0] ?? period.periodStart.slice(0, 7);
  const last = months[months.length - 1] ?? period.periodEnd.slice(0, 7);
  // Every posted line up to the window's end: the earlier ones give the accumulated value each month
  // (and each year) opened on. §H-TENANT on every join.
  const rows = ctx.store.db
    .prepare(
      `SELECT l.asset_id, a.number, a.depreciation_method,
              a.useful_life_months, a.declining_rate_bp, l.amount_rappen, l.accumulated_before_rappen,
              l.from_period, l.months, l.month_amounts, r.period, r.period_end, t.id AS transaction_id,
              (SELECT SUM(c.delta_cost_rappen) FROM asset_transaction c
                WHERE c.workspace_id = t.workspace_id AND c.asset_id = t.asset_id AND c.rowid < t.rowid) AS cost_rappen
         FROM asset_depreciation_line l
         JOIN asset_depreciation_run r ON r.id = l.run_id AND r.workspace_id = l.workspace_id
         JOIN asset a ON a.id = l.asset_id AND a.workspace_id = l.workspace_id
         JOIN asset_transaction t ON t.workspace_id = l.workspace_id AND t.asset_id = l.asset_id AND t.type = 'depreciation' AND t.journal_entry_id = r.journal_entry_id
        WHERE l.workspace_id = ? AND r.status = 'posted' AND COALESCE(l.from_period, r.period_end, r.period) <= ?
        ORDER BY a.number ASC, l.accumulated_before_rappen ASC, l.id ASC`,
    )
    .all(ctx.workspaceId, last) as ChargedLineRow[];
  const byAsset = new Map<string, { row: ChargedLineRow; charges: { month: string; amount: number; line: ChargedLineRow; value: number; terms: ChargeTerms | undefined }[] }>();
  const termsOf = new Map<string, Map<string, ChargeTerms>>();
  for (const r of rows) {
    let entry = byAsset.get(r.asset_id);
    if (entry === undefined) {
      entry = { row: r, charges: [] };
      byAsset.set(r.asset_id, entry);
      termsOf.set(r.asset_id, chargeTermsOf(ctx, r.asset_id));
    }
    const terms = termsOf.get(r.asset_id)?.get(r.transaction_id);
    let accum = r.accumulated_before_rappen;
    for (const [month, amount] of lineMonthAmounts(r)) {
      entry.charges.push({ month, amount, line: r, value: r.cost_rappen - accum, terms });
      accum += amount;
    }
  }
  const missing: string[] = [];
  const assets: Array<{ assetNumber: string; method: string; chargedMinor: number; limitMinor: number | null; exceeds: boolean }> = [];
  for (const { row: r, charges } of byAsset.values()) {
    const inWindow = charges.filter((c) => c.month >= first && c.month <= last);
    if (inWindow.length === 0) continue;
    const charged = inWindow.reduce((t, c) => t + c.amount, 0);
    if (inWindow.some((c) => c.terms === undefined)) missing.push(r.number);
    // Each month by the terms and the cost it was charged at: neither a later refund nor a later change judges it.
    const limits = inWindow.map((c): number | null => {
      const { terms } = c;
      if (terms === undefined) return null;
      if (terms.method === 'declining_balance' && terms.rateBp !== null) return ((terms.openingBase?.[c.month] ?? c.value) * terms.rateBp) / (10_000 * 12);
      if (terms.method !== 'straight_line' || terms.life === null || terms.life <= 0) return null;
      const even = (c.line.cost_rappen - terms.residual) / terms.life;
      if (terms.lifeFrom === null) return even;
      // A life corrected in use, or a refund that was spread: what is left goes over the months left.
      const from = c.line.from_period ?? c.line.period;
      const left = Math.max(1, terms.life - (monthsBetween(`${terms.lifeFrom}-01`, `${from}-01`).length - 1));
      return Math.max(even, (c.line.cost_rappen - terms.residual - c.line.accumulated_before_rappen) / left);
    });
    const limit = limits.some((n) => n === null) ? null : Math.round(limits.reduce((t: number, n) => t + (n as number), 0));
    const exceeds = limit !== null && charged > Math.round(limit * 1.01) + 1;
    assets.push({ assetNumber: r.number, method: r.depreciation_method, chargedMinor: charged, limitMinor: limit, exceeds });
  }
  const exceeding = assets.filter((a) => a.exceeds).map((a) => a.assetNumber);
  const figures = { months, assets, exceeding, ...(missing.length > 0 ? { termsMissing: missing } : {}) };
  // A charge without its terms cannot be judged, which is no pass.
  return finish(key, exceeding.length > 0 ? 'fail' : missing.length > 0 ? 'unavailable' : 'pass', figures, `${assets.length} assets charged, ${exceeding.length} above the asset's own rate: ${exceeding.join(', ') || 'none'}`);
}

function balanceEquation(ctx: WorkspaceContext, period: ChecklistPeriod): ValidationResult {
  const key = 'balance_equation';
  const bs = computeBalanceSheet(ctx, { asOf: period.periodEnd });
  if (!bs.ok) return unavailable(key, bs.error ?? 'balance_sheet refused');
  const tb = computeTrialBalance(ctx, { periodStart: period.periodStart, periodEnd: period.periodEnd });
  if (!tb.ok) return unavailable(key, tb.error ?? 'trial_balance refused');
  const totals = (tb.totals ?? {}) as { debitMinor?: number; creditMinor?: number };
  const aktivenMinor = Number(bs.aktivenMinor ?? 0);
  const passivenMinor = Number(bs.passivenMinor ?? 0);
  const debitMinor = Number(totals.debitMinor ?? 0);
  const creditMinor = Number(totals.creditMinor ?? 0);
  const figures = { asOf: period.periodEnd, aktivenMinor, passivenMinor, debitMinor, creditMinor };
  const pass = aktivenMinor === passivenMinor && debitMinor === creditMinor;
  return finish(key, pass ? 'pass' : 'fail', figures, `Aktiven ${aktivenMinor} vs Passiven ${passivenMinor}; Soll ${debitMinor} vs Haben ${creditMinor}`);
}

/**
 * Net (debit minus credit) per P&L account over the POSTED, NON-CLOSE entries of a window: the
 * `statementsHashOf` income shape (spec §10.2). A02's trial balance carries no close exclusion, and
 * the seal's own entry (`source = 'close'`, dated the fiscal year end) zeroes every P&L account: read
 * through it, a sealed prior year answers `first_year` and a sealed current year flags every account
 * and moves the acknowledgement hash, so the sealed year's run could never read `done`.
 */
function plNetByAccount(ctx: WorkspaceContext, periodStart: string, periodEnd: string): Map<string, number> {
  const rows = ctx.store.db
    .prepare(
      `SELECT a.number AS number, SUM(l.base_debit_minor) - SUM(l.base_credit_minor) AS net
         FROM journal_line l
         JOIN journal_entry e ON e.id = l.entry_id
         JOIN account a ON a.id = l.account_id
        WHERE e.workspace_id = ? AND e.status = 'posted' AND e.source <> 'close'
          AND e.date >= ? AND e.date <= ? AND a.type IN ('income', 'expense')
        GROUP BY a.number HAVING net <> 0
        ORDER BY a.number ASC`,
    )
    .all(ctx.workspaceId, periodStart, periodEnd) as { number: string; net: number }[];
  return new Map(rows.map((r) => [r.number, r.net]));
}

function priorYearComparison(ctx: WorkspaceContext, period: ChecklistPeriod): ValidationResult {
  const key = 'prior_year_comparison';
  const prior = { periodStart: addMonths(period.periodStart, -12), periodEnd: addMonths(period.periodEnd, -12) };
  const current = plNetByAccount(ctx, period.periodStart, period.periodEnd);
  const previous = plNetByAccount(ctx, prior.periodStart, prior.periodEnd);
  if (previous.size === 0) return unavailable(key, 'first_year', { prior });
  const accounts: Array<{ number: string; currentMinor: number; priorMinor: number; deltaMinor: number; deltaPct: number | null; flagged: boolean }> = [];
  for (const number of [...new Set([...current.keys(), ...previous.keys()])].sort()) {
    const currentMinor = current.get(number) ?? 0;
    const priorMinor = previous.get(number) ?? 0;
    const deltaMinor = currentMinor - priorMinor;
    const deltaPct = priorMinor === 0 ? null : Math.round((Math.abs(deltaMinor) / Math.abs(priorMinor)) * 100);
    const flagged = Math.abs(deltaMinor) > PRIOR_YEAR_MINOR_BAND && (deltaPct === null || deltaPct > PRIOR_YEAR_PCT_BAND);
    accounts.push({ number, currentMinor, priorMinor, deltaMinor, deltaPct, flagged });
  }
  const flagged = accounts.filter((a) => a.flagged).map((a) => a.number);
  const figures = { prior, bands: { pct: PRIOR_YEAR_PCT_BAND, minor: PRIOR_YEAR_MINOR_BAND }, accounts, flagged };
  return finish(key, flagged.length === 0 ? 'pass' : 'fail', figures, `${accounts.length} P&L accounts compared, ${flagged.length} moved beyond both bands: ${flagged.join(', ') || 'none'}`);
}

/**
 * Art. 725a OR: equity (the equity accounts as of the period end plus the fiscal-year result to that
 * date, so a posted close and an open year read the same) against half of Kapital (28xx below 2850,
 * which is the Einzelfirma's Privat) plus the gesetzliche Reserven (2900 to 2959: the gesetzliche
 * Kapitalreserve and the gesetzliche Gewinnreserve; 2960 onwards are freiwillige Reserven and the
 * Gewinnvortrag, which do not count). No capital on the books means nothing to measure against:
 * `unavailable` with `no_capital`, never a pass. A Genossenschaft is held to the rule only "mit Anteilscheinen"
 * (Art. 903 Abs. 2 OR): without Genossenschaftskapital on 28xx it does not apply, whatever stands on the reserves.
 */
export const NO_SHARE_CERTIFICATES = 'no_share_certificates';
function capitalLoss(ctx: WorkspaceContext, period: ChecklistPeriod, legalForm: string | null): ValidationResult {
  const key = 'capital_loss';
  const fys = fiscalYearStartOf(ctx);
  const fy = fiscalYearBounds(fiscalYearOf(period.periodEnd, fys), fys);
  const db = ctx.store.db;
  const creditNet = (typeClause: string, from: string | null): number => {
    const row = db
      .prepare(
        `SELECT COALESCE(SUM(l.base_credit_minor) - SUM(l.base_debit_minor), 0) AS net
           FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id JOIN account a ON a.id = l.account_id
          WHERE e.workspace_id = ? AND e.status = 'posted' AND e.date <= ? ${from === null ? '' : 'AND e.date >= ?'} AND ${typeClause}`,
      )
      .get(...(from === null ? [ctx.workspaceId, period.periodEnd] : [ctx.workspaceId, period.periodEnd, from])) as { net: number };
    return row.net;
  };
  const equityAccountsMinor = creditNet(`a.type = 'equity'`, null);
  const resultMinor = creditNet(`a.type IN ('income', 'expense')`, fy.periodStart);
  const equityMinor = equityAccountsMinor + resultMinor;
  const kapitalMinor = creditNet(`a.number >= '2800' AND a.number < '2850'`, null);
  const reservenMinor = creditNet(`a.number >= '2900' AND a.number < '2960'`, null);
  const baseMinor = kapitalMinor + reservenMinor;
  const thresholdMinor = Math.round(baseMinor * CAPITAL_LOSS_RATIO);
  const figures = { asOf: period.periodEnd, equityAccountsMinor, resultMinor, equityMinor, kapitalMinor, reservenMinor, baseMinor, thresholdMinor };
  if (legalForm === 'genossenschaft' && kapitalMinor <= 0) return unavailable(key, NO_SHARE_CERTIFICATES, figures);
  if (baseMinor <= 0) return unavailable(key, 'no_capital', figures);
  return finish(key, equityMinor >= thresholdMinor ? 'pass' : 'fail', figures, `equity ${equityMinor} vs half of Kapital plus gesetzliche Reserven ${thresholdMinor}`);
}

// --- The A38 and A20 validations (N4) -----------------------------------------------------------

/**
 * Every bank account at the period end, line by line (§12). A sealed year answers what it answered when it was sealed (§12.4):
 * a rule or a statement that comes later never opens it. One sealed before answers were stored is read by the old rule.
 */
function bankBalanceMatches(ctx: WorkspaceContext, period: ChecklistPeriod): ValidationResult {
  const key = 'bank_balance_matches';
  const seal = ctx.store.db
    .prepare("SELECT sealed_answer FROM period_lock WHERE workspace_id = ? AND period = ? AND kind = 'hard' AND reason = 'year_close'")
    .get(ctx.workspaceId, period.label) as { sealed_answer: string | null } | undefined;
  if (seal !== undefined && seal.sealed_answer !== null) return JSON.parse(seal.sealed_answer) as ValidationResult;
  const { result, figures, summary, reason } = seal === undefined ? bankPoint(ctx, period) : bankPointByOldRule(ctx, period);
  return finish(key, result, figures, summary, reason);
}

/** Keep the answer with the seal of the year, in the seal's transaction. `answer` was read before the year was sealed. */
export function storeSealedBankAnswer(ctx: WorkspaceContext, year: string, answer: ValidationResult): void {
  ctx.store.db
    .prepare("UPDATE period_lock SET sealed_answer = ? WHERE workspace_id = ? AND period = ? AND kind = 'hard' AND reason = 'year_close'")
    .run(JSON.stringify(answer), ctx.workspaceId, year);
}

/** 1300 = 2300 = 0 on the first day after the period end (an A38 pair passes by construction). */
function accrualsReversed(ctx: WorkspaceContext, period: ChecklistPeriod): ValidationResult {
  const key = 'accruals_reversed';
  const dayAfter = addDays(period.periodEnd, 1);
  const active = accountNetAsOf(ctx, '1300', dayAfter) ?? 0;
  const passive = accountNetAsOf(ctx, '2300', dayAfter) ?? 0;
  const figures = { asOf: dayAfter, account1300Minor: active, account2300Minor: passive };
  return finish(key, active === 0 && passive === 0 ? 'pass' : 'fail', figures, `1300 ${active}, 2300 ${passive} on ${dayAfter}`);
}

/**
 * The three tax accounts read zero at the period end; 2201 and the last settlement's net are reported
 * beside them (reconciled 2026-09-10: a last period already paid reads zero on 2201, so it is a figure
 * for the reader, not a condition).
 */
function vatAccountsZero(ctx: WorkspaceContext, period: ChecklistPeriod): ValidationResult {
  const key = 'vat_accounts_zero';
  const asOf = period.periodEnd;
  const a1170 = accountNetAsOf(ctx, '1170', asOf) ?? 0;
  const a1171 = accountNetAsOf(ctx, '1171', asOf) ?? 0;
  const a2200 = accountNetAsOf(ctx, '2200', asOf) ?? 0;
  const a2201 = accountNetAsOf(ctx, '2201', asOf);
  const last = ctx.store.db
    .prepare(`SELECT period_label, net_minor FROM vat_settlement WHERE workspace_id = ? AND status = 'posted' AND period_end <= ? ORDER BY period_start DESC LIMIT 1`)
    .get(ctx.workspaceId, asOf) as { period_label: string; net_minor: number } | undefined;
  const nonZero = [
    ...(a1170 !== 0 ? ['1170'] : []),
    ...(a1171 !== 0 ? ['1171'] : []),
    ...(a2200 !== 0 ? ['2200'] : []),
  ];
  const figures = { asOf, account1170Minor: a1170, account1171Minor: a1171, account2200Minor: a2200, account2201Minor: a2201, lastSettlement: last === undefined ? null : { period: last.period_label, netMinor: last.net_minor }, nonZero };
  return finish(key, nonZero.length === 0 ? 'pass' : 'fail', figures, `1170 ${a1170}, 1171 ${a1171}, 2200 ${a2200} at ${asOf}; non-zero: ${nonZero.join(', ') || 'none'}`);
}

/** The calendar year the period ends in: the MWST Steuerperiode (MWSTG Art. 34 Abs. 2). */
function taxYearOf(period: ChecklistPeriod): string {
  return period.periodEnd.slice(0, 4);
}

function reconciliationOf(ctx: WorkspaceContext, period: ChecklistPeriod): { ok: true; res: Record<string, unknown> } | { ok: false; reason: string; figures: Record<string, unknown> } {
  const year = taxYearOf(period);
  const res = vatAnnualReconciliation(ctx, { year });
  if (!res.ok) return { ok: false, reason: res.error ?? 'vat_annual_reconciliation refused', figures: { year } };
  if (res.applicable === false) return { ok: false, reason: 'needs_vat_config', figures: { year, method: res.method ?? null } };
  const unfiled = Array.isArray(res.unfiledPeriods) ? (res.unfiledPeriods as string[]) : [];
  const refused = Array.isArray(res.refusedPeriods) ? (res.refusedPeriods as string[]) : [];
  if (unfiled.length > 0) return { ok: false, reason: 'unfiled_periods', figures: { year, unfiledPeriods: unfiled } };
  if (refused.length > 0) return { ok: false, reason: 'periods_not_computable', figures: { year, refusedPeriods: refused } };
  return { ok: true, res: res as Record<string, unknown> };
}

/** Σ Ziffer 399 = the net credit booked on 2200; Σ Ziffer 400 + 405 = the net debit booked on 1170 + 1171, over the calendar year. */
function vatDeclaredEqualsBooks(ctx: WorkspaceContext, period: ChecklistPeriod): ValidationResult {
  const key = 'vat_declared_equals_books';
  const rec = reconciliationOf(ctx, period);
  if (!rec.ok) return unavailable(key, rec.reason, rec.figures);
  const year = taxYearOf(period);
  const periods = rec.res.periods as { ziffer399Minor: number; ziffer400405Minor: number }[];
  const declaredOutputMinor = periods.reduce((sum, p) => sum + p.ziffer399Minor, 0);
  const vorsteuer = rec.res.vorsteuer as { applicable: boolean; bookedInputMinor: number; declaredZiffer400405Minor: number; differenceMinor: number };
  // The output side: what the books credited to 2200 over the year, the settlement transfers excluded
  // (they move the balance to 2201 and are not tax).
  const booked = ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(l.base_credit_minor) - SUM(l.base_debit_minor), 0) AS net
         FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id JOIN account a ON a.id = l.account_id
        WHERE e.workspace_id = ? AND e.status = 'posted' AND a.number = '2200' AND e.source <> 'vat_settlement'
          AND e.date >= ? AND e.date <= ?`,
    )
    .get(ctx.workspaceId, `${year}-01-01`, `${year}-12-31`) as { net: number };
  const outputDifferenceMinor = booked.net - declaredOutputMinor;
  const inputDifferenceMinor = vorsteuer.applicable ? vorsteuer.differenceMinor : 0;
  const figures = {
    year,
    output: { bookedMinor: booked.net, declaredZiffer399Minor: declaredOutputMinor, differenceMinor: outputDifferenceMinor },
    input: { applicable: vorsteuer.applicable, bookedMinor: vorsteuer.bookedInputMinor, declaredZiffer400405Minor: vorsteuer.declaredZiffer400405Minor, differenceMinor: inputDifferenceMinor },
  };
  const pass = outputDifferenceMinor === 0 && inputDifferenceMinor === 0;
  return finish(key, pass ? 'pass' : 'fail', figures, `2200 booked ${booked.net} vs declared ${declaredOutputMinor}; Vorsteuer booked ${vorsteuer.bookedInputMinor} vs declared ${vorsteuer.declaredZiffer400405Minor}`);
}

/** Art. 128 Abs. 2 MWSTV: the adjusted revenue per the statements equals Σ Ziffer 200 of the year's returns. */
function umsatzabstimmung(ctx: WorkspaceContext, period: ChecklistPeriod): ValidationResult {
  const key = 'umsatzabstimmung';
  const rec = reconciliationOf(ctx, period);
  if (!rec.ok) return unavailable(key, rec.reason, rec.figures);
  const umsatz = rec.res.umsatz as { revenuePerStatementsMinor: number; adjustments: { kind: string; amountMinor: number }[]; adjustedRevenueMinor: number; declaredZiffer200Minor: number; differenceMinor: number };
  // Reductions the returns show on Ziffer 235 stand as a figure of their own: without it nobody sees why the adjusted
  // revenue is above the one in the statements. Absent while they are deducted in 200.
  const reductions = umsatz.adjustments.find((a) => a.kind === 'vat_reductions');
  const { revenuePerStatementsMinor, ...rest } = umsatz;
  const figures = { year: taxYearOf(period), revenuePerStatementsMinor, ...(reductions !== undefined ? { declaredZiffer235Minor: reductions.amountMinor } : {}), ...rest };
  return finish(key, umsatz.differenceMinor === 0 ? 'pass' : 'fail', figures, `adjusted revenue ${umsatz.adjustedRevenueMinor} vs Σ Ziffer 200 ${umsatz.declaredZiffer200Minor}: difference ${umsatz.differenceMinor}`);
}

/** D129 Q5-style band for the tax provision: five percent either way of the helper's figure. */
export const TAX_PROVISION_BAND_PCT = 5;

/**
 * The posted `steuern` provision against the ZStB 27/1 helper. The helper's `instalmentsMinor` is the
 * year's net debit on 8900, which includes the posted provision's own expense line, so the figure to
 * compare with is `gross - (instalments - posted)`: the gross provision net of the OTHER instalments.
 */
function taxProvisionPlausible(ctx: WorkspaceContext, period: ChecklistPeriod): ValidationResult {
  const key = 'tax_provision_plausible';
  const posted = ctx.store.db
    .prepare("SELECT id, amount_minor FROM provision WHERE workspace_id = ? AND period_end = ? AND reason = 'steuern' AND status IN ('posted', 'released') ORDER BY created_at ASC")
    .all(ctx.workspaceId, period.periodEnd) as { id: string; amount_minor: number }[];
  if (posted.length === 0) return unavailable(key, 'no_tax_provision', { periodEnd: period.periodEnd });
  const postedMinor = posted.reduce((s, p) => s + p.amount_minor, 0);
  const preview = taxProvisionPreview(ctx, { periodEnd: period.periodEnd });
  if (!preview.ok) return unavailable(key, preview.error ?? 'tax_provision_preview refused', { periodEnd: period.periodEnd, postedMinor });
  if (preview.applicable === false) return unavailable(key, String(preview.reason ?? 'not_applicable'), { periodEnd: period.periodEnd, postedMinor });
  const grossMinor = Number(preview.grossProvisionMinor ?? 0);
  const instalmentsMinor = Number(preview.instalmentsMinor ?? 0);
  const expectedMinor = Math.max(0, grossMinor - (instalmentsMinor - postedMinor));
  const toleranceMinor = Math.round((expectedMinor * TAX_PROVISION_BAND_PCT) / 100);
  const differenceMinor = postedMinor - expectedMinor;
  const figures = { periodEnd: period.periodEnd, provisionIds: posted.map((p) => p.id), postedMinor, expectedMinor, grossMinor, otherInstalmentsMinor: instalmentsMinor - postedMinor, rateBp: preview.rateBp ?? null, toleranceMinor, differenceMinor, bandPct: TAX_PROVISION_BAND_PCT };
  return finish(key, Math.abs(differenceMinor) <= toleranceMinor ? 'pass' : 'fail', figures, `posted ${postedMinor} vs expected ${expectedMinor} (±${toleranceMinor}): difference ${differenceMinor}`);
}

/** Evaluate one validation. `legalForm` is the form the run stands on, which may differ from the profile's. Never throws: an exception is an `unavailable` result carrying its message. */
export function evaluateValidation(ctx: WorkspaceContext, key: ChecklistValidationKey, period: ChecklistPeriod, legalForm: string | null = null): ValidationResult {
  try {
    switch (key) {
      case 'locks_on_all_months':
        return locksOnAllMonths(ctx, period);
      case 'open_items_debtors':
        return openItemsDebtors(ctx, period);
      case 'open_items_creditors':
        return openItemsCreditors(ctx, period);
      case 'depreciation_within_limit':
        return depreciationWithinLimit(ctx, period);
      case 'balance_equation':
        return balanceEquation(ctx, period);
      case 'prior_year_comparison':
        return priorYearComparison(ctx, period);
      case 'capital_loss':
        return capitalLoss(ctx, period, legalForm);
      case 'bank_balance_matches':
        return bankBalanceMatches(ctx, period);
      case 'accruals_reversed':
        return accrualsReversed(ctx, period);
      case 'vat_accounts_zero':
        return vatAccountsZero(ctx, period);
      case 'vat_declared_equals_books':
        return vatDeclaredEqualsBooks(ctx, period);
      case 'umsatzabstimmung':
        return umsatzabstimmung(ctx, period);
      case 'tax_provision_plausible':
        return taxProvisionPlausible(ctx, period);
    }
  } catch (e) {
    return unavailable(key, e instanceof Error ? e.message : String(e));
  }
}
