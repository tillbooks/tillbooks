/**
 * D03 US-D03.48 to US-D03.51 in the Studio: an archived customer, a ship day far back, the paper and the parcel of a
 * note, and two people changing one order. Synthetic data only.
 */
import { beforeEach, describe, it, expect, vi } from 'vitest';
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
import { DeliverDialog, type DeliverRequest } from './DeliverDialog';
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

const refuse = (error: string, more: Record<string, unknown> = {}): RestResponse => ({ status: 409, body: { ok: false, error, ...more } });
const ORDER = { id: 'so_1', number: 'AU-2026-0001', contactId: 'contact_1', status: 'draft', currency: 'CHF', customerReference: 'PO-4711' };
const LINES = [{ id: 'sl_1', itemId: null, description: 'Holzregal', qty: 5000, unitPriceMinor: 5000, taxCode: 'UST81', deliveredQty: 0, invoicedQty: 0, backorderQty: 0, outstandingQty: 5000 }];
const NOTE = { id: 'dn_1', number: 'LS-2026-0001', status: 'issued', shippedOn: '2026-07-10', artifactDocumentId: null, shipping: { carrier: 'Velokurier', trackingNumber: null, trackingUrl: null, packages: 2, weightGrams: 1500 } };

function canned(over: Canned = {}, notes: unknown[] = [NOTE]): Canned {
  return {
    whoami: ok({ actor: 'studio', role: null, isMember: true, provisioned: true, memberId: 'm1', userId: 'u1', capabilities: ['read_sales', 'issue'] }),
    sales_order_list: ok({ salesOrders: [ORDER] }),
    sales_order_get: ok({ salesOrder: ORDER, version: 'v1', lines: LINES, deliveryNotes: notes, invoiceIds: [], invoices: [] }),
    sales_order_backorders: ok({ backorders: [] }),
    list_contacts: ok({ contacts: [{ id: 'contact_1', name: 'Bäckerei Moser AG' }] }),
    list_items: ok({ items: [] }),
    stock_on_hand: ok({ locations: [] }),
    settings_get: (input) => ok({ setting: { key: input.key, value: null } }),
    ...over,
  };
}
type Asked = Array<{ action: string; input: Record<string, unknown> }>;
const inputs = (asked: Asked, action: string) => asked.filter((a) => a.action === action).map((a) => a.input);
const openRow = async (user: ReturnType<typeof userEvent.setup>) => user.click(await screen.findByRole('button', { name: 'Auftrag AU-2026-0001 öffnen: Aufklappen' }));

beforeEach(() => {
  vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:x'), revokeObjectURL: vi.fn() }));
});

describe('US-D03.51, two people change one order', () => {
  it('sends the version it read, says so when the order was changed, and reads the order again', async () => {
    const user = userEvent.setup();
    const asked: Asked = [];
    mount(canned({ sales_order_update: refuse('order_changed', { version: 'v2' }) }), asked);
    await openRow(user);
    await user.click(await screen.findByRole('button', { name: /Bearbeiten/ }));
    const reads = inputs(asked, 'sales_order_get').length;
    await user.click(screen.getByRole('button', { name: de.so.editor.save }));
    expect((await screen.findAllByText(de.so.error.order_changed)).length).toBeGreaterThan(0);
    expect(inputs(asked, 'sales_order_update')[0]).toMatchObject({ salesOrderId: 'so_1', expectedVersion: 'v1' });
    expect(inputs(asked, 'sales_order_get').length).toBeGreaterThan(reads);
  });
});

describe('US-D03.48, an archived customer', () => {
  it('ask: the copy asks for the reason and runs again with it; closing the question leaves the refusal', async () => {
    const user = userEvent.setup();
    const asked: Asked = [];
    mount(
      canned({
        sales_order_duplicate: (i) => (i.overrideReason === undefined ? refuse('contact_archived', { overrideWith: 'overrideReason' }) : ok({ salesOrder: ORDER, warnings: [{ code: 'contact_archived', contactId: 'contact_1' }] })),
      }),
      asked,
    );
    await openRow(user);
    const copy = async () => {
      await user.click(await screen.findByRole('button', { name: de.so.action.more }));
      await user.click(await screen.findByRole('menuitem', { name: de.so.action.duplicate }));
    };
    await copy();
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: de.so.editor.discard }));
    expect(await screen.findByText(de.so.error.contact_archived)).toBeInTheDocument();
    expect(inputs(asked, 'sales_order_duplicate')).toHaveLength(1);

    await copy();
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByRole('textbox', { name: de.so.field.reason }), 'Letzte Lieferung');
    await user.click(within(dialog).getByRole('button', { name: de.so.editor.save }));
    await waitFor(() => expect(inputs(asked, 'sales_order_duplicate')).toHaveLength(3));
    expect(inputs(asked, 'sales_order_duplicate')[2]).toMatchObject({ overrideReason: 'Letzte Lieferung' });
    expect(await screen.findByText(de.so.archivedCustomer)).toBeInTheDocument();
    expect(screen.queryByText(de.so.error.contact_archived)).not.toBeInTheDocument();
  });
});

describe('US-D03.50, the paper and the parcel', () => {
  it('a draft note prints its preview', async () => {
    const user = userEvent.setup();
    const asked: Asked = [];
    mount(canned({ delivery_note_render: ok({ filed: false, preview: { base64: btoa('%PDF-1.4'), mime: 'application/pdf' } }) }, [{ ...NOTE, status: 'draft' }]), asked);
    await openRow(user);
    await user.click(await screen.findByRole('button', { name: new RegExp(de.dn.action.preview) }));
    await waitFor(() => expect(URL.createObjectURL).toHaveBeenCalled());
    expect(inputs(asked, 'delivery_note_render')[0]).toMatchObject({ deliveryNoteId: 'dn_1', preview: true });
  });

  it('an issued note takes the parcel later: each field is stored when it is left, an emptied one as null', async () => {
    const user = userEvent.setup();
    const asked: Asked = [];
    mount(canned({ delivery_note_set_shipping: ok({}) }), asked, { 'sales_orders.parcel_fields': 'on' });
    await openRow(user);
    await user.click(await screen.findByRole('button', { name: `${de.so.action.more} LS-2026-0001` }));
    await user.click(await screen.findByRole('menuitem', { name: de.dn.action.parcel }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('textbox', { name: de.dn.field.weightKg })).toHaveValue('1.5');
    await user.clear(within(dialog).getByRole('textbox', { name: de.dn.field.carrier }));
    await user.type(within(dialog).getByRole('textbox', { name: de.dn.field.trackingNumber }), 'VK-77');
    const packages = within(dialog).getByRole('spinbutton', { name: de.dn.field.packages });
    await user.clear(packages);
    await user.type(packages, '0');
    await user.tab();
    expect(packages).toHaveAttribute('aria-invalid', 'true');
    expect(within(dialog).getByRole('alert')).toBeInTheDocument();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(inputs(asked, 'delivery_note_set_shipping')).toHaveLength(2));
    const sent = inputs(asked, 'delivery_note_set_shipping').map(({ idempotencyKey, workspaceId, ...rest }) => {
      expect([typeof idempotencyKey, workspaceId]).toEqual(['string', 'ws_test']);
      return rest;
    });
    expect(sent).toEqual([{ deliveryNoteId: 'dn_1', carrier: null }, { deliveryNoteId: 'dn_1', trackingNumber: 'VK-77' }]);
  });

  it('without the parcel fields (default) the row offers no parcel', async () => {
    const user = userEvent.setup();
    mount(canned(), []);
    await openRow(user);
    await screen.findByRole('button', { name: new RegExp(de.dn.action.render) });
    expect(screen.queryByRole('button', { name: new RegExp(`${de.so.action.more} LS-`) })).not.toBeInTheDocument();
  });
});

describe('US-D03.49, a ship day far back', () => {
  const dialog = (mode: string, sent: DeliverRequest[]) =>
    render(
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <DeliverDialog
            orderNumber="AU-2026-0001"
            lines={[{ id: 'sl_1', name: 'Holzregal', openQty: 5000 }]}
            locations={[{ id: 'loc_1', name: 'Lager' }]}
            oldShipDay={{ mode, days: 92 }}
            onDeliver={async (r) => {
              sent.push(r);
              return null;
            }}
            onClose={() => {}}
            errorText={(e) => e.error}
          />
        </WorkspaceProvider>
      </I18nProvider>,
    );
  const typeDay = async (user: ReturnType<typeof userEvent.setup>, day: string) => {
    const field = screen.getByLabelText(de.dn.field.shippedOn, { selector: 'input' });
    await user.clear(field);
    await user.type(field, day);
    await user.tab();
  };

  it('warn: the word stands before the press and the delivery goes out as typed', async () => {
    const user = userEvent.setup();
    const sent: DeliverRequest[] = [];
    dialog('warn', sent);
    expect(screen.queryByText(de.so.deliver.oldDay)).not.toBeInTheDocument();
    await typeDay(user, '30.12.2023');
    expect(await screen.findByText(de.so.deliver.oldDay)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: de.so.action.deliver }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ shippedOn: '2023-12-30' });
    expect(sent[0]).not.toHaveProperty('oldShipDayReason');
  });

  it('refuse: the reason is asked in the dialog, before a note is drafted', async () => {
    const user = userEvent.setup();
    const sent: DeliverRequest[] = [];
    dialog('refuse', sent);
    await typeDay(user, '30.12.2023');
    const reason = await screen.findByRole('textbox', { name: de.so.deliver.reasonOldDay });
    expect(reason).toBeRequired();
    await user.click(screen.getByRole('button', { name: de.so.action.deliver }));
    expect(sent).toHaveLength(0);
    expect(reason).toHaveAttribute('aria-invalid', 'true');
    await user.type(reason, 'Nachtrag');
    await user.click(screen.getByRole('button', { name: de.so.action.deliver }));
    await waitFor(() => expect(sent[0]).toMatchObject({ oldShipDayReason: 'Nachtrag' }));
  });
});

describe('US-D03.55, enough days left for the customer', () => {
  const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
  const lot = (id: string, expiry: string | null, lineQty = 5000) => ({ lotId: id, lotNumber: `L-${id}`, expiry, serialId: null, serialNumber: null, lineQty });
  const dialog = (asksShortDated: boolean, sent: DeliverRequest[]) =>
    render(
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <DeliverDialog
            orderNumber="AU-2026-0001"
            lines={[{ id: 'sl_1', name: 'Hafermilch', openQty: 5000 }]}
            locations={[{ id: 'loc_1', name: 'Lager' }]}
            readLots={readShort}
            asksShortDated={asksShortDated}
            onDeliver={async (r) => {
              sent.push(r);
              return null;
            }}
            onClose={() => {}}
            errorText={(e) => e.error}
          />
        </WorkspaceProvider>
      </I18nProvider>,
    );
  const readShort = async () => [{ soLineId: 'sl_1', daysNeeded: 30, choices: [lot('a', day(10)), lot('b', day(300), 3000), lot('c', null), lot('d', day(-9))], suggested: [{ lotId: 'b', serialId: null, qty: 3000 }] }];
  const short = /der Kunde braucht 30/;

  it('names the short lot and asks the reason only when one is taken', async () => {
    const user = userEvent.setup();
    const sent: DeliverRequest[] = [];
    dialog(true, sent);
    expect(await screen.findAllByText(short)).toHaveLength(1);
    expect(screen.getAllByText(de.so.deliver.expired)).toHaveLength(1);
    expect(screen.queryByRole('textbox', { name: de.so.deliver.reasonShort })).not.toBeInTheDocument();
    await user.type(screen.getByRole('spinbutton', { name: /L-a/ }), '2');
    const reason = await screen.findByRole('textbox', { name: de.so.deliver.reasonShort });
    expect(reason).toBeRequired();
    expect(screen.getByText(short).compareDocumentPosition(reason)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    await user.click(screen.getByRole('button', { name: de.so.action.deliver }));
    expect(sent).toHaveLength(0);
    await user.type(reason, 'Mit dem Kunden besprochen');
    await user.click(screen.getByRole('button', { name: de.so.action.deliver }));
    await waitFor(() => expect(sent[0]).toMatchObject({ shortDatedReason: 'Mit dem Kunden besprochen' }));
    expect(sent[0]).not.toHaveProperty('oldShipDayReason');
  });

  it('says it without asking where the book only warns', async () => {
    const user = userEvent.setup();
    const sent: DeliverRequest[] = [];
    dialog(false, sent);
    await user.type(await screen.findByRole('spinbutton', { name: /L-a/ }), '2');
    await user.click(screen.getByRole('button', { name: de.so.action.deliver }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).not.toHaveProperty('shortDatedReason');
  });

  it('a draft note with two rules in the way asks for both, one after the other, and says both', async () => {
    const user = userEvent.setup();
    const asked: Asked = [];
    const draft = { ...NOTE, status: 'draft', shippedOn: '2023-12-30' };
    mount(canned({ delivery_note_issue: (i) => (i.allowOldShipDay !== true ? refuse('ship_day_old') : i.allowShortDated !== true ? refuse('lot_short_dated') : ok({ deliveryNote: { ...draft, status: 'issued' } })) }, [draft]), asked);
    await openRow(user);
    await user.click(await screen.findByRole('button', { name: new RegExp(`^${de.dn.action.issue}`) }));
    for (const [title, words] of [[de.so.error.ship_day_old, 'Nachtrag'], [de.so.error.lot_short_dated, 'Besprochen']] as const) {
      const dlg = await screen.findByRole('dialog', { name: title });
      await user.type(within(dlg).getByRole('textbox', { name: de.so.field.reason }), words);
      await user.click(within(dlg).getByRole('button', { name: de.dn.action.issue }));
    }
    await waitFor(() => expect(inputs(asked, 'delivery_note_issue')).toHaveLength(3));
    expect(inputs(asked, 'delivery_note_issue')[2]).toMatchObject({ allowOldShipDay: true, allowShortDated: true, overrideReason: 'Nachtrag; Besprochen' });
  });
});

describe('US-D03.52, what the quote says beside its lines', () => {
  const second = { ...LINES[0], id: 'sl_2', description: 'Lack' };
  const TITLED = { ...ORDER, title: 'Umbau Küche' };
  const table = [
    { kind: 'group', label: 'Arbeit', body: null },
    { kind: 'line', soLineId: 'sl_1' },
    { kind: 'text', label: null, body: 'Zwei Personen' },
    { kind: 'group', label: 'Intern', body: null, hidden: true },
    { kind: 'group', label: 'Material', body: null },
    { kind: 'line', soLineId: 'sl_2' },
  ];

  it('shows the title and the headings over their lines, and sends the title back with an edit', async () => {
    const user = userEvent.setup();
    const asked: Asked = [];
    mount(canned({ sales_order_get: ok({ salesOrder: TITLED, version: 'v1', lines: [LINES[0], second], table, deliveryNotes: [], invoiceIds: [], invoices: [] }), sales_order_update: ok({ salesOrder: TITLED }) }), asked);
    await openRow(user);
    expect(await screen.findByText('Umbau Küche')).toBeInTheDocument();
    const order = [screen.getByText('Arbeit'), screen.getByText('Holzregal'), screen.getByText('Material'), screen.getByText('Lack')];
    for (let i = 1; i < order.length; i += 1) expect((order[i - 1] as Node).compareDocumentPosition(order[i] as Node) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByText('Intern')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Bearbeiten/ }));
    const title = screen.getByRole('textbox', { name: de.so.field.title });
    await user.clear(title);
    await user.type(title, 'Umbau Bad');
    await user.click(screen.getByRole('button', { name: de.so.editor.save }));
    await waitFor(() => expect(inputs(asked, 'sales_order_update')[0]).toMatchObject({ title: 'Umbau Bad' }));
  });

  it('an order without headings keeps its plain table', async () => {
    const user = userEvent.setup();
    mount(canned(), []);
    await openRow(user);
    expect(await screen.findByText('Holzregal')).toBeInTheDocument();
    expect(screen.queryByText(de.so.field.title)).not.toBeInTheDocument();
  });
});

describe('US-D03.53, the ship day of a draft note', () => {
  const draft = { ...NOTE, status: 'draft', shippedOn: '2023-12-30' };
  it('refuse: the issue of the draft asks for the reason and runs again with it', async () => {
    const user = userEvent.setup();
    const asked: Asked = [];
    mount(canned({ delivery_note_issue: (i) => (i.allowOldShipDay === true ? ok({ deliveryNote: { ...draft, status: 'issued' } }) : refuse('ship_day_old', { overrideWith: 'allowOldShipDay' })) }, [draft]), asked);
    await openRow(user);
    await user.click(await screen.findByRole('button', { name: new RegExp(de.dn.action.issue) }));
    const dialog = await screen.findByRole('dialog', { name: de.so.error.ship_day_old });
    await user.type(within(dialog).getByRole('textbox', { name: de.so.field.reason }), 'Nachtrag');
    await user.click(within(dialog).getByRole('button', { name: de.dn.action.issue }));
    await waitFor(() => expect(inputs(asked, 'delivery_note_issue')).toHaveLength(2));
    expect(inputs(asked, 'delivery_note_issue')[1]).toMatchObject({ deliveryNoteId: 'dn_1', allowOldShipDay: true, overrideReason: 'Nachtrag' });
  });
});

describe('US-J01.15, a lot whose last day is no date', () => {
  it('the refused issue of a note says so in its own words', async () => {
    const user = userEvent.setup();
    const asked: Asked = [];
    mount(canned({ delivery_note_issue: refuse('lot_day_unreadable', { lotId: 'lot_1' }) }, [{ ...NOTE, status: 'draft' }]), asked);
    await openRow(user);
    await user.click(await screen.findByRole('button', { name: new RegExp(de.dn.action.issue) }));
    expect(await screen.findByText(de.so.error.lot_day_unreadable)).toBeInTheDocument();
  });
});
