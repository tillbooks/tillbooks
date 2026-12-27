/**
 * D241 (area 11 Anlagen): the two corrections on the asset row, each behind its setting.
 *  - an-meth-change: "Methode ändern" in the row detail calls `asset_method_change` with the required reason; the
 *    history under the facts reads `asset_method_change_list`; a period already charged is said on its field.
 *  - an-ch-extra: "Zusatzabschreibung" books `asset_extra_depreciation` (extra or impairment, amount, date, reason);
 *    never below the residual; the posted row shows in Transaktionen with Stornieren (`asset_transaction_reverse`).
 *
 * The engine answers are mocked the way every surface test mocks its calls. Fixtures are synthetic.
 */
import { describe, it, expect } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { AssetRegister, settingOn } from './AssetRegister';
import { correctionRefusalKey, disposedAssetsOf, firstOpenPeriod, nextMonth, parseMethodChanges } from './AssetCorrections';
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

const ASSET = (over: Record<string, unknown> = {}) => ({
  id: 'as_1',
  number: 'FA-0007',
  name: 'Fräsmaschine',
  categoryId: 'ac_1',
  status: 'active',
  acquisitionDate: '2025-02-03',
  acquisitionCostRappen: 6000000,
  residualValueRappen: 100000,
  usefulLifeMonths: 60,
  depreciationMethod: 'straight_line',
  decliningRateBp: null,
  lastDepreciationPeriod: '2026-06',
  glAssetAccountId: acc('1500'),
  glAccumDeprAccountId: acc('1509'),
  glDeprExpenseAccountId: acc('6800'),
  accumulatedDeprRappen: 1000000,
  netBookValueRappen: 5000000,
  ...over,
});

/** The pinned `list_accounts` recording (the KMU chart), never a hand-written chart. */
const ACCOUNTS = listAccountsFixture.accounts;
const acc = (n: string): string => ACCOUNTS.find((a) => a.number === n)?.id ?? '';

/** settings_get answered per key: only the keys named are on. */
const settings = (on: string[]) => (input: Record<string, unknown>) => ok({ setting: { key: input.key, value: on.includes(String(input.key)) } });

const base = (over: Canned = {}): Canned => ({
  asset_list: ok({ assets: [ASSET()], total: 1 }),
  asset_category_list: ok({ categories: [{ id: 'ac_1', code: 'MASCH', name: 'Maschinen' }] }),
  list_accounts: ok({ accounts: ACCOUNTS }),
  asset_location_list: ok({ locations: [] }),
  list_cost_centers: ok({ costCenters: [] }),
  list_members: ok({ members: [] }),
  list_contacts: ok({ contacts: [] }),
  settings_get: settings([]),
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

/** Pick A: the corrections sit behind the opened row's Mehr. */
async function openMore(user: ReturnType<typeof userEvent.setup>, item: string): Promise<void> {
  await user.click(await screen.findByRole('button', { name: /^Mehr zu F/ }));
  await user.click(await screen.findByRole('menuitem', { name: item }));
}

/** A `YYYY-MM` as the month field shows it ("Juni 2026"). */
const monthWord = (ym: string): string =>
  new Intl.DateTimeFormat('de-CH', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${ym}-01T00:00:00Z`));

async function pickOption(user: ReturnType<typeof userEvent.setup>, comboName: string, value: string): Promise<void> {
  await user.click(screen.getByRole('combobox', { name: comboName }));
  const option = screen.getAllByRole('option').find((o) => o.getAttribute('data-value') === value);
  if (option === undefined) throw new Error(`no option with value ${value}`);
  await user.click(option);
}


/** Round 3: the head's Mehr always carries the row's verbs; the corrections are what must be absent from it. */
async function expectNoCorrections(): Promise<void> {
  const more = screen.queryByRole('button', { name: /^Mehr zu F/ });
  if (more === null) return;
  await userEvent.setup().click(more);
  expect(screen.queryByRole('menuitem', { name: de.assets.correction.methodChange })).toBeNull();
  expect(screen.queryByRole('menuitem', { name: de.assets.correction.extra })).toBeNull();
}

describe('D241 an-meth-change: Methode ändern', () => {
  it('stays off the row detail while assets.method_change is off', async () => {
    mount(base(), []);
    await screen.findByRole('button', { name: de.assets.row.part.plan });
    await expectNoCorrections();
  });

  it('is not offered on a draft even when the setting is on', async () => {
    mount(base({ asset_list: ok({ assets: [ASSET({ status: 'draft' })], total: 1 }), settings_get: settings(['assets.method_change', 'assets.extra_depreciation']) }), []);
    await screen.findByRole('button', { name: de.assets.row.part.plan });
    await expectNoCorrections();
  });

  it('sends the period after the last charged month, the new method and rate, and the reason the engine requires', async () => {
    const asked: Asked = [];
    let changed = false;
    mount(
      base({
        settings_get: settings(['assets.method_change']),
        asset_method_change: () => {
          changed = true;
          return ok({ change: { id: 'amchg_1' }, anhangNote: true });
        },
        asset_list: () =>
          ok({ assets: [changed ? ASSET({ depreciationMethod: 'declining_balance', decliningRateBp: 4000 }) : ASSET()], total: 1 }),
        asset_method_change_list: () =>
          ok({
            changes: changed
              ? [{ id: 'amchg_1', assetId: 'as_1', effectivePeriod: '2026-07', oldMethod: 'straight_line', newMethod: 'declining_balance', oldUsefulLifeMonths: 60, newUsefulLifeMonths: 60, oldDecliningRateBp: null, newDecliningRateBp: 4000, reason: 'Neue Nutzung im Zweischichtbetrieb' }]
              : [],
          }),
      }),
      asked,
    );
    const user = userEvent.setup();
    await openMore(user, de.assets.correction.methodChange);
    const drawer = await screen.findByRole('dialog');
    expect(within(drawer).getByRole('combobox', { name: de.assets.correction.period })).toHaveTextContent(monthWord(firstOpenPeriod('2026-06')));
    await pickOption(user, de.assets.correction.method, 'declining_balance');
    await user.type(within(drawer).getByLabelText(de.assets.correction.decliningRate), '40');
    const save = within(drawer).getByRole('button', { name: de.assets.correction.methodSave });
    expect(save).toBeDisabled();
    await user.type(within(drawer).getByLabelText(de.assets.correction.reason), 'Neue Nutzung im Zweischichtbetrieb');
    await user.click(save);
    await waitFor(() => expect(asked.some((a) => a.action === 'asset_method_change')).toBe(true));
    const call = asked.find((a) => a.action === 'asset_method_change')?.input ?? {};
    expect(call).toMatchObject({ assetId: 'as_1', depreciationMethod: 'declining_balance', decliningRateBp: 4000, usefulLifeMonths: 60, reason: 'Neue Nutzung im Zweischichtbetrieb' });
    expect(call.effectivePeriod).toBe(firstOpenPeriod('2026-06'));
    expect(typeof call.idempotencyKey).toBe('string');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const history = await screen.findByRole('region', { name: de.assets.correction.history });
    expect(within(history).getByText(/Zweischichtbetrieb/)).toBeInTheDocument();
    expect(history.textContent).toContain('Degressive Abschreibung · 60 Monate · 40 %');
  });

  it('a change of the life alone keeps the rate of a Sofortabschreibung and shows it', async () => {
    const asked: Asked = [];
    mount(
      base({
        settings_get: settings(['assets.method_change']),
        asset_list: ok({ assets: [ASSET({ depreciationMethod: 'immediate', decliningRateBp: 2500 })], total: 1 }),
        asset_method_change: ok({ change: { id: 'amchg_1' }, anhangNote: true }),
      }),
      asked,
    );
    const user = userEvent.setup();
    await openMore(user, de.assets.correction.methodChange);
    const drawer = await screen.findByRole('dialog');
    expect(within(drawer).getByLabelText(de.assets.correction.decliningRate)).toHaveValue(25);
    await user.type(within(drawer).getByLabelText(de.assets.correction.reason), 'Länger genutzt');
    await user.click(within(drawer).getByRole('button', { name: de.assets.correction.methodSave }));
    await waitFor(() => expect(asked.some((a) => a.action === 'asset_method_change')).toBe(true));
    expect(asked.find((a) => a.action === 'asset_method_change')?.input).toMatchObject({ depreciationMethod: 'immediate', decliningRateBp: 2500 });
  });

  it('a change to the method by output asks for the total units and sends them', async () => {
    const asked: Asked = [];
    mount(base({ settings_get: settings(['assets.method_change']), asset_method_change: ok({ change: { id: 'amchg_1' }, anhangNote: true }) }), asked);
    const user = userEvent.setup();
    await openMore(user, de.assets.correction.methodChange);
    const drawer = await screen.findByRole('dialog');
    await pickOption(user, de.assets.correction.method, 'units_of_production');
    await user.type(within(drawer).getByLabelText(de.assets.correction.reason), 'Nach Leistung');
    const save = within(drawer).getByRole('button', { name: de.assets.correction.methodSave });
    expect(save).toBeDisabled();
    await user.type(within(drawer).getByLabelText(de.assets.correction.totalUnits), '100000');
    await user.click(save);
    await waitFor(() => expect(asked.some((a) => a.action === 'asset_method_change')).toBe(true));
    expect(asked.find((a) => a.action === 'asset_method_change')?.input).toMatchObject({ depreciationMethod: 'units_of_production', totalEstimatedUnits: 100_000 });
  });

  it('asks for the depreciation start only when the engine needs it, on its own field, and sends it', async () => {
    const asked: Asked = [];
    const answers = [
      { status: 422, body: { ok: false, error: 'life_start_required', field: 'depreciationStartDate', takenOverOn: '2025-12-31' } },
      { status: 422, body: { ok: false, error: 'invalid_input', field: 'depreciationStartDate', reason: 'after_takeover', takenOverOn: '2025-12-31' } },
      ok({ change: { id: 'amchg_1' }, anhangNote: true }),
    ];
    mount(base({ settings_get: settings(['assets.method_change']), asset_method_change: () => answers.shift() ?? ok({}) }), asked);
    const user = userEvent.setup();
    await openMore(user, de.assets.correction.methodChange);
    const drawer = await screen.findByRole('dialog');
    const label = de.assets.form.field.depreciationStart;
    const save = within(drawer).getByRole('button', { name: de.assets.correction.methodSave });
    await user.type(within(drawer).getByLabelText(de.assets.correction.reason), 'Längere Nutzung');
    expect(within(drawer).queryByLabelText(label)).toBeNull();
    await user.click(save);
    expect(await within(drawer).findByText(de.assets.correction.refusal.life_start_required)).toBeInTheDocument();
    expect(within(drawer).queryByText(/life_start_required/)).toBeNull();
    expect(save).toBeDisabled();
    await user.type(within(drawer).getByLabelText(label), '01.02.2026{Enter}');
    await user.click(save);
    expect(await within(drawer).findByText(de.assets.correction.refusal.after_takeover)).toBeInTheDocument();
    await user.clear(within(drawer).getByLabelText(label));
    await user.type(within(drawer).getByLabelText(label), '15.06.2024{Enter}');
    await user.click(save);
    const calls = () => asked.filter((a) => a.action === 'asset_method_change').map((a) => a.input.depreciationStartDate);
    await waitFor(() => expect(calls()).toEqual([undefined, '2026-02-01', '2024-06-15']));
  });

  it('open months before the change are said on the period field, with the month to choose', async () => {
    mount(base({ settings_get: settings(['assets.method_change']), asset_method_change: { status: 422, body: { ok: false, error: 'earlier_months_open', from: '2026-07', earliest: '2026-07' } } }), []);
    const user = userEvent.setup();
    await openMore(user, de.assets.correction.methodChange);
    const drawer = await screen.findByRole('dialog');
    await user.type(within(drawer).getByLabelText(de.assets.correction.reason), 'Neuer Satz');
    await user.click(within(drawer).getByRole('button', { name: de.assets.correction.methodSave }));
    expect(await within(drawer).findByText(de.assets.correction.refusal.earlier_months_open.replaceAll('{from}', '2026-07'))).toBeInTheDocument();
    expect(within(drawer).queryByText(/earlier_months_open/)).toBeNull();
  });

  it('a period already charged is said on the period field, never as a code', async () => {
    mount(
      base({
        settings_get: settings(['assets.method_change']),
        asset_method_change: reject('period_already_processed', { effectivePeriod: '2026-05', lastDepreciationPeriod: '2026-06', earliest: '2026-07' }),
      }),
      [],
    );
    const user = userEvent.setup();
    await openMore(user, de.assets.correction.methodChange);
    const drawer = await screen.findByRole('dialog');
    await pickOption(user, de.assets.correction.period, '2026-05');
    await user.clear(within(drawer).getByLabelText(de.assets.correction.usefulLife));
    await user.type(within(drawer).getByLabelText(de.assets.correction.usefulLife), '72');
    await user.type(within(drawer).getByLabelText(de.assets.correction.reason), 'Längere Nutzung');
    await user.click(within(drawer).getByRole('button', { name: de.assets.correction.methodSave }));
    expect(await within(drawer).findByText('Abgeschrieben bis 2026-06. Frühestens ab 2026-07.')).toBeInTheDocument();
    expect(within(drawer).queryByText(/period_already_processed/)).toBeNull();
  });
});

describe('D241 an-ch-extra: Zusatzabschreibung und Wertberichtigung', () => {
  it('books a Wertberichtigung with its amount, date and reason; the preview names the asset accounts', async () => {
    const asked: Asked = [];
    mount(base({ settings_get: settings(['assets.extra_depreciation']), asset_extra_depreciation: ok({ transaction: { id: 'atxn_9' } }) }), asked);
    const user = userEvent.setup();
    await openMore(user, de.assets.correction.extra);
    const drawer = await screen.findByRole('dialog');
    await user.click(within(drawer).getByRole('radio', { name: de.assets.correction.kindImpairment }));
    fireEvent.change(within(drawer).getByLabelText(de.assets.correction.date), { target: { value: '30.09.2026' } });
    fireEvent.blur(within(drawer).getByLabelText(de.assets.correction.date));
    await user.type(within(drawer).getByLabelText(de.assets.correction.amount), '1200');
    expect(within(drawer).getByText('6800 Abschreibungen und Wertberichtigungen auf Positionen des Anlagevermögens')).toBeInTheDocument();
    expect(within(drawer).getByText('1509 Wertberichtigung Maschinen und Produktionsanlagen')).toBeInTheDocument();
    const post = within(drawer).getByRole('button', { name: de.assets.correction.post });
    expect(post).toBeDisabled();
    await user.type(within(drawer).getByLabelText(de.assets.correction.reason), 'Wasserschaden');
    await user.click(post);
    await waitFor(() => expect(asked.some((a) => a.action === 'asset_extra_depreciation')).toBe(true));
    expect(asked.find((a) => a.action === 'asset_extra_depreciation')?.input).toMatchObject({
      assetId: 'as_1',
      kind: 'impairment',
      date: '2026-09-30',
      amountRappen: 120000,
      reason: 'Wasserschaden',
    });
  });

  it('an amount below the residual is said on the field and cannot be booked', async () => {
    const asked: Asked = [];
    mount(base({ settings_get: settings(['assets.extra_depreciation']) }), asked);
    const user = userEvent.setup();
    await openMore(user, de.assets.correction.extra);
    const drawer = await screen.findByRole('dialog');
    // Room is the book value 50'000 less the residual 1'000.
    await user.type(within(drawer).getByLabelText(de.assets.correction.amount), '49500');
    await user.type(within(drawer).getByLabelText(de.assets.correction.reason), 'Stille Reserven');
    expect(within(drawer).getByRole('alert')).toHaveTextContent(/unter den Restwert/);
    expect(within(drawer).getByRole('button', { name: de.assets.correction.post })).toBeDisabled();
    expect(asked.some((a) => a.action === 'asset_extra_depreciation')).toBe(false);
  });

  it('the setting switched off since the page loaded is said in words', async () => {
    mount(base({ settings_get: settings(['assets.extra_depreciation']), asset_extra_depreciation: reject('setting_off', { setting: 'assets.extra_depreciation' }) }), []);
    const user = userEvent.setup();
    await openMore(user, de.assets.correction.extra);
    const drawer = await screen.findByRole('dialog');
    await user.type(within(drawer).getByLabelText(de.assets.correction.amount), '100');
    await user.type(within(drawer).getByLabelText(de.assets.correction.reason), 'Test');
    await user.click(within(drawer).getByRole('button', { name: de.assets.correction.post }));
    expect(await within(drawer).findByText(de.assets.correction.refusal.setting_off)).toBeInTheDocument();
  });

  it('a posted Zusatzabschreibung reads in Transaktionen and offers Stornieren', async () => {
    const asked: Asked = [];
    mount(
      base({
        asset_ledger_get: ok({
          asset: { id: 'as_1', status: 'active' },
          events: [
            { id: 'atxn_9', type: 'extra_depreciation', date: '2026-09-30', deltaCostRappen: 0, deltaAccumDeprRappen: 120000, journalEntryId: 'je_9', description: 'Zusätzliche Abschreibung FA-0007: Stille Reserven', costAfterRappen: 6000000, accumulatedDeprAfterRappen: 1120000, netBookValueAfterRappen: 4880000, reversedByTransactionId: null },
          ],
          total: 1,
        }),
        asset_transaction_reverse: ok({}),
      }),
      asked,
      '/assets',
    );
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /^Aktionen für Anlage/ }));
    await user.click(screen.getByRole('menuitem', { name: de.assets.acquisition.transactions }));
    expect(await screen.findByText(de.assets.acquisition.txnType.extra_depreciation)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /^Aktionen für die Buchung vom 30\.09\.2026/ }));
    await user.click(screen.getByRole('menuitem', { name: de.assets.ledger.reverse }));
    const confirm = await screen.findByRole('alertdialog');
    await user.click(within(confirm).getByRole('button', { name: de.assets.ledger.reverseConfirm }));
    await waitFor(() => expect(asked.some((a) => a.action === 'asset_transaction_reverse')).toBe(true));
    expect(asked.find((a) => a.action === 'asset_transaction_reverse')?.input.transactionId).toBe('atxn_9');
  });
});

describe('D241 an-ch-ersatz: Ersatzbeschaffung', () => {
  const SOLD = { ...ASSET({ id: 'as_9', number: 'FA-0003', name: 'Alte Fräse', status: 'disposed' }) };
  /** asset_list answers the register with the active asset and the disposed picker with the sold one. */
  const lists = (input: Record<string, unknown>) =>
    input.status === 'disposed' ? ok({ assets: [SOLD], total: 1 }) : ok({ assets: [ASSET()], total: 1 });

  it('is not offered while the workspace has no disposed asset', async () => {
    mount(base({ settings_get: settings(['assets.extra_depreciation']) }), []);
    const user = userEvent.setup();
    await openMore(user, de.assets.correction.extra);
    const drawer = await screen.findByRole('dialog');
    expect(within(drawer).getByRole('radio', { name: de.assets.correction.kindImpairment })).toBeInTheDocument();
    expect(within(drawer).queryByRole('radio', { name: de.assets.correction.kindReplacement })).toBeNull();
  });

  it('names the disposed asset it replaces and sends kind replacement with its id', async () => {
    const asked: Asked = [];
    mount(base({ settings_get: settings(['assets.extra_depreciation']), asset_list: lists, asset_extra_depreciation: ok({ transaction: { id: 'atxn_r' } }) }), asked);
    const user = userEvent.setup();
    await openMore(user, de.assets.correction.extra);
    const drawer = await screen.findByRole('dialog');
    await waitFor(() => expect(asked.some((a) => a.action === 'asset_list' && a.input.status === 'disposed')).toBe(true));
    await user.click(await within(drawer).findByRole('radio', { name: de.assets.correction.kindReplacement }));
    await user.type(within(drawer).getByLabelText(de.assets.correction.amount), '8000');
    await user.type(within(drawer).getByLabelText(de.assets.correction.reason), 'Ersatz für die verkaufte Fräse');
    const post = within(drawer).getByRole('button', { name: de.assets.correction.post });
    expect(post).toBeDisabled();
    await pickOption(user, de.assets.correction.replacementOf, 'as_9');
    expect(post).toBeEnabled();
    await user.click(post);
    await waitFor(() => expect(asked.some((a) => a.action === 'asset_extra_depreciation')).toBe(true));
    expect(asked.find((a) => a.action === 'asset_extra_depreciation')?.input).toMatchObject({
      assetId: 'as_1',
      kind: 'replacement',
      replacementOfAssetId: 'as_9',
      amountRappen: 800000,
      reason: 'Ersatz für die verkaufte Fräse',
    });
  });

  it('more than the reserve left is said on the amount, with what is left', async () => {
    mount(
      base({
        settings_get: settings(['assets.extra_depreciation']),
        asset_list: lists,
        asset_extra_depreciation: reject('exceeds_replacement_reserve', { amountRappen: 800000, reserveRappen: 900000, usedRappen: 400000, leftRappen: 500000 }),
      }),
      [],
    );
    const user = userEvent.setup();
    await openMore(user, de.assets.correction.extra);
    const drawer = await screen.findByRole('dialog');
    await user.click(await within(drawer).findByRole('radio', { name: de.assets.correction.kindReplacement }));
    await pickOption(user, de.assets.correction.replacementOf, 'as_9');
    await user.type(within(drawer).getByLabelText(de.assets.correction.amount), '8000');
    await user.type(within(drawer).getByLabelText(de.assets.correction.reason), 'Ersatz');
    await user.click(within(drawer).getByRole('button', { name: de.assets.correction.post }));
    const alert = await within(drawer).findByText(/so viel stille Reserven/);
    expect(alert.textContent).toMatch(/5.000\.00/);
    expect(alert.textContent).toContain('FA-0003 Alte Fräse');
    expect(within(drawer).queryByText(/exceeds_replacement_reserve/)).toBeNull();
  });

  it('a reference the engine does not take is said on the picker', async () => {
    mount(
      base({
        settings_get: settings(['assets.extra_depreciation']),
        asset_list: lists,
        asset_extra_depreciation: reject('invalid_reference', { field: 'replacementOfAssetId', reason: 'not_a_disposed_asset_of_this_workspace' }),
      }),
      [],
    );
    const user = userEvent.setup();
    await openMore(user, de.assets.correction.extra);
    const drawer = await screen.findByRole('dialog');
    await user.click(await within(drawer).findByRole('radio', { name: de.assets.correction.kindReplacement }));
    await pickOption(user, de.assets.correction.replacementOf, 'as_9');
    await user.type(within(drawer).getByLabelText(de.assets.correction.amount), '100');
    await user.type(within(drawer).getByLabelText(de.assets.correction.reason), 'Ersatz');
    await user.click(within(drawer).getByRole('button', { name: de.assets.correction.post }));
    expect(await within(drawer).findByText(de.assets.correction.refusal.invalid_reference)).toBeInTheDocument();
  });
});

describe('D241 corrections (pure)', () => {
  it('the disposed picker keeps disposed assets only, never the asset itself', () => {
    expect(
      disposedAssetsOf({ assets: [{ id: 'a', number: 'FA-1', status: 'disposed' }, { id: 'b', number: 'FA-2', status: 'active' }, { id: 'self', status: 'disposed' }] }, 'self').map((d) => d.id),
    ).toEqual(['a']);
    expect(disposedAssetsOf({}, 'x')).toEqual([]);
  });

  it('the first open period follows the last charged month, never before this month', () => {
    expect(nextMonth('2026-12')).toBe('2027-01');
    expect(firstOpenPeriod('2026-06', '2026-03')).toBe('2026-07');
    expect(firstOpenPeriod('2026-01', '2026-11')).toBe('2026-11');
    expect(firstOpenPeriod(null, '2026-11')).toBe('2026-11');
  });

  it('a refusal maps to its own sentence, an unknown one to the shared banner', () => {
    expect(correctionRefusalKey({ ok: false, error: 'below_residual' } as never)).toBe('assets.correction.refusal.below_residual');
    expect(correctionRefusalKey({ ok: false, error: 'invalid_input', reason: 'nothing_changes' } as never)).toBe('assets.correction.refusal.nothing_changes');
    expect(correctionRefusalKey({ ok: false, error: 'something_new' } as never)).toBeUndefined();
    expect(correctionRefusalKey(null)).toBeUndefined();
  });

  it('the change list and the setting read their payloads, unknowns dropped', () => {
    expect(parseMethodChanges({ changes: [{ id: 'x', effectivePeriod: '2026-07', oldMethod: 'none', newMethod: 'straight_line', newUsefulLifeMonths: 12, reason: 'r' }, { nope: 1 }] })).toHaveLength(1);
    expect(parseMethodChanges({})).toEqual([]);
    expect(settingOn({ ok: true, setting: { value: true } })).toBe(true);
    expect(settingOn({ ok: false, error: 'permission_denied' })).toBe(false);
    expect(settingOn({ ok: true, setting: { value: 'yes' } })).toBe(false);
  });
});
