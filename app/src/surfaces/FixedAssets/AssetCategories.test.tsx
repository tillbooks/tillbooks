/**
 * H00, the Fixed Assets -> Categories surface. The suite follows the Aufgaben/Serien discipline:
 * a GATE claim mounts a real `CapabilitiesProvider` over a transport that answers `whoami`, loading
 * is asserted through the catalogue, and copy is read from the message fragment, never typed here.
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
import AssetCategories from './index';
import de from './messages.de-CH.json';
// The account picker is filled from a RECORDING of the live `list_accounts` answer, never a literal
// of this suite's own invention, so a name the engine spells differently cannot pass here green.
// The recording is pinned value for value by `test/accounts/studio-list-accounts-fixture.test.mjs`.
import listAccountsFixture from '../Accounts/list-accounts.fixture.json';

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

// The three GL accounts a category hangs on, read out of the recorded chart by number so the ids and
// names are the engine's own, not this suite's. 1500 (asset) is the cost account, 1510 (asset) the
// accumulated-depreciation contra, 6800 (expense) the depreciation expense.
const ACCOUNTS = listAccountsFixture.accounts;
const idFor = (number: string): string => {
  const row = ACCOUNTS.find((account) => account.number === number);
  if (row === undefined) throw new Error(`the recorded chart has no account ${number}`);
  return row.id;
};
const ASSET_ACCOUNT_ID = idFor('1500');
const ACCUM_ACCOUNT_ID = idFor('1510');
const EXPENSE_ACCOUNT_ID = idFor('6800');

const CATEGORY = (over: Record<string, unknown> = {}) => ({
  id: 'ac_1',
  code: 'MACH',
  name: 'Maschinen & Anlagen',
  description: null,
  depreciationMethod: 'straight_line',
  usefulLifeMonths: 60,
  residualValuePct: 1000,
  residualValueRappen: null,
  glAssetAccountId: ASSET_ACCOUNT_ID,
  glAccumDeprAccountId: ACCUM_ACCOUNT_ID,
  glDeprExpenseAccountId: EXPENSE_ACCOUNT_ID,
  defaultCostCenterId: null,
  active: true,
  ...over,
});

const whoamiWith = (capabilities: string[]): RestResponse =>
  ok({ actor: 'studio', role: null, isMember: true, provisioned: true, memberId: 'm1', userId: 'u1', capabilities });

const baseCanned = (): Canned => ({
  whoami: whoamiWith(['read_master_data', 'manage_master_data']),
  asset_category_list: ok({ categories: [CATEGORY()] }),
  list_accounts: ok({ accounts: ACCOUNTS }),
  list_cost_centers: ok({ costCenters: [] }),
});

function tree(canned: Canned, workspaceId: string | null, withProvider: boolean) {
  const inner = (
    <MemoryRouter>
      <AssetCategories />
    </MemoryRouter>
  );
  return (
    <TillClientProvider client={new TillClient(fakeTransport(canned))}>
      <I18nProvider>
        <WorkspaceProvider initialId={workspaceId}>
          {withProvider ? <CapabilitiesProvider>{inner}</CapabilitiesProvider> : inner}
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>
  );
}

const renderSurface = (canned: Canned, workspaceId: string | null = 'ws_test') => render(tree(canned, workspaceId, false));
const withCapabilities = (canned: Canned, workspaceId: string | null = 'ws_test') => render(tree(canned, workspaceId, true));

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

describe('AssetCategories, the list', () => {
  it('renders a category row with its code, method and life once loaded', async () => {
    renderSurface(baseCanned());
    expect(await screen.findByText('MACH')).toBeInTheDocument();
    expect(screen.getByText(de.assets.method.straight_line)).toBeInTheDocument();
    expect(screen.getByText('60')).toBeInTheDocument();
    expect(screen.queryByText(de.assets.categories.archived)).toBeNull();
  });

  it('says beside its name only that a category is archived', async () => {
    renderSurface({ ...baseCanned(), asset_category_list: ok({ categories: [CATEGORY({ active: false })] }) });
    expect(await screen.findByText(de.assets.categories.archived)).toBeInTheDocument();
  });

  it('renders a fixed residual value through formatMoney, grouped de-CH', async () => {
    // 100_000 Rappen = CHF 1'000.00: proves the residual-Rappen branch groups thousands (K-71) and
    // no longer hand-rolls an ungrouped `CHF 1000.00`. Double-quoted so the apostrophe survives.
    const canned = { ...baseCanned(), asset_category_list: ok({ categories: [CATEGORY({ residualValuePct: 0, residualValueRappen: 100000 })] }) };
    renderSurface(canned);
    expect(await screen.findByText("CHF 1'000.00")).toBeInTheDocument();
  });

  it('shows the empty state with a create CTA when there are no categories', async () => {
    renderSurface({ ...baseCanned(), asset_category_list: ok({ categories: [] }) });
    expect(await screen.findByText(de.assets.categories.empty.title)).toBeInTheDocument();
    expect(screen.getByText(de.assets.categories.empty.cta)).toBeInTheDocument();
  });

  it('surfaces a transport failure with a retry', async () => {
    renderSurface({ ...baseCanned(), asset_category_list: reject('boom', {}, 500) });
    expect(await screen.findByText(de.assets.categories.error.transport)).toBeInTheDocument();
  });
});

describe('AssetCategories, create', () => {
  it('opens the drawer, submits a create, and re-reads on success', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const canned: Canned = {
      ...baseCanned(),
      asset_category_list: ok({ categories: [] }),
      asset_category_create: ok({ category: CATEGORY() }),
    };
    render(
      <TillClientProvider client={new TillClient(fakeTransport(canned, asked))}>
        <I18nProvider>
          <WorkspaceProvider initialId="ws_test">
            <MemoryRouter>
              <AssetCategories />
            </MemoryRouter>
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>,
    );
    const user = userEvent.setup();
    await user.click(await screen.findByText(de.assets.categories.empty.cta));
    await user.type(screen.getByLabelText(de.assets.categories.field.code), 'IT');
    await user.type(screen.getByLabelText(de.assets.categories.field.name), 'Informatik');
    await pickOption(user, de.assets.categories.field.assetAccount, ASSET_ACCOUNT_ID);
    await pickOption(user, de.assets.categories.field.accumAccount, ACCUM_ACCOUNT_ID);
    await pickOption(user, de.assets.categories.field.expenseAccount, EXPENSE_ACCOUNT_ID);
    await user.type(screen.getByLabelText(de.assets.categories.field.life), '36');
    await user.click(screen.getByText(de.assets.categories.save));
    await waitFor(() => expect(asked.some((a) => a.action === 'asset_category_create')).toBe(true));
    const call = asked.find((a) => a.action === 'asset_category_create');
    expect(call?.input.code).toBe('IT');
    expect(call?.input.glAssetAccountId).toBe(ASSET_ACCOUNT_ID);
    expect(call?.input.idempotencyKey).toBeTypeOf('string');
  });

  it('surfaces the engine rejection in the drawer without closing it', async () => {
    const canned: Canned = {
      ...baseCanned(),
      asset_category_list: ok({ categories: [] }),
      asset_category_create: reject('duplicate_code'),
    };
    renderSurface(canned);
    const user = userEvent.setup();
    await user.click(await screen.findByText(de.assets.categories.empty.cta));
    await user.type(screen.getByLabelText(de.assets.categories.field.code), 'MACH');
    await user.type(screen.getByLabelText(de.assets.categories.field.name), 'X');
    await pickOption(user, de.assets.categories.field.assetAccount, ASSET_ACCOUNT_ID);
    await pickOption(user, de.assets.categories.field.accumAccount, ACCUM_ACCOUNT_ID);
    await pickOption(user, de.assets.categories.field.expenseAccount, EXPENSE_ACCOUNT_ID);
    await user.type(screen.getByLabelText(de.assets.categories.field.life), '12');
    await user.click(screen.getByText(de.assets.categories.save));
    expect(await screen.findByText(de.errors.duplicate_code)).toBeInTheDocument();
    // drawer still open
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });
});

describe('AssetCategories, archive', () => {
  it('confirms then calls asset_category_archive', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const canned: Canned = { ...baseCanned(), asset_category_archive: ok({ category: CATEGORY({ active: false }) }) };
    render(
      <TillClientProvider client={new TillClient(fakeTransport(canned, asked))}>
        <I18nProvider>
          <WorkspaceProvider initialId="ws_test">
            <MemoryRouter>
              <AssetCategories />
            </MemoryRouter>
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>,
    );
    const user = userEvent.setup();
    await screen.findByText('MACH');
    await user.click(screen.getByRole('button', { name: /^Aktionen für Kategorie/ })); // K-21: the row overflow
    await user.click(screen.getByRole('menuitem', { name: de.assets.categories.archive }));
    // the confirm dialog's Archive button
    const dialog = screen.getByRole('alertdialog');
    await user.click(within(dialog).getByRole('button', { name: de.assets.categories.archive }));
    await waitFor(() => expect(asked.some((a) => a.action === 'asset_category_archive')).toBe(true));
  });
});

describe('AssetCategories, D241 rate, property kind, Saldo rate and ESTV class', () => {
  function mountWith(canned: Canned, asked: Array<{ action: string; input: Record<string, unknown> }>) {
    render(
      <TillClientProvider client={new TillClient(fakeTransport(canned, asked))}>
        <I18nProvider>
          <WorkspaceProvider initialId="ws_test">
            <MemoryRouter>
              <AssetCategories />
            </MemoryRouter>
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>,
    );
  }

  it('an edit shows the stored rate and facts as percent, a declining category without a rate cannot be saved, and the patch sends bp', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    mountWith(
      {
        ...baseCanned(),
        asset_category_list: ok({
          categories: [CATEGORY({ depreciationMethod: 'declining_balance', decliningRateBp: 4000, vatPropertyKind: 'movable', saldoRateBp: 210, estvClass: 'Fahrzeuge', taxMaxRateBp: 4000 })],
        }),
        asset_category_update: ok({ category: CATEGORY() }),
      },
      asked,
    );
    const user = userEvent.setup();
    const row = await screen.findByText('MACH');
    // the list shows the rate
    expect(within(row.closest('tr') as HTMLElement).getByText('40 %')).toBeInTheDocument();
    await user.click(row);
    const rate = screen.getByLabelText(de.assets.form.field.decliningRate);
    expect(rate).toHaveValue(40);
    expect(screen.getByLabelText(de.assets.categories.field.saldoRate)).toHaveValue(2.1);
    expect(screen.getByLabelText(de.assets.categories.field.estvClass)).toHaveValue('Fahrzeuge');
    await user.clear(rate);
    expect(screen.getByText(de.assets.categories.save)).toBeDisabled();
    await user.type(rate, '30');
    await pickOption(user, de.assets.form.field.propertyKind, 'immovable');
    await user.click(screen.getByText(de.assets.categories.save));
    await waitFor(() => expect(asked.some((a) => a.action === 'asset_category_update')).toBe(true));
    const patch = asked.find((a) => a.action === 'asset_category_update')?.input.patch as Record<string, unknown>;
    // Only what was changed; the Saldo rate, the ESTV class and its maximum stay as stored.
    expect(patch).toEqual({ decliningRateBp: 3000, vatPropertyKind: 'immovable' });
  });

  it('a create names only the facts that are set', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    mountWith({ ...baseCanned(), asset_category_list: ok({ categories: [] }), asset_category_create: ok({ category: CATEGORY() }) }, asked);
    const user = userEvent.setup();
    await user.click(await screen.findByText(de.assets.categories.empty.cta));
    await user.type(screen.getByLabelText(de.assets.categories.field.code), 'BUERO');
    await user.type(screen.getByLabelText(de.assets.categories.field.name), 'Büromaschinen');
    await user.type(screen.getByLabelText(de.assets.categories.field.saldoRate), '6.2');
    await user.click(screen.getByText(de.assets.categories.save));
    await waitFor(() => expect(asked.some((a) => a.action === 'asset_category_create')).toBe(true));
    const call = asked.find((a) => a.action === 'asset_category_create')?.input ?? {};
    expect(call.saldoRateBp).toBe(620);
    expect('decliningRateBp' in call).toBe(false);
    expect('vatPropertyKind' in call).toBe(false);
  });
});

describe('AssetCategories, what is stored is shown and stays', () => {
  // A row of the recorded chart, archived here: its number and name stay the engine's own.
  const OLD_ACCOUNT_ID = idFor('1540');
  const OLD_ACCOUNT_SHOWN = '1540 Werkzeuge und Geräte';
  const WITH_OLD_ACCOUNT = ACCOUNTS.map((account) => (account.id === OLD_ACCOUNT_ID ? { ...account, archived: true } : account));
  const STORED = CATEGORY({
    depreciationMethod: 'immediate', decliningRateBp: 2500, residualValuePct: 0, residualValueRappen: 50000,
    description: 'Text', glAssetAccountId: OLD_ACCOUNT_ID, glAccumDeprAccountId: EXPENSE_ACCOUNT_ID, defaultCostCenterId: 'cc_alt',
  });
  const methods = (immediate: boolean) =>
    ok({ methods: ['straight_line', 'declining_balance', 'units_of_production', 'none', 'immediate'].map((key) => ({ key, enabled: key !== 'immediate' || immediate })) });
  function mountStored(asked: Array<{ action: string; input: Record<string, unknown> }>, category: Record<string, unknown> = STORED, immediate = false) {
    render(
      <TillClientProvider
        client={
          new TillClient(
            fakeTransport(
              {
                ...baseCanned(),
                asset_category_list: ok({ categories: [category] }),
                asset_depreciation_methods: methods(immediate),
                list_accounts: ok({ accounts: WITH_OLD_ACCOUNT }),
                list_cost_centers: ok({ costCenters: [{ id: 'cc_alt', code: 'ALT', name: 'Rösterei alt', archived: true }] }),
                asset_category_update: ok({ category }),
              },
              asked,
            ),
          )
        }
      >
        <I18nProvider>
          <WorkspaceProvider initialId="ws_test">
            <MemoryRouter>
              <AssetCategories />
            </MemoryRouter>
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>,
    );
  }
  const F = de.assets.categories.field;
  const shown = (name: string) => screen.getByRole('combobox', { name }).textContent;
  const patchOf = (asked: Array<{ action: string; input: Record<string, unknown> }>) => asked.find((a) => a.action === 'asset_category_update')?.input.patch;

  it('a new name sends the name alone, and every stored value stands in its field', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    mountStored(asked);
    const user = userEvent.setup();
    await user.click(await screen.findByText('MACH'));
    expect(shown(F.method)).toBe(de.assets.method.immediate);
    expect(screen.getByLabelText(de.assets.form.field.decliningRate)).toHaveValue(25);
    expect(screen.getByLabelText(de.assets.form.field.residual)).toHaveValue(500);
    expect(shown(F.assetAccount)).toBe(OLD_ACCOUNT_SHOWN);
    expect(shown(F.accumAccount)).toMatch(/^6800 /);
    expect(shown(F.costCenter)).toBe('ALT Rösterei alt');
    const name = screen.getByRole('textbox', { name: F.name });
    await user.clear(name);
    await user.type(name, 'Röster');
    await user.click(screen.getByText(de.assets.categories.save));
    await waitFor(() => expect(patchOf(asked)).toBeDefined());
    expect(patchOf(asked)).toEqual({ name: 'Röster' });
  });

  it('says on the (i) why a stored value is no choice any more, and does not offer it for a new category', async () => {
    mountStored([]);
    const user = userEvent.setup();
    await user.click(await screen.findByText('MACH'));
    expect(await screen.findByRole('button', { description: de.assets.form.stored.methodOff })).toBeInTheDocument();
    expect(screen.getAllByRole('button', { description: de.assets.status.archived })).toHaveLength(2);
    expect(screen.getByRole('button', { description: de.errors.invalid_account_type })).toBeInTheDocument();
    await user.click(screen.getByText(de.assets.categories.cancel));
    await user.click(screen.getByRole('button', { name: de.assets.categories.new }));
    for (const [field, gone] of [[F.method, de.assets.method.immediate], [F.assetAccount, OLD_ACCOUNT_SHOWN], [F.costCenter, 'ALT Rösterei alt']] as const) {
      await user.click(screen.getByRole('combobox', { name: field }));
      expect(screen.getAllByRole('option').map((o) => o.textContent)).not.toContain(gone);
      await user.keyboard('{Escape}');
    }
  });

  it('a rate stored on a linear category survives an edit of another field', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    mountStored(asked, CATEGORY({ decliningRateBp: 2500 }));
    const user = userEvent.setup();
    await user.click(await screen.findByText('MACH'));
    await user.type(screen.getByLabelText(F.estvClass), 'Maschinen');
    await user.click(screen.getByText(de.assets.categories.save));
    await waitFor(() => expect(patchOf(asked)).toBeDefined());
    expect(patchOf(asked)).toEqual({ estvClass: 'Maschinen' });
  });

  it('a cleared field is sent as cleared, and the Sofortabschreibung can be chosen once it is switched on', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    mountStored(asked, CATEGORY({ defaultCostCenterId: 'cc_alt' }), true);
    const user = userEvent.setup();
    await user.click(await screen.findByText('MACH'));
    await user.clear(screen.getByLabelText(F.residualPct));
    await pickOption(user, F.costCenter, '');
    await waitFor(async () => {
      await user.click(screen.getByRole('combobox', { name: F.method }));
      expect(screen.getAllByRole('option').map((o) => o.textContent)).toContain(de.assets.method.immediate);
    });
    await user.click(screen.getByRole('option', { name: de.assets.method.immediate }));
    await user.click(screen.getByText(de.assets.categories.save));
    await waitFor(() => expect(patchOf(asked)).toBeDefined());
    expect(patchOf(asked)).toEqual({ depreciationMethod: 'immediate', residualValuePct: null, defaultCostCenterId: null });
  });
});

describe('AssetCategories, the permission gate', () => {
  it('disables the New button for a role without manage_master_data', async () => {
    withCapabilities({ ...baseCanned(), whoami: whoamiWith(['read_master_data']) });
    const newBtn = await screen.findByText(de.assets.categories.new);
    await waitFor(() => expect(newBtn).toBeDisabled());
  });
});

describe('AssetCategories, a half-typed category (D315)', () => {
  it('survives a change of page and is gone once saved', async () => {
    const canned: Canned = { ...baseCanned(), asset_category_list: ok({ categories: [] }), asset_category_create: ok({ category: CATEGORY() }) };
    const open = async () => {
      const page = renderSurface(canned);
      await userEvent.click(await screen.findByText(de.assets.categories.empty.cta));
      return page;
    };
    const name = () => screen.getByLabelText(de.assets.categories.field.name);
    let page = await open();
    await userEvent.type(name(), 'Informatik');
    page.unmount();
    page = await open();
    expect(name()).toHaveValue('Informatik');
    await userEvent.click(screen.getByText(de.assets.categories.save));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await userEvent.click(screen.getByText(de.assets.categories.empty.cta));
    expect(name()).toHaveValue('');
    page.unmount();
    await open();
    expect(name()).toHaveValue('');
  });
});
