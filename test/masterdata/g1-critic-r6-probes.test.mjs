// @ts-nocheck
/**
 * G1 re-cut v3.1, non-author critic r6 (20.12.2026) probes on the line VALIDATOR (`src/core/sales/lineMerge.ts`).
 * Each asserts the SOUND behaviour: a `not ok` is a finding. Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book } from '../sales/so-w0-support.mjs';

function world({ unitsOn = true } = {}) {
  const w = book({ name: 'Getränke Sechs AG' });
  const set = (key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key(`set-${key}-${value}`) });
  if (unitsOn) set('items.units', 'on');
  const itemId = w.must('create_item', { name: 'Mineral 1 l', defaultUnitPriceMinor: 100, defaultTaxCode: 'UST81', unit: 'piece', idempotencyKey: 'i' }).item.id;
  const units = () => w.must('item_unit_set', { itemId, unit: 'box', num: 12, den: 1, idempotencyKey: w.key('u') });
  if (unitsOn) units();
  return { ...w, set, itemId, units, today: String(w.ctx.clock.now()).slice(0, 10) };
}
const salesInBox = (w) => w.must('update_item', { itemId: w.itemId, patch: { unitSales: 'box' }, idempotencyKey: w.key('ui') });
const docLines = (w, id) =>
  w.store.db
    .prepare('SELECT id, unit, unit_num AS n, quantity_milli AS q, unit_price_minor AS p FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position')
    .all(w.workspaceId, id)
    .map((r) => ({ ...r }));
const tpl = (w, sid) => JSON.parse(w.store.db.prepare('SELECT lines_json FROM recurring_schedule WHERE workspace_id = ? AND id = ?').get(w.workspaceId, sid).lines_json);
const runLines = (w, sid) =>
  w.store.db
    .prepare('SELECT dl.unit, dl.unit_num AS n, dl.quantity_milli AS q, dl.unit_price_minor AS p FROM recurring_run_log l JOIN document_line dl ON dl.workspace_id = l.workspace_id AND dl.document_id = l.document_id WHERE l.workspace_id = ? AND l.schedule_id = ?')
    .all(w.workspaceId, sid)
    .map((r) => ({ ...r }));
// A piece line is sound at 100 with no box stamp; a box line at 1200 with n = 12.
const sound = (l) => (l.n === null || l.n === undefined ? l.p === 100 && l.unit !== 'box' : l.p === 100 * l.n);
const show = (tag, x) => console.log(tag, JSON.stringify(x));

test('R6-P1 update_document: a stock-unit line resent by its exact id with no unit stays a piece line at its piece price', () => {
  const w = world();
  const doc = w.must('create_document', { type: 'invoice', contactId: w.contactId, currency: 'CHF', lines: [{ itemId: w.itemId, unit: 'piece', quantityMilli: 5000, fillFromItem: true }], idempotencyKey: w.key('doc') });
  const id = doc.document?.id ?? doc.documentId;
  salesInBox(w);
  const [l0] = docLines(w, id);
  show('R6-P1 before', l0);
  const r = w.run('update_document', { documentId: id, patch: { lines: [{ id: l0.id, itemId: w.itemId, quantityMilli: 6000, taxCode: 'UST81' }] }, idempotencyKey: w.key('up') });
  const after = docLines(w, id);
  show('R6-P1 after', { r: r.ok ? 'ok' : r.error, after });
  if (r.ok) for (const l of after) assert.ok(sound(l), `price fits the stamp: ${JSON.stringify(l)}`);
});

test('R6-P2 quotes_update: the same stock-unit line resent by exact id with no unit stays a piece line', () => {
  const w = world();
  const q = w.must('quotes_create', { contactId: w.contactId, currency: 'CHF', lines: [{ itemId: w.itemId, unit: 'piece', quantityMilli: 5000, fillFromItem: true }], idempotencyKey: w.key('q') });
  const quoteId = q.quote?.id ?? q.quoteId ?? q.document?.id;
  salesInBox(w);
  const [l0] = docLines(w, quoteId);
  const r = w.run('quotes_update', { quoteId, patch: { lines: [{ id: l0.id, itemId: w.itemId, quantityMilli: 6000, taxCode: 'UST81' }] }, idempotencyKey: w.key('qu') });
  const after = docLines(w, quoteId);
  show('R6-P2', { r: r.ok ? 'ok' : r.error, before: l0, after });
  if (r.ok) for (const l of after) assert.ok(sound(l), `price fits the stamp: ${JSON.stringify(l)}`);
});

test('R6-P3 sales_order_update (control): the stock-unit draft line resent by soLineId stays a piece line', () => {
  const w = world();
  const so = w.must('sales_order_create', { contactId: w.contactId, lines: [{ itemId: w.itemId, unit: 'piece', quantityMilli: 5000, fillFromItem: true }], idempotencyKey: w.key('so') });
  const orderId = so.salesOrder?.id ?? so.order?.id ?? so.id;
  salesInBox(w);
  const soLines = () => w.store.db.prepare('SELECT id, stamp_unit AS unit, unit_num AS n, qty AS q, unit_price_rappen AS p FROM so_line WHERE workspace_id = ? AND sales_order_id = ? ORDER BY sort').all(w.workspaceId, orderId).map((r) => ({ ...r }));
  const [l0] = soLines();
  const r = w.run('sales_order_update', { salesOrderId: orderId, lines: [{ soLineId: l0.id, itemId: w.itemId, quantityMilli: 6000 }], idempotencyKey: w.key('sou') });
  const after = soLines();
  show('R6-P3', { r: r.ok ? 'ok' : r.error, before: l0, after });
  if (r.ok) for (const l of after) assert.ok(sound(l), `price fits the stamp: ${JSON.stringify(l)}`);
});

test('R6-P4 update_recurring_schedule: a stock-unit template line resent as the Serie editor sends it (id, price, no unit) stays piece, and the run bills piece', () => {
  const w = world();
  const s = w.must('create_recurring_schedule', { contactId: w.contactId, lines: [{ itemId: w.itemId, description: 'Mineral', quantityMilli: 2000, unitPriceMinor: 100, taxCode: 'UST81' }], interval: 'monthly', anchorDate: w.today, dueDays: 30, idempotencyKey: 's' });
  const sid = s.schedule.id;
  salesInBox(w);
  const [t0] = tpl(w, sid);
  const r = w.run('update_recurring_schedule', { scheduleId: sid, patch: { lines: [{ id: t0.id, itemId: w.itemId, description: 'Mineral', quantityMilli: 3000, unitPriceMinor: 100, taxCode: 'UST81' }] }, idempotencyKey: w.key('ru') });
  const [t1] = tpl(w, sid);
  w.run('run_due_recurring', {});
  const inv = runLines(w, sid);
  show('R6-P4', { r: r.ok ? 'ok' : r.error, t0, t1, inv });
  assert.equal(r.ok, true, JSON.stringify(r));
  for (const l of inv) assert.ok(sound(l), `billed price fits the stamp: ${JSON.stringify(l)}`);
});

test('R6-P5 extra rule, false refusal: a Serie saved with units OFF (no template ids) cannot be saved by the Studio after units go on', () => {
  const w = world({ unitsOn: false });
  const line = { itemId: w.itemId, description: 'Mineral', quantityMilli: 2000, unitPriceMinor: 100, taxCode: 'UST81' };
  const s = w.must('create_recurring_schedule', { contactId: w.contactId, lines: [line], interval: 'monthly', anchorDate: w.today, dueDays: 30, idempotencyKey: 's' });
  const sid = s.schedule.id;
  const [t0] = tpl(w, sid);
  assert.equal('id' in t0, false, 'units off: no id minted (D278)');
  w.set('items.units', 'on');
  w.units();
  // CORRECTED by the r6 fixer (20.12.2026): the brief keeps the extra rule (a price with no unit on an item sold in
  // several units is refused, R4-P9, R5-P1/P4/P5) and fixes F2 by letting a client name the stock unit at 1/1 and by
  // making the Serie editor send that triple for a line with no unit and no stamp (`Recurring.tsx`, `lineUnitTriple`).
  // The probe sent the bare payload the editor sent BEFORE the fix; it now sends what the editor sends, and checks
  // that the bare payload is still refused (the extra rule held, not widened).
  const bare = w.run('update_recurring_schedule', { scheduleId: sid, patch: { lines: [line] }, idempotencyKey: w.key('bare') });
  assert.equal(bare.error, 'unit_factor_required', `the bare price stays refused: ${JSON.stringify(bare).slice(0, 300)}`);
  const r = w.run('update_recurring_schedule', { scheduleId: sid, patch: { lines: [{ ...line, unit: 'piece', unitNum: 1, unitDen: 1 }] }, idempotencyKey: w.key('ru') });
  show('R6-P5', { r: r.ok ? 'ok' : r.error, detail: r.ok ? null : r.details ?? r.detail ?? null });
  assert.equal(r.ok, true, `the unchanged Serie saves: ${JSON.stringify(r).slice(0, 300)}`);
});

test('R6-P6 control: units off, a stale id is refused by update_document (A10 US-A10.31) and a Serie keeps no ids', () => {
  const w = world({ unitsOn: false });
  const doc = w.must('create_document', { type: 'invoice', contactId: w.contactId, currency: 'CHF', lines: [{ itemId: w.itemId, quantityMilli: 1000, unitPriceMinor: 100, taxCode: 'UST81' }], idempotencyKey: w.key('doc') });
  const id = doc.document?.id ?? doc.documentId;
  // Until 22.12.2026 the id passed as a new line. Since D315 ids are stable, so a stale one is a mistake with units off too.
  const r = w.run('update_document', { documentId: id, patch: { lines: [{ id: 'dl_stale_zzz', itemId: w.itemId, quantityMilli: 2000, unitPriceMinor: 100, taxCode: 'UST81' }] }, idempotencyKey: w.key('up') });
  assert.equal(r.error, 'line_id_unknown', JSON.stringify(r));
  const line = { itemId: w.itemId, description: 'Mineral', quantityMilli: 2000, unitPriceMinor: 100, taxCode: 'UST81' };
  const s = w.must('create_recurring_schedule', { contactId: w.contactId, lines: [line], interval: 'monthly', anchorDate: w.today, dueDays: 30, idempotencyKey: 's' });
  const u = w.run('update_recurring_schedule', { scheduleId: s.schedule.id, patch: { lines: [{ ...line, quantityMilli: 3000 }] }, idempotencyKey: w.key('ru') });
  assert.equal(u.ok, true, JSON.stringify(u));
  for (const t of tpl(w, s.schedule.id)) assert.equal('id' in t, false, 'no id minted with units off');
});

test('R6-P7 duplicate id: two payload lines naming one stored id do not both keep its old factor', () => {
  const w = world();
  const doc = w.must('create_document', { type: 'invoice', contactId: w.contactId, currency: 'CHF', lines: [{ itemId: w.itemId, unit: 'box', quantityMilli: 1000, fillFromItem: true }], idempotencyKey: w.key('doc') });
  const id = doc.document?.id ?? doc.documentId;
  w.must('item_unit_set', { itemId: w.itemId, unit: 'box', num: 10, den: 1, reason: 'neue Kiste', idempotencyKey: w.key('f') });
  const [l0] = docLines(w, id);
  const r = w.run('update_document', { documentId: id, patch: { lines: [{ id: l0.id, itemId: w.itemId, quantityMilli: 1000, taxCode: 'UST81' }, { id: l0.id, itemId: w.itemId, quantityMilli: 4000, taxCode: 'UST81' }] }, idempotencyKey: w.key('up') });
  const after = docLines(w, id);
  show('R6-P7', { r: r.ok ? 'ok' : r.error, after });
  const oldStamp = after.filter((l) => l.n === 12);
  assert.ok(!r.ok || oldStamp.length <= 1, `at most one line keeps the old factor: ${JSON.stringify(after)}`);
});
