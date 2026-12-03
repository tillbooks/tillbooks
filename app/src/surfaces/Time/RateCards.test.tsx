/**
 * The Tarife on the settings screen (UI pass 25.11.2026, pick A moved them off `/time`): the register stays readable
 * for `read_master_data`, the form follows `manage_master_data`, never shown-then-rejected. Synthetic data only.
 */
import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { CapabilitiesProvider } from '../../lib/CapabilitiesProvider';
import { RateCards } from './RateCards';
import de from './messages.de-CH.json';

type Canned = Record<string, RestResponse>;
const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });
const whoamiWith = (capabilities: string[]): RestResponse =>
  ok({ actor: 'studio', role: null, isMember: true, provisioned: true, memberId: 'm1', userId: 'studio', capabilities });
const CARD = { id: 'rc_1', scope: 'default', scopeRef: null, rateMinor: 15000, currency: 'CHF', validFrom: '2026-01-01', validTo: null };

function transport(canned: Canned): Transport {
  return async (action) => canned[action] ?? { status: 404, body: { ok: false, error: 'unknown_action' } };
}

function renderRates(capabilities: string[]) {
  const canned: Canned = {
    whoami: whoamiWith(capabilities),
    rate_card_list: ok({ rateCards: [CARD] }),
    project_list: ok({ projects: [] }),
    list_items: ok({ items: [] }),
    list_contacts: ok({ contacts: [] }),
    list_members: ok({ members: [] }),
    settings_list: ok({ settings: [] }),
    forms_get: ok({ form: { groups: [] } }),
  };
  render(
    <TillClientProvider client={new TillClient(transport(canned))}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <CapabilitiesProvider>
            <MemoryRouter>
              <RateCards />
            </MemoryRouter>
          </CapabilitiesProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
}

describe('Tarife on the settings screen', () => {
  it('a read-only holder reads the register and gets no form', async () => {
    renderRates(['read_master_data']);
    expect(await screen.findByText("CHF 150.00")).toBeInTheDocument();
    expect(screen.getByText(de.time.rates.title)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: de.time.rates.add })).not.toBeInTheDocument();
  });

  it('manage_master_data gets the form to add a card', async () => {
    renderRates(['read_master_data', 'manage_master_data']);
    expect(await screen.findByRole('button', { name: de.time.rates.add })).toBeInTheDocument();
  });
});
