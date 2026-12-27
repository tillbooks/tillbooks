/**
 * D234 W3 (A12 US-A12.36, row rep-monthly): "wiederkehrender Umsatz pro Monat", the monthly value of what recurs,
 * net of VAT, per customer and in total. A READ: it computes a figure for the eye, nothing posts from it.
 *
 *  - An ACTIVE Serie counts its template total (net, round-once per line, `quantity * price / 1000`) divided by its
 *    months per period: monthly 1, quarterly 3, yearly 12, times its "every N" (US-A12.17); weekly 52/12 per month;
 *    every N days 365/12 / N per month. A paused or ended Serie counts nothing.
 *  - An ACTIVE Mandat counts its fee per month (monthly 1, quarterly 3, half-yearly 6, yearly 12).
 *  - A container on a Serie is a deposit (J02 US-J02.10): a debt, no turnover, so it counts nothing.
 *  - The base currency sums into `totalMinor`; another currency is never converted here (no rate is a fact of a
 *    figure that posts nothing) and sums apart in `otherCurrencies`, so the page can say it.
 *
 * Integer Rappen; one rounding per Serie or Mandat (half away from zero). Scoped to `ctx.workspaceId` (§H-TENANT).
 *
 * The verb is gated on `read_sales` (the Serien). The Mandate are B04's and read under `billing.read`: a caller
 * without it gets the Serien alone, `mandateMinor` 0, no Mandat in `perCustomer`, and `mandateOmitted: true`.
 */

import type { WorkspaceContext } from '../context.js';
import { ok } from '../result.js';
import type { Result } from '../result.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { isContainer } from '../sales/containerDeposits.js';
import { netOfSaid, type SaidLine } from '../sales/lineDiscount.js';

export type RecurringSummaryOk = {
  baseCurrency: string;
  totalMinor: number;
  serienMinor: number;
  mandateMinor: number;
  perCustomer: { contactId: string; name: string | null; monthlyMinor: number }[];
  otherCurrencies: { currency: string; monthlyMinor: number }[];
  counts: { serien: number; mandate: number };
  /** True when the caller lacks `billing.read`, so the Mandate were left out. */
  mandateOmitted: boolean;
};

const RETAINER_MONTHS: Readonly<Record<string, number>> = { monthly: 1, quarterly: 3, half_yearly: 6, yearly: 12 };

/** `value` per period as a value per month, as a fraction num/den of `value` (exact integers until the one round). */
function perMonth(value: number, num: number, den: number): number {
  if (den <= 0) return 0;
  const scaled = value * num;
  return scaled < 0 ? -Math.round(-scaled / den) : Math.round(scaled / den);
}

function serieFactor(interval: string, count: number | null, customDays: number | null): [number, number] {
  const n = count !== null && count > 0 ? count : 1;
  switch (interval) {
    case 'monthly':
      return [1, n];
    case 'quarterly':
      return [1, 3 * n];
    case 'yearly':
      return [1, 12 * n];
    case 'weekly':
      return [52, 12 * n];
    case 'custom':
      return [365, 12 * (customDays !== null && customDays > 0 ? customDays : 30)];
    default:
      return [0, 1];
  }
}

export function recurringSummary(ctx: WorkspaceContext): Result<RecurringSummaryOk> {
  const base = baseCurrencyOf(ctx);
  const perContact = new Map<string, number>();
  const other = new Map<string, number>();
  let serienMinor = 0;
  let mandateMinor = 0;
  const add = (contactId: string, currency: string, value: number, into: 'serie' | 'mandat'): void => {
    if (currency !== base) {
      other.set(currency, (other.get(currency) ?? 0) + value);
      return;
    }
    perContact.set(contactId, (perContact.get(contactId) ?? 0) + value);
    if (into === 'serie') serienMinor += value;
    else mandateMinor += value;
  };

  const serien = ctx.store.db
    .prepare("SELECT contact_id, lines_json, currency, interval, interval_count, custom_days FROM recurring_schedule WHERE workspace_id = ? AND status = 'active'")
    .all(ctx.workspaceId) as { contact_id: string; lines_json: string; currency: string | null; interval: string; interval_count: number | null; custom_days: number | null }[];
  for (const s of serien) {
    let net = 0;
    for (const l of JSON.parse(s.lines_json) as (SaidLine & { itemId?: string | null })[]) {
      if (!isContainer(ctx, l.itemId ?? null)) net += netOfSaid(l);
    }
    const [num, den] = serieFactor(s.interval, s.interval_count, s.custom_days);
    add(s.contact_id, s.currency ?? base, perMonth(net, num, den), 'serie');
  }

  const mandateOmitted = !ctx.capabilities.assert('billing.read').ok;
  const mandate = mandateOmitted
    ? []
    : ctx.store.db
    .prepare("SELECT contact_id, fee_rappen, currency, period FROM retainer WHERE workspace_id = ? AND status = 'active'")
    .all(ctx.workspaceId) as { contact_id: string; fee_rappen: number; currency: string | null; period: string }[];
  for (const m of mandate) add(m.contact_id, m.currency ?? base, perMonth(m.fee_rappen, 1, RETAINER_MONTHS[m.period] ?? 1), 'mandat');

  const names = new Map(
    (ctx.store.db.prepare('SELECT id, name FROM contact WHERE workspace_id = ?').all(ctx.workspaceId) as { id: string; name: string | null }[]).map((c) => [c.id, c.name]),
  );
  const perCustomer = [...perContact.entries()]
    .map(([contactId, monthlyMinor]) => ({ contactId, name: names.get(contactId) ?? null, monthlyMinor }))
    .sort((a, b) => b.monthlyMinor - a.monthlyMinor || a.contactId.localeCompare(b.contactId));
  return ok<RecurringSummaryOk>({
    baseCurrency: base,
    totalMinor: serienMinor + mandateMinor,
    serienMinor,
    mandateMinor,
    perCustomer,
    otherCurrencies: [...other.entries()].map(([currency, monthlyMinor]) => ({ currency, monthlyMinor })).sort((a, b) => a.currency.localeCompare(b.currency)),
    counts: { serien: serien.length, mandate: mandate.length },
    mandateOmitted,
  });
}
