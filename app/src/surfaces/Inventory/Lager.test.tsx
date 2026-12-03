/**
 * The Lager page (area 8, the layout pick of 25.11.2026): layout A «Vier Aufgaben» by default, layout C «Lagerorte
 * zuerst» by the person setting `inventory.page_layout`. The stock list's row opens below itself with the item's
 * lots, serials, last movements and the acts; the value is J06's; the Bewertung posts through the J06 run with the
 * one brass button; the movement dialog keeps its D01 fixes (lg-mv-input, lg-tr-d01). Synthetic data throughout.
 */
import { describe, it, expect } from 'vitest';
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

type Handler = (input: Record<string, unknown>) => RestResponse;
type Canned = Record<string, RestResponse | Handler>;
type Asked = Array<{ action: string; input: Record<string, unknown> }>;

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });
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

  it('inventory.columns = all adds the reorder point column', async () => {
    renderPage(fakeTransport(canned()), { prefs: { 'inventory.columns': 'all' } });
    await screen.findByText('Eichenbrett massiv 40 mm');
    expect(screen.getByRole('columnheader', { name: L.col.reorder })).toBeInTheDocument();
  });
});

describe('the Lager page, layout C «Lagerorte zuerst»', () => {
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
    await user.click(within(confirm).getByRole('button', { name: L.val.book }));
    await waitFor(() => expect(asked.find((a) => a.action === 'inventory_valuation_post')?.input).toMatchObject({ runId: 'run_10' }));
    expect(await screen.findByText(L.val.posted)).toBeInTheDocument();
    expect(await screen.findByText(L.val.recon.balanced)).toBeInTheDocument();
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
