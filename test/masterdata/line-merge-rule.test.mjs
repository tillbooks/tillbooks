// @ts-nocheck
/**
 * G1 re-cut v3.1 (20.12.2026): THE LINE VALIDATOR for lines sent to a verb that rewrites an EXISTING record
 * (since v4.4 THE DECIDER, `src/core/sales/lineDecision.ts`; the v3.1 module `lineMerge.ts` is deleted). Nothing is inferred: a payload line is self-contained and is judged against at most
 * the stored line whose id it sends. One test per rule; the mutants in the v3.1 build report turn them red:
 *
 *  1. an exact id with no unit keeps the stored triple AND the stored price together (a sent price is manual);
 *  2. a named unit other than the stock unit needs the full triple (`unit_factor_required`);
 *  3. the triple is the live factor, or exactly the stored triple of the line with the same id, else
 *     `unit_factor_changed`;
 *  4. a line with no id is a fresh fill: it keeps nothing; a price without a unit on an item sold in several units
 *     names no unit (`unit_factor_required`);
 *  5. an unknown, stale or foreign id is refused `line_id_unknown` with units on, and passes as today with them off;
 *  6. delete, insert, reorder and duplicate WITHOUT ids: refused or a fresh fill, never a wrong stamp;
 *  7. `quotes_update`, `sales_order_update` and `update_recurring_schedule` hold the same rules; template line ids
 *     are minted at each save with units on (none with them off) and stripped when a run writes an invoice;
 *  8. the guards: every write verb that takes sales lines for an existing record is routed through the validator, and
 *     the validator never reads a position.
 *
 * Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book } from '../sales/so-w0-support.mjs';


function world({ unitsOn = true } = {}) {
  const w = book({ name: 'Getränke Prüf AG' });
  const set = (key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key(`set-${key}`) });
  if (unitsOn) set('items.units', 'on');
  const itemId = w.must('create_item', { name: 'Mineral 1 l', defaultUnitPriceMinor: 100, defaultTaxCode: 'UST81', unit: 'piece', idempotencyKey: 'i' }).item.id;
  const plainId = w.must('create_item', { name: 'Saft 1 l', defaultUnitPriceMinor: 300, defaultTaxCode: 'UST81', unit: 'piece', idempotencyKey: 'i2' }).item.id;
  if (unitsOn) {
    w.must('item_unit_set', { itemId, unit: 'box', num: 12, den: 1, idempotencyKey: 'u' });
    w.must('item_unit_set', { itemId, unit: 'crate', num: 24, den: 1, idempotencyKey: 'u2' });
  }
  return { ...w, set, itemId, plainId, today: String(w.ctx.clock.now()).slice(0, 10) };
}
const changeFactor = (w, num) => w.must('item_unit_set', { itemId: w.itemId, unit: 'box', num, den: 1, reason: 'neue Kiste', idempotencyKey: w.key('f') });
const fill = (w, unit, q = 2000) => ({ itemId: w.itemId, quantityMilli: q, unit, fillFromItem: true });
const draft = (w, ls = [fill(w, 'box')]) => {
  const doc = w.must('create_document', { type: 'invoice', contactId: w.contactId, currency: 'CHF', lines: ls, idempotencyKey: w.key('doc') });
  return doc.document?.id ?? doc.documentId;
};
const lines = (w, id) =>
  w.store.db
    .prepare('SELECT id, item_id AS item, unit, unit_num AS n, unit_den AS d, quantity_milli AS q, unit_price_minor AS p, line_total_minor AS t FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position')
    .all(w.workspaceId, id)
    .map((r) => ({ ...r }));
const shape = (ls) => ls.map(({ unit, n, q, p }) => ({ unit, n, q, p }));
const update = (w, id, ls) => w.run('update_document', { documentId: id, patch: { lines: ls }, idempotencyKey: w.key('up') });
const mineral = (w, extra = {}) => ({ itemId: w.itemId, description: 'Mineral 1 l', taxCode: 'UST81', ...extra });
/** A stored line is sound when its price is a price for its own stamp (stock 100 x num/den), or another item's. */
const sound = (l, w) => l.item !== w.itemId || l.p === (l.n === null ? 100 : (100 * l.n) / l.d);

test('rule 1: an exact id with no unit keeps the stored triple and the stored price together; a sent price is manual on that stamp', () => {
  const w = world();
  const id = draft(w);
  const [l0] = lines(w, id);
  changeFactor(w, 10);
  const r = update(w, id, [mineral(w, { id: l0.id, quantityMilli: 3000 })]);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(shape(lines(w, id)), [{ unit: 'box', n: 12, q: 3000, p: 1200 }]);
  const [l1] = lines(w, id);
  const r2 = update(w, id, [mineral(w, { id: l1.id, quantityMilli: 1000, unitPriceMinor: 1150 })]);
  assert.equal(r2.ok, true, JSON.stringify(r2));
  assert.deepEqual(shape(lines(w, id)), [{ unit: 'box', n: 12, q: 1000, p: 1150 }]);
  // Every update answers the current ids: the client resends them.
  const answered = (r2.lines ?? r2.document?.lines ?? []).map((l) => l.id);
  assert.deepEqual(answered, lines(w, id).map((l) => l.id));
});

test('rule 2: a named unit other than the stock unit without its full triple is refused unit_factor_required, with or without an id', () => {
  const w = world();
  const id = draft(w);
  const [l0] = lines(w, id);
  for (const l of [mineral(w, { id: l0.id, quantityMilli: 2000, unit: 'box', unitPriceMinor: 1200 }), mineral(w, { quantityMilli: 2000, unit: 'box', unitPriceMinor: 1200 }), mineral(w, { id: l0.id, quantityMilli: 2000, unit: 'box', unitNum: 12 })]) {
    const r = update(w, id, [l]);
    assert.equal(r.error, 'unit_factor_required', JSON.stringify(r));
  }
  assert.deepEqual(shape(lines(w, id)), [{ unit: 'box', n: 12, q: 2000, p: 1200 }], 'nothing moved');
  // The stock unit by name needs no factor.
  const r = update(w, id, [mineral(w, { id: l0.id, quantityMilli: 24000, unit: 'piece', unitPriceMinor: 100 })]);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(shape(lines(w, id)), [{ unit: null, n: null, q: 24000, p: 100 }]);
});

test('rule 3: the stored triple of the same id is kept after the factor changed; the live triple is taken; any other is unit_factor_changed', () => {
  const w = world();
  const id = draft(w);
  const [l0] = lines(w, id);
  changeFactor(w, 10);
  const kept = update(w, id, [mineral(w, { id: l0.id, quantityMilli: 2000, unit: 'box', unitNum: 12, unitDen: 1 })]);
  assert.equal(kept.ok, true, JSON.stringify(kept));
  assert.deepEqual(shape(lines(w, id)), [{ unit: 'box', n: 12, q: 2000, p: 1200 }], 'the stored price rides with the kept triple');
  const [l1] = lines(w, id);
  const forged = update(w, id, [mineral(w, { id: l1.id, quantityMilli: 2000, unit: 'box', unitNum: 7, unitDen: 1, unitPriceMinor: 700 })]);
  assert.equal(forged.error, 'unit_factor_changed', JSON.stringify(forged));
  // The stored 12 is only the stored triple of THAT id: a line without the id may not claim it.
  const claimed = update(w, id, [mineral(w, { quantityMilli: 2000, unit: 'box', unitNum: 12, unitDen: 1, unitPriceMinor: 1200 })]);
  assert.equal(claimed.error, 'unit_factor_changed', JSON.stringify(claimed));
  assert.deepEqual(shape(lines(w, id)), [{ unit: 'box', n: 12, q: 2000, p: 1200 }]);
  // The live triple with a price is the client's explicit statement.
  const live = update(w, id, [mineral(w, { id: l1.id, quantityMilli: 2000, unit: 'box', unitNum: 10, unitDen: 1, unitPriceMinor: 1000 })]);
  assert.equal(live.ok, true, JSON.stringify(live));
  assert.deepEqual(shape(lines(w, id)), [{ unit: 'box', n: 10, q: 2000, p: 1000 }]);
});

test('rule 4: a line with no id is a fresh fill; a price without a unit on an item sold in several units is refused', () => {
  const w = world();
  const id = draft(w);
  const r = update(w, id, [mineral(w, { quantityMilli: 2000, unitPriceMinor: 1200 })]);
  assert.equal(r.error, 'unit_factor_required', JSON.stringify(r));
  assert.deepEqual(shape(lines(w, id)), [{ unit: 'box', n: 12, q: 2000, p: 1200 }], 'nothing moved');
  // An item with one unit: the line is in that unit, the price is the client's.
  const r2 = update(w, id, [{ itemId: w.plainId, description: 'Saft', quantityMilli: 2000, unitPriceMinor: 280, taxCode: 'UST81' }]);
  assert.equal(r2.ok, true, JSON.stringify(r2));
  assert.deepEqual(shape(lines(w, id)), [{ unit: null, n: null, q: 2000, p: 280 }]);
  // A fill without an id stamps the live factor and its price.
  changeFactor(w, 10);
  const r3 = update(w, id, [fill(w, 'box')]);
  assert.equal(r3.ok, true, JSON.stringify(r3));
  assert.deepEqual(shape(lines(w, id)), [{ unit: 'box', n: 10, q: 2000, p: 1000 }]);
});

test('rule 5: an unknown, stale or foreign id is refused line_id_unknown, with units on and off (US-A10.31)', () => {
  const w = world();
  const a = draft(w);
  const b = draft(w, [fill(w, 'crate', 1000)]);
  const [la] = lines(w, a);
  assert.equal(update(w, a, [mineral(w, { id: la.id, quantityMilli: 2000 })]).ok, true);
  // D315 (22.12.2026): a line sent with its id keeps it, so an id goes stale only when its line is gone.
  assert.equal(lines(w, a)[0].id, la.id, 'the save kept the id');
  assert.equal(update(w, a, [{ description: 'Eigene Position', quantityMilli: 1000, unitPriceMinor: 100, taxCode: 'UST81' }]).ok, true, 'the line is replaced by another one');
  const before = lines(w, a);
  const stale = update(w, a, [mineral(w, { id: la.id, quantityMilli: 2000 })]);
  assert.equal(stale.error, 'line_id_unknown', JSON.stringify(stale));
  const foreignBefore = lines(w, b);
  const foreign = update(w, a, [mineral(w, { id: foreignBefore[0].id, quantityMilli: 2000 })]);
  assert.equal(foreign.error, 'line_id_unknown', JSON.stringify(foreign));
  assert.deepEqual(lines(w, a), before, 'nothing moved');
  assert.deepEqual(lines(w, b), foreignBefore, 'the other document is untouched');

  const off = world({ unitsOn: false });
  const d = off.must('create_document', { type: 'invoice', contactId: off.contactId, currency: 'CHF', lines: [{ itemId: off.itemId, description: 'Mineral', quantityMilli: 2000, unitPriceMinor: 100, taxCode: 'UST81' }], idempotencyKey: 'd' });
  const docId = d.document?.id ?? d.documentId;
  const r = off.run('update_document', { documentId: docId, patch: { lines: [{ id: 'docline_gibt_es_nicht', itemId: off.itemId, description: 'Mineral', quantityMilli: 3000, unitPriceMinor: 100, taxCode: 'UST81' }] }, idempotencyKey: 'o1' });
  // US-A10.31 (22.12.2026): ids are stable, so an unknown one is a removed line; until now it passed with units off.
  assert.equal(r.error, 'line_id_unknown', JSON.stringify(r));
});

test('rule 6: delete, insert, reorder and duplicate WITHOUT ids are refused or a fresh fill, never a wrong stamp', () => {
  const x = (w, q, p, extra = {}) => mineral(w, { quantityMilli: q, unitPriceMinor: p, ...extra });
  const other = (w) => ({ itemId: w.plainId, description: 'Saft', quantityMilli: 1000, unitPriceMinor: 300, taxCode: 'UST81' });
  const cases = [
    ['delete', (w) => [fill(w, 'box'), other(w), fill(w, 'crate', 1000)], (w) => [x(w, 2000, 1200), x(w, 1000, 2400)]],
    ['delete, unit named', (w) => [fill(w, 'box'), other(w), fill(w, 'box', 1000)], (w) => [x(w, 2000, 1200, { unit: 'box' }), x(w, 1000, 1200, { unit: 'box' })]],
    ['insert', (w) => [fill(w, 'box')], (w) => [other(w), x(w, 2000, 1200, { unit: 'box', unitNum: 12, unitDen: 1 })]],
    ['reorder', (w) => [fill(w, 'box'), fill(w, 'crate', 1000)], (w) => [x(w, 1000, 2400), x(w, 2000, 1200)]],
    ['duplicate', (w) => [fill(w, 'box')], (w) => [x(w, 5000, 100), x(w, 2000, 1200)]],
    ['duplicate as fills', (w) => [fill(w, 'box')], (w) => [fill(w, 'box', 1000), fill(w, 'box')]],
  ];
  for (const [name, start, send] of cases) {
    const w = world();
    const id = draft(w, start(w));
    changeFactor(w, 10);
    const before = lines(w, id);
    const r = update(w, id, send(w));
    const after = lines(w, id);
    if (r.ok) {
      for (const l of after) assert.ok(sound(l, w), `${name}: the price fits the stamp: ${JSON.stringify(l)}`);
    } else {
      assert.ok(['unit_factor_required', 'unit_factor_changed'].includes(r.error), `${name}: ${JSON.stringify(r)}`);
      assert.deepEqual(after, before, `${name}: a refusal moves nothing`);
    }
  }
});

test('rule 7a: quotes_update keeps the stamped factor of a line resent by id without a unit; a stale id is refused', () => {
  const w = world();
  const q = w.must('quotes_create', { contactId: w.contactId, currency: 'CHF', lines: [fill(w, 'box')], idempotencyKey: w.key('q') });
  const quoteId = q.quote?.id ?? q.document?.id ?? q.quoteId;
  const [l0] = lines(w, quoteId);
  changeFactor(w, 10);
  const r = w.run('quotes_update', { quoteId, patch: { lines: [{ id: l0.id, itemId: w.itemId, quantityMilli: 2000, taxCode: 'UST81' }] }, idempotencyKey: w.key('qu') });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(lines(w, quoteId).map(({ n, p, t }) => ({ n, p, t })), [{ n: 12, p: 1200, t: 2400 }]);
  assert.equal(lines(w, quoteId)[0].id, l0.id, 'D315: the line kept its id');
  const stale = w.run('quotes_update', { quoteId, patch: { lines: [{ id: 'docline_weg', itemId: w.itemId, quantityMilli: 2000, taxCode: 'UST81' }] }, idempotencyKey: w.key('qu1') });
  assert.equal(stale.error, 'line_id_unknown', JSON.stringify(stale));
  // A fresh line without a price and without a unit: the quote prices it, in the unit the fill picks.
  const r2 = w.run('quotes_update', { quoteId, patch: { lines: [{ itemId: w.itemId, quantityMilli: 2000, taxCode: 'UST81' }] }, idempotencyKey: w.key('qu2') });
  assert.equal(r2.ok, true, JSON.stringify(r2));
  assert.deepEqual(lines(w, quoteId).map(({ unit, n, p }) => ({ unit, n, p })), [{ unit: null, n: null, p: 100 }]);
});

test('rule 7b: sales_order_update keeps the triple and the price of a draft line named by soLineId; the view answers the triple', () => {
  const w = world();
  const so = w.must('sales_order_create', { contactId: w.contactId, lines: [fill(w, 'box')], idempotencyKey: w.key('so') });
  const orderId = so.salesOrder?.id ?? so.salesOrderId;
  const soLines = () => w.store.db.prepare('SELECT id, stamp_unit AS unit, unit_num AS n, unit_price_rappen AS p, qty FROM so_line WHERE workspace_id = ? AND sales_order_id = ? ORDER BY sort').all(w.workspaceId, orderId).map((r) => ({ ...r }));
  const [l0] = soLines();
  const viewLine = (so.lines ?? []).find((l) => l.id === l0.id);
  assert.deepEqual({ unit: viewLine?.unit, n: viewLine?.unitNum, d: viewLine?.unitDen }, { unit: 'box', n: 12, d: 1 }, 'the order view answers the triple');
  changeFactor(w, 10);
  // The Studio shape before v3.1 (soLineId and itemId only) and the v3.1 shape (with the triple) both keep the line.
  const r = w.run('sales_order_update', { salesOrderId: orderId, lines: [{ soLineId: l0.id, itemId: w.itemId, quantityMilli: 3000 }], idempotencyKey: w.key('sou') });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(soLines().map(({ unit, n, p, qty }) => ({ unit, n, p, qty })), [{ unit: 'box', n: 12, p: 1200, qty: 3000 }]);
  const [l1] = soLines();
  const r2 = w.run('sales_order_update', { salesOrderId: orderId, lines: [{ soLineId: l1.id, itemId: w.itemId, unit: 'box', unitNum: 12, unitDen: 1, quantityMilli: 1000 }], idempotencyKey: w.key('sou2') });
  assert.equal(r2.ok, true, JSON.stringify(r2));
  assert.deepEqual(soLines().map(({ n, p, qty }) => ({ n, p, qty })), [{ n: 12, p: 1200, qty: 1000 }]);
  const [l2] = soLines();
  assert.equal(w.run('sales_order_update', { salesOrderId: orderId, lines: [{ soLineId: l2.id, unit: 'box', unitNum: 7, unitDen: 1 }], idempotencyKey: w.key('sou3') }).error, 'unit_factor_changed');
  assert.equal(w.run('sales_order_update', { salesOrderId: orderId, lines: [{ soLineId: l0.id, quantityMilli: 1000 }], idempotencyKey: w.key('sou4') }).error, 'line_id_unknown');
  // v4.4 row A8 re-specified this answer: a NEW line (no id) naming a known unit with no factor and no price is resolved
  // at the unit's live factor (it was refused unit_factor_required under v3.1); with a price it stays refused (A7u).
  const r5 = w.run('sales_order_update', { salesOrderId: orderId, lines: [{ itemId: w.itemId, unit: 'box', quantityMilli: 1000 }], idempotencyKey: w.key('sou5') });
  assert.equal(r5.ok, true, JSON.stringify(r5));
  assert.deepEqual(soLines().map(({ unit, n, p, qty }) => ({ unit, n, p, qty })), [{ unit: 'box', n: 10, p: 1000, qty: 1000 }]);
  assert.equal(w.run('sales_order_update', { salesOrderId: orderId, lines: [{ itemId: w.itemId, unit: 'box', quantityMilli: 1000, unitPriceMinor: 999 }], idempotencyKey: w.key('sou6') }).error, 'unit_factor_required');
});

test('rule 7c: a Serie template mints line ids at each save with units on, keeps a stamp by id, and a run strips the ids', () => {
  const w = world();
  const tl = (extra = {}) => ({ itemId: w.itemId, description: 'Mineral', quantityMilli: 2000, unit: 'box', unitNum: 12, unitDen: 1, unitPriceMinor: 1200, taxCode: 'UST81', ...extra });
  const s = w.must('create_recurring_schedule', { contactId: w.contactId, lines: [tl()], interval: 'monthly', anchorDate: w.today, dueDays: 30, idempotencyKey: 's' });
  const tpl = () => JSON.parse(w.store.db.prepare('SELECT lines_json FROM recurring_schedule WHERE workspace_id = ? AND id = ?').get(w.workspaceId, s.schedule.id).lines_json);
  const [t0] = tpl();
  assert.equal(typeof t0.id, 'string', 'the first save with units on mints the id');
  assert.deepEqual(s.schedule.lines.map((l) => l.id), [t0.id], 'the response answers it');
  changeFactor(w, 10);
  const r = w.run('update_recurring_schedule', { scheduleId: s.schedule.id, patch: { lines: [tl({ id: t0.id, quantityMilli: 3000 })] }, idempotencyKey: w.key('ru') });
  assert.equal(r.ok, true, JSON.stringify(r));
  const [t1] = tpl();
  assert.deepEqual({ unit: t1.unit, n: t1.unitNum, p: t1.unitPriceMinor, q: t1.quantityMilli }, { unit: 'box', n: 12, p: 1200, q: 3000 });
  // v4.4 (F5) re-specified this answer: a line decided from a stored line keeps that line's id (keepId); only a line
  // sent without an id gets a fresh one (v3.1 minted a fresh id for every line at each save).
  assert.equal(t1.id, t0.id, 'the kept line keeps its id');
  assert.deepEqual(r.schedule.lines.map((l) => l.id), [t1.id]);
  // Without the id, the old triple is no live triple: refused; a name without its factor: refused.
  assert.equal(w.run('update_recurring_schedule', { scheduleId: s.schedule.id, patch: { lines: [tl()] }, idempotencyKey: w.key('ru2') }).error, 'unit_factor_changed');
  assert.equal(w.run('update_recurring_schedule', { scheduleId: s.schedule.id, patch: { lines: [tl({ unitNum: undefined, unitDen: undefined })] }, idempotencyKey: w.key('ru3') }).error, 'unit_factor_required');
  assert.equal(w.run('update_recurring_schedule', { scheduleId: s.schedule.id, patch: { lines: [tl({ id: 'rtline_stale' })] }, idempotencyKey: w.key('ru4') }).error, 'line_id_unknown');
  // A run copies the lines into an invoice without the template ids.
  const run = w.run('run_due_recurring', {});
  const inv = w.store.db
    .prepare('SELECT dl.id, dl.unit_num AS n, dl.unit_price_minor AS p FROM recurring_run_log l JOIN document_line dl ON dl.workspace_id = l.workspace_id AND dl.document_id = l.document_id WHERE l.workspace_id = ? AND l.schedule_id = ?')
    .all(w.workspaceId, s.schedule.id)
    .map((r) => ({ ...r }));
  assert.ok(inv.length > 0, JSON.stringify(run).slice(0, 300));
  for (const l of inv) {
    assert.notEqual(l.id, t1.id, 'a template id never becomes an invoice line id');
    assert.deepEqual({ n: l.n, p: l.p }, { n: 12, p: 1200 });
  }
});

test('rule 7d: with units off a Serie template carries no ids (D278)', () => {
  const w = world({ unitsOn: false });
  const s = w.must('create_recurring_schedule', { contactId: w.contactId, lines: [{ itemId: w.itemId, description: 'Mineral', quantityMilli: 2000, unitPriceMinor: 100, taxCode: 'UST81' }], interval: 'monthly', anchorDate: w.today, dueDays: 30, idempotencyKey: 's' });
  const r = w.run('update_recurring_schedule', { scheduleId: s.schedule.id, patch: { lines: [{ itemId: w.itemId, description: 'Mineral', quantityMilli: 3000, unitPriceMinor: 100, taxCode: 'UST81' }] }, idempotencyKey: w.key('ru') });
  assert.equal(r.ok, true, JSON.stringify(r));
  const json = w.store.db.prepare('SELECT lines_json FROM recurring_schedule WHERE workspace_id = ? AND id = ?').get(w.workspaceId, s.schedule.id).lines_json;
  assert.equal(json.includes('"id"'), false, json);
});

// --- 8. the guards ------------------------------------------------------------------------------

// The two census guards moved to `line-decision-chokepoint.test.mjs` (design v4.4 section 9, walks 1 to 3): the
// validator module `lineMerge.ts` is deleted and every line verb now calls `decideLines`.
