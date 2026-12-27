// US-J01.17: the delivery note words the last day of a lot by the kind the lot's record carries. Before the repair it
// printed the best-before word for every lot, so the paper of a use-by lot said something its record contradicts. The
// words are those of the food labelling ordinance (LIV, SR 817.022.16, Anhang 8 Ziff. 2.1, consolidation of 1 July 2025):
// «zu verbrauchen bis», «à consommer jusqu'au», «da consumare entro»; `use by` in English, which the ordinance does not
// have. The test reads the rendered PDF. Invented data only (Atelier Feldmann GmbH, Kräutersalbe). The book's day is 16.07.2026.

import test from 'node:test';
import assert from 'node:assert/strict';

import { lotBook, receive, confirmedOrder, lineRows } from './lot-defects-support.mjs';
import { getFileContent } from '../../dist/core/files/index.js';
import { orderWords } from '../../dist/core/sales/orderTexts.js';

/** The four languages a slip is printed in: the lot word, the use-by word, the best-before word printed until now. */
const WORDS = {
  'de-CH': ['Charge', 'zu verbrauchen bis', 'haltbar bis'],
  'fr-CH': ['Lot', "à consommer jusqu'au", 'à utiliser de préférence avant le'],
  'it-CH': ['Lotto', 'da consumare entro', 'da utilizzare preferibilmente entro il'],
  en: ['Lot', 'use by', 'best before'],
};

/** What the rendered slip of one unit of `lotId` says in the brackets after the item. */
function printed(w, s, lotId) {
  const so = confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 1000, unitPriceMinor: 5000, taxCode: 'UST81' }]);
  const [line] = lineRows(w, so);
  const note = w.must('delivery_note_create', { salesOrderId: so, locationId: s.locationId, lines: [{ soLineId: line.id, quantityMilli: 1000, lotId }], idempotencyKey: w.key('dn') });
  w.must('delivery_note_issue', { deliveryNoteId: note.deliveryNote.id, idempotencyKey: w.key('dni') });
  const r = w.must('delivery_note_render', { deliveryNoteId: note.deliveryNote.id, idempotencyKey: w.key('rd') });
  const pdf = Buffer.from(getFileContent(w.ctx, { fileId: r.artifactDocumentId }).contentBase64, 'base64').toString('latin1');
  const inBrackets = /\(((?:Charge|Lot|Lotto) [A-Z]+[^)\\]*)/.exec(pdf.replace(/\\\(/g, '('));
  assert.ok(inBrackets, 'the slip names the lot');
  return inBrackets[1];
}

test('the words: one per language for a use-by day, beside the best-before word that stays as it was', () => {
  for (const [locale, [lot, useBy, bestBefore]] of Object.entries(WORDS)) {
    const w = orderWords(locale);
    assert.deepEqual([w.lot, w.useBy, w.bestBefore], [lot, useBy, bestBefore], locale);
  }
});

for (const [locale, [lotWord, useBy, bestBefore]] of Object.entries(WORDS)) {
  test(`${locale}: a use-by lot prints the use-by word, every other lot prints what it printed before`, () => {
    const { w, ...s } = lotBook();
    w.store.db.prepare('UPDATE contact SET lang = ? WHERE workspace_id = ? AND id = ?').run(locale, w.workspaceId, w.contactId);
    const make = (number, more = {}) => {
      const lot = w.must('lot_create', { itemId: s.itemId, number, expiryDate: '2027-01-31', ...more, idempotencyKey: w.key('lot') }).lot;
      receive(w, s, lot.id, 5);
      return lot;
    };
    // A default book: no kind named, the setting at its default.
    const plain = make('MHD');
    assert.equal(plain.dayKind, 'best_before');
    assert.equal(printed(w, s, plain.id), `${lotWord} MHD, ${bestBefore} 31.01.2027`, 'a lot with no kind named, in a default book, prints exactly as before');
    // The lot names its own kind.
    const own = make('VD', { dayKind: 'use_by', bestBeforeDate: '2027-01-15' });
    assert.equal(printed(w, s, own.id), `${lotWord} VD, ${useBy} 31.01.2027`, 'the last day of a use-by lot under the use-by word; the day is the last day, never the second day');
    // The lot took its kind from the setting when it was made.
    w.must('settings_set', { key: 'inventory.lot.day_kind', value: 'use_by', idempotencyKey: w.key('set') });
    const bySetting = make('VS');
    assert.equal(bySetting.dayKind, 'use_by');
    assert.equal(printed(w, s, bySetting.id), `${lotWord} VS, ${useBy} 31.01.2027`);
    // What the paper says is what the record says: a lot from before the choice (no kind stored) reads best-before on
    // both, whatever the setting says by now; a lot that names best-before keeps it.
    w.store.db.prepare('UPDATE lot SET day_kind = NULL WHERE workspace_id = ? AND id = ?').run(w.workspaceId, plain.id);
    assert.equal(w.must('lot_get', { lotId: plain.id }).lot.dayKind, 'best_before');
    assert.equal(printed(w, s, plain.id), `${lotWord} MHD, ${bestBefore} 31.01.2027`);
    const named = make('MB', { dayKind: 'best_before' });
    assert.equal(printed(w, s, named.id), `${lotWord} MB, ${bestBefore} 31.01.2027`);
    // A changed kind changes the next paper; a use-by lot without a last day prints no word at all.
    w.must('lot_update', { lotId: own.id, patch: { dayKind: 'best_before', bestBeforeDate: null }, idempotencyKey: w.key('up') });
    assert.equal(printed(w, s, own.id), `${lotWord} VD, ${bestBefore} 31.01.2027`);
    const noDay = w.must('lot_create', { itemId: s.itemId, number: 'OT', dayKind: 'use_by', idempotencyKey: w.key('lot') }).lot;
    receive(w, s, noDay.id, 5);
    assert.equal(printed(w, s, noDay.id), `${lotWord} OT`);
  });
}

test('a stored last day that is no day prints no word and no day, on a use-by lot too', () => {
  const { w, ...s } = lotBook();
  w.must('settings_set', { key: 'stock.expired_lot', value: 'warn', idempotencyKey: w.key('set') });
  const lot = w.must('lot_create', { itemId: s.itemId, number: 'ALT', dayKind: 'use_by', expiryDate: '2027-01-31', idempotencyKey: w.key('lot') }).lot;
  receive(w, s, lot.id, 5);
  w.store.db.prepare("UPDATE lot SET expiry_date = '31.01.2027' WHERE workspace_id = ? AND id = ?").run(w.workspaceId, lot.id);
  assert.equal(printed(w, s, lot.id), 'Charge ALT');
});
