/**
 * `open_items_followup` (A16 US-A16.15): one note on a customer who owes money, with a day to come back to them.
 *
 * It is a task of E03, so nothing new stores it; what is asserted is that it stays ONE note, that another person's task is
 * never touched, that an undo brings back exactly what was there, and that a key writes once. SYNTHETIC throughout.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { customerBalance, setFollowUp } from '../../dist/core/debtors/index.js';
import { completeTask, createTask, listTasks } from '../../dist/core/tasks/index.js';
import { mergeContacts } from '../../dist/core/sales/index.js';
import { setup, addCustomer, secondWorkspace } from './support.mjs';

const must = (r, what) => {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r)}`);
  return r;
};
let n = 0;
const set = (ctx, customerId, input) => must(setFollowUp(ctx, { customerId, idempotencyKey: `k-${(n += 1)}`, ...input }), 'followup');
const read = (ctx, customerId) => {
  const f = must(customerBalance(ctx, { customerId }), 'balance').followUp;
  return f === null ? null : { note: f.note, followUpOn: f.followUpOn };
};
const tasks = (t, workspaceId = t.workspaceId) => t.store.db.prepare('SELECT id, title, due_at, status, topic, entity_id FROM task WHERE workspace_id = ? ORDER BY id').all(workspaceId);

test('the note is a task on the contact with its day, and the customer reads it back', () => {
  const t = setup();
  assert.equal(read(t.ctx, t.customerId), null);
  const res = set(t.ctx, t.customerId, { note: '  Zahlt nach dem\nUmbau ', followUpOn: '2026-08-03' });
  assert.deepEqual(res.previous, { note: null, followUpOn: null });
  assert.equal(res.changed, true);
  assert.deepEqual(read(t.ctx, t.customerId), { note: 'Zahlt nach dem Umbau', followUpOn: '2026-08-03' });
  const listed = must(listTasks(t.ctx, { entityKind: 'contact', entityId: t.customerId }), 'tasks').tasks;
  assert.equal(listed.length, 1);
  assert.equal(listed[0].title, 'Zahlt nach dem Umbau');
  assert.equal(listed[0].dueAt, '2026-08-03');
  assert.equal('topic' in listed[0], false, 'the mark is the engine\'s own');
});

test('each field is stored on its own; the second write changes the same task', () => {
  const t = setup();
  set(t.ctx, t.customerId, { note: 'Anrufen' });
  set(t.ctx, t.customerId, { followUpOn: '2026-08-03' });
  assert.deepEqual(read(t.ctx, t.customerId), { note: 'Anrufen', followUpOn: '2026-08-03' });
  set(t.ctx, t.customerId, { note: null });
  assert.deepEqual(read(t.ctx, t.customerId), { note: null, followUpOn: '2026-08-03' });
  assert.equal(tasks(t).length, 1);
  assert.match(tasks(t)[0].title, /^Nachfassen: Muster AG$/, 'a day without a note still has a title in Aufgaben');
  // A person who writes exactly TILL's own word keeps it.
  set(t.ctx, t.customerId, { note: 'Nachfassen' });
  assert.equal(read(t.ctx, t.customerId).note, 'Nachfassen');
});

test('undo: previous written back restores the note, also after it was emptied', () => {
  const t = setup();
  set(t.ctx, t.customerId, { note: 'Anrufen', followUpOn: '2026-08-03' });
  const gone = set(t.ctx, t.customerId, { note: '', followUpOn: '' });
  assert.equal(read(t.ctx, t.customerId), null);
  assert.equal(tasks(t)[0].status, 'cancelled');
  set(t.ctx, t.customerId, gone.previous);
  assert.deepEqual(read(t.ctx, t.customerId), { note: 'Anrufen', followUpOn: '2026-08-03' });
});

test('one key writes once, and the same values write nothing', () => {
  const t = setup();
  const once = { customerId: t.customerId, note: 'Anrufen', idempotencyKey: 'same' };
  assert.deepEqual(must(setFollowUp(t.ctx, once), 'first'), must(setFollowUp(t.ctx, once), 'again'));
  assert.equal(tasks(t).length, 1);
  const audits = () => t.store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ? AND entity_kind = 'task'").get(t.workspaceId).n;
  const before = audits();
  assert.equal(set(t.ctx, t.customerId, { note: 'Anrufen' }).changed, false);
  assert.equal(audits(), before);
});

test('another task on the same customer is never read, changed or cancelled', () => {
  const t = setup();
  must(createTask(t.ctx, { title: 'Vertrag erneuern', assigneeUserId: 'user_1', dueAt: '2026-09-01', entityKind: 'contact', entityId: t.customerId }), 'task');
  assert.equal(read(t.ctx, t.customerId), null);
  set(t.ctx, t.customerId, { note: 'Anrufen' });
  set(t.ctx, t.customerId, { note: null });
  assert.deepEqual(tasks(t).map((x) => [x.title, x.status]), [['Vertrag erneuern', 'open'], ['Anrufen', 'cancelled']]);
});

test('done in Aufgaben, the note leaves the customer; the next note is a new task', () => {
  const t = setup();
  const { followUp } = set(t.ctx, t.customerId, { note: 'Anrufen' });
  must(completeTask(t.ctx, { taskId: followUp.taskId }), 'complete');
  assert.equal(read(t.ctx, t.customerId), null);
  set(t.ctx, t.customerId, { note: 'Nochmals anrufen' });
  assert.equal(tasks(t).length, 2);
});

test('refusals: no field, a wrong day, a long note, an unknown customer', () => {
  const t = setup();
  const refuse = (input) => setFollowUp(t.ctx, { customerId: t.customerId, idempotencyKey: `r-${(n += 1)}`, ...input });
  assert.equal(refuse({}).field, 'note');
  assert.equal(refuse({ followUpOn: '03.08.2026' }).field, 'followUpOn');
  assert.equal(refuse({ followUpOn: '2026-02-31' }).field, 'followUpOn');
  assert.equal(refuse({ note: 'x'.repeat(501) }).field, 'note');
  assert.equal(refuse({ note: 7 }).field, 'note');
  assert.equal(refuse({ customerId: 'contact_none', note: 'x' }).error, 'not_found');
  assert.equal(refuse({ note: 'x', idempotencyKey: '' }).field, 'idempotencyKey');
  assert.equal(tasks(t).length, 0);
});

test('H-TENANT: a neighbour can neither write nor read the note', () => {
  const t = setup();
  const other = secondWorkspace(t);
  set(t.ctx, t.customerId, { note: 'Anrufen' });
  assert.equal(setFollowUp(other.ctx, { customerId: t.customerId, note: 'fremd', idempotencyKey: 'f' }).error, 'not_found');
  assert.equal(read(other.ctx, t.customerId), null);
  assert.equal(tasks(t, other.workspaceId).length, 0);
});

test('a merged customer: the old id writes to and reads the surviving one', () => {
  const t = setup();
  const dup = addCustomer(t.ctx, 'Muster AG Filiale', 'dup');
  set(t.ctx, dup, { note: 'Anrufen' });
  must(mergeContacts(t.ctx, { sourceId: dup, targetId: t.customerId, idempotencyKey: 'merge' }), 'merge');
  assert.equal(read(t.ctx, t.customerId)?.note, 'Anrufen');
  assert.equal(set(t.ctx, dup, { note: 'Mahnen' }).customerId, t.customerId);
  assert.equal(tasks(t).filter((x) => x.status === 'open').length, 1);
});

test('the right is the engine\'s: a reader is refused, and nothing is written', () => {
  const t = setup();
  const as = (actor, name, input) => getAction(name).run({ ...t.deps, actor }, { workspaceId: t.workspaceId, ...input });
  const invited = must(as('studio', 'invite_member', { email: 'leser@beispiel.example', role: 'viewer', idempotencyKey: 'inv' }), 'invite');
  const reader = t.store.db.prepare('SELECT u.actor_id AS a FROM user u JOIN workspace_member m ON m.user_id = u.id WHERE m.id = ? OR u.email = ?').get(invited.memberId ?? '', 'leser@beispiel.example').a;
  must(getAction('accept_invite').run({ ...t.deps, actor: reader }, { token: invited.token }), 'accept');
  const refused = as(reader, 'open_items_followup', { customerId: t.customerId, note: 'x', idempotencyKey: 'v' });
  assert.equal(refused.error, 'permission_denied');
  assert.equal(tasks(t).length, 0);
});
