/** The number fields of the Serie form, against the real engine and over JSON as in the browser. Invented data. */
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

const FIELDS = [['maxOccurrences', 12], ['dueDays', 31], ['intervalCount', 13]] as const;

it.each(FIELDS)('%s: what is no whole number is refused in its field, the rest of the form stays, and the corrected number is stored', async (key, was) => {
  const book = engineBook();
  serie(book, [LINE], { [key]: was });
  await openForm(book);
  await type(screen.getByDisplayValue('Montage'), 'Montage vor Ort');
  await type(screen.getByDisplayValue(String(was)), `${was} x`);
  await save();
  expect(calls(book)).toBe(0);
  expect(alerts()).toEqual([WORDS]);
  expect(screen.getByDisplayValue(`${was} x`)).toHaveAccessibleDescription(WORDS);
  expect(screen.getByDisplayValue(`${was} x`)).toBeInvalid();
  expect(screen.getByDisplayValue('Montage vor Ort')).toBeInTheDocument();
  await type(screen.getByDisplayValue(`${was} x`), String(was - 1));
  await save();
  expect(alerts()).toEqual([]);
  expect(stored(book)).toMatchObject({ [key]: was - 1, lines: [{ description: 'Montage vor Ort' }] });
});

it('an end after a number of invoices that is emptied on purpose is still taken off', async () => {
  const book = engineBook();
  serie(book, [LINE], { maxOccurrences: 12 });
  await openForm(book);
  await userEvent.clear(screen.getByDisplayValue('12'));
  await save();
  expect(alerts()).toEqual([]);
  expect(stored(book).maxOccurrences ?? null).toBeNull();
});

it('with a change from a date, too, nothing is planned beside a number nobody can read', async () => {
  const book = engineBook();
  serie(book, [LINE], { dueDays: 31 });
  await openForm(book);
  await type(screen.getByLabelText('Gilt ab (optional)'), '01.03.2099');
  await userEvent.tab();
  await type(screen.getByDisplayValue('31'), '30 Tage');
  await save();
  expect(calls(book)).toBe(0);
  expect(alerts()).toEqual([WORDS]);
});
