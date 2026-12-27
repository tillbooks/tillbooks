/**
 * D235 W5 (C03 US-C03.9, fc-date-field, fc-board): the forecast placed by another date and shown as month columns of
 * deal cards. Both off by default (expected close, table). Synthetic data only.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, it, expect } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { CapabilitiesContext, type Capabilities } from '../../lib/capabilities';
import Forecast from './index';
import de from './messages.de-CH.json';

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });

const canned: Record<string, RestResponse> = {
  forecast_weighted_pipeline: ok({
    groupBy: 'stage',
    rows: [{ key: 'st_lead', label: 'Lead', dealCount: 1, valueBaseMinor: 100000, weightedMinor: 10000 }],
    totalDealCount: 1,
    totalValueBaseMinor: 100000,
    totalWeightedMinor: 10000,
    baseCurrency: 'CHF',
  }),
  forecast_sales_kpis: ok({
    conversionRateBp: 5000,
    avgDealSizeMinor: 70000,
    avgCycleDays: 9,
    wonCount: 1,
    lostCount: 1,
    sample: 2,
    baseCurrency: 'CHF',
    lostReasons: [{ reason: 'Mitbewerber', count: 1, valueBaseMinor: 45000 }],
  }),
  forecast_revenue: ok({
    horizonMonths: 1,
    rows: [{ periodKey: '2026-07', weightedOpenMinor: 10000, wonUninvoicedMinor: 0, openQuotesMinor: 0, ordersUninvoicedMinor: 30000, totalMinor: 40000 }],
    totalOpenQuotesMinor: 0,
    totalOrdersUninvoicedMinor: 30000,
    totalMinor: 40000,
    excluded: [],
    baseCurrency: 'CHF',
    openDeals: [{ dealId: 'deal_1', title: 'Ladenbau Thun', periodKey: '2026-07', weightedMinor: 10000, expectedCloseOn: '2026-07-20' }],
  }),
  forecast_vs_actual: ok({ actualRevenueMinor: 0, wonInPeriodMinor: 0, deltaMinor: 0, wonNotInvoicedMinor: 0, invoicedWithoutDealMinor: 0, sample: 0, baseCurrency: 'CHF' }),
  list_field_defs: ok({ fieldDefs: [] }),
  forecast_stage_conversion: ok({
    pipelineId: 'pl_1',
    stages: [
      { stageId: 'st_lead', name: 'Lead', sample: 4, forwardCount: 3, forwardRateBp: 7500 },
      { stageId: 'st_qual', name: 'Qualifiziert', sample: 0, forwardCount: 0, forwardRateBp: null },
    ],
    createdCount: 4,
    wonCount: 1,
    pipelineToCloseBp: 2500,
  }),
};

const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
const transport: Transport = async (action, input) => {
  asked.push({ action, input: input ?? {} });
  return canned[action] ?? { status: 404, body: { ok: false, error: 'unknown_action' } };
};

/** A seat holding read_books but not deals.read. */
const BOOKS_ONLY: Capabilities = { whoami: null, can: (c) => c !== 'deals.read', refresh: () => undefined };

function mount(caps?: Capabilities) {
  const tree = (
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <MemoryRouter>
            <Forecast />
          </MemoryRouter>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>
  );
  render(caps === undefined ? tree : <CapabilitiesContext.Provider value={caps}>{tree}</CapabilitiesContext.Provider>);
}

describe('Forecast W5', () => {
  it('US-C03.9 the date picker asks forecast_revenue for closed_at', async () => {
    mount();
    await screen.findByRole('region', { name: de.forecast.revenue.title });
    expect(asked.some((a) => a.action === 'forecast_revenue' && a.input.dateField === undefined)).toBe(true);
    await userEvent.click(screen.getByRole('button', { name: 'Ansicht anpassen' }));
    await userEvent.click(screen.getByRole('button', { name: de.forecast.w5.closedAt }));
    await waitFor(() => expect(asked.some((a) => a.action === 'forecast_revenue' && a.input.dateField === 'closed_at')).toBe(true));
  });

  it('orders-2: the months are cards with their count and their sum, the deals under their customer, and nothing else', async () => {
    const before = { ...canned };
    canned.forecast_revenue = ok({
      rows: [
        { periodKey: '2026-12', weightedOpenMinor: 176750, wonUninvoicedMinor: 0, openQuotesMinor: 0, totalMinor: 176750 },
        { periodKey: '2027-01', weightedOpenMinor: 0, wonUninvoicedMinor: 0, openQuotesMinor: 0, totalMinor: 0 },
        { periodKey: '2027-02', weightedOpenMinor: 10000, wonUninvoicedMinor: 0, openQuotesMinor: 90000, totalMinor: 100000 },
      ],
      totalMinor: 276750,
      excluded: [],
      baseCurrency: 'CHF',
      openDeals: [
        { dealId: 'deal_1', title: 'Ersatz Mühlen', periodKey: '2026-12', weightedMinor: 158750, expectedCloseOn: '2026-12-20' },
        { dealId: 'deal_2', title: 'Ersatz Mühlen', periodKey: '2026-12', weightedMinor: 18000, expectedCloseOn: '2026-12-21' },
        { dealId: 'deal_3', title: 'Ladenbau Thun', periodKey: '2027-02', weightedMinor: 10000, expectedCloseOn: '2027-02-20' },
      ],
    });
    canned.deals_list = ok({ pipelines: [{ id: 'pl_1' }], pipeline: { id: 'pl_1' }, stages: [], deals: [{ id: 'deal_1', contactId: 'ct_1' }, { id: 'deal_2', contactId: 'ct_2' }] });
    canned.list_contacts = ok({ contacts: [{ id: 'ct_1', name: 'Kita Beispiel' }, { id: 'ct_2', name: 'Bistro Probe' }] });
    try {
      mount();
      await screen.findByRole('region', { name: de.forecast.revenue.title });
      await userEvent.click(screen.getByRole('radio', { name: de.forecast.w5.viewBoard }));
      const december = await screen.findByRole('region', { name: 'Dezember 2026' });
      // The count and the sum on top, then each deal: two of one title stay apart by their customer.
      await waitFor(() => expect(december.textContent).toBe("Dezember 20262CHF 1'767.50Ersatz MühlenKita Beispiel1'587.50Ersatz MühlenBistro Probe180.00"));
      expect(screen.getByRole('region', { name: 'Januar 2027' }).textContent).toBe('Januar 2027CHF 0.00');
      // The year stands where it begins; offers without a deal are not in the weighted sum.
      expect(screen.getByRole('region', { name: 'Februar 2027' }).textContent).toBe('Februar1CHF 100.00Ladenbau Thun100.00');
      expect(screen.getByText("CHF 1'867.50")).toBeInTheDocument();
      // The figures and tables are the other view.
      for (const words of [de.forecast.kpi.conversion, de.forecast.pipelineTable.title, de.forecast.revenue.title, de.forecast.vsActual.title]) expect(screen.queryByText(words)).toBeNull();
      expect(screen.queryByRole('table')).toBeNull();
      // Behind the gear only what shapes the months.
      await userEvent.click(screen.getByRole('button', { name: 'Ansicht anpassen' }));
      expect(screen.getByRole('group', { name: de.forecast.w5.dateField })).toBeInTheDocument();
      expect(screen.queryByRole('group', { name: de.forecast.group.label })).toBeNull();
    } finally {
      for (const key of Object.keys(canned)) delete canned[key];
      Object.assign(canned, before);
      await userEvent.click(screen.getByRole('radio', { name: de.forecast.w5.viewTable }));
    }
  });

  it('a month keeps its width: the months wrap instead of being cut, a long title ends in an ellipsis', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/surfaces/Forecast/Forecast.css'), 'utf8');
    const rule = (selector: string) => css.slice(css.indexOf(`${selector} {`)).split('}')[0];
    expect(rule('.forecast-board-col')).toMatch(/min-width:\s*0/);
    expect(rule('.forecast-board')).toMatch(/grid-template-columns:\s*repeat\(auto-fit, minmax\(9rem, 1fr\)\)/);
    expect(rule('.forecast-board')).not.toMatch(/overflow/);
    expect(rule('.forecast-board-title,\n.forecast-board-customer')).toMatch(/text-overflow:\s*ellipsis/);
  });

  it('US-C03.9 a seat without deals.read gets no board switch and no deal cards', async () => {
    mount(BOOKS_ONLY);
    const panel = await screen.findByRole('region', { name: de.forecast.revenue.title });
    expect(screen.queryByRole('radio', { name: de.forecast.w5.viewBoard })).toBeNull();
    expect(within(panel).queryByText('Ladenbau Thun')).toBeNull();
  });

  it('US-C03.9 redate keeps the day of month, clamped, and takes the last day when undated', async () => {
    const { redate } = await import('./Forecast');
    expect(redate('2026-09', '2026-07-31')).toBe('2026-09-30');
    expect(redate('2026-08', '2026-07-20')).toBe('2026-08-20');
    expect(redate('2027-02', null)).toBe('2027-02-28');
  });
});
