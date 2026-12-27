/**
 * A draft order for a blocked customer (story O6, the owner's pick «In der Tabelle», 25.12.2026): said beside the
 * customer before the confirmation, one pick from the company's reasons, and the confirmation carries exactly that.
 *
 * The engine is a stand-in that records every call. Every name is invented.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { CapabilitiesProvider } from '../../lib/CapabilitiesProvider';
import { PrefsProvider, PrefsStore } from '../../lib/prefs';
import SalesOrders from './index';

type Input = Record<string, unknown>;
const ok = (data: Input = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });

const BLOCKED = { state: 'blocked', block: { scope: 'orders', reason: 'Zahlt nicht', by: 'u1', at: '2026-11-03T09:00:00.000Z' }, pausedFrom: null, pausedTo: null, activeUntil: null, creditLimitMinor: null, baseCurrency: 'CHF', overdueMinor: 1479440 };
const asks = (over: Input = {}) => ({ documentType: 'order', refused: false, needsReason: true, overrideReasons: ['payment_on_the_way', 'pays_in_advance', 'Vorkasse erhalten'], reasons: [{ code: 'customer_blocked', scope: 'orders' }], ...over });

function engine(standing: Input, capabilities = ['read_sales', 'issue']) {
  const calls: { action: string; input: Input }[] = [];
  const order = { id: 'so_1', number: 'AU-2026-0001', contactId: 'contact_1', status: 'draft', currency: 'CHF' };
  const answers: Record<string, (input: Input) => RestResponse> = {
    whoami: () => ok({ actor: 'studio', role: null, isMember: true, provisioned: true, memberId: 'm1', userId: 'u1', capabilities }),
    sales_order_list: () => ok({ salesOrders: [order] }),
    sales_order_get: () => ok({ salesOrder: order, lines: [{ id: 'sl_1', itemId: null, description: 'Montage', qty: 2000, unitPriceMinor: 12000, deliveredQty: 0, invoicedQty: 0, backorderQty: 0, outstandingQty: 2000 }], deliveryNotes: [], invoiceIds: [] }),
    sales_order_backorders: () => ok({ backorders: [] }),
    list_contacts: () => ok({ contacts: [{ id: 'contact_1', name: 'Muster Holzbau AG' }] }),
    list_items: () => ok({ items: [] }),
    stock_on_hand: () => ok({ locations: [] }),
    contacts_standing: () => ok(standing),
    sales_order_confirm: () => ok({ salesOrder: { ...order, status: 'confirmed' } }),
  };
  const client = new TillClient(async (action, input) => {
    calls.push({ action, input: input ?? {} });
    return answers[action]?.(input ?? {}) ?? { status: 404, body: { ok: false, error: 'unknown_action' } };
  });
  return { client, calls, answers, sent: (action: string) => calls.filter((c) => c.action === action).map((c) => c.input) };
}

async function show(e: ReturnType<typeof engine>) {
  render(
    <TillClientProvider client={e.client}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws">
          <CapabilitiesProvider>
            <MemoryRouter>
              <PrefsProvider store={new PrefsStore(null, null, { useCache: false })}>
                <SalesOrders />
              </PrefsProvider>
            </MemoryRouter>
          </CapabilitiesProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
  await userEvent.click(await screen.findByRole('button', { name: 'Auftrag AU-2026-0001 öffnen: Aufklappen' }));
  return screen.findByRole('button', { name: 'Auftrag bestätigen' }).catch(() => null);
}
const confirm = () => screen.getByRole('button', { name: 'Auftrag bestätigen' });

afterEach(cleanup);

describe('the opened order on the phone', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('stacks its lines, the amount beside the name, and says the net among the totals; no table of lines', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('max-width: 767px'), media: query, addEventListener: () => undefined, removeEventListener: () => undefined }));
    const e = engine({ ...BLOCKED });
    e.answers.sales_order_get = () => ok({
      salesOrder: { id: 'so_1', number: 'AU-2026-0001', contactId: 'contact_1', status: 'confirmed', currency: 'CHF' },
      lines: [
        { id: 'l1', description: 'Tischplatte Eiche', qty: 4000, unitPriceMinor: 47500, taxCode: null, deliveredQty: 0, invoicedQty: 0, backorderQty: 0 },
        { id: 'l2', description: 'Montage', qty: 2000, unitPriceMinor: 15000, taxCode: null, deliveredQty: 2000, invoicedQty: 0, backorderQty: 0 },
      ],
      deliveryNotes: [], invoiceIds: [],
    });
    await show(e);
    const lines = await screen.findByRole('list', { name: 'Positionen' });
    const [top, work] = within(lines).getAllByRole('listitem');
    expect(top).toHaveTextContent(/^Tischplatte EicheCHF 1.900\.00Menge:4Einzelpreis:CHF 475\.00/);
    // Nothing delivered is not said; what was delivered is.
    expect(top).not.toHaveTextContent('Geliefert');
    expect(work).toHaveTextContent('Geliefert:2');
    expect(screen.queryByRole('table', { name: 'Positionen' })).not.toBeInTheDocument();
    expect(screen.getByText('Netto').parentElement).toHaveTextContent(/CHF 2.200\.00/);
  });
});

describe('a draft order for a blocked customer', () => {
  it('says it beside the customer, asks what confirming this draft will be told, and confirms only with the reason picked', async () => {
    const e = engine({ ...BLOCKED, newDocument: asks() });
    await show(e);
    expect(await screen.findByText('gesperrt seit 03.11.2026')).toBeInTheDocument();
    expect(e.sent('contacts_standing')[0]).toMatchObject({ workspaceId: 'ws', contactId: 'contact_1', documentType: 'order', salesOrderId: 'so_1' });

    // The lock and the words stand beside the customer; the reason and what is overdue on the line below.
    const mark = screen.getByText('gesperrt seit 03.11.2026');
    expect(mark.querySelector('svg')).not.toBeNull();
    expect(mark.closest('dl')).toHaveTextContent('KundeMuster Holzbau AGgesperrt seit 03.11.2026');
    const list = screen.getByRole('combobox', { name: 'Trotzdem, weil' });
    expect(list).toHaveTextContent('Grund wählen');
    expect(list.closest('dl')).toHaveTextContent(/Trotzdem, weil.*ÜberfälligCHF 14.794\.40/);

    // Not possible yet: in reach, says why, sends nothing.
    expect(confirm()).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(confirm());
    expect(e.sent('sales_order_confirm')).toHaveLength(0);

    await userEvent.click(screen.getByRole('combobox', { name: 'Trotzdem, weil' }));
    expect(screen.getByRole('option', { name: 'Zahlung ist unterwegs' })).toBeInTheDocument();
    // A reason of the company's own is offered as written.
    expect(screen.getByRole('option', { name: 'Vorkasse erhalten' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('option', { name: 'Zahlt im Voraus' }));
    expect(screen.getByRole('combobox', { name: 'Trotzdem, weil' })).toHaveTextContent('Zahlt im Voraus');
    expect(confirm()).not.toHaveAttribute('aria-disabled');
    await userEvent.click(confirm());
    await waitFor(() => expect(e.sent('sales_order_confirm')).toHaveLength(1));
    expect(e.sent('sales_order_confirm')[0]).toMatchObject({ salesOrderId: 'so_1', overrideCustomer: true, overrideReason: 'Zahlt im Voraus' });
    expect(await screen.findByText('Auftrag bestätigt, Grund: Zahlt im Voraus')).toBeInTheDocument();
  });

  it('a confirmed order keeps the mark beside the customer and asks for no reason', async () => {
    const e = engine({ ...BLOCKED });
    e.answers.sales_order_get = () => ok({ salesOrder: { id: 'so_1', number: 'AU-2026-0001', contactId: 'contact_1', status: 'confirmed', currency: 'CHF' }, lines: [], deliveryNotes: [], invoiceIds: [] });
    await show(e);
    expect(await screen.findByText('gesperrt seit 03.11.2026')).toBeInTheDocument();
    expect(e.sent('contacts_standing')[0]).not.toHaveProperty('salesOrderId');
    expect(screen.queryByRole('combobox', { name: 'Trotzdem, weil' })).not.toBeInTheDocument();
  });

  it('a second question on the same confirm adds its reason: the one picked for the block is not replaced', async () => {
    const e = engine({ ...BLOCKED, newDocument: asks() });
    e.answers.sales_order_confirm = (input) =>
      String(input.overrideReason).includes('Letzte Lieferung')
        ? ok({ salesOrder: { id: 'so_1', number: 'AU-2026-0001', contactId: 'contact_1', status: 'confirmed', currency: 'CHF' } })
        : { status: 409, body: { ok: false, error: 'contact_archived', overrideWith: 'overrideReason' } };
    await show(e);
    await userEvent.click(await screen.findByRole('combobox', { name: 'Trotzdem, weil' }));
    await userEvent.click(screen.getByRole('option', { name: 'Zahlt im Voraus' }));
    await userEvent.click(confirm());
    const dialog = await screen.findByRole('dialog');
    await userEvent.type(within(dialog).getByRole('textbox', { name: 'Grund' }), 'Letzte Lieferung');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Speichern' }));
    await waitFor(() => expect(e.sent('sales_order_confirm')).toHaveLength(2));
    expect(e.sent('sales_order_confirm')[1]).toMatchObject({ overrideCustomer: true, overrideReason: 'Zahlt im Voraus; Letzte Lieferung' });
  });

  it('where no reason helps, nothing is offered and the confirmation stays held', async () => {
    const e = engine({ ...BLOCKED, newDocument: asks({ refused: true, needsReason: false, override: 'never', overrideReasons: undefined }) });
    await show(e);
    expect(await screen.findByText('gesperrt seit 03.11.2026')).toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: 'Trotzdem, weil' })).not.toBeInTheDocument();
    expect(confirm()).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(confirm());
    expect(e.sent('sales_order_confirm')).toHaveLength(0);
  });

  it('a customer who is free, or only late with the notice off, is confirmed as before: nothing said, nothing sent beside', async () => {
    const e = engine({ state: 'active', block: null, pausedFrom: null, pausedTo: null, activeUntil: null, creditLimitMinor: null, newDocument: { documentType: 'order', refused: false, needsReason: false, reasons: [] } });
    await show(e);
    await waitFor(() => expect(e.sent('contacts_standing')).toHaveLength(1));
    expect(screen.queryByText(/gesperrt/)).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: 'Trotzdem, weil' })).not.toBeInTheDocument();
    await userEvent.click(confirm());
    await waitFor(() => expect(e.sent('sales_order_confirm')).toHaveLength(1));
    expect(e.sent('sales_order_confirm')[0]?.overrideCustomer).toBeUndefined();
    expect(e.sent('sales_order_confirm')[0]?.overrideReason).toBeUndefined();
  });

  it('a block that this draft already has a reason for (or that does not reach drafts) shows the mark and asks nothing', async () => {
    const e = engine({ ...BLOCKED, newDocument: { documentType: 'order', refused: false, needsReason: false, reasons: [] } });
    await show(e);
    expect(await screen.findByText('gesperrt seit 03.11.2026')).toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: 'Trotzdem, weil' })).not.toBeInTheDocument();
    expect(confirm()).not.toHaveAttribute('aria-disabled');
  });

  it('a person who may not confirm sees the mark and no reason to pick', async () => {
    const e = engine({ ...BLOCKED, newDocument: asks() }, ['read_sales']);
    await show(e);
    expect(await screen.findByText('gesperrt seit 03.11.2026')).toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: 'Trotzdem, weil' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Auftrag bestätigen' })).not.toBeInTheDocument();
  });

  describe('the way back on the message after confirming (US-D03.56)', () => {
    /** An engine that keeps the status, as the real one does. */
    function living(standing: Input, unconfirm: (n: number) => RestResponse, capabilities?: string[]) {
      const e = engine(standing, capabilities);
      let status = 'draft';
      const get = e.answers.sales_order_get!;
      e.answers.sales_order_get = (i) => {
        const r = get(i);
        const body = r.body as Input;
        return { ...r, body: { ...body, salesOrder: { ...(body.salesOrder as Input), status } } as never };
      };
      e.answers.sales_order_confirm = () => {
        status = 'confirmed';
        return ok({ salesOrder: { id: 'so_1', status } });
      };
      let n = 0;
      e.answers.sales_order_unconfirm = () => {
        const r = unconfirm((n += 1));
        if (r.status === 200) status = 'draft';
        return r;
      };
      return e;
    }
    const undo = () => screen.findByRole('button', { name: 'Rückgängig' });
    const refused = (body: Input): RestResponse => ({ status: 409, body: { ok: false, error: 'confirmation_followed', ...body } as never });
    const FREE = { state: 'active', block: null, pausedFrom: null, pausedTo: null, activeUntil: null, overdueMinor: 0, baseCurrency: 'CHF', newDocument: asks({ needsReason: false, reasons: [] }) };

    it('takes the confirmation back, says so, and the draft asks for the reason again', async () => {
      const e = living({ ...BLOCKED, newDocument: asks() }, () => ok({ salesOrder: { id: 'so_1', status: 'draft' } }));
      await show(e);
      await userEvent.click(await screen.findByRole('combobox', { name: 'Trotzdem, weil' }));
      await userEvent.click(screen.getByRole('option', { name: 'Zahlt im Voraus' }));
      await userEvent.click(confirm());
      expect(await screen.findByText('Auftrag bestätigt, Grund: Zahlt im Voraus')).toBeInTheDocument();
      await userEvent.click(await undo());
      expect(await screen.findByText('Auftrag ist wieder ein Entwurf')).toBeInTheDocument();
      const [sent] = e.sent('sales_order_unconfirm');
      expect(sent).toMatchObject({ workspaceId: 'ws', salesOrderId: 'so_1' });
      expect(sent!.idempotencyKey).not.toBe(e.sent('sales_order_confirm')[0]!.idempotencyKey);
      expect(screen.queryByRole('button', { name: 'Rückgängig' })).toBeNull();
      expect(await screen.findByRole('combobox', { name: 'Trotzdem, weil' })).toHaveTextContent('Grund wählen');
      expect(confirm()).toHaveAttribute('aria-disabled', 'true');
    });

    it('is offered after every confirmation, also without a blocked customer', async () => {
      const e = living(FREE, () => ok({ salesOrder: { id: 'so_1', status: 'draft' } }));
      await show(e);
      await userEvent.click(confirm());
      expect(await screen.findByText('Auftrag bestätigt')).toBeInTheDocument();
      await userEvent.click(await undo());
      await waitFor(() => expect(e.sent('sales_order_unconfirm')).toHaveLength(1));
    });

    it('says why the engine keeps the confirmation, and does not offer it again', async () => {
      const e = living(FREE, () => refused({ reason: 'delivery_note', followedBy: [{ by: 'delivery_note', ids: ['dn_1'], numbers: ['LS-1'] }] }));
      await show(e);
      await userEvent.click(confirm());
      await userEvent.click(await undo());
      expect(await screen.findByText('Der Auftrag bleibt bestätigt: es gibt schon einen Lieferschein dazu.')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Rückgängig' })).toBeNull();
    });

    it('after a lost answer it can be pressed again, with the same key; a new confirmation brings a new one', async () => {
      const e = living(FREE, (n) => (n === 1 ? { status: 503, body: { ok: false, error: 'internal' } as never } : ok({ salesOrder: { id: 'so_1', status: 'draft' } })));
      await show(e);
      await userEvent.click(confirm());
      await userEvent.click(await undo());
      expect(await screen.findByText(/^Keine Antwort:/)).toBeInTheDocument();
      await userEvent.click(await undo());
      expect(await screen.findByText('Auftrag ist wieder ein Entwurf')).toBeInTheDocument();
      await waitFor(() => expect(confirm()).not.toHaveAttribute('aria-disabled'));
      await userEvent.click(confirm());
      await userEvent.click(await undo());
      await waitFor(() => expect(e.sent('sales_order_unconfirm')).toHaveLength(3));
      const keys = e.sent('sales_order_unconfirm').map((c) => c.idempotencyKey);
      expect(keys[1]).toBe(keys[0]);
      expect(keys[2]).not.toBe(keys[0]);
    });
  });
});
