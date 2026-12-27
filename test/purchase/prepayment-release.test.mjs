// @ts-nocheck
/**
 * A47 US-A47.5: one set-off of a supplier prepayment is taken back (docs/planning/lane-rulings/prepayment-release-paper.md).
 * After every step, now and as of the days between, account 2000 off the journal equals the open bills and account 1190 the
 * open prepayments. SYNTHETIC BY CONSTRUCTION: every name and amount is invented; the IBANs are published examples.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { world as bankWorld, must, secondWorkspace, SAVINGS_IBAN } from '../banking/bank-inbox-support.mjs';
import { payablesBalance } from './support.mjs';
import { createContact } from '../../dist/core/sales/index.js';
import { createAccount } from '../../dist/core/accounts/accounts.js';
import { lockPeriod } from '../../dist/core/ledger/index.js';
import { reverseEntry } from '../../dist/core/ledger/reverseEntry.js';
import { recordPayment, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';
import { setCreditorBankProfile, createPaymentBatch, discardPaymentBatch } from '../../dist/core/banking/index.js';
import { systemIdGen } from '../../dist/core/ids.js';
import { makeContext } from '../../dist/core/context.js';
import { err } from '../../dist/core/result.js';
import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import {
  applySupplierPrepayment, applyVendorCredit, createSupplierPrepayment, createVendorCredit, getVendorBill, listSupplierPrepayments, listVendorBills,
  postVendorCredit, recordExpense, refundSupplierPrepayment, releaseSupplierPrepaymentApplication, releaseVendorCreditApplication, setVendorBillHold,
  vendorStatement, voidSupplierPrepayment, writeOffMigratedVendorBill,
} from '../../dist/core/purchase/index.js';
import { datesAheadOfVendor } from '../../dist/core/purchase/vendorCredit.js';
import { supplierPrepaymentsOpenAsOf } from '../../dist/core/purchase/prepaymentFacts.js';
import { openPayablesAsOf, workspaceBaseOpenMinor } from '../../dist/core/purchase/reads.js';

const VERB = 'release_supplier_prepayment_application';

/** The acts of one book; the world's clock stands on 19.07.2026. */
function acts(t, prefix = 'pr') {
  let n = 0;
  const k = () => `${prefix}-${(n += 1)}`;
  const db = t.store.db;
  must(createAccount(t.ctx, { number: '1190', name: 'Geleistete Anzahlungen', type: 'asset', idempotencyKey: k() }));
  const w = {
    t, k,
    vendor: (name) => must(createContact(t.ctx, { partyRole: 'vendor', name, idempotencyKey: k() })).contact.id,
    bill: (vendorId, amountMinor = 108100) =>
      must(recordExpense(t.ctx, { vendorId, billDate: '2026-07-01', dueDate: '2026-07-31', amountMinor, amountIsGross: true, taxCode: 'VST-M', expenseAccountId: t.acc('6500'), vendorReference: k(), idempotencyKey: k() })).vendorBillId,
    prepay: (vendorId, amountMinor = 40000) => must(createSupplierPrepayment(t.ctx, { vendorId, amountMinor, date: '2026-07-02', bankAccountId: t.bankId, idempotencyKey: k() })).supplierPrepaymentId,
    credit: (vendorId, amountMinor) => {
      const id = must(createVendorCredit(t.ctx, { vendorId, creditDate: '2026-07-02', amountMinor, taxCode: 'VST-M', expenseAccountId: t.acc('6500'), vendorReference: k(), idempotencyKey: k() })).vendorCreditId;
      must(postVendorCredit(t.ctx, { vendorCreditId: id, idempotencyKey: k() }));
      return id;
    },
    apply: (supplierPrepaymentId, vendorBillId, amountMinor = 30000, date = '2026-07-05') =>
      applySupplierPrepayment(t.ctx, { supplierPrepaymentId, vendorBillId, amountMinor, date, idempotencyKey: k() }),
    setOff: (...a) => must(w.apply(...a)).applicationId,
    release: (applicationId, date = '2026-07-15', over = {}) => releaseSupplierPrepaymentApplication(t.ctx, { applicationId, date, idempotencyKey: k(), ...over }),
    refund: (supplierPrepaymentId, amountMinor, date) => refundSupplierPrepayment(t.ctx, { supplierPrepaymentId, amountMinor, bankAccountId: t.bankId, date, idempotencyKey: k() }),
    void: (supplierPrepaymentId, date) => voidSupplierPrepayment(t.ctx, { supplierPrepaymentId, date, idempotencyKey: k() }),
    pay: (vendorBillId, amountMinor, date) =>
      must(recordPayment(t.ctx, { direction: 'outgoing', date, amountMinor, bankAccountId: t.bankId, allocations: [{ vendorBillId, amountMinor }], intent: PAYMENT_INTENTS.record, idempotencyKey: k() })),
    openBill: (id) => must(getVendorBill(t.ctx, { vendorBillId: id })).vendorBill.openMinor,
    prepayment: (id) => must(listSupplierPrepayments(t.ctx, {})).prepayments.find((p) => p.id === id),
    entryOf: (applicationId) => db.prepare('SELECT entry_id FROM supplier_prepayment_application WHERE id = ?').pluck().get(applicationId),
    entries: () => db.prepare('SELECT COUNT(*) FROM journal_entry').pluck().get(),
    releases: () => db.prepare('SELECT * FROM supplier_prepayment_application_release ORDER BY rowid').all(),
    dump: () => JSON.stringify(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}"`).all()])),
  };
  return w;
}

/** A supplier with a posted bill of 1'081.00 of 01.07. and an Anzahlung of 400.00 of 02.07. */
function book(opts = {}) {
  const w = acts(bankWorld({ realPeriods: true, ...opts }));
  w.v = w.vendor('Holzbau Beispiel AG');
  must(setCreditorBankProfile(w.t.ctx, { vendorId: w.v, iban: SAVINGS_IBAN, idempotencyKey: w.k() }));
  w.b = w.bill(w.v);
  w.p = w.prepay(w.v);
  return w;
}

/** An account off the journal as of a day, debit less credit. */
const balance = (t, number, day = '9999-12-31') =>
  t.store.db
    .prepare(`SELECT COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) FROM journal_line l JOIN account a ON a.id = l.account_id JOIN journal_entry e ON e.id = l.entry_id
               WHERE a.workspace_id = ? AND a.number = ? AND e.status = 'posted' AND e.date <= ?`)
    .pluck()
    .get(t.workspaceId, number, day);

/** Every entry balances; 2000 equals the open bills and 1190 the open prepayments of the supplier, now and on each day. */
function ties(w, days = []) {
  const lopsided = w.t.store.db.prepare('SELECT entry_id FROM journal_line GROUP BY entry_id HAVING SUM(base_debit_minor) <> SUM(base_credit_minor)').all();
  assert.deepEqual(lopsided, [], 'every entry balances');
  assert.equal(listVendorBills(w.t.ctx, {}).reconciled, true);
  assert.equal(balance(w.t, '1190'), must(listSupplierPrepayments(w.t.ctx, {})).openMinor, '1190 now');
  for (const day of days) {
    assert.equal(workspaceBaseOpenMinor(w.t.ctx, day), payablesBalance(w.t.store, w.t.workspaceId, day), `2000 as of ${day}`);
    const open = supplierPrepaymentsOpenAsOf(w.t.ctx, [w.v], day).reduce((sum, p) => sum + p.openMinor, 0);
    assert.equal(open, balance(w.t, '1190', day), `1190 as of ${day}`);
  }
}

const DAYS = ['2026-07-01', '2026-07-02', '2026-07-04', '2026-07-05', '2026-07-08', '2026-07-14', '2026-07-15', '2026-07-19', '2026-07-31'];

function refuses(w, act, code, detail = {}) {
  const before = w.dump();
  const res = act();
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.equal(res.error, code, JSON.stringify(res));
  for (const [key, value] of Object.entries(detail)) assert.deepEqual(res[key], value, key);
  assert.equal(w.dump(), before, 'a refusal leaves no trace');
  return res;
}

test('300.00 set off and taken back: 1\'081.00 and 400.00 open, one mirror entry; the day before still says 781.00 and 100.00', () => {
  const w = book();
  const app = w.setOff(w.p, w.b);
  assert.deepEqual([w.openBill(w.b), w.prepayment(w.p).openMinor], [78100, 10000]);
  const entries = w.entries();
  const res = must(w.release(app));
  assert.deepEqual([res.applicationId, res.supplierPrepaymentId, res.vendorBillId, res.amountMinor, res.releasedOn], [app, w.p, w.b, 30000, '2026-07-15']);
  assert.deepEqual([res.vendorBill.openMinor, res.supplierPrepayment.openMinor, res.supplierPrepayment.appliedMinor], [108100, 40000, 0]);
  assert.deepEqual([w.openBill(w.b), w.prepayment(w.p).openMinor], [108100, 40000]);
  assert.equal(w.entries(), entries + 1);

  const entry = w.t.store.db.prepare('SELECT date, source, status, reverses_entry_id FROM journal_entry WHERE id = ?').get(res.reversalEntryId);
  assert.deepEqual(entry, { date: '2026-07-15', source: 'reversal', status: 'posted', reverses_entry_id: w.entryOf(app) });
  const lines = w.t.store.db.prepare('SELECT a.number, l.debit_minor AS d, l.credit_minor AS c, l.tax_code AS tax FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? ORDER BY a.number').all(res.reversalEntryId);
  assert.deepEqual(lines, [{ number: '1190', d: 30000, c: 0, tax: null }, { number: '2000', d: 0, c: 30000, tax: null }]);

  const [row] = w.releases();
  assert.deepEqual([row.application_id, row.release_date, row.reversal_entry_id, row.actor], [app, '2026-07-15', res.reversalEntryId, w.t.ctx.actor]);
  const view = w.prepayment(w.p);
  assert.deepEqual(view.applications, []);
  assert.deepEqual(view.releasedApplications.map((a) => [a.id, a.vendorBillId, a.amountMinor, a.date, a.releasedOn, a.reversalEntryId]), [[app, w.b, 30000, '2026-07-05', '2026-07-15', res.reversalEntryId]]);

  for (const [day, bill, prepayment] of [['2026-07-04', 108100, 40000], ['2026-07-05', 78100, 10000], ['2026-07-14', 78100, 10000], ['2026-07-15', 108100, 40000]]) {
    assert.equal(must(listVendorBills(w.t.ctx, { openAsOf: day })).bills[0].openAsOfMinor, bill, `open list ${day}`);
    assert.equal(openPayablesAsOf(w.t.ctx, day).totalMinor, bill, `open payables ${day}`);
    assert.deepEqual(must(vendorStatement(w.t.ctx, { vendorId: w.v, asOf: day })).prepayments.map((p) => p.openMinor), [prepayment], `statement ${day}`);
  }
  ties(w, DAYS);
});

test('one key, one release: a double call writes one row and one entry, a second key is refused, a key for another set-off is a conflict', () => {
  const w = book();
  const app = w.setOff(w.p, w.b, 5000);
  const other = w.setOff(w.p, w.b, 6000);
  const input = { applicationId: app, date: '2026-07-15', idempotencyKey: 'rel-1' };
  const first = must(releaseSupplierPrepaymentApplication(w.t.ctx, input));
  const rows = w.dump();
  assert.deepEqual(releaseSupplierPrepaymentApplication(w.t.ctx, input), first);
  assert.equal(w.dump(), rows, 'the replay writes no row');
  refuses(w, () => w.release(app), 'already_released', { releasedOn: '2026-07-15', reversalEntryId: first.reversalEntryId });
  refuses(w, () => releaseSupplierPrepaymentApplication(w.t.ctx, { ...input, applicationId: other }), 'idempotency_key_conflict', { applicationId: app });
  refuses(w, () => w.release(first.releaseId), 'not_found');
  assert.equal(w.releases().length, 1);
  assert.equal(w.openBill(w.b), 108100 - 6000);
  ties(w, DAYS);
});

test('another workspace gets not_found, and may use the same key for its own set-off (§H-TENANT)', () => {
  const w = book();
  const app = w.setOff(w.p, w.b);
  const t = secondWorkspace(w.t);
  refuses(w, () => releaseSupplierPrepaymentApplication(t.ctx, { applicationId: app, date: '2026-07-15', idempotencyKey: 'SAME' }), 'not_found', { applicationId: app });
  const o = acts({ ...w.t, ...t }, 'other');
  const vendor = o.vendor('Zweitfirma Erfunden GmbH');
  const theirs = o.setOff(o.prepay(vendor, 5000), o.bill(vendor, 50000), 1000);
  const mine = must(releaseSupplierPrepaymentApplication(w.t.ctx, { applicationId: app, date: '2026-07-15', idempotencyKey: 'SAME' }));
  const second = must(releaseSupplierPrepaymentApplication(t.ctx, { applicationId: theirs, date: '2026-07-15', idempotencyKey: 'SAME' }));
  assert.deepEqual([mine.applicationId, second.applicationId], [app, theirs]);
  assert.deepEqual(w.releases().map((r) => [r.workspace_id, r.application_id]), [[w.t.workspaceId, app], [t.workspaceId, theirs]]);
});

test('the release row is frozen, one per set-off, per key and per entry in the table itself; set-off and entry stay as written', () => {
  const w = book();
  const app = w.setOff(w.p, w.b);
  const db = w.t.store.db;
  const written = JSON.stringify([db.prepare('SELECT * FROM supplier_prepayment_application').all(), db.prepare('SELECT * FROM journal_line WHERE entry_id = ?').all(w.entryOf(app))]);
  must(w.release(app));
  assert.equal(JSON.stringify([db.prepare('SELECT * FROM supplier_prepayment_application').all(), db.prepare('SELECT * FROM journal_line WHERE entry_id = ?').all(w.entryOf(app))]), written);
  assert.throws(() => db.prepare("UPDATE supplier_prepayment_application_release SET release_date = '2026-07-01'").run(), /supplier_prepayment_application_release_immutable/);
  assert.throws(() => db.prepare('DELETE FROM supplier_prepayment_application_release').run(), /supplier_prepayment_application_release_immutable/);
  const [row] = w.releases();
  const other = w.apply(w.p, w.b, 5000, '2026-07-16');
  const insert = (over) => {
    const r = { ...row, id: 'x', application_id: other.applicationId, reversal_entry_id: other.entryId, idempotency_key: 'free', ...over };
    db.prepare(`INSERT INTO supplier_prepayment_application_release (${Object.keys(r).join(', ')}) VALUES (${Object.keys(r).map((c) => `@${c}`).join(', ')})`).run(r);
  };
  assert.throws(() => insert({ application_id: app }), /UNIQUE/);
  assert.throws(() => insert({ idempotency_key: row.idempotency_key }), /UNIQUE/);
  assert.throws(() => insert({ reversal_entry_id: row.reversal_entry_id }), /UNIQUE/);
  insert({});
});

test('set off again afterwards, but not dated so that the Anzahlung or the bill is used twice on the days between', () => {
  const w = book();
  const first = w.setOff(w.p, w.b);
  must(w.release(first));
  // 400.00 on the Anzahlung, 300.00 used until 14.07.: 100.00 more fits on 12.07., 200.00 does not.
  refuses(w, () => w.apply(w.p, w.b, 20000, '2026-07-12'), 'invalid_input', { field: 'date', earliestDate: '2026-07-15' });
  const small = w.setOff(w.p, w.b, 10000, '2026-07-12');
  const again = w.setOff(w.p, w.b, 30000, '2026-07-15');
  assert.deepEqual([w.openBill(w.b), w.prepayment(w.p).openMinor], [68100, 0]);
  ties(w, [...DAYS, '2026-07-12']);
  refuses(w, () => w.release(first), 'already_released');
  must(w.release(again, '2026-07-16'));
  must(w.release(small, '2026-07-16'));
  assert.deepEqual([w.openBill(w.b), w.prepayment(w.p).openMinor], [108100, 40000]);
  ties(w, [...DAYS, '2026-07-12', '2026-07-16']);
});

test('the bill is not used twice either, whichever kind of set-off was taken back', () => {
  const w = book();
  must(w.release(w.setOff(w.p, w.b)));
  const credit = w.credit(w.v, 90000);
  const applyCredit = (date) => applyVendorCredit(w.t.ctx, { vendorCreditId: credit, applications: [{ vendorBillId: w.b, amountMinor: 90000 }], date, idempotencyKey: w.k() });
  refuses(w, () => applyCredit('2026-07-12'), 'invalid_input', { field: 'date', earliestDate: '2026-07-15' });
  const id = must(applyCredit('2026-07-15')).applicationIds[0];
  must(releaseVendorCreditApplication(w.t.ctx, { applicationId: id, date: '2026-07-17', idempotencyKey: w.k() }));
  refuses(w, () => w.apply(w.p, w.b, 40000, '2026-07-16'), 'invalid_input', { field: 'date', earliestDate: '2026-07-17' });
  must(w.apply(w.p, w.b, 40000, '2026-07-17'));
  ties(w, [...DAYS, '2026-07-16', '2026-07-17']);
});

test('the same money on ANOTHER bill counts too: an Anzahlung, a credit note, and an Anzahlung partly paid back', () => {
  const w = book();
  const other = w.bill(w.v);
  must(w.release(w.setOff(w.p, w.b)));
  // 300.00 of 400.00 stood on the first bill until 14.07.: 200.00 on the second bill of 12.07. would be used twice.
  refuses(w, () => w.apply(w.p, other, 20000, '2026-07-12'), 'invalid_input', { field: 'date', earliestDate: '2026-07-15' });
  must(w.apply(w.p, other, 20000, '2026-07-15'));
  ties(w, [...DAYS, '2026-07-12']);

  const c = book();
  const second = c.bill(c.v);
  const credit = c.credit(c.v, 40000);
  const applyCredit = (vendorBillId, amountMinor, date) => applyVendorCredit(c.t.ctx, { vendorCreditId: credit, applications: [{ vendorBillId, amountMinor }], date, idempotencyKey: c.k() });
  must(releaseVendorCreditApplication(c.t.ctx, { applicationId: must(applyCredit(c.b, 30000, '2026-07-05')).applicationIds[0], date: '2026-07-15', idempotencyKey: c.k() }));
  refuses(c, () => applyCredit(second, 20000, '2026-07-12'), 'invalid_input', { field: 'date', earliestDate: '2026-07-15' });
  must(applyCredit(second, 20000, '2026-07-15'));
  ties(c, [...DAYS, '2026-07-12']);

  // 200.00 set off until 14.07. and 200.00 paid back on 08.07.: nothing was left on 12.07.
  const r = book();
  const app = r.setOff(r.p, r.b, 20000);
  must(r.refund(r.p, 20000, '2026-07-08'));
  must(r.release(app));
  refuses(r, () => r.apply(r.p, r.b, 20000, '2026-07-12'), 'invalid_input', { field: 'date', earliestDate: '2026-07-15' });
  must(r.apply(r.p, r.b, 20000, '2026-07-15'));
  ties(r, [...DAYS, '2026-07-12']);
});

test('a release dated ahead is named to the payment run until its day', () => {
  const w = book();
  const app = w.setOff(w.p, w.b);
  must(w.release(app, '2026-07-25'));
  assert.deepEqual([w.openBill(w.b), w.prepayment(w.p).openMinor], [108100, 40000], 'a list without a day counts it at once');
  assert.deepEqual(datesAheadOfVendor(w.t.ctx, w.v, '2026-07-19'), [{ id: app, date: '2026-07-25' }]);
  assert.deepEqual(datesAheadOfVendor(w.t.ctx, w.v, '2026-07-25'), []);
  ties(w, [...DAYS, '2026-07-24', '2026-07-25']);
});

test('a refund keeps its day: between it and the release the statement shows the Anzahlung below zero, as 1190 stands', () => {
  const w = book();
  must(w.release(w.setOff(w.p, w.b)));
  must(w.refund(w.p, 40000, '2026-07-08'));
  const open = (day) => must(vendorStatement(w.t.ctx, { vendorId: w.v, asOf: day })).prepayments.map((p) => p.openMinor);
  assert.deepEqual([open('2026-07-05'), open('2026-07-08'), open('2026-07-14'), open('2026-07-15')], [[10000], [-30000], [-30000], []]);
  ties(w, DAYS);
});

test('a part refund stays; the void waits for the set-off and is never dated before it was taken back', () => {
  const r = book();
  const kept = r.setOff(r.p, r.b);
  must(r.refund(r.p, 10000, '2026-07-08'));
  must(r.release(kept));
  assert.equal(r.prepayment(r.p).openMinor, 30000);
  ties(r, DAYS);

  const w = book();
  const app = w.setOff(w.p, w.b);
  refuses(w, () => w.void(w.p, '2026-07-19'), 'already_settled');
  must(w.release(app));
  refuses(w, () => w.void(w.p, '2026-07-14'), 'invalid_input', { field: 'date', earliestDate: '2026-07-15' });
  must(w.void(w.p, '2026-07-15'));
  refuses(w, () => w.release(app), 'already_released');
  ties(w, DAYS);
});

test('the bill since: paid is open again by the amount, held is released, in a live run it is refused', () => {
  const p = book();
  const paid = p.setOff(p.p, p.b);
  p.pay(p.b, 78100, '2026-07-10');
  assert.equal(p.openBill(p.b), 0);
  must(p.release(paid));
  assert.equal(p.openBill(p.b), 30000);
  ties(p, [...DAYS, '2026-07-10']);

  const h = book();
  const held = h.setOff(h.p, h.b);
  must(setVendorBillHold(h.t.ctx, { vendorBillId: h.b, hold: true, reason: 'Ware fehlt', idempotencyKey: h.k() }));
  assert.equal(h.apply(h.p, h.b, 5000).error, 'bill_on_hold', 'the hold stops a set-off');
  must(h.release(held));
  assert.equal(h.openBill(h.b), 108100);

  const w = book();
  const app = w.setOff(w.p, w.b);
  const { batchId } = must(createPaymentBatch(w.t.ctx, { bankAccountId: w.t.bankAccountId, items: [{ vendorBillId: w.b }], executionDate: '2026-07-20', idempotencyKey: w.k() }));
  refuses(w, () => w.release(app), 'in_payment_run', { batchId, applicationId: app, vendorBillId: w.b });
  must(discardPaymentBatch(w.t.ctx, { batchId, idempotencyKey: w.k() }));
  must(w.release(app));
  ties(w, DAYS);
});

test('a carried-over bill whose rest was written off keeps its set-off: 2000 would owe on a bill nobody can pay', () => {
  const w = book();
  const app = w.setOff(w.p, w.b);
  // As a take-over leaves it: the bill is carried over and posted nothing of its own.
  const db = w.t.store.db;
  const triggers = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'vendor_bill'").all();
  for (const { name } of triggers) db.exec(`DROP TRIGGER "${name}"`);
  db.prepare("UPDATE vendor_bill SET origin = 'migrated' WHERE id = ?").run(w.b);
  for (const { sql } of triggers) db.exec(sql);
  must(writeOffMigratedVendorBill(w.t.ctx, { vendorBillId: w.b, offsetAccountId: w.t.acc('6500'), reason: 'Verjährt', date: '2026-07-10', idempotencyKey: w.k() }));
  refuses(w, () => w.release(app), 'already_void', { vendorBillId: w.b });
});

test('dates, locks, ids and rights: nothing before the set-off or into a locked month, today when no day is named', () => {
  const w = book();
  const app = w.setOff(w.p, w.b);
  refuses(w, () => w.release(app, '2026-07-04'), 'invalid_input', { field: 'date', earliestDate: '2026-07-05' });
  refuses(w, () => w.release(app, '15.07.2026'), 'invalid_input', { field: 'date' });
  refuses(w, () => w.release(''), 'invalid_input', { field: 'applicationId' });
  refuses(w, () => w.release(app, '2026-07-15', { idempotencyKey: '' }), 'invalid_input', { field: 'idempotencyKey' });
  for (const right of ['pay', 'post']) {
    const without = { ...w.t.ctx, capabilities: { assert: (c) => (c === right ? err('permission_denied', { capability: c }) : { ok: true }) } };
    refuses(w, () => releaseSupplierPrepaymentApplication(without, { applicationId: app, idempotencyKey: 'x' }), 'permission_denied', { capability: right });
  }
  assert.equal(must(releaseSupplierPrepaymentApplication(w.t.ctx, { applicationId: app, idempotencyKey: 'today' })).releasedOn, '2026-07-19');

  // The set-off lies in a month that is locked since: it is released on an open day, never in July.
  const l = book();
  const locked = l.setOff(l.p, l.b);
  must(lockPeriod(l.t.ctx, { period: '2026-07', kind: 'soft', reason: 'Monatsabschluss', idempotencyKey: l.k() }));
  refuses(l, () => l.release(locked, '2026-07-31'), 'period_locked');
  must(l.release(locked, '2026-08-01'));
  ties(l, [...DAYS, '2026-08-01']);
});

test('a raw reversal ends the set-off as well: the release answers already_released, and neither is undone back', () => {
  const w = book();
  const raw = w.setOff(w.p, w.b, 5000);
  const reversalId = must(reverseEntry(w.t.ctx, { entryId: w.entryOf(raw), date: '2026-07-15', idempotencyKey: w.k() })).reversalId;
  refuses(w, () => w.release(raw), 'already_released', { releasedOn: '2026-07-15', reversalEntryId: reversalId });
  assert.deepEqual(w.prepayment(w.p).releasedApplications.map((a) => a.id), [raw]);
  const app = w.setOff(w.p, w.b, 6000);
  const released = must(w.release(app));
  refuses(w, () => reverseEntry(w.t.ctx, { entryId: w.entryOf(app), idempotencyKey: w.k() }), 'already_reversed');
  refuses(w, () => reverseEntry(w.t.ctx, { entryId: released.reversalEntryId, idempotencyKey: w.k() }), 'owned_by', { verb: 'apply_supplier_prepayment' });
  ties(w, DAYS);
});

test('another process finishes while ours waits for the lock: one row and one entry, its answer or the conflict', (t) => {
  for (const [sameSetOff, key, error] of [[true, 'raced', null], [false, 'raced', 'idempotency_key_conflict'], [true, 'theirs', 'already_released']]) {
    const w = book();
    const app = w.setOff(w.p, w.b, 5000);
    const other = w.setOff(w.p, w.b, 6000);
    const entries = w.entries();
    const remember = w.t.store.rememberIdempotent.bind(w.t.store);
    let first;
    const mock = t.mock.method(w.t.store, 'rememberIdempotent', (...a) => {
      if (first !== undefined) return remember(...a);
      first = null;
      first = must(releaseSupplierPrepaymentApplication(w.t.ctx, { applicationId: sameSetOff ? app : other, date: '2026-07-15', idempotencyKey: key }));
      return a[3]();
    });
    const ours = releaseSupplierPrepaymentApplication(w.t.ctx, { applicationId: app, date: '2026-07-15', idempotencyKey: 'raced' });
    mock.mock.restore();
    if (error === null) assert.deepEqual(ours, first);
    else assert.deepEqual([ours.ok, ours.error], [false, error]);
    assert.deepEqual([w.releases().length, w.entries()], [1, entries + 1]);
    ties(w, DAYS);
  }
});

test('a run another process made while the release waited for the lock still refuses it, and nothing is written', (t) => {
  const w = book();
  const app = w.setOff(w.p, w.b);
  const remember = w.t.store.rememberIdempotent.bind(w.t.store);
  let batchId;
  const mock = t.mock.method(w.t.store, 'rememberIdempotent', (...a) => {
    if (batchId === undefined) {
      batchId = null;
      batchId = must(createPaymentBatch(w.t.ctx, { bankAccountId: w.t.bankAccountId, items: [{ vendorBillId: w.b }], executionDate: '2026-07-20', idempotencyKey: w.k() })).batchId;
    }
    return remember(...a);
  });
  const ours = w.release(app);
  mock.mock.restore();
  assert.deepEqual([ours.ok, ours.error, ours.batchId], [false, 'in_payment_run', batchId]);
  assert.equal(w.releases().length, 0);
  ties(w, DAYS);
});

test('the REST twin and the tool are the same act', () => {
  const w = book();
  const app = w.setOff(w.p, w.b);
  const deps = { store: w.t.store, clock: w.t.clock, ids: w.t.ids ?? systemIdGen, actor: 'studio', identitySource: 'local_client', embedder: true };
  const body = { workspaceId: w.t.workspaceId, applicationId: app, date: '2026-07-15', idempotencyKey: 'wire' };
  const rest = handleRest(VERB, body, deps);
  assert.equal(rest.status, 200, JSON.stringify(rest.body));
  assert.equal(rest.body.applicationId, app);
  const tool = getAction(VERB).run(deps, body);
  assert.deepEqual([tool.ok, tool.releaseId], [true, rest.body.releaseId]);
  assert.equal(w.releases().length, 1);
});

test('a restored backup keeps the release: the same open amounts now and as of the day before', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-prepay-backup-'));
  mkdirSync(join(dir, 'main'), { recursive: true });
  const location = join(dir, 'main', 'till.db');
  const before = process.env.TILL_DB_PATH;
  process.env.TILL_DB_PATH = location;
  const w = book({ location });
  try {
    must(w.release(w.setOff(w.p, w.b)));
    const deps = { store: w.t.store, clock: w.t.clock, ids: systemIdGen, actor: 'studio', identitySource: 'local_client', supportDir: join(dir, 'support'), backupDir: join(dir, 'backups'), embedder: true };
    const call = (verb, input) => must(getAction(verb).run(deps, { idempotencyKey: w.k(), ...input }), verb);
    const backup = call('create_backup', { workspaceId: w.t.workspaceId });
    const restored = call('restore_backup', { source: backup.artifactRef, newWorkspaceName: 'Wiederhergestellt', confirmed: true });
    const ctx = makeContext(w.t.store, { workspaceId: restored.workspaceId, actor: 'studio', clock: w.t.clock, ids: systemIdGen });
    assert.deepEqual(['2026-07-14', '2026-07-15'].map((day) => openPayablesAsOf(ctx, day).totalMinor), [78100, 108100]);
    const row = w.t.store.db
      .prepare(`SELECT a.workspace_id AS app_ws, e.workspace_id AS entry_ws FROM supplier_prepayment_application_release r
                  JOIN supplier_prepayment_application a ON a.id = r.application_id JOIN journal_entry e ON e.id = r.reversal_entry_id AND e.reverses_entry_id = a.entry_id WHERE r.workspace_id = ?`)
      .get(ctx.workspaceId);
    assert.deepEqual(row, { app_ws: ctx.workspaceId, entry_ws: ctx.workspaceId }, 'the release names the restored set-off and entry');
  } finally {
    w.t.store.close();
    if (before === undefined) delete process.env.TILL_DB_PATH;
    else process.env.TILL_DB_PATH = before;
    rmSync(dir, { recursive: true, force: true });
  }
});
