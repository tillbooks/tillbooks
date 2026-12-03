// Q04 (D242): the Lohn checklists on the G22 engine. lohn_monat leads through hand-off, run, posting,
// payment and declarations; the entry and exit steps and the yearly 2270, portal and NOV steps are off by
// default (excluded by derivation) and appear once their setting is on and the books call for them.

import test from 'node:test';
import assert from 'node:assert/strict';

const { getAction } = await import('../../dist/api/registry.js');
const { freshDeps, mintWorkspace } = await import('../api/support.mjs');
const { LOHN_MONAT_TEMPLATE, LOHN_JAHR_TEMPLATE } = await import('../../dist/core/checklists/index.js');

const must = (res, what) => {
  assert.equal(res.ok, true, `${what} failed: ${JSON.stringify(res)}`);
  return res;
};

let seq = 0;
const key = (tag) => `lohn-${tag}-${(seq += 1)}`;

/** The fixture clock (16.07.2026): 2026-06 is the last ended month. */
function world(seed) {
  const deps = freshDeps();
  deps.actor = 'studio';
  const { workspaceId } = mintWorkspace(deps, 'Lohn GmbH', `${seed}-ws`);
  const call = (name, input) => getAction(name).run(deps, { workspaceId, ...input });
  return { deps, wid: workspaceId, call };
}

const item = (view, id) => {
  const found = view.items.find((i) => i.itemId === id);
  assert.ok(found, `item ${id} missing`);
  return found;
};

test('Q04 lohn_monat and lohn_jahr ship with real verbs and their off-by-default steps', () => {
  assert.equal(LOHN_MONAT_TEMPLATE.periodKind, 'month');
  assert.equal(LOHN_JAHR_TEMPLATE.periodKind, 'year');
  for (const t of [LOHN_MONAT_TEMPLATE, LOHN_JAHR_TEMPLATE]) {
    for (const i of t.items) if (i.verb !== undefined) assert.ok(getAction(i.verb), `${i.verb} is registered`);
  }
  assert.deepEqual(LOHN_MONAT_TEMPLATE.items.filter((i) => i.verb).map((i) => i.verb), ['payroll_handoff_export', 'wage_journal_post']);
});

test('Q04 lohn_monat: entry and exit steps are excluded while their settings are off, included when on and due', () => {
  const w = world('m1');
  must(w.call('hr_employee_upsert', { employee: { firstName: 'Nina', lastName: 'Erfunden', employmentPct: 100, startsOn: '2026-06-01' }, idempotencyKey: key('emp') }), 'employee');
  const off = must(w.call('checklist_start', { templateId: 'lohn_monat', period: '2026-06', idempotencyKey: key('start') }), 'start');
  assert.equal(item(off, 'handoff_exported').status, 'open');
  assert.equal(item(off, 'register_new_person').status, 'excluded', 'payroll.checklist_register=off');
  assert.equal(item(off, 'exit_documents').status, 'excluded');

  must(w.call('settings_set', { key: 'payroll.checklist_register', value: 'on', idempotencyKey: key('set') }), 'set');
  const on = must(w.call('checklist_get', { runId: off.runId }), 'get');
  assert.equal(item(on, 'new_person').choice.optionId, 'yes', 'the June start date answers yes');
  assert.notEqual(item(on, 'register_new_person').status, 'excluded');
  assert.equal(item(on, 'exit_documents').status, 'excluded', 'nobody left in June');
});

test('Q04 lohn_jahr: the Schlussabrechnung is always in; 2270, portals and NOV follow their settings', () => {
  const w = world('y1');
  const run = must(w.call('checklist_start', { templateId: 'lohn_jahr', period: '2025', idempotencyKey: key('start') }), 'start');
  assert.equal(item(run, 'ak_final_booked').status, 'open');
  for (const id of ['account_2270_balanced', 'portals_declared', 'qst_nov_checked']) assert.equal(item(run, id).status, 'excluded', id);
  must(w.call('settings_set', { key: 'payroll.check_2270', value: 'on', idempotencyKey: key('s1') }), 's1');
  must(w.call('settings_set', { key: 'payroll.checklist_elm_manual', value: 'on', idempotencyKey: key('s2') }), 's2');
  must(w.call('settings_set', { key: 'payroll.checklist_qst_nov', value: 'on', idempotencyKey: key('s3') }), 's3');
  const v = must(w.call('checklist_get', { runId: run.runId }), 'get');
  assert.notEqual(item(v, 'account_2270_balanced').status, 'excluded');
  assert.notEqual(item(v, 'portals_declared').status, 'excluded');
  assert.equal(item(v, 'qst_nov_checked').status, 'excluded', 'nobody is taxed at source');
});
