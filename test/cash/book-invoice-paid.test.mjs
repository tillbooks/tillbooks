// @ts-nocheck
// R01 kasse-3: an open invoice paid in cash. The cash book names the customer and the invoice, and only to who may read them.
// SYNTHETIC DATA ONLY: every name and amount is invented for this suite.

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { makeContext } from '../../dist/core/context.js';
import { cashBook } from '../../dist/core/cash/book/book.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

function world() {
  const deps = { ...freshDeps(), actor: 'studio' };
  const { workspaceId, accId } = mintWorkspace(deps, 'Beispiel Laden GmbH', 'ws');
  const call = (verb, input = {}) => getAction(verb).run(deps, { workspaceId, ...input });
  const must = (verb, input) => {
    const r = call(verb, input);
    assert.equal(r.ok, true, `${verb}: ${JSON.stringify(r)}`);
    return r;
  };
  must('vat_seed_defaults');
  must('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
  const contact = must('create_contact', { name: 'Anna Beispiel', partyRole: 'both', idempotencyKey: 'c' });
  const contactId = contact.contact?.id ?? contact.contactId;
  const invoice = (unitPriceMinor, key) => {
    const { document } = must('create_document', { type: 'invoice', contactId, lines: [{ description: 'Kurs', quantityMilli: 1000, unitPriceMinor, taxCode: 'UST81' }], idempotencyKey: `d-${key}` });
    return must('issue_invoice', { invoiceId: document.id, idempotencyKey: `i-${key}` }).document;
  };
  const book = (over = {}) => call('cash_book', { from: '2026-01-01', to: '2026-12-31', ...over });
  return { deps, workspaceId, accId, call, must, contactId, invoice, book };
}

test('two invoices paid at the counter: found by the customer, settled into the Kasse, named in the cash book', () => {
  const t = world();
  const a = t.invoice(10000, 'a');
  const b = t.invoice(5002, 'b');
  const paid = a.totalMinor + b.totalMinor;
  const { settlement } = t.must('suggest_payment_matches', { direction: 'incoming', amountMinor: paid, documentIds: [a.id, b.id] });
  const pay = t.must('record_payment', { direction: 'incoming', date: a.issueDate ?? '2026-07-16', amountMinor: paid, bankAccountId: t.accId('1000'), allocations: settlement.allocations, intent: 'post_payment', idempotencyKey: 'p' });
  const [row] = t.book().rows;
  assert.deepEqual([row.inMinor, row.party, row.purpose, row.settles.map((s) => [s.kind, s.id])], [paid, 'Anna Beispiel', `${a.number}, ${b.number}`, [['document', a.id], ['document', b.id]]]);
  assert.equal(t.book({ text: b.number }).rows.length, 1, 'found by the invoice number');
  assert.equal(t.book({ party: 'anna' }).rows.length, 1);

  const ctx = makeContext(t.deps.store, { workspaceId: t.workspaceId, actor: 'studio', clock: t.deps.clock, ids: t.deps.ids });
  const cashier = { ...ctx, capabilities: { assert: (c) => (c === 'read_sales' ? { ok: false, error: 'permission_denied', capability: c } : { ok: true }) } };
  const [bare] = cashBook(cashier, { from: '2026-01-01', to: '2026-12-31' }).rows;
  assert.deepEqual([bare.inMinor, bare.party, bare.purpose, bare.settles], [paid, null, null, []], 'who may not read invoices sees the money only');

  t.must('reverse_payment', { paymentId: pay.paymentId, intent: 'reverse_payment', idempotencyKey: 'r' });
  assert.equal(t.book().closingMinor, 0);
  t.deps.store.close();
});

test('money taken off one invoice and put on another names only the invoice it pays now', () => {
  const t = world();
  const a = t.invoice(10000, 'a');
  const b = t.invoice(10000, 'b');
  const pay = t.must('record_payment', { direction: 'incoming', date: '2026-07-16', amountMinor: a.totalMinor, bankAccountId: t.accId('1000'), allocations: [{ targetKind: 'document', targetId: a.id, amountMinor: a.totalMinor }], intent: 'post_payment', idempotencyKey: 'p' });
  assert.equal(t.book().rows[0].purpose, a.number);
  const { id: allocationId } = t.deps.store.db.prepare('SELECT id FROM payment_allocation WHERE payment_id = ?').get(pay.paymentId);
  t.must('release_payment_allocation', { allocationId, reason: 'Falsche Rechnung', intent: 'release_allocation', idempotencyKey: 'rel' });
  assert.deepEqual([t.book().rows[0].purpose, t.book().rows[0].settles], [null, []]);
  t.must('allocate_payment', { paymentId: pay.paymentId, allocations: [{ targetKind: 'document', targetId: b.id, amountMinor: b.totalMinor }], intent: 'allocate_payment', idempotencyKey: 'al' });
  assert.deepEqual(t.book().rows.map((r) => [r.inMinor, r.purpose, r.settles.map((s) => s.id)]), [[a.totalMinor, b.number, [b.id]]]);
  t.deps.store.close();
});

test('the Rappen that cash cannot pay are written off in the same act', () => {
  const t = world();
  const a = t.invoice(10002, 'a');
  assert.equal(a.totalMinor, 10812);
  const { settlement } = t.must('suggest_payment_matches', { direction: 'incoming', amountMinor: 10810, documentIds: [a.id], rest: 'write_off' });
  const pay = t.must('record_payment', { direction: 'incoming', date: '2026-07-16', amountMinor: 10810, bankAccountId: t.accId('1000'), allocations: settlement.allocations, intent: 'post_payment', idempotencyKey: 'p' });
  assert.deepEqual(pay.documents.map((d) => [d.status, d.openMinor]), [['settled', 0]]);
  assert.equal(t.book().closingMinor, 10810);
  t.deps.store.close();
});

test('an entry typed into the cash book keeps its own words', () => {
  const t = world();
  t.must('book_cash_entry', { direction: 'in', amountMinor: 50000, date: '2026-03-02', reasonId: 'bankbezug', party: 'Beispielbank AG', idempotencyKey: 'x' });
  const [row] = t.book().rows;
  assert.deepEqual([row.party, row.purpose, row.settles], ['Beispielbank AG', null, []]);
  t.deps.store.close();
});
