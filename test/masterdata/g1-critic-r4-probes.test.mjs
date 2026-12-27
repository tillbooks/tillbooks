// @ts-nocheck
/**
 * G1 re-cut, non-author critic r4 (20.12.2026) probes. Each asserts the SOUND behaviour: a `not ok` is a finding.
 * Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book } from '../sales/so-w0-support.mjs';
import { resolvePriceDetailed } from '../../dist/core/sales/priceLists.js';

function world({ boxRow = false } = {}) {
  const w = book({ name: 'Getränke Vier GmbH' });
  const set = (key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key(`set-${key}`) });
  set('items.units', 'on');
  set('masterdata.drafts', 'hint');
  const itemId = w.must('create_item', { name: 'Mineral 1 l', defaultUnitPriceMinor: 100, defaultTaxCode: 'UST81', unit: 'piece', idempotencyKey: 'i' }).item.id;
  w.must('item_unit_set', { itemId, unit: 'box', num: 12, den: 1, idempotencyKey: 'u' });
  if (boxRow) {
    const pl = w.must('price_lists_upsert', { name: 'Kundenliste', contactId: w.contactId, idempotencyKey: 'pl' }).priceList.id;
    w.must('price_lists_set_price', { priceListId: pl, itemId, priceMinor: 1100, validFrom: '2026-01-01', unit: 'box', idempotencyKey: 'row-box' });
  }
  return { ...w, set, itemId };
}
const draft = (w, lines) => {
  const doc = w.must('create_document', { type: 'invoice', contactId: w.contactId, currency: 'CHF', lines, idempotencyKey: w.key('doc') });
  return doc.document?.id ?? doc.documentId;
};
const lines = (w, id) =>
  w.store.db
    .prepare('SELECT id, unit, unit_num AS unitNum, unit_den AS unitDen, unit_price_minor AS price, filled_price_minor AS filled, line_total_minor AS total FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position')
    .all(w.workspaceId, id)
    .map((r) => ({ ...r }));
const changeFactor = (w, num) => w.must('item_unit_set', { itemId: w.itemId, unit: 'box', num, den: 1, reason: 'neue Kiste', idempotencyKey: w.key('f') });
const safe = (f) => {
  try {
    return f();
  } catch (e) {
    return { ok: false, error: `THROWN ${e?.name}: ${String(e?.message).slice(0, 160)}` };
  }
};
/** A line is sound when its price is a price for its own stamp: stock 100 x num/den, or the 1100 box row at 12. */
const sound = (l, rowAt12 = false) => l.unitNum === null || l.price === (100 * l.unitNum) / l.unitDen || (rowAt12 && l.unitNum === 12 && l.price === 1100);

test('R4-P1 update_document resends a line with its stored (stale) stamp and no price: the price is for the stamp, or a clean refusal', () => {
  const w = world();
  const id = draft(w, [{ itemId: w.itemId, quantityMilli: 2000, unit: 'box', fillFromItem: true }]);
  const [l0] = lines(w, id);
  changeFactor(w, 10);
  const r = safe(() => w.run('update_document', { documentId: id, patch: { lines: [{ id: l0.id, itemId: w.itemId, quantityMilli: 2000, unit: 'box', unitNum: 12, unitDen: 1, taxCode: 'UST81' }] }, idempotencyKey: w.key('up') }));
  const [l1] = lines(w, id);
  console.log('R4-P1', JSON.stringify({ r: r.ok ? 'ok' : r.error, l1 }));
  assert.ok(!String(r.error ?? '').startsWith('THROWN'), `no throw: ${r.error}`);
  assert.ok(sound(l1), `line price fits its stamp: ${JSON.stringify(l1)}`);
});

test('R4-P2 the same resend when a box row exists: a clean refusal (no throw), the line unchanged or priced for its stamp', () => {
  const w = world({ boxRow: true });
  const id = draft(w, [{ itemId: w.itemId, quantityMilli: 2000, unit: 'box', fillFromItem: true }]);
  const [l0] = lines(w, id);
  changeFactor(w, 10);
  const r = safe(() => w.run('update_document', { documentId: id, patch: { lines: [{ id: l0.id, itemId: w.itemId, quantityMilli: 2000, unit: 'box', unitNum: 12, unitDen: 1, taxCode: 'UST81' }] }, idempotencyKey: w.key('up') }));
  const [l1] = lines(w, id);
  console.log('R4-P2', JSON.stringify({ r: r.ok ? 'ok' : r.error, l1 }));
  assert.ok(!String(r.error ?? '').startsWith('THROWN'), `no throw: ${r.error}`);
  assert.ok(sound(l1, true), `line price fits its stamp: ${JSON.stringify(l1)}`);
});

test('R4-P3 fillFromItem with a forged factor (7): refused, or the forged factor is not kept and the price fits', () => {
  const w = world();
  const id = draft(w, [{ itemId: w.itemId, quantityMilli: 2000, unit: 'box', fillFromItem: true }]);
  const [l0] = lines(w, id);
  const r = safe(() => w.run('update_document', { documentId: id, patch: { lines: [{ id: l0.id, itemId: w.itemId, quantityMilli: 2000, unit: 'box', unitNum: 7, unitDen: 1, fillFromItem: true }] }, idempotencyKey: w.key('up') }));
  const [l1] = lines(w, id);
  console.log('R4-P3', JSON.stringify({ r: r.ok ? 'ok' : r.error, l1 }));
  assert.ok(!String(r.error ?? '').startsWith('THROWN'), `no throw: ${r.error}`);
  assert.notEqual(l1.unitNum, 7, 'a forged factor is never stored');
  assert.ok(sound(l1), JSON.stringify(l1));
  const c = safe(() => w.run('create_document', { type: 'invoice', contactId: w.contactId, currency: 'CHF', lines: [{ itemId: w.itemId, quantityMilli: 1000, unit: 'box', unitNum: 7, unitDen: 1, fillFromItem: true }], idempotencyKey: w.key('c7') }));
  console.log('R4-P3b', JSON.stringify(c.ok ? lines(w, c.document?.id ?? c.documentId) : c.error));
  assert.ok(!String(c.error ?? '').startsWith('THROWN'), `no throw: ${c.error}`);
  if (c.ok) assert.notEqual(lines(w, c.document?.id ?? c.documentId)[0].unitNum, 7);
});

test('R4-P4 create_document and sales_order_create with a forged factor and a typed price: refused unit_factor_invalid, never stored', () => {
  const w = world();
  const c = safe(() => w.run('create_document', { type: 'invoice', contactId: w.contactId, currency: 'CHF', lines: [{ itemId: w.itemId, quantityMilli: 1000, unit: 'box', unitNum: 7, unitDen: 1, unitPriceMinor: 700, taxCode: 'UST81' }], idempotencyKey: w.key('c') }));
  console.log('R4-P4a', c.ok ? 'ok' : c.error);
  assert.equal(c.error, 'unit_factor_invalid');
  const so = safe(() => w.run('sales_order_create', { contactId: w.contactId, lines: [{ itemId: w.itemId, quantityMilli: 1000, unit: 'box', unitNum: 7, unitDen: 1, unitPriceMinor: 700, taxCode: 'UST81' }], idempotencyKey: w.key('so') }));
  const soLines = w.store.db.prepare('SELECT stamp_unit, unit_num, unit_den FROM so_line WHERE workspace_id = ?').all(w.workspaceId).map((r) => ({ ...r }));
  console.log('R4-P4b', JSON.stringify({ so: so.ok ? 'ok' : so.error, soLines }));
  assert.ok(!String(so.error ?? '').startsWith('THROWN'), `no throw: ${so.error}`);
  assert.ok(soLines.every((l) => l.unit_num !== 7), `a forged factor is never stored on so_line: ${JSON.stringify(soLines)}`);
});

test('R4-P5 re-stamp: written once, audited once, a replay answers the same, an issued document refuses', () => {
  const w = world({ boxRow: true });
  const id = draft(w, [{ itemId: w.itemId, quantityMilli: 2000, unit: 'box', fillFromItem: true }]);
  changeFactor(w, 10);
  const hint = w.must('document_item_changes', { documentId: id });
  const a1 = w.must('document_item_changes_apply', { documentId: id, version: hint.version, restamp: [1], positions: [], idempotencyKey: 'rs' });
  const a2 = safe(() => w.run('document_item_changes_apply', { documentId: id, version: hint.version, restamp: [1], positions: [], idempotencyKey: 'rs' }));
  const [l] = lines(w, id);
  const audits = w.store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ? AND action LIKE 'restamp:%'").get(w.workspaceId).n;
  console.log('R4-P5', JSON.stringify({ l, audits, same: JSON.stringify(a1) === JSON.stringify(a2) }));
  assert.deepEqual({ unit: l.unit, n: l.unitNum, d: l.unitDen, p: l.price, t: l.total }, { unit: 'box', n: 10, d: 1, p: 1100, t: 2200 });
  assert.equal(audits, 1);
  assert.equal(JSON.stringify(a1), JSON.stringify(a2));
  // Not blocked any more: a second re-stamp is refused.
  const h2 = w.must('document_item_changes', { documentId: id });
  assert.equal(safe(() => w.run('document_item_changes_apply', { documentId: id, version: h2.version, restamp: [1], idempotencyKey: 'rs2' })).error, 'invalid_input');
  // Issued: a fresh stale line on another draft, issued, then the re-stamp is refused and nothing moves.
  const id2 = draft(w, [{ itemId: w.itemId, quantityMilli: 1000, unit: 'box', fillFromItem: true }]);
  changeFactor(w, 8);
  const h3 = w.must('document_item_changes', { documentId: id2 });
  const iss = safe(() => w.run('issue_invoice', { documentId: id2, idempotencyKey: w.key('iss') }));
  const r3 = safe(() => w.run('document_item_changes_apply', { documentId: id2, version: h3.version, restamp: [1], idempotencyKey: 'rs3' }));
  console.log('R4-P5b', JSON.stringify({ iss: iss.ok ? 'ok' : iss.error, r3: r3.ok ? 'ok' : r3.error, l: lines(w, id2)[0] }));
  if (iss.ok) {
    assert.equal(r3.ok, false);
    assert.equal(lines(w, id2)[0].unitNum, 10);
  }
});

test('R4-P6 stock-only price after a factor change: the hint offers stock x STAMPED factor, the take writes it on the old stamp', () => {
  const w = world();
  const id = draft(w, [{ itemId: w.itemId, quantityMilli: 3000, unit: 'box', fillFromItem: true }]);
  changeFactor(w, 10);
  w.must('update_item', { itemId: w.itemId, patch: { defaultUnitPriceMinor: 111 }, idempotencyKey: w.key('p') });
  const hint = w.must('document_item_changes', { documentId: id });
  console.log('R4-P6', JSON.stringify(hint.changes));
  const c = hint.changes.find((x) => x.field === 'unitPriceMinor');
  assert.equal(c?.to, 1332, 'stock 111 x 12, rounded once');
  w.must('document_item_changes_apply', { documentId: id, version: hint.version, idempotencyKey: 'tk' });
  const [l] = lines(w, id);
  assert.deepEqual({ n: l.unitNum, p: l.price, t: l.total }, { n: 12, p: 1332, t: 3996 });
});

test('R4-P7 quantity break in stock units on a stale stamp: judged in pieces of the STAMPED factor', () => {
  const w = world();
  const pl = w.must('price_lists_upsert', { name: 'Staffel', contactId: w.contactId, idempotencyKey: 'pl' }).priceList.id;
  // 110 pieces and more: 90 per piece. 10 boxes of 12 = 120 pieces reach it; at the live 10, 100 pieces would not.
  const set = safe(() => w.run('price_lists_set_price', { priceListId: pl, itemId: w.itemId, priceMinor: 90, validFrom: '2026-01-01', minQtyMilli: 110000, idempotencyKey: 'brk' }));
  const base = safe(() => w.run('price_lists_set_price', { priceListId: pl, itemId: w.itemId, priceMinor: 100, validFrom: '2026-01-01', idempotencyKey: 'b0' }));
  console.log('R4-P7 setup', set.ok ? 'ok' : set.error, base.ok ? 'ok' : base.error);
  if (!set.ok) return;
  changeFactor(w, 10);
  const r = resolvePriceDetailed(w.ctx, { contactId: w.contactId, itemId: w.itemId, unit: 'box', unitNum: 12, unitDen: 1, quantityMilli: 10000 });
  console.log('R4-P7', JSON.stringify(r).slice(0, 300));
  assert.equal(r.priceMinor, 1080, '90 x 12 (120 pieces reach the 110 break)');
});

test('R4-P8 update_document resends an existing box line by id with its unit and price but no factor, after 12 -> 10: the stamp stays 12 (or a refusal)', () => {
  const w = world();
  const id = draft(w, [{ itemId: w.itemId, quantityMilli: 2000, unit: 'box', fillFromItem: true }]);
  const [l0] = lines(w, id);
  changeFactor(w, 10);
  const r = safe(() => w.run('update_document', { documentId: id, patch: { lines: [{ id: l0.id, itemId: w.itemId, description: 'Mineral 1 l', quantityMilli: 2000, unit: 'box', unitPriceMinor: l0.price, filledPriceMinor: l0.filled, taxCode: 'UST81' }] }, idempotencyKey: w.key('up') }));
  const [l1] = lines(w, id);
  console.log('R4-P8', JSON.stringify({ r: r.ok ? 'ok' : r.error, before: l0, after: l1 }));
  assert.ok(!String(r.error ?? '').startsWith('THROWN'), `no throw: ${r.error}`);
  if (r.ok) assert.deepEqual({ n: l1.unitNum, p: l1.price }, { n: 12, p: 1200 }, 'the price per box of 12 stays on a box of 12, never on a box of 10 without the audited re-stamp');
});

test('R4-P9 a Studio-shaped save (no id, no unit, the fill values echoed, buildLinePayload) of a filled box line keeps the box stamp', () => {
  const w = world();
  const id = draft(w, [{ itemId: w.itemId, quantityMilli: 2000, unit: 'box', fillFromItem: true }]);
  const [l0] = lines(w, id);
  const r = safe(() => w.run('update_document', { documentId: id, patch: { lines: [{ description: 'Mineral 1 l', quantityMilli: 2000, unitPriceMinor: l0.price, itemId: w.itemId, filledPriceMinor: l0.filled, filledTaxCode: 'UST81', taxCode: 'UST81' }] }, idempotencyKey: w.key('up') }));
  const [l1] = lines(w, id);
  console.log('R4-P9', JSON.stringify({ r: r.ok ? 'ok' : r.error, before: l0, after: l1 }));
  assert.ok(!String(r.error ?? '').startsWith('THROWN'), `no throw: ${r.error}`);
  if (r.ok) assert.deepEqual({ u: l1.unit, n: l1.unitNum, p: l1.price }, { u: 'box', n: 12, p: 1200 }, 'never 2 pieces at the box price');
});
