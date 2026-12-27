// @ts-nocheck
/**
 * Non-author critic probes, round 2, for D00 G1 (units and prices), 19.12.2026. Each test asserts the SPEC's
 * behaviour (R1: a line keeps its unit and factor; every copier carries them); a failing test is a finding
 * (docs/planning/critics/g1-code-critic-r2-1912.md). SYNTHETIC BY CONSTRUCTION: invented book, names, amounts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book } from '../sales/so-w0-support.mjs';

function world() {
  const w = book({ name: 'Probe Handel GmbH' });
  const set = (key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key(`set-${key}`) });
  const today = String(w.ctx.clock.now()).slice(0, 10);
  return { ...w, set, today };
}

function boxItem(w) {
  const itemId = w.must('create_item', { name: 'Mineral 1 l', defaultUnitPriceMinor: 100, defaultTaxCode: 'UST81', unit: 'piece', idempotencyKey: 'i' }).item.id;
  w.must('item_unit_set', { itemId, unit: 'box', num: 12, den: 1, idempotencyKey: 'u' });
  return itemId;
}

function serie(w, lines, extra = {}) {
  const r = w.run('create_recurring_schedule', { contactId: w.contactId, lines, interval: 'monthly', anchorDate: w.today, dueDays: 30, idempotencyKey: 's', ...extra });
  assert.equal(r.ok, true, `serie: ${JSON.stringify(r)}`);
  return r.schedule.id;
}

function generated(w, scheduleId) {
  const tick = w.run('run_due_recurring', {});
  const rows = w.store.db
    .prepare(
      `SELECT l.outcome, l.document_id, dl.unit AS unit, dl.unit_num AS unitNum, dl.unit_den AS unitDen, dl.quantity_milli AS qty,
              dl.unit_price_minor AS price, dl.line_total_minor AS total
         FROM recurring_run_log l LEFT JOIN document_line dl ON dl.workspace_id = l.workspace_id AND dl.document_id = l.document_id
        WHERE l.workspace_id = ? AND l.schedule_id = ?`,
    )
    .all(w.workspaceId, scheduleId)
    .map((r) => ({ ...r }));
  return { tick: JSON.stringify(tick).slice(0, 300), rows };
}

const BOX_LINE = (itemId) => ({ itemId, description: 'Mineral', quantityMilli: 2000, unit: 'box', unitPriceMinor: 1200, taxCode: 'UST81' });

test('R2-P1 Serie under recurring.item_price = item_current: a box line bills 2 boxes at the box price', () => {
  const w = world();
  w.set('items.units', 'on');
  w.set('recurring.item_price', 'item_current');
  const itemId = boxItem(w);
  const s = serie(w, [BOX_LINE(itemId)]);
  const g = generated(w, s);
  console.log('R2P1', JSON.stringify(g));
  assert.equal(g.rows[0]?.total, 2400, 'the run bills 2 boxes x 12.00 (not 2 x the piece price)');
  assert.equal(g.rows[0]?.unit, 'box');
});

test('R2-P2 Serie at the template price: the generated invoice line keeps the box unit and its factor', () => {
  const w = world();
  w.set('items.units', 'on');
  const itemId = boxItem(w);
  const s = serie(w, [BOX_LINE(itemId)]);
  const g = generated(w, s);
  console.log('R2P2', JSON.stringify(g));
  assert.deepEqual(
    { unit: g.rows[0]?.unit, unitNum: g.rows[0]?.unitNum, qty: g.rows[0]?.qty, price: g.rows[0]?.price },
    { unit: 'box', unitNum: 12, qty: 2000, price: 1200 },
    'R1: 2 boxes at 12.00 stay 2 boxes (24 pieces), never 2 pieces at the box price',
  );
});

test('R2-P3 a unit a Serie line uses is in use: removing it is refused, a factor change needs a reason', () => {
  const w = world();
  w.set('items.units', 'on');
  const itemId = boxItem(w);
  serie(w, [BOX_LINE(itemId)]);
  const factor = w.run('item_unit_set', { itemId, unit: 'box', num: 10, den: 1, idempotencyKey: 'f' });
  const removed = w.run('item_unit_set', { itemId, unit: 'box', remove: true, idempotencyKey: 'rm' });
  console.log('R2P3', JSON.stringify({ factor: { ok: factor.ok, error: factor.error }, removed: { ok: removed.ok, error: removed.error, removedRows: removed.removed } }));
  assert.equal(factor.error, 'reason_required', 'a factor change of a unit a Serie bills in needs a reason (US-D00.26)');
  assert.equal(removed.error, 'unit_in_use', 'a unit a Serie bills in is in use');
});

test('R2-P4 a Serie made from an invoice keeps the invoice line unit', () => {
  const w = world();
  w.set('items.units', 'on');
  const itemId = boxItem(w);
  const inv = w.must('create_document', { type: 'invoice', contactId: w.contactId, currency: 'CHF', lines: [{ itemId, quantityMilli: 2000, unit: 'box', fillFromItem: true }], idempotencyKey: 'ci' });
  const invoiceId = inv.document?.id ?? inv.documentId;
  const s = serie(w, undefined, { lines: undefined, contactId: undefined, templateDocumentId: invoiceId });
  const tpl = w.store.db.prepare('SELECT lines_json FROM recurring_schedule WHERE workspace_id = ? AND id = ?').get(w.workspaceId, s);
  const g = generated(w, s);
  console.log('R2P4', JSON.stringify({ template: tpl?.lines_json, g }));
  assert.equal(JSON.parse(tpl.lines_json)[0].unit, 'box', 'the template keeps the unit of the line it was made from');
  assert.equal(g.rows[0]?.unitNum, 12, 'the generated line bills boxes');
});

test('R2-P5 control (D278): every key off, a Serie line generates as on develop', () => {
  const w = world();
  const itemId = w.must('create_item', { name: 'Hosting', defaultUnitPriceMinor: 5000, defaultTaxCode: 'UST81', idempotencyKey: 'i' }).item.id;
  const s = serie(w, [{ itemId, description: 'Hosting', quantityMilli: 2000, unitPriceMinor: 1200, taxCode: 'UST81' }]);
  const g = generated(w, s);
  console.log('R2P5', JSON.stringify(g));
  assert.deepEqual({ unit: g.rows[0]?.unit, total: g.rows[0]?.total }, { unit: null, total: 2400 });
});
