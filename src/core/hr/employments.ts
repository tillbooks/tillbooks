/**
 * When a person was employed (Q04, L5 slice A; paper 5 §1.1). A person has a list of employments; the two dates of the
 * employee record are those of the newest one. Every change of the dates is an entry (`employmentSchema.ts`), and this
 * module is the only place that says what the entries mean.
 *
 * NOTHING IS WORKED OUT. A change is certain without a word only when the first day stays and the last day is entered, or
 * is changed or removed on or before its day. Every other change needs a word: `corrected`, `new` or `called_off`. Without
 * one it is stored all the same and `employments` is null: a question only the whole list answers (`setEmployments`). The
 * wage run will stop on that question (slice C); nothing else asks.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { isCalendarDate, requireString } from '../ledger/inputGuards.js';
import { dayInZone, nextCalendarDay } from '../time/day.js';
import { readEmployeeRow } from './reads.js';
import type { EmployeeRow } from './reads.js';

export const EMPLOYMENT_CHANGES = ['corrected', 'new', 'called_off'] as const;
export type EmploymentChange = (typeof EMPLOYMENT_CHANGES)[number];
export function isEmploymentChange(v: unknown): v is EmploymentChange {
  return typeof v === 'string' && (EMPLOYMENT_CHANGES as readonly string[]).includes(v);
}

export interface Employment {
  readonly startsOn: string;
  readonly endsOn: string | null;
}

/** One entry as it was made: a change of the two dates, or (`list`) all employments of the person. */
export interface EmploymentEntry extends Employment {
  /** The Swiss day it was entered; null when nobody knows it. */
  readonly enteredOn: string | null;
  readonly change: EmploymentChange | null;
  readonly list: readonly Employment[] | null;
  readonly changes: readonly string[];
}

export interface EmploymentState {
  /** Every employment, oldest first; null while a question is open. */
  readonly employments: readonly Employment[] | null;
  /** The employments that stood before the question; the same as `employments` while there is none. */
  readonly known: readonly Employment[];
  /** What was entered since the question came up: stored, not read. */
  readonly waiting: readonly Employment[];
}

const same = (a: Employment, b: Employment): boolean => a.startsOn === b.startsOn && a.endsOn === b.endsOn;
const datesOf = (e: Employment): Employment => ({ startsOn: e.startsOn, endsOn: e.endsOn });

/** Why a word does not fit the employments that stand, or null when it does. */
export function changeProblem(jobs: readonly Employment[], to: Employment, change: EmploymentChange): string | null {
  const last = jobs[jobs.length - 1] as Employment;
  const before = jobs[jobs.length - 2];
  if (change === 'corrected') return before !== undefined && to.startsOn <= (before.endsOn as string) ? 'overlaps_the_one_before' : null;
  if (change === 'new') {
    if (last.endsOn === null) return 'last_day_missing';
    return to.startsOn <= last.endsOn ? 'starts_inside_the_last_one' : null;
  }
  if (before === undefined) return 'none_before';
  return same(before, to) ? null : 'not_the_dates_before';
}

/** The employments after one change of the dates, or null when the change does not say what it means. */
function afterChange(jobs: readonly Employment[], e: EmploymentEntry): Employment[] | null {
  const last = jobs[jobs.length - 1] as Employment;
  const rest = jobs.slice(0, -1);
  if (e.change === null) {
    const certain = e.startsOn === last.startsOn && (last.endsOn === null || (e.enteredOn !== null && e.enteredOn <= last.endsOn));
    return certain ? [...rest, datesOf(e)] : null;
  }
  if (changeProblem(jobs, e, e.change) !== null) return null;
  if (e.change === 'called_off') return rest;
  return e.change === 'new' ? [...jobs, datesOf(e)] : [...rest, datesOf(e)];
}

/** What the entries say, one after the other. While a question is open only a list ends it. */
export function employmentsFrom(entries: readonly EmploymentEntry[]): EmploymentState {
  let known: Employment[] = [datesOf(entries[0] as EmploymentEntry)];
  let waiting: Employment[] = [];
  for (const e of entries.slice(1)) {
    if (e.list !== null) {
      known = e.list.map(datesOf);
      waiting = [];
      continue;
    }
    const next = waiting.length > 0 ? null : afterChange(known, e);
    if (next === null) waiting.push(datesOf(e));
    else known = next;
  }
  return { employments: waiting.length > 0 ? null : known, known, waiting };
}

/** In order, none overlapping, only the newest without a last day. */
export function listInOrder(list: readonly Employment[]): boolean {
  return list.every((j, i) => {
    if (j.endsOn !== null && j.endsOn < j.startsOn) return false;
    const before = list[i - 1];
    return before === undefined || (before.endsOn !== null && j.startsOn > before.endsOn);
  });
}

// --- the rows ---------------------------------------------------------------------------------------

interface EntryRow {
  seq: number;
  entered_on: string | null;
  starts_on: string;
  ends_on: string | null;
  employment_change: string | null;
  list_json: string | null;
  changes_json: string | null;
  entered_by: string | null;
  entered_at: string;
}

interface StoredEntry extends EmploymentEntry {
  readonly enteredBy: string | null;
}

/**
 * The dates of the record always have an entry. A record whose dates no entry holds was written by something that knows no
 * entries (an older TILL on the same file): its dates are read as one more change without a word, made on a day nobody
 * knows, so they are at most a question and never a guess. The next write stores that entry first (`addEntry`).
 */
function entriesOf(ctx: WorkspaceContext, person: EmployeeRow): { entries: StoredEntry[]; unwritten: StoredEntry | null } {
  const rows = ctx.store.db
    .prepare('SELECT * FROM employee_employment_entry WHERE workspace_id = ? AND employee_id = ? ORDER BY seq')
    .all(ctx.workspaceId, person.id) as EntryRow[];
  return readEntries(rows, person);
}

function readEntries(rows: readonly EntryRow[], person: Pick<EmployeeRow, 'starts_on' | 'ends_on'>): { entries: StoredEntry[]; unwritten: StoredEntry | null } {
  const entries: StoredEntry[] = rows.map((r) => ({
    enteredOn: r.entered_on,
    startsOn: r.starts_on,
    endsOn: r.ends_on,
    change: r.employment_change as EmploymentChange | null,
    list: r.list_json === null ? null : (JSON.parse(r.list_json) as Employment[]),
    changes: r.changes_json === null ? [] : (JSON.parse(r.changes_json) as string[]),
    enteredBy: r.entered_by,
  }));
  const record: Employment = { startsOn: person.starts_on, endsOn: person.ends_on };
  const newest = entries[entries.length - 1];
  if (newest !== undefined && same(newest, record)) return { entries, unwritten: null };
  const unwritten: StoredEntry = { ...record, enteredOn: null, change: null, list: null, changes: [], enteredBy: null };
  return { entries: [...entries, unwritten], unwritten };
}

/** What the book knows about when this person was employed, and how many entries that rests on. */
export function employmentsOf(ctx: WorkspaceContext, person: EmployeeRow): EmploymentState & { readonly entries: number } {
  const { entries } = entriesOf(ctx, person);
  return { ...employmentsFrom(entries), entries: entries.length };
}

/** The same for everybody of the company in one read, by id. */
export function employmentsOfAll(ctx: WorkspaceContext): Map<string, EmploymentState> {
  const people = ctx.store.db.prepare('SELECT id, starts_on, ends_on FROM employee WHERE workspace_id = ?').all(ctx.workspaceId) as Pick<EmployeeRow, 'id' | 'starts_on' | 'ends_on'>[];
  const rows = new Map<string, EntryRow[]>();
  for (const r of ctx.store.db.prepare('SELECT * FROM employee_employment_entry WHERE workspace_id = ? ORDER BY employee_id, seq').all(ctx.workspaceId) as (EntryRow & { employee_id: string })[]) {
    rows.set(r.employee_id, [...(rows.get(r.employee_id) ?? []), r]);
  }
  return new Map(people.map((p) => [p.id, employmentsFrom(readEntries(rows.get(p.id) ?? [], p).entries)]));
}

/** The employments outside the wage run: while a question is open, the dates of the record count as they always did. */
export const employmentsOrRecord = (state: EmploymentState | undefined, record: { readonly starts_on: string; readonly ends_on: string | null }): readonly Employment[] =>
  state?.employments ?? [{ startsOn: record.starts_on, endsOn: record.ends_on }];

/** Employments that follow each other without a free day are one stretch of days. */
export function joinedEmployments(list: readonly Employment[]): Employment[] {
  const out: Employment[] = [];
  for (const j of list) {
    const before = out[out.length - 1];
    if (before !== undefined && before.endsOn !== null && nextCalendarDay(before.endsOn) === j.startsOn) out[out.length - 1] = { startsOn: before.startsOn, endsOn: j.endsOn };
    else out.push(datesOf(j));
  }
  return out;
}

/** The parts of the employments between two days (both included), oldest first, cut to them. */
export function employedWithin(list: readonly Employment[], from: string, to: string): { readonly from: string; readonly to: string }[] {
  return joinedEmployments(list)
    .filter((j) => j.startsOn <= to && (j.endsOn === null || j.endsOn >= from))
    .map((j) => ({ from: j.startsOn > from ? j.startsOn : from, to: j.endsOn !== null && j.endsOn < to ? j.endsOn : to }));
}

type NewEntry = Employment & { change?: EmploymentChange | null; list?: readonly Employment[]; changes?: readonly string[] };

/** One more entry, in the caller's transaction and BEFORE the record's dates are written. `person`: the record as it stands, or its id when it was just made. */
export function addEntry(ctx: WorkspaceContext, person: EmployeeRow | string, entry: NewEntry): void {
  const employeeId = typeof person === 'string' ? person : person.id;
  const now = ctx.clock.now();
  const insert = (e: NewEntry, enteredOn: string | null, by: string | null): void => {
    ctx.store.db
      .prepare(
        `INSERT INTO employee_employment_entry
           (id, workspace_id, employee_id, seq, entered_on, starts_on, ends_on, employment_change, list_json, changes_json, entered_by, entered_at)
         SELECT ?, ?, ?, COALESCE(MAX(seq), 0) + 1, ?, ?, ?, ?, ?, ?, ?, ?
           FROM employee_employment_entry WHERE workspace_id = ? AND employee_id = ?`,
      )
      .run(
        ctx.ids.next('empl'), ctx.workspaceId, employeeId, enteredOn, e.startsOn, e.endsOn, e.change ?? null,
        e.list === undefined ? null : JSON.stringify(e.list.map(datesOf)), e.list === undefined ? null : JSON.stringify(e.changes ?? []),
        by, now, ctx.workspaceId, employeeId,
      );
  };
  if (typeof person !== 'string') {
    const { unwritten } = entriesOf(ctx, person);
    if (unwritten !== null) insert({ startsOn: unwritten.startsOn, endsOn: unwritten.endsOn }, null, null);
  }
  insert(entry, dayInZone('Europe/Zurich', now), ctx.actor);
}

// --- what the faces say ------------------------------------------------------------------------------

const QUESTION_HINT =
  'It is not certain what the changed dates mean, so no wage run will take this person until it is said. Ask the person who knows, then give every employment, oldest first, with hr_employments_set.';

/** The state as a reply carries it. */
export function employmentEcho(ctx: WorkspaceContext, person: EmployeeRow): Record<string, unknown> {
  const s = employmentsOf(ctx, person);
  return {
    employments: s.employments,
    question: s.employments === null ? 'earlier_employment' : null,
    ...(s.employments === null ? { known: s.known, waiting: s.waiting, hint: QUESTION_HINT } : {}),
    entries: s.entries,
  };
}

const WAY_OUT: Readonly<Record<string, string>> = {
  dates_unchanged: 'The word says what a change of startsOn or endsOn means, and these dates already stand. Leave it out, or give every employment with hr_employments_set.',
  no_employment_yet: 'A person who is entered for the first time has no employment to change: leave employmentChange out.',
  last_day_missing: 'The newest employment has no last day yet: enter its endsOn first, without a word, or give every employment with hr_employments_set.',
  starts_inside_the_last_one: 'A new employment begins after the last day of the newest one. If the dates of the newest one were wrong, the word is corrected.',
  overlaps_the_one_before: 'The corrected dates reach into the employment before. If that one is wrong too, give every employment with hr_employments_set.',
  none_before: 'There is no employment before this one. Somebody who never came is ended with the dates of the record and archived.',
  not_the_dates_before: 'Called off brings back the dates of the employment before: leave startsOn and endsOn out, or give exactly those.',
};

/** A word that does not fit is refused, and neither the word nor the dates are kept. */
export function unfit(change: EmploymentChange, to: Employment, reason: string, known: readonly Employment[]): Result {
  return err('employment_change_unfit', { employmentChange: change, startsOn: to.startsOn, endsOn: to.endsOn, reason, employments: known, hint: WAY_OUT[reason] });
}

export interface EmploymentsGetInput {
  employeeId: string;
}

export function getEmployments(ctx: WorkspaceContext, input: EmploymentsGetInput): Result {
  const capable = ctx.capabilities.assert('hr.manage');
  if (!capable.ok) return capable;
  const guard = requireString(input.employeeId, 'employeeId');
  if (guard) return guard;
  const person = readEmployeeRow(ctx, input.employeeId);
  if (person === undefined) return err('not_found', { employeeId: input.employeeId });
  const { entries } = entriesOf(ctx, person);
  return ok({
    employeeId: person.id,
    ...employmentEcho(ctx, person),
    history: entries.map((e) => ({
      enteredOn: e.enteredOn,
      enteredBy: e.enteredBy,
      startsOn: e.startsOn,
      endsOn: e.endsOn,
      employmentChange: e.change,
      ...(e.list !== null ? { list: e.list, changes: e.changes } : {}),
    })),
  });
}

export interface EmploymentsSetInput {
  employeeId: string;
  /** Every employment of the person, oldest first. */
  employments: Employment[];
  /** First days of entered employments that this list changes or leaves out. */
  changes?: string[];
  /** `entries` as the caller was shown it. */
  entriesSeen: number;
  idempotencyKey: string;
}

function readList(value: unknown): Employment[] | Result {
  if (!Array.isArray(value)) return err('invalid_input', { field: 'employments' });
  if (value.length === 0) {
    return err('employments_empty', { hint: 'A person has at least one employment. Somebody who never came is ended with the dates of the record and archived.' });
  }
  const list: Employment[] = [];
  for (const [i, raw] of value.entries()) {
    const j = (typeof raw === 'object' && raw !== null ? raw : {}) as { startsOn?: unknown; endsOn?: unknown };
    if (!isCalendarDate(j.startsOn)) return err('invalid_input', { field: `employments[${i}].startsOn` });
    // An employment without a last day says so (null); one that was only forgotten is not taken for it.
    if (j.endsOn !== null && !isCalendarDate(j.endsOn)) return err('invalid_input', { field: `employments[${i}].endsOn`, reason: 'a day, or null for no last day' });
    list.push({ startsOn: j.startsOn as string, endsOn: j.endsOn as string | null });
  }
  return list;
}

/**
 * The answer: every employment of the person. It writes the dates of the record too. Nothing that was entered differs in
 * silence: every known and every waiting employment stands in the list with exactly its dates, or its first day is named
 * in `changes`; otherwise nothing is kept. Read, compared and written under one write lock (`tx`), so an entry another
 * process makes in between is seen, never swallowed (critic, slice A F1).
 */
export function setEmployments(ctx: WorkspaceContext, input: EmploymentsSetInput): Result {
  const capable = ctx.capabilities.assert('hr.manage');
  if (!capable.ok) return capable;
  return ctx.store.tx(() => setUnderLock(ctx, input));
}

function setUnderLock(ctx: WorkspaceContext, input: EmploymentsSetInput): Result {
  const guard = requireString(input.employeeId, 'employeeId') ?? requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  const person = readEmployeeRow(ctx, input.employeeId);
  if (person === undefined) return err('not_found', { employeeId: input.employeeId });
  const list = readList(input.employments);
  if (!Array.isArray(list)) return list;
  const changes = input.changes ?? [];
  if (!Array.isArray(changes) || !changes.every((d) => isCalendarDate(d))) return err('invalid_input', { field: 'changes' });
  if (!Number.isSafeInteger(input.entriesSeen)) return err('invalid_input', { field: 'entriesSeen', hint: 'the number of entries hr_employments_get showed' });

  const scopedKey = JSON.stringify(['hr_employments_set', person.id, input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'hr_employments_set');
  if (replayed !== undefined) return replayed;

  const state = employmentsOf(ctx, person);
  if (input.entriesSeen !== state.entries) {
    return err('employments_changed', { ...employmentEcho(ctx, person), entriesSeen: input.entriesSeen, hint: 'Something was entered since this list was shown. Look at it again, then give the list.' });
  }
  if (!listInOrder(list)) {
    return err('employments_overlap', { employments: list, hint: 'Oldest first, none overlapping, and only the newest without a last day.' });
  }
  const entered = [
    ...state.known.map((j) => ({ ...j, standing: 'known' })),
    ...state.waiting.map((j) => ({ ...j, standing: 'waiting' })),
  ].filter((j, i, all) => all.findIndex((k) => same(k, j)) === i);
  const strangers = changes.filter((d) => !entered.some((j) => j.startsOn === d));
  if (strangers.length > 0) {
    return err('invalid_input', { field: 'changes', notEntered: strangers, hint: 'changes names the first day of an employment that was entered.' });
  }
  const differing = entered
    .filter((j) => !list.some((k) => same(j, k)))
    .map((j) => ({ ...j, inTheList: list.find((k) => k.startsOn === j.startsOn) ?? null }));
  const unnamed = differing.filter((j) => !changes.includes(j.startsOn));
  if (unnamed.length > 0) {
    return err('employments_differ', {
      differing: unnamed,
      hint: 'These employments were entered and do not stand in the list with exactly their dates. Nothing was kept. Put them in, or, once the person who knows says so, name their first day in changes. Never fill changes in from this answer.',
    });
  }
  const newest = list[list.length - 1] as Employment;
  return ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'hr_employments_set', () => {
    const now = ctx.clock.now();
    addEntry(ctx, person, { ...newest, list, changes });
    ctx.store.db
      .prepare('UPDATE employee SET starts_on = ?, ends_on = ?, updated_at = ? WHERE workspace_id = ? AND id = ?')
      .run(newest.startsOn, newest.endsOn, now, ctx.workspaceId, person.id);
    ctx.audit.record({ entityKind: 'employee', entityId: person.id, action: 'update', actor: ctx.actor, at: now });
    return ok({
      employeeId: person.id,
      ...employmentEcho(ctx, readEmployeeRow(ctx, person.id) as EmployeeRow),
      changed: differing,
      record: { before: { startsOn: person.starts_on, endsOn: person.ends_on }, after: newest },
    });
  });
}
