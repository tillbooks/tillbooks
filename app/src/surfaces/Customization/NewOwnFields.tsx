/**
 * THE OWN FIELDS OF A RECORD THAT IS BEING CREATED (US-G00.10), for any create form.
 *
 *   const own = useNewOwnFields(workspaceId, 'contact', kept);
 *   ... the name field ... {own.belowName} ... the rest of the form ... {own.group}
 *   if (!own.ready()) return;                          // what cannot be read, or lacks under `stop`, says so at its field
 *   client.call('create_contact', { ..., ...own.send() });
 *   if (own.refused(error)) return;                    // the engine's refusal of an own field stands at that field
 *
 * `customization.field_place` says which are asked: `later` only the compulsory ones, right below the name; `group` all
 * of them at the end. Only what somebody touched is sent, so the engine's own start value stands for the rest.
 */
import { useState, type ReactNode } from 'react';

import { useI18n } from '../../i18n';
import { useCan, editCapabilityForKind, type EntityKind } from '../../lib/capabilities';
import type { Err } from '../../lib/client';
import type { KeptForm } from '../../lib/useKeptForm';
import { useKept } from '../../lib/useKeptForm';
import { useSetting } from '../../lib/useSetting';
import { formatPrefsNow } from '../../i18n';
import { DateField } from '../../components/DateField';
import { Field, type FieldProps } from '../../components/Field';
import { MultiSelect, Select } from '../../components/Select';
import { AlertGlyph } from '../../components/states/glyphs';
import { labelFor, type FieldDefDto } from './CustomFieldRow';
import { choicesOf, useOwnDefs, useRefContacts } from './ownFieldParts';
import { isEmptyValue, isTyped, lacksValue, readTyped, valueText } from './ownFieldValue';
import './ownRecord.css';

export interface NewOwnFields {
  /** Right below the name of the record. */
  belowName: ReactNode;
  /** At the end of the form. */
  group: ReactNode;
  /** May the form be sent? When not, the fields say why; the caller moves the focus to the first of them. */
  ready: () => boolean;
  /** What goes with the creation. */
  send: () => { customFields?: Record<string, unknown> };
  /** Did the engine refuse an own field that stands here? Then it is said there. */
  refused: (error: Err) => boolean;
}

/** How a form holds a field: the text as typed, a tick, the chosen ones. Absent: nobody touched it. */
type Held = Record<string, string | boolean | string[]>;

const SIZES: Readonly<Record<string, FieldProps['size']>> = { date: 'date', number: 'amount', money: 'amount' };

export function useNewOwnFields(workspaceId: string | null, kind: EntityKind, kept: KeptForm, size: FieldProps['size'] = 'name', on = true): NewOwnFields {
  const { t, locale } = useI18n();
  const mayWrite = useCan(editCapabilityForKind(kind));
  const live = useOwnDefs(on && mayWrite ? workspaceId : null, kind);
  const contacts = useRefContacts(workspaceId, live);
  const place = useSetting(on ? workspaceId : null, 'customization.field_place');
  const missing = useSetting(on ? workspaceId : null, 'customization.required_missing');
  const [held, setHeld] = useKept<Held>(kept, 'customFields', {});
  const [errors, setErrors] = useState<Record<string, string>>({});

  const inGroup = place === 'group';
  // What was typed into a field shows and is sent, also when the setting stopped asking for it meanwhile.
  const defs = (live ?? []).filter((d) => inGroup || d.required || held[d.key] !== undefined);
  const format = formatPrefsNow().dateFormat;

  const enter = (def: FieldDefDto, value: string | boolean | string[]) => {
    setHeld((was) => ({ ...was, [def.key]: value }));
    if (errors[def.key] !== undefined) setErrors(({ [def.key]: _gone, ...rest }) => rest);
  };
  const textOf = (def: FieldDefDto): string => {
    const typed = held[def.key];
    return typeof typed === 'string' ? typed : valueText(def, def.defaultValue);
  };
  const read = (def: FieldDefDto): { value: unknown } | { error: string } => {
    const typed = held[def.key];
    if (typed === undefined) return { value: def.defaultValue };
    return typeof typed === 'string' && isTyped(def.type) ? readTyped(t, def, typed, format) : { value: isEmptyValue(typed) ? null : typed };
  };

  const ready = () => {
    const wrong: Record<string, string> = {};
    for (const def of defs) {
      const is = read(def);
      if ('error' in is) wrong[def.key] = is.error;
      else if (missing === 'stop' && lacksValue(def, is.value)) wrong[def.key] = t('customization.record.fill');
    }
    setErrors(wrong);
    return Object.keys(wrong).length === 0;
  };

  const send = () => {
    const customFields: Record<string, unknown> = {};
    for (const def of defs) {
      const is = read(def);
      if (held[def.key] !== undefined && 'value' in is) customFields[def.key] = is.value;
    }
    return Object.keys(customFields).length === 0 ? {} : { customFields };
  };

  const refused = (error: Err) => {
    const named = error.error === 'own_fields_missing' ? ((error.fields as { key: string }[] | undefined) ?? []).map((f) => f.key) : typeof error.fieldKey === 'string' ? [error.fieldKey] : [];
    const here = named.filter((key) => defs.some((d) => d.key === key));
    if (here.length === 0) return false;
    const why = error.error === 'own_fields_missing' ? t('customization.record.fill') : t(error.error === 'value_too_large' ? 'customization.error.value_too_large' : 'customization.error.invalid_value');
    setErrors(Object.fromEntries(here.map((key) => [key, why])));
    return true;
  };

  function control(def: FieldDefDto, name: string) {
    if (def.type === 'select' || (def.type === 'contact_ref' && contacts.options !== null)) {
      const value = textOf(def);
      const options = choicesOf(def, value, contacts, { none: t('customization.fields.noOption'), retired: t('customization.fields.retiredOption') });
      return <Select value={value} options={options} placeholder={t('customization.record.choose')} noActiveWhileEmpty required={def.required} ariaLabel={name} onChange={(v) => enter(def, v)} />;
    }
    if (def.type === 'multiselect') {
      const typed = held[def.key] ?? def.defaultValue;
      const values = Array.isArray(typed) ? (typed as string[]) : [];
      const options = choicesOf(def, values, contacts, { none: '', retired: t('customization.fields.retiredOption') });
      return <MultiSelect values={values} options={options} placeholder={t('customization.record.choose')} required={def.required} ariaLabel={name} onChange={(v) => enter(def, v)} />;
    }
    const text = textOf(def);
    if (def.type === 'date') {
      const day = readTyped(t, def, text, format);
      return (
        <DateField
          value={'value' in day ? (day.value as string | null) : null}
          onChange={() => undefined}
          required={def.required}
          typed={{ text, name: `own:${def.key}`, onText: (v) => enter(def, v), onFocus: () => undefined, onBlur: () => undefined, onDone: () => undefined, onBack: undefined }}
        />
      );
    }
    const digits = def.type === 'number' || def.type === 'money';
    return <input className={digits ? 'field t-num' : 'field'} {...(digits ? { inputMode: 'decimal' as const } : {})} autoComplete="off" value={text} aria-required={def.required || undefined} onChange={(e) => enter(def, e.target.value)} />;
  }

  const fields = defs.map((def) => {
    const name = labelFor(def, locale);
    if (def.type === 'bool')
      return (
        <label className="own-new__tick" key={def.fieldDefId}>
          <input type="checkbox" checked={(held[def.key] ?? def.defaultValue) === true} onChange={(e) => enter(def, e.target.checked)} />
          <span>{name}</span>
        </label>
      );
    const error = errors[def.key];
    return (
      <Field
        key={def.fieldDefId}
        size={SIZES[def.type] ?? size}
        label={
          <>
            {name}
            {def.required && <span className="own-new__need"> {t('customization.record.required')}</span>}
          </>
        }
        error={
          error === undefined ? undefined : (
            <>
              <AlertGlyph size={16} aria-hidden="true" />
              {error}
            </>
          )
        }
      >
        {control(def, name)}
      </Field>
    );
  });

  const none = fields.length === 0;
  return {
    belowName: none || inGroup ? null : <>{fields}</>,
    group:
      none || !inGroup ? null : (
        <>
          <h3 className="form-section-title">{t('customization.fields.title')}</h3>
          {fields}
        </>
      ),
    ready,
    send,
    refused,
  };
}
