/**
 * G01 US-G01.6 (gap anpassun-4): a rule on Mondays at seven, on the last day of a month, or three days after something.
 *
 * Counted on rows. The clock is moved by hand to an instant, and the tick is the product's own verb.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getAction } from '../../dist/api/registry.js';
import { fixture } from '../api/conformance-contract.mjs';
import { call, count, defineRule, postTemplate, runRows, workspace } from './support.mjs';

const ENTRIES = 'SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?';

function book(seed, at) {
  const w = workspace(seed);
  let now = at;
  w.deps.clock = { ...w.deps.clock, now: () => new Date(now).toISOString() };
  let n = 0;
  const key = () => `${seed}-${(n += 1)}`;
  return {
    ...w,
    at: (iso) => { now = iso; },
    tick: (input = {}) => {
      const res = call(w.deps, 'run_due_automations', { workspaceId: w.workspaceId, ...input });
      assert.equal(res.ok, true, JSON.stringify(res));
      return res;
    },
    entries: () => count(w.deps, ENTRIES, w.workspaceId),
    save: (trigger, action = { tool: 'post_entry', inputTemplate: postTemplate(w.accId) }, name = 'Regel') =>
      call(w.deps, 'create_automation_rule', { workspaceId: w.workspaceId, name, trigger, action, idempotencyKey: key() }),
    patch: (ruleId, patch) => call(w.deps, 'update_automation_rule', { workspaceId: w.workspaceId, ruleId, patch, idempotencyKey: key() }),
    contact: (name) => {
      const res = call(w.deps, 'create_contact', { workspaceId: w.workspaceId, name, partyRole: 'customer', idempotencyKey: key() });
      assert.equal(res.ok, true, JSON.stringify(res));
      return res;
    },
    runs: () => runRows(w.deps, w.workspaceId).map((r) => [r.status, r.error_code]),
  };
}
const AFTER = (extra = {}) => ({ event: 'contact.created', afterDays: 3, ...extra });

test('Mondays at seven: not before, once, on the book\'s clock, and not for the Monday before the rule', () => {
  const b = book('rt-mon', '2026-03-11T09:00:00.000Z'); // a Wednesday
  const rule = b.save({ event: 'schedule.weekly', weekdays: [1], time: '07:00' });
  assert.deepEqual(rule.rule.trigger, { event: 'schedule.weekly', entityKind: null, schedule: true, weekdays: [1], time: '07:00' });
  b.tick();
  assert.equal(b.entries(), 0, 'the Monday before the rule is not made up for');
  b.at('2026-03-16T05:59:00.000Z');
  b.tick();
  assert.equal(b.entries(), 0, '06:59 in Zurich');
  b.at('2026-03-16T06:00:00.000Z');
  b.tick();
  b.tick();
  assert.equal(b.entries(), 1);
  // Summer time from 29.03.2026: seven o'clock is 05:00Z now. The machine slept over the 23rd: one run for both Mondays.
  b.at('2026-03-30T05:00:00.000Z');
  b.tick();
  assert.equal(b.entries(), 2);
  assert.match(runRows(b.deps, b.workspaceId)[1].event_ref, /schedule\.weekly:2026-03-30T07:00$/);
});

test('two weekdays are two occasions, also under «the same rule acts once»', () => {
  const b = book('rt-two', '2026-03-15T12:00:00.000Z');
  assert.equal(b.save({ event: 'schedule.weekly', weekdays: [3, 1, 1], time: '07:00' }).ok, true);
  for (const day of ['2026-03-16', '2026-03-17', '2026-03-18']) { b.at(`${day}T08:00:00.000Z`); b.tick(); }
  assert.equal(b.entries(), 2);
  const same = b.save({ event: 'schedule.weekly', weekdays: [1, 3], time: '07:00' }, undefined, 'Zweite');
  assert.equal(same.error, 'same_rule_exists');
  assert.equal(b.save({ event: 'schedule.weekly', weekdays: [5], time: '07:00' }, undefined, 'Freitag').ok, true, 'another day is another rule');
});

test('the 31st is the last day of a shorter month, and a day alone means its beginning', () => {
  const b = book('rt-31', '2026-02-10T12:00:00.000Z');
  assert.equal(b.save({ event: 'schedule.monthly', monthDay: 31 }).ok, true);
  for (const [at, n] of [['2026-02-27T22:59:00.000Z', 0], ['2026-02-27T23:00:00.000Z', 1], ['2026-03-30T12:00:00.000Z', 1], ['2026-03-31T12:00:00.000Z', 2]]) {
    b.at(at);
    b.tick();
    assert.equal(b.entries(), n, at);
  }
});

test('a later hour of today is not due, whatever asOf says', () => {
  const b = book('rt-asof', '2026-03-10T08:00:00.000Z');
  assert.equal(b.save({ event: 'schedule.daily', time: '18:30' }).ok, true);
  b.tick({ asOf: '2026-03-10' });
  b.tick({ asOf: '2026-03-10T20:00:00.000Z' });
  assert.equal(b.entries(), 0);
  b.at('2026-03-10T17:30:00.000Z');
  b.tick();
  assert.equal(b.entries(), 1);
});

test('a rule that was off does not make up for the Monday it missed', () => {
  const b = book('rt-off', '2026-03-13T08:00:00.000Z');
  const { ruleId } = b.save({ event: 'schedule.weekly', weekdays: [1], time: '07:00' }).rule;
  call(b.deps, 'disable_automation_rule', { workspaceId: b.workspaceId, ruleId });
  b.at('2026-03-17T08:00:00.000Z');
  call(b.deps, 'enable_automation_rule', { workspaceId: b.workspaceId, ruleId });
  b.tick();
  assert.equal(b.entries(), 0);
  b.at('2026-03-23T06:00:00.000Z');
  b.tick();
  assert.equal(b.entries(), 1);
});

test('a time that does not fit its trigger is refused, and names the field', () => {
  const b = book('rt-bad', '2026-03-13T08:00:00.000Z');
  for (const [trigger, field] of [
    [{ event: 'schedule.daily', weekdays: [1] }, 'weekdays'],
    [{ event: 'schedule.weekly', weekdays: [0] }, 'weekdays'],
    [{ event: 'schedule.weekly', weekdays: [8] }, 'weekdays'],
    [{ event: 'schedule.weekly', time: '07:00' }, 'weekdays'],
    [{ event: 'schedule.weekly', weekdays: [1], time: '7:00' }, 'time'],
    [{ event: 'schedule.weekly', weekdays: [1], time: '24:00' }, 'time'],
    [{ event: 'schedule.monthly', monthDay: 32 }, 'monthDay'],
    [{ event: 'schedule.monthly', time: '07:00' }, 'monthDay'],
    [{ event: 'schedule.weekly', monthDay: 3 }, 'monthDay'],
    [{ event: 'schedule.daily', afterDays: 3 }, 'afterDays'],
    [{ event: 'contact.created', time: '07:00' }, 'afterDays'],
    [{ event: 'contact.created', afterDays: -1 }, 'afterDays'],
    [{ event: 'contact.created', afterDays: 367 }, 'afterDays'],
  ]) {
    const res = b.save(trigger);
    assert.deepEqual([res.error, res.field], ['invalid_rule_time', field], JSON.stringify(trigger));
  }
  assert.equal(b.save({ event: 'schedule.weekly', weekdays: [], time: null, monthDay: null, afterDays: 0 }).ok, true, 'empty values name nothing');
});

test('an edit that knows no days keeps them, naming one replaces them, another trigger drops them', () => {
  const b = book('rt-edit', '2026-03-13T08:00:00.000Z');
  const { ruleId } = b.save({ event: 'schedule.weekly', weekdays: [1], time: '07:00' }).rule;
  const at = (res) => { const { weekdays, monthDay, time, afterDays } = res.rule.trigger; return { weekdays, monthDay, time, afterDays }; };
  assert.deepEqual(at(b.patch(ruleId, { name: 'Neu', trigger: { event: 'schedule.weekly' } })), { weekdays: [1], monthDay: undefined, time: '07:00', afterDays: undefined });
  assert.deepEqual(at(b.patch(ruleId, { trigger: { weekdays: [2] } })), { weekdays: [2], monthDay: undefined, time: undefined, afterDays: undefined });
  assert.deepEqual(at(b.patch(ruleId, { trigger: { event: 'schedule.daily' } })), { weekdays: undefined, monthDay: undefined, time: undefined, afterDays: undefined });
});

test('three days after an event: waits, is seen waiting, then acts once at the hour of the event', () => {
  const b = book('rt-3d', '2026-03-27T14:20:00.000Z'); // 15:20 in Zurich, before the change of the clocks
  assert.equal(b.save(AFTER()).ok, true);
  b.contact('Muster AG');
  assert.deepEqual(b.runs(), [['waiting', null]]);
  assert.equal(b.entries(), 0);
  const [waiting] = call(b.deps, 'list_automation_runs', { workspaceId: b.workspaceId, status: 'waiting' }).runs;
  assert.equal(waiting.dueAt, '2026-03-30T13:20:00.000Z', '15:20 in Zurich, in summer time');
  assert.equal(call(b.deps, 'list_automation_rules', { workspaceId: b.workspaceId }).timedRules.rules, 1, 'the rule waits for the clock');
  b.at('2026-03-30T13:19:00.000Z');
  b.tick();
  assert.equal(b.entries(), 0);
  b.at('2026-04-02T13:20:00.000Z');
  assert.equal(b.tick().fired, 1);
  b.tick();
  assert.equal(b.entries(), 1);
  assert.deepEqual(b.runs(), [['ok', null]]);
});

test('with an hour: the third day at seven', () => {
  const b = book('rt-3h', '2026-03-10T14:20:00.000Z');
  b.save(AFTER({ time: '07:00' }));
  b.contact('Muster AG');
  assert.equal(b.deps.store.db.prepare('SELECT due_at FROM automation_run WHERE workspace_id = ?').get(b.workspaceId).due_at, '2026-03-13T06:00:00.000Z');
});

test('a changed, archived or switched off rule does not act for what waited', () => {
  for (const [seed, how, code] of [
    ['rt-chg', (b, ruleId) => { const res = b.patch(ruleId, { action: { tool: 'post_entry', inputTemplate: postTemplate(b.accId, 9900) } }); assert.equal(res.cancelledRuns, 1); }, 'rule_changed'],
    ['rt-arc', (b, ruleId) => call(b.deps, 'archive_automation_rule', { workspaceId: b.workspaceId, ruleId }), 'rule_off'],
    ['rt-dis', (b, ruleId) => call(b.deps, 'disable_automation_rule', { workspaceId: b.workspaceId, ruleId }), 'rule_off'],
  ]) {
    const b = book(seed, '2026-03-10T14:20:00.000Z');
    const { ruleId } = b.save(AFTER()).rule;
    b.contact('Muster AG');
    how(b, ruleId);
    b.at('2026-03-20T14:20:00.000Z');
    b.tick();
    assert.equal(b.entries(), 0, seed);
    assert.deepEqual(b.runs(), [['cancelled', code]], seed);
  }
  const b = book('rt-ren', '2026-03-10T14:20:00.000Z');
  const { ruleId } = b.save(AFTER()).rule;
  b.contact('Muster AG');
  b.patch(ruleId, { name: 'Anderer Name' });
  b.at('2026-03-20T14:20:00.000Z');
  b.tick();
  assert.equal(b.entries(), 1, 'a new name is no new rule');
});

test('the rights of the author are asked again on the day', () => {
  const b = book('rt-right', '2026-03-10T14:20:00.000Z');
  const invited = call(b.deps, 'invite_member', { workspaceId: b.workspaceId, email: 'a@muster.example', role: 'owner', idempotencyKey: 'rt-inv' });
  assert.equal(invited.ok, true, JSON.stringify(invited));
  const asAgent = { ...b.deps, actor: 'agent' };
  const made = call(asAgent, 'create_automation_rule', { workspaceId: b.workspaceId, name: 'Vom Agenten', trigger: AFTER(), action: { tool: 'post_entry', inputTemplate: postTemplate(b.accId) }, idempotencyKey: 'rt-made' });
  assert.equal(made.ok, true, JSON.stringify(made));
  assert.equal(call(b.deps, 'enable_automation_rule', { workspaceId: b.workspaceId, ruleId: made.rule.ruleId }).ok, true);
  b.contact('Muster AG');
  assert.deepEqual(b.runs(), [['waiting', null]]);
  const seat = call(b.deps, 'list_members', { workspaceId: b.workspaceId }).members.find((m) => m.actorId === 'agent');
  assert.equal(call(b.deps, 'set_role', { workspaceId: b.workspaceId, memberId: seat.memberId, role: 'viewer' }).ok, true);
  b.at('2026-03-20T14:20:00.000Z');
  b.tick();
  assert.equal(b.entries(), 0);
  assert.deepEqual(b.runs(), [['failed', 'permission_denied']]);
});

test('two same rules from before both wait, and one acts', () => {
  const b = book('rt-same', '2026-03-10T14:20:00.000Z');
  const { ruleId } = b.save(AFTER()).rule;
  // A pair from before «the same rule acts once», written as the older build stored it.
  b.deps.store.db.prepare(`INSERT INTO automation_rule (id, workspace_id, name, trigger_event, condition, action_tool, action_input, enabled, archived, created_by, written_by, last_fired_at, trigger_at, trigger_since, created_at, updated_at) SELECT 'arule_twin', workspace_id, name, trigger_event, condition, action_tool, action_input, enabled, archived, created_by, written_by, last_fired_at, trigger_at, trigger_since, created_at, updated_at FROM automation_rule WHERE id = ?`).run(ruleId);
  b.contact('Muster AG');
  b.at('2026-03-20T14:20:00.000Z');
  b.tick();
  assert.equal(b.entries(), 1);
  assert.deepEqual(b.runs().map(([s]) => s).sort(), ['ok', 'suppressed_same']);
});

test('two rules that wait cannot feed each other for ever', () => {
  const b = book('rt-loop', '2026-03-10T14:20:00.000Z');
  // A contact makes a booking, a booking makes a contact, each a day later.
  assert.equal(b.save({ event: 'contact.created', afterDays: 1 }, undefined, 'A').ok, true);
  const back = b.save({ event: 'journal.posted', afterDays: 1 }, { tool: 'create_contact', inputTemplate: { name: 'Muster AG', partyRole: 'customer' } }, 'B');
  assert.equal(back.ok, true, JSON.stringify(back));
  b.contact('Start AG');
  for (let day = 11; day < 31; day += 1) { b.at(`2026-03-${day}T15:00:00.000Z`); b.tick(); }
  assert.deepEqual(b.runs().map(([s]) => s), ['ok', 'ok', 'suppressed_loop'], 'the chain ends where it began');
});

test('another company\'s waiting run is not touched', () => {
  const b = book('rt-ten', '2026-03-10T14:20:00.000Z');
  b.save(AFTER());
  b.contact('Muster AG');
  const other = call(b.deps, 'create_workspace', { name: 'Andere GmbH', idempotencyKey: 'rt-other' });
  assert.equal(other.ok, true, JSON.stringify(other));
  b.at('2026-03-20T14:20:00.000Z');
  assert.equal(getAction('run_due_automations').run(b.deps, { workspaceId: other.workspaceId }).ok, true);
  assert.deepEqual(b.runs(), [['waiting', null]]);
});

test('a stored time nobody can read fails its run instead of running at another time', () => {
  const b = book('rt-dam', '2026-03-10T14:20:00.000Z');
  const { ruleId } = b.save({ event: 'schedule.daily', time: '07:00' }).rule;
  b.deps.store.db.prepare("UPDATE automation_rule SET trigger_at = '{' WHERE id = ?").run(ruleId);
  b.tick();
  assert.equal(b.entries(), 0);
  assert.deepEqual(b.runs(), [['failed', 'unreadable_rule_time']]);
});

test('another time zone on the day itself does not make the rule act twice', () => {
  const b = book('rt-zone', '2026-03-15T12:00:00.000Z');
  const { ruleId } = b.save({ event: 'schedule.weekly', weekdays: [1], time: '07:00' }).rule;
  b.at('2026-03-16T06:00:00.000Z');
  b.tick();
  assert.equal(call(b.deps, 'settings_set', { workspaceId: b.workspaceId, key: 'time.zone', value: 'UTC', idempotencyKey: 'rt-zone-set' }).ok, true);
  b.at('2026-03-16T07:01:00.000Z');
  b.tick();
  assert.equal(b.entries(), 1);
  // Another hour chosen on that day is a new choice, and counts.
  assert.equal(b.patch(ruleId, { trigger: { weekdays: [1], time: '09:00' } }).ok, true);
  b.at('2026-03-16T09:00:00.000Z');
  b.tick();
  assert.equal(b.entries(), 2);
});

test('a second process that already took a waiting run leaves nothing to the first', () => {
  const b = book('rt-two-p', '2026-03-10T14:20:00.000Z');
  b.save(AFTER());
  b.contact('Muster AG');
  b.contact('Beispiel GmbH');
  b.at('2026-03-20T14:20:00.000Z');
  // The other process settles the second run while the first one of ours is being sent: stood in for by a trigger.
  b.deps.store.db.exec("CREATE TRIGGER other_process AFTER INSERT ON journal_entry BEGIN UPDATE automation_run SET status = 'ok' WHERE status = 'waiting'; END");
  b.tick();
  assert.equal(b.entries(), 1, 'a run that is no longer waiting is not sent');
});

test('a book a person restores goes on with what waited, under its own rule and once', (t) => {
  const b = book('rt-copy', '2026-03-10T14:20:00.000Z');
  b.deps.backupDir = mkdtempSync(join(tmpdir(), 'till-rule-time-'));
  t.after(() => rmSync(b.deps.backupDir, { recursive: true, force: true }));
  b.save(AFTER());
  b.contact('Muster AG');
  const backup = call(b.deps, 'create_backup', { workspaceId: b.workspaceId, idempotencyKey: 'rt-bk' });
  assert.equal(backup.ok, true, JSON.stringify(backup));
  const restored = getAction('restore_backup').run({ ...b.deps, embedder: true }, { source: backup.artifactRef, newWorkspaceName: 'Kopie GmbH', confirmed: true });
  assert.equal(restored.ok, true, JSON.stringify(restored));
  const there = restored.workspaceId;
  assert.deepEqual(runRows(b.deps, there).map((r) => r.status), ['waiting']);
  b.at('2026-03-20T14:20:00.000Z');
  for (let i = 0; i < 2; i += 1) b.tick({ workspaceId: there });
  assert.deepEqual(runRows(b.deps, there).map((r) => [r.status, r.error_code]), [['ok', null]]);
  assert.deepEqual(b.runs(), [['waiting', null]], 'the other book is not touched');
});

test('a change of the time zone on a later day does not bring back a day already served, and loses none', () => {
  const zone = (b, value) => assert.equal(call(b.deps, 'settings_set', { workspaceId: b.workspaceId, key: 'time.zone', value, idempotencyKey: `zone-${value}` }).ok, true);
  const served = [
    ['rt-z-week', { event: 'schedule.weekly', weekdays: [1] }, '2026-03-16T06:00:00.000Z', '2026-03-19T09:00:00.000Z', '2026-03-23T09:00:00.000Z'],
    ['rt-z-month', { event: 'schedule.monthly', monthDay: 1 }, '2026-04-01T06:00:00.000Z', '2026-04-20T09:00:00.000Z', '2026-05-01T09:00:00.000Z'],
    ['rt-z-early', { event: 'schedule.weekly', weekdays: [1], time: '00:30' }, '2026-03-16T06:00:00.000Z', '2026-03-19T09:00:00.000Z', '2026-03-23T09:00:00.000Z'],
  ];
  for (const [seed, trigger, first, after, next] of served) {
    const b = book(seed, '2026-03-15T12:00:00.000Z');
    b.save(trigger);
    b.at(first);
    b.tick();
    zone(b, 'UTC');
    b.at(after);
    b.tick();
    assert.equal(b.entries(), 1, `${seed}: served once`);
    b.at(next);
    b.tick();
    assert.equal(b.entries(), 2, `${seed}: and again when its day comes`);
  }
  // The other way round: 23:30 stands on every day.
  const b = book('rt-z-late', '2026-03-15T12:00:00.000Z');
  zone(b, 'UTC');
  b.save({ event: 'schedule.daily', time: '23:30' });
  for (const [at, entries] of [['2026-03-15T23:30:00.000Z', 1], ['2026-03-16T23:30:00.000Z', 2]]) {
    b.at(at);
    b.tick();
    assert.equal(b.entries(), entries);
  }
  zone(b, 'Europe/Zurich');
  b.at('2026-03-17T22:30:00.000Z');
  b.tick();
  assert.equal(b.entries(), 3);
});

test('the erasure of a contact cancels what waits for them, and nothing of a living one with the same name or address', () => {
  const twin = { name: 'Seltenname Erfunden', email: 'post@beispiel.example' };
  for (const [seed, template] of [['rt-er-1', (w) => postTemplate(w.accId)], ['rt-er-2', (w) => ({ ...postTemplate(w.accId), memo: '{{result.contact.name}} {{result.contact.email}} ({{result.contact.id}})' })]]) {
    const b = book(seed, '2026-03-10T14:20:00.000Z');
    assert.equal(b.save(AFTER(), { tool: 'post_entry', inputTemplate: template(b) }).ok, true);
    const [gone, stays] = [twin, twin].map((c, i) => call(b.deps, 'create_contact', { workspaceId: b.workspaceId, ...c, partyRole: 'customer', idempotencyKey: `${seed}-t${i}` }));
    assert.equal(stays.ok, true, JSON.stringify(stays));
    const erased = call(b.deps, 'contacts_anonymise', { workspaceId: b.workspaceId, contactId: gone.contact.id, idempotencyKey: `${seed}-er` });
    assert.equal(erased.ok, true, JSON.stringify(erased));
    assert.deepEqual(b.runs().sort(), [['cancelled', 'contact_erased'], ['waiting', null]], seed);
    b.at('2026-03-20T14:20:00.000Z');
    b.tick();
    assert.equal(b.entries(), 1, 'the living one gets their booking');
  }
});

/** A book with an issued and paid invoice, and a rule that acts ten days after it was issued. */
function invoiced(mailed, action) {
  const fx = fixture();
  fx.deps.actor = 'studio';
  let n = 0;
  const must = (verb, input) => {
    const res = fx.call(verb, { ...input, idempotencyKey: `inv-${(n += 1)}` });
    assert.equal(res.ok, true, `${verb} ${JSON.stringify(res).slice(0, 300)}`);
    return res;
  };
  const start = fx.deps.clock.now();
  let now = start;
  fx.deps.clock = { ...fx.deps.clock, now: () => now };
  fx.call('vat_seed_defaults', {});
  fx.call('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
  fx.call('set_creditor_profile', { creditorName: 'Muster Werkstatt GmbH', address: { street: 'Bahnhofstrasse', buildingNo: '1', zip: '8000', town: 'Zürich', country: 'CH' }, qrIban: 'CH4431999123000889012' });
  const contactId = must('create_contact', { partyRole: 'customer', name: 'Atelier Erfunden GmbH', address: { street: 'Seestrasse', houseNo: '12', zip: '6003', city: 'Luzern', country: 'CH' }, email: 'post@beispiel.example' }).contact.id;
  must('create_automation_rule', { name: 'Danach', trigger: { event: 'invoice.issued', afterDays: 10 }, action: action(fx, contactId, start.slice(0, 10)) });
  const invoiceId = must('create_document', { type: 'invoice', contactId, currency: 'CHF', lines: [{ description: 'Stuhl', unitPriceMinor: 100000, taxCode: 'UST81' }] }).document.id;
  must('issue_invoice', { invoiceId });
  fx.deps.emailRelay = { send: () => ({ ok: true, messageId: 'm' }) };
  if (mailed) must('send_invoice', { invoiceId, confirmed: true });
  must('record_payment', { direction: 'incoming', intent: 'post_payment', counterpartyKind: 'customer', counterpartyId: contactId, bankAccountId: fx.accId('1020'), allocations: [{ documentId: invoiceId, amountMinor: 108100 }], amountMinor: 108100, amount: 108100, date: start.slice(0, 10), currency: 'CHF' });
  must('contacts_anonymise', { contactId });
  now = new Date(Date.parse(start) + 20 * 86_400_000).toISOString();
  must('run_due_automations', {});
  return fx.deps.store.db.prepare("SELECT status, error_code FROM automation_run WHERE trigger_event = 'invoice.issued'").all().map((r) => [r.status, r.error_code]);
}

test('what waits on an invoice goes on after its customer is erased, mailed or not; a step for the erased contact does not run', () => {
  const booking = (fx, contactId, date) => ({ tool: 'post_entry', inputTemplate: { date, source: 'manual', description: `Provision ${contactId}`, lines: [{ account: fx.accId('6500'), debit: 5000 }, { account: fx.accId('1000'), credit: 5000 }] } });
  assert.deepEqual(invoiced(false, booking), [['ok', null]]);
  assert.deepEqual(invoiced(true, booking), [['ok', null]]);
  const letter = (_fx, contactId) => ({ tool: 'create_document', inputTemplate: { type: 'invoice', contactId, currency: 'CHF', lines: [{ description: 'Service', unitPriceMinor: 5000, taxCode: 'UST81' }] } });
  assert.deepEqual(invoiced(false, letter), [['failed', 'contact_erased']]);
});

test('a program that stops after the act and before the bookmark does not serve the same week again', () => {
  for (const [seed, trigger] of [['rt-stop-1', { event: 'schedule.weekly' }], ['rt-stop-2', { event: 'schedule.weekly', weekdays: [7] }]]) {
    const b = book(seed, '2026-03-20T09:00:00.000Z');
    b.save(trigger);
    b.at('2026-03-22T09:00:00.000Z');
    b.deps.store.db.exec("CREATE TRIGGER stops BEFORE UPDATE OF last_fired_at ON automation_rule BEGIN SELECT RAISE(ABORT, 'stopped'); END");
    call(b.deps, 'run_due_automations', { workspaceId: b.workspaceId });
    b.deps.store.db.exec('DROP TRIGGER stops');
    assert.equal(b.entries(), 1, seed);
    b.at('2026-03-23T09:00:00.000Z');
    b.tick();
    assert.equal(b.entries(), 1, `${seed}: the week is served`);
  }
});

test('the time zone moves neither the day a rule was made nor the month it served, also when its day is taken off', () => {
  const zone = (b, value) => assert.equal(call(b.deps, 'settings_set', { workspaceId: b.workspaceId, key: 'time.zone', value, idempotencyKey: `zone-${value}` }).ok, true);
  // Made on the first at half past midnight: April's day is over, in either zone.
  const late = book('rt-since', '2026-03-31T22:30:00.000Z');
  late.save({ event: 'schedule.monthly', monthDay: 1 });
  zone(late, 'UTC');
  late.at('2026-04-10T09:00:00.000Z');
  late.tick();
  assert.equal(late.entries(), 0);
  // The same for a day chosen in an edit, and for a rule switched on again at that hour.
  for (const how of ['edit', 'on']) {
    const b = book(`rt-since-${how}`, '2026-03-30T09:00:00.000Z');
    const { ruleId } = b.save({ event: 'schedule.monthly', monthDay: how === 'edit' ? 15 : 1 }).rule;
    if (how === 'on') assert.equal(call(b.deps, 'disable_automation_rule', { workspaceId: b.workspaceId, ruleId }).ok, true);
    b.at('2026-03-31T22:30:00.000Z');
    const done = how === 'edit' ? b.patch(ruleId, { trigger: { monthDay: 1 } }) : call(b.deps, 'enable_automation_rule', { workspaceId: b.workspaceId, ruleId });
    assert.equal(done.ok, true, JSON.stringify(done));
    zone(b, 'UTC');
    b.at('2026-04-10T09:00:00.000Z');
    b.tick();
    assert.equal(b.entries(), 0, how);
  }
  // Served in April by its day, then plain, then another zone: April stays served.
  const off = book('rt-off', '2026-03-20T09:00:00.000Z');
  const { ruleId } = off.save({ event: 'schedule.monthly', monthDay: 1 }).rule;
  off.at('2026-04-01T06:00:00.000Z');
  off.tick();
  assert.equal(off.patch(ruleId, { trigger: { monthDay: null } }).ok, true);
  zone(off, 'UTC');
  off.at('2026-04-02T09:00:00.000Z');
  off.tick();
  assert.equal(off.entries(), 1);
  off.at('2026-05-01T09:00:00.000Z');
  off.tick();
  assert.equal(off.entries(), 2);
});

test('a retry of a step for a contact erased since says what is true: done stays done, not done is not sent', () => {
  for (const [seed, done] of [['rt-re-1', true], ['rt-re-2', false]]) {
    const b = book(seed, '2026-03-10T14:20:00.000Z');
    const saved = b.save({ event: 'contact.created' }, { tool: 'contacts_log_activity', inputTemplate: { contactId: '{{result.contact.id}}', kind: 'note', body: 'Begrüsst' } });
    assert.equal(saved.ok, true, JSON.stringify(saved));
    const { contact } = b.contact('Eva Erfunden');
    const { db } = b.deps.store;
    assert.deepEqual(b.runs(), [['ok', null]]);
    db.prepare("UPDATE automation_run SET status = 'running', finished_at = NULL").run();
    if (!done) db.prepare("DELETE FROM idempotency WHERE verb = 'contacts_log_activity'").run();
    assert.equal(call(b.deps, 'contacts_anonymise', { workspaceId: b.workspaceId, contactId: contact.id, idempotencyKey: seed }).ok, true);
    const runId = db.prepare('SELECT id FROM automation_run').get().id;
    call(b.deps, 'retry_automation_run', { workspaceId: b.workspaceId, runId, idempotencyKey: `${seed}-r` });
    assert.deepEqual(b.runs(), [done ? ['ok', null] : ['failed', 'contact_erased']], seed);
  }
});
