/**
 * The note of a customer who owes money, with a day to come back to (US-A16.15, the Kundenakte of Offene Posten).
 *
 * NO TABLE OF ITS OWN. It is a task (E03) linked to the contact, so it stands in Aufgaben and, on its day, in Pendenzen,
 * and every rule of a task applies: who may write it (`tasks.write`), its audit, its cancel. `task.topic` marks it, so
 * another person's task on the same customer is never read as the note, never changed and never cancelled by it.
 *
 *  - one open note per customer: a second write changes the first.
 *  - the title IS the note. A day without a note carries TILL's own title and the topic `open_items_day`, and reads back
 *    as an empty note.
 *  - both empty takes the task away (`cancelTask`), done in Aufgaben ends it too.
 *
 * A field left out stays as it is, so the page can store the note when its field is left without knowing the day.
 * `previous` is what an undo writes back.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { requireString } from '../ledger/inputGuards.js';
import { isIsoDate } from '../recurring/dates.js';
import { resolveContactRef } from '../sales/contact.js';
import { cancelTask, createTask, updateTask } from '../tasks/tasks.js';
import type { TaskRow } from '../tasks/tasks.js';

const TOPIC_NOTE = 'open_items';
const TOPIC_DAY = 'open_items_day';
/** The title of a day without a note; the customer's name follows. */
const DAY_TITLE = 'Nachfassen';
export const FOLLOW_UP_NOTE_MAX = 500;

export interface FollowUp {
  taskId: string;
  note: string | null;
  followUpOn: string | null;
}

export interface FollowUpInput {
  customerId?: unknown;
  note?: unknown;
  followUpOn?: unknown;
  idempotencyKey?: unknown;
}

function openRow(ctx: WorkspaceContext, customerId: string): TaskRow | undefined {
  // The newest wins: a merge may bring a second note onto the surviving contact, which then stays a task of its own.
  return ctx.store.db
    .prepare(
      `SELECT * FROM task
        WHERE workspace_id = ? AND entity_kind = 'contact' AND entity_id = ? AND topic IN (?, ?) AND status IN ('open', 'doing')
        ORDER BY created_at DESC, id DESC LIMIT 1`,
    )
    .get(ctx.workspaceId, customerId, TOPIC_NOTE, TOPIC_DAY) as TaskRow | undefined;
}

function viewOf(row: TaskRow | undefined): FollowUp | null {
  if (row === undefined) return null;
  const ownTitle = row.topic === TOPIC_DAY && row.title.startsWith(DAY_TITLE);
  return { taskId: row.id, note: ownTitle ? null : row.title, followUpOn: row.due_at === null ? null : row.due_at.slice(0, 10) };
}

/** The open note of one customer of this workspace, or null. The caller resolved the contact already. */
export function followUpOf(ctx: WorkspaceContext, customerId: string): FollowUp | null {
  return viewOf(openRow(ctx, customerId));
}

/** Undefined: leave it. Null: empty it. A string: the new value. */
function readNote(value: unknown): string | null | undefined | false {
  if (value === undefined || value === null) return value;
  if (typeof value !== 'string') return false;
  const text = value.replace(/\s+/g, ' ').trim();
  return text.length > FOLLOW_UP_NOTE_MAX ? false : text === '' ? null : text;
}

function readDay(value: unknown): string | null | undefined | false {
  if (value === undefined || value === null) return value;
  if (value === '') return null;
  return typeof value === 'string' && isIsoDate(value) ? value : false;
}

export function setFollowUp(ctx: WorkspaceContext, input: FollowUpInput): Result {
  const guard = requireString(input.customerId, 'customerId') ?? requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  const note = readNote(input.note);
  if (note === false) return err('invalid_input', { field: 'note', maxLength: FOLLOW_UP_NOTE_MAX });
  const day = readDay(input.followUpOn);
  if (day === false) return err('invalid_input', { field: 'followUpOn' });
  if (note === undefined && day === undefined) return err('invalid_input', { field: 'note' });

  // A contact of another workspace and one that does not exist answer alike: neither is this workspace's.
  const customer = resolveContactRef(ctx, input.customerId as string);
  if (customer === null || customer.name === null) return err('not_found', { customerId: input.customerId });

  return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey as string, 'open_items_followup', (): Result => {
    const row = openRow(ctx, customer.id);
    const before = viewOf(row);
    const previous = { note: before?.note ?? null, followUpOn: before?.followUpOn ?? null };
    const next = { note: note === undefined ? previous.note : note, followUpOn: day === undefined ? previous.followUpOn : day };
    const answer = (changed: boolean): Result => ok({ customerId: customer.id, followUp: followUpOf(ctx, customer.id), previous, changed });

    if (next.note === previous.note && next.followUpOn === previous.followUpOn) return answer(false);
    if (next.note === null && next.followUpOn === null) {
      const gone = cancelTask(ctx, { taskId: (row as TaskRow).id });
      return gone.ok ? answer(true) : gone;
    }
    const topic = next.note === null ? TOPIC_DAY : TOPIC_NOTE;
    const title = next.note ?? `${DAY_TITLE}: ${customer.name}`;
    const written =
      row === undefined
        ? createTask(
            ctx,
            {
              title,
              assigneeUserId: ctx.actor,
              ...(next.followUpOn === null ? {} : { dueAt: next.followUpOn }),
              entityKind: 'contact',
              entityId: customer.id,
            },
            { topic },
          )
        : updateTask(
            ctx,
            { taskId: row.id, patch: { ...(next.note === previous.note ? {} : { title }), ...(next.followUpOn === previous.followUpOn ? {} : { dueAt: next.followUpOn }) } },
            { topic },
          );
    return written.ok ? answer(true) : written;
  });
}
