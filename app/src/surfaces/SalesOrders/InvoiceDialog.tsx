/**
 * D03 W1 (D235, US-D03.26, row inv-subset): «Rechnung erstellen» opens a line picker, prefilled with every billable
 * line at its open quantity (what `sales_orders.invoicing_policy` allows: delivered, or ordered, minus invoiced).
 * A lowered quantity bills part of a line, a zero leaves it out; the dialog sends `sales_order_invoice.lines[]`.
 * An all-zero pick is refused here as `nothing_to_invoice` before anything is written; the engine stays the gate
 * (`exceeds_order` comes back into the dialog).
 */
import { useState } from 'react';

import { useT } from '../../i18n';
import type { Err } from '../../lib/client';
import { Modal } from '../../components/Modal';
import { ErrorBanner } from '../../components/states';

export interface InvoiceLine {
  id: string;
  name: string;
  /** The billable open quantity in thousandths. */
  openQty: number;
}

export interface InvoiceDialogProps {
  orderNumber: string;
  lines: readonly InvoiceLine[];
  onInvoice: (lines: { soLineId: string; quantityMilli: number }[]) => Promise<Err | null>;
  onClose: () => void;
  errorText: (error: Err) => string;
}

const toUnits = (milli: number) => String(milli / 1000);

export function InvoiceDialog({ orderNumber, lines, onInvoice, onClose, errorText }: InvoiceDialogProps) {
  const t = useT();
  const [qty, setQty] = useState<Record<string, string>>(() => Object.fromEntries(lines.map((l) => [l.id, toUnits(l.openQty)])));
  const [error, setError] = useState<Err | null>(null);
  const [badLine, setBadLine] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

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
    const refused = await onInvoice(sent);
    setBusy(false);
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
          <button type="button" className="btn btn--primary" disabled={busy} onClick={() => void submit()}>
            {t('so.action.invoice')}
          </button>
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
            <span className="t-num">{toUnits(l.openQty)}</span>
            <input
              type="text"
              inputMode="decimal"
              className="field so-line-qty t-num"
              aria-label={`${t('so.field.qty')} ${l.name}`}
              aria-invalid={badLine === l.id ? true : undefined}
              value={qty[l.id] ?? ''}
              onChange={(e) => setQty({ ...qty, [l.id]: e.target.value })}
            />
          </div>
        ))}
      </div>
    </Modal>
  );
}
