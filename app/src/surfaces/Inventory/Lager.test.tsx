/**
 * The Lager page (area 8, the layout pick of 25.11.2026): layout A «Vier Aufgaben» by default, layout C «Lagerorte
 * zuerst» by the person setting `inventory.page_layout`. The stock list's row opens below itself with the item's
 * lots, serials, last movements and the acts; the value is J06's; the Bewertung posts through the J06 run with the
 * one brass button; the movement dialog keeps its D01 fixes (lg-mv-input, lg-tr-d01). Synthetic data throughout.
 */
import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { CapabilitiesContext, type Capabilities } from '../../lib/capabilities';
import { PrefsProvider } from '../../lib/prefs';
import { seededPrefs } from '../Items/testPrefs';
import Lager from './index';
import { stockRows, tabOf } from './Lager';
import de from './messages.de-CH.json';
import runs from '../ValuationRuns/messages.de-CH.json';

type Handler = (input: Record<string, unknown>) => RestResponse;
type Canned = Record<string, RestResponse | Handler>;
type Asked = Array<{ action: string; input: Record<string, unknown> }>;

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });
const err = (error: string, data: Record<string, unknown> = {}): RestResponse => ({ status: 409, body: { ok: false, error, ...data } });
const L = de.lager;

function fakeTransport(canned: Canned, asked?: Asked): Transport {
  return async (action, input) => {
    asked?.push({ action, input: input ?? {} });
    const entry = canned[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input ?? {}) : entry;
  };
}

// A carpentry workshop, invented for the test.
const ITEMS = [
  { id: 'it_oak', name: 'Eichenbrett massiv 40 mm', sku: 'HO-1001', unit: 'm2', reorderPointQty: 30, trackStock: true },
  { id: 'it_glue', name: 'Holzleim D3 Gebinde 10 kg', sku: 'CH-2210', unit: 'piece', reorderPointQty: 10, trackStock: true },
  { id: 'it_svc', name: 'Montagestunde', sku: 'DL-0001', unit: 'hour', reorderPointQty: null, trackStock: false },
];
const BALANCE = [
  { itemId: 'it_oak', itemName: 'Eichenbrett massiv 40 mm', locationId: 'loc_a', locationName: 'Regal A-03', warehouseId: 'wh_ost', qty: 64 },
  { itemId: 'it_glue', itemName: 'Holzleim D3 Gebinde 10 kg', locationId: 'loc_b', locationName: 'Zone B Kleinteile', warehouseId: 'wh_ost', qty: 7 },
  { itemId: 'it_oak', itemName: 'Eichenbrett massiv 40 mm', locationId: 'loc_h', locationName: 'Halle 1', warehouseId: 'wh_wor', qty: 20 },
];
const LINES = [
  { itemId: 'it_oak', locationId: null, qty: 84, unitCostRappen: 8650, valueRappen: 726600 },
  { itemId: 'it_glue', locationId: null, qty: 7, unitCostRappen: 5480, valueRappen: 38360 },
];
const WAREHOUSES = [
  { id: 'wh_ost', code: 'OST', name: 'Werkstatt Ostermundigen', isDefault: true, active: true },
  { id: 'wh_wor', code: 'WOR', name: 'Aussenlager Worblaufen', isDefault: false, active: true },
];
const LOCATIONS = [
  { id: 'loc_a', warehouseId: 'wh_ost', parentId: null, name: 'Regal A-03', depth: 0, active: true },
  { id: 'loc_b', warehouseId: 'wh_ost', parentId: null, name: 'Zone B Kleinteile', depth: 0, active: true },
  { id: 'loc_h', warehouseId: 'wh_wor', parentId: null, name: 'Halle 1', depth: 0, active: true },
];

function canned(over: Canned = {}): Canned {
  return {
    inventory_balance_by_location: ok({ rows: BALANCE }),
    list_items: ok({ items: ITEMS }),
    inventory_valuation_report: ok({ source: 'live', totalValueRappen: 764960, lines: LINES }),
    warehouse_list: ok({ warehouses: WAREHOUSES }),
    location_list: ok({ locations: LOCATIONS }),
    stock_on_hand: ok({ rows: [], items: [], locations: LOCATIONS.map((l) => ({ id: l.id, name: l.name, archived: false })) }),
    get_company_profile: ok({ baseCurrency: 'CHF' }),
    inventory_valuation_preview: (input) =>
      input.valueByLocation === true
        ? ok({ items: [{ itemId: 'it_oak', locationId: 'loc_a', qtyOnHand: 64, unitCostMinor: 8650, totalValueMinor: 553600 }, { itemId: 'it_oak', locationId: 'loc_h', qtyOnHand: 20, unitCostMinor: 8650, totalValueMinor: 173000 }] })
        : ok({ items: [{ itemId: 'it_glue', method: 'fifo' }] }),
    inventory_on_hand_by_lot: ok({ rows: [{ lotId: 'lot_1', lotNumber: 'L-2611-04', qty: 5, expiryDate: '2026-11-30', status: 'open' }, { lotId: 'lot_2', lotNumber: 'L-2605-01', qty: 2, expiryDate: '2026-10-31', status: 'held' }] }),
    inventory_available_serials: ok({ serials: [] }),
    inventory_movement_list: ok({
      items: [{ id: 'mv_1', itemId: 'it_glue', locationId: 'loc_b', movementType: 'adjustment', qty: -1, effectiveDate: '2026-11-21', description: 'Ausschuss, abgelaufen', sourceDocumentId: 'KO-2026-0032', runningBalance: 7 }],
    }),
    inventory_valuation_list: ok({ items: [{ id: 'run_9', asOf: '2026-10-31', status: 'posted', totalValueRappen: 700000, deltaRappen: 0, lineCount: 2 }] }),
    stock_move: ok({}),
    inventory_transfer: ok({}),
    inventory_stocktake_list: ok({ sessions: [] }),
    ...over,
  };
}

function renderPage(transport: Transport, opts: { caps?: string[]; prefs?: Record<string, string>; at?: string } = {}) {
  const tree = (
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <PrefsProvider store={seededPrefs(opts.prefs ?? {})}>
            <MemoryRouter initialEntries={[opts.at ?? '/inventory']}>
              <Lager />
            </MemoryRouter>
          </PrefsProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>
  );
  if (opts.caps === undefined) return render(tree);
  const allowed = new Set(opts.caps);
  const capabilities: Capabilities = { whoami: null, can: (c) => allowed.has(c), refresh: () => undefined };
  return render(<CapabilitiesContext.Provider value={capabilities}>{tree}</CapabilitiesContext.Provider>);
}

describe('the Lager page, layout A «Vier Aufgaben» (the default)', () => {
  it('four tabs, the J06 stock value in the head, one row per item with its J06 value', async () => {
    renderPage(fakeTransport(canned()));
    expect(await screen.findByRole('heading', { name: L.title })).toBeInTheDocument();
    expect(await screen.findByRole('tab', { name: `${L.tab.bestand} 2` })).toHaveAttribute('aria-selected', 'true');
    for (const name of [L.tab.inventur, L.tab.bewertung, `${L.tab.lagerorte} 3`]) expect(screen.getByRole('tab', { name })).toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: L.tab.bewegungen })).toBeNull();
    expect(screen.getByText(/7'649\.60/)).toBeInTheDocument();
    const oak = screen.getByText('Eichenbrett massiv 40 mm').closest('tr')!;
    expect(within(oak).getByText('84 m2')).toBeInTheDocument();
    expect(within(oak).getByText(L.locations.replace('{n}', '2'))).toBeInTheDocument();
    expect(within(oak).getByText(/7'266\.00/)).toBeInTheDocument();
    // A service item is not stock: it never shows.
    expect(screen.queryByText('Montagestunde')).toBeNull();
  });

  it('a movement dated ahead: the value is asked as of its day, so quantity and value count the same movements', async () => {
    const asked: Asked = [];
    renderPage(fakeTransport(canned({ inventory_balance_by_location: ok({ rows: BALANCE, lastMovementDate: '2999-12-31' }) }), asked));
    const total = await screen.findByText(/7'649\.60/);
    expect(asked.filter((a) => a.action === 'inventory_valuation_report').map((a) => a.input.asOf)).toEqual(['2999-12-31']);
    expect(total).toHaveAttribute('title', L.totalHintAhead.replace('{date}', '31.12.2999'));
  });

  it('no movement ahead: the value is the one of today', async () => {
    const asked: Asked = [];
    renderPage(fakeTransport(canned({ inventory_balance_by_location: ok({ rows: BALANCE, lastMovementDate: '2001-01-31' }) }), asked));
    expect(await screen.findByText(/7'649\.60/)).toHaveAttribute('title', L.totalHint);
    const [asOf] = asked.filter((a) => a.action === 'inventory_valuation_report').map((a) => String(a.input.asOf));
    expect(asOf! > '2001-01-31' && asOf! < '2999-12-31').toBe(true);
  });

  it('by location: the values of a place are asked as of the same day', async () => {
    const asked: Asked = [];
    renderPage(fakeTransport(canned({ inventory_balance_by_location: ok({ rows: BALANCE, lastMovementDate: '2999-12-31' }) }), asked), { prefs: { 'inventory.page_layout': 'locations' } });
    await waitFor(() => expect(asked.filter((a) => a.action === 'inventory_valuation_preview' && a.input.valueByLocation === true).at(-1)?.input.asOf).toBe('2999-12-31'));
  });

  it('a movement TILL booked says its origin and its text in words, never an internal id or a code', async () => {
    const base = { itemId: 'it_glue', locationId: 'loc_b', movementType: 'adjustment', qty: -1, effectiveDate: '2026-11-21', runningBalance: 7 };
    const items = [
      { ...base, id: 'mv_1', description: 'stocktake', sourceDocumentType: 'stocktake_session', sourceDocumentId: 'cyclect_0b2f6a1e-1111-4222-8333-444455556666' },
      { ...base, id: 'mv_2', description: 'WE-2026-0004 Holzleim', sourceDocumentType: 'goods_receipt', sourceDocumentId: 'grn_7' },
      { ...base, id: 'mv_3', description: 'stocktake', sourceDocumentType: 'agent_note', sourceDocumentId: 'note_7' },
      { ...base, id: 'mv_5', movementType: 'landed_cost', qty: 0, description: 'Zoll', sourceDocumentType: 'landed_cost_voucher', sourceDocumentId: 'lcv_1' },
      { ...base, id: 'mv_4', description: null, sourceDocumentType: 'delivery_note', sourceDocumentId: 'LS-2026-0007' },
    ];
    renderPage(fakeTransport(canned({ inventory_movement_list: ok({ items }) })));
    await userEvent.click((await screen.findByText('Holzleim D3 Gebinde 10 kg')).closest('tr')!);
    const row = (text: string) => within(screen.getByText(text).closest('tr')!);
    expect((await screen.findByText(L.moveText.stocktake)).closest('tr')).toHaveTextContent(L.moveSource.stocktake_session);
    expect(screen.queryByText(/cyclect_/)).toBeNull();
    expect(row('WE-2026-0004 Holzleim').getByText(L.moveSource.goods_receipt)).toBeInTheDocument();
    expect(screen.queryByText('grn_7')).toBeNull();
    // What a person or an agent gave stays as given.
    expect(row('note_7').getByText('stocktake')).toBeInTheDocument();
    expect(screen.getByText('LS-2026-0007')).toBeInTheDocument();
    expect(row('Zoll').getAllByText('Bezugskosten').length).toBe(2);
  });

  it('an item under its reorder point carries the warn glyph with its words on hover', async () => {
    renderPage(fakeTransport(canned()));
    const glue = (await screen.findByText('Holzleim D3 Gebinde 10 kg')).closest('tr')!;
    expect(within(glue).getByLabelText(L.low.replace('{n}', '10 Stück'))).toBeInTheDocument();
    const oak = screen.getByText('Eichenbrett massiv 40 mm').closest('tr')!;
    expect(within(oak).queryByLabelText(/Meldebestand/)).toBeNull();
  });

  it('the row opens below itself: method, lots, last movements and the three acts', async () => {
    const user = userEvent.setup();
    renderPage(fakeTransport(canned()));
    await user.click(await screen.findByText('Holzleim D3 Gebinde 10 kg'));
    expect(await screen.findByText('L-2611-04')).toBeInTheDocument();
    expect(screen.getByText(de.lager.lotStatus.held)).toBeInTheDocument();
    expect(await screen.findByText('FIFO')).toBeInTheDocument();
    expect(await screen.findByText('KO-2026-0032')).toBeInTheDocument();
    for (const name of [L.action.transfer, L.action.correct]) expect(screen.getByRole('button', { name })).toBeInTheDocument();
  });

  it('«Korrigieren» opens the movement dialog on Korrektur for the open item', async () => {
    const user = userEvent.setup();
    renderPage(fakeTransport(canned()));
    await user.click(await screen.findByText('Holzleim D3 Gebinde 10 kg'));
    await user.click(await screen.findByRole('button', { name: L.action.correct }));
    const dialog = await screen.findByRole('dialog', { name: de.stock.action.record_movement });
    expect(within(dialog).getByRole('combobox', { name: de.stock.movement.reason_label })).toHaveTextContent(de.stock.reason.adjust);
    expect(within(dialog).getByRole('combobox', { name: de.stock.movement.item })).toHaveTextContent('Holzleim D3 Gebinde 10 kg');
  });

  it('«Umlagern» moves between two locations through inventory_transfer', async () => {
    const user = userEvent.setup();
    const asked: Asked = [];
    renderPage(fakeTransport(canned(), asked));
    await user.click(await screen.findByText('Eichenbrett massiv 40 mm'));
    await user.click(await screen.findByRole('button', { name: L.action.transfer }));
    const dialog = await screen.findByRole('dialog', { name: `${L.action.transfer}: Eichenbrett massiv 40 mm` });
    await user.type(within(dialog).getByLabelText(de.stock.movement.qty), '5');
    await user.click(within(dialog).getByRole('button', { name: de.stock.dialog.save }));
    await waitFor(() => expect(asked.some((a) => a.action === 'inventory_transfer')).toBe(true));
    expect(asked.find((a) => a.action === 'inventory_transfer')?.input).toMatchObject({ itemId: 'it_oak', fromLocationId: 'loc_a', toLocationId: 'loc_b', qty: 5 });
  });

  // ui-audit stock-2: goods lie in a place made with `stock_location_upsert`, which no warehouse holds, so
  // `location_list` never names it.
  const LOOSE = { id: 'loc_z', name: 'Aussenlager Güterbahnhof, Halle 3', archived: false };
  const loose = (over: Canned = {}) =>
    canned({
      inventory_balance_by_location: ok({ rows: [{ itemId: 'it_oak', itemName: 'Eichenbrett massiv 40 mm', locationId: LOOSE.id, locationName: LOOSE.name, warehouseId: null, qty: 37 }, BALANCE[1]] }),
      stock_on_hand: ok({ rows: [], items: [], locations: [LOOSE, ...LOCATIONS.map((l) => ({ id: l.id, name: l.name, archived: false }))] }),
      ...over,
    });
  const openAct = async (user: ReturnType<typeof userEvent.setup>, act: string) => {
    await user.click(await screen.findByText('Eichenbrett massiv 40 mm'));
    await user.click(await screen.findByRole('button', { name: act }));
    return screen.findByRole('dialog');
  };

  it('«Umlagern» starts on the place the goods lie in, one without a warehouse included, and offers only where it lies, with how many', async () => {
    const user = userEvent.setup();
    const asked: Asked = [];
    renderPage(fakeTransport(loose(), asked));
    const dialog = await openAct(user, L.action.transfer);
    const from = within(dialog).getByRole('combobox', { name: L.transfer.from });
    await user.click(from);
    const [held, ...rest] = screen.getAllByRole('option').map((o) => o.textContent);
    expect(held).toMatch(/^Aussenlager Güterbahnhof, Halle 3 · 37( |$)/);
    expect(rest).toEqual([]);
    await user.keyboard('{Escape}');
    await user.click(within(dialog).getByRole('combobox', { name: L.transfer.to }));
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual([LOOSE.name, 'Regal A-03', 'Zone B Kleinteile', 'Halle 1']);
    await user.keyboard('{Escape}');
    await user.type(within(dialog).getByLabelText(de.stock.movement.qty), '4');
    await user.click(within(dialog).getByRole('button', { name: de.stock.dialog.save }));
    await waitFor(() => expect(asked.find((a) => a.action === 'inventory_transfer')?.input).toMatchObject({ fromLocationId: 'loc_z', toLocationId: 'loc_a', qty: 4 }));
  });

  it('«Korrigieren» starts on the place the goods lie in and follows the item', async () => {
    const user = userEvent.setup();
    const asked: Asked = [];
    renderPage(fakeTransport(loose(), asked));
    const dialog = await openAct(user, L.action.correct);
    const place = within(dialog).getByRole('combobox', { name: de.stock.movement.location });
    expect(place).toHaveTextContent(LOOSE.name);
    await user.click(within(dialog).getByRole('combobox', { name: de.stock.movement.item }));
    await user.click(screen.getByRole('option', { name: 'Holzleim D3 Gebinde 10 kg' }));
    expect(place).toHaveTextContent('Zone B Kleinteile');
    await user.click(within(dialog).getByRole('combobox', { name: de.stock.movement.item }));
    await user.click(screen.getByRole('option', { name: 'Eichenbrett massiv 40 mm' }));
    await user.type(within(dialog).getByLabelText(de.stock.movement.qty), '-2');
    await user.click(within(dialog).getByRole('button', { name: de.stock.dialog.save }));
    await waitFor(() => expect(asked.find((a) => a.action === 'stock_move')?.input).toMatchObject({ locationId: 'loc_z', qty: -2, reason: 'adjust' }));
  });

  // Layout C opens on Werkstatt Ostermundigen (loc_a, loc_b); the goods lie in Halle 1 of the other warehouse.
  const elsewhere = (here: number, over: Canned = {}) =>
    canned({
      inventory_balance_by_location: ok({ rows: [{ ...BALANCE[0], qty: here }, { ...BALANCE[2], qty: 37 }, BALANCE[1]] }),
      ...over,
    });
  const optionsOf = async (user: ReturnType<typeof userEvent.setup>, box: HTMLElement) => {
    await user.click(box);
    const names = screen.getAllByRole('option').map((o) => o.textContent);
    await user.keyboard('{Escape}');
    return names;
  };

  it.each([0, -3])('«Von» names the place it takes from when the open place holds %i and the goods lie elsewhere', async (here) => {
    const user = userEvent.setup();
    const asked: Asked = [];
    renderPage(fakeTransport(elsewhere(here), asked), { prefs: { 'inventory.page_layout': 'locations' } });
    const dialog = await openAct(user, L.action.transfer);
    const from = within(dialog).getByRole('combobox', { name: L.transfer.from });
    expect(from).toHaveTextContent('Halle 1 · 37 m2');
    expect(await optionsOf(user, from)).toEqual(['Halle 1 · 37 m2']);
    await user.type(within(dialog).getByLabelText(de.stock.movement.qty), '4');
    await user.click(within(dialog).getByRole('button', { name: de.stock.dialog.save }));
    await waitFor(() => expect(asked.find((a) => a.action === 'inventory_transfer')?.input).toMatchObject({ fromLocationId: 'loc_h', toLocationId: 'loc_a', qty: 4 }));
  });

  it('where the company allows negative stock, «Von» offers every place, the ones with goods first, and starts on one of those', async () => {
    const user = userEvent.setup();
    const asked: Asked = [];
    renderPage(fakeTransport(elsewhere(-3, { inventory_get_config: ok({ allowNegativeStock: true }) }), asked), { prefs: { 'inventory.page_layout': 'locations' } });
    const dialog = await openAct(user, L.action.transfer);
    const from = within(dialog).getByRole('combobox', { name: L.transfer.from });
    expect(from).toHaveTextContent('Halle 1 · 37 m2');
    expect(await optionsOf(user, from)).toEqual(['Halle 1 · 37 m2', 'Regal A-03 · -3 m2', 'Zone B Kleinteile']);
    await user.click(from);
    await user.click(screen.getByRole('option', { name: 'Zone B Kleinteile' }));
    await user.type(within(dialog).getByLabelText(de.stock.movement.qty), '2');
    await user.click(within(dialog).getByRole('button', { name: de.stock.dialog.save }));
    await waitFor(() => expect(asked.find((a) => a.action === 'inventory_transfer')?.input).toMatchObject({ fromLocationId: 'loc_b', toLocationId: 'loc_a', qty: 2 }));
  });

  it('goods in an archived place can still leave it: «Von» offers it, «Nach» does not', async () => {
    const user = userEvent.setup();
    renderPage(fakeTransport(loose({ stock_on_hand: ok({ rows: [], items: [], locations: LOCATIONS.map((l) => ({ id: l.id, name: l.name, archived: false })) }) })));
    const dialog = await openAct(user, L.action.transfer);
    expect(within(dialog).getByRole('combobox', { name: L.transfer.from })).toHaveTextContent(LOOSE.name);
    await user.click(within(dialog).getByRole('combobox', { name: L.transfer.to }));
    expect(screen.queryByRole('option', { name: LOOSE.name })).toBeNull();
  });

  it('a book whose only places have no warehouse can move goods', async () => {
    renderPage(fakeTransport(loose({ location_list: ok({ locations: [] }), warehouse_list: ok({ warehouses: [] }), stock_on_hand: ok({ rows: [], items: [], locations: [LOOSE] }) })));
    await screen.findByText('Eichenbrett massiv 40 mm');
    expect(screen.getByRole('button', { name: L.action.move })).toBeEnabled();
  });

  it('a refusal of «Umlagern» shows in the form at its field, and goes with the next try', async () => {
    const user = userEvent.setup();
    let answer: ReturnType<typeof ok> = err('insufficient_stock', { locationId: 'loc_z' });
    renderPage(fakeTransport(loose({ inventory_transfer: () => answer })));
    const dialog = await openAct(user, L.action.transfer);
    const qty = within(dialog).getByLabelText(de.stock.movement.qty);
    await user.click(within(dialog).getByRole('button', { name: de.stock.dialog.save }));
    expect(qty).toHaveAccessibleDescription(de.stock.error.positive_qty);
    await user.type(qty, '99');
    await user.click(within(dialog).getByRole('button', { name: de.stock.dialog.save }));
    await waitFor(() => expect(qty).toHaveAccessibleDescription(de.stock.error.insufficient_stock));
    expect(qty).toHaveAttribute('aria-invalid', 'true');
    answer = err('insufficient_stock', { locationId: 'loc_z', available: 37, requested: -99 });
    await user.click(within(dialog).getByRole('button', { name: de.stock.dialog.save }));
    await waitFor(() => expect(qty).toHaveAccessibleDescription('Nur 37 verfügbar.'));
    answer = err('location_archived', { locationId: 'loc_a' });
    await user.click(within(dialog).getByRole('button', { name: de.stock.dialog.save }));
    await waitFor(() => expect(within(dialog).getByRole('combobox', { name: L.transfer.to })).toHaveAccessibleDescription(de.stock.error.location_archived));
    expect(qty).not.toHaveAttribute('aria-invalid');
    // A refusal about no field shows on top of the form, never behind it.
    answer = err('period_locked');
    await user.click(within(dialog).getByRole('button', { name: de.stock.dialog.save }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(de.stock.error.period_locked);
    expect(document.querySelector('.lager__toast')).toBeNull();
  });

  it('a wrong amount in «Bewegung» shows at the amount', async () => {
    const user = userEvent.setup();
    renderPage(fakeTransport(loose()));
    const dialog = await openAct(user, L.action.correct);
    await user.type(within(dialog).getByLabelText(de.stock.movement.qty), '3');
    const cost = within(dialog).getByLabelText(de.stock.movement.unit_cost);
    await user.type(cost, 'zwölf');
    await user.click(within(dialog).getByRole('button', { name: de.stock.dialog.save }));
    expect(cost).toHaveAccessibleDescription(de.stock.error.invalid_cost);
  });

  it('PADLOCK: without manage_master_data the movement acts are absent', async () => {
    const user = userEvent.setup();
    renderPage(fakeTransport(canned()), { caps: ['read_master_data'] });
    await user.click(await screen.findByText('Holzleim D3 Gebinde 10 kg'));
    await screen.findByText('L-2611-04');
    expect(screen.queryByRole('button', { name: L.action.move })).toBeNull();
    expect(screen.queryByRole('button', { name: L.action.correct })).toBeNull();
  });

  it('EMPTY: no stock-tracked item links to the Artikel page, never a dead end', async () => {
    renderPage(fakeTransport(canned({ list_items: ok({ items: [ITEMS[2]] }), inventory_balance_by_location: ok({ rows: [] }) })));
    expect(await screen.findByText(de.stock.empty)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: de.stock.empty_cta })).toHaveAttribute('href', '/items');
  });

  it('the Inventur tab is the query, and mounts the J05 count', async () => {
    renderPage(fakeTransport(canned()), { at: '/inventory?tab=inventur' });
    expect(await screen.findByRole('tab', { name: L.tab.inventur })).toHaveAttribute('aria-selected', 'true');
  });

  it('the gear starts with «Seite zeigen als» and carries the two list settings', async () => {
    const user = userEvent.setup();
    renderPage(fakeTransport(canned()));
    await screen.findByText('Eichenbrett massiv 40 mm');
    await user.click(screen.getByRole('button', { name: /Ansicht anpassen|Ansicht/ }));
    for (const label of ['Seite zeigen als', 'Spalten', 'Artikel ohne Bestand']) expect(await screen.findByText(label)).toBeInTheDocument();
  });

  it('a lot in two places is two rows, each with its place, in every order', async () => {
    const lot = (lotId: string, lotNumber: string, locationId: string, locationName: string, qty: number) => ({ lotId, lotNumber, locationId, locationName, qty, expiryDate: null, status: 'open' });
    const rows = [lot('lot_1', 'L-1', 'loc_a', 'Regal A-03', 5), lot('lot_1', 'L-1', 'loc_h', 'Halle 1', 2), lot('lot_2', 'L-2', 'loc_a', 'Regal A-03', 9)];
    renderPage(fakeTransport(canned({ inventory_on_hand_by_lot: ok({ rows }) })));
    await userEvent.click((await screen.findByText('Holzleim D3 Gebinde 10 kg')).closest('tr')!);
    const table = (await screen.findAllByText('L-1'))[0]!.closest('table')!;
    const shown = () => within(table).getAllByText(/^\d+ Stück$/).map((c) => c.textContent!.split(' ')[0]);
    expect(within(table).getByText('Halle 1')).toBeInTheDocument();
    const orders = [['2', '5', '9'], ['9', '5', '2'], ['5', '2', '9']].map(String);
    for (let i = 0; i < 6; i += 1) {
      await userEvent.click(within(within(table).getByRole('columnheader', { name: new RegExp(`^${L.col.onHand}`) })).getAllByRole('button')[0]!);
      expect(orders).toContain(String(shown()));
    }
  });

  it('the gear shows and hides every column but the item, the reorder point too', async () => {
    renderPage(fakeTransport(canned()));
    await screen.findByText('Eichenbrett massiv 40 mm');
    await userEvent.click(screen.getByRole('button', { name: /Ansicht/ }));
    const box = (key: string) => document.querySelector(`[data-list="stock"] [data-column="${key}"] [role="checkbox"]`)!;
    expect(box('item')).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(box('reorder'));
    await userEvent.click(box('value'));
    expect(await screen.findByRole('columnheader', { name: L.col.reorder })).toBeInTheDocument();
    expect(screen.queryByRole('columnheader', { name: L.col.value })).toBeNull();
  });

  it('a phone starts with the item, its quantity and its value', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('max-width'), media: query, addEventListener: () => undefined, removeEventListener: () => undefined }));
    try {
      renderPage(fakeTransport(canned()));
      await screen.findByText('Eichenbrett massiv 40 mm');
      expect(screen.getByRole('columnheader', { name: L.col.onHand })).toBeInTheDocument();
      for (const name of [L.col.number, L.col.location]) expect(screen.queryByRole('columnheader', { name })).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('a phone: the first tap on «Nr.» in the gear shows the column, also where no item has a number', async () => {
    // Where no row has a number the column is folded already (an empty column). Folded a second time by the phone, the
    // gear needed two taps to bring it back.
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('max-width'), media: query, addEventListener: () => undefined, removeEventListener: () => undefined }));
    try {
      // Nobody gave these items a number.
      const book = canned({ list_items: ok({ items: ITEMS.map((i) => ({ ...i, sku: '' })) }) });
      renderPage(fakeTransport(book));
      await screen.findByText('Eichenbrett massiv 40 mm');
      expect(screen.queryByRole('columnheader', { name: L.col.number })).toBeNull();
      await userEvent.click(screen.getByRole('button', { name: 'Ansicht anpassen' }));
      await userEvent.click(within(await screen.findByRole('group', { name: 'Spalten' })).getByRole('checkbox', { name: L.col.number }));
      expect(await screen.findByRole('columnheader', { name: L.col.number })).toBeInTheDocument();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('inventory.columns = all adds the reorder point column', async () => {
    renderPage(fakeTransport(canned()), { prefs: { 'inventory.columns': 'all' } });
    await screen.findByText('Eichenbrett massiv 40 mm');
    expect(screen.getByRole('columnheader', { name: L.col.reorder })).toBeInTheDocument();
  });
});

describe('the Lager page, layout C «Lagerorte zuerst»', () => {
  const move = (id: string, over: Record<string, unknown>) => ({ id, itemId: 'it_oak', locationId: 'loc_h', movementType: 'receipt', qty: 3, effectiveDate: '2026-11-21', description: id, ...over });

  it('the movements of a place are read to the end: its own stands on the second page', async () => {
    const asked: Asked = [];
    const list = (input: Record<string, unknown>) =>
      Number(input.offset ?? 0) === 0 ? ok({ items: [move('elsewhere', {})], total: 2 }) : ok({ items: [move('mine', { locationId: 'loc_a' })], total: 2 });
    renderPage(fakeTransport(canned({ inventory_movement_list: list }), asked), { prefs: { 'inventory.page_layout': 'locations' }, at: '/inventory?tab=bewegungen' });
    expect(await screen.findByText('mine')).toBeInTheDocument();
    expect(screen.queryByText('elsewhere')).toBeNull();
    expect(screen.getByText('Eichenbrett massiv 40 mm')).toBeInTheDocument();
    expect(asked.filter((a) => a.action === 'inventory_movement_list').map((a) => a.input.offset)).toEqual([0, 1]);
  });

  it('while the rest is on its way, or was refused, a place without a movement so far is not called one without', async () => {
    let answer: ((r: RestResponse) => void) | null = null;
    const list = (input: Record<string, unknown>) =>
      Number(input.offset ?? 0) === 0 ? ok({ items: [move('elsewhere', {})], total: 2 }) : new Promise<RestResponse>((done) => { answer = done; });
    renderPage(fakeTransport(canned({ inventory_movement_list: list as never })), { prefs: { 'inventory.page_layout': 'locations' }, at: '/inventory?tab=bewegungen' });
    await waitFor(() => expect(answer).not.toBeNull());
    expect(screen.queryByText(L.noMoves)).toBeNull();
    answer!({ status: 500, body: { ok: false, error: 'transport_error' } } as RestResponse);
    expect(await screen.findByText('Nicht alle Zeilen konnten gelesen werden')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Rest laden/ })).toBeInTheDocument();
    expect(screen.queryByText(L.noMoves)).toBeNull();
  });

  it('a movement booked on the page is in its list', async () => {
    let booked = false;
    const asked: Asked = [];
    const list = () => ok(booked ? { items: [move('new one', { locationId: 'loc_a' }), move('mine', { locationId: 'loc_a' })], total: 2 } : { items: [move('mine', { locationId: 'loc_a' })], total: 1 });
    renderPage(fakeTransport(canned({ inventory_movement_list: list, inventory_move: () => { booked = true; return ok({}); }, stock_move: () => { booked = true; return ok({}); } }), asked), { prefs: { 'inventory.page_layout': 'locations' }, at: '/inventory?tab=bewegungen' });
    await screen.findByText('mine');
    await userEvent.click(screen.getByRole('button', { name: L.action.move }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.type(within(dialog).getAllByRole('textbox').find((e) => (e as HTMLInputElement).inputMode === 'numeric' || (e as HTMLInputElement).inputMode === 'decimal') ?? within(dialog).getByRole('spinbutton'), '3');
    await userEvent.click(within(dialog).getAllByRole('button').at(-1)!);
    expect(await screen.findByText('new one')).toBeInTheDocument();
  });

  it('movements that cannot be read say so, never «no movement yet»', async () => {
    renderPage(fakeTransport(canned({ inventory_movement_list: { status: 500, body: { ok: false, error: 'transport_error' } } })), { prefs: { 'inventory.page_layout': 'locations' }, at: '/inventory?tab=bewegungen' });
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.queryByText(L.noMoves)).toBeNull();
  });

  it('the tree beside the chosen place: the default warehouse first, its items only, no location column', async () => {
    const user = userEvent.setup();
    renderPage(fakeTransport(canned()), { prefs: { 'inventory.page_layout': 'locations' } });
    const tree = await screen.findByRole('navigation', { name: L.tree });
    expect(within(tree).getByRole('button', { name: /Werkstatt Ostermundigen/ })).toHaveAttribute('aria-current', 'true');
    expect(await screen.findByRole('tab', { name: L.tab.bewegungen })).toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: new RegExp(L.tab.lagerorte) })).toBeNull();
    expect(screen.queryByRole('columnheader', { name: L.col.location })).toBeNull();
    const oak = screen.getByText('Eichenbrett massiv 40 mm').closest('tr')!;
    expect(within(oak).getByText('64 m2')).toBeInTheDocument();
    expect(within(oak).getByText(/5'536\.00/)).toBeInTheDocument();
    await user.click(within(tree).getByRole('button', { name: /Aussenlager Worblaufen/ }));
    await waitFor(() => expect(screen.queryByText('Holzleim D3 Gebinde 10 kg')).toBeNull());
    expect(within(screen.getByText('Eichenbrett massiv 40 mm').closest('tr')!).getByText('20 m2')).toBeInTheDocument();
  });
});

describe('the Bewertung tab (J06 in steps)', () => {
  it('Methode des Artikels: the last posted figure, then calculate, review and post with the one brass button', async () => {
    const user = userEvent.setup();
    const asked: Asked = [];
    renderPage(
      fakeTransport(
        canned({
          inventory_valuation_create: ok({ run: { id: 'run_10', asOf: '2026-11-25', status: 'draft', totalValueRappen: 764960, deltaRappen: 64960, lineCount: 2 }, lines: [] }),
          // Another run was posted while this one was read: the question names what is booked now.
          inventory_valuation_get: ok({ run: { id: 'run_10', asOf: '2026-11-25', status: 'draft', totalValueRappen: 764960, deltaRappen: 60000, stale: false, lineCount: 2 }, lines: [] }),
          inventory_valuation_post: ok({ run: { id: 'run_10', status: 'posted' } }),
          inventory_reconciliation_report: ok({ accounts: [{ accountId: 'acc_1200', subLedgerRappen: 764960, glBalanceRappen: 764960, deltaRappen: 0, status: 'balanced' }] }),
        }),
        asked,
      ),
      { at: '/inventory?tab=bewertung' },
    );
    expect(await screen.findByText(L.val.lastPosted)).toBeInTheDocument();
    expect(screen.getByText(/7'000\.00/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: L.val.calculate }));
    await waitFor(() => expect(asked.find((a) => a.action === 'inventory_valuation_create')?.input).not.toHaveProperty('method'));
    expect(await screen.findByText('CHF 649.60')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: L.val.next }));
    const book = screen.getByRole('button', { name: L.val.book });
    expect(book).toHaveClass('btn--accent');
    expect(document.querySelectorAll('.btn--accent')).toHaveLength(1);
    await user.click(book);
    // The statutory confirm (C4): nothing posts until it is answered.
    expect(asked.some((a) => a.action === 'inventory_valuation_post')).toBe(false);
    const confirm = await screen.findByRole('alertdialog', { name: L.val.confirmTitle });
    expect(confirm).toHaveTextContent('CHF 600.00');
    expect(confirm).not.toHaveTextContent('CHF 649.60');
    await user.click(within(confirm).getByRole('button', { name: L.val.book }));
    await waitFor(() => expect(asked.find((a) => a.action === 'inventory_valuation_post')?.input).toMatchObject({ runId: 'run_10' }));
    expect(await screen.findByText(L.val.posted)).toBeInTheDocument();
    expect(await screen.findByText(L.val.recon.balanced)).toBeInTheDocument();
  });

  it('a draft out of date asks nothing: it says so on the step that calculates again', async () => {
    const user = userEvent.setup();
    const asked: Asked = [];
    renderPage(
      fakeTransport(
        canned({
          inventory_valuation_create: ok({ run: { id: 'run_10', asOf: '2026-11-25', status: 'draft', totalValueRappen: 764960, deltaRappen: 64960, stale: false, lineCount: 2 }, lines: [] }),
          inventory_valuation_get: ok({ run: { id: 'run_10', asOf: '2026-11-25', status: 'draft', totalValueRappen: 764960, deltaRappen: null, stale: true, lineCount: 2 }, lines: [] }),
        }),
        asked,
      ),
      { at: '/inventory?tab=bewertung' },
    );
    await user.click(await screen.findByRole('button', { name: L.val.calculate }));
    await user.click(await screen.findByRole('button', { name: L.val.next }));
    await user.click(screen.getByRole('button', { name: L.val.book }));
    expect(await screen.findByText(de.stock.error.stale_draft)).toBeInTheDocument();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.getByRole('button', { name: L.val.calculate })).toBeEnabled();
    expect(screen.queryByText('CHF 649.60')).toBeNull();
    expect(asked.some((a) => a.action === 'inventory_valuation_post')).toBe(false);
  });

  it('calculated again, the steps name the draft they made before for the day (D334)', async () => {
    const user = userEvent.setup();
    const asked: Asked = [];
    let n = 0;
    const run = () => ({ id: `run_c${(n += 1)}`, asOf: '2026-11-25', status: 'draft', totalValueRappen: 764960, deltaRappen: 64960, stale: false, lineCount: 2 });
    renderPage(fakeTransport(canned({ inventory_valuation_create: () => ok({ run: run(), lines: [] }) }), asked), { at: '/inventory?tab=bewertung' });
    for (let i = 0; i < 2; i += 1) {
      await user.click(await screen.findByRole('button', { name: L.val.calculate }));
      await screen.findByRole('button', { name: L.val.next });
      await user.click(screen.getByRole('button', { name: L.val.step.calc }));
    }
    const day = screen.getByRole('textbox', { name: de.stock.valuation.as_of });
    await user.clear(day);
    await user.type(day, '31.10.2026{Tab}');
    await user.click(screen.getByRole('button', { name: L.val.calculate }));
    await screen.findByRole('button', { name: L.val.next });
    expect(asked.filter((a) => a.action === 'inventory_valuation_create').map((a) => a.input.replacesRunId)).toEqual([undefined, 'run_c1', undefined]);
  });

  it('a draft somebody dropped meanwhile says so on the step that calculates again', async () => {
    const user = userEvent.setup();
    const run = { id: 'run_10', asOf: '2026-11-25', status: 'draft', totalValueRappen: 764960, deltaRappen: 64960, stale: false, lineCount: 2 };
    renderPage(fakeTransport(canned({ inventory_valuation_create: ok({ run, lines: [] }), inventory_valuation_get: ok({ run: { ...run, status: 'discarded' }, lines: [] }) })), { at: '/inventory?tab=bewertung' });
    await user.click(await screen.findByRole('button', { name: L.val.calculate }));
    await user.click(await screen.findByRole('button', { name: L.val.next }));
    await user.click(screen.getByRole('button', { name: L.val.book }));
    expect(await screen.findByText(de.stock.error.run_discarded)).toBeInTheDocument();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.getByRole('button', { name: L.val.calculate })).toBeEnabled();
  });

  it('a lower value of an item goes into the run, and the review and the question name what it takes off', async () => {
    const user = userEvent.setup();
    const asked: Asked = [];
    const given = (input: Record<string, unknown>) => (input.netRealisableValues as Record<string, number> | undefined)?.it_glue;
    const off = (input: Record<string, unknown>) => (5000 - (given(input) ?? 5000)) * 7;
    const draft = { id: 'run_10', asOf: '2026-11-25', status: 'draft', totalValueRappen: 28000, deltaRappen: -7000, stale: false, lineCount: 1 };
    renderPage(
      fakeTransport(
        canned({
          inventory_valuation_preview: (input) => ok({ items: [{ itemId: 'it_glue', itemName: 'Holzleim', qtyOnHand: 7, costedQty: 7, costValueMinor: 35000, totalValueMinor: 35000 - off(input), writeDownMinor: off(input) }], givenValues: [] }),
          inventory_valuation_create: (input) => ok({ run: draft, lines: [{ itemId: 'it_glue', itemName: 'Holzleim', writeDownRappen: off(input) }] }),
          inventory_valuation_get: ok({ run: draft, lines: [] }),
        }),
        asked,
      ),
      { at: '/inventory?tab=bewertung' },
    );
    await user.type(await screen.findByRole('textbox', { name: /Holzleim/ }), '40');
    await user.click(screen.getByRole('button', { name: L.val.calculate }));
    await waitFor(() => expect(asked.find((a) => a.action === 'inventory_valuation_create')?.input.netRealisableValues).toEqual({ it_glue: 4000 }));
    expect(await screen.findByTestId('written-down')).toHaveTextContent('Holzleim: CHF 70.00');
    await user.click(screen.getByRole('button', { name: L.val.next }));
    await user.click(screen.getByRole('button', { name: L.val.book }));
    const question = await screen.findByRole('alertdialog');
    expect(question).toHaveTextContent('Holzleim: CHF 70.00');
    // Another value puts the figure away: nothing is booked with a value nobody saw.
    await user.click(within(question).getAllByRole('button', { name: de.stock.dialog.cancel }).at(-1)!);
    await user.click(screen.getByRole('button', { name: L.val.step.calc }));
    await user.type(await screen.findByRole('textbox', { name: /Holzleim/ }), '1');
    expect(screen.getByRole('button', { name: L.val.step.rev })).toBeDisabled();
    expect(screen.getByRole('button', { name: L.val.step.post })).toBeDisabled();
  });

  it('an entry somebody made while the draft waited is asked about at the post, and the answer calculates with the value typed', async () => {
    const user = userEvent.setup();
    const asked: Asked = [];
    const draft = { id: 'run_10', asOf: '2026-11-25', status: 'draft', totalValueRappen: 28000, deltaRappen: -7000, stale: false, lineCount: 1 };
    const question = { status: 409, body: { ok: false as const, error: 'stock_entries_open', deltaIfCountedRappen: 0, deltaIfBesideRappen: -500, entries: [{ entryId: 'entry_9', date: '2026-11-20', amountRappen: -500, description: 'Bruch', accountNumber: '1200' }] } };
    renderPage(
      fakeTransport(
        canned({
          inventory_valuation_preview: ok({ items: [{ itemId: 'it_glue', itemName: 'Holzleim', qtyOnHand: 7, costedQty: 7, costValueMinor: 35000, totalValueMinor: 28000, writeDownMinor: 7000 }], givenValues: [] }),
          inventory_valuation_create: ok({ run: draft, lines: [] }),
          inventory_valuation_get: ok({ run: draft, lines: [] }),
          inventory_valuation_post: question,
        }),
        asked,
      ),
      { at: '/inventory?tab=bewertung' },
    );
    await user.type(await screen.findByRole('textbox', { name: /Holzleim/ }), '40');
    await user.click(screen.getByRole('button', { name: L.val.calculate }));
    await user.click(await screen.findByRole('button', { name: L.val.next }));
    await user.click(screen.getByRole('button', { name: L.val.book }));
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: L.val.book }));
    const ask = within(await screen.findByTestId('stock-entries-question'));
    await user.click(ask.getByRole('radio', { name: runs.invRun.change.ask.beside }));
    await user.click(ask.getByRole('button', { name: runs.invRun.change.ask.calculate }));
    await waitFor(() => expect(asked.filter((a) => a.action === 'inventory_valuation_create')).toHaveLength(2));
    expect(asked.filter((a) => a.action === 'inventory_valuation_create')[1]?.input).toMatchObject({ netRealisableValues: { it_glue: 4000 }, stockEntries: [{ entryId: 'entry_9', counts: false }] });
  });

  it('another day puts the figure away: nothing is booked for a day the question does not name', async () => {
    const user = userEvent.setup();
    const run = { id: 'run_10', asOf: '2026-11-25', status: 'draft', totalValueRappen: 764960, deltaRappen: 64960, lineCount: 2 };
    renderPage(fakeTransport(canned({ inventory_valuation_create: ok({ run, lines: [] }) })), { at: '/inventory?tab=bewertung' });
    await user.click(await screen.findByRole('button', { name: L.val.calculate }));
    await screen.findByRole('button', { name: L.val.next });
    await user.click(screen.getByRole('button', { name: L.val.step.calc }));
    expect(screen.getByRole('button', { name: L.val.step.post })).toBeEnabled();
    const day = screen.getByRole('textbox', { name: de.stock.valuation.as_of });
    await user.clear(day);
    await user.type(day, '31.12.2026{Tab}');
    expect(screen.getByRole('button', { name: L.val.step.rev })).toBeDisabled();
    expect(screen.getByRole('button', { name: L.val.step.post })).toBeDisabled();
  });

  it('a draft under a later run is not asked for: the runs to reverse are named, newest first', async () => {
    const user = userEvent.setup();
    const asked: Asked = [];
    renderPage(
      fakeTransport(
        canned({
          inventory_valuation_create: ok({ run: { id: 'run_10', asOf: '2026-11-25', status: 'draft', totalValueRappen: 764960, deltaRappen: 64960, stale: false, lineCount: 2 }, lines: [] }),
          inventory_valuation_get: ok({ run: { id: 'run_10', asOf: '2026-11-25', status: 'draft', totalValueRappen: 764960, deltaRappen: 64960, stale: false, laterRunAsOf: '2026-12-31', runsToReverse: [{ runId: 'r9', asOf: '2026-12-31' }, { runId: 'r8', asOf: '2026-11-30' }], lineCount: 2 }, lines: [] }),
        }),
        asked,
      ),
      { at: '/inventory?tab=bewertung' },
    );
    await user.click(await screen.findByRole('button', { name: L.val.calculate }));
    await user.click(await screen.findByRole('button', { name: L.val.next }));
    await user.click(screen.getByRole('button', { name: L.val.book }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Storniere zuerst die zuletzt gebuchten, in dieser Reihenfolge: 31.12.2026, 30.11.2026.');
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(asked.some((a) => a.action === 'inventory_valuation_post')).toBe(false);
  });

  it('FIFO is a what-if: the report with the method, and no Buchen step', async () => {
    const user = userEvent.setup();
    const asked: Asked = [];
    renderPage(fakeTransport(canned(), asked), { at: '/inventory?tab=bewertung' });
    await user.click(await screen.findByRole('combobox', { name: de.stock.method.label }));
    await user.click(screen.getByRole('option', { name: de.stock.method.fifo }));
    expect(screen.queryByRole('button', { name: L.val.step.post })).toBeNull();
    await user.click(screen.getByRole('button', { name: L.val.calculate }));
    await waitFor(() => expect(asked.some((a) => a.action === 'inventory_valuation_report' && a.input.method === 'fifo')).toBe(true));
    expect(asked.some((a) => a.action === 'inventory_valuation_create')).toBe(false);
    expect(screen.queryByRole('button', { name: L.val.book })).toBeNull();
  });
});

describe('the movement dialog (D01, kept from the Lagerbestand page)', () => {
  it('a focus-trapping dialog with a labelled reason select; Escape closes it', async () => {
    const user = userEvent.setup();
    renderPage(fakeTransport(canned()));
    await user.click(await screen.findByRole('button', { name: L.action.move }));
    const dialog = await screen.findByRole('dialog', { name: de.stock.action.record_movement });
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
    expect(within(dialog).getByLabelText(de.stock.movement.reason_label)).toHaveAttribute('role', 'combobox');
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('lg-mv-input: "12,50" is CHF 12.50 and a fractional quantity is refused', async () => {
    const user = userEvent.setup();
    const asked: Asked = [];
    renderPage(fakeTransport(canned(), asked));
    await user.click(await screen.findByRole('button', { name: L.action.move }));
    const dialog = await screen.findByRole('dialog', { name: de.stock.action.record_movement });
    const qty = within(dialog).getByLabelText(de.stock.movement.qty);
    await user.type(qty, '1,5');
    await user.type(within(dialog).getByLabelText(de.stock.movement.unit_cost), '12,50');
    await user.click(within(dialog).getByRole('button', { name: de.stock.dialog.save }));
    expect(asked.some((a) => a.action === 'stock_move')).toBe(false);
    await user.clear(qty);
    await user.type(qty, '3');
    await user.click(within(dialog).getByRole('button', { name: de.stock.dialog.save }));
    await waitFor(() => expect(asked.find((a) => a.action === 'stock_move')?.input).toMatchObject({ qty: 3, unitCostMinor: 1250 }));
  });

  it('lg-tr-d01: the movement dialog offers no transfer (Umlagern does)', async () => {
    const user = userEvent.setup();
    renderPage(fakeTransport(canned()));
    await user.click(await screen.findByRole('button', { name: L.action.move }));
    const dialog = await screen.findByRole('dialog', { name: de.stock.action.record_movement });
    await user.click(within(dialog).getByRole('combobox', { name: de.stock.movement.reason_label }));
    expect(screen.getByRole('option', { name: de.stock.reason.receipt })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: de.stock.reason.transfer })).not.toBeInTheDocument();
  });
});

describe('the pure pieces', () => {
  it('tabOf keeps the tab inside the layout', () => {
    expect(tabOf('?tab=lagerorte', 'tasks')).toBe('lagerorte');
    expect(tabOf('?tab=lagerorte', 'locations')).toBe('bestand');
    expect(tabOf('?tab=bewegungen', 'tasks')).toBe('bestand');
    expect(tabOf('', 'tasks')).toBe('bestand');
  });

  it('stockRows: a whole-item J06 line counts only when the list shows every location', () => {
    const balance = BALANCE.map((b) => ({ ...b }));
    const items = ITEMS.map((i) => ({ ...i }));
    const all = stockRows(balance, items, LINES, null);
    expect(all.find((r) => r.itemId === 'it_oak')?.valueRappen).toBe(726600);
    // A whole-item line never lands on one place; the place's own (per-location) line does.
    expect(stockRows(balance, items, LINES, new Set(['loc_a'])).find((r) => r.itemId === 'it_oak')).toMatchObject({ qty: 64, valueRappen: 0 });
    const perPlace = [{ itemId: 'it_oak', locationId: 'loc_a', qty: 64, unitCostRappen: 8650, valueRappen: 553600 }];
    expect(stockRows(balance, items, perPlace, new Set(['loc_a'])).find((r) => r.itemId === 'it_oak')?.valueRappen).toBe(553600);
  });
});
