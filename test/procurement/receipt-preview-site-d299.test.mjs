// @ts-nocheck
/**
 * D299 in the goods-receipt preview: a receipt into a warehouse that refuses the item (`not_kept`, or a `refuse`
 * purchase block) previewed clean (`issues: []`, `postable: true`) while `goods_receipt_post` then refused it. The
 * preview now asks the same chokepoint (`decideSiteMovement`, no override ask) for each line that moves stock and
 * names the refusal in the line's `issues` plus `siteBlock` (code, item, warehouse, whether the override can be
 * asked). It writes nothing (no override row, no audit row). With the keys off the preview answers byte-identical
 * (D278). Synthetic data only (invented names and amounts).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book } from '../sales/so-w0-support.mjs';
import { getAction } from '../../dist/api/registry.js';

function setup({ rule = null, siteRecords = 'on' } = {}) {
  const w = book({ registered: false });
  w.must('settings_set', { key: 'items.site_records', value: 'on', idempotencyKey: w.key('s') });
  const north = w.must('warehouse_create', { code: 'NORD', name: 'Lager Nord', idempotencyKey: w.key('wn') }).warehouse.id;
  const locNorth = w.must('location_create', { warehouseId: north, code: 'N1', name: 'Regal N1', idempotencyKey: w.key('ln') }).location.id;
  const itemId = w.must('create_item', { name: 'Vorschau-Artikel', defaultUnitPriceMinor: 2500, kind: 'product', stockType: 'stocked', idempotencyKey: w.key('it') }).item.id;
  const vendor = w.must('create_contact', { partyRole: 'vendor', name: 'Vorschau Lieferant AG', idempotencyKey: w.key('v') }).contact.id;
  const po = w.must('po_upsert', { supplierContactId: vendor, lines: [{ itemId, qty: 3, unitPriceRappen: 1000 }], idempotencyKey: w.key('po') });
  w.must('po_send', { poId: po.poId, idempotencyKey: w.key('send') });
  if (rule !== null) w.must('item_site_set', { itemId, warehouseId: north, ...rule, idempotencyKey: w.key('rule') });
  if (siteRecords !== 'on') w.must('settings_set', { key: 'items.site_records', value: siteRecords, idempotencyKey: w.key('s2') });
  const gr = w.must('goods_receipt_create', { poId: po.poId, receivedAt: '2026-07-01', defaultLocationId: locNorth, idempotencyKey: w.key('gr') }).goodsReceipt;
  const poLineId = w.must('po_get', { poId: po.poId }).lines[0].id;
  w.must('goods_receipt_upsert_lines', { grId: gr.id, ops: [{ op: 'add', poLineId, qty: 3, locationId: locNorth }], idempotencyKey: w.key('gl') });
  return { w, north, locNorth, itemId, grId: gr.id };
}
const count = (w, table) => w.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?`).get(w.workspaceId).n;

for (const [rule, code] of [[{ stockType: 'not_kept' }, 'item_not_kept_here'], [{ purchaseBlock: 'refuse' }, 'item_blocked_for_purchase']]) {
  test(`preview of a receipt into a refusing site lists the issue (${code}) and writes nothing; the post agrees`, () => {
    const { w, north, locNorth, itemId, grId } = setup({ rule });
    const before = ['stock_movement', 'item_block_override', 'audit_log'].map((t) => count(w, t));
    const p = w.must('goods_receipt_preview', { grId });
    assert.equal(p.postable, false);
    assert.equal(p.lines.length, 1);
    assert.deepEqual(p.lines[0].issues, [code]);
    assert.deepEqual(p.lines[0].siteBlock, { code, itemId, warehouseId: north, locationId: locNorth, overrideAskable: false });
    assert.deepEqual(['stock_movement', 'item_block_override', 'audit_log'].map((t) => count(w, t)), before, 'the preview writes nothing');
    // The post refuses with the same code: preview and post agree.
    assert.equal(w.run('goods_receipt_post', { grId, idempotencyKey: w.key('gp0') }).error, code);
    // With items.blocks.override on, the preview says the override can be asked, and the post with it passes.
    w.must('settings_set', { key: 'items.blocks.override', value: 'by_right_reason', idempotencyKey: w.key('ov') });
    assert.equal(w.must('goods_receipt_preview', { grId }).lines[0].siteBlock.overrideAskable, true);
    assert.equal(count(w, 'item_block_override'), 0);
    w.must('goods_receipt_post', { grId, overrideBlock: true, overrideReason: 'Vorschau-Fund', idempotencyKey: w.key('gp1') });
    assert.equal(count(w, 'item_block_override'), 1);
  });
}

test('the override offer follows the caller: the agent seat on the agent role is not offered it (no right to override_item_block)', () => {
  const { w, grId } = setup({ rule: { stockType: 'not_kept' } });
  w.must('settings_set', { key: 'items.blocks.override', value: 'by_right_reason', idempotencyKey: w.key('ov') });
  w.must('invite_member', { email: 'zweite@beispiel.ch', role: 'bookkeeper', idempotencyKey: w.key('inv') });
  const seat = w.must('list_members', {}).members.find((m) => m.actorId === 'agent');
  w.must('set_role', { memberId: seat.memberId, role: 'agent' });
  const audits = count(w, 'audit_log');
  const r = getAction('goods_receipt_preview').run({ ...w.ctx, actor: 'agent' }, { workspaceId: w.workspaceId, grId });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.lines[0].siteBlock.overrideAskable, false, 'the agent holds no override right');
  assert.equal(count(w, 'audit_log'), audits, 'asking the right writes nothing');
  assert.equal(w.must('goods_receipt_preview', { grId }).lines[0].siteBlock.overrideAskable, true, 'the owner is offered it');
});

/** The preview with every generated id taken out, so two books are compared by what they say. */
function said(w, grId) {
  const p = w.must('goods_receipt_preview', { grId });
  return JSON.stringify(p, (k, v) => (/(^id$|Id$|^number$)/.test(k) ? undefined : v));
}

test('D278: with the keys off, the preview of a book with a hidden refusing row is byte-identical to a plain one', () => {
  const plain = setup({ siteRecords: 'off' });
  const hidden = setup({ rule: { stockType: 'not_kept', purchaseBlock: 'refuse' }, siteRecords: 'off' });
  const a = said(plain.w, plain.grId);
  const b = said(hidden.w, hidden.grId);
  assert.equal(b, a);
  assert.ok(!a.includes('siteBlock') && a.includes('"postable":true'), a);
});
