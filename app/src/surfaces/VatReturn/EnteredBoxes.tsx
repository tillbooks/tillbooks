/**
 * US-A07.17 (`vat-box`): the figures a person puts into the boxes no booking reaches. The dialog that enters one, and the
 * lines under its Ziffer that say what was entered and take it away again. Which boxes are offered comes from the engine
 * (`vat_periods.boxes`, empty while `vat.entered_boxes` is off or the period is filed), never from a list of this page.
 */
import { useState, type InputHTMLAttributes } from 'react';

import { useT } from '../../i18n';
import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { useIdempotencyKey } from '../../lib/idempotency';
import { Field } from '../../components/Field';
import { IconButton } from '../../components/IconButton';
import { Modal } from '../../components/Modal';
import { firstInvalidOrField } from '../../components/useFocusTrap';
import { Select } from '../../components/Select';
import { refusalText } from '../../components/states';
import { parseAmountToMinor } from '../Payments/amount';
import { fallbackLabel } from './form-lines';
import { periodTitle, type EnteredBox } from './model';
import { figure, type Unit } from './money';

/** `descriptionVariousDeduction`: the file has 50 characters for what Ziffer 280 is; every other note has 200. */
const NOTE_MAX = { '280': 50 } as const;

/** «- 1'976.00» is a figure taken back: a sign in front, then the shared exact parser. A pasted «1’976» is the same amount. */
function signedMinor(raw: string): number | null {
  const text = raw.trim().replace(/’/g, "'").replace(/^[−–]/, '-');
  const n = parseAmountToMinor(text.replace(/^-/, ''));
  return n === null || n === 0 ? null : text.startsWith('-') ? -n : n;
}

/** The amount's field, with the minus the form prints in front of 415 and 420. `Field` hands its id and words to the input. */
function AmountInput({ minus, className, ...input }: InputHTMLAttributes<HTMLInputElement> & { minus: boolean }) {
  return (
    <span className="vr-box-amount">
      {minus && (
        <span className="vr-box-minus t-num" aria-hidden="true">
          −
        </span>
      )}
      <input {...input} className={`field t-num ${className ?? ''}`} />
    </span>
  );
}

export interface BoxEntryDialogProps {
  workspaceId: string;
  period: string;
  boxes: readonly string[];
  saldo: boolean;
  currency: Unit;
  onClose: () => void;
  onEntered: () => void;
}

export function BoxEntryDialog({ workspaceId, period, boxes, saldo, currency, onClose, onEntered }: BoxEntryDialogProps) {
  const t = useT();
  const client = useClient();
  const [code, setCode] = useState('');
  const [amount, setAmount] = useState('');
  const [amountLeft, setAmountLeft] = useState(false);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<Err | null>(null);

  const amountMinor = signedMinor(amount);
  const request = { period, code, amountMinor, note: note.trim() };
  const idempotencyKey = useIdempotencyKey(request);
  const ready = code !== '' && amountMinor !== null && request.note !== '';
  const badAmount = amountLeft && amount.trim() !== '' && amountMinor === null;
  // The form prints these two with a minus. It stands in front of the field, so nobody copies it into the amount.
  const minus = !saldo && (code === '415' || code === '420');
  const short = (c: string) => t(`vat.return.short.${saldo && c === '415' ? '415_saldo' : c}`);

  const save = async () => {
    if (!ready || busy) return;
    setBusy(true);
    setRefused(null);
    const { body } = await client.call('vat_box_add', { workspaceId, ...request, idempotencyKey });
    setBusy(false);
    if (isErr(body)) {
      setRefused(body);
      return;
    }
    onEntered();
  };

  return (
    <Modal
      open
      title={t('vat.return.box.title', { period: periodTitle(period) })}
      closeLabel={t('vat.return.confirmClose')}
      onClose={onClose}
      initialFocus={firstInvalidOrField}
      footer={
        <>
          <button type="button" className="btn btn--secondary" onClick={onClose}>
            {t('vat.return.cancel')}
          </button>
          <button type="submit" form="vr-box-form" className="btn btn--primary" disabled={!ready || busy}>
            {t('vat.return.box.save')}
          </button>
        </>
      }
    >
      <form
        id="vr-box-form"
        className="form-stack"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <Field label={t('vat.return.box.code')} size="full" info={code === '' ? undefined : fallbackLabel(code, saldo)}>
          <Select
            value={code}
            placeholder={t('vat.return.box.choose')}
            noActiveWhileEmpty
            options={boxes.map((c) => ({ value: c, label: `${c} ${c === '280' ? t('vat.return.box.option280') : short(c)}` }))}
            onChange={setCode}
          />
        </Field>
        <Field
          label={currency === null ? t('vat.return.box.amountBare') : t('vat.return.box.amount', { currency })}
          size="amount"
          info={t(`vat.return.box.effect.${saldo ? 'saldo' : 'effektiv'}.${code === '' ? 'none' : code}`)}
          {...(badAmount ? { error: t('vat.return.box.badAmount') } : {})}
        >
          <AmountInput
            minus={minus}
            inputMode="decimal"
            autoComplete="off"
            value={amount}
            onFocus={() => setAmountLeft(false)}
            onBlur={() => setAmountLeft(true)}
            onChange={(e) => setAmount(e.target.value)}
          />
        </Field>
        <Field label={t('vat.return.box.note')} size="full">
          <input className="field" maxLength={code === '280' ? NOTE_MAX['280'] : 200} value={note} onChange={(e) => setNote(e.target.value)} />
        </Field>
        {refused !== null && (
          <p className="vr-dialog-error" role="alert">
            {refusalText(t, refused.reason === 'box_280_description' ? 'box_280_description' : refused, { own: 'vat.return.box.error', fallback: 'vat.return.box.error.failed' })}
          </p>
        )}
      </form>
    </Modal>
  );
}

/** The figures of one Ziffer, each a line of its own under it. A single one repeats no amount: the Ziffer above says it. */
export function EnteredRows({
  entered,
  phone,
  tax,
  whole,
  onRemove,
}: {
  entered: readonly EnteredBox[] | undefined;
  /** One amount column instead of two, and no Satz. */
  phone: boolean;
  /** The figure stands in the Steuer column. */
  tax: boolean;
  /** The Ziffer's own amount, as its line shows it. */
  whole: number | null;
  onRemove?: (entry: EnteredBox) => void;
}) {
  const t = useT();
  if (entered === undefined) return null;
  // One figure that is the Ziffer's own amount needs no second one, and its words take the room of the amounts. Beside a booking
  // (410, 415, 420) it is only a part of that amount, so it says its own.
  const amounts = entered.length > 1 || entered[0]?.amountMinor !== whole;
  const words = phone ? 1 : 2;
  const amountColumns = phone ? 1 : 2;
  return (
    <>
      {entered.map((e) => {
        const remove = onRemove === undefined ? null : <IconButton icon="remove" small name={t('vat.return.box.remove')} context={e.note} onClick={() => onRemove(e)} />;
        return (
          <tr key={e.id} className="vr-entered" data-ziffer={e.code}>
            <td />
            <td className="vr-entered-note" colSpan={words + (!amounts ? amountColumns : tax ? amountColumns - 1 : 0)} title={e.note}>
              <span className="vr-entered-text">{e.note}</span>
            </td>
            {amounts && <td className="vr-num t-money">{figure(e.amountMinor)}</td>}
            {amounts && !tax && !phone && <td />}
            <td className="vr-estv-mark" />
            <td className="vr-estv-x">{remove}</td>
          </tr>
        );
      })}
    </>
  );
}
