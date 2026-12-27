// The input boundary, job 5 (D361): the longest search text one call may carry, `mcp.search_max_length`.
// Invented data throughout.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { handleRest, handleRestAsync } from '../../dist/api/rest.js';
import { getAction } from '../../dist/api/registry.js';
import {
  OTHER_SEARCH_FIELDS,
  SEARCH_FIELD_NAMES,
  SEARCH_MAX_LENGTH_DEFAULT,
  SEARCH_MAX_LENGTH_MAX,
  SEARCH_MAX_LENGTH_MIN,
  SEARCH_MAX_LENGTH_SETTING,
  TEXT_MAX_LENGTH_SETTING,
  overlongSearch,
} from '../../dist/api/input-boundary.js';
import { SETTINGS } from '../../dist/core/settings/registry.js';
import { freshDeps, mintWorkspace } from './support.mjs';

const rest = (deps, name, input) => handleRest(name, input, deps).body;
const asStudio = (deps) => ({ ...deps, actor: 'studio' });
const asAgent = (deps) => ({ ...deps, actor: 'agent' });
const text = (n) => 'Muster '.repeat(Math.ceil(n / 7)).slice(0, n);

function world(seed) {
  const deps = freshDeps();
  deps.actor = 'studio';
  const { workspaceId } = mintWorkspace(deps, 'Muster GmbH', `${seed}-ws`);
  return { deps, ws: workspaceId };
}

function set(w, key, value) {
  return getAction('settings_set').run(asStudio(w.deps), { workspaceId: w.ws, key, value, reason: 'Test', idempotencyKey: `${key}-${value}` });
}

test('a search over the limit is refused by name on a list verb, at both doors and for both seats; at the limit it runs', async () => {
  const w = world('sl');
  for (const deps of [asStudio(w.deps), asAgent(w.deps)]) {
    const input = { workspaceId: w.ws, query: text(201) };
    for (const res of [rest(deps, 'list_contacts', input), (await handleRestAsync('list_contacts', input, deps)).body]) {
      assert.deepEqual([res.ok, res.error, res.reason, res.field, res.length, res.maxLength, res.setting], [false, 'invalid_input', 'text_too_long', 'query', 201, 200, SEARCH_MAX_LENGTH_SETTING]);
      assert.match(res.hint, /mcp\.search_max_length/);
      assert.match(res.sentence['de-CH'], /query hat 201 Zeichen.*höchstens 200/);
      assert.match(res.sentence.en, /query has 201 characters/);
    }
    assert.equal(rest(deps, 'list_contacts', { workspaceId: w.ws, query: text(200) }).ok, true);
    assert.equal((await handleRestAsync('list_contacts', { workspaceId: w.ws, query: text(200) }, deps)).body.ok, true);
  }
  w.deps.store.close();
});

test('the other search fields are held too: q, search, a filter object and the short list', () => {
  const w = world('so');
  for (const [verb, input, field] of [
    ['search_global', { q: text(201) }, 'q'],
    ['list_accounts', { search: text(201) }, 'search'],
    ['asset_nbv_summary', { filter: { q: text(201) } }, 'filter.q'],
    ['gl_archive_query', { text: text(201) }, 'text'],
    ['asset_disposal_summary', { filter: { reason: text(201) } }, 'filter.reason'],
    ['list_contacts', { segment: text(201) }, 'segment'],
    ['list_contacts', { role: text(201) }, 'role'],
  ]) {
    const res = rest(asStudio(w.deps), verb, { workspaceId: w.ws, ...input });
    assert.deepEqual([res.reason, res.field, res.maxLength], ['text_too_long', field, 200], `${verb}: ${JSON.stringify(res).slice(0, 300)}`);
  }
  w.deps.store.close();
});

test('where a search text stands: declared at the top level or inside filter/filters, never a field of another name', () => {
  const schema = { type: 'object', properties: { q: { type: 'string' }, filters: { type: 'object' }, note: { type: 'string' } } };
  const find = (input, verb = 'x') => overlongSearch(verb, schema, input, 10);
  assert.deepEqual(find({ q: text(11) }), { field: 'q', length: 11 });
  assert.equal(find({ q: text(10) }), null);
  assert.equal(find({ note: text(11) }), null);
  assert.equal(find({ search: text(11) }), null, 'not declared by this schema: the unknown-field check speaks');
  assert.deepEqual(find({ filters: { query: text(11) } }), { field: 'filters.query', length: 11 });
  assert.deepEqual(find({ patch: { filters: { search: text(11) } } }), { field: 'patch.filters.search', length: 11 });
  assert.equal(find({ lines: [{ q: text(11) }] }), null);
  assert.deepEqual(find({ filters: { query: ['a', text(11)] } }), { field: 'filters.query', length: 11 }, 'a list of texts');
  assert.equal(find({ expected: { filters: { query: text(11) } } }), null, 'what the caller says is stored now');
  assert.deepEqual(SEARCH_FIELD_NAMES, ['q', 'query', 'search']);
  assert.ok(Object.values(OTHER_SEARCH_FIELDS).every((fields) => Object.values(fields).every((why) => why.length > 0)));
});

test('every field on the short list is a field of its verb', () => {
  for (const [verb, fields] of Object.entries(OTHER_SEARCH_FIELDS)) {
    for (const path of Object.keys(fields)) {
      let spec = getAction(verb).inputSchema;
      // An object the schema leaves open names no fields: what is below it cannot be read here (it has its own test).
      for (const part of path.split('.')) spec = spec !== undefined && spec.properties === undefined ? spec : spec?.properties?.[part];
      assert.ok(spec, `${verb} declares no ${path}`);
    }
  }
});

test('the limit is a setting of the workspace: raised and lowered it takes effect, its range is held, and it locks nobody out', () => {
  const w = world('ss');
  const entry = SETTINGS.find((s) => s.key === SEARCH_MAX_LENGTH_SETTING);
  assert.deepEqual([entry.schema.type, entry.schema.min, entry.schema.max, entry.default], ['integer', SEARCH_MAX_LENGTH_MIN, SEARCH_MAX_LENGTH_MAX, SEARCH_MAX_LENGTH_DEFAULT]);
  const ask = (n) => rest(asStudio(w.deps), 'list_contacts', { workspaceId: w.ws, query: text(n) });
  assert.equal(set(w, SEARCH_MAX_LENGTH_SETTING, 500).ok, true);
  assert.equal(ask(500).ok, true);
  assert.equal(ask(501).maxLength, 500);
  assert.equal(set(w, SEARCH_MAX_LENGTH_SETTING, SEARCH_MAX_LENGTH_MIN).ok, true);
  assert.equal(ask(50).ok, true);
  assert.equal(ask(51).maxLength, 50);
  for (const value of [49, 2001]) assert.equal(set(w, SEARCH_MAX_LENGTH_SETTING, value).ok, false, `${value} was taken`);
  // At the lowest limit the setting can still be changed back.
  assert.equal(set(w, SEARCH_MAX_LENGTH_SETTING, 201).ok, true);
  assert.equal(ask(201).ok, true);
  w.deps.store.close();
});

test('the general limit still applies, and a note field keeps it', () => {
  const w = world('sg');
  const contact = (key, description) => ({ workspaceId: w.ws, partyRole: 'customer', name: 'Muster Kundin AG', description, idempotencyKey: key });
  assert.equal(rest(asStudio(w.deps), 'create_contact', contact('sg-1', text(5_000))).ok, true, 'a long note is no search');
  const over = rest(asStudio(w.deps), 'create_contact', contact('sg-2', text(20_001)));
  assert.deepEqual([over.maxLength, over.setting], [20_000, TEXT_MAX_LENGTH_SETTING]);
  // Where all text is held shorter than a search, the general limit is the one that speaks.
  assert.equal(set(w, SEARCH_MAX_LENGTH_SETTING, 2000).ok, true);
  assert.equal(set(w, TEXT_MAX_LENGTH_SETTING, 1000).ok, true);
  const low = rest(asStudio(w.deps), 'list_contacts', { workspaceId: w.ws, query: text(1001) });
  assert.deepEqual([low.maxLength, low.setting], [1000, TEXT_MAX_LENGTH_SETTING]);
  w.deps.store.close();
});

test('an unknown workspace gets the default and is not told the setting', () => {
  const w = world('su');
  assert.equal(set(w, SEARCH_MAX_LENGTH_SETTING, 500).ok, true);
  const res = rest(asStudio(w.deps), 'list_contacts', { workspaceId: 'ws_unknown', query: text(201) });
  assert.deepEqual([res.reason, res.maxLength, res.setting, res.hint], ['text_too_long', 200, undefined, undefined]);
  w.deps.store.close();
});

test('a saved view cannot carry a search past the limit: refused on storing, and on applying when it came another way', () => {
  const w = world('sv');
  const person = asStudio(w.deps);
  const store = (entityKind, filters, key) => rest(person, 'create_saved_view', { workspaceId: w.ws, entityKind, name: `Sicht ${key}`, filters, idempotencyKey: key });
  for (const [kind, filters, field] of [
    ['gl_archive_entry', { text: text(201) }, 'filters.text'],
    ['contact', { segment: text(201) }, 'filters.segment'],
    ['contact', { role: text(201) }, 'filters.role'],
    ['contact', { query: text(201) }, 'filters.query'],
    ['contact', { query: [text(201)] }, 'filters.query'],
  ]) {
    const refused = store(kind, filters, `sv-${kind}-${Object.keys(filters)[0]}`);
    assert.deepEqual([refused.ok, refused.reason, refused.field, refused.maxLength], [false, 'text_too_long', field, 200], JSON.stringify(refused).slice(0, 300));
  }
  const made = store('gl_archive_entry', { text: text(200) }, 'sv-ok');
  assert.equal(made.ok, true, JSON.stringify(made).slice(0, 300));
  const id = w.deps.store.db.prepare('SELECT id FROM saved_view WHERE workspace_id = ?').get(w.ws).id;
  const run = () => rest(person, 'gl_archive_query', { workspaceId: w.ws, savedViewId: id });
  assert.equal(run().ok, true);
  // As a restore or a configuration package brings it.
  w.deps.store.db.prepare('UPDATE saved_view SET filters = ? WHERE id = ?').run(JSON.stringify({ text: text(10_000) }), id);
  const refused = run();
  assert.deepEqual([refused.ok, refused.reason, refused.field, refused.savedViewId, refused.setting], [false, 'text_too_long', 'filters.text', id, SEARCH_MAX_LENGTH_SETTING]);
  // It can still be changed.
  const changed = rest(person, 'update_saved_view', { workspaceId: w.ws, viewId: id, patch: { filters: { text: 'Miete' } }, idempotencyKey: 'sv-up' });
  assert.equal(changed.ok, true, JSON.stringify(changed).slice(0, 300));
  assert.equal(run().ok, true);
  w.deps.store.close();
});

test('the export of the disposal report holds the same limit as the report', () => {
  const w = world('se');
  const res = rest(asStudio(w.deps), 'asset_report_export', { workspaceId: w.ws, report: 'disposals', params: { filter: { reason: text(201) } } });
  assert.deepEqual([res.reason, res.field, res.maxLength], ['text_too_long', 'params.filter.reason', 200], JSON.stringify(res).slice(0, 300));
  w.deps.store.close();
});
