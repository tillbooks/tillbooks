// @ts-nocheck
/**
 * The non-author critic on orders over a change of the VAT method (25.12.2026, `docs/specs/critic/A05-vat-method-change-critic.md`,
 * «Eighteenth look» and «Nineteenth look»): what `order-over-vat-change.test.mjs` leaves without a test, the findings R1 and R2, repaired since, and S1 as `todo`. Invented figures only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { fixedClock } from '../../dist/core/clock.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { must } from '../settlement/support.mjs';

const EFF = { method: 'effektiv', timing: 'soll', registered: true };
const NONE = { method: 'none', timing: 'soll', registered: false };
let n = 0;
const key = () => `coovc-${(n += 1)}`;

function book(from, to, settings = {}) {
  const deps = freshDeps();
  deps.actor = 'studio';
  const b = { deps, at: (day) => (deps.clock = fixedClock(`${day}T09:00:00.000Z`)) };
  b.at('2026-12-05');
  b.workspaceId = mintWorkspace(deps, 'Muster Velos GmbH', key()).workspaceId;
  b.run = (name, input = {}) => getAction(name).run(deps, { workspaceId: b.workspaceId, idempotencyKey: key(), ...input });
  b.must = (name, input) => must(b.run(name, input), name);
  b.rows = (sql) => deps.store.db.prepare(sql).all(b.workspaceId);
  b.acc = (number) => b.rows(`SELECT id FROM account WHERE workspace_id = ? AND number = '${number}'`)[0].id;
  b.moved = (number) => b.rows(`SELECT COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) AS v FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id JOIN account a ON a.id = l.account_id WHERE e.workspace_id = ? AND a.number = '${number}'`)[0].v;
  // To the Rappen: no tolerance.
  for (const [k, value] of Object.entries({ 'purchasing.match_tolerance_floor_rappen': 0, 'purchasing.match_tolerance_bp': 0, ...settings })) b.must('settings_set', { key: k, value });
  b.must('vat_configure', from);
  if (to !== null) b.must('vat_configure', { ...to, methodChange: { validFrom: '2027-01-01' } });
  return b;
}

function order(b, lines, extra = {}) {
  const vendorId = b.must('create_contact', { partyRole: 'vendor', name: 'Holz Muster AG', address: { line1: 'Weg 1', zip: '8000', city: 'Musterort', country: 'CH' } }).contact.id;
  const poId = b.must('po_upsert', { supplierContactId: vendorId, lines, ...extra }).po.id;
  b.must('po_send', { poId });
  const locationId = b.must('stock_location_upsert', { name: 'Lager' }).location.id;
  const ids = b.rows('SELECT id FROM po_line WHERE workspace_id = ? ORDER BY rowid').map((r) => r.id);
  return {
    poId,
    receive: (day, qtys) => {
      b.at(day);
      b.must('receipt_record', { poId, locationId, lines: qtys.map((qty, i) => ({ poLineId: ids[i], qty })).filter((l) => l.qty > 0) });
    },
    draft: (day) => {
      b.at(day);
      return b.must('po_bill_draft', { poId, billDate: day }).bills;
    },
    status: () => b.rows('SELECT status FROM purchase_order WHERE workspace_id = ?')[0].status,
  };
}
const line = (qty, unitPriceRappen, more = {}) => ({ description: 'Holz', qty, unitPriceRappen, taxCode: 'VST-M', ...more });
const said = (bills) => bills.map((x) => [x.taxCode, x.netMinor, x.supplyDate]);
const match = (b, x) => {
  const e = b.must('match_three_way_evaluate', { billId: x.vendorBillId }).evaluation;
  return [e.status, e.totalExpectedMinor, e.totalBilledMinor];
};

test('the VAT that is cost is spread over the accounts of the items, to the Rappen', () => {
  const b = book(EFF, NONE);
  const item = (name, account) => b.must('create_item', { name, kind: 'service', unit: 'piece', defaultUnitPriceMinor: 0, expenseAccountId: b.acc(account) }).item.id;
  const [glue, paint] = [item('Leim', '4000'), item('Lack', '4400')];
  const o = order(b, [line(2, 1003, { itemId: glue }), line(1, 1003, { itemId: paint })]);
  o.receive('2027-01-05', [2, 1]);
  const bills = o.draft('2027-01-08');
  // 30.09 and 2.44 of VAT.
  assert.deepEqual(said(bills), [['none', 3253, '2027-01-05']]);
  assert.deepEqual(match(b, bills[0]), ['matched', 3253, 3253]);
  b.must('post_vendor_bill', { vendorBillId: bills[0].vendorBillId });
  assert.deepEqual([b.moved('4000'), b.moved('4400'), b.moved('2000')], [2169, 1084, -3253]);
});

test('an order in EUR: the match compares the amount in EUR with the VAT in it', () => {
  const b = book(EFF, NONE);
  for (const [rate, asOf] of [['0.9500', '2026-12-04'], ['0.9300', '2026-12-19'], ['0.9100', '2027-01-04']]) b.must('record_exchange_rate', { baseCurrency: 'EUR', rate, asOf });
  const o = order(b, [line(3, 3335)], { currency: 'EUR' });
  o.receive('2026-12-20', [1]);
  o.receive('2027-01-05', [2]);
  const bills = o.draft('2027-01-08');
  assert.deepEqual(said(bills), [['VST-M', 3335, '2026-12-20'], ['none', 7210, '2027-01-05']]);
  assert.deepEqual(bills.map((x) => match(b, x)), [['matched', 3335, 3335], ['matched', 7210, 7210]]);
});

for (const [name, from, to, said1] of [['enters', NONE, EFF, ['none', 10810]], ['leaves', EFF, NONE, ['VST-M', 10000]]]) {
  test(`a book that ${name}: a draft voided and made again is the same draft, and the order closes`, () => {
    const b = book(from, to);
    const o = order(b, [line(2, 10000)]);
    o.receive('2026-12-20', [1]);
    o.receive('2027-01-05', [1]);
    const [first, second] = o.draft('2027-01-08');
    b.must('void_vendor_bill', { vendorBillId: first.vendorBillId, reason: 'neu' });
    const again = o.draft('2027-01-09');
    assert.deepEqual(said(again), [[...said1, '2026-12-20']]);
    for (const x of [second, ...again]) {
      assert.equal(match(b, x)[0], 'matched');
      b.must('match_three_way_create', { billId: x.vendorBillId });
      b.must('post_vendor_bill', { vendorBillId: x.vendorBillId });
    }
    assert.deepEqual([b.moved('1170'), b.moved('2000'), o.status()], [810, -21620, 'closed']);
  });
}

test('R1: a book that enters, billed in December for what was ordered, delivered in January: the match expects the bill TILL drafted', () => {
  const b = book(NONE, EFF, { 'purchasing.bill_control': 'ordered', 'purchasing.match_tolerance_bp': 200 });
  const o = order(b, [line(2, 10000)]);
  const [bill] = o.draft('2026-12-10');
  assert.deepEqual(match(b, bill), ['matched', 21620, 21620]);
  b.must('post_vendor_bill', { vendorBillId: bill.vendorBillId });
  o.receive('2027-01-05', [2]);
  assert.deepEqual(match(b, bill), ['matched', 21620, 21620]);
});

for (const [name, from, to] of [['enters', NONE, EFF], ['leaves', EFF, NONE]]) {
  test(`R2: a book that ${name}: a free sample delivered on the other side of the change does not keep the order open`, () => {
    const b = book(from, to);
    const o = order(b, [line(2, 10000), line(1, 0)]);
    o.receive('2026-12-20', [0, 1]);
    o.receive('2027-01-05', [2, 0]);
    for (const x of o.draft('2027-01-08')) {
      b.must('match_three_way_create', { billId: x.vendorBillId });
      b.must('post_vendor_bill', { vendorBillId: x.vendorBillId });
    }
    assert.equal(o.status(), 'closed');
  });
}

for (const [name, from, to, bills, vat] of [
  ['enters', NONE, EFF, [['VST-M', 3335, '2027-01-05'], ['none', 10815, '2026-12-28']], 270],
  ['leaves', EFF, NONE, [['none', 3605, '2027-01-05'], ['VST-M', 10005, '2026-12-28']], 810],
]) {
  test(`a book that ${name}, billed for what was ordered: goods before and after the draft keep the bills TILL made, to the Rappen`, () => {
    const b = book(from, to, { 'purchasing.bill_control': 'ordered' });
    const o = order(b, [line(4, 3335)]);
    o.receive('2027-01-05', [1]);
    b.at('2027-01-06');
    const made = b.must('po_bill_draft', { poId: o.poId, billDate: '2026-12-28' }).bills;
    assert.deepEqual(said(made), bills);
    for (const [day, qty] of [['2027-01-09', 2], ['2027-01-12', 1]]) {
      o.receive(day, [qty]);
      assert.deepEqual(made.map((x) => match(b, x)), bills.map(([, amount]) => ['matched', amount, amount]));
    }
    for (const x of made) {
      b.must('match_three_way_create', { billId: x.vendorBillId });
      b.must('post_vendor_bill', { vendorBillId: x.vendorBillId });
    }
    assert.deepEqual([b.moved('1170'), b.moved('2000'), o.status()], [vat, -14420, 'closed']);
  });
}

test('S1: a free sample from before the change on a bill without VAT raises no VAT flag', { todo: 'S1' }, () => {
  const b = book(EFF, NONE);
  const o = order(b, [line(2, 10000), line(1, 0)]);
  o.receive('2026-12-20', [0, 1]);
  o.receive('2027-01-05', [2, 0]);
  const [bill] = o.draft('2027-01-08');
  assert.deepEqual(match(b, bill), ['matched', 21620, 21620]);
  assert.equal(b.must('match_three_way_evaluate', { billId: bill.vendorBillId }).evaluation.vat.status, 'ok');
});
