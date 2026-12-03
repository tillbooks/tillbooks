/**
 * D241 (area 11 Anlagen, an-acq-vat): the acquire drawer claims the input tax of a purchase. A Vorsteuer code
 * prefills the Vorsteuer from its rate on the cost (editable), the preview adds the Vorsteuer debit and the
 * gross credit, and `asset_acquire` gets `taxCode`, `inputTaxRappen` and `vatAccountId`. The refusal
 * `input_tax_not_claimable` (a Saldo or unregistered book) is a sentence on the MWST field. Without VAT codes
 * the field is not drawn.
 *
 * The engine answers are mocked the way every surface test mocks its calls. Fixtures are synthetic.
 */
import { describe, it, expect } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { AssetRegister, inputTaxFields, inputTaxOf } from './AssetRegister';
import de from './messages.de-CH.json';
import listAccountsFixture from '../Accounts/list-accounts.fixture.json';

type Asked = Array<{ action: string; input: Record<string, unknown> }>;
type Canned = Record<string, RestResponse | ((input: Record<string, unknown>) => RestResponse)>;

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });
const reject = (error: string, extra: Record<string, unknown> = {}): RestResponse => ({ status: 409, body: { ok: false, error, ...extra } });

function transport(canned: Canned, asked: Asked): Transport {
  return async (action, input) => {
    asked.push({ action, input: input ?? {} });
    const entry = canned[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input ?? {}) : entry;
  };
}

/** The id of an account of the pinned recording, by its number. */
function acc(n: string): string {
  return listAccountsFixture.accounts.find((a) => a.number === n)?.id ?? '';
}

const ASSET = {
  id: 'as_5',
  number: 'FA-0005',
  name: 'CNC-Drehbank',
  categoryId: 'ac_1',
  status: 'draft',
  acquisitionDate: '2026-04-14',
  acquisitionCostRappen: 4200000,
  residualValueRappen: 0,
  usefulLifeMonths: 96,
  depreciationMethod: 'straight_line',
  glAssetAccountId: acc('1500'),
  glAccumDeprAccountId: acc('1509'),
  glDeprExpenseAccountId: acc('6800'),
  accumulatedDeprRappen: 0,
  netBookValueRappen: 4200000,
};

/** The pinned `list_accounts` recording (the KMU chart, 1170 and 1171 both in it), never a hand-typed chart. */
const ACCOUNTS = listAccountsFixture.accounts;
const CREDITOR = acc('2000');
const VST_INVEST = acc('1171');

const CODES = [
  { code: 'VSTI81', kind: 'input', rateBp: 810, label: 'Vorsteuer Investitionen', active: true, formLine: '405' },
  { code: 'UST81', kind: 'output', rateBp: 810, label: 'Umsatzsteuer', active: true, formLine: '303' },
];

const base = (over: Canned = {}): Canned => ({
  asset_list: ok({ assets: [ASSET], total: 1 }),
  asset_category_list: ok({ categories: [{ id: 'ac_1', code: 'MASCH', name: 'Maschinen' }] }),
  list_accounts: ok({ accounts: ACCOUNTS }),
  asset_location_list: ok({ locations: [] }),
  list_cost_centers: ok({ costCenters: [] }),
  list_members: ok({ members: [] }),
  list_contacts: ok({ contacts: [] }),
  settings_get: ok({ setting: { value: false } }),
  forms_get: ok({ form: { groups: [] } }),
  vat_codes: ok({ taxCodes: CODES }),
  ...over,
});

function mount(canned: Canned, asked: Asked) {
  return render(
    <TillClientProvider client={new TillClient(transport(canned, asked))}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <MemoryRouter initialEntries={['/assets']}>
            <AssetRegister />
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

async function openAcquire(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole('button', { name: /^Aktionen für Anlage/ }));
  await user.click(screen.getByRole('menuitem', { name: de.assets.acquisition.record }));
  return screen.findByRole('dialog');
}

async function pickVorsteuer(user: ReturnType<typeof userEvent.setup>, drawer: HTMLElement) {
  await user.click(await within(drawer).findByRole('button', { name: de.assets.acquisition.taxCode }));
  const option = screen.getAllByRole('option').find((o) => /Vorsteuer/.test(o.textContent ?? '') && /8\.1/.test(o.textContent ?? ''));
  if (option === undefined) throw new Error('no Vorsteuer 8.1 option');
  await user.click(option);
}

describe('D241 an-acq-vat: the input tax on the acquire drawer', () => {
  it('a Vorsteuer code prefills the tax from its rate, the preview books it, and the acquire sends the three fields', async () => {
    const asked: Asked = [];
    mount(base({ asset_acquire: ok({ asset: ASSET }) }), asked);
    const user = userEvent.setup();
    const drawer = await openAcquire(user);
    await pickOption(user, de.assets.acquisition.creditAccount, CREDITOR);
    expect(within(drawer).queryByLabelText(de.assets.acquisition.inputTax)).toBeNull();
    await pickVorsteuer(user, drawer);
    const tax = within(drawer).getByLabelText(de.assets.acquisition.inputTax);
    expect(tax).toHaveValue(3402);
    const vatLine = within(drawer).getByTestId('fa-acq-vat-line');
    expect(vatLine).toHaveTextContent('1171 Vorsteuer auf Investitionen und übrigem Betriebsaufwand');
    expect(vatLine).toHaveTextContent("3'402.00");
    expect(within(drawer).getByText("CHF 45'402.00")).toBeInTheDocument();
    // The person corrects the tax by hand; the typed value is what posts.
    await user.clear(tax);
    await user.type(tax, '3400');
    await user.click(within(drawer).getByRole('button', { name: de.assets.acquisition.post }));
    await waitFor(() => expect(asked.some((a) => a.action === 'asset_acquire')).toBe(true));
    expect(asked.find((a) => a.action === 'asset_acquire')?.input).toMatchObject({
      assetId: 'as_5',
      acquisitionCostRappen: 4200000,
      creditAccountId: CREDITOR,
      taxCode: 'VSTI81',
      inputTaxRappen: 340000,
      vatAccountId: VST_INVEST,
    });
  });

  it('a Saldo or unregistered book refuses input_tax_not_claimable, said on the MWST field', async () => {
    mount(base({ asset_acquire: reject('input_tax_not_claimable', { vatMethod: 'saldo' }) }), []);
    const user = userEvent.setup();
    const drawer = await openAcquire(user);
    await pickOption(user, de.assets.acquisition.creditAccount, CREDITOR);
    await pickVorsteuer(user, drawer);
    await user.click(within(drawer).getByRole('button', { name: de.assets.acquisition.post }));
    expect(await within(drawer).findByText(de.assets.acquisition.refusal.input_tax_not_claimable)).toBeInTheDocument();
    expect(within(drawer).queryByText(/input_tax_not_claimable/)).toBeNull();
  });

  it('without a code nothing about VAT is sent; without VAT codes the field is not drawn', async () => {
    const asked: Asked = [];
    mount(base({ vat_codes: ok({ taxCodes: [] }), asset_acquire: ok({ asset: ASSET }) }), asked);
    const user = userEvent.setup();
    const drawer = await openAcquire(user);
    await waitFor(() => expect(asked.some((a) => a.action === 'vat_codes')).toBe(true));
    expect(within(drawer).queryByRole('button', { name: de.assets.acquisition.taxCode })).toBeNull();
    await pickOption(user, de.assets.acquisition.creditAccount, CREDITOR);
    await user.click(within(drawer).getByRole('button', { name: de.assets.acquisition.post }));
    await waitFor(() => expect(asked.some((a) => a.action === 'asset_acquire')).toBe(true));
    const call = asked.find((a) => a.action === 'asset_acquire')?.input ?? {};
    expect(call).not.toHaveProperty('taxCode');
    expect(call).not.toHaveProperty('inputTaxRappen');
  });
});

describe('D241 an-acq-vat (pure)', () => {
  it('the tax follows the rate of the purchase date; a zero-rate Vorsteuer code is the Normalsatz', () => {
    expect(inputTaxOf(100000, { code: 'V', kind: 'input', rateBp: 810, label: '' }, '2026-04-14')).toBe(8100);
    expect(inputTaxOf(100000, { code: 'V', kind: 'input', rateBp: 0, label: '' }, '2026-04-14')).toBe(8100);
    expect(inputTaxOf(100000, undefined, '2026-04-14')).toBe(0);
    expect(inputTaxFields({ taxCode: '', inputTaxMajor: '5', vatAccountId: 'x' })).toEqual({});
    expect(inputTaxFields({ taxCode: 'V', inputTaxMajor: '81.00', vatAccountId: '' })).toEqual({ taxCode: 'V', inputTaxRappen: 8100 });
  });
});
