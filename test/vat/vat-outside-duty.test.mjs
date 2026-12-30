// @ts-nocheck
/**
 * 1.0.0-beta.11.2: no invoice shows VAT and no supplier bill deducts it for a supply of a day on which the company bears none (MWSTG Art. 27
 * Abs. 1, Art. 28 Abs. 1). The refusal names every line and writes nothing; what was booked before is still taken back as it was booked.
 * Every name and figure is invented.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction, wiredContext } from '../../dist/api/registry.js';
import { runGoverned } from '../../dist/api/agent-gate.js';
import { fixedClock } from '../../dist/core/clock.js';
import { recurringAttentionProvider } from '../../dist/core/recurring/attentionProvider.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const EFF = { method: 'effektiv', timing: 'soll', registered: true };
const NONE = { method: 'none', timing: 'soll', registered: false };
const FROM_JANUARY = { methodChange: { validFrom: '2027-01-01' } };
let n = 0;
const key = () => `vod-${(n += 1)}`;

/** A book on 20.12.2026. `says` null: nobody answered whether the company is liable. */
function book(says, deps = freshDeps()) {
  deps.actor = 'studio';
  const db = deps.store.db;
  const b = { deps, db, at: (day) => (deps.clock = fixedClock(`${day}T09:00:00.000Z`)) };
  b.at('2026-12-20');
  b.workspaceId = mintWorkspace(deps, `Muster Atelier ${key()}`, key()).workspaceId;
  b.run = (name, input = {}) => getAction(name).run(deps, { workspaceId: b.workspaceId, idempotencyKey: key(), ...input });
  b.must = (name, input) => {
    const r = b.run(name, input);
    assert.equal(r.ok, true, `${name}: ${JSON.stringify(r)}`);
    return r;
  };
  if (says !== null) b.must('vat_configure', says);
  b.must('vat_seed_defaults');
  b.acc = (number) => b.must('list_accounts').accounts.find((a) => a.number === number).id;
  b.customer = b.must('create_contact', { partyRole: 'customer', name: 'Gärtnerei Lindenhof' }).contact.id;
  b.vendor = b.must('create_contact', { partyRole: 'vendor', name: 'Holz Muster AG' }).contact.id;
  b.item = b.must('create_item', { sku: key(), name: 'Eichenbrett', defaultUnitPriceMinor: 10000, defaultTaxCode: 'UST81', trackStock: true }).item.id;
  b.location = b.must('stock_location_upsert', { name: 'Lager' }).location.id;
  b.must('inventory_move', { itemId: b.item, locationId: b.location, qty: 50, movementType: 'receipt', unitCostMinor: 2000, effectiveDate: '2026-12-01' });
  b.moved = (number) => db.prepare('SELECT COALESCE(SUM(l.base_credit_minor - l.base_debit_minor), 0) AS v FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id JOIN account a ON a.id = l.account_id WHERE e.workspace_id = ? AND a.number = ?').get(b.workspaceId, number).v;
  b.vat = () => [b.moved('2200'), 0 - b.moved('1170') - b.moved('1171')];
  /** Every row of the company in the tables an issue or a post writes, as one text. */
  b.rows = () => JSON.stringify(['document', 'document_line', 'journal_entry', 'vendor_bill', 'so_line', 'so_line_invoice', 'document_status_history'].map((t) => db.prepare(`SELECT * FROM ${t} WHERE workspace_id = ? ORDER BY rowid`).all(b.workspaceId)));
  b.draft = (lines, more = {}) => b.must('create_document', { type: 'invoice', contactId: b.customer, lines: lines.map((l) => ({ description: 'Beratung', quantityMilli: 1000, unitPriceMinor: 10000, ...l })), ...more }).document.id;
  b.issue = (invoiceId, more = {}) => b.run('issue_invoice', { invoiceId, ...more });
  b.doc = (id) => ({ ...db.prepare('SELECT status, number, total_minor AS total, tax_minor AS tax FROM document WHERE workspace_id = ? AND id = ?').get(b.workspaceId, id) });
  b.recode = (id, taxCode, only = () => true) => {
    const lines = b.must('get_document', { documentId: id }).lines.map((l) => ({ id: l.id, itemId: l.itemId, description: l.description, quantityMilli: l.quantityMilli, unitPriceMinor: l.unitPriceMinor, supplyDate: l.supplyDate, taxCode: only(l) ? taxCode : l.taxCode }));
    b.must('update_document', { documentId: id, patch: { lines } });
  };
  b.bill = (more = {}) => ({ vendorId: b.vendor, billDate: '2026-12-10', dueDate: '2027-01-10', amountMinor: 10810, amountIsGross: true, taxCode: 'VST-M', expenseAccountId: b.acc('4200'), vendorReference: key(), ...more });
  b.order = (qty = 1, lines = []) => {
    const id = b.must('sales_order_create', { contactId: b.customer, lines: [{ itemId: b.item, quantityMilli: qty * 1000, unitPriceMinor: 10000, taxCode: 'UST81' }, ...lines] }).salesOrder.id;
    b.must('sales_order_confirm', { salesOrderId: id });
    return id;
  };
  b.deliver = (id, qty) => {
    const soLineId = b.must('sales_order_get', { salesOrderId: id }).lines[0].id;
    const note = b.must('delivery_note_create', { salesOrderId: id, locationId: b.location, lines: [{ soLineId, qty: qty * 1000 }] });
    b.must('delivery_note_issue', { deliveryNoteId: note.deliveryNote?.id ?? note.deliveryNoteId });
  };
  return b;
}

const undue = (r) => [r.error, r.positions, r.lines?.map((l) => [l.taxCode, l.day])];

test('an invoice with VAT of a company that is not liable is refused: every line is named and nothing is written', () => {
  const b = book(NONE);
  const id = b.draft([{ taxCode: 'UST81' }, { taxCode: 'none' }, { taxCode: 'UST26', supplyDate: '2026-11-30' }, { taxCode: 'EXPORT0' }, {}]);
  const before = b.rows();
  const one = key();
  const r = b.issue(id, { idempotencyKey: one });
  assert.deepEqual(undue(r), ['vat_outside_duty', [1, 3], [['UST81', '2026-12-20'], ['UST26', '2026-11-30']]]);
  assert.match(r.hint, /take the code off the article/);
  assert.equal(b.rows(), before);
  // The refusal is not kept under the key: the corrected invoice goes out with the very same call.
  b.recode(id, 'none', (l) => l.taxCode !== 'EXPORT0');
  assert.equal(b.issue(id, { idempotencyKey: one }).ok, true);
  assert.deepEqual([b.doc(id).total, b.doc(id).tax, b.vat()], [50000, 0, [0, 0]]);
});

test('the day of the supply decides, on both sides of a change; a book that never answered is left as it was', () => {
  for (const [says, change, free, taxed] of [[NONE, { ...EFF, ...FROM_JANUARY }, '2026-12-31', '2027-01-01'], [EFF, { ...NONE, ...FROM_JANUARY }, '2027-01-01', '2026-12-31']]) {
    const b = book(says);
    b.must('vat_configure', change);
    b.at('2027-01-15');
    assert.deepEqual(undue(b.issue(b.draft([{ taxCode: 'UST81', supplyDate: free }]))), ['vat_outside_duty', [1], [['UST81', free]]]);
    assert.deepEqual(undue(b.issue(b.draft([{ taxCode: 'UST81' }], { supplyDate: free }))), ['vat_outside_duty', [1], [['UST81', free]]]);
    const ok = b.draft([{ taxCode: 'UST81', supplyDate: taxed }]);
    assert.equal(b.issue(ok).ok, true);
    assert.deepEqual([b.doc(ok).total, b.vat()], [10810, [810, 0]]);
    // The way out holds for both ways to say «no VAT», the Studio's empty code included, also once the company is liable.
    for (const off of ['none', null]) {
      const out = b.draft([{ taxCode: off, supplyDate: free }]);
      assert.equal(b.issue(out).ok, true, `${free} ${off}`);
      assert.deepEqual([b.doc(out).total, b.doc(out).tax], [10000, 0]);
    }
    // A liable day still asks for its code.
    if (says === NONE) assert.equal(b.issue(b.draft([{ taxCode: null, supplyDate: taxed }])).error, 'needs_tax_code');
  }
  const b = book(null);
  const id = b.draft([{ taxCode: 'UST81' }]);
  assert.equal(b.issue(id).ok, true);
  assert.equal(b.must('record_expense', b.bill()).ok, true);
  assert.deepEqual([b.doc(id).total, b.vat()], [10810, [810, 810]]);
});
/**
 * The known limit of this release: a charge billed in part without a code. The plan counts it per code and cannot place that part, so the next
 * invoice is refused by name and nothing is written, never issued with the rest of the charge left out in silence.
 */
const partlyBilled = (b, id) => {
  const before = b.rows();
  const r = b.issue(id);
  assert.deepEqual([r.error, r.deviations[0].field, r.deviations[0].taxCode ?? 'none'], ['order_line_differs', 'chargeAllocation', 'none']);
  assert.equal(b.rows(), before);
};

test('an invoice from an order: refused with its code, issued without a reason once the code is off, with its shipping; shipping billed in part stops the next', () => {
  for (const billedOn of ['first_invoice', 'each_invoice']) {
    for (const off of ['none', null]) {
      const b = book(NONE);
      b.must('settings_set', { key: 'sales_orders.shipping_billed_on', value: billedOn });
      const order = b.order(4, [{ description: 'Versand', quantityMilli: 1000, unitPriceMinor: 2000, ancillary: true }]);
      let billed = 0;
      for (const qty of [1, 3]) {
        b.deliver(order, qty);
        const id = b.must('sales_order_invoice', { salesOrderId: order }).invoiceId;
        if (billedOn === 'each_invoice' && qty === 3) {
          partlyBilled(b, id);
          continue;
        }
        assert.equal(b.issue(id).error, 'vat_outside_duty');
        b.recode(id, off);
        const r = b.issue(id);
        assert.equal(r.ok, true, `${billedOn}: ${JSON.stringify(r)}`);
        billed += b.doc(id).total;
      }
      assert.deepEqual([billed, b.vat()], [billedOn === 'each_invoice' ? 10500 : 42000, [0, 0]], billedOn);
    }
  }
});

test('an order of a company that left the VAT: the delivery after it bills without VAT and without a reason, a service without a day asks', () => {
  const b = book(EFF);
  const order = b.order(2);
  const service = b.must('sales_order_create', { contactId: b.customer, lines: [{ description: 'Montage', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' }] }).salesOrder.id;
  b.must('sales_order_confirm', { salesOrderId: service });
  b.deliver(order, 1);
  b.must('vat_configure', { ...NONE, ...FROM_JANUARY });
  b.at('2027-01-05');
  const before = b.must('sales_order_invoice', { salesOrderId: order }).invoiceId;
  assert.equal(b.issue(before).ok, true, 'delivered in December: with VAT');
  assert.equal(b.doc(before).total, 10810);
  b.deliver(order, 1);
  const after = b.must('sales_order_invoice', { salesOrderId: order }).invoiceId;
  assert.deepEqual(undue(b.issue(after)), ['vat_outside_duty', [1], [['UST81', '2027-01-05']]]);
  b.recode(after, 'none');
  assert.equal(b.issue(after).ok, true);
  assert.equal(b.doc(after).total, 10000);
  const asked = b.must('sales_order_invoice', { salesOrderId: service }).invoiceId;
  b.recode(asked, 'none');
  assert.equal(b.issue(asked).error, 'order_line_differs', 'nobody said when the service was made: a reason is asked for');
  // While the company is liable, leaving the code of the order off still needs a reason.
  const c = book(EFF);
  const sold = c.order(1);
  c.deliver(sold, 1);
  const bare = c.must('sales_order_invoice', { salesOrderId: sold }).invoiceId;
  c.recode(bare, 'none');
  assert.equal(c.issue(bare).error, 'order_line_differs');
});

const SHIP = { description: 'Versand', quantityMilli: 1000, unitPriceMinor: 2000, ancillary: true };
const JOINS = { ...EFF, ...FROM_JANUARY };
const LEAVES = { ...NONE, ...FROM_JANUARY };
/** Invoice what is delivered, supplied on `day` as the editor's date states it; `free`: without duty, so the codes come off. */
const billNow = (b, order, day, free) => {
  const id = b.must('sales_order_invoice', { salesOrderId: order }).invoiceId;
  b.must('update_document', { documentId: id, patch: { supplyDate: day } });
  if (free) {
    assert.equal(b.issue(id).error, 'vat_outside_duty');
    b.recode(id, null);
  }
  const r = b.issue(id);
  assert.equal(r.ok, true, JSON.stringify(r));
  return [b.doc(id).total, b.doc(id).tax];
};
/** Take the codes off as the message says, then issue. */
const billed = (b, id) => {
  b.recode(id, null);
  const r = b.issue(id);
  assert.equal(r.ok, true, JSON.stringify(r));
};

test('the shipping of a liable supply keeps its VAT when a company that joins bills it ahead', () => {
  const b = book(NONE);
  b.must('vat_configure', JOINS);
  const order = b.must('sales_order_create', { contactId: b.customer, supplyDate: '2027-01-05', lines: [{ description: 'Montage', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' }, { ...SHIP, unitPriceMinor: 50000 }] }).salesOrder.id;
  b.must('sales_order_confirm', { salesOrderId: order });
  const id = b.must('sales_order_invoice', { salesOrderId: order }).invoiceId;
  assert.deepEqual(b.must('get_document', { documentId: id }).lines.map((l) => l.taxCode), ['UST81', 'UST81']);
  // The code off without a day: the order states January, so this is a departure, for the shipping alone too.
  b.recode(id, null);
  assert.equal(b.issue(id).error, 'order_line_differs');
  const undated = b.must('get_document', { documentId: id }).lines.map((l) => ({ id: l.id, description: l.description, quantityMilli: l.quantityMilli, unitPriceMinor: l.unitPriceMinor, taxCode: null, supplyDate: null }));
  b.must('update_document', { documentId: id, patch: { supplyDate: null, lines: undated } });
  assert.equal(b.issue(id).error, 'order_line_differs', 'the order names the day where the invoice does not');
  b.recode(id, 'UST81');
  b.recode(id, null, (l) => l.description === 'Versand');
  assert.equal(b.issue(id).error, 'order_line_differs');
  b.recode(id, 'UST81');
  b.must('update_document', { documentId: id, patch: { supplyDate: '2027-01-05' } });
  assert.equal(b.issue(id).ok, true);
  assert.deepEqual([b.doc(id).total, b.vat()[0]], [64860, 4860]);
});

test('an order with shipping across the change bills every part once, each with the VAT of its day, and without a reason (first_invoice)', () => {
  for (const [says, change, split] of [[NONE, JOINS, ['free', 'taxed']], [EFF, LEAVES, ['taxed', 'free']]]) {
    for (const mode of ['first_invoice', 'each_invoice']) {
      for (const early of [true, false]) {
        const b = book(says);
        b.must('settings_set', { key: 'sales_orders.shipping_billed_on', value: mode });
        const order = b.order(2, [{ description: 'Buch', quantityMilli: 1000, unitPriceMinor: 3333, taxCode: 'UST26' }, SHIP]);
        b.must('vat_configure', change);
        b.at('2026-12-28');
        b.deliver(order, 1);
        // The December part is billed in December, or only in January.
        if (!early) b.at('2027-01-05');
        const label = `${says.method} ${mode} ${early}`;
        const first = billNow(b, order, '2026-12-28', split[0] === 'free');
        b.at('2027-01-08');
        b.deliver(order, 1);
        if (mode === 'each_invoice' && split[0] === 'free') {
          partlyBilled(b, b.must('sales_order_invoice', { salesOrderId: order }).invoiceId);
          continue;
        }
        const second = billNow(b, order, '2027-01-08', split[1] === 'free');
        const net = first[0] - first[1] + second[0] - second[1];
        assert.equal(net, 25333, `${label}: the goods and the whole shipping, once`);
        assert.deepEqual([first[1] > 0, second[1] > 0], split.map((s) => s === 'taxed'), label);
        assert.equal(b.vat()[0], first[1] + second[1], label);
        assert.equal(b.run('sales_order_invoice', { salesOrderId: order }).error, 'nothing_to_invoice', label);
      }
    }
  }
});

test('one invoice over both sides of a change: the shipping goes with the taxed goods, and only the free line loses its code', () => {
  for (const [says, change, free] of [[NONE, JOINS, 1], [EFF, LEAVES, 2]]) {
    for (const mode of ['first_invoice', 'each_invoice']) {
      const b = book(says);
      b.must('settings_set', { key: 'sales_orders.shipping_billed_on', value: mode });
      b.must('vat_configure', change);
      const order = b.order(2, [SHIP]);
      b.at('2026-12-28');
      b.deliver(order, 1);
      b.at('2027-01-05');
      b.deliver(order, 1);
      const id = b.must('sales_order_invoice', { salesOrderId: order }).invoiceId;
      const refused = b.issue(id);
      assert.deepEqual([refused.error, refused.positions], ['vat_outside_duty', [free]], `${says.method} ${mode}`);
      b.recode(id, null, (l) => l.position === free || l.description === 'Versand');
      assert.equal(b.issue(id).error, 'order_line_differs', 'the shipping of a taxed line keeps its code');
      b.recode(id, 'UST81');
      b.recode(id, null, (l) => l.position === free);
      const r = b.issue(id);
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.deepEqual([b.doc(id).total, b.doc(id).tax], [22972, 972]);
    }
  }
});

test('an order with a coded and an uncoded goods line and shipping bills on after its first invoice', () => {
  for (const change of [null, JOINS]) {
    const b = book(NONE);
    if (change !== null) b.must('vat_configure', change);
    const order = b.order(2, [{ description: 'Montage', quantityMilli: 1000, unitPriceMinor: 5000 }, SHIP]);
    b.at('2026-12-28');
    b.deliver(order, 1);
    assert.deepEqual(billNow(b, order, '2026-12-28', true), [17000, 0]);
    b.at('2027-01-08');
    b.deliver(order, 1);
    assert.deepEqual(billNow(b, order, '2027-01-08', change === null), change === null ? [10000, 0] : [10810, 810]);
  }
});

test('a part credited in between is billed again with the rest, and the shipping adds up to the Rappen', () => {
  const b = book(NONE);
  b.must('vat_configure', JOINS);
  const order = b.order(3, [{ ...SHIP, unitPriceMinor: 1999 }]);
  const parts = [];
  b.at('2026-12-28');
  for (let i = 0; i < 2; i += 1) {
    b.deliver(order, 1);
    parts.push(b.must('sales_order_invoice', { salesOrderId: order }).invoiceId);
    billed(b, parts[i]);
  }
  const lines = b.db.prepare('SELECT l.so_line_id AS soLineId, d.position, d.quantity_milli AS quantityMilli FROM so_line_invoice l JOIN document_line d ON d.id = l.invoice_line_id WHERE l.workspace_id = ? AND l.invoice_id = ?').all(b.workspaceId, parts[0]).map((r) => ({ ...r }));
  const credit = b.must('create_credit_note', { fromInvoiceId: parts[0], reason: 'Falscher Empfänger', mode: 'partial', lines });
  const creditId = credit.creditNoteId ?? credit.document.id;
  assert.equal(b.run('issue_credit_note', { creditNoteId: creditId }).ok, true);
  parts.push(b.must('sales_order_invoice', { salesOrderId: order }).invoiceId);
  billed(b, parts[2]);
  b.at('2027-01-08');
  b.deliver(order, 1);
  parts.push(b.must('sales_order_invoice', { salesOrderId: order }).invoiceId);
  const last = b.issue(parts[3]);
  assert.equal(last.ok, true, JSON.stringify(last));
  const net = parts.reduce((n, id) => n + b.doc(id).total - b.doc(id).tax, 0) - b.doc(creditId).total;
  assert.equal(net, 31999);
});

test('shipping left without VAT on a liable day is not counted as rightly billed: the next invoice still reports it', () => {
  const b = book(NONE);
  b.must('vat_configure', JOINS);
  const order = b.order(2, [SHIP]);
  b.at('2027-01-05');
  b.deliver(order, 1);
  const id = b.must('sales_order_invoice', { salesOrderId: order }).invoiceId;
  b.recode(id, 'none', (l) => l.description === 'Versand');
  assert.equal(b.issue(id).error, 'order_line_differs');
  assert.equal(b.issue(id, { overrideReason: 'Versand geschenkt' }).ok, true);
  b.deliver(order, 1);
  const next = b.issue(b.must('sales_order_invoice', { salesOrderId: order }).invoiceId);
  assert.deepEqual([next.error, next.deviations.map((d) => d.field)], ['order_line_differs', ['chargeAllocation']]);
});

test('a liable company: shipping billed under another code is still reported on the next invoice', () => {
  const b = book(EFF);
  const order = b.order(2, [SHIP]);
  b.deliver(order, 1);
  const id = b.must('sales_order_invoice', { salesOrderId: order }).invoiceId;
  b.recode(id, 'UST26', (l) => l.description === 'Versand');
  assert.equal(b.issue(id, { overrideReason: 'Versand zum reduzierten Satz' }).ok, true);
  b.deliver(order, 1);
  const next = b.issue(b.must('sales_order_invoice', { salesOrderId: order }).invoiceId);
  assert.deepEqual([next.error, next.deviations.map((d) => [d.field, d.taxCode])], ['order_line_differs', [['chargeAllocation', 'UST26']]]);
});

test('a company that never was liable bills a service without any date, and an order without codes, as before', () => {
  const b = book(NONE);
  b.must('settings_set', { key: 'sales_orders.shipping_billed_on', value: 'each_invoice' });
  const service = b.must('sales_order_create', { contactId: b.customer, lines: [{ description: 'Montage', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' }] }).salesOrder.id;
  b.must('sales_order_confirm', { salesOrderId: service });
  const id = b.must('sales_order_invoice', { salesOrderId: service }).invoiceId;
  b.recode(id, null);
  assert.equal(b.issue(id).ok, true);
  const bare = b.must('sales_order_create', { contactId: b.customer, lines: [{ itemId: b.item, quantityMilli: 3000, unitPriceMinor: 10000, taxCode: 'none' }, SHIP] }).salesOrder.id;
  b.must('sales_order_confirm', { salesOrderId: bare });
  let total = 0;
  for (const qty of [1, 1, 1]) {
    b.deliver(bare, qty);
    const part = b.must('sales_order_invoice', { salesOrderId: bare }).invoiceId;
    const r = b.issue(part);
    assert.equal(r.ok, true, JSON.stringify(r));
    total += b.doc(part).total;
  }
  assert.equal(total, 32000);
});

test('a service period that reaches a liable day is never billed without VAT in silence', () => {
  const b = book(NONE);
  b.must('vat_configure', JOINS);
  const span = { supplyDate: '2026-12-15', supplyPeriodEnd: '2027-01-31' };
  b.at('2027-02-01');
  assert.equal(b.issue(b.draft([{ taxCode: 'UST81', ...span }])).error, 'vat_outside_duty');
  assert.equal(b.issue(b.draft([{ taxCode: null, ...span }])).error, 'needs_tax_code');
  const split = b.draft([{ taxCode: null, supplyDate: '2026-12-15', supplyPeriodEnd: '2026-12-31' }, { taxCode: 'UST81', supplyDate: '2027-01-01', supplyPeriodEnd: '2027-01-31' }]);
  assert.equal(b.issue(split).ok, true);
  assert.deepEqual([b.doc(split).total, b.vat()[0]], [20810, 810]);
  const order = b.must('sales_order_create', { contactId: b.customer, lines: [{ description: 'Wartung', quantityMilli: 1000, unitPriceMinor: 120000, taxCode: 'UST81', supplyDate: '2026-12-31', supplyPeriodEnd: '2027-12-30' }] }).salesOrder.id;
  b.must('sales_order_confirm', { salesOrderId: order });
  const id = b.must('sales_order_invoice', { salesOrderId: order }).invoiceId;
  const l = b.must('get_document', { documentId: id }).lines[0];
  b.must('update_document', { documentId: id, patch: { lines: [{ id: l.id, description: l.description, quantityMilli: 1000, unitPriceMinor: 120000, taxCode: null, supplyDate: '2026-12-31', supplyPeriodEnd: '2027-12-30' }] } });
  assert.equal(b.issue(id).error, 'order_line_differs');
  // The invoice names no day at all: the order line's own day and period end count.
  b.must('update_document', { documentId: id, patch: { lines: [{ id: l.id, description: l.description, quantityMilli: 1000, unitPriceMinor: 120000, taxCode: null, supplyDate: null, supplyPeriodEnd: null }] } });
  assert.equal(b.issue(id).error, 'order_line_differs');
});

test('another code than the order names is still a departure, also for a company without VAT', () => {
  const b = book(NONE);
  const order = b.order(1);
  b.deliver(order, 1);
  const id = b.must('sales_order_invoice', { salesOrderId: order }).invoiceId;
  b.recode(id, 'EXPORT0');
  assert.equal(b.issue(id).error, 'order_line_differs');
});

test('a booked bill takes no input VAT by a correction either, and an agent is refused before it proposes one', () => {
  const b = book(NONE);
  const id = b.must('record_expense', b.bill({ taxCode: 'none' })).vendorBillId;
  assert.deepEqual(undue(b.run('correct_vendor_bill_vat', { vendorBillId: id, taxCode: 'VST-M' })), ['vat_outside_duty', [1], [['VST-M', '2026-12-10']]]);
  assert.deepEqual(b.vat(), [0, 0]);
  const wrong = book(null);
  const booked = wrong.must('record_expense', wrong.bill()).vendorBillId;
  wrong.must('vat_configure', NONE);
  assert.equal(wrong.run('correct_vendor_bill_vat', { vendorBillId: booked, taxCode: 'none' }).ok, true);
  assert.deepEqual(wrong.vat(), [0, 0]);
  const asked = runGoverned({ ...b.deps, actor: 'agent' }, getAction('record_expense'), { workspaceId: b.workspaceId, idempotencyKey: key(), ...b.bill() });
  assert.equal(asked.error, 'vat_outside_duty', JSON.stringify(asked).slice(0, 200));
  assert.equal(b.db.prepare('SELECT COUNT(*) AS n FROM agent_action WHERE workspace_id = ?').get(b.workspaceId).n, 0);
});

test('a Serie that bills by itself: the run fails by name, its draft stays, a Pendenz shows it, and nothing is billed twice', () => {
  const b = book(NONE);
  const s = b.must('create_recurring_schedule', { contactId: b.customer, name: 'Gartenpflege', lines: [{ description: 'Gartenpflege', unitPriceMinor: 42000, taxCode: 'UST81' }], interval: 'monthly', anchorDate: '2027-01-01' }).schedule;
  b.db.prepare('UPDATE recurring_schedule SET auto_issue = 1 WHERE workspace_id = ? AND id = ?').run(b.workspaceId, s.id);
  b.at('2027-01-02');
  b.must('run_due_recurring');
  b.must('run_due_recurring');
  const runs = b.db.prepare('SELECT DISTINCT outcome, error FROM recurring_run_log WHERE workspace_id = ? AND schedule_id = ?').all(b.workspaceId, s.id).map((r) => ({ ...r }));
  assert.deepEqual(runs, [{ outcome: 'failed', error: 'vat_outside_duty' }]);
  const invoices = () => b.db.prepare("SELECT id, status FROM document WHERE workspace_id = ? AND type = 'invoice'").all(b.workspaceId);
  assert.deepEqual(invoices().map((d) => d.status), ['draft']);
  assert.deepEqual([b.vat(), b.moved('1100')], [[0, 0], 0]);
  const shown = recurringAttentionProvider.list(wiredContext(b.deps, b.workspaceId), { limit: 20 });
  assert.deepEqual(shown.map((i) => i.titleParams.code), ['vat_outside_duty']);
  // The draft is corrected and issued by hand; the next run settles the period and bills it no second time.
  const id = invoices()[0].id;
  b.recode(id, 'none');
  assert.equal(b.issue(id).ok, true);
  b.must('run_due_recurring');
  assert.deepEqual([invoices().map((d) => d.status), 0 - b.moved('1100'), b.vat()], [['issued'], 42000, [0, 0]]);
});

test('a supplier bill with input VAT, Bezugsteuer or Einfuhrsteuer is refused on every road and writes nothing', () => {
  const b = book(NONE);
  const plain = b.must('create_vendor_bill', b.bill()).vendorBillId;
  const lined = b.must('create_vendor_bill', { ...b.bill({ amountMinor: undefined, taxCode: undefined, expenseAccountId: undefined }), lines: [{ text: 'Miete', amountMinor: 5000, taxCode: 'none', accountId: b.acc('6000') }, { text: 'Holz', amountMinor: 10810, taxCode: 'VST-M', accountId: b.acc('4200') }] }).vendorBillId;
  const before = b.rows();
  assert.deepEqual(undue(b.run('post_vendor_bill', { vendorBillId: plain })), ['vat_outside_duty', [1], [['VST-M', '2026-12-10']]]);
  assert.deepEqual(undue(b.run('post_vendor_bill', { vendorBillId: lined })), ['vat_outside_duty', [2], [['VST-M', '2026-12-10']]]);
  for (const taxCode of ['VST-M', 'VST-I', 'BEZUG', 'IMPORT']) assert.equal(b.run('record_expense', b.bill({ taxCode })).error, 'vat_outside_duty', taxCode);
  assert.equal(b.rows(), before);
  const free = b.must('record_expense', b.bill({ taxCode: 'none' }));
  assert.equal(free.ok, true);
  assert.deepEqual([0 - b.moved('4200'), b.moved('2000'), b.vat()], [10810, 10810, [0, 0]]);
});

test('a recurring supplier bill that posts by itself says which period was refused, and offers it again', () => {
  const b = book(NONE);
  b.must('settings_set', { key: 'bills.recurring_mode', value: 'post' });
  const s = b.must('create_bill_series', { vendorId: b.vendor, title: 'Miete Werkstatt', amountMinor: 10810, taxCode: 'VST-I', expenseAccountId: b.acc('6000'), cadence: 'monthly', startDate: '2026-12-01', dueDays: 30 });
  const first = b.must('run_due_bill_series');
  assert.deepEqual([first.made, first.refused.map((r) => r.error)], [[], ['vat_outside_duty']]);
  assert.deepEqual(b.must('run_due_bill_series').refused.length, 1, 'the period is not lost');
  assert.deepEqual([b.vat(), b.moved('2000')], [[0, 0], 0]);
  assert.ok(s.ok);
});

test('what was booked with VAT before is taken back with it: credit note, part credit, cancellation, void, supplier credit', () => {
  // Two ways to old VAT in the books: nobody had answered yet, or the company was liable then and has left.
  for (const [was, now, on] of [[null, NONE, '2026-12-21'], [EFF, { ...NONE, ...FROM_JANUARY }, '2027-01-05']]) {
    const b = book(was);
    const sold = [0, 1, 2].map(() => b.draft([{ taxCode: 'UST81' }, { taxCode: 'UST26' }]));
    for (const id of sold) assert.equal(b.issue(id).ok, true);
    const bought = [0, 1].map(() => b.must('record_expense', b.bill()).vendorBillId);
    assert.deepEqual(b.vat(), [3 * 1070, 2 * 810]);
    b.must('vat_configure', now);
    b.at(on);
    // The whole invoice.
    const whole = b.must('create_credit_note', { fromInvoiceId: sold[0], reason: 'Ohne MWST neu' });
    const wholeId = whole.creditNoteId ?? whole.document.id;
    assert.equal(b.run('issue_credit_note', { creditNoteId: wholeId }).ok, true);
    assert.deepEqual([b.doc(wholeId).total, b.doc(wholeId).tax, b.vat()[0]], [21070, 1070, 2 * 1070]);
    // A part of another: its second line.
    const part = b.must('create_credit_note', { fromInvoiceId: sold[2], reason: 'Nachlass', mode: 'partial', lines: [{ position: 2 }] });
    assert.equal(b.run('issue_credit_note', { creditNoteId: part.creditNoteId ?? part.document.id }).ok, true);
    assert.equal(b.vat()[0], 2 * 1070 - 260);
    // A cancellation.
    const cancelled = b.run('transition_document', { documentId: sold[1], to: 'cancelled' });
    assert.equal(cancelled.ok, true, JSON.stringify(cancelled));
    assert.equal(b.vat()[0], 1070 - 260);
    // Supplier bills: a void, and a credit of the supplier for the whole bill.
    assert.equal(b.run('void_vendor_bill', { vendorBillId: bought[0], reason: 'Doppelt', date: on }).ok, true);
    assert.equal(b.vat()[1], 810);
    const credit = b.must('create_vendor_credit', { creditDate: on, amountMinor: 10810, correctsBillId: bought[1] });
    const posted = b.run('post_vendor_credit', { vendorCreditId: credit.vendorCreditId });
    assert.equal(posted.ok, true, JSON.stringify(posted));
    assert.deepEqual([b.vat()[1], b.moved('2000')], [0, 0]);
  }
});

test('the answer of one company decides nothing for another in the same file', () => {
  const free = book(NONE);
  const liable = book(EFF, free.deps);
  const id = liable.draft([{ taxCode: 'UST81' }]);
  assert.equal(liable.issue(id).ok, true);
  assert.equal(liable.must('record_expense', liable.bill()).ok, true);
  assert.deepEqual([liable.doc(id).total, liable.vat()], [10810, [810, 810]]);
  assert.equal(free.issue(free.draft([{ taxCode: 'UST81' }])).error, 'vat_outside_duty');
  assert.deepEqual(free.vat(), [0, 0]);
  // The other way round, the answer of the first company in the file read for neither.
  const silent = book(null);
  const second = book(NONE, silent.deps);
  assert.equal(second.issue(second.draft([{ taxCode: 'UST81' }])).error, 'vat_outside_duty');
  assert.equal(silent.issue(silent.draft([{ taxCode: 'UST81' }])).ok, true);
});
