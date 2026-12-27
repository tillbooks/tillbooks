/**
 * D03 US-D03.37 in the Studio: the day the customer asked for beside the day we promise, per order and per line, and the
 * dialog that changes the days alone. Synthetic data only.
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
import SalesOrders from './index';
import de from './messages.de-CH.json';

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });
const LINE = { itemId: null, qty: 1000, unitPriceMinor: 5000, taxCode: 'UST81', deliveredQty: 0, invoicedQty: 0, backorderQty: 0, outstandingQty: 1000 };

function mount(kept: string[], refusal: RestResponse | null = null, proposal: RestResponse = ok({ day: null, lines: [] })) {
  const asked: { action: string; input: Record<string, unknown> }[] = [];
  const wish = kept.includes('sales_orders.wanted_date') ? { wantedOn: '2026-08-03' } : {};
  const perLine = kept.includes('sales_orders.line_dates');
  const order: Record<string, unknown> = { id: 'so_1', number: 'AU-2026-0001', contactId: 'contact_1', status: 'confirmed', currency: 'CHF', expectedOn: '2026-08-10', ...wish };
  // The order keeps what is stored, and its version moves with every change.
  const own: Record<string, string | null> = { sl_1: '2026-08-07', sl_2: null };
  let version = 1;
  const setDates = (i: Record<string, unknown>): RestResponse => {
    if (refusal !== null) return refusal;
    if (i.expectedVersion !== `v${version}`) return { status: 409, body: { ok: false, error: 'order_changed' } };
    version += 1;
    if ('expectedOn' in i) order.expectedOn = i.expectedOn as string;
    if ('wantedOn' in i) order.wantedOn = i.wantedOn as string;
    for (const l of (i.lines ?? []) as { soLineId: string; promisedOn: string | null }[]) own[l.soLineId] = l.promisedOn;
    return ok();
  };
  const answers: Record<string, RestResponse | ((i: Record<string, unknown>) => RestResponse)> = {
    whoami: ok({ actor: 'studio', role: null, isMember: true, provisioned: true, memberId: 'm1', userId: 'u1', capabilities: ['read_sales', 'issue'] }),
    sales_order_list: () => ok({ salesOrders: [{ ...order }] }),
    sales_order_get: () => ok({
      salesOrder: { ...order },
      version: `v${version}`,
      lines: [
        { ...LINE, id: 'sl_1', description: 'Holzregal', ...(perLine ? { promisedOn: own.sl_1 } : {}) },
        { ...LINE, id: 'sl_2', description: 'Wandbrett', ...(perLine ? { promisedOn: own.sl_2 } : {}) },
      ],
      deliveryNotes: [], invoiceIds: [], invoices: [],
    }),
    sales_order_backorders: ok({ backorders: [] }),
    list_contacts: ok({ contacts: [{ id: 'contact_1', name: 'Bäckerei Moser AG' }] }),
    list_items: ok({ items: [] }),
    stock_on_hand: ok({ locations: [] }),
    settings_get: (i) => ok({ setting: { key: i.key, value: kept.includes(String(i.key)) ? 'on' : 'off' } }),
    sales_order_set_dates: setDates,
    sales_order_propose_dates: proposal,
  };
  const transport: Transport = async (action, input) => {
    asked.push({ action, input: input ?? {} });
    const entry = answers[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input ?? {}) : entry;
  };
  render(
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <CapabilitiesProvider>
            <MemoryRouter initialEntries={['/sales-orders']}>
              <SalesOrders />
            </MemoryRouter>
          </CapabilitiesProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
  return { user: userEvent.setup(), sent: () => asked.filter((a) => a.action === 'sales_order_set_dates').map((a) => a.input) };
}
const open = async (user: ReturnType<typeof userEvent.setup>) => user.click(await screen.findByRole('button', { name: 'Auftrag AU-2026-0001 öffnen: Aufklappen' }));
const retype = async (user: ReturnType<typeof userEvent.setup>, field: HTMLElement, day: string) => {
  await user.clear(field);
  await user.type(field, day);
  await user.tab();
};

describe('the days of an order (US-D03.37)', () => {
  it('shows nothing new while both settings are off', async () => {
    const { user } = mount([]);
    await open(user);
    await screen.findByText('Holzregal');
    expect(screen.queryByText('Wunschtermin')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Termine/ })).toBeNull();
  });

  it('changes the days of a confirmed order alone: each day is stored when its field is left', async () => {
    const { user, sent } = mount(['sales_orders.wanted_date', 'sales_orders.line_dates']);
    await open(user);
    expect(await screen.findByText('Wunschtermin')).toBeInTheDocument();
    await user.click(await screen.findByRole('button', { name: /^Termine/ }));
    const dialog = await screen.findByRole('dialog', { name: 'Termine AU-2026-0001' });
    expect(within(dialog).getByLabelText('Wunschtermin')).toHaveValue('03.08.2026');
    await retype(user, within(dialog).getByLabelText('Liefertermin'), '12.08.2026');
    await retype(user, within(dialog).getByLabelText('Liefertermin Wandbrett'), '14.08.2026');
    await waitFor(() => expect(sent()).toHaveLength(2));
    expect(within(dialog).queryByRole('button', { name: 'Speichern' })).toBeNull();
    expect(sent()[0]).toMatchObject({ salesOrderId: 'so_1', expectedOn: '2026-08-12', expectedVersion: 'v1' });
    expect(sent()[0]).not.toHaveProperty('lines');
    expect(sent()[1]).toMatchObject({ lines: [{ soLineId: 'sl_2', promisedOn: '2026-08-14' }], expectedVersion: 'v2' });
    expect(sent()[1]).not.toHaveProperty('wantedOn');
    expect(within(dialog).queryByRole('alert')).toBeNull();

    // Closing right out of a field stores its day too, once; the way out with Escape keeps the stored one.
    const line = within(dialog).getByLabelText('Liefertermin Holzregal');
    await user.clear(line);
    await user.type(line, '13.08.2026');
    await user.click(within(dialog).getByRole('button', { name: de.so.drawer.close }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(sent()).toHaveLength(3));
    await user.click(await screen.findByRole('button', { name: /^Termine/ }));
    const again = await screen.findByRole('dialog');
    expect(within(again).getByLabelText('Liefertermin Holzregal')).toHaveValue('13.08.2026');
    await user.type(within(again).getByLabelText('Wunschtermin'), '9');
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(sent()).toHaveLength(3);
  });

  it('says when somebody else changed the order, and keeps what was typed', async () => {
    const { user, sent } = mount(['sales_orders.wanted_date'], { status: 409, body: { ok: false, error: 'order_changed' } });
    await open(user);
    await user.click(await screen.findByRole('button', { name: /^Termine/ }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).queryByText('Holzregal')).toBeNull();
    await retype(user, within(dialog).getByLabelText('Wunschtermin'), '05.08.2026');
    expect(await within(dialog).findByRole('alert')).toBeInTheDocument();
    expect(within(dialog).getByLabelText('Wunschtermin')).toHaveValue('05.08.2026');
    expect(within(dialog).getByLabelText('Wunschtermin')).toHaveAttribute('aria-invalid', 'true');
    // Leaving the field again is another try; closing is not.
    await user.click(within(dialog).getByLabelText('Wunschtermin'));
    await user.tab();
    await waitFor(() => expect(sent()).toHaveLength(2));
    await user.click(within(dialog).getByRole('button', { name: de.so.drawer.close }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(sent()).toHaveLength(2);
  });
});

describe('a delivery date that can be kept (US-D03.38)', () => {
  const P = { reason: null, missingQty: null, ifOrderedToday: null, ifInspected: false };
  const SHORT = { ...P, soLineId: 'sl_2', day: null, reason: 'short', missingQty: 3, ifOrderedToday: '2026-08-21' };

  it('offers no proposal while the setting is off', async () => {
    const { user } = mount(['sales_orders.wanted_date']);
    await open(user);
    await user.click(await screen.findByRole('button', { name: /^Termine/ }));
    expect(within(await screen.findByRole('dialog')).queryByRole('button', { name: 'Termin vorschlagen' })).toBeNull();
  });

  it('fills in the day and stores it in the same act', async () => {
    const { user, sent } = mount(['sales_orders.date_proposal'], null, ok({ day: '2026-08-19', lines: [{ ...P, soLineId: 'sl_1', day: '2026-08-12' }, { ...P, soLineId: 'sl_2', day: '2026-08-19' }] }));
    await open(user);
    await user.click(await screen.findByRole('button', { name: /^Termine/ }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Termin vorschlagen' }));
    await waitFor(() => expect(within(dialog).getByLabelText('Liefertermin')).toHaveValue('19.08.2026'));
    expect(within(dialog).queryByText('Holzregal')).toBeNull();
    expect(sent()).toHaveLength(1);
    expect(sent()[0]).toMatchObject({ expectedOn: '2026-08-19' });
    expect(sent()[0]).not.toHaveProperty('lines');
  });

  it('keeps the day of the order when a line has none, and says what is missing', async () => {
    const { user, sent } = mount(['sales_orders.date_proposal', 'sales_orders.line_dates'], null, ok({ day: null, lines: [{ ...P, soLineId: 'sl_1', day: '2026-08-12', ifInspected: true }, SHORT] }));
    await open(user);
    await user.click(await screen.findByRole('button', { name: /^Termine/ }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Termin vorschlagen' }));
    expect(await within(dialog).findByText('Es fehlen 3 Stk., heute bestellt am 21.08.2026 da')).toBeInTheDocument();
    expect(within(dialog).getByText('Nur wenn die Prüfung bestanden ist')).toBeInTheDocument();
    expect(within(dialog).getByLabelText('Liefertermin')).toHaveValue('10.08.2026');
    expect(within(dialog).getByLabelText('Liefertermin Holzregal')).toHaveValue('12.08.2026');
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0]).toMatchObject({ lines: [{ soLineId: 'sl_1', promisedOn: '2026-08-12' }] });
    expect(sent()[0]).not.toHaveProperty('expectedOn');
  });
});
