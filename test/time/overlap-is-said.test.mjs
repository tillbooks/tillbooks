// @ts-nocheck
/**
 * M-P4 (US-B01.19): two entries of one person at the same time are booked and said, at the entry and again before they
 * are billed. No minute and no amount changes. Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { w0World } from '../retainers/w0-support.mjs';

let n = 0;
const key = () => `o${(n += 1)}`;
const good = (r) => {
  assert.equal(r.ok, true, JSON.stringify(r));
  return r;
};
const log = (w, startedAt, minutes, extra = {}) => good(w.call('time_log', { userId: 'user-f', projectId: w.projectId, startedAt, minutes, idempotencyKey: key(), ...extra }));
const approve = (w, ids) => {
  good(w.call('time_submit', { period: '2026-06', idempotencyKey: key() }));
  good(w.call('time_approve', { entryIds: ids, idempotencyKey: key() }));
};
const set = (w, value) =>
  w.store.db
    .prepare('INSERT OR REPLACE INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)')
    .run(w.workspaceId, 'time.overlap', JSON.stringify(value), '2026-06-01T00:00:00.000Z', 'owner');
const said = (r) => (r.warnings ?? []).filter((x) => x.code === 'entries_overlap').map((x) => x.entryId);

test('an entry over another one of the same person is taken and names it; side by side is no overlap', () => {
  const w = w0World({ tag: 'ov' });
  const a = log(w, '2026-06-10T13:00:00.000Z', 120);
  assert.equal('warnings' in a, false);
  const b = log(w, '2026-06-10T14:00:00.000Z', 120);
  assert.deepEqual(said(b), [a.entry.id]);
  assert.deepEqual(said(log(w, '2026-06-10T16:00:00.000Z', 30)), [], 'it starts when the other ends');
  assert.deepEqual(said(log(w, '2026-06-10T13:30:00.000Z', 30, { userId: 'user-g' })), [], 'another person');
  assert.deepEqual(said(log(w, '2026-06-10', 60)), [], 'a day without a clock time says nothing about when');
  const moved = good(w.call('time_update', { entryId: b.entry.id, patch: { startedAt: '2026-06-10T18:00:00.000Z' }, idempotencyKey: key() }));
  assert.deepEqual(said(moved), []);
  const back = good(w.call('time_update', { entryId: b.entry.id, patch: { startedAt: '2026-06-10T14:30:00.000Z' }, idempotencyKey: key() }));
  assert.deepEqual(said(back), [a.entry.id]);
  assert.deepEqual(said(good(w.call('time_update', { entryId: b.entry.id, patch: { notes: 'Abdichtung' }, idempotencyKey: key() }))), [], 'the time did not move');
});

test('the open hours name the minutes that stand twice, with the pair, and the sum stays', () => {
  const w = w0World({ tag: 'ob' });
  const long = log(w, '2026-06-11T08:00:00.000Z', 240).entry.id;
  const inside = log(w, '2026-06-11T09:00:00.000Z', 60).entry.id;
  const tail = log(w, '2026-06-11T11:30:00.000Z', 60).entry.id;
  const free = log(w, '2026-06-12T08:00:00.000Z', 60).entry.id;
  approve(w, [long, inside, tail, free]);
  w.store.db.prepare("UPDATE account SET vat_code_default = 'UST81' WHERE workspace_id = ? AND number = '3400'").run(w.workspaceId);
  const preview = good(w.call('billing_unbilled_preview', {}));
  assert.deepEqual(preview.overlaps, [
    { entryIds: [long, inside], userId: 'user-f', minutes: 60, from: '2026-06-11T09:00:00.000Z' },
    { entryIds: [long, tail], userId: 'user-f', minutes: 30, from: '2026-06-11T11:30:00.000Z' },
  ]);
  const made = good(w.call('billing_generate_invoice', { contactId: w.contactId, timeEntryIds: [long, inside, free], idempotencyKey: key() }));
  assert.deepEqual(made.warnings.filter((x) => x.code === 'entries_overlap'), [{ code: 'entries_overlap', entryIds: [long, inside], userId: 'user-f', minutes: 60, from: '2026-06-11T09:00:00.000Z' }]);
  set(w, 'allow');
  assert.equal('overlaps' in good(w.call('billing_unbilled_preview', {})), false);
  assert.equal(good(w.call('billing_unbilled_preview', {})).entryCount, 1);
});

test('the setting: allow says nothing, refuse takes no second entry', () => {
  const w = w0World({ tag: 'os' });
  const a = log(w, '2026-06-10T13:00:00.000Z', 120).entry.id;
  set(w, 'allow');
  assert.equal('warnings' in log(w, '2026-06-10T13:30:00.000Z', 15), false);
  set(w, 'refuse');
  const no = w.call('time_log', { userId: 'user-f', projectId: w.projectId, startedAt: '2026-06-10T14:00:00.000Z', minutes: 10, idempotencyKey: key() });
  assert.deepEqual([no.error, no.entryId], ['entries_overlap', a]);
});

test('an entry in the book of another company overlaps nothing here', () => {
  const w = w0World({ tag: 'ot' });
  const a = log(w, '2026-06-10T13:00:00.000Z', 120).entry.id;
  const db = w.store.db;
  db.exec('PRAGMA foreign_keys = OFF');
  const row = { ...db.prepare('SELECT * FROM time_entry WHERE id = ?').get(a), id: 'x-entry', workspace_id: 'ws-other', started_at: '2026-06-10T17:00:00.000Z' };
  const cols = Object.keys(row);
  db.prepare(`INSERT INTO time_entry (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map((c) => row[c]));
  assert.deepEqual(said(log(w, '2026-06-10T17:30:00.000Z', 30)), []);
});

test('an overlap across midnight is named, and refused under refuse', () => {
  const w = w0World({ tag: 'om' });
  // 23:00 to 01:00 in Zürich, then 00:30 to 01:30 of the next day.
  const night = log(w, '2026-06-10T21:00:00.000Z', 120).entry.id;
  const next = log(w, '2026-06-10T22:30:00.000Z', 60);
  assert.deepEqual(said(next), [night]);
  assert.deepEqual(said(log(w, '2026-06-10T23:30:00.000Z', 30)), [], 'it starts when the other ends');
  // The earlier one written last: it reaches into the next day.
  const w2 = w0World({ tag: 'on' });
  const later = log(w2, '2026-06-10T22:30:00.000Z', 60).entry.id;
  assert.deepEqual(said(log(w2, '2026-06-10T21:00:00.000Z', 120)), [later]);
  set(w2, 'refuse');
  assert.equal(w2.call('time_log', { userId: 'user-f', projectId: w2.projectId, startedAt: '2026-06-10T23:29:00.000Z', minutes: 10, idempotencyKey: key() }).error, 'entries_overlap');
});

test('a stopped timer names what was entered while it ran', () => {
  const w = w0World({ tag: 'ox' });
  const timer = good(w.call('time_start', { userId: 'user-f', projectId: w.projectId, idempotencyKey: key() })).entry;
  // The clock of the test stands still, so the timer began two hours ago.
  const from = Date.parse(timer.startedAt) - 120 * 60000;
  w.store.db.prepare('UPDATE time_entry SET started_at = ? WHERE id = ?').run(new Date(from).toISOString(), timer.id);
  const inside = log(w, new Date(from + 10 * 60000).toISOString(), 10).entry.id;
  const stopped = good(w.call('time_stop', { entryId: timer.id, endedAt: new Date(from + 60 * 60000).toISOString(), keepElapsed: true, idempotencyKey: key() }));
  assert.deepEqual(said(stopped), [inside]);
});

test('an hour that is on an invoice already is named when the same hour is billed again', () => {
  const w = w0World({ tag: 'oi' });
  const first = log(w, '2026-06-11T08:00:00.000Z', 60).entry.id;
  const second = log(w, '2026-06-11T08:00:00.000Z', 60).entry.id;
  const other = log(w, '2026-06-11T08:00:00.000Z', 60, { userId: 'user-g' }).entry.id;
  const free = log(w, '2026-06-11T08:30:00.000Z', 30, { billableMinutes: 0 }).entry.id;
  approve(w, [first, second, other, free]);
  w.store.db.prepare("UPDATE account SET vat_code_default = 'UST81' WHERE workspace_id = ? AND number = '3400'").run(w.workspaceId);
  const bill = (ids) => (good(w.call('billing_generate_invoice', { contactId: w.contactId, timeEntryIds: ids, idempotencyKey: key() })).warnings ?? []).filter((x) => x.code === 'entries_overlap');
  assert.deepEqual(bill([first]), []);
  const pair = { entryIds: [first, second].sort(), userId: 'user-f', minutes: 60, from: '2026-06-11T08:00:00.000Z', billedEntryId: first };
  const ordered = (list) => list.map((p) => ({ ...p, entryIds: [...p.entryIds].sort() }));
  assert.deepEqual(ordered(good(w.call('billing_unbilled_preview', {})).overlaps), [pair], 'no pair of two persons, none with an entry that bills nothing');
  assert.deepEqual(ordered(bill([second])), [{ code: 'entries_overlap', ...pair }]);
  // The book of another company holds the same hour, billed: it is nobody's here.
  const db = w.store.db;
  db.exec('PRAGMA foreign_keys = OFF');
  const third = log(w, '2026-06-15T08:00:00.000Z', 60).entry.id;
  approve(w, [third]);
  const row = { ...db.prepare('SELECT * FROM time_entry WHERE id = ?').get(third), id: 'x-billed', workspace_id: 'ws-other', status: 'billed' };
  const cols = Object.keys(row);
  db.prepare(`INSERT INTO time_entry (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map((c) => row[c]));
  assert.deepEqual(bill([third]), []);
});

test('a pair says at most what the shorter bill takes, and two entries that are billed both make none', () => {
  const w = w0World({ tag: 'oc' });
  const at = (hour, minutes, extra) => log(w, `2026-06-11T${hour}:00:00.000Z`, minutes, extra).entry.id;
  const long = at('08', 120);
  const short = at('08', 120, { billableMinutes: 45 });
  const open = at('08', 120);
  approve(w, [long, short, open]);
  w.store.db.prepare("UPDATE account SET vat_code_default = 'UST81' WHERE workspace_id = ? AND number = '3400'").run(w.workspaceId);
  const minutesOf = () => Object.fromEntries((good(w.call('billing_unbilled_preview', {})).overlaps ?? []).map((p) => [[...p.entryIds].sort().join(), p.minutes]));
  const pair = (a, b) => [a, b].sort().join();
  assert.deepEqual(minutesOf(), { [pair(long, short)]: 45, [pair(long, open)]: 120, [pair(short, open)]: 45 });
  good(w.call('billing_generate_invoice', { contactId: w.contactId, timeEntryIds: [long, short], idempotencyKey: key() }));
  assert.deepEqual(minutesOf(), { [pair(long, open)]: 120, [pair(short, open)]: 45 });
});
