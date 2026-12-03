/**
 * D241 (area 11, row an-use-journal-link): from a journal entry the asset verbs posted, one link to that asset's row
 * in the register (`/assets?asset=<id>`), read from the sub-ledger (`asset_ledger_list { journalEntryId }`). A run's
 * entry over several assets links to the register; an entry no asset verb posted asks nothing. Synthetic fixtures.
 */
import { describe, it, expect } from 'vitest';
import { render, screen, within, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

import { EntryDrawer } from './EntryDrawer';
import { TillClient, type Transport, type RestResponse } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { ALLOW_ALL, CapabilitiesContext } from '../../lib/capabilities';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { recordedOk } from '../../lib/test-support';
import listAccountsFixture from '../Accounts/list-accounts.fixture.json';

const CHART = listAccountsFixture.accounts;
const id = (number: string): string => CHART.find((a) => a.number === number)?.id ?? number;

const entry = (source: string) => ({
  id: 'je_a',
  date: '2026-03-15',
  ref: null,
  description: 'Zugang Lieferwagen',
  status: 'posted',
  source,
  reversesEntryId: null,
  createdAt: '2026-03-15T09:00:00Z',
});

async function open(source: string, items: { assetId: string }[]) {
  const calls: { action: string; input: Record<string, unknown> }[] = [];
  const handlers: Record<string, RestResponse> = {
    list_accounts: { status: 200, body: recordedOk({ ...listAccountsFixture }) },
    vat_codes: { status: 200, body: { ok: true, taxCodes: [] } },
    list_cost_centers: { status: 200, body: { ok: true, costCenters: [] } },
    get_company_profile: { status: 200, body: { ok: true, profile: { baseCurrency: 'CHF' } } },
    list_agent_sessions: { status: 200, body: { ok: true, sessions: [] } },
    files_list_linked: { status: 200, body: { ok: true, files: [] } },
    get_entry: {
      status: 200,
      body: {
        ok: true,
        entry: entry(source),
        lines: [
          { id: 'l1', account: id('1500'), debit: 4200000, credit: null },
          { id: 'l2', account: id('1020'), debit: null, credit: 4200000 },
        ],
      },
    },
    asset_ledger_list: { status: 200, body: { ok: true, items, total: items.length } },
  };
  const transport: Transport = async (action, input) => {
    calls.push({ action, input });
    return handlers[action] ?? { status: 404, body: { ok: false, error: 'unknown_action' } };
  };
  render(
    <TillClientProvider client={new TillClient(transport)}>
      <CapabilitiesContext.Provider value={ALLOW_ALL}>
        <I18nProvider initialLocale="de-CH">
          <WorkspaceProvider initialId="ws_test">
            <MemoryRouter>
              <EntryDrawer mode="view" entryId="je_a" canPost onClose={() => undefined} onWritten={() => undefined} />
            </MemoryRouter>
          </WorkspaceProvider>
        </I18nProvider>
      </CapabilitiesContext.Provider>
    </TillClientProvider>,
  );
  const dialog = await screen.findByRole('dialog');
  return { dialog, calls };
}

describe('D241 an asset entry links to its asset', () => {
  it('an acquisition entry of one asset links to /assets?asset=<id>', async () => {
    const { dialog, calls } = await open('asset_acquisition', [{ assetId: 'as_1' }]);
    const link = await within(dialog).findByRole('link', { name: 'Zur Anlage' });
    expect(link).toHaveAttribute('href', '/assets?asset=as_1');
    expect(calls.find((c) => c.action === 'asset_ledger_list')?.input.journalEntryId).toBe('je_a');
  });

  it('a run entry over several assets links to the register', async () => {
    const { dialog } = await open('asset_depreciation', [{ assetId: 'as_1' }, { assetId: 'as_2' }, { assetId: 'as_1' }]);
    const link = await within(dialog).findByRole('link', { name: '2 Anlagen im Verzeichnis' });
    expect(link).toHaveAttribute('href', '/assets');
  });

  it('an entry no asset verb posted asks the sub-ledger nothing and shows no asset link', async () => {
    const { dialog, calls } = await open('manual', []);
    await within(dialog).findByText('Zugang Lieferwagen');
    await waitFor(() => expect(calls.some((c) => c.action === 'get_entry')).toBe(true));
    expect(calls.some((c) => c.action === 'asset_ledger_list')).toBe(false);
    expect(within(dialog).queryByRole('link', { name: 'Zur Anlage' })).toBeNull();
  });
});
