/**
 * K0 fix-field-options (configuration benchmark, finding F4): `defineField` on an existing select or multiselect
 * field overwrote its `options` with whatever the call carried, checking only a type change against stored values.
 * A configuration package or an agent could drop an option that records still hold: the value stayed in the value
 * table, the field no longer knew it, and nothing said so.
 *
 * Now an option that leaves the list while a stored value holds it is RETIRED, not deleted: it moves to the field's
 * `retiredOptions`, the records keep and show their value, and no new value may pick it. An option no record holds
 * is simply dropped, as before; naming a retired option again brings it back. A field with nothing retired answers
 * exactly as before (no `retiredOptions` key). Synthetic data only, every name invented.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { call } from './support.mjs';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const ok = (res, label) => {
  assert.equal(res.ok, true, `${label}: ${JSON.stringify(res)}`);
  return res;
};

function world(seed) {
  const deps = freshDeps();
  deps.actor = 'studio';
  const { workspaceId } = mintWorkspace(deps, 'Feld AG', `${seed}-ws`);
  const contact = (name) => ok(call(deps, 'create_contact', { workspaceId, partyRole: 'customer', name, idempotencyKey: `${seed}-${name}` }), 'contact').contact.id;
  const define = (type, options, key = 'segment', n = 0) =>
    call(deps, 'define_field', { workspaceId, entityKind: 'contact', key, labelI18n: { 'de-CH': 'Segment', en: 'Segment' }, type, options, idempotencyKey: `${seed}-def-${key}-${n}` });
  const set = (entityId, value, n) => call(deps, 'set_field_value', { workspaceId, entityKind: 'contact', entityId, fieldKey: 'segment', value, idempotencyKey: `${seed}-set-${n}` });
  const stored = (entityId) => {
    const row = deps.store.db
      .prepare("SELECT v.value FROM custom_field_value v JOIN custom_field_def d ON d.id = v.field_def_id WHERE d.workspace_id = ? AND d.key = 'segment' AND v.entity_id = ?")
      .get(workspaceId, entityId);
    return row === undefined ? undefined : JSON.parse(row.value);
  };
  return { deps, workspaceId, contact, define, set, stored };
}

test('select: dropping an option a record holds retires it; the record keeps its value; no new value may pick it', () => {
  const w = world('fr1');
  ok(w.define('select', ['gross', 'mittel', 'klein'], 'segment', 1), 'define');
  const a = w.contact('Alpha AG');
  const b = w.contact('Beta AG');
  ok(w.set(a, 'mittel', 1), 'set a');

  const redefined = ok(w.define('select', ['gross', 'klein'], 'segment', 2), 'redefine');
  assert.deepEqual(redefined.fieldDef.options, ['gross', 'klein']);
  assert.deepEqual(redefined.fieldDef.retiredOptions, ['mittel'], 'the option in use is retired, not lost');
  assert.equal(w.stored(a), 'mittel', 'the record keeps its value');

  const listed = ok(call(w.deps, 'list_field_defs', { workspaceId: w.workspaceId, entityKind: 'contact' }), 'list');
  assert.deepEqual(listed.fieldDefs.find((d) => d.key === 'segment').retiredOptions, ['mittel']);

  const refused = w.set(b, 'mittel', 2);
  assert.equal(refused.ok, false, 'a retired option is not offered for a new value');
  assert.equal(refused.error, 'invalid_value');
  ok(w.set(a, 'mittel', 3), 'the record that holds it may keep it');
});

test('multiselect: the retired option stays on the record that holds it, and that record may keep it on save', () => {
  const w = world('fr2');
  ok(w.define('multiselect', ['rot', 'grün', 'blau'], 'segment', 1), 'define');
  const a = w.contact('Alpha AG');
  ok(w.set(a, ['rot', 'blau'], 1), 'set');
  const redefined = ok(w.define('multiselect', ['rot', 'grün'], 'segment', 2), 'redefine');
  assert.deepEqual(redefined.fieldDef.retiredOptions, ['blau']);
  assert.deepEqual(w.stored(a), ['rot', 'blau']);
  ok(w.set(a, ['rot', 'blau'], 2), 'saving the record unchanged');
  ok(w.set(a, ['grün', 'blau'], 3), 'changing the other choices, keeping the retired one');
  const b = w.contact('Beta AG');
  assert.equal(w.set(b, ['blau'], 4).error, 'invalid_value');
});

test('an option no record holds is dropped as before, and naming a retired option again brings it back', () => {
  const w = world('fr3');
  ok(w.define('select', ['gross', 'mittel', 'klein'], 'segment', 1), 'define');
  const a = w.contact('Alpha AG');
  ok(w.set(a, 'mittel', 1), 'set');
  const dropped = ok(w.define('select', ['gross', 'mittel'], 'segment', 2), 'drop unused');
  assert.deepEqual(dropped.fieldDef.options, ['gross', 'mittel']);
  assert.equal('retiredOptions' in dropped.fieldDef, false, 'nothing retired: the answer is the one it always was');

  ok(w.define('select', ['gross'], 'segment', 3), 'retire mittel');
  const back = ok(w.define('select', ['gross', 'mittel'], 'segment', 4), 'bring it back');
  assert.deepEqual(back.fieldDef.options, ['gross', 'mittel']);
  assert.equal('retiredOptions' in back.fieldDef, false);
  const b = w.contact('Beta AG');
  ok(w.set(b, 'mittel', 2), 'pickable again');
});

test('a retired option leaves the list once no record holds it any more (the next define drops it)', () => {
  const w = world('fr4');
  ok(w.define('select', ['gross', 'mittel'], 'segment', 1), 'define');
  const a = w.contact('Alpha AG');
  ok(w.set(a, 'mittel', 1), 'set');
  ok(w.define('select', ['gross'], 'segment', 2), 'retire');
  ok(w.set(a, 'gross', 2), 'the record moves on');
  const again = ok(w.define('select', ['gross'], 'segment', 3), 'redefine');
  assert.equal('retiredOptions' in again.fieldDef, false);
});

test('K0 critic L4: a package that drops an option a record holds is previewed as a retirement, and applying it retires it', () => {
  const w = world('fr-pkg');
  ok(w.define('select', ['gross', 'mittel', 'klein'], 'segment', 1), 'define');
  const a = w.contact('Paket AG');
  ok(w.set(a, 'mittel', 1), 'set a');
  const pkg = {
    format: 'till.config',
    formatVersion: 1,
    layers: { fields: { contact: { segment: { labelI18n: { 'de-CH': 'Segment', en: 'Segment' }, type: 'select', options: ['gross'], required: false, sort: 0 } } } },
  };
  const diff = ok(call(w.deps, 'config_diff', { workspaceId: w.workspaceId, package: pkg }), 'config_diff');
  const item = diff.items.find((i) => i.path === 'fields.contact.segment');
  assert.ok(item !== undefined, JSON.stringify(diff.items));
  assert.deepEqual(item.retiresOptions, ['mittel'], 'the preview names the retirement (klein is held by nobody and is simply dropped)');
  assert.match(item.words['de-CH'], /stillgelegt/);
  assert.match(item.words.en, /retired/);

  ok(call(w.deps, 'config_apply', { workspaceId: w.workspaceId, package: pkg, expectPreviewSha256: diff.previewSha256, idempotencyKey: 'fr-pkg-apply' }), 'config_apply');
  const def = ok(call(w.deps, 'list_field_defs', { workspaceId: w.workspaceId, entityKind: 'contact' }), 'list').fieldDefs.find((d) => d.key === 'segment');
  assert.deepEqual(def.options, ['gross']);
  assert.deepEqual(def.retiredOptions, ['mittel']);
  assert.equal(w.stored(a), 'mittel', 'the record keeps its value through the package');
});
