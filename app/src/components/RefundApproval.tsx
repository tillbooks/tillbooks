/**
 * US-A14.25: approving an agent's refund that pays a customer more than they have with you.
 *
 * THE ENGINE ASKS, not the button: approving such a proposal without saying what one saw answers `refund_credit_moved`
 * with the figures of that moment. This dialog shows them, and its yes sends exactly the figures shown: when more is too
 * much by then, the engine asks again and the dialog comes back with the new ones. (Whoever sends high figures without
 * having been asked passes: the figures are an upper limit, not a proof that somebody looked.)
 */
import { useCallback, useEffect, useId, useState, type ReactNode } from 'react';

import { useT } from '../i18n';
import type { Err } from '../lib/client';
import { useOptionalWorkspaceId } from '../app/workspace';
import { Modal } from './Modal';
import { RefundOver, refundOversOf, type RefundOverCredit } from './RefundOver';

/** The consequential-confirm role travels as a prop value (the modal-role guard reads a bare `<Modal>`). */
const ALERT_DIALOG = 'alertdialog' as const;

/** What the same approval carries the second time. */
export interface RefundSeen {
  expectedRefundOver: { currency: string; overMinor: number }[];
}

export interface RefundApproval {
  /** True when the refusal is this question: the dialog is open, and `again` sends the same approval on yes. */
  ask: (refusal: Err, again: (seen: RefundSeen) => void) => boolean;
  /** Mount once in the surface. */
  dialog: ReactNode;
}

export function useRefundApproval(): RefundApproval {
  const t = useT();
  const workspaceId = useOptionalWorkspaceId();
  const describedBy = useId();
  const [pending, setPending] = useState<{ overs: RefundOverCredit[]; again: (seen: RefundSeen) => void } | null>(null);
  const close = useCallback(() => setPending(null), []);
  // A question asked in one company is never answered in another.
  useEffect(() => close, [close, workspaceId]);

  const ask = useCallback<RefundApproval['ask']>((refusal, again) => {
    const overs = refusal.error === 'refund_credit_moved' ? refundOversOf(refusal.refundOverCredit) : [];
    if (overs.length === 0) return false;
    setPending({ overs, again });
    return true;
  }, []);

  const dialog = (
    <Modal
      open={pending !== null}
      onClose={close}
      role={ALERT_DIALOG}
      title={t('payment.refundOver.approveTitle')}
      closeLabel={t('payment.refundOver.close')}
      describedById={describedBy}
      footer={
        <>
          <button type="button" className="btn btn--secondary" onClick={close}>
            {t('payment.cancel')}
          </button>
          <button
            type="button"
            className="btn btn--danger"
            onClick={() => {
              if (pending === null) return;
              close();
              pending.again({ expectedRefundOver: pending.overs.map((o) => ({ currency: o.currency, overMinor: o.overMinor })) });
            }}
          >
            {t('payment.refundOver.approveAnyway')}
          </button>
        </>
      }
    >
      <div id={describedBy}>{pending?.overs.map((over) => <RefundOver key={over.currency} over={over} />)}</div>
    </Modal>
  );
  return { ask, dialog };
}
