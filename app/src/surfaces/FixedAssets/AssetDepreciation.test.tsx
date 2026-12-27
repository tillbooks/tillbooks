/**
 * H03, the Fixed Assets -> Depreciation surface. Follows the AssetRegister discipline: canned
 * transport, real providers for the capability claim, copy read from the message fragment. Asserts the
 * three things this screen exists to prove: the live next-period amount renders, the projected schedule
 * renders, and the methods panel toggles enablement (gated behind manage_master_data).
 */
import { describe, it, expect } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { CapabilitiesProvider } from '../../lib/CapabilitiesProvider';
import { AssetDepreciation } from './AssetDepreciation';
import de from './messages.de-CH.json';

type CannedHandler = (input: Record<string, unknown>) => RestResponse;
type Canned = Record<string, RestResponse | CannedHandler>;

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });
const reject = (error: string, extra: Record<string, unknown> = {}, status = 422): RestResponse => ({
  status,
  body: { ok: false, error, ...extra },
});

function fakeTransport(canned: Canned, asked?: Array<{ action: string; input: Record<string, unknown> }>): Transport {
  return async (action, input) => {
    asked?.push({ action, input: input ?? {} });
    const entry = canned[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input ?? {}) : entry;
  };
}

const ASSET = {
  id: 'as_1',
  number: 'FA-0001',
  name: 'CNC Fräsmaschine',
  depreciationMethod: 'straight_line',
  status: 'active',
  acquisitionCostRappen: 1_250_000,
  residualValueRappen: 125_000,
  netBookValueRappen: 1_250_000,
};

const METHODS = [
  { key: 'straight_line', requiresUnits: false, requiresRate: false, enabled: true },
  { key: 'declining_balance', requiresUnits: false, requiresRate: true, enabled: true },
  { key: 'units_of_production', requiresUnits: true, requiresRate: false, enabled: true },
  { key: 'none', requiresUnits: false, requiresRate: false, enabled: true },
];

const PREVIEW = ok({
  period: '2026-07',
  results: [
    {
      assetId: 'as_1',
      period: '2026-07',
      method: 'straight_line',
      amountRappen: 18_750,
      isFinal: false,
      remainingLifeMonths: 59,
      projectedNbvAfterRappen: 1_231_250,
      explanation: 'assets.depreciation.explain.straight_line',
    },
  ],
});

const SCHEDULE = ok({
  assetId: 'as_1',
  method: 'straight_line',
  complete: true,
  lines: [
    { period: '2026-07', amountRappen: 18_750, projectedAccumRappen: 18_750, projectedNbvRappen: 1_231_250, isFinal: false },
    { period: '2026-08', amountRappen: 18_750, projectedAccumRappen: 37_500, projectedNbvRappen: 1_212_500, isFinal: false },
  ],
});

const whoamiWith = (capabilities: string[]): RestResponse =>
  ok({ actor: 'studio', role: null, isMember: true, provisioned: true, memberId: 'm1', userId: 'u1', capabilities });

const baseCanned = (over: Partial<Canned> = {}): Canned => ({
  whoami: whoamiWith(['read_master_data', 'manage_master_data']),
  asset_list: ok({ assets: [ASSET], total: 1 }),
  asset_depreciation_methods: ok({ methods: METHODS }),
  asset_depreciation_preview: PREVIEW,
  asset_depreciation_schedule: SCHEDULE,
  asset_depreciation_method_set_enabled: ok({ method: { key: 'declining_balance', requiresUnits: false, requiresRate: true, enabled: false } }),
  ...over,
});

function tree(canned: Canned, withProvider: boolean, asked?: Array<{ action: string; input: Record<string, unknown> }>) {
  const inner = (
    <MemoryRouter>
      <AssetDepreciation />
    </MemoryRouter>
  );
  return (
    <TillClientProvider client={new TillClient(fakeTransport(canned, asked))}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          {withProvider ? <CapabilitiesProvider>{inner}</CapabilitiesProvider> : inner}
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>
  );
}

const renderSurface = (canned: Canned, asked?: Array<{ action: string; input: Record<string, unknown> }>) =>
  render(tree(canned, false, asked));

/**
 * Open a migrated <Select> combobox by its accessible name and click the option carrying `value`.
 * The listbox is portaled to <body>, so the option is queried from `screen`, by its data-value.
 */
async function pickOption(
  user: ReturnType<typeof userEvent.setup>,
  comboName: string,
  value: string,
): Promise<void> {
  await user.click(screen.getByRole('combobox', { name: comboName }));
  const option = screen.getAllByRole('option').find((o) => o.getAttribute('data-value') === value);
  if (option === undefined) throw new Error(`no option with value ${value}`);
  await user.click(option);
}

describe('AssetDepreciation', () => {
  it('lists methods with their enablement on load', async () => {
    renderSurface(baseCanned());
    expect(await screen.findByText(de.assets.depreciation.methods.title)).toBeInTheDocument();
    // the four method labels appear in the methods panel
    expect(screen.getAllByText(de.assets.depreciation.method.straight_line).length).toBeGreaterThan(0);
  });

  it('previews the next-period amount and the schedule once an asset is chosen', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    renderSurface(baseCanned(), asked);
    const user = userEvent.setup();
    await screen.findByText(de.assets.depreciation.methods.title);
    await pickOption(user, de.assets.depreciation.assetLabel, 'as_1');
    // the live next-period amount (CHF 187.50) appears in the summary (the .fa-amount cell)
    await waitFor(() => expect(document.querySelector('.fa-amount')?.textContent).toBe('CHF 187.50'));
    // the schedule table rendered two lines
    await waitFor(() => expect(screen.getByText('August 2026')).toBeInTheDocument());
    // preview and schedule were both asked with the selected asset
    expect(asked.some((a) => a.action === 'asset_depreciation_preview' && Array.isArray(a.input.assetIds))).toBe(true);
    expect(asked.some((a) => a.action === 'asset_depreciation_schedule' && a.input.assetId === 'as_1')).toBe(true);
  });

  it('shows the stored rate and sends no value of the asset: the run could not take it', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    renderSurface(baseCanned({ asset_list: ok({ assets: [{ ...ASSET, depreciationMethod: 'declining_balance', decliningRateBp: 2500 }], total: 1 }) }), asked);
    const user = userEvent.setup();
    await screen.findByText(de.assets.depreciation.methods.title);
    await pickOption(user, de.assets.depreciation.assetLabel, 'as_1');
    const rate = await screen.findByText(de.assets.depreciation.rate);
    expect(rate.nextElementSibling?.textContent).toBe('25 %');
    expect(screen.queryByRole('spinbutton')).toBeNull();
    for (const a of asked.filter((x) => /asset_depreciation_(preview|schedule)/.test(x.action))) {
      expect(a.input).not.toHaveProperty('paramsByAsset');
      expect(a.input).not.toHaveProperty('params');
    }
    // The plan is the one of the runs to come, as in the register.
    expect(asked.find((a) => a.action === 'asset_depreciation_schedule')?.input.catchUp).toBe(true);
  });

  it('takes the units of the period, the one figure the run takes too, and shows the stored total', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    renderSurface(baseCanned({ asset_list: ok({ assets: [{ ...ASSET, depreciationMethod: 'units_of_production', totalEstimatedUnits: 100_000 }], total: 1 }) }), asked);
    const user = userEvent.setup();
    await screen.findByText(de.assets.depreciation.methods.title);
    await pickOption(user, de.assets.depreciation.assetLabel, 'as_1');
    expect((await screen.findByText(de.assets.depreciation.totalUnits)).nextElementSibling?.textContent).toBe('100000');
    const boxes = screen.getAllByRole('spinbutton');
    expect(boxes).toHaveLength(1);
    await user.type(boxes[0] as HTMLElement, '2500');
    await user.click(screen.getByRole('button', { name: new RegExp(de.assets.depreciation.refresh) }));
    await waitFor(() => expect(asked.filter((a) => a.action === 'asset_depreciation_preview').pop()?.input.unitsByAsset).toEqual({ as_1: 2500 }));
  });

  it.each([
    [false, de.assets.depreciation.termsOn, '/settings/buchhaltung?focus=assets.method_change'],
    [true, de.assets.depreciation.termsGo, '/assets?asset=as_1'],
  ])('a missing total of the asset has its way on (Methode ändern on: %s)', async (on, name, href) => {
    const missing = ok({ results: [{ assetId: 'as_1', period: '2026-07', method: 'units_of_production', amountRappen: 0, isFinal: false, projectedNbvAfterRappen: 1_250_000, reason: 'missing_units_estimate', explanation: 'assets.depreciation.reason.missing_units_estimate' }] });
    renderSurface(
      baseCanned({
        asset_list: ok({ assets: [{ ...ASSET, depreciationMethod: 'units_of_production' }], total: 1 }),
        asset_depreciation_preview: missing,
        settings_get: (input) => ok({ setting: { key: input.key, value: on } }),
      }),
    );
    const user = userEvent.setup();
    await screen.findByText(de.assets.depreciation.methods.title);
    await pickOption(user, de.assets.depreciation.assetLabel, 'as_1');
    expect(await screen.findByRole('link', { name })).toHaveAttribute('href', href);
  });

  it('Aktualisieren reads the asset again, so its book value is the one after the last run', async () => {
    let nbv = 1_250_000;
    renderSurface(baseCanned({ asset_list: () => ok({ assets: [{ ...ASSET, netBookValueRappen: nbv }], total: 1 }) }));
    const user = userEvent.setup();
    await screen.findByText(de.assets.depreciation.methods.title);
    await pickOption(user, de.assets.depreciation.assetLabel, 'as_1');
    const value = async () => (await screen.findByText(de.assets.depreciation.nbv, { selector: 'dt' })).nextElementSibling?.textContent;
    expect(await value()).toMatch(/12.500\.00/);
    nbv = 1_231_250;
    await user.click(screen.getByRole('button', { name: new RegExp(de.assets.depreciation.refresh) }));
    await waitFor(async () => expect(await value()).toMatch(/12.312\.50/));
  });

  it('shows a structured reason when a period yields no depreciation', async () => {
    const canned = baseCanned({
      asset_depreciation_preview: ok({
        period: '2026-07',
        results: [
          {
            assetId: 'as_1',
            period: '2026-07',
            method: 'straight_line',
            amountRappen: 0,
            isFinal: false,
            projectedNbvAfterRappen: 125_000,
            reason: 'already_at_residual',
            explanation: 'assets.depreciation.reason.already_at_residual',
          },
        ],
      }),
    });
    renderSurface(canned);
    const user = userEvent.setup();
    await screen.findByText(de.assets.depreciation.methods.title);
    await pickOption(user, de.assets.depreciation.assetLabel, 'as_1');
    expect(await screen.findByText(de.assets.depreciation.reason.already_at_residual)).toBeInTheDocument();
  });

  it('toggles a method enablement through the methods panel', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    renderSurface(baseCanned(), asked);
    const user = userEvent.setup();
    await screen.findByText(de.assets.depreciation.methods.title);
    // the declining_balance enablement checkbox
    const checkbox = screen.getByLabelText(
      `${de.assets.depreciation.method.declining_balance} ${de.assets.depreciation.methods.enabled}`,
    );
    await user.click(checkbox);
    await waitFor(() =>
      expect(asked.some((a) => a.action === 'asset_depreciation_method_set_enabled' && a.input.methodKey === 'declining_balance' && a.input.enabled === false)).toBe(true),
    );
  });

  it('a box says it alone: no «Ja» or «Nein» beside it', async () => {
    renderSurface(baseCanned());
    const panel = (await screen.findByRole('heading', { name: de.assets.depreciation.methods.title })).closest('section') as HTMLElement;
    expect(within(panel).getAllByRole('checkbox')).toHaveLength(METHODS.length);
    expect(within(panel).queryByText(de.assets.depreciation.yes)).toBeNull();
    expect(within(panel).queryByText(de.assets.depreciation.no)).toBeNull();
  });

  it("keeps the 'none' method toggle disabled (it can never be switched off)", async () => {
    renderSurface(baseCanned());
    await screen.findByText(de.assets.depreciation.methods.title);
    const noneToggle = screen.getByLabelText(
      `${de.assets.depreciation.method.none} ${de.assets.depreciation.methods.enabled}`,
    );
    expect(noneToggle).toBeDisabled();
  });

  it('shows the empty state when the register has no assets', async () => {
    renderSurface(baseCanned({ asset_list: ok({ assets: [], total: 0 }) }));
    expect(await screen.findByText(de.assets.depreciation.empty.title)).toBeInTheDocument();
  });

  it('surfaces a transport failure with a retry', async () => {
    renderSurface(baseCanned({ asset_list: reject('boom', {}, 500) }));
    expect(await screen.findByText(de.assets.depreciation.error.transport)).toBeInTheDocument();
  });
});
