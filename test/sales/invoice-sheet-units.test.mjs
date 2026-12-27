// @ts-nocheck
// The unit beside a quantity on paper: TILL's own units print as a word in the language of the document, never as their
// code; a unit a company named itself prints as it is written. All data invented.
import test from 'node:test';
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { makeContext } from '../../dist/core/context.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { createWorkspace, setCreditorProfile } from '../../dist/core/setup/index.js';
import { seedTaxCodes } from '../../dist/core/vat/index.js';
import { ITEM_UNITS, createCreditNote, createDocument, issueInvoice } from '../../dist/core/sales/index.js';
import { documentSheet, documentSnapshotOf } from '../../dist/core/sales/issuedArtifacts.js';

const AT = '2026-12-22T09:00:00.000Z';
const ok = (r) => (assert.equal(r.ok, true, JSON.stringify(r)), r);

function book(lang) {
  const clock = fixedClock(AT);
  const ids = sequenceIdGen();
  const store = new SqliteStore({ clock });
  const workspaceId = createWorkspace({ store, clock, ids }, { name: 'Atelier Feldmann GmbH' }).workspaceId;
  const ctx = makeContext(store, { workspaceId, actor: 'user_1', clock, ids });
  seedTaxCodes(ctx);
  store.db.prepare("UPDATE workspace SET vat_method = 'effektiv', vat_accounting = 'soll', vat_registered = 1, mwst_no = 'CHE-123.456.788 MWST', posting_auto_issue = 1 WHERE id = ?").run(workspaceId);
  setCreditorProfile(ctx, { creditorName: 'Atelier Feldmann GmbH', address: { street: 'Wiesenweg', buildingNo: '12', zip: '8400', town: 'Winterthur', country: 'CH' }, qrIban: 'CH4431999123000889012' });
  store.db
    .prepare(
      `INSERT INTO contact (id, workspace_id, party_role, name, address_street, address_house_no, address_zip, address_city, address_country, default_currency, payment_terms_days, lang, created_at)
       VALUES ('ct_1', ?, 'customer', 'Müller & Söhne AG', 'Musterstrasse', '5', '8000', 'Zürich', 'CH', 'CHF', 30, ?, ?)`,
    )
    .run(workspaceId, lang, AT);
  for (const unit of [...ITEM_UNITS, 'Palette']) store.db.prepare('INSERT INTO item (id, workspace_id, name, unit, created_at) VALUES (?, ?, ?, ?, ?)').run(`it_${unit}`, workspaceId, unit, unit, AT);
  return { ctx, db: store.db };
}
const line = (unit, quantityMilli) => ({ itemId: `it_${unit}`, description: 'Position', quantityMilli, unitPriceMinor: 1000, taxCode: 'UST81' });
const unitsOn = (b, documentId) => ok(documentSheet(b.ctx, { documentId })).pages.flatMap((p) => p.ops).filter((o) => o.op === 'text' && o.ref?.field === 'unit').map((o) => o.text);
const draft = (b, lines) => ok(createDocument(b.ctx, { type: 'invoice', contactId: 'ct_1', currency: 'CHF', lines })).document.id;

/** In the order of ITEM_UNITS: piece, hour, day, kg, g, l, m, m2, m3, flat, then a unit of the company's own. */
const TWO = {
  'de-CH': ['Stk', 'Std', 'Tage', 'kg', 'g', 'l', 'm', 'm²', 'm³', 'pauschal', 'Palette'],
  'fr-CH': ['pces', 'h', 'jours', 'kg', 'g', 'l', 'm', 'm²', 'm³', 'forfait', 'Palette'],
  'it-CH': ['pz', 'h', 'giorni', 'kg', 'g', 'l', 'm', 'm²', 'm³', 'forfait', 'Palette'],
  en: ['pcs', 'h', 'days', 'kg', 'g', 'l', 'm', 'm²', 'm³', 'flat rate', 'Palette'],
};
const DAYS = { 'de-CH': ['Tage', 'Tag', 'Tage'], 'fr-CH': ['jour', 'jour', 'jour'], 'it-CH': ['giorni', 'giorno', 'giorni'], en: ['days', 'day', 'days'] };

for (const [lang, words] of Object.entries(TWO)) {
  test(`${lang}: every unit TILL ships is a word of the document's language, on the draft, the invoice and its Gutschrift`, () => {
    const b = book(lang);
    const id = draft(b, [...ITEM_UNITS, 'Palette'].map((u) => line(u, 2000)));
    assert.deepEqual(unitsOn(b, id).join(' '), words.join(' '), 'draft');
    ok(issueInvoice(b.ctx, { invoiceId: id }));
    assert.deepEqual(unitsOn(b, id).join(' '), words.join(' '), 'issued');
    assert.equal(documentSnapshotOf(b.ctx, id).lines[0].unit, 'piece', 'the snapshot keeps the code, the paper the word');
    const credit = ok(createCreditNote(b.ctx, { fromInvoiceId: id, idempotencyKey: 'c' })).document.id;
    assert.deepEqual(unitsOn(b, credit).join(' '), words.join(' '), 'Gutschrift');
  });
  test(`${lang}: half a day, one day, one and a half`, () => {
    const b = book(lang);
    assert.deepEqual(unitsOn(b, draft(b, [500, 1000, 1500].map((q) => line('day', q)))), DAYS[lang]);
  });
}
