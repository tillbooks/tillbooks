/**
 * THE ONE WAY BACK INTO THE IMPORT (A43 §2d), for the words, the step, a row taken in by hand and the payments a source was stated
 * to make. The flags, the first day, the template, the locks and the settings decide as always. Nothing sent is lost from sight:
 *
 *     sent = booked + withPayout + refused
 *
 *  - `booked`: an entry or a payment that did not exist before.
 *  - `withPayout`: its payout books it. A payout itself comes with its bank line.
 *  - `refused`: everything else, with its code: the import's own first; `settlement_template_incomplete`, a kind the template does
 *    not name any more (the others go in all the same); `same_id_open`, see `overOpen`; `already_on_books`; what it waits for (`reading_waits`,
 *    `invoice_waits`, `pair_waits`); why the import leaves it out (`template_skip` and its like).
 *
 * One document per source, rows by hand apart from the others (by hand holds for a whole document), at most 10'000 events. The
 * n-th occurrence of an id goes into the n-th document: two readings may hold one id text, and a document may hold it once.
 * A source whose template does not hold is not sent. INSIDE the caller's transaction, which rolls everything back.
 */

import type { WorkspaceContext } from '../context.js';
import type { RefundOverCredit } from '../debtors/refundCredit.js';
import type { Err } from '../result.js';
import type { SettlementKind } from './format.js';
import { importReadingRows } from './importSettlement.js';
import type { SettlementEventOutcome } from './importSettlement.js';
import { booksDirect, openNow } from './openNow.js';
import type { OpenEvent } from './openNow.js';
import { documentEventsOf, isTruncated } from './openSales.js';
import { isPayoutKind, readingsHeldOf } from './readings.js';
import type { ReadingRow } from './readings.js';
import { paidOver } from './saleInvoice.js';
import type { PaidOver } from './saleInvoice.js';
import { clearingListOf } from './clearingDays.js';
import { holdsNow, readStoredTemplate } from './template.js';

/** Rolls the whole act back and answers its refusal. */
export class Abort extends Error {
  constructor(readonly refusal: Err) {
    super(refusal.error);
  }
}

export type NotBooked = { eventId: string | null; day: string | null; code: string };
export type Sent = {
  /** What this act sent through the import: `booked` + `withPayout` + `refused`. */
  sent: number;
  /** Entries and payments made in this act. */
  booked: number;
  /** Left to a payout, which books it with its bank line. */
  withPayout: number;
  refused: NotBooked[];
} & PaidOver;

/** A row of a reading, as it was read. */
export interface RowToSend {
  system: string;
  processor: string;
  row: ReadingRow;
  byHand: boolean;
}

const DOCUMENT_MAX = 10_000;
const isErr = (x: unknown): x is Err => typeof x === 'object' && x !== null && (x as { ok?: unknown }).ok === false;

interface Item {
  id: string;
  /** As the caller knows it, for the refusal of a document that was not read. */
  eventId: string;
  day: string;
  kind: string;
  doc: unknown;
}

/** The n-th occurrence of an id into the n-th document, each cut at the size a document may have. */
export function documentsOf<T extends { id: string }>(items: readonly T[]): T[][] {
  const seen = new Map<string, number>();
  const layers: T[][] = [];
  for (const i of items) {
    const n = seen.get(i.id) ?? 0;
    seen.set(i.id, n + 1);
    (layers[n] ??= []).push(i);
  }
  return layers.flatMap((l) => Array.from({ length: Math.ceil(l.length / DOCUMENT_MAX) }, (_, k) => l.slice(k * DOCUMENT_MAX, (k + 1) * DOCUMENT_MAX)));
}

/**
 * Under `settlement.same_event_again` = `book` one id text is one event: a row that carries the id of an open event with other
 * figures would restate it, and the open one would be gone without a word. Such a row is refused until the open one is booked.
 */
function overOpen(ctx: WorkspaceContext, rows: readonly RowToSend[]): (r: RowToSend) => boolean {
  if (rows.length === 0 || readingsHeldOf(ctx)) return () => false;
  const idOf = (e: { system: string; processor: string }, id: string): string => JSON.stringify([e.system, e.processor, id]);
  const open = new Map(openNow(ctx, rows).map((e) => [idOf(e, e.eventId), e]));
  return (r) => {
    const e = open.get(idOf(r, r.row.mintedId));
    return e !== undefined && (e.kind !== r.row.kind || e.day !== r.row.day || e.amountMinor !== r.row.amountMinor || e.netMinor !== r.row.netMinor || e.vatMinor !== r.row.vatMinor);
  };
}

export function send(ctx: WorkspaceContext, events: readonly OpenEvent[], rows: readonly RowToSend[], reason: string | null): { answer: Sent; outcomes: SettlementEventOutcome[]; payments: number } {
  const out = { sent: events.length + rows.length, booked: 0, withPayout: 0, refused: [] as NotBooked[] };
  const over: RefundOverCredit[] = [];
  const outcomes: SettlementEventOutcome[] = [];
  let payments = 0;
  const direct = booksDirect(ctx);
  const groups = new Map<string, { system: string; processor: string; byHand: boolean; items: Item[] }>();
  const groupOf = (system: string, processor: string, byHand: boolean): Item[] => {
    const k = JSON.stringify([system, processor, byHand]);
    const g = groups.get(k) ?? { system, processor, byHand, items: [] };
    groups.set(k, g);
    return g.items;
  };
  const bySource = new Map<string, OpenEvent[]>();
  for (const e of events) {
    // Without its refs it cannot be told from another reading's. Its payout books it all the same.
    if (isTruncated(e)) {
      if (!direct && e.state === 'free') out.withPayout += 1;
      else out.refused.push({ eventId: e.eventId, day: e.day, code: 'refs_truncated' });
      continue;
    }
    const k = JSON.stringify([e.system, e.processor]);
    const list = bySource.get(k);
    if (list === undefined) bySource.set(k, [e]);
    else list.push(e);
  }
  for (const list of bySource.values()) {
    const { system, processor } = list[0] as OpenEvent;
    const to = groupOf(system, processor, false);
    documentEventsOf(ctx, { system, processor }, list).forEach((doc, i) => {
      const e = list[i] as OpenEvent;
      to.push({ id: (doc as { id: string }).id, eventId: e.eventId, day: e.day, kind: e.kind, doc });
    });
  }
  const restates = overOpen(ctx, rows);
  for (const r of rows) {
    const { system, processor, row, byHand } = r;
    if (restates(r)) {
      out.refused.push({ eventId: row.mintedId, day: row.day, code: 'same_id_open' });
      continue;
    }
    groupOf(system, processor, byHand).push({ id: row.mintedId, eventId: row.mintedId, day: row.day, kind: row.kind, doc: JSON.parse(row.eventJson as string) as unknown });
  }

  const lastEntry = (ctx.store.db.prepare('SELECT COALESCE(MAX(rowid), 0) AS n FROM journal_entry WHERE workspace_id = ?').get(ctx.workspaceId) as { n: number }).n;
  const entryRow = ctx.store.db.prepare('SELECT rowid AS n FROM journal_entry WHERE workspace_id = ? AND id = ?');
  const counted = new Set<string>();
  const madeNow = (entryId: string | undefined): boolean => {
    if (entryId === undefined || counted.has(entryId) || (entryRow.get(ctx.workspaceId, entryId) as { n: number }).n <= lastEntry) return false;
    counted.add(entryId);
    return true;
  };
  for (const g of [...groups.values()].sort((a, b) => Number(a.byHand) - Number(b.byHand))) {
    const stored = readStoredTemplate(ctx, g.system, g.processor);
    const refuseAll = (list: readonly Item[], code: string): void => void out.refused.push(...list.map((i) => ({ eventId: i.eventId, day: i.day, code })));
    if (stored === null || holdsNow(ctx, stored.template, clearingListOf(ctx, g.system, g.processor)?.rows ?? []).invalid !== null) {
      refuseAll(g.items, stored === null ? 'settlement_template_missing' : 'settlement_template_invalid');
      continue;
    }
    const mapped = (i: Item): boolean => stored.template.kinds[i.kind as SettlementKind] !== undefined;
    refuseAll(g.items.filter((i) => !mapped(i)), 'settlement_template_incomplete');
    for (const part of documentsOf(g.items.filter(mapped))) {
      const done = importReadingRows(ctx, g.system, g.processor, part.map((i) => i.doc), { byHand: g.byHand, reason });
      if (isErr(done)) {
        // The whole document is refused before anything of it is written.
        refuseAll(part, done.error);
        continue;
      }
      over.push(...(done.refundOverCredit ?? []));
      outcomes.push(...done.events);
      for (const o of done.events) {
        const refuse = (code: string): void => void out.refused.push({ eventId: o.id, day: o.day, code });
        if ((o.outcome === 'booked' || o.reason === 'pays_invoice') && madeNow(o.entryId)) {
          out.booked += 1;
          if (o.reason === 'pays_invoice') payments += 1;
        } else if (o.outcome === 'refused') refuse(o.code ?? 'refused');
        else if (o.entryId !== undefined) refuse('already_on_books');
        else if (o.reason === 'with_payout' || (isPayoutKind(o.kind) && o.reason !== 'reading_waits' && o.reason !== 'reading_outside')) out.withPayout += 1;
        else refuse(o.reason ?? 'refused');
      }
    }
  }
  return { answer: { ...out, ...paidOver(over) }, outcomes, payments };
}
