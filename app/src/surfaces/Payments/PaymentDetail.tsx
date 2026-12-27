/**
 * S3, the payment detail, opened below its S1 row (what it settled, the account it moved on, its journal
 * entry) and deep-linkable at `/payments?payment=<id>`.
 *
 * A read surface: its only actions are links and the row's own overflow. The design cut a dedicated
 * detail ROUTE rather than lose the addressability, which is why the expansion is driven by a URL
 * parameter and not by component state.
 *
 * Every terminal thing here links, because a terminal state that cannot be opened is a dead end and
 * this product has shipped that defect (A10-G6, a converted document whose chip was a bare span).
 * The allocation links to its document by NUMBER, and the payment links to its journal entry by id,
 * which also closes A10-G17's generic `/journal` link.
 *
 * The empty state is the load-bearing one: an unallocated payment reads as its Guthaben WITH its
 * owner, never as a blank panel and never as a credit belonging to nobody (P12b).
 */
import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { bookDayOf } from '../../lib/bookDay';
import { billHref, documentHref, entryHref } from '../../lib/addresses';
import { useWorkspaceId } from '../../app/workspace';
import { useT, formatMoney, formatDate } from '../../i18n';
import { Skeleton } from '../../components/states';
import { Provenance, type ProvenanceOrigin } from '../../components/Provenance';
import { Tooltip } from '../../components/Tooltip';
import { VOCABULARY } from '../../components/icons/vocabulary';
import { PaymentError } from './PaymentError';
import { asArray, type Payment, type PaymentAllocation, type ReleasedAllocation } from './model';

/**
 * C3: a payment's origin from its `source`. The A18 sources are `manual`, `camt` (a bank-statement
 * import) and `qr`; none is an agent seat, so an agent-authored payment is named by its `createdBy`
 * actor, not by colour. A `camt` row reads as an import; the rest read as a human hand.
 */
function paymentOrigin(source: string): ProvenanceOrigin {
  return source === 'camt' ? 'import' : 'human';
}

/** «Öffnen», the glyph of the vocabulary: here it leads to the journal entry. */
const OpenGlyph = VOCABULARY.open.glyph;

export function PaymentDetail({
  paymentId,
  reversal = null,
}: {
  paymentId: string;
  /** The Storno of a cancelled payment, from the list row: its entry and its date. */
  reversal?: { entryId: string | null; at: string | null } | null;
}) {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();

  const [payment, setPayment] = useState<Payment | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<Err | null>(null);

  const load = useCallback(async () => {
    if (workspaceId === null) return;
    setLoading(true);
    setError(null);
    const response = await client.call('get_payment', { workspaceId, paymentId });
    if (isErr(response.body)) {
      setError(response.body);
      setLoading(false);
      return;
    }
    setPayment((response.body.payment ?? null) as Payment | null);
    setLoading(false);
  }, [client, workspaceId, paymentId]);

  useEffect(() => {
    void load();
  }, [load]);

  if (loading) return <Skeleton rows={2} />;
  if (error !== null) return <PaymentError error={error} onRetry={() => void load()} />;
  if (payment === null) return null;

  const allocations = asArray<PaymentAllocation>(payment.allocations);
  const released = asArray<ReleasedAllocation>(payment.releasedAllocations);
  // `manual` is a human word and gets humanised; `camt` and `qr` are IT terms and stay as they are
  // (D56), so the raw enum never reaches the screen for the one value that reads as jargon.
  const sourceLabel = payment.source === 'manual' ? t('payment.detail.sourceValue.manual') : payment.source;

  return (
    <div className="pay-detail">
      <div className="pay-detail-part">
        <h4 className="pay-detail-title">{t('payment.detail.allocations')}</h4>

        {allocations.length === 0 ? (
          <p className="pay-detail-empty">
            {t('payment.empty.allocations')}{' '}
            {payment.onAccountMinor > 0 &&
              t('payment.onAccount.for', {
                amount: formatMoney(payment.onAccountMinor, payment.currency),
                name: payment.counterparty?.name ?? '',
              })}
          </p>
        ) : (
          <ul className="pay-detail-list">
            {allocations.map((allocation) => (
              <li key={allocation.id}>
                {/* The link honours the allocation's targetKind, mirroring PaymentAllocator: a vendor
                    bill is not a document and routes to /bills, a booked Mahngebühr is not routable at
                    all (its target is a dunning_item row) so it stands as plain text, and everything
                    else is a customer document. A blind /documents/:id 404s a supplier-bill payment. */}
                {allocation.targetKind === 'vendor_bill' ? (
                  // A bill entered without the supplier's number says what it is, never an empty link.
                  <Link to={billHref(allocation.targetId)} className="pay-link">
                    {allocation.targetNumber ?? t('payment.candidate.vendorBill')}
                  </Link>
                ) : allocation.targetKind === 'dunning_fee' ? (
                  <span className="pay-cand-fee">{allocation.targetNumber}</span>
                ) : (
                  <Link to={documentHref(allocation.targetId)} className="pay-link">
                    {allocation.targetNumber}
                  </Link>
                )}
                <span className="pay-num t-money">{formatMoney(allocation.amountMinor, payment.currency)}</span>
                {allocation.released === true && <span className="pay-dim">{t('payment.detail.released')}</span>}
                {allocation.skontoMinor > 0 && (
                  <span className="pay-dim">
                    {t('payment.skonto')}{' '}
                    <span className="t-money">{formatMoney(allocation.skontoMinor, payment.currency)}</span>
                  </span>
                )}
                {allocation.writeoffMinor > 0 && (
                  <span className="pay-dim">
                    {t('payment.writeOff.noun')}{' '}
                    <span className="t-money">{formatMoney(allocation.writeoffMinor, payment.currency)}</span>
                  </span>
                )}
                {(allocation.bankChargeMinor ?? 0) > 0 && (
                  <span className="pay-dim">
                    {t('payment.fee.field')} <span className="t-money">{formatMoney(allocation.bankChargeMinor ?? 0, payment.currency)}</span>
                  </span>
                )}
                {/* The Ist line: the only place a human sees US-A14.5's automatic stamp outside A07. */}
                {allocation.released !== true && allocation.recognizedAt !== null && allocation.taxAmountMinor !== null && (
                  <span className="pay-dim">
                    {t('payment.preview.istVat', {
                      date: formatDate(allocation.recognizedAt),
                      amount: formatMoney(allocation.taxAmountMinor, payment.currency),
                    })}
                  </span>
                )}
              </li>
            ))}
          </ul>
        )}
        {released.length > 0 && (
          <ul className="pay-detail-list">
            {released.map((allocation) => (
              <li key={allocation.id} className="pay-dim">
                <Link to={documentHref(allocation.targetId)} className="pay-link">
                  {allocation.targetNumber}
                </Link>
                <span className="pay-num t-money">{formatMoney(allocation.paymentAmountMinor, payment.currency)}</span>
                <span className="pay-dim">
                  {[t('payment.release.off', { date: formatDate(bookDayOf(allocation.releasedAt)) }), allocation.releaseReason].filter(Boolean).join(', ')}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="pay-detail-part">
        <h4 className="pay-detail-title">{t('payment.bankAccount')}</h4>
        <p className="pay-detail-account">
          <span>{[payment.bankAccount.number, payment.bankAccount.label].filter(Boolean).join(' ')}</span>
          {payment.journalEntryId !== null && (
            <Tooltip content={t('payment.detail.journalEntry')}>
              <Link
                to={entryHref(payment.journalEntryId)}
                className="btn btn--ghost btn--icon btn--sm"
                aria-label={t('payment.detail.journalEntry')}
              >
                <OpenGlyph size={16} />
              </Link>
            </Tooltip>
          )}
        </p>
        {reversal !== null && reversal.at !== null && (
          <p className="pay-detail-meta">
            <Link to={entryHref(reversal.entryId ?? '')} className="pay-link link-inline">
              {t('payment.reversedLink', { date: formatDate(reversal.at) })}
            </Link>
          </p>
        )}
        <p className="pay-detail-meta">
          <span className="pay-dim">{`${t('payment.detail.source')}: ${sourceLabel}`}</span>
          {/* Most payments carry no reference at all: the engine then answers `reference: null`, not an empty object. */}
          {payment.reference !== null && payment.reference.display !== null && (
            <span className="pay-dim">{payment.reference.display}</span>
          )}
          {payment.duplicateReason != null && (
            <span className="pay-dim">{`${t('payment.duplicate.reason')}: ${payment.duplicateReason}`}</span>
          )}
          {typeof payment.refundReason === 'string' && (
            <span className="pay-dim">{`${t('payment.refundOver.reason')}: ${payment.refundReason}`}</span>
          )}
        </p>

        {/* C3: who recorded this payment and when, from the read model's own header (`created_by`/
            `created_at`). The timestamp is always present; a legacy row with no actor shows the neutral
            "unbekannt" form, never a fabricated name. */}
        {payment.createdAt != null && (
          <Provenance
            origin={paymentOrigin(payment.source)}
            actor={payment.createdBy}
            timestamp={payment.createdAt}
          />
        )}
      </div>
    </div>
  );
}
