/**
 * D241 an-ch-private-use: the private share of a business vehicle.
 *  - The asset form draws "Privat genutzt" only while `assets.private_use` is on; ticking it suggests the share of
 *    `assets.private_share_bp` (as a percent a month) and the create sends `privateShareBp`.
 *  - The depreciation runs screen opens the Privatanteil drawer while the setting is on: the preview's lines (asset,
 *    month, gross, VAT) and its own total, a line left out by asset with the reason the engine requires, the post,
 *    and Stornieren of a posting with its reason. `private_share_vat_by_hand` is said as a sentence.
 *
 * The engine answers are mocked the way every surface test mocks its calls. Fixtures are synthetic.
 */
import { describe, it, expect } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import type { ReactElement } from 'react';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { AssetDepreciationRuns } from './AssetDepreciationRuns';
import { AssetRegister } from './AssetRegister';
import { privateShareDefaultPct } from './AssetForm';
import { parsePrivateSharePreview, privateShareRefusalKey } from './AssetPrivateShare';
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

/** settings_get answered per key from a map; a key not named is off. */
const settings = (values: Record<string, unknown>) => (input: Record<string, unknown>) => ok({ setting: { key: input.key, value: values[String(input.key)] ?? false } });

function wrap(canned: Canned, asked: Asked, node: ReactElement, path = '/') {
  return render(
    <TillClientProvider client={new TillClient(transport(canned, asked))}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <MemoryRouter initialEntries={[path]}>{node}</MemoryRouter>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
}

const LINE = (assetId: string, assetNumber: string, month: string, gross: number, tax: number) => ({ assetId, assetNumber, month, grossRappen: gross, taxRappen: tax });

/** The preview the engine answers: both vans in October, or only the second when the first is left out. */
const preview = (input: Record<string, unknown>) => {
  const out = Array.isArray(input.excludeAssetIds) ? (input.excludeAssetIds as string[]) : [];
  const lines = [LINE('as_1', 'FA-0021', '2026-10', 54000, 4046), LINE('as_2', 'FA-0022', '2026-10', 15000, 1124)].filter((l) => !out.includes(l.assetId));
  return ok({
    preview: {
      period: String(input.period),
      date: '2026-10-31',
      lines,
      totalRappen: lines.reduce((s, l) => s + l.grossRappen, 0),
      taxRappen: lines.reduce((s, l) => s + l.taxRappen, 0),
      taxCode: 'UST81',
      warnings: [],
    },
  });
};

const runs = (over: Canned = {}): Canned => ({
  asset_depreciation_run_list: ok({ runs: [] }),
  asset_category_list: ok({ categories: [] }),
  list_cost_centers: ok({ costCenters: [] }),
  settings_get: settings({ 'assets.private_use': true }),
  asset_private_share_preview: preview,
  ...over,
});

async function openDrawer(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole('button', { name: de.assets.privateShare.open }));
  const drawer = await screen.findByRole('dialog');
  // Pick October 2026, the month the fixtures book.
  await user.click(within(drawer).getByRole('combobox', { name: de.assets.depreciationRun.period }));
  const october = screen.getAllByRole('option').find((o) => o.getAttribute('data-value') === '2026-10');
  if (october === undefined) throw new Error('no option 2026-10');
  await user.click(october);
  return drawer;
}

describe('D241 an-ch-private-use: the Privatanteil drawer on the runs screen', () => {
  it('is not offered while assets.private_use is off', async () => {
    wrap(runs({ settings_get: settings({}) }), [], <AssetDepreciationRuns />);
    await screen.findByText(de.assets.depreciationRun.empty.title);
    expect(screen.queryByRole('button', { name: de.assets.privateShare.open })).toBeNull();
  });

  it('names a business year that does not begin in January as the company does (W18)', async () => {
    const asked: Asked = [];
    wrap(runs({ get_company_profile: ok({ profile: { fiscalYearStart: '07-01' } }) }), asked, <AssetDepreciationRuns />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: de.assets.privateShare.open }));
    const drawer = await screen.findByRole('dialog');
    await user.click(within(drawer).getByText(de.assets.depreciationRun.frequencyOf.year));
    await waitFor(() => expect(asked.filter((a) => a.action === 'asset_private_share_preview').at(-1)?.input?.period).toMatch(/^\d{4}\/\d{2}$/));
    expect(within(drawer).getByRole('combobox', { name: de.assets.depreciationRun.year }).textContent).toMatch(/^\d{4}\/\d{2}/);
  });

  it('lists the lines with their VAT and the preview total, posts the period, and reverses with a reason', async () => {
    const asked: Asked = [];
    wrap(
      runs({
        asset_private_share_post: ok({ post: { id: 'apsp_1', journalEntryId: 'je_7' }, period: '2026-10', totalRappen: 69000, taxRappen: 5170, lines: [], warnings: [] }),
        asset_private_share_reverse: ok({ postId: 'apsp_1', reversalEntryId: 'je_8' }),
      }),
      asked,
      <AssetDepreciationRuns />,
    );
    const user = userEvent.setup();
    const drawer = await openDrawer(user);
    const table = await within(drawer).findByRole('table', { name: de.assets.privateShare.lines });
    expect(within(table).getByText('FA-0021')).toBeInTheDocument();
    expect(within(table).getAllByText('Oktober 2026')).toHaveLength(2);
    expect(within(table).getByText(/540\.00/)).toBeInTheDocument();
    expect(within(table).getByText(/40\.46/)).toBeInTheDocument();
    expect(within(drawer).getByTestId('fa-ps-total').textContent).toMatch(/690\.00/);
    expect(within(drawer).getByTestId('fa-ps-tax').textContent).toMatch(/51\.70/);
    await user.click(within(drawer).getByRole('button', { name: de.assets.privateShare.post }));
    await waitFor(() => expect(asked.some((a) => a.action === 'asset_private_share_post')).toBe(true));
    const call = asked.find((a) => a.action === 'asset_private_share_post')?.input ?? {};
    expect(call).toMatchObject({ period: '2026-10' });
    expect(call.excludeAssetIds).toBeUndefined();
    expect(typeof call.idempotencyKey).toBe('string');
    const posts = await within(drawer).findByRole('region', { name: de.assets.privateShare.posts });
    await user.click(within(posts).getByRole('button', { name: /^Aktionen für den Privatanteil/ }));
    await user.click(screen.getByRole('menuitem', { name: de.assets.privateShare.reverse }));
    const confirm = await screen.findByRole('alertdialog');
    const go = within(confirm).getByRole('button', { name: de.assets.privateShare.reverseConfirm });
    expect(go).toBeDisabled();
    await user.type(within(confirm).getByLabelText(de.assets.privateShare.reverseReason), 'Fahrzeug im Oktober nicht privat genutzt');
    await user.click(go);
    await waitFor(() => expect(asked.some((a) => a.action === 'asset_private_share_reverse')).toBe(true));
    expect(asked.find((a) => a.action === 'asset_private_share_reverse')?.input).toMatchObject({ postId: 'apsp_1', reason: 'Fahrzeug im Oktober nicht privat genutzt' });
    expect(await within(posts).findByText(de.assets.privateShare.reversed)).toBeInTheDocument();
  });

  it('a line left out waits for its reason, then the total and the post leave that asset out', async () => {
    const asked: Asked = [];
    wrap(runs({ asset_private_share_post: ok({ post: { id: 'apsp_2' }, period: '2026-10', totalRappen: 15000 }) }), asked, <AssetDepreciationRuns />);
    const user = userEvent.setup();
    const drawer = await openDrawer(user);
    await within(drawer).findByRole('table', { name: de.assets.privateShare.lines });
    await user.click(within(drawer).getByRole('button', { name: de.assets.privateShare.exclude, description: /FA-0021/ }));
    const post = within(drawer).getByRole('button', { name: de.assets.privateShare.post });
    expect(post).toBeDisabled();
    expect(within(drawer).getByTestId('fa-ps-total').textContent).toBe('');
    await user.type(within(drawer).getByLabelText(de.assets.privateShare.excludeReason), 'Im Oktober in der Werkstatt');
    await waitFor(() => expect(within(drawer).getByTestId('fa-ps-total').textContent).toMatch(/150\.00/));
    expect(post).toBeEnabled();
    await user.click(post);
    await waitFor(() => expect(asked.some((a) => a.action === 'asset_private_share_post')).toBe(true));
    expect(asked.find((a) => a.action === 'asset_private_share_post')?.input).toMatchObject({
      period: '2026-10',
      excludeAssetIds: ['as_1'],
      excludeReason: 'Im Oktober in der Werkstatt',
    });
  });

  it('a book without the effective method is said as a sentence, never as the code', async () => {
    wrap(
      runs({
        asset_private_share_preview: ok({
          preview: { period: '2026-10', lines: [LINE('as_1', 'FA-0021', '2026-10', 54000, 0)], totalRappen: 54000, taxRappen: 0, taxCode: null, warnings: [{ code: 'private_share_vat_by_hand', vatMethod: 'saldo' }] },
        }),
      }),
      [],
      <AssetDepreciationRuns />,
    );
    const user = userEvent.setup();
    const drawer = await openDrawer(user);
    expect(await within(drawer).findByText(de.assets.privateShare.warning.private_share_vat_by_hand)).toBeInTheDocument();
    expect(within(drawer).queryByText(/private_share_vat_by_hand/)).toBeNull();
  });

  it('a refusal of the preview is said in words', async () => {
    wrap(runs({ asset_private_share_preview: reject('invalid_account', { reason: 'default_not_found' }) }), [], <AssetDepreciationRuns />);
    const user = userEvent.setup();
    const drawer = await openDrawer(user);
    expect(await within(drawer).findByText(de.assets.privateShare.refusal.invalid_account)).toBeInTheDocument();
  });
});

describe('D241 an-ch-private-use: the private share on the asset form', () => {
  const CAT = { id: 'ac_1', code: 'FZG', name: 'Fahrzeuge' };
  const FORM = {
    form: {
      groups: ['basics', 'vat'].map((key) => ({ key, label: { en: key, 'de-CH': key }, hiddenBy: key === 'vat' ? 'standard' : null, personMayHide: key !== 'basics' })),
    },
  };
  const register = (values: Record<string, unknown>, over: Canned = {}): Canned => ({
    asset_list: ok({ assets: [], total: 0 }),
    asset_category_list: ok({ categories: [CAT] }),
    list_accounts: ok({ accounts: listAccountsFixture.accounts }),
    asset_location_list: ok({ locations: [] }),
    list_cost_centers: ok({ costCenters: [] }),
    list_members: ok({ members: [] }),
    list_contacts: ok({ contacts: [] }),
    list_vendor_bills: ok({ bills: [] }),
    settings_get: settings(values),
    forms_get: ok(FORM),
    asset_category_resolve_defaults: ok({ defaults: { depreciationMethod: 'straight_line', usefulLifeMonths: 60 } }),
    ...over,
  });

  async function openCreate(user: ReturnType<typeof userEvent.setup>) {
    await user.click(await screen.findByText(de.assets.register.empty.cta));
    await user.click(screen.getByRole('combobox', { name: de.assets.register.field.category }));
    const option = screen.getAllByRole('option').find((o) => o.getAttribute('data-value') === 'ac_1');
    if (option === undefined) throw new Error('no category option');
    await user.click(option);
    return screen.findByRole('dialog');
  }

  it('is not drawn while assets.private_use is off', async () => {
    wrap(register({}), [], <AssetRegister />, '/assets');
    const user = userEvent.setup();
    const drawer = await openCreate(user);
    expect(within(drawer).queryByRole('checkbox', { name: de.assets.form.field.privateUse })).toBeNull();
  });

  it('ticking it suggests the setting as a percent a month, and the create sends it in basis points', async () => {
    const asked: Asked = [];
    wrap(register({ 'assets.private_use': true, 'assets.private_share_bp': 120 }, { asset_create: ok({ asset: { id: 'as_9' } }) }), asked, <AssetRegister />, '/assets');
    const user = userEvent.setup();
    const drawer = await openCreate(user);
    // The MWST group is hidden by the standard, so the private share follows the basics.
    const box = await within(drawer).findByRole('checkbox', { name: de.assets.form.field.privateUse });
    expect(within(drawer).queryByLabelText(de.assets.form.field.privateShare)).toBeNull();
    await user.click(box);
    expect(within(drawer).getByLabelText(de.assets.form.field.privateShare)).toHaveValue(1.2);
    await user.type(within(drawer).getByLabelText(de.assets.register.field.name), 'Lieferwagen');
    await user.click(within(drawer).getByRole('button', { name: de.assets.register.save }));
    await waitFor(() => expect(asked.some((a) => a.action === 'asset_create')).toBe(true));
    expect(asked.find((a) => a.action === 'asset_create')?.input.privateShareBp).toBe(120);
  });
});

describe('D241 an-ch-private-use (pure)', () => {
  it('reads the preview and the post answer, and the setting as a percent', () => {
    expect(parsePrivateSharePreview({ preview: { period: '2026', lines: [LINE('a', 'FA-1', '2026-01', 100, 7), { nope: 1 }], totalRappen: 100, taxRappen: 7, warnings: [{ code: 'x' }] } })).toMatchObject({
      period: '2026',
      totalRappen: 100,
      warnings: ['x'],
    });
    expect(parsePrivateSharePreview({ post: null, lines: [], totalRappen: 0 })?.lines).toEqual([]);
    expect(parsePrivateSharePreview({})).toBeNull();
    expect(privateShareDefaultPct({ setting: { value: 90 } })).toBe('0.9');
    expect(privateShareDefaultPct({ setting: { value: 'x' } })).toBe('0.9');
  });

  it('maps the refusals to their sentences', () => {
    expect(privateShareRefusalKey({ ok: false, error: 'invalid_input', field: 'excludeReason' } as never)).toBe('assets.privateShare.refusal.excludeReason');
    expect(privateShareRefusalKey({ ok: false, error: 'period_locked' } as never)).toBe('assets.privateShare.refusal.period_locked');
    expect(privateShareRefusalKey({ ok: false, error: 'something_new' } as never)).toBeUndefined();
  });
});
