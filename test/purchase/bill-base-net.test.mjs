// @ts-nocheck
/**
 * What a posted bill cost in the book's currency (`base_net_minor`, `base_gross_minor`), the figure project costs, the
 * supplier bonus and the purchase reports read. A discount line and the transfers of a split line book on the credit side:
 * they once counted as cost, so a bill of 130.00 stood as 162.43 on its project. Invented data.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { setup, addVendor } from './support.mjs';
import { recordExpense, voidVendorBill } from '../../dist/core/purchase/index.js';
import { getAction } from '../../dist/api/registry.js';
import { createAccount } from '../../dist/core/accounts/accounts.js';
import { settingsSet } from '../../dist/core/settings/index.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const world = () => {
  const t = setup();
  const vendor = addVendor(t.ctx, 'Synthetica Werkzeug AG', 'v-net');
  let n = 0;
  const bill = (lines, over = {}) => {
    n += 1;
    const r = recordExpense(t.ctx, { vendorId: vendor, billDate: '2026-07-01', vendorReference: `N-${n}`, amountIsGross: false, lines, idempotencyKey: `n-${n}`, ...over });
    assert.equal(r.ok, true, JSON.stringify(r).slice(0, 600));
    return t.store.db.prepare('SELECT * FROM vendor_bill WHERE id = ?').get(r.vendorBillId);
  };
  const goods = (amountMinor, taxCode = 'VST-M', over = {}) => ({ text: 'Ware', amountMinor, taxCode, accountId: t.acc('4000'), ...over });
  const off = (amountMinor, taxCode = 'VST-M') => ({ text: 'Rabatt', kind: 'discount', amountMinor, taxCode, accountId: t.acc('4000') });
  return { t, vendor, bill, goods, off };
};
const base = (b) => [b.base_net_minor, b.base_tax_minor, b.base_gross_minor, b.base_payable_minor];

test('a discount line lowers what the bill cost, on a franc bill: base and document figures are the same', () => {
  const { bill, goods, off } = world();
  for (const lines of [
    [goods(10_000), goods(6_243), off(3_243)],
    [goods(10_000), goods(5_000, 'VST-M26'), off(1_000), off(500, 'VST-M26')],
    [goods(16_243, 'none'), off(3_243, 'none')],
    [goods(16_243)],
  ]) {
    const b = bill(lines);
    assert.deepEqual(base(b), [b.net_minor, b.tax_amount_minor, b.gross_minor, b.payable_minor]);
  }
});

test('a line split over cost centres costs what it costs, once', () => {
  const { t, bill, goods } = world();
  const [a, b] = ['A', 'B'].map((c) => t.store.db.prepare('INSERT INTO cost_center (id, workspace_id, code, name, archived) VALUES (?, ?, ?, ?, 0)').run(`cc-${c}`, t.workspaceId, c, `Kostenstelle ${c}`) && `cc-${c}`);
  assert.equal(settingsSet(t.ctx, { key: 'bills.line_split', value: 'on', idempotencyKey: 's' }).ok, true);
  const got = bill([goods(10_000, 'VST-M', { splits: [{ percent: 60, costCenterId: a }, { percent: 40, costCenterId: b }] })]);
  assert.deepEqual(base(got), [10_000, 810, 10_810, 10_810]);
});

test('Bezugsteuer with a discount, a retention and a foreign bill', () => {
  const { t, bill, goods, off } = world();
  const code = t.store.db.prepare("SELECT code FROM tax_code WHERE workspace_id = ? AND kind = 'reverse_charge' LIMIT 1").get(t.workspaceId)?.code;
  assert.ok(code, 'the seeded book has a Bezugsteuer code');
  const bezug = bill([goods(10_000, code), off(2_000, code)]);
  assert.equal(bezug.base_net_minor, 8_000);
  assert.equal(bezug.base_gross_minor, 8_000 + bezug.base_tax_minor);
  const euro = bill([goods(10_000, 'none'), off(2_000, 'none')], { currency: 'EUR', fxRate: '0.95' });
  assert.deepEqual([euro.base_net_minor, euro.base_gross_minor, euro.base_payable_minor], [7_600, 7_600, 7_600]);
  assert.equal(createAccount(t.ctx, { number: '2980', name: 'Garantierückbehalte Kreditoren', type: 'liability', idempotencyKey: 'acc' }).ok, true);
  assert.equal(settingsSet(t.ctx, { key: 'bills.retention_account', value: '2980', idempotencyKey: 'rm' }).ok, true);
  const kept = bill([goods(10_000), off(2_000)], { retentionMinor: 1_000 });
  assert.deepEqual(base(kept), [8_000, 648, 8_648, 7_648]);
});

test('the project carries what the bill cost', () => {
  const deps = freshDeps();
  const { workspaceId, accId } = mintWorkspace(deps);
  const must = (name, input = {}) => {
    const r = getAction(name).run(deps, { workspaceId, ...input });
    assert.equal(r.ok, true, `${name}: ${JSON.stringify(r).slice(0, 500)}`);
    return r;
  };
  const customer = must('create_contact', { partyRole: 'customer', name: 'Erfundene Bauherrin AG', idempotencyKey: 'c' }).contact.id;
  const vendor = must('create_contact', { partyRole: 'vendor', name: 'Synthetica Werkzeug AG', idempotencyKey: 'v' }).contact.id;
  const projectId = must('project_create', { name: 'Umbau', contactId: customer, idempotencyKey: 'p' }).project.id;
  must('project_set_status', { projectId, status: 'active', idempotencyKey: 'pa' });
  const line = (kind, amountMinor) => ({ kind, amountMinor, taxCode: 'none', accountId: accId('4000'), projectId });
  must('record_expense', { vendorId: vendor, billDate: '2026-07-01', projectId, lines: [line('normal', 16_243), line('discount', 3_243)], idempotencyKey: 'b' });
  const pl = JSON.stringify(must('costing_project_pl', { projectId }));
  assert.ok(pl.includes('13000'), pl.slice(0, 900));
  assert.ok(!pl.includes('16243'), 'never the goods without their discount');
});

test('input VAT that ends below zero raises no cost: an Einfuhrsteuer given back, and a Rappen of rounding', () => {
  const { t, bill, goods, off } = world();
  const booked = (b) => t.store.db.prepare('SELECT SUM(base_debit_minor - base_credit_minor) AS n FROM journal_line WHERE entry_id = ? AND account_id = ?').get(b.entry_id, t.acc('4000')).n;
  const code = t.store.db.prepare("SELECT code FROM tax_code WHERE workspace_id = ? AND kind = 'import' LIMIT 1").get(t.workspaceId).code;
  const forwarder = bill([goods(100_000, 'none'), off(30_000, code)]);
  assert.deepEqual(base(forwarder), [100_000, -30_000, 70_000, 70_000]);
  const rounding = bill([goods(5_006), goods(5_006), off(10_012), goods(900, 'none')]);
  assert.ok(rounding.tax_amount_minor < 0, 'the case this test is about');
  assert.deepEqual(base(rounding), [rounding.net_minor, rounding.tax_amount_minor, rounding.gross_minor, rounding.payable_minor]);
  assert.equal(rounding.base_net_minor, booked(rounding));
  const tools = bill([goods(10_000, 'VST-I'), off(2_000, 'VST-I')]);
  assert.deepEqual(base(tools), [8_000, 648, 8_648, 8_648]);
});

test('a voided bill with a discount gives everything back', () => {
  const { t, bill, goods, off } = world();
  const b = bill([goods(10_000), off(2_000)]);
  assert.equal(voidVendorBill(t.ctx, { vendorBillId: b.id, reason: 'Testfall', idempotencyKey: 'v' }).ok, true);
  assert.equal(t.store.db.prepare('SELECT COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) AS n FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id WHERE e.workspace_id = ? AND l.account_id = ?').get(t.workspaceId, t.acc('4000')).n, 0);
});
