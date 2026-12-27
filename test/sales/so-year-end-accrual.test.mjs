/**
 * D235 W1 (D03 US-D03.34, row acct-accrual; owner decision 24.11.2026): goods delivered by the closing date and not
 * yet invoiced are PROPOSED as an A38 accrual on `sales_orders.year_end_accrual_account` (1300 by default) by
 * `sales_order_year_end_accruals`, and created through A38's own `accrual_create`. The proposal alone posts nothing.
 * Synthetic data only (Atelier Feldmann GmbH, invented amounts).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { settingsSet } from '../../dist/core/settings/settings.js';
import { makeContext } from '../../dist/core/context.js';
import { salesOrderYearEndAccruals } from '../../dist/core/sales/index.js';
import { book, confirmedOrder, stockItem, deliver } from './so-w0-support.mjs';

const CLOSING = '2026-12-31';
const SERVICE = { description: 'Montage', quantityMilli: 1000, unitPriceMinor: 480000, taxCode: 'UST81' };

const setSetting = (w, key, value) => {
  const r = settingsSet(w.ctx, { key, value, idempotencyKey: w.key(`set-${key}`) });
  assert.ok(r.ok, JSON.stringify(r));
  return r;
};
const propose = (w, closingDate = CLOSING) => w.must('sales_order_year_end_accruals', { closingDate });
const entries = (w) => w.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(w.workspaceId).n;
const accruals = (w) => w.store.db.prepare('SELECT COUNT(*) AS n FROM accrual WHERE workspace_id = ?').get(w.workspaceId).n;

test("CHF 4'800.00 delivered and uninvoiced on 31.12.2026 proposes CHF 4'800.00 net on 1300, and A38 drafts it", () => {
  const w = book();
  setSetting(w, 'sales_orders.year_end_accrual', 'propose');
  confirmedOrder(w, [SERVICE]);
  const before = entries(w);
  const res = propose(w);
  assert.equal(res.setting, 'propose');
  assert.equal(res.proposals.length, 1);
  const [p] = res.proposals;
  assert.equal(p.amountMinor, 480000);
  assert.equal(p.balanceAccount, '1300');
  assert.equal(p.kind, 'accrued_income');
  assert.equal(p.accrualId, null);
  assert.equal(res.totalMinor, 480000);
  // Nothing is posted by the proposal alone.
  assert.equal(entries(w), before);
  assert.equal(accruals(w), 0);
  const draft = w.must('accrual_create', p.accrualCreate);
  assert.equal(draft.accrual.balanceAccountNumber, '1300');
  assert.equal(draft.accrual.amountMinor, 480000);
  assert.equal(draft.accrual.status, 'draft');
  // Net, no VAT line: the draft debits 1300 and credits the revenue account only.
  assert.deepEqual(draft.lines.map((l) => l.accountNumber).sort(), ['1300', p.contraAccount].sort());
  assert.equal(entries(w), before);
});

test('a chosen other asset account is used, by the proposal and by the A38 draft', () => {
  const w = book();
  setSetting(w, 'sales_orders.year_end_accrual', 'propose');
  setSetting(w, 'sales_orders.year_end_accrual_account', '1200');
  confirmedOrder(w, [SERVICE]);
  const [p] = propose(w).proposals;
  assert.equal(p.balanceAccount, '1200');
  assert.equal(p.accrualCreate.balanceAccount, '1200');
  const draft = w.must('accrual_create', p.accrualCreate);
  assert.equal(draft.accrual.balanceAccountNumber, '1200');
});

test('an unknown or non-asset account is refused at settings_set', () => {
  const w = book();
  for (const value of ['1999', '3200', '2300']) {
    const r = settingsSet(w.ctx, { key: 'sales_orders.year_end_accrual_account', value, idempotencyKey: w.key('bad') });
    assert.equal(r.ok, false, value);
    assert.equal(r.error, 'invalid_account', value);
  }
});

test('A38 refuses a chosen balance account of the wrong type', () => {
  const w = book();
  const r = w.run('accrual_create', {
    kind: 'accrued_income',
    periodEnd: CLOSING,
    amountMinor: 1000,
    contraAccount: '3200',
    balanceAccount: '2300',
    description: 'Test',
    idempotencyKey: w.key('a'),
  });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'invalid_account');
  assert.equal(r.reason, 'balance_account_type_mismatch');
});

test('with off (the default) nothing is proposed', () => {
  const w = book();
  confirmedOrder(w, [SERVICE]);
  const res = propose(w);
  assert.equal(res.setting, 'off');
  assert.deepEqual(res.proposals, []);
});

test('a second run and a second create make no duplicate', () => {
  const w = book();
  setSetting(w, 'sales_orders.year_end_accrual', 'propose');
  confirmedOrder(w, [SERVICE]);
  const first = propose(w).proposals[0];
  const a = w.must('accrual_create', first.accrualCreate);
  const second = propose(w).proposals[0];
  // D235 critic r4 MAJOR 2: once drafted, the proposal names its accrual and offers no create; a replay of the same
  // input still answers the same draft.
  assert.equal(second.accrualCreate, null);
  assert.equal(second.accrualId, a.accrual.id);
  const b = w.must('accrual_create', first.accrualCreate);
  assert.equal(b.accrual.id, a.accrual.id);
  assert.equal(accruals(w), 1);
});

test('a partly invoiced line proposes only the rest; a fully invoiced one nothing', () => {
  const w = book();
  setSetting(w, 'sales_orders.year_end_accrual', 'propose');
  const { itemId, locationId } = stockItem(w, 10);
  const id = confirmedOrder(w, [{ itemId, description: 'Holzregal', quantityMilli: 4000, unitPriceMinor: 120000, taxCode: 'UST81' }]);
  deliver(w, id, locationId);
  assert.equal(propose(w).proposals[0].amountMinor, 480000);
  const inv = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('i') });
  const line = w.store.db.prepare('SELECT * FROM document_line WHERE workspace_id = ? AND document_id = ?').get(w.workspaceId, inv.invoiceId);
  // Bill one of the four Regale.
  w.must('update_document', { documentId: inv.invoiceId, patch: { lines: [{ id: line.id, itemId, description: 'Holzregal', quantityMilli: 1000, unitPriceMinor: 120000, taxCode: 'UST81' }] } });
  // A draft invoice is not revenue yet: the whole delivery is still proposed.
  assert.equal(propose(w).proposals[0].amountMinor, 480000);
  w.must('issue_invoice', { invoiceId: inv.invoiceId, idempotencyKey: w.key('iss') });
  const [p] = propose(w).proposals;
  assert.equal(p.amountMinor, 360000);
  assert.equal(p.lines[0].openQtyMilli, 3000);
  const inv2 = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('i') });
  w.must('issue_invoice', { invoiceId: inv2.invoiceId, idempotencyKey: w.key('iss') });
  assert.deepEqual(propose(w).proposals, []);
});

test('a delivery after the closing date is not proposed', () => {
  const w = book();
  setSetting(w, 'sales_orders.year_end_accrual', 'propose');
  confirmedOrder(w, [SERVICE]);
  assert.deepEqual(propose(w, '2026-06-30').proposals, []);
});

test('a cancelled order is left out; an order on hold is still proposed', () => {
  const w = book();
  setSetting(w, 'sales_orders.year_end_accrual', 'propose');
  setSetting(w, 'sales_orders.allow_hold', 'on');
  // A delivered order cannot be held: hold one that delivered part of its goods.
  const { itemId, locationId } = stockItem(w, 10);
  const held = confirmedOrder(w, [{ itemId, description: 'Holzregal', quantityMilli: 2000, unitPriceMinor: 120000, taxCode: 'UST81' }]);
  const soLine = w.store.db.prepare('SELECT id FROM so_line WHERE workspace_id = ? AND sales_order_id = ?').get(w.workspaceId, held);
  deliver(w, held, locationId, [{ soLineId: soLine.id, qty: 1000 }]);
  w.must('sales_order_hold', { salesOrderId: held, reason: 'Zahlung offen', idempotencyKey: w.key('h') });
  const draft = w.must('sales_order_create', { contactId: w.contactId, lines: [SERVICE], idempotencyKey: w.key('soc') });
  w.must('sales_order_cancel', { salesOrderId: draft.salesOrder.id, reason: 'Kunde', idempotencyKey: w.key('c') });
  const res = propose(w);
  assert.equal(res.proposals.length, 1);
  assert.equal(res.proposals[0].salesOrderId, held);
  assert.equal(res.proposals[0].onHold, true);
  assert.equal(res.proposals[0].amountMinor, 120000);
});

test("another workspace's orders are never read", () => {
  const a = book({ name: 'Atelier Feldmann GmbH' });
  const b = book({ name: 'Schreinerei Huber AG', store: a.store, ids: a.ids });
  setSetting(a, 'sales_orders.year_end_accrual', 'propose');
  setSetting(b, 'sales_orders.year_end_accrual', 'propose');
  confirmedOrder(b, [SERVICE]);
  assert.deepEqual(propose(a).proposals, []);
  assert.equal(propose(b).proposals.length, 1);
});

test('a malformed closing date is refused', () => {
  const w = book();
  const r = w.run('sales_order_year_end_accruals', { closingDate: '31.12.2026' });
  assert.equal(r.ok, false);
  assert.equal(r.field, 'closingDate');
});

test('a read_books caller without read_sales gets the accrual figures and no line descriptions or prices', () => {
  const w = book();
  setSetting(w, 'sales_orders.year_end_accrual', 'propose');
  confirmedOrder(w, [SERVICE]);
  const withoutReadSales = { assert: (c) => (c === 'read_sales' ? { ok: false, error: 'permission_denied', capability: c } : { ok: true }) };
  const booksOnly = makeContext(w.store, { workspaceId: w.workspaceId, actor: 'user_2', clock: w.ctx.clock, ids: w.ids, capabilities: withoutReadSales });
  const limited = salesOrderYearEndAccruals(booksOnly, { closingDate: CLOSING });
  assert.equal(limited.ok, true, JSON.stringify(limited));
  assert.equal(limited.linesOmitted, true);
  assert.deepEqual(limited.proposals[0].lines, []);
  assert.equal(limited.proposals[0].amountMinor, 480000);
  const text = JSON.stringify(limited);
  assert.equal(text.includes('Montage'), false, 'no line description');
  assert.equal(text.includes('unitPriceMinor'), false, 'no unit price');
  const full = salesOrderYearEndAccruals(w.ctx, { closingDate: CLOSING });
  assert.equal(full.linesOmitted, false);
  assert.equal(full.proposals[0].lines[0].description, 'Montage');
});

test('a control, VAT or cash account is refused at settings_set and by accrual_create; 1300 passes', () => {
  const w = book();
  for (const value of ['1100', '1170', '1176', '1000', '1020']) {
    const r = settingsSet(w.ctx, { key: 'sales_orders.year_end_accrual_account', value, idempotencyKey: w.key('res') });
    assert.equal(r.ok, false, value);
    assert.equal(r.error, 'invalid_account', value);
    const c = w.run('accrual_create', {
      kind: 'accrued_income',
      periodEnd: CLOSING,
      amountMinor: 1000,
      contraAccount: '3200',
      balanceAccount: value,
      description: 'Test',
      idempotencyKey: w.key('res-a'),
    });
    assert.equal(c.ok, false, value);
    assert.equal(c.error, 'invalid_account', value);
    assert.match(c.reason, /control_account|vat_account|liquid_funds|bank_ledger/, value);
  }
  for (const value of ['2200', '2000']) {
    const c = w.run('accrual_create', {
      kind: 'deferred_income',
      periodEnd: CLOSING,
      amountMinor: 1000,
      contraAccount: '3200',
      balanceAccount: value,
      description: 'Test',
      idempotencyKey: w.key('res-l'),
    });
    assert.equal(c.ok, false, value);
    assert.equal(c.error, 'invalid_account', value);
  }
  setSetting(w, 'sales_orders.year_end_accrual_account', '1300');
  const ok1300 = w.must('accrual_create', {
    kind: 'accrued_income',
    periodEnd: CLOSING,
    amountMinor: 1000,
    contraAccount: '3200',
    balanceAccount: '1300',
    description: 'Test',
    idempotencyKey: w.key('ok'),
  });
  assert.equal(ok1300.accrual.balanceAccountNumber, '1300');
});

test('an order of an erased customer is named and not proposed; what an invoice dated after the closing date bills stays', () => {
  for (const billed of [false, true]) {
    const w = book();
    const at = (day) => { w.ctx.clock.now = () => `${day}T10:00:00.000Z`; };
    setSetting(w, 'sales_orders.year_end_accrual', 'propose');
    at('2026-12-01');
    const id = confirmedOrder(w, [SERVICE, { ...SERVICE, description: 'Wartung', unitPriceMinor: 100000 }]);
    const [first] = w.store.db.prepare('SELECT id FROM so_line WHERE workspace_id = ? AND sales_order_id = ? ORDER BY sort').all(w.workspaceId, id);
    const answer = () => {
      const { proposals, skipped, totalMinor } = propose(w);
      return [proposals.map((p) => p.amountMinor), skipped.map((s) => [s.salesOrderId, s.reason, s.accruals]), totalMinor];
    };
    assert.deepEqual(answer(), [[580000], [], 580000], 'while the customer stands, both lines are accrued');
    at('2027-01-05');
    if (billed) {
      const { invoiceId } = w.must('sales_order_invoice', { salesOrderId: id, lines: [{ soLineId: first.id, quantityMilli: 1000 }], idempotencyKey: w.key('i') });
      w.must('issue_invoice', { invoiceId, idempotencyKey: w.key('iss') });
      const total = w.store.db.prepare('SELECT total_minor FROM document WHERE workspace_id = ? AND id = ?').pluck().get(w.workspaceId, invoiceId);
      const bank = w.store.db.prepare("SELECT id FROM account WHERE workspace_id = ? AND number = '1020'").pluck().get(w.workspaceId);
      w.must('record_payment', { direction: 'incoming', date: '2027-01-05', amountMinor: total, bankAccountId: bank, allocations: [{ documentId: invoiceId, amountMinor: total }], intent: 'post_payment', idempotencyKey: w.key('p') });
    }
    w.must('contacts_anonymise', { contactId: w.contactId, confirmed: true, idempotencyKey: w.key('e') });
    assert.deepEqual(answer(), [billed ? [480000] : [], [[id, 'contact_erased', []]], billed ? 480000 : 0], `billed ${billed}`);
  }
});

test('an erased customer: a later credit note on an invoice of the year takes nothing from what a January invoice bills', () => {
  const w = book();
  const at = (day) => { w.ctx.clock.now = () => `${day}T10:00:00.000Z`; };
  setSetting(w, 'sales_orders.year_end_accrual', 'propose');
  at('2026-12-01');
  const id = confirmedOrder(w, [{ ...SERVICE, quantityMilli: 3000, unitPriceMinor: 3335 }]);
  const line = w.store.db.prepare('SELECT id FROM so_line WHERE workspace_id = ? AND sales_order_id = ?').get(w.workspaceId, id);
  const bank = w.store.db.prepare("SELECT id FROM account WHERE workspace_id = ? AND number = '1020'").pluck().get(w.workspaceId);
  const total = (doc) => w.store.db.prepare('SELECT total_minor FROM document WHERE workspace_id = ? AND id = ?').pluck().get(w.workspaceId, doc);
  const bill = (day, quantityMilli) => {
    at(day);
    const { invoiceId } = w.must('sales_order_invoice', { salesOrderId: id, lines: [{ soLineId: line.id, quantityMilli }], idempotencyKey: w.key('i') });
    w.must('issue_invoice', { invoiceId, idempotencyKey: w.key('iss') });
    return invoiceId;
  };
  const pay = (doc, direction) =>
    w.must('record_payment', { direction, date: '2027-01-05', amountMinor: total(doc), bankAccountId: bank, counterpartyKind: 'customer', counterpartyId: w.contactId, allocations: [{ documentId: doc, amountMinor: total(doc) }], intent: 'post_payment', idempotencyKey: w.key('p') });
  const december = bill('2026-12-10', 1000);
  const january = bill('2027-01-05', 2000);
  pay(december, 'incoming');
  pay(january, 'incoming');
  const cn = w.must('create_credit_note', { fromInvoiceId: december, orderEffect: 'bill_again', idempotencyKey: w.key('cn') });
  w.must('issue_credit_note', { creditNoteId: cn.document.id, idempotencyKey: w.key('icn') });
  pay(cn.document.id, 'outgoing');
  w.must('contacts_anonymise', { contactId: w.contactId, confirmed: true, idempotencyKey: w.key('e') });
  const res = propose(w);
  assert.deepEqual([res.proposals.map((p) => p.amountMinor), res.skipped], [[6670], []]);
});

test('an erased customer: the accrual made before the erasure is named on the row of the order', () => {
  const w = book();
  setSetting(w, 'sales_orders.year_end_accrual', 'propose');
  confirmedOrder(w, [SERVICE]);
  const made = w.must('accrual_create', propose(w).proposals[0].accrualCreate).accrual;
  w.must('contacts_anonymise', { contactId: w.contactId, confirmed: true, idempotencyKey: w.key('e') });
  const res = propose(w);
  assert.deepEqual([res.proposals, res.skipped.map((s) => [s.reason, s.accruals])], [[], [['contact_erased', [{ id: made.id, amountMinor: 480000, status: 'draft' }]]]]);
});
