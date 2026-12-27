/**
 * assets-3 (H04 §2c), the run in the register. The fake engine answers like the real one: the preview from the input it
 * is given, the create only under the hash the preview showed. Asserted: the button books what stands on screen, once;
 * an asset left out is named and comes back; what is typed is stored when it is left; a register that moved books
 * nothing; a closed month and a missing right say why there is no button.
 */
import { describe, it, expect, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { AssetRun, inputArgs, parsePreview, EMPTY_INPUT } from './AssetRun';
import de from './messages.de-CH.json';
import shared from '../../i18n/de-CH.json';

const run = de.assets.run;
type Input = Record<string, unknown>;
type Asked = Array<{ action: string; input: Input }>;
const ok = (data: Input = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });
const no = (error: string, extra: Input = {}): RestResponse => ({ status: 422, body: { ok: false, error, ...extra } });

const ASSETS = [
  { id: 'a1', number: 'FA-0001', name: 'Laptop', categoryId: 'c1' },
  { id: 'a2', number: 'FA-0002', name: 'Lieferwagen', categoryId: 'c1' },
  { id: 'a3', number: 'FA-0003', name: 'Presse', categoryId: 'c2', unitName: 'm²' },
];
const LINE = (assetId: string, assetNumber: string, assetName: string, amountRappen: number, over: Input = {}): Input => ({
  assetId, assetNumber, assetName, amountRappen, nbvBeforeRappen: 500_000, nbvAfterRappen: 500_000 - amountRappen, isFinal: false, unitsProduced: null,
  fromPeriod: '2026-03', months: 1, monthAmounts: [{ period: '2026-03', amountRappen }], glDeprExpenseAccountId: 'x6', glAccumDeprAccountId: 'x1', ...over,
});

/** A register of two monthly assets and one that needs its units. `rev` moves when somebody else changes it. */
function engine(asked: Asked, over: { blocked?: string; rev?: () => number; kept?: Input; create?: () => RestResponse | null; shape?: (body: Input) => Input; yearStart?: string; frequency?: string; shares?: Input } = {}) {
  let kept: Input = over.kept ?? {};
  const compute = (input: Input) => {
    const out = (input.excludeAssetIds as string[] | undefined) ?? [];
    const units = ((input.unitsByAsset as Record<string, number> | undefined) ?? {}).a3;
    const lines: Input[] = [];
    const notIncluded: Input[] = [];
    const add = (id: string, n: string, name: string, amount: number, extra: Input = {}) =>
      out.includes(id) ? notIncluded.push({ assetId: id, assetNumber: n, reason: 'left_out' }) : lines.push(LINE(id, n, name, amount, extra));
    add('a1', 'FA-0001', 'Laptop', 10_000);
    add('a2', 'FA-0002', 'Lieferwagen', 60_817, { fromPeriod: '2026-01', months: 3, monthAmounts: [{ period: '2026-01', amountRappen: 20_272 }, { period: '2026-02', amountRappen: 20_273 }, { period: '2026-03', amountRappen: 20_272 }] });
    if (units === undefined) notIncluded.push({ assetId: 'a3', assetNumber: 'FA-0003', reason: 'missing_production_data' });
    else add('a3', 'FA-0003', 'Presse', units, { unitsProduced: units });
    const sum = (k: string) => lines.reduce((t, l) => t + (l[k] as number), 0);
    return (over.shape ?? ((b: Input) => b))({
      period: input.period, postingGranularity: 'detailed', lines, notIncluded,
      totalAmountRappen: sum('amountRappen'), totalNbvBeforeRappen: sum('nbvBeforeRappen'), totalNbvAfterRappen: sum('nbvAfterRappen'),
      warnings: [{ code: 'period_gap', assetId: 'a2', months: ['2026-01', '2026-02'] }],
      selectionHash: `${over.rev?.() ?? 1}:${JSON.stringify([input.period, out, units ?? null])}`,
      blocked: over.blocked === undefined ? null : { error: over.blocked }, bookedThrough: '2026-02', behindAssetIds: [], input: kept, defaultText: `Abschreibung ${String(input.period)}`,
    });
  };
  return async (action: string, raw: unknown): Promise<RestResponse> => {
    const input = (raw ?? {}) as Input;
    asked.push({ action, input });
    if (action === 'asset_depreciation_run_preview') return ok(compute(input));
    if (action === 'asset_depreciation_run_input_save') {
      kept = Object.fromEntries(Object.entries(input).filter(([k]) => !['workspaceId', 'period', 'idempotencyKey'].includes(k)));
      return ok({ input: kept });
    }
    if (action === 'asset_depreciation_run_create') {
      const forced = over.create?.();
      if (forced) return forced;
      return compute(input).selectionHash === input.expectedSelectionHash ? ok({ run: { id: 'run_1' }, lines: [] }) : no('run_changed');
    }
    if (action === 'asset_depreciation_run_post') return ok({ run: { id: input.runId } });
    if (action === 'asset_cost_center_shares_list' && over.shares !== undefined) return ok(over.shares);
    if (action === 'settings_get') return ok({ setting: { value: over.frequency ?? 'monthly' } });
    if (action === 'get_company_profile') return ok({ profile: { fiscalYearStart: over.yearStart ?? '01-01' } });
    return no('unknown_action');
  };
}

function mount(asked: Asked, over: Parameters<typeof engine>[1] = {}, period = '2026-03', costCenters: { value: string; label: string }[] = []) {
  const onBooked = vi.fn();
  const onPeriod = vi.fn();
  const onClose = vi.fn();
  render(
    <TillClientProvider client={new TillClient(engine(asked, over))}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <MemoryRouter>
            <AssetRun
              workspaceId="ws_test"
              period={period}
              onPeriod={onPeriod}
              onClose={onClose}
              onBooked={onBooked}
              assets={ASSETS}
              categories={[{ id: 'c1', code: 'MOB', name: 'Mobiliar' }, { id: 'c2', code: 'WZG', name: 'Werkzeuge' }]}
              costCenters={costCenters}
              accounts={[{ id: 'x6', number: '6800', name: 'Abschreibungen' }, { id: 'x1', number: '1509', name: 'Wertberichtigung' }]}
            />
          </MemoryRouter>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
  return { onBooked, onPeriod, onClose, user: userEvent.setup() };
}
const of = (asked: Asked, action: string) => asked.filter((a) => a.action === action);
const BOOK = (amount: string) => run.book.replace('{amount}', amount);

describe('the run in the register', () => {
  it('books exactly the figures shown: the create carries their hash, and the run is posted once', async () => {
    const asked: Asked = [];
    const { user, onBooked } = mount(asked);
    const button = await screen.findByRole('button', { name: BOOK("CHF 708.17") });
    await user.dblClick(button);
    await waitFor(() => expect(onBooked).toHaveBeenCalledTimes(1));
    expect(onBooked).toHaveBeenCalledWith({ runId: 'run_1', period: '2026-03', amountRappen: 70_817, input: EMPTY_INPUT });
    expect(of(asked, 'asset_depreciation_run_post')).toHaveLength(1);
    expect(of(asked, 'asset_depreciation_run_create')[0]?.input.expectedSelectionHash).toBe('1:["2026-03",[],null]');
    // The preview writes nothing: before the click the page only read.
    const before = asked.slice(0, asked.findIndex((a) => a.action === 'asset_depreciation_run_create'));
    expect(before.filter((a) => /_(create|post|save)$/.test(a.action))).toEqual([]);
  });

  it('an asset left out goes to «Nicht dabei» with its reason, is stored at once, and comes back', async () => {
    const asked: Asked = [];
    const { user } = mount(asked);
    await user.click(within((await screen.findByText('FA-0001')).closest('tr') as HTMLElement).getByRole('button', { name: run.leaveOut }));
    expect(await screen.findByRole('button', { name: BOOK('CHF 608.17') })).toBeEnabled();
    await waitFor(() => expect(of(asked, 'asset_depreciation_run_input_save').at(-1)?.input.excludeAssetIds).toEqual(['a1']));
    await user.click(screen.getByRole('button', { name: new RegExp(`^${run.notIncluded} 1`) }));
    const out = screen.getByRole('region', { name: run.notIncluded });
    expect(within(out).getByText(de.assets.depreciationRun.skipped.reason.left_out)).toBeInTheDocument();
    // The asset that waits for its units stands above with its field, and is not said twice.
    expect(within(out).queryByText('FA-0003')).toBeNull();
    expect(screen.getByLabelText('FA-0003 Presse m²')).toBeInTheDocument();
    await user.click(within(out).getByRole('button', { name: run.takeBackFor.replace('{asset}', 'FA-0001') }));
    expect(await screen.findByRole('button', { name: BOOK('CHF 708.17') })).toBeEnabled();
  });

  it('says nothing twice: the months only where they differ, no sum beside the one on the button', async () => {
    mount([]);
    await screen.findByRole('button', { name: BOOK('CHF 708.17') });
    const table = screen.getByRole('table', { name: run.title });
    // FA-0002 catches up two months and says so beside its name; the usual month is said once, above.
    const row = (number: string) => within(table).getByText(number).closest('tr') as HTMLElement;
    expect(within(row('FA-0002')).getByText(run.monthsMany.replace('{n}', '3'))).toBeInTheDocument();
    expect(within(row('FA-0001')).queryByText(/Monat/)).toBeNull();
    expect(within(table).queryByText('708.17')).toBeNull();
  });

  // The last months of a life: as many months as the run has, and none of them its own. The booking carries another
  // year's depreciation, so the row says which month and the mark says that it catches up.
  it('an asset that catches up says so even when it books as many months as the run', async () => {
    const shape = (b: Input): Input => ({
      ...b,
      lines: [LINE('a1', 'FA-0001', 'Laptop', 10_000, { fromPeriod: '2026-02', months: 1, monthAmounts: [{ period: '2026-02', amountRappen: 10_000 }], isFinal: true })],
      warnings: [{ code: 'period_gap', assetId: 'a1', months: ['2026-02'], priorYear: false }],
    });
    const { user } = mount([], { shape });
    const table = await screen.findByRole('table', { name: run.title });
    const row = (await within(table).findByText('FA-0001')).closest('tr') as HTMLElement;
    expect(within(row).getByRole('img', { name: run.catchUp.replace('{months}', 'Februar 2026') })).toBeInTheDocument();
    expect(within(row).getByText('Februar 2026')).toBeInTheDocument();
    await user.click(within(row).getByText('Laptop'));
    expect(within(await screen.findByLabelText(run.perMonth)).getByText('Februar 2026')).toBeInTheDocument();
  });

  it('undo right after leaving out restores the asset', async () => {
    const { user } = mount([]);
    await user.click(within((await screen.findByText('FA-0001')).closest('tr') as HTMLElement).getByRole('button', { name: run.leaveOut }));
    await screen.findByRole('button', { name: BOOK('CHF 608.17') });
    await user.click(screen.getByRole('button', { name: run.undo }));
    expect(await screen.findByRole('button', { name: BOOK('CHF 708.17') })).toBeInTheDocument();
  });

  it('missing units are a field: stored when it is left, refused in words when it is no whole number', async () => {
    const asked: Asked = [];
    const { user } = mount(asked);
    // The field says what is counted, for the eye beside it and for a screen reader in its name.
    const field = await screen.findByLabelText('FA-0003 Presse m²');
    await user.type(field, '12.5');
    await user.tab();
    expect(await screen.findByText(run.unitsWhole)).toBeInTheDocument();
    expect(of(asked, 'asset_depreciation_run_input_save')).toHaveLength(0);
    await user.clear(field);
    await user.type(field, '1200');
    await user.tab();
    expect(await screen.findByRole('button', { name: BOOK('CHF 720.17') })).toBeInTheDocument();
    await waitFor(() => expect(of(asked, 'asset_depreciation_run_input_save').at(-1)?.input.unitsByAsset).toEqual({ a3: 1200 }));
  });

  it('a filter in the heads narrows what is read, never what is booked; the total says it covers the whole run', async () => {
    const asked: Asked = [];
    const { user, onBooked } = mount(asked);
    expect(within((await screen.findByText('FA-0001')).closest('tr') as HTMLElement).getByText('Mobiliar')).toHaveAttribute('title', 'MOB Mobiliar');
    await user.type(screen.getByLabelText('FA-0003 Presse m²'), '1200');
    await user.tab();
    await screen.findByRole('button', { name: BOOK('CHF 720.17') });
    await user.click(screen.getByRole('button', { name: `Filter ${de.assets.register.col.category}` }));
    // The list shows the name; its code still finds it.
    fireEvent.change(within(screen.getByRole('group', { name: `Filter ${de.assets.register.col.category}` })).getByRole('textbox'), { target: { value: 'WZG' } });
    const table = screen.getByRole('table', { name: run.title });
    await waitFor(() => expect(within(table).queryByText('FA-0001')).toBeNull());
    expect(within(table).getByText('FA-0003')).toBeInTheDocument();
    expect(within(within(table).getByText(run.totalWhole).closest('tr') as HTMLElement).getByText('720.17')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: BOOK('CHF 720.17') }));
    await waitFor(() => expect(onBooked).toHaveBeenCalledTimes(1));
    const sent = of(asked, 'asset_depreciation_run_create')[0]?.input ?? {};
    expect(sent).toMatchObject({ unitsByAsset: { a3: 1200 } });
    expect(Object.keys(sent)).not.toContain('assetIds');
    expect(Object.keys(sent)).not.toContain('excludeAssetIds');
  });

  it('a filter that finds nothing says so and is cleared there; it never reads as an empty run', async () => {
    const { user } = mount([]);
    await screen.findByRole('button', { name: BOOK('CHF 708.17') });
    await user.click(screen.getByRole('button', { name: `Filter ${de.assets.register.col.category}` }));
    fireEvent.change(within(screen.getByRole('group', { name: `Filter ${de.assets.register.col.category}` })).getByRole('textbox'), { target: { value: 'gibt es nicht' } });
    // The table keeps its head (DataTable): the funnel, its open menu and the way out of the filter stand.
    const table = screen.getByRole('table', { name: run.title });
    await waitFor(() => expect(within(table).queryByText('FA-0001')).toBeNull());
    expect(within(table).getByText(shared.headerFilter.empty)).toBeInTheDocument();
    expect(within(within(table).getByText(run.totalWhole).closest('tr') as HTMLElement).getByText('708.17')).toBeInTheDocument();
    expect(screen.queryByText(/Noch nichts vorhanden/)).toBeNull();
    await user.click(within(screen.getByRole('group', { name: `Filter ${de.assets.register.col.category}` })).getByRole('button', { name: shared.headerFilter.clear.replace('{column}', de.assets.register.col.category) }));
    expect(await within(table).findByText('FA-0001')).toBeInTheDocument();
    expect(within(table).queryByText(shared.headerFilter.empty)).toBeNull();
  });

  it('the booking text is stored when it is left, changes no figure, and goes with the booking', async () => {
    const asked: Asked = [];
    const { user, onBooked } = mount(asked);
    await screen.findByRole('button', { name: BOOK('CHF 708.17') });
    await user.click(screen.getByRole('button', { name: run.options }));
    const text = screen.getByLabelText(run.text);
    expect(text).toHaveValue('Abschreibung 2026-03');
    const reads = of(asked, 'asset_depreciation_run_preview').length;
    await user.clear(text);
    await user.type(text, 'AfA März');
    await user.click(screen.getByRole('button', { name: BOOK('CHF 708.17') }));
    await waitFor(() => expect(onBooked).toHaveBeenCalled());
    expect(of(asked, 'asset_depreciation_run_input_save').at(-1)?.input.description).toBe('AfA März');
    expect(of(asked, 'asset_depreciation_run_post')[0]?.input.description).toBe('AfA März');
    expect(of(asked, 'asset_depreciation_run_preview')).toHaveLength(reads);
  });

  it('what was typed for the month before is taken up again', async () => {
    mount([], { kept: { excludeAssetIds: ['a2'], unitsByAsset: { a3: 500 } } });
    expect(await screen.findByRole('button', { name: BOOK('CHF 105.00') })).toBeInTheDocument();
    expect(screen.getByLabelText('FA-0003 Presse m²')).toHaveValue('500');
  });

  it('a register that moved in between books nothing and shows the new figures', async () => {
    const asked: Asked = [];
    let rev = 1;
    const { user, onBooked } = mount(asked, { rev: () => rev });
    const button = await screen.findByRole('button', { name: BOOK('CHF 708.17') });
    rev = 2;
    await user.click(button);
    expect(await screen.findByText(run.changed)).toBeInTheDocument();
    expect(of(asked, 'asset_depreciation_run_post')).toHaveLength(0);
    expect(onBooked).not.toHaveBeenCalled();
  });

  it('the same lines already waiting as a draft are booked as that draft', async () => {
    const asked: Asked = [];
    const { user, onBooked } = mount(asked, { create: () => no('run_already_exists', { runId: 'run_9' }) });
    await user.click(await screen.findByRole('button', { name: BOOK('CHF 708.17') }));
    await waitFor(() => expect(onBooked).toHaveBeenCalled());
    expect(of(asked, 'asset_depreciation_run_post')[0]?.input.runId).toBe('run_9');
  });

  it('a closed month has no button, it says why and leads to closing', async () => {
    mount([], { blocked: 'period_locked' });
    expect(await screen.findByText(run.blocked.locked.replace('{period}', 'März 2026'))).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /buchen$/ })).toBeNull();
    expect(screen.getByRole('link', { name: run.toClosing })).toHaveAttribute('href', '/periods');
  });

  it('an opened row shows each month and both accounts; the caught-up months are named', async () => {
    const { user } = mount([]);
    await user.click(await screen.findByRole('button', { name: /FA-0002.*Lieferwagen/, expanded: false }));
    const months = await screen.findByLabelText(run.perMonth);
    expect(within(months).getByText('Januar 2026')).toBeInTheDocument();
    expect(within(months).getByText('202.73')).toBeInTheDocument();
    expect(screen.getByText('6800 Abschreibungen')).toBeInTheDocument();
    expect(screen.getByText('1509 Wertberichtigung')).toBeInTheDocument();
    expect(screen.getByRole('img', { name: run.catchUp.replace('{months}', 'Januar 2026, Februar 2026') })).toBeInTheDocument();
  });

  it('an asset that serves several cost centres shows what its amount charges each, with the amount as their sum', async () => {
    const { user } = mount([], {
      shape: (body) => ({
        ...body,
        lines: (body.lines as Input[]).map((l, i) => (i === 0 ? { ...l, costCenterParts: [{ costCenterId: null, amountRappen: 12_345 }, { costCenterId: 'cc_x', amountRappen: Number(l.amountRappen) - 12_345 }] } : l)),
      }),
    });
    await user.click(await screen.findByRole('button', { name: /FA-0001.*Laptop/, expanded: false }));
    const parts = await screen.findByLabelText(run.costCenters);
    expect(within(parts).getByText('123.45')).toBeInTheDocument();
    expect(within(parts).getByText(run.assetSum.replace('{number}', 'FA-0001'))).toBeInTheDocument();
    // As picked: a small table with its head, the parts and the asset's amount as their sum.
    expect(within(parts).getAllByRole('columnheader')).toHaveLength(2);
    expect(within(parts).getAllByRole('row')).toHaveLength(4);
  });

  it('«Je Kostenstelle» shows the same run by cost centre, in the figures of the book, and the choice stays a view', async () => {
    const asked: Asked = [];
    const { user } = mount(asked, {
      shape: (body) => ({
        ...body,
        byCostCenter: [
          { costCenterId: 'cc_x', code: '100', name: 'Werkstatt', assets: 2, amountRappen: 58_472, lines: [{ assetId: 'a1', amountRappen: 7_655 }, { assetId: 'a2', amountRappen: 50_817 }] },
          { costCenterId: null, code: null, name: null, assets: 2, amountRappen: 12_345, lines: [{ assetId: 'a1', amountRappen: 2_345 }, { assetId: 'a2', amountRappen: 10_000 }] },
        ],
      }),
    }, '2026-03', [{ value: 'cc_x', label: '100 Werkstatt' }]);
    await screen.findByRole('button', { name: /FA-0001.*Laptop/, expanded: false });
    await user.click(screen.getByRole('radio', { name: run.groupingOf.cost_center }));
    // The pick says a cost centre by its name.
    const row = await screen.findByRole('button', { name: /^Werkstatt/, expanded: false });
    expect(screen.getByText('584.72')).toBeInTheDocument();
    expect(screen.getByText('123.45')).toBeInTheDocument();
    expect(screen.getByText('708.17')).toBeInTheDocument();
    expect(screen.getByText(de.assets.cc.none)).toBeInTheDocument();
    await user.click(row);
    const parts = await screen.findByLabelText('Werkstatt');
    expect(within(parts).getByText('FA-0002')).toBeInTheDocument();
    expect(within(parts).getByText('Lieferwagen')).toBeInTheDocument();
    expect(within(parts).getAllByRole('columnheader')).toHaveLength(3);
    expect(within(parts).getByText('508.17')).toBeInTheDocument();
    // A way to read the run: nothing about the run itself was stored or sent again.
    expect(of(asked, 'asset_depreciation_run_input_save')).toHaveLength(0);
    await user.click(screen.getByRole('radio', { name: run.groupingOf.asset }));
    expect(await screen.findByRole('button', { name: /FA-0001.*Laptop/, expanded: false })).toBeInTheDocument();
  });

  it('«Je Anlage» says each asset\'s cost centres and the total, where the company divides an asset', async () => {
    mount([], {
      shape: (body) => ({
        ...body,
        lines: (body.lines as Input[]).map((l, i) => (i === 0 ? { ...l, costCenterParts: [{ costCenterId: 'cc_x', amountRappen: 7_655 }, { costCenterId: null, amountRappen: 2_345 }] } : l)),
        byCostCenter: [
          { costCenterId: 'cc_x', code: '100', name: 'Werkstatt', assets: 2, amountRappen: 58_472, lines: [{ assetId: 'a1', amountRappen: 7_655 }, { assetId: 'a2', amountRappen: 50_817 }] },
          { costCenterId: null, code: null, name: null, assets: 1, amountRappen: 2_345, lines: [{ assetId: 'a1', amountRappen: 2_345 }] },
        ],
      }),
    }, '2026-03', [{ value: 'cc_x', label: '100 Werkstatt' }]);
    await screen.findByRole('button', { name: /FA-0001.*Laptop/, expanded: false });
    // The larger part first, the others counted; an asset on one cost centre says that one.
    expect(screen.getByText(`Werkstatt · ${de.assets.cc.none}`)).toBeInTheDocument();
    expect(screen.getByText('Werkstatt')).toBeInTheDocument();
    expect(screen.getByText(run.sum)).toBeInTheDocument();
  });

  it('a run of assets on one cost centre each has no such column', async () => {
    mount([], {}, '2026-03', [{ value: 'cc_x', label: '100 Werkstatt' }]);
    await screen.findByRole('button', { name: /FA-0001.*Laptop/, expanded: false });
    expect(screen.queryByRole('columnheader', { name: de.assets.depreciationRun.costCenter })).toBeNull();
  });

  it('a company without cost centres has no such switch', async () => {
    mount([]);
    await screen.findByRole('button', { name: /FA-0001.*Laptop/, expanded: false });
    expect(screen.queryByRole('radio', { name: run.groupingOf.cost_center })).toBeNull();
  });

  it('says how the month was divided: the days of each set, or the whole month by its last day', async () => {
    const divided = (body: Input) => ({ ...body, lines: (body.lines as Input[]).map((l, i) => (i === 0 ? { ...l, costCenterParts: [{ costCenterId: 'cc_x', amountRappen: 6_000 }, { costCenterId: 'cc_y', amountRappen: 4_000 }] } : l)) });
    const set = (setId: string, validFrom: string, shares: [string, number][]) => ({ setId, validFrom, validUntil: null, replaced: false, inForce: false, shares: shares.map(([costCenterId, percent]) => ({ costCenterId, percent })), setBy: 'usr_nora', setAt: null });
    const sets = [set('s2', '2026-03-16', [['cc_x', 50], ['cc_y', 50]]), set('s1', '2026-01-01', [['cc_x', 70], ['cc_y', 30]])];
    const centers = [{ value: 'cc_x', label: '100 Werkstatt' }, { value: 'cc_y', label: '200 Montage' }];
    const first = mount([], { shape: divided, shares: { used: true, monthRule: 'by_days', sets } }, '2026-03', centers);
    await first.user.click(await screen.findByRole('button', { name: /FA-0001.*Laptop/, expanded: false }));
    expect(await screen.findByText('01. bis 15.03.: 100 Werkstatt 70 % · 200 Montage 30 % / 16. bis 31.03.: 100 Werkstatt 50 % · 200 Montage 50 %')).toBeInTheDocument();
    cleanup();
    const second = mount([], { shape: divided, shares: { used: true, monthRule: 'month_end', sets } }, '2026-03', centers);
    await second.user.click(await screen.findByRole('button', { name: /FA-0001.*Laptop/, expanded: false }));
    expect(await screen.findByText('Ganzer Monat nach den Anteilen am 31.03.')).toBeInTheDocument();
  });

  it('an asset on one cost centre shows no parts', async () => {
    const { user } = mount([]);
    await user.click(await screen.findByRole('button', { name: /FA-0002.*Lieferwagen/, expanded: false }));
    await screen.findByText('6800 Abschreibungen');
    expect(screen.queryByLabelText(run.costCenters)).toBeNull();
  });

  it('without a period in the address it takes the one of the workspace frequency', async () => {
    const { onPeriod } = mount([], {}, 'neu');
    await waitFor(() => expect(onPeriod).toHaveBeenCalledWith(expect.stringMatching(/^\d{4}-\d{2}$/)));
  });
});

describe('the run in a business year from July (W18)', () => {
  it('starts with the business year by its own name, never with a calendar year', async () => {
    for (const asked of ['neu', '2026']) {
      const calls: Asked = [];
      const { onPeriod } = mount(calls, { yearStart: '07-01', frequency: 'yearly' }, asked);
      await waitFor(() => expect(onPeriod).toHaveBeenCalledWith(expect.stringMatching(/^\d{4}\/\d{2}$/)));
      expect(of(calls, 'asset_depreciation_run_preview')).toHaveLength(0);
      cleanup();
    }
  });

  it('says what an earlier calendar run left in this year, which units are still asked for, and what was typed before', async () => {
    const asked: Asked = [];
    const { user } = mount(
      asked,
      {
        yearStart: '07-01',
        shape: (b) => ({
          ...b,
          warnings: [
            { code: 'earlier_year_in_year', runId: 'r1', period: '2026', months: ['2026-01', '2026-02', '2026-06'], amountRappen: 120_000, unitsAssetNumbers: ['FA-0003'] },
            { code: 'units_open_months', assetId: 'a3', assetNumber: 'FA-0003', from: '2027-06', to: '2027-06' },
            { code: 'input_under_old_name', period: '2026', input: { unitsByAsset: { a3: 5000 }, excludeAssetIds: ['a1'], description: 'AfA' } },
          ],
        }),
      },
      '2026/27',
    );
    expect(await screen.findByRole('img', { name: `${run.earlierYear.replace('{period}', '2026').replace('{amount}', "CHF 1'200.00").replace('{months}', 'Januar 2026 bis Juni 2026')} ${run.earlierYearUnits.replace('{period}', '2026').replace('{assets}', 'FA-0003')}` })).toBeInTheDocument();
    expect(screen.getByRole('img', { name: run.unitsOpen.replace('{months}', 'Juni 2027') })).toBeInTheDocument();
    // It names everything that was saved, and goes as soon as this year has something of its own.
    const old = run.oldName.replace('{period}', '2026').replace('{said}', `FA-0003 5000 m²; ${run.notIncluded} FA-0001; ${run.text} «AfA»`);
    expect(screen.getByRole('img', { name: old })).toBeInTheDocument();
    await user.click(within((await screen.findByText('FA-0002')).closest('tr') as HTMLElement).getByRole('button', { name: run.leaveOut }));
    await waitFor(() => expect(screen.queryByRole('img', { name: old })).toBeNull());
    expect(of(asked, 'asset_depreciation_run_preview')[0]?.input.period).toBe('2026/27');
  });

  it('says nothing of an old name under which nothing is left', async () => {
    mount([], { yearStart: '07-01', shape: (b) => ({ ...b, warnings: [{ code: 'input_under_old_name', period: '2026', input: { unitsByAsset: {}, excludeAssetIds: [] } }] }) }, '2026/27');
    await screen.findByText('FA-0002');
    expect(screen.queryByRole('img', { name: /Januar bis Dezember 2026/ })).toBeNull();
  });

  it('offers no quarter and no year where the business year begins in the middle of a month', async () => {
    const { user } = mount([], { yearStart: '07-15' });
    await user.click(await screen.findByRole('button', { name: run.options }));
    await waitFor(() => expect(screen.queryByText(de.assets.depreciationRun.frequencyOf.quarter)).toBeNull());
    expect(screen.getByText(de.assets.depreciationRun.frequencyOf.month)).toBeInTheDocument();
  });
});

describe('the run (pure)', () => {
  it('nothing chosen is nothing sent, and an answer without a hash is no preview', () => {
    expect(inputArgs(EMPTY_INPUT)).toEqual({});
    expect(parsePreview({ lines: [] })).toBeNull();
  });
});
