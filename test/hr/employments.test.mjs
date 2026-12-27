// Q04 L5 slice A (paper 5 §1.1): when a person was employed, from every change of the two dates and what was said about it.
// The cases are the paper's own (its name in brackets), driven through the real verbs with the day each change was entered;
// the random years compare the book with the paper's reference calculation. Every person and date is invented.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { archiveEmployee, getEmployments, setEmployments, upsertEmployee } from '../../dist/core/hr/index.js';
import { ok, err } from '../../dist/core/result.js';
import { ledgerPorts } from '../../dist/core/ledger/index.js';
import { DATA_MIGRATIONS } from '../../dist/core/store/migrations.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { secondWorkspace, setup } from './support.mjs';

const on = (t, day, more = {}) => ({ ...t.ctx, clock: { now: () => `${day}T09:00:00.000Z` }, ...more });
const must = (r) => (assert.equal(r.ok, true, JSON.stringify(r)), r);
const refused = (r, code) => (assert.deepEqual([r.ok, r.error], [false, code], JSON.stringify(r)), r);
const job = ([startsOn, endsOn]) => ({ startsOn, endsOn: endsOn ?? null });
const text = (r) => (r.employments === null ? r.question : r.employments.map((j) => `${j.startsOn} to ${j.endsOn ?? 'open'}`).join(', '));
let n = 0;
const key = () => `k${(n += 1)}`;

/** A person whose record went through `states`: [day entered, first day, last day, word]. */
function person(t, ...states) {
  const [first, ...rest] = states;
  const employeeId = must(upsertEmployee(on(t, first[0]), { employee: { firstName: 'Rilka', lastName: 'Oststern', employmentPct: 100, ...job([first[1], first[2]]) }, idempotencyKey: key() })).employeeId;
  for (const s of rest) must(change(t, employeeId, s));
  return employeeId;
}
const change = (t, id, [day, from, to, employmentChange]) => upsertEmployee(on(t, day), { employee: { id, ...job([from, to]), ...(employmentChange ? { employmentChange } : {}) }, idempotencyKey: key() });
const read = (t, employeeId) => must(getEmployments(t.ctx, { employeeId }));
const answer = (t, employeeId, list, changes, more = {}) => setEmployments(on(t, '2027-12-01'), { employeeId, employments: list.map(job), ...(changes ? { changes } : {}), entriesSeen: read(t, employeeId).entries, idempotencyKey: key(), ...more });
const record = (t, id) => { const r = t.store.db.prepare('SELECT starts_on, ends_on FROM employee WHERE id = ?').get(id); return [r.starts_on, r.ends_on]; };
const rows = (t, id) => t.store.db.prepare('SELECT * FROM employee_employment_entry WHERE employee_id = ? ORDER BY seq').all(id);

const SINCE = ['2020-01-01', '2020-01-01'];
const LEFT = ['2027-03-10', '2020-01-01', '2027-03-15'];
const BACK = ['2027-08-20', '2027-09-01', null, 'new'];
const ASK = 'earlier_employment';

test('what the entries say: the cases of the paper', () => {
  const t = setup();
  const cases = [
    ['nothing changed', [SINCE], '2020-01-01 to open'],
    ['the last day entered, also afterwards (2P-F3 a)', [SINCE, ['2027-04-06', '2020-01-01', '2027-03-31']], '2020-01-01 to 2027-03-31'],
    ['the last day moved before it came', [SINCE, LEFT, ['2027-03-12', '2020-01-01', '2027-04-30']], '2020-01-01 to 2027-04-30'],
    ['the last day removed on its day (5P-N2)', [SINCE, LEFT, ['2027-03-15', '2020-01-01']], '2020-01-01 to open'],
    ['the last day removed one day later', [SINCE, LEFT, ['2027-03-16', '2020-01-01']], ASK],
    ['the last day moved after it passed', [SINCE, LEFT, ['2027-03-16', '2020-01-01', '2027-04-30']], ASK],
    ['a new first day without a word', [SINCE, LEFT, ['2027-09-01', '2027-09-01']], ASK],
    ['a new first day, new', [SINCE, LEFT, BACK], '2020-01-01 to 2027-03-15, 2027-09-01 to open'],
    ['the start moved to 1 April (2-N4 b)', [SINCE, ['2027-04-01', '2027-04-01']], ASK],
    ['a limited contract postponed (4P-F1 a)', [['2027-05-10', '2027-07-01', '2027-07-31'], ['2027-06-25', '2027-08-01', '2027-08-31', 'corrected']], '2027-08-01 to 2027-08-31'],
    ['a return called off (4P-F1 b)', [SINCE, LEFT, BACK, ['2027-08-25', '2020-01-01', '2027-03-15', 'called_off']], '2020-01-01 to 2027-03-15'],
    ['called off after its first day', [SINCE, LEFT, BACK, ['2027-09-03', '2020-01-01', '2027-03-15', 'called_off']], '2020-01-01 to 2027-03-15'],
    ['the old dates put back without a word', [SINCE, LEFT, BACK, ['2027-08-25', '2020-01-01', '2027-03-15']], ASK],
    ['the return moved', [SINCE, LEFT, BACK, ['2027-08-25', '2027-10-01', null, 'corrected']], '2020-01-01 to 2027-03-15, 2027-10-01 to open'],
    ['a typing mistake (4P-F1 c)', [['2027-02-20', '2027-01-01', '2027-01-31'], ['2027-02-21', '2027-02-01', '2027-02-28', 'corrected']], '2027-02-01 to 2027-02-28'],
    ['the same dates, two contracts', [['2027-02-20', '2027-01-01', '2027-01-31'], ['2027-02-21', '2027-02-01', '2027-02-28', 'new']], '2027-01-01 to 2027-01-31, 2027-02-01 to 2027-02-28'],
    ['two contracts entered on one day (4P2-R1)', [SINCE, LEFT, ['2027-06-20', '2027-07-01', '2027-07-31', 'new'], ['2027-06-20', '2027-09-01', '2027-09-30', 'new']], '2020-01-01 to 2027-03-15, 2027-07-01 to 2027-07-31, 2027-09-01 to 2027-09-30'],
    ['the second one without a word', [SINCE, LEFT, ['2027-06-20', '2027-07-01', '2027-07-31', 'new'], ['2027-06-20', '2027-09-01', '2027-09-30']], ASK],
    ['a word while a question is open is stored and not read (5P-N5)', [SINCE, ['2027-04-01', '2027-04-01'], ['2027-04-02', '2020-01-01', null, 'corrected']], ASK],
  ];
  for (const [what, states, want] of cases) assert.equal(text(read(t, person(t, ...states))), want, what);
});

test('the reply of the change says what it means, and one that moves no date says nothing', () => {
  const t = setup();
  const id = person(t, SINCE);
  const left = must(change(t, id, LEFT));
  assert.deepEqual(left.employment, { employments: [job(['2020-01-01', '2027-03-15'])], question: null, entries: 2 });
  const asked = must(change(t, id, ['2027-09-01', '2027-09-01'])).employment;
  assert.deepEqual([asked.employments, asked.question, asked.known, asked.waiting, asked.entries], [null, ASK, [job(['2020-01-01', '2027-03-15'])], [job(['2027-09-01'])], 3]);
  assert.match(asked.hint, /hr_employments_set/);
  const other = must(upsertEmployee(t.ctx, { employee: { id, firstName: 'Rilke', startsOn: '2027-09-01' }, idempotencyKey: key() }));
  assert.equal('employment' in other, false);
  assert.equal(rows(t, id).length, 3, 'the same dates are no entry');
});

test('left-out dates: a new employment has no last day, a called-off one brings the dates before back', () => {
  const t = setup();
  const id = person(t, SINCE, LEFT);
  must(upsertEmployee(on(t, '2027-08-20'), { employee: { id, startsOn: '2027-09-01', employmentChange: 'new' }, idempotencyKey: key() }));
  assert.deepEqual(record(t, id), ['2027-09-01', null]);
  must(upsertEmployee(on(t, '2027-08-25'), { employee: { id, employmentChange: 'called_off' }, idempotencyKey: key() }));
  assert.deepEqual(record(t, id), ['2020-01-01', '2027-03-15']);
  assert.equal(text(read(t, id)), '2020-01-01 to 2027-03-15');
});

test('a word that does not fit is refused, with the way out, and nothing is kept', () => {
  const t = setup();
  const open = person(t, SINCE);
  const gone = person(t, SINCE, LEFT);
  const twice = person(t, SINCE, LEFT, BACK);
  const cases = [
    [open, ['2027-08-20', '2027-09-01', null, 'new'], 'last_day_missing'],
    [open, ['2027-08-20', '2020-01-01', '2020-02-01', 'called_off'], 'none_before'],
    [open, ['2027-08-20', '2020-01-01', null, 'corrected'], 'dates_unchanged'],
    [gone, ['2027-08-20', '2027-03-15', null, 'new'], 'starts_inside_the_last_one'],
    [twice, ['2027-08-20', '2027-03-15', null, 'corrected'], 'overlaps_the_one_before'],
    [twice, ['2027-08-20', '2020-01-01', null, 'called_off'], 'not_the_dates_before'],
  ];
  for (const [id, state, reason] of cases) {
    const before = JSON.stringify([record(t, id), rows(t, id)]);
    const r = refused(change(t, id, state), 'employment_change_unfit');
    assert.equal(r.reason, reason);
    assert.ok(r.hint.length > 20 && r.employments.length > 0, reason);
    assert.equal(JSON.stringify([record(t, id), rows(t, id)]), before, reason);
  }
  const people = t.store.db.prepare('SELECT COUNT(*) AS n FROM employee').get().n;
  const contacts = t.store.db.prepare('SELECT COUNT(*) AS n FROM contact').get().n;
  const first = { firstName: 'Tamo', lastName: 'Birkfeld', employmentPct: 50, startsOn: '2027-01-01', createContact: true, employmentChange: 'new' };
  assert.equal(refused(upsertEmployee(t.ctx, { employee: first, idempotencyKey: 'first' }), 'employment_change_unfit').reason, 'no_employment_yet');
  refused(upsertEmployee(t.ctx, { employee: { ...first, employmentChange: 'moved' }, idempotencyKey: 'first' }), 'invalid_input');
  assert.deepEqual([t.store.db.prepare('SELECT COUNT(*) AS n FROM employee').get().n, t.store.db.prepare('SELECT COUNT(*) AS n FROM contact').get().n], [people, contacts]);
  // Nor is the refusal of the contact made with the person: the corrected name goes through under the same key.
  const named = { ...first, employmentChange: undefined };
  assert.equal(upsertEmployee(t.ctx, { employee: { ...named, lastName: 'Birk\u0007feld' }, idempotencyKey: 'name' }).ok, false);
  assert.equal(t.store.db.prepare('SELECT COUNT(*) AS n FROM employee').get().n, people);
  must(upsertEmployee(t.ctx, { employee: { ...named, lastName: 'Birkfeld' }, idempotencyKey: 'name' }));
  // The refusal is not remembered: the same key works once the word is right.
  must(upsertEmployee(t.ctx, { employee: { ...first, employmentChange: undefined }, idempotencyKey: 'first' }));
});

test('the answer: whole, or what differs is named; it writes the record too (5P-F1, 5P2-F1)', () => {
  const t = setup();
  const id = person(t, SINCE, ['2027-02-20', '2020-01-01', '2027-02-28'], ['2027-06-20', '2027-09-01']);
  const part = [['2020-01-01', '2027-01-15'], ['2027-02-10', '2027-02-28']];
  const before = JSON.stringify([record(t, id), rows(t, id)]);
  const r = refused(answer(t, id, part, ['2020-01-01']), 'employments_differ');
  assert.deepEqual(r.differing, [{ startsOn: '2027-09-01', endsOn: null, standing: 'waiting', inTheList: null }]);
  const two = refused(answer(t, id, part), 'employments_differ').differing;
  assert.deepEqual(two[0], { startsOn: '2020-01-01', endsOn: '2027-02-28', standing: 'known', inTheList: job(['2020-01-01', '2027-01-15']) }, 'both dates of both');
  assert.equal(two.length, 2);
  refused(answer(t, id, []), 'employments_empty');
  for (const bad of [[part[1], part[0]], [['2020-01-01'], ['2027-09-01']], [['2020-01-01', '2027-02-28'], ['2027-02-28']], [['2027-03-01', '2027-02-01']]]) refused(answer(t, id, bad), 'employments_overlap');
  assert.deepEqual(refused(answer(t, id, part, ['2020-01-02']), 'invalid_input').notEntered, ['2020-01-02']);
  refused(setEmployments(t.ctx, { employeeId: id, employments: [{ startsOn: '2020-01-01' }], entriesSeen: 3, idempotencyKey: key() }), 'invalid_input');
  assert.equal(JSON.stringify([record(t, id), rows(t, id)]), before, 'no refusal keeps anything');
  assert.equal(text(read(t, id)), ASK);

  const done = must(answer(t, id, part, ['2020-01-01', '2027-09-01']));
  assert.equal(text(done), '2020-01-01 to 2027-01-15, 2027-02-10 to 2027-02-28');
  assert.deepEqual(done.changed, two);
  assert.deepEqual(done.record, { before: job(['2027-09-01']), after: job(['2027-02-10', '2027-02-28']) });
  assert.deepEqual(record(t, id), ['2027-02-10', '2027-02-28']);
  // Later entries go on from the list, whatever wrote it.
  must(change(t, id, ['2027-06-28', '2027-07-01', null, 'new']));
  assert.equal(text(read(t, id)), '2020-01-01 to 2027-01-15, 2027-02-10 to 2027-02-28, 2027-07-01 to open');
});

test('one first day with two waiting entries: each pair of dates stands by itself', () => {
  const t = setup();
  const id = person(t, SINCE, LEFT, ['2027-09-02', '2027-09-01'], ['2027-10-20', '2027-09-01', '2027-10-31']);
  const list = [['2020-01-01', '2027-03-15'], ['2027-09-01', '2027-10-31']];
  assert.deepEqual(refused(answer(t, id, list), 'employments_differ').differing.map((d) => [d.startsOn, d.endsOn, d.inTheList.endsOn]), [['2027-09-01', null, '2027-10-31']]);
  assert.equal(must(answer(t, id, list, ['2027-09-01'])).question, null);
  assert.deepEqual(record(t, id), ['2027-09-01', '2027-10-31']);
});

test('a list that was shown before something else was entered is refused', () => {
  const t = setup();
  const id = person(t, SINCE, LEFT, ['2027-09-01', '2027-09-01']);
  const shown = read(t, id).entries;
  must(change(t, id, ['2027-09-05', '2027-09-01', '2027-12-31']));
  const r = refused(answer(t, id, [['2020-01-01', '2027-03-15'], ['2027-09-01']], ['2027-09-01'], { entriesSeen: shown }), 'employments_changed');
  assert.deepEqual([r.entries, r.entriesSeen, r.waiting.length], [4, 3, 2]);
});

test('an answer nobody asked for, and one for an archived person (4P-N3)', () => {
  const t = setup();
  const id = person(t, SINCE, ['2027-03-20', '2020-01-01', '2027-03-31'], ['2027-06-28', '2027-07-01', null, 'new']);
  must(archiveEmployee(t.ctx, { employeeId: id, idempotencyKey: key() }));
  must(answer(t, id, [['2020-01-01', '2027-02-28'], ['2027-07-01']], ['2020-01-01']));
  assert.equal(text(read(t, id)), '2020-01-01 to 2027-02-28, 2027-07-01 to open');
});

test('money path: a repeated call writes no second entry, and the rows are never changed or removed', () => {
  const t = setup();
  const id = person(t, SINCE, LEFT);
  const back = { employee: { id, startsOn: '2027-09-01', employmentChange: 'new' }, idempotencyKey: 'back' };
  const one = must(upsertEmployee(on(t, '2027-08-20'), back));
  const audits = () => t.store.db.prepare('SELECT COUNT(*) AS n FROM audit_log').get().n;
  const after = audits();
  assert.deepEqual(upsertEmployee(on(t, '2027-08-21'), back), one);
  const off = { employee: { id, employmentChange: 'called_off' }, idempotencyKey: 'off' };
  const two = must(upsertEmployee(on(t, '2027-08-25'), off));
  assert.deepEqual(upsertEmployee(on(t, '2027-08-26'), off), two, 'called off once, not twice');
  assert.deepEqual([rows(t, id).length, audits()], [4, after + 1]);
  const set = { employeeId: id, employments: [job(['2020-01-01', '2027-03-15'])], entriesSeen: 4, idempotencyKey: 'set' };
  const three = must(setEmployments(t.ctx, set));
  assert.deepEqual(setEmployments(t.ctx, set), three);
  assert.equal(rows(t, id).length, 5);
  for (const sql of ["UPDATE employee_employment_entry SET ends_on = '2027-01-01'", 'DELETE FROM employee_employment_entry']) assert.throws(() => t.store.db.exec(sql), /append_only/);
});

test('money path: another company neither reads nor answers, and hr.manage is asked for both', () => {
  const t = setup();
  const id = person(t, SINCE, LEFT);
  const other = secondWorkspace(t);
  const theirs = other.ctx ?? other;
  refused(getEmployments(theirs, { employeeId: id }), 'not_found');
  refused(setEmployments(theirs, { employeeId: id, employments: [job(['2020-01-01'])], entriesSeen: 2, idempotencyKey: key() }), 'not_found');
  const reader = { ...t.ctx, capabilities: { assert: (c) => (c === 'hr.read' ? ok({}) : err('permission_denied', { capability: c })) } };
  refused(getEmployments(reader, { employeeId: id }), 'permission_denied');
  refused(setEmployments(reader, { employeeId: id, employments: [job(['2020-01-01'])], entriesSeen: 2, idempotencyKey: key() }), 'permission_denied');
  assert.equal(rows(t, id).length, 2);
});

test('the day of an entry is the Swiss day', () => {
  const t = setup();
  const id = person(t, SINCE, ['2027-06-01', '2020-01-01', '2027-06-30']);
  // 30 June, 22:30 UTC is 1 July, 00:30 in Switzerland: the last day has passed.
  must(upsertEmployee({ ...t.ctx, clock: { now: () => '2027-06-30T22:30:00.000Z' } }, { employee: { id, endsOn: null }, idempotencyKey: key() }));
  assert.equal(rows(t, id)[2].entered_on, '2027-07-01');
  assert.equal(text(read(t, id)), ASK);
});

test('the upgrade: one entry for each person, once; dates written without an entry are never read as certain', () => {
  const t = setup();
  const id = person(t, SINCE, LEFT);
  const db = t.store.db;
  db.exec('DROP TRIGGER employee_employment_entry_no_delete');
  db.exec('DELETE FROM employee_employment_entry');
  assert.equal(text(read(t, id)), '2020-01-01 to 2027-03-15', 'the dates of the record, also before the upgrade ran');
  const step = DATA_MIGRATIONS.find((m) => m.name.startsWith('q04-employments'));
  step.apply(db);
  step.apply(db);
  assert.deepEqual(rows(t, id).map((r) => [r.seq, r.starts_on, r.ends_on, r.entered_on]), [[1, '2020-01-01', '2027-03-15', null]]);
  // An older TILL moved the dates and knew no entries.
  db.prepare("UPDATE employee SET starts_on = '2027-09-01', ends_on = NULL WHERE id = ?").run(id);
  assert.deepEqual([text(read(t, id)), read(t, id).entries], [ASK, 2]);
  must(change(t, id, ['2027-10-01', '2027-09-01', '2027-12-31']));
  assert.deepEqual(rows(t, id).map((r) => [r.starts_on, r.ends_on]), [['2020-01-01', '2027-03-15'], ['2027-09-01', null], ['2027-09-01', '2027-12-31']], 'what was found is kept too');
  assert.equal(read(t, id).entries, 3);
  // It moved only an exit that stood: on which day nobody knows, so not even that is certain.
  const other = person(t, SINCE, LEFT);
  db.prepare("UPDATE employee SET ends_on = '2027-04-30' WHERE id = ?").run(other);
  assert.equal(text(read(t, other)), ASK);
});

test('a repeated call gets its first answer, whatever the record says by now', () => {
  const t = setup();
  const id = person(t, SINCE);
  const left = { employee: { id, endsOn: '2027-03-15' }, idempotencyKey: 'left' };
  const first = must(upsertEmployee(on(t, '2027-03-10'), left));
  must(change(t, id, BACK));
  assert.deepEqual(upsertEmployee(on(t, '2027-09-05'), left), first);
  assert.equal(rows(t, id).length, 3);
});

// Critic, slice A F1 and F2: `till up` and the MCP server are two processes on one book. While one of them judges and
// writes, the other cannot write; what it wrote before is seen.
test('money path: two processes on one book, nothing is swallowed and nothing put back', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-employments-'));
  try {
    const location = join(dir, 'till.db');
    const t = setup({ location });
    const store = new SqliteStore({ location, clock: t.ctx.clock });
    store.db.pragma('busy_timeout = 0');
    const second = { ...t, store, ctx: { ...t.ctx, store, ...ledgerPorts({ store, workspaceId: t.ctx.workspaceId, ids: t.ctx.ids }) } };
    /** `write` runs in the second process between the first one's reading and its writing. True when it got through. */
    const meanwhile = (write, act) => {
      const own = t.store.recallIdempotent;
      let through = null;
      t.store.recallIdempotent = function recall(...a) {
        if (through === null) { through = false; try { through = write().ok === true; } catch { /* the book is busy */ } }
        return own.apply(this, a);
      };
      try { return { answer: act(), through }; } finally { t.store.recallIdempotent = own; }
    };

    const listed = person(t, SINCE, LEFT);
    const a = meanwhile(() => change(second, listed, ['2027-04-20', '2027-05-01', null, 'new']), () => answer(t, listed, [['2020-01-01', '2027-03-15']], undefined, { entriesSeen: 2 }));
    must(a.answer);
    assert.equal(a.through, false, 'the second process waits; it is never told ok and then forgotten');
    must(change(second, listed, ['2027-04-20', '2027-05-01', null, 'new']));
    refused(answer(t, listed, [['2020-01-01', '2027-03-15']], undefined, { entriesSeen: 3 }), 'employments_changed');

    const named = person(t, SINCE, ['2027-03-01', '2020-01-01', '2027-06-30']);
    const b = meanwhile(() => change(second, named, ['2027-04-01', '2020-01-01']), () => upsertEmployee(on(t, '2027-04-01'), { employee: { id: named, firstName: 'Ida' }, idempotencyKey: key() }));
    must(b.answer);
    assert.equal(b.through, false);
    must(change(second, named, ['2027-04-01', '2020-01-01']));
    must(upsertEmployee(on(t, '2027-04-02'), { employee: { id: named, firstName: 'Ilka' }, idempotencyKey: key() }));
    assert.deepEqual([record(t, named), text(read(t, named))], [['2020-01-01', null], '2020-01-01 to open']);
    store.close();
    t.store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- random years against the paper's reference --------------------------------------------------------------

/** `employments` of the paper's `calc.mjs`, word for word in its rules. [on, from, to, says] or { list, changes }. */
function reference(entries) {
  let jobs = [[entries[0][1], entries[0][2]]];
  let open = false;
  for (const e of entries.slice(1)) {
    if (e.list) { jobs = e.list; open = false; continue; }
    if (open) continue;
    const [day, from, to, says] = e;
    const last = jobs.at(-1);
    const rest = jobs.slice(0, -1);
    const prev = rest.at(-1);
    let next;
    if (says === undefined) next = from === last[0] && (last[1] === null || day <= last[1]) ? [...rest, [from, to]] : undefined;
    else if (says === 'corrected') next = prev && from <= prev[1] ? undefined : [...rest, [from, to]];
    else if (says === 'new') next = last[1] !== null && from > last[1] ? [...jobs, [from, to]] : undefined;
    else next = prev && from === prev[0] && to === prev[1] ? rest : undefined;
    if (next === undefined) {
      if (says !== undefined) return 'unfit'; // the verb refuses such an entry before it gets here
      open = true;
    } else jobs = next;
  }
  return open ? ASK : jobs.map((j) => `${j[0]} to ${j[1] ?? 'open'}`).join(', ');
}

test('random records: the book and the reference say the same', () => {
  const t = setup();
  let seed = 7;
  const rnd = (k) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * k); };
  const day = (i) => new Date(Date.UTC(2027, 0, 1 + i)).toISOString().slice(0, 10);
  const seen = { asked: 0, certain: 0, unfit: 0, lists: 0, several: 0 };
  for (let p = 0; p < 400; p += 1) {
    const from = rnd(60);
    const entries = [[day(rnd(60)), day(from), rnd(2) ? day(from + rnd(60)) : null]];
    const id = person(t, entries[0]);
    let at = 0;
    for (let i = 0; i < 6; i += 1) {
      at += rnd(40);
      const [curFrom, curTo] = record(t, id);
      const state = read(t, id);
      const known = state.known ?? state.employments;
      if (state.question !== null && rnd(3) === 0) {
        // The whole list: everything entered, sorted, without what overlaps; what falls out is named.
        const all = [...state.known, ...state.waiting].sort((a, b) => (a.startsOn < b.startsOn ? -1 : 1));
        const list = [];
        for (const j of all) if (list.length === 0 || (list.at(-1)[1] !== null && j.startsOn > list.at(-1)[1])) list.push([j.startsOn, j.endsOn]);
        const gone = all.filter((j) => !list.some((k) => k[0] === j.startsOn && k[1] === j.endsOn)).map((j) => j.startsOn);
        if (gone.length > 0) refused(answer(t, id, list), 'employments_differ');
        must(answer(t, id, list, gone));
        entries.push({ list });
        seen.lists += 1;
      } else {
        const start = rnd(2) ? curFrom : day(at + rnd(60));
        const base = Math.max(at, Math.round((Date.parse(start) - Date.UTC(2027, 0, 1)) / 86400000));
        const word = [undefined, undefined, 'corrected', 'new', 'called_off'][rnd(5)];
        const before = word === 'called_off' && known.length > 1 && rnd(4) ? known.at(-2) : undefined;
        const e = [day(at), before?.startsOn ?? start, before !== undefined ? before.endsOn : rnd(2) ? day(base + rnd(50)) : null, word];
        if (e[1] === curFrom && e[2] === curTo) continue;
        const want = state.question === null ? reference([...entries, e]) : ASK;
        const r = change(t, id, e);
        if (want === 'unfit') { refused(r, 'employment_change_unfit'); seen.unfit += 1; continue; }
        must(r);
        entries.push(e);
      }
      const got = read(t, id);
      assert.equal(text(got), reference(entries), JSON.stringify(entries));
      if (got.question !== null) seen.asked += 1; else seen.certain += 1;
      if ((got.employments ?? []).length > 1) seen.several += 1;
      const newest = (got.employments ?? got.waiting).at(-1);
      assert.deepEqual(record(t, id), [newest.startsOn, newest.endsOn], 'the record is the newest employment');
    }
  }
  for (const [what, count] of Object.entries(seen)) assert.ok(count > 50, `${what}: ${count}`);
});
