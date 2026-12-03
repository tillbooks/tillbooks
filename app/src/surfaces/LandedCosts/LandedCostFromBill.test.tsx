/**
 * D236 ek-lc-from-bill: the one icon the bill editor mounts. A posted bill opens the landed-cost form with
 * the bill picked; a draft bill, or a person without `procurement.landed_cost`, sees nothing.
 * Synthetic data only.
 */
import { describe, it, expect } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { CapabilitiesProvider } from '../../lib/CapabilitiesProvider';
import { LandedCostFromBill } from './LandedCostFromBill';
import de from './messages.de-CH.json';

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });

function transportWith(capabilities: string[]): Transport {
  return async (action) =>
    action === 'whoami'
      ? ok({ actor: 'studio', role: null, isMember: true, provisioned: true, memberId: 'm1', userId: 'u1', capabilities })
      : { status: 404, body: { ok: false, error: 'unknown_action' } };
}

function Where() {
  const loc = useLocation();
  return <p data-testid="where">{`${loc.pathname}${loc.search}`}</p>;
}

function mount(status: string, capabilities = ['read_master_data', 'procurement.landed_cost']) {
  return render(
    <TillClientProvider client={new TillClient(transportWith(capabilities))}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <CapabilitiesProvider>
            <MemoryRouter initialEntries={['/bills']}>
              <Routes>
                <Route path="/bills" element={<LandedCostFromBill billId="vb_1" status={status} reference="SP-77" />} />
                <Route path="/landed-costs" element={<Where />} />
              </Routes>
            </MemoryRouter>
          </CapabilitiesProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
}

describe('D236 ek-lc-from-bill', () => {
  it('a posted bill opens the landed-cost form with the bill picked', async () => {
    const user = userEvent.setup();
    mount('posted');
    await user.click(await screen.findByRole('button', { name: new RegExp(de.landedCosts.fromBill.name) }));
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/landed-costs?fromBill=vb_1'));
  });

  it('a draft bill offers nothing', async () => {
    mount('draft');
    // Let the capabilities read settle, so the absence is not just "not loaded yet".
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(screen.queryByRole('button', { name: new RegExp(de.landedCosts.fromBill.name) })).toBeNull();
  });

  it('a person without the landed-cost right sees nothing', async () => {
    mount('posted', ['read_master_data']);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(screen.queryByRole('button', { name: new RegExp(de.landedCosts.fromBill.name) })).toBeNull();
  });
});
