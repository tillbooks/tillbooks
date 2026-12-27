// G24 K1 (US-G24.1 to .5, D305): the configuration ledger, the way back and the one resolver.
//
// Every configuration writer appends exactly ONE `config_change` row per change and none on a replay (asserted on
// ROWS, not on the answer); a fresh book holds none (US-G24.39); `config_revert` restores only while the object still
// holds the change's `after` (the K3b-4 numbers: C1 moves 3200 to 3400, P1 sets 3410, the agent's revert of C1 answers
// changed_since and 3410 stays); another book never sees or reverts my change set (§H-TENANT).
//
// SYNTHETIC BY CONSTRUCTION: every workspace, account number, name and value here is invented.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { getAction } from '../../dist/api/registry.js';
import { SETTINGS } from '../../dist/core/settings/registry.js';
import { fixture } from '../api/conformance-contract.mjs';
import { manualPost, mintWorkspace } from '../api/support.mjs';

const WINDOW = 'checklists.attention_window_days';
// A money-path account key an agent may set by hand (dial family post), invented values only.
const ACCOUNT = 'payroll.qst_commission_account';

function world() {
  const fx = fixture();
  const as = (actor) => (name, input) => getAction(name).run({ ...fx.deps, actor }, { workspaceId: fx.workspaceId, ...input });
  const person = as('studio');
  const agent = as('agent');
  const rows = (where = '1 = 1', ...params) =>
    fx.deps.store.db.prepare(`SELECT * FROM config_change WHERE workspace_id = ? AND ${where} ORDER BY rowid`).all(fx.workspaceId, ...params);
  const count = () => rows().length;
  const stored = (key) =>
    fx.deps.store.db.prepare('SELECT value_json AS v FROM workspace_setting WHERE workspace_id = ? AND key = ?').get(fx.workspaceId, key)?.v ?? null;
  const lastSet = () => rows().at(-1)?.change_set;
  return { fx, person, agent, rows, count, stored, lastSet };
}

const okOf = (res) => {
  assert.equal(res.ok, true, JSON.stringify(res));
  return res;
};

// --- US-G24.39: the one-person book ----------------------------------------------------------------------------

test('US-G24.39: a fresh book holds no ledger row, and posting writes none', () => {
  const { fx, count, person } = world();
  assert.equal(count(), 0, 'creating the book is no configuration act');
  okOf(person('post_entry', manualPost(fx.accId, 'pe-1')));
  assert.equal(count(), 0, 'a posting is no configuration act');
});

// --- US-G24.3: one row per write, none on a replay ---------------------------------------------------------------

test('US-G24.3: every settings and form write adds one row naming its history row; a replay adds none', () => {
  const w = world();
  okOf(w.person('settings_set', { key: WINDOW, value: 21, idempotencyKey: 's1' }));
  okOf(w.person('settings_set', { key: WINDOW, value: 21, idempotencyKey: 's1' }));
  okOf(w.person('settings_set', { key: WINDOW, value: 21, idempotencyKey: 's1b' })); // the value already in force
  okOf(w.person('settings_reset', { key: WINDOW, idempotencyKey: 's2' }));
  okOf(w.person('settings_reset', { key: WINDOW, idempotencyKey: 's2' }));
  okOf(w.person('forms_set', { entityKind: 'item', layout: { hidden: ['stock'] }, idempotencyKey: 'f1' }));
  okOf(w.person('forms_set', { entityKind: 'item', layout: { hidden: ['stock'] }, idempotencyKey: 'f1' }));
  okOf(w.person('forms_reset', { entityKind: 'item', idempotencyKey: 'f2' }));
  const r = w.rows();
  assert.deepEqual(r.map((x) => [x.area, x.object, x.op, x.before_json, x.after_json, x.seat, x.source]), [
    ['settings', `settings.${WINDOW}`, 'set', null, '21', 'person', 'direct'],
    ['settings', `settings.${WINDOW}`, 'reset', '21', null, 'person', 'direct'],
    ['forms', 'forms.item', 'set', null, r[2].after_json, 'person', 'direct'],
    ['forms', 'forms.item', 'reset', r[2].after_json, null, 'person', 'direct'],
  ]);
  assert.equal(new Set(r.map((x) => x.change_set)).size, 4, 'one verb call, one change set');
  const wsc = w.fx.deps.store.db.prepare('SELECT id FROM workspace_setting_change WHERE workspace_id = ? ORDER BY rowid').all(w.fx.workspaceId).map((x) => x.id);
  assert.deepEqual([r[0].area_row_id, r[1].area_row_id], wsc, 'each settings row names its history row');
  assert.match(r[2].area_row_id, /^flc/);
});

test('US-G24.3: fields, shared views, automation rules and templates each add one row per change; a personal view adds none', () => {
  const w = world();
  const field = okOf(w.person('define_field', { entityKind: 'contact', key: 'segment', labelI18n: { 'de-CH': 'Segment', en: 'Segment' }, type: 'text', idempotencyKey: 'd1' }));
  okOf(w.person('define_field', { entityKind: 'contact', key: 'segment', labelI18n: { 'de-CH': 'Segment', en: 'Segment' }, type: 'text', idempotencyKey: 'd1' }));
  okOf(w.person('define_field', { entityKind: 'contact', key: 'segment', labelI18n: { 'de-CH': 'Kundensegment', en: 'Segment' }, type: 'text', idempotencyKey: 'd2' }));
  okOf(w.person('archive_field', { fieldDefId: field.fieldDef.fieldDefId, idempotencyKey: 'd3' }));
  okOf(w.person('archive_field', { fieldDefId: field.fieldDef.fieldDefId, idempotencyKey: 'd3b' })); // already archived
  // An agent's field lands as a draft; a person releases it.
  const draft = okOf(w.agent('define_field', { entityKind: 'contact', key: 'region', labelI18n: { 'de-CH': 'Region', en: 'Region' }, type: 'text', idempotencyKey: 'd4' }));
  okOf(w.person('confirm_field', { fieldDefId: draft.fieldDef.fieldDefId, idempotencyKey: 'd5' }));

  const personal = okOf(w.person('create_saved_view', { entityKind: 'contact', name: 'Meine', columns: ['name'], idempotencyKey: 'v0' }));
  okOf(w.person('update_saved_view', { viewId: personal.savedView.viewId, patch: { name: 'Meine 2' }, idempotencyKey: 'v0b' }));
  const shared = okOf(w.person('create_saved_view', { entityKind: 'contact', name: 'Alle Kunden', columns: ['name'], shared: true, idempotencyKey: 'v1' }));
  okOf(w.person('update_saved_view', { viewId: shared.savedView.viewId, patch: { name: 'Kunden' }, idempotencyKey: 'v2' }));
  okOf(w.person('delete_saved_view', { viewId: shared.savedView.viewId, idempotencyKey: 'v3' }));

  const rule = okOf(w.person('create_automation_rule', {
    name: 'Neuer Kunde',
    trigger: { event: 'contact.created' },
    action: { tool: 'create_item', inputTemplate: { name: 'Onboarding {{result.contact.id}}', defaultUnitPriceMinor: 0 } },
    idempotencyKey: 'r1',
  }));
  const ruleId = rule.rule.ruleId;
  okOf(w.person('update_automation_rule', { ruleId, patch: { name: 'Neuer Kunde 2' }, idempotencyKey: 'r2' }));
  okOf(w.person('disable_automation_rule', { ruleId }));
  okOf(w.person('disable_automation_rule', { ruleId })); // an absolute state re-asserted: no second row
  okOf(w.person('enable_automation_rule', { ruleId }));
  okOf(w.person('archive_automation_rule', { ruleId }));

  const tpl = okOf(w.person('create_document_template', { documentKind: 'invoice', name: 'Briefpapier', idempotencyKey: 't1' }));
  const tplId = tpl.template.templateId;
  okOf(w.person('update_document_template', { templateId: tplId, patch: { name: 'Briefpapier 2' }, idempotencyKey: 't2' }));
  okOf(w.person('set_default_document_template', { documentKind: 'invoice', templateId: tplId, idempotencyKey: 't3' }));
  okOf(w.person('archive_document_template', { templateId: tplId, idempotencyKey: 't4' }));

  const got = w.rows().map((x) => [x.area, x.op, x.seat]);
  assert.deepEqual(got, [
    ['fields', 'create', 'person'],
    ['fields', 'update', 'person'],
    ['fields', 'archive', 'person'],
    ['fields', 'create', 'agent'],
    ['fields', 'confirm', 'person'],
    ['views', 'create', 'person'],
    ['views', 'update', 'person'],
    ['views', 'delete', 'person'],
    ['automations', 'create', 'person'],
    ['automations', 'update', 'person'],
    ['automations', 'disable', 'person'],
    ['automations', 'enable', 'person'],
    ['automations', 'archive', 'person'],
    ['templates', 'create', 'person'],
    ['templates', 'update', 'person'],
    ['templates', 'default', 'person'],
    ['templates', 'archive', 'person'],
  ]);
  // The rule's input template is recorded as its digest, never as text (it can be withheld from a reader).
  const ruleRow = w.rows("area = 'automations'")[0];
  assert.doesNotMatch(ruleRow.after_json, /Onboarding/);
  assert.match(ruleRow.after_json, /inputTemplateDigest/);
  // K1C-9: the digest is keyed per book, so hashing a guessed template does not confirm it.
  const digest = JSON.parse(ruleRow.after_json).inputTemplateDigest;
  const template = w.fx.deps.store.db.prepare("SELECT action_input FROM automation_rule WHERE workspace_id = ? LIMIT 1").get(w.fx.workspaceId).action_input;
  assert.notEqual(digest, createHash('sha256').update(template).digest('hex'), 'a bare sha256 of the template would let a reader confirm a guess');
  assert.equal(w.fx.deps.store.db.prepare('SELECT COUNT(*) AS n FROM config_ledger_key WHERE workspace_id = ?').get(w.fx.workspaceId).n, 1);
});

test('US-G24.3: config_apply puts every row of the package in ONE change set of source package', () => {
  const w = world();
  const pkg = {
    format: 'till.config',
    formatVersion: 1,
    meta: { id: 'probe_pkg', label: { en: 'Probe', 'de-CH': 'Probe' } },
    layers: { settings: { [WINDOW]: 30 }, forms: { item: { hidden: ['stock'] } }, fields: {}, plugins: [] },
  };
  const preview = okOf(w.person('config_diff', { package: pkg }));
  const applied = okOf(w.person('config_apply', { package: pkg, expectPreviewSha256: preview.previewSha256, idempotencyKey: 'a1' }));
  okOf(w.person('config_apply', { package: pkg, expectPreviewSha256: preview.previewSha256, idempotencyKey: 'a1' }));
  const r = w.rows();
  assert.equal(r.length, 2);
  assert.deepEqual(new Set(r.map((x) => x.change_set)), new Set([applied.changeSet]));
  assert.deepEqual(r.map((x) => [x.seq, x.source, x.source_ref, x.package_name]), [
    [1, 'package', applied.packageSha256, 'probe_pkg'],
    [2, 'package', applied.packageSha256, 'probe_pkg'],
  ]);
});

test('the ledger is append-only: no row is ever updated or deleted', () => {
  const w = world();
  okOf(w.person('settings_set', { key: WINDOW, value: 5, idempotencyKey: 's1' }));
  assert.throws(() => w.fx.deps.store.db.prepare("UPDATE config_change SET after_json = '6'").run(), /append-only/);
  assert.throws(() => w.fx.deps.store.db.prepare('DELETE FROM config_change').run(), /append-only/);
});

// --- config_history ----------------------------------------------------------------------------------------------

test('config_history reads the ledger newest first, by object, area, actor and change set, paged', () => {
  const w = world();
  okOf(w.person('settings_set', { key: WINDOW, value: 5, idempotencyKey: 's1' }));
  okOf(w.person('forms_set', { entityKind: 'item', layout: { hidden: ['stock'] }, idempotencyKey: 'f1' }));
  okOf(w.agent('settings_set', { key: WINDOW, value: 6, idempotencyKey: 's2' }));
  const all = okOf(w.person('config_history', {}));
  assert.deepEqual(all.changes.map((c) => [c.object, c.after, c.seat]), [
    [`settings.${WINDOW}`, 6, 'agent'],
    ['forms.item', all.changes[1].after, 'person'],
    [`settings.${WINDOW}`, 5, 'person'],
  ]);
  assert.equal(okOf(w.person('config_history', { area: 'forms' })).changes.length, 1);
  assert.equal(okOf(w.person('config_history', { object: 'settings.' })).changes.length, 2);
  assert.equal(okOf(w.person('config_history', { actor: 'agent' })).changes.length, 1);
  assert.equal(okOf(w.person('config_history', { changeSet: all.changes[1].changeSet })).changes[0].object, 'forms.item');
  const p1 = okOf(w.person('config_history', { limit: 2 }));
  assert.equal(p1.changes.length, 2);
  const p2 = okOf(w.person('config_history', { limit: 2, before: p1.nextBefore }));
  assert.deepEqual(p2.changes.map((c) => c.id), [all.changes[2].id]);
  assert.equal(p2.nextBefore, null);
  assert.equal(w.person('config_history', { area: 'nope' }).error, 'invalid_input');
});

// --- US-G24.4: the way back --------------------------------------------------------------------------------------

test('US-G24.4: a revert restores through the area writer as a NEW change set, and a revert of the revert is allowed', () => {
  const w = world();
  okOf(w.person('settings_set', { key: WINDOW, value: 9, idempotencyKey: 's0' }));
  okOf(w.person('settings_set', { key: WINDOW, value: 21, idempotencyKey: 's1' }));
  const cs = w.lastSet();
  const historyBefore = w.fx.deps.store.db.prepare('SELECT COUNT(*) AS n FROM workspace_setting_change WHERE workspace_id = ?').get(w.fx.workspaceId).n;
  const res = okOf(w.person('config_revert', { changeSet: cs, idempotencyKey: 'rv1' }));
  assert.equal(res.outcome, 'reverted');
  assert.equal(w.stored(WINDOW), '9');
  assert.notEqual(res.changeSet, cs);
  const inverse = w.rows('change_set = ?', res.changeSet);
  assert.deepEqual(inverse.map((x) => [x.source, x.source_ref, x.before_json, x.after_json]), [['revert', cs, '21', '9']]);
  assert.equal(
    w.fx.deps.store.db.prepare('SELECT COUNT(*) AS n FROM workspace_setting_change WHERE workspace_id = ?').get(w.fx.workspaceId).n,
    historyBefore + 1,
    'the settings history keeps its own row for the revert',
  );
  // Replay: the stored answer, no second row anywhere.
  const n = w.count();
  assert.deepEqual(w.person('config_revert', { changeSet: cs, idempotencyKey: 'rv1' }), res);
  assert.equal(w.count(), n);
  // A second revert of the same set needs no write: the value already holds its before.
  const again = okOf(w.person('config_revert', { changeSet: cs, idempotencyKey: 'rv2' }));
  assert.deepEqual([again.outcome, again.changeSet, again.alreadyRestored.length], ['reverted', null, 1]);
  assert.equal(w.count(), n);
  // The revert of the revert brings 21 back.
  okOf(w.person('config_revert', { changeSet: res.changeSet, idempotencyKey: 'rv3' }));
  assert.equal(w.stored(WINDOW), '21');
});

test('US-G24.4: a package apply is taken back whole: the setting is reset and the form layout removed', () => {
  const w = world();
  const pkg = { format: 'till.config', formatVersion: 1, layers: { settings: { [WINDOW]: 30 }, forms: { item: { hidden: ['stock'] } }, fields: {}, plugins: [] } };
  const preview = okOf(w.person('config_diff', { package: pkg }));
  const applied = okOf(w.person('config_apply', { package: pkg, expectPreviewSha256: preview.previewSha256, idempotencyKey: 'a1' }));
  const res = okOf(w.person('config_revert', { changeSet: applied.changeSet, idempotencyKey: 'rv1' }));
  assert.deepEqual([res.outcome, res.restored.length], ['reverted', 2]);
  assert.equal(w.stored(WINDOW), null);
  assert.equal(w.fx.deps.store.db.prepare('SELECT COUNT(*) AS n FROM form_layout WHERE workspace_id = ?').get(w.fx.workspaceId).n, 0);
  assert.equal(okOf(w.person('config_resolve', { object: WINDOW })).source, 'default');
});

test('US-G24.4: a created field comes back archived, never deleted; its values stay', () => {
  const w = world();
  okOf(w.person('define_field', { entityKind: 'contact', key: 'segment', labelI18n: { 'de-CH': 'Segment', en: 'Segment' }, type: 'text', idempotencyKey: 'd1' }));
  const cs = w.lastSet();
  okOf(w.person('config_revert', { changeSet: cs, idempotencyKey: 'rv1' }));
  const def = w.fx.deps.store.db.prepare("SELECT archived FROM custom_field_def WHERE workspace_id = ? AND key = 'segment'").get(w.fx.workspaceId);
  assert.equal(def.archived, 1);
  // And a changed definition comes back as it was.
  okOf(w.person('define_field', { entityKind: 'contact', key: 'tier', labelI18n: { 'de-CH': 'Stufe', en: 'Tier' }, type: 'text', idempotencyKey: 'd2' }));
  okOf(w.person('define_field', { entityKind: 'contact', key: 'tier', labelI18n: { 'de-CH': 'Kundenstufe', en: 'Tier' }, type: 'text', idempotencyKey: 'd3' }));
  okOf(w.person('config_revert', { changeSet: w.lastSet(), idempotencyKey: 'rv2' }));
  const label = w.fx.deps.store.db.prepare("SELECT label_i18n FROM custom_field_def WHERE workspace_id = ? AND key = 'tier'").get(w.fx.workspaceId).label_i18n;
  assert.equal(JSON.parse(label)['de-CH'], 'Stufe');
});

test('K3b-4: the agent C1 moves 3200 to 3400, a person sets 3410; the agent reverting C1 answers changed_since and 3410 stays', () => {
  const w = world();
  okOf(w.person('settings_set', { key: ACCOUNT, value: '3200', idempotencyKey: 'base' }));
  okOf(w.agent('settings_set', { key: ACCOUNT, value: '3400', idempotencyKey: 'c1' }));
  const c1 = w.lastSet();
  okOf(w.person('settings_set', { key: ACCOUNT, value: '3410', idempotencyKey: 'p1' }));
  const p1 = w.rows().at(-1);
  const n = w.count();
  const res = w.agent('config_revert', { changeSet: c1, idempotencyKey: 'rv-agent' });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'revert_partial');
  assert.deepEqual(res.notRestored.map((x) => [x.cause, x.changeId, x.changedBy, x.changedAt]), [['changed_since', p1.id, 'studio', p1.at]]);
  assert.equal(w.stored(ACCOUNT), '"3410"', '3410 stays');
  assert.equal(w.count(), n, 'a refused revert writes nothing');
  // An agent never overwrites, not even by asking.
  assert.equal(w.agent('config_revert', { changeSet: c1, overwrite: [w.rows('change_set = ?', c1)[0].id], idempotencyKey: 'rv-agent-2' }).error, 'human_only');
  // A person is told the same, and may overwrite it in one further act that names the overwritten change.
  assert.equal(w.person('config_revert', { changeSet: c1, idempotencyKey: 'rv-p0' }).error, 'revert_partial');
  const c1Row = w.rows('change_set = ?', c1)[0];
  const over = okOf(w.person('config_revert', { changeSet: c1, overwrite: [c1Row.id], idempotencyKey: 'rv-p1' }));
  assert.deepEqual(over.restored, [{ rowId: c1Row.id, object: `settings.${ACCOUNT}`, overwrote: p1.id }]);
  assert.equal(w.stored(ACCOUNT), '"3200"');
  assert.equal(w.rows().at(-1).overwrote, p1.id, 'the overwrite is recorded on the new row');
});

test('K3b-2 (round-2 paper critic): ABA, a later change back to the same value still blocks the agent; decided from the ledger', () => {
  const w = world();
  okOf(w.person('settings_set', { key: ACCOUNT, value: '3200', idempotencyKey: 'base' }));
  okOf(w.agent('settings_set', { key: ACCOUNT, value: '3400', idempotencyKey: 'c1' }));
  const c1 = w.lastSet();
  okOf(w.person('settings_set', { key: ACCOUNT, value: '3410', idempotencyKey: 'p1' }));
  okOf(w.person('settings_set', { key: ACCOUNT, value: '3400', idempotencyKey: 'p2' }));
  const p2 = w.rows().at(-1);
  const res = w.agent('config_revert', { changeSet: c1, idempotencyKey: 'rv' });
  assert.equal(res.error, 'revert_partial');
  assert.deepEqual(res.notRestored.map((x) => [x.cause, x.changeId]), [['changed_since', p2.id]]);
  assert.equal(w.stored(ACCOUNT), '"3400"', 'P2 stays');
});

test('US-G24.4: an agent restores a money-path row only through a person (person_only); a person restores it', () => {
  const w = world();
  okOf(w.person('settings_set', { key: ACCOUNT, value: '3200', idempotencyKey: 'base' }));
  okOf(w.person('settings_set', { key: ACCOUNT, value: '3400', idempotencyKey: 'c1' }));
  const c1 = w.lastSet();
  const res = w.agent('config_revert', { changeSet: c1, idempotencyKey: 'rv-a' });
  assert.equal(res.error, 'revert_partial');
  assert.deepEqual(res.notRestored.map((x) => x.cause), ['person_only']);
  assert.equal(w.stored(ACCOUNT), '"3400"');
  okOf(w.person('config_revert', { changeSet: c1, idempotencyKey: 'rv-p' }));
  assert.equal(w.stored(ACCOUNT), '"3200"');
  // A customize-family key an agent may set by hand, it may also take back.
  okOf(w.agent('settings_set', { key: WINDOW, value: 3, idempotencyKey: 'a1' }));
  const a1 = w.lastSet();
  assert.equal(okOf(w.agent('config_revert', { changeSet: a1, idempotencyKey: 'rv-a2' })).outcome, 'reverted');
  assert.equal(w.rows().at(-1).seat, 'agent');
});

test('US-G24.4 and .5: runtime keys and the layers K2 brings are named, never restored', () => {
  const w = world();
  okOf(w.person('settings_set', { key: 'documents.number_start.invoice', value: 500, reason: 'Migration', idempotencyKey: 'n1' }));
  const nRes = w.person('config_revert', { changeSet: w.lastSet(), idempotencyKey: 'rv1' });
  assert.equal(nRes.error, 'revert_partial');
  assert.deepEqual(nRes.notRestored.map((x) => x.cause), ['runtime_key']);
  okOf(w.person('create_saved_view', { entityKind: 'contact', name: 'Alle', columns: ['name'], shared: true, idempotencyKey: 'v1' }));
  const vRes = w.person('config_revert', { changeSet: w.lastSet(), idempotencyKey: 'rv2' });
  assert.equal(vRes.notRestored[0].cause, 'layer_not_in_package');
  assert.ok(vRes.notRestored[0].wayBack.includes('delete_saved_view'));
});

test('US-G24.5: the runtime keys are declared, and each is one a package never carries', () => {
  const runtime = SETTINGS.filter((d) => d.runtime === true).map((d) => d.key).sort();
  assert.deepEqual(runtime, [
    'documents.number_start.credit_note',
    'documents.number_start.invoice',
    'documents.number_start.order',
    'documents.number_start.quote',
    'invoices.bank_account_by_currency',
    'ledger.belegnummer_start',
  ]);
  for (const d of SETTINGS.filter((x) => x.runtime === true)) assert.equal(d.portable, 'book', d.key);
});

test('a partly restorable change set applies what it can in one new set and names the rest', () => {
  const w = world();
  const pkg = { format: 'till.config', formatVersion: 1, layers: { settings: { [WINDOW]: 30 }, forms: { item: { hidden: ['stock'] } }, fields: {}, plugins: [] } };
  const preview = okOf(w.person('config_diff', { package: pkg }));
  const applied = okOf(w.person('config_apply', { package: pkg, expectPreviewSha256: preview.previewSha256, idempotencyKey: 'a1' }));
  okOf(w.person('settings_set', { key: WINDOW, value: 31, idempotencyKey: 's-later' }));
  const res = okOf(w.person('config_revert', { changeSet: applied.changeSet, idempotencyKey: 'rv1' }));
  assert.equal(res.outcome, 'revert_partial');
  assert.deepEqual(res.restored.map((x) => x.object), ['forms.item']);
  assert.deepEqual(res.notRestored.map((x) => [x.object, x.cause]), [[`settings.${WINDOW}`, 'changed_since']]);
  assert.equal(w.stored(WINDOW), '31');
});

// --- §H-TENANT ---------------------------------------------------------------------------------------------------

test('§H-TENANT: another book never sees, resolves from or reverts my change set', () => {
  const w = world();
  okOf(w.person('settings_set', { key: WINDOW, value: 21, idempotencyKey: 's1' }));
  const cs = w.lastSet();
  const other = mintWorkspace({ ...w.fx.deps, actor: 'studio' }, 'Andere GmbH', 'ws-other');
  const there = (name, input) => getAction(name).run({ ...w.fx.deps, actor: 'studio' }, { workspaceId: other.workspaceId, ...input });
  assert.deepEqual(okOf(there('config_history', {})).changes, []);
  assert.equal(okOf(there('config_history', { changeSet: cs })).changes.length, 0);
  const refused = there('config_revert', { changeSet: cs, idempotencyKey: 'steal' });
  assert.equal(refused.error, 'unknown_change_set');
  assert.equal(w.stored(WINDOW), '21');
  assert.equal(okOf(there('config_resolve', { object: WINDOW })).source, 'default');
  assert.equal(w.fx.deps.store.db.prepare('SELECT COUNT(*) AS n FROM config_change WHERE workspace_id = ?').get(other.workspaceId).n, 0);
});

// --- US-G24.1: the resolver --------------------------------------------------------------------------------------

test('US-G24.1: config_resolve answers the value and its layer: default, own, package, profile', () => {
  const w = world();
  const d = okOf(w.person('config_resolve', { object: WINDOW }));
  assert.deepEqual([d.object, d.value, d.source, d.changeSet], [`settings.${WINDOW}`, 14, 'default', null]);
  okOf(w.person('settings_set', { key: WINDOW, value: 7, idempotencyKey: 's1' }));
  const own = okOf(w.person('config_resolve', { object: `settings.${WINDOW}` }));
  assert.deepEqual([own.value, own.source, own.setBy, own.changeSet], [7, 'own', 'studio', w.lastSet()]);
  const pkg = { format: 'till.config', formatVersion: 1, meta: { id: 'probe_pkg', label: { en: 'P', 'de-CH': 'P' } }, layers: { settings: { [WINDOW]: 12 } } };
  const preview = okOf(w.person('config_diff', { package: pkg }));
  okOf(w.person('config_apply', { package: pkg, expectPreviewSha256: preview.previewSha256, idempotencyKey: 'a1' }));
  const fromPkg = okOf(w.person('config_resolve', { object: WINDOW }));
  assert.deepEqual([fromPkg.value, fromPkg.source, fromPkg.packageName], [12, 'package', 'probe_pkg']);
  const team = okOf(w.person('config_standards', {})).standards.find((p) => p.meta?.id === 'team');
  const teamPreview = okOf(w.person('config_diff', { package: team }));
  okOf(w.person('config_apply', { package: team, expectPreviewSha256: teamPreview.previewSha256, idempotencyKey: 'a2' }));
  const key = Object.keys(team.layers.settings)[0];
  const fromProfile = okOf(w.person('config_resolve', { object: key }));
  assert.deepEqual([fromProfile.source, fromProfile.packageName], ['profile', 'team']);
  // A form and a field resolve too; anything else is unknown_config_object.
  assert.equal(okOf(w.person('config_resolve', { object: 'forms.item' })).source, 'default');
  assert.equal(w.person('config_resolve', { object: 'fields.contact.nope' }).error, 'unknown_config_object');
  assert.equal(w.person('config_resolve', { object: 'no.such.key' }).error, 'unknown_config_object');
  assert.equal(w.person('config_resolve', { object: 'views.x' }).error, 'unknown_config_object');
});

test('US-G24.1: a value stored outside the ledger (a system pin) reads as own, attributed to whoever stored it', () => {
  const w = world();
  w.fx.deps.store.db
    .prepare("INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, ?, '3', '2026-01-01T00:00:00.000Z', 'system')")
    .run(w.fx.workspaceId, WINDOW);
  const r = okOf(w.person('config_resolve', { object: WINDOW }));
  assert.deepEqual([r.value, r.source, r.setBy, r.changeSet], [3, 'own', 'system', null]);
});
