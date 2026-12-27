// @ts-nocheck
/**
 * G23 US-G23.16 / US-G23.18 with D284 point 4, D287 point 3 and point 5 (owner, 17.12.2026): THE PROFILES.
 * `einzelperson` is the registry defaults (today); `team`, `gruppe` («Mehrere Firmen») and `grossbetrieb` are
 * standard packages a person applies. Asserted for every value of `agent.money_release` and of the other keys this
 * branch adds: the default is `einzelperson`, each profile carries its value, and applying `team` closes the agent's
 * money paths in a real book. Synthetic book, invented names.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { settingDef } from '../../dist/core/settings/registry.js';
import { PROFILE_IDS, PROFILE_SETTINGS, PROFILE_PACKAGES, PROFILE_LABELS, profileSettings } from '../../dist/core/customization/package/profiles.js';
import { STANDARD_PACKAGES } from '../../dist/core/customization/package/standards.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

test('every profile key is live, every value fits, and einzelperson is exactly the registry default', () => {
  for (const [key, values] of Object.entries(PROFILE_SETTINGS)) {
    const def = settingDef(key);
    assert.ok(def !== undefined, `${key} is live`);
    assert.equal(values.einzelperson, def.default, `${key}: einzelperson is today (the default)`);
    for (const id of PROFILE_IDS) {
      if (def.schema.type === 'enum') assert.ok(def.schema.values.includes(values[id]), `${key} in ${id}: ${values[id]}`);
    }
  }
});

test('agent.money_release: allowed in einzelperson, person_only from team on; so are the other keys of D281 and D284', () => {
  assert.deepEqual(PROFILE_SETTINGS['agent.money_release'], { einzelperson: 'allowed', team: 'person_only', gruppe: 'person_only', grossbetrieb: 'person_only' });
  assert.deepEqual(PROFILE_SETTINGS['access.control_settings_owner'], { einzelperson: 'as_built', team: 'manage_settings', gruppe: 'manage_settings', grossbetrieb: 'manage_settings' });
  assert.deepEqual(PROFILE_SETTINGS['purchasing.approve_by_other'], { einzelperson: 'off', team: 'other_person', gruppe: 'other_person', grossbetrieb: 'other_person' });
  assert.deepEqual(PROFILE_SETTINGS['payroll.run_release_by_other'], { einzelperson: 'off', team: 'on', gruppe: 'on', grossbetrieb: 'on' }, 'loh-run-release: the net-pay run waits for a second person from Team on');
  assert.deepEqual(Object.keys(profileSettings('einzelperson')), [], 'einzelperson changes nothing');
});

test('the three packaged profiles come first in config_standards, «Gruppe» shown as «Mehrere Firmen»', () => {
  assert.deepEqual(STANDARD_PACKAGES.slice(0, 3).map((p) => p.meta.id), ['team', 'gruppe', 'grossbetrieb']);
  assert.equal(PROFILE_LABELS.gruppe['de-CH'], 'Mehrere Firmen');
  for (const p of PROFILE_PACKAGES) assert.equal(p.layers.settings['agent.money_release'], 'person_only', p.meta.id);
  assert.equal(PROFILE_PACKAGES.find((p) => p.meta.id === 'gruppe').layers.settings['access.api_token_max_days'], 90);
  assert.equal(PROFILE_PACKAGES.find((p) => p.meta.id === 'team').layers.settings['access.api_token_max_days'], undefined, 'team keeps the default');
});

test('applying team in a fresh book closes the agent money release and sets the four eyes', () => {
  const deps = freshDeps();
  deps.actor = 'studio';
  const { workspaceId } = mintWorkspace(deps, 'Profil Beispiel GmbH', 'prof-ws');
  const call = (name, input) => getAction(name).run(deps, { workspaceId, ...input });
  const team = call('config_standards', {}).standards.find((s) => s.meta.id === 'team');
  const diff = call('config_diff', { package: team });
  assert.equal(diff.ok, true, JSON.stringify(diff));
  const applied = call('config_apply', { package: team, expectPreviewSha256: diff.previewSha256, idempotencyKey: 'prof-apply' });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  const value = (key) => getAction('settings_get').run(deps, { workspaceId, key }).setting.value;
  assert.equal(value('agent.money_release'), 'person_only');
  assert.equal(value('access.control_settings_owner'), 'manage_settings');
  assert.equal(value('purchasing.approve_by_other'), 'other_person');
  assert.equal(value('creditor_payments.release_by_other'), 'on');
  // Each key stays overridable one by one: a process admin opens the money release again.
  assert.equal(call('settings_set', { key: 'agent.money_release', value: 'allowed', idempotencyKey: 'prof-open' }).ok, true);
  assert.equal(value('agent.money_release'), 'allowed');
});
