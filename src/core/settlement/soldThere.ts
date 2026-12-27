/**
 * Did the other source BOOK the sale a payment went to (A43 §2c)? Read from what stands on the books, not from what its file or
 * feed showed: an order its template skips, one from before its first day and one somebody ignored are seen, and their turnover
 * stands nowhere.
 *
 *  - `no_sale`: that source has no such sale in the month of the payment; or it has the payment's number, and every order with
 *    that number was left out (an order without a number has its id for one, as in a table read without a column for it).
 *  - `no_refund`: the payment gives money back, and that source shows no refund with its number; where it does not know the
 *    number, no refund in that month. The turnover of what was given back still stands.
 *
 * An order that is only missing or waits is named by the check itself, so it counts as there. One marked as handled outside the
 * import counts as there too: somebody said so. Nothing here decides how a payment is booked.
 *
 * §H-TENANT: every query names the workspace, the system and the processor.
 */

import type { WorkspaceContext } from '../context.js';
import { activeOverridesOf } from './overrides.js';
import { plainIdOf } from './readings.js';
import { sameNumber } from './saleInvoice.js';
import type { SourceName, SourcePairs } from './salePair.js';

export type NotThere = 'no_sale' | 'no_refund';

/** What a source has on the books or still to come (`there`) and what it left out for good, by kind. */
interface Shown {
  months: Record<'sale' | 'refund', Set<string>>;
  there: Record<'sale' | 'refund', Set<string>>;
  leftOut: Record<'sale' | 'refund', Set<string>>;
}

const sets = (): Record<'sale' | 'refund', Set<string>> => ({ sale: new Set(), refund: new Set() });

export class SoldThere {
  private readonly shown = new Map<string, Shown>();
  private readonly numbers = new Map<string, Map<string, Set<string>>>();

  /** With `through` a booking counts when it stood through that day (one made later: when it stands today), else when it stands today. */
  constructor(
    private readonly ctx: WorkspaceContext,
    private readonly pairs: SourcePairs,
    private readonly through?: string,
  ) {}

  /** What is not there of a payment of `source` that went to `of`; null: it is there. */
  missing(source: SourceName, of: SourceName, e: { eventId: string; kind: string; day: string }): NotThere | null {
    const at = this.of(of);
    const numbers = [...(this.numbersOf(source).get(e.eventId) ?? [])];
    const kind = e.kind === 'refund' ? 'refund' : 'sale';
    const knows = (set: Set<string>): boolean => numbers.some((n) => set.has(n));
    const inMonth = at.months[kind].has(e.day.slice(0, 7));
    if (kind === 'sale') return !inMonth || (knows(at.leftOut.sale) && !knows(at.there.sale)) ? 'no_sale' : null;
    if (knows(at.there.refund)) return null;
    return !inMonth || knows(at.leftOut.refund) || knows(at.there.sale) || knows(at.leftOut.sale) ? 'no_refund' : null;
  }

  private numbersOf(s: SourceName): Map<string, Set<string>> {
    const k = JSON.stringify([s.system, s.processor]);
    const kept = this.numbers.get(k) ?? this.pairs.numbersById(s);
    this.numbers.set(k, kept);
    return kept;
  }

  private of(s: SourceName): Shown {
    const k = JSON.stringify([s.system, s.processor]);
    const kept = this.shown.get(k);
    if (kept !== undefined) return kept;
    const out: Shown = { months: sets(), there: sets(), leftOut: sets() };
    const db = this.ctx.store.db;
    const standing = this.pairs.bookings.standing(s, this.through);
    const said = activeOverridesOf(this.ctx, s.system, s.processor);
    const kinds = this.pairs.source(s)?.template.kinds as Partial<Record<string, { action: string }>> | undefined;
    const from = (db.prepare('SELECT from_date AS day FROM settlement_source WHERE workspace_id = ? AND source_system = ? AND source_processor = ?').get(this.ctx.workspaceId, s.system, s.processor) as { day: string } | undefined)?.day;
    const rows = db
      .prepare(
        `SELECT f.event_id AS id, f.kind, f.day FROM settlement_feed_event f
          WHERE f.workspace_id = ? AND f.source_system = ? AND f.source_processor = ? AND f.kind IN ('sale', 'refund') AND f.test = 0`,
      )
      .all(this.ctx.workspaceId, s.system, s.processor) as { id: string; kind: 'sale' | 'refund'; day: string }[];
    const numbers = this.numbersOf(s);
    for (const r of rows) {
      const word = said.get(r.id);
      const off = word === undefined ? kinds?.[r.kind]?.action === 'skip' || (from !== undefined && r.day < from) : word.source === 'ignored';
      const there = standing.has(r.id) || !off;
      if (there) out.months[r.kind].add(r.day.slice(0, 7));
      for (const n of numbers.get(r.id) ?? [r.id, plainIdOf(r.id)].map(sameNumber).filter((x) => x.length > 0)) (there ? out.there : out.leftOut)[r.kind].add(n);
    }
    this.shown.set(k, out);
    return out;
  }
}
