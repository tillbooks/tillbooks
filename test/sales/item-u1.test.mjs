/**
 * D00 Artikel U1 (23.11.2026): the engine half of US-D00.9 (item_sales_summary), US-D00.10 (description, note,
 * draft status) and US-D00.22 (list_items filter and sort). Synthetic data only: the shared book "Atelier
 * Feldmann GmbH", invented from scratch. The document rows of the summary are written directly, because the
 * read model is what is under test and issuing a real invoice belongs to A10/A11.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createItem, updateItem, archiveItem, listItems, itemSalesSummary, ITEM_TEXT_MAX } from '../../dist/core/sales/index.js';
import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { setup, newWorkspace } from './support.mjs';

/** @param {any} r */
const okOf = (r) => {
  assert.equal(r.ok, true, JSON.stringify(r));
  return r;
};

test('US-D00.10: an item carries a description and a note, starts active, and can be a draft', () => {
  const { ctx } = setup();
  const made = okOf(createItem(ctx, { name: 'Leuchte Aare', defaultUnitPriceMinor: 148000, description: 'Pendelleuchte, Messing gebürstet', note: 'Lieferant fragen' }));
  assert.equal(made.item.description, 'Pendelleuchte, Messing gebürstet');
  assert.equal(made.item.note, 'Lieferant fragen');
  assert.equal(made.item.status, 'active');
  const draft = okOf(createItem(ctx, { name: 'Leuchte Thur', defaultUnitPriceMinor: 52000, status: 'draft' }));
  assert.equal(draft.item.status, 'draft');
  const active = okOf(updateItem(ctx, { itemId: draft.item.id, patch: { status: 'active', description: '  ' } }));
  assert.equal(active.item.status, 'active', 'Aktivieren');
  assert.equal(active.item.description, null, 'a blank text is stored as none');
});

test('US-D00.10: a text over the bound and an unknown status are refused', () => {
  const { ctx } = setup();
  const long = 'x'.repeat(ITEM_TEXT_MAX + 1);
  assert.equal(createItem(ctx, { name: 'A', defaultUnitPriceMinor: 1, description: long }).error, 'text_too_long');
  assert.equal(createItem(ctx, { name: 'A', defaultUnitPriceMinor: 1, note: long }).error, 'text_too_long');
  assert.equal(createItem(ctx, { name: 'A', defaultUnitPriceMinor: 1, status: 'retired' }).error, 'invalid_status');
  const made = okOf(createItem(ctx, { name: 'A', defaultUnitPriceMinor: 1, description: 'x'.repeat(ITEM_TEXT_MAX) }));
  assert.equal(updateItem(ctx, { itemId: made.item.id, patch: { status: 'gone' } }).error, 'invalid_status');
});

test('US-D00.10: a variant takes the parent sales text, never its internal note', () => {
  const { ctx } = setup();
  const parent = okOf(createItem(ctx, { name: 'Leuchte Aare', defaultUnitPriceMinor: 148000, description: 'Pendelleuchte', note: 'intern' }));
  const v = okOf(createItem(ctx, { name: 'Leuchte Aare M', variantOfId: parent.item.id, defaultUnitPriceMinor: 148000 }));
  assert.equal(v.item.description, 'Pendelleuchte');
  assert.equal(v.item.note, null);
});

/** Three items of the Atelier: a priced lamp without VAT code, a service without a revenue account, a table. */
function catalog() {
  const f = setup();
  const acct = f.byNumber('3200');
  const lamp = okOf(createItem(f.ctx, { name: 'Leuchte Aare', sku: 'L-AARE', defaultUnitPriceMinor: 148000, revenueAccountId: acct, kind: 'product' })).item;
  const hour = okOf(createItem(f.ctx, { name: 'Beratung Senior', sku: 'B-100', defaultUnitPriceMinor: 18500, defaultTaxCode: 'UST81', kind: 'service' })).item;
  const table = okOf(createItem(f.ctx, { name: 'Tisch Sihl', defaultUnitPriceMinor: 218000, defaultTaxCode: 'UST81', revenueAccountId: acct, status: 'draft' })).item;
  const old = okOf(createItem(f.ctx, { name: 'Leuchte Limmat', sku: 'L-LIMMAT', defaultUnitPriceMinor: 98000, defaultTaxCode: 'UST81', revenueAccountId: acct })).item;
  okOf(archiveItem(f.ctx, { itemId: old.id }));
  return { ...f, acct, lamp, hour, table, old };
}

/** @param {any} r */
const names = (r) => okOf(r).items.map((/** @type {any} */ i) => i.name);

test('US-D00.22: the filters find the items that would book wrongly, by status, code, account and price', () => {
  const { ctx, acct } = catalog();
  assert.deepEqual(names(listItems(ctx, { missing: 'tax_code' })), ['Leuchte Aare']);
  assert.deepEqual(names(listItems(ctx, { missing: 'revenue_account' })), ['Beratung Senior']);
  assert.deepEqual(names(listItems(ctx, { status: 'draft' })), ['Tisch Sihl']);
  assert.deepEqual(names(listItems(ctx, { status: 'active' })), ['Beratung Senior', 'Leuchte Aare']);
  assert.deepEqual(names(listItems(ctx, { status: 'archived' })), ['Leuchte Limmat']);
  assert.deepEqual(names(listItems(ctx, { status: 'archived', includeArchived: false })), ['Leuchte Limmat'], 'status decides');
  assert.deepEqual(names(listItems(ctx, { taxCode: 'UST81' })), ['Beratung Senior', 'Tisch Sihl']);
  assert.deepEqual(names(listItems(ctx, { revenueAccountId: acct })), ['Leuchte Aare', 'Tisch Sihl']);
  assert.deepEqual(names(listItems(ctx, { priceMinMinor: 100000, priceMaxMinor: 200000 })), ['Leuchte Aare']);
  assert.deepEqual(names(listItems(ctx, { kind: 'service' })), ['Beratung Senior']);
});

test('US-D00.22: sort by name (default), Artikelnummer (none last) and price both ways', () => {
  const { ctx } = catalog();
  assert.deepEqual(names(listItems(ctx)), ['Beratung Senior', 'Leuchte Aare', 'Tisch Sihl']);
  assert.deepEqual(names(listItems(ctx, { sort: 'sku' })), ['Beratung Senior', 'Leuchte Aare', 'Tisch Sihl']);
  assert.deepEqual(names(listItems(ctx, { sort: 'price' })), ['Beratung Senior', 'Leuchte Aare', 'Tisch Sihl']);
  assert.deepEqual(names(listItems(ctx, { sort: 'price_desc' })), ['Tisch Sihl', 'Leuchte Aare', 'Beratung Senior']);
});

test('US-D00.22: an unknown status, missing or sort and a bad price bound are refused, never ignored', () => {
  const { ctx } = catalog();
  assert.equal(listItems(ctx, { status: 'gone' }).error, 'invalid_input');
  assert.equal(listItems(ctx, { missing: 'unit' }).error, 'invalid_input');
  assert.equal(listItems(ctx, { sort: 'colour' }).error, 'invalid_input');
  assert.equal(listItems(ctx, { priceMinMinor: -1 }).error, 'invalid_input');
  assert.equal(listItems(ctx, { priceMaxMinor: 1.5 }).error, 'invalid_input');
});

test('US-D00.22: the MCP verb and its REST twin take the new filters (§H-TENANT)', () => {
  const f = catalog();
  const deps = { ...f.deps, actor: 'studio' };
  const viaMcp = getAction('list_items')?.run(deps, { workspaceId: f.workspaceId, missing: 'tax_code' });
  assert.deepEqual(viaMcp?.items.map((/** @type {any} */ i) => i.name), ['Leuchte Aare']);
  const viaRest = handleRest('list_items', { workspaceId: f.workspaceId, sort: 'price_desc' }, deps);
  assert.equal(viaRest.status, 200);
  assert.equal(viaRest.body.items[0].name, 'Tisch Sihl');
  const other = newWorkspace(f.deps, 'Zweite GmbH');
  assert.deepEqual(names(listItems(other, { missing: 'tax_code' })), []);
});

/**
 * Write one sales document with its lines straight into the tables.
 * @param {any} store @param {string} ws @param {{id: string, type: string, status: string, issueDate: string | null, currency?: string, lines: {itemId: string, qty: number, net: number, cost?: number}[]}} d
 */
function doc(store, ws, d) {
  store.db
    .prepare('INSERT INTO document (id, workspace_id, type, status, currency, issue_date, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(d.id, ws, d.type, d.status, d.currency ?? 'CHF', d.issueDate, '2026-01-01T00:00:00.000Z');
  d.lines.forEach((l, i) => {
    const hasCost = l.cost !== undefined;
    store.db
      .prepare(
        `INSERT INTO document_line (id, document_id, workspace_id, position, item_id, quantity_milli, unit_price_minor, line_total_minor${hasCost ? ', cost_price_minor' : ''})
         VALUES (?, ?, ?, ?, ?, ?, ?, ?${hasCost ? ', ?' : ''})`,
      )
      .run(`${d.id}_l${i}`, d.id, ws, i + 1, l.itemId, l.qty, 0, l.net, ...(hasCost ? [l.cost] : []));
  });
}

test('US-D00.9: turnover and quantity count issued invoices, a credit note subtracts, drafts and cancelled never count', () => {
  const { ctx, store, workspaceId, lamp, hour } = catalog();
  doc(store, workspaceId, { id: 'd1', type: 'invoice', status: 'issued', issueDate: '2026-03-02', lines: [{ itemId: lamp.id, qty: 2000, net: 296000 }] });
  doc(store, workspaceId, { id: 'd2', type: 'invoice', status: 'settled', issueDate: '2026-05-10', lines: [{ itemId: lamp.id, qty: 1000, net: 148000 }, { itemId: hour.id, qty: 3500, net: 64750 }] });
  doc(store, workspaceId, { id: 'd3', type: 'credit_note', status: 'issued', issueDate: '2026-05-20', lines: [{ itemId: lamp.id, qty: 1000, net: 148000 }] });
  doc(store, workspaceId, { id: 'd4', type: 'invoice', status: 'draft', issueDate: null, lines: [{ itemId: lamp.id, qty: 9000, net: 999 }] });
  doc(store, workspaceId, { id: 'd5', type: 'invoice', status: 'cancelled', issueDate: '2026-04-01', lines: [{ itemId: lamp.id, qty: 9000, net: 999 }] });
  doc(store, workspaceId, { id: 'd6', type: 'quote', status: 'sent', issueDate: '2026-04-01', lines: [{ itemId: lamp.id, qty: 9000, net: 999 }] });
  doc(store, workspaceId, { id: 'd7', type: 'invoice', status: 'issued', issueDate: '2025-11-01', lines: [{ itemId: lamp.id, qty: 1000, net: 140000 }] });
  doc(store, workspaceId, { id: 'd8', type: 'invoice', status: 'issued', issueDate: '2026-06-01', currency: 'EUR', lines: [{ itemId: lamp.id, qty: 1000, net: 150000 }] });

  const year = okOf(itemSalesSummary(ctx, { asOf: '2026-07-16' }));
  assert.deepEqual(year.period, { kind: 'business_year', from: '2026-01-01', to: '2026-12-31' });
  const l = year.items.find((/** @type {any} */ i) => i.itemId === lamp.id);
  assert.equal(l.quantityMilli, 3000, '2 + 1 - 1 + 1 (EUR)');
  assert.deepEqual(l.byCurrency.map((/** @type {any} */ c) => [c.currency, c.netMinor]), [['CHF', 296000], ['EUR', 150000]], 'never converted');
  const h = year.items.find((/** @type {any} */ i) => i.itemId === hour.id);
  assert.equal(h.quantityMilli, 3500);
  assert.equal(h.byCurrency[0].netMinor, 64750);

  const all = okOf(itemSalesSummary(ctx, { period: 'all', asOf: '2026-07-16' }));
  assert.equal(all.items.find((/** @type {any} */ i) => i.itemId === lamp.id).byCurrency[0].netMinor, 436000, 'the 2025 invoice too');
  const twelve = okOf(itemSalesSummary(ctx, { period: 'last_12_months', asOf: '2026-07-16' }));
  assert.deepEqual(twelve.period, { kind: 'last_12_months', from: '2025-07-17', to: '2026-07-16' });
  assert.equal(twelve.items.find((/** @type {any} */ i) => i.itemId === lamp.id).byCurrency[0].netMinor, 436000);
});

test('US-D00.9: an item never invoiced is absent; without a line cost the margin is unknown, never guessed', () => {
  const { ctx, store, workspaceId, lamp, table } = catalog();
  doc(store, workspaceId, { id: 'd1', type: 'invoice', status: 'issued', issueDate: '2026-03-02', lines: [{ itemId: lamp.id, qty: 1000, net: 148000 }] });
  const one = okOf(itemSalesSummary(ctx, { itemId: table.id, asOf: '2026-07-16' }));
  assert.deepEqual(one.items, [], 'noch nicht verrechnet: absent, not zero');
  const lampOnly = okOf(itemSalesSummary(ctx, { itemId: lamp.id, asOf: '2026-07-16' }));
  // D00 US-D00.56 added the line cost column: costs are tracked, and a line without its stamp stays uncosted.
  assert.equal(lampOnly.lineCostTracked, true);
  assert.deepEqual(lampOnly.items[0].byCurrency[0], { currency: 'CHF', netMinor: 148000, costedNetMinor: 0, costMinor: null, marginMinor: null, marginBp: null, uncostedLines: 1 });
});

test('US-D00.9: once a line carries its cost snapshot, the margin uses it, and only over the costed lines', () => {
  const { ctx, store, workspaceId, lamp } = catalog();
  // The line cost column exists since D00 US-D00.56 (schema.ts); the fixture writes the stamp directly.
  doc(store, workspaceId, { id: 'd1', type: 'invoice', status: 'issued', issueDate: '2026-03-02', lines: [{ itemId: lamp.id, qty: 2000, net: 296000, cost: 91200 }] });
  doc(store, workspaceId, { id: 'd2', type: 'invoice', status: 'issued', issueDate: '2026-04-02', lines: [{ itemId: lamp.id, qty: 1000, net: 148000 }] });
  // A later cost change rewrites nothing: the figure reads the line, not the item.
  okOf(updateItem(ctx, { itemId: lamp.id, patch: { costPriceMinor: 1 } }));
  const r = okOf(itemSalesSummary(ctx, { itemId: lamp.id, asOf: '2026-07-16' }));
  assert.equal(r.lineCostTracked, true);
  const c = r.items[0].byCurrency[0];
  assert.equal(c.netMinor, 444000);
  assert.equal(c.costedNetMinor, 296000);
  assert.equal(c.costMinor, 182400);
  assert.equal(c.marginMinor, 113600);
  assert.equal(c.marginBp, 3838, '113600 / 296000');
  assert.equal(c.uncostedLines, 1);
});

test('US-D00.9: a line in another unit counts in main units, and a foreign line without a booked rate has no known cost', () => {
  const { ctx, store, workspaceId, lamp } = catalog();
  doc(store, workspaceId, { id: 'd1', type: 'invoice', status: 'issued', issueDate: '2026-03-02', lines: [{ itemId: lamp.id, qty: 2000, net: 50000, cost: 333 }, { itemId: lamp.id, qty: 3000, net: 9000, cost: 333 }] });
  store.db.prepare("UPDATE document_line SET unit = 'Karton', unit_num = 25, unit_den = 2 WHERE id = 'd1_l0'").run();
  doc(store, workspaceId, { id: 'd2', type: 'invoice', status: 'issued', issueDate: '2026-04-02', currency: 'EUR', lines: [{ itemId: lamp.id, qty: 1000, net: 1000, cost: 333 }] });
  const [one] = okOf(itemSalesSummary(ctx, { itemId: lamp.id, asOf: '2026-07-16' })).items;
  assert.equal(one.quantityMilli, 25000 + 3000 + 1000, 'two cartons of 12.5 are 25');
  const cost = 25 * 333 + 3 * 333;
  assert.deepEqual(one.byCurrency, [
    { currency: 'CHF', netMinor: 59000, costedNetMinor: 59000, costMinor: cost, marginMinor: 59000 - cost, marginBp: Math.round(((59000 - cost) * 10000) / 59000), uncostedLines: 0 },
    { currency: 'EUR', netMinor: 1000, costedNetMinor: 0, costMinor: null, marginMinor: null, marginBp: null, uncostedLines: 1 },
  ]);
});

test('US-D00.9: refusals, the business year from the workspace fiscal start, MCP and REST, §H-TENANT', () => {
  const f = catalog();
  assert.equal(itemSalesSummary(f.ctx, { period: 'quarter' }).error, 'invalid_input');
  assert.equal(itemSalesSummary(f.ctx, { asOf: '16.07.2026' }).error, 'invalid_input');
  assert.equal(itemSalesSummary(f.ctx, { itemId: 'no_such_item' }).error, 'not_found');
  f.store.db.prepare("UPDATE workspace SET fiscal_year_start = '04-01' WHERE id = ?").run(f.workspaceId);
  assert.deepEqual(okOf(itemSalesSummary(f.ctx, { asOf: '2026-02-10' })).period, { kind: 'business_year', from: '2025-04-01', to: '2026-03-31' });
  doc(f.store, f.workspaceId, { id: 'd1', type: 'invoice', status: 'issued', issueDate: '2026-03-02', lines: [{ itemId: f.lamp.id, qty: 1000, net: 148000 }] });
  const deps = { ...f.deps, actor: 'studio' };
  const mcp = getAction('item_sales_summary')?.run(deps, { workspaceId: f.workspaceId, asOf: '2026-03-31' });
  assert.equal(mcp?.items.length, 1);
  const rest = handleRest('item_sales_summary', { workspaceId: f.workspaceId, itemId: f.lamp.id, asOf: '2026-03-31' }, deps);
  assert.equal(rest.status, 200);
  assert.equal(rest.body.items[0].byCurrency[0].netMinor, 148000);
  const other = newWorkspace(f.deps, 'Zweite GmbH');
  assert.deepEqual(okOf(itemSalesSummary(other, { period: 'all' })).items, [], 'another workspace sees none of it');
});
