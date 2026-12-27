// A43 §2c, one rule: random books whose answers are changed after the booking, with reversals in a later quarter, orders kept off,
// files read twice and payouts booked in parts. What is right comes from the invented orders alone, what is held from the journal
// lines alone; neither reads `settlement_booking` nor anything the check says.
//
//  R1 (money): when the last words are true, turnover or VAT that is wrong at the end of a quarter has a finding by then.
//  R2 (quiet): a book with right figures carries only names that ask for a word, never one that says it is wrong.
//  R3 (order): the same last answers, given at once or after detours, find the same sales waiting and name every booking that differs.
//
// SYNTHETIC BY CONSTRUCTION: see one-sale-support.mjs. The seed is printed with a failure.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { bookZero, CARD, feed, findings, key, must, netOf, pair, payout, resolveSettlementEvent, reverseEntry, sale, say, set, settlementPairQuestions, share, SHOP, vatOf, world } from './one-sale-support.mjs';
import { bookSettlementSales } from '../../dist/core/settlement/index.js';

const QUARTERS = [['2026-04-01', '2026-06-30'], ['2026-07-01', '2026-09-30'], ['2026-10-01', '2026-12-31']];
const DAYS = ['2026-06-12', '2026-06-28', '2026-07-05', '2026-07-19', '2026-08-05', '2026-09-30', '2026-10-02'];
/** Names that ask what something is. The others say a booking is wrong. */
const ASKS = ['waits', 'unstated', 'booked_unplaced', 'payment_unplaced', 'no_sale', 'no_refund'];

function random(seed) {
  let a = (seed * 2654435761) >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { of: (list) => list[Math.floor(next() * list.length)], chance: (p) => next() < p, int: (n) => Math.floor(next() * n) };
}
/** Credits less debits of the accounts of a kind through a day, from the journal alone. */
const held = (t, numbers, to) =>
  t.store.db
    .prepare(
      `SELECT COALESCE(SUM(l.base_credit_minor - l.base_debit_minor), 0) AS n FROM journal_line l JOIN account a ON a.id = l.account_id JOIN journal_entry e ON e.id = l.entry_id
        WHERE e.workspace_id = ? AND a.number LIKE ? AND e.status = 'posted' AND e.date <= ?`,
    )
    .get(t.workspaceId, numbers, to).n;

let opened = null;
/** `steps`: how many answers, files and reversals come between the first reading and the last word. */
function book(seed, { detours = true } = {}) {
  opened?.store.db.close();
  const r = random(seed);
  const mode = r.of(['transfer_only', 'transfer_only', 'breakdown', 'members_via_clearing']);
  const parts = mode !== 'transfer_only';
  const t = world(mode);
  opened = t;
  const log = [mode];
  if (r.chance(0.3)) { set(t, 'settlement.same_event_again', 'book'); log.push('setting book'); }
  const start = r.of(DAYS.slice(1, 6));
  // The shop is connected on `start`. Before it the card sells alone; after it the card shows its orders, in some books beside sales of its own.
  const orders = Array.from({ length: 1 + r.int(3) }, (_, i) => ({ id: i + 1, number: `${1001 + i}`, amount: r.of([5000, 7350, 12990]), day: r.of(DAYS.filter((d) => d >= start)), paid: r.chance(0.85), back: r.chance(0.2) }));
  const own = Array.from({ length: r.int(3) }, (_, i) => ({ id: `x-${i}`, amount: r.of([2500, 7000]), number: r.chance(0.5) ? `T-${i}` : undefined, day: r.of(DAYS) }));
  const refs = (payoutId) => (parts ? { refs: { payoutId } } : {});
  const close = (list, id) => {
    const sum = list.reduce((n, e) => n + Math.round(Number(e.amount) * 100), 0);
    return parts && sum > 0 ? [...list, share(`t-${id}`, id, sum, '2026-10-03'), { ...payout(id, 0), day: '2026-10-03' }] : list;
  };
  const shop = () => { log.push('shop'); feed(t, SHOP, close(orders.flatMap((o) => [sale(`o-${o.id}`, o.amount, o.number, { day: o.day, ...refs('S') }), ...(o.back ? [sale(`r-${o.id}`, -1000, o.number, { day: o.day, ...refs('S') })] : [])]), 'S')); };
  const card = () => {
    const list = [...orders.filter((o) => o.paid).flatMap((o) => [sale(`c-${o.id}`, o.amount, o.number, { day: o.day, ...refs('P') }), ...(o.back ? [sale(`k-${o.id}`, -1000, o.number, { day: o.day, ...refs('P') })] : [])]), ...own.map((x) => sale(x.id, x.amount, x.number, { day: x.day, ...refs('P') }))];
    log.push('card');
    if (list.length > 0) feed(t, CARD, close(list, 'P'));
  };
  const payouts = () => { if (parts) { bookZero(t, SHOP); bookZero(t, CARD); log.push('payouts'); } };
  const state = (answer, from, more = {}) => log.push(`${answer} ${from ?? ''} ${pair(t, CARD, answer, SHOP, { ...(from === undefined ? {} : { from }), ...more }).ok}`);
  const anyStatement = () => { const a = r.of(['payments', 'payments', 'both', 'own', 'withdraw']); state(a, a === 'own' || a === 'withdraw' || r.chance(0.4) ? undefined : r.of(DAYS), r.chance(0.2) ? { book: false } : {}); };
  // A word on one sale, taken back at once or later: at the end none is left.
  const words = new Set();
  const word = () => { const id = r.of([...orders.filter((o) => o.paid).map((o) => `c-${o.id}`), ...own.map((x) => x.id), 'c-1']); const a = r.of(['own', 'payment_of']); const x = say(t, id, a, a === 'own' ? {} : { of: SHOP }); if (x.ok) words.add(id); log.push(`say ${id} ${a} ${x.ok}`); };
  const waiting = () => { for (const b of must(settlementPairQuestions(t.ctx, {})).toBook) bookSettlementSales(t.ctx, { system: b.system, processor: b.processor, what: b.what, expect: { events: b.events, amountMinor: b.amountMinor }, idempotencyKey: key() }); log.push('book'); };
  const reverse = () => {
    if (parts) return;
    const list = t.store.db.prepare('SELECT s.event_id AS id, s.source_system AS system, s.source_processor AS processor, e.id AS entryId, e.date FROM settlement_event s JOIN journal_entry e ON e.id = s.entry_id WHERE NOT EXISTS (SELECT 1 FROM journal_entry x WHERE x.reverses_entry_id = e.id) ORDER BY s.rowid').all();
    if (list.length === 0) return;
    const e = r.of(list);
    const day = r.of([e.date, '2026-07-20', '2026-10-05'].filter((d) => d >= e.date));
    log.push(`reverse ${e.id} on ${day} ${reverseEntry(t.ctx, { entryId: e.entryId, date: day, reason: 'erfunden', idempotencyKey: key() }).ok}`);
  };
  if (detours) {
    if (r.chance(0.6)) anyStatement();
    for (const f of r.chance(0.5) ? [shop, card] : [card, shop]) if (r.chance(0.85)) f();
    for (let i = r.int(8); i > 0; i -= 1) r.of([anyStatement, anyStatement, anyStatement, word, shop, card, payouts, waiting, reverse])();
  }
  shop();
  card();
  payouts();
  // The last words are true: both where the card sells beside the shop, else payments from the day the shop was connected.
  const mixed = own.some((o) => o.day >= start);
  const answer = mixed ? 'both' : 'payments';
  const from = own.some((o) => o.day < start) ? start : undefined;
  state(answer, from);
  // A word that is false and cannot be taken back, as its sale is booked by it, is a person's.
  let lie = false;
  for (const id of words) {
    const last = t.store.db.prepare('SELECT answer FROM settlement_sale_answer WHERE event_id = ? ORDER BY rowid DESC LIMIT 1').get(id)?.answer;
    if (last === (id.startsWith('x') ? 'own' : 'payment_of')) continue;
    if (last !== 'withdraw' && !say(t, id, 'withdraw').ok) lie = true;
  }
  waiting();
  payouts();
  const sold = [...orders.flatMap((o) => [o, ...(o.back ? [{ amount: -1000, day: o.day }] : [])]), ...own];
  return { t, log, lie, sold, seed };
}

const wrongIn = (w) =>
  QUARTERS.filter(([, to]) => {
    const amounts = w.sold.filter((s) => s.day <= to).map((s) => s.amount);
    return held(w.t, '3%', to) !== netOf(...amounts) || held(w.t, '2200', to) !== amounts.reduce((n, a) => n + vatOf(a), 0);
  });

const SEEDS = 170;

test('[INVARIANT] R1 and R2: random books with changed answers: no wrong quarter without a name, no right book called wrong', () => {
  const met = { wrong: 0, right: 0 };
  for (let seed = 1; seed <= SEEDS; seed += 1) {
    const w = book(seed);
    if (w.lie) continue;
    const seen = QUARTERS.map((q) => findings(w.t, ...q));
    const wrong = wrongIn(w);
    for (const q of wrong) assert.ok(seen.slice(0, QUARTERS.indexOf(q) + 1).some((f) => f.hasFindings), `seed ${seed}: wrong through ${q[1]} and nothing named: ${w.log.join(' | ')} ${JSON.stringify(w.sold)}`);
    if (wrong.length > 0) { met.wrong += 1; continue; }
    met.right += 1;
    // A payment booked while its order was reversed or not there names more than one side; without those a right book is never called wrong.
    if (!w.log.some((l) => /^(reverse|say)/.test(l))) for (const f of seen.flatMap((x) => x.sourcePairs)) assert.ok(ASKS.includes(f.what), `seed ${seed}: right, and named ${f.what}: ${w.log.join(' | ')}`);
  }
  assert.ok(met.wrong > 40 && met.right > 20, JSON.stringify(met));
});

test('[INVARIANT] R3: the same last answers make the same of a sale, whatever was said before', () => {
  const now = ({ t }) => {
    const waits = must(settlementPairQuestions(t.ctx, {})).waiting.flatMap((x) => x.list.map((e) => e.eventId));
    const list = QUARTERS.flatMap((q) => findings(t, ...q).sourcePairs.filter((f) => !['no_sale', 'no_refund', 'unstated'].includes(f.what)).flatMap((f) => f.list.map((e) => e.eventId)));
    const booked = t.store.db.prepare(
      `SELECT b.event_id AS id, b.booked_as AS a FROM settlement_booking b WHERE NOT EXISTS (SELECT 1 FROM journal_entry x WHERE x.reverses_entry_id = b.entry_id)
        AND NOT EXISTS (SELECT 1 FROM settlement_booking c WHERE c.event_id = b.event_id AND c.rowid > b.rowid)`).all();
    return { waits, named: new Set([...waits, ...list]), booked: new Map(booked.map((b) => [b.id, b.a])) };
  };
  let detoured = 0;
  for (let seed = 1; seed <= SEEDS; seed += 1) {
    const w = book(seed);
    if (w.lie || w.log.some((l) => /^(reverse|say)/.test(l))) continue;
    const after = now(w);
    const plain = now(book(seed, { detours: false }));
    detoured += 1;
    for (const [id, as] of plain.booked) {
      if (plain.named.has(id) || after.named.has(id)) continue;
      assert.equal(after.booked.get(id), as, `seed ${seed}: ${id} is ${as} when it is said at once, and silent otherwise: ${w.log.join(' | ')}`);
    }
  }
  assert.ok(detoured > 30, `${detoured}`);
});
