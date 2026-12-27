/**
 * D236 Einkauf (slice D): the Bestellungen list's columns in the person's order (ek-list-columns), the bulk bar that
 * runs one existing verb per order with its own key and lists what was refused (ek-list-bulk, off by default), and
 * the mail to the supplier from the order (ek-send-mail). Copy goes through the catalogue, never a literal typed here.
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
import Purchasing from './index';
import { poListColumns, upsertBodyOf } from './Purchasing';
import de from './messages.de-CH.json';

type Handler = (input: Record<string, unknown>) => RestResponse;
type Canned = Record<string, RestResponse | Handler>;
type Call = { action: string; input: Record<string, unknown> };

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });
const reject = (error: string, extra: Record<string, unknown> = {}): RestResponse => ({ status: 422, body: { ok: false, error, ...extra } });

const PO = (id: string, number: string, over: Record<string, unknown> = {}) => ({
  id, number, supplierContactId: 'contact_1', status: 'draft', revision: 1, currency: 'CHF', totalRappen: 50000, netRappen: 50000, vatRappen: 0, grossRappen: 50000,
  orderDate: '2026-11-20', expectedOn: null, supplierReference: 'AB-77', billingStatus: 'nothing_to_bill', ...over,
});

function canned(pos: Record<string, unknown>[], extra: Canned = {}, capabilities = ['read_master_data', 'manage_master_data', 'send']): Canned {
  return {
    whoami: ok({ actor: 'studio', role: null, isMember: true, provisioned: true, memberId: 'm1', userId: 'u1', capabilities }),
    po_list: ok({ pos }),
    po_get: (input) => ok({ po: pos.find((p) => p.id === input.poId) ?? pos[0], lines: [], receipts: [], matches: [] }),
    po_open_lines: ok({ lines: [] }),
    supplier_price_list: ok({ prices: [] }),
    list_contacts: ok({ contacts: [{ id: 'contact_1', name: 'Muster Lieferant GmbH', partyRole: 'vendor' }] }),
    list_items: ok({ items: [] }),
    stock_on_hand: ok({ locations: [] }),
    vat_codes: ok({ taxCodes: [] }),
    ...extra,
  };
}

function mount(c: Canned, calls: Call[] = [], prefs: Record<string, unknown> = {}) {
  const transport: Transport = async (action, input) => {
    calls.push({ action, input: input ?? {} });
    const entry = c[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input ?? {}) : entry;
  };
  const store = new PrefsStore(null, null, { useCache: false });
  for (const [k, v] of Object.entries(prefs)) store.seed(k, v as never);
  render(
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <CapabilitiesProvider>
            <MemoryRouter>
              <PrefsProvider store={store}>
                <Purchasing />
              </PrefsProvider>
            </MemoryRouter>
          </CapabilitiesProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
  return calls;
}

// A head's name, without its sort and filter buttons.
const headers = () => screen.getAllByRole('columnheader').map((h) => h.querySelector('.hf-sort__label')?.textContent ?? h.textContent ?? '');

describe('poListColumns (ek-list-columns)', () => {
  it('keeps the stored order, drops unknown and repeated members, and falls back to the default', () => {
    expect(poListColumns(['total', 'orderDate', 'bogus', 'total'])).toEqual(['total', 'orderDate']);
    expect(poListColumns(undefined)).toEqual(['orderDate', 'expectedOn', 'billing', 'total']);
  });
});

describe('upsertBodyOf (ek-po-texts)', () => {
  const base = { poId: null, supplierId: 'c', currency: 'CHF', orderDate: null, expectedOn: null, note: '', deliverToText: '', locationId: '', incoterm: '', incotermPlace: '', shipVia: '', paymentTermsDays: '', headerText: '', footerText: '', kind: 'order', validFrom: null, validTo: null, blanketId: null, confirmBy: null, ownerId: '', deliverToKind: 'own', deliverToContactId: '', projectId: '', lines: [] };
  it('leaves empty texts out of a NEW order so the standing texts apply, and clears them on an edit', () => {
    const created = upsertBodyOf(base);
    expect('body' in created && 'headerText' in created.body).toBe(false);
    expect('body' in created && 'footerText' in created.body).toBe(false);
    const typed = upsertBodyOf({ ...base, headerText: ' Eilauftrag ' });
    expect('body' in typed && typed.body.headerText).toBe('Eilauftrag');
    const edited = upsertBodyOf({ ...base, poId: 'po_1' });
    expect('body' in edited && edited.body.headerText).toBeNull();
    expect('body' in edited && edited.body.footerText).toBeNull();
  });
});

describe('Bestellungen list columns (ek-list-columns)', () => {
  it('shows the optional columns in the order the person chose them', async () => {
    mount(canned([PO('po_1', 'BE-2026-0001')]), [], { 'purchasing.columns': ['supplierReference', 'total'] });
    await screen.findByText('BE-2026-0001');
    const h = headers();
    const ref = h.indexOf(de.po.d236.field.supplierReference);
    const total = h.indexOf(de.po.d236.field.gross);
    expect(ref).toBeGreaterThan(-1);
    expect(total).toBeGreaterThan(ref);
    expect(h).not.toContain(de.po.d236.field.orderDate);
  });
});

describe('the order list is sorted and filtered at its heads', () => {
  it('sorts by the total, and a tick the search hides is not sent', async () => {
    const calls: Call[] = [];
    mount(
      canned([PO('po_1', 'BE-2026-0001', { grossRappen: 90000 }), PO('po_2', 'BE-2026-0002', { grossRappen: 1000 })], {
        settings_get: (input) => ok({ setting: { key: input.key, value: input.key === 'purchasing.bulk_actions' ? true : null } }),
        po_send: (input) => ok({ sentPoId: input.poId }),
      }),
      calls,
    );
    await screen.findByText('BE-2026-0001');
    const user = userEvent.setup();
    const order = () => screen.getAllByRole('rowheader').map((h) => h.textContent);
    expect(order()[0]).toContain('BE-2026-0001');
    await user.click(within(screen.getByRole('columnheader', { name: (n) => n.includes(de.po.d236.field.gross) })).getAllByRole('button')[0]!);
    expect(order()[0]).toContain('BE-2026-0002');
    await user.click(await screen.findByRole('checkbox', { name: de.po.d.bulk.selectAll }));
    await user.type(screen.getByRole('searchbox'), '0002');
    const bar = await screen.findByRole('toolbar', { name: de.po.d.bulk.label });
    await user.click(within(bar).getByRole('button', { name: de.po.d.bulk.send }));
    await screen.findByRole('list', { name: de.po.d.bulk.outcome });
    expect(calls.filter((c) => c.action === 'po_send').map((c) => c.input.poId)).toEqual(['po_2']);
  });
});

describe('bulk actions (ek-list-bulk)', () => {
  it('has no selection while purchasing.bulk_actions is off (the default)', async () => {
    mount(canned([PO('po_1', 'BE-2026-0001')], { settings_get: (input) => ok({ setting: { key: input.key, value: false } }) }));
    await screen.findByText('BE-2026-0001');
    expect(screen.queryByRole('checkbox', { name: de.po.d.bulk.selectAll })).toBeNull();
  });

  it('sends each selected order through po_send with its own key and lists the refusal by its words', async () => {
    const calls: Call[] = [];
    mount(
      canned([PO('po_1', 'BE-2026-0001'), PO('po_2', 'BE-2026-0002')], {
        settings_get: (input) => ok({ setting: { key: input.key, value: input.key === 'purchasing.bulk_actions' ? true : null } }),
        po_send: (input) => (input.poId === 'po_2' ? reject('no_lines', { poId: 'po_2' }) : ok({ sentPoId: input.poId })),
      }),
      calls,
    );
    await screen.findByText('BE-2026-0001');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('checkbox', { name: de.po.d.bulk.selectAll }));
    const bar = await screen.findByRole('toolbar', { name: de.po.d.bulk.label });
    await user.click(within(bar).getByRole('button', { name: de.po.d.bulk.send }));
    const outcome = await screen.findByRole('list', { name: de.po.d.bulk.outcome });
    await waitFor(() => expect(within(outcome).getByText(de.po.d.bulk.done)).toBeTruthy());
    expect(within(outcome).getByText(de.po.error.no_lines)).toBeTruthy();
    const sends = calls.filter((c) => c.action === 'po_send');
    expect(sends.map((c) => c.input.poId)).toEqual(['po_1', 'po_2']);
    const keys = sends.map((c) => c.input.idempotencyKey);
    expect(typeof keys[0]).toBe('string');
    expect(keys[0]).not.toEqual(keys[1]);
  });
});

describe('mail to the supplier (ek-send-mail)', () => {
  it('a sent order mails through po_mail, confirmed by the person', async () => {
    const calls: Call[] = [];
    mount(canned([PO('po_1', 'BE-2026-0001', { status: 'sent', sentFileId: 'file_1' })], { po_mail: ok({ transmitted: true, mailedPoId: 'po_1' }) }), calls);
    const user = userEvent.setup();
    await user.click(await screen.findByText('BE-2026-0001'));
    await user.click(await screen.findByRole('button', { name: new RegExp(de.po.d.action.mail) }));
    await waitFor(() => expect(calls.some((c) => c.action === 'po_mail')).toBe(true));
    const mail = calls.find((c) => c.action === 'po_mail');
    expect(mail?.input).toMatchObject({ poId: 'po_1', confirmed: true });
  });

  it('a draft offers no mail', async () => {
    mount(canned([PO('po_1', 'BE-2026-0001')]));
    const user = userEvent.setup();
    await user.click(await screen.findByText('BE-2026-0001'));
    await screen.findByRole('button', { name: new RegExp(de.po.w3.action.print) });
    expect(screen.queryByRole('button', { name: new RegExp(de.po.d.action.mail) })).toBeNull();
  });
});
