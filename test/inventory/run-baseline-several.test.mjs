// J06 §12, the gate on random books: 1200, 1170 and the bank 1020 become stock accounts in every way there is (a run, a run
// of an older version with or without goods, `inventoryAccountId`, a voucher, the setting), in any order, taken back or not.
// The test keeps its own list of what happened and says how many stock accounts the book has. With more than one, NOTHING
// books: every draft, waiting draft and opening is refused with exactly those accounts, no row is written, no figure is
// promised and no check says balanced. More books: SEVERAL_BOOKS=1000. Synthetic data only.

import test from 'node:test';
import assert from 'node:assert/strict';

import * as inventory from '../../dist/core/inventory/index.js';
import { valuationReport } from '../../dist/core/stock/index.js';
import { reverseEntry } from '../../dist/core/ledger/index.js';
import { company, generator, moveStockAccount, must } from './run-baseline-helpers.mjs';

const BOOKS = Number(process.env.SEVERAL_BOOKS ?? 40);
const FIRST = Number(process.env.SEVERAL_SEED ?? 1);
const ACC = ['1020', '1170', '1200'];
const DAY = (m, d) => `2026-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
const TABLES = ['journal_entry', 'journal_line', 'inventory_valuation_run', 'inventory_valuation_line', 'inventory_stock_entry'];
const seen = { refused: 0, booked: 0, waiting: 0, several: 0, one: 0, back: 0 };

function play(seed) {
  const pick = generator(seed * 4241 + 11);
  const b = company({ method: pick(0, 1) ? 'fifo' : 'weighted_average', frozen: pick(1, 3) === 1 });
  b.outOfOrder();
  const log = [];
  const where = (more = '') => `seed ${seed} ${more}\n${log.join('\n')}`;
  // What happened, by the test's own book-keeping.
  const byRun = new Set(); // accounts a run was posted for, taken back or not
  const byVoucher = new Set();
  const everSetting = new Set(['1200']);
  const booked = new Set(); // accounts anything is booked on
  let setting = '1200', emptyOldRun = false, waiting = null;
  const runs = [], vouchers = [], hand = [], lines = [];
  const stockAccounts = (on) => ACC.filter((a) => a === on || byRun.has(a) || byVoucher.has(a) || (everSetting.has(a) && (booked.has(a) || emptyOldRun)));
  const count = () => TABLES.map((t) => b.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n);
  const aim = () => (pick(1, 3) === 1 ? ACC[pick(0, 2)] : setting);
  const posted = (r, on) => { byRun.add(on); if (r.deltaRappen !== 0) booked.add(on); runs.push(r); seen.booked += 1; };
  const refused = (r, on, what) => {
    assert.equal(r.error, 'several_stock_accounts', where(`${what} on ${on}: ${JSON.stringify(r).slice(0, 300)}`));
    assert.deepEqual(r.accounts.map((a) => a.accountNumber), stockAccounts(on), where(what));
    seen.refused += 1;
  };
  /** Answers every question, so nothing but the gate can stand in the way. */
  const answered = (call) => { const r = call([]); return r.error === 'stock_entries_open' ? call(r.entries.map((e) => ({ entryId: e.entryId, counts: pick(0, 1) === 1 }))) : r; };

  const acts = {
    setting: () => {
      if (pick(1, 5) === 1) { moveStockAccount(b, null); setting = '1200'; }
      else { setting = ACC[pick(0, 2)]; moveStockAccount(b, setting); }
      everSetting.add(setting); log.push(`setting ${setting}`);
    },
    goods: (m) => { lines.push(b.receive(pick(1, 60), pick(50, 3000), DAY(m, 6))); log.push(`goods ${m}`); },
    freight: (m) => {
      if (lines.length === 0) return;
      const on = pick(1, 3) === 1 ? '1170' : '1200', clear = pick(0, 1) ? '1020' : '2300';
      const [line] = lines.splice(pick(0, lines.length - 1), 1), was = b.ledger(undefined, on);
      vouchers.push(b.freight(line, pick(1, 60000), DAY(m, 15), { account: on, clearingAccountId: b.acc(clear) }));
      byVoucher.add(on); if (b.ledger(undefined, on) !== was) booked.add(on); if (clear === '1020') booked.add('1020');
      log.push(`freight ${m} ${on}/${clear}`);
    },
    unfreight: () => { if (vouchers.length > 0) { b.unfreight(vouchers.splice(pick(0, vouchers.length - 1), 1)[0]); log.push('freight back'); } },
    hand: (m) => {
      const a = ACC[pick(0, 2)], o = pick(1, 3) === 1 ? ACC.filter((x) => x !== a)[pick(0, 1)] : '2800';
      hand.push({ id: b.manual(a, o, pick(1, 9000), DAY(m, 20)), day: DAY(m, 20) }); booked.add(a); if (o !== '2800') booked.add(o); log.push(`hand ${a}/${o}`);
    },
    unhand: (m) => { if (hand.length > 0) { const [e] = hand.splice(pick(0, hand.length - 1), 1), day = DAY(m, 21); must(reverseEntry(b.ctx, { entryId: e.id, date: day < e.day ? e.day : day, idempotencyKey: b.key() })); log.push('hand back'); } },
    oldRun: (m) => {
      const on = aim(), empty = b.stock(DAY(m, 28)) === 0 && lines.length === 0 && inventory.inventoryValuationReport(b.ctx, { asOf: DAY(m, 28) }).lines.length === 0;
      const r = b.oldRun(DAY(m, 28), on);
      // Without a line it does not say its account.
      if (b.db.prepare('SELECT COUNT(*) AS n FROM inventory_valuation_line WHERE run_id = ?').get(r.id).n === 0) { emptyOldRun = true; runs.push(r); } else posted(r, on);
      log.push(`OLD run ${m} on ${on}${empty ? ', nothing in stock' : ''}`);
    },
    unrun: () => {
      if (runs.length === 0) return;
      const before = b.db.prepare("SELECT COUNT(*) AS n FROM inventory_valuation_run WHERE status = 'reversed'").get().n;
      b.unrun(runs.splice(pick(0, runs.length - 1), 1)[0]);
      assert.equal(b.db.prepare("SELECT COUNT(*) AS n FROM inventory_valuation_run WHERE status = 'reversed'").get().n, before + 1);
      seen.back += 1; log.push('run back');
    },
    draft: (m) => {
      const on = aim(), more = on === setting ? {} : { inventoryAccountId: b.acc(on) }, was = count();
      const r = answered((stockEntries) => b.tryDraft(DAY(m, 28), { ...more, stockEntries }));
      if (stockAccounts(on).length > 1) { refused(r, on, 'draft'); assert.deepEqual(count(), was, where('a refused draft writes nothing')); return; }
      must(r, where(`draft on ${on}`)); waiting = { id: r.run.id, on }; log.push(`draft ${m} on ${on}`);
    },
    post: () => {
      if (waiting === null) return;
      const { id, on } = waiting, was = count();
      const r = inventory.inventoryValuationPost(b.ctx, { runId: id, idempotencyKey: b.key() });
      if (r.error === 'stale_draft' || r.error === 'stock_entries_open') { if (r.error === 'stock_entries_open') assert.equal(stockAccounts(on).length, 1, where('asked in a book with several')); waiting = null; return; }
      if (stockAccounts(on).length > 1) {
        refused(r, on, 'post'); assert.deepEqual(count(), was, where('a refused post writes nothing')); seen.waiting += 1;
        const shown = b.get({ id });
        assert.deepEqual([shown.deltaRappen, shown.changeParts, shown.severalStockAccounts.map((a) => a.accountNumber)], [null, [], stockAccounts(on)], where('the waiting draft'));
        return;
      }
      posted(must(r, where(`post on ${on}`)).run, on); waiting = null; log.push(`post on ${on}: ${r.run.deltaRappen}`);
    },
    opening: (m) => {
      const on = aim(), was = count(), more = on === setting ? {} : { inventoryAccountId: b.acc(on) };
      const lineOf = [{ itemId: b.itemIds[0], qty: 5, valueRappen: pick(1, 90000) }];
      const r = answered((stockEntries) => inventory.inventoryValuationOpening(b.ctx, { asOf: DAY(m, 27), lines: lineOf, stockEntries, idempotencyKey: b.key(), ...more }));
      if (stockAccounts(on).length > 1) { refused(r, on, 'opening'); assert.deepEqual(count(), was, where('a refused opening writes nothing')); return; }
      posted(must(r, where(`opening on ${on}`)).run, on); log.push(`opening ${m} on ${on}`);
    },
  };
  const names = [...Object.keys(acts), 'draft', 'draft', 'post', 'post', 'goods'];
  for (let n = 0; n < 45; n += 1) {
    const m = pick(1, 11);
    acts[names[pick(0, names.length - 1)]](m);
    // Every reader, after every act.
    const all = stockAccounts(setting), check = b.check(DAY(m, 1).slice(0, 7)), report = inventory.inventoryReconciliationReport(b.ctx, { asOf: DAY(m, 28) });
    const stock = must(valuationReport(b.ctx, { asOf: DAY(m, 28) }));
    if (all.length > 1) {
      seen.several += 1;
      refused(check, setting, 'check'); refused(report, setting, 'report');
      assert.deepEqual([stock.postedValueMinor, stock.unpostedDeltaMinor], [null, null], where('the stock report'));
    } else {
      seen.one += 1;
      assert.notEqual(check.error, 'several_stock_accounts', where('one account, and refused'));
      must(report, where()); assert.equal(typeof stock.postedValueMinor, 'number', where());
    }
  }
  b.shared.store.close();
}

test(`${BOOKS} random books from seed ${FIRST}: with several stock accounts no run books anything`, async (t) => {
  for (let seed = FIRST; seed < FIRST + BOOKS; seed += 1) { await new Promise((done) => { setImmediate(done); }); play(seed); }
  t.diagnostic(JSON.stringify(seen));
  assert.ok(seen.refused > BOOKS && seen.booked > BOOKS && seen.waiting > 0 && seen.one > BOOKS && seen.back > 0, `the books bite: ${JSON.stringify(seen)}`);
});
