// G24 K1 NON-AUTHOR CODE CRITIC PROBES (20.12.2026): the configuration ledger `config_change`, `config_history`,
// `config_revert`, `config_resolve` and the runtime keys, attacked by a critic who wrote none of it.
//
// A probe that FAILS on the build branch is a finding: it is committed marked `{ todo: '<finding id>' }` so the
// suite stays green, and the fixer un-todos it. A probe that passes stays as a regression test.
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
  return { fx, db, person, agent, rows, count, stored, lastSet, rest, mcp };
}

const okOf = (res) => {
  assert.equal(res.ok, true, JSON.stringify(res));
  return res;
};

/** A member seated on a custom role holding exactly `capabilities` (the `agent` actor id takes the seat). */
function seated(w, capabilities, tag) {
  const role = okOf(w.person('define_role', { name: `Rolle ${tag}`, capabilities, idempotencyKey: `role-${tag}` }));
  okOf(w.person('invite_member', { email: `${tag}@probe.example`, role: role.roleId, idempotencyKey: `inv-${tag}` }));
  const seat = okOf(w.person('list_members')).members.find((m) => m.actorId === 'agent');
  okOf(w.person('set_role', { memberId: seat.memberId, role: role.roleId }));
  return (verb, input = {}) => getAction(verb).run({ ...w.fx.deps, actor: 'agent' }, { workspaceId: w.fx.workspaceId, ...input });
}

/** A PERSON (not a governed seat) seated on a custom role holding exactly `capabilities`, through invite and accept. */
function personSeated(w, capabilities, tag) {
  const role = okOf(w.person('define_role', { name: `Rolle ${tag}`, capabilities, idempotencyKey: `prole-${tag}` }));
  const invited = okOf(w.person('invite_member', { email: `${tag}@probe.example`, role: role.roleId, idempotencyKey: `pinv-${tag}` }));
  const actor = `person_${tag}`;
  okOf(getAction('accept_invite').run({ ...w.fx.deps, actor }, { token: invited.token }));
  return (verb, input = {}) => getAction(verb).run({ ...w.fx.deps, actor }, { workspaceId: w.fx.workspaceId, ...input });
}

// --- K1C-1: an agent's revert never overwrites a later change, not even through a Vorschlag it drafts --------

test('K1C-1: the K3b-4 numbers through MCP at dial ask: the agent asking to overwrite P1 is refused, nothing drafted, 3410 stays', () => {
  const w = world();
  okOf(w.person('settings_set', { key: ACCOUNT, value: '3200', idempotencyKey: 'base' }));
  okOf(w.agent('settings_set', { key: ACCOUNT, value: '3400', idempotencyKey: 'c1' }));
  const c1 = w.lastSet();
  okOf(w.person('settings_set', { key: ACCOUNT, value: '3410', idempotencyKey: 'p1' }));
  okOf(w.rest('studio', 'set_agent_dial', { capability: 'customize', level: 'ask', idempotencyKey: 'dial-ask' }));
  const c1Row = w.rows('change_set = ?', c1)[0];
  const drafts = () => w.db.prepare("SELECT COUNT(*) AS n FROM agent_action WHERE workspace_id = ? AND action_tool = 'config_revert'").get(w.fx.workspaceId).n;
  const res = w.mcp('agent', 'config_revert', { changeSet: c1, overwrite: [c1Row.id], idempotencyKey: 'rv-agent-over' });
  // Whatever the refusal, a Vorschlag carrying the overwrite must not exist: its approval replays as the person.
  if (res.drafted === true) {
    const approved = w.rest('studio', 'approve_drafted_action', { actionId: res.actionId });
    assert.notEqual(w.stored(ACCOUNT), '"3200"', `the person's one click on the agent's Vorschlag overwrote P1: ${JSON.stringify(approved)}`);
  }
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.equal(res.error, 'human_only');
  assert.equal(drafts(), 0, 'no Vorschlag carries an agent\'s overwrite');
  assert.equal(w.stored(ACCOUNT), '"3410"');
});

// --- K1C-2: one key, one meaning -----------------------------------------------------------------------------

test('K1C-2: the same idempotency key with another change set is idempotency_key_conflict on every door and writes nothing', () => {
  const w = world();
  okOf(w.person('settings_set', { key: WINDOW, value: 9, idempotencyKey: 'w1' }));
  const a = w.lastSet();
  okOf(w.person('settings_set', { key: 'checklists.attention_window_days', value: 11, idempotencyKey: 'w2' }));
  const b = w.lastSet();
  okOf(w.person('config_revert', { changeSet: b, idempotencyKey: 'K' }));
  const n = w.count();
  for (const door of [(i) => w.person('config_revert', i), (i) => w.rest('studio', 'config_revert', i), (i) => w.mcp('studio', 'config_revert', i)]) {
    const res = door({ changeSet: a, idempotencyKey: 'K' });
    assert.equal(res.error, 'idempotency_key_conflict', JSON.stringify(res));
  }
  assert.equal(w.count(), n);
  // And the same arguments replay the stored answer on every door, writing nothing.
  const first = w.person('config_revert', { changeSet: b, idempotencyKey: 'K' });
  assert.equal(first.ok, true);
  assert.equal(w.rest('studio', 'config_revert', { changeSet: b, idempotencyKey: 'K' }).changeSet, first.changeSet);
  assert.equal(w.mcp('studio', 'config_revert', { changeSet: b, idempotencyKey: 'K' }).changeSet, first.changeSet);
  assert.equal(w.count(), n);
});

// --- K1C-3 / K1C-4: the reads answer no more than the area's own read verb ----------------------------------

test('K1C-3: config_history hands a manage_settings-only seat the filters of a shared employee view it may not list', () => {
  const w = world();
  okOf(w.person('create_saved_view', { entityKind: 'employee', tableId: 'employees', name: 'Kündigungen', filters: { name: 'Probe Mustermann' }, columns: ['name'], shared: true, idempotencyKey: 'v1' }));
  const settingsOnly = personSeated(w, ['manage_settings'], 'cfgonly');
  // Control: the area's own read verb refuses this seat.
  const listed = settingsOnly('list_saved_views', { entityKind: 'employee' });
  assert.equal(listed.ok, false, `control: list_saved_views must refuse this seat: ${JSON.stringify(listed)}`);
  const history = okOf(settingsOnly('config_history', { area: 'views' }));
  assert.doesNotMatch(JSON.stringify(history), /Probe Mustermann/, 'the ledger names a filter value the seat cannot read through list_saved_views');
});

test('K1C-4: config_resolve hands a read_master_data seat an employee field definition list_field_defs refuses it', () => {
  const w = world();
  okOf(w.person('define_field', { entityKind: 'employee', key: 'austritt', labelI18n: { 'de-CH': 'Austritt geplant', en: 'Leaving' }, type: 'select', options: ['Probe Q1', 'Probe Q2'], idempotencyKey: 'f1' }));
  const reader = personSeated(w, ['read_master_data'], 'reader');
  const listed = reader('list_field_defs', { entityKind: 'employee' });
  assert.equal(listed.ok, false, `control: list_field_defs must refuse this seat: ${JSON.stringify(listed)}`);
  const resolved = reader('config_resolve', { object: 'fields.employee.austritt' });
  assert.equal(resolved.ok, false, `US-G24.1 "read for anyone who may read the object's area": ${JSON.stringify(resolved)}`);
});

// --- REST twin and MCP answer as the registry ----------------------------------------------------------------

test('the REST twin and MCP answer config_history, config_resolve and config_revert as the registry does', () => {
  const w = world();
  okOf(w.person('settings_set', { key: WINDOW, value: 9, idempotencyKey: 's1' }));
  okOf(w.person('forms_set', { entityKind: 'item', layout: { hidden: ['stock'] }, idempotencyKey: 'f1' }));
  const cs = w.lastSet();
  for (const [name, input] of [['config_history', {}], ['config_history', { area: 'forms' }], ['config_resolve', { object: WINDOW }], ['config_resolve', { object: 'forms.item' }]]) {
    const reg = w.person(name, input);
    assert.deepEqual(w.rest('studio', name, input), reg, `${name} REST`);
    assert.deepEqual(w.mcp('studio', name, input), reg, `${name} MCP`);
  }
  const n = w.count();
  const viaRest = okOf(w.rest('studio', 'config_revert', { changeSet: cs, idempotencyKey: 'rv-rest' }));
  assert.equal(w.count(), n + 1);
  assert.deepEqual(w.mcp('studio', 'config_revert', { changeSet: cs, idempotencyKey: 'rv-rest' }), viaRest, 'MCP replays the REST act');
  assert.equal(w.count(), n + 1, 'a replay on the other door writes no second row');
  const refused = w.rest('studio', 'config_revert', { changeSet: 'cs_nope', idempotencyKey: 'rv-x' });
  assert.equal(refused.error, 'unknown_change_set');
  assert.equal(w.mcp('studio', 'config_revert', { changeSet: 'cs_nope', idempotencyKey: 'rv-y' }).error, 'unknown_change_set');
});

// --- the way back: ABA, revert of a revert, partial, tenants --------------------------------------------------

test('ABA on a form: a later act back to the very same layout still blocks the agent, decided from the ledger', () => {
  const w = world();
  okOf(w.agent('forms_set', { entityKind: 'item', layout: { hidden: ['stock'] }, idempotencyKey: 'c1' }));
  const c1 = w.lastSet();
  okOf(w.person('forms_reset', { entityKind: 'item', idempotencyKey: 'p1' }));
  okOf(w.person('forms_set', { entityKind: 'item', layout: { hidden: ['stock'] }, idempotencyKey: 'p2' }));
  const p2 = w.rows().at(-1);
  const n = w.count();
  const res = w.agent('config_revert', { changeSet: c1, idempotencyKey: 'rv' });
  assert.equal(res.error, 'revert_partial', JSON.stringify(res));
  assert.deepEqual(res.notRestored.map((x) => [x.cause, x.changeId]), [['changed_since', p2.id]]);
  assert.equal(w.count(), n);
});

test('a revert of a revert is a NEW change set naming the revert; a replay of either writes no second row', () => {
  const w = world();
  okOf(w.person('settings_set', { key: WINDOW, value: 9, idempotencyKey: 's1' }));
  const c1 = w.lastSet();
  const r1 = okOf(w.person('config_revert', { changeSet: c1, idempotencyKey: 'rv1' }));
  const r2 = okOf(w.person('config_revert', { changeSet: r1.changeSet, idempotencyKey: 'rv2' }));
  assert.equal(w.stored(WINDOW), '9');
  const sets = w.rows().map((r) => [r.change_set, r.source, r.source_ref]);
  assert.deepEqual(sets, [[c1, 'direct', null], [r1.changeSet, 'revert', c1], [r2.changeSet, 'revert', r1.changeSet]]);
  const n = w.count();
  okOf(w.person('config_revert', { changeSet: c1, idempotencyKey: 'rv1' }));
  okOf(w.person('config_revert', { changeSet: r1.changeSet, idempotencyKey: 'rv2' }));
  assert.equal(w.count(), n);
  // Taking c1 back again now: the value moved since (r1, r2), so a person is told so and nothing is written.
  const again = w.person('config_revert', { changeSet: c1, idempotencyKey: 'rv3' });
  assert.equal(again.error, 'revert_partial');
  assert.equal(again.notRestored[0].cause, 'changed_since');
  assert.equal(w.count(), n);
});

test('§H-TENANT: overwrite naming a row of another book is refused, and another book\'s set reads unknown on REST too', () => {
  const w = world();
  okOf(w.person('settings_set', { key: WINDOW, value: 9, idempotencyKey: 's1' }));
  const mine = w.lastSet();
  const other = mintWorkspace({ ...w.fx.deps, actor: 'studio' }, 'Andere Probe AG', 'ws-other');
  const there = (name, input) => getAction(name).run({ ...w.fx.deps, actor: 'studio' }, { workspaceId: other.workspaceId, ...input });
  okOf(there('settings_set', { key: WINDOW, value: 3, idempotencyKey: 's1' }));
  const theirs = w.db.prepare('SELECT id, change_set FROM config_change WHERE workspace_id = ?').get(other.workspaceId);
  const n = w.db.prepare('SELECT COUNT(*) AS n FROM config_change').get().n;
  assert.equal(w.person('config_revert', { changeSet: mine, overwrite: [theirs.id], idempotencyKey: 'rv1' }).error, 'invalid_input');
  assert.equal(w.rest('studio', 'config_revert', { changeSet: theirs.change_set, idempotencyKey: 'rv2' }).error, 'unknown_change_set');
  assert.equal(okOf(w.person('config_history', { changeSet: theirs.change_set })).changes.length, 0);
  assert.equal(w.person('config_history', { before: theirs.id }).error, 'invalid_input');
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM config_change').get().n, n);
  assert.equal(there('config_resolve', { object: WINDOW }).value, 3);
});

// --- US-G24.5: the runtime keys -------------------------------------------------------------------------------

test('US-G24.5: no runtime key ever moves back by a revert, for a person either, and the counter keeps its value', () => {
  const w = world();
  for (const [key, value] of [['ledger.belegnummer_start', 700], ['documents.number_start.quote', 40]]) {
    const set = w.person('settings_set', { key, value, idempotencyKey: `n-${key}` });
    if (set.ok !== true) continue;
    const cs = w.lastSet();
    const stored = w.stored(key);
    const n = w.count();
    const res = w.person('config_revert', { changeSet: cs, overwrite: [w.rows('change_set = ?', cs)[0].id], idempotencyKey: `rv-${key}` });
    assert.equal(res.error, 'revert_partial', JSON.stringify(res));
    assert.equal(res.notRestored[0].cause, 'runtime_key');
    assert.equal(w.stored(key), stored);
    assert.equal(w.count(), n);
  }
});

// --- US-G24.3: one verb call is one change set -----------------------------------------------------------------

test('K1C-5: goods_receipt_set_config is ONE verb call, so its two setting writes are ONE change set', () => {
  const w = world();
  okOf(w.person('goods_receipt_set_config', { allowOverReceipt: true, overReceiptPct: 7, idempotencyKey: 'gr1' }));
  const r = w.rows();
  assert.equal(r.length, 2, JSON.stringify(r.map((x) => x.object)));
  assert.equal(new Set(r.map((x) => x.change_set)).size, 1, 'spec K1 reconcile: "One verb call is one change set"');
});

// --- K1C-6: a template write whose own refusal comes AFTER the write leaves a template the ledger never saw --

test('K1C-6: create_document_template refused not_head_version after its INSERT leaves no template without a ledger row', () => {
  const w = world();
  const png = okOf(w.person('files_upload', { title: 'logo.png', mime: 'image/png', contentBase64: Buffer.from('PROBEPNG1').toString('base64'), idempotencyKey: 'png1' }));
  okOf(w.person('files_new_version', { fileId: png.file.id, contentBase64: Buffer.from('PROBEPNG2').toString('base64'), mime: 'image/png', idempotencyKey: 'png2' }));
  const templates = () => w.db.prepare('SELECT COUNT(*) AS n FROM document_template WHERE workspace_id = ?').get(w.fx.workspaceId).n;
  const before = templates();
  const res = w.person('create_document_template', { documentKind: 'invoice', name: 'Probe alt', logoDocumentId: png.file.id, idempotencyKey: 't-old' });
  const ledgered = w.rows("area = 'templates'").length;
  // Either the create lands with its ledger row, or it is refused and leaves nothing behind.
  if (res.ok === true) assert.equal(ledgered, 1);
  else {
    assert.equal(templates(), before, `refused ${res.error}, yet a template row was written (ledger rows: ${ledgered})`);
  }
  // The update path: the patch commits, its ledger row never does.
  const tpl = okOf(w.person('create_document_template', { documentKind: 'quote', name: 'Probe', idempotencyKey: 't-new' }));
  const n = w.rows("area = 'templates'").length;
  const upd = w.person('update_document_template', { templateId: tpl.template.templateId, patch: { name: 'Probe umbenannt', logoDocumentId: png.file.id }, idempotencyKey: 't-upd' });
  const name = w.db.prepare('SELECT name FROM document_template WHERE id = ?').get(tpl.template.templateId).name;
  if (upd.ok !== true) assert.equal(name, 'Probe', `refused ${upd.error}, yet the rename was written`);
  else assert.equal(w.rows("area = 'templates'").length, n + 1);
});

// --- K1C-7: each reverted row needs its own right ----------------------------------------------------------

test('each reverted row needs its own right: a manage_settings-only person cannot restore a post-owned money key', () => {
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
  // And a field row needs manage_custom_fields.
  okOf(w.person('define_field', { entityKind: 'contact', key: 'probe', labelI18n: { 'de-CH': 'Probe', en: 'Probe' }, type: 'text', idempotencyKey: 'd1' }));
  const f = w.lastSet();
  const fr = settingsOnly('config_revert', { changeSet: f, idempotencyKey: 'rv-f' });
  assert.equal(fr.error, 'revert_partial', JSON.stringify(fr));
  assert.equal(w.db.prepare("SELECT archived FROM custom_field_def WHERE key = 'probe'").get().archived, 0);
});

// --- a change the ledger never saw still stops the row (the live test) ----------------------------------------

test('a value changed outside the ledger (an older build, a system pin) still answers changed_since, for a person too', () => {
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

// --- a key's own rule refuses the restore ----------------------------------------------------------------------

test('a restore the key\'s own rule refuses (an archived revenue account) is named refused with the rule\'s code and writes nothing, on the set and the reset path', () => {
  const w = world();
  const KEY = 'invoices.default_revenue_account';
  // Invented: the default revenue account moves 3200 (the default, no row) -> 3400 -> 3200; then 3400 and 3200 are archived.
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
  // The reset path: taking c0 back would leave the default 3200 in force, archived now too (c1 moved it since, so a person overwrites).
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

test('§H-TENANT: another book\'s later change to the same object never counts as "moved since" here', () => {
  const w = world();
  okOf(w.person('settings_set', { key: WINDOW, value: 9, idempotencyKey: 's1' }));
  const c1 = w.lastSet();
  const other = mintWorkspace({ ...w.fx.deps, actor: 'studio' }, 'Dritte Probe AG', 'ws-third');
  okOf(getAction('settings_set').run({ ...w.fx.deps, actor: 'studio' }, { workspaceId: other.workspaceId, key: WINDOW, value: 4, idempotencyKey: 's1' }));
  const res = okOf(w.agent('config_revert', { changeSet: c1, idempotencyKey: 'rv' }));
  assert.equal(res.outcome, 'reverted', JSON.stringify(res));
  assert.equal(w.stored(WINDOW), null);
});

test('US-G24.1: a package value moved outside the ledger reads own, never the package that no longer describes it', () => {
  const w = world();
  const pkg = { format: 'till.config', formatVersion: 1, meta: { id: 'probe_pkg', label: { en: 'P', 'de-CH': 'P' } }, layers: { settings: { [WINDOW]: 12 } } };
  const preview = okOf(w.person('config_diff', { package: pkg }));
  okOf(w.person('config_apply', { package: pkg, expectPreviewSha256: preview.previewSha256, idempotencyKey: 'a1' }));
  assert.equal(okOf(w.person('config_resolve', { object: WINDOW })).source, 'package');
  w.db.prepare("UPDATE workspace_setting SET value_json = '5', updated_by = 'system' WHERE workspace_id = ? AND key = ?").run(w.fx.workspaceId, WINDOW);
  const r = okOf(w.person('config_resolve', { object: WINDOW }));
  assert.deepEqual([r.value, r.source, r.packageName, r.setBy, r.changeSet], [5, 'own', null, 'system', null]);
});


// --- fields: the way back writes its rows, keeps P8 and the field limit, and leaves nothing half done ----------

test('a field revert writes its ledger row: the created field comes back archived in ONE new revert set the answer names', () => {
  const w = world();
  okOf(w.person('define_field', { entityKind: 'contact', key: 'probe', labelI18n: { 'de-CH': 'Probe', en: 'Probe' }, type: 'text', idempotencyKey: 'd1' }));
  const c1 = w.lastSet();
  const res = okOf(w.person('config_revert', { changeSet: c1, idempotencyKey: 'rv' }));
  const inverse = w.rows('change_set = ?', res.changeSet ?? '');
  assert.deepEqual(inverse.map((x) => [x.area, x.object, x.op, x.source, x.source_ref]), [['fields', 'fields.contact.probe', 'archive', 'revert', c1]]);
  assert.equal(JSON.parse(inverse[0].after_json).archived, true);
});

test('P8 through the way back: the agent never makes a draft field live again by reverting its own revert of a person\'s release', () => {
  const w = world();
  const f = okOf(w.agent('define_field', { entityKind: 'contact', key: 'probe', labelI18n: { 'de-CH': 'Probe', en: 'Probe' }, type: 'text', idempotencyKey: 'd1' }));
  okOf(w.person('confirm_field', { fieldDefId: f.fieldDef.fieldDefId, idempotencyKey: 'c1' }));
  const release = w.lastSet();
  const back = okOf(w.agent('config_revert', { changeSet: release, idempotencyKey: 'rv1' }));
  const draft = () => w.db.prepare("SELECT draft FROM custom_field_def WHERE key = 'probe'").get().draft;
  assert.equal(draft(), 1, 'taking a release back makes the field a draft again (narrowing)');
  const res = w.agent('config_revert', { changeSet: back.changeSet, idempotencyKey: 'rv2' });
  assert.equal(res.error, 'revert_partial', JSON.stringify(res));
  assert.deepEqual(res.notRestored.map((x) => x.cause), ['person_only']);
  assert.equal(draft(), 1);
});

test('a field row the area refuses half way (definition restorable, the flag not: the kind is full) leaves nothing behind', () => {
  const w = world();
  okOf(w.person('define_field', { entityKind: 'item', key: 'probe', labelI18n: { 'de-CH': 'Alt', en: 'Old' }, type: 'text', idempotencyKey: 'd0' }));
  okOf(w.person('define_field', { entityKind: 'item', key: 'probe', labelI18n: { 'de-CH': 'Neu', en: 'New' }, type: 'text', idempotencyKey: 'd1' }));
  const relabel = w.lastSet();
  const f = w.db.prepare("SELECT id FROM custom_field_def WHERE key = 'probe'").get();
  okOf(w.person('archive_field', { fieldDefId: f.id, idempotencyKey: 'a1' }));
  // Fill the kind to its limit of live fields (synthetic keys).
  for (let i = 0; i < 200; i += 1) {
    const r = w.person('define_field', { entityKind: 'item', key: `fill_${i}`, labelI18n: { 'de-CH': `F${i}`, en: `F${i}` }, type: 'text', idempotencyKey: `fill-${i}` });
    if (r.ok !== true) break;
  }
  const n = w.count();
  const res = w.person('config_revert', { changeSet: relabel, overwrite: [w.rows('change_set = ?', relabel)[0].id], idempotencyKey: 'rv' });
  assert.equal(res.error, 'revert_partial', JSON.stringify(res).slice(0, 400));
  assert.deepEqual(res.notRestored.map((x) => [x.cause, x.code]), [['refused', 'too_many_fields']]);
  const row = w.db.prepare("SELECT label_i18n, archived FROM custom_field_def WHERE key = 'probe'").get();
  assert.equal(JSON.parse(row.label_i18n)['de-CH'], 'Neu', 'the definition was not restored half way');
  assert.equal(row.archived, 1);
  assert.equal(w.count(), n, 'no ledger row for a refused row');
});

test('in a partly restorable set, a field row refused half way leaves nothing behind while the other rows land', () => {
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
  for (let i = 0; i < 200; i += 1) {
    const r = w.person('define_field', { entityKind: 'item', key: `fill_${i}`, labelI18n: { 'de-CH': `F${i}`, en: `F${i}` }, type: 'text', idempotencyKey: `fill-${i}` });
    if (r.ok !== true) break;
  }
  const fieldRow = w.rows("change_set = ? AND area = 'fields'", applied.changeSet)[0];
  const res = okOf(w.person('config_revert', { changeSet: applied.changeSet, overwrite: [fieldRow.id], idempotencyKey: 'rv' }));
  assert.equal(res.outcome, 'revert_partial');
  assert.deepEqual(res.notRestored.map((x) => [x.object, x.cause, x.code]), [['fields.item.probe', 'refused', 'too_many_fields']]);
  assert.equal(w.stored(WINDOW), null, 'the setting row landed');
  const row = w.db.prepare("SELECT label_i18n, archived FROM custom_field_def WHERE key = 'probe'").get();
  assert.equal(JSON.parse(row.label_i18n)['de-CH'], 'Neu', 'the refused field row restored its definition half way');
  assert.deepEqual(w.rows('change_set = ?', res.changeSet).map((x) => x.area), ['settings'], 'the new set holds only the rows that landed');
});

// --- the doors: call_tool, replays, rights at the boundary --------------------------------------------------------

test('call_tool reaches config_revert through the same door: one row, a replay writes none, an agent overwrite is refused', () => {
  const w = world();
  okOf(w.person('settings_set', { key: WINDOW, value: 9, idempotencyKey: 's1' }));
  const c1 = w.lastSet();
  const n = w.count();
  const via = (actor, args) => w.mcp(actor, 'call_tool', { name: 'config_revert', args: { workspaceId: w.fx.workspaceId, ...args } });
  // At the default dial the agent's revert over MCP is a Vorschlag (this is the door K1C-1 goes through).
  assert.equal(via('agent', { changeSet: c1, idempotencyKey: 'ct0' }).drafted, true);
  okOf(w.rest('studio', 'set_agent_dial', { capability: 'customize', level: 'auto', idempotencyKey: 'dial-auto' }));
  const first = via('agent', { changeSet: c1, idempotencyKey: 'ct1' });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(w.count(), n + 1);
  via('agent', { changeSet: c1, idempotencyKey: 'ct1' });
  assert.equal(w.count(), n + 1, 'a replay through call_tool writes no second row');
  okOf(w.person('settings_set', { key: WINDOW, value: 15, idempotencyKey: 's2' }));
  const over = via('agent', { changeSet: c1, overwrite: [w.rows('change_set = ?', c1)[0].id], idempotencyKey: 'ct2' });
  assert.equal(over.ok, false, JSON.stringify(over));
  assert.equal(w.stored(WINDOW), '15');
});

test('the boundary: config_history needs manage_settings, config_resolve read_master_data, config_revert manage_settings', () => {
  const w = world();
  okOf(w.person('settings_set', { key: WINDOW, value: 9, idempotencyKey: 's1' }));
  const c1 = w.lastSet();
  const reader = personSeated(w, ['read_master_data'], 'rdonly');
  assert.equal(reader('config_history', {}).error, 'permission_denied');
  assert.equal(reader('config_revert', { changeSet: c1, idempotencyKey: 'rv' }).error, 'permission_denied');
  assert.equal(okOf(reader('config_resolve', { object: WINDOW })).value, 9);
  assert.equal(w.stored(WINDOW), '9');
});

test('K1C-7: a config_revert Vorschlag that could only fail is never queued (unknown change set, another book\'s set)', () => {
  const w = world();
  const drafts = () => w.db.prepare("SELECT COUNT(*) AS n FROM agent_action WHERE workspace_id = ? AND action_tool = 'config_revert'").get(w.fx.workspaceId).n;
  const res = w.mcp('agent', 'config_revert', { changeSet: 'cs_does_not_exist', idempotencyKey: 'rv-nope' });
  assert.equal(res.error, 'unknown_change_set', JSON.stringify(res));
  assert.equal(drafts(), 0);
});
