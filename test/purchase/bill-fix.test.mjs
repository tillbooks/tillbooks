// D340 (bills-fix, A17 US-A17.31): a booked bill is taken back and opens again as a draft, both halves or neither.
import test from 'node:test';
import assert from 'node:assert/strict';

import { setup, addVendor, billInput, billCounts, billRow, payablesBalance, seedRate, legsOf } from './support.mjs';
import { settingsSet } from '../../dist/core/settings/settings.js';
import {
  attachReceipt, correctVendorBill, correctVendorBillVat, createVendorBill, createVendorCredit, postVendorCredit, voidVendorCredit, releaseBillRetention, getVendorBill, listVendorBills, postVendorBill, reclassifyVendorBill, recordExpense, setVendorBillHold,
  updateVendorBillDraft, voidVendorBill, writeOffMigratedVendorBill, createMigratedVendorBill,
} from '../../dist/core/purchase/index.js';
import { setVendorBillParts } from '../../dist/core/purchase/billParts.js';
import { setSkontoTerm } from '../../dist/core/liquidity/terms.js';
import { defineField } from '../../dist/core/customization/index.js';
import { recordPayment } from '../../dist/core/payments/index.js';
import { lockPeriod, postEntry } from '../../dist/core/ledger/index.js';
import { createAccount, createCostCenter } from '../../dist/core/accounts/index.js';
import { linkFile, uploadFile } from '../../dist/core/files/index.js';

const must = (r) => (assert.equal(r.ok, true, JSON.stringify(r)), r);
function world(rule = 'booking_day') {
  const t = setup();
  if (rule !== 'off') must(settingsSet(t.ctx, { key: 'bills.correct_booked', value: rule, idempotencyKey: 'rule' }));
  return { ...t, vendorId: addVendor(t.ctx, 'Seilerei Morgentau GmbH') };
}
const book = (t, extra = {}) => must(recordExpense(t.ctx, billInput(t, t.vendorId, { vendorReference: 'SM-114', ...extra }))).vendorBillId;
const correct = (t, id, extra = {}) => correctVendorBill(t.ctx, { vendorBillId: id, reason: 'Betrag falsch', idempotencyKey: 'fix', ...extra });
const one = (t, id) => getVendorBill(t.ctx, { vendorBillId: id }).vendorBill;
const entryDate = (t, id) => t.store.db.prepare('SELECT date FROM journal_entry WHERE id = ?').get(id).date;

test('off by default: refused, nothing moves, and the bill does not offer it', () => {
  const t = world('off');
  const id = book(t);
  const before = billCounts(t.store, t.workspaceId);
  assert.equal(correct(t, id).error, 'correct_off');
  assert.deepEqual(billCounts(t.store, t.workspaceId), before);
  assert.equal(one(t, id).canCorrect, undefined);
});

test('one step: the storno stands on the booking day, 2000 is back to zero, the draft holds the same content', () => {
  const t = world();
  const id = book(t, { title: 'Seile', note: 'für die Halle', paymentMessage: 'Danke', supplyDate: '2026-06-28' });
  assert.equal(one(t, id).canCorrect, true);
  assert.equal(payablesBalance(t.store, t.workspaceId), 108100);
  const r = must(correct(t, id));
  assert.equal(r.replacesBillId, id);
  assert.equal(r.reversedOn, '2026-07-01');
  assert.equal(entryDate(t, r.reversalEntryId), '2026-07-01');
  assert.equal(payablesBalance(t.store, t.workspaceId), 0);
  assert.equal(payablesBalance(t.store, t.workspaceId, '2026-07-01'), 0);
  const [old, copy] = [billRow(t.store, t.workspaceId, id), billRow(t.store, t.workspaceId, r.vendorBillId)];
  assert.equal(old.status, 'void');
  assert.equal(old.void_reason, 'Betrag falsch');
  assert.equal(copy.status, 'draft');
  assert.equal(copy.entry_id, null);
  const own = ['id', 'status', 'entry_id', 'reversal_entry_id', 'void_reason', 'idempotency_key', 'created_at', 'posted_at', 'replaces_bill_id',
    'base_net_minor', 'base_tax_minor', 'base_gross_minor', 'base_payable_minor'];
  for (const k of Object.keys(old)) if (!own.includes(k)) assert.equal(copy[k], old[k], k);
  assert.equal(one(t, id).replacedByBillId, r.vendorBillId);
  assert.equal(one(t, r.vendorBillId).replacesBillId, id);
  // Changed and booked: only the right amount is left.
  must(updateVendorBillDraft(t.ctx, { vendorBillId: r.vendorBillId, amountMinor: 54050, idempotencyKey: 'u' }));
  must(postVendorBill(t.ctx, { vendorBillId: r.vendorBillId, idempotencyKey: 'p' }));
  assert.equal(payablesBalance(t.store, t.workspaceId), 54050);
  assert.equal(listVendorBills(t.ctx).reconciled, true);
});

test('the same call again answers the same draft and writes nothing; a second correction finds a void bill', () => {
  const t = world();
  const id = book(t);
  const r = must(correct(t, id));
  const after = billCounts(t.store, t.workspaceId);
  assert.deepEqual(correct(t, id), r);
  assert.deepEqual(billCounts(t.store, t.workspaceId), after);
  assert.equal(correct(t, id, { idempotencyKey: 'other' }).error, 'already_void');
  assert.deepEqual(billCounts(t.store, t.workspaceId), after);
});

test('today reverses today, and a locked booking day falls back to today and says so', () => {
  const a = world('today');
  const moved = must(correct(a, book(a)));
  assert.deepEqual([moved.reversedOn, moved.bookedOn, moved.booksOn], ['2026-07-19', '2026-07-01', '2026-07-01']);
  const b = world();
  const id = book(b, { billDate: '2026-05-10', dueDate: '2026-06-10' });
  must(lockPeriod(b.ctx, { period: '2026-05', kind: 'soft', reason: 'Mai fertig', idempotencyKey: 'lock' }));
  const r = must(correct(b, id));
  assert.equal(r.reversedOn, '2026-07-19');
  assert.equal(r.bookingDayLocked, '2026-05-10');
  assert.equal(payablesBalance(b.store, b.workspaceId), 0);
  assert.equal(postVendorBill(b.ctx, { vendorBillId: r.vendorBillId, idempotencyKey: 'p' }).error, 'period_locked');
});

test('several lines, two VAT rates, a bill in euro: every line and the rate follow', () => {
  const t = world();
  seedRate(t.ctx, { currency: 'EUR', rate: '0.94', asOf: '2026-07-01' });
  const id = book(t, {
    currency: 'EUR', fxRate: '0.95', amountMinor: 0,
    lines: [
      { text: 'Seil', amountMinor: 10810, taxCode: 'VST-M', accountId: t.acc('6500') },
      { text: 'Fracht', amountMinor: 5000, taxCode: 'none', accountId: t.acc('4000') },
    ],
  });
  const r = must(correct(t, id));
  const lines = (bill) => t.store.db.prepare('SELECT position, kind, text, amount_minor, tax_code, account_id, net_minor, tax_minor, gross_minor FROM vendor_bill_line WHERE vendor_bill_id = ? ORDER BY position').all(bill);
  assert.deepEqual(lines(r.vendorBillId), lines(id));
  assert.equal(one(t, r.vendorBillId).fxRate, one(t, id).fxRate);
  assert.equal(r.notCarried, undefined);
});

test('a reclassified bill copies the account the books say now; with several lines the answer says it did not', () => {
  const t = world();
  const id = book(t);
  must(reclassifyVendorBill(t.ctx, { vendorBillId: id, expenseAccountId: t.acc('6000'), idempotencyKey: 'rc' }));
  const r = must(correct(t, id));
  assert.equal(one(t, r.vendorBillId).expenseAccountId, t.acc('6000'));
  assert.equal(r.reversedOn, '2026-07-19', 'a corrected bill is taken back today');
  assert.equal(payablesBalance(t.store, t.workspaceId), 0);
  const many = book(t, { vendorReference: 'SM-115', amountMinor: 0, lines: [
    { text: 'a', amountMinor: 10810, taxCode: 'VST-M', accountId: t.acc('6500') }, { text: 'b', amountMinor: 5405, taxCode: 'VST-M', accountId: t.acc('4000') }] });
  must(reclassifyVendorBill(t.ctx, { vendorBillId: many, expenseAccountId: t.acc('6000'), idempotencyKey: 'rc2' }));
  assert.deepEqual(must(correct(t, many, { idempotencyKey: 'fix2' })).notCarried, ['reclassification']);
});

test('the hold and the Skonto of the bill follow', () => {
  const t = world();
  const id = book(t);
  must(setVendorBillHold(t.ctx, { vendorBillId: id, hold: true, reason: 'Ware fehlt', idempotencyKey: 'h' }));
  must(setSkontoTerm(t.ctx, { vendorBillId: id, rateBp: 200, untilDate: '2026-07-30', idempotencyKey: 's' }));
  const r = must(correct(t, id));
  assert.equal(one(t, r.vendorBillId).holdReason, 'Ware fehlt');
  const term = t.store.db.prepare("SELECT rate_bp, until_date FROM skonto_term WHERE scope_kind = 'bill' AND scope_id = ?").get(r.vendorBillId);
  assert.deepEqual(term, { rate_bp: 200, until_date: '2026-07-30' });
});

test('what a storno refuses is refused, and a refused copy leaves the booked bill standing', () => {
  const t = world();
  const draft = must(createVendorBill(t.ctx, billInput(t, t.vendorId, { vendorReference: 'D-1' }))).vendorBillId;
  assert.equal(correct(t, draft).error, 'not_posted');
  assert.equal(correct(t, 'vbill_nobody').error, 'not_found');
  const paid = book(t, { vendorReference: 'SM-116' });
  must(recordPayment(t.ctx, { intent: 'post_payment', direction: 'outgoing', date: '2026-07-10', amountMinor: 1000, currency: 'CHF', bankAccountId: t.acc('1020'), allocations: [{ vendorBillId: paid, amountMinor: 1000 }], idempotencyKey: 'pay' }));
  assert.equal(correct(t, paid).error, 'already_settled');
  assert.equal(one(t, paid).canCorrect, undefined);
  const id = book(t, { vendorReference: 'SM-117' });
  t.store.db.prepare('UPDATE account SET archived = 1 WHERE id = ?').run(t.acc('6500'));
  const before = billCounts(t.store, t.workspaceId);
  const r = correct(t, id, { idempotencyKey: 'arch' });
  assert.equal(r.ok, false);
  assert.equal(r.step, 'copy', JSON.stringify(r));
  assert.equal(one(t, id).status, 'posted');
  assert.deepEqual(billCounts(t.store, t.workspaceId), before);
  assert.equal(correctVendorBill({ ...t.ctx, workspaceId: 'ws_other' }, { vendorBillId: id, idempotencyKey: 'x' }).ok, false);
});

test('the receipt and every other file of the bill are linked to the copy, and stay on the voided bill', () => {
  const t = world();
  const id = book(t);
  const upload = (n) => must(uploadFile(t.ctx, { contentBase64: Buffer.from(`%PDF-1.4 erfunden ${n}`).toString('base64'), filename: `${n}.pdf`, mime: 'application/pdf', idempotencyKey: `f-${n}` })).file.id;
  const [receipt, extra] = [upload('beleg'), upload('lieferschein')];
  must(linkFile(t.ctx, { fileId: extra, entityKind: 'vendor_bill', entityId: id, idempotencyKey: 'l' }));
  must(attachReceipt(t.ctx, { vendorBillId: id, receiptRef: receipt, idempotencyKey: 'a' }));
  const shas = (bill) => t.store.db.prepare("SELECT DISTINCT sha256 FROM stored_file WHERE entity_kind = 'vendor_bill' AND entity_id = ? ORDER BY sha256").all(bill).map((r) => r.sha256);
  const before = shas(id);
  assert.equal(before.length, 2);
  const r = must(correct(t, id));
  assert.deepEqual(shas(r.vendorBillId), before);
  assert.deepEqual(shas(id), before);
});

// --- after the first critic (23.12.2026) ----------------------------------------------------------------------------

const costOf = (t, entryId) => t.store.db.prepare("SELECT a.number, l.cost_center_id AS cc, l.debit_minor AS debit, l.tax_code FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? AND l.tax_code IS NOT NULL").all(entryId);

test('critic B: the cost centre of a one-line bill survives a reclassification and the correction', () => {
  const t = world();
  const cc = must(createCostCenter(t.ctx, { code: 'WERK', name: 'Werk', idempotencyKey: 'cc' })).costCenterId;
  const id = book(t, { amountMinor: 0, lines: [{ text: 'Seil', amountMinor: 10810, taxCode: 'VST-M', accountId: t.acc('6500'), costCenterId: cc }] });
  must(reclassifyVendorBill(t.ctx, { vendorBillId: id, expenseAccountId: t.acc('6000'), idempotencyKey: 'rc' }));
  const r = must(correct(t, id));
  must(postVendorBill(t.ctx, { vendorBillId: r.vendorBillId, idempotencyKey: 'p' }));
  assert.deepEqual(costOf(t, one(t, r.vendorBillId).entryId), [{ number: '6000', cc, debit: 10000, tax_code: 'VST-M' }]);
});

test('a corrected VAT code: the copy owes the same total to the Rappen, with the corrected code, entered net or gross', () => {
  const t = world();
  let n = 0;
  for (const amount of [1004, 1000, 3333, 99999]) for (const lined of [false, true]) {
    n += 1;
    const id = book(t, { vendorReference: `N-${n}`, amountIsGross: false, amountMinor: lined ? 0 : amount, ...(lined ? { lines: [{ amountMinor: amount, taxCode: 'VST-M', accountId: t.acc('6500') }] } : {}) });
    must(correctVendorBillVat(t.ctx, { vendorBillId: id, taxCode: 'VST-I', idempotencyKey: `v${n}` }));
    const r = must(correct(t, id, { idempotencyKey: `f${n}` }));
    const [old, copy] = [one(t, id), one(t, r.vendorBillId)];
    assert.deepEqual([copy.payableMinor, copy.taxCode, copy.netMinor, copy.taxAmountMinor], [old.payableMinor, 'VST-I', old.netMinor, old.taxAmountMinor], `${amount} ${lined}`);
  }
});

test('a Garantierückbehalt follows by its amount or its rate; a released one is refused on both bills and not offered', () => {
  const t = world();
  must(createAccount(t.ctx, { number: '2009', name: 'Garantierückbehalte Kreditoren', type: 'liability', idempotencyKey: 'acc-ret' }));
  must(settingsSet(t.ctx, { key: 'bills.retention_account', value: '2009', idempotencyKey: 'ret' }));
  for (const [k, extra] of [['a', { retentionMinor: 10000 }], ['b', { retentionRateBp: 1000 }]]) {
    const r = must(correct(t, book(t, { vendorReference: k, ...extra }), { idempotencyKey: k }));
    assert.equal(one(t, r.vendorBillId).retentionMinor, k === 'a' ? 10000 : 10810);
  }
  const id = book(t, { vendorReference: 'c', retentionMinor: 10000 });
  const release = must(releaseBillRetention(t.ctx, { vendorBillId: id, dueDate: '2027-07-31', idempotencyKey: 'rel' })).releaseBillId;
  const before = billCounts(t.store, t.workspaceId);
  assert.equal(correct(t, release, { idempotencyKey: 'r1' }).reason, 'retention_release');
  assert.equal(correct(t, id, { idempotencyKey: 'r2' }).ok, false);
  assert.deepEqual([one(t, release).canCorrect, one(t, id).canCorrect], [undefined, undefined]);
  assert.deepEqual(billCounts(t.store, t.workspaceId), before);
});

test('a credit note for the bill stays with it and is named; what replaces a bill is frozen once booked', () => {
  const t = world();
  const id = book(t);
  must(createVendorCredit(t.ctx, { vendorId: t.vendorId, creditDate: '2026-07-05', correctsBillId: id, amountMinor: 5405, taxCode: 'VST-M', expenseAccountId: t.acc('6500'), idempotencyKey: 'vc' }));
  const r = must(correct(t, id));
  assert.deepEqual(r.notCarried, ['vendor_credit']);
  // The draft names the voided bill: booked, it would give back a Vorsteuer that is back already. It is discarded instead.
  const draft = t.store.db.prepare('SELECT id FROM vendor_credit WHERE workspace_id = ?').get(t.workspaceId).id;
  const before = billCounts(t.store, t.workspaceId);
  const late = postVendorCredit(t.ctx, { vendorCreditId: draft, idempotencyKey: 'late' });
  assert.deepEqual([late.error, late.field, late.status], ['invalid_input', 'correctsBillId', 'void']);
  assert.deepEqual(billCounts(t.store, t.workspaceId), before);
  must(voidVendorCredit(t.ctx, { vendorCreditId: draft, idempotencyKey: 'discard' }));
  must(postVendorBill(t.ctx, { vendorBillId: r.vendorBillId, idempotencyKey: 'p' }));
  assert.throws(() => t.store.db.prepare('UPDATE vendor_bill SET replaces_bill_id = NULL WHERE id = ?').run(r.vendorBillId), /vendor_bill_immutable/);
  assert.throws(() => t.store.db.prepare('UPDATE vendor_bill SET tax_stated_minor = 1 WHERE id = ?').run(r.vendorBillId), /vendor_bill_immutable/);
});

test('a booked credit note stops the one step: the copy would not know it and give the Vorsteuer back twice', () => {
  const t = world();
  const id = book(t);
  const credit = must(createVendorCredit(t.ctx, { vendorId: t.vendorId, creditDate: '2026-07-05', correctsBillId: id, amountMinor: 10810, taxCode: 'VST-M', expenseAccountId: t.acc('6500'), idempotencyKey: 'vc' }));
  assert.equal(one(t, id).canCorrect, true);
  must(postVendorCredit(t.ctx, { vendorCreditId: credit.vendorCreditId, idempotencyKey: 'vp' }));
  const before = billCounts(t.store, t.workspaceId);
  const refused = correct(t, id);
  assert.deepEqual([refused.error, refused.reason, one(t, id).canCorrect], ['unsupported', 'credit_note', undefined]);
  assert.deepEqual(billCounts(t.store, t.workspaceId), before);
  must(voidVendorCredit(t.ctx, { vendorCreditId: credit.vendorCreditId, idempotencyKey: 'vv' }));
  assert.equal(one(t, id).canCorrect, true);
  assert.equal(must(correct(t, id)).notCarried, undefined);
});

test('a bill already void says so, with a booked credit note too', () => {
  const t = world();
  const id = book(t);
  const credit = must(createVendorCredit(t.ctx, { vendorId: t.vendorId, creditDate: '2026-07-05', correctsBillId: id, amountMinor: 5405, taxCode: 'VST-M', expenseAccountId: t.acc('6500'), idempotencyKey: 'vc' }));
  must(postVendorCredit(t.ctx, { vendorCreditId: credit.vendorCreditId, idempotencyKey: 'vp' }));
  must(voidVendorBill(t.ctx, { vendorBillId: id, date: '2026-07-10', idempotencyKey: 'v' }));
  assert.equal(correct(t, id).error, 'already_void');
});

test('nobody can spend the inner keys first: another bill typed under the derived key is never taken for the copy (K1)', () => {
  const t = world();
  const id = book(t);
  const other = book(t, { vendorReference: 'SM-115', idempotencyKey: 'other' });
  // The derived keys as they once were: the same content under one of them would have been taken for the copy.
  const planted = must(createVendorBill(t.ctx, { ...billInput(t, t.vendorId, { vendorReference: 'SM-114' }), confirmDuplicate: true, idempotencyKey: `correct_vendor_bill:${id}:fix` }));
  must(voidVendorBill(t.ctx, { vendorBillId: other, date: '2026-07-01', idempotencyKey: 'correct_vendor_bill:fix:2026-07-01' }));
  const r = must(correct(t, id));
  assert.notEqual(r.vendorBillId, planted.vendorBillId);
  assert.deepEqual(must(correct(t, id)), r, 'a retry answers the same copy');
  assert.deepEqual([one(t, id).status, one(t, r.vendorBillId).grossMinor, one(t, planted.vendorBillId).replacesBillId ?? null], ['void', 108100, null]);
});

test('mutations of the critic: a line\'s frozen figures, an asset, an own field and a landed cost of the bill', () => {
  const t = world();
  const id = book(t, { amountMinor: undefined, expenseAccountId: undefined, taxCode: undefined, lines: [{ amountMinor: 108100, taxCode: 'VST-M', accountId: t.acc('6500') }] });
  assert.throws(() => t.store.db.prepare('UPDATE vendor_bill_line SET tax_stated_minor = 1 WHERE vendor_bill_id = ?').run(id), /immutable/);
  const db = t.store.db;
  db.pragma('foreign_keys = OFF');
  const insert = (table, row) => db.prepare(`INSERT INTO ${table} (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`).run(...Object.values(row));
  const full = (table, given) => {
    const row = {};
    for (const c of db.pragma(`table_info(${table})`)) if (c.name in given) row[c.name] = given[c.name]; else if (c.notnull === 1 && c.dflt_value === null) row[c.name] = c.type === 'INTEGER' ? 1 : 'x';
    insert(table, row);
  };
  full('custom_field_value', { workspace_id: t.workspaceId, field_def_id: 'cf_1', entity_kind: 'vendor_bill', entity_id: id, value: '"Lager 2"' });
  full('landed_cost_voucher', { workspace_id: t.workspaceId, source_bill_ids: JSON.stringify([id]) });
  db.exec('PRAGMA ignore_check_constraints = ON');
  full('asset_transaction', { workspace_id: t.workspaceId, source_document_type: 'vendor_bill', source_document_id: id });
  db.exec('PRAGMA ignore_check_constraints = OFF');
  const r = must(correct(t, id));
  assert.deepEqual(r.notCarried, ['asset', 'landed_cost']);
  assert.equal(db.prepare("SELECT value FROM custom_field_value WHERE entity_kind = 'vendor_bill' AND entity_id = ?").get(r.vendorBillId).value, '"Lager 2"');
});

test('own fields with a start value: the copy says what the bill said, also where the person had emptied one', () => {
  for (const missing of ['mark', 'stop']) {
    const t = world();
    const def = (key, more) => (must(defineField(t.ctx, { entityKind: 'vendor_bill', key, labelI18n: { 'de-CH': key }, type: 'text', ...more, idempotencyKey: key })), t.store.db.prepare('SELECT id FROM custom_field_def WHERE key = ?').get(key).id);
    const store = def('lager', { defaultValue: 'Lager 1' });
    def('halle', { defaultValue: 'Halle 1' });
    const id = book(t);
    const values = (billId) => t.store.db.prepare("SELECT field_def_id AS f, value AS v FROM custom_field_value WHERE entity_kind = 'vendor_bill' AND entity_id = ? ORDER BY f").all(billId);
    assert.equal(values(id).length, 2);
    t.store.db.prepare("UPDATE custom_field_value SET value = '\"Lager 2\"' WHERE entity_id = ? AND field_def_id = ?").run(id, store);
    t.store.db.prepare('DELETE FROM custom_field_value WHERE entity_id = ? AND field_def_id <> ?').run(id, store);
    def('zweck', { required: true });
    must(settingsSet(t.ctx, { key: 'customization.required_missing', value: missing, idempotencyKey: 'miss' }));
    const copy = must(correct(t, id)).vendorBillId;
    assert.deepEqual(values(copy), [{ f: store, v: '"Lager 2"' }]);
  }
});

test('own fields with a start value: the copy says what the booked bill said, kept, changed or emptied', () => {
  const t = world();
  const field = (key, more = {}) => must(defineField(t.ctx, { entityKind: 'vendor_bill', key, labelI18n: { 'de-CH': key, en: key }, type: 'text', defaultValue: 'Halle', ...more }));
  field('kept');
  field('changed');
  field('emptied', { required: true });
  const id = book(t, { customFields: { changed: 'Büro', emptied: null } });
  const r = must(correct(t, id));
  const held = (bill) => Object.fromEntries(t.store.db.prepare("SELECT d.key, v.value FROM custom_field_value v JOIN custom_field_def d ON d.id = v.field_def_id WHERE v.entity_kind = 'vendor_bill' AND v.entity_id = ? ORDER BY d.key").raw().all(bill).map(([k, v]) => [k, JSON.parse(v)]));
  assert.deepEqual([held(id), held(r.vendorBillId)], [{ changed: 'Büro', kept: 'Halle' }, { changed: 'Büro', kept: 'Halle' }]);
  assert.deepEqual(r.ownFieldsMissing.map((f) => f.key), ['emptied'], 'the copy still lacks a compulsory one, and the answer says so');
});

test('a bill due in parts: the copy is due in one sum, and the answer names the parts', () => {
  const t = world();
  must(settingsSet(t.ctx, { key: 'bills.parts', value: 'on', idempotencyKey: 'parts' }));
  const id = book(t);
  must(setVendorBillParts(t.ctx, { vendorBillId: id, parts: [{ dueDate: '2026-08-01', amountMinor: 8100 }, { dueDate: '2026-09-01', amountMinor: 100000 }], idempotencyKey: 'split' }));
  assert.deepEqual(must(correct(t, id)).notCarried, ['parts']);
});

test('a Skonto in two steps follows with both', () => {
  const t = world();
  const id = book(t);
  must(setSkontoTerm(t.ctx, { vendorBillId: id, rateBp: 300, untilDate: '2026-07-11', secondRateBp: 200, secondUntilDate: '2026-07-30', idempotencyKey: 's2' }));
  const r = must(correct(t, id));
  const term = t.store.db.prepare("SELECT rate_bp, until_date, rate2_bp, until2_date FROM skonto_term WHERE scope_kind = 'bill' AND scope_id = ?").get(r.vendorBillId);
  assert.deepEqual(term, { rate_bp: 300, until_date: '2026-07-11', rate2_bp: 200, until2_date: '2026-07-30' });
});

test('a discarded draft comes back as a new draft, once, and nothing is ever booked by it', () => {
  const t = world();
  const id = must(createVendorBill(t.ctx, billInput(t, t.vendorId, { vendorReference: 'SM-115' }))).vendorBillId;
  must(voidVendorBill(t.ctx, { vendorBillId: id, idempotencyKey: 'void' }));
  const entries = () => t.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(t.workspaceId).n;
  const before = entries();
  const r = must(correct(t, id, { reason: undefined }));
  assert.equal(r.reversalEntryId, null);
  assert.equal(r.reversedOn, null);
  assert.equal(entries(), before);
  const [old, copy] = [billRow(t.store, t.workspaceId, id), billRow(t.store, t.workspaceId, r.vendorBillId)];
  assert.equal(old.status, 'void');
  assert.equal(copy.status, 'draft');
  assert.equal(copy.vendor_reference, 'SM-115');
  assert.equal(copy.gross_minor, old.gross_minor);
  // The same press again answers the same draft, another one finds the copy: never two of the same bill.
  assert.deepEqual(correct(t, id, { reason: undefined }), r);
  const again = correct(t, id, { idempotencyKey: 'other' });
  assert.equal(again.error, 'already_void');
  assert.equal(again.replacedByBillId, r.vendorBillId);
  must(postVendorBill(t.ctx, { vendorBillId: r.vendorBillId, idempotencyKey: 'p' }));
  assert.equal(listVendorBills(t.ctx).reconciled, true);
});

test('with the setting off a discarded draft stays discarded', () => {
  const t = world('off');
  const id = must(createVendorBill(t.ctx, billInput(t, t.vendorId))).vendorBillId;
  must(voidVendorBill(t.ctx, { vendorBillId: id, idempotencyKey: 'void' }));
  assert.equal(correct(t, id).error, 'correct_off');
});

test('a carried-forward bill that was written off is a settled debt, not a discarded draft: it never comes back', () => {
  const t = world();
  // The opening entry holds the debt; the carried-forward bill itself books nothing.
  must(postEntry(t.ctx, { date: '2026-01-01', source: 'manual', description: 'Eröffnung', lines: [{ account: t.acc('2970'), debit: 108100 }, { account: t.acc('2000'), credit: 108100 }], idempotencyKey: 'o' }));
  const id = createMigratedVendorBill(t.ctx, {
    vendorId: t.vendorId, vendorReference: 'ALT-7', billDate: '2026-01-01', currency: 'CHF', netMinor: 108100, taxAmountMinor: 0, grossMinor: 108100, payableMinor: 108100,
    taxCode: 'none', expenseAccountId: t.acc('6500'), baseNetMinor: 108100, baseTaxMinor: 0, baseGrossMinor: 108100, basePayableMinor: 108100,
  }).vendorBillId;
  must(writeOffMigratedVendorBill(t.ctx, { vendorBillId: id, offsetAccountId: t.acc('6500'), reason: 'Verjährt', date: '2026-07-10', idempotencyKey: 'w' }));
  const before = billCounts(t.store, t.workspaceId);
  const r = correct(t, id);
  assert.equal(r.error, 'already_void', JSON.stringify(r));
  assert.equal(r.replacedByBillId, undefined);
  assert.deepEqual(billCounts(t.store, t.workspaceId), before);
  assert.equal(one(t, id).replacedByBillId, undefined);
});

test('taken back untouched, the copy books again on the same day under its own fingerprint; a changed or booked one does not', () => {
  const t = world();
  const id = book(t);
  const day = entryDate(t, one(t, id).entryId);
  const r = must(correct(t, id));
  assert.equal(r.reversedOn, day);
  assert.deepEqual([r.bookedOn, r.booksOn], [day, day], 'the answer says that booking it again changes no period');
  const seen = r.vendorBill.approvalFingerprint;
  assert.equal(typeof seen, 'string');
  must(postVendorBill(t.ctx, { vendorBillId: r.vendorBillId, expectedFingerprint: seen, idempotencyKey: 'again' }));
  assert.equal(entryDate(t, one(t, r.vendorBillId).entryId), day);
  assert.equal(payablesBalance(t.store, t.workspaceId), 108100);
  assert.equal(listVendorBills(t.ctx).reconciled, true);
  assert.equal(postVendorBill(t.ctx, { vendorBillId: r.vendorBillId, expectedFingerprint: seen, idempotencyKey: 'twice' }).error, 'already_posted');
  const next = must(correct(t, r.vendorBillId, { idempotencyKey: 'fix2' }));
  must(updateVendorBillDraft(t.ctx, { vendorBillId: next.vendorBillId, amountMinor: 54050, idempotencyKey: 'u' }));
  assert.equal(postVendorBill(t.ctx, { vendorBillId: next.vendorBillId, expectedFingerprint: next.vendorBill.approvalFingerprint, idempotencyKey: 'p' }).error, 'approval_version_mismatch');
  assert.equal(payablesBalance(t.store, t.workspaceId), 0);
});
