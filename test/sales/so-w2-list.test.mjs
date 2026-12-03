/**
 * D235 W2, US-D03.32 (rows list-filter, list-columns, list-export): `sales_order_list` filters by order date,
 * Liefertermin and what is open to invoice, refuses a malformed day by name, carries Total and paid per row, exports
 * a semicolon CSV, and a saved view carries the filters; the person pref `sales_orders.columns` keeps today's two
 * columns by default; the Report Builder source `sales_orders` answers the list's own rows. Synthetic data only
 * (Atelier Feldmann GmbH, Bäckerei Moser AG, invented amounts).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book, confirmedOrder, orderOf } from './so-w0-support.mjs';
import { prefDef } from '../../dist/core/customization/prefDefs/index.js';
import { reportSourceDef } from '../../dist/core/reportbuilder/sources.js';

const LINE = { description: 'Beratung', quantityMilli: 2000, unitPriceMinor: 15000, taxCode: 'UST81' };

function seed(w) {
  const a = w.must('sales_order_create', { contactId: w.contactId, lines: [LINE], expectedOn: '2026-07-20', customerReference: 'PO;1', idempotencyKey: w.key('a') }).salesOrder.id;
  w.store.db.prepare("UPDATE sales_order SET order_date = '2026-07-01' WHERE workspace_id = ? AND id = ?").run(w.workspaceId, a);
  const b = confirmedOrder(w, [LINE]); // a free-text line delivers at confirm: open to invoice
  w.store.db.prepare("UPDATE sales_order SET order_date = '2026-07-10', expected_on = '2026-08-15' WHERE workspace_id = ? AND id = ?").run(w.workspaceId, b);
  const c = w.must('sales_order_create', { contactId: w.contactId, lines: [LINE], idempotencyKey: w.key('c') }).salesOrder.id;
  w.store.db.prepare("UPDATE sales_order SET order_date = '2026-07-15' WHERE workspace_id = ? AND id = ?").run(w.workspaceId, c);
  return { a, b, c };
}
const ids = (r) => r.salesOrders.map((o) => o.id).sort();

test('from, to, expectedBefore and toInvoice filter the list; a malformed day is invalid_input by name', () => {
  const w = book();
  const { a, b, c } = seed(w);
  assert.deepEqual(ids(w.must('sales_order_list', { from: '2026-07-05' })), [b, c].sort());
  assert.deepEqual(ids(w.must('sales_order_list', { to: '2026-07-10' })), [a, b].sort());
  assert.deepEqual(ids(w.must('sales_order_list', { from: '2026-07-10', to: '2026-07-10' })), [b]);
  assert.deepEqual(ids(w.must('sales_order_list', { expectedBefore: '2026-07-31' })), [a], 'an order without a Liefertermin is left out');
  assert.deepEqual(ids(w.must('sales_order_list', { toInvoice: true })), [b]);
  assert.deepEqual(ids(w.must('sales_order_list', { toInvoice: false })), [a, c].sort());
  for (const [field, value] of [['from', '2026-02-30'], ['to', '15.07.2026'], ['expectedBefore', 'bald'], ['toInvoice', 'ja'], ['format', 'xlsx']]) {
    const r = w.run('sales_order_list', { [field]: value });
    assert.equal(r.error, 'invalid_input', field);
    assert.equal(r.field, field);
  }
});

test('each row carries Total as the order detail computes it and paid once an issued invoice exists', () => {
  const w = book();
  const { a, b } = seed(w);
  const rows = new Map(w.must('sales_order_list', {}).salesOrders.map((o) => [o.id, o]));
  assert.equal(rows.get(a).totalMinor, orderOf(w, a).totals.grossMinor);
  assert.equal(rows.get(a).customerReference, 'PO;1');
  assert.equal(rows.get(b).paymentStatus, null, 'never paid for nothing');
  const inv = w.must('sales_order_invoice', { salesOrderId: b, idempotencyKey: w.key('i') });
  w.must('issue_invoice', { invoiceId: inv.invoiceId, idempotencyKey: w.key('iss') });
  assert.equal(new Map(w.must('sales_order_list', {}).salesOrders.map((o) => [o.id, o])).get(b).paymentStatus, 'open');
});

test('format csv exports the listed rows as a semicolon CSV with a header, quoting a semicolon', () => {
  const w = book();
  seed(w);
  const r = w.must('sales_order_list', { to: '2026-07-01', format: 'csv' });
  const lines = r.csv.split('\r\n');
  assert.equal(lines.length, 2);
  assert.equal(lines[0], 'Nummer;Status;Kunde;Bestelldatum;Liefertermin;Bestellnummer des Kunden;Währung;Total;Bezahlt;Zu fakturieren');
  assert.match(lines[1], /;Bäckerei Moser AG;2026-07-01;2026-07-20;"PO;1";CHF;\d+\.\d{2};;nein$/);
  assert.equal(r.mime, 'text/csv');
});

test('a saved view carries the new filters, and an explicit filter wins over the stored one', () => {
  const w = book();
  const { b, c } = seed(w);
  const v = w.must('create_saved_view', { entityKind: 'sales_order', name: 'Ab Mitte Juli', filters: { from: '2026-07-05' }, idempotencyKey: w.key('v') });
  const viewId = v.savedView.viewId;
  assert.deepEqual(ids(w.must('sales_order_list', { savedViewId: viewId })), [b, c].sort());
  assert.deepEqual(ids(w.must('sales_order_list', { savedViewId: viewId, from: '2026-07-12' })), [c]);
});

test('sales_orders.columns: a person pref, today two columns by default, both locales', () => {
  const d = prefDef('sales_orders.columns');
  assert.ok(d !== undefined);
  assert.equal(d.scope, 'person');
  assert.deepEqual(d.default, ['orderDate', 'expectedOn']);
  assert.equal(d.area.id, 'sales_orders');
  assert.ok(d.label.en && d.label['de-CH']);
});

test('the Report Builder source sales_orders answers the list rows and reads under read_sales', () => {
  const w = book();
  seed(w);
  const src = reportSourceDef('sales_orders');
  assert.ok(src !== undefined);
  assert.deepEqual(src.readCapabilities, ['read_sales']);
  assert.equal(src.accountingRecord, false);
  const { result, rowsKey } = src.compute(w.ctx);
  assert.equal(result.ok, true);
  assert.equal(result[rowsKey].length, 3);
  for (const f of src.fields) assert.ok(f.key in result[rowsKey][0], f.key);
});

test('the CSV neutralises a cell a spreadsheet would run as a formula (=, +, -, @, tab, CR) before quoting it', async () => {
  const { csvCell } = await import('../../dist/core/sales/salesOrders.js');
  assert.equal(csvCell('=HYPERLINK("x")'), `"'=HYPERLINK(""x"")"`);
  assert.equal(csvCell('+41 79'), "'+41 79");
  assert.equal(csvCell('-2+3'), "'-2+3");
  assert.equal(csvCell('@SUM(A1)'), "'@SUM(A1)");
  assert.equal(csvCell('\tx'), "'\tx");
  assert.equal(csvCell('\rx'), `"'\rx"`);
  assert.equal(csvCell('Bäckerei Moser AG'), 'Bäckerei Moser AG');
  const w = book();
  w.store.db.prepare("UPDATE contact SET name = '=cmd|calc' WHERE workspace_id = ? AND id = ?").run(w.workspaceId, w.contactId);
  w.must('sales_order_create', { contactId: w.contactId, lines: [LINE], idempotencyKey: w.key('x') });
  assert.match(w.must('sales_order_list', { format: 'csv' }).csv.split('\r\n')[1], /;'=cmd\|calc;/);
});
