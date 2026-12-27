/** D342 point 7: a saved selection shows and ticks what the engine finds for it, and only when the person chooses it. */
import { describe, it, expect, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { installMemoryStorage } from '../../lib/test-support';
import CreditorPayments from './index';

const ok = (body: Record<string, unknown>): RestResponse => ({ status: 200, body: { ok: true, ...body } });
const bill = (billId: string, vendorId: string, vendorName: string, extra = {}) => ({
  billId, vendorId, vendorName, currency: 'CHF', vendorReference: null, hasCreditorProfile: true, creditorIban: 'CH9300762011623852957',
  creditorIbanMasked: '•••• 2957', isQrIban: false, referenceKind: 'free_text', referenceValid: true, batchable: true,
  alreadyBatchedInto: null, amountMinor: 10000, dueDate: '2099-01-01', runRefusal: null, ...extra,
});
const ITEMS = [
  bill('b1', 'v1', 'Seilerei Morgentau'),
  bill('b2', 'v2', 'Glasbläserei Abendrot'),
  bill('b3', 'v3', 'Korbflechterei Nebelhorn', { hasCreditorProfile: false, runRefusal: 'no_creditor_profile' }),
];
const view = (viewId: string, name: string, filters: Record<string, unknown>) => ({ viewId, entityKind: 'payable_item', name, shared: false, ownerActor: 'studio', filters, sort: [], columns: [], layout: 'table', isDefault: false });

function mount({ views = [view('sv1', 'Jeden Freitag', { dueWithinDays: 7 })], selection }: { views?: unknown[]; selection?: RestResponse } = {}) {
  const calls: { action: string; input: Record<string, unknown> }[] = [];
  const kept = [...views];
  const transport: Transport = async (action, input) => {
    calls.push({ action, input: input as Record<string, unknown> });
    if (action === 'list_payable') return ok({ items: ITEMS, total: 3, baseCurrency: 'CHF' });
    if (action === 'list_bank_accounts') return ok({ bankAccounts: [] });
    if (action === 'list_saved_views') return ok({ savedViews: kept });
    if (action === 'payable_selection') return selection ?? ok({ items: [{ billId: 'b1' }], left: [{ billId: 'b3', reason: 'no_creditor_profile' }] });
    if (action === 'create_saved_view') {
      const made = view('sv2', String(input.name), input.filters as Record<string, unknown>);
      kept.push(made);
      return ok({ savedView: made });
    }
    if (action === 'delete_saved_view') {
      kept.length = 0;
      return ok({});
    }
    return { status: 404, body: { ok: false, error: 'unknown_action' } };
  };
  render(
    <MemoryRouter>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_a">
          <TillClientProvider client={new TillClient(transport)}>
            <CreditorPayments />
          </TillClientProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </MemoryRouter>,
  );
  return { of: (action: string) => calls.filter((c) => c.action === action).map((c) => c.input) };
}
const choose = async (name: string) => {
  await userEvent.click(await screen.findByRole('combobox', { name: 'Auswahl' }));
  await userEvent.click(await screen.findByRole('option', { name }));
};

beforeEach(() => installMemoryStorage());

describe('the saved selection of a payment run', () => {
  it('ticks nothing on load; chosen, it shows what the rule finds and ticks what a run takes', async () => {
    const t = mount();
    await screen.findByText('Glasbläserei Abendrot');
    expect(t.of('payable_selection')).toHaveLength(0);
    for (const box of screen.getAllByRole('checkbox')) expect(box).not.toBeChecked();
    await choose('Jeden Freitag');
    await waitFor(() => expect(screen.queryByText('Glasbläserei Abendrot')).toBeNull());
    expect(t.of('payable_selection')[0]).toMatchObject({ savedViewId: 'sv1' });
    expect(screen.getByRole('checkbox', { name: /Seilerei Morgentau/ })).toBeChecked();
    // Found by the rule and refused by the run: it stays in sight with its reason, unticked.
    expect(screen.getByRole('checkbox', { name: /Korbflechterei Nebelhorn/ })).not.toBeChecked();
    // Away from the rule the whole list is back.
    await choose('Keine');
    expect(await screen.findByText('Glasbläserei Abendrot')).toBeInTheDocument();
  });

  it('saves what the filter says, by name, and ticks nothing by it', async () => {
    const t = mount({ views: [] });
    await screen.findByText('Seilerei Morgentau');
    expect(screen.queryByRole('button', { name: 'Auswahl speichern' })).toBeNull();
    await userEvent.type(screen.getByRole('searchbox', { name: 'Zahlungen suchen' }), 'Morgentau');
    await userEvent.click(screen.getByRole('button', { name: 'Auswahl speichern' }));
    await userEvent.type(screen.getByRole('textbox', { name: 'Name der Auswahl' }), 'Seile{Enter}');
    await waitFor(() => expect(t.of('create_saved_view')).toHaveLength(1));
    expect(t.of('create_saved_view')[0]).toMatchObject({ entityKind: 'payable_item', name: 'Seile', filters: { q: 'Morgentau' } });
    expect(await screen.findByRole('combobox', { name: 'Auswahl' })).toHaveTextContent('Seile');
    await waitFor(() => expect(t.of('payable_selection')).toHaveLength(1));
    expect(screen.getByRole('checkbox', { name: /Seilerei Morgentau/ })).not.toBeChecked();
    await userEvent.click(screen.getByRole('button', { name: 'Auswahl löschen' }));
    await waitFor(() => expect(screen.queryByRole('combobox', { name: 'Auswahl' })).toBeNull());
  });

  it('a rule the engine refuses is said, and ticks nothing', async () => {
    mount({ selection: { status: 400, body: { ok: false, error: 'invalid_input', field: 'dueWithinDay' } } });
    await screen.findByText('Glasbläserei Abendrot');
    await choose('Jeden Freitag');
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    for (const box of screen.getAllByRole('checkbox')) expect(box).not.toBeChecked();
  });

  it('a column filter set while the name is typed: nothing is saved, and never an empty rule', async () => {
    const t = mount({ views: [] });
    await screen.findByText('Seilerei Morgentau');
    const search = screen.getByRole('searchbox', { name: 'Zahlungen suchen' });
    await userEvent.type(search, 'e');
    await userEvent.click(screen.getByRole('button', { name: 'Auswahl speichern' }));
    await userEvent.type(screen.getByRole('textbox', { name: 'Name der Auswahl' }), 'Freitag');
    await userEvent.click(screen.getByRole('button', { name: 'Filter Betrag' }));
    await userEvent.type(within(screen.getByRole('group', { name: 'Filter Betrag' })).getByRole('textbox'), '>50{Enter}');
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Name der Auswahl' })).toBeNull());
    expect(screen.queryByRole('button', { name: 'Auswahl speichern' })).toBeNull();
    // Without it the field is back with its word; the page's own filter emptied meanwhile leaves nothing to save.
    await userEvent.click(screen.getByRole('button', { name: /^Alle 1 Filter löschen/ }));
    const name = await screen.findByRole('textbox', { name: 'Name der Auswahl' });
    expect(name).toHaveValue('Freitag');
    await userEvent.clear(search);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Speichern' })).toBeDisabled());
    await userEvent.type(name, '{Enter}');
    expect(t.of('create_saved_view')).toHaveLength(0);
  });
});
