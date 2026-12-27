/**
 * A rule that can never work is refused when it is saved or switched on, by name; one that can is saved as before.
 * And the built-in VAT rule has nothing to do in a book without a VAT method: no failed run each day.
 *
 * Invented people in invented towns.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { handleRest } from '../../dist/api/rest.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

function book() {
  const deps = { ...freshDeps(), actor: 'studio' };
  const { workspaceId } = mintWorkspace(deps);
  const call = (verb, input) => handleRest(verb, { workspaceId, ...input }, deps).body;
  const must = (verb, input) => {
    const body = call(verb, input);
    assert.equal(body.ok, true, `${verb}: ${JSON.stringify(body)}`);
    return body;
  };
  let n = 0;
  const save = (event, tool, inputTemplate, condition = null) => call('create_automation_rule', { name: `Regel ${(n += 1)}`, trigger: { event }, condition, action: { tool, inputTemplate } });
  return { deps, workspaceId, call, must, save };
}

const TAG = { contactId: '{{result.contact.id}}', segments: ['neu'] };
const where = (field, op = 'eq', value = 'x') => ({ all: [{ field, op, value }] });

test('an action without an input its verb requires is refused by name, and nothing is saved', () => {
  const { save, must } = book();
  const refused = save('contact.created', 'contacts_tag', { segments: ['neu'] });
  assert.deepEqual([refused.ok, refused.error, refused.tool, refused.missing], [false, 'action_input_missing', 'contacts_tag', ['contactId']]);
  assert.deepEqual(save('contact.created', 'contacts_tag', { contactId: null, segments: ['neu'] }).missing, ['contactId']);
  assert.equal(must('list_automation_rules', {}).rules.some((r) => r.name.startsWith('Regel ')), false);
  // The company and the key come from the run, so nobody has to write them.
  assert.equal(save('contact.created', 'contacts_tag', TAG).ok, true);
});

test('a condition on a field the event or the record cannot have is refused; one it can have is taken', () => {
  const { save, must } = book();
  must('define_field', { entityKind: 'contact', key: 'branche', labelI18n: { 'de-CH': 'Branche', en: 'Trade' }, type: 'text' });
  for (const [field, reason] of [['input.nichtda', 'no_such_field'], ['name', 'no_such_field'], ['custom.nichtda', 'no_own_field']]) {
    const refused = save('contact.created', 'contacts_tag', TAG, where(field));
    assert.deepEqual([refused.error, refused.reason, refused.field], ['invalid_condition', reason, field]);
  }
  for (const field of ['input.name', 'result.contact.name', 'custom.branche']) assert.equal(save('contact.created', 'contacts_tag', TAG, where(field)).ok, true, field);
  const daily = { templateId: 'month_close' };
  assert.equal(save('schedule.daily', 'checklist_start', daily, where('input.name')).reason, 'no_such_field');
  assert.equal(save('schedule.daily', 'checklist_start', daily, where('custom.branche')).reason, 'no_own_field');
  assert.equal(save('schedule.daily', 'checklist_start', daily, where('schedule.dueAt', 'exists')).ok, true);
});

test('a change is judged as a new rule is; a rule from before the check can be renamed and switched off, not switched on', () => {
  const { deps, save, call, must } = book();
  const { ruleId } = save('contact.created', 'contacts_tag', TAG).rule;
  assert.equal(call('update_automation_rule', { ruleId, patch: { action: { inputTemplate: {} } } }).error, 'action_input_missing');
  deps.store.db.prepare("UPDATE automation_rule SET action_input = '{}' WHERE id = ?").run(ruleId);
  must('update_automation_rule', { ruleId, patch: { name: 'Alte Regel' } });
  must('disable_automation_rule', { ruleId });
  assert.deepEqual(call('enable_automation_rule', { ruleId }).missing, ['contactId']);
  must('update_automation_rule', { ruleId, patch: { action: { inputTemplate: TAG } } });
  must('enable_automation_rule', { ruleId });
});

test('in a book without a VAT method the built-in VAT rule leaves no failed run; started by hand it still says why not', () => {
  const { call, must } = book();
  must('run_due_automations', {});
  const runs = must('list_automation_runs', {}).runs;
  assert.deepEqual(runs.filter((r) => r.status === 'failed').map((r) => r.errorCode), []);
  assert.equal(call('checklist_start', { templateId: 'vat_period', idempotencyKey: 'hand' }).error, 'needs_vat_config');
});

test('a rule that works is taken: what holds on a field that is never there, and an «any» with one clause that can', () => {
  const { save } = book();
  const name = { field: 'input.name', op: 'contains', value: 'AG' };
  const dead = { field: 'input.nichtda', op: 'exists' };
  for (const condition of [
    { any: [dead, name] },
    { any: [{ field: 'custom.weg', op: 'eq', value: 1 }, name] },
    { all: [{ field: 'input.nichtda', op: 'ne', value: 'CH' }] },
    { all: [{ field: 'input.nichtda', op: 'empty' }] },
    { all: [{ field: 'custom.weg', op: 'empty' }, name] },
  ]) {
    const saved = save('contact.created', 'contacts_tag', TAG, condition);
    assert.equal(saved.ok, true, JSON.stringify([condition, saved]));
  }
  assert.equal(save('contact.created', 'contacts_tag', TAG, { all: [name, dead] }).field, 'input.nichtda');
  assert.equal(save('contact.created', 'contacts_tag', TAG, { any: [dead, { ...dead, field: 'foo.bar' }] }).error, 'invalid_condition');
  assert.equal(save('document.status_changed', 'contacts_tag', { ...TAG, contactId: 'c' }, { all: [{ field: 'foo.bar', op: 'exists' }] }).error, 'invalid_condition');
  assert.equal(save('document.status_changed', 'contacts_tag', { ...TAG, contactId: 'c' }, { all: [{ field: 'change.to', op: 'eq', value: 'sent' }] }).ok, true);
});

test('a comparison with null does not hold on a field that is never there: there is nothing, and nothing is not null', () => {
  const { save } = book();
  for (const [op, value] of [['eq', null], ['in', [null, 'CH']]]) assert.equal(save('contact.created', 'contacts_tag', TAG, where('input.nichtda', op, value)).reason, 'no_such_field', op);
  assert.equal(save('contact.created', 'contacts_tag', TAG, where('input.nichtda', 'ne', null)).ok, true);
});

test('two places side by side are missing only when neither can be there', () => {
  const { save } = book();
  assert.deepEqual(save('contact.created', 'contacts_tag', { ...TAG, contactId: '{{foo.bar}}{{input.nichtda}}' }).missing, ['contactId']);
  assert.equal(save('contact.created', 'contacts_tag', { ...TAG, contactId: '{{foo.bar}}{{result.contact.id}}' }).ok, true);
  assert.equal(save('contact.created', 'contacts_tag', { ...TAG, contactId: 'c-{{foo.bar}}' }).ok, true);
});

test('a required input that cannot be there is missing: empty, or taken from where nothing is; one a verb judges itself is left to it', () => {
  const { save } = book();
  for (const contactId of ['', '{{foo.bar}}', '{{input.nichtda}}', '{{custom.branche}}']) assert.deepEqual(save('contact.created', 'contacts_tag', { ...TAG, contactId }).missing, ['contactId'], contactId);
  assert.deepEqual(save('schedule.daily', 'contacts_tag', { ...TAG, contactId: '{{input.contactId}}' }).missing, ['contactId']);
  assert.equal(save('contact.created', 'contacts_tag', { ...TAG, segments: ['{{foo.bar}}'] }).ok, true);
  assert.equal(save('contact.created', 'time_project_rate_basis_set', { projectId: 'p', basis: null }).ok, true);
});
