// J06 §12 on random books, against a model written from the rule alone: after a run, the stock account holds the stock value
// at the cut-off, plus the entries by hand that are something else. Two goods, receipts, sales down to the last piece,
// freight before, between and after runs, back-dated runs, runs and vouchers taken back in any order (the first run too), an
// opening balance entered in time or late, entries by hand and their reversals, the correction setting switched back and
// forth. One stock account: a book with several is refused (`run-baseline-several.test.mjs`). Every entry by
// hand is worth stock or not from the day it is written, and only the test knows: an entry the engine neither asks about nor
// takes over with the first run leaves the account wrong. A third of the books starts with runs of an older version; in
// some an older version comes back in between. More books: BASELINE_BOOKS=1000.
// Synthetic data only.

import test from 'node:test';
import assert from 'node:assert/strict';

import { reverseEntry } from '../../dist/core/ledger/index.js';
import { settingsSet } from '../../dist/core/settings/index.js';
import { END, company, generator, must } from './run-baseline-helpers.mjs';

const BOOKS = Number(process.env.BASELINE_BOOKS ?? 25);
const FIRST = Number(process.env.BASELINE_SEED ?? 1);
const KINDS = {};
let ASKED = 0;
let EMPTY = 0;
const DAY = (month, d) => `2026-${String(month).padStart(2, '0')}-${String(d).padStart(2, '0')}`;

function play(method, seed) {
  const pick = generator(seed * 7919 + (method === 'fifo' ? 1 : 0));
  const upgrade = pick(1, 3) === 1 ? pick(4, 10) : 0; // the month the new version came
  const mixed = upgrade === 0 && pick(1, 3) === 1; // an older version opens the book again now and then
  const b = company({ method, items: 2, frozen: upgrade === 0 && !mixed && pick(1, 4) === 1 });
  b.outOfOrder();
  const hand = []; // { id, date, on: { account: amount }, counts, taken, back: { date } | null }
  const left = [0, 0];
  const open = [];
  const vouchers = [];
  const runs = [];
  let ran = false;
  let healed = 0;
  let asked = 0;
  let correction = 'book';
  const where = () => `${method} seed ${seed}${upgrade > 0 ? ` upgraded in ${upgrade}` : mixed ? ' mixed' : ''}`;
  const beside = (day, account) => hand.filter((h) => !h.counts).reduce((s, h) => s + (h.date <= day ? h.on[account] ?? 0 : 0) - (h.back !== null && h.back.date <= day ? h.on[account] ?? 0 : 0), 0);
  const set = (name, value) => must(settingsSet(b.ctx, { key: `inventory.${name}`, value, idempotencyKey: b.key() }));
  const manual = (date, account = '1200') => {
    const amount = pick(1, 9000);
    const up = pick(0, 1) === 1;
    const id = b.manual(up ? account : '2800', up ? '2800' : account, amount, date);
    hand.push({ id, date, on: { [account]: up ? amount : -amount }, counts: pick(0, 1) === 1, taken: false, back: null });
  };
  const carried = (r) => r.lineCount > 0 || r.journalEntryId !== null;
  const run = (day, old) => {
    // The owner's rule (23.12.2026): with nothing in stock and no run standing that carried anything, a run books nothing, asks
    // nothing and is no first run. Every cost here is above zero, so no value is no stock.
    if (!old && b.stock(day) === 0 && !runs.some(carried)) {
      const was = b.ledger();
      const r = b.run(day);
      assert.deepEqual([r.lineCount, r.deltaRappen, r.journalEntryId, r.changeParts, b.ledger()], [0, 0, null, [], was], `${where()}: an empty beginning, ${day}`);
      EMPTY += 1;
      runs.push(r);
      return;
    }
    if (!ran) for (const h of hand) if (h.date <= day && h.on['1200'] !== undefined) { h.counts = true; h.taken = true; }
    if (old) { runs.push(b.oldRun(day)); ran = true; return; }
    let draft = b.tryDraft(day);
    if (draft.error === 'stock_entries_open') {
      asked += 1;
      const stockEntries = draft.entries.map((e) => {
        const h = hand.find((x) => x.id === e.entryId);
        assert.ok(h !== undefined && !h.taken, `${where()}: asked about an entry the first run took over, or about a reversal`);
        return { entryId: e.entryId, counts: h.counts };
      });
      assert.notEqual(b.report(day).status, 'balanced', `${where()}: not balanced while entries are open`);
      draft = b.tryDraft(day, { stockEntries });
    }
    assert.equal(draft.ok, true, `${where()}: ${JSON.stringify(draft)}`);
    const booked = b.post(draft.run.id);
    ran = true;
    runs.push(booked);
    for (const account of ['1200']) {
      const named = booked.changeParts.filter((p) => !p.booked && p.kind !== 'kept_beside').reduce((s, p) => s + p.amountRappen, 0);
      assert.ok(named === 0 || correction === 'name', `${where()}: only named, though the setting books it`);
      assert.equal(b.ledger(day, account) + named, b.stock(day) + beside(day, account), `${where()}, run on ${day}, ${account}`);
    }
    const report = b.report(day);
    assert.ok(report.accounts.every((a) => a.openEntries === 0), `${where()}: nothing is open after a run`);
    assert.equal(booked.deltaRappen, draft.run.deltaRappen);
    assert.equal(booked.goodsChangeRappen + booked.changeParts.filter((p) => p.booked).reduce((s, p) => s + p.amountRappen, 0), booked.deltaRappen, `${where()}: the parts and the goods are the change`);
    for (const p of booked.changeParts) {
      assert.ok(p.text['de-CH'].length > 0 && p.text.en.length > 0);
      if (p.kind === 'kept_beside') continue; // said, no fault
      if (upgrade === 0 && !mixed) assert.ok(['run_taken_back', 'earlier_day_run', 'before_first_run', 'counted_entry', 'left_on_account'].includes(p.kind), `${where()}: a new book holds no old fault: ${JSON.stringify(p)}`);
      else { healed += 1; KINDS[p.kind] = (KINDS[p.kind] ?? 0) + 1; }
    }
  };
  if (pick(1, 2) === 1) manual('2026-01-01', '1200');
  for (let month = 1; month <= 11; month += 1) {
    const old = month < upgrade || (mixed && pick(1, 3) === 1);
    for (const i of [0, 1]) {
      if (pick(1, 3) === 1) { const qty = pick(1, 60); open.push(b.receive(qty, pick(50, 3000), DAY(month, 6), b.itemIds[i])); left[i] += qty; }
      if (left[i] > 0 && pick(1, 2) === 1) { const qty = pick(1, 4) === 1 ? left[i] : pick(1, left[i]); b.sell(qty, DAY(month, 10), b.itemIds[i]); left[i] -= qty; }
    }
    if (open.length > 0 && pick(1, 2) === 1) {
      const lines = pick(1, 3) === 1 ? open.splice(0) : open.splice(pick(0, open.length - 1), 1);
      vouchers.push(b.freight(lines, pick(1, 60000), DAY(pick(1, 4) === 1 ? pick(1, month) : month, 15)));
    }
    if (vouchers.length > 0 && pick(1, 5) === 1) b.unfreight(vouchers.splice(pick(0, vouchers.length - 1), 1)[0]);
    if (runs.length > 0 && pick(1, 5) === 1) b.unrun(runs.splice(pick(0, runs.length - 1), 1)[0]);
    if (runs.length === 1 && pick(1, 3) === 1) { b.unrun(runs.pop()); if (pick(1, 2) === 1) manual('2026-01-01'); }
    if (pick(1, 3) === 1) manual(DAY(month, 20));
    const whole = hand.filter((h) => h.back === null);
    if (whole.length > 0 && pick(1, 5) === 1) {
      const h = whole[pick(0, whole.length - 1)];
      h.back = { date: h.date > DAY(month, 21) || pick(1, 3) === 1 ? h.date : DAY(month, 21) };
      must(reverseEntry(b.ctx, { entryId: h.id, date: h.back.date, idempotencyKey: b.key() }));
    }
    if (month >= upgrade && pick(1, 5) === 1) { correction = correction === 'book' ? 'name' : 'book'; set('run_correction', correction); }
    if (pick(1, 2) === 1) run(DAY(month, 28), old);
    if (month > 2 && pick(1, 8) === 1) run(DAY(pick(1, month - 1), 28), old);
  }
  if (correction === 'name') { run(END, false); correction = 'book'; set('run_correction', correction); }
  run(END, false);
  const again = b.draft(END);
  assert.deepEqual([again.deltaRappen, again.changeParts], [0, []], `${where()}: put right once`);
  b.shared.store.close();
  ASKED += asked;
  return healed;
}

for (const method of ['weighted_average', 'fifo']) {
  test(`${method}: ${BOOKS} random books from seed ${FIRST}: ledger = stock value + what a person booked, after every run`, (t) => {
    let healed = 0;
    for (let seed = FIRST; seed < FIRST + BOOKS; seed += 1) healed += play(method, seed);
    t.diagnostic(`${method}: parts named in older books: ${healed}, so far by kind ${JSON.stringify(KINDS)}, runs that asked: ${ASKED}, empty beginnings: ${EMPTY}`);
    if (BOOKS >= 25) assert.ok(healed > 0, 'the older books held a fault to name');
    if (BOOKS >= 25) assert.ok(EMPTY > 0, 'some book began with nothing in stock');
  });
}
