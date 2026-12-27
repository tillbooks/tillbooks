// A43 §2d, WHAT A LOCKED MONTH REFUSES IS NEVER LOST: every act that books sales answers ok and names what the books refused;
// the line stays shown with number and sum (`toBook`), in the read and in the answer of the word said again; its own key gives
// the stored answer back; `book_settlement_sales` books it once. A word books what it frees when it is said, never again; the
// import and the answer on one sale name that very sale, so the file or the answer again books it. All tests are money-path assertions for the non-author critic ([INVARIANT]).
//
// SYNTHETIC BY CONSTRUCTION: the shop, the processor, every id, number, day and amount is invented for this file.

import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { answerSettlementRows, answerSettlementSale, bookSettlementSales, importSettlement, resolveSettlementEvent, setSettlementTemplate, settlementPairQuestions, settlementSaleQuestions, settlementVatFindings, stateSettlementNumbers, stateSettlementPair, stateSettlementReading } from '../../dist/core/settlement/index.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { createAccount } from '../../dist/core/accounts/accounts.js';
import { lockPeriod, unlockPeriod } from '../../dist/core/ledger/periods.js';
import { issueInvoice, assertClaimInvariantHolds } from '../banking/bank-inbox-support.mjs';
import { settlementWorld, secondWorkspace, templateKinds, must, refused, balanceOf } from './support.mjs';

afterEach(assertClaimInvariantHolds);

const SHOP = { system: 'ladenblick', processor: 'kasse' };
const CARD = { system: 'kurswerk', processor: 'zahlfix' };
const READING = 'table:0123456789abcdef';
const MONTH = '2026-07';
let n = 0;
const key = () => `rtb-${(n += 1)}`;
const cents = (minor) => (minor / 100).toFixed(2);
const vatOf = (a) => a - Math.round(a / 1.081);
const net = (...a) => a.reduce((s, x) => s + x - vatOf(x), 0);
const sale = (id, amount, number, refs) => ({ id, kind: amount < 0 ? 'refund' : 'sale', day: '2026-07-10', currency: 'CHF', amount: cents(amount), net: cents(amount - vatOf(amount)), vat: { amount: cents(vatOf(amount)), code: 'P', rate: 8.1 }, ...(number === undefined ? {} : { document: { type: 'order', number } }), ...(refs === undefined ? {} : { refs }) });
const fee = (id, amount, refs) => ({ id, kind: 'processing_fee', day: '2026-07-10', currency: 'CHF', amount: cents(amount), net: cents(amount), vat: null, ...(refs === undefined ? {} : { refs }) });
const TABLE = { tableReading: READING.slice(6), tableIdRecipe: 'nummer' };

function world() {
  const t = settlementWorld({ payoutBooking: 'transfer_only', realPeriods: true });
  must(createAccount(t.ctx, { number: '1096', name: 'Durchlaufkonto Laden', type: 'asset', idempotencyKey: key() }));
  for (const [s, account] of [[SHOP, '1096'], [CARD, '1095']]) must(setSettlementTemplate(t.ctx, { ...s, clearingAccountId: t.acc(account), kinds: templateKinds(t), idempotencyKey: key() }));
  return t;
}
const feed = (t, s, events, idempotencyKey = key()) => importSettlement(t.ctx, { settlement: { schema: 'till-settlement/v1', source: s, currency: 'CHF', events }, idempotencyKey });
const lock = (t) => must(lockPeriod(t.ctx, { period: MONTH, kind: 'soft', reason: 'zu', idempotencyKey: key() }));
const open = (t) => must(unlockPeriod(t.ctx, { period: MONTH, idempotencyKey: key() }));
const turnover = (t) => t.store.db.prepare("SELECT COALESCE(SUM(l.base_credit_minor - l.base_debit_minor), 0) AS n FROM journal_line l JOIN account a ON a.id = l.account_id WHERE a.number LIKE '3%'").get().n;
const entries = (t) => t.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry').get().n;
/** Entries, both clearing accounts, turnover: what the books say. */
const books = (t) => [entries(t), balanceOf(t.store, t.workspaceId, '1096'), balanceOf(t.store, t.workspaceId, '1095'), turnover(t)];
const toBook = (t) => must(settlementPairQuestions(t.ctx, {})).toBook;
const openOf = (t, number) => { const d = t.store.db.prepare("SELECT SUM(l.base_debit_minor) AS n FROM journal_line l JOIN account a ON a.id = l.account_id JOIN journal_entry e ON e.id = l.entry_id WHERE a.number = '1100'").get(); assert.ok(d.n > 0, number); return d.n; };
const missing = (t) => settlementVatFindings(t.ctx, '2026-07-01', '2026-09-30').missingCount;
/** What a step on this source shows: sales, and fees where there are some. */
const shownAt = (at, [events, amountMinor], fees) => [{ ...at, what: 'sales', events, amountMinor }, ...(fees === undefined ? [] : [{ ...at, what: 'fees', events: 1, amountMinor: fees }])];
const step = (t, s, events, amountMinor, more = {}) => bookSettlementSales(t.ctx, { ...s, what: 'sales', expect: { events, amountMinor }, idempotencyKey: key(), ...more });
/** What the step says is there now, when it is not what the caller saw. */
const gone = (r) => { refused(r, 'sales_changed'); return r.now; };

/**
 * One case per act: `set` prepares the open month, `act` is the call, `waits` what is shown after the refusal, `booked`
 * what the books say in the end. `again`: the call names the very sale, so it books it when it is made again.
 * @type {Record<string, { again?: true, set: (t: any) => void, act: (t: any, key: string) => any, at: any, waits: [number, number], fees?: number, booked: (before: number[]) => number[] }>}
 */
const ACTS = {
  import_settlement: {
    again: true,
    set: () => {},
    act: (t, k) => feed(t, SHOP, [sale('o-1', 10000)], k),
    at: SHOP, waits: [1, 10000], booked: ([e, shop, card, sales]) => [e + 1, shop + 10000, card, sales + net(10000)],
  },
  answer_settlement_sale: {
    again: true,
    set: (t) => { const inv = issueInvoice(t.ctx, { contactId: t.customerId, netMinor: 20000, key: key() }); must(feed(t, SHOP, [sale('o-1', 10000, inv.number)])); },
    act: (t, k) => answerSettlementSale(t.ctx, { ...SHOP, eventIds: ['o-1'], answer: 'own', idempotencyKey: k }),
    at: SHOP, waits: [1, 10000], booked: ([e, shop, card, sales]) => [e + 1, shop + 10000, card, sales + net(10000)],
  },
  state_settlement_numbers: {
    set: (t) => { const inv = issueInvoice(t.ctx, { contactId: t.customerId, netMinor: 20000, key: key() }); must(feed(t, SHOP, [sale('o-1', 10000, inv.number)])); },
    act: (t, k) => stateSettlementNumbers(t.ctx, { ...SHOP, answer: 'own_numbers', idempotencyKey: k }),
    at: SHOP, waits: [1, 10000], booked: ([e, shop, card, sales]) => [e + 1, shop + 10000, card, sales + net(10000)],
  },
  state_settlement_pair: {
    set: (t) => { must(feed(t, SHOP, [sale('o-1', 10000, '1')])); must(feed(t, CARD, [sale('c-1', 10000, '1')])); },
    act: (t, k) => stateSettlementPair(t.ctx, { ...CARD, others: [SHOP], answer: 'payments', idempotencyKey: k }),
    at: CARD, waits: [1, 10000], booked: ([e, shop, card, sales]) => [e + 1, shop - 10000, card + 10000, sales],
  },
  'state_settlement_pair (own)': {
    set: (t) => { must(feed(t, SHOP, [sale('o-1', 10000, '1')])); must(feed(t, CARD, [sale('c-1', 7000, '2')])); },
    act: (t, k) => stateSettlementPair(t.ctx, { ...SHOP, others: [CARD], answer: 'own', idempotencyKey: k }),
    at: CARD, waits: [1, 7000], booked: ([e, shop, card, sales]) => [e + 1, shop, card + 7000, sales + net(7000)],
  },
  state_settlement_reading: {
    set: (t) => { must(feed(t, SHOP, [sale('o-1', 10000)])); must(feed(t, SHOP, [sale('t-1', 7000, undefined, TABLE), fee('t-1:fee', -200, TABLE)])); },
    act: (t, k) => stateSettlementReading(t.ctx, { ...SHOP, reading: READING, answer: 'beside', idempotencyKey: k }),
    at: SHOP, waits: [1, 7000], fees: -200, booked: ([e, shop, card, sales]) => [e + 2, shop + 6800, card, sales + net(7000)],
  },
  answer_settlement_rows: {
    set: (t) => {
      must(feed(t, SHOP, [sale('o-1', 10000)]));
      must(feed(t, SHOP, [sale('t-1', 7000, undefined, TABLE), fee('t-1:fee', -200, TABLE)]));
      must(stateSettlementReading(t.ctx, { ...SHOP, reading: READING, answer: 'never', idempotencyKey: key() }));
    },
    act: (t, k) => answerSettlementRows(t.ctx, { ...SHOP, reading: READING, answer: 'take_in', ids: ['t-1'], idempotencyKey: k }),
    at: SHOP, waits: [1, 7000], fees: -200, booked: ([e, shop, card, sales]) => [e + 2, shop + 6800, card, sales + net(7000)],
  },
  book_settlement_sales: {
    set: (t) => {
      must(feed(t, SHOP, [sale('o-1', 10000, '1')]));
      must(feed(t, CARD, [sale('c-1', 10000, '1')]));
      must(stateSettlementPair(t.ctx, { ...CARD, others: [SHOP], answer: 'payments', book: false, idempotencyKey: key() }));
    },
    act: (t, k) => step(t, CARD, 1, 10000, { idempotencyKey: k }),
    at: CARD, waits: [1, 10000], booked: ([e, shop, card, sales]) => [e + 1, shop - 10000, card + 10000, sales],
  },
};

for (const [name, c] of Object.entries(ACTS)) {
  test(`[INVARIANT] ${name} into a locked month: refused by name, shown as not booked, booked once by its step`, () => {
    for (const way of c.again ? ['again', 'step'] : ['step']) {
      const t = world();
      c.set(t);
      lock(t);
      const before = books(t);
      const first = must(c.act(t, 'first'));
      assert.ok(JSON.stringify(first).includes('period_locked'), JSON.stringify(first));
      assert.equal(first.booked, 0);
      const shown = shownAt(c.at, c.waits, c.fees);
      assert.deepEqual([books(t), toBook(t), missing(t) > 0], [before, shown, true]);

      // While the month stays locked, the call that names the sale is refused again. A word books nothing and says what stands open.
      const word = () => {
        const answer = must(c.act(t, key()));
        assert.deepEqual([answer.booked, answer.refused, answer.toBook, books(t), toBook(t)], [0, [], shown, before, shown], name);
      };
      const isWord = c.again !== true && name !== 'book_settlement_sales';
      if (isWord) {
        assert.deepEqual(first.toBook, shown);
        word();
      } else assert.ok(JSON.stringify(must(c.act(t, key()))).includes('period_locked'));
      assert.deepEqual([books(t), toBook(t)], [before, shown]);

      open(t);
      // Its own key: the answer of then, and nothing booked.
      assert.deepEqual(must(c.act(t, 'first')), first);
      assert.deepEqual([books(t), toBook(t)], [before, shown]);

      if (isWord) word();
      const done = way === 'again' ? must(c.act(t, key())) : must(step(t, c.at, ...c.waits));
      // The import counts its refusals, the others name them.
      assert.deepEqual([done.booked, Array.isArray(done.refused) ? done.refused.length : done.refused], [1, 0], JSON.stringify(done));
      if (c.fees !== undefined) assert.equal(must(step(t, c.at, 1, c.fees, { what: 'fees' })).booked, 1);
      assert.deepEqual([books(t), toBook(t), missing(t)], [c.booked(before), [], 0], `${name}, ${way}`);
      // Once more books nothing.
      const after = books(t);
      c.act(t, key());
      refused(step(t, c.at, ...c.waits), 'sales_changed');
      assert.deepEqual(books(t), after);
    }
  });
}

test('[INVARIANT] a fee the locked month refused is a line of its own, booked by its own step and never along with sales', () => {
  const t = world();
  lock(t);
  must(feed(t, SHOP, [sale('o-1', 10000), fee('o-1:fee', -300), fee('x-fee', -900)]));
  // The producer states the fee anew while it is still refused: only the last figures are booked.
  must(feed(t, SHOP, [fee('o-1:fee', -400)]));
  open(t);
  const fees = { ...SHOP, what: 'fees', events: 2, amountMinor: -1300 };
  assert.deepEqual(toBook(t), [{ ...SHOP, what: 'sales', events: 1, amountMinor: 10000 }, fees]);
  const [e] = books(t);
  const one = must(step(t, SHOP, 1, 10000));
  assert.deepEqual([one.booked, one.refused, books(t), toBook(t)], [1, [], [e + 1, 10000, 0, net(10000)], [fees]]);
  refused(step(t, SHOP, 2, -1200, { what: 'fees' }), 'sales_changed');
  const rest = must(step(t, SHOP, 2, -1300, { what: 'fees' }));
  assert.deepEqual([rest.sales, rest.booked, books(t), toBook(t), missing(t)], [{ events: 2, amountMinor: -1300 }, 2, [e + 3, 8700, 0, net(10000)], [], 0]);
  assert.equal(t.store.db.prepare("SELECT COUNT(*) AS n FROM settlement_feed_outcome WHERE outcome = 'restated'").get().n, 1, 'booking states nothing anew');
  assert.equal(settlementVatFindings(t.ctx, '2026-07-01', '2026-09-30').amended.length, 0);
});

test('[INVARIANT] a refused fee stays shown whatever became of its sale, through the other way of booking and back', () => {
  const t = world();
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, netMinor: 20000, key: key() });
  lock(t);
  const file = [sale('o-1', 10000, inv.number), fee('o-1:fee', -300)];
  must(feed(t, SHOP, file));
  open(t);
  must(answerSettlementSale(t.ctx, { ...SHOP, eventIds: ['o-1'], answer: 'own', idempotencyKey: key() }));
  const fees = [{ ...SHOP, what: 'fees', events: 1, amountMinor: -300 }];
  assert.deepEqual(toBook(t), fees);
  const way = (value) => must(settingsSet(t.ctx, { key: 'settlement.book_with_bank_line', value, reason: 'Test', idempotencyKey: key() }));
  way('breakdown');
  // Its payout books it now, so nothing is offered and nothing is said to be booked.
  assert.deepEqual(toBook(t), []);
  refused(step(t, SHOP, 1, -300, { what: 'fees' }), 'sales_changed');
  must(feed(t, SHOP, file));
  way('transfer_only');
  assert.deepEqual(toBook(t), fees);
  // A fee the template leaves out was never refused.
  must(setSettlementTemplate(t.ctx, { ...CARD, clearingAccountId: t.acc('1095'), kinds: { ...templateKinds(t), processing_fee: { action: 'skip' } }, idempotencyKey: key() }));
  must(feed(t, CARD, [fee('c-1:fee', -100)]));
  assert.deepEqual(toBook(t), fees);
  // Handled by hand: no longer open.
  must(resolveSettlementEvent(t.ctx, { ...SHOP, eventId: 'o-1:fee', resolution: 'handled_outside', idempotencyKey: key() }));
  assert.deepEqual(toBook(t), []);
});

test('[INVARIANT] a word said again books nothing and names the open line; the step books each sale by the word it has now', () => {
  const t = world();
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, netMinor: 5000, key: key() });
  const gross = openOf(t, inv.number);
  must(feed(t, SHOP, [sale('o-1', 10000, '1')]));
  must(feed(t, CARD, [sale('c-1', 10000, '1'), sale('c-2', 3000, '3'), sale('c-3', gross, inv.number), { ...sale('c-4', 2000, '4'), day: '2026-07-05' }]));
  const word = (answer, more = {}) => must(stateSettlementPair(t.ctx, { ...CARD, others: [SHOP], answer, from: '2026-07-08', ...more, idempotencyKey: key() }));
  word('payments', { book: false });
  must(answerSettlementSale(t.ctx, { ...CARD, eventIds: ['c-2'], answer: 'own', book: false, idempotencyKey: key() }));
  must(answerSettlementSale(t.ctx, { ...CARD, eventIds: ['c-3'], answer: 'pays_invoice', book: false, idempotencyKey: key() }));
  const lines = [{ ...CARD, what: 'sales', events: 3, amountMinor: 15000 }, { ...CARD, what: 'invoices', events: 1, amountMinor: gross }];
  const before = books(t);
  // Every word that could be meant: the pair, the numbers.
  for (const again of [() => word('payments'), () => must(stateSettlementNumbers(t.ctx, { ...CARD, answer: 'own_numbers', idempotencyKey: key() })), () => must(stateSettlementNumbers(t.ctx, { ...CARD, answer: 'withdraw', idempotencyKey: key() }))]) {
    const r = again();
    assert.deepEqual([r.booked, r.refused, r.toBook, books(t), toBook(t)], [0, [], lines, before, lines]);
  }
  const [e, shop, card, sales] = before;
  assert.equal(must(step(t, CARD, 3, 15000)).booked, 3);
  // c-1 is the payment of o-1; c-2 has its own word; c-4 is from before the first day, so it is turnover.
  assert.deepEqual(books(t), [e + 3, shop - 10000, card + 15000, sales + net(3000, 2000)]);
  const paid = must(step(t, CARD, 1, gross, { what: 'invoices' }));
  assert.deepEqual([paid.booked, paid.refused, books(t), toBook(t)], [1, [], [e + 4, shop - 10000, card + 15000 + gross, sales + net(3000, 2000)], []]);
  assert.equal(must(settlementSaleQuestions(t.ctx, {})).sources.flatMap((s) => s.answered).length, 0);
});

test('[INVARIANT] a reading word said again pays no invoice and books no sale with a word of its own', () => {
  const t = world();
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, netMinor: 5000, key: key() });
  const gross = openOf(t, inv.number);
  must(feed(t, SHOP, [sale('o-1', 10000)]));
  must(feed(t, SHOP, [sale('t-1', gross, inv.number, TABLE), sale('t-2', 3000, undefined, TABLE), sale('t-3', 4000, undefined, TABLE)]));
  const beside = (more = {}) => must(stateSettlementReading(t.ctx, { ...SHOP, reading: READING, answer: 'beside', ...more, idempotencyKey: key() }));
  // The rows given without the booking are a line of the answer too.
  assert.deepEqual(beside({ book: false }).toBook, [{ ...SHOP, what: 'rows', events: 3, amountMinor: gross + 7000 }]);
  // Said again it frees nothing: they stay their own line, and only the step takes them in.
  const again = books(t);
  const said = beside();
  assert.deepEqual([said.takenIn.events, said.booked, said.toBook, books(t)], [0, 0, [{ ...SHOP, what: 'rows', events: 3, amountMinor: gross + 7000 }], again]);
  lock(t);
  const locked = must(step(t, SHOP, 3, gross + 7000, { what: 'rows' }));
  assert.deepEqual([locked.booked, locked.refused.map((x) => [x.eventId, x.code]).sort(), toBook(t)], [0, [['t-1', 'invoice_waits'], ['t-2', 'period_locked'], ['t-3', 'period_locked']], shownAt(SHOP, [2, 7000])]);
  open(t);
  const waits = must(settlementSaleQuestions(t.ctx, {})).sources[0].list[0];
  must(answerSettlementSale(t.ctx, { ...SHOP, eventIds: [waits.eventId], answer: 'pays_invoice', book: false, idempotencyKey: key() }));
  const before = books(t);
  const r = beside();
  assert.deepEqual([r.booked, r.refused, books(t)], [0, [], before]);
  assert.deepEqual(r.toBook, [{ ...SHOP, what: 'sales', events: 2, amountMinor: 7000 }, { ...SHOP, what: 'invoices', events: 1, amountMinor: gross }]);
});

test('[INVARIANT] rows taken in by hand and refused: taken in again they book nothing, and no act books more than its line', () => {
  const t = world();
  must(feed(t, SHOP, [sale('o-1', 10000)]));
  must(feed(t, SHOP, [sale('t-1', 7000, undefined, TABLE), sale('t-2', 3000, undefined, TABLE), sale('t-3', 1000, undefined, TABLE)]));
  const never = () => must(stateSettlementReading(t.ctx, { ...SHOP, reading: READING, answer: 'never', idempotencyKey: key() }));
  const rows = (answer, ...ids) => answerSettlementRows(t.ctx, { ...SHOP, reading: READING, answer, ids, idempotencyKey: key() });
  never();
  lock(t);
  assert.equal(must(rows('take_in', 't-1', 't-2')).booked, 0);
  open(t);
  const [e, shop, card, sales] = books(t);
  const line = shownAt(SHOP, [2, 10000]);
  for (const r of [never(), must(rows('take_in', 't-1'))]) assert.deepEqual([r.booked, r.refused, r.toBook, books(t)], [0, [], line, [e, shop, card, sales]]);
  assert.equal(must(rows('take_in', 't-1')).rows.events, 0);
  // Taken in, so it is not put back or looked at; a row beside it goes in by its own word, alone.
  refused(rows('seen', 't-1'), 'reading_rows_unknown');
  assert.deepEqual([must(rows('take_in', 't-1', 't-3')).booked, books(t), toBook(t)], [1, [e + 1, shop + 1000, card, sales + net(1000)], line]);
  assert.deepEqual([must(step(t, SHOP, 2, 10000)).booked, toBook(t)], [2, []]);
  // Booked: such a row is unknown, as before.
  refused(rows('take_in', 't-1'), 'reading_rows_unknown');
});

test('[INVARIANT] what the step cannot book is named with its code and never counted as booked', () => {
  const t = world();
  const long = { note: 'x'.repeat(5000) };
  lock(t);
  must(feed(t, SHOP, [sale('o-1', 10000), sale('o-2', 2000, undefined, long), fee('o-1:fee', -300), fee('o-2:fee', -50, long)]));
  open(t);
  const [e, shop, card, sales] = books(t);
  const done = must(step(t, SHOP, 2, 12000));
  assert.deepEqual([done.booked, done.refused, books(t)], [1, [{ eventId: 'o-2', day: '2026-07-10', code: 'refs_truncated' }], [e + 1, shop + 10000, card, sales + net(10000)]]);
  assert.deepEqual(toBook(t), [...shownAt(SHOP, [1, 2000]), { ...SHOP, what: 'fees', events: 2, amountMinor: -350 }]);
  // The template leaves fees out now: they stand nowhere any more, and a click on what stood there is told so.
  must(setSettlementTemplate(t.ctx, { ...SHOP, clearingAccountId: t.acc('1096'), kinds: { ...templateKinds(t), processing_fee: { action: 'skip' } }, idempotencyKey: key() }));
  assert.deepEqual(gone(step(t, SHOP, 2, -350, { what: 'fees' })), { events: 0, amountMinor: 0 });
  assert.deepEqual([books(t), toBook(t)], [[e + 1, shop + 10000, card, sales + net(10000)], shownAt(SHOP, [1, 2000])]);
  // The next file carries both with their refs.
  must(feed(t, SHOP, [sale('o-2', 2000, undefined, long), fee('o-2:fee', -50, long)]));
  assert.deepEqual([books(t), toBook(t)], [[e + 2, shop + 12000, card, sales + net(10000, 2000)], []]);
});

test('[INVARIANT] a sale the template leaves out when the step comes is neither booked nor offered, and offered again with the template', () => {
  const t = world();
  lock(t);
  must(feed(t, SHOP, [sale('o-1', 10000)]));
  open(t);
  const template = (kinds) => must(setSettlementTemplate(t.ctx, { ...SHOP, clearingAccountId: t.acc('1096'), kinds, idempotencyKey: key() }));
  template({ ...templateKinds(t), sale: { action: 'skip' } });
  const before = books(t);
  assert.deepEqual([gone(step(t, SHOP, 1, 10000)), books(t), toBook(t)], [{ events: 0, amountMinor: 0 }, before, []]);
  template(templateKinds(t));
  assert.deepEqual([toBook(t), must(step(t, SHOP, 1, 10000)).booked, toBook(t)], [shownAt(SHOP, [1, 10000]), 1, []]);
});

test('[INVARIANT] a fee booked and stated anew afterwards is not offered: the step would book it a second time or refuse it for good', () => {
  const t = world();
  must(feed(t, SHOP, [fee('x-fee', -900)]));
  const before = books(t);
  const again = must(feed(t, SHOP, [fee('x-fee', -950)]));
  assert.deepEqual([again.events[0].code, books(t), toBook(t)], ['event_amended', before, []]);
});

test('[INVARIANT] two sales said to pay one invoice: the step books what fits and names the other', () => {
  const t = world();
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, netMinor: 5000, key: key() });
  const gross = openOf(t, inv.number);
  must(feed(t, SHOP, [sale('o-1', gross, inv.number), sale('o-2', gross, inv.number)]));
  must(answerSettlementSale(t.ctx, { ...SHOP, eventIds: ['o-1', 'o-2'], answer: 'pays_invoice', book: false, idempotencyKey: key() }));
  const [e, shop, card, sales] = books(t);
  const done = must(step(t, SHOP, 2, 2 * gross, { what: 'invoices' }));
  assert.deepEqual([done.booked, done.refused.length, books(t)], [1, 1, [e + 1, shop + gross, card, sales]], JSON.stringify(done));
});

test('[INVARIANT tenant] what one company\'s locked month refused is neither shown nor booked by the other', () => {
  const t = world();
  lock(t);
  must(feed(t, SHOP, [sale('o-1', 10000), fee('o-1:fee', -300)]));
  open(t);
  const other = secondWorkspace(t);
  must(setSettlementTemplate(other.ctx, { ...SHOP, clearingAccountId: other.acc('1020'), kinds: { sale: { action: 'book', accountId: other.acc('3400'), taxCode: null } }, idempotencyKey: key() }));
  assert.deepEqual(must(settlementPairQuestions(other.ctx, {})).toBook, []);
  const before = entries(t);
  refused(bookSettlementSales(other.ctx, { ...SHOP, what: 'sales', expect: { events: 1, amountMinor: 10000 }, idempotencyKey: key() }), 'sales_changed');
  assert.deepEqual([entries(t), toBook(t)], [before, shownAt(SHOP, [1, 10000], -300)]);
  refused(step(other, SHOP, 1, -300, { what: 'fees' }), 'sales_changed');
  assert.equal(must(step(other, SHOP, 0, 0, { what: 'fees' })).booked, 0);
  assert.deepEqual([entries(t), toBook(t)], [before, shownAt(SHOP, [1, 10000], -300)]);
});
