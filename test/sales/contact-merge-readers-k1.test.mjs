// K1 (US-C00.8, paper critic finding 2): the resolve-on-read readers see a merged party as ONE. A frozen
// row (a posted bill, a booked bank line) keeps naming the tombstone; each reader here filters over the
// survivor's merge identity. Each test reproduces the split first (the figure the reader returned
// before K1) and then asserts the union.
//
// SYNTHETIC BY CONSTRUCTION: invented names and a hand-spelled statement.

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { world, importLines, must } from '../banking/bank-inbox-support.mjs';
import { refundableVatGuthabenOf } from '../../dist/core/banking/anzahlungVat.js';
import { bookBankLine } from '../../dist/core/banking/index.js';
import { settingsSet } from '../../dist/core/settings/index.js';
import { createContact, mergeContacts } from '../../dist/core/sales/index.js';

const call = (deps, name, input) => getAction(name).run(deps, input);
const ok = (res, what) => {
  assert.equal(res.ok, true, `${what} failed: ${JSON.stringify(res)}`);
  return res;
};

test('refundableVatGuthabenOf: the duplicate\'s receipt-VAT Guthaben is the survivor\'s', () => {
  const t = world();
  must(settingsSet(t.ctx, { key: 'bank.anzahlung_vat', value: true, reason: 'Art. 40 MWSTG', idempotencyKey: 'vat-on' }), 'setting');
  const line = importLines(t, {
    statementId: 'k1v',
    from: '2026-09-01',
    to: '2026-09-30',
    entries: [{ ref: 'AN', amountMinor: 108100, cd: 'CRDT', date: '2026-09-20', name: 'Doppel AG', ustrd: 'Anzahlung' }],
  }).lines['AN'];
  const dup = must(createContact(t.ctx, { partyRole: 'customer', name: 'Doppel AG', idempotencyKey: 'dup' }), 'dup').contact.id;
  const booked = must(bookBankLine(t.ctx, { bankTxnId: line, target: { kind: 'contact', contactId: dup }, idempotencyKey: 'b' }), 'book');
  must(mergeContacts(t.ctx, { sourceId: dup, targetId: t.customerId, idempotencyKey: 'm' }), 'merge');
  const open = refundableVatGuthabenOf(t.ctx, t.customerId);
  assert.deepEqual(open.map((g) => g.paymentId), [booked.paymentId], 'the reproduction: before K1 the survivor had none');
  assert.deepEqual(refundableVatGuthabenOf(t.ctx, dup), open, 'the tombstone id reads the same identity');
});

test('three-way match: a merged vendor\'s posted bill still finds the PO the merge moved to the survivor', () => {
  const deps = freshDeps();
  deps.actor = 'studio';
  const { workspaceId, accId } = mintWorkspace(deps, 'Einkauf AG', 'k1-3wm');
  const run = (name, input) => ok(call(deps, name, { workspaceId, ...input }), name);
  run('vat_seed_defaults', {});
  run('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
  const dup = run('create_contact', { partyRole: 'vendor', name: 'Lieferant Doppel GmbH', idempotencyKey: 'v-dup' }).contact.id;
  const keep = run('create_contact', { partyRole: 'vendor', name: 'Lieferant GmbH', idempotencyKey: 'v-keep' }).contact.id;
  const item = run('create_item', { name: 'Rohstoff', defaultUnitPriceMinor: 12000, idempotencyKey: 'i' }).item.id;
  deps.store.db.prepare('UPDATE item SET track_stock = 1, cost_price_minor = ? WHERE workspace_id = ? AND id = ?').run(9000, workspaceId, item);
  const location = run('stock_location_upsert', { name: 'Wareneingang', idempotencyKey: 'l' }).location.id;
  const po = run('po_upsert', { supplierContactId: dup, lines: [{ itemId: item, qty: 10, unitPriceRappen: 10000 }], idempotencyKey: 'po' });
  run('po_send', { poId: po.poId, idempotencyKey: 'send' });
  const lineId = call(deps, 'po_get', { workspaceId, poId: po.poId }).lines[0].id;
  run('receipt_record', { poId: po.poId, locationId: location, lines: [{ poLineId: lineId, qty: 10 }], idempotencyKey: 'r' });
  const billId = run('create_vendor_bill', { taxCode: 'none', vendorId: dup, billDate: '2026-03-05', amountMinor: 100000, amountIsGross: false, expenseAccountId: accId('6500'), idempotencyKey: 'bill' }).vendorBillId;
  run('post_vendor_bill', { vendorBillId: billId, idempotencyKey: 'post' });

  run('contacts_merge', { sourceId: dup, targetId: keep, idempotencyKey: 'm' });
  const frozen = deps.store.db.prepare('SELECT contact_id AS c FROM vendor_bill WHERE workspace_id = ? AND id = ?').get(workspaceId, billId).c;
  assert.equal(frozen, dup, 'the posted bill keeps naming the tombstone');
  const evaluation = run('match_three_way_evaluate', { billId }).evaluation;
  assert.equal(evaluation.poId, po.poId, 'the reproduction: before K1 this was no_candidate_po');
  assert.equal(evaluation.supplierId, keep);
  assert.equal(evaluation.status, 'matched');
  // K1 r2 (code critic finding 4): the D02 `match_bill` verb compares survivors too (it refused
  // `supplier_mismatch` once the merge moved the PO).
  const matched = run('match_bill', { poId: po.poId, billId, idempotencyKey: 'mb' });
  assert.equal(matched.ok, true);
  deps.store.close();
});

test('the receipt list on the survivor shows the duplicate\'s posted receipt (code critic r2 finding 7)', () => {
  const deps = freshDeps();
  deps.actor = 'studio';
  const { workspaceId } = mintWorkspace(deps, 'Lager AG', 'k1-gr');
  const run = (name, input) => ok(call(deps, name, { workspaceId, ...input }), name);
  const dup = run('create_contact', { partyRole: 'vendor', name: 'Lieferant Doppel GmbH', idempotencyKey: 'gr-dup' }).contact.id;
  const keep = run('create_contact', { partyRole: 'vendor', name: 'Lieferant GmbH', idempotencyKey: 'gr-keep' }).contact.id;
  const item = run('create_item', { name: 'Rohstoff', defaultUnitPriceMinor: 12000, idempotencyKey: 'gr-i' }).item.id;
  deps.store.db.prepare('UPDATE item SET track_stock = 1 WHERE workspace_id = ? AND id = ?').run(workspaceId, item);
  const location = run('stock_location_upsert', { name: 'Wareneingang', idempotencyKey: 'gr-l' }).location.id;
  const po = run('po_upsert', { supplierContactId: dup, lines: [{ itemId: item, qty: 5, unitPriceRappen: 1000 }], idempotencyKey: 'gr-po' });
  run('po_send', { poId: po.poId, idempotencyKey: 'gr-send' });
  const gr = run('goods_receipt_create', { poId: po.poId, receivedAt: '2026-03-05', defaultLocationId: location, idempotencyKey: 'gr-c' }).goodsReceipt;
  // Posted before the merge: a posted receipt is stock provenance and keeps naming the duplicate.
  deps.store.db.prepare("UPDATE goods_receipt_doc SET status = 'posted' WHERE workspace_id = ? AND id = ?").run(workspaceId, gr.id);
  run('contacts_merge', { sourceId: dup, targetId: keep, idempotencyKey: 'gr-m' });
  const frozen = deps.store.db.prepare('SELECT supplier_contact_id AS s FROM goods_receipt_doc WHERE workspace_id = ? AND id = ?').get(workspaceId, gr.id).s;
  assert.equal(frozen, dup);
  const receipts = run('goods_receipt_list', { supplierContactId: keep, status: 'posted' });
  assert.deepEqual(receipts.goodsReceipts.map((r) => r.id), [gr.id], 'the reproduction: a raw filter on the survivor found none');
  deps.store.close();
});
