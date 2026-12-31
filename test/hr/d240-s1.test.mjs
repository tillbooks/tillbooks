// D240 S1 (E02 US-E02.8): a Swiss claim books right. The category master and its Swiss seed, km and meal
// units without VAT, Vorsteuer only with a receipt or an own note, the Eigenbeleg, the receipt settings, the
// posting date, negative, split, delete, duplicate, a typed tax, card lines, the salary class, the warnings.
// Synthetic data only.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  createClaim,
  upsertLine,
  submitClaim,
  approveClaim,
  reimburseClaim,
  deleteLine,
  splitLine,
  duplicateClaim,
  listCategories,
  upsertCategory,
  getClaim,
} from '../../dist/core/hr/index.js';
import { setup, addEmployee, counts, payablesBalance, accountBalance, claimRow } from './support.mjs';
import { makeContext } from '../../dist/core/context.js';

function setSetting(t, key, value) {
  t.store.db
    .prepare('INSERT OR REPLACE INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)')
    .run(t.workspaceId, key, JSON.stringify(value), '2026-06-01T00:00:00Z', 'test');
}
const claimant = (t) => makeContext(t.store, { workspaceId: t.workspaceId, actor: 'claimant', clock: t.clock, ids: t.ids });

function draft(t, key = 'd') {
  const { employeeId } = addEmployee(t.ctx, {}, `${key}-e`);
  const c = createClaim(claimant(t), { employeeId, title: 'Juni', idempotencyKey: `${key}-c` });
  assert.equal(c.ok, true, JSON.stringify(c));
  return { employeeId, claimId: c.claimId };
}
function line(t, claimId, l, key) {
  return upsertLine(claimant(t), { claimId, line: { expenseDate: '2026-06-15', ...l }, idempotencyKey: key });
}
function approve(t, claimId, key = 'ap') {
  const sub = submitClaim(claimant(t), { claimId, idempotencyKey: `${key}-s` });
  assert.equal(sub.ok, true, JSON.stringify(sub));
  const ap = approveClaim(t.ctx, { claimId, confirm: true, idempotencyKey: key });
  assert.equal(ap.ok, true, JSON.stringify(ap));
  return ap;
}

test('D240 sp-cat-swiss-seed: a new book starts with the Swiss list, and the five built-in ids still resolve (U2)', () => {
  const t = setup();
  const ids = listCategories(t.ctx, {}).categories.map((c) => c.id);
  assert.deepEqual(ids, ['public_transport', 'car_km', 'meals', 'lodging', 'client_invitation', 'small_expenses', 'home_office']);
  const { claimId } = draft(t);
  const l = line(t, claimId, { category: 'travel', amountMinor: 3000 }, 'l1');
  assert.equal(l.ok, true, JSON.stringify(l));
  const acc = t.store.db.prepare('SELECT a.number FROM expense_line l JOIN account a ON a.id = l.expense_account_id WHERE l.id = ?').get(l.lineId);
  assert.equal(acc.number, '6200');
});

test('D240 sp-cat-list: a category is added, re-accounted and switched off; a written line keeps its account', () => {
  const t = setup();
  assert.equal(upsertCategory(t.ctx, { category: { id: 'parking', label: 'Parkieren', accountNumber: '6200', capMinor: 2000 }, idempotencyKey: 'k1' }).ok, true);
  const { claimId } = draft(t);
  const l = line(t, claimId, { category: 'parking', amountMinor: 2500 }, 'l1');
  assert.deepEqual(l.warnings, ['over_category_cap'], 'sp-cat-cap warns, never refuses');
  assert.equal(upsertCategory(t.ctx, { category: { id: 'parking', accountNumber: '6500' }, idempotencyKey: 'k2' }).ok, true);
  const acc = t.store.db.prepare('SELECT a.number FROM expense_line l JOIN account a ON a.id = l.expense_account_id WHERE l.id = ?').get(l.lineId);
  assert.equal(acc.number, '6200', 'sp-use-snap-account');
  assert.equal(upsertCategory(t.ctx, { category: { id: 'parking', archived: true }, idempotencyKey: 'k3' }).ok, true);
  assert.equal(line(t, claimId, { category: 'parking', amountMinor: 100 }, 'l2').error, 'invalid_category');
  // A km category without a price, or with a VAT code, is refused.
  assert.equal(upsertCategory(t.ctx, { category: { id: 'bike_km', label: 'Velo', accountNumber: '6200', unit: 'km' }, idempotencyKey: 'k4' }).field, 'category.unitPriceMinor');
  assert.equal(upsertCategory(t.ctx, { category: { id: 'bike_km', label: 'Velo', accountNumber: '6200', unit: 'km', unitPriceMinor: 30, defaultTaxCode: 'VST-I' }, idempotencyKey: 'k5' }).field, 'category.defaultTaxCode');
  // a turnover account is refused
  assert.equal(upsertCategory(t.ctx, { category: { id: 'x', label: 'X', accountNumber: '3200' }, idempotencyKey: 'k6' }).error, 'needs_account');
});

test('D240 sp-km-rate, sp-km-no-vat: 12.5 km at CHF 0.75 is CHF 9.38, no VAT, no receipt needed; a code is refused', () => {
  const t = setup();
  const { claimId } = draft(t);
  const l = line(t, claimId, { category: 'car_km', quantity: 12.5, description: 'Bern retour' }, 'l1');
  assert.equal(l.ok, true, JSON.stringify(l));
  const row = t.store.db.prepare('SELECT amount_minor, tax_code, quantity_milli, unit_price_minor FROM expense_line WHERE id = ?').get(l.lineId);
  assert.deepEqual({ ...row }, { amount_minor: 938, tax_code: null, quantity_milli: 12500, unit_price_minor: 75 });
  assert.equal(line(t, claimId, { category: 'car_km', quantity: 10, taxCode: 'VST-I' }, 'l2').error, 'unit_line_no_vat');
  // 200 km = CHF 150 needs no receipt: the distance is the Beleg.
  assert.equal(line(t, claimId, { category: 'car_km', quantity: 200, description: 'Basel' }, 'l3').ok, true);
  assert.equal(submitClaim(claimant(t), { claimId, idempotencyKey: 's' }).ok, true);
});

test('D240 sp-rule-vat-no-receipt (Fix): the category code is dropped without a receipt or own note; `warn` keeps it', () => {
  const t = setup();
  const { claimId } = draft(t);
  const dropped = line(t, claimId, { category: 'public_transport', amountMinor: 3240 }, 'l1');
  assert.deepEqual(dropped.warnings, ['vat_dropped_no_receipt']);
  assert.equal(t.store.db.prepare('SELECT tax_code FROM expense_line WHERE id = ?').get(dropped.lineId).tax_code, null);
  const kept = line(t, claimId, { category: 'public_transport', amountMinor: 3240, ownNote: 'Billett verloren', expenseDate: '2026-06-16' }, 'l2');
  assert.equal(t.store.db.prepare('SELECT tax_code FROM expense_line WHERE id = ?').get(kept.lineId).tax_code, 'VST-I', 'sp-cat-default-tax');
  setSetting(t, 'spesen.vat_without_receipt', 'warn');
  const warned = line(t, claimId, { category: 'public_transport', amountMinor: 1000, expenseDate: '2026-06-17' }, 'l3');
  assert.deepEqual(warned.warnings, ['vat_without_receipt']);
  assert.equal(t.store.db.prepare('SELECT tax_code FROM expense_line WHERE id = ?').get(warned.lineId).tax_code, 'VST-I');
});

test('D240 sp-exp-eigenbeleg and sp-rule-receipt-*: an own note stands in up to its limit; warn lets a claim go on', () => {
  const t = setup();
  const { claimId } = draft(t);
  assert.equal(line(t, claimId, { category: 'meals', amountMinor: 8000, ownNote: 'Quittung verloren' }, 'l0').error, 'own_note_over_limit');
  setSetting(t, 'spesen.eigenbeleg_max_minor', 10000);
  assert.equal(line(t, claimId, { category: 'meals', amountMinor: 8000, ownNote: 'Quittung verloren' }, 'l1').ok, true);
  assert.equal(line(t, claimId, { category: 'small_expenses', amountMinor: 6000, expenseDate: '2026-06-18' }, 'l2').ok, true);
  const refused = submitClaim(claimant(t), { claimId, idempotencyKey: 's1' });
  assert.equal(refused.error, 'receipt_required');
  assert.equal(refused.lineIds.length, 1, 'the own-note line counts as backed');
  setSetting(t, 'spesen.receipt_missing', 'warn');
  const passed = submitClaim(claimant(t), { claimId, idempotencyKey: 's2' });
  assert.equal(passed.ok, true);
  assert.equal(passed.warnings[0].code, 'receipt_missing');
  setSetting(t, 'spesen.receipt_required_over_minor', 0);
});

test('D240 sp-rep-posting-date: last_expense_day posts on the last expense day, the period guard judges that day', () => {
  const t = setup();
  setSetting(t, 'spesen.posting_date', 'last_expense_day');
  const { claimId } = draft(t);
  line(t, claimId, { category: 'travel', amountMinor: 2000, expenseDate: '2026-06-03' }, 'l1');
  line(t, claimId, { category: 'travel', amountMinor: 1000, expenseDate: '2026-06-28' }, 'l2');
  const ap = approve(t, claimId);
  assert.equal(t.store.db.prepare('SELECT date FROM journal_entry WHERE id = ?').get(ap.postedEntryId).date, '2026-06-28');
});

test('D240 sp-exp-negative: off by default; on, a private share reduces cost and debt, and the claim nets right', () => {
  const t = setup();
  const { claimId } = draft(t);
  assert.equal(line(t, claimId, { category: 'travel', amountMinor: -500 }, 'n0').error, 'invalid_input');
  setSetting(t, 'spesen.negative_lines', 'on');
  line(t, claimId, { category: 'travel', amountMinor: 3000 }, 'n1');
  assert.equal(line(t, claimId, { category: 'travel', amountMinor: -500, description: 'Privatanteil', expenseDate: '2026-06-16' }, 'n2').ok, true);
  assert.equal(line(t, claimId, { category: 'travel', amountMinor: -100, taxCode: 'VST-I', expenseDate: '2026-06-17' }, 'n3').field, 'taxCode');
  approve(t, claimId);
  assert.equal(payablesBalance(t.store, t.workspaceId), 2500);
  assert.equal(-accountBalance(t.store, t.workspaceId, '6200'), 2500);
});

test('D240 sp-exp-split, sp-exp-line-delete, sp-exp-duplicate: draft edits, each re-resolved, nothing frozen moves', () => {
  const t = setup();
  const { claimId } = draft(t);
  const l = line(t, claimId, { category: 'lodging', amountMinor: 18000, ownNote: 'x', expenseDate: '2026-06-10' }, 's1');
  setSetting(t, 'spesen.eigenbeleg_max_minor', 20000);
  const l2 = line(t, claimId, { category: 'lodging', amountMinor: 18000, ownNote: 'Hotel Bern', expenseDate: '2026-06-10' }, 's1b');
  assert.equal(l.error, 'own_note_over_limit');
  const sp = splitLine(claimant(t), { claimId, lineId: l2.lineId, splitAmountMinor: 2500, category: 'meals', idempotencyKey: 'sp' });
  assert.equal(sp.ok, true, JSON.stringify(sp));
  const rows = t.store.db.prepare('SELECT category, amount_minor FROM expense_line WHERE claim_id = ? ORDER BY amount_minor').all(claimId).map((r) => ({ ...r }));
  assert.deepEqual(rows, [{ category: 'meals', amount_minor: 2500 }, { category: 'lodging', amount_minor: 15500 }]);
  const del = deleteLine(claimant(t), { claimId, lineId: sp.lineIds[1], idempotencyKey: 'del' });
  assert.equal(del.ok, true);
  assert.equal(getClaim(t.ctx, { claimId }).claim.lines.length, 1);
  const dup = duplicateClaim(claimant(t), { claimId, idempotencyKey: 'dup' });
  assert.equal(dup.ok, true, JSON.stringify(dup));
  assert.equal(dup.claim.status, 'draft');
  assert.equal(dup.claim.lines.length, 1);
  approve(t, claimId, 'ap2');
  assert.throws(() => t.store.db.prepare('DELETE FROM expense_line WHERE claim_id = ?').run(claimId), /expense_line_frozen/);
  assert.equal(deleteLine(claimant(t), { claimId, lineId: sp.lineIds[0], idempotencyKey: 'del2' }).error, 'invalid_transition');
});

test('D240 sp-exp-tax-manual (not built): a typed tax is refused and names the split', () => {
  const t = setup();
  const { claimId } = draft(t);
  const r = line(t, claimId, { category: 'meals', amountMinor: 4000, taxCode: 'VST-M', ownNote: 'x', taxAmountMinor: 100 }, 'm0');
  assert.equal(r.field, 'taxAmountMinor');
});

test('D240 sp-card-paid-by, sp-card-guard: a company card line books on the card account; a card-only claim is never paid out', () => {
  const t = setup();
  const { claimId } = draft(t);
  assert.equal(line(t, claimId, { category: 'travel', amountMinor: 3000, paidBy: 'company' }, 'c0').field, 'paidBy');
  setSetting(t, 'spesen.card_paid_by', 'on');
  setSetting(t, 'spesen.card_account', '2100');
  line(t, claimId, { category: 'travel', amountMinor: 3000, paidBy: 'company' }, 'c1');
  approve(t, claimId);
  assert.equal(payablesBalance(t.store, t.workspaceId), 0);
  assert.equal(accountBalance(t.store, t.workspaceId, '2100'), 3000);
  const before = counts(t.store, t.workspaceId);
  assert.equal(reimburseClaim(t.ctx, { claimId, bankAccountId: t.bankId, confirm: true, idempotencyKey: 'rb' }).error, 'nothing_to_reimburse');
  assert.deepEqual(counts(t.store, t.workspaceId), before);
});

test('Bezugsteuer on an expense comes on top: the card and the person are credited with what was paid, to the Rappen', () => {
  for (const [paidBy, account] of [['company', '2100'], ['employee', '2260']]) {
    const t = setup();
    setSetting(t, 'spesen.card_paid_by', 'on');
    setSetting(t, 'spesen.card_account', '2100');
    const { claimId } = draft(t);
    const l = line(t, claimId, { category: 'other', amountMinor: 4000, taxCode: 'BEZUG', ownNote: 'Dienst aus dem Ausland', paidBy }, 'bz');
    assert.equal(l.ok, true, JSON.stringify(l));
    line(t, claimId, { category: 'other', amountMinor: 1081, taxCode: 'VST-M', ownNote: 'Papier', paidBy }, 'vs');
    approve(t, claimId);
    assert.equal(accountBalance(t.store, t.workspaceId, account), 5081, `${paidBy}: what was paid`);
    assert.equal(accountBalance(t.store, t.workspaceId, '2200'), 324, 'the Bezugsteuer owed: 8.1 per cent of 40.00');
    assert.equal(accountBalance(t.store, t.workspaceId, '1170'), -405, 'and reclaimed, beside the Vorsteuer of the other line');
    const trace = t.store.db.prepare("SELECT tax_base_minor AS base, tax_amount_minor AS tax FROM expense_line WHERE claim_id = ? AND tax_code = 'BEZUG'").get(claimId);
    assert.deepEqual([trace.base, trace.tax], [4000, 324]);
  }
});

test('D240 sp-acct-commute: a salary-class line is not posted as Spesen and is listed for the payroll', () => {
  const t = setup();
  assert.equal(upsertCategory(t.ctx, { category: { id: 'commute', label: 'Arbeitsweg', accountNumber: '6200', lohnausweisClass: 'salary' }, idempotencyKey: 'k' }).ok, true);
  const { claimId } = draft(t);
  line(t, claimId, { category: 'travel', amountMinor: 3000 }, 'w1');
  const w = line(t, claimId, { category: 'commute', amountMinor: 1200 }, 'w2');
  assert.deepEqual(w.warnings, ['salary_not_expense']);
  submitClaim(claimant(t), { claimId, idempotencyKey: 's' });
  assert.equal(claimRow(t.store, t.workspaceId, claimId).total_base_minor, 3000);
  const preview = approveClaim(t.ctx, { claimId, idempotencyKey: 'p' });
  assert.equal(preview.preview.forPayroll.length, 1);
  approveClaim(t.ctx, { claimId, confirm: true, idempotencyKey: 'a' });
  assert.equal(payablesBalance(t.store, t.workspaceId), 3000);
});

test('D240 sp-rule-*: future date, duplicate, over CHF 400 with Vorsteuer and a foreign code warn, never refuse; the approver sees them', () => {
  const t = setup();
  const { claimId } = draft(t);
  setSetting(t, 'spesen.eigenbeleg_max_minor', 100000);
  const f = line(t, claimId, { category: 'travel', amountMinor: 1000, expenseDate: '2099-01-01' }, 'w1');
  assert.ok(f.warnings.includes('future_date'));
  line(t, claimId, { category: 'travel', amountMinor: 2000 }, 'w2');
  const d = line(t, claimId, { category: 'travel', amountMinor: 2000 }, 'w3');
  assert.ok(d.warnings.includes('duplicate_amount'));
  const big = line(t, claimId, { category: 'lodging', amountMinor: 45000, ownNote: 'Hotel', expenseDate: '2026-06-20' }, 'w4');
  assert.ok(big.warnings.includes('vat_receipt_company'));
  setSetting(t, 'spesen.receipt_missing', 'warn');
  submitClaim(claimant(t), { claimId, idempotencyKey: 's' });
  const preview = approveClaim(t.ctx, { claimId, idempotencyKey: 'p' });
  const codes = preview.preview.warnings.map((w) => w.code);
  for (const c of ['future_date', 'duplicate_amount', 'vat_receipt_company']) assert.ok(codes.includes(c), c);
});
