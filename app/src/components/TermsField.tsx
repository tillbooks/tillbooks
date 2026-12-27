/**
 * The Zahlungsfrist as ONE field in words (owner's pick of 24.12.2026, «One field in words»): a number typed offers the three
 * ways its days are counted (A00 §12), each with the day an invoice of `documentDate` falls due. Empty is no terms of its
 * own, and the caller's `placeholder` says what then holds. The field hands back the days and the rule together, so none
 * stands without the other. What is no number of days stays as typed and is handed back as typed: the form refuses it.
 */
import { useMemo } from 'react';

import { formatDate, useT } from '../i18n';
import { dueDateByRule, termsWords, type PaymentTermsRule } from '../lib/paymentTerms';
import { Combobox, type ComboboxOption } from './AccountCombobox';
import { todayIso } from './DateCalendar';

type Terms = readonly [days: number, rule: PaymentTermsRule];

/** The engine's bound (`PAYMENT_TERMS_MAX_DAYS`). */
const MAX_DAYS = 365;
/** As it is compared: «30Tage», two spaces, a missing comma and «netto» behind it say the same as the words of the list. */
const plain = (text: string): string =>
  text.toLowerCase().replace(/,/g, ' ').replace(/(\d)(?=\p{L})/gu, '$1 ').replace(/\s+/g, ' ').trim().replace(/^(\d+ \p{L}+) (netto|net)$/u, '$1');
/** What the list offers before anything is typed. */
const USUAL: readonly Terms[] = [[0, 'days'], [10, 'days'], [30, 'days'], [30, 'month_end_days'], [30, 'days_month_end']];

export interface TermsFieldProps {
  /** The days as the form keeps them: digits, or '' for none of its own. */
  days: string;
  rule: PaymentTermsRule;
  onChange: (days: string, rule: PaymentTermsRule) => void;
  ariaLabel: string;
  /** What an empty field stands for. */
  placeholder?: string;
  /** The day the due dates in the list are counted from; today without one. */
  documentDate?: string;
  disabled?: boolean;
  id?: string;
  'aria-invalid'?: boolean;
  'aria-describedby'?: string;
}

export function TermsField({ days, rule, onChange, ariaLabel, placeholder, documentDate, ...rest }: TermsFieldProps) {
  const t = useT();
  const day = documentDate ?? todayIso();
  const value = days === '' ? '' : `${days}|${rule}`;
  const { options, optionsFor } = useMemo(() => {
    const option = ([n, r]: Terms, group = 'due'): ComboboxOption => ({ id: `${n}|${r}`, label: termsWords(t, n, r), trailing: formatDate(dueDateByRule(day, n, r)), group });
    const known = /^\d+$/.test(days) && Number(days) <= MAX_DAYS;
    const own: readonly Terms[] = known ? [[Number(days), rule]] : [];
    const listed = [...USUAL, ...own.filter(([n, r]) => !USUAL.some((u) => u[0] === n && u[1] === r))].map((terms) => option(terms));
    // Words that name no term: the usual ones stay, under a line that says what to type (the picked page).
    const usual = USUAL.map((terms) => option(terms, 'hint'));
    return {
      options: known || days === '' ? own.map((terms) => option(terms)) : [{ id: `${days}|${rule}`, label: days }],
      optionsFor: (query: string): ComboboxOption[] => {
        if (query.trim() === '') return listed;
        const typed = plain(query);
        // Words find a term by its beginning: a piece of one («dann») is no answer.
        const beginning = (all: readonly ComboboxOption[]) => all.filter((o) => plain(o.label).startsWith(typed)).map((o) => (plain(o.label) === typed ? { ...o, whole: true } : o));
        const digits = /^\d+/.exec(typed);
        const number = digits === null ? null : ([typed, digits[0], typed.slice(digits[0].length).trim()] as const);
        if (number === null) {
          const named = typed === '' ? [] : beginning([option([0, 'days']), option([0, 'month_end_days'])]);
          return named.length > 0 ? named : usual;
        }
        const n = Number(number[1]);
        if (n > MAX_DAYS) return [];
        // 0 days «dann Monatsende» is the end of the month too, and stands there once.
        const ways: readonly Terms[] = n === 0 ? [[0, 'days'], [0, 'month_end_days']] : [[n, 'days'], [n, 'month_end_days'], [n, 'days_month_end']];
        const ruled = ways.map((terms) => option(terms));
        // A number with words that begin none of its ways: the three ways stay to choose from.
        if (number[2] === '') return ruled.map((o, i) => (i === 0 ? { ...o, whole: true } : o));
        const begun = beginning(ruled);
        return begun.length > 0 ? begun : ruled.map((o) => ({ ...o, group: 'ways' }));
      },
    };
  }, [t, day, days, rule]);
  return (
    <Combobox
      {...rest}
      ariaLabel={ariaLabel}
      inputClassName="field t-num"
      options={options}
      optionsFor={optionsFor}
      groups={[{ key: 'due', label: t('terms.dueFrom', { date: formatDate(day) }) }, { key: 'ways', label: t('terms.dueFrom', { date: formatDate(day) }), passive: true }, { key: 'hint', label: t('terms.aNumber'), passive: true }]}
      caret
      below
      boldCurrent
      value={value}
      placeholder={placeholder}
      onUnknown={(typed) => onChange(typed, rule)}
      noMatchLabel={t('terms.typeANumber')}
      onChange={(id) => {
        const [n, r] = id.split('|');
        onChange(n ?? '', (r as PaymentTermsRule | undefined) ?? 'days');
      }}
    />
  );
}
