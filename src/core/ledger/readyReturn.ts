/**
 * A03 §3b (`vat-warn`, US-A07.15): BOOKING INTO A PERIOD WHOSE VAT RETURN IS READY.
 *
 * Between the file and the filing nothing used to be said: the return was exported, somebody booked an invoice into the
 * quarter, and the figures typed into the ePortal were no longer the books'. `vat.ready_period_booking` decides: `off` (default,
 * the behaviour of every version before it), `warn` (it books, and the answer says so), `refuse` (`vat_return_ready`).
 *
 * READY means: the checklist of that VAT period holds the export of the file (`ech0217_exported`) or a person's word that it was
 * handed in (`eportal_filed`), as stored. A return that is MARKED as filed is not this question any more: its months carry the
 * lock, and the lock answers first. A booking that touches no VAT (`vatTouch.ts`) cannot move the return and is never asked.
 *
 * THE WARNING HAS ONE DOOR. An invoice, a payment, an import and a rule all post through `postEntry`, and none of them hands its
 * inner answer on. So `postEntry` notes the entry on the running act, and the registry's one write door (`withReadyReturnAct`)
 * puts the notes on the answer of whatever verb was called. A note whose entry was rolled back is dropped: it reads the books.
 */

import type { WorkspaceContext } from '../context.js';
import { err, type OkFields, type Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { listedPeriodOf, vatPeriodTitle } from '../vat/filingCalendar.js';

export const VAT_READY_PERIOD_KEY = 'vat.ready_period_booking';
export type ReadyPeriodMode = 'off' | 'warn' | 'refuse';

/** The return a booking reaches into: its period, how it became ready, and since when. */
export interface ReadyReturn {
  readonly period: string;
  readonly by: 'exported' | 'handed_in';
  readonly since: string;
}

/** What a write answers under `warn`: per return, how many bookings it put into it. */
export interface ReadyReturnNotice extends ReadyReturn {
  readonly bookings: number;
}

export const readyPeriodMode = (ctx: WorkspaceContext): ReadyPeriodMode => getSetting<ReadyPeriodMode>(ctx, VAT_READY_PERIOD_KEY);

/** The ready return whose period holds `date`, or null. The word that it was handed in wins over the export before it. */
export function readyReturnOn(ctx: WorkspaceContext, date: string): ReadyReturn | null {
  const rows = ctx.store.db
    .prepare(
      `SELECT r.period_label AS period, i.item_id AS item, i.completed_at AS since
         FROM checklist_run r
         JOIN checklist_run_item i ON i.run_id = r.id AND i.workspace_id = r.workspace_id
        WHERE r.workspace_id = ? AND r.template_id = 'vat_period' AND r.status <> 'abandoned'
          AND r.period_start <= ? AND r.period_end >= ?
          AND i.item_id IN ('ech0217_exported', 'eportal_filed') AND i.status = 'done'
        ORDER BY CASE i.item_id WHEN 'eportal_filed' THEN 0 ELSE 1 END, r.created_at DESC`,
    )
    .all(ctx.workspaceId, date, date) as { period: string; item: string; since: string }[];
  // A run of a period the book does not file any more (another method or rhythm) speaks for no return.
  const label = rows.length === 0 ? null : listedPeriodOf(ctx, date);
  const row = rows.find((r) => label === null || r.period === label);
  return row === undefined ? null : { period: row.period, by: row.item === 'eportal_filed' ? 'handed_in' : 'exported', since: row.since };
}

/** Under `refuse`: the refusal of a VAT booking into `ready`. Its sentence is the one a surface shows that words no code itself. */
export function readyReturnRefusal(ready: ReadyReturn): Result {
  const period = vatPeriodTitle(ready.period);
  const handedIn = ready.by === 'handed_in';
  return err('vat_return_ready', {
    period: ready.period,
    by: ready.by,
    since: ready.since,
    setting: VAT_READY_PERIOD_KEY,
    sentence: {
      en: `The VAT return ${period} is already ${handedIn ? 'handed in' : 'exported'}. Bookings that touch VAT are not taken there.`,
      'de-CH': `Die MWST-Abrechnung ${period} ist schon ${handedIn ? 'eingereicht' : 'exportiert'}. Buchungen mit MWST-Bezug gehen dort nicht mehr.`,
    },
  });
}

// --- the running act --------------------------------------------------------------------------------------

interface Note extends ReadyReturn {
  readonly entryId: string;
}
interface Act {
  readonly workspaceId: string;
  readonly notes: Note[];
}
const ACTS = new WeakMap<object, Act[]>();

function actsOf(db: object): Act[] {
  const held = ACTS.get(db);
  if (held !== undefined) return held;
  const fresh: Act[] = [];
  ACTS.set(db, fresh);
  return fresh;
}

/** `postEntry` wrote `entryId` into a ready return (mode `warn`). Outside an act (a script on the core) nobody listens. */
export function noteReadyReturn(ctx: WorkspaceContext, entryId: string, ready: ReadyReturn): void {
  const act = actsOf(ctx.store.db).at(-1);
  if (act !== undefined && act.workspaceId === ctx.workspaceId) act.notes.push({ ...ready, entryId });
}

/** Run a write as one act and put what it booked into a ready return on its answer (`vatReturnReady`), absent when nothing. */
export function withReadyReturnAct<T extends OkFields>(ctx: WorkspaceContext, fn: () => Result<T>): Result<T> {
  const acts = actsOf(ctx.store.db);
  const act: Act = { workspaceId: ctx.workspaceId, notes: [] };
  acts.push(act);
  let answer: Result<T>;
  try {
    answer = fn();
  } finally {
    acts.pop();
  }
  if (act.notes.length === 0) return withoutNotice(answer);
  const stands = ctx.store.db.prepare(`SELECT 1 FROM journal_entry WHERE workspace_id = ? AND id = ? AND status <> 'draft'`);
  const kept = act.notes.filter((n) => stands.get(ctx.workspaceId, n.entryId) !== undefined);
  // A verb run by another verb (an approval, a bulk act, a tick) belongs to the outer act too: its caller is told as well.
  // A rule that reacts to an event runs after the commit, when this act has answered: its run stands in the automation log.
  const outer = acts.at(-1);
  if (outer !== undefined && outer.workspaceId === ctx.workspaceId) outer.notes.push(...kept);
  if (!answer.ok || kept.length === 0) return withoutNotice(answer);
  const per = new Map<string, ReadyReturnNotice>();
  for (const { period, by, since } of kept) per.set(period, { period, by, since, bookings: (per.get(period)?.bookings ?? 0) + 1 });
  return { ...answer, vatReturnReady: [...per.values()] };
}

/** A replay hands back the stored answer: it booked nothing now, so the notice of the first time comes off. */
function withoutNotice<T extends OkFields>(answer: Result<T>): Result<T> {
  if (!answer.ok || !Object.hasOwn(answer, 'vatReturnReady')) return answer;
  const { vatReturnReady: _said, ...rest } = answer as Result<T> & { vatReturnReady: unknown };
  return rest as Result<T>;
}
