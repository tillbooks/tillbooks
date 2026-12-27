/**
 * G01 US-G01.6, the read behind the picked form «Fields in the panel» (stories T5, T6, T8 of
 * docs/ux/automatisierung-zeit-frame.md): the list of rules says when each one runs next and how many of its runs wait,
 * and the hour a new rule starts with is the company's setting. Reads only: nothing here decides what is due.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { call, workspace } from './support.mjs';

function book(seed, at) {
  const w = workspace(seed);
  let now = at;
  w.deps.clock = { ...w.deps.clock, now: () => new Date(now).toISOString() };
  let n = 0;
  const key = () => `${seed}-${(n += 1)}`;
  const must = (res) => {
    assert.equal(res.ok, true, JSON.stringify(res));
    return res;
  };
  const list = () => must(call(w.deps, 'list_automation_rules', { workspaceId: w.workspaceId, includeArchived: true }));
  return {
    ...w,
    key,
    must,
    list,
    at: (iso) => { now = iso; },
    save: (trigger, name = 'Regel', enabled = true) =>
      must(call(w.deps, 'create_automation_rule', { workspaceId: w.workspaceId, name, trigger, enabled, action: { tool: 'tasks_create', inputTemplate: { title: `Aufgabe ${name}` } }, idempotencyKey: key() })).rule,
    rule: (ruleId) => list().rules.find((r) => r.ruleId === ruleId),
    verb: (name, input) => call(w.deps, name, { workspaceId: w.workspaceId, ...input }),
  };
}

test('a rule with days or an hour says when it runs next, on the clock of the book', () => {
  const b = book('rw-next', '2026-03-11T09:00:00.000Z'); // a Wednesday, 10:00 in Zurich
  const monday = b.save({ event: 'schedule.weekly', weekdays: [1], time: '07:00' }, 'Montag');
  assert.equal(monday.nextRun, '2026-03-16T06:00:00.000Z');
  const evening = b.save({ event: 'schedule.daily', time: '22:00' }, 'Abend');
  assert.equal(evening.nextRun, '2026-03-11T21:00:00.000Z', 'today, the hour has not come yet');
  const early = b.save({ event: 'schedule.daily', time: '08:00' }, 'Morgen');
  assert.equal(early.nextRun, '2026-03-12T07:00:00.000Z', 'today is over for it');
  // Summer time begins on 29.03.2026: seven in Zurich is 05:00Z from then on.
  b.at('2026-03-27T12:00:00.000Z');
  assert.equal(b.rule(monday.ruleId).nextRun, '2026-03-30T05:00:00.000Z');
});

test('the last day of the month is found in a short month too', () => {
  const b = book('rw-31', '2026-02-10T12:00:00.000Z');
  const last = b.save({ event: 'schedule.monthly', monthDay: 31, time: '16:00' }, 'Ultimo');
  assert.equal(last.nextRun, '2026-02-28T15:00:00.000Z');
  b.at('2026-02-28T15:00:00.000Z');
  assert.equal(b.rule(last.ruleId).nextRun, '2026-03-31T14:00:00.000Z', 'the moment that has come is not the next one');
});

test('no next time where none is named: an event, a plain cadence, an archived rule; a rule that is off says its first', () => {
  const b = book('rw-none', '2026-03-11T09:00:00.000Z');
  assert.equal(b.save({ event: 'contact.created', afterDays: 3, time: '09:00' }, 'Ereignis').nextRun, null);
  assert.equal(b.save({ event: 'schedule.monthly' }, 'Einmal im Monat').nextRun, null);
  const off = b.save({ event: 'schedule.weekly', weekdays: [5], time: '07:00' }, 'Aus', false);
  assert.deepEqual([off.enabled, off.nextRun], [false, '2026-03-13T06:00:00.000Z']);
  b.must(b.verb('archive_automation_rule', { ruleId: off.ruleId }));
  assert.equal(b.rule(off.ruleId).nextRun, null);
});

test('the list counts the runs that wait, and the count falls when they fall away', () => {
  const b = book('rw-wait', '2026-03-10T14:20:00.000Z');
  const rule = b.save({ event: 'contact.created', afterDays: 3, time: '09:00' }, 'Nachfassen');
  const other = b.save({ event: 'schedule.daily', time: '22:00' }, 'Abend');
  assert.equal(rule.waiting, 0);
  for (const name of ['Erfunden Küchen AG', 'Erfunden Furniere GmbH']) b.must(b.verb('create_contact', { name, partyRole: 'customer', idempotencyKey: b.key() }));
  assert.deepEqual([b.rule(rule.ruleId).waiting, b.rule(other.ruleId).waiting], [2, 0]);
  const waiting = b.must(b.verb('list_automation_runs', { ruleId: rule.ruleId, status: 'waiting' })).runs;
  assert.deepEqual(waiting.map((r) => r.dueAt), ['2026-03-13T08:00:00.000Z', '2026-03-13T08:00:00.000Z']);
  const patched = b.must(b.verb('update_automation_rule', { ruleId: rule.ruleId, patch: { trigger: { event: 'contact.created', afterDays: 5, time: '09:00' } }, idempotencyKey: b.key() }));
  assert.deepEqual([patched.cancelledRuns, patched.rule.waiting], [2, 0]);
});

test('the hour a new rule starts with is the company\'s setting, 07:00 unless it says otherwise', () => {
  const b = book('rw-hour', '2026-03-11T09:00:00.000Z');
  assert.equal(b.list().newRuleTime, '07:00');
  assert.equal(b.verb('settings_set', { key: 'automation.new_rule_time', value: '25:00', idempotencyKey: b.key() }).error, 'invalid_setting_value');
  b.must(b.verb('settings_set', { key: 'automation.new_rule_time', value: '06:30', idempotencyKey: b.key() }));
  assert.equal(b.list().newRuleTime, '06:30');
  // It fills a field of the form. A rule saved without an hour has none, as before.
  assert.equal(b.save({ event: 'schedule.daily' }, 'Ohne Uhrzeit').trigger.time, undefined);
});
