/**
 * The SHARED custom-field input, mounted by any surface that renders a customizable record.
 *
 * SHIPPED HERE, USED EVERYWHERE. This is one half of what makes G00 a framework rather than a screen:
 * a surface renders `<CustomFieldRow>` per live def for its entity kind and gains typed custom fields
 * with no per-field code. It takes the def and the value as props and reports edits upward, so it
 * holds no client, no workspace id and no fetch: the host surface already has all three, and a
 * component that fetched for itself would issue one request per field on every screen it appears on.
 *
 * RETRO-FITTING IT INTO THE FIFTEEN SURFACES THAT SHIPPED BEFORE G00 IS THE D47 RETROFIT PASS, not
 * this build. G00 owns none of those files. What G00 owes is a component that is genuinely reusable
 * when that pass comes, and the way to owe that honestly is to consume it here first, which the
 * Anpassung surface's own preview does.
 */
import { useId, useState } from 'react';

import { formatMoney, useT } from '../../i18n';
import { DateField } from '../../components/DateField';
import { MultiSelect, Select } from '../../components/Select';

/** One field definition, exactly as `list_field_defs` returns it. */
export interface FieldDefDto {
  fieldDefId: string;
  entityKind: string;
  key: string;
  labelI18n: Record<string, string>;
  type: string;
  options: string[] | null;
  /**
   * K0 fix-field-options: options a define dropped while records still held them (present only when there are any).
   * A record that holds one keeps it; it is never offered to a record that does not.
   */
  retiredOptions?: string[];
  required: boolean;
  defaultValue: unknown;
  sort: number;
  archived: boolean;
  draft: boolean;
}

export interface CustomFieldRowProps {
  def: FieldDefDto;
  /** The stored value, or null when the record has none. */
  value: unknown;
  locale: string;
  /**
   * The currency a `money`-typed field's preview is rendered in. The workspace base currency, passed
   * by the host: G00 stores a plain integer Rappen count and declares no currency of its own, so
   * inventing one here would be the component asserting a fact it does not have.
   */
  currency?: string;
  disabled?: boolean;
  /** Reports the edited value. `null` means the operator cleared it. */
  onChange: (value: unknown) => void;
}

/**
 * The label in the viewer's locale.
 *
 * A field label is NEVER an i18n key: it is the string whoever defined the field typed, so a field is
 * named once and reads the same in every surface and every report. `fr-CH`/`it-CH` fall back to `en`,
 * which is honest (the label was never written in those) rather than showing a machine key.
 */
export function labelFor(def: FieldDefDto, locale: string): string {
  return def.labelI18n[locale] ?? def.labelI18n['en'] ?? def.key;
}

/**
 * A number while it is typed: the text stays as the person writes it for as long as it means the value the host holds.
 * Written back at every key it would change under the caret: 77 became 7.00 after the first 7 and 7.01 after the second,
 * and 1.05 lost its zero. The stored form shows when the field is left.
 */
function NumberInput({ value, show, read, onChange, ...input }: { id: string; disabled: boolean; required: boolean; step?: string; value: unknown; show: (n: number) => string; read: (n: number) => number; onChange: (value: number | null) => void }) {
  const [typed, setTyped] = useState<string | null>(null);
  const meant = (text: string): number | null => (text === '' ? null : read(Number(text)));
  const held = typeof value === 'number' ? value : null;
  return (
    <input
      className="field"
      {...input}
      type="number"
      value={typed !== null && meant(typed) === held ? typed : held === null ? '' : show(held)}
      onChange={(e) => {
        setTyped(e.currentTarget.value);
        onChange(meant(e.currentTarget.value));
      }}
      onBlur={() => setTyped(null)}
    />
  );
}

export function CustomFieldRow({
  def,
  value,
  locale,
  currency = 'CHF',
  disabled = false,
  onChange,
}: CustomFieldRowProps) {
  const inputId = useId();
  const t = useT();
  const label = labelFor(def, locale);
  // K0 critic M3: the retired options THIS record still holds stay in its control, marked retired, so the record shows
  // its value and an edit of another choice sends it back instead of silently dropping it. Never offered to others.
  const retiredWord = t('customization.fields.retiredOption');
  const heldValues = typeof value === 'string' ? [value] : Array.isArray(value) ? (value as unknown[]).filter((v): v is string => typeof v === 'string') : [];
  const heldRetired = (def.retiredOptions ?? []).filter((o) => heldValues.includes(o) && !(def.options ?? []).includes(o));
  const common = { id: inputId, disabled, required: def.required };

  function control() {
    switch (def.type) {
      case 'bool':
        return (
          <input
            {...common}
            type="checkbox"
            className="custom-field-check"
            checked={value === true}
            onChange={(e) => onChange(e.currentTarget.checked)}
          />
        );
      case 'number':
        return (
          <NumberInput {...common} value={value} show={String} read={Number} onChange={onChange} />
        );
      case 'money':
        // A money field is an integer RAPPEN count on the wire and a franc amount on screen. The
        // conversion happens once, here at the edge (P11/P2), and never in storage: entering 12.35
        // stores 1235, and a value that cannot be expressed in whole Rappen is not representable.
        return (
          <NumberInput {...common} step="0.01" value={value} show={(n) => (n / 100).toFixed(2)} read={(x) => Math.round(x * 100)} onChange={onChange} />
        );
      case 'date':
        return (
          <DateField {...common} value={typeof value === 'string' && value !== '' ? value : null} onChange={(iso) => onChange(iso)} />
        );
      case 'select':
        // Single-choice: the shared <Select> (a styled combobox), so the open list is the Brass
        // popover and not the OS-painted native menu. An optional value is taken out by a worded line at the end,
        // never by an empty one at the top; a required field offers no way out.
        return (
          <Select
            id={inputId}
            value={typeof value === 'string' ? value : ''}
            onChange={(v) => onChange(v === '' ? null : v)}
            options={[
              ...(def.options ?? []).map((option) => ({ value: option, label: option })),
              ...heldRetired.map((option) => ({ value: option, label: option, hint: retiredWord })),
              ...(def.required ? [] : [{ value: '', label: t('customization.fields.noOption') }]),
            ]}
            disabled={disabled}
            required={def.required}
            ariaLabel={label}
          />
        );
      case 'multiselect':
        return (
          <MultiSelect
            id={inputId}
            values={heldValues}
            onChange={onChange}
            options={[
              ...(def.options ?? []).map((option) => ({ value: option, label: option })),
              ...heldRetired.map((option) => ({ value: option, label: option, hint: retiredWord })),
            ]}
            placeholder={t('customization.fields.noOption')}
            disabled={disabled}
            required={def.required}
            ariaLabel={label}
          />
        );
      default:
        // text, contact_ref, entity_ref: all carry a string id or free text on the wire.
        return (
          <input
            className="field"
            {...common}
            type="text"
            value={typeof value === 'string' ? value : ''}
            onChange={(e) => onChange(e.currentTarget.value === '' ? null : e.currentTarget.value)}
          />
        );
    }
  }

  return (
    <div className="custom-field-row">
      <label className="custom-field-row__label" htmlFor={inputId}>
        {label}
      </label>
      {control()}
      {def.type === 'money' && typeof value === 'number' ? (
        <span className="custom-field-row__hint tabular">{formatMoney(value, currency)}</span>
      ) : null}
    </div>
  );
}
