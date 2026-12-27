// @ts-nocheck
/**
 * A25 §11 (D311): `review_checks`, the seven checks behind the page Prüfung, each with the facts it names, over a book
 * invented here. What must hold beside the rules themselves: a read writes nothing, a reversed pair asks nothing, a
 * switched-off check is silent, and another workspace's bookings never count as "booked before" (§H-TENANT).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { world, importLines, must, secondWorkspace } from '../banking/bank-inbox-support.mjs';
import { addVendor, billInput } from '../purchase/support.mjs';
import { recordExpense, voidVendorBill } from '../../dist/core/purchase/index.js';
import { bookBankLine } from '../../dist/core/banking/index.js';
import { createContact } from '../../dist/core/sales/contact.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { postEntry, reverseEntry } from '../../dist/core/ledger/index.js';
import { uploadFile, linkFile, newFileVersion } from '../../dist/core/files/index.js';
import { assetAcquire, assetAddCapitalisation, assetDispose, createAsset, createAssetCategory } from '../../dist/core/assets/index.js';
import { journalFacts } from '../../dist/core/ledger/journalFacts.js';
import { configureVat, receiptStatesOf } from '../../dist/core/vat/index.js';
import { entriesMissingCode, TYPED_SOURCES } from '../../dist/core/vat/missingCode.js';
import { detectAnomalies } from '../../dist/core/agent/index.js';
import { evaluateCheck } from '../../dist/core/checklists/checks.js';
import { POST_ENTRY_SOURCES } from '../../dist/api/registry.js';
import { reviewChecks, flagEntry } from '../../dist/core/review/index.js';

let n = 0;
const key = (s) => `rc-${s}-${(n += 1)}`;
const bill = (t, vendor, date, over = {}) =>
  t.store.db.prepare('SELECT entry_id AS id FROM vendor_bill WHERE id = ?').get(must(recordExpense(t.ctx, billInput(t, vendor, { billDate: date, dueDate: date, idempotencyKey: key('b'), ...over })), 'bill').vendorBillId).id;
const hand = (t, date, amount, over = {}) =>
  must(postEntry(t.ctx, { date, description: 'Von Hand', source: 'manual', lines: [{ account: t.acc('6500'), debit: amount }, { account: t.acc('1000'), credit: amount }], idempotencyKey: key('h'), ...over }), 'hand').entryId;
const month = (t, period = '2026-07', ctx = t.ctx) => must(reviewChecks(ctx, { period }), 'review_checks');
const of = (t, id, period) => month(t, period).entries.find((e) => e.entryId === id);
const every = (t, id, period) => of(t, id, period).reasons.map((r) => r.check);
/** Every reason but `no_code`: the bookings by hand below carry no code, and that rule has its own section at the end. */
const checks = (t, id, period) => every(t, id, period).filter((c) => c !== 'no_code');
const attach = (t, entityKind, entityId) => {
  const up = must(uploadFile(t.ctx, { title: 'Quittung', filename: `${key('f')}.txt`, contentBase64: Buffer.from(key('content')).toString('base64'), mime: 'text/plain', idempotencyKey: key('u') }), 'upload');
  must(linkFile(t.ctx, { fileId: up.fileId ?? up.file.id, entityKind, entityId, idempotencyKey: key('l') }), 'link');
};

test('receipt: an outside voucher without a file is named; a file on the entry or on its bill settles it', () => {
  const t = world();
  const v = addVendor(t.ctx, 'Papeterie Sonnenberg', key('v'));
  const typed = hand(t, '2026-07-02', 4270);
  const billed = bill(t, v, '2026-07-03');
  assert.deepEqual(of(t, typed).receipt, { count: 0, needed: true, fileIds: [] });
  assert.deepEqual(checks(t, typed), ['receipt']);
  assert.deepEqual(checks(t, billed), ['receipt']);
  attach(t, 'journal_entry', typed);
  attach(t, 'vendor_bill', t.store.db.prepare('SELECT id FROM vendor_bill WHERE entry_id = ?').get(billed).id);
  assert.deepEqual([of(t, typed).receipt.count, of(t, typed).receipt.fileIds.length, of(t, billed).receipt.count], [1, 1, 1]);
  assert.deepEqual([checks(t, typed), checks(t, billed)], [[], []]);
});

test('receipt: the review, the MWST page and the Journal look in the same places, a machine\'s invoice on the asset included', () => {
  const t = world();
  const category = must(createAssetCategory(t.ctx, { code: 'PRESSE', name: 'Pressen', depreciationMethod: 'straight_line', usefulLifeMonths: 60, glAssetAccountId: t.acc('1500'), glAccumDeprAccountId: t.acc('1509'), glDeprExpenseAccountId: t.acc('6800'), idempotencyKey: key('c') }), 'category').category;
  const asset = must(createAsset(t.ctx, { categoryId: category.id, name: 'Etikettenpresse', acquisitionDate: '2026-07-06', acquisitionCostRappen: 512345, idempotencyKey: key('a') }), 'asset').asset;
  must(assetAcquire(t.ctx, { assetId: asset.id, date: '2026-07-06', acquisitionCostRappen: 512345, creditAccountId: t.acc('1020'), idempotencyKey: key('q') }), 'acquire');
  const press = t.store.db.prepare('SELECT journal_entry_id AS id FROM asset_transaction WHERE asset_id = ?').get(asset.id).id;
  const journal = () => journalFacts(t.ctx, [t.store.db.prepare('SELECT * FROM journal_entry WHERE id = ?').get(press)], () => false).get(press).facts.receipt.count;
  assert.deepEqual([checks(t, press), journal(), receiptStatesOf(t.ctx, [press]).get(press).needsReceipt], [['receipt'], 0, true]);
  attach(t, 'asset', asset.id);
  assert.deepEqual([checks(t, press), of(t, press).receipt.count, journal(), receiptStatesOf(t.ctx, [press]).get(press).needsReceipt], [[], 1, 1, false]);
  // A file that is linked and pointed at counts once; a pointer alone is a receipt too.
  const v = addVendor(t.ctx, 'Papeterie Sonnenberg', key('v'));
  const billed = bill(t, v, '2026-07-03');
  const row = t.store.db.prepare('SELECT id FROM vendor_bill WHERE entry_id = ?').get(billed);
  attach(t, 'vendor_bill', row.id);
  const file = of(t, billed).receipt.fileIds[0];
  t.store.db.prepare('UPDATE vendor_bill SET receipt_ref = ? WHERE id = ?').run(file, row.id);
  assert.deepEqual(of(t, billed).receipt.fileIds, [file]);
  // Never filed anywhere (`linked_by` empty): the pointer stands for it. Filed once and let go of, it is no longer this bill's.
  t.store.db.prepare('UPDATE stored_file SET entity_kind = NULL, entity_id = NULL WHERE id = ?').run(file);
  assert.deepEqual(of(t, billed).receipt.fileIds, []);
  t.store.db.prepare('UPDATE stored_file SET linked_by = NULL WHERE id = ?').run(file);
  assert.deepEqual(of(t, billed).receipt.fileIds, [file]);
  // §H-TENANT: a file of another company that names this asset and this bill is no receipt here.
  const other = secondWorkspace(t);
  t.store.db.prepare('UPDATE stored_file SET workspace_id = ? WHERE workspace_id = ?').run(other.workspaceId ?? other.ctx.workspaceId, t.ctx.workspaceId);
  assert.deepEqual([of(t, press).receipt.count, of(t, billed).receipt.count], [0, 0]);
});

test('receipt: a machine\'s invoice is the receipt of its purchase, never of a later cost, its sale or its depreciation', () => {
  const t = world();
  const category = must(createAssetCategory(t.ctx, { code: 'STANZE', name: 'Stanzen', depreciationMethod: 'straight_line', usefulLifeMonths: 60, glAssetAccountId: t.acc('1500'), glAccumDeprAccountId: t.acc('1509'), glDeprExpenseAccountId: t.acc('6800'), idempotencyKey: key('c') }), 'category').category;
  const asset = must(createAsset(t.ctx, { categoryId: category.id, name: 'Kartonstanze', acquisitionDate: '2026-07-01', acquisitionCostRappen: 480000, idempotencyKey: key('a') }), 'asset').asset;
  must(assetAcquire(t.ctx, { assetId: asset.id, date: '2026-07-01', acquisitionCostRappen: 480000, creditAccountId: t.acc('1020'), idempotencyKey: key('q') }), 'acquire');
  attach(t, 'asset', asset.id);
  must(assetAddCapitalisation(t.ctx, { assetId: asset.id, date: '2026-07-10', amountRappen: 95000, creditAccountId: t.acc('1020'), idempotencyKey: key('x') }), 'capitalise');
  must(assetDispose(t.ctx, { assetId: asset.id, disposalDate: '2026-07-18', proceedsRappen: 400000, proceedsAccountId: t.acc('1020'), reason: 'sale', idempotencyKey: key('d') }), 'dispose');
  const rows = t.store.db.prepare('SELECT type, journal_entry_id AS id FROM asset_transaction WHERE asset_id = ? AND journal_entry_id IS NOT NULL').all(asset.id);
  const ids = rows.map((r) => r.id);
  const [states, journal] = [receiptStatesOf(t.ctx, ids), journalFacts(t.ctx, t.store.db.prepare(`SELECT id, source, status, reverses_entry_id AS reversesEntryId FROM journal_entry WHERE id IN (${ids.map(() => '?').join()})`).all(...ids), () => false)];
  const counts = (type) => rows.filter((r) => r.type === type).map((r) => [of(t, r.id).receipt.count, states.get(r.id).count, journal.get(r.id).facts.receipt.count]);
  assert.deepEqual(counts('acquisition'), [[1, 1, 1]]);
  assert.deepEqual(counts('additional_capitalisation'), [[0, 0, 0]]);
  for (const { type, id } of rows) if (type !== 'acquisition') assert.equal(of(t, id).receipt.count, 0, type);
  assert.ok(rows.some((r) => r.type === 'disposal'), 'the sale was posted');
  const later = rows.find((r) => r.type === 'additional_capitalisation').id;
  assert.deepEqual(checks(t, later), ['receipt'], 'a later cost has a receipt of its own');
  assert.equal(journal.get(later).facts.sourceLink?.route, `/assets?asset=${asset.id}`, 'the Journal still names the machine');
});

test('receipt: a purchase below the limit, booked as an expense, takes the file of its machine too', () => {
  const t = world();
  const category = must(createAssetCategory(t.ctx, { code: 'KLEIN', name: 'Kleingeräte', depreciationMethod: 'straight_line', usefulLifeMonths: 60, glAssetAccountId: t.acc('1500'), glAccumDeprAccountId: t.acc('1509'), glDeprExpenseAccountId: t.acc('6800'), idempotencyKey: key('c') }), 'category').category;
  must(settingsSet(t.ctx, { key: 'assets.capitalise_min_rappen', value: 100000, idempotencyKey: key('s') }), 'limit');
  const asset = must(createAsset(t.ctx, { categoryId: category.id, name: 'Heftgerät', acquisitionDate: '2026-07-01', acquisitionCostRappen: 30000, idempotencyKey: key('a') }), 'asset').asset;
  must(assetAcquire(t.ctx, { assetId: asset.id, date: '2026-07-01', acquisitionCostRappen: 30000, creditAccountId: t.acc('1020'), idempotencyKey: key('q') }), 'acquire');
  const { type, id } = t.store.db.prepare('SELECT type, journal_entry_id AS id FROM asset_transaction WHERE asset_id = ? AND journal_entry_id IS NOT NULL').get(asset.id);
  assert.equal(type, 'expensed');
  const before = of(t, id).receipt.count;
  attach(t, 'asset', asset.id);
  assert.deepEqual([before, of(t, id).receipt.count], [0, 1]);
});

test('receipt: a pointer finds its file and the newer versions by key, never by reading every file of the company', () => {
  const t = world();
  const billed = bill(t, addVendor(t.ctx, 'Papeterie Sonnenberg', key('v')), '2026-07-03');
  const db = t.store.db;
  const prepare = db.prepare.bind(db);
  const seen = [];
  db.prepare = (sql) => { if (sql.includes('stored_file named')) seen.push(sql); return prepare(sql); };
  try { of(t, billed); } finally { delete db.prepare; }
  assert.ok(seen.length > 0, 'the reader was asked');
  const plan = prepare(`EXPLAIN QUERY PLAN ${seen[0]}`).all({ ws: t.ctx.workspaceId, ids: '[]' }).map((r) => r.detail);
  const step = plan.slice(plan.indexOf('RECURSIVE STEP')).filter((d) => /^(SEARCH|SCAN) (chain|s)\b/.test(d));
  assert.match(step[0], /^SCAN chain/, plan.join('\n'));
  assert.match(step[1], /supersedes_id=\?/, plan.join('\n'));
  assert.deepEqual(plan.filter((d) => /^SCAN (named|f|h|lf)\b/.test(d)), [], plan.join('\n'));
});

test('receipt: a bill that points at an older version of its file has one receipt, the newest', () => {
  const t = world();
  const v = addVendor(t.ctx, 'Papeterie Sonnenberg', key('v'));
  const billed = bill(t, v, '2026-07-03');
  const row = t.store.db.prepare('SELECT id FROM vendor_bill WHERE entry_id = ?').get(billed);
  const first = must(uploadFile(t.ctx, { title: 'Rechnung', filename: 'v1.txt', contentBase64: Buffer.from(key('one')).toString('base64'), mime: 'text/plain', idempotencyKey: key('u') }), 'upload');
  const old = first.fileId ?? first.file.id;
  must(newFileVersion(t.ctx, { fileId: old, contentBase64: Buffer.from(key('two')).toString('base64'), idempotencyKey: key('n') }), 'version');
  const newest = t.store.db.prepare('SELECT id FROM stored_file WHERE supersedes_id = ?').get(old).id;
  t.store.db.prepare('UPDATE vendor_bill SET receipt_ref = ? WHERE id = ?').run(old, row.id);
  assert.deepEqual(of(t, billed).receipt, { count: 1, needed: true, fileIds: [newest] }, 'by the pointer alone');
  must(linkFile(t.ctx, { fileId: newest, entityKind: 'vendor_bill', entityId: row.id, idempotencyKey: key('l') }), 'link');
  assert.deepEqual(of(t, billed).receipt, { count: 1, needed: true, fileIds: [newest] });
  assert.equal(receiptStatesOf(t.ctx, [billed]).get(billed).count, 1);
});

test('receipt: a statement that is the voucher needs none, one rule with the Bank list', () => {
  const t = world();
  t.store.db.prepare('UPDATE account SET statement_is_voucher = 1 WHERE id = ?').run(t.acc('6900'));
  const { lines } = importLines(t, { statementId: 'RC-1', entries: [{ ref: 'fee', cd: 'DBIT', amountMinor: 1850, name: 'Bank Beispiel' }, { ref: 'fuel', cd: 'DBIT', amountMinor: 9255, name: 'Tankstelle Moosmatt' }] });
  const book = (ref, account, amountMinor) => must(bookBankLine(t.ctx, { bankTxnId: lines[ref], target: { kind: 'accounts', legs: [{ accountId: t.acc(account), amountMinor }] }, idempotencyKey: key(ref) }), ref).entryId;
  const fee = book('fee', '6900', 1850);
  const fuel = book('fuel', '6200', 9255);
  assert.deepEqual([of(t, fee).receipt.needed, checks(t, fee)], [false, []]);
  assert.deepEqual(checks(t, fuel), ['receipt']);
  attach(t, 'bank_txn', lines.fuel);
  assert.deepEqual([of(t, fuel).receipt.count, checks(t, fuel)], [1, []]);
});

test('account and tax: three earlier bookings one way make another way stand out, with the usual one and how often', () => {
  const t = world();
  const v = addVendor(t.ctx, 'Netzwerk Alpin AG', key('v'));
  for (const d of ['2026-04-05', '2026-05-05']) bill(t, v, d, { expenseAccountId: t.acc('6570'), amountMinor: 18900 });
  const third = bill(t, v, '2026-06-05', { expenseAccountId: t.acc('6500'), amountMinor: 18900 });
  assert.deepEqual(checks(t, third, '2026-06'), ['receipt'], 'two are not yet a habit');
  must(voidVendorBill(t.ctx, { vendorBillId: t.store.db.prepare('SELECT id FROM vendor_bill WHERE entry_id = ?').get(third).id, date: '2026-06-06', idempotencyKey: key('void') }), 'void');
  bill(t, v, '2026-06-20', { expenseAccountId: t.acc('6570'), amountMinor: 18900 });
  const odd = bill(t, v, '2026-07-05', { expenseAccountId: t.acc('6500'), taxCode: 'none', amountMinor: 18900 });
  const e = of(t, odd);
  assert.deepEqual(e.reasons.map((r) => r.check), ['receipt', 'account', 'tax']);
  assert.deepEqual([e.reasons[1].usualAccount.number, e.reasons[1].times], ['6570', 3], 'the voided bill on 6500 does not count');
  assert.deepEqual([e.reasons[2].usualTaxCode, e.reasons[2].usualRateBp, e.reasons[2].times], ['VST-M', 810, 3]);
  assert.deepEqual(e.supplier, { contactId: v, name: 'Netzwerk Alpin AG' });
  const usual = bill(t, v, '2026-07-20', { expenseAccountId: t.acc('6570'), amountMinor: 20000 });
  assert.deepEqual(checks(t, usual), ['receipt']);
  // The new way was used once, so the next one like it is no longer "never".
  assert.deepEqual(checks(t, bill(t, v, '2026-07-28', { expenseAccountId: t.acc('6500'), taxCode: 'none', amountMinor: 21000 })), ['receipt']);
});

test('tax: a supplier usually booked without VAT is named with no code', () => {
  const t = world();
  const v = addVendor(t.ctx, 'Versicherung Brunnenhof AG', key('v'));
  for (const d of ['2026-04-05', '2026-05-05', '2026-06-05']) bill(t, v, d, { taxCode: 'none' });
  const r = of(t, bill(t, v, '2026-07-05')).reasons.find((x) => x.check === 'tax');
  assert.deepEqual([r.usualTaxCode, r.usualRateBp, r.times], [null, null, 3]);
});

test('duplicate: the later of two within seven days names the earlier; eight days, another amount or a reversed twin do not', () => {
  const t = world();
  const v = addVendor(t.ctx, 'Beschläge Kunz AG', key('v'));
  const first = bill(t, v, '2026-06-29', { amountMinor: 38640 });
  const again = bill(t, v, '2026-07-06', { amountMinor: 38640 });
  const twin = of(t, again).reasons.find((r) => r.check === 'duplicate').twin;
  assert.deepEqual([twin.entryId, twin.date], [first, '2026-06-29'], 'a twin of the month before counts');
  assert.equal(checks(t, first, '2026-06').includes('duplicate'), false, 'only the later one asks');
  assert.equal(checks(t, bill(t, v, '2026-07-14', { amountMinor: 38640 })).includes('duplicate'), false);
  assert.equal(checks(t, bill(t, v, '2026-07-15', { amountMinor: 38645 })).includes('duplicate'), false);
  must(voidVendorBill(t.ctx, { vendorBillId: t.store.db.prepare('SELECT id FROM vendor_bill WHERE entry_id = ?').get(first).id, date: '2026-07-07', idempotencyKey: key('void') }), 'void');
  assert.equal(checks(t, again).includes('duplicate'), false);
});

test('duplicate: a bill and the same purchase booked from the bank are one supplier, by the name of the contact', () => {
  const t = world();
  const v = addVendor(t.ctx, 'Tankstelle Moosmatt', key('v'));
  const billed = bill(t, v, '2026-07-10', { amountMinor: 9255, taxCode: 'none' });
  const { lines } = importLines(t, { statementId: 'RC-2', entries: [{ ref: 'a', cd: 'DBIT', amountMinor: 9255, name: 'TANKSTELLE  Moosmatt', date: '2026-07-12' }] });
  const booked = must(bookBankLine(t.ctx, { bankTxnId: lines.a, target: { kind: 'accounts', legs: [{ accountId: t.acc('6200'), amountMinor: 9255 }] }, idempotencyKey: key('a') }), 'book').entryId;
  const e = of(t, booked);
  assert.equal(e.supplier.contactId, v);
  assert.equal(e.reasons.find((r) => r.check === 'duplicate').twin.entryId, billed);
});

test('round: by hand, a multiple of the amount set; a bill is no round amount; the amount is a setting', () => {
  const t = world();
  const v = addVendor(t.ctx, 'Rund AG', key('v'));
  const two = hand(t, '2026-07-02', 200000);
  const half = hand(t, '2026-07-02', 150000);
  const billed = bill(t, v, '2026-07-02', { amountMinor: 200000, taxCode: 'none' });
  assert.deepEqual(of(t, two).reasons.at(-1), { check: 'round', amountMinor: 200000 });
  assert.deepEqual([checks(t, half), checks(t, billed)], [['receipt'], ['receipt']]);
  must(settingsSet(t.ctx, { key: 'review.round_from_minor', value: 50000, idempotencyKey: key('s') }), 'set');
  assert.deepEqual(checks(t, half), ['receipt', 'round']);
});

test('a check switched off is silent, and the answer says which are on', () => {
  const t = world();
  const id = hand(t, '2026-07-02', 200000);
  must(settingsSet(t.ctx, { key: 'review.check_round', value: false, idempotencyKey: key('s') }), 'set');
  assert.deepEqual(checks(t, id), ['receipt']);
  assert.deepEqual(month(t).checks, { receipt: true, account: true, tax: true, foreign_supplier: true, no_code: true, round: false, duplicate: true });
});

test('a reversed entry and its reversal ask nothing', () => {
  const t = world();
  const id = hand(t, '2026-07-02', 200000);
  const back = must(reverseEntry(t.ctx, { entryId: id, date: '2026-07-03', idempotencyKey: key('r') }), 'reverse').reversalId;
  assert.deepEqual([of(t, id).reasons, of(t, id).reversed, of(t, back).reasons], [[], true, []]);
});

test('the page looks as the workspace set it, for everybody who chose nothing', () => {
  const t = world();
  assert.deepEqual(month(t).view, { layout: 'odd', afterApprove: 'stay', rowActs: 'hover', vatColumn: 'hide', reasonPlace: 'right' });
  for (const [k, value] of [['view', 'one_by_one'], ['after_approve', 'next'], ['row_acts', 'always'], ['vat_column', 'show'], ['reason_place', 'front']]) must(settingsSet(t.ctx, { key: `review.default_${k}`, value, idempotencyKey: key('s') }), 'set');
  assert.deepEqual(month(t).view, { layout: 'one_by_one', afterApprove: 'next', rowActs: 'always', vatColumn: 'show', reasonPlace: 'front' });
});

test('a reversal names the supplier of the bill it takes back', () => {
  const t = world();
  const id = bill(t, addVendor(t.ctx, 'Netzwerk Alpin AG', key('v')), '2026-07-02');
  must(voidVendorBill(t.ctx, { vendorBillId: t.store.db.prepare('SELECT id FROM vendor_bill WHERE entry_id = ?').get(id).id, date: '2026-07-03', idempotencyKey: key('void') }), 'void');
  const back = month(t).entries.find((e) => e.source === 'reversal');
  assert.deepEqual([back.supplier, back.reasons], [of(t, id).supplier, []]);
  assert.equal(back.supplier.name, 'Netzwerk Alpin AG');
});

test('the read: accounts, the rate of its code, note and counts; it writes nothing', () => {
  const t = world();
  const v = addVendor(t.ctx, 'Kaffeehandel Binningen GmbH', key('v'));
  const id = must(postEntry(t.ctx, { date: '2026-07-04', description: 'Rohkaffee', source: 'manual', lines: [
    { account: t.acc('4200'), debit: 100000, taxCode: 'VST-M26', taxBase: 100000, taxAmount: 2600 }, { account: t.acc('1170'), debit: 2600 }, { account: t.acc('2000'), credit: 102600 }], idempotencyKey: key('p') }), 'post').entryId;
  bill(t, v, '2026-07-05');
  must(flagEntry(t.ctx, { entryId: id, reason: 'Ist das privat?', idempotencyKey: key('fl') }), 'flag');
  const before = t.store.db.prepare('SELECT (SELECT COUNT(*) FROM entry_review) AS r, (SELECT COUNT(*) FROM audit_log) AS a, (SELECT COUNT(*) FROM idempotency) AS i').get();
  const m = month(t);
  assert.deepEqual(t.store.db.prepare('SELECT (SELECT COUNT(*) FROM entry_review) AS r, (SELECT COUNT(*) FROM audit_log) AS a, (SELECT COUNT(*) FROM idempotency) AS i').get(), before);
  const e = m.entries.find((x) => x.entryId === id);
  assert.deepEqual([e.debitAccount.number, e.debitAccount.more, e.creditAccount.number, e.totalMinor], ['4200', 1, '2000', 102600]);
  assert.deepEqual(e.taxCodes, [{ code: 'VST-M26', kind: 'input', rateBp: 260 }]);
  assert.deepEqual([e.status, e.note.text, e.supplier], ['flagged', 'Ist das privat?', null]);
  assert.deepEqual([m.total, m.open, m.flagged, m.approved, m.withReason], [2, 1, 1, 0, 1]);
  assert.equal(reviewChecks(t.ctx, { period: '2026-13' }).error, 'invalid_period');
});

test('§H-TENANT: what another workspace booked for a supplier of the same name counts for nothing', () => {
  const t = world();
  const b = secondWorkspace(t);
  const theirs = addVendor(b.ctx, 'Netzwerk Alpin AG', key('v'));
  const bb = { ...t, ...b, acc: b.acc ?? ((num) => t.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(b.workspaceId, num).id) };
  for (const d of ['2026-05-05', '2026-06-05', '2026-07-04']) bill(bb, theirs, d, { expenseAccountId: bb.acc('6570'), taxCode: 'none' });
  const ours = bill(t, addVendor(t.ctx, 'Netzwerk Alpin AG', key('v')), '2026-07-05');
  assert.deepEqual(checks(t, ours), ['receipt']);
  assert.deepEqual(month(t).entries.map((e) => e.entryId), [ours]);
  assert.equal(month(bb, '2026-07', b.ctx).entries.length, 1);
});

/** Test scaffolding: the books' own locks off, to put a row in a state the engine itself would not write. */
const unlock = (t) => { for (const { name } of t.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all()) t.store.db.exec(`DROP TRIGGER "${name}"`); };

/** A line booked from the bank to one account, `name` being all it knows of who was paid. */
const paid = (t, rows) => {
  const { lines } = importLines(t, { statementId: key('st'), from: rows[0].date, to: rows.at(-1).date, entries: rows.map((r, i) => ({ ref: `r${i}`, cd: 'DBIT', amountMinor: 5000, ...r })) });
  return rows.map((r, i) => must(bookBankLine(t.ctx, { bankTxnId: lines[`r${i}`], target: { kind: 'accounts', legs: [{ accountId: t.acc(r.account ?? '6570'), amountMinor: r.amountMinor ?? 5000 }] }, idempotencyKey: key('pb') }), 'book').entryId);
};
const HABIT = ['2026-04-05', '2026-05-05', '2026-06-05'];

test('before means before: later bookings, incoming money and a decision taken back never make a habit', () => {
  const t = world();
  const v = addVendor(t.ctx, 'Netzwerk Alpin AG', key('v'));
  const first = bill(t, v, '2026-03-05', { expenseAccountId: t.acc('6500') });
  for (const d of HABIT) bill(t, v, d, { expenseAccountId: t.acc('6570') });
  assert.equal(checks(t, first, '2026').includes('account'), false, 'what came after is no habit yet');

  const [a, b, c, odd] = paid(t, [...HABIT.map((date) => ({ date, name: 'Kiosk Seeblick', account: '6570' })), { date: '2026-07-05', name: 'Kiosk Seeblick', account: '6500', amountMinor: 7000 }]);
  assert.equal(checks(t, odd).includes('account'), true);
  unlock(t);
  t.store.db.prepare("UPDATE bank_line_decision SET superseded_at = '2026-07-01' WHERE entry_id = ?").run(a);
  assert.equal(checks(t, odd).includes('account'), false, 'a superseded decision');
  t.store.db.prepare('UPDATE bank_line_decision SET superseded_at = NULL WHERE entry_id = ?').run(a);
  t.store.db.prepare("UPDATE bank_txn SET credit_debit = 'CRDT' WHERE id = (SELECT bank_txn_id FROM bank_line_decision WHERE entry_id = ?)").run(b);
  assert.equal(checks(t, odd).includes('account'), false, 'incoming money has no supplier');
  assert.equal(of(t, b, '2026-05').supplier, null);
  assert.equal(of(t, c, '2026-06').supplier.name, 'Kiosk Seeblick');
});

test('one supplier, one currency: a merged contact counts as its survivor, the same figure in EUR is no duplicate', () => {
  const t = world();
  const [kept, gone] = [addVendor(t.ctx, 'Netzwerk Alpin AG', key('v')), addVendor(t.ctx, 'Netzwerk Alpin', key('v'))];
  for (const d of HABIT) bill(t, gone, d, { expenseAccountId: t.acc('6570') });
  const odd = bill(t, kept, '2026-07-05', { expenseAccountId: t.acc('6500'), amountMinor: 18900 });
  assert.equal(checks(t, odd).includes('account'), false);
  t.store.db.prepare('UPDATE contact SET merged_into_id = ? WHERE id = ?').run(kept, gone);
  assert.equal(checks(t, odd).includes('account'), true);

  const again = bill(t, kept, '2026-07-07', { expenseAccountId: t.acc('6500'), amountMinor: 18900 });
  assert.equal(checks(t, again).includes('duplicate'), true);
  unlock(t);
  t.store.db.prepare("UPDATE journal_line SET currency = 'EUR' WHERE entry_id = ?").run(odd);
  assert.equal(checks(t, again).includes('duplicate'), false);
});

test('what TILL books itself needs no receipt, even when a file hangs on it', () => {
  const t = world();
  const id = hand(t, '2026-07-02', 4270);
  unlock(t);
  t.store.db.prepare("UPDATE journal_entry SET source = 'depreciation' WHERE id = ?").run(id);
  attach(t, 'journal_entry', id);
  assert.deepEqual([of(t, id).receipt.needed, of(t, id).receipt.count, checks(t, id)], [false, 1, []]);
});

test('§H-TENANT, row by row: a row that belongs to another workspace is never read, whatever entry it names', () => {
  const t = world();
  const other = secondWorkspace(t).workspaceId;
  // Moves one row to the other workspace, looks, and moves it back: with the fence gone the look would not change.
  const without = (table, where, id, look) => {
    const here = look();
    const swap = t.store.db.prepare(`UPDATE ${table} SET workspace_id = ? WHERE ${where} = ?`);
    swap.run(other, id);
    const away = look();
    swap.run(t.ctx.workspaceId, id);
    assert.deepEqual(look(), here);
    return away;
  };
  const v = addVendor(t.ctx, 'Tankstelle Moosmatt', key('v'));
  const [fromBank] = paid(t, [{ date: '2026-07-05', name: 'Tankstelle Moosmatt' }]);
  const billed = bill(t, v, '2026-07-06');
  const billId = t.store.db.prepare('SELECT id FROM vendor_bill WHERE entry_id = ?').get(billed).id;
  const txn = t.store.db.prepare('SELECT bank_txn_id AS id FROM bank_line_decision WHERE entry_id = ?').get(fromBank).id;
  attach(t, 'bank_txn', txn);
  attach(t, 'vendor_bill', billId);
  attach(t, 'journal_entry', billed);
  must(flagEntry(t.ctx, { entryId: billed, reason: 'Ist das privat?', idempotencyKey: key('fl') }), 'flag');
  unlock(t);

  assert.equal(of(t, fromBank).supplier.contactId, v);
  assert.equal(without('contact', 'id', v, () => of(t, fromBank).supplier.contactId), null, 'contact names');
  addVendor({ ...t.ctx, workspaceId: other }, 'Tankstelle Moosmatt', key('v'));
  assert.equal(of(t, fromBank).supplier.contactId, v, 'a namesake elsewhere makes no doubt here');
  assert.equal(without('vendor_bill', 'id', billId, () => of(t, billed).supplier), null, 'bills');
  assert.equal(without('bank_line_decision', 'entry_id', fromBank, () => of(t, fromBank).supplier), null, 'bank decisions');
  assert.equal(of(t, billed).receipt.count, 2);
  assert.equal(without('stored_file', 'entity_id', billed, () => of(t, billed).receipt.count), 1, 'files on the entry');
  assert.equal(without('stored_file', 'entity_id', billId, () => of(t, billed).receipt.count), 1, 'files on the bill');
  assert.equal(without('stored_file', 'entity_id', txn, () => of(t, fromBank).receipt.count), 0, 'files on the bank line');
  assert.deepEqual(without('entry_review', 'entry_id', billed, () => [of(t, billed).status, of(t, billed).note]), ['open', null], 'review events');
});

test('the token covers the facts of a reason, not only its kind: one more booking before is a change', () => {
  const t = world();
  const v = addVendor(t.ctx, 'Netzwerk Alpin AG', key('v'));
  for (const d of ['2026-04-05', '2026-05-05', '2026-06-05']) bill(t, v, d, { expenseAccountId: t.acc('6570') });
  const odd = bill(t, v, '2026-07-05', { expenseAccountId: t.acc('6500') });
  const before = of(t, odd);
  bill(t, v, '2026-03-05', { expenseAccountId: t.acc('6570') });
  const after = of(t, odd);
  assert.deepEqual(after.reasons.map((r) => r.check), before.reasons.map((r) => r.check));
  assert.deepEqual([before, after].map((e) => e.reasons.find((r) => r.check === 'account').times), [3, 4]);
  assert.notEqual(after.seen, before.seen);
});

// --- A service from abroad without Bezugsteuer --------------------------------------------------------

const abroad = (t, over = {}) => must(createContact(t.ctx, { partyRole: 'vendor', name: `Harbor Cloud ${key('n')}`, address: { country: 'US' }, idempotencyKey: key('c'), ...over }), 'contact').contact.id;
const cloud = (t, vendor, account, taxCode, day = '2026-07-06') => bill(t, vendor, day, { taxCode, expenseAccountId: t.acc(account), amountMinor: 8800 });

test('foreign_supplier: a cloud bill from abroad without Bezugsteuer is named, with the country, also where Vorsteuer was taken', () => {
  const t = world();
  const v = abroad(t);
  const named = (id) => of(t, id).reasons.filter((r) => r.check === 'foreign_supplier');
  assert.deepEqual(named(cloud(t, v, '6570', 'none')), [{ check: 'foreign_supplier', country: 'US' }]);
  assert.equal(named(cloud(t, v, '6600', 'VST-M', '2026-07-07')).length, 1);
  assert.equal(named(cloud(t, abroad(t), '6570', 'BEZUG', '2026-07-08')).length, 0, 'Bezugsteuer is booked');
  assert.equal(named(cloud(t, abroad(t), '6200', 'none', '2026-07-09')).length, 0, 'travel');
  assert.equal(named(cloud(t, abroad(t), '4200', 'none', '2026-07-10')).length, 0, 'goods');
  assert.equal(named(cloud(t, abroad(t, { vatNumber: 'CHE-123.456.788 MWST' }), '6570', 'none', '2026-07-11')).length, 0, 'registered in Switzerland');
  assert.equal(named(cloud(t, abroad(t, { address: { country: 'LI' } }), '6570', 'none', '2026-07-12')).length, 0, 'Liechtenstein is inland');
  assert.equal(named(cloud(t, addVendor(t.ctx, 'Kabelwerk Nordlicht', key('v')), '6570', 'none', '2026-07-13')).length, 0, 'no country, no claim');
  must(settingsSet(t.ctx, { key: 'review.check_foreign_supplier', value: false, idempotencyKey: key('s') }), 'off');
  assert.equal(month(t).entries.some((e) => e.reasons.some((r) => r.check === 'foreign_supplier')), false);
});

test('foreign_supplier: Saldosteuersatz owes it too; a company that is not registered is not asked', () => {
  const saldo = world();
  must(configureVat(saldo.ctx, { method: 'saldo', timing: 'soll', registered: true, saldoRates: [{ rateBp: 620 }], idempotencyKey: key('vat') }), 'saldo');
  assert.ok(checks(saldo, cloud(saldo, abroad(saldo), '6570', 'none')).includes('foreign_supplier'));
  const none = world();
  none.store.db.prepare('UPDATE workspace SET vat_registered = 0 WHERE id = ?').run(none.ctx.workspaceId);
  assert.equal(checks(none, cloud(none, abroad(none), '6570', 'none')).includes('foreign_supplier'), false);
});

// --- A MWST code where one belongs ------------------------------------------------------------------

const pair = (t, date, debit, credit, amount = 12340, over = {}) =>
  must(postEntry(t.ctx, { date, description: 'Von Hand', source: 'manual', lines: [{ account: t.acc(debit), debit: amount }, { account: t.acc(credit), credit: amount }], idempotencyKey: key('p'), ...over }), 'pair').entryId;
const missing = (t, start = '2026-07-01', end = '2026-07-31', ctx = t.ctx) => entriesMissingCode(ctx, start, end);

test('no_code: income and a typed cost without a code are named; wages, bank charges and a bill answered with «none» are not', () => {
  const t = world();
  const v = addVendor(t.ctx, 'Hausverwaltung Birkenhof', key('v'));
  const income = pair(t, '2026-07-02', '1100', '3200');
  const cost = pair(t, '2026-07-03', '6500', '1000');
  const quiet = [
    pair(t, '2026-07-04', '5000', '1020', 480000),
    pair(t, '2026-07-05', '6900', '1020', 1250),
    pair(t, '2026-07-06', '1020', '1000', 20000),
    bill(t, v, '2026-07-07', { taxCode: 'none', expenseAccountId: t.acc('6000'), amountMinor: 210000 }),
  ];
  assert.deepEqual(missing(t), [income, cost]);
  assert.deepEqual([every(t, income), every(t, cost)].map((c) => c.includes('no_code')), [true, true]);
  for (const id of quiet) assert.equal(every(t, id).includes('no_code'), false);
  // The three readers give one answer.
  const read = must(detectAnomalies(t.ctx, { period: '2026-07' }), 'anomalies').anomalies.find((a) => a.kind === 'missing_tax_code');
  assert.deepEqual(read.entryIds, [income, cost]);
  const step = evaluateCheck(t.ctx, 'no_missing_tax_codes', { label: '2026-07', periodStart: '2026-07-01', periodEnd: '2026-07-31' }, {});
  assert.deepEqual([step.passed, step.count], [false, 2]);
  must(settingsSet(t.ctx, { key: 'review.check_no_code', value: false, idempotencyKey: key('s') }), 'off');
  assert.equal(every(t, income).includes('no_code'), false);
  assert.deepEqual(missing(t), [income, cost], 'the closing step does not follow the switch of the page');
});

test('no_code: Saldosteuersatz asks about income alone, a company that is not registered about nothing', () => {
  const saldo = world();
  must(configureVat(saldo.ctx, { method: 'saldo', timing: 'soll', registered: true, saldoRates: [{ rateBp: 620 }], idempotencyKey: key('vat') }), 'saldo');
  const income = pair(saldo, '2026-07-02', '1100', '3200');
  pair(saldo, '2026-07-03', '6500', '1000');
  assert.deepEqual(missing(saldo), [income]);
  const none = world();
  none.store.db.prepare('UPDATE workspace SET vat_registered = 0 WHERE id = ?').run(none.ctx.workspaceId);
  pair(none, '2026-07-02', '1100', '3200');
  assert.deepEqual(missing(none), []);
});

test('no_code: another company counts neither way (§H-TENANT)', () => {
  const t = world();
  const other = secondWorkspace(t);
  const theirs = { ...t, ctx: other.ctx ?? other, acc: (number) => t.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get((other.ctx ?? other).workspaceId, number).id };
  for (const d of [1, 2, 3]) pair(theirs, `2026-07-0${d}`, '6500', '1000');
  const mine = pair(t, '2026-07-05', '6500', '1000');
  assert.deepEqual(missing(t), [mine]);
  assert.equal(missing(theirs).includes(mine), false);
});

test('no_code: the method of the day asks, not the one of today', () => {
  const rate = (method, over = {}) => ({ method, timing: 'soll', registered: true, idempotencyKey: key('vat'), ...over });
  const t = world();
  must(configureVat(t.ctx, rate('saldo', { saldoRates: [{ rateBp: 620 }] })), 'saldo');
  for (const m of ['10', '11', '12']) pair(t, `2026-${m}-05`, '6500', '1020', 108100);
  assert.deepEqual(missing(t, '2026-10-01', '2026-12-31'), []);
  must(configureVat(t.ctx, rate('effektiv', { methodChange: { validFrom: '2027-01-01' } })), 'change');
  const after = ['01', '02', '03'].map((m) => pair(t, `2027-${m}-05`, '6500', '1020', 108100));
  assert.deepEqual(missing(t, '2027-01-01', '2027-03-31'), after);
  // The method of the day counts, not today's: the old quarter stays quiet.
  assert.deepEqual(missing(t, '2026-10-01', '2026-12-31'), []);
});

test('no_code: income asks on every account, costs are quiet on theirs', () => {
  const t = world();
  // Finanzertrag, an account a company adds itself (Kontenrahmen KMU 6950).
  t.store.db.prepare("UPDATE account SET number = '6950', type = 'income' WHERE workspace_id = ? AND number = '6949'").run(t.workspaceId);
  const interest = pair(t, '2026-07-02', '1020', '6950', 50000);
  assert.deepEqual(missing(t), [interest]);
  for (const [i, number] of ['5000', '5200', '5400', '5700', '6800', '6900', '8900'].entries()) {
    const account = t.store.db.prepare('SELECT id, type FROM account WHERE workspace_id = ? AND number = ?').get(t.workspaceId, number);
    if (account === undefined) continue;
    const id = pair(t, `2026-07-1${i}`, number, '1020');
    assert.equal(missing(t).includes(id), false, number);
    t.store.db.prepare("UPDATE account SET type = 'income' WHERE id = ?").run(account.id);
    assert.equal(missing(t).includes(id), true, `${number} as income`);
    t.store.db.prepare('UPDATE account SET type = ? WHERE id = ?').run(account.type, account.id);
  }
  // Income on the debit side (a correction by hand) moves Ziffer 200 as well.
  const less = pair(t, '2026-07-25', '3200', '1100');
  assert.deepEqual(missing(t), [interest, less]);
  // A line with a code beside one without does not answer for it.
  const mixed = pair(t, '2026-07-26', '1100', '3200', 0, { lines: [{ account: t.acc('1100'), debit: 20810 }, { account: t.acc('3200'), credit: 10000, taxCode: 'UST81', taxBase: 10000, taxAmount: 810 }, { account: t.acc('2200'), credit: 810 }, { account: t.acc('3200'), credit: 10000 }] });
  assert.deepEqual(missing(t), [interest, less, mixed]);
  pair(t, '2026-07-27', '1100', '3200', 0, { lines: [{ account: t.acc('1100'), debit: 10810 }, { account: t.acc('3200'), credit: 10000, taxCode: 'UST81', taxBase: 10000, taxAmount: 810 }, { account: t.acc('2200'), credit: 810 }] });
  assert.deepEqual(missing(t), [interest, less, mixed]);
});

test('no_code: a reversal settles it only while it stands, and only from the period it is dated in', () => {
  const t = world();
  const back = (id, date) => must(reverseEntry(t.ctx, { entryId: id, date, idempotencyKey: key('r') }), 'reverse').reversalId;
  const sale = pair(t, '2026-07-05', '1020', '3200', 108100);
  const first = back(sale, '2026-07-06');
  assert.deepEqual(missing(t), []);
  const second = back(first, '2026-07-07');
  assert.deepEqual(missing(t), [sale], 'the reversal was taken back, so the turnover stands');
  back(second, '2026-07-08');
  assert.deepEqual(missing(t), []);
  const june = pair(t, '2026-06-28', '1020', '3200', 108100);
  back(june, '2026-07-06');
  assert.deepEqual(missing(t, '2026-06-01', '2026-06-30'), [june], 'the return of June lacks it');
  // The page shows the books as they stand now; the step alone counts what the return of June lacks.
  assert.deepEqual(every(t, june, '2026-06'), []);
  const back2 = back(t.store.db.prepare('SELECT id FROM journal_entry WHERE reverses_entry_id = ?').get(june).id, '2026-08-02');
  assert.ok(back2);
  assert.deepEqual(every(t, june, '2026-06'), ['no_code'], 'the reversal was taken back');
  assert.deepEqual(missing(t, '2026-04-01', '2026-07-31'), []);
});

test('no_code: every source post_entry takes counts as typed, and the closing mechanics do not', () => {
  assert.deepEqual([...POST_ENTRY_SOURCES, 'camt'].filter((s) => !TYPED_SOURCES.includes(s)), []);
  const t = world();
  const cost = pair(t, '2026-07-05', '6500', '1020');
  const income = pair(t, '2026-07-06', '1100', '3200');
  const asked = (source) => {
    t.store.db.prepare('PRAGMA ignore_check_constraints = 1').run();
    unlock(t);
    t.store.db.prepare('UPDATE journal_entry SET source = ? WHERE id IN (?, ?)').run(source, cost, income);
    return missing(t);
  };
  for (const source of TYPED_SOURCES) assert.deepEqual(asked(source), [cost, income], source);
  assert.deepEqual(asked('bill'), [income]);
  for (const source of ['close', 'accrual', 'provision', 'asset_depreciation', 'fx']) assert.deepEqual(asked(source), [], source);
});

test('no_code: the day of the supply decides which method asks', () => {
  const t = world();
  must(configureVat(t.ctx, { method: 'saldo', timing: 'soll', registered: true, saldoRates: [{ rateBp: 620 }], methodChange: { validFrom: '2027-01-01' }, idempotencyKey: key('vat') }), 'change');
  const cost = pair(t, '2027-01-10', '6500', '1020');
  const january = () => missing(t, '2027-01-01', '2027-01-31');
  assert.deepEqual(january(), []);
  unlock(t);
  t.store.db.prepare("UPDATE journal_line SET supply_date = '2026-12-20' WHERE entry_id = ?").run(cost);
  assert.deepEqual(january(), [cost]);
});
