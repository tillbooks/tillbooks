// Lot defect probes 6 and 7 (docs/ux/benchmarks/chargen-reference.md, 4.3 and 4.2). Each test states the RIGHT
// behaviour, so it is red until repaired, and prints what stands there today. Nothing is repaired here. Invented data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { lotBook, receive, say, confirmedOrder, lineRows } from './lot-defects-support.mjs';
import { getFileContent } from '../../dist/core/files/index.js';
import { orderWords, swissDate } from '../../dist/core/sales/orderTexts.js';
import { SETTINGS } from '../../dist/core/settings/registry.js';

const root = new URL('../../', import.meta.url);

test('defect 6: the word before the last day on the delivery note can be chosen (a use-by day is no best-before day)', { todo: 'a choice for the owner (kind of day per item), see docs/planning/lane-rulings/lots-errors.md' }, (t) => {
  const { w, ...s } = lotBook('Frischkäse');
  const lot = w.must('lot_create', { itemId: s.itemId, number: 'FK-12', expiryDate: '2026-08-02', idempotencyKey: w.key('lot') }).lot;
  receive(w, s, lot.id, 5);
  const so = confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 2000, unitPriceMinor: 5000, taxCode: 'UST81' }]);
  const [line] = lineRows(w, so);
  const note = w.must('delivery_note_create', { salesOrderId: so, locationId: s.locationId, lines: [{ soLineId: line.id, quantityMilli: 2000, lotId: lot.id }], idempotencyKey: w.key('dn') });
  w.must('delivery_note_issue', { deliveryNoteId: note.deliveryNote.id, idempotencyKey: w.key('dni') });
  const r = w.must('delivery_note_render', { deliveryNoteId: note.deliveryNote.id, idempotencyKey: w.key('rd') });
  const pdf = Buffer.from(getFileContent(w.ctx, { fileId: r.artifactDocumentId }).contentBase64, 'base64').toString('latin1');
  const printed = /\(Charge [^)]*\)/.exec(pdf)?.[0] ?? '(nothing found)';
  say(t, 'printed on the note', printed);
  const words = Object.fromEntries(['de-CH', 'fr-CH', 'it-CH', 'en'].map((lang) => [lang, orderWords(lang).bestBefore]));
  say(t, 'a day that does not exist, swissDate(2026-02-30) and swissDate(31.12.2026)', [swissDate('2026-02-30'), swissDate('31.12.2026')]);
  say(t, 'the word per language', words);
  const lotColumns = w.store.db.prepare('PRAGMA table_info(lot)').all().map((c) => c.name);
  say(t, 'columns of lot', lotColumns);
  const keys = SETTINGS.map((x) => x.key).filter((k) => /expiry|best_before|use_by|haltbar|last_day|day_kind|date_kind/i.test(k));
  say(t, 'settings that could carry the choice', keys);
  const choice = lotColumns.some((c) => /kind|type/.test(c) && /expiry|day|date/.test(c)) || keys.some((k) => /word|kind|label|best_before|use_by/.test(k));
  assert.ok(choice, `every last day prints as «${printed}»: neither the lot nor a setting says what kind of day it is`);
});

test('defect 7: the form for a movement booked by hand offers the lots of the item, it does not want the internal id typed', (t) => {
  const src = readFileSync(new URL('app/src/surfaces/InventoryMovements/InventoryMovements.tsx', root), 'utf8');
  const lines = src.split('\n');
  const at = lines.findIndex((l) => l.includes('id="im-lot"'));
  say(t, `InventoryMovements.tsx:${at + 1}`, lines[at].trim());
  const sent = lines.findIndex((l) => l.includes('lotId: moveDraft.lotId'));
  say(t, `InventoryMovements.tsx:${sent + 1}`, lines[sent].trim());
  const transfer = lines.findIndex((l) => l.includes('id="im-tlot"'));
  say(t, `the transfer form beside it, InventoryMovements.tsx:${transfer}`, lines[transfer - 1].trim());
  assert.ok(!/<input[^>]*id="im-lot"/.test(lines[at]), 'the lot of a movement is a free text input whose text goes to inventory_move as lotId');
});

test('defect 7, engine side: inventory_move answers the lot number a person knows with not_found', (t) => {
  const { w, ...s } = lotBook();
  const lot = w.must('lot_create', { itemId: s.itemId, number: 'K-2026-07', idempotencyKey: w.key('lot') }).lot;
  const typed = w.run('inventory_move', { itemId: s.itemId, locationId: s.locationId, lotId: 'K-2026-07', qty: 5, movementType: 'receipt', effectiveDate: '2026-07-16', idempotencyKey: w.key('mv') });
  say(t, 'lotId: "K-2026-07" (the number on the label)', typed);
  const internal = w.run('inventory_move', { itemId: s.itemId, locationId: s.locationId, lotId: lot.id, qty: 5, movementType: 'receipt', effectiveDate: '2026-07-16', idempotencyKey: w.key('mv') });
  say(t, `lotId: "${lot.id}" (the internal id)`, { ok: internal.ok });
  // The engine is right to take ids only; this shows what the person at the form gets for the number on the label.
  assert.equal(typed.ok, false);
  assert.equal(internal.ok, true);
});
