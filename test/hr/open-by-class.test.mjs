/**
 * What a person is still owed, by class of the Lohnausweis (Ziffer 13), as the payroll takes it over (US-E02.8,
 * US-Q04.19). The class stands on the claim line; the company's card and pay are not owed as expenses. Synthetic data only.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createClaim, upsertLine, submitClaim, approveClaim, upsertCategory, seedExpenseCategories, openExpensesByClass, approvedExpenseRegulation, employeeBalances } from '../../dist/core/hr/index.js';
import { makeContext } from '../../dist/core/context.js';
import { setup, addEmployee } from './support.mjs';

const must = (r) => {
  assert.equal(r.ok, true, JSON.stringify(r));
  return r;
};

const setSetting = (t, key, value) =>
  t.store.db
    .prepare('INSERT OR REPLACE INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)')
    .run(t.workspaceId, key, JSON.stringify(value), '2026-06-01T00:00:00Z', 'test');

let n = 0;
const key = () => `k${(n += 1)}`;
const kind = (t, category) => must(upsertCategory(t.ctx, { category, idempotencyKey: key() }));

function book({ swiss }) {
  const t = setup();
  setSetting(t, 'spesen.card_paid_by', 'on');
  setSetting(t, 'spesen.card_account', '1020');
  setSetting(t, 'spesen.receipt_missing', 'warn');
  setSetting(t, 'spesen.negative_lines', 'on');
  if (swiss) seedExpenseCategories(t.ctx);
  const { employeeId } = addEmployee(t.ctx, {}, key());
  return { t, employeeId };
}
function claim(t, employeeId, lines, { approve = true, writtenAs } = {}) {
  const person = makeContext(t.store, { workspaceId: t.workspaceId, actor: 'claimant', clock: t.ctx.clock, ids: t.ctx.ids });
  const { claimId } = must(createClaim(person, { employeeId, title: 'Juni', idempotencyKey: key() }));
  for (const line of lines) must(upsertLine(person, { claimId, line: { expenseDate: '2026-06-15', taxCode: null, ...line }, idempotencyKey: key() }));
  if (writtenAs !== undefined) t.store.db.prepare('UPDATE expense_line SET lohnausweis_class = ? WHERE claim_id = ?').run(writtenAs, claimId);
  must(submitClaim(person, { claimId, idempotencyKey: key() }));
  if (approve) must(approveClaim(t.ctx, { claimId, confirm: true, idempotencyKey: key() }));
  return claimId;
}

test('the class of the line decides, the card and the pay stay out, and the sum is what the person is owed', () => {
  const { t, employeeId } = book({ swiss: true });
  kind(t, { id: 'commute', label: 'Arbeitsweg', accountNumber: '6200', lohnausweisClass: 'salary' });
  kind(t, { id: 'car_flat', label: 'Autopauschale', accountNumber: '6200', lohnausweisClass: '13.2' });
  claim(t, employeeId, [
    { category: 'public_transport', amountMinor: 7130 },
    { category: 'car_km', quantity: 40, description: 'Uster und zurück' },
    { category: 'lodging', amountMinor: 18200 },
    { category: 'lodging', amountMinor: 14600, paidBy: 'company' },
    { category: 'meals', amountMinor: 2750 },
    { category: 'meals', amountMinor: -350 },
    { category: 'home_office', amountMinor: 5200 },
    { category: 'commute', amountMinor: 8400 },
    { category: 'car_flat', amountMinor: 11000 },
  ]);
  claim(t, employeeId, [{ category: 'meals', amountMinor: 999 }], { approve: false });
  const own = openExpensesByClass(t.ctx).get(employeeId);
  assert.deepEqual(own, { '13.1.1': 7130 + 3000 + 18200 + 2750 - 350, '13.1.2': 5200, '13.2': 11000 });
  const owed = must(employeeBalances(t.ctx, {})).balances.find((b) => b.employeeId === employeeId);
  assert.equal(Object.values(own).reduce((a, b) => a + b, 0), owed.owedBaseMinor, JSON.stringify(owed));
});

test('the five old kinds: travel and meals are 13.1.1, the other three 13.1.2, also on lines and lists written as 13.1.1', () => {
  const right = { '13.1.1': 3000, '13.1.2': 28000 };
  for (const writtenAs of [undefined, '13.1.1', null]) {
    const { t, employeeId } = book({ swiss: false });
    claim(t, employeeId, ['travel', 'meals', 'supplies', 'it', 'other'].map((category, i) => ({ category, amountMinor: 1000 * 2 ** i })), { writtenAs });
    assert.deepEqual(openExpensesByClass(t.ctx).get(employeeId), right, String(writtenAs));
    kind(t, { id: 'parking', label: 'Parkieren', accountNumber: '6200' });
    t.store.db.prepare("UPDATE expense_category SET lohnausweis_class = '13.1.1' WHERE workspace_id = ?").run(t.workspaceId);
    assert.deepEqual(openExpensesByClass(t.ctx).get(employeeId), right, `${writtenAs}, the edited list kept the old class`);
  }
});

test('another company is not in it, and the regulation is the company’s own word', () => {
  const a = book({ swiss: true });
  const b = book({ swiss: true });
  claim(a.t, a.employeeId, [{ category: 'meals', amountMinor: 4400 }]);
  assert.equal(openExpensesByClass(b.t.ctx).size, 0);
  const foreign = { ...a.t.ctx, workspaceId: 'ws_other' };
  assert.equal(openExpensesByClass(foreign).size, 0, 'the same store, another workspace');
  assert.equal(approvedExpenseRegulation(a.t.ctx), null);
  setSetting(a.t, 'spesen.reglement', ' LU 2026-03-01 ');
  assert.equal(approvedExpenseRegulation(a.t.ctx), 'LU 2026-03-01');
});
