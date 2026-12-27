// @ts-nocheck
/**
 * D00 G1 re-cut (19.12.2026, `docs/planning/critics/g1-recut-design-1912.md`, v2 wins): a priced unit is a triple
 * `{ unit, num, den }`, and a line's stamp is fixed.
 *
 *  - v2 rule 7: an existing line whose unit the item prices BY NAME (a price row in that unit) after the factor changed
 *    is blocked `unit_factor_changed`; a stock-only price is the stock price times the STAMPED factor.
 *  - v2 point 4: the re-stamp is an explicit, audited action on the apply (`restamp: [position]`).
 *  - v2 point 5: the hint's version hashes the triple.
 *  - v2 point 3: a factor sent in JSON is kept only when it equals the stored stamp or the live factor.
 *  - v2 point 8: a Serie line holding only a label runs in `template` mode, and `item_current` stamps the live factor.
 *  - the writer: a price for another triple is refused at the one line writer, whatever path hands it in.
 * Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book } from '../sales/so-w0-support.mjs';
import { updateLinePrice, unitPriceFor, UnitStampMissing } from '../../dist/core/sales/lineWriter.js';
import { decideLines, decisionOf, storedDocumentLine } from '../../dist/core/sales/lineDecision.js';

function world({ boxRow = false } = {}) {
  const w = book({ name: 'Getränke Probe GmbH' });
  const set = (key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key(`set-${key}`) });
  set('items.units', 'on');
  set('masterdata.drafts', 'hint');
  const itemId = w.must('create_item', { name: 'Mineral 1 l', defaultUnitPriceMinor: 100, defaultTaxCode: 'UST81', unit: 'piece', idempotencyKey: 'i' }).item.id;
  w.must('item_unit_set', { itemId, unit: 'box', num: 12, den: 1, idempotencyKey: 'u' });
  if (boxRow) {
    const pl = w.must('price_lists_upsert', { name: 'Kundenliste', contactId: w.contactId, idempotencyKey: 'pl' }).priceList.id;
    w.must('price_lists_set_price', { priceListId: pl, itemId, priceMinor: 1100, validFrom: '2026-01-01', unit: 'box', idempotencyKey: 'row-box' });
  }
  const today = String(w.ctx.clock.now()).slice(0, 10);
  return { ...w, set, itemId, today };
}

function draft(w, lines) {
  const doc = w.must('create_document', { type: 'invoice', contactId: w.contactId, currency: 'CHF', lines, idempotencyKey: w.key('doc') });
  return doc.document?.id ?? doc.documentId;
}
const line = (w, id) =>
  ({ ...w.store.db.prepare('SELECT id, unit, unit_num AS unitNum, unit_den AS unitDen, unit_price_minor AS price, line_total_minor AS total FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position').get(w.workspaceId, id) });
const changeFactor = (w, num) => w.must('item_unit_set', { itemId: w.itemId, unit: 'box', num, den: 1, reason: 'neue Kiste', idempotencyKey: w.key('f') });

test('rule 7: a price row in the stamped unit after a factor change blocks the line unit_factor_changed, with a re-stamp offer', () => {
  const w = world({ boxRow: true });
  const id = draft(w, [{ itemId: w.itemId, quantityMilli: 2000, unit: 'box', fillFromItem: true }]);
  assert.deepEqual({ ...line(w, id), id: undefined }, { id: undefined, unit: 'box', unitNum: 12, unitDen: 1, price: 1100, total: 2200 });
  changeFactor(w, 10);
  const hint = w.must('document_item_changes', { documentId: id });
  assert.equal(hint.changes.length, 1, JSON.stringify(hint.changes));
  const c = hint.changes[0];
  assert.equal(c.blocked, 'unit_factor_changed');
  assert.equal(c.to, null);
  assert.deepEqual(c.restamp, { unit: 'box', unitNum: 10, unitDen: 1, priceMinor: 1100 });
  // A take without the re-stamp choice is refused; nothing is written.
  assert.equal(w.run('document_item_changes_apply', { documentId: id, version: hint.version, idempotencyKey: 'ap' }).error, 'unit_factor_changed');
  assert.equal(line(w, id).unitNum, 12);
  // The resolver itself refuses the stale triple by name.
  assert.equal(w.run('price_resolve', { contactId: w.contactId, itemId: w.itemId, unit: 'box', unitNum: 12, unitDen: 1 }).error, 'unit_factor_changed');
});

test('point 4: the re-stamp takes the live factor and its price in one audited write', () => {
  const w = world({ boxRow: true });
  const id = draft(w, [{ itemId: w.itemId, quantityMilli: 2000, unit: 'box', fillFromItem: true }]);
  changeFactor(w, 10);
  const hint = w.must('document_item_changes', { documentId: id });
  const auditBefore = w.store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ? AND entity_kind = 'document_line'").get(w.workspaceId).n;
  const r = w.must('document_item_changes_apply', { documentId: id, version: hint.version, restamp: [1], idempotencyKey: 'rs' });
  assert.deepEqual(r.restamped, [{ lineId: hint.changes[0].lineId, position: 1, unit: 'box', unitNum: 10, unitDen: 1, from: hint.changes[0].from, to: 1100 }]);
  assert.equal(r.restamped[0].lineId, w.must('get_document', { documentId: id }).lines[0].id, 'the re-stamp names the stored line');
  const after = line(w, id);
  assert.deepEqual({ unit: after.unit, unitNum: after.unitNum, price: after.price, total: after.total }, { unit: 'box', unitNum: 10, price: 1100, total: 2200 });
  const audit = w.store.db.prepare("SELECT action FROM audit_log WHERE workspace_id = ? AND entity_kind = 'document_line' ORDER BY rowid").all(w.workspaceId);
  assert.equal(audit.length, auditBefore + 1);
  assert.match(audit.at(-1).action, /^restamp: box 12\/1 -> 10\/1/);
  // Nothing left to hint; a replay answers the first result.
  assert.equal(w.must('document_item_changes', { documentId: id }).changes.length, 0);
  assert.deepEqual(w.must('document_item_changes_apply', { documentId: id, version: hint.version, restamp: [1], idempotencyKey: 'rs' }).restamped, r.restamped);
  // A line that is not blocked cannot be re-stamped.
  const v = w.must('document_item_changes', { documentId: id }).version;
  assert.equal(w.run('document_item_changes_apply', { documentId: id, version: v, restamp: [1], idempotencyKey: 'rs2' }).error, 'invalid_input');
});

test('rule 7: a stock-only price is the stock price times the STAMPED factor; the stamp stays', () => {
  const w = world();
  const id = draft(w, [{ itemId: w.itemId, quantityMilli: 2000, unit: 'box', fillFromItem: true }]);
  changeFactor(w, 10);
  w.must('update_item', { itemId: w.itemId, patch: { defaultUnitPriceMinor: 110 }, idempotencyKey: 'p' });
  const hint = w.must('document_item_changes', { documentId: id });
  assert.deepEqual(hint.changes.map((c) => ({ to: c.to, blocked: c.blocked })), [{ to: 1320, blocked: null }]);
  w.must('document_item_changes_apply', { documentId: id, version: hint.version, idempotencyKey: 'ap' });
  const after = line(w, id);
  assert.deepEqual({ unitNum: after.unitNum, price: after.price, total: after.total }, { unitNum: 12, price: 1320, total: 2640 });
});

test('point 5: a line stamped with another factor between read and take is draft_changed', () => {
  const w = world();
  const id = draft(w, [{ itemId: w.itemId, quantityMilli: 2000, unit: 'box', fillFromItem: true }]);
  w.must('update_item', { itemId: w.itemId, patch: { defaultUnitPriceMinor: 110 }, idempotencyKey: 'p' });
  const hint = w.must('document_item_changes', { documentId: id });
  // US-A10.31 (22.12.2026): the version is the draft's stored counter with a mark of the changes shown. The item's new
  // factor alone leaves the stamped line and its hinted price as they are; the write that stamps it is another version.
  changeFactor(w, 10);
  assert.equal(w.must('document_item_changes', { documentId: id }).version, hint.version);
  w.must('update_document', { documentId: id, patch: { lines: [{ itemId: w.itemId, quantityMilli: 2000, unit: 'box', fillFromItem: true }] }, idempotencyKey: 're' });
  assert.equal(w.run('document_item_changes_apply', { documentId: id, version: hint.version, idempotencyKey: 'ap2' }).error, 'draft_changed');
});

test('the writer: a price for the live factor never lands on a line stamped with the old one', () => {
  const w = world();
  const id = draft(w, [{ itemId: w.itemId, quantityMilli: 2000, unit: 'box', fillFromItem: true }]);
  changeFactor(w, 10);
  const lineId = line(w, id).id;
  // v4.4 (E4): the refill's decision is THE decider's B3 on the stored line (resolved for its stamp); the writer
  // compares the price's unit with that decision (guard 4).
  const decided = decideLines(w.ctx, [storedDocumentLine(w.ctx, lineId)], [{ id: lineId, itemId: w.itemId, fillFromItem: true }], { idKey: 'id', context: 'update' });
  assert.equal(decided.ok, true);
  const d = decisionOf(decided.lines[0]);
  assert.equal(d.kind, 'decided');
  assert.throws(() => updateLinePrice(w.ctx, lineId, d, unitPriceFor(1000, 'box', 10, 1), 'CHF'), (e) => e instanceof UnitStampMissing);
  assert.throws(() => updateLinePrice(w.ctx, lineId, d, unitPriceFor(100, 'piece', 1, 1), 'CHF'), (e) => e instanceof UnitStampMissing);
  // No decision, no refill write (units on).
  assert.throws(() => updateLinePrice(w.ctx, lineId, { kind: 'legacy' }, unitPriceFor(1300, 'box', 12, 1), 'CHF'), (e) => e instanceof UnitStampMissing);
  assert.equal(line(w, id).price, 1200);
  // The exact triple passes.
  assert.equal(updateLinePrice(w.ctx, lineId, d, unitPriceFor(1300, 'box', 12, 1), 'CHF'), 1);
  assert.equal(line(w, id).total, 2600);
});

test('point 3: a sent factor is kept only as stored or live; anything else is unit_factor_invalid', () => {
  const w = world();
  const live = w.run('create_document', { type: 'invoice', contactId: w.contactId, currency: 'CHF', lines: [{ itemId: w.itemId, quantityMilli: 2000, unit: 'box', unitNum: 12, unitDen: 1, unitPriceMinor: 1200, taxCode: 'UST81' }], idempotencyKey: 'live' });
  assert.equal(live.ok, true, JSON.stringify(live).slice(0, 200));
  const forged = w.run('create_document', { type: 'invoice', contactId: w.contactId, currency: 'CHF', lines: [{ itemId: w.itemId, quantityMilli: 2000, unit: 'box', unitNum: 1, unitDen: 1, unitPriceMinor: 1200, taxCode: 'UST81' }], idempotencyKey: 'forged' });
  assert.equal(forged.error, 'unit_factor_invalid');
  // The stored stamp after a factor change: resent as stored, it is kept (12), never re-stamped to 10.
  const id = live.document?.id ?? live.documentId;
  changeFactor(w, 10);
  const stored = line(w, id);
  const kept = w.run('update_document', { documentId: id, patch: { lines: [{ id: stored.id, itemId: w.itemId, quantityMilli: 2000, unit: 'box', unitNum: 12, unitDen: 1, unitPriceMinor: 1200, taxCode: 'UST81' }] }, idempotencyKey: 'keep' });
  assert.equal(kept.ok, true, JSON.stringify(kept).slice(0, 200));
  assert.equal(line(w, id).unitNum, 12);
  // v3.1 (lineMerge.ts): an update names the line by its id. D315 (22.12.2026): the save above kept it; an id that
  // names no line of the document is refused line_id_unknown, and a triple that is neither live nor that line's stored one is unit_factor_changed.
  assert.equal(w.run('update_document', { documentId: id, patch: { lines: [{ id: 'docline_weg', itemId: w.itemId, quantityMilli: 2000, unit: 'box', unitNum: 12, unitDen: 1, taxCode: 'UST81' }] }, idempotencyKey: 'stale' }).error, 'line_id_unknown');
  assert.equal(line(w, id).id, stored.id, 'the line kept its id');
  const other = w.run('update_document', { documentId: id, patch: { lines: [{ id: line(w, id).id, itemId: w.itemId, quantityMilli: 2000, unit: 'box', unitNum: 7, unitDen: 1, unitPriceMinor: 1200, taxCode: 'UST81' }] }, idempotencyKey: 'other' });
  assert.equal(other.error, 'unit_factor_changed');
  // The Serie: the same rule on a template line.
  const serie = w.run('create_recurring_schedule', { contactId: w.contactId, lines: [{ itemId: w.itemId, description: 'Mineral', quantityMilli: 2000, unit: 'box', unitNum: 3, unitDen: 1, unitPriceMinor: 1200, taxCode: 'UST81' }], interval: 'monthly', anchorDate: w.today, dueDays: 30, idempotencyKey: 's' });
  assert.equal(serie.error, 'unit_factor_invalid');
});

test('point 6: a NEW line is a fill and stamps the live factor', () => {
  const w = world();
  changeFactor(w, 10);
  const id = draft(w, [{ itemId: w.itemId, quantityMilli: 2000, unit: 'box', fillFromItem: true }]);
  const l = line(w, id);
  assert.deepEqual({ unitNum: l.unitNum, price: l.price }, { unitNum: 10, price: 1000 });
});

// v4.2 (N1, row L1) re-specified this probe: a STORED label stays STOCK with its label on every path, even once its code
// is a unit; only the audited re-stamp (E5) moves it. Before v4.2 item_current stamped the live factor (v2 point 8).
test('point 8: a label-only Serie line runs in template mode (keeps its stored price); item_current prices it in the stock unit, label kept (L1)', () => {
  for (const mode of ['template', 'item_current']) {
    const w = book({ name: 'Serie Probe GmbH' });
    const set = (key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key(`set-${key}`) });
    const itemId = w.must('create_item', { name: 'Mineral 1 l', defaultUnitPriceMinor: 100, defaultTaxCode: 'UST81', unit: 'piece', idempotencyKey: 'i' }).item.id;
    const today = String(w.ctx.clock.now()).slice(0, 10);
    // Saved with units off: "box" is a label with no factor.
    const s = w.must('create_recurring_schedule', { contactId: w.contactId, lines: [{ itemId, description: 'Mineral', quantityMilli: 2000, unit: 'box', unitPriceMinor: 1300, taxCode: 'UST81' }], interval: 'monthly', anchorDate: today, dueDays: 30, idempotencyKey: 's' });
    set('items.units', 'on');
    w.must('item_unit_set', { itemId, unit: 'box', num: 12, den: 1, idempotencyKey: 'u' });
    if (mode === 'item_current') set('recurring.item_price', 'item_current');
    w.run('run_due_recurring', {});
    const row = w.store.db
      .prepare(
        `SELECT l.outcome, l.error, dl.unit, dl.unit_num AS unitNum, dl.unit_price_minor AS price FROM recurring_run_log l
           LEFT JOIN document_line dl ON dl.workspace_id = l.workspace_id AND dl.document_id = l.document_id WHERE l.workspace_id = ? AND l.schedule_id = ?`,
      )
      .get(w.workspaceId, s.schedule.id);
    const expected = mode === 'template' ? { unit: 'box', unitNum: null, price: 1300 } : { unit: 'box', unitNum: null, price: 100 };
    assert.deepEqual({ unit: row.unit, unitNum: row.unitNum, price: row.price }, expected, `${mode}: ${JSON.stringify(row)}`);
  }
});
