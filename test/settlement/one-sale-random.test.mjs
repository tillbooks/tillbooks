// A43 §2c, one sale is booked once: random books against a slow reader. The reader knows from the world it made which card payment
// is which order, and takes the turnover of a period from the journal lines alone. It never reads `settlement_booking`, the marks,
// or anything `src/core/settlement` says, so it shares no hole with the check it judges.
//
//  R1 (money): turnover the books hold above the orders and the card's own sales is named by a finding about a double, in a
//     period up to the one where it is too much. Two things are a person's or the calendar's: a double somebody called a sale of
//     its own (single answer, or the pair), and a payment dated in an earlier quarter than its order, named once that quarter comes.
//  R2 (quiet): books whose turnover is right in every period, with all pairs said and nothing waiting, carry no pair finding.
//
// SYNTHETIC BY CONSTRUCTION: see one-sale-support.mjs. The seed is printed with a failure.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { bookZero, CARD, doc, feed, findings, importSettlement, key, kindsOf, netOf, netThrough, pair, payout, reverseEntry, sale, say, set, setSettlementTemplate, share, SHOP, template, world } from './one-sale-support.mjs';
import { createAccount } from '../../dist/core/accounts/accounts.js';

const PERIODS = [['2026-04-01', '2026-06-30'], ['2026-07-01', '2026-09-30'], ['2026-10-01', '2026-12-31']];
const DAYS = ['2026-06-29', '2026-06-30', '2026-07-01', '2026-07-19', '2026-09-30', '2026-10-01'];
const PAIR_KINDS = ['booked_beside', 'booked_unplaced', 'own_as_payment', 'unstated'];

function random(seed) {
  let s = seed >>> 0;
  const next = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32);
  return { of: (list) => list[Math.floor(next() * list.length)], chance: (p) => next() < p, int: (n) => Math.floor(next() * n) };
}

const turnoverIn = (t, [from, to]) => {
  const before = new Date(`${from}T00:00:00Z`);
  before.setUTCDate(before.getUTCDate() - 1);
  return netThrough(t, to) - netThrough(t, before.toISOString().slice(0, 10));
};
/** Entries of the card that stand and could be reversed or brought back, taken from the journal alone. */
const entriesOf = (t) => t.store.db.prepare("SELECT id, date FROM journal_entry e WHERE status = 'posted' AND NOT EXISTS (SELECT 1 FROM journal_entry r WHERE r.reverses_entry_id = e.id) ORDER BY rowid").all();

let opened = null;
/** Hundreds of books in one run: the one before is closed. */
function book(seed) {
  opened?.store.db.close();
  const w = build(seed);
  opened = w.t;
  return w;
}

function build(seed) {
  const r = random(seed);
  const payouts = r.chance(0.35);
  const t = world(payouts ? 'breakdown' : 'transfer_only');
  const log = [];
  const act = (name, f) => { const out = f(); log.push(`${name}: ${out?.ok === false ? out.error : 'ok'}`); };
  if (r.chance(0.7)) set(t, 'settlement.same_event_again', 'book');
  const refundsOnly = r.chance(0.15);
  // The world: orders of the shop, the card's payments of them, and sales the card alone knows.
  const money = [];
  const count = 1 + r.int(3);
  for (let i = 0; i < count; i += 1) {
    const amount = (refundsOnly ? -1 : 1) * r.of([10000, 10000, 5000, 7350]);
    const day = r.of(DAYS);
    const paid = r.chance(0.75) ? r.of([day, r.of(DAYS)]) : null;
    money.push({ id: i + 1, amount, day, paid, number: `10${i + 1}` });
  }
  const own = r.chance(0.4) ? [{ id: 'x', amount: refundsOnly ? -2500 : 2500, day: r.of(DAYS) }] : [];
  const say1 = r.of(['none', 'payments', 'both', 'own']);
  const state = (what) =>
    what === 'none' ? { ok: true } : pair(t, CARD, what, SHOP);
  const early = r.chance(0.4);
  if (early) act(`pair ${say1}`, () => state(say1));
  const refs = (id) => (payouts ? { refs: { payoutId: id } } : {});
  const shop = money.map((m) => sale(`o-${m.id}`, m.amount, m.number, { day: m.day, ...refs('S0') }));
  const card = [...money.filter((m) => m.paid !== null).map((m) => sale(`c-${m.id}`, m.amount, m.number, { day: m.paid, ...refs('P0') })), ...own.map((m) => sale('c-x', m.amount, undefined, { day: m.day, ...refs('P0') }))];
  const close = (events, id) => {
    const sum = events.reduce((n, e) => n + Math.round(Number(e.amount) * 100), 0);
    return payouts && events.length > 0 && sum > 0 ? [...events, share(`t-${id}`, id, sum, '2026-10-02'), { ...payout(id, 0), day: '2026-10-02' }] : events;
  };
  const sides = [() => feed(t, SHOP, close(shop, 'S0')), () => card.length > 0 && feed(t, CARD, close(card, 'P0'))];
  for (const f of r.chance(0.5) ? sides : sides.reverse()) f();
  if (payouts) { bookZero(t, SHOP); bookZero(t, CARD); }
  const steps = r.int(6);
  const saidOwn = new Set();
  let last = early ? say1 : 'none';
  for (let i = 0; i < steps; i += 1) {
    const what = r.of(['pair', 'say', 'reverse', 'reverse', 'clearing', 'skip', 'again', 'payout']);
    if (what === 'pair') { const w = r.of(['payments', 'both', 'own']); act(`pair ${w}`, () => { const out = state(w); if (out.ok) last = w; return out; }); }
    if (what === 'say' && card.length > 0) { const id = r.of(card).id; const a = r.of(['payment_of', 'own', 'withdraw']); act(`say ${id} ${a}`, () => { const out = say(t, id, a, a === 'payment_of' ? { of: SHOP } : {}); if (out.ok) saidOwn[a === 'own' ? 'add' : 'delete'](id); return out; }); }
    if (what === 'reverse') {
      const list = entriesOf(t);
      if (list.length === 0) continue;
      const e = r.of(list);
      const day = r.of([e.date, '2026-10-05', '2026-12-31'].filter((d) => d >= e.date));
      act(`reverse ${e.id} on ${day}`, () => reverseEntry(t.ctx, { entryId: e.id, date: day, reason: 'erfunden', idempotencyKey: key() }));
    }
    if (what === 'clearing' && t.store.db.prepare("SELECT 1 FROM account WHERE number = '1098'").get() === undefined) {
      createAccount(t.ctx, { number: '1098', name: 'Durchlaufkonto neu', type: 'asset', idempotencyKey: key() });
      act('clearing', () => setSettlementTemplate(t.ctx, { ...SHOP, clearingAccountId: t.acc('1098'), kinds: kindsOf(t), idempotencyKey: key() }));
    }
    if (what === 'skip') act('skip', () => { template(t, SHOP, { more: { sale: { action: 'skip' } } }); return { ok: true }; });
    if (what === 'again') act('again', () => importSettlement(t.ctx, { settlement: doc(CARD, card.length > 0 ? card : shop), idempotencyKey: key() }));
    if (what === 'payout' && payouts) act('payout', () => { bookZero(t, SHOP); bookZero(t, CARD); return { ok: true }; });
  }
  return { t, money, own, log, last, saidOwn };
}

/** Which of the orders a payment is a double of is known here: the most each period's turnover can rightly be. */
const rightIn = (w, [from, to]) => [...w.money, ...w.own].filter((m) => m.day >= from && m.day <= to).reduce((n, m) => n + netOf(m.amount), 0);

const SEEDS = 140;

const namesDouble = (t, p) => { const f = findings(t, ...p); return f.sourcePairs.some((x) => PAIR_KINDS.includes(x.what)) || f.bookedTwice.length > 0 || f.earlier.some((x) => x.reason === 'booked_twice'); };

test('[INVARIANT] R1: random books: turnover above what was sold is always named', () => {
  let doubles = 0;
  for (let seed = 1; seed <= SEEDS; seed += 1) {
    const w = book(seed);
    if (w.last === 'own' || w.money.some((m) => w.saidOwn.has(`c-${m.id}`))) continue;
    const sold = PERIODS.map((p) => rightIn(w, p));
    const held = PERIODS.map((p) => turnoverIn(w.t, p));
    const sign = w.money[0].amount < 0 ? -1 : 1;
    // Summed over the periods so far, as a payment can fall into a later one than its order.
    let over = 0;
    PERIODS.forEach((p, i) => {
      over += (held[i] - sold[i]) * sign;
      if (over <= 0 || w.money.some((m) => m.paid !== null && m.paid <= p[1] && m.day > p[1])) return;
      doubles += 1;
      assert.ok(PERIODS.slice(0, i + 1).some((q) => namesDouble(w.t, q)), `seed ${seed}, through ${p[1]}: ${over} too much and nothing named; sold ${sold}, held ${held}; ${JSON.stringify(w.money)} ${w.log.join(' | ')}`);
    });
  }
  assert.ok(doubles > 40, `the worlds must hold doubles, else this proves nothing: ${doubles}`);
});

test('[INVARIANT] R2: random books that are right, with the pair said, carry no finding of a double', () => {
  let right = 0;
  // Most books hold something open or wrong on purpose: go on until enough right ones were met.
  for (let seed = 1; right < 20 && seed <= SEEDS * 5; seed += 1) {
    const w = book(seed);
    if (!['payments', 'both'].includes(w.last) || w.own.length > 0) continue;
    if (w.log.some((l) => /^(reverse|say|skip)/.test(l) && l.endsWith('ok'))) continue;
    // An order not on the books yet is a finding of its own, and its payment may well be named beside it.
    if (PERIODS.some((p) => findings(w.t, ...p).missing.length > 0)) continue;
    if (PERIODS.some((p) => turnoverIn(w.t, p) !== rightIn(w, p))) continue;
    right += 1;
    for (const p of PERIODS) assert.deepEqual(findings(w.t, ...p).sourcePairs.filter((f) => PAIR_KINDS.includes(f.what)), [], `seed ${seed}: ${w.log.join(' | ')} ${JSON.stringify(w.money)}`);
  }
  assert.ok(right > 15, `right books: ${right}`);
});
