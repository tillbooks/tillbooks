/**
 * ek-ch-unit-precision, the stock half (critic 25.11.2026). A purchase order line priced below one Rappen
 * (10'000 units at unitPriceMicro 123'500, CHF 0.1235, line total 123'500 Rappen) values its goods-receipt LINE
 * at 123'500. The STOCK MOVEMENT the receipt books used to carry only the whole-Rappen unit cost 12, so J03 (the
 * ONE valuation path, J06 posts its figure) valued the stock at 12 x 10'000 = 120'000: CHF 35 short.
 *
 * The receipt now writes the line value as the movement's exact total (`total_cost_minor`) and J03 opens the
 * layer at it (FIFO) and adds it to the pool (weighted average). Issues out of the layer take their share by
 * commercial rounding and the last units out take the rest, so the layer empties to exactly 0.
 *
 * All data here is synthetic by construction.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { getAction } from '../../dist/api/registry.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { calculateItemValue } from '../../dist/core/inventory/valuation.js';

const call = (deps, name, input) => getAction(name).run(deps, input);
const must = (r, w) => {
  assert.equal(r.ok, true, `${w}: ${JSON.stringify(r)}`);
  return r;
};

function seed(key) {
  const deps = freshDeps();
  deps.actor = 'studio';
  const { workspaceId } = mintWorkspace(deps, 'Einkauf AG', `subr-${key}`);
  const vendor = must(call(deps, 'create_contact', { workspaceId, partyRole: 'vendor', name: 'Lieferant AG', idempotencyKey: `${key}-v` }), 'contact').contact.id;
  must(call(deps, 'vat_seed_defaults', { workspaceId }), 'vat');
  const item = must(call(deps, 'create_item', { workspaceId, name: 'Schraube', defaultUnitPriceMinor: 500, defaultTaxCode: 'UST81', trackStock: true, idempotencyKey: `${key}-i` }), 'item').item.id;
  const location = must(call(deps, 'stock_location_upsert', { workspaceId, name: 'Lager', idempotencyKey: `${key}-l` }), 'loc').location.id;
  return { deps, workspaceId, vendor, item, location };
}

/** 10'000 units at CHF 0.1235 ordered, sent and received in full: 123'500 Rappen of stock. */
function received(key) {
  const s = seed(key);
  const po = must(
    call(s.deps, 'po_upsert', { workspaceId: s.workspaceId, supplierContactId: s.vendor, lines: [{ itemId: s.item, qty: 10000, unitPriceMicro: 123_500, taxCode: 'VST-M' }], idempotencyKey: `${key}-po` }),
    'po_upsert',
  );
  must(call(s.deps, 'po_send', { workspaceId: s.workspaceId, poId: po.poId, idempotencyKey: `${key}-send` }), 'send');
  const poLine = s.deps.store.db.prepare('SELECT id, line_total_rappen FROM po_line WHERE workspace_id = ?').get(s.workspaceId);
  assert.equal(poLine.line_total_rappen, 123500);
  const gr = must(call(s.deps, 'goods_receipt_create', { workspaceId: s.workspaceId, poId: po.poId, receivedAt: '2026-03-02', defaultLocationId: s.location, idempotencyKey: `${key}-gc` }), 'gr').goodsReceipt;
  must(call(s.deps, 'goods_receipt_upsert_lines', { workspaceId: s.workspaceId, grId: gr.id, ops: [{ op: 'add', poLineId: poLine.id, qty: 10000 }], idempotencyKey: `${key}-gl` }), 'grl');
  must(call(s.deps, 'goods_receipt_post', { workspaceId: s.workspaceId, grId: gr.id, idempotencyKey: `${key}-gp` }), 'grp');
  return { ...s, grId: gr.id };
}

function valueOf(s, method) {
  const r = must(call(s.deps, 'inventory_valuation_preview', { workspaceId: s.workspaceId, methodOverride: method }), `preview ${method}`);
  const row = r.items.find((i) => i.itemId === s.item);
  return { total: r.totalValueMinor, qty: row?.qtyOnHand ?? 0, row };
}

function issue(s, qty, key) {
  must(call(s.deps, 'inventory_move', { workspaceId: s.workspaceId, itemId: s.item, locationId: s.location, qty: -qty, movementType: 'issue', effectiveDate: '2026-03-03', idempotencyKey: key }), `issue ${key}`);
}

test('the receipt movement carries the line value as its exact total', () => {
  const s = received('mv');
  const mv = s.deps.store.db.prepare("SELECT qty, unit_cost_minor, total_cost_minor FROM stock_movement WHERE workspace_id = ? AND reason = 'receipt'").get(s.workspaceId);
  assert.deepEqual({ ...mv }, { qty: 10000, unit_cost_minor: 12, total_cost_minor: 123500 });
});

for (const method of ['fifo', 'weighted_average']) {
  test(`${method}: the 123'500 receipt values the stock at exactly 123'500`, () => {
    const s = received(`v-${method}`);
    assert.equal(valueOf(s, method).total, 123500);
    if (method === 'fifo') {
      const layers = must(call(s.deps, 'inventory_valuation_layers', { workspaceId: s.workspaceId, itemId: s.item }), 'layers');
      assert.equal(layers.totalValueMinor, 123500);
    }
  });

  test(`${method}: issuing all 10'000 units leaves exactly 0`, () => {
    const s = received(`a-${method}`);
    issue(s, 10000, `a-${method}-iss`);
    const v = valueOf(s, method);
    assert.equal(v.qty, 0);
    assert.equal(v.total, 0);
  });

  test(`${method}: issuing 3 then the rest sums exactly`, () => {
    const s = received(`p-${method}`);
    issue(s, 3, `p-${method}-iss1`);
    const after3 = valueOf(s, method).total;
    // 3 of 10'000 units worth 123'500 take 37.05, rounded once to 37; the 9'997 left carry 123'463.
    assert.equal(after3, 123463);
    assert.equal(123500 - after3, 37);
    issue(s, 9997, `p-${method}-iss2`);
    assert.equal(valueOf(s, method).total, 0);
  });
}

test('class sweep: a reversed supplier return brings the goods back at the receipt value, not qty x 12', () => {
  const s = received('rs');
  const grLine = s.deps.store.db.prepare('SELECT id FROM goods_receipt_doc_line WHERE workspace_id = ?').get(s.workspaceId);
  const r = must(call(s.deps, 'supplier_return_create', { workspaceId: s.workspaceId, grId: s.grId, returnDate: '2026-03-04', lines: [{ grLineId: grLine.id, qty: 10000 }], idempotencyKey: 'rs-c' }), 'create');
  const returnId = r.supplierReturn?.id ?? r.return?.id ?? r.id;
  must(call(s.deps, 'supplier_return_send', { workspaceId: s.workspaceId, returnId, idempotencyKey: 'rs-s' }), 'send');
  assert.equal(valueOf(s, 'fifo').total, 0);
  must(call(s.deps, 'supplier_return_reverse', { workspaceId: s.workspaceId, returnId, reason: 'falsch erfasst', idempotencyKey: 'rs-r' }), 'reverse');
  for (const method of ['fifo', 'weighted_average']) assert.equal(valueOf(s, method).total, 123500, method);
});

// --- the pure calculator: transfers carry the exact value, the cancel pair restores it ------------------------

const mv = (id, qty, type, extra = {}) => ({
  id,
  movedAt: '2026-03-02',
  qty,
  unitCostMinor: qty > 0 && type !== 'transfer_in' && type !== 'return' ? 12 : null,
  costAmountMinor: null,
  refMovementId: null,
  movementType: type,
  locationId: 'A',
  transferGroupId: null,
  lotId: null,
  serialId: null,
  ...extra,
});
const value = (movements, method, locationId = null) =>
  calculateItemValue({ itemId: 'i', itemName: 'Schraube', method, standardCostMinor: null, movements, locationId }, { asOf: '9999-12-31' }).totalValueMinor;

test('a transfer carries its slice of the exact value; both ends and the item sum to the layer', () => {
  const stream = [
    mv('r', 10000, 'receipt', { totalCostMinor: 123500 }),
    mv('o', -3, 'transfer_out', { transferGroupId: 'g' }),
    mv('n', 3, 'transfer_in', { transferGroupId: 'g', locationId: 'B' }),
  ];
  for (const method of ['fifo', 'weighted_average']) assert.equal(value(stream, method), 123500, method);
  assert.equal(value(stream, 'fifo', 'A') + value(stream, 'fifo', 'B'), 123500);
  assert.equal(value(stream, 'fifo', 'B'), 37);
  const emptied = [...stream, mv('x', -9997, 'issue'), mv('y', -3, 'issue', { locationId: 'B' })];
  assert.equal(value(emptied, 'fifo'), 0);
});

test('the cancel pair (a DN reversal cancels its issue) restores the exact layer', () => {
  const stream = [
    mv('r', 10000, 'receipt', { totalCostMinor: 123500 }),
    mv('i', -3, 'issue'),
    mv('c', 3, 'return', { refMovementId: 'i' }),
  ];
  for (const method of ['fifo', 'weighted_average']) assert.equal(value(stream, method), 123500, method);
});

test('without a total the old qty x unit cost applies', () => {
  const stream = [mv('r', 10000, 'receipt'), mv('i', -3, 'issue')];
  assert.equal(value(stream, 'fifo'), 9997 * 12);
  assert.equal(value(stream, 'weighted_average'), 9997 * 12);
});
