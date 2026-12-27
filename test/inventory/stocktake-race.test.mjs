// J04 US-J04.10 and J01 US-J01.14: two people at the same moment on one count or one lot. Synthetic books only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { fixedClock } from '../../dist/core/clock.js';
import { systemIdGen } from '../../dist/core/ids.js';
import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { AT, book, stockItem } from '../sales/so-w0-support.mjs';

const onHand = (w, itemId) => w.store.db.prepare('SELECT COALESCE(SUM(qty), 0) FROM stock_movement WHERE workspace_id = ? AND item_id = ?').pluck().get(w.workspaceId, itemId);

/** `other` runs in a second process the moment this one asks for the write lock: what was read before it is out of date. */
function race(make) {
  const dir = mkdtempSync(join(tmpdir(), 'till-count-race-'));
  const clock = fixedClock(AT);
  const store = new SqliteStore({ clock, location: join(dir, 'book.db') });
  const second = new SqliteStore({ clock, location: join(dir, 'book.db') });
  try {
    const w = book({ store, ids: systemIdGen });
    const { mine, other, look } = make(w);
    let theirs;
    const tx = store.tx.bind(store);
    store.tx = (fn) => {
      theirs ??= getAction(other[0]).run({ store: second, clock, ids: systemIdGen, actor: 'user_1', embedder: true }, { workspaceId: w.workspaceId, ...other[1], idempotencyKey: 'theirs' });
      return tx(fn);
    };
    const answer = w.run(mine[0], { ...mine[1], idempotencyKey: 'mine' });
    store.tx = tx;
    assert.ok(theirs.ok, JSON.stringify(theirs));
    look(answer, w);
  } finally {
    second.db.close();
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Ten on the shelf, one line, counted as said. */
function session(w, countsPerLine, counts) {
  const it = stockItem(w, 10, 'Dose');
  const made = w.must('inventory_stocktake_create', { type: 'cycle', freezeAt: AT.slice(0, 10), itemIds: [it.itemId], countsPerLine, idempotencyKey: 'open' });
  const id = made.session.id;
  const count = (countedQty, countedBy) => ({ sessionId: id, lines: [{ itemId: it.itemId, locationId: it.locationId, countedQty }], ...(countedBy ? { countedBy } : {}) });
  counts.forEach(([q, by], i) => w.must('inventory_stocktake_count', { ...count(q, by), idempotencyKey: `count-${i}` }));
  const line = () => w.must('inventory_stocktake_get', { sessionId: id }).lines[0];
  return { ...it, id, count, line, lineId: made.lines[0].id };
}
const approve = (s, extra = {}) => ['inventory_stocktake_approve_lines', { sessionId: s.id, lineIds: 'all_review_required', ...extra }];

for (const [name, perLine, counts, other] of [
  ['a recount is asked', 1, [[9]], (s) => ['inventory_stocktake_request_recount', { sessionId: s.id, lineIds: [s.lineId] }]],
  ['a second count differs', 2, [[9, 'Ada'], [9, 'Ben']], (s) => ['inventory_stocktake_count', s.count(8, 'Ben')]],
]) {
  test(`${name} while the line is approved: nothing is approved without a figure, and the shelf is never booked to 0`, () =>
    race((w) => {
      const s = session(w, perLine, counts);
      return {
        mine: approve(s),
        other: other(s),
        look: (answer) => {
          assert.notEqual(s.line().status, 'approved', JSON.stringify(answer));
          assert.equal(w.run('inventory_stocktake_commit', { sessionId: s.id, idempotencyKey: 'commit' }).error, 'uncounted_or_unapproved_lines');
          assert.equal(onHand(w, s.itemId), 10);
        },
      };
    }));
}

test('a line without a figure is never committed, whatever its status says', () => {
  const w = book();
  const s = session(w, 1, [[9]]);
  w.store.db.prepare("UPDATE cycle_count_line SET status = 'approved', counted_qty = NULL WHERE id = ?").run(s.lineId);
  assert.equal(w.run('inventory_stocktake_commit', { sessionId: s.id, idempotencyKey: 'commit' }).error, 'uncounted_or_unapproved_lines');
  assert.equal(onHand(w, s.itemId), 10);
});

test('the figure is counted anew while the person approves the one on the screen: refused, and what stands there now is said', () =>
  race((w) => {
    const s = session(w, 1, [[9]]);
    return {
      mine: approve(s, { seen: [{ lineId: s.lineId, countedQty: 9 }] }),
      other: ['inventory_stocktake_count', s.count(3)],
      look: (answer) => {
        assert.deepEqual([answer.error, answer.lines], ['count_changed', [{ lineId: s.lineId, seen: 9, countedQty: 3 }]]);
        assert.equal(s.line().status, 'review_required');
        w.must(...approve(s, { seen: [{ lineId: s.lineId, countedQty: 3 }], idempotencyKey: 'again' }));
        w.must('inventory_stocktake_commit', { sessionId: s.id, idempotencyKey: 'commit' });
        assert.equal(onHand(w, s.itemId), 3);
      },
    };
  }));

test('seen leaves out a line that waits for review: refused, nothing approved; without seen it is as before', () => {
  const w = book();
  const s = session(w, 1, [[9]]);
  assert.equal(w.run(...approve(s, { seen: [], idempotencyKey: 'a' })).error, 'count_changed');
  assert.equal(w.run(...approve(s, { seen: 'x', idempotencyKey: 'a' })).error, 'invalid_input');
  assert.equal(s.line().status, 'review_required');
  assert.ok(w.run(...approve(s, { idempotencyKey: 'a' })).ok, 'a refusal is not remembered');
  assert.equal(s.line().status, 'approved');
});

test('the line is counted anew while the count is committed: the old figure is not booked', () =>
  race((w) => {
    const s = session(w, 1, [[9]]);
    w.must(...approve(s, { idempotencyKey: 'ok' }));
    return {
      mine: ['inventory_stocktake_commit', { sessionId: s.id }],
      other: ['inventory_stocktake_count', s.count(3)],
      look: (answer) => {
        assert.equal(answer.error, 'uncounted_or_unapproved_lines');
        assert.deepEqual([onHand(w, s.itemId), s.line().countedQty], [10, 3]);
      },
    };
  }));

test('two people commit at once: booked once, and the second hears that it is done', () =>
  race((w) => {
    const s = session(w, 1, [[9]]);
    w.must(...approve(s, { idempotencyKey: 'ok' }));
    return {
      mine: ['inventory_stocktake_commit', { sessionId: s.id }],
      other: ['inventory_stocktake_commit', { sessionId: s.id }],
      look: (answer) => assert.deepEqual([answer.error, onHand(w, s.itemId)], ['already_committed', 9]),
    };
  }));

test('a count, a recount and a cancel while the count is committed are refused by name', () => {
  for (const mine of [(s) => ['inventory_stocktake_count', s.count(8)], (s) => ['inventory_stocktake_request_recount', { sessionId: s.id, lineIds: [s.lineId] }], (s) => ['inventory_stocktake_cancel', { sessionId: s.id }]]) {
    race((w) => {
      const s = session(w, 1, [[10]]);
      return {
        mine: mine(s),
        other: ['inventory_stocktake_commit', { sessionId: s.id }],
        look: (answer) => {
          assert.ok(['stocktake_not_open', 'already_committed'].includes(answer.error), JSON.stringify(answer));
          assert.deepEqual([onHand(w, s.itemId), s.line().countedQty], [10, 10]);
        },
      };
    });
  }
});

test('one person changes the last day of a lot, another its note: both stand, and the trail is whole', () =>
  race((w) => {
    const { itemId } = stockItem(w, 0, 'Honig');
    w.must('item_set_tracking_mode', { itemId, mode: 'lot', idempotencyKey: 'mode' });
    const lotId = w.must('lot_create', { itemId, number: 'A', expiryDate: '2027-06-30', idempotencyKey: 'lot' }).lot.id;
    return {
      mine: ['lot_update', { lotId, patch: { notes: 'neu etikettiert' } }],
      other: ['lot_update', { lotId, patch: { expiryDate: '2026-08-01' } }],
      look: () => {
        const got = w.must('lot_get', { lotId });
        assert.deepEqual([got.lot.expiryDate, got.lot.notes], ['2026-08-01', 'neu etikettiert']);
        assert.deepEqual(got.expiryChanges.map((c) => [c.from, c.to]), [['2027-06-30', '2026-08-01']]);
      },
    };
  }));

test('a commit refused at its second line leaves nothing behind: the key is free, and an agent\'s proposal can still be rejected', () => {
  for (const by of ['person', 'agent']) {
    const w = book();
    const [x, y] = [stockItem(w, 10, 'Dose'), stockItem(w, 10, 'Glas')].sort((a, b) => (a.itemId < b.itemId ? -1 : 1));
    const id = w.must('inventory_stocktake_create', { type: 'cycle', freezeAt: '2026-07-01', itemIds: [x.itemId, y.itemId], idempotencyKey: 'open' }).session.id;
    const line = (it, countedQty) => ({ itemId: it.itemId, locationId: it.locationId, countedQty });
    // US-J04.11: counted on the 5th, sold on the 10th. A sale after the day of the count is no part of the count, so the commit
    // reaches the booking and is refused there.
    w.must('inventory_stocktake_count', { sessionId: id, countedOn: '2026-07-05', lines: [line(x, 9), line(y, 0)], idempotencyKey: 'count' });
    w.must('inventory_stocktake_approve_lines', { sessionId: id, lineIds: 'all_review_required', idempotencyKey: 'approve' });
    w.must('inventory_move', { itemId: y.itemId, locationId: y.locationId, qty: -5, movementType: 'issue', effectiveDate: '2026-07-10', idempotencyKey: 'sold' });
    if (by === 'person') {
      const commit = { sessionId: id, idempotencyKey: 'commit' };
      assert.equal(w.run('inventory_stocktake_commit', commit).error, 'insufficient_stock');
      assert.equal(w.store.db.prepare("SELECT COUNT(*) FROM idempotency_args WHERE caller_key = 'commit'").pluck().get(), 0);
      assert.equal(w.run('inventory_stocktake_commit', { ...commit, overrides: [] }).error, 'insufficient_stock');
    } else {
      const draft = handleRest('inventory_stocktake_commit', { workspaceId: w.workspaceId, sessionId: id, idempotencyKey: 'agent' }, { store: w.store, clock: w.ctx.clock, ids: w.ids, actor: 'agent' }).body;
      assert.equal(w.run('approve_drafted_action', { actionId: draft.actionId }).ok, false);
      assert.equal(w.store.db.prepare('SELECT committed_at FROM agent_action WHERE id = ?').pluck().get(draft.actionId), null);
      w.must('reject_drafted_action', { actionId: draft.actionId, reason: 'doch nicht' });
    }
    assert.deepEqual([onHand(w, x.itemId), onHand(w, y.itemId)], [10, 5]);
  }
});

test('a last day is written only over the one the person saw, when the caller says which; the refusal names both', () => {
  const w = book();
  const { itemId } = stockItem(w, 0, 'Honig');
  w.must('item_set_tracking_mode', { itemId, mode: 'lot', idempotencyKey: 'mode' });
  const lotId = w.must('lot_create', { itemId, number: 'A', expiryDate: '2027-06-30', idempotencyKey: 'lot' }).lot.id;
  const set = (expiryDate, seen) => w.run('lot_update', { lotId, patch: { expiryDate }, ...(seen === undefined ? {} : { seen: { expiryDate: seen } }), idempotencyKey: w.key('day') });
  assert.equal(set('2026-08-01').ok, true);
  const no = set('2027-05-31', '2027-06-30');
  assert.deepEqual([no.error, no.seen, no.expiryDate], ['lot_changed', '2027-06-30', '2026-08-01']);
  assert.equal(set(null, '2026-08-01').ok, true);
  assert.equal(set('2027-01-01', '2026-08-01').error, 'lot_changed');
  assert.equal(set('2027-01-01', null).ok, true);
  assert.deepEqual(w.must('lot_get', { lotId }).expiryChanges.map((c) => c.to).sort(), ['2026-08-01', '2027-01-01', null].sort());
  assert.deepEqual(w.run('lot_update', { lotId, patch: {}, seen: { expiryDate: 5 }, idempotencyKey: 'n' }).field, 'seen.expiryDate');
});

test('a last day refused because another stands there keeps nothing: the same key works with the right day, and once the day is back', () => {
  for (const repair of ['the right day', 'the day is back']) {
    const w = book();
    const { itemId } = stockItem(w, 0, 'Honig');
    w.must('item_set_tracking_mode', { itemId, mode: 'lot', idempotencyKey: 'mode' });
    const lotId = w.must('lot_create', { itemId, number: 'A', expiryDate: '2026-08-01', idempotencyKey: 'lot' }).lot.id;
    const call = (seen) => w.run('lot_update', { lotId, patch: { expiryDate: '2027-05-31' }, seen: { expiryDate: seen }, idempotencyKey: 'K' });
    assert.equal(call('2027-06-30').error, 'lot_changed');
    for (const [table, column] of [['idempotency', 'key'], ['idempotency_args', 'caller_key']]) {
      assert.equal(w.store.db.prepare(`SELECT COUNT(*) FROM ${table} WHERE ${column} LIKE '%K'`).pluck().get(), 0, table);
    }
    if (repair === 'the day is back') w.must('lot_update', { lotId, patch: { expiryDate: '2027-06-30' }, idempotencyKey: 'other' });
    const seen = repair === 'the day is back' ? '2027-06-30' : '2026-08-01';
    const done = call(seen);
    assert.equal(done.lot.expiryDate, '2027-05-31', repair);
    assert.deepEqual(call(seen), done, 'a repeat answers the same');
  }
});

test('the figures a person saw are a list of lines, nothing else', () => {
  const w = book();
  const s = session(w, 1, [[9]]);
  assert.equal(w.run(...approve(s, { seen: null, idempotencyKey: 'x' })).error, 'invalid_input');
});
