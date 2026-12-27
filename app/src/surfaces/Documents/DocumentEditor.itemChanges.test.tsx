/**
 * D00 US-D00.54 in the invoice editor: «Stammdaten geändert» names STORED lines by their id. Whatever the person did to
 * the lines since the last save, a taken price lands on the line the engine named, or nowhere.
 * Found by the critic of `ui-fix-proofs-c` (22.12.2026): remove line 1, take, and every price moved up one line.
 *
 * Synthetic data only.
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

// A draft opens in the page since D311; this suite holds the classic editor, which stays a choice (`documents.editor_layout`).
vi.mock('./editorLayout', async (load) => ({ ...(await load<typeof import('./editorLayout')>()), useEditorLayout: () => 'classic' }));

type Handler = (input: Record<string, unknown>) => RestResponse | Promise<RestResponse>;
const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });
const STAMP = '2026-11-20T08:30:00.000Z';
const line = (id: string, name: string, unitPriceMinor: number) => ({
  id, itemId: `item_${name}`, description: name, quantityMilli: 1000, unitPriceMinor, taxCode: 'UST81', filledFromItemAt: STAMP, filledPriceMinor: unitPriceMinor,
});
const DRAFT = {
  document: { id: 'doc_1', type: 'invoice', status: 'draft', contactId: 'ct_1', currency: 'CHF', notes: '', dueDate: null, totalMinor: 0, sourceDocumentId: null },
  lines: [line('l1', 'A', 10000), line('l2', 'B', 12000), line('l3', 'C', 5000)],
  history: [],
};
const CHANGES = [
  { lineId: 'l2', position: 2, field: 'unitPriceMinor', from: 12000, to: 13000, blocked: null },
  { lineId: 'l3', position: 3, field: 'unitPriceMinor', from: 5000, to: 5500, blocked: null },
];
const APPLIED = CHANGES.map(({ lineId, position, field, from, to }) => ({ lineId, position, field, from, to }));

function renderEditor(apply: Handler) {
  const canned: Record<string, RestResponse | Handler> = {
    list_contacts: ok({ contacts: [{ id: 'ct_1', name: 'Gärtnerei Lindenhof' }] }),
    vat_codes: ok({ taxCodes: [{ code: 'UST81', kind: 'output', rateBp: 810, formLine: '303', label: 'Normalsatz 8.1%', active: true }] }),
    list_items: ok({ items: ['A', 'B', 'C'].map((n) => ({ id: `item_${n}`, name: n, sku: n, defaultUnitPriceMinor: 1, defaultTaxCode: 'UST81' })) }),
    get_document: ok(DRAFT),
    document_item_changes: ok({ version: 'v1', mode: 'hint', apply: 'manual', changes: CHANGES }),
    document_item_changes_apply: apply,
  };
  const transport: Transport = async (action, input) => {
    const entry = canned[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input) : entry;
  };
  render(
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <MemoryRouter initialEntries={['/documents/doc_1']}>
            <Routes>
              <Route path="/documents/*" element={<DocumentsSurface />} />
            </Routes>
          </MemoryRouter>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
}

/** The price fields only: the badge names prices in its label too. */
const priceFields = () => screen.getAllByLabelText(/^Einzelpreis /).filter((el): el is HTMLInputElement => el instanceof HTMLInputElement);
const prices = () => priceFields().map((el) => el.value);

describe('a taken item change lands on the line the engine named', () => {
  it('on an untouched draft: positions 2 and 3', async () => {
    renderEditor(() => ok({ applied: APPLIED, version: 'v2' }));
    await userEvent.click(await screen.findByRole('button', { name: /übernehmen/i }));
    await waitFor(() => expect(prices()).toEqual(['100.00', '130.00', '55.00']));
  });

  it('an answer that names no line of this draft, or none at all, lands nowhere', async () => {
    const applied = [{ ...APPLIED[0], lineId: 'other' }, { position: 3, field: 'unitPriceMinor', from: 5000, to: 5500 }];
    renderEditor(() => ok({ applied, version: 'v2' }));
    await userEvent.click(await screen.findByRole('button', { name: /übernehmen/i }));
    await waitFor(() => expect(screen.getByRole('button', { name: /speichern/i })).toBeEnabled());
    expect(prices()).toEqual(['100.00', '120.00', '50.00']);
  });

  it('a removed line is an unsaved edit: nothing is offered until the draft is saved', async () => {
    const apply = vi.fn<Handler>(() => ok({ applied: APPLIED, version: 'v2' }));
    renderEditor(apply);
    await screen.findByRole('button', { name: /übernehmen/i });
    await userEvent.click(screen.getByRole('button', { name: /Position 1 .*entfernen|entfernen.*1/i }));
    expect(prices()).toEqual(['120.00', '50.00']);
    expect(screen.queryByRole('button', { name: /übernehmen/i })).toBeNull();
    expect(apply).not.toHaveBeenCalled();
  });

  it('a line removed and a price typed while the answer is out: the rest lands right, the typed price stays', async () => {
    let answer: (r: RestResponse) => void = () => undefined;
    renderEditor(() => new Promise<RestResponse>((resolve) => { answer = resolve; }));
    await userEvent.click(await screen.findByRole('button', { name: /übernehmen/i }));
    await userEvent.click(screen.getByRole('button', { name: /Position 1 .*entfernen|entfernen.*1/i }));
    const typed = priceFields()[1];
    await userEvent.clear(typed);
    await userEvent.type(typed, '99.00');
    answer(ok({ applied: APPLIED, version: 'v2' }));
    await waitFor(() => expect(prices()).toEqual(['130.00', '99.00']));
  });

  it('another article picked on a line while the answer is out: the answer about the old one does not land there', async () => {
    let answer: (r: RestResponse) => void = () => undefined;
    renderEditor(() => new Promise<RestResponse>((resolve) => { answer = resolve; }));
    await userEvent.click(await screen.findByRole('button', { name: /übernehmen/i }));
    const field = screen.getByRole('combobox', { name: 'Bezeichnung 2' });
    await userEvent.clear(field);
    await userEvent.type(field, 'A');
    await userEvent.click(await screen.findByRole('option', { name: /^A/ }));
    answer(ok({ applied: APPLIED, version: 'v2' }));
    await waitFor(() => expect(prices()).toEqual(['100.00', '120.00', '55.00']));
  });
});
