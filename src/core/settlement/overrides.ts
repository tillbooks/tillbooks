/**
 * THE PERSON'S ANSWERS PER SETTLEMENT EVENT, read in one place (D198 override, A42 inclusion).
 *
 * Two append-only tables hold an answer per (workspace, system, processor, event id), the latest row per event
 * deciding (rowid order), never a state machine:
 *
 *  - `settlement_event_override` (D198, the owner's answer of 12.11.2026, `resolve_settlement_event`):
 *    `handled_outside` (the event is handled outside the import) or `withdraw_handled`.
 *  - `settlement_event_inclusion` (A42, the Umsatz review, `set_settlement_event_ignored`): `ignored` or
 *    `included`.
 *
 * WHAT THE IMPORT AND THE PRE-FILING CHECK READ (`activeOverridesOf`): the events a person keeps off the
 * import, the union of an active `handled_outside` and a latest inclusion row `ignored`. The import skips such
 * an event (reason `handled_outside` or `ignored`), the check does not list it `missing`, and a restatement
 * arriving after the answer lists it `override_check` (`amendmentsSeen`). An active `handled_outside` decides
 * first: the Umsatz review offers no toggle on it, and it is withdrawn where it was set.
 *
 * `included` only withdraws an ignore: the event is back on its defaults. It never lifts the test default
 * (paper critic M7: a test status belongs to a whole transaction, so a test event is cleared with the D198
 * test track, `resolve_settlement_event not_test`, which reaches every event sharing its keys), the from-date
 * floor, a template skip or a refusal.
 *
 * §H-TENANT: every query names the workspace, the system and the processor. Pure reads.
 */

import type { WorkspaceContext } from '../context.js';
import { standsIn } from './bookings.js';

/** An answer that keeps an event off the import. */
export interface ActiveOverride {
  id: string;
  /** Which answer it is: the D198 override or the A42 ignore. */
  source: 'handled_outside' | 'ignored';
  /** How many `restated` rows the event had when the answer was written. */
  amendmentsSeen: number;
  /** The person's reason ('' when an ignore was saved without one). */
  reason: string;
  actor: string;
  at: string;
  /** D216 W3: the entry that booked the event with its payout, or null for a person's override. */
  entryId: string | null;
}

/** The latest A42 inclusion row of an event. */
export interface InclusionRow {
  id: string;
  eventId: string;
  state: 'ignored' | 'included';
  reason: string | null;
  amendmentsSeen: number;
  actor: string;
  at: string;
}

const eventFilter = (eventId?: string): string => (eventId !== undefined ? 'AND event_id = ?' : '');
const eventParam = (eventId?: string): string[] => (eventId !== undefined ? [eventId] : []);

interface OverrideRow {
  id: string;
  eventId: string;
  resolution: 'handled_outside' | 'withdraw_handled';
  amendmentsSeen: number;
  reason: string;
  actor: string;
  at: string;
  entryId: string | null;
}

/**
 * The override rows of one source that count. A MARK (a row with an entry) counts while its entry stands, over the whole chain
 * of reversals: today, or with `through` through that day (`standsIn`). `withdraw_handled` with an entry takes back a person's
 * own link to it (`resolution.ts`); a booking's own mark is never withdrawn.
 */
function countingRows(ctx: WorkspaceContext, system: string, processor: string, eventId?: string, through?: string, reversedToo = false): OverrideRow[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT o.id, o.event_id AS eventId, o.resolution, o.amendments_seen AS amendmentsSeen, o.reason, o.actor, o.at, o.entry_id AS entryId,
              COALESCE((SELECT 1 FROM journal_entry e WHERE e.workspace_id = o.workspace_id AND e.id = o.entry_id AND e.status = 'posted'), 0) AS posted,
              EXISTS (SELECT 1 FROM journal_entry rv WHERE rv.workspace_id = o.workspace_id AND rv.reverses_entry_id = o.entry_id AND rv.status = 'posted') AS reversed
         FROM settlement_event_override o
        WHERE o.workspace_id = ? AND o.source_system = ? AND o.source_processor = ? ${eventId !== undefined ? 'AND o.event_id = ?' : ''}
        ORDER BY o.rowid`,
    )
    .all(ctx.workspaceId, system, processor, ...eventParam(eventId)) as (OverrideRow & { posted: number; reversed: number })[];
  const unlinked = new Map<string, number>();
  rows.forEach((r, i) => {
    if (r.entryId !== null && r.resolution === 'withdraw_handled') unlinked.set(JSON.stringify([r.eventId, r.entryId]), i);
  });
  const stood = new Map<string, boolean>();
  const stands = (r: (typeof rows)[number]): boolean => {
    if (r.entryId === null || r.posted === 0) return false;
    if (r.reversed === 0 || reversedToo) return true;
    const known = stood.get(r.entryId) ?? standsIn(ctx, r.entryId, through);
    stood.set(r.entryId, known);
    return known;
  };
  return rows.filter((r, i) => r.entryId === null || (r.resolution === 'handled_outside' && i > (unlinked.get(JSON.stringify([r.eventId, r.entryId])) ?? -1) && stands(r)));
}

/** The ACTIVE D198 `handled_outside` overrides of one source (or of one event of it), by event id. */
export function handledOutsideOf(ctx: WorkspaceContext, system: string, processor: string, eventId?: string, through?: string): Map<string, ActiveOverride> {
  const out = new Map<string, ActiveOverride>();
  // D216 critic F1: a MARK (a row with an entry, written by the payout's booking) is not one answer among others
  // that the latest row replaces: while its entry stands the event IS booked, whatever any later row says (a
  // person's override on top of it, a withdraw). So the marks are read first and win; only a person's own rows
  // decide by "latest wins" for an event that carries no standing mark. Once the entry is reversed the mark no
  // longer counts and the event is back on its defaults, with no row to write.
  const marked = new Map<string, ActiveOverride>();
  for (const { eventId: id, resolution, ...r } of countingRows(ctx, system, processor, eventId, through)) {
    if (r.entryId !== null) {
      if (!marked.has(id)) marked.set(id, { ...r, source: 'handled_outside' });
    } else if (resolution === 'handled_outside') out.set(id, { ...r, source: 'handled_outside' });
    else out.delete(id);
  }
  for (const [id, m] of marked) out.set(id, m);
  return out;
}

/**
 * D216 critic F1: every STANDING mark of one source (a payout's booking, a payment, an entry a person linked), by event id, each
 * with the entries that booked it. More than one entry for one event, or a mark beside an import's own booking, is a double
 * booking the pre-filing check reports (`booked_twice`).
 */
export function standingMarksOf(ctx: WorkspaceContext, system: string, processor: string, eventId?: string, through?: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const r of countingRows(ctx, system, processor, eventId, through)) {
    if (r.entryId === null) continue;
    const list = out.get(r.eventId) ?? [];
    if (!list.includes(r.entryId)) list.push(r.entryId);
    out.set(r.eventId, list);
  }
  return out;
}

/** Every entry an event of the source is or was booked with by a mark, reversed ones too, without the links a person took back. */
export function linkedEntriesOf(ctx: WorkspaceContext, system: string, processor: string): { eventId: string; entryId: string }[] {
  return countingRows(ctx, system, processor, undefined, undefined, true).flatMap(({ eventId, entryId }) => (entryId === null ? [] : [{ eventId, entryId }]));
}

/** The latest A42 inclusion row per event of one source (or of one event of it). */
export function latestInclusionsOf(ctx: WorkspaceContext, system: string, processor: string, eventId?: string): Map<string, InclusionRow> {
  const rows = ctx.store.db
    .prepare(
      `SELECT id, event_id, state, reason, amendments_seen, actor, at FROM settlement_event_inclusion
        WHERE workspace_id = ? AND source_system = ? AND source_processor = ? ${eventFilter(eventId)}
        ORDER BY rowid`,
    )
    .all(ctx.workspaceId, system, processor, ...eventParam(eventId)) as {
    id: string;
    event_id: string;
    state: 'ignored' | 'included';
    reason: string | null;
    amendments_seen: number;
    actor: string;
    at: string;
  }[];
  const out = new Map<string, InclusionRow>();
  for (const r of rows) out.set(r.event_id, { id: r.id, eventId: r.event_id, state: r.state, reason: r.reason, amendmentsSeen: r.amendments_seen, actor: r.actor, at: r.at });
  return out;
}

/**
 * The events a person keeps off the import (module header): an active `handled_outside`, else a latest
 * inclusion row `ignored`.
 */
export function activeOverridesOf(ctx: WorkspaceContext, system: string, processor: string, eventId?: string, through?: string): Map<string, ActiveOverride> {
  const out = handledOutsideOf(ctx, system, processor, eventId, through);
  for (const [id, row] of latestInclusionsOf(ctx, system, processor, eventId)) {
    if (row.state !== 'ignored' || out.has(id)) continue;
    out.set(id, { id: row.id, source: 'ignored', amendmentsSeen: row.amendmentsSeen, reason: row.reason ?? '', actor: row.actor, at: row.at, entryId: null });
  }
  return out;
}
