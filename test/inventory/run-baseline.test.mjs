// J06 §12: a valuation run books the stock value at its cut-off less what TILL's OWN entries left on the stock account.
// What a person booked there stays theirs. The figures are the tables of docs/critics/freight-twice.md. Synthetic data only.

import test from 'node:test';
import assert from 'node:assert/strict';

import { valuationReport } from '../../dist/core/stock/index.js';
import { inventoryValuationOpening, inventoryValuationPost } from '../../dist/core/inventory/index.js';
import { settingsSet } from '../../dist/core/settings/index.js';
import { lockPeriod, reverseEntry } from '../../dist/core/ledger/index.js';
import { pinFor, withLiveAmount } from '../../dist/core/agent/vorschlagPin.js';
import { END, company, must, partsOf, started } from './run-baseline-helpers.mjs';

const refused = (r, error) => (assert.equal(r.ok, false, JSON.stringify(r).slice(0, 400)), assert.equal(r.error, error, JSON.stringify(r).slice(0, 400)), r);
const NOV = '2026-11-30';
/** 1'000.00, freight 450.00 on 15.11., and the run of an older version that booked it again: stock 1'450.00, ledger 1'900.00. */
function doubled(options) {
  const b = started(options, true);
  const voucher = b.freight(b.line, 45000, '2026-11-15');
  assert.equal(b.oldRun(NOV).deltaRappen, 45000);
  assert.equal(b.ledger(), 190000);
  return { ...b, voucher };
}

// --- the freight, once ---------------------------------------------------------------------------

for (const method of ['weighted_average', 'fifo']) for (const frozen of [false, true]) {
  test(`${method}${frozen ? ', every act in one instant' : ''}: freight between two runs is booked once, before it and after it, and taken back once`, () => {
    const b = started({ method, frozen });
    const v = b.freight(b.line, 45000, '2026-11-15');
    const run = b.run(NOV);
    assert.deepEqual([run.deltaRappen, run.changeParts], [0, []], 'the voucher carries it');
    assert.equal(b.ledger(NOV), 145000);
    assert.equal(must(b.check('2026-11')).status, 'balanced');
    b.unfreight(v);
    assert.equal(b.run(END).deltaRappen, 0);
    assert.equal(b.ledger(), 100000);
  });
}

test('40 sold beside the freight: the run books the goods that left, and the freight on them', () => {
  const b = started();
  b.freight(b.line, 45000, '2026-11-15');
  b.sell(40, '2026-11-20');
  assert.equal(b.run(NOV).deltaRappen, 87000 - 145000);
  assert.equal(b.ledger(NOV), 87000);
});

test('standard cost: the freight goes to the variance account and no run touches it', () => {
  const b = started({ method: 'standard_cost' });
  b.freight(b.line, 45000, '2026-11-15');
  assert.equal(b.run(NOV).deltaRappen, 0);
  assert.equal(b.ledger(NOV), 100000);
  assert.equal(b.ledger(NOV, '4000'), 45000);
});

test('freight billed in euro counts with the francs its voucher booked', () => {
  const b = started();
  b.freight(b.line, 10000, '2026-11-15', { currency: 'EUR', fxRate: '0.95' });
  const carried = b.ledger(NOV) - 100000;
  assert.ok(carried > 0 && carried !== 10000, `booked in francs, not in euro: ${carried}`);
  assert.equal(b.run(NOV).deltaRappen, 0);
  assert.equal(b.ledger(NOV), b.stock(NOV));
});

// --- a book an older version wrote wrong: put right once, and named ------------------------------

test('a doubled freight comes off once, and the draft, the run and the entry name the voucher and the run', () => {
  const b = doubled();
  const draft = b.draft(END);
  assert.deepEqual(partsOf(draft), ['freight_twice -45000']);
  const [part] = draft.changeParts;
  assert.equal(part.text['de-CH'], 'Fracht vom 15.11.2026, vom Lauf am 30.11.2026 doppelt gebucht');
  assert.equal(part.text.en, 'freight of 15.11.2026, booked twice by the run of 30.11.2026');
  assert.deepEqual([draft.deltaRappen, draft.goodsChangeRappen], [-45000, 0]);
  const run = b.post(draft.id);
  assert.deepEqual([run.changeParts, run.goodsChangeRappen], [draft.changeParts, 0], 'a posted run keeps what the draft said');
  assert.equal(b.db.prepare('SELECT description AS d FROM journal_entry WHERE id = ?').get(run.journalEntryId).d,
    'Bestandesbewertung (Inventar -> Hauptbuch), davon -450.00: Fracht vom 15.11.2026, vom Lauf am 30.11.2026 doppelt gebucht');
  assert.equal(b.ledger(), 145000);
  assert.deepEqual([b.run(END).deltaRappen, b.draft('2027-01-31').changeParts], [0, []], 'once');
});

test('inside a mixed total the part is still named: +150.00 is +600.00 of goods and -450.00', () => {
  const b = doubled();
  b.receive(60, 1000, '2026-12-05');
  const draft = b.draft(END);
  assert.deepEqual([draft.deltaRappen, draft.goodsChangeRappen, partsOf(draft)], [15000, 60000, ['freight_twice -45000']]);
  b.post(draft.id);
  assert.equal(b.ledger(), 205000);
});

test('duty is called duty, and three vouchers are three parts, each with its own run', () => {
  const b = started({}, true);
  const lines = [b.line, b.receive(10, 1000, '2026-11-02'), b.receive(10, 1000, '2026-12-02')];
  b.freight(lines[0], 10000, '2026-11-15', { componentType: 'duty' });
  b.freight(lines[1], 2000, '2026-11-16');
  b.oldRun(NOV);
  b.freight(lines[2], 300, '2026-12-10');
  b.oldRun('2026-12-15');
  const draft = b.draft(END);
  assert.deepEqual(partsOf(draft), ['freight_twice -10000', 'freight_twice -2000', 'freight_twice -300']);
  assert.match(draft.changeParts[0].text['de-CH'], /^Zoll vom 15\.11\.2026, vom Lauf am 30\.11\.2026 /);
  assert.match(draft.changeParts[2].text['de-CH'], /vom Lauf am 15\.12\.2026 /);
  b.post(draft.id);
  assert.equal(b.ledger(), b.stock());
});

test('inventory.run_correction = name: the part is said and not booked, in this run and the next, until it is set back', () => {
  const b = doubled();
  must(settingsSet(b.ctx, { key: 'inventory.run_correction', value: 'name', idempotencyKey: b.key() }));
  b.receive(60, 1000, '2026-12-05');
  const run = b.run('2026-12-15');
  assert.deepEqual([run.deltaRappen, run.goodsChangeRappen, partsOf(run), run.changeParts[0].booked], [60000, 60000, ['freight_twice -45000'], false]);
  assert.equal(b.ledger(), 250000);
  const seen = b.draft(END);
  assert.deepEqual([seen.deltaRappen, partsOf(seen)], [0, ['freight_twice -45000']]);
  const [account] = b.report(END).accounts;
  assert.deepEqual([account.deltaRappen, account.changeParts.map((p) => p.amountRappen)], [-45000, [-45000]], 'the reconciliation names the reason too');
  must(settingsSet(b.ctx, { key: 'inventory.run_correction', value: 'book', idempotencyKey: b.key() }));
  assert.equal(b.run(END).deltaRappen, -45000);
  assert.equal(b.ledger(), b.stock());
});

// --- the class: the six neighbours, on a new book and on one an older version ran ------------------

for (const old of [false, true]) {
  const who = old ? 'after an older version' : 'a new book';
  test(`all sold (${who}): the run brings the account to 0.00`, () => {
    const b = started({}, old);
    b.sell(100, '2026-11-05');
    if (old) assert.equal(b.oldRun(NOV).deltaRappen, 0, 'an older version booked nothing');
    const run = b.run(END);
    assert.deepEqual([run.deltaRappen, partsOf(run)], [-100000, old ? ['left_on_account -100000'] : []]);
    assert.equal(b.ledger(), 0);
    assert.equal(must(b.check('2026-12')).status, 'balanced');
  });

  test(`a run that is not the last one is taken back (${who})`, () => {
    const b = started({}, old);
    b.outOfOrder();
    b.receive(30, 1000, '2026-11-05');
    if (old) b.oldRun(NOV); else b.run(NOV);
    b.unrun(b.first);
    const draft = b.draft(END);
    assert.deepEqual([draft.deltaRappen, draft.goodsChangeRappen, partsOf(draft)], [100000, 0, ['run_taken_back 100000']]);
    assert.match(draft.changeParts[0].text['de-CH'], /31\.10\.2026/);
    b.post(draft.id);
    assert.equal(b.ledger(), 130000);
  });

}

test('a run on an earlier day after a later one says which day stays wrong, and the next run puts it right', () => {
  const b = company();
  b.outOfOrder();
  b.receive(80, 1000, '2026-10-05');
  b.receive(20, 1000, '2026-11-05');
  b.run(NOV);
  const early = b.draft('2026-10-31');
  assert.equal(early.laterRunAsOf, NOV);
  b.post(early.id);
  assert.equal(b.ledger('2026-10-31'), 80000);
  const next = b.draft(END);
  assert.deepEqual([next.laterRunAsOf, next.deltaRappen, partsOf(next)], [null, -80000, ['earlier_day_run -80000']]);
  b.post(next.id);
  assert.equal(b.ledger(), 100000);
});

test('a purchase booked by hand on 1200 stays, is named by the reconciliation, and no run swallows it', () => {
  const b = started();
  b.receive(50, 1000, '2026-11-05');
  const entryId = b.manual('1200', '2000', 50000, '2026-11-05');
  const asked = refused(b.tryDraft(NOV), 'stock_entries_open');
  assert.deepEqual([asked.deltaIfCountedRappen, asked.deltaIfBesideRappen], [0, 50000], 'counted: the purchase is in the books once');
  assert.equal(refused(b.check('2026-11'), 'valuation_missing').accounts[0].openEntries, 1);
  const run = b.run(NOV, { stockEntries: [{ entryId, counts: false }] });
  assert.deepEqual([run.deltaRappen, run.goodsChangeRappen, run.changeParts.map((p) => [p.kind, p.amountRappen, p.booked, p.entryId])], [50000, 50000, [['kept_beside', 50000, false, entryId]]], 'and the run says what stays beside');
  assert.equal(b.ledger(NOV), 200000);
  assert.equal(b.report(NOV).accounts[0].openEntries, 0);
  const [account] = refused(b.check('2026-11'), 'reconciliation_drift').accounts;
  assert.deepEqual([account.deltaRappen, account.byHandRappen], [-50000, 50000]);
});

// --- the opening balance: what the first run took over -------------------------------------------

test('what stood on the account before the first run is recorded with it, and taking the run back keeps it', () => {
  const b = company();
  b.outOfOrder();
  b.manual('1200', '2800', 90000, '2026-01-01', 'Eröffnung');
  b.receive(100, 1000, '2026-10-05');
  const first = b.run('2026-10-31');
  assert.equal(first.deltaRappen, 10000);
  b.unrun(first);
  const entryId = b.manual('1200', '2000', 7000, '2026-11-02');
  assert.deepEqual(refused(b.tryDraft(NOV), 'stock_entries_open').entries.map((e) => e.entryId), [entryId], 'the opening balance is not asked about');
  const again = b.run(NOV, { stockEntries: [{ entryId, counts: false }] });
  assert.equal(again.deltaRappen, 10000, 'the 70.00 came after the first run and stay theirs');
  assert.equal(b.ledger(NOV), 107000);
  assert.equal(b.run('2026-09-30').deltaRappen, -90000, 'on a day before the goods the opening balance counts too');
});

test('a first run with nothing in stock books nothing, and the first one with goods takes the opening balance over', () => {
  const b = company();
  b.manual('1200', '2800', 90000, '2026-01-01', 'Eröffnung');
  const draft = b.draft('2026-10-31');
  assert.deepEqual([draft.deltaRappen, partsOf(draft)], [0, []]);
  assert.equal(b.post(draft.id).journalEntryId, null);
  b.receive(100, 1000, '2026-11-05');
  const first = b.run(NOV);
  assert.deepEqual([first.deltaRappen, partsOf(first)], [10000, ['before_first_run -90000']]);
  assert.equal(b.ledger(NOV), 100000);
});

test('an older version\'s empty first run left the opening balance standing: the next run takes it over', () => {
  const b = company();
  b.manual('1200', '2800', 90000, '2026-01-01', 'Eröffnung');
  assert.equal(b.oldRun('2026-10-31').deltaRappen, 0);
  b.receive(100, 1000, '2026-11-05');
  assert.equal(b.oldRun(NOV).deltaRappen, 100000);
  const run = b.run(END);
  assert.deepEqual([run.deltaRappen, partsOf(run)], [-90000, ['left_on_account -90000']]);
  assert.equal(b.ledger(), 100000);
});

test('the opening run records it as well', () => {
  const b = company();
  b.manual('1200', '2800', 90000, '2026-01-01', 'Eröffnung');
  const { run } = must(inventoryValuationOpening(b.ctx, { asOf: '2026-01-01', lines: [{ itemId: b.itemIds[0], qty: 100, valueRappen: 100000 }], idempotencyKey: b.key() }));
  assert.equal(run.deltaRappen, 10000);
  b.receive(100, 1000, '2026-01-02');
  b.unrun(run);
  assert.equal(b.run('2026-01-31').deltaRappen, 10000);
});

// --- a book someone corrected by hand: asked once, before anything is booked ------------------------

test('a doubled book already corrected by hand is asked first; counted, the run books nothing more', () => {
  const b = doubled();
  const entryId = b.manual('4200', '1200', 45000, '2026-12-10', 'Fracht doppelt, korrigiert');
  const runs = () => b.db.prepare('SELECT COUNT(*) AS n FROM inventory_valuation_run').get().n;
  const before = runs();
  const asked = refused(b.tryDraft(END), 'stock_entries_open');
  assert.equal(runs(), before, 'nothing is written');
  assert.deepEqual(asked.entries.map((e) => [e.entryId, e.date, e.amountRappen, e.accountNumber]), [[entryId, '2026-12-10', -45000, '1200']]);
  assert.deepEqual([asked.deltaIfCountedRappen, asked.deltaIfBesideRappen], [0, -45000]);

  const draft = b.draft(END, { stockEntries: [{ entryId, counts: true }] });
  assert.deepEqual([draft.deltaRappen, partsOf(draft)], [0, ['freight_twice -45000', 'counted_entry 45000']]);
  assert.match(draft.changeParts[1].text['de-CH'], /10\.12\.2026/);
  b.post(draft.id);
  assert.equal(b.ledger(), 145000);
  assert.equal(must(b.check('2026-12')).status, 'balanced');
  assert.deepEqual([b.run('2027-01-31').deltaRappen, b.ledger('2027-01-31')], [0, 145000], 'asked once');
});

test('the same book, when the entry is about something else: it stays beside the stock and the freight comes off', () => {
  const b = doubled();
  const entryId = b.manual('1200', '2000', 7000, '2026-12-10');
  refused(b.tryDraft(END), 'stock_entries_open');
  const run = b.run(END, { stockEntries: [{ entryId, counts: false }] });
  assert.deepEqual([run.deltaRappen, b.ledger()], [-45000, 152000]);
  assert.equal(refused(b.check('2026-12'), 'reconciliation_drift').accounts[0].byHandRappen, 7000);
  assert.equal(b.run('2027-01-31').deltaRappen, 0, 'asked once');
});

test('an entry made while the draft waits is asked at the post; a wrong or foreign entry is refused', () => {
  const b = doubled();
  const other = company({ shared: b.shared });
  const foreign = other.manual('1200', '2000', 100, '2026-12-01');
  refused(b.tryDraft(END, { stockEntries: [{ entryId: foreign, counts: true }] }), 'not_found');
  const own = b.db.prepare('SELECT journal_entry_id AS id FROM landed_cost_voucher WHERE id = ?').get(b.voucher).id;
  refused(b.tryDraft(END, { stockEntries: [{ entryId: own, counts: false }] }), 'not_a_hand_entry');
  refused(b.tryDraft(END, { stockEntries: [{ entryId: own }] }), 'invalid_input');
  const draft = b.draft(END);
  b.manual('4200', '1200', 45000, '2026-12-11');
  refused(inventoryValuationPost(b.ctx, { runId: draft.id, idempotencyKey: b.key() }), 'stock_entries_open');
  assert.equal(b.ledger(), 145000);
});

for (const [first, book] of [['the older version alone', () => started({}, true)], ['this version, then the older one again', () => started()]]) {
  test(`corrected by hand in December, and November is run again (${first}): asked, and every day ends right`, () => {
    const b = book();
    b.freight(b.line, 45000, '2026-11-15');
    b.oldRun(NOV);
    const entryId = b.manual('4200', '1200', 45000, '2026-12-10', 'Fracht korrigiert');
    for (const day of [NOV, END]) {
      const no = refused(b.tryDraft(day), 'stock_entries_open');
      assert.deepEqual(no.entries.map((e) => e.entryId), [entryId], 'also an entry of a later day: it may be the correction');
    }
    assert.equal(b.run(END, { stockEntries: [{ entryId, counts: true }] }).deltaRappen, 0, 'December first: right already');
    assert.deepEqual([b.ledger(NOV), b.ledger()], [190000, 145000]);
    // November first instead: its own day is put right, December is named, and its next run books the correction back.
    const c = book();
    c.freight(c.line, 45000, '2026-11-15');
    c.oldRun(NOV);
    const later = c.manual('4200', '1200', 45000, '2026-12-10', 'Fracht korrigiert');
    assert.equal(c.run(NOV, { stockEntries: [{ entryId: later, counts: true }] }).deltaRappen, -45000);
    const end = c.run(END);
    assert.deepEqual([end.deltaRappen, partsOf(end)], [45000, ['counted_entry 45000']]);
    assert.deepEqual([c.ledger(NOV), c.ledger()], [145000, 145000]);
  });
}

test('an old book with an entry of its own and nothing to put right is asked once as well', () => {
  const b = started({}, true);
  const entryId = b.manual('1200', '2000', 7000, '2026-11-10');
  b.oldRun(NOV);
  refused(b.tryDraft(END), 'stock_entries_open');
  assert.equal(b.run(END, { stockEntries: [{ entryId, counts: false }] }).deltaRappen, 0);
  assert.equal(b.ledger(), 107000);
});

test('a person can count an entry at any run, and take the word back at a later one', () => {
  const b = started();
  const entryId = b.manual('1200', '2800', 30000, '2026-11-10', 'Eröffnung nachgetragen');
  assert.equal(b.run(NOV, { stockEntries: [{ entryId, counts: false }] }).deltaRappen, 0);
  const run = b.run(END, { stockEntries: [{ entryId, counts: true }] });
  assert.deepEqual([run.deltaRappen, partsOf(run), b.ledger()], [-30000, ['counted_entry -30000'], 100000]);
  const back = b.run('2027-01-31', { stockEntries: [{ entryId, counts: false }] });
  assert.deepEqual([back.deltaRappen, partsOf(back)], [30000, ['entry_beside 30000']]);
});

// --- the class of the critic's round: an entry nobody said a word about is never read as one thing or the other -----

/** What both answers leave on 1200, read from the refusal and then booked. */
function bothAnswers(make, asOf) {
  return [true, false].map((counts) => {
    const b = make();
    const asked = refused(b.tryDraft(asOf), 'stock_entries_open');
    const run = b.run(asOf, { stockEntries: asked.entries.map((e) => ({ entryId: e.entryId, counts })) });
    assert.equal(run.deltaRappen, counts ? asked.deltaIfCountedRappen : asked.deltaIfBesideRappen, 'the question said what is booked');
    return b.ledger(asOf);
  });
}

test('H1: the first run taken back and the opening balance entered late: asked, and counted it is in the books once', () => {
  const make = () => {
    const b = company();
    b.receive(100, 1000, '2026-01-05');
    b.unrun(b.run('2026-01-31'));
    b.manual('1200', '2800', 100000, '2026-01-01', 'Eröffnung');
    return b;
  };
  assert.deepEqual(bothAnswers(make, '2026-01-31'), [100000, 200000]);
});

test('H1: a wrong opening balance taken back follows the one it reverses; only the right one is asked about', () => {
  const b = company();
  b.receive(100, 1000, '2026-01-05');
  const wrong = b.manual('1200', '2800', 500000, '2026-01-01', 'Eröffnung');
  b.unrun(b.run('2026-01-31'));
  must(reverseEntry(b.ctx, { entryId: wrong, date: '2026-01-01', idempotencyKey: b.key() }));
  const entryId = b.manual('1200', '2800', 100000, '2026-01-01', 'Eröffnung');
  assert.deepEqual(refused(b.tryDraft('2026-01-31'), 'stock_entries_open').entries.map((e) => e.entryId), [entryId]);
  const run = b.run('2026-01-31', { stockEntries: [{ entryId, counts: true }] });
  assert.deepEqual([run.deltaRappen, b.ledger()], [0, 100000]);
});

test('an entry the first run took over is reversed while the run stands: the next run books the goods, once', () => {
  const b = company();
  const wrong = b.manual('1200', '2800', 500000, '2026-01-01', 'Eröffnung');
  b.receive(100, 1000, '2026-01-05');
  b.run('2026-01-31');
  must(reverseEntry(b.ctx, { entryId: wrong, date: '2026-01-01', idempotencyKey: b.key() }));
  const run = b.run('2026-02-28');
  assert.deepEqual([run.deltaRappen, run.goodsChangeRappen, partsOf(run), b.ledger()], [500000, 0, ['counted_entry 500000'], 100000]);
});

test('an entry and its reversal are no question once they cancel, and one on the day only the first reaches', () => {
  const b = started();
  b.outOfOrder();
  const entryId = b.manual('1200', '2000', 7000, '2026-11-10');
  must(reverseEntry(b.ctx, { entryId, date: '2026-12-10', idempotencyKey: b.key() }));
  assert.equal(b.run(END).deltaRappen, 0);
  assert.equal(b.report(END).accounts[0].status, 'balanced');
  assert.deepEqual(refused(b.tryDraft(NOV), 'stock_entries_open').entries.map((e) => e.entryId), [entryId]);
  const run = b.run(NOV, { stockEntries: [{ entryId, counts: true }] });
  assert.deepEqual([run.deltaRappen, b.ledger(NOV), b.run(END).deltaRappen, b.ledger()], [-7000, 100000, 7000, 100000]);
});

test('an entry and its reversal never part: taken over by the first run, then said to be something else', () => {
  const b = company();
  b.outOfOrder();
  const entryId = b.manual('1200', '2800', 30000, '2026-02-22');
  must(reverseEntry(b.ctx, { entryId, date: '2026-03-21', idempotencyKey: b.key() }));
  b.receive(100, 1000, '2026-01-05');
  b.run('2026-06-30');
  assert.equal(b.run('2026-02-28', { stockEntries: [{ entryId, counts: false }] }).deltaRappen, 100000);
  b.run(END);
  assert.deepEqual([b.ledger('2026-02-28'), b.ledger()], [130000, 100000]);
});

test('what an older first run took over stays so, also when the first run of this version is for an earlier day', () => {
  const b = company();
  b.outOfOrder();
  b.manual('1200', '2800', 30000, '2026-01-20');
  b.manual('1200', '2800', 20000, '2026-02-20');
  b.receive(100, 1000, '2026-01-05');
  b.oldRun('2026-06-30');
  b.run('2026-01-31');
  b.run(END);
  assert.equal(b.ledger(), 100000, 'both are in the stock value, and nobody is asked about the second');
});

test('M1: only named, corrected by hand, then set back to book: asked, whatever the setting was', () => {
  const put = (b, value) => must(settingsSet(b.ctx, { key: 'inventory.run_correction', value, idempotencyKey: b.key() }));
  for (const back of ['book', 'name']) {
    const b = doubled();
    put(b, 'name');
    b.run('2026-12-05');
    const entryId = b.manual('4200', '1200', 45000, '2026-12-10', 'Fracht doppelt, korrigiert');
    put(b, back);
    refused(b.tryDraft(END), 'stock_entries_open');
    const run = b.run(END, { stockEntries: [{ entryId, counts: true }] });
    assert.deepEqual([run.deltaRappen, partsOf(run), run.changeParts.every((p) => p.booked), b.ledger()], [0, ['freight_twice -45000', 'counted_entry 45000'], true, 145000], back);
    const next = b.draft('2027-01-31');
    assert.deepEqual([next.deltaRappen, next.changeParts], [0, []], `${back}: named no longer`);
  }
});

test('only named, and corrected by hand in part: the rest is named, and booked once the setting says so', () => {
  const b = doubled();
  must(settingsSet(b.ctx, { key: 'inventory.run_correction', value: 'name', idempotencyKey: b.key() }));
  const entryId = b.manual('4200', '1200', 40000, '2026-12-10');
  const run = b.run(END, { stockEntries: [{ entryId, counts: true }] });
  assert.deepEqual([run.deltaRappen, run.changeParts.map((p) => [p.amountRappen, p.booked]), b.ledger()], [0, [[-40000, true], [-5000, false], [40000, true]], 150000]);
  must(settingsSet(b.ctx, { key: 'inventory.run_correction', value: 'book', idempotencyKey: b.key() }));
  assert.deepEqual([b.run('2027-01-31').deltaRappen, b.ledger('2027-01-31')], [-5000, 145000]);
});

test('only named, and a late opening balance counted: a person\'s word is booked under every setting', () => {
  const b = company();
  must(settingsSet(b.ctx, { key: 'inventory.run_correction', value: 'name', idempotencyKey: b.key() }));
  b.receive(100, 1000, '2026-01-05');
  b.unrun(b.run('2026-01-31'));
  const entryId = b.manual('1200', '2800', 100000, '2026-01-01');
  const run = b.run('2026-01-31', { stockEntries: [{ entryId, counts: true }] });
  assert.deepEqual([run.deltaRappen, b.ledger()], [0, 100000]);
});

test('M2: corrected by hand, then the voucher taken back: asked, and counted the books stay right', () => {
  const make = () => {
    const b = doubled();
    b.manual('4200', '1200', 45000, '2026-12-05', 'Fracht doppelt, korrigiert');
    b.unfreight(b.voucher);
    return b;
  };
  assert.equal(make().ledger(), 100000, 'right before the run');
  assert.deepEqual(bothAnswers(make, END), [100000, 55000]);
});

test('M2: in a book with older runs, two corrections of two days are one question', () => {
  const b = started({}, true);
  b.freight(b.line, 45000, '2026-11-15');
  const old = b.oldRun(NOV);
  const first = b.manual('4200', '1200', 45000, NOV, 'Fracht doppelt, korrigiert');
  b.unrun(old);
  const second = b.manual('4200', '1200', 10000, '2026-12-10');
  assert.deepEqual(refused(b.tryDraft(NOV), 'stock_entries_open').entries.map((e) => e.entryId), [first, second]);
});

test('an answer goes with the run it was given for: taken back, the entry is asked about again', () => {
  const b = started();
  const entryId = b.manual('1200', '2800', 30000, '2026-11-10');
  const wrong = b.run(NOV, { stockEntries: [{ entryId, counts: false }] });
  b.unrun(wrong);
  refused(b.tryDraft(NOV), 'stock_entries_open');
  assert.deepEqual([b.run(NOV, { stockEntries: [{ entryId, counts: true }] }).deltaRappen, b.ledger()], [-30000, 100000]);
  const other = started();
  other.outOfOrder();
  const said = other.manual('1200', '2800', 30000, '2026-11-10');
  const first = other.run(NOV, { stockEntries: [{ entryId: said, counts: true }] });
  other.run(END);
  other.unrun(first);
  assert.deepEqual([other.run('2027-01-31').deltaRappen, other.ledger('2027-01-31')], [-30000, 100000], 'a run that stands on the answer keeps it');
});

test('L1: an opening run names what earlier runs left wrong and leaves it to the next run, which shows it first', () => {
  const b = doubled();
  const { run } = must(inventoryValuationOpening(b.ctx, { asOf: END, lines: [{ itemId: b.itemIds[0], qty: 100, valueRappen: 145000 }], idempotencyKey: b.key() }));
  assert.deepEqual([run.deltaRappen, run.changeParts.map((p) => [p.kind, p.amountRappen, p.booked]), b.ledger()], [0, [['freight_twice', -45000, false]], 190000]);
  const next = b.draft(END);
  assert.deepEqual([next.deltaRappen, partsOf(next)], [-45000, ['freight_twice -45000']]);
});

// --- the rest of the engine reads the same figure ---------------------------------------------------

test('the stock report names what the books hold, and another company on the file never counts', () => {
  const b = started();
  b.freight(b.line, 45000, '2026-11-15');
  const seen = must(valuationReport(b.ctx, { asOf: NOV, method: 'weighted_avg' }));
  assert.deepEqual([seen.postedValueMinor, seen.unpostedDeltaMinor], [145000, 0]);
  const other = started({ shared: b.shared });
  other.freight(other.line, 7700, '2026-11-15');
  assert.equal(b.run(NOV).deltaRappen, 0);
  assert.equal(other.run(NOV).deltaRappen, 0);
  assert.equal(other.ledger(NOV), 107700);
});

test('the words about the entries of a book are never changed or deleted', () => {
  const b = company();
  b.manual('1200', '2800', 90000, '2026-01-01');
  b.receive(100, 1000, '2026-10-05');
  b.run('2026-10-31');
  assert.equal(b.db.prepare('SELECT COUNT(*) AS n FROM inventory_stock_entry WHERE workspace_id = ?').get(b.ws).n, 1);
  assert.throws(() => b.db.exec('UPDATE inventory_stock_entry SET counts = 0'), /immutable/);
  assert.throws(() => b.db.exec('DELETE FROM inventory_stock_entry'), /immutable/);
});

// --- write-downs, locked periods, replays, two drafts, the approval card -------------------------------

test('a write-down stated for the run is goods, never a fault: the freight is named beside it', () => {
  const b = doubled();
  const run = b.run(END, { netRealisableValues: { [b.itemIds[0]]: 1200 } });
  assert.deepEqual([run.totalValueRappen, run.deltaRappen, run.goodsChangeRappen], [120000, -70000, -25000]);
  assert.deepEqual(partsOf(run), ['freight_twice -45000']);
  assert.equal(b.ledger(), 120000);
  // The write-down is a statement and stays (J06 §11): the next run books nothing back, neither goods nor freight.
  const next = b.run('2027-01-31');
  assert.deepEqual([next.deltaRappen, partsOf(next)], [0, []]);
});

test('the fault is put right in the open period: the locked months keep their figures', () => {
  const b = doubled();
  must(lockPeriod(b.ctx, { period: '2026-11', kind: 'hard', idempotencyKey: b.key() }));
  const draft = b.tryDraft(NOV);
  if (draft.ok) assert.equal(inventoryValuationPost(b.ctx, { runId: draft.run.id, idempotencyKey: b.key() }).ok, false);
  assert.equal(b.run(END).deltaRappen, -45000);
  assert.deepEqual([b.ledger(NOV), b.ledger()], [190000, 145000]);
});

test('a post said twice books once, its answer names the same parts, and no word is recorded twice', () => {
  const b = doubled();
  b.manual('1200', '2000', 7000, '2026-12-05');
  const entryId = b.db.prepare("SELECT id FROM journal_entry WHERE workspace_id = ? AND source = 'manual'").get(b.ws).id;
  const say = { asOf: END, stockEntries: [{ entryId, counts: false }], idempotencyKey: 'draft-1' };
  const draft = must(b.tryDraft(END, say)).run;
  assert.equal(must(b.tryDraft(END, say)).run.id, draft.id);
  const post = () => must(inventoryValuationPost(b.ctx, { runId: draft.id, idempotencyKey: 'post-1' })).run;
  const rows = () => ['journal_entry', 'journal_line', 'inventory_stock_entry', 'inventory_valuation_run'].map((t) => b.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n);
  const first = post();
  const then = rows();
  assert.deepEqual(post().changeParts, first.changeParts);
  assert.deepEqual(rows(), then);
  assert.equal(b.ledger(), 152000);
});

test('two drafts of one day: the second books nothing more, or is refused, and the fault comes off once', () => {
  const b = doubled();
  const [one, two] = [b.draft(END), b.draft(END)];
  assert.equal(b.post(one.id).deltaRappen, -45000);
  const second = inventoryValuationPost(b.ctx, { runId: two.id, idempotencyKey: b.key() });
  if (second.ok) assert.equal(second.run.deltaRappen, 0);
  assert.equal(b.ledger(), 145000);
});

test('the approval card names the parts, and a proposal whose reason changed is not the one approved', () => {
  const b = doubled();
  const draft = b.draft(END);
  const payload = { runId: draft.id };
  const before = pinFor(b.ctx, 'inventory_valuation_post', payload);
  const said = {
    amountRappen: -45000, booked: true,
    text: { 'de-CH': draft.changeParts[0].text['de-CH'], en: draft.changeParts[0].text.en },
  };
  assert.deepEqual([before.figures.amountMinor, before.figures.amountParts], [-45000, [said]]);
  assert.deepEqual(withLiveAmount(b.ctx, 'inventory_valuation_post', payload, before.figures).amountParts, [said]);
  // An entry by hand that comes in has to be asked about: the card promises no amount until it is taken back.
  const entryId = b.manual('1200', '2000', 7000, '2026-12-12');
  const open = pinFor(b.ctx, 'inventory_valuation_post', payload);
  assert.notDeepEqual(open, before);
  assert.deepEqual([withLiveAmount(b.ctx, 'inventory_valuation_post', payload, before.figures).amountMinor], [null]);
  refused(inventoryValuationPost(b.ctx, { runId: draft.id, idempotencyKey: b.key() }), 'stock_entries_open');
  must(reverseEntry(b.ctx, { entryId, date: '2026-12-12', idempotencyKey: b.key() }));
  assert.deepEqual(pinFor(b.ctx, 'inventory_valuation_post', payload), before);
  // The voucher is taken back: the amount may stay the same, the reason does not.
  b.unfreight(b.voucher);
  assert.notDeepEqual(pinFor(b.ctx, 'inventory_valuation_post', payload), before);
});
