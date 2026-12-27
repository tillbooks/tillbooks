/** Who has a price of their own among the rules of an item, for the box «Preise». */

/** One rule of `price_rules_list`. */
export interface Rule {
  id: string;
  kind: string;
  who: { contactId?: string; segment?: string };
  where?: { warehouseId?: string };
  priceMinor?: number;
  amountMinor?: number;
  bp?: number;
  currency: string | null;
  unit: string | null;
  minQtyMilli: number | null;
  from: string | null;
  to: string | null;
  state: string;
  origin: string;
  off?: unknown;
  unread?: boolean;
}

/** A price some question can read: switched on, in a unit the item has, and not bound to one warehouse or to goods that come back. */
const reads = (r: Rule): boolean => r.unread !== true && (r.off === undefined || (Array.isArray(r.off) && r.off.length === 0)) && r.where?.warehouseId === undefined && r.origin !== 'credit';
/** The same, and approved. */
const counts = (r: Rule): boolean => r.state === 'live' && reads(r);

export interface Payer {
  key: string;
  contactId?: string;
  segment?: string;
}
/** Everybody first, then the segments, then the customers with a price of their own that holds today or later. */
export function payersOf(rules: Rule[], today: string): Payer[] {
  const seen = new Map<string, Payer>();
  for (const r of rules) {
    if (!counts(r) || (r.to !== null && r.to < today)) continue;
    if (r.who.segment !== undefined) seen.set(`s:${r.who.segment}`, { key: `s:${r.who.segment}`, segment: r.who.segment });
    if (r.who.contactId !== undefined) seen.set(`c:${r.who.contactId}`, { key: `c:${r.who.contactId}`, contactId: r.who.contactId });
  }
  const own = [...seen.values()];
  return [{ key: 'all' }, ...own.filter((p) => p.segment !== undefined), ...own.filter((p) => p.contactId !== undefined)];
}

/** One column of `price_sheet` for one payer on one day (none: today). */
export const columnOf = (p: Payer, at: string | null): Record<string, string> => ({
  ...(p.contactId === undefined ? {} : { contactId: p.contactId }),
  ...(p.segment === undefined ? {} : { segment: p.segment }),
  ...(at === null ? {} : { at }),
});
