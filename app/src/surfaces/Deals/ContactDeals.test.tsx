/**
 * D235 W3 (C01 US-C01.14): the contact page's deal panel reads the contact's deals and its derived sales state,
 * and shows nothing for a contact without either. Synthetic data only.
 */
import { describe, it, expect } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { ContactDeals } from './ContactDeals';
import de from './messages.de-CH.json';

const asked: Record<string, unknown>[] = [];
const mount = (body: Record<string, unknown>) => {
  const transport: Transport = async (_action, input): Promise<RestResponse> => {
    asked.push(input ?? {});
    return { status: 200, body: { ok: true, ...body } };
  };
  return render(
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider>
        <MemoryRouter>
          <ContactDeals workspaceId="ws_test" contactId="contact_1" />
        </MemoryRouter>
      </I18nProvider>
    </TillClientProvider>,
  );
};

describe('ContactDeals', () => {
  it('lists the contact deals and says Kunde seit from the first issued invoice', async () => {
    mount({
      stages: [{ id: 'st_lead', name: 'Lead' }],
      deals: [{ id: 'deal_1', title: 'Ladenbau Thun', status: 'open', stageId: 'st_lead', valueMinor: 120000, currency: 'CHF' }],
      contactLifecycle: { state: 'customer', since: '2025-03-04' },
    });
    expect(await screen.findByText('Ladenbau Thun')).toBeInTheDocument();
    expect(screen.getByText(de.deals.contact.customerSince.replace('{since}', '03.2025'))).toBeInTheDocument();
    expect(asked.at(-1)).toMatchObject({ contactId: 'contact_1', includeClosed: true });
  });

  it('says Interessent for a contact with an open deal and no invoice', async () => {
    mount({ stages: [], deals: [{ id: 'deal_1', title: 'Messestand', status: 'open', stageId: 'x', valueMinor: 1000, currency: 'CHF' }], contactLifecycle: { state: 'prospect' } });
    expect(await screen.findByText(de.deals.contact.prospect)).toBeInTheDocument();
  });

  it('shows nothing without deals and without a state', async () => {
    const { container } = mount({ stages: [], deals: [], contactLifecycle: null });
    await waitFor(() => expect(asked.length).toBeGreaterThan(0));
    expect(container.querySelector('.ct-deals')).toBeNull();
  });
});
