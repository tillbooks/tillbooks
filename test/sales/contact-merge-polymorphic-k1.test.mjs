// K1 round 2b (US-C00.8, US-C00.9): the POLYMORPHIC contact references the coverage guard now finds, each
// held by behaviour on the real verbs. A merge moves the duplicate's vendor Skonto default, tasks, custom
// field values and linked files to the survivor (a clash keeps the survivor's, named); an erasure redacts
// the person's name in the contact's tasks, custom field values, notifications and Hausbuch notes.
//
// SYNTHETIC BY CONSTRUCTION: invented names, the published SIX sample IBAN.

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const SAMPLE_IBAN = 'CH9300762011623852957';

function world(seed) {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps, 'Polymorph GmbH', `${seed}-ws`);
  const call = (name, input) => getAction(name).run({ ...deps, actor: 'studio' }, { workspaceId, ...input });
  const must = (name, input) => {
    const r = call(name, input);
    assert.equal(r.ok, true, `${name}: ${JSON.stringify(r)}`);
    return r;
  };
  const row = (sql, ...p) => deps.store.db.prepare(sql).get(workspaceId, ...p);
  return { deps, workspaceId, call, must, row };
}

const vendor = (w, name, key) => w.must('create_contact', { partyRole: 'vendor', kind: 'person', name, email: `${key}@example.ch`, idempotencyKey: key }).contact.id;

test('merge: the duplicate\'s vendor Skonto default moves when the survivor has none', () => {
  const w = world('sk1');
  const dup = vendor(w, 'Skonto Doppel', 'sk1-dup');
  const keep = vendor(w, 'Skonto Bleibt', 'sk1-keep');
  w.must('liquidity_skonto_set', { vendorId: dup, rateBp: 200, days: 10, idempotencyKey: 'sk1-t' });
  const merged = w.must('contacts_merge', { sourceId: dup, targetId: keep, idempotencyKey: 'sk1-m' }).merged;
  assert.equal(merged.repointed['skonto_term.scope_id'], 1);
  assert.deepEqual(merged.skontoTermsNotMoved, []);
  assert.equal(w.row("SELECT rate_bp AS r FROM skonto_term WHERE workspace_id = ? AND scope_kind = 'vendor' AND scope_id = ?", keep).r, 200, 'the reproduction: the default stayed on the tombstone');
});

test('merge: when both have a Skonto default, the survivor keeps its own and the duplicate\'s is named', () => {
  const w = world('sk2');
  const dup = vendor(w, 'Skonto Doppel', 'sk2-dup');
  const keep = vendor(w, 'Skonto Bleibt', 'sk2-keep');
  w.must('liquidity_skonto_set', { vendorId: dup, rateBp: 200, days: 10, idempotencyKey: 'sk2-t1' });
  w.must('liquidity_skonto_set', { vendorId: keep, rateBp: 300, days: 20, idempotencyKey: 'sk2-t2' });
  const merged = w.must('contacts_merge', { sourceId: dup, targetId: keep, idempotencyKey: 'sk2-m' }).merged;
  assert.equal(merged.repointed['skonto_term.scope_id'], 0);
  assert.equal(merged.skontoTermsNotMoved.length, 1);
  assert.equal(w.row("SELECT rate_bp AS r FROM skonto_term WHERE workspace_id = ? AND scope_kind = 'vendor' AND scope_id = ?", keep).r, 300);
});

test('merge: a task on the duplicate follows it; a task on another kind with the same id does not move', () => {
  const w = world('tk');
  const dup = vendor(w, 'Aufgabe Doppel', 'tk-dup');
  const keep = vendor(w, 'Aufgabe Bleibt', 'tk-keep');
  const task = w.must('tasks_create', { title: 'Offerte nachfassen', assigneeUserId: 'studio', entityKind: 'contact', entityId: dup, idempotencyKey: 'tk-t' });
  const taskId = task.taskId;
  // A row of ANOTHER kind that happens to carry the duplicate's id: the kind predicate keeps it in place.
  const other = w.must('tasks_create', { title: 'Artikel prüfen', assigneeUserId: 'studio', entityKind: 'contact', entityId: dup, idempotencyKey: 'tk-o' }).taskId;
  w.deps.store.db.prepare("UPDATE task SET entity_kind = 'item' WHERE workspace_id = ? AND id = ?").run(w.workspaceId, other);
  const merged = w.must('contacts_merge', { sourceId: dup, targetId: keep, idempotencyKey: 'tk-m' }).merged;
  assert.equal(merged.repointed['task.entity_id'], 1);
  assert.equal(w.row('SELECT entity_id AS e FROM task WHERE workspace_id = ? AND id = ?', taskId).e, keep, 'the reproduction: the task stayed on the tombstone');
  assert.equal(w.row('SELECT entity_id AS e FROM task WHERE workspace_id = ? AND id = ?', other).e, dup, 'another kind is never touched');
});

test('merge: a custom field value moves; a field both carry keeps the survivor\'s value, named', () => {
  const w = world('cf');
  const dup = vendor(w, 'Feld Doppel', 'cf-dup');
  const keep = vendor(w, 'Feld Bleibt', 'cf-keep');
  const def = (key) => {
    const d = w.must('define_field', { entityKind: 'contact', key, labelI18n: { 'de-CH': key, en: key }, type: 'text', idempotencyKey: `cf-${key}` });
    const id = d.fieldDef?.id;
    if (id !== undefined) w.call('confirm_field', { fieldDefId: id, idempotencyKey: `cf-c-${key}` });
  };
  def('kundennr');
  def('branche');
  w.must('set_field_value', { entityKind: 'contact', entityId: dup, fieldKey: 'kundennr', value: 'K-1', idempotencyKey: 'cf-v1' });
  w.must('set_field_value', { entityKind: 'contact', entityId: dup, fieldKey: 'branche', value: 'Druck', idempotencyKey: 'cf-v2' });
  w.must('set_field_value', { entityKind: 'contact', entityId: keep, fieldKey: 'branche', value: 'Verlag', idempotencyKey: 'cf-v3' });
  const merged = w.must('contacts_merge', { sourceId: dup, targetId: keep, idempotencyKey: 'cf-m' }).merged;
  assert.equal(merged.repointed['custom_field_value.entity_id'], 1);
  assert.equal(merged.customFieldsNotMoved.length, 1);
  const values = w.must('list_field_values', { entityKind: 'contact', entityId: keep });
  const byKey = Object.fromEntries(values.values.map((v) => [v.key, v.value]));
  assert.equal(byKey.kundennr, 'K-1', 'the reproduction: the value stayed on the tombstone');
  assert.equal(byKey.branche, 'Verlag', 'the survivor keeps its own value');
});

test('merge: a file linked to the duplicate follows it (E00 repointFileLinks, now called)', () => {
  const w = world('fl');
  const dup = vendor(w, 'Datei Doppel', 'fl-dup');
  const keep = vendor(w, 'Datei Bleibt', 'fl-keep');
  const file = w.must('files_upload', { contentBase64: Buffer.from('Vertrag, erfunden').toString('base64'), mime: 'text/plain', filename: 'vertrag.txt', title: 'Vertrag', idempotencyKey: 'fl-u' }).file.id;
  w.must('files_link', { fileId: file, entityKind: 'contact', entityId: dup, idempotencyKey: 'fl-l' });
  const merged = w.must('contacts_merge', { sourceId: dup, targetId: keep, idempotencyKey: 'fl-m' }).merged;
  assert.equal(merged.repointed['stored_file.entity_id'], 1);
  assert.equal(w.row('SELECT entity_id AS e FROM stored_file WHERE workspace_id = ? AND id = ?', file).e, keep);
});

test('erasure: the person\'s name leaves the contact\'s tasks, custom field values, notifications and Hausbuch notes', () => {
  const w = world('er');
  const v = vendor(w, 'Erfunden Polymorph', 'er-v');
  w.must('set_creditor_bank_profile', { vendorId: v, iban: SAMPLE_IBAN, idempotencyKey: 'er-cbp' });
  const task = w.must('tasks_create', { title: 'Erfunden Polymorph anrufen', notes: 'erfunden polymorph will zurückgerufen werden', assigneeUserId: 'studio', entityKind: 'contact', entityId: v, idempotencyKey: 'er-t' });
  const taskId = task.taskId;
  const d = w.must('define_field', { entityKind: 'contact', key: 'ansprechperson', labelI18n: { 'de-CH': 'Ansprechperson', en: 'Contact person' }, type: 'text', idempotencyKey: 'er-f' });
  const fieldId = d.fieldDef?.id;
  if (fieldId !== undefined) w.call('confirm_field', { fieldDefId: fieldId, idempotencyKey: 'er-fc' });
  w.must('set_field_value', { entityKind: 'contact', entityId: v, fieldKey: 'ansprechperson', value: 'Erfunden Polymorph selbst', idempotencyKey: 'er-fv' });
  w.must('hausbuch_note_set', { text: 'Erfunden Polymorph zahlt immer bar', scope: { kind: 'counterparty', ref: SAMPLE_IBAN }, idempotencyKey: 'er-n' });
  w.deps.store.db
    .prepare(
      `INSERT INTO inbox_item (id, workspace_id, user_id, event, entity_kind, entity_id, summary_i18n_key, summary_params, created_at)
       VALUES ('inb-1', ?, 'studio', 'contact.created', 'contact', ?, 'inbox.contact_created', ?, '2026-07-01T00:00:00.000Z')`,
    )
    .run(w.workspaceId, v, JSON.stringify({ name: 'Erfunden Polymorph' }));

  const erased = w.must('contacts_anonymise', { contactId: v, idempotencyKey: 'er-e' });
  assert.equal(erased.textsRedacted.tasks, 1);
  assert.equal(erased.textsRedacted.customFieldValuesDeleted, 1, 'owner decision: the contact\'s custom field values are deleted wholesale');
  assert.equal(erased.textsRedacted.notifications, 1);
  assert.equal(erased.textsRedacted.hausbuchNotes, 1);
  const leaks = (table, column) =>
    w.deps.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ? AND (lower(${column}) LIKE '%erfunden polymorph%' OR ${column} LIKE ?)`).get(w.workspaceId, `%${SAMPLE_IBAN}%`).n;
  assert.equal(leaks('task', 'title'), 0);
  assert.equal(leaks('task', 'notes'), 0, 'case-insensitive');
  assert.equal(leaks('custom_field_value', 'value'), 0);
  assert.equal(leaks('inbox_item', 'summary_params'), 0);
  assert.equal(leaks('hausbuch_note', 'text'), 0);
  assert.equal(leaks('hausbuch_note', 'scope_ref'), 0, 'the bank key carried the IBAN');
  assert.equal(w.row('SELECT entity_id AS e FROM task WHERE workspace_id = ? AND id = ?', taskId).e, v, 'the task itself stays (work item of the book)');
  // The note changed through its own history row and an audit row (code critic r2 finding 2).
  const changes = w.deps.store.db.prepare("SELECT kind, old_text, new_text FROM hausbuch_note_change WHERE workspace_id = ? ORDER BY at, rowid").all(w.workspaceId);
  assert.equal(changes.at(-1).kind, 'update');
  assert.equal(changes.at(-1).old_text, null, 'the erased text is never copied into a new row');
  assert.ok(!changes.at(-1).new_text.includes('Polymorph'));
  assert.ok(w.deps.store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ? AND entity_kind = 'hausbuch_note' AND action = 'update'").get(w.workspaceId).n >= 1);
  // The append-only note history is retained and named, not silently kept.
  const history = erased.retained.find((r) => r.table === 'hausbuch_note_change');
  assert.ok(history !== undefined && history.rows >= 1, JSON.stringify(erased.retained));
});
