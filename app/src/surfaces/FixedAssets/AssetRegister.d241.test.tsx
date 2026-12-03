/**
 * D241 (area 11 Anlagen): the register's new rows. The master form's groups and fields (an-stamm-*, an-ch-*,
 * an-meth-declining-rate, an-set-forms), the row detail opened from the URL with its files (an-use-journal-link,
 * an-use-files), the columns, filters and selection (an-list-columns, an-list-filters, an-loc-bulk-studio,
 * an-list-bulk) and the responsible person picked from the workspace's people (an-loc-responsible).
 *
 * The engine fields the orchestrator adds in parallel are MOCKED here in the verb answers, the way every surface
 * test mocks its calls; copy is read from the message fragment. Fixtures are synthetic.
 */
import { describe, it, expect } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { PrefsProvider, PrefsStore } from '../../lib/prefs';
import { AssetRegister, acquisitionYears, assetListColumns, peopleOf } from './AssetRegister';
import { createInputOf, decliningRateMissing, EMPTY_FORM, formFromAsset, patchOf } from './AssetForm';
import de from './messages.de-CH.json';
import listAccountsFixture from '../Accounts/list-accounts.fixture.json';

/** An expense account of the recorded chart, the loss side of a disposal. */
const LOSS_ID = listAccountsFixture.accounts.find((a) => a.number === '6800')?.id ?? '';

function SettingsProbe() {
  const loc = useLocation();
  return <p data-testid="settings-probe">{`${loc.pathname}${loc.search}`}</p>;
}

type Asked = Array<{ action: string; input: Record<string, unknown> }>;
type Canned = Record<string, RestResponse | ((input: Record<string, unknown>) => RestResponse)>;

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });

function transport(canned: Canned, asked: Asked): Transport {
  return async (action, input) => {
    asked.push({ action, input: input ?? {} });
    const entry = canned[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input ?? {}) : entry;
  };
}

const CAT = { id: 'ac_1', code: 'FAHR', name: 'Fahrzeuge' };
const LOC = { id: 'aloc_1', code: 'LAGER', name: 'Lager Ost', active: true };

const ASSET = (over: Record<string, unknown> = {}) => ({
  id: 'as_1',
  number: 'FA-0001',
  name: 'Lieferwagen',
  categoryId: 'ac_1',
  status: 'draft',
  acquisitionDate: '2025-04-10',
  acquisitionCostRappen: 4200000,
  residualValueRappen: 0,
  usefulLifeMonths: 60,
  depreciationMethod: 'straight_line',
  glAssetAccountId: 'a1',
  glAccumDeprAccountId: 'a2',
  glDeprExpenseAccountId: 'a3',
  serialNumber: null,
  barcode: null,
  manufacturer: null,
  model: null,
  warrantyUntil: null,
  notes: null,
  accumulatedDeprRappen: 0,
  netBookValueRappen: 4200000,
  locationId: null,
  responsibleUserId: null,
  ...over,
});

/** The `asset` form as forms_get answers it: the standard layout (the off groups hidden by the standard). */
const FORM = (shown: string[] = []) => ({
  form: {
    groups: ['basics', 'purchase', 'fx', 'tracking', 'insurance', 'vat', 'leasing', 'anhang'].map((key) => ({
      key,
      label: { en: key, 'de-CH': key },
      hiddenBy: ['fx', 'insurance', 'vat', 'leasing', 'anhang'].includes(key) && !shown.includes(key) ? 'standard' : null,
      personMayHide: key !== 'basics',
    })),
  },
});

const base = (over: Canned = {}): Canned => ({
  asset_list: ok({ assets: [ASSET()], total: 1 }),
  asset_category_list: ok({ categories: [CAT] }),
  list_accounts: ok({ accounts: [] }),
  asset_location_list: ok({ locations: [LOC] }),
  list_cost_centers: ok({ costCenters: [{ id: 'cc_1', code: 'VERK', name: 'Verkauf' }] }),
  list_members: ok({
    members: [
      { memberId: 'm1', userId: 'u_anna', displayName: 'Anna Muster', email: 'anna@example.ch', kind: 'human' },
      { memberId: 'm2', userId: 'u_bot', displayName: 'Agent', email: null, kind: 'agent' },
    ],
  }),
  list_contacts: ok({ contacts: [{ id: 'c_1', name: 'Garage Beispiel AG', partyRole: 'vendor' }, { id: 'c_2', name: 'Kundin', partyRole: 'customer' }] }),
  list_vendor_bills: ok({ bills: [] }),
  settings_get: ok({ setting: { key: 'assets.bulk_actions', value: false } }),
  forms_get: ok(FORM()),
  files_list_linked: ok({ files: [] }),
  ...over,
});

function mount(canned: Canned, asked: Asked, path = '/assets', sharedPrefs = false) {
  // The page gear and the page read one preference store only under a provider (a detached one here).
  const page = sharedPrefs ? (
    <PrefsProvider store={new PrefsStore(null, null, { useCache: false })}>
      <AssetRegister />
    </PrefsProvider>
  ) : (
    <AssetRegister />
  );
  return render(
    <TillClientProvider client={new TillClient(transport(canned, asked))}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <MemoryRouter initialEntries={[path]}>
            {page}
          </MemoryRouter>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
}

async function pickOption(user: ReturnType<typeof userEvent.setup>, comboName: string, value: string): Promise<void> {
  await user.click(screen.getByRole('combobox', { name: comboName }));
  const option = screen.getAllByRole('option').find((o) => o.getAttribute('data-value') === value);
  if (option === undefined) throw new Error(`no option with value ${value}`);
  await user.click(option);
}

describe('D241 the master form', () => {
  it('a declining category prefills its rate; a declining asset without a rate cannot be saved; the create sends the new fields', async () => {
    const asked: Asked = [];
    mount(
      base({
        asset_list: ok({ assets: [], total: 0 }),
        asset_category_resolve_defaults: ok({ defaults: { depreciationMethod: 'declining_balance', usefulLifeMonths: 60, decliningRateBp: 4000 } }),
        asset_create: ok({ asset: ASSET() }),
      }),
      asked,
    );
    const user = userEvent.setup();
    await user.click(await screen.findByText(de.assets.register.empty.cta));
    await pickOption(user, de.assets.register.field.category, 'ac_1');
    const rate = await screen.findByLabelText(de.assets.form.field.decliningRate);
    await waitFor(() => expect(rate).toHaveValue(40));
    await user.clear(rate);
    expect(screen.getByText(de.assets.form.error.rateMissing)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: de.assets.register.save })).toBeDisabled();
    await user.type(rate, '30');
    await user.type(screen.getByLabelText(de.assets.register.field.name), 'Lieferwagen');
    await user.type(screen.getByLabelText(de.assets.register.field.acquired), '2025-04-10');
    await user.type(screen.getByLabelText(de.assets.form.field.depreciationStart), '2025-05-01');
    await user.type(screen.getByLabelText(de.assets.register.field.cost), '42000');
    await user.type(screen.getByLabelText(de.assets.form.field.residual), '5000');
    await pickOption(user, de.assets.form.field.costCenter, 'cc_1');
    await pickOption(user, de.assets.form.field.responsible, 'u_anna');
    await pickOption(user, de.assets.form.field.supplier, 'c_1');
    await user.click(screen.getByRole('button', { name: de.assets.register.save }));
    await waitFor(() => expect(asked.some((a) => a.action === 'asset_create')).toBe(true));
    const call = asked.find((a) => a.action === 'asset_create')?.input ?? {};
    expect(call.decliningRateBp).toBe(3000);
    expect(call.depreciationStartDate).toBe('2025-05-01');
    expect(call.residualValueRappen).toBe(500000);
    expect(call.costCenterId).toBe('cc_1');
    expect(call.responsibleUserId).toBe('u_anna');
    expect(call.supplierContactId).toBe('c_1');
  });

  it('when the defaults read names no rate, the rate is prefilled from the category list', async () => {
    const asked: Asked = [];
    mount(
      base({
        asset_list: ok({ assets: [], total: 0 }),
        asset_category_list: ok({ categories: [{ ...CAT, decliningRateBp: 2500 }] }),
        asset_category_resolve_defaults: ok({ defaults: { depreciationMethod: 'declining_balance', usefulLifeMonths: 96 } }),
      }),
      asked,
    );
    const user = userEvent.setup();
    await user.click(await screen.findByText(de.assets.register.empty.cta));
    await pickOption(user, de.assets.register.field.category, 'ac_1');
    await waitFor(() => expect(screen.getByLabelText(de.assets.form.field.decliningRate)).toHaveValue(25));
  });

  it('the responsible picker offers the workspace people, never the agent seat, and the supplier only vendors', async () => {
    const asked: Asked = [];
    mount(base({ asset_list: ok({ assets: [], total: 0 }) }), asked);
    const user = userEvent.setup();
    await user.click(await screen.findByText(de.assets.register.empty.cta));
    await user.click(screen.getByRole('combobox', { name: de.assets.form.field.responsible }));
    const names = screen.getAllByRole('option').map((o) => o.textContent);
    expect(names).toContain('Anna Muster');
    expect(names).not.toContain('Agent');
    await user.keyboard('{Escape}');
    await user.click(screen.getByRole('combobox', { name: de.assets.form.field.supplier }));
    const suppliers = screen.getAllByRole('option').map((o) => o.textContent);
    expect(suppliers).toContain('Garage Beispiel AG');
    expect(suppliers).not.toContain('Kundin');
  });

  it('the groups the standard keeps off are not drawn; a group the workspace shows is', async () => {
    const asked: Asked = [];
    mount(base({ asset_list: ok({ assets: [], total: 0 }), forms_get: ok(FORM(['vat', 'leasing', 'anhang'])) }), asked);
    const user = userEvent.setup();
    await user.click(await screen.findByText(de.assets.register.empty.cta));
    expect(await screen.findByLabelText(de.assets.form.field.inputTax)).toBeInTheDocument();
    expect(screen.queryByLabelText(de.assets.form.field.insuranceValue)).toBeNull();
    expect(screen.queryByLabelText(de.assets.form.field.purchaseCurrency)).toBeNull();
    expect(screen.getByLabelText(de.assets.form.field.barcode)).toBeInTheDocument();
    expect(screen.getByLabelText(de.assets.form.field.pledged)).toBeInTheDocument();
    expect(asked.find((a) => a.action === 'forms_get')?.input.entityKind).toBe('asset');
  });

  it('an edit of an active asset sends only what changed, never the locked baseline', async () => {
    const asked: Asked = [];
    mount(base({ asset_list: ok({ assets: [ASSET({ status: 'active', barcode: 'B-1' })], total: 1 }), asset_update: ok({ asset: ASSET() }) }), asked);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /^Aktionen für Anlage/ }));
    await user.click(screen.getByRole('menuitem', { name: de.assets.register.edit }));
    const barcode = screen.getByLabelText(de.assets.form.field.barcode);
    await user.clear(barcode);
    await user.type(barcode, 'B-2');
    await user.click(screen.getByRole('button', { name: de.assets.register.save }));
    await waitFor(() => expect(asked.some((a) => a.action === 'asset_update')).toBe(true));
    const patch = asked.find((a) => a.action === 'asset_update')?.input.patch as Record<string, unknown>;
    expect(patch).toEqual({ barcode: 'B-2', name: 'Lieferwagen' });
  });
});

describe('D241 the form mapping (pure)', () => {
  it('a declining draft needs a positive rate; a straight-line one does not', () => {
    expect(decliningRateMissing({ ...EMPTY_FORM, depreciationMethod: 'declining_balance' })).toBe(true);
    expect(decliningRateMissing({ ...EMPTY_FORM, depreciationMethod: 'declining_balance', decliningRatePct: '0' })).toBe(true);
    expect(decliningRateMissing({ ...EMPTY_FORM, depreciationMethod: 'declining_balance', decliningRatePct: '40' })).toBe(false);
    expect(decliningRateMissing({ ...EMPTY_FORM })).toBe(false);
  });

  it('the create carries the lease, the Anhang flags, the private share in bp and the purchase invoice as a vendor bill', () => {
    const input = createInputOf({
      ...EMPTY_FORM,
      categoryId: 'ac_1',
      name: 'Auto',
      ownership: 'leased',
      leaseRemainingMajor: '18000',
      leaseEndDate: '2028-03-31',
      pledged: true,
      privateSharePct: '0.9',
      purchaseDocumentId: 'vb_1',
      purchaseCurrency: 'eur',
      purchaseAmountMajor: '30000',
      purchaseFxRate: '0.94',
    });
    expect(input).toMatchObject({
      ownership: 'leased',
      leaseRemainingRappen: 1800000,
      leaseEndDate: '2028-03-31',
      pledged: true,
      privateShareBp: 90,
      purchaseDocumentType: 'vendor_bill',
      purchaseDocumentId: 'vb_1',
      purchaseCurrency: 'EUR',
      purchaseAmountMinor: 3000000,
      purchaseFxRate: '0.94',
    });
    expect('retentionOfTitle' in input).toBe(false);
  });

  it('a cleared text goes as the empty string; a locked financial change is never sent', () => {
    const before = formFromAsset({ ...ASSET({ serialNumber: 'S-1' }), decliningRateBp: null } as unknown as Parameters<typeof formFromAsset>[0]);
    const now = { ...before, serialNumber: '', costMajor: '1.00' };
    expect(patchOf(now, before, true)).toEqual({ serialNumber: '', name: 'Lieferwagen' });
    expect(patchOf(now, before, false)).toEqual({ serialNumber: '', acquisitionCostRappen: 100, name: 'Lieferwagen' });
  });

  it('columns, years and people read their payloads, unknowns dropped', () => {
    expect(assetListColumns(undefined)).toEqual(['category', 'location', 'acquired', 'cost', 'nbv', 'status']);
    expect(assetListColumns(['nbv', 'location', 'ghost'])).toEqual(['location', 'nbv']);
    expect(acquisitionYears([{ acquisitionDate: '2024-01-02' }, { acquisitionDate: '2025-03-04' }, { acquisitionDate: '2024-09-09' }])).toEqual(['2025', '2024']);
    expect(peopleOf({ members: [{ userId: 'u1', displayName: '', email: 'x@example.ch', kind: 'human' }] })).toEqual([{ value: 'u1', label: 'x@example.ch' }]);
  });
});

describe('D241 the row detail', () => {
  it('?asset=<id> opens that asset below its row, with its facts and its files (entity kind asset)', async () => {
    const asked: Asked = [];
    mount(base({ asset_list: ok({ assets: [ASSET({ locationId: 'aloc_1', responsibleUserId: 'u_anna', barcode: 'B-77' })], total: 1 }) }), asked, '/assets?asset=as_1');
    const detail = await screen.findByText('B-77');
    const panel = detail.closest('.fa-row-detail') as HTMLElement;
    expect(within(panel).getByText('LAGER Lager Ost')).toBeInTheDocument();
    expect(within(panel).getByText('Anna Muster')).toBeInTheDocument();
    // Pick A: the files are the asset's step Dateien, beside its facts.
    await userEvent.setup().click(within(panel).getByRole('button', { name: de.assets.row.part.files }));
    await waitFor(() => expect(asked.some((a) => a.action === 'files_list_linked')).toBe(true));
    const files = asked.find((a) => a.action === 'files_list_linked')?.input ?? {};
    expect(files.entityKind).toBe('asset');
    expect(files.entityId).toBe('as_1');
  });
});

describe('D241 selection', () => {
  const two = () => ok({ assets: [ASSET(), ASSET({ id: 'as_2', number: 'FA-0002', name: 'Stapler', status: 'draft' })], total: 2 });

  it('two selected assets move in ONE asset_transfer; archive and dispose stay hidden while assets.bulk_actions is off', async () => {
    const asked: Asked = [];
    mount(base({ asset_list: two(), asset_transfer: ok({ transactions: [], assets: [], summary: { transferred: 2, failed: 0 } }) }), asked);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('checkbox', { name: 'FA-0001 auswählen' }));
    await user.click(screen.getByRole('checkbox', { name: 'FA-0002 auswählen' }));
    const bar = screen.getByRole('toolbar', { name: de.assets.bulk.label });
    expect(within(bar).queryByRole('button', { name: de.assets.register.archive })).toBeNull();
    await user.click(within(bar).getByRole('button', { name: de.assets.transfer.action }));
    await pickOption(user, de.assets.transfer.toLocation, LOC.id);
    await user.click(screen.getByText(de.assets.transfer.confirm));
    await waitFor(() => expect(asked.some((a) => a.action === 'asset_transfer')).toBe(true));
    expect(asked.filter((a) => a.action === 'asset_transfer')).toHaveLength(1);
    expect(asked.find((a) => a.action === 'asset_transfer')?.input.assetIds).toEqual(['as_1', 'as_2']);
  });

  it('under assets.bulk_actions the selection archives one asset after the other, each its own call', async () => {
    const asked: Asked = [];
    mount(base({ asset_list: two(), settings_get: ok({ setting: { key: 'assets.bulk_actions', value: true } }), asset_archive: ok({}) }), asked);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('checkbox', { name: 'FA-0001 auswählen' }));
    await user.click(screen.getByRole('checkbox', { name: 'FA-0002 auswählen' }));
    const bar = screen.getByRole('toolbar', { name: de.assets.bulk.label });
    await user.click(within(bar).getByRole('button', { name: de.assets.register.archive }));
    const dialog = screen.getByRole('alertdialog');
    await user.click(within(dialog).getByRole('button', { name: de.assets.register.archive }));
    await waitFor(() => expect(asked.filter((a) => a.action === 'asset_archive')).toHaveLength(2));
    expect(asked.filter((a) => a.action === 'asset_archive').map((a) => a.input.assetId)).toEqual(['as_1', 'as_2']);
    expect(await screen.findByRole('list', { name: de.assets.bulk.outcome })).toBeInTheDocument();
  });

  it('the transfer drawer picks the responsible person; it is never typed', async () => {
    const asked: Asked = [];
    mount(base({ asset_transfer_history: ok({ transfers: [] }), asset_transfer: ok({}) }), asked);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /^Aktionen für Anlage/ }));
    await user.click(screen.getByRole('menuitem', { name: de.assets.transfer.action }));
    await pickOption(user, de.assets.transfer.toResponsible, 'u_anna');
    await user.click(screen.getByText(de.assets.transfer.confirm));
    await waitFor(() => expect(asked.some((a) => a.action === 'asset_transfer')).toBe(true));
    expect(asked.find((a) => a.action === 'asset_transfer')?.input.toResponsibleUserId).toBe('u_anna');
  });

  it('under assets.bulk_actions the selection disposes one asset after the other, each with its own preview and call', async () => {
    const asked: Asked = [];
    mount(
      base({
        asset_list: ok({
          assets: [ASSET({ status: 'active' }), ASSET({ id: 'as_2', number: 'FA-0002', name: 'Stapler', status: 'active' })],
          total: 2,
        }),
        list_accounts: ok({ accounts: listAccountsFixture.accounts }),
        settings_get: ok({ setting: { key: 'assets.bulk_actions', value: true } }),
        list_documents: ok({ documents: [] }),
        list_payments: ok({ payments: [] }),
        asset_disposal_preview: ok({ preview: { journal_lines: [], warnings: [] } }),
        asset_dispose: ok({}),
      }),
      asked,
    );
    const user = userEvent.setup();
    await user.click(await screen.findByRole('checkbox', { name: 'FA-0001 auswählen' }));
    await user.click(screen.getByRole('checkbox', { name: 'FA-0002 auswählen' }));
    await user.click(within(screen.getByRole('toolbar', { name: de.assets.bulk.label })).getByRole('button', { name: de.assets.disposal.action }));
    const first = await screen.findByRole('region', { name: de.assets.disposal.title });
    expect(within(first).getByText(/1 von 2/)).toBeInTheDocument();
    await pickOption(user, de.assets.disposal.gainLossAccount, LOSS_ID);
    await user.click(screen.getByRole('button', { name: de.assets.disposal.post }));
    await waitFor(() => expect(asked.filter((a) => a.action === 'asset_dispose')).toHaveLength(1));
    expect(await screen.findByText(/2 von 2/)).toBeInTheDocument();
    await pickOption(user, de.assets.disposal.gainLossAccount, LOSS_ID);
    await user.click(screen.getByRole('button', { name: de.assets.disposal.post }));
    await waitFor(() => expect(asked.filter((a) => a.action === 'asset_dispose')).toHaveLength(2));
    expect(asked.filter((a) => a.action === 'asset_dispose').map((a) => a.input.assetId)).toEqual(['as_1', 'as_2']);
    expect(asked.filter((a) => a.action === 'asset_disposal_preview').map((a) => a.input.assetId)).toEqual(expect.arrayContaining(['as_1', 'as_2']));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });
});

describe('D241 filters, columns and the settings icon', () => {
  const three = () =>
    ok({
      assets: [
        ASSET({ locationId: 'aloc_1', responsibleUserId: 'u_anna' }),
        ASSET({ id: 'as_2', number: 'FA-0002', name: 'Stapler', acquisitionDate: '2024-02-01' }),
        ASSET({ id: 'as_3', number: 'FA-0003', name: 'Regal', acquisitionDate: '2024-06-01', serialNumber: 'SN-9' }),
      ],
      total: 3,
    });

  it('the acquisition year filter keeps the rows of that year', async () => {
    mount(base({ asset_list: three() }), []);
    const user = userEvent.setup();
    await screen.findByText('FA-0003');
    await user.click(screen.getByRole('button', { name: 'Filter hinzufügen' }));
    await user.click(screen.getByRole('menuitem', { name: `${de.assets.register.filter.year}: 2024` }));
    await waitFor(() => expect(screen.queryByText('FA-0001')).toBeNull());
    expect(screen.getByText('FA-0002')).toBeInTheDocument();
    expect(screen.getByText('FA-0003')).toBeInTheDocument();
  });

  it('the location and responsible filters keep the asset that is there and answered for', async () => {
    mount(base({ asset_list: three() }), []);
    const user = userEvent.setup();
    await screen.findByText('FA-0003');
    await user.click(screen.getByRole('button', { name: 'Filter hinzufügen' }));
    await user.click(screen.getByRole('menuitem', { name: 'Anna Muster' }));
    await waitFor(() => expect(screen.queryByText('FA-0002')).toBeNull());
    expect(screen.getByText('FA-0001')).toBeInTheDocument();
  });

  it('a column chip in the view gear adds the serial number column', async () => {
    mount(base({ asset_list: three() }), []);
    const user = userEvent.setup();
    await screen.findByText('FA-0003');
    expect(screen.queryByRole('columnheader', { name: de.assets.register.col.serial })).toBeNull();
    await user.click(screen.getByRole('button', { name: new RegExp(`^${de.assets.register.view}`) }));
    await user.click(screen.getByRole('button', { name: de.assets.register.col.serial }));
    expect(await screen.findByRole('columnheader', { name: de.assets.register.col.serial })).toBeInTheDocument();
    expect(screen.getByText('SN-9')).toBeInTheDocument();
  });

  it('the header carries one cog, the page gear, and it opens the settings screen on the Anlagen rows', async () => {
    render(
      <TillClientProvider client={new TillClient(transport(base(), []))}>
        <I18nProvider>
          <WorkspaceProvider initialId="ws_test">
            <MemoryRouter initialEntries={['/assets']}>
              <Routes>
                <Route path="/assets" element={<AssetRegister />} />
                <Route path="/settings/:area" element={<SettingsProbe />} />
              </Routes>
            </MemoryRouter>
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>,
    );
    await screen.findByText('FA-0001');
    // One cog in the header: the page gear, and the Anlagen settings inside it.
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: new RegExp(`^${de.assets.register.view}`) }));
    await user.click(await screen.findByRole('link', { name: de.assets.settings.context }));
    expect(await screen.findByTestId('settings-probe')).toHaveTextContent('/settings/buchhaltung?focus=assets.proceeds_check');
  });
});

describe('the kept layout C, assets.page_layout split', () => {
  it('the gear switches to a list beside the whole asset; the Anlagespiegel stands there while none is chosen', async () => {
    const asked: Asked = [];
    mount(
      base({
        asset_list: ok({ assets: [ASSET({ status: 'active' }), ASSET({ id: 'as_2', number: 'FA-0002', name: 'Stapler', status: 'active' })], total: 2 }),
        asset_schedule_report: ok({ categories: [], total: {}, reconciles: true }),
        asset_ledger_get: ok({ transactions: [] }),
        asset_transfer_history: ok({ transfers: [] }),
      }),
      asked,
      '/assets',
      true,
    );
    const user = userEvent.setup();
    await screen.findByText('FA-0002');
    await user.click(screen.getByRole('button', { name: new RegExp(`^${de.assets.register.view}`) }));
    await user.click(await screen.findByRole('radio', { name: 'Nebeneinander' }));
    const list = await screen.findByRole('list', { name: de.assets.register.title });
    expect(await screen.findByRole('region', { name: de.assets.reports.tab.schedule })).toBeInTheDocument();
    await waitFor(() => expect(asked.some((a) => a.action === 'asset_schedule_report')).toBe(true));
    await user.click(within(list).getByRole('button', { name: /FA-0002/ }));
    const record = await screen.findByRole('article', { name: 'FA-0002 Stapler' });
    // Every part at once, no steps: plan, movements, transfers, maintenance, files, disposal.
    for (const part of ['plan', 'mov', 'trf', 'mnt', 'files', 'disp'] as const) {
      expect(within(record).getAllByRole('region', { name: de.assets.row.part[part] }).length).toBeGreaterThan(0);
    }
    await waitFor(() => expect(asked.some((a) => a.action === 'asset_ledger_get' && a.input.assetId === 'as_2')).toBe(true));
    expect(within(record).queryByRole('group', { name: /^Teile von/ })).toBeNull();
    // Back to the owner's pick, so the person's choice does not outlive this test.
    await user.click(screen.getByRole('button', { name: new RegExp(`^${de.assets.register.view}`) }));
    await user.click(await screen.findByRole('radio', { name: 'Liste' }));
    expect((await screen.findAllByRole('table')).length).toBeGreaterThan(0);
  });
});
