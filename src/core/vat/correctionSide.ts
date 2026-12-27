/**
 * V11 of the VAT benchmark (US-A07.30): a correction of the input tax booked on the opposite side.
 *
 * The return keeps the sign of the ledger on Ziffer 410, 415 and 420, so no figure is wrong. What was missing is a
 * word: a line with a code on Ziffer 415 or 420 (a reduction of the deduction, MWSTV Art. 126 Abs. 1 lit. f) booked on
 * the DEBIT side, like a purchase, raises the deduction and prints a negative correction on the form; a line with a
 * code on Ziffer 410 (Einlageentsteuerung) on the CREDIT side lowers it. Both are lawful as a correction taken back,
 * and both are the usual mistake. This file is the ONE judge: the posting gate asks it per posting, the period checks
 * ask it per period. It writes nothing and changes no figure.
 *
 * The tag rides the line whose amount is the tax base (or, at 100 %, the tax itself), and its tax leg on the input tax
 * account is on the same side, so the side of the tagged line is the side of the correction. Judged only where the
 * input tax is deducted at all (effektiv on the day). A reversal mirrors what it reverses and is never named. Nor is a
 * line whose code comes from a booked document (`markDocumentCode`): the Skonto, the credit note and the VAT correction
 * of a bill take back what the bill booked, so nobody chose that side.
 *
 * An entry is judged by what it does with a code IN SUM, because that is what reaches the Ziffer: a bill with a discount
 * line on the same code is on the usual side as long as the bill is larger than its discount.
 */

import type { WorkspaceContext } from '../context.js';
import { methodOn } from './saldoGenerations.js';
import { vatRegisteredOn } from './needsTaxCode.js';

export const CORRECTION_SIDE_KEY = 'vat.correction_code_side';

/** The Ziffern of a correction, and the side that is its meaning. */
const USUAL_SIDE: Readonly<Record<string, 'debit' | 'credit'>> = { '410': 'debit', '415': 'credit', '420': 'credit' };
const BOXES = Object.keys(USUAL_SIDE);

export interface OppositeSideLine {
  /** Index of the line in the posting. */
  readonly line: number;
  readonly taxCode: string;
  readonly formLine: string;
  /** The side it is booked on. */
  readonly side: 'debit' | 'credit';
  /** What the booking does as it stands, and what the mirrored booking would do. */
  readonly asBooked: 'raises_deduction' | 'lowers_deduction';
  readonly mirrored: 'raises_deduction' | 'lowers_deduction';
}

const deducts = (ctx: WorkspaceContext, day: string): boolean => vatRegisteredOn(ctx, day) && methodOn(ctx, day).method === 'effektiv';

/** The correction codes of this company: code to Ziffer. §H-TENANT. */
function correctionCodes(ctx: WorkspaceContext, codes: readonly string[]): Map<string, string> {
  if (codes.length === 0) return new Map();
  const rows = ctx.store.db
    .prepare(
      `SELECT code, esa_form_line AS formLine FROM tax_code
        WHERE workspace_id = ? AND kind = 'input' AND esa_form_line IN (${BOXES.map(() => '?').join(', ')})
          AND code IN (${codes.map(() => '?').join(', ')})`,
    )
    .all(ctx.workspaceId, ...BOXES, ...codes) as { code: string; formLine: string }[];
  return new Map(rows.map((r) => [r.code, r.formLine]));
}

/** Of one entry's lines with a correction code: those on the opposite side, where the code's sum in the entry is on it too. */
function oppositeInSum<T extends { taxCode: string; formLine: string; signed: number }>(lines: readonly T[]): T[] {
  const sums = new Map<string, number>();
  for (const l of lines) sums.set(l.taxCode, (sums.get(l.taxCode) ?? 0) + l.signed);
  const opposite = (formLine: string, signed: number): boolean => signed !== 0 && (signed > 0 ? 'debit' : 'credit') !== USUAL_SIDE[formLine];
  return lines.filter((l) => opposite(l.formLine, l.signed) && opposite(l.formLine, sums.get(l.taxCode) as number));
}

/** The lines of one posting that book a correction code on the opposite side. A book without such a code pays one query. */
export function oppositeSideLines(
  ctx: WorkspaceContext,
  date: string,
  lines: readonly { taxCode: string | null; debit: number; credit: number; supplyDate: string | null; documentTaxCode?: true }[],
): OppositeSideLine[] {
  const chosen = lines.flatMap((l, line) =>
    l.taxCode === null || l.taxCode === 'none' || l.documentTaxCode === true ? [] : [{ line, taxCode: l.taxCode, signed: l.debit - l.credit, day: l.supplyDate ?? date }],
  );
  const boxes = correctionCodes(ctx, [...new Set(chosen.map((l) => l.taxCode))]);
  if (boxes.size === 0) return [];
  const judged = chosen.flatMap((l) => {
    const formLine = boxes.get(l.taxCode);
    return formLine === undefined || !deducts(ctx, l.day) ? [] : [{ ...l, formLine }];
  });
  return oppositeInSum(judged).map((l) => {
    const side = l.signed > 0 ? 'debit' : 'credit';
    const asBooked = side === 'debit' ? 'raises_deduction' : 'lowers_deduction';
    return { line: l.line, taxCode: l.taxCode, formLine: l.formLine, side, asBooked, mirrored: asBooked === 'raises_deduction' ? 'lowers_deduction' : 'raises_deduction' };
  });
}

export interface OppositeSideRow {
  id: string;
  date: string;
  ref: string | null;
  description: string | null;
  taxCode: string;
  formLine: string;
  side: 'debit' | 'credit';
  /** The amount of the tagged line, in the currency of the books. */
  amountMinor: number;
}

/**
 * The same lines of one period, for `vat_period_checks`: ONE row with the count and the sum, the lines inside it. By the
 * day of the entry, as the return reads it. Not named: a reversal, a booking a reversal dated up to `end` took back, and
 * a code carried from a bill. The mark of a carried line is not stored, so it is read off the document that booked the
 * entry: a supplier payment (its Skonto), a VAT correction of a bill (the old code, taken back), a credit note on a bill
 * (a code the bill holds).
 */
export function oppositeSideOfPeriod(ctx: WorkspaceContext, start: string, end: string): { count: number; sumMinor: number; rows: OppositeSideRow[] } | null {
  const found = ctx.store.db
    .prepare(
      `SELECT e.id, e.date, e.ref, e.description, l.tax_code AS taxCode, t.esa_form_line AS formLine,
              CASE WHEN l.base_debit_minor > 0 THEN 'debit' ELSE 'credit' END AS side,
              l.base_debit_minor + l.base_credit_minor AS amountMinor,
              l.base_debit_minor - l.base_credit_minor AS signed, COALESCE(l.supply_date, e.date) AS day
         FROM journal_entry e
         JOIN journal_line l ON l.entry_id = e.id
         JOIN tax_code t ON t.workspace_id = e.workspace_id AND t.code = l.tax_code
        WHERE e.workspace_id = ? AND e.status = 'posted' AND e.date BETWEEN ? AND ? AND e.reverses_entry_id IS NULL
          AND t.kind = 'input'
          AND t.esa_form_line IN ('410', '415', '420')
          AND NOT EXISTS (SELECT 1 FROM journal_entry r
                           WHERE r.workspace_id = e.workspace_id AND r.reverses_entry_id = e.id AND r.status = 'posted' AND r.date <= ?
                             AND NOT EXISTS (SELECT 1 FROM journal_entry rr
                                              WHERE rr.workspace_id = r.workspace_id AND rr.reverses_entry_id = r.id AND rr.status = 'posted' AND rr.date <= ?))
          AND NOT EXISTS (SELECT 1 FROM payment p WHERE p.workspace_id = e.workspace_id AND p.journal_entry_id = e.id)
          AND NOT EXISTS (SELECT 1 FROM vendor_bill_correction c
                           WHERE c.workspace_id = e.workspace_id AND c.entry_id = e.id AND c.kind = 'vat' AND c.old_tax_code = l.tax_code)
          AND NOT EXISTS (SELECT 1 FROM vendor_credit v JOIN vendor_bill b ON b.id = v.corrects_bill_id AND b.workspace_id = v.workspace_id
                           WHERE v.workspace_id = e.workspace_id AND v.entry_id = e.id
                             AND (EXISTS (SELECT 1 FROM journal_line bl WHERE bl.entry_id = b.entry_id AND bl.tax_code = l.tax_code)
                               OR EXISTS (SELECT 1 FROM vendor_bill_correction bc
                                           WHERE bc.workspace_id = b.workspace_id AND bc.vendor_bill_id = b.id AND bc.new_tax_code = l.tax_code)))
        ORDER BY e.date, e.id, l.rowid`,
    )
    .all(ctx.workspaceId, start, end, end, end) as unknown as (OppositeSideRow & { signed: number; day: string })[];
  const byEntry = new Map<string, typeof found>();
  for (const r of found) if (deducts(ctx, r.day)) byEntry.set(r.id, [...(byEntry.get(r.id) ?? []), r]);
  const rows = [...byEntry.values()].flatMap((lines) => oppositeInSum(lines)).map(({ day: _day, signed: _signed, ...r }) => r);
  if (rows.length === 0) return null;
  return { count: rows.length, sumMinor: rows.reduce((n, r) => n + r.amountMinor, 0), rows: rows.slice(0, 200) };
}
