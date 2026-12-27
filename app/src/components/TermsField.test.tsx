/** The terms as one field in words: what is typed is what is stored, or it is handed back as typed. */
import { useState } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';

import { I18nProvider } from '../i18n';
import type { PaymentTermsRule } from '../lib/paymentTerms';
import { TermsField } from './TermsField';

let stored: [string, PaymentTermsRule];
function Host({ days, rule }: { days: string; rule: PaymentTermsRule }) {
  const [value, setValue] = useState<[string, PaymentTermsRule]>([days, rule]);
  stored = value;
  return <TermsField ariaLabel="Frist" days={value[0]} rule={value[1]} onChange={(d, r) => setValue([d, r])} documentDate="2037-03-10" />;
}
async function type(text: string, key: '{Enter}' | '{Tab}', days = '', rule: PaymentTermsRule = 'days') {
  const page = render(<I18nProvider><Host days={days} rule={rule} /></I18nProvider>);
  const box = screen.getByRole('combobox', { name: 'Frist' });
  // Reached by the keyboard, what stands there is selected and typing replaces it.
  await userEvent.tab();
  await userEvent.keyboard(text === '' ? '{Backspace}' : text);
  await userEvent.keyboard(key);
  const said = (box as HTMLInputElement).value;
  page.unmount();
  return [...stored, said];
}

for (const key of ['{Enter}', '{Tab}'] as const) {
  it(`emptied is no terms of its own, never «sofort» (${key})`, async () => {
    for (const [days, rule] of [['30', 'days'], ['45', 'days_month_end'], ['0', 'days'], ['10', 'days']] as const) expect(await type('', key, days, rule)).toEqual(['', 'days', '']);
  });

  it(`words are read as the term they name (${key})`, async () => {
    for (const [text, days, rule, said] of [
      ['Monatsende', '0', 'month_end_days', 'Monatsende'],
      ['sofort', '0', 'days', 'sofort'],
      ['30', '30', 'days', '30 Tage'],
      ['30Tage', '30', 'days', '30 Tage'],
      ['30  Tage netto', '30', 'days', '30 Tage'],
      ['30 Tage dann Monatsende', '30', 'days_month_end', '30 Tage, dann Monatsende'],
      ['45 Tage ab', '45', 'month_end_days', '45 Tage ab Monatsende'],
    ]) expect(await type(text as string, key, '60'), text).toEqual([days, rule, said]);
  });

  it(`what names no term is handed back as typed (${key})`, async () => {
    for (const text of ['dann', ',', 'Tage', '400', '-30', '2 Monate', '10. des Monats']) expect((await type(text, key, '60'))[0], text).toBe(text);
  });
}

it('a lone space in an empty field is nothing typed', async () => {
  for (const key of ['{Enter}', '{Tab}'] as const) expect((await type(' ', key)).slice(0, 2)).toEqual(['', 'days']);
});

it('opened and left with Enter, the terms stay; an arrow from the emptied field takes the row it names', async () => {
  render(<I18nProvider><Host days="30" rule="days" /></I18nProvider>);
  const box = screen.getByRole('combobox', { name: 'Frist' });
  await userEvent.click(box);
  await userEvent.keyboard('{Enter}');
  expect(stored).toEqual(['30', 'days']);
  await userEvent.click(box);
  await userEvent.clear(box);
  await userEvent.keyboard('{ArrowDown}{Enter}');
  expect(stored).toEqual(['0', 'days']);
});

it('a word that names no term keeps the five usual rows under a line that says what to type; the field has a chevron', async () => {
  const page = render(<I18nProvider><Host days="30" rule="days" /></I18nProvider>);
  await userEvent.tab();
  expect(screen.getByRole('option', { name: /^30 Tage\s*09\.04\.2037/ })).toHaveAttribute('aria-selected', 'true');
  await userEvent.keyboard('bald');
  expect(screen.getByText('Eine Zahl eingeben, zum Beispiel 45')).toBeVisible();
  expect(screen.getAllByRole('option').map((o) => o.textContent?.replace(/\d\d\.\d\d\.\d{4}$/, '').trim())).toEqual(['sofort', '10 Tage', '30 Tage', '30 Tage ab Monatsende', '30 Tage, dann Monatsende']);
  expect(page.container.querySelector('.combobox--caret .combobox__caret')).not.toBeNull();
  // An arrow moves to a row, and Enter then takes it.
  await userEvent.keyboard('{ArrowDown}{ArrowDown}{Enter}');
  expect(stored).toEqual(['10', 'days']);
});
