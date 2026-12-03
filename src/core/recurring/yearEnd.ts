/**
 * D234 W3 (A12 US-A12.37, row acct-accrual, Add now, off): the year-end Abgrenzung of Serien and Mandate.
 *
 * A READ, the `tax_provision_preview` shape: it proposes, A38 creates and posts. Each proposal carries the ready
 * `accrual_create` input (A38's own verb, `src/core/accruals/accrual.ts`), so what the person saw is what A38
 * drafts, and A38 reverses the posted Abgrenzung on the day after the closing date itself. Nothing is written here.
 *
 *  - A Serie invoice ISSUED with a period that runs past the closing date: the part after the date was billed ahead
 *    and is next year's revenue, `deferred_income` (Dr revenue / Cr 2300), per revenue account the issued lines
 *    booked (`document_line.revenue_account_id`, stamped at issue).
 *  - A Serie billed in arrears whose period ended on or before the closing date and is not billed yet, and an ENDED
 *    Mandat period whose fee is not on a posted invoice: earned this year, invoiced next, `accrued_income`
 *    (Dr 1300 / Cr revenue).
 *
 * The share is by WHOLE MONTHS (days for a day-based Serie) until the structured line period (D244) gives a day
 * share; each proposal says which (`basis`). A foreign-currency document or Mandat is listed under `skipped`:
 * an A38 accrual is a base-currency posting (§H-FX, v1).
 *
 * `recurring.year_end_accrual` = `off` (default; OR Art. 958b Abs. 2 lets a small book skip the Abgrenzung)
 * answers no proposals. Every read is scoped to `ctx.workspaceId` (§H-TENANT). Rappen integers throughout.
 * The Mandate are B04's and read under `billing.read`: a caller without it gets the Serien alone and
 * `mandateOmitted: true`.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { addDays, isIsoDate } from './dates.js';
import { schedulePeriodEnd } from './recurring.js';
import { readRetainer, periodsThrough, termsFor, mandateRevenueAccount } from '../retainers/retainers.js';
import { periodEndExclusive as mandatePeriodEnd } from '../retainers/periods.js';
import type { RetainerPeriod } from '../retainers/enums.js';

export interface YearEndAccrualProposal {
  source: 'serie' | 'mandat';
  scheduleId?: string;
  retainerId?: string;
  documentId?: string;
  periodKey: string;
  periodEndExclusive: string;
  kind: 'deferred_income' | 'accrued_income';
  /** The A38 balance account the post books (2300 for deferred, 1300 for accrued income). */
  balanceAccount: '2300' | '1300';
  contraAccount: string;
  amountMinor: number;
  basis: 'months' | 'days';
  share: { part: number; whole: number };
  accrualCreate: {
    kind: 'deferred_income' | 'accrued_income';
    periodEnd: string;
    amountMinor: number;
    contraAccount: string;
    description: string;
    sourceRef: string;
    idempotencyKey: string;
  };
}

export type YearEndAccrualsOk = {
  setting: 'off' | 'propose';
  closingDate: string;
  proposals: YearEndAccrualProposal[];
  skipped: { source: 'serie' | 'mandat'; id: string; periodKey: string; reason: string }[];
  totalMinor: number;
  /** True when the caller lacks `billing.read`, so the Mandat periods were left out. */
  mandateOmitted: boolean;
};

const monthIndex = (iso: string): number => Number(iso.slice(0, 4)) * 12 + Number(iso.slice(5, 7)) - 1;
const dayIndex = (iso: string): number => Math.round(Date.parse(`${iso}T00:00:00Z`) / 86_400_000);

/** The share of [start, endEx) from `from` on: whole months when both bounds sit on the same day of month, else days. */
function shareOf(start: string, endEx: string, from: string): { basis: 'months' | 'days'; part: number; whole: number } {
  const months = monthIndex(endEx) - monthIndex(start);
  if (months > 0 && start.slice(8) === endEx.slice(8)) {
    return { basis: 'months', part: Math.max(0, monthIndex(endEx) - monthIndex(from) - (from.slice(8) > endEx.slice(8) ? 1 : 0)), whole: months };
  }
  return { basis: 'days', part: Math.max(0, dayIndex(endEx) - dayIndex(from)), whole: dayIndex(endEx) - dayIndex(start) };
}

const proRata = (amount: number, part: number, whole: number): number => (whole <= 0 ? 0 : Math.round((amount * part) / whole));

function accountNumber(ctx: WorkspaceContext, accountId: string | null): string | null {
  if (accountId === null) return null;
  const row = ctx.store.db.prepare('SELECT number FROM account WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, accountId) as
    | { number: string }
    | undefined;
  return row?.number ?? null;
}

/** The account number a line of an item books (the item's own account), else the default revenue account. */
function itemAccountNumber(ctx: WorkspaceContext, itemId: string | null | undefined): string {
  if (typeof itemId === 'string' && itemId.length > 0) {
    const row = ctx.store.db.prepare('SELECT revenue_account_id FROM item WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, itemId) as
      | { revenue_account_id: string | null }
      | undefined;
    const number = accountNumber(ctx, row?.revenue_account_id ?? null);
    if (number !== null) return number;
  }
  return mandateRevenueAccount(ctx);
}

function isPosted(ctx: WorkspaceContext, documentId: string | null): boolean {
  if (documentId === null) return false;
  const row = ctx.store.db
    .prepare("SELECT posted_entry_id, status FROM document WHERE workspace_id = ? AND id = ?")
    .get(ctx.workspaceId, documentId) as { posted_entry_id: string | null; status: string } | undefined;
  return row !== undefined && row.posted_entry_id !== null && row.status !== 'cancelled';
}

export function recurringYearEndAccruals(ctx: WorkspaceContext, input: { closingDate?: unknown }): Result<YearEndAccrualsOk> {
  if (!isIsoDate(input.closingDate)) return err('invalid_input', { field: 'closingDate' });
  const closingDate = input.closingDate;
  const setting = getSetting<string>(ctx, 'recurring.year_end_accrual') === 'propose' ? 'propose' : 'off';
  const mandateOmitted = !ctx.capabilities.assert('billing.read').ok;
  const out: YearEndAccrualsOk = { setting, closingDate, proposals: [], skipped: [], totalMinor: 0, mandateOmitted };
  if (setting === 'off') return ok<YearEndAccrualsOk>(out);
  const base = baseCurrencyOf(ctx);
  const dayAfter = addDays(closingDate, 1);
  // D235 critic r5: accrual_create replays a key whatever its state, so a retired (discarded or reversed) accrual moves the key on.
  const retiredStmt = ctx.store.db.prepare(
    "SELECT COUNT(*) AS n FROM accrual WHERE workspace_id = ? AND source_ref = ? AND period_end = ? AND status IN ('discarded', 'reversed')",
  );
  const add = (p: Omit<YearEndAccrualProposal, 'accrualCreate' | 'balanceAccount'>, description: string, ref: string): void => {
    if (p.amountMinor <= 0) return;
    const retired = (retiredStmt.get(ctx.workspaceId, ref, closingDate) as { n: number }).n;
    out.proposals.push({
      ...p,
      balanceAccount: p.kind === 'deferred_income' ? '2300' : '1300',
      accrualCreate: {
        kind: p.kind,
        periodEnd: closingDate,
        amountMinor: p.amountMinor,
        contraAccount: p.contraAccount,
        description,
        sourceRef: ref,
        idempotencyKey: `recurring-year-end:${closingDate}:${ref}${retired === 0 ? '' : `:r${retired}`}`,
      },
    });
    out.totalMinor += p.amountMinor;
  };

  // (1) Serie invoices billed ahead across the closing date. Critic 0424 (finding 4): PER LINE, not per invoice.
  // A bill-ahead invoice (`prebillPeriods`) carries one line per period, each line's supply_date its period's
  // start, and the run log names every period the invoice settles. Each line is deferred by ITS period's share
  // after the closing date (a period wholly after it defers in full); a line whose day names no logged period
  // takes the invoice's first period (the invoice-level share it always had).
  const runs = ctx.store.db
    .prepare(
      `SELECT r.schedule_id, r.period_key, r.document_id, s.name, d.number, d.currency
         FROM recurring_run_log r
         JOIN recurring_schedule s ON s.workspace_id = r.workspace_id AND s.id = r.schedule_id
         JOIN document d ON d.workspace_id = r.workspace_id AND d.id = r.document_id
        WHERE r.workspace_id = ? AND r.document_id IS NOT NULL
          AND r.document_id IN (SELECT r0.document_id FROM recurring_run_log r0 WHERE r0.workspace_id = r.workspace_id AND r0.period_key <= ?)
        ORDER BY r.schedule_id, r.period_key`,
    )
    .all(ctx.workspaceId, closingDate) as { schedule_id: string; period_key: string; document_id: string; name: string | null; number: string | null; currency: string }[];
  const byDocument = new Map<string, (typeof runs)[number][]>();
  for (const run of runs) {
    const list = byDocument.get(run.document_id) ?? [];
    if (!list.some((r) => r.period_key === run.period_key)) list.push(run);
    byDocument.set(run.document_id, list);
  }
  for (const [documentId, docRuns] of byDocument) {
    const first = docRuns[0] as (typeof docRuns)[number];
    if (!isPosted(ctx, documentId)) continue;
    const periods = docRuns
      .map((r) => ({ key: r.period_key, endEx: schedulePeriodEnd(ctx, r.schedule_id, r.period_key) }))
      .filter((p): p is { key: string; endEx: string } => p.endEx !== undefined);
    if (!periods.some((p) => p.endEx > dayAfter)) continue;
    if (first.currency !== base) {
      out.skipped.push({ source: 'serie', id: first.schedule_id, periodKey: first.period_key, reason: 'foreign_currency' });
      continue;
    }
    const lines = ctx.store.db
      .prepare('SELECT revenue_account_id, line_total_minor, supply_date FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position')
      .all(ctx.workspaceId, documentId) as { revenue_account_id: string | null; line_total_minor: number; supply_date: string | null }[];
    // (period, account) groups in line order; the line's period is the logged one holding its supply_date.
    const groups = new Map<string, { key: string; endEx: string; contra: string; net: number }>();
    const fallback = periods.find((p) => p.key === first.period_key) ?? periods[0];
    for (const l of lines) {
      const day = l.supply_date;
      const own = typeof day === 'string' ? periods.find((p) => p.key <= day && day < p.endEx) : undefined;
      const period = own ?? fallback;
      if (period === undefined || period.endEx <= dayAfter) continue;
      const contra = accountNumber(ctx, l.revenue_account_id) ?? mandateRevenueAccount(ctx);
      const g = `${period.key}|${contra}`;
      const group = groups.get(g) ?? { key: period.key, endEx: period.endEx, contra, net: 0 };
      group.net += l.line_total_minor;
      groups.set(g, group);
    }
    const multi = periods.length > 1;
    for (const group of groups.values()) {
      const from = group.key > dayAfter ? group.key : dayAfter;
      const share = shareOf(group.key, group.endEx, from);
      add(
        {
          source: 'serie',
          scheduleId: first.schedule_id,
          documentId,
          periodKey: group.key,
          periodEndExclusive: group.endEx,
          kind: 'deferred_income',
          contraAccount: group.contra,
          amountMinor: proRata(group.net, share.part, share.whole),
          basis: share.basis,
          share: { part: share.part, whole: share.whole },
        },
        `Abgrenzung Serie ${first.name ?? first.schedule_id}, Rechnung ${first.number ?? documentId}, im Voraus verrechnet`,
        // One period per invoice keeps the reference it always had; a bill-ahead invoice names the period too.
        multi ? `serie:${documentId}:${group.contra}:${group.key}` : `serie:${documentId}:${group.contra}`,
      );
    }
  }

  // (2) Serien billed in arrears: the periods ended by the closing date the tick has not billed yet.
  const arrears = ctx.store.db
    .prepare("SELECT id, name, lines_json, currency, next_run_date FROM recurring_schedule WHERE workspace_id = ? AND billing_timing = 'arrears' AND status <> 'ended'")
    .all(ctx.workspaceId) as { id: string; name: string | null; lines_json: string; currency: string | null; next_run_date: string }[];
  for (const s of arrears) {
    let key: string | undefined = s.next_run_date;
    for (let guard = 0; key !== undefined && key <= closingDate && guard < 400; guard += 1) {
      const endEx = schedulePeriodEnd(ctx, s.id, key);
      if (endEx === undefined || endEx > dayAfter) break;
      const settled = ctx.store.db
        .prepare("SELECT document_id FROM recurring_run_log WHERE workspace_id = ? AND schedule_id = ? AND period_key = ? AND outcome IN ('drafted', 'issued', 'skipped') ORDER BY rowid DESC LIMIT 1")
        .get(ctx.workspaceId, s.id, key) as { document_id: string | null } | undefined;
      // Billed means a posted invoice, or a period a person skipped (nothing to bill); a draft is not revenue yet.
      const billed = settled !== undefined && (settled.document_id === null || isPosted(ctx, settled.document_id));
      if (!billed) {
        if ((s.currency ?? base) !== base) {
          out.skipped.push({ source: 'serie', id: s.id, periodKey: key, reason: 'foreign_currency' });
        } else {
          const nets = new Map<string, number>();
          for (const l of JSON.parse(s.lines_json) as { itemId?: string | null; quantityMilli?: number; unitPriceMinor: number }[]) {
            const acct = itemAccountNumber(ctx, l.itemId);
            nets.set(acct, (nets.get(acct) ?? 0) + Math.round(((l.quantityMilli ?? 1000) * l.unitPriceMinor) / 1000));
          }
          for (const [contra, net] of nets) {
            add(
              { source: 'serie', scheduleId: s.id, periodKey: key, periodEndExclusive: endEx, kind: 'accrued_income', contraAccount: contra, amountMinor: net, basis: 'months', share: { part: 1, whole: 1 } },
              `Abgrenzung Serie ${s.name ?? s.id}, Periode ab ${key}, noch nicht verrechnet`,
              `serie-arrears:${s.id}:${key}:${contra}`,
            );
          }
        }
      }
      key = endEx;
    }
  }

  // (3) Ended Mandat periods whose fee is not on a posted invoice.
  const retainers = mandateOmitted
    ? []
    : (ctx.store.db
        .prepare('SELECT id FROM retainer WHERE workspace_id = ? AND starts_on <= ? ORDER BY id')
        .all(ctx.workspaceId, closingDate) as { id: string }[]);
  for (const { id } of retainers) {
    const r = readRetainer(ctx, id);
    if (r === undefined) continue;
    const period = r.period as RetainerPeriod;
    for (const key of periodsThrough(r, dayAfter)) {
      const endEx = mandatePeriodEnd(period, key);
      if (endEx > dayAfter) continue;
      const fee = ctx.store.db
        .prepare("SELECT invoice_id FROM retainer_draws_live WHERE workspace_id = ? AND retainer_id = ? AND period_key = ? AND kind = 'fee'")
        .get(ctx.workspaceId, id, key) as { invoice_id: string | null } | undefined;
      if (fee !== undefined && isPosted(ctx, fee.invoice_id)) continue;
      if (r.currency !== base) {
        out.skipped.push({ source: 'mandat', id, periodKey: key, reason: 'foreign_currency' });
        continue;
      }
      const terms = termsFor(r, key);
      const contra = itemAccountNumber(ctx, r.fee_item_id ?? null);
      add(
        { source: 'mandat', retainerId: id, periodKey: key, periodEndExclusive: endEx, kind: 'accrued_income', contraAccount: contra, amountMinor: terms.fee_rappen, basis: 'months', share: { part: 1, whole: 1 } },
        `Abgrenzung Mandat ${r.name ?? id}, Periode ${key}, noch nicht verrechnet`,
        `mandat:${id}:${key}`,
      );
    }
  }
  return ok<YearEndAccrualsOk>(out);
}
