/**
 * The independent critic's probes on the number fields of the Serie form (judged at bd56d4bf0), against the real engine and
 * over JSON. Findings: `docs/planning/lane-rulings/form-numbers-critic.md`. Invented data.
 */
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it } from 'vitest';

import { WorkspaceProvider } from '../../app/workspace';
import { I18nProvider } from '../../i18n';
import { CapabilitiesProvider } from '../../lib/CapabilitiesProvider';
import { TillClient, type Transport } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { PrefsProvider } from '../../lib/prefs';
import { resetSettingsCatalogForTests } from '../../lib/settings-index';
import { engineBook, type EngineBook, type Row } from '../Documents/page/draftHarness';
import Recurring from './index';

afterEach(() => {
  cleanup();
  resetSettingsCatalogForTests();
  localStorage.clear();
  sessionStorage.clear();
});

const WORDS = 'Das ist keine ganze Zahl. Schreibe zum Beispiel 12.';
const LINE: Row = { description: 'Montage', quantityMilli: 3000, unitPriceMinor: 1000, taxCode: 'UST81', discount: { percentBp: 1000 } };
type Stored = Row & { lines: Row[]; nextOnly?: Row[]; pendingChange?: { lines?: Row[] } & Row };
const stored = (book: EngineBook) => (book.must('list_recurring_schedules').schedules as Row[])[0] as Stored;
const serie = (book: EngineBook, lines: Row[] = [LINE], more: Row = {}) =>
  book.must('create_recurring_schedule', { interval: 'monthly', anchorDate: '2099-01-01', contactId: book.contactId, name: 'Wartung', lines, ...more }).schedule as Row & { lines: Row[] };
/** As over HTTP: what JSON does not carry does not arrive. */
const overWire = (book: EngineBook): Transport => (verb, input) => book.transport(verb, JSON.parse(JSON.stringify(input)) as Row);
const show = (book: EngineBook) =>
  render(
    <TillClientProvider client={new TillClient(overWire(book))}>
      <I18nProvider>
        <WorkspaceProvider initialId={book.workspaceId}>
          <CapabilitiesProvider>
            <PrefsProvider>
              <MemoryRouter initialEntries={['/recurring']}><Recurring /></MemoryRouter>
            </PrefsProvider>
          </CapabilitiesProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
const openForm = async (book: EngineBook) => {
  show(book);
  await userEvent.click(await screen.findByText('Wartung'));
  await userEvent.click(await screen.findByRole('button', { name: /Bearbeiten/ }));
};
const save = async () => {
  await userEvent.click(await screen.findByRole('button', { name: /^(Speichern|Serie speichern|Sichern)/ }));
  await new Promise((go) => setTimeout(go, 150));
};
const type = async (field: HTMLElement, text: string) => {
  await userEvent.clear(field);
  if (text !== '') await userEvent.type(field, text);
};
const calls = (book: EngineBook) => book.count('update_recurring_schedule');
const alerts = () => screen.queryAllByRole('alert').map((a) => a.textContent);

const on = (book: EngineBook, ...groups: ('contract' | 'change' | 'prebill')[]) => {
  if (groups.includes('contract')) book.must('prefs_set', { key: 'recurring.form_contract', value: 'on' });
  if (groups.includes('change')) book.must('prefs_set', { key: 'recurring.form_change', value: 'on' });
  if (groups.includes('prebill')) book.must('settings_set', { key: 'recurring.prebill', value: 'on' });
};

it.each([['noticeDays', 'Kündigungsfrist', 90], ['renewalMonths', 'Verlängert sich', 12]])('%s in the group «Vertrag»: refused at its field once, corrected and stored', async (key, label, was) => {
  const book = engineBook();
  on(book, 'contract', 'change');
  serie(book, [LINE], { [key]: was });
  await openForm(book);
  const field = await screen.findByLabelText(new RegExp(label));
  await type(field, `${was} x`);
  await save();
  expect(calls(book)).toBe(0);
  expect(alerts()).toEqual([WORDS]);
  expect(field).toHaveAccessibleDescription(WORDS);
  await type(field, '6');
  await save();
  expect(stored(book)).toMatchObject({ [key]: 6 });
});

it('the groups off: stored terms are neither checked nor sent, and the rest saves', async () => {
  const book = engineBook();
  on(book, 'prebill');
  serie(book, [LINE], { noticeDays: 90, renewalMonths: 12, prebillPeriods: 3, dueDays: 31 });
  book.must('settings_set', { key: 'recurring.prebill', value: 'off' });
  await openForm(book);
  await type(screen.getByDisplayValue('31'), '30');
  await save();
  expect(alerts()).toEqual([]);
  expect(stored(book)).toMatchObject({ noticeDays: 90, renewalMonths: 12, prebillPeriods: 3, dueDays: 30 });
});

it('the days of an own rhythm: refused at the field, and hidden with another rhythm they hold up nothing', async () => {
  const book = engineBook();
  serie(book, [LINE], { interval: 'custom', customDays: 45 });
  await openForm(book);
  await type(screen.getByDisplayValue('45'), '45 Tage');
  await save();
  expect(calls(book)).toBe(0);
  expect(alerts()).toEqual([WORDS]);
  await userEvent.click(screen.getByRole('combobox', { name: /Rhythmus|Intervall/ }));
  await userEvent.click(await screen.findByRole('option', { name: 'Monatlich' }));
  await save();
  expect(alerts()).toEqual([]);
  expect(stored(book)).toMatchObject({ interval: 'monthly' });
});

it('the introductory price: its periods are refused at their field, then stored', async () => {
  const book = engineBook();
  on(book, 'change');
  serie(book);
  await openForm(book);
  const field = await screen.findByLabelText('Einführungspreis für Rechnungen');
  await type(field, '3 x');
  await save();
  expect(calls(book)).toBe(0);
  expect(alerts()).toEqual([WORDS]);
  await type(field, ' 3 ');
  await type(screen.getByDisplayValue('10.00'), '5.00');
  await save();
  expect(alerts()).toEqual([]);
  expect(stored(book).lines[0]).toMatchObject({ unitPriceMinor: 500 });
  expect(stored(book).pendingChange).toBeTruthy();
});

it('the percent of the index: what cannot be read is refused with a sentence, and the stored one stays', async () => {
  const book = engineBook();
  on(book, 'change');
  const made = serie(book);
  book.must('update_recurring_schedule', { scheduleId: made.id, patch: { indexation: 'percent', indexDate: '2099-06-01', indexPercentBp: 250 } });
  await openForm(book);
  await type(await screen.findByDisplayValue('2.50'), '3 x');
  await save();
  expect(alerts()).toHaveLength(1);
  expect(stored(book).indexation).toMatchObject({ percentBp: 250 });
});

it.each([' 14 ', '0', '014'])('payment days «%s», stored before, are stored still', async (typed) => {
  const book = engineBook();
  serie(book, [LINE], { dueDays: 31 });
  await openForm(book);
  await type(screen.getByDisplayValue('31'), typed);
  await save();
  expect(alerts()).toEqual([]);
  expect(stored(book).dueDays).toBe(Number(typed));
});

it.each(['dueDays', 'maxOccurrences'])('F-3: %s that holds only a space is empty, not 0', async (key) => {
  const book = engineBook();
  serie(book, [LINE], { [key]: 31 });
  await openForm(book);
  await type(screen.getByDisplayValue('31'), ' ');
  await save();
  expect(alerts()).toEqual([]);
  expect(calls(book)).toBe(1);
  expect(stored(book)[key] ?? null).toBeNull();
});

it('R-4: a new Serie opened after a refusal marks no field', async () => {
  const book = engineBook();
  on(book, 'contract');
  serie(book, [LINE], { noticeDays: 90 });
  await openForm(book);
  await type(await screen.findByLabelText(/Kündigungsfrist/), 'x');
  await save();
  await userEvent.click(screen.getByRole('button', { name: 'Abbrechen' }));
  await userEvent.click((await screen.findAllByRole('button', { name: /Neue Serie|Neue wiederkehrende|Serie anlegen/ }))[0] as HTMLElement);
  expect(await screen.findByLabelText(/Kündigungsfrist/)).toBeValid();
});

it('F-4: a form closed with a refusal opens again without a marked field', async () => {
  const book = engineBook();
  on(book, 'contract');
  serie(book, [LINE], { noticeDays: 90 });
  await openForm(book);
  await type(await screen.findByLabelText(/Kündigungsfrist/), 'x');
  await save();
  await userEvent.click(screen.getByRole('button', { name: 'Abbrechen' }));
  await userEvent.click(await screen.findByRole('button', { name: /Bearbeiten/ }));
  expect(await screen.findByDisplayValue('90')).toBeValid();
});

it.each([['maxOccurrences', /Rechnungen|Anzahl/], ['dueDays', /Zahlbar innert/]])('a new Serie: %s is refused at its field and nothing is created', async (_key, label) => {
  const book = engineBook();
  show(book);
  await userEvent.click((await screen.findAllByRole('button', { name: /Neue Serie|Neue wiederkehrende|Serie anlegen/ }))[0] as HTMLElement);
  await userEvent.click(await screen.findByRole('combobox', { name: 'Kunde' }));
  await userEvent.click(await screen.findByRole('option', { name: 'Muster AG' }));
  const price = document.querySelectorAll<HTMLInputElement>('.recurring__lineRow input[inputmode="decimal"]')[1] as HTMLElement;
  await type(price, '10.00');
  const field = screen.getAllByLabelText(label)[0] as HTMLElement;
  await type(field, '12 x');
  await save();
  expect(book.count('create_recurring_schedule')).toBe(0);
  expect(alerts()).toEqual([WORDS]);
  expect(field).toHaveAccessibleDescription(WORDS);
});
