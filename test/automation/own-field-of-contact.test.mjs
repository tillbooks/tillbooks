/**
 * G01: a condition on an own field reads the record that has it (the customer of an invoice), or the rule stops and says why.
 *
 * The fault: `custom.<key>` was read on the record of the event only, and a value that was not there counted as "is not".
 * «Kundengruppe ist nicht Stammkunde» on a new invoice therefore fired for a Stammkunde, and the run said ok.
 *
 * Every claim is a run row. All names are invented.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { call, defineRule, workspace } from './support.mjs';
import { CONTACT_ROUTES, contactOf } from '../../dist/core/automation/ownFields.js';

const GROUP = { entityKind: 'contact', key: 'kundengruppe', labelI18n: { 'de-CH': 'Kundengruppe', en: 'Group' }, type: 'select', options: ['Stammkunde', 'Neukunde'] };
let seeds = 0;

function world(field = GROUP) {
  const seed = `own${++seeds}`;
  const w = workspace(seed);
  let n = 0;
  const run = (name, input) => call(w.deps, name, { workspaceId: w.workspaceId, ...input });
  const must = (name, input) => {
    const res = run(name, input);
    assert.equal(res.ok, true, `${name}: ${JSON.stringify(res)}`);
    return res;
  };
  const key = () => `${seed}-${++n}`;
  const fieldId = must('define_field', { ...field, idempotencyKey: key() }).fieldDef.fieldDefId;
  const contact = (name, value) => {
    const id = must('create_contact', { partyRole: 'customer', name, idempotencyKey: key() }).contact.id;
    if (value !== undefined) must('set_field_value', { entityKind: 'contact', entityId: id, fieldKey: field.key, value });
    return id;
  };
  const invoice = (contactId) =>
    must('create_document', { type: 'invoice', contactId, currency: 'CHF', lines: [{ description: 'Beratung', quantityMilli: 1000, unitPriceMinor: 10000 }], idempotencyKey: key() }).document.id;
  const rule = (condition, extra = {}) =>
    defineRule(w.deps, w.workspaceId, { name: `Nachfassen ${n}`, event: 'document.created', tool: 'tasks_create', template: { title: `Nachfassen ${n}`, assigneeUserId: 'studio' }, condition, ...extra }, key());
  const last = () => {
    const [one] = must('list_automation_runs', { limit: 1 }).runs;
    return one === undefined ? null : [one.status, one.errorCode];
  };
  const tasks = () => w.deps.store.db.prepare('SELECT COUNT(*) FROM task WHERE workspace_id = ?').pluck().get(w.workspaceId);
  return { ...w, run, must, key, fieldId, contact, invoice, rule, last, tasks };
}

const is = (op, value, field = 'custom.kundengruppe') => ({ all: [{ field, op, ...(value === undefined ? {} : { value }) }] });
const FIRED = ['ok', null];
const SKIPPED = ['skipped_condition', null];
const stopped = (cause) => ['failed', `condition_${cause}`];

test('«Kundengruppe ist nicht Stammkunde» on a new invoice reads the customer: silent for a Stammkunde, acts for a Neukunde', () => {
  const w = world();
  w.rule(is('ne', 'Stammkunde'));
  w.invoice(w.contact('Stamm Muster AG', 'Stammkunde'));
  assert.deepEqual([w.last(), w.tasks()], [SKIPPED, 0]);
  w.invoice(w.contact('Neu Muster AG', 'Neukunde'));
  assert.deepEqual([w.last(), w.tasks()], [FIRED, 1]);
});

test('a group nobody filled in is empty, which is an answer', () => {
  const w = world();
  const nobody = w.contact('Leer Muster AG');
  for (const [condition, want] of [[is('ne', 'Stammkunde'), FIRED], [is('eq', 'Stammkunde'), SKIPPED], [is('in', ['Stammkunde']), SKIPPED], [is('empty'), FIRED], [is('exists'), SKIPPED]]) {
    const ruleId = w.rule(condition);
    w.invoice(nobody);
    assert.deepEqual(w.last(), want, JSON.stringify(condition));
    w.must('archive_automation_rule', { ruleId });
  }
});

test('a record without a contact: «is» is a plain no, «is not» and «is empty» stop the rule', () => {
  const w = world();
  const done = (link = {}) => {
    const { task } = w.must('tasks_create', { title: 'Anrufen', assigneeUserId: 'studio', idempotencyKey: w.key(), ...link });
    w.must('tasks_complete', { taskId: task.id ?? task.taskId, idempotencyKey: w.key() });
  };
  for (const [condition, want] of [[is('eq', 'Stammkunde'), SKIPPED], [is('exists'), SKIPPED], [is('ne', 'Stammkunde'), stopped('no_contact')], [is('empty'), stopped('no_contact')]]) {
    const ruleId = w.rule(condition, { event: 'task.completed' });
    done();
    assert.deepEqual(w.last(), want, JSON.stringify(condition));
    w.must('archive_automation_rule', { ruleId });
  }
  w.rule(is('ne', 'Stammkunde'), { event: 'task.completed' });
  done({ entityKind: 'contact', entityId: w.contact('Neu Muster AG', 'Neukunde') });
  assert.deepEqual(w.last(), FIRED);
});

test('a choice taken off that customers still hold can still be asked for', () => {
  const w = world();
  w.rule(is('ne', 'Stammkunde'));
  const c = w.contact('Stamm Muster AG', 'Stammkunde');
  w.must('define_field', { ...GROUP, options: ['Neukunde'], idempotencyKey: w.key() });
  w.invoice(c);
  assert.deepEqual(w.last(), SKIPPED);
});

test('in an «all» a known no settles it, in an «any» a known yes; otherwise the unknown one stops the rule', () => {
  const w = world();
  const c = w.contact('Zusammen Muster AG');
  const unknown = is('ne', 'Stammkunde').all[0];
  const type = (value) => ({ field: 'result.document.type', op: 'eq', value });
  const rules = [[{ all: [unknown, type('quote')] }, SKIPPED], [{ all: [type('invoice'), unknown] }, stopped('field_off')], [{ any: [unknown, type('invoice')] }, FIRED], [{ any: [type('quote'), unknown] }, stopped('field_off')]]
    .map(([condition, want]) => [w.rule(condition), want, condition]);
  w.must('archive_field', { fieldDefId: w.fieldId });
  w.invoice(c);
  const runs = w.must('list_automation_runs', {}).runs;
  for (const [ruleId, want, condition] of rules) {
    const run = runs.find((r) => r.ruleId === ruleId);
    assert.deepEqual([run.status, run.errorCode], want, JSON.stringify(condition));
  }
});

test('a field of the invoice itself wins over the customer\'s of the same name, archived too', () => {
  const w = world();
  const onDocument = w.must('define_field', { ...GROUP, entityKind: 'document', idempotencyKey: w.key() }).fieldDef.fieldDefId;
  w.rule(is('eq', 'Stammkunde'));
  w.invoice(w.contact('Eigen Muster AG', 'Stammkunde'));
  assert.deepEqual(w.last(), SKIPPED);
  w.must('archive_field', { fieldDefId: onDocument });
  w.invoice(w.contact('Archiv Muster AG', 'Stammkunde'));
  assert.deepEqual(w.last(), stopped('field_off'));
});

test('every way to a contact names a table and columns that exist, and a merged contact is read as the one it became', () => {
  const w = world();
  const { db } = w.deps.store;
  const ctx = { store: w.deps.store, workspaceId: w.workspaceId };
  for (const [kind, route] of Object.entries(CONTACT_ROUTES)) {
    const cols = db.pragma(`table_info(${route.table})`).map((x) => x.name);
    for (const col of ['id', 'workspace_id', route.column, ...(route.kindColumn ? [route.kindColumn] : [])]) assert.ok(cols.includes(col), `${kind}: ${route.table}.${col}`);
    if (route.via !== undefined) assert.ok(route.via in CONTACT_ROUTES, kind);
  }
  const old = w.contact('Alt Muster AG', 'Neukunde');
  const stays = w.contact('Bleibt Muster AG', 'Stammkunde');
  const doc = w.invoice(old);
  assert.deepEqual(contactOf(ctx, 'document', doc), { contactId: old });
  assert.deepEqual(contactOf({ ...ctx, workspaceId: 'ws_andere' }, 'document', doc), { unknown: 'record_missing' });
  db.prepare('UPDATE contact SET merged_into_id = ? WHERE id = ?').run(stays, old);
  assert.deepEqual(contactOf(ctx, 'document', doc), { contactId: stays });
});

test('a choice nobody ever had, an archived field and one that is gone stop the rule, and the run names the field', () => {
  const w = world();
  w.rule(is('ne', 'Stammkunde'));
  const c = w.contact('Ohne Gruppe AG');
  w.must('define_field', { ...GROUP, options: ['Bestandskunde', 'Neukunde'], idempotencyKey: w.key() });
  w.invoice(c);
  assert.deepEqual(w.last(), stopped('option_missing'));
  w.must('archive_field', { fieldDefId: w.fieldId });
  w.invoice(c);
  assert.deepEqual(w.last(), stopped('field_off'));
  const [run] = w.must('list_automation_runs', { limit: 1 }).runs;
  assert.deepEqual(run.actionInput, { stoppedBy: { field: 'custom.kundengruppe', cause: 'field_off' } });
  w.deps.store.db.prepare('DELETE FROM custom_field_def WHERE workspace_id = ?').run(w.workspaceId);
  w.invoice(c);
  assert.deepEqual([w.last(), w.tasks()], [stopped('field_missing'), 0]);
});

test('a value that does not fit the field stops the rule, for every operator that compares', () => {
  const w = world();
  const c = w.contact('Wert Muster AG', 'Neukunde');
  for (const [condition, cause] of [[is('ne', 5), 'wrong_type'], [is('gt', 5), 'wrong_type'], [is('ne', 'Stammkundin'), 'option_missing'], [is('empty', undefined, 'custom.gibt_es_nicht'), 'field_missing']]) {
    const ruleId = w.rule(condition);
    w.invoice(c);
    assert.deepEqual(w.last(), stopped(cause), JSON.stringify(condition));
    w.must('archive_automation_rule', { ruleId });
  }
});

test('the contact is read with the right of the rule\'s author, never with that of whoever caused the event', () => {
  const w = world();
  const ruleId = w.rule(is('ne', 'Stammkunde'));
  const c = w.contact('Recht Muster AG', 'Neukunde');
  w.must('invite_member', { email: 'own@muster.example', role: 'viewer', idempotencyKey: w.key() });
  w.deps.store.db.prepare("UPDATE automation_rule SET created_by = 'member:niemand' WHERE id = ?").run(ruleId);
  w.invoice(c);
  assert.deepEqual([w.last(), w.tasks()], [stopped('not_readable'), 0]);
});

test('an occurrence that stopped the rule is accounted for: delivered again it says nothing new', () => {
  const w = world();
  w.rule(is('empty'), { event: 'contact.created' });
  w.must('archive_field', { fieldDefId: w.fieldId });
  const send = () => w.must('create_contact', { partyRole: 'customer', name: 'Zweimal Muster AG', idempotencyKey: 'zweimal' });
  send();
  send();
  const runs = w.must('list_automation_runs', {}).runs;
  assert.deepEqual(runs.map((r) => [r.errorCode, r.redeliveries]), [['condition_field_off', 1]]);
});

test('«is one of» with a choice that is gone: a record that holds another one of the list is still answered', () => {
  const w = world();
  w.rule(is('in', ['Stammkunde', 'Neukunde']));
  w.must('define_field', { ...GROUP, options: ['Stammkunde', 'Bestandskunde'], idempotencyKey: w.key() });
  w.invoice(w.contact('Stamm Muster AG', 'Stammkunde'));
  assert.deepEqual(w.last(), FIRED);
  w.invoice(w.contact('Bestand Muster AG', 'Bestandskunde'));
  assert.deepEqual(w.last(), stopped('option_missing'));
});

test('an anonymised contact: what its field held is no longer known, so the rule stops', () => {
  const w = world();
  w.rule(is('ne', 'Stammkunde'), { event: 'task.completed' });
  const contactId = w.contact('Weg Muster AG', 'Neukunde');
  const { task } = w.must('tasks_create', { title: 'Anrufen', assigneeUserId: 'studio', entityKind: 'contact', entityId: contactId, idempotencyKey: w.key() });
  w.must('contacts_anonymise', { contactId, reason: 'Wunsch der Person', idempotencyKey: w.key() });
  w.run('tasks_complete', { taskId: task.id ?? task.taskId, idempotencyKey: w.key() });
  assert.deepEqual(w.last(), stopped('record_missing'));
});
