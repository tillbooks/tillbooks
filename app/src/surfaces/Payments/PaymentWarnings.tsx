/**
 * D344: what the engine finds worth a second look about a payment that could book. A warning never holds the confirm; the
 * one thing that does is the reason a company asks for when a payment looks typed twice (US-A14.29), so its field stands here,
 * beside the sentence that explains it.
 */
import { useT, formatMoney } from '../../i18n';
import { Field } from '../../components/Field';
import { earlierPaymentsText } from '../../lib/duplicatePayments';
import type { PaymentWarning } from './model';

export function PaymentWarnings({
  warnings,
  duplicateReason,
  onDuplicateReason,
}: {
  warnings: readonly PaymentWarning[];
  duplicateReason: string;
  onDuplicateReason: (value: string) => void;
}) {
  const t = useT();
  const twice = warnings.find((w) => w.code === 'payment_maybe_duplicate');
  const earlier = earlierPaymentsText(t, twice);
  return (
    <>
      {/* US-A14.27: a Skonto above the share the company finds normal. */}
      {warnings
        .filter((w) => w.code === 'skonto_above_check')
        .map((w) => (
          <p className="pay-warning" role="status" key={w.targetId}>
            {t('payment.skontoCheck', {
              skonto: formatMoney(w.skontoMinor ?? 0, w.currency ?? 'CHF'),
              total: formatMoney(w.totalMinor ?? 0, w.currency ?? 'CHF'),
              number: w.number ?? '',
              share: ((w.shareBasisPoints ?? 0) / 100).toFixed(2),
            })}
          </p>
        ))}
      {earlier !== null && (
        <p className="pay-warning" role="status">
          {earlier}
        </p>
      )}
      {twice?.reasonRequired === true && (
        <Field label={t('payment.duplicate.reason')} className="pay-field">
          <input className="field" value={duplicateReason} maxLength={500} onChange={(event) => onDuplicateReason(event.target.value)} />
        </Field>
      )}
    </>
  );
}
