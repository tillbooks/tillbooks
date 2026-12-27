/**
 * What the company starts with (A16 US-A16.21): a preference may name a workspace setting that holds the start for
 * everybody. The order is the person's own choice, the company's start, the default; and a person who chose keeps it,
 * whatever the company does later, also when they chose exactly what was in force. SYNTHETIC data only.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { PREF_DEFS } from '../../dist/core/customization/prefDefs/index.js';
import { prefRegistry } from '../../dist/core/customization/prefs.js';
import { settingDef } from '../../dist/core/settings/index.js';
import { fixture } from '../api/conformance-contract.mjs';

const KEY = 'open_items.page_layout';
const COMPANY = 'open_items.company.page_layout';
const as = (fx, actor, name, input, workspaceId = fx.workspaceId) => getAction(name).run({ ...fx.deps, actor }, { workspaceId, ...input });
const must = (r) => {
  assert.equal(r.ok, true, JSON.stringify(r));
  return r;
};
const me = (fx, name, input, ws) => as(fx, 'studio', name, input, ws);
const pref = (fx, ws) => must(me(fx, 'prefs_get', { key: KEY }, ws)).pref;
let n = 0;
const company = (fx, value, ws) => must(me(fx, 'settings_set', { key: COMPANY, value, idempotencyKey: `cs-${(n += 1)}` }, ws));

test('Offene Posten: eight choices, the timeline first, each with a company start of the same values', () => {
  const rows = PREF_DEFS.filter((d) => d.area.id === 'open_items');
  assert.deepEqual(
    rows.map((d) => [d.key, d.default, d.schema.values]),
    [
      ['open_items.page_layout', 'timeline', ['timeline', 'worklist', 'account', 'ledger']],
      ['open_items.aging_view', 'tiles', ['tiles', 'bar', 'off']],
      ['open_items.rows_by', 'customer', ['customer', 'invoice']],
      ['open_items.timeline_span', '12_weeks', ['12_weeks', 'all']],
      ['open_items.after_post', 'next', ['next', 'stay']],
      ['open_items.pay_in_row', 'lines', ['lines', 'line', 'form']],
      ['open_items.post_mode', 'once', ['once', 'ask']],
      ['open_items.pay_account', 'last_used', ['last_used', 'ask']],
    ],
  );
  for (const d of rows) {
    assert.equal(d.scope, 'person');
    const s = settingDef(d.companySetting);
    assert.deepEqual([s.schema, s.default, s.dialCapability], [d.schema, d.default, 'customize'], d.key);
  }
  assert.equal(settingDef('open_items.company.post_mode').humanOnly, true);
});

test('nobody chose: the default, then the company\'s start, and the reset gives the choice back to the company', () => {
  const fx = fixture();
  assert.deepEqual([pref(fx).value, pref(fx).default, pref(fx).isDefault, pref(fx).companySetting], ['timeline', 'timeline', true, COMPANY]);
  company(fx, 'account');
  assert.deepEqual([pref(fx).value, pref(fx).default, pref(fx).isDefault], ['account', 'account', true]);
  must(me(fx, 'prefs_set', { key: KEY, value: 'worklist' }));
  assert.deepEqual([pref(fx).value, pref(fx).default, pref(fx).isDefault], ['worklist', 'account', false]);
  company(fx, 'ledger');
  assert.equal(pref(fx).value, 'worklist', 'a person\'s choice does not move with the company');
  must(me(fx, 'prefs_reset', { key: KEY }));
  assert.equal(pref(fx).value, 'ledger');
  assert.equal(must(me(fx, 'prefs_list', { area: 'open_items' })).prefs[0].value, 'ledger', 'the list says the same');
});

test('a person who picks exactly what is in force has chosen: the company\'s next change does not move them', () => {
  const fx = fixture();
  const set = must(me(fx, 'prefs_set', { key: KEY, value: 'timeline' }));
  assert.deepEqual([set.changed, set.isDefault], [true, false]);
  company(fx, 'account');
  assert.equal(pref(fx).value, 'timeline');
  assert.equal(must(me(fx, 'prefs_set', { key: KEY, value: 'timeline' })).changed, false, 'the second time nothing is written');
});

test('H-TENANT: one company\'s start is not another\'s', () => {
  const fx = fixture();
  const other = must(getAction('create_workspace').run({ ...fx.deps, actor: 'studio' }, { name: 'Nachbar AG', idempotencyKey: 'nb' })).workspaceId;
  company(fx, 'account');
  assert.equal(pref(fx).value, 'account');
  assert.equal(pref(fx, other).value, 'timeline');
});

test('a value outside the list is refused on both sides, and the start needs manage_settings', () => {
  const fx = fixture();
  assert.equal(me(fx, 'prefs_set', { key: KEY, value: 'grid' }).error, 'invalid_pref_value');
  assert.equal(me(fx, 'settings_set', { key: COMPANY, value: 'grid', idempotencyKey: 'x' }).ok, false);
  const invited = must(me(fx, 'invite_member', { email: 'leser@beispiel.example', role: 'viewer', idempotencyKey: 'inv' }));
  const reader = fx.deps.store.db.prepare('SELECT actor_id AS a FROM user WHERE email = ?').get('leser@beispiel.example').a;
  must(getAction('accept_invite').run({ ...fx.deps, actor: reader }, { token: invited.token }));
  assert.equal(as(fx, reader, 'settings_set', { key: COMPANY, value: 'account', idempotencyKey: 'y' }).error, 'permission_denied');
  assert.equal(must(as(fx, reader, 'prefs_set', { key: KEY, value: 'worklist' })).changed, true, 'their own view stays theirs');
  assert.equal(pref(fx).value, 'timeline');
});

test('a preference without a company setting works as before: a set to the default stores nothing', () => {
  const fx = fixture();
  assert.equal(must(me(fx, 'prefs_set', { key: 'appearance.density', value: must(me(fx, 'prefs_get', { key: 'appearance.density' })).pref.default })).changed, false);
});

test('a company setting that could hold a value the preference refuses does not load', () => {
  const def = PREF_DEFS.find((d) => d.key === KEY);
  assert.throws(() => prefRegistry([{ ...def, default: 'worklist' }]), /differ/);
  assert.throws(() => prefRegistry([{ ...def, companySetting: 'open_items.company.nope' }]), /differ/);
});
