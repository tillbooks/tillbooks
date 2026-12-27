/**
 * UI pass 25.11.2026 (pick A): the steps an opened asset offers by its status, and the plan's one line per year
 * taken verbatim from the engine's schedule. Synthetic data only.
 */
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';

import { I18nProvider } from '../../i18n';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { AssetPlanPart, partsFor, yearEndLines } from './AssetRowParts';
import de from './messages.de-CH.json';

describe('the steps of an opened asset', () => {
  it('offers Abgang only while the asset is in use, Umbuchungen while it stands', () => {
    expect(partsFor('active')).toEqual(['plan', 'mov', 'trf', 'mnt', 'files', 'disp']);
    expect(partsFor('fully_depreciated')).toEqual(['plan', 'mov', 'trf', 'mnt', 'files', 'disp']);
    expect(partsFor('draft')).toEqual(['plan', 'mov', 'trf', 'mnt', 'files']);
    expect(partsFor('disposed')).toEqual(['plan', 'mov', 'mnt', 'files']);
    expect(partsFor('archived')).toEqual(['plan', 'mov', 'mnt', 'files']);
  });
});

describe('the plan, one line per year', () => {
  const line = (period: string, accum: number, nbv: number, isFinal = false) => ({
    period,
    amountRappen: 100,
    projectedAccumRappen: accum,
    projectedNbvRappen: nbv,
    isFinal,
  });

  it('keeps the last line of each year and the final line, its figures untouched', () => {
    const lines = [line('2026-11', 100, 900), line('2026-12', 200, 800), line('2027-01', 300, 700), line('2027-02', 400, 600, true)];
    expect(yearEndLines(lines)).toEqual([line('2026-12', 200, 800), line('2027-02', 400, 600, true)]);
  });

  it('answers nothing for an empty schedule', () => {
    expect(yearEndLines([])).toEqual([]);
  });
});

describe('months never booked (ui-audit assets-2)', () => {
  const asked: Record<string, unknown>[] = [];
  const show = (lines: unknown[]) => {
    asked.length = 0;
    const transport: Transport = async (action, input): Promise<RestResponse> => {
      if (action !== 'asset_depreciation_schedule') return { status: 404, body: { ok: false, error: 'unknown_action' } };
      asked.push(input);
      return { status: 200, body: { ok: true, lines } };
    };
    render(
      <TillClientProvider client={new TillClient(transport)}>
        <I18nProvider>
          <AssetPlanPart workspaceId="ws_test" assetId="as_1" status="active" nbvRappen={2_200_000} />
        </I18nProvider>
      </TillClientProvider>,
    );
  };
  /** A straight line of CHF 312.50 a month from `from`, its first `skipped` months never booked. */
  const months = (from: string, count: number, skipped: number) =>
    Array.from({ length: count }, (_, i) => {
      const n = Number(from.slice(0, 4)) * 12 + Number(from.slice(5)) - 1 + i;
      const nbv = 2_200_000 - 31_250 * (i + 1);
      return {
        period: `${Math.floor(n / 12)}-${String((n % 12) + 1).padStart(2, '0')}`,
        amountRappen: 31_250,
        projectedAccumRappen: 3_000_000 - nbv,
        projectedNbvRappen: nbv,
        isFinal: false,
        ...(i < skipped ? { skipped: true } : {}),
      };
    });
  const row = async (year: string) => (await screen.findByText(year)).closest('tr') as HTMLElement;

  it('asks for the plan of the runs, names the skipped year and how many months of the running one', async () => {
    show(months('2025-01', 36, 23));
    expect(await row('2025')).toHaveTextContent('202512' + "22'000.00312.5018'250.00" + de.assets.row.plan.skipped);
    expect(await row('2026')).toHaveTextContent("1218'250.00312.5014'500.0011 ausgelassen");
    expect(await row('2027')).toHaveTextContent(de.assets.row.plan.forecast);
    expect(asked[0]).toMatchObject({ assetId: 'as_1', catchUp: true });
  });

  it('the last month takes what is left, and the year says so', async () => {
    const lines = months('2029-12', 3, 0);
    show([...lines.slice(0, 2), { ...lines[2]!, amountRappen: 43_750, projectedNbvRappen: 0, isFinal: true }]);
    expect(await row('2030')).toHaveTextContent('312.50Zuletzt 437.500.00');
    expect(await row('2029')).not.toHaveTextContent('Zuletzt');
  });

  it('a plan without a gap says «Vorschau» only', async () => {
    show(months('2026-12', 13, 0));
    expect(await row('2026')).toHaveTextContent(de.assets.row.plan.forecast);
    expect(screen.queryByText(/ausgelassen/i)).toBeNull();
  });
});
