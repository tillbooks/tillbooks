// @ts-nocheck
/**
 * Critic probes, round 6: whom a payment's Skonto, loss or exchange difference is counted under (`settledFor`,
 * `src/core/settlement/turnover.ts`), in the summary, the bookings behind it and the chart. Invented data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { world, must } from './refund-world.mjs';

const YEAR = { from: '2026-01-01', to: '2026-12-31' };
function group(name, shared) {
  const w = world(name, shared);
  const branch = (label) => {
    const id = w.customer(label);
    w.c('contacts_set_head_office', { contactId: id, headOfficeId: w.kunde, headOfficePays: true });
    return id;
  };
  return { w, north: branch('Filiale Nord AG'), south: branch('Filiale Süd AG') };
}
const pay = (w, amountMinor, allocations, more = {}) => w.receive(w.kunde, amountMinor, { allocations, ...more }).paymentId;
const skonto = (documentId) => ({ documentId, amountMinor: 98000, skontoMinor: 2000 });
const rowOf = (w, paymentId, documentId) => w.read('get_payment', { paymentId }).payment.allocations.find((x) => x.targetId === documentId).id;
const release = (w, paymentId, documentId) => w.c('release_payment_allocation', { allocationId: rowOf(w, paymentId, documentId), intent: 'release_allocation' });

/** The turnover by customer, proven equal in the summary, the bookings behind each figure, and the chart. */
function figures(w) {
  const s = w.read('turnover_summary', YEAR);
  const total = s.totals.turnoverNetMinor;
  const books = w.db.prepare("SELECT COALESCE(SUM(l.base_credit_minor - l.base_debit_minor), 0) AS n FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id JOIN account a ON a.id = l.account_id WHERE e.workspace_id = ? AND e.status = 'posted' AND a.number GLOB '3[0-8]*'").get(w.workspaceId).n;
  assert.equal(total, books, 'the books');
  assert.equal(s.byCustomer.top.reduce((n, c) => n + c.turnoverNetMinor, s.byCustomer.rest.turnoverNetMinor), total, 'customers and the rest');
  assert.equal(s.bySource.reduce((n, c) => n + c.turnoverNetMinor, 0), total, 'sources');
  const chart = w.read('turnover_chart_data', { chart: { measure: 'turnover', groupBy: 'customer', top: 0 }, ...YEAR });
  const drawn = JSON.stringify(chart.categories);
  for (const c of s.byCustomer.top) {
    assert.equal(w.read('turnover_entries', { ...YEAR, customer: c.key }).totalMinor, c.turnoverNetMinor, `the bookings of ${c.name}`);
    assert.ok(drawn.includes(c.key), `${c.name} is drawn`);
  }
  assert.equal(w.read('turnover_entries', { ...YEAR, customer: 'rest' }).totalMinor, s.byCustomer.rest.turnoverNetMinor, 'the bookings of the rest');
  return { total, rest: s.byCustomer.rest.turnoverNetMinor, of: (id) => s.byCustomer.top.find((c) => c.key === `contact:${id}`)?.turnoverNetMinor, sources: Object.fromEntries(s.bySource.map((x) => [x.key, x.turnoverNetMinor])), chart };
}

test('several branches, one released, used again, the invoice of the other cancelled: the Skonto is never on a wrong branch', () => {
  const { w, north, south } = group('r6-branches');
  const a = w.invoice(north, 100000);
  const b = w.invoice(south, 100000);
  const p = pay(w, 148000, [skonto(a), { documentId: b, amountMinor: 50000 }]);
  let f = figures(w);
  assert.deepEqual([f.of(north), f.of(south), f.rest], [100000, 100000, -2000], 'both: nobody');
  release(w, p, b);
  f = figures(w);
  assert.deepEqual([f.of(north), f.of(south), f.rest], [98000, 100000, 0], 'released: the one that took it');
  w.c('allocate_payment', { paymentId: p, allocations: [{ documentId: b, amountMinor: 50000 }], intent: 'allocate_payment' });
  f = figures(w);
  assert.deepEqual([f.of(north), f.of(south), f.rest], [100000, 100000, -2000], 'assigned again: nobody');
  must(w.raw('transition_document', { documentId: b, to: 'cancelled' }), 'cancel');
  f = figures(w);
  assert.deepEqual([f.of(north), f.of(south) ?? 0, f.rest], [100000, 0, -2000], 'cancelled since: nobody, never the southern branch');
});

test('all released: a payment that took nothing off changes nobody\'s figure', () => {
  const { w, north, south } = group('r6-all-released');
  const [a, b] = [w.invoice(north, 100000), w.invoice(south, 100000)];
  const p = pay(w, 200000, [{ documentId: a, amountMinor: 100000 }, { documentId: b, amountMinor: 100000 }]);
  release(w, p, a);
  release(w, p, b);
  const f = figures(w);
  assert.deepEqual([f.of(north), f.of(south), f.rest], [100000, 100000, 0]);
});

test('an assignment that took a Skonto cannot be taken off, so no Skonto is left under the other branch', () => {
  const { w, north, south } = group('r6-skonto-stays');
  const [a, b] = [w.invoice(north, 100000), w.invoice(south, 100000)];
  const p = pay(w, 148000, [skonto(a), { documentId: b, amountMinor: 50000 }]);
  const res = w.raw('release_payment_allocation', { allocationId: rowOf(w, p, a), intent: 'release_allocation' });
  assert.deepEqual([res.ok, res.why], [false, 'skonto']);
});

test('a reversed payment for several branches, or one, leaves every customer where they were', () => {
  for (const both of [true, false]) {
    const { w, north, south } = group(`r6-reversed-${both}`);
    const [a, b] = [w.invoice(north, 100000), w.invoice(south, 100000)];
    const p = pay(w, both ? 148000 : 98000, both ? [skonto(a), { documentId: b, amountMinor: 50000 }] : [skonto(a)]);
    w.c('reverse_payment', { paymentId: p, date: '2026-12-03', intent: 'reverse_payment' });
    const f = figures(w);
    assert.deepEqual([f.of(north), f.of(south), f.rest, f.total], [100000, 100000, 0, 200000]);
  }
});

test('a customer and the duplicate merged into them are one: the Skonto keeps its name', () => {
  const w = world('r6-merged');
  const twin = w.customer('Atelier Lindental (Doppel)');
  w.c('contacts_set_head_office', { contactId: twin, headOfficeId: w.kunde, headOfficePays: true });
  const [a, b] = [w.invoice(w.kunde, 100000), w.invoice(twin, 100000)];
  pay(w, 198000, [skonto(a), { documentId: b, amountMinor: 100000 }]);
  assert.equal(figures(w).rest, -2000, 'two customers: nobody');
  must(w.raw('contacts_merge', { sourceId: twin, targetId: w.kunde, confirmed: true }), 'merge');
  const f = figures(w);
  assert.deepEqual([f.of(w.kunde), f.of(twin), f.rest], [198000, undefined, 0]);
});

test('an invoice without a customer beside one with a customer names nobody', () => {
  const { w, north, south } = group('r6-no-contact');
  const [a, b] = [w.invoice(north, 100000), w.invoice(south, 100000)];
  pay(w, 198000, [skonto(a), { documentId: b, amountMinor: 100000 }]);
  // No act leaves an issued invoice without a customer; an older book can hold one.
  w.db.exec('PRAGMA foreign_keys = OFF');
  w.db.prepare('UPDATE document SET contact_id = NULL WHERE id = ?').run(b);
  const f = figures(w);
  assert.deepEqual([f.of(north), f.rest], [100000, 98000]);
});

test('another book with the same acts counts for itself', () => {
  const one = group('r6-book-one');
  const two = group('r6-book-two', one.w);
  for (const { w, north, south } of [one, two]) {
    const [a, b] = [w.invoice(north, 100000), w.invoice(south, 100000)];
    if (w === one.w) pay(w, 98000, [skonto(a)]);
    else pay(w, 198000, [skonto(a), { documentId: b, amountMinor: 100000 }]);
  }
  assert.deepEqual([figures(one.w).of(one.north), figures(one.w).rest], [98000, 0]);
  assert.deepEqual([figures(two.w).of(two.north), figures(two.w).rest], [100000, -2000]);
});

test('a loss and an exchange difference follow the same rule: one customer is named, several are not', () => {
  for (const both of [false, true]) {
    const { w, north, south } = group(`r6-loss-${both}`);
    for (const [asOf, rate] of [['2026-12-01', '0.95'], ['2026-12-02', '0.90']]) w.c('record_exchange_rate', { baseCurrency: 'EUR', rate, asOf, source: 'manual', method: 'daily', provenance: 'probe' });
    const [a, b] = [w.invoice(north, 100000, { currency: 'EUR' }), w.invoice(south, 100000, { currency: 'EUR' })];
    const before = figures(w);
    pay(w, both ? 199500 : 99500, [{ documentId: a, amountMinor: 99500, writeOffMinor: 500 }, ...(both ? [{ documentId: b, amountMinor: 100000 }] : [])], { currency: 'EUR' });
    const f = figures(w);
    const taken = f.total - before.total;
    assert.ok(taken < 0, 'something was taken off the turnover');
    assert.deepEqual([f.of(north) - before.of(north), f.of(south) - before.of(south), f.rest], both ? [0, 0, taken] : [taken, 0, 0]);
  }
});

// SHOWS A DEFECT of the repair, not blocking: the source is certain (invoices), only the customer is not. Before it, this was `invoices`.
test('the Skonto of a payment for several branches still comes from invoices', () => {
  const { w, north, south } = group('r6-source');
  const [a, b] = [w.invoice(north, 100000), w.invoice(south, 100000)];
  pay(w, 198000, [skonto(a), { documentId: b, amountMinor: 100000 }]);
  assert.deepEqual(figures(w).sources, { invoices: 198000 });
});
