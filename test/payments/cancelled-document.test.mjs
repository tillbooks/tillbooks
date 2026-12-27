// US-A14 (sales error S1, 23.12.2026): a payment on a cancelled document is refused for what it is. All data invented.
import test from 'node:test';
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { makeContext } from '../../dist/core/context.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { createWorkspace, setCreditorProfile } from '../../dist/core/setup/index.js';
import { seedTaxCodes } from '../../dist/core/vat/index.js';
import { getAction } from '../../dist/api/registry.js';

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
  store.db.prepare("UPDATE workspace SET vat_method = 'effektiv', vat_accounting = 'soll', vat_registered = 1, mwst_no = 'CHE-123.456.788 MWST', posting_auto_issue = 1 WHERE id = ?").run(workspaceId);
  setCreditorProfile(ctx, { creditorName: 'Atelier Feldmann GmbH', address: { street: 'Wiesenweg', buildingNo: '12', zip: '9999', town: 'Musterwil', country: 'CH' }, qrIban: 'CH4431999123000889012' });
  store.db
    .prepare(
      `INSERT INTO contact (id, workspace_id, party_role, name, address_street, address_house_no, address_zip, address_city, address_country, default_currency, payment_terms_days, created_at)
       VALUES ('ct_1', ?, 'customer', 'Fiktivglas AG', 'Musterstrasse', '5', '9998', 'Beispielen', 'CH', 'CHF', 30, ?)`,
    )
    .run(workspaceId, AT);
  const run = (verb, input) => getAction(verb).run(deps, { workspaceId, ...input });
  const invoice = (k) => {
    const id = ok(run('create_document', { type: 'invoice', contactId: 'ct_1', currency: 'CHF', lines: [{ description: 'Montage', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' }], idempotencyKey: `d${k}` })).document.id;
    ok(run('issue_invoice', { invoiceId: id, idempotencyKey: `i${k}` }));
    return id;
  };
  const bank = store.db.prepare("SELECT id FROM account WHERE workspace_id = ? AND number = '1020'").get(workspaceId).id;
  const pay = (verb, documentId, k) => run(verb, { direction: 'incoming', date: '2026-12-14', amountMinor: 10810, currency: 'CHF', bankAccountId: bank, counterpartyId: 'ct_1', allocations: [{ documentId, amountMinor: 10810 }], ...(verb === 'record_payment' ? { intent: 'post_payment', idempotencyKey: k } : {}) });
  return { run, store, invoice, pay };
}

test('a payment on a cancelled invoice names the cancellation, in the preview and the booking, and books nothing', () => {
  const b = book();
  const id = b.invoice(1);
  ok(b.run('transition_document', { documentId: id, to: 'cancelled', idempotencyKey: 'c1' }));
  const entries = () => b.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry').get().n;
  const before = entries();
  const preview = ok(b.pay('preview_payment', id));
  assert.deepEqual([preview.error.code, preview.error.documentId, preview.error.number, preview.error.status], ['document_cancelled', id, 'R-2026-0001', 'cancelled']);
  const refused = b.pay('record_payment', id, 'p1');
  assert.deepEqual([refused.ok, refused.error, refused.number, refused.status], [false, 'document_cancelled', 'R-2026-0001', 'cancelled']);
  assert.equal(entries(), before);
});

test('a paid invoice is still named as settled', () => {
  const b = book();
  const id = b.invoice(1);
  ok(b.pay('record_payment', id, 'p1'));
  const again = b.pay('record_payment', id, 'p2');
  assert.deepEqual([again.ok, again.error], [false, 'document_already_settled']);
});
