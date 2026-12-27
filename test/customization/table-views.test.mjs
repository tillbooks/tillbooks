/**
 * US-G00.17, a saved view of one table of the Studio: columns, widths, sort and the texts of the heads, per table. Proven
 * through the real action seam: it never reaches a list verb, never mixes with another table's or another person's, and
 * what opens first for everyone moves only with the right to publish.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

function setup() {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps, 'Muster AG');
  const run = (name, input = {}, actor) => getAction(name).run(actor === undefined ? deps : { ...deps, actor }, { workspaceId, ...input });
  const must = (name, input, actor) => {
    const r = run(name, input, actor);
    assert.equal(r.ok, true, `${name}: ${JSON.stringify(r)}`);
    return r;
  };
  const view = { entityKind: 'document', tableId: 'invoices', name: 'Offene', columns: ['number', 'amount'], widths: { amount: 160 }, sort: [{ key: 'amount', dir: 'desc' }], filters: { amount: '>100' } };
  return { deps, workspaceId, run, must, view };
}

test('a view of a table keeps columns, widths, sort and filters, and is listed for that table alone', () => {
  const { must, view } = setup();
  const made = must('create_saved_view', view).savedView;
  for (const key of ['tableId', 'name', 'columns', 'widths', 'sort', 'filters']) assert.deepEqual(made[key], view[key], key);
  const names = (input) => must('list_saved_views', { entityKind: 'document', ...input }).savedViews.map((v) => v.name);
  must('create_saved_view', { entityKind: 'document', name: 'Alle Offerten', filters: { type: 'quote' } });
  must('create_saved_view', { ...view, tableId: 'quotes', name: 'Meine Offerten' });
  assert.deepEqual([names({ tableId: 'invoices' }), names({ tableId: 'quotes' }), names({})], [['Offene'], ['Meine Offerten'], ['Alle Offerten']]);
  const patched = must('update_saved_view', { viewId: made.viewId, patch: { widths: { number: 90 }, filters: {} } }).savedView;
  assert.deepEqual([patched.widths, patched.filters, patched.columns, patched.tableId], [{ number: 90 }, {}, view.columns, 'invoices']);
  assert.deepEqual(must('update_saved_view', { viewId: made.viewId, patch: { name: 'Neu' } }).savedView.widths, { number: 90 }, 'a rename leaves the widths');
});

test('a list verb refuses it: its filters are texts of the heads, and a list that ignored them would look narrowed', () => {
  const { run, must, view } = setup();
  const { viewId } = must('create_saved_view', view).savedView;
  assert.equal(run('list_documents', { savedViewId: viewId }).error, 'view_of_a_table');
});

test('what cannot be a view of a table is refused, and nothing is written', () => {
  const { deps, run, must, view } = setup();
  for (const [bad, error] of [
    [{ tableId: '' }, 'invalid_input'], [{ tableId: 'a b' }, 'invalid_input'], [{ tableId: 'x'.repeat(81) }, 'invalid_input'],
    [{ widths: { a: 0 } }, 'invalid_input'], [{ widths: { a: 12.5 } }, 'invalid_input'], [{ widths: { a: 4001 } }, 'invalid_input'], [{ widths: ['a'] }, 'invalid_input'],
    [{ filters: { amount: 100 } }, 'invalid_filters'], [{ sort: [null, 5] }, 'invalid_sort'], [{ sort: [{ key: 'amount' }] }, 'invalid_sort'], [{ sort: [{ key: '', dir: 'asc' }] }, 'invalid_sort'], [{ entityKind: 'nope' }, 'unknown_entity_kind'], [{ widths: Object.fromEntries(Array.from({ length: 2000 }, (_, i) => [`column${i}`, 100])) }, 'view_too_large'],
  ]) assert.equal(run('create_saved_view', { ...view, ...bad }).error, error, JSON.stringify(bad).slice(0, 80));
  const plain = must('create_saved_view', { entityKind: 'document', name: 'Alt' }).savedView;
  assert.deepEqual([plain.tableId, plain.widths], [null, {}]);
  assert.equal(run('create_saved_view', { entityKind: 'document', name: 'Alt 2', widths: { a: 100 } }).error, 'invalid_input');
  assert.equal(run('update_saved_view', { viewId: plain.viewId, patch: { widths: { a: 100 } } }).error, 'invalid_input');
  assert.equal(deps.store.db.prepare('SELECT COUNT(*) AS n FROM saved_view').get().n, 1);
});

test('the first view: one per table, and a person’s own leaves the company’s alone', () => {
  const { must, view } = setup();
  const make = (name, more = {}) => must('create_saved_view', { ...view, name, isDefault: true, ...more }).savedView.viewId;
  const firsts = (tableId = 'invoices') => must('list_saved_views', { entityKind: 'document', tableId }).savedViews.filter((v) => v.isDefault).map((v) => v.name).sort();
  make('Firma', { shared: true });
  make('Meine');
  assert.deepEqual(firsts(), ['Firma', 'Meine']);
  make('Andere Tabelle', { tableId: 'quotes', shared: true });
  assert.deepEqual([firsts(), firsts('quotes')], [['Firma', 'Meine'], ['Andere Tabelle']]);
  make('Firma 2', { shared: true });
  assert.deepEqual(firsts(), ['Firma 2', 'Meine'], 'the company has one');
  make('Meine 2');
  assert.deepEqual(firsts(), ['Firma 2', 'Meine 2'], 'and I have one');
});

test('a first view that changes hands leaves its place, both ways, unless the call says it is the first there too', () => {
  const { must, view } = setup();
  const make = (name, more = {}) => must('create_saved_view', { ...view, name, isDefault: true, ...more }).savedView.viewId;
  const firsts = () => must('list_saved_views', { entityKind: 'document', tableId: 'invoices' }).savedViews.filter((v) => v.isDefault).map((v) => [v.name, v.shared]);
  const move = (viewId, patch) => must('update_saved_view', { viewId, patch });
  make('Firma', { shared: true });
  const mine = make('Meine');
  move(mine, { shared: true });
  assert.deepEqual(firsts(), [['Firma', true]], 'sharing my first view does not replace the company’s');
  move(mine, { shared: true, isDefault: true });
  assert.deepEqual(firsts(), [['Meine', true]]);
  make('Eigene');
  move(mine, { shared: false });
  assert.deepEqual(firsts(), [['Eigene', false]], 'taking one back does not replace my own first');
  move(mine, { shared: true, isDefault: true });
  move(mine, { shared: false, isDefault: true });
  assert.deepEqual(firsts(), [['Meine', false]]);
});

test('another person’s own view is neither listed nor changed, a shared one is seen by all; another company sees neither', () => {
  const { deps, run, must, view } = setup();
  const mine = must('create_saved_view', view).savedView.viewId;
  must('create_saved_view', { ...view, name: 'Für alle', shared: true });
  const list = (actor) => must('list_saved_views', { entityKind: 'document', tableId: 'invoices' }, actor).savedViews.map((v) => v.name);
  assert.deepEqual([list(), list('studio')], [['Offene', 'Für alle'], ['Für alle']]);
  assert.equal(run('update_saved_view', { viewId: mine, patch: { widths: { amount: 90 } } }, 'studio').error, 'not_owner');
  const other = mintWorkspace(deps, 'Beispiel GmbH', 'ws2').workspaceId;
  assert.deepEqual(getAction('list_saved_views').run(deps, { workspaceId: other, entityKind: 'document', tableId: 'invoices' }).savedViews, []);
  assert.equal(getAction('update_saved_view').run(deps, { workspaceId: other, viewId: mine, patch: { name: 'x' } }).error, 'not_found');
});

test('a name stands once in what a person sees: own and shared, on create, rename and a change of hands', () => {
  const { deps, workspaceId, run, must, view } = setup();
  const mine = must('create_saved_view', view).savedView.viewId;
  for (const name of ['Offene', ' offene ', 'OFFENE', 'Standard', ' standard']) assert.equal(run('create_saved_view', { ...view, name }).error, 'view_name_taken', name);
  assert.equal(run('create_saved_view', { ...view, shared: true }).viewId, mine, 'the answer names the view that has the name');
  const other = must('create_saved_view', { ...view, name: 'Bezahlte' }).savedView.viewId;
  assert.equal(run('update_saved_view', { viewId: other, patch: { name: 'offene' } }).error, 'view_name_taken');
  must('update_saved_view', { viewId: other, patch: { name: 'BEZAHLTE' } });
  must('update_saved_view', { viewId: other, patch: { widths: { amount: 90 } } });
  // Another table and another person's own view do not clash, and the latter is not told.
  must('create_saved_view', { ...view, tableId: 'quotes' });
  must('create_saved_view', view, 'studio');
  // Shared: seen by all, so its name is taken for all.
  must('update_saved_view', { viewId: mine, patch: { shared: true } });
  assert.equal(run('create_saved_view', { ...view, name: 'offene' }).error, 'view_name_taken');
  // A plain view of the list verb keeps the rule it had.
  for (const n of [1, 2]) must('create_saved_view', { entityKind: 'document', name: 'Alt', idempotencyKey: `alt${n}` });
  assert.equal(deps.store.db.prepare("SELECT COUNT(*) AS n FROM saved_view WHERE workspace_id = ? AND name = 'Alt'").get(workspaceId).n, 2);
});

test('the size limit counts the whole view, not one call', () => {
  const { run, must, view } = setup();
  const { viewId } = must('create_saved_view', view).savedView;
  const columns = Array.from({ length: 900 }, (_, i) => `column${String(i).padStart(4, '0')}`);
  must('update_saved_view', { viewId, patch: { columns } });
  assert.equal(run('update_saved_view', { viewId, patch: { widths: Object.fromEntries(columns.map((c) => [c, 100])) } }).error, 'view_too_large');
  assert.deepEqual(must('list_saved_views', { entityKind: 'document', tableId: 'invoices' }).savedViews[0].widths, view.widths, 'and nothing is written');
});

test('a view made at the size limit can still be renamed', () => {
  const { run, must, view } = setup();
  const bytes = (v) => Buffer.byteLength(JSON.stringify({ filters: v.filters, sort: v.sort, columns: v.columns, widths: {} }), 'utf8');
  const { widths: _none, ...bare } = view;
  const at = (n) => ({ ...bare, columns: ['number', 'x'.repeat(n)] });
  const room = 16384 - bytes(at(0));
  assert.equal(run('create_saved_view', at(room + 1)).error, 'view_too_large');
  const { viewId } = must('create_saved_view', at(room)).savedView;
  assert.equal(must('update_saved_view', { viewId, patch: { name: 'Neu' } }).savedView.name, 'Neu');
  assert.equal(run('update_saved_view', { viewId, patch: { widths: { number: 90 } } }).error, 'view_too_large');
});

test('names that read the same are the same, and one that shows nothing is none', () => {
  const { run, must, view } = setup();
  const zwsp = String.fromCharCode(0x200b);
  const nbsp = String.fromCharCode(0xa0);
  must('create_saved_view', { ...view, name: 'Grösse A' });
  for (const name of ['Grösse A'.normalize('NFD'), 'Grösse  A', `Grösse${nbsp}A`, `Grös${zwsp}se A`, `Stan${zwsp}dard`]) assert.equal(run('create_saved_view', { ...view, name }).error, 'view_name_taken', JSON.stringify(name));
  assert.equal(run('create_saved_view', { ...view, name: zwsp }).error, 'invalid_name');
});

test('a part somebody changed since refuses the call, with the view as it is now; another part does not', () => {
  const { run, must, view } = setup();
  const { viewId } = must('create_saved_view', { ...view, shared: true }).savedView;
  const update = (patch, expected, actor) => run('update_saved_view', { viewId, patch, ...(expected === undefined ? {} : { expected }) }, actor);
  assert.equal(update({ columns: ['number', 'place', 'amount'], widths: { amount: 160, place: 222 } }, { columns: view.columns, widths: view.widths }, 'studio').ok, true);
  // I change the filter only: the colleague's column and width stay.
  const mine = update({ filters: { amount: '<500' } }, { filters: view.filters });
  assert.deepEqual([mine.ok, mine.savedView.columns, mine.savedView.widths, mine.savedView.filters], [true, ['number', 'place', 'amount'], { amount: 160, place: 222 }, { amount: '<500' }]);
  const late = update({ columns: ['number'], sort: [] }, { columns: view.columns, sort: view.sort }, 'studio');
  assert.deepEqual([late.error, late.parts, late.savedView.columns, late.savedView.sort], ['view_changed_since', ['columns'], ['number', 'place', 'amount'], view.sort], 'refused whole');
  assert.equal(update({ filters: { amount: '<500' } }, { filters: view.filters }).ok, true, 'it is what the call wants already');
  assert.equal(update({ widths: { place: 222, amount: 90 } }, { widths: { place: 222, amount: 160 } }).ok, true, 'the order of the keys is no change');
  assert.equal(update({ filters: {} }).ok, true, 'without expected the call takes the view as it finds it');
  for (const bad of ['x', { shared: true }]) assert.equal(update({ filters: {} }, bad).error, 'invalid_input');
  // Two new names at once: the second is told, not written over the first.
  assert.equal(update({ name: 'Grosse' }, { name: view.name }, 'studio').ok, true);
  const second = update({ name: 'Riesige' }, { name: view.name });
  assert.deepEqual([second.error, second.parts, second.savedView.name], ['view_changed_since', ['name'], 'Grosse']);
  assert.equal(update({ name: 'Grosse' }, { name: view.name }).ok, true, 'the same new name twice is no clash');
  const plain = must('create_saved_view', { entityKind: 'document', name: 'Alt' }).savedView.viewId;
  assert.equal(run('update_saved_view', { viewId: plain, patch: { filters: {} }, expected: { filters: {} } }).error, 'invalid_input');
});

test('§H-TENANT: another company’s first view stays first, and its names are free here', () => {
  const { deps, workspaceId, must, view } = setup();
  const other = mintWorkspace(deps, 'Beispiel GmbH', 'ws2').workspaceId;
  must('create_saved_view', { ...view, name: 'Firma', shared: true, isDefault: true });
  must('create_saved_view', { ...view, name: 'Meine', isDefault: true });
  const there = (name, more) => {
    const r = getAction('create_saved_view').run(deps, { workspaceId: other, ...view, name, isDefault: true, ...more });
    assert.equal(r.ok, true, JSON.stringify(r));
  };
  there('Firma', { shared: true });
  there('Meine');
  const firsts = (ws) => getAction('list_saved_views').run(deps, { workspaceId: ws, entityKind: 'document', tableId: 'invoices' }).savedViews.filter((v) => v.isDefault).map((v) => v.name).sort();
  assert.deepEqual([firsts(workspaceId), firsts(other)], [['Firma', 'Meine'], ['Firma', 'Meine']]);
});

test('without the right to publish: no act on a shared view and none that makes one, each its own refusal', () => {
  const { deps, workspaceId, run, must, view } = setup();
  const shared = must('create_saved_view', { ...view, name: 'Für alle', shared: true }).savedView.viewId;
  const back = must('create_saved_view', { ...view, name: 'Zurück', shared: true }).savedView.viewId;
  deps.actor = 'studio';
  const step = (name, input) => {
    const r = run(name, input);
    assert.equal(r.ok, true, `${name}: ${JSON.stringify(r)}`);
    return r;
  };
  step('invite_member', { email: 'muster@example.ch', role: 'bookkeeper', idempotencyKey: 'tv-i' });
  const role = step('define_role', { name: 'Nur lesen', capabilities: ['read_sales', 'read_master_data'], idempotencyKey: 'tv-r' }).roleId;
  const seat = step('list_members', {}).members.find((m) => m.actorId === 'agent');
  step('set_role', { memberId: seat.memberId, role });
  deps.actor = 'agent';
  const own = must('create_saved_view', { ...view, name: 'Meine' }).savedView.viewId;
  const before = deps.store.db.prepare('SELECT * FROM saved_view WHERE workspace_id = ? ORDER BY id').all(workspaceId);
  for (const [name, input] of [
    ['update_saved_view', { viewId: shared, patch: { filters: {} } }], ['update_saved_view', { viewId: shared, patch: { isDefault: true } }], ['update_saved_view', { viewId: back, patch: { shared: false } }],
    ['update_saved_view', { viewId: own, patch: { shared: true } }], ['delete_saved_view', { viewId: shared }], ['create_saved_view', { ...view, name: 'Neu', shared: true }],
  ]) {
    const r = run(name, input);
    assert.deepEqual([r.error, r.capability], ['permission_denied', 'manage_saved_views'], `${name} ${JSON.stringify(input)}`);
  }
  assert.deepEqual(deps.store.db.prepare('SELECT * FROM saved_view WHERE workspace_id = ? ORDER BY id').all(workspaceId), before);
});

test('a view that changes hands meets the names of the side it goes to', () => {
  const { run, must, view } = setup();
  must('create_saved_view', view, 'studio');
  const mine = must('create_saved_view', view).savedView.viewId;
  // Mine and the colleague's own share a name unseen. Shared, mine takes it for all; what the colleague kept is not told.
  must('update_saved_view', { viewId: mine, patch: { shared: true } });
  const theirs = must('list_saved_views', { entityKind: 'document', tableId: 'invoices' }, 'studio').savedViews.find((v) => !v.shared).viewId;
  assert.equal(run('update_saved_view', { viewId: theirs, patch: { shared: true } }, 'studio').error, 'view_name_taken');
});

test('a shared view of a table is recorded with its table and widths; every other view keeps the shape it had', () => {
  const { deps, must, view } = setup();
  must('create_saved_view', { ...view, shared: true });
  must('create_saved_view', { entityKind: 'document', name: 'Alt', shared: true });
  const [table, plain] = deps.store.db.prepare("SELECT after_json FROM config_change WHERE area = 'views' ORDER BY rowid").all().map((r) => JSON.parse(r.after_json));
  assert.deepEqual([table.tableId, table.widths], ['invoices', { amount: 160 }]);
  assert.deepEqual(Object.keys(plain).sort(), ['columns', 'entityKind', 'filters', 'isDefault', 'layout', 'name', 'sort']);
});

test('a custom field retired while a view of a table shows it is counted', () => {
  const { must, view } = setup();
  const def = must('define_field', { entityKind: 'document', key: 'projekt', type: 'text', labelI18n: { 'de-CH': 'Projekt', en: 'Project' } }).fieldDef;
  must('create_saved_view', { ...view, columns: ['number', 'field.projekt'] });
  assert.equal(must('archive_field', { fieldDefId: def.fieldDefId ?? def.id }).referencingViews, 1);
});

test('a retried save makes one view', () => {
  const { deps, must, view } = setup();
  const [a, b] = [1, 2].map(() => must('create_saved_view', { ...view, idempotencyKey: 'einmal' }).savedView.viewId);
  assert.equal(a, b);
  assert.equal(deps.store.db.prepare('SELECT COUNT(*) AS n FROM saved_view').get().n, 1);
});

test('a retried change is one change: what somebody changed since stays, and the answer is the first one', () => {
  const { deps, must, view } = setup();
  const { viewId } = must('create_saved_view', { ...view, shared: true }).savedView;
  const change = { viewId, patch: { filters: { amount: '<500' } }, idempotencyKey: 'einmal' };
  const first = must('update_saved_view', change);
  must('update_saved_view', { viewId, patch: { filters: { amount: '>50' } } }, 'studio');
  const written = () => deps.store.db.prepare('SELECT COUNT(*) AS n FROM config_change').get().n;
  const before = written();
  assert.deepEqual(must('update_saved_view', change).savedView, first.savedView);
  assert.deepEqual(must('list_saved_views', { entityKind: 'document', tableId: 'invoices' }).savedViews[0].filters, { amount: '>50' });
  assert.equal(written(), before);
});

test('a deleted view is in the answer as it was, and can be made again from it', () => {
  const { must, view } = setup();
  const { viewId } = must('create_saved_view', { ...view, shared: true }).savedView;
  must('update_saved_view', { viewId, patch: { columns: ['number', 'place'], widths: { place: 222 } } }, 'studio');
  const list = () => must('list_saved_views', { entityKind: 'document', tableId: 'invoices' }).savedViews;
  const [held] = list();
  const gone = must('delete_saved_view', { viewId });
  assert.deepEqual([gone.viewId, gone.deleted, gone.savedView, list()], [viewId, true, held, []]);
  const { name, shared, columns, widths, sort, filters } = gone.savedView;
  const back = must('create_saved_view', { entityKind: 'document', tableId: 'invoices', name, shared, columns, widths, sort, filters }).savedView;
  assert.deepEqual([back.columns, back.widths, back.sort, back.filters], [held.columns, held.widths, held.sort, held.filters]);
});
