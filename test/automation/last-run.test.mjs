/**
 * «Zuletzt»: when a rule last acted, whatever started it.
 *
 * `last_fired_at` is the schedule's bookmark and only the tick writes it, so a rule started by an event read «Noch
 * nie» after a hundred runs. `lastRun` is read from the run log; the bookmark keeps its meaning.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { call, defineRule, runRows, workspace } from './support.mjs';

const rule = (deps, workspaceId, ruleId) => call(deps, 'get_automation_rule', { workspaceId, ruleId }).rule;
const contact = (deps, workspaceId, key, name = 'Muster Holz AG') =>
  assert.equal(call(deps, 'create_contact', { workspaceId, partyRole: 'customer', name, idempotencyKey: key }).ok, true);

test('a rule started by an event shows its last run, with how it ended', () => {
  const { deps, workspaceId } = workspace('last-event');
  const ruleId = defineRule(deps, workspaceId, { name: 'Neue taggen', event: 'contact.created', tool: 'contacts_tag', template: { contactId: 'gibt-es-nicht', segments: ['neu'] } }, 'last-event-rule');
  assert.equal(rule(deps, workspaceId, ruleId).lastRun, null, 'before the first run there is nothing to show');

  contact(deps, workspaceId, 'last-event-c1');
  const [run] = runRows(deps, workspaceId);
  assert.equal(run.status, 'failed');
  assert.equal(run.error_code, 'not_found', "the target's own code: the contact, not the rule");

  const startedAt = deps.store.db.prepare('SELECT started_at FROM automation_run WHERE rule_id = ?').get(ruleId).started_at;
  assert.deepEqual(rule(deps, workspaceId, ruleId).lastRun, { at: startedAt, status: 'failed' });
  assert.deepEqual(call(deps, 'list_automation_rules', { workspaceId }).rules.find((r) => r.ruleId === ruleId).lastRun, { at: startedAt, status: 'failed' });
  assert.equal(rule(deps, workspaceId, ruleId).lastFiredAt, null, 'the schedule bookmark is not touched by an event');
});

test('an occurrence whose condition was false is not a run of the rule', () => {
  const { deps, workspaceId } = workspace('last-skip');
  const ruleId = defineRule(
    deps,
    workspaceId,
    { name: 'Nie', event: 'contact.created', tool: 'contacts_tag', template: { contactId: '{{result.contact.id}}', segments: ['neu'] }, condition: { all: [{ field: 'input.name', op: 'eq', value: 'Andere AG' }] } },
    'last-skip-rule',
  );
  contact(deps, workspaceId, 'last-skip-c1');
  assert.equal(runRows(deps, workspaceId)[0].status, 'skipped_condition');
  assert.equal(rule(deps, workspaceId, ruleId).lastRun, null);
});

test('the last run is read inside the tenant', () => {
  const { deps, workspaceId } = workspace('last-tenant');
  const ruleId = defineRule(deps, workspaceId, { name: 'Neue taggen', event: 'contact.created', tool: 'contacts_tag', template: { contactId: 'x', segments: ['neu'] } }, 'last-tenant-rule');
  contact(deps, workspaceId, 'last-tenant-c1');
  const other = call(deps, 'create_workspace', { name: 'Zweite Muster GmbH', legalForm: 'gmbh', idempotencyKey: 'last-tenant-ws2' });
  assert.equal(other.ok, true, JSON.stringify(other));
  assert.equal(call(deps, 'get_automation_rule', { workspaceId: other.workspaceId, ruleId }).error, 'not_found');
});
