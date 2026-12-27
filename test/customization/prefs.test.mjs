// D178 point 7, the per-person preferences (G00 spec §10): the def registry and the four verbs.
//
// The conformance floor already holds idempotent-on-rows and §H-TENANT over every verb in ACTIONS. These
// tests state what the PREFERENCE registry promises on top: a def is asserted at load, every schema shape
// admits exactly its values, an unknown key or area is refused with a hint, a missing row reads the
// default, a preference belongs to the calling actor and nobody else, a `workspace` preference stays in
// its workspace while a `person` one follows the actor, a reset clears exactly what was stored, only a
// member reaches the verbs, and a plugin call never writes.
//
// SYNTHETIC BY CONSTRUCTION: the workspaces, the actors and every value here are invented.

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { callTool } from '../../dist/api/mcp.js';
import { makeContext } from '../../dist/core/context.js';
import { withinPluginCall } from '../../dist/core/plugins/callScope.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import {
  PREF_DEFS,
  PREF_AREAS,
  MAX_PREF_JSON_BYTES,
  assertPrefDefs,
  prefDef,
  prefJsonProblem,
  prefValueFits,
  prefRegistry,
  prefsGet,
  prefsList,
  prefsReset,
  prefsSet,
  suggestPrefKey,
} from '../../dist/core/customization/index.js';
import { OVERVIEW_TILE_IDS } from '../../dist/core/customization/prefDefs/overview.js';
import { AGENT_MAY_SET_PREFS } from '../../dist/core/customization/prefDefs/agentAccess.js';
import { CAPABILITY_FOR_ACTION, requiredCapabilitiesFor, isUngated } from '../../dist/core/access/actionCapabilities.js';
import { NOT_AUTOMATABLE, NOT_AUTOMATABLE_LEGS } from '../../dist/core/automation/denylist.js';
import { WAY_BACK } from '../../dist/core/agent/wayBack.js';

const T = (en, de) => ({ en, 'de-CH': de });
const AREA = { id: 'probe', label: T('Probe', 'Probe') };

/** A synthetic registry covering every schema shape and BOTH scopes, driven through the real verbs. */
const TEST_DEFS = [
  {
    key: 'probe.colour',
    schema: { type: 'enum', values: ['red', 'green'] },
    default: 'red',
    scope: 'person',
    area: AREA,
    label: T('Colour', 'Farbe'),
    description: T('A colour.', 'Eine Farbe.'),
    valueLabels: { red: T('Red', 'Rot'), green: T('Green', 'Grün') },
  },
  {
    key: 'probe.rows',
    schema: { type: 'integer', min: 1, max: 50 },
    default: 10,
    scope: 'workspace',
    area: AREA,
    label: T('Rows', 'Zeilen'),
    description: T('How many rows.', 'Wie viele Zeilen.'),
  },
  {
    key: 'probe.ratio',
    schema: { type: 'number', min: 0, max: 1 },
    default: 0.5,
    scope: 'workspace',
    area: AREA,
    label: T('Ratio', 'Verhältnis'),
    description: T('A ratio.', 'Ein Verhältnis.'),
  },
  {
    key: 'probe.flag',
    schema: { type: 'boolean' },
    default: false,
    scope: 'person',
    area: AREA,
    label: T('Flag', 'Schalter'),
    description: T('A flag.', 'Ein Schalter.'),
  },
  {
    key: 'probe.name',
    schema: { type: 'string', maxLength: 8 },
    default: '',
    scope: 'person',
    area: AREA,
    label: T('Name', 'Name'),
    description: T('A short name.', 'Ein kurzer Name.'),
  },
  {
    key: 'probe.order',
    schema: { type: 'json', root: 'array', maxBytes: 64 },
    default: [],
    scope: 'workspace',
    area: AREA,
    label: T('Order', 'Reihenfolge'),
    description: T('An ordered list.', 'Eine geordnete Liste.'),
  },
];
const PROBE = prefRegistry(TEST_DEFS);

const ctxFor = (deps, workspaceId, actor, extra = {}) =>
  makeContext(deps.store, { workspaceId, actor, clock: deps.clock, ids: deps.ids, ...extra });

function world() {
  const deps = freshDeps();
  const a = mintWorkspace(deps, 'Alpen GmbH', 'ws-a').workspaceId;
  const b = mintWorkspace(deps, 'Berg AG', 'ws-b').workspaceId;
  const call = (name, input, actor = 'studio') => getAction(name).run({ ...deps, actor }, input);
  const rows = (table) => deps.store.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all();
  return { deps, a, b, call, rows };
}

// --- the def registry ---------------------------------------------------------------------------

test('the live registry is well formed: the appearance area carries the colour scheme and the density', () => {
  assertPrefDefs(PREF_DEFS);
  // Pinned, literally (critic N4 L3): appearance (E0), then attention (N4), then the rail's nav (N6), then bank (N2), then overview (N5), then the area pages (D211), then the payments (D213), then the transaction lines (D215), then the settings pages (D214 point 8). A later area file appends here.
  assert.deepEqual(PREF_AREAS.map((a) => a.id), ['appearance', 'attention', 'nav', 'bank', 'overview', 'area', 'payments', 'lines', 'settings', 'search', 'money', 'feedback', 'forms', 'customization', 'items', 'documents', 'sales_orders', 'deals', 'forecast', 'recurring', 'retainers', 'payroll', 'assets', 'cash', 'purchasing', 'goods_receipts', 'requisitions', 'projects', 'time', 'billing', 'inventory', 'containers', 'payables', 'spesen', 'setup', 'backups', 'tables', 'admin', 'vat', 'accounts', 'closing', 'releases', 'review', 'access', 'konzern', 'turnover', 'insights', 'reports', 'journal', 'prices', 'open_items', 'agent', 'help']);
  const theme = prefDef('appearance.theme');
  assert.deepEqual(theme.schema, { type: 'enum', values: ['light', 'dark', 'system'] });
  assert.equal(theme.default, 'system');
  assert.equal(theme.scope, 'person');
  assert.deepEqual(Object.keys(theme.valueLabels).sort(), ['dark', 'light', 'system']);
  const density = prefDef('appearance.density');
  assert.deepEqual(density.schema, { type: 'enum', values: ['komfortabel', 'kompakt'] });
  assert.equal(density.default, 'komfortabel');
  assert.equal(density.scope, 'person');
  for (const d of PREF_DEFS) assert.equal(prefValueFits(d.schema, d.default), true, `${d.key}: the default fits`);
});

test('D201: the Übersicht is arranged in place by default, its doors and the old waiting list are off, the suggestions card is an item', () => {
  const pinned = {
    'overview.customize': [['inline', 'edit_mode'], 'inline'],
    'overview.doors': [['hidden', 'shown'], 'hidden'],
    'overview.suggestions_empty': [['line', 'hide'], 'line'],
    'overview.waiting_list': [['hidden', 'shown'], 'hidden'],
  };
  for (const [key, [values, fallback]] of Object.entries(pinned)) {
    const d = prefDef(key);
    assert.deepEqual(d.schema, { type: 'enum', values }, `${key}: its values`);
    assert.equal(d.default, fallback, `${key}: its default`);
    assert.equal(d.scope, 'person', `${key}: a person's choice, kept across mandates`);
    assert.equal(d.area.id, 'overview');
  }
  // The suggestions card is arranged in `overview.tiles` like the bank item, and fits with the rest.
  assert.ok(OVERVIEW_TILE_IDS.includes('suggestions'));
  assert.ok(OVERVIEW_TILE_IDS.includes('bank_inbox'));
});

test('D211: groups stay open, the area pages show their figures, and one arrangement holds every area page', () => {
  const groupOpen = prefDef('nav.group_open');
  assert.deepEqual(groupOpen.schema, { type: 'enum', values: ['many', 'one'] });
  assert.equal(groupOpen.default, 'many');
  assert.equal(groupOpen.scope, 'person');
  assert.equal(groupOpen.area.id, 'nav');
  const figures = prefDef('overview.area_figures');
  assert.deepEqual(figures.schema, { type: 'enum', values: ['shown', 'hidden'] });
  assert.equal(figures.default, 'shown');
  assert.equal(figures.scope, 'person');
  assert.equal(figures.area.id, 'overview');
  const layout = prefDef('area.layout');
  assert.deepEqual(layout.schema, { type: 'json', root: 'object', maxBytes: 8192 });
  assert.deepEqual(layout.default, {});
  assert.equal(layout.scope, 'person');
  // The largest arrangement the Studio writes: nine areas, sixty pages, every field set, fits the cap.
  const full = {};
  for (let a = 0; a < 9; a += 1) {
    full[`area-number-${a}`] = Array.from({ length: 14 }, (_, i) => ({ id: `inventory-valuation-runs-${i}`, on: i % 2 === 0, size: 'large' }));
  }
  assert.equal(prefValueFits(layout.schema, full), true, 'every area, every page, every field fits');
});

test('owner, 24.12.2026: one preference holds the sizes of the boxes on the pages without an arrangement; a full one fits', () => {
  const d = prefDef('appearance.box_sizes');
  assert.deepEqual([d.schema, d.default, d.scope, d.area.id], [{ type: 'json', root: 'object', maxBytes: 4096 }, {}, 'person', 'appearance']);
  assert.equal(AGENT_MAY_SET_PREFS.has('appearance.box_sizes'), false, 'default deny: the person sizes their own boxes');
  // Eight pages of eight boxes, wider and higher each.
  const full = Object.fromEntries(Array.from({ length: 8 }, (_, p) => [`supplier_scorecard_${p}`, Object.fromEntries(Array.from({ length: 8 }, (_x, b) => [`match_override_rate_${b}`, { c: 12, r: 3 }]))]));
  assert.equal(prefValueFits(d.schema, full), true);
  assert.equal(prefValueFits(d.schema, []), false, 'a list is no map of pages');
});

test('D180: the Übersicht arranges its key figures and its cards; a full arrangement of either fits its byte cap', () => {
  const tiles = prefDef('overview.tiles');
  // D186: an entry is `{ id, on, w?, compare?, trend? }` over the whole key-figure library, so the cap is 4096.
  assert.deepEqual(tiles.schema, { type: 'json', root: 'array', maxBytes: 4096 });
  assert.deepEqual(tiles.default, []);
  assert.equal(tiles.scope, 'person');
  assert.equal(tiles.area.id, 'overview');
  // Every tile the registry knows, the bank item included, hidden and shown, in one stored list.
  const allTiles = ['revenue', 'cash', 'ar_aging', 'ap_aging', 'utilisation', 'project_margin', 'mwst_due', 'stock_value', 'bank_inbox'].map(
    (id, i) => ({ id, on: i % 2 === 0 }),
  );
  assert.equal(prefValueFits(tiles.schema, allTiles), true, 'nine tiles fit');
  // The largest arrangement D186 writes: every tile of the library, each with every optional field set.
  const fullLibrary = OVERVIEW_TILE_IDS.map((id) => ({ id, on: true, w: 'double', compare: 'previous_year', trend: true }));
  assert.equal(prefValueFits(tiles.schema, fullLibrary), true, 'the whole D186 library, every field set, fits');
  const widgets = prefDef('overview.widgets');
  // All six cards, each one full width: the largest arrangement the Studio writes.
  const allCards = ['expense_donut', 'money_in_out', 'open_creditors', 'open_tasks', 'cash_flow', 'expense_bars'].map((id) => ({ id, on: true, w: 'full' }));
  assert.equal(prefValueFits(widgets.schema, allCards), true, 'six full-width cards fit');
  // The two existing keys keep their keys and values (no migration).
  assert.deepEqual(prefDef('overview.content').schema, { type: 'enum', values: ['bexio', 'trends', 'figures'] });
  // D214 point 6: the bank action gains `footer`; the tile stays the default.
  assert.deepEqual(prefDef('overview.bank_action').schema, { type: 'enum', values: ['tile', 'card', 'bar', 'footer'] });
  assert.equal(prefDef('overview.bank_action').default, 'tile');
});

test('D214: the Übersicht fits its content, the card finish and the menu footer are person settings with the picked defaults', () => {
  const pinned = {
    'overview.layout': [['grid', 'zones', 'figures_first', 'sections', 'strip'], 'grid', 'overview'],
    // D215 point 9 amends D214 point 1: `row_filled` is the new default, `content` and `row` stay values.
    'overview.item_height': [['row_filled', 'content', 'row'], 'row_filled', 'overview'],
    'overview.suggestions_frame': [['card', 'none'], 'card', 'overview'],
    'overview.tile_date': [['shown', 'hover', 'hidden'], 'shown', 'overview'],
    'overview.unset_tiles': [['hide', 'setup'], 'hide', 'overview'],
    'attention.row_actions': [['column', 'over_date', 'column_hover'], 'column', 'attention'],
    'appearance.card_depth': [['soft', 'flat'], 'soft', 'appearance'],
    'appearance.card_radius': [['large', 'medium', 'small'], 'large', 'appearance'],
    'appearance.row_hover': [['inset', 'full'], 'inset', 'appearance'],
    // D297: the focus and state effects.
    'appearance.focus_style': [['rand', 'heute', 'hauch', 'grund'], 'rand', 'appearance'],
    'appearance.hover_edge': [['neutral', 'akzent'], 'neutral', 'appearance'],
    'appearance.row_focus': [['grund', 'box'], 'grund', 'appearance'],
    'appearance.row_actions': [['voll', 'bei_hover'], 'voll', 'appearance'],
    'nav.theme_toggle': [['footer', 'status_menu'], 'footer', 'nav'],
  };
  for (const [key, [values, fallback, area]] of Object.entries(pinned)) {
    const d = prefDef(key);
    assert.ok(d !== undefined, `${key} is registered`);
    assert.deepEqual(d.schema, { type: 'enum', values }, `${key}: its values`);
    assert.equal(d.default, fallback, `${key}: its default`);
    assert.equal(d.scope, 'person', `${key}: a person's choice, kept across mandates`);
    assert.equal(d.area.id, area);
    for (const v of values) assert.ok(d.valueLabels[v].en !== '' && d.valueLabels[v]['de-CH'] !== '', `${key}=${v}: both locales`);
  }
});

test('D215: the Übersicht round 3 and the opened menu are person settings with the picked defaults', () => {
  const pinned = {
    'overview.bank_button': [['beside', 'below'], 'beside', 'overview'],
    'overview.figures_toggle': [['icon', 'heading', 'segments'], 'icon', 'overview'],
    'overview.loading': [['skeleton', 'keep_dim', 'instant'], 'skeleton', 'overview'],
    'nav.peek_footer': [['row', 'column'], 'row', 'nav'],
    'nav.peek_groups': [['in_place', 'flyout'], 'in_place', 'nav'],
    'nav.favourite_repeats': [['hide', 'show'], 'hide', 'nav'],
    // D215 points 1, 3, 4, 5, 7 and 8: the one Buchungszeile on Bank, Pendenzen and the Übersicht.
    'lines.layout': [['ledger', 'fields', 'sheet'], 'ledger', 'lines'],
    'lines.rare_actions': [['icons', 'menu'], 'icons', 'lines'],
    'lines.rule_save': [['dropdown', 'star'], 'dropdown', 'lines'],
    'bank.rule_name': [['effect', 'label', 'label_first'], 'label_first', 'bank'],
    'bank.list_scroll': [['page', 'box'], 'page', 'bank'],
    'attention.open_line': [['full', 'compact'], 'full', 'attention'],
    'attention.todo_actions': [['row', 'text'], 'row', 'attention'],
  };
  for (const [key, [values, fallback, area]] of Object.entries(pinned)) {
    const d = prefDef(key);
    assert.ok(d !== undefined, `${key} is registered`);
    assert.deepEqual(d.schema, { type: 'enum', values }, `${key}: its values`);
    assert.equal(d.default, fallback, `${key}: its default`);
    assert.equal(d.scope, 'person', `${key}: a person's choice, kept across mandates`);
    assert.equal(d.area.id, area);
    for (const v of values) assert.ok(d.valueLabels[v].en !== '' && d.valueLabels[v]['de-CH'] !== '', `${key}=${v}: both locales`);
  }
  // The folded key figures are remembered per person, open by default.
  const folded = prefDef('overview.figures_folded');
  assert.deepEqual(folded.schema, { type: 'boolean' });
  assert.equal(folded.default, false);
  assert.equal(folded.scope, 'person');
  assert.equal(folded.area.id, 'overview');
});

test('D216: the line and lists of round 4 are person settings with the picked defaults', () => {
  const pinned = {
    'lines.columns': [['content', 'ratio'], 'content', 'lines'],
    'lines.spare_space': [['end', 'before_amount', 'text'], 'end', 'lines'],
    'lines.rare_place': [['actions_column', 'menu', 'bottom_left'], 'actions_column', 'lines'],
    'lines.phone_actions': [['under_amount', 'centred'], 'under_amount', 'lines'],
    'lines.phone_meta': [['text', 'account'], 'text', 'lines'],
    'lines.cut_first': [['account', 'text'], 'account', 'lines'],
    'lines.account_room': [['spare', 'kept'], 'spare', 'lines'],
    'lines.phone_select': [['mode', 'always'], 'mode', 'lines'],
    'lines.stale_mark': [['glyph', 'word'], 'glyph', 'lines'],
    'lines.rule_note': [['ask', 'off'], 'ask', 'lines'],
    'lines.open_fields': [['text_wide', 'row_line'], 'text_wide', 'lines'],
    'money.incoming_plus': [['green', 'ink'], 'green', 'money'],
    'money.currency_code': [['every_row', 'head_or_foreign'], 'every_row', 'money'],
    'feedback.channel': [['github', 'email'], 'github', 'feedback'],
    'appearance.list_date': [['short', 'full'], 'short', 'appearance'],
    'attention.todo_chevron': [['off', 'on'], 'off', 'attention'],
    'attention.gap_import': [['row', 'heading'], 'row', 'attention'],
    'bank.status_chip': [['icons', 'words'], 'icons', 'bank'],
  };
  for (const [key, [values, fallback, area]] of Object.entries(pinned)) {
    const d = prefDef(key);
    assert.ok(d !== undefined, `${key} is registered`);
    assert.deepEqual(d.schema, { type: 'enum', values }, `${key}: its values`);
    assert.equal(d.default, fallback, `${key}: its default`);
    assert.equal(d.scope, 'person', `${key}: a person's choice, kept across mandates`);
    assert.equal(d.area.id, area);
    for (const v of values) assert.ok(d.valueLabels[v].en !== '' && d.valueLabels[v]['de-CH'] !== '', `${key}=${v}: both locales`);
  }
});

test('Journal 22.12.2026: every choice of the page is a person setting with the owner\'s pick as its default', () => {
  const pinned = {
    'journal.layout': [['days', 'folded'], 'days'],
    'journal.account_names': [['once', 'number', 'always'], 'once'],
    'journal.fold_from': [['2', '3', '5'], '3'],
    'journal.reversed': [['show', 'hide'], 'show'],
    'journal.entry_open': [['below', 'side'], 'below'],
    'journal.order': [['newest', 'oldest'], 'newest'],
    'journal.period_start': [['month', 'quarter', 'year'], 'month'],
    'journal.account_columns': [['show', 'hide'], 'show'],
    'journal.receipt_column': [['show', 'hide'], 'show'],
  };
  for (const [key, [values, fallback]] of Object.entries(pinned)) {
    const d = prefDef(key);
    assert.ok(d !== undefined, `${key} is registered`);
    assert.deepEqual(d.schema, { type: 'enum', values }, `${key}: its values`);
    assert.equal(d.default, fallback, `${key}: its default`);
    assert.equal(d.scope, 'person', `${key}: a person's choice; the company only sets what it starts with`);
    assert.equal(d.area.id, 'journal');
  }
});

test('Journal 22.12.2026: a person follows the company default until they choose, and again after a reset; no other workspace is asked', () => {
  const w = world();
  const pref = (workspaceId, key = 'journal.account_names') => {
    const { pref: p } = w.call('prefs_get', { workspaceId, key });
    const listed = w.call('prefs_list', { workspaceId }).prefs.find((x) => x.key === key);
    assert.deepEqual(listed, p, 'the list and the single read say the same');
    return [p.value, p.default, p.isDefault];
  };
  const company = (key, value) => w.call('settings_set', { workspaceId: w.a, key, value, reason: 'erfunden', idempotencyKey: `${key}-${value}` });
  assert.deepEqual(pref(w.a), ['once', 'once', true]);
  assert.equal(company('journal.account_names_default', 'always').ok, true);
  assert.deepEqual(pref(w.a), ['always', 'always', true], 'followed, not stored');
  assert.deepEqual(pref(w.b), ['once', 'once', true], '§H-TENANT: the other company keeps its own');
  assert.equal(w.call('prefs_set', { workspaceId: w.a, key: 'journal.account_names', value: 'number' }).changed, true);
  assert.deepEqual(pref(w.a), ['number', 'always', false], 'a person\'s own choice stands over the company\'s');
  company('journal.account_names_default', 'once');
  assert.deepEqual(pref(w.a), ['number', 'once', false]);
  w.call('prefs_reset', { workspaceId: w.a, key: 'journal.account_names' });
  assert.deepEqual(pref(w.a), ['once', 'once', true]);
  // Every choice of the page has its company default, with the very same values and the very same start.
  for (const d of PREF_DEFS.filter((x) => x.area.id === 'journal')) {
    const setting = w.call('settings_get', { workspaceId: w.a, key: `${d.key}_default` }).setting;
    assert.deepEqual([d.companyDefault, setting.schema.values, setting.default], [`${d.key}_default`, d.schema.values, d.default], d.key);
    const other = d.schema.values.find((v) => v !== d.default);
    assert.equal(company(`${d.key}_default`, other).ok, true);
    assert.equal(pref(w.a, d.key)[0], other);
  }
});

test('D257 item 6: the Studio language is a person setting, de-CH by default, English selectable, and the agent may not set it', () => {
  const d = prefDef('appearance.language');
  assert.ok(d !== undefined, 'appearance.language is registered');
  assert.deepEqual(d.schema, { type: 'enum', values: ['de-CH', 'en'] });
  assert.equal(d.default, 'de-CH');
  assert.equal(d.scope, 'person', 'one language for the person in every workspace');
  assert.equal(d.valueLabels['de-CH']['de-CH'], 'Deutsch');
  assert.equal(d.valueLabels.en['de-CH'], 'English', 'each language named in itself');
  assert.equal(AGENT_MAY_SET_PREFS.has('appearance.language'), false, 'default deny: the person picks their own language');
});

test('D257 item 7: the header primary is outlined by default, the accent fill a person setting', () => {
  const d = prefDef('appearance.header_primary');
  assert.ok(d !== undefined, 'appearance.header_primary is registered');
  assert.deepEqual(d.schema, { type: 'enum', values: ['outline', 'filled'] });
  assert.equal(d.default, 'outline', 'brass only where something posts or issues');
  assert.equal(d.scope, 'person');
  for (const v of ['outline', 'filled']) assert.ok(d.valueLabels[v].en !== '' && d.valueLabels[v]['de-CH'] !== '', v);
});

test('UI pilot 21.11.2026: the Vorschläge view choices are person settings with the owner\'s picks as defaults', () => {
  const pinned = {
    'lines.multi_view': [['steps', 'list', 'statement'], 'steps'],
    'lines.multi_start': [['first_with_fields', 'all'], 'all'],
    'lines.multi_all_place': [['first', 'last'], 'first'],
    'lines.missing_mark': [['on', 'off'], 'on'],
    'lines.part_fields': [['fields', 'read'], 'fields'],
    'lines.vat_mark': [['pct', 'chip', 'hover'], 'pct'],
    'lines.account_names': [['once', 'always'], 'once'],
    'lines.details_place': [['left', 'right', 'top'], 'left'],
    'lines.bank_text': [['clean', 'raw'], 'clean'],
    'lines.part_names': [['text', 'kind'], 'text'],
  };
  for (const [key, [values, fallback]] of Object.entries(pinned)) {
    const d = prefDef(key);
    assert.ok(d !== undefined, `${key} is registered`);
    assert.deepEqual(d.schema, { type: 'enum', values }, `${key}: its values`);
    assert.equal(d.default, fallback, `${key}: its default`);
    assert.equal(d.scope, 'person', `${key}: a person's choice, kept across mandates`);
    assert.equal(d.area.id, 'lines');
    for (const v of values) assert.ok(d.valueLabels[v].en !== '' && d.valueLabels[v]['de-CH'] !== '', `${key}=${v}: both locales`);
  }
  // D212: each is findable in the settings search by its own words, in both locales.
  assert.equal(prefDef('lines.multi_view').label['de-CH'], 'Buchung mit mehreren Teilen');
  assert.equal(prefDef('lines.vat_mark').label['de-CH'], 'MWST-Anteil');
  assert.equal(prefDef('lines.details_place').label['de-CH'], 'Angaben der Bankzeile');
});

test('D261: the opened bank line is a person setting, the owner\'s pick "Zwei Zeilen" its default, findable by its label', () => {
  const d = prefDef('lines.open_layout');
  assert.ok(d !== undefined, 'lines.open_layout is registered');
  assert.deepEqual(d.schema, { type: 'enum', values: ['two_rows', 'one_row'] });
  assert.equal(d.default, 'two_rows', 'the pick of 04.12.2026');
  assert.equal(d.scope, 'person', "a person's choice, kept across mandates");
  assert.equal(d.area.id, 'lines');
  assert.equal(d.label['de-CH'], 'Geöffnete Bankzeile');
  assert.equal(d.label.en, 'Opened bank line');
  for (const v of ['two_rows', 'one_row']) assert.ok(d.valueLabels[v].en !== '' && d.valueLabels[v]['de-CH'] !== '', v);
  // Its label is its own in the area (D212: an exact label finds exactly this setting).
  const sameLabel = PREF_DEFS.filter((x) => x.label['de-CH'] === 'Geöffnete Bankzeile' || x.label.en === 'Opened bank line');
  assert.deepEqual(sameLabel.map((x) => x.key), ['lines.open_layout']);
  // It sits first among the open line's view choices (the pilot keys), before the multi-part view.
  const lines = PREF_DEFS.filter((x) => x.area.id === 'lines').map((x) => x.key);
  assert.equal(lines.indexOf('lines.open_layout') + 1, lines.indexOf('lines.multi_view'));
});

test('D224: the Bank line view and the receipt filter are person settings with the owner\'s pick as default', () => {
  const pinned = {
    'bank.line_view': [['pendenzen', 'ledger'], 'pendenzen'],
    'bank.payout_chooser': [['rows', 'field', 'pairs'], 'rows'],
    'bank.receipt_filter': [['open_and_booked', 'booked_only'], 'open_and_booked'],
  };
  for (const [key, [values, fallback]] of Object.entries(pinned)) {
    const d = prefDef(key);
    assert.ok(d !== undefined, `${key} is registered`);
    assert.deepEqual(d.schema, { type: 'enum', values }, `${key}: its values`);
    assert.equal(d.default, fallback, `${key}: its default`);
    assert.equal(d.scope, 'person', `${key}: a person's choice, kept across mandates`);
    assert.equal(d.area.id, 'bank');
    for (const v of values) assert.ok(d.valueLabels[v].en !== '' && d.valueLabels[v]['de-CH'] !== '', `${key}=${v}: both locales`);
  }
  assert.equal(prefDef('bank.line_view').label['de-CH'], 'Bankzeile');
});

test('D214 point 8: setting choices show as icons by default, words stay a value', () => {
  const d = prefDef('settings.choice_style');
  assert.ok(d !== undefined, 'settings.choice_style is registered');
  assert.deepEqual(d.schema, { type: 'enum', values: ['icons', 'words'] });
  assert.equal(d.default, 'icons');
  assert.equal(d.scope, 'person', "a person's choice, kept across mandates");
  assert.equal(d.area.id, 'settings');
  assert.deepEqual(d.valueLabels.icons, { en: 'Icons', 'de-CH': 'Symbole' });
  assert.deepEqual(d.valueLabels.words, { en: 'Words', 'de-CH': 'Wörter' });
});

test('a malformed def is a crash on load, one refusal per shape', () => {
  const ok = TEST_DEFS[0];
  assert.doesNotThrow(() => assertPrefDefs(TEST_DEFS));
  const bad = [
    [{ ...ok, key: 'NoDot' }, /lower case/],
    [{ ...ok, key: 'other.colour' }, /area id/],
    [{ ...ok, area: { id: 'Bad-Id', label: AREA.label }, key: 'Bad-Id.x' }, /lower case|area id/],
    [{ ...ok, scope: 'device' }, /scope/],
    [{ ...ok, default: 'blue' }, /default/],
    [{ ...ok, schema: { type: 'enum', values: ['red'] }, valueLabels: { red: T('Red', 'Rot') } }, /two values/],
    [{ ...ok, valueLabels: undefined }, /valueLabels/],
    [{ ...ok, valueLabels: { red: T('Red', 'Rot') } }, /'green' lacks/],
    [{ ...ok, valueLabels: { ...ok.valueLabels, blue: T('Blue', 'Blau') } }, /not one of its values/],
    [{ ...TEST_DEFS[1], valueLabels: { a: T('A', 'A') } }, /enum only/],
    [{ ...TEST_DEFS[5], schema: { type: 'json', root: 'array', maxBytes: MAX_PREF_JSON_BYTES + 1 } }, /maxBytes/],
    [{ ...TEST_DEFS[5], default: {} }, /default/],
    [{ ...ok, label: T('', 'Farbe') }, /en or de-CH/],
    [{ ...TEST_DEFS[1], schema: { type: 'integer', min: 5, max: 1 } }, /min is above max/],
  ];
  for (const [def, message] of bad) assert.throws(() => assertPrefDefs([def]), message, JSON.stringify(def.key));
  assert.throws(() => assertPrefDefs([ok, ok]), /twice/);
  assert.throws(
    () => assertPrefDefs([ok, { ...TEST_DEFS[3], area: { id: 'probe', label: T('Other', 'Andere') } }]),
    /two different labels/,
  );
});

test('every schema shape admits exactly its values, with no coercion', () => {
  const s = (key) => PROBE.byKey.get(key).schema;
  assert.equal(prefValueFits(s('probe.colour'), 'green'), true);
  assert.equal(prefValueFits(s('probe.colour'), 'blue'), false);
  assert.equal(prefValueFits(s('probe.rows'), 50), true);
  assert.equal(prefValueFits(s('probe.rows'), 51), false);
  assert.equal(prefValueFits(s('probe.rows'), 2.5), false);
  assert.equal(prefValueFits(s('probe.rows'), '10'), false, '"10" is not the integer 10');
  assert.equal(prefValueFits(s('probe.ratio'), 0.25), true);
  assert.equal(prefValueFits(s('probe.ratio'), Number.NaN), false);
  assert.equal(prefValueFits(s('probe.flag'), true), true);
  assert.equal(prefValueFits(s('probe.flag'), 'true'), false);
  assert.equal(prefValueFits(s('probe.name'), 'Kasse'), true);
  assert.equal(prefValueFits(s('probe.name'), 'zu langer Name'), false);
  assert.equal(prefValueFits(s('probe.order'), ['a', 'b']), true);
  assert.equal(prefJsonProblem(s('probe.order'), { a: 1 }), 'wrong_root');
  assert.equal(prefJsonProblem(s('probe.order'), [Number.POSITIVE_INFINITY]), 'not_json');
  assert.equal(prefJsonProblem(s('probe.order'), ['x'.repeat(80)]), 'too_large');
  // 35 characters, 66 UTF-8 bytes: over a 64-byte bound although far under it in characters.
  assert.equal(prefJsonProblem(s('probe.order'), ['ä'.repeat(31)]), 'too_large', 'the bound is UTF-8 bytes, not characters');
});

// --- the verbs ----------------------------------------------------------------------------------

test('a preference with no stored value reads its default, and prefs_list says so for every key', () => {
  const w = world();
  const listed = w.call('prefs_list', { workspaceId: w.a });
  assert.equal(listed.ok, true);
  assert.deepEqual(listed.prefs.map((p) => p.key), PREF_DEFS.map((d) => d.key));
  for (const p of listed.prefs) {
    assert.equal(p.isDefault, true);
    assert.equal(p.stale, false);
    assert.deepEqual(p.value, p.default);
    assert.equal(p.updatedAt, null);
  }
  assert.deepEqual(listed.areas.map((a) => a.id), ['appearance', 'attention', 'nav', 'bank', 'overview', 'area', 'payments', 'lines', 'settings', 'search', 'money', 'feedback', 'forms', 'customization', 'items', 'documents', 'sales_orders', 'deals', 'forecast', 'recurring', 'retainers', 'payroll', 'assets', 'cash', 'purchasing', 'goods_receipts', 'requisitions', 'projects', 'time', 'billing', 'inventory', 'containers', 'payables', 'spesen', 'setup', 'backups', 'tables', 'admin', 'vat', 'accounts', 'closing', 'releases', 'review', 'access', 'konzern', 'turnover', 'insights', 'reports', 'journal', 'prices', 'open_items', 'agent', 'help']);
  const got = w.call('prefs_get', { workspaceId: w.a, key: 'appearance.theme' });
  assert.equal(got.pref.value, 'system');
  assert.deepEqual(got.pref.valueLabels.dark, { en: 'Dark', 'de-CH': 'Dunkel' });
  assert.deepEqual(w.rows('person_pref'), []);
});

test('prefs_set stores the value, answers the previous one, and a second identical set writes nothing', () => {
  const w = world();
  const set = w.call('prefs_set', { workspaceId: w.a, key: 'appearance.theme', value: 'dark' });
  assert.deepEqual(
    { key: set.key, value: set.value, previousValue: set.previousValue, isDefault: set.isDefault, changed: set.changed },
    { key: 'appearance.theme', value: 'dark', previousValue: 'system', isDefault: false, changed: true },
  );
  assert.equal(w.call('prefs_get', { workspaceId: w.a, key: 'appearance.theme' }).pref.value, 'dark');
  const before = JSON.stringify(w.rows('person_pref'));
  const again = w.call('prefs_set', { workspaceId: w.a, key: 'appearance.theme', value: 'dark' });
  assert.equal(again.changed, false);
  assert.equal(JSON.stringify(w.rows('person_pref')), before, 'a replay moved no row');
  // A set to the default while nothing is stored stores nothing; the same set over a stored value pins it.
  const fresh = world();
  const noop = fresh.call('prefs_set', { workspaceId: fresh.a, key: 'appearance.density', value: 'komfortabel' });
  assert.equal(noop.changed, false);
  assert.equal(noop.isDefault, true);
  assert.deepEqual(fresh.rows('person_pref'), []);
  const pinned = w.call('prefs_set', { workspaceId: w.a, key: 'appearance.theme', value: 'system' });
  assert.equal(pinned.changed, true);
  assert.equal(pinned.isDefault, false);
});

test('a preference writes no audit row and no history: it is the person`s own UI state', () => {
  const w = world();
  const audit = () => w.deps.store.db.prepare('SELECT COUNT(*) AS n FROM audit_log').get().n;
  const n = audit();
  w.call('prefs_set', { workspaceId: w.a, key: 'appearance.density', value: 'kompakt' });
  w.call('prefs_reset', { workspaceId: w.a, key: 'appearance.density' });
  assert.equal(audit(), n);
});

test('an unknown key is refused with the key it most likely meant; an unknown area with the known ones', () => {
  const w = world();
  for (const verb of ['prefs_get', 'prefs_set', 'prefs_reset']) {
    const r = w.call(verb, { workspaceId: w.a, key: 'appearance.them', value: 'dark' });
    assert.equal(r.ok, false, verb);
    assert.equal(r.error, 'unknown_pref', verb);
    assert.equal(r.suggestion, 'appearance.theme', verb);
    assert.deepEqual(r.known, PREF_DEFS.map((d) => d.key), verb);
  }
  assert.equal(suggestPrefKey('theme'), 'appearance.theme', 'a bare name finds its key');
  assert.equal(suggestPrefKey('completely.unrelated.thing'), null, 'nothing close, no guess');
  const area = w.call('prefs_list', { workspaceId: w.a, area: 'apperance' });
  assert.deepEqual([area.error, area.known], ['unknown_pref_area', ['appearance', 'attention', 'nav', 'bank', 'overview', 'area', 'payments', 'lines', 'settings', 'search', 'money', 'feedback', 'forms', 'customization', 'items', 'documents', 'sales_orders', 'deals', 'forecast', 'recurring', 'retainers', 'payroll', 'assets', 'cash', 'purchasing', 'goods_receipts', 'requisitions', 'projects', 'time', 'billing', 'inventory', 'containers', 'payables', 'spesen', 'setup', 'backups', 'tables', 'admin', 'vat', 'accounts', 'closing', 'releases', 'review', 'access', 'konzern', 'turnover', 'insights', 'reports', 'journal', 'prices', 'open_items', 'agent', 'help']]);
  assert.equal(w.call('prefs_reset', { workspaceId: w.a, area: 'nope' }).error, 'unknown_pref_area');
  assert.equal(w.call('prefs_get', { workspaceId: w.a, key: '' }).error, 'invalid_input');
});

test('a value that does not fit is refused invalid_pref_value naming the schema, and nothing is written', () => {
  const w = world();
  const r = w.call('prefs_set', { workspaceId: w.a, key: 'appearance.theme', value: 'blue' });
  assert.equal(r.error, 'invalid_pref_value');
  assert.deepEqual(r.schema, { type: 'enum', values: ['light', 'dark', 'system'] });
  assert.equal(w.call('prefs_set', { workspaceId: w.a, key: 'appearance.theme' }).error, 'invalid_input');
  const ctx = ctxFor(w.deps, w.a, 'studio');
  assert.equal(prefsSet(ctx, { key: 'probe.rows', value: '12' }, PROBE).error, 'invalid_pref_value');
  const large = prefsSet(ctx, { key: 'probe.order', value: ['x'.repeat(80)] }, PROBE);
  assert.deepEqual([large.error, large.reason], ['invalid_pref_value', 'too_large']);
  assert.deepEqual(w.rows('person_pref'), []);
  assert.deepEqual(w.rows('person_workspace_pref'), []);
});

test('actor isolation: a person reads and writes only their own preferences, never another actor`s', () => {
  const w = world();
  w.call('prefs_set', { workspaceId: w.a, key: 'appearance.theme', value: 'dark' }, 'studio');
  // The agent seat reads its own rows by default: it sees the default, not the person's value.
  assert.equal(w.call('prefs_get', { workspaceId: w.a, key: 'appearance.theme' }, 'agent').pref.value, 'system');
  // D213 (R5): an agent's write to its own rows is refused (nobody sees them), naming the persons it may name.
  const own = w.call('prefs_set', { workspaceId: w.a, key: 'appearance.theme', value: 'light' }, 'agent');
  assert.equal(own.ok, false);
  assert.equal(own.error, 'pref_not_yours');
  assert.equal(own.reason, 'name_the_person');
  assert.ok(own.persons.includes('studio'), JSON.stringify(own.persons));
  assert.equal(w.call('prefs_reset', { workspaceId: w.a, area: 'appearance' }, 'agent').error, 'pref_not_yours');
  assert.equal(w.call('prefs_get', { workspaceId: w.a, key: 'appearance.theme' }, 'studio').pref.value, 'dark');
  assert.deepEqual(w.rows('person_pref').map((r) => [r.actor, r.key, r.value_json]), [['studio', 'appearance.theme', '"dark"']]);
  // No verb takes an actor: an input naming one is ignored, the session actor decides.
  w.call('prefs_set', { workspaceId: w.a, key: 'appearance.density', value: 'kompakt', actor: 'studio' }, 'agent');
  assert.equal(w.call('prefs_get', { workspaceId: w.a, key: 'appearance.density' }, 'studio').pref.value, 'komfortabel');
  // A person never sets another person's preference.
  const other = w.call('prefs_set', { workspaceId: w.a, key: 'appearance.theme', value: 'light', forPerson: 'agent' }, 'studio');
  assert.deepEqual([other.error, other.reason], ['pref_not_yours', 'another_person']);
});

test('D213 (R5): an agent arranges the person it names, while agent.may_set_person_prefs is on, never a personOnly preference', () => {
  const w = world();
  // Reads: the agent sees the person's value when it names them.
  w.call('prefs_set', { workspaceId: w.a, key: 'appearance.theme', value: 'dark' }, 'studio');
  assert.equal(w.call('prefs_get', { workspaceId: w.a, key: 'appearance.theme', forPerson: 'studio' }, 'agent').pref.value, 'dark');
  assert.equal(
    w.call('prefs_list', { workspaceId: w.a, area: 'appearance', forPerson: 'studio' }, 'agent').prefs.find((p) => p.key === 'appearance.theme').value,
    'dark',
  );
  // Writes: on by default, so the person's own value moves, and the answer says so truthfully.
  const set = w.call('prefs_set', { workspaceId: w.a, key: 'appearance.theme', value: 'light', forPerson: 'studio' }, 'agent');
  assert.deepEqual([set.ok, set.changed, set.previousValue, set.value], [true, true, 'dark', 'light']);
  assert.equal(w.call('prefs_get', { workspaceId: w.a, key: 'appearance.theme' }, 'studio').pref.value, 'light');
  assert.deepEqual(w.rows('person_pref').filter((r) => r.actor === 'agent'), [], 'nothing on the agent row');
  // Opt-in (AGENT_MAY_SET_PREFS): the payment confirmation and what shows as waiting stay the person's.
  const confirm = w.call('prefs_set', { workspaceId: w.a, key: 'payments.confirm_post', value: false, forPerson: 'studio' }, 'agent');
  assert.deepEqual([confirm.error, confirm.reason], ['pref_not_yours', 'person_only']);
  for (const [key, value] of [['overview.waiting_list', 'hidden'], ['bank.focus_list_hidden', true], ['attention.filters', {}]]) {
    const hidden = w.call('prefs_set', { workspaceId: w.a, key, value, forPerson: 'studio' }, 'agent');
    assert.deepEqual([hidden.error, hidden.reason], ['pref_not_yours', 'person_only'], `${key}: ${JSON.stringify(hidden)}`);
  }
  assert.deepEqual([w.call('prefs_reset', { workspaceId: w.a, area: 'payments', forPerson: 'studio' }, 'agent').reason], ['person_only']);
  // Someone who is not a person of this workspace is refused, with who is.
  const stranger = w.call('prefs_set', { workspaceId: w.a, key: 'appearance.theme', value: 'dark', forPerson: 'nobody' }, 'agent');
  assert.deepEqual([stranger.error, stranger.reason], ['pref_not_yours', 'not_a_person']);
  // A person-scope preference follows the person into every workspace: one that says off closes it here too.
  assert.equal(w.call('settings_set', { workspaceId: w.b, key: 'agent.may_set_person_prefs', value: 'off', reason: 'Nicht in diesem Mandat', idempotencyKey: 'r5-off-b' }, 'studio').ok, true);
  const elsewhere = w.call('prefs_set', { workspaceId: w.a, key: 'appearance.theme', value: 'dark', forPerson: 'studio' }, 'agent');
  assert.deepEqual([elsewhere.reason, elsewhere.workspaces], ['not_granted', [w.b]]);
  assert.equal(w.call('settings_set', { workspaceId: w.b, key: 'agent.may_set_person_prefs', value: 'on', reason: 'Doch', idempotencyKey: 'r5-on-b' }, 'studio').ok, true);
  // A plugin call never names another person, not even to read.
  const viaPlugin = withinPluginCall('studio', () => prefsGet(ctxFor(w.deps, w.a, 'studio'), { key: 'appearance.theme', forPerson: 'agent' }));
  assert.deepEqual([viaPlugin.error, viaPlugin.reason], ['pref_not_yours', 'another_person']);
  // The owner switches it off: a write is refused with the setting that would allow it; a read still answers.
  assert.equal(w.call('settings_set', { workspaceId: w.a, key: 'agent.may_set_person_prefs', value: 'off', reason: 'Ich ordne selbst', idempotencyKey: 'r5-off' }, 'studio').ok, true);
  const off = w.call('prefs_set', { workspaceId: w.a, key: 'appearance.theme', value: 'dark', forPerson: 'studio' }, 'agent');
  assert.deepEqual([off.error, off.reason, off.setting], ['pref_not_yours', 'not_granted', 'agent.may_set_person_prefs']);
  assert.equal(w.call('prefs_get', { workspaceId: w.a, key: 'appearance.theme', forPerson: 'studio' }, 'agent').pref.value, 'light');
  assert.equal(w.call('prefs_get', { workspaceId: w.a, key: 'appearance.theme' }, 'studio').pref.value, 'light');
});

test('scope: a person preference follows the actor across workspaces, a workspace one stays in its workspace', () => {
  const w = world();
  w.call('prefs_set', { workspaceId: w.a, key: 'appearance.theme', value: 'dark' });
  assert.equal(w.call('prefs_get', { workspaceId: w.b, key: 'appearance.theme' }).pref.value, 'dark', 'one theme, every mandate');
  const inA = ctxFor(w.deps, w.a, 'studio');
  const inB = ctxFor(w.deps, w.b, 'studio');
  assert.equal(prefsSet(inA, { key: 'probe.rows', value: 25 }, PROBE).ok, true);
  assert.equal(prefsGet(inA, { key: 'probe.rows' }, PROBE).pref.value, 25);
  assert.equal(prefsGet(inB, { key: 'probe.rows' }, PROBE).pref.value, 10, 'workspace B reads its own default (§H-TENANT)');
  assert.deepEqual(prefsReset(inB, { key: 'probe.rows' }, PROBE).reset, [], 'a reset in B removes nothing of A');
  assert.equal(prefsGet(inA, { key: 'probe.rows' }, PROBE).pref.value, 25);
  assert.deepEqual(
    w.rows('person_workspace_pref').map((r) => [r.workspace_id, r.actor, r.key]),
    [[w.a, 'studio', 'probe.rows']],
  );
  // The other actor in the same workspace reads the default too.
  assert.equal(prefsGet(ctxFor(w.deps, w.a, 'agent'), { key: 'probe.rows' }, PROBE).pref.value, 10);
});

test('every schema shape round-trips through the verbs, and a json value compares by meaning, not key order', () => {
  const w = world();
  const ctx = ctxFor(w.deps, w.a, 'studio');
  const values = { 'probe.colour': 'green', 'probe.rows': 30, 'probe.ratio': 0.75, 'probe.flag': true, 'probe.name': 'Kasse', 'probe.order': ['b', 'a'] };
  for (const [key, value] of Object.entries(values)) {
    assert.equal(prefsSet(ctx, { key, value }, PROBE).changed, true, key);
    assert.deepEqual(prefsGet(ctx, { key }, PROBE).pref.value, value, key);
  }
  const list = prefsList(ctx, {}, PROBE);
  assert.ok(list.prefs.every((p) => p.isDefault === false));
  const obj = prefRegistry([{ ...TEST_DEFS[5], key: 'probe.widths', schema: { type: 'json', root: 'object', maxBytes: 128 }, default: {} }]);
  assert.equal(prefsSet(ctx, { key: 'probe.widths', value: { a: 1, b: 2 } }, obj).changed, true);
  assert.equal(prefsSet(ctx, { key: 'probe.widths', value: { b: 2, a: 1 } }, obj).changed, false);
});

test('a reset clears exactly the stored values, of one key or of one area, and a reset of nothing writes nothing', () => {
  const w = world();
  const ctx = ctxFor(w.deps, w.a, 'studio');
  prefsSet(ctx, { key: 'probe.colour', value: 'green' }, PROBE);
  prefsSet(ctx, { key: 'probe.rows', value: 20 }, PROBE);
  prefsSet(ctx, { key: 'probe.flag', value: true }, PROBE);
  const one = prefsReset(ctx, { key: 'probe.colour' }, PROBE);
  assert.deepEqual([one.reset, one.changed], [['probe.colour'], true]);
  assert.equal(prefsGet(ctx, { key: 'probe.colour' }, PROBE).pref.isDefault, true);
  assert.equal(prefsGet(ctx, { key: 'probe.flag' }, PROBE).pref.value, true, 'the other keys are untouched');
  const area = prefsReset(ctx, { area: 'probe' }, PROBE);
  assert.deepEqual(area.reset.sort(), ['probe.flag', 'probe.rows']);
  assert.ok(prefsList(ctx, {}, PROBE).prefs.every((p) => p.isDefault));
  const nothing = prefsReset(ctx, { area: 'probe' }, PROBE);
  assert.deepEqual([nothing.reset, nothing.changed], [[], false]);
  assert.equal(prefsReset(ctx, {}, PROBE).error, 'invalid_input', 'neither key nor area');
  assert.equal(prefsReset(ctx, { key: 'probe.flag', area: 'probe' }, PROBE).error, 'invalid_input', 'both');
});

test('a stored value that no longer fits reads as the default and is listed stale; a reset clears it', () => {
  const w = world();
  w.deps.store.db
    .prepare('INSERT INTO person_pref (actor, key, value_json, updated_at) VALUES (?, ?, ?, ?)')
    .run('studio', 'appearance.theme', '"sepia"', '2026-07-16T00:00:00.000Z');
  const got = w.call('prefs_get', { workspaceId: w.a, key: 'appearance.theme' }).pref;
  assert.deepEqual([got.value, got.isDefault, got.stale], ['system', true, true]);
  assert.deepEqual(w.call('prefs_reset', { workspaceId: w.a, key: 'appearance.theme' }).reset, ['appearance.theme']);
  assert.equal(w.call('prefs_get', { workspaceId: w.a, key: 'appearance.theme' }).pref.stale, false);
});

test('only a member reaches the verbs: a non-member and the served stranger are refused, a viewer is not', () => {
  const w = world();
  const invited = w.call('invite_member', { workspaceId: w.a, email: 'leser@example.invalid', role: 'viewer', idempotencyKey: 'inv-1' });
  assert.equal(invited.ok, true, JSON.stringify(invited));
  for (const actor of ['member:not-here', 'served:stranger']) {
    for (const [verb, input] of [
      ['prefs_list', {}],
      ['prefs_get', { key: 'appearance.theme' }],
      ['prefs_set', { key: 'appearance.theme', value: 'dark' }],
      ['prefs_reset', { area: 'appearance' }],
    ]) {
      const r = w.call(verb, { workspaceId: w.a, ...input }, actor);
      assert.deepEqual([r.error, r.reason], ['permission_denied', 'not_a_member'], `${actor} ${verb}`);
    }
  }
  // The seated local operator is a member (owner) and keeps working once the workspace is provisioned.
  assert.equal(w.call('prefs_set', { workspaceId: w.a, key: 'appearance.theme', value: 'dark' }, 'studio').ok, true);
  // A served subject never gets the unprovisioned grant (workspace B has no member yet).
  const served = prefsGet(ctxFor(w.deps, w.b, 'member:someone', { identitySource: 'served_subject' }), { key: 'appearance.theme' });
  assert.equal(served.error, 'permission_denied');
});

test('a plugin call may read its installer`s preferences but never change them', () => {
  const w = world();
  const ctx = ctxFor(w.deps, w.a, 'studio');
  withinPluginCall('studio', () => {
    assert.equal(prefsGet(ctx, { key: 'appearance.theme' }).ok, true);
    const set = prefsSet(ctx, { key: 'appearance.theme', value: 'dark' });
    assert.deepEqual([set.error, set.reason], ['capability_forbidden', 'needs_a_person']);
    assert.equal(prefsReset(ctx, { area: 'appearance' }).error, 'capability_forbidden');
  });
  assert.deepEqual(w.rows('person_pref'), []);
});

test('the REST twin and the MCP tool answer exactly what the registry answers', () => {
  const w = world();
  const input = { workspaceId: w.a, key: 'appearance.density', value: 'kompakt' };
  const rest = handleRest('prefs_set', input, { ...w.deps, actor: 'studio' });
  assert.equal(rest.status, 200);
  assert.equal(rest.body.changed, true);
  const viaMcp = JSON.parse(callTool({ ...w.deps, actor: 'studio' }, 'prefs_get', { workspaceId: w.a, key: 'appearance.density' }).content[0].text);
  assert.equal(viaMcp.pref.value, 'kompakt');
  const refused = handleRest('prefs_set', { workspaceId: w.a, key: 'nope.key', value: 1 }, { ...w.deps, actor: 'studio' });
  assert.equal(refused.body.error, 'unknown_pref');
});

test('wiring: ungated at A24 and asserted in the engine, ui-state writes with a way back, never fired by a rule', () => {
  for (const verb of ['prefs_list', 'prefs_get', 'prefs_set', 'prefs_reset']) {
    const rule = CAPABILITY_FOR_ACTION[verb];
    assert.ok(isUngated(rule), verb);
    assert.equal(rule.shape, 'asserted_in_engine', verb);
    assert.deepEqual([...requiredCapabilitiesFor(verb, {})], [], verb);
  }
  for (const verb of ['prefs_set', 'prefs_reset']) {
    const action = getAction(verb);
    assert.deepEqual([action.kind, action.reversibility, action.consequenceTag], ['write', 'reversible', 'ui-state']);
    assert.ok(!('idempotencyKey' in action.inputSchema.properties), `${verb} is a key-exempt absolute setter`);
    assert.ok(NOT_AUTOMATABLE.has(verb));
    assert.deepEqual(NOT_AUTOMATABLE_LEGS[verb], ['d']);
  }
  assert.deepEqual(WAY_BACK.prefs_set, ['self', 'prefs_reset']);
  assert.deepEqual(WAY_BACK.prefs_reset, ['prefs_set']);
});
