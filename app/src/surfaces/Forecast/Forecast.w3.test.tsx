import userEvent from '@testing-library/user-event';
/**
 * D235 W3 (C03 US-C03.8, US-C03.10): the Prognose shows confirmed orders not yet invoiced as their own column, the
 * stage conversion with a dash on an empty sample, and lost deals by reason. Copy through the catalogue; synthetic data.
 */
import { describe, it, expect } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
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
    lostReasons: [{ reason: 'Mitbewerber', count: 3, valueBaseMinor: 45000 }, { reason: 'Preis', count: 1, valueBaseMinor: 12000 }],
  }),
  forecast_revenue: ok({
    horizonMonths: 1,
    rows: [{ periodKey: '2026-07', weightedOpenMinor: 10000, wonUninvoicedMinor: 0, openQuotesMinor: 0, ordersUninvoicedMinor: 30000, totalMinor: 40000 }],
    totalOpenQuotesMinor: 0,
    totalOrdersUninvoicedMinor: 30000,
    totalMinor: 40000,
    excluded: [],
    baseCurrency: 'CHF',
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

const transport: Transport = async (action) => canned[action] ?? { status: 404, body: { ok: false, error: 'unknown_action' } };

function mount() {
  render(
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <MemoryRouter>
            <Forecast />
          </MemoryRouter>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
}

describe('Forecast W3', () => {
  it('US-C03.8 confirmed orders are their own column in the revenue forecast', async () => {
    mount();
    const panel = await screen.findByRole('region', { name: de.forecast.revenue.title });
    expect(within(panel).getByText(de.forecast.revenue.col.orders)).toBeInTheDocument();
    expect(within(panel).getByText(/300\.00/)).toBeInTheDocument();
  });

  it('US-C03.10 the stage conversion shows rates and a dash on an empty sample', async () => {
    mount();
    const panel = await screen.findByRole('region', { name: de.forecast.conversion.title });
    expect(within(panel).getByText('75.0 %')).toBeInTheDocument();
    expect(within(panel).getByText('–')).toBeInTheDocument();
    expect(within(panel).getByText('25.0 %')).toBeInTheDocument();
  });

  it('US-C03.10 lost deals are listed by reason', async () => {
    mount();
    const panel = await screen.findByRole('region', { name: de.forecast.lost.title });
    expect(within(panel).getByText('Mitbewerber')).toBeInTheDocument();
    expect(within(panel).getByText(/450\.00/)).toBeInTheDocument();
  });

  it('the lost reasons sort by count', async () => {
    mount();
    const panel = await screen.findByRole('region', { name: de.forecast.lost.title });
    const names = () => within(panel).getAllByRole('row').slice(1).map((row) => row.firstElementChild?.textContent);
    expect(names()).toEqual(['Mitbewerber', 'Preis']);
    await userEvent.click(within(panel).getByRole('button', { name: de.forecast.lost.col.count }));
    expect(names()).toEqual(['Preis', 'Mitbewerber']);
  });
});
