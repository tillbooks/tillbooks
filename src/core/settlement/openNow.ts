/**
 * WHAT STANDS OPEN, AND WHAT WOULD HAPPEN TO IT NOW (A43 §2d): the one judge of an event a source showed and no book holds. Every
 * list, every word, the step and the year close ask here, so none of them works out by itself what another works out differently.
 * It is judged by what the import would do NOW (`memberDecider`), never by what the import answered when the event came: the
 * log is no judge.
 *
 *  - `asks`: a person says something first: the number of an invoice, another source, a kind the template asks about.
 *  - `pays`: it pays its invoice as soon as it is sent.
 *  - `free`: the books take it. Where a payout books its members, the payout does.
 *  - `refused`: the books refuse it as it stands, with the code: no exact VAT; `refs_truncated` where events book by themselves
 *    (its refs were too long to keep, so only the next file or pull books it); `settlement_template_invalid`, every event of a
 *    source whose template does not hold; `clearing_account_unusable`, where the clearing account of its day is archived.
 *
 * What is none of the four is not listed: a test, one ignored or left out, a day before the source's first, a kind the template
 * skips, an amount of zero, and one the import booked, whether or not its entry was reversed. An event is of the kind its
 * producer stated last: a payout restated as a sale is a sale. A payout is listed only where the template books that kind by itself.
 * A lock and a filed VAT return are not judged here: `free` may still be refused by them.
 * §H-TENANT: every query names the workspace, the system and the processor.
 */

import type { WorkspaceContext } from '../context.js';
import { isTruncated } from './openSales.js';
import { activeOverridesOf } from './overrides.js';
import { memberDecider, payoutBookingModeOf } from './payoutBreakdown.js';
import { isPayoutKind } from './readings.js';
import { foldStated, restatementsOf } from './restated.js';
import { InvoiceQuestions } from './saleInvoice.js';
import type { OpenSale } from './saleInvoice.js';
import { sameSource, SourcePairs } from './salePair.js';
import type { SourceName } from './salePair.js';
import { accountAt } from './clearingDays.js';
import { holdsNow } from './template.js';

export type OpenState = 'asks' | 'pays' | 'free' | 'refused';
export type OpenQuestion = 'invoice_waits' | 'pair_waits' | 'needs_attention';

/** An open event with the figures its producer stated last. */
export interface OpenEvent extends OpenSale {
  system: string;
  processor: string;
  state: OpenState;
  /** Why the books refuse it, or null. */
  code: string | null;
  /** What a person is asked, or null. Under a template that does not hold the event is `refused` and still asks. */
  asks: OpenQuestion | null;
  /** The payment of another source's sale: no turnover. */
  payment: boolean;
}

const isSaleKind = (kind: string): boolean => kind === 'sale' || kind === 'refund';
export const isSale = (e: { kind: string }): boolean => isSaleKind(e.kind);
const keyOf = (e: { system: string; processor: string; eventId: string }): string => JSON.stringify([e.system, e.processor, e.eventId]);

/** Does each event book by itself, or with its payout? */
export const booksDirect = (ctx: WorkspaceContext): boolean => payoutBookingModeOf(ctx) === 'transfer_only';

/** The open events of the sources named, or of all, each source's by day and then as they came: the order the import takes them in. */
export function openNow(ctx: WorkspaceContext, only: readonly SourceName[] | null = null, pairs = new SourcePairs(ctx)): OpenEvent[] {
  const direct = booksDirect(ctx);
  const rowsOf = ctx.store.db.prepare(
    `SELECT f.event_id AS eventId, f.kind, f.day, f.amount_minor AS amountMinor, f.net_minor AS netMinor, f.vat_minor AS vatMinor, f.description, f.counterparty, f.refs_json AS refsJson
       FROM settlement_feed_event f
      WHERE f.workspace_id = ? AND f.source_system = ? AND f.source_processor = ?
        AND NOT EXISTS (SELECT 1 FROM settlement_event s WHERE s.workspace_id = f.workspace_id AND s.source_system = f.source_system AND s.source_processor = f.source_processor AND s.event_id = f.event_id)
      ORDER BY f.rowid`,
  );
  let shared: InvoiceQuestions | undefined;
  return [...pairs.sources().values()].flatMap((s) => {
    if (only !== null && !only.some((o) => sameSource(o, s))) return [];
    const rows = rowsOf.all(ctx.workspaceId, s.system, s.processor) as OpenSale[];
    if (rows.length === 0) return [];
    const kept = activeOverridesOf(ctx, s.system, s.processor);
    const changes = restatementsOf(ctx, s.system, s.processor);
    const { invalid, unusable } = holdsNow(ctx, s.template, s.clearing);
    const q = new InvoiceQuestions(ctx, s.system, s.processor, shared);
    shared ??= q;
    const decide = memberDecider(ctx, s, s.template, pairs, q, true);
    const out = rows.flatMap((r): OpenEvent[] => {
      if (kept.has(r.eventId)) return [];
      const stated = changes.get(r.eventId);
      const e: OpenSale = stated === undefined ? r : { ...r, ...foldStated(r, stated) };
      // A payout comes with its bank line. Only where events book by themselves may the template book it as one.
      if (isPayoutKind(e.kind) && !direct) return [];
      // By the clearing account of its day (A42 §18), as the import books it.
      const clearing = accountAt(s.clearing, e.day);
      const now = decide(e, clearing);
      const event = (state: OpenState, code: string | null, asks: OpenQuestion | null): OpenEvent[] => [
        {
          ...e,
          system: s.system,
          processor: s.processor,
          ...(invalid !== null
            ? { state: 'refused', code: 'settlement_template_invalid' }
            : state !== 'asks' && unusable.has(clearing)
              ? { state: 'refused', code: 'clearing_account_unusable' }
              : { state, code }),
          asks,
          payment: now.paymentOf !== undefined,
        },
      ];
      if (now.outcome === 'booked') return direct && isTruncated(e) ? event('refused', 'refs_truncated', null) : event('free', null, null);
      if (now.outcome === 'refused') return event('refused', now.code ?? 'refused', null);
      if (now.outcome !== 'needs_attention') return [];
      if (now.code === 'pair_waits') return event('asks', null, 'pair_waits');
      if (now.code !== 'invoice_waits') return event('asks', null, 'needs_attention');
      // The payout's plan leaves both to a person; here the one that pays by itself is told from the one that asks.
      const route = pairs.route(q, e);
      if (route.to !== 'invoice' || route.asked.state !== 'pays') return event('asks', null, 'invoice_waits');
      return isTruncated(e) ? event('refused', 'refs_truncated', null) : event('pays', null, null);
    });
    return out.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
  });
}

/** The open sales and refunds of a source an answer may be about: not those of a kind the template asks about, which is answered in the template. */
export function openSalesNow(ctx: WorkspaceContext, s: SourceName, pairs?: SourcePairs): OpenEvent[] {
  return openNow(ctx, [s], pairs).filter((e) => isSale(e) && e.asks !== 'needs_attention');
}

/**
 * What a word frees: it asked before and asks nothing now, or the books refused it before for a reason the word takes away.
 * What was free already is not freed: it stands in `toBook`, and a word said again books nothing.
 */
export function freedBy(before: readonly OpenEvent[], after: readonly OpenEvent[]): OpenEvent[] {
  const held = new Map(before.filter((e) => e.asks !== null || e.state === 'refused').map((e) => [keyOf(e), e]));
  return after.filter((e) => {
    const was = held.get(keyOf(e));
    return was !== undefined && e.asks === null && (was.asks !== null || e.state !== 'refused');
  });
}
