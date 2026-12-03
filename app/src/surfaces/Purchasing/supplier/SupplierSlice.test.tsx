/**
 * D236 Einkauf (supplier slice): the Studio parts. Today's supplier price beside the history with the new
 * form fields (ek-price-form, ek-price-shown), the supplier order buttons (ek-price-preferred), the item
 * page's supplier list (ek-price-item), the contact page's purchasing section (ek-list-contact,
 * ek-perf-contact) and the scorecard's metric trend (ek-perf-trend). Copy goes through the catalogue.
 * Synthetic data only.
 */
import { describe, it, expect } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../../lib/client';
import { I18nProvider } from '../../../i18n';
import { WorkspaceProvider } from '../../../app/workspace';
import { CapabilitiesProvider } from '../../../lib/CapabilitiesProvider';
import Purchasing from '../index';
import { ItemSuppliers } from './ItemSuppliers';
import { SupplierPurchasing } from './SupplierPurchasing';
import po from '../messages.de-CH.json';
import sup from './messages.de-CH.json';

type Handler = (input: Record<string, unknown>) => RestResponse;
type Canned = Record<string, RestResponse | Handler>;
const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });

function transport(canned: Canned, calls: { action: string; input: Record<string, unknown> }[] = []): Transport {
  return async (action, input) => {
    calls.push({ action, input: input ?? {} });
    const entry = canned[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input ?? {}) : entry;
  };
}

const PRICE = (over: Record<string, unknown>) => ({
  id: 'sp_1',
  supplierContactId: 'contact_1',
  itemId: 'item_1',
  supplierSku: 'AL-6',
  priceRappen: 1250,
  currency: 'EUR',
  validFrom: '2026-01-01',
  leadTimeDays: 5,
  minQty: 1,
  validTo: null,
  source: 'manual',
  rank: null,
  ...over,
});

function wrap(node: React.ReactNode, canned: Canned, calls?: { action: string; input: Record<string, unknown> }[]) {
  return render(
    <TillClientProvider client={new TillClient(transport(canned, calls))}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_1">
          <CapabilitiesProvider>
            <MemoryRouter>{node}</MemoryRouter>
          </CapabilitiesProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
}

const base: Canned = {
  whoami: ok({ actor: 'studio', role: null, isMember: true, provisioned: true, memberId: 'm1', userId: 'u1', capabilities: ['read_master_data', 'manage_master_data'] }),
  po_list: ok({ pos: [] }),
  po_open_lines: ok({ lines: [] }),
  list_contacts: ok({ contacts: [{ id: 'contact_1', name: 'Alpha Werkzeug AG' }, { id: 'contact_2', name: 'Beta Teile GmbH' }] }),
  list_items: ok({ items: [{ id: 'item_1', name: 'Schraube M6' }] }),
  stock_on_hand: ok({ locations: [] }),
  settings_get: (input) => ok({ setting: { key: input.key, value: 'off' } }),
};

describe('D236 supplier prices tab', () => {
  it('shows today\'s price with the SKU and currency, and moves a supplier up', async () => {
    const user = userEvent.setup();
    const calls: { action: string; input: Record<string, unknown> }[] = [];
    const current = [PRICE({ id: 'sp_2', rank: 1 }), PRICE({ id: 'sp_3', supplierContactId: 'contact_2', supplierSku: 'BT-1', priceRappen: 1100, rank: 2 })];
    wrap(
      <Purchasing />,
      {
        ...base,
        supplier_price_list: ok({ prices: current, resolved: null, current }),
        supplier_price_rank_set: ok({ itemId: 'item_1', ranking: [] }),
      },
      calls,
    );
    await user.click(await screen.findByRole('tab', { name: po.po.tab.prices }));
    expect(await screen.findByRole('table', { name: sup.sup.prices.today })).toBeInTheDocument();
    expect((await screen.findAllByText('BT-1')).length).toBeGreaterThan(0);
    // The currency and SKU fields are in the form.
    expect(screen.getByLabelText(sup.sup.field.currency)).toBeInTheDocument();
    expect(screen.getByLabelText(sup.sup.field.sku)).toBeInTheDocument();
    // The minimum quantity field stays away while price breaks are off.
    expect(screen.queryByLabelText(sup.sup.field.minQty)).toBeNull();
    await user.click(screen.getByRole('button', { name: sup.sup.prices.up }));
    const rank = calls.find((c) => c.action === 'supplier_price_rank_set');
    expect(rank?.input.supplierContactIds).toEqual(['contact_2', 'contact_1']);
  });
});

describe('D236 item and contact sections', () => {
  it('the item page lists its suppliers with SKU and price', async () => {
    wrap(<ItemSuppliers workspaceId="ws_1" itemId="item_1" />, { ...base, supplier_price_list: ok({ prices: [], current: [PRICE({})] }) });
    expect(await screen.findByRole('table', { name: sup.sup.item.title })).toBeInTheDocument();
    expect(screen.getByText('AL-6')).toBeInTheDocument();
    expect(screen.getByText('Alpha Werkzeug AG')).toBeInTheDocument();
  });

  it('an item without a supplier price renders nothing', async () => {
    const { container } = wrap(<ItemSuppliers workspaceId="ws_1" itemId="item_1" />, { ...base, supplier_price_list: ok({ prices: [], current: [] }) });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(container.querySelector('.item-suppliers')).toBeNull();
  });

  it('the supplier page lists its orders and opens the scorecard with its trend', async () => {
    const user = userEvent.setup();
    wrap(<SupplierPurchasing workspaceId="ws_1" contactId="contact_1" contactName="Alpha Werkzeug AG" />, {
      ...base,
      po_list: (input) => (input.supplierContactId === 'contact_1' ? ok({ pos: [{ id: 'po_1', number: 'PO-0007', status: 'sent', currency: 'CHF', totalRappen: 5000, expectedOn: null }] }) : ok({ pos: [] })),
      goods_receipt_list: ok({ goodsReceipts: [] }),
      po_open_lines: ok({ lines: [{ lineId: 'l1', poNumber: 'PO-0007', itemId: 'item_1', qty: 4, receivedQty: 1, openQty: 3 }] }),
      supplier_scorecard_get: ok({
        supplier: { id: 'contact_1', name: 'Alpha Werkzeug AG' },
        period: { from: '2026-01-01', to: '2026-03-31', windowDays: 90 },
        counts: { receipts: 1, lines: 1, matches: 0 },
        empty: false,
        metrics: [{ id: 'otif_pct', value: 80, unit: 'pct', normalised: 80, status: 'amber', weight: 40 }],
        overallScore: 80,
        activityCount: 1,
        previous: { from: '', to: '', overallScore: null },
        trendDelta: null,
        exceptions: [],
      }),
      supplier_performance_trend: ok({ points: [{ from: '2026-01-01', to: '2026-03-31', value: 80 }] }),
      supplier_performance_explain: ok({ formula: '100 * a / b', sources: [{}, {}] }),
    });
    expect(await screen.findByText('PO-0007')).toBeInTheDocument();
    await user.click(screen.getByRole('tab', { name: sup.sup.contact.open }));
    expect(await screen.findByText('3')).toBeInTheDocument();
    await user.click(screen.getByRole('tab', { name: sup.sup.contact.scorecard }));
    await user.click(await screen.findByRole('button', { name: new RegExp(sup.sup.perf.trend) }));
    expect(await screen.findByText('100 * a / b')).toBeInTheDocument();
  });

  it('a supplier with no order and no receipt renders nothing', async () => {
    const { container } = wrap(<SupplierPurchasing workspaceId="ws_1" contactId="contact_2" />, { ...base, goods_receipt_list: ok({ goodsReceipts: [] }) });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(container.querySelector('.sup-contact')).toBeNull();
  });
});
