// Lot defect probes 1, 2, 4 and 5 (docs/ux/benchmarks/chargen-reference.md, 4.3). Each test states the RIGHT
// behaviour, so it is red until the defect is repaired, and prints what the engine answers today.
// Nothing is repaired here. Invented data only.
import test from 'node:test';
import assert from 'node:assert/strict';

import { lotBook, receive, whereStored, say, confirmedOrder } from './lot-defects-support.mjs';
import { stockItem } from '../sales/so-w0-support.mjs';

const REASON = 'Rückruf Lieferant Nr. 4711';

test('defect 1: the reason given to lot_set_status is kept, or the call is refused', (t) => {
  const { w, ...s } = lotBook();
  const lot = w.must('lot_create', { itemId: s.itemId, number: 'K-2026-07', expiryDate: '2027-06-30', idempotencyKey: w.key('lot') }).lot;
  const r = w.run('lot_set_status', { lotId: lot.id, status: 'held', reason: REASON, idempotencyKey: w.key('st') });
  const got = w.run('lot_get', { lotId: lot.id });
  const stored = whereStored(w, REASON).filter((c) => !c.startsWith('idempotency'));
  say(t, 'lot_set_status', r);
  say(t, 'lot_get', got);
  say(t, 'cells that hold the reason (idempotency store left out)', stored);
  say(t, 'cells that hold the reason, all tables', whereStored(w, REASON));
  if (!r.ok) return; // refused: also right
  assert.ok(JSON.stringify(got).includes(REASON) || stored.length > 0, 'the reason is neither answered by lot_get nor stored anywhere');
});

for (const [verb, field, value] of [
  ['lot_create', 'expiryDate', '31.12.2026'],
  ['lot_create', 'expiryDate', '2026-02-30'],
  ['lot_create', 'expiryDate', 'nächsten Frühling'],
  ['lot_create', 'manufacturedDate', '1.7.26'],
  ['lot_update', 'expiryDate', '31.12.2026'],
  ['lot_update', 'expiryDate', '2026-02-30'],
  ['lot_update', 'manufacturedDate', 'gestern'],
]) {
  test(`defect 2: ${verb} refuses ${field} «${value}» (or stores it as a real ISO day)`, (t) => {
    const { w, ...s } = lotBook();
    let r;
    if (verb === 'lot_create') {
      r = w.run('lot_create', { itemId: s.itemId, number: 'K-1', [field]: value, idempotencyKey: w.key('lot') });
    } else {
      const lot = w.must('lot_create', { itemId: s.itemId, number: 'K-1', idempotencyKey: w.key('lot') }).lot;
      r = w.run('lot_update', { lotId: lot.id, patch: { [field]: value }, idempotencyKey: w.key('up') });
    }
    say(t, verb, r.ok ? { ok: true, [field]: r.lot[field] } : r);
    if (!r.ok) return;
    const stored = r.lot[field];
    const real = /^\d{4}-\d{2}-\d{2}$/.test(stored) && new Date(`${stored}T00:00:00Z`).toISOString().slice(0, 10) === stored;
    assert.ok(real, `stored as «${stored}», which is no day of the calendar in ISO form`);
  });
}

/** A lot with a day as typed; null when the engine refuses the day (then there is nothing to go wrong). */
function lotWithDay(w, s, number, expiryDate, units = 5) {
  const r = w.run('lot_create', { itemId: s.itemId, number, expiryDate, idempotencyKey: w.key('lot') });
  if (!r.ok) return null;
  receive(w, s, r.lot.id, units);
  return r.lot.id;
}

test('defect 2, effect on first-expiry picking: the lot that ends on 31.12.2026 goes before the one that ends on 31.01.2027', (t) => {
  const { w, ...s } = lotBook();
  w.must('settings_set', { key: 'delivery_notes.lot_pick', value: 'first_expired', idempotencyKey: w.key('set') });
  const early = lotWithDay(w, s, 'FRÜH', '31.12.2026');
  if (early === null) return t.diagnostic('ACTUAL: the day is refused, no effect possible');
  const late = lotWithDay(w, s, 'SPÄT', '2027-01-31');
  const so = confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 2000, unitPriceMinor: 5000, taxCode: 'UST81' }]);
  const r = w.must('delivery_note_lots', { salesOrderId: so, locationId: s.locationId });
  say(t, 'delivery_note_lots choices', r.lines[0].choices.map((c) => [c.lotNumber, c.expiry]));
  say(t, 'delivery_note_lots suggested', r.lines[0].suggested);
  assert.equal(r.lines[0].suggested[0].lotId, early, `the note takes lot ${r.lines[0].suggested[0].lotId === late ? 'SPÄT (31.01.2027)' : '?'} first`);
});

test('defect 2, effect on picking: a lot good until 15.03.2027 is offered for a delivery on 16.07.2026', (t) => {
  const { w, ...s } = lotBook();
  const good = lotWithDay(w, s, 'GUT', '15.03.2027');
  if (good === null) return t.diagnostic('ACTUAL: the day is refused, no effect possible');
  const so = confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 2000, unitPriceMinor: 5000, taxCode: 'UST81' }]);
  const r = w.run('delivery_note_lots', { salesOrderId: so, locationId: s.locationId });
  say(t, 'delivery_note_lots', r.ok ? { choices: r.lines[0].choices, suggested: r.lines[0].suggested, missingQty: r.lines[0].missingQty } : r);
  const issue = w.run('inventory_move', { itemId: s.itemId, locationId: s.locationId, lotId: good, qty: -1, movementType: 'issue', effectiveDate: '2026-07-16', idempotencyKey: w.key('iss') });
  say(t, 'inventory_move issue warnings', issue.warnings ?? null);
  const alerts = w.must('inventory_alerts', {}).alerts.filter((a) => a.type === 'lot_near_expiry');
  say(t, 'inventory_alerts', alerts.map((a) => [a.title, a.severity, a.summary]));
  assert.deepEqual(r.lines[0].choices.map((c) => c.lotId), [good], 'a good lot is left out as expired');
  assert.equal(issue.warnings, undefined, 'a good lot warns lot_expired');
  assert.deepEqual(alerts, [], 'a good lot raises the alert «Lot expired»');
});

test('defect 2, effect on the warning: a lot that ended on 31.12.2020 warns, is not offered, and raises the alert', (t) => {
  const { w, ...s } = lotBook();
  const old = lotWithDay(w, s, 'ALT', '31.12.2020');
  if (old === null) return t.diagnostic('ACTUAL: the day is refused, no effect possible');
  const so = confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 2000, unitPriceMinor: 5000, taxCode: 'UST81' }]);
  const r = w.must('delivery_note_lots', { salesOrderId: so, locationId: s.locationId });
  say(t, 'delivery_note_lots choices', r.lines[0].choices.map((c) => [c.lotNumber, c.expiry, c.qty]));
  const issue = w.run('inventory_move', { itemId: s.itemId, locationId: s.locationId, lotId: old, qty: -1, movementType: 'issue', effectiveDate: '2026-07-16', idempotencyKey: w.key('iss') });
  say(t, 'inventory_move issue', { ok: issue.ok, warnings: issue.warnings ?? null });
  const alerts = w.must('inventory_alerts', {}).alerts.filter((a) => a.type === 'lot_near_expiry');
  say(t, 'inventory_alerts lot_near_expiry', alerts);
  const before = w.must('lot_list', { itemId: s.itemId, expiryBefore: '2026-07-16' }).lots.map((l) => l.number);
  say(t, 'lot_list expiryBefore 2026-07-16', before);
  const failed = [];
  if (r.lines[0].choices.length !== 0) failed.push('offered for a delivery');
  if (!(issue.warnings ?? []).some((x) => x.code === 'lot_expired')) failed.push('issued without lot_expired');
  if (alerts.length !== 1) failed.push('no alert');
  if (!before.includes('ALT')) failed.push('missing from lot_list expiryBefore');
  assert.deepEqual(failed, []);
});

test('defect 2, block mode: stock.expired_lot = block refuses the issue of a lot that ended on 31.12.2020', (t) => {
  const { w, ...s } = lotBook();
  w.must('settings_set', { key: 'stock.expired_lot', value: 'block', idempotencyKey: w.key('set') });
  const old = lotWithDay(w, s, 'ALT', '31.12.2020');
  if (old === null) return t.diagnostic('ACTUAL: the day is refused, no effect possible');
  const issue = w.run('inventory_move', { itemId: s.itemId, locationId: s.locationId, lotId: old, qty: -1, movementType: 'issue', effectiveDate: '2026-07-16', idempotencyKey: w.key('iss') });
  say(t, 'inventory_move issue under block', { ok: issue.ok, error: issue.error ?? null });
  assert.equal(issue.error, 'lot_expired');
});

test('defect 4: inventory_lot_trace without item_id names both items that share the number', (t) => {
  const { w, ...a } = lotBook('Kräutersalbe');
  const lotA = w.must('lot_create', { itemId: a.itemId, number: 'L-100', idempotencyKey: w.key('lot') }).lot;
  receive(w, a, lotA.id, 5);
  const b = stockItem(w, 0, 'Ringelblumenöl');
  const itemB = b.itemId;
  w.must('item_set_tracking_mode', { itemId: itemB, mode: 'lot', idempotencyKey: w.key('mode') });
  const lotB = w.must('lot_create', { itemId: itemB, number: 'L-100', idempotencyKey: w.key('lot') }).lot;
  receive(w, b, lotB.id, 7);
  const r = w.run('inventory_lot_trace', { lot_code: 'L-100' });
  say(t, 'inventory_lot_trace { lot_code: L-100 }', { ok: r.ok, found: r.found, lot: r.lot, movements: (r.movements ?? []).length, keys: Object.keys(r) });
  const text = JSON.stringify(r);
  assert.ok(text.includes(a.itemId) && text.includes(itemB), `the answer names ${text.includes(a.itemId) ? 'only the older item' : 'only the newer item'} and says nothing of the other`);
});

test('defect 5: lot_list with a savedViewId answers what the view filters', (t) => {
  const { w, ...s } = lotBook();
  const open = w.must('lot_create', { itemId: s.itemId, number: 'OFFEN', idempotencyKey: w.key('lot') }).lot;
  const held = w.must('lot_create', { itemId: s.itemId, number: 'GESPERRT', status: 'held', idempotencyKey: w.key('lot') }).lot;
  const view = w.must('create_saved_view', { entityKind: 'lot', name: 'Gesperrte Chargen', filters: { status: 'held' }, idempotencyKey: w.key('view') }).savedView;
  const r = w.run('lot_list', { savedViewId: view.viewId });
  say(t, 'lot_list { savedViewId }', r.ok ? r.lots.map((l) => [l.number, l.status]) : r);
  const missing = w.run('lot_list', { savedViewId: 'view_gibt_es_nicht' });
  say(t, 'lot_list { savedViewId: unknown }', missing.ok ? `ok, ${missing.lots.length} lots` : missing);
  assert.deepEqual(r.lots.map((l) => l.id), [held.id], `the view (status held) is not applied: ${open.number} comes too`);
  assert.equal(missing.ok, false, 'a view that does not exist answers every lot instead of an error');
});
