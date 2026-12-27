// G23 (D230), THE CONFIGURATION PACKAGE: export is canonical and carries only portable configuration; the diff
// is pure and names what it would change, refuse, drop or keep; the apply is person only, previewed, all or
// nothing, idempotent and an overlay; an old package keeps importing; the agent gets per-item calls; the upgrade
// check reads an incoming manifest.
//
// SYNTHETIC BY CONSTRUCTION: the fixture workspaces and every value here are invented.

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { buildManifest } from '../../dist/core/customization/package/manifest.js';
import { fixture as conformanceFixture } from '../api/conformance-contract.mjs';
import { unpinLegacyIssue } from '../fixtures/s1a-legacy-pin.mjs';

/** Verkauf S1a (D232): this suite asserts a FRESH workspace's settings, so the shared world's U3 pin is undone. */
function fixture() {
  const fx = conformanceFixture();
  unpinLegacyIssue(fx.deps.store.db, fx.workspaceId);
  return fx;
}
import { mintWorkspace } from '../api/support.mjs';

const as = (fx, actor, name, input, workspaceId = fx.workspaceId) => getAction(name).run({ ...fx.deps, actor }, { workspaceId, ...input });
const person = (fx, name, input, ws) => as(fx, 'studio', name, input, ws);
const count = (fx, sql, ...args) => fx.deps.store.db.prepare(sql).get(...args).n;
const pkgOf = (layers) => ({ format: 'till.config', formatVersion: 1, layers });

function customize(fx) {
  person(fx, 'settings_set', { key: 'checklists.attention_window_days', value: 30, idempotencyKey: 'c1' });
  person(fx, 'settings_set', { key: 'payroll.month_guard', value: 'warn', idempotencyKey: 'c2' });
  person(fx, 'settings_set', { key: 'secrets.allow_env', value: 'on', idempotencyKey: 'c3' });
  person(fx, 'forms_set', { entityKind: 'item', layout: { hidden: ['stock'], required: ['sku'] }, idempotencyKey: 'c4' });
  person(fx, 'define_field', { entityKind: 'item', key: 'farbe', labelI18n: { 'de-CH': 'Farbe', en: 'Colour' }, type: 'select', options: ['rot', 'blau'], idempotencyKey: 'c5' });
}

test('export: canonical, deterministic, only portable configuration, never a computer key or a draft field', () => {
  const fx = fixture();
  customize(fx);
  as(fx, 'agent', 'define_field', { entityKind: 'item', key: 'entwurf', labelI18n: { 'de-CH': 'Entwurf', en: 'Draft' }, type: 'text', idempotencyKey: 'c6' });
  const one = person(fx, 'config_export', {});
  const two = person(fx, 'config_export', {});
  assert.equal(one.ok, true);
  assert.equal(JSON.stringify(one.package), JSON.stringify(two.package));
  assert.equal(one.packageSha256, two.packageSha256);
  assert.deepEqual(Object.keys(one.package.layers.settings), ['checklists.attention_window_days', 'payroll.month_guard'], 'secrets.allow_env describes this computer');
  assert.deepEqual(Object.keys(one.package.layers.fields.item), ['farbe'], 'the agent\'s draft field is not configuration yet');
  assert.deepEqual(one.package.layers.forms.item.hidden, ['stock']);
});

test('round trip: a workspace\'s export applies to a fresh one and exports the same', () => {
  const fx = fixture();
  customize(fx);
  const exported = person(fx, 'config_export', {}).package;
  const fresh = unpinLegacyIssue(fx.deps.store.db, mintWorkspace(fx.deps, 'Neu GmbH', 'ws-new').workspaceId);
  const diff = person(fx, 'config_diff', { package: exported }, fresh);
  assert.deepEqual(diff.refusals, []);
  assert.deepEqual(diff.items.map((i) => [i.path, i.change]), [
    ['settings.checklists.attention_window_days', 'add'],
    ['settings.payroll.month_guard', 'add'],
    ['forms.item', 'add'],
    ['fields.item.farbe', 'add'],
  ]);
  assert.equal(diff.items.find((i) => i.path === 'settings.payroll.month_guard').moneyPath, true);
  const applied = person(fx, 'config_apply', { package: exported, expectPreviewSha256: diff.previewSha256, idempotencyKey: 'a1' }, fresh);
  assert.equal(applied.ok, true, JSON.stringify(applied));
  assert.equal(applied.applied, 4);
  const again = person(fx, 'config_export', {}, fresh).package;
  assert.equal(JSON.stringify(again.layers), JSON.stringify(exported.layers));
  // Each item has its own history row naming the package; one apply-log row and one audit row.
  assert.equal(count(fx, "SELECT COUNT(*) AS n FROM workspace_setting_change WHERE workspace_id = ? AND capability = 'config_apply' AND reason LIKE 'package %'", fresh), 2);
  assert.equal(count(fx, "SELECT COUNT(*) AS n FROM form_layout_change WHERE workspace_id = ? AND via = 'package'", fresh), 1);
  assert.equal(count(fx, 'SELECT COUNT(*) AS n FROM config_apply_log WHERE workspace_id = ?', fresh), 1);
  assert.equal(count(fx, "SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ? AND entity_id LIKE 'config_package:%'", fresh), 1);
});

test('idempotent: the second apply has nothing to apply; a replay answers the stored result; an old digest is stale', () => {
  const fx = fixture();
  const pkg = pkgOf({ settings: { 'checklists.attention_window_days': 20 } });
  const d1 = person(fx, 'config_diff', { package: pkg });
  const a1 = person(fx, 'config_apply', { package: pkg, expectPreviewSha256: d1.previewSha256, idempotencyKey: 'i1' });
  assert.equal(a1.applied, 1);
  assert.deepEqual(person(fx, 'config_apply', { package: pkg, expectPreviewSha256: d1.previewSha256, idempotencyKey: 'i1' }), a1);
  const stale = person(fx, 'config_apply', { package: pkg, expectPreviewSha256: d1.previewSha256, idempotencyKey: 'i2' });
  assert.equal(stale.error, 'preview_stale');
  const d2 = person(fx, 'config_diff', { package: pkg });
  assert.equal(d2.items.length, 0);
  assert.equal(d2.same, 1);
  const a2 = person(fx, 'config_apply', { package: pkg, expectPreviewSha256: d2.previewSha256, idempotencyKey: 'i3' });
  assert.equal(a2.applied, 0);
  assert.equal(count(fx, 'SELECT COUNT(*) AS n FROM config_apply_log WHERE workspace_id = ?', fx.workspaceId), 1, 'an empty apply writes no log row');
});

test('all or nothing: one refused item refuses the whole package and writes nothing', () => {
  const fx = fixture();
  const pkg = pkgOf({
    settings: { 'checklists.attention_window_days': 20, 'payroll.month_guard': 'sometimes' },
    forms: { item: { hidden: ['stock'] } },
  });
  const d = person(fx, 'config_diff', { package: pkg });
  assert.deepEqual(d.refusals.map((r) => [r.path, r.code]), [['settings.payroll.month_guard', 'invalid_setting_value']]);
  const a = person(fx, 'config_apply', { package: pkg, expectPreviewSha256: d.previewSha256, idempotencyKey: 'n1' });
  assert.equal(a.error, 'package_refused');
  assert.equal(count(fx, 'SELECT COUNT(*) AS n FROM workspace_setting WHERE workspace_id = ?', fx.workspaceId), 0);
  assert.equal(count(fx, 'SELECT COUNT(*) AS n FROM form_layout WHERE workspace_id = ?', fx.workspaceId), 0);
  assert.equal(count(fx, "SELECT COUNT(*) AS n FROM idempotency WHERE workspace_id = ? AND key = 'n1'", fx.workspaceId), 0, 'a refusal is never memoised');
  // A typo in a value, an unknown key, a form member that does not exist, an archived field: each refuses.
  person(fx, 'define_field', { entityKind: 'item', key: 'alt', labelI18n: { 'de-CH': 'Alt', en: 'Old' }, type: 'text', idempotencyKey: 'n2' });
  const fieldId = person(fx, 'list_field_defs', { entityKind: 'item' }).fieldDefs[0].fieldDefId;
  person(fx, 'archive_field', { fieldDefId: fieldId });
  const bad = person(fx, 'config_diff', {
    package: pkgOf({
      settings: { 'no.such_key': 1 },
      forms: { item: { hidden: ['nope'] } },
      fields: { item: { alt: { labelI18n: { 'de-CH': 'Alt', en: 'Old' }, type: 'text', required: false, sort: 0 } } },
    }),
  });
  assert.deepEqual(bad.refusals.map((r) => r.code).sort(), ['field_archived', 'unknown_form_member', 'unknown_setting']);
});

test('overlay and pin: what the package does not name stays; a value equal to the default becomes a pin', () => {
  const fx = fixture();
  person(fx, 'settings_set', { key: 'attention.tasks_due_days', value: 3, idempotencyKey: 'o1' });
  const pkg = pkgOf({ settings: { 'checklists.attention_window_days': 14 } });
  const d = person(fx, 'config_diff', { package: pkg });
  assert.deepEqual(d.items.map((i) => [i.path, i.change]), [['settings.checklists.attention_window_days', 'pin']]);
  assert.equal(d.kept, 1);
  person(fx, 'config_apply', { package: pkg, expectPreviewSha256: d.previewSha256, idempotencyKey: 'o2' });
  assert.equal(count(fx, "SELECT COUNT(*) AS n FROM workspace_setting WHERE workspace_id = ? AND key = 'checklists.attention_window_days'", fx.workspaceId), 1, 'pinned');
  assert.equal(person(fx, 'settings_get', { key: 'attention.tasks_due_days' }).setting.value, 3, 'kept');
});

test('an old package keeps importing: a retired key is listed, a computer or book key is not applied, the rest applies', () => {
  const fx = fixture();
  const pkg = pkgOf({ settings: { 'payroll.nonregular_reason': 'required', 'secrets.allow_env': 'on', 'ledger.belegnummer_prefix': 'TB-', 'audit.ask_reason': 'optional' } });
  const d = person(fx, 'config_diff', { package: pkg });
  assert.deepEqual(d.refusals, []);
  assert.deepEqual(d.retired, [{ path: 'settings.payroll.nonregular_reason', successor: null }]);
  assert.deepEqual(d.notApplied.map((n) => [n.path, n.why]).sort(), [['settings.ledger.belegnummer_prefix', 'book'], ['settings.secrets.allow_env', 'computer']]);
  assert.deepEqual(d.items.map((i) => i.path), ['settings.audit.ask_reason']);
  const a = person(fx, 'config_apply', { package: pkg, expectPreviewSha256: d.previewSha256, idempotencyKey: 'r1' });
  assert.equal(a.applied, 1);
  assert.equal(count(fx, "SELECT COUNT(*) AS n FROM journal_entry_number WHERE workspace_id = ?", fx.workspaceId), 0, 'nothing numbered');
  assert.equal(person(fx, 'settings_get', { key: 'payroll.nonregular_reason' }).error, 'retired_setting');
  assert.equal(person(fx, 'config_diff', { package: { format: 'till.config', formatVersion: 3, layers: {} } }).error, 'package_too_new');
  assert.equal(person(fx, 'config_diff', { package: { format: 'other', formatVersion: 1, layers: {} } }).error, 'invalid_package');
});

test('person only: the agent seat is refused human_only and gets the per-item calls instead', () => {
  const fx = fixture();
  const pkg = pkgOf({ settings: { 'payroll.month_guard': 'warn', 'agent.reject_reason': 'required' }, forms: { item: { required: ['sku'] } } });
  const d = as(fx, 'agent', 'config_diff', { package: pkg });
  assert.deepEqual(d.refusals, [], 'a capability or seat check follows each call\'s own route, never a package refusal');
  assert.deepEqual(d.calls.map((c) => c.tool), ['settings_set', 'settings_set', 'forms_set']);
  assert.equal(d.calls.find((c) => c.args.key === 'agent.reject_reason').route.en, 'a Vorschlag a person approves');
  assert.equal(d.calls.find((c) => c.args.key === 'payroll.month_guard').route.en, 'by your post dial');
  const a = as(fx, 'agent', 'config_apply', { package: pkg, expectPreviewSha256: d.previewSha256, idempotencyKey: 'ag1' });
  assert.equal(a.error, 'human_only');
  assert.equal(a.reason, 'person_only');
  assert.equal(count(fx, 'SELECT COUNT(*) AS n FROM workspace_setting WHERE workspace_id = ?', fx.workspaceId), 0);
  assert.equal(as(fx, 'system', 'config_apply', { package: pkg, expectPreviewSha256: d.previewSha256, idempotencyKey: 'ag2' }).error, 'human_only');
});

test('base mode compares two packages and lists what only the base names as removed', () => {
  const fx = fixture();
  const base = pkgOf({ settings: { 'audit.ask_reason': 'optional', 'checklists.attention_window_days': 20 } });
  const next = pkgOf({ settings: { 'checklists.attention_window_days': 30 } });
  const d = person(fx, 'config_diff', { package: next, base });
  assert.deepEqual(d.items.map((i) => [i.path, i.change, i.from, i.to]), [['settings.checklists.attention_window_days', 'change', 20, 30]]);
  assert.deepEqual(d.removed, [{ path: 'settings.audit.ask_reason' }]);
});

test('standards, manifest and the upgrade check', () => {
  const fx = fixture();
  const standards = person(fx, 'config_standards', {}).standards;
  assert.deepEqual(standards.map((s) => s.meta.id), ['team', 'gruppe', 'grossbetrieb', 'freelancer', 'gmbh_stock', 'treuhand_client', 'betriebsart_dienstleistung', 'betriebsart_handel', 'betriebsart_gastronomie', 'betriebsart_handwerk_bau', 'betriebsart_verein', 'betriebsart_alle']);
  const manifest = person(fx, 'config_manifest', {}).manifest;
  assert.equal(manifest.formatVersion, 2);
  assert.equal(manifest.settings.find((s) => s.key === 'ledger.belegnummer_mode').portable, 'book');
  // The incoming build moves a followed money default and a followed view default, and retires an overridden key.
  person(fx, 'settings_set', { key: 'attention.tasks_due_days', value: 3, idempotencyKey: 'u1' });
  person(fx, 'forms_set', { entityKind: 'item', layout: { hidden: ['stock'] }, idempotencyKey: 'u2' });
  const incoming = buildManifest();
  incoming.settings = incoming.settings
    .filter((s) => s.key !== 'attention.tasks_due_days')
    .map((s) => (s.key === 'payroll.month_guard' ? { ...s, default: 'warn' } : s.key === 'releases.whats_new_versions' ? { ...s, default: 5 } : s));
  incoming.retiredSettings = [...incoming.retiredSettings, { key: 'attention.tasks_due_days', successor: null }];
  incoming.forms = incoming.forms.map((f) => ({ ...f, groups: f.groups.filter((g) => g.key !== 'stock') }));
  const check = person(fx, 'config_upgrade_check', { manifest: incoming });
  const byPath = Object.fromEntries(check.findings.map((f) => [f.path, f]));
  assert.equal(byPath['settings.attention.tasks_due_days'].kind, 'retired_override');
  assert.equal(byPath['settings.payroll.month_guard'].words['de-CH'].includes('bleibt bei deinem bisherigen Wert'), true, 'U3');
  assert.equal(byPath['settings.releases.whats_new_versions'].words.en.includes('new default 5'), true);
  assert.equal(byPath['forms.item.stock'].kind, 'form_member');
  // REST twin.
  const rest = handleRest('config_manifest', { workspaceId: fx.workspaceId }, { ...fx.deps, actor: 'studio' });
  assert.equal(rest.status, 200);
});
