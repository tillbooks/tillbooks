/**
 * D03 W4 (D235): the Add now off controls of the order row, each shown only when its setting is on. The hold
 * (`sales_orders.allow_hold`, US-D03.35: «Anhalten» and «Freigeben» with a reason, the chip, no Ausliefern while
 * held), the draft-first delivery (`delivery_notes.issue_mode`, US-D03.28: «Ausliefern» drafts, «Ausgeben» issues)
 * the margin column (person pref `sales_orders.show_margin`, US-D03.22) and the bulk bar (person pref
 * `sales_orders.bulk_bar`, US-D03.33). Copy assertions go through the
 * catalogue. Synthetic data only.
 */
import { describe, it, expect, vi } from 'vitest';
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
    whoami: ok({ actor: 'studio', role: null, isMember: true, provisioned: true, memberId: 'm1', userId: 'u1', capabilities: ['read_sales', 'issue'] }),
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

const openRow = () => screen.findByRole('button', { name: 'Auftrag AU-2026-0001 öffnen: Aufklappen' });

describe('SalesOrders W4, the hold', () => {
  it('off (default): no Anhalten in the menu', async () => {
    const user = userEvent.setup();
    mount(canned(), []);
    await user.click(await openRow());
    await screen.findByText('PO-4711');
    const more = screen.queryByRole('button', { name: de.so.action.more });
    if (more !== null) {
      await user.click(more);
      expect(screen.queryByRole('menuitem', { name: de.so.action.hold })).not.toBeInTheDocument();
    }
  });

  it('on: Anhalten asks for a reason and sends it', async () => {
    const user = userEvent.setup();
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    mount(canned({ sales_order_hold: ok({ salesOrder: ORDER({ onHold: true }) }) }, { 'sales_orders.allow_hold': 'on' }), asked);
    await user.click(await openRow());
    await user.click(await screen.findByRole('button', { name: de.so.action.more }));
    await user.click(await screen.findByRole('menuitem', { name: de.so.action.hold }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByRole('textbox', { name: de.so.field.reason }), 'Bonität prüfen');
    await user.click(within(dialog).getByRole('button', { name: de.so.action.hold }));
    await waitFor(() => expect(asked.find((a) => a.action === 'sales_order_hold')?.input).toMatchObject({ salesOrderId: 'so_1', reason: 'Bonität prüfen' }));
  });

  it('a held order shows the chip, offers Freigeben and no Ausliefern', async () => {
    const user = userEvent.setup();
    const held = ORDER({ onHold: true, hold: { reason: 'Bonität', at: '2026-07-16T00:00:00.000Z', by: 'u1' } });
    mount(
      canned(
        {
          sales_order_list: ok({ salesOrders: [held] }),
          sales_order_get: ok({ salesOrder: held, lines: LINES, deliveryNotes: [], invoiceIds: [], invoices: [] }),
        },
        { 'sales_orders.allow_hold': 'on' },
      ),
      [],
    );
    expect((await screen.findAllByText(de.so.badge.onHold)).length).toBeGreaterThan(0);
    await user.click(await openRow());
    await screen.findByText('PO-4711');
    expect(screen.queryByRole('button', { name: de.so.action.deliver })).not.toBeInTheDocument();
    await user.click(await screen.findByRole('button', { name: de.so.action.more }));
    expect(await screen.findByRole('menuitem', { name: de.so.action.release })).toBeInTheDocument();
  });
});

describe('SalesOrders W4, draft first and the margin', () => {
  it('a draft Lieferschein offers Ausgeben, which issues it', async () => {
    const user = userEvent.setup();
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const order = ORDER();
    mount(
      canned(
        {
          sales_order_get: ok({ salesOrder: order, lines: LINES, deliveryNotes: [{ id: 'dn_2', number: 'LS-2026-0002', status: 'draft', shippedOn: null, artifactDocumentId: null }], invoiceIds: [], invoices: [] }),
          delivery_note_issue: ok({ deliveryNote: { id: 'dn_2' } }),
        },
        { 'delivery_notes.issue_mode': 'draft_first' },
      ),
      asked,
    );
    await user.click(await openRow());
    await user.click(await screen.findByRole('button', { name: new RegExp(de.dn.action.issue) }));
    await waitFor(() => expect(asked.find((a) => a.action === 'delivery_note_issue')?.input.deliveryNoteId).toBe('dn_2'));
  });

  it('the margin column is absent by default and the read does not ask for it', async () => {
    const user = userEvent.setup();
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    mount(canned(), asked);
    await user.click(await openRow());
    await screen.findByText('PO-4711');
    expect(screen.queryByText(de.so.field.margin)).not.toBeInTheDocument();
    expect(asked.filter((a) => a.action === 'sales_order_get').every((a) => a.input.includeMargin === undefined)).toBe(true);
  });
});

describe('SalesOrders W4, the margin under its pref and the bulk bar', () => {
  it('under show_margin the read asks for the margin and the table shows it; without the cost right it stays hidden', async () => {
    const user = userEvent.setup();
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const order = ORDER();
    const first = mount(
      canned({
        sales_order_get: ok({ salesOrder: order, lines: LINES, deliveryNotes: [], invoiceIds: [], invoices: [], costsVisible: true, margin: { lines: [{ soLineId: 'sl_1', marginMinor: 4000 }, { soLineId: 'sl_2', marginMinor: null }], totalMinor: 4000, complete: false, currency: 'CHF' } }),
      }),
      asked,
      { 'sales_orders.show_margin': 'on' },
    );
    await user.click(await openRow());
    expect(await screen.findByText(de.so.field.margin)).toBeInTheDocument();
    expect(asked.some((a) => a.action === 'sales_order_get' && a.input.includeMargin === true)).toBe(true);
    first.unmount();
    mount(
      canned({ sales_order_get: ok({ salesOrder: order, lines: LINES, deliveryNotes: [], invoiceIds: [], invoices: [], costsVisible: false, margin: null }) }),
      [],
      { 'sales_orders.show_margin': 'on' },
    );
    await user.click(await openRow());
    await screen.findByText('PO-4711');
    expect(screen.queryByText(de.so.field.margin)).not.toBeInTheDocument();
  });

  it('off (default): no checkboxes; on: a selection loops the per-item verb and lists each outcome, a refusal kept', async () => {
    const user = userEvent.setup();
    const first = mount(canned(), []);
    await screen.findByText('AU-2026-0001');
    expect(screen.queryByRole('checkbox', { name: /auswählen/ })).not.toBeInTheDocument();
    first.unmount();

    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const a = ORDER({ id: 'so_1', number: 'AU-2026-0001', status: 'draft' });
    const b = ORDER({ id: 'so_2', number: 'AU-2026-0002', status: 'draft' });
    mount(
      canned({
        sales_order_list: ok({ salesOrders: [a, b] }),
        sales_order_confirm: (input) => (input.salesOrderId === 'so_2' ? { status: 422, body: { ok: false, error: 'no_lines' } } : ok({ salesOrder: a })),
      }),
      asked,
      { 'sales_orders.bulk_bar': 'on' },
    );
    await user.click(await screen.findByRole('checkbox', { name: de.so.bulk.selectAll }));
    await user.click(await screen.findByRole('button', { name: de.so.bulk.confirm }));
    const outcome = await screen.findByRole('list', { name: de.so.bulk.outcome });
    expect(within(outcome).getByText(de.so.bulk.done)).toBeInTheDocument();
    expect(within(outcome).getByText(de.so.error.no_lines)).toBeInTheDocument();
    expect(asked.filter((x) => x.action === 'sales_order_confirm').map((x) => x.input.salesOrderId)).toEqual(['so_1', 'so_2']);
  });

  it('US-D03.41: with the picking list on, ticked orders make one PDF; what is short or left out is said', async () => {
    const user = userEvent.setup();
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const files: string[] = [];
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) { files.push(this.download); });
    URL.createObjectURL = vi.fn(() => 'blob:x');
    URL.revokeObjectURL = vi.fn();
    let refuse = true;
    mount(
      canned({
        sales_order_list: ok({ salesOrders: [ORDER({ id: 'so_1', number: 'AU-2026-0001' }), ORDER({ id: 'so_2', number: 'AU-2026-0002', status: 'draft' })] }),
        settings_get: (input) => ok({ setting: { value: input.key === 'sales_orders.picking_list' ? 'on' : null } }),
        sales_order_picking_list: () => (refuse ? { status: 403, body: { ok: false, error: 'permission_denied' } } : ok({ day: '2026-07-10', places: [], preview: { base64: 'JVBERg==', mime: 'application/pdf' }, missing: [{ salesOrderId: 'so_1', number: 'AU-2026-0001', name: 'Holzregal', qty: 2 }], leftOut: [{ salesOrderId: 'so_2', number: 'AU-2026-0002', reason: 'draft' }] })),
      }),
      asked,
    );
    await user.click(await screen.findByRole('checkbox', { name: de.so.bulk.selectAll }));
    expect(screen.queryByRole('button', { name: de.so.bulk.confirm })).toBeNull();
    await user.click(await screen.findByRole('button', { name: de.so.bulk.pick }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    refuse = false;
    await user.click(screen.getByRole('button', { name: de.so.bulk.pick }));
    const outcome = await screen.findByRole('list', { name: de.so.bulk.outcome });
    expect(within(outcome).getByText('Es fehlt: 2 × Holzregal')).toBeInTheDocument();
    expect(within(outcome).getByText(de.so.pick.draft)).toBeInTheDocument();
    expect(files).toEqual(['Rüstliste 2026-07-10.pdf']);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(asked.filter((x) => x.action === 'sales_order_picking_list')[1]?.input).toMatchObject({ salesOrderIds: ['so_1', 'so_2'], format: 'pdf' });
    click.mockRestore();
  });
});

describe('SalesOrders W4, the parcel in the deliver dialog', () => {
  it('parcelInput trims texts, sends the weight in grams and leaves empty fields out', async () => {
    const { parcelInput } = await import('./ParcelFields');
    expect(parcelInput({ carrier: ' Post ', trackingNumber: '', trackingUrl: '', packages: '2', weightKg: '1,5' })).toEqual({ carrier: 'Post', packages: 2, weightGrams: 1500 });
    expect(parcelInput({ carrier: '', trackingNumber: '', trackingUrl: '', packages: '', weightKg: '' })).toEqual({});
    expect(parcelInput({ carrier: '', trackingNumber: '', trackingUrl: '', packages: '0', weightKg: '' })).toBe('invalid');
  });

  it('off (default): the dialog has no parcel fields; on: they ride delivery_note_create', async () => {
    const user = userEvent.setup();
    const order = ORDER({ status: 'confirmed' });
    const lines = [{ id: 'sl_1', itemId: 'it_1', description: 'Holzregal', qty: 2000, unitPriceMinor: 5000, taxCode: 'UST81', deliveredQty: 0, invoicedQty: 0, backorderQty: 0, outstandingQty: 2000 }];
    const base = {
      sales_order_list: ok({ salesOrders: [order] }),
      sales_order_get: ok({ salesOrder: order, lines, deliveryNotes: [], invoiceIds: [], invoices: [] }),
      stock_on_hand: ok({ locations: [{ id: 'loc_1', name: 'Lager Bern', archived: false }] }),
    };
    const first = mount(canned(base), []);
    await user.click(await openRow());
    await user.click(await screen.findByRole('button', { name: de.so.action.deliver }));
    expect(within(await screen.findByRole('dialog')).queryByRole('textbox', { name: de.dn.field.carrier })).not.toBeInTheDocument();
    first.unmount();

    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    mount(canned({ ...base, delivery_note_create: ok({ deliveryNote: { id: 'dn_9' } }), delivery_note_issue: ok({ deliveryNote: { id: 'dn_9' } }) }), asked, { 'sales_orders.parcel_fields': 'on' });
    await user.click(await openRow());
    await user.click(await screen.findByRole('button', { name: de.so.action.deliver }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByRole('textbox', { name: de.dn.field.carrier }), 'Post');
    await user.type(within(dialog).getByRole('textbox', { name: de.dn.field.weightKg }), '2');
    await user.click(within(dialog).getByRole('button', { name: de.so.action.deliver }));
    await waitFor(() => expect(asked.find((a) => a.action === 'delivery_note_create')?.input).toMatchObject({ carrier: 'Post', weightGrams: 2000 }));
  });
});

describe('SalesOrders US-D03.44, the lot in the deliver dialog', () => {
  const order = ORDER({ status: 'confirmed' });
  const line = (id: string, description: string) => ({ id, itemId: `it_${id}`, description, qty: 3000, unitPriceMinor: 5000, taxCode: 'UST81', deliveredQty: 0, invoicedQty: 0, backorderQty: 0, outstandingQty: 3000 });
  const lot = (lotId: string, lotNumber: string, expiry: string, lineQty: number) => ({ lotId, lotNumber, expiry, serialId: null, serialNumber: null, qty: lineQty / 1000, lineQty });
  const base = {
    sales_order_list: ok({ salesOrders: [order] }),
    sales_order_get: ok({ salesOrder: order, lines: [line('sl_1', 'Rohmilchkäse'), line('sl_2', 'Holzregal')], deliveryNotes: [], invoiceIds: [], invoices: [] }),
    stock_on_hand: ok({ locations: [{ id: 'loc_1', name: 'Lager Bern', archived: false }] }),
    delivery_note_create: ok({ deliveryNote: { id: 'dn_9' } }),
    delivery_note_issue: ok({ deliveryNote: { id: 'dn_9' } }),
  };

  it('shows the lots at the place filled in with the suggestion, sends one line per lot and leaves the other line as it was', async () => {
    const user = userEvent.setup();
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    mount(
      canned({
        ...base,
        delivery_note_lots: ok({
          lines: [{ soLineId: 'sl_1', choices: [lot('lot_a', 'L-3', '2026-08-31', 2000), lot('lot_b', 'L-9', '2027-05-31', 5000)], suggested: [{ lotId: 'lot_a', serialId: null, qty: 2000 }, { lotId: 'lot_b', serialId: null, qty: 1000 }] }],
        }),
      }),
      asked,
    );
    await user.click(await openRow());
    await user.click(await screen.findByRole('button', { name: de.so.action.deliver }));
    const dialog = await screen.findByRole('dialog');
    const first = await within(dialog).findByRole('spinbutton', { name: `${de.so.field.qty} Rohmilchkäse L-3` });
    expect(first).toHaveValue(2);
    expect(within(dialog).getByText('haltbar bis 31.08.2026')).toBeInTheDocument();
    expect(within(dialog).getByText('2 am Lager')).toBeInTheDocument();
    const second = within(dialog).getByRole('spinbutton', { name: `${de.so.field.qty} Rohmilchkäse L-9` });
    await user.clear(first);
    await user.clear(second);
    await user.type(second, '3');
    await user.click(within(dialog).getByRole('button', { name: de.so.action.deliver }));
    await waitFor(() => expect(asked.find((a) => a.action === 'delivery_note_create')?.input.lines).toEqual([{ soLineId: 'sl_1', qty: 3000, lotId: 'lot_b' }, { soLineId: 'sl_2', qty: 3000 }]));
  });

  it('two rules ask two reasons, each under its notice, and the issue keeps both', async () => {
    const user = userEvent.setup();
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const short = { soLineId: 'sl_1', daysNeeded: 30, choices: [lot('lot_a', 'L-3', '2024-01-05', 3000)], suggested: [{ lotId: 'lot_a', serialId: null, qty: 3000 }] };
    mount(canned({ ...base, delivery_note_lots: ok({ lines: [short] }) }, { 'delivery_notes.old_ship_day': 'refuse', 'delivery_notes.ship_day_days': 92 as never, 'delivery_notes.days_left': 'refuse' }), asked);
    await user.click(await openRow());
    await user.click(await screen.findByRole('button', { name: de.so.action.deliver }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText(de.dn.field.shippedOn, { selector: 'input' }), '30.12.2023');
    await user.tab();
    await user.type(await within(dialog).findByRole('textbox', { name: de.so.deliver.reasonOldDay }), 'Nachtrag');
    await user.type(await within(dialog).findByRole('textbox', { name: de.so.deliver.reasonShort }), 'Besprochen');
    await user.click(within(dialog).getByRole('button', { name: de.so.action.deliver }));
    await waitFor(() =>
      expect(asked.find((a) => a.action === 'delivery_note_issue')?.input).toMatchObject({ allowOldShipDay: true, allowShortDated: true, overrideReason: 'Nachtrag; Besprochen' }),
    );
  });

  it('a serial number is a tick, and a place without any says so', async () => {
    const user = userEvent.setup();
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const serial = (serialId: string, serialNumber: string) => ({ lotId: null, lotNumber: null, expiry: null, serialId, serialNumber, qty: 1, lineQty: 1000 });
    mount(
      canned({
        ...base,
        delivery_note_lots: ok({
          lines: [
            { soLineId: 'sl_1', choices: [serial('se_1', 'KM-01'), serial('se_2', 'KM-02')], suggested: [{ lotId: null, serialId: 'se_1', qty: 1000 }] },
            { soLineId: 'sl_2', choices: [], suggested: [] },
          ],
        }),
      }),
      asked,
    );
    await user.click(await openRow());
    await user.click(await screen.findByRole('button', { name: de.so.action.deliver }));
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByRole('checkbox', { name: 'Rohmilchkäse KM-01' })).toBeChecked();
    await user.click(within(dialog).getByRole('checkbox', { name: 'Rohmilchkäse KM-02' }));
    expect(within(dialog).getByText(de.so.deliver.noLots)).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: de.so.action.deliver }));
    await waitFor(() => expect(asked.find((a) => a.action === 'delivery_note_create')?.input.lines).toEqual([{ soLineId: 'sl_1', qty: 1000, serialId: 'se_1' }, { soLineId: 'sl_1', qty: 1000, serialId: 'se_2' }]));
  });
});

describe('SalesOrders US-D03.44, serial numbers and a place that cannot be read', () => {
  const order = ORDER({ status: 'confirmed' });
  const serial = (id: string, reserved = false) => ({ lotId: null, lotNumber: null, expiry: null, serialId: id, serialNumber: id.toUpperCase(), qty: 1, reserved, lineQty: 4000 });
  const base = {
    sales_order_list: ok({ salesOrders: [order] }),
    sales_order_get: ok({ salesOrder: order, lines: [{ id: 'sl_1', itemId: 'it_1', description: 'Kaffeemaschine', qty: 8000, unitPriceMinor: 5000, taxCode: 'UST81', deliveredQty: 0, invoicedQty: 0, backorderQty: 0, outstandingQty: 8000 }], deliveryNotes: [], invoiceIds: [], invoices: [] }),
    delivery_note_create: ok({ deliveryNote: { id: 'dn_9' } }),
    delivery_note_issue: ok({ deliveryNote: { id: 'dn_9' } }),
  };

  it('a serial number that covers four units of the line is ticked when it is sent, and a tick sends all four', async () => {
    const user = userEvent.setup();
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    mount(
      canned({
        ...base,
        stock_on_hand: ok({ locations: [{ id: 'loc_1', name: 'Lager Bern', archived: false }] }),
        delivery_note_lots: ok({ lines: [{ soLineId: 'sl_1', choices: [serial('s1'), serial('s2'), serial('s3', true)], suggested: [{ lotId: null, serialId: 's1', qty: 4000 }] }] }),
      }),
      asked,
    );
    await user.click(await openRow());
    await user.click(await screen.findByRole('button', { name: de.so.action.deliver }));
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByRole('checkbox', { name: 'Kaffeemaschine S1' })).toBeChecked();
    expect(within(dialog).getByText(de.so.deliver.reserved)).toBeInTheDocument();
    await user.click(within(dialog).getByRole('checkbox', { name: 'Kaffeemaschine S1' }));
    await user.click(within(dialog).getByRole('checkbox', { name: 'Kaffeemaschine S2' }));
    await user.click(within(dialog).getByRole('button', { name: de.so.action.deliver }));
    await waitFor(() => expect(asked.find((a) => a.action === 'delivery_note_create')?.input.lines).toEqual([{ soLineId: 'sl_1', qty: 4000, serialId: 's2' }]));
  });

  it('lots that could not be read are read again when the engine asks for one, and another place clears the message', async () => {
    const user = userEvent.setup();
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    let reads = 0;
    mount(
      canned({
        ...base,
        stock_on_hand: ok({ locations: [{ id: 'loc_1', name: 'Lager Bern', archived: false }, { id: 'loc_2', name: 'Lager Thun', archived: false }] }),
        delivery_note_create: { status: 409, body: { ok: false, error: 'serial_required', position: 1 } },
        delivery_note_lots: (i) => {
          if (i.locationId === 'loc_2') return ok({ lines: [] });
          reads += 1;
          return reads === 1 ? { status: 409, body: { ok: false, error: 'invalid_reference' } } : ok({ lines: [{ soLineId: 'sl_1', choices: [serial('s1')], suggested: [] }] });
        },
      }),
      asked,
    );
    await user.click(await openRow());
    await user.click(await screen.findByRole('button', { name: de.so.action.deliver }));
    const dialog = await screen.findByRole('dialog');
    const place = async (to: string) => {
      await user.click(within(dialog).getByRole('combobox', { name: new RegExp(de.so.field.location) }));
      await user.click(await screen.findByRole('option', { name: to }));
    };
    await place('Lager Bern');
    expect(await within(dialog).findByText(de.so.error.invalid_reference)).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: de.so.action.deliver }));
    expect(await within(dialog).findByText(de.so.error.serial_required)).toBeInTheDocument();
    expect(await within(dialog).findByRole('checkbox', { name: 'Kaffeemaschine S1' })).not.toBeChecked();
    await place('Lager Thun');
    await waitFor(() => expect(within(dialog).queryByText(de.so.error.serial_required)).not.toBeInTheDocument());
  });
});

describe('SalesOrders W4, the delivery notice', () => {
  it('off (default): no notice icon; on: the icon sends delivery_note_notify, confirmed by the click', async () => {
    const user = userEvent.setup();
    const caps = { whoami: ok({ actor: 'studio', role: null, isMember: true, provisioned: true, memberId: 'm1', userId: 'u1', capabilities: ['read_sales', 'issue', 'send'] }) };
    const first = mount(canned(caps), []);
    await user.click(await openRow());
    await screen.findByText('PO-4711');
    expect(screen.queryByRole('button', { name: new RegExp(de.dn.action.notify) })).not.toBeInTheDocument();
    first.unmount();
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    mount(canned({ ...caps, delivery_note_notify: ok({ transmitted: true }) }, { 'delivery_notes.notify_customer': 'on' }), asked);
    await user.click(await openRow());
    await user.click(await screen.findByRole('button', { name: new RegExp(de.dn.action.notify) }));
    await waitFor(() => expect(asked.find((a) => a.action === 'delivery_note_notify')?.input).toMatchObject({ deliveryNoteId: 'dn_1', confirmed: true }));
  });
});

describe('SalesOrders W4, several Lieferscheine printed at once', () => {
  it('under bulk_bar the Lieferscheine tab picks issued notes and renders them in one call', async () => {
    const user = userEvent.setup();
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const order = ORDER({ deliveryNotes: [{ id: 'dn_1', number: 'LS-2026-0001', status: 'issued', shippedOn: '2026-07-10' }, { id: 'dn_2', number: 'LS-2026-0002', status: 'issued', shippedOn: '2026-07-11' }] });
    const transport = canned({
      sales_order_list: ok({ salesOrders: [order] }),
      delivery_note_render: ok({ notes: [{ deliveryNoteId: 'dn_1', ok: true, artifactDocumentId: 'f1' }, { deliveryNoteId: 'dn_2', ok: true, artifactDocumentId: 'f2' }], rendered: 2, refused: 0 }),
      files_get_content: ok({ contentBase64: 'JVBERg==' }),
    });
    mount(transport, asked, { 'sales_orders.bulk_bar': 'on' }, '/sales-orders?tab=lieferscheine');
    await user.click(await screen.findByRole('checkbox', { name: 'Lieferschein LS-2026-0001 auswählen' }));
    await user.click(await screen.findByRole('checkbox', { name: 'Lieferschein LS-2026-0002 auswählen' }));
    await user.click(await screen.findByRole('button', { name: de.dn.action.renderMany }));
    await waitFor(() => expect(asked.find((a) => a.action === 'delivery_note_render')?.input.deliveryNoteIds).toEqual(['dn_1', 'dn_2']));
  });
});

describe('SalesOrders US-D03.42, another item on the line', () => {
  const ITEMS = [{ id: 'item_1', name: 'Holzregal', defaultTaxCode: 'UST81' }, { id: 'item_2', name: 'Eichenregal', defaultTaxCode: 'UST81' }];
  const other = (itemId: string, name: string, free: number | null) => ({ itemId, name, free });
  const open = async (settings: Record<string, string>) => {
    const user = userEvent.setup();
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    mount(
      canned({
        list_items: ok({ items: ITEMS }),
        item_substitute_list: (input) => (input.itemId === 'item_1' ? ok({ item: other('item_1', 'Holzregal', 0), substitutes: [other('item_2', 'Eichenregal', 12)] }) : ok({ item: other('item_2', 'Eichenregal', 12), substitutes: [] })),
        sales_order_create: ok({ salesOrder: ORDER({ status: 'draft' }) }),
      }, settings),
      asked,
    );
    await user.click(await screen.findByRole('button', { name: de.so.action.new }));
    await user.click(await screen.findByRole('combobox', { name: de.so.field.item }));
    await user.click(await screen.findByRole('option', { name: 'Holzregal' }));
    return { user, asked };
  };

  it('off (default): the line offers nothing and nothing is read', async () => {
    const { asked } = await open({});
    expect(screen.queryByRole('button', { name: 'Ersatz für Holzregal' })).toBeNull();
    expect(asked.some((a) => a.action === 'item_substitute_list')).toBe(false);
  });

  it('on: names what is free, takes the other item with one click, and offers nothing where there is none', async () => {
    const { user } = await open({ 'items.substitutes': 'on' });
    await user.click(await screen.findByRole('button', { name: 'Ersatz für Holzregal' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Eichenregal 12 Stk. frei' }));
    expect(screen.getByRole('combobox', { name: de.so.field.item })).toHaveTextContent('Eichenregal');
    await waitFor(() => expect(screen.queryByRole('button', { name: /^Ersatz für/ })).toBeNull());
  });
});

describe('SalesOrders, the shared table (D311)', () => {
  const numbers = () => screen.getAllByRole('row').slice(1).map((r) => r.querySelector('th')?.textContent);
  const funnel = async (user: ReturnType<typeof userEvent.setup>, column: string, word: string) => {
    await user.click(screen.getByRole('button', { name: `Filter ${column}` }));
    await user.click(screen.getByRole('checkbox', { name: new RegExp(`^${word}`) }));
    await user.keyboard('{Escape}');
  };
  const two = () => [ORDER({ id: 'so_1', number: 'AU-2026-0001', status: 'draft' }), ORDER({ id: 'so_2', number: 'AU-2026-0002', status: 'confirmed' })];

  it('sorts by a head and filters by the funnel of the status', async () => {
    const user = userEvent.setup();
    mount(canned({ sales_order_list: ok({ salesOrders: two() }) }), []);
    await screen.findByText('AU-2026-0001');
    await user.click(screen.getByRole('button', { name: /^Nummer/ }));
    await user.click(screen.getByRole('button', { name: /^Nummer/ }));
    expect(numbers()).toEqual(['AU-2026-0002', 'AU-2026-0001']);
    await funnel(user, de.so.field.status, de.so.status.draft);
    expect(numbers()).toEqual(['AU-2026-0001']);
  });

  it('a bulk act takes the ticked orders a filter leaves, never a hidden one', async () => {
    const user = userEvent.setup();
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    mount(canned({ sales_order_list: ok({ salesOrders: two() }), sales_order_confirm: ok() }), asked, { 'sales_orders.bulk_bar': 'on' });
    await user.click(await screen.findByRole('checkbox', { name: de.so.bulk.selectAll }));
    await funnel(user, de.so.field.status, de.so.status.draft);
    expect(screen.getByText(/1 ausgewählt, ausgeblendet/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: de.so.bulk.confirm }));
    await screen.findByRole('list', { name: de.so.bulk.outcome });
    expect(asked.filter((x) => x.action === 'sales_order_confirm').map((x) => x.input.salesOrderId)).toEqual(['so_1']);
  });

  it('one print takes only the picked Lieferscheine a filter leaves', async () => {
    const user = userEvent.setup();
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const note = (id: string, number: string) => ({ id, number, status: 'issued', shippedOn: '2026-07-10' });
    mount(
      canned({
        sales_order_list: ok({
          salesOrders: [ORDER({ deliveryNotes: [note('dn_1', 'LS-2026-0001')] }), ORDER({ id: 'so_2', number: 'AU-2026-0002', deliveryNotes: [note('dn_2', 'LS-2026-0002')] })],
        }),
        delivery_note_render: ok({ notes: [] }),
      }),
      asked,
      { 'sales_orders.bulk_bar': 'on' },
      '/sales-orders?tab=lieferscheine',
    );
    await user.click(await screen.findByRole('checkbox', { name: de.dn.selectAll }));
    await funnel(user, de.dn.field.order, 'AU-2026-0002');
    expect(numbers()).toEqual(['LS-2026-0002']);
    await user.click(screen.getByRole('button', { name: de.dn.action.renderMany }));
    await waitFor(() => expect(asked.find((a) => a.action === 'delivery_note_render')?.input.deliveryNoteIds).toEqual(['dn_2']));
  });
});
