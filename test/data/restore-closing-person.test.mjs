/**
 * The person of a closing step (G22 §11.5) is a `user` of the install, and a bundle carries none. A company with one could not
 * be restored on another install, nor copied into another environment: the row named a user that is not there and the whole
 * restore refused (`referential_integrity`). It lands with its date and nobody, and the answer counts the steps.
 *
 * SYNTHETIC BY CONSTRUCTION: every company, person and date is invented.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { restoreLoadTables } from '../../dist/core/data/portability.js';
import { AT, environmentCopy, install, key, must, ownSteps } from './restored-company-support.mjs';

/** A company with a person on `accruals`, a person taken away again on `provisions` or another step, and a date alone. */
function company(i) {
  const { workspaceId } = i.write('create_workspace', { name: 'Tannhof Beispiel GmbH' });
  i.write('invite_member', { workspaceId, email: 'anna.beispiel@muster.example', role: 'bookkeeper' });
  const anna = must(i.run('list_members', { workspaceId }), 'members').members.find((m) => m.email === 'anna.beispiel@muster.example').userId;
  const steps = must(i.run('closing_get', { workspaceId, period: '2026-01' }), 'closing_get').steps.map((s) => s.stepId);
  const [other, dated] = steps.filter((s) => s !== 'accruals');
  i.write('closing_assign', { workspaceId, period: '2026-01', stepId: 'accruals', assigneeUserId: anna, dueAt: '2026-02-10' });
  i.write('closing_assign', { workspaceId, period: '2026-01', stepId: other, assigneeUserId: anna });
  i.write('closing_assign', { workspaceId, period: '2026-01', stepId: other, assigneeUserId: null, dueAt: '2026-02-11' });
  i.write('closing_assign', { workspaceId, period: '2026-01', stepId: dated, dueAt: '2026-02-12' });
  return { workspaceId, anna, other, dated };
}

test('on another install the step keeps its date, lands with nobody, and the answer counts it', (t) => {
  const here = install(t);
  const c = company(here);
  const { artifactRef } = here.write('create_backup', { workspaceId: c.workspaceId });
  const there = install(t);
  const r = there.restore(artifactRef);
  assert.equal(r.closingPeopleLeftOut, 1, 'only the step whose newest row had a person');
  const at = (id) => there.step(r.workspaceId, '2026-01', id);
  assert.deepEqual([at('accruals').userId, at('accruals').dueAt], [null, '2026-02-10']);
  assert.deepEqual([at(c.other).userId, at(c.other).dueAt], [null, '2026-02-11']);
  assert.deepEqual([at(c.dated).userId, at(c.dated).dueAt], [null, '2026-02-12']);
  assert.equal(there.store.db.prepare('SELECT COUNT(*) FROM closing_assignment').pluck().get(), 4, 'the whole history came along');
  assert.deepEqual(there.store.db.pragma('foreign_key_check'), []);
});

test('beside the original the person stays, and is named again once they are a member of the copy', (t) => {
  const here = install(t);
  const c = company(here);
  const r = here.restore(here.write('create_backup', { workspaceId: c.workspaceId }).artifactRef);
  assert.equal('closingPeopleLeftOut' in r, false);
  const before = here.step(r.workspaceId, '2026-01', 'accruals');
  assert.deepEqual([before.userId, before.name], [c.anna, null], 'nobody outside the company is named');
  here.write('invite_member', { workspaceId: r.workspaceId, email: 'anna.beispiel@muster.example', role: 'bookkeeper' });
  assert.notEqual(here.step(r.workspaceId, '2026-01', 'accruals').name, null);
  assert.equal(here.step(c.workspaceId, '2026-01', 'accruals').userId, c.anna, 'the original is untouched');
});

/** What the restored company says about its own step: the plan, the row in the list, its note, and what it still holds. */
function readBack(i, workspaceId) {
  const [step, ...more] = must(i.run('checklist_steps', { workspaceId }), 'steps').steps;
  assert.deepEqual([step.title, more], ['Lagerliste ablegen', []]);
  const [run] = must(i.run('checklist_list', { workspaceId, templateId: 'month_close' }), 'lists').runs;
  const row = must(i.run('checklist_get', { workspaceId, runId: run.runId }), 'list').items.find((x) => x.itemId === step.stepId);
  const closing = i.run('close_month', { workspaceId, period: '2026-01', idempotencyKey: key() });
  assert.equal(must(i.run('get_opening_draft', { workspaceId }), 'draft').draft.differenceMinor, 1250000);
  assert.deepEqual(i.store.db.pragma('foreign_key_check'), []);
  return { user: step.userId, listUser: row?.ownStep.userId, note: row?.note?.text, refused: closing.error, named: closing.steps?.map((x) => x.title), stepId: step.stepId };
}

test('steps of the company\'s own come back whole, on another install with nobody, beside the original with their person', (t) => {
  const here = install(t);
  const c = ownSteps(here);
  const { artifactRef } = here.write('create_backup', { workspaceId: c.workspaceId });
  const whole = { note: 'Liste kommt am 7.', refused: 'own_steps_open', named: ['Lagerliste ablegen'] };
  const there = install(t);
  const away = there.restore(artifactRef);
  assert.equal(away.closingPeopleLeftOut, 1, 'the step taken away is not counted');
  const { stepId: _a, ...landed } = readBack(there, away.workspaceId);
  assert.deepEqual(landed, { user: null, listUser: null, ...whole });
  const beside = here.restore(artifactRef);
  assert.equal('closingPeopleLeftOut' in beside, false);
  const { stepId, ...copy } = readBack(here, beside.workspaceId);
  assert.deepEqual(copy, { user: c.anna, listUser: c.anna, ...whole });
  assert.notEqual(stepId, readBack(here, c.workspaceId).stepId, 'the copy has steps of its own');
});

for (const sanitize of ['raw', 'pseudonymize'])
  test(`an environment copy (${sanitize}) of such a company succeeds`, (t) => {
    const copy = environmentCopy(t, company, { sanitize });
    assert.deepEqual(copy.store.db.prepare("SELECT user_id, due_at FROM closing_assignment WHERE step_id = 'accruals'").all(), [{ user_id: null, due_at: '2026-02-10' }]);
  });

/**
 * Every column that names a row of a table no bundle carries (the people of the install), from a table one does. Such a
 * reference breaks a restore on another install unless `RESTORE_ROW_TRANSFORMS` says what the row becomes there.
 */
const JUDGED = {
  'closing_assignment.user_id': 'lands with nobody, and the answer counts the step',
  'checklist_own_step.user_id': 'lands with nobody, and the answer counts the step',
  'checklist_run_own_step.user_id': 'lands with nobody; the plan is what is counted',
};

test('guard: no carried row names a table a bundle leaves out without somebody having judged it', () => {
  const store = new SqliteStore({ location: ':memory:', clock: { now: () => AT } });
  const carried = new Set(restoreLoadTables(store.db));
  const found = [];
  for (const table of carried) {
    for (const fk of store.db.pragma(`foreign_key_list("${table}")`)) if (fk.table !== 'workspace' && !carried.has(fk.table)) found.push(`${table}.${fk.from}`);
  }
  store.close();
  assert.deepEqual(found.sort(), Object.keys(JUDGED).sort(), 'a new one: give it a row transform and a test on another install');
});
