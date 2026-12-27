// D236 Einkauf, supplier slice: ek-io-export, ek-io-import, ek-ana-price-trend, ek-ana-thresholds, ek-ana-liquidity.
//
// Export: orders, lines, receipts and open quantities as Swiss CSV, tenant-fenced. Import: preview writes
// nothing, apply is refused while off, one refused order applies nothing, the same file twice adds nothing,
// a `mapping` renames source columns. The item price trend reads orders and price rows per supplier. The
// analytics thresholds default to the former constants. Open orders reach the liquidity plan only when the
// setting says so.
//
// SYNTHETIC BY CONSTRUCTION: every supplier, item and amount is invented.

import test from 'node:test';
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { makeContext } from '../../dist/core/context.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { createWorkspace } from '../../dist/core/setup/index.js';
import { createItem, createContact } from '../../dist/core/sales/index.js';
import { poUpsert, poSend } from '../../dist/core/purchase/purchaseOrders.js';
import { makePeriodPort } from '../../dist/core/ledger/index.js';
import { poExport, poImport } from '../../dist/core/purchase/poIo.js';
import { supplierPriceUpsert } from '../../dist/core/purchase/supplierPriceIo.js';
import { purchaseCommitmentFlows } from '../../dist/core/purchase/purchaseCommitmentFlows.js';
import { procurementItemPriceTrend, ANOMALY_DEFAULTS } from '../../dist/core/procurement/index.js';
import { settingsSet, getSetting } from '../../dist/core/settings/settings.js';

const AT = '2026-06-15T08:00:00.000Z';

function must(result, label) {
  assert.equal(result.ok, true, `${label} should succeed: ${JSON.stringify(result)}`);
  return result;
}

let k = 0;
const key = () => `k-${(k += 1)}`;

function world() {
  const clock = fixedClock(AT);
  const ids = sequenceIdGen();
  const store = new SqliteStore({ clock });
  const deps = { store, clock, ids };
  const mk = (name) => {
    const workspaceId = createWorkspace(deps, { name }).workspaceId;
    return makeContext(store, { workspaceId, actor: 'user_1', clock, ids, periods: makePeriodPort({ store, workspaceId }) });
  };
  const ctx = mk('Muster Handel AG');
  const other = mk('Andere GmbH');
  const v = must(createContact(ctx, { partyRole: 'vendor', name: 'Alpha Werkzeug AG', idempotencyKey: 'v' }), 'v').contact.id;
  const item = must(createItem(ctx, { name: 'Schraube M6', sku: 'SCH-6', defaultUnitPriceMinor: 90, idempotencyKey: 'i' }), 'i').item.id;
  return { ctx, other, store, v, item };
}

const poCount = (w, ctx = w.ctx) => w.store.db.prepare('SELECT COUNT(*) AS n FROM purchase_order WHERE workspace_id = ?').get(ctx.workspaceId).n;

function sent(w, qty, price) {
  const po = must(poUpsert(w.ctx, { supplierContactId: w.v, lines: [{ itemId: w.item, qty, unitPriceRappen: price, taxCode: null }], idempotencyKey: key() }), 'po');
  must(poSend(w.ctx, { poId: po.poId, idempotencyKey: key() }), 'send');
  return po.poId;
}

test('ek-io-export: orders, lines and open quantities as CSV, fenced to the workspace', () => {
  const w = world();
  sent(w, 4, 1250);
  const orders = must(poExport(w.ctx, {}), 'orders');
  assert.equal(orders.table, 'orders');
  assert.equal(orders.rowCount, 1);
  assert.match(orders.csv, /^Bestellung;Lieferant;Status/);
  assert.match(orders.csv, /Alpha Werkzeug AG;sent/);
  const lines = must(poExport(w.ctx, { table: 'lines' }), 'lines');
  assert.match(lines.csv, /SCH-6;Schraube M6;4;12,50;CHF;;0;0;4/);
  assert.equal(must(poExport(w.ctx, { table: 'open' }), 'open').rowCount, 1);
  assert.equal(must(poExport(w.ctx, { table: 'receipts' }), 'receipts').rowCount, 0);
  assert.equal(poExport(w.ctx, { table: 'x' }).error, 'invalid_input');
  assert.equal(must(poExport(w.other, {}), 'other').rowCount, 0, '§H-TENANT');
});

const FILE = 'Bestellung;Lieferant;Artikel;Menge;Preis\r\nA-1;Alpha Werkzeug AG;SCH-6;4;12,50\r\nA-1;Alpha Werkzeug AG;Schraube M6;2;\r\nA-2;Alpha Werkzeug AG;SCH-6;1;13,00\r\n';

test('ek-io-import: preview writes nothing, apply is refused while off, then creates drafts once', () => {
  const w = world();
  const p = must(poImport(w.ctx, { csv: FILE }), 'preview');
  assert.deepEqual(p.counts, { orders: 2, refused: 0 });
  assert.equal(p.orders[0].lineCount, 2);
  assert.equal(poCount(w), 0);
  assert.equal(poImport(w.ctx, { csv: FILE, mode: 'apply' }).error, 'po_import_off');
  assert.equal(poCount(w), 0, 'the refusal wrote nothing');
  must(settingsSet(w.ctx, { key: 'purchasing.po_import', value: 'on', idempotencyKey: key() }), 'on');
  const first = must(poImport(w.ctx, { csv: FILE, mode: 'apply', idempotencyKey: 'f1' }), 'apply');
  assert.equal(first.created, 2);
  assert.equal(poCount(w), 2);
  const statuses = w.store.db.prepare('SELECT status FROM purchase_order WHERE workspace_id = ?').all(w.ctx.workspaceId).map((r) => r.status);
  assert.deepEqual(statuses, ['draft', 'draft'], 'imported orders are drafts');
  const again = must(poImport(w.ctx, { csv: FILE, mode: 'apply', idempotencyKey: 'f2' }), 'again');
  assert.equal(again.alreadyImported, true);
  assert.equal(poCount(w), 2, 'the same file twice adds nothing');
});

test('ek-io-import: one refused order applies nothing; a mapping renames source columns', () => {
  const w = world();
  must(settingsSet(w.ctx, { key: 'purchasing.po_import', value: 'on', idempotencyKey: key() }), 'on');
  const bad = `${FILE}A-3;Unbekannt AG;SCH-6;1;1,00\r\n`;
  const r = poImport(w.ctx, { csv: bad, mode: 'apply' });
  assert.equal(r.error, 'import_has_errors');
  assert.equal(poCount(w), 0, 'all or none');
  const mapped = 'Ref;Firma;Nr;Stk\r\nX-1;Alpha Werkzeug AG;SCH-6;3\r\n';
  const p = must(poImport(w.ctx, { csv: mapped, mapping: { Ref: 'order', Firma: 'supplier', Nr: 'item', Stk: 'qty' } }), 'mapped');
  assert.deepEqual(p.counts, { orders: 1, refused: 0 });
  // §H-TENANT: the other workspace cannot name this workspace's supplier.
  const theirs = must(poImport(w.other, { csv: FILE }), 'other preview');
  assert.ok(theirs.orders.every((o) => o.problems.some((x) => x.field === 'supplier')));
});

test('ek-ana-price-trend: order lines and price rows per supplier, oldest first', () => {
  const w = world();
  must(supplierPriceUpsert(w.ctx, { supplierContactId: w.v, itemId: w.item, priceRappen: 1200, validFrom: '2026-01-01', idempotencyKey: key() }), 'p');
  sent(w, 4, 1250);
  const t = must(procurementItemPriceTrend(w.ctx, { itemId: w.item }), 'trend');
  assert.equal(t.series.length, 1);
  assert.deepEqual(t.series[0].points.map((p) => [p.date, p.source, p.priceRappen]), [['2026-01-01', 'price_list', 1200], ['2026-06-15', 'order', 1250]]);
  assert.equal(procurementItemPriceTrend(w.other, { itemId: w.item }).error, 'not_found', '§H-TENANT');
});

test('ek-ana-thresholds: the settings default to the former constants', () => {
  const w = world();
  assert.equal(getSetting(w.ctx, 'procurement_analytics.stall_days'), ANOMALY_DEFAULTS.stalledReqDays);
  assert.equal(getSetting(w.ctx, 'procurement_analytics.anomaly_days'), ANOMALY_DEFAULTS.sinceDays);
  assert.equal(getSetting(w.ctx, 'procurement_analytics.anomaly_price_pct'), ANOMALY_DEFAULTS.largePriceVariancePct);
  assert.equal(getSetting(w.ctx, 'procurement_analytics.anomaly_commitment_chf') * 100, ANOMALY_DEFAULTS.agingCommitmentRappen);
  assert.equal(getSetting(w.ctx, 'procurement_analytics.anomaly_grir_chf') * 100, ANOMALY_DEFAULTS.grirMaterialityRappen);
});

test('ek-ana-liquidity: off adds nothing; open_commitments adds the not-billed value of sent orders', () => {
  const w = world();
  sent(w, 4, 1250);
  assert.deepEqual(purchaseCommitmentFlows(w.ctx, 'CHF', '2026-06-15', '2026-09-12'), []);
  must(settingsSet(w.ctx, { key: 'purchasing.in_liquidity', value: 'open_commitments', idempotencyKey: key() }), 'on');
  const flows = purchaseCommitmentFlows(w.ctx, 'CHF', '2026-06-15', '2026-09-12');
  assert.equal(flows.length, 1);
  assert.equal(flows[0].amountMinor, -5000);
  assert.equal(flows[0].kind, 'planned');
  assert.match(flows[0].provenance, /purchase_order/);
  assert.deepEqual(purchaseCommitmentFlows(w.ctx, 'EUR', '2026-06-15', '2026-09-12'), [], 'another currency is not mixed in');
  assert.deepEqual(purchaseCommitmentFlows(w.other, 'CHF', '2026-06-15', '2026-09-12'), [], '§H-TENANT');
});

test('an order file TILL wrote comes back with its exact prices, below a Rappen too', () => {
  const w = world();
  must(settingsSet(w.ctx, { key: 'purchasing.po_import', value: 'on', idempotencyKey: key() }), 'on');
  const line = (/** @type {string} */ poId) => w.store.db.prepare('SELECT unit_price_micro AS micro, price_unit AS unit, line_total_rappen AS total FROM po_line WHERE workspace_id = ? AND po_id = ?').get(w.ctx.workspaceId, poId);
  for (const [unitPriceMicro, priceUnit, qty, text, back] of [
    [46_500, 1, 250, '0,0465', [46_500, 1]],
    [4_650_000, 100, 250, '0,0465', [46_500, 1]],
    [527_426_160, 1, 4, '527,42616', [527_426_160, 1]],
    [12_345, 1000, 3000, '0,000012345', [12_345, 1000]],
    [12_500_000, 1, 4, '12,50', [12_500_000, 1]],
  ]) {
    const made = must(poUpsert(w.ctx, { supplierContactId: w.v, lines: [{ itemId: w.item, qty, unitPriceMicro, priceUnit }], idempotencyKey: key() }), 'order');
    const row = must(poExport(w.ctx, { table: 'lines' }), 'export').csv.split('\r\n').find((/** @type {string} */ r) => r.includes(`;${qty};${text};CHF`));
    assert.ok(row !== undefined, `the file says ${text}`);
    const csv = `Bestellung;Lieferant;Artikel;Menge;Preis\r\n${key()};Alpha Werkzeug AG;SCH-6;${qty};${text}\r\n`;
    const r = must(poImport(w.ctx, { csv, mode: 'apply', idempotencyKey: key() }), 'import');
    assert.equal(r.created, 1);
    const copy = w.store.db.prepare('SELECT id FROM purchase_order WHERE workspace_id = ? ORDER BY rowid DESC LIMIT 1').pluck().get(w.ctx.workspaceId);
    assert.deepEqual([line(copy).micro, line(copy).unit], back);
    assert.equal(line(copy).total, line(made.po.id).total, 'the same amount');
  }
  for (const wrong of ['0,0000000001', '1,2,3', '-0,0465', '1e3']) {
    const p = must(poImport(w.ctx, { csv: `Bestellung;Lieferant;Artikel;Menge;Preis\r\nB-1;Alpha Werkzeug AG;SCH-6;1;${wrong}\r\n` }), 'preview');
    assert.equal(p.counts.refused, 1, wrong);
  }
});
