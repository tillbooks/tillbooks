/**
 * assets-3 (22.12.2026), Anlagen as one page: the register with its run, its folds and its total, the way back right
 * after booking, and the doors to every page that used to be a menu row of its own.
 */
import { describe, it, expect } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { CapabilitiesProvider } from '../../lib/CapabilitiesProvider';
import { PrefsProvider, PrefsStore } from '../../lib/prefs';
import AssetRegister from './AssetRegister';
import listAccounts from '../Accounts/list-accounts.fixture.json';
import de from './messages.de-CH.json';

const page = de.assets.page;
type Input = Record<string, unknown>;
type Asked = Array<{ action: string; input: Input }>;
const ok = (data: Input = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });

const ASSET = (id: string, number: string, name: string, status: string, nbv: number): Input => ({
  id, number, name, status, categoryId: 'c1', acquisitionDate: '2026-01-01', inServiceDate: '2026-01-01', currency: 'CHF',
  acquisitionCostRappen: 1_000_000, residualValueRappen: 0, usefulLifeMonths: 60, depreciationMethod: 'straight_line',
  depreciationRateBps: null, totalEstimatedUnits: null, locationId: null, responsibleUserId: null, serialNumber: null, barcode: null,
  warrantyUntil: null, notes: null, accumulatedDeprRappen: 1_000_000 - nbv, netBookValueRappen: nbv,
});
const ASSETS = [
  ASSET('a1', 'FA-0001', 'Laptop', 'active', 900_000),
  ASSET('a2', 'FA-0002', 'Lieferwagen', 'fully_depreciated', 0),
  ASSET('a3', 'FA-0003', 'Neue Presse', 'draft', 1_000_000),
  ASSET('a4', 'FA-0004', 'Alter Kopierer', 'disposed', 0),
];
const PREVIEW = {
  period: '2026-03', postingGranularity: 'detailed', selectionHash: 'h1', blocked: null, bookedThrough: '2026-02', behindAssetIds: ['a2'], input: { description: 'AfA März' }, warnings: [],
  lines: [{ assetId: 'a1', assetNumber: 'FA-0001', assetName: 'Laptop', amountRappen: 16_667, nbvBeforeRappen: 900_000, nbvAfterRappen: 883_333, isFinal: false, unitsProduced: null, fromPeriod: '2026-03', months: 1, monthAmounts: [], glDeprExpenseAccountId: '', glAccumDeprAccountId: '' }],
  notIncluded: [], totalAmountRappen: 16_667, totalNbvBeforeRappen: 900_000, totalNbvAfterRappen: 883_333,
};
const WHOAMI = (capabilities: string[]) => ok({ actor: 'studio', role: null, isMember: true, provisioned: true, memberId: 'm1', userId: 'u1', capabilities });
const ALL = ['read_master_data', 'manage_master_data', 'post', 'read_books'];

function Where() {
  const at = useLocation();
  return <output data-testid="at">{at.pathname + at.search}</output>;
}

function mount(asked: Asked, { at = '/assets', capabilities = ALL, settings = {} as Record<string, unknown>, prefs = {} as Record<string, unknown> } = {}) {
  const canned: Record<string, (i: Input) => RestResponse> = {
    whoami: () => WHOAMI(capabilities),
    asset_list: () => ok({ assets: ASSETS, total: 4, totals: { acquisitionCostRappen: 2_000_000, netBookValueRappen: 900_000 } }),
    asset_category_list: () => ok({ categories: [{ id: 'c1', code: 'MOB', name: 'Mobiliar', active: true }] }),
    list_accounts: () => ok(listAccounts),
    asset_depreciation_run_preview: () => ok(PREVIEW),
    asset_depreciation_run_create: () => ok({ run: { id: 'run_1' }, lines: [] }),
    asset_depreciation_run_post: () => ok({ run: { id: 'run_1' } }),
    asset_depreciation_run_input_save: () => ok({}),
    asset_depreciation_run_reverse: () => ok({ run: { id: 'run_1' } }),
    asset_plan_list: () => ok({ today: '2026-12-26', plans: [] }),
    asset_depreciation_forecast: () => ok({ periods: [], detail: [], booked: [], planned: [], assetsWithoutUnits: [] }),
    vat_codes: () => ok({ taxCodes: [] }),
    settings_get: (i) => ok({ setting: { value: settings[i.key as string] ?? null } }),
  };
  // The page, its switch and its gear read one store of the person's choices (a detached one: nothing is written).
  const store = new PrefsStore(null, null, { useCache: false });
  for (const [key, value] of Object.entries(prefs)) void store.set(key, value as string);
  render(
    <TillClientProvider
      client={
        new TillClient(async (action, raw) => {
          const input = (raw ?? {}) as Input;
          asked.push({ action, input });
          return canned[action]?.(input) ?? { status: 404, body: { ok: false, error: 'unknown_action' } };
        })
      }
    >
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <PrefsProvider store={store}>
            <CapabilitiesProvider>
              <MemoryRouter initialEntries={[at]}>
                <AssetRegister />
                <Where />
              </MemoryRouter>
            </CapabilitiesProvider>
          </PrefsProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
  return userEvent.setup();
}

describe('Anlagen, one page', () => {
  it('shows what is in use; drafts and disposed assets fold below, one click away', async () => {
    const user = mount([]);
    expect(await screen.findByText('FA-0001')).toBeInTheDocument();
    expect(screen.getByText('FA-0002')).toBeInTheDocument();
    expect(screen.queryByText('FA-0003')).toBeNull();
    expect(screen.queryByText('FA-0004')).toBeNull();
    await user.click(screen.getByRole('button', { name: new RegExp(de.assets.register.group.draft) }));
    expect(await screen.findByText('FA-0003')).toBeInTheDocument();
    expect(screen.queryByText('FA-0004')).toBeNull();
  });

  it('the total is the engine’s, over what is in use', async () => {
    mount([]);
    const row = (await screen.findByText(de.assets.register.totalInUse)).closest('tr') as HTMLElement;
    expect(within(row).getByText("20'000.00")).toBeInTheDocument();
    expect(within(row).getByText("9'000.00")).toBeInTheDocument();
  });

  it('says until when it is written off, and which asset is behind', async () => {
    mount([]);
    expect(await screen.findByText(page.through.replace('{month}', 'Februar 2026'))).toBeInTheDocument();
    expect(await screen.findByRole('img', { name: page.behind.replace('{month}', 'Februar 2026').replace('{assets}', 'FA-0002') })).toBeInTheDocument();
  });

  it('«Abschreiben» turns the list into the run; booking lands back in the register with the way back', async () => {
    const asked: Asked = [];
    const user = mount(asked, { at: '/assets?run=2026-03' });
    await user.click(await screen.findByRole('button', { name: de.assets.run.book.replace('{amount}', 'CHF 166.67') }));
    expect(await screen.findByText(de.assets.run.booked.replace('{period}', 'März 2026').replace('{amount}', 'CHF 166.67'))).toBeInTheDocument();
    expect(screen.getByTestId('at')).toHaveTextContent('/assets');
    expect(screen.getByRole('link', { name: de.assets.run.show })).toHaveAttribute('href', '/depreciation-runs?run=run_1');
    await user.click(screen.getByRole('button', { name: de.assets.run.undoBooking }));
    await waitFor(() => expect(asked.filter((a) => a.action === 'asset_depreciation_run_reverse').map((a) => a.input.runId)).toEqual(['run_1']));
    await waitFor(() => expect(screen.queryByRole('button', { name: de.assets.run.undoBooking })).toBeNull());
    // Booking clears what was typed; undoing brings it back.
    expect(asked.filter((a) => a.action === 'asset_depreciation_run_input_save').at(-1)?.input).toMatchObject({ period: '2026-03', description: 'AfA März' });
  });

  it('a company that asks for a reason is led to the run, where the reason is a field', async () => {
    const user = mount([], { at: '/assets?run=2026-03', settings: { 'audit.ask_reason': 'optional' } });
    await user.click(await screen.findByRole('button', { name: de.assets.run.book.replace('{amount}', 'CHF 166.67') }));
    expect(await screen.findByRole('link', { name: de.assets.depreciationRun.reverse })).toHaveAttribute('href', '/depreciation-runs?run=run_1');
    expect(screen.queryByRole('button', { name: de.assets.run.undoBooking })).toBeNull();
  });

  it('without the right to post «Abschreiben» shows its padlock and stays shut', async () => {
    mount([], { capabilities: ['read_master_data', 'manage_master_data', 'read_books'] });
    await screen.findByText('FA-0001');
    await waitFor(() => expect(screen.getByRole('button', { name: de.assets.run.open })).toBeDisabled());
    expect(screen.getByRole('button', { name: de.assets.run.open }).querySelector('svg')).not.toBeNull();
  });

  it('every page of the old menu has its door here', async () => {
    const user = mount([], { settings: { 'assets.private_use': true } });
    await screen.findByText('FA-0001');
    expect(screen.getByText(page.view.runs)).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: de.assets.privateShare.open })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: page.more }));
    for (const item of Object.values(page.menu)) expect(screen.getByRole('menuitem', { name: item })).toBeInTheDocument();
    await user.keyboard('{Escape}');
    await user.click(screen.getByRole('button', { name: new RegExp(`^${de.assets.register.view}`) }));
    expect(screen.getByRole('link', { name: page.setup })).toHaveAttribute('href', '/asset-categories');
  });
});

describe('Geplante Anschaffungen on the page', () => {
  const on = { 'assets.planned_purchases': true };
  const views = () => within(screen.getByRole('radiogroup', { name: page.views })).getAllByRole('radio').map((r) => r.textContent);
  const plans = () => screen.findByRole('button', { name: de.assets.plan.add });

  it('a company that does not plan sees the page as it was, whatever the address or the person says', async () => {
    const asked: Asked = [];
    mount(asked, { at: '/assets?geplant=1', prefs: { 'assets.open_on': 'plans' } });
    expect(await screen.findByText('FA-0001')).toBeInTheDocument();
    expect(views()).toEqual([page.view.register, page.view.runs]);
    expect(asked.some((a) => a.action === 'asset_plan_list')).toBe(false);
  });

  it('«Ausblick» stands between Register and Läufe; the register stays the register', async () => {
    const user = mount([], { settings: on });
    await screen.findByText('FA-0001');
    await waitFor(() => expect(views()).toEqual([page.view.register, page.view.outlook, page.view.runs]));
    await user.click(screen.getByRole('radio', { name: page.view.outlook }));
    await plans();
    expect(screen.getByTestId('at')).toHaveTextContent('/assets?geplant=1');
    expect(screen.queryByText('FA-0001')).toBeNull();
    await user.click(screen.getByRole('radio', { name: page.view.register }));
    expect(await screen.findByText('FA-0001')).toBeInTheDocument();
  });

  it('«Jahresplan» names the view, «Im Verzeichnis» stands over the register and needs none', async () => {
    mount([], { settings: on, prefs: { 'assets.plan_view': 'year' } });
    await waitFor(() => expect(views()).toEqual([page.view.register, page.view.year, page.view.runs]));
    cleanup();
    mount([], { settings: on, prefs: { 'assets.plan_view': 'register' } });
    await plans();
    expect(await screen.findByText('FA-0001')).toBeInTheDocument();
    expect(views()).toEqual([page.view.register, page.view.runs]);
  });

  it('opens on the plans for a person who said so, and «Register» is still the register', async () => {
    const user = mount([], { settings: on, prefs: { 'assets.open_on': 'plans' } });
    await plans();
    await user.click(screen.getByRole('radio', { name: page.view.register }));
    expect(await screen.findByText('FA-0001')).toBeInTheDocument();
  });

  it('the gear over the register\'s own list leads to the view that was chosen', async () => {
    const user = mount([], { settings: on, prefs: { 'assets.plan_view': 'register' } });
    await plans();
    await user.click(screen.getByRole('button', { name: new RegExp(`^${de.assets.register.view}`) }));
    await user.click(screen.getByRole('radio', { name: 'Jahresplan' }));
    await waitFor(() => expect(screen.getByTestId('at')).toHaveTextContent('/assets?geplant=1'));
  });
});
