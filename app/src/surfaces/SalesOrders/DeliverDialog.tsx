/**
 * D03 US-D03.15 (row ful-partial, D235): «Ausliefern», line by line. One quantity per open line, prefilled with
 * what is still open and lowerable to ship part of it; a zero leaves the line out. The ship day (US-D03.12,
 * `delivery_note_issue.shippedOn`) is the issue day unless the person sets an earlier one.
 *
 * The dialog sends exactly the lines it shows with a quantity above zero, never an empty list: the engine reads an
 * empty `lines[]` as "every open line", so all-zero is refused here as `no_lines` before anything is written. The
 * engine is still the gate: `over_delivery` and `insufficient_stock` come back and mark their line.
 */
import { useState, type ReactNode } from 'react';

import { useT } from '../../i18n';
import type { Err } from '../../lib/client';
import { Modal } from '../../components/Modal';
import { Field } from '../../components/Field';
import { Select } from '../../components/Select';
import { DateField } from '../../components/DateField';
import { ErrorBanner } from '../../components/states';
import { bookToday } from '../../lib/bookDay';

export interface DeliverLine {
  id: string;
  name: string;
  /** The still open quantity in thousandths. */
  openQty: number;
}

export interface DeliverRequest {
  locationId: string;
  shippedOn: string | null;
  lines: { soLineId: string; qty: number }[];
  /** D235 W4 (US-D03.29): the parcel, only the fields filled in (absent: nothing recorded). */
  shipping?: ParcelInput;
}

/** D235 W4 (US-D03.29, ful-tracking, ful-packages): the parcel fields as the engine takes them. */
export interface ParcelInput {
  carrier?: string;
  trackingNumber?: string;
  trackingUrl?: string;
  packages?: number;
  weightGrams?: number;
}

/** The parcel the dialog sends: trimmed texts, whole parcels, the weight typed in kg sent in grams; empty is left out. */
export function parcelInput(draft: { carrier: string; trackingNumber: string; trackingUrl: string; packages: string; weightKg: string }): ParcelInput | 'invalid' {
  const out: ParcelInput = {};
  for (const k of ['carrier', 'trackingNumber', 'trackingUrl'] as const) {
    const v = draft[k].trim();
    if (v !== '') out[k] = v;
  }
  if (draft.packages.trim() !== '') {
    const n = Number(draft.packages);
    if (!Number.isInteger(n) || n < 1) return 'invalid';
    out.packages = n;
  }
  if (draft.weightKg.trim() !== '') {
    const kg = Number(draft.weightKg.replace(',', '.'));
    if (!Number.isFinite(kg) || kg <= 0) return 'invalid';
    out.weightGrams = Math.round(kg * 1000);
  }
  return out;
}

export interface DeliverDialogProps {
  orderNumber: string;
  lines: readonly DeliverLine[];
  locations: readonly { id: string; name: string }[];
  /** Runs the delivery; answers the engine's refusal, or null when the note is issued. */
  onDeliver: (request: DeliverRequest) => Promise<Err | null>;
  onClose: () => void;
  errorText: (error: Err) => string;
  /** D235 US-D03.17: the own fields of the Lieferschein, rendered by the host (G00). */
  extra?: ReactNode;
  /** The key of a required own field still empty, checked before anything is written; null when none. */
  requiredMissing?: () => string | null;
  /** D235 W4 (US-D03.29): show the parcel fields (person pref `sales_orders.parcel_fields`, off by default). */
  parcelFields?: boolean;
}

/** Units on screen, thousandths on the wire (D01 counts whole units). */
const toUnits = (milli: number) => String(milli / 1000);

export function DeliverDialog({ orderNumber, lines, locations, onDeliver, onClose, errorText, extra, requiredMissing, parcelFields = false }: DeliverDialogProps) {
  const t = useT();
  const [locationId, setLocationId] = useState(locations.length === 1 ? (locations[0] as { id: string }).id : '');
  const [shippedOn, setShippedOn] = useState<string | null>(null);
  const [qty, setQty] = useState<Record<string, string>>(() => Object.fromEntries(lines.map((l) => [l.id, toUnits(l.openQty)])));
  const [error, setError] = useState<Err | null>(null);
  const [badLine, setBadLine] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [parcel, setParcel] = useState({ carrier: '', trackingNumber: '', trackingUrl: '', packages: '', weightKg: '' });
  const today = bookToday();

  const submit = async () => {
    setError(null);
    setBadLine(null);
    const sent: { soLineId: string; qty: number }[] = [];
    for (const l of lines) {
      const raw = (qty[l.id] ?? '').trim();
      const units = raw === '' ? 0 : Number(raw);
      if (!Number.isInteger(units) || units < 0) {
        setError({ ok: false, error: 'invalid_qty' } as Err);
        setBadLine(l.id);
        return;
      }
      if (units > 0) sent.push({ soLineId: l.id, qty: units * 1000 });
    }
    if (sent.length === 0) {
      setError({ ok: false, error: 'no_lines' } as Err);
      return;
    }
    const missing = requiredMissing?.() ?? null;
    if (missing !== null) {
      setError({ ok: false, error: 'field_required', field: missing } as Err);
      return;
    }
    const shipping = parcelFields ? parcelInput(parcel) : {};
    if (shipping === 'invalid') {
      setError({ ok: false, error: 'invalid_input' } as Err);
      return;
    }
    setBusy(true);
    const refused = await onDeliver({ locationId, shippedOn, lines: sent, ...(Object.keys(shipping).length > 0 ? { shipping } : {}) });
    setBusy(false);
    if (refused === null) return;
    setError(refused);
    const position = (refused as { position?: unknown }).position;
    if (typeof position === 'number') setBadLine(sent[position - 1]?.soLineId ?? null);
  };

  return (
    <Modal
      open
      onClose={onClose}
      title={`${t('so.action.deliver')} ${orderNumber}`}
      closeLabel={t('so.drawer.close')}
      footer={
        <>
          <button type="button" className="btn btn--secondary" onClick={onClose}>
            {t('so.editor.discard')}
          </button>
          <button type="button" className="btn btn--primary" disabled={locationId === '' || busy} onClick={() => void submit()}>
            {t('so.action.deliver')}
          </button>
        </>
      }
    >
      {error !== null && <ErrorBanner message={errorText(error)} />}
      <div className="so-deliver-form">
        <Field label={t('so.field.location')}>
          <Select
            value={locationId}
            onChange={setLocationId}
            options={[{ value: '', label: t('so.field.locationPick') }, ...locations.map((l) => ({ value: l.id, label: l.name }))]}
            ariaLabel={t('so.field.location')}
          />
        </Field>
        <Field label={t('dn.field.shippedOn')}>
          <DateField value={shippedOn} onChange={setShippedOn} max={today} ariaLabel={t('dn.field.shippedOn')} />
        </Field>
        <div className="so-deliver-lines" role="group" aria-label={t('so.field.lines')}>
          <span className="so-deliver-head">{t('so.field.item')}</span>
          <span className="so-deliver-head t-num">{t('so.field.open')}</span>
          <span className="so-deliver-head t-num">{t('so.field.qty')}</span>
          {lines.map((l) => (
            <div key={l.id} className="so-deliver-line">
              <span className="so-deliver-name">{l.name}</span>
              <span className="t-num">{toUnits(l.openQty)}</span>
              <input
                type="number"
                min="0"
                max={toUnits(l.openQty)}
                step="1"
                className="field so-line-qty t-num"
                aria-label={`${t('so.field.qty')} ${l.name}`}
                aria-invalid={badLine === l.id ? true : undefined}
                value={qty[l.id] ?? ''}
                onChange={(e) => setQty({ ...qty, [l.id]: e.target.value })}
              />
            </div>
          ))}
        </div>
        {parcelFields && (
          <div className="so-deliver-parcel" role="group" aria-label={t('dn.field.parcel')}>
            {(
              [
                ['carrier', 'text'],
                ['trackingNumber', 'text'],
                ['trackingUrl', 'url'],
                ['packages', 'number'],
                ['weightKg', 'text'],
              ] as const
            ).map(([key, type]) => (
              <Field key={key} label={t(`dn.field.${key}`)}>
                <input
                  type={type}
                  className="field"
                  inputMode={key === 'weightKg' ? 'decimal' : undefined}
                  aria-label={t(`dn.field.${key}`)}
                  value={parcel[key]}
                  onChange={(e) => setParcel({ ...parcel, [key]: e.target.value })}
                />
              </Field>
            ))}
          </div>
        )}
        {extra}
      </div>
    </Modal>
  );
}
