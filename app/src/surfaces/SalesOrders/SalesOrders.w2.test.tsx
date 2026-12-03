/**
 * D03 W2 (D235): the Aufträge list and the Auftragsbestätigung in layout A. The engine's filters go to
 * `sales_order_list` (US-D03.32), the optional columns follow `sales_orders.columns`, the export asks the list as a
 * semicolon CSV, and the order row renders and sends the Auftragsbestätigung through icon buttons (US-D03.30).
 * Copy assertions go through the catalogue. Synthetic data only.
 */
import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { CapabilitiesProvider } from '../../lib/CapabilitiesProvider';
import { PrefsProvider, PrefsStore } from '../../lib/prefs';
import SalesOrders from './index';
import { orderListColumns } from './SalesOrders';
import de from './messages.de-CH.json';

type Handler = (input: Record<string, unknown>) => RestResponse;
type Canned = Record<string, RestResponse | Handler>;
const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });

function mount(canned: Canned, asked: Array<{ action: string; input: Record<string, unknown> }>, prefs: Record<string, unknown> = {}) {
  const transport: Transport = async (action, input) => {
    asked.push({ action, input: input ?? {} });
    const entry = canned[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input ?? {}) : entry;
  };
  const store = new PrefsStore(null, null, { useCache: false });
  for (const [k, v] of Object.entries(prefs)) store.seed(k, v as never);
  return render(
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <CapabilitiesProvider>
            <MemoryRouter>
              <PrefsProvider store={store}>
                <SalesOrders />
              </PrefsProvider>
            </MemoryRouter>
          </CapabilitiesProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
}

const ORDER = {
  id: 'so_1',
  number: 'AU-2026-0001',
  contactId: 'contact_1',
  status: 'confirmed',
  currency: 'CHF',
  orderDate: '2026-07-01',
  expectedOn: '2026-07-20',
  customerReference: 'PO-4711',
  totalMinor: 32432,
  paymentStatus: 'open',
};

function canned(over: Canned = {}): Canned {
  return {
    whoami: ok({ actor: 'studio', role: null, isMember: true, provisioned: true, memberId: 'm1', userId: 'u1', capabilities: ['read_sales', 'issue', 'send'] }),
    sales_order_list: ok({ salesOrders: [ORDER] }),
    sales_order_get: ok({
      salesOrder: ORDER,
      lines: [{ id: 'sl_1', itemId: null, description: 'Montage', qty: 1000, unitPriceMinor: 30000, taxCode: 'UST81', deliveredQty: 0, invoicedQty: 0, backorderQty: 0, outstandingQty: 1000 }],
      deliveryNotes: [],
      invoiceIds: [],
      invoices: [],
    }),
    sales_order_backorders: ok({ backorders: [] }),
    list_contacts: ok({ contacts: [{ id: 'contact_1', name: 'Bäckerei Moser AG' }] }),
    list_items: ok({ items: [] }),
    stock_on_hand: ok({ locations: [] }),
    settings_get: (input) => ok({ setting: { key: input.key, value: null } }),
    ...over,
  };
}

const openRow = () => screen.findByRole('button', { name: 'Auftrag AU-2026-0001 öffnen: Aufklappen' });

describe('SalesOrders W2, the list', () => {
  it('orderListColumns keeps known columns in the fixed order and defaults to today\'s two', () => {
    expect(orderListColumns(undefined)).toEqual(['orderDate', 'expectedOn']);
    expect(orderListColumns(['paid', 'nope', 'total'])).toEqual(['total', 'paid']);
  });

  it('the columns follow sales_orders.columns: Total and Bestellnummer des Kunden shown, the dates hidden', async () => {
    mount(canned(), [], { 'sales_orders.columns': ['total', 'customerReference'] });
    expect(await screen.findByRole('columnheader', { name: de.so.column.total })).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: de.so.column.customerReference })).toBeInTheDocument();
    expect(screen.queryByRole('columnheader', { name: de.so.field.orderDate })).not.toBeInTheDocument();
    expect(screen.getByText('PO-4711')).toBeInTheDocument();
  });

  it('the Zu-fakturieren filter goes to the engine as toInvoice', async () => {
    const user = userEvent.setup();
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    mount(canned(), asked);
    await openRow();
    await user.click(screen.getByRole('button', { name: /Filter/ }));
    await user.click(await screen.findByRole('menuitem', { name: de.so.filter.toInvoice }));
    await waitFor(() => expect(asked.some((a) => a.action === 'sales_order_list' && a.input.toInvoice === true)).toBe(true));
  });

  it('the export asks the list as CSV with the same filters', async () => {
    const user = userEvent.setup();
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const created: Blob[] = [];
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: (b: Blob) => (created.push(b), 'blob:csv'), revokeObjectURL: () => {} }));
    mount(canned({ sales_order_list: (input) => ok({ salesOrders: [ORDER], ...(input.format === 'csv' ? { csv: 'Nummer;Status' } : {}) }) }), asked);
    await openRow();
    await user.click(screen.getByRole('button', { name: de.so.action.export }));
    await waitFor(() => expect(asked.some((a) => a.action === 'sales_order_list' && a.input.format === 'csv')).toBe(true));
    await waitFor(() => expect(created.length).toBe(1));
    vi.unstubAllGlobals();
  });
});

describe('SalesOrders W2, the Auftragsbestätigung', () => {
  it('renders it from the order row and sends it with the person\'s click as the confirmation', async () => {
    const user = userEvent.setup();
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:pdf', revokeObjectURL: () => {} }));
    mount(
      canned({
        sales_order_render: ok({ salesOrder: { id: 'so_1', number: 'AU-2026-0001' }, filed: true, artifactDocumentId: 'file_1', newVersion: true }),
        files_get_content: ok({ contentBase64: btoa('%PDF-1.4') }),
        sales_order_send: ok({ transmitted: true, sentOrderId: 'so_1' }),
      }),
      asked,
    );
    await user.click(await openRow());
    await user.click(await screen.findByRole('button', { name: de.so.action.confirmation }));
    await waitFor(() => expect(asked.some((a) => a.action === 'files_get_content' && a.input.fileId === 'file_1')).toBe(true));
    await user.click(screen.getByRole('button', { name: de.so.action.sendConfirmation }));
    await waitFor(() => expect(asked.some((a) => a.action === 'sales_order_send')).toBe(true));
    expect(asked.find((a) => a.action === 'sales_order_send')?.input).toMatchObject({ salesOrderId: 'so_1', confirmed: true });
    vi.unstubAllGlobals();
  });

  it('a draft order offers the preview and no send', async () => {
    const user = userEvent.setup();
    mount(canned({ sales_order_list: ok({ salesOrders: [{ ...ORDER, status: 'draft' }] }), sales_order_get: ok({ salesOrder: { ...ORDER, status: 'draft' }, lines: [], deliveryNotes: [], invoiceIds: [], invoices: [] }) }), []);
    await user.click(await openRow());
    expect(await screen.findByRole('button', { name: de.so.action.confirmation })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: de.so.action.sendConfirmation })).not.toBeInTheDocument();
  });
});
