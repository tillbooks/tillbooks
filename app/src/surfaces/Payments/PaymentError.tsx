/**
 * One rejection, rendered with ITS OWN copy, its own parameters, and its own way out.
 *
 * This exists because of a logged defect (A10-G13): `posting_delegate_unregistered` rendered as
 * "Der Beleg konnte nicht aktualisiert werden.", which collapsed several distinct causes into one
 * sentence that told the user nothing and offered nowhere to go. Design §7 gives every A14 code its
 * own de-CH and en copy plus a recovery link, and this component is the single place that mapping
 * is applied, so a new error state cannot quietly pick up the generic fallback.
 *
 * The recovery link is the part that stops a refusal being a dead end. `needs_fx_rate` in particular
 * is not a failure to apologise for: it is a rate the user has not recorded yet, and P10 is explicit
 * that a foreign payment with no admissible rate is refused rather than converted at a guess. So it
 * renders as a recoverable state with the pair, the date, and a link to record the rate.
 */
import { Link } from 'react-router-dom';

import type { Err } from '../../lib/client';
import { useT, formatMoney, formatDate, type TParams } from '../../i18n';
import { refusalSuffix, refusalText } from '../../components/states';
import { currencyPair } from './amount';

/** Where each recoverable code sends the user. A code absent here simply renders no link. */
const RECOVERY: Record<string, string> = {
  needs_bank_account: '/setup',
  needs_account: '/accounts',
  period_locked: '/abschluss',
  needs_fx_rate: '/setup',
  currency_mismatch: '/journal',
  in_payment_run: '/creditor-payments',
};

/** Where a bank line is shown: the decided lines of `/bank`, that line selected (A39). */
export function bankLineHref(bankTxnId: string): string {
  return `/bank?tab=booked&line=${encodeURIComponent(bankTxnId)}`;
}

/**
 * A39 L3 (critic M3 lean): a payment a bank line holds refuses `owned_by` naming `reopen_bank_line` and
 * the line. Its sentence names the line and where it is undone, never "could not be posted".
 */
function heldByBankLine(error: Err): string | null {
  return error.error === 'owned_by' && error.verb === 'reopen_bank_line' && typeof error.bankTxnId === 'string' ? error.bankTxnId : null;
}

/** The sentences for it, whole keys (one refusal path, critic R5-1). */
const VAT_BEFORE_TILL = {
  vatBeforeTill: 'payment.error.vatBeforeTill',
  vatBeforeTillDiffers: 'payment.error.vatBeforeTillDiffers',
  vatBeforeTillSkonto: 'payment.error.vatBeforeTillSkonto',
  vatBeforeTillSkontoDiffers: 'payment.error.vatBeforeTillSkontoDiffers',
} as const;
type VatBeforeTill = keyof typeof VAT_BEFORE_TILL;

/** W23, W25: why the write-off or the Skonto of an invoice taken over does not book: its VAT was never said, or what was said does not hold. */
function vatBeforeTill(error: Err): VatBeforeTill | null {
  if (error.error !== 'write_off_vat_needs_decision' || !Array.isArray(error.why)) return null;
  const of = error.correction === 'skonto' ? 'Skonto' : '';
  if (error.why.includes('vat_reported_needed')) return `vatBeforeTill${of}`;
  return error.why.some((w) => typeof w === 'string' && w.startsWith('vat_')) ? `vatBeforeTill${of}Differs` : null;
}

/** The codes whose copy this surface owns. Anything else falls to the honest generic line. */
const KNOWN = new Set([
  'allocation_mismatch',
  'allocation_target_side_mismatch',
  'allocation_counterparty_mismatch',
  'allocation_direction_mismatch',
  'allocation_exceeds_open',
  'skonto_exceeds_open',
  // Somebody booked on it since it was read: with `documents` against what the caller saw, without against its plan.
  'open_amount_changed',
  // D249: the write-off's VAT correction and its recovery.
  'write_off_vat_needs_decision',
  'write_off_exceeds_principal',
  'recovery_exceeds_write_off',
  'write_off_has_recovery',
  'recovery_under_credit_note',
  'needs_counterparty',
  'needs_bank_account',
  'needs_account',
  'period_locked',
  'document_already_settled',
  'document_cancelled',
  'already_reversed',
  'payment_refunded',
  'duplicate_reason_required',
  'duplicate_payments_changed',
  // A49 US-A49.6: a bill of this payment is in a live payment run.
  'in_payment_run',
  // D172 (26.12.2026): a held bill or a held supplier takes no payment by hand.
  'bill_on_hold',
  'vendor_on_hold',
  'advance_offset_in_claim',
  // `allocate_payment`'s own refusal, which the allocation-mode Werkbank also says up front.
  'nothing_to_allocate',
  'needs_fx_rate',
  'permission_denied',
  'reference_check_digit',
  'reference_unknown',
  'currency_mismatch',
  'intent_required',
  // US-A14.25: the refund warning's two refusals.
  'refund_credit_moved',
  'needs_reason',
]);

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function money(value: unknown, currency: unknown): string {
  return typeof value === 'number' ? formatMoney(Math.abs(value), str(currency) || 'CHF') : '';
}

/**
 * Build the interpolation parameters for one code, out of the fields the ENGINE actually sends.
 *
 * Every name read here is a field on a real rejection, checked against the engine's own `err(...)`
 * calls. A parameter the engine does not send renders as its literal `{token}`, which the i18n layer
 * leaves visible on purpose: a visibly missing value is a bug report, a silently blank one is not.
 */
function paramsFor(error: Err, currency: string): TParams {
  const code = error.error;
  if (code === 'needs_fx_rate') {
    return {
      pair: currencyPair(error.currency, error.baseCurrency),
      date: formatDate(str(error.date)),
    };
  }
  if (code === 'period_locked') {
    return { period: str(error.period) || str(error.periodLabel) || str(error.date) };
  }
  if (code === 'bill_on_hold' || code === 'vendor_on_hold') {
    return { reason: str(error.holdReason) };
  }
  if (code === 'document_already_settled' || code === 'document_cancelled') {
    return { number: str(error.number) };
  }
  if (code === 'allocation_mismatch') {
    return { amount: money(error.differenceMinor, currency) };
  }
  if (code === 'allocation_exceeds_open') {
    return {
      number: str(error.number),
      open: money(error.openMinor, currency),
      amount: money(error.amountMinor ?? error.settlementMinor, currency),
    };
  }
  if (code === 'skonto_exceeds_open') {
    return {
      number: str(error.number),
      open: money(error.openMinor, currency),
      skonto: money(error.skontoMinor, currency),
    };
  }
  if (code === 'open_amount_changed') {
    const now = Array.isArray(error.documents) ? (error.documents as { number?: unknown; openMinor?: unknown }[]).map((d) => `${str(d.number)} ${money(d.openMinor, currency)}`.trim()) : [];
    return { which: now.length === 0 ? '' : ` (${now.join(', ')})` };
  }
  if (code === 'write_off_vat_needs_decision' || code === 'recovery_exceeds_write_off') {
    return { number: str(error.number) };
  }
  if (code === 'write_off_exceeds_principal') {
    return { number: str(error.number), principal: money(error.principalMinor, currency) };
  }
  if (code === 'currency_mismatch') {
    return { payCur: str(error.paymentCurrency), docCur: str(error.documentCurrency) };
  }
  return {};
}

/**
 * The ONE sentence a code renders as, parameters and all.
 *
 * There used to be two paths. The panel called `t(key, paramsFor(...))`; the reason beside the
 * disabled confirm assembled the same key and passed NO parameters at all, so it printed
 * "Periode {period} ist gesperrt." verbatim while the panel two elements above said "Periode 2026-07
 * ist gesperrt." for the same rejection. Every parameterised code was affected, and the i18n layer
 * leaves an unfilled `{token}` visible on purpose, which is what made it a visible defect rather
 * than a silent blank.
 *
 * A second interpolation path is the bug. This is the only one, and both callers use it.
 */
export function paymentErrorMessage(
  t: (key: string, params?: TParams) => string,
  error: Err,
  currency: string,
): string {
  const before = vatBeforeTill(error);
  // Through the one refusal path (critic R5-1): a payment saved whole or in part before a newer TILL
  // moved the book on reads the shared sentence, never "Die Zahlung konnte nicht gebucht werden."
  return refusalText(t, error, {
    own: 'payment.error',
    known: KNOWN,
    ...(heldByBankLine(error) !== null ? { keys: { owned_by: 'payment.error.ownedByBankLine' } } : {}),
    ...(before !== null ? { keys: { write_off_vat_needs_decision: VAT_BEFORE_TILL[before] } } : {}),
    params: paramsFor(error, currency),
    fallback: 'payment.error.unexpected',
  });
}

/**
 * A preview BLOCKER, shaped as the `Err` the message path takes.
 *
 * The blocker arrives under `error` on a successful preview and spells its code `code`, while a
 * rejection spells it `error`. One conversion, in one place, so the blocker's own fields (`period`,
 * `number`, `differenceMinor`, ...) reach `paramsFor` instead of being dropped on the floor.
 */
export function blockerAsErr(blocker: { code: string; [key: string]: unknown }): Err {
  return { ok: false, ...blocker, error: String(blocker.code) } as Err;
}

export interface PaymentErrorProps {
  error: Err;
  /** The currency the figures in this rejection are denominated in. Never assumed to be CHF. */
  currency?: string;
  /** An in-place recovery the caller owns, e.g. reloading the candidate list after a stale row. */
  onRetry?: () => void;
  retryLabel?: string;
}

export function PaymentError({ error, currency = 'CHF', onRetry, retryLabel }: PaymentErrorProps) {
  const t = useT();
  const code = error.error;
  const message = paymentErrorMessage(t, error, currency);
  const line = heldByBankLine(error);
  const to = line !== null ? bankLineHref(line) : RECOVERY[code];
  const ctaKey = line !== null ? 'payment.errorCta.ownedByBankLine' : `payment.errorCta.${code}`;
  const cta = to === undefined ? null : t(ctaKey);
  const explain = code === 'needs_fx_rate' ? t('payment.errorExplain.needs_fx_rate') : null;
  // A payment saved WHOLE before the book moved on says not to repeat it, so no retry sits beside it
  // (the drawer's retry posts again). Every other refusal keeps the offer, as in `ErrorBanner`.
  const retry = refusalSuffix(error) === '_saved' ? undefined : onRetry;

  return (
    <div className="pay-error" role="alert" data-code={code}>
      <p className="pay-error-message">{message}</p>
      {explain !== null && <p className="pay-error-explain">{explain}</p>}
      <div className="pay-error-actions">
        {to !== undefined && cta !== null && (
          <Link className="btn btn--secondary" to={to}>
            {cta}
          </Link>
        )}
        {retry !== undefined && (
          <button type="button" className="btn btn--ghost" onClick={retry}>
            {retryLabel ?? t('payment.retry')}
          </button>
        )}
      </div>
    </div>
  );
}
