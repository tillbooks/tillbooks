/**
 * An edit of an expense line changes what it names. What it leaves out stays, what it sends as null is taken away.
 * The Studio's form does not show every field of a line, and leaving one out used to erase it: a line paid with the
 * company card became one the person is paid back for, EUR 50.00 became CHF 50.00. Synthetic data only.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createClaim, upsertLine, splitLine, duplicateClaim, upsertCategory } from '../../dist/core/hr/index.js';
import { uploadFile } from '../../dist/core/files/index.js';
import { setup, addEmployee } from './support.mjs';

const setSetting = (t, key, value) =>
  t.store.db
    .prepare('INSERT OR REPLACE INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)')
    .run(t.workspaceId, key, JSON.stringify(value), '2026-06-01T00:00:00Z', 'test');

function book() {
  const t = setup();
  setSetting(t, 'spesen.card_paid_by', 'on');
  const { employeeId } = addEmployee(t.ctx, {}, 'e');
  const { claimId } = createClaim(t.ctx, { employeeId, title: 'Juni', idempotencyKey: 'c' });
  const read = (id) => t.store.db.prepare('SELECT * FROM expense_line WHERE id = ?').get(id);
  let n = 0;
  const write = (line) => {
    const r = upsertLine(t.ctx, { claimId, line, idempotencyKey: `l${(n += 1)}` });
    assert.equal(r.ok, true, JSON.stringify(r));
    return r.lineId;
  };
  return { t, claimId, read, write };
}
const pick = (row, ...keys) => Object.fromEntries(keys.map((k) => [k, row[k]]));

test('a line paid with the company card stays one, with its guests, place, purpose and billing', () => {
  const { read, write } = book();
  const stored = { billable: true, paidBy: 'company', guests: 'Frau Muster', venue: 'Krone', purpose: 'Abschluss', merchantVatNo: 'CHE-123.456.788' };
  const lineId = write({ expenseDate: '2026-06-15', category: 'meals', amountMinor: 5000, taxCode: null, ownNote: 'Quittung verloren', ...stored });
  write({ lineId, expenseDate: '2026-06-15', category: 'meals', amountMinor: 5000, taxCode: null, merchant: 'Krone' });
  const row = read(lineId);
  assert.deepEqual(pick(row, 'paid_by', 'billable', 'guests', 'venue', 'purpose', 'merchant_vat_no', 'own_note', 'merchant'), {
    paid_by: 'company', billable: 1, guests: 'Frau Muster', venue: 'Krone', purpose: 'Abschluss', merchant_vat_no: 'CHE-123.456.788', own_note: 'Quittung verloren', merchant: 'Krone',
  });
  write({ lineId, expenseDate: '2026-06-15', category: 'meals', amountMinor: 5000, guests: null, venue: null, purpose: null, merchant: null, merchantVatNo: null, ownNote: null, billable: false, paidBy: 'employee' });
  assert.deepEqual(pick(read(lineId), 'paid_by', 'billable', 'guests', 'venue', 'purpose', 'merchant_vat_no', 'own_note', 'merchant'), {
    paid_by: 'employee', billable: 0, guests: null, venue: null, purpose: null, merchant_vat_no: null, own_note: null, merchant: null,
  });
});

test('a line in euros stays in euros, at its rate', () => {
  const { read, write } = book();
  const lineId = write({ expenseDate: '2026-06-15', category: 'meals', amountMinor: 5000, currency: 'EUR', fxRate: '0.95', taxCode: null });
  write({ lineId, expenseDate: '2026-06-15', category: 'meals', amountMinor: 5000, taxCode: null, merchant: 'Krone' });
  assert.deepEqual(pick(read(lineId), 'currency', 'amount_minor', 'amount_base_minor', 'fx_rate'), { currency: 'EUR', amount_minor: 5000, amount_base_minor: 4750, fx_rate: '0.95' });
  write({ lineId, expenseDate: '2026-06-15', category: 'meals', amountMinor: 10000, taxCode: null });
  assert.equal(read(lineId).amount_base_minor, 9500, 'another amount at the same rate');
  // The CHF figure of a card statement was typed: it is the paid one, to the Rappen.
  const typed = write({ expenseDate: '2026-06-15', category: 'meals', amountMinor: 3333, currency: 'EUR', fxRate: '0.95', amountBaseMinor: 3201, taxCode: null });
  write({ lineId: typed, expenseDate: '2026-06-15', category: 'meals', amountMinor: 3333, taxCode: null, merchant: 'Krone' });
  assert.equal(read(typed).amount_base_minor, 3201);
});

test('the account, the VAT code and the unit price of a line stay; another category brings its own', () => {
  const { t, read, write } = book();
  const account = t.store.db.prepare("SELECT id FROM account WHERE workspace_id = ? AND number = '6500'").get(t.workspaceId).id;
  const lineId = write({ expenseDate: '2026-06-15', category: 'meals', amountMinor: 5000, expenseAccountId: account, taxCode: null, ownNote: 'Quittung verloren' });
  write({ lineId, expenseDate: '2026-06-15', category: 'meals', amountMinor: 5000, merchant: 'Krone' });
  assert.deepEqual(pick(read(lineId), 'expense_account_id', 'tax_code'), { expense_account_id: account, tax_code: null });
  write({ lineId, expenseDate: '2026-06-15', category: 'travel', amountMinor: 5000, taxCode: null });
  assert.equal(t.store.db.prepare('SELECT number FROM account WHERE id = ?').get(read(lineId).expense_account_id).number, '6200');

  const km = write({ expenseDate: '2026-06-15', category: 'car_km', quantity: 100 });
  const price = read(km).unit_price_minor;
  assert.equal(upsertCategory(t.ctx, { category: { id: 'car_km', unitPriceMinor: price + 5 }, idempotencyKey: 'p' }).ok, true);
  write({ lineId: km, expenseDate: '2026-06-15', category: 'car_km', quantity: 100, description: 'Kundin in Musterwil' });
  assert.deepEqual(pick(read(km), 'unit_price_minor', 'amount_minor'), { unit_price_minor: price, amount_minor: price * 100 }, 'the line keeps the price it was written with');
});

test('a line cut in two, or copied into a new claim, is still paid with the company card', () => {
  const { t, claimId, read, write } = book();
  const lineId = write({ expenseDate: '2026-06-15', category: 'meals', amountMinor: 5000, taxCode: null, paidBy: 'company', billable: true, guests: 'Frau Muster' });
  const cut = splitLine(t.ctx, { claimId, lineId, splitAmountMinor: 2000, idempotencyKey: 'cut' });
  assert.equal(cut.ok, true, JSON.stringify(cut));
  for (const id of cut.lineIds) assert.deepEqual(pick(read(id), 'paid_by', 'billable', 'guests'), { paid_by: 'company', billable: 1, guests: 'Frau Muster' });
  const copy = duplicateClaim(t.ctx, { claimId, idempotencyKey: 'copy' });
  assert.equal(copy.ok, true, JSON.stringify(copy));
  const copied = t.store.db.prepare('SELECT paid_by FROM expense_line WHERE claim_id = ?').all(copy.claimId);
  assert.deepEqual(copied.map((r) => r.paid_by), ['company', 'company']);
});

/** Two days of an invented euro rate, and a receipt of its own per line. */
function abroad() {
  const w = book();
  for (const [day, rate] of [['2026-06-15', '0.95'], ['2026-06-14', '0.9']]) {
    w.t.store.db
      .prepare("INSERT INTO exchange_rate (id, workspace_id, base_currency, quote_currency, rate, rate_scaled, as_of, source, created_at) VALUES (?, ?, 'EUR', 'CHF', ?, ?, ?, 'manual', 'x')")
      .run(`r${day}`, w.t.workspaceId, rate, Math.round(Number(rate) * 1e12), day);
  }
  let n = 0;
  const receipt = () => {
    const r = uploadFile(w.t.ctx, { title: 'Quittung', filename: `q${(n += 1)}.txt`, contentBase64: Buffer.from(`q${n}`).toString('base64'), mime: 'text/plain', idempotencyKey: `u${n}` });
    assert.equal(r.ok, true, JSON.stringify(r));
    return r.file?.id ?? r.fileId;
  };
  return { ...w, receipt };
}
const MEAL = { expenseDate: '2026-06-15', category: 'meals', amountMinor: 10810 };

test('another currency asks for the VAT code anew: a receipt from abroad carries no Vorsteuer, one in francs takes the category code', () => {
  const { read, write, receipt } = abroad();
  const lineId = write({ ...MEAL, receiptDocumentId: receipt() });
  assert.deepEqual(pick(read(lineId), 'tax_code', 'tax_amount_minor'), { tax_code: 'VST-I', tax_amount_minor: 810 });
  write({ lineId, ...MEAL, currency: 'EUR' });
  assert.deepEqual(pick(read(lineId), 'currency', 'amount_base_minor', 'tax_code', 'tax_amount_minor'), { currency: 'EUR', amount_base_minor: 10270, tax_code: null, tax_amount_minor: null });
  write({ lineId, ...MEAL, currency: 'CHF' });
  assert.deepEqual(pick(read(lineId), 'currency', 'amount_base_minor', 'fx_rate', 'tax_code', 'tax_amount_minor'), { currency: 'CHF', amount_base_minor: 10810, fx_rate: null, tax_code: 'VST-I', tax_amount_minor: 810 });
  write({ lineId, ...MEAL, currency: 'EUR' });
  write({ lineId, ...MEAL, currency: null });
  assert.deepEqual(pick(read(lineId), 'currency', 'tax_code'), { currency: 'CHF', tax_code: 'VST-I' }, 'null is the currency of the book');
  // The same currency named again is no change: a chosen «no code» stays.
  write({ lineId, ...MEAL, taxCode: null });
  write({ lineId, ...MEAL, currency: 'CHF' });
  assert.equal(read(lineId).tax_code, null);
});

test('another day moves a rate that was the rate of the day, never a typed rate or the figure of the card statement', () => {
  const { read, write } = abroad();
  const money = (id) => pick(read(id), 'amount_base_minor', 'fx_rate');
  const euro = { ...MEAL, amountMinor: 5000, currency: 'EUR', taxCode: null };
  const other = { ...MEAL, amountMinor: 5000, expenseDate: '2026-06-14' };
  const daily = write(euro);
  write({ lineId: daily, ...other });
  assert.deepEqual(money(daily), { amount_base_minor: 4500, fx_rate: read(daily).fx_rate });
  assert.equal(Number(read(daily).fx_rate), 0.9);
  const typedRate = write({ ...euro, fxRate: '1.05' });
  write({ lineId: typedRate, ...other });
  assert.deepEqual(money(typedRate), { amount_base_minor: 5250, fx_rate: '1.05' });
  // 48.01 for EUR 50.00, and 33.40 for EUR 33.33, whose six-place rate alone would not lead back for a large amount.
  const statement = write({ ...euro, amountBaseMinor: 4801 });
  write({ lineId: statement, ...other });
  assert.equal(read(statement).amount_base_minor, 4801);
  const large = write({ ...euro, amountMinor: 900000001, amountBaseMinor: 855000123 });
  write({ lineId: large, ...other, amountMinor: 900000001 });
  assert.equal(read(large).amount_base_minor, 855000123, 'the figure itself, not one from its rate');
});

test('everything a line holds stays when only its text is corrected', () => {
  const { t, read, write, receipt } = abroad();
  t.store.db.prepare("INSERT INTO cost_center (id, workspace_id, code, name) VALUES ('cc_1', ?, 'K1', 'Werkstatt')").run(t.workspaceId);
  t.store.db.prepare("INSERT INTO project (id, workspace_id, code, name, contact_id, status, currency, created_at, updated_at) SELECT 'p_1', workspace_id, 'P-1', 'Umbau', id, 'open', 'CHF', 'x', 'x' FROM contact LIMIT 1").run();
  setSetting(t, 'spesen.eigenbeleg_max_minor', 20000);
  const file = receipt();
  const lineId = write({ ...MEAL, costCenterId: 'cc_1', projectId: 'p_1', receiptDocumentId: file, description: 'Mittagessen', merchant: 'Krone', ownNote: 'zu zweit' });
  t.store.db.prepare("UPDATE cost_center SET archived = 1 WHERE id = 'cc_1'").run();
  write({ lineId, expenseDate: MEAL.expenseDate, category: 'meals', guests: 'Frau Muster' });
  assert.deepEqual(pick(read(lineId), 'amount_minor', 'cost_center_id', 'project_id', 'receipt_document_id', 'description', 'merchant', 'own_note', 'guests'), {
    amount_minor: 10810, cost_center_id: 'cc_1', project_id: 'p_1', receipt_document_id: file, description: 'Mittagessen', merchant: 'Krone', own_note: 'zu zweit', guests: 'Frau Muster',
  });
  write({ lineId, ...MEAL, costCenterId: null, projectId: null, receiptDocumentId: null, description: null, ownNote: null });
  assert.deepEqual(pick(read(lineId), 'cost_center_id', 'project_id', 'receipt_document_id', 'description', 'own_note', 'tax_code'), {
    cost_center_id: null, project_id: null, receipt_document_id: null, description: null, own_note: null, tax_code: null,
  });
  // The code fell with the receipt; the receipt brings it back.
  write({ lineId, ...MEAL, receiptDocumentId: receipt() });
  assert.equal(read(lineId).tax_code, 'VST-I');
});

test('null names no line, and kilometres keep their number', () => {
  const { t, claimId, read, write } = book();
  const km = write({ expenseDate: '2026-06-15', category: 'car_km', quantity: 42.5 });
  write({ lineId: km, expenseDate: '2026-06-15', category: 'car_km', description: 'Kundin' });
  assert.equal(read(km).quantity_milli, 42500);
  const count = () => t.store.db.prepare('SELECT count(*) AS n FROM expense_line').get().n;
  const before = count();
  assert.equal(upsertLine(t.ctx, { claimId, line: { ...MEAL, lineId: null }, idempotencyKey: 'n' }).error, 'not_found');
  assert.equal(count(), before);
  write({ lineId: km, expenseDate: '2026-06-15', category: 'meals', amountMinor: 1200 });
  assert.deepEqual(pick(read(km), 'quantity_milli', 'unit_price_minor', 'amount_minor'), { quantity_milli: null, unit_price_minor: null, amount_minor: 1200 });
});

test('with company cards switched off, a line that has one is still edited, cut and copied as such; a new one is refused', () => {
  const { t, claimId, read, write } = book();
  const lineId = write({ ...MEAL, taxCode: null, paidBy: 'company' });
  setSetting(t, 'spesen.card_paid_by', 'off');
  write({ lineId, ...MEAL, merchant: 'Krone' });
  const cut = splitLine(t.ctx, { claimId, lineId, splitAmountMinor: 2000, idempotencyKey: 'cut' });
  assert.equal(cut.ok, true, JSON.stringify(cut));
  assert.deepEqual(cut.lineIds.map((id) => read(id).paid_by), ['company', 'company']);
  assert.equal(duplicateClaim(t.ctx, { claimId, idempotencyKey: 'copy' }).ok, true);
  assert.equal(upsertLine(t.ctx, { claimId, line: { ...MEAL, paidBy: 'company' }, idempotencyKey: 'new' }).field, 'paidBy');
  const own = write({ ...MEAL });
  assert.equal(upsertLine(t.ctx, { claimId, line: { ...MEAL, lineId: own, paidBy: 'company' }, idempotencyKey: 'turn' }).field, 'paidBy');
});

test('both halves of a cut line stay on its account; the new half can go without VAT', () => {
  const { t, claimId, read, write } = book();
  const account = t.store.db.prepare("SELECT id FROM account WHERE workspace_id = ? AND number = '6500'").get(t.workspaceId).id;
  const lineId = write({ ...MEAL, expenseAccountId: account, ownNote: 'Quittung verloren', amountMinor: 4000 });
  assert.equal(read(lineId).tax_code, 'VST-I');
  const { lineIds } = splitLine(t.ctx, { claimId, lineId, splitAmountMinor: 1000, taxCode: 'none', idempotencyKey: 'cut' });
  assert.deepEqual(lineIds.map((id) => pick(read(id), 'expense_account_id', 'tax_code')), [{ expense_account_id: account, tax_code: 'VST-I' }, { expense_account_id: account, tax_code: null }]);
});
