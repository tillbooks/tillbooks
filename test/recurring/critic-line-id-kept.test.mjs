// @ts-nocheck
/**
 * The independent critic's probes on «a stored line of a Serie keeps its id» (judged at 12b54429f1). Each one asserts the
 * sound behaviour; F1 and F3 are the findings of
 * `docs/planning/lane-rulings/serie-discount-kept-critic.md`, repaired since. Invented data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { handleRest } from '../../dist/api/rest.js';
import { call, runs, scheduleRow, serie, setSetting, tick, world } from './w2-support.mjs';

const LINE = { description: 'Fensterreinigung', quantityMilli: 3000, unitPriceMinor: 1000, taxCode: 'UST81' };
let n = 0;
const send = (w, verb, input) => call(w.deps, verb, { workspaceId: w.workspaceId, idempotencyKey: `critic-${(n += 1)}`, ...input });
const must = (r) => (assert.equal(r.ok, true, JSON.stringify(r)), r);
const update = (w, s, input) => send(w, 'update_recurring_schedule', { scheduleId: s.id, patch: {}, ...input });
const door = (w, actor, verb, input) => handleRest(verb, { workspaceId: w.workspaceId, ...input }, { ...w.deps, actor }).body;
const template = (w, s) => JSON.parse(scheduleRow(w, s.id).lines_json);
const waiting = (w, s) => JSON.parse(scheduleRow(w, s.id).pending_change).lines;
const form = (lines) => lines.map(({ discount: _d, ...l }) => l);
const named = (lines) => lines.map((l) => [l.id, l.discount]);
const billed = (w, s, day = '2026-07-02') => {
  tick(w, day);
  return w.deps.store.db.prepare('SELECT line_total_minor AS net FROM document_line WHERE document_id = ? ORDER BY position').all(runs(w, s.id).at(-1).document_id).map((r) => r.net);
};
function units(w, value = 'on') {
  setSetting(w, 'items.units', value);
}
function boxed(w) {
  units(w);
  const itemId = must(send(w, 'create_item', { name: 'Sirup', defaultUnitPriceMinor: 100, defaultTaxCode: 'UST81', unit: 'piece' })).item.id;
  must(send(w, 'item_unit_set', { itemId, unit: 'box', num: 12, den: 1 }));
  return { itemId, line: { itemId, description: 'Sirup', unit: 'box', unitNum: 12, unitDen: 1, quantityMilli: 3000, unitPriceMinor: 1200, taxCode: 'UST81' } };
}

test('the planned lines, the full price behind an introductory price and a confirmed index carry the ids and the discounts of the template', () => {
  const discount = { amountMinor: 300, grows: false };
  const w = world('cw', { registered: true });
  const lines = [{ ...LINE, discount }, { ...LINE, description: 'Keller' }];
  const intro = serie(w, { lines });
  must(update(w, intro, { introductory: { periods: 2, lines: form(intro.lines).map((l) => ({ ...l, unitPriceMinor: 500 })) } }));
  assert.deepEqual([named(template(w, intro)), named(waiting(w, intro))], [named(intro.lines), named(intro.lines)]);
  assert.deepEqual(waiting(w, intro).map((l) => l.unitPriceMinor), [1000, 1000]);
  const index = serie(w, { lines });
  must(update(w, index, { patch: { indexation: 'percent', indexDate: '2026-07-01', indexPercentBp: 200 } }));
  tick(w, '2026-07-02');
  const confirm = { scheduleId: index.id, patch: {}, confirmIndex: {}, idempotencyKey: 'index-once' };
  const first = must(send(w, 'update_recurring_schedule', confirm));
  assert.deepEqual(named(waiting(w, index)), named(index.lines));
  // The repeat would refuse `no_index_due`; under its key it is answered and the clause moves on once.
  assert.deepEqual(send(w, 'update_recurring_schedule', confirm), first);
  assert.equal(JSON.parse(scheduleRow(w, index.id).indexation).indexDate, '2027-07-01');
});

test('a copied Serie mints ids of its own, so an id of the first one is unknown in it and in another company', () => {
  const w = world('cd', { registered: true });
  const s = serie(w, { lines: [{ ...LINE, discount: { percentBp: 1000 } }] });
  const copy = must(send(w, 'duplicate_recurring_schedule', { scheduleId: s.id })).schedule;
  assert.deepEqual(copy.lines[0].discount, { percentBp: 1000 });
  assert.notEqual(copy.lines[0].id, s.lines[0].id);
  for (const input of [{ patch: { lines: form(s.lines) } }, { patch: { lines: form(s.lines) }, effectiveFrom: '2026-09-01' }, { introductory: { periods: 1, lines: form(s.lines) } }]) {
    const before = JSON.stringify(scheduleRow(w, copy.id));
    assert.equal(update(w, copy, input).error, 'line_id_unknown');
    assert.equal(JSON.stringify(scheduleRow(w, copy.id)), before);
  }
  const other = { ...w, workspaceId: call(w.deps, 'create_workspace', { name: 'Zweite Muster AG', idempotencyKey: 'cd-two' }).workspaceId };
  must(send(other, 'vat_seed_defaults', {}));
  const contactId = must(send(other, 'create_contact', { partyRole: 'customer', name: 'Muster Kundin' })).contact.id;
  const theirs = must(send(other, 'create_recurring_schedule', { contactId, lines: [LINE], interval: 'monthly', anchorDate: '2026-07-01' })).schedule;
  assert.equal(update(other, theirs, { patch: { lines: form(s.lines) } }).error, 'line_id_unknown');
  // One key in two companies is two keys.
  must(update(w, s, { patch: { notes: 'eins' }, idempotencyKey: 'shared' }));
  assert.equal(must(update(other, theirs, { patch: { notes: 'zwei' }, idempotencyKey: 'shared' })).schedule.id, theirs.id);
  assert.equal(scheduleRow(other, theirs.id).notes, 'zwei');
});

test('a line stamped while units were on keeps its id, stamp and discount with units off, however often the form is saved', () => {
  const w = world('cu', { registered: true });
  const { line } = boxed(w);
  const s = serie(w, { lines: [{ ...line, discount: { amountMinor: 300, grows: true } }, { ...LINE, discount: { percentBp: 500 } }] });
  units(w, 'off');
  for (let i = 0; i < 3; i += 1) {
    must(update(w, s, { patch: { lines: form(s.lines) } }));
    assert.deepEqual(template(w, s), s.lines);
  }
});

test('another unit and another article under a kept id: the unit carries what comes off, the article takes it away, twice as once', () => {
  const w = world('ca', { registered: true });
  const { line } = boxed(w);
  const other = must(send(w, 'create_item', { name: 'Tee', defaultUnitPriceMinor: 200, defaultTaxCode: 'UST81', unit: 'piece' })).item.id;
  const s = serie(w, { lines: [{ ...line, discount: { amountMinor: 300, grows: true } }] });
  const [{ id }] = s.lines;
  const pieces = { ...line, id, unit: 'piece', unitNum: 1, unitDen: 1, quantityMilli: 36_000, unitPriceMinor: 100 };
  for (let i = 0; i < 2; i += 1) {
    must(update(w, s, { patch: { lines: [pieces] } }));
    assert.deepEqual(named(template(w, s)), [[id, { amountMinor: 300, grows: true, quantityMilli: 36_000 }]]);
  }
  for (let i = 0; i < 2; i += 1) {
    must(update(w, s, { patch: { lines: [{ ...pieces, itemId: other }] } }));
    assert.deepEqual(named(template(w, s)), [[id, undefined]]);
  }
});

test('an agent files the change once: the same call again while it waits answers the same Vorschlag, and after the approval nothing is written twice', () => {
  const w = world('cv', { registered: true });
  const s = serie(w, { lines: [{ ...LINE, discount: { percentBp: 1000 } }] });
  const change = { scheduleId: s.id, patch: { lines: form(s.lines).map((l) => ({ ...l, description: 'Fenster und Rahmen' })) }, idempotencyKey: 'vorschlag' };
  assert.deepEqual([door(w, 'agent', 'update_recurring_schedule', { ...change, idempotencyKey: undefined })].map((r) => [r.error, r.field]), [['invalid_input', 'idempotencyKey']]);
  const filed = door(w, 'agent', 'update_recurring_schedule', change);
  assert.equal(filed.drafted, true, JSON.stringify(filed));
  assert.equal(door(w, 'agent', 'update_recurring_schedule', change).actionId, filed.actionId);
  must(call({ ...w.deps, actor: 'studio' }, 'approve_drafted_action', { workspaceId: w.workspaceId, actionId: filed.actionId }));
  assert.deepEqual(named(template(w, s)), named(s.lines));
  const after = JSON.stringify(scheduleRow(w, s.id));
  door(w, 'agent', 'update_recurring_schedule', change);
  assert.equal(JSON.stringify(scheduleRow(w, s.id)), after);
  assert.equal(w.deps.store.db.prepare('SELECT COUNT(*) AS n FROM agent_action WHERE workspace_id = ?').get(w.workspaceId).n, 1);
  // The key with another change is refused, never answered with the first one.
  assert.equal(door(w, 'studio', 'update_recurring_schedule', { ...change, patch: { notes: 'anders' } }).error, 'idempotency_key_conflict');
});

test('F1: a Serie read before it had a discount, saved from that reading after somebody gave one: the discount stands, or the save is refused', () => {
  const w = world('f1', { registered: true });
  const s = serie(w, { lines: [LINE] });
  must(update(w, s, { patch: { lines: [{ ...s.lines[0], discount: { percentBp: 1000 } }] } }));
  update(w, s, { patch: { notes: 'Schlüssel beim Hauswart', lines: s.lines } });
  assert.deepEqual(billed(w, s), [2700]);
});

for (const [name, change] of [
  ['units are switched off', (w) => units(w, 'off')],
  ['the box holds 10 now', (w, itemId) => must(send(w, 'item_unit_set', { itemId, unit: 'box', num: 10, den: 1, reason: 'Neue Packung' }))],
]) {
  test(`F3: a one-off line goes back as it was read, also when ${name}`, () => {
    const w = world(`f3${(n += 1)}`, { registered: true });
    const { itemId, line } = boxed(w);
    const s = serie(w, { lines: [LINE] });
    const stored = must(update(w, s, { nextOnly: [{ ...line, discount: { percentBp: 1000 } }] })).schedule.nextOnly;
    change(w, itemId);
    const again = must(update(w, s, { nextOnly: [{ ...stored[0], description: 'Sirup, Holunder' }] })).schedule.nextOnly;
    assert.deepEqual(again, [{ ...stored[0], description: 'Sirup, Holunder' }]);
  });
}

// Round 2, judged at eaad1cd99b.

test('line_ids_needed: only where a stored discount is named by nobody and the line sent says neither', () => {
  const w = world('r2n', { registered: true });
  const s = serie(w, { lines: [{ ...LINE, discount: { percentBp: 1000 } }, { ...LINE, description: 'Keller' }] });
  const [first, second] = form(s.lines);
  const before = JSON.stringify(scheduleRow(w, s.id));
  const refused = update(w, s, { patch: { lines: [second, LINE] } });
  assert.deepEqual([refused.error, refused.field, refused.storedLine?.id], ['line_ids_needed', 'lines[2].id', first.id]);
  assert.equal(update(w, s, { patch: { lines: [LINE] }, effectiveFrom: '2026-09-01' }).error, 'line_ids_needed');
  assert.equal(JSON.stringify(scheduleRow(w, s.id)), before);
  // The discounted line is named, or is gone from a set whose other lines are named or say what they are.
  for (const lines of [[first, LINE], [second], [{ ...LINE, id: null }], [{ ...LINE, discount: null }]]) {
    const t = serie(w, { lines: s.lines.map(({ id: _id, ...l }) => l) });
    const ids = { [first.id]: t.lines[0].id, [second.id]: t.lines[1].id };
    must(update(w, t, { patch: { lines: lines.map((l) => (typeof l.id === 'string' ? { ...l, id: ids[l.id] } : l)) } }));
  }
  // With units on every line has an id: a set without a discount is still replaced without one.
  units(w);
  const plain = serie(w, { lines: [LINE] });
  assert.equal(typeof plain.lines[0].id, 'string');
  must(update(w, plain, { patch: { lines: [{ ...LINE, description: 'Neu' }] } }));
});

test('the id of a one-off line stays with the Serie: not in the preview, a copy, the template or on the invoice', () => {
  const w = world('r2o', { registered: true });
  const { line } = boxed(w);
  const s = serie(w, { lines: [LINE] });
  const [one] = must(update(w, s, { nextOnly: [{ ...line, discount: { percentBp: 1000 } }] })).schedule.nextOnly;
  assert.equal(typeof one.id, 'string');
  must(update(w, s, { patch: { lines: [{ ...s.lines[0], unitPriceMinor: 2000 }] }, effectiveFrom: '2026-08-01' }));
  assert.deepEqual(waiting(w, s).map((l) => l.id), [s.lines[0].id]);
  assert.equal(JSON.stringify(must(send(w, 'preview_recurring_invoice', { scheduleId: s.id })).lines).includes(one.id), false);
  assert.deepEqual(must(send(w, 'duplicate_recurring_schedule', { scheduleId: s.id })).schedule.nextOnly ?? [], []);
  assert.equal(update(w, s, { patch: { lines: [{ ...LINE, id: one.id }] } }).error, 'line_id_unknown');
  assert.equal(update(w, s, { nextOnly: [s.lines[0]] }).error, 'line_id_unknown');
  assert.deepEqual(billed(w, s), [3000, 3240]);
  assert.equal(w.deps.store.db.prepare('SELECT COUNT(*) AS n FROM document_line WHERE id = ?').get(one.id).n, 0);
  // It went with a draft: a form that still holds it cannot order it a second time.
  assert.equal(update(w, s, { nextOnly: [form([one])[0]] }).error, 'one_off_in_draft');
});

test('R2-5: a one-off line in boxes stored without an id, units switched off since: refused, nothing written, and it can be taken out and added again', () => {
  const w = world('r2l', { registered: true });
  const { line } = boxed(w);
  const s = serie(w, { lines: [LINE] });
  w.deps.store.db.prepare('UPDATE recurring_schedule SET next_only = ? WHERE id = ?').run(JSON.stringify([line]), s.id);
  units(w, 'off');
  const before = w.deps.store.db.prepare('SELECT next_only FROM recurring_schedule WHERE id = ?').get(s.id);
  // The form words it: «Entferne diese Position und füge sie neu hinzu.» A new one-off line can name no unit then.
  assert.equal(update(w, s, { nextOnly: [{ ...line, description: 'Sirup, Holunder' }] }).error, 'unit_factor_invalid');
  assert.deepEqual(w.deps.store.db.prepare('SELECT next_only FROM recurring_schedule WHERE id = ?').get(s.id), before);
  const { unit: _u, unitNum: _n, unitDen: _d, itemId: _i, ...typed } = line;
  assert.equal(update(w, s, { nextOnly: [{ ...typed, id: null, description: 'Sirup, Holunder' }] }).error, undefined);
});

test('R3-2: units off, a fill that names the stock unit at 1/1 is stored in it, as an offer takes it', () => {
  const w = world('r3s', { registered: true });
  const { itemId } = boxed(w);
  units(w, 'off');
  const s = serie(w, { lines: [LINE] });
  const before = JSON.stringify(scheduleRow(w, s.id));
  const lines = [{ itemId, quantityMilli: 1000, fillFromItem: true, unit: 'piece', unitNum: 1, unitDen: 1 }];
  const answer = door(w, 'studio', 'update_recurring_schedule', { scheduleId: s.id, patch: { lines, notes: 'neu' }, idempotencyKey: 'r3s' });
  if (answer.ok !== true) assert.equal(JSON.stringify(scheduleRow(w, s.id)), before, 'nothing is half written');
  assert.equal(answer.error, undefined);
});

// Round 4, judged at 7379bbdcb: units off, the engine fills a line that names the stock unit at 1/1.

test('U5: create, lines, a dated change, an introductory price and a one-off line store the same as with the name alone, and the invoice bills it', () => {
  const named = (l) => ({ itemId: l.itemId, unit: l.unit, unitNum: l.unitNum, price: l.unitPriceMinor, quantity: l.quantityMilli });
  const all = (unit) => {
    const w = world(`r4${(n += 1)}`, { registered: true });
    const { itemId } = boxed(w);
    units(w, 'off');
    const line = { itemId, quantityMilli: 3000, fillFromItem: true, ...unit };
    const s = () => serie(w, { lines: [{ ...LINE, discount: { percentBp: 1000 } }] });
    const [now, dated, intro, once] = [s(), s(), s(), s()];
    const made = serie(w, { lines: [line] });
    must(update(w, now, { patch: { lines: [{ ...line, id: now.lines[0].id }] } }));
    must(update(w, dated, { patch: { lines: [{ ...line, id: dated.lines[0].id }] }, effectiveFrom: '2026-08-01' }));
    must(update(w, intro, { introductory: { periods: 1, lines: [{ ...line, id: intro.lines[0].id }] } }));
    must(update(w, once, { nextOnly: [line] }));
    const stored = [made, now, intro].map((x) => named(template(w, x)[0])).concat(named(waiting(w, dated)[0]), named(JSON.parse(scheduleRow(w, once.id).next_only)[0]));
    return { stored, bills: [billed(w, now), billed(w, once), billed(w, intro)] };
  };
  const whole = all({ unit: ' piece ', unitNum: 1, unitDen: 1 });
  assert.deepEqual(whole, all({ unit: 'piece' }));
  assert.deepEqual(whole.stored, Array(5).fill({ itemId: whole.stored[0].itemId, unit: 'piece', unitNum: undefined, price: 100, quantity: 3000 }));
  assert.deepEqual(whole.bills, [[300], [2700, 300], [300]]);
});

test('U5 takes nothing else: another unit, another factor, a line with its price and an article of another company are answered as before', () => {
  const w = world('r4o', { registered: true });
  const { itemId } = boxed(w);
  units(w, 'off');
  const s = serie(w, { lines: [{ ...LINE, discount: { percentBp: 1000 } }] });
  const other = { ...w, workspaceId: call(w.deps, 'create_workspace', { name: 'Zweite Muster AG', idempotencyKey: 'r4o-two' }).workspaceId };
  must(send(other, 'vat_seed_defaults', {}));
  const theirs = must(send(other, 'create_item', { name: 'Tee', defaultUnitPriceMinor: 200, defaultTaxCode: 'UST81', unit: 'piece' })).item.id;
  const before = JSON.stringify(scheduleRow(w, s.id));
  const stock = { unit: 'piece', unitNum: 1, unitDen: 1 };
  const answers = [
    { itemId, fillFromItem: true, unit: 'box', unitNum: 12, unitDen: 1 },
    { itemId, fillFromItem: true, unit: 'box', unitNum: 1, unitDen: 1 },
    { itemId, fillFromItem: true, ...stock, unitNum: 2 },
    { itemId: theirs, fillFromItem: true, ...stock },
    { itemId: theirs, fillFromItem: true, unit: 'piece' },
  ].map((line) => update(w, s, { patch: { lines: [{ ...line, id: s.lines[0].id }] } }).error);
  assert.deepEqual(answers, ['unit_factor_invalid', 'unit_factor_invalid', 'unit_factor_invalid', 'unit_factor_invalid', 'not_found']);
  assert.equal(JSON.stringify(scheduleRow(w, s.id)), before);
  // A line that sends its price keeps to the decider: the stock unit, stored without a unit.
  must(update(w, s, { patch: { lines: [{ itemId, description: 'Sirup', unitPriceMinor: 250, quantityMilli: 1500, taxCode: 'UST81', ...stock, id: s.lines[0].id }] } }));
  assert.deepEqual(template(w, s).map((l) => [l.unit, l.unitNum, l.unitPriceMinor, l.quantityMilli]), [[undefined, undefined, 250, 1500]]);
});

test('U5: an agent files the line with the stock unit at 1/1, units off; the approval stores it', () => {
  const w = world('r4a', { registered: true });
  const { itemId } = boxed(w);
  units(w, 'off');
  const s = serie(w, { lines: [LINE] });
  const filed = door(w, 'agent', 'update_recurring_schedule', { scheduleId: s.id, patch: { lines: [{ itemId, quantityMilli: 2000, fillFromItem: true, unit: 'piece', unitNum: 1, unitDen: 1 }] }, idempotencyKey: 'r4a' });
  assert.equal(filed.drafted, true, JSON.stringify(filed));
  must(call({ ...w.deps, actor: 'studio' }, 'approve_drafted_action', { workspaceId: w.workspaceId, actionId: filed.actionId }));
  assert.deepEqual(billed(w, s), [200]);
});

test('U5: a line stored in boxes and filled by its stock unit at 1/1, units off since, becomes pieces at the price of a piece and keeps its discount', () => {
  const w = world('r4b', { registered: true });
  const { itemId, line } = boxed(w);
  const s = serie(w, { lines: [{ ...line, discount: { percentBp: 1000 } }] });
  units(w, 'off');
  must(update(w, s, { patch: { lines: [{ id: s.lines[0].id, itemId, fillFromItem: true, quantityMilli: 3000, unit: 'piece', unitNum: 1, unitDen: 1 }] } }));
  assert.deepEqual(template(w, s).map((l) => [l.id, l.unit, l.unitNum, l.unitPriceMinor, l.discount]), [[s.lines[0].id, 'piece', undefined, 100, { percentBp: 1000 }]]);
  assert.deepEqual(billed(w, s), [270]);
});
