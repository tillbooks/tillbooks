/**
 * D03 W1 (D235): the one audited-reason dialog of the Aufträge page. «Rest streichen» (US-D03.20,
 * `sales_order_close_remainder`) and «Lieferschein stornieren» (US-D03.27, `delivery_note_reverse`) both need a
 * reason the engine records with who and when; an empty reason is refused here before anything is written, and the
 * engine refuses it again. The engine's refusal comes back into the dialog.
 */
import { useState } from 'react';

import { useT } from '../../i18n';
import type { Err } from '../../lib/client';
import { Modal } from '../../components/Modal';
import { Field } from '../../components/Field';
import { Select } from '../../components/Select';
import { ErrorBanner } from '../../components/states';

export interface ReasonDialogProps {
  title: string;
  actionLabel: string;
  /** Runs the act; answers the engine's refusal, or null when it is done. */
  onConfirm: (reason: string) => Promise<Err | null>;
  onClose: () => void;
  errorText: (error: Err) => string;
  /** D235 W1 (US-D03.23): the reason may stay empty (the cancel, D204); the default is required. */
  optional?: boolean;
  /** D235 W1 (US-D03.23): reasons to pick from (sales_orders.cancel_reasons); a pick fills the field. */
  presets?: readonly string[];
}

export function ReasonDialog({ title, actionLabel, onConfirm, onClose, errorText, optional = false, presets = [] }: ReasonDialogProps) {
  const t = useT();
  const [reason, setReason] = useState('');
  const [error, setError] = useState<Err | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    setError(null);
    if (!optional && reason.trim() === '') {
      setError({ ok: false, error: 'invalid_input', field: 'reason' } as Err);
      return;
    }
    setBusy(true);
    const refused = await onConfirm(reason.trim());
    setBusy(false);
    if (refused !== null) setError(refused);
  };

  return (
    <Modal
      open
      onClose={onClose}
      title={title}
      closeLabel={t('so.drawer.close')}
      footer={
        <>
          <button type="button" className="btn btn--secondary" onClick={onClose}>
            {t('so.editor.discard')}
          </button>
          <button type="button" className="btn btn--danger" disabled={busy} onClick={() => void submit()}>
            {actionLabel}
          </button>
        </>
      }
    >
      {error !== null && <ErrorBanner message={errorText(error)} />}
      {presets.length > 0 && (
        <Field label={t('so.field.reasonPick')}>
          <Select
            value={presets.includes(reason) ? reason : ''}
            onChange={(v) => setReason(v)}
            options={[{ value: '', label: t('so.field.reasonNone') }, ...presets.map((p) => ({ value: p, label: p }))]}
            ariaLabel={t('so.field.reasonPick')}
          />
        </Field>
      )}
      <Field label={t('so.field.reason')}>
        <textarea
          className="field"
          rows={2}
          maxLength={500}
          aria-label={t('so.field.reason')}
          aria-invalid={error !== null && (error as { field?: unknown }).field === 'reason' ? true : undefined}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
        />
      </Field>
    </Modal>
  );
}
