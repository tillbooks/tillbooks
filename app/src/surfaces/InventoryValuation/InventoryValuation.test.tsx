/**
 * J03, the Inventory -> Bewertung surface. The suite follows the Studio discipline: a transport
 * answers `whoami` and the reads, loading is asserted through rendered content rather than through a
 * spinner, and every string it looks for is read from the message fragment, never typed here.
 *
 * What it holds beyond "the page renders": the layer table appears only when there are layers, the
 * as-of picker really re-runs the pure read at the date the operator chose, the net-realisable-value
 * field reaches the engine as a per-item map (which is where an OR 960c write-down comes from), a
 * dated default change sends `effectiveFrom` (the field the period lock answers to), and the engine's
 * refusals arrive as readable copy instead of a generic failure.
 */
import { describe, it, expect } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { CapabilitiesProvider } from '../../lib/CapabilitiesProvider';
import InventoryValuation from './index';
import de from './messages.de-CH.json';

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

const ITEM = { id: 'it_1', name: 'Widget', trackStock: true };

const METHODS = ok({
  methods: [
    { method: 'weighted_average', enabled: true, requiresStandardCost: false, isDefault: false },
    { method: 'fifo', enabled: true, requiresStandardCost: false, isDefault: true },
    { method: 'standard_cost', enabled: false, requiresStandardCost: true, isDefault: false },
  ],
  defaultMethod: 'fifo',
  defaultSource: 'workspace',
  defaultEffectiveFrom: '2026-01-01',
});

const WD = (over: Record<string, unknown> = {}) => ({ id: 'wd_1', unitValueMinor: 900, since: '2026-12-31', qty: null, locationId: null, lotId: null, locationName: null, lotNumber: null, ...over });
const ROW = (over: Record<string, unknown> = {}) => ({
  itemId: 'it_1',
  itemName: 'Widget',
  method: 'fifo',
  methodSource: 'workspace',
  methodEffectiveFrom: '2026-01-01',
  qtyOnHand: 70,
  costedQty: 70,
  uncostedQty: 0,
  unitCostMinor: 1200,
  totalValueMinor: 84_000,
  layers: [{ sourceMovementId: 'mv_2', receiptDate: '2026-01-05', originalQty: 80, remainingQty: 70, unitCostMinor: 1200 }],
  lcmApplied: false,
  writeDownMinor: 0,
  varianceMinor: null,
  reason: null,
  warnings: [],
  missingCostMovementIds: [],
  valuationBasis: 'direct',
  ...over,
});

const baseCanned = (): Canned => ({
  whoami: ok({
    actor: 'studio',
    role: null,
    isMember: true,
    provisioned: true,
    memberId: 'm1',
    userId: 'u1',
    capabilities: ['read_master_data', 'manage_master_data'],
  }),
  list_items: ok({ items: [ITEM] }),
  inventory_valuation_methods: METHODS,
  inventory_valuation_method_history: ok({
    assignments: [
      {
        id: 'iv_1',
        scope: 'workspace',
        itemId: null,
        method: 'fifo',
        effectiveFrom: '2026-01-01',
        reason: 'Umstellung per Jahresbeginn',
        forceRevaluation: false,
        createdBy: 'studio',
      },
    ],
    total: 1,
  }),
  inventory_valuation_preview: ok({ asOf: null, items: [ROW()], totalValueMinor: 84_000, totalWriteDownMinor: 0 }),
});

/** Where the preview hands over to, with what it hands over. */
function Landed() {
  return <output data-testid="landed">{JSON.stringify(useLocation().state)}</output>;
}

function renderSurface(canned: Canned, asked?: Array<{ action: string; input: Record<string, unknown> }>, path = '/inventory-valuation', transport = fakeTransport(canned, asked)) {
  return render(
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <CapabilitiesProvider>
            <MemoryRouter initialEntries={[path]}>
              <Routes>
                <Route path="/inventory-valuation" element={<InventoryValuation />} />
                <Route path="/inventory-valuation-runs" element={<Landed />} />
              </Routes>
            </MemoryRouter>
          </CapabilitiesProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
}

describe('InventoryValuation, the balance-sheet figure and the basis behind it', () => {
  it('renders the method registry, the item value and its FIFO layers', async () => {
    renderSurface(baseCanned());
    const widget = await screen.findByRole('button', { name: 'Widget' });

    // The methods come from the engine's own registry read, including the one that is off.
    expect(screen.getByText(de.invValuation.methodDesc.standard_cost)).toBeInTheDocument();
    // The default in force is stated with the date it started: Stetigkeit without opening the
    // history. (The same date also appears in the history table below, hence the scoped query.)
    expect(screen.getByText(/2026-01-01/, { selector: '.iv-muted' })).toHaveTextContent(de.invValuation.method.fifo);
    // The workspace total, formatted as money rather than raw Rappen, shows before any item is opened.
    await waitFor(() => expect(screen.getAllByText('CHF 840.00').length).toBeGreaterThan(0));

    // Opening the item loads its costing detail: the value, formatted as money, and its FIFO layer
    // table (which renders only because the row carried a layer).
    await userEvent.click(widget);
    expect(await screen.findByText(de.invValuation.layers.title)).toBeInTheDocument();
    expect(screen.getByText('05.01.2026')).toBeInTheDocument();
    // The item value, the single layer's value and the workspace total all read CHF 840.00 here.
    expect(screen.getAllByText('CHF 840.00').length).toBeGreaterThan(0);
  });

  it('two layers of one receipt stay two rows, in any order: a row of the table is the layer, not its movement', async () => {
    // One receipt booked back in two parts leaves two layers with one `sourceMovementId`. Keyed by the movement alone,
    // the table would show one of them twice after a sort, or drop one.
    const twice = [
      { sourceMovementId: 'mv_2', receiptDate: '2026-01-05', originalQty: 80, remainingQty: 30, unitCostMinor: 1200 },
      { sourceMovementId: 'mv_2', receiptDate: '2026-02-09', originalQty: 40, remainingQty: 40, unitCostMinor: 1300 },
    ];
    const canned = baseCanned();
    canned.inventory_valuation_preview = ok({ asOf: null, items: [ROW({ layers: twice })], totalValueMinor: 84_000, totalWriteDownMinor: 0 });
    renderSurface(canned);
    await userEvent.click(await screen.findByRole('button', { name: 'Widget' }));
    await screen.findByText(de.invValuation.layers.title);
    const days = () => ['05.01.2026', '09.02.2026'].map((day) => screen.getAllByText(day).length);
    expect(days()).toEqual([1, 1]);
    // Every head of the layer table that sorts: pressed twice, both layers still stand once each.
    const heads = [...document.querySelectorAll('th button')].filter((b) => b.closest('table')?.textContent?.includes('05.01.2026'));
    expect(heads.length).toBeGreaterThan(0);
    for (const head of heads) {
      await userEvent.click(head);
      expect(days()).toEqual([1, 1]);
      await userEvent.click(head);
      expect(days()).toEqual([1, 1]);
    }
  });

  it('hides the layer table for a method that has no layers', async () => {
    const canned = baseCanned();
    canned.inventory_valuation_preview = ok({
      items: [ROW({ method: 'weighted_average', layers: [] })],
      totalValueMinor: 84_000,
      totalWriteDownMinor: 0,
    });
    renderSurface(canned);
    // D152 rule 5: the item opens by the person's act.
    await userEvent.click(await screen.findByRole('button', { name: 'Widget' }));
    await waitFor(() => expect(screen.queryByText(de.invValuation.layers.title)).not.toBeInTheDocument());
  });

  it('re-runs the pure preview at the as-of date the operator picks', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    renderSurface(baseCanned(), asked);
    // D152 rule 5: the item opens by the person's act.
    await userEvent.click(await screen.findByRole('button', { name: 'Widget' }));

    // One day, one read: nothing is asked while the day is typed, and the field hands it on when it is left.
    fireEvent.change(screen.getByLabelText(de.invValuation.asOf), { target: { value: '30.06.2026' } });
    expect(asked.some((a) => a.input.asOf === '2026-06-30')).toBe(false);
    fireEvent.blur(screen.getByLabelText(de.invValuation.asOf));

    await waitFor(() => {
      const dated = asked.filter((a) => a.action === 'inventory_valuation_preview' && a.input.asOf === '2026-06-30');
      expect(dated.length).toBeGreaterThan(0);
    });
    const call = asked.filter((a) => a.action === 'inventory_valuation_preview' && a.input.asOf === '2026-06-30').at(-1);
    expect(call?.input.itemIds).toEqual(['it_1']);
  });

  it('sends the net realisable value as a per-item map and shows the write-down', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const canned = baseCanned();
    canned.inventory_valuation_preview = (input) =>
      input.netRealisableValues === undefined
        ? ok({ items: [ROW()], totalValueMinor: 84_000, totalWriteDownMinor: 0 })
        : ok({
            items: [ROW({ lcmApplied: true, unitCostMinor: 900, totalValueMinor: 63_000, writeDownMinor: 21_000 })],
            totalValueMinor: 63_000,
            totalWriteDownMinor: 21_000,
          });
    renderSurface(canned, asked);
    // D152 rule 5: the item opens by the person's act.
    await userEvent.click(await screen.findByRole('button', { name: 'Widget' }));

    // One commit, for the same reason: typing "9,00" a character at a time would fire several previews
    // and assert against whichever one happened to land first. lg-val-nrv-input: the field takes francs,
    // Swiss input, so "9,00" is 900 Rappen (it read Rappen through parseInt: "12.50" became 12 Rappen).
    fireEvent.change(screen.getByLabelText(de.invValuation.netRealisableValue), { target: { value: '9,00' } });

    await waitFor(() => expect(screen.getByText(de.invValuation.lcmApplied)).toBeInTheDocument());
    const withNrv = asked.filter((a) => a.action === 'inventory_valuation_preview' && a.input.netRealisableValues !== undefined).at(-1);
    expect(withNrv?.input.netRealisableValues).toEqual({ it_1: 900 });
    expect(screen.getByText('CHF 210.00')).toBeInTheDocument();
  });

  it('records the typed value when the field is left, so the next run books what is shown, and takes it back in its own act', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const canned = baseCanned();
    let recorded: number | null = null;
    canned.inventory_valuation_preview = (input) =>
      ok({
        items: [
          recorded === null && input.netRealisableValues === undefined
            ? ROW()
            : ROW({ lcmApplied: true, unitCostMinor: 900, totalValueMinor: 63_000, writeDownMinor: 21_000, standingWriteDowns: recorded === null ? [] : [WD({ unitValueMinor: recorded })] }),
        ],
        totalValueMinor: 63_000,
        totalWriteDownMinor: 21_000,
      });
    canned.inventory_writedown_set = (input) => {
      recorded = input.netRealisableValueMinor as number;
      return ok({ writeDown: { id: 'wd_1' } });
    };
    canned.inventory_writedown_release = () => {
      recorded = null;
      return ok({ writeDown: { id: 'wd_2' } });
    };
    renderSurface(canned, asked);
    await userEvent.click(await screen.findByRole('button', { name: 'Widget' }));
    const field = screen.getByLabelText(de.invValuation.netRealisableValue);
    fireEvent.change(screen.getByLabelText(de.invValuation.asOf), { target: { value: '31.12.2026' } });
    fireEvent.blur(screen.getByLabelText(de.invValuation.asOf));
    fireEvent.change(field, { target: { value: '9,00' } });
    fireEvent.blur(field);

    await waitFor(() => expect(asked.filter((a) => a.action === 'inventory_writedown_set')).toHaveLength(1));
    expect(asked.find((a) => a.action === 'inventory_writedown_set')?.input).toMatchObject({ itemId: 'it_1', asOf: '2026-12-31', netRealisableValueMinor: 900, seenWriteDownId: 'none' });
    // The field now shows the recorded value, and leaving it again records nothing twice.
    await waitFor(() => expect(screen.getByLabelText(de.invValuation.netRealisableValue)).toHaveValue('9.00'));
    fireEvent.blur(screen.getByLabelText(de.invValuation.netRealisableValue));
    expect(asked.filter((a) => a.action === 'inventory_writedown_set')).toHaveLength(1);

    await userEvent.click(await screen.findByRole('button', { name: de.invValuation.release }));
    await waitFor(() => expect(asked.filter((a) => a.action === 'inventory_writedown_release')).toHaveLength(1));
    expect(asked.find((a) => a.action === 'inventory_writedown_release')?.input).toMatchObject({ itemId: 'it_1', seenWriteDownId: 'wd_1' });
    await waitFor(() => expect(screen.getByLabelText(de.invValuation.netRealisableValue)).toHaveValue(''));
  });

  it('shows the newer value when somebody else recorded one meanwhile, and never overwrites it', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const canned = baseCanned();
    let stands = WD({ unitValueMinor: 900 });
    canned.inventory_valuation_preview = () => ok({ items: [ROW({ lcmApplied: true, writeDownMinor: 1, standingWriteDowns: [stands] })], totalValueMinor: 1, totalWriteDownMinor: 1 });
    canned.inventory_writedown_set = () => {
      stands = WD({ id: 'wd_9', unitValueMinor: 300 });
      return reject('write_down_changed', { current: { id: 'wd_9', unitValueRappen: 300 } });
    };
    renderSurface(canned, asked);
    await userEvent.click(await screen.findByRole('button', { name: 'Widget' }));
    await waitFor(() => expect(screen.getByLabelText(de.invValuation.netRealisableValue)).toHaveValue('9.00'));
    fireEvent.change(screen.getByLabelText(de.invValuation.netRealisableValue), { target: { value: '2.00' } });
    fireEvent.blur(screen.getByLabelText(de.invValuation.netRealisableValue));
    expect(await screen.findByText(de.invValuation.errors.write_down_changed)).toBeInTheDocument();
    expect(asked.find((a) => a.action === 'inventory_writedown_set')?.input).toMatchObject({ seenWriteDownId: 'wd_1' });
    await waitFor(() => expect(screen.getByLabelText(de.invValuation.netRealisableValue)).toHaveValue('3.00'));
  });

  it('confirms the value that stands for a later balance day with Enter, and takes the write-down of one place back by itself', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const canned = baseCanned();
    const place = WD({ id: 'wd_2', unitValueMinor: 300, qty: 40, locationId: 'loc_2', locationName: 'Aussenlager' });
    canned.inventory_valuation_preview = () => ok({ items: [ROW({ lcmApplied: true, writeDownMinor: 1, standingWriteDowns: [WD(), place] })], totalValueMinor: 1, totalWriteDownMinor: 1 });
    canned.inventory_writedown_set = () => ok({ writeDown: { id: 'wd_3' } });
    canned.inventory_writedown_release = () => ok({ writeDown: { id: 'wd_4' } });
    renderSurface(canned, asked);
    await userEvent.click(await screen.findByRole('button', { name: 'Widget' }));
    fireEvent.change(screen.getByLabelText(de.invValuation.asOf), { target: { value: '31.12.2027' } });
    fireEvent.blur(screen.getByLabelText(de.invValuation.asOf));
    await waitFor(() => expect(screen.getByLabelText(de.invValuation.netRealisableValue)).toHaveValue('9.00'));
    fireEvent.blur(screen.getByLabelText(de.invValuation.netRealisableValue));
    expect(asked.filter((a) => a.action === 'inventory_writedown_set')).toHaveLength(0);
    fireEvent.keyDown(screen.getByLabelText(de.invValuation.netRealisableValue), { key: 'Enter' });
    await waitFor(() => expect(asked.find((a) => a.action === 'inventory_writedown_set')?.input).toMatchObject({ asOf: '2027-12-31', netRealisableValueMinor: 900 }));
    await userEvent.click(await screen.findByRole('button', { name: de.invValuation.releaseScope.replace('{scope}', 'Aussenlager') }));
    await waitFor(() => expect(asked.find((a) => a.action === 'inventory_writedown_release')?.input).toMatchObject({ locationId: 'loc_2', seenWriteDownId: 'wd_2' }));
  });

  it('says after the act which place keeps a lower value, which one now takes the new one, and that a bound statement no longer decides', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const canned = baseCanned();
    const low = { ...WD({ id: 'wd_2', unitValueMinor: 100, locationId: 'loc_2', locationName: 'Aussenlager' }), unitValueRappen: 100 };
    const high = { ...WD({ id: 'wd_3', unitValueMinor: 900, locationId: 'loc_3', locationName: 'Keller', boundQty: 40 }), unitValueRappen: 900 };
    canned.inventory_valuation_preview = () => ok({ items: [ROW({ lcmApplied: true, writeDownMinor: 1, standingWriteDowns: [low, high] })], totalValueMinor: 1, totalWriteDownMinor: 1 });
    canned.inventory_writedown_set = () => ok({ writeDown: { id: 'wd_4', qty: null }, replaced: null, notReached: [low], nowBinds: [high], laterStatements: [] });
    renderSurface(canned, asked);
    await userEvent.click(await screen.findByRole('button', { name: 'Widget' }));
    expect(await screen.findByText(new RegExp(de.invValuation.bound))).toHaveTextContent('Keller');
    const field = screen.getByLabelText(de.invValuation.netRealisableValue);
    fireEvent.change(field, { target: { value: '3.00' } });
    fireEvent.blur(field);
    const notes = await screen.findByTestId('write-down-notes');
    expect([...notes.querySelectorAll('li')].map((li) => li.textContent)).toEqual([
      de.invValuation.notes.not_reached.replace('{scope}', 'Aussenlager').replace('{value}', 'CHF 1.00'),
      de.invValuation.notes.binds.replace('{scope}', 'Keller').replace('{value}', 'CHF 9.00'),
    ]);
  });

  it('typed again beside a place with a higher value of its own, the value is stated anew instead of being dropped', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const canned = baseCanned();
    const place = WD({ id: 'wd_2', unitValueMinor: 950, locationId: 'loc_2', locationName: 'Aussenlager' });
    canned.inventory_valuation_preview = () => ok({ items: [ROW({ lcmApplied: true, writeDownMinor: 1, standingWriteDowns: [WD({ unitValueMinor: 900 }), place] })], totalValueMinor: 1, totalWriteDownMinor: 1 });
    canned.inventory_writedown_set = () => ok({ writeDown: { id: 'wd_3' } });
    renderSurface(canned, asked);
    await userEvent.click(await screen.findByRole('button', { name: 'Widget' }));
    await waitFor(() => expect(screen.getByLabelText(de.invValuation.netRealisableValue)).toHaveValue('9.00'));
    fireEvent.change(screen.getByLabelText(de.invValuation.netRealisableValue), { target: { value: '9,00' } });
    fireEvent.blur(screen.getByLabelText(de.invValuation.netRealisableValue));
    await waitFor(() => expect(asked.find((a) => a.action === 'inventory_writedown_set')?.input).toMatchObject({ netRealisableValueMinor: 900 }));
  });

  it('asks for the reason only when the company requires one, and then records it with the value', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const canned = baseCanned();
    canned.inventory_writedown_set = (input) => (input.reason === undefined ? reject('reason_required', { field: 'reason' }) : ok({ writeDown: { id: 'wd_1' } }));
    renderSurface(canned, asked);
    await userEvent.click(await screen.findByRole('button', { name: 'Widget' }));
    expect(screen.queryByLabelText(de.invValuation.writeDownReason)).toBeNull();
    const field = screen.getByLabelText(de.invValuation.netRealisableValue);
    fireEvent.change(field, { target: { value: '9,00' } });
    fireEvent.blur(field);
    const why = await screen.findByLabelText(de.invValuation.writeDownReason);
    fireEvent.change(why, { target: { value: 'Nass geworden' } });
    fireEvent.blur(why);
    await waitFor(() => expect(asked.filter((a) => a.action === 'inventory_writedown_set').at(-1)?.input).toMatchObject({ reason: 'Nass geworden', netRealisableValueMinor: 900 }));
  });

  const mayRun = (canned: Canned): Canned => ({ ...canned, whoami: ok({ actor: 'studio', role: null, isMember: true, provisioned: true, memberId: 'm1', userId: 'u1', capabilities: ['read_master_data', 'manage_master_data', 'post'] }) });

  const open = async (canned: Canned = baseCanned(), asked?: Array<{ action: string; input: Record<string, unknown> }>) => {
    renderSurface(mayRun(canned), asked);
    await userEvent.click(await screen.findByRole('button', { name: 'Widget' }));
    return { value: screen.getByLabelText(de.invValuation.netRealisableValue), day: screen.getByLabelText(de.invValuation.asOf), start: screen.getByRole('button', { name: de.invValuation.startRun }) };
  };
  const handed = async () => JSON.parse((await screen.findByTestId('landed')).textContent ?? '').valuationRun;
  const lower = (text: string, reason = '') => ({ itemId: 'it_1', itemName: 'Widget', text, reason });

  it('says that it is a preview, and starts the run with the day and the value as they stand in their fields', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const { value, day, start } = await open(baseCanned(), asked);
    expect(await screen.findByText(de.invValuation.previewOnly)).toBeInTheDocument();
    await userEvent.clear(day);
    await userEvent.type(day, '31.12.2026');
    await userEvent.type(value, '9,00');
    await userEvent.click(start);
    expect(await handed()).toEqual({ workspaceId: 'ws_test', asOf: '2026-12-31', lower: lower('9,00') });
    // The press records nothing by itself: the run does, once it is posted.
    expect(asked.filter((a) => a.action === 'inventory_writedown_set')).toHaveLength(0);
  });

  it('takes the day also when its field was never left, and goes back to it when it is no day', async () => {
    const { day, start } = await open();
    await userEvent.clear(day);
    await userEvent.type(day, '31.13.2026');
    await userEvent.click(start);
    expect(day).toBeInvalid();
    expect(day).toHaveFocus();
    expect(screen.queryByTestId('landed')).toBeNull();
    await userEvent.clear(day);
    await userEvent.type(day, '31.12.2026');
    await userEvent.click(start);
    expect(await handed()).toEqual({ workspaceId: 'ws_test', asOf: '2026-12-31' });
  });

  for (const typed of ['9.505', '99']) {
    it(`a value refused here (${typed}) goes along, so the run says why it does not count; one corrected since replaces it`, async () => {
      const { value } = await open({ ...baseCanned(), inventory_writedown_set: reject('value_not_below_cost') });
      await userEvent.type(value, typed);
      await userEvent.tab();
      expect(await screen.findByRole('alert')).toBeInTheDocument();
      expect(value).toHaveValue('');
      if (typed === '99') await userEvent.type(value, '8');
      await userEvent.click(screen.getByRole('button', { name: de.invValuation.startRun }));
      expect((await handed()).lower).toEqual(lower(typed === '99' ? '8' : typed));
    });
  }

  it('a value typed while another is on its way goes along, and so does the reason', async () => {
    const canned = mayRun({ ...baseCanned(), inventory_writedown_set: reject('reason_required', { field: 'reason' }) });
    const plain = fakeTransport(canned);
    let answer: () => void = () => {};
    const slow: Transport = async (action, input, ...rest) => {
      if (action === 'inventory_writedown_set' && input?.netRealisableValueMinor === 900) await new Promise<void>((go) => (answer = go));
      return plain(action, input, ...rest);
    };
    renderSurface(canned, undefined, '/inventory-valuation', slow);
    await userEvent.click(await screen.findByRole('button', { name: 'Widget' }));
    const value = screen.getByLabelText(de.invValuation.netRealisableValue);
    await userEvent.type(value, '9{Enter}');
    await userEvent.clear(value);
    await userEvent.type(value, '8');
    await act(async () => answer());
    await userEvent.type(await screen.findByLabelText(de.invValuation.writeDownReason), 'Nass geworden');
    await userEvent.click(screen.getByRole('button', { name: de.invValuation.startRun }));
    expect((await handed()).lower).toEqual(lower('8', 'Nass geworden'));
  });

  /** 9.00 stands from 10.12.2026 on, and not before. */
  const fromTenth = (): Canned => ({
    ...baseCanned(),
    inventory_writedown_set: reject('value_not_below_cost'),
    inventory_valuation_preview: (input) => ok({ items: [ROW({ standingWriteDowns: String(input.asOf ?? '9999') < '2026-12-10' ? [] : [WD({ since: '2026-12-10' })] })], totalValueMinor: 0, totalWriteDownMinor: 0 }),
  });

  it('a value that stands goes along to a day before it begins, with the day it begins; on that day itself the run reads it', async () => {
    for (const [to, goes] of [['30.11.2026', { ...lower('9.00'), since: '2026-12-10' }], ['10.12.2026', undefined]] as const) {
      const { value, day, start } = await open(fromTenth());
      await waitFor(() => expect(value).toHaveValue('9.00'));
      await userEvent.clear(day);
      await userEvent.type(day, to);
      await userEvent.click(start);
      expect((await handed()).lower).toEqual(goes);
      cleanup();
    }
  });

  it('once the day is left, the field speaks for that day, and so does the run', async () => {
    const { value, day, start } = await open(fromTenth());
    await waitFor(() => expect(value).toHaveValue('9.00'));
    await userEvent.clear(day);
    await userEvent.type(day, '30.11.2026{Tab}');
    await waitFor(() => expect(value).toHaveValue(''));
    await userEvent.click(start);
    expect(await handed()).not.toHaveProperty('lower');
  });

  it('a refused value goes before the one that stands', async () => {
    const { value, day, start } = await open(fromTenth());
    await waitFor(() => expect(value).toHaveValue('9.00'));
    await userEvent.clear(value);
    await userEvent.type(value, '99{Enter}');
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    await userEvent.clear(day);
    await userEvent.type(day, '30.11.2026');
    await userEvent.click(start);
    expect((await handed()).lower).toEqual(lower('99'));
  });

  it('a value that stands on the day of the run is never stated again: not where a place has its own, not where it was taken back since', async () => {
    for (const to of [null, '31.01.2027']) {
      const canned = baseCanned();
      // 9.00 for the item, later 12.00 for one place; on the January day neither stands any more.
      const stands = [WD({ since: '2026-01-10' }), WD({ id: 'wd_2', unitValueMinor: 1200, since: '2026-01-15', locationId: 'loc_2', locationName: 'Filiale' })];
      canned.inventory_valuation_preview = (input) => ok({ items: [ROW({ standingWriteDowns: input.asOf === '2027-01-31' ? [] : stands })], totalValueMinor: 0, totalWriteDownMinor: 0 });
      renderSurface(mayRun(canned));
      await userEvent.click(await screen.findByRole('button', { name: 'Widget' }));
      await waitFor(() => expect(screen.getByLabelText(de.invValuation.netRealisableValue)).toHaveValue('9.00'));
      if (to !== null) {
        await userEvent.clear(screen.getByLabelText(de.invValuation.asOf));
        await userEvent.type(screen.getByLabelText(de.invValuation.asOf), to);
      }
      await userEvent.click(screen.getByRole('button', { name: de.invValuation.startRun }));
      expect(await handed()).not.toHaveProperty('lower');
      cleanup();
    }
  });

  it('back at the value that stands, an older refusal is gone and its text does not go along', async () => {
    const canned: Canned = { ...baseCanned(), inventory_writedown_set: reject('value_not_below_cost') };
    canned.inventory_valuation_preview = ok({ items: [ROW({ standingWriteDowns: [WD({ since: '2026-01-10' })] })], totalValueMinor: 0, totalWriteDownMinor: 0 });
    const { value, start } = await open(canned);
    await userEvent.clear(value);
    await userEvent.type(value, '99{Tab}');
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    await userEvent.clear(value);
    await userEvent.type(value, '9.00{Tab}');
    expect(screen.queryByRole('alert')).toBeNull();
    await userEvent.click(start);
    expect(await handed()).not.toHaveProperty('lower');
  });

  it('where somebody else stated a newer value, the one refused does not go along', async () => {
    const canned = baseCanned();
    let theirs = false;
    const S = WD({ id: 'wd_2', unitValueMinor: 1100, since: '2026-01-10' });
    canned.inventory_valuation_preview = () => ok({ items: [ROW(theirs ? { standingWriteDowns: [S] } : {})], totalValueMinor: 0, totalWriteDownMinor: 0 });
    canned.inventory_writedown_set = () => {
      theirs = true;
      return reject('write_down_changed');
    };
    const { value, start } = await open(canned);
    await userEvent.type(value, '9{Enter}');
    await waitFor(() => expect(value).toHaveValue('11.00'));
    await userEvent.click(start);
    expect(await handed()).not.toHaveProperty('lower');
  });

  it('a value refused for one item never goes along with another', async () => {
    const canned = { ...baseCanned(), list_items: ok({ items: [ITEM, { ...ITEM, id: 'it_2', name: 'Gadget' }] }), inventory_writedown_set: reject('value_not_below_cost') };
    const { value } = await open(canned);
    await userEvent.type(value, '99{Enter}');
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Gadget' }));
    await screen.findByRole('heading', { name: 'Gadget' });
    await userEvent.click(screen.getByRole('button', { name: de.invValuation.startRun }));
    expect(await handed()).not.toHaveProperty('lower');
  });

  it('without the right to post there is no run to start', async () => {
    renderSurface(baseCanned());
    await userEvent.click(await screen.findByRole('button', { name: 'Widget' }));
    expect(screen.getByRole('button', { name: de.invValuation.startRun })).toBeDisabled();
  });

  it('changes the default method with the effectiveFrom the period lock answers to', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const canned = baseCanned();
    canned.inventory_valuation_set_default = ok({ assignment: { id: 'iv_2' } });
    renderSurface(canned, asked);
    // D152 rule 5: the item opens by the person's act.
    await userEvent.click(await screen.findByRole('button', { name: 'Widget' }));

    await userEvent.click(screen.getByRole('button', { name: de.invValuation.changeDefault }));
    await screen.findByRole('dialog', { name: de.invValuation.form.defaultTitle });
    await userEvent.click(screen.getByRole('combobox', { name: de.invValuation.col.method }));
    await userEvent.click(screen.getByRole('option', { name: 'Gewogener Durchschnitt' }));
    // the period lock and the recalculation are said at rest, not behind an (i)
    expect(screen.getByText(de.invValuation.effectiveFromHint)).toBeVisible();
    expect(screen.getByText(de.invValuation.forceHint)).toBeVisible();
    fireEvent.change(screen.getByLabelText(de.invValuation.effectiveFrom, { selector: 'input' }), { target: { value: '2026-07-01' } });
    await userEvent.type(screen.getByLabelText(de.invValuation.history.reason, { selector: 'input' }), 'Neue Politik');
    await userEvent.click(screen.getByRole('button', { name: de.invValuation.save }));

    await waitFor(() => expect(asked.some((a) => a.action === 'inventory_valuation_set_default')).toBe(true));
    const call = asked.find((a) => a.action === 'inventory_valuation_set_default');
    expect(call?.input.method).toBe('weighted_average');
    expect(call?.input.effectiveFrom).toBe('2026-07-01');
    expect(call?.input.reason).toBe('Neue Politik');
    expect(typeof call?.input.idempotencyKey).toBe('string');
  });

  it('surfaces period_locked in the operator vocabulary rather than swallowing it', async () => {
    const canned = baseCanned();
    canned.inventory_valuation_set_default = reject('period_locked', { period: '2025', kind: 'hard' });
    renderSurface(canned);
    // D152 rule 5: the item opens by the person's act.
    await userEvent.click(await screen.findByRole('button', { name: 'Widget' }));

    await userEvent.click(screen.getByRole('button', { name: de.invValuation.changeDefault }));
    await screen.findByRole('dialog', { name: de.invValuation.form.defaultTitle });
    await userEvent.click(screen.getByRole('button', { name: de.invValuation.save }));

    expect(await screen.findAllByText(de.invValuation.errors.period_locked)).not.toHaveLength(0);
  });

  it('reports a refusal to disable the method that is currently the default', async () => {
    const canned = baseCanned();
    canned.inventory_valuation_method_set_enabled = reject('method_is_default', { method: 'fifo' });
    renderSurface(canned);
    // D152 rule 5: the item opens by the person's act.
    await userEvent.click(await screen.findByRole('button', { name: 'Widget' }));

    await userEvent.click(screen.getByLabelText(de.invValuation.enableAria.replace('{method}', de.invValuation.method.fifo)));
    expect(await screen.findByText(de.invValuation.errors.method_is_default)).toBeInTheDocument();
  });

  it('marks an allocated figure as a share, and names the uncosted movements', async () => {
    // An allocated weighted-average figure is a share of the item's pooled total, not a valuation of
    // that location's own goods. A reader who does not know that would compare it against that
    // location's purchase invoices and find a gap that is not there.
    const canned = baseCanned();
    canned.inventory_valuation_preview = ok({
      items: [
        ROW({
          method: 'weighted_average',
          layers: [],
          valuationBasis: 'allocated',
          warnings: ['missing_unit_cost'],
          uncostedQty: 12,
          missingCostMovementIds: ['stockmv_7', 'stockmv_9'],
        }),
      ],
      totalValueMinor: 84_000,
      totalWriteDownMinor: 0,
    });
    renderSurface(canned);
    // D152 rule 5: the item opens by the person's act.
    await userEvent.click(await screen.findByRole('button', { name: 'Widget' }));

    expect(await screen.findByText(de.invValuation.basis.allocated)).toBeInTheDocument();
    // The warning names the rows, which is the diagnostic that makes a light figure explicable.
    expect(screen.getByText('stockmv_7, stockmv_9')).toBeInTheDocument();
    expect(screen.getByText(/^12 Stück an Lager haben keine Stückkosten/)).toBeInTheDocument();
  });

  it('says nothing about goods without a cost once none of them is in stock', async () => {
    const canned = baseCanned();
    canned.inventory_valuation_preview = ok({
      items: [ROW({ qtyOnHand: 0, costedQty: 0, totalValueMinor: 0, layers: [], reason: 'zero_quantity', warnings: ['missing_unit_cost'], uncostedQty: 0, missingCostMovementIds: ['stockmv_7'] })],
      totalValueMinor: 0,
      totalWriteDownMinor: 0,
    });
    renderSurface(canned);
    await userEvent.click(await screen.findByRole('button', { name: 'Widget' }));

    expect(await screen.findByText(de.invValuation.reason.zero_quantity)).toBeInTheDocument();
    expect(screen.queryByText(/keine Stückkosten/)).not.toBeInTheDocument();
  });

  it('names the receipts without a cost when only goods with one are counted as left', async () => {
    const canned = baseCanned();
    canned.inventory_valuation_preview = ok({
      items: [ROW({ method: 'weighted_average', qtyOnHand: 40, costedQty: 40, totalValueMinor: 40_000, layers: [], warnings: ['missing_unit_cost'], uncostedQty: 0, missingCostMovementIds: ['stockmv_7'] })],
      totalValueMinor: 40_000,
      totalWriteDownMinor: 0,
    });
    renderSurface(canned);
    await userEvent.click(await screen.findByRole('button', { name: 'Widget' }));

    expect(await screen.findByText(/gilt als zuerst abgegangen/)).toHaveTextContent('stockmv_7');
  });

  it('explains a zero-quantity valuation instead of showing a bare zero', async () => {
    const canned = baseCanned();
    canned.inventory_valuation_preview = ok({
      items: [ROW({ qtyOnHand: 0, costedQty: 0, totalValueMinor: 0, layers: [], reason: 'zero_quantity' })],
      totalValueMinor: 0,
      totalWriteDownMinor: 0,
    });
    renderSurface(canned);
    // D152 rule 5: the item opens by the person's act.
    await userEvent.click(await screen.findByRole('button', { name: 'Widget' }));
    expect(await screen.findByText(de.invValuation.reason.zero_quantity)).toBeInTheDocument();
  });

  it('shows the permission-denied state when the item read is refused', async () => {
    // The Studio capability gate fails open by design (ALLOW_ALL without a provider), so the real
    // denied path a surface handles is the engine refusing the read.
    const canned = baseCanned();
    canned.list_items = reject('permission_denied', {}, 403);
    renderSurface(canned);
    await waitFor(() => expect(screen.queryByRole('button', { name: de.invValuation.changeDefault })).not.toBeInTheDocument());
    expect(screen.queryByRole('button', { name: 'Widget' })).not.toBeInTheDocument();
  });
});

describe('InventoryValuation, a list never opens itself (D152 rule 5)', () => {
  const two = (): Canned => ({ ...baseCanned(), list_items: ok({ items: [ITEM, { ...ITEM, id: 'it_2', name: 'Gadget' }] }) });

  it('selects nothing on load: no current item, one quiet line, no per-item preview read', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const { container } = renderSurface(two(), asked);
    await screen.findByRole('button', { name: 'Gadget' });
    expect(container.querySelector('[aria-current="true"]')).toBeNull();
    expect(screen.getByText(de.invValuation.selectHint)).toBeInTheDocument();
    expect(screen.queryByLabelText(de.invValuation.asOf)).not.toBeInTheDocument();
    // The workspace roll-up is read; no single item's preview is.
    expect(asked.some((a) => a.action === 'inventory_valuation_preview' && Array.isArray(a.input.itemIds))).toBe(false);
  });

  it('opens the item a deep link names (?focus=)', async () => {
    renderSurface(two(), undefined, '/inventory-valuation?focus=it_2');
    const item = await screen.findByRole('button', { name: 'Gadget' });
    await waitFor(() => expect(item).toHaveAttribute('aria-current', 'true'));
    expect(await screen.findByRole('heading', { name: 'Gadget' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Widget' })).not.toHaveAttribute('aria-current');
  });

  it('a click opens the costing with the same controls, a second click closes it', async () => {
    renderSurface(two());
    const widget = await screen.findByRole('button', { name: 'Widget' });
    await userEvent.click(widget);
    expect(widget).toHaveAttribute('aria-current', 'true');
    expect(await screen.findByLabelText(de.invValuation.asOf)).toBeInTheDocument();
    expect(screen.getByLabelText(de.invValuation.netRealisableValue)).toBeInTheDocument();
    await userEvent.click(widget);
    await waitFor(() => expect(screen.getByText(de.invValuation.selectHint)).toBeInTheDocument());
    expect(widget).not.toHaveAttribute('aria-current');
  });
});
