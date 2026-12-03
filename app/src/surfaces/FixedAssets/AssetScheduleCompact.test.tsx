/**
 * The compact Anlagespiegel (option C's right side) is a book-value mirror: every row and the Total must foot on
 * their own, Buchwert 01.01 + Zugänge - Abgänge - Abschreibung = Buchwert 31.12. Abgänge are therefore stated at
 * BOOK value (the engine's disposalsCostRappen less its accumOnDisposalsRappen): at cost, the depreciation charged
 * on a disposed asset before its disposal sits in Abschreibung and the row is off by it (money finding a, 26.11.2026:
 * FA-0009, 42'000.00 at cost, 700.00 charged in October, disposed in November). The figures below are the engine's
 * own reconciled lines from that case (asset_schedule_report, year 2026).
 */
import { describe, it, expect } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { ScheduleReport } from './AssetReports';

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });

const zero = {
  otherCostRappen: 0,
  plannedDepreciationRappen: 0,
  extraDepreciationRappen: 0,
  impairmentRappen: 0,
  accumTransferredInRappen: 0,
  otherAccumRappen: 0,
};
// The IT row: FA-0009 bought for 42'000.00, charged 700.00 in October, disposed in November.
const it26 = {
  ...zero,
  openingCostRappen: 0,
  additionsRappen: 69_103_935,
  disposalsCostRappen: 4_200_000,
  closingCostRappen: 64_903_935,
  openingAccumRappen: 0,
  depreciationRappen: 1_042_220,
  accumOnDisposalsRappen: 70_000,
  closingAccumRappen: 972_220,
  openingNbvRappen: 0,
  closingNbvRappen: 63_931_715,
};
// The MA row: the opening machine park and a mill bought and disposed the same day (nothing charged on it).
const ma26 = {
  ...zero,
  openingCostRappen: 3_000_000,
  additionsRappen: 290_141_775,
  disposalsCostRappen: 90_000,
  closingCostRappen: 293_051_775,
  openingAccumRappen: 800_000,
  depreciationRappen: 5_101_100,
  accumOnDisposalsRappen: 0,
  closingAccumRappen: 5_901_100,
  openingNbvRappen: 2_200_000,
  closingNbvRappen: 287_150_675,
};
const total26 = {
  ...zero,
  openingCostRappen: 3_000_000,
  additionsRappen: 359_245_710,
  disposalsCostRappen: 4_290_000,
  closingCostRappen: 357_955_710,
  openingAccumRappen: 800_000,
  depreciationRappen: 6_143_320,
  accumOnDisposalsRappen: 70_000,
  closingAccumRappen: 6_873_320,
  openingNbvRappen: 2_200_000,
  closingNbvRappen: 351_082_390,
};

const report = ok({
  fromDate: '2026-01-01',
  toDate: '2026-12-31',
  categories: [
    { categoryId: 'c-it', categoryCode: 'IT', categoryName: 'Informatik', ...it26, reconciles: true, assets: [{}, {}] },
    { categoryId: 'c-ma', categoryCode: 'MA', categoryName: 'Maschinen', ...ma26, reconciles: true, assets: [{}] },
  ],
  total: { ...total26, reconciles: true },
  reconciles: true,
});

const transport: Transport = async (action) =>
  action === 'asset_schedule_report' ? report : { status: 404, body: { ok: false, error: 'unknown_action' } };

/** "691'039.35" (or "-41'300.00") as Rappen. */
const rappen = (text: string): number => {
  const clean = text.replace(/[^0-9.-]/g, '');
  const [whole = '0', frac = '00'] = clean.replace('-', '').split('.');
  const v = Number(whole) * 100 + Number(frac.padEnd(2, '0').slice(0, 2));
  return clean.startsWith('-') ? -v : v;
};

describe('the compact Anlagespiegel', () => {
  it('every row and the Total foot on their own, Abgänge at book value', async () => {
    render(
      <TillClientProvider client={new TillClient(transport)}>
        <I18nProvider>
          <WorkspaceProvider initialId="ws_test">
            <MemoryRouter>
              <ScheduleReport compact />
            </MemoryRouter>
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>,
    );
    await screen.findByText('Informatik');
    const table = screen.getByRole('table');
    const lines = within(table)
      .getAllByRole('row')
      .filter((r) => r.closest('thead') === null);
    expect(lines).toHaveLength(3);
    for (const line of lines) {
      // Klasse, Anlagen, Buchwert 01.01, Zugänge, Abgänge, Übrige, Abschreibung, Buchwert 31.12.
      const cells = Array.from(line.children).map((c) => c.textContent ?? '');
      expect(cells).toHaveLength(8);
      const [opening, additions, disposals, other, depreciation, closing] = cells.slice(2).map(rappen);
      expect(opening! + additions! - disposals! + other! - depreciation!).toBe(closing);
    }
    // The IT row states FA-0009's disposal at its book value, 42'000.00 less the 700.00 charged before it.
    const itRow = lines.find((r) => (r.textContent ?? '').includes('Informatik'))!;
    expect(within(itRow).getByText("41'300.00")).toBeInTheDocument();
    expect(within(lines.at(-1)!).getByText("42'200.00")).toBeInTheDocument();
  });
});
