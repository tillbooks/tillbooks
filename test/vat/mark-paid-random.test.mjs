/**
 * Random books against a model that knows nothing of the engine: what was said, what was reversed, and what each booking put on the
 * MWST accounts. After every book the engine must say exactly that: a period is marked if and only if its word stands, the tile leads
 * with the oldest one without a word, its sum is the return's and the amount without a tax code is the model's. Two companies
 * share each store. A seed is printed with every failure; TILL_RANDOM_BOOKS sets how many books.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { must, world } from './paid-world.mjs';

const BOOKS = Number(process.env.TILL_RANDOM_BOOKS ?? 25);
const SEED = Number(process.env.TILL_RANDOM_SEED ?? 1);

const QUARTERS = [['2026-Q1', '2026-01-01', '2026-03-31'], ['2026-Q2', '2026-04-01', '2026-06-30'], ['2026-Q3', '2026-07-01', '2026-09-30']];

function rng(seed) {
  let s = seed >>> 0;
  return (n) => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
}

/** Bookings without a tax code: [lines, what they add to the MWST accounts]. Written out by hand, not computed. */
const SHAPES = [
  (m) => [[['1100', m], ['2200', -m]], m],
  (m) => [[['1020', m * 11], ['3200', -m * 10], ['2200', -m]], m],
  (m) => [[['6500', m * 10], ['1171', m], ['1020', -m * 11]], m],
  (m) => [[['1171', m], ['2200', -m]], 2 * m],
  (m) => [[['6900', m], ['2201', -m]], m],
  (m) => [[['1020', m], ['2201', -m]], m],
  (m) => [[['2200', m], ['1020', -m]], 0],
  (m) => [[['2201', m], ['2000', -m]], 0],
  (m) => [[['1020', m], ['1170', -m]], 0],
  (m) => [[['2200', 3 * m], ['1170', -m], ['2201', -2 * m]], 0],
  (m) => [[['8900', m], ['2850', -m]], 0],
];

function company(r, w) {
  const book = { w, bookings: [], words: new Map(), statements: [], marked: 0, ended: 0 };
  const day = (from, months) => `2026-${String(from + r(months)).padStart(2, '0')}-${String(1 + r(28)).padStart(2, '0')}`;
  const stands = (b) => b.reversals % 2 === 0;
  book.step = () => {
    const roll = r(12);
    const minor = 100 * (1 + r(6)); // few sums, so equal ones are common
    if (roll < 4) {
      const [lines, adds] = SHAPES[r(SHAPES.length)](minor);
      const date = day(1, 11);
      book.bookings.push({ id: w.book(date, lines), date, adds, reversals: 0, tip: null });
    } else if (roll < 6) {
      const date = day(1, 11);
      book.bookings.push({ id: r(2) ? w.sale(date, minor * 10) : w.buy(date, minor * 10), date, adds: 0, reversals: 0, tip: null });
    } else if (roll < 8 && book.bookings.length > 0) {
      // A Storno, or the Storno of the last Storno.
      const b = book.bookings[r(book.bookings.length)];
      b.tip = w.storno(b.tip ?? b.id, '2026-12-01');
      b.reversals += 1;
      for (const [label, word] of book.words) if (word.names === b) { book.words.delete(label); book.ended += 1; }
    } else if (roll < 11) {
      const [label] = QUARTERS[r(3)];
      const names = r(2) && book.bookings.length > 0 ? book.bookings[r(book.bookings.length)] : null;
      const older = r(3) === 0 ? QUARTERS.map(([l]) => l).filter((l) => l < label) : [];
      const res = w.mark(label, { ...(names ? { entryId: names.id } : {}), ...(older.length ? { older } : {}) });
      const allowed = !book.words.has(label) && (names === null || names.reversals === 0);
      assert.equal(res.ok, allowed, JSON.stringify(res));
      if (!allowed) return;
      book.marked += 1;
      const said = { id: res.statementId, label };
      book.statements.push(said);
      book.words.set(label, { said, names });
      for (const l of older) if (!book.words.has(l)) book.words.set(l, { said, names });
    } else if (r(2) && book.statements.length > 0) {
      const said = book.statements[r(book.statements.length)];
      const mine = [...book.words].filter(([, word]) => word.said === said).map(([l]) => l);
      assert.equal(w.mark(said.label, { takeBack: said.id }).ok, mine.length > 0);
      mine.forEach((l) => book.words.delete(l));
    } else {
      const [label] = QUARTERS[r(3)];
      assert.equal(w.mark(label, { paid: false }).ok, book.words.delete(label));
    }
  };
  book.check = () => {
    assert.deepEqual(w.marked(...QUARTERS.map(([l]) => l)), QUARTERS.map(([l]) => l).filter((l) => book.words.has(l)));
    const waiting = QUARTERS.filter(([l]) => !book.words.has(l));
    assert.deepEqual(w.waiting(), waiting.map(([l]) => l));
    const [label, start, end] = waiting[0] ?? ['2026-Q4', '2026-10-01', '2026-12-31'];
    const without = book.bookings.filter((b) => stands(b) && b.date >= start && b.date <= end).reduce((sum, b) => sum + b.adds, 0);
    assert.deepEqual(w.face(), [label, w.returned(start, end), without]);
    assert.ok(w.store.db.prepare('SELECT COUNT(*) AS n FROM vat_paid_mark WHERE workspace_id = ?').get(w.workspaceId).n >= book.words.size);
  };
  return book;
}

test(`${BOOKS} random books: what TILL says is what was said and booked`, () => {
  let marked = 0;
  let ended = 0;
  let without = 0;
  for (let seed = SEED; seed < SEED + BOOKS; seed += 1) {
    const r = rng(seed);
    const first = world();
    const pair = [company(r, first), company(r, world({ store: first.store, ids: first.ids, name: 'Zweite Muster AG' }))];
    try {
      for (let i = 0; i < 24; i += 1) {
        pair[r(2)].step();
        if (i % 6 === 5) pair.forEach((b) => b.check());
      }
    } catch (error) {
      error.message = `seed ${seed}: ${error.message}`;
      throw error;
    }
    for (const b of pair) {
      must(b.w.tile());
      marked += b.marked;
      ended += b.ended;
      without += b.w.face()[2] > 0 ? 1 : 0;
    }
  }
  // The books hold what they are about, or passing proves nothing.
  assert.ok(marked > BOOKS && ended > 0 && without > BOOKS / 4, `${marked} words, ${ended} ended by a Storno, ${without} with MWST without a tax code`);
});
