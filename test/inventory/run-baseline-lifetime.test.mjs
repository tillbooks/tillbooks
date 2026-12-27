// How long a word about an entry by hand lives (J06 §12): as long as a run stands that was posted while it was alive. The model
// here plays FORWARD, act by act: a word keeps the set of standing runs that rest on it, a reversal takes one out, and with
// the last one the word is gone for good. The engine works the same out BACKWARDS from what is in the book. Runs that book
// nothing are common here on purpose: nothing but their own number tells their order. Synthetic data only.
//   LIFETIME_BOOKS=500 LIFETIME_SEED=1 node --test test/inventory/run-baseline-lifetime.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';

import { company, generator, must } from './run-baseline-helpers.mjs';

const BOOKS = Number(process.env.LIFETIME_BOOKS ?? 40), FIRST = Number(process.env.LIFETIME_SEED ?? 1);
const DAYS = ['2026-01-31', '2026-02-28', '2026-03-31', '2026-04-30'];

function play(seed, n) {
  const r = generator(seed * 7717 + 3);
  const b = company({ method: r(0, 1) ? 'fifo' : 'weighted_average' });
  b.outOfOrder();
  b.puts = (parts) => parts.some((p) => ['run_taken_back', 'earlier_day_run', 'left_on_account', 'earlier_run'].includes(p.kind));
  const log = [], hand = [], runs = [];
  /** entryId -> { counts, on: the standing runs that rest on it }; what the first run took over rests on nothing and stays. */
  const words = new Map(), over = new Set();
  let posted = 0;
  const where = () => `book ${seed}\n${log.join('\n')}`;
  const day = () => `2026-0${r(1, 4)}-${String(r(1, 28)).padStart(2, '0')}`;
  b.receive(r(1, 9) * 10, 1000, '2026-01-02');
  for (let step = 0; step < 14; step += 1) {
    const act = r(0, 9);
    if (act === 0) { b.receive(r(1, 9), 1000, day()); log.push('goods'); }
    else if (act <= 2) {
      const h = { net: r(1, 90) * 100, date: day() };
      h.id = b.manual('1200', '2800', h.net, h.date);
      hand.push(h); log.push(`hand ${h.date} ${h.net}`);
    } else if (act <= 5 && runs.length > 0) {
      const [run] = runs.splice(r(0, runs.length - 1), 1);
      b.unrun(run); log.push(`back ${run.asOf}`); n.back += 1;
      for (const [id, w] of words) { w.on.delete(run.id); if (w.on.size === 0) { words.delete(id); n.ended += 1; } }
    } else {
      const asOf = DAYS[r(0, 3)], due = hand.filter((h) => h.date <= asOf);
      if (posted === 0) for (const h of due) over.add(h.id);
      const unsaid = (list) => list.filter((h) => !over.has(h.id) && !words.has(h.id)).map((h) => h.id).sort();
      const expected = unsaid(due), later = unsaid(hand.filter((h) => h.date > asOf));
      const first = b.tryDraft(asOf);
      const asked = first.ok ? [] : first.entries.map((e) => e.entryId);
      assert.deepEqual(asked.filter((id) => !later.includes(id)).sort(), expected, `who is asked about at ${asOf}: ${where()}`);
      if (asked.length > 0) n.asked += 1;
      const said = asked.map((entryId) => ({ entryId, counts: r(0, 1) === 1 }));
      const draft = first.ok ? first : must(b.tryDraft(asOf, { stockEntries: said }));
      const parts = draft.run.changeParts;
      // An entry of a later day comes in only beside a part that puts an earlier run right.
      if (asked.length > expected.length) assert.ok(first.entries.length > 0 && b.puts(parts), `a later day is asked about only beside a correction: ${where()}`);
      assert.deepEqual(parts.filter((p) => p.kind === 'kept_beside').map((p) => p.entryId).sort(), said.filter((w) => !w.counts).map((w) => w.entryId).sort(), `what stays beside is said: ${where()}`);
      const run = b.post(draft.run.id);
      posted += 1; runs.push(run);
      for (const w of said) words.set(w.entryId, { counts: w.counts, on: new Set() });
      for (const w of words.values()) w.on.add(run.id);
      log.push(`run ${asOf} ${JSON.stringify(said.map((w) => w.counts))} = ${run.deltaRappen}`);
      if (run.deltaRappen === 0) n.nothing += 1;
      const beside = due.filter((h) => words.get(h.id)?.counts === false).reduce((s, h) => s + h.net, 0);
      assert.equal(b.ledger(asOf), b.stock(asOf) + beside, `account = stock + what stays beside: ${where()}`);
    }
  }
}

test(`${BOOKS} random books from seed ${FIRST}: a word lives as long as something rests on it, and never comes back`, (t) => {
  const n = { back: 0, ended: 0, asked: 0, nothing: 0 };
  for (let s = 0; s < BOOKS; s += 1) play(FIRST + s, n);
  t.diagnostic(JSON.stringify(n));
  assert.ok(n.ended > BOOKS / 4 && n.nothing > BOOKS / 4 && n.asked > BOOKS / 2, 'the books bite');
});
