// @ts-nocheck
/**
 * An order on one side of a change of the VAT method, its delivery or its bill on the other (`docs/planning/vat-day-design.md`, part 2):
 * code and money of each delivery go together, and the three-way match expects what the draft bills. Invented figures only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { fixedClock } from '../../dist/core/clock.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { must } from '../settlement/support.mjs';

const EFF = { method: 'effektiv', timing: 'soll', registered: true };
const NONE = { method: 'none', timing: 'soll', registered: false };
const SALDO = { method: 'saldo', timing: 'soll', registered: true, saldoRates: [{ rateBp: 620 }], saldoActivities: [{ activityId: 'laden', name: 'Laden', rateBp: 620, accounts: ['3200', '3400'] }] };
let n = 0;
const key = () => `oovc-${(n += 1)}`;

function book(from, to) {
  const deps = freshDeps();
  deps.actor = 'studio';
  const b = { deps, at: (day) => (deps.clock = fixedClock(`${day}T09:00:00.000Z`)) };
  b.at('2026-12-05');
  b.workspaceId = mintWorkspace(deps, 'Muster Velos GmbH', key()).workspaceId;
  b.run = (name, input = {}) => getAction(name).run(deps, { workspaceId: b.workspaceId, idempotencyKey: key(), ...input });
  b.must = (name, input) => must(b.run(name, input), name);
  b.rows = (sql) => deps.store.db.prepare(sql).all(b.workspaceId);
  b.acc = (number) => b.rows(`SELECT id FROM account WHERE workspace_id = ? AND number = '${number}'`)[0].id;
  b.must('vat_configure', from);
  if (to !== undefined) b.must('vat_configure', { ...to, methodChange: { validFrom: '2027-01-01' } });
  b.moved = (number) => b.rows(`SELECT COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) AS v FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id JOIN account a ON a.id = l.account_id WHERE e.workspace_id = ? AND a.number = '${number}'`)[0].v;
  return b;
}

/** An order placed on 05.12.2026; `lines` as `po_upsert` takes them. */
function order(b, lines, vendor = { name: 'Holz Muster AG', address: { line1: 'Weg 1', zip: '8000', city: 'Musterort', country: 'CH' } }) {
  const vendorId = b.must('create_contact', { partyRole: 'vendor', ...vendor }).contact.id;
  const poId = b.must('po_upsert', { supplierContactId: vendorId, lines }).po.id;
  b.must('po_send', { poId });
  const locationId = b.must('stock_location_upsert', { name: 'Lager' }).location.id;
  const ids = b.rows('SELECT id FROM po_line WHERE workspace_id = ? ORDER BY rowid').map((r) => r.id);
  return {
    poId,
    vendorId,
    receive: (day, qtys) => {
      b.at(day);
      return b.must('receipt_record', { poId, locationId, lines: qtys.map((qty, i) => ({ poLineId: ids[i], qty })).filter((l) => l.qty > 0) });
    },
    draft: (day, extra = {}) => {
      b.at(day);
      return b.must('po_bill_draft', { poId, billDate: day, expenseAccountId: b.acc('4400'), ...extra }).bills;
    },
  };
}
const LINE = { description: 'Holz', qty: 2, unitPriceRappen: 10000, taxCode: 'VST-M' };
const said = (bills) => bills.map((x) => [x.taxCode, x.netMinor, x.supplyDate]);
const match = (b, billId) => {
  const e = b.must('match_three_way_evaluate', { billId }).evaluation;
  return [e.status, e.totalExpectedMinor, e.totalBilledMinor, e.vat.status];
};

for (const [name, from, to, december, january] of [
  ['enters', NONE, EFF, ['none', 10810], ['VST-M', 10000]],
  ['leaves', EFF, NONE, ['VST-M', 10000], ['none', 10810]],
]) {
  test(`a book that ${name}: a delivery on each side is a bill on each side, and the match expects both`, () => {
    const b = book(from, to);
    const o = order(b, [LINE]);
    o.receive('2026-12-20', [1]);
    o.receive('2027-01-05', [1]);
    const bills = o.draft('2027-01-08');
    assert.deepEqual(said(bills), [[...december, '2026-12-20'], [...january, '2027-01-05']]);
    assert.deepEqual(bills.map((x) => match(b, x.vendorBillId)), bills.map((x) => ['matched', x.netMinor, x.netMinor, 'ok']));
    bills.forEach((x) => b.must('post_vendor_bill', { vendorBillId: x.vendorBillId }));
    assert.deepEqual([b.moved('1170'), b.moved('4400'), 0 - b.moved('2000')], [810, 20810, 21620]);
    assert.equal(b.run('po_bill_draft', { poId: o.poId, billDate: '2027-01-08' }).error, 'nothing_received');
  });
}

test('effektiv to Saldo: the December delivery keeps its deduction, the January one has none', () => {
  const b = book(EFF, SALDO);
  const o = order(b, [LINE]);
  o.receive('2026-12-20', [1]);
  o.receive('2027-01-05', [1]);
  const bills = o.draft('2027-01-08');
  assert.deepEqual(said(bills), [['VST-M', 10000, '2026-12-20'], ['VST-M', 10000, '2027-01-05']]);
  bills.forEach((x) => b.must('post_vendor_bill', { vendorBillId: x.vendorBillId }));
  assert.deepEqual([b.moved('1170'), 0 - b.moved('2000')], [810, 21620]);
});

test('one delivery in December, billed in January: one draft with the day of the delivery, also when TILL bills what was ordered', () => {
  for (const control of ['received', 'ordered']) {
    const b = book(EFF, NONE);
    b.must('settings_set', { key: 'purchasing.bill_control', value: control });
    const o = order(b, [LINE]);
    o.receive('2026-12-20', [2]);
    assert.deepEqual(said(o.draft('2027-01-08')), [['VST-M', 20000, '2026-12-20']], control);
  }
});

test('the VAT that is cost is rounded once per bill and the match agrees to the Rappen', () => {
  const b = book(EFF, NONE);
  const odd = { qty: 1, unitPriceRappen: 1003, taxCode: 'VST-M' };
  const o = order(b, [{ ...odd, description: 'Leim' }, { ...odd, description: 'Lack' }, { ...odd, description: 'Papier' }]);
  o.receive('2027-01-05', [1, 1, 1]);
  const [bill, ...more] = o.draft('2027-01-08', { expenseAccountId: undefined });
  // 30.09 and 8.1 % of it, 2.44: 32.53. Line by line it would be 32.52.
  assert.deepEqual([bill.taxCode, bill.netMinor, more], ['none', 3253, []]);
  b.must('settings_set', { key: 'purchasing.match_tolerance_floor_rappen', value: 0 });
  assert.deepEqual(match(b, bill.vendorBillId), ['matched', 3253, 3253, 'ok']);
  b.must('post_vendor_bill', { vendorBillId: bill.vendorBillId });
  assert.equal(0 - b.moved('2000'), 3253);
  assert.equal(b.moved('4000'), 3253);
});

test('a bill typed by hand without VAT is compared with the net and the VAT too, one with VST-M with the net', () => {
  for (const [taxCode, amountMinor] of [['none', 21620], ['VST-M', 20000]]) {
    const b = book(EFF, NONE);
    const o = order(b, [LINE]);
    o.receive('2027-01-05', [2]);
    const { vendorBillId } = b.must('create_vendor_bill', { vendorId: o.vendorId, billDate: '2027-01-08', supplyDate: '2027-01-05', currency: 'CHF', amountMinor, amountIsGross: false, taxCode, expenseAccountId: b.acc('4400') });
    const e = b.must('match_three_way_evaluate', { billId: vendorBillId, poId: o.poId }).evaluation;
    assert.deepEqual([e.status, e.totalExpectedMinor], ['matched', amountMinor], taxCode);
  }
});

test('a service from abroad on a day without a method: none at the net, because that supplier charges no Swiss VAT', () => {
  const b = book(EFF, NONE);
  const o = order(b, [{ ...LINE, taxCode: 'BEZUG' }], { name: 'Muster Software GmbH', address: { line1: 'Weg 2', zip: '10115', city: 'Berlin', country: 'DE' } });
  o.receive('2027-01-05', [2]);
  const bills = o.draft('2027-01-08');
  assert.deepEqual(said(bills), [['none', 20000, '2027-01-05']]);
  assert.deepEqual(match(b, bills[0].vendorBillId).slice(0, 3), ['matched', 20000, 20000]);
});

test('one method throughout, or never one: the code and the net of the order, one draft with the last delivery', () => {
  // A book that never had a method holds no VST-M at all: its order lines carry no code.
  for (const [method, taxCode] of [[EFF, 'VST-M'], [NONE, null], [SALDO, 'VST-M']]) {
    const b = book(method);
    const { taxCode: _code, ...bare } = LINE;
    const o = order(b, [taxCode === null ? bare : LINE]);
    o.receive('2026-12-20', [1]);
    o.receive('2027-01-05', [1]);
    const bills = o.draft('2027-01-08');
    assert.deepEqual(said(bills), [[taxCode, 20000, '2027-01-05']], method.method);
    assert.deepEqual(match(b, bills[0].vendorBillId), ['matched', 20000, 20000, 'ok'], method.method);
  }
});

test('leaving, recorded in advance: an order line without a code is still asked for one until the change', () => {
  const b = book(EFF, NONE);
  const vendorId = b.must('create_contact', { partyRole: 'vendor', name: 'Holz Muster AG' }).contact.id;
  const line = { description: 'Holz', qty: 1, unitPriceRappen: 10000 };
  assert.equal(b.run('po_upsert', { supplierContactId: vendorId, lines: [line] }).error, 'tax_code_required');
  b.at('2027-01-05');
  b.must('po_upsert', { supplierContactId: vendorId, lines: [line] });
});

for (const [name, from, to, codes] of [['leaves', EFF, NONE, ['VST-M', 'none']], ['enters', NONE, EFF, ['none', 'VST-M']], ['has one method', EFF, undefined, ['VST-M', 'VST-M']]]) {
  test(`a recurring supplier bill in a book that ${name}: each period by its own day, the amount to pay the same`, () => {
    const b = book(from, to);
    const vendorId = b.must('create_contact', { partyRole: 'vendor', name: 'Muster Immobilien AG' }).contact.id;
    b.must('create_bill_series', { vendorId, title: 'Miete', amountMinor: 108100, taxCode: 'VST-M', expenseAccountId: b.acc('6000'), cadence: 'monthly', startDate: '2026-12-15' });
    for (const day of ['2026-12-15', '2027-01-15']) {
      b.at(day);
      b.must('run_due_bill_series');
    }
    assert.deepEqual(b.rows('SELECT tax_code AS c, gross_minor AS g FROM vendor_bill WHERE workspace_id = ? ORDER BY bill_date').map((r) => [r.c, r.g]), codes.map((c) => [c, 108100]));
  });
}
