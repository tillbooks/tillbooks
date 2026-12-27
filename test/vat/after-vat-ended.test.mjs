// @ts-nocheck
/**
 * A company whose VAT duty ended on 1.1.2027 shows and deducts no VAT for a supply after that day, whichever road a typed code takes
 * into the books (MWSTG Art. 27 Abs. 1 and 2). A supply before that day keeps its VAT, and so does its correction. Invented data.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { fixedClock } from '../../dist/core/clock.js';
import { bookBankLine } from '../../dist/core/banking/index.js';
import { settingsSet } from '../../dist/core/settings/index.js';
import { configureVat } from '../../dist/core/vat/index.js';
import { approveClaim } from '../../dist/core/hr/index.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { world, importLines, balanceOf } from '../banking/bank-inbox-support.mjs';
import { accountBalance, addEmployee, setup, submittedClaim } from '../hr/support.mjs';

const EFF = { method: 'effektiv', timing: 'soll', registered: true };
const NONE = { method: 'none', timing: 'soll', registered: false };
let n = 0;
const key = () => `ave-${(n += 1)}`;

function book({ first = EFF, then = NONE, day = '2027-02-15' } = {}) {
  const deps = freshDeps();
  deps.actor = 'studio';
  const b = { at: (d) => (deps.clock = fixedClock(`${d}T09:00:00.000Z`)) };
  b.at('2026-12-05');
  b.workspaceId = mintWorkspace(deps, 'Muster Velos GmbH', key()).workspaceId;
  b.run = (name, input = {}) => getAction(name).run(deps, { workspaceId: b.workspaceId, idempotencyKey: key(), ...input });
  b.must = (name, input) => {
    const r = b.run(name, input);
    assert.equal(r.ok, true, `${name}: ${JSON.stringify(r)}`);
    return r;
  };
  if (first !== null) b.must('vat_configure', first);
  b.must('vat_seed_defaults');
  b.acc = (number) => b.must('list_accounts').accounts.find((a) => a.number === number).id;
  b.customer = b.must('create_contact', { partyRole: 'customer', name: 'Gärtnerei Lindenhof' }).contact.id;
  b.vendor = b.must('create_contact', { partyRole: 'vendor', name: 'Holz Muster AG', address: { line1: 'Weg 1', zip: '8000', city: 'Musterort', country: 'CH' } }).contact.id;
  if (then !== null) b.must('vat_configure', { ...then, methodChange: { validFrom: '2027-01-01' } });
  b.at(day);
  b.day = day;
  b.moved = (number) => deps.store.db.prepare('SELECT COALESCE(SUM(l.base_credit_minor - l.base_debit_minor), 0) AS v FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id JOIN account a ON a.id = l.account_id WHERE e.workspace_id = ? AND a.number = ?').get(b.workspaceId, number).v;
  b.vat = () => ({ owed: b.moved('2200'), input: 0 - b.moved('1170') - b.moved('1171') });
  b.entries = () => deps.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(b.workspaceId).n;
  b.status = (id) => deps.store.db.prepare('SELECT status, number FROM document WHERE workspace_id = ? AND id = ?').get(b.workspaceId, id);
  b.draft = (line = {}, more = {}) => b.must('create_document', { type: 'invoice', contactId: b.customer, lines: [{ description: 'Beratung', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81', ...line }], ...more });
  return b;
}
const idOf = (r) => r.document?.id ?? r.documentId ?? r.invoiceId ?? r.id;
const NO_VAT = { owed: 0, input: 0 };
const bill = (b, more) => b.run('record_expense', { vendorId: b.vendor, billDate: b.day, dueDate: b.day, amountMinor: 10810, amountIsGross: true, expenseAccountId: b.acc('4400'), description: 'Material', ...more });

const ROADS = {
  invoice: (b) => b.run('issue_invoice', { invoiceId: idOf(b.draft()) }),
  bill: (b) => bill(b, { taxCode: 'VST-M' }),
  'bill, capital goods': (b) => bill(b, { taxCode: 'VST-I' }),
  'cash in': (b) => b.run('book_cash_entry', { direction: 'in', amountMinor: 10810, date: b.day, reasonId: 'bareinnahme_verkauf', party: 'Laufkundschaft', purpose: 'Verkauf', vatCode: 'UST81' }),
  'cash out': (b) => b.run('book_cash_entry', { direction: 'out', amountMinor: 10810, date: b.day, reasonId: 'office_supplies', party: 'Papeterie Lindengrund', purpose: 'Papier', vatCode: 'VST-M' }),
  till: (b) => {
    b.must('settings_set', { key: 'pos.enabled', value: 'on' });
    return b.run('pos_sale_post', { date: b.day, lines: [{ description: 'Brett', unitPriceMinor: 10810, taxCode: 'UST81' }], tenders: [{ tender: 'card', amountMinor: 10810 }] });
  },
  'typed entry, sale': (b) => b.run('post_entry', { date: b.day, source: 'manual', description: 'Verkauf', lines: [{ account: b.acc('1020'), debit: 10810 }, { account: b.acc('3200'), credit: 10000, taxCode: 'UST81' }, { account: b.acc('2200'), credit: 810 }] }),
  'typed entry, purchase': (b) => b.run('post_entry', { date: b.day, source: 'manual', description: 'Einkauf', lines: [{ account: b.acc('4400'), debit: 10000, taxCode: 'VST-M' }, { account: b.acc('1170'), debit: 810 }, { account: b.acc('1020'), credit: 10810 }] }),
};
const SAYS = {
  invoice: 'vat_outside_duty', bill: 'vat_outside_duty', 'bill, capital goods': 'vat_outside_duty', 'cash in': 'vat_outside_duty', 'cash out': 'vat_outside_duty', till: 'booked',
  'typed entry, sale': 'vat_outside_duty', 'typed entry, purchase': 'vat_outside_duty',
};
for (const [road, act] of Object.entries(ROADS)) {
  test(`${road}: a typed code after the duty ended brings no VAT into the books`, () => {
    const b = book();
    const r = act(b);
    assert.deepEqual([r.ok ? 'booked' : r.error, b.vat()], [SAYS[road], NO_VAT], JSON.stringify(r).slice(0, 300));
    if (!r.ok) assert.equal(b.entries(), 0);
  });
}

const issue = (b, r) => b.run('issue_invoice', { invoiceId: idOf(r) });

test('the refusal names the line, the code and the day, and the invoice stays a draft without a number', () => {
  const b = book();
  const draft = b.must('create_document', { type: 'invoice', contactId: b.customer, lines: [
    { description: 'Beratung', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'none' },
    { description: 'Material', quantityMilli: 1000, unitPriceMinor: 5000, taxCode: 'UST26' },
  ] });
  const r = issue(b, draft);
  assert.deepEqual([r.error, r.position, r.taxCode, r.day], ['vat_outside_duty', 2, 'UST26', '2027-02-15']);
  assert.deepEqual({ ...b.status(idOf(draft)) }, { status: 'draft', number: null });
  assert.equal(b.entries(), 0);
});

test('no VAT and a zero-rated code are still billed', () => {
  for (const taxCode of ['none', 'EXPORT0']) {
    const b = book();
    assert.equal(issue(b, b.draft({ taxCode })).ok, true, taxCode);
    assert.deepEqual([b.vat(), b.moved('1100')], [NO_VAT, -10000]);
  }
});

test('a supply of December billed in February keeps its VAT, from the line or from the head, and its credit note gives it back', () => {
  for (const [line, more] of [[{ supplyDate: '2026-12-20' }, {}], [{}, { supplyDate: '2026-12-31' }]]) {
    const b = book();
    const draft = b.draft(line, more);
    assert.equal(issue(b, draft).ok, true);
    assert.equal(b.vat().owed, 810);
    const credit = b.must('create_credit_note', { fromInvoiceId: idOf(draft), reason: 'Rabatt' });
    b.must('issue_invoice', { invoiceId: credit.creditNoteId ?? idOf(credit) });
    assert.equal(b.vat().owed, 0);
  }
  const first = book();
  assert.equal(issue(first, first.draft({ supplyDate: '2027-01-01' })).error, 'vat_outside_duty');
});

test('a bill of December that comes in February still deducts its input tax, one of February is refused with a code and is all cost without', () => {
  const b = book();
  assert.equal(bill(b, { taxCode: 'VST-M', supplyDate: '2026-12-20' }).ok, true);
  assert.deepEqual([b.vat().input, 0 - b.moved('4400')], [810, 10000]);
  assert.equal(bill(b, { taxCode: 'VST-M' }).error, 'vat_outside_duty');
  assert.equal(bill(b, { taxCode: 'none' }).ok, true);
  assert.deepEqual([b.vat().input, 0 - b.moved('4400')], [810, 20810]);
});

test('services from abroad after the duty ended are no part of a VAT return: the code is refused, without it the bill is cost', () => {
  const b = book();
  assert.equal(bill(b, { taxCode: 'BEZUG', amountMinor: 10000, amountIsGross: false }).error, 'vat_outside_duty');
  assert.equal(bill(b, { taxCode: 'none', amountMinor: 10000 }).ok, true);
  assert.deepEqual([b.vat(), 0 - b.moved('4400')], [NO_VAT, 10000]);
});

test('an invoice issued with VAT before anyone recorded that the duty had ended can be credited', () => {
  const b = book({ then: null });
  const draft = b.draft();
  assert.equal(issue(b, draft).ok, true);
  assert.equal(b.vat().owed, 810);
  b.must('vat_configure', { ...NONE, methodChange: { validFrom: '2027-01-01' } });
  const credit = b.must('create_credit_note', { fromInvoiceId: idOf(draft), reason: 'Ohne MWST neu' });
  b.must('issue_invoice', { invoiceId: credit.creditNoteId ?? idOf(credit) });
  assert.deepEqual(b.vat(), NO_VAT);
});

test('a company that joins on 1 January shows none for December and its VAT from January', () => {
  const b = book({ first: NONE, then: EFF, day: '2027-01-15' });
  assert.equal(issue(b, b.draft({ supplyDate: '2026-12-20' })).error, 'vat_outside_duty');
  assert.equal(issue(b, b.draft()).ok, true);
  assert.equal(b.vat().owed, 810);
});

test('a book that never had a VAT method keeps its codes: nobody said yet whether the company is registered', () => {
  const b = book({ first: null, then: null });
  assert.equal(issue(b, b.draft()).ok, true);
  assert.equal(b.vat().owed, 810);
});

test('a reminder fee charged after the duty ended bears no VAT, also on an invoice with VAT', () => {
  const b = book({ then: null, day: '2026-12-05' });
  b.must('set_creditor_profile', { creditorName: 'Muster Velos GmbH', address: { street: 'Musterweg', buildingNo: '1', zip: '8001', town: 'Zürich', country: 'CH' }, qrIban: 'CH4431999123000889012' });
  b.must('update_contact', { contactId: b.customer, patch: { address: { street: 'Musterstrasse', houseNo: '5', zip: '3000', city: 'Bern', country: 'CH' } } });
  b.must('set_dunning_config', { levels: [1, 2, 3].map((level) => ({ level, daysOverdue: level * 10, feeMinor: 2000, bookFee: true, feeIncomeAccountId: b.acc('3200'), showInterest: false })) });
  assert.equal(issue(b, b.draft({}, { dueDate: '2026-12-20' })).ok, true);
  b.must('vat_configure', { ...NONE, methodChange: { validFrom: '2027-01-01' } });
  b.at('2027-02-15');
  const run = b.must('propose_dunning_run');
  const issued = b.must('issue_dunning_run', { runId: run.runId, confirmed: true });
  assert.ok(issued.feeEntryId);
  assert.deepEqual([b.vat().owed, b.moved('3200')], [810, 12000]);
});

for (const [when, day, owed] of [['before', '2026-12-20', 8100], ['after', '2027-02-10', 0]]) {
  test(`a prepayment received ${when} the duty ended owes ${owed === 0 ? 'no VAT' : 'its VAT'}`, () => {
    const t = world();
    for (const r of [settingsSet(t.ctx, { key: 'bank.anzahlung_vat', value: true, reason: 'Art. 40 MWSTG', idempotencyKey: key() }), configureVat(t.ctx, { ...EFF, idempotencyKey: key() }), configureVat(t.ctx, { ...NONE, methodChange: { validFrom: '2027-01-01' }, idempotencyKey: key() })]) assert.equal(r.ok, true, JSON.stringify(r));
    const line = importLines(t, { statementId: 'ave', from: `${day.slice(0, 8)}01`, to: `${day.slice(0, 8)}28`, entries: [{ ref: 'AN', amountMinor: 108100, cd: 'CRDT', date: day, name: 'Muster AG', ustrd: 'Anzahlung' }] }).lines['AN'];
    const r = bookBankLine(t.at(`${day}T09:00:00.000Z`), { bankTxnId: line, target: { kind: 'contact', contactId: t.customerId }, idempotencyKey: key() });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual([balanceOf(t.store, t.workspaceId, '2200'), balanceOf(t.store, t.workspaceId, '1300')], [0 - owed, owed]);
  });
}

test('an expense claim of after the duty ended is all cost, whatever code its line holds, one of before it deducts', () => {
  for (const [expenseDate, input] of [['2026-06-15', 0], ['2025-12-20', 300]]) {
    const t = setup();
    const { claimId } = submittedClaim(t.ctx, addEmployee(t.ctx).employeeId, { taxCode: 'VST-M', category: 'supplies', expenseDate });
    for (const more of [EFF, { ...NONE, methodChange: { validFrom: '2026-01-01' } }]) {
      const set = configureVat(t.ctx, { ...more, idempotencyKey: key() });
      assert.equal(set.ok, true, JSON.stringify(set));
    }
    const r = approveClaim(t.ctx, { claimId, confirm: true, idempotencyKey: key() });
    assert.equal(r.ok, true, JSON.stringify(r));
    const at = (number) => accountBalance(t.store, t.workspaceId, number);
    assert.deepEqual([0 - at('1170') - at('1171'), 0 - at('6500'), at('2260')], [input, 4000 - input, 4000]);
  }
});

const inLines = (b) => b.must('record_expense', { vendorId: b.vendor, billDate: b.day, dueDate: b.day, lines: [
  { text: 'Seil', amountMinor: 108100, taxCode: 'VST-M', accountId: b.acc('4400') },
  { text: 'Rabatt', kind: 'discount', amountMinor: 10810, taxCode: 'VST-M', accountId: b.acc('4000') },
] }).vendorBillId;

test('a bill with a discount line that deducted before the end was recorded is credited in full, or loses its code', () => {
  for (const undo of ['credit', 'code']) {
    const b = book({ then: null });
    const vendorBillId = inLines(b);
    assert.equal(b.vat().input, 7290);
    b.must('vat_configure', { ...NONE, methodChange: { validFrom: '2027-01-01' } });
    if (undo === 'credit') b.must('post_vendor_credit', { vendorCreditId: b.must('create_vendor_credit', { correctsBillId: vendorBillId, creditDate: b.day, amountMinor: 97290 }).vendorCreditId });
    else b.must('correct_vendor_bill_vat', { vendorBillId, taxCode: 'none', reason: 'nicht mehr MWST-pflichtig' });
    assert.deepEqual([b.vat().input, 0 - b.moved('4400') - b.moved('4000')], [0, undo === 'credit' ? 0 : 97290], undo);
  }
});

test('the bill that replaces a voided one is a new booking: with the old code it is refused', () => {
  const b = book({ then: null });
  const vendorBillId = inLines(b);
  b.must('vat_configure', { ...NONE, methodChange: { validFrom: '2027-01-01' } });
  b.must('settings_set', { key: 'bills.correct_booked', value: 'today', reason: 'Test' });
  const draft = b.must('correct_vendor_bill', { vendorBillId, reason: 'falscher Betrag' }).vendorBillId;
  assert.equal(b.run('post_vendor_bill', { vendorBillId: draft }).error, 'vat_outside_duty');
  assert.equal(b.vat().input, 0);
});
