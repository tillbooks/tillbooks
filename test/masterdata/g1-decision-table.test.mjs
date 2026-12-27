// @ts-nocheck
/**
 * G1 re-cut v4.3, guard 5 (design `docs/planning/critics/g1-recut-design-v4-2012.md`): the decision table is the
 * fixture. Every row of `g1-golden/decision-table.fixture.mjs` runs against the one decider in
 * `src/core/sales/lineDecision.ts`: `decideLine` (A, B, L1, E3, X rows), the pure copy decision (E rows) and
 * `decideLines` on a synthetic book (C rows and the caller-label strip). Red until the module exists (build commit 2),
 * green against it from commit 3; a red row afterwards is a finding against the module, never a reason to edit the
 * row. SYNTHETIC BY CONSTRUCTION.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { DECIDE_LINE_ROWS, DECIDE_COPIED_ROWS, DECIDE_LINES_ROWS, DECIDE_REFILL_ROWS } from './g1-golden/decision-table.fixture.mjs';
import { book } from '../sales/so-w0-support.mjs';

const mod = await import('../../dist/core/sales/lineDecision.js').catch((e) => ({ missing: String(e.message ?? e) }));

/** The fixture's expectation in the decision's own shape. */
function expected(e) {
  if (e === 'legacy') return { kind: 'legacy' };
  if (e.refused) return { kind: 'refused', code: e.refused };
  const price = e.price === 'resolved' ? { source: 'resolved' } : e.price.kept !== undefined ? { source: 'kept', minor: e.price.kept } : { source: 'sent', minor: e.price.sent };
  return { kind: 'decided', stamp: e.stamp, keepId: e.keepId, quantityMilli: e.quantityMilli, price };
}

/** The decision, without the refusal's free-form detail. */
function actual(d) {
  if (d.kind === 'refused') return { kind: 'refused', code: d.code };
  if (d.kind === 'legacy') return { kind: 'legacy' };
  return { kind: d.kind, stamp: { ...d.stamp }, keepId: d.keepId, quantityMilli: d.quantityMilli, price: { ...d.price } };
}

function payload(line) {
  const { engineLabel, ...rest } = line;
  const out = { fill: false, ...rest };
  if (engineLabel !== undefined) out[mod.LABEL] = engineLabel;
  return out;
}

const name = (r, i) => `${r.row} ${r.on ? 'on' : 'off'} [${i}]: ${r.why}`;

test('the module exists (red before build commit 3)', () => {
  assert.equal(mod.missing, undefined, `src/core/sales/lineDecision.ts is not built: ${mod.missing}`);
});

DECIDE_LINE_ROWS.forEach((r, i) => {
  test(`decideLine ${name(r, i)}`, { skip: mod.missing !== undefined }, () => {
    const d = mod.decideLine(r.stored, payload(r.line), r.item, r.on, r.context, r.currencyChanges === true);
    assert.ok(Object.isFrozen(d), 'the decision is frozen');
    assert.deepEqual(actual(d), expected(r.expect));
    // r8 ruling (2): a units-off factor refusal carries the frozen field and reason, and every such row says so.
    if (!r.on && r.expect.refused === 'unit_factor_invalid') assert.ok(r.expect.field !== undefined && r.expect.reason !== undefined, 'the row names the frozen shape');
    if (r.expect.field !== undefined) assert.equal(d.detail.field, r.expect.field);
    if (r.expect.reason !== undefined) assert.equal(d.detail.reason, r.expect.reason);
  });
});

DECIDE_COPIED_ROWS.forEach((r, i) => {
  test(`decideCopy ${name(r, i)}`, { skip: mod.missing !== undefined }, () => {
    const d = mod.decideCopy(r.source, r.restated, r.on);
    assert.ok(Object.isFrozen(d), 'the decision is frozen');
    assert.deepEqual(actual(d), expected(r.expect));
  });
});

/** A synthetic book: «Mineral» in «piece», a box of 12 (when units are on). */
function world(on) {
  const w = book({ name: 'Tabelle Handel AG' });
  if (on) w.must('settings_set', { key: 'items.units', value: 'on', idempotencyKey: 'units-on' });
  const itemId = w.must('create_item', { name: 'Mineral 1 l', defaultUnitPriceMinor: 103, defaultTaxCode: 'UST81', unit: 'piece', idempotencyKey: 'i' }).item.id;
  if (on) w.must('item_unit_set', { itemId, unit: 'box', num: 12, den: 1, idempotencyKey: 'u' });
  return { w, itemId };
}

const realUnit = (u) => (u === 'Stk' ? 'piece' : u);
const realStamp = (s) => (s.kind === 'stock' ? s : { ...s, unit: realUnit(s.unit) });

DECIDE_LINES_ROWS.forEach((r, i) => {
  test(`decideLines ${name(r, i)}`, { skip: mod.missing !== undefined }, () => {
    const { w, itemId } = world(r.on);
    const stored = r.stored.map((s) => ({ ...s, itemId: 'itemId' in s ? s.itemId : itemId, stamp: realStamp(s.stamp) }));
    const lines = r.payload.map((l) => ({ itemId, ...l, ...(l.unit ? { unit: realUnit(l.unit) } : {}) }));
    const out = mod.decideLines(w.ctx, stored, lines, { idKey: 'id', context: r.context, currencyChanges: false, ...(r.linesField ? { linesField: r.linesField } : {}) });
    if (r.expect.refused) {
      assert.equal(out.ok, false, JSON.stringify(out));
      assert.equal(out.result.error, r.expect.refused);
      if (r.expect.frozen) assert.deepEqual(JSON.parse(JSON.stringify(out.result)), { ...r.expect.frozen, itemId });
      return;
    }
    assert.equal(out.ok, true, JSON.stringify(out));
    const got = out.lines.map((l) => (l[mod.DECIDED] === undefined ? 'legacy' : actual(l[mod.DECIDED])));
    assert.deepEqual(got, r.expect.decisions.map((e) => (e === 'legacy' ? 'legacy' : expected(e))));
    if (r.expect.noStringLabel) for (const l of out.lines) assert.equal(Object.prototype.hasOwnProperty.call(l, 'label'), false, 'a caller label is stripped');
  });
});

DECIDE_REFILL_ROWS.forEach((r, i) => {
  test(`decideRefill ${name(r, i)}`, { skip: mod.missing !== undefined }, () => {
    const { w, itemId } = world(r.on);
    const source = { ...r.source, itemId, stamp: realStamp(r.source.stamp) };
    const out = mod.decideRefill(w.ctx, source, { quantityMilli: r.source.quantityMilli, taxCode: 'UST81' }, { stockName: r.stockName });
    assert.equal(out.ok, true, JSON.stringify(out));
    if (r.expect === 'kept') {
      // v4.6: the caller copies the source as stored and reports it on `itemPriceKept` (the Serie run's shape).
      assert.deepEqual({ ...out }, { ok: true, kept: { error: 'setting_off', setting: 'items.units' } });
      return;
    }
    assert.equal(out.kept, undefined, JSON.stringify(out));
    const d = out.line[mod.DECIDED];
    assert.deepEqual(d === undefined ? 'legacy' : actual(d), r.expect === 'legacy' ? 'legacy' : expected({ ...r.expect, stamp: realStamp(r.expect.stamp) }));
    if (r.expect === 'legacy') assert.equal(out.line.unit, r.unit === undefined ? undefined : realUnit(r.unit));
    // A refill names no source of its own: no id key and no stray fill flag reach the verb's filler.
    assert.equal(Object.keys(out.line).some((k) => /^(id|refillSourceId|fill)$/.test(k)), false, JSON.stringify(out.line));
  });
});
