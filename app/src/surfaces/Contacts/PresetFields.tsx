/**
 * C00 US-C00.40: the five values a template for new customers fills in, drawn once for the new contact's form and for the
 * page that keeps the templates (owner's pick of 24.12.2026, «Field in the form»).
 */
import type { ReactElement, ReactNode } from 'react';

import { Field } from '../../components/Field';
import { Select } from '../../components/Select';
import { TermsField } from '../../components/TermsField';
import { useT } from '../../i18n';
import type { PaymentTermsRule } from '../../lib/paymentTerms';
import { CONTACT_KINDS, CURRENCIES, type ContactKind } from './model';

/** Mirrors `CONTACT_LANGS` in the engine (`src/core/sales/contact.ts`). */
export const CONTACT_LANGS = ['de-CH', 'fr-CH', 'it-CH', 'en'] as const;

export interface Presets {
  kind: ContactKind;
  currency: string;
  days: string;
  rule: PaymentTermsRule;
  lang: string;
  segments: readonly string[];
}
export type Preset = 'kind' | 'currency' | 'terms' | 'lang' | 'segment';

const SEP = ', ';

export function PresetFields({
  values,
  segments,
  onChange,
  only,
  mark = () => undefined,
  hint = () => undefined,
  termsPlaceholder,
  termsInfo,
  termsError,
  mayBeEmpty = false,
  disabled = false,
}: {
  values: Presets;
  /** The segments the book uses already. */
  segments: readonly string[];
  onChange: (field: Preset, to: Partial<Presets>) => void;
  /** The fields to show; all of them without it. */
  only?: readonly Preset[];
  /** What stands beside a field's name: where its value comes from. */
  mark?: (field: Preset) => ReactElement | undefined;
  /** The line under a field: what somebody else put there meanwhile. */
  hint?: (field: Preset) => ReactNode;
  termsPlaceholder?: string;
  termsInfo?: ReactNode;
  termsError?: ReactNode;
  /** A template may say nothing about the currency; a contact always has one. */
  mayBeEmpty?: boolean;
  disabled?: boolean;
}) {
  const t = useT();
  const currency = t(mayBeEmpty || only === undefined ? 'contactTemplates.currency' : 'contact.defaultCurrency');
  const shows = (field: Preset) => only === undefined || only.includes(field);
  const own = values.segments.join(SEP);
  // The segments the book uses, the contact's own among them; a new one is made on the contact, not here (the picked page).
  const listed = [{ value: '', label: t('contact.segmentNone') }, ...(own === '' || segments.includes(own) ? segments : [own, ...segments]).map((s) => ({ value: s, label: s }))];
  // All five stand as the picked page draws them; a form that shows only some keeps its own line.
  const five = only === undefined;
  return (
    <div className={`form-line ct-presets${five ? ' ct-presets--five' : ''}`}>
      <Field size="code" className="ct-preset-half" label={t('contact.kindLabel')} mark={mark('kind')} hint={hint('kind')}>
        <Select value={values.kind} onChange={(kind) => onChange('kind', { kind: kind as ContactKind })} options={CONTACT_KINDS.map((k) => ({ value: k, label: t(`contact.kind.${k}`) }))} ariaLabel={t('contact.kindLabel')} disabled={disabled} />
      </Field>
      <Field size="code" className="ct-preset-half" label={currency} mark={mark('currency')} hint={hint('currency')}>
        <Select value={values.currency} onChange={(currency) => onChange('currency', { currency })} options={[...(mayBeEmpty ? [{ value: '', label: '–' }] : []), ...CURRENCIES.map((code) => ({ value: code, label: code }))]} ariaLabel={currency} disabled={disabled} />
      </Field>
      <Field size="short" className="ct-preset-terms" label={t('contact.paymentTerms')} mark={mark('terms')} info={termsInfo} hint={hint('terms')} error={termsError}>
        <TermsField ariaLabel={t('contact.paymentTerms')} days={values.days} rule={values.rule} placeholder={termsPlaceholder} onChange={(days, rule) => onChange('terms', { days, rule })} disabled={disabled} />
      </Field>
      {shows('lang') && (
        <Field size="code" className="ct-preset-half" label={t('contact.lang')} mark={mark('lang')}>
          {/* A contact without a language of its own gets German papers (`customerLocale`), so that is what stands here. */}
          <Select value={values.lang === '' ? 'de-CH' : values.lang} onChange={(lang) => onChange('lang', { lang })} options={CONTACT_LANGS.map((l) => ({ value: l, label: t(`contact.langs.${l}`) }))} ariaLabel={t('contact.lang')} disabled={disabled} />
        </Field>
      )}
      {shows('segment') && (
        <Field size="code" className="ct-preset-half" label={t('contact.segment')} mark={mark('segment')}>
          <Select value={own} onChange={(to) => onChange('segment', { segments: to === '' ? [] : to === own ? values.segments : [to] })} options={listed} ariaLabel={t('contact.segment')} disabled={disabled} />
        </Field>
      )}
    </div>
  );
}
