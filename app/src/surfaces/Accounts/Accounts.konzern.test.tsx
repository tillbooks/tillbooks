/**
 * A46 K2 (US-A46.84, US-A46.22): the Kontenplan names a Konzernkonto as a state of its row, and only there. A book
 * outside a group carries no flag, so its chart shows no group word (D278: the default is today's chart).
 */
import { describe, it, expect } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import Accounts from './index';
import listAccountsFixture from './list-accounts.fixture.json';

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });

function renderWith(accounts: unknown[], onAction?: (action: string) => void) {
  const canned: Record<string, RestResponse> = {
    list_accounts: ok({ accounts }),
    list_cost_centers: ok({ costCenters: [] }),
    vat_codes: ok({ taxCodes: [] }),
  };
  const transport: Transport = async (action) => {
    onAction?.(action);
    return canned[action] ?? { status: 404, body: { ok: false, error: 'unknown_action' } };
  };
  return render(
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <MemoryRouter>
            <Accounts />
          </MemoryRouter>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
}

describe('Kontenplan, the Konzernkonto state (A46 K2)', () => {
  it('names a flagged account Konzernkonto on its own row', async () => {
    const accounts = listAccountsFixture.accounts.map((a) => (a.number === '1020' ? { ...a, icAccount: true } : a));
    renderWith(accounts);
    const marks = await screen.findAllByText('Konzernkonto');
    expect(marks).toHaveLength(1);
    expect(marks[0]?.closest('tr')?.textContent).toContain('1020');
  });

  it('shows no group word on a chart without a flag', async () => {
    let accountReads = 0;
    renderWith(listAccountsFixture.accounts, (action) => {
      if (action === 'list_accounts') accountReads += 1;
    });
    await screen.findAllByText('1020');
    await waitFor(() => expect(document.querySelectorAll('[aria-busy="true"]')).toHaveLength(0));
    // The absence below is only meaningful once the chart was really read.
    expect(accountReads).toBeGreaterThan(0);
    expect(screen.queryByText('Konzernkonto')).toBeNull();
  });
});
