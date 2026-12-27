// @ts-nocheck
/**
 * G1 non-author code critic r8 (20.12.2026) probes, on `claude/build-artikel-g1-v4` at `02127bb36`. Each probe asserts
 * the SOUND behaviour (design `docs/planning/critics/g1-recut-design-v4-2012.md` v4 to v4.4), so a `not ok` is a
 * finding. Synthetic data only: an invented item (1 piece = CHF 1.00, a box of 12), odd invented amounts, and the
 * support book's invented customer.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book } from '../sales/so-w0-support.mjs';

function world({ unitsOn = true } = {}) {
  const w = book({ name: 'Kiosk Achtzehn GmbH' });
  const set = (key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key(`set-${key}-${value}`) });
  if (unitsOn) set('items.units', 'on');
  const itemId = w.must('create_item', { name: 'Sirup 0.7 l', defaultUnitPriceMinor: 100, defaultTaxCode: 'UST81', unit: 'piece', idempotencyKey: 'i' }).item.id;
  if (unitsOn) w.must('item_unit_set', { itemId, unit: 'box', num: 12, den: 1, idempotencyKey: w.key('u') });
  return { ...w, set, itemId, today: String(w.ctx.clock.now()).slice(0, 10) };
}
const docLines = (w, id) =>
  w.store.db
    .prepare('SELECT id, unit, unit_num AS n, quantity_milli AS q, unit_price_minor AS p, line_total_minor AS t FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position')
    .all(w.workspaceId, id)
    .map((r) => ({ ...r }));
const soLines = (w, id) =>
  w.store.db
    .prepare('SELECT id, stamp_unit AS unit, unit_num AS n, qty AS q, unit_price_rappen AS p FROM so_line WHERE workspace_id = ? AND sales_order_id = ? ORDER BY sort')
    .all(w.workspaceId, id)
    .map((r) => ({ ...r }));
const schedRow = (w, sid) => w.store.db.prepare('SELECT lines_json, currency FROM recurring_schedule WHERE workspace_id = ? AND id = ?').get(w.workspaceId, sid);
const tpl = (w, sid) => JSON.parse(schedRow(w, sid).lines_json);
const show = (tag, x) => console.log(tag, JSON.stringify(x));
const docIdOf = (r) => r.document?.id ?? r.documentId;
const orderIdOf = (r) => r.salesOrder?.id ?? r.order?.id ?? r.id;
function generated(w, scheduleId) {
  let tick;
  try {
    tick = w.run('run_due_recurring', {});
  } catch (e) {
    tick = { threw: String(e).slice(0, 200) };
  }
  const rows = w.store.db
    .prepare(
      `SELECT l.outcome, l.error, dl.unit, dl.unit_num AS unitNum, dl.quantity_milli AS qty, dl.unit_price_minor AS price, dl.line_total_minor AS total
         FROM recurring_run_log l LEFT JOIN document_line dl ON dl.workspace_id = l.workspace_id AND dl.document_id = l.document_id
        WHERE l.workspace_id = ? AND l.schedule_id = ?`,
    )
    .all(w.workspaceId, scheduleId)
    .map((r) => ({ ...r }));
  return { tick: JSON.stringify(tick).slice(0, 300), rows };
}

// --- The price rule: never kept across a currency change (v4.1 m5) ------------------------------------------------

test('R8-P1 update_recurring_schedule: a currency change with an exact id and no price keeps no CHF figure as EUR (m5)', () => {
  const w = world();
  w.must('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.9377', asOf: '2026-01-01', idempotencyKey: w.key('fx') });
  const sid = w.must('create_recurring_schedule', { contactId: w.contactId, lines: [{ itemId: w.itemId, description: 'Sirup', unit: 'piece', unitNum: 1, unitDen: 1, quantityMilli: 3000, unitPriceMinor: 137, taxCode: 'UST81' }], interval: 'monthly', anchorDate: w.today, dueDays: 30, idempotencyKey: 's' }).schedule.id;
  const [t0] = tpl(w, sid);
  const r = w.run('update_recurring_schedule', { scheduleId: sid, patch: { currency: 'EUR', lines: [{ id: t0.id, itemId: w.itemId, description: 'Sirup', quantityMilli: 3000, taxCode: 'UST81' }] } });
  const row = schedRow(w, sid);
  const [t1] = JSON.parse(row.lines_json);
  show('R8-P1', { r: r.ok ? 'ok' : r.error, currency: row.currency, t0, t1 });
  assert.ok(!(r.ok && row.currency === 'EUR' && t1.unitPriceMinor === 137), `the CHF price 1.37 was kept as EUR 1.37: ${JSON.stringify(t1)}`);
});

test('R8-P1c (control) update_document: the same currency change with an exact id and no price keeps no CHF figure', () => {
  const w = world();
  w.must('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.9377', asOf: '2026-01-01', idempotencyKey: w.key('fx') });
  const id = docIdOf(w.must('create_document', { type: 'invoice', contactId: w.contactId, currency: 'CHF', lines: [{ itemId: w.itemId, unit: 'piece', unitNum: 1, unitDen: 1, quantityMilli: 3000, unitPriceMinor: 137, taxCode: 'UST81' }], idempotencyKey: w.key('doc') }));
  const [l0] = docLines(w, id);
  const r = w.run('update_document', { documentId: id, patch: { currency: 'EUR', lines: [{ id: l0.id, itemId: w.itemId, quantityMilli: 3000, taxCode: 'UST81' }] }, idempotencyKey: w.key('up') });
  const after = docLines(w, id);
  show('R8-P1c', { r: r.ok ? 'ok' : r.error, after });
  assert.ok(!(r.ok && after[0]?.p === 137), JSON.stringify(after));
});

// --- Units switched off after stamped lines exist (D278): a refill never changes what the quantity means ----------

test('R8-P2 Serie run under item_current, units switched off after a box line was stamped: 2 boxes never bill as 2 pieces', () => {
  const w = world();
  const sid = w.must('create_recurring_schedule', { contactId: w.contactId, lines: [{ itemId: w.itemId, description: 'Sirup', unit: 'box', unitNum: 12, unitDen: 1, quantityMilli: 2000, unitPriceMinor: 1200, taxCode: 'UST81' }], interval: 'monthly', anchorDate: w.today, dueDays: 30, idempotencyKey: 's' }).schedule.id;
  w.set('recurring.item_price', 'item_current');
  w.set('items.units', 'off');
  const g = generated(w, sid);
  show('R8-P2', g);
  const r = g.rows[0] ?? {};
  if (r.total !== null && r.total !== undefined) {
    assert.ok(!(r.qty === 2000 && r.price === 100), `2 boxes of 12 billed as 2 pieces at 1.00: ${JSON.stringify(r)}`);
  }
});

test('R8-P2t (control) the same Serie in template mode, units switched off: the box line keeps its stamp and price (E2)', () => {
  const w = world();
  const sid = w.must('create_recurring_schedule', { contactId: w.contactId, lines: [{ itemId: w.itemId, description: 'Sirup', unit: 'box', unitNum: 12, unitDen: 1, quantityMilli: 2000, unitPriceMinor: 1200, taxCode: 'UST81' }], interval: 'monthly', anchorDate: w.today, dueDays: 30, idempotencyKey: 's' }).schedule.id;
  w.set('items.units', 'off');
  const g = generated(w, sid);
  show('R8-P2t', g);
  assert.deepEqual({ n: g.rows[0]?.unitNum, total: g.rows[0]?.total }, { n: 12, total: 2400 });
});

test('R8-P3 duplicate_document at current prices, units switched off after a box line: 5 boxes never become 5 pieces at 1.00', () => {
  const w = world();
  const id = docIdOf(w.must('create_document', { type: 'invoice', contactId: w.contactId, currency: 'CHF', lines: [{ itemId: w.itemId, unit: 'box', unitNum: 12, unitDen: 1, quantityMilli: 5000, unitPriceMinor: 1200, taxCode: 'UST81' }], idempotencyKey: w.key('doc') }));
  w.set('documents.duplicate.prices', 'current');
  w.set('items.units', 'off');
  const dup = w.run('duplicate_document', { documentId: id, idempotencyKey: w.key('dup') });
  const lines = dup.ok ? docLines(w, docIdOf(dup)) : [];
  show('R8-P3', { r: dup.ok ? 'ok' : dup.error, lines });
  if (dup.ok) assert.ok(!(lines[0].q === 5000 && lines[0].p === 100), `5 boxes of 12 duplicated as 5 pieces at 1.00: ${JSON.stringify(lines[0])}`);
});

// --- Coordinator ruling: half a factor triple with units off is refused like the full triple (A4, A9) ------------

test('R8-P4 units off: only unitDen (half a triple) is refused unit_factor_invalid and nothing is written', () => {
  const w = world({ unitsOn: false });
  const r = w.run('create_document', { type: 'invoice', contactId: w.contactId, currency: 'CHF', lines: [{ itemId: w.itemId, unit: 'piece', unitDen: 1, quantityMilli: 1000, unitPriceMinor: 173, taxCode: 'UST81' }], idempotencyKey: w.key('doc') });
  show('R8-P4', r);
  assert.equal(r.error, 'unit_factor_invalid', JSON.stringify(r));
});

// --- An L1 line saved from the order editor (shape 1) keeps its label and price ------------------------------------

test('R8-P5 sales_order_update: a label line (A10, «Monat») saved as the editor sends it keeps the label and the hand price', () => {
  const w = world();
  const orderId = orderIdOf(w.must('sales_order_create', { contactId: w.contactId, lines: [{ itemId: w.itemId, unit: 'Monat', quantityMilli: 1000, unitPriceMinor: 8130 }], idempotencyKey: w.key('so') }));
  const [l0] = soLines(w, orderId);
  const read = w.must('sales_order_get', { salesOrderId: orderId });
  const line = (read.salesOrder ?? read.order ?? read).lines?.[0] ?? {};
  const label = line.unitLabel;
  const r = w.run('sales_order_update', { salesOrderId: orderId, lines: [{ soLineId: l0.id, itemId: w.itemId, ...(label !== undefined ? { unit: label } : { unit: 'piece', unitNum: 1, unitDen: 1 }), quantityMilli: 2000 }], idempotencyKey: w.key('sou') });
  const after = soLines(w, orderId);
  show('R8-P5', { r: r.ok ? 'ok' : r.error, l0, label, after });
  assert.equal(r.ok, true, JSON.stringify(r).slice(0, 300));
  assert.deepEqual({ unit: after[0].unit, n: after[0].n, p: after[0].p, q: after[0].q }, { unit: 'Monat', n: null, p: 8130, q: 2000 });
});

// --- B6 on a stale triple keeps it; a fill on it never takes the new box's price (v4.4) --------------------------

test('R8-P6 quotes_update: the stored stale triple (box 12) sent back with no price keeps it and its price after box became 10', () => {
  const w = world();
  const q = w.must('quotes_create', { contactId: w.contactId, currency: 'CHF', lines: [{ itemId: w.itemId, unit: 'box', unitNum: 12, unitDen: 1, quantityMilli: 1000, unitPriceMinor: 1171, taxCode: 'UST81' }], idempotencyKey: w.key('q') });
  const quoteId = q.quote?.id ?? q.document?.id;
  w.must('item_unit_set', { itemId: w.itemId, unit: 'box', num: 10, den: 1, reason: 'kleinere Kiste', idempotencyKey: w.key('f') });
  const [l0] = docLines(w, quoteId);
  const r = w.run('quotes_update', { quoteId, patch: { lines: [{ id: l0.id, itemId: w.itemId, unit: 'box', unitNum: 12, unitDen: 1, quantityMilli: 3000, taxCode: 'UST81' }] }, idempotencyKey: w.key('qu') });
  const after = docLines(w, quoteId);
  show('R8-P6', { r: r.ok ? 'ok' : r.error, after });
  assert.equal(r.ok, true, JSON.stringify(r).slice(0, 300));
  assert.deepEqual({ n: after[0].n, p: after[0].p, q: after[0].q }, { n: 12, p: 1171, q: 3000 });
  const f = w.run('quotes_update', { quoteId, patch: { lines: [{ id: after[0].id, itemId: w.itemId, quantityMilli: 3000, fillFromItem: true }] }, idempotencyKey: w.key('qf') });
  const filled = docLines(w, quoteId);
  show('R8-P6f', { r: f.ok ? 'ok' : f.error, filled });
  if (f.ok) assert.deepEqual({ n: filled[0].n, p: filled[0].p }, { n: 12, p: 1200 }, 'a stale box of 12 is priced as 12 pieces, never as the new box of 10');
});

// --- Re-check (v4.6, v4.7) -------------------------------------------------------------------------------------------

test('R8-P7 units off (D278): a Serie currency patch with no lines answers as develop does (ok, the stored lines unchanged)', () => {
  const w = world({ unitsOn: false });
  w.must('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.9377', asOf: '2026-01-01', idempotencyKey: w.key('fx') });
  const sid = w.must('create_recurring_schedule', { contactId: w.contactId, lines: [{ itemId: w.itemId, description: 'Sirup', quantityMilli: 3000, unitPriceMinor: 137, taxCode: 'UST81' }], interval: 'monthly', anchorDate: w.today, dueDays: 30, idempotencyKey: 's' }).schedule.id;
  const before = tpl(w, sid);
  const r = w.run('update_recurring_schedule', { scheduleId: sid, patch: { currency: 'EUR' } });
  const row = schedRow(w, sid);
  show('R8-P7', { r: r.ok ? 'ok' : r.error, field: r.field ?? null, currency: row.currency, before, after: JSON.parse(row.lines_json) });
  // origin/develop `updateRecurringSchedule` writes the currency and leaves lines_json as stored.
  assert.equal(r.ok, true, JSON.stringify(r).slice(0, 300));
  assert.deepEqual(JSON.parse(row.lines_json), before);
});

test('R8-P7d (information) update_document: a currency patch with no lines on an item line, units on', () => {
  const w = world();
  w.must('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.9377', asOf: '2026-01-01', idempotencyKey: w.key('fx') });
  const id = docIdOf(w.must('create_document', { type: 'invoice', contactId: w.contactId, currency: 'CHF', lines: [{ itemId: w.itemId, unit: 'piece', unitNum: 1, unitDen: 1, quantityMilli: 3000, unitPriceMinor: 137, taxCode: 'UST81' }], idempotencyKey: w.key('doc') }));
  const r = w.run('update_document', { documentId: id, patch: { currency: 'EUR' }, idempotencyKey: w.key('up') });
  const cur = w.store.db.prepare('SELECT currency FROM document WHERE workspace_id = ? AND id = ?').get(w.workspaceId, id);
  show('R8-P7d', { r: r.ok ? 'ok' : r.error, currency: cur.currency, lines: docLines(w, id) });
});

test('R8-P8 sales_order_duplicate, units off, a kept box line copied to a customer billed in EUR: never the CHF figure as EUR', () => {
  const w = world();
  w.must('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.9377', asOf: '2026-01-01', idempotencyKey: w.key('fx') });
  const orderId = orderIdOf(w.must('sales_order_create', { contactId: w.contactId, lines: [{ itemId: w.itemId, unit: 'box', unitNum: 12, unitDen: 1, quantityMilli: 2000, unitPriceMinor: 1193 }], idempotencyKey: w.key('so') }));
  const eur = w.must('create_contact', { name: 'Comptoir Neunzehn SARL', kind: 'company', partyRole: 'customer', address: { street: 'Erfundenweg', houseNo: '9', zip: '9998', city: 'Nirgendwo' }, defaultCurrency: 'EUR', idempotencyKey: w.key('c') });
  const eurId = eur.contact?.id ?? eur.id;
  w.set('contacts.document_currency', 'contact');
  w.set('items.units', 'off');
  const r = w.run('sales_order_duplicate', { salesOrderId: orderId, contactId: eurId, idempotencyKey: w.key('dup') });
  const newId = r.ok ? orderIdOf(r) : null;
  const cur = newId ? w.store.db.prepare('SELECT currency FROM sales_order WHERE workspace_id = ? AND id = ?').get(w.workspaceId, newId) : null;
  const lines = newId ? soLines(w, newId) : [];
  show('R8-P8', { r: r.ok ? 'ok' : r.error, kept: r.itemPriceKept ?? null, currency: cur?.currency ?? null, lines });
  if (r.ok && cur?.currency === 'EUR') assert.notEqual(lines[0]?.p, 1193, `the CHF 11.93 box price was copied as EUR 11.93: ${JSON.stringify(lines)}`);
});

// --- r8 round 3 (head 40d371e85, v4.8 and v4.9) ----------------------------------------------------------------

test('R8-P9 (information) Serie under item_current: box line stamped units on at CHF 11.99, units off, currency patch to EUR, then a run', () => {
  const w = world();
  w.must('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.9377', asOf: '2026-01-01', idempotencyKey: w.key('fx') });
  const sid = w.must('create_recurring_schedule', { contactId: w.contactId, lines: [{ itemId: w.itemId, description: 'Sirup', unit: 'box', unitNum: 12, unitDen: 1, quantityMilli: 2000, unitPriceMinor: 1199, taxCode: 'UST81' }, { itemId: w.itemId, description: 'Sirup lose', quantityMilli: 3000, unitPriceMinor: 137, taxCode: 'UST81' }], interval: 'monthly', anchorDate: w.today, dueDays: 30, idempotencyKey: 's' }).schedule.id;
  w.set('recurring.item_price', 'item_current');
  w.set('items.units', 'off');
  const u = w.run('update_recurring_schedule', { scheduleId: sid, patch: { currency: 'EUR' }, idempotencyKey: w.key('cur') });
  const g = generated(w, sid);
  const doc = w.store.db.prepare('SELECT d.currency FROM recurring_run_log l JOIN document d ON d.workspace_id = l.workspace_id AND d.id = l.document_id WHERE l.workspace_id = ? AND l.schedule_id = ?').get(w.workspaceId, sid);
  show('R8-P9', { update: u.ok ? 'ok' : u.error, docCurrency: doc?.currency ?? null, g });
});

test('R8-P11 sales_order_duplicate, units on, a box line to a customer billed in EUR: the line is decided in EUR, never the CHF 11.93 figure', () => {
  const w = world();
  w.must('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.9377', asOf: '2026-01-01', idempotencyKey: w.key('fx') });
  const orderId = orderIdOf(w.must('sales_order_create', { contactId: w.contactId, lines: [{ itemId: w.itemId, unit: 'box', unitNum: 12, unitDen: 1, quantityMilli: 2000, unitPriceMinor: 1193 }], idempotencyKey: w.key('so') }));
  const eur = w.must('create_contact', { name: 'Comptoir Einundzwanzig SARL', kind: 'company', partyRole: 'customer', address: { street: 'Erfundenweg', houseNo: '21', zip: '9996', city: 'Nirgendwo' }, defaultCurrency: 'EUR', idempotencyKey: w.key('c') });
  const eurId = eur.contact?.id ?? eur.id;
  w.set('contacts.document_currency', 'contact');
  const r = w.run('sales_order_duplicate', { salesOrderId: orderId, contactId: eurId, idempotencyKey: w.key('dup') });
  const newId = r.ok ? orderIdOf(r) : null;
  const cur = newId ? w.store.db.prepare('SELECT currency FROM sales_order WHERE workspace_id = ? AND id = ?').get(w.workspaceId, newId) : null;
  const lines = newId ? soLines(w, newId) : [];
  show('R8-P11', { r: r.ok ? 'ok' : r.error, kept: r.itemPriceKept ?? null, currency: cur?.currency ?? null, lines });
  if (r.ok && cur?.currency === 'EUR') assert.notEqual(lines[0]?.p, 1193, JSON.stringify(lines));
  if (r.ok) assert.equal(lines[0]?.n, 12, 'the box stays a box');
});

test('R8-P12 sales_order_duplicate, units off, an EUR order copied with no contact (base CHF): the kept EUR box price never becomes CHF', () => {
  const w = world();
  w.must('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.9377', asOf: '2026-01-01', idempotencyKey: w.key('fx') });
  const eur = w.must('create_contact', { name: 'Comptoir Zweiundzwanzig SARL', kind: 'company', partyRole: 'customer', address: { street: 'Erfundenweg', houseNo: '22', zip: '9995', city: 'Nirgendwo' }, defaultCurrency: 'EUR', idempotencyKey: w.key('c') });
  const eurId = eur.contact?.id ?? eur.id;
  w.set('contacts.document_currency', 'contact');
  const orderId = orderIdOf(w.must('sales_order_create', { contactId: eurId, lines: [{ itemId: w.itemId, unit: 'box', unitNum: 12, unitDen: 1, quantityMilli: 2000, unitPriceMinor: 1187 }], idempotencyKey: w.key('so') }));
  const src = w.store.db.prepare('SELECT currency FROM sales_order WHERE workspace_id = ? AND id = ?').get(w.workspaceId, orderId);
  w.set('items.units', 'off');
  const r = w.run('sales_order_duplicate', { salesOrderId: orderId, contactId: null, idempotencyKey: w.key('dup') });
  const newId = r.ok ? orderIdOf(r) : null;
  const cur = newId ? w.store.db.prepare('SELECT currency FROM sales_order WHERE workspace_id = ? AND id = ?').get(w.workspaceId, newId) : null;
  const lines = newId ? soLines(w, newId) : [];
  show('R8-P12', { src: src.currency, r: r.ok ? 'ok' : r.error, kept: r.itemPriceKept ?? null, currency: cur?.currency ?? null, lines });
  if (r.ok && cur?.currency !== src.currency) assert.notEqual(lines[0]?.p, 1187, JSON.stringify(lines));
});
