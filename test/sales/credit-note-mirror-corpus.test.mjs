// @ts-nocheck
/**
 * D00 S1 (US-D00.8), THE WIDENED INVARIANT: a Gutschrift mirrors, per position, the account, the net amount and
 * the VAT the invoice posted, whatever the line kind. The corpus: lines at 8.1 %, 2.6 % and 3.8 % and an EXPORT0
 * line, each filled from an item (`fillFromItem: true`) on its own revenue account, invoiced, then credited
 * once fully and once partially (one position). After the full credit the revenue accounts and 2200 are zero.
 *
 * Every item is moved to another account and another code BETWEEN the invoice and the credit, so a mirror that
 * read the item's current state instead of the posted one turns red. Synthetic data only.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { createDocument, issueInvoice, createCreditNote, issueCreditNote, getDocument, updateItem } from '../../dist/core/sales/index.js';
import { book, accountId } from './line-fill-support.mjs';

const POSITIONS = [
  { name: 'Beratung', code: 'UST81', account: '3400', price: 100000, qty: 1000 },
  { name: 'Saatgut', code: 'UST26', account: '3200', price: 4590, qty: 3000 },
  { name: 'Gästezimmer', code: 'UST38', account: '3600', price: 15500, qty: 2000 },
  { name: 'Export Planung', code: 'EXPORT0', account: '3000', price: 80000, qty: 1000 },
];

function balance(ctx, number) {
  return ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(l.debit_minor - l.credit_minor), 0) AS net
         FROM journal_line l JOIN account a ON a.id = l.account_id JOIN journal_entry e ON e.id = l.entry_id
        WHERE a.workspace_id = ? AND a.number = ? AND e.status = 'posted'`,
    )
    .get(ctx.workspaceId, number).net;
}

/**
 * The revenue legs of one entry, in posting order: {account, net, taxCode, tax, rawTax}. `net` and `tax` are read
 * WITH their sign relative to the entry's side (S1 follow-up, critic advisory 3): A02 stamps a trace with its line
 * side's sign, so an invoice's credit leg stores +VAT and the Gutschrift's debit leg stores -VAT. Normalising by
 * the side keeps the sign in the comparison: a mirror that stamped +VAT on its debit leg (the wrong sign) reads
 * -VAT here and no longer equals the invoice. `rawTax` is the stored value, asserted directly below.
 */
function revenueLegs(ctx, entryId, side) {
  return ctx.store.db
    .prepare(
      `SELECT a.number AS account, l.debit_minor AS d, l.credit_minor AS c, l.tax_code AS taxCode, l.tax_amount_minor AS tax
         FROM journal_line l JOIN account a ON a.id = l.account_id
        WHERE l.entry_id = ? AND a.number NOT IN ('1100', '2200') ORDER BY l.rowid`,
    )
    .all(entryId)
    .map((r) => ({
      account: r.account,
      net: side === 'credit' ? r.c - r.d : r.d - r.c,
      taxCode: r.taxCode,
      tax: side === 'credit' ? (r.tax ?? 0) : 0 - (r.tax ?? 0), // 0 - x, never -x: no negative zero
    }));
}

/** The stored, unnormalised VAT trace of the revenue legs (the sign A02 wrote). */
function rawTaxes(ctx, entryId) {
  return ctx.store.db
    .prepare(`SELECT l.tax_amount_minor AS tax FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? AND a.number NOT IN ('1100', '2200') ORDER BY l.rowid`)
    .all(entryId)
    .map((r) => r.tax ?? 0);
}

function vatTotal(ctx, entryId) {
  return ctx.store.db
    .prepare(`SELECT COALESCE(SUM(l.credit_minor - l.debit_minor), 0) AS n FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? AND a.number = '2200'`)
    .get(entryId).n;
}

function issuedCorpusInvoice() {
  const b = book();
  const itemIds = POSITIONS.map((p) => b.item(p.name, p.price, p.code, p.account));
  const doc = createDocument(b.ctx, {
    type: 'invoice',
    contactId: b.plain,
    lines: itemIds.map((itemId, i) => ({ itemId, fillFromItem: true, quantityMilli: POSITIONS[i].qty })),
  });
  assert.equal(doc.ok, true, JSON.stringify(doc));
  assert.deepEqual(doc.lines.map((l) => [l.unitPriceMinor, l.taxCode]), POSITIONS.map((p) => [p.price, p.code]), 'the fill took each item\'s price and code');
  const issued = issueInvoice(b.ctx, { invoiceId: doc.document.id, idempotencyKey: 'inv' });
  assert.equal(issued.ok, true, JSON.stringify(issued));
  const invoice = getDocument(b.ctx, { documentId: doc.document.id }).document;
  // Move every item to another account and another code: the credit must not follow.
  for (const itemId of itemIds) {
    const moved = updateItem(b.ctx, { itemId, patch: { revenueAccountId: accountId(b.ctx, '3800'), defaultTaxCode: 'UST26', defaultUnitPriceMinor: 1 } });
    assert.equal(moved.ok, true, JSON.stringify(moved));
  }
  return { b, invoice };
}

function credit(b, invoice, opts, key) {
  const cn = createCreditNote(b.ctx, { fromInvoiceId: invoice.id, idempotencyKey: key, ...opts });
  assert.equal(cn.ok, true, JSON.stringify(cn));
  const issued = issueCreditNote(b.ctx, { creditNoteId: cn.document.id, idempotencyKey: `${key}-issue` });
  assert.equal(issued.ok, true, JSON.stringify(issued));
  return getDocument(b.ctx, { documentId: cn.document.id }).document;
}

test('full credit: every position mirrors account, net and VAT; revenue and 2200 are zero afterwards', () => {
  const { b, invoice } = issuedCorpusInvoice();
  const sold = revenueLegs(b.ctx, invoice.postedEntryId, 'credit');
  assert.deepEqual(sold.map((l) => l.account), POSITIONS.map((p) => p.account), 'one revenue leg per position on its item account');
  assert.deepEqual(sold.map((l) => l.taxCode), POSITIONS.map((p) => p.code));
  assert.ok(sold.slice(0, 3).every((l) => l.tax > 0) && sold[3].tax === 0, 'three taxed positions and an export at zero');
  const cn = credit(b, invoice, {}, 'cn-full');
  const credited = revenueLegs(b.ctx, cn.postedEntryId, 'debit');
  assert.deepEqual(credited, sold, 'per position: the same account, net, code and VAT, on the other side');
  // The sign itself: the invoice's taxed legs store +VAT, the Gutschrift's the same magnitude as -VAT.
  const invoiceRaw = rawTaxes(b.ctx, invoice.postedEntryId);
  const creditRaw = rawTaxes(b.ctx, cn.postedEntryId);
  assert.ok(invoiceRaw.slice(0, 3).every((t) => t > 0), `invoice VAT is stored positive: ${invoiceRaw}`);
  assert.deepEqual(creditRaw, invoiceRaw.map((t) => 0 - t), 'the Gutschrift stores the negated VAT, leg by leg');
  assert.equal(vatTotal(b.ctx, cn.postedEntryId), -vatTotal(b.ctx, invoice.postedEntryId));
  for (const p of POSITIONS) assert.equal(balance(b.ctx, p.account), 0, `${p.account} is zero after the full credit`);
  assert.equal(balance(b.ctx, '2200'), 0, '2200 is zero after the full credit');
  assert.equal(balance(b.ctx, '1100'), 0, 'and the receivable with it');
  assert.equal(balance(b.ctx, '3800'), 0, 'the account the items moved to never took part');
});

test('partial credit of one position (the 2.6 % line, one of three units) mirrors that position only', () => {
  const { b, invoice } = issuedCorpusInvoice();
  const sold = revenueLegs(b.ctx, invoice.postedEntryId, 'credit');
  const cn = credit(b, invoice, { mode: 'partial', lines: [{ position: 2, quantityMilli: 1000 }] }, 'cn-part');
  const credited = revenueLegs(b.ctx, cn.postedEntryId, 'debit');
  assert.equal(credited.length, 1);
  assert.deepEqual([credited[0].account, credited[0].taxCode], [sold[1].account, sold[1].taxCode]);
  assert.equal(credited[0].net, 4590, 'one unit of the position');
  assert.equal(credited[0].tax, Math.round((4590 * 260) / 10000), 'its VAT at the position\'s rate, 2.6 %');
  for (const [i, p] of POSITIONS.entries()) {
    const expected = -sold[i].net + (i === 1 ? 4590 : 0);
    assert.equal(balance(b.ctx, p.account), expected, `${p.account} after the partial credit`);
  }
  assert.equal(balance(b.ctx, '3800'), 0);
});

test('partial credit of the export position: zero VAT mirrored, 2200 untouched by the credit', () => {
  const { b, invoice } = issuedCorpusInvoice();
  const vatBefore = balance(b.ctx, '2200');
  const cn = credit(b, invoice, { mode: 'partial', lines: [{ position: 4, quantityMilli: 1000 }] }, 'cn-export');
  const credited = revenueLegs(b.ctx, cn.postedEntryId, 'debit');
  assert.deepEqual(credited, [{ account: '3000', net: 80000, taxCode: 'EXPORT0', tax: 0 }]);
  assert.equal(balance(b.ctx, '2200'), vatBefore);
  assert.equal(balance(b.ctx, '3000'), 0);
});
