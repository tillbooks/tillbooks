/**
 * UI pass 25.11.2026, the Einkauf page: pick A "Liste mit Zeile" by default (an order opens under its row with its
 * lines, receipts and bill), pick C "Liste und Bestellung nebeneinander" by the person setting
 * `purchasing.page_layout` = `split`, the five tabs as routes with their counts, and the page gear's
 * «Seite zeigen als». Synthetic data only; copy read through the catalogue.
 */
import { describe, it, expect } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { CapabilitiesProvider } from '../../lib/CapabilitiesProvider';
import { PrefsProvider, PrefsStore } from '../../lib/prefs';
import { Einkauf, EINKAUF_TAB_ROUTES, pageLayoutOf, type EinkaufTab } from './Einkauf';
import { chainMarks } from '../Purchasing/OrderPanel';
import de from './messages.de-CH.json';
import po from '../Purchasing/messages.de-CH.json';
import shared from '../../i18n/de-CH.json';

type Handler = (input: Record<string, unknown>) => RestResponse;
type Canned = Record<string, RestResponse | Handler>;
const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });

const PO = (id: string, number: string, over: Record<string, unknown> = {}) => ({
  id, number, supplierContactId: 'contact_1', status: 'sent', revision: 1, currency: 'CHF', totalRappen: 216000, netRappen: 216000, vatRappen: 17496, grossRappen: 233496,
  orderDate: '2026-11-03', expectedOn: '2026-11-17', supplierReference: 'AB-1001', billingStatus: 'to_bill', ...over,
});
const LINE = (id: string, description: string, qty: number, receivedQty: number, over: Record<string, unknown> = {}) => ({
  id, itemId: null, description, qty, unitPriceRappen: 6000, lineTotalRappen: qty * 6000, taxCode: 'V81', receivedQty, billedQty: 0, openQty: qty - receivedQty, ...over,
});

const ORDERS = [PO('po_1', 'BE-2026-0007'), PO('po_2', 'BE-2026-0008', { status: 'draft', supplierReference: null })];

function canned(extra: Canned = {}): Canned {
  return {
    whoami: ok({ actor: 'studio', role: null, isMember: true, provisioned: true, memberId: 'm1', userId: 'u1', capabilities: ['read_master_data', 'manage_master_data', 'send'] }),
    po_list: ok({ pos: ORDERS }),
    po_get: (input) =>
      ok({
        po: ORDERS.find((p) => p.id === input.poId) ?? ORDERS[0],
        lines: input.poId === 'po_1' ? [LINE('l1', 'Tannenbrett gehobelt 27 mm', 30, 20), LINE('l2', 'Musterprofil', 1, 0, { taxCode: null, unitPriceRappen: 0, lineTotalRappen: 0 })] : [],
        receipts: input.poId === 'po_1' ? [{ id: 'gr_1', locationId: 'loc_1', receivedAt: '2026-11-14T08:00:00Z' }] : [],
        matches: [],
      }),
    po_bill_links: ok({ links: [] }),
    procurement_po_history: ok({ events: [] }),
    list_field_values: ok({ values: [] }),
    po_open_lines: ok({ lines: [{ lineId: 'l1', poId: 'po_1', poNumber: 'BE-2026-0007', itemId: null, qty: 30, receivedQty: 20, openQty: 10 }] }),
    supplier_price_list: ok({ prices: [] }),
    list_contacts: ok({ contacts: [{ id: 'contact_1', name: 'Sägerei Talgrund AG', partyRole: 'vendor' }] }),
    list_items: ok({ items: [] }),
    stock_on_hand: ok({ locations: [] }),
    vat_codes: ok({ taxCodes: [] }),
    requisition_list: ok({ requisitions: [{ id: 'r1', status: 'pending_approval' }, { id: 'r2', status: 'draft' }] }),
    match_three_way_exceptions: ok({ exceptions: [{ billId: 'b1' }, { billId: 'b2' }, { billId: 'b3' }] }),
    ...extra,
  };
}

function mount(tab: EinkaufTab, prefs: Record<string, unknown> = {}, c: Canned = canned()) {
  const transport: Transport = async (action, input) => {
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
            <MemoryRouter initialEntries={[EINKAUF_TAB_ROUTES[tab]]}>
              <PrefsProvider store={store}>
                <Routes>
                  {(Object.entries(EINKAUF_TAB_ROUTES) as [EinkaufTab, string][]).map(([id, path]) => (
                    <Route key={id} path={path} element={id === 'po' ? <Einkauf tab="po" /> : <span data-testid="other-tab">{id}</span>} />
                  ))}
                </Routes>
              </PrefsProvider>
            </MemoryRouter>
          </CapabilitiesProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
}

const E = de.einkauf;
const P = po.po;

describe('pageLayoutOf and chainMarks', () => {
  it('reads the two built layouts and falls back to the list', () => {
    expect(pageLayoutOf('split')).toBe('split');
    expect(pageLayoutOf('list')).toBe('list');
    expect(pageLayoutOf(undefined)).toBe('list');
    expect(pageLayoutOf('runs')).toBe('list');
  });

  it('marks ordered, delivered in part and billed from the row', () => {
    expect(chainMarks({ status: 'draft' }, false)).toEqual({ ordered: 'none', delivered: 'none', billed: 'none' });
    expect(chainMarks({ status: 'sent', billingStatus: 'to_bill' }, true)).toEqual({ ordered: 'done', delivered: 'part', billed: 'none' });
    expect(chainMarks({ status: 'closed', billingStatus: 'billed' }, false)).toEqual({ ordered: 'done', delivered: 'done', billed: 'done' });
  });
});

describe('Einkauf page, pick A (default)', () => {
  it('one page with five tabs, the waiting counts on Anforderungen, Bestellungen and Abgleich', async () => {
    mount('po');
    expect(await screen.findByRole('heading', { name: E.title })).toBeInTheDocument();
    expect(await screen.findByRole('tab', { name: `${E.tab.req} 1` })).toBeInTheDocument();
    expect(await screen.findByRole('tab', { name: `${E.tab.po} 2` })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tab', { name: E.tab.gr })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: E.tab.lc })).toBeInTheDocument();
    expect(await screen.findByRole('tab', { name: `${E.tab.match} 3` })).toBeInTheDocument();
  });

  it('a tab is its route', async () => {
    const user = userEvent.setup();
    mount('po');
    await user.click(await screen.findByRole('tab', { name: E.tab.gr }));
    expect(await screen.findByTestId('other-tab')).toHaveTextContent('gr');
  });

  it('an order line in cartons says how many pieces one is, and that the price is for one carton', async () => {
    const user = userEvent.setup();
    const carton = LINE('l1', 'Tannenbrett gehobelt 27 mm', 2, 0, { purchaseUnit: 'Karton', purchaseFactor: 12 });
    mount('po', {}, canned({ po_get: ok({ po: ORDERS[0], lines: [carton], receipts: [], matches: [] }) }));
    await user.click(await screen.findByText('BE-2026-0007'));
    expect(await screen.findByRole('cell', { name: '2 Karton (12)' })).toBeInTheDocument();
    expect(screen.getByRole('cell', { name: /60\.00 \/ Karton$/ })).toBeInTheDocument();
  });

  it('a row opens the order under itself: lines with ordered, delivered and open, the receipt, the missing VAT code', async () => {
    const user = userEvent.setup();
    mount('po');
    const row = (await screen.findByText('BE-2026-0007')).closest('tr') as HTMLElement;
    expect(within(row).getByRole('img', { name: new RegExp(`${P.marks.delivered}: ${P.marks.state.part}`) })).toBeInTheDocument();
    await user.click(within(row).getByRole('button', { name: new RegExp(P.panel.expand.replace('{number}', 'BE-2026-0007')) }));
    const panel = await waitFor(() => {
      const el = document.querySelector('[data-po="po_1"]');
      if (el === null) throw new Error('no panel');
      return el as HTMLElement;
    });
    expect(within(panel).getByText('Tannenbrett gehobelt 27 mm')).toBeInTheDocument();
    expect(within(panel).getByRole('columnheader', { name: P.panel.delivered })).toBeInTheDocument();
    expect(within(panel).getByText('10')).toBeInTheDocument();
    expect(within(panel).getByText('14.11.2026')).toBeInTheDocument();
    expect(within(panel).getAllByText(P.panel.noCode).length).toBeGreaterThan(0);
    expect(within(panel).getByRole('button', { name: P.action.receipt })).toBeInTheDocument();
    // No drawer: the row opened in place.
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('the gear carries «Seite zeigen als» with the two layouts', async () => {
    const user = userEvent.setup();
    mount('po');
    await screen.findByText('BE-2026-0007');
    const head = screen.getByRole('heading', { name: E.title }).closest('header') ?? document.body;
    const gears = within(head as HTMLElement).getAllByRole('button');
    await user.click(gears[gears.length - 1] as HTMLElement);
    expect(await screen.findByText('Seite zeigen als')).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'Liste' })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'Nebeneinander' })).toBeInTheDocument();
  });
});

describe('Einkauf page, pick C (`purchasing.page_layout` = split)', () => {
  it('the orders as a narrow list, the chosen order whole beside it', async () => {
    const user = userEvent.setup();
    mount('po', { 'purchasing.page_layout': 'split' });
    const list = await screen.findByRole('list', { name: P.list.caption });
    expect(screen.queryByRole('table', { name: P.list.caption })).toBeNull();
    expect(screen.getByText(P.panel.toReceive)).toBeInTheDocument();
    const pick = within(list).getByText('BE-2026-0007').closest('button') as HTMLElement;
    await user.click(pick);
    expect(pick).toHaveAttribute('aria-current', 'true');
    expect(await screen.findByText('Tannenbrett gehobelt 27 mm')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'BE-2026-0007' })).toBeInTheDocument();
  });

  it('a filter set in the narrow list stays on the page, and can go, when the page shows the table again', async () => {
    const user = userEvent.setup();
    mount('po', { 'purchasing.page_layout': 'split' });
    await screen.findByRole('list', { name: P.list.caption });
    await user.click(screen.getByRole('button', { name: shared.calm.filterAddLabel }));
    await user.click(await screen.findByRole('menuitem', { name: `${P.field.status}: ${P.status.draft}` }));
    expect(screen.queryByText('BE-2026-0007')).toBeNull();
    const head = screen.getByRole('heading', { name: E.title }).closest('header') as HTMLElement;
    await user.click(within(head).getAllByRole('button').at(-1) as HTMLElement);
    await user.click(await screen.findByRole('radio', { name: 'Liste' }));
    await user.keyboard('{Escape}');
    await screen.findByRole('table', { name: P.list.caption });
    expect(screen.queryByText('BE-2026-0007')).toBeNull();
    await user.click(screen.getByRole('button', { name: shared.calm.filterRemove }));
    expect(await screen.findByText('BE-2026-0007')).toBeInTheDocument();
  });
});
