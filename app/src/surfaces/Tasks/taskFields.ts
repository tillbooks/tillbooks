/**
 * The two answers a task form needs that the engine keeps as plain strings: WHO it is for and WHEN it comes back.
 * Shared by the two forms that write a task, Aufgaben and the contact drawer, so both ask in the same words.
 *
 * WHO. The engine takes any non-empty string as `assigneeUserId` (an agent may write one no member has), so the form
 * picks from the people of this book and an unmatched value stays exactly as it was stored: it is an option of its own,
 * shown as it was written, until the person picks somebody. `members` comes from `list_members`; without the right to
 * read it (`read_members`) only the person themselves and the stored value can be offered.
 *
 * The value stored for a member is the ACTOR id once they have one, because that is what `tasks_complete` compares with
 * ("tasks.write OR the assignee", `core/tasks/tasks.ts`), and the user id while their invite is open.
 *
 * WHEN. The recurrence rule stays the engine's closed grammar (`core/tasks/recurrence.ts`); the form names each choice
 * in words. A rule no choice expresses (a weekday, an end) is read out in words as an option of its own and kept.
 */
import { useEffect, useMemo, useState } from 'react';

import type { SelectOption } from '../../components/Select';
import { formatDate, useT } from '../../i18n';
import { refusalText } from '../../components/states';
import { isErr, type Err } from '../../lib/client';
import { useClient } from '../../lib/client-context';
import { displayName, type SeatMember } from '../../lib/displayName';

type Translate = (key: string, params?: Record<string, string | number>) => string;

/** A roster row as this form reads it: the naming fields, plus who can be given work today. */
export interface TaskMember extends SeatMember {
  readonly kind?: string;
  readonly status?: string;
}

/** An id the engine minted for a person. Anything else that names no member is text somebody wrote. */
const PERSON_ID = /^(member:)?user_\S+$/;
const SEATS: readonly string[] = ['studio', 'agent'];

/**
 * A person has two spellings: `user_5` while their invite is open, `member:user_5` once they sign in. Both are the same
 * person, here and in `tasks_complete`.
 */
const userOf = (id: string) => (PERSON_ID.test(id) ? id.replace(/^member:/, '') : id);
export const samePerson = (a: string, b: string) => userOf(a) === userOf(b);

const isMember = (m: TaskMember, id: string) => (m.userId !== null && samePerson(m.userId, id)) || m.actorId === id;

/**
 * A task's assignee for the screen: the person's name, «Ich» for `me` when the roster does not name me, or the text as it
 * was written when it names nobody.
 */
export function assigneeName(id: string, me: string, members: readonly TaskMember[], t: Translate): string {
  const member = members.find((m) => isMember(m, id));
  if (member !== undefined) return displayName(member.actorId ?? member.userId, members, t).label;
  if (id !== '' && samePerson(id, me)) return t('tasks.assignee.me');
  return SEATS.includes(id) || PERSON_ID.test(id) ? displayName(userOf(id), members, t).label : id;
}

/**
 * The people a task can be given to: `me` first, then the book's members by name, machines last. A paused or expired
 * member is offered only where the task is already theirs. `current` is always among the values, unchanged. Two people of
 * one name carry their mail address.
 */
export function assigneeOptions(current: string, me: string, members: readonly TaskMember[], t: Translate): SelectOption[] {
  const rows = members
    .filter((m) => isMember(m, current) || isMember(m, me) || m.status === undefined || m.status === 'active' || m.status === 'pending')
    .map((m) => ({ own: isMember(m, me), machine: m.kind === 'agent' || m.actorId === 'agent', value: isMember(m, current) ? current : (m.actorId ?? m.userId ?? ''), email: m.email?.trim() ?? '' }))
    .filter((r) => r.value !== '')
    .map((r) => ({ ...r, label: assigneeName(r.value, me, members, t) }))
    .sort((a, b) => Number(b.own) - Number(a.own) || Number(a.machine) - Number(b.machine) || a.label.localeCompare(b.label, 'de-CH'));
  const twice = (label: string) => rows.filter((r) => r.label === label).length > 1;
  const options: SelectOption[] = rows.map(({ value, label, email }) => ({ value, label, ...(email !== '' && email !== label && twice(label) ? { hint: email } : {}) }));
  if (!members.some((m) => isMember(m, me))) options.unshift({ value: samePerson(current, me) ? current : me, label: assigneeName(me, me, members, t) });
  if (current !== '' && !options.some((o) => o.value === current)) {
    const unmatched = !SEATS.includes(current) && !PERSON_ID.test(current);
    options.push({ value: current, label: assigneeName(current, me, members, t), ...(unmatched ? { hint: t('tasks.assignee.nobody') } : {}) });
  }
  return options;
}

export interface TaskPeople {
  /** The assignee's name for a row. */
  readonly nameOf: (id: string) => string;
  /** The options of the «Zuständig» field for the value it holds. */
  readonly options: (current: string, me: string) => SelectOption[];
  /** True when this person may not read who has access, so the field cannot offer the others. */
  readonly denied: boolean;
}

/** The roster, read once per workspace. It fails open: names fall back to the seat, the stored value stays. `actor` is who I am here. */
export function useTaskPeople(workspaceId: string | null, actor: string | undefined): TaskPeople {
  const client = useClient();
  const t = useT();
  const [roster, setRoster] = useState<{ members: readonly TaskMember[]; denied: boolean }>({ members: [], denied: false });

  useEffect(() => {
    if (workspaceId === null) return undefined;
    let live = true;
    void client.call('list_members', { workspaceId }).then(({ body, status }) => {
      if (!live) return;
      if (isErr(body)) setRoster({ members: [], denied: body.error === 'permission_denied' || status === 403 });
      else setRoster({ members: (body as unknown as { members?: readonly TaskMember[] }).members ?? [], denied: false });
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId]);

  return useMemo(
    () => ({
      nameOf: (id) => assigneeName(id, actor ?? '', roster.members, t),
      options: (current, me) => assigneeOptions(current, me, roster.members, t),
      denied: roster.denied,
    }),
    [roster, actor, t],
  );
}

/** The rhythms the form offers, each the exact rule it stores. */
const RHYTHMS = [
  '',
  'FREQ=DAILY',
  'FREQ=WEEKLY',
  'FREQ=WEEKLY;INTERVAL=2',
  'FREQ=MONTHLY',
  'FREQ=MONTHLY;INTERVAL=3',
  'FREQ=MONTHLY;INTERVAL=6',
  'FREQ=YEARLY',
] as const;

/** A stored rule in words: «Alle 2 Wochen, am Montag, bis 31.12.2027». A text that is no rule stays as it is. */
export function recurrenceWords(rule: string, t: Translate): string {
  if (rule === '') return t('tasks.recurrence.none');
  const parts = new Map(rule.split(';').map((part) => part.split('=', 2) as [string, string]));
  const freq = (parts.get('FREQ') ?? '').toLowerCase();
  if (!['daily', 'weekly', 'monthly', 'yearly'].includes(freq)) return rule;
  const n = Number(parts.get('INTERVAL') ?? '1');
  const day = parts.get('BYDAY');
  const until = parts.get('UNTIL');
  const count = parts.get('COUNT');
  return [
    n === 1 ? t(`tasks.recurrence.${freq}`) : t(`tasks.recurrence.${freq}N`, { n }),
    ...(day === undefined ? [] : [t(`tasks.recurrence.day.${day}`)]),
    ...(until === undefined ? [] : [t('tasks.recurrence.until', { date: formatDate(until) })]),
    ...(count === undefined ? [] : [t('tasks.recurrence.count', { n: count })]),
  ].join(', ');
}

/** The options of the «Wiederholung» field. A stored rule none of them writes is one more, in words. */
export function recurrenceOptions(current: string, t: Translate): SelectOption[] {
  const words = recurrenceWords(current, t);
  const options = RHYTHMS.map((rule) => ({ value: rule as string, label: recurrenceWords(rule, t) }));
  if (options.some((o) => o.value === current)) return options;
  // The same rhythm written another way (`INTERVAL=1;FREQ=MONTHLY`) takes its place in the list, as it is stored.
  const same = options.findIndex((o) => o.label === words);
  if (same !== -1) return options.map((o, i) => (i === same ? { ...o, value: current } : o));
  return [...options, { value: current, label: words }];
}

/** What a task form holds, as its fields show it. */
export interface TaskDraft {
  title: string;
  assigneeUserId: string;
  dueAt: string;
  reminderAt: string;
  recurrenceRule: string;
  /** The stored due moment when it holds a time of day, which the day field does not show. */
  dueMoment?: string;
}

/** A `datetime-local` value to a sortable ISO instant; empty stays absent. */
export function toInstant(value: string): string | undefined {
  if (value === '') return undefined;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? value : parsed.toISOString();
}

/** A stored instant as the `datetime-local` value of this device's wall clock; what cannot be read is empty. */
function toLocalInput(iso: string | null): string {
  const d = new Date(iso ?? '');
  if (Number.isNaN(d.getTime())) return '';
  const pad = (x: number) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** The form's fields for a stored task. */
export function draftOf(task: { title: string; assigneeUserId: string; dueAt: string | null; reminderAt: string | null; recurrenceRule: string | null }): TaskDraft {
  return {
    title: task.title,
    assigneeUserId: task.assigneeUserId,
    dueAt: task.dueAt?.slice(0, 10) ?? '',
    reminderAt: toLocalInput(task.reminderAt),
    recurrenceRule: task.recurrenceRule ?? '',
    ...(task.dueAt !== null && task.dueAt.length > 10 ? { dueMoment: task.dueAt } : {}),
  };
}

/** A new due day with the time of day of before: the same clock on the wall, also over the change to winter time. */
function movedDue(day: string, before: TaskDraft): string {
  const moment = before.dueMoment;
  if (moment === undefined || before.dueAt === '') return day;
  const asWritten = `${day}${moment.slice(10)}`;
  const moved = new Date(moment);
  if (Number.isNaN(moved.getTime()) || !/(Z|[+-]\d\d:?\d\d)$/.test(moment)) return asWritten;
  moved.setDate(moved.getDate() + Math.round((Date.parse(day) - Date.parse(before.dueAt)) / 86_400_000));
  // Near midnight the instant can fall on the neighbour day; then the picked day is written with its own clock and offset.
  const iso = moved.toISOString();
  if (iso.startsWith(day)) return iso;
  const two = (n: number) => String(n).padStart(2, '0');
  if (`${moved.getFullYear()}-${two(moved.getMonth() + 1)}-${two(moved.getDate())}` !== day) return asWritten;
  const offset = -moved.getTimezoneOffset();
  const zone = `${offset < 0 ? '-' : '+'}${two(Math.floor(Math.abs(offset) / 60))}:${two(Math.abs(offset) % 60)}`;
  return `${day}T${two(moved.getHours())}:${two(moved.getMinutes())}:${two(moved.getSeconds())}${zone}`;
}

/**
 * The `tasks_update` patch: only what the person changed. Sending every field again took the time of day off a due date,
 * lifted a snooze, and refused a task whose reminder has passed; and a field left empty wiped the reminder.
 */
export function taskPatch(before: TaskDraft, after: TaskDraft): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  if (after.title !== before.title) patch.title = after.title;
  if (after.assigneeUserId !== before.assigneeUserId) patch.assigneeUserId = after.assigneeUserId;
  if (after.dueAt !== before.dueAt) patch.dueAt = after.dueAt === '' ? null : movedDue(after.dueAt, before);
  if (after.reminderAt !== before.reminderAt) patch.reminderAt = toInstant(after.reminderAt) ?? null;
  if (after.recurrenceRule !== before.recurrenceRule) patch.recurrenceRule = after.recurrenceRule === '' ? null : after.recurrenceRule;
  return patch;
}

/** Why the engine refused a task, in the same words wherever it is written. */
export function taskErrorText(t: Translate, error: Err): string {
  // A series counts from its due date, so the way out is the date, not another rule.
  if (error.error === 'recurrence_invalid' && error.reason === 'due_at_required') return t('tasks.error.recurrence_needs_due');
  const known = ['reminder_in_past', 'reminder_after_due', 'snooze_in_past', 'recurrence_invalid', 'task_not_open', 'invalid_status_transition'];
  return refusalText(t, error, { own: 'tasks.error', known, keys: { permission_denied: 'tasks.error.permissionDenied.write' } });
}
