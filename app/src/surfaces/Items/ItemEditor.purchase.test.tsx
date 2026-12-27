/**
 * D00 US-D00.14a (A13): «MWST-Code Einkauf» and «Aufwandkonto» in the Einkauf group of the item form. The pickers offer
 * only what the engine admits, both are sent, an empty one is sent as null, a stored value out of use stays visible,
 * and a refusal lands on its own field. Synthetic data only.
 */
import { describe, it, expect } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type Transport, type RestResponse } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { recordedOk } from '../../lib/test-support';
import { WorkspaceProvider } from '../../app/workspace';
import { ItemEditor } from './ItemEditor';
import type { Item } from './model';

const ACCOUNTS = [
  { id: 'a1170', number: '1170', name: 'Vorsteuer', type: 'asset' },
  { id: 'a1500', number: '1500', name: 'Maschinen', type: 'asset' },
  { id: 'a3200', number: '3200', name: 'Warenertrag', type: 'income' },
  { id: 'a4000', number: '4000', name: 'Materialaufwand', type: 'expense' },
  { id: 'a4400', number: '4400', name: 'Fremdleistungen', type: 'expense' },
];
const CODES = [
  { code: 'UST81', label: 'Umsatzsteuer 8.1%', rateBp: 810, kind: 'output' },
  { code: 'VST-M', label: 'Vorsteuer Material', rateBp: 810, kind: 'input' },
  { code: 'BEZUG', label: 'Bezugsteuer', rateBp: 810, kind: 'reverse_charge' },
  { code: 'IMPORT', label: 'Einfuhrsteuer', rateBp: 0, kind: 'import' }, // the customs document's, never an item's
];
const ITEM: Item = { id: 'i1', name: 'Leimholz', defaultUnitPriceMinor: 4500, currency: 'CHF', archived: false, expenseAccountId: 'a4400', purchaseTaxCode: 'VST-ALT' } as Item;

function renderEditor(mode: 'create' | 'edit', answer: () => Record<string, unknown>) {
  const calls: { action: string; input: Record<string, unknown> }[] = [];
  const transport: Transport = async (action, input) => {
    calls.push({ action, input });
    if (action === 'create_item' || action === 'update_item') {
      const body = answer();
      return { status: body.ok === false ? 400 : 200, body: body.ok === false ? body : recordedOk(body as { ok: true }) } as RestResponse;
    }
    return { status: 404, body: { ok: false, error: 'unknown_action' } } as RestResponse;
  };
  render(
    <MemoryRouter>
      <TillClientProvider client={new TillClient(transport)}>
        <I18nProvider>
          <WorkspaceProvider initialId="ws_test">
            <ItemEditor mode={mode} item={mode === 'edit' ? ITEM : undefined} workspaceId="ws_test" accounts={ACCOUNTS} vatCodes={CODES} categories={[]} baseCurrency="CHF" onClose={() => undefined} onSaved={() => undefined} />
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>
    </MemoryRouter>,
  );
  return calls;
}
const save = () => userEvent.click(screen.getByRole('button', { name: 'Speichern' }));
const sent = (calls: { action: string; input: Record<string, unknown> }[], action: string) => calls.find((c) => c.action === action)?.input;

describe('the purchase fields of an item (US-D00.14a)', () => {
  it('stand in the Einkauf group, offer only purchase codes and purchase accounts, and are sent', async () => {
    const calls = renderEditor('create', () => ({ ok: true, itemId: 'it_1' }));
    const dialog = await screen.findByRole('dialog');
    const group = dialog.querySelector('[data-form-group="purchase"]') as HTMLElement;
    await userEvent.click(within(group).getByRole('combobox', { name: 'MWST-Code Einkauf' }));
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['Keiner', 'Vorsteuer Material', 'Bezugsteuer']);
    await userEvent.click(screen.getByRole('option', { name: 'Vorsteuer Material' }));
    await userEvent.click(within(group).getByRole('combobox', { name: 'Aufwandkonto' }));
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['Keines', '1500 Maschinen', '4000 Materialaufwand', '4400 Fremdleistungen']);
    await userEvent.click(screen.getByRole('option', { name: '4400 Fremdleistungen' }));
    await userEvent.type(screen.getByLabelText('Bezeichnung'), 'Leimholz');
    await userEvent.type(screen.getByLabelText('Verkaufspreis'), '45');
    await save();
    await waitFor(() => expect(sent(calls, 'create_item')).toMatchObject({ purchaseTaxCode: 'VST-M', expenseAccountId: 'a4400', defaultTaxCode: null, revenueAccountId: null }));
  });

  it('are sent as null when left empty', async () => {
    const calls = renderEditor('create', () => ({ ok: true, itemId: 'it_1' }));
    await userEvent.type(await screen.findByLabelText('Bezeichnung'), 'Leimholz');
    await userEvent.type(screen.getByLabelText('Verkaufspreis'), '45');
    await save();
    await waitFor(() => expect(sent(calls, 'create_item')).toMatchObject({ purchaseTaxCode: null, expenseAccountId: null }));
  });

  it('show a stored code that is out of use, keep it on a save, and put a refusal on its own field', async () => {
    const calls = renderEditor('edit', () => ({ ok: false, error: 'tax_code_inactive', field: 'purchaseTaxCode', taxCode: 'VST-ALT' }));
    const code = await screen.findByRole('combobox', { name: 'MWST-Code Einkauf' });
    expect(code).toHaveTextContent('VST-ALT');
    expect(screen.getByRole('combobox', { name: 'Aufwandkonto' })).toHaveTextContent('4400 Fremdleistungen');
    await save();
    await waitFor(() => expect((sent(calls, 'update_item')?.patch as Record<string, unknown>).purchaseTaxCode).toBe('VST-ALT'));
    expect(await screen.findByText(/Wähle einen aktiven Code für Vorsteuer/)).toBeInTheDocument();
    expect(code).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('combobox', { name: 'MWST-Code' })).not.toHaveAttribute('aria-invalid', 'true');
  });
});
