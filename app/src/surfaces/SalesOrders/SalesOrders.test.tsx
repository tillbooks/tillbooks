/**
 * D03 Aufträge: the surface's five states and the lifecycle affordances.
 *
 * Follows the C02 house discipline: a gate claim mounts a real CapabilitiesProvider over a transport
 * that answers `whoami` (the hook fails open, so a gate test without the provider measures the
 * permissive default), a loading assertion waits for the read to have STARTED, and every copy
 * assertion goes through the catalogue rather than a literal typed here.
 */
import { beforeEach, describe, it, expect } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { CapabilitiesProvider } from '../../lib/CapabilitiesProvider';
import { neverSettles, watchReads } from '../../test-transport';
import { PrefsProvider, PrefsStore } from '../../lib/prefs';
import { personIs } from '../../lib/person';
import { SalesOrders as Page, type AuftraegeTab, isTodo, orderTotals } from './SalesOrders';
import { salesOrderHref } from '../../lib/addresses';
import SalesOrders from './index';
import de from './messages.de-CH.json';
import { storedIn } from '../../lib/test-support';

type CannedHandler = (input: Record<string, unknown>) => RestResponse;
type Canned = Record<string, RestResponse | CannedHandler>;

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });
const reject = (error: string, extra: Record<string, unknown> = {}, status = 422): RestResponse => ({
  status,
  body: { ok: false, error, ...extra },
});

function fakeTransport(canned: Canned, asked?: Array<{ action: string; input: Record<string, unknown> }>): Transport {
  return async (action, input) => {
    asked?.push({ action, input: input ?? {} });
    const entry = canned[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input ?? {}) : entry;
  };
}

const ORDER = (over: Record<string, unknown> = {}) => ({
  id: 'so_1',
  number: 'AU-2026-0001',
  contactId: 'contact_1',
  status: 'draft',
  currency: 'CHF',
  ...over,
});

const DETAIL = (order: Record<string, unknown>) =>
  ok({
    salesOrder: order,
    lines: [
      { id: 'sl_1', itemId: null, description: 'Montage', qty: 2000, unitPriceMinor: 12000, deliveredQty: 0, invoicedQty: 0, backorderQty: 0, outstandingQty: 2000 },
    ],
    deliveryNotes: [],
    invoiceIds: [],
  });

const whoamiWith = (capabilities: string[]): RestResponse =>
  ok({ actor: 'studio', role: null, isMember: true, provisioned: true, memberId: 'm1', userId: 'u1', capabilities });

const baseCanned = (orders: Record<string, unknown>[] = [ORDER()]): Canned => ({
  whoami: whoamiWith(['read_sales', 'issue']),
  sales_order_list: ok({ salesOrders: orders }),
  sales_order_get: DETAIL(orders[0] ?? ORDER()),
  sales_order_backorders: ok({ backorders: [] }),
  list_contacts: ok({ contacts: [{ id: 'contact_1', name: 'Muster AG' }] }),
  list_items: ok({ items: [] }),
  stock_on_hand: ok({ locations: [{ id: 'loc_1', name: 'Hauptlager', archived: false }] }),
});

function tree(canned: Canned, workspaceId: string | null, withProvider: boolean, opts: { prefs?: Record<string, string>; tab?: AuftraegeTab; at?: string } = {}) {
  const store = new PrefsStore(null, null, { useCache: false });
  for (const [k, v] of Object.entries(opts.prefs ?? {})) store.seed(k, v);
  const inner = (
    <MemoryRouter initialEntries={[opts.at ?? '/']}>
      <PrefsProvider store={store}>{opts.tab === undefined ? <SalesOrders /> : <Page tab={opts.tab} />}</PrefsProvider>
    </MemoryRouter>
  );
  return (
    <TillClientProvider client={new TillClient(fakeTransport(canned))}>
      <I18nProvider>
        <WorkspaceProvider initialId={workspaceId}>
          {withProvider ? <CapabilitiesProvider>{inner}</CapabilitiesProvider> : inner}
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>
  );
}

const renderSurface = (canned: Canned, workspaceId: string | null = 'ws_test') => render(tree(canned, workspaceId, false));
const withCapabilities = (canned: Canned, workspaceId: string | null = 'ws_test', opts: { prefs?: Record<string, string>; tab?: AuftraegeTab; at?: string } = {}) =>
  render(tree(canned, workspaceId, true, opts));
/** The chevron that opens an order below its row (the shared DataTable expand). */
const openRow = (number = 'AU-2026-0001') => screen.findByRole('button', { name: `Auftrag ${number} öffnen: Aufklappen` });

describe('SalesOrders, the load states', () => {
  it('shows the loading skeleton once the list read has actually started', async () => {
    const transport = watchReads(neverSettles);
    render(
      <TillClientProvider client={new TillClient(transport)}>
        <I18nProvider>
          <WorkspaceProvider initialId="ws_test">
            <MemoryRouter>
              <SalesOrders />
            </MemoryRouter>
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>,
    );
    await transport.started('sales_order_list');
    const statuses = screen.getAllByRole('status');
    expect(statuses.length).toBeGreaterThan(0);
    for (const node of statuses) expect(node).toHaveAttribute('aria-busy', 'true');
  });

  it('renders the padlock when the list read is refused, never an empty list', async () => {
    renderSurface({ ...baseCanned(), sales_order_list: reject('permission_denied', {}, 403) });
    expect(await screen.findByText(de.so.error.permissionDenied.read)).toBeInTheDocument();
    expect(screen.queryByText(de.so.empty)).not.toBeInTheDocument();
  });

  it('renders the error banner with a retry on a failed read', async () => {
    renderSurface({ ...baseCanned(), sales_order_list: reject('boom', {}, 500) });
    expect(await screen.findByText(de.so.error.transport)).toBeInTheDocument();
  });

  it('renders the empty state when there are no orders', async () => {
    renderSurface({ ...baseCanned([]) });
    expect(await screen.findByText(de.so.empty)).toBeInTheDocument();
  });
});

describe('SalesOrders, the list and detail', () => {
  it('lists an order with its number and a glyph+label status', async () => {
    renderSurface(baseCanned());
    expect(await screen.findByText('AU-2026-0001')).toBeInTheDocument();
    expect(screen.getByText(de.so.status.draft)).toBeInTheDocument();
  });

  it('opens the detail and offers Confirm on a draft order', async () => {
    const user = userEvent.setup();
    withCapabilities(baseCanned());
    // D235 layout A: the row opens BELOW itself (the shared DataTable expand), its chevron named by the number.
    await user.click(await openRow());
    expect(await screen.findByRole('button', { name: de.so.action.confirm })).toBeInTheDocument();
    expect(document.querySelector('.data-table-detail-row .so-order')).not.toBeNull();
  });

  // D01 §13 (item plan A07): `stock.oversell` = warn confirms and names the items; refuse says why it stayed a draft.
  it('a link to one order opens that order and no other, and it can be closed', async () => {
    const orders = [ORDER(), ORDER({ id: 'so_2', number: 'AU-2026-0002' })];
    withCapabilities(baseCanned(orders), 'ws_test', { at: salesOrderHref('so_2') });
    const close = await screen.findByRole('button', { name: `Auftrag AU-2026-0002 öffnen: Zuklappen` });
    expect(screen.queryByRole('button', { name: `Auftrag AU-2026-0001 öffnen: Zuklappen` })).toBeNull();
    await userEvent.click(close);
    expect(await openRow('AU-2026-0002')).toBeInTheDocument();
  });

  it('a link to an order that is not there says so, above the list', async () => {
    withCapabilities(baseCanned(), 'ws_test', { at: salesOrderHref('so_weg') });
    expect(await screen.findByText(de.so.askedGone)).toBeInTheDocument();
    expect(await openRow()).toBeInTheDocument();
  });

  it('names the items of which more is promised than is free, and says why a confirmation is refused', async () => {
    const user = userEvent.setup();
    withCapabilities({
      ...baseCanned(),
      sales_order_confirm: { status: 200, body: { ok: true, warnings: [{ code: 'more_than_free', items: [{ itemId: 'i1', itemName: 'Kabel', free: -19, wanted: 5 }] }] } },
    });
    await user.click(await openRow());
    await user.click(await screen.findByRole('button', { name: de.so.action.confirm }));
    expect((await screen.findByText(de.so.overFree.replace('{items}', 'Kabel'))).closest('[role="status"]')?.querySelector('[data-kind="warn"]')).not.toBeNull();
    cleanup();
    withCapabilities({ ...baseCanned(), sales_order_confirm: { status: 422, body: { ok: false, error: 'more_than_free' } } });
    await user.click(await openRow());
    await user.click(await screen.findByRole('button', { name: de.so.action.confirm }));
    expect(await screen.findByText(de.so.error.more_than_free)).toBeInTheDocument();
  });

  // D235 W0 (US-D03.10): a service order delivered at confirm can still be cancelled while nothing is invoiced.
  it('offers Cancel on a delivered service order with nothing invoiced, and not once a quantity is billed', async () => {
    const user = userEvent.setup();
    const delivered = ORDER({ status: 'delivered' });
    const line = { id: 'sl_1', itemId: null, description: 'Beratung', qty: 2000, unitPriceMinor: 15000, deliveredQty: 2000, backorderQty: 0, outstandingQty: 0 };
    const open = { ...baseCanned([delivered]), sales_order_get: ok({ salesOrder: delivered, lines: [{ ...line, invoicedQty: 0 }], deliveryNotes: [], invoiceIds: [] }) };
    const first = withCapabilities(open);
    await user.click(await openRow());
    // Every destructive act sits behind Mehr (DESIGN.md).
    await user.click(await screen.findByRole('button', { name: de.so.action.more }));
    expect(await screen.findByRole('menuitem', { name: de.so.action.cancel })).toBeInTheDocument();
    first.unmount();
    const billed = { ...baseCanned([delivered]), sales_order_get: ok({ salesOrder: delivered, lines: [{ ...line, invoicedQty: 2000 }], deliveryNotes: [], invoiceIds: ['doc_1'] }) };
    withCapabilities(billed);
    await user.click(await openRow());
    await waitFor(() => expect(document.querySelector('.so-order')).not.toBeNull());
    await user.click(await screen.findByRole('button', { name: de.so.action.more }));
    expect(await screen.findByRole('menuitem', { name: de.so.action.duplicate })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: de.so.action.cancel })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: de.so.action.invoice })).not.toBeInTheDocument();
  });

  it('the close icon folds the order back under its row, and the row stays where it was', async () => {
    const user = userEvent.setup();
    withCapabilities(baseCanned());
    await user.click(await openRow());
    await waitFor(() => expect(document.querySelector('.so-order')).not.toBeNull());
    // The number also sits in the close icon's tooltip; the row is the first match.
    const row = screen.getAllByText('AU-2026-0001')[0]?.closest('tr');
    expect(row).toHaveAttribute('data-open');
    await user.click(screen.getByRole('button', { name: /Schliessen|Close/ }));
    await waitFor(() => expect(document.querySelector('.so-order')).toBeNull());
    expect(screen.getByText('AU-2026-0001').closest('tr')).toBe(row);
    expect(row).not.toHaveAttribute('data-open');
  });
});

describe('SalesOrders, the open order keeps one solid primary', () => {
  // A partially delivered order can BOTH ship the remainder AND invoice what is already delivered,
  // so both actions appear in the drawer at once. One primary per view (K-08, D137): invoicing keeps
  // the solid `.btn--primary`, and the deliver go action inside its disclosed sub-form is secondary.
  // Neither is a money write (the invoice is a draft), so the tinted `.btn--accent` appears nowhere.
  const partiallyDelivered = (): Canned => {
    const order = ORDER({ status: 'partially_delivered' });
    return {
      ...baseCanned([order]),
      sales_order_get: ok({
        salesOrder: order,
        lines: [
          { id: 'sl_1', itemId: null, description: 'Ware', qty: 3000, unitPriceMinor: 5000, deliveredQty: 1000, invoicedQty: 0, backorderQty: 2000, outstandingQty: 2000 },
        ],
        deliveryNotes: [],
        invoiceIds: [],
      }),
    };
  };

  it('renders exactly one solid primary in the open order: the next step (deliver), invoicing secondary, no accent', async () => {
    const user = userEvent.setup();
    withCapabilities(partiallyDelivered());
    await user.click(await openRow());
    await screen.findByRole('button', { name: de.so.action.invoice });
    const body = document.querySelector('.so-order') as HTMLElement;
    expect(body.querySelectorAll('.btn--primary').length).toBe(1);
    expect(body.querySelectorAll('.btn--accent').length).toBe(0);
    expect(screen.getByRole('button', { name: de.so.action.deliver })).toHaveClass('btn--primary');
    expect(screen.getByRole('button', { name: de.so.action.invoice })).toHaveClass('btn--secondary');
  });

  it('shows the backorder badge as glyph plus a labelled state on a backordered line', async () => {
    const user = userEvent.setup();
    withCapabilities(partiallyDelivered());
    await user.click(await openRow());
    await screen.findByRole('button', { name: de.so.action.invoice });
    // The line's backorder state is the shared Status word: glyph plus the visible word (K-22), so
    // colour is never the sole carrier.
    const badges = await screen.findAllByText(de.so.badge.backorder);
    expect(badges.length).toBeGreaterThan(0);
  });
});

describe('SalesOrders, the permission gate', () => {
  it('hides the New order action without the write capability', async () => {
    withCapabilities({ ...baseCanned(), whoami: whoamiWith(['read_sales']) });
    expect(await screen.findByText('AU-2026-0001')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: de.so.action.new })).not.toBeInTheDocument();
  });

  it('shows the New order action with the write capability', async () => {
    withCapabilities(baseCanned());
    expect(await screen.findByRole('button', { name: de.so.action.new })).toBeInTheDocument();
  });
});

describe('SalesOrders, layout A (D235): the Zu-tun line, the open order, the tabs', () => {
  const rows = [
    ORDER({ id: 'so_1', number: 'AU-2026-0001', status: 'draft' }),
    ORDER({ id: 'so_2', number: 'AU-2026-0002', status: 'confirmed' }),
    ORDER({ id: 'so_3', number: 'AU-2026-0003', status: 'partially_delivered', toInvoice: true }),
    ORDER({ id: 'so_4', number: 'AU-2026-0004', status: 'delivered', toInvoice: true }),
    ORDER({ id: 'so_5', number: 'AU-2026-0005', status: 'invoiced' }),
  ];

  it('counts from the rows: one to confirm, two to deliver, two to invoice; a count filters the list and toggles back', async () => {
    const user = userEvent.setup();
    withCapabilities(baseCanned(rows));
    const confirm = await screen.findByRole('button', { name: `${de.so.todo.confirm} 1` });
    expect(screen.getByRole('button', { name: `${de.so.todo.deliver} 2` })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: `${de.so.todo.invoice} 2` })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: `${de.so.todo.invoice} 2` }));
    expect(screen.getByRole('button', { name: `${de.so.todo.invoice} 2` })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('AU-2026-0003')).toBeInTheDocument();
    expect(screen.getByText('AU-2026-0004')).toBeInTheDocument();
    expect(screen.queryByText('AU-2026-0001')).not.toBeInTheDocument();
    await user.click(confirm);
    expect(screen.getByText('AU-2026-0001')).toBeInTheDocument();
    expect(screen.queryByText('AU-2026-0004')).not.toBeInTheDocument();
    await user.click(confirm);
    expect(screen.getByText('AU-2026-0005')).toBeInTheDocument();
  });

  it('sales_orders.todo_counts = off hides the line; the list stays whole', async () => {
    withCapabilities(baseCanned(rows), 'ws_test', { prefs: { 'sales_orders.todo_counts': 'off' } });
    expect(await screen.findByText('AU-2026-0005')).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: de.so.todo.label })).not.toBeInTheDocument();
  });

  it('isTodo: the three keys over the status and toInvoice', () => {
    expect(isTodo({ status: 'draft', toInvoice: false }, 'confirm')).toBe(true);
    expect(isTodo({ status: 'partially_delivered', toInvoice: true }, 'deliver')).toBe(true);
    expect(isTodo({ status: 'partially_delivered', toInvoice: true }, 'invoice')).toBe(true);
    expect(isTodo({ status: 'invoiced', toInvoice: false }, 'invoice')).toBe(false);
    expect(isTodo({ status: 'cancelled', toInvoice: false }, 'deliver')).toBe(false);
  });

  it('orderTotals: amount per line in Rappen, VAT per line rounded, summed', () => {
    const codes = [{ code: 'UST81', kind: 'sales', rateBp: 810, formLine: null, label: 'Normalsatz 8.1 %', active: true }];
    const t = orderTotals(
      [
        { qty: 3000, unitPriceMinor: 3333, taxCode: 'UST81' },
        { qty: 1500, unitPriceMinor: 1000, taxCode: null },
      ],
      codes,
      '2026-07-16',
    );
    // 3 x 33.33 = 99.99, VAT 8.1 % = 8.099 -> 8.10; 1.5 x 10.00 = 15.00 without a code adds no VAT.
    expect(t).toEqual({ net: 11499, vat: 810, total: 12309 });
  });

  it('the open order shows its positions with ordered, delivered, invoiced, price, VAT and amount, and the totals', async () => {
    const user = userEvent.setup();
    const order = ORDER({ status: 'partially_delivered', orderDate: '2026-11-02', expectedOn: '2026-11-30' });
    withCapabilities({
      ...baseCanned([order]),
      vat_codes: ok({ taxCodes: [{ code: 'UST81', kind: 'sales', rateBp: 810, formLine: null, label: 'Normalsatz 8.1 %', active: true }] }),
      sales_order_get: ok({
        salesOrder: order,
        lines: [{ id: 'sl_1', itemId: null, description: 'Eichentisch', qty: 3000, unitPriceMinor: 120000, taxCode: 'UST81', deliveredQty: 2000, invoicedQty: 1000, backorderQty: 0, outstandingQty: 1000 }],
        deliveryNotes: [{ id: 'dn_1', number: 'LS-2026-0031', status: 'issued', shippedOn: '2026-11-12', artifactDocumentId: null }],
        invoiceIds: ['doc_1'],
      }),
    });
    await user.click(await openRow());
    const body = await waitFor(() => {
      const el = document.querySelector('.so-order');
      if (el === null) throw new Error('not open');
      return el as HTMLElement;
    });
    expect(body.textContent).toContain('Eichentisch');
    expect(body.textContent).toContain('Normalsatz 8.1 %');
    expect(body.textContent).toContain('LS-2026-0031');
    expect(body.textContent).toContain(de.so.total.gross);
    // 3 x 1'200.00 = 3'600.00 net, VAT 291.60, total 3'891.60.
    expect(body.textContent).toMatch(/3.600\.00/);
    expect(body.textContent).toMatch(/291\.60/);
    expect(body.textContent).toMatch(/3.891\.60/);
  });

  it('the Lieferscheine tab lists every note with its order', async () => {
    const withNotes = [ORDER({ status: 'delivered', deliveryNotes: [{ id: 'dn_1', number: 'LS-2026-0031', status: 'issued', shippedOn: '2026-11-12' }] })];
    withCapabilities(baseCanned(withNotes), 'ws_test', { tab: 'notes' });
    expect((await screen.findAllByText('LS-2026-0031')).length).toBeGreaterThan(0);
    expect(screen.getByText('AU-2026-0001')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: de.so.tabs.notes })).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByRole('button', { name: de.so.action.new })).not.toBeInTheDocument();
  });

  it('the Pipeline tab is the Aufträge page with the deals surface inside, four tabs', async () => {
    withCapabilities({ ...baseCanned(), whoami: whoamiWith(['read_sales', 'issue', 'read_books']), deals_list: ok({ stages: [], deals: [] }) }, 'ws_test', { tab: 'pipeline' });
    expect(await screen.findByRole('tab', { name: de.so.tabs.pipeline })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getAllByRole('tab').map((n) => n.textContent)).toEqual([de.so.tabs.orders, de.so.tabs.notes, de.so.tabs.pipeline, de.so.tabs.forecast]);
    expect(screen.getByRole('heading', { level: 1, name: de.so.tab.title })).toBeInTheDocument();
  });

  it('the Prognose tab has one title: its switches stand beside the tabs, its choices behind the one gear', async () => {
    const month = { periodKey: '2026-12', weightedOpenMinor: 176750, wonUninvoicedMinor: 0, openQuotesMinor: 0, totalMinor: 176750 };
    withCapabilities(
      {
        ...baseCanned(),
        whoami: whoamiWith(['read_sales', 'issue', 'read_books', 'deals.read']),
        forecast_weighted_pipeline: ok({ groupBy: 'stage', rows: [{ key: 's', label: 'Lead', dealCount: 1, valueBaseMinor: 353500, weightedMinor: 176750 }], totalDealCount: 1, totalValueBaseMinor: 353500, totalWeightedMinor: 176750, baseCurrency: 'CHF' }),
        forecast_revenue: ok({ rows: [month], totalMinor: 176750, excluded: [], baseCurrency: 'CHF', openDeals: [] }),
      },
      'ws_test',
      { tab: 'forecast' },
    );
    expect(await screen.findByRole('radiogroup', { name: 'Horizont' })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('tab', { name: de.so.tabs.forecast })).toHaveAttribute('aria-selected', 'true'));
    expect(screen.getAllByRole('heading', { level: 1 }).map((h) => h.textContent)).toEqual([de.so.tabs.forecast]);
    expect(document.querySelectorAll('.surface-header')).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: 'Ansicht anpassen' })).toHaveLength(1);
    expect(screen.getByRole('radiogroup', { name: 'Horizont' }).closest('.so-tabrow')).not.toBeNull();
  });

  it('who may not read the books gets no Prognose tab, and a direct address brings it back neither: the padlock says why', async () => {
    const view = withCapabilities(baseCanned());
    expect(await screen.findByText('AU-2026-0001')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('tab', { name: de.so.tabs.forecast })).toBeNull());
    expect(screen.getAllByRole('tab').map((n) => n.textContent)).toEqual([de.so.tabs.orders, de.so.tabs.notes, de.so.tabs.pipeline]);
    view.unmount();

    const denied = reject('permission_denied', {}, 403);
    withCapabilities(
      { ...baseCanned(), forecast_weighted_pipeline: denied, forecast_sales_kpis: denied, forecast_revenue: denied, forecast_vs_actual: denied },
      'ws_test',
      { tab: 'forecast' },
    );
    expect(await screen.findByText(/Kein Zugriff/)).toBeInTheDocument();
    await waitFor(() => expect(screen.getAllByRole('tab').map((n) => n.textContent)).toEqual([de.so.tabs.orders, de.so.tabs.notes, de.so.tabs.pipeline]));
  });
});

describe('SalesOrders, Ausliefern line by line (US-D03.15, ful-partial)', () => {
  const order = ORDER({ status: 'partially_delivered' });
  const detail = ok({
    salesOrder: order,
    lines: [
      { id: 'sl_1', itemId: null, description: 'Holzregal', qty: 6000, unitPriceMinor: 5000, taxCode: null, deliveredQty: 1000, invoicedQty: 0, backorderQty: 0, outstandingQty: 5000 },
      { id: 'sl_2', itemId: null, description: 'Schublade', qty: 2000, unitPriceMinor: 2000, taxCode: null, deliveredQty: 0, invoicedQty: 0, backorderQty: 0, outstandingQty: 2000 },
      { id: 'sl_3', itemId: null, description: 'Montage', qty: 1000, unitPriceMinor: 9000, taxCode: null, deliveredQty: 1000, invoicedQty: 0, backorderQty: 0, outstandingQty: 0 },
    ],
    deliveryNotes: [],
    invoiceIds: [],
  });

  async function openDialog(canned: Canned) {
    const user = userEvent.setup();
    withCapabilities(canned);
    await user.click(await openRow());
    await user.click(await screen.findByRole('button', { name: de.so.action.deliver }));
    return { user, dialog: await screen.findByRole('dialog') };
  }

  it('prefills each open line with its open quantity, leaves a delivered line out, and sends the lowered quantities', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const canned: Canned = {
      ...baseCanned([order]),
      sales_order_get: detail,
      delivery_note_create: (input) => {
        asked.push({ action: 'delivery_note_create', input });
        return ok({ deliveryNote: { id: 'dn_9' } });
      },
      delivery_note_issue: (input) => {
        asked.push({ action: 'delivery_note_issue', input });
        return ok({ deliveryNote: { id: 'dn_9', status: 'issued' } });
      },
    };
    const { user, dialog } = await openDialog(canned);
    const shelf = screen.getByRole('spinbutton', { name: `${de.so.field.qty} Holzregal` });
    const drawer = screen.getByRole('spinbutton', { name: `${de.so.field.qty} Schublade` });
    expect(shelf).toHaveValue(5);
    expect(drawer).toHaveValue(2);
    expect(screen.queryByRole('spinbutton', { name: `${de.so.field.qty} Montage` })).not.toBeInTheDocument();
    await user.clear(shelf);
    await user.type(shelf, '3');
    await user.clear(drawer);
    await user.type(drawer, '0');
    // The only location is chosen already; the primary of the dialog ships.
    const go = Array.from(dialog.querySelectorAll('button')).find((b) => b.textContent === de.so.action.deliver) as HTMLButtonElement;
    await user.click(go);
    await waitFor(() => expect(asked.map((a) => a.action)).toEqual(['delivery_note_create', 'delivery_note_issue']));
    expect(asked[0]?.input.lines).toEqual([{ soLineId: 'sl_1', qty: 3000 }]);
    expect(asked[0]?.input.locationId).toBe('loc_1');
    expect(asked[1]?.input.deliveryNoteId).toBe('dn_9');
    expect(asked[1]?.input).not.toHaveProperty('shippedOn');
    expect(asked[1]?.input).not.toHaveProperty('invoice');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('US-D03.39: delivers and invoices in one act only where the company set it, and says what stopped it', async () => {
    const issued: Record<string, unknown>[] = [];
    let answer: RestResponse = { status: 422, body: { ok: false, error: 'needs_tax_code' } };
    const canned: Canned = {
      ...baseCanned([order]),
      sales_order_get: detail,
      settings_get: (input) => ok({ setting: { key: input.key, value: input.key === 'sales_orders.deliver_and_invoice' ? 'on' : 'off' } }),
      delivery_note_create: ok({ deliveryNote: { id: 'dn_9' } }),
      delivery_note_issue: (input) => {
        issued.push(input);
        return answer;
      },
    };
    const { user } = await openDialog(canned);
    const both = await screen.findByRole('button', { name: de.so.action.deliverAndInvoice });
    await user.click(both);
    expect(await screen.findByText(de.so.error.needs_tax_code)).toBeInTheDocument();
    answer = ok({ deliveryNote: { id: 'dn_9', status: 'issued' }, invoiceId: 'doc_7' });
    await user.click(both);
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(issued.map((i) => i.invoice)).toEqual([true, true]);
  });

  it('all lines at zero is refused before anything is written (never an empty lines list)', async () => {
    const asked: string[] = [];
    const canned: Canned = {
      ...baseCanned([order]),
      sales_order_get: detail,
      delivery_note_create: () => {
        asked.push('create');
        return ok({ deliveryNote: { id: 'dn_9' } });
      },
    };
    const { user, dialog } = await openDialog(canned);
    for (const name of ['Holzregal', 'Schublade']) {
      const input = screen.getByRole('spinbutton', { name: `${de.so.field.qty} ${name}` });
      await user.clear(input);
      await user.type(input, '0');
    }
    await user.click(Array.from(dialog.querySelectorAll('button')).find((b) => b.textContent === de.so.action.deliver) as HTMLButtonElement);
    expect(await screen.findByText(de.so.error.no_lines)).toBeInTheDocument();
    expect(asked).toEqual([]);
  });

  it('over_delivery from the engine marks its line and keeps the dialog open', async () => {
    const canned: Canned = {
      ...baseCanned([order]),
      sales_order_get: detail,
      delivery_note_create: reject('over_delivery', { position: 2, qty: 3000, outstanding: 2000 }),
    };
    const { user, dialog } = await openDialog(canned);
    await user.click(Array.from(dialog.querySelectorAll('button')).find((b) => b.textContent === de.so.action.deliver) as HTMLButtonElement);
    expect(await screen.findByText(de.so.error.over_delivery)).toBeInTheDocument();
    expect(screen.getByRole('spinbutton', { name: `${de.so.field.qty} Schublade` })).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('spinbutton', { name: `${de.so.field.qty} Holzregal` })).not.toHaveAttribute('aria-invalid');
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });
});

describe('SalesOrders, saved views and own fields (US-D03.17, list-views and ord-fields)', () => {
  const VIEW = { viewId: 'sv_1', entityKind: 'sales_order', name: 'Offen mit Rückstand', shared: true, ownerActor: null, filters: {}, sort: [], columns: [], layout: 'list', isDefault: false };
  const TEXT_DEF = { fieldDefId: 'fd_1', entityKind: 'sales_order', key: 'kostenstelle', labelI18n: { 'de-CH': 'Kostenstelle', en: 'Cost centre' }, type: 'text', options: null, required: false, defaultValue: null, sort: 1, archived: false, draft: false };
  const NOTE_DEF = { fieldDefId: 'fd_2', entityKind: 'delivery_note', key: 'spediteur', labelI18n: { 'de-CH': 'Spediteur', en: 'Carrier' }, type: 'select', options: ['Post', 'Planzer'], required: true, defaultValue: null, sort: 1, archived: false, draft: false };

  it('no saved view and no field: neither control shows', async () => {
    const user = userEvent.setup();
    withCapabilities({ ...baseCanned(), list_saved_views: ok({ savedViews: [] }), list_field_defs: ok({ fieldDefs: [] }) });
    await user.click(await openRow());
    await waitFor(() => expect(document.querySelector('.so-order')).not.toBeNull());
    expect(screen.queryByRole('combobox', { name: de.so.savedView })).not.toBeInTheDocument();
    expect(screen.queryByRole('group', { name: de.so.field.own })).not.toBeInTheDocument();
  });

  it('the list offers the saved views and sends the chosen one to sales_order_list as savedViewId', async () => {
    const user = userEvent.setup();
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const canned: Canned = {
      ...baseCanned(),
      list_saved_views: ok({ savedViews: [VIEW] }),
      sales_order_list: (input) => {
        asked.push({ action: 'sales_order_list', input });
        return ok({ salesOrders: [ORDER()] });
      },
    };
    withCapabilities(canned);
    const picker = await screen.findByRole('combobox', { name: de.so.savedView });
    await user.click(picker);
    await user.click(await screen.findByRole('option', { name: 'Offen mit Rückstand' }));
    await waitFor(() => expect(asked.some((a) => a.input.savedViewId === 'sv_1')).toBe(true));
  });

  it('the open order renders its own fields with their value and stores an edit when the field is left', async () => {
    const user = userEvent.setup();
    const sets: Record<string, unknown>[] = [];
    withCapabilities({
      ...baseCanned(),
      list_field_defs: (input) => ok({ fieldDefs: input.entityKind === 'sales_order' ? [TEXT_DEF] : [] }),
      list_field_values: ok({ values: [{ fieldDefId: 'fd_1', key: 'kostenstelle', type: 'text', value: 'KST-10', archived: false }] }),
      set_field_value: (input) => {
        sets.push(input);
        return ok({});
      },
    });
    await user.click(await openRow());
    const input = await screen.findByLabelText('Kostenstelle');
    expect(input).toHaveValue('KST-10');
    await user.clear(input);
    await user.type(input, 'KST-20');
    await user.tab();
    await waitFor(() => expect(sets.at(-1)).toMatchObject({ entityKind: 'sales_order', entityId: 'so_1', fieldKey: 'kostenstelle', value: 'KST-20' }));
  });

  it('a refused value is marked at its field', async () => {
    const user = userEvent.setup();
    withCapabilities({
      ...baseCanned(),
      list_field_defs: (input) => ok({ fieldDefs: input.entityKind === 'sales_order' ? [TEXT_DEF] : [] }),
      list_field_values: ok({ values: [] }),
      set_field_value: reject('invalid_field_value', { field: 'kostenstelle' }),
    });
    await user.click(await openRow());
    await user.type(await screen.findByLabelText('Kostenstelle'), 'x');
    await user.tab();
    const slot = (await screen.findByRole('alert')).closest('.so-field-slot');
    expect(slot?.textContent).toContain('Kostenstelle');
  });

  it('the Ausliefern dialog renders the Lieferschein fields, refuses an empty required one, and stores them before issuing', async () => {
    const user = userEvent.setup();
    const order = ORDER({ status: 'confirmed' });
    const asked: string[] = [];
    let fieldInput: Record<string, unknown> | null = null;
    withCapabilities({
      ...baseCanned([order]),
      sales_order_get: ok({
        salesOrder: order,
        lines: [{ id: 'sl_1', itemId: null, description: 'Holzregal', qty: 2000, unitPriceMinor: 5000, taxCode: null, deliveredQty: 0, invoicedQty: 0, backorderQty: 0, outstandingQty: 2000 }],
        deliveryNotes: [],
        invoiceIds: [],
      }),
      list_field_defs: (input) => ok({ fieldDefs: input.entityKind === 'delivery_note' ? [NOTE_DEF] : [] }),
      list_field_values: ok({ values: [] }),
      delivery_note_create: () => {
        asked.push('create');
        return ok({ deliveryNote: { id: 'dn_7' } });
      },
      set_field_value: (input) => {
        asked.push('field');
        fieldInput = input;
        return ok({});
      },
      delivery_note_issue: () => {
        asked.push('issue');
        return ok({ deliveryNote: { id: 'dn_7', status: 'issued' } });
      },
    });
    await user.click(await openRow());
    await user.click(await screen.findByRole('button', { name: de.so.action.deliver }));
    const dialog = await screen.findByRole('dialog');
    const go = () => Array.from(dialog.querySelectorAll('button')).find((b) => b.textContent === de.so.action.deliver) as HTMLButtonElement;
    await user.click(go());
    expect(await screen.findByText(de.so.error.field_required)).toBeInTheDocument();
    expect(asked).toEqual([]);
    await user.click(screen.getByRole('combobox', { name: 'Spediteur' }));
    await user.click(await screen.findByRole('option', { name: 'Planzer' }));
    await user.click(go());
    await waitFor(() => expect(asked).toEqual(['create', 'field', 'issue']));
    expect(fieldInput).toMatchObject({ entityKind: 'delivery_note', entityId: 'dn_7', fieldKey: 'spediteur', value: 'Planzer' });
  });
});

describe('SalesOrders, a new one half typed (D315 point 4)', () => {
  // The page frame opens a page only when the person is known (`PersonGate`).
  beforeEach(() => personIs('studio'));

  it('is there again after the page was left; «Eingaben verwerfen» empties the open form', async () => {
    const user = userEvent.setup();
    const open = async () => user.click((await screen.findAllByRole('button', { name: de.so.action.new }))[0]);
    const field = async () => (await screen.findByRole('dialog')).querySelector<HTMLInputElement>('form input.field:not([type=date])')!;
    const first = withCapabilities(baseCanned());
    await open();
    const before = (await field()).value;
    await user.type(await field(), '7');
    first.unmount();
    withCapabilities(baseCanned());
    await open();
    expect(await field()).toHaveValue(`${before}7`);
    await user.click(screen.getByRole('button', { name: 'Eingaben verwerfen' }));
    expect(await field()).toHaveValue(before);
  });

  it('never fills a stored order with it, and never keeps that order as the new one', async () => {
    const user = userEvent.setup();
    withCapabilities(baseCanned([ORDER({ status: 'draft' })]));
    const field = () => screen.getByRole('dialog').querySelector<HTMLInputElement>('form input.field:not([type=date])')!;
    const kept = () => Object.entries(storedIn(localStorage)).filter(([name]) => name.startsWith('till-kept:'));
    await user.click((await screen.findAllByRole('button', { name: de.so.action.new }))[0]);
    await user.type(field(), '7');
    const before = kept();
    expect(before).toHaveLength(1);
    await user.click(screen.getByRole('button', { name: de.so.drawer.close }));
    await user.click(await openRow());
    await user.click(await screen.findByRole('button', { name: /Bearbeiten/ }));
    await screen.findByRole('form', { name: de.so.action.edit });
    expect(field()).not.toHaveValue('7');
    await user.type(field(), '9');
    expect(screen.queryByRole('button', { name: 'Eingaben verwerfen' })).toBeNull();
    expect(kept()).toEqual(before);
  });
});
