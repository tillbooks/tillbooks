/**
 * D353 (D02 §7g, US-D02.87): an order on hold is not sent, mailed, amended by paper, called off or received until
 * somebody releases it; closing the rest and cancelling stay possible. SYNTHETIC BY CONSTRUCTION.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { withinAutomationFire } from '../../dist/core/access/accessWrite.js';
import { handleRest } from '../../dist/api/rest.js';
import { mintWorkspace } from '../api/support.mjs';
import { world } from './purchase-world.mjs';

const ON = { 'purchasing.order_hold': 'send_and_receive' };
const w = (key, settings = ON) => world(key, { factor: 1, price: 200, settings });
const held = (r) => {
  assert.equal(r.error, 'order_on_hold', JSON.stringify(r).slice(0, 300));
  return r;
};
const poOf = (s, poId) => s.read('po_get', { poId }).po;

test('US-D02.87: off, the default, nothing is held and the order reads as before', () => {
  const s = w('oh-off', {});
  const poId = s.draft({ qty: 5 });
  assert.equal(s.run('po_hold', { poId, reason: 'Preis offen' }).error, 'setting_off');
  assert.equal(poOf(s, poId).hold, null);
  s.must('po_send', { poId });
});

test('a held draft is not sent; the refusal says why; released, it goes out as it was', () => {
  const s = w('oh-send');
  const poId = s.draft({ qty: 5 });
  const before = poOf(s, poId);
  assert.equal(s.run('po_hold', { poId, reason: '  ' }).error, 'reason_required');
  s.must('po_hold', { poId, reason: 'Preis offen' });
  assert.equal(poOf(s, poId).status, 'draft');
  assert.equal(poOf(s, poId).hold.reason, 'Preis offen');
  assert.equal(s.run('po_hold', { poId, reason: 'nochmals' }).error, 'invalid_transition');
  const r = s.run('po_send', { poId });
  held(r);
  assert.equal(r.reason, 'Preis offen');
  s.must('po_release', { poId, note: 'geklärt' });
  const after = poOf(s, poId);
  assert.equal(before.lastRelease, null);
  assert.deepEqual([after.lastRelease.note, after.lastRelease.by], ['geklärt', 'studio']);
  assert.deepEqual({ ...after, updatedAt: 0, lastRelease: null }, { ...before, updatedAt: 0 }, 'nothing but the hold changed');
  assert.equal(s.run('po_release', { poId }).error, 'invalid_transition');
  s.must('po_send', { poId });
});

test('a sent order on hold: no mail, no amendment, no receipt opened, posted or recorded; no quantity and no stock moves', () => {
  const s = w('oh-recv');
  const poId = s.draft({ qty: 5 });
  s.must('po_send', { poId });
  const line = s.read('po_get', { poId }).lines[0];
  const open = s.must('goods_receipt_create', { poId, receivedAt: '2026-07-16', defaultLocationId: s.location }).goodsReceipt.id;
  s.must('goods_receipt_upsert_lines', { grId: open, ops: [{ op: 'add', poLineId: line.id, qty: 2 }] });
  const a = s.must('po_amendment_start', { poId, reason: 'mehr' }).amendment.id;
  s.must('po_amendment_update_lines', { amendmentId: a, changes: [{ op: 'change', poLineId: line.id, qty: 9 }] });
  s.must('po_hold', { poId, reason: 'falsche Farbe' });
  const rows = () => [s.count('stock_movement'), s.one('SELECT received_qty AS q, qty FROM po_line WHERE id = ?', line.id), s.count('goods_receipt_doc')];
  const was = rows();
  held(s.run('po_mail', { poId, confirmed: true }));
  held(s.run('po_amendment_apply', { amendmentId: a, idempotencyKey: 'oh-apply' }));
  held(s.run('goods_receipt_create', { poId, receivedAt: '2026-07-16', defaultLocationId: s.location, idempotencyKey: 'oh-gr' }));
  held(s.run('goods_receipt_post', { grId: open, idempotencyKey: 'oh-post' }));
  held(s.run('receipt_record', { poId, locationId: s.location, lines: [{ poLineId: line.id, qty: 1 }], idempotencyKey: 'oh-rr' }));
  assert.deepEqual(rows(), was);
  s.must('po_release', { poId });
  s.must('goods_receipt_post', { grId: open });
  s.must('po_amendment_apply', { amendmentId: a });
});

test('purchasing.order_hold = send: goods still come in, the paper still waits', () => {
  const s = w('oh-only-send', { 'purchasing.order_hold': 'send' });
  const poId = s.draft({ qty: 5 });
  s.must('po_send', { poId });
  s.must('po_hold', { poId, reason: 'Preis offen' });
  held(s.run('po_mail', { poId, confirmed: true }));
  const line = s.read('po_get', { poId }).lines[0];
  s.must('receipt_record', { poId, locationId: s.location, lines: [{ poLineId: line.id, qty: 5 }] });
  assert.equal(poOf(s, poId).status, 'received');
  assert.equal(poOf(s, poId).hold.reason, 'Preis offen');
});

test('a held agreement is not called off; a held order can still be closed or cancelled, then not held', () => {
  const s = w('oh-blanket');
  const blanketId = s.draft({ qty: 100 }, { kind: 'blanket' });
  s.must('po_send', { poId: blanketId });
  const callOff = (qty) => s.must('po_upsert', { supplierContactId: s.vendor, blanketId, lines: [{ itemId: s.item, qty, taxCode: 'VST-M' }] }).poId;
  const before = callOff(3);
  const onItsWay = callOff(2);
  s.must('po_send', { poId: onItsWay });
  s.must('po_hold', { poId: blanketId, reason: 'neue Konditionen' });
  const waits = held(s.run('po_send', { poId: before }));
  assert.deepEqual([waits.poId, waits.kind], [blanketId, 'blanket'], 'a call-off drafted before waits with its agreement, which is named');
  assert.equal(s.stock(), 0);
  s.receive(onItsWay, 2);
  assert.equal(s.stock(), 2, 'one sent before still arrives');
  held(s.run('po_upsert', { supplierContactId: s.vendor, blanketId, lines: [{ itemId: s.item, qty: 5, taxCode: 'VST-M' }], idempotencyKey: 'oh-call' }));
  const sent = s.draft({ qty: 5 });
  s.must('po_send', { poId: sent });
  s.must('po_hold', { poId: sent, reason: 'x' });
  s.must('po_close_short', { poId: sent });
  assert.equal(s.run('po_release', { poId: sent }).error, 'invalid_transition', 'a closed order is not held');
  const draft = s.draft({ qty: 5 });
  s.must('po_hold', { poId: draft, reason: 'x' });
  s.must('po_cancel', { poId: draft });
  assert.equal(s.run('po_hold', { poId: s.draft({ qty: 1 }), reason: 'x'.repeat(501) }).error, 'text_too_long');
  const gone = s.draft({ qty: 5 });
  s.must('po_cancel', { poId: gone });
  assert.equal(s.run('po_hold', { poId: gone, reason: 'x' }).error, 'invalid_transition');
});

test('switched off, a held order is free; switched on again it is held again', () => {
  const s = w('oh-toggle');
  const poId = s.draft({ qty: 5 });
  s.must('po_hold', { poId, reason: 'x' });
  s.set('purchasing.order_hold', 'off');
  assert.equal(poOf(s, poId).hold, null);
  s.set('purchasing.order_hold', 'send_and_receive');
  held(s.run('po_send', { poId }));
});

test('who releases: another person, or who may book; under both never an automation', () => {
  const s = w('oh-who', { ...ON, 'purchasing.order_hold_release': 'other_person' });
  const poId = s.draft({ qty: 5 });
  s.must('po_hold', { poId, reason: 'x' });
  assert.equal(s.run('po_release', { poId }).error, 'release_by_holder');
  const auto = withinAutomationFire('automation_rule', () => s.run('po_release', { poId }));
  assert.equal(auto.error, 'person_only');
  s.db.prepare('UPDATE purchase_order SET hold_by = NULL WHERE id = ?').run(poId);
  assert.equal(s.run('po_release', { poId }).error, 'release_by_holder', 'a hold that names nobody is not released blind');
  s.set('purchasing.order_hold_release', 'approver');
  assert.equal(withinAutomationFire('automation_rule', () => s.run('po_release', { poId })).error, 'person_only');
  s.must('po_release', { poId });
});

test('idempotent on the rows and the audit; another company sees and changes nothing', () => {
  const s = w('oh-idem');
  const poId = s.draft({ qty: 5 });
  const audits = () => s.one("SELECT COUNT(*) AS n FROM audit_log WHERE entity_id = ? AND action IN ('hold','release')", poId).n;
  const first = s.run('po_hold', { poId, reason: 'x', idempotencyKey: 'k' });
  assert.deepEqual(s.run('po_hold', { poId, reason: 'x', idempotencyKey: 'k' }), first);
  assert.equal(audits(), 1);
  const other = mintWorkspace({ ...s.deps, actor: 'studio' }, 'Andere Firma GmbH', 'oh-other').workspaceId;
  const there = (name, input) => handleRest(name, { workspaceId: other, ...input }, { ...s.deps, actor: 'studio' }).body;
  there('settings_set', { key: 'purchasing.order_hold', value: 'send_and_receive', reason: 'Testfall', idempotencyKey: 'a' });
  assert.equal(there('po_release', { poId, idempotencyKey: 'b' }).error, 'not_found');
  assert.equal(there('po_hold', { poId, reason: 'y', idempotencyKey: 'c' }).error, 'not_found');
  s.run('po_release', { poId, idempotencyKey: 'r' });
  s.run('po_release', { poId, idempotencyKey: 'r' });
  assert.equal(audits(), 2);
});
