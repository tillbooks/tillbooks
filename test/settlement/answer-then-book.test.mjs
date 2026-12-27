// A43 §2d, FIRST THE ANSWER, THEN THE BOOKING: an answer given with `book: false` writes no entry; `book_settlement_sales`
// books exactly what the person saw. The tests marked [INVARIANT] are money-path assertions for the non-author critic.
//
// SYNTHETIC BY CONSTRUCTION: the shop, the processor, every id, number, day and amount is invented for this file.

import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { answerSettlementSale, bookSettlementSales, answerSettlementRows, importSettlement, settlementPairQuestions, settlementReadings, settlementSaleQuestions, settlementVatFindings, setSettlementTemplate, stateSettlementPair, stateSettlementReading } from '../../dist/core/settlement/index.js';
import { createAccount } from '../../dist/core/accounts/accounts.js';
import { recordPayment } from '../../dist/core/payments/index.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { issueInvoice, assertClaimInvariantHolds } from '../banking/bank-inbox-support.mjs';
import { settlementWorld, secondWorkspace, templateKinds, must, refused, balanceOf } from './support.mjs';

afterEach(assertClaimInvariantHolds);

const SHOP = { system: 'ladenblick', processor: 'kasse' };
const CARD = { system: 'kurswerk', processor: 'zahlfix' };
let n = 0;
const key = () => `atb-${(n += 1)}`;
const cents = (minor) => (minor / 100).toFixed(2);
const vatOf = (a) => a - Math.round(a / 1.081);
const sale = (id, amount, number, day = '2026-07-19', refs) => ({ id, kind: amount < 0 ? 'refund' : 'sale', day, currency: 'CHF', amount: cents(amount), net: cents(amount - vatOf(amount)), vat: { amount: cents(vatOf(amount)), code: 'P', rate: 8.1 }, ...(number === undefined ? {} : { document: { type: 'order', number } }), ...(refs === undefined ? {} : { refs }) });
function world(mode = 'transfer_only') {
  const t = settlementWorld({ payoutBooking: mode });
  must(createAccount(t.ctx, { number: '1096', name: 'Durchlaufkonto Laden', type: 'asset', idempotencyKey: key() }));
  for (const [s, account] of [[SHOP, '1096'], [CARD, '1095']]) must(setSettlementTemplate(t.ctx, { ...s, clearingAccountId: t.acc(account), kinds: templateKinds(t), idempotencyKey: key() }));
  return t;
}
const feed = (t, s, events) => must(importSettlement(t.ctx, { settlement: { schema: 'till-settlement/v1', source: s, currency: 'CHF', events }, idempotencyKey: key() }));
const book = (t, s, what, events, amountMinor, more = {}, ctx = t.ctx) => bookSettlementSales(ctx, { ...s, what, expect: { events, amountMinor }, idempotencyKey: key(), ...more });
const pairs = (t, more = {}, ctx = t.ctx) => must(settlementPairQuestions(ctx, more));
const entries = (t) => t.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry').get().n;
const turnover = (t) => t.store.db.prepare("SELECT COALESCE(SUM(l.base_credit_minor - l.base_debit_minor), 0) AS n FROM journal_line l JOIN account a ON a.id = l.account_id WHERE a.number LIKE '3%'").get().n;
const net = (...a) => a.reduce((s, x) => s + x - vatOf(x), 0);

test('[INVARIANT] two sources: the answer alone books nothing and can be taken back; then exactly what was seen is booked, once', () => {
  const t = world();
  feed(t, SHOP, [sale('o-1', 10000, '1'), sale('o-2', 5000, '2')]);
  feed(t, CARD, [sale('c-1', 10000, '1'), sale('c-2', 5000, '2')]);
  const before = entries(t);
  const said = must(stateSettlementPair(t.ctx, { ...CARD, others: [SHOP], answer: 'payments', book: false, idempotencyKey: key() }));
  assert.deepEqual([said.booked, said.waiting, entries(t), pairs(t).toBook], [0, 0, before, [{ ...CARD, what: 'sales', events: 2, amountMinor: 15000 }]]);
  // Answered is not booked: the two stand where nothing is on the books yet.
  const { source } = pairs(t, { ...CARD, other: SHOP }).pair.sides;
  assert.deepEqual([source.onBooks.events, source.waiting.events], [0, 2]);
  // Not booked is named before filing.
  assert.equal(settlementVatFindings(t.ctx, '2026-07-01', '2026-09-30').missingCount, 2);
  must(stateSettlementPair(t.ctx, { ...CARD, others: [SHOP], answer: 'withdraw', idempotencyKey: key() }));
  assert.deepEqual([pairs(t).toBook, pairs(t).waiting[0].count], [[], 2]);

  must(stateSettlementPair(t.ctx, { ...CARD, others: [SHOP], answer: 'payments', book: false, idempotencyKey: key() }));
  const other = refused(book(t, CARD, 'sales', 2, 14999), 'sales_changed');
  assert.deepEqual([other.now, entries(t)], [{ events: 2, amountMinor: 15000 }, before]);
  const same = { idempotencyKey: 'click' };
  const done = must(book(t, CARD, 'sales', 2, 15000, same));
  assert.deepEqual(must(book(t, CARD, 'sales', 2, 15000, same)), done);
  assert.deepEqual([done.booked, done.refused, entries(t), pairs(t).toBook], [2, [], before + 2, []]);
  assert.deepEqual([turnover(t), balanceOf(t.store, t.workspaceId, '1096'), balanceOf(t.store, t.workspaceId, '1095')], [net(10000, 5000), 0, 15000]);
  refused(book(t, CARD, 'sales', 2, 15000), 'sales_changed');
});

test('[INVARIANT] a payment freed by the order that came later is booked by the same act', () => {
  const t = world();
  feed(t, SHOP, [sale('o-1', 10000, '1')]);
  must(stateSettlementPair(t.ctx, { ...CARD, others: [SHOP], answer: 'both', idempotencyKey: key() }));
  feed(t, CARD, [sale('c-2', 5000, '2')]);
  assert.deepEqual([pairs(t).waiting[0].count, pairs(t).toBook], [1, []]);
  feed(t, SHOP, [sale('o-2', 5000, '2')]);
  assert.deepEqual([pairs(t).waiting, pairs(t).toBook], [[], [{ ...CARD, what: 'sales', events: 1, amountMinor: 5000 }]]);
  must(book(t, CARD, 'sales', 1, 5000));
  assert.deepEqual([turnover(t), balanceOf(t.store, t.workspaceId, '1095')], [net(10000, 5000), 5000]);
});

for (const mode of ['transfer_only', 'breakdown'])
  test(`[INVARIANT] an invoice (${mode}): "pays" without booking leaves it open; the booking pays it; paid otherwise meanwhile, the sale waits again`, () => {
    for (const meanwhile of [false, true]) {
      const t = world(mode);
      const inv = issueInvoice(t.ctx, { contactId: t.customerId, netMinor: 92507, key: key() });
      feed(t, CARD, [sale('c-1', 100000, inv.number)]);
      const before = entries(t);
      must(answerSettlementSale(t.ctx, { ...CARD, eventIds: ['c-1'], answer: 'pays_invoice', book: false, idempotencyKey: key() }));
      assert.deepEqual([entries(t), balanceOf(t.store, t.workspaceId, '1100'), pairs(t).toBook], [before, 100000, [{ ...CARD, what: 'invoices', events: 1, amountMinor: 100000 }]]);
      // Answered: it is asked no more, and stands apart until it is booked.
      const [asked] = must(settlementSaleQuestions(t.ctx, CARD)).sources;
      assert.deepEqual([asked.waiting, asked.list, asked.answered.map((e) => [e.eventId, e.documents.map((d) => d.number)])], [0, [], [['c-1', [inv.number]]]]);
      if (meanwhile) {
        must(recordPayment(t.ctx, { direction: 'incoming', date: '2026-07-20', amountMinor: 100000, currency: 'CHF', bankAccountId: t.acc('1020'), allocations: [{ documentId: inv.id, amountMinor: 100000 }], intent: 'post_payment', idempotencyKey: key() }));
        refused(book(t, CARD, 'invoices', 1, 100000), 'sales_changed');
        assert.equal(must(settlementSaleQuestions(t.ctx, CARD)).sources[0].waiting, 1);
        continue;
      }
      const done = must(book(t, CARD, 'invoices', 1, 100000, { eventIds: ['c-1'] }));
      assert.deepEqual(must(settlementSaleQuestions(t.ctx, CARD)).sources[0].answered, []);
      assert.deepEqual([done.booked, balanceOf(t.store, t.workspaceId, '1100'), balanceOf(t.store, t.workspaceId, '1095'), turnover(t)], [1, 0, 100000, 92507]);
    }
  });

test('[INVARIANT] a second reading: the rows that count wait for the booking and can be given back; taken in once', () => {
  const t = world();
  const table = (id, amount, day) => sale(id, amount, undefined, day, { tableReading: 'k1', tableIdRecipe: 'nummer' });
  feed(t, SHOP, [sale('o-1', 10000, '1', '2026-07-18'), sale('o-2', 5000, '2', '2026-07-19')]);
  feed(t, SHOP, [table('5-2', 5000, '2026-07-19'), table('5-3', 7000, '2026-07-20'), table('5-4', 3000, '2026-07-21')]);
  const view = () => must(settlementReadings(t.ctx, SHOP)).sources[0];
  const [reading] = view().asks;
  const before = entries(t);
  const answer = (more) => stateSettlementReading(t.ctx, { ...SHOP, reading, idempotencyKey: key(), book: false, ...more });
  refused(answer({ answer: 'days', from: '2026-07-19' }), 'reading_days_held');
  must(answer({ answer: 'days', from: '2026-07-20' }));
  assert.deepEqual([entries(t), view().asks, view().toBook], [before, [], { events: 2, amountMinor: 10000 }]);
  must(answer({ answer: 'withdraw' }));
  assert.deepEqual([view().asks, view().toBook.events, view().readings.find((r) => r.reading === reading).waiting.events], [[reading], 0, 3]);
  must(answer({ answer: 'days', from: '2026-07-20' }));
  const done = must(book(t, SHOP, 'rows', 2, 10000));
  assert.deepEqual([done.booked, entries(t), turnover(t), view().toBook.events], [2, before + 2, net(10000, 5000, 7000, 3000), 0]);
  refused(book(t, SHOP, 'rows', 2, 10000), 'sales_changed');
});

test('the pair laid out for the question: both sides, the shared days, and each answer as it would be, nothing written', () => {
  const t = world();
  feed(t, SHOP, [sale('o-1', 10000, '1'), sale('o-2', 5000, '2', '2026-07-20')]);
  feed(t, CARD, [sale('c-0', 2000, undefined, '2026-06-30'), sale('c-1', 10000, '1'), sale('c-2', 4000, '2', '2026-07-20'), sale('c-3', 700, undefined, '2026-08-02')]);
  const rows = () => JSON.stringify(['journal_entry', 'settlement_source_statement', 'audit_log', 'settlement_sale_answer'].map((x) => t.store.db.prepare(`SELECT COUNT(*) AS n FROM ${x}`).get().n));
  const before = rows();
  const ask = (preview) => pairs(t, { ...CARD, other: SHOP, ...(preview === undefined ? {} : { preview }) }).pair;
  const at = ask();
  assert.deepEqual([at.sides.source.waiting, at.sides.other.onBooks.events, at.sameNumber, at.sharedDays], [
    { events: 4, amountMinor: 16700, from: '2026-06-30', to: '2026-08-02' }, 2, { events: 2, amountMinor: 14000 },
    [{ day: '2026-07-19', source: { events: 1, amountMinor: 10000 }, other: { events: 1, amountMinor: 10000 } }, { day: '2026-07-20', source: { events: 1, amountMinor: 4000 }, other: { events: 1, amountMinor: 5000 } }],
  ]);
  const line = (e) => e.months.map((m) => [m.month, m.payments.amountMinor, m.own.amountMinor, m.own.vatMinor, m.waiting.amountMinor]);
  assert.deepEqual(line(at.effect), [['2026-06', 0, 0, 0, 2000], ['2026-07', 0, 0, 0, 14000], ['2026-08', 0, 0, 0, 700]]);
  const pays = ask({ ...CARD, others: [SHOP], answer: 'payments', from: '2026-07-01' });
  assert.deepEqual(line(pays.effect), [['2026-06', 0, 2000, vatOf(2000), 0], ['2026-07', 14000, 0, 0, 0], ['2026-08', 700, 0, 0, 0]]);
  assert.deepEqual(pays.effect.noSale, [{ month: '2026-08', payments: { events: 1, amountMinor: 700 } }]);
  const both = ask({ ...CARD, others: [SHOP], answer: 'both', from: '2026-07-01' });
  assert.deepEqual(line(both.effect)[2], ['2026-08', 0, 0, 0, 700]);
  // The other way round: the shop's booked sales would be payments of the card provider's.
  const turned = ask({ ...SHOP, others: [CARD], answer: 'payments', from: '2026-07-01' });
  assert.deepEqual(turned.effect.bookedOtherwise.map((s) => [s.system, s.what, s.periods.map((p) => [p.events, p.amountMinor, p.vatMinor])]), [['ladenblick', 'booked_beside', [[2, 15000, vatOf(10000) + vatOf(5000)]]]]);
  const wrong = ask({ ...CARD, others: [SHOP], answer: 'payments', from: '2026-13-40' });
  assert.deepEqual([wrong.effect, wrong.preview.error, wrong.preview.field], [null, 'invalid_input', 'from']);
  assert.equal(rows(), before);
  refused(settlementPairQuestions(secondWorkspace(t).ctx, { ...CARD, other: SHOP }), 'settlement_template_missing');
});

test('[INVARIANT] a row outside its days, taken in by hand without booking: it can be put back, survives a second reading of the file, and is booked once', () => {
  const t = world();
  const table = (id, amount, day) => sale(id, amount, undefined, day, { tableReading: 'k1', tableIdRecipe: 'nummer' });
  const file = [table('5-2', 5100, '2026-07-19'), table('5-3', 7000, '2026-07-20')];
  feed(t, SHOP, [sale('o-1', 10000, '1', '2026-07-18'), sale('o-2', 5000, '2', '2026-07-19')]);
  feed(t, SHOP, file);
  const view = () => must(settlementReadings(t.ctx, SHOP)).sources[0];
  const [reading] = view().asks;
  const row = (answer, more = {}) => answerSettlementRows(t.ctx, { ...SHOP, reading, answer, ids: ['5-2'], book: false, idempotencyKey: key(), ...more });
  refused(row('take_in'), 'reading_unanswered');
  must(stateSettlementReading(t.ctx, { ...SHOP, reading, answer: 'days', from: '2026-07-20', idempotencyKey: key() }));
  const before = entries(t);
  must(row('take_in'));
  assert.deepEqual([entries(t), view().toBook, view().asks], [before, { events: 1, amountMinor: 5100 }, []]);
  assert.deepEqual(view().readings.find((r) => r.reading === reading).counted, [{ month: '2026-07', events: 2, amountMinor: 12100, toBook: { events: 1, amountMinor: 5100 } }]);
  feed(t, SHOP, file);
  assert.deepEqual([entries(t), view().toBook.events], [before, 1]);
  must(row('seen'));
  assert.deepEqual([entries(t), view().toBook.events], [before, 0]);
  must(row('take_in'));
  const done = must(book(t, SHOP, 'rows', 1, 5100));
  assert.deepEqual([done.booked, entries(t), turnover(t)], [1, before + 1, net(10000, 5000, 7000, 5100)]);
  feed(t, SHOP, file);
  assert.deepEqual([entries(t), view().toBook.events], [before + 1, 0]);
});

test('a sale that waits because of the invoice it names is not shown as on the books, nor as waiting for this answer', () => {
  const t = world();
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, netMinor: 92507, key: key() });
  feed(t, SHOP, [sale('o-1', 10000, '1000')]);
  feed(t, CARD, [sale('c-1', 10000, '1000'), sale('c-inv', 100000, inv.number)]);
  const { sides } = pairs(t, { ...CARD, other: SHOP }).pair;
  assert.deepEqual([sides.source.onBooks.events, sides.source.waiting.events, sides.other.onBooks.events], [0, 1, 1]);
  assert.equal(must(settlementSaleQuestions(t.ctx, CARD)).sources[0].clearing, '1095');
});

test('the payment of an invoice is apart from what a pair shows: each is booked by its own act', () => {
  const t = world();
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, netMinor: 92507, key: key() });
  feed(t, SHOP, [sale('o-1', 10000, '1000')]);
  feed(t, CARD, [sale('c-1', 10000, '1000'), sale('c-inv', 100000, inv.number)]);
  must(answerSettlementSale(t.ctx, { ...CARD, eventIds: ['c-inv'], answer: 'pays_invoice', book: false, idempotencyKey: key() }));
  must(stateSettlementPair(t.ctx, { ...CARD, answer: 'payments', others: [SHOP], book: false, idempotencyKey: key() }));
  const before = entries(t);
  assert.deepEqual(pairs(t).toBook, [{ ...CARD, what: 'sales', events: 1, amountMinor: 10000 }, { ...CARD, what: 'invoices', events: 1, amountMinor: 100000 }]);
  refused(book(t, CARD, 'sales', 2, 110000), 'sales_changed');
  refused(book(t, CARD, 'sales', 1, 100000, { eventIds: ['c-inv'] }), 'sales_changed');
  assert.equal(must(book(t, CARD, 'sales', 1, 10000)).booked, 1);
  assert.deepEqual([entries(t), balanceOf(t.store, t.workspaceId, '1100')], [before + 1, 100000], 'the invoice is still open');
  assert.equal(must(book(t, CARD, 'invoices', 1, 100000)).booked, 1);
  assert.deepEqual([balanceOf(t.store, t.workspaceId, '1100'), pairs(t).toBook, turnover(t)], [0, [], net(10000) + 92507]);
});
