/**
 * OBSERVED SALES AS THE DOCUMENT THEY CAME FROM (A43 §2b, §2c): what an answer or a statement frees goes through the import
 * once more, as it was last stated and under the id its reading gave it, so the flags, the from-date, the template, the locks
 * and the settings decide as always. A sale whose refs were too long to keep cannot be told from another reading's: it comes
 * in with the next file or pull. §H-TENANT: every query names the workspace, the system and the processor.
 */

import type { WorkspaceContext } from '../context.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { decimal } from './readings.js';
import { latestFigures } from './restated.js';
import type { OpenSale } from './saleInvoice.js';

export interface OfSource {
  system: string;
  processor: string;
}

/** An open sale with the figures its producer stated last. */
export function latestOf(ctx: WorkspaceContext, s: OfSource, e: OpenSale): OpenSale {
  const { eventId, kind, day, amountMinor, netMinor, vatMinor } = e;
  return { ...e, ...latestFigures(ctx, s.system, s.processor, { eventId, kind, day, amountMinor, netMinor, vatMinor }) };
}

/** Its refs were too long to keep, so it cannot be told from another reading's: only the next file or pull books it. */
export const isTruncated = (e: OpenSale): boolean => e.refsJson !== null && e.refsJson.includes('"truncated":true');

/** One event of `till-settlement/v1` per sale, in the order given. A sale with truncated refs is not for this (`send.ts`). */
export function documentEventsOf(ctx: WorkspaceContext, s: OfSource, sales: readonly OpenSale[]): unknown[] {
  const minted = ctx.store.db.prepare(
    `SELECT minted_id FROM settlement_reading_row WHERE workspace_id = ? AND source_system = ? AND source_processor = ? AND event_id = ? AND state = 'taken_in' ORDER BY rowid DESC LIMIT 1`,
  );
  const number = ctx.store.db.prepare(
    `SELECT number FROM settlement_event_document WHERE workspace_id = ? AND source_system = ? AND source_processor = ? AND event_id = ? AND number <> '' ORDER BY rowid DESC LIMIT 1`,
  );
  const at = [ctx.workspaceId, s.system, s.processor] as const;
  const currency = baseCurrencyOf(ctx);
  return sales.map((e) => ({
    id: (minted.get(...at, e.eventId) as { minted_id: string } | undefined)?.minted_id ?? e.eventId,
    kind: e.kind,
    day: e.day,
    currency,
    amount: decimal(e.amountMinor),
    net: decimal(e.netMinor),
    vat: e.vatMinor === null ? null : { amount: decimal(e.vatMinor) },
    document: { type: null, number: (number.get(...at, e.eventId) as { number: string } | undefined)?.number ?? null },
    counterparty: e.counterparty,
    description: e.description,
    ...(e.refsJson !== null ? { refs: JSON.parse(e.refsJson) as unknown } : {}),
  }));
}
