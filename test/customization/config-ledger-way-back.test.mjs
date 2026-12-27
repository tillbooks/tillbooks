// G24 K1, the way back under attack: the K1 code critic's findings (K1C-1 to K1C-10) and its regression probes,
// carried into the slice's own suite so the slice's money-path guarantees bite without the critic's file (K1C-8).
//
// Each test names the guarantee it holds; where it came from a critic probe or a mutant, the mutant id is named
// (M04, M10 to M14b, M16, M23, M30, M33), so a reader sees which change in the engine would make it fail.
//
// SYNTHETIC BY CONSTRUCTION: every workspace, account number, name and value here is invented.

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { callTool } from '../../dist/api/mcp.js';
import { fixture } from '../api/conformance-contract.mjs';
import { mintWorkspace } from '../api/support.mjs';

const WINDOW = 'checklists.attention_window_days';
// A money-path account key (dial family post), invented values only.
const ACCOUNT = 'payroll.qst_commission_account';

function world() {
  const fx = fixture();
  const as = (actor) => (name, input = {}) => getAction(name).run({ ...fx.deps, actor }, { workspaceId: fx.workspaceId, ...input });
  const person = as('studio');
  const agent = as('agent');
  const db = fx.deps.store.db;
  const rows = (where = '1 = 1', ...params) =>
    db.prepare(`SELECT * FROM config_change WHERE workspace_id = ? AND ${where} ORDER BY rowid`).all(fx.workspaceId, ...params);
  const count = () => rows().length;
  const stored = (key) => db.prepare('SELECT value_json AS v FROM workspace_setting WHERE workspace_id = ? AND key = ?').get(fx.workspaceId, key)?.v ?? null;
  const lastSet = () => rows().at(-1)?.change_set;
  const rest = (actor, name, input = {}) => handleRest(name, { workspaceId: fx.workspaceId, ...input }, { ...fx.deps, actor }).body;
  const mcp = (actor, name, input = {}) => JSON.parse(callTool({ ...fx.deps, actor }, name, { workspaceId: fx.workspaceId, ...input }).content[0].text);
  const drafts = (tool) => db.prepare('SELECT COUNT(*) AS n FROM agent_action WHERE workspace_id = ? AND action_tool = ?').get(fx.workspaceId, tool).n;
  return { fx, db, person, agent, rows, count, stored, lastSet, rest, mcp, drafts };
}

const okOf = (res) => {
  assert.equal(res.ok, true, JSON.stringify(res));
  return res;
};

/** A PERSON (not a governed seat) seated on a custom role holding exactly `capabilities`, through invite and accept. */
function personSeated(w, capabilities, tag) {
  const role = okOf(w.person('define_role', { name: `Rolle ${tag}`, capabilities, idempotencyKey: `prole-${tag}` }));
  const invited = okOf(w.person('invite_member', { email: `${tag}@probe.example`, role: role.roleId, idempotencyKey: `pinv-${tag}` }));
  const actor = `person_${tag}`;
  okOf(getAction('accept_invite').run({ ...w.fx.deps, actor }, { token: invited.token }));
  return (verb, input = {}) => getAction(verb).run({ ...w.fx.deps, actor }, { workspaceId: w.fx.workspaceId, ...input });
}

/** The K3b-4 numbers: a person sets 3200, the agent's C1 moves it to 3400, a person's P1 sets 3410. */
function k3b4(w) {
  okOf(w.person('settings_set', { key: ACCOUNT, value: '3200', idempotencyKey: 'base' }));
  okOf(w.agent('settings_set', { key: ACCOUNT, value: '3400', idempotencyKey: 'c1' }));
  const c1 = w.lastSet();
  okOf(w.person('settings_set', { key: ACCOUNT, value: '3410', idempotencyKey: 'p1' }));
  return { c1, c1Row: w.rows('change_set = ?', c1)[0] };
}

// --- K1C-1: an agent's overwrite is never drafted, and never replayed from a Vorschlag ----------------------------

test('K1C-1: over MCP at dial ask, the agent asking to overwrite P1 is refused human_only, nothing drafted, 3410 stays', () => {
  const w = world();
  const { c1, c1Row } = k3b4(w);
  okOf(w.rest('studio', 'set_agent_dial', { capability: 'customize', level: 'ask', idempotencyKey: 'dial-ask' }));
  const n = w.count();
  const res = w.mcp('agent', 'config_revert', { changeSet: c1, overwrite: [c1Row.id], idempotencyKey: 'rv-agent-over' });
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.equal(res.error, 'human_only');
  assert.equal(w.drafts('config_revert'), 0, 'no Vorschlag carries an agent\'s overwrite');
  assert.equal(w.stored(ACCOUNT), '"3410"');
  assert.equal(w.count(), n);
  // The same through call_tool.
  const via = w.mcp('agent', 'call_tool', { name: 'config_revert', args: { workspaceId: w.fx.workspaceId, changeSet: c1, overwrite: [c1Row.id], idempotencyKey: 'rv-ct' } });
  assert.equal(via.error, 'human_only', JSON.stringify(via));
  assert.equal(w.drafts('config_revert'), 0);
});

test('K1C-1: a stored config_revert Vorschlag carrying overwrite is refused at its approval (fail closed twice)', () => {
  const w = world();
  // The agent's revert of C1 without overwrite is drafted (the default dial over MCP) BEFORE the person's P1 (after
  // it, the screen refuses a revert that could only answer changed_since, K1C-7); then the stored payload is made
  // to carry an overwrite, as a Vorschlag stored before the screen existed would.
  okOf(w.person('settings_set', { key: ACCOUNT, value: '3200', idempotencyKey: 'base' }));
  okOf(w.agent('settings_set', { key: ACCOUNT, value: '3400', idempotencyKey: 'c1' }));
  const c1 = w.lastSet();
  const c1Row = w.rows('change_set = ?', c1)[0];
  const drafted = w.mcp('agent', 'config_revert', { changeSet: c1, idempotencyKey: 'rv-draft' });
  assert.equal(drafted.drafted, true, JSON.stringify(drafted));
  okOf(w.person('settings_set', { key: ACCOUNT, value: '3410', idempotencyKey: 'p1' }));
  const row = w.db.prepare('SELECT payload_json FROM agent_action WHERE id = ?').get(drafted.actionId);
  const payload = JSON.parse(row.payload_json);
  const target = payload.input ?? payload.args ?? payload;
  target.overwrite = [c1Row.id];
  w.db.prepare('UPDATE agent_action SET payload_json = ? WHERE id = ?').run(JSON.stringify(payload), drafted.actionId);
  const n = w.count();
  const approved = w.rest('studio', 'approve_drafted_action', { actionId: drafted.actionId });
  assert.notEqual(approved.ok, true, JSON.stringify(approved));
  assert.equal(w.stored(ACCOUNT), '"3410"', 'the person\'s one click on the agent\'s Vorschlag must not overwrite P1');
  assert.equal(w.count(), n);
});

test('K1C-1: a person in their own act may still overwrite, and the new row names what it overwrote', () => {
  const w = world();
  const { c1, c1Row } = k3b4(w);
  const p1 = w.rows().at(-1);
  const res = okOf(w.mcp('studio', 'config_revert', { changeSet: c1, overwrite: [c1Row.id], idempotencyKey: 'rv-person' }));
  assert.equal(w.stored(ACCOUNT), '"3200"');
  assert.equal(w.rows('change_set = ?', res.changeSet)[0].overwrote, p1.id);
});

// --- K1C-7: a Vorschlag that could only fail is never queued ---------------------------------------------------

test('K1C-7: an agent revert of an unknown or foreign change set answers unknown_change_set and drafts nothing', () => {
  const w = world();
  assert.equal(w.mcp('agent', 'config_revert', { changeSet: 'cs_does_not_exist', idempotencyKey: 'rv-nope' }).error, 'unknown_change_set');
  const other = mintWorkspace({ ...w.fx.deps, actor: 'studio' }, 'Andere Probe AG', 'ws-other');
  okOf(getAction('settings_set').run({ ...w.fx.deps, actor: 'studio' }, { workspaceId: other.workspaceId, key: WINDOW, value: 3, idempotencyKey: 's1' }));
  const theirs = w.db.prepare('SELECT change_set FROM config_change WHERE workspace_id = ?').get(other.workspaceId).change_set;
  assert.equal(w.mcp('agent', 'config_revert', { changeSet: theirs, idempotencyKey: 'rv-foreign' }).error, 'unknown_change_set');
  assert.equal(w.drafts('config_revert'), 0);
});

test('K1C-7: an agent revert no row of which could ever be restored answers now and drafts nothing; one a person may finish is drafted', () => {
  const w = world();
  // A set of a layer K2 brings (a shared view): layer_not_in_package, whatever happens next.
  okOf(w.person('create_saved_view', { entityKind: 'contact', name: 'Probe Sicht', filters: {}, columns: ['name'], shared: true, idempotencyKey: 'v1' }));
  const view = w.lastSet();
  const v = w.mcp('agent', 'config_revert', { changeSet: view, idempotencyKey: 'rv-view' });
  assert.equal(v.error, 'revert_partial', JSON.stringify(v));
  assert.deepEqual(v.notRestored.map((x) => x.cause), ['layer_not_in_package']);
  // A set whose only row a person changed since (the K3b-4 numbers): the ledger lineage never un-happens, and an
  // agent's revert never overwrites, so its Vorschlag could only answer changed_since.
  const { c1, c1Row } = k3b4(w);
  const p1 = w.rows().at(-1);
  const c = w.mcp('agent', 'config_revert', { changeSet: c1, idempotencyKey: 'rv-c1' });
  assert.equal(c.error, 'revert_partial', JSON.stringify(c));
  assert.deepEqual(c.notRestored.map((x) => [x.rowId, x.cause, x.changeId]), [[c1Row.id, 'changed_since', p1.id]]);
  assert.equal(w.drafts('config_revert'), 0, 'no Vorschlag that could only fail is queued');
  assert.equal(w.stored(ACCOUNT), '"3410"');
  // A money-path row nothing touched since is the person's to finish: it is drafted, and the approval restores it.
  okOf(w.person('settings_set', { key: 'invoices.default_revenue_account', value: '3400', idempotencyKey: 'rev' }));
  const rev = w.lastSet();
  const d = w.mcp('agent', 'config_revert', { changeSet: rev, idempotencyKey: 'rv-rev' });
  assert.equal(d.drafted, true, JSON.stringify(d));
  okOf(w.rest('studio', 'approve_drafted_action', { actionId: d.actionId }));
  assert.equal(w.stored('invoices.default_revenue_account'), null);
});

// --- K1C-5: one verb call is one change set, a composite included ----------------------------------------------

test('K1C-5: goods_receipt_set_config writes its two keys in ONE change set, and one revert takes both back', () => {
  const w = world();
  okOf(w.person('goods_receipt_set_config', { allowOverReceipt: true, overReceiptPct: 7, idempotencyKey: 'gr1' }));
  const r = w.rows();
  assert.deepEqual(r.map((x) => x.object).sort(), ['settings.goods_receipts.over_receipt', 'settings.goods_receipts.over_receipt_pct']);
  assert.equal(new Set(r.map((x) => x.change_set)).size, 1);
  assert.deepEqual(r.map((x) => x.source), ['direct', 'direct']);
  const back = okOf(w.person('config_revert', { changeSet: r[0].change_set, idempotencyKey: 'rv' }));
  assert.equal(back.restored.length, 2);
  assert.equal(w.stored('goods_receipts.over_receipt'), null);
  assert.equal(w.stored('goods_receipts.over_receipt_pct'), null);
});

// --- K1C-3 / K1C-4 (ruling R27): the reads answer no more than the area's own read verb -------------------------

test('K1C-3: config_history answers a row only to a reader of its area; the others are counted in hidden, pages included', () => {
  const w = world();
  okOf(w.person('create_saved_view', { entityKind: 'employee', tableId: 'employees', name: 'Kündigungen', filters: { name: 'Probe Mustermann' }, columns: ['name'], shared: true, idempotencyKey: 'v1' }));
  okOf(w.person('create_automation_rule', { name: 'Probe Regel', trigger: { event: 'invoice.issued' }, action: { tool: 'create_item', inputTemplate: { name: 'X', defaultUnitPriceMinor: 0 } }, idempotencyKey: 'r1' }));
  okOf(w.person('define_field', { entityKind: 'employee', key: 'austritt', labelI18n: { 'de-CH': 'Austritt', en: 'Leaving' }, type: 'text', idempotencyKey: 'f1' }));
  okOf(w.person('settings_set', { key: WINDOW, value: 9, idempotencyKey: 's1' }));
  okOf(w.person('settings_set', { key: WINDOW, value: 10, idempotencyKey: 's2' }));
  const settingsOnly = personSeated(w, ['manage_settings', 'read_master_data'], 'cfgonly');
  const all = okOf(settingsOnly('config_history', {}));
  assert.deepEqual(all.changes.map((c) => c.area), ['settings', 'settings']);
  assert.equal(all.hidden, 3);
  assert.doesNotMatch(JSON.stringify(all), /Probe Mustermann|Probe Regel|Austritt/);
  // Paging walks past the hidden rows: one readable row per page, the hidden span counted where it was crossed.
  const pages = [];
  let before;
  do {
    const page = okOf(settingsOnly('config_history', { limit: 1, ...(before !== undefined ? { before } : {}) }));
    pages.push(page);
    before = page.nextBefore ?? undefined;
  } while (before !== undefined && pages.length < 10);
  assert.deepEqual(pages.map((p) => p.changes.length), [1, 1, 0]);
  assert.equal(pages.reduce((n, p) => n + p.hidden, 0), 3);
  // The owner reads every row.
  const owner = okOf(w.person('config_history', {}));
  assert.equal(owner.changes.length, 5);
  assert.equal(owner.hidden, 0);
  // A seat holding the areas' read rights reads those rows too.
  const wide = personSeated(w, ['manage_settings', 'read_master_data', 'hr.read', 'read_automations'], 'wide');
  const seen = okOf(wide('config_history', {}));
  assert.equal(seen.changes.length, 5, JSON.stringify(seen.changes.map((c) => c.area)));
});

test('S2: a filter on a company fact needs the right to read master data, like the profile itself', () => {
  const w = world();
  okOf(w.person('update_company_profile', { name: 'Probe Beta GmbH' }));
  const without = personSeated(w, ['manage_settings'], 'nomaster');
  assert.equal(without('config_history', { object: 'company.name' }).error, 'permission_denied');
  const reader = personSeated(w, ['manage_settings', 'read_master_data'], 'master');
  assert.equal(okOf(reader('config_history', { object: 'company.name' })).changes.length, 1);
});

test('K1C-4: config_resolve answers a field only to a reader of its record kind, before telling whether it exists', () => {
  const w = world();
  okOf(w.person('define_field', { entityKind: 'employee', key: 'austritt', labelI18n: { 'de-CH': 'Austritt', en: 'Leaving' }, type: 'select', options: ['Probe Q1', 'Probe Q2'], idempotencyKey: 'f1' }));
  const reader = personSeated(w, ['read_master_data'], 'reader');
  assert.equal(reader('config_resolve', { object: 'fields.employee.austritt' }).error, 'permission_denied');
  assert.equal(reader('config_resolve', { object: 'fields.employee.no_such_field' }).error, 'permission_denied');
  assert.equal(okOf(reader('config_resolve', { object: WINDOW })).source, 'default');
  const hr = personSeated(w, ['read_master_data', 'hr.read'], 'hr');
  assert.deepEqual(okOf(hr('config_resolve', { object: 'fields.employee.austritt' })).value.options, ['Probe Q1', 'Probe Q2']);
});

// --- K1C-8: the money-path guarantees of the way back, each held by a slice test (mutant named) -------------------

test('M13, M10: each reverted row needs its own right: a manage_settings-only person restores neither a post-owned money key nor a field', () => {
  const w = world();
  okOf(w.person('settings_set', { key: ACCOUNT, value: '3200', idempotencyKey: 'base' }));
  okOf(w.person('settings_set', { key: ACCOUNT, value: '3400', idempotencyKey: 'c1' }));
  const c1 = w.lastSet();
  const settingsOnly = personSeated(w, ['manage_settings', 'read_master_data'], 'nopost');
  const n = w.count();
  const res = settingsOnly('config_revert', { changeSet: c1, idempotencyKey: 'rv' });
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.equal(res.error, 'revert_partial');
  assert.deepEqual(res.notRestored.map((x) => [x.cause, x.code]), [['refused', 'permission_denied']]);
  assert.equal(w.stored(ACCOUNT), '"3400"');
  assert.equal(w.count(), n);
  // A field row needs manage_custom_fields.
  okOf(w.person('define_field', { entityKind: 'contact', key: 'probe', labelI18n: { 'de-CH': 'Probe', en: 'Probe' }, type: 'text', idempotencyKey: 'd1' }));
  const f = w.lastSet();
  const m = w.count();
  const fr = settingsOnly('config_revert', { changeSet: f, idempotencyKey: 'rv-f' });
  assert.equal(fr.error, 'revert_partial', JSON.stringify(fr));
  assert.deepEqual(fr.notRestored.map((x) => [x.cause, x.code]), [['refused', 'permission_denied']]);
  assert.equal(w.db.prepare("SELECT archived FROM custom_field_def WHERE key = 'probe'").get().archived, 0);
  assert.equal(w.count(), m);
});

test('M04: a value changed outside the ledger (an older build, a system pin) still answers changed_since, for a person too', () => {
  const w = world();
  okOf(w.person('settings_set', { key: WINDOW, value: 9, idempotencyKey: 's1' }));
  const c1 = w.lastSet();
  w.db.prepare("UPDATE workspace_setting SET value_json = '12', updated_by = 'system' WHERE workspace_id = ? AND key = ?").run(w.fx.workspaceId, WINDOW);
  const n = w.count();
  const res = w.person('config_revert', { changeSet: c1, idempotencyKey: 'rv' });
  assert.equal(res.error, 'revert_partial', JSON.stringify(res));
  assert.deepEqual(res.notRestored.map((x) => [x.cause, x.changeId, x.changedBy]), [['changed_since', null, 'system']]);
  assert.equal(w.stored(WINDOW), '12');
  assert.equal(w.count(), n);
});

test('M14, M14b: a restore the key\'s own rule refuses (an archived revenue account) is named refused and writes nothing, on the set and the reset path', () => {
  const w = world();
  const KEY = 'invoices.default_revenue_account';
  // Invented: the default revenue account moves 3200 (the default, no row) to 3400 to 3200; then 3400 and 3200 are archived.
  okOf(w.person('settings_set', { key: KEY, value: '3400', idempotencyKey: 'b0' }));
  const c0 = w.lastSet();
  okOf(w.person('settings_set', { key: KEY, value: '3200', idempotencyKey: 'b1' }));
  const c1 = w.lastSet();
  okOf(w.person('archive_account', { accountId: w.fx.accId('3400') }));
  const n = w.count();
  // The set path: taking c1 back would set 3400, which is archived.
  const res = w.person('config_revert', { changeSet: c1, idempotencyKey: 'rv' });
  assert.equal(res.error, 'revert_partial', JSON.stringify(res));
  assert.deepEqual(res.notRestored.map((x) => [x.cause, x.code]), [['refused', 'invalid_account']]);
  assert.equal(w.stored(KEY), '"3200"');
  assert.equal(w.count(), n);
  // The reset path: taking c0 back would leave the default 3200 in force, archived now too (a person overwrites).
  okOf(w.person('unarchive_account', { accountId: w.fx.accId('3400') }));
  okOf(w.person('settings_set', { key: KEY, value: '3400', idempotencyKey: 'b2' }));
  okOf(w.person('archive_account', { accountId: w.fx.accId('3200') }));
  const m = w.count();
  const res0 = w.person('config_revert', { changeSet: c0, overwrite: [w.rows('change_set = ?', c0)[0].id], idempotencyKey: 'rv0' });
  assert.equal(res0.error, 'revert_partial', JSON.stringify(res0));
  assert.deepEqual(res0.notRestored.map((x) => [x.cause, x.code]), [['refused', 'invalid_account']]);
  assert.equal(w.stored(KEY), '"3400"');
  assert.equal(w.count(), m);
});

test('M16 (§H-TENANT): another book\'s later change to the same object never counts as moved since here', () => {
  const w = world();
  okOf(w.person('settings_set', { key: WINDOW, value: 9, idempotencyKey: 's1' }));
  const c1 = w.lastSet();
  const other = mintWorkspace({ ...w.fx.deps, actor: 'studio' }, 'Dritte Probe AG', 'ws-third');
  okOf(getAction('settings_set').run({ ...w.fx.deps, actor: 'studio' }, { workspaceId: other.workspaceId, key: WINDOW, value: 4, idempotencyKey: 's1' }));
  const res = okOf(w.agent('config_revert', { changeSet: c1, idempotencyKey: 'rv' }));
  assert.equal(res.outcome, 'reverted', JSON.stringify(res));
  assert.equal(w.stored(WINDOW), null);
  // And the other book's value stays its own.
  const otherValue = w.db.prepare('SELECT value_json AS v FROM workspace_setting WHERE workspace_id = ? AND key = ?').get(other.workspaceId, WINDOW).v;
  assert.equal(otherValue, '4');
});

test('M23: a package value moved outside the ledger resolves as own, never as the package that no longer describes it', () => {
  const w = world();
  const pkg = { format: 'till.config', formatVersion: 1, meta: { id: 'probe_pkg', label: { en: 'P', 'de-CH': 'P' } }, layers: { settings: { [WINDOW]: 12 } } };
  const preview = okOf(w.person('config_diff', { package: pkg }));
  okOf(w.person('config_apply', { package: pkg, expectPreviewSha256: preview.previewSha256, idempotencyKey: 'a1' }));
  assert.equal(okOf(w.person('config_resolve', { object: WINDOW })).source, 'package');
  w.db.prepare("UPDATE workspace_setting SET value_json = '5', updated_by = 'system' WHERE workspace_id = ? AND key = ?").run(w.fx.workspaceId, WINDOW);
  const r = okOf(w.person('config_resolve', { object: WINDOW }));
  assert.deepEqual([r.value, r.source, r.packageName, r.setBy, r.changeSet], [5, 'own', null, 'system', null]);
});

test('M33: a field revert writes its ledger row: the created field comes back archived in ONE new revert set the answer names', () => {
  const w = world();
  okOf(w.person('define_field', { entityKind: 'contact', key: 'probe', labelI18n: { 'de-CH': 'Probe', en: 'Probe' }, type: 'text', idempotencyKey: 'd1' }));
  const c1 = w.lastSet();
  const res = okOf(w.person('config_revert', { changeSet: c1, idempotencyKey: 'rv' }));
  const inverse = w.rows('change_set = ?', res.changeSet ?? '');
  assert.deepEqual(inverse.map((x) => [x.area, x.object, x.op, x.source, x.source_ref]), [['fields', 'fields.contact.probe', 'archive', 'revert', c1]]);
  assert.equal(JSON.parse(inverse[0].after_json).archived, true);
  assert.equal(w.db.prepare("SELECT archived FROM custom_field_def WHERE key = 'probe'").get().archived, 1);
});

test('M11 (P8): the agent never makes a draft field live again by reverting its own revert of a person\'s release', () => {
  const w = world();
  const f = okOf(w.agent('define_field', { entityKind: 'contact', key: 'probe', labelI18n: { 'de-CH': 'Probe', en: 'Probe' }, type: 'text', idempotencyKey: 'd1' }));
  okOf(w.person('confirm_field', { fieldDefId: f.fieldDef.fieldDefId, idempotencyKey: 'c1' }));
  const release = w.lastSet();
  const back = okOf(w.agent('config_revert', { changeSet: release, idempotencyKey: 'rv1' }));
  const draft = () => w.db.prepare("SELECT draft FROM custom_field_def WHERE key = 'probe'").get().draft;
  assert.equal(draft(), 1, 'taking a release back makes the field a draft again (narrowing)');
  const n = w.count();
  const res = w.agent('config_revert', { changeSet: back.changeSet, idempotencyKey: 'rv2' });
  assert.equal(res.error, 'revert_partial', JSON.stringify(res));
  assert.deepEqual(res.notRestored.map((x) => x.cause), ['person_only']);
  assert.equal(draft(), 1);
  assert.equal(w.count(), n);
});

/** Fill the item kind to its limit of live custom fields (synthetic keys). */
function fillItemFields(w) {
  // One past MAX_FIELDS_PER_KIND (200): the last define is the one the full kind refuses.
  for (let i = 0; i <= 200; i += 1) {
    const r = w.person('define_field', { entityKind: 'item', key: `fill_${i}`, labelI18n: { 'de-CH': `F${i}`, en: `F${i}` }, type: 'text', idempotencyKey: `fill-${i}` });
    if (r.ok !== true) return;
  }
  assert.fail('the item kind never reached its field limit');
}

test('M12, M30: a field row the area refuses half way (definition restorable, the flag not: the kind is full) leaves nothing behind', () => {
  const w = world();
  okOf(w.person('define_field', { entityKind: 'item', key: 'probe', labelI18n: { 'de-CH': 'Alt', en: 'Old' }, type: 'text', idempotencyKey: 'd0' }));
  okOf(w.person('define_field', { entityKind: 'item', key: 'probe', labelI18n: { 'de-CH': 'Neu', en: 'New' }, type: 'text', idempotencyKey: 'd1' }));
  const relabel = w.lastSet();
  const f = w.db.prepare("SELECT id FROM custom_field_def WHERE key = 'probe'").get();
  okOf(w.person('archive_field', { fieldDefId: f.id, idempotencyKey: 'a1' }));
  fillItemFields(w);
  const n = w.count();
  const res = w.person('config_revert', { changeSet: relabel, overwrite: [w.rows('change_set = ?', relabel)[0].id], idempotencyKey: 'rv' });
  assert.equal(res.error, 'revert_partial', JSON.stringify(res).slice(0, 400));
  assert.deepEqual(res.notRestored.map((x) => [x.cause, x.code]), [['refused', 'too_many_fields']]);
  const row = w.db.prepare("SELECT label_i18n, archived FROM custom_field_def WHERE key = 'probe'").get();
  assert.equal(JSON.parse(row.label_i18n)['de-CH'], 'Neu', 'the definition was not restored half way');
  assert.equal(row.archived, 1);
  assert.equal(w.count(), n, 'no ledger row for a refused row');
});

test('M12: in a partly restorable set, a field row refused half way leaves nothing behind while the other rows land', () => {
  const w = world();
  okOf(w.person('define_field', { entityKind: 'item', key: 'probe', labelI18n: { 'de-CH': 'Alt', en: 'Old' }, type: 'text', idempotencyKey: 'd0' }));
  const pkg = {
    format: 'till.config',
    formatVersion: 1,
    layers: { settings: { [WINDOW]: 30 }, forms: {}, fields: { item: { probe: { labelI18n: { 'de-CH': 'Neu', en: 'New' }, type: 'text', required: false, sort: 0 } } }, plugins: [] },
  };
  const preview = okOf(w.person('config_diff', { package: pkg }));
  const applied = okOf(w.person('config_apply', { package: pkg, expectPreviewSha256: preview.previewSha256, idempotencyKey: 'a1' }));
  const f = w.db.prepare("SELECT id FROM custom_field_def WHERE key = 'probe'").get();
  okOf(w.person('archive_field', { fieldDefId: f.id, idempotencyKey: 'a2' }));
  fillItemFields(w);
  const fieldRow = w.rows("change_set = ? AND area = 'fields'", applied.changeSet)[0];
  const res = okOf(w.person('config_revert', { changeSet: applied.changeSet, overwrite: [fieldRow.id], idempotencyKey: 'rv' }));
  assert.equal(res.outcome, 'revert_partial');
  assert.deepEqual(res.notRestored.map((x) => [x.object, x.cause, x.code]), [['fields.item.probe', 'refused', 'too_many_fields']]);
  assert.equal(w.stored(WINDOW), null, 'the setting row landed');
  const row = w.db.prepare("SELECT label_i18n, archived FROM custom_field_def WHERE key = 'probe'").get();
  assert.equal(JSON.parse(row.label_i18n)['de-CH'], 'Neu', 'the refused field row restored its definition half way');
  assert.deepEqual(w.rows('change_set = ?', res.changeSet).map((x) => x.area), ['settings'], 'the new set holds only the rows that landed');
});

// --- K1C-10: a write's side effects on other objects are recorded, in the same change set -------------------------

test('K1C-10: a new default view and a default template flip record the default they clear on the other object, in ONE set', () => {
  const w = world();
  const a = okOf(w.person('create_saved_view', { entityKind: 'contact', name: 'Probe A', filters: {}, columns: ['name'], shared: true, isDefault: true, idempotencyKey: 'va' }));
  const b = okOf(w.person('create_saved_view', { entityKind: 'contact', name: 'Probe B', filters: {}, columns: ['name'], shared: true, isDefault: true, idempotencyKey: 'vb' }));
  const viewSet = w.rows().at(-1).change_set;
  const viewRows = w.rows('change_set = ?', viewSet);
  assert.deepEqual(viewRows.map((x) => [x.object, x.op]), [[`views.${b.savedView.viewId}`, 'create'], [`views.${a.savedView.viewId}`, 'update']]);
  assert.equal(JSON.parse(viewRows[1].before_json).isDefault, true);
  assert.equal(JSON.parse(viewRows[1].after_json).isDefault, false);
  // The ledger's last state of A is its live state.
  const liveA = w.db.prepare('SELECT is_default FROM saved_view WHERE id = ?').get(a.savedView.viewId).is_default;
  assert.equal(liveA, 0);
  // The same through update_saved_view: A takes the default back, B's loss is recorded.
  okOf(w.person('update_saved_view', { viewId: a.savedView.viewId, patch: { isDefault: true }, idempotencyKey: 'va2' }));
  const back = w.rows('change_set = ?', w.rows().at(-1).change_set);
  assert.deepEqual(back.map((x) => [x.object, x.op]), [[`views.${a.savedView.viewId}`, 'update'], [`views.${b.savedView.viewId}`, 'update']]);

  const t1 = okOf(w.person('create_document_template', { documentKind: 'invoice', name: 'Probe Eins', idempotencyKey: 't1' })).template.templateId;
  const t2 = okOf(w.person('create_document_template', { documentKind: 'invoice', name: 'Probe Zwei', idempotencyKey: 't2' })).template.templateId;
  okOf(w.person('set_default_document_template', { documentKind: 'invoice', templateId: t1, idempotencyKey: 'd1' }));
  const n = w.count();
  okOf(w.person('set_default_document_template', { documentKind: 'invoice', templateId: t2, idempotencyKey: 'd2' }));
  const flip = w.rows().slice(n);
  assert.deepEqual(flip.map((x) => [x.object, x.op]), [[`templates.${t2}`, 'default'], [`templates.${t1}`, 'default']]);
  assert.equal(new Set(flip.map((x) => x.change_set)).size, 1, 'the flip is one act');
  assert.equal(JSON.parse(flip[1].after_json).isDefault, false);
  // A replay writes no row.
  okOf(w.person('set_default_document_template', { documentKind: 'invoice', templateId: t2, idempotencyKey: 'd2' }));
  assert.equal(w.count(), n + 2);
});

// --- ruling R27: an automation firing's configuration write names the rule as its origin ------------------------

test('R27: a firing\'s configuration write is ledgered with the rule as origin (source automation, actor the author), one set', () => {
  const w = world();
  const rule = okOf(w.person('create_automation_rule', {
    name: 'Probe Feld bei neuem Kontakt',
    trigger: { event: 'contact.created' },
    action: { tool: 'define_field', inputTemplate: { entityKind: 'contact', key: 'auto_probe', labelI18n: { 'de-CH': 'Probe', en: 'Probe' }, type: 'text' } },
    idempotencyKey: 'r1',
  }));
  const ruleId = rule.rule?.ruleId ?? rule.ruleId ?? rule.rule?.id;
  assert.equal(typeof ruleId, 'string', JSON.stringify(rule));
  const n = w.count();
  okOf(w.person('create_contact', { partyRole: 'customer', name: 'Probe Auslöser AG', idempotencyKey: 'c1' }));
  const fired = w.rows().slice(n);
  assert.deepEqual(fired.map((x) => [x.area, x.object, x.source, x.source_ref, x.actor]), [['fields', 'fields.contact.auto_probe', 'automation', ruleId, 'studio']]);
  // Never a person's direct act; and it is taken back like any other set.
  const back = okOf(w.person('config_revert', { changeSet: fired[0].change_set, idempotencyKey: 'rv' }));
  assert.equal(back.outcome, 'reverted');
  // A person's own write stays direct.
  okOf(w.person('settings_set', { key: WINDOW, value: 9, idempotencyKey: 's1' }));
  assert.equal(w.rows().at(-1).source, 'direct');
});

// --- K1R2-5: the fix round's guarantees the slice did not assert (mutants N08, N09, N16 survived it) ------------

const ruleIdOf = (res) => res.rule?.ruleId ?? res.ruleId ?? res.rule?.id;

test('N08 (K1R2-5, from probe R2-3): a firing that publishes a default shared view records the view and the default it clears in ONE automation set', () => {
  const w = world();
  okOf(w.person('create_saved_view', { entityKind: 'contact', name: 'Alt Standard', filters: {}, columns: ['name'], shared: true, isDefault: true, idempotencyKey: 'v0' }));
  const v0 = w.rows("area = 'views'").at(-1).object;
  const rule = okOf(w.person('create_automation_rule', {
    name: 'Probe Sicht bei neuem Kontakt',
    trigger: { event: 'contact.created' },
    action: { tool: 'create_saved_view', inputTemplate: { entityKind: 'contact', name: 'Auto Standard', filters: {}, columns: ['name'], shared: true, isDefault: true } },
    idempotencyKey: 'r1',
  }));
  const ruleId = ruleIdOf(rule);
  const n = w.count();
  okOf(w.person('create_contact', { partyRole: 'customer', name: 'Probe Auslöser AG', idempotencyKey: 'c1' }));
  const fired = w.rows().slice(n);
  assert.equal(fired.length, 2, JSON.stringify(fired.map((r) => [r.object, r.op, r.source])));
  assert.deepEqual(new Set(fired.map((r) => r.change_set)).size, 1, 'one firing, one change set');
  for (const r of fired) {
    assert.equal(r.source, 'automation');
    assert.equal(r.source_ref, ruleId);
    assert.equal(r.seat, 'person');
  }
  const clearedRow = fired.find((r) => r.object === v0);
  assert.ok(clearedRow !== undefined, 'the default the firing cleared is recorded on that view');
  assert.equal(JSON.parse(clearedRow.before_json).isDefault, true);
  assert.equal(JSON.parse(clearedRow.after_json).isDefault, false);
});

test('N09 (K1R2-5, from probe R2-6, K1C-9): the rule digest is keyed per book: equal templates agree in one book, differ across books; the key reaches no answer', () => {
  const w = world();
  const template = { name: 'Probe Artikel', defaultUnitPriceMinor: 0 };
  const mk = (run, key, name, event = 'invoice.issued') =>
    okOf(run('create_automation_rule', { name, trigger: { event }, action: { tool: 'create_item', inputTemplate: template }, idempotencyKey: key }));
  mk(w.person, 'r1', 'Probe Regel Eins');
  // Another event: the same rule a second time is refused (G01 §2e), the template is what this test compares.
  mk(w.person, 'r2', 'Probe Regel Zwei', 'invoice.sent');
  const other = mintWorkspace({ ...w.fx.deps, actor: 'studio' }, 'Zweite Probe AG', 'ws-key-r2');
  const inOther = (verb, input) => getAction(verb).run({ ...w.fx.deps, actor: 'studio' }, { workspaceId: other.workspaceId, ...input });
  mk(inOther, 'o1', 'Probe Regel Fremd');
  const digestsOf = (ws) =>
    w.db
      .prepare("SELECT after_json FROM config_change WHERE workspace_id = ? AND area = 'automations' AND op = 'create' ORDER BY rowid")
      .all(ws)
      .map((r) => JSON.parse(r.after_json).inputTemplateDigest);
  const here = digestsOf(w.fx.workspaceId);
  const there = digestsOf(other.workspaceId);
  assert.equal(here.length, 2);
  assert.equal(here[0], here[1], 'one book, one key: equal templates compare equal');
  assert.notEqual(here[0], there[0], 'another book digests under its own key');
  const secret = w.db.prepare('SELECT secret FROM config_ledger_key WHERE workspace_id = ?').get(w.fx.workspaceId).secret;
  assert.equal(typeof secret, 'string');
  const answers = [
    w.person('config_history', {}),
    w.person('config_export', {}),
    w.person('list_automation_rules', {}),
    w.rest('studio', 'config_history', {}),
    w.mcp('studio', 'config_history', {}),
  ];
  for (const a of answers) assert.equal(JSON.stringify(a).includes(secret), false, 'the per-book key is in no read answer');
  // And the template text itself is in no ledger row.
  assert.doesNotMatch(JSON.stringify(w.rows("area = 'automations'")), /Probe Artikel/);
});

test('N16 (K1R2-5, from probe R2-12, R27): the retry of a stuck run ledgers its configuration write with the rule as origin, as the firing does', () => {
  const w = world();
  const rule = okOf(w.person('create_automation_rule', {
    name: 'Probe Feld bei neuem Kontakt',
    trigger: { event: 'contact.created' },
    action: { tool: 'define_field', inputTemplate: { entityKind: 'contact', key: 'retry_probe', labelI18n: { 'de-CH': 'Probe', en: 'Probe' }, type: 'text' } },
    idempotencyKey: 'r1',
  }));
  const ruleId = ruleIdOf(rule);
  // A process death between the claim and the settle leaves this row behind (synthetic, written by hand).
  const input = { entityKind: 'contact', key: 'retry_probe', labelI18n: { 'de-CH': 'Probe', en: 'Probe' }, type: 'text', idempotencyKey: 'auto-retry-probe' };
  w.db
    .prepare(
      `INSERT INTO automation_run (id, workspace_id, rule_id, trigger_event, event_ref, status, action_tool, action_input, error_code, actor, started_at, needs_json)
       VALUES ('arun_probe', ?, ?, 'contact.created', 'probe-ref', 'running', 'define_field', ?, NULL, 'studio', '2026-07-16T00:00:00.000Z', json_object('v', 1, 'needs', json_array(), 'noFile', json('true')))`,
    )
    .run(w.fx.workspaceId, ruleId, JSON.stringify(input));
  const n = w.count();
  const retried = okOf(w.person('retry_automation_run', { runId: 'arun_probe', idempotencyKey: 'rt' }));
  assert.equal(retried.status, 'ok', JSON.stringify(retried));
  const rows = w.rows().slice(n);
  assert.deepEqual(rows.map((x) => [x.object, x.source, x.source_ref, x.actor]), [['fields.contact.retry_probe', 'automation', ruleId, 'studio']]);
});

test('K1R2-3: config_history\'s object filter answers a real and a made-up unreadable field the same, and an exact filter counts no hidden row', () => {
  const w = world();
  okOf(w.person('define_field', { entityKind: 'employee', key: 'austritt', labelI18n: { 'de-CH': 'Austritt', en: 'Exit' }, type: 'text', idempotencyKey: 'f1' }));
  okOf(w.person('create_saved_view', { entityKind: 'employee', name: 'Probe Austritte', filters: {}, columns: ['name'], shared: true, idempotencyKey: 'v1' }));
  const view = w.rows("area = 'views'").at(-1).object;
  const settingsOnly = personSeated(w, ['manage_settings', 'read_master_data'], 'k1r23');
  const real = settingsOnly('config_history', { object: 'fields.employee.austritt' });
  const none = settingsOnly('config_history', { object: 'fields.employee.gibtsnicht' });
  const kind = settingsOnly('config_history', { object: 'fields.employee.' });
  for (const res of [real, none, kind]) assert.equal(res.ok, false, JSON.stringify(res));
  assert.deepEqual({ ...real, details: undefined }, { ...none, details: undefined });
  assert.doesNotMatch(JSON.stringify(real), /austritt/i);
  // A view's id names no record kind: the exact filter answers ok, shows nothing and counts nothing.
  const byView = okOf(settingsOnly('config_history', { object: view }));
  assert.deepEqual([byView.changes.length, byView.hidden], [0, 0]);
  const byMadeUp = okOf(settingsOnly('config_history', { object: 'views.sv_gibtsnicht' }));
  assert.deepEqual([byMadeUp.changes.length, byMadeUp.hidden], [0, 0]);
  // The area span is still counted (the G01 disclosure pattern), and a reader of the kind sees the rows.
  assert.equal(okOf(settingsOnly('config_history', { area: 'fields' })).hidden, 1);
  assert.equal(okOf(w.person('config_history', { object: 'fields.employee.austritt' })).changes.length, 1);
});

test('K1R3-2 (from probe R2-8, mutant M1): a rule firing during the approval of an unrelated Vorschlag does not name that Vorschlag', () => {
  const w = world();
  okOf(w.person('create_automation_rule', {
    name: 'Probe Feld bei Buchung',
    trigger: { event: 'journal.posted' },
    action: { tool: 'define_field', inputTemplate: { entityKind: 'contact', key: 'auto_probe', labelI18n: { 'de-CH': 'Probe', en: 'Probe' }, type: 'text' } },
    idempotencyKey: 'r1',
  }));
  okOf(w.rest('studio', 'set_agent_dial', { capability: 'post', level: 'ask', idempotencyKey: 'dial' }));
  const acc = w.fx.accId;
  const drafted = w.mcp('agent', 'post_entry', {
    date: '2026-07-15', source: 'manual', lines: [{ account: acc('6500'), debit: 4200 }, { account: acc('1000'), credit: 4200 }], idempotencyKey: 'pe',
  });
  assert.equal(drafted.drafted, true, `control: the post dial at ask drafts the agent's entry: ${JSON.stringify(drafted)}`);
  const n = w.count();
  okOf(w.rest('studio', 'approve_drafted_action', { actionId: drafted.actionId }));
  const fired = w.rows().slice(n);
  assert.equal(fired.length, 1, JSON.stringify(fired));
  assert.equal(fired[0].source, 'automation');
  assert.equal(fired[0].vorschlag, null, `the firing's row names the approved post_entry Vorschlag ${fired[0].vorschlag}`);
});

test('K1R3-1 (from probe R3-8): the retry of a stuck run a person approved as an agent\'s Vorschlag names that Vorschlag', () => {
  const w = world();
  const rule = okOf(w.person('create_automation_rule', {
    name: 'Probe Feld bei neuem Kontakt',
    trigger: { event: 'contact.created' },
    action: { tool: 'define_field', inputTemplate: { entityKind: 'contact', key: 'retry_probe', labelI18n: { 'de-CH': 'Probe', en: 'Probe' }, type: 'text' } },
    idempotencyKey: 'r1',
  }));
  const ruleId = ruleIdOf(rule);
  const input = { entityKind: 'contact', key: 'retry_probe', labelI18n: { 'de-CH': 'Probe', en: 'Probe' }, type: 'text', idempotencyKey: 'auto-retry-probe' };
  w.db
    .prepare(
      `INSERT INTO automation_run (id, workspace_id, rule_id, trigger_event, event_ref, status, action_tool, action_input, error_code, actor, started_at, needs_json)
       VALUES ('arun_probe', ?, ?, 'contact.created', 'probe-ref', 'running', 'define_field', ?, NULL, 'studio', '2026-07-16T00:00:00.000Z', json_object('v', 1, 'needs', json_array(), 'noFile', json('true')))`,
    )
    .run(w.fx.workspaceId, ruleId, JSON.stringify(input));
  const drafted = w.mcp('agent', 'retry_automation_run', { runId: 'arun_probe', idempotencyKey: 'rt' });
  assert.equal(drafted.drafted, true, `control: the agent's retry is drafted at the default dial: ${JSON.stringify(drafted)}`);
  const n = w.count();
  okOf(w.rest('studio', 'approve_drafted_action', { actionId: drafted.actionId }));
  const rows = w.rows().slice(n);
  assert.deepEqual(rows.map((x) => [x.object, x.source, x.source_ref]), [['fields.contact.retry_probe', 'automation', ruleId]]);
  assert.equal(rows[0].vorschlag, drafted.actionId, `the approved retry's row names Vorschlag ${rows[0].vorschlag}`);
});

test('K1R3-2 (from probe R3-7, mutant M4): a set with one row already restored and one moved since is refused before drafting, as the engine answers', () => {
  const w = world();
  okOf(w.person('settings_set', { key: 'goods_receipts.over_receipt', value: 'refuse', idempotencyKey: 'b-mode' }));
  okOf(w.person('settings_set', { key: 'goods_receipts.over_receipt_pct', value: 20, idempotencyKey: 'b-pct' }));
  okOf(w.person('goods_receipt_set_config', { allowOverReceipt: true, overReceiptPct: 30, idempotencyKey: 'g1' }));
  const set = w.lastSet();
  assert.equal(w.rows('change_set = ?', set).length, 2, 'control: the act is one set of two rows');
  const [modeRow, pctRow] = w.rows('change_set = ?', set);
  // The mode is put back by hand (already restored), the percentage moves on (moved since).
  okOf(w.person('settings_set', { key: modeRow.object.slice('settings.'.length), value: 'refuse', idempotencyKey: 'p-mode' }));
  okOf(w.person('settings_set', { key: pctRow.object.slice('settings.'.length), value: 50, idempotencyKey: 'p-pct' }));
  const engine = w.agent('config_revert', { changeSet: set, idempotencyKey: 'rv-engine' });
  assert.equal(engine.error, 'revert_partial', JSON.stringify(engine));
  assert.equal(engine.alreadyRestored.length, 1, JSON.stringify(engine));
  assert.equal(engine.notRestored.length, 1);
  const before = w.drafts('config_revert');
  const viaDraft = w.mcp('agent', 'config_revert', { changeSet: set, idempotencyKey: 'rv-mcp' });
  assert.equal(viaDraft.error, 'revert_partial', `a Vorschlag that can only fail was drafted: ${JSON.stringify(viaDraft)}`);
  assert.equal(w.drafts('config_revert'), before, 'nothing drafted');
  assert.deepEqual(viaDraft.alreadyRestored, engine.alreadyRestored);
  assert.deepEqual(viaDraft.notRestored.map((e) => [e.rowId, e.cause]), engine.notRestored.map((e) => [e.rowId, e.cause]));
});
