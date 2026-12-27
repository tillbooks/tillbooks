// @ts-nocheck
/**
 * US-A11.36, US-A11.37 and A19 US-A19.10: which own bank account an invoice is paid into, per currency, per customer and per
 * draft invoice; the change of bank in one step; and what still hangs on an account. Invented names; the IBANs are SIX
 * samples and valid synthetic ones.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { makeContext } from '../../dist/core/context.js';
import { documentSnapshotOf } from '../../dist/core/sales/index.js';
import { mintWorkspace } from '../api/support.mjs';
import { unpinLegacyIssue } from '../fixtures/s1a-legacy-pin.mjs';

const AT = '2026-11-20T09:00:00.000Z';
const DAY = AT.slice(0, 10);
const PROFILE = 'CH5800791123000889012';
const ibanOf = (n) => {
  const bban = `09999${String(n).padStart(12, '0')}`;
  const check = 98n - (BigInt(`${bban}121700`) % 97n);
  return `CH${String(check).padStart(2, '0')}${bban}`;
};
/** Nothing left on it: every list and count empty, nothing booked. */
const idle = ({ uses }) => Object.entries(uses).every(([k, v]) => (k === 'balanceMinor' ? v === 0 : Array.isArray(v) ? v.length === 0 : typeof v === 'object' ? v?.count === 0 : !v));
const ok = (r, what = 'call') => {
  assert.notEqual(r?.ok, false, `${what}: ${JSON.stringify(r)}`);
  return r;
};

function company(deps, name) {
  const { workspaceId, accId } = mintWorkspace(deps, name, name);
  unpinLegacyIssue(deps.store.db, workspaceId);
  let n = 0;
  const call = (action, input = {}, actor = deps.actor) => getAction(action).run({ ...deps, actor }, { workspaceId, ...input });
  const must = (action, input) => ok(call(action, input), action);
  must('vat_seed_defaults');
  must('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
  must('set_creditor_profile', { creditorName: name, address: { street: 'Musterweg', buildingNo: '1', zip: '9998', town: 'Musterwil', country: 'CH' }, qrIban: PROFILE });
  must('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.94', asOf: DAY, source: 'manual', method: 'daily', idempotencyKey: `${name}-fx` });
  const w = {
    deps, workspaceId, accId, call, must,
    db: deps.store.db,
    bank: (label, currency = 'CHF', iban = ibanOf(++n + name.length * 100)) =>
      must('create_bank_account', { name: label, iban, currency, ledgerAccountId: accId('1020'), idempotencyKey: `${name}-${label}` }).bankAccountId,
    customer: (label) =>
      must('create_contact', { partyRole: 'customer', name: label, address: { street: 'Beispielgasse', houseNo: '2', zip: '9998', city: 'Musterwil', country: 'CH' }, idempotencyKey: `${name}-${label}` }).contact.id,
    draft: (contactId, currency = 'CHF') =>
      must('create_document', { type: 'invoice', contactId, currency, lines: [{ description: 'Arbeit', unitPriceMinor: 10000, taxCode: 'UST81' }], idempotencyKey: `${name}-d${++n}` }).document.id,
    issue: (invoiceId) => call('issue_invoice', { invoiceId, idempotencyKey: `issue-${invoiceId}` }),
    /** The account a new invoice is really paid into: issued, and read from what was frozen. */
    paidInto: (contactId, currency) => {
      const id = w.draft(contactId, currency);
      ok(w.issue(id), 'issue');
      return w.frozen(id).iban;
    },
    frozen: (id) => documentSnapshotOf(makeContext(deps.store, { ...deps, workspaceId, actor: 'studio' }), id).bank,
    iban: (id) => must('get_bank_account', { bankAccountId: id }).bankAccount?.iban ?? must('get_bank_account', { bankAccountId: id }).iban,
    allow: (value) => must('settings_set', { key: 'invoices.bank_account_choice', value, idempotencyKey: `allow-${value}-${++n}` }),
    uses: (bankAccountId, more = {}) => must('bank_account_uses', { bankAccountId, ...more }),
  };
  return w;
}

function world() {
  const deps = { store: new SqliteStore({ clock: fixedClock(AT) }), clock: fixedClock(AT), ids: sequenceIdGen(), actor: 'studio' };
  return company(deps, 'Muster Werkstatt');
}

test('one currency at a time: the other keeps its account, a dead one beside it does not block, and taking it away brings the profile back', () => {
  const w = world();
  const [chf, eur, chf2] = [w.bank('Alt'), w.bank('Euro', 'EUR'), w.bank('Neu')];
  const c = w.customer('Beispiel Handel');
  assert.equal(w.paidInto(c), PROFILE, 'nobody chose: as before');
  w.must('set_invoice_account', { currency: 'EUR', bankAccountId: eur });
  w.must('set_invoice_account', { currency: 'chf', bankAccountId: chf });
  assert.equal(w.must('settings_get', { key: 'invoices.bank_account_by_currency' }).setting.value, `EUR=${eur},CHF=${chf}`);
  assert.equal(w.paidInto(c), w.iban(chf));
  assert.equal(w.paidInto(c, 'EUR'), w.iban(eur));

  w.must('archive_bank_account', { bankAccountId: eur });
  const r = w.must('set_invoice_account', { currency: 'CHF', bankAccountId: chf2 });
  assert.deepEqual(r.defaults.map((d) => [d.currency, d.bankAccountId, d.source]), [['CHF', chf2, 'mapping'], ['EUR', null, null]]);
  w.must('set_invoice_account', { currency: 'EUR', bankAccountId: null });
  w.must('set_invoice_account', { currency: 'CHF', bankAccountId: null });
  assert.equal(w.paidInto(c), PROFILE);
  assert.equal(w.must('settings_get', { key: 'invoices.bank_account_by_currency' }).setting.overridden, false);
});

test('a customer has an account of their own, one invoice another; both wait for the setting, and an issued invoice keeps its account', () => {
  const w = world();
  const [a, b, eur] = [w.bank('Kunde'), w.bank('Einzeln'), w.bank('Euro', 'EUR')];
  const [mine, other] = [w.customer('Beispiel Handel'), w.customer('Muster Bau')];
  const refused = w.call('set_invoice_account', { contactId: mine, bankAccountId: a });
  assert.deepEqual([refused.error, refused.setting, refused.value], ['setting_off', 'invoices.bank_account_choice', 'per_currency']);
  w.allow('per_customer');
  w.must('set_invoice_account', { contactId: mine, bankAccountId: a });
  const first = w.draft(mine);
  ok(w.issue(first));
  assert.deepEqual([w.frozen(first).iban, w.frozen(first).source, w.frozen(first).bankAccountId], [w.iban(a), 'contact', a]);
  assert.equal(w.paidInto(other), PROFILE, 'another customer is not touched');
  assert.equal(w.paidInto(mine, 'EUR'), PROFILE, 'nor is an invoice in another currency');

  const draft = w.draft(mine);
  assert.equal(w.call('set_invoice_account', { documentId: draft, bankAccountId: b }).error, 'setting_off', 'per_customer opens no single invoice');
  w.allow('per_invoice');
  w.must('set_invoice_account', { documentId: draft, bankAccountId: b });
  const listed = w.must('list_invoice_accounts');
  assert.deepEqual(listed.chosen.map((c) => [c.scope, c.scopeId, c.bankAccountId, c.customer]), [['contact', mine, a, 'Beispiel Handel'], ['document', draft, b, 'Beispiel Handel']]);
  // The setting goes back: what was chosen stays, so no money changes its way by itself.
  w.allow('per_currency');
  ok(w.issue(draft));
  assert.deepEqual([w.frozen(draft).iban, w.frozen(draft).source], [w.iban(b), 'document']);
  assert.equal(w.call('set_invoice_account', { documentId: draft, bankAccountId: null }).reason, 'issued_keeps_its_account');
  assert.equal(w.paidInto(mine), w.iban(a));

  w.must('set_invoice_account', { contactId: mine, bankAccountId: null });
  assert.equal(w.paidInto(mine), PROFILE);
  assert.equal(w.frozen(first).iban, w.iban(a), 'the issued one keeps it');
  // Nothing chosen may carry another currency than the bill.
  w.allow('per_invoice');
  assert.equal(w.call('set_invoice_account', { documentId: w.draft(mine), bankAccountId: eur }).error, 'currency_mismatch');
});

test('a chosen account that is put away refuses the invoice, under allow too, and the archive says whose it was', () => {
  const w = world();
  const a = w.bank('Kunde');
  const c = w.customer('Beispiel Handel');
  w.allow('per_invoice');
  w.must('settings_set', { key: 'invoices.issue_without_payment_part', value: 'allow', idempotencyKey: 'bare' });
  w.must('set_invoice_account', { contactId: c, bankAccountId: a });
  const id = w.draft(c);
  w.must('set_invoice_account', { documentId: id, bankAccountId: a });
  assert.deepEqual(w.must('archive_bank_account', { bankAccountId: a }).chosenFor, { customers: 1, drafts: 1, issuedWithoutAccount: 0 });
  const entries = () => w.db.prepare('SELECT COUNT(*) AS n FROM journal_entry').get().n;
  const before = entries();
  const refused = w.issue(id);
  assert.deepEqual([refused.error, refused.reason, refused.chosenFor], ['bank_account_not_found', 'archived', 'document']);
  assert.equal(entries(), before, 'nothing is booked');
  w.must('set_invoice_account', { documentId: id, bankAccountId: null });
  assert.equal(w.call('issue_invoice', { invoiceId: id, idempotencyKey: 'again' }).chosenFor, 'contact');
  w.must('set_invoice_account', { contactId: c, bankAccountId: null });
  ok(w.call('issue_invoice', { invoiceId: id, idempotencyKey: 'third' }));
  assert.equal(w.frozen(id).iban, PROFILE);
});

test('the change of bank: every place that named the old account names the new one, and the old one says what is left', () => {
  const w = world();
  const old = w.bank('Alte Bank', 'CHF', PROFILE);
  const next = w.bank('Neue Bank');
  const eur = w.bank('Euro', 'EUR');
  const [c, d] = [w.customer('Beispiel Handel'), w.customer('Muster Bau')];
  w.allow('per_invoice');
  const open = w.draft(c);
  ok(w.issue(open));
  w.must('set_invoice_account', { contactId: c, bankAccountId: old });
  const draft = w.draft(d);
  w.must('set_invoice_account', { documentId: draft, bankAccountId: old });
  const before = w.uses(old);
  assert.equal(idle(before), false);
  assert.deepEqual(before.uses.invoices, [{ currency: 'CHF', source: 'workspace' }, { currency: 'EUR', source: 'workspace' }].filter((x) => before.uses.invoices.some((y) => y.currency === x.currency)));
  assert.deepEqual([before.uses.customers.count, before.uses.draftInvoices.count, before.uses.openInvoices.count, before.uses.companyProfile], [1, 1, 1, true]);
  assert.equal(before.uses.openInvoices.list[0].openMinor, 10810);

  assert.equal(w.call('set_invoice_account', { replacesBankAccountId: old, bankAccountId: eur }).error, 'currency_mismatch');
  assert.equal(w.call('set_invoice_account', { replacesBankAccountId: old, bankAccountId: null }).error, 'invalid_input');
  const moved = w.must('set_invoice_account', { replacesBankAccountId: old, bankAccountId: next, idempotencyKey: 'change' });
  assert.deepEqual([moved.currencies, moved.customers, moved.drafts, moved.companyProfileNamesOld], [['CHF'], 1, 1, true]);
  assert.deepEqual(w.must('set_invoice_account', { replacesBankAccountId: old, bankAccountId: next, idempotencyKey: 'change' }), moved, 'the same key changes nothing twice');
  ok(w.issue(draft));
  assert.equal(w.frozen(draft).iban, w.iban(next));
  assert.equal(w.paidInto(c), w.iban(next));
  assert.equal(w.frozen(open).iban, PROFILE, 'the open invoice still asks for the old account');

  // The customer pays the open one into the old account, and is named as one who has to be told.
  w.must('record_payment', { intent: 'post_payment', direction: 'incoming', date: DAY, amountMinor: 10810, currency: 'CHF', bankAccountId: w.accId('1020'), allocations: [{ targetKind: 'document', targetId: open, amountMinor: 10810 }], idempotencyKey: 'pay' });
  const after = w.uses(old, { paidInSince: DAY });
  assert.deepEqual(after.paidIn, [{ contactId: c, payer: 'Beispiel Handel', currency: 'CHF', payments: 1, amountMinor: 10810, lastDay: DAY }]);
  assert.deepEqual([after.uses.customers.count, after.uses.draftInvoices.count, after.uses.openInvoices.count], [0, 0, 0]);
  assert.deepEqual(w.uses(old, { paidInSince: '2026-11-21' }).paidIn, []);
});

const ADDRESS = { street: 'Musterweg', buildingNo: '1', zip: '9998', town: 'Musterwil', country: 'CH' };
const QR_IBAN = 'CH4431999123000889012';
const at = (w, instant) => {
  w.deps.clock = fixedClock(instant);
  w.must('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.94', asOf: instant.slice(0, 10), source: 'manual', method: 'daily', idempotencyKey: `fx-${instant}` });
};
const remind = (w, debtorId) => {
  const { runId } = w.must('propose_dunning_run', { idempotencyKey: 'dr' });
  w.must('issue_dunning_run', { runId, confirmed: true, idempotencyKey: 'di' });
  return w.must('get_dunning_pdf', { runId, debtorId }).pdf.qrParts;
};

test('the change of bank carries over the one EUR account, which stopped being the only one when the new one was opened', () => {
  const w = world();
  w.must('set_creditor_profile', { creditorName: 'Muster', address: ADDRESS, qrIban: QR_IBAN });
  const old = w.bank('Euro alt', 'EUR');
  const c = w.customer('Beispiel Handel');
  assert.equal(w.paidInto(c, 'EUR'), w.iban(old));
  const next = w.bank('Euro neu', 'EUR');
  const moved = w.must('set_invoice_account', { replacesBankAccountId: old, bankAccountId: next });
  assert.deepEqual(moved.currencies, ['EUR']);
  assert.equal(w.paidInto(c, 'EUR'), w.iban(next));
  // One that was never named moves nothing.
  const [x, y] = [w.bank('Dritte', 'EUR'), w.bank('Vierte', 'EUR')];
  assert.deepEqual(w.must('set_invoice_account', { replacesBankAccountId: x, bankAccountId: y }).currencies, []);
  assert.equal(w.paidInto(c, 'EUR'), w.iban(next));
});

test('an open invoice issued without a payment part: its choice still counts for the reminder, is said and moves with the bank', () => {
  const w = world();
  const [old, next] = [w.bank('Alt'), w.bank('Neu')];
  const c = w.customer('Beispiel Handel');
  w.allow('per_invoice');
  w.must('settings_set', { key: 'invoices.issue_without_payment_part', value: 'allow', idempotencyKey: 'bare' });
  w.must('settings_set', { key: 'dunning.frozen_null_account', value: 'current', idempotencyKey: 'current' });
  const id = w.draft(c);
  w.must('set_invoice_account', { documentId: id, bankAccountId: old });
  w.db.prepare('UPDATE workspace SET creditor_address = NULL WHERE id = ?').run(w.workspaceId);
  ok(w.issue(id));
  assert.equal(w.frozen(id)?.iban ?? null, null);
  w.must('set_creditor_profile', { creditorName: 'Muster', address: ADDRESS, qrIban: PROFILE });
  assert.deepEqual([idle(w.uses(old)), w.uses(old).uses.openInvoices.list[0].askedBy, w.uses(old).uses.draftInvoices.count], [false, 'next_reminder', 0]);
  const moved = w.must('set_invoice_account', { replacesBankAccountId: old, bankAccountId: next });
  assert.deepEqual([moved.drafts, moved.issuedWithoutAccount], [0, 1]);
  assert.equal(idle(w.uses(old)), true, JSON.stringify(w.uses(old).uses));
  at(w, '2027-02-01T09:00:00.000Z');
  assert.equal(remind(w, c)[0].iban, w.iban(next));
  // The customer now holds a letter that asks for the new account, wherever the bank goes afterwards.
  const third = w.bank('Dritte');
  assert.equal(w.must('set_invoice_account', { replacesBankAccountId: next, bankAccountId: third }).issuedWithoutAccount, 1);
  // Which one a printed letter named is not on record: it stands on every account, posted, sent or neither.
  for (const a of [old, next, third]) assert.deepEqual([idle(w.uses(a)), w.uses(a).uses.openInvoicesNotOnRecord.count + w.uses(a).uses.openInvoices.count], [false, 1]);
  assert.equal(w.uses(next).uses.openInvoicesNotOnRecord.list[0].documentId, id);
  // No reminder names a choice under `none`, and it still moves with the bank.
  w.must('set_invoice_account', { documentId: id, bankAccountId: old });
  w.must('settings_set', { key: 'dunning.frozen_null_account', value: 'none', idempotencyKey: 'none' });
  assert.equal(w.uses(old).uses.openInvoices.count, 0);
  assert.equal(w.must('set_invoice_account', { replacesBankAccountId: old, bankAccountId: third }).issuedWithoutAccount, 1);
  w.must('set_invoice_account', { documentId: id, bankAccountId: null });
  w.must('record_payment', { intent: 'post_payment', direction: 'incoming', date: '2027-02-01', amountMinor: 10810, currency: 'CHF', bankAccountId: w.accId('1020'), allocations: [{ targetKind: 'document', targetId: id, amountMinor: 10810 }], idempotencyKey: 'pay' });
  assert.equal(w.uses(old).uses.openInvoicesNotOnRecord.count, 0, 'paid: nobody is asked any more');
});

test('an account a reminder asked for keeps that invoice while that invoice is open', () => {
  const deps = { store: new SqliteStore({ clock: fixedClock('2026-11-10T09:00:00.000Z') }), clock: fixedClock('2026-11-10T09:00:00.000Z'), ids: sequenceIdGen(), actor: 'studio' };
  const w = company(deps, 'Muster Werkstatt');
  at(w, '2026-11-10T09:00:00.000Z');
  w.must('set_creditor_profile', { creditorName: 'Muster', address: ADDRESS, qrIban: QR_IBAN });
  w.allow('per_customer');
  const [one, two] = [w.bank('Eins', 'EUR'), w.bank('Zwei', 'EUR')];
  const c = w.customer('Beispiel Handel');
  const id = w.draft(c, 'EUR');
  ok(w.issue(id));
  assert.equal(w.frozen(id).iban, QR_IBAN);
  w.must('set_invoice_account', { contactId: c, bankAccountId: two });
  at(w, '2027-02-01T09:00:00.000Z');
  assert.equal(remind(w, c)[0].iban, w.iban(two));
  w.must('set_invoice_account', { contactId: c, bankAccountId: one });
  assert.deepEqual(w.uses(two).uses.openInvoices.list.map((i) => [i.documentId, i.askedBy]), [[id, 'reminder']]);
  assert.equal(w.uses(one).uses.openInvoices.count, 0);
});

test('a reminder taken back before it left asked nobody: the account it named holds no open invoice', () => {
  const deps = { store: new SqliteStore({ clock: fixedClock('2026-11-10T09:00:00.000Z') }), clock: fixedClock('2026-11-10T09:00:00.000Z'), ids: sequenceIdGen(), actor: 'studio' };
  const w = company(deps, 'Muster Werkstatt');
  at(w, '2026-11-10T09:00:00.000Z');
  w.must('set_creditor_profile', { creditorName: 'Muster', address: ADDRESS, qrIban: QR_IBAN });
  w.allow('per_customer');
  const [one, two] = [w.bank('Eins', 'EUR'), w.bank('Zwei', 'EUR')];
  const c = w.customer('Beispiel Handel');
  const id = w.draft(c, 'EUR');
  ok(w.issue(id));
  w.must('set_invoice_account', { contactId: c, bankAccountId: two });
  at(w, '2027-02-01T09:00:00.000Z');
  assert.equal(remind(w, c)[0].iban, w.iban(two));
  w.must('set_invoice_account', { contactId: c, bankAccountId: one });
  assert.equal(w.uses(two).uses.openInvoices.count, 1);
  w.must('extend_invoice_due_date', { documentId: id, newDueDate: '2027-03-31', idempotencyKey: 'longer' });
  const { runId } = w.db.prepare('SELECT run_id AS runId FROM dunning_item WHERE document_id = ?').get(id);
  w.call('send_dunning_run', { runId, confirmed: true, idempotencyKey: 'send' });
  assert.notEqual(w.db.prepare('SELECT taken_back_on AS day FROM dunning_item WHERE document_id = ?').get(id).day, null);
  assert.equal(w.uses(two).uses.openInvoices.count, 0);
});

test('an erased customer: the account chosen for them can be taken away, a new one cannot be chosen', () => {
  const w = world();
  w.allow('per_customer');
  const [one, two] = [w.bank('Eins'), w.bank('Zwei')];
  const c = w.customer('Beispiel Handel');
  w.must('set_invoice_account', { contactId: c, bankAccountId: one });
  w.must('contacts_anonymise', { contactId: c, idempotencyKey: 'erase' });
  assert.equal(w.call('set_invoice_account', { contactId: c, bankAccountId: two }).error, 'contact_erased');
  assert.equal(w.call('set_invoice_account', { contactId: c, bankAccountId: null, reason: 'Erfunden Muster' }).error, 'contact_erased');
  assert.ok(!idle(w.uses(one)));
  w.must('set_invoice_account', { contactId: c, bankAccountId: null });
  assert.ok(idle(w.uses(one)), JSON.stringify(w.uses(one)));
});

test('an open invoice is not lost when the IBAN of that account, or the company\'s, was changed since', () => {
  const w = world();
  const [a, b] = [w.bank('Alt'), w.bank('Neu')];
  const c = w.customer('Beispiel Handel');
  const byProfile = w.draft(c);
  ok(w.issue(byProfile));
  // The company profile's IBAN is no account of this book: the invoice is named on every account, not lost.
  assert.equal(w.uses(b).uses.openInvoicesNotOnRecord.count, 1);
  const own = w.bank('Hausbank', 'CHF', PROFILE);
  assert.deepEqual([w.uses(b).uses.openInvoicesNotOnRecord.count, w.uses(own).uses.openInvoices.count], [0, 1]);
  w.must('update_bank_account', { bankAccountId: own, iban: ibanOf(515151) });
  assert.deepEqual([w.uses(b).uses.openInvoicesNotOnRecord.count, w.uses(own).uses.openInvoicesNotOnRecord.count], [1, 1]);
  w.must('set_creditor_profile', { creditorName: 'Muster', address: ADDRESS, qrIban: ibanOf(424242) });
  assert.deepEqual(w.uses(b).uses.openInvoicesNotOnRecord.list.map((i) => i.documentId), [byProfile]);
  w.must('set_creditor_profile', { creditorName: 'Muster', address: ADDRESS, qrIban: PROFILE });
  w.must('set_invoice_account', { currency: 'CHF', bankAccountId: a });
  const id = w.draft(c);
  ok(w.issue(id));
  w.must('set_invoice_account', { replacesBankAccountId: a, bankAccountId: b });
  w.must('update_bank_account', { bankAccountId: a, iban: ibanOf(777777) });
  assert.deepEqual([idle(w.uses(a)), w.uses(a).uses.openInvoices.list.map((i) => [i.documentId, i.askedBy])], [false, [[id, 'invoice']]]);
});

test('a choice in a currency the new account does not hold stays and is counted', () => {
  const w = world();
  const [a, eur] = [w.bank('Alt'), w.bank('Euro neu', 'EUR')];
  const c = w.customer('Beispiel Handel');
  w.allow('per_customer');
  w.must('set_invoice_account', { contactId: c, bankAccountId: a });
  w.must('update_bank_account', { bankAccountId: a, currency: 'EUR' });
  const moved = w.must('set_invoice_account', { replacesBankAccountId: a, bankAccountId: eur });
  assert.deepEqual([moved.customers, moved.notMoved], [0, 1]);
  assert.deepEqual(w.must('list_invoice_accounts').chosen.map((x) => [x.currency, x.bankAccountId]), [['CHF', a]]);
});

test('an account nobody uses has nothing on it, and a planned flow or a setting takes that away', () => {
  const w = world();
  const a = w.bank('Reserve');
  assert.equal(idle(w.uses(a)), true, JSON.stringify(w.uses(a).uses));
  w.must('liquidity_flow_set', { label: 'Miete', direction: 'out', amountMinor: 100000, currency: 'CHF', firstDate: DAY, recurrence: 'monthly', bankAccountId: a, idempotencyKey: 'flow' });
  assert.deepEqual([idle(w.uses(a)), w.uses(a).uses.plannedFlows.count], [false, 1]);
  const b = w.bank('Zweite');
  w.must('set_invoice_account', { currency: 'CHF', bankAccountId: b });
  assert.deepEqual([idle(w.uses(b)), w.uses(b).uses.settings, w.uses(b).uses.invoices], [false, ['invoices.bank_account_by_currency'], [{ currency: 'CHF', source: 'mapping' }]]);
  assert.equal(w.call('bank_account_uses', { bankAccountId: 'nope' }).error, 'bank_account_not_found');
});

test('two companies: neither names, reads nor inherits the other one\'s account', () => {
  const w = world();
  const x = company(w.deps, 'Beispiel Verein');
  const [mine, theirs] = [w.bank('Meins'), x.bank('Ihres')];
  const [c, y] = [w.customer('Beispiel Handel'), x.customer('Fremd')];
  w.allow('per_invoice');
  x.allow('per_invoice');
  assert.equal(w.call('set_invoice_account', { contactId: c, bankAccountId: theirs }).error, 'bank_account_not_found');
  assert.equal(w.call('set_invoice_account', { contactId: y, bankAccountId: mine }).error, 'not_found');
  assert.equal(w.call('set_invoice_account', { documentId: x.draft(y), bankAccountId: mine }).error, 'not_found');
  assert.equal(w.call('bank_account_uses', { bankAccountId: theirs }).error, 'bank_account_not_found');
  // A row of the other company that names our customer and our draft is never read here.
  const id = w.draft(c);
  const put = x.db.prepare("INSERT INTO invoice_account_choice (id, workspace_id, scope_kind, scope_id, currency, bank_account_id, chosen_by, chosen_at) VALUES (?, ?, ?, ?, 'CHF', ?, 'studio', ?)");
  put.run('x1', x.workspaceId, 'contact', c, theirs, AT);
  put.run('x2', x.workspaceId, 'document', id, theirs, AT);
  ok(w.issue(id));
  assert.equal(w.frozen(id).iban, PROFILE);
  assert.deepEqual(w.must('list_invoice_accounts').chosen, []);
});

test('an agent only proposes it; a person approves, and an account that changed since asks again', () => {
  const w = world();
  const [a, b] = [w.bank('Kunde'), w.bank('Andere')];
  const c = w.customer('Beispiel Handel');
  w.allow('per_customer');
  const agent = { ...w.deps, actor: 'agent' };
  const propose = (verb, input) => ok(handleRest(verb, { workspaceId: w.workspaceId, ...input }, agent).body, verb);
  const approve = (actionId) => handleRest('approve_drafted_action', { workspaceId: w.workspaceId, actionId }, w.deps).body;
  assert.equal(w.call('set_invoice_account', { contactId: c, bankAccountId: a }, 'agent').error, 'human_only', 'never by itself, whatever the dial says');

  const p = propose('set_invoice_account', { contactId: c, bankAccountId: a, idempotencyKey: 'p1' });
  assert.equal(p.drafted, true);
  assert.equal(w.paidInto(c), PROFILE, 'nothing changed yet');
  ok(approve(p.actionId), 'approve');
  assert.equal(w.paidInto(c), w.iban(a));

  const stale = propose('set_invoice_account', { currency: 'CHF', bankAccountId: b, idempotencyKey: 'p2' });
  w.must('update_bank_account', { bankAccountId: b, iban: ibanOf(999999) });
  assert.equal(approve(stale.actionId).ok, false, 'another IBAN is another place for the money');

  // What a person chose after the proposal is not written over, for one customer and for the change of bank.
  const late = propose('set_invoice_account', { contactId: c, bankAccountId: b, idempotencyKey: 'p4' });
  const change = propose('set_invoice_account', { replacesBankAccountId: a, bankAccountId: b, idempotencyKey: 'p5' });
  w.must('set_invoice_account', { contactId: c, bankAccountId: null });
  assert.equal(approve(late.actionId).ok, false);
  assert.equal(approve(change.actionId).ok, false);
  w.must('set_invoice_account', { contactId: c, bankAccountId: a });

  // A proposed issue is judged against the account its card stood for.
  const id = w.draft(c);
  const issue = propose('issue_invoice', { invoiceId: id, idempotencyKey: 'p3' });
  w.must('set_invoice_account', { contactId: c, bankAccountId: b });
  assert.equal(approve(issue.actionId).ok, false);
});

test('merged customers: the chosen account follows where the survivor has none, else the survivor keeps its own and the merge says so', () => {
  const w = world();
  const [a, b] = [w.bank('Eins'), w.bank('Zwei')];
  const [x, y, z] = [w.customer('Beispiel Handel'), w.customer('Beispiel Handel AG'), w.customer('B. Handel')];
  w.allow('per_customer');
  w.must('set_invoice_account', { contactId: x, bankAccountId: a });
  const merge = (sourceId, targetId) => w.must('contacts_merge', { sourceId, targetId, confirmed: true, idempotencyKey: `m-${sourceId}` });
  assert.deepEqual(merge(x, y).merged.invoiceAccountsNotMoved, []);
  assert.equal(w.paidInto(y), w.iban(a));
  assert.equal(w.call('set_invoice_account', { contactId: x, bankAccountId: b }).reason, 'merged');
  w.must('set_invoice_account', { contactId: z, bankAccountId: b });
  assert.deepEqual(merge(z, y).merged.invoiceAccountsNotMoved, [b]);
  assert.equal(w.paidInto(y), w.iban(a));
  assert.equal(w.uses(b).uses.customers.count, 0, 'a merged duplicate holds no account');
});

test('a forecast on one account counts the invoice to come where this customer pays', () => {
  const w = world();
  const [a, b] = [w.bank('Eins'), must2(w)];
  const c = w.customer('Beispiel Handel');
  w.allow('per_customer');
  w.must('set_invoice_account', { currency: 'CHF', bankAccountId: a });
  w.must('set_invoice_account', { contactId: c, bankAccountId: b });
  w.must('create_recurring_schedule', { contactId: c, currency: 'CHF', interval: 'monthly', anchorDate: '2026-12-01', dueDays: 10, lines: [{ description: 'Pauschale', unitPriceMinor: 10000, taxCode: 'UST81' }], idempotencyKey: 'serie' });
  const flows = (bankAccountId) => w.must('liquidity_forecast', { horizonDays: 60, bankAccountIds: [bankAccountId] });
  const text = (r) => JSON.stringify(r.flows ?? r);
  assert.match(text(flows(b)), /10810/);
  assert.doesNotMatch(text(flows(a)).replace(/other_account.*$/, ''), /10810/);
});

function must2(w) {
  const ledger = w.must('create_account', { number: '1021', name: 'Zweite Bank', type: 'asset' });
  return w.must('create_bank_account', { name: 'Zwei', iban: ibanOf(77), currency: 'CHF', ledgerAccountId: ledger.account?.id ?? ledger.accountId, idempotencyKey: 'b1021' }).bankAccountId;
}

test('exactly one place, a known currency, an account by name; the REST door does the same', () => {
  const w = world();
  const a = w.bank('Eins');
  assert.equal(w.call('set_invoice_account', { bankAccountId: a }).error, 'invalid_input');
  assert.equal(w.call('set_invoice_account', { bankAccountId: a, currency: 'CHF', contactId: 'x' }).error, 'invalid_input');
  assert.equal(w.call('set_invoice_account', { bankAccountId: a, currency: 'USD' }).field, 'currency');
  assert.equal(w.call('set_invoice_account', { currency: 'CHF' }).field, 'bankAccountId');
  const r = handleRest('set_invoice_account', { workspaceId: w.workspaceId, bankAccountId: a, currency: 'CHF', idempotencyKey: 'rest' }, w.deps);
  assert.deepEqual([r.status, r.body.bankAccountId], [200, a]);
});
