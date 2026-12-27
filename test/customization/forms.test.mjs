// G23 (D230), the FORM LAYOUTS (layer 3): the code definition, the workspace layout over it, a person's own
// hiding on top, the refusals, the canonical form (a default layout is never stored), the history and audit rows,
// idempotency on rows, stale members after a later build, and §H-TENANT.
//
// SYNTHETIC BY CONSTRUCTION: the fixture workspaces and every value here are invented.

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { FORM_DEFS, assertFormDefs, formDef, isLockedGroup } from '../../dist/core/customization/forms/defs.js';
import { fixture } from '../api/conformance-contract.mjs';
import { mintWorkspace } from '../api/support.mjs';

const person = (fx, name, input, actor = 'studio') => getAction(name).run({ ...fx.deps, actor }, { workspaceId: fx.workspaceId, ...input });
const groupsOf = (form) => form.groups.map((g) => g.key);
const rows = (fx, sql, ...args) => fx.deps.store.db.prepare(sql).all(...args);

test('the item form is the owner\'s standard layout (D228 point 8): Verkauf locked, Notiz off, prefills only on non-money fields', () => {
  const item = formDef('item');
  assert.deepEqual(item.groups.map((g) => g.key), ['basics', 'category', 'texts', 'sales', 'purchase', 'stock', 'options', 'figures', 'history', 'custom_fields', 'note', 'set_components', 'type']);
  assert.deepEqual(item.groups.filter(isLockedGroup).map((g) => g.key), ['basics', 'sales'], 'no layout hides the VAT code or the revenue account');
  const sales = item.groups.find((g) => g.key === 'sales').fields.map((f) => f.key);
  assert.ok(sales.includes('tax_code') && sales.includes('revenue_account'));
  assert.deepEqual(item.groups.filter((g) => g.defaultHidden).map((g) => g.key), ['note', 'type']);
  assert.deepEqual(item.groups.filter((g) => g.presence).map((g) => [g.key, g.presence]), [['options', 'variants'], ['custom_fields', 'custom_fields'], ['set_components', 'set']]);
  assert.deepEqual(item.retiredGroups, { prices: 'sales', units: 'sales', tax: 'sales', accounting: 'sales' });
  const prefills = item.groups.flatMap((g) => g.fields).filter((f) => f.prefill !== undefined).map((f) => f.key);
  assert.deepEqual(prefills, ['kind', 'status', 'unit'], 'no prefill on an account, a VAT code, a currency, a price or the stock switch');
  assert.throws(() => assertFormDefs([{ ...FORM_DEFS[0], groups: FORM_DEFS[0].groups.map((g) => (g.key === 'sales' ? { ...g, defaultHidden: true } : g)) }]), /cannot be off/);
  assert.throws(() => assertFormDefs([...FORM_DEFS, FORM_DEFS[0]]), /two forms/);
  assert.throws(() => assertFormDefs([{ ...FORM_DEFS[0], entityKind: 'no_such_kind' }]), /OP3/);
  assert.throws(() => assertFormDefs([{ ...FORM_DEFS[0], retiredGroups: { stock: null } }]), /live again/);
});

test('empty: no layout reads the standard form', () => {
  const fx = fixture();
  const got = person(fx, 'forms_get', { entityKind: 'item' });
  assert.equal(got.ok, true);
  assert.equal(got.form.workspace, null);
  assert.deepEqual(groupsOf(got.form), formDef('item').groups.map((g) => g.key));
  assert.deepEqual(got.form.groups.filter((g) => g.hidden).map((g) => [g.key, g.hiddenBy]), [['note', 'standard'], ['type', 'standard']], 'only the off-by-default groups (D00 G3: Typ joins Notiz)');
  const listed = person(fx, 'forms_list', {});
  // D237 (kr-set-forms): the supplier bill joined the forms.
  assert.deepEqual(listed.forms.map((f) => [f.entityKind, f.customized]), [['item', false], ['time_entry', false], ['project', false], ['asset', false], ['vendor_bill', false]]);
  // D241 (an-set-forms): the asset form starts with the groups the owner picked "aus als Standard" off.
  const asset = person(fx, 'forms_get', { entityKind: 'asset' });
  assert.equal(asset.ok, true, JSON.stringify(asset));
  assert.deepEqual(
    asset.form.groups.filter((g) => g.hidden).map((g) => [g.key, g.hiddenBy]),
    [['fx', 'standard'], ['insurance', 'standard'], ['vat', 'standard'], ['leasing', 'standard'], ['anhang', 'standard']],
  );
  assert.equal(asset.form.groups.find((g) => g.key === 'basics').personMayHide, false, 'basics holds the name, so nobody hides it');
  assert.equal(asset.form.groups.find((g) => g.key === 'tracking').personMayHide, true);
  assert.equal(person(fx, 'forms_get', { entityKind: 'contact' }).error, 'unknown_form');
});

test('happy: the workspace hides, requires, orders and prefills; one row, one history row, one audit row', () => {
  const fx = fixture();
  const set = person(fx, 'forms_set', {
    entityKind: 'item',
    layout: { order: ['sales', 'basics'], hidden: ['stock', 'category'], required: ['unit', 'sku'], prefill: { kind: 'service', unit: 'hour' } },
    idempotencyKey: 'f1',
  });
  assert.equal(set.ok, true, JSON.stringify(set));
  assert.equal(set.changed, true);
  assert.deepEqual(set.layout.hidden, ['category', 'stock'], 'sorted');
  assert.deepEqual(set.layout.order, ['sales', 'basics', 'category', 'texts', 'purchase', 'stock', 'options', 'figures', 'history', 'custom_fields', 'note', 'set_components', 'type'], 'the resolved full order is stored');
  const form = person(fx, 'forms_get', { entityKind: 'item' }).form;
  assert.deepEqual(groupsOf(form).slice(0, 2), ['sales', 'basics']);
  assert.deepEqual(form.groups.filter((g) => g.hidden).map((g) => [g.key, g.hiddenBy]), [['category', 'workspace'], ['stock', 'workspace'], ['note', 'standard'], ['type', 'standard']]);
  const sku = form.groups.find((g) => g.key === 'basics').fields.find((f) => f.key === 'sku');
  assert.deepEqual([sku.required, sku.requiredBy], [true, 'workspace']);
  const name = form.groups.find((g) => g.key === 'basics').fields.find((f) => f.key === 'name');
  assert.deepEqual([name.required, name.requiredBy], [true, 'form']);
  assert.equal(form.groups.find((g) => g.key === 'basics').fields.find((f) => f.key === 'kind').prefill, 'service');
  assert.equal(rows(fx, 'SELECT * FROM form_layout WHERE workspace_id = ?', fx.workspaceId).length, 1);
  assert.equal(rows(fx, 'SELECT * FROM form_layout_change WHERE workspace_id = ?', fx.workspaceId).length, 1);
  assert.equal(rows(fx, "SELECT * FROM audit_log WHERE workspace_id = ? AND entity_id = 'form_layout:item'", fx.workspaceId).length, 1);
  // Idempotent on rows: the replay answers the stored result and writes nothing; the same layout again is a no-op.
  const args = {
    entityKind: 'item',
    layout: { order: ['sales', 'basics'], hidden: ['stock', 'category'], required: ['unit', 'sku'], prefill: { kind: 'service', unit: 'hour' } },
    idempotencyKey: 'f1',
  };
  assert.deepEqual(person(fx, 'forms_set', args), set);
  assert.equal(person(fx, 'forms_set', { ...args, layout: { hidden: ['stock'] } }).error, 'idempotency_key_conflict', 'one key, one meaning (N01)');
  const again = person(fx, 'forms_set', { entityKind: 'item', layout: set.layout, idempotencyKey: 'f2' });
  assert.equal(again.changed, false);
  assert.equal(rows(fx, 'SELECT * FROM form_layout_change WHERE workspace_id = ?', fx.workspaceId).length, 1);
  // The history reads it back.
  const history = person(fx, 'forms_history', { entityKind: 'item' });
  assert.equal(history.changes.length, 1);
  assert.equal(history.changes[0].via, 'direct');
  assert.deepEqual(history.changes[0].new.required, ['sku', 'unit']);
});

test('error and boundary: locked, unknown, a required field hidden, a field that cannot be required, a bad prefill', () => {
  const fx = fixture();
  const code = (layout) => person(fx, 'forms_set', { entityKind: 'item', layout, idempotencyKey: `e-${JSON.stringify(layout)}` }).error;
  assert.equal(code({ hidden: ['basics'] }), 'form_group_locked');
  assert.equal(code({ hidden: ['nope'] }), 'unknown_form_member');
  assert.equal(code({ hidden: ['purchase'], required: ['cost_price'] }), 'required_field_hidden');
  assert.equal(code({ hidden: ['sales'] }), 'form_group_locked', 'the VAT code and the revenue account are never hidden');
  assert.equal(code({ hidden: ['tax'] }), 'form_group_locked', 'nor through their retired group');
  assert.equal(code({ shown: ['stock'] }), 'invalid_form_layout', 'only an off group is switched on');
  assert.equal(code({ shown: ['note'], hidden: ['note'] }), 'invalid_form_layout');
  assert.equal(code({ required: ['name'] }), 'invalid_form_layout', 'an always-required field is not requirable');
  assert.equal(code({ required: ['reorder_point'] }), 'invalid_form_layout');
  assert.equal(code({ prefill: { unit: 'parsec' } }), 'invalid_form_layout');
  assert.equal(code({ prefill: { tax_code: 'UST81' } }), 'invalid_form_layout', 'a VAT code is never a form prefill');
  assert.equal(code({ order: ['stock', 'stock'] }), 'invalid_form_layout');
  assert.equal(code({ colour: 'red' }), 'invalid_form_layout');
  assert.equal(rows(fx, 'SELECT * FROM form_layout WHERE workspace_id = ?', fx.workspaceId).length, 0, 'nothing written');
});

test('a default layout is never stored: set to the standard removes the row, reset removes it too', () => {
  const fx = fixture();
  person(fx, 'forms_set', { entityKind: 'item', layout: { hidden: ['stock'] }, idempotencyKey: 'd1' });
  const back = person(fx, 'forms_set', { entityKind: 'item', layout: { order: formDef('item').groups.map((g) => g.key) }, idempotencyKey: 'd2' });
  assert.equal(back.changed, true);
  assert.equal(back.customized, false);
  assert.equal(rows(fx, 'SELECT * FROM form_layout WHERE workspace_id = ?', fx.workspaceId).length, 0);
  person(fx, 'forms_set', { entityKind: 'item', layout: { required: ['sku'] }, idempotencyKey: 'd3' });
  const reset = person(fx, 'forms_reset', { entityKind: 'item', idempotencyKey: 'd4' });
  assert.equal(reset.changed, true);
  assert.equal(person(fx, 'forms_reset', { entityKind: 'item', idempotencyKey: 'd5' }).changed, false, 'a reset of no layout changes nothing');
  assert.equal(rows(fx, 'SELECT * FROM form_layout_change WHERE workspace_id = ?', fx.workspaceId).length, 4);
});

test('a person hides more for themself, never a locked group or one holding a required field; others are untouched', () => {
  const fx = fixture();
  person(fx, 'forms_set', { entityKind: 'item', layout: { required: ['sku'] }, idempotencyKey: 'p0' });
  const pref = person(fx, 'prefs_set', { key: 'forms.hidden_groups', value: { item: ['texts', 'basics', 'stock', 'ghost'] } });
  assert.equal(pref.ok, true, JSON.stringify(pref));
  const mine = person(fx, 'forms_get', { entityKind: 'item' }).form;
  assert.deepEqual(mine.groups.filter((g) => g.hidden).map((g) => [g.key, g.hiddenBy]), [['texts', 'person'], ['stock', 'person'], ['note', 'standard'], ['type', 'standard']]);
  assert.deepEqual(mine.person.hidden, ['texts', 'stock']);
  assert.equal(mine.groups.find((g) => g.key === 'basics').personMayHide, false, 'basics holds the required Artikelnummer and is locked');
  // The agent seat sees the workspace's form, not the person's.
  const agents = getAction('forms_get').run(fx.deps, { workspaceId: fx.workspaceId, entityKind: 'item' }).form;
  assert.deepEqual(agents.groups.filter((g) => g.hidden).map((g) => g.key), ['note', 'type']);
});

test('D228 point 8: an off group is switched on with shown; a layout without it keeps its stored text', () => {
  const fx = fixture();
  const on = person(fx, 'forms_set', { entityKind: 'item', layout: { shown: ['note', 'type'] }, idempotencyKey: 's1' });
  assert.equal(on.ok, true, JSON.stringify(on));
  assert.deepEqual(on.layout.shown, ['note', 'type']);
  const form = person(fx, 'forms_get', { entityKind: 'item' }).form;
  assert.ok(form.groups.every((g) => !g.hidden));
  person(fx, 'forms_set', { entityKind: 'item', layout: { hidden: ['stock'] }, idempotencyKey: 's2' });
  const stored = rows(fx, 'SELECT layout_json FROM form_layout WHERE workspace_id = ?', fx.workspaceId)[0].layout_json;
  assert.equal(stored, JSON.stringify({ hidden: ['stock'], order: [], prefill: {}, required: [] }), 'no shown key when it names nothing');
});

test('U2: the retired groups fold into Verkauf; an old layout naming them reads, its order collapses, a hidden VAT group is stale', () => {
  const fx = fixture();
  const set = person(fx, 'forms_set', { entityKind: 'item', layout: { order: ['prices', 'units', 'basics', 'tax', 'accounting'] }, idempotencyKey: 'r1' });
  assert.equal(set.ok, true, JSON.stringify(set));
  assert.deepEqual(set.layout.order.slice(0, 2), ['sales', 'basics']);
  fx.deps.store.db
    .prepare("UPDATE form_layout SET layout_json = ? WHERE workspace_id = ? AND entity_kind = 'item'")
    .run(JSON.stringify({ hidden: ['tax', 'stock'], order: [], prefill: {}, required: [] }), fx.workspaceId);
  const form = person(fx, 'forms_get', { entityKind: 'item' }).form;
  assert.deepEqual(form.stale, ['hidden:tax']);
  assert.equal(form.groups.find((g) => g.key === 'sales').hidden, false);
});

test('stale: a stored member a later build no longer admits is dropped and named, the read never throws', () => {
  const fx = fixture();
  fx.deps.store.db
    .prepare("INSERT INTO form_layout (workspace_id, entity_kind, layout_json, updated_at, updated_by) VALUES (?, 'item', ?, 'x', 'x')")
    .run(fx.workspaceId, JSON.stringify({ hidden: ['basics', 'stock'], order: [], prefill: { unit: 'parsec' }, required: ['gone'] }));
  const form = person(fx, 'forms_get', { entityKind: 'item' }).form;
  assert.deepEqual(form.stale.sort(), ['hidden:basics', 'prefill:unit', 'required:gone'].sort());
  assert.deepEqual(form.groups.filter((g) => g.hidden).map((g) => g.key), ['stock', 'note', 'type'], 'the admissible member stays (Notiz is off in the standard)');
});

test('§H-TENANT and REST: a layout of one workspace never shows in another; the REST twin answers the same', () => {
  const fx = fixture();
  const other = mintWorkspace(fx.deps, 'Andere GmbH', 'ws-other').workspaceId;
  person(fx, 'forms_set', { entityKind: 'item', layout: { hidden: ['stock'] }, idempotencyKey: 't1' });
  const there = getAction('forms_get').run({ ...fx.deps, actor: 'studio' }, { workspaceId: other, entityKind: 'item' });
  assert.equal(there.form.workspace, null);
  const rest = handleRest('forms_get', { workspaceId: fx.workspaceId, entityKind: 'item' }, { ...fx.deps, actor: 'studio' });
  assert.equal(rest.status, 200);
  assert.deepEqual(rest.body.form.groups.filter((g) => g.hidden).map((g) => g.key), ['stock', 'note', 'type']);
});
