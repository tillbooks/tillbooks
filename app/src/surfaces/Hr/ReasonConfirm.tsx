/**
 * The one confirm for a claim decision that books nothing but ends or moves the claim: Ablehnen
 * (sp-rep-reject-reason), Zurückgeben (sp-rep-return), Verwerfen (sp-rep-cancel), Stornieren (D168).
 *
 * D204: a reason is never required. The field shows only when the workspace asks for an optional note
 * (`audit.ask_reason = optional`, `useAskReason`), and an empty one is sent as no reason at all.
 */
import { useState } from 'react';

import { useT } from '../../i18n';
import { Modal } from '../../components/Modal';
import { Field } from '../../components/Field';
import { ConsequenceLine } from '../../components/ConsequenceLine';
import { optionalReason, useAskReason } from '../../lib/useAskReason';

const ALERT_DIALOG = 'alertdialog' as const;

export interface ReasonConfirmProps {
  title: string;
  body?: string;
  confirmLabel: string;
  /** Destructive acts (reject, cancel, reverse) wear the danger button; a return does not. */
  danger: boolean;
  /** The verb whose engine consequence the dialog states, when it has one. */
  verb: string;
  onCancel: () => void;
  onConfirm: (reason: string | undefined) => void;
}

export function ReasonConfirm({ title, body, confirmLabel, danger, verb, onCancel, onConfirm }: ReasonConfirmProps) {
  const t = useT();
  const askReason = useAskReason();
  const [reason, setReason] = useState('');
  return (
    <Modal
      open
      onClose={onCancel}
      role={ALERT_DIALOG}
      title={title}
      closeLabel={t('spesen.reverseDialog.cancel')}
      describedById="hr-reason-body"
      footer={
        <>
          <button type="button" className="btn btn--secondary" onClick={onCancel}>
            {t('spesen.reverseDialog.cancel')}
          </button>
          <button type="button" className={danger ? 'btn btn--danger' : 'btn btn--secondary'} onClick={() => onConfirm(optionalReason(reason))}>
            {confirmLabel}
          </button>
        </>
      }
    >
      <div id="hr-reason-body" className="hr-dialog">
        {body !== undefined && <p>{body}</p>}
        <ConsequenceLine verb={verb} />
        {askReason && (
          <Field label={t('spesen.reverseDialog.reason')}>
            <input className="field" value={reason} onChange={(e) => setReason(e.target.value)} />
          </Field>
        )}
      </div>
    </Modal>
  );
}
