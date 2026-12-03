/**
 * D241 (an-ch-leasing, an-ch-capitalise-min, the method picker): the acquire drawer and the master form say the
 * engine's refusals as sentences, never as codes.
 *  - `asset_leased_not_capitalised`: a leased asset is not capitalised (unless `assets.leased_capitalise` allows it).
 *  - `below_capitalisation_threshold`: below `assets.capitalise_min_rappen` the purchase is an expense; one case may
 *    be capitalised anyway, which sends `capitaliseBelowThreshold` with the reason the engine requires.
 *  - `method_disabled`: the master form names a switched-off depreciation method in words.
 *
 * `list_accounts` is the pinned recording. Fixtures are synthetic.
 */
import { describe, it, expect } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { AssetRegister, acquireRefusalKey, capitaliseFields } from './AssetRegister';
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

const acc = (n: string): string => listAccountsFixture.accounts.find((a) => a.number === n)?.id ?? '';

const ASSET = {
  id: 'as_4',
  number: 'FA-0004',
  name: 'Bürostuhl',
  categoryId: 'ac_1',
  status: 'draft',
  acquisitionDate: '2026-05-04',
  acquisitionCostRappen: 45000,
  residualValueRappen: 0,
  usefulLifeMonths: 60,
  depreciationMethod: 'straight_line',
  glAssetAccountId: acc('1510'),
  glAccumDeprAccountId: acc('1519'),
  glDeprExpenseAccountId: acc('6800'),
  accumulatedDeprRappen: 0,
  netBookValueRappen: 45000,
};

const base = (over: Canned = {}): Canned => ({
  asset_list: ok({ assets: [ASSET], total: 1 }),
  asset_category_list: ok({ categories: [{ id: 'ac_1', code: 'MOB', name: 'Mobiliar' }] }),
  list_accounts: ok({ accounts: listAccountsFixture.accounts }),
  asset_location_list: ok({ locations: [] }),
  list_cost_centers: ok({ costCenters: [] }),
  list_members: ok({ members: [] }),
  list_contacts: ok({ contacts: [] }),
  settings_get: ok({ setting: { value: false } }),
  forms_get: ok({ form: { groups: [] } }),
  vat_codes: ok({ taxCodes: [] }),
  list_vendor_bills: ok({ bills: [] }),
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
  const drawer = await screen.findByRole('dialog');
  await pickOption(user, de.assets.acquisition.creditAccount, acc('2000'));
  return drawer;
}

describe('D241 acquire refusals as sentences', () => {
  it('a leased asset is said in words, never as the code', async () => {
    mount(base({ asset_acquire: reject('asset_leased_not_capitalised', { assetId: 'as_4' }) }), []);
    const user = userEvent.setup();
    const drawer = await openAcquire(user);
    await user.click(within(drawer).getByRole('button', { name: de.assets.acquisition.post }));
    expect(await within(drawer).findByText(de.assets.acquisition.refusal.asset_leased_not_capitalised)).toBeInTheDocument();
    expect(within(drawer).queryByText(/asset_leased_not_capitalised/)).toBeNull();
  });

  it('below the threshold the drawer says so, and one case capitalises anyway with its reason', async () => {
    const asked: Asked = [];
    mount(
      base({
        asset_acquire: (input) =>
          input.capitaliseBelowThreshold === true ? ok({ asset: ASSET }) : reject('below_capitalisation_threshold', { amountRappen: 45000, thresholdRappen: 100000, hint: 'book_as_expense' }),
      }),
      asked,
    );
    const user = userEvent.setup();
    const drawer = await openAcquire(user);
    const post = within(drawer).getByRole('button', { name: de.assets.acquisition.post });
    await user.click(post);
    const below = await within(drawer).findByTestId('fa-acq-below');
    expect(below.textContent).toMatch(/1.000\.00/);
    expect(below.textContent).toContain('Buche den Kauf als Aufwand');
    expect(within(drawer).queryByText(/below_capitalisation_threshold/)).toBeNull();
    await user.click(within(below).getByRole('checkbox', { name: de.assets.acquisition.capitaliseAnyway }));
    expect(post).toBeDisabled();
    await user.type(within(drawer).getByLabelText(de.assets.acquisition.capitaliseReason), 'Teil einer Büroeinrichtung');
    expect(post).toBeEnabled();
    await user.click(post);
    await waitFor(() => expect(asked.filter((a) => a.action === 'asset_acquire')).toHaveLength(2));
    const second = asked.filter((a) => a.action === 'asset_acquire')[1]?.input ?? {};
    expect(second).toMatchObject({ capitaliseBelowThreshold: true, capitaliseBelowThresholdReason: 'Teil einer Büroeinrichtung', acquisitionCostRappen: 45000 });
    expect(asked.filter((a) => a.action === 'asset_acquire')[0]?.input.capitaliseBelowThreshold).toBeUndefined();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('a switched-off method on the master form is said in words', async () => {
    mount(
      base({
        asset_list: ok({ assets: [], total: 0 }),
        asset_category_resolve_defaults: ok({ defaults: { depreciationMethod: 'straight_line', usefulLifeMonths: 60 } }),
        asset_create: reject('method_disabled', { depreciationMethod: 'straight_line' }),
        forms_get: ok({ form: { groups: [{ key: 'basics', label: { en: 'Basics', 'de-CH': 'Stamm' }, hiddenBy: null, personMayHide: false }] } }),
      }),
      [],
    );
    const user = userEvent.setup();
    await user.click(await screen.findByText(de.assets.register.empty.cta));
    const drawer = await screen.findByRole('dialog');
    await pickOption(user, de.assets.register.field.category, 'ac_1');
    await user.type(within(drawer).getByLabelText(de.assets.register.field.name), 'Lieferwagen');
    await user.click(within(drawer).getByRole('button', { name: de.assets.register.save }));
    expect(await within(drawer).findByText(de.assets.acquisition.refusal.method_disabled)).toBeInTheDocument();
  });
});

describe('D241 acquire refusals (pure)', () => {
  it('maps each refusal to its sentence and the reason refusal to the reason field', () => {
    expect(acquireRefusalKey({ ok: false, error: 'asset_leased_not_capitalised' } as never)).toBe('assets.acquisition.refusal.asset_leased_not_capitalised');
    expect(acquireRefusalKey({ ok: false, error: 'invalid_input', field: 'capitaliseBelowThresholdReason' } as never)).toBe(
      'assets.acquisition.refusal.capitaliseBelowThresholdReason',
    );
    expect(acquireRefusalKey({ ok: false, error: 'invalid_cost' } as never)).toBeNull();
    expect(acquireRefusalKey(null)).toBeNull();
  });

  it('sends the override only while it is chosen', () => {
    expect(capitaliseFields({ capitaliseAnyway: false, capitaliseReason: 'x' })).toEqual({});
    expect(capitaliseFields({ capitaliseAnyway: true, capitaliseReason: ' Grund ' })).toEqual({ capitaliseBelowThreshold: true, capitaliseBelowThresholdReason: 'Grund' });
  });
});
