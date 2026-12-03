/**
 * D241 (an-use-bill-double, an-acq-from-bill, an-acq-auto-draft): the SEAM between the asset register
 * and A17's supplier bills (area 07 Kreditoren owns `vendor_bill` and its posting; this module only
 * READS it). A bill may book its line straight onto an asset account (15xx); its journal entry then
 * already carries the asset's cost. Capitalising an asset from such a bill must link that entry, never
 * post a second one, or the cost account is debited twice (night-status row 1).
 *
 * Every read is workspace-scoped (§H-TENANT): a foreign bill id resolves to undefined.
 */

import type { WorkspaceContext } from '../context.js';

export interface BillAssetDebit {
  billId: string;
  entryId: string;
  contactId: string;
  billDate: string;
  /** What the bill's entry debited to the account, net of anything a reversal took back. */
  debitRappen: number;
  /** What earlier asset acquisitions already adopted from this entry on the same account. */
  adoptedRappen: number;
  /** The bill's VAT (Vorsteuer) in CHF, for the asset's input-tax record. */
  taxRappen: number;
  status: string;
}

interface BillRow {
  id: string;
  contact_id: string;
  bill_date: string;
  status: string;
  entry_id: string | null;
  reversal_entry_id: string | null;
  tax_amount_minor: number;
  base_tax_minor: number | null;
}

/** Is this id a vendor bill of the workspace? */
export function isVendorBill(ctx: WorkspaceContext, id: string): boolean {
  return ctx.store.db.prepare('SELECT 1 FROM vendor_bill WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, id) !== undefined;
}

/**
 * The bill's debit on `accountId`, or undefined when the bill is unknown, unposted, voided, or never
 * touched that account. `adoptedRappen` counts the acquisitions that already link the bill's entry.
 */
export function billAssetDebit(ctx: WorkspaceContext, billId: string, accountId: string): BillAssetDebit | undefined {
  const bill = ctx.store.db
    .prepare(
      `SELECT id, contact_id, bill_date, status, entry_id, reversal_entry_id, tax_amount_minor, base_tax_minor
         FROM vendor_bill WHERE workspace_id = ? AND id = ?`,
    )
    .get(ctx.workspaceId, billId) as BillRow | undefined;
  if (bill === undefined || bill.entry_id === null || bill.reversal_entry_id !== null) return undefined;
  const row = ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(debit_minor), 0) - COALESCE(SUM(credit_minor), 0) AS net
         FROM journal_line WHERE entry_id = ? AND account_id = ?`,
    )
    .get(bill.entry_id, accountId) as { net: number };
  if (row.net <= 0) return undefined;
  const adopted = ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(t.delta_cost_rappen), 0) AS s FROM asset_transaction t
         JOIN asset a ON a.id = t.asset_id AND a.workspace_id = t.workspace_id
        WHERE t.workspace_id = ? AND t.journal_entry_id = ? AND t.type IN ('acquisition', 'additional_capitalisation')
          AND a.gl_asset_account_id = ?
          AND NOT EXISTS (SELECT 1 FROM asset_transaction r WHERE r.workspace_id = t.workspace_id
                           AND r.source_document_type = 'asset_transaction' AND r.source_document_id = t.id)`,
    )
    .get(ctx.workspaceId, bill.entry_id, accountId) as { s: number };
  return {
    billId: bill.id,
    entryId: bill.entry_id,
    contactId: bill.contact_id,
    billDate: bill.bill_date,
    debitRappen: row.net,
    adoptedRappen: adopted.s,
    taxRappen: typeof bill.base_tax_minor === 'number' ? bill.base_tax_minor : bill.tax_amount_minor,
    status: bill.status,
  };
}

export interface BillCandidate {
  billId: string;
  entryId: string;
  billDate: string;
  contactId: string;
  accountId: string;
  accountNumber: string;
  openRappen: number;
}

/**
 * an-acq-auto-draft: posted bill lines on an asset account that no asset has taken up yet. An asset
 * account is one some asset category names as its cost account.
 */
export function billCandidates(ctx: WorkspaceContext): BillCandidate[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT b.id AS bill_id, b.entry_id, b.bill_date, b.contact_id, jl.account_id, acc.number AS account_number,
              SUM(jl.debit_minor) - SUM(jl.credit_minor) AS net
         FROM vendor_bill b
         JOIN journal_line jl ON jl.entry_id = b.entry_id
         JOIN account acc ON acc.id = jl.account_id AND acc.workspace_id = b.workspace_id
        WHERE b.workspace_id = ? AND b.entry_id IS NOT NULL AND b.reversal_entry_id IS NULL
          AND jl.account_id IN (SELECT gl_asset_account_id FROM asset_category WHERE workspace_id = b.workspace_id)
        GROUP BY b.id, jl.account_id
        HAVING net > 0
        ORDER BY b.bill_date, b.id`,
    )
    .all(ctx.workspaceId) as {
    bill_id: string; entry_id: string; bill_date: string; contact_id: string; account_id: string; account_number: string; net: number;
  }[];
  const out: BillCandidate[] = [];
  for (const r of rows) {
    const d = billAssetDebit(ctx, r.bill_id, r.account_id);
    if (d === undefined) continue;
    const open = d.debitRappen - d.adoptedRappen;
    // A draft asset already pointing at this bill counts as taken up, so a second sweep drafts nothing.
    const drafted = ctx.store.db
      .prepare(
        `SELECT COALESCE(SUM(acquisition_cost_rappen), 0) AS s FROM asset WHERE workspace_id = ? AND status = 'draft'
           AND purchase_document_type = 'vendor_bill' AND purchase_document_id = ? AND gl_asset_account_id = ?`,
      )
      .get(ctx.workspaceId, r.bill_id, r.account_id) as { s: number };
    if (open - drafted.s <= 0) continue;
    out.push({
      billId: r.bill_id,
      entryId: r.entry_id,
      billDate: r.bill_date,
      contactId: r.contact_id,
      accountId: r.account_id,
      accountNumber: r.account_number,
      openRappen: open - drafted.s,
    });
  }
  return out;
}
