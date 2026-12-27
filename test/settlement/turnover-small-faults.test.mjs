/**
 * The small faults of the turnover pages from the list of 23.12.2026 (`docs/ux/benchmarks/BOOKS-ERRORS-2312.md`), one test
 * per row and more where money is near. Synthetic by construction: every person, shop, id and amount is invented.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { importSettlement, settlementReview, compareWindowOf, setSettlementEventIgnored, settlementFromTable, settlementPeriods, turnoverChartData, turnoverEntriesOf, turnoverSummary } from '../../dist/core/settlement/index.js';
import { recordPayment, reversePayment } from '../../dist/core/payments/index.js';
import { periodAround } from '../../dist/core/settlement/review.js';
import { settlementVatFindings } from '../../dist/core/settlement/vatFindings.js';
import { fiscalYearStartFor, shiftDays, yearRange } from '../../dist/core/reports/statementPeriod.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { issueDunningRun, proposeDunningRun, setDunningConfig } from '../../dist/core/dunning/index.js';
import { setCreditorProfile } from '../../dist/core/setup/index.js';
import { bookBankLine, listBankInbox, reopenBankLine } from '../../dist/core/banking/index.js';
import { importLines, issueInvoice } from '../banking/bank-inbox-support.mjs';
import { settlementWorld, setTemplate, must, SYSTEM, PROCESSOR } from './support.mjs';

const SRC = { system: SYSTEM, processor: PROCESSOR };
let n = 0;
const key = () => `small-${(n += 1)}`;

test('src-late-sale: a sale of 22:30 UTC on 30.06. is one of 01.07. in Zurich, and its id stays', () => {
  const t = settlementWorld();
  setTemplate(t);
  const mapping = { columns: { day: 'Zeit', amount: 'Betrag', id: ['Nr', 'Zeit'] }, dateFormat: 'yyyy-mm-dd', kindDefault: { positive: 'sale', negative: 'refund' }, vat: { mode: 'from_template' } };
  const content = 'Zeit;Betrag;Nr\n2026-06-30T22:30:00Z;108.10;1\n2026-06-30T21:30:00Z;108.10;2\n2026-07-01T00:30:00+02:00;108.10;3\n2026-06-30 23:30;108.10;4\n2026-06-30 23:30 Ortszeit;108.10;5\n2026-12-31T23:30:00Z;108.10;6\n';
  const read = must(settlementFromTable(t.ctx, { ...SRC, content, mapping }));
  assert.deepEqual(read.settlement.events.map((e) => [e.id, e.day]), [
    ['["1","2026-06-30"]', '2026-07-01'],
    ['["2","2026-06-30"]', '2026-06-30'],
    ['["3","2026-07-01"]', '2026-07-01'],
    ['["4","2026-06-30"]', '2026-06-30'],
    ['["5","2026-06-30"]', '2026-06-30'],
    ['["6","2026-12-31"]', '2027-01-01'],
  ]);
  const named = read.settlement.warnings.filter((w) => w.includes('cannot place'));
  assert.equal(named.length, 1);
  assert.match(named[0], /^1 rows \(table row 6\)/);
  must(importSettlement(t.ctx, { settlement: read.settlement, idempotencyKey: key() }));
  const net = (from, to) => must(turnoverSummary(t.ctx, { from, to, compare: 'none' })).totals.turnoverNetMinor;
  assert.deepEqual([net('2026-04-01', '2026-06-30'), net('2026-07-01', '2026-09-30')], [30000, 20000]);
});

/** An invoice of CHF 1'000.00 net, and the payment that takes 2 % Skonto off it. */
const invoice = (t, contactId) => issueInvoice(t.ctx, { contactId, key: key() });
const pay = (t, ids) =>
  must(
    recordPayment(t.ctx, {
      intent: 'post_payment', direction: 'incoming', date: '2026-07-19', amountMinor: 105938 * ids.length, currency: 'CHF', bankAccountId: t.bankId,
      allocations: ids.map((documentId) => ({ documentId, amountMinor: 105938, skontoMinor: 2000 })), idempotencyKey: key(),
    }),
  );
const YEAR = { from: '2026-01-01', to: '2026-12-31', compare: 'none' };
const customers = (t) => {
  const s = must(turnoverSummary(t.ctx, YEAR));
  assert.equal(s.byCustomer.top.reduce((x, c) => x + c.turnoverNetMinor, 0) + s.byCustomer.rest.turnoverNetMinor, s.totals.turnoverNetMinor);
  assert.equal(s.bySource.reduce((x, c) => x + c.turnoverNetMinor, 0), s.totals.turnoverNetMinor);
  return { top: s.byCustomer.top.map((c) => [c.key, c.turnoverNetMinor, c.salesCount]), rest: s.byCustomer.rest.turnoverNetMinor, sources: s.bySource.map((x) => [x.key, x.turnoverNetMinor]) };
};

test('fig-skonto-customer: the Skonto lowers the turnover of the customer who took it, and its reversal gives it back', () => {
  const t = settlementWorld();
  const a = invoice(t, t.customerId);
  const b = invoice(t, t.customerId);
  const paid = pay(t, [a.id, b.id]);
  assert.deepEqual(customers(t), { top: [[`contact:${t.customerId}`, 196000, 0]], rest: 0, sources: [['invoices', 196000]] });
  const behind = must(turnoverEntriesOf(t.ctx, { from: YEAR.from, to: YEAR.to, customer: `contact:${t.customerId}` }));
  assert.deepEqual(behind.rows.map((r) => r.amountMinor).sort((x, y) => x - y), [-4000, 100000, 100000]);
  must(reversePayment(t.ctx, { paymentId: paid.paymentId, intent: 'reverse_payment', idempotencyKey: key() }));
  assert.deepEqual(customers(t).top, [[`contact:${t.customerId}`, 200000, 0]]);
});

test('fig-currency-word: a book in EUR says EUR in the chart, the figures and the bookings behind them', () => {
  const t = settlementWorld();
  const read = () => [
    must(turnoverSummary(t.ctx, YEAR)).currency,
    must(turnoverEntriesOf(t.ctx, { from: YEAR.from, to: YEAR.to })).currency,
    must(turnoverChartData(t.ctx, { from: YEAR.from, to: YEAR.to, chart: { measure: 'turnover', groupBy: 'month', type: 'bar' } })).currency,
  ];
  assert.deepEqual(read(), ['CHF', 'CHF', 'CHF']);
  t.store.db.prepare("UPDATE workspace SET base_currency = 'EUR' WHERE id = ?").run(t.ctx.workspaceId);
  assert.deepEqual(read(), ['EUR', 'EUR', 'EUR']);
});

const event = (id, day) => ({ id, kind: 'sale', day, currency: 'CHF', amount: '108.10', net: '100.00', vat: { amount: '8.10', code: 'P', rate: 8.1 } });
const feed = (t, events) => must(importSettlement(t.ctx, { settlement: { schema: 'till-settlement/v1', source: SRC, currency: 'CHF', events }, idempotencyKey: key() }));
const july = (t, unit = 'month') => must(settlementPeriods(t.ctx, { unit, around: '2026-07-05', before: 0, after: 0 })).periods[0];

test('see-period-state: a month whose sales wait for their payout does not read «gebucht»', () => {
  const t = settlementWorld({ payoutBooking: null });
  setTemplate(t);
  assert.equal(july(t).state, 'empty');
  feed(t, [event('a', '2026-07-05'), event('b', '2026-07-06')]);
  const { state, booked, waiting, waitingForPayout, observed } = july(t);
  assert.deepEqual({ state, booked, waiting, waitingForPayout, observed }, { state: 'waits_payout', booked: 0, waiting: 0, waitingForPayout: 2, observed: 2 });
  for (const eventId of ['a', 'b']) must(setSettlementEventIgnored(t.ctx, { ...SRC, eventId, ignored: true, idempotencyKey: key() }));
  assert.deepEqual([july(t).state, july(t).waitingForPayout], ['booked', 0], 'nobody waits for an ignored sale');
  const now = settlementWorld();
  setTemplate(now);
  feed(now, [event('a', '2026-07-05')]);
  assert.equal(july(now).state, 'booked');
});

test('use-business-year: a year is the business year of the book, and a quarter stays the one of the calendar', () => {
  const t = settlementWorld();
  t.store.db.prepare("UPDATE workspace SET fiscal_year_start = '09-01' WHERE id = ?").run(t.ctx.workspaceId);
  const years = must(settlementPeriods(t.ctx, { unit: 'year', around: '2026-07-05', before: 1, after: 1 }));
  assert.equal(years.yearStart, '09-01');
  assert.deepEqual(years.periods.map((p) => [p.from, p.to]), [['2024-09-01', '2025-08-31'], ['2025-09-01', '2026-08-31'], ['2026-09-01', '2027-08-31']]);
  const { from, to } = july(t, 'quarter');
  assert.deepEqual([from, to], ['2026-07-01', '2026-09-30']);
});

const VAT_ROW = { columns: { day: 'Zeit', amount: 'Betrag', id: ['Nr'], kind: 'Art', payoutId: 'PO' }, dateFormat: 'yyyy-mm-dd', kindMap: { sale: 'sale', payout: 'bank_payout' }, kindDefault: { positive: 'sale', negative: 'refund' }, vat: { mode: 'from_template' } };

/** One sale of 05.07. and its payout of 10.07. in one file, in a company that books sales with their payout. */
function payoutWorld() {
  const t = settlementWorld({ payoutBooking: null });
  setTemplate(t);
  const rows = [
    { ...event('a', '2026-07-05'), refs: { payoutId: 'po1' } },
    { id: 'po1', kind: 'bank_payout', day: '2026-07-10', currency: 'CHF', amount: '-108.10', net: '-108.10', vat: null, refs: { payoutId: 'po1' } },
  ];
  const line = () => importLines(t, { statementId: 'ST', entries: [{ ref: 'po1', amountMinor: 10810, cd: 'CRDT', name: 'Zahlfix', ustrd: 'po1', date: '2026-07-10' }] }).lines.po1;
  const book = (bankTxnId) => {
    const target = must(listBankInbox(t.ctx, { status: 'all' })).lines.find((l) => l.bankTxnId === bankTxnId).proposal.target;
    must(bookBankLine(t.ctx, { bankTxnId, target, idempotencyKey: key() }));
  };
  return { t, rows, line, book };
}

test('see-period-state: a payout opened again leaves its sale waiting, also when the file was read in between', () => {
  const { t, rows, line, book } = payoutWorld();
  feed(t, rows);
  assert.deepEqual([july(t).state, july(t).waitingForPayout], ['waits_payout', 1]);
  const id = line();
  book(id);
  assert.deepEqual([july(t).state, july(t).booked, july(t).waitingForPayout], ['booked', 1, 0]);
  const again = feed(t, rows).events.find((e) => e.id === 'a');
  assert.deepEqual([again.outcome, again.reason], ['skipped', 'handled_outside']);
  assert.equal(july(t).state, 'booked');
  must(reopenBankLine(t.ctx, { bankTxnId: id, idempotencyKey: key() }));
  assert.deepEqual([july(t).state, july(t).booked, july(t).waitingForPayout], ['waits_payout', 0, 1]);
});

test('see-period-state: also when the source moved the sale in between, and once the payout books no more it is for a person', () => {
  const { t, rows, line, book } = payoutWorld();
  feed(t, rows);
  const id = line();
  book(id);
  feed(t, rows.map((e) => (e.id === 'a' ? { ...e, day: '2026-07-06' } : e)));
  assert.equal(july(t).state, 'booked');
  must(reopenBankLine(t.ctx, { bankTxnId: id, idempotencyKey: key() }));
  assert.deepEqual([july(t).state, july(t).waiting, july(t).waitingForPayout], ['waits_payout', 0, 1]);
  must(settingsSet(t.ctx, { key: 'settlement.book_with_bank_line', value: 'transfer_only', reason: 'test', idempotencyKey: key() }));
  assert.deepEqual([july(t).state, july(t).waiting, july(t).waitingForPayout], ['to_book', 1, 0]);
});

test('see-period-state: a sale taken back from «ignoriert» reads as it did before', () => {
  const t = settlementWorld({ payoutBooking: null });
  setTemplate(t);
  feed(t, [event('a', '2026-07-05')]);
  must(setSettlementEventIgnored(t.ctx, { ...SRC, eventId: 'a', ignored: true, idempotencyKey: key() }));
  feed(t, [event('a', '2026-07-05')]);
  assert.equal(july(t).state, 'booked');
  must(setSettlementEventIgnored(t.ctx, { ...SRC, eventId: 'a', ignored: false, idempotencyKey: key() }));
  assert.equal(july(t).state, 'waits_payout');
});

test('src-late-sale: an old booking stays and is named, by the import or, booked with its payout, by the check before filing', () => {
  const content = 'Zeit;Betrag;Nr;Art;PO\n2026-06-30T22:30:00Z;108.10;1;sale;po1\n2026-07-10T09:00:00Z;-108.10;2;payout;po1\n';
  const read = (t) => must(settlementFromTable(t.ctx, { ...SRC, content, mapping: VAT_ROW })).settlement;
  /** The document the reader made before: the day as written. */
  const before = (doc) => ({ ...doc, events: doc.events.map((e) => (e.id.includes('1') ? { ...e, day: '2026-06-30' } : e)) });
  const sale = (r) => r.events.find((e) => e.day.startsWith('2026-07-01') || e.day.startsWith('2026-06-30'));

  const own = settlementWorld();
  setTemplate(own);
  must(importSettlement(own.ctx, { settlement: before(read(own)), idempotencyKey: key() }));
  assert.equal(must(settlementFromTable(own.ctx, { ...SRC, content, mapping: VAT_ROW })).sameIdOtherFigures.length, 1);
  assert.equal(sale(must(importSettlement(own.ctx, { settlement: read(own), idempotencyKey: key() }))).code, 'event_amended');

  const { t, line, book } = payoutWorld();
  must(importSettlement(t.ctx, { settlement: before(read(t)), idempotencyKey: key() }));
  book(line());
  assert.equal(sale(must(importSettlement(t.ctx, { settlement: read(t), idempotencyKey: key() }))).outcome, 'skipped');
  const found = settlementVatFindings(t.ctx, '2026-04-01', '2026-06-30').overrideCheck;
  assert.deepEqual(found.map((o) => [o.day, o.changed]), [['2026-06-30', [{ field: 'day', was: '2026-06-30', now: '2026-07-01' }]]]);
});

test('fig-skonto-customer: a payment that settles a dunning fee names no customer, whatever it takes off or gives back', () => {
  /** An invoice of CHF 1'081.00 and a letter whose fee of CHF 20.00 is booked. */
  const world = () => {
    const t = settlementWorld();
    must(setCreditorProfile(t.ctx, { creditorName: 'Muster Grafik GmbH', address: { street: 'Bahnhofstrasse', buildingNo: '1', zip: '8000', town: 'Zürich', country: 'CH' }, qrIban: 'CH4431999123000889012' }));
    const documentId = issueInvoice(t.ctx, { contactId: t.customerId, dueDate: '2026-06-01', key: key() }).id;
    const levels = [10, 20, 30].map((daysOverdue, i) => ({ level: i + 1, daysOverdue, feeMinor: i === 0 ? 2000 : 0, ...(i === 0 ? { bookFee: true, feeIncomeAccountId: t.acc('3200') } : {}) }));
    must(setDunningConfig(t.ctx, { levels, idempotencyKey: key() }));
    const run = must(proposeDunningRun(t.ctx, { idempotencyKey: key() }));
    const dunningItemId = must(issueDunningRun(t.ctx, { runId: run.runId, confirmed: true, idempotencyKey: key() })).items[0].id;
    const settle = (amountMinor, ...allocations) =>
      must(recordPayment(t.ctx, { intent: 'post_payment', direction: 'incoming', date: '2026-07-19', amountMinor, currency: 'CHF', bankAccountId: t.bankId, allocations, idempotencyKey: key() }));
    return { t, settle, invoice: { documentId }, fee: { dunningItemId } };
  };
  const whole = { amountMinor: 108100 };
  const less = { amountMinor: 105938, skontoMinor: 2000 };
  const lost = { amountMinor: 500, writeOffMinor: 1500 };
  const cases = {
    'a loss on the fee alone': (w) => w.settle(500, { ...w.fee, ...lost }),
    'a loss on the fee, with the invoice': (w) => w.settle(108600, { ...w.invoice, ...whole }, { ...w.fee, ...lost }),
    'Skonto on the invoice and a loss on the fee': (w) => w.settle(106438, { ...w.invoice, ...less }, { ...w.fee, ...lost }),
    'Skonto on the invoice, the fee in full': (w) => w.settle(107938, { ...w.invoice, ...less }, { ...w.fee, amountMinor: 2000 }),
    'the loss recovered with the invoice': (w) => {
      w.settle(500, { ...w.fee, ...lost });
      w.settle(109600, { ...w.invoice, ...whole }, { ...w.fee, amountMinor: 0, recoveryMinor: 1500 });
    },
  };
  for (const [name, act] of Object.entries(cases)) {
    const w = world();
    act(w);
    const c = customers(w.t);
    assert.deepEqual(c.top.map(([k, minor]) => [k, minor]), [[`contact:${w.t.customerId}`, 100000]], name);
    assert.deepEqual(c.sources.find(([k]) => k === 'invoices'), ['invoices', 100000], name);
  }
});

test('fig-skonto-customer: a row of another company never names the customer, and who may not read contacts sees none', () => {
  const t = settlementWorld();
  const a = invoice(t, t.customerId);
  pay(t, [a.id]);
  const masked = { ...t.ctx, capabilities: { assert: (k) => (k === 'read_master_data' ? { ok: false, error: 'permission_denied' } : t.ctx.capabilities.assert(k)) } };
  const seen = JSON.stringify([turnoverSummary(masked, YEAR), turnoverEntriesOf(masked, { from: YEAR.from, to: YEAR.to })]);
  assert.ok(seen.includes('contact:masked') && !seen.includes('Muster AG') && !seen.includes(t.customerId));
  assert.equal(customers(t).rest, 0);
  // Each row of the way from the payment to the customer, moved to another company in turn: the way is closed.
  const { db } = t.store;
  db.exec("INSERT INTO workspace SELECT 'ws_other', " + db.prepare('PRAGMA table_info(workspace)').all().map((c) => c.name).filter((c) => c !== 'id').join(', ') + ' FROM workspace LIMIT 1');
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name IN ('payment', 'payment_allocation', 'document', 'contact')").all()) db.exec(`DROP TRIGGER "${name}"`);
  const ROW = { document: ` WHERE id = '${a.id}'`, contact: ` WHERE id = '${t.customerId}'` };
  const moved = (tables, ws) => tables.forEach((table) => db.exec(`UPDATE ${table} SET workspace_id = '${ws}'${ROW[table] ?? ''}`));
  for (const tables of [['payment'], ['payment_allocation'], ['document'], ['document', 'contact'], ['payment', 'payment_allocation', 'document', 'contact']]) {
    moved(tables, 'ws_other');
    const s = turnoverSummary(t.ctx, YEAR);
    // The invoice's own booking keeps its customer unless the invoice itself is elsewhere; the Skonto never has one.
    assert.equal(must(s).byCustomer.rest.turnoverNetMinor, tables.includes('document') ? 98000 : -2000, tables.join());
    assert.equal(JSON.stringify(s).includes('Muster AG'), !tables.includes('document'), tables.join());
    moved(tables, t.ctx.workspaceId);
  }
  // A line of another company on the same payment changes nothing here.
  const cols = db.prepare('PRAGMA table_info(payment_allocation)').all().map((c) => c.name);
  const put = { id: "'pa_other'", workspace_id: "'ws_other'", target_kind: "'dunning_fee'" };
  db.exec(`INSERT INTO payment_allocation (${cols.join(', ')}) SELECT ${cols.map((c) => put[c] ?? c).join(', ')} FROM payment_allocation LIMIT 1`);
  assert.equal(customers(t).rest, 0);
});

test('fig-currency-word, use-business-year: the review names both for a seat that may book and not read the books', () => {
  const t = settlementWorld();
  t.store.db.prepare("UPDATE workspace SET base_currency = 'EUR', fiscal_year_start = '09-01' WHERE id = ?").run(t.ctx.workspaceId);
  const poster = { ...t.ctx, capabilities: { assert: (k) => (k === 'read_books' ? { ok: false, error: 'permission_denied' } : t.ctx.capabilities.assert(k)) } };
  const none = must(settlementReview(poster, {}));
  assert.deepEqual([none.mode, none.currency, none.yearStart], ['none', 'EUR', '09-01']);
  const w = settlementWorld();
  setTemplate(w);
  const file = must(settlementReview(w.ctx, { settlement: { schema: 'till-settlement/v1', source: SRC, currency: 'CHF', events: [event('a', '2026-07-05')] } }));
  assert.deepEqual([file.mode, file.currency, file.yearStart], ['file', 'CHF', '01-01']);
});

test('use-business-year: any start gives the years of the reports, and the year before is the one compared with', () => {
  const starts = ['01-01', '02-28', '02-29', '03-01', '04-15', '08-31', '09-01', '12-31'];
  for (const start of starts) {
    for (const day of ['2027-02-28', '2027-03-01', '2028-02-28', '2028-02-29', '2028-03-01', '2028-04-15', '2028-12-31']) {
      const year = periodAround(day, 'year', start);
      assert.deepEqual(year, yearRange(Number(fiscalYearStartFor(day, start).slice(0, 4)), start), `${start} ${day}`);
      assert.ok(year.from <= day && day <= year.to, `${start} ${day}`);
      const last = periodAround(shiftDays(year.from, -1), 'year', start);
      for (const mode of ['previous_period', 'previous_year']) assert.deepEqual(compareWindowOf(year.from, year.to, mode, start), last, `${start} ${day} ${mode}`);
    }
  }
});
