// Second critic of the run baseline (J06 §12): random books in which a person changes their mind. Every run is told about
// EVERY entry by hand (`stockEntries`), and what they are changes from run to run, entries the first run took over included.
// After a run: ledger = stock value (on its stock account) + the entries that are now "beside", on every account, plus what
// is only named; the card's figure is the booked one; a second draft books nothing. Synthetic data only. Run from test/inventory/.
// One stock account since 24.12.2026: the bank 1020 only pays, and a book with several is refused (`run-baseline-several`).
//   MINDS_BOOKS=200 MINDS_SEED=5001 node --test test/inventory/critic2-minds.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { reverseEntry } from '../../dist/core/ledger/index.js';
import { settingsSet } from '../../dist/core/settings/index.js';
import { wordProblem } from '../../dist/core/inventory/stockAccount.js';
import { valuationRunChangeRappen } from '../../dist/core/inventory/valuationChange.js';
import { company, generator, must } from './run-baseline-helpers.mjs';

const N = Number(process.env.MINDS_BOOKS ?? 10), FIRST = Number(process.env.MINDS_SEED ?? 1);
const DAY = (m, d) => `2026-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
const ACC = ['1200'];

function play(seed) {
  const pick = generator(seed * 6151 + 7);
  const method = pick(0, 1) ? 'fifo' : 'weighted_average';
  const b = company({ method, items: 2, frozen: pick(1, 4) === 1 });
  b.outOfOrder();
  const olderUntil = pick(1, 3) === 1 ? pick(3, 7) : 0;
  const control = '1200';
  let correction = 'book';
  const hand = [], left = [0, 0], open = [], vouchers = [], runs = [];
  const set = (k, v) => must(settingsSet(b.ctx, { key: `inventory.${k}`, value: v, idempotencyKey: b.key() }));
  const log = [];
  const where = () => `seed ${seed} ${method}\n${log.join('\n')}`;
  const manual = (date) => {
    const amount = pick(1, 9000), a = control, o = pick(1, 5) === 1 ? '1020' : '2800';
    const id = b.manual(a, o, amount, date);
    hand.push({ id, date, on: { [a]: amount, [o]: -amount }, counts: true, back: null });
    log.push(`hand ${date} ${a}/${o} ${amount}`);
  };
  const run = (day) => {
    const ctl = b.acc(control);
    // The owner's rule (23.12.2026, after this critic): with nothing in stock and no run standing that carried anything, nothing is booked.
    if (b.stock(day) === 0 && !runs.some((r) => r.lineCount > 0 || r.journalEntryId !== null)) {
      const was = b.ledger(), r = b.post(must(b.tryDraft(day), where()).run.id);
      assert.deepEqual([r.deltaRappen, r.journalEntryId, r.changeParts, b.ledger()], [0, null, [], was], where());
      runs.push(r); log.push(`empty beginning ${day}`);
      return;
    }
    for (const h of hand) if (pick(1, 3) === 1) h.counts = !h.counts;
    const words = hand.filter((h) => (h.date <= day || pick(0, 1)) && wordProblem(b.ctx, h.id, ctl) === null).map((h) => ({ entryId: h.id, counts: h.counts }));
    const said = new Set(words.map((w) => w.entryId));
    let d = b.tryDraft(day, { stockEntries: words });
    if (d.error === 'stock_entries_open') {
      assert.ok(d.entries.every((e) => !said.has(e.entryId)), `asked again ${where()}`);
      d = b.tryDraft(day, { stockEntries: [...words, ...d.entries.map((e) => ({ entryId: e.entryId, counts: hand.find((h) => h.id === e.entryId).counts }))] });
    }
    must(d, where());
    const card = valuationRunChangeRappen(b.ctx, d.run.id);
    const r = b.post(d.run.id);
    runs.push(r);
    log.push(`run ${day} on ${control} ${correction}: ${r.deltaRappen} ${r.changeParts.map((p) => `${p.kind} ${p.amountRappen} ${p.booked}`)}`);
    assert.equal(card, r.deltaRappen, where());
    assert.equal(r.goodsChangeRappen + r.changeParts.filter((p) => p.booked).reduce((s, p) => s + p.amountRappen, 0), r.deltaRappen);
    const touched = new Set(b.db.prepare('SELECT DISTINCT a.number FROM account a').all().map((x) => x.number));
    for (const a of ACC) {
      if (!touched.has(a)) continue;
      const known = a === control || r.changeParts.some((p) => p.accountId === b.acc(a)) || hand.every((h) => h.on[a] === undefined || wordProblem(b.ctx, h.id, ctl) === null);
      if (!known) continue;
      const beside = hand.reduce((s, h) => s + (h.on[a] === undefined || h.counts ? 0 : (h.date <= day ? h.on[a] : 0) - (h.back !== null && h.back <= day ? h.on[a] : 0)), 0);
      const named = r.changeParts.filter((p) => !p.booked && p.kind !== 'kept_beside' && p.accountId === b.acc(a)).reduce((s, p) => s + p.amountRappen, 0);
      assert.equal(b.ledger(day, a) + named, (a === control ? b.stock(day) : 0) + beside, `${a} on ${day} ${where()}`);
    }
    const again = b.tryDraft(day);
    if (again.ok) assert.equal(again.run.deltaRappen, 0, `again ${where()}`);
  };
  if (pick(0, 1)) manual('2026-01-01');
  for (let m = 1; m <= 11; m += 1) {
    const old = m < olderUntil;
    for (const i of [0, 1]) {
      if (pick(1, 3) === 1) { const q = pick(1, 60); open.push(b.receive(q, pick(50, 3000), DAY(m, 6), b.itemIds[i])); left[i] += q; }
      if (left[i] > 0 && pick(0, 1)) { const q = pick(1, 4) === 1 ? left[i] : pick(1, left[i]); b.sell(q, DAY(m, 10), b.itemIds[i]); left[i] -= q; }
    }
    if (open.length > 0 && pick(0, 1)) { const lines = open.splice(pick(0, open.length - 1), 1); vouchers.push(b.freight(lines, pick(1, 60000), DAY(pick(1, m), 15), { account: '1200' })); log.push(`freight m${m}`); }
    if (vouchers.length > 0 && pick(1, 5) === 1) { b.unfreight(vouchers.splice(pick(0, vouchers.length - 1), 1)[0]); log.push(`unfreight m${m}`); }
    if (runs.length > 0 && pick(1, 4) === 1) { const [r] = runs.splice(pick(0, runs.length - 1), 1); b.unrun(r); log.push(`unrun ${r.asOf} in ${m}`); }
    if (pick(1, 3) === 1) manual(DAY(m, 20));
    const whole = hand.filter((h) => h.back === null);
    if (whole.length > 0 && pick(1, 5) === 1) { const h = whole[pick(0, whole.length - 1)]; h.back = h.date > DAY(m, 21) ? h.date : DAY(m, 21); must(reverseEntry(b.ctx, { entryId: h.id, date: h.back, idempotencyKey: b.key() })); log.push(`reverse ${h.date} on ${h.back}`); }
    if (!old && pick(1, 6) === 1) { correction = correction === 'book' ? 'name' : 'book'; set('run_correction', correction); }
    if (pick(1, 3) > 1) { const day = DAY(m > 2 && pick(1, 6) === 1 ? pick(1, m - 1) : m, 28); if (old) { const r = b.oldRun(day); runs.push({ ...r, asOf: day }); log.push(`OLD ${day} ${r.deltaRappen}`); } else run(day); }
  }
  run('2026-12-31');
  b.shared.store.close();
}

test(`${N} random books from seed ${FIRST}, minds changed`, () => {
  let bad = 0;
  for (let s = FIRST; s < FIRST + N; s += 1) { try { play(s); } catch (e) { bad += 1; if (bad <= 3) console.log(e.message.slice(0, 2500)); else console.log('also seed', s); } }
  assert.equal(bad, 0, `${bad} of ${N} books wrong`);
});
