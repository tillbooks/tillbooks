/**
 * D236 Einkauf (slice E): the person's columns on the Wareneingänge and Anforderungen lists (ek-list-columns), the
 * person's choice of Einkauf tabs over the workspace default (ek-list-nav, `purchasing.order_tabs`), the eVV slot on
 * a posted supplier bill (ek-ch-evv) and the margin-scheme flag on the item page (ek-ch-margin, shown only while
 * `purchasing.margin_scheme` is on). Copy through the catalogue, never a literal typed here.
 */
import { describe, it, expect } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import type { ReactNode } from 'react';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { CapabilitiesProvider } from '../../lib/CapabilitiesProvider';
import { PrefsProvider, PrefsStore } from '../../lib/prefs';
import { chosenList } from '../../components/PrefChips';
import { EINKAUF_TABS, personalTabs, shownTabs, withEinkaufNav } from '../../components/EinkaufNav';
import { EINKAUF_TAB_IDS, GR_LIST_COLUMNS, GR_LIST_COLUMNS_DEFAULT } from '../../../../src/core/customization/prefDefs/purchasing.js';
import GoodsReceipt from '../GoodsReceipt/index';
import Requisitions from '../Requisitions/index';
import { EvvSlot } from '../GoodsReceipt/EvvSlot';
import { ItemMarginScheme } from './ItemMarginScheme';
import grDe from '../GoodsReceipt/messages.de-CH.json';
import reqDe from '../Requisitions/messages.de-CH.json';
import itemDe from '../Items/messages.de-CH.json';
import po from './messages.de-CH.json';
import appDe from '../../i18n/de-CH.json';
import versionsDe from '../PurchaseVersions/messages.de-CH.json';

type Handler = (input: Record<string, unknown>) => RestResponse;
type Canned = Record<string, RestResponse | Handler>;
type Call = { action: string; input: Record<string, unknown> };

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });
const reject = (error: string, extra: Record<string, unknown> = {}): RestResponse => ({ status: 422, body: { ok: false, error, ...extra } });
const WHOAMI = (capabilities: string[]) => ok({ actor: 'studio', role: null, isMember: true, provisioned: true, memberId: 'm1', userId: 'u1', capabilities });

function mount(node: ReactNode, c: Canned, calls: Call[] = [], prefs: Record<string, unknown> = {}, at = '/') {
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
            <MemoryRouter initialEntries={[at]}>
              <PrefsProvider store={store}>{node}</PrefsProvider>
            </MemoryRouter>
          </CapabilitiesProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
  return calls;
}

describe('chosenList (the one reader of a column pref)', () => {
  it('keeps the known members in the stored order, once each, and reads garbage as the default', () => {
    expect(chosenList(['value', 'order', 'bogus', 'value'], GR_LIST_COLUMNS, GR_LIST_COLUMNS_DEFAULT)).toEqual(['value', 'order']);
    expect(chosenList('nope', GR_LIST_COLUMNS, GR_LIST_COLUMNS_DEFAULT)).toEqual([...GR_LIST_COLUMNS_DEFAULT]);
    expect(chosenList([], GR_LIST_COLUMNS, GR_LIST_COLUMNS_DEFAULT)).toEqual([]);
  });
});

describe('Wareneingänge list columns (goods_receipts.columns)', () => {
  const GR = { id: 'gr_1', number: 'GR-2026-0001', status: 'posted', poId: 'po_1', poNumber: 'BE-2026-0009', supplierName: 'Muster Lieferant GmbH', receivedAt: '2026-03-04', lineCount: 3, valueRappen: 40000, overReceiptQty: 0, supplierDeliveryNote: 'LS-77', billingStatus: 'unbilled' };
  const canned: Canned = {
    whoami: WHOAMI(['read_master_data', 'manage_master_data']),
    goods_receipt_list: ok({ goodsReceipts: [GR] }),
    po_list: ok({ pos: [] }),
    list_items: ok({ items: [] }),
  };

  it('shows the meta in the person order and leaves the value out when it is off', async () => {
    mount(<GoodsReceipt />, canned, [], { 'goods_receipts.columns': ['lines', 'supplier'] }, '/goods-receipts');
    const row = await screen.findByRole('row', { name: /GR-2026-0001/ });
    expect(within(row).getByText(`3 Pos. · Muster Lieferant GmbH`)).toBeTruthy();
    expect(within(row).queryByText(/BE-2026-0009/)).toBeNull();
    expect(within(row).queryByText(/400\.00/)).toBeNull();
  });

  it('keeps today\'s list by default: order, supplier, date, delivery note and the value', async () => {
    mount(<GoodsReceipt />, canned, [], {}, '/goods-receipts');
    const row = await screen.findByRole('row', { name: /GR-2026-0001/ });
    expect(within(row).getByText(/BE-2026-0009 · Muster Lieferant GmbH · .* · LS-77/)).toBeTruthy();
    expect(within(row).getByText(/400\.00/)).toBeTruthy();
  });

  it('the page gear turns a column on at the end of the list', async () => {
    mount(<GoodsReceipt />, canned, [], { 'goods_receipts.columns': ['supplier'] }, '/goods-receipts');
    const user = userEvent.setup();
    await screen.findByRole('row', { name: /GR-2026-0001/ });
    await user.click(screen.getAllByRole('button', { name: appDe.pageView.open })[0]!);
    const chips = await screen.findByRole('group', { name: grDe.goodsReceipt.list.columns });
    await user.click(within(chips).getByRole('button', { name: grDe.goodsReceipt.list.column.order }));
    const row = await screen.findByRole('row', { name: /GR-2026-0001/ });
    await waitFor(() => expect(within(row).getByText('Muster Lieferant GmbH · BE-2026-0009')).toBeTruthy());
  });
});

describe('Anforderungen list columns (requisitions.columns)', () => {
  const REQ = { id: 'req_1', number: 'REQ-2026-0007', status: 'draft', requesterId: 'user_1', neededBy: '2026-12-15', urgency: 'normal', description: 'Werkstatt', currency: 'CHF', costCenterId: null, projectId: null, totalEstimatedRappen: 2400, lines: [{ id: 'l1' }, { id: 'l2' }], approvalEvents: [], conversions: [] };
  const canned: Canned = {
    whoami: WHOAMI(['read_master_data', 'manage_master_data']),
    requisition_list: ok({ requisitions: [REQ] }),
    list_items: ok({ items: [] }),
    list_contacts: ok({ contacts: [] }),
    list_cost_centers: ok({ costCenters: [] }),
    project_list: ok({ projects: [] }),
    list_members: ok({ members: [] }),
    list_saved_views: ok({ savedViews: [] }),
    requisition_my_pending_approvals: ok({ tasks: [] }),
  };
  // A head's name, without its sort and filter buttons.
  const headers = () => screen.getAllByRole('columnheader').map((h) => h.querySelector('.hf-sort__label')?.textContent ?? h.textContent ?? '');

  it('shows number and status, then the chosen columns in the person order', async () => {
    mount(<Requisitions />, canned, [], { 'requisitions.columns': ['lines', 'description'] }, '/requisitions');
    await screen.findByText('REQ-2026-0007');
    const h = headers();
    expect(h.slice(0, 4)).toEqual([reqDe.requisitions.col.number, reqDe.requisitions.col.status, reqDe.requisitions.col.lines, reqDe.requisitions.col.description]);
    expect(h).not.toContain(reqDe.requisitions.col.requester);
    expect(screen.getByText('Werkstatt')).toBeTruthy();
  });

  it('keeps today\'s columns by default', async () => {
    mount(<Requisitions />, canned, [], {}, '/requisitions');
    await screen.findByText('REQ-2026-0007');
    const c = reqDe.requisitions.col;
    expect(headers().slice(0, 6)).toEqual([c.number, c.status, c.requester, c.neededBy, c.urgency, c.total]);
  });
});

describe('the person\'s Einkauf tabs (purchasing.order_tabs over purchasing.area_tabs)', () => {
  const Wrapped = withEinkaufNav(() => <p>Fläche</p>);
  const settings = (on: boolean): Canned => ({ settings_get: (input) => ok({ setting: { key: input.key, value: on } }) });

  it('the pure rule: no choice follows the workspace, a choice wins either way, unknown ids are dropped', () => {
    expect(EINKAUF_TABS.map((t) => t.path.slice(1))).toEqual([...EINKAUF_TAB_IDS]);
    expect(personalTabs({})).toBeNull();
    expect(personalTabs({ tabs: ['purchasing', 'bogus'] })).toEqual(['purchasing']);
    expect(shownTabs({}, true)).toHaveLength(EINKAUF_TABS.length);
    expect(shownTabs({}, false)).toHaveLength(0);
    expect(shownTabs({ tabs: ['goods-receipts', 'purchasing'] }, false).map((t) => t.path)).toEqual(['/purchasing', '/goods-receipts']);
    expect(shownTabs({ tabs: [] }, true)).toHaveLength(0);
  });

  it('shows only the person\'s tabs while the workspace shows all of them', async () => {
    mount(<Wrapped />, settings(true), [], { 'purchasing.order_tabs': { tabs: ['purchasing', 'supplier-returns'] } }, '/purchasing');
    const nav = await screen.findByRole('navigation', { name: appDe.einkaufNav.label });
    expect(within(nav).getAllByRole('link').map((l) => l.getAttribute('href'))).toEqual(['/purchasing', '/supplier-returns']);
  });

  it('a person who chose tabs sees them even when the workspace turned the strip off', async () => {
    mount(<Wrapped />, settings(false), [], { 'purchasing.order_tabs': { tabs: ['goods-receipts'] } }, '/goods-receipts');
    const nav = await screen.findByRole('navigation', { name: appDe.einkaufNav.label });
    expect(within(nav).getAllByRole('link')).toHaveLength(1);
  });

  it('the strip gear hides a tab for this person only', async () => {
    mount(<Wrapped />, settings(true), [], {}, '/purchasing');
    const user = userEvent.setup();
    const nav = await screen.findByRole('navigation', { name: appDe.einkaufNav.label });
    await user.click(within(nav).getByRole('button', { name: appDe.einkaufNav.customize }));
    const chips = await screen.findByRole('group', { name: appDe.einkaufNav.tabs });
    await user.click(within(chips).getByRole('button', { name: versionsDe.nav.poVersions }));
    await waitFor(() => expect(within(nav).getAllByRole('link')).toHaveLength(EINKAUF_TABS.length - 1));
    expect(within(nav).queryByRole('link', { name: versionsDe.nav.poVersions })).toBeNull();
  });
});

describe('the eVV slot on a posted supplier bill (ek-ch-evv)', () => {
  it('reads and files on the vendor_bill, with its own key', async () => {
    const calls: Call[] = [];
    const errors: unknown[] = [];
    mount(
      <EvvSlot workspaceId="ws_test" entityKind="vendor_bill" entityId="bill_1" canWrite onError={(e) => errors.push(e)} />,
      { evv_get: ok({ evv: null }), files_list_linked: ok({ files: [] }), evv_file: ok({ evv: { evvNumber: '26CH0042' } }) },
      calls,
    );
    const words = po.po.d.evv;
    const slot = await screen.findByRole('region', { name: words.title });
    const user = userEvent.setup();
    await user.click(within(slot).getByRole('button', { name: new RegExp(words.save) }));
    await user.type(within(slot).getByLabelText(words.number), '26CH0042');
    await user.click(within(slot).getByRole('button', { name: words.save }));
    await waitFor(() => expect(calls.some((c) => c.action === 'evv_file')).toBe(true));
    expect(calls.find((c) => c.action === 'evv_get')?.input).toMatchObject({ entityKind: 'vendor_bill', entityId: 'bill_1' });
    const filed = calls.find((c) => c.action === 'evv_file');
    expect(filed?.input).toMatchObject({ entityKind: 'vendor_bill', entityId: 'bill_1', evvNumber: '26CH0042' });
    expect(typeof filed?.input.idempotencyKey).toBe('string');
    expect(errors).toEqual([]);
  });
});

describe('the margin-scheme flag on the item page (ek-ch-margin)', () => {
  const words = itemDe.item.marginScheme;
  const base = (on: boolean, flagged: boolean, extra: Canned = {}): Canned => ({
    whoami: WHOAMI(['read_master_data', 'manage_master_data', 'post']),
    settings_get: (input) => ok({ setting: { key: input.key, value: on } }),
    get_item: ok({ item: { id: 'item_1' }, components: [], marginScheme: flagged }),
    ...extra,
  });

  it('is absent while purchasing.margin_scheme is off (the default)', async () => {
    const calls = mount(<ItemMarginScheme workspaceId="ws_test" itemId="item_1" />, base(false, false));
    await waitFor(() => expect(calls.some((c) => c.action === 'get_item')).toBe(true));
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByTestId('item-margin-scheme')).toBeNull();
  });

  it('flags the item through item_set_margin_scheme with its own key, and shows it pressed', async () => {
    const calls: Call[] = [];
    let kept: unknown = false;
    mount(
      <ItemMarginScheme workspaceId="ws_test" itemId="item_1" />,
      base(true, false, {
        item_set_margin_scheme: (input) => ok({ itemId: 'item_1', marginScheme: (kept = input.marginScheme), changed: true }),
        get_item: () => ok({ item: { id: 'item_1' }, components: [], marginScheme: kept }),
      }),
      calls,
    );
    const user = userEvent.setup();
    const button = await screen.findByRole('button', { name: words.turnOn });
    expect(button.getAttribute('aria-pressed')).toBe('false');
    await user.click(button);
    const pressed = await screen.findByRole('button', { name: words.turnOff });
    expect(pressed.getAttribute('aria-pressed')).toBe('true');
    const set = calls.find((c) => c.action === 'item_set_margin_scheme');
    expect(set?.input).toMatchObject({ itemId: 'item_1', marginScheme: true });
    expect(typeof set?.input.idempotencyKey).toBe('string');
  });

  it('a refusal keeps the flag as it was', async () => {
    mount(<ItemMarginScheme workspaceId="ws_test" itemId="item_1" />, base(true, true, { item_set_margin_scheme: reject('permission_denied') }));
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: words.turnOff }));
    await screen.findByRole('alert');
    expect(screen.getByRole('button', { name: words.turnOff }).getAttribute('aria-pressed')).toBe('true');
  });
});
