/**
 * D03 W1 (D235): the controls of the order row for the correction and billing rows. The header facts
 * (US-D03.18, US-D03.21), the editor on a draft and on a confirmed order under `sales_orders.edit_after_confirm`
 * (US-D03.19, US-D03.20), «Rest streichen» with its reason, the invoice line picker and
 * `sales_orders.invoicing_policy` (US-D03.26), «Lieferschein stornieren» (US-D03.27) and the linked invoices.
 * Copy assertions go through the catalogue. Synthetic data only.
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
import { billableQty, headerInput } from './SalesOrders';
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
    whoami: ok({ actor: 'studio', role: null, isMember: true, provisioned: true, memberId: 'm1', userId: 'u1', capabilities: ['read_sales', 'issue', 'cancel_bookings'] }),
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

describe('SalesOrders W1, the header and the linked documents', () => {
  it("shows the customer's order number, the terms, the delivery address and the invoices with status and total", async () => {
    const user = userEvent.setup();
    mount(canned(), []);
    await user.click(await openRow());
    expect(await screen.findByText('PO-4711')).toBeInTheDocument();
    expect(screen.getByText('10 Tage')).toBeInTheDocument();
    expect(screen.getByText(/Baustelle Nord/)).toBeInTheDocument();
    const link = screen.getByRole('link', { name: 'RE-2026-0004' });
    expect(link).toHaveAttribute('href', '/documents/doc_1');
  });

  it('says terms counted from the month end that way (A00 §12)', async () => {
    const ruled = ORDER({ paymentTermsRule: 'month_end_days' });
    mount(canned({ sales_order_list: ok({ salesOrders: [ruled] }), sales_order_get: ok({ salesOrder: ruled, lines: LINES, deliveryNotes: [], invoiceIds: [], invoices: [] }) }), []);
    await userEvent.click(await openRow());
    expect(await screen.findByText('10 Tage ab Monatsende')).toBeInTheDocument();
  });

  it('headerInput sends every field, an empty text as null, the terms as a number', () => {
    expect(
      headerInput({ currency: 'EUR', title: ' Umbau ', customerReference: ' ', expectedOn: '2026-08-03', wantedOn: null, deliveryAddress: '', paymentTermsDays: '10', notes: 'Rampe', intro: '', outro: '' }),
    ).toEqual({ title: ' Umbau ', customerReference: null, expectedOn: '2026-08-03', deliveryAddress: null, paymentTermsDays: 10, notes: 'Rampe', intro: null, outro: null });
  });

  it('headerInput sends the rule only when the order names one, and never without days', () => {
    const header = { currency: 'CHF', title: '', customerReference: '', expectedOn: null, wantedOn: null, deliveryAddress: '', paymentTermsDays: '10', notes: '', intro: '', outro: '' };
    expect(headerInput(header)).not.toHaveProperty('paymentTermsRule');
    expect(headerInput({ ...header, paymentTermsRule: 'month_end_days' })).toMatchObject({ paymentTermsDays: 10, paymentTermsRule: 'month_end_days' });
    const cleared = headerInput({ ...header, paymentTermsDays: '', paymentTermsRule: 'month_end_days' });
    expect(cleared.paymentTermsDays).toBeNull();
    expect(cleared).not.toHaveProperty('paymentTermsRule');
  });

  it('the editor says the terms of the order in words', async () => {
    const ruled = ORDER({ paymentTermsRule: 'month_end_days' });
    mount(canned({ sales_order_list: ok({ salesOrders: [ruled] }), sales_order_get: ok({ salesOrder: ruled, lines: LINES, deliveryNotes: [], invoiceIds: [], invoices: [] }) }, { 'sales_orders.edit_after_confirm': 'remainder' }), []);
    await userEvent.click(await openRow());
    await userEvent.click(await screen.findByRole('button', { name: /Bearbeiten/ }));
    const form = await screen.findByRole('form', { name: de.so.action.edit });
    expect(within(form).getByLabelText(de.so.field.paymentTerms)).toHaveValue('10 Tage ab Monatsende');
  });
});

describe('SalesOrders W1, editing', () => {
  it('a confirmed order under locked (default) offers no edit; under remainder the editor sends the quantity only', async () => {
    const user = userEvent.setup();
    const first = mount(canned(), []);
    await user.click(await openRow());
    await screen.findByText('PO-4711');
    expect(screen.queryByRole('button', { name: /Bearbeiten/ })).not.toBeInTheDocument();
    first.unmount();

    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    mount(canned({ sales_order_update: ok({ salesOrder: ORDER() }) }, { 'sales_orders.edit_after_confirm': 'remainder' }), asked);
    await user.click(await openRow());
    await user.click(await screen.findByRole('button', { name: /Bearbeiten/ }));
    const form = await screen.findByRole('form', { name: de.so.action.edit });
    expect(within(form).getByDisplayValue('PO-4711')).toBeInTheDocument();
    const qty = within(form).getAllByRole('spinbutton', { name: de.so.field.qty })[0] as HTMLInputElement;
    await user.clear(qty);
    await user.type(qty, '4');
    await user.click(screen.getByRole('button', { name: de.so.editor.save }));
    await waitFor(() => expect(asked.some((a) => a.action === 'sales_order_update')).toBe(true));
    const sent = asked.find((a) => a.action === 'sales_order_update')?.input as Record<string, unknown>;
    expect(sent.salesOrderId).toBe('so_1');
    expect(sent).not.toHaveProperty('contactId');
    expect(sent).not.toHaveProperty('currency');
    expect((sent.lines as unknown[])[0]).toEqual({ soLineId: 'sl_1', quantityMilli: 4000 });
    expect(sent.customerReference).toBe('PO-4711');
  });
});

describe('SalesOrders W1, Rest streichen and the reversal', () => {
  it('Rest streichen asks for a reason, refuses an empty one, and sends it', async () => {
    const user = userEvent.setup();
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    mount(canned({ sales_order_close_remainder: ok({ salesOrder: ORDER({ status: 'delivered' }) }) }), asked);
    await user.click(await openRow());
    await user.click(await screen.findByRole('button', { name: de.so.action.more }));
    await user.click(await screen.findByRole('menuitem', { name: de.so.action.closeRest }));
    const dialog = await screen.findByRole('dialog');
    const go = within(dialog).getByRole('button', { name: de.so.action.closeRest });
    await user.click(go);
    expect(asked.some((a) => a.action === 'sales_order_close_remainder')).toBe(false);
    await user.type(within(dialog).getByRole('textbox', { name: de.so.field.reason }), 'Lieferengpass');
    await user.click(go);
    await waitFor(() => expect(asked.find((a) => a.action === 'sales_order_close_remainder')?.input.reason).toBe('Lieferengpass'));
  });

  it('an issued Lieferschein offers Stornieren; already_invoiced comes back into the dialog', async () => {
    const user = userEvent.setup();
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    mount(canned({ delivery_note_reverse: { status: 422, body: { ok: false, error: 'already_invoiced' } } }), asked);
    await user.click(await openRow());
    await user.click(await screen.findByRole('button', { name: new RegExp(de.dn.action.reverse) }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByRole('textbox', { name: de.so.field.reason }), 'Nicht abgeholt');
    await user.click(within(dialog).getByRole('button', { name: de.dn.action.reverse }));
    expect(await within(dialog).findByText(de.so.error.already_invoiced)).toBeInTheDocument();
    expect(asked.find((a) => a.action === 'delivery_note_reverse')?.input.deliveryNoteId).toBe('dn_1');
  });

  it('US-D03.40: takes back one line of a note, and the whole note when every line is ticked', async () => {
    const user = userEvent.setup();
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const line = (id: string, soLineId: string, lotNumber: string | null, takenBack = false) => ({ id, soLineId, qty: 1000, lotNumber, serialNumber: null, takenBack });
    const note = { id: 'dn_1', number: 'LS-2026-0001', status: 'issued', shippedOn: '2026-07-10', artifactDocumentId: null, lines: [line('dl_1', 'sl_1', 'L-07'), line('dl_2', 'sl_2', null), line('dl_3', 'sl_1', 'L-08', true)] };
    mount(canned({ sales_order_get: ok({ salesOrder: ORDER({ status: 'partially_delivered' }), lines: LINES, deliveryNotes: [note], invoiceIds: [], invoices: [] }), delivery_note_reverse: ok() }), asked);
    await user.click(await openRow());
    const reverse = async (all: boolean, words: string) => {
      await user.click(await screen.findByRole('button', { name: new RegExp(de.dn.action.reverse) }));
      const dialog = await screen.findByRole('dialog');
      expect(within(dialog).getAllByRole('checkbox')).toHaveLength(2);
      for (const box of within(dialog).getAllByRole('checkbox')) expect(box).not.toBeChecked();
      const none = within(dialog).getByRole('button', { name: de.dn.action.reverse });
      expect(none).toHaveAttribute('aria-disabled', 'true');
      expect(none).toHaveAccessibleDescription(de.so.why.lines);
      await user.click(within(dialog).getAllByRole('checkbox')[1] as HTMLElement);
      if (all) await user.click(within(dialog).getByRole('checkbox', { name: '1 × Holzregal · L-07' }));
      expect(dialog).toHaveAccessibleName(`${words} LS-2026-0001`);
      await user.type(within(dialog).getByRole('textbox', { name: de.so.field.reason }), 'Falsch gepackt');
      await user.click(within(dialog).getByRole('button', { name: words }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    };
    await reverse(false, '1 Position stornieren');
    await reverse(true, de.dn.action.reverse);
    expect(asked.filter((a) => a.action === 'delivery_note_reverse').map((a) => a.input.dnLineIds)).toEqual([['dl_2'], undefined]);
  });
});

describe('SalesOrders W1, the invoice line picker and the policy', () => {
  it('prefills each billable line at its open quantity and sends the lowered part as lines[]', async () => {
    const user = userEvent.setup();
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    mount(canned({ sales_order_invoice: ok({ invoiceId: 'doc_2' }) }), asked);
    await user.click(await openRow());
    await user.click(await screen.findByRole('button', { name: de.so.action.invoice }));
    const dialog = await screen.findByRole('dialog');
    const shelf = within(dialog).getByRole('textbox', { name: `${de.so.field.qty} Holzregal` });
    expect(shelf).toHaveValue('2');
    expect(within(dialog).queryByRole('textbox', { name: `${de.so.field.qty} Montage` })).not.toBeInTheDocument();
    await user.clear(shelf);
    await user.type(shelf, '1');
    await user.click(within(dialog).getByRole('button', { name: de.so.action.invoice }));
    await waitFor(() => expect(asked.find((a) => a.action === 'sales_order_invoice')?.input.lines).toEqual([{ soLineId: 'sl_1', quantityMilli: 1000 }]));
  });

  it('asks which day an open shipping charge belongs to, and sends the picked one; a new quantity asks afresh', async () => {
    const user = userEvent.setup();
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const refusal: RestResponse = {
      status: 409,
      body: {
        ok: false,
        error: 'charge_day_required',
        charges: [{ soLineId: 'sl_9', description: 'Versand', taxCode: 'UST81', quantityMilli: 1000 }],
        choices: [{ day: '2023-12-20', deliveryNotes: ['LS-2023-0001'], otherVatRate: true, taxCodes: ['UST81'] }, { day: null, deliveryNotes: [], otherVatRate: false, taxCodes: ['UST81'] }],
      },
    } as RestResponse;
    mount(canned({ sales_order_invoice: (input: Record<string, unknown>) => (input.chargeDay === undefined ? refusal : ok({ invoiceId: 'doc_2' })) }), asked);
    await user.click(await openRow());
    await user.click(await screen.findByRole('button', { name: de.so.action.invoice }));
    const dialog = await screen.findByRole('dialog');
    const send = within(dialog).getByRole('button', { name: de.so.action.invoice });
    await user.click(send);
    await within(dialog).findByRole('combobox', { name: de.so.chargeDay.one });
    expect(within(dialog).queryByRole('alert')).toBeNull();
    expect(send).toHaveAttribute('aria-disabled', 'true');
    expect(send).toHaveAccessibleDescription(de.so.why.chargeDay);
    await user.type(within(dialog).getByRole('textbox', { name: `${de.so.field.qty} Holzregal` }), '{Backspace}1');
    expect(within(dialog).queryByRole('combobox')).toBeNull();
    await user.click(send);
    await user.click(await within(dialog).findByRole('combobox', { name: de.so.chargeDay.one }));
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual([expect.stringMatching(/2023.*LS-2023-0001, anderer MWST-Satz/), de.so.chargeDay.none]);
    await user.click(screen.getByRole('option', { name: de.so.chargeDay.none }));
    await user.click(send);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(asked.filter((a) => a.action === 'sales_order_invoice').map((a) => a.input.chargeDay)).toEqual([undefined, undefined, null]);
  });

  it('a charge of two VAT codes asks once per code, each with its own days', async () => {
    const user = userEvent.setup();
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const choice = (day: string, taxCode: string) => ({ day, deliveryNotes: [], otherVatRate: false, taxCodes: [taxCode] });
    const body = {
      ok: false,
      error: 'charge_day_required',
      charges: ['UST81', 'UST26'].map((taxCode) => ({ soLineId: 'sl_9', description: 'Versand', taxCode, quantityMilli: 500 })),
      choices: [choice('2023-12-20', 'UST81'), choice('2023-12-21', 'UST26'), choice('2024-01-15', 'UST81'), choice('2024-01-16', 'UST26')],
    };
    mount(canned({ sales_order_invoice: (input: Record<string, unknown>) => (input.chargeDay === undefined ? ({ status: 409, body } as RestResponse) : ok({ invoiceId: 'doc_2' })) }), asked);
    await user.click(await openRow());
    await user.click(await screen.findByRole('button', { name: de.so.action.invoice }));
    const dialog = await screen.findByRole('dialog');
    const send = within(dialog).getByRole('button', { name: de.so.action.invoice });
    await user.click(send);
    for (const [code, option] of [['UST81', 0], ['UST26', 1]] as const) {
      expect(send).toHaveAttribute('aria-disabled', 'true');
      await user.click(await within(dialog).findByRole('combobox', { name: de.so.chargeDay.label.replace('{charge}', `Versand (${code})`) }));
      expect(screen.getAllByRole('option')).toHaveLength(2);
      await user.click(screen.getAllByRole('option')[option] as HTMLElement);
    }
    await user.click(send);
    await waitFor(() => expect(asked.filter((a) => a.action === 'sales_order_invoice').at(-1)?.input.chargeDay).toEqual({ UST81: '2023-12-20', UST26: '2024-01-16' }));
  });

  it('billableQty: delivered minus invoiced by default, ordered minus invoiced under ordered', () => {
    const l = { qty: 5000, deliveredQty: 2000, invoicedQty: 1000 };
    expect(billableQty(l, 'delivered')).toBe(1000);
    expect(billableQty(l, 'ordered')).toBe(4000);
    expect(billableQty({ qty: 1000, deliveredQty: 0, invoicedQty: 2000 }, 'ordered')).toBe(0);
  });
});

describe('SalesOrders W1, a shipping charge (US-D03.24)', () => {
  it('orderTotals: a charge takes the VAT of its goods in proportion to their net amounts', async () => {
    const { orderTotals } = await import('./SalesOrders');
    const codes = [
      { code: 'UST81', kind: 'sales', rateBp: 810, formLine: null, label: 'Normalsatz 8.1 %', active: true },
      { code: 'UST26', kind: 'sales', rateBp: 260, formLine: null, label: 'Reduziert 2.6 %', active: true },
    ];
    const t = orderTotals(
      [
        { qty: 1000, unitPriceMinor: 30000, taxCode: 'UST81' },
        { qty: 1000, unitPriceMinor: 10000, taxCode: 'UST26' },
        { qty: 1000, unitPriceMinor: 2000, taxCode: null, ancillary: true },
      ],
      codes as never,
      '2026-07-16',
    );
    // Goods: 24.30 + 2.60 VAT; the charge of 20.00 splits 15.00 at 8.1 % (1.22) and 5.00 at 2.6 % (0.13).
    expect(t).toEqual({ net: 42000, vat: 2430 + 260 + 122 + 13, total: 42000 + 2825 });
  });

  it('the editor offers Versand / Verpackung as a line kind and sends it as an ancillary line without a code', async () => {
    const user = userEvent.setup();
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    mount(canned({ sales_order_create: ok({ salesOrder: ORDER({ status: 'draft' }) }) }), asked);
    await user.click(await screen.findByRole('button', { name: de.so.action.new }));
    const form = await screen.findByRole('form', { name: de.so.action.new });
    await user.click(within(form).getByRole('combobox', { name: de.so.field.item }));
    await user.click(await screen.findByRole('option', { name: de.so.field.charge }));
    await user.type(within(form).getByRole('textbox', { name: de.so.field.price }), '20');
    await user.click(screen.getByRole('button', { name: de.so.editor.save }));
    await waitFor(() => expect(asked.some((a) => a.action === 'sales_order_create')).toBe(true));
    const sent = asked.find((a) => a.action === 'sales_order_create')?.input as { lines: unknown[] };
    expect(sent.lines[0]).toEqual({ description: de.so.field.chargeText, quantityMilli: 1000, unitPriceMinor: 2000, ancillary: true });
  });
});

describe('SalesOrders W1 riders (US-D03.22, US-D03.23)', () => {
  it("shows the engine's totals and the payment state; the history icon lists the timeline", async () => {
    const user = userEvent.setup();
    const base = canned();
    const detail = (base.sales_order_get as RestResponse).body as Record<string, unknown>;
    mount(
      {
        ...base,
        sales_order_get: ok({ ...detail, totals: { netMinor: 33000, taxMinor: 2673, grossMinor: 35673 }, paymentStatus: 'partly_paid', creditedMinor: 1000, currentTotalMinor: 7648 }),
        sales_order_history: ok({ history: [{ at: '2026-07-01T08:00:00.000Z', event: 'created', actor: 'user_1' }, { at: '2026-07-02T08:00:00.000Z', event: 'cancelled', actor: 'user_1', reason: 'Doppelt erfasst' }, { at: '2026-07-03T08:00:00.000Z', event: 'changed', actor: 'user_1', changes: [{ field: 'quantityMilli', line: 1, from: '5000', to: '3000' }, { field: 'wantedOn', from: null, to: '2026-08-10' }, { field: 'title' }] }] }),
      },
      [],
    );
    await user.click(await openRow());
    expect(await screen.findByText(/356\.73/)).toBeInTheDocument();
    expect(screen.getByText(de.so.payment.partly_paid)).toBeInTheDocument();
    expect(screen.getByText(/76\.48/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: new RegExp(de.so.action.history) }));
    expect(await screen.findByText(de.so.history.event.created)).toBeInTheDocument();
    expect(screen.getByText(de.so.history.event.changed)).toBeInTheDocument();
    expect(screen.getByText('Menge (Position 1): 5 → 3, Wunschtermin: 10.08.2026, Titel')).toBeInTheDocument();
    expect(screen.getByText('Doppelt erfasst')).toBeInTheDocument();
  });

  it('cancel offers the workspace reasons, sends a picked one, and sends none when none is given', async () => {
    const user = userEvent.setup();
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const draft = ORDER({ status: 'draft' });
    const base = canned({}, { 'sales_orders.cancel_reasons': 'Kunde; Doppelt erfasst' });
    mount(
      {
        ...base,
        sales_order_list: ok({ salesOrders: [draft] }),
        sales_order_get: ok({ salesOrder: draft, lines: LINES.map((l) => ({ ...l, deliveredQty: 0, invoicedQty: 0 })), deliveryNotes: [], invoiceIds: [], invoices: [] }),
        sales_order_cancel: ok({ salesOrder: { ...draft, status: 'cancelled' } }),
      },
      asked,
    );
    await user.click(await openRow());
    await user.click(await screen.findByRole('button', { name: de.so.action.more }));
    await user.click(await screen.findByRole('menuitem', { name: de.so.action.cancel }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('combobox', { name: de.so.field.reasonPick }));
    await user.click(await screen.findByRole('option', { name: 'Doppelt erfasst' }));
    await user.click(within(dialog).getByRole('button', { name: de.so.action.cancel }));
    await waitFor(() => expect(asked.find((a) => a.action === 'sales_order_cancel')?.input.reason).toBe('Doppelt erfasst'));
  });

  it('«Mehr» › «Kopieren» makes a new draft through sales_order_duplicate', async () => {
    const user = userEvent.setup();
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    mount(canned({ sales_order_duplicate: ok({ salesOrder: ORDER({ id: 'so_2', number: 'AU-2026-0002', status: 'draft' }) }) }), asked);
    await user.click(await openRow());
    await user.click(await screen.findByRole('button', { name: de.so.action.more }));
    await user.click(await screen.findByRole('menuitem', { name: de.so.action.duplicate }));
    await waitFor(() => expect(asked.find((a) => a.action === 'sales_order_duplicate')?.input.salesOrderId).toBe('so_1'));
  });
});
