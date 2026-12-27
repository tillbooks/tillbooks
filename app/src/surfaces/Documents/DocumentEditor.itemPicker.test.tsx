/**
 * D00 S1 (US-D00.7, US-D00.8): the shared item picker in the invoice editor.
 *
 *  - The editor sends `itemId` and `filledFromItemAt` back on EVERY save (or the engine's currency-patch
 *    refusal could never fire): asserted on the wire of `update_document`.
 *  - Picking an item fills the line ONCE through the engine: the save carries `fillFromItem: true` and only
 *    the item, the quantity and the line's own date, and the line then shows the ENGINE's price, code, text
 *    and stamp (the picker prices nothing).
 *  - A line whose code is empty while its item has one carries the warn icon, its words on hover.
 *  - On an empty catalog the picker offers "Artikel anlegen" in place.
 *  - Without a readable catalog the field is the plain text field it was.
 *
 * Synthetic data only (Atelier Feldmann GmbH). The accounts are the pinned A01 `list_accounts` recording.
 */
import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import DocumentsSurface from './index';
import { matchItems, pickableItems } from './ItemPicker';
import listAccountsFixture from '../Accounts/list-accounts.fixture.json';

// A draft opens in the page since D311; this suite holds the classic editor, which stays a choice (`documents.editor_layout`).
vi.mock('./editorLayout', async (load) => ({ ...(await load<typeof import('./editorLayout')>()), useEditorLayout: () => 'classic' }));

type CannedHandler = (input: Record<string, unknown>) => RestResponse;
type Canned = Record<string, RestResponse | CannedHandler>;

function fakeTransport(canned: Canned): Transport {
  return async (action, input) => {
    const entry = canned[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input) : entry;
  };
}

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });

const TAX_CODES = [{ code: 'UST81', kind: 'output', rateBp: 810, formLine: '303', label: 'Normalsatz 8.1%', active: true }];
const ITEMS = [
  { id: 'item_plan', name: 'Gartenplanung', sku: 'GP-100', defaultUnitPriceMinor: 12000, defaultTaxCode: 'UST81' },
  { id: 'item_erde', name: 'Pflanzerde', sku: 'PE-20', defaultUnitPriceMinor: 5000, defaultTaxCode: null },
  { id: 'item_alt', name: 'Gartenbank alt', sku: 'GB-1', defaultUnitPriceMinor: 1, defaultTaxCode: 'UST81', archived: true },
];
const STAMP = '2026-11-20T08:30:00.000Z';

const draft = (lines: Record<string, unknown>[]) => ({
  document: { id: 'doc_1', type: 'invoice', status: 'draft', contactId: 'ct_1', currency: 'CHF', notes: '', dueDate: null, totalMinor: 0, sourceDocumentId: null },
  lines,
  history: [],
});

function renderEditor(canned: Canned, path: string) {
  const client = new TillClient(fakeTransport(canned));
  return render(
    <TillClientProvider client={client}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <MemoryRouter initialEntries={[path]}>
            <Routes>
              <Route path="/documents/*" element={<DocumentsSurface />} />
            </Routes>
          </MemoryRouter>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
}

const base = (): Canned => ({
  list_contacts: ok({ contacts: [{ id: 'ct_1', name: 'Gärtnerei Lindenhof' }] }),
  vat_codes: ok({ taxCodes: TAX_CODES }),
  list_items: ok({ items: ITEMS }),
  vat_preview: ok({ kind: 'output', netMinor: 9000, taxMinor: 729, grossMinor: 9729, rateBp: 810, deductible: false, formLine: '303', trace: { taxCode: 'UST81', taxBaseMinor: 9000, taxAmountMinor: 729 } }),
});

describe('the item picker model', () => {
  it('searches name and Artikelnummer, never offers an archived, draft or unsold item', () => {
    const pickable = pickableItems([...ITEMS, { id: 'd', name: 'Gartenentwurf', status: 'draft' }, { id: 'u', name: 'Gartenschlauch', isSold: false }]);
    expect(pickable.map((i) => i.id)).toEqual(['item_plan', 'item_erde']);
    expect(matchItems(pickable, 'garten').map((i) => i.id)).toEqual(['item_plan']);
    expect(matchItems(pickable, 'pe-2').map((i) => i.id)).toEqual(['item_erde']);
    expect(matchItems(pickable, '  ')).toEqual([]);
  });
});

describe('DocumentEditor, the shared item picker (D00 S1)', () => {
  it('sends itemId and filledFromItemAt back on every save', async () => {
    const update = vi.fn<CannedHandler>(() => ok({ ...draft([]), lines: [] }));
    renderEditor(
      {
        ...base(),
        get_document: ok(draft([{ itemId: 'item_plan', description: 'Gartenplanung', quantityMilli: 1000, unitPriceMinor: 9000, taxCode: 'UST81', filledFromItemAt: STAMP }])),
        update_document: update,
      },
      '/documents/doc_1',
    );
    await userEvent.type(await screen.findByLabelText('Notiz'), 'x');
    await userEvent.click(screen.getByRole('button', { name: 'Entwurf speichern' }));
    await waitFor(() => expect(update).toHaveBeenCalledOnce());
    const sent = update.mock.calls[0][0] as { patch: { lines: Record<string, unknown>[] } };
    expect(sent.patch.lines[0]).toMatchObject({ itemId: 'item_plan', filledFromItemAt: STAMP, unitPriceMinor: 9000, taxCode: 'UST81' });
    expect(sent.patch.lines[0]).not.toHaveProperty('fillFromItem');

    // A second save sends the stamp again.
    await userEvent.type(screen.getByLabelText('Notiz'), 'y');
    await userEvent.click(screen.getByRole('button', { name: 'Entwurf speichern' }));
    await waitFor(() => expect(update).toHaveBeenCalledTimes(2));
    expect((update.mock.calls[1][0] as { patch: { lines: Record<string, unknown>[] } }).patch.lines[0].filledFromItemAt).toBe(STAMP);
  });

  it('an article picked on a stored line keeps the line and what it bills: the id goes with the fill', async () => {
    const update = vi.fn<CannedHandler>(() => ok(draft([{ id: 'dl_a', itemId: 'item_plan', description: 'Gartenplanung', quantityMilli: 2000, unitPriceMinor: 9000, taxCode: 'UST81', filledFromItemAt: STAMP }])));
    renderEditor(
      { ...base(), get_document: ok(draft([{ id: 'dl_a', description: 'alt', quantityMilli: 2000, unitPriceMinor: 100, taxCode: 'UST81' }])), update_document: update },
      '/documents/doc_1',
    );
    const field = await screen.findByRole('combobox', { name: 'Bezeichnung 1' });
    await userEvent.clear(field);
    await userEvent.type(field, 'GP-1');
    await userEvent.click(await screen.findByRole('option', { name: /Gartenplanung/ }));
    await waitFor(() => expect(update).toHaveBeenCalledOnce());
    const lines = (i: number) => (update.mock.calls[i][0] as { patch: { lines: Record<string, unknown>[] } }).patch.lines;
    expect(lines(0)).toEqual([{ id: 'dl_a', itemId: 'item_plan', quantityMilli: 2000, fillFromItem: true }]);
  });

  it('a pick fills the line once through the engine and shows the engine\'s figures', async () => {
    const update = vi.fn<CannedHandler>(() =>
      ok(draft([{ itemId: 'item_plan', description: 'Gartenplanung', quantityMilli: 2000, unitPriceMinor: 9000, taxCode: 'UST81', filledFromItemAt: STAMP }])),
    );
    renderEditor(
      { ...base(), get_document: ok(draft([{ description: 'alt', quantityMilli: 2000, unitPriceMinor: 100, taxCode: 'UST81' }])), update_document: update },
      '/documents/doc_1',
    );
    const field = await screen.findByRole('combobox', { name: 'Bezeichnung 1' });
    await userEvent.clear(field);
    await userEvent.type(field, 'GP-1');
    const option = await screen.findByRole('option', { name: /Gartenplanung/ });
    expect(screen.queryByRole('option', { name: /Gartenbank alt/ })).not.toBeInTheDocument();
    await userEvent.click(option);

    await waitFor(() => expect(update).toHaveBeenCalledOnce());
    const sent = update.mock.calls[0][0] as { patch: { lines: Record<string, unknown>[] } };
    expect(sent.patch.lines).toEqual([{ id: null, itemId: 'item_plan', quantityMilli: 2000, fillFromItem: true }]);
    await waitFor(() => expect(screen.getByLabelText('Einzelpreis 1')).toHaveValue('90.00'));
    expect(screen.getByRole('combobox', { name: 'Bezeichnung 1' })).toHaveValue('Gartenplanung');

    // The next save is an ordinary one: the stamp goes back, the flag does not.
    await userEvent.type(screen.getByLabelText('Notiz'), 'x');
    await userEvent.click(screen.getByRole('button', { name: 'Entwurf speichern' }));
    await waitFor(() => expect(update).toHaveBeenCalledTimes(2));
    const second = (update.mock.calls[1][0] as { patch: { lines: Record<string, unknown>[] } }).patch.lines[0];
    expect(second).toMatchObject({ itemId: 'item_plan', filledFromItemAt: STAMP, unitPriceMinor: 9000 });
    expect(second).not.toHaveProperty('fillFromItem');
  });

  it('a price of 0 from the item shows 0.00, an open price stays empty (S1 follow-up, advisory 8)', async () => {
    const update = vi.fn<CannedHandler>(() =>
      ok(draft([{ itemId: 'item_plan', description: 'Gartenplanung', quantityMilli: 1000, unitPriceMinor: 0, taxCode: 'UST81', filledFromItemAt: STAMP }])),
    );
    renderEditor(
      { ...base(), get_document: ok(draft([{ description: 'alt', quantityMilli: 1000, unitPriceMinor: 0, priceOpen: true, taxCode: 'UST81' }])), update_document: update },
      '/documents/doc_1',
    );
    await waitFor(() => expect(screen.getByLabelText('Einzelpreis 1')).toHaveValue(''));
    const field = await screen.findByRole('combobox', { name: 'Bezeichnung 1' });
    await userEvent.clear(field);
    await userEvent.type(field, 'GP-1');
    await userEvent.click(await screen.findByRole('option', { name: /Gartenplanung/ }));
    await waitFor(() => expect(update).toHaveBeenCalledOnce());
    await waitFor(() => expect(screen.getByLabelText('Einzelpreis 1')).toHaveValue('0.00'));
  });

  it('a refused pick names the engine\'s reason and leaves the line typed, without the item', async () => {
    const update = vi.fn<CannedHandler>(() => ({ status: 422, body: { ok: false, error: 'tax_code_required', position: 1 } }));
    renderEditor({ ...base(), get_document: ok(draft([{ description: 'alt', quantityMilli: 1000, unitPriceMinor: 100, taxCode: 'UST81' }])), update_document: update }, '/documents/doc_1');
    const field = await screen.findByRole('combobox', { name: 'Bezeichnung 1' });
    await userEvent.clear(field);
    await userEvent.type(field, 'Pflanz');
    await userEvent.click(await screen.findByRole('option', { name: /Pflanzerde/ }));
    await waitFor(() => expect(update).toHaveBeenCalledOnce());
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Bezeichnung 1' })).not.toBeDisabled();
  });

  it('marks a line without a code whose item has one: a warn icon, its words on hover', async () => {
    renderEditor(
      { ...base(), get_document: ok(draft([{ itemId: 'item_plan', description: 'Gartenplanung', quantityMilli: 1000, unitPriceMinor: 9000, taxCode: null, filledFromItemAt: STAMP }])) },
      '/documents/doc_1',
    );
    const warn = await screen.findByRole('img', { name: 'MWST-Code fehlt' });
    await userEvent.hover(warn);
    expect(await screen.findByText('Der Artikel hat den MWST-Code UST81, diese Position keinen.')).toBeInTheDocument();
  });

  it('an empty catalog offers "Artikel anlegen" in place', async () => {
    renderEditor({ ...base(), list_items: ok({ items: [] }), list_accounts: ok({ accounts: listAccountsFixture.accounts }), item_categories_list: ok({ categories: [] }), forms_get: { status: 404, body: { ok: false, error: 'unknown_action' } } }, '/documents/new');
    await userEvent.click(await screen.findByRole('combobox', { name: 'Bezeichnung 1' }));
    await userEvent.click(await screen.findByRole('option', { name: 'Artikel anlegen' }));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
  });

  it('without a readable catalog the description is the plain text field', async () => {
    const canned = base();
    delete canned.list_items;
    renderEditor(canned, '/documents/new');
    const field = await screen.findByLabelText('Bezeichnung 1');
    expect(field).not.toHaveAttribute('role', 'combobox');
  });
});
