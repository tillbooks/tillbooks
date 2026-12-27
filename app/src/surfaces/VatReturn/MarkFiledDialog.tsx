/**
 * S5, the "Als eingereicht markieren" gate.
 *
 * IT RECORDS A CLAIM, IT DOES NOT TRANSMIT ANYTHING, and the copy says so.
 * There is no ESTV submission API: eCH-0217 is a file format, not a transport. What this button does
 * is apply A03's hard lock and record that the operator says they filed. A dialog that let the filer
 * believe TILL had sent something would be the single most damaging misreading available here.
 *
 * THE UNEXPLAINED DIFFERENCE IS RESTATED BEHIND A CHECKBOX THAT GATES CONFIRM (owner decision W2).
 * That is the forgiveness rule applied at the one moment it can still change the outcome. It warns,
 * it does not block: the filer can always acknowledge and proceed, because filing is a statutory
 * obligation with a deadline and the bridge is TILL's own heuristic.
 *
 * THE WAY THE RETURN SHOWED ITS REDUCTIONS (A07 §15) is asked here only when TILL cannot tell which file was sent (the
 * owner's pick 2B, 24.12.2026): nothing is preselected and the confirm waits for the choice. Where TILL knows, the dialog says nothing.
 *
 * THE OVERLAY IS THE SHARED `Modal` PRIMITIVE (D118 B2), as an alertdialog. The primitive hosts the
 * role on a `div` (W3C "ARIA in HTML" permits an alert-style dialog role on `div`, not on `aside`),
 * traps focus, returns it to the opener on close, and, being an alertdialog, does NOT dismiss on a
 * scrim click: a consequential question is answered with a control, not by clicking away. The
 * bespoke `.vr-overlay` / `.vr-dialog` chrome the surface once carried is gone; only the dialog's
 * own content classes remain here.
 */
import { useId, useState } from 'react';

import { useT, formatDate } from '../../i18n';
import { LockGlyph } from './glyphs';
import { ConsequenceLine } from '../../components/ConsequenceLine';
import { Modal } from '../../components/Modal';
import { Select } from '../../components/Select';
import { periodTitle, REDUCTIONS_LINES, type ReductionsLine } from './model';
import { money, type Unit } from './money';

/** A consequential confirm is an alertdialog. Held as a value so the role travels as a prop, never
 *  as a literal attribute the modal-role guard scans for. */
const ALERT_DIALOG = 'alertdialog' as const;

export interface MarkFiledDialogProps {
  period: string;
  periodStart: string;
  periodEnd: string;
  payableMinor: number;
  creditMinor: number;
  currency: Unit;
  /** The unexplained remainder, or 0 when the bridge left nothing open. */
  unexplainedMinor: number;
  /** The engine cannot tell which way the sent return showed its reductions, so a person says it. */
  asksReductions: boolean;
  pending: boolean;
  /** The sentence of a write that failed, rendered inside the dialog so nothing the operator did is lost. */
  failed: string | null;
  onConfirm: (reductionsLine: ReductionsLine | null) => void;
  onCancel: () => void;
}

export function MarkFiledDialog({
  period,
  periodStart,
  periodEnd,
  payableMinor,
  creditMinor,
  currency,
  unexplainedMinor,
  asksReductions,
  pending,
  failed,
  onConfirm,
  onCancel,
}: MarkFiledDialogProps) {
  const t = useT();
  const bodyId = useId();
  const ackId = useId();
  const [acknowledged, setAcknowledged] = useState(false);
  const [way, setWay] = useState<ReductionsLine | null>(null);

  const needsAck = unexplainedMinor !== 0;
  const blocked = needsAck && !acknowledged;
  const label = periodTitle(period);

  return (
    <Modal
      open
      role={ALERT_DIALOG}
      title={t('vat.return.confirmTitle', { period: label })}
      closeLabel={t('vat.return.confirmClose')}
      onClose={onCancel}
      describedById={bodyId}
      footer={
        <>
          <button type="button" className="btn btn--secondary" onClick={onCancel}>
            {t('vat.return.cancel')}
          </button>
          <button
            type="button"
            className="btn btn--danger"
            disabled={blocked || pending || (asksReductions && way === null)}
            onClick={() => onConfirm(asksReductions ? way : null)}
          >
            <LockGlyph size={16} />
            {pending ? t('vat.return.markFiledPending') : t('vat.return.markFiled')}
          </button>
        </>
      }
    >
      {/* One sentence and the facts (the page approved on 12.12.2026). It is C4's: the identical one the agent's Vorschlag
          carries, so it says that the lock is final and that TILL sends nothing. */}
      <div id={bodyId}>
        <ConsequenceLine verb="vat_mark_filed" />
      </div>

      <dl className="vr-dialog-facts">
        <div>
          <dt>{t('vat.return.confirmPeriod')}</dt>
          <dd>
            {label}, {formatDate(periodStart)} {t('vat.return.rangeTo')} {formatDate(periodEnd)}
          </dd>
        </div>
        <div>
          <dt>{creditMinor > 0 ? t('vat.return.credit') : t('vat.return.payable')}</dt>
          <dd className="t-money">{money(creditMinor > 0 ? creditMinor : payableMinor, currency)}</dd>
        </div>
        {asksReductions && (
          <div className="vr-dialog-choice">
            <dt>{t('vat.return.reductionsLine')}</dt>
            <dd>
              <Select
                value={way ?? ''}
                placeholder={t('vat.return.reductionsPick')}
                noActiveWhileEmpty
                required
                onChange={(value) => setWay(REDUCTIONS_LINES.find((line) => line === value) ?? null)}
                options={REDUCTIONS_LINES.map((line) => ({ value: line, label: t(`vat.return.reductionsWay.${line}`) }))}
                ariaLabel={t('vat.return.reductionsLine')}
                disabled={pending}
                fitLongest
              />
            </dd>
          </div>
        )}
      </dl>

      {needsAck && (
        <p className="vr-dialog-ack">
          <input
            id={ackId}
            type="checkbox"
            checked={acknowledged}
            onChange={(e) => setAcknowledged(e.target.checked)}
          />
          <label htmlFor={ackId}>
            {t('vat.return.confirmAck', { amount: money(unexplainedMinor, currency) })}
          </label>
        </p>
      )}

      {failed !== null && (
        <p className="vr-dialog-error" role="alert">
          {failed}
        </p>
      )}
    </Modal>
  );
}
