/**
 * anp-10: a view with a filter no list reads was saved, and the list looked narrowed and was not. It is refused by name.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { registerHooks } from 'node:module';

// What a verb reads out of a view is watched: the merged filter reports each name asked of it.
const MERGED = 'return ok({ filter: { ...stored, ...explicit } });';
const asked = new Set();
globalThis.__askedOfTheView = asked;
registerHooks({
  load(url, context, next) {
    const loaded = next(url, context);
    if (!url.endsWith('/core/customization/views.js')) return loaded;
    const source = String(loaded.source);
    assert.ok(source.includes(MERGED), 'applySavedView merges as this test knows it');
    const watched = '{ get: (all, name) => (globalThis.__askedOfTheView.add(name), all[name]) }';
    return { ...loaded, source: source.replace(MERGED, `return ok({ filter: new Proxy({ ...stored, ...explicit }, ${watched}) });`) };
  },
});
const { ACTIONS, getAction } = await import('../../dist/api/registry.js');
const { VIEW_KIND_OF_VERB, unreadFilters } = await import('../../dist/core/customization/viewFilters.js');
const { freshDeps, mintWorkspace } = await import('../api/support.mjs');

function book() {
  const deps = freshDeps();
  deps.actor = 'studio';
  const { workspaceId } = mintWorkspace(deps);
  let n = 0;
  const run = (verb, input) => getAction(verb).run(deps, { workspaceId, ...(getAction(verb).kind === 'write' ? { idempotencyKey: `k${++n}` } : {}), ...input });
  const must = (verb, input) => {
    const answer = run(verb, input);
    assert.equal(answer.ok, true, `${verb}: ${JSON.stringify(answer)}`);
    return answer;
  };
  return { deps, workspaceId, run, must };
}

test('a filter nobody reads is refused by name, with the names that are read; nothing is stored', () => {
  const { run, must } = book();
  const refused = run('create_saved_view', { entityKind: 'contact', name: 'Bern', filters: { partyRole: 'customer', ort: 'Bern' }, shared: true });
  assert.deepEqual([refused.error, refused.unknown], ['invalid_filters', ['ort']]);
  assert.ok(refused.known.includes('segment') && !refused.known.includes('workspaceId'));
  assert.deepEqual(must('list_saved_views', { entityKind: 'contact' }).savedViews, []);

  const { viewId } = must('create_saved_view', { entityKind: 'contact', name: 'Kunden', filters: { partyRole: 'customer' } }).savedView;
  assert.equal(run('update_saved_view', { viewId, patch: { filters: { ort: 'Bern' } } }).error, 'invalid_filters');
  assert.equal(run('update_saved_view', { viewId, patch: { filters: { segment: 'Stamm' } } }).ok, true);
});

test('a view saved before with such a filter can still be renamed, and changed beside it', () => {
  const { deps, workspaceId, run, must } = book();
  const { viewId } = must('create_saved_view', { entityKind: 'contact', name: 'Kunden', filters: { partyRole: 'customer' } }).savedView;
  deps.store.db.prepare('UPDATE saved_view SET filters = ? WHERE workspace_id = ? AND id = ?').run('{"ort":"Bern"}', workspaceId, viewId);
  must('update_saved_view', { viewId, patch: { name: 'Bern' } });
  must('update_saved_view', { viewId, patch: { filters: { ort: 'Bern', segment: 'Stamm' } } });
  assert.deepEqual(run('update_saved_view', { viewId, patch: { filters: { ort: 'Bern', kanton: 'BE' } } }).unknown, ['kanton']);
});

test('what the pages of the Studio store is read, and a view of a table keeps its column heads', () => {
  const { must } = book();
  for (const [entityKind, filters] of [
    ['workspace', { rangePreset: 'custom', from: '2026-01-01', to: '2026-01-31', widgets: [], bankAction: 'top', tiles: [] }],
    ['vendor_bill', { status: 'posted', vendorId: 'v', minAmountMinor: 100, openAsOf: '2026-01-31', q: 'Holz' }],
    ['journal_entry', { scope: 'cash_book', registerId: 'r', period: 'month', from: '2026-01-01', to: '2026-01-31', direction: 'out', text: 'Holz' }],
    ['deal', { pipelineId: 'p', includeClosed: true }],
    ['global_search', { q: 'Holz', entityKinds: ['contact'] }],
  ]) must('create_saved_view', { entityKind, name: entityKind, filters });
  must('create_saved_view', { entityKind: 'contact', name: 'Tabelle', tableId: 'contacts', filters: { ort: 'Bern' } });
});

test('every verb that reads a view is known with its kind, and none that is not', async () => {
  const { deps, workspaceId, must } = book();
  const view = (entityKind) => must('create_saved_view', { entityKind, name: 'x' }).savedView.viewId;
  const wrong = { contact: view('contact'), document: view('document') };
  const filled = { from: '2026-01-01', to: '2026-01-31' };
  const unseen = [];
  for (const { name, inputSchema } of ACTIONS) {
    if (inputSchema.properties?.savedViewId === undefined) continue;
    const kind = VIEW_KIND_OF_VERB[name];
    const viewId = kind === 'contact' ? wrong.document : wrong.contact;
    const input = Object.fromEntries((inputSchema.required ?? []).map((key) => [key, filled[key] ?? 'none']));
    const answer = await getAction(name).run(deps, { ...input, workspaceId, savedViewId: viewId, ...(inputSchema.properties.savedViewWorkspaceId ? { savedViewWorkspaceId: workspaceId } : {}) });
    if (answer.error === 'view_kind_mismatch') assert.equal(answer.expected, kind, name);
    else if (kind !== undefined) unseen.push(name);
  }
  // These ask for a record first, or fall back to the whole page: read in their source.
  assert.deepEqual(unseen.sort(), [
    'dashboard_overview', 'implementation_project_get', 'migration_get_manifest', 'migration_get_plan', 'migration_list_checks',
    'notifications_list', 'project_get', 'reports_runs', 'vendor_portal_remittances',
  ]);
  for (const verb of Object.keys(VIEW_KIND_OF_VERB)) assert.ok(getAction(verb) !== undefined, verb);
});

/** What these read stands behind a record they ask for, or behind a condition; read in their source. */
const READ_LATER = {
  costing_pl_list: ['contactId', 'parentId', 'query'],
  dashboard_overview: ['from', 'to'],
  deals_list: ['includeClosed', 'archived', 'includeTimeline', 'label', 'ownerId'],
  journal_summary: ['from', 'to', 'account', 'source', 'status', 'number', 'q', 'columns', 'sort', 'hideReversed', 'fold', 'cursor', 'foldFrom'],
  list_backups: ['kind', 'status'],
  list_payroll_handoffs: ['from', 'to'],
  migration_get_manifest: ['status'],
  migration_get_plan: ['dataClass', 'state'],
  migration_list_checks: ['stepId', 'against'],
  notifications_list: ['status', 'bucket'],
  payable_selection: ['dueWithinDays', 'vendorIds', 'currency', 'minAmountMinor', 'maxAmountMinor', 'withSkonto', 'q'],
  project_get: ['phaseDone'],
  reports_runs: ['status'],
  sales_order_list: ['format'],
  search_global: ['entityKinds', 'limit', 'cursor'],
};

test('a name a view may carry is one its list asks the view for', async () => {
  const { deps, workspaceId, run } = book();
  const filled = { from: '2026-01-01', to: '2026-01-31' };
  const readOf = {};
  for (const [verb, kind] of Object.entries(VIEW_KIND_OF_VERB)) {
    const made = run('create_saved_view', { entityKind: kind, name: verb });
    if (!made.ok) continue;
    const { inputSchema } = getAction(verb);
    asked.clear();
    await getAction(verb).run(deps, {
      ...Object.fromEntries((inputSchema.required ?? []).map((key) => [key, filled[key] ?? 'none'])),
      workspaceId,
      savedViewId: made.savedView.viewId,
      ...(inputSchema.properties.savedViewWorkspaceId ? { savedViewWorkspaceId: workspaceId } : {}),
    });
    readOf[kind] = new Set([...(readOf[kind] ?? []), ...asked, ...(READ_LATER[verb] ?? [])]);
  }
  // Read by a page of the Studio, or beside these verbs (`READ_BESIDE`).
  const beside = { journal_entry: ['scope', 'period'], workspace: ['rangePreset', 'widgets', 'bankAction', 'tiles'], implementation_task: ['status', 'phase'] };
  for (const [kind, read] of Object.entries(readOf)) {
    const known = unreadFilters(kind, { nobody: 1 }).known;
    assert.deepEqual(known.filter((name) => !read.has(name) && !beside[kind]?.includes(name)), [], kind);
  }
});

test('a filter of the call alone is refused in a view, and the orders of a managed connection have their one', () => {
  const { run } = book();
  assert.deepEqual(run('create_saved_view', { entityKind: 'expense_claim', name: 'Gross', filters: { status: 'draft', minTotalMinor: 100000 } }).unknown, ['minTotalMinor']);
  assert.deepEqual(run('create_saved_view', { entityKind: 'managed_order', name: 'x', filters: { status: 'done', gibtsnicht: 1 } }).unknown, ['gibtsnicht']);
  // US-J01.18: the list of lots takes its sort and three of its filters from the call, so a view cannot promise them.
  assert.deepEqual(run('create_saved_view', { entityKind: 'lot', name: 'Am Lager', filters: { status: 'active', withStock: true, sort: 'expiry', supplierContactId: 'c', locationId: 'l' } }).unknown, ['withStock', 'sort', 'supplierContactId', 'locationId']);
  assert.equal(run('create_saved_view', { entityKind: 'lot', name: 'Aktiv', filters: { status: 'active', itemId: 'i', search: 'RS', expiryBefore: '2026-12-31', invalidDays: true, includeArchived: true } }).ok, true);
});

test('a view saved from an old one keeps its filters, for whoever sees the old one', () => {
  const { deps, workspaceId, run, must } = book();
  const { viewId } = must('create_saved_view', { entityKind: 'contact', name: 'Alt', filters: { partyRole: 'customer' } }).savedView;
  const copy = { entityKind: 'contact', name: 'Neu', filters: { ort: 'Bern', segment: 'Stamm' } };
  assert.equal(run('create_saved_view', copy).error, 'invalid_filters');
  deps.store.db.prepare('UPDATE saved_view SET filters = ? WHERE workspace_id = ? AND id = ?').run('{"ort":"Bern"}', workspaceId, viewId);
  deps.store.db.prepare("UPDATE saved_view SET owner_actor = 'jemand' WHERE id = ?").run(viewId);
  assert.equal(run('create_saved_view', copy).error, 'invalid_filters');
  deps.store.db.prepare('UPDATE saved_view SET owner_actor = NULL WHERE id = ?').run(viewId);
  assert.equal(run('create_saved_view', copy).ok, true);
});
