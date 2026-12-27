/**
 * The proposal for a payment on NAMED open items (`suggest_payment_matches { documentIds, amountMinor }`): the exact
 * `allocations` that `preview_payment` and `record_payment` then take, so neither the Studio nor an agent works out a
 * split, a Skonto or a Mahngebühr itself.
 *
 * It is a READ and a proposal: it writes nothing and it changes no posting rule. The plan of A14 (`planPayment`) stays
 * the only judge of what may post; a figure this module gets wrong is refused or shown there, never booked past it.
 *
 * THE ORDER. Oldest due first (OR 87); within an invoice its principal before its booked Mahngebühr, or the fee first
 * with `payments.fees_first` (OR 85), the order `distributionOf` uses. An invoice takes at most what is still to be
 * paid on it, which is its open amount less its open credit notes (`creditCoverMinor`, A16's `creditedOpenMinor`); only
 * money left over after every item is served goes on to the part a credit note covers, and what is left after that is
 * parked as a Guthaben of the customer (`onAccountMinor`).
 *
 * A NAMED ITEM THAT TAKES NO MONEY IS A REFUSAL (`documents_not_payable`, in `matching.ts`), never a silent Guthaben: the
 * caller named an invoice, so its money may not end up beside it. It is for money received: a payment out has no proposal here.
 *
 * THE REST. When ONE invoice is paid short, `rest` says what the missing part is: `open` (the default: it stays open),
 * `skonto`, `bank_fee` (Bankspesen the payer's bank kept) or `write_off`. `restOptions` lists the ones the engine can
 * book for this invoice. The Skonto is asked for GROSS (what the customer deducted) and answered NET, because
 * `record_payment` takes the net and derives its VAT (MWSTG Art. 41): the net is the one whose own VAT adds up to the
 * deducted amount, and where no net does (a rounding gap), Skonto is not offered rather than being a Rappen out.
 */

import type { WorkspaceContext } from '../context.js';
import type { AllocationInput, DocRow } from './payment.js';
import { creditCoverMinor, salesSkonto } from './payment.js';

export const SETTLEMENT_RESTS = ['open', 'skonto', 'bank_fee', 'write_off'] as const;
export type SettlementRest = (typeof SETTLEMENT_RESTS)[number];

/** One open item of the proposal: an invoice, or a booked Mahngebühr. */
export interface ProposalItem {
  targetKind: 'document' | 'dunning_fee';
  targetId: string;
  openMinor: number;
  /** The document row, for an invoice. */
  doc: DocRow | null;
}

export interface SettlementProposal {
  /** What `preview_payment` and `record_payment` take as `allocations`. */
  allocations: AllocationInput[];
  /** What the named items still need, less their open credit notes. */
  dueMinor: number;
  /** Money beyond the named items: parked as a Guthaben. */
  onAccountMinor: number;
  /** What the payment leaves unpaid on the named items (0 when paid in full or more). */
  restMinor: number;
  rest: SettlementRest;
  /** What the missing part may be booked as; empty when nothing is missing. */
  restOptions: SettlementRest[];
}

/**
 * The NET Skonto whose own VAT makes it exactly `grossMinor`, or null when there is none. The VAT is the one the payment
 * of `date` would book (`salesSkonto`: split over the sale's accounts where the book attributes by account, US-A14.30).
 */
export function skontoNetForGross(ctx: WorkspaceContext, doc: DocRow, grossMinor: number, date: string): number | null {
  if (grossMinor <= 0) return null;
  // The first guess is the invoice's own share of net in its total; the VAT rounding moves it by a Rappen or a few.
  let guess = doc.total_minor > 0 ? Math.round((grossMinor * (doc.total_minor - doc.tax_minor)) / doc.total_minor) : grossMinor;
  // After a credit note the rest may stand at another rate than the invoice as a whole (US-A14.31): the VAT of the guess says so.
  const first = guess > 0 ? salesSkonto(ctx, doc, guess, date) : null;
  if (first !== null && !('ok' in first) && Math.abs(guess + first.taxMinor - grossMinor) > 3) guess = Math.round((grossMinor * guess) / (guess + first.taxMinor));
  for (const step of [0, -1, 1, -2, 2, -3, 3]) {
    const net = guess + step;
    if (net <= 0) continue;
    const vat = salesSkonto(ctx, doc, net, date);
    if ('ok' in vat) return null;
    // Only what the booking takes: a Skonto that would ask (its account, or the VAT of its sale) is not offered.
    if (vat.why.length > 0 || vat.regime.length > 0) return null;
    if (net + vat.taxMinor === grossMinor) return net;
  }
  return null;
}

export function proposeSettlement(
  ctx: WorkspaceContext,
  input: { items: readonly ProposalItem[]; amountMinor: number; rest: SettlementRest; date: string },
): SettlementProposal {
  const steps = input.items.map((item) => {
    const cover = item.doc !== null && item.doc.type === 'invoice' ? Math.min(item.openMinor, creditCoverMinor(ctx, item.targetId)) : 0;
    return { item, need: item.openMinor - cover, cover, take: 0 };
  });
  const dueMinor = steps.reduce((n, s) => n + s.need, 0);
  let left = Math.max(0, input.amountMinor);
  for (const s of steps) {
    s.take = Math.min(left, s.need);
    left -= s.take;
  }
  for (const s of steps) {
    const more = Math.min(left, s.cover);
    s.take += more;
    left -= more;
  }
  const restMinor = Math.max(0, dueMinor - input.amountMinor);

  // One invoice paid short, with nothing else short beside it: the only case where the missing part has one owner.
  const short = steps.filter((s) => s.take < s.need);
  const only = input.amountMinor > 0 && restMinor > 0 && short.length === 1 && steps.filter((s) => s.item.targetKind === 'document').length === 1 ? short[0]! : null;
  const doc = only !== null && only.take > 0 && only.item.doc !== null && only.item.doc.type === 'invoice' ? only.item.doc : null;
  const skontoNet = doc !== null ? skontoNetForGross(ctx, doc, restMinor, input.date) : null;
  const restOptions: SettlementRest[] = restMinor === 0 ? [] : ['open', ...(doc === null ? [] : [...(skontoNet === null ? [] : (['skonto'] as const)), 'bank_fee' as const, 'write_off' as const])];
  const rest = restOptions.includes(input.rest) ? input.rest : 'open';

  const allocations = steps
    .filter((s) => s.take > 0)
    .map((s): AllocationInput => ({
      targetKind: s.item.targetKind,
      targetId: s.item.targetId,
      amountMinor: s.take,
      ...(s !== only || rest === 'open' ? {} : rest === 'skonto' ? { skontoMinor: skontoNet as number } : rest === 'bank_fee' ? { feeMinor: restMinor } : { writeOffMinor: restMinor }),
    }));
  return { allocations, dueMinor, onAccountMinor: left, restMinor, rest, restOptions };
}
