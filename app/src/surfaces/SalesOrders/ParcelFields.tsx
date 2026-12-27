/**
 * D235 W4 (US-D03.29, ful-tracking, ful-packages): the parcel of a Lieferschein. The fields of the delivery dialog, and
 * (US-D03.50) the dialog that adds or corrects them on a note that is already out (`delivery_note_set_shipping`).
 */
import { useRef, useState } from 'react';

import { useT } from '../../i18n';
import type { Err } from '../../lib/client';
import { Modal } from '../../components/Modal';
import { Field } from '../../components/Field';
import { ErrorBanner } from '../../components/states';

/** The parcel fields as the engine takes them. */
export interface ParcelInput {
  carrier?: string;
  trackingNumber?: string;
  trackingUrl?: string;
  packages?: number;
  weightGrams?: number;
}

export interface ParcelDraft {
  carrier: string;
  trackingNumber: string;
  trackingUrl: string;
  packages: string;
  weightKg: string;
}

export const EMPTY_PARCEL: ParcelDraft = { carrier: '', trackingNumber: '', trackingUrl: '', packages: '', weightKg: '' };

/** A note's parcel as the engine answers it, as the fields show it. */
export function parcelDraft(shipping: unknown): ParcelDraft {
  const s = (shipping !== null && typeof shipping === 'object' ? shipping : {}) as Record<string, unknown>;
  const text = (v: unknown) => (typeof v === 'string' || typeof v === 'number' ? String(v) : '');
  return {
    carrier: text(s.carrier),
    trackingNumber: text(s.trackingNumber),
    trackingUrl: text(s.trackingUrl),
    packages: text(s.packages),
    weightKg: typeof s.weightGrams === 'number' ? String(s.weightGrams / 1000) : '',
  };
}

type ParcelKey = keyof ParcelDraft;
/** The engine's name of a field: the weight is typed in kg and stored in grams. */
const sentAs = (key: ParcelKey): keyof ParcelInput => (key === 'weightKg' ? 'weightGrams' : key);

/** One field as the engine takes it: a trimmed text, whole parcels, the weight in grams; null when it is empty, undefined when it is none. */
function parcelPart(key: ParcelKey, raw: string): string | number | null | undefined {
  const typed = raw.trim();
  if (typed === '') return null;
  if (key === 'packages') {
    const n = Number(typed);
    return Number.isInteger(n) && n >= 1 ? n : undefined;
  }
  if (key === 'weightKg') {
    const kg = Number(typed.replace(',', '.'));
    return Number.isFinite(kg) && kg > 0 ? Math.round(kg * 1000) : undefined;
  }
  return typed;
}

const PARCEL_KEYS = ['carrier', 'trackingNumber', 'trackingUrl', 'packages', 'weightKg'] as const;

/** The parcel the delivery dialog sends; an empty field is left out. */
export function parcelInput(draft: ParcelDraft): ParcelInput | 'invalid' {
  const out: Record<string, string | number> = {};
  for (const key of PARCEL_KEYS) {
    const part = parcelPart(key, draft[key]);
    if (part === undefined) return 'invalid';
    if (part !== null) out[sentAs(key)] = part;
  }
  return out;
}

export interface ParcelFieldsProps {
  value: ParcelDraft;
  onChange: (next: ParcelDraft) => void;
  /** Told when a field is left or Enter is pressed in it, where each field is stored on its own. */
  onLeave?: (key: ParcelKey) => void;
  /** Escape: what was typed goes. */
  onBack?: (key: ParcelKey) => void;
  /** The field that was refused. */
  wrong?: ParcelKey | undefined;
}

export function ParcelFields({ value, onChange, onLeave, onBack, wrong }: ParcelFieldsProps) {
  const t = useT();
  const field = (key: ParcelKey, size: 'code' | 'short' | 'name', type: 'text' | 'url' | 'number' = 'text') => (
    <Field label={t(`dn.field.${key}`)} size={size}>
      <input
        type={type}
        className={size === 'code' ? 'field t-num' : 'field'}
        inputMode={key === 'weightKg' ? 'decimal' : undefined}
        aria-label={t(`dn.field.${key}`)}
        aria-invalid={wrong === key ? true : undefined}
        value={value[key]}
        onChange={(e) => onChange({ ...value, [key]: e.target.value })}
        onBlur={() => onLeave?.(key)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') onLeave?.(key);
          else if (e.key === 'Escape') onBack?.(key);
        }}
      />
    </Field>
  );
  return (
    <div className="so-deliver-parcel" role="group" aria-label={t('dn.field.parcel')}>
      <div className="form-line">
        {field('carrier', 'short')}
        {field('trackingNumber', 'short')}
      </div>
      {field('trackingUrl', 'name', 'url')}
      <div className="form-line">
        {field('packages', 'code', 'number')}
        {field('weightKg', 'code')}
      </div>
    </div>
  );
}

export interface ParcelDialogProps {
  noteNumber: string;
  /** The parcel as the note keeps it. */
  parcel: ParcelDraft;
  /** Stores one field, null for one that was emptied, and reads the note again; answers the engine's refusal, or null. */
  onStore: (changed: Record<string, string | number | null>) => Promise<Err | null>;
  onClose: () => void;
  errorText: (error: Err) => string;
}

/** Each field is stored when it is left (S23). What is refused stays as typed, its field marked and the reason on top. */
export function ParcelDialog({ noteNumber, parcel, onStore, onClose, errorText }: ParcelDialogProps) {
  const t = useT();
  const [draft, setDraft] = useState(parcel);
  const [refused, setRefused] = useState<{ key: ParcelKey; error: Err } | null>(null);
  /** What is typed right now, and what is on its way: a field left and closed in one press is stored once. */
  const now = useRef(draft);
  const sent = useRef<ParcelDraft>(parcel);

  const type = (next: ParcelDraft) => {
    now.current = next;
    setDraft(next);
  };
  const leave = (key: ParcelKey) => {
    const typed = now.current[key].trim();
    const part = parcelPart(key, typed);
    if (part === undefined) return setRefused({ key, error: { ok: false, error: key === 'packages' ? 'invalid_qty' : 'invalid_input' } as Err });
    setRefused((was) => (was?.key === key ? null : was));
    const before = sent.current[key];
    if (typed === before) return;
    sent.current = { ...sent.current, [key]: typed };
    void onStore({ [sentAs(key)]: part }).then((error) => {
      if (error === null) return;
      if (sent.current[key] === typed) sent.current = { ...sent.current, [key]: before };
      setRefused({ key, error });
    });
  };
  const close = () => {
    // A press outside need not take the cursor out of the field first.
    for (const key of PARCEL_KEYS) leave(key);
    onClose();
  };

  return (
    <Modal open onClose={close} title={`${t('dn.field.parcel')} ${noteNumber}`} closeLabel={t('so.drawer.close')}>
      {refused !== null && <ErrorBanner message={errorText(refused.error)} />}
      <ParcelFields value={draft} onChange={type} onLeave={leave} onBack={(key) => type({ ...now.current, [key]: sent.current[key] })} wrong={refused?.key} />
    </Modal>
  );
}
