// The critic's probes for J06 §12 (docs/critics/run-baseline.md): what a valuation run books is the stock value less what
// TILL's own entries left on the account. Skipped on a build without the rule. How to run them against another checkout,
// with the real older build beside it:
//   RUN_BASELINE_DIST=<new>/dist RUN_BASELINE_OLD=<develop without the rule>/dist node --test test/inventory/critic-run-baseline.test.mjs
// Both builds open one file in turn, so they must write the same book generation: 9c89f0ed4 for 35, 3e1936c0a for 36.
// RUN_BASELINE_BOOKS sets the number of random books per kind. Synthetic data only.
// Changed by the author of the repair, for the rule the coordinator set with this verdict (a new book is asked too): H2 reads
// the question as well as the check, a book of kind `new` may be asked, and M2 is asserted instead of counted. Since
// 24.12.2026 a book has ONE stock account: H2 is refused, and the random books keep their freight on 1200.
// With the write-downs (J06 §11) a draft of an older version is out of date and is made again; the probe says so.

import test from 'node:test';
import assert from 'node:assert/strict';

import { DIST, HAS_RULE, OLD, build, company, must, newFile, open, random, runningClock } from './critic-run-baseline-book.mjs';

const skip = HAS_RULE ? false : 'this build books against the last run';
const old = skip !== false ? skip : OLD === null ? 'RUN_BASELINE_OLD is not set' : false;
const N = HAS_RULE ? await build(DIST) : null;
const O = old === false ? await build(OLD) : null;
const END = '2026-12-31';
const kindsOf = (run) => run.changeParts.map((p) => `${p.kind} ${p.amountRappen}`);

/** 1'000.00 of goods, 450.00 of freight, both counted by the real older build: the account says 1'900.00. */
function doubled(t) {
  const f = newFile();
  const c = company(N, { file: f.file });
  const before = c.through(O, f.file);
  t.after(() => (c.store.close(), before.store.close(), f.clean()));
  const { line } = c.receive(100, 1000, '2026-01-05');
  before.run('2026-01-31');
  const voucher = before.freight(line, 45000, '2026-02-10');
  before.run('2026-02-28');
  assert.deepEqual([c.ledger(), c.stock()], [190000, 145000]);
  return { c, before, voucher };
}

// --- open faults ---------------------------------------------------------------------------------

test('H1: the first run taken back, the opening balance entered, and run again: the goods are in the books once', { skip }, () => {
  const c = company(N);
  c.receive(100, 1000, '2026-01-05');
  c.unrun(c.run('2026-01-31').id);
  c.byHand(100000, '2026-01-01', { against: '2800', description: 'Eröffnung' });
  const draft = c.tryDraft('2026-01-31');
  if (!draft.ok) return assert.equal(draft.error, 'stock_entries_open', 'or it asks');
  must(c.tryPost(draft.run.id));
  assert.equal(c.ledger(), 100000);
});

test('H1: the first run taken back, a wrong opening balance put right, and run again', { skip }, async () => {
  const c = company(N);
  c.receive(100, 1000, '2026-01-05');
  const wrong = c.byHand(500000, '2026-01-01', { against: '2800' });
  c.unrun(c.run('2026-01-31').id);
  must(N.ledger.reverseEntry(c.ctx, { entryId: wrong, date: '2026-01-01', idempotencyKey: c.key() }));
  c.byHand(100000, '2026-01-01', { against: '2800' });
  const draft = c.tryDraft('2026-01-31');
  if (!draft.ok) return assert.equal(draft.error, 'stock_entries_open', 'or it asks');
  must(c.tryPost(draft.run.id));
  assert.equal(c.ledger(), 100000);
});

test('H2: the stock account changed and the balance moved over by hand: the old account is not left below zero as "balanced"', { skip }, () => {
  const c = company(N);
  c.receive(100, 1000, '2026-01-05');
  c.run('2026-01-31');
  c.byHand(100000, '2026-02-01', { on: '1170', against: '1200', description: 'Umbuchung Lagerkonto' });
  c.set('inventory.control_account', '1170');
  assert.equal(c.tryDraft('2026-02-28').error, 'several_stock_accounts');
  assert.equal(N.inventory.inventoryReconciliationCheck(c.ctx, { period: '2026-02' }).error, 'several_stock_accounts');
});

test('M1: only named, corrected by hand, then set back to book: the freight does not come off twice', { skip: old }, (t) => {
  const { c } = doubled(t);
  c.set('inventory.run_correction', 'name');
  c.run('2026-03-31');
  c.byHand(-45000, '2026-04-05', { description: 'Fracht doppelt, korrigiert' });
  c.set('inventory.run_correction', 'book');
  const draft = c.tryDraft('2026-04-30');
  if (!draft.ok) return assert.equal(draft.error, 'stock_entries_open', 'or it asks');
  must(c.tryPost(draft.run.id));
  assert.equal(c.ledger(), c.stock());
});

test('M2: corrected by hand, then the voucher taken back: the question is asked, or the books stay right', { skip: old }, (t) => {
  const { c, voucher } = doubled(t);
  c.byHand(-45000, '2026-03-05', { description: 'Fracht doppelt, korrigiert' });
  c.unfreight(voucher);
  assert.deepEqual([c.ledger(), c.stock()], [100000, 100000], 'right before the run');
  const draft = c.tryDraft('2026-03-31');
  if (!draft.ok) return assert.equal(draft.error, 'stock_entries_open', 'or it asks');
  must(c.tryPost(draft.run.id));
  assert.equal(c.ledger(), 100000);
});

// --- what holds ----------------------------------------------------------------------------------

test('a locked month keeps its figures, the open one is put right, and a month opened again is put right once', { skip: old }, (t) => {
  const { c } = doubled(t);
  for (const period of ['2026-01', '2026-02']) must(N.ledger.lockPeriod(c.ctx, { period, kind: 'hard', idempotencyKey: c.key() }));
  assert.equal(c.tryDraft('2026-02-28').error, 'period_locked');
  assert.deepEqual(kindsOf(c.run('2026-03-31')), ['freight_twice -45000']);
  assert.equal(c.ledger('2026-02-28'), 190000);
  must(N.periods.unlockPeriod(c.ctx, { period: '2026-02', idempotencyKey: c.key() }));
  const draft = must(c.tryDraft('2026-02-28')).run;
  assert.equal(draft.laterRunAsOf, '2026-03-31', 'it says which later day it moves');
  must(c.tryPost(draft.id));
  assert.equal(c.ledger('2026-02-28'), 145000);
  c.run('2026-03-31');
  assert.equal(c.ledger('2026-03-31'), 145000);
});

test('a draft the older build made is made again by this one, with its reason', { skip: old }, (t) => {
  const { c, before } = doubled(t);
  const stale = must(before.tryDraft('2026-03-31')).run;
  assert.equal(c.tryPost(stale.id).error, 'stale_draft', 'an older version knows no write-downs (J06 §11)');
  const draft = must(c.tryDraft('2026-03-31')).run;
  assert.deepEqual(kindsOf(must(c.tryPost(draft.id)).run), ['freight_twice -45000']);
  assert.equal(c.ledger(), 145000);
});

test('another company on the file: its entries never count, and nobody can say a word about them', { skip }, () => {
  const c = company(N);
  c.receive(100, 1000, '2026-01-05');
  c.run('2026-01-31');
  const other = company(N, { store: c.store, clock: c.clock, ids: c.ids, name: 'Andere AG' });
  const { line } = other.receive(10, 1000, '2026-01-05');
  const entryId = other.byHand(12345, '2026-02-01');
  other.freight(line, 999, '2026-02-02');
  other.run('2026-02-28');
  assert.equal(c.tryDraft('2026-02-28', { stockEntries: [{ entryId, counts: true }] }).error, 'not_found');
  const run = c.run('2026-02-28');
  assert.deepEqual([run.deltaRappen, run.changeParts, c.ledger()], [0, [], 100000]);
});

test('what a posted run says, and a word about an entry, cannot be changed or deleted', { skip }, () => {
  const c = company(N);
  c.byHand(5000, '2026-01-01', { against: '2800' });
  c.receive(1, 1000, '2026-01-02');
  c.run('2026-01-31');
  for (const sql of [
    "UPDATE inventory_valuation_run SET change_parts_json = '[]'", 'UPDATE inventory_valuation_run SET after_entry_id = NULL', 'DELETE FROM inventory_valuation_run',
    'UPDATE inventory_stock_entry SET counts = 0', 'DELETE FROM inventory_stock_entry',
  ]) assert.throws(() => c.db.prepare(sql).run(), /immutable/, sql);
});

// --- random books --------------------------------------------------------------------------------

const BOOKS = Number(process.env.RUN_BASELINE_BOOKS ?? 12);
const FIRST = Number(process.env.RUN_BASELINE_SEED ?? 1);
const day = (month, d) => `2026-${String(month).padStart(2, '0')}-${String(d).padStart(2, '0')}`;

/**
 * One year of a small shop with two goods on two places. `new`: this build alone. `upgraded`: the older build until some
 * month. `mixed`: both builds in turn. `corrected`: like `upgraded`, and a careful bookkeeper puts the account right by hand after
 * every run.
 * After every run of this build: account = stock value + what a person booked beside it. Nothing posted ever changes.
 */
function year(kind, seed, shared) {
  const pick = random(seed * 31 + kind.length);
  const c = company(N, { store: shared.store, clock: shared.clock, ids: shared.ids, method: ['weighted_average', 'fifo'][pick(0, 1)], goods: 2, name: `Buch ${seed}` });
  const before = O === null ? null : open(O, { store: shared.old, clock: shared.clock, ids: shared.ids, ws: c.ws, place: c.place, vendor: c.vendor, goods: c.goods });
  const { w } = c.db.prepare('SELECT warehouse_id AS w FROM stock_location WHERE id = ?').get(c.place);
  const second = must(N.inventory.locationCreate(c.ctx, { warehouseId: w, code: 'P2', name: 'Zweiter Platz', idempotencyKey: c.key() })).location.id;
  const since = kind === 'upgraded' || kind === 'corrected' ? pick(3, 10) : 0;
  const by = (month) => (kind === 'new' ? c : kind === 'mixed' ? (pick(0, 1) ? c : before) : month < since ? before : c);
  const left = new Map();
  const have = (i, place, more = 0) => (left.set(`${i}|${place}`, (left.get(`${i}|${place}`) ?? 0) + more), left.get(`${i}|${place}`));
  const receipts = [];
  const vouchers = [];
  const runs = [];
  const carried = new Set();
  const hand = [];
  let ran = false;
  let unasked = 0;
  const where = `${kind}, seed ${seed}`;
  const entries = () => c.db.prepare(
    `SELECT e.id || e.date || e.status || group_concat(l.account_id || l.base_debit_minor || '/' || l.base_credit_minor) AS x
       FROM journal_entry e JOIN journal_line l ON l.entry_id = e.id WHERE e.workspace_id = ? GROUP BY e.id ORDER BY e.rowid`).all(c.ws).map((r) => r.x);
  const expected = (at) => c.stock(at) + hand.filter((h) => h.date <= at && !h.counts).reduce((s, h) => s + h.amount, 0);
  const byHand = (amount, date, fix) => hand.push({ id: c.byHand(amount, date, { against: fix ? '4200' : '2800' }), amount, date, fix, counts: false });
  const run = (at, who) => {
    // The owner's rule (23.12.2026, after this critic): with nothing in stock and no run standing that carried anything, nothing is booked.
    if (who === c && c.stock(at) === 0 && !runs.some((id) => carried.has(id))) {
      const was = entries();
      const quiet = c.run(at);
      assert.deepEqual([quiet.deltaRappen, quiet.journalEntryId, quiet.changeParts, entries()], [0, null, [], was], `${where}: an empty beginning on ${at}`);
      runs.push(quiet.id);
      return;
    }
    let draft = who.tryDraft(at);
    if (draft.error === 'stock_entries_open') {
      draft = who.tryDraft(at, { stockEntries: draft.entries.map((e) => {
        const h = hand.find((x) => x.id === e.entryId);
        h.counts ||= h.fix;
        return { entryId: e.entryId, counts: h.fix };
      }) });
    }
    must(draft, where);
    // M2: a correction of the past beside a correction by hand nobody was asked about.
    if (who === c && hand.some((h) => h.fix && !h.counts) && draft.run.changeParts.some((p) => p.booked && p.kind !== 'before_first_run')) unasked = 1;
    const was = entries();
    const posted = must(who.tryPost(draft.run.id), where).run;
    assert.deepEqual(entries().slice(0, was.length), was, `${where}: append-only`);
    runs.push(posted.id);
    if (posted.lineCount > 0 || posted.journalEntryId !== null) carried.add(posted.id);
    if (!ran) for (const h of hand) h.counts ||= h.date <= at;
    ran = true;
    if (who !== c) {
      const gap = c.stock(at) - c.ledger(at);
      if (kind === 'corrected' && gap !== 0) byHand(gap, at, true);
      return;
    }
    assert.equal(posted.deltaRappen, draft.run.deltaRappen, `${where}: the draft says what the post books`);
    assert.equal(posted.goodsChangeRappen + posted.changeParts.filter((p) => p.booked).reduce((s, p) => s + p.amountRappen, 0), posted.deltaRappen, where);
    assert.equal(c.ledger(at), expected(at), `${where}: run on ${at}`);
  };
  if (pick(0, 1)) byHand(pick(1, 90000), '2026-01-01', false);
  for (let month = 1; month <= 11; month += 1) {
    const who = by(month);
    for (const i of [0, 1]) {
      for (const place of [c.place, second]) {
        if (pick(1, 4) === 1) { const qty = pick(1, 50); receipts.push(who.receive(qty, pick(40, 3000), day(month, 5), { item: c.goods[i], place }).line); have(i, place, qty); }
        const there = have(i, place);
        if (there > 0 && pick(1, 2) === 1) { const qty = pick(1, 3) === 1 ? there : pick(1, there); who.sell(qty, day(month, 9), { item: c.goods[i], place }); have(i, place, -qty); }
      }
    }
    const i = pick(0, 1);
    if (have(i, c.place) > 0 && pick(1, 5) === 1) {
      const qty = pick(1, have(i, c.place));
      must(who.b.inventory.inventoryTransfer(who.ctx, { itemId: c.goods[i], fromLocationId: c.place, toLocationId: second, qty, effectiveDate: day(month, 12), idempotencyKey: c.key() }));
      have(i, c.place, -qty);
      have(i, second, qty);
    }
    if (receipts.length > 0 && pick(1, 2) === 1) {
      const line = receipts.splice(pick(0, receipts.length - 1), 1);
      const date = day(pick(1, 4) === 1 ? pick(1, month) : month, 16);
      vouchers.push(who.freight(line, pick(1, 50000), date, { ...(pick(1, 4) === 1 ? { currency: 'EUR', fxRate: '0.93' } : {}) }));
    }
    if (vouchers.length > 0 && pick(1, 5) === 1) who.unfreight(vouchers.splice(pick(0, vouchers.length - 1), 1)[0]);
    if (runs.length > 0 && pick(1, 5) === 1) who.unrun(runs.splice(pick(0, runs.length - 1), 1)[0]);
    if (kind !== 'corrected' && pick(1, 6) === 1) byHand((pick(0, 1) ? 1 : -1) * pick(1, 9000), day(month, 20), false);
    if (pick(1, 2) === 1) run(day(month, 27), who);
    if (month > 2 && pick(1, 9) === 1) run(day(pick(1, month - 1), 27), who);
  }
  run(END, c);
  assert.equal(c.ledger(END, '1170'), 0, where);
  const again = must(c.tryDraft(END)).run;
  assert.deepEqual([again.deltaRappen, again.changeParts], [0, []], `${where}: once`);
  return unasked;
}

for (const kind of ['new', 'upgraded', 'mixed', 'corrected']) {
  test(`${BOOKS} random books, ${kind}: account = stock value + what a person booked beside it`, { skip: kind === 'new' ? skip : old }, (t) => {
    let shared = null;
    let unasked = 0;
    const close = () => { if (shared !== null) { shared.store.close(); shared.old?.close(); shared.clean(); } };
    for (let i = 0; i < BOOKS; i += 1) {
      if (i % 20 === 0) {
        close();
        const f = newFile();
        const clock = runningClock();
        const first = company(N, { file: f.file, clock });
        shared = { store: first.store, ids: first.ids, clock, clean: f.clean, old: kind === 'new' ? null : new O.store.SqliteStore({ clock, location: f.file }) };
        for (const s of [shared.store, shared.old]) s?.db.pragma('synchronous = OFF');
      }
      if (kind === 'new') shared.old = null;
      unasked += year(kind, FIRST + i, shared);
    }
    close();
    assert.equal(unasked, 0, `${kind}: books put right without asking about a correction by hand (M2)`);
  });
}
