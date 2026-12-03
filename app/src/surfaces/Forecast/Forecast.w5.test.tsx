/**
 * D235 W5 (C03 US-C03.9, fc-date-field, fc-board): the forecast placed by another date and shown as month columns of
 * deal cards. Both off by default (expected close, table). Synthetic data only.
 */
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
    await userEvent.click(screen.getByRole('combobox', { name: de.forecast.w5.dateField }));
    await userEvent.click(await screen.findByRole('option', { name: de.forecast.w5.closedAt }));
    await waitFor(() => expect(asked.some((a) => a.action === 'forecast_revenue' && a.input.dateField === 'closed_at')).toBe(true));
  });

  it('US-C03.9 the board view shows the open deals as cards in their month', async () => {
    mount();
    const panel = await screen.findByRole('region', { name: de.forecast.revenue.title });
    expect(within(panel).queryByText('Ladenbau Thun')).toBeNull();
    await userEvent.click(screen.getByRole('radio', { name: de.forecast.w5.viewBoard }));
    const month = await screen.findByRole('region', { name: '2026-07' });
    expect(within(month).getByText('Ladenbau Thun')).toBeInTheDocument();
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
