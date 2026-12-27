// @ts-nocheck
/**
 * D00 US-D00.14a (A13), the second suite of an item's expense account and input VAT code: what the non-author review
 * found and the guards its mutations showed were not held. MONEY PATH.
 *
 *  - an import code (Einfuhrsteuer) says "the amount IS the assessed tax": it is never an item's code, and a stored one
 *    fills no line;
 *  - an item TWICE on an order: a stored code or account stays with its line only on an unambiguous match, else the line
 *    is resolved again and a warning names it. With nothing filled on the item the answer is the old engine's
 *    (`fixtures/item-purchase-twice.golden.json`, written against `afc30f8b5`);
 *  - the guards one by one: stock and valuation, projects and codes on split lines, registration, requisition, tenant, pins.
 *
 * Every name and amount is invented.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { handleRest } from '../../dist/api/rest.js';
import { orderLineAccount } from '../../dist/core/purchase/itemPurchaseFill.js';
import { DAY, billOf, billed, order, poLines, received, runTwice, world } from './item-purchase-world.mjs';

const TWICE = JSON.parse(readFileSync(new URL('./fixtures/item-purchase-twice.golden.json', import.meta.url), 'utf8'));
const plain = (v) => JSON.parse(JSON.stringify(v));
const patch = (s, itemId, values) => s.must('update_item', { itemId, patch: values });
const reasons = (r) => (r.warnings ?? []).map((w) => [w.code, w.position, w.reason]);
/** A value on an item that no verb admits (it was stored before the rule, or by another tool). */
const rawCode = (s, itemId, code) => s.db.prepare('UPDATE item SET purchase_tax_code = ? WHERE workspace_id = ? AND id = ?').run(code, s.workspaceId, itemId);
const expense = (s, line, extra = {}) =>
  s.run('record_expense', { vendorId: s.domestic, billDate: DAY, lines: [{ itemId: s.goods, text: 'Leimholz', amountMinor: 108100, ...line }], idempotencyKey: s.key('ex'), ...extra });
const line = (s, qty, extra = {}) => ({ itemId: s.goods, qty, unitPriceRappen: 1000 * qty, ...extra });
const edit = (s, poId, lines, extra = {}) => s.must('po_upsert', { poId, ...(lines === null ? {} : { lines }), idempotencyKey: s.key('ed'), ...extra });
const pairs = (s, poId) => poLines(s, poId).map((l) => [l.code, l.account]);

// --- F1: an import code is the customs document's ---------------------------------------------------------------------

test('an import code stored on an item fills no line, domestic or foreign, and a warning says so', () => {
  const s = world();
  s.db.prepare('UPDATE item SET expense_account_id = ? WHERE id IN (?, ?)').run(s.acc('4400'), s.goods, s.service);
  for (const id of [s.goods, s.service]) rawCode(s, id, 'IMPORT');
  const home = order(s, [{ itemId: s.goods, qty: 10, unitPriceRappen: 10000 }]);
  assert.deepEqual(reasons(home), [['item_tax_code_skipped', 1, 'import_code']]);
  assert.deepEqual(pairs(s, home.poId), [['VST-M', '4400']], 'the twin of the sales code, as without a code on the item');
  received(s, home.poId);
  // CHF 1'000.00 net at 8.1 %: the cost is a cost and the Vorsteuer 81.00, never the whole amount.
  assert.deepEqual(billed(s, home.poId).bills[0].legs, [['4400', 100000, 0, 'VST-M', 100000, 8100], ['1170', 8100, 0, null, null, null], ['2000', 0, 108100, null, null, null]]);
  const typed = expense(s, {});
  assert.equal(typed.error, 'needs_tax_code', 'a typed bill line guesses nothing');
  assert.deepEqual(reasons(typed), [['item_tax_code_skipped', 1, 'import_code']]);
  // Abroad, with the Bezugsteuer prefill off, the item is asked for a service: still no import code.
  s.set('purchasing.reverse_charge_default', 'off');
  const abroad = order(s, [{ itemId: s.service, qty: 1, unitPriceRappen: 10000 }], { supplierContactId: s.foreign });
  assert.deepEqual(reasons(abroad), [['item_tax_code_skipped', 1, 'import_code']]);
  assert.equal(poLines(s, abroad.poId)[0].code, 'VST-M', 'what the line answered without a code on the item');
  assert.equal(expense(s, { itemId: s.service }, { vendorId: s.foreign }).error, 'needs_tax_code');
  // Typed on the line it is a person's choice, as before.
  assert.equal(poLines(s, order(s, [{ itemId: s.goods, qty: 1, unitPriceRappen: 100, taxCode: 'IMPORT' }]).poId)[0].code, 'IMPORT');
});

// --- F2: the same item twice ------------------------------------------------------------------------------------------

for (const registered of [true, false]) {
  test(`the same item twice, nothing filled: every edit answers what the old engine did (${registered ? 'registered' : 'not registered'})`, () => {
    const old = TWICE[registered ? 'registered' : 'unregistered'];
    // One answer is wanted differently since (D02 section 7e): an order moved to EUR converts CHF 20.00 to the EUR 21.05 a person
    // reads, so two of them are 42.10. The old engine multiplied a hidden rate and answered 42.11.
    const [one, two] = old.currency.lines;
    assert.deepEqual([two.total, two.base], [4211, 4001]);
    assert.deepEqual(plain(runTwice(world({ registered }))), { ...old, currency: { ...old.currency, lines: [one, { ...two, total: 4210, base: 4000 }] } });
  });
}

/** An order with the item twice: line 1 «no MWST» on 4400, line 2 the item's VST-M26 on 6500. The item says VST-M on 6000 now. */
function twice() {
  const s = world();
  patch(s, s.goods, { expenseAccountId: s.acc('4400'), purchaseTaxCode: 'VST-M26' });
  const poId = order(s, [line(s, 1, { taxCode: 'none' }), line(s, 2)]).poId;
  s.db.prepare('UPDATE po_line SET expense_account_id = ? WHERE workspace_id = ? AND po_id = ? AND qty = 2').run(s.acc('6500'), s.workspaceId, poId);
  patch(s, s.goods, { expenseAccountId: s.acc('6000'), purchaseTaxCode: 'VST-M' });
  assert.deepEqual(pairs(s, poId), [['none', '4400'], ['VST-M26', '6500']]);
  return { s, poId };
}

/** The same order, its lines told apart by a text or by a project. */
function told(field = 'description') {
  const { s, poId } = twice();
  const [a, b] = ['Tischplatte', 'Regal'].map((name) => (field === 'description' ? name : s.must('project_create', { contactId: s.domestic, name, code: name.slice(0, 3), idempotencyKey: s.key('pr') }).project.id));
  const column = field === 'projectId' ? 'project_id' : 'description';
  const [first, second] = s.db.prepare('SELECT id FROM po_line WHERE po_id = ? ORDER BY sort').all(poId);
  s.db.prepare(`UPDATE po_line SET ${column} = ? WHERE id = ?`).run(a, first.id);
  s.db.prepare(`UPDATE po_line SET ${column} = ? WHERE id = ?`).run(b, second.id);
  return { s, poId, A: (qty) => line(s, qty, { [field]: a }), B: (qty) => line(s, qty, { [field]: b }) };
}
const FRESH = ['VST-M', '6000'];
const RESET = (...positions) => positions.map((p) => ['line_tax_code_reset', p, 'line_match_ambiguous']).concat(positions.map((p) => ['line_expense_account_reset', p, 'line_match_ambiguous']));

test('the same item twice: a removed or swapped line that its text names takes its own code and account with it', () => {
  const { s, poId, A, B } = told();
  assert.equal(edit(s, poId, [B(2), A(1)]).warnings, undefined);
  assert.deepEqual(pairs(s, poId), [['VST-M26', '6500'], ['none', '4400']], 'swapped');
  assert.equal(edit(s, poId, [A(1)]).warnings, undefined);
  assert.deepEqual(pairs(s, poId), [['none', '4400']], 'the first one removed');
  const again = told();
  assert.equal(edit(again.s, again.poId, [again.B(2)]).warnings, undefined);
  assert.deepEqual(pairs(again.s, again.poId), [['VST-M26', '6500']], 'the other one removed');
  received(again.s, again.poId);
  assert.deepEqual(billed(again.s, again.poId).bills[0].head.slice(2, 6), ['VST-M26', '6500', 4000, 104]);
  // The last line removed without any text: the first stands where it stood.
  const plainOne = twice();
  assert.equal(edit(plainOne.s, plainOne.poId, [line(plainOne.s, 1)]).warnings, undefined);
  assert.deepEqual(pairs(plainOne.s, plainOne.poId), [['none', '4400']]);
});

test('the same item twice: quantities exchanged are no lines swapped, no value moves and every reset is named', () => {
  for (const field of ['description', 'projectId']) {
    const both = told(field);
    assert.deepEqual(reasons(edit(both.s, both.poId, [both.A(2), both.B(1)])), RESET(1, 2), field);
    assert.deepEqual(pairs(both.s, both.poId), [FRESH, FRESH], field);
    const removed = told(field);
    assert.deepEqual(reasons(edit(removed.s, removed.poId, [removed.A(2)])), RESET(1), field);
    assert.deepEqual(pairs(removed.s, removed.poId), [FRESH], field);
    const moved = told(field);
    edit(moved.s, moved.poId, [moved.B(1), moved.A(2)]);
    assert.deepEqual(pairs(moved.s, moved.poId), [FRESH, FRESH], `${field}: exchanged and moved`);
  }
  // Without a text the two cannot be told apart, and an edited text names neither.
  const { s, poId } = twice();
  assert.deepEqual(reasons(edit(s, poId, [line(s, 2), line(s, 1)])), RESET(1, 2));
  assert.deepEqual(pairs(s, poId), [FRESH, FRESH]);
  const texts = told();
  assert.deepEqual(reasons(edit(texts.s, texts.poId, [line(texts.s, 2, { description: 'neu 1' }), line(texts.s, 1, { description: 'neu 2' })])), RESET(1, 2));
  const same = told();
  assert.deepEqual(reasons(edit(same.s, same.poId, [same.B(2), same.B(1)])), RESET(1, 2), 'one text on two lines names none');
  const shared = told();
  shared.s.db.prepare("UPDATE po_line SET description = 'Tischplatte' WHERE po_id = ?").run(shared.poId);
  assert.deepEqual(reasons(edit(shared.s, shared.poId, [shared.A(2), shared.B(1)])), RESET(1, 2), 'nor does a text two stored lines share');
  const half = told();
  assert.deepEqual(reasons(edit(half.s, half.poId, [half.B(2), line(half.s, 1)])), RESET(1, 2), 'nor does a text beside a line without one');
});

test('one stored line, raised, with a new line that looks like it was: both are asked again and named', () => {
  const s = world();
  patch(s, s.goods, { expenseAccountId: s.acc('4400') });
  const poId = order(s, [line(s, 1, { taxCode: 'none', description: 'Tischplatte' })]).poId;
  patch(s, s.goods, { expenseAccountId: s.acc('6000'), purchaseTaxCode: 'VST-M' });
  const r = edit(s, poId, [line(s, 2, { description: 'Tischplatte' }), line(s, 1, { description: 'Regal' })]);
  assert.deepEqual(reasons(r), RESET(1, 2));
  assert.deepEqual(pairs(s, poId), [FRESH, FRESH]);
});

test('a line that stands in the place of another, whose text a second line carries, does not take its values', () => {
  for (const [stored, edited, at] of [
    // The raised line named last, a new one with its old quantity in its place.
    [[[1, 'Tischplatte']], [[1, 'Regal'], [2, 'Tischplatte']], 0],
    [[[1, 'Tischplatte'], [2, 'Regal']], [[1, 'Neu'], [2, 'Regal'], [5, 'Tischplatte']], 0],
    // Only one of the two has a text, and it says where the quantities went.
    [[[1, 'Tischplatte'], [2]], [[1], [2, 'Tischplatte']], 0],
  ]) {
    const s = world();
    patch(s, s.goods, { expenseAccountId: s.acc('4400'), purchaseTaxCode: 'VST-M26' });
    const make = ([qty, description], more = {}) => line(s, qty, { ...(description === undefined ? {} : { description }), ...more });
    const poId = order(s, stored.map((l, i) => make(l, i === 0 ? { taxCode: 'none' } : {}))).poId;
    patch(s, s.goods, { expenseAccountId: s.acc('6000'), purchaseTaxCode: 'VST-M' });
    const r = edit(s, poId, edited.map((l) => make(l)));
    assert.equal(poLines(s, poId)[at].code, 'VST-M', JSON.stringify(edited));
    assert.ok(reasons(r).some(([code, position]) => code === 'line_tax_code_reset' && position === at + 1), JSON.stringify(r.warnings));
    const last = edited.length - 1;
    assert.equal(poLines(s, poId)[last].code, 'VST-M');
    assert.ok(reasons(r).some(([code, position]) => code === 'line_tax_code_reset' && position === last + 1), JSON.stringify(r.warnings));
  }
});

test('a text two stored lines share marks neither: a line that stands where it stood keeps its values', () => {
  const { s, poId, A } = told();
  s.db.prepare("UPDATE po_line SET description = 'Tischplatte' WHERE po_id = ?").run(poId);
  assert.equal(edit(s, poId, [line(s, 1), A(2)]).warnings, undefined);
  assert.deepEqual(pairs(s, poId), [['none', '4400'], ['VST-M26', '6500']]);
});

test('two stored lines alike, or two named lines alike: no value is taken blindly', () => {
  const alike = () => {
    const s = world();
    patch(s, s.goods, { purchaseTaxCode: 'VST-M' });
    return { s, poId: order(s, [line(s, 1, { taxCode: 'none' }), line(s, 1, { taxCode: 'VST-M26' })]).poId };
  };
  const one = alike();
  assert.deepEqual(edit(one.s, one.poId, [line(one.s, 1)]).warnings.map((w) => [w.code, w.taxCode, w.previous]), [['line_tax_code_reset', 'VST-M', ['none', 'VST-M26']]]);
  assert.equal(poLines(one.s, one.poId)[0].code, 'VST-M');
  const { s, poId } = twice();
  assert.deepEqual(reasons(edit(s, poId, [line(s, 1), line(s, 1)])), RESET(1, 2), 'two named lines equal to one stored');
  assert.deepEqual(pairs(s, poId), [FRESH, FRESH]);
});

test('a reset is judged on the day of the order: a code of the item that is valid only later is not what the line gets', () => {
  const s = world();
  const poId = order(s, [line(s, 1)], { orderDate: '2026-06-01' }).poId;
  patch(s, s.goods, { purchaseTaxCode: 'VST-M26' });
  s.db.prepare("UPDATE tax_code SET valid_from = '2026-07-01' WHERE workspace_id = ? AND code = 'VST-M26'").run(s.workspaceId);
  const r = edit(s, poId, [line(s, 3), line(s, 4)]);
  assert.deepEqual(poLines(s, poId).map((l) => l.code), ['VST-M', 'VST-M'], 'what they had');
  assert.deepEqual([...new Set(r.warnings.map((w) => w.code))], ['item_tax_code_skipped'], 'so no reset is named');
});

test('the same item twice: a line that matches none is resolved again and named, never given the other line\'s values', () => {
  const { s, poId } = twice();
  const r = edit(s, poId, [line(s, 3), line(s, 2)]);
  assert.deepEqual(pairs(s, poId), [['VST-M', '6000'], ['VST-M26', '6500']], 'line 1 asks the item, line 2 is itself');
  assert.deepEqual(reasons(r), [['line_tax_code_reset', 1, 'line_match_ambiguous'], ['line_expense_account_reset', 1, 'line_match_ambiguous']]);
  assert.deepEqual([r.warnings[0].itemId, r.warnings[0].taxCode, r.warnings[0].previous], [s.goods, 'VST-M', ['none']]);
  assert.deepEqual([r.warnings[1].itemId, r.warnings[1].accountNumber, r.warnings[1].previous], [s.goods, '6000', ['4400']]);
  // Two lines alike in quantity and price are no exact match either.
  const twin = twice();
  edit(twin.s, twin.poId, [line(twin.s, 1, { taxCode: 'none' }), { ...line(twin.s, 1), taxCode: 'VST-M26' }]);
  twin.s.db.prepare('UPDATE po_line SET expense_account_id = ? WHERE po_id = ? AND tax_code = ?').run(twin.s.acc('4400'), twin.poId, 'none');
  twin.s.db.prepare('UPDATE po_line SET expense_account_id = ? WHERE po_id = ? AND tax_code = ?').run(twin.s.acc('6500'), twin.poId, 'VST-M26');
  const both = edit(twin.s, twin.poId, [line(twin.s, 1), line(twin.s, 1)]);
  assert.deepEqual(pairs(twin.s, twin.poId), [['VST-M', '6000'], ['VST-M', '6000']]);
  assert.equal(both.warnings.length, 4);
});

test('more lines than are stored: none of the unlike ones inherits the stored value, and an equal line keeps it', () => {
  const s = world();
  patch(s, s.goods, { expenseAccountId: s.acc('4400'), purchaseTaxCode: 'VST-M26' });
  const poId = order(s, [line(s, 1)]).poId;
  patch(s, s.goods, { expenseAccountId: s.acc('6000'), purchaseTaxCode: 'VST-M' });
  assert.equal(edit(s, poId, [line(s, 1), line(s, 3)]).warnings, undefined);
  assert.deepEqual(pairs(s, poId), [['VST-M26', '4400'], ['VST-M', '6000']]);
  const other = world();
  patch(other, other.goods, { expenseAccountId: other.acc('4400'), purchaseTaxCode: 'VST-M26' });
  const id = order(other, [line(other, 1)]).poId;
  patch(other, other.goods, { expenseAccountId: other.acc('6000'), purchaseTaxCode: 'VST-M' });
  assert.equal(edit(other, id, [line(other, 2), line(other, 3)]).warnings.length, 4);
  assert.deepEqual(pairs(other, id), [['VST-M', '6000'], ['VST-M', '6000']]);
});

test('the same item twice with the same values: they stay whatever the quantities, and an added line asks the item', () => {
  const s = world();
  patch(s, s.goods, { expenseAccountId: s.acc('4400'), purchaseTaxCode: 'VST-M26' });
  const poId = order(s, [line(s, 1), line(s, 2)]).poId;
  patch(s, s.goods, { expenseAccountId: s.acc('6000'), purchaseTaxCode: 'VST-M' });
  assert.equal(edit(s, poId, [line(s, 5), line(s, 6)]).warnings, undefined);
  assert.deepEqual(pairs(s, poId), [['VST-M26', '4400'], ['VST-M26', '4400']]);
  assert.equal(edit(s, poId, [line(s, 6), line(s, 5), line(s, 7)]).warnings, undefined);
  assert.deepEqual(pairs(s, poId), [['VST-M26', '4400'], ['VST-M26', '4400'], ['VST-M', '6000']], 'two exact, one new');
  // Three stored, all changed and one more: which one is new cannot be told.
  const four = edit(s, poId, [line(s, 8), line(s, 9), line(s, 10), line(s, 11)]);
  assert.deepEqual(pairs(s, poId), Array(4).fill(['VST-M', '6000']));
  assert.equal(four.warnings.length, 8);
});

test('one line of the item: it keeps its values whatever the edit says; a price per 100 is another price', () => {
  const s = world();
  patch(s, s.goods, { expenseAccountId: s.acc('4400'), purchaseTaxCode: 'VST-M26' });
  const poId = order(s, [line(s, 1), { itemId: s.other, qty: 1, unitPriceRappen: 500 }]).poId;
  patch(s, s.goods, { expenseAccountId: s.acc('6000'), purchaseTaxCode: 'VST-M' });
  assert.equal(edit(s, poId, [{ itemId: s.goods, qty: 9 }, { itemId: s.other, qty: 1, unitPriceRappen: 500 }]).warnings, undefined);
  assert.deepEqual(pairs(s, poId), [['VST-M26', '4400'], ['VST-M', null]]);
  const two = twice();
  const r = edit(two.s, two.poId, [line(two.s, 1, { priceUnit: 100 }), line(two.s, 2)]);
  assert.deepEqual(pairs(two.s, two.poId)[0], ['VST-M', '6000']);
  assert.equal(r.warnings.length, 2);
});

test('the same item twice: a header or currency edit moves nothing', () => {
  const { s, poId } = twice();
  edit(s, poId, null, { note: 'Rampe' });
  edit(s, poId, null, { currency: 'EUR' });
  assert.deepEqual(pairs(s, poId), [['none', '4400'], ['VST-M26', '6500']]);
});

test('a reset that ends on the value the line had is not named; a value the item cannot give is', () => {
  const s = world();
  patch(s, s.goods, { expenseAccountId: s.acc('4400'), purchaseTaxCode: 'VST-M26' });
  const poId = order(s, [line(s, 1)]).poId;
  // Two lines for one stored: which is the old one cannot be told, and both answer what it had.
  assert.equal(edit(s, poId, [line(s, 3), line(s, 4)]).warnings, undefined);
  assert.deepEqual(pairs(s, poId), [['VST-M26', '4400'], ['VST-M26', '4400']]);
  const gone = twice();
  gone.s.db.prepare("UPDATE account SET archived = 1 WHERE number = '6000'").run();
  const r = edit(gone.s, gone.poId, [line(gone.s, 3), line(gone.s, 2)]);
  assert.deepEqual(pairs(gone.s, gone.poId), [['VST-M', null], ['VST-M26', '6500']]);
  assert.deepEqual(reasons(r), [['line_tax_code_reset', 1, 'line_match_ambiguous'], ['item_expense_account_skipped', 1, 'archived'], ['line_expense_account_reset', 1, 'line_match_ambiguous']]);
  assert.equal(r.warnings[2].accountNumber, null);
});

// --- the guards of a kept code ------------------------------------------------------------------------------------------

test('a stored code is kept only while it can be used: switched off, or against the margin scheme, the line is resolved again', () => {
  const s = world();
  patch(s, s.goods, { purchaseTaxCode: 'VST-M26' });
  const poId = order(s, [line(s, 1)]).poId;
  patch(s, s.goods, { purchaseTaxCode: 'VST-M' });
  s.must('vat_code_deactivate', { code: 'VST-M26', idempotencyKey: s.key('off') });
  const off = edit(s, poId, [line(s, 1)]);
  assert.equal(poLines(s, poId)[0].code, 'VST-M', 'switched off');
  assert.deepEqual(off.warnings, [{ code: 'line_tax_code_reset', position: 1, itemId: s.goods, taxCode: 'VST-M', previous: ['VST-M26'], reason: 'stored_code_not_usable' }]);
  const m = world();
  patch(m, m.goods, { purchaseTaxCode: 'VST-M' });
  const small = order(m, [line(m, 1)], { supplierContactId: m.small }).poId;
  m.set('purchasing.margin_scheme', true);
  m.db.prepare('UPDATE item SET margin_scheme = 1 WHERE id = ?').run(m.goods);
  const margin = edit(m, small, [line(m, 1)]);
  assert.equal(poLines(m, small)[0].code, 'none', 'the margin scheme');
  assert.deepEqual(reasons(margin), [['line_tax_code_reset', 1, 'stored_code_not_usable']]);
});

test('an item without a code of its own answers an edit as before, and so does the setting off', () => {
  const s = world();
  const poId = order(s, [line(s, 1, { taxCode: 'VST-M26' })]).poId;
  edit(s, poId, [line(s, 1)]);
  assert.equal(poLines(s, poId)[0].code, 'VST-M', 'no own code: the twin, as ever');
  const typed = order(s, [line(s, 1, { taxCode: 'VST-M26' })]).poId;
  patch(s, s.goods, { purchaseTaxCode: 'VST-M' });
  edit(s, typed, [line(s, 1, { taxCode: 'none' })]);
  assert.equal(poLines(s, typed)[0].code, 'none', 'a typed code wins');
  s.set('items.purchase_line.fill', 'none');
  assert.equal(s.run('po_upsert', { poId: typed, lines: [line(s, 1)], idempotencyKey: s.key('e') }).error, 'tax_code_required');
});

// --- stock and valuation -------------------------------------------------------------------------------------------------

/** One valuation run row (the run itself is D05's; only its status and the control account decide here). */
function valuation(s, status) {
  const cols = s.db.prepare('PRAGMA table_info(inventory_valuation_run)').all();
  const given = { id: `run_${status}`, workspace_id: s.workspaceId, status, as_of: '2026-06-30', idempotency_key: `run-${status}` };
  const need = cols.filter((c) => given[c.name] !== undefined || (c.notnull === 1 && c.dflt_value === null));
  s.db
    .prepare(`INSERT INTO inventory_valuation_run (${need.map((c) => c.name).join(', ')}) VALUES (${need.map(() => '?').join(', ')})`)
    .run(...need.map((c) => given[c.name] ?? (c.type === 'INTEGER' ? 0 : '2026-06-30')));
}

test('the stock valuation\'s own account: a stock item\'s line falls back once a run is POSTED, and only on that account', () => {
  const s = world();
  patch(s, s.goods, { expenseAccountId: s.acc('1200') });
  patch(s, s.other, { expenseAccountId: s.acc('1200') });
  const both = [{ itemId: s.goods, qty: 1, unitPriceRappen: 10000 }, { itemId: s.other, qty: 1, unitPriceRappen: 5000 }];
  valuation(s, 'draft');
  const kept = order(s, both);
  assert.equal(kept.warnings, undefined, 'a draft run posted nothing');
  valuation(s, 'posted');
  const fresh = order(s, both);
  assert.deepEqual(reasons(fresh), [['item_expense_account_skipped', 1, 'purchase_account_is_inventory']], 'the item without stock may');
  assert.deepEqual(poLines(s, fresh.poId).map((l) => l.account), [null, '1200']);
  // The line stamped before the run: skipped at the bill too, line first, then the item.
  received(s, kept.poId);
  const bill = billed(s, kept.poId);
  assert.deepEqual(reasons(bill), [['line_expense_account_skipped', 1, 'purchase_account_is_inventory'], ['item_expense_account_skipped', 1, 'purchase_account_is_inventory']]);
  assert.deepEqual(bill.bills[0].lines.map((l) => [l[1], l[2]]), [['4000', 10000], ['1200', 5000]]);
  // Another control account: 1200 is an account like any other.
  s.set('inventory.control_account', '1210', 'Neuer Kontenplan');
  assert.equal(order(s, both).warnings, undefined);
});

// --- a bill from an order, split over accounts ------------------------------------------------------------------------------

test('split lines carry the project of their bill, and a book without MWST carries no code on them', () => {
  const s = world();
  patch(s, s.other, { expenseAccountId: s.acc('4400') });
  const project = s.must('project_create', { name: 'Umbau', contactId: s.contactId, idempotencyKey: s.key('pr') });
  const projectId = project.project?.id ?? project.projectId;
  const poId = order(s, [{ itemId: s.other, qty: 1, unitPriceRappen: 1000, projectId }, { itemId: s.service, qty: 1, unitPriceRappen: 2000, projectId }]).poId;
  received(s, poId);
  billed(s, poId);
  assert.deepEqual(plain(s.db.prepare('SELECT project_id AS p FROM vendor_bill_line ORDER BY position').all()), [{ p: projectId }, { p: projectId }]);
  const free = world({ registered: false });
  patch(free, free.other, { expenseAccountId: free.acc('4400') });
  const plainOrder = order(free, [{ itemId: free.other, qty: 1, unitPriceRappen: 1000 }, { itemId: free.service, qty: 1, unitPriceRappen: 2000 }]).poId;
  received(free, plainOrder);
  const bill = billed(free, plainOrder).bills[0];
  assert.deepEqual(bill.lines, [['none', '4400', 1000, 0, 1000], ['none', '4000', 2000, 0, 2000]]);
  assert.deepEqual(bill.legs.map((l) => l.slice(0, 4)), [['4400', 1000, 0, null], ['4000', 2000, 0, null], ['2000', 0, 3000, null]]);
});

test('a free line adds no account to the bill: the draft stays head-only on the account that has an amount', () => {
  const s = world();
  patch(s, s.other, { expenseAccountId: s.acc('6500') });
  patch(s, s.goods, { expenseAccountId: s.acc('4400') });
  const poId = order(s, [{ itemId: s.other, qty: 1, unitPriceRappen: 0 }, { itemId: s.goods, qty: 1, unitPriceRappen: 5000 }]).poId;
  received(s, poId);
  const bill = billed(s, poId).bills[0];
  assert.deepEqual([bill.head[3], bill.head[4], bill.lines], ['4400', 5000, []]);
});

test('an archived 4000 is no default: the bill asks for an account and says what it skipped', () => {
  const s = world();
  patch(s, s.goods, { expenseAccountId: s.acc('4400') });
  const poId = order(s, [line(s, 1)]).poId;
  received(s, poId);
  s.db.prepare("UPDATE account SET archived = 1 WHERE workspace_id = ? AND number IN ('4000', '4400')").run(s.workspaceId);
  const r = s.run('po_bill_draft', { poId, billDate: DAY, idempotencyKey: s.key('bd') });
  assert.equal(r.error, 'needs_account');
  assert.deepEqual(reasons(r), [['line_expense_account_skipped', 1, 'archived'], ['item_expense_account_skipped', 1, 'archived']]);
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM vendor_bill').get().n, 0);
});

// --- the other makers ---------------------------------------------------------------------------------------------------------

test('a typed bill line in a book without MWST takes the item\'s account and never its code', () => {
  const s = world({ registered: false });
  patch(s, s.goods, { expenseAccountId: s.acc('4400') });
  const before = expense(s, { amountMinor: 5000 });
  assert.equal(before.error, 'needs_tax_code');
  rawCode(s, s.goods, 'VST-M');
  assert.deepEqual(expense(s, { amountMinor: 5000 }), before, 'the item is not asked for its code');
  const r = expense(s, { amountMinor: 5000, taxCode: 'none' });
  assert.deepEqual(billOf(s, r.vendorBillId).legs.map((l) => l.slice(0, 4)), [['4400', 5000, 0, null], ['2000', 0, 5000, null]]);
});

test('a typed bill line of a day before the MWST registration is not given the item\'s code', () => {
  const s = world({ registered: false });
  s.must('vat_configure', { method: 'effektiv', timing: 'soll', registered: true, methodChange: { validFrom: '2026-01-01' }, idempotencyKey: s.key('era') });
  patch(s, s.goods, { purchaseTaxCode: 'VST-M' });
  const open = { amountMinor: 5000, accountId: s.acc('6500') };
  assert.equal(expense(s, open).ok, true, 'registered on the day of the bill');
  assert.equal(expense(s, open, { supplyDate: '2025-12-31' }).error, 'needs_tax_code');
});

test('an amendment gives the added line the item\'s account and leaves the standing one as it was written', () => {
  const s = world();
  const poId = order(s, [line(s, 1)]).poId;
  s.must('po_send', { poId, idempotencyKey: s.key('send') });
  patch(s, s.goods, { expenseAccountId: s.acc('4400') });
  const am = s.must('po_amendment_start', { poId, reason: 'Nachtrag', idempotencyKey: s.key('as') });
  s.must('po_amendment_update_lines', { amendmentId: am.amendment.id, changes: [{ op: 'add', itemId: s.goods, qty: 2, unitPriceRappen: 700 }], idempotencyKey: s.key('au') });
  s.must('po_amendment_apply', { amendmentId: am.amendment.id, idempotencyKey: s.key('ap') });
  assert.deepEqual(poLines(s, poId).map((l) => l.account), [null, '4400']);
});

test('a request turned into an order passes on what the order skipped, with the order it is about', () => {
  const s = world();
  patch(s, s.goods, { expenseAccountId: s.acc('4400') });
  s.db.prepare("UPDATE account SET archived = 1 WHERE number = '4400'").run();
  const req = s.must('requisition_upsert', { neededBy: '2026-09-01', urgency: 'normal', description: 'Bedarf', lines: [{ itemId: s.goods, description: 'Leimholz', qtyMilli: 2000, estimatedUnitCostRappen: 2600, preferredSupplierId: s.domestic }], idempotencyKey: s.key('rq') }).requisition;
  s.must('requisition_submit', { requisitionId: req.id, idempotencyKey: s.key('rs') });
  const ready = s.must('requisition_get', { requisitionId: req.id }).requisition;
  if (ready.status !== 'approved') assert.ok(s.seat('studio')('requisition_approve', { requisitionId: req.id, idempotencyKey: s.key('ra') }).ok);
  const conv = s.must('requisition_convert_to_po', { requisitionId: req.id, lines: ready.lines.map((l) => ({ lineId: l.id, qtyMilli: 2000 })), supplierContactId: s.domestic, idempotencyKey: s.key('rc') });
  assert.deepEqual(conv.warnings.map((w) => [w.code, w.reason, w.purchaseOrderId]), [['item_expense_account_skipped', 'archived', conv.purchaseOrderId]]);
});

test('the account of an order line is read in its own book only', () => {
  const s = world();
  patch(s, s.goods, { expenseAccountId: s.acc('4400') });
  const poId = order(s, [line(s, 1)]).poId;
  const row = s.db.prepare('SELECT id, item_id FROM po_line WHERE po_id = ?').get(poId);
  assert.equal(orderLineAccount(s.ctx, row, 1).value, s.acc('4400'));
  // The same line id asked from another book, whose chart happens to know the same account id.
  const seen = [];
  const spy = { ...s.ctx, workspaceId: 'ws_other', store: { ...s.store, db: { prepare: (sql) => ({ get: (...a) => (seen.push([sql, a]), s.db.prepare(sql).get(...a)), all: (...a) => s.db.prepare(sql).all(...a) }) } } };
  assert.deepEqual(orderLineAccount(spy, row, 1), { value: null, warnings: [] });
  const read = seen.filter(([sql]) => /FROM po_line/.test(sql));
  assert.equal(read.length, 1);
  assert.deepEqual(read[0][1], ['ws_other', row.id]);
});

// --- the approval pins ----------------------------------------------------------------------------------------------------------

test('an approval of a sent order digests the account of its lines, and a drafted foreign service digests BEZUG', () => {
  const agent = (s, verb, input) => {
    const r = handleRest(verb, { workspaceId: s.workspaceId, ...input, idempotencyKey: s.key('ag') }, { ...s.ctx, store: s.store, actor: 'agent' }).body;
    assert.equal(r.drafted, true, JSON.stringify(r));
    return r.actionId;
  };
  const approve = (s, actionId) => s.seat('studio')('approve_drafted_action', { actionId });
  for (const [move, answer] of [[false, undefined], [true, 'vorschlag_stale']]) {
    const s = world();
    patch(s, s.goods, { expenseAccountId: s.acc('4400') });
    const poId = order(s, [line(s, 1)]).poId;
    const send = agent(s, 'po_send', { poId });
    if (move) s.db.prepare('UPDATE po_line SET expense_account_id = ? WHERE po_id = ?').run(s.acc('6500'), poId);
    assert.equal(approve(s, send).error, answer, `po_send, moved: ${move}`);
    const sent = order(s, [line(s, 1)]).poId;
    s.must('po_send', { poId: sent, idempotencyKey: s.key('send') });
    const am = s.must('po_amendment_start', { poId: sent, reason: 'Nachtrag', idempotencyKey: s.key('as') }).amendment.id;
    s.must('po_amendment_update_lines', { amendmentId: am, changes: [{ op: 'add', itemId: s.other, qty: 1, unitPriceRappen: 700 }], idempotencyKey: s.key('au') });
    const apply = agent(s, 'po_amendment_apply', { amendmentId: am });
    if (move) s.db.prepare('UPDATE po_line SET expense_account_id = ? WHERE po_id = ?').run(s.acc('6500'), sent);
    assert.equal(approve(s, apply).error, answer, `po_amendment_apply, moved: ${move}`);
    const f = world();
    patch(f, f.service, { expenseAccountId: f.acc('4400'), purchaseTaxCode: 'VST-M' });
    const bill = agent(f, 'record_expense', { vendorId: f.foreign, billDate: DAY, lines: [{ itemId: f.service, amountMinor: 5000 }] });
    if (move) f.db.prepare("UPDATE tax_code SET rate_bp = 700 WHERE workspace_id = ? AND code = 'BEZUG'").run(f.workspaceId);
    assert.equal(approve(f, bill).error, answer, `record_expense, moved: ${move}`);
  }
});

test('the approval card of a drafted expense names the account and the code the item gives each open line, and an order edit is no card', () => {
  const s = world();
  patch(s, s.goods, { expenseAccountId: s.acc('4400'), purchaseTaxCode: 'VST-M26' });
  const asAgent = (verb, input) => handleRest(verb, { workspaceId: s.workspaceId, ...input, idempotencyKey: s.key('ag') }, { ...s.ctx, store: s.store, actor: 'agent' }).body;
  const cards = (status) => s.seat('studio')('list_drafted_actions', status === undefined ? {} : { status }).actions;
  const lines = [
    { itemId: s.goods, quantity: 2, unitPriceMinor: 5130 },
    { itemId: s.goods, amountMinor: 1000, accountId: s.acc('6500'), taxCode: 'VST-M' },
    { itemId: s.goods, amountMinor: 1000, accountId: s.acc('6500') },
  ];
  const drafted = asAgent('record_expense', { vendorId: s.domestic, billDate: DAY, lines });
  assert.equal(drafted.drafted, true, JSON.stringify(drafted));
  assert.deepEqual(cards()[0].filledLines, [
    { position: 1, accountId: s.acc('4400'), accountNumber: '4400', taxCode: 'VST-M26', amountMinor: 10260 },
    { position: 3, accountId: s.acc('6500'), accountNumber: '6500', taxCode: 'VST-M26', amountMinor: 1000 },
  ]);
  assert.deepEqual(cards()[0].payload.lines, lines, 'the payload stays what the agent sent');
  assert.equal(s.seat('studio')('approve_drafted_action', { actionId: drafted.actionId }).ok, true);
  assert.deepEqual(billOf(s, s.db.prepare('SELECT id FROM vendor_bill').get().id).lines.map((l) => l.slice(0, 2)), [['VST-M26', '4400'], ['VST-M', '6500'], ['VST-M26', '6500']], 'and is what is booked');
  assert.equal('filledLines' in cards('executed')[0], false);
  asAgent('record_expense', { vendorId: s.domestic, billDate: DAY, lines: [lines[1]] });
  assert.equal('filledLines' in cards()[0], false, 'nothing is filled, nothing is said');
  // An order edit runs at once under the agent's own right: it is never a card (`dialMap.ts`), its answer names the lines.
  const placed = asAgent('po_upsert', { supplierContactId: s.domestic, lines: [{ itemId: s.goods, qty: 1, unitPriceRappen: 100 }] });
  assert.equal(placed.drafted, undefined, JSON.stringify(placed));
  assert.equal(placed.ok, true);
});
