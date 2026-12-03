/**
 * D235 critic round 5 (25.11.2026), D03 §11. MAJOR: a retired (discarded or reversed) year-end accrual gets a
 * fresh proposal key, so a re-run drafts a new Abgrenzung instead of answering ok with the retired row. A live
 * draft or posted one still replays and still blocks a second proposal (round 4). Synthetic data only
 * (Atelier Feldmann GmbH, invented amounts).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book, confirmedOrder } from './so-w0-support.mjs';

const set = (w, key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key('set') });
const setup = () => {
  const w = book({ at: '2026-12-10T09:00:00.000Z' });
  set(w, 'sales_orders.year_end_accrual', 'propose');
  confirmedOrder(w, [{ description: 'Montage', quantityMilli: 1000, unitPriceMinor: 480000, taxCode: 'UST81' }]);
  return w;
};
const prop = (w) => w.must('sales_order_year_end_accruals', { closingDate: '2026-12-31' }).proposals[0];
const live = (w) =>
  w.store.db.prepare("SELECT COUNT(*) AS n FROM accrual WHERE workspace_id = ? AND status IN ('draft', 'posted')").get(w.workspaceId).n;

test('Q1: draft, discard, re-run: the proposal drafts a NEW accrual, not the discarded one', () => {
  const w = setup();
  const p = prop(w);
  const a = w.must('accrual_create', p.accrualCreate);
  assert.equal(w.must('accrual_create', p.accrualCreate).accrual.id, a.accrual.id, 'a live draft replays');
  w.must('accrual_discard', { accrualId: a.accrual.id, reason: 'falsch', idempotencyKey: w.key('dis') });
  const p2 = prop(w);
  assert.equal(p2.existingAccrual, null);
  assert.notEqual(p2.accrualCreate.idempotencyKey, p.accrualCreate.idempotencyKey);
  const b = w.must('accrual_create', p2.accrualCreate);
  assert.notEqual(b.accrual.id, a.accrual.id);
  assert.equal(b.accrual.status, 'draft');
  assert.equal(live(w), 1);
  const p3 = prop(w);
  assert.equal(p3.existingAccrual.id, b.accrual.id, 'the new live draft blocks a second proposal');
  assert.equal(p3.accrualCreate, null);
});

test('Q2: post, reverse, re-run: the proposal drafts a NEW accrual, not the reversed one', () => {
  const w = setup();
  const p = prop(w);
  const a = w.must('accrual_create', p.accrualCreate);
  w.must('accrual_post', { accrualId: a.accrual.id, idempotencyKey: w.key('post') });
  w.must('accrual_reverse', { accrualId: a.accrual.id, reason: 'falsches Bilanzkonto', idempotencyKey: w.key('rev') });
  const p2 = prop(w);
  assert.equal(p2.existingAccrual, null);
  const b = w.must('accrual_create', p2.accrualCreate);
  assert.notEqual(b.accrual.id, a.accrual.id);
  assert.equal(b.accrual.status, 'draft');
  w.must('accrual_discard', { accrualId: b.accrual.id, reason: 'nochmals', idempotencyKey: w.key('dis') });
  const c = w.must('accrual_create', prop(w).accrualCreate);
  assert.ok(c.accrual.id !== a.accrual.id && c.accrual.id !== b.accrual.id, 'a second retirement gets a third key');
  assert.equal(c.accrual.status, 'draft');
});
