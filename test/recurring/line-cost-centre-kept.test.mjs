// @ts-nocheck
/**
 * A STORED LINE OF A SERIE KEEPS ITS COST CENTRE THROUGH A SAVE (US-A11.33 beside US-A12): the Studio's form shows none, so it
 * sends none, and a renamed Serie must still book its revenue under the cost centre of its lines. Invented data.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { call, runs, scheduleRow, serie, setSetting, tick, world } from './w2-support.mjs';

let n = 0;
const send = (w, verb, input) => call(w.deps, verb, { workspaceId: w.workspaceId, idempotencyKey: `cc-${(n += 1)}`, ...input });
const must = (r) => (assert.equal(r.ok, true, JSON.stringify(r)), r);
const LINE = { description: 'Miete Laden', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' };
/** The lines as the Studio's form sends them: with their ids, and no word of the cost centre. */
const form = (lines) => lines.map(({ costCenterId: _c, ...l }) => l);
const template = (w, s, column = 'lines_json') => JSON.parse(scheduleRow(w, s.id)[column]);
const centres = (list) => list.map((l) => l.costCenterId ?? null);

for (const units of ['off', 'on']) {
  const make = () => {
    const w = world(`cc${(n += 1)}`, { registered: true });
    setSetting(w, 'items.units', units);
    const cc = must(send(w, 'create_cost_center', { code: '100', name: 'Laden' })).costCenterId;
    return { w, cc, s: serie(w, { lines: [{ ...LINE, costCenterId: cc }, LINE] }) };
  };
  const update = (w, s, input) => send(w, 'update_recurring_schedule', { scheduleId: s.id, patch: {}, ...input });

  test(`units ${units}: a form that names no cost centre keeps it, twice, and the invoice books under it`, () => {
    const { w, cc, s } = make();
    const read = template(w, s);
    assert.ok(read.every((l) => typeof l.id === 'string'), 'a line with a cost centre can be named');
    for (const name of ['Laden A', 'Laden B']) must(update(w, s, { patch: { name, lines: form(read) } }));
    assert.deepEqual(centres(template(w, s)), [cc, null]);
    tick(w, '2026-07-02');
    const id = runs(w, s.id).at(-1).document_id;
    assert.deepEqual(w.deps.store.db.prepare('SELECT cost_center_id AS c FROM document_line WHERE document_id = ? ORDER BY position').all(id).map((r) => r.c), [cc, null]);
  });

  test(`units ${units}: null takes it off, another one replaces it, a new line has none`, () => {
    const { w, cc, s } = make();
    const other = must(send(w, 'create_cost_center', { code: '200', name: 'Büro' })).costCenterId;
    const [a, b] = template(w, s);
    must(update(w, s, { patch: { lines: [{ ...a, costCenterId: other }, b, { ...LINE, id: null }] } }));
    assert.deepEqual(centres(template(w, s)), [other, null, null]);
    must(update(w, s, { patch: { lines: [{ ...a, costCenterId: null }, b] } }));
    assert.deepEqual(centres(template(w, s)), [null, null]);
    assert.notEqual(cc, other);
  });

  test(`units ${units}: a list that names no line is asked which one it means, and writes nothing`, () => {
    const { w, s } = make();
    const before = JSON.stringify(scheduleRow(w, s.id));
    const r = update(w, s, { patch: { lines: [LINE, LINE] } });
    assert.deepEqual([r.error, r.position], ['line_ids_needed', 1]);
    assert.equal(JSON.stringify(scheduleRow(w, s.id)), before);
    must(update(w, s, { patch: { lines: [{ ...LINE, id: null }] } }));
    assert.deepEqual(centres(template(w, s)), [null]);
  });

  test(`units ${units}: the lines for the next invoice only keep theirs too`, () => {
    const { w, cc, s } = make();
    must(update(w, s, { nextOnly: [{ ...LINE, costCenterId: cc }] }));
    must(update(w, s, { nextOnly: form(template(w, s, 'next_only')) }));
    assert.deepEqual(centres(template(w, s, 'next_only')), [cc]);
  });
}
