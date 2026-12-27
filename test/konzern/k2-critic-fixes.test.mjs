// A46 K2 code critic fixes (20.12.2026), F2 engine half: `settings_list` lists the company's Konzernkonto keys
// (`group.ic_partner_on_line`, `group.ic_manual_posting`, `group.ic_account_style`) only to a company of a group at
// `intercompany` or deeper, so a book outside a group lists no group key (US-A46.22, D278). The keys stay readable
// by name. Every company is invented.
//
// Mutant proven 20.12.2026: the filter forced open (`inGroup` always true) reds the outside and the view bites.
import test from 'node:test';
import assert from 'node:assert/strict';

import { call } from './fixture.mjs';
import { k2World, setDepth, STUDIO } from './k2-fixture.mjs';

const GROUP_KEYS = ['group.ic_account_style', 'group.ic_duplicate_check', 'group.ic_manual_posting', 'group.ic_mirror', 'group.ic_partner_on_line'];
const groupKeysIn = (answer) => answer.settings.map((s) => s.key).filter((k) => k.startsWith('group.')).sort();

test('F2: settings_list names no group key outside a group or below intercompany, and the four inside', () => {
  const w = k2World({ n: 3, members: 2, depth: 'view', key: 'f2' });
  // The company outside the group.
  const outside = call(STUDIO(w.deps), 'settings_list', { workspaceId: w.S });
  assert.equal(outside.ok, true, JSON.stringify(outside).slice(0, 300));
  assert.deepEqual(groupKeysIn(outside), []);
  assert.equal(outside.unanswered.some((k) => k.startsWith('group.')), false);
  assert.equal(/Konzern/.test(JSON.stringify(outside.settings)), false);
  // A member at view: still none (the keys belong to intercompany, US-A46.1).
  assert.deepEqual(groupKeysIn(call(STUDIO(w.deps), 'settings_list', { workspaceId: w.P })), []);
  // At intercompany: the four keys.
  setDepth(w.deps, w.g, 'intercompany', 'f2-ic');
  assert.deepEqual(groupKeysIn(call(STUDIO(w.deps), 'settings_list', { workspaceId: w.P })), GROUP_KEYS);
  // Readable by name everywhere: settings_get answers outside the group too.
  const byName = call(STUDIO(w.deps), 'settings_get', { workspaceId: w.S, key: 'group.ic_manual_posting' });
  assert.equal(byName.ok, true, JSON.stringify(byName));
});
