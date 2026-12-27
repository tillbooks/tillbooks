/** What stands beside «Ignorieren» in the list of events, whatever a person took off. Invented names and amounts. */
import { expect, it } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

import { WorkspaceProvider } from '../../app/workspace';
import { I18nProvider } from '../../i18n';
import { TillClient } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { PrefsProvider, PrefsStore } from '../../lib/prefs';
import { installMemoryStorage } from '../../lib/test-support';
import { EventTable, type ReviewRow } from './Settlements';

installMemoryStorage();

const ROW: ReviewRow = {
  eventId: 'K-2', kind: 'sale', day: '2037-05-04', outsidePeriod: false, amountMinor: 108_10, netMinor: 100_00, vatMinor: 8_10,
  counterparty: { email: null, name: 'Musterladen AG', masked: false, document: null, chargeId: null }, test: false, included: true,
  inclusion: { state: 'included', source: 'default', reason: null, actor: null, at: null }, status: 'to_book', reason: null, code: null, sentence: null, entryId: null,
  vatPostedMinor: 0, toggleable: true, includeVia: 'inclusion', derivation: null,
};

it('the payer, the amount and the status stay, the day and the kind go', async () => {
  const prefs = new PrefsStore(null, null, { useCache: false });
  prefs.seed('tables.columns', { 'umsatz.events': { on: [], off: ['day', 'kind', 'who', 'vat', 'amount', 'status'] } });
  render(
    <MemoryRouter>
      <TillClientProvider client={new TillClient(async () => ({ status: 200, body: { ok: true } }))}>
        <WorkspaceProvider initialId="ws_a">
          <PrefsProvider store={prefs}>
            <I18nProvider initialLocale="de-CH">
              <EventTable rows={[ROW]} processor="Zahlmuster" caption="Ereignisse" width={1100} cap={10} onToggle={() => undefined} sameAsBooked={new Set()} sameIdOther={new Set(['K-2'])} />
            </I18nProvider>
          </PrefsProvider>
        </WorkspaceProvider>
      </TillClientProvider>
    </MemoryRouter>,
  );
  const table = await screen.findByRole('table');
  expect([...table.querySelectorAll('thead th[data-col-key]')].map((th) => (th as HTMLElement).dataset.colKey).slice(0, 3)).toEqual(['who', 'amount', 'status']);
  expect(within(table).getByText('Musterladen AG')).toBeInTheDocument();
  expect(table).toHaveTextContent('108.10');
  expect(within(table).getByText('Gleiche ID, andere Zahlen')).toBeInTheDocument();
});
