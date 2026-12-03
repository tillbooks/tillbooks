/**
 * D239 (area 09, B01): the picks' business rules, one test per row (the row id leads each title).
 *
 * The conformance floor already holds §H-TENANT, idempotent-on-rows and the double-call settle over every
 * verb; this suite owns what the picks added: the Swiss work day, the billed-minutes contract B02 reads, the
 * settings and their defaults, the backward edges, the history, the import and export, the event keys.
 * Every name and figure here is synthetic (invented for the test).
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { fixedClock } from '../../dist/core/clock.js';
import { billedMinutesOf, entryValueMinor, parseDuration, roundMinutes, isoWeekOf, periodDays } from '../../dist/core/time/index.js';
import { makeContext } from '../../dist/core/context.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

function world(seed = 'd239', setup = {}) {
  const deps = freshDeps();
  if (setup.studio) deps.actor = 'studio';
  const { workspaceId } = mintWorkspace(deps, 'Atelier Feldmann GmbH', `${seed}-ws`);
  const call = (name, input) => getAction(name).run(deps, { workspaceId, ...input });
  const contact = call('create_contact', { partyRole: 'customer', name: 'Schreinerei Albrecht AG', idempotencyKey: `${seed}-contact` });
  assert.equal(contact.ok, true, JSON.stringify(contact));
  const project = call('project_create', { name: `Umbau ${seed}`, code: `P-${seed}`, contactId: contact.contact.id, idempotencyKey: `${seed}-project` });
  assert.equal(project.ok, true, JSON.stringify(project));
  const w = { deps, workspaceId, call, contactId: contact.contact.id, projectId: project.project.id, seed, n: 0 };
  w.key = () => `${seed}-k${(w.n += 1)}`;
  return w;
}

/** A setting written as a person would (the money-path keys are human-only, so the agent seat cannot). */
function setSetting(w, key, value) {
  w.deps.store.db
    .prepare('INSERT OR REPLACE INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)')
    .run(w.workspaceId, key, JSON.stringify(value), '2026-07-16T09:00:00.000Z', 'owner');
}

function card(w, input) {
  const seat = w.deps.actor;
  if (w.owner !== undefined) w.deps.actor = w.owner;
  const res = w.call('rate_card_upsert', { validFrom: '2026-01-01', idempotencyKey: w.key(), ...input });
  w.deps.actor = seat;
  assert.equal(res.ok, true, JSON.stringify(res));
  return res.rateCard;
}

function log(w, extra = {}) {
  return w.call('time_log', { userId: 'user-f', projectId: w.projectId, startedAt: '2026-07-10T09:00:00.000Z', minutes: 60, idempotencyKey: w.key(), ...extra });
}

function ok(res) {
  assert.equal(res.ok, true, JSON.stringify(res));
  return res;
}

function ctxOf(w) {
  return makeContext(w.deps.store, { workspaceId: w.workspaceId, clock: w.deps.clock, ids: w.deps.ids, actor: w.deps.actor });
}

function serviceItem(w, name = 'Beratung', extra = {}) {
  const res = w.call('create_item', { name, defaultUnitPriceMinor: 16000, kind: 'service', idempotencyKey: w.key(), ...extra });
  assert.equal(res.ok, true, JSON.stringify(res));
  return res.item?.id ?? res.itemId;
}

// ---------------------------------------------------------------------------------------------------------
// Fehler
// ---------------------------------------------------------------------------------------------------------

test('pj-te-timezone: 00:30 Zurich on 1 August is August work, at the August rate, in the August period', () => {
  const w = world('tz');
  card(w, { scope: 'default', rateMinor: 10000 });
  card(w, { scope: 'default', rateMinor: 12000, validFrom: '2026-08-01' });
  // 2026-07-31T22:30Z is 00:30 on 1 August in Zurich (summer time, UTC+2).
  const e = ok(log(w, { startedAt: '2026-07-31T22:30:00.000Z' })).entry;
  assert.equal(e.rateMinor, 12000, 'the snapshot is the Swiss day rate');
  assert.equal(w.call('time_submit', { period: '2026-07', idempotencyKey: w.key() }).error, 'nothing_to_submit');
  const sub = ok(w.call('time_submit', { period: '2026-08', idempotencyKey: w.key() }));
  assert.deepEqual(sub.entryIds, [e.id]);
  // The list's day bounds are local days too.
  const listed = ok(w.call('time_list', { from: '2026-08-01', to: '2026-08-02' }));
  assert.deepEqual(listed.entries.map((x) => x.id), [e.id]);
  assert.equal(listed.entries[0].workDay, '2026-08-01');
  // time.zone = UTC keeps the old cut.
  setSetting(w, 'time.zone', 'UTC');
  assert.equal(ok(w.call('time_list', { from: '2026-07-31', to: '2026-08-01' })).entries.length, 1);
});

test('pj-te-timer-other: stopping a colleague timer needs time.edit_others; your own never does', () => {
  const w = seated(['time.read', 'time.write'], 'tmo');
  card(w, { scope: 'default', rateMinor: 10000 });
  // The owner (studio) starts a timer for user-x; the narrow agent seat may not stop it.
  w.deps.actor = 'studio';
  const theirs = ok(w.call('time_start', { userId: 'user-x', projectId: w.projectId, idempotencyKey: w.key() })).entry;
  w.deps.actor = 'agent';
  const refused = w.call('time_stop', { entryId: theirs.id, idempotencyKey: w.key() });
  assert.equal(refused.error, 'not_your_entry', JSON.stringify(refused));
  const mine = ok(w.call('time_start', { userId: 'agent', projectId: w.projectId, idempotencyKey: w.key() })).entry;
  ok(w.call('time_stop', { entryId: mine.id, idempotencyKey: w.key() }));
});

test('pj-te-double: one idempotency key per submit makes a double click one entry', () => {
  const w = world('dbl');
  card(w, { scope: 'default', rateMinor: 10000 });
  const a = ok(log(w, { idempotencyKey: 'same-click' }));
  const b = ok(log(w, { idempotencyKey: 'same-click' }));
  assert.equal(a.entry.id, b.entry.id);
  assert.equal(ok(w.call('time_list', {})).entries.length, 1);
});

test('pj-appr-own: Einreichen submits only the caller own month; another person needs time.edit_others', () => {
  const w = seated(['time.read', 'time.write'], 'own');
  card(w, { scope: 'default', rateMinor: 10000 });
  w.deps.actor = 'studio';
  ok(log(w, { userId: 'user-x' }));
  w.deps.actor = 'agent';
  const mine = ok(log(w, { userId: 'agent' })).entry;
  const sub = ok(w.call('time_submit', { period: '2026-07', idempotencyKey: w.key() }));
  assert.deepEqual(sub.entryIds, [mine.id], 'only my own entry moved');
  assert.equal(w.call('time_submit', { period: '2026-07', userId: 'user-x', idempotencyKey: w.key() }).error, 'not_your_entry');
  assert.equal(w.call('time_submit', { period: '2026-07', allUsers: true, idempotencyKey: w.key() }).error, 'not_your_entry');
});

test('pj-appr-lock-new: a locked month refuses new time unless an audited reason is given; allow restores it', () => {
  const w = world('lock');
  card(w, { scope: 'default', rateMinor: 10000 });
  const e = ok(log(w)).entry;
  ok(w.call('time_submit', { period: '2026-07', idempotencyKey: w.key() }));
  ok(w.call('time_approve', { entryIds: [e.id], idempotencyKey: w.key() }));
  ok(w.call('time_lock', { period: '2026-07', idempotencyKey: w.key() }));
  const refused = log(w, { startedAt: '2026-07-20T09:00:00.000Z' });
  assert.equal(refused.error, 'period_locked', JSON.stringify(refused));
  const forced = ok(log(w, { startedAt: '2026-07-20T09:00:00.000Z', overrideReason: 'Nachtrag vom Kunden bestätigt' })).entry;
  assert.equal(forced.overrideReason, 'Nachtrag vom Kunden bestätigt');
  const trail = ok(w.call('time_history', { entryId: forced.id }));
  assert.equal(trail.events[0].reason, 'Nachtrag vom Kunden bestätigt', 'the reason is in the history');
  // Another month is open.
  ok(log(w, { startedAt: '2026-08-03T09:00:00.000Z' }));
  // Moving an entry INTO the locked month is new time there.
  const aug = ok(log(w, { startedAt: '2026-08-04T09:00:00.000Z' })).entry;
  assert.equal(w.call('time_update', { entryId: aug.id, patch: { startedAt: '2026-07-21T09:00:00.000Z' }, idempotencyKey: w.key() }).error, 'period_locked');
  setSetting(w, 'time.locked_month_new', 'allow');
  ok(log(w, { startedAt: '2026-07-22T09:00:00.000Z' }));
});

test('pj-rate-redate: an entry moved to another day takes that day rate; keep keeps it', () => {
  const w = world('redate');
  card(w, { scope: 'default', rateMinor: 10000 });
  card(w, { scope: 'default', rateMinor: 13000, validFrom: '2026-09-01' });
  const e = ok(log(w)).entry;
  assert.equal(e.rateMinor, 10000);
  const moved = ok(w.call('time_update', { entryId: e.id, patch: { startedAt: '2026-09-02T09:00:00.000Z' }, idempotencyKey: w.key() })).entry;
  assert.equal(moved.rateMinor, 13000);
  setSetting(w, 'time.redate_rate', 'keep');
  const back = ok(w.call('time_update', { entryId: e.id, patch: { startedAt: '2026-07-11T09:00:00.000Z' }, idempotencyKey: w.key() })).entry;
  assert.equal(back.rateMinor, 13000, 'keep: the captured rate stays');
});

test('pj-use-closed: a paused or closed project asks for a reason; refuse refuses; a draft takes time', () => {
  const w = world('closed');
  card(w, { scope: 'default', rateMinor: 10000 });
  ok(w.call('project_set_status', { projectId: w.projectId, status: 'active', idempotencyKey: w.key() }));
  ok(w.call('project_set_status', { projectId: w.projectId, status: 'on_hold', idempotencyKey: w.key() }));
  const refused = log(w);
  assert.equal(refused.error, 'project_not_open');
  assert.equal(refused.needs, 'overrideReason');
  ok(log(w, { overrideReason: 'Abschlussarbeiten vereinbart' }));
  setSetting(w, 'time.closed_project', 'refuse');
  assert.equal(log(w, { overrideReason: 'trotzdem' }).error, 'project_not_open');
  setSetting(w, 'time.closed_project', 'allow');
  ok(log(w));
});

test('pj-agent-event-keys: two submits in one month are two occurrences, a replay is one', () => {
  const w = world('evk');
  card(w, { scope: 'default', rateMinor: 10000 });
  ok(log(w));
  const first = ok(w.call('time_submit', { period: '2026-07' }));
  ok(log(w, { startedAt: '2026-07-12T09:00:00.000Z' }));
  const second = ok(w.call('time_submit', { period: '2026-07' }));
  assert.notEqual(first.submitRef, second.submitRef);
  assert.match(first.submitRef, /^2026-07:/);
});

// ---------------------------------------------------------------------------------------------------------
// The B02 contract and the money rows
// ---------------------------------------------------------------------------------------------------------

test('pj-te-billable-split + pj-te-rounding: billedMinutesOf is the split then the rounding, and time_list values by it', () => {
  const w = world('bill');
  card(w, { scope: 'default', rateMinor: 15000 });
  const e = ok(log(w, { minutes: 120, billableMinutes: 87 })).entry;
  assert.equal(e.minutes, 120, 'the real minutes stay');
  assert.equal(e.billableMinutes, 87);
  const ctx = ctxOf(w);
  assert.equal(billedMinutesOf(ctx, { minutes: 120, billable_minutes: 87 }), 87, 'default: no rounding');
  assert.equal(billedMinutesOf(ctx, { minutes: 50, billable_minutes: null }), 50, 'NULL = all minutes');
  assert.equal(billedMinutesOf(ctx, { minutes: null }), 0, 'a running timer bills nothing');
  setSetting(w, 'time.rounding_step', '15');
  assert.equal(billedMinutesOf(ctx, { minutes: 120, billable_minutes: 87 }), 90, 'up to 15');
  setSetting(w, 'time.rounding_mode', 'commercial');
  assert.equal(billedMinutesOf(ctx, { minutes: 120, billable_minutes: 87 }), 90);
  assert.equal(billedMinutesOf(ctx, { minutes: 82 }), 75, 'commercial: 82 is nearer 75');
  const listed = ok(w.call('time_list', {}));
  const row = listed.entries[0];
  assert.equal(row.billedMinutes, 90);
  assert.equal(row.valueMinor, entryValueMinor(billedMinutesOf(ctx, { minutes: 120, billable_minutes: 87 }), 15000));
  assert.equal(row.valueMinor, 22500);
  assert.equal(listed.billableMinor, 22500, 'the total is the sum of the per-entry values');
  assert.equal(log(w, { minutes: 30, billableMinutes: 31 }).error, 'invalid_input', 'billed may not exceed worked');
});

test('pj-te-rounding: roundMinutes steps up or commercially and leaves none alone', () => {
  assert.equal(roundMinutes(7, 'none', 'up'), 7);
  assert.equal(roundMinutes(7, '6', 'up'), 12);
  assert.equal(roundMinutes(7, '6', 'commercial'), 6);
  assert.equal(roundMinutes(9, '6', 'commercial'), 12, 'half up');
  assert.equal(roundMinutes(31, '30', 'up'), 60);
  assert.equal(roundMinutes(44, '30', 'commercial'), 30);
});

test('pj-appr-off: under time.approval off logged time is approved, a running timer is not, and it stays editable', () => {
  const w = world('aoff');
  card(w, { scope: 'default', rateMinor: 10000 });
  setSetting(w, 'time.approval', 'off');
  const logged = ok(log(w)).entry;
  assert.equal(logged.status, 'approved');
  const edited = ok(w.call('time_update', { entryId: logged.id, patch: { minutes: 45 }, idempotencyKey: w.key() })).entry;
  assert.equal(edited.minutes, 45);
  assert.equal(edited.status, 'approved');
  const timer = ok(w.call('time_start', { userId: 'user-g', projectId: w.projectId, idempotencyKey: w.key() })).entry;
  assert.equal(timer.status, 'open', 'a running timer is never approved');
  w.deps.clock = fixedClock('2026-07-16T01:00:00.000Z');
  const stopped = ok(w.call('time_stop', { entryId: timer.id, idempotencyKey: w.key() })).entry;
  assert.equal(stopped.status, 'approved');
});

test('pj-te-timer-long: a timer over the bound asks for the real end; endedAt or keepElapsed answers', () => {
  const w = world('long');
  card(w, { scope: 'default', rateMinor: 10000 });
  const t = ok(w.call('time_start', { userId: 'user-f', projectId: w.projectId, idempotencyKey: w.key() })).entry;
  w.deps.clock = fixedClock('2026-07-16T11:00:00.000Z');
  const asked = w.call('time_stop', { entryId: t.id, idempotencyKey: w.key() });
  assert.equal(asked.error, 'timer_too_long');
  assert.equal(asked.elapsedMinutes, 660);
  assert.equal(asked.limit, 600);
  assert.equal(w.call('time_stop', { entryId: t.id, endedAt: '2026-07-16T12:00:00.000Z', idempotencyKey: w.key() }).error, 'invalid_input', 'not in the future');
  const real = ok(w.call('time_stop', { entryId: t.id, endedAt: '2026-07-16T08:15:00.000Z', idempotencyKey: w.key() })).entry;
  assert.equal(real.minutes, 495);
  setSetting(w, 'time.timer_max_minutes', 0);
  const t2 = ok(w.call('time_start', { userId: 'user-f', projectId: w.projectId, idempotencyKey: w.key() })).entry;
  w.deps.clock = fixedClock('2026-07-17T11:00:00.000Z');
  ok(w.call('time_stop', { entryId: t2.id, idempotencyKey: w.key() }));
});

test('pj-task-activity + pj-rate-activity: an entry names a service item, and an activity card prices it', () => {
  const w = world('act');
  card(w, { scope: 'default', rateMinor: 10000 });
  const itemId = serviceItem(w, 'Montage');
  const product = serviceItem(w, 'Schrauben', { kind: 'product' });
  card(w, { scope: 'activity', scopeRef: itemId, rateMinor: 14000 });
  const e = ok(log(w, { itemId })).entry;
  assert.equal(e.itemId, itemId);
  assert.equal(e.rateScope, 'activity');
  assert.equal(e.rateMinor, 14000);
  assert.equal(log(w, { itemId: product }).error, 'item_not_service');
  assert.equal(log(w, { itemId: 'item_nope' }).error, 'item_not_found');
  // Changing the activity re-snapshots; removing it falls back to default.
  const plain = ok(w.call('time_update', { entryId: e.id, patch: { itemId: null }, idempotencyKey: w.key() })).entry;
  assert.equal(plain.rateMinor, 10000);
  assert.equal(ok(w.call('time_list', { itemId })).entries.length, 0);
});

test('pj-rate-basis: time.rate_precedence reorders which card wins', () => {
  const w = world('basis');
  const itemId = serviceItem(w, 'Reise');
  card(w, { scope: 'project', scopeRef: w.projectId, rateMinor: 12000 });
  card(w, { scope: 'activity', scopeRef: itemId, rateMinor: 9000 });
  card(w, { scope: 'employee', scopeRef: 'user-f', rateMinor: 11000 });
  assert.equal(ok(log(w, { itemId })).entry.rateScope, 'project', 'default: project before activity');
  setSetting(w, 'time.rate_precedence', 'activity_first');
  assert.equal(ok(log(w, { itemId })).entry.rateScope, 'activity');
  setSetting(w, 'time.rate_precedence', 'employee_first');
  assert.equal(ok(log(w, { itemId })).entry.rateScope, 'employee');
});

test('pj-rate-basis per project: one project resolves by its own basis; null follows the workspace again', () => {
  const w = world('pbasis');
  const itemId = serviceItem(w, 'Montage');
  card(w, { scope: 'project', scopeRef: w.projectId, rateMinor: 12000 });
  card(w, { scope: 'activity', scopeRef: itemId, rateMinor: 9000 });
  assert.equal(ok(log(w, { itemId })).entry.rateScope, 'project');
  const set = ok(w.call('time_project_rate_basis_set', { projectId: w.projectId, basis: 'activity_first', idempotencyKey: w.key() }));
  assert.equal(set.previousBasis, null);
  assert.equal(ok(log(w, { itemId })).entry.rateScope, 'activity');
  assert.equal(w.call('time_project_rate_basis_set', { projectId: w.projectId, basis: 'cheapest', idempotencyKey: w.key() }).error, 'invalid_input');
  ok(w.call('time_project_rate_basis_set', { projectId: w.projectId, basis: null, idempotencyKey: w.key() }));
  assert.equal(ok(log(w, { itemId })).entry.rateScope, 'project');
});

test('pj-rate-day + pj-rate-overhead: a day rate snapshots its hourly figure; the cost carries the overhead', () => {
  const w = world('day');
  card(w, { scope: 'default', rateMinor: 120000, costRateMinor: 64000, unit: 'day' });
  const e = ok(log(w)).entry;
  assert.equal(e.rateMinor, 15000, '1200 a day over 480 minutes is 150 an hour');
  assert.equal(e.costRateMinor, 8000);
  assert.equal(e.rateUnit, 'day');
  setSetting(w, 'time.cost_overhead_percent', 25);
  assert.equal(ok(log(w)).entry.costRateMinor, 10000, '80 plus 25 percent');
  setSetting(w, 'time.minutes_per_day', 600);
  assert.equal(ok(log(w)).entry.rateMinor, 12000);
});

test('pj-rate-visible: under managers a seat without the rate right reads hours, not prices', () => {
  const w = seated(['time.read', 'time.write'], 'vis');
  card(w, { scope: 'default', rateMinor: 10000 });
  ok(log(w, { userId: 'agent' }));
  assert.equal(ok(w.call('time_list', {})).entries[0].rateMinor, 10000, 'default all');
  setSetting(w, 'time.rates_visible', 'managers');
  const hidden = ok(w.call('time_list', {}));
  assert.equal(hidden.entries[0].rateMinor, null);
  assert.equal(hidden.entries[0].valueMinor, null);
  assert.equal(hidden.billableMinor, null);
  assert.equal(hidden.ratesHidden, true);
  w.deps.actor = 'studio';
  assert.equal(ok(w.call('time_list', {})).entries[0].rateMinor, 10000, 'the owner still sees it');
});

// ---------------------------------------------------------------------------------------------------------
// Capture
// ---------------------------------------------------------------------------------------------------------

test('pj-te-duration: 1,5 and 1.5 and 1:30 and 90 all read as 90 minutes', () => {
  for (const s of ['1,5', '1.5', '1:30', '90', '1h30', '1,5h', ' 90 ']) assert.equal(parseDuration(s), 90, s);
  assert.equal(parseDuration('45m'), 45);
  assert.equal(parseDuration('2h'), 120);
  for (const s of ['', 'abc', '1:75', '-5', '1,5,5']) assert.equal(parseDuration(s), null, s);
  const w = world('dur');
  card(w, { scope: 'default', rateMinor: 10000 });
  const e = ok(w.call('time_log', { userId: 'user-f', projectId: w.projectId, startedAt: '2026-07-10', duration: '1,5', idempotencyKey: w.key() })).entry;
  assert.equal(e.minutes, 90);
  assert.equal(ok(w.call('time_update', { entryId: e.id, patch: { duration: '0:45' }, idempotencyKey: w.key() })).entry.minutes, 45);
});

test('pj-te-startend: from and to make the minutes', () => {
  const w = world('se');
  card(w, { scope: 'default', rateMinor: 10000 });
  const e = ok(w.call('time_log', { userId: 'user-f', projectId: w.projectId, startedAt: '2026-07-10T07:00:00.000Z', endedAt: '2026-07-10T09:15:00.000Z', idempotencyKey: w.key() })).entry;
  assert.equal(e.minutes, 135);
  assert.equal(w.call('time_log', { userId: 'user-f', projectId: w.projectId, startedAt: '2026-07-10T07:00:00.000Z', endedAt: '2026-07-10T06:00:00.000Z', idempotencyKey: w.key() }).error, 'invalid_minutes');
});

test('pj-te-policy: a day cap and the overlap rule, both off by default', () => {
  const w = world('pol');
  card(w, { scope: 'default', rateMinor: 10000 });
  ok(log(w, { minutes: 300 }));
  ok(log(w, { minutes: 300 }), 'no cap and overlaps allowed by default');
  setSetting(w, 'time.max_minutes_per_day', 660);
  assert.equal(log(w, { minutes: 120 }).error, 'day_limit_exceeded');
  ok(log(w, { minutes: 60 }));
  setSetting(w, 'time.max_minutes_per_day', 0);
  setSetting(w, 'time.overlap', 'refuse');
  assert.equal(log(w, { startedAt: '2026-07-10T10:00:00.000Z', minutes: 30 }).error, 'entries_overlap');
  ok(log(w, { startedAt: '2026-07-11T10:00:00.000Z', minutes: 30 }));
});

test('pj-task-required: an entry may need an activity, a note, or both', () => {
  const w = world('req');
  card(w, { scope: 'default', rateMinor: 10000 });
  setSetting(w, 'time.entry_requires', 'both');
  assert.equal(log(w).error, 'activity_required');
  const itemId = serviceItem(w);
  assert.equal(log(w, { itemId }).error, 'note_required');
  ok(log(w, { itemId, notes: 'Werkstattplan' }));
});

test('pj-te-external + pj-task-contact-person + pj-te-travel: references and travel ride the entry', () => {
  const w = world('ext');
  card(w, { scope: 'default', rateMinor: 10000 });
  const person = ok(w.call('create_contact', { partyRole: 'customer', name: 'Lea Brunner', idempotencyKey: w.key() })).contact.id;
  const e = ok(log(w, { externalRef: 'TICKET-4711', contactPersonId: person, travelMinutes: 40, travelKm: 23, travelCostMinor: 1610 })).entry;
  assert.deepEqual([e.externalRef, e.contactPersonId, e.travelMinutes, e.travelKm, e.travelCostMinor], ['TICKET-4711', person, 40, 23, 1610]);
  assert.equal(log(w, { contactPersonId: 'contact_nope' }).error, 'contact_not_found');
  assert.equal(log(w, { travelKm: -3 }).error, 'invalid_input');
});

test('pj-te-others: editing another person entry needs time.edit_others, which time.write roles hold', () => {
  const w = seated(['time.read', 'time.write'], 'oth');
  card(w, { scope: 'default', rateMinor: 10000 });
  w.deps.actor = 'studio';
  const theirs = ok(log(w, { userId: 'user-x' })).entry;
  w.deps.actor = 'agent';
  assert.equal(w.call('time_update', { entryId: theirs.id, patch: { minutes: 30 }, idempotencyKey: w.key() }).error, 'not_your_entry');
  assert.equal(w.call('time_delete', { entryId: theirs.id, idempotencyKey: w.key() }).error, 'not_your_entry');
  assert.equal(log(w, { userId: 'user-x' }).error, 'not_your_entry');
  const w2 = seated(['time.read', 'time.write', 'time.edit_others'], 'oth2');
  card(w2, { scope: 'default', rateMinor: 10000 });
  w2.deps.actor = 'studio';
  const theirs2 = ok(log(w2, { userId: 'user-x' })).entry;
  w2.deps.actor = 'agent';
  ok(w2.call('time_update', { entryId: theirs2.id, patch: { minutes: 30 }, idempotencyKey: w2.key() }));
});

test('pj-te-history: every write appends who changed what, and the trail outlives a delete', () => {
  const w = world('hist');
  card(w, { scope: 'default', rateMinor: 10000 });
  const e = ok(log(w)).entry;
  ok(w.call('time_update', { entryId: e.id, patch: { minutes: 75, notes: 'Pläne' }, idempotencyKey: w.key() }));
  ok(w.call('time_delete', { entryId: e.id, idempotencyKey: w.key() }));
  const trail = ok(w.call('time_history', { entryId: e.id }));
  assert.deepEqual(trail.events.map((x) => x.action), ['time_log', 'time_update', 'time_delete']);
  assert.deepEqual(trail.events[1].changes.minutes, [60, 75]);
  assert.deepEqual(trail.events[1].changes.notes, [null, 'Pläne']);
  assert.equal(trail.events[1].actor, 'agent');
});

// ---------------------------------------------------------------------------------------------------------
// Approval
// ---------------------------------------------------------------------------------------------------------

test('pj-appr-select: approve one person submitted time of a period', () => {
  const w = world('sel');
  card(w, { scope: 'default', rateMinor: 10000 });
  const f = ok(log(w)).entry;
  const g = ok(log(w, { userId: 'user-g' })).entry;
  ok(w.call('time_submit', { period: '2026-07', idempotencyKey: w.key() }));
  const res = ok(w.call('time_approve', { userId: 'user-g', period: '2026-07', idempotencyKey: w.key() }));
  assert.deepEqual(res.approvedEntryIds, [g.id]);
  const listed = ok(w.call('time_list', {}));
  assert.equal(listed.entries.find((x) => x.id === f.id).status, 'submitted');
});

test('pj-appr-four-eyes: under on, no one approves their own time', () => {
  const w = world('eyes');
  card(w, { scope: 'default', rateMinor: 10000 });
  const own = ok(log(w, { userId: 'agent' })).entry;
  ok(w.call('time_submit', { period: '2026-07', idempotencyKey: w.key() }));
  setSetting(w, 'time.four_eyes', 'on');
  assert.equal(w.call('time_approve', { entryIds: [own.id], idempotencyKey: w.key() }).error, 'self_approval');
  setSetting(w, 'time.four_eyes', 'off');
  ok(w.call('time_approve', { entryIds: [own.id], idempotencyKey: w.key() }));
});

test('pj-appr-reject + pj-appr-reopen: back to open with a reason, never out of billed', () => {
  const w = world('rej');
  card(w, { scope: 'default', rateMinor: 10000 });
  const e = ok(log(w)).entry;
  ok(w.call('time_submit', { period: '2026-07', idempotencyKey: w.key() }));
  assert.equal(w.call('time_reject', { entryIds: [e.id], reason: '  ', idempotencyKey: w.key() }).error, 'invalid_input');
  ok(w.call('time_reject', { entryIds: [e.id], reason: 'Falsches Projekt', idempotencyKey: w.key() }));
  const back = ok(w.call('time_list', {})).entries[0];
  assert.equal(back.status, 'open');
  assert.equal(back.returnReason, 'Falsches Projekt');
  ok(w.call('time_submit', { period: '2026-07', idempotencyKey: w.key() }));
  ok(w.call('time_approve', { entryIds: [e.id], idempotencyKey: w.key() }));
  assert.equal(w.call('time_reopen', { entryIds: [e.id], reason: 'zu früh', idempotencyKey: w.key() }).error, 'reopen_disabled');
  setSetting(w, 'time.reopen_approval', 'on');
  ok(w.call('time_lock', { period: '2026-07', idempotencyKey: w.key() }));
  ok(w.call('time_reopen', { entryIds: [e.id], reason: 'Korrektur nach Prüfung', idempotencyKey: w.key() }));
  const reopened = ok(w.call('time_list', {})).entries[0];
  assert.equal(reopened.status, 'open');
  assert.equal(reopened.lockedAt, null);
  // A reopened entry in a locked month stays editable where it is.
  ok(w.call('time_update', { entryId: e.id, patch: { minutes: 50 }, idempotencyKey: w.key() }));
  // Billed time never reopens.
  w.deps.store.db.prepare("UPDATE time_entry SET status = 'billed', invoice_line_id = 'line_x' WHERE id = ?").run(e.id);
  assert.equal(w.call('time_reject', { entryIds: [e.id], reason: 'x', idempotencyKey: w.key() }).error, 'invalid_transition');
  assert.equal(w.call('time_reopen', { entryIds: [e.id], reason: 'x', idempotencyKey: w.key() }).error, 'invalid_transition');
});

test('pj-appr-week: submit and lock take an ISO week, cut in the book zone', () => {
  assert.equal(isoWeekOf('2026-07-10'), '2026-W28');
  assert.equal(isoWeekOf('2027-01-01'), '2026-W53');
  assert.deepEqual(periodDays('2026-W28'), { fromDay: '2026-07-06', toDay: '2026-07-13' });
  const w = world('week');
  card(w, { scope: 'default', rateMinor: 10000 });
  const inWeek = ok(log(w)).entry;
  ok(log(w, { startedAt: '2026-07-14T09:00:00.000Z' }));
  const sub = ok(w.call('time_submit', { period: '2026-W28', idempotencyKey: w.key() }));
  assert.deepEqual(sub.entryIds, [inWeek.id]);
  ok(w.call('time_approve', { entryIds: [inWeek.id], idempotencyKey: w.key() }));
  ok(w.call('time_lock', { period: '2026-W28', idempotencyKey: w.key() }));
  assert.equal(log(w, { startedAt: '2026-07-07T09:00:00.000Z' }).error, 'period_locked');
  ok(log(w, { startedAt: '2026-07-15T09:00:00.000Z' }), 'the next week is open');
  assert.equal(w.call('time_submit', { period: '2026-W54', idempotencyKey: w.key() }).error, 'invalid_input');
});

test('pj-appr-lockdate: work before time.lock_before is closed like a locked month', () => {
  const w = world('lockdate');
  card(w, { scope: 'default', rateMinor: 10000 });
  setSetting(w, 'time.lock_before', '2026-07-01');
  const refused = log(w, { startedAt: '2026-06-30T09:00:00.000Z' });
  assert.equal(refused.error, 'period_locked');
  assert.equal(refused.why, 'lock_date');
  ok(log(w, { startedAt: '2026-06-30T09:00:00.000Z', overrideReason: 'Nachtrag Juni' }));
  ok(log(w, { startedAt: '2026-07-01T09:00:00.000Z' }));
});

test('pj-appr-why: a frozen entry says approved on and by, locked on, billed on which document', () => {
  const w = world('why');
  card(w, { scope: 'default', rateMinor: 10000 });
  const e = ok(log(w)).entry;
  assert.equal(ok(w.call('time_list', {})).entries[0].frozenBy, null, 'an open entry is not frozen');
  ok(w.call('time_submit', { period: '2026-07', idempotencyKey: w.key() }));
  ok(w.call('time_approve', { entryIds: [e.id], idempotencyKey: w.key() }));
  const why = ok(w.call('time_list', {})).entries[0].frozenBy;
  assert.equal(why.status, 'approved');
  assert.equal(why.approvedBy, 'agent');
  assert.equal(typeof why.approvedAt, 'string');
  assert.equal(why.documentId, null);
});

test('pj-perm-approve: a custom lead role holding time.approve approves without being owner or Treuhänder', () => {
  const w = seated(['time.read', 'time.approve'], 'lead');
  card(w, { scope: 'default', rateMinor: 10000 });
  w.deps.actor = 'studio';
  const e = ok(log(w, { userId: 'user-x' })).entry;
  ok(w.call('time_submit', { period: '2026-07', allUsers: true, idempotencyKey: w.key() }));
  w.deps.actor = 'agent';
  ok(w.call('time_approve', { entryIds: [e.id], idempotencyKey: w.key() }));
});

// ---------------------------------------------------------------------------------------------------------
// Import and export
// ---------------------------------------------------------------------------------------------------------

test('pj-io-import-time: preview names every line, commit writes the importable ones under the preview hash', () => {
  const w = world('imp');
  card(w, { scope: 'default', rateMinor: 10000 });
  const csv = 'Datum;Projekt;Dauer;Notiz;Verrechenbar\n06.07.2026;P-imp;1,5;Planung;ja\n07.07.2026;P-imp;0:45;Besprechung;nein\n08.07.2026;P-unbekannt;2;Fehler;ja\n';
  const preview = ok(w.call('time_import_preview', { csv, userId: 'user-f' }));
  assert.equal(preview.importable, 2);
  assert.equal(preview.refused, 1);
  assert.equal(preview.lines[2].error, 'project_not_found');
  assert.equal(preview.totalMinutes, 135);
  assert.equal(w.call('time_import_commit', { csv: `${csv}x`, userId: 'user-f', expectPreviewSha256: preview.previewSha256, idempotencyKey: w.key() }).error, 'preview_stale');
  const done = ok(w.call('time_import_commit', { csv, userId: 'user-f', expectPreviewSha256: preview.previewSha256, idempotencyKey: w.key() }));
  assert.equal(done.importedCount, 2);
  assert.deepEqual(done.refusedLines, [4]);
  const listed = ok(w.call('time_list', {}));
  assert.deepEqual(listed.entries.map((e) => [e.workDay, e.minutes, e.billable]).sort(), [['2026-07-06', 90, true], ['2026-07-07', 45, false]]);
  assert.equal(ok(w.call('time_history', { entryId: listed.entries[0].id })).events[0].action, 'time_import_commit');
});

test('pj-io-import-time: a line the guards refuse at commit rolls the whole import back', () => {
  const w = world('imp2');
  card(w, { scope: 'default', rateMinor: 10000 });
  setSetting(w, 'time.entry_requires', 'note');
  const csv = 'date,project,hours,notes\n2026-07-06,P-imp2,2,Plan\n2026-07-07,P-imp2,1,\n';
  const preview = ok(w.call('time_import_preview', { csv, userId: 'user-f' }));
  assert.equal(preview.importable, 2);
  assert.equal(preview.totalMinutes, 180, 'an hours column reads whole hours');
  const res = w.call('time_import_commit', { csv, userId: 'user-f', expectPreviewSha256: preview.previewSha256, idempotencyKey: w.key() });
  assert.equal(res.error, 'import_line_refused');
  assert.equal(res.line, 3);
  assert.equal(ok(w.call('time_list', {})).entries.length, 0, 'nothing was written');
});

test('pj-io-export: the sheet as CSV, one line per entry, money in francs', () => {
  const w = world('exp');
  card(w, { scope: 'default', rateMinor: 15000 });
  ok(log(w, { minutes: 90, notes: 'Plan; Entwurf' }));
  const out = ok(w.call('time_export', {}));
  const lines = out.csv.trim().split('\n');
  assert.equal(out.rowCount, 1);
  assert.match(lines[0], /^Datum;Projekt;Projektname;Person;Minuten/);
  assert.equal(lines[1], '2026-07-10;P-exp;Umbau exp;user-f;90;90;ja;150.00;CHF;225.00;open;;"Plan; Entwurf"');
});

/**
 * A provisioned workspace (owner `studio`) where the `agent` seat holds a custom role with `capabilities`
 * (the A24 permission-boundary recipe: invite, then narrow the agent's own seat).
 */
function seated(capabilities, seed) {
  const w = world(seed, { studio: true });
  const role = ok(getAction('define_role').run(w.deps, { workspaceId: w.workspaceId, name: `Rolle ${seed}`, capabilities, idempotencyKey: `${seed}-role` }));
  ok(getAction('invite_member').run(w.deps, { workspaceId: w.workspaceId, email: `${seed}@beispiel.ch`, role: role.roleId, idempotencyKey: `${seed}-invite` }));
  const seat = getAction('list_members').run(w.deps, { workspaceId: w.workspaceId }).members.find((m) => m.actorId === 'agent');
  assert.ok(seat !== undefined, 'the agent was not seated');
  ok(getAction('set_role').run(w.deps, { workspaceId: w.workspaceId, memberId: seat.memberId, role: role.roleId }));
  w.deps.actor = 'agent';
  w.owner = 'studio';
  return w;
}
