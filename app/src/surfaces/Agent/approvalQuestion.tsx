/**
 * The questions the engine asks when somebody approves a Vorschlag, for every page that approves one: more goes to a customer
 * than they have with you (`useRefundApproval`), or the backup that goes is the last way back (G04 §0d). THE ENGINE ASKS, not
 * the button: the plain approval is refused with the facts of that moment, and the yes sends the same approval with what was
 * shown. So no page can forget the question, and a backup that became the last one meanwhile is asked about too.
 */
import { useCallback, useEffect, useId, useState, type ReactNode } from 'react';

import { useOptionalWorkspaceId } from '../../app/workspace';
import { Modal } from '../../components/Modal';
import { useRefundApproval, type RefundSeen } from '../../components/RefundApproval';
import { useT } from '../../i18n';
import type { Err } from '../../lib/client';
import { formatInstant } from '../../lib/instant';
import { deleteTexts } from '../Backups/model';
import { parseBackup, type BackupFact } from './vorschlagView';

/** The consequential-confirm role travels as a prop value (the modal-role guard reads a bare `<Modal>`). */
const ALERT_DIALOG = 'alertdialog' as const;

/** What the same approval carries the second time. */
export type ApprovalSeen = RefundSeen | { lastWayBackSeen: true };

export interface ApprovalQuestion {
  /** True when the refusal is one of these questions: the dialog is open, and `again` sends the same approval on yes. */
  ask: (refusal: Err, again: (seen: ApprovalSeen) => void) => boolean;
  /** Mount once in the surface. */
  dialog: ReactNode;
}

export function useApprovalQuestion(): ApprovalQuestion {
  const t = useT();
  const workspaceId = useOptionalWorkspaceId();
  const describedBy = useId();
  const { ask: askRefund, dialog: refund } = useRefundApproval();
  const [pending, setPending] = useState<{ backup: BackupFact; again: (seen: ApprovalSeen) => void } | null>(null);
  const close = useCallback(() => setPending(null), []);
  // A question asked in one company is never answered in another.
  useEffect(() => close, [close, workspaceId]);

  const ask = useCallback<ApprovalQuestion['ask']>(
    (refusal, again) => {
      if (refusal.error !== 'last_way_back') return askRefund(refusal, again);
      const backup = parseBackup(refusal.backup);
      if (backup === undefined) return false;
      setPending({ backup, again });
      return true;
    },
    [askRefund],
  );

  const dialog = (
    <>
      {refund}
      <Modal
        open={pending !== null}
        onClose={close}
        role={ALERT_DIALOG}
        title={t('backups.delete.title.backup')}
        closeLabel={t('data.restore.close')}
        describedById={describedBy}
        footer={
          <>
            <button type="button" className="btn btn--secondary" onClick={close}>
              {t('backups.cancel')}
            </button>
            <button
              type="button"
              className="btn btn--danger"
              onClick={() => {
                if (pending === null) return;
                close();
                pending.again({ lastWayBackSeen: true });
              }}
            >
              {t('data.action.delete')}
            </button>
          </>
        }
      >
        <div id={describedBy}>
          {pending !== null && <p>{t('backups.delete.what', { what: t(`data.kind.${pending.backup.kind}`), at: formatInstant(pending.backup.createdAt) })}</p>}
          {pending !== null && deleteTexts(t, pending.backup).map((said) => <p key={said}>{said}</p>)}
        </div>
      </Modal>
    </>
  );
  return { ask, dialog };
}
