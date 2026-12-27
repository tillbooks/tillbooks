// J04 US-J04.9 (row stock-two): a line has a figure only once enough people have the same one. Synthetic books only.
import test from 'node:test';
import assert from 'node:assert/strict';

import { inventoryStocktakeCreate } from '../../dist/core/inventory/index.js';
import { book, copyRowsToNeighbour, stockItem } from '../sales/so-w0-support.mjs';

function counting(w, input = { countsPerLine: 2 }) {
  const { itemId, locationId } = stockItem(w, 10);
  const made = w.must('inventory_stocktake_create', { type: 'cycle', freezeAt: '2026-07-16', itemIds: [itemId], ...input, idempotencyKey: w.key('open') });
  const sessionId = made.session.id;
  const count = (countedQty, countedBy, extra = {}) =>
    w.run('inventory_stocktake_count', { sessionId, lines: [{ itemId, locationId, countedQty }], ...(countedBy === undefined ? {} : { countedBy }), idempotencyKey: w.key('count'), ...extra });
  const line = () => w.must('inventory_stocktake_report', { sessionId }).lines[0];
  const commit = () => w.run('inventory_stocktake_commit', { sessionId, idempotencyKey: w.key('commit') });
  return { made, itemId, locationId, sessionId, count, line, commit };
}
const onHand = (w, itemId) => w.store.db.prepare('SELECT SUM(qty) FROM stock_movement WHERE workspace_id = ? AND item_id = ?').pluck().get(w.workspaceId, itemId);
const entries = (w) => w.store.db.prepare('SELECT counted_by AS by, qty, superseded_at IS NULL AS stands FROM cycle_count_entry WHERE workspace_id = ? ORDER BY rowid').all(w.workspaceId);

test('one count per line is the default: one figure settles the line, and no new word is answered', () => {
  const w = book();
  const s = counting(w, {});
  assert.equal('countsPerLine' in s.made.session, false);
  const res = s.count(9);
  assert.equal(res.updatedLines[0].countedQty, 9);
  for (const key of ['countsTaken', 'counts', 'countsDiffer']) assert.equal(key in res.updatedLines[0], false, key);
  assert.deepEqual(entries(w), []);
  assert.deepEqual([s.count(9, 'Vera').error, s.count(9, 'Vera').field], ['invalid_input', 'countedBy']);
});

test('two people with the same figure settle the line; until then it blocks like an uncounted one', () => {
  const w = book();
  const s = counting(w);
  assert.equal(s.made.session.countsPerLine, 2);
  const one = s.count(9, 'Vera').updatedLines[0];
  assert.deepEqual([one.countedQty, one.status, one.countsTaken, 'counts' in one], [null, 'pending', 1, false], 'the first figure is not told');
  assert.equal(s.commit().error, 'uncounted_or_unapproved_lines');
  const two = s.count(9, 'Beat').updatedLines[0];
  assert.deepEqual([two.countedQty, two.status, two.countsDiffer, two.varianceQty], [9, 'review_required', false, -1]);
  w.must('inventory_stocktake_approve_lines', { sessionId: s.sessionId, lineIds: 'all_review_required', idempotencyKey: 'ok' });
  const done = s.commit();
  assert.deepEqual([done.ok, done.movementsMinted, onHand(w, s.itemId)], [true, 1, 9]);
});

test('the same person twice is one count, whatever the case of the name', () => {
  const w = book();
  const s = counting(w);
  s.count(9, 'Vera');
  const again = s.count(9, ' vera ').updatedLines[0];
  assert.deepEqual([again.countedQty, again.countsTaken], [null, 1]);
  s.count(9);
  assert.equal(s.line().countedQty, 9, 'the signed-in person is the second');
  assert.deepEqual(entries(w).map((e) => e.stands), [0, 1, 1]);
});

test('umlauts, their Unicode form and spaces make no second person; who entered it is kept', () => {
  for (const [first, second] of [['Ärni Jösl', 'ärni JÖSL'], ['Vera  Meier', 'Vera Meier'], ['Jo\u0308rg', 'J\u00f6rg'], ['Vera\u00a0Meier', ' vera meier']]) {
    const w = book();
    const s = counting(w);
    s.count(9, first);
    const again = s.count(9, second).updatedLines[0];
    assert.deepEqual([again.countsTaken, again.countedQty], [1, null], `${first} / ${second}`);
  }
  const w = book();
  const s = counting(w);
  s.count(9, 'Vera');
  s.count(9);
  assert.deepEqual(w.store.db.prepare('SELECT counted_by, entered_by FROM cycle_count_entry WHERE workspace_id = ? ORDER BY rowid').raw().all(w.workspaceId), [['Vera', 'user_1'], ['user_1', 'user_1']]);
});

test('counts under another company count for nothing', () => {
  const w = book();
  const s = counting(w);
  s.count(9, 'Vera');
  assert.equal(copyRowsToNeighbour(w, 'cycle_count_entry'), 1);
  assert.deepEqual([s.line().countsTaken, s.line().countedQty], [1, null]);
});

test('a later figure that changes nothing leaves the line as they agreed on it', () => {
  const w = book();
  const s = counting(w);
  for (const [qty, by] of [[10, 'Vera'], [10, 'Beat'], [7, 'Nina']]) s.count(qty, by);
  assert.deepEqual([s.line().countedQty, s.line().status, s.line().varianceQty], [10, 'approved', 0]);
});

test('they differ: both figures are shown, nothing is booked, and one more count decides', () => {
  const w = book();
  const s = counting(w);
  s.count(9, 'Vera');
  const differ = s.count(10, 'Beat').updatedLines[0];
  assert.deepEqual([differ.countedQty, differ.status, differ.countsDiffer, differ.counts], [null, 'pending', true, [{ countedBy: 'Vera', qty: 9, countedOn: '2026-07-16' }, { countedBy: 'Beat', qty: 10, countedOn: '2026-07-16' }]]);
  assert.equal(w.run('inventory_stocktake_approve_lines', { sessionId: s.sessionId, lineIds: [differ.id], idempotencyKey: 'no' }).error, 'uncounted_or_unapproved_lines');
  assert.equal(s.commit().error, 'uncounted_or_unapproved_lines');
  assert.deepEqual([s.count(10, 'Nina').updatedLines[0].countedQty, s.line().status], [10, 'approved']);
  // Two and two is a difference again.
  assert.deepEqual([s.count(9, 'Urs').updatedLines[0].countedQty, s.line().countsDiffer], [null, true]);
  assert.equal(s.count(10, 'Urs').updatedLines[0].countedQty, 10);
  assert.equal(s.commit().movementsMinted, 0);
});

test('an approved line that somebody counts anew loses its figure until they agree again', () => {
  const w = book();
  const s = counting(w);
  s.count(8, 'Vera');
  s.count(8, 'Beat');
  w.must('inventory_stocktake_approve_lines', { sessionId: s.sessionId, lineIds: 'all_review_required', idempotencyKey: 'ok' });
  s.count(7, 'Beat');
  assert.deepEqual([s.line().countedQty, s.line().status], [null, 'pending']);
  s.count(7, 'Vera');
  assert.deepEqual([s.line().countedQty, s.line().status], [7, 'review_required'], 'seven is approved anew');
});

test('a recount starts over for everybody and keeps what was counted', () => {
  const w = book();
  const s = counting(w);
  s.count(9, 'Vera');
  s.count(9, 'Beat');
  const lineId = s.line().id;
  w.must('inventory_stocktake_request_recount', { sessionId: s.sessionId, lineIds: [lineId], idempotencyKey: 're' });
  assert.deepEqual([s.line().countedQty, s.line().countsTaken], [null, 0]);
  s.count(9, 'Vera');
  assert.equal(s.line().countedQty, null);
  assert.equal(entries(w).length, 3);
});

test('the setting is for new sessions, one session may differ, and a bad number is refused', () => {
  const w = book();
  const before = counting(w, {});
  w.must('settings_set', { key: 'stock.counts_per_line', value: 3, idempotencyKey: 'set' });
  assert.equal(before.count(9).updatedLines[0].countedQty, 9);
  assert.equal(counting(w, {}).made.session.countsPerLine, 3);
  for (const countsPerLine of [0, 6, 1.5, '2']) assert.equal(w.run('inventory_stocktake_create', { countsPerLine, idempotencyKey: w.key('bad') }).error, 'invalid_input', String(countsPerLine));
});

test('fewer counts than the company wants: a person with the right, once; a reason is kept when given', () => {
  const w = book();
  const { itemId } = stockItem(w, 10);
  const ask = { type: 'cycle', freezeAt: '2026-07-16', itemIds: [itemId], countsPerLine: 1, idempotencyKey: 'one' };
  const why = { ...ask, overrideReason: ' Nur ein Regal ' };
  w.must('settings_set', { key: 'stock.counts_per_line', value: 2, idempotencyKey: 'set' });
  assert.equal(w.run('inventory_stocktake_create', { ...ask, overrideReason: 'x'.repeat(501) }).field, 'overrideReason');
  const seat = (ctx) => inventoryStocktakeCreate({ ...w.ctx, ...ctx }, why);
  const agent = seat({ actor: 'agent' });
  assert.deepEqual([agent.error, agent.override, agent.companyCounts, agent.setting], ['fewer_counts_than_company', 'person_only', 2, 'stock.counts_per_line']);
  const { capabilities } = w.ctx;
  assert.equal(seat({ capabilities: { ...capabilities, assert: (c) => (c === 'override_item_block' ? { ok: false, error: 'permission_denied' } : capabilities.assert(c)) } }).error, 'permission_denied');
  assert.equal(w.store.db.prepare('SELECT COUNT(*) FROM cycle_count_session').pluck().get(), 0);
  w.must('inventory_stocktake_create', { ...ask, idempotencyKey: 'plain' });
  assert.deepEqual(w.store.db.prepare("SELECT action, actor FROM audit_log WHERE action LIKE 'fewer_counts%'").raw().all(), [['fewer_counts_than_company: 1 of 2', 'user_1']]);
  const made = w.must('inventory_stocktake_create', why);
  assert.equal('countsPerLine' in made.session, false);
  // The same call again answers the same session and writes the reason once.
  assert.equal(w.must('inventory_stocktake_create', why).session.id, made.session.id);
  const log = () => w.store.db.prepare("SELECT action FROM audit_log WHERE workspace_id = ? AND entity_id = ? AND action LIKE 'fewer%'").pluck().all(w.workspaceId, made.session.id);
  assert.deepEqual(log(), ['fewer_counts_than_company: 1 of 2: Nur ein Regal']);
  // As many or more need no word, for an agent either.
  for (const countsPerLine of [2, 3]) assert.ok(inventoryStocktakeCreate({ ...w.ctx, actor: 'agent' }, { ...ask, countsPerLine, idempotencyKey: w.key('more') }).ok);
});

test('the older stocktake takes one figure per line, so it is no way past two; with one count it opens as before', () => {
  const w = book();
  const { itemId, locationId } = stockItem(w, 10);
  const open = (idempotencyKey) => w.run('stock_stocktake_open', { frozenAt: '2026-07-16', locationId, idempotencyKey });
  const before = open('a');
  assert.ok(before.ok);
  w.must('settings_set', { key: 'stock.counts_per_line', value: 2, idempotencyKey: 'set' });
  const no = open('b');
  assert.deepEqual([no.error, no.companyCounts, no.setting], ['one_count_only', 2, 'stock.counts_per_line']);
  assert.equal(open('a').session.id, before.session.id);
  // One that was open already goes on, as every session keeps the number it was opened with.
  assert.ok(w.run('stock_stocktake_count', { sessionId: before.session.id, itemId, locationId, countedQty: 10, idempotencyKey: 'c' }).ok);
});

test('the same key again writes no second count', () => {
  const w = book();
  const s = counting(w);
  const first = s.count(9, 'Vera', { idempotencyKey: 'k' });
  assert.deepEqual(s.count(9, 'Vera', { idempotencyKey: 'k' }), first);
  assert.equal(entries(w).length, 1);
});

test('a count is never edited, deleted or changed after the commit', () => {
  const w = book();
  const s = counting(w);
  s.count(10, 'Vera');
  s.count(10, 'Beat');
  assert.ok(s.commit().ok);
  assert.equal(s.count(9, 'Vera').error, 'stocktake_not_open');
  for (const sql of ['DELETE FROM cycle_count_entry', 'UPDATE cycle_count_entry SET qty = 1', "UPDATE cycle_count_entry SET superseded_at = 'x'"]) {
    assert.throws(() => w.store.db.prepare(sql).run(), /cycle_count_entry_immutable/, sql);
  }
});

test('§H-TENANT: another company neither counts here nor sees who did', () => {
  const w = book();
  const s = counting(w);
  s.count(9, 'Vera');
  const other = book({ store: w.store, ids: w.ids, name: 'Nachbar GmbH' });
  assert.equal(other.run('inventory_stocktake_count', { sessionId: s.sessionId, lines: [{ itemId: s.itemId, locationId: s.locationId, countedQty: 9 }], countedBy: 'Beat', idempotencyKey: 'x' }).error, 'not_found');
  assert.equal(other.run('inventory_stocktake_report', { sessionId: s.sessionId }).error, 'not_found');
  assert.equal(s.line().countsTaken, 1);
});
