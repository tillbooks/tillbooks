/**
 * D243 R01 ka-use-register-cash (the Kassen on the Bankkonten screen) and the Kasse shell's tab in the URL, so a
 * Pendenz's deep link opens the tab it names. Synthetic data only ("Markt Bärenplatz").
 */
import { describe, it, expect } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type Transport, type RestResponse } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { CapabilitiesContext, ALLOW_ALL, type Capabilities } from '../../lib/capabilities';
import { recordedOk } from '../../lib/test-support';
import { WorkspaceProvider } from '../../app/workspace';
import { KassenOnBank } from './KassenOnBank';
import { Kasse } from './Kasse';

const okBody = (body: Record<string, unknown>): RestResponse => ({ status: 200, body: recordedOk({ ok: true, ...body }) });
const REGISTERS = okBody({
  registers: [
    { id: 'default', name: 'Kasse', currency: 'CHF', ledgerAccountNumber: '1000', ledgerAccountName: 'Kassenbestand', isDefault: true, archived: false },
    { id: 'k2', name: 'Markt Bärenplatz', currency: 'CHF', ledgerAccountNumber: '1001', ledgerAccountName: 'Kasse Markt', isDefault: false, archived: false },
    { id: 'k3', name: 'Alt', currency: 'CHF', ledgerAccountNumber: '1002', ledgerAccountName: 'Alt', isDefault: false, archived: true },
  ],
});

function Where() {
  const loc = useLocation();
  return <output data-testid="where">{`${loc.pathname}${loc.search}`}</output>;
}

function renderAt(node: React.ReactNode, route: string, routes: Record<string, RestResponse>, caps: Capabilities = ALLOW_ALL) {
  const calls: string[] = [];
  const transport: Transport = async (action) => {
    calls.push(action);
    return routes[action] ?? { status: 404, body: { ok: false, error: 'unknown_action' } };
  };
  render(
    <MemoryRouter initialEntries={[route]}>
      <TillClientProvider client={new TillClient(transport)}>
        <I18nProvider>
          <WorkspaceProvider initialId="ws_test">
            <CapabilitiesContext.Provider value={caps}>
              <Routes>
                <Route path="*" element={<>{node}<Where /></>} />
              </Routes>
            </CapabilitiesContext.Provider>
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>
    </MemoryRouter>,
  );
  return calls;
}

describe('KassenOnBank (R01 ka-use-register-cash)', () => {
  it('lists each live Kasse with its account and currency, no IBAN, and opens the Kassen tab', async () => {
    renderAt(<KassenOnBank workspaceId="ws_test" />, '/bank-accounts', { list_cash_registers: REGISTERS });
    expect(await screen.findByText('Markt Bärenplatz')).toBeInTheDocument();
    expect(screen.getByText('1000 Kassenbestand')).toBeInTheDocument();
    expect(screen.queryByText('Alt')).not.toBeInTheDocument();
    expect(screen.queryByText(/CH\d{2}/)).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /Kassen öffnen/ }));
    expect(screen.getByTestId('where')).toHaveTextContent('/kasse?tab=kassen');
  });

  it('without cash.read it shows nothing and reads nothing', async () => {
    const caps: Capabilities = { ...ALLOW_ALL, can: (c: string) => c !== 'cash.read' };
    const calls = renderAt(<KassenOnBank workspaceId="ws_test" />, '/bank-accounts', { list_cash_registers: REGISTERS }, caps);
    await waitFor(() => expect(screen.getByTestId('where')).toBeInTheDocument());
    expect(screen.queryByTestId('bank-kassen')).not.toBeInTheDocument();
    expect(calls).not.toContain('list_cash_registers');
  });
});

describe('the Kasse shell keeps its tab in the URL', () => {
  it('a deep link with ?tab=kassensturz opens that tab; choosing another writes it back', async () => {
    renderAt(<Kasse />, '/kasse?tab=kassensturz&registerId=default', {});
    expect(await screen.findByRole('tab', { name: 'Kassensturz' })).toHaveAttribute('aria-selected', 'true');
    await userEvent.click(screen.getByRole('tab', { name: 'Kassenbuch' }));
    expect(screen.getByTestId('where')).toHaveTextContent('tab=kassenbuch');
    expect(screen.getByRole('tab', { name: 'Kassenbuch' })).toHaveAttribute('aria-selected', 'true');
  });

  it('an unknown tab falls back to the Kassenbuch', async () => {
    renderAt(<Kasse />, '/kasse?tab=nope', {});
    expect(await screen.findByRole('tab', { name: 'Kassenbuch' })).toHaveAttribute('aria-selected', 'true');
  });
});
