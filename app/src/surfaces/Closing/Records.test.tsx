/** Which columns of a closing list a person may take off. Every name and amount is invented. */
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

import { WorkspaceProvider } from '../../app/workspace';
import { I18nProvider } from '../../i18n';
import { TillClient } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { PrefsProvider, PrefsStore } from '../../lib/prefs';
import { installMemoryStorage } from '../../lib/test-support';
import { TableGear } from '../../components/TableList';
import { Records, type RecordColumn } from './Records';

installMemoryStorage();
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

interface Row { id: string; day: string; party: string; note: string; booking: string; minor: number }
const ROWS: Row[] = [{ id: 'r1', day: '2037-11-20', party: 'Musterladen AG', note: 'Dauerauftrag', booking: '6500 an 1020', minor: 42_42 }];
const COLUMNS: RecordColumn<Row>[] = [
  { key: 'date', label: 'Datum', kind: 'date', spare: true, value: (r) => r.day, render: (r) => r.day },
  { key: 'party', label: 'Partei', kind: 'text', value: (r) => r.party, render: (r) => r.party },
  { key: 'text', label: 'Text', kind: 'text', fill: true, under: true, spare: true, value: (r) => r.note, render: (r) => r.note },
  { key: 'booking', label: 'Buchung', kind: 'text', under: true, value: (r) => r.booking, render: (r) => r.booking },
  { key: 'amount', label: 'Betrag', kind: 'amount', numeric: true, value: (r) => ({ minor: r.minor, currency: 'CHF' }), render: () => '42.42' },
];

const show = (columns: RecordColumn<Row>[], off: string[]) => {
  const prefs = new PrefsStore(null, null, { useCache: false });
  prefs.seed('tables.columns', { 'test-records': { on: [], off } });
  render(
    <MemoryRouter><TillClientProvider client={new TillClient(async () => ({ status: 200, body: { ok: true } }))}>
      <WorkspaceProvider initialId="ws_a">
        <PrefsProvider store={prefs}>
          <I18nProvider initialLocale="de-CH">
            <TableGear />
            <Records<Row> id="test-records" caption="Zeilen" rows={ROWS} rowKey={(r) => r.id} columns={columns} act={{ label: 'Aktion', render: () => <button type="button">Buchen</button> }} />
          </I18nProvider>
        </PrefsProvider>
      </WorkspaceProvider>
    </TillClientProvider></MemoryRouter>,
  );
};

it('the gear offers a list with a spare column, and leaves out one where every column stays', async () => {
  const offered = async () => {
    await screen.findByRole('table');
    fireEvent.click(screen.getByRole('button', { name: 'Ansicht anpassen' }));
    return screen.queryAllByRole('checkbox').map((x) => x.textContent?.trim());
  };
  show(COLUMNS.filter((c) => c.spare !== true), []);
  expect(await offered()).toEqual([]);
  cleanup();
  show(COLUMNS, []);
  expect(await offered()).toEqual(['Datum', 'Partei', 'Text', 'Buchung', 'Betrag']);
});

it.each([1200, 700])('in %i px a stored choice takes off what is named spare, never what an act books', async (room) => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(room);
  show(COLUMNS, COLUMNS.map((c) => c.key));
  const row = within(await screen.findByRole('table')).getByRole('button', { name: 'Buchen' }).closest('tr') as HTMLElement;
  for (const word of ['Musterladen AG', '6500 an 1020', '42.42']) expect(row).toHaveTextContent(word);
  for (const word of ['2037-11-20', 'Dauerauftrag']) expect(row).not.toHaveTextContent(word);
});
