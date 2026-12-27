// @ts-nocheck
/**
 * A18 US-A18.24 / A49 US-A49.2: a payment run counts its suppliers' open credit notes first and transfers what is left.
 *
 * Setting off books nothing (credit and bill both stand on 2000), so after every step the open list is held against 2000 in
 * the journal, now and as of a day. Every name is invented; the IBANs are published samples or constructed.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { world, must, secondWorkspace, importLines, SAVINGS_IBAN } from './bank-inbox-support.mjs';
import { payablesBalance } from '../purchase/support.mjs';
import { createContact, mergeContacts } from '../../dist/core/sales/index.js';
import {
  recordExpense, createVendorCredit, postVendorCredit, applyVendorCredit, releaseVendorCreditApplication, voidVendorCredit,
  refundVendorCredit, getVendorCredit, getVendorBill, listVendorBills, voidVendorBill,
} from '../../dist/core/purchase/index.js';
import { workspaceBaseOpenMinor } from '../../dist/core/purchase/reads.js';
import { recordPayment, reversePayment, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';
import {
  setCreditorBankProfile, createPaymentBatch, generatePain001, markBatchPaid, removePaymentBatchItem, discardPaymentBatch, getPaymentBatch,
  listPayableOpenItems, importPain002, paymentBatchRemittance, markPaymentAdviceSent, bookBankLine, releasePaymentBatch,
  previewRunCredits, listPaymentBatches,
} from '../../dist/core/banking/index.js';
import { lockPeriod } from '../../dist/core/ledger/index.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { settingDef } from '../../dist/core/settings/index.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { systemIdGen } from '../../dist/core/ids.js';
import { makeContext } from '../../dist/core/context.js';
import { ledgerPorts } from '../../dist/core/ledger/index.js';
import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';

const OTHER_IBAN = 'CH1204835123456789012';
const DAY = '2026-07-20';
/** The world's clock stands on it: the day a run is made. */
const TODAY = '2026-07-19';

function book(opts = {}) {
  const t = world({ realPeriods: true, ...opts });
  let n = 0;
  const k = () => `rac-${(n += 1)}`;
  const vendor = (name, iban = SAVINGS_IBAN) => {
    const id = must(createContact(t.ctx, { partyRole: 'vendor', name, idempotencyKey: k() })).contact.id;
    must(setCreditorBankProfile(t.ctx, { vendorId: id, iban, idempotencyKey: k() }));
    return id;
  };
  const w = {
    t, k, vendor,
    bill: (vendorId, amountMinor = 108100, over = {}) =>
      must(recordExpense(t.ctx, { vendorId, billDate: '2026-07-01', dueDate: '2026-07-31', amountMinor, amountIsGross: true, taxCode: 'VST-M', expenseAccountId: t.acc('6500'), idempotencyKey: k(), ...over })).vendorBillId,
    credit: (vendorId, amountMinor = 20000, creditDate = '2026-07-10', over = {}) => {
      const id = must(createVendorCredit(t.ctx, { vendorId, creditDate, amountMinor, taxCode: 'VST-M', expenseAccountId: t.acc('6500'), vendorReference: `GS-${n}`, idempotencyKey: k(), ...over })).vendorCreditId;
      must(postVendorCredit(t.ctx, { vendorCreditId: id, idempotencyKey: k() }));
      return id;
    },
    run: (items, over = {}) => createPaymentBatch(t.ctx, { bankAccountId: t.bankAccountId, items: items.map((x) => (typeof x === 'string' ? { vendorBillId: x } : x)), executionDate: DAY, idempotencyKey: k(), ...over }),
    made: (items, over = {}) => must(w.run(items, over)),
    file: (batchId) => must(generatePain001(t.ctx, { batchId, idempotencyKey: k() })),
    xml: (batchId) => Buffer.from(w.file(batchId).xmlBase64, 'base64').toString('utf8'),
    paid: (batchId) => must(markBatchPaid(t.ctx, { batchId, confirmation: true, valueDate: DAY, idempotencyKey: k() })),
    pay: (vendorBillId, amountMinor) =>
      must(recordPayment(t.ctx, { direction: 'outgoing', date: '2026-07-12', amountMinor, bankAccountId: t.bankId, allocations: [{ vendorBillId, amountMinor }], intent: PAYMENT_INTENTS.record, idempotencyKey: k() })).paymentId,
    discard: (batchId) => discardPaymentBatch(t.ctx, { batchId, confirmation: true, idempotencyKey: k() }),
    remove: (batchId, vendorBillId) => removePaymentBatchItem(t.ctx, { batchId, vendorBillId, confirmation: true, idempotencyKey: k() }),
    read: (batchId) => must(getPaymentBatch(t.ctx, { batchId })).batch,
    openBill: (id) => getVendorBill(t.ctx, { vendorBillId: id }).vendorBill.openMinor,
    openCredit: (id) => getVendorCredit(t.ctx, { vendorCreditId: id }).vendorCredit.openMinor,
    set: (key, value) => must(settingsSet(t.ctx, { key, value, idempotencyKey: k() })),
    terms: (vendorId, rateBp = 200) => must(getAction('liquidity_skonto_set').run({ store: t.store, clock: t.clock, ids: t.ids, actor: 'studio' }, { workspaceId: t.workspaceId, vendorId, rateBp, days: 30, idempotencyKey: k() })),
    count: (table) => t.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n,
    dump: () => JSON.stringify(t.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()
      .map(({ name }) => [name, t.store.db.prepare(`SELECT * FROM "${name}"`).all()])),
  };
  return w;
}

const items = (batch) => batch.items.map((i) => [i.vendorBillId, i.amountMinor, i.skontoMinor]);
const setOffs = (batch) => batch.setOffs.map((s) => [s.vendorCreditId, s.vendorBillId, s.amountMinor]);
const standing = (batch) => batch.setOffs.filter((s) => s.releasedOn === null).length;

/** 2000 off the journal is the open list, now and as of the days around the run. */
function ties(w) {
  const list = listVendorBills(w.t.ctx, {});
  assert.equal(list.reconciled, true, `2000 drifted by ${list.reconciliationDifferenceMinor}`);
  for (const day of ['2026-07-18', TODAY, DAY, '2026-07-31']) {
    assert.equal(workspaceBaseOpenMinor(w.t.ctx, day), payablesBalance(w.t.store, w.t.workspaceId, day), `2000 as of ${day}`);
  }
}

/** A refusal: its code, and not one row changed. */
function refuses(w, act, code, detail = {}) {
  const before = w.dump();
  const res = act();
  assert.equal(res.ok, false, JSON.stringify(res).slice(0, 400));
  assert.equal(res.error, code, JSON.stringify(res).slice(0, 400));
  for (const [key, value] of Object.entries(detail)) assert.deepEqual(res[key], value, key);
  assert.equal(w.dump(), before, 'a refusal leaves no trace');
  return res;
}

test('the default of a new book: 1\'081.00 less 200.00 transfers 881.00; the bank line books it, everything is at 0', () => {
  const w = book();
  assert.equal(settingDef('creditor_payments.open_credits').default, 'apply');
  const v = w.vendor('Holzbau Beispiel AG');
  const b = w.bill(v);
  const c = w.credit(v, 20000, '2026-07-10', { vendorReference: 'GS-17' });
  const entries = w.count('journal_entry');
  const { batch, batchId } = w.made([b]);
  assert.deepEqual([batch.openCredits, items(batch), setOffs(batch), batch.setOffMinor], ['apply', [[b, 88100, 0]], [[c, b, 20000]], 20000]);
  assert.deepEqual([batch.coveredBills, batch.skontoNotTaken, batch.openCreditNotes, batch.openPrepayments], [[], [], [], []]);
  assert.equal(batch.setOffs[0].date, TODAY);
  assert.equal(w.count('journal_entry'), entries, 'setting off books nothing');
  assert.deepEqual([w.openBill(b), w.openCredit(c)], [88100, 0]);
  ties(w);
  const xml = w.xml(batchId);
  assert.match(xml, /<CtrlSum>881\.00<\/CtrlSum>/);
  assert.match(xml, /<Ustrd>[^<]*Gutschrift GS-17<\/Ustrd>/, 'the supplier reads which credit counts');
  const { lines } = importLines(w.t, { statementId: 'st-1', entries: [{ ref: 'L1', cd: 'DBIT', amountMinor: 88100, date: DAY, name: 'Holzbau Beispiel AG', iban: SAVINGS_IBAN }] });
  must(bookBankLine(w.t.ctx, { bankTxnId: lines.L1, target: { kind: 'payment_batch', batchId }, idempotencyKey: w.k() }));
  assert.equal(w.read(batchId).status, 'paid');
  assert.deepEqual([w.openBill(b), w.openCredit(c), payablesBalance(w.t.store, w.t.workspaceId, '2026-12-31')], [0, 0, 0]);
  ties(w);
});

test('with Skonto 21.62: 859.38 is transferred, paid it closes the bill', () => {
  const w = book();
  const v = w.vendor('Holzbau Beispiel AG');
  w.terms(v);
  const b = w.bill(v);
  const c = w.credit(v);
  const { batch, batchId } = w.made([{ vendorBillId: b, skontoMinor: 2000 }]);
  assert.deepEqual([items(batch), setOffs(batch)], [[[b, 85938, 2000]], [[c, b, 20000]]]);
  w.file(batchId);
  w.paid(batchId);
  assert.deepEqual([w.openBill(b), w.openCredit(c), payablesBalance(w.t.store, w.t.workspaceId, '2026-12-31')], [0, 0, 0]);
  ties(w);
});

test('a credit goes to the bill it names first, the rest by due date; a bill it covers whole is named and in no transfer', () => {
  const w = book();
  const v = w.vendor('Holzbau Beispiel AG');
  const one = w.bill(v);
  // 300.00, of which 100.00 is paid: the credit over the whole bill leaves 100.00 for the next one.
  const two = w.bill(v, 30000);
  w.pay(two, 10000);
  const c = w.credit(v, 30000, '2026-07-10', { correctsBillId: two });
  const { batch, batchId } = w.made([one, two]);
  assert.deepEqual(items(batch), [[one, 98100, 0]]);
  assert.deepEqual(setOffs(batch), [[c, two, 20000], [c, one, 10000]]);
  assert.deepEqual(batch.coveredBills.map((x) => [x.vendorBillId, x.amountMinor]), [[two, 20000]]);
  w.file(batchId);
  w.paid(batchId);
  assert.deepEqual([w.openBill(one), w.openBill(two), w.openCredit(c)], [0, 0, 0]);
  ties(w);
});

test('the order: bills by due date (none last), bill date, id; credits by date', () => {
  const w = book();
  const v = w.vendor('Holzbau Beispiel AG');
  const late = w.bill(v, 10000, { dueDate: '2026-08-31' });
  const early = w.bill(v, 10000, { dueDate: '2026-07-25' });
  const older = w.bill(v, 10000, { dueDate: '2026-08-31', billDate: '2026-06-30' });
  const second = w.credit(v, 8000, '2026-07-11');
  const first = w.credit(v, 7000, '2026-07-05');
  const { batch } = w.made([late, early, older]);
  assert.deepEqual(setOffs(batch), [[first, early, 7000], [second, early, 3000], [second, older, 5000]]);
  assert.deepEqual(items(batch), [[late, 10000, 0], [older, 5000, 0]]);
});

test('credits that cover every bill: nothing to transfer, not one row written, and the set-offs to make by hand settle it', () => {
  const w = book();
  const v = w.vendor('Holzbau Beispiel AG');
  const b = w.bill(v);
  const c = w.credit(v, 150000);
  const res = refuses(w, () => w.run([b]), 'nothing_to_transfer', { coveredBillIds: [b], setOffs: [{ vendorCreditId: c, applications: [{ vendorBillId: b, amountMinor: 108100 }] }] });
  assert.equal(res.sentence['de-CH'], 'Die offenen Gutschriften decken alle gewählten Rechnungen. Es gibt nichts zu überweisen.');
  must(applyVendorCredit(w.t.ctx, { ...res.setOffs[0], date: TODAY, idempotencyKey: w.k() }));
  assert.deepEqual([w.openBill(b), w.openCredit(c)], [0, 41900]);
  ties(w);
});

test('a credit that leaves no transfer beside the Skonto: 11.00 is paid and the Skonto is named as not taken', () => {
  const w = book();
  const v = w.vendor('Holzbau Beispiel AG');
  w.terms(v);
  const b = w.bill(v);
  const c = w.credit(v, 107000);
  const { batch } = w.made([{ vendorBillId: b, skontoMinor: 2000 }]);
  assert.deepEqual([items(batch), setOffs(batch)], [[[b, 1100, 0]], [[c, b, 107000]]]);
  assert.deepEqual(batch.skontoNotTaken.map((s) => [s.vendorBillId, s.skontoMinor]), [[b, 2000]]);
});

test('the Skonto is reckoned on the bill less the credits that name it; any other credit is a means of payment', () => {
  const w = book();
  const v = w.vendor('Holzbau Beispiel AG');
  w.terms(v);
  const b = w.bill(v);
  w.credit(v, 54050, '2026-07-10', { correctsBillId: b });
  refuses(w, () => w.run([{ vendorBillId: b, skontoMinor: 2000 }]), 'invalid_input', { reason: 'skonto_above_terms', baseMinor: 54050 });
  assert.deepEqual(items(w.made([{ vendorBillId: b, skontoMinor: 1000 }]).batch), [[b, 52969, 1000]]);

  const x = book();
  const u = x.vendor('Holzbau Beispiel AG');
  x.terms(u);
  const d = x.bill(u);
  x.credit(u, 54050);
  assert.deepEqual(items(x.made([{ vendorBillId: d, skontoMinor: 2000 }]).batch), [[d, 51888, 2000]]);
});

test('a Skonto in two steps (D342) is reckoned after the credit that names the bill: the step the day still earns, and the closed one by name', () => {
  const steps = (w, vendorId) => must(getAction('liquidity_skonto_set').run({ store: w.t.store, clock: w.t.clock, ids: w.t.ids, actor: 'studio' }, { workspaceId: w.t.workspaceId, vendorId, rateBp: 300, days: 10, secondRateBp: 200, secondDays: 30, idempotencyKey: w.k() }));
  // Paid on 20.07. On 540.50 left after the credit, 3 % are 16.22 and 2 % are 10.81.
  const w = book();
  const v = w.vendor('Holzbau Beispiel AG');
  steps(w, v);
  const late = w.bill(v); // 01.07.: 3 % until 11.07., 2 % until 31.07.
  w.credit(v, 54050, '2026-07-10', { correctsBillId: late });
  refuses(w, () => w.run([{ vendorBillId: late, skontoMinor: 1500 }]), 'skonto_window_closed', { untilDate: '2026-07-11', vendorBillId: late });
  // 2 % of the whole bill: more than either step gives on what is left.
  refuses(w, () => w.run([{ vendorBillId: late, skontoMinor: 2000 }]), 'invalid_input', { field: 'items.skontoMinor', reason: 'skonto_above_terms', vendorBillId: late, baseMinor: 54050, termsMaxMinor: 1082 });
  const { batchId, batch } = w.made([{ vendorBillId: late, skontoMinor: 1000 }]);
  assert.deepEqual(items(batch), [[late, 52969, 1000]]);
  w.file(batchId);
  w.paid(batchId);
  assert.equal(w.openBill(late), 0);
  ties(w);

  const x = book();
  const u = x.vendor('Holzbau Beispiel AG');
  steps(x, u);
  const early = x.bill(u, 108100, { billDate: '2026-07-15' }); // 3 % until 25.07.
  x.credit(u, 54050, '2026-07-16', { correctsBillId: early });
  assert.deepEqual(items(x.made([{ vendorBillId: early, skontoMinor: 1500 }]).batch), [[early, 52428, 1500]]);

  // The supplier granted it anyway: the reason opens the closed step, on the same base.
  const y = book();
  const s = y.vendor('Holzbau Beispiel AG');
  steps(y, s);
  const granted = y.bill(s);
  y.credit(s, 54050, '2026-07-10', { correctsBillId: granted });
  assert.deepEqual(items(y.made([{ vendorBillId: granted, skontoMinor: 1500, skontoReason: 'am Telefon gewährt' }]).batch), [[granted, 52428, 1500]]);
});

test('discarded: bill and credit are open as before, by a release row each; the bills go into a new run', () => {
  const w = book();
  const v = w.vendor('Holzbau Beispiel AG');
  const b = w.bill(v);
  const c = w.credit(v);
  const { batchId } = w.made([b]);
  w.file(batchId);
  const res = must(w.discard(batchId));
  assert.deepEqual(res.releasedSetOffs.map((s) => [s.vendorCreditId, s.vendorBillId, s.amountMinor]), [[c, b, 20000]]);
  assert.deepEqual([w.openBill(b), w.openCredit(c), standing(res.batch), res.batch.advice], [108100, 20000, 0, null]);
  ties(w);
  assert.deepEqual(items(w.made([b]).batch), [[b, 88100, 0]]);
  ties(w);
});

test('one of three taken out: its credit is free, the other two stay as they stood, a typed part included', () => {
  const w = book();
  const [v1, v2, v3] = [w.vendor('Holzbau Beispiel AG'), w.vendor('Malerei Erfunden AG', OTHER_IBAN), w.vendor('Gerüste Muster AG', OTHER_IBAN)];
  const [b1, b2, b3] = [w.bill(v1), w.bill(v2, 50000), w.bill(v3, 40000)];
  const [c1, c2, c3] = [w.credit(v1), w.credit(v2, 5000), w.credit(v3, 1000)];
  const run = w.made([b1, b2, { vendorBillId: b3, amountMinor: 15000 }]);
  assert.deepEqual(items(run.batch), [[b1, 88100, 0], [b2, 45000, 0], [b3, 15000, 0]]);
  assert.deepEqual(run.batch.openCreditNotes.map((x) => [x.vendorCreditId, x.reason]), [[c3, 'amount_typed']]);
  // A credit posted since is not used by the rebuilt run: what was agreed stands.
  const at = w.t.clock.now();
  w.t.clock.now = () => at.replace('00:00.000Z', '30:00.000Z');
  const since = w.credit(v2, 700);
  w.t.clock.now = () => at.replace('00:00.000Z', '45:00.000Z');
  const res = must(w.remove(run.batchId, b1));
  assert.deepEqual(res.releasedSetOffs.map((s) => s.vendorCreditId), [c1]);
  assert.deepEqual([items(res.batch), setOffs(res.batch)], [[[b2, 45000, 0], [b3, 15000, 0]], [[c2, b2, 5000]]]);
  assert.deepEqual(res.batch.items.map((i) => i.amountTyped), [false, true]);
  // The credits were judged when the first run was made, so the rebuilt one says «since the run» of a later one, and again.
  assert.equal(res.batch.openCreditNotes.find((x) => x.vendorCreditId === since).reason, 'since_run');
  assert.equal(res.batch.openCreditNotes.find((x) => x.vendorCreditId === c1), undefined);
  assert.deepEqual([w.openBill(b1), w.openCredit(c1), w.openBill(b2), w.openCredit(since)], [108100, 20000, 45000, 700]);
  ties(w);
  w.file(res.batchId);
  w.paid(res.batchId);
  assert.deepEqual([w.openBill(b2), w.openBill(b3)], [0, 25000]);
  ties(w);
});

test('a covered bill can be taken out; when the last transfer leaves, the run ends and all is released', () => {
  const w = book();
  const v = w.vendor('Holzbau Beispiel AG');
  const [one, two] = [w.bill(v), w.bill(v, 20000)];
  const c = w.credit(v, 20000, '2026-07-10', { correctsBillId: two });
  const run = w.made([one, two]);
  const res = must(w.remove(run.batchId, two));
  assert.deepEqual([items(res.batch), res.batch.setOffs, w.openBill(two), w.openCredit(c)], [[[one, 108100, 0]], [], 20000, 20000]);
  must(w.discard(res.batchId));

  const again = w.made([one, two]);
  const end = must(w.remove(again.batchId, one));
  assert.deepEqual([end.batchId, end.releasedSetOffs.length, w.openBill(one), w.openBill(two), w.openCredit(c)], [null, 1, 108100, 20000, 20000]);
  refuses(w, () => w.remove(again.batchId, two), 'batch_discarded');
  ties(w);
});

function pain002(msgId, endToEndId) {
  return `<?xml version="1.0" encoding="UTF-8"?><Document xmlns="urn:iso:std:iso:20022:tech:xsd:pain.002.001.10"><CstmrPmtStsRpt><GrpHdr><MsgId>R-${endToEndId}</MsgId><CreDtTm>2026-07-20T06:00:00</CreDtTm></GrpHdr><OrgnlGrpInfAndSts><OrgnlMsgId>${msgId}</OrgnlMsgId><OrgnlMsgNmId>pain.001.001.09</OrgnlMsgNmId></OrgnlGrpInfAndSts><OrgnlPmtInfAndSts><OrgnlPmtInfId>X</OrgnlPmtInfId><TxInfAndSts><OrgnlEndToEndId>${endToEndId}</OrgnlEndToEndId><TxSts>RJCT</TxSts><StsRsnInf><Rsn><Cd>AC04</Cd></Rsn></StsRsnInf></TxInfAndSts></OrgnlPmtInfAndSts></CstmrPmtStsRpt></Document>`;
}
const reported = (w, batchId, vendorBillId) => {
  const row = w.t.store.db.prepare('SELECT b.msg_id, i.end_to_end_id FROM payment_batch b JOIN payment_batch_item i ON i.batch_id = b.id WHERE b.id = ? AND i.vendor_bill_id = ?').get(batchId, vendorBillId);
  return must(importPain002(w.t.ctx, { xml: pain002(row.msg_id, row.end_to_end_id), idempotencyKey: w.k() }));
};

test('the bank refuses the only transfer beside a covered bill: the report is kept, the run ends, everything is released', () => {
  const w = book();
  const v = w.vendor('Holzbau Beispiel AG');
  const [one, two] = [w.bill(v), w.bill(v, 20000)];
  const c = w.credit(v, 20000, '2026-07-10', { correctsBillId: two });
  const run = w.made([one, two]);
  w.file(run.batchId);
  const res = reported(w, run.batchId, one);
  assert.equal(w.read(run.batchId).status, 'discarded');
  assert.ok(JSON.stringify(res.actions).includes(c), 'the answer names what was released');
  assert.deepEqual([w.count('payment_status_report'), w.openBill(one), w.openBill(two), w.openCredit(c)], [1, 108100, 20000, 20000]);
  ties(w);
});

test('a run already paid that the bank refuses: the payment is reversed, the set-off stands and is named, a person can release it', () => {
  const w = book();
  const v = w.vendor('Holzbau Beispiel AG');
  const b = w.bill(v);
  const c = w.credit(v);
  const run = w.made([b]);
  w.file(run.batchId);
  w.paid(run.batchId);
  const res = reported(w, run.batchId, b);
  assert.deepEqual(res.setOffsStanding.map((s) => [s.vendorCreditId, s.vendorBillId, s.amountMinor]), [[c, b, 20000]]);
  assert.deepEqual([w.openBill(b), w.openCredit(c)], [88100, 0]);
  ties(w);
  must(releaseVendorCreditApplication(w.t.ctx, { applicationId: res.setOffsStanding[0].applicationId, date: DAY, idempotencyKey: w.k() }));
  assert.deepEqual([w.openBill(b), w.openCredit(c)], [108100, 20000]);
  ties(w);
});

test('while the run lives nothing under it moves: releasing the set-off, voiding the credit, reversing a payment, on a covered bill too', () => {
  const w = book();
  const v = w.vendor('Holzbau Beispiel AG');
  const [one, two] = [w.bill(v), w.bill(v, 20000)];
  const part = w.pay(two, 3000);
  const c = w.credit(v, 17000, '2026-07-10', { correctsBillId: two });
  const { batch, batchId } = w.made([one, two]);
  assert.deepEqual(batch.coveredBills.map((x) => x.vendorBillId), [two]);
  refuses(w, () => releaseVendorCreditApplication(w.t.ctx, { applicationId: batch.setOffs[0].applicationId, date: TODAY, idempotencyKey: w.k() }), 'in_payment_run', { batchId });
  refuses(w, () => voidVendorCredit(w.t.ctx, { vendorCreditId: c, date: TODAY, idempotencyKey: w.k() }), 'in_payment_run');
  refuses(w, () => reversePayment(w.t.ctx, { paymentId: part, date: TODAY, intent: PAYMENT_INTENTS.reverse, idempotencyKey: w.k() }), 'in_payment_run', { batchId });
  assert.equal(voidVendorBill(w.t.ctx, { vendorBillId: two, date: TODAY, idempotencyKey: w.k() }).ok, false);
  w.file(batchId);
  w.paid(batchId);
  assert.deepEqual([w.openBill(one), w.openBill(two), w.openCredit(c)], [0, 0, 0]);
  ties(w);
});

test('left alone and named with the reason: a typed part, a credit of tomorrow, one that names a bill outside the run, one in EUR, one of another supplier', () => {
  const w = book();
  const [v, u, x] = [w.vendor('Holzbau Beispiel AG'), w.vendor('Malerei Erfunden AG', OTHER_IBAN), w.vendor('Gerüste Muster AG', OTHER_IBAN)];
  const [b, outside, typed] = [w.bill(v), w.bill(v, 30000), w.bill(u, 50000)];
  const future = w.credit(v, 1000, '2026-07-20');
  const kept = w.credit(v, 4000, '2026-07-10', { correctsBillId: outside });
  const ofTyped = w.credit(u, 6000);
  const stranger = w.credit(x, 7000);
  const { batch } = w.made([b, { vendorBillId: typed, amountMinor: 50000 }]);
  assert.deepEqual([items(batch), batch.setOffs], [[[b, 108100, 0], [typed, 50000, 0]], []]);
  assert.deepEqual(new Map(batch.openCreditNotes.map((n) => [n.vendorCreditId, n.reason])), new Map([[future, 'future'], [kept, 'kept_for_bill'], [ofTyped, 'amount_typed']]));
  assert.ok(!JSON.stringify(batch).includes(stranger));
  assert.equal(batch.advice, null);
});

test('a credit that names a bill outside the run is kept up to what is open there; the rest counts', () => {
  const w = book();
  const v = w.vendor('Holzbau Beispiel AG');
  const [b, outside] = [w.bill(v), w.bill(v, 5000)];
  w.pay(outside, 2000);
  const c = w.credit(v, 5000, '2026-07-10', { correctsBillId: outside });
  assert.deepEqual(setOffs(w.made([b]).batch), [[c, b, 2000]]);
  assert.equal(w.openCredit(c), 3000);
});

test('a bill dated ahead is transferred whole until its day, so 2000 and the open list agree on every day; its credit is named', () => {
  const w = book();
  const [v, u] = [w.vendor('Holzbau Beispiel AG'), w.vendor('Malerei Erfunden AG', OTHER_IBAN)];
  const [ahead, now, alone] = [w.bill(v, 108100, { billDate: '2026-07-20' }), w.bill(v, 30000), w.bill(u, 40000, { billDate: '2026-07-31', dueDate: '2026-08-31' })];
  const named = w.credit(v, 5000, '2026-07-10', { correctsBillId: ahead });
  const free = w.credit(v, 7000);
  const ofAlone = w.credit(u, 900);
  const { batch } = w.made([ahead, now, alone]);
  assert.deepEqual(new Map(items(batch).map(([id, n]) => [id, n])), new Map([[ahead, 108100], [now, 23000], [alone, 40000]]));
  assert.deepEqual(setOffs(batch), [[free, now, 7000]]);
  assert.deepEqual(new Map(batch.openCreditNotes.map((n) => [n.vendorCreditId, n.reason])), new Map([[named, 'kept_for_bill'], [ofAlone, 'bill_ahead']]));
  ties(w);
  // Dated on the day the run is made it is reduced.
  const x = book();
  const y = x.vendor('Holzbau Beispiel AG');
  const today = x.bill(y, 108100, { billDate: TODAY });
  const c = x.credit(y);
  assert.deepEqual(setOffs(x.made([today]).batch), [[c, today, 20000]]);
  ties(x);
});

test('a bill in EUR is transferred as it stands; a credit in CHF is named and not touched', () => {
  const w = book();
  const v = w.vendor('Holzbau Beispiel AG');
  const b = w.bill(v, 50000, { currency: 'EUR', fxRate: '0.95', taxCode: 'VST-M' });
  const c = w.credit(v, 4000);
  const { batch } = w.made([b], { confirmConversion: true });
  assert.deepEqual([items(batch), batch.setOffs], [[[b, 50000, 0]], []]);
  assert.deepEqual(batch.openCreditNotes.map((n) => [n.vendorCreditId, n.reason]), [[c, 'other_currency']]);
});

test('two credits that name a bill outside the run are kept up to what is open there, once and not each', () => {
  const w = book();
  const v = w.vendor('Holzbau Beispiel AG');
  const [b, outside] = [w.bill(v), w.bill(v, 5000)];
  w.pay(outside, 3000);
  const [c, d] = [w.credit(v, 1500, '2026-07-10', { correctsBillId: outside }), w.credit(v, 3000, '2026-07-11', { correctsBillId: outside })];
  const { batch } = w.made([b]);
  // 20.00 is open there: 15.00 of the first and 5.00 of the second are kept, so 25.00 of the second counts.
  assert.deepEqual(setOffs(batch), [[d, b, 2500]]);
  assert.deepEqual([w.openCredit(c), w.openCredit(d)], [1500, 500]);
  ties(w);
});

test('a credit of exactly the open amount less the Skonto drops the Skonto; one Rappen less keeps it; a future credit does not lower what it is reckoned on', () => {
  for (const [credit, transfer, skonto] of [[105938, 2162, 0], [105937, 1, 2000]]) {
    const w = book();
    const v = w.vendor('Holzbau Beispiel AG');
    w.terms(v);
    const b = w.bill(v);
    w.credit(v, credit);
    const { batch } = w.made([{ vendorBillId: b, skontoMinor: 2000 }]);
    assert.deepEqual(items(batch), [[b, transfer, skonto]], String(credit));
    assert.equal(batch.skontoNotTaken.length, skonto === 0 ? 1 : 0);
    ties(w);
  }
  const w = book();
  const v = w.vendor('Holzbau Beispiel AG');
  w.terms(v);
  const b = w.bill(v);
  w.credit(v, 54050, '2026-07-20', { correctsBillId: b });
  assert.deepEqual(items(w.made([{ vendorBillId: b, skontoMinor: 2000 }]).batch), [[b, 105938, 2000]]);
});

test('a Skonto that fell away is still named after another bill left the run', () => {
  const w = book();
  const [v, u] = [w.vendor('Holzbau Beispiel AG'), w.vendor('Malerei Erfunden AG', OTHER_IBAN)];
  const [b, d] = [w.bill(v), w.bill(u, 20000)];
  w.credit(v, 107000);
  w.terms(v);
  const run = w.made([{ vendorBillId: b, skontoMinor: 2000 }, d]);
  const rebuilt = must(w.remove(run.batchId, d)).batch;
  assert.deepEqual([items(rebuilt), rebuilt.skontoNotTaken.map((s) => [s.vendorBillId, s.skontoMinor])], [[[b, 1100, 0]], [[b, 2000]]]);
});

test('the advice of a bill without a number names the bill, not the credit; a credit voided or a set-off released after the run is claimed no more', () => {
  const w = book();
  const [v, u] = [w.vendor('Holzbau Beispiel AG'), w.vendor('Malerei Erfunden AG', OTHER_IBAN)];
  const [b, d] = [w.bill(v), w.bill(u, 40000)];
  const c = w.credit(v, 20000, '2026-07-10', { vendorReference: 'GS-17' });
  w.credit(u, 1000, '2026-07-10', { vendorReference: 'GS-18' });
  const run = w.made([b, d]);
  w.file(run.batchId);
  const textOf = (vendorId) => must(paymentBatchRemittance(w.t.ctx, { batchId: run.batchId, vendorId })).advices[0].text;
  assert.match(textOf(v), new RegExp(`Rechnung ${b} \\(01\\.07\\.2026\\): .*881\\.00, verrechnet mit Gutschrift GS-17`));
  assert.doesNotMatch(textOf(v), /Rechnung Gutschrift/);
  w.paid(run.batchId);
  must(voidVendorCredit(w.t.ctx, { vendorCreditId: c, date: DAY, idempotencyKey: w.k() }));
  assert.equal(w.openBill(b), 20000);
  assert.doesNotMatch(textOf(v), /GS-17/);
  const after = w.read(run.batchId);
  assert.deepEqual(after.setOffs.map((s) => [s.releasedOn, s.voidedOn]), [[null, DAY], [null, null]]);
  assert.deepEqual([after.setOffMinor, after.advice.toSend], [1000, true]);
  must(releaseVendorCreditApplication(w.t.ctx, { applicationId: after.setOffs[1].applicationId, date: DAY, idempotencyKey: w.k() }));
  assert.doesNotMatch(textOf(u), /GS-18/);
  assert.deepEqual([w.read(run.batchId).setOffMinor, w.read(run.batchId).advice], [0, null]);
  // The bank refuses the transfer later: the voided credit is not named as one that still stands.
  assert.deepEqual(reported(w, run.batchId, b).setOffsStanding ?? [], []);
  ties(w);
});

test('a bill a credit covered whole is open again when the credit is voided after the run was paid, and the run counts it no more', () => {
  const w = book();
  const v = w.vendor('Holzbau Beispiel AG');
  const [covered, rest] = [w.bill(v, 5000), w.bill(v, 50000)];
  const c = w.credit(v, 5000, '2026-07-10', { correctsBillId: covered });
  const run = w.made([covered, rest]);
  assert.deepEqual([run.batch.coveredBills.map((x) => x.vendorBillId), run.batch.setOffMinor], [[covered], 5000]);
  // A discarded run keeps showing what it had set off.
  const spare = w.bill(v, 3000);
  const small = w.credit(v, 3000, '2026-07-10', { correctsBillId: spare });
  const gone = w.made([spare, w.bill(v, 7000)]);
  must(w.discard(gone.batchId));
  const history = w.read(gone.batchId);
  assert.deepEqual([history.setOffMinor, history.coveredBills.map((x) => [x.vendorBillId, x.amountMinor]), history.advice], [3000, [[spare, 3000]], null]);
  assert.equal(w.openCredit(small), 3000);
  w.file(run.batchId);
  w.paid(run.batchId);
  assert.deepEqual(w.read(run.batchId).coveredBills.map((x) => x.vendorBillId), [covered]);
  must(voidVendorCredit(w.t.ctx, { vendorCreditId: c, date: DAY, idempotencyKey: w.k() }));
  const after = w.read(run.batchId);
  assert.deepEqual([w.openBill(covered), after.coveredBills, after.setOffMinor, after.advice], [5000, [], 0, null]);
  ties(w);
});

test('a credit whose day comes while the run waits is named as one that came since, and as ahead until then', () => {
  const w = book();
  const v = w.vendor('Holzbau Beispiel AG');
  const run = w.made([w.bill(v)]);
  const ahead = w.credit(v, 700, '2026-07-21');
  const reasonAt = (now) => must(getPaymentBatch({ ...w.t.ctx, clock: { now: () => now } }, { batchId: run.batchId })).batch.openCreditNotes.map((n) => [n.vendorCreditId, n.reason]);
  assert.deepEqual(reasonAt(`${DAY}T10:00:00.000Z`), [[ahead, 'future']]);
  assert.deepEqual(reasonAt('2026-07-21T10:00:00.000Z'), [[ahead, 'since_run']]);
});

test('a run taken back on an earlier book day than its set-offs releases them on their own day, never before', () => {
  const w = book();
  const v = w.vendor('Holzbau Beispiel AG');
  const run = w.made([w.bill(v)]);
  assert.deepEqual(run.batch.setOffs, []);
  const c = w.credit(v);
  const b = w.bill(v, 50000);
  const second = w.made([b]);
  const ctx = { ...w.t.ctx, clock: { now: () => '2026-07-15T09:00:00.000Z' } };
  must(discardPaymentBatch(ctx, { batchId: second.batchId, confirmation: true, idempotencyKey: w.k() }));
  assert.deepEqual(w.read(second.batchId).setOffs.map((s) => [s.date, s.releasedOn]), [[TODAY, TODAY]]);
  assert.deepEqual([w.openBill(b), w.openCredit(c)], [50000, 20000]);
  ties(w);
});

test('an agent\'s proposal asks again when a day has come: a credit\'s, a bill\'s, a release dated ahead; and for the bill a credit names', () => {
  const rest = (w, now, verb, input, actor = 'studio') =>
    handleRest(verb, { workspaceId: w.t.workspaceId, idempotencyKey: w.k(), ...input }, { store: w.t.store, clock: { now: () => now }, ids: w.t.ids, actor }).body;
  const TODAY_AT = `${TODAY}T10:00:00.000Z`;
  const cases = {
    'a credit whose day comes': { make: (s) => s.w.credit(s.v, 700, '2026-07-21'), later: '2026-07-21T10:00:00.000Z' },
    'a bill whose day comes': { bill: { billDate: '2026-07-21' }, make: (s) => s.w.credit(s.v, 700), later: '2026-07-21T10:00:00.000Z' },
    'a release whose day comes': {
      make: (s) => {
        const c = s.w.credit(s.v);
        const other = s.w.bill(s.v, 20000);
        const app = must(applyVendorCredit(s.w.t.ctx, { vendorCreditId: c, applications: [{ vendorBillId: other, amountMinor: 20000 }], date: '2026-07-12', idempotencyKey: s.w.k() })).applicationIds[0];
        must(releaseVendorCreditApplication(s.w.t.ctx, { applicationId: app, date: '2026-07-21', idempotencyKey: s.w.k() }));
      },
      later: '2026-07-21T10:00:00.000Z',
    },
    'the bill a credit names is paid': {
      make: (s) => {
        s.named = s.w.bill(s.v, 5000);
        s.w.credit(s.v, 5000, '2026-07-10', { correctsBillId: s.named });
      },
      change: (s) => s.w.pay(s.named, 5000),
      later: TODAY_AT,
    },
  };
  for (const [name, c] of Object.entries(cases)) {
    for (const form of ['itemIds', 'items']) {
      const w = book();
      const v = w.vendor('Holzbau Beispiel AG');
      const s = { w, v };
      const b = w.bill(v, 108100, c.bill ?? {});
      c.make(s);
      const propose = () => rest(w, TODAY_AT, 'create_payment_batch', { bankAccountId: w.t.bankAccountId, [form]: form === 'items' ? [{ vendorBillId: b }] : [b], executionDate: '2026-07-24' }, 'agent').actionId;
      const [first, second] = [propose(), propose()];
      assert.ok(first && second, name);
      assert.equal(must(rest(w, TODAY_AT, 'approve_drafted_action', { actionId: first })).ok, true, `${name}: unchanged it runs`);
      must(w.discard(w.t.store.db.prepare('SELECT id FROM payment_batch').get().id));
      c.change?.(s);
      assert.equal(rest(w, c.later, 'approve_drafted_action', { actionId: second }).error, 'vorschlag_stale', `${name} (${form})`);
      assert.equal(w.count('payment_batch'), 1, name);
    }
  }
});

test('merged suppliers are one', () => {
  const w = book();
  const [v, old] = [w.vendor('Holzbau Beispiel AG'), w.vendor('Holzbau Beispiel (alt)', OTHER_IBAN)];
  const b = w.bill(v);
  const c = w.credit(old, 9000);
  must(mergeContacts(w.t.ctx, { sourceId: old, targetId: v, idempotencyKey: w.k() }));
  assert.deepEqual(setOffs(w.made([b]).batch), [[c, b, 9000]]);
  ties(w);
});

test('name and off set nothing off; one run chooses otherwise and a run rebuilt from it keeps its value', () => {
  const w = book();
  const v = w.vendor('Holzbau Beispiel AG');
  const [b, d] = [w.bill(v), w.bill(v, 30000)];
  const c = w.credit(v);
  for (const value of ['name', 'off']) {
    const run = w.made([b], { openCredits: value });
    assert.deepEqual([run.batch.openCredits, items(run.batch), run.batch.setOffs, run.batch.openCreditNotes.length], [value, [[b, 108100, 0]], [], value === 'name' ? 1 : 0]);
    must(w.discard(run.batchId));
  }
  w.set('creditor_payments.open_credits', 'off');
  assert.deepEqual(w.made([d]).batch.setOffs, []);
  const run = w.made([b], { openCredits: 'apply' });
  assert.deepEqual(setOffs(run.batch), [[c, b, 20000]]);
});

test('a refund in between: only what is left of the credit counts; a set-off by hand too', () => {
  const w = book();
  const v = w.vendor('Holzbau Beispiel AG');
  const [b, d] = [w.bill(v), w.bill(v, 30000)];
  const c = w.credit(v);
  must(refundVendorCredit(w.t.ctx, { vendorCreditId: c, amountMinor: 5000, bankAccountId: w.t.bankId, date: '2026-07-12', idempotencyKey: w.k() }));
  must(applyVendorCredit(w.t.ctx, { vendorCreditId: c, applications: [{ vendorBillId: d, amountMinor: 4000 }], date: '2026-07-13', idempotencyKey: w.k() }));
  assert.deepEqual(setOffs(w.made([b]).batch), [[c, b, 11000]]);
  ties(w);
});

test('a release dated ahead: until its day the credit counts as used, so the run leaves that pair out', () => {
  const w = book();
  const v = w.vendor('Holzbau Beispiel AG');
  const [b, d] = [w.bill(v), w.bill(v, 20000)];
  const c = w.credit(v);
  const app = must(applyVendorCredit(w.t.ctx, { vendorCreditId: c, applications: [{ vendorBillId: d, amountMinor: 20000 }], date: '2026-07-12', idempotencyKey: w.k() })).applicationIds[0];
  must(releaseVendorCreditApplication(w.t.ctx, { applicationId: app, date: '2026-07-25', idempotencyKey: w.k() }));
  const { batch } = w.made([b]);
  assert.deepEqual([batch.setOffs, items(batch)], [[], [[b, 108100, 0]]]);
  assert.equal(batch.openCreditNotes[0].vendorCreditId, c);
  ties(w);
});

test('a release dated ahead on a part: two bills of one credit, or two credits on one bill, are judged together; the pair too many is left out', () => {
  const later = (w, creditId, billId, amountMinor) => {
    const app = must(applyVendorCredit(w.t.ctx, { vendorCreditId: creditId, applications: [{ vendorBillId: billId, amountMinor }], date: '2026-07-12', idempotencyKey: w.k() })).applicationIds[0];
    must(releaseVendorCreditApplication(w.t.ctx, { applicationId: app, date: '2026-07-25', idempotencyKey: w.k() }));
  };
  const w = book();
  const v = w.vendor('Holzbau Beispiel AG');
  const [one, two, elsewhere] = [w.bill(v, 6000), w.bill(v, 8000), w.bill(v, 10000)];
  const c = w.credit(v, 20000);
  later(w, c, elsewhere, 10000);
  // 100.00 of 200.00 is free until the 25th: 60.00 fits, 80.00 more does not.
  const small = w.bill(v, 100);
  assert.deepEqual(setOffs(w.made([one, two, small]).batch), [[c, one, 6000], [c, small, 100]]);
  ties(w);

  const x = book();
  const y = x.vendor('Holzbau Beispiel AG');
  const b = x.bill(y, 10000);
  const [d, e, f] = [x.credit(y, 5000, '2026-07-09'), x.credit(y, 3000), x.credit(y, 4000, '2026-07-11')];
  later(x, d, b, 5000);
  const { batch } = x.made([b]);
  // Until the 25th 50.00 of the bill still counts as settled: 30.00 fits beside it, 40.00 more does not.
  assert.deepEqual(setOffs(batch), [[e, b, 3000]]);
  assert.deepEqual(new Set(batch.openCreditNotes.map((n) => n.vendorCreditId)), new Set([d, f]));
  ties(x);
});

test('a locked month: no run is written; and a run made before the lock cannot be discarded into it', () => {
  const w = book();
  const v = w.vendor('Holzbau Beispiel AG');
  const [b, d] = [w.bill(v), w.bill(v, 30000, { taxCode: 'none' })];
  w.credit(v);
  const live = w.made([b]);
  w.credit(v, 5000);
  must(lockPeriod(w.t.ctx, { period: '2026-07', kind: 'soft', reason: 'Monatsabschluss', idempotencyKey: w.k() }));
  refuses(w, () => w.run([d]), 'period_locked');
  refuses(w, () => w.discard(live.batchId), 'period_locked');
  refuses(w, () => w.remove(live.batchId, b), 'period_locked');
  assert.equal(w.read(live.batchId).status, 'draft');
});

test('a refusal after the credits were set off writes nothing: a supplier without an IBAN, a past date', () => {
  const w = book();
  const [v, u] = [w.vendor('Holzbau Beispiel AG'), must(createContact(w.t.ctx, { partyRole: 'vendor', name: 'Ohne IBAN AG', idempotencyKey: w.k() })).contact.id];
  const [b, noIban] = [w.bill(v), w.bill(u, 30000)];
  w.credit(v);
  refuses(w, () => w.run([b, noIban]), 'needs_creditor_iban');
  assert.equal(w.run([b], { executionDate: '2026-07-01' }).error, 'execution_date_past');
  assert.equal(w.count('vendor_credit_application'), 0);
});

test('the same key twice is one run and one set-off, also with another openCredits; a second key is refused', () => {
  const w = book();
  const v = w.vendor('Holzbau Beispiel AG');
  const b = w.bill(v);
  w.credit(v);
  const first = w.made([b], { idempotencyKey: 'same' });
  assert.deepEqual(w.run([b], { idempotencyKey: 'same' }), first);
  assert.deepEqual(w.run([b], { idempotencyKey: 'same', openCredits: 'off' }), first);
  refuses(w, () => w.run([b], { idempotencyKey: 'other' }), 'already_batched');
  assert.deepEqual([w.count('payment_batch'), w.count('vendor_credit_application')], [1, 1]);
  const gone = must(discardPaymentBatch(w.t.ctx, { batchId: first.batchId, idempotencyKey: 'gone' }));
  assert.deepEqual(discardPaymentBatch(w.t.ctx, { batchId: first.batchId, idempotencyKey: 'gone' }), gone);
  assert.equal(w.count('vendor_credit_application_release'), 1);
});

test('two processes, one credit: whoever writes second sees it used', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-run-credits-'));
  const w = book({ location: join(dir, 'book.db') });
  const storeB = new SqliteStore({ location: join(dir, 'book.db'), clock: w.t.clock });
  try {
    const { workspaceId, clock } = w.t;
    const ctxB = makeContext(storeB, { workspaceId, actor: 'user_1', clock, ids: systemIdGen, ...ledgerPorts({ store: storeB, workspaceId, ids: systemIdGen }) });
    const v = w.vendor('Holzbau Beispiel AG');
    const [b, d] = [w.bill(v), w.bill(v, 50000)];
    const c = w.credit(v);
    const { tx } = w.t.store;
    let other;
    w.t.store.tx = (fn) => {
      w.t.store.tx = tx;
      other = must(createPaymentBatch(ctxB, { bankAccountId: w.t.bankAccountId, itemIds: [d], executionDate: DAY, idempotencyKey: 'b' }));
      return tx.call(w.t.store, fn);
    };
    const mine = w.made([b]);
    assert.deepEqual([setOffs(other.batch), mine.batch.setOffs, items(mine.batch)], [[[c, d, 20000]], [], [[b, 108100, 0]]]);
    ties(w);
  } finally {
    storeB.close();
    w.t.store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the floor under the verbs: a set-off row beyond the credit is refused by the table itself', () => {
  const w = book();
  const v = w.vendor('Holzbau Beispiel AG');
  const b = w.bill(v);
  const c = w.credit(v);
  w.made([b]);
  const insert = () => w.t.store.db.prepare("INSERT INTO vendor_credit_application (id, workspace_id, credit_id, vendor_bill_id, amount_minor, application_date, actor, created_at) VALUES ('x', ?, ?, ?, 1, ?, 'x', 'x')").run(w.t.workspaceId, c, b, TODAY);
  assert.throws(insert, /vendor_credit_used_beyond_its_amount/);
  const refund = () => w.t.store.db.prepare("INSERT INTO vendor_credit_refund (id, workspace_id, credit_id, amount_minor, refund_date, entry_id, actor, created_at) SELECT 'x', workspace_id, ?, 1, ?, id, 'x', 'x' FROM journal_entry WHERE workspace_id = ? LIMIT 1").run(c, TODAY, w.t.workspaceId);
  assert.throws(refund, /vendor_credit_used_beyond_its_amount/);
});

test('§H-TENANT: another book sees neither the run nor its set-offs, and its credits never count here', () => {
  const w = book();
  const v = w.vendor('Holzbau Beispiel AG');
  const b = w.bill(v);
  const own = w.credit(v);
  const other = secondWorkspace(w.t);
  const { db } = w.t.store;
  db.pragma('foreign_keys = OFF');
  const row = db.prepare('SELECT * FROM vendor_credit WHERE id = ?').get(own);
  const alien = { ...row, id: 'alien', workspace_id: other.ctx.workspaceId, vendor_reference: 'GS-FREMD', number: null, idempotency_key: 'alien' };
  const cols = Object.keys(row);
  db.prepare(`INSERT INTO vendor_credit (${cols.join(', ')}) VALUES (${cols.map((c) => `@${c}`).join(', ')})`).run(alien);
  const { batchId, batch } = w.made([b]);
  assert.deepEqual(setOffs(batch), [[own, b, 20000]]);
  for (const act of [getPaymentBatch, paymentBatchRemittance]) assert.equal(act(other.ctx, { batchId }).error, 'not_found');
  assert.equal(markPaymentAdviceSent(other.ctx, { batchId, idempotencyKey: 'o' }).error, 'not_found');
  assert.equal(discardPaymentBatch(other.ctx, { batchId, idempotencyKey: 'o' }).error, 'not_found');
  assert.equal(standing(w.read(batchId)), 1);
});

test('the words to the supplier: beside a reference in AddtlRmtInf, left out and named when they do not fit, have no number or hold a foreign character', () => {
  const w = book();
  const v = w.vendor('Holzbau Beispiel AG');
  const full = 'Rechnung '.padEnd(135, 'x');
  const b = w.bill(v, 108100, { paymentMessage: full });
  const c = w.credit(v, 20000, '2026-07-10', { vendorReference: 'GS-17' });
  const run = w.made([b]);
  assert.deepEqual([run.batch.setOffs[0].numberInFile, run.batch.setOffs[0].numberLeftOut], [false, 'no_room']);
  assert.match(w.xml(run.batchId), /<CtrlSum>881\.00/, 'never a reason to refuse');
  must(w.discard(run.batchId));

  const scor = w.bill(v, 40000, { paymentReferenceKind: 'scor', paymentReference: 'RF18539007547034' });
  const withRef = w.made([scor]);
  assert.match(w.xml(withRef.batchId), /<Ref>RF18539007547034<\/Ref>[\s\S]*<AddtlRmtInf>[^<]*Gutschrift GS-17<\/AddtlRmtInf>/);
  must(w.discard(withRef.batchId));
  assert.equal(w.openCredit(c), 20000);

  const x = book();
  const u = x.vendor('Holzbau Beispiel AG');
  const [d, e] = [x.bill(u), x.bill(u, 5000)];
  const none = x.credit(u, 1000, '2026-07-02', { vendorReference: undefined });
  const odd = x.credit(u, 1000, '2026-07-03', { vendorReference: 'GS № 4' });
  const fine = x.credit(u, 1000, '2026-07-04', { vendorReference: 'GS-9' });
  const covers = x.credit(u, 5000, '2026-07-05', { correctsBillId: e, vendorReference: 'GS-10' });
  const { batch, batchId } = x.made([d, e]);
  assert.deepEqual(new Map(batch.setOffs.map((s) => [s.vendorCreditId, s.numberLeftOut])), new Map([[covers, 'no_transfer'], [none, 'no_number'], [odd, 'outside_charset'], [fine, null]]));
  assert.match(x.xml(batchId), /Gutschrift GS-9</);
});

test('the advice names every set-off and every covered bill, a supplier without a transfer too; a person marks it sent and can take that back', () => {
  const w = book();
  const [v, u] = [w.vendor('Holzbau Beispiel AG'), w.vendor('Malerei Erfunden AG', OTHER_IBAN)];
  const [b, d] = [w.bill(v), w.bill(u, 20000)];
  w.credit(v, 20000, '2026-07-10', { vendorReference: 'GS-17' });
  w.credit(u, 20000, '2026-07-11', { vendorReference: 'GS-18' });
  const { batchId, batch } = w.made([b, d]);
  assert.deepEqual(batch.advice, { toSend: true, sentAt: null, sentBy: null });
  const mark = (over = {}, ctx = w.t.ctx) => markPaymentAdviceSent(ctx, { batchId, idempotencyKey: w.k(), ...over });
  refuses(w, () => mark(), 'not_generated');
  w.file(batchId);
  const { advices } = must(paymentBatchRemittance(w.t.ctx, { batchId }));
  const of = (id) => advices.find((a) => a.vendorId === id);
  assert.match(of(v).text, /881\.00.*verrechnet mit Gutschrift GS-17 vom 10\.07\.2026: .*200\.00/);
  assert.match(of(v).text, /Total überwiesen: .*881\.00/);
  assert.match(of(u).text, /nichts überwiesen, verrechnet mit Gutschrift GS-18 vom 11\.07\.2026: .*200\.00/);
  assert.deepEqual([of(u).totalMinor, of(u).creditorIban, of(u).coveredBills.map((x) => x.vendorBillId)], [0, null, [d]]);
  refuses(w, () => mark({}, { ...w.t.ctx, actor: 'agent' }), 'person_only');
  refuses(w, () => mark({ sent: false }), 'invalid_input', { field: 'sent' });
  const done = must(mark({ idempotencyKey: 'sent' }));
  assert.equal(done.batch.advice.toSend, false);
  assert.deepEqual(mark({ idempotencyKey: 'sent' }), done);
  refuses(w, () => mark(), 'already_sent');
  assert.equal(must(mark({ sent: false })).batch.advice.toSend, true);

  const plain = book();
  const r = plain.made([plain.bill(plain.vendor('Holzbau Beispiel AG'))]);
  plain.file(r.batchId);
  assert.equal(markPaymentAdviceSent(plain.t.ctx, { batchId: r.batchId, idempotencyKey: 'x' }).error, 'invalid_input');
});

test('a released run (D237) counts its transfers and shows what was set off', () => {
  const w = book();
  const v = w.vendor('Holzbau Beispiel AG');
  const b = w.bill(v);
  w.credit(v);
  w.set('creditor_payments.release_threshold_minor', 100000);
  const below = w.made([b]);
  assert.match(w.xml(below.batchId), /881\.00/, '881.00 is under the limit of 1\'000.00, though the bill was above it');
  must(w.discard(below.batchId));
  w.set('creditor_payments.release_threshold_minor', 88100);
  const run = w.made([b]);
  assert.equal(generatePain001(w.t.ctx, { batchId: run.batchId, idempotencyKey: w.k() }).error, 'needs_release');
  const released = must(releasePaymentBatch(w.t.ctx, { batchId: run.batchId, idempotencyKey: w.k() }));
  assert.equal(standing(released.batch ?? w.read(run.batchId)), 1);
  w.file(run.batchId);
});

test('an agent\'s proposal asks again when a credit moved or the value changed, and runs when nothing did', () => {
  const rest = (w, verb, input, actor = 'studio') => handleRest(verb, { workspaceId: w.t.workspaceId, idempotencyKey: w.k(), ...input }, { store: w.t.store, clock: w.t.clock, ids: w.t.ids, actor }).body;
  const setup = () => {
    const w = book();
    const v = w.vendor('Holzbau Beispiel AG');
    const b = w.bill(v);
    const c = w.credit(v);
    const propose = (over = {}) => {
      const d = rest(w, 'create_payment_batch', { bankAccountId: w.t.bankAccountId, itemIds: [b], executionDate: DAY, ...over }, 'agent');
      assert.equal(d.drafted, true, JSON.stringify(d).slice(0, 300));
      return () => rest(w, 'approve_drafted_action', { actionId: d.actionId });
    };
    return { w, v, b, c, propose };
  };
  const still = setup();
  const ran = must(still.propose()());
  assert.ok(JSON.stringify(ran).includes('setOffs'));
  assert.equal(still.w.openBill(still.b), 88100);

  const changes = {
    'a credit posted since': (s) => s.w.credit(s.v, 500),
    'the credit used elsewhere': (s) => must(refundVendorCredit(s.w.t.ctx, { vendorCreditId: s.c, amountMinor: 100, bankAccountId: s.w.t.bankId, date: '2026-07-12', idempotencyKey: s.w.k() })),
    'the value changed': (s) => s.w.set('creditor_payments.open_credits', 'off'),
    'the due date of its bill moved': (s) => s.w.set('bills.due_change', 'reason') && must(rest(s.w, 'change_vendor_bill_due_date', { vendorBillId: s.b, dueDate: '2026-08-20', reason: 'verlängert' })),
    'a part of its bill paid': (s) => s.w.pay(s.b, 8100),
  };
  for (const [name, change] of Object.entries(changes)) {
    const s = setup();
    const approve = s.propose();
    change(s);
    assert.equal(approve().error, 'vorschlag_stale', name);
    assert.equal(s.w.count('payment_batch'), 0, name);
  }

  // What the run does not touch asks nobody again: another bill of the supplier, and a bill of one without a credit.
  const beside = setup();
  const same = beside.w.bill(beside.v, 5000);
  const other = beside.w.bill(beside.w.vendor('Druck Erfunden AG'), 6000);
  const approveBeside = beside.propose();
  beside.w.pay(same, 1000);
  beside.w.pay(other, 1000);
  must(approveBeside());
  assert.equal(beside.w.openBill(beside.b), 88100);
  const back = setup();
  back.w.set('creditor_payments.open_credits', 'off');
  const approve = back.propose();
  back.w.set('creditor_payments.open_credits', 'apply');
  assert.equal(approve().error, 'vorschlag_stale', 'proposed under off, approved under apply');
  const stated = setup();
  const approveStated = stated.propose({ openCredits: 'off' });
  stated.w.credit(stated.v, 500);
  must(approveStated());
  assert.equal(stated.w.openBill(stated.b), 108100);
});

test('the proposal list names the credits before a run exists, under apply as under name', () => {
  const w = book();
  const v = w.vendor('Holzbau Beispiel AG');
  w.bill(v);
  const c = w.credit(v);
  assert.deepEqual(must(listPayableOpenItems(w.t.ctx, {})).openCreditNotes.map((x) => x.vendorCreditId), [c]);
});

// --- US-A18.25: the credits settle everything, in a run without a transfer ---------------------------------------------

const settle = (w, bills, over = {}) => w.run(bills, { setOffOnly: true, ...over });
const reading = (w, bills, over = {}) =>
  previewRunCredits(w.t.ctx, { items: bills.map((x) => (typeof x === 'string' ? { vendorBillId: x } : x)), executionDate: DAY, ...over });

test('set-offs alone: 1\'081.00 and 324.30 with a credit of 1\'500.00 make a run without a transfer, and 2000 ties', () => {
  const w = book();
  const v = w.vendor('Holzbau Beispiel AG');
  const [b, d] = [w.bill(v), w.bill(v, 32430)];
  const c = w.credit(v, 150000);
  const entries = w.count('journal_entry');
  const before = w.dump();
  const read = must(reading(w, [b, d]));
  assert.equal(w.dump(), before, 'the reading writes nothing');
  assert.deepEqual([read.selectedMinor, read.setOffMinor, read.transferMinor, read.coversAll, read.currency], [140530, 140530, 0, true, 'CHF']);
  assert.deepEqual(read.creditsLeft.map((x) => [x.vendorCreditId, x.openMinor]), [[c, 9470]]);
  refuses(w, () => w.run([b, d]), 'nothing_to_transfer');

  const { batchId, batch } = must(settle(w, [b, d]));
  assert.deepEqual([batch.status, batch.items, batch.ctrlSumMinor, batch.nbOfTxs, batch.executionDate, batch.setOffMinor, batch.currency], ['set_off', [], 0, 0, TODAY, 140530, 'CHF']);
  assert.deepEqual(setOffs(batch), read.setOffs.map((s) => [s.vendorCreditId, s.vendorBillId, s.amountMinor]));
  assert.deepEqual([w.openBill(b), w.openBill(d), w.openCredit(c)], [0, 0, 9470]);
  assert.equal(w.count('journal_entry'), entries, 'nothing is booked');
  assert.deepEqual(must(listPaymentBatches(w.t.ctx, { status: 'set_off' })).batches.map((x) => x.id), [batchId]);
  ties(w);

  // Its suppliers are told at once, and nothing of a payment works on it.
  const { advices } = must(paymentBatchRemittance(w.t.ctx, { batchId }));
  assert.match(advices[0].text, /verrechnet mit Gutschrift/);
  assert.equal(must(markPaymentAdviceSent(w.t.ctx, { batchId, idempotencyKey: w.k() })).batch.advice.toSend, false);
  refuses(w, () => generatePain001(w.t.ctx, { batchId, idempotencyKey: w.k() }), 'run_without_transfer');
  refuses(w, () => markBatchPaid(w.t.ctx, { batchId, confirmation: true, valueDate: DAY, idempotencyKey: w.k() }), 'run_without_transfer');
  refuses(w, () => w.remove(batchId, b), 'run_without_transfer');
  for (const status of ['draft', 'generated', 'paid']) {
    assert.throws(() => w.t.store.db.prepare('UPDATE payment_batch SET status = ? WHERE id = ?').run(status, batchId), /set_off_has_no_transfer/);
  }

  // Taken back without a question: there was no file.
  const gone = must(discardPaymentBatch(w.t.ctx, { batchId, idempotencyKey: w.k() }));
  assert.equal(gone.releasedSetOffs.length, 2);
  assert.deepEqual([gone.batch.status, gone.batch.currency, gone.batch.advice], ['discarded', 'CHF', null]);
  assert.deepEqual([w.openBill(b), w.openBill(d), w.openCredit(c)], [108100, 32430, 150000]);
  assert.deepEqual(items(w.made([b], { openCredits: 'off' }).batch), [[b, 108100, 0]], 'the bill is payable again');
  ties(w);
});

test('set-offs alone: a credit used meanwhile leaves a bill open, so nothing is written; the reading says what is left', () => {
  const w = book();
  const v = w.vendor('Holzbau Beispiel AG');
  const [b, d, other] = [w.bill(v), w.bill(v, 32430), w.bill(v, 100000)];
  const c = w.credit(v, 150000);
  assert.equal(must(reading(w, [b, d])).coversAll, true);
  must(applyVendorCredit(w.t.ctx, { vendorCreditId: c, applications: [{ vendorBillId: other, amountMinor: 100000 }], date: '2026-07-13', idempotencyKey: w.k() }));
  refuses(w, () => settle(w, [b, d]), 'credits_do_not_cover', { openBillIds: [b, d], coveredBillIds: [] });
  const read = must(reading(w, [b, d]));
  assert.deepEqual([read.coversAll, read.setOffMinor, read.transferMinor], [false, 50000, 90530]);
  assert.equal(w.made([b, d]).batch.items.reduce((n, i) => n + i.amountMinor, 0), read.transferMinor);
  ties(w);
});

test('the receipt of the reading: a run made with it is refused when a credit, a bill or the account moved, and runs when nothing did', () => {
  const rest = (w, verb, input) => handleRest(verb, { workspaceId: w.t.workspaceId, ...input }, { store: w.t.store, clock: w.t.clock, ids: w.t.ids, actor: 'studio' }).body;
  const setup = () => {
    const w = book();
    const v = w.vendor('Holzbau Beispiel AG');
    const [b, d, other] = [w.bill(v), w.bill(v, 32430), w.bill(v, 100000)];
    const c = w.credit(v, 150000);
    const asked = { bankAccountId: w.t.bankAccountId, itemIds: [b, d], executionDate: DAY };
    const shown = rest(w, 'preview_payment_batch', asked);
    assert.equal(shown.ok, true, JSON.stringify(shown).slice(0, 300));
    assert.deepEqual([shown.coversAll, shown.commitFields], [true, { bankAccountId: w.t.bankAccountId }]);
    assert.match(shown.previewSha256, /^[0-9a-f]{64}$/);
    const run = (over = {}) => rest(w, 'create_payment_batch', { ...asked, setOffOnly: true, idempotencyKey: w.k(), expectPreviewSha256: shown.previewSha256, ...over });
    return { w, v, b, d, other, c, run };
  };
  // Nothing moved: the run is the one that was shown.
  {
    const { w, run } = setup();
    const made = run();
    assert.equal(made.ok, true, JSON.stringify(made).slice(0, 300));
    assert.deepEqual([made.batch.status, made.batch.setOffMinor], ['set_off', 140530]);
    ties(w);
  }
  // A credit that came meanwhile and changes nothing of what was shown does not refuse.
  {
    const s = setup();
    s.w.credit(s.v, 5000, '2026-07-15');
    assert.equal(s.run().batch?.status, 'set_off');
    ties(s.w);
  }
  // A credit used elsewhere, a bill part paid, another selection, another account: each is refused and leaves no trace.
  for (const [name, move, over] of [
    ['credit', ({ w, c, other }) => must(applyVendorCredit(w.t.ctx, { vendorCreditId: c, applications: [{ vendorBillId: other, amountMinor: 100000 }], date: '2026-07-13', idempotencyKey: w.k() })), {}],
    ['bill', ({ w, b }) => w.pay(b, 8100), {}],
    ['selection', () => undefined, ({ b }) => ({ itemIds: [b] })],
    ['account', () => undefined, () => ({ bankAccountId: 'bank_anderes' })],
  ]) {
    const s = setup();
    move(s);
    const before = s.w.dump();
    const res = s.run(typeof over === 'function' ? over(s) : over);
    assert.equal(res.error, 'preview_stale', `${name}: ${JSON.stringify(res).slice(0, 300)}`);
    assert.equal(s.w.dump(), before, `${name}: a refusal leaves no trace`);
    ties(s.w);
  }
  // Without the receipt the engine still judges anew, as before.
  {
    const s = setup();
    must(applyVendorCredit(s.w.t.ctx, { vendorCreditId: s.c, applications: [{ vendorBillId: s.other, amountMinor: 100000 }], date: '2026-07-13', idempotencyKey: s.w.k() }));
    assert.equal(s.run({ expectPreviewSha256: undefined }).error, 'credits_do_not_cover');
  }
});

test('the reading refuses a part no run takes, with the code and the open amount of the run', () => {
  const w = book();
  const v = w.vendor('Holzbau Beispiel AG');
  const b = w.bill(v);
  w.credit(v, 20000);
  // A typed part is paid as typed and takes no credit: at most the 1'081.00 that are open.
  for (const amountMinor of [108101, 500000, 0, -50000, '1000', 10.5]) {
    const asked = [{ vendorBillId: b, amountMinor }];
    refuses(w, () => reading(w, asked), 'invalid_amount', { vendorBillId: b, openMinor: 108100 });
    refuses(w, () => w.run(asked), 'invalid_amount', { vendorBillId: b, openMinor: 108100 });
  }
  const part = must(reading(w, [{ vendorBillId: b, amountMinor: 88100 }]));
  assert.deepEqual([part.selectedMinor, part.setOffMinor, part.transferMinor], [88100, 0, 88100]);
  assert.equal(w.made([{ vendorBillId: b, amountMinor: 88100 }]).batch.items.reduce((n, i) => n + i.amountMinor, 0), part.transferMinor);
  ties(w);
});

test('set-offs alone: a locked month, a typed amount, name and off, a wrong value and a missing right write nothing', () => {
  const w = book();
  const v = w.vendor('Holzbau Beispiel AG');
  const b = w.bill(v);
  w.credit(v, 150000);
  refuses(w, () => settle(w, [b], { setOffOnly: 'yes' }), 'invalid_input', { field: 'setOffOnly' });
  refuses(w, () => settle(w, [b], { openCredits: 'name' }), 'invalid_input', { field: 'openCredits' });
  refuses(w, () => settle(w, [{ vendorBillId: b, amountMinor: 50000 }]), 'credits_do_not_cover');
  const other = secondWorkspace(w.t);
  assert.notEqual(previewRunCredits(other.ctx, { itemIds: [b], executionDate: DAY }).ok, true, 'another workspace reads nothing of it');
  must(lockPeriod(w.t.ctx, { period: '2026-07', kind: 'soft', reason: 'Monatsabschluss', idempotencyKey: w.k() }));
  refuses(w, () => settle(w, [b]), 'period_locked');
});

test('set-offs alone: the same key twice is one run; one set-off released by hand reopens its bill, and the rest is taken back with the run', () => {
  const w = book();
  const v = w.vendor('Holzbau Beispiel AG');
  const [b, d] = [w.bill(v), w.bill(v, 32430)];
  const c = w.credit(v, 150000);
  const first = must(settle(w, [b, d], { idempotencyKey: 'same' }));
  assert.deepEqual(settle(w, [b, d], { idempotencyKey: 'same' }), first);
  assert.deepEqual([w.count('payment_batch'), w.count('vendor_credit_application')], [1, 2]);
  const app = first.batch.setOffs.find((s) => s.vendorBillId === d).applicationId;
  must(releaseVendorCreditApplication(w.t.ctx, { applicationId: app, date: TODAY, idempotencyKey: w.k() }));
  assert.deepEqual([w.openBill(d), w.read(first.batchId).setOffMinor, w.read(first.batchId).status], [32430, 108100, 'set_off']);
  must(w.discard(first.batchId));
  assert.deepEqual([w.openBill(b), w.openCredit(c)], [108100, 150000]);
  ties(w);
});

/** One book at a time: hundreds of invented books left open use up the memory of a test machine. */
let open;
const nextBook = () => {
  open?.t.store.close();
  open = book();
  return open;
};

test('the reading says what the run does: random bills, credits, Skonto and typed amounts, under every value', () => {
  let seed = 7;
  const rnd = (n) => (seed = (seed * 48271) % 2147483647) % n;
  for (let round = 0; round < 60; round += 1) {
    const w = nextBook();
    const vendors = [w.vendor('Holzbau Beispiel AG'), w.vendor('Papeterie Musterhof GmbH', OTHER_IBAN)];
    if (rnd(2) === 0) for (const v of vendors) w.terms(v);
    const bills = Array.from({ length: 1 + rnd(4) }, () => w.bill(vendors[rnd(2)], 5000 + rnd(100000)));
    for (let i = rnd(4); i > 0; i -= 1) w.credit(vendors[rnd(2)], 1000 + rnd(120000));
    const chosen = bills.map((id) => ({ vendorBillId: id, ...(rnd(6) === 0 ? { amountMinor: 1000 + rnd(3000) } : rnd(4) === 0 ? { skontoMinor: 1 + rnd(40) } : rnd(5) === 0 ? { amountMinor: 1000 + rnd(3000), skontoMinor: 1 + rnd(40) } : {}) }));
    const openCredits = ['apply', 'apply', 'name', 'off'][rnd(4)];
    const read = reading(w, chosen, { openCredits });
    const run = w.run(chosen, { openCredits, ...(read.coversAll ? { setOffOnly: true } : {}) });
    assert.equal(read.ok, run.ok, `round ${round}: ${JSON.stringify([read.error, run.error])}`);
    if (!run.ok) {
      assert.equal(read.error, run.error);
      continue;
    }
    assert.equal(read.transferMinor, run.batch.items.reduce((n, i) => n + i.amountMinor, 0), `round ${round}, ${openCredits}`);
    assert.deepEqual(read.setOffs.map((s) => [s.vendorCreditId, s.vendorBillId, s.amountMinor]), setOffs(run.batch), `round ${round}`);
    assert.equal(run.batch.status, read.coversAll ? 'set_off' : 'draft');
    ties(w);
  }
});

test('a Skonto no run takes is refused by the reading too, with or without a typed part, under every value', () => {
  const cases = [
    ['above the terms', { skontoMinor: 5000 }],
    ['above the bill', { skontoMinor: 200000 }],
    ['negative', { skontoMinor: -5 }],
    ['without terms and without a reason', { skontoMinor: 2000 }, 'noterms'],
    ['within the terms', { skontoMinor: 2000 }],
    ['within the terms, the exact rest typed', { skontoMinor: 2000, amountMinor: 105938 }],
    ['within the terms, a part typed', { skontoMinor: 2000, amountMinor: 50000 }],
    ['a part typed where a part may carry a Skonto', { skontoMinor: 1000, amountMinor: 50000 }, 'pro_rata'],
    ['a part above what is open', { skontoMinor: 2000, amountMinor: 108101 }],
  ];
  let refused = 0;
  for (const [label, item, setup] of cases) {
    for (const credit of [false, true]) {
      for (const openCredits of ['apply', 'name', 'off']) {
        const w = nextBook();
        const v = w.vendor('Holzbau Beispiel AG');
        if (setup !== 'noterms') w.terms(v);
        if (setup === 'pro_rata') w.set('bills.skonto_part_payment', 'pro_rata');
        const b = w.bill(v);
        if (credit) w.credit(v, 20000);
        const items = [{ vendorBillId: b, ...item }];
        const read = reading(w, items, { openCredits });
        const run = w.run(items, { openCredits, ...(read.coversAll ? { setOffOnly: true } : {}) });
        const where = `${label}, ${credit ? 'a credit open' : 'no credit'}, ${openCredits}: ${JSON.stringify([read.error, read.reason, run.error, run.reason])}`;
        assert.equal(read.ok, run.ok, where);
        if (!run.ok) {
          refused += 1;
          assert.equal(read.error, run.error, where);
          if (read.reason !== undefined && run.reason !== undefined) assert.equal(read.reason, run.reason, where);
          continue;
        }
        assert.equal(read.transferMinor, run.batch.items.reduce((n, i) => n + i.amountMinor, 0), where);
        assert.ok(read.transferMinor > 0, where);
        ties(w);
      }
    }
  }
  assert.ok(refused >= 24, `the refusals are really asked: ${refused}`);
});

test('the reading and the run agree over the whole field: parts, Skonto, naming credits, part-paid bills, every setting', () => {
  // From the third independent look: 420 invented cases. Taken or refused alike, and the same sums when taken. Where both
  // refuse, the code may differ (the reading judges every Skonto before any part, the run goes bill by bill).
  const refusedBoth = { n: 0 };
  for (const start of [17, 59, 3011]) {
    let seed = start;
    const rnd = (n) => (seed = (seed * 48271) % 2147483647) % n;
    for (let round = 0; round < 140; round += 1) {
      const w = nextBook();
      const vendors = [w.vendor('Holzbau Beispiel AG'), w.vendor('Papeterie Musterhof GmbH', OTHER_IBAN)];
      if (rnd(3) !== 0) for (const v of vendors) w.terms(v);
      if (rnd(4) === 0) w.set('bills.skonto_part_payment', 'pro_rata');
      const perBill = rnd(4) === 0;
      if (perBill) w.set('creditor_payments.date_per_bill', 'on');
      const bills = Array.from({ length: 1 + rnd(3) }, () => {
        const v = vendors[rnd(2)];
        return { v, id: w.bill(v, 21500 + rnd(97000)) };
      });
      for (const b of bills) {
        if (rnd(4) === 0) w.pay(b.id, 1200 + rnd(14300));
        if (rnd(4) === 0) {
          try {
            w.credit(b.v, 650 + rnd(29000), '2026-07-09', { correctsBillId: b.id });
          } catch {
            // A credit above what the bill allows is refused: the case goes on without it.
          }
        }
      }
      for (let i = rnd(3); i > 0; i -= 1) w.credit(vendors[rnd(2)], 1150 + rnd(88000));
      const chosen = bills.map((b) => {
        const open = w.openBill(b.id);
        const it = { vendorBillId: b.id };
        const k = rnd(8);
        const sk = [1, 100, 400, Math.round(open * 0.0185), Math.round(open * 0.0186), Math.round(open * 0.019), 2900, open, open + 7][rnd(9)];
        if (k >= 2 && k <= 5) it.skontoMinor = sk;
        if (k === 4) it.amountMinor = [open - Math.round(sk * 1.081), 900 + rnd(5200), open, open + 1][rnd(4)];
        if (k === 5 && rnd(2) === 0) it.skontoReason = 'vom Lieferanten gewährt';
        if (k === 6) it.amountMinor = [900 + rnd(5200), open, open + 1, 0][rnd(4)];
        if (perBill && rnd(3) === 0) it.executionDate = ['2026-07-22', '2026-07-29', '2026-08-04', '2026-08-19'][rnd(4)];
        return it;
      });
      const openCredits = ['apply', 'apply', 'name', 'off'][rnd(4)];
      const read = reading(w, chosen, { openCredits });
      const run = w.run(chosen, { openCredits, ...(read.ok && read.coversAll ? { setOffOnly: true } : {}) });
      const where = `seed ${start}, round ${round}, ${openCredits}: ${JSON.stringify([chosen, read.error ?? null, run.error ?? null]).slice(0, 600)}`;
      assert.equal(read.ok, run.ok, where);
      if (!run.ok) {
        refusedBoth.n += 1;
        continue;
      }
      assert.equal(read.transferMinor, run.batch.items.reduce((n, i) => n + i.amountMinor, 0), where);
      assert.equal(read.setOffMinor, run.batch.setOffs.reduce((n, s) => n + s.amountMinor, 0), where);
    }
  }
  assert.ok(refusedBoth.n > 60, `refusals are really in the field: ${refusedBoth.n}`);
});

test('a Skonto beside a credit that names the bill: judged on the whole bill under name and off, and never above the bill with its credits', () => {
  for (const openCredits of ['name', 'off']) {
    const w = nextBook();
    const v = w.vendor('Holzbau Beispiel AG');
    w.terms(v);
    const b = w.bill(v);
    w.credit(v, 30000, '2026-07-09', { correctsBillId: b });
    const items = [{ vendorBillId: b, skontoMinor: 2000 }];
    assert.equal(reading(w, items, { openCredits }).transferMinor, 105938, openCredits);
    assert.deepEqual(w.made(items, { openCredits }).batch.items.map((i) => i.amountMinor), [105938]);
  }
  const x = book();
  const u = x.vendor('Holzbau Beispiel AG');
  const d = x.bill(u, 31240);
  x.credit(u, 31190, '2026-07-08', { correctsBillId: d });
  const over = [{ vendorBillId: d, skontoMinor: 610, skontoReason: 'vom Lieferanten gewährt' }];
  assert.equal(reading(x, over, { openCredits: 'name' }).error, 'over_credit');
  assert.equal(x.run(over, { openCredits: 'name' }).error, 'over_credit');
  x.set('bills.skonto_part_payment', 'pro_rata');
  const e = x.bill(u);
  const part = [{ vendorBillId: e, skontoMinor: 1, amountMinor: 108100, skontoReason: 'vom Lieferanten gewährt' }];
  assert.equal(reading(x, part).error, 'allocation_exceeds_open');
  assert.equal(x.run(part).error, 'allocation_exceeds_open');
});

test('an explicit null in an item is a field left out, for the reading and for the run alike, under every value', () => {
  for (const openCredits of ['apply', 'name', 'off']) {
    for (const [item, transferMinor] of [
      [{ skontoMinor: null }, 108100],
      [{ amountMinor: null }, 108100],
      [{ amountMinor: null, skontoMinor: 1000 }, 107019],
      [{ amountMinor: null, skontoMinor: null, skontoReason: null, executionDate: null }, 108100],
    ]) {
      const w = nextBook();
      const v = w.vendor('Holzbau Beispiel AG');
      w.terms(v);
      const b = w.bill(v);
      const items = [{ vendorBillId: b, ...item }];
      const where = `${openCredits}, ${JSON.stringify(item)}`;
      const read = reading(w, items, { openCredits });
      assert.equal(read.transferMinor, transferMinor, where);
      // Without the nulls the reading is the same, receipt included.
      const plain = Object.fromEntries(Object.entries(items[0]).filter(([, value]) => value !== null));
      assert.deepEqual(reading(w, [plain], { openCredits }), read, where);
      assert.deepEqual(w.made(items, { openCredits }).batch.items.map((i) => i.amountMinor), [transferMinor], where);
      ties(w);
    }
  }
});
