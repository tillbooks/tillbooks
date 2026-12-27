/**
 * The P9 confirmation dialog: one deliberate look before money moves.
 *
 * This dialog is a PRESENTATION of an intent that already exists on the wire. It does not create the
 * intent, it does not carry it, and it cannot withhold it: `intent.ts` attaches the token with no
 * parameter for it, so a suppressed dialog and a shown one produce the identical request body. What
 * the checkbox changes is whether a person is asked, and nothing else.
 *
 * That separation is the whole point of D38's answer, and it is worth restating where somebody might
 * be tempted to "simplify" by passing `confirmed` down to the request builder: a server-side
 * preference was rejected precisely because it would imply the preference could change the contract.
 *
 * The checkbox is deliberately NOT pre-ticked. A person who wants to stop being asked says so; a
 * default that silently stops asking is the same failure as a destructive action with no confirm.
 */
import { useId, useRef, useState } from 'react';

import { useT } from '../../i18n';
import { ConsequenceLine } from '../../components/ConsequenceLine';
import { RefundOver, type RefundOverCredit } from '../../components/RefundOver';
import { useFocusTrap } from '../../components/useFocusTrap';

export interface PostConfirmDialogProps {
  /** The already-formatted amount, e.g. `CHF 1'081.00`. Formatting belongs to the caller. */
  amount: string;
  /**
   * C4: the payment verb this confirm precedes (`record_payment` or `allocate_payment`). It sources
   * the shared consequence sentence, the same one an approver reads when clearing an agent's drafted
   * payment. Optional so the dialog degrades to its own copy when a caller has no verb to name.
   */
  verb?: string;
  busy?: boolean;
  /**
   * US-A14.25: this pays a customer more than they have with you. The dialog then shows the box, offers no «Nicht mehr
   * anzeigen», and asks for a reason when the book wants one. `take` pays only what is there.
   */
  overs?: readonly RefundOverCredit[];
  reasonNeeded?: boolean;
  take?: { label: string; onTake: () => void };
  /** `suppress` is the checkbox: it governs the dialog and never the request. `reason` is what was typed, trimmed. */
  onConfirm: (suppress: boolean, reason?: string) => void;
  onCancel: () => void;
}

export function PostConfirmDialog({ amount, verb, busy = false, overs = [], reasonNeeded = false, take, onConfirm, onCancel }: PostConfirmDialogProps) {
  const t = useT();
  const titleId = useId();
  const checkboxId = useId();
  const [suppress, setSuppress] = useState(false);
  const [reason, setReason] = useState('');
  const warns = overs.length > 0;
  const panelRef = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  // Opens on the safe way out. The first control is the checkbox, and a stray Space there would switch
  // this question off for every later payment.
  useFocusTrap(panelRef, { onEscape: onCancel, initialFocus: cancelRef });

  return (
    <div className="pay-confirm-overlay" role="presentation" onClick={onCancel}>
      <div
        className={`pay-confirm panel motion-reveal--center${warns ? ' pay-confirm--over' : ''}`}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        ref={panelRef}
        onClick={(event) => event.stopPropagation()}
      >
        <p id={titleId} className="pay-confirm-message" data-motion-item="1">
          {t('payment.confirm.post', { amount })}
        </p>
        <p className="pay-confirm-detail" data-motion-item="2">{t('payment.confirm.postDetail')}</p>
        {/* C4: the same consequence sentence a human and the agent both read for this write. */}
        {verb !== undefined && <ConsequenceLine verb={verb} />}

        {overs.map((over) => (
          <RefundOver key={over.currency} over={over} />
        ))}
        {warns && reasonNeeded && (
          <label className="refund-over__reason">
            <span>{t('payment.refundOver.reason')}</span>
            <textarea className="field" rows={2} maxLength={500} value={reason} required onChange={(event) => setReason(event.target.value)} />
          </label>
        )}

        {!warns && <label className="pay-confirm-suppress" htmlFor={checkboxId}>
          <input
            id={checkboxId}
            type="checkbox"
            checked={suppress}
            onChange={(event) => setSuppress(event.target.checked)}
          />
          <span>{t('payment.confirm.postSuppress')}</span>
        </label>}

        <div className="pay-confirm-foot" data-motion-item="3">
          <button type="button" className="btn btn--secondary" ref={cancelRef} onClick={onCancel}>
            {t('payment.cancel')}
          </button>
          {warns && take !== undefined && (
            <button type="button" className="btn btn--secondary" disabled={busy} onClick={take.onTake}>
              {take.label}
            </button>
          )}
          <button
            type="button"
            className={warns ? 'btn btn--danger' : 'btn btn--primary'}
            disabled={busy || (warns && reasonNeeded && reason.trim() === '')}
            onClick={() => (warns ? onConfirm(false, reason.trim() === '' ? undefined : reason.trim()) : onConfirm(suppress))}
          >
            {t(warns ? 'payment.refundOver.anyway' : 'payment.post')}
          </button>
        </div>
      </div>
    </div>
  );
}
