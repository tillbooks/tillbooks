// @ts-nocheck
/**
 * US-A40.5 (23.12.2026): a proposal drafts its runs WITH the Skonto it planned, and a Skonto the settlement refuses
 * for one bill is a named line, never a full payment and never the end of the other bills' runs. Through the public
 * verbs to the end (draft, file, paid), values asserted. Fixtures are synthetic by construction.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { sequenceIdGen } from '../../dist/core/ids.js';

const IBAN = 'CH93 0076 2011 6238 5295 7';

function book({ vat = { vatMethod: 'effektiv', vatAccounting: 'soll' }, currency = 'CHF' } = {}) {
  let now = '2026-09-14T09:00:00.000Z';
  const clock = { now: () => now };
  const store = new SqliteStore({ clock });
  const deps = { store, clock, ids: sequenceIdGen(), actor: 'studio' };
  const ws = getAction('create_workspace').run(deps, { name: 'Muster Probe GmbH', idempotencyKey: 'ws' }).workspaceId;
  let k = 0;
  const call = (name, input = {}) => getAction(name).run(deps, { workspaceId: ws, ...input });
  const w = (name, input = {}) => call(name, { idempotencyKey: `k${(k += 1)}`, ...input });
  const must = (name, input = {}) => {
    const r = w(name, input);
    assert.equal(r.ok, true, `${name}: ${JSON.stringify(r)}`);
    return r;
  };
  const acc = (number) => store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(ws, number).id;
  assert.equal(call('vat_seed_defaults').ok, true);
  assert.equal(call('set_vat_method', vat).ok, true);
  const bank = must('create_bank_account', { name: 'Kontokorrent', iban: IBAN, currency, ledgerAccountId: acc('1020') }).bankAccountId;
  must('post_entry', { date: '2026-09-01', source: 'manual', lines: [{ account: acc('1020'), debit: 90_000_000 }, { account: acc('2800'), credit: 90_000_000 }] });
  const vendor = (name, rateBp = 300) => {
    const id = must('create_contact', { partyRole: 'vendor', name }).contact.id;
    must('set_creditor_bank_profile', { vendorId: id, iban: IBAN });
    if (rateBp > 0) must('liquidity_skonto_set', { vendorId: id, rateBp, days: 10 });
    return id;
  };
  const bill = (vendorId, amountMinor, over = {}) =>
    must('record_expense', {
      vendorId, billDate: '2026-09-08', dueDate: '2026-10-08', amountMinor, amountIsGross: true, currency: 'CHF', taxCode: 'VST-M', expenseAccountId: acc('6500'), ...over,
    }).vendorBillId;
  const propose = (input = {}) => must('liquidity_plan_propose', { floorMinor: 0, ...input });
  const draft = (planId, input = {}) => w('liquidity_plan_draft_batches', { planId, bankAccountId: bank, ...input });
  const items = (batchId) => call('get_payment_batch', { batchId }).batch.items.map((i) => [i.vendorBillId, i.amountMinor, i.skontoMinor]);
  const balance = (number) =>
    store.db
      .prepare("SELECT COALESCE(SUM(l.debit_minor - l.credit_minor), 0) AS b FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id WHERE e.workspace_id = ? AND e.status = 'posted' AND l.account_id = ?")
      .get(ws, acc(number)).b;
  const rows = (table) => store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?`).get(ws).n;
  return { store, ws, call, w, must, acc, bank, vendor, bill, propose, draft, items, balance, rows, setDay: (d) => { now = `${d}T09:00:00.000Z`; } };
}

test('a planned Skonto is drafted, exported and paid: 2000 is empty, cost and Vorsteuer fall by the Skonto, a replay adds nothing', () => {
  const b = book();
  const v = b.vendor('Papier Muster AG');
  const plain = b.vendor('Klar Muster AG', 0);
  const one = b.bill(v, 216_200);
  const two = b.bill(v, 113_333);
  const three = b.bill(plain, 50_000, { dueDate: '2026-09-18' });
  const before = { cost: b.balance('6500'), tax: b.balance('1170') };
  const entries = b.rows('journal_entry');
  const p = b.propose();
  const line = p.plan.lines.find((l) => l.vendorBillId === one);
  assert.deepEqual([line.skontoMinor, line.cashMinor], [6_486, 209_714]);
  const d = b.draft(p.planId, { idempotencyKey: 'draft' });
  assert.equal(d.ok, true, JSON.stringify(d));
  assert.deepEqual(d.notDrafted, []);
  assert.equal(d.batches.length, 1);
  const { batchId, executionDate } = d.batches[0];
  assert.deepEqual(new Map(b.items(batchId).map(([id, ...rest]) => [id, rest])), new Map([[one, [209_714, 6_000]], [two, [109_933, 3_145]], [three, [50_000, 0]]]));
  assert.equal(d.batches[0].totalMinor, 209_714 + 109_933 + 50_000);
  assert.deepEqual([...d.batches[0].itemIds].sort(), [one, two, three].sort());
  assert.equal(b.rows('journal_entry'), entries, 'a draft books nothing');
  assert.deepEqual(b.draft(p.planId, { idempotencyKey: 'draft' }), d);
  assert.equal(b.rows('payment_batch'), 1);
  assert.equal(b.rows('payment_batch_item'), 3);

  b.must('generate_pain001', { batchId });
  b.setDay('2026-09-21');
  b.must('mark_batch_paid', { batchId, confirmation: true, valueDate: executionDate });
  assert.equal(b.balance('2000'), 0);
  assert.equal(b.balance('6500') - before.cost, -(6_000 + 3_145));
  assert.equal(b.balance('1170') - before.tax, -(486 + 255));
});

test('the net Skonto reaches the planned gross exactly, or with one Rappen more, whatever the amount and the rate', () => {
  const b = book();
  const ids = new Map();
  let n = 0;
  for (const taxCode of ['VST-M', 'none']) {
    const v = b.vendor(`Muster ${taxCode} AG`, 200);
    for (let amount = 9_950; amount <= 11_000; amount += 50) ids.set(b.bill(v, amount + (n += 1) % 7, { taxCode }), true);
  }
  const p = b.propose();
  const d = b.draft(p.planId);
  assert.equal(d.ok, true, JSON.stringify(d));
  assert.deepEqual(d.notDrafted, []);
  const paid = new Map(d.batches.flatMap((x) => b.items(x.batchId)).map(([id, amount, net]) => [id, { amount, net }]));
  assert.equal(paid.size, ids.size);
  for (const l of p.plan.lines) {
    const got = paid.get(l.vendorBillId);
    const less = l.cashMinor - got.amount;
    assert.ok(less === 0 || less === 1, `${l.vendorBillId}: planned ${l.cashMinor}, drafted ${got.amount}`);
    assert.ok(got.net > 0 && got.net <= l.skontoMinor);
  }
});

/** One bill whose Skonto is refused beside a good one: the good one is drafted, the other named with its cause. */
function beside(cause, options, make) {
  const b = book(options);
  const good = b.bill(b.vendor('Gut Muster AG'), 216_200);
  const bad = make(b);
  const p = b.propose();
  const planned = p.plan.lines.find((l) => l.vendorBillId === bad);
  assert.ok(planned.skontoMinor > 0, 'the plan takes the Skonto');
  const d = b.draft(p.planId);
  assert.equal(d.ok, true, JSON.stringify(d));
  assert.deepEqual(d.notDrafted, [{ vendorBillId: bad, payDate: planned.payDate, reason: 'skonto_refused', cause }]);
  assert.deepEqual(d.batches.flatMap((x) => b.items(x.batchId)), [[good, 209_714, 6_000]]);
  return b;
}

test('a supplier credit that leaves less than the Skonto: that bill is named, the other is paid', () => {
  beside('over_credit', {}, (b) => {
    // Under `apply` the run counts the credit itself (run-credits.test.mjs); this is the book that names it only.
    b.must('settings_set', { key: 'creditor_payments.open_credits', value: 'name' });
    const v = b.vendor('Kredit Muster AG');
    const id = b.bill(v, 216_200);
    const c = b.must('create_vendor_credit', { vendorId: v, correctsBillId: id, creditDate: '2026-09-10', amountMinor: 213_000, amountIsGross: true, taxCode: 'VST-M', expenseAccountId: b.acc('6500'), reason: 'Preis' });
    b.must('post_vendor_credit', { vendorCreditId: c.vendorCreditId });
    return id;
  });
});

test('a tax code whose Skonto is not modelled: named, the other is paid', () => {
  beside('skonto_on_this_tax_code_not_modelled', {}, (b) => {
    const code = b.store.db.prepare("SELECT code FROM tax_code WHERE workspace_id = ? AND kind IN ('acquisition', 'reverse_charge', 'acquisition_tax') ORDER BY code").get(b.ws).code;
    return b.bill(b.vendor('Bezug Muster AG'), 216_200, { taxCode: code });
  });
});

test('a bill of several VAT codes is drafted with its Skonto (D342, A48 US-A48.3)', () => {
  const b = book();
  const { vendorBillId } = b.must('record_expense', {
    vendorId: b.vendor('Gemischt Muster AG'), billDate: '2026-09-08', dueDate: '2026-10-08', currency: 'CHF', amountIsGross: true,
    lines: [{ amountMinor: 108_100, taxCode: 'VST-M', accountId: b.acc('6500') }, { amountMinor: 50_000, taxCode: 'none', accountId: b.acc('6500') }],
  });
  const p = b.propose();
  const line = p.plan.lines.find((l) => l.vendorBillId === vendorBillId);
  const d = b.draft(p.planId);
  assert.deepEqual(d.notDrafted, []);
  const [[id, amountMinor, net]] = d.batches.flatMap((x) => b.items(x.batchId));
  assert.deepEqual([id, amountMinor], [vendorBillId, 158_100 - line.skontoMinor], 'the transfer is smaller by the planned Skonto');
  // Two thirds of the net at 8.1 %, one third without VAT.
  assert.equal(line.skontoMinor - net, Math.round((net - Math.floor(net / 3)) * 0.081));
});

test('a locked pay month refuses every Skonto by name; a bill without one is drafted as before', () => {
  const b = book();
  const withSkonto = b.bill(b.vendor('Frist Muster AG'), 216_200);
  const plain = b.bill(b.vendor('Klar Muster AG', 0), 50_000, { dueDate: '2026-09-18' });
  b.must('lock_period', { period: '2026-09', kind: 'hard' });
  const p = b.propose();
  const d = b.draft(p.planId);
  assert.equal(d.ok, true, JSON.stringify(d));
  assert.deepEqual(d.notDrafted.map((x) => [x.vendorBillId, x.reason, x.cause]), [[withSkonto, 'skonto_refused', 'period_locked']]);
  assert.deepEqual(d.batches.flatMap((x) => b.items(x.batchId)), [[plain, 50_000, 0]]);
});

test('a EUR bill with an old rate: the only line is refused by name, and nothing is written', () => {
  const b = book({ currency: 'EUR' });
  b.must('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.94', asOf: '2026-09-01' });
  const id = b.bill(b.vendor('Euro Muster SE'), 100_000, { currency: 'EUR', taxCode: 'none' });
  b.must('liquidity_flow_set', { label: 'Einlage', direction: 'in', amountMinor: 500_000, currency: 'EUR', firstDate: '2026-09-15', recurrence: 'once', bankAccountId: b.bank });
  const p = b.propose({ currency: 'EUR', bankAccountIds: [b.bank] });
  const d = b.draft(p.planId);
  assert.equal(d.error, 'nothing_to_draft', JSON.stringify(d));
  assert.deepEqual(d.notDrafted.map((x) => [x.vendorBillId, x.reason, x.cause]), [[id, 'skonto_refused', 'needs_fx_rate']]);
  assert.equal(b.rows('payment_batch'), 0);
  assert.equal(b.call('liquidity_plan_get', { planId: p.planId }).plan.status, 'proposed');
});

test('a run\'s own refusal wins over the Skonto: a bill on hold is named so', () => {
  const b = book();
  const id = b.bill(b.vendor('Halt Muster AG'), 216_200);
  const p = b.propose();
  b.must('set_vendor_bill_hold', { vendorBillId: id, hold: true, reason: 'Ware fehlt' });
  const d = b.draft(p.planId);
  assert.deepEqual((d.notDrafted ?? []).map((x) => [x.reason, x.cause]), [['bill_on_hold', undefined]], JSON.stringify(d));
});

test('one date per bill: the item keeps the plan\'s date and its Skonto', () => {
  const b = book();
  b.must('settings_set', { key: 'creditor_payments.date_per_bill', value: 'on' });
  const id = b.bill(b.vendor('Datum Muster AG'), 216_200);
  const p = b.propose();
  const d = b.draft(p.planId);
  assert.equal(d.ok, true, JSON.stringify(d));
  assert.deepEqual(b.items(d.batches[0].batchId), [[id, 209_714, 6_000]]);
  const stored = b.store.db.prepare('SELECT execution_date FROM payment_batch_item WHERE batch_id = ?').get(d.batches[0].batchId);
  assert.equal(stored.execution_date ?? d.batches[0].executionDate, p.plan.lines[0].payDate);
});

test('a Saldosteuersatz book books no Vorsteuer: the Skonto is net, the transfer the same', () => {
  const b = book({ vat: { vatMethod: 'saldo', vatAccounting: 'soll', saldoRateBp: 620 } });
  const id = b.bill(b.vendor('Saldo Muster AG'), 216_200);
  const p = b.propose();
  const d = b.draft(p.planId);
  assert.equal(d.ok, true, JSON.stringify(d));
  assert.deepEqual(b.items(d.batches[0].batchId), [[id, 209_714, 6_486]]);
});

test('D342 (bills-skonto): a bill paid by hand at the second step leaves its Skonto, which the next plan never drafts', () => {
  const b = book();
  const v = b.vendor('Papier Muster AG', 0);
  b.must('liquidity_skonto_set', { vendorId: v, rateBp: 300, days: 3, secondRateBp: 200, secondDays: 14 });
  const id = b.bill(v, 108_100); // 08.09.: 3 % until 11.09., 2 % until 22.09.
  b.must('record_payment', { direction: 'outgoing', date: '2026-09-16', amountMinor: 105_938, bankAccountId: b.acc('1020'), intent: 'post_payment', allocations: [{ vendorBillId: id, amountMinor: 105_938 }] });
  b.setDay('2026-10-05');
  const plan = b.propose();
  assert.deepEqual(plan.plan.lines.filter((l) => l.vendorBillId === id).map((l) => [l.action, l.reason]), [['defer', 'skonto_remainder']]);
});

for (const [what, cause, arrange] of [
  ['a VAT code switched off after the bill', 'archived_tax_code', (b) => {
    b.must('vat_configure', { method: 'effektiv', timing: 'soll', registered: true });
    b.must('vat_code_deactivate', { code: 'VST-M' });
  }],
  ['a cost centre rule the bill does not meet', 'missing_cost_centre', (b) => {
    b.must('settings_set', { key: 'costing.account_rules', value: 'on' });
    b.must('settings_set', { key: 'costing.missing_axis', value: 'refuse' });
    b.must('account_axis_rule_set', { accountId: b.acc('6500'), rule: 'required' });
  }],
]) {
  test(`${what} refuses at the posting: that Skonto is named, the other bill's run is made and paid`, () => {
    const b = book();
    const withSkonto = b.bill(b.vendor('Papier Muster AG'), 216_200);
    const plain = b.bill(b.vendor('Klar Muster AG', 0), 50_000, { dueDate: '2026-09-18', taxCode: 'none', expenseAccountId: b.acc('6000') });
    arrange(b);
    const d = b.draft(b.propose().planId);
    assert.equal(d.ok, true, JSON.stringify(d));
    assert.deepEqual(d.notDrafted.map((x) => [x.vendorBillId, x.reason, x.cause]), [[withSkonto, 'skonto_refused', cause]]);
    assert.deepEqual(d.batches.flatMap((x) => b.items(x.batchId)), [[plain, 50_000, 0]]);
    const { batchId, executionDate } = d.batches[0];
    b.must('generate_pain001', { batchId });
    b.setDay('2026-09-21');
    b.must('mark_batch_paid', { batchId, confirmation: true, valueDate: executionDate });
    assert.equal(b.balance('2000'), -216_200);
  });
}

test('a run made by hand asks what its settlement asks too, and the rest of a run that loses a bill keeps its Skonto', () => {
  const b = book();
  const withSkonto = b.bill(b.vendor('Papier Muster AG'), 216_200);
  const plain = b.bill(b.vendor('Klar Muster AG', 0), 50_000, { dueDate: '2026-09-18', taxCode: 'none', expenseAccountId: b.acc('6000') });
  const items = [{ vendorBillId: withSkonto, skontoMinor: 6_000 }, { vendorBillId: plain }];
  const run = (executionDate = '2026-09-17') => b.w('create_payment_batch', { bankAccountId: b.bank, items, executionDate });
  const { batchId } = run();
  assert.deepEqual(b.items(batchId), [[withSkonto, 209_714, 6_000], [plain, 50_000, 0]]);
  b.must('vat_configure', { method: 'effektiv', timing: 'soll', registered: true });
  b.must('vat_code_deactivate', { code: 'VST-M' });
  const rest = b.must('remove_payment_batch_item', { batchId, vendorBillId: plain });
  assert.deepEqual(b.items(rest.batchId), [[withSkonto, 209_714, 6_000]], 'decided when the run was made: a bank report never fails on it');
  b.must('discard_payment_batch', { batchId: rest.batchId });
  const before = b.rows('payment_batch');
  assert.equal(run().error, 'archived_tax_code', 'refused before the bank pays, not after');
  assert.equal(b.rows('payment_batch'), before);
});

test('a EUR bill paid later than any rate known today is drafted, and settles at the rate of its day', () => {
  const b = book({ currency: 'EUR' });
  b.must('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.94', asOf: '2026-09-14' });
  const id = b.bill(b.vendor('Euro Muster SE'), 100_000, { currency: 'EUR', taxCode: 'none', billDate: '2026-09-14', dueDate: '2026-10-14' });
  b.must('liquidity_flow_set', { label: 'Einlage', direction: 'in', amountMinor: 500_000, currency: 'EUR', firstDate: '2026-09-15', recurrence: 'once', bankAccountId: b.bank });
  const d = b.draft(b.propose({ currency: 'EUR', bankAccountIds: [b.bank] }).planId);
  assert.equal(d.ok, true, JSON.stringify(d));
  assert.deepEqual(d.notDrafted, []);
  const { batchId, executionDate } = d.batches[0];
  assert.ok(executionDate > '2026-09-21', `more than seven days ahead: ${executionDate}`);
  assert.deepEqual(b.items(batchId), [[id, 97_000, 3_000]]);
  assert.equal(b.rows('exchange_rate'), 1, 'asking records no rate');
  b.must('generate_pain001', { batchId });
  assert.equal(b.w('mark_batch_paid', { batchId, confirmation: true, valueDate: executionDate }).error, 'needs_fx_rate', 'marked paid ahead of its day: no booking at a stand-in rate');
  b.setDay(executionDate);
  const paid = { batchId, confirmation: true, valueDate: executionDate };
  assert.equal(b.w('mark_batch_paid', paid).error, 'needs_fx_rate', 'the booking itself never uses the older rate');
  b.must('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.96', asOf: executionDate });
  b.must('mark_batch_paid', paid);
  const francs = b.store.db.prepare('SELECT SUM(base_debit_minor - base_credit_minor) AS n FROM journal_line WHERE account_id = ?').get(b.acc('2000')).n;
  assert.equal(francs, 0);
});

test('a bill that has its cost centre is drafted under a rule that asks for one', () => {
  const b = book();
  b.must('settings_set', { key: 'costing.account_rules', value: 'on' });
  b.must('settings_set', { key: 'costing.missing_axis', value: 'refuse' });
  b.must('update_account', { accountId: b.acc('6500'), costCenterAllowed: true });
  b.must('create_cost_center', { code: 'K1', name: 'Werkstatt' });
  const costCenterId = b.store.db.prepare('SELECT id FROM cost_center').get().id;
  const id = b.bill(b.vendor('Papier Muster AG'), 216_200, { costCenterId });
  b.must('account_axis_rule_set', { accountId: b.acc('6500'), rule: 'required' });
  const d = b.draft(b.propose().planId);
  assert.equal(d.ok, true, JSON.stringify(d));
  assert.deepEqual([d.notDrafted, b.items(d.batches[0].batchId)], [[], [[id, 209_714, 6_000]]]);
});

test('a month whose VAT return is filed is named so: opening it is not a way out', () => {
  const b = book();
  const id = b.bill(b.vendor('Frist Muster AG'), 216_200);
  b.bill(b.vendor('Klar Muster AG', 0), 50_000, { dueDate: '2026-09-18' });
  const p = b.propose();
  const lock = b.w('lock_period', { period: '2026-09', kind: 'hard' });
  assert.equal(lock.ok, true, JSON.stringify(lock));
  b.store.db.prepare("UPDATE period_lock SET reason = 'vat_filed' WHERE workspace_id = ?").run(b.ws);
  const d = b.draft(p.planId);
  assert.deepEqual((d.notDrafted ?? []).map((x) => [x.vendorBillId, x.cause]), [[id, 'vat_filed']], JSON.stringify(d));
});

// --- US-A18.24 in a plan: the credit notes count when the runs are made ------------------------------------------------

const creditOf = (b, vendorId, amountMinor, over = {}) => {
  const id = b.must('create_vendor_credit', { vendorId, creditDate: '2026-09-10', amountMinor, amountIsGross: true, taxCode: 'VST-M', expenseAccountId: b.acc('6500'), vendorReference: 'GS-1', ...over }).vendorCreditId;
  b.must('post_vendor_credit', { vendorCreditId: id });
  return id;
};
const setOffsOf = (b, batchId) => b.call('get_payment_batch', { batchId }).batch.setOffs.map((s) => [s.vendorCreditId, s.vendorBillId, s.amountMinor]);
const openOf = (b, vendorBillId) => b.call('get_vendor_bill', { vendorBillId }).vendorBill.openMinor;

test('a day whose bills a credit covers makes no run and keeps that part of the credit; the next day takes only the rest', () => {
  const b = book();
  const v = b.vendor('Kredit Muster AG', 0);
  const [first, later] = [b.bill(v, 10_000, { dueDate: '2026-09-18' }), b.bill(v, 216_200, { dueDate: '2026-10-08' })];
  const c = creditOf(b, v, 13_000);
  const p = b.propose();
  assert.equal(new Set(p.plan.lines.map((l) => l.payDate)).size, 2, 'the plan pays on two days');
  const d = b.draft(p.planId, { idempotencyKey: 'draft' });
  assert.equal(d.ok, true, JSON.stringify(d));
  assert.deepEqual(d.notDrafted.map((x) => [x.vendorBillId, x.reason]), [[first, 'covered_by_credit']]);
  assert.equal(d.batches.length, 1);
  const { batchId, totalMinor } = d.batches[0];
  assert.deepEqual([setOffsOf(b, batchId), b.items(batchId), totalMinor], [[[c, later, 3_000]], [[later, 213_200, 0]], 213_200]);
  // What was kept is still there for the bill it covers: a person sets it off by hand.
  assert.equal(openOf(b, first), 10_000);
  b.must('apply_vendor_credit', { vendorCreditId: c, applications: [{ vendorBillId: first, amountMinor: 10_000 }] });
  assert.equal(openOf(b, first), 0);
  const rows = b.rows('vendor_credit_application');
  assert.deepEqual(b.draft(p.planId, { idempotencyKey: 'draft' }).batches, d.batches);
  assert.equal(b.rows('vendor_credit_application'), rows);
});

test('one day, one supplier: a bill covered whole belongs to the run, the read-back counts its set-offs, and every bill covered drafts nothing', () => {
  const b = book();
  const v = b.vendor('Kredit Muster AG', 0);
  const [one, two] = [b.bill(v, 10_000), b.bill(v, 50_000)];
  const c = creditOf(b, v, 13_000);
  const d = b.draft(b.propose().planId);
  assert.equal(d.ok, true, JSON.stringify(d));
  assert.deepEqual([d.batches[0].coveredBillIds, d.batches[0].itemCount, d.batches[0].totalMinor], [[one], 1, 47_000]);
  assert.deepEqual(new Set(setOffsOf(b, d.batches[0].batchId).map(String)), new Set([String([c, one, 10_000]), String([c, two, 3_000])]));

  const all = book();
  const u = all.vendor('Kredit Muster AG', 0);
  const only = all.bill(u, 10_000);
  creditOf(all, u, 10_000);
  const none = all.draft(all.propose().planId);
  assert.equal(none.error, 'nothing_to_draft');
  assert.deepEqual(none.notDrafted.map((x) => [x.vendorBillId, x.reason]), [[only, 'covered_by_credit']]);
  assert.deepEqual([all.rows('payment_batch'), all.rows('vendor_credit_application')], [0, 0]);
});

test('the plan reckons the Skonto on the bill less the credit that names it, as the run does; another credit does not lower it', () => {
  for (const [naming, planned] of [[true, 3_243], [false, 6_486]]) {
    const b = book();
    const v = b.vendor('Kredit Muster AG');
    const id = b.bill(v, 216_200);
    creditOf(b, v, 108_100, naming ? { correctsBillId: id, reason: 'Preis' } : {});
    const p = b.propose();
    assert.equal(p.plan.lines[0].skontoMinor, planned, `named ${naming}`);
    const d = b.draft(p.planId);
    assert.deepEqual([d.ok, d.notDrafted], [true, []], JSON.stringify(d));
    assert.deepEqual(b.items(d.batches[0].batchId), [[id, 216_200 - 108_100 - planned, planned / 1.081]]);
  }
});

test('two Skonto steps (D342) are both reckoned on the bill less the credit that names it, and the run takes what was planned', () => {
  // 08.09.: 3 % until 11.09. (gone today), 2 % until 22.09.; on 14.09. the second step is left: 2 % of 1'081.00.
  const b = book();
  const v = b.vendor('Kredit Muster AG', 0);
  b.must('liquidity_skonto_set', { vendorId: v, rateBp: 300, days: 3, secondRateBp: 200, secondDays: 14 });
  const id = b.bill(v, 216_200);
  creditOf(b, v, 108_100, { correctsBillId: id, reason: 'Preis' });
  const p = b.propose();
  assert.deepEqual(p.plan.lines.map((l) => [l.action, l.skontoMinor]), [['pay', 2_162]]);
  const d = b.draft(p.planId);
  assert.deepEqual([d.ok, d.notDrafted], [true, []], JSON.stringify(d));
  assert.deepEqual(b.items(d.batches[0].batchId), [[id, 105_938, 2_000]]);
  // A second step written after the proposal makes it stale, and so does the credit.
  const x = book();
  const u = x.vendor('Kredit Muster AG', 200);
  const other = x.bill(u, 216_200);
  creditOf(x, u, 108_100, { correctsBillId: other, reason: 'Preis' });
  const before = x.propose();
  x.must('liquidity_skonto_set', { vendorId: u, rateBp: 200, days: 10, secondRateBp: 100, secondDays: 20 });
  assert.equal(x.draft(before.planId).error, 'stale_plan');
});

test('a bill due in parts keeps its part in a plan with credits: the part is paid as agreed, the credit goes to the other bill or stays and is named', () => {
  for (const second of [true, false]) {
    const b = book();
    b.must('settings_set', { key: 'bills.parts', value: 'on' });
    const v = b.vendor('Kredit Muster AG', 0);
    const parts = b.bill(v, 108_100, { dueDate: '2026-09-18' });
    b.must('set_vendor_bill_parts', { vendorBillId: parts, parts: [{ dueDate: '2026-09-18', amountMinor: 40_000 }, { dueDate: '2026-10-30', amountMinor: 68_100 }] });
    const plain = second ? b.bill(v, 50_000, { dueDate: '2026-09-18' }) : null;
    const c = creditOf(b, v, 13_000);
    const d = b.draft(b.propose().planId);
    assert.deepEqual([d.ok, d.notDrafted], [true, []], JSON.stringify(d));
    assert.equal(d.batches.length, 1);
    const { batchId } = d.batches[0];
    assert.deepEqual(new Map(b.items(batchId).map(([id, amount]) => [id, amount])), new Map([[parts, 40_000], ...(plain === null ? [] : [[plain, 37_000]])]));
    assert.deepEqual(setOffsOf(b, batchId), plain === null ? [] : [[c, plain, 13_000]]);
    const left = b.call('get_payment_batch', { batchId }).batch.openCreditNotes ?? [];
    assert.deepEqual(left.map((n) => [n.vendorCreditId, n.openMinor, n.reason]), plain === null ? [[c, 13_000, 'amount_typed']] : []);
    // Paid, the later part is what is left of the bill.
    b.must('generate_pain001', { batchId });
    b.setDay('2026-09-21');
    b.must('mark_batch_paid', { batchId, confirmation: true, valueDate: d.batches[0].executionDate });
    assert.equal(openOf(b, parts), 68_100);
    assert.equal(b.call('list_vendor_bills', {}).reconciled, true);
  }
});

test('a credit that moved after the proposal makes the plan stale; under name it does not count at all', () => {
  const b = book();
  const v = b.vendor('Kredit Muster AG', 0);
  const id = b.bill(v, 50_000);
  const stale = b.propose();
  creditOf(b, v, 5_000);
  assert.equal(b.draft(stale.planId).error, 'stale_plan');
  assert.equal(b.rows('payment_batch'), 0);
  b.must('settings_set', { key: 'creditor_payments.open_credits', value: 'name' });
  const named = b.propose();
  creditOf(b, v, 700);
  const d = b.draft(named.planId);
  assert.equal(d.ok, true, JSON.stringify(d));
  assert.deepEqual(b.items(d.batches[0].batchId), [[id, 50_000, 0]]);
});
