// G23 (D230), U5: THE COMPATIBILITY CORPUS RUNS IN THE GATE. Every corpus member (minimal, everything
// customized, an older build's package, each standard package, one package per earlier formatVersion) is
// applied to a fresh workspace by a person and exported again: no refusal, the export equals the member after its
// normalisation, and every value reads back. The guards make the corpus grow with the product: a new portable key,
// form, field type or retirement reds a test here until the author adds it.
//
// SYNTHETIC BY CONSTRUCTION: every corpus file and standard package is invented from scratch.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

import { getAction } from '../../dist/api/registry.js';
import { SETTINGS, RETIRED_SETTINGS, RETIRED_VALUES, settingDef } from '../../dist/core/settings/index.js';
import { FIELD_TYPES } from '../../dist/core/customization/fields.js';
import { FORM_DEFS } from '../../dist/core/customization/forms/defs.js';
import { CURRENT_FORMAT_VERSION, normalisePackage, portableSettingKeys } from '../../dist/core/customization/package/package.js';
import { canonicalize } from '../../dist/core/customization/package/canonical.js';
import { STANDARD_PACKAGES } from '../../dist/core/customization/package/standards.js';
import { fixture as conformanceFixture } from '../api/conformance-contract.mjs';
import { unpinLegacyIssue } from '../fixtures/s1a-legacy-pin.mjs';

/** Verkauf S1a (D232): this suite asserts a FRESH workspace's settings, so the shared world's U3 pin is undone. */
function fixture() {
  const fx = conformanceFixture();
  unpinLegacyIssue(fx.deps.store.db, fx.workspaceId);
  return fx;
}

const DIR = new URL('./config-corpus/', import.meta.url);
const corpusFile = (name) => JSON.parse(readFileSync(new URL(name, DIR), 'utf8'));
const MEMBERS = [
  ...readdirSync(DIR).filter((f) => f.endsWith('.json')).sort().map((f) => ({ name: f, pkg: corpusFile(f) })),
  ...STANDARD_PACKAGES.map((p) => ({ name: `standard:${p.meta.id}`, pkg: p })),
];

/** The member's layers as this build reads them (format upgraded, retirements mapped, non-portable dropped). */
function normalisedLayers(pkg) {
  const read = normalisePackage(pkg);
  assert.ok('normalised' in read, JSON.stringify(read));
  const n = read.normalised;
  const fields = {};
  for (const [kind, m] of n.fields) fields[kind] = Object.fromEntries(m);
  return canonicalize({ settings: Object.fromEntries(n.settings), forms: Object.fromEntries(n.forms), fields });
}

for (const { name, pkg } of MEMBERS) {
  test(`corpus ${name}: applies to a fresh workspace, exports the same, reads every value back`, () => {
    const fx = fixture();
    fx.deps.actor = 'studio';
    const diff = fx.call('config_diff', { package: pkg });
    assert.equal(diff.ok, true, JSON.stringify(diff));
    assert.deepEqual(diff.refusals, [], `${name} must apply without a refusal`);
    const applied = fx.call('config_apply', { package: pkg, expectPreviewSha256: diff.previewSha256, idempotencyKey: `corpus-${name}` });
    assert.equal(applied.ok, true, JSON.stringify(applied).slice(0, 500));
    const exported = fx.call('config_export', {}).package.layers;
    const want = normalisedLayers(pkg);
    assert.deepEqual(canonicalize({ settings: exported.settings, forms: exported.forms, fields: exported.fields }), want);
    for (const [key, value] of Object.entries(want.settings)) {
      assert.equal(fx.call('settings_get', { key }).setting.value, value, `${name}: ${key} reads back`);
    }
    for (const [kind, layout] of Object.entries(want.forms)) {
      const form = fx.call('forms_get', { entityKind: kind }).form;
      assert.deepEqual(form.workspace.layout, layout, `${name}: the ${kind} form reads back`);
    }
    for (const [kind, defs] of Object.entries(want.fields)) {
      const listed = fx.call('list_field_defs', { entityKind: kind }).fieldDefs.map((d) => d.key).sort();
      assert.deepEqual(listed, Object.keys(defs).sort(), `${name}: the ${kind} fields read back`);
    }
    // A second preview has nothing to apply.
    assert.equal(fx.call('config_diff', { package: pkg }).items.length, 0);
  });
}

test('guard: everything.json names every portable key, each off its default, every form and every field type', () => {
  const pkg = corpusFile('everything.json');
  const keys = Object.keys(pkg.layers.settings).sort();
  assert.deepEqual(keys, portableSettingKeys().sort(), 'a new portable key goes into everything.json with an off-default value');
  for (const key of keys) assert.notEqual(pkg.layers.settings[key], settingDef(key).default, `${key} is off its default`);
  assert.deepEqual(Object.keys(pkg.layers.forms).sort(), FORM_DEFS.map((d) => d.entityKind).sort(), 'every form is customized');
  for (const def of FORM_DEFS) {
    const layout = pkg.layers.forms[def.entityKind];
    const fields = def.groups.flatMap((g) => g.fields.map((f) => ({ ...f, group: g.key })));
    for (const f of fields.filter((x) => x.prefill !== undefined)) assert.ok(f.key in layout.prefill, `${def.entityKind}.${f.key} is prefilled`);
    for (const f of fields.filter((x) => x.requirable)) {
      assert.ok(layout.required.includes(f.key) || layout.hidden.includes(f.group), `${def.entityKind}.${f.key} is required or its group hidden`);
    }
  }
  const types = Object.values(pkg.layers.fields.item).map((d) => d.type).sort();
  assert.deepEqual(types, [...FIELD_TYPES].sort(), 'one custom field per G00 field type');
});

test('guard: retired.json names every retirement; one package per earlier formatVersion; standards carry no protected key', () => {
  const retired = corpusFile('retired.json').layers.settings;
  for (const r of RETIRED_SETTINGS) assert.ok(r.key in retired, `retired.json names ${r.key}`);
  for (const v of RETIRED_VALUES) assert.equal(retired[v.key], v.value, `retired.json names ${v.key}=${String(v.value)}`);
  for (const def of FORM_DEFS) for (const old of [...Object.keys(def.retiredGroups), ...Object.keys(def.retiredFields)]) {
    assert.ok(JSON.stringify(corpusFile('retired.json').layers.forms ?? {}).includes(old), `retired.json names the retired ${def.entityKind} member ${old}`);
  }
  for (let v = 1; v < CURRENT_FORMAT_VERSION; v += 1) {
    assert.ok(readdirSync(DIR).includes(`format-v${v}.json`), `the corpus keeps a package of format ${v}`);
  }
  // US-G23.18 (D278 decision 2): the profiles `team`, `gruppe` and `grossbetrieb` may carry human-only keys
  // (`config_apply` is person only and the preview marks each one); every other standard keeps the full guard.
  const PROFILES = new Set(['team', 'gruppe', 'grossbetrieb']);
  for (const p of STANDARD_PACKAGES) {
    for (const key of Object.keys(p.layers.settings ?? {})) {
      const def = settingDef(key);
      const humanOnlyAllowed = PROFILES.has(p.meta.id);
      assert.ok(def !== undefined && (humanOnlyAllowed || def.humanOnly !== true) && def.askFirst !== true && def.portable === undefined, `standard ${p.meta.id}: ${key} is portable and not human-only`);
    }
  }
  assert.ok(SETTINGS.length > portableSettingKeys().length, 'some keys are not portable');
});
