// @ts-nocheck
/**
 * D342 point 9 (bills-parts, A17 US-A17.36) in forecast, plan, run, statement and export: the part due is what is paid
 * now, each later part stands on its own day, and a run leaves exactly what it does not pay. Through the public verbs,
 * values asserted. Fixtures are synthetic by construction.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { sequenceIdGen } from '../../dist/core/ids.js';

const IBAN = 'CH93 0076 2011 6238 5295 7';

/** One bill of 1'081.00, due 400.00 on 31.07. and 681.00 on 31.08.; the bank holds 1'000.00. */
function world() {
  const clock = { now: () => '2026-07-01T09:00:00.000Z' };
  const store = new SqliteStore({ clock });
  const deps = { store, clock, ids: sequenceIdGen(), actor: 'studio' };
  const ws = getAction('create_workspace').run(deps, { name: 'Muster Probe GmbH', idempotencyKey: 'ws' }).workspaceId;
  let k = 0;
  const w = (name, input = {}) => getAction(name).run(deps, { workspaceId: ws, idempotencyKey: `k${(k += 1)}`, ...input });
  const must = (name, input = {}) => {
    const r = w(name, input);
    assert.equal(r.ok, true, `${name}: ${JSON.stringify(r)}`);
    return r;
  };
  const acc = (number) => store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(ws, number).id;
  const read = (name, input = {}) => getAction(name).run(deps, { workspaceId: ws, ...input });
  assert.equal(read('vat_seed_defaults').ok, true);
  assert.equal(read('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' }).ok, true);
  for (const [key, value] of [['bills.parts', 'on'], ['bills.skonto_part_payment', 'pro_rata']]) must('settings_set', { key, value });
  const bankAccountId = must('create_bank_account', { name: 'Kontokorrent', iban: IBAN, currency: 'CHF', ledgerAccountId: acc('1020') }).bankAccountId;
  must('post_entry', { date: '2026-06-01', source: 'manual', lines: [{ account: acc('1020'), debit: 100_000 }, { account: acc('2800'), credit: 100_000 }] });
  const vendorId = must('create_contact', { partyRole: 'vendor', name: 'Papier Lindental' }).contact.id;
  must('set_creditor_bank_profile', { vendorId, iban: IBAN });
  const billId = must('record_expense', { vendorId, billDate: '2026-07-01', dueDate: '2026-07-15', vendorReference: 'P-1', amountMinor: 108_100, taxCode: 'VST-M', expenseAccountId: acc('6500') }).vendorBillId;
  must('set_vendor_bill_parts', { vendorBillId: billId, parts: [{ dueDate: '2026-07-31', amountMinor: 40_000 }, { dueDate: '2026-08-31', amountMinor: 68_100 }] });
  const forecast = () => {
    const f = must('liquidity_forecast', { horizonDays: 90 });
    return f.days.filter((d) => d.outMinor > 0).map((d) => [d.date.slice(0, 7), d.outMinor]);
  };
  const run = (item) => must('create_payment_batch', { bankAccountId, executionDate: '2026-07-30', items: [{ vendorBillId: billId, ...item }] });
  return { w, must, read, bankAccountId, vendorId, billId, forecast, run };
}

test('the forecast holds each part on its own day, once', () => {
  assert.deepEqual(world().forecast(), [['2026-07', 40_000], ['2026-08', 68_100]]);
});

test('the plan decides on the part due and drafts exactly that; the later part stays in the forecast', () => {
  const t = world();
  const plan = t.must('liquidity_plan_propose', { floorMinor: -100_000, horizonDays: 90 });
  assert.deepEqual(plan.plan.lines.map((l) => [l.vendorBillId, l.cashMinor]), [[t.billId, 40_000]]);
  const drafted = t.must('liquidity_plan_draft_batches', { planId: plan.planId, bankAccountId: t.bankAccountId });
  assert.deepEqual(drafted.notDrafted, []);
  const { items } = t.read('get_payment_batch', { batchId: drafted.batches[0].batchId }).batch;
  assert.deepEqual(items.map((i) => i.amountMinor), [40_000]);
  assert.deepEqual(t.forecast(), [['2026-07', 40_000], ['2026-08', 68_100]]);
});

test('a run leaves the rest in the forecast, with a Skonto too: Skonto and its Vorsteuer settle the part', () => {
  const plain = world();
  plain.run({ amountMinor: 40_000 });
  assert.deepEqual(plain.forecast(), [['2026-07', 40_000], ['2026-08', 68_100]]);
  const skonto = world();
  skonto.run({ amountMinor: 38_000, skontoMinor: 1_850, skontoReason: 'vereinbart' });
  assert.deepEqual(skonto.forecast(), [['2026-07', 38_000], ['2026-08', 68_100]]);
  const whole = world();
  whole.run({ skontoMinor: 2_000, skontoReason: 'vereinbart' });
  assert.deepEqual(whole.forecast(), [['2026-07', 105_938]], 'a run that closes the bill leaves nothing');
});

test('statement and export name the day of the next open part, not the day of the bill', () => {
  const t = world();
  const due = () => {
    const s = t.read('vendor_statement', { vendorId: t.vendorId, asOf: '2026-07-01' });
    assert.equal(s.ok, true, JSON.stringify(s));
    const csv = t.read('export_vendor_bills', {}).csv.replace(/^\uFEFF/, '').split('\n').map((l) => l.split(','));
    return [JSON.stringify(s).match(/"dueDate":"([^"]+)"/)[1], csv[1][csv[0].indexOf('due_date')]];
  };
  assert.deepEqual(due(), ['2026-07-31', '2026-07-31']);
});
