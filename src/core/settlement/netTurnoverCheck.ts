/**
 * D243 R03 ka-card-gross (`settlement.net_turnover_check`, default `warn`): CARD AND TWINT TURNOVER IS BOOKED GROSS.
 *
 * A card commission is no reduction of the consideration (MWSTV Art. 46): the sale is the gross the customer paid,
 * the provider's fee is an expense. A source that states its sales NET of the fee books too little turnover and
 * hides the fee. The tell, kept deliberately small (a finding, never a matching engine): a day whose sales
 * (sale + refund) equal its bank payout while the source states no fee for that day. Every real card day carries a
 * fee, so a payout equal to the sales means the fee was taken out of the sales before they reached TILL.
 *
 * Pure over the document's events; reads one setting. Writes nothing.
 */
import type { WorkspaceContext } from '../context.js';
import { getSetting } from '../settings/settings.js';

const SALES = new Set(['sale', 'refund']);
const FEES = new Set(['processing_fee', 'service_fee']);
const PAYOUTS = new Set(['bank_payout', 'bank_payout_summary']);

interface DayFigures {
  salesMinor: number;
  feeMinor: number;
  payoutMinor: number;
}

const minorOf = (amount: unknown): number => Math.round(Number(amount) * 100);

/** The warnings for the days that look booked net of the fee; empty under `off`. */
export function netTurnoverWarnings(ctx: WorkspaceContext, events: readonly Readonly<Record<string, unknown>>[]): string[] {
  if (getSetting<string>(ctx, 'settlement.net_turnover_check') === 'off') return [];
  const days = new Map<string, DayFigures>();
  for (const e of events) {
    const kind = String(e['kind']);
    const day = String(e['day']);
    const m = minorOf(e['amount']);
    if (!Number.isFinite(m)) continue;
    const f = days.get(day) ?? { salesMinor: 0, feeMinor: 0, payoutMinor: 0 };
    if (SALES.has(kind)) f.salesMinor += m;
    else if (FEES.has(kind)) f.feeMinor += m;
    else if (PAYOUTS.has(kind)) f.payoutMinor += m;
    days.set(day, f);
  }
  const out: string[] = [];
  for (const [day, f] of [...days].sort(([a], [b]) => a.localeCompare(b))) {
    if (f.salesMinor > 0 && f.feeMinor === 0 && f.payoutMinor !== 0 && f.salesMinor + f.payoutMinor === 0) {
      out.push(
        `On ${day} the sales equal the bank payout and no fee is stated: the turnover looks net of the fee. Card and TWINT turnover is booked gross and the fee as an expense (MWSTV Art. 46; settlement.net_turnover_check)`,
      );
    }
  }
  return out;
}
