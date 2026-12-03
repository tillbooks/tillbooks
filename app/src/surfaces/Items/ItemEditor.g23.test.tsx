/**
 * G23 (D230): the Artikel editor reads the `item` form layout. A group the workspace hides is left out, a field
 * it requires is marked and blocks Speichern while empty (no create_item), a new item starts with the form's
 * prefill, and a hidden group's values are still sent. Synthetic data only.
 */
import { describe, it, expect } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type Transport, type RestResponse } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { recordedOk } from '../../lib/test-support';
import { WorkspaceProvider } from '../../app/workspace';
import { ItemEditor } from './ItemEditor';

const L = (de: string, en: string) => ({ 'de-CH': de, en });
const group = (key: string, de: string, fields: { key: string; requiredBy?: 'form' | 'workspace' | null; prefill?: string | null }[], hiddenBy: 'workspace' | null = null) => ({
  key,
  label: L(de, de),
  hiddenBy,
  personMayHide: hiddenBy === null && !fields.some((f) => f.requiredBy !== undefined && f.requiredBy !== null),
  fields: fields.map((f) => ({ key: f.key, requiredBy: f.requiredBy ?? null, prefill: f.prefill ?? null })),
});
const FORM = {
  groups: [
    group('basics', 'Grunddaten', [{ key: 'name', requiredBy: 'form' }, { key: 'sku', requiredBy: 'workspace' }, { key: 'kind', prefill: 'service' }, { key: 'status' }]),
    group('category', 'Kategorie', [{ key: 'category' }]),
    group('texts', 'Texte', [{ key: 'description' }]),
    group('sales', 'Verkauf', [{ key: 'sales_price', requiredBy: 'form' }, { key: 'currency' }, { key: 'unit', prefill: 'hour' }, { key: 'tax_code' }, { key: 'revenue_account' }]),
    group('purchase', 'Einkauf', [{ key: 'cost_price' }]),
    group('stock', 'Lager', [{ key: 'track_stock' }, { key: 'reorder_point' }], 'workspace'),
  ],
};

function renderEditor(onCall: (action: string, input: Record<string, unknown>) => void) {
  const transport: Transport = async (action, input) => {
    onCall(action, input);
    if (action === 'forms_get') return { status: 200, body: recordedOk({ ok: true, form: FORM }) } as RestResponse;
    if (action === 'create_item') return { status: 200, body: recordedOk({ ok: true, itemId: 'it_1' }) } as RestResponse;
    return { status: 404, body: { ok: false, error: 'unknown_action' } } as RestResponse;
  };
  render(
    <MemoryRouter>
      <TillClientProvider client={new TillClient(transport)}>
        <I18nProvider>
          <WorkspaceProvider initialId="ws_test">
            <ItemEditor mode="create" workspaceId="ws_test" accounts={[]} vatCodes={[]} categories={[]} baseCurrency="CHF" onClose={() => undefined} onSaved={() => undefined} />
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>
    </MemoryRouter>,
  );
}

describe('ItemEditor reads the item form (G23)', () => {
  it('leaves the hidden group out, marks and enforces the required field, prefills kind and unit', async () => {
    const calls: { action: string; input: Record<string, unknown> }[] = [];
    renderEditor((action, input) => calls.push({ action, input }));
    const dialog = await screen.findByRole('dialog');
    expect(await screen.findByLabelText('Artikelnummer *')).toBeInTheDocument();
    await waitFor(() => expect(dialog.querySelector('[data-form-group="stock"]')).toBeNull());
    expect(dialog.querySelector('[data-form-group="basics"]')).not.toBeNull();
    // The prefill: a new item starts as a service, in hours.
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Art' })).toHaveTextContent('Dienstleistung'));
    expect(screen.getByRole('combobox', { name: 'Einheit' })).toHaveTextContent('Stunde');
    await userEvent.type(screen.getByLabelText('Bezeichnung'), 'Beratung');
    await userEvent.type(screen.getByLabelText('Verkaufspreis'), '120');
    await userEvent.click(screen.getByRole('button', { name: 'Speichern' }));
    expect(await screen.findByText('Pflichtfeld in diesem Formular')).toBeInTheDocument();
    expect(calls.some((c) => c.action === 'create_item')).toBe(false);
    // Filled, it saves, and the hidden stock group's value is still sent (not emptied).
    await userEvent.type(screen.getByLabelText('Artikelnummer *'), 'B-1');
    await userEvent.click(screen.getByRole('button', { name: 'Speichern' }));
    await waitFor(() => expect(calls.some((c) => c.action === 'create_item')).toBe(true));
    const sent = calls.find((c) => c.action === 'create_item')?.input as Record<string, unknown>;
    expect(sent).toMatchObject({ sku: 'B-1', kind: 'service', unit: 'hour', trackStock: false });
  });
});
