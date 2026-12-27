// Random books for a bank line with a reference beside a booked entry of the same amount (A39 §4.3,
// docs/planning/lane-rulings/bank-reference-paper.md). THE PROPERTY: beside an entry, no proposed click ever posts to the
// ledger, however contacts and invoices are entered twice, names misspelled, payments put on wrong documents or texts
// written. And no such line is safe.
// SYNTHETIC DATA ONLY: every name, amount, number and statement is invented.

import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { grantRuleAutobook } from '../../dist/core/banking/autobook.js';
import { setBankStandard } from '../../dist/core/banking/bankStandards.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { buildQrrReference, buildScorReference } from '../../dist/core/payments/reference.js';
import { assertClaimInvariantHolds, world, importLines, must, SAVINGS_IBAN } from './bank-inbox-support.mjs';
import { debits, bookAsProposed, autopilot, runs, at } from './n04-autobook-support.mjs';
import { GROSS, customer, vendor, invoice, bill, pay, hand, run, credit, debit, bank, linesOf, click, NOTHING } from './bank-reference-beside-entry-support.mjs';

afterEach(assertClaimInvariantHolds);

/** A small deterministic generator (mulberry32): a red run names its seed and repeats. */
function randomOf(seed) {
  let a = seed;
  const next = () => {
    a = (a + 0x6d2b79f5) | 0;
    let x = Math.imul(a ^ (a >>> 15), 1 | a);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
  return { chance: (p) => next() < p, pick: (list) => list[Math.floor(next() * list.length)] };
}

/** One party: the contact, the same party entered a second time, and how a bank or a person writes it. */
const PARTIES = [
  { name: 'Müller Holding AG', twin: 'Mueller Holding', written: ['MUELLER HOLDING AG', 'Muller Holding', 'Müller', 'Mueler Holding'] },
  { name: 'Hotel Bergblick Muster AG', twin: 'Bergblick AG', written: ['Hotel Bergblick', 'BERGBLICK', 'Hotel Bergblik Muster'] },
  { name: 'Kellerholding GmbH', twin: 'Keller Holding GmbH', written: ['KELLERHOLDING', 'Keller-Holding'] },
  { name: 'Weiss & Söhne', twin: 'Weiss Soehne AG', written: ['Weiss und Soehne', 'WEISS SOHNE'] },
  { name: 'Garten AG', twin: 'Garten Tannenbach', written: ['Garten', 'GARTEN AG'] },
];
const OTHER = ['Seeblick Lounge GmbH', 'Garage Ahorn', 'Papeterie Neuwiese'];
const DAYS = ['2026-07-14', '2026-07-18', '2026-07-20', '2026-07-24'];

/** One book of `size` scenarios, each over its own amount: its lines, and which stand beside an entry. */
function randomBook(seed, size) {
  const r = randomOf(seed);
  const t = world();
  const [customers, vendors] = [customer, vendor].map((make) => PARTIES.map((p) => ({ ...p, id: make(t, p.name), twinId: make(t, p.twin) })));
  const strangers = OTHER.map((n) => [customer(t, n), vendor(t, n)]);
  const entries = [];
  const truth = new Map();
  const runBills = [];
  for (let n = 0; n < size; n += 1) {
    const incoming = r.chance(0.5);
    const net = 10000 * (n + 11);
    const amountMinor = incoming ? (net * 1081) / 1000 : net;
    const p = r.pick(incoming ? customers : vendors);
    const constant = buildQrrReference(`99${PARTIES.findIndex((x) => x.name === p.name)}`);
    const doc = (contactId, key, qr) => (incoming ? invoice(t, contactId, `${key}-${n}`, net) : bill(t, contactId, `${key}-${n}`, { amountMinor, number: `NR-${key}-${n}`, ...(qr ? { qr: constant } : {}) }));
    const booked = r.chance(0.7);
    const date = r.pick(DAYS);
    const way = r.pick(['named', 'other', 'account', 'twin', 'twin-account', 'hand', 'right-reference', ...(incoming ? [] : ['misplaced', 'captured-twice'])]);
    // A run needs a bill still open, and a plain IBAN takes no QR reference.
    const viaRun = !incoming && !(booked && way === 'named') && r.chance(0.3);
    const named = doc(p.id, 'named', !viaRun && r.chance(0.7));
    if (booked && way === 'hand') {
      const text = `Zahlung ${r.pick([p.name, p.twin, ...p.written, '', `${p.written[0]} Garten`])} ${r.pick(['', '', 'Juni'])}`;
      hand(t, `h${n}`, text, r.pick(incoming ? ['1100', '1100', '3400'] : ['2000', '2000', '6000']), { amountMinor, out: !incoming, date });
    } else if (booked) {
      // The slip of the pen: the money is the party's, the payment stands on a stranger's document, and only its own
      // reference says so, in one of the forms people type.
      const [slip, reference] = way === 'right-reference' ? [r.pick(strangers)[incoming ? 0 : 1], r.pick(incoming ? [named.number, named.qrr, buildScorReference(named.number)] : [`NR-named-${n}`, constant, `Rechnung NR-named-${n}`])] : [];
      const payer = slip ?? (way.startsWith('twin') ? p.twinId : p.id);
      const on = way === 'named' ? [named] : way === 'other' || way === 'twin' ? [doc(payer, 'paid', r.chance(0.5))] : slip !== undefined ? [doc(slip, 'slip', false)] : way === 'captured-twice' ? [bill(t, r.pick([p.twinId, r.pick(strangers)[1]]), `copy-${n}`, { amountMinor, number: `NR-named-${n}` })] : way === 'misplaced' ? [doc(r.pick(strangers)[1], 'wrong', false)] : [];
      pay(t, payer, `p${n}`, { amountMinor, out: !incoming, date, on, ...(reference !== undefined ? { reference } : way === 'captured-twice' && r.chance(0.5) ? { reference: `NR-named-${n}` } : {}) });
    }
    const stranger = r.chance(0.5) ? r.pick(strangers)[incoming ? 0 : 1] : null;
    if (stranger !== null) pay(t, stranger, `s${n}`, { amountMinor, out: !incoming, date: r.pick(DAYS), on: r.chance(0.6) ? [doc(stranger, 'strange', false)] : [] });
    const name = r.pick([p.name, p.twin, ...p.written, undefined])?.replace('&', '&amp;');
    if (viaRun) runBills.push(named);
    // The run also pays the stranger, whose own payment is typed already.
    if (viaRun && stranger !== null && r.chance(0.6)) runBills.push(doc(stranger, 'run', false));
    entries.push(
      incoming
        ? credit({ ref: `L${n}`, amountMinor, name, qrr: named.qrr })
        : debit({ ref: `L${n}`, amountMinor, name, ...(viaRun ? { viaRun: named } : { qrr: constant, ...(r.chance(0.4) ? { ustrd: `NR-named-${n}` } : {}) }) }),
    );
    truth.set(`L${n}`, { beside: booked || stranger !== null, say: `seed ${seed}, line ${n}: ${JSON.stringify({ way, name, party: p.name, viaRun })}` });
  }
  const r0 = runBills.length === 0 ? null : run(t, runBills);
  const { lines } = importLines(t, { statementId: 'S', entries: entries.map(({ viaRun, ...e }) => (viaRun === undefined ? e : { ...e, e2e: r0.e2e(viaRun) })) });
  return { t, of: new Map([...truth].map(([ref, x]) => [lines[ref], x])) };
}

test('random books: beside an entry of the same amount no proposed click ever posts to the ledger, and no line is safe', () => {
  const seen = { entry: 0, neither: 0 };
  for (let seed = 1; seed <= 16; seed += 1) {
    const { t, of } = randomBook(seed, 30);
    for (const line of linesOf(t)) {
      const { beside, say } = of.get(line.bankTxnId);
      if (!beside) continue;
      const p = line.proposal;
      const what = `${say} ${JSON.stringify(p)}`;
      if (p.target === null) seen.neither += 1;
      else {
        seen.entry += 1;
        assert.deepEqual(click(t, line), NOTHING, what);
      }
      assert.equal(typeof p.reasonParams.entryId, 'string', `the entry is named: ${what}`);
      // A payment with the very reference of the line is proven, as it always was.
      const proven = p.reasonCode === 'existing_entry_reference';
      assert.equal(p.certainty, proven ? 'sure' : 'check', what);
      if (!proven) assert.equal(line.attention, 'needs', what);
    }
  }
  assert.ok(seen.entry > 80 && seen.neither > 80, `both answers were put to the test: ${JSON.stringify(seen)}`);
});

test('a rule that books by itself never takes a line beside such a payment, however the bank spells the payer', () => {
  const t = world();
  const holding = customer(t, 'Müller Holding AG');
  const payer = { name: 'Mueller Holding AG', iban: SAVINGS_IBAN, cd: 'CRDT' };
  const [first] = debits(t, [1000], payer);
  const standardId = must(setBankStandard(t.ctx, { bankTxnId: first, accountId: t.acc('3400'), taxCode: null, idempotencyKey: 'rule' })).standard.id;
  must(settingsSet(t.ctx, { key: 'rules.autobook_offer_after', value: 3, reason: 'test', idempotencyKey: 'oa' }));
  for (const id of debits(t, [GROSS, GROSS, GROSS], payer)) bookAsProposed(t, id);
  must(grantRuleAutobook(t.ctx, { standardId, idempotencyKey: 'g' }));

  // The hotel's invoice is settled in cash; the holding's own payment of 22.07. is typed by hand.
  const hotelId = customer(t, 'Hotel Bergblick Muster AG');
  const mine = invoice(t, hotelId, 'a');
  pay(t, hotelId, 'cash', { account: '1000', on: [mine] });
  pay(t, holding, 'h', { date: '2026-07-22', on: [invoice(t, holding, 'h')] });
  at(t, '2026-07-23T08:00:00.000Z');
  const before = bank(t);
  const id = importLines(t, {
    statementId: 'late', seqNb: '90', from: '2026-07-22', to: '2026-07-22',
    entries: [{ ref: 'X', amountMinor: GROSS, date: '2026-07-22', ...payer, qrr: mine.qrr }],
  }).lines.X;
  autopilot(t).tick();
  assert.deepEqual([runs(t).find((x) => x.bank_txn_id === id)?.outcome, bank(t)], ['not_booked', before]);
});
