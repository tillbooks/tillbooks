/**
 * A47: what of an Anzahlung to a supplier is used and open, now or on a day. Reads only; `supplierPrepayment.ts` books.
 *
 * A USE is a set-off against a bill, a refund or a write-off. It counts from its own day until the day its entry was
 * reversed, whoever reversed it, so the list follows the ledger. In another currency than the book's, a use also names
 * the francs it took off 1190 (`carried_base_minor`) and a set-off those it took off 2000 (`bill_base_minor`); a use
 * without them is its own base.
 */
import type { WorkspaceContext } from '../context.js';

export type PrepaymentUseKind = 'set_off' | 'refund' | 'write_off';

interface UseTable {
  readonly kind: PrepaymentUseKind;
  readonly table: string;
  readonly day: string;
  /** The columns that name an entry beside `entry_id`: a difference or a rounding, booked with the use. */
  readonly more: readonly string[];
}

export const PREPAYMENT_USES: readonly UseTable[] = [
  { kind: 'set_off', table: 'supplier_prepayment_application', day: 'application_date', more: ['difference_entry_id', 'rounding_entry_id'] },
  { kind: 'refund', table: 'supplier_prepayment_refund', day: 'refund_date', more: ['difference_entry_id', 'rounding_entry_id'] },
  { kind: 'write_off', table: 'supplier_prepayment_write_off', day: 'write_off_date', more: ['rounding_entry_id'] },
];

/** The reversal of a use's main entry, which ends the use. */
const REVERSAL = `LEFT JOIN journal_entry rev ON rev.workspace_id = u.workspace_id AND rev.reverses_entry_id = u.entry_id AND rev.status = 'posted'`;

/** 1 while a use counts, on `@asOf` or now; -1 on the days before a use whose reversal is dated earlier, as in the ledger. */
const counts = (day: string): string =>
  `(CASE WHEN @asOf IS NULL THEN (CASE WHEN rev.id IS NULL THEN 1 ELSE 0 END)
         ELSE (CASE WHEN u.${day} <= @asOf THEN 1 ELSE 0 END) - (CASE WHEN rev.date IS NOT NULL AND rev.date <= @asOf THEN 1 ELSE 0 END) END)`;

/** `face`: the amount in the currency of the Anzahlung. `base`: the francs it took off the prepayment account. */
type Figure = 'face' | 'base';

/**
 * What lowers the open amount: every use, and the posted credit notes on the Anzahlungsrechnung it came from. A credit note
 * counts from its own day until its void, as a use does; its francs are what its entries took off the prepayment account.
 */
export function prepaymentUsedMinor(ctx: WorkspaceContext, prepaymentId: string, asOf?: string, figure: Figure = 'face'): number {
  const uses = PREPAYMENT_USES.reduce((n, use) => {
    const amount = figure === 'face' ? 'u.amount_minor' : 'COALESCE(u.carried_base_minor, u.amount_minor)';
    const row = ctx.store.db
      .prepare(`SELECT COALESCE(SUM(${amount} * ${counts(use.day)}), 0) AS n FROM ${use.table} u ${REVERSAL} WHERE u.workspace_id = @ws AND u.prepayment_id = @id`)
      .get({ ws: ctx.workspaceId, id: prepaymentId, asOf: asOf ?? null }) as { n: number };
    return n + row.n;
  }, 0);
  return uses + creditsOfPrepayment(ctx, prepaymentId).reduce((n, c) => n + (figure === 'face' ? c.amountMinor : c.baseMinor) * countsOn(c, asOf), 0);
}

/** A posted credit note on the Anzahlungsrechnung an Anzahlung came from, those voided since included. */
export interface PrepaymentCredit {
  readonly id: string;
  readonly entryId: string;
  readonly amountMinor: number;
  /** The francs it took off the prepayment account, the last Rappen of a foreign one included. */
  readonly baseMinor: number;
  readonly date: string;
  /** The day it was voided, or null while it stands. */
  readonly undoneOn: string | null;
}

export function creditsOfPrepayment(ctx: WorkspaceContext, prepaymentId: string): PrepaymentCredit[] {
  return ctx.store.db
    .prepare(
      `SELECT c.id, c.entry_id AS entryId, c.gross_minor AS amountMinor, e.date, rev.date AS undoneOn,
              (SELECT COALESCE(SUM(l.base_credit_minor - l.base_debit_minor), 0) FROM journal_line l
                WHERE l.account_id = sp.prepayment_account_id AND l.entry_id IN (c.entry_id, r.entry_id)) AS baseMinor
         FROM supplier_prepayment sp
         JOIN vendor_credit c ON c.workspace_id = sp.workspace_id AND c.corrects_bill_id = sp.source_bill_id
         JOIN journal_entry e ON e.id = c.entry_id AND e.workspace_id = c.workspace_id
         LEFT JOIN supplier_prepayment_credit_rounding r ON r.vendor_credit_id = c.id AND r.workspace_id = c.workspace_id
         LEFT JOIN journal_entry rev ON rev.workspace_id = c.workspace_id AND rev.reverses_entry_id = c.entry_id AND rev.status = 'posted'
        WHERE sp.workspace_id = ? AND sp.id = ? ORDER BY e.date, c.rowid`,
    )
    .all(ctx.workspaceId, prepaymentId) as PrepaymentCredit[];
}

/** 1 while something dated `date` and taken back on `undoneOn` counts, now or on a day: `counts` in TypeScript. */
export function countsOn(event: { readonly date: string; readonly undoneOn: string | null }, asOf?: string): number {
  if (asOf === undefined) return event.undoneOn === null ? 1 : 0;
  return (event.date <= asOf ? 1 : 0) - (event.undoneOn !== null && event.undoneOn <= asOf ? 1 : 0);
}

/**
 * The Anzahlungen set off against one bill, for `settledOnVendorBill`: now, or on the day `asOf`. A bill that shows only the
 * rest (`bill_shows`) is not lowered by its Anzahlung: the amount was never on it.
 */
export function prepaymentAppliedToBill(ctx: WorkspaceContext, vendorBillId: string, asOf?: string): number {
  return onBill(ctx, vendorBillId, 'u.amount_minor', asOf);
}

/** The francs the same set-offs took off the bill on 2000, for `openBaseOf` and the closing payment. */
export function prepaymentBaseAppliedToBill(ctx: WorkspaceContext, vendorBillId: string, asOf?: string): number {
  return onBill(ctx, vendorBillId, 'COALESCE(u.bill_base_minor, u.amount_minor)', asOf);
}

function onBill(ctx: WorkspaceContext, vendorBillId: string, amount: string, asOf?: string): number {
  const row = ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(${amount} * ${counts('application_date')}), 0) AS n FROM supplier_prepayment_application u ${REVERSAL}
        WHERE u.workspace_id = @ws AND u.vendor_bill_id = @id AND COALESCE(u.bill_shows, 'full') = 'full'`,
    )
    .get({ ws: ctx.workspaceId, id: vendorBillId, asOf: asOf ?? null }) as { n: number };
  return row.n;
}

/** The Anzahlungen of a supplier (over its merge identity) not yet used up on a day, for its statement. */
export function supplierPrepaymentsOpenAsOf(
  ctx: WorkspaceContext,
  identity: readonly string[],
  asOf: string,
): { id: string; date: string; text: string | null; currency: string; amountMinor: number; openMinor: number }[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT sp.id, sp.prepayment_date AS date, sp.text, sp.currency, sp.amount_minor AS amountMinor
         FROM supplier_prepayment sp
        WHERE sp.workspace_id = ? AND sp.contact_id IN (${identity.map(() => '?').join(', ')}) AND sp.prepayment_date <= ?
          AND (sp.status <> 'void' OR sp.void_date > ?)
        ORDER BY sp.prepayment_date, sp.rowid`,
    )
    .all(ctx.workspaceId, ...identity, asOf, asOf) as { id: string; date: string; text: string | null; currency: string; amountMinor: number }[];
  // Below zero: paid back on a day before a set-off was taken back. It is shown with its sign, so the list equals 1190.
  return rows.map((r) => ({ ...r, openMinor: r.amountMinor - prepaymentUsedMinor(ctx, r.id, asOf) })).filter((r) => r.openMinor !== 0);
}

/** One use as it stands on file, with every entry it booked, the main one first. */
export interface PrepaymentUse {
  readonly kind: PrepaymentUseKind;
  readonly id: string;
  readonly prepaymentId: string;
  readonly vendorBillId: string | null;
  /** `rest`: the bill shows only what is left after the Anzahlung, so its open amount is not touched. */
  readonly billShows: 'full' | 'rest' | null;
  /** What was chosen for the input VAT the bill does not claim, or a loss leaves; null where nothing was asked. */
  readonly vatChoice: 'give_back' | 'keep' | null;
  /** The input VAT the use gave back. */
  readonly taxMinor: number;
  readonly amountMinor: number;
  readonly date: string;
  readonly entryId: string;
  readonly moreEntryIds: readonly string[];
  /** The day the use was taken back, or null while it stands. */
  readonly undoneOn: string | null;
  /** The entry that reversed its main entry, or null while it stands. */
  readonly reversalEntryId: string | null;
}

interface UseRow {
  id: string;
  prepayment_id: string;
  vendor_bill_id: string | null;
  bill_shows: 'full' | 'rest' | null;
  vat_choice: 'give_back' | 'keep' | null;
  tax_minor: number | null;
  amount_minor: number;
  use_date: string;
  entry_id: string;
  undone_on: string | null;
  reversal_id: string | null;
  [entryColumn: string]: string | number | null;
}

function usesWhere(ctx: WorkspaceContext, where: string, params: Record<string, string>): PrepaymentUse[] {
  return PREPAYMENT_USES.flatMap((use) => {
    const rows = ctx.store.db
      .prepare(
        `SELECT u.id, u.prepayment_id, ${use.kind === 'set_off' ? "u.vendor_bill_id, COALESCE(u.bill_shows, 'full') AS bill_shows" : 'NULL AS vendor_bill_id, NULL AS bill_shows'},
                ${use.kind === 'refund' ? 'NULL AS vat_choice' : 'u.vat_choice'}, u.tax_minor, u.amount_minor, u.${use.day} AS use_date, u.entry_id,
                ${use.more.map((c) => `u.${c}`).join(', ')}, rev.date AS undone_on, rev.id AS reversal_id
           FROM ${use.table} u ${REVERSAL} WHERE u.workspace_id = @ws AND ${where} ORDER BY u.${use.day}, u.rowid`,
      )
      .all({ ws: ctx.workspaceId, ...params }) as UseRow[];
    return rows.map((r) => ({
      kind: use.kind,
      id: r.id,
      prepaymentId: r.prepayment_id,
      vendorBillId: r.vendor_bill_id,
      billShows: r.bill_shows,
      vatChoice: r.vat_choice,
      taxMinor: r.tax_minor ?? 0,
      amountMinor: r.amount_minor,
      date: r.use_date,
      entryId: r.entry_id,
      moreEntryIds: use.more.map((c) => r[c]).filter((id): id is string => typeof id === 'string'),
      undoneOn: r.undone_on,
      reversalEntryId: r.reversal_id,
    }));
  });
}

/** Every use of one Anzahlung, those taken back included. */
export const usesOfPrepayment = (ctx: WorkspaceContext, prepaymentId: string): PrepaymentUse[] => usesWhere(ctx, 'u.prepayment_id = @id', { id: prepaymentId });

/** Every set-off of an Anzahlung on one bill, those taken back included. */
export const setOffsOnBill = (ctx: WorkspaceContext, vendorBillId: string): PrepaymentUse[] =>
  usesWhere(ctx, `u.id IN (SELECT id FROM supplier_prepayment_application WHERE workspace_id = @ws AND vendor_bill_id = @bill)`, { bill: vendorBillId });

export const readPrepaymentUse = (ctx: WorkspaceContext, useId: string): PrepaymentUse | undefined => usesWhere(ctx, 'u.id = @id', { id: useId })[0];
