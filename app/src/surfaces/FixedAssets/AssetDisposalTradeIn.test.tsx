/**
 * D241 (area 11 Anlagen, an-disp-trade-in): the disposal drawer's Eintausch. Ticked, the amount is the market value
 * (the engine checks the proceeds against it), the counter account is the supplier's, and the preview and the
 * dispose both carry `tradeIn`. The engine's warning is said as its sentence; a warning without one gets the
 * neutral line, never the code.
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
import { AssetRegister, disposalWarningKey, parseDisposalWarnings, tradeInFields } from './AssetRegister';
import de from './messages.de-CH.json';
import listAccountsFixture from '../Accounts/list-accounts.fixture.json';

/** The id of an account of the pinned `list_accounts` recording, by its number. */
function acc(n: string): string {
  return listAccountsFixture.accounts.find((a) => a.number === n)?.id ?? '';
}
const SUPPLIER = acc('2000');
const GAIN = acc('8514');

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

const ASSET = {
  id: 'as_3',
  number: 'FA-0003',
  name: 'Lieferwagen alt',
  categoryId: 'ac_1',
  status: 'active',
  acquisitionDate: '2022-03-01',
  acquisitionCostRappen: 4000000,
  residualValueRappen: 0,
  usefulLifeMonths: 60,
  depreciationMethod: 'straight_line',
  glAssetAccountId: acc('1500'),
  glAccumDeprAccountId: acc('1509'),
  glDeprExpenseAccountId: acc('6800'),
  accumulatedDeprRappen: 3000000,
  netBookValueRappen: 1000000,
};

/** The pinned recording (the KMU chart), never a hand-typed chart. */
const ACCOUNTS = listAccountsFixture.accounts;

function previewWith(warnings: unknown[]) {
  return ok({
    preview: {
      acquisition_cost_rappen: 4000000,
      accumulated_depr_rappen: 3000000,
      net_book_value_rappen: 1000000,
      proceeds_rappen: 1500000,
      gain_loss_rappen: 500000,
      journal_lines: [],
      warnings,
    },
  });
}

const base = (over: Canned = {}): Canned => ({
  asset_list: ok({ assets: [ASSET], total: 1 }),
  asset_category_list: ok({ categories: [{ id: 'ac_1', code: 'FAHR', name: 'Fahrzeuge' }] }),
  list_accounts: ok({ accounts: ACCOUNTS }),
  asset_location_list: ok({ locations: [] }),
  list_cost_centers: ok({ costCenters: [] }),
  list_members: ok({ members: [] }),
  list_contacts: ok({ contacts: [] }),
  settings_get: ok({ setting: { value: false } }),
  forms_get: ok({ form: { groups: [] } }),
  list_documents: ok({ documents: [] }),
  list_payments: ok({ payments: [] }),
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

async function openDispose(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole('button', { name: /^Aktionen für Anlage/ }));
  await user.click(screen.getByRole('menuitem', { name: de.assets.disposal.action }));
  return screen.findByRole('region', { name: de.assets.disposal.title });
}

describe('D241 an-disp-trade-in: Eintausch on the disposal', () => {
  it('ticked, the amount is the market value against the supplier; preview and dispose carry tradeIn and the warning reads as its sentence', async () => {
    const asked: Asked = [];
    mount(base({ asset_disposal_preview: previewWith([{ code: 'trade_in', proceedsRappen: 1500000 }]), asset_dispose: ok({}) }), asked);
    const user = userEvent.setup();
    const drawer = await openDispose(user);
    expect(within(drawer).queryByLabelText(de.assets.disposal.marketValue)).toBeNull();
    await user.click(within(drawer).getByRole('checkbox', { name: de.assets.disposal.tradeIn }));
    await user.type(within(drawer).getByLabelText(de.assets.disposal.marketValue), '15000');
    await pickOption(user, de.assets.disposal.tradeInAccount, SUPPLIER);
    await pickOption(user, de.assets.disposal.gainLossAccount, GAIN);
    await waitFor(() => expect(asked.some((a) => a.action === 'asset_disposal_preview' && a.input.tradeIn === true)).toBe(true));
    const preview = [...asked].reverse().find((a) => a.action === 'asset_disposal_preview')?.input ?? {};
    expect(preview).toMatchObject({ tradeIn: true, marketValueRappen: 1500000, proceedsRappen: 1500000, proceedsAccountId: SUPPLIER });
    const note = await within(drawer).findByText(/^Eintausch: Die Anlage geht zum Marktwert von/);
    expect(note.textContent).toContain("15'000.00");
    await user.click(within(drawer).getByRole('button', { name: de.assets.disposal.post }));
    await waitFor(() => expect(asked.some((a) => a.action === 'asset_dispose')).toBe(true));
    expect(asked.find((a) => a.action === 'asset_dispose')?.input).toMatchObject({ tradeIn: true, marketValueRappen: 1500000, proceedsRappen: 1500000 });
  });

  it('unticked, nothing about a trade-in is sent; a warning without its own sentence reads as the neutral line', async () => {
    const asked: Asked = [];
    mount(base({ asset_disposal_preview: previewWith([{ code: 'brand_new_code' }]) }), asked);
    const user = userEvent.setup();
    const drawer = await openDispose(user);
    await pickOption(user, de.assets.disposal.gainLossAccount, GAIN);
    expect(await within(drawer).findByText(de.assets.disposal.warning.other)).toBeInTheDocument();
    expect(within(drawer).queryByText(/brand_new_code/)).toBeNull();
    const preview = asked.find((a) => a.action === 'asset_disposal_preview')?.input ?? {};
    expect(preview).not.toHaveProperty('tradeIn');
    expect(preview).not.toHaveProperty('marketValueRappen');
  });
});

describe('D241 the disposal warnings and the trade-in fields (pure)', () => {
  it('reads the figures a warning names and maps its sentence', () => {
    expect(parseDisposalWarnings([{ code: 'related_party_below_value', proceedsRappen: 100, valueRappen: 500 }, { code: '' }, 'x'])).toEqual([
      { code: 'related_party_below_value', proceedsRappen: 100, valueRappen: 500, saldoRateBp: null },
    ]);
    expect(disposalWarningKey('trade_in')).toBe('assets.disposal.warning.trade_in');
    expect(disposalWarningKey('unknown')).toBe('assets.disposal.warning.other');
  });

  it('a trade-in sends the proceeds as the market value, or only the flag when an invoice brings them', () => {
    expect(tradeInFields(false, false, 100)).toEqual({});
    expect(tradeInFields(true, false, 100)).toEqual({ tradeIn: true, marketValueRappen: 100 });
    expect(tradeInFields(true, true, 0)).toEqual({ tradeIn: true });
  });
});
