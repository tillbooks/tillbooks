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
 *  - A Serie period that ended on or before the closing date and is on no invoice booked by then, and an ENDED Mandat
 *    period whose fee is not on an invoice booked by then: earned this year, invoiced next. Whether the Serie bills in
 *    advance or in arrears does not matter; in advance it is proposed once the closing date is past, since until then
 *    the run still bills it in time. What the Serie will not bill (ended, skipped) or a paused one is left out,
 *    `accrued_income` (Dr 1300 / Cr revenue). An invoice booked after the closing date is what makes the year need
 *    this proposal, so it never takes it away: every invoice is read as it stood at the closing date.
 *  - A Serie invoice booked after the closing date for time before it (a late run, any timing): the part up to the
 *    date is `accrued_income` too. Nothing of it is deferred, because its revenue is not in the year.
 *
 * An accrual that no proposal names is `unknown` until the book proves otherwise: `not_due` when the revenue is in the
 * year or the invoice bills nothing on its account, `not_billed_here` when this Serie or Mandat will not bill it (which
 * does not say that nobody did).
 *
 * The share is by WHOLE MONTHS where the period turns with the closing date, else by days (`basis` says which). A line
 * the invoice dates outside its periods belongs to its own day. An accrual already made for the same time is named
 * (`existingAccrual`), under whatever account it stands, and nothing is offered beside it (`accrualCreate` null). A foreign-currency document or Mandat is listed under `skipped`:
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
import { billedPeriodEnd, endedUnbilledPeriods, periodsLeftForVat, periodsWaitingWith, recurringBookDay, unbilledOutlook, waitsForOf } from './recurring.js';
import { readRetainer, periodsThrough, termsFor, mandateRevenueAccount } from '../retainers/retainers.js';
import { periodEndExclusive as mandatePeriodEnd } from '../retainers/periods.js';
import type { RetainerPeriod } from '../retainers/enums.js';
import { depositPositions, isContainer } from '../sales/containerDeposits.js';
import { netOfSaid } from '../sales/lineDiscount.js';
import { standsErased } from '../sales/erasedContacts.js';
import { costCentreOf } from '../sales/documentCostCentre.js';
import { shareByKey } from '../accounts/costCentreSpread.js';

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
  /** The cost centre its lines are booked under, the one the accrual takes too; null without one, and where an accrual of the whole amount stands. */
  costCenterId: string | null;
  /** The draft or posted accrual of this amount and account; `accrualCreate` then answers it again. */
  accrualId: string | null;
  /** The draft or posted accrual already made for this period, whatever its amount or account. */
  existingAccrual: { id: string; amountMinor: number; contraAccount: string; costCenterId: string | null; status: 'draft' | 'posted' } | null;
  /** `existingAccrual` where it differs from this proposal: discard or reverse it, then ask again. */
  staleAccrual: { id: string; amountMinor: number; contraAccount: string; costCenterId: string | null } | null;
  /** The ready A38 input, or null while a different accrual stands for this period (never a second one). */
  accrualCreate: {
    kind: 'deferred_income' | 'accrued_income';
    periodEnd: string;
    amountMinor: number;
    contraAccount: string;
    costCenterId?: string;
    description: string;
    sourceRef: string;
    idempotencyKey: string;
  } | null;
}

export type YearEndAccrualsOk = {
  setting: 'off' | 'propose';
  closingDate: string;
  proposals: YearEndAccrualProposal[];
  /** `documentIds`: every invoice whose period can no longer be told (`period_end_unknown`), `periodKey` the latest. */
  skipped: { source: 'serie' | 'mandat'; id: string; periodKey: string; reason: string; documentIds?: string[] }[];
  /**
   * The draft or posted accruals of a Serie or Mandat at this date that no proposal names. `not_due`: the revenue is in
   * the year already, or nothing is billed on this account: undo it. `not_billed_here`: cancelled, skipped, ended: undo
   * it only if the work is billed nowhere else. `unknown`: it cannot be told; that alone is no reason to undo it.
   */
  unsupported: { accrualId: string; amountMinor: number; contraAccount: string; status: 'draft' | 'posted'; sourceRef: string; reason: 'not_due' | 'not_billed_here' | 'unknown' }[];
  totalMinor: number;
  /** True when the caller lacks `billing.read`, so the Mandat periods were left out. */
  mandateOmitted: boolean;
};

const monthIndex = (iso: string): number => Number(iso.slice(0, 4)) * 12 + Number(iso.slice(5, 7)) - 1;
const dayIndex = (iso: string): number => Math.round(Date.parse(`${iso}T00:00:00Z`) / 86_400_000);

/** The share of [start, endEx) from `from` on: whole months when all three sit on the same day of month, else days. */
function shareOf(start: string, endEx: string, from: string): { basis: 'months' | 'days'; part: number; whole: number } {
  const months = monthIndex(endEx) - monthIndex(start);
  if (months > 0 && start.slice(8) === endEx.slice(8) && from.slice(8) === start.slice(8)) {
    return { basis: 'months', part: Math.max(0, monthIndex(endEx) - monthIndex(from)), whole: months };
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

/**
 * Where an invoice stood at the closing date: `booked` by then (one cancelled later was still booked at it), `later`
 * when its entry is dated after it, else `open` (a draft), or `gone` when it is cancelled and brings no revenue.
 */
function stoodAt(ctx: WorkspaceContext, documentId: string | null, closingDate: string): 'booked' | 'later' | 'open' | 'gone' {
  const row = ctx.store.db
    .prepare(
      `SELECT d.status, e.date,
              (SELECT MIN(r.date) FROM journal_entry r WHERE r.workspace_id = d.workspace_id AND r.reverses_entry_id = d.posted_entry_id) AS undone
         FROM document d LEFT JOIN journal_entry e ON e.workspace_id = d.workspace_id AND e.id = d.posted_entry_id
        WHERE d.workspace_id = ? AND d.id = ?`,
    )
    .get(ctx.workspaceId, documentId) as { status: string; date: string | null; undone: string | null } | undefined;
  if (row === undefined) return 'gone';
  if (row.status === 'cancelled') return row.date !== null && row.date <= closingDate && row.undone !== null && row.undone > closingDate ? 'booked' : 'gone';
  return row.date === null ? 'open' : row.date <= closingDate ? 'booked' : 'later';
}

/**
 * What credit notes booked by the closing date had taken off each line of an invoice by then, by the line's position. A later
 * credit note belongs to its own year.
 */
function creditedAt(ctx: WorkspaceContext, invoiceId: string, closingDate: string): Map<number, number> {
  const rows = ctx.store.db
    .prepare(
      `SELECT d.id, l.credited_line_position AS position, l.line_total_minor AS net
         FROM document d JOIN document_line l ON l.workspace_id = d.workspace_id AND l.document_id = d.id
        WHERE d.workspace_id = ? AND d.credited_document_id = ? AND d.type = 'credit_note' AND l.credited_line_position IS NOT NULL`,
    )
    .all(ctx.workspaceId, invoiceId) as { id: string; position: number; net: number }[];
  const stood = new Map([...new Set(rows.map((r) => r.id))].map((id) => [id, stoodAt(ctx, id, closingDate) === 'booked']));
  const out = new Map<number, number>();
  for (const r of rows) if (stood.get(r.id) === true) out.set(r.position, (out.get(r.position) ?? 0) + r.net);
  return out;
}

/**
 * What a Mandat invoice that was not booked by the closing date bills for work up to it, per revenue account: the fee
 * as it stands on the invoice, never the fee the Mandat has today, and the time over the cap beside it.
 */
function mandateBilled(ctx: WorkspaceContext, invoiceId: string, closingDate: string): Map<string, number> {
  const lines = ctx.store.db
    .prepare('SELECT position, item_id, revenue_account_id, line_total_minor, supply_date FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position')
    .all(ctx.workspaceId, invoiceId) as { position: number; item_id: string | null; revenue_account_id: string | null; line_total_minor: number; supply_date: string | null }[];
  const deposits = depositPositions(ctx, invoiceId);
  const draft = stoodAt(ctx, invoiceId, closingDate) === 'open';
  const nets = new Map<string, number>();
  for (const l of lines) {
    // A deposit is a debt, no income (J02 US-J02.10).
    if (deposits.has(l.position) || (draft && isContainer(ctx, l.item_id))) continue;
    if (l.supply_date !== null && l.supply_date > closingDate) continue;
    const contra = accountNumber(ctx, l.revenue_account_id) ?? itemAccountNumber(ctx, l.item_id);
    nets.set(contra, (nets.get(contra) ?? 0) + l.line_total_minor);
  }
  return nets;
}

export function recurringYearEndAccruals(ctx: WorkspaceContext, input: { closingDate?: unknown }): Result<YearEndAccrualsOk> {
  if (!isIsoDate(input.closingDate)) return err('invalid_input', { field: 'closingDate' });
  const closingDate = input.closingDate;
  const setting = getSetting<string>(ctx, 'recurring.year_end_accrual') === 'propose' ? 'propose' : 'off';
  const mandateOmitted = !ctx.capabilities.assert('billing.read').ok;
  const out: YearEndAccrualsOk = { setting, closingDate, proposals: [], skipped: [], unsupported: [], totalMinor: 0, mandateOmitted };
  if (setting === 'off') return ok<YearEndAccrualsOk>(out);
  const base = baseCurrencyOf(ctx);
  const dayAfter = addDays(closingDate, 1);
  // Until the closing date is past, a Serie billed in advance still bills its periods in time.
  const past = recurringBookDay(ctx) > closingDate;
  // D235 critic r5: accrual_create replays a key whatever its state, so a retired (discarded or reversed) accrual moves the key on.
  const retiredStmt = ctx.store.db.prepare(
    "SELECT COUNT(*) AS n FROM accrual WHERE workspace_id = ? AND source_ref = ? AND period_end = ? AND status IN ('discarded', 'reversed')",
  );
  const liveStmt = ctx.store.db.prepare(
    `SELECT a.id, a.kind, a.source_ref, a.amount_minor, a.status, a.description, a.idempotency_key, a.cost_center_id AS centre, c.number AS contra
       FROM accrual a JOIN account c ON c.workspace_id = a.workspace_id AND c.id = a.contra_account_id
      WHERE a.workspace_id = ? AND a.period_end = ? AND a.status IN ('draft', 'posted')
        AND (a.source_ref = ? OR substr(a.source_ref, 1, length(?) + 1) = ? || ':')
      ORDER BY a.rowid DESC`,
  );
  const centreCode = (id: string): string => (ctx.store.db.prepare('SELECT code FROM cost_center WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, id) as { code: string } | undefined)?.code ?? id;
  type Live = { id: string; kind: string; source_ref: string; amount_minor: number; status: 'draft' | 'posted'; description: string; idempotency_key: string; centre: string | null; contra: string };
  type Draft = Omit<YearEndAccrualProposal, 'accrualCreate' | 'balanceAccount' | 'accrualId' | 'existingAccrual' | 'staleAccrual' | 'costCenterId'>;
  // The times this read worked out to the end: what it offers for them, account by account, is all there is.
  const worked = new Set<string>();
  // The times it cannot tell; this wins over `worked`.
  const unknown = new Set<string>();
  /**
   * The proposals for one time (`scope`), one per account and cost centre (`centres`: the weight of each). An accrual of the
   * whole amount stands as it is, and so does the cost centre a person gave or took from one. The accrual made before the invoice may stand under another
   * account or amount, since both can change until the invoice is booked: it is looked for by the time it covers.
   */
  const propose = (scope: string, all: { draft: Draft; description: string; ref: string; centres?: ReadonlyMap<string | null, number> }[]): void => {
    worked.add(scope);
    const whole = all.filter((d) => d.draft.amountMinor > 0).map((d) => ({ ...d, centre: null as string | null }));
    const live = whole.length === 0 ? [] : (liveStmt.all(ctx.workspaceId, closingDate, scope, scope, scope) as Live[]);
    const fits = (l: Live, d: (typeof whole)[number]): boolean =>
      l.source_ref === d.ref && l.kind === d.draft.kind && l.amount_minor === d.draft.amountMinor && l.contra === d.draft.contraAccount;
    const drafts = whole.flatMap((d) => {
      if (d.centres === undefined || live.some((l) => fits(l, d))) return [d];
      const shares = shareByKey(d.draft.amountMinor, [...d.centres.values()]);
      return [...d.centres.keys()]
        .map((centre, i) => ({ ...d, centre, description: centre === null ? d.description : `${d.description}, Kostenstelle ${centreCode(centre)}`, ref: centre === null ? d.ref : `${d.ref}:${centre}`, draft: { ...d.draft, amountMinor: shares[i] as number } }))
        .filter((part) => part.draft.amountMinor > 0);
    });
    const astray = live.filter((l) => !drafts.some((d) => fits(l, d)));
    for (const d of drafts) {
      const { draft: p, ref } = d;
      const same = live.find((l) => fits(l, d));
      const other = same === undefined ? astray.find((l) => l.source_ref === ref) ?? astray[0] : undefined;
      const existing = same ?? other;
      const retired = (retiredStmt.get(ctx.workspaceId, ref, closingDate) as { n: number }).n;
      out.proposals.push({
        ...p,
        costCenterId: d.centre,
        balanceAccount: p.kind === 'deferred_income' ? '2300' : '1300',
        accrualId: same?.id ?? null,
        existingAccrual: existing === undefined ? null : { id: existing.id, amountMinor: existing.amount_minor, contraAccount: existing.contra, costCenterId: existing.centre, status: existing.status },
        staleAccrual: other === undefined ? null : { id: other.id, amountMinor: other.amount_minor, contraAccount: other.contra, costCenterId: other.centre },
        accrualCreate:
          other !== undefined
            ? null
            : {
                kind: p.kind,
                periodEnd: closingDate,
                amountMinor: p.amountMinor,
                contraAccount: p.contraAccount,
                ...(d.centre === null ? {} : { costCenterId: d.centre }),
                description: d.description,
                sourceRef: ref,
                idempotencyKey: `recurring-year-end:${closingDate}:${ref}${retired === 0 ? '' : `:r${retired}`}`,
                // The one already made answers its own words and key again.
                ...(same === undefined ? {} : { description: same.description, idempotencyKey: same.idempotency_key }),
              },
      });
      out.totalMinor += p.amountMinor;
    }
  };

  // (1) Serie invoices billed ahead across the closing date. Critic 0424 (finding 4): PER LINE, not per invoice.
  // A bill-ahead invoice (`prebillPeriods`) carries one line per period, each line's supply_date its period's
  // start, and the run log names every period the invoice settled; those that still wait with it stand in the rows written
  // with the draft (US-A12.38), where no run row names a document for them. Each line is deferred by ITS period's share
  // after the closing date (a period wholly after it defers in full). A line dated outside every logged period is work
  // of its own day: all of it falls before or after the closing date. A line without a day takes the first period.
  const runs = ctx.store.db
    .prepare(
      `WITH covered AS (
         SELECT schedule_id, period_key, document_id, note, rowid AS seq FROM recurring_run_log WHERE workspace_id = @ws AND document_id IS NOT NULL
         UNION ALL
         SELECT p.schedule_id, p.period_key, p.document_id, NULL, 0 FROM recurring_draft_period p
          WHERE p.workspace_id = @ws AND p.document_id IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM recurring_run_log l WHERE l.workspace_id = p.workspace_id AND l.schedule_id = p.schedule_id AND l.period_key = p.period_key AND l.document_id IS NOT NULL)
       )
       SELECT r.schedule_id, r.period_key, r.document_id, r.note, s.name, s.billing_timing, d.number, d.currency, d.cost_center_id
         FROM covered r
         JOIN recurring_schedule s ON s.workspace_id = @ws AND s.id = r.schedule_id
         JOIN document d ON d.workspace_id = @ws AND d.id = r.document_id
        ORDER BY r.schedule_id, r.period_key, r.seq`,
    )
    .all({ ws: ctx.workspaceId }) as { schedule_id: string; period_key: string; document_id: string; note: string | null; name: string | null; billing_timing: string; number: string | null; currency: string; cost_center_id: string | null }[];
  const byDocument = new Map<string, (typeof runs)[number][]>();
  for (const run of runs) {
    const list = byDocument.get(run.document_id) ?? [];
    const known = list.find((r) => r.period_key === run.period_key);
    // The first row that names the period's end speaks for it: a later one may carry a changed rhythm.
    if (known === undefined) list.push(run);
    else if (!known.note?.includes('"periodEnd"') && run.note?.includes('"periodEnd"') === true) known.note = run.note;
    byDocument.set(run.document_id, list);
  }
  // The end kept with the draft wins over any run row: the run that settles a waiting period writes the end of its own
  // day's rhythm, which a person may have changed since the invoice was made (US-A12.37).
  for (const list of byDocument.values()) {
    const ends = new Map(list.flatMap((r) => waitsForOf(r.note)).map((p) => [p.period, p.periodEnd]));
    for (const r of list) if (ends.has(r.period_key)) r.note = JSON.stringify({ periodEnd: ends.get(r.period_key) });
  }
  // An invoice from before those rows: worked out from its lines and the Serie.
  const billed = new Set(runs.map((r) => `${r.schedule_id}|${r.period_key}`));
  for (const [documentId, list] of byDocument) {
    const first = list[0] as (typeof list)[number];
    const waiting = periodsWaitingWith(ctx, first.schedule_id, first.period_key);
    if (waiting?.documentId !== documentId) continue;
    for (const p of waiting.periods) {
      // A period with an invoice of its own is that one's.
      if (!billed.has(`${first.schedule_id}|${p.period}`)) list.push({ ...first, period_key: p.period, note: JSON.stringify({ periodEnd: p.periodEnd }) });
    }
  }
  // The periods an invoice answers for here, so the arrears read below does not name them a second time.
  const answered = new Set<string>();
  const booked = new Set<YearEndAccrualsOk['skipped'][number]>();
  for (const [documentId, docRuns] of byDocument) {
    const first = docRuns[0] as (typeof docRuns)[number];
    const stood = stoodAt(ctx, documentId, closingDate);
    if (stood === 'gone') continue;
    for (const r of docRuns) answered.add(`${first.schedule_id}|${r.period_key}`);
    if (first.currency !== base) unknown.add(`serie:${documentId}`);
    if (first.currency !== base) for (const r of docRuns) unknown.add(`serie-arrears:${first.schedule_id}:${r.period_key}`);
    // Until the closing date is past, a draft of a Serie billed in advance can still be booked in time.
    if (stood === 'open' && first.billing_timing !== 'arrears' && !past) continue;
    const deferred = stood === 'booked';
    const periods: { key: string; endEx: string }[] = [];
    let untold: string | undefined;
    for (const r of docRuns) {
      const endEx = billedPeriodEnd(ctx, r.schedule_id, r.period_key, r.note);
      if (endEx !== undefined) periods.push({ key: r.period_key, endEx });
      // A period after the date, billed after it: nothing of it is ours, only work the invoice dates earlier.
      else if (!deferred && r.period_key > closingDate) periods.push({ key: r.period_key, endEx: addDays(r.period_key, 1) });
      // Billed before TILL kept the end, and the rhythm has changed since.
      else untold = r.period_key;
    }
    if (untold !== undefined) {
      unknown.add(`serie:${documentId}`);
      for (const r of docRuns) unknown.add(`serie-arrears:${first.schedule_id}:${r.period_key}`);
      // One line per Serie for the invoices booked in time, naming each; one per period for work still to accrue.
      const listed = out.skipped.find((k) => deferred && k.id === first.schedule_id && k.reason === 'period_end_unknown' && booked.has(k));
      if (listed !== undefined) {
        listed.documentIds?.push(documentId);
        if (untold > listed.periodKey) listed.periodKey = untold;
      } else {
        const line = { source: 'serie' as const, id: first.schedule_id, periodKey: untold, reason: 'period_end_unknown', documentIds: [documentId] };
        if (deferred) booked.add(line);
        out.skipped.push(line);
      }
      continue;
    }
    // A draft counts only its ended periods: one still running is proposed once its invoice is booked.
    const counted = (p: { endEx: string }): boolean => stood !== 'open' || p.endEx <= dayAfter;
    const lines = ctx.store.db
      .prepare('SELECT position, item_id, revenue_account_id, cost_center_id, line_total_minor, supply_date FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position')
      .all(ctx.workspaceId, documentId) as { position: number; item_id: string | null; revenue_account_id: string | null; cost_center_id: string | null; line_total_minor: number; supply_date: string | null }[];
    const credited = deferred ? creditedAt(ctx, documentId, closingDate) : new Map<number, number>();
    const deposits = depositPositions(ctx, documentId);
    // (period, account) groups in line order: `net` is shared by the period, `whole` is dated work on our side of the day.
    const groups = new Map<string, { key: string; endEx: string; contra: string; net: number; whole: number; centres: Map<string | null, number> }>();
    const fallback = (periods.find((p) => p.key === first.period_key) ?? periods[0]) as (typeof periods)[number];
    for (const l of lines) {
      // J02 US-J02.10: a deposit is a debt already, no income to defer.
      // Issued, its row says which line is one; a draft has none yet, so the item says it, as it will at the issue.
      if (deposits.has(l.position) || (stood === 'open' && isContainer(ctx, l.item_id))) continue;
      const day = l.supply_date;
      const own = typeof day === 'string' ? periods.find((p) => p.key <= day && day < p.endEx) : undefined;
      const dated = own === undefined && typeof day === 'string' ? day : undefined;
      const period = own ?? fallback;
      if (dated === undefined ? !counted(period) : dated > closingDate !== deferred) continue;
      const contra = accountNumber(ctx, l.revenue_account_id) ?? (deferred ? mandateRevenueAccount(ctx) : itemAccountNumber(ctx, l.item_id));
      const g = `${period.key}|${contra}`;
      const group = groups.get(g) ?? { key: period.key, endEx: period.endEx, contra, net: 0, whole: 0, centres: new Map<string | null, number>() };
      const net = l.line_total_minor - (credited.get(l.position) ?? 0);
      if (dated === undefined) group.net += net;
      else group.whole += net;
      // Its part of the period on the side of the day the proposal is for; dated work counts whole.
      const { part, whole } = shareOf(period.key, period.endEx, period.key > dayAfter ? period.key : dayAfter);
      const centre = costCentreOf(l, first);
      group.centres.set(centre, (group.centres.get(centre) ?? 0) + net * (dated !== undefined ? whole : deferred ? part : whole - part));
      groups.set(g, group);
    }
    const multi = new Set([...groups.values()].map((g) => g.key)).size > 1;
    const found = new Map<string, Parameters<typeof propose>[1]>();
    for (const group of groups.values()) {
      const from = group.key > dayAfter ? group.key : dayAfter;
      const share = shareOf(group.key, group.endEx, from);
      const after = proRata(group.net, share.part, share.whole);
      const amountMinor = group.whole + (deferred ? after : group.net - after);
      const part = deferred ? share.part : share.whole - share.part;
      if (amountMinor <= 0) continue;
      const draft = {
        source: 'serie' as const,
        scheduleId: first.schedule_id,
        documentId,
        periodKey: group.key,
        periodEndExclusive: group.endEx,
        kind: deferred ? ('deferred_income' as const) : ('accrued_income' as const),
        contraAccount: group.contra,
        amountMinor,
        // A period wholly on our side says so in one word.
        ...(part === share.whole && !deferred ? { basis: 'months' as const, share: { part: 1, whole: 1 } } : { basis: share.basis, share: { part, whole: share.whole } }),
      };
      const scope = deferred ? `serie:${documentId}` : `serie-arrears:${first.schedule_id}:${group.key}`;
      const list = found.get(scope) ?? [];
      list.push(
        deferred
          ? {
              draft,
              centres: group.centres,
              description: `Abgrenzung Serie ${first.name ?? first.schedule_id}, Rechnung ${first.number ?? documentId}, im Voraus verrechnet`,
              // One period per invoice keeps the reference it always had; a bill-ahead invoice names the period too.
              ref: multi ? `${scope}:${group.contra}:${group.key}` : `${scope}:${group.contra}`,
            }
          : {
              draft,
              centres: group.centres,
              description: `Abgrenzung Serie ${first.name ?? first.schedule_id}, Periode ab ${group.key}, noch nicht verrechnet`,
              // The reference the same period had before its invoice.
              ref: `${scope}:${group.contra}`,
            },
      );
      found.set(scope, list);
    }
    // Booked in time, its periods are in the year; not booked, those counted here are worked out, lines or none.
    if (deferred) worked.add(`serie:${documentId}`);
    for (const p of periods) if (deferred || counted(p)) worked.add(`serie-arrears:${first.schedule_id}:${p.key}`);
    if (found.size > 0 && first.currency !== base) {
      out.skipped.push({ source: 'serie', id: first.schedule_id, periodKey: first.period_key, reason: 'foreign_currency' });
      continue;
    }
    for (const [scope, list] of found) propose(scope, list);
  }

  // (2) The periods ended by the closing date the tick has not billed yet, whatever the Serie's timing.
  const schedules = ctx.store.db
    .prepare("SELECT id, name, contact_id, currency, status, billing_timing FROM recurring_schedule WHERE workspace_id = ? AND status <> 'ended'")
    .all(ctx.workspaceId) as { id: string; name: string | null; contact_id: string; currency: string | null; status: string; billing_timing: string | null }[];
  for (const s of schedules) {
    if (s.billing_timing !== 'arrears' && !past) continue;
    const erased = standsErased(ctx, s.contact_id);
    let named = false;
    for (const { period: key, periodEndExclusive: endEx, lines } of endedUnbilledPeriods(ctx, s.id, dayAfter)) {
      // Its invoice answered above.
      if (answered.has(`${s.id}|${key}`)) continue;
      // The customer is erased, so no run will ever invoice it (US-C00.6). The first period stands for the Serie.
      if (erased) {
        if (!named) out.skipped.push({ source: 'serie', id: s.id, periodKey: key, reason: 'contact_erased' });
        named = true;
        unknown.add(`serie-arrears:${s.id}:${key}`);
        continue;
      }
      // Paused: nobody can say whether the work went on. The first period stands for the pause.
      if (s.status === 'paused') {
        out.skipped.push({ source: 'serie', id: s.id, periodKey: key, reason: 'paused' });
        break;
      }
      if ((s.currency ?? base) !== base) {
        out.skipped.push({ source: 'serie', id: s.id, periodKey: key, reason: 'foreign_currency' });
        unknown.add(`serie-arrears:${s.id}:${key}`);
        continue;
      }
      const nets = new Map<string, Map<string | null, number>>();
      for (const l of lines) {
        // A deposit will be a debt when it is billed, never income of the period (J02 US-J02.10).
        if (isContainer(ctx, l.itemId ?? null)) continue;
        const acct = itemAccountNumber(ctx, l.itemId);
        const centres = nets.get(acct) ?? new Map<string | null, number>();
        const centre = l.costCenterId ?? null;
        nets.set(acct, centres.set(centre, (centres.get(centre) ?? 0) + netOfSaid(l)));
      }
      const scope = `serie-arrears:${s.id}:${key}`;
      propose(
        scope,
        [...nets].map(([contra, centres]) => ({
          draft: { source: 'serie' as const, scheduleId: s.id, periodKey: key, periodEndExclusive: endEx, kind: 'accrued_income' as const, contraAccount: contra, amountMinor: [...centres.values()].reduce((n, m) => n + m, 0), basis: 'months' as const, share: { part: 1, whole: 1 } },
          centres,
          description: `Abgrenzung Serie ${s.name ?? s.id}, Periode ab ${key}, noch nicht verrechnet`,
          ref: `${scope}:${contra}`,
        })),
      );
    }
  }

  // A period still running that the last run refused over the start or the end of the VAT duty, or over a change of the rate: its share is named, never worked out.
  for (const { id } of schedules) {
    for (const { period: key, reason } of periodsLeftForVat(ctx, id, dayAfter)) {
      out.skipped.push({ source: 'serie', id, periodKey: key, reason });
      unknown.add(`serie-arrears:${id}:${key}`);
    }
  }

  // (3) Ended Mandat periods whose fee is not on a posted invoice.
  const retainers = mandateOmitted
    ? []
    : (ctx.store.db
        .prepare('SELECT id FROM retainer WHERE workspace_id = ? AND starts_on <= ? ORDER BY id')
        .all(ctx.workspaceId, closingDate) as { id: string }[]);
  const mandatePeriods = new Set<string>();
  for (const { id } of retainers) {
    const r = readRetainer(ctx, id);
    if (r === undefined) continue;
    const period = r.period as RetainerPeriod;
    const erased = standsErased(ctx, r.contact_id);
    let said = false;
    for (const key of periodsThrough(r, dayAfter)) {
      mandatePeriods.add(`mandat:${id}:${key}`);
      const endEx = mandatePeriodEnd(period, key);
      if (endEx > dayAfter) continue;
      const fee = ctx.store.db
        .prepare("SELECT invoice_id FROM retainer_draws_live WHERE workspace_id = ? AND retainer_id = ? AND period_key = ? AND kind = 'fee'")
        .get(ctx.workspaceId, id, key) as { invoice_id: string | null } | undefined;
      if (fee !== undefined && stoodAt(ctx, fee.invoice_id, closingDate) === 'booked') {
        worked.add(`mandat:${id}:${key}`);
        continue;
      }
      // Ended without billing it (`skipFinal`): an ended Mandat drafts nothing any more.
      if (fee === undefined && r.status === 'ended') {
        mandatePeriods.delete(`mandat:${id}:${key}`);
        continue;
      }
      // As for a Serie: the customer is erased, so nothing without an invoice will ever be billed.
      if (erased && (fee === undefined || fee.invoice_id === null)) {
        if (!said) out.skipped.push({ source: 'mandat', id, periodKey: key, reason: 'contact_erased' });
        said = true;
        unknown.add(`mandat:${id}:${key}`);
        continue;
      }
      if (r.currency !== base) {
        out.skipped.push({ source: 'mandat', id, periodKey: key, reason: 'foreign_currency' });
        unknown.add(`mandat:${id}:${key}`);
        continue;
      }
      const scope = `mandat:${id}:${key}`;
      const nets = fee === undefined || fee.invoice_id === null ? new Map([[itemAccountNumber(ctx, r.fee_item_id ?? null), termsFor(r, key).fee_rappen]]) : mandateBilled(ctx, fee.invoice_id, closingDate);
      propose(
        scope,
        [...nets].map(([contra, amountMinor], n) => ({
          draft: { source: 'mandat' as const, retainerId: id, periodKey: key, periodEndExclusive: endEx, kind: 'accrued_income' as const, contraAccount: contra, amountMinor, basis: 'months' as const, share: { part: 1, whole: 1 } },
          description: `Abgrenzung Mandat ${r.name ?? id}, Periode ${key}, noch nicht verrechnet`,
          ref: n === 0 ? scope : `${scope}:${contra}`,
        })),
      );
    }
  }
  // (4) What stands and nothing above names. Every accrual of this source is either a proposal's or listed here.
  const named = new Set(out.proposals.map((p) => p.existingAccrual?.id));
  const standing = ctx.store.db
    .prepare(
      `SELECT a.id, a.source_ref, a.amount_minor, a.status, c.number AS contra
         FROM accrual a JOIN account c ON c.workspace_id = a.workspace_id AND c.id = a.contra_account_id
        WHERE a.workspace_id = ? AND a.period_end = ? AND a.status IN ('draft', 'posted')
          AND (a.source_ref GLOB 'serie:*' OR a.source_ref GLOB 'serie-arrears:*' OR a.source_ref GLOB 'mandat:*')
        ORDER BY a.rowid`,
    )
    .all(ctx.workspaceId, closingDate) as { id: string; source_ref: string; amount_minor: number; status: 'draft' | 'posted'; contra: string }[];
  /** Why no proposal names it. Silence proves nothing: what is not read here stays `unknown`. */
  const forecast = { through: closingDate, bySerie: new Map<string, ReadonlySet<string>>() };
  const reasonOf = (ref: string): YearEndAccrualsOk['unsupported'][number]['reason'] => {
    const [source, id = '', key = ''] = ref.split(':');
    const scope = source === 'serie' ? `serie:${id}` : `${source}:${id}:${key}`;
    if (unknown.has(scope)) return 'unknown';
    if (worked.has(scope)) return 'not_due';
    if (source === 'serie') {
      const stood = stoodAt(ctx, id, closingDate);
      // An invoice that is not in the year has nothing to defer out of it.
      return stood === 'gone' ? 'not_billed_here' : stood === 'booked' ? 'unknown' : 'not_due';
    }
    if (source === 'mandat') return mandatePeriods.has(scope) ? 'unknown' : 'not_billed_here';
    // A living invoice speaks alone; only without one does the Serie say whether it will still bill.
    return !answered.has(`${id}|${key}`) && unbilledOutlook(ctx, id, key, forecast) === 'never' ? 'not_billed_here' : 'unknown';
  };
  for (const l of standing) {
    if (named.has(l.id) || (mandateOmitted && l.source_ref.startsWith('mandat:'))) continue;
    out.unsupported.push({ accrualId: l.id, amountMinor: l.amount_minor, contraAccount: l.contra, status: l.status, sourceRef: l.source_ref, reason: reasonOf(l.source_ref) });
  }
  return ok<YearEndAccrualsOk>(out);
}
