// @ts-nocheck
/**
 * D196 (owner, after three critic FAILs on a broad reach and a paper critic on the re-cut): THE GRANT
 * APPROVES BANK DECISIONS ONLY. The approvable set is pinned here, so a widening is a deliberate, reviewed
 * edit (one verb at a time, each with its own critic review of its inputs and book-state effects), never a
 * side effect of another change.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { GRANT_APPROVABLE_TOOLS, GRANT_EXCLUDED_DIAL_FAMILIES } from '../../dist/core/agent/decisionGrant.js';
import { DIAL_CAPABILITY_FOR_ACTION } from '../../dist/core/agent/dialMap.js';
import { getAction } from '../../dist/api/registry.js';

test('the approvable set is exactly the reviewed bank decisions', () => {
  assert.deepEqual([...GRANT_APPROVABLE_TOOLS].sort(), ['book_bank_line', 'confirm_match', 'ignore_bank_line', 'set_bank_standard']);
});

test('every approvable verb is a registered, dial-governed write outside the excluded families by name', () => {
  for (const v of GRANT_APPROVABLE_TOOLS) {
    const action = getAction(v);
    assert.ok(action !== undefined && action.kind === 'write', `${v} is a registered write`);
    const family = DIAL_CAPABILITY_FOR_ACTION[v];
    if (family !== undefined) assert.ok(!GRANT_EXCLUDED_DIAL_FAMILIES.has(family), `${v} is not in an excluded family`);
  }
});

test('the verbs the critics found standing stay out', () => {
  for (const v of ['set_settlement_template', 'clear_bank_standard', 'import_bank_statement', 'contacts_merge', 'settings_set', 'set_qr_auto_apply', 'create_automation_rule', 'enable_automation_rule', 'unlock_period', 'reopen_month', 'env_delete', 'set_creditor_bank_profile', 'vat_mark_filed']) {
    assert.ok(!GRANT_APPROVABLE_TOOLS.has(v), v);
  }
});

// D213 R3 (owner, 20.11.2026): the grant's second family. Pinned the same way: a widening of either family is a
// deliberate, reviewed edit here, and the default stays the D196 reach.
test('the grant families are pinned: bank (the default) and settlement, nothing else', async () => {
  const { GRANT_FAMILY_TOOLS, GRANT_FAMILIES_DEFAULT } = await import('../../dist/core/agent/grantFamilies.js');
  const { GRANT_REACHABLE_TOOLS } = await import('../../dist/core/agent/decisionGrant.js');
  assert.deepEqual(Object.keys(GRANT_FAMILY_TOOLS).sort(), ['bank', 'settlement']);
  assert.deepEqual([...GRANT_FAMILIES_DEFAULT], ['bank']);
  assert.deepEqual([...GRANT_FAMILY_TOOLS.bank].sort(), [...GRANT_APPROVABLE_TOOLS].sort(), 'the default reach is D196\'s');
  assert.deepEqual([...GRANT_FAMILY_TOOLS.settlement].sort(), ['import_settlement', 'pull_settlement', 'set_settlement_event_ignored']);
  // D213 P4a re-cut (critic r3): the booking template is a person's click only, under the grant and the owner's word.
  const { DECISION_PERSON_ONLY_TOOLS } = await import('../../dist/core/agent/decisionGrant.js');
  assert.deepEqual([...DECISION_PERSON_ONLY_TOOLS], ['set_settlement_template']);
  for (const v of DECISION_PERSON_ONLY_TOOLS) assert.ok(!GRANT_REACHABLE_TOOLS.has(v), `${v} is in no grant family`);
  for (const v of GRANT_REACHABLE_TOOLS) {
    const action = getAction(v);
    assert.ok(action !== undefined && action.kind === 'write', `${v} is a registered write`);
    assert.notEqual(action.consequenceTag, 'human-only', `${v} is not a person's act`);
    const family = DIAL_CAPABILITY_FOR_ACTION[v];
    if (family !== undefined) assert.ok(!GRANT_EXCLUDED_DIAL_FAMILIES.has(family), `${v} is not in an excluded family`);
  }
  // A person's act stays out of every family.
  for (const v of ['resolve_settlement_event', 'set_settlement_source', 'book_settlement_payout', 'set_settlement_table_mapping']) assert.ok(!GRANT_REACHABLE_TOOLS.has(v), v);
});
