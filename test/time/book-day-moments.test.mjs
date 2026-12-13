// @ts-nocheck
/**
 * Critic r2 R2-1 on engine-book-day: "a stored bare day compared as text with an instant (or the reverse)".
 *
 * Some columns hold what the person wrote, a bare day (`2027-01-01`) or an instant: `task.reminder_at`,
 * `task.snoozed_until`, `task.due_at`, `sign_request.expires_at`, the `occurredAt` of a contact activity, the edges of a
 * notification digest window. The rule (`src/core/time/day.ts`, `momentReached` / `momentMs` / `momentAfter`): a bare
 * day means the START of that BOOK day and is compared with the book's day of the clock; an instant is compared with
 * the clock as a point in time. Under `time.zone = UTC` every answer is develop's, byte for byte.
 *
 * The instant of the finding: 2026-12-31T23:30:00.000Z, which is 00:30 on 01.01.2027 in a Zurich book.
 *
 * Also here: an offset-less `asOf` in a Zurich book (critic r2 residue): a wall-clock reading is the book's, never the
 * machine's `TZ`; and the pinned EBD-4 rule for `dayInZone` / `workDayOf` / `documentDayOf` under UTC.
 *
 * And the mechanical half: every file that reads one of the mixed columns compares it only through the chokepoint
 * (a static scan of the files that name them; a new comparison written as text fails here).
 *
 * SYNTHETIC BY CONSTRUCTION: an invented book and invented task titles.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { getAction } from '../../dist/api/registry.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { makeContext } from '../../dist/core/context.js';
import { bookDayOf, bookInstantOf, dayInZone, momentAfter, momentMs, momentReached, workDayOf } from '../../dist/core/time/day.js';

const call = (deps, name, input) => getAction(name).run(deps, input);
const SETUP = '2026-12-20T09:00:00.000Z';
/** 00:30 on 01.01.2027 in Zurich, still 31.12 in UTC. */
const AFTER_LOCAL_MIDNIGHT = '2026-12-31T23:30:00.000Z';

function must(res, what) {
  assert.equal(res?.ok, true, `${what} failed: ${JSON.stringify(res)}`);
  return res;
}

let seq = 0;
function book(zone) {
  const seed = `mom${++seq}`;
  let now = SETUP;
  const clock = { now: () => now, set: (iso) => (now = iso) };
  const store = new SqliteStore({ clock });
  const deps = { store, clock, ids: sequenceIdGen(), actor: 'studio' };
  const workspaceId = must(call(deps, 'create_workspace', { name: `Moment ${seed}`, idempotencyKey: `${seed}-ws` }), 'ws').workspaceId;
  store.db
    .prepare('INSERT OR REPLACE INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)')
    .run(workspaceId, 'time.zone', JSON.stringify(zone), SETUP, 'owner');
  const w = { seed, deps, store, clock, workspaceId, serial: 0 };
  w.key = (p) => `${seed}-${p}-${++w.serial}`;
  w.at = (iso, name, input = {}) => {
    clock.set(iso);
    return call(deps, name, { workspaceId, ...input });
  };
  w.ctx = () => makeContext(store, { workspaceId, actor: 'studio', clock, ids: deps.ids });
  return w;
}

function task(w, extra) {
  return must(w.at(SETUP, 'tasks_create', { title: 'Jahresabschluss vorbereiten', assigneeUserId: 'studio', idempotencyKey: w.key('t'), ...extra }), 'tasks_create').taskId;
}

// --- tasks_reminders_due: the finding itself ------------------------------------------------------------------------

test('R2-1: Zurich book at 00:30 on 01.01, a reminder written as the day 01.01 is due (the answer says today is 01.01)', () => {
  const w = book('Europe/Zurich');
  const id = task(w, { dueAt: '2027-01-01', reminderAt: '2027-01-01' });
  const res = must(w.at(AFTER_LOCAL_MIDNIGHT, 'tasks_reminders_due', {}), 'tasks_reminders_due');
  assert.deepEqual(res.items.map((t) => t.id), [id], 'the 01.01 reminder is due from the first instant of the book day 01.01');
  assert.equal(res.items[0].bucket, 'today');
  // One hour earlier (23:30 on 31.12 locally) it is not due yet.
  assert.deepEqual(must(w.at('2026-12-31T22:30:00.000Z', 'tasks_reminders_due', {}), 'early').items, []);
});

test('R2-1: Zurich book, a snooze written as a day lifts from the first instant of that book day', () => {
  const w = book('Europe/Zurich');
  const id = task(w, { dueAt: '2027-01-05', reminderAt: '2026-12-21' });
  must(w.at(SETUP, 'tasks_snooze', { taskId: id, until: '2027-01-01', idempotencyKey: w.key('sn') }), 'tasks_snooze');
  assert.deepEqual(must(w.at('2026-12-31T22:30:00.000Z', 'tasks_reminders_due', {}), 'before').items, []);
  assert.deepEqual(must(w.at(AFTER_LOCAL_MIDNIGHT, 'tasks_reminders_due', {}), 'after').items.map((t) => t.id), [id]);
});

test('R2-1: an instant reminder is compared as a point in time, whatever offset the asOf is written in', () => {
  const w = book('Europe/Zurich');
  const id = task(w, { dueAt: '2027-01-05', reminderAt: '2026-12-31T23:45:00.000Z' });
  // 00:30+01:00 on 01.01 is 23:30Z: fifteen minutes before the reminder. As text it would sort after it.
  assert.deepEqual(must(w.at(SETUP, 'tasks_reminders_due', { asOf: '2027-01-01T00:30:00+01:00' }), 'before').items, []);
  assert.deepEqual(must(w.at(SETUP, 'tasks_reminders_due', { asOf: '2027-01-01T00:50:00+01:00' }), 'after').items.map((t) => t.id), [id]);
});

test('R2-1: an offset-less asOf in a Zurich book is a wall-clock reading in the BOOK (its written day), never the machine TZ', () => {
  const w = book('Europe/Zurich');
  const dayTask = task(w, { dueAt: '2027-01-01', reminderAt: '2027-01-01' });
  const instantTask = task(w, { dueAt: '2027-01-05', reminderAt: '2026-12-31T23:45:00.000Z' });
  // 00:30 Zurich wall clock = 23:30Z: the day reminder of 01.01 is due, the 23:45Z instant is not yet.
  const res = must(w.at(SETUP, 'tasks_reminders_due', { asOf: '2027-01-01T00:30' }), 'tasks_reminders_due');
  assert.deepEqual(res.items.map((t) => t.id), [dayTask]);
  assert.equal(res.items[0].bucket, 'today', 'the written day of an offset-less asOf is the book day');
  // 00:50 Zurich wall clock = 23:50Z: both are due.
  const later = must(w.at(SETUP, 'tasks_reminders_due', { asOf: '2027-01-01T00:50:00' }), 'later');
  assert.deepEqual(later.items.map((t) => t.id).sort(), [dayTask, instantTask].sort());
  // The helpers: the written day, and the book's (not the process's) reading of the wall clock.
  const ctx = w.ctx();
  assert.equal(bookDayOf(ctx, '2027-01-01T00:30'), '2027-01-01');
  assert.equal(bookInstantOf(ctx, '2027-01-01T00:30'), '2026-12-31T23:30:00.000Z');
  assert.equal(bookInstantOf(ctx, '2026-07-01T12:00:00.250'), '2026-07-01T10:00:00.250Z', 'summer time, the fraction kept');
});

test('bookInstantOf at a daylight-saving change: the gap reads with the offset before it, the fold is the earlier hour', () => {
  const ctx = book('Europe/Zurich').ctx();
  // 28.03.2027: 02:00 CET jumps to 03:00 CEST, so 02:30 does not exist; it is 03:30 CEST (01:30Z), never 01:30 CET.
  assert.equal(bookInstantOf(ctx, '2027-03-28T02:30'), '2027-03-28T01:30:00.000Z');
  assert.equal(bookInstantOf(ctx, '2027-03-28T01:59:59'), '2027-03-28T00:59:59.000Z', 'just before the gap: CET');
  assert.equal(bookInstantOf(ctx, '2027-03-28T03:00'), '2027-03-28T01:00:00.000Z', 'just after the gap: CEST');
  // 31.10.2027: 03:00 CEST falls back to 02:00 CET, so 02:30 happens twice; it is the first one (CEST, 00:30Z).
  assert.equal(bookInstantOf(ctx, '2027-10-31T02:30'), '2027-10-31T00:30:00.000Z');
  assert.equal(bookInstantOf(ctx, '2027-10-31T03:00'), '2027-10-31T02:00:00.000Z', 'after the fold: CET');
});

test('R2-1: tasks_list buckets a Z due instant on its book day (23:30Z on 31.12 is due 01.01 in Zurich)', () => {
  const w = book('Europe/Zurich');
  const id = task(w, { dueAt: '2026-12-31T23:30:00.000Z' });
  const listed = must(w.at('2026-12-31T23:40:00.000Z', 'tasks_list', {}), 'tasks_list').tasks.find((t) => t.id === id);
  assert.equal(listed.bucket, 'today', 'today is 01.01 and so is the due day');
  const before = must(w.at('2026-12-31T22:30:00.000Z', 'tasks_list', {}), 'tasks_list').tasks.find((t) => t.id === id);
  assert.equal(before.bucket, 'upcoming', 'at 23:30 on 31.12 locally the 01.01 due is tomorrow');
});

test('R2-1: a reminder for today, written as a day, is refused in the past once the book day has begun (both zones alike)', () => {
  for (const zone of ['Europe/Zurich', 'UTC']) {
    const w = book(zone);
    // 08:00Z on 01.01: the day 01.01 has begun in both zones; develop refused it under UTC and still does.
    const res = w.at('2027-01-01T08:00:00.000Z', 'tasks_create', { title: 'x', assigneeUserId: 'studio', reminderAt: '2027-01-01', idempotencyKey: w.key('r') });
    assert.equal(res.error, 'reminder_in_past', zone);
    // 23:30Z on 31.12: in Zurich 01.01 has begun (refused), under UTC it has not (accepted, develop's answer).
    const edge = w.at(AFTER_LOCAL_MIDNIGHT, 'tasks_create', { title: 'x', assigneeUserId: 'studio', reminderAt: '2027-01-01', idempotencyKey: w.key('e') });
    assert.equal(edge.ok ? 'ok' : edge.error, zone === 'UTC' ? 'ok' : 'reminder_in_past', zone);
  }
});

test('R2-1: the Attention queue lifts a day snooze on the book day too', () => {
  const w = book('Europe/Zurich');
  w.store.db
    .prepare('INSERT OR REPLACE INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)')
    .run(w.workspaceId, 'attention.tasks_due_days', JSON.stringify(7), SETUP, 'owner');
  const id = task(w, { dueAt: '2027-01-02', reminderAt: '2026-12-21' });
  must(w.at(SETUP, 'tasks_snooze', { taskId: id, until: '2027-01-01', idempotencyKey: w.key('sn') }), 'tasks_snooze');
  const ctx = w.ctx();
  return import('../../dist/core/tasks/attentionProvider.js').then(({ tasksDueProvider }) => {
    w.clock.set('2026-12-31T22:30:00.000Z');
    assert.equal(tasksDueProvider.count(ctx), 0, 'still snoozed at 23:30 on 31.12 locally');
    w.clock.set(AFTER_LOCAL_MIDNIGHT);
    assert.equal(tasksDueProvider.count(ctx), 1, 'the snooze to 01.01 has lifted at 00:30 on 01.01');
  });
});

test('R2-1: a contact activity dated today (a bare day) is not in the future in a Zurich book after local midnight', () => {
  const w = book('Europe/Zurich');
  const contactId = must(w.at(SETUP, 'create_contact', { partyRole: 'customer', name: 'Erfunden Hof AG', idempotencyKey: w.key('c') }), 'contact').contact.id;
  const today = w.at(AFTER_LOCAL_MIDNIGHT, 'contacts_log_activity', { contactId, kind: 'note', body: 'Anruf', occurredAt: '2027-01-01', idempotencyKey: w.key('a') });
  assert.equal(today.ok, true, JSON.stringify(today));
  const tomorrow = w.at(AFTER_LOCAL_MIDNIGHT, 'contacts_log_activity', { contactId, kind: 'note', body: 'Anruf', occurredAt: '2027-01-02', idempotencyKey: w.key('b') });
  assert.equal(tomorrow.error, 'occurred_in_future');
});

// --- UTC: develop's answers, exactly -------------------------------------------------------------------------------

test('R2-1 under UTC: every moment helper is develop\'s text comparison and UTC-midnight epoch', () => {
  const ctx = book('UTC').ctx();
  const stored = ['2027-01-01', '2026-12-31T23:45:00.000Z', '2027-01-01T00:30:00+01:00', '2027-01-01T00:30', '2026-02-31'];
  const asOfs = ['2026-12-31T23:30:00.000Z', '2027-01-01T00:30:00+01:00', '2027-01-01T00:30', '2027-01-01', '2026-12-31T23:50:00.000Z'];
  for (const s of stored) {
    for (const a of asOfs) {
      assert.equal(momentReached(ctx, s, a), s <= a, `${s} <= ${a}`);
      assert.equal(momentAfter(ctx, s, a), s > a, `${s} > ${a}`);
    }
    assert.equal(bookInstantOf(ctx, s), s);
    const develop = s.length === 10 ? Date.parse(`${s}T00:00:00Z`) : Date.parse(s);
    assert.equal(Number.isNaN(momentMs(ctx, s)) ? NaN : momentMs(ctx, s), develop, s);
  }
});

test('R2-1 under UTC: tasks_reminders_due keeps develop\'s set for a day reminder at 23:30Z', () => {
  const w = book('UTC');
  task(w, { dueAt: '2027-01-01', reminderAt: '2027-01-01' });
  assert.deepEqual(must(w.at(AFTER_LOCAL_MIDNIGHT, 'tasks_reminders_due', {}), 'utc').items, [], 'under UTC 01.01 has not begun at 23:30Z');
});

// --- EBD-4 residue: the rule, pinned ---------------------------------------------------------------------------------

test('EBD-4 rule: under UTC, dayInZone / workDayOf PARSE an offset (the UTC day of the point) while bookDayOf keeps the written day', () => {
  const ctx = book('UTC').ctx();
  const x = '2026-03-10T00:30:00+01:00';
  // bookDayOf is develop's `slice(0, 10)` for every input (the engine's act days, critic EBD-4).
  assert.equal(bookDayOf(ctx, x), '2026-03-10');
  // dayInZone / workDayOf (D239, the time entry's work day, and documentDayOf through dayInZone) read the point in
  // time: develop's D239 answer, unchanged on this branch. Their one live UTC caller with a caller's instant is
  // `price_resolve {at}` (priceLists.ts, through documentDayOf), which answered the same on develop.
  assert.equal(dayInZone('UTC', x), '2026-03-09');
  assert.equal(workDayOf(ctx, x), '2026-03-09');
  // For the clock's own `...Z` form all three agree.
  assert.equal(dayInZone('UTC', '2026-03-09T23:30:00.000Z'), bookDayOf(ctx, '2026-03-09T23:30:00.000Z'));
});

// --- The mechanical half: the mixed columns are compared only through the chokepoint -------------------------------

/** The files that read a column holding a bare day OR an instant, and the names it goes by there. */
const MIXED = [
  ['src/core/tasks/tasks.ts', ['reminder_at', 'reminderAt', 'snoozed_until', 'until', 'due_at', 'dueAt', 'nextDue', 'nextReminder']],
  ['src/core/tasks/attentionProvider.ts', ['due_at', 'snoozed_until']],
  ['src/core/tasks/tickSource.ts', ['reminder_at', 'snoozed_until']],
  ['src/core/sign/signRequests.ts', ['expires_at', 'expiresAt']],
  ['src/core/sales/contactActivity.ts', ['occurredAt']],
];
/** A call that compares or cuts through the chokepoint (or a helper that is one), removed before the check. */
const THROUGH = /\b(?:momentMs|momentEndMs|momentReached|momentAfter|bookDayOf|bookInstantOf|msOf|dueEndMsOf|isOverdue)\(ctx,[^()]*(?:\([^()]*\)[^()]*)*\)/g;
const RELATION = /(?<![=!<>-])(?:<=|>=|<|>)(?![=>])/;

function mixedComparisons(file, src, names) {
  const out = [];
  const isName = (token) => token !== undefined && names.some((n) => token === n || token.endsWith(`.${n}`));
  src.split('\n').forEach((raw, i) => {
    if (/^\s*(\*|\/\/|\/\*)/.test(raw)) return;
    // TypeScript generics and arrows are no comparisons; a call through the chokepoint is one opaque operand.
    const code = raw.replace(/\/\/.*$/, '').replace(THROUGH, 'X').replace(/<[A-Z][\w<>, |[\]]*>/g, '').replace(/=>/g, '');
    for (const m of code.matchAll(new RegExp(RELATION.source, 'g'))) {
      // The operands next to the operator: `row.reminder_at <= ?`, `(row.snoozed_until as string) > asOf`.
      const left = code.slice(0, m.index).match(/([\w.]+)(?:\s+as\s+string)?\)*\s*$/)?.[1];
      const right = code.slice(m.index + m[0].length).match(/^\s*\(*\s*([\w.]+)/)?.[1];
      if (isName(left) || isName(right)) {
        out.push(`${file}:${i + 1} ${raw.trim()}`);
        break;
      }
    }
  });
  return out;
}

const ALLOWED_MIXED = [
  // The recurrence UNTIL is a day; the anchor's WRITTEN day keeps the series on the calendar it was written in
  // (nextOccurrenceDay re-attaches the written time of day). A wall-clock series, not a point-in-time comparison.
  'parsed.until < dueAt.slice(0, 10)',
];

test('R2-1 guard: the mixed bare-day-or-instant columns are compared only through the chokepoint', () => {
  const root = new URL('../../', import.meta.url);
  const hits = MIXED.flatMap(([file, names]) => mixedComparisons(file, readFileSync(new URL(file, root), 'utf8'), names));
  const uncovered = hits.filter((h) => !ALLOWED_MIXED.some((piece) => h.includes(piece)));
  assert.deepEqual(uncovered, [], 'compare a bare-day-or-instant column with momentReached / momentAfter / momentMs (src/core/time/day.ts)');
  // It bites: the finding's own form, planted.
  const planted = mixedComparisons('src/core/tasks/planted.ts', "      AND reminder_at IS NOT NULL AND reminder_at <= ?\n  if (row.snoozed_until > asOf) x();\n", ['reminder_at', 'snoozed_until']);
  assert.equal(planted.length, 2, JSON.stringify(planted));
  assert.deepEqual(mixedComparisons('src/core/tasks/planted.ts', '  if (momentReached(ctx, row.reminder_at as string, asOf)) x();\n', ['reminder_at']), []);
});
