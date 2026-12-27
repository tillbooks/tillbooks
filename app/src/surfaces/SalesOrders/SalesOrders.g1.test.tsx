/**
 * G1 re-cut v3.1 (point 1, point 5): the order editor sends a kept draft line with its soLineId AND its full unit
 * triple, as the order read answered it, so the engine keeps exactly that line's stamp; another item drops the stamp.
 * Synthetic data only.
 */
import { describe, it, expect } from 'vitest';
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
import de from './messages.de-CH.json';

type Handler = (input: Record<string, unknown>) => RestResponse;
type Canned = Record<string, RestResponse | Handler>;
const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });

function mount(canned: Canned, asked: Array<{ action: string; input: Record<string, unknown> }>) {
  const transport: Transport = async (action, input) => {
    asked.push({ action, input: input ?? {} });
    const entry = canned[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input ?? {}) : entry;
  };
  const store = new PrefsStore(null, null, { useCache: false });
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

const ORDER = { id: 'so_1', number: 'AU-2026-0001', contactId: 'contact_1', status: 'draft', currency: 'CHF' };
const LINES = [
  { id: 'sl_1', itemId: 'item_1', description: 'Mineral 1 l', qty: 2000, unitPriceMinor: 1200, taxCode: 'UST81', deliveredQty: 0, invoicedQty: 0, backorderQty: 0, outstandingQty: 2000, unit: 'box', unitNum: 12, unitDen: 1 },
  { id: 'sl_2', itemId: 'item_1', description: 'Mineral 1 l', qty: 5000, unitPriceMinor: 100, taxCode: 'UST81', deliveredQty: 0, invoicedQty: 0, backorderQty: 0, outstandingQty: 5000 },
];

function canned(over: Canned = {}): Canned {
  return {
    whoami: ok({ actor: 'studio', role: null, isMember: true, provisioned: true, memberId: 'm1', userId: 'u1', capabilities: ['read_sales', 'issue'] }),
    sales_order_list: ok({ salesOrders: [ORDER] }),
    sales_order_get: ok({ salesOrder: ORDER, lines: LINES, deliveryNotes: [], invoiceIds: [], invoices: [] }),
    sales_order_backorders: ok({ backorders: [] }),
    list_contacts: ok({ contacts: [{ id: 'contact_1', name: 'Getränke Prüf AG' }] }),
    list_items: ok({ items: [{ id: 'item_1', name: 'Mineral 1 l', defaultTaxCode: 'UST81', defaultUnitPriceMinor: 100 }] }),
    stock_on_hand: ok({ locations: [] }),
    settings_get: (input) => ok({ setting: { key: input.key, value: null } }),
    sales_order_update: ok({ salesOrder: ORDER, lines: LINES }),
    ...over,
  };
}

describe('SalesOrders G1 v3.1, a kept draft line travels with its id and its triple', () => {
  it('sends soLineId, itemId and the full triple of a stamped line, and no triple for a line in the stock unit', async () => {
    const user = userEvent.setup();
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    mount(canned(), asked);
    await user.click(await screen.findByRole('button', { name: 'Auftrag AU-2026-0001 öffnen: Aufklappen' }));
    await user.click(await screen.findByRole('button', { name: /Bearbeiten/ }));
    await screen.findByRole('form', { name: de.so.action.edit });
    await user.click(screen.getByRole('button', { name: de.so.editor.save }));
    await waitFor(() => expect(asked.some((a) => a.action === 'sales_order_update')).toBe(true));
    const sent = asked.find((a) => a.action === 'sales_order_update')?.input as { lines: Record<string, unknown>[] };
    expect(sent.lines[0]).toEqual({ soLineId: 'sl_1', itemId: 'item_1', unit: 'box', unitNum: 12, unitDen: 1, quantityMilli: 2000, taxCode: 'UST81' });
    expect(sent.lines[1]).toEqual({ soLineId: 'sl_2', itemId: 'item_1', quantityMilli: 5000, taxCode: 'UST81' });
  });
});

/** Design v4.4 section 6 (v4.3 R1): the order editor on the one Studio contract. */
describe('SalesOrders G1 v4.4, a label line and a units-off line round-trip unchanged', () => {
  async function saveTwice(lines: Record<string, unknown>[]) {
    const user = userEvent.setup();
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    mount(canned({ sales_order_get: ok({ salesOrder: ORDER, lines, deliveryNotes: [], invoiceIds: [], invoices: [] }), sales_order_update: ok({ salesOrder: ORDER, lines }) }), asked);
    for (let round = 0; round < 2; round += 1) {
      if (round === 0) await user.click(await screen.findByRole('button', { name: 'Auftrag AU-2026-0001 öffnen: Aufklappen' }));
      await user.click(await screen.findByRole('button', { name: /Bearbeiten/ }));
      await screen.findByRole('form', { name: de.so.action.edit });
      await user.click(screen.getByRole('button', { name: de.so.editor.save }));
      await waitFor(() => expect(asked.filter((a) => a.action === 'sales_order_update')).toHaveLength(round + 1));
    }
    return asked.filter((a) => a.action === 'sales_order_update').map((a) => (a.input as { lines: Record<string, unknown>[] }).lines);
  }

  it('units on: the read label (unitLabel) goes back as the unit with no factor and no price (shape 1, B9l)', async () => {
    const [first, second] = await saveTwice([{ ...LINES[1], unitLabel: 'box' }]);
    expect(first?.[0]).toEqual({ soLineId: 'sl_2', itemId: 'item_1', unit: 'box', quantityMilli: 5000, taxCode: 'UST81' });
    expect(second).toEqual(first);
  });

  it('units off: a line read with no unit keys goes back the same on every save (D278)', async () => {
    const [first, second] = await saveTwice([LINES[1]]);
    expect(first?.[0]).toEqual({ soLineId: 'sl_2', itemId: 'item_1', quantityMilli: 5000, taxCode: 'UST81' });
    expect(second).toEqual(first);
  });
});
