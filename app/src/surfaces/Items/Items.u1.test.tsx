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
import { render, screen, within, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { PrefsProvider } from '../../lib/prefs';
import { CapabilitiesContext, ALLOW_ALL } from '../../lib/capabilities';
import { seededPrefs } from './testPrefs';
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

function renderAt(path: string, opts: { prefs?: Record<string, string | string[]>; canManage?: boolean; extra?: Record<string, Handler> } = {}) {
  const calls: { action: string; input: Record<string, unknown> }[] = [];
  const client = new TillClient(transport(calls, opts.extra));
  render(
    <TillClientProvider client={client}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_feldmann">
          <CapabilitiesContext.Provider value={{ ...ALLOW_ALL, can: (c: string) => opts.canManage !== false || c !== 'manage_master_data' }}>
            <MemoryRouter initialEntries={[path]}>
              <PrefsProvider store={seededPrefs(opts.prefs ?? {})}>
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
    const calls = renderAt('/items');
    const table = await screen.findByRole('table');
    expect(within(table).getByRole('columnheader', { name: 'Artikelnummer' })).toBeInTheDocument();
    expect(within(table).getByRole('columnheader', { name: 'Preis' })).toBeInTheDocument();
    expect(within(table).queryByRole('columnheader', { name: 'Umsatz netto' })).toBeNull();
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

  it('the figure columns come from item_sales_summary for the person period, a sort goes to the engine', async () => {
    const calls = renderAt('/items', { prefs: { 'items.list_columns': ['turnover', 'price'], 'items.list_sort': 'price_desc', 'items.stats_period': 'all' } });
    const table = await screen.findByRole('table');
    expect(within(table).getByRole('columnheader', { name: 'Umsatz netto' })).toBeInTheDocument();
    await waitFor(() => expect(within(table).getByText(/26.?640\.00/)).toBeInTheDocument());
    expect(calls.find((c) => c.action === 'item_sales_summary')?.input).toMatchObject({ period: 'all' });
    expect(calls.find((c) => c.action === 'list_items')?.input).toMatchObject({ sort: 'price_desc' });
  });

  it('the filter chip finds the items that would invoice without VAT', async () => {
    const calls = renderAt('/items');
    await screen.findByRole('table');
    await userEvent.click(screen.getByRole('button', { name: 'Filter hinzufügen' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Fehlt: ohne MWST-Code' }));
    await waitFor(() => expect(calls.some((c) => c.action === 'list_items' && c.input.missing === 'tax_code')).toBe(true));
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
    expect(within(bar).getByText('2 gewählt')).toBeInTheDocument();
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
    await userEvent.click(within(screen.getByRole('toolbar', { name: 'Auswahl' })).getByRole('button', { name: /Bearbeiten/ }));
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

  it('the import icon previews a file and applies the new and changed rows by preview id (D00 S6)', async () => {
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
    await userEvent.click(screen.getByRole('button', { name: /Importieren/ }));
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
    for (const label of ['Artikel öffnen', 'Artikel sortieren nach', 'Varianten in der Liste', 'Marge zeigen als', 'Zahlen für', 'Spalten']) {
      expect(within(panel).getByText(label)).toBeInTheDocument();
    }
    expect(within(panel).getByRole('button', { name: /Zurück auf Standard/ })).toBeInTheDocument();
    expect(within(panel).getByRole('link', { name: /Formular anpassen/ })).toHaveAttribute('href', '/forms');
    expect(within(panel).getByRole('link', { name: /Einstellungen/ })).toHaveAttribute('href', '/my-settings?area=items');
    await userEvent.click(within(panel).getByRole('button', { name: 'Umsatz' }));
    expect(await screen.findByRole('columnheader', { name: 'Umsatz netto' })).toBeInTheDocument();
  });

  it('read only: no selection, no create, the mark says so; the row still opens the page to read', async () => {
    renderAt('/items', { canManage: false });
    await screen.findByRole('table');
    expect(screen.getByText('Nur lesen')).toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: 'Beratung Senior wählen' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Neuer Artikel' })).toBeNull();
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
    expect(within(right).getByText('02.03.2026')).toBeInTheDocument();
    expect(within(left).getByTestId('item-margin')).toHaveTextContent('38.4%');
    // No save bar until something changes.
    expect(screen.queryByRole('region', { name: 'Ungespeichert' })).toBeNull();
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

  it('previous and next walk the list in its own order', async () => {
    renderAt('/items/aare');
    await screen.findByTestId('item-page');
    await userEvent.click(screen.getByRole('button', { name: 'Nächster Artikel' }));
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/items/aare_m'));
    await userEvent.click(await screen.findByRole('button', { name: 'Vorheriger Artikel' }));
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/items/aare'));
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
