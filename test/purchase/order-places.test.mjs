/**
 * D354 (D02 §7h, US-D02.88): one order, several branches. A line names its place; the paper prints the address, the
 * receipt moves the goods there, an amendment moves a line. SYNTHETIC BY CONSTRUCTION (invented towns).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { documentFingerprint } from '../../dist/core/approvals/fingerprint.js';
import { makeContext } from '../../dist/core/context.js';
import { makePeriodPort } from '../../dist/core/ledger/index.js';
import { mintWorkspace } from '../api/support.mjs';
import { world } from './purchase-world.mjs';

const ON = { 'purchasing.line_places': true };
/** Two branches, each a warehouse with an address and one location. */
function branches(key, settings = ON) {
  const s = world(key, { factor: 1, price: 200, settings });
  const branch = (code, name, city) => {
    const w = s.must('warehouse_create', { code, name, addressLine1: 'Musterweg 1', postalCode: '0001', city }).warehouse;
    const id = s.must('stock_location_upsert', { name: `Lager ${city}` }).location.id;
    s.db.prepare('UPDATE stock_location SET warehouse_id = ? WHERE workspace_id = ? AND id = ?').run(w.id, s.workspaceId, id);
    return id;
  };
  const nord = branch('N', 'Filiale Nord', 'Musterdorf');
  const sued = branch('S', 'Filiale Süd', 'Beispielwil');
  const two = [
    { itemId: s.item, qty: 10, taxCode: 'VST-M', locationId: nord },
    { itemId: s.item, qty: 5, taxCode: 'VST-M', locationId: sued },
  ];
  const linesOf = (poId) => s.read('po_get', { poId }).lines;
  const stockAt = (id) => s.one('SELECT COALESCE(SUM(qty), 0) AS q FROM stock_movement WHERE workspace_id = ? AND location_id = ?', s.workspaceId, id).q;
  const paper = (poId) => Buffer.from(s.read('po_render', { poId }).contentBase64, 'base64').toString('latin1');
  const order = (header = {}) => {
    const poId = s.must('po_upsert', { supplierContactId: s.vendor, lines: two, ...header }).poId;
    s.must('po_send', { poId });
    return poId;
  };
  return { ...s, nord, sued, two, linesOf, stockAt, paper, order };
}

test('US-D02.88: off, the default, a place is refused by name and an order answers and prints as before', () => {
  const s = branches('pl-off', {});
  const r = s.run('po_upsert', { supplierContactId: s.vendor, lines: s.two, idempotencyKey: s.k() });
  assert.equal(r.error, 'setting_off');
  assert.equal(r.setting, 'purchasing.line_places');
  const poId = s.draft({ qty: 3 }, { locationId: s.nord });
  assert.equal('locationId' in s.linesOf(poId)[0], false);
  assert.equal(s.paper(poId).includes('Lieferadresse'), false);
});

test('each line names its place, and the paper prints both addresses', () => {
  const s = branches('pl-paper');
  const poId = s.order();
  assert.deepEqual(s.linesOf(poId).map((l) => [l.locationId, l.locationName, l.qty]), [[s.nord, 'Lager Musterdorf', 10], [s.sued, 'Lager Beispielwil', 5]]);
  const text = s.paper(poId);
  for (const word of ['Filiale Nord', '0001 Musterdorf', '0001 Beispielwil']) assert.ok(text.includes(word), word);
});

test('a line without a place goes to the place of the order, which the paper then prints at the top', () => {
  const s = branches('pl-head');
  const poId = s.must('po_upsert', { supplierContactId: s.vendor, locationId: s.nord, lines: [{ itemId: s.item, qty: 1, taxCode: 'VST-M' }, s.two[1]] }).poId;
  const text = s.paper(poId);
  assert.ok(text.indexOf('Musterdorf') > 0 && text.indexOf('Musterdorf') < text.indexOf('Beispielwil'));
});

test('each branch receives its own line: the stock lands where the line says, not where the receipt was opened', () => {
  const s = branches('pl-gr');
  const poId = s.order();
  const [north, south] = s.linesOf(poId);
  const grId = s.must('goods_receipt_create', { poId, receivedAt: String(s.deps.clock.now()).slice(0, 10), defaultLocationId: s.nord }).goodsReceipt.id;
  s.must('goods_receipt_upsert_lines', { grId, ops: [{ op: 'add', poLineId: south.id, qty: 4 }] });
  const lineId = s.read('goods_receipt_get', { grId }).goodsReceipt.lines[0].id;
  // A changed quantity keeps the place.
  s.must('goods_receipt_upsert_lines', { grId, ops: [{ op: 'change', lineId, qty: 5 }] });
  s.must('goods_receipt_post', { grId });
  assert.deepEqual([s.stockAt(s.nord), s.stockAt(s.sued)], [0, 5]);
  assert.deepEqual(s.linesOf(poId).map((l) => l.receivedQty), [0, 5]);
  assert.equal(s.read('po_get', { poId }).po.status, 'sent');
  assert.equal(north.locationId, s.nord);
});

test('one call for one place never quietly takes in what another branch ordered', () => {
  const s = branches('pl-record');
  const poId = s.order();
  const [north, south] = s.linesOf(poId);
  const both = [{ poLineId: north.id, qty: 10 }, { poLineId: south.id, qty: 5 }];
  const r = s.run('receipt_record', { poId, locationId: s.nord, lines: both, idempotencyKey: s.k() });
  assert.equal(r.error, 'line_place_differs');
  assert.deepEqual([r.poLineId, r.orderedLocationId], [south.id, s.sued]);
  assert.equal(s.count('goods_receipt_doc'), 0);
  // Said for the line, either answer stands: the goods are at its own branch, or all came to Nord.
  s.must('receipt_record', { poId, locationId: s.nord, lines: [{ ...both[0], qty: 6 }, { ...both[1], qty: 2, locationId: s.sued }] });
  assert.deepEqual([s.stockAt(s.nord), s.stockAt(s.sued)], [6, 2]);
  s.must('receipt_record', { poId, locationId: s.nord, lines: [{ ...both[1], qty: 3, locationId: s.nord }] });
  assert.deepEqual([s.stockAt(s.nord), s.stockAt(s.sued)], [9, 2]);
});

test('an edit in another order of lines finds each line by item and place', () => {
  const s = branches('pl-edit');
  const poId = s.must('po_upsert', { supplierContactId: s.vendor, lines: s.two }).poId;
  const [north, south] = s.linesOf(poId);
  s.must('po_upsert', { poId, supplierContactId: s.vendor, lines: [s.two[1], { ...s.two[0], qty: 12 }] });
  assert.deepEqual(s.linesOf(poId).map((l) => [l.id, l.locationId, l.qty]), [[south.id, s.sued, 5], [north.id, s.nord, 12]]);
  // A header edit keeps the places, with the setting off again too.
  s.set('purchasing.line_places', false);
  s.must('po_upsert', { poId, note: 'Bitte anrufen' });
  s.must('po_upsert', { poId, supplierContactId: s.vendor, lines: s.two });
  assert.deepEqual(s.linesOf(poId).map((l) => l.locationId), [s.nord, s.sued]);
});

test('an unknown, archived or foreign place, and a place on a direct delivery, are refused', () => {
  const s = branches('pl-odd');
  const save = (line, header = {}) => s.run('po_upsert', { supplierContactId: s.vendor, lines: [{ ...s.two[0], ...line }], ...header, idempotencyKey: s.k() });
  assert.equal(save({ locationId: 'loc_none' }).error, 'invalid_reference');
  const other = mintWorkspace({ ...s.deps, actor: 'studio' }, 'Andere Muster AG', 'pw-pl-odd-2');
  s.db.prepare("INSERT INTO stock_location (id, workspace_id, name, created_at) VALUES ('loc_foreign', ?, 'Fremd', '2026-01-01')").run(other.workspaceId);
  assert.equal(save({ locationId: 'loc_foreign' }).error, 'invalid_reference');
  const r = save({}, { deliverToKind: 'customer', deliverToContactId: s.customer });
  assert.deepEqual([r.error, r.reason], ['invalid_input', 'delivered_to_customer']);
  s.must('stock_location_upsert', { locationId: s.nord, name: 'Lager Musterdorf', archived: true });
  assert.equal(save({}).error, 'invalid_reference');
});

test('an amendment moves a line and adds one for a branch; the versions show both places', () => {
  const s = branches('pl-amend');
  const poId = s.order();
  const [north, south] = s.linesOf(poId);
  const amendmentId = s.must('po_amendment_start', { poId, reason: 'Umzug' }).amendment.id;
  s.must('po_amendment_update_lines', {
    amendmentId,
    changes: [
      { op: 'change', poLineId: north.id, locationId: s.sued },
      { op: 'change', poLineId: south.id, locationId: null },
      { op: 'add', itemId: s.item, qty: 2, unitPriceRappen: 200, taxCode: 'VST-M', locationId: s.nord },
    ],
  });
  const { impact } = s.read('po_amendment_preview', { amendmentId });
  assert.equal(impact.effectiveChange, true);
  assert.deepEqual(impact.lines.map((l) => [l.place.fromName, l.place.toName]), [['Lager Musterdorf', 'Lager Beispielwil'], ['Lager Beispielwil', null], [null, 'Lager Musterdorf']]);
  s.must('po_amendment_submit', { amendmentId });
  s.must('po_amendment_apply', { amendmentId });
  assert.deepEqual(s.linesOf(poId).map((l) => l.locationId ?? null), [s.sued, null, s.nord]);
  const [a, b] = s.read('po_version_list', { poId }).versions.map((v) => v.id);
  const diff = s.read('po_version_diff', { fromVersionId: a, toVersionId: b });
  const moved = diff.lineChanges.find((l) => l.poLineId === north.id).changes;
  assert.deepEqual(moved, [{ field: 'place', from: 'Lager Musterdorf', to: 'Lager Beispielwil' }]);
});

test('a copy keeps the places while the setting is on, and leaves them out when it is off', () => {
  const s = branches('pl-copy');
  const poId = s.order();
  const placesOf = (id) => s.linesOf(id).map((l) => l.locationId ?? null);
  assert.deepEqual(placesOf(s.must('po_duplicate', { poId }).poId), [s.nord, s.sued]);
  s.set('purchasing.line_places', false);
  assert.deepEqual(placesOf(s.must('po_duplicate', { poId }).poId), [null, null]);
});

test('the need per location counts what is ordered for a place there and nowhere else', () => {
  const s = branches('pl-need', { ...ON, 'purchasing.reorder_by_location': true });
  for (const locationId of [s.nord, s.sued]) s.must('reorder_policy_set', { itemId: s.item, locationId, reorderPointQty: 10 });
  const need = () => Object.fromEntries(s.list().map((l) => [l.locationId, [l.incomingQty, l.suggestedQty]]));
  assert.deepEqual(need(), { [s.nord]: [0, 10], [s.sued]: [0, 10] });
  s.draft({ qty: 8, locationId: s.sued });
  assert.deepEqual(need(), { [s.nord]: [0, 10], [s.sued]: [8, 2] });
  // One that names no place fills the first short ones, as before.
  s.draft({ qty: 4 });
  assert.equal(Object.values(need()).reduce((n, [, q]) => n + q, 0), 8);
});

test('a request to another supplier keeps the places, and so does what is left of the first after the cheapest per line', () => {
  const s = branches('pl-rfq', { ...ON, 'purchasing.alternatives': true });
  const glue = s.must('create_item', { name: 'Holzleim', unit: 'piece', defaultUnitPriceMinor: 900, trackStock: true }).item.id;
  const price = (supplierContactId, itemId, priceRappen) => s.must('supplier_price_upsert', { supplierContactId, itemId, priceRappen, currency: 'CHF', validFrom: '2020-01-01' });
  price(s.vendor, glue, 500);
  price(s.vendor2, glue, 300);
  price(s.vendor2, s.item, 900);
  const origin = s.must('po_upsert', { supplierContactId: s.vendor, lines: [...s.two, { itemId: glue, qty: 3, taxCode: 'VST-M', locationId: s.sued }] }).poId;
  const { alternativePoId } = s.must('po_alternative_create', { poId: origin, supplierContactId: s.vendor2 });
  assert.deepEqual(s.linesOf(alternativePoId).map((l) => l.locationId), [s.nord, s.sued, s.sued]);
  s.must('po_alternative_choose', { poId: origin, mode: 'cheapest_per_line' });
  const at = (poId) => s.linesOf(poId).map((l) => [l.itemId, l.qty, l.locationId]);
  assert.deepEqual([at(origin), at(alternativePoId)], [[[s.item, 10, s.nord], [s.item, 5, s.sued]], [[glue, 3, s.sued]]]);
  s.must('po_send', { poId: origin });
  const gr = s.must('goods_receipt_create', { poId: origin, receivedAt: '2026-07-16', defaultLocationId: s.location }).goodsReceipt.id;
  s.must('goods_receipt_upsert_lines', { grId: gr, ops: s.linesOf(origin).map((l) => ({ op: 'add', poLineId: l.id, qty: l.qty })) });
  s.must('goods_receipt_post', { grId: gr });
  assert.deepEqual([s.stockAt(s.nord), s.stockAt(s.sued), s.stockAt(s.location)], [10, 5, 0]);
});

const archive = (s, id) => s.db.prepare('UPDATE stock_location SET archived = 1 WHERE workspace_id = ? AND id = ?').run(s.workspaceId, id);

test('a place archived after the order is never replaced quietly: both receipts ask where the goods are', () => {
  const s = branches('pl-arch');
  const poId = s.order();
  const [first] = s.linesOf(poId);
  archive(s, s.nord);
  const gr = s.must('goods_receipt_create', { poId, receivedAt: '2026-07-16', defaultLocationId: s.location }).goodsReceipt.id;
  const add = (o = {}) => s.run('goods_receipt_upsert_lines', { grId: gr, ops: [{ op: 'add', poLineId: first.id, qty: 10, ...o }], idempotencyKey: s.k() });
  assert.deepEqual([add().error, add().reason], ['line_place_differs', 'archived']);
  assert.equal(s.run('receipt_record', { poId, locationId: s.location, lines: [{ poLineId: first.id, qty: 10 }], idempotencyKey: s.k() }).error, 'line_place_differs');
  assert.equal(add({ locationId: s.location }).ok, true);
});

test('an amendment does not move a line that has arrived in full, nor to a place archived meanwhile', () => {
  const s = branches('pl-amd2');
  const poId = s.order();
  const [first, second] = s.linesOf(poId);
  const move = (changes) => {
    const amendmentId = s.must('po_amendment_start', { poId, reason: 'umziehen' }).amendment.id;
    s.must('po_amendment_update_lines', { amendmentId, changes });
    return amendmentId;
  };
  const a = move([{ op: 'change', poLineId: second.id, locationId: s.nord }, { op: 'add', itemId: s.item, qty: 1, unitPriceRappen: 200, taxCode: 'VST-M', locationId: s.nord }]);
  archive(s, s.nord);
  assert.equal(s.run('po_amendment_apply', { amendmentId: a, idempotencyKey: s.k() }).error, 'place_archived');
  assert.equal(s.linesOf(poId)[1].locationId, s.sued);
  s.must('po_amendment_cancel', { amendmentId: a });
  s.must('receipt_record', { poId, locationId: s.location, lines: [{ poLineId: first.id, qty: 10, locationId: s.location }] });
  const b = move([{ op: 'change', poLineId: first.id, locationId: s.sued }]);
  assert.equal(s.run('po_amendment_apply', { amendmentId: b, idempotencyKey: s.k() }).error, 'line_all_received');
});

test('an approval holds the places of the lines; an order that names none keeps the fingerprint it had', () => {
  const s = branches('pl-fp');
  const of = (poId) => documentFingerprint(makeContext(s.deps.store, { workspaceId: s.workspaceId, actor: 'studio', clock: s.deps.clock, ids: s.deps.ids, periods: makePeriodPort({ store: s.deps.store, workspaceId: s.workspaceId }) }), 'purchase_order', poId);
  const placed = s.must('po_upsert', { supplierContactId: s.vendor, lines: s.two }).poId;
  const was = of(placed);
  s.db.prepare('UPDATE po_line SET location_id = ? WHERE po_id = ? AND location_id = ?').run(s.sued, placed, s.nord);
  assert.notEqual(of(placed), was);
  const plain = s.draft({ qty: 1 });
  const before = of(plain);
  s.db.prepare("UPDATE po_line SET location_id = '' WHERE po_id = ?").run(plain);
  assert.equal(of(plain), before);
});

test('one agreed quantity, two branches: each call-off line draws on it and goes where it says', () => {
  const s = branches('pl-blanket');
  const blanketId = s.agreement({ qty: 150, unitPriceRappen: 190 });
  const poId = s.must('po_upsert', { supplierContactId: s.vendor, blanketId, lines: [{ itemId: s.item, qty: 100, locationId: s.nord }, { itemId: s.item, qty: 50, locationId: s.sued }] }).poId;
  assert.deepEqual(s.linesOf(poId).map((l) => [l.locationId, l.qty, l.unitPriceRappen, 'agreedPlaceDiffers' in l]), [[s.nord, 100, 190, false], [s.sued, 50, 190, false]]);
});

test('a copy keeps an archived place, so the receipt asks; another quantity in a receipt leaves the line where it was said to be', () => {
  const s = branches('pl-copyarch', { ...ON, 'purchasing.alternatives': true });
  const src = s.must('po_upsert', { supplierContactId: s.vendor, lines: s.two }).poId;
  archive(s, s.nord);
  const copies = [s.must('po_duplicate', { poId: src }).poId, s.must('po_alternative_create', { poId: src, supplierContactId: s.vendor2 }).alternativePoId];
  for (const poId of copies) assert.deepEqual(s.linesOf(poId).map((l) => l.locationId), [s.nord, s.sued]);
  s.must('po_send', { poId: copies[0] });
  const [first] = s.linesOf(copies[0]);
  const grId = s.must('goods_receipt_create', { poId: copies[0], receivedAt: '2026-07-16', defaultLocationId: s.sued }).goodsReceipt.id;
  s.must('goods_receipt_upsert_lines', { grId, ops: [{ op: 'add', poLineId: first.id, qty: 10, locationId: s.location }] });
  const lineId = s.one('SELECT id FROM goods_receipt_doc_line WHERE gr_id = ?', grId).id;
  s.must('goods_receipt_upsert_lines', { grId, ops: [{ op: 'change', lineId, qty: 8 }] });
  assert.equal(s.one('SELECT location_id AS l FROM goods_receipt_doc_line WHERE id = ?', lineId).l, s.location);
});
