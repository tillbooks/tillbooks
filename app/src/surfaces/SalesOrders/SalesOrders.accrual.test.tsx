/**
 * D03 W1 (D235, US-D03.34, row acct-accrual; owner decision 24.11.2026): the year-end Abgrenzung action on the
 * Aufträge page, shown only under `sales_orders.year_end_accrual = propose`. Synthetic data only.
 */
import { describe, it, expect } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { CapabilitiesProvider } from '../../lib/CapabilitiesProvider';
import { PrefsProvider, PrefsStore } from '../../lib/prefs';
import SalesOrders from './index';
import de from './messages.de-CH.json';

type Handler = (input: Record<string, unknown>) => RestResponse;
type Canned = Record<string, RestResponse | Handler>;
const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });

function mount(canned: Canned, asked: Array<{ action: string; input: Record<string, unknown> }>, prefs: Record<string, unknown> = {}, path = '/sales-orders') {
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
            <MemoryRouter initialEntries={[path]}>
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

const ORDER = (over: Record<string, unknown> = {}) => ({
  id: 'so_1',
  number: 'AU-2026-0001',
  contactId: 'contact_1',
  status: 'partially_delivered',
  currency: 'CHF',
  customerReference: 'PO-4711',
  deliveryAddress: 'Baustelle Nord\nIndustriestrasse 9',
  paymentTermsDays: 10,
  ...over,
});
const LINES = [
  { id: 'sl_1', itemId: null, description: 'Holzregal', qty: 5000, unitPriceMinor: 5000, taxCode: 'UST81', deliveredQty: 2000, invoicedQty: 0, backorderQty: 0, outstandingQty: 3000 },
  { id: 'sl_2', itemId: null, description: 'Montage', qty: 1000, unitPriceMinor: 8000, taxCode: 'UST81', deliveredQty: 1000, invoicedQty: 1000, backorderQty: 0, outstandingQty: 0 },
];

function canned(over: Canned = {}, settings: Record<string, string> = {}): Canned {
  const order = ORDER();
  return {
    whoami: ok({ actor: 'studio', role: null, isMember: true, provisioned: true, memberId: 'm1', userId: 'u1', capabilities: ['read_sales', 'issue', 'read_books', 'post'] }),
    sales_order_list: ok({ salesOrders: [order] }),
    sales_order_get: ok({
      salesOrder: order,
      lines: LINES,
      deliveryNotes: [{ id: 'dn_1', number: 'LS-2026-0001', status: 'issued', shippedOn: '2026-07-10', artifactDocumentId: null }],
      invoiceIds: ['doc_1'],
      invoices: [{ id: 'doc_1', type: 'invoice', number: 'RE-2026-0004', status: 'issued', totalMinor: 8648 }],
    }),
    sales_order_backorders: ok({ backorders: [] }),
    list_contacts: ok({ contacts: [{ id: 'contact_1', name: 'Bäckerei Moser AG' }] }),
    list_items: ok({ items: [] }),
    stock_on_hand: ok({ locations: [] }),
    settings_get: (input) => ok({ setting: { key: input.key, value: settings[input.key as string] ?? null } }),
    ...over,
  };
}


const PROPOSAL = {
  salesOrderId: 'so_1',
  orderNumber: 'AU-2026-0001',
  balanceAccount: '1300',
  contraAccount: '3200',
  amountMinor: 480000,
  accrualId: null,
  accrualCreate: { kind: 'accrued_income', periodEnd: '2025-12-31', amountMinor: 480000, contraAccount: '3200', balanceAccount: '1300', description: 'Abgrenzung', sourceRef: 'sales_order:so_1:3200', idempotencyKey: 'sales-order-year-end:2025-12-31:so_1:3200:480000' },
};

describe('SalesOrders W1, the year-end accrual (US-D03.34)', () => {
  it('off (default): no year-end action on the page', async () => {
    mount(canned(), []);
    await screen.findByText('AU-2026-0001');
    expect(screen.queryByRole('button', { name: de.so.accrual.title })).not.toBeInTheDocument();
  });

  it('propose: the action lists the proposal and drafts it through accrual_create', async () => {
    const user = userEvent.setup();
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    mount(
      canned({ sales_order_year_end_accruals: ok({ setting: 'propose', proposals: [PROPOSAL] }), accrual_create: ok({ accrual: { id: 'acr_1' } }) }, { 'sales_orders.year_end_accrual': 'propose' }),
      asked,
    );
    await user.click(await screen.findByRole('button', { name: de.so.accrual.title }));
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByText('1300 / 3200');
    await user.click(within(dialog).getByRole('button', { name: de.so.accrual.draft }));
    await waitFor(() => expect(asked.find((a) => a.action === 'accrual_create')?.input).toMatchObject({ balanceAccount: '1300', amountMinor: 480000, idempotencyKey: PROPOSAL.accrualCreate.idempotencyKey }));
  });

  it('an accrual at another amount is flagged by an icon and no second draft is offered (critic r3 MINOR 4, r4 MAJOR 2)', async () => {
    const user = userEvent.setup();
    const stale = {
      ...PROPOSAL,
      staleAccrual: { id: 'acr_0', amountMinor: 960000 },
      existingAccrual: { id: 'acr_0', amountMinor: 960000, status: 'posted' },
      accrualCreate: null,
    };
    mount(canned({ sales_order_year_end_accruals: ok({ setting: 'propose', proposals: [stale] }) }, { 'sales_orders.year_end_accrual': 'propose' }), []);
    await user.click(await screen.findByRole('button', { name: de.so.accrual.title }));
    const dialog = await screen.findByRole('dialog');
    const mark = await within(dialog).findByTestId('accrual-stale');
    expect(mark.getAttribute('aria-label')).toMatch(/stornieren/);
    expect(within(dialog).queryByRole('button', { name: de.so.accrual.draft })).not.toBeInTheDocument();
  });

});
