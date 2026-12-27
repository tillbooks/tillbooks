// A42 section 19, equal payouts of one source: RANDOM BOOKS WITH A KEPT TRUTH. The generator knows which bank line
// belongs to which payout; the engine does not. Every book is worked the way a careful person works an inbox (oldest
// line first, the proposed payout booked, a pick answered with the true payout where it is offered), through the real
// booking, and the promises of the paper are the properties:
//
//   1. No line gets, as a definite answer, a payout that is not its own and lies after the line's day and after its own
//      payout's day. Measured on the books too: no sale is ever booked in an entry dated before the sale's day.
//   2. Every sale is booked at most once, and the clearing account holds exactly the sales booked minus the lines booked.
//   3. While lines are booked with the payout they were answered and nothing is imported, an open line never gets
//      another payout than it was answered before (it may turn into a pick).
//   4. A plain book (every line the same days late, all imported, nothing else of this amount) answers every line with
//      its true payout.
//
// SYNTHETIC BY CONSTRUCTION: every day, payer and amount is drawn from a seeded generator; see `equal-payouts-support.mjs`.

import test from 'node:test';
import assert from 'node:assert/strict';

import { must } from './support.mjs';
import { bookOf, addLines, answerOf, bookWith, bookPlain, netOn, AMOUNT } from './equal-payouts-support.mjs';

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let x = Math.imul(a ^ (a >>> 15), 1 | a);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}
const START = Date.parse('2026-10-05T00:00:00.000Z');
const iso = (n) => new Date(START + n * 86_400_000).toISOString().slice(0, 10);

/** One invented book: payouts (day numbers), lines with the payout they truly are (or null), and what arrives late. */
function draw(seed, kind) {
  const r = rng(seed);
  const int = (lo, hi) => lo + Math.floor(r() * (hi - lo + 1));
  const n = int(2, kind === 'plain' ? 8 : 7);
  const payouts = [];
  let day = 0;
  for (let i = 0; i < n; i += 1) {
    day += int(0, 4);
    payouts.push(day);
  }
  const lag = kind === 'plain' ? int(0, 3) : null;
  const lines = [];
  payouts.forEach((p, i) => {
    if (kind === 'wild' && r() < 0.12) return; // a failed payout: no line ever
    const late = lag ?? (kind === 'feed_behind' ? int(-1, 2) : int(0, 5));
    lines.push({ day: p + late, truth: i, name: undefined, later: kind !== 'plain' && r() < 0.15 });
  });
  if (kind === 'wild') {
    // A customer who paid the same amount (another payer), and a foreign line under the provider's own name.
    if (r() < 0.35) lines.push({ day: int(0, day + 3), truth: null, name: 'Ida Muster', later: false });
    if (r() < 0.15) lines.push({ day: int(0, day + 3), truth: null, name: undefined, later: false });
  }
  const last = Math.max(...lines.map((l) => l.day), 0);
  return { payouts, lines, readTo: last + (kind === 'plain' ? 0 : int(0, 6)) };
}

/** Work one book; answers what happened. Throws on a broken promise, naming the book. */
function work(seed, kind) {
  const spec = draw(seed, kind);
  const tag = `${kind} book ${seed}: payouts ${spec.payouts.map(iso).join(', ')}; lines ${spec.lines.map((l) => `${iso(l.day)}${l.truth === null ? '(none)' : `(p${l.truth})`}${l.later ? ' late' : ''}`).join(', ')}; read to ${iso(spec.readTo)}`;
  const now = spec.lines.filter((l) => !l.later);
  const later = spec.lines.filter((l) => l.later);
  if (now.length === 0) return { definite: 0, picks: 0, plain: 0, wrong: 0, foreign: 0 };
  const { t, lines: ids } = bookOf({ payouts: spec.payouts.map(iso), lines: now.map((l) => ({ day: iso(l.day), ...(l.name !== undefined ? { name: l.name } : {}) })), readTo: iso(spec.readTo) });
  now.forEach((l, i) => (l.id = ids[i]));
  const stats = { definite: 0, picks: 0, plain: 0, wrong: 0, foreign: 0 };
  const eventOf = (a) => Number(a.match.row.event_id.replace('po_', ''));

  const batch = (open) => {
    let before = new Map();
    const snapshot = () => {
      before = new Map();
      for (const l of open) {
        const a = answerOf(t, l.id);
        if (a.kind === 'one') before.set(l.id, eventOf(a));
      }
    };
    snapshot();
    open.sort((a, b) => a.day - b.day);
    while (open.length > 0) {
      const line = open.shift();
      const a = answerOf(t, line.id);
      if (a.kind === 'one') {
        const got = eventOf(a);
        // Promise 3: the answer is what it was, or it was a pick before.
        if (before.has(line.id)) assert.equal(got, before.get(line.id), `promise 3, the line of ${iso(line.day)} was answered p${before.get(line.id)} and now p${got}. ${tag}`);
        // Promise 1.
        if (line.truth !== null && got !== line.truth) {
          stats.wrong += 1;
          assert.ok(!(spec.payouts[got] > line.day && spec.payouts[got] > spec.payouts[line.truth]), `promise 1, the line of ${iso(line.day)} (truly p${line.truth}) is answered the later p${got}. ${tag}`);
        }
        must(bookWith(t, line.id, `p${got}`), `book the answer. ${tag}`);
        stats.definite += 1;
        // Promise 3 for the lines still open: the same payout, or a pick.
        for (const l of open) {
          const next = answerOf(t, l.id);
          if (next.kind === 'one' && before.has(l.id)) assert.equal(eventOf(next), before.get(l.id), `promise 3, booking the line of ${iso(line.day)} changed the answer of the line of ${iso(l.day)}. ${tag}`);
          if (next.kind !== 'one') before.delete(l.id);
          else if (!before.has(l.id)) before.set(l.id, eventOf(next));
        }
      } else if (a.kind === 'pick' && line.truth !== null && a.candidates.some((c) => c.row.event_id === `po_${line.truth}`)) {
        must(bookWith(t, line.id, `p${line.truth}`), `book the true payout of a pick. ${tag}`);
        stats.picks += 1;
        snapshot(); // a person's pick changes the book the answers are read from
      } else {
        // No payout, a pick without the true payout, or a line that is none: a person books it as something else.
        bookPlain(t, line.id, line.name === 'Ida Muster' ? '3400' : '1095');
        stats.plain += 1;
        snapshot();
      }
    }
  };
  batch([...now]);
  if (later.length > 0) {
    const lateIds = addLines(t, later.map((l) => ({ day: iso(l.day) })), { readTo: iso(spec.readTo + 1) });
    later.forEach((l, i) => (l.id = lateIds[i]));
    batch([...later]);
  }

  // On the books. No sale twice, none in an entry dated before the sale's day.
  const marks = t.store.db
    .prepare(
      `SELECT o.event_id AS eventId, f.day AS saleDay, e.date AS entryDate, d.bank_txn_id AS line
         FROM settlement_event_override o
         JOIN journal_entry e ON e.id = o.entry_id
         JOIN bank_line_decision d ON d.workspace_id = o.workspace_id AND d.entry_id = o.entry_id AND d.superseded_at IS NULL
         JOIN settlement_feed_event f ON f.workspace_id = o.workspace_id AND f.event_id = o.event_id
        WHERE o.workspace_id = ? AND o.entry_id IS NOT NULL AND f.kind = 'sale'`,
    )
    .all(t.workspaceId);
  assert.equal(new Set(marks.map((m) => m.eventId)).size, marks.length, `a sale booked twice. ${tag}`);
  const truthOf = new Map(spec.lines.map((l) => [l.id, l.truth]));
  for (const m of marks) {
    // The named limit of the paper: a foreign line under the provider's own name cannot be told from a payout. It can
    // take one (as it could before this rule, with one match) and then books that payout's sale on its own, earlier day.
    if (truthOf.get(m.line) === null) {
      stats.foreign += 1;
      continue;
    }
    assert.ok(m.saleDay <= m.entryDate, `the sale ${m.eventId} of ${m.saleDay} is booked on ${m.entryDate}, before its day. ${tag}`);
  }
  // Promise 2: the clearing account holds the sales booked minus the lines that went through it; the VAT of each sale once.
  const through = spec.lines.filter((l) => l.name !== 'Ida Muster').length;
  assert.equal(netOn(t, '1095'), (marks.length - through) * AMOUNT, `the clearing account. ${tag}`);
  assert.equal(0 - netOn(t, '2200'), marks.length * 749, `the output VAT. ${tag}`);
  // A payout is one line's: no payout event in two standing pairs.
  const taken = t.store.db.prepare("SELECT payout_event_id AS p, COUNT(*) AS n FROM settlement_payout_line WHERE answer = 'payout' GROUP BY 1 HAVING n > 1").all();
  assert.deepEqual(taken, [], `a payout taken by two lines. ${tag}`);
  return { ...stats, tag, spec, t };
}

test('[INVARIANT] promise 4: a plain book answers every line with its true payout, oldest first', () => {
  for (let seed = 1; seed <= 30; seed += 1) {
    const done = work(seed, 'plain');
    assert.equal(done.picks + done.plain, 0, `a plain book needs no person. ${done.tag}`);
    assert.equal(done.wrong, 0, `a plain book is paired truly. ${done.tag}`);
    assert.equal(netOn(done.t, '1095'), 0, done.tag);
  }
});

test('[INVARIANT] promises 1 to 3 over wild books: the bank late by different days, failed payouts, lines imported late, a customer of the same amount, a foreign line under the provider\'s name', () => {
  const sum = { definite: 0, picks: 0, plain: 0, wrong: 0, foreign: 0 };
  for (let seed = 101; seed <= 170; seed += 1) {
    const done = work(seed, 'wild');
    for (const k of Object.keys(sum)) sum[k] += done[k];
  }
  const all = sum.definite + sum.picks + sum.plain;
  // Printed, not asserted (the paper): how often the book asks a person.
  console.log(`equal payouts, 70 wild books, ${all} lines: ${sum.definite} answered (${sum.wrong} of them crossed, harmless), ${sum.picks} picked with the true payout, ${sum.plain} booked another way; ${sum.foreign} sales booked by a foreign line under the provider's name (the named limit)`);
  assert.ok(sum.definite > 0 && sum.picks > 0, 'the mix reaches both the rule and the pick');
});

test('[INVARIANT] promises 1 to 3 with the feed a day behind the bank on some payouts', () => {
  for (let seed = 201; seed <= 230; seed += 1) work(seed, 'feed_behind');
});
