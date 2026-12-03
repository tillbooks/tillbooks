// @ts-nocheck
/**
 * D234 W0, B04 US-B04.6 (row use-mandate-vat): in a VAT-registered book a Mandat fee never drafts without VAT.
 * The Mandat carries its own code (prefilled from the fee item, else the revenue account), required at create
 * and update; a stored Mandat without one refuses generation through the generated-line chokepoint A12
 * US-A12.5 shares, and drafts nothing. The not-taxable code `none` satisfies "required". A book that is not
 * registered keeps today's behaviour. Synthetic book (Atelier Feldmann GmbH).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { w0World, mandat, serviceItem, invoiceCount, drawCount, linesOf, approvedEntry } from './w0-support.mjs';

test('a registered book refuses a Mandat without a VAT code at create, naming the field (seeded 3200 has no default)', () => {
  const w = w0World({ tag: 'vr1' });
  const res = w.call('retainer_create', {
    contactId: w.contactId, projectId: w.projectId, period: 'monthly', feeRappen: 250000, includedHours: 1, startsOn: '2026-06-01', idempotencyKey: 'vr1-m',
  });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'invalid_input');
  assert.equal(res.field, 'taxCode');
  assert.equal(count(w), 0, 'nothing written');
});

test('the not-taxable code satisfies "required"; an unknown code is refused; an input code is the wrong direction', () => {
  const w = w0World({ tag: 'vr2' });
  const id = mandat(w, { taxCode: 'none' });
  assert.equal(w.store.db.prepare('SELECT tax_code FROM retainer WHERE id = ?').get(id).tax_code, 'none');
  const unknown = w.call('retainer_create', { contactId: w.contactId, period: 'monthly', feeRappen: 1000, startsOn: '2026-06-01', taxCode: 'UST99', idempotencyKey: 'vr2-u' });
  assert.equal(unknown.error, 'invalid_reference');
  assert.equal(unknown.field, 'taxCode');
  const input = w.call('retainer_create', { contactId: w.contactId, period: 'monthly', feeRappen: 1000, startsOn: '2026-06-01', taxCode: 'VST-M', idempotencyKey: 'vr2-i' });
  assert.equal(input.error, 'wrong_vat_direction');
});

test('a Mandat with a fee item takes the item code; without one the revenue account default; a stated code wins', () => {
  const w = w0World({ tag: 'vr3' });
  const item = serviceItem(w, { code: 'UST26' });
  const viaItem = w.call('retainer_create', { contactId: w.contactId, period: 'monthly', feeRappen: 1000, startsOn: '2026-06-01', feeItemId: item, idempotencyKey: 'vr3-a' });
  assert.equal(viaItem.ok, true, JSON.stringify(viaItem));
  assert.equal(viaItem.retainer.taxCode, 'UST26');
  w.store.db.prepare("UPDATE account SET vat_code_default = 'UST81' WHERE workspace_id = ? AND number = '3200'").run(w.workspaceId);
  const viaAccount = w.call('retainer_create', { contactId: w.contactId, period: 'monthly', feeRappen: 1000, startsOn: '2026-06-01', idempotencyKey: 'vr3-b' });
  assert.equal(viaAccount.retainer.taxCode, 'UST81');
  const stated = w.call('retainer_create', { contactId: w.contactId, period: 'monthly', feeRappen: 1000, startsOn: '2026-06-01', feeItemId: item, taxCode: 'EXPORT0', idempotencyKey: 'vr3-c' });
  assert.equal(stated.retainer.taxCode, 'EXPORT0');
});

test('a stored Mandat without a code refuses generation and drafts NOTHING; run_due reports it failed, twice the same', () => {
  const w = w0World({ tag: 'vr4' });
  const id = mandat(w);
  approvedEntry(w, 90);
  // A Mandat from before the fix: no code stored.
  w.store.db.prepare('UPDATE retainer SET tax_code = NULL WHERE id = ?').run(id);
  const gen = w.call('retainer_generate_invoice', { retainerId: id, periodKey: '2026-06', idempotencyKey: 'vr4-g' });
  assert.equal(gen.ok, false);
  assert.equal(gen.error, 'invalid_input');
  assert.equal(gen.field, 'taxCode');
  assert.equal(invoiceCount(w), 0, 'no 0% draft');
  assert.equal(drawCount(w), 0, 'no draw: the period stays unbilled');
  const tick = w.call('retainer_run_due', { asOf: '2026-07-16' });
  assert.equal(tick.ok, true);
  assert.deepEqual(tick.failed, [{ retainerId: id, periodKey: '2026-06', error: 'invalid_input' }]);
  const again = w.call('retainer_run_due', { asOf: '2026-07-16' });
  assert.equal(again.failed.length, 1);
  assert.equal(invoiceCount(w), 0);
  // Once the code is set (no period billed yet, so the guard applies: the override with a reason), it bills.
  const fixed = w.call('retainer_update', { retainerId: id, patch: { taxCode: 'UST81' }, applyToPending: true, reason: 'MWST-Code nachgetragen', idempotencyKey: 'vr4-u' });
  assert.equal(fixed.ok, true, JSON.stringify(fixed));
  const billed = w.call('retainer_run_due', { asOf: '2026-07-16' });
  assert.equal(billed.generated.length, 1);
  assert.deepEqual(linesOf(w, billed.generated[0].invoiceId).map((l) => l.tax_code), ['UST81', 'UST81'], 'fee and overage carry the code');
});

test('with UST81 the fee draft carries it on every line, and no line in a registered book is without a code', () => {
  const w = w0World({ tag: 'vr5' });
  const id = mandat(w);
  approvedEntry(w, 150);
  const gen = w.call('retainer_generate_invoice', { retainerId: id, periodKey: '2026-06', idempotencyKey: 'vr5-g' });
  assert.equal(gen.ok, true, JSON.stringify(gen));
  const lines = linesOf(w, gen.invoiceId);
  assert.equal(lines.length, 2);
  for (const l of lines) assert.equal(l.tax_code, 'UST81');
  assert.equal(
    w.store.db.prepare("SELECT COUNT(*) AS n FROM document_line WHERE workspace_id = ? AND (tax_code IS NULL OR tax_code = '')").get(w.workspaceId).n,
    0,
    'the money invariant: no line without a code in a registered book',
  );
});

test('update in a registered book cannot clear the code', () => {
  const w = w0World({ tag: 'vr6' });
  const id = mandat(w, { startsOn: '2026-07-01' });
  const cleared = w.call('retainer_update', { retainerId: id, patch: { taxCode: null }, idempotencyKey: 'vr6-u' });
  assert.equal(cleared.ok, false);
  assert.equal(cleared.error, 'invalid_input');
  assert.equal(cleared.field, 'taxCode');
  assert.equal(w.store.db.prepare('SELECT tax_code FROM retainer WHERE id = ?').get(id).tax_code, 'UST81', 'nothing written');
});

test('a book that is not registered keeps today: no code needed, the fee bills the account default (none here)', () => {
  const w = w0World({ tag: 'vr7', registered: false });
  const res = w.call('retainer_create', { contactId: w.contactId, projectId: w.projectId, period: 'monthly', feeRappen: 250000, startsOn: '2026-06-01', idempotencyKey: 'vr7-m' });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.retainer.taxCode, null);
  const gen = w.call('retainer_generate_invoice', { retainerId: res.retainer.id, periodKey: '2026-06', idempotencyKey: 'vr7-g' });
  assert.equal(gen.ok, true, JSON.stringify(gen));
  assert.deepEqual(linesOf(w, gen.invoiceId).map((l) => l.tax_code), [null]);
});

test('§H-TENANT: another book\'s item is not_found as a fee item, and its Mandat is not reachable', () => {
  const a = w0World({ tag: 'vt-a' });
  const b = w0World({ tag: 'vt-b', store: a.store, ids: a.ids, name: 'Bäckerei Sonnenberg AG' });
  const foreignItem = serviceItem(b);
  const res = a.call('retainer_create', { contactId: a.contactId, period: 'monthly', feeRappen: 1000, startsOn: '2026-06-01', feeItemId: foreignItem, taxCode: 'UST81', idempotencyKey: 'vt-m' });
  assert.equal(res.error, 'not_found');
  assert.equal(res.field, 'feeItemId');
  const theirs = mandat(b);
  const upd = a.call('retainer_update', { retainerId: theirs, patch: { taxCode: 'none' }, idempotencyKey: 'vt-u' });
  assert.equal(upd.error, 'retainer_not_found');
});

function count(w) {
  return w.store.db.prepare('SELECT COUNT(*) AS n FROM retainer WHERE workspace_id = ?').get(w.workspaceId).n;
}
