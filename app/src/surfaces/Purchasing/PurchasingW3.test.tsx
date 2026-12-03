/**
 * D236 Einkauf, slice W3PO, the order drawer: one receipt UI (ek-use-two-receipts), the bills of the order and the
 * bill draft (ek-use-bill-link, ek-use-bill-from-po), approval (ek-po-approval), reopen and delete behind their
 * settings (ek-po-reopen, ek-list-delete). Copy through the catalogue, never a literal.
 */
import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { CapabilitiesProvider } from '../../lib/CapabilitiesProvider';
import Purchasing from './index';
import de from './messages.de-CH.json';

type Canned = Record<string, RestResponse | ((input: Record<string, unknown>) => RestResponse)>;
const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });

function transport(canned: Canned, calls: { action: string; input: Record<string, unknown> }[]): Transport {
  return async (action, input) => {
    calls.push({ action, input: input ?? {} });
    const entry = canned[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input ?? {}) : entry;
  };
}

const PO = (over: Record<string, unknown> = {}) => ({
  id: 'po_1', number: 'BE-2026-0007', supplierContactId: 'contact_1', status: 'sent', revision: 1, currency: 'CHF',
  totalRappen: 100000, totalBaseRappen: 100000, expectedOn: null, ...over,
});

const setting = (value: unknown) => ok({ setting: { value } });

function canned(po: Record<string, unknown>, extra: Canned = {}): Canned {
  return {
    whoami: ok({ actor: 'studio', role: null, isMember: true, provisioned: true, memberId: 'm1', userId: 'u1', capabilities: ['read_master_data', 'manage_master_data', 'post'] }),
    po_list: ok({ pos: [po] }),
    po_get: ok({ po, lines: [{ id: 'pl_1', itemId: 'item_1', description: null, qty: 10, unitPriceRappen: 10000, receivedQty: 0, billedQty: 0, openQty: 10 }], receipts: [], matches: [] }),
    po_open_lines: ok({ lines: [] }),
    supplier_price_list: ok({ prices: [] }),
    list_contacts: ok({ contacts: [{ id: 'contact_1', name: 'Lieferant GmbH' }] }),
    list_items: ok({ items: [{ id: 'item_1', name: 'Rohstoff' }] }),
    stock_on_hand: ok({ locations: [] }),
    po_bill_links: ok({ links: [{ billId: 'vb_1', billNumber: 'R-889', billStatus: 'draft', billCurrency: 'CHF', billNetMinor: 50000, source: 'draft_from_po' }] }),
    ...extra,
  };
}

function Where() {
  const loc = useLocation();
  return <p data-testid="where">{`${loc.pathname}${loc.search}`}</p>;
}

function mount(c: Canned) {
  const calls: { action: string; input: Record<string, unknown> }[] = [];
  render(
    <TillClientProvider client={new TillClient(transport(c, calls))}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <CapabilitiesProvider>
            <MemoryRouter initialEntries={['/purchasing']}>
              <Routes>
                <Route path="/purchasing" element={<Purchasing />} />
                <Route path="*" element={<Where />} />
              </Routes>
            </MemoryRouter>
          </CapabilitiesProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
  return calls;
}

describe('Purchasing W3PO, the order drawer', () => {
  it('ek-use-two-receipts: a sent order has no receive form; the receipt opens the I02 goods receipt for it', async () => {
    const user = userEvent.setup();
    mount(canned(PO()));
    await user.click(await screen.findByText('BE-2026-0007'));
    const receive = await screen.findByRole('button', { name: de.po.action.receipt });
    expect(screen.queryByRole('form', { name: de.po.action.receipt })).not.toBeInTheDocument();
    expect(screen.queryByLabelText(de.po.field.receiveQty)).not.toBeInTheDocument();
    await user.click(receive);
    expect((await screen.findByTestId('where')).textContent).toBe('/goods-receipts?receiveFor=po_1');
  });

  it('ek-use-bill-link: lists the order\'s bills and mounts the bill draft', async () => {
    const user = userEvent.setup();
    const calls = mount(canned(PO()));
    await user.click(await screen.findByText('BE-2026-0007'));
    const bills = await screen.findByTestId('po-bills');
    expect(await screen.findByText('R-889')).toBeInTheDocument();
    expect(bills.textContent).toContain(de.po.w3.billStatus.draft);
    expect(calls.some((c) => c.action === 'po_bill_links' && c.input.poId === 'po_1')).toBe(true);
    expect(screen.getByRole('button', { name: /Rechnung|Bill/ })).toBeInTheDocument();
  });

  it('ek-po-approval: a draft at the threshold is submitted, not sent', async () => {
    const user = userEvent.setup();
    const calls = mount(canned(PO({ status: 'draft' }), { settings_get: (input) => setting(input.key === 'purchasing.approval_threshold_rappen' ? 50000 : false), po_submit: ok({}) }));
    await user.click(await screen.findByText('BE-2026-0007'));
    await screen.findByRole('button', { name: /Weitere Aktionen/ });
    expect(screen.queryByRole('button', { name: de.po.action.send })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Weitere Aktionen/ }));
    await user.click(await screen.findByRole('menuitem', { name: de.po.w3.action.submit }));
    expect(calls.some((c) => c.action === 'po_submit' && c.input.poId === 'po_1')).toBe(true);
  });

  it('ek-po-reopen and ek-list-delete appear only with their settings', async () => {
    const user = userEvent.setup();
    mount(canned(PO({ status: 'closed' }), { settings_get: (input) => setting(input.key === 'purchasing.allow_reopen') }));
    await user.click(await screen.findByText('BE-2026-0007'));
    await user.click(await screen.findByRole('button', { name: /Weitere Aktionen/ }));
    expect(await screen.findByRole('menuitem', { name: de.po.w3.action.reopen })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: de.po.w3.action.delete })).not.toBeInTheDocument();
  });
});
