/**
 * D234 W3, the Wiederkehrend page in layout A: one page at /recurring with Serien and Mandate as tabs, the «Offen»
 * line above the tabs (absent when nothing is open; pressed, it narrows the Serien to the open ones), the monthly
 * total in the head from `recurring_summary` (US-A12.36), and the Serien columns from `recurring.columns`
 * (US-A12.33). Synthetic data; copy read through the catalogue.
 */
import { describe, it, expect } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import Wiederkehrend from './index';
import de from './messages.de-CH.json';

type Canned = Record<string, RestResponse | ((input: Record<string, unknown>) => RestResponse)>;
const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });

function fakeTransport(canned: Canned): Transport {
  return async (action, input) => {
    const entry = canned[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input) : entry;
  };
}

const SCHEDULE = (id: string, name: string, over: Record<string, unknown> = {}) => ({
  id,
  name,
  contactId: 'contact_1',
  contactName: 'Gärtnerei Lindenhof',
  lines: [{ description: name, quantityMilli: 1000, unitPriceMinor: 42000, taxCode: 'UST81' }],
  currency: null,
  notes: null,
  dueDays: 30,
  interval: 'monthly',
  customDays: null,
  anchorDate: '2026-08-01',
  nextRunDate: '2026-12-01',
  endDate: null,
  maxOccurrences: null,
  occurrencesDone: 1,
  autoIssue: false,
  status: 'active',
  billingTiming: 'advance',
  intervalCount: 1,
  pendingChange: null,
  lastOutcome: 'drafted',
  lastError: null,
  ...over,
});

const canned = (over: Canned = {}): Canned => ({
  list_recurring_schedules: ok({
    schedules: [SCHEDULE('rsched_1', 'Gartenpflege'), SCHEDULE('rsched_2', 'Hecke schneiden', { lastOutcome: 'failed', lastError: 'invalid_input' })],
  }),
  retainer_list: ok({ retainers: [], failedRuns: [] }),
  recurring_summary: ok({ totalMinor: 84000, baseCurrency: 'CHF', serienMinor: 84000, mandateMinor: 0, perCustomer: [], otherCurrencies: [], counts: { serien: 2, mandate: 0 }, mandateOmitted: false }),
  list_saved_views: ok({ savedViews: [] }),
  list_contacts: ok({ contacts: [{ id: 'contact_1', name: 'Gärtnerei Lindenhof' }] }),
  vat_codes: ok({ taxCodes: [] }),
  list_items: ok({ items: [] }),
  list_bank_accounts: ok({ bankAccounts: [] }),
  list_exchange_rates: ok({ rates: [] }),
  get_company_profile: ok({ profile: { baseCurrency: 'CHF' } }),
  settings_get: ok({ setting: { value: 'bill' } }),
  ...over,
});

const renderPage = (c: Canned) =>
  render(
    <TillClientProvider client={new TillClient(fakeTransport(c))}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <MemoryRouter>
            <Wiederkehrend />
          </MemoryRouter>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );

const W = de.wiederkehrend;

describe('Wiederkehrend, layout A', () => {
  it('one page with Serien and Mandate as tabs, the monthly total in the head', async () => {
    renderPage(canned());
    expect(await screen.findByRole('heading', { name: W.title })).toBeInTheDocument();
    expect(await screen.findByRole('tab', { name: `${W.tab.serien} 2` })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tab', { name: `${W.tab.mandate} 0` })).toBeInTheDocument();
    expect(await screen.findByText(W.monthly)).toBeInTheDocument();
    expect(screen.getByText(/840\.00/)).toBeInTheDocument();
  });

  it('the «Offen» line counts the failed Serie and, pressed, narrows the list to it', async () => {
    const user = userEvent.setup();
    renderPage(canned());
    const open = await screen.findByRole('button', { name: new RegExp(W.open.replace('{n}', '1')) });
    expect(await screen.findByText('Gartenpflege')).toBeInTheDocument();
    await user.click(open);
    expect(open).toHaveAttribute('aria-pressed', 'true');
    await waitFor(() => expect(screen.queryByText('Gartenpflege')).toBeNull());
    expect(screen.getByText('Hecke schneiden')).toBeInTheDocument();
  });

  it('no «Offen» line when nothing is open', async () => {
    renderPage(canned({ list_recurring_schedules: ok({ schedules: [SCHEDULE('rsched_1', 'Gartenpflege')] }) }));
    await screen.findByText('Gartenpflege');
    expect(screen.queryByRole('button', { name: new RegExp(W.open.replace('{n}', '\\d+')) })).toBeNull();
  });

  it('the Mandate tab mounts the Mandate list', async () => {
    const user = userEvent.setup();
    renderPage(canned());
    await user.click(await screen.findByRole('tab', { name: `${W.tab.mandate} 0` }));
    const panel = await screen.findByRole('tabpanel');
    await waitFor(() => expect(within(panel).queryByText('Gartenpflege')).toBeNull());
  });
});
