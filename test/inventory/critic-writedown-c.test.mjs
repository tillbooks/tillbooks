// Critic probes of the stock write-down repair (fix-writedown-c, non-author). A FAILING test is a finding; the report
// is docs/critics/writedown-c.md. Synthetic data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { freshCtx, must, refused, seedItem, locationOf, receive, issue, gl, book, setWorkspaceSetting, answerOldBook } from './writedown-helpers.mjs';
import * as inv from '../../dist/core/inventory/index.js';
import { upsertStockLocation } from '../../dist/core/stock/index.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { systemIdGen } from '../../dist/core/ids.js';
import { makeContext } from '../../dist/core/context.js';
import { makePeriodPort } from '../../dist/core/ledger/index.js';
import { createBackup, restoreBackup, RESTORE_OR_IMPORT } from '../../dist/core/data/portability.js';
import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { hardDeleteWorkspace } from '../../dist/core/migration/testmandant.js';

const D = '2026-12-31';
let ms = Date.parse('2027-02-10T08:00:00.000Z');
const ticking = { now: () => new Date((ms += 1000)).toISOString() };
let k = 0;
const key = (p) => `${p}-${(k += 1)}`;
const set = (ctx, itemId, value, over = {}) => inv.inventoryWriteDownSet(ctx, { itemId, asOf: D, netRealisableValueMinor: value, idempotencyKey: key('s'), ...over });
const release = (ctx, itemId, asOf = D, over = {}) => inv.inventoryWriteDownRelease(ctx, { itemId, asOf, idempotencyKey: key('rel'), ...over });
const total = (ctx, asOf, over = {}) => must(inv.inventoryValuationPreview(ctx, { asOf, ...over }), 'preview').totalValueMinor;
function world(method = 'weighted_average', shared) {
  const w = freshCtx('Muster AG', shared ?? { deps: { store: new SqliteStore({ clock: ticking }), clock: ticking, ids: systemIdGen } });
  if (method !== 'weighted_average') must(inv.inventoryValuationSetDefault(w.ctx, { method, effectiveFrom: '2026-01-01', idempotencyKey: 'm' }), 'method');
  const itemId = seedItem(w.ctx);
  const locationId = locationOf(w.ctx);
  return { ...w, itemId, locationId };
}
const secondPlace = (ctx) => must(upsertStockLocation(ctx, { name: 'Aussenlager', idempotencyKey: 'loc2' }), 'loc').location.id;
function older(ctx) {
  ctx.store.db.exec('DROP TRIGGER IF EXISTS inventory_writedown_no_delete; DROP TRIGGER IF EXISTS inventory_valuation_line_no_update;');
  ctx.store.db.exec('DELETE FROM inventory_writedown; UPDATE inventory_valuation_line SET write_down_rappen = NULL;');
}
const unbalanced = (ctx) => ctx.store.db.prepare('SELECT entry_id, SUM(base_debit_minor - base_credit_minor) AS d FROM journal_line GROUP BY entry_id HAVING d <> 0').all();

for (const method of ['weighted_average', 'fifo']) {
  test(`P01 random books (${method}): preview = report = run = ledger = reconciliation, cost equals a twin without write-downs, second run changes nothing`, () => {
    let s = method === 'fifo' ? 77 : 1234;
    const r = (n) => { s = (s * 1103515245 + 12345) % 2147483648; return Math.floor((s / 2147483648) * n); };
    for (let round = 0; round < 25; round += 1) {
      const a = world(method);
      const b = world(method);
      const worlds = [a, b].map((w) => ({ ctx: w.ctx, items: [w.itemId, seedItem(w.ctx, 'zwei')], locs: [w.locationId, secondPlace(w.ctx)] }));
      const held = [[0, 0], [0, 0]];
      let day = 0;
      const date = () => new Date(Date.UTC(2026, 9, 1) + day * 86400000).toISOString().slice(0, 10);
      let runs = 0;
      for (let step = 0; step < 22; step += 1) {
        day += 1 + r(9);
        const i = r(2), l = r(2), act = r(10), q = 1 + r(40), c = 1 + r(1500), u = r(1300);
        if (act < 4) { worlds.forEach((w) => receive(w.ctx, { itemId: w.items[i], locationId: w.locs[l], qty: q, unit: c, date: date() })); held[i][l] += q; }
        else if (act < 6 && held[i][l] > 0) { const n = Math.min(q, held[i][l]); worlds.forEach((w) => issue(w.ctx, { itemId: w.items[i], locationId: w.locs[l], qty: n, date: date() })); held[i][l] -= n; }
        else if (act === 6 && held[i][l] > 0) { const n = Math.min(q, held[i][l]); worlds.forEach((w) => must(inv.inventoryTransfer(w.ctx, { itemId: w.items[i], fromLocationId: w.locs[l], toLocationId: w.locs[1 - l], qty: n, effectiveDate: date(), idempotencyKey: key('t') }), 'tr')); held[i][l] -= n; held[i][1 - l] += n; }
        else if (act === 7) set(worlds[0].ctx, worlds[0].items[i], u, { asOf: date() });
        else if (act === 8 && r(3) === 0) release(worlds[0].ctx, worlds[0].items[i], date());
        else {
          const ctx = worlds[0].ctx;
          const shown = must(inv.inventoryValuationPreview(ctx, { asOf: date() }), 'p');
          const cost = must(inv.inventoryValuationPreview(worlds[1].ctx, { asOf: date() }), 'twin');
          assert.equal(total(ctx, date(), { valueByLocation: true }), shown.totalValueMinor);
          assert.equal(shown.totalValueMinor + shown.totalWriteDownMinor, cost.totalValueMinor, 'cost is the twin');
          for (const row of shown.items) assert.ok(row.totalValueMinor >= 0 && row.writeDownMinor >= 0, JSON.stringify(row));
          const rep = must(inv.inventoryValuationReport(ctx, { asOf: date() }), 'rep');
          assert.equal(rep.totalValueRappen, shown.totalValueMinor, 'report');
          const run = book(ctx, date(), key('run'));
          runs += 1;
          assert.equal(run.run.totalValueRappen, shown.totalValueMinor);
          assert.equal(run.lines.reduce((x, y) => x + y.valueRappen, 0), shown.totalValueMinor);
          assert.equal(gl(ctx, '1200', date()), shown.totalValueMinor, 'ledger');
          const n = ctx.store.db.prepare('SELECT COUNT(*) n FROM journal_entry').get().n;
          assert.equal(book(ctx, date(), key('again')).run.deltaRappen, 0);
          assert.equal(ctx.store.db.prepare('SELECT COUNT(*) n FROM journal_entry').get().n, n);
          assert.deepEqual(unbalanced(ctx), []);
          assert.deepEqual(must(inv.inventoryValuationBookedCheck(ctx, { from: date() }), 'chk').runs, [], 'fresh run: no alarm');
        }
      }
      assert.ok(runs >= 0);
    }
  });

  test(`P02 goods sent back to the supplier do not lift the write-down of the goods that stay (${method})`, () => {
    const { ctx, itemId, locationId } = world(method);
    receive(ctx, { itemId, locationId, qty: 100, unit: 1000, date: '2026-03-02' });
    must(set(ctx, itemId, 600), 'set');
    book(ctx, D, key('a'));
    receive(ctx, { itemId, locationId, qty: 50, unit: 1000, date: '2027-01-05' });
    // The movement supplierReturn.ts:749 writes when these very 50 go back.
    must(inv.inventoryMove(ctx, { itemId, locationId, qty: -50, movementType: 'return', unitCostMinor: 1000, effectiveDate: '2027-01-08', sourceDocumentType: 'supplier_return', sourceDocumentId: 'x', idempotencyKey: 'rs' }), 'return');
    assert.equal(total(ctx, '2027-01-31'), 60000, 'the 100 written-down pieces are still here at 6.00');
  });

  test(`P03 a count or adjustment taken back leaves the write-down where it was (${method})`, () => {
    const { ctx, itemId, locationId } = world(method);
    receive(ctx, { itemId, locationId, qty: 100, unit: 1000, date: '2026-03-02' });
    must(set(ctx, itemId, 600), 'set');
    book(ctx, D, key('a'));
    const reason = ctx.store.db.prepare('SELECT id FROM inventory_reason_code WHERE workspace_id = ? LIMIT 1').get(ctx.workspaceId)?.id ?? must(inv.inventoryReasonCreate(ctx, { code: 'X', name: 'Zählfehler', category: 'other', idempotencyKey: 'rc' }), 'rc').reason.id;
    const a = must(inv.inventoryAdjust(ctx, { itemId, locationId, qtyDelta: -30, reasonCodeId: reason, note: 'x', effectiveDate: '2027-01-08', idempotencyKey: 'x1' }), 'miscount');
    must(inv.inventoryAdjustReverse(ctx, { adjustmentId: a.adjustment.id, reasonCodeId: reason, note: 'x', effectiveDate: '2027-01-08', idempotencyKey: 'x2' }), 'taken back');
    const cost = must(inv.inventoryValuationPreview(ctx, { asOf: '2027-01-31' }), 'p');
    console.log('P03', method, cost.totalValueMinor, cost.totalWriteDownMinor);
    assert.equal(total(ctx, '2027-01-31'), 60000, 'nothing left, nothing came');
  });
}

test('P04 old FIFO book, two places, written down per place: the first run after the update books nothing up', () => {
  const { ctx, itemId, locationId } = world('fifo');
  const other = secondPlace(ctx);
  receive(ctx, { itemId, locationId, qty: 100, unit: 1000, date: '2026-03-02' });
  receive(ctx, { itemId, locationId: other, qty: 100, unit: 200, date: '2026-05-01' });
  // What the old version booked for a value of 6.00: 100 x 6.00 in the first place, 100 x 2.00 in the second.
  book(ctx, D, 'a');
  older(ctx);
  const run = ctx.store.db.prepare("SELECT id, journal_entry_id AS e FROM inventory_valuation_run WHERE status = 'posted'").get();
  const trg = ctx.store.db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name IN ('journal_line','journal_entry','inventory_valuation_run','inventory_valuation_line')").all();
  for (const t of trg) ctx.store.db.exec(`DROP TRIGGER ${t.name}`);
  ctx.store.db.prepare('UPDATE inventory_valuation_line SET value_rappen = 60000, unit_cost_rappen = 600, market_value_rappen = 600, is_market_write_down = 1 WHERE run_id = ? AND location_id = ?').run(run.id, locationId);
  ctx.store.db.prepare('UPDATE inventory_valuation_run SET total_value_rappen = 80000 WHERE id = ?').run(run.id);
  ctx.store.db.prepare('UPDATE journal_line SET base_debit_minor = CASE WHEN base_debit_minor > 0 THEN 80000 ELSE 0 END, base_credit_minor = CASE WHEN base_credit_minor > 0 THEN 80000 ELSE 0 END WHERE entry_id = ?').run(run.e);
  for (const t of trg) ctx.store.db.exec(t.sql);
  assert.equal(gl(ctx, '1200', D), 80000);
  refused(inv.inventoryValuationCreate(ctx, { asOf: D, idempotencyKey: 'asks' }), 'old_write_downs_open'); // fourth design: it asks (J06 §11.12)
  assert.deepEqual(answerOldBook(ctx, D), { [itemId]: 600 });
  assert.equal(book(ctx, D, 'b').run.deltaRappen, 0, 'the update lifted a booked write-down by itself');
});

test('P05 an old run with a write-down, reversed after the update: the write-down stays, as for a new run', () => {
  const { ctx, itemId, locationId } = world();
  receive(ctx, { itemId, locationId, qty: 100, unit: 1000, date: '2026-03-02' });
  const run = book(ctx, D, 'a', { netRealisableValues: { [itemId]: 600 } });
  older(ctx);
  must(inv.inventoryValuationReverse(ctx, { runId: run.run.id, idempotencyKey: 'rv' }), 'reverse');
  assert.deepEqual(answerOldBook(ctx, D), { [itemId]: 600 }); // fourth design: asked as before the reversal (J06 §11.12)
  assert.equal(book(ctx, D, 'b').run.totalValueRappen, 60000, 'the reversal lost the write-down without a word');
});

function twoProcesses() {
  const dir = mkdtempSync(join(tmpdir(), 'critic-wd-'));
  const path = join(dir, 'book.db');
  const clock = fixedClock('2027-02-10T08:00:00.000Z');
  const store = new SqliteStore({ location: path, clock });
  const w = world('weighted_average', { deps: { store, clock, ids: systemIdGen } });
  const peerStore = new SqliteStore({ location: path, clock });
  const peer = makeContext(peerStore, { workspaceId: w.workspaceId, actor: 'user_2', clock, ids: systemIdGen, periods: makePeriodPort({ store: peerStore, workspaceId: w.workspaceId }) });
  receive(w.ctx, { itemId: w.itemId, locationId: w.locationId, qty: 100, unit: 1000, date: '2026-03-02' });
  // Lets the peer act between this process's checks and its write.
  const between = (fn) => { const real = store.tx.bind(store); store.tx = (f) => { store.tx = real; fn(); return real(f); }; };
  return { ...w, peer, between, done: () => { peerStore.close(); store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test('P06 two processes: a set checked against 6.00 does not raise the 3.00 another person recorded meanwhile', () => {
  const w = twoProcesses();
  try {
    must(set(w.ctx, w.itemId, 600), 'first');
    w.between(() => must(set(w.peer, w.itemId, 300), 'peer'));
    const out = set(w.ctx, w.itemId, 500);
    assert.equal(total(w.ctx, D), 30000, `raised without allowIncrease: ${JSON.stringify(out).slice(0, 160)}`);
  } finally { w.done(); }
});

test('P07 two processes: a set or release in a period locked meanwhile is refused', () => {
  const w = twoProcesses();
  try {
    w.between(() => w.peer.store.db.prepare("INSERT INTO period_lock (workspace_id, period, kind, locked_at, locked_by, reason) VALUES (?, '2026-12', 'hard', '2027-02-01', 'u', 'year_close')").run(w.workspaceId));
    refused(set(w.ctx, w.itemId, 500), 'period_locked');
  } finally { w.done(); }
});

test('P08 a key already used by a set does not answer ok to a release (or to another item)', () => {
  const { ctx, itemId, locationId } = world();
  receive(ctx, { itemId, locationId, qty: 100, unit: 1000, date: '2026-03-02' });
  must(set(ctx, itemId, 600, { idempotencyKey: 'same' }), 'set');
  const out = release(ctx, itemId, D, { idempotencyKey: 'same' });
  assert.ok(out.ok === false || total(ctx, D) === 100000, `said ok, released nothing: ${JSON.stringify(out).slice(0, 200)}`);
});

const studio = (w, verb, input) => getAction(verb).run({ ...w.deps, actor: 'studio' }, { workspaceId: w.workspaceId, ...input });
const agent = (w, verb, input) => handleRest(verb, { workspaceId: w.workspaceId, ...input }, { ...w.deps, actor: 'agent' }).body;

test('P09 agent under the default dial: what happens to a set and a release', () => {
  const w = world();
  receive(w.ctx, { itemId: w.itemId, locationId: w.locationId, qty: 100, unit: 1000, date: '2026-03-02' });
  const dial = must(studio(w, 'get_agent_dial', {}), 'dial');
  const out = agent(w, 'inventory_writedown_set', { itemId: w.itemId, asOf: D, netRealisableValueMinor: 600, idempotencyKey: 'ag' });
  console.log('P09', JSON.stringify((dial.dial ?? dial.capabilities ?? []).filter?.((c) => c.capability === 'stock')).slice(0, 200), JSON.stringify(out).slice(0, 200));
  assert.equal(out.drafted, true, 'an agent writes stock down with nobody asked');
  assert.equal(total(w.ctx, D), 100000);
  must(studio(w, 'approve_drafted_action', { actionId: out.actionId }), 'approve');
  assert.equal(total(w.ctx, D), 60000);
});

test('P19 a waiting release approved after a person recorded a lower value does not take that one back unseen', () => {
  const w = world();
  receive(w.ctx, { itemId: w.itemId, locationId: w.locationId, qty: 100, unit: 1000, date: '2026-03-02' });
  must(studio(w, 'set_agent_dial', { capability: 'stock', level: 'ask', idempotencyKey: 'ask' }), 'ask');
  must(set(w.ctx, w.itemId, 600), 'set');
  const out = agent(w, 'inventory_writedown_release', { itemId: w.itemId, asOf: D, idempotencyKey: 'agr' });
  assert.equal(out.drafted, true, JSON.stringify(out).slice(0, 200));
  must(set(w.ctx, w.itemId, 100), 'a person writes down further');
  const ap = studio(w, 'approve_drafted_action', { actionId: out.actionId });
  assert.equal(total(w.ctx, D), 10000, `the card was about 6.00, the approval lifted 1.00: ${JSON.stringify(ap).slice(0, 160)}`);
});

test('P10 the check: a hurt year-end stays a problem of that year-end after a later run', () => {
  const { ctx, itemId, locationId } = world();
  receive(ctx, { itemId, locationId, qty: 100, unit: 1000, date: '2026-03-02' });
  book(ctx, D, 'a'); // old Studio path: 31.12. booked at full cost
  must(set(ctx, itemId, 600), 'the person enters the value again');
  book(ctx, '2027-01-31', 'b'); // the value lands in January
  assert.equal(gl(ctx, '1200', D), 100000, 'the balance sheet of 31.12. is 40000 too high');
  const hurt = must(inv.inventoryValuationBookedCheck(ctx), 'check').runs.find((r) => r.asOf === D);
  assert.equal(hurt?.standsInBooks, true, 'the check says the wrong year-end figure is not in the books');
});

test('P11 the check on a healthy book: a run at cost, then the write-down and a second run of the same day', () => {
  const { ctx, itemId, locationId } = world();
  receive(ctx, { itemId, locationId, qty: 100, unit: 1000, date: '2026-03-02' });
  book(ctx, D, 'a');
  must(set(ctx, itemId, 600), 'set');
  book(ctx, D, 'b');
  assert.equal(gl(ctx, '1200', D), 60000);
  assert.equal(must(inv.inventoryValuationBookedCheck(ctx), 'check').writeDownMissingRuns, 0, 'false alarm: the day is right');
});

// ADAPTED (re-cut, J06 §11.15): the setting `valuation.writedown_covers` the probe switched is gone, because the quantity of
// the statement says what it covers. What the probe protects stays asserted: nothing outside the acts restates a booked day.
test('P12 changing what a write-down covers does not restate a day already booked', () => {
  const { ctx, itemId, locationId } = world();
  receive(ctx, { itemId, locationId, qty: 100, unit: 1000, date: '2026-03-02' });
  must(set(ctx, itemId, 600, { asOf: '2026-06-30' }), 'set');
  receive(ctx, { itemId, locationId, qty: 100, unit: 1000, date: '2026-09-02' });
  book(ctx, D, 'a');
  assert.throws(() => setWorkspaceSetting(ctx, 'valuation.writedown_covers', 'item'), /unknown_setting/);
  assert.equal(gl(ctx, '1200', D), 120000);
  assert.equal(must(inv.inventoryValuationBookedCheck(ctx), 'check').differingRuns, 0, 'false alarm after a setting change');
});

test('P13 a backdated run on a day with no stock does not take the later stock out of the books', () => {
  const { ctx, itemId, locationId } = world();
  receive(ctx, { itemId, locationId, qty: 100, unit: 1000, date: '2026-03-02' });
  book(ctx, D, 'a');
  // Refused by default (§12.1); where the company lets it through, the later stock has to stay.
  setWorkspaceSetting(ctx, 'inventory.earlier_day_run', 'name');
  book(ctx, '2026-01-31', 'b');
  assert.deepEqual([gl(ctx, '1200', '2026-01-31'), gl(ctx, '1200', D)], [0, 100000]);
});

test('P14 weighted average: written-down goods do not go back above their recorded value because half were sold', () => {
  const { ctx, itemId, locationId } = world();
  receive(ctx, { itemId, locationId, qty: 100, unit: 1000, date: '2026-03-02' });
  must(set(ctx, itemId, 600), 'set');
  receive(ctx, { itemId, locationId, qty: 100, unit: 500, date: '2027-01-05' });
  const before = total(ctx, '2027-01-06');
  issue(ctx, { itemId, locationId, qty: 100, date: '2027-01-10' });
  const after = total(ctx, '2027-01-31');
  console.log('P14', before, after);
  assert.ok(after <= 60000, `100 pieces that cost 5.00 or are worth 6.00 stand at ${after}`);
});

test('P15 backup, restore into a new company, erasure: the acts travel, keep their order and are erased', () => {
  const dir = mkdtempSync(join(tmpdir(), 'critic-wdb-'));
  const clock = fixedClock('2027-02-10T08:00:00.000Z');
  const store = new SqliteStore({ location: join(dir, 'b.db'), clock });
  try {
    const w = world('weighted_average', { deps: { store, clock, ids: systemIdGen } });
    receive(w.ctx, { itemId: w.itemId, locationId: w.locationId, qty: 100, unit: 1000, date: '2026-03-02' });
    book(w.ctx, D, 'a', { netRealisableValues: { [w.itemId]: 600 } });
    must(set(w.ctx, w.itemId, 400), 'further');
    const pd = { store, clock, ids: systemIdGen, actor: 'user_1', backupDir: join(dir, 'bk'), dataDir: dir };
    const bk = must(createBackup(pd, { workspaceId: w.workspaceId, idempotencyKey: 'bk' }), 'backup');
    const re = must(restoreBackup({ ...pd, copyAuthority: RESTORE_OR_IMPORT }, { source: bk.artifactRef ?? bk.backup?.artifactRef, newWorkspaceName: 'Kopie', confirmed: true, idempotencyKey: 're' }), 'restore');
    const copyId = re.workspaceId ?? re.newWorkspaceId;
    const copy = makeContext(store, { workspaceId: copyId, actor: 'user_1', clock, ids: systemIdGen, periods: makePeriodPort({ store, workspaceId: copyId }) });
    assert.equal(total(copy, D), 40000);
    assert.equal(must(inv.inventoryWriteDownList(copy), 'l').total, 2);
    store.tx(() => hardDeleteWorkspace(w.ctx, copyId));
    assert.equal(store.db.prepare('SELECT COUNT(*) n FROM inventory_writedown WHERE workspace_id = ?').get(copyId).n, 0);
    assert.throws(() => store.db.prepare('DELETE FROM inventory_writedown').run(), /immutable/);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('P16 no right: a seat without inventory.setup sets and releases nothing', () => {
  const { ctx, deps, workspaceId, itemId, locationId } = world();
  receive(ctx, { itemId, locationId, qty: 100, unit: 1000, date: '2026-03-02' });
  const no = makeContext(deps.store, { workspaceId, actor: 'x', clock: deps.clock, ids: deps.ids, periods: ctx.periods, capabilities: { assert: (c) => (c === 'inventory.setup' ? { ok: false, error: 'permission_denied' } : { ok: true }) } });
  refused(set(no, itemId, 600), 'permission_denied');
  must(set(ctx, itemId, 600), 'set');
  refused(release(no, itemId), 'permission_denied');
});

test('P17 standard cost: a write-down holds and a higher standard later does not lift it', () => {
  const { ctx, itemId, locationId } = world();
  must(inv.inventoryValuationMethodSetEnabled(ctx, { method: 'standard_cost', enabled: true, idempotencyKey: 'en' }), 'enable');
  must(inv.inventoryValuationSetItemMethod(ctx, { itemId, method: 'standard_cost', standardCostMinor: 1000, effectiveFrom: '2026-01-01', idempotencyKey: 'sc' }), 'std');
  receive(ctx, { itemId, locationId, qty: 100, unit: 1000, date: '2026-03-02' });
  must(set(ctx, itemId, 600), 'set');
  assert.equal(book(ctx, D, 'a').run.totalValueRappen, 60000);
  must(inv.inventoryValuationSetItemMethod(ctx, { itemId, method: 'standard_cost', standardCostMinor: 1200, effectiveFrom: '2027-01-01', forceRevaluation: true, reason: 'Test', idempotencyKey: 'sc2' }), 'std2');
  assert.equal(book(ctx, '2027-01-31', 'b').run.totalValueRappen, 60000);
});

test('P18 changing the method later (weighted average to FIFO) keeps the write-down', () => {
  const { ctx, itemId, locationId } = world();
  receive(ctx, { itemId, locationId, qty: 100, unit: 1000, date: '2026-03-02' });
  must(set(ctx, itemId, 600), 'set');
  book(ctx, D, 'a');
  must(inv.inventoryValuationSetItemMethod(ctx, { itemId, method: 'fifo', effectiveFrom: '2027-01-01', forceRevaluation: true, reason: 'Test', idempotencyKey: 'mf' }), 'fifo');
  assert.equal(book(ctx, '2027-01-31', 'b').run.deltaRappen, 0);
});
