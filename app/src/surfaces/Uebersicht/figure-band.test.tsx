/**
 * The owner's pick of 24.12.2026, «Band under the box», on the Übersicht (`overview.figure_open`): a key figure opens
 * its bookings in a band under its box, with the way on to Insights and to the page it opened before. One case per
 * value of the setting. The page is the default since 26.12.2026: the band on the Übersicht was ordered in words and
 * never drawn for the owner, so it stays off until he picked it. Every name and amount here is invented.
 */
import { AgentDock } from '../../app/agent/AgentDock';
import { AgentProvider } from '../../app/agent/store';
import { beforeEach, describe, expect, it } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { PrefsProvider, PrefsStore, type PrefValue } from '../../lib/prefs';
import listAccountsFixture from '../Accounts/list-accounts.fixture.json';
import { figureChart } from './figureChart';
import { insightsHref } from './FigureBand';
import { Uebersicht } from './index';

beforeEach(() => {
  document.documentElement.setAttribute('data-motion', 'calm');
});

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });
const NOVEMBER = { from: '2026-11-01', to: '2026-11-30' };
const drill = (route: string, tool: string, params: Record<string, unknown> = {}) => ({ studioRoute: route, mcpTool: tool, params: { workspaceId: 'ws_test', ...params } });

const TILES = [
  { tile: 'revenue', ok: true, valueRappen: 980_000, currency: 'CHF', range: NOVEMBER, glyph: '◆', drill: drill('/reports', 'income_statement', { periodStart: NOVEMBER.from, periodEnd: NOVEMBER.to }), detail: {} },
  { tile: 'ar_aging', ok: true, valueRappen: 850_000, currency: 'CHF', asOf: '2026-11-30', glyph: '◧', drill: drill('/open-items', 'aging_report'), detail: { overdueMinor: 210_000 } },
  // A key figure Insights does not measure: it keeps its page.
  { tile: 'stock_value', ok: true, valueRappen: 400_000, currency: 'CHF', asOf: '2026-11-30', glyph: '▦', drill: drill('/inventory', 'stock_valuation_report'), detail: {} },
];

const line = (n: number, day: string, text: string, amountMinor: number) => ({ kind: 'line', entryId: `e${n}`, lineId: `l${n}`, date: day, ref: `R-10${n}`, description: text, accountNumber: '3200', accountName: 'Dienstleistungserlöse', amountMinor });
const REVENUE = {
  chartId: 'preview',
  measure: 'revenue',
  unit: 'money',
  currency: 'CHF',
  series: 'current',
  key: null,
  values: [
    {
      key: '2026-11',
      label: { en: 'November 2026', 'de-CH': 'November 2026' },
      value: 980_000,
      parts: [{ role: 'value', label: { en: 'Net revenue', 'de-CH': 'Nettoerlöse' }, totalMinor: 980_000, rowCount: 2, truncated: false, rows: [line(1, '2026-11-04', 'Atelier am Kanal, Beratung', 600_000), line(2, '2026-11-18', 'Velostube Nord, Service', 380_000)] }],
    },
  ],
};

interface Call {
  action: string;
  input: Record<string, unknown>;
}

function Where() {
  const { pathname, search, state } = useLocation();
  const from = (state as { from?: { path: string; label: string } } | null)?.from;
  return <p data-testid="where">{`${pathname}${search}${from === undefined ? '' : ` < ${from.label}`}`}</p>;
}

function renderSurface(prefs: Record<string, PrefValue> = {}, address = '/overview?range=custom&from=2026-11-01&to=2026-11-30'): Call[] {
  const calls: Call[] = [];
  const canned: Record<string, RestResponse> = {
    dashboard_overview: ok({ workspaceId: 'ws_test', tiles: TILES, omitted: [] }),
    list_saved_views: ok({ entityKind: 'workspace', savedViews: [] }),
    dashboard_series: ok({ from: '2025-12-01', to: '2026-11-30', months: [], topExpenses: [], otherExpensesMinor: 0, expenseTotalMinor: 0, currency: 'CHF', bankAccounts: 0, balances: [] }),
    list_vendor_bills: ok({ bills: [], baseTotalOpenMinor: 0, baseCurrency: 'CHF' }),
    tasks_list: ok({ tasks: [], total: 0 }),
    list_accounts: ok(listAccountsFixture),
    list_drafted_actions: ok({ actions: [] }),
    insights_drill: ok(REVENUE),
    insights_board_get: ok({ charts: [{ id: 'umsatz', measure: 'revenue', groupBy: 'month' }], starter: true, marks: { new: 0, changed: 0 } }),
  };
  const transport: Transport = async (action, input) => {
    calls.push({ action, input: (input ?? {}) as Record<string, unknown> });
    return canned[action] ?? { status: 404, body: { ok: false, error: 'unknown_action' } };
  };
  const store = new PrefsStore(null, null, { useCache: false });
  for (const [key, value] of Object.entries(prefs)) store.seed(key, value);
  render(
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <PrefsProvider store={store}>
            <MemoryRouter initialEntries={[address]}>
              <Where />
              <AgentProvider dock>
              <Routes>
                <Route path="/overview" element={<Uebersicht />} />
                <Route path="*" element={null} />
              </Routes>
              <AgentDock />
              </AgentProvider>
            </MemoryRouter>
          </PrefsProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
  return calls;
}

const BAND = 'Die Zahlen hinter «Umsatz»';
const BAND_ON = { 'overview.figure_open': 'band' };
const slot = (id: string) => document.querySelector(`[data-slot="${id}"]`) as HTMLElement;

describe('overview.figure_open = band: a key figure opens its bookings under its box', () => {
  it('the figure whose details are open is the one the agent sees, and no longer once it is closed', async () => {
    renderSurface(BAND_ON);
    const box = await screen.findByRole('button', { name: /^Umsatz/ });
    await userEvent.click(screen.getByRole('button', { name: 'Agent' }));
    const sees = () => [...within(screen.getByRole('complementary', { name: 'Agent' })).getByRole('list', { name: 'Was der Agent sieht' }).querySelectorAll('.wsp-cut')].map((x) => x.textContent);
    expect(sees()).toEqual(['Übersicht']);
    await userEvent.click(box);
    await waitFor(() => expect(sees()).toEqual(['Übersicht', 'Umsatz']));
    await userEvent.click(box);
    await waitFor(() => expect(sees()).toEqual(['Übersicht']));
  });

  it('a click opens the band in the grid, on the figure\'s own period, and leaves the page where it is', async () => {
    const calls = renderSurface(BAND_ON);
    const box = await screen.findByRole('button', { name: /^Umsatz/ });
    expect(box).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(box);
    const band = await screen.findByRole('region', { name: BAND });
    expect(screen.getByTestId('where').textContent).toContain('/overview?');
    expect(screen.getByTestId('where').textContent).toContain('figure=revenue');
    expect(box).toHaveAttribute('aria-expanded', 'true');
    // In the grid of the key figures, a cell over the full width right after the boxes of its line.
    const cell = band.closest('li')!;
    expect(cell.parentElement).toBe(slot('revenue').parentElement);
    expect(cell.style.gridColumn).toBe('1 / -1');
    expect(slot('revenue').matches('.is-banded, .is-band-open')).toBe(true);
    // The same read as on Insights, with a chart that is not saved: the month of the box.
    const read = calls.find((c) => c.action === 'insights_drill')!;
    expect(read.input['chart']).toEqual({ measure: 'revenue', groupBy: 'month', period: 'custom', from: '2026-11-01', to: '2026-11-30' });
    expect(read.input['chartId']).toBeUndefined();
    expect(await within(band).findByRole('heading', { name: '2 Buchungen' })).toBeInTheDocument();
    expect(within(band).getByText('Atelier am Kanal, Beratung')).toBeInTheDocument();
    // One month: nothing to choose from, so no list of values beside its bookings.
    expect(within(band).queryByRole('button', { name: /^Alle/ })).toBeNull();
    expect(band.textContent).toContain("CHF 9'800.00");
  });

  it('leads on to Insights on the same figure, to the page the box opened before, and to a booking, each with the way back', async () => {
    renderSurface(BAND_ON);
    await userEvent.click(await screen.findByRole('button', { name: /^Umsatz/ }));
    const band = await screen.findByRole('region', { name: BAND });
    await within(band).findByText('Atelier am Kanal, Beratung');
    await waitFor(() => expect(within(band).getByRole('link', { name: 'In Insights öffnen' })).toHaveAttribute('href', '/insights?figure=umsatz'));
    expect(within(band).getByRole('link', { name: 'Erfolgsrechnung' })).toHaveAttribute('href', '/reports?report=income&from=2026-11-01&to=2026-11-30');
    expect(within(band).getByRole('link', { name: 'R-101' })).toHaveAttribute('href', '/journal?entry=e1');
    await userEvent.click(within(band).getByRole('link', { name: 'In Insights öffnen' }));
    expect(screen.getByTestId('where').textContent).toBe('/insights?figure=umsatz < Übersicht');
  });

  it('closes by a second click on its box and by its X, and the address forgets it', async () => {
    renderSurface(BAND_ON);
    const box = await screen.findByRole('button', { name: /^Umsatz/ });
    await userEvent.click(box);
    await screen.findByRole('region', { name: BAND });
    await userEvent.click(box);
    await waitFor(() => expect(screen.queryByRole('region', { name: BAND })).toBeNull());
    expect(screen.getByTestId('where').textContent).not.toContain('figure=');
    await userEvent.click(box);
    const band = await screen.findByRole('region', { name: BAND });
    await userEvent.click(within(band).getByRole('button', { name: /^Daten schliessen/ }));
    await waitFor(() => expect(screen.queryByRole('region', { name: BAND })).toBeNull());
    expect(slot('revenue').matches('.is-banded, .is-band-open')).toBe(false);
  });

  it('an address that names a key figure opens on its band', async () => {
    renderSurface(BAND_ON, '/overview?range=custom&from=2026-11-01&to=2026-11-30&figure=revenue');
    expect(await screen.findByRole('region', { name: BAND })).toBeInTheDocument();
  });

  it('a key figure Insights does not measure opens its page, as before', async () => {
    renderSurface(BAND_ON);
    const box = await screen.findByRole('button', { name: /^Lagerwert/ });
    expect(box).not.toHaveAttribute('aria-expanded');
    await userEvent.click(box);
    expect(screen.getByTestId('where').textContent).toBe('/inventory < Übersicht');
  });
});

describe('overview.figure_open = page (the default): a key figure opens the page that shows it', () => {
  it('a click leaves for the page, and no band is read', async () => {
    const calls = renderSurface();
    await userEvent.click(await screen.findByRole('button', { name: /^Umsatz/ }));
    expect(screen.getByTestId('where').textContent).toBe('/reports?report=income&from=2026-11-01&to=2026-11-30 < Übersicht');
    expect(calls.some((c) => c.action === 'insights_drill')).toBe(false);
  });

  it('the choice stands in the gear of the page', async () => {
    renderSurface();
    await screen.findByRole('button', { name: /^Umsatz/ });
    await userEvent.click(screen.getByRole('button', { name: 'Ansicht anpassen' }));
    await waitFor(() => expect(document.querySelector('[data-pref="overview.figure_open"]')).not.toBeNull());
  });
});

describe('figureChart: the chart a key figure is', () => {
  it('a figure over a period is its measure by month over that period', () => {
    for (const [tile, measure] of [['revenue', 'revenue'], ['revenue_ltm', 'revenue'], ['expense', 'expense'], ['result', 'result']] as const) {
      expect(figureChart({ tile, ok: true, range: NOVEMBER })).toEqual({ measure, groupBy: 'month', period: 'custom', from: '2026-11-01', to: '2026-11-30' });
    }
  });

  it('open invoices and the MWST box have no band: their box can say another figure than the drill (second check of 26.12.2026)', () => {
    expect(figureChart({ tile: 'ar_aging', ok: true, range: NOVEMBER })).toBeNull();
    expect(figureChart({ tile: 'mwst_due', ok: true, range: NOVEMBER })).toBeNull();
  });

  it('nothing for a figure that did not read, has no period, or is not one of Insights', () => {
    expect(figureChart({ tile: 'revenue', ok: false, range: NOVEMBER })).toBeNull();
    expect(figureChart({ tile: 'revenue', ok: true })).toBeNull();
    for (const tile of ['margin', 'cash', 'free_cash', 'runway', 'ap_aging', 'stock_value', 'bank_balance']) expect(figureChart({ tile, ok: true, range: NOVEMBER })).toBeNull();
  });
});

describe('insightsHref: where «In Insights öffnen» lands', () => {
  const chart = { measure: 'revenue', groupBy: 'month' };
  it('on the chart of the board that measures the same, with the value where it is grouped the same way', () => {
    const board = [{ id: 'quartal', measure: 'revenue', groupBy: 'quarter' }, { id: 'umsatz', measure: 'revenue', groupBy: 'month' }];
    expect(insightsHref(board, chart, { key: '2026-11', series: 'current' })).toBe('/insights?figure=umsatz&value=2026-11&series=current');
    expect(insightsHref([board[0]!], chart, { key: '2026-11', series: 'current' })).toBe('/insights?figure=quartal');
    expect(insightsHref(board, chart, null)).toBe('/insights?figure=umsatz');
  });
  it('on the board itself where no chart measures it', () => {
    expect(insightsHref([{ id: 'bank', measure: 'bank_balance', groupBy: 'none' }], chart, null)).toBe('/insights');
  });
});
