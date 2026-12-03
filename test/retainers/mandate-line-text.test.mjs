// @ts-nocheck
/**
 * D234 W0, B04 US-B04.9 (row use-mandate-text): the Mandat invoice reads customer words in the contact's
 * language ("Pauschale Juni 2026", "Forfait juin 2026"), never "Retainer", "Mandat" or a machine key like
 * "2026-06"; the over-cap line names its hours and its rate, and its value is the round-once sum (P2).
 * Synthetic book (Atelier Feldmann GmbH).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { w0World, mandat, approvedEntry, linesOf } from './w0-support.mjs';
import { feeLineText, periodLabel } from '../../dist/core/retainers/lineText.js';
import { entryValueMinor } from '../../dist/core/time/index.js';

test('period labels in the four languages, monthly and quarterly', () => {
  assert.equal(feeLineText('monthly', '2026-06', 'de-CH'), 'Pauschale Juni 2026');
  assert.equal(feeLineText('monthly', '2026-06', 'fr-CH'), 'Forfait juin 2026');
  assert.equal(feeLineText('monthly', '2026-03', 'it-CH'), 'Forfait marzo 2026');
  assert.equal(feeLineText('monthly', '2026-06', 'en'), 'Flat fee June 2026');
  assert.equal(feeLineText('quarterly', '2026-Q2', 'de-CH'), 'Pauschale 2. Quartal 2026');
  assert.equal(periodLabel('quarterly', '2026-Q1', 'fr-CH'), '1er trimestre 2026');
});

function generated(lang, tag) {
  const w = w0World({ tag, lang, rateMinor: 16000 });
  const id = mandat(w);
  approvedEntry(w, 285); // 4.75 h, 1 h included: 3.75 h over the cap
  const gen = w.call('retainer_generate_invoice', { retainerId: id, periodKey: '2026-06', idempotencyKey: `${tag}-g` });
  assert.equal(gen.ok, true, JSON.stringify(gen));
  const doc = w.store.db.prepare('SELECT notes FROM document WHERE id = ?').get(gen.invoiceId);
  return { w, gen, lines: linesOf(w, gen.invoiceId), notes: doc.notes };
}

test('de-CH: "Pauschale Juni 2026", the over-cap line names hours and rate, no machine text', () => {
  const { lines, notes, gen } = generated('de-CH', 'lt1');
  assert.equal(lines[0].description, 'Pauschale Juni 2026');
  assert.match(lines[1].description, /^Zusatzaufwand Juni 2026, 3.75 Std\. à CHF 160.00$/);
  for (const l of lines) assert.doesNotMatch(l.description, /Retainer|Mandat|2026-06/);
  assert.equal(notes ?? null, null, 'no "Retainer 2026-06" note');
  assert.equal(lines[1].quantity_milli, 1000);
  assert.equal(lines[1].unit_price_minor, entryValueMinor(225, 16000), 'the line value is the round-once value');
  assert.equal(lines[1].unit_price_minor, gen.overageValueRappen);
});

test('fr-CH: "Forfait juin 2026" and a French over-cap line', () => {
  const { lines } = generated('fr-CH', 'lt2');
  assert.equal(lines[0].description, 'Forfait juin 2026');
  assert.match(lines[1].description, /^Travail supplémentaire juin 2026, 3,75 h à CHF 160,00$/);
});
