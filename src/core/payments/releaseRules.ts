/**
 * US-A14.28 (D344): may THIS assignment be taken off its invoice? The rules, read by the verb (`release.ts`) and by
 * `get_payment`, so the Studio can say why an act is not offered with the sentence the engine would refuse with.
 *
 * The one idea behind every rule: a release posts nothing, so it is allowed only where the assignment itself booked nothing.
 * Then the money stood on 1100 before and stands there after, to the Rappen, and only what it settles has changed. Where the
 * assignment booked something (a discount, a loss, a fee, a currency difference, a VAT clearing), the booking would stay
 * behind, and the way out is to reverse the whole payment.
 *
 * A leaf beside `payment.ts`: it imports nothing of this module except the two row conditions. §H-TENANT on every query.
 */
import type { WorkspaceContext } from '../context.js';
import { ANZAHLUNG_VAT_ACCOUNT } from '../banking/anzahlungVat.js';
import { convertMinor, parseRate, RATE_ONE } from '../fx/rateMath.js';
import { claimHolderOf } from '../ledger/reverseEntry.js';
import { liveAllocation } from './allocationLive.js';
import { releasedDaySql } from './releasedAllocation.js';

export const RELEASE_REFUSALS = [
  'supplier',
  'refund',
  'dunning_fee',
  'not_an_invoice',
  'cancelled',
  'no_counterparty',
  'skonto',
  'write_off',
  'recovery',
  'bank_fee',
  'currency_difference',
  'anzahlung_vat',
  'refunded',
] as const;
export type ReleaseRefusal = (typeof RELEASE_REFUSALS)[number];

export interface ReleasablePayment {
  id: string;
  direction: string;
  amount_minor: number;
  fx_rate: string | null;
  counterparty_id: string | null;
  journal_entry_id: string | null;
}

export interface ReleasableAllocation {
  id: string;
  target_kind: string;
  target_id: string;
  payment_amount_minor: number;
  base_amount_minor: number;
  skonto_minor: number;
  skonto_vat_minor: number;
  writeoff_minor: number;
  fee_minor: number;
  recovery_minor?: number;
}

const WHY: Record<ReleaseRefusal, { en: string; 'de-CH': string }> = {
  supplier: { en: 'This payment settles a supplier bill.', 'de-CH': 'Diese Zahlung begleicht eine Lieferantenrechnung.' },
  refund: { en: 'This is money you paid out, not money received for an invoice.', 'de-CH': 'Das ist Geld, das du ausbezahlt hast, kein Eingang für eine Rechnung.' },
  dunning_fee: { en: 'This part settles a reminder fee.', 'de-CH': 'Dieser Teil begleicht eine Mahngebühr.' },
  not_an_invoice: { en: 'This part does not settle an invoice.', 'de-CH': 'Dieser Teil begleicht keine Rechnung.' },
  cancelled: { en: 'This invoice is cancelled. The money on it is already free again.', 'de-CH': 'Diese Rechnung ist storniert. Das Geld darauf ist bereits wieder frei.' },
  no_counterparty: { en: 'The payment names no customer, so nobody would own the freed money.', 'de-CH': 'Die Zahlung nennt keinen Kunden. Das frei gewordene Geld würde niemandem gehören.' },
  skonto: { en: 'A Skonto was booked with this assignment.', 'de-CH': 'Mit dieser Zuordnung wurde ein Skonto gebucht.' },
  write_off: { en: 'An amount was written off with this assignment.', 'de-CH': 'Mit dieser Zuordnung wurde ein Betrag ausgebucht.' },
  recovery: { en: 'With this assignment an amount that had been written off was booked as received after all.', 'de-CH': 'Mit dieser Zuordnung wurde ein ausgebuchter Betrag doch noch als Eingang gebucht.' },
  bank_fee: { en: 'Bank charges were booked with this assignment.', 'de-CH': 'Mit dieser Zuordnung wurden Bankspesen gebucht.' },
  currency_difference: { en: 'The money arrived at another exchange rate than the invoice was booked at.', 'de-CH': 'Das Geld kam zu einem anderen Kurs an, als die Rechnung gebucht wurde.' },
  anzahlung_vat: { en: 'VAT on a prepayment was booked for this payment.', 'de-CH': 'Für diese Zahlung wurde MWST auf einer Anzahlung gebucht.' },
  refunded: { en: 'This invoice was credited and money was paid back on the credit note.', 'de-CH': 'Für diese Rechnung gibt es eine Gutschrift, und davon wurde Geld zurückbezahlt.' },
};

/** The refusal's words: what stands in the way, and the way out. A bank line's payment is undone on that line. */
export function releaseRefusalSentence(why: ReleaseRefusal, onBankLine: boolean): { en: string; 'de-CH': string } {
  const s = WHY[why];
  // US-A14.26: nothing is left to undo, so no way out is named.
  if (why === 'cancelled') return s;
  return onBankLine
    ? { en: `${s.en} Reopen the bank line to undo the whole payment.`, 'de-CH': `${s['de-CH']} Öffne die Bankzeile wieder, um die ganze Zahlung rückgängig zu machen.` }
    : { en: `${s.en} Reverse the whole payment instead.`, 'de-CH': `${s['de-CH']} Storniere stattdessen die ganze Zahlung.` };
}

/** The bank line that holds the payment's entry, or null: such a payment is undone on that line. */
export function bankLineOfPayment(ctx: WorkspaceContext, payment: ReleasablePayment): string | null {
  return payment.journal_entry_id === null ? null : claimHolderOf(ctx, payment.journal_entry_id);
}

/** Does this payment carry receipt VAT on a prepayment (in its own entry or in its bank line's), or a clearing of it? */
function carriesAnzahlungVat(ctx: WorkspaceContext, payment: ReleasablePayment): boolean {
  const receipt = ctx.store.db
    .prepare(
      `SELECT 1 AS hit FROM journal_line l
         JOIN journal_entry e ON e.id = l.entry_id AND e.workspace_id = ?
         JOIN account a ON a.id = l.account_id AND a.workspace_id = ?
        WHERE a.number = ? AND l.tax_code IS NOT NULL
          AND (e.id = ? OR e.id IN (SELECT d.entry_id FROM bank_line_decision d WHERE d.workspace_id = ? AND d.payment_id = ? AND d.superseded_at IS NULL))
        LIMIT 1`,
    )
    .get(ctx.workspaceId, ctx.workspaceId, ANZAHLUNG_VAT_ACCOUNT, payment.journal_entry_id, ctx.workspaceId, payment.id);
  if (receipt !== undefined) return true;
  return (
    ctx.store.db
      .prepare('SELECT 1 AS hit FROM bank_anzahlung_vat_clearing WHERE workspace_id = ? AND payment_id = ? LIMIT 1')
      .get(ctx.workspaceId, payment.id) !== undefined
  );
}

/** US-A14.26: was the invoice cancelled after the money came? Then the assignment settles nothing and the money is free without a release. */
function cancelledSince(ctx: WorkspaceContext, allocationId: string): boolean {
  const row = ctx.store.db
    .prepare(`SELECT ${releasedDaySql('a')} AS day FROM payment_allocation a WHERE a.workspace_id = ? AND a.id = ?`)
    .get(ctx.workspaceId, allocationId) as { day: string | null } | undefined;
  return row !== undefined && row.day !== null;
}

/** Was the invoice credited and money already paid out on that credit note? */
function creditPaidOut(ctx: WorkspaceContext, invoiceId: string): boolean {
  return (
    ctx.store.db
      .prepare(
        `SELECT 1 AS hit FROM document c
           JOIN payment_allocation a ON a.workspace_id = c.workspace_id AND a.target_kind = 'document' AND a.target_id = c.id
           JOIN payment p ON p.workspace_id = a.workspace_id AND p.id = a.payment_id AND p.status = 'posted'
          WHERE c.workspace_id = ? AND c.type = 'credit_note' AND c.credited_document_id = ? AND c.status NOT IN ('draft', 'cancelled')
            AND ${liveAllocation('a')}
          LIMIT 1`,
      )
      .get(ctx.workspaceId, invoiceId) !== undefined
  );
}

/**
 * Did the assignment book a currency difference, or would the freed money be worth another amount than it released? The
 * Guthaben's base value is derived from the payment's own rate wherever it is read, so the release is exact only when what it gives
 * back to 1100 (`base_amount_minor`) is what the Guthaben grows by at that rate.
 */
function movesBase(payment: ReleasablePayment, allocation: ReleasableAllocation, onAccountMinor: number): boolean {
  const rate = payment.fx_rate === null ? RATE_ONE : parseRate(payment.fx_rate);
  if (rate === null) return true;
  const freed = allocation.payment_amount_minor;
  if (convertMinor(freed, rate) !== allocation.base_amount_minor) return true;
  return convertMinor(onAccountMinor + freed, rate) - convertMinor(onAccountMinor, rate) !== allocation.base_amount_minor;
}

/**
 * The reason this standing assignment of a posted payment cannot be taken off, or null when it can. `onAccountMinor` is the
 * payment's Guthaben before the release (`onAccountMinorOf`).
 */
export function releaseRefusal(ctx: WorkspaceContext, payment: ReleasablePayment, allocation: ReleasableAllocation, onAccountMinor: number): ReleaseRefusal | null {
  if (allocation.target_kind === 'vendor_bill') return 'supplier';
  if (payment.direction !== 'incoming') return 'refund';
  if (allocation.target_kind === 'dunning_fee') return 'dunning_fee';
  const doc = ctx.store.db
    .prepare('SELECT type FROM document WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, allocation.target_id) as { type: string } | undefined;
  if (allocation.target_kind !== 'document' || doc?.type !== 'invoice') return 'not_an_invoice';
  if (cancelledSince(ctx, allocation.id)) return 'cancelled';
  if (payment.counterparty_id === null) return 'no_counterparty';
  if (allocation.skonto_minor !== 0 || allocation.skonto_vat_minor !== 0) return 'skonto';
  if (allocation.writeoff_minor !== 0) return 'write_off';
  if ((allocation.recovery_minor ?? 0) !== 0) return 'recovery';
  if (allocation.fee_minor !== 0) return 'bank_fee';
  if (movesBase(payment, allocation, onAccountMinor)) return 'currency_difference';
  if (carriesAnzahlungVat(ctx, payment)) return 'anzahlung_vat';
  if (creditPaidOut(ctx, allocation.target_id)) return 'refunded';
  return null;
}
