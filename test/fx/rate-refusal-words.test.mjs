// US-A11.25 (sales error S9): a missing rate names `fxRate` only where the called verb has the field. All data invented.
import test from 'node:test';
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { makeContext } from '../../dist/core/context.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { createWorkspace, setCreditorProfile } from '../../dist/core/setup/index.js';
import { seedTaxCodes } from '../../dist/core/vat/index.js';
import { ACTIONS, getAction } from '../../dist/api/registry.js';
import { takesRate, withRateField } from '../../dist/api/rate-field.js';

const AT = '2026-12-14T09:00:00.000Z';
const ok = (r) => (assert.equal(r.ok, true, JSON.stringify(r)), r);

function book() {
  const clock = fixedClock(AT);
  const ids = sequenceIdGen();
  const store = new SqliteStore({ clock });
  const deps = { store, clock, ids };
  const workspaceId = createWorkspace(deps, { name: 'Atelier Feldmann GmbH' }).workspaceId;
  const ctx = makeContext(store, { workspaceId, actor: 'user_1', clock, ids });
  seedTaxCodes(ctx);
  store.db.prepare("UPDATE workspace SET vat_method = 'effektiv', vat_accounting = 'soll', vat_registered = 1, mwst_no = 'CHE-123.456.788 MWST' WHERE id = ?").run(workspaceId);
  setCreditorProfile(ctx, { creditorName: 'Atelier Feldmann GmbH', address: { street: 'Wiesenweg', buildingNo: '12', zip: '9999', town: 'Musterwil', country: 'CH' }, qrIban: 'CH4431999123000889012' });
  store.db.prepare("INSERT INTO contact (id, workspace_id, party_role, name, default_currency, created_at) VALUES ('ct_1', ?, 'both', 'Fiktivglas AG', 'EUR', ?)").run(workspaceId, AT);
  const account = (number) => store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(workspaceId, number).id;
  return { store, account, run: (verb, input) => getAction(verb).run(deps, { workspaceId, ...input }) };
}

test('issue_invoice without a rate names record_exchange_rate and nothing it has no field for', () => {
  const b = book();
  const id = ok(b.run('create_document', { type: 'invoice', contactId: 'ct_1', currency: 'EUR', lines: [{ description: 'Montage', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' }], idempotencyKey: 'd1' })).document.id;
  const r = b.run('issue_invoice', { invoiceId: id, idempotencyKey: 'i1' });
  assert.deepEqual([r.ok, r.error, r.currency, r.date, r.reason], [false, 'needs_fx_rate', 'EUR', '2026-12-14', 'no rate has been recorded for this pair: record one with record_exchange_rate']);
  assert.equal(b.run('transition_document', { documentId: id, to: 'issued', idempotencyKey: 'i2' }).reason, r.reason);
  assert.equal(b.run('get_exchange_rate', { currency: 'EUR', date: '2026-12-14' }).reason, r.reason);
});

test('a verb with the field still names it, and the field works', () => {
  const b = book();
  const lines = [{ account: b.account('1020'), debit: 10000 }, { account: b.account('3400'), credit: 10000 }];
  const entry = (extra) => b.run('post_entry', { date: '2026-12-14', description: 'Test', source: 'manual', currency: 'EUR', lines, idempotencyKey: 'e1', ...extra });
  const refused = entry({});
  assert.deepEqual([refused.error, refused.reason], ['needs_fx_rate', 'no rate has been recorded for this pair: record one with record_exchange_rate, or pass fxRate explicitly']);
  ok(entry({ fxRate: '0.95' }));
  const payment = b.run('record_payment', { direction: 'incoming', date: '2026-12-14', amountMinor: 10000, currency: 'EUR', bankAccountId: b.account('1020'), counterpartyId: 'ct_1', onAccountMinor: 10000, intent: 'post_payment', idempotencyKey: 'p1' });
  assert.match(payment.reason, /, or pass fxRate explicitly$/);
});

test('the words follow the schema of the verb, for every verb', () => {
  const named = new Set(ACTIONS.filter((a) => takesRate(a.inputSchema)).map((a) => a.name));
  for (const v of ['post_entry', 'record_payment', 'preview_payment', 'record_expense', 'project_create', 'expense_line_upsert']) assert.ok(named.has(v), v);
  for (const v of ['issue_invoice', 'transition_document', 'get_exchange_rate', 'issue_credit_note', 'quotes_send', 'record_exchange_rate']) assert.ok(!named.has(v), v);
});

test('only the refusal of a rate is touched, and only once', () => {
  const basis = { ok: false, error: 'fx_method_not_elected', reason: 'x: record the rate for this basis with record_exchange_rate or import_exchange_rates' };
  const named = withRateField(basis);
  assert.equal(named.reason, `${basis.reason}, or pass fxRate explicitly`);
  assert.equal(withRateField(named), named);
  for (const other of [{ ok: true }, { ok: false, error: 'needs_fx_rate', reason: 'the newest recorded rate is too old to price this posting: record a current rate' }, { ok: false, error: 'not_found' }]) assert.equal(withRateField(other), other);
});
