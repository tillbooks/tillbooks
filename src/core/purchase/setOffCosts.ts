/**
 * A47 (§5, N10): the readers that add up what a supplier billed count each purchase once. An Anzahlungsrechnung is no
 * purchase yet (`notPrepaymentInvoice` leaves it out), and what a set-off booked on the cost of its final bill belongs to
 * that bill (`setOffCosts`): what a bill that shows only the rest lacks, an input VAT that was kept, an exchange difference
 * put on the cost. Reads only, and imports no other module: costing and assets read it, which purchasing itself uses.
 */
import type { WorkspaceContext } from '../context.js';

/** SQL: the bill is no Anzahlungsrechnung. `bill` is the table or its alias in the query. */
export const notPrepaymentInvoice = (bill: string): string =>
  `NOT EXISTS (SELECT 1 FROM vendor_bill_prepayment mark WHERE mark.workspace_id = ${bill}.workspace_id AND mark.vendor_bill_id = ${bill}.id)`;

/** The same question for one bill, for the verbs that take a final bill only. */
export const isPrepaymentInvoice = (ctx: WorkspaceContext, billId: string): boolean =>
  ctx.store.db.prepare('SELECT 1 FROM vendor_bill_prepayment WHERE workspace_id = ? AND vendor_bill_id = ?').get(ctx.workspaceId, billId) !== undefined;

export interface SetOffCost {
  readonly billId: string;
  readonly contactId: string;
  readonly projectId: string | null;
  readonly billDate: string;
  /** The day the set-off booked it. */
  readonly date: string;
  /** The cost account of the bill it was booked on. */
  readonly accountId: string;
  /** What it added to that cost in francs; below 0 where an input VAT was kept. */
  readonly netBaseMinor: number;
  /** The same with the input VAT that stays claimed for it: what the purchase cost more in all. */
  readonly grossBaseMinor: number;
  /** What the final bill does not show, per code of the Anzahlung; empty unless it shows only the rest. */
  readonly notShown: readonly { readonly taxCode: string | null; readonly netBaseMinor: number }[];
}

interface Row {
  id: string;
  billId: string;
  contactId: string;
  projectId: string | null;
  billDate: string;
  date: string;
  accountId: string;
  shows: 'full' | 'rest' | null;
  ofDifference: 0 | 1;
  face: number;
  net: number;
}

/** What the live set-offs booked on the cost of posted bills; of one bill, or up to a day. */
export function setOffCosts(ctx: WorkspaceContext, only: { billId?: string; asOf?: string } = {}): SetOffCost[] {
  const rows = ctx.store.db
    .prepare(
      // A line of a set-off is a cost when it stands on an account the bill itself booked its cost on: never 2000, the
      // input VAT, the Anzahlung, or the account of the exchange differences.
      `SELECT u.id, u.vendor_bill_id AS billId, b.contact_id AS contactId, b.project_id AS projectId, b.bill_date AS billDate, u.application_date AS date,
              l.account_id AS accountId, u.bill_shows AS shows, l.entry_id IS u.difference_entry_id AS ofDifference, u.amount_minor AS face, SUM(l.base_debit_minor - l.base_credit_minor) AS net
         FROM supplier_prepayment_application u
         JOIN vendor_bill b ON b.id = u.vendor_bill_id AND b.workspace_id = u.workspace_id AND b.status = 'posted'
         JOIN supplier_prepayment sp ON sp.id = u.prepayment_id AND sp.workspace_id = u.workspace_id
         JOIN journal_line l ON l.entry_id IN (u.entry_id, u.difference_entry_id) AND l.account_id <> sp.prepayment_account_id
         JOIN account a ON a.id = l.account_id AND a.workspace_id = u.workspace_id AND a.number NOT IN ('2000', '1170', '1171', '2200')
        WHERE u.workspace_id = @ws AND (@bill IS NULL OR u.vendor_bill_id = @bill) AND (@asOf IS NULL OR u.application_date <= @asOf)
          AND ${notPrepaymentInvoice('b')}
          AND (EXISTS (SELECT 1 FROM journal_line own WHERE own.entry_id = b.entry_id AND own.account_id = l.account_id)
            OR EXISTS (SELECT 1 FROM vendor_bill_correction c WHERE c.workspace_id = u.workspace_id AND c.vendor_bill_id = b.id AND c.new_expense_account_id = l.account_id))
          AND NOT EXISTS (SELECT 1 FROM journal_entry rev WHERE rev.workspace_id = u.workspace_id AND rev.reverses_entry_id = u.entry_id AND rev.status = 'posted')
        GROUP BY u.id, l.entry_id, l.account_id
        ORDER BY u.application_date, u.rowid, l.entry_id`,
    )
    .all({ ws: ctx.workspaceId, bill: only.billId ?? null, asOf: only.asOf ?? null }) as Row[];
  return rows.filter((r) => r.net !== 0).map(({ id, shows, ofDifference, face, net, ...of }) => {
    // A difference is money: it raises both. A kept input VAT was paid as part of the bill: only the cost falls by it.
    if (ofDifference === 1) return { ...of, netBaseMinor: net, grossBaseMinor: net, notShown: [] };
    if (shows !== 'rest') return { ...of, netBaseMinor: net, grossBaseMinor: 0, notShown: [] };
    const legs = ctx.store.db
      .prepare('SELECT tax_code AS taxCode, base_minor AS baseMinor FROM supplier_prepayment_leg WHERE workspace_id = ? AND use_id = ? ORDER BY rowid')
      .all(ctx.workspaceId, id) as { taxCode: string | null; baseMinor: number }[];
    const base = legs.reduce((n, l) => n + l.baseMinor, 0);
    const inFrancs = (minor: number): number => (base === 0 ? net : Math.round((net * minor) / base));
    let left = net;
    const notShown = legs.length === 0
      ? [{ taxCode: null, netBaseMinor: net }]
      : legs.map((l, i) => {
          const share = i === legs.length - 1 ? left : inFrancs(l.baseMinor);
          left -= share;
          return { taxCode: l.taxCode, netBaseMinor: share };
        });
    return { ...of, netBaseMinor: net, grossBaseMinor: base === 0 ? net : inFrancs(face), notShown };
  });
}
