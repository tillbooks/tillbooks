/**
 * Generation 67, once per book: what a posted supplier bill cost in the book currency, where it was kept wrong before
 * 25.12.2026 (`c2635c255`, `121739428`).
 *
 * `base_gross_minor` was the entry's total debit. A discount line and the transfers of a line split over cost centres
 * book on the credit side of a cost account, so they were added instead of taken off; and input VAT that ended below zero
 * was kept without its sign. Project costs, supplier bonus, purchase reports and the Bezugsteuer threshold read these
 * figures. THE ENTRY WAS ALWAYS RIGHT: it is only read here, and nothing in the ledger changes.
 *
 * The cost is what the entry books on the bill's own cost accounts and on input VAT, debit less credit. Only a bill that
 * shows the cause is looked at: a credit on a cost account, or input VAT below zero. Everything else on its entry has to
 * be what is owed (2000, the output VAT of a Bezugsteuer line, a retention's liability account). A bill whose entry
 * holds anything else is left as it is: a book must open whatever one row says, and a guess is no repair.
 *
 * A correction of the VAT code kept its own cost from the bill's gross and the VAT without its sign, so its two figures
 * are read again too, each from the entries up to it. That goes for every corrected bill: the rounding of a euro bill can
 * leave its VAT a Rappen below zero after a few corrections although the bill itself was always right. What a person decided
 * on the old figure (an order match, a report already filed) is a record and stays.
 * One audit row per bill. A second run finds every figure in place and writes nothing.
 */
import type { Database } from 'better-sqlite3';

import { ROLE_ACCOUNT_NUMBER } from '../payments/accounts.js';
import { systemIdGen } from '../ids.js';
import { appendAuditLog } from '../ledger/auditLog.js';
import type { SqliteStore } from '../store/sqlite-store.js';
import { VENDOR_BILL_CORRECTION_NO_UPDATE_SQL } from './kreditorenSchema.js';
import { VENDOR_BILL_FROZEN_SQL } from './schema.js';

interface Bill {
  id: string;
  ws: string;
  entry: string;
  net: number | null;
  tax: number | null;
  gross: number;
  retained: number;
}

interface Leg {
  account: string;
  number: string;
  type: string;
  cost: number;
  debit: number;
  credit: number;
}

interface Figures {
  net: number;
  tax: number;
  gross: number;
}

const INPUT_VAT: readonly string[] = [ROLE_ACCOUNT_NUMBER.inputVat, ROLE_ACCOUNT_NUMBER.inputVatInvestment];
const OWED: readonly string[] = [ROLE_ACCOUNT_NUMBER.payable, ROLE_ACCOUNT_NUMBER.outputVat];

/** What the entry says the bill cost; `right` where it shows no cause of the error, null where it holds a leg that is not known. */
function figuresOf(legs: readonly Leg[], retained: boolean): Figures | 'right' | null {
  const isVat = (l: Leg): boolean => INPUT_VAT.includes(l.number);
  const isOwed = (l: Leg): boolean => OWED.includes(l.number);
  const isCost = (l: Leg): boolean => l.cost === 1 && !isVat(l) && !isOwed(l);
  const sum = (of: (l: Leg) => boolean): number => legs.filter(of).reduce((n, l) => n + l.debit - l.credit, 0);
  const tax = sum(isVat);
  if (tax >= 0 && !legs.some((l) => (isCost(l) || isVat(l)) && l.credit !== 0)) return 'right';
  const rest = legs.filter((l) => !isVat(l) && !isOwed(l) && !isCost(l));
  if (rest.some((l) => l.type !== 'liability') || (rest.length > 0) !== retained) return null;
  const gross = sum(isCost) + tax;
  return { net: gross - tax, tax, gross };
}

export function repairBillBase(db: Database): void {
  const bills = db
    .prepare(
      `SELECT b.id, b.workspace_id AS ws, b.entry_id AS entry, b.base_net_minor AS net, b.base_tax_minor AS tax, b.base_gross_minor AS gross,
              EXISTS (SELECT 1 FROM bill_retention r WHERE r.workspace_id = b.workspace_id AND r.vendor_bill_id = b.id AND r.amount_minor > 0) AS retained
         FROM vendor_bill b
        WHERE b.entry_id IS NOT NULL AND b.base_gross_minor IS NOT NULL
        ORDER BY b.workspace_id, b.rowid`,
    )
    .all() as Bill[];
  const legs = db.prepare(
    `SELECT l.account_id AS account, a.number, a.type, SUM(l.base_debit_minor) AS debit, SUM(l.base_credit_minor) AS credit,
            (a.id = b.expense_account_id OR EXISTS (SELECT 1 FROM vendor_bill_line v WHERE v.workspace_id = b.workspace_id AND v.vendor_bill_id = b.id AND v.account_id = a.id)) AS cost
       FROM vendor_bill b
       JOIN journal_entry e ON e.id = b.entry_id AND e.workspace_id = b.workspace_id
       JOIN journal_line l ON l.entry_id = e.id
       JOIN account a ON a.id = l.account_id AND a.workspace_id = e.workspace_id
      WHERE b.workspace_id = ? AND b.id = ? GROUP BY a.id`,
  );
  const corrections = db.prepare('SELECT id, entry_id AS entry, new_base_net_minor AS net, new_base_tax_minor AS tax FROM vendor_bill_correction WHERE workspace_id = ? AND vendor_bill_id = ? ORDER BY at, rowid');
  const vatOf = db.prepare(
    `SELECT COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) AS n
       FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id JOIN account a ON a.id = l.account_id AND a.workspace_id = e.workspace_id
      WHERE e.workspace_id = ? AND e.id = ? AND a.number IN (${INPUT_VAT.map(() => '?').join(', ')})`,
  );

  const wrong: { bill: Bill; now: Figures }[] = [];
  const wrongCorrections: { id: string; ws: string; net: number; tax: number }[] = [];
  const touched = new Map<string, Bill>();
  for (const bill of bills) {
    const read = figuresOf(legs.all(bill.ws, bill.id) as Leg[], bill.retained === 1);
    if (read === null || (read === 'right' && (bill.net === null || bill.tax === null))) continue;
    const now = read === 'right' ? { net: bill.net as number, tax: bill.tax as number, gross: bill.gross } : read;
    if (now.net !== bill.net || now.tax !== bill.tax || now.gross !== bill.gross) {
      wrong.push({ bill, now });
      touched.set(bill.id, bill);
    }
    let tax = now.tax;
    for (const c of corrections.all(bill.ws, bill.id) as { id: string; entry: string; net: number | null; tax: number | null }[]) {
      tax += (vatOf.get(bill.ws, c.entry, ...INPUT_VAT) as { n: number }).n;
      if (c.net === null || (c.net === now.gross - tax && c.tax === tax)) continue;
      wrongCorrections.push({ id: c.id, ws: bill.ws, net: now.gross - tax, tax });
      touched.set(bill.id, bill);
    }
  }

  // Both tables refuse the update. Their guards are taken off for these figures alone and put back; the bill's comes back
  // in every book, because the old one took an empty figure and minus one Rappen for the same.
  db.exec('DROP TRIGGER IF EXISTS vendor_bill_accounting_frozen; DROP TRIGGER IF EXISTS vendor_bill_correction_no_update;');
  const setBill = db.prepare('UPDATE vendor_bill SET base_net_minor = ?, base_tax_minor = ?, base_gross_minor = ? WHERE workspace_id = ? AND id = ?');
  const setCorrection = db.prepare('UPDATE vendor_bill_correction SET new_base_net_minor = ?, new_base_tax_minor = ? WHERE workspace_id = ? AND id = ?');
  for (const { bill, now } of wrong) setBill.run(now.net, now.tax, now.gross, bill.ws, bill.id);
  for (const c of wrongCorrections) setCorrection.run(c.net, c.tax, c.ws, c.id);
  db.exec(VENDOR_BILL_FROZEN_SQL);
  db.exec(VENDOR_BILL_CORRECTION_NO_UPDATE_SQL);

  const at = new Date().toISOString();
  for (const bill of touched.values()) {
    appendAuditLog({ store: { db } as SqliteStore, workspaceId: bill.ws, ids: systemIdGen }, { entityKind: 'vendor_bill', entityId: bill.id, action: 'cost_read_again', actor: 'system', at });
  }
}
