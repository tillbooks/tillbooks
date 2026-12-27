// @ts-nocheck
/**
 * A49 US-A49.5, US-A49.6 and the locked month of US-A49.2 (slice 1 of run-with-credit-design.md): one set-off of a
 * supplier credit is taken back without voiding the credit; what a live payment run was made from stands; a set-off or a
 * release never lands in a locked month. A set-off and a release book nothing, so after every step account 2000, summed
 * here straight off the journal, must equal the open bills less the open credits. Every name and amount is invented; the
 * IBANs are published samples.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { world as bankWorld, must, secondWorkspace, SAVINGS_IBAN } from '../banking/bank-inbox-support.mjs';
import { payablesBalance } from './support.mjs';
import { createContact, mergeContacts } from '../../dist/core/sales/index.js';
import {
  recordExpense, createVendorCredit, postVendorCredit, applyVendorCredit, releaseVendorCreditApplication, refundVendorCredit,
  voidVendorCredit, getVendorCredit, getVendorBill, listVendorBills, vendorAging, vendorStatement, exportVendorBills,
} from '../../dist/core/purchase/index.js';
import { openPayablesAsOf, workspaceBaseOpenMinor } from '../../dist/core/purchase/reads.js';
import { recordPayment, reversePayment, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';
import {
  setCreditorBankProfile, createPaymentBatch, generatePain001, markBatchPaid, removePaymentBatchItem, discardPaymentBatch, getPaymentBatch,
} from '../../dist/core/banking/index.js';
import { lockPeriod } from '../../dist/core/ledger/index.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { systemIdGen } from '../../dist/core/ids.js';
import { makeContext } from '../../dist/core/context.js';
import { ledgerPorts } from '../../dist/core/ledger/index.js';
import { err } from '../../dist/core/result.js';
import { getAction } from '../../dist/api/registry.js';
import { envCopy, envCreate } from '../../dist/core/landscape/index.js';
import { handleRest } from '../../dist/api/rest.js';

const VERB = 'release_vendor_credit_application';
/** The run's day; the world's clock stands on 19.07.2026. */
const DAY = '2026-07-20';

/** The acts of one book, over the ids of its supplier, bill and credit. */
function acts(t, prefix = 'cr') {
  let n = 0;
  const k = () => `${prefix}-${(n += 1)}`;
  const vendor = (name) => must(createContact(t.ctx, { partyRole: 'vendor', name, idempotencyKey: k() })).contact.id;
  const bill = (vendorId, amountMinor = 108100, over = {}) =>
    must(recordExpense(t.ctx, { vendorId, billDate: '2026-07-01', dueDate: '2026-07-31', amountMinor, amountIsGross: true, taxCode: 'VST-M', expenseAccountId: t.acc('6500'), idempotencyKey: k(), ...over })).vendorBillId;
  const credit = (vendorId, amountMinor = 20000, creditDate = '2026-07-10', over = {}) => {
    const id = must(createVendorCredit(t.ctx, { vendorId, creditDate, amountMinor, taxCode: 'VST-M', expenseAccountId: t.acc('6500'), vendorReference: `GS-${n}`, idempotencyKey: k(), ...over })).vendorCreditId;
    must(postVendorCredit(t.ctx, { vendorCreditId: id, idempotencyKey: k() }));
    return id;
  };
  const w = {
    t, k, vendor, bill, credit,
    apply: (vendorCreditId, vendorBillId, amountMinor = 20000, date = '2026-07-11', key = k()) =>
      applyVendorCredit(t.ctx, { vendorCreditId, applications: [{ vendorBillId, amountMinor }], date, idempotencyKey: key }),
    setOff: (...a) => must(w.apply(...a)).applicationIds[0],
    release: (applicationId, date = '2026-07-15', over = {}) => releaseVendorCreditApplication(t.ctx, { applicationId, date, idempotencyKey: k(), ...over }),
    void: (vendorCreditId, over = {}) => voidVendorCredit(t.ctx, { vendorCreditId, date: '2026-07-18', idempotencyKey: k(), ...over }),
    pay: (vendorBillId, amountMinor, date = '2026-07-12') =>
      must(recordPayment(t.ctx, { direction: 'outgoing', date, amountMinor, bankAccountId: t.bankId, allocations: [{ vendorBillId, amountMinor }], intent: PAYMENT_INTENTS.record, idempotencyKey: k() })).paymentId,
    unpay: (paymentId) => reversePayment(t.ctx, { paymentId, date: '2026-07-18', intent: PAYMENT_INTENTS.reverse, idempotencyKey: k() }),
    run: (items, over = {}) => createPaymentBatch(t.ctx, { bankAccountId: t.bankAccountId, items, executionDate: DAY, idempotencyKey: k(), ...over }),
    openBill: (id) => getVendorBill(t.ctx, { vendorBillId: id }).vendorBill.openMinor,
    openCredit: (id) => getVendorCredit(t.ctx, { vendorCreditId: id }).vendorCredit.openMinor,
    entries: () => t.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry').get().n,
    releases: () => t.store.db.prepare('SELECT * FROM vendor_credit_application_release ORDER BY rowid').all(),
    /** Every row of every table: a refusal leaves no trace. */
    dump: () => JSON.stringify(t.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()
      .map(({ name }) => [name, t.store.db.prepare(`SELECT * FROM "${name}"`).all()])),
  };
  return w;
}

/** A supplier with a posted bill of 1'081.00 of 01.07. and a posted credit of 200.00 of 10.07. */
function book(opts = {}) {
  const w = acts(bankWorld({ realPeriods: true, ...opts }));
  w.v = w.vendor('Holzbau Beispiel AG');
  must(setCreditorBankProfile(w.t.ctx, { vendorId: w.v, iban: SAVINGS_IBAN, idempotencyKey: w.k() }));
  w.b = w.bill(w.v);
  w.c = w.credit(w.v);
  return w;
}

/** 2000 off the journal against the open list, now and as of each given day. */
function ties(w, days = []) {
  const list = listVendorBills(w.t.ctx, {});
  assert.equal(list.reconciled, true, `2000 drifted by ${list.reconciliationDifferenceMinor}`);
  for (const day of days) {
    assert.equal(workspaceBaseOpenMinor(w.t.ctx, day), payablesBalance(w.t.store, w.t.workspaceId, day), `2000 as of ${day}`);
  }
}

/** A refusal: its code, and not one row changed. */
function refuses(w, act, code, detail = {}) {
  const before = w.dump();
  const res = act();
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.equal(res.error, code, JSON.stringify(res));
  for (const [key, value] of Object.entries(detail)) assert.deepEqual(res[key], value, key);
  assert.equal(w.dump(), before, 'a refusal leaves no trace');
  return res;
}

test('200.00 set off against 1\'081.00 and released: 1\'081.00 and 200.00 open, nothing booked, 2000 ties; the day before still says 881.00', () => {
  const w = book();
  const app = w.setOff(w.c, w.b);
  assert.deepEqual([w.openBill(w.b), w.openCredit(w.c)], [88100, 0]);
  const entries = w.entries();
  const res = must(w.release(app, '2026-07-15', { reason: ' Falsche Rechnung ' }));
  assert.deepEqual([res.applicationId, res.vendorCreditId, res.vendorBillId, res.amountMinor, res.releasedOn], [app, w.c, w.b, 20000, '2026-07-15']);
  assert.deepEqual([res.vendorBill.openMinor, res.vendorCredit.openMinor], [108100, 20000]);
  assert.deepEqual([w.openBill(w.b), w.openCredit(w.c)], [108100, 20000]);
  assert.equal(w.entries(), entries, 'a release books nothing');
  ties(w, ['2026-07-10', '2026-07-11', '2026-07-14', '2026-07-15', '2026-07-31']);

  const [row] = w.releases();
  assert.deepEqual([row.application_id, row.release_date, row.reason, row.actor], [app, '2026-07-15', 'Falsche Rechnung', w.t.ctx.actor]);
  // The view keeps the two apart, so nobody adds up a set-off that was taken back.
  const view = getVendorCredit(w.t.ctx, { vendorCreditId: w.c }).vendorCredit;
  assert.deepEqual(view.applications, []);
  assert.deepEqual(view.releasedApplications.map((a) => [a.id, a.vendorBillId, a.amountMinor, a.date, a.releasedOn, a.releaseReason]), [[app, w.b, 20000, '2026-07-11', '2026-07-15', 'Falsche Rechnung']]);

  // Every reader as of a day: the open list, the ageing, the open payables, the statement, the export.
  for (const [day, bill, credit] of [['2026-07-10', 108100, 20000], ['2026-07-11', 88100, 0], ['2026-07-14', 88100, 0], ['2026-07-15', 108100, 20000]]) {
    const list = must(listVendorBills(w.t.ctx, { openAsOf: day }));
    assert.deepEqual([list.bills[0].openAsOfMinor, list.reconciled], [bill, true], `open list ${day}`);
    assert.equal(Object.values(list.bucketTotals).reduce((sum, n) => sum + n, 0), bill, `ageing ${day}`);
    assert.equal(openPayablesAsOf(w.t.ctx, day).totalMinor, bill, `open payables ${day}`);
    const items = must(vendorStatement(w.t.ctx, { vendorId: w.v, asOf: day })).items;
    assert.deepEqual(items.map((i) => i.openMinor).sort((a, b) => b - a), credit === 0 ? [bill] : [bill, -credit], `statement ${day}`);
    assert.match(must(exportVendorBills(w.t.ctx, { what: 'bills', openAsOf: day })).csv, new RegExp(`,${bill},${day}\\n$`), `export ${day}`);
  }
  assert.equal(must(vendorAging(w.t.ctx, {})).totalMinor, 108100);
});

test('released once: the same key answers the first row, a second key is refused, a key for another set-off is a conflict, another book does not see it', () => {
  const w = book();
  const app = w.setOff(w.c, w.b, 5000);
  const other = w.setOff(w.c, w.b, 6000);
  const input = { applicationId: app, date: '2026-07-15', idempotencyKey: 'rel-1' };
  const first = must(releaseVendorCreditApplication(w.t.ctx, input));
  const rows = w.dump();
  assert.deepEqual(releaseVendorCreditApplication(w.t.ctx, input), first);
  assert.equal(w.dump(), rows, 'the replay writes no row');
  refuses(w, () => w.release(app), 'already_released', { releaseId: first.releaseId, releasedOn: '2026-07-15' });
  refuses(w, () => releaseVendorCreditApplication(w.t.ctx, { ...input, applicationId: other }), 'idempotency_key_conflict', { applicationId: app });
  // «A release of a release»: it is no set-off, so there is nothing to take back.
  refuses(w, () => w.release(first.releaseId), 'not_found');

  const b = secondWorkspace(w.t);
  refuses(w, () => releaseVendorCreditApplication(b.ctx, { applicationId: other, date: '2026-07-15', idempotencyKey: 'rel-b' }), 'not_found');
  assert.equal(w.openBill(w.b), 108100 - 6000);
  assert.equal(w.releases().length, 1);
  ties(w);
});

test('two books, one key: each releases its own set-off, and neither hears of the other (§H-TENANT)', () => {
  const w = book();
  const app = w.setOff(w.c, w.b);
  const t = secondWorkspace(w.t);
  const o = acts({ ...w.t, ...t }, 'other');
  const vendor = o.vendor('Zweitfirma Erfunden GmbH');
  const theirs = o.setOff(o.credit(vendor, 1000), o.bill(vendor, 50000), 1000);
  const first = must(releaseVendorCreditApplication(w.t.ctx, { applicationId: app, date: '2026-07-15', idempotencyKey: 'SAME' }));
  const second = must(releaseVendorCreditApplication(t.ctx, { applicationId: theirs, date: '2026-07-15', idempotencyKey: 'SAME' }));
  assert.deepEqual([first.applicationId, second.applicationId], [app, theirs]);
  assert.deepEqual(w.releases().map((r) => [r.workspace_id, r.application_id]), [[w.t.workspaceId, app], [t.workspaceId, theirs]]);
});

test('money dated before the release: the statement of the days between equals 2000, with the remainder below zero', () => {
  const statement = (w, day) => {
    const s = must(vendorStatement(w.t.ctx, { vendorId: w.v, asOf: day }));
    assert.equal(s.balanceByCurrency.CHF ?? 0, payablesBalance(w.t.store, w.t.workspaceId, day), `statement against 2000 on ${day}`);
    return s.items.map((i) => [i.kind, i.openMinor]);
  };
  // The supplier paid the credit back on 13.07.; the wrong set-off is only taken back on 16.07.
  const r = book();
  must(r.release(r.setOff(r.c, r.b), '2026-07-16'));
  must(refundVendorCredit(r.t.ctx, { vendorCreditId: r.c, amountMinor: 20000, bankAccountId: r.t.bankId, date: '2026-07-13', idempotencyKey: r.k() }));
  assert.deepEqual(statement(r, '2026-07-12'), [['bill', 88100]]);
  assert.deepEqual(statement(r, '2026-07-13'), [['bill', 88100], ['credit', 20000]]);
  assert.deepEqual(statement(r, '2026-07-15'), [['bill', 88100], ['credit', 20000]]);
  assert.deepEqual(statement(r, '2026-07-16'), [['bill', 108100]]);
  ties(r, ['2026-07-12', '2026-07-13', '2026-07-15', '2026-07-16']);
  // The bill was paid in full on 13.07., the set-off is taken back on 16.07.
  const p = book();
  must(p.release(p.setOff(p.c, p.b), '2026-07-16'));
  p.pay(p.b, 108100, '2026-07-13');
  assert.deepEqual(statement(p, '2026-07-13'), [['bill', -20000]]);
  assert.deepEqual(statement(p, '2026-07-15'), [['bill', -20000]]);
  assert.deepEqual(statement(p, '2026-07-16'), [['credit', -20000]]);
  ties(p, ['2026-07-12', '2026-07-13', '2026-07-15', '2026-07-16']);
});

test('the same key finished in another process right after our first look at the memo: its first answer, or the conflict', (t) => {
  for (const sameSetOff of [true, false]) {
    const w = book();
    const app = w.setOff(w.c, w.b, 5000);
    const other = w.setOff(w.c, w.b, 6000);
    const recall = w.t.store.recallIdempotent.bind(w.t.store);
    let first;
    const mock = t.mock.method(w.t.store, 'recallIdempotent', (...a) => {
      const seen = recall(...a);
      if (first === undefined) {
        first = null;
        first = must(releaseVendorCreditApplication(w.t.ctx, { applicationId: sameSetOff ? app : other, date: '2026-07-15', idempotencyKey: 'raced' }));
      }
      return seen;
    });
    const ours = releaseVendorCreditApplication(w.t.ctx, { applicationId: app, date: '2026-07-15', idempotencyKey: 'raced' });
    mock.mock.restore();
    if (sameSetOff) assert.deepEqual(ours, first);
    else assert.deepEqual([ours.ok, ours.error, ours.applicationId], [false, 'idempotency_key_conflict', other]);
    assert.equal(w.releases().length, 1);
    ties(w, ['2026-07-14', '2026-07-15']);
  }
});

test('the same key finished in another process while ours waits for the lock: its first answer, or the conflict', (t) => {
  for (const sameSetOff of [true, false]) {
    const w = book();
    const app = w.setOff(w.c, w.b, 5000);
    const other = w.setOff(w.c, w.b, 6000);
    const remember = w.t.store.rememberIdempotent.bind(w.t.store);
    let first;
    // The memo was missed and the lock is waited for: the other writer commits, then our body runs.
    const mock = t.mock.method(w.t.store, 'rememberIdempotent', (workspaceId, key, verb, body) => {
      if (first !== undefined) return remember(workspaceId, key, verb, body);
      first = null;
      first = must(releaseVendorCreditApplication(w.t.ctx, { applicationId: sameSetOff ? app : other, date: '2026-07-15', idempotencyKey: 'raced' }));
      return body();
    });
    const ours = releaseVendorCreditApplication(w.t.ctx, { applicationId: app, date: '2026-07-15', idempotencyKey: 'raced' });
    mock.mock.restore();
    if (sameSetOff) assert.deepEqual(ours, first);
    else assert.deepEqual([ours.ok, ours.error, ours.applicationId], [false, 'idempotency_key_conflict', other]);
    assert.equal(w.releases().length, 1);
  }
});

test('the memo answers with another set-off the key was used for meanwhile: the conflict, never its answer', (t) => {
  const w = book();
  const app = w.setOff(w.c, w.b, 5000);
  const other = w.setOff(w.c, w.b, 6000);
  const remember = w.t.store.rememberIdempotent.bind(w.t.store);
  let nested = false;
  // The other writer finishes just before `rememberIdempotent` takes its own look at the memo.
  const mock = t.mock.method(w.t.store, 'rememberIdempotent', (...a) => {
    if (!nested) {
      nested = true;
      must(releaseVendorCreditApplication(w.t.ctx, { applicationId: other, date: '2026-07-15', idempotencyKey: 'raced' }));
    }
    return remember(...a);
  });
  const ours = releaseVendorCreditApplication(w.t.ctx, { applicationId: app, date: '2026-07-15', idempotencyKey: 'raced' });
  mock.mock.restore();
  assert.deepEqual([ours.ok, ours.error, ours.applicationId], [false, 'idempotency_key_conflict', other]);
  assert.equal(w.releases().length, 1);
});

test('a foreign row in the release table opens nothing: every reader joins on the workspace too', () => {
  const w = book();
  const app = w.setOff(w.c, w.b);
  const b = secondWorkspace(w.t);
  w.t.store.db
    .prepare("INSERT INTO vendor_credit_application_release (id, workspace_id, application_id, release_date, idempotency_key, actor, created_at) VALUES ('fremd', ?, ?, '2026-07-12', 'fremd', 'user_1', '2026-07-19T00:00:00.000Z')")
    .run(b.workspaceId, app);
  assert.deepEqual([w.openBill(w.b), w.openCredit(w.c)], [88100, 0]);
  assert.equal(getVendorCredit(w.t.ctx, { vendorCreditId: w.c }).vendorCredit.applications.length, 1);
  assert.equal(must(vendorStatement(w.t.ctx, { vendorId: w.v, asOf: '2026-07-19' })).items.length, 1);
  must(w.release(app));
  ties(w, ['2026-07-14', '2026-07-19']);
});

test('the release row is frozen: no update, no delete, one per set-off and per key in the table itself', () => {
  const w = book();
  const app = w.setOff(w.c, w.b);
  must(w.release(app));
  const db = w.t.store.db;
  assert.throws(() => db.prepare("UPDATE vendor_credit_application_release SET release_date = '2026-07-01'").run(), /vendor_credit_application_release_immutable/);
  assert.throws(() => db.prepare('DELETE FROM vendor_credit_application_release').run(), /vendor_credit_application_release_immutable/);
  const insert = (id, key) => db.prepare("INSERT INTO vendor_credit_application_release (id, workspace_id, application_id, release_date, idempotency_key, actor, created_at) VALUES (?, ?, ?, '2026-07-16', ?, 'user_1', '2026-07-19T00:00:00.000Z')").run(id, w.t.workspaceId, app, key);
  assert.throws(() => insert('second', 'new-key'), /UNIQUE/);
  // Per key: another set-off, the used key.
  const other = w.setOff(w.c, w.b, 5000, '2026-07-16');
  const used = w.releases()[0].idempotency_key;
  const insertOther = (key) => db.prepare("INSERT INTO vendor_credit_application_release (id, workspace_id, application_id, release_date, idempotency_key, actor, created_at) VALUES ('third', ?, ?, '2026-07-16', ?, 'user_1', '2026-07-19T00:00:00.000Z')").run(w.t.workspaceId, other, key);
  assert.throws(() => insertOther(used), /UNIQUE/);
  insertOther('free-key');
});

test('set off, released, set off again: the second one stands on its own, and its date may not use the credit twice', () => {
  const w = book();
  const first = w.setOff(w.c, w.b);
  must(w.release(first, '2026-07-15'));
  // On 14.07. the first set-off still counted: a second one dated 12.07. would have used 400.00 of a credit of 200.00.
  refuses(w, () => w.apply(w.c, w.b, 20000, '2026-07-12'), 'invalid_input', { field: 'date', earliestDate: '2026-07-15' });
  // The same through the bill: a second credit, back-dated, would have settled 1'100.00 of 1'081.00.
  const big = w.credit(w.v, 90000);
  refuses(w, () => w.apply(big, w.b, 90000, '2026-07-12'), 'invalid_input', { field: 'date', earliestDate: '2026-07-15' });
  const second = w.setOff(w.c, w.b, 20000, '2026-07-15');
  assert.deepEqual([w.openBill(w.b), w.openCredit(w.c)], [88100, 0]);
  ties(w, ['2026-07-11', '2026-07-14', '2026-07-15', '2026-07-19']);
  refuses(w, () => w.release(first), 'already_released');
  must(w.release(second, '2026-07-16'));
  assert.deepEqual([w.openBill(w.b), w.openCredit(w.c)], [108100, 20000]);
  ties(w, ['2026-07-14', '2026-07-15', '2026-07-16']);
});

test('dates: not before the set-off, today when none is named; ids, keys, reasons and rights are checked', () => {
  const w = book();
  const app = w.setOff(w.c, w.b);
  refuses(w, () => w.release(app, '2026-07-10'), 'invalid_input', { field: 'date', earliestDate: '2026-07-11' });
  refuses(w, () => w.release(app, '15.07.2026'), 'invalid_input', { field: 'date' });
  refuses(w, () => w.release(''), 'invalid_input', { field: 'applicationId' });
  refuses(w, () => w.release(app, '2026-07-15', { idempotencyKey: '' }), 'invalid_input', { field: 'idempotencyKey' });
  refuses(w, () => w.release(app, '2026-07-15', { reason: 7 }), 'invalid_input', { field: 'reason' });
  const reader = { ...w.t.ctx, capabilities: { assert: (c) => (c === 'pay' ? err('permission_denied', { capability: c }) : { ok: true }) } };
  refuses(w, () => releaseVendorCreditApplication(reader, { applicationId: app, idempotencyKey: 'x' }), 'permission_denied');
  assert.equal(must(w.release(app, undefined)).releasedOn, '2026-07-15');
  const again = w.setOff(w.c, w.b, 20000, '2026-07-16');
  assert.equal(must(releaseVendorCreditApplication(w.t.ctx, { applicationId: again, idempotencyKey: 'today' })).releasedOn, '2026-07-19');
});

test('the credit was refunded or voided meanwhile: a part refund stays, a void has ended the set-offs already', () => {
  const w = book();
  const app = w.setOff(w.c, w.b, 5000);
  must(refundVendorCredit(w.t.ctx, { vendorCreditId: w.c, amountMinor: 15000, bankAccountId: w.t.bankId, date: '2026-07-13', idempotencyKey: w.k() }));
  must(w.release(app));
  assert.deepEqual([w.openBill(w.b), w.openCredit(w.c)], [108100, 5000]);
  ties(w, ['2026-07-12', '2026-07-13', '2026-07-15']);

  const v = book();
  const gone = v.setOff(v.c, v.b);
  must(v.void(v.c));
  refuses(v, () => v.release(gone, '2026-07-19'), 'already_void', { vendorCreditId: v.c });
  // A set-off released before the void ended on its own day, not on the void's.
  const x = book();
  must(x.release(x.setOff(x.c, x.b), '2026-07-13'));
  must(x.void(x.c));
  assert.equal(openPayablesAsOf(x.t.ctx, '2026-07-12').totalMinor, 88100);
  assert.equal(openPayablesAsOf(x.t.ctx, '2026-07-13').totalMinor, 108100);
  ties(x, ['2026-07-12', '2026-07-13', '2026-07-17', '2026-07-18']);
});

test('two suppliers, one of them merged: a release touches its own bill only, and the merged supplier keeps its set-offs', () => {
  const w = book();
  const twin = w.vendor('Holzbau Beispiel, Filiale Nord');
  const stranger = w.vendor('Zweite Lieferantin GmbH');
  const twinBill = w.bill(twin, 50000);
  const strangerBill = w.bill(stranger, 30000);
  const strangerApp = w.setOff(w.credit(stranger, 4000), strangerBill, 4000);
  must(mergeContacts(w.t.ctx, { sourceId: twin, targetId: w.v, idempotencyKey: w.k() }));
  const app = w.setOff(w.c, twinBill, 7000);
  must(w.release(app));
  assert.deepEqual([w.openBill(twinBill), w.openBill(strangerBill), w.openCredit(w.c)], [50000, 26000, 20000]);
  const items = must(vendorStatement(w.t.ctx, { vendorId: twin, asOf: '2026-07-14' })).items;
  assert.deepEqual(items.map((i) => i.openMinor).sort((a, b) => a - b), [-13000, 43000, 108100]);
  must(w.release(strangerApp));
  ties(w, ['2026-07-14', '2026-07-15']);
});

test('a refund whose entry was reversed: the credit is open again, on the statement as on the credit itself', async () => {
  const { reverseEntry } = await import('../../dist/core/ledger/reverseEntry.js');
  const w = book();
  const refund = must(refundVendorCredit(w.t.ctx, { vendorCreditId: w.c, amountMinor: 20000, bankAccountId: w.t.bankId, date: '2026-07-12', idempotencyKey: w.k() }));
  must(reverseEntry(w.t.ctx, { entryId: refund.entryId, date: '2026-07-14', idempotencyKey: w.k() }));
  const creditOn = (asOf) => must(vendorStatement(w.t.ctx, { vendorId: w.v, asOf })).items.filter((i) => i.kind === 'credit').map((i) => i.openMinor);
  assert.deepEqual([creditOn('2026-07-11'), creditOn('2026-07-13'), creditOn('2026-07-14')], [[-20000], [], [-20000]]);
  assert.equal(w.openCredit(w.c), 20000);
});

// --- US-A49.6: what a live run was made from stands ------------------------------------------------------------

/** The error of 23.12.2026: 200.00 set off, a run over the rest with Skonto, its file made. */
function runWithSkonto() {
  const w = book();
  const app = w.setOff(w.c, w.b);
  const run = w.run([{ vendorBillId: w.b, skontoMinor: 1000, skontoReason: 'Skonto gemäss Rechnung' }]);
  return { w, app, batchId: must(run).batchId };
}

test('a bill in a live run: voiding the credit, releasing the set-off and reversing a payment name the run, and the run is then marked paid', () => {
  const { w, app, batchId } = runWithSkonto();
  const inRun = { vendorBillId: w.b, batchId };
  // A draft run holds as a generated one does.
  refuses(w, () => w.void(w.c), 'in_payment_run', { ...inRun, inRuns: [inRun] });
  must(generatePain001(w.t.ctx, { batchId, idempotencyKey: w.k() }));
  const refused = refuses(w, () => w.void(w.c), 'in_payment_run', inRun);
  assert.match(refused.hint, /remove_payment_batch_item.*discard_payment_batch/);
  refuses(w, () => w.release(app), 'in_payment_run', inRun);
  must(markBatchPaid(w.t.ctx, { batchId, confirmation: true, valueDate: DAY, idempotencyKey: w.k() }));
  assert.equal(w.openBill(w.b), 0);
  ties(w);

  // An earlier part payment of 300.00.
  const v = book();
  const part = v.pay(v.b, 30000);
  const run = must(v.run([{ vendorBillId: v.b, skontoMinor: 1000, skontoReason: 'Skonto gemäss Rechnung' }])).batchId;
  must(generatePain001(v.t.ctx, { batchId: run, idempotencyKey: v.k() }));
  const held = refuses(v, () => v.unpay(part), 'in_payment_run', { paymentId: part, vendorBillId: v.b, batchId: run });
  assert.match(held.sentence['de-CH'], /Zahlungslauf/);
  must(markBatchPaid(v.t.ctx, { batchId: run, confirmation: true, valueDate: DAY, idempotencyKey: v.k() }));
  assert.equal(v.openBill(v.b), 0);
  // Paid is no longer live: the earlier part payment can be reversed again.
  must(v.unpay(part));
  assert.equal(v.openBill(v.b), 30000);
  ties(v);
});

test('the ways on: the bill taken out of the run, or the run discarded, frees all three', () => {
  for (const free of [
    (w, batchId) => must(removePaymentBatchItem(w.t.ctx, { batchId, vendorBillId: w.b, idempotencyKey: w.k() })),
    (w, batchId) => must(discardPaymentBatch(w.t.ctx, { batchId, idempotencyKey: w.k() })),
  ]) {
    const w = book();
    const part = w.pay(w.b, 30000);
    const app = w.setOff(w.c, w.b, 5000);
    const keep = w.setOff(w.c, w.b, 6000);
    const batchId = must(w.run([{ vendorBillId: w.b }], { openCredits: 'name' })).batchId;
    refuses(w, () => w.release(app), 'in_payment_run', { batchId });
    free(w, batchId);
    must(w.release(app));
    must(w.unpay(part));
    must(w.void(w.c));
    assert.ok(keep);
    assert.equal(w.openBill(w.b), 108100);
    ties(w);
  }
});

test('only what the run was made from is held: another bill\'s payment, a released set-off and a credit without a set-off are free', () => {
  const w = book();
  const other = w.bill(w.v, 40000);
  const elsewhere = w.pay(other, 10000);
  must(w.release(w.setOff(w.c, w.b)));
  const batchId = must(w.run([{ vendorBillId: w.b }], { openCredits: 'name' })).batchId;
  must(w.unpay(elsewhere));
  must(w.void(w.c));
  assert.equal(must(getPaymentBatch(w.t.ctx, { batchId })).batch.status, 'draft');
  ties(w);
});

// --- rule 12: the locked month --------------------------------------------------------------------------------

test('a set-off or a release dated in a locked month is period_locked, as its neighbours answer', () => {
  const w = book();
  const app = w.setOff(w.c, w.b, 5000);
  must(lockPeriod(w.t.ctx, { period: '2026-07', kind: 'soft', reason: 'Monatsabschluss', idempotencyKey: w.k() }));
  const locked = { period: '2026-07', kind: 'soft', reason: 'Monatsabschluss' };
  const neighbour = refundVendorCredit(w.t.ctx, { vendorCreditId: w.c, amountMinor: 100, bankAccountId: w.t.bankId, date: '2026-07-12', idempotencyKey: w.k() });
  const applied = refuses(w, () => w.apply(w.c, w.b, 5000, '2026-07-12'), 'period_locked', locked);
  const released = refuses(w, () => w.release(app), 'period_locked', locked);
  assert.deepEqual([applied, released], [neighbour, neighbour], 'the same words and shape as the refund');
  // The next month is open: July keeps its figures, August has the change.
  must(w.release(app, '2026-08-01'));
  assert.equal(openPayablesAsOf(w.t.ctx, '2026-07-31').totalMinor, 103100);
  assert.equal(openPayablesAsOf(w.t.ctx, '2026-08-01').totalMinor, 108100);
  ties(w, ['2026-07-31', '2026-08-01']);
});

test('a month locked by a filed VAT return alone takes both, as it takes a refund; under vereinnahmte Entgelte it takes none of them', () => {
  for (const [timing, ok] of [['soll', true], ['ist', false]]) {
    const w = book({ timing });
    const app = w.setOff(w.c, w.b, 5000);
    w.t.store.db.prepare("INSERT INTO period_lock (workspace_id, period, kind, locked_at, locked_by, reason) VALUES (?, '2026-07', 'hard', '2026-07-19T00:00:00.000Z', 'user_1', 'vat_filed')").run(w.t.workspaceId);
    const refund = refundVendorCredit(w.t.ctx, { vendorCreditId: w.c, amountMinor: 100, bankAccountId: w.t.bankId, date: '2026-07-12', idempotencyKey: w.k() });
    assert.deepEqual([refund.ok, w.apply(w.c, w.b, 5000, '2026-07-12').ok, w.release(app).ok], [ok, ok, ok], timing);
  }
});

// --- under the write lock --------------------------------------------------------------------------------------

/** Two connections on one book file, a copy of `file`; B's write lands after A judged and before A's transaction. */
function twoConnections(file, seed) {
  const location = `${file}-${Math.random().toString(36).slice(2)}`;
  copyFileSync(file, location);
  const open = (actor) => {
    const store = new SqliteStore({ location, clock: seed.t.clock });
    return makeContext(store, { workspaceId: seed.t.workspaceId, actor, clock: seed.t.clock, ids: systemIdGen, ...ledgerPorts({ store, workspaceId: seed.t.workspaceId, ids: systemIdGen }) });
  };
  const [a, b] = [open('user_1'), open('user_2')];
  const w = Object.assign(acts({ ...seed.t, ctx: a, store: a.store }, 'race'), { v: seed.v, b: seed.b, c: seed.c });
  const race = (other, act) => {
    const orig = a.store.tx.bind(a.store);
    let armed = true;
    a.store.tx = (fn) => {
      if (armed) {
        armed = false;
        must(other(b), 'the other writer');
      }
      return orig(fn);
    };
    try {
      const res = act();
      assert.equal(armed, false, 'the other writer came between');
      return res;
    } finally {
      a.store.tx = orig;
    }
  };
  return { w, race, close: () => { a.store.close(); b.store.close(); } };
}

test('judged again under the lock: another process released it, voided the credit, made a run of the bill or locked the month in between', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'till-credit-release-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'book.db');
  const seed = book({ location: file });
  const at = { app: seed.setOff(seed.c, seed.b, 5000), part: seed.pay(seed.b, 1000), second: seed.setOff(seed.c, seed.b, 1000) };
  seed.t.store.close();
  const run = (w) => (b) => createPaymentBatch(b, { bankAccountId: w.t.bankAccountId, itemIds: [w.b], executionDate: DAY, openCredits: 'name', idempotencyKey: 'b-run' });
  const lock = () => (b) => lockPeriod(b, { period: '2026-07', kind: 'hard', reason: 'Abschluss', idempotencyKey: 'b-lock' });
  const cases = [
    ['release after a release', (w) => (b) => releaseVendorCreditApplication(b, { applicationId: at.app, date: '2026-07-13', idempotencyKey: 'b-rel' }), (w) => w.release(at.app), 'already_released'],
    ['release after the same key elsewhere', (w) => (b) => releaseVendorCreditApplication(b, { applicationId: at.second, date: '2026-07-13', idempotencyKey: 'shared' }), (w) => w.release(at.app, '2026-07-15', { idempotencyKey: 'shared' }), 'idempotency_key_conflict'],
    ['release after a void', (w) => (b) => voidVendorCredit(b, { vendorCreditId: w.c, date: '2026-07-18', idempotencyKey: 'b-void' }), (w) => w.release(at.app), 'already_void'],
    ['release after a run', run, (w) => w.release(at.app), 'in_payment_run'],
    ['release after a lock', lock, (w) => w.release(at.app), 'period_locked'],
    ['void after a run', run, (w) => w.void(w.c, { date: '2026-08-01' }), 'in_payment_run'],
    ['reversal after a run', run, (w) => w.unpay(at.part), 'in_payment_run'],
    ['set-off after a run', run, (w) => w.apply(w.c, w.b, 100), 'in_payment_run'],
    ['set-off after a lock', lock, (w) => w.apply(w.c, w.b, 100), 'period_locked'],
    ['set-off after a release', (w) => (b) => {
      // The set-off of 50.00 counted up to 17.07., the refund of 50.00 from 12.07. on: another 140.00 of 12.07. is one use too many.
      must(releaseVendorCreditApplication(b, { applicationId: at.app, date: '2026-07-18', idempotencyKey: 'b-rel2' }));
      return refundVendorCredit(b, { vendorCreditId: w.c, amountMinor: 5000, bankAccountId: w.t.bankId, date: '2026-07-12', idempotencyKey: 'b-refund' });
    }, (w) => w.apply(w.c, w.b, 14000, '2026-07-12'), 'invalid_input'],
  ];
  for (const [name, other, act, code] of cases) {
    const two = twoConnections(file, seed);
    try {
      const { w } = two;
      const releases = w.releases().length;
      const applications = w.t.store.db.prepare('SELECT COUNT(*) AS n FROM vendor_credit_application').get().n;
      const entries = w.entries();
      const res = two.race(other(w), () => act(w));
      assert.equal(res.error, code, `${name}: ${JSON.stringify(res)}`);
      const byOther = /after a release|same key/.test(name) ? 1 : 0;
      assert.equal(w.releases().length, releases + byOther, `${name}: no release of ours`);
      assert.equal(w.t.store.db.prepare('SELECT COUNT(*) AS n FROM vendor_credit_application').get().n, applications, `${name}: no set-off of ours`);
      assert.equal(w.entries(), entries + (name === 'release after a void' || name === 'set-off after a release' ? 1 : 0), `${name}: no entry of ours`);
    } finally {
      two.close();
    }
  }
});

// --- agent, REST, backup, copy --------------------------------------------------------------------------------

test('an agent proposes the release, a person approves it: one row under the person\'s name; a set-off released meanwhile is refused', () => {
  const w = book();
  const app = w.setOff(w.c, w.b, 5000);
  const second = w.setOff(w.c, w.b, 6000);
  const deps = { store: w.t.store, clock: w.t.clock, ids: w.t.ids, actor: 'studio' };
  const workspaceId = w.t.workspaceId;
  const propose = (applicationId, idempotencyKey) => must(handleRest(VERB, { workspaceId, applicationId, date: '2026-07-15', idempotencyKey }, { ...deps, actor: 'agent' }).body);
  const approve = (actionId) => getAction('approve_drafted_action').run(deps, { workspaceId, actionId });
  const one = propose(app, 'AG-1');
  const two = propose(second, 'AG-2');
  assert.equal(w.releases().length, 0, 'a proposal releases nothing');
  must(approve(one.actionId));
  assert.equal(w.releases().length, 1);
  assert.equal(w.openBill(w.b), 102100);
  must(approve(one.actionId));
  assert.equal(w.releases().length, 1, 'a second approval writes no second row');
  must(w.release(second));
  const late = approve(two.actionId);
  assert.equal(late.ok, false);
  assert.match(JSON.stringify(late), /already_released/);
  assert.equal(w.releases().length, 2);
});

test('a restored backup keeps the release: the same open amounts now and as of the day before', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-credit-backup-'));
  mkdirSync(join(dir, 'main'), { recursive: true });
  const location = join(dir, 'main', 'till.db');
  const before = process.env.TILL_DB_PATH;
  process.env.TILL_DB_PATH = location;
  const w = book({ location });
  try {
    must(w.release(w.setOff(w.c, w.b), '2026-07-15', { reason: 'Falsche Rechnung' }));
    w.setOff(w.c, w.b, 3000, '2026-07-16');
    const deps = { store: w.t.store, clock: w.t.clock, ids: systemIdGen, actor: 'studio', identitySource: 'local_client', supportDir: join(dir, 'support'), backupDir: join(dir, 'backups'), embedder: true };
    const call = (verb, input) => must(getAction(verb).run(deps, { idempotencyKey: w.k(), ...input }), verb);
    const backup = call('create_backup', { workspaceId: w.t.workspaceId });
    const restored = call('restore_backup', { source: backup.artifactRef, newWorkspaceName: 'Wiederhergestellt', confirmed: true });
    const ctx = makeContext(w.t.store, { workspaceId: restored.workspaceId, actor: 'studio', clock: w.t.clock, ids: systemIdGen });
    assert.notEqual(ctx.workspaceId, w.t.workspaceId);
    for (const [day, total] of [['2026-07-14', 88100], ['2026-07-15', 108100], ['2026-07-16', 105100]]) {
      assert.equal(openPayablesAsOf(ctx, day).totalMinor, total, day);
      assert.equal(workspaceBaseOpenMinor(ctx, day), payablesBalance(w.t.store, ctx.workspaceId, day), `2000 as of ${day}`);
    }
    const [row] = w.t.store.db.prepare('SELECT * FROM vendor_credit_application_release WHERE workspace_id = ?').all(ctx.workspaceId);
    const own = w.t.store.db.prepare('SELECT workspace_id FROM vendor_credit_application WHERE id = ?').get(row.application_id);
    assert.equal(own.workspace_id, ctx.workspaceId, 'the release names the restored set-off, not the original');
    assert.equal(row.reason, 'Falsche Rechnung');
  } finally {
    w.t.store.close();
    if (before === undefined) delete process.env.TILL_DB_PATH;
    else process.env.TILL_DB_PATH = before;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a book copied to another environment keeps the release', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'till-credit-env-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const clock = { now: () => '2026-07-19T00:00:00.000Z' };
  const deps = {
    supportDir: dir, environmentsRoot: join(dir, 'environments'), mainDbPath: join(dir, 'main', 'till.db'), actor: 'owner', now: clock.now, ids: systemIdGen, clock,
    seeders: {
      minimal: (location) => new SqliteStore({ location, clock }).close(),
      full: (location) => {
        const w = book({ location });
        must(w.release(w.setOff(w.c, w.b), '2026-07-15'));
        w.t.store.close();
      },
    },
  };
  for (const [name, seed, tierRank] of [['src', 'full', 250], ['dst', 'minimal', 40]]) must(envCreate(deps, { name, policy: 'synthetic', seed, tierRank, confirmed: true }), name);
  must(envCopy(deps, { source: 'src', target: 'dst', scope: 'instance', sanitize: 'raw', confirmed: true }), 'copy');
  const copy = new SqliteStore({ location: join(dir, 'environments', 'dst', 'till.db'), clock });
  t.after(() => copy.close());
  const workspaceId = copy.db.prepare('SELECT DISTINCT workspace_id FROM vendor_credit_application_release').pluck().get();
  const ctx = makeContext(copy, { workspaceId, actor: 'studio', clock, ids: systemIdGen });
  assert.deepEqual(['2026-07-14', '2026-07-15'].map((day) => openPayablesAsOf(ctx, day).totalMinor), [88100, 108100]);
  assert.throws(() => copy.db.prepare('DELETE FROM vendor_credit_application_release').run(), /immutable/, 'and it is frozen there as well');
});

test('a setting never moves the guard of a live run: open_credits off holds the credit as name does', () => {
  const w = book();
  must(settingsSet(w.t.ctx, { key: 'creditor_payments.open_credits', value: 'off', idempotencyKey: w.k() }));
  const app = w.setOff(w.c, w.b);
  must(w.run([{ vendorBillId: w.b }]));
  refuses(w, () => w.release(app), 'in_payment_run');
  refuses(w, () => w.void(w.c), 'in_payment_run');
});

test('a bill whose set-off was taken back can be voided, and 2000 ties on every day of it', async () => {
  const { voidVendorBill } = await import('../../dist/core/purchase/index.js');
  const w = book();
  const app = w.setOff(w.c, w.b);
  assert.equal(voidVendorBill(w.t.ctx, { vendorBillId: w.b, date: '2026-07-16', reason: 'Doppelt erfasst', idempotencyKey: w.k() }).ok, false);
  must(w.release(app, '2026-07-15'));
  must(voidVendorBill(w.t.ctx, { vendorBillId: w.b, date: '2026-07-16', reason: 'Doppelt erfasst', idempotencyKey: w.k() }));
  assert.equal(w.openCredit(w.c), 20000);
  ties(w, ['2026-07-11', '2026-07-14', '2026-07-15', '2026-07-16']);
});
