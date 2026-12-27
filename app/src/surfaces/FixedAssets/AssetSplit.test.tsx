/**
 * D241 an-stamm-split: Aufteilen on an asset row (behind `assets.split`) calls `asset_split` with the date, the cost
 * the new part takes and its name, then reads both parts back with `asset_get` and shows their figures. The undo
 * is Stornieren on the `split_out` row of the Transaktionen; its two refusals are said as sentences.
 *
 * The engine answers are mocked the way every surface test mocks its calls; `list_accounts` is the pinned
 * recording. Fixtures are synthetic.
 */
import { describe, it, expect } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { AssetRegister, reverseRefusalKey } from './AssetRegister';
import { parseSplitPart, splitRefusalKey } from './AssetCorrections';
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

const ASSET = (over: Record<string, unknown> = {}) => ({
  id: 'as_1',
  number: 'FA-0011',
  name: 'Regalanlage Lager',
  categoryId: 'ac_1',
  status: 'active',
  acquisitionDate: '2025-03-01',
  acquisitionCostRappen: 2400000,
  residualValueRappen: 0,
  usefulLifeMonths: 96,
  depreciationMethod: 'straight_line',
  decliningRateBp: null,
  glAssetAccountId: acc('1510'),
  glAccumDeprAccountId: acc('1519'),
  glDeprExpenseAccountId: acc('6800'),
  accumulatedDeprRappen: 400000,
  netBookValueRappen: 2000000,
  ...over,
});

const settings = (on: string[]) => (input: Record<string, unknown>) => ok({ setting: { key: input.key, value: on.includes(String(input.key)) } });

const base = (over: Canned = {}): Canned => ({
  asset_list: ok({ assets: [ASSET()], total: 1 }),
  asset_category_list: ok({ categories: [{ id: 'ac_1', code: 'MOB', name: 'Mobiliar' }] }),
  list_accounts: ok({ accounts: listAccountsFixture.accounts }),
  asset_location_list: ok({ locations: [] }),
  list_cost_centers: ok({ costCenters: [] }),
  list_members: ok({ members: [] }),
  list_contacts: ok({ contacts: [] }),
  settings_get: settings(['assets.split']),
  forms_get: ok({ form: { groups: [] } }),
  files_list_linked: ok({ files: [] }),
  asset_method_change_list: ok({ changes: [] }),
  ...over,
});

function mount(canned: Canned, asked: Asked, path = '/assets?asset=as_1') {
  return render(
    <TillClientProvider client={new TillClient(transport(canned, asked))}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <MemoryRouter initialEntries={[path]}>
            <AssetRegister />
          </MemoryRouter>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
}

const SPLIT_NAME = 'Aufteilen';

describe('D241 an-stamm-split: Aufteilen in the row detail', () => {
  it('stays off while assets.split is off, and on a draft', async () => {
    const { unmount } = mount(base({ settings_get: settings([]) }), []);
    await screen.findByRole('button', { name: de.assets.row.part.plan });
    expect(screen.queryByRole('button', { name: SPLIT_NAME })).toBeNull();
    unmount();
    mount(base({ asset_list: ok({ assets: [ASSET({ status: 'draft' })], total: 1 }) }), []);
    await screen.findByRole('button', { name: de.assets.row.part.plan });
    expect(screen.queryByRole('button', { name: SPLIT_NAME })).toBeNull();
  });

  it('splits with the date, the cost and the name, then shows both parts as the engine reads them', async () => {
    const asked: Asked = [];
    mount(
      base({
        asset_split: ok({
          original: { assetId: 'as_1', transaction: { id: 'atxn_o' } },
          created: { assetId: 'as_2', number: 'FA-0012', transaction: { id: 'atxn_i' } },
          journalEntryId: 'je_s',
        }),
        asset_get: (input) =>
          input.assetId === 'as_2'
            ? ok({ asset: { id: 'as_2', number: 'FA-0012', name: 'Regal Halle B', acquisitionCostRappen: 600000, accumulatedDeprRappen: 100000, netBookValueRappen: 500000 } })
            : ok({ asset: { id: 'as_1', number: 'FA-0011', name: 'Regalanlage Lager', acquisitionCostRappen: 1800000, accumulatedDeprRappen: 300000, netBookValueRappen: 1500000 } }),
      }),
      asked,
    );
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: SPLIT_NAME }));
    const drawer = await screen.findByRole('dialog');
    const name = within(drawer).getByLabelText(de.assets.split.name);
    expect(name).toHaveValue('Regalanlage Lager (Teil)');
    await user.clear(name);
    await user.type(name, 'Regal Halle B');
    fireEvent.change(within(drawer).getByLabelText(de.assets.split.date), { target: { value: '01.10.2026' } });
    fireEvent.blur(within(drawer).getByLabelText(de.assets.split.date));
    const post = within(drawer).getByRole('button', { name: de.assets.split.post });
    expect(post).toBeDisabled();
    await user.type(within(drawer).getByLabelText(de.assets.split.cost), '6000');
    await user.click(post);
    await waitFor(() => expect(asked.some((a) => a.action === 'asset_split')).toBe(true));
    const call = asked.find((a) => a.action === 'asset_split')?.input ?? {};
    expect(call).toMatchObject({ assetId: 'as_1', date: '2026-10-01', costRappen: 600000, name: 'Regal Halle B' });
    expect(typeof call.idempotencyKey).toBe('string');
    // D204: no reason is asked (audit.ask_reason is never), so none is sent.
    expect(call.reason).toBeUndefined();
    const result = await within(drawer).findByRole('region', { name: de.assets.split.result });
    const rows = within(result).getAllByRole('row');
    expect(rows[1]?.textContent).toContain('FA-0011');
    expect(rows[1]?.textContent).toMatch(/18.000\.00/);
    expect(rows[2]?.textContent).toContain('FA-0012');
    expect(rows[2]?.textContent).toMatch(/5.000\.00/);
    expect(within(drawer).queryByRole('button', { name: de.assets.split.post })).toBeNull();
  });

  it('a cost at or above the asset cost is said on the field and cannot be posted', async () => {
    const asked: Asked = [];
    mount(base(), asked);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: SPLIT_NAME }));
    const drawer = await screen.findByRole('dialog');
    await user.type(within(drawer).getByLabelText(de.assets.split.cost), '24000');
    expect(within(drawer).getByRole('alert')).toHaveTextContent(/weniger als/);
    expect(within(drawer).getByRole('button', { name: de.assets.split.post })).toBeDisabled();
    expect(asked.some((a) => a.action === 'asset_split')).toBe(false);
  });

  it('a split switched off since the page loaded is said in words', async () => {
    mount(base({ asset_split: reject('setting_off', { setting: 'assets.split' }) }), []);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: SPLIT_NAME }));
    const drawer = await screen.findByRole('dialog');
    await user.type(within(drawer).getByLabelText(de.assets.split.cost), '100');
    await user.click(within(drawer).getByRole('button', { name: de.assets.split.post }));
    expect(await within(drawer).findByText(de.assets.split.refusal.setting_off)).toBeInTheDocument();
  });

  it('the split row offers Stornieren, and a posted run since the split is said as a sentence', async () => {
    const asked: Asked = [];
    mount(
      base({
        asset_ledger_get: ok({
          asset: { id: 'as_1', status: 'active' },
          events: [
            { id: 'atxn_o', type: 'split_out', date: '2026-10-01', deltaCostRappen: -600000, deltaAccumDeprRappen: -100000, journalEntryId: 'je_s', description: 'Aufteilung in FA-0012: Aufteilung', costAfterRappen: 1800000, accumulatedDeprAfterRappen: 300000, netBookValueAfterRappen: 1500000, reversedByTransactionId: null },
          ],
          total: 1,
        }),
        asset_transaction_reverse: reject('depreciation_posted', { runIds: ['adr_1'] }),
      }),
      asked,
      '/assets',
    );
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /^Aktionen für Anlage/ }));
    await user.click(screen.getByRole('menuitem', { name: de.assets.acquisition.transactions }));
    expect(await screen.findByText(de.assets.acquisition.txnType.split_out)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /^Aktionen für die Buchung vom 01\.10\.2026/ }));
    await user.click(screen.getByRole('menuitem', { name: de.assets.ledger.reverse }));
    const confirm = await screen.findByRole('alertdialog');
    await user.click(within(confirm).getByRole('button', { name: de.assets.ledger.reverseConfirm }));
    await waitFor(() => expect(asked.find((a) => a.action === 'asset_transaction_reverse')?.input.transactionId).toBe('atxn_o'));
    expect(await within(confirm).findByText(de.assets.split.reverseRefusal.depreciation_posted)).toBeInTheDocument();
    expect(within(confirm).queryByText(/depreciation_posted/)).toBeNull();
  });
});

describe('D241 an-stamm-split (pure)', () => {
  it('maps the split refusals to their sentences, anything else to the shared banner', () => {
    expect(splitRefusalKey({ ok: false, error: 'invalid_input', field: 'costRappen' } as never)).toBe('assets.split.refusal.costRappen');
    expect(splitRefusalKey({ ok: false, error: 'period_locked' } as never)).toBe('assets.split.refusal.period_locked');
    expect(splitRefusalKey({ ok: false, error: 'something_new' } as never)).toBeUndefined();
    expect(reverseRefusalKey({ ok: false, error: 'split_asset_has_events' } as never, 'split_out')).toBe('assets.split.reverseRefusal.split_asset_has_events');
    expect(reverseRefusalKey({ ok: false, error: 'private_share_posted' } as never, 'split_out')).toBe('assets.split.reverseRefusal.private_share_posted');
    expect(reverseRefusalKey({ ok: false, error: 'depreciation_posted' } as never, 'acquisition')).toBeNull();
  });

  it('reads a part from asset_get and drops a malformed answer', () => {
    expect(parseSplitPart({ asset: { id: 'a', number: 'FA-1', name: 'x', acquisitionCostRappen: 5, accumulatedDeprRappen: 1, netBookValueRappen: 4 } })).toMatchObject({ costRappen: 5, netBookValueRappen: 4 });
    expect(parseSplitPart({ asset: { id: 'a' } })).toBeNull();
    expect(parseSplitPart({})).toBeNull();
  });
});
