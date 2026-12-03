/**
 * D236 Einkauf, slice C2: the Swiss purchase forms, the scheduler step and the Pendenzen, asserted to BITE.
 *
 *  - ek-ch-margin: a Sammlerstück bought without Swiss VAT fills `none` through THE chokepoint and refuses a Vorsteuer
 *    code (tax_code_margin_scheme, zero rows); off, nothing changes; a seller with a Swiss MWST number keeps VST-M.
 *  - ek-ch-evv: the Veranlagungsverfügung on a goods receipt or a supplier bill (one row per record, a replay writes
 *    nothing twice, §H-TENANT), and the landed-cost Pendenz counts it from any of them; an import bill raises its own.
 *  - ek-ch-bezug-threshold: more than CHF 10'000 of services from abroad in a year, a book not registered.
 *  - ek-ch-import-goods: goods from abroad (not DDP) wait for their Einfuhrsteuer proof.
 *  - ek-send-reminder: the scheduler runs po_overdue_scan; the Pendenz is one per order and expected date.
 *
 * All fixtures are synthetic (invented names, no real book).
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { createScheduler } from '../../dist/api/scheduler.js';
import { makeContext } from '../../dist/core/context.js';
import { landedCostEvvProvider } from '../../dist/core/procurement/landedCostAttention.js';
import { poOverdueProvider, importVatExpectedProvider, bezugThresholdProvider } from '../../dist/core/procurement/swissFormsAttention.js';
import { ATTENTION_PROVIDERS } from '../../dist/core/attention/providers.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const call = (deps, name, input) => getAction(name).run(deps, input);

function must(res, what) {
  assert.equal(res.ok, true, `${what} failed: ${JSON.stringify(res)}`);
  return res;
}

function count(deps, table, workspaceId, where = '1=1', ...params) {
  return deps.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ? AND ${where}`).get(workspaceId, ...params).n;
}

/** A workspace with the Swiss codes, a domestic, a foreign and a private seller, a product, a service, a location. */
function seed(key, { registered = true } = {}) {
  const deps = freshDeps();
  deps.actor = 'studio';
  const { workspaceId } = mintWorkspace(deps, 'Einkauf Muster AG', `c2-${key}`);
  must(call(deps, 'vat_seed_defaults', { workspaceId, idempotencyKey: `${key}-vat` }), 'vat_seed_defaults');
  if (registered) deps.store.db.prepare("UPDATE workspace SET vat_method = 'effektiv', vat_accounting = 'soll', vat_registered = 1 WHERE id = ?").run(workspaceId);
  else deps.store.db.prepare('UPDATE workspace SET vat_registered = 0 WHERE id = ?').run(workspaceId);
  const c = (name) => must(call(deps, 'create_contact', { workspaceId, partyRole: 'vendor', name, idempotencyKey: `${key}-${name}` }), 'create_contact').contact.id;
  const domestic = c('Schrauben Muster GmbH');
  deps.store.db.prepare("UPDATE contact SET vat_number = 'CHE-123.456.789 MWST', address_country = 'CH' WHERE workspace_id = ? AND id = ?").run(workspaceId, domestic);
  const foreign = c('Beispiel Werkzeug GmbH');
  deps.store.db.prepare("UPDATE contact SET vat_number = NULL, address_country = 'DE' WHERE workspace_id = ? AND id = ?").run(workspaceId, foreign);
  const privat = c('Erika Beispiel');
  deps.store.db.prepare("UPDATE contact SET vat_number = NULL, address_country = 'CH', kind = 'person' WHERE workspace_id = ? AND id = ?").run(workspaceId, privat);
  const item = (name, kind, track) => {
    const id = must(call(deps, 'create_item', { workspaceId, name, defaultUnitPriceMinor: 10000, trackStock: track, idempotencyKey: `${key}-${name}` }), 'create_item').item.id;
    deps.store.db.prepare("UPDATE item SET default_tax_code = 'UST81', kind = ? WHERE workspace_id = ? AND id = ?").run(kind, workspaceId, id);
    return id;
  };
  const product = item('Standuhr 1890', 'product', true);
  const service = item('Beratung', 'service', false);
  const location = must(call(deps, 'stock_location_upsert', { workspaceId, name: 'Lager', idempotencyKey: `${key}-l` }), 'stock_location_upsert').location.id;
  const set = (k, value) => must(call(deps, 'settings_set', { workspaceId, key: k, value, idempotencyKey: `${key}-set-${k}-${String(value)}` }), `settings_set ${k}`);
  const ctx = () => makeContext(deps.store, { workspaceId, actor: 'studio', clock: deps.clock, ids: deps.ids });
  const accountId = (number) => deps.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(workspaceId, number).id;
  return { deps, workspaceId, domestic, foreign, privat, product, service, location, set, ctx, accountId, key };
}

const po = (s, input, k) => call(s.deps, 'po_upsert', { workspaceId: s.workspaceId, idempotencyKey: k, ...input });

/** A sent order of `qty` products from `supplier`, received and posted. */
function receivedOrder(s, supplier, k, extra = {}) {
  const order = must(po(s, { supplierContactId: supplier, lines: [{ itemId: s.product, qty: 2, unitPriceRappen: 50000, taxCode: 'none' }], ...extra }, `${k}-po`), 'po');
  must(call(s.deps, 'po_send', { workspaceId: s.workspaceId, poId: order.poId, idempotencyKey: `${k}-send` }), 'po_send');
  const poLineId = s.deps.store.db.prepare('SELECT id FROM po_line WHERE workspace_id = ? AND po_id = ?').get(s.workspaceId, order.poId).id;
  const gr = must(call(s.deps, 'goods_receipt_create', { workspaceId: s.workspaceId, poId: order.poId, receivedAt: s.deps.clock.now().slice(0, 10), defaultLocationId: s.location, idempotencyKey: `${k}-gr` }), 'gr').goodsReceipt;
  must(call(s.deps, 'goods_receipt_upsert_lines', { workspaceId: s.workspaceId, grId: gr.id, ops: [{ op: 'add', poLineId, qty: 2 }], idempotencyKey: `${k}-ln` }), 'ln');
  must(call(s.deps, 'goods_receipt_post', { workspaceId: s.workspaceId, grId: gr.id, idempotencyKey: `${k}-post` }), 'post');
  return { poId: order.poId, grId: gr.id };
}

/** A posted supplier bill. */
function postedBill(s, vendorId, amountMinor, k, extra = {}) {
  const bill = must(
    call(s.deps, 'create_vendor_bill', { workspaceId: s.workspaceId, vendorId, billDate: s.deps.clock.now().slice(0, 10), amountMinor, expenseAccountId: s.accountId('4400'), idempotencyKey: `${k}-b`, ...extra }),
    'create_vendor_bill',
  );
  const id = bill.vendorBillId ?? bill.bill?.id ?? bill.vendorBill?.id;
  must(call(s.deps, 'post_vendor_bill', { workspaceId: s.workspaceId, vendorBillId: id, idempotencyKey: `${k}-bp` }), 'post_vendor_bill');
  return id;
}

// --- registration ---------------------------------------------------------------------------------------------

test('the three Pendenz queues are registered once', () => {
  const ids = ATTENTION_PROVIDERS.map((p) => p.queueId);
  for (const q of ['po_overdue', 'import_vat_expected', 'bezug_threshold', 'landed_cost_evv']) assert.equal(ids.filter((i) => i === q).length, 1, q);
});

// --- ek-ch-margin -------------------------------------------------------------------------------------------------

test('ek-ch-margin: off by default the flag cannot be set (setting_off, zero rows) and the line keeps its ordinary code', () => {
  const s = seed('mg0');
  const r = call(s.deps, 'item_set_margin_scheme', { workspaceId: s.workspaceId, itemId: s.product, marginScheme: true, idempotencyKey: 'mg0-1' });
  assert.equal(r.error, 'setting_off');
  assert.equal(count(s.deps, 'item', s.workspaceId, 'margin_scheme = 1'), 0, 'zero rows written');
  const order = must(po(s, { supplierContactId: s.privat, lines: [{ itemId: s.product, qty: 1, unitPriceRappen: 300000 }] }, 'mg0-po'), 'po');
  assert.equal(order.lines[0].taxCode, 'VST-M', 'off: the ordinary twin of the item code');
});

test('ek-ch-margin: on, a flagged item from a private seller fills none and a Vorsteuer code is refused with zero rows', () => {
  const s = seed('mg1');
  s.set('purchasing.margin_scheme', true);
  const flagged = must(call(s.deps, 'item_set_margin_scheme', { workspaceId: s.workspaceId, itemId: s.product, marginScheme: true, idempotencyKey: 'mg1-1' }), 'flag');
  assert.equal(flagged.marginScheme, true);
  const replay = must(call(s.deps, 'item_set_margin_scheme', { workspaceId: s.workspaceId, itemId: s.product, marginScheme: true, idempotencyKey: 'mg1-1' }), 'replay');
  assert.equal(replay.changed, true, 'a replay returns the first answer');

  const order = must(po(s, { supplierContactId: s.privat, lines: [{ itemId: s.product, qty: 1, unitPriceRappen: 300000 }] }, 'mg1-po'), 'po');
  assert.equal(order.lines[0].taxCode, 'none', 'no Vorsteuer on a Sammlerstück bought without Swiss VAT');

  const before = [count(s.deps, 'purchase_order', s.workspaceId), count(s.deps, 'po_line', s.workspaceId)];
  const refused = po(s, { supplierContactId: s.privat, lines: [{ itemId: s.product, qty: 1, unitPriceRappen: 300000, taxCode: 'VST-M' }] }, 'mg1-po2');
  assert.equal(refused.ok, false);
  assert.equal(refused.error, 'tax_code_margin_scheme');
  assert.deepEqual([count(s.deps, 'purchase_order', s.workspaceId), count(s.deps, 'po_line', s.workspaceId)], before, 'zero rows written');

  const dealer = must(po(s, { supplierContactId: s.domestic, lines: [{ itemId: s.product, qty: 1, unitPriceRappen: 300000 }] }, 'mg1-po3'), 'po');
  assert.equal(dealer.lines[0].taxCode, 'VST-M', 'a seller with a Swiss MWST number keeps the ordinary rule');

  const unflagged = must(po(s, { supplierContactId: s.privat, lines: [{ itemId: s.service, qty: 1, unitPriceRappen: 10000 }] }, 'mg1-po4'), 'po');
  assert.equal(unflagged.lines[0].taxCode, 'VST-M', 'an item without the flag is untouched');
});

test('ek-ch-margin: the flag is read through the amendment path too, and unflagging always works', () => {
  const s = seed('mg2');
  s.set('purchasing.margin_scheme', true);
  must(call(s.deps, 'item_set_margin_scheme', { workspaceId: s.workspaceId, itemId: s.product, marginScheme: true, idempotencyKey: 'mg2-1' }), 'flag');
  s.set('purchasing.margin_scheme', false);
  const order = must(po(s, { supplierContactId: s.privat, lines: [{ itemId: s.product, qty: 1, unitPriceRappen: 300000 }] }, 'mg2-po'), 'po');
  assert.equal(order.lines[0].taxCode, 'VST-M', 'with the setting off the flag is not read');
  const off = must(call(s.deps, 'item_set_margin_scheme', { workspaceId: s.workspaceId, itemId: s.product, marginScheme: false, idempotencyKey: 'mg2-2' }), 'unflag');
  assert.equal(off.marginScheme, false);
  assert.equal(count(s.deps, 'item', s.workspaceId, 'margin_scheme = 1'), 0);
});

test('ek-ch-margin: §H-TENANT, an item of another workspace is not_found', () => {
  const a = seed('mg3a');
  const { workspaceId: other } = mintWorkspace(a.deps, 'Andere Muster AG', 'c2-mg3-other');
  must(call(a.deps, 'settings_set', { workspaceId: other, key: 'purchasing.margin_scheme', value: true, idempotencyKey: 'mg3-set' }), 'set');
  const r = call(a.deps, 'item_set_margin_scheme', { workspaceId: other, itemId: a.product, marginScheme: true, idempotencyKey: 'mg3-1' });
  assert.equal(r.error, 'not_found');
  assert.equal(count(a.deps, 'item', a.workspaceId, 'margin_scheme = 1'), 0);
});

// --- ek-ch-evv ----------------------------------------------------------------------------------------------------

test('ek-ch-evv: a Veranlagungsverfügung on a receipt and on a bill, one row per record, a replay writes nothing twice', () => {
  const s = seed('ev1');
  const { grId } = receivedOrder(s, s.foreign, 'ev1');
  const filed = must(call(s.deps, 'evv_file', { workspaceId: s.workspaceId, entityKind: 'goods_receipt', entityId: grId, evvNumber: '26CHIM000000101', idempotencyKey: 'ev1-1' }), 'evv_file');
  assert.equal(filed.evvNumber, '26CHIM000000101');
  must(call(s.deps, 'evv_file', { workspaceId: s.workspaceId, entityKind: 'goods_receipt', entityId: grId, evvNumber: '26CHIM000000101', idempotencyKey: 'ev1-1' }), 'replay');
  assert.equal(count(s.deps, 'procurement_evv', s.workspaceId), 1);
  must(call(s.deps, 'evv_file', { workspaceId: s.workspaceId, entityKind: 'goods_receipt', entityId: grId, evvNumber: '26CHIM000000102', idempotencyKey: 'ev1-2' }), 'correct');
  assert.equal(count(s.deps, 'procurement_evv', s.workspaceId), 1, 'a correction replaces, never a second row');
  assert.equal(must(call(s.deps, 'evv_get', { workspaceId: s.workspaceId, entityKind: 'goods_receipt', entityId: grId }), 'get').evv.evvNumber, '26CHIM000000102');

  const billId = postedBill(s, s.foreign, 20000, 'ev1', { taxCode: 'IMPORT' });
  must(call(s.deps, 'evv_file', { workspaceId: s.workspaceId, entityKind: 'vendor_bill', entityId: billId, evvNumber: '26CHIM000000103', idempotencyKey: 'ev1-3' }), 'bill');
  assert.equal(count(s.deps, 'procurement_evv', s.workspaceId), 2);
});

test('ek-ch-evv: refusals write zero rows (unknown kind, missing file, another workspace)', () => {
  const s = seed('ev2');
  const { workspaceId: other } = mintWorkspace(s.deps, 'Andere Muster AG', 'c2-ev2-other');
  const { grId } = receivedOrder(s, s.foreign, 'ev2');
  const kind = call(s.deps, 'evv_file', { workspaceId: s.workspaceId, entityKind: 'contact', entityId: s.foreign, evvNumber: 'X1', idempotencyKey: 'ev2-1' });
  assert.equal(kind.error, 'invalid_input');
  const file = call(s.deps, 'evv_file', { workspaceId: s.workspaceId, entityKind: 'goods_receipt', entityId: grId, evvNumber: 'X1', fileId: 'nope', idempotencyKey: 'ev2-2' });
  assert.equal(file.error, 'not_found');
  const tenant = call(s.deps, 'evv_file', { workspaceId: other, entityKind: 'goods_receipt', entityId: grId, evvNumber: 'X1', idempotencyKey: 'ev2-3' });
  assert.equal(tenant.error, 'not_found', 'a receipt of another workspace reads as absent');
  assert.equal(count(s.deps, 'procurement_evv', s.workspaceId), 0);
  assert.equal(count(s.deps, 'procurement_evv', other), 0);
});

test('ek-ch-evv: an import bill without a Verfügung is a Pendenz under warn until one is filed on it', () => {
  const s = seed('ev3');
  const billId = postedBill(s, s.foreign, 8100, 'ev3', { taxCode: 'IMPORT' });
  const c = s.ctx();
  assert.equal(landedCostEvvProvider.count(c), 0, 'off by default');
  s.set('purchasing.evv_check', 'warn');
  const items = landedCostEvvProvider.list(c, { limit: 10 });
  assert.deepEqual(items.map((i) => i.entityId), [billId]);
  assert.equal(landedCostEvvProvider.count(c), 1);
  must(call(s.deps, 'evv_file', { workspaceId: s.workspaceId, entityKind: 'vendor_bill', entityId: billId, evvNumber: '26CHIM000000201', idempotencyKey: 'ev3-1' }), 'file');
  assert.equal(landedCostEvvProvider.count(c), 0);
});

test('ek-ch-evv: a landed-cost voucher with Einfuhrsteuer counts as proven once its receipt carries the Verfügung', () => {
  const s = seed('ev4', { registered: false });
  const { grId } = receivedOrder(s, s.foreign, 'ev4');
  const grLineId = s.deps.store.db.prepare('SELECT id FROM goods_receipt_doc_line WHERE workspace_id = ? AND gr_id = ?').get(s.workspaceId, grId).id;
  must(
    call(s.deps, 'landed_cost_voucher_create', {
      workspaceId: s.workspaceId,
      costLines: [{ componentType: 'import_vat', amountMinor: 8100 }],
      targetGrLineIds: [grLineId],
      inventoryAccountId: s.accountId('1200'),
      clearingAccountId: s.accountId('2300'),
      idempotencyKey: 'ev4-v',
    }),
    'voucher',
  );
  s.set('purchasing.evv_check', 'warn');
  const c = s.ctx();
  assert.equal(landedCostEvvProvider.count(c), 1);
  must(call(s.deps, 'evv_file', { workspaceId: s.workspaceId, entityKind: 'goods_receipt', entityId: grId, evvNumber: '26CHIM000000301', idempotencyKey: 'ev4-1' }), 'file');
  assert.equal(landedCostEvvProvider.count(c), 0, 'the receipt carries the proof');
  assert.equal(landedCostEvvProvider.list(c, { limit: 10 }).length, 0);
});

// --- ek-ch-import-goods -------------------------------------------------------------------------------------------

test('ek-ch-import-goods: goods received from abroad wait for the Einfuhrsteuer proof; DDP and a domestic supplier do not', () => {
  const s = seed('im1');
  const abroad = receivedOrder(s, s.foreign, 'im1a', { incoterm: 'DAP' });
  receivedOrder(s, s.foreign, 'im1b', { incoterm: 'DDP' });
  receivedOrder(s, s.domestic, 'im1c');
  const c = s.ctx();
  assert.equal(importVatExpectedProvider.count(c), 0, 'off by default');
  s.set('purchasing.import_vat_reminder', 'warn');
  const items = importVatExpectedProvider.list(c, { limit: 10 });
  assert.deepEqual(items.map((i) => i.entityId), [abroad.poId], 'only the DAP order from abroad');
  assert.equal(items[0].reasonCode, 'buyer_imports');
  must(call(s.deps, 'evv_file', { workspaceId: s.workspaceId, entityKind: 'goods_receipt', entityId: abroad.grId, evvNumber: '26CHIM000000401', idempotencyKey: 'im1-1' }), 'file');
  assert.equal(importVatExpectedProvider.count(c), 0, 'the Verfügung on the receipt clears it');
});

// --- ek-ch-bezug-threshold ----------------------------------------------------------------------------------------

test("ek-ch-bezug-threshold: CHF 10'000 exactly is not more than the threshold; one Rappen more raises the Pendenz", () => {
  const s = seed('bz1', { registered: false });
  postedBill(s, s.foreign, 600000, 'bz1a');
  postedBill(s, s.foreign, 400000, 'bz1b');
  postedBill(s, s.domestic, 900000, 'bz1c');
  const status = must(call(s.deps, 'bezug_threshold_status', { workspaceId: s.workspaceId }), 'status');
  assert.equal(status.totalRappen, 1000000, 'the domestic bill is not a purchase from abroad');
  assert.equal(status.exceeded, false, 'Art. 45 Abs. 2 lit. b: more than CHF 10 000');
  assert.equal(status.applies, true);
  const c = s.ctx();
  s.set('purchasing.bezug_threshold_check', 'warn');
  assert.equal(bezugThresholdProvider.count(c), 0);
  postedBill(s, s.foreign, 1, 'bz1d');
  assert.equal(bezugThresholdProvider.count(c), 1);
  const [item] = bezugThresholdProvider.list(c, { limit: 5 });
  assert.equal(item.amountMinor, 1000001);
  s.set('purchasing.bezug_threshold_check', 'off');
  assert.equal(bezugThresholdProvider.count(c), 0, 'off: no Pendenz');
});

test('ek-ch-bezug-threshold: a registered book gets no Pendenz (it declares every Bezug), the read still sums', () => {
  const s = seed('bz2');
  postedBill(s, s.foreign, 1200000, 'bz2a', { taxCode: 'BEZUG' });
  s.set('purchasing.bezug_threshold_check', 'warn');
  assert.equal(bezugThresholdProvider.count(s.ctx()), 0);
  const status = must(call(s.deps, 'bezug_threshold_status', { workspaceId: s.workspaceId }), 'status');
  assert.equal(status.applies, false);
});

// --- ek-send-reminder ---------------------------------------------------------------------------------------------

test('ek-send-reminder: the scheduler runs po_overdue_scan; one Pendenz per order and date, a second tick adds nothing', () => {
  const s = seed('ov1');
  const order = must(po(s, { supplierContactId: s.domestic, expectedOn: '2020-01-05', lines: [{ itemId: s.product, qty: 1, unitPriceRappen: 10000 }] }, 'ov1-po'), 'po');
  must(call(s.deps, 'po_send', { workspaceId: s.workspaceId, poId: order.poId, idempotencyKey: 'ov1-send' }), 'send');
  const scheduler = createScheduler(s.deps, { listWorkspaceIds: () => [s.workspaceId], runDue: () => {}, bankAutoSync: false, belegeingang: false, ruleMiner: false });
  const c = s.ctx();
  scheduler.autopilotTickOnce(s.workspaceId);
  assert.equal(poOverdueProvider.count(c), 0, 'off by default: nothing reported');
  assert.equal(s.deps.store.db.prepare('SELECT overdue_notified_on AS d FROM purchase_order WHERE id = ?').get(order.poId).d, null);

  s.set('purchasing.overdue_event', true);
  scheduler.autopilotTickOnce(s.workspaceId);
  const items = poOverdueProvider.list(c, { limit: 10 });
  assert.deepEqual(items.map((i) => i.entityId), [order.poId]);
  assert.equal(items[0].dueAt, '2020-01-05');
  scheduler.autopilotTickOnce(s.workspaceId);
  assert.equal(poOverdueProvider.count(c), 1, 'idempotent per order and expected date');
  const again = must(call(s.deps, 'po_overdue_scan', { workspaceId: s.workspaceId }), 'scan');
  assert.equal(again.overduePoId, null, 'the scan reports the order once per date');
});
