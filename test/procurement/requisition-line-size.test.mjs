// @ts-nocheck
/**
 * I00: a request written in boxes of 12 keeps them when it is saved again after the box holds another number. A draft is
 * saved whole, so before 25.12.2026 a changed date alone turned 24 ordered pieces into 20 for the same money. Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { world as purchaseWorld } from '../purchase/purchase-world.mjs';

/** The Karton is the item's own unit of 12, or the pack the supplier sells. `toTen` makes it 10. */
function world(key, by) {
  const own = by === 'item';
  const w = purchaseWorld(key, own ? { factor: 1, price: 500, settings: { 'items.units': 'on' } } : {});
  if (own) w.must('item_unit_set', { itemId: w.item, unit: 'Karton', num: 12 });
  const line = (over = {}) => ({ itemId: w.item, description: 'Kabelbinder', qtyMilli: 2000, uom: 'Karton', estimatedUnitCostRappen: 6000, preferredSupplierId: w.vendor, taxCode: 'VST-M', ...over });
  const save = (lines, over = {}) => w.must('requisition_upsert', { neededBy: '2027-03-31', description: 'Lager', lines, ...over }).requisition;
  const toTen = (correct = false) => {
    if (own) w.must('item_unit_set', { itemId: w.item, unit: 'Karton', num: 10, reason: 'neu gepackt', ...(correct ? { correct: true } : { validFrom: w.today }) });
    else w.addPrice({ priceRappen: 6000, purchaseUnit: 'Karton', purchaseFactor: 10, validFrom: '2020-02-01' });
  };
  w.today = w.deps?.clock.now().slice(0, 10) ?? '2026-07-16';
  /** Sent back as the Studio does: what it read, without a word on the size. */
  const back = (r) => r.lines.map((l) => ({ itemId: l.itemId, description: l.description, qtyMilli: l.qtyMilli, uom: l.uom, estimatedUnitCostRappen: l.estimatedUnitCostRappen, preferredSupplierId: l.preferredSupplierId, taxCode: l.taxCode }));
  const sizes = (r) => w.read('requisition_get', { requisitionId: r.id }).requisition.lines.map((l) => [l.qtyMilli, l.uomFactor]);
  const ordered = (r) => {
    w.must('requisition_submit', { requisitionId: r.id });
    if (w.one('SELECT status FROM requisition WHERE id = ?', r.id).status === 'pending_approval') w.must('requisition_approve', { requisitionId: r.id });
    w.must('requisition_convert_to_po', { requisitionId: r.id, supplierContactId: w.vendor, lines: w.all('SELECT id, qty_milli FROM requisition_line WHERE requisition_id = ?', r.id).map((l) => ({ lineId: l.id, qtyMilli: l.qty_milli })) });
    return w.all('SELECT id FROM purchase_order WHERE workspace_id = ?', w.workspaceId).flatMap((p) => w.lines(p.id));
  };
  return { ...w, line, save, toTen, back, sizes, ordered };
}

for (const by of ['item', 'supplier']) {
  test(`the date alone changes: 2 boxes stay 24 pieces, and are ordered as 24 (${by}'s box)`, () => {
    const w = world(`date-${by}`, by);
    const r = w.save([w.line()]);
    assert.deepEqual(w.sizes(r), [[2000, 12]]);
    const before = { ...r.lines[0], id: null };
    w.toTen();
    const again = w.save(w.back(r), { id: r.id, neededBy: '2027-04-30' });
    assert.deepEqual([again.neededBy, w.sizes(r)], ['2027-04-30', [[2000, 12]]]);
    if (by === 'item') assert.deepEqual({ ...again.lines[0], id: null }, before, 'nothing on the line moved');
    const pieces = w.ordered(r).map((l) => l.pieces);
    // The supplier now sells tens, so 24 needed pieces are three of its boxes; the item's own box orders the 24.
    assert.deepEqual(pieces, [by === 'item' ? 24 : 30]);
  });
}

test('a corrected size does not reach the line either; a line added beside it, another unit and another supplier take today\'s', () => {
  const w = world('others', 'item');
  const r = w.save([w.line()]);
  w.toTen(true);
  const now = (lines) => w.sizes(w.save(lines, { id: r.id }));
  assert.deepEqual(now([w.line({ qtyMilli: 5000 }), w.line()]), [[5000, 10], [2000, 12]], 'the line that stood there is the one with its quantity');
  assert.deepEqual(now([w.line()]), [[2000, 12]]);
  assert.deepEqual(now([w.line({ qtyMilli: 3000 })]), [[3000, 12]], 'more of the same boxes, as on an order line');
  assert.deepEqual(now([w.line({ qtyMilli: 3000 })]), [[3000, 12]]);
  assert.deepEqual(now([w.line({ preferredSupplierId: w.vendor2 })]), [[2000, 10]]);
  assert.deepEqual(now([w.line({ uom: 'piece' })]), [[2000, null]]);
  assert.deepEqual(now([w.line()]), [[2000, 10]]);
});

test('a new request takes today\'s size, and one request never lends its size to another', () => {
  const w = world('fresh', 'item');
  w.save([w.line()]);
  w.toTen();
  assert.deepEqual(w.sizes(w.save([w.line()])), [[2000, 10]]);
});

test('a request in another currency keeps the size too, and its unit stays on the item while the request is open', () => {
  const w = world('gone', 'item');
  const r = w.save([w.line()]);
  w.toTen();
  assert.deepEqual(w.sizes(w.save(w.back(r), { id: r.id, currency: 'EUR' })), [[2000, 12]]);
  // An open request is a use of the unit (UNIT_COLUMNS, `requisition_line`): the box it was written in cannot be removed under it.
  const gone = w.run('item_unit_set', { itemId: w.item, unit: 'Karton', remove: true, idempotencyKey: 'gone-remove' });
  assert.deepEqual([gone.ok, gone.error, gone.uses], [false, 'unit_in_use', ['requisition_line']]);
  assert.deepEqual(w.sizes(w.save(w.back(r), { id: r.id })), [[2000, 12]]);
});

/** Lager in boxes of 12, then the box holds 10, then Baustelle beside it in boxes of 10. */
function two(key, by, baustelle = {}) {
  const w = world(key, by);
  const lager = w.save([w.line({ description: 'Lager' })]);
  w.toTen();
  const r = w.save([...lager.lines, w.line({ description: 'Baustelle', estimatedUnitCostRappen: 5000, ...baustelle })], { id: lager.id });
  const named = () => w.read('requisition_get', { requisitionId: r.id }).requisition.lines.map((l) => [l.description, l.qtyMilli, l.uomFactor]);
  assert.deepEqual(named(), [['Lager', 2000, 12], [baustelle.description ?? 'Baustelle', baustelle.qtyMilli ?? 2000, 10]]);
  return { w, r, named, save: (lines) => w.save(lines, { id: r.id }) };
}

for (const by of ['item', 'supplier']) {
  for (const [how, bare] of [['with its id', false], ['without any id', true]]) {
    const key = (name) => `${name}-${by}-${bare ? 'bare' : 'id'}`;
    const send = (lines) => (bare ? lines.map(({ id, uomFactor, ...l }) => l) : lines);

    test(`a line keeps its own size when the one beside it is deleted, and orders its 20 pieces (${by}'s box, ${how})`, () => {
      const { w, r, named, save } = two(key('gone'), by);
      save(send([r.lines[1]]));
      assert.deepEqual(named(), [['Baustelle', 2000, 10]]);
      assert.deepEqual(w.ordered(r).map((l) => l.pieces), [20]);
    });

    test(`a line keeps its own size when the one beside it takes the same quantity (${by}'s box, ${how})`, () => {
      const { r, named, save } = two(key('grown'), by, { qtyMilli: 3000 });
      save(send([{ ...r.lines[0], qtyMilli: 3000 }, r.lines[1]]));
      assert.deepEqual(named(), [['Lager', 3000, 12], ['Baustelle', 3000, 10]]);
    });

    test(`two lines turned round keep their sizes (${by}'s box, ${how})`, () => {
      const { r, named, save } = two(key('turned'), by);
      save(send([r.lines[1], r.lines[0]]));
      assert.deepEqual(named(), [['Baustelle', 2000, 10], ['Lager', 2000, 12]]);
    });
  }
}

test('the id decides between two lines that say the same, and a line typed beside a named one is new', () => {
  const { w, r, named, save } = two('twins', 'item', { description: 'Lager', estimatedUnitCostRappen: 6000 });
  assert.deepEqual(named().map((l) => l[2]), [12, 10]);
  const { id: _, ...typed } = r.lines[0];
  const kept = save([r.lines[1], typed]);
  assert.deepEqual(named().map((l) => l[2]), [10, 10]);
  // Another request's id, or one sent twice, names no second line.
  const other = w.save([w.line()]);
  save([{ ...kept.lines[0], description: 'Baustelle' }, { ...kept.lines[0], id: other.lines[0].id }]);
  assert.deepEqual(named().map((l) => l[2]), [10, 10]);
});

test('spaces around the unit are no other unit', () => {
  const w = world('spaces', 'supplier');
  const r = w.save([w.line({ uom: ' Karton ' })]);
  assert.deepEqual(w.sizes(r), [[2000, 12]]);
  w.toTen();
  assert.deepEqual(w.sizes(w.save([{ ...r.lines[0], uom: 'Karton' }], { id: r.id })), [[2000, 12]]);
});

for (const by of ['item', 'supplier']) {
  test(`a line keeps its id through every save, so ids read before somebody else saved still name it (${by}'s box)`, () => {
    const { r, named, save } = two(`stale-${by}`, by, { description: 'Lager', estimatedUnitCostRappen: 6000 });
    const read = r.lines;
    const between = save(read);
    assert.deepEqual(between.lines.map((l) => l.id), read.map((l) => l.id));
    const { id: _, ...typed } = read[1];
    save([{ ...read[0], qtyMilli: 5000 }, read[1], typed]);
    assert.deepEqual(named().map((l) => l.slice(1)), [[5000, 12], [2000, 10], [2000, 10]]);
    save([read[1]]);
    assert.deepEqual(named().map((l) => l.slice(1)), [[2000, 10]]);
    // Deleted by the save above: sent once more, it is a new line, also as the only one.
    const again = save([read[0]]);
    assert.deepEqual(named().map((l) => l.slice(1)), [[2000, 10]]);
    assert.notEqual(again.lines[0].id, read[0].id);
  });
}

test('id null says that the line is new, also when it is the only one; a line keeps its id when its unit changes', () => {
  const w = world('new', 'item');
  const r = w.save([w.line()]);
  w.toTen();
  const { id, ...typed } = r.lines[0];
  const pieces = w.save([{ ...r.lines[0], uom: 'piece' }], { id: r.id });
  assert.deepEqual([pieces.lines[0].id, pieces.lines[0].uomFactor], [id, null]);
  const other = world('new-2', 'item');
  const q = other.save([other.line()]);
  other.toTen();
  assert.deepEqual(other.sizes(other.save([{ ...typed, itemId: other.item, preferredSupplierId: other.vendor, id: null }], { id: q.id })), [[2000, 10]]);
});
