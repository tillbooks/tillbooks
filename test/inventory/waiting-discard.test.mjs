// @ts-check
/**
 * D334: the two ways out that were missing. `inventory_valuation_discard` drops a draft valuation run,
 * `stock_stocktake_cancel` an open Inventur (D01). Both only while the record waits, both safe to repeat, both kept to
 * the company, and nothing is booked or moved. Every figure is invented.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';
import { handleRest } from '../../dist/api/rest.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { CAPABILITY_FOR_ACTION } from '../../dist/core/access/actionCapabilities.js';
import { VALUATION_RUN_STATUSES, inventoryValuationDiscard } from '../../dist/core/inventory/index.js';
import { stocktakeCancel } from '../../dist/core/stock/index.js';
import { systemIdGen } from '../../dist/core/ids.js';
import { book as openBook } from '../support/year-end-book.mjs';
import { started } from './run-baseline-helpers.mjs';

/** The answers are read by name, so a book is untyped here. */
const book = /** @type {(options: any) => any} */ (openBook);

const CUT = '2026-12-31';

function world(more = {}) {
  const b = book({ at: '2027-01-10', ...more });
  const itemId = b.must('create_item', { name: 'Schraube', defaultUnitPriceMinor: 1000, trackStock: true }).item.id;
  const locationId = b.must('inventory_ensure_default_location').location.id;
  b.must('inventory_move', { itemId, locationId, qty: 12, movementType: 'receipt', unitCostMinor: 1500, effectiveDate: '2026-12-02' });
  const audit = (/** @type {string} */ id) =>
    b.db.prepare('SELECT entity_kind AS kind, action, actor FROM audit_log WHERE workspace_id = ? AND entity_id = ? ORDER BY rowid DESC LIMIT 1').get(b.workspaceId, id);
  const audits = () => b.db.prepare('SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ?').get(b.workspaceId).n;
  const moves = () => b.db.prepare('SELECT COUNT(*) AS n FROM stock_movement WHERE workspace_id = ?').get(b.workspaceId).n;
  return { ...b, itemId, locationId, audit, audits, moves };
}

test('a draft valuation run is discarded: it stays with its lines, books nothing and can no longer be posted', () => {
  const b = world();
  const { run, lines } = b.must('inventory_valuation_create', { asOf: CUT, notes: 'zweite Zählung' });
  const before = b.journal();
  const gone = b.must('inventory_valuation_discard', { runId: run.id, reason: ' falscher Stichtag ' });
  assert.deepEqual(
    [gone.run.status, gone.run.discardReason, gone.run.discardedBy, gone.run.discardedAt, gone.run.notes, gone.run.deltaRappen, gone.lines],
    ['discarded', 'falscher Stichtag', 'studio', '2027-01-10T09:00:00.000Z', 'zweite Zählung', 0, lines],
  );
  assert.deepEqual({ ...b.audit(run.id) }, { kind: 'inventory_valuation_run', action: 'discard', actor: 'studio' });
  // A repeat, with the same key or another, answers the run as it is and writes nothing.
  const written = b.audits();
  b.goTo('2027-01-11');
  assert.deepEqual(b.must('inventory_valuation_discard', { runId: run.id, reason: 'anders' }).run, gone.run);
  assert.equal(b.audits(), written);
  assert.equal(b.call('inventory_valuation_post', { runId: run.id }).error, 'run_discarded');
  assert.deepEqual([b.call('inventory_valuation_reverse', { runId: run.id })].map((r) => [r.error, r.status]), [['run_not_posted', 'discarded']]);
  assert.equal(b.journal(), before);
  // The list, the reconciliation and a method change know the fourth state.
  assert.deepEqual(b.must('inventory_valuation_list', { status: ['discarded'] }).items.map((/** @type {any} */ r) => r.id), [run.id]);
  assert.deepEqual(b.must('inventory_valuation_list', { status: ['draft'] }).items, []);
  assert.equal(b.must('inventory_reconciliation_report', { asOf: CUT }).accounts[0].status, 'unposted');
  b.must('inventory_valuation_set_default', { method: 'fifo', effectiveFrom: '2027-01-01' });
  // A fresh run posts as if the dropped one had never been.
  const again = b.must('inventory_valuation_create', { asOf: CUT }).run;
  assert.equal(b.must('inventory_valuation_post', { runId: again.id }).run.deltaRappen, 18_000);
  assert.deepEqual([...VALUATION_RUN_STATUSES], ['draft', 'posted', 'reversed', 'discarded']);
});

test('a dropped run never counts as a run of its stock account (J06 §12)', () => {
  // Nothing was booked on 1200, so once the setting names 1170 the book has one stock account.
  const b = world();
  const { run } = b.must('inventory_valuation_create', { asOf: CUT });
  b.must('inventory_valuation_discard', { runId: run.id });
  b.must('settings_set', { key: 'inventory.control_account', value: '1170' });
  const next = b.must('inventory_valuation_create', { asOf: CUT }).run;
  assert.equal(b.must('inventory_valuation_post', { runId: next.id }).run.deltaRappen, 18_000);

  // What stood on the account before the first run is taken over by the first run that is posted, as without the dropped one.
  const outcome = (/** @type {boolean} */ dropped) => {
    const x = world();
    x.post('2026-12-03', '1200', '3200', 5000);
    if (dropped) x.must('inventory_valuation_discard', { runId: x.must('inventory_valuation_create', { asOf: '2026-12-10' }).run.id });
    x.post('2026-12-12', '1200', '3200', 700);
    const drafted = x.must('inventory_valuation_create', { asOf: CUT }).run;
    const posted = x.call('inventory_valuation_post', { runId: drafted.id });
    return [drafted.deltaRappen, posted.error, posted.run?.deltaRappen, posted.run?.changeParts];
  };
  assert.deepEqual(outcome(true), outcome(false));
});

test('a dropped run is no run of an older version: a later entry by hand is asked about only when such a run stands (J06 §12)', () => {
  // With a run of an older version in the book, an entry by hand that is counted was most likely a correction, so the
  // entries after the run are asked about too. A dropped run keeps no parts either, and is no such run.
  const asked = (/** @type {'none' | 'dropped' | 'older'} */ before) => {
    const b = started({}, before === 'older');
    const counted = b.manual('1200', '4200', 5_000, '2026-11-05');
    const later = b.manual('1200', '4200', 700, '2026-12-10');
    if (before === 'dropped') {
      const { id } = b.draft('2026-11-10', { stockEntries: [{ entryId: counted, counts: true }] });
      assert.equal(inventoryValuationDiscard(b.ctx, { runId: id, idempotencyKey: b.key() }).ok, true);
      assert.equal(b.db.prepare('SELECT change_parts_json AS parts FROM inventory_valuation_run WHERE id = ?').get(id).parts, null);
    }
    const res = /** @type {any} */ (b.tryDraft('2026-11-30', { stockEntries: [{ entryId: counted, counts: true }] }));
    return res.ok ? [] : [res.error, res.entries.map((/** @type {any} */ e) => e.entryId === later)];
  };
  assert.deepEqual(asked('none'), []);
  assert.deepEqual(asked('dropped'), []);
  assert.deepEqual(asked('older'), ['stock_entries_open', [true]]);
});

test('a value given to a dropped run was never said, and a dropped run of an older version asks nothing (J06 §11)', () => {
  // The write-down reads what a BOOKED run said. A dropped draft never was one, whichever version made it.
  const b = world();
  const total = () => b.must('inventory_valuation_preview', { asOf: CUT }).totalValueMinor;
  const cost = total();
  const draft = b.must('inventory_valuation_create', { asOf: CUT, netRealisableValues: { [b.itemId]: 400 } }).run;
  assert.equal(draft.totalValueRappen, 12 * 400);
  b.must('inventory_valuation_discard', { runId: draft.id });
  assert.equal(total(), cost);
  const next = b.must('inventory_valuation_create', { asOf: CUT }).run;
  assert.equal(next.totalValueRappen, cost);

  // Runs of a version that kept only the mark on the line: a booked one asks, a dropped one is neither asked nor shown.
  const old = (/** @type {string} */ asOf, /** @type {number} */ value) =>
    b.must('inventory_valuation_create', { asOf, netRealisableValues: { [b.itemId]: value } }).run.id;
  const booked = old('2026-12-10', 350);
  b.must('inventory_valuation_post', { runId: booked });
  const dropped = old(CUT, 300);
  b.db.exec('DROP TRIGGER IF EXISTS inventory_writedown_no_delete; DROP TRIGGER IF EXISTS inventory_valuation_line_no_update;');
  b.db.exec('DELETE FROM inventory_writedown; UPDATE inventory_valuation_line SET write_down_rappen = NULL WHERE is_market_write_down = 1;');
  b.must('inventory_valuation_discard', { runId: dropped });
  const { items } = b.must('inventory_writedown_takeover_preview', { asOf: CUT });
  assert.deepEqual(items.map((/** @type {any} */ i) => i.rows.map((/** @type {any} */ r) => [r.runId, r.unitValueRappen])), [[[booked, 350]]]);
});

test('a posted or reversed valuation run is not discarded', () => {
  const b = world();
  const { run } = b.must('inventory_valuation_create', { asOf: CUT });
  b.must('inventory_valuation_post', { runId: run.id });
  const refused = b.call('inventory_valuation_discard', { runId: run.id });
  assert.deepEqual([refused.error, refused.status], ['run_not_draft', 'posted']);
  b.must('inventory_valuation_reverse', { runId: run.id });
  assert.equal(b.call('inventory_valuation_discard', { runId: run.id }).status, 'reversed');
});

test('an open Inventur is cancelled: its count stays, no stock moves and it can no longer be committed', () => {
  const b = world();
  const { session } = b.must('stock_stocktake_open', { frozenAt: CUT });
  b.must('stock_stocktake_count', { sessionId: session.id, itemId: b.itemId, locationId: b.locationId, countedQty: 10 });
  const moved = b.moves();
  const gone = b.must('stock_stocktake_cancel', { sessionId: session.id, reason: 'doppelt eröffnet' });
  assert.deepEqual(
    [gone.session.status, gone.session.cancelReason, gone.session.cancelledBy, gone.lines.map((/** @type {any} */ l) => l.counted_qty)],
    ['cancelled', 'doppelt eröffnet', 'studio', [10]],
  );
  assert.deepEqual({ ...b.audit(session.id) }, { kind: 'stocktake', action: 'cancel', actor: 'studio' });
  const written = b.audits();
  assert.deepEqual(b.must('stock_stocktake_cancel', { sessionId: session.id }).session, gone.session);
  assert.equal(b.audits(), written);
  assert.equal(b.call('stock_stocktake_commit', { sessionId: session.id }).error, 'stocktake_not_open');
  assert.equal(b.call('stock_stocktake_count', { sessionId: session.id, itemId: b.itemId, locationId: b.locationId, countedQty: 9 }).error, 'stocktake_not_open');
  assert.equal(b.moves(), moved);
  assert.equal(b.must('stock_stocktake_report', { sessionId: session.id }).session.status, 'cancelled');
});

test('a count another process cancels or commits meanwhile is judged as it stands then, never as it was read', () => {
  for (const [mine, others, error, moves] of /** @type {[string, string, string, number][]} */ ([
    ['stock_stocktake_commit', 'stock_stocktake_cancel', 'stocktake_not_open', 0],
    ['stock_stocktake_cancel', 'stock_stocktake_commit', 'already_committed', 1],
  ])) {
    const dir = mkdtempSync(join(tmpdir(), 'till-count-race-'));
    const location = join(dir, 'book.db');
    const store = new SqliteStore({ location });
    const other = new SqliteStore({ location });
    try {
      const b = world({ beside: { store, deps: { ids: systemIdGen } } });
      const { session } = b.must('stock_stocktake_open', { frozenAt: CUT });
      b.must('stock_stocktake_count', { sessionId: session.id, itemId: b.itemId, locationId: b.locationId, countedQty: 10 });
      const before = b.moves();
      // The other process acts when this one asks for the write lock: after everything it read without it.
      const tx = store.tx.bind(store);
      let done = false;
      store.tx = (/** @type {any} */ act) => {
        if (!done) {
          done = true;
          const res = handleRest(others, { workspaceId: b.workspaceId, sessionId: session.id, idempotencyKey: 'other' }, { ...b.deps, store: other });
          assert.equal(res.body.ok, true, JSON.stringify(res.body));
        }
        return tx(act);
      };
      const res = b.call(mine, { sessionId: session.id });
      assert.deepEqual([done, res.error, b.moves() - before], [true, error, moves], mine);
    } finally {
      store.close();
      other.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('a committed Inventur is final', () => {
  const b = world();
  const { session } = b.must('stock_stocktake_open', { frozenAt: CUT });
  b.must('stock_stocktake_count', { sessionId: session.id, itemId: b.itemId, locationId: b.locationId, countedQty: 10 });
  b.must('stock_stocktake_commit', { sessionId: session.id });
  assert.equal(b.call('stock_stocktake_cancel', { sessionId: session.id }).error, 'already_committed');
});

test('both are kept to the company and to the right that made the record', () => {
  const b = world();
  const beside = world({ beside: b });
  const { run } = b.must('inventory_valuation_create', { asOf: CUT });
  const { session } = b.must('stock_stocktake_open', { frozenAt: CUT });
  assert.equal(beside.call('inventory_valuation_discard', { runId: run.id }).error, 'not_found');
  assert.equal(beside.call('stock_stocktake_cancel', { sessionId: session.id }).error, 'not_found');
  for (const [verb, maker, input, act] of /** @type {const} */ ([
    ['inventory_valuation_discard', 'inventory_valuation_create', { runId: run.id }, inventoryValuationDiscard],
    ['stock_stocktake_cancel', 'stock_stocktake_open', { sessionId: session.id }, stocktakeCancel],
  ])) {
    assert.equal(CAPABILITY_FOR_ACTION[verb], CAPABILITY_FOR_ACTION[maker]);
    /** @type {string[]} */
    const asked = [];
    const without = { ...b.context(), capabilities: { assert: (/** @type {string} */ cap) => (asked.push(cap), { ok: false, error: 'forbidden' }) } };
    assert.deepEqual(act(/** @type {any} */ (without), { ...input, idempotencyKey: 'x' }), { ok: false, error: 'forbidden' });
    assert.deepEqual(asked, [CAPABILITY_FOR_ACTION[verb]]);
    // The REST twin answers what the tool answers.
    assert.equal(handleRest(verb, { workspaceId: beside.workspaceId, ...input, idempotencyKey: 'x' }, b.deps).body.error, 'not_found');
    assert.equal(b.call(verb, { ...input, idempotencyKey: '' }).error, 'invalid_input');
  }
  assert.equal(b.must('inventory_valuation_get', { runId: run.id }).run.status, 'draft');
  assert.equal(b.must('stock_stocktake_report', { sessionId: session.id }).session.status, 'open');
});

test('the database refuses to touch a dropped run, also in a book made before the state existed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-discard-'));
  try {
    const path = join(dir, 'book.db');
    new SqliteStore({ location: path }).db.close();
    // The book as an earlier TILL left it: without the trigger and without the new columns.
    const old = new Database(path);
    old.exec('DROP TRIGGER inventory_valuation_run_frozen_after_discard');
    for (const c of ['discarded_at', 'discarded_by', 'discard_reason']) old.exec(`ALTER TABLE inventory_valuation_run DROP COLUMN ${c}`);
    for (const c of ['cancelled_at', 'cancelled_by', 'cancel_reason']) old.exec(`ALTER TABLE stocktake_session DROP COLUMN ${c}`);
    const generation = old.pragma('user_version', { simple: true });
    old.close();
    const store = new SqliteStore({ location: path });
    assert.equal(store.db.pragma('user_version', { simple: true }), generation, 'no new generation');
    store.db.exec(`INSERT INTO workspace (id, name, created_at) SELECT 'ws', 'Muster', '2026-01-01' WHERE 1`);
    const put = (/** @type {string} */ id, /** @type {string} */ status) =>
      store.db.prepare("INSERT INTO inventory_valuation_run (id, workspace_id, as_of, method, status, idempotency_key, created_at) VALUES (?, 'ws', '2026-12-31', 'fifo', ?, ?, '2026-12-31')").run(id, status, id);
    const set = (/** @type {string} */ id, /** @type {string} */ status) => store.db.prepare('UPDATE inventory_valuation_run SET status = ? WHERE id = ?').run(status, id);
    put('draft', 'draft');
    put('posted', 'posted');
    put('reversed', 'reversed');
    set('draft', 'discarded');
    for (const to of ['posted', 'draft', 'discarded']) assert.throws(() => set('draft', to), /inventory_valuation_run_discarded_immutable/);
    assert.throws(() => set('posted', 'discarded'), /immutable/);
    assert.throws(() => set('reversed', 'discarded'), /immutable/);
    set('posted', 'reversed');
    store.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
