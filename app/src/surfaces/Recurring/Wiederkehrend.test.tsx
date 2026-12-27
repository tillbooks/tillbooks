/**
 * D234 W3, the Wiederkehrend page in layout A: one page at /recurring with Serien and Mandate as tabs, the «Offen»
 * line above the tabs (absent when nothing is open; pressed, it narrows the Serien to the open ones), the monthly
 * total in the head from `recurring_summary` (US-A12.36), and the Serien columns from `recurring.columns`
 * (US-A12.33). Synthetic data; copy read through the catalogue.
 */
import { describe, it, expect } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { PrefsProvider } from '../../lib/prefs';
import { seededPrefs } from '../Items/testPrefs';
import stockDe from '../StockRepeats/messages.de-CH.json';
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

  it('one head row: search, rare acts and «Neue Serie» of the Serien stand beside the title, and leave with the tab', async () => {
    const user = userEvent.setup();
    renderPage(canned());
    await screen.findByText('Gartenpflege');
    const head = screen.getByRole('heading', { name: W.title }).closest('.surface-header') as HTMLElement;
    for (const name of [de.recurring.search, de.recurring.more, de.recurring.new]) expect(within(head).getByRole('button', { name })).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: de.recurring.new })).toHaveLength(1);
    await user.click(screen.getByRole('tab', { name: `${W.tab.mandate} 0` }));
    await waitFor(() => expect(screen.queryByRole('button', { name: de.recurring.new })).toBeNull());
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

  it('a list that could not be read shows no count, never a 0', async () => {
    const failed: RestResponse = { status: 503, body: { ok: false, error: 'store_busy' } };
    renderPage(canned({ list_recurring_schedules: failed }));
    expect(await screen.findByRole('tab', { name: `${W.tab.mandate} 0` })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /^Serien/ })).toHaveAccessibleName(W.tab.serien);
  });

  it('the same for the Mandate, and the «Offen» line does not break down what it does not know', async () => {
    const failed: RestResponse = { status: 503, body: { ok: false, error: 'store_busy' } };
    renderPage(canned({ retainer_list: failed }));
    expect(await screen.findByRole('tab', { name: `${W.tab.serien} 2` })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /^Mandate/ })).toHaveAccessibleName(W.tab.mandate);
    expect(screen.getByRole('button', { name: W.open.replace('{n}', '1') })).toBeInTheDocument();
  });
});

describe('Wiederkehrend, the tab «Lager» of the stock repeats', () => {
  const REPEAT = (id: string, name: string) => ({
    repeat: { id, name, status: 'active', kind: 'issue', locationId: 'loc_main', locationName: 'Hauptlager', every: 1, unit: 'week', startOn: '2026-11-02', endOn: null, due: 0, nextOn: '2026-12-28' },
    lines: [{ itemId: 'it_soap', itemName: 'Reiniger 5 l', qty: 2 }],
    days: [],
  });
  const ALL = [REPEAT('rep_1', 'Reinigungsmittel'), REPEAT('rep_2', 'Salz für die Enthärtung')];
  const stock = (on: 'on' | 'off' = 'on'): Canned =>
    canned({
      settings_get: (input) => ok({ setting: { key: input.key, value: input.key === 'stock.repeats' ? on : 'bill' } }),
      stock_repeat_list: (input) => {
        if (typeof input.repeatId === 'string') return ok(ALL.find((r) => r.repeat.id === input.repeatId) ?? {});
        return input.due === true ? ok({ today: '2026-12-24', total: 0, due: [] }) : ok({ repeats: ALL.map((r) => r.repeat) });
      },
      stock_on_hand: ok({ locations: [{ id: 'loc_main', name: 'Hauptlager' }] }),
      list_drafted_actions: ok({ actions: [] }),
    });
  function Where() {
    return <output data-testid="where">{useLocation().pathname}</output>;
  }
  const draw = (c: Canned, view: string, at = '/recurring') =>
    render(
      <TillClientProvider client={new TillClient(fakeTransport(c))}>
        <I18nProvider>
          <WorkspaceProvider initialId="ws_test">
            <PrefsProvider store={seededPrefs({ 'inventory.repeats_view': view })}>
              <MemoryRouter initialEntries={[at]}>
                <Wiederkehrend />
                <Where />
              </MemoryRouter>
            </PrefsProvider>
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>,
    );
  const lager = () => screen.queryByRole('tab', { name: new RegExp(`^${W.tab.lager}`) });

  it('shows for the view «Je Wiederholung» with the setting on, naming how many repeats there are before it is opened', async () => {
    draw(stock(), 'per_repeat');
    expect(await screen.findByRole('tab', { name: `${W.tab.lager} 2` })).toHaveAttribute('aria-selected', 'false');
    expect(screen.queryByText('Reinigungsmittel')).toBeNull();
  });

  it.each([
    ['the view is another one', 'due_days', 'on'],
    ['the setting is off', 'per_repeat', 'off'],
  ] as const)('is absent when %s', async (_why, view, setting) => {
    draw(stock(setting), view);
    expect(await screen.findByRole('tab', { name: `${W.tab.serien} 2` })).toBeInTheDocument();
    await new Promise((r) => setTimeout(r, 30));
    expect(lager()).toBeNull();
  });

  it('on it, the monthly total, the «Offen» line, the help and the gear of the invoices are gone', async () => {
    const user = userEvent.setup();
    draw(stock(), 'per_repeat');
    await screen.findByRole('tab', { name: `${W.tab.lager} 2` });
    expect(await screen.findByText(W.monthly)).toBeInTheDocument();
    const head = screen.getByRole('heading', { name: W.title }).closest('.surface-header') as HTMLElement;
    const helpOf = () => head.querySelector('.help-hint, [aria-label^="Hilfe"]');
    expect(helpOf()).not.toBeNull();
    await user.click(screen.getByRole('tab', { name: `${W.tab.lager} 2` }));
    expect(await screen.findByText('Reinigungsmittel')).toBeInTheDocument();
    expect(screen.queryByText(W.monthly)).toBeNull();
    expect(screen.queryByRole('button', { name: new RegExp(W.open.replace('{n}', '1')) })).toBeNull();
    expect(helpOf()).toBeNull();
    // One gear and one «Neue Wiederholung», the repeats' own.
    expect(head.querySelectorAll('.page-view__trigger')).toHaveLength(1);
    expect(within(head).getByRole('button', { name: stockDe.stockRepeats.new })).toBeInTheDocument();
  });

  it('«?tab=lager» lands on it, and another view chosen in its gear goes back to the repeats’ own page', async () => {
    const user = userEvent.setup();
    draw(stock(), 'per_repeat', '/recurring?tab=lager');
    expect(await screen.findByRole('tab', { name: `${W.tab.lager} 2` })).toHaveAttribute('aria-selected', 'true');
    expect(await screen.findByText('Reinigungsmittel')).toBeInTheDocument();
    await user.click(document.querySelector('.page-view__trigger') as HTMLElement);
    await user.click(await screen.findByRole('radio', { name: 'Wochenplan' }));
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/stock-repeats'));
  });
});
