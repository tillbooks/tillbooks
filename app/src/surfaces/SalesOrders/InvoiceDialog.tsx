/**
 * D03 W1 (D235, US-D03.26, row inv-subset): «Rechnung erstellen» opens a line picker, prefilled with every billable
 * line at its open quantity (what `sales_orders.invoicing_policy` allows: delivered, or ordered, minus invoiced).
 * A lowered quantity bills part of a line, a zero leaves it out; the dialog sends `sales_order_invoice.lines[]`.
 * An all-zero pick is refused here as `nothing_to_invoice` before anything is written; the engine stays the gate
 * (`exceeds_order` comes back into the dialog).
 * US-D03.54: a shipping charge open from an earlier invoice may ask for its day (`charge_day_required`); the dialog shows the
 * days the engine offers and sends the picked one.
 */
import { useState } from 'react';

import { formatDate, formatMoney, useT } from '../../i18n';
import type { Err } from '../../lib/client';
import { DialogAct } from '../../components/DialogAct';
import { Field } from '../../components/Field';
import { Modal } from '../../components/Modal';
import { Select } from '../../components/Select';
import { ErrorBanner } from '../../components/states';

export interface InvoiceLine {
  id: string;
  name: string;
  /** The billable open quantity in thousandths. */
  openQty: number;
  /** What the open quantity comes to, where it is a share of a charge («0.333» says nothing alone). */
  amountMinor?: number;
}

export interface InvoiceDialogProps {
  orderNumber: string;
  currency: string;
  lines: readonly InvoiceLine[];
  onInvoice: (lines: { soLineId: string; quantityMilli: number }[], chargeDay?: ChargeDay) => Promise<Err | null>;
  onClose: () => void;
  errorText: (error: Err) => string;
}

/** One day for the open charge, or one per VAT code where it has several. */
export type ChargeDay = string | null | Record<string, string | null>;

/** The engine's question which day an open charge belongs to: each VAT code has its own choices. */
interface DayQuestion {
  charges: { description: string | null; taxCode: string | null }[];
  choices: { day: string | null; deliveryNotes: string[]; otherVatRate: boolean; taxCodes: (string | null)[] }[];
}
const codesOf = (q: DayQuestion): (string | null)[] => [...new Set(q.charges.map((c) => c.taxCode))];

/** The value of the choice «no day of its own»: a Select value is a word, never empty. */
const NO_DAY = 'none';

const toUnits = (milli: number) => String(milli / 1000);

export function InvoiceDialog({ orderNumber, currency, lines, onInvoice, onClose, errorText }: InvoiceDialogProps) {
  const t = useT();
  const [qty, setQty] = useState<Record<string, string>>(() => Object.fromEntries(lines.map((l) => [l.id, toUnits(l.openQty)])));
  const [error, setError] = useState<Err | null>(null);
  const [badLine, setBadLine] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [question, setQuestion] = useState<DayQuestion | null>(null);
  const [days, setDays] = useState<Record<string, string>>({});
  const codes = question === null ? [] : codesOf(question);
  /** Several charges or VAT codes: the label says which one; one alone needs no name. */
  const chargeNames = (code: string | null) => [...new Set((question?.charges ?? []).filter((c) => c.taxCode === code).map((c) => c.description ?? t('so.field.charge')))].join(', ');

  const answer = (): ChargeDay => {
    const said = codes.map((code) => [code ?? '', days[code ?? ''] === NO_DAY ? null : (days[code ?? ''] ?? null)] as const);
    return said.length === 1 ? (said[0]?.[1] ?? null) : Object.fromEntries(said);
  };

  const submit = async () => {
    setError(null);
    setBadLine(null);
    const sent: { soLineId: string; quantityMilli: number }[] = [];
    for (const l of lines) {
      const raw = (qty[l.id] ?? '').trim().replace(',', '.');
      const units = raw === '' ? 0 : Number(raw);
      const milli = Math.round(units * 1000);
      if (!Number.isFinite(units) || units < 0 || milli > l.openQty) {
        setError({ ok: false, error: units < 0 || !Number.isFinite(units) ? 'invalid_qty' : 'exceeds_order' } as Err);
        setBadLine(l.id);
        return;
      }
      if (milli > 0) sent.push({ soLineId: l.id, quantityMilli: milli });
    }
    if (sent.length === 0) {
      setError({ ok: false, error: 'nothing_to_invoice' } as Err);
      return;
    }
    setBusy(true);
    const refused = question === null ? await onInvoice(sent) : await onInvoice(sent, answer());
    setBusy(false);
    if (refused !== null && refused.error === 'charge_day_required') {
      setQuestion(refused as unknown as DayQuestion);
      setDays({});
      return;
    }
    if (refused !== null) {
      setError(refused);
      const id = (refused as { soLineId?: unknown }).soLineId;
      if (typeof id === 'string') setBadLine(id);
    }
  };

  return (
    <Modal
      open
      onClose={onClose}
      title={`${t('so.action.invoice')} ${orderNumber}`}
      closeLabel={t('so.drawer.close')}
      footer={
        <>
          <button type="button" className="btn btn--secondary" onClick={onClose}>
            {t('so.editor.discard')}
          </button>
          <DialogAct why={codes.some((code) => days[code ?? ''] === undefined) ? t('so.why.chargeDay') : null} busy={busy} onPress={() => void submit()}>
            {t('so.action.invoice')}
          </DialogAct>
        </>
      }
    >
      {error !== null && <ErrorBanner message={errorText(error)} />}
      <div className="so-deliver-lines" role="group" aria-label={t('so.field.lines')}>
        <span className="so-deliver-head">{t('so.field.item')}</span>
        <span className="so-deliver-head t-num">{t('so.field.billable')}</span>
        <span className="so-deliver-head t-num">{t('so.field.qty')}</span>
        {lines.map((l) => (
          <div key={l.id} className="so-deliver-line">
            <span className="so-deliver-name">{l.name}</span>
            <span className="t-num">
              {toUnits(l.openQty)}
              {l.amountMinor !== undefined && <span className="so-line-more so-dim">{formatMoney(l.amountMinor, currency)}</span>}
            </span>
            <input
              type="text"
              inputMode="decimal"
              className="field so-line-qty t-num"
              aria-label={`${t('so.field.qty')} ${l.name}`}
              aria-invalid={badLine === l.id ? true : undefined}
              value={qty[l.id] ?? ''}
              onChange={(e) => {
                setQty({ ...qty, [l.id]: e.target.value });
                setQuestion(null);
              }}
            />
          </div>
        ))}
      </div>
      {question !== null && (
        <div role="status" className="form-stack so-dialog-next">
          {codes.map((code) => (
            <Field
              key={code}
              label={question.charges.length === 1 ? t('so.chargeDay.one') : t('so.chargeDay.label', { charge: chargeNames(code) + (codes.length > 1 && code !== null ? ` (${code})` : '') })}
              info={t('so.chargeDay.info')}
            >
              <Select
                value={days[code ?? ''] ?? ''}
                onChange={(day) => setDays({ ...days, [code ?? '']: day })}
                placeholder={t('so.chargeDay.pick')}
                options={question.choices
                  .filter((c) => c.taxCodes.includes(code))
                  .map((c) => ({
                    value: c.day ?? NO_DAY,
                    label: c.day === null ? t('so.chargeDay.none') : formatDate(c.day),
                    hint: [...c.deliveryNotes, ...(c.otherVatRate ? [t('so.chargeDay.otherRate')] : [])].join(', '),
                  }))}
              />
            </Field>
          ))}
        </div>
      )}
    </Modal>
  );
}
