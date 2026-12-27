/**
 * D243 R06, the Kassen tab: the list, a row's detail with archive, a new Kasse through the drawer, the transfer, the
 * Arbeitsanweisung, the padlock without cash.read. Synthetic data only ("Markt Bärenplatz").
 */
import { beforeEach, describe, it, expect } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../../lib/client-context';
import { TillClient, type Transport, type RestResponse } from '../../../lib/client';
import { I18nProvider } from '../../../i18n';
import { CapabilitiesContext, ALLOW_ALL, type Capabilities } from '../../../lib/capabilities';
import { recordedOk } from '../../../lib/test-support';
import { WorkspaceProvider } from '../../../app/workspace';
import { Kassen, parseMinor, type KasseDto } from './Kassen';
import { cells, filterBy, sortBy } from '../tableTestKit';

const kasse = (id: string, name: string, extra: Partial<KasseDto> = {}): KasseDto => ({
  id,
  implicit: false,
  name,
  kind: 'till',
  currency: 'CHF',
  ledgerAccountId: `acc_${id}`,
  ledgerAccountNumber: id === 'k1' ? '1000' : '1001',
  ledgerAccountName: id === 'k1' ? 'Kassenbestand' : name,
  costCenterId: null,
  floatMinor: 0,
  isDefault: id === 'k1',
  archived: false,
  ...extra,
});

const REGISTERS = [kasse('k1', 'Laden'), kasse('k2', 'Markt Bärenplatz', { floatMinor: 20000 })];

type Route = RestResponse | ((input: Record<string, unknown>) => RestResponse);
const okBody = (body: Record<string, unknown>): RestResponse => ({ status: 200, body: recordedOk({ ok: true, ...body }) });
const setting = (value: string) => okBody({ setting: { value } });

function renderTab(routes: Record<string, Route>, caps: Capabilities = ALLOW_ALL) {
  const calls: { action: string; input: Record<string, unknown> }[] = [];
  const transport: Transport = async (action, input) => {
    calls.push({ action, input });
    const route = routes[action];
    if (route === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof route === 'function' ? route(input) : route;
  };
  render(
    <MemoryRouter>
      <TillClientProvider client={new TillClient(transport)}>
        <I18nProvider>
          <WorkspaceProvider initialId="ws_test">
            <CapabilitiesContext.Provider value={caps}>
              <Kassen workspaceId="ws_test" />
            </CapabilitiesContext.Provider>
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>
    </MemoryRouter>,
  );
  return calls;
}

const base: Record<string, Route> = {
  list_cash_registers: okBody({ registers: REGISTERS }),
  settings_get: (input) => setting(input['key'] === 'cash.registers' ? 'several' : input['key'] === 'cash.foreign_currency' ? 'off' : 'none'),
};

describe('Kassen (R06)', () => {
  beforeEach(() => window.localStorage.clear());

  it('the shared list: the float sorts by value, the name filters, one currency stands in the head', async () => {
    renderTab({ ...base, list_cash_registers: okBody({ registers: [kasse('k1', 'Laden', { floatMinor: 100000 }), kasse('k2', 'Markt', { floatMinor: 9000 }), kasse('k3', 'Tresor', { floatMinor: 20000 })] }) });
    await screen.findByRole('rowheader', { name: 'Tresor' });
    expect(cells('float')).toEqual(["1'000.00", '90.00', '200.00']);
    await sortBy(/^Wechselgeld CHF/);
    const sorted = cells('float');
    expect(['90.00,200.00,1\'000.00', "1'000.00,200.00,90.00"]).toContain(sorted.join(','));
    await filterBy('Kasse', 'Tres');
    expect(cells('name')).toEqual(['Tresor']);
  });

  it('Kassen in two currencies: each figure says its own, and the Währung column stands', async () => {
    renderTab({ ...base, list_cash_registers: okBody({ registers: [kasse('k1', 'Laden', { floatMinor: 10000 }), kasse('k2', 'Grenze', { currency: 'EUR', floatMinor: 5000 })] }) });
    await screen.findByRole('rowheader', { name: 'Grenze' });
    expect(cells('float')).toEqual(['CHF 100.00', 'EUR 50.00']);
    expect(cells('currency')).toEqual(['CHF', 'EUR']);
  });

  it('lists the Kassen with kind, account and float; the default is marked', async () => {
    renderTab(base);
    expect(await screen.findByRole('rowheader', { name: 'Laden · Standard' })).toBeInTheDocument();
    expect(screen.getByRole('rowheader', { name: 'Markt Bärenplatz' })).toBeInTheDocument();
    expect(screen.getByText('1001 Markt Bärenplatz')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Kasse hinzufügen' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Geld verschieben' })).toBeInTheDocument();
  });

  it('a row opens its detail; archive sends archive_cash_register and shows the engine refusal', async () => {
    const calls = renderTab({ ...base, archive_cash_register: { status: 422, body: { ok: false, error: 'register_not_empty' } } });
    await userEvent.click(await screen.findByRole('rowheader', { name: 'Markt Bärenplatz' }));
    expect(screen.getByRole('dialog', { name: 'Markt Bärenplatz' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Archivieren' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('In dieser Kasse liegt noch Geld.');
    const sent = calls.find((c) => c.action === 'archive_cash_register');
    expect(sent?.input['registerId']).toBe('k2');
    expect(typeof sent?.input['idempotencyKey']).toBe('string');
  });

  it('a new Kasse: name, kind Tresor and float go to create_cash_register', async () => {
    const calls = renderTab({ ...base, create_cash_register: okBody({ registerId: 'k3', register: kasse('k3', 'Tresor') }) });
    await userEvent.click(await screen.findByRole('button', { name: 'Kasse hinzufügen' }));
    await userEvent.type(screen.getByLabelText('Name'), 'Tresor');
    await userEvent.click(screen.getByRole('combobox', { name: 'Art' }));
    await userEvent.click(screen.getByRole('option', { name: 'Tresor' }));
    await userEvent.type(screen.getByLabelText('Wechselgeld', { selector: ':not(th)' }), '150.50');
    await userEvent.click(screen.getByRole('button', { name: 'Speichern' }));
    await waitFor(() => expect(calls.some((c) => c.action === 'create_cash_register')).toBe(true));
    const sent = calls.find((c) => c.action === 'create_cash_register');
    expect(sent?.input).toMatchObject({ name: 'Tresor', kind: 'safe', floatMinor: 15050 });
    expect(sent?.input['currency']).toBeUndefined();
  });

  it('the transfer sends one transfer_cash between two Kassen in Rappen', async () => {
    const calls = renderTab({ ...base, transfer_cash: okBody({ entryId: 'je_1', warnings: [] }) });
    await userEvent.click(await screen.findByRole('button', { name: 'Geld verschieben' }));
    await userEvent.type(screen.getByLabelText('Betrag'), '300');
    await userEvent.click(screen.getByRole('button', { name: 'Verschieben' }));
    await waitFor(() => expect(calls.some((c) => c.action === 'transfer_cash')).toBe(true));
    expect(calls.find((c) => c.action === 'transfer_cash')?.input).toMatchObject({ fromRegisterId: 'k1', toRegisterId: 'k2', amountMinor: 30000 });
  });

  it('the Arbeitsanweisung shows the generated text, or the refusal while it is off', async () => {
    renderTab({ ...base, cash_procedure: { status: 422, body: { ok: false, error: 'module_disabled', setting: 'cash.procedure_doc' } } });
    await userEvent.click(await screen.findByRole('button', { name: 'Arbeitsanweisung' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('ausgeschaltet');
  });

  it('without cash.read: the padlock, and no read is sent', async () => {
    const caps: Capabilities = { ...ALLOW_ALL, can: (c: string) => c !== 'cash.read' };
    const calls = renderTab(base, caps);
    expect(await screen.findByText('Für die Kassen brauchst du das Recht, die Kasse zu sehen.')).toBeInTheDocument();
    expect(calls.some((c) => c.action === 'list_cash_registers')).toBe(false);
  });

  it('parseMinor reads Rappen exactly', () => {
    expect(parseMinor("1'234.5")).toBe(123450);
    expect(parseMinor('12.345')).toBeNull();
  });
});
