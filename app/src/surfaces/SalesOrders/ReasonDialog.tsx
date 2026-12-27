/**
 * D03 W1 (D235): the one audited-reason dialog of the Aufträge page. «Rest streichen» (US-D03.20,
 * `sales_order_close_remainder`) and «Lieferschein stornieren» (US-D03.27, `delivery_note_reverse`) both need a
 * reason the engine records with who and when; an empty reason is refused here before anything is written, and the
 * engine refuses it again. The engine's refusal comes back into the dialog.
 */
import { useState } from 'react';

import { useT } from '../../i18n';
import type { Err } from '../../lib/client';
import { DialogAct } from '../../components/DialogAct';
import { Modal } from '../../components/Modal';
import { Field } from '../../components/Field';
import { Select } from '../../components/Select';
import { ErrorBanner } from '../../components/states';

export interface ReasonDialogProps {
  /** The act's words, in the title and on the button; with `choices` they follow how many are chosen. */
  title: string | ((chosen: number) => string);
  actionLabel: string | ((chosen: number) => string);
  /** Runs the act; answers the engine's refusal, or null when it is done. */
  onConfirm: (reason: string, chosen: readonly string[]) => Promise<Err | null>;
  onClose: () => void;
  errorText: (error: Err) => string;
  /** D235 W1 (US-D03.23): the reason may stay empty (the cancel, D204); the default is required. */
  optional?: boolean;
  /** D235 W1 (US-D03.23): reasons to pick from (sales_orders.cancel_reasons); a pick fills the field. */
  presets?: readonly string[];
  /** The act takes nothing away (an order for an archived customer): the plain button. */
  plain?: boolean;
  /** US-D03.40: what the act is about, none chosen at first; at least one has to be. */
  choices?: readonly { id: string; label: string }[];
}

export function ReasonDialog({ title, actionLabel, onConfirm, onClose, errorText, optional = false, presets = [], plain = false, choices = [] }: ReasonDialogProps) {
  const t = useT();
  const [reason, setReason] = useState('');
  const [error, setError] = useState<Err | null>(null);
  const [busy, setBusy] = useState(false);
  const [ticked, setTicked] = useState<readonly string[]>([]);
  const chosen = choices.filter((c) => ticked.includes(c.id)).map((c) => c.id);
  const words = (said: ReasonDialogProps['title']) => (typeof said === 'function' ? said(chosen.length) : said);

  const submit = async () => {
    setError(null);
    if (!optional && reason.trim() === '') {
      setError({ ok: false, error: 'invalid_input', field: 'reason' } as Err);
      return;
    }
    setBusy(true);
    const refused = await onConfirm(reason.trim(), chosen);
    setBusy(false);
    if (refused !== null) setError(refused);
  };

  return (
    <Modal
      open
      onClose={onClose}
      title={words(title)}
      closeLabel={t('so.drawer.close')}
      footer={
        <>
          <button type="button" className="btn btn--secondary" onClick={onClose}>
            {t('so.editor.discard')}
          </button>
          <DialogAct look={plain ? 'primary' : 'danger'} why={choices.length > 0 && chosen.length === 0 ? t('so.why.lines') : null} busy={busy} onPress={() => void submit()}>
            {words(actionLabel)}
          </DialogAct>
        </>
      }
    >
      {error !== null && <ErrorBanner message={errorText(error)} />}
      {choices.length > 0 && (
        <div className="so-reason-choices" role="group" aria-label={t('so.field.lines')}>
          {choices.map((c) => (
            <label key={c.id} className="so-reason-choice">
              <input type="checkbox" checked={ticked.includes(c.id)} onChange={(e) => setTicked(e.target.checked ? [...ticked, c.id] : ticked.filter((id) => id !== c.id))} />
              <span>{c.label}</span>
            </label>
          ))}
        </div>
      )}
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
          required={!optional}
          aria-label={t('so.field.reason')}
          aria-invalid={error !== null && (error as { field?: unknown }).field === 'reason' ? true : undefined}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
        />
      </Field>
    </Modal>
  );
}
