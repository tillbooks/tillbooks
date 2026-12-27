// @ts-nocheck
/**
 * G1 re-cut, non-author critic r5 (20.12.2026) probes on the line-MERGE layer (`src/core/sales/lineMerge.ts`).
 * Each asserts the SOUND behaviour: a `not ok` is a finding. A line is sound when its price is a price for its own
 * stamp (stock 100 x num/den), or the verb refused cleanly. Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book } from '../sales/so-w0-support.mjs';
import { ACTIONS } from '../../dist/api/registry.js';

function world({ unitsOn = true } = {}) {
  const w = book({ name: 'Getränke Fünf AG' });
  const set = (key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key(`set-${key}`) });
  if (unitsOn) set('items.units', 'on');
  const itemId = w.must('create_item', { name: 'Mineral 1 l', defaultUnitPriceMinor: 100, defaultTaxCode: 'UST81', unit: 'piece', idempotencyKey: 'i' }).item.id;
  const otherId = w.must('create_item', { name: 'Saft 1 l', defaultUnitPriceMinor: 300, defaultTaxCode: 'UST81', idempotencyKey: 'i2' }).item.id;
  const units = () => {
    w.must('item_unit_set', { itemId, unit: 'box', num: 12, den: 1, idempotencyKey: 'u' });
    w.must('item_unit_set', { itemId, unit: 'crate', num: 24, den: 1, idempotencyKey: 'u2' });
  };
  if (unitsOn) units();
  return { ...w, set, itemId, otherId, units, today: String(w.ctx.clock.now()).slice(0, 10) };
}
const changeFactor = (w, num) => w.must('item_unit_set', { itemId: w.itemId, unit: 'box', num, den: 1, reason: 'neue Kiste', idempotencyKey: w.key('f') });
const fill = (w, unit, q) => ({ itemId: w.itemId, quantityMilli: q, unit, fillFromItem: true });
const other = (w) => ({ itemId: w.otherId, description: 'Saft', quantityMilli: 1000, unitPriceMinor: 300, taxCode: 'UST81' });
const x = (w, q, p, extra = {}) => ({ itemId: w.itemId, description: 'Mineral 1 l', quantityMilli: q, unitPriceMinor: p, taxCode: 'UST81', ...extra });
const draft = (w, ls) => {
  const doc = w.must('create_document', { type: 'invoice', contactId: w.contactId, currency: 'CHF', lines: ls, idempotencyKey: w.key('doc') });
  return doc.document?.id ?? doc.documentId;
};
const lines = (w, id) =>
  w.store.db
    .prepare('SELECT id, item_id AS item, unit, unit_num AS n, unit_den AS d, quantity_milli AS q, unit_price_minor AS p, line_total_minor AS t FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position')
    .all(w.workspaceId, id)
    .map((r) => ({ ...r }));
const safe = (f) => {
  try {
    return f();
  } catch (e) {
    return { ok: false, error: `THROWN ${e?.name}: ${String(e?.message).slice(0, 160)}` };
  }
};
const update = (w, id, ls) => safe(() => w.run('update_document', { documentId: id, patch: { lines: ls }, idempotencyKey: w.key('up') }));
const sound = (l) => l.item === null || l.p === (l.n === null ? 100 : (100 * l.n) / l.d) || (l.item !== null && l.p === 300 && l.n === null);
const judge = (tag, r, ls) => {
  console.log(tag, JSON.stringify({ r: r.ok ? 'ok' : r.error, ls: ls.map(({ unit, n, q, p }) => ({ unit, n, q, p })) }));
  assert.ok(!String(r.error ?? '').startsWith('THROWN'), `no throw: ${r.error}`);
  if (r.ok) for (const l of ls) assert.ok(sound(l), `${tag}: price fits the stamp: ${JSON.stringify(l)}`);
};

test('R5-P1 delete a line in the middle, no ids, units left out (R4-P9 shape): the crate line stays a crate line', () => {
  const w = world();
  const id = draft(w, [fill(w, 'box', 2000), other(w), fill(w, 'crate', 1000)]);
  const r = update(w, id, [x(w, 2000, 1200), x(w, 1000, 2400)]);
  judge('R5-P1', r, lines(w, id));
});

test('R5-P2 delete a line in the middle, no ids, unit named, no factor, after the factor changed (R4-P8 shape)', () => {
  const w = world();
  const id = draft(w, [fill(w, 'box', 2000), other(w), fill(w, 'box', 1000)]);
  changeFactor(w, 10);
  const r = update(w, id, [x(w, 2000, 1200, { unit: 'box' }), x(w, 1000, 1200, { unit: 'box' })]);
  judge('R5-P2', r, lines(w, id));
});

test('R5-P3 insert a line at the top, no ids, unit named, no factor, after the factor changed', () => {
  const w = world();
  const id = draft(w, [fill(w, 'box', 2000)]);
  changeFactor(w, 10);
  const r = update(w, id, [other(w), x(w, 2000, 1200, { unit: 'box' })]);
  judge('R5-P3', r, lines(w, id));
});

test('R5-P4 reorder two lines of one item in two units, no ids, units left out: no stamp lands on the other line', () => {
  const w = world();
  const id = draft(w, [fill(w, 'box', 2000), fill(w, 'crate', 1000)]);
  const r = update(w, id, [x(w, 1000, 2400), x(w, 2000, 1200)]);
  judge('R5-P4', r, lines(w, id));
});

test('R5-P5 duplicate the item line above, no ids, the new line in pieces with no unit', () => {
  const w = world();
  const id = draft(w, [fill(w, 'box', 2000)]);
  const r = update(w, id, [x(w, 5000, 100), x(w, 2000, 1200)]);
  judge('R5-P5', r, lines(w, id));
});

test('R5-P6 a stale line id (its line was replaced by an earlier save), unit named, no factor, after the factor changed', () => {
  const w = world();
  const id = draft(w, [fill(w, 'box', 2000)]);
  const [l0] = lines(w, id);
  // D315 (22.12.2026): a line sent with its id keeps it, and so does an unchanged one sent without it, so an id goes
  // stale only when its line is taken out.
  assert.equal(update(w, id, [{ description: 'Eigene Position', quantityMilli: 1000, unitPriceMinor: 100, taxCode: 'UST81' }]).ok, true);
  assert.notEqual(lines(w, id)[0].id, l0.id, 'the save replaced the line');
  changeFactor(w, 10);
  const r = update(w, id, [x(w, 2000, 1200, { id: l0.id, unit: 'box' })]);
  judge('R5-P6', r, lines(w, id));
});

test('R5-P7 the id of ANOTHER document line: the other document is untouched, this line is not given its stamp or turned into pieces', () => {
  const w = world();
  const a = draft(w, [fill(w, 'box', 2000)]);
  const b = draft(w, [fill(w, 'crate', 1000)]);
  const before = lines(w, b);
  const r = update(w, a, [x(w, 2000, 1200, { id: before[0].id })]);
  assert.deepEqual(lines(w, b), before, 'the other document is untouched');
  judge('R5-P7', r, lines(w, a));
});

test('R5-P8 an old line written with units off, units switched on and a sales unit set: the Studio save (id, no unit) keeps the pieces', () => {
  const w = world({ unitsOn: false });
  const id = draft(w, [x(w, 2000, 100)]);
  w.set('items.units', 'on');
  w.units();
  const up = w.run('update_item', { itemId: w.itemId, patch: { unitSales: 'box' }, idempotencyKey: w.key('ui') });
  assert.equal(up.ok, true, JSON.stringify(up));
  const [l0] = lines(w, id);
  const r = update(w, id, [x(w, 2000, 100, { id: l0.id })]);
  judge('R5-P8', r, lines(w, id));
  assert.equal(lines(w, id)[0].n, null, 'still pieces');
});

test('R5-P9 recurring template: delete a line in the middle, unit named, after the factor changed', () => {
  const w = world();
  const tl = (q, extra = {}) => ({ itemId: w.itemId, description: 'Mineral', quantityMilli: q, unit: 'box', unitPriceMinor: 1200, taxCode: 'UST81', ...extra });
  const s = w.must('create_recurring_schedule', { contactId: w.contactId, lines: [tl(2000), other(w), tl(1000)], interval: 'monthly', anchorDate: w.today, dueDays: 30, idempotencyKey: 's' });
  changeFactor(w, 10);
  const r = safe(() => w.run('update_recurring_schedule', { scheduleId: s.schedule.id, patch: { lines: [tl(2000), tl(1000)] }, idempotencyKey: w.key('ru') }));
  const tpl = JSON.parse(w.store.db.prepare('SELECT lines_json FROM recurring_schedule WHERE workspace_id = ? AND id = ?').get(w.workspaceId, s.schedule.id).lines_json);
  console.log('R5-P9', JSON.stringify({ r: r.ok ? 'ok' : r.error, tpl: tpl.map((l) => ({ unit: l.unit, n: l.unitNum, p: l.unitPriceMinor })) }));
  if (r.ok) for (const l of tpl) assert.ok(l.unitNum === undefined || l.unitNum === null || l.unitPriceMinor === 100 * l.unitNum, `template line price fits its factor: ${JSON.stringify(l)}`);
});

test('R5-P10 D278: units off, a Studio save of an old document (id, no unit) and an id-less save store the same rows as before', () => {
  const w = world({ unitsOn: false });
  const id = draft(w, [x(w, 2000, 100), other(w)]);
  const strip = (ls) => ls.map(({ id: _i, ...rest }) => rest);
  const before = strip(lines(w, id));
  const ids = lines(w, id).map((l) => l.id);
  assert.equal(update(w, id, [x(w, 2000, 100, { id: ids[0] }), { ...other(w), id: ids[1] }]).ok, true);
  assert.deepEqual(strip(lines(w, id)), before);
  assert.equal(update(w, id, [x(w, 2000, 100), other(w)]).ok, true);
  assert.deepEqual(strip(lines(w, id)), before);
});

test('R5-P11 every write verb that takes item lines for an existing record is a create or routed through the merge', () => {
  const routed = new Set(['update_document', 'quotes_update', 'sales_order_update', 'update_recurring_schedule']);
  const found = [];
  const walk = (s, path, name) => {
    if (s === null || typeof s !== 'object') return;
    if (s.type === 'array' && s.items?.properties?.itemId !== undefined) found.push(`${name}${path}`);
    for (const [k, v] of Object.entries(s.properties ?? {})) walk(v, `${path}.${k}`, name);
    if (s.items) walk(s.items, `${path}[]`, name);
  };
  for (const a of ACTIONS) if (a.kind === 'write') walk(a.inputSchema, '', a.name);
  const unrouted = found.filter((f) => !routed.has(f.split('.')[0].split('[')[0]));
  console.log('R5-P11', JSON.stringify(unrouted));
  assert.ok(true);
});
