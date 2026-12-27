// @ts-nocheck
/**
 * V12 at the agent's door (26.12.2026): a proposal to reclassify a bill, or to correct its VAT, is held to what
 * decides what the approval books. A change between the proposal and the yes refuses `vorschlag_stale` and books
 * nothing: the tax codes, the setting `bills.reclass_vat_box`, the code the new account proposes, and a Skonto paid
 * on the bill in between. Unchanged, the approval runs. Invented book.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { makeContext } from '../../dist/core/context.js';
import { seatOrigin } from '../../dist/core/origin.js';
import { enqueueDraftedAction } from '../../dist/core/agent/index.js';
import { fixedClock } from '../../dist/core/clock.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

let n = 0;
const key = () => `rp-${(n += 1)}`;

function book({ follow = false, deps = freshDeps(), name = 'Schreinerei Auwald GmbH' } = {}) {
  deps.actor = 'studio';
  deps.clock = fixedClock('2026-06-10T09:00:00.000Z');
  const b = { deps };
  b.workspaceId = mintWorkspace(deps, name, key()).workspaceId;
  b.must = (verb, input = {}) => {
    const r = getAction(verb).run(deps, { workspaceId: b.workspaceId, idempotencyKey: key(), ...input });
    assert.equal(r.ok, true, `${verb}: ${JSON.stringify(r).slice(0, 500)}`);
    return r;
  };
  b.must('vat_configure', { method: 'effektiv', timing: 'soll', registered: true });
  if (follow !== null) b.must('settings_set', { key: 'bills.reclass_vat_box', value: follow ? 'follow' : 'name' });
  const accounts = b.must('list_accounts').accounts;
  b.acc = (number) => accounts.find((a) => a.number === number).id;
  b.vendor = b.must('create_contact', { partyRole: 'vendor', name: 'Holz Muster AG' }).contact.id;
  b.bill = b.must('record_expense', { vendorId: b.vendor, billDate: '2026-05-17', dueDate: '2026-06-09', amountMinor: 324_300, amountIsGross: true, expenseAccountId: b.acc('1500'), description: 'Maschine', taxCode: 'VST-I' }).vendorBillId;
  b.entries = () => deps.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(b.workspaceId).n;
  b.propose = (actionTool, payload) => {
    const ctx = makeContext(deps.store, { workspaceId: b.workspaceId, actor: 'agent', clock: deps.clock, ids: deps.ids, origin: seatOrigin('agent', 'mcp') });
    const drafted = enqueueDraftedAction(ctx, { actionTool, payload: { workspaceId: b.workspaceId, idempotencyKey: key(), ...payload } });
    assert.equal(typeof drafted.actionId, 'string', JSON.stringify(drafted).slice(0, 300));
    return drafted.actionId;
  };
  b.approve = (actionId) => getAction('approve_drafted_action').run({ ...deps, actor: 'studio' }, { workspaceId: b.workspaceId, actionId });
  b.reclass = (account = '4400', byNumber = false) => b.propose('reclassify_vendor_bill', { vendorBillId: b.bill, expenseAccountId: byNumber ? account : b.acc(account), reason: 'falsches Konto' });
  b.paySkonto = () =>
    b.must('record_payment', {
      direction: 'outgoing', date: '2026-05-25', amountMinor: 324_300 - 6_486, bankAccountId: b.acc('1020'), counterpartyKind: 'supplier', counterpartyId: b.vendor, intent: 'post_payment',
      allocations: [{ vendorBillId: b.bill, amountMinor: 324_300 - 6_486, skontoMinor: 6_000 }],
    });
  b.stale = (actionId) => {
    const before = b.entries();
    const r = b.approve(actionId);
    assert.equal(r.ok, false, JSON.stringify(r).slice(0, 300));
    assert.equal(r.error, 'vorschlag_stale');
    assert.equal(b.entries(), before, 'nothing is booked');
  };
  return b;
}

test('unchanged: the proposal to reclassify approves and books', () => {
  const b = book();
  const id = b.reclass();
  const before = b.entries();
  const r = b.approve(id);
  assert.equal(r.ok, true, JSON.stringify(r).slice(0, 300));
  assert.equal(b.entries(), before + 1);
});

test('the setting switched from name to follow after the proposal: the approval refuses and books nothing', () => {
  const b = book();
  const id = b.reclass();
  b.must('settings_set', { key: 'bills.reclass_vat_box', value: 'follow' });
  b.stale(id);
});

test('the setting switched from follow to name after the proposal: refused as well', () => {
  const b = book({ follow: true });
  const id = b.reclass();
  b.must('settings_set', { key: 'bills.reclass_vat_box', value: 'name' });
  b.stale(id);
});

for (const byNumber of [false, true]) {
  test(`the code the new account proposes changed after the proposal (account named by ${byNumber ? 'number' : 'id'}): refused`, () => {
    const b = book({ follow: true });
    b.must('account_set_tax_default', { accountId: b.acc('4400'), taxCode: 'VST-I' });
    const id = b.reclass('4400', byNumber);
    b.must('account_set_tax_default', { accountId: b.acc('4400'), taxCode: 'VST-M' });
    b.stale(id);
  });
}

test('a tax code changed after the proposal: refused', () => {
  const b = book();
  const id = b.reclass();
  b.must('vat_code_upsert', { code: 'NEU81', kind: 'input', rateBp: 810, formLine: '400', label: 'Neu' });
  b.stale(id);
});

test('a Skonto paid on the bill after the proposal to reclassify: refused', () => {
  const b = book();
  const id = b.reclass();
  b.paySkonto();
  b.stale(id);
});

test('a Skonto paid on the bill after the proposal to correct its VAT: refused; unchanged, it approves', () => {
  const b = book();
  const id = b.propose('correct_vendor_bill_vat', { vendorBillId: b.bill, taxCode: 'VST-M', reason: 'falscher Code' });
  b.paySkonto();
  b.stale(id);
  const c = book();
  const ok = c.approve(c.propose('correct_vendor_bill_vat', { vendorBillId: c.bill, taxCode: 'VST-M', reason: 'falscher Code' }));
  assert.equal(ok.ok, true, JSON.stringify(ok).slice(0, 300));
});

test('a Skonto on ANOTHER bill does not make the proposal stale', () => {
  const b = book();
  const other = b.must('record_expense', { vendorId: b.vendor, billDate: '2026-05-18', dueDate: '2026-06-09', amountMinor: 324_300, amountIsGross: true, expenseAccountId: b.acc('1500'), description: 'Maschine 2', taxCode: 'VST-I' }).vendorBillId;
  const id = b.reclass();
  b.must('record_payment', {
    direction: 'outgoing', date: '2026-05-25', amountMinor: 324_300 - 6_486, bankAccountId: b.acc('1020'), counterpartyKind: 'supplier', counterpartyId: b.vendor, intent: 'post_payment',
    allocations: [{ vendorBillId: other, amountMinor: 324_300 - 6_486, skontoMinor: 6_000 }],
  });
  assert.equal(b.approve(id).ok, true);
});

test('a person reclassifies the same bill after the proposal (follow): refused, no VAT step slips in', () => {
  const b = book({ follow: true });
  const id = b.reclass('6000');
  b.must('reclassify_vendor_bill', { vendorBillId: b.bill, expenseAccountId: b.acc('4400'), reason: 'doch Material' });
  b.stale(id);
});

test('a person corrects the VAT code of the bill after the proposal to reclassify, and after the proposal to correct it: both refused', () => {
  const b = book({ follow: true });
  const move = b.reclass('6000');
  const vat = b.propose('correct_vendor_bill_vat', { vendorBillId: b.bill, taxCode: 'VST-M', reason: 'falscher Code' });
  b.must('correct_vendor_bill_vat', { vendorBillId: b.bill, taxCode: 'VST-M26', reason: 'Satz' });
  b.stale(move);
  b.stale(vat);
});

test('a Skonto payment taken back after the proposal: refused for both verbs', () => {
  const b = book();
  const paid = b.paySkonto();
  const move = b.reclass();
  const vat = b.propose('correct_vendor_bill_vat', { vendorBillId: b.bill, taxCode: 'VST-M', reason: 'falscher Code' });
  b.must('reverse_payment', { paymentId: paid.paymentId, date: '2026-05-26', intent: 'reverse_payment' });
  b.stale(move);
  b.stale(vat);
});

test('another company in the same database: its setting, its account default, its Skonto and its corrections leave the proposal alone (§H-TENANT)', () => {
  const deps = freshDeps();
  const one = book({ deps });
  const two = book({ deps, name: 'Atelier Lindenhof GmbH' });
  const id = one.reclass('4400', true);
  two.must('settings_set', { key: 'bills.reclass_vat_box', value: 'follow' });
  two.must('account_set_tax_default', { accountId: two.acc('4400'), taxCode: 'VST-I' });
  two.paySkonto();
  two.must('reclassify_vendor_bill', { vendorBillId: two.bill, expenseAccountId: two.acc('6000'), reason: 'anderes Konto' });
  const r = one.approve(id);
  assert.equal(r.ok, true, JSON.stringify(r).slice(0, 300));
});

test('two cards of the same VAT correction: the second is refused by the act itself, not as changed, and books nothing; a bill corrected before stays quiet too', () => {
  for (const before of [[], ['VST-M26']]) {
    const b = book();
    for (const taxCode of before) b.must('correct_vendor_bill_vat', { vendorBillId: b.bill, taxCode, reason: 'Satz' });
    const cards = [1, 2].map(() => b.propose('correct_vendor_bill_vat', { vendorBillId: b.bill, taxCode: 'VST-M', reason: 'falscher Code' }));
    assert.equal(b.approve(cards[0]).ok, true);
    const entries = b.entries();
    const second = b.approve(cards[1]);
    assert.equal(second.ok, false);
    assert.notEqual(second.error, 'vorschlag_stale');
    assert.equal(b.entries(), entries);
  }
});

test('the same correction done and then moved on by a person: the older card is stale', () => {
  const b = book();
  const id = b.propose('correct_vendor_bill_vat', { vendorBillId: b.bill, taxCode: 'VST-M', reason: 'falscher Code' });
  b.must('correct_vendor_bill_vat', { vendorBillId: b.bill, taxCode: 'VST-M', reason: 'x' });
  b.must('correct_vendor_bill_vat', { vendorBillId: b.bill, taxCode: 'VST-I', reason: 'zurück' });
  b.stale(id);
});

test('the clock set back between two corrections: the pin orders them as the act does, so the card is stale and nothing is booked', () => {
  const b = book();
  b.deps.clock = fixedClock('2026-06-10T12:00:00.000Z');
  b.must('correct_vendor_bill_vat', { vendorBillId: b.bill, taxCode: 'VST-M26', reason: 'Satz' });
  const id = b.propose('correct_vendor_bill_vat', { vendorBillId: b.bill, taxCode: 'VST-M', reason: 'falscher Code' });
  b.deps.clock = fixedClock('2026-06-10T11:00:00.000Z');
  b.must('correct_vendor_bill_vat', { vendorBillId: b.bill, taxCode: 'VST-M', reason: 'x' });
  b.deps.clock = fixedClock('2026-06-10T12:30:00.000Z');
  b.stale(id);
});

test('a credit note on the bill voided after the proposal: refused, no VAT step slips in; one recorded after it: refused as well', () => {
  const b = book({ follow: true });
  const credit = () => b.must('create_vendor_credit', { creditDate: '2026-05-20', amountMinor: 10_810, correctsBillId: b.bill }).vendorCreditId;
  const first = credit();
  const withCredit = b.reclass();
  b.must('void_vendor_credit', { vendorCreditId: first, reason: 'falsch erfasst' });
  b.stale(withCredit);
  const without = b.reclass();
  credit();
  b.stale(without);
});

test('a credit note posted from its draft after the proposal, or one on another bill, leaves the proposal alone', () => {
  const b = book({ follow: true });
  const other = b.must('record_expense', { vendorId: b.vendor, billDate: '2026-05-18', dueDate: '2026-06-09', amountMinor: 108_100, amountIsGross: true, expenseAccountId: b.acc('1500'), description: 'Hobel', taxCode: 'VST-I' }).vendorBillId;
  const credit = b.must('create_vendor_credit', { creditDate: '2026-05-20', amountMinor: 10_810, correctsBillId: b.bill }).vendorCreditId;
  const id = b.reclass();
  b.must('post_vendor_credit', { vendorCreditId: credit });
  b.must('create_vendor_credit', { creditDate: '2026-05-20', amountMinor: 10_810, correctsBillId: other });
  const r = b.approve(id);
  assert.equal(r.ok, true, JSON.stringify(r).slice(0, 300));
  assert.deepEqual([r.vatCode?.followed ?? r.result?.vatCode?.followed], [false]);
});

test('a payment run that plans a Skonto on the bill after the proposal: refused', () => {
  const b = book({ follow: true });
  // The IBAN is the published sample of the Swiss standard, not an account of anybody.
  const iban = 'CH9300762011623852957';
  const bank = b.must('create_bank_account', { name: 'Kontokorrent', iban, currency: 'CHF', ledgerAccountId: b.acc('1020') }).bankAccountId;
  b.must('set_creditor_bank_profile', { vendorId: b.vendor, iban });
  const id = b.reclass();
  b.must('create_payment_batch', { bankAccountId: bank, items: [{ vendorBillId: b.bill, skontoMinor: 6_000, skontoReason: 'abgemacht' }], executionDate: '2026-06-15' });
  b.stale(id);
});

test('a proposal that names the choice for this one move books that choice', () => {
  const b = book({ follow: true });
  const id = b.propose('reclassify_vendor_bill', { vendorBillId: b.bill, expenseAccountId: b.acc('4400'), vatBox: 'name' });
  const before = b.entries();
  assert.equal(b.approve(id).ok, true);
  assert.equal(b.entries(), before + 1, 'the move alone, no VAT step');
});

test('the code of the account the bill LEAVES changed after the proposal: refused, for it decides whether the VAT line goes along', () => {
  const b = book({ follow: true });
  const id = b.reclass();
  b.must('account_set_tax_default', { accountId: b.acc('1500'), taxCode: 'VST-M' });
  b.stale(id);
});

test('the company went over to Saldo after the proposal: refused, the VAT line would stay behind unasked', () => {
  const b = book({ follow: true });
  b.deps.clock = fixedClock('2027-02-10T09:00:00.000Z');
  const id = b.reclass();
  b.must('vat_configure', { method: 'saldo', timing: 'soll', registered: true, methodChange: { validFrom: '2027-01-01' }, saldoRates: [{ rateBp: 620 }] });
  b.stale(id);
});

test('the return of the proposed day was filed after the proposal: refused, the VAT line could not go along any more', () => {
  const b = book({ follow: true });
  const id = b.propose('reclassify_vendor_bill', { vendorBillId: b.bill, expenseAccountId: b.acc('4400'), date: '2026-05-31', reason: 'falsches Konto' });
  b.must('close_month', { period: '2026-05' });
  b.deps.store.db.prepare("UPDATE period_lock SET kind = 'hard', reason = 'vat_filed', own_kind = 'none' WHERE workspace_id = ? AND period = '2026-05'").run(b.workspaceId);
  b.stale(id);
});

test('a proposal the VAT step refuses today still approves on a later day: the day a refusal names is no change', () => {
  const b = book({ follow: true });
  b.deps.clock = fixedClock('2027-02-10T09:00:00.000Z');
  b.must('vat_configure', { method: 'saldo', timing: 'soll', registered: true, methodChange: { validFrom: '2027-01-01' }, saldoRates: [{ rateBp: 620 }] });
  const id = b.reclass();
  b.deps.clock = fixedClock('2027-02-11T09:00:00.000Z');
  const r = b.approve(id);
  assert.equal(r.ok, true, JSON.stringify(r).slice(0, 300));
});

test('a payment run that planned a Skonto on the bill goes out as a file after the proposal: the same run, so the proposal approves', () => {
  const b = book({ follow: true });
  const iban = 'CH9300762011623852957'; // the published sample of the Swiss standard
  const bank = b.must('create_bank_account', { name: 'Kontokorrent', iban, currency: 'CHF', ledgerAccountId: b.acc('1020') }).bankAccountId;
  b.must('set_creditor_bank_profile', { vendorId: b.vendor, iban });
  b.must('create_payment_batch', { bankAccountId: bank, items: [{ vendorBillId: b.bill, skontoMinor: 6_000, skontoReason: 'abgemacht' }], executionDate: '2026-06-15' });
  const id = b.reclass();
  const sent = b.deps.store.db.prepare("UPDATE payment_batch SET status = 'generated' WHERE workspace_id = ? AND status = 'draft'").run(b.workspaceId);
  assert.equal(sent.changes, 1);
  const r = b.approve(id);
  assert.equal(r.ok, true, JSON.stringify(r).slice(0, 300));
});

test('§H-TENANT: a credit note of another company that carries the id of this bill leaves the proposal alone', () => {
  const b = book({ follow: true });
  const other = book({ deps: b.deps, name: 'Velowerk Sihl GmbH' });
  const id = b.reclass();
  other.must('create_vendor_credit', { creditDate: '2026-05-20', amountMinor: 10_810, correctsBillId: other.bill });
  const moved = b.deps.store.db.prepare('UPDATE vendor_credit SET corrects_bill_id = ? WHERE workspace_id = ?').run(b.bill, other.workspaceId);
  assert.equal(moved.changes, 1);
  const before = b.entries();
  assert.equal(b.approve(id).ok, true);
  assert.equal(b.entries(), before + 2, 'the move and its VAT step');
});

test('a proposal that asks for the VAT line to go along, in a company that leaves it: a refusal that came up since makes it stale', () => {
  const b = book({ follow: false });
  b.deps.clock = fixedClock('2027-02-10T09:00:00.000Z');
  const id = b.propose('reclassify_vendor_bill', { vendorBillId: b.bill, expenseAccountId: b.acc('4400'), vatBox: 'follow' });
  b.must('vat_configure', { method: 'saldo', timing: 'soll', registered: true, methodChange: { validFrom: '2027-01-01' }, saldoRates: [{ rateBp: 620 }] });
  b.stale(id);
});
