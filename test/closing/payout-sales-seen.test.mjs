// @ts-check
/**
 * Sales that wait only for their payout, said before a year is sealed (G22 §11.6, D358): the payout books them on their own
 * day, so one that comes after the seal is refused. The year is not held; whoever closes has seen how many and how much.
 *
 * SYNTHETIC BY CONSTRUCTION: every shop, id, day and amount is invented for this file.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { runGoverned } from '../../dist/api/agent-gate.js';
import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { settlementVatFindings } from '../../dist/core/settlement/vatFindings.js';
import { book as openBook } from '../support/year-end-book.mjs';

/** @typedef {any} Book */
const SHOP = { system: 'erstladen', processor: 'kasse' };
const book = /** @type {(options?: any) => Book} */ (openBook);

/** A book in which a shop sold on `days`, 50.00 each, with a payout that has not come. @param {string[]} days @param {any} [options] */
function world(days, options = {}) {
  const b = book({ at: '2027-01-20', ...options });
  b.post('2026-06-01', '1020', '3200', 1000);
  const clearing = b.must('create_account', { number: '1097', name: 'Durchlaufkonto Laden', type: 'asset' }).accountId;
  b.must('set_settlement_template', { ...SHOP, clearingAccountId: clearing, kinds: { sale: { action: 'book', accountId: b.acc('3200'), taxCode: null }, refund: { action: 'book', accountId: b.acc('3200'), taxCode: null }, third_party_payout: { action: 'book', accountId: b.acc('6500'), taxCode: null }, service_fee: { action: 'book', accountId: b.acc('6900'), taxCode: null } } });
  if (days.length > 0) feed(b, ...days.map((day, i) => ({ id: `s-${i}`, day })));
  return b;
}
const feed = (/** @type {Book} */ b, /** @type {any[]} */ ...events) =>
  b.must('import_settlement', { settlement: { schema: 'till-settlement/v1', source: SHOP, currency: 'CHF', events: events.map((e) => ({ kind: 'sale', currency: 'CHF', amount: '50.00', net: '50.00', vat: null, refs: { payoutId: 'p-1' }, ...e })) } });
const close = (/** @type {Book} */ b, more = {}) => b.call('close_year', { year: '2026', ...more });
/** The confirmation of what stands: sales, then fees and transfers. */
const seen = (events = 0, amountMinor = 0, others = 0, othersAmountMinor = 0) => ({ events, amountMinor, others, othersAmountMinor });
const sealed = (/** @type {Book} */ b) => b.db.prepare("SELECT COUNT(*) AS n FROM period_lock WHERE workspace_id = ? AND kind = 'hard'").get(b.workspaceId).n;

test('[INVARIANT] the close names number and sum first and writes nothing; seen, the year closes', () => {
  const b = world(['2026-12-30', '2026-12-31', '2027-01-02']);
  // The payout itself is no open booking: the bank line brings it.
  feed(b, { id: 'r-1', kind: 'refund', day: '2026-12-31', amount: '-20.00', net: '-20.00' }, { id: 'p-0', kind: 'bank_payout', day: '2026-12-31', amount: '-30.00', net: '-30.00' });
  assert.deepEqual(b.must('closing_get', { period: '2026' }).payoutSales, seen(3, 8000));
  assert.equal('payoutSales' in b.must('closing_get', { period: '2026-12' }), false);
  const before = [b.journal(), sealed(b)];
  const no = close(b);
  assert.deepEqual([no.error, no.events, no.amountMinor, no.confirm, no.setting], ['year_sales_wait_for_payout', 3, 8000, 'payoutSalesSeen', 'closing.year_open_drafts']);
  assert.match(no.reason, /period_locked/);
  for (const other of [seen(3, 8001), seen(2, 8000), seen(3, 8000, 1), seen(3, 8000, 0, 1)]) assert.equal(close(b, { payoutSalesSeen: other }).error, 'year_sales_wait_for_payout');
  for (const bad of [true, null, [3, 8000], { events: 3, amountMinor: 8000 }, { ...seen(3, 8000), events: '3' }]) assert.equal(close(b, { payoutSalesSeen: bad }).error, 'invalid_input', JSON.stringify(bad));
  assert.deepEqual([b.journal(), sealed(b)], before);
  // One more since: asked again.
  feed(b, { id: 's-9', day: '2026-12-31' });
  assert.deepEqual([close(b, { payoutSalesSeen: seen(3, 8000) }).events, sealed(b)], [4, 0]);
  const done = close(b, { payoutSalesSeen: seen(4, 13000) });
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.equal(b.must('closing_get', { period: '2026' }).payoutSales, null);
});

test('[INVARIANT] what the note says is true: after the seal nothing can book such a sale any more', () => {
  const b = world(['2026-12-30']);
  assert.equal(close(b, { payoutSalesSeen: seen(1, 5000) }).ok, true);
  const before = b.journal();
  b.must('settings_set', { key: 'settlement.book_with_bank_line', value: 'transfer_only' });
  assert.equal(feed(b, { id: 's-0', day: '2026-12-30' }).events[0].code, 'period_locked');
  assert.equal(b.journal(), before);

  // Its payout itself, come in January: booked before the seal, refused after it. A payout of 0.00 needs no bank line.
  for (const first of [true, false]) {
    const p = world([]);
    feed(p, { id: 's-1', day: '2026-12-30' }, { id: 't-1', kind: 'third_party_payout', day: '2026-12-30', amount: '-50.00', net: '-50.00' });
    if (!first) assert.equal(close(p, { payoutSalesSeen: seen(1, 5000, 1, -5000) }).ok, true);
    feed(p, { id: 'p-1', kind: 'bank_payout', day: '2027-01-05', amount: '0.00', net: '0.00' });
    const [open] = p.must('settlement_open_payouts', {}).payouts;
    const was = p.journal();
    const r = p.call('book_settlement_payout', { ...SHOP, payoutEventId: 'p-1', planSha256: open?.plan?.planSha256 ?? 'x' });
    if (first) {
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(p.must('closing_get', { period: '2026' }).payoutSales, null);
    } else {
      assert.equal(r.ok, false);
      assert.match(JSON.stringify([open, r]), /period_locked|locked/);
      assert.equal(p.journal(), was);
    }
  }
});

test('no such sale, no question; a company that closes over what is open is asked nothing; booked by itself, the sale holds the year', () => {
  const none = world(['2027-01-02']);
  assert.equal(none.must('closing_get', { period: '2026' }).payoutSales, null);
  // A leftover confirmation is no error.
  assert.equal(close(none, { payoutSalesSeen: seen(1, 1) }).ok, true);
  const allows = world(['2026-12-30']);
  allows.must('settings_set', { key: 'closing.year_open_drafts', value: 'allow' });
  assert.equal(allows.must('closing_get', { period: '2026' }).payoutSales, null);
  assert.equal(close(allows).ok, true);
  const direct = world(['2026-12-30']);
  direct.must('settings_set', { key: 'settlement.book_with_bank_line', value: 'transfer_only' });
  const no = close(direct, { payoutSalesSeen: seen(1, 5000) });
  assert.deepEqual([no.error, no.kinds.map((/** @type {any} */ k) => [k.kind, k.count])], ['year_has_drafts', [['settlement_feed_event', 1]]]);
});

test('a sale left out or ignored is not counted, and a business year has its own days', () => {
  const b = world(['2026-12-30', '2026-12-31', '2027-03-31', '2027-04-01'], { at: '2027-05-15', fiscalYearStart: '04-01' });
  assert.deepEqual(b.must('closing_get', { period: '2026' }).payoutSales, seen(3, 15000));
  assert.deepEqual(b.must('closing_get', { period: '2027' }).payoutSales, seen(1, 5000));
  b.must('set_settlement_event_ignored', { ...SHOP, eventId: 's-0', ignored: true, reason: 'Testverkauf' });
  assert.deepEqual(b.must('closing_get', { period: '2026' }).payoutSales, seen(2, 10000));
});

test('an agent proposes the close only with the two figures on its card, and REST answers like MCP', () => {
  const b = world(['2026-12-30']);
  const agent = (more = {}) => runGoverned({ ...b.deps, actor: 'agent' }, /** @type {any} */ (getAction('close_year')), { workspaceId: b.workspaceId, year: '2026', idempotencyKey: `a-${JSON.stringify(more)}`, ...more });
  assert.equal(/** @type {any} */ (agent()).error, 'year_sales_wait_for_payout');
  assert.equal(b.db.prepare('SELECT COUNT(*) AS n FROM agent_action').get().n, 0);
  const asked = /** @type {any} */ (agent({ payoutSalesSeen: seen(1, 5000) }));
  assert.equal(asked.drafted, true, JSON.stringify(asked));
  // One more came in before the approval: the card did not say it.
  feed(b, { id: 's-9', day: '2026-12-31' });
  const approved = b.call('approve_drafted_action', { actionId: b.db.prepare("SELECT id FROM agent_action WHERE status = 'pending'").get().id });
  assert.deepEqual([approved.ok, sealed(b)], [false, 0]);
  const rest = handleRest('close_year', { workspaceId: b.workspaceId, year: '2026', idempotencyKey: 'rest-1' }, b.deps);
  assert.equal(/** @type {any} */ (rest.body).error, 'year_sales_wait_for_payout');
});

test('[INVARIANT tenant] the sales of one company ask nothing of the other', () => {
  const b = world(['2026-12-30']);
  const other = book({ at: '2027-01-20', beside: b });
  assert.equal(other.must('closing_get', { period: '2026' }).payoutSales, null);
  // The same shop with the same ids, on the other company's books: ours are still on none.
  other.must('settings_set', { key: 'settlement.book_with_bank_line', value: 'transfer_only' });
  const clearing = other.must('create_account', { number: '1097', name: 'Durchlaufkonto Laden', type: 'asset' }).accountId;
  other.must('set_settlement_template', { ...SHOP, clearingAccountId: clearing, kinds: { sale: { action: 'book', accountId: other.acc('3200'), taxCode: null } } });
  assert.equal(feed(other, { id: 's-0', day: '2026-12-30' }).events[0].outcome, 'booked');
  assert.deepEqual(b.must('closing_get', { period: '2026' }).payoutSales, seen(1, 5000));
  assert.equal(close(other).ok, true);
  assert.equal(close(b).error, 'year_sales_wait_for_payout');
});

test('the guided year asks at its own seal too', () => {
  const b = world(['2026-12-30']);
  const run = b.must('checklist_start', { templateId: 'year_close', period: '2026' });
  b.db.prepare("UPDATE checklist_run_item SET status = 'skipped' WHERE run_id = ?").run(run.runId);
  assert.equal(close(b, { runId: run.runId }).error, 'year_sales_wait_for_payout');
  assert.equal(close(b, { runId: run.runId, payoutSalesSeen: seen(1, 5000) }).ok, true);
});

test('fees, transfers and the payment of another source\'s sale are said beside the sales, each once', () => {
  const b = world(['2026-12-30']);
  feed(b, { id: 'f-1', kind: 'service_fee', day: '2026-12-31', amount: '-3.00', net: '-3.00', refs: {} }, { id: 't-1', kind: 'third_party_payout', day: '2026-12-31', amount: '-40.00', net: '-40.00' });
  assert.deepEqual(b.must('closing_get', { period: '2026' }).payoutSales, seen(1, 5000, 2, -4300));
  assert.equal(close(b, { payoutSalesSeen: seen(1, 5000) }).error, 'year_sales_wait_for_payout');
  const alone = world([]);
  feed(alone, { id: 'f-1', kind: 'service_fee', day: '2026-12-31', amount: '-3.00', net: '-3.00', refs: {} });
  assert.deepEqual([close(alone).others, close(alone, { payoutSalesSeen: seen(0, 0, 1, -300) }).ok], [1, true]);

  // One order, sold in the shop and paid by card: one sale, and one payment beside it.
  const CARD = { system: 'kartenleser', processor: 'karte' };
  const clearing = b.must('create_account', { number: '1096', name: 'Durchlaufkonto Karte', type: 'asset' }).accountId;
  b.must('set_settlement_template', { ...CARD, clearingAccountId: clearing, kinds: { sale: { action: 'book', accountId: b.acc('3200'), taxCode: null } } });
  const paid = (/** @type {string} */ id, /** @type {any} */ source) => b.must('import_settlement', { settlement: { schema: 'till-settlement/v1', source, currency: 'CHF', events: [{ id, kind: 'sale', day: '2026-12-31', currency: 'CHF', amount: '50.00', net: '50.00', vat: null, document: { type: null, number: 'B-1' } }] } });
  paid('b-1', SHOP);
  paid('k-1', CARD);
  b.must('state_settlement_pair', { ...CARD, others: [SHOP], answer: 'payments' });
  assert.deepEqual(b.must('closing_get', { period: '2026' }).payoutSales, seen(2, 10000, 3, 700));
});

/** What changed after the file came decides, not what the import answered then. */
const LATER = {
  'a test a person says is real': [{ refs: { payoutId: 'p-1', test: true, chargeId: 'c-1' } }, (/** @type {Book} */ b) => b.must('resolve_settlement_event', { ...SHOP, eventId: 's-0', resolution: 'not_test', reason: 'Echte Kundin' })],
  'a kind the template skipped': [{}, (/** @type {Book} */ b) => template(b, 'book'), 'skip'],
  'a kind the template asked about': [{}, (/** @type {Book} */ b) => template(b, 'book'), 'attention'],
};
const template = (/** @type {Book} */ b, /** @type {string} */ action) =>
  b.must('set_settlement_template', { ...SHOP, clearingAccountId: b.acc('1097'), kinds: { sale: action === 'book' ? { action, accountId: b.acc('3200'), taxCode: null } : { action } } });
for (const [name, [event, change, first]] of /** @type {[string, any][]} */ (Object.entries(LATER))) {
  test(`${name} is said, or holds where each sale books by itself`, () => {
    const b = world([]);
    if (first !== undefined) template(b, first);
    feed(b, { id: 's-0', day: '2026-12-30', ...event });
    change(b);
    assert.deepEqual(b.must('closing_get', { period: '2026' }).payoutSales, seen(1, 5000));
    assert.equal(close(b).error, 'year_sales_wait_for_payout');
    b.must('settings_set', { key: 'settlement.book_with_bank_line', value: 'transfer_only' });
    assert.deepEqual(kinds(close(b)), [['settlement_feed_event', 1]]);
  });
}
const kinds = (/** @type {any} */ res) => (res.kinds ?? []).map((/** @type {any} */ k) => [k.kind, k.count]);

test('a sale the producer moved into the year, out of it, or gave another amount counts as it was last stated', () => {
  const b = world(['2026-12-30', '2026-12-31', '2027-01-02']);
  feed(b, { id: 's-0', day: '2027-01-03' }, { id: 's-1', day: '2026-12-31', amount: '70.00', net: '70.00' }, { id: 's-2', day: '2026-12-29' });
  assert.deepEqual(b.must('closing_get', { period: '2026' }).payoutSales, seen(2, 12000));
});

for (const [start, sale, payout, how] of [['06-01', '2027-05-30', '2027-06-02', undefined], ['04-01', '2027-03-30', '2027-04-02', 'saldo'], ['10-01', '2027-09-29', '2027-10-02', 'saldo']]) {
  test(`[INVARIANT] a business year from ${start} inside a filing period (${how ?? 'quarterly'}): the payout books the sale in its own year, and after the seal not at all`, () => {
    for (const first of [true, false]) {
      const b = book({ at: '2027-12-15', fiscalYearStart: start });
      if (how === 'saldo') b.must('set_vat_method', { vatMethod: 'saldo', vatAccounting: 'soll' });
      b.post('2026-11-05', '1020', '3200', 1000);
      const clearing = b.must('create_account', { number: '1097', name: 'Durchlaufkonto Laden', type: 'asset' }).accountId;
      b.must('set_settlement_template', { ...SHOP, clearingAccountId: clearing, kinds: { sale: { action: 'book', accountId: b.acc('3200'), taxCode: null }, third_party_payout: { action: 'book', accountId: b.acc('6500'), taxCode: null } } });
      feed(b, { id: 's-1', day: sale }, { id: 't-1', kind: 'third_party_payout', day: payout, amount: '-50.00', net: '-50.00' }, { id: 'p-1', kind: 'bank_payout', day: payout, amount: '0.00', net: '0.00' });
      if (!first) assert.equal(close(b, { payoutSalesSeen: seen(1, 5000) }).ok, true);
      const was = b.journal();
      const plan = () => b.must('settlement_open_payouts', {}).payouts[0]?.plan;
      const pay = () => b.call('book_settlement_payout', { ...SHOP, payoutEventId: 'p-1', planSha256: plan()?.planSha256 ?? 'x' });
      if (first) {
        assert.deepEqual(plan().entries.map((/** @type {any} */ e) => [e.date, e.eventIds]).sort(), [[sale, ['s-1']], [payout, ['t-1']]]);
        assert.equal(pay().ok, true);
        assert.equal(b.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ? AND date = ?').get(b.workspaceId, sale).n, 1);
        continue;
      }
      assert.match(JSON.stringify(pay()), /period_locked/);
      assert.equal(b.journal(), was);
      // The way out for the rest of the payout: the sale is taken off it.
      b.must('set_settlement_event_ignored', { ...SHOP, eventId: 's-1', ignored: true, reason: 'Im Abschluss von Hand' });
      assert.equal(pay().ok, true);
    }
  });
}

test('a booked sale somebody reversed asks the year nothing, and with VAT the check before filing names it', () => {
  const b = world([]);
  b.must('settings_set', { key: 'settlement.book_with_bank_line', value: 'transfer_only' });
  const { entryId } = feed(b, { id: 's-1', day: '2026-12-30' }).events[0];
  b.must('reverse_entry', { entryId, date: '2026-12-31', reason: 'Irrtum' });
  const { missing } = settlementVatFindings(b.context(), '2026-10-01', '2026-12-31');
  assert.deepEqual(missing.map((/** @type {any} */ m) => m.eventId), ['s-1']);
  for (const mode of ['breakdown', 'transfer_only']) {
    b.must('settings_set', { key: 'settlement.book_with_bank_line', value: mode });
    assert.equal(b.must('closing_get', { period: '2026' }).payoutSales, null, mode);
  }
  assert.equal(close(b).ok, true);
});

test('two sources with the same ids: what one has on the books says nothing about the other', () => {
  for (const other of [{ system: SHOP.system, processor: 'karte' }, { system: 'zweitladen', processor: SHOP.processor }]) {
    const b = world(['2026-12-30']);
    const clearing = b.must('create_account', { number: '1096', name: 'Durchlaufkonto zwei', type: 'asset' }).accountId;
    b.must('set_settlement_template', { ...other, clearingAccountId: clearing, kinds: { sale: { action: 'book', accountId: b.acc('3200'), taxCode: null } } });
    b.must('state_settlement_pair', { ...other, others: [SHOP], answer: 'own' });
    b.must('settings_set', { key: 'settlement.book_with_bank_line', value: 'transfer_only' });
    const r = b.must('import_settlement', { settlement: { schema: 'till-settlement/v1', source: other, currency: 'CHF', events: [{ id: 's-0', kind: 'sale', day: '2026-12-30', currency: 'CHF', amount: '50.00', net: '50.00', vat: null }] } });
    assert.equal(r.events[0].outcome, 'booked');
    b.must('settings_set', { key: 'settlement.book_with_bank_line', value: 'breakdown' });
    assert.deepEqual(b.must('closing_get', { period: '2026' }).payoutSales, seen(1, 5000), JSON.stringify(other));
  }
});

test('a test and a day before the source\'s first are neither said nor held, and a payout is no open event', () => {
  const b = world(['2026-12-30']);
  const to = (/** @type {string} */ n) => ({ action: 'book', accountId: b.acc(n), taxCode: null });
  b.must('set_settlement_template', { ...SHOP, clearingAccountId: b.acc('1097'), kinds: { sale: to('3200'), bank_payout: to('1020'), bank_payout_summary: to('1020') } });
  feed(b, { id: 's-t', day: '2026-12-30', refs: { test: true } }, { id: 'p-t', kind: 'bank_payout', day: '2026-12-31', amount: '-30.00', net: '-30.00' }, { id: 'q-t', kind: 'bank_payout_summary', day: '2026-12-31', amount: '-30.00', net: '-30.00' });
  assert.deepEqual(b.must('closing_get', { period: '2026' }).payoutSales, seen(1, 5000));
  assert.equal(close(b).error, 'year_sales_wait_for_payout', 'nothing is held');
  b.must('set_settlement_source', { ...SHOP, baseUrl: 'https://laden.example', fromDate: '2026-12-31' });
  assert.equal(b.must('closing_get', { period: '2026' }).payoutSales, null);
  assert.equal(close(b).ok, true);
});

test('[INVARIANT] a payout of 0.00 over a year end inside a quarter books each sale in its own business year', () => {
  const b = book({ at: '2027-12-15', fiscalYearStart: '06-01' });
  const clearing = b.must('create_account', { number: '1097', name: 'Durchlaufkonto Laden', type: 'asset' }).accountId;
  const to = (/** @type {string} */ n) => ({ action: 'book', accountId: b.acc(n), taxCode: null });
  b.must('set_settlement_template', { ...SHOP, clearingAccountId: clearing, kinds: { sale: to('3200'), third_party_payout: to('6500') } });
  feed(b, { id: 's-1', day: '2027-05-30' }, { id: 's-2', day: '2027-06-02' }, { id: 't-1', kind: 'third_party_payout', day: '2027-07-03', amount: '-100.00', net: '-100.00' }, { id: 'p-1', kind: 'bank_payout', day: '2027-07-03', amount: '0.00', net: '0.00' });
  const [{ plan }] = b.must('settlement_open_payouts', {}).payouts;
  assert.deepEqual(plan.entries.map((/** @type {any} */ e) => [e.date, e.eventIds]).sort(), [['2027-05-30', ['s-1']], ['2027-06-02', ['s-2']], ['2027-07-03', ['t-1']]]);
});

test('one test among many open sales does not make the year slow', () => {
  const b = world([]);
  const many = Number(process.env.TILL_TEST_OPEN_SALES ?? 3000);
  feed(b, ...Array.from({ length: many }, (_, i) => ({ id: `m-${i}`, day: '2026-12-30' })));
  const ms = () => {
    const at = performance.now();
    assert.deepEqual(b.must('closing_get', { period: '2026' }).payoutSales, seen(many, many * 5000));
    return performance.now() - at;
  };
  // Held against the same book without a test, so a busy machine slows both.
  const without = Math.min(ms(), ms());
  feed(b, { id: 's-t', day: '2026-12-30', refs: { test: true } });
  const one = Math.min(ms(), ms());
  assert.ok(one < 2.5 * without + 200, `closing_get took ${Math.round(one)} ms with one test, ${Math.round(without)} ms without`);
});
