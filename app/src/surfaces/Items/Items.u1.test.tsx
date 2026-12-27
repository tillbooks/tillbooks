/**
 * D228 point 8 (Artikel U1, the owner's pick "Artikelseite"): the list page (columns from the person's settings,
 * the gear, the filter chip that finds items without a VAT code, the bulk bar with the acts the engine has, the
 * variants fold, the read-only mark, the empty state) and the item page (crumb with previous and next, head, the
 * form card and the side column, the save bar on a change, Zahlen from item_sales_summary, the phone order).
 * Synthetic data only: the shared book "Atelier Feldmann GmbH".
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanup, fireEvent, render, screen, within, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { PrefsProvider } from '../../lib/prefs';
import { CapabilitiesContext, ALLOW_ALL } from '../../lib/capabilities';
import { more, seededPrefs } from './testPrefs';
import { ItemsSurface } from './index';
import listAccountsFixture from '../Accounts/list-accounts.fixture.json';

type Handler = (input: Record<string, unknown>) => RestResponse;
const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });

const LAMP = {
  id: 'aare',
  name: 'Leuchte Aare, Pendelleuchte Messing gebürstet',
  sku: 'L-AARE',
  kind: 'product',
  defaultUnitPriceMinor: 148000,
  costPriceMinor: 91200,
  currency: 'CHF',
  defaultTaxCode: 'UST81',
  revenueAccountId: 'acc_30',
  unit: 'piece',
  categoryId: 'cat_l',
  status: 'active',
  description: 'Pendelleuchte aus gebürstetem Messing, Schirm 45 cm.',
  archived: false,
  trackStock: true,
  createdAt: '2026-03-02T09:00:00.000Z',
};
const LAMP_M = { ...LAMP, id: 'aare_m', name: 'Leuchte Aare M', sku: 'L-AARE-M', variantOfId: 'aare', description: null };
const HOUR = { id: 'bsen', name: 'Beratung Senior', sku: 'B-100', kind: 'service', defaultUnitPriceMinor: 18500, currency: 'CHF', defaultTaxCode: 'UST81', unit: 'hour', status: 'active', archived: false };
const SAMPLE = { id: 'muster', name: 'Muster-Stoffbuch', sku: 'T-MUSTER', kind: 'product', defaultUnitPriceMinor: 4500, currency: 'CHF', defaultTaxCode: null, status: 'draft', archived: false };
const ALL = [HOUR, LAMP, LAMP_M, SAMPLE];

function transport(calls: { action: string; input: Record<string, unknown> }[], extra: Record<string, Handler> = {}): Transport {
  const base: Record<string, Handler> = {
    list_items: (input) => ok({ items: input.missing === 'tax_code' ? [SAMPLE] : ALL }),
    list_accounts: () => ok({ accounts: listAccountsFixture.accounts }),
    vat_codes: () => ok({ taxCodes: [{ code: 'UST81', label: 'Umsatzsteuer 8.1% (Normalsatz)', rateBp: 810 }] }),
    get_company_profile: () => ok({ profile: { baseCurrency: 'CHF' } }),
    item_categories_list: () => ok({ categories: [{ id: 'cat_l', name: 'Leuchten' }] }),
    item_history: () => ok({ entries: [], nextBefore: null, withheld: [] }),
    item_sales_summary: (input) =>
      input.itemId !== undefined && input.itemId !== 'aare'
        ? ok({ period: { kind: 'business_year', from: '2026-01-01', to: '2026-12-31' }, lineCostTracked: false, costsVisible: true, items: [] })
        : ok({ period: { kind: 'business_year', from: '2026-01-01', to: '2026-12-31' }, lineCostTracked: false, items: [{ itemId: 'aare', quantityMilli: 18000, lines: 9, byCurrency: [{ currency: 'CHF', netMinor: 2664000, costedNetMinor: 0, costMinor: null, marginMinor: null, marginBp: null, uncostedLines: 9 }] }] }),
    stock_on_hand: () => ok({ rows: [{ itemId: 'aare', locationName: 'Lager Zürich, Hardturmstrasse', onHand: 14 }], locations: [], items: [] }),
    list_field_values: () => ok({ values: [] }),
    archive_item: () => ok({ item: {} }),
    update_item: () => ok({ item: LAMP }),
    ...extra,
  };
  return async (action, input) => {
    calls.push({ action, input });
    const h = base[action];
    return h === undefined ? { status: 404, body: { ok: false, error: 'unknown_action' } } : h(input);
  };
}

function Where() {
  const loc = useLocation();
  return <output data-testid="where">{loc.pathname + loc.search}</output>;
}

function renderAt(path: string, opts: { prefs?: Record<string, string | string[]>; canManage?: boolean; extra?: Record<string, Handler>; store?: ReturnType<typeof seededPrefs> } = {}) {
  const calls: { action: string; input: Record<string, unknown> }[] = [];
  const client = new TillClient(transport(calls, opts.extra));
  render(
    <TillClientProvider client={client}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_feldmann">
          <CapabilitiesContext.Provider value={{ ...ALLOW_ALL, can: (c: string) => opts.canManage !== false || c !== 'manage_master_data' }}>
            <MemoryRouter initialEntries={[path]}>
              <PrefsProvider store={opts.store ?? seededPrefs({ 'items.page_layout': 'classic', ...opts.prefs })}>
                <Routes>
                  <Route path="/items/*" element={<ItemsSurface />} />
                  <Route path="*" element={<p>anderswo</p>} />
                </Routes>
                <Where />
              </PrefsProvider>
            </MemoryRouter>
          </CapabilitiesContext.Provider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
  return calls;
}

describe('the Artikel list page (D228 point 8)', () => {
  it('shows the person columns, warns on a missing VAT code, folds the variants and opens an item as a page', async () => {
    const calls = renderAt('/items', { prefs: { 'items.list_columns': ['sku', 'price', 'tax_code'] } });
    const table = await screen.findByRole('table');
    expect(within(table).getByRole('columnheader', { name: 'Artikelnummer' })).toBeInTheDocument();
    expect(within(table).getByRole('columnheader', { name: /^Preis CHF/ })).toBeInTheDocument();
    expect(within(table).queryByRole('columnheader', { name: /^Umsatz netto/ })).toBeNull();
    expect(calls.find((c) => c.action === 'list_items')?.input).toMatchObject({ sort: 'name' });
    // The variants are folded behind their count; the fold opens them in place.
    expect(screen.queryByText('Leuchte Aare M')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: '1 Varianten' }));
    expect(await screen.findByText('Leuchte Aare M')).toBeInTheDocument();
    expect(screen.getAllByText('fehlt').length).toBeGreaterThan(0);
    expect(screen.getByText('Entwurf')).toBeInTheDocument();
    await userEvent.click(screen.getByText('Beratung Senior'));
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/items/bsen'));
  });

  const heads = () => [...document.querySelectorAll<HTMLElement>('thead th[data-col-key]')].map((th) => th.dataset.colKey).join(' ');

  it('who chose nothing sees the stock, read once, and no VAT rate', async () => {
    const calls = renderAt('/items');
    expect(await screen.findByRole('cell', { name: '14' })).toBeInTheDocument();
    expect(heads()).toBe('name sku category stock unit price');
    expect(calls.filter((c) => c.action === 'stock_on_hand')).toHaveLength(1);
  });

  it('a book that keeps no stock asks for none, and the column is not there', async () => {
    const calls = renderAt('/items', { extra: { list_items: () => ok({ items: [{ ...HOUR, categoryId: 'cat_l' }] }) } });
    await screen.findByText('Beratung Senior');
    expect(heads()).toBe('name sku category unit price');
    expect(calls.filter((c) => c.action === 'stock_on_hand')).toHaveLength(0);
  });

  it('a stock that does not come leaves the list standing, says so, and is asked for again on a click', async () => {
    let answers = false;
    renderAt('/items', { extra: { stock_on_hand: () => (answers ? ok({ rows: [{ itemId: 'aare', onHand: 14 }] }) : { status: 500, body: { ok: false, error: 'internal' } }) } });
    expect(await screen.findByText('Nicht gelesen: Bestand')).toBeInTheDocument();
    expect(screen.getByText('Beratung Senior')).toBeInTheDocument();
    expect(heads()).toBe('name sku category unit price');
    answers = true;
    await userEvent.click(screen.getByRole('button', { name: /Nochmals lesen/ }));
    expect(await screen.findByRole('cell', { name: '14' })).toBeInTheDocument();
    expect(screen.queryByText('Nicht gelesen: Bestand')).toBeNull();
  });

  it('columns a person chose stay, and so does an arrangement stored while the list had other defaults', async () => {
    renderAt('/items', { prefs: { 'items.list_columns': ['price', 'tax_code'] } });
    await screen.findByText('Beratung Senior');
    expect(heads()).toBe('name price tax_code');
    document.body.innerHTML = '';
    const store = seededPrefs({});
    store.seed('tables.columns', { items: { on: ['name', 'price', 'sku', 'category', 'unit', 'tax_code'], off: ['stock', 'margin', 'quantity', 'turnover'] } });
    renderAt('/items', { store });
    await screen.findByText('Beratung Senior');
    expect(heads()).toBe('name price sku category unit tax_code');
  });

  it('the figure columns come from item_sales_summary for the person period, a sort goes to the engine', async () => {
    const calls = renderAt('/items', { prefs: { 'items.list_columns': ['turnover', 'price'], 'items.list_sort': 'price_desc', 'items.stats_period': 'all' } });
    const table = await screen.findByRole('table');
    expect(within(table).getByRole('columnheader', { name: /^Umsatz netto/ })).toBeInTheDocument();
    await waitFor(() => expect(within(table).getByText(/26.?640\.00/)).toBeInTheDocument());
    expect(calls.find((c) => c.action === 'item_sales_summary')?.input).toMatchObject({ period: 'all' });
    expect(calls.find((c) => c.action === 'list_items')?.input).toMatchObject({ sort: 'price_desc' });
  });

  it('the filter chip finds the items that would invoice without VAT', async () => {
    const calls = renderAt('/items');
    await screen.findByRole('table');
    expect(heads().split(' ')).not.toContain('tax_code');
    await more(/ohne MWST-Code/, 'menuitemcheckbox');
    await waitFor(() => expect(calls.some((c) => c.action === 'list_items' && c.input.missing === 'tax_code')).toBe(true));
    // The column the filter asks about shows itself, and goes with it.
    expect(heads().split(' ')).toContain('tax_code');
    await more(/ohne MWST-Code/, 'menuitemcheckbox');
    await waitFor(() => expect(heads().split(' ')).not.toContain('tax_code'));
  });

  it('the bulk bar counts the selection and archives as one recorded act (D00 S5a), then offers the way back', async () => {
    const calls = renderAt('/items', { extra: {
      items_bulk_update: (input) =>
        input.dryRun === true
          ? ok({ digest: 'd'.repeat(64), changes: [{ itemId: 'bsen' }, { itemId: 'muster' }], refused: [], affected: { draftLines: 0, openQuoteOrderLines: 0, templateLines: 0, unissuedInvoiceLines: 0 } })
          : ok({ actId: 'act_1', digest: 'd'.repeat(64), changes: [] }),
    } });
    await screen.findByRole('table');
    await userEvent.click(screen.getByRole('checkbox', { name: 'Beratung Senior wählen' }));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Muster-Stoffbuch wählen' }));
    const bar = screen.getByRole('toolbar', { name: 'Auswahl' });
    expect(within(bar).getByText('2 ausgewählt')).toBeInTheDocument();
    await userEvent.click(within(bar).getByRole('button', { name: /Archivieren/ }));
    await waitFor(() => expect(calls.filter((c) => c.action === 'items_bulk_update' && c.input.dryRun !== true).length).toBe(1));
    const commit = calls.find((c) => c.action === 'items_bulk_update' && c.input.dryRun !== true);
    expect(commit?.input).toMatchObject({ archive: true, digest: 'd'.repeat(64) });
    expect((commit?.input.itemIds as string[]).sort()).toEqual(['bsen', 'muster']);
    expect(calls.some((c) => c.action === 'archive_item')).toBe(false);
    // The way back of the act: a revert dry run, then the revert with its digest.
    await userEvent.click(await screen.findByRole('button', { name: /Wiederherstellen/ }));
    await waitFor(() => expect(calls.some((c) => c.action === 'items_bulk_update' && c.input.revertOf === 'act_1' && c.input.dryRun !== true)).toBe(true));
  });

  it('the bulk set dialog offers only sale codes, checks with a dry run and applies with its digest', async () => {
    const calls = renderAt('/items', { extra: {
      vat_codes: () => ok({ taxCodes: [
        { code: 'UST81', label: 'Umsatzsteuer 8.1%', rateBp: 810, kind: 'output' },
        { code: 'EXPORT0', label: 'Export', rateBp: 0, kind: 'zero' },
        { code: 'VST-M', label: 'Vorsteuer Material', rateBp: 0, kind: 'input' },
      ] }),
      items_bulk_update: (input) =>
        input.dryRun === true
          ? ok({ digest: 'e'.repeat(64), changes: [{ itemId: 'bsen' }], refused: [], affected: { draftLines: 2, openQuoteOrderLines: 0, templateLines: 0, unissuedInvoiceLines: 0 } })
          : ok({ actId: 'act_2', digest: 'e'.repeat(64), changes: [{ itemId: 'bsen' }] }),
    } });
    await screen.findByRole('table');
    await userEvent.click(screen.getByRole('checkbox', { name: 'Beratung Senior wählen' }));
    await userEvent.click(within(screen.getByRole('toolbar', { name: 'Auswahl' })).getByRole('button', { name: 'Ändern' }));
    const dialog = await screen.findByRole('dialog', { name: '1 Artikel ändern' });
    await userEvent.click(within(dialog).getByRole('combobox', { name: 'MWST-Code' }));
    expect(screen.queryByRole('option', { name: /VST-M/ })).toBeNull();
    await userEvent.click(screen.getByRole('option', { name: /EXPORT0/ }));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Prüfen' }));
    expect(await within(dialog).findByText('Offene Positionen behalten ihren Code')).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: '1 ändern' }));
    await waitFor(() => {
      const commit = calls.find((c) => c.action === 'items_bulk_update' && c.input.dryRun !== true);
      expect(commit?.input).toMatchObject({ itemIds: ['bsen'], set: { defaultTaxCode: 'EXPORT0' }, digest: 'e'.repeat(64) });
    });
  });

  it('the import previews a file and applies the new and changed rows by preview id (D00 S6)', async () => {
    const calls = renderAt('/items', { extra: {
      items_import_preview: () =>
        ok({
          previewId: 'prev_1',
          expiresAt: '2026-11-24T00:00:00.000Z',
          counts: { new: 1, changed: 1, unchanged: 0, refused: 1 },
          rows: [
            { line: 2, kind: 'changed', sku: 'L-AARE', name: 'Leuchte Aare', changes: { defaultUnitPriceMinor: { before: 148000, after: 158000 } }, error: null },
            { line: 3, kind: 'new', sku: 'H-1', name: 'Hocker', changes: {}, error: null },
            { line: 4, kind: 'refused', sku: 'ALT', name: 'Alt', changes: {}, error: 'item_archived' },
          ],
          correctionCsv: 'Grund;Artikelnummer\nitem_archived;ALT\n',
        }),
      items_import_commit: () => ok({ actId: 'act_9', created: 1, updated: 1, unchanged: 0, refused: 1, results: [] }),
    } });
    await screen.findByRole('table');
    await more('Importieren');
    const dialog = await screen.findByRole('dialog', { name: 'Artikel importieren' });
    const input = dialog.querySelector('input[type="file"]') as HTMLInputElement;
    await userEvent.upload(input, new File(['Artikelnummer;Bezeichnung;Verkaufspreis\nL-AARE;Leuchte Aare;1580.00\n'], 'katalog.csv', { type: 'text/csv' }));
    expect(await within(dialog).findByText(/Dieser Artikel ist archiviert/)).toBeInTheDocument();
    expect(calls.find((c) => c.action === 'items_import_preview')?.input.csv).toContain('L-AARE');
    await userEvent.click(within(dialog).getByRole('button', { name: '2 übernehmen' }));
    await waitFor(() => expect(calls.find((c) => c.action === 'items_import_commit')?.input).toMatchObject({ previewId: 'prev_1' }));
  });

  it('the gear holds the view settings, the columns, the form and every setting', async () => {
    renderAt('/items');
    await screen.findByRole('table');
    await userEvent.click(screen.getByRole('button', { name: 'Ansicht anpassen' }));
    const panel = await screen.findByRole('group', { name: 'Ansicht anpassen' });
    for (const label of ['Artikel öffnen', 'Varianten in der Liste', 'Marge zeigen als', 'Zahlen für', 'Spalten']) {
      expect(within(panel).getByText(label)).toBeInTheDocument();
    }
    expect(within(panel).getByRole('button', { name: /Einstellungen zurücksetzen/ })).toBeInTheDocument();
    expect(within(panel).getByRole('link', { name: /Formular anpassen/ })).toHaveAttribute('href', '/forms');
    expect(within(panel).getByRole('link', { name: /Einstellungen/ })).toHaveAttribute('href', '/my-settings?area=items');
    await userEvent.click(within(panel).getByRole('checkbox', { name: 'Umsatz netto' }));
    expect(await screen.findByRole('columnheader', { name: /^Umsatz netto/ })).toBeInTheDocument();
    // The columns go back in their own part: the foot's act is for the settings alone, and «Standard» is the name of a view.
    await userEvent.click(within(panel).getByRole('button', { name: /Einstellungen zurücksetzen/ }));
    expect(screen.getByRole('columnheader', { name: /^Umsatz netto/ })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Ansicht: Standard, geändert' }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Standard: Änderung zurücknehmen' }));
    await waitFor(() => expect(screen.queryByRole('columnheader', { name: /^Umsatz netto/ })).toBeNull());
  });

  it('with the heads switched off the gear still sorts the list, and its reset puts back what it shows and no more', async () => {
    const store = seededPrefs({ 'items.page_layout': 'classic', 'tables.header_filter': 'off', 'items.list_view': 'sv_1' });
    const calls = renderAt('/items', { store });
    await screen.findByRole('table');
    await userEvent.click(screen.getByRole('button', { name: 'Ansicht anpassen' }));
    const sorts = within(await screen.findByRole('radiogroup', { name: 'Artikel sortieren nach' }));
    await userEvent.click(sorts.getByRole('radio', { name: 'Preis absteigend' }));
    await waitFor(() => expect(calls.filter((c) => c.action === 'list_items').at(-1)?.input).toMatchObject({ sort: 'price_desc' }));
    await userEvent.click(screen.getByRole('button', { name: /Einstellungen zurücksetzen/ }));
    await waitFor(() => expect(sorts.getByRole('radio', { name: 'Name' })).toBeChecked());
    // The saved view the list opens with is not in this gear.
    expect(store.value('items.list_view')).toBe('sv_1');
  });

  it('with the heads on, the gear offers no second sort', async () => {
    renderAt('/items');
    await screen.findByRole('table');
    await userEvent.click(screen.getByRole('button', { name: 'Ansicht anpassen' }));
    await screen.findByRole('group', { name: 'Ansicht anpassen' });
    expect(screen.queryByText('Artikel sortieren nach')).toBeNull();
  });

  it('counts nothing before the list is read, then every item', async () => {
    renderAt('/items');
    expect(document.querySelector('.surface-header-count')).toBeNull();
    await screen.findByRole('table');
    expect(document.querySelector('.surface-header-count')?.textContent).toMatch(/^[1-9]/);
  });

  it('a sort or a filter of the heads looks at every item, the folded variants too, and the fold comes back', async () => {
    renderAt('/items');
    await screen.findByRole('table');
    expect(screen.queryByText('Leuchte Aare M')).toBeNull();
    const counted = document.querySelector('.surface-header-count')?.textContent;
    await userEvent.click(screen.getByRole('button', { name: /^Artikelnummer$/ }));
    expect(await screen.findByText('Leuchte Aare M')).toBeInTheDocument();
    expect(document.querySelector('.surface-header-count')?.textContent, 'the folded variants were counted before').toBe(counted);
    expect(screen.queryByRole('button', { name: '1 Varianten' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: /^Artikelnummer/ }));
    await userEvent.click(screen.getByRole('button', { name: /^Artikelnummer/ }));
    expect(await screen.findByRole('button', { name: '1 Varianten' })).toBeInTheDocument();
    expect(screen.queryByText('Leuchte Aare M')).toBeNull();
  });

  it('asks for the views of this table alone, and shows their names as tabs', async () => {
    const calls = renderAt('/items', { extra: { list_saved_views: () => ok({ savedViews: [{ viewId: 'v1', name: 'Nur Preise', shared: true, isDefault: false, tableId: 'items', columns: ['name', 'price'], widths: {}, sort: [], filters: {} }] }) } });
    const table = await screen.findByRole('table');
    expect(calls.find((c) => c.action === 'list_saved_views')?.input).toMatchObject({ entityKind: 'item', tableId: 'items' });
    await userEvent.click(await screen.findByRole('tab', { name: 'Nur Preise, geteilt' }));
    await waitFor(() => expect(within(table).queryByRole('columnheader', { name: 'Artikelnummer' })).toBeNull());
    expect(screen.getByRole('tab', { selected: true })).toHaveAccessibleName('Nur Preise, geteilt');
  });

  it('a width set before the list had its views carries over, also of the column that had another key', async () => {
    // As the list of before stored it: under the page's address, the VAT column as `taxCode`.
    const store = seededPrefs({ 'items.list_columns': ['tax_code', 'sku'] });
    store.seed('tables.column_widths', { '/items|name': { taxCode: 190, sku: 210 } });
    renderAt('/items', { store });
    const table = await screen.findByRole('table');
    expect(within(table).getAllByRole('columnheader').map((h) => h.textContent).filter((h) => /MWST|nummer/.test(h ?? ''))).toEqual([expect.stringContaining('MWST'), expect.stringContaining('Artikelnummer')]);
    const width = (name: RegExp) => screen.getByRole('separator', { name }).getAttribute('aria-valuenow');
    expect([width(/^Spaltenbreite: MWST/), width(/^Spaltenbreite: Artikelnummer/)]).toEqual(['190', '210']);
    // The first width drawn from now on is stored under the list's own name, and takes both along.
    fireEvent.keyDown(screen.getByRole('separator', { name: /^Spaltenbreite: Artikelnummer/ }), { key: 'ArrowRight' });
    fireEvent.keyDown(screen.getByRole('separator', { name: /^Spaltenbreite: Artikelnummer/ }), { key: 'Enter' });
    expect(store.value('tables.column_widths')).toEqual({ items: expect.objectContaining({ tax_code: 190 }) });
    expect(width(/^Spaltenbreite: MWST/)).toBe('190');
  });

  it('and into a view kept before any width was drawn anew', async () => {
    const store = seededPrefs({ 'items.list_columns': ['tax_code', 'sku'] });
    store.seed('tables.column_widths', { '/items|name': { taxCode: 190, sku: 210 } });
    const calls = renderAt('/items', { store, extra: { list_saved_views: () => ok({ savedViews: [] }), create_saved_view: (input) => ok({ savedView: { ...input, viewId: 'n1' } }) } });
    await screen.findByRole('table');
    // Without a view of one's own the names stand in the title's menu.
    await userEvent.click(await screen.findByRole('button', { name: /^Ansicht: Standard/ }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Neue Ansicht' }));
    await waitFor(() => expect(calls.find((c) => c.action === 'create_saved_view')?.input.widths).toEqual({ tax_code: 190, sku: 210 }));
  });

  it('read only: no selection, no create, no act that would be refused; the row still opens the page to read', async () => {
    renderAt('/items', { canManage: false });
    await screen.findByRole('table');
    expect(screen.queryByRole('checkbox', { name: 'Beratung Senior wählen' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Neuer Artikel' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Mehr zu den Artikeln' }));
    expect(screen.queryByRole('menuitem', { name: 'Importieren' })).toBeNull();
    expect(screen.getByRole('menuitem', { name: 'Preislisten' })).toBeInTheDocument();
  });

  it('empty: no items invites the first one, and it opens on its own page', async () => {
    renderAt('/items', { extra: { list_items: () => ok({ items: [] }) } });
    await userEvent.click((await screen.findAllByRole('button', { name: 'Neuer Artikel' }))[0] as HTMLElement);
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/items/new'));
  });

  it('record_open = sheet keeps the drawer', async () => {
    renderAt('/items', { prefs: { 'items.record_open': 'sheet' } });
    await userEvent.click(await screen.findByText('Beratung Senior'));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    expect(screen.getByTestId('where')).toHaveTextContent('/items');
  });
});

describe('the item page (D228 point 8)', () => {
  it('crumb, head, the form card left and the side column right; Zahlen, Lager and Verlauf', async () => {
    renderAt('/items/aare');
    const page = await screen.findByTestId('item-page');
    expect(within(page).getByRole('heading', { level: 1, name: LAMP.name })).toBeInTheDocument();
    const crumb = within(page).getByRole('navigation', { name: 'Artikel-Navigation' });
    expect(within(crumb).getByRole('link', { name: 'Artikel' })).toHaveAttribute('href', '/items');
    expect(within(crumb).getByText('Leuchten')).toBeInTheDocument();
    expect(within(page).getByLabelText('Artikelnummer')).toHaveValue('L-AARE');
    const left = page.querySelector('.item-col:not(.item-col--side)') as HTMLElement;
    const right = page.querySelector('.item-col--side') as HTMLElement;
    for (const g of ['texts', 'sales', 'purchase', 'options']) expect(left.querySelector(`[data-form-group="${g}"]`)).not.toBeNull();
    await waitFor(() => expect(within(right).getByTestId('item-figures')).toHaveTextContent(/26.?640\.00/));
    for (const g of ['stock', 'figures', 'history']) expect(right.querySelector(`[data-form-group="${g}"]`)).not.toBeNull();
    expect(left.querySelector('[data-form-group="note"]')).toBeNull();
    expect(within(right).getByTestId('item-figures')).toHaveTextContent('18');
    expect(within(right).getByTestId('item-onhand')).toHaveTextContent('Lager Zürich, Hardturmstrasse');
    // stock_on_hand answers whole units: 14 pieces read "14", never "0.014" (lg-use-qty-unit).
    expect(within(right).getByTestId('item-onhand')).toHaveTextContent(/Hardturmstrasse\s*14$/);
    expect(within(right).getByText(/^02\.03\.2026, \d\d:\d\d$/)).toBeInTheDocument();
    expect(within(left).getByTestId('item-margin')).toHaveTextContent('38.4%');
    // No save bar until something changes.
    expect(screen.queryByRole('region', { name: 'Ungespeichert' })).toBeNull();
  });

  it('shows no margin between a price in euros and a cost in francs', async () => {
    renderAt('/items/aare', { extra: { list_items: () => ok({ items: [{ ...LAMP, currency: 'EUR' }] }), get_item: () => ok({ item: { ...LAMP, currency: 'EUR' } }) } });
    expect(await screen.findByLabelText('Einstandspreis')).toHaveValue('912.00');
    expect(screen.queryByTestId('item-margin')).toBeNull();
  });

  it('a change brings the save bar naming the field; Speichern sends update_item; Verwerfen restores', async () => {
    const calls = renderAt('/items/aare');
    const price = await screen.findByLabelText('Verkaufspreis');
    await userEvent.clear(price);
    await userEvent.type(price, '1540');
    const bar = screen.getByRole('region', { name: 'Ungespeichert' });
    expect(bar).toHaveTextContent('Verkaufspreis');
    await userEvent.click(within(bar).getByRole('button', { name: 'Verwerfen' }));
    expect(screen.getByLabelText('Verkaufspreis')).toHaveValue('1480.00');
    await userEvent.type(screen.getByLabelText('Beschreibung auf Offerte und Rechnung'), ' Montage nicht inbegriffen.');
    await userEvent.click(within(screen.getByRole('region', { name: 'Ungespeichert' })).getByRole('button', { name: 'Speichern' }));
    await waitFor(() => expect(calls.some((c) => c.action === 'update_item')).toBe(true));
    const patch = (calls.find((c) => c.action === 'update_item')?.input as { patch: Record<string, unknown> }).patch;
    expect(patch.description).toBe('Pendelleuchte aus gebürstetem Messing, Schirm 45 cm. Montage nicht inbegriffen.');
    expect(patch.defaultTaxCode).toBe('UST81');
  });

  describe('a value put back beside unsaved typing (US-D00.25)', () => {
    const entry = (field: string, oldValue: unknown, newValue: unknown) => ({
      id: 'e1', itemId: 'aare', kind: 'changed', field, group: 'texts', oldValue, newValue, actor: 'user_1', at: '2026-07-16T09:00:00.000Z',
      verb: 'update_item', origin: 'seat', originRef: 'rest', proposedBy: null, changeSet: 's', reason: null, restores: null, restorable: true,
    });
    /** The page over a record that changes when the put-back or the save lands, as the engine would answer. */
    function open(e: ReturnType<typeof entry>, back: Record<string, unknown>, more: Record<string, Handler> = {}) {
      let lamp: Record<string, unknown> = { ...LAMP };
      return renderAt('/items/aare', {
        extra: {
          list_items: () => ok({ items: ALL.map((i) => (i.id === 'aare' ? { ...lamp } : { ...i })) }),
          item_history: () => ok({ entries: [e], nextBefore: null, withheld: [] }),
          item_history_restore: () => {
            lamp = { ...lamp, ...back };
            return ok({ changed: true });
          },
          update_item: (input) => {
            lamp = { ...lamp, ...(input.patch as Record<string, unknown>) };
            return ok({ item: lamp });
          },
          ...more,
        },
      });
    }
    const reloaded = (calls: { action: string }[], n: number) => waitFor(() => expect(calls.filter((c) => c.action === 'list_items').length).toBeGreaterThanOrEqual(n));
    const description = () => screen.getByLabelText('Beschreibung auf Offerte und Rechnung');

    it('the typing of another field stays, the field put back is shown, and saving sends both', async () => {
      const calls = open(entry('description', 'Früherer Text', LAMP.description), { description: 'Früherer Text' });
      const price = await screen.findByLabelText('Verkaufspreis');
      await userEvent.clear(price);
      await userEvent.type(price, '1540');
      await userEvent.click(await screen.findByRole('button', { name: 'Zurücksetzen' }));
      await waitFor(() => expect(description()).toHaveValue('Früherer Text'));
      expect(screen.queryByRole('alertdialog')).toBeNull();
      expect(screen.getByLabelText('Verkaufspreis')).toHaveValue('1540');
      const bar = screen.getByRole('region', { name: 'Ungespeichert' });
      expect(bar).toHaveTextContent('Verkaufspreis');
      expect(bar).not.toHaveTextContent('Beschreibung');
      await userEvent.click(within(bar).getByRole('button', { name: 'Speichern' }));
      await reloaded(calls, 3);
      const patch = (calls.find((c) => c.action === 'update_item')?.input as { patch: Record<string, unknown> }).patch;
      expect([patch.defaultUnitPriceMinor, patch.description]).toEqual([154000, 'Früherer Text']);
      // Saved: the form shows the record as written, nothing is left unsaved.
      await waitFor(() => expect(screen.getByLabelText('Verkaufspreis')).toHaveValue('1540.00'));
      expect(screen.queryByRole('region', { name: 'Ungespeichert' })).toBeNull();
    });

    it('when the field itself is typed over, the page says so first; yes shows the value put back', async () => {
      open(entry('description', 'Früherer Text', LAMP.description), { description: 'Früherer Text' });
      await userEvent.type(await screen.findByLabelText('Beschreibung auf Offerte und Rechnung'), ' Neu.');
      const price = screen.getByLabelText('Verkaufspreis');
      await userEvent.clear(price);
      await userEvent.type(price, '1540');
      await userEvent.click(await screen.findByRole('button', { name: 'Zurücksetzen' }));
      const dialog = await screen.findByRole('alertdialog');
      expect(dialog).toHaveTextContent('Beschreibung hat eine ungespeicherte Eingabe, sie geht verloren.');
      await userEvent.click(within(dialog).getByRole('button', { name: 'Abbrechen' }));
      expect(description()).toHaveValue('Pendelleuchte aus gebürstetem Messing, Schirm 45 cm. Neu.');
      await userEvent.click(screen.getByRole('button', { name: 'Zurücksetzen' }));
      await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Zurücksetzen' }));
      await waitFor(() => expect(description()).toHaveValue('Früherer Text'));
      expect(screen.getByLabelText('Verkaufspreis')).toHaveValue('1540');
    });

    it('unsaved parts of a set stay, also when others are stored meanwhile: the save says so, and those take their place', async () => {
      let quantityMilli = 1000;
      const calls = open(entry('description', 'Früherer Text', LAMP.description), { description: 'Früherer Text' }, {
        get_item: () => ok({ item: LAMP, components: [{ itemId: 'bsen', quantityMilli }] }),
        item_components_set: () => ({ status: 409, body: { ok: false, error: 'value_changed', changed: [] } }),
      });
      const reads = () => calls.filter((c) => c.action === 'get_item').length;
      const quantity = await screen.findByLabelText('Menge von Beratung Senior');
      await userEvent.clear(quantity);
      await userEvent.type(quantity, '7');
      const before = reads();
      await userEvent.click(await screen.findByRole('button', { name: 'Zurücksetzen' }));
      await waitFor(() => expect(description()).toHaveValue('Früherer Text'));
      await waitFor(() => expect(reads()).toBeGreaterThan(before));
      expect(screen.getByLabelText('Menge von Beratung Senior')).toHaveValue('7');
      quantityMilli = 3000;
      const again = reads();
      await userEvent.click(screen.getByRole('button', { name: 'Zurücksetzen' }));
      await waitFor(() => expect(reads()).toBeGreaterThan(again));
      expect(screen.getByLabelText('Menge von Beratung Senior')).toHaveValue('7');
      await userEvent.click(within(screen.getByTestId('item-set')).getByRole('button', { name: 'Speichern' }));
      await waitFor(() => expect(screen.getByLabelText('Menge von Beratung Senior')).toHaveValue('3'));
      expect(calls.find((c) => c.action === 'item_components_set')!.input).toMatchObject({ components: [{ itemId: 'bsen', quantityMilli: 7000 }], expected: [{ itemId: 'bsen', quantityMilli: 1000 }] });
      expect(screen.getByRole('alert')).toHaveTextContent('Die Teile wurden inzwischen geändert.');
    });

    it('a reload that fails after the put-back keeps the page and its typing, and says so', async () => {
      let fail = false;
      open(entry('description', 'Früherer Text', LAMP.description), {}, {
        list_items: () => (fail ? { status: 503, body: { ok: false, error: 'store_busy' } } : ok({ items: ALL.map((i) => ({ ...i })) })),
        item_history_restore: () => {
          fail = true;
          return ok({ changed: true });
        },
      });
      const price = await screen.findByLabelText('Verkaufspreis');
      await userEvent.clear(price);
      await userEvent.type(price, '1540');
      await userEvent.click(await screen.findByRole('button', { name: 'Zurücksetzen' }));
      expect(await screen.findByRole('alert')).toBeInTheDocument();
      expect(screen.getByLabelText('Verkaufspreis')).toHaveValue('1540');
    });

    it('typing in the field while its own put-back runs stays, as unsaved', async () => {
      let land: () => void = () => {};
      const gate = new Promise<void>((done) => (land = done));
      let lamp: Record<string, unknown> = { ...LAMP };
      const calls = open(entry('description', 'Früherer Text', LAMP.description), {}, {
        list_items: () => ok({ items: ALL.map((i) => (i.id === 'aare' ? { ...lamp } : { ...i })) }),
        item_history_restore: (() =>
          gate.then(() => {
            lamp = { ...lamp, description: 'Früherer Text' };
            return ok({ changed: true });
          })) as unknown as Handler,
      });
      await screen.findByLabelText('Verkaufspreis');
      await userEvent.click(await screen.findByRole('button', { name: 'Zurücksetzen' }));
      await userEvent.type(description(), ' Neu.');
      land();
      await reloaded(calls, 2);
      expect(description()).toHaveValue('Pendelleuchte aus gebürstetem Messing, Schirm 45 cm. Neu.');
      expect(screen.getByRole('region', { name: 'Ungespeichert' })).toHaveTextContent('Beschreibung');
    });
  });

  it('the cost is sent only when it was typed, also when the amount is the one that stood there', async () => {
    const calls = renderAt('/items/aare');
    const patches = () => calls.filter((c) => c.action === 'update_item').map((c) => (c.input as { patch: Record<string, unknown> }).patch);
    const save = async () => userEvent.click(within(screen.getByRole('region', { name: 'Ungespeichert' })).getByRole('button', { name: 'Speichern' }));
    await userEvent.type(await screen.findByLabelText('Beschreibung auf Offerte und Rechnung'), ' Neu.');
    await save();
    await waitFor(() => expect(patches()).toHaveLength(1));
    expect(patches()[0].costPriceMinor).toBeUndefined();

    const cost = screen.getByLabelText('Einstandspreis');
    await userEvent.clear(cost);
    await userEvent.type(cost, '912.00');
    await userEvent.type(screen.getByLabelText('Beschreibung auf Offerte und Rechnung'), ' Geprüft.');
    await save();
    await waitFor(() => expect(patches()).toHaveLength(2));
    expect(patches()[1].costPriceMinor).toBe(91200);
  });

  it('the margin under the price stands only for a price in the company currency, the one the cost is in', async () => {
    renderAt('/items/aare');
    expect((await screen.findByTestId('item-margin')).textContent).toContain('38.4%');
    cleanup();
    renderAt('/items/aare', { extra: { list_items: () => ok({ items: [{ ...LAMP, currency: 'EUR' }] }) } });
    await screen.findByDisplayValue('912.00');
    expect(screen.queryByTestId('item-margin')).toBeNull();
  });

  it('a company in EUR: the margin stands for a price in EUR, and goes when the form changes the currency', async () => {
    renderAt('/items/aare', { extra: { list_items: () => ok({ items: [{ ...LAMP, currency: 'EUR' }] }), get_company_profile: () => ok({ profile: { baseCurrency: 'EUR' } }) } });
    expect((await screen.findByTestId('item-margin')).textContent).toContain('38.4%');
    await userEvent.click(screen.getByRole('combobox', { name: 'Währung' }));
    await userEvent.click(await screen.findByRole('option', { name: /CHF/ }));
    expect(screen.queryByTestId('item-margin')).toBeNull();
  });

  const summary = (line: Record<string, unknown>) => ({ item_sales_summary: () => ok({ period: { kind: 'all', from: null, to: '2026-12-31' }, lineCostTracked: true, costsVisible: true, items: [{ itemId: 'aare', quantityMilli: 1000, lines: 2, byCurrency: [{ currency: 'EUR', netMinor: 0, costedNetMinor: 0, costMinor: 4000, marginMinor: -4000, marginBp: null, uncostedLines: 0, ...line }] }] }) });
  it('more credited than sold: the margin stands in the money of the invoice, not as unknown', async () => {
    renderAt('/items/aare', { extra: summary({}) });
    expect(await screen.findByText('EUR -40.00')).toBeInTheDocument();
  });
  it('a line without a cost: what is left of the others is no margin of the item', async () => {
    renderAt('/items/aare', { extra: summary({ netMinor: 50000, uncostedLines: 1 }) });
    await screen.findByText(/500\.00/);
    expect(screen.queryByText(/-40\.00/)).toBeNull();
  });

  it('no currency known: neither the cost in the history nor the margin guesses CHF', async () => {
    const cost = { id: 'h1', at: '2026-07-16T09:00:00.000Z', changeSet: 'a', kind: 'changed', field: 'costPriceMinor', oldValue: 90000, newValue: 91200, actor: null, origin: null, proposedBy: null, reason: null, restorable: false };
    const extra = { get_company_profile: () => ({ status: 503, body: { ok: false, error: 'store_busy' } }) as RestResponse, item_history: () => ok({ entries: [cost], nextBefore: null, withheld: [] }) };
    renderAt('/items/aare', { extra });
    expect((await screen.findByText(/Einstandspreis:/)).textContent).toMatch(/Einstandspreis: 900\.00 → 912\.00/);
    expect(screen.queryByTestId('item-margin')).toBeNull();
    cleanup();
    // The engine names the company's, whatever the item is sold in.
    renderAt('/items/aare', { extra: { ...extra, item_history: () => ok({ entries: [{ ...cost, oldCurrency: 'CHF', newCurrency: 'CHF', currencyNow: 'CHF' }], nextBefore: null, withheld: [] }), list_items: () => ok({ items: [{ ...LAMP, currency: 'EUR' }] }), get_company_profile: () => ok({ profile: { baseCurrency: 'CHF' } }) } });
    await waitFor(async () => expect((await screen.findByText(/Einstandspreis:/)).textContent).toMatch(/CHF.900\.00 → CHF.912\.00/));
  });

  it('previous and next walk the list in its own order', async () => {
    renderAt('/items/aare');
    await screen.findByTestId('item-page');
    await userEvent.click(screen.getByRole('button', { name: 'Nächster Artikel' }));
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/items/aare_m'));
    await userEvent.click(await screen.findByRole('button', { name: 'Vorheriger Artikel' }));
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/items/aare'));
  });

  it.each([
    ['sorted by a head, every item in that order', async () => {
      const head = (): Promise<void> => userEvent.click(screen.getByRole('button', { name: /^Artikelnummer/ }));
      await head();
      await head();
    }, 'Muster-Stoffbuch', ['aare_m', 'aare', 'bsen']],
    ['as it opens, a folded variant after its parent', async (): Promise<void> => undefined, 'Beratung Senior', ['aare', 'aare_m', 'muster']],
  ] as const)('previous and next walk the list as it stood: %s', async (_, arrange, from, then) => {
    renderAt('/items');
    await screen.findByRole('table');
    await arrange();
    await userEvent.click(screen.getByText(from));
    for (const id of then) {
      await userEvent.click(await screen.findByRole('button', { name: 'Nächster Artikel' }));
      await waitFor(() => expect(screen.getByTestId('where').textContent).toBe(`/items/${id}`));
    }
    expect(screen.queryByRole('button', { name: 'Nächster Artikel' })?.hasAttribute('disabled') ?? true).toBe(true);
  });

  it('«Alle Artikel» (`items.page_walk`): previous and next leave the list out', async () => {
    renderAt('/items', { prefs: { 'items.page_walk': 'all' } });
    await screen.findByRole('table');
    const head = (): Promise<void> => userEvent.click(screen.getByRole('button', { name: /^Artikelnummer/ }));
    await head();
    await head();
    // The first one of the list as it is sorted now: only among all items something comes before it.
    await userEvent.click(screen.getByText('Muster-Stoffbuch'));
    await userEvent.click(await screen.findByRole('button', { name: 'Vorheriger Artikel' }));
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/items/aare_m'));
  });

  it('a draft reads Entwurf and Aktivieren makes it active with update_item', async () => {
    const calls = renderAt('/items/muster');
    await screen.findByTestId('item-page');
    expect(screen.getAllByText('Entwurf').length).toBeGreaterThan(0);
    await userEvent.click(screen.getByRole('button', { name: /Weitere Aktionen/ }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Aktivieren' }));
    await waitFor(() => expect(calls.find((c) => c.action === 'update_item')?.input).toMatchObject({ itemId: 'muster', patch: { status: 'active' } }));
  });

  it('an item never invoiced shows dashes, not zeros', async () => {
    renderAt('/items/bsen');
    const figs = await screen.findByTestId('item-figures');
    expect(figs).not.toHaveTextContent('0.00');
    expect(within(figs).getAllByText('-').length).toBe(3);
  });

  it('read only: the facts, no field and no menu', async () => {
    renderAt('/items/aare', { canManage: false });
    const page = await screen.findByTestId('item-page');
    expect(within(page).queryByRole('textbox')).toBeNull();
    expect(within(page).queryByRole('button', { name: /Weitere Aktionen/ })).toBeNull();
    expect(within(page).getByText('L-AARE')).toBeInTheDocument();
  });

  it('phone: one column, the side cards after the form', async () => {
    renderAt('/items/aare');
    const page = await screen.findByTestId('item-page');
    const cols = [...page.querySelectorAll('.item-col')];
    expect(cols.map((c) => c.classList.contains('item-col--side'))).toEqual([false, true]);
    const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'Items.css'), 'utf8');
    expect(css).toMatch(/@media \(max-width: 48rem\) \{\s*\.item-columns \{\s*grid-template-columns: minmax\(0, 1fr\);/);
  });

  it('a new item opens on its page and lands on its own page once saved', async () => {
    const calls = renderAt('/items/new', { extra: { create_item: () => ok({ item: { ...HOUR, id: 'neu' } }) } });
    await screen.findByTestId('item-page');
    await userEvent.type(screen.getByLabelText('Bezeichnung'), 'Lichtplanung pauschal');
    await userEvent.type(screen.getByLabelText('Verkaufspreis'), '2400');
    await userEvent.click(screen.getByRole('button', { name: 'Speichern' }));
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/items/neu'));
    expect(calls.find((c) => c.action === 'create_item')?.input).toMatchObject({ name: 'Lichtplanung pauschal', defaultUnitPriceMinor: 240000, status: 'active' });
  });
});
