/**
 * H09, the Fixed Assets -> Reports surface. Same discipline as the AssetReconciliation suite: a fake
 * transport answers each report verb, loading is asserted through the rendered table, and copy is read
 * from the message fragment, never typed here. The cases that matter: the default Register tab renders
 * rows and a totals footer; switching to Disposals loads that verb and shows the gain/loss; switching to
 * Forecast shows the projected periods and surfaces the production-data warning.
 */
import { describe, it, expect } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { AssetReports } from './AssetReports';
import de from './messages.de-CH.json';
import listAccountsFixture from '../Accounts/list-accounts.fixture.json';

type CannedHandler = (input: Record<string, unknown>) => RestResponse;
type Canned = Record<string, RestResponse | CannedHandler>;

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });

function fakeTransport(canned: Canned): Transport {
  return async (action, input) => {
    const entry = canned[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input ?? {}) : entry;
  };
}

const registerReport = ok({
  rows: [
    {
      id: 'a1',
      number: 'FA-0001',
      name: 'CNC Fräse',
      categoryCode: 'MACH',
      status: 'active',
      acquisitionCostRappen: 1_200_000,
      accumulatedDeprRappen: 100_000,
      netBookValueRappen: 1_100_000,
    },
  ],
  totals: { count: 1, costRappen: 1_200_000, accumRappen: 100_000, nbvRappen: 1_100_000 },
});

const disposalSummary = ok({
  disposals: [
    {
      transactionId: 't1',
      assetNumber: 'FA-0002',
      name: 'Presse',
      disposalDate: '2026-07-20',
      originalCostRappen: 600_000,
      accumDeprAtDisposalRappen: 0,
      nbvAtDisposalRappen: 600_000,
      proceedsRappen: 700_000,
      gainLossRappen: 100_000,
      journalEntryId: 'je1',
    },
  ],
  totals: { count: 1, proceedsRappen: 700_000, gainRappen: 100_000, lossRappen: 0, netGainLossRappen: 100_000 },
});

const forecast = ok({
  fromPeriod: '2026-08',
  toPeriod: '2026-10',
  groupBy: 'none',
  periods: [
    { period: '2026-08', totalAmountRappen: 100_000 },
    { period: '2026-09', totalAmountRappen: 100_000 },
    { period: '2026-10', totalAmountRappen: 100_000 },
  ],
  totalProjectedRappen: 300_000,
  assetsReachingResidual: 0,
  warnings: ['production_data_required'],
});

function renderSurface(canned: Canned, workspaceId: string | null = 'ws_test') {
  return render(
    <TillClientProvider client={new TillClient(fakeTransport(canned))}>
      <I18nProvider>
        <WorkspaceProvider initialId={workspaceId}>
          <MemoryRouter>
            <AssetReports />
          </MemoryRouter>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
}

describe('AssetReports', () => {
  it('without the right it shows the padlock, not a red error', async () => {
    renderSurface({ asset_register_report: { status: 403, body: { ok: false, error: 'permission_denied', capability: 'read_master_data' } } });
    expect(await screen.findByRole('note')).toHaveTextContent('Dafür brauchst du das Recht «Stammdaten lesen».');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('renders the Register tab by default with rows and a totals footer', async () => {
    renderSurface({ asset_register_report: registerReport });
    expect(await screen.findByText(/FA-0001/)).toBeInTheDocument();
    expect(screen.getByText('CNC Fräse')).toBeInTheDocument();
    // The NBV appears in the row and again in the totals footer.
    expect(screen.getAllByText("11'000.00").length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText(de.assets.reports.status.active)).toBeInTheDocument();
  });

  it('keeps the engine total while every row shows, and says the sum of the rows shown once a column is filtered', async () => {
    const user = userEvent.setup();
    const row = (id: string, number: string, categoryCode: string, nbv: number) => ({ id, number, name: number, categoryCode, status: 'active', acquisitionCostRappen: nbv, accumulatedDeprRappen: 0, netBookValueRappen: nbv });
    renderSurface({
      asset_register_report: ok({ rows: [row('a1', 'FA-0001', 'MACH', 100_000), row('a2', 'FA-0002', 'IT', 250_000)], totals: { count: 2, costRappen: 350_000, accumRappen: 0, nbvRappen: 350_000 } }),
    });
    await screen.findAllByText('FA-0001');
    expect(screen.getAllByText("3'500.00").length).toBe(2);
    expect(screen.getByText(de.assets.reports.register.totals.replace('{count}', '2'))).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: new RegExp(`^${de.assets.reports.register.col.nbv}`) }));
    expect(screen.getAllByRole('rowheader')[0]).toHaveTextContent('FA-0001');
    await user.click(screen.getByRole('button', { name: `Filter ${de.assets.reports.register.col.category}` }));
    await user.type(await screen.findByRole('textbox', { name: new RegExp(de.assets.reports.register.col.category) }), 'IT');
    expect(screen.queryByText(de.assets.reports.register.totals.replace('{count}', '2'))).toBeNull();
    expect(await screen.findByText('Total, 1 von 2')).toBeInTheDocument();
  });

  it('loads the Disposals report when its tab is selected and shows the gain', async () => {
    renderSurface({ asset_register_report: registerReport, asset_disposal_summary: disposalSummary });
    await screen.findByText(/FA-0001/);
    const user = userEvent.setup();
    await user.click(screen.getByRole('tab', { name: de.assets.reports.tab.disposals }));
    expect(await screen.findByText(/FA-0002/)).toBeInTheDocument();
    // The gain is proceeds above book value: it shows in the row and again in the totals net cell.
    expect(screen.getAllByText("1'000.00").length).toBeGreaterThanOrEqual(2);
  });

  it('loads the Forecast report and surfaces the production-data warning', async () => {
    renderSurface({ asset_register_report: registerReport, asset_depreciation_forecast: forecast });
    await screen.findByText(/FA-0001/);
    const user = userEvent.setup();
    await user.click(screen.getByRole('tab', { name: de.assets.reports.tab.forecast }));
    expect(await screen.findByText('August 2026')).toBeInTheDocument();
    expect(screen.getByText(de.assets.reports.forecast.productionDataRequired)).toBeInTheDocument();
  });

  it('K-16: the register search applies live after the pause, with no Anwenden button', async () => {
    const queries: unknown[] = [];
    renderSurface({
      asset_register_report: (input) => {
        queries.push(input.filter);
        return registerReport;
      },
    });
    await screen.findByText(/FA-0001/);
    expect(screen.queryByRole('button', { name: 'Anwenden' })).not.toBeInTheDocument();
    const user = userEvent.setup();
    await user.type(screen.getByLabelText(de.assets.reports.register.search), 'CNC');
    // One settled read for the typed term, not one per keystroke.
    await waitFor(() => expect(queries.at(-1)).toEqual({ q: 'CNC' }));
    expect(queries.filter((q) => JSON.stringify(q) === JSON.stringify({ q: 'C' }))).toHaveLength(0);
  });
});

// --- D241, area 11 Anlagen: the Swiss tabs, the export icons and the import ---------------------------

const line = {
  openingCostRappen: 1_200_000,
  additionsRappen: 600_000,
  disposalsCostRappen: 0,
  otherCostRappen: 0,
  closingCostRappen: 1_800_000,
  openingAccumRappen: 200_000,
  depreciationRappen: 100_000,
  closingAccumRappen: 300_000,
  openingNbvRappen: 1_000_000,
  closingNbvRappen: 1_500_000,
};
const scheduleReport = ok({
  fromDate: '2026-01-01',
  toDate: '2026-12-31',
  categories: [{ categoryId: 'c1', categoryCode: 'MASCH', categoryName: 'Maschinen', ...line, reconciles: true }],
  total: { ...line, reconciles: true },
  reconciles: true,
});

const settingOn = (keys: string[]) => (input: Record<string, unknown>) =>
  ok({ setting: { key: input.key, value: keys.includes(String(input.key)) } });

describe('AssetReports, D241', () => {
  it('the Anlagespiegel tab shows the class row and the total book value', async () => {
    renderSurface({ asset_register_report: registerReport, asset_schedule_report: scheduleReport });
    await screen.findByText(/FA-0001/);
    const user = userEvent.setup();
    await user.click(screen.getByRole('tab', { name: de.assets.reports.tab.schedule }));
    expect(await screen.findByText('Maschinen')).toBeInTheDocument();
    // The closing book value in the row and again in the total.
    expect(screen.getAllByText("CHF 15'000.00").length).toBeGreaterThanOrEqual(2);
  });

  it('an optional tab exists only while its setting is on', async () => {
    renderSurface({ asset_register_report: registerReport, settings_get: settingOn(['assets.insurance_list']) });
    await screen.findByText(/FA-0001/);
    expect(await screen.findByRole('tab', { name: de.assets.reports.tab.insurance })).toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: de.assets.reports.tab.taxSchedule })).not.toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: de.assets.reports.tab.anhang })).not.toBeInTheDocument();
  });

  it('the download icons ask the engine for the file of the report on screen', async () => {
    const asked: Record<string, unknown>[] = [];
    renderSurface({
      asset_register_report: registerReport,
      asset_schedule_report: scheduleReport,
      asset_report_export: (input) => {
        asked.push(input);
        return ok({ artifact: { filename: 'anlagespiegel.csv', mediaType: 'text/csv', base64: 'YQ==' } });
      },
    });
    await screen.findByText(/FA-0001/);
    const user = userEvent.setup();
    await user.click(screen.getByRole('tab', { name: de.assets.reports.tab.schedule }));
    await screen.findByText('Maschinen');
    await user.click(screen.getByRole('button', { name: de.assets.reports.export.label }));
    await user.click(screen.getByRole('menuitem', { name: de.assets.reports.export.pdf }));
    await waitFor(() => expect(asked).toHaveLength(1));
    expect(asked[0]).toMatchObject({ report: 'schedule', format: 'pdf', params: { year: String(new Date().getUTCFullYear()) } });
  });

  it('the import checks the file first and takes it over with one key', async () => {
    const calls: Record<string, unknown>[] = [];
    const plan = (committed: boolean) =>
      ok({
        committed,
        rows: [{ index: 0, number: 'ALT-1', name: 'Drehbank', status: 'create', errors: [], costRappen: 4_800_000, accumulatedDeprRappen: 2_400_000 }],
        totals: { rows: 1, create: 1, exists: 0, error: 0 },
      });
    renderSurface({
      asset_register_report: registerReport,
      // The pinned A01 recording: the import offers the equity accounts of the chart (2979 among them).
      list_accounts: ok({ accounts: listAccountsFixture.accounts }),
      asset_import_check: (input) => {
        calls.push({ verb: 'check', ...input });
        return plan(false);
      },
      asset_import: (input) => {
        calls.push({ verb: 'import', ...input });
        return plan(input.commit === true);
      },
    });
    await screen.findByText(/FA-0001/);
    const user = userEvent.setup();
    await user.click(screen.getByRole('tab', { name: de.assets.reports.tab.import }));
    const input = screen.getByLabelText(de.assets.import.file) as HTMLInputElement;
    await user.upload(input, new File(['Nummer;Bezeichnung\nALT-1;Drehbank'], 'alt.csv', { type: 'text/csv' }));
    expect(await screen.findByText('Drehbank')).toBeInTheDocument();
    // The check is the read twin: no commit flag, no key.
    expect(calls[0]).toMatchObject({ verb: 'check' });
    expect(calls[0]).not.toHaveProperty('idempotencyKey');
    await user.click(screen.getByRole('button', { name: de.assets.import.commit }));
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1]).toMatchObject({ verb: 'import', commit: true, csv: calls[0]?.csv });
    expect(typeof calls[1]?.idempotencyKey).toBe('string');
    expect(await screen.findByText(de.assets.import.done.replace('{count}', '1'))).toBeInTheDocument();
  });
});
