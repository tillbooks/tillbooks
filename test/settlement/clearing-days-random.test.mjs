// A42 section 18 under random sequences, against a slow count of its own. Two properties:
//   1. By hand: two sources with lists that change, late sales, and moves between the accounts, the bank and an expense,
//      some taken back. The payouts by month and the mark equal the table below, which reads one booking at a time.
//   2. A company that follows TILL's proposal («the day after the last booking») never loses a payout, however it books them:
//      each month shows what reached the bank, and nothing is marked.
// Seeds: TILL_CLEARING_FUZZ_SEEDS (12 by default). SYNTHETIC BY CONSTRUCTION.

import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { stateSettlementPair } from '../../dist/core/settlement/index.js';
import { assertClaimInvariantHolds } from '../banking/bank-inbox-support.mjs';
import { MODES, ONE, TWO, ev, world, list, template, change, question, feed, pay, post, undo, balances, payouts, mark, must, ticking, TO } from './clearing-days-support.mjs';

afterEach(assertClaimInvariantHolds);

const SEEDS = Number(process.env.TILL_CLEARING_FUZZ_SEEDS ?? 12);
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const dayOf = (n) => new Date(Date.UTC(2026, 0, 1 + n)).toISOString().slice(0, 10);
const francs = (minor) => (minor / 100).toFixed(2);
const at = (rows, day) => rows.reduce((a, [account, from]) => (from === undefined || from <= day ? account : a), rows[0][0]);

/** One move of money from X to Y on a day, read by the table of the design. `letGo`: on no list any more, with money of its source. */
function read(lists, letGo, x, y, day, minor) {
  const state = (a) => {
    if (lists.some((l) => at(l, day) === a)) return 'now';
    if (letGo.has(a) || lists.some((l) => l.some(([account, from]) => account === a && (from === undefined || from <= day)))) return 'gone';
    return lists.some((l) => l.some(([account]) => account === a)) ? 'later' : a === '6500' ? 'expense' : 'balance';
  };
  const [from, to] = [state(x), state(y)];
  if (from === 'now') return to === 'gone' || to === 'balance' ? { paid: minor } : to === 'later' ? { named: [y, minor] } : {};
  if (from === 'later' && to === 'now') return { named: [x, -minor] };
  if ((from === 'gone' || from === 'later') && to === 'balance') return { named: [x, minor] };
  return from === 'balance' && to === 'now' ? { paid: -minor } : {};
}

test(`[INVARIANT payouts-by-the-day] ${SEEDS} random books by hand`, () => {
  for (let seed = 1; seed <= SEEDS; seed += 1) {
    const r = rng(seed);
    const pick = (xs) => xs[Math.floor(r() * xs.length)];
    const t = ticking(world(TO));
    const lists = [[['A']], [[pick(['A', 'B', 'K'])]]];
    list(t, 'A'); list(t, lists[1][0][0], TWO);
    must(stateSettlementPair(t.ctx, { ...ONE, answer: 'own', others: [TWO], idempotencyKey: 'own' }));
    const moves = [];
    const sold = [new Set(), new Set()];
    const want = { A: 0, B: 0 };
    const put = (a, minor) => { if (a in want) want[a] += minor; };
    for (let step = 0; step < 30; step += 1) {
      const dice = r();
      const day = dayOf(Math.floor(r() * 360));
      if (dice < 0.15) {
        const who = pick([0, 1]);
        const days = [...new Set(Array.from({ length: Math.floor(r() * 3) }, () => dayOf(20 + Math.floor(r() * 320))))].sort();
        const rows = [[pick(['A', 'B', 'K'])]];
        for (const d of days) rows.push([pick(['A', 'B', 'K'].filter((a) => a !== rows.at(-1)[0])), d]);
        lists[who] = rows;
        list(t, rows.map((x) => x.join(':')).join(' '), [ONE, TWO][who]);
      } else if (dice < 0.35) {
        const who = pick([0, 1]);
        const [done] = must(feed(t, [ev(`s${step}`, 'sale', day, (1081 * (step + 1)) / 100, (81 * (step + 1)) / 100)], [ONE, TWO][who])).events;
        assert.equal(done.outcome, 'booked', `seed ${seed}: ${JSON.stringify(done)}`);
        put(at(lists[who], day), 1081 * (step + 1));
        sold[who].add(at(lists[who], day));
      } else if (dice < 0.9 || moves.length === 0) {
        const x = pick(['A', 'B', 'K', 'Bk']);
        const y = pick(['A', 'B', 'K', 'Bk', '6500'].filter((a) => a !== x));
        const minor = 1 + Math.floor(r() * 9000);
        moves.push({ x, y, day, minor, sign: 1, lists: [...lists], sold: sold.map((s) => new Set(s)), id: post(t, day, `${y}+${francs(minor)} ${x}-${francs(minor)}`).entryId });
        put(y, minor); put(x, -minor);
      } else {
        const m = pick(moves);
        if (m.back) continue;
        m.back = dayOf(Math.min(364, (Date.parse(m.day) - Date.parse('2026-01-01')) / 86400000 + 1 + Math.floor(r() * 60)));
        undo(t, m.id, m.back);
        put(m.y, -m.minor); put(m.x, m.minor);
      }
    }
    const paid = {};
    const named = {};
    // What a move did with a source's money, by the lists as they stood when it was booked and as they stand at the end.
    const brought = [new Set(), new Set()];
    for (const m of moves) {
      for (const who of [0, 1]) {
        const [then, end] = [m.lists[who], lists[who]];
        const begun = (l, a) => l.some(([x, from]) => x === a && (from === undefined || from <= m.day));
        const his = begun(then, m.x) || begun(end, m.x) || brought[who].has(m.x) || m.sold[who].has(m.x);
        const target = at(then, m.day) === m.y || at(end, m.day) === m.y || then.some(([x, from]) => x === m.y && from > m.day);
        if (his && target) brought[who].add(m.x).add(m.y);
      }
    }
    sold.forEach((on, who) => brought[who].forEach((a) => on.add(a)));
    const letGo = new Set(sold.flatMap((on, who) => [...on].filter((a) => !lists[who].some(([account]) => account === a))));
    for (const m of moves) {
      const got = read(lists, letGo, m.x, m.y, m.day, m.minor);
      for (const [day, sign] of [[m.day, 1], ...(m.back ? [[m.back, -1]] : [])]) {
        if (got.paid) paid[day.slice(0, 7)] = (paid[day.slice(0, 7)] ?? 0) + sign * got.paid;
        if (got.named) named[got.named[0]] = (named[got.named[0]] ?? 0) + sign * got.named[1];
      }
    }
    const clean = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== 0).sort());
    assert.deepEqual(clean(payouts(t)), clean(paid), `seed ${seed}: payouts by month, lists ${JSON.stringify(lists)}`);
    assert.deepEqual(clean(mark(t)), clean(named), `seed ${seed}: the mark, lists ${JSON.stringify(lists)}`);
    assert.deepEqual(balances(t), [want.A, want.B], `seed ${seed}: every sale stands on the account of its day`);
    t.store.close?.();
  }
});

for (const mode of MODES) {
  test(`[INVARIANT proposal-loses-nothing] ${mode}: after every change on the proposed day the payouts are what reached the bank`, () => {
    for (let seed = 101; seed <= 100 + SEEDS; seed += 1) {
      const r = rng(seed);
      const t = world(mode);
      must(template(t, 'A'));
      let account = 'A';
      let day = 3;
      const paid = {};
      const late = [];
      for (let i = 0; i < 9; i += 1) {
        const sales = 1 + Math.floor(r() * 3);
        const events = Array.from({ length: sales }, (_, k) => ev(`${i}-s${k}`, 'sale', dayOf(day + k), 108.1, 8.1, `${i}-p`));
        events.push(ev(`${i}-f`, 'processing_fee', dayOf(day + sales), -3.24, -0.24, `${i}-p`));
        const amount = sales * 10810 - 324;
        events.push(ev(`${i}-p`, 'bank_payout', dayOf(day + sales + 1), -amount / 100, null, `${i}-p`));
        must(feed(t, events));
        const on = dayOf(day + sales + 2);
        pay(t, on, amount / 100, `${i}-p`);
        paid[on.slice(0, 7)] = (paid[on.slice(0, 7)] ?? 0) + amount;
        if (r() < 0.3) { // money taken out by hand
          post(t, on, `Bk+5.00 ${account}-5.00`);
          paid[on.slice(0, 7)] += 500;
          late.push(500);
        }
        if (r() < 0.5) {
          const next = r() < 0.5 ? 'K' : account === 'A' ? 'B' : 'A';
          if (next !== account) {
            const q = question(t, next);
            assert.deepEqual([q.asks, q.from], [true, dayOf(day + sales + 3)], `seed ${seed}: the day after the last booking`);
            change(t, next, q.from);
            account = next;
          }
        }
        day += sales + 3 + Math.floor(r() * 25);
      }
      assert.deepEqual(payouts(t), paid, `seed ${seed}: payouts by month`);
      assert.deepEqual(mark(t), {}, `seed ${seed}: nothing is without a home`);
      t.store.close?.();
    }
  });
}
