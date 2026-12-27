/**
 * No raw id on a purchasing page (S21, flow walk cause K): a record is its number or its name, a booked movement the
 * word, a VAT code `none` «Ohne MWST». Every page is mounted with names the reads do NOT give (a deleted item, a
 * supplier outside the loaded list), because that is where an id used to stand in for one. Invented data.
 */
import { describe, it, expect } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { CapabilitiesProvider } from '../../lib/CapabilitiesProvider';
import GoodsReceipt from '../GoodsReceipt';
import Requisitions from '../Requisitions';
import SupplierReturns from '../SupplierReturns';
import ThreeWayMatch from '../ThreeWayMatch';
import Purchasing from './index';

type Canned = Record<string, RestResponse>;
const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });

/** `<kind>_<something>`, as the engine mints ids, and the page's own `item:<id>` key. */
const RAW_ID = /\b(?:ws|grdoc|requisition|po|poline|pol|item|contact|vbill|stockmv|stockloc|gr|grl|grline|loc|proj|prj|req|rl|srtn|rsl|user|member|twmatch|lot)_\w+|\bitem:\w+/;

const seen = (): string =>
  [document.body.textContent ?? '', ...['title', 'aria-label', 'placeholder'].flatMap((a) => [...document.body.querySelectorAll(`[${a}]`)].map((e) => e.getAttribute(a) ?? ''))].join('\n');

function mount(page: ReactNode, canned: Canned, path = '/') {
  render(
    <TillClientProvider client={new TillClient(async (action) => canned[action] ?? { status: 404, body: { ok: false, error: 'unknown_action' } })}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <CapabilitiesProvider>
            <MemoryRouter initialEntries={[path]}>{page}</MemoryRouter>
          </CapabilitiesProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
}

const nobody: Canned = {
  whoami: ok({ actor: 'studio', role: null, isMember: true, provisioned: true, memberId: 'm1', userId: 'u1', capabilities: ['read_master_data', 'manage_master_data', 'purchasing.match', 'purchasing.match_override'] }),
  list_contacts: ok({ contacts: [] }),
  list_items: ok({ items: [] }),
  project_list: ok({ projects: [] }),
  list_members: ok({ members: [{ actorId: 'user_9' }] }),
  stock_on_hand: ok({ locations: [{ id: 'loc_1' }] }),
  supplier_price_list: ok({ prices: [{ id: 'sp1', supplierContactId: 'contact_9', itemId: 'item_9', priceRappen: 900, currency: 'CHF', validFrom: '2026-01-01' }] }),
};

const PO = { id: 'po_1', number: 'BE-2026-0001', supplierContactId: 'contact_9', status: 'sent', revision: 1, currency: 'EUR', totalRappen: 210972, netRappen: 210972, grossRappen: 210972, orderDate: '2026-11-20', expectedOn: null, ownerId: 'user_9', projectId: 'proj_9' };
const PO_LINE = { id: 'poline_1', itemId: 'item_9', description: null, qty: 4, qtyMilli: 4000, unitPriceRappen: 52743, unitPriceMicro: 527_430_000, priceUnit: 1, lineTotalRappen: 210972, taxCode: 'none', receivedQty: 0, billedQty: 0, openQty: 4, projectId: 'proj_8' };
const purchasing: Canned = {
  ...nobody,
  po_list: ok({ pos: [PO] }),
  po_get: ok({ po: PO, lines: [PO_LINE], receipts: [], matches: [] }),
  po_open_lines: ok({ lines: [{ lineId: 'poline_1', poId: 'po_1', poNumber: 'BE-2026-0001', itemId: 'item_9', qty: 4, receivedQty: 0, openQty: 4 }] }),
};

const GR = { id: 'gr_1', number: 'GR-2026-0001', status: 'posted', poId: 'po_1', poNumber: 'BE-2026-0001', supplierName: 'Beispiel Teile AG', receivedAt: '2026-03-04', lineCount: 1, valueRappen: 40000, overReceiptQty: 0 };
const GR_LINE = { id: 'grl_1', poLineId: 'poline_1', description: null, qty: 4, locationId: 'stockloc_1', unitCostRappen: 10000, inspectionStatus: 'accepted', movementId: 'stockmv_1', reversalMovementId: null, rejectReason: null, overReceiptQty: 0 };

const REQ_LINE = { id: 'rl_1', lineNo: 1, itemId: 'item_9', description: 'Kabelkanal', qtyMilli: 3000, uom: 'm', estimatedUnitCostRappen: 800, estimatedTotalRappen: 2400, preferredSupplierId: 'contact_9', convertedQtyMilli: 3000, openQtyMilli: 0 };
const REQ = { id: 'req_1', number: 'BA-2026-0007', status: 'converted', requesterId: 'user_9', neededBy: '2026-12-15', urgency: 'normal', description: 'Werkstatt', currency: 'CHF', costCenterId: null, projectId: 'proj_9', totalEstimatedRappen: 2400, lines: [REQ_LINE], approvalEvents: [], openTasks: [], conversions: [{ id: 'c1', purchaseOrderId: 'po_1', purchaseOrderNumber: null, convertedQtyMilli: 3000, createdAt: '2026-03-04T08:00:00.000Z' }] };

const RETURN = { id: 'srtn_1', number: 'RS-2026-0001', kind: 'goods', status: 'draft', returnDate: '2026-08-11', supplierName: 'Beispiel Teile AG', grNumber: 'GR-2026-0001', currency: 'CHF', expectedGrossMinor: 81105, creditedGrossMinor: 0 };

/** Name, page, reads, where, the row or the tab clicked open, and a text only the opened part has. */
const PAGES: [string, ReactNode, Canned, string, string | RegExp | null, string | RegExp][] = [
  ['the order', <Purchasing />, purchasing, '/', /BE-2026-0001/, 'Ohne MWST'],
  ['the open lines', <Purchasing />, purchasing, '/', 'Offene Mengen', 'Erhalten'],
  ['the supplier prices', <Purchasing />, purchasing, '/', 'Lieferantenpreise', /9\.00/],
  ['the receipt', <GoodsReceipt />, { ...nobody, goods_receipt_list: ok({ goodsReceipts: [GR] }), goods_receipt_get: ok({ goodsReceipt: { ...GR, note: null, hasOverReceipt: false, lines: [GR_LINE], events: [{ id: 'ev_1', eventType: 'line_changed', reason: 'add', actor: 'studio', createdAt: '2026-03-04T08:00:00.000Z' }] } }), goods_receipt_preview: ok({ valueRappen: 40000, postable: false, issues: [], lines: [] }), po_get: ok({ lines: [PO_LINE] }) }, '/goods-receipts', /GR-2026-0001/, 'Gebucht'],
  ['the exceptions of the match', <ThreeWayMatch />, { ...nobody, match_three_way_exceptions: ok({ exceptions: [{ billId: 'vbill_1', poId: 'po_1', supplierId: 'contact_9', status: 'variance', valueVarianceRappen: 20000, amountAtRiskRappen: 20000, ageDays: 3 }] }) }, '/', null, /200\.00/],
  ['the requisition', <Requisitions />, { ...nobody, requisition_list: ok({ requisitions: [REQ] }), requisition_get: ok({ requisition: REQ }), list_cost_centers: ok({ costCenters: [] }), list_saved_views: ok({ savedViews: [] }), requisition_my_pending_approvals: ok({ tasks: [] }) }, '/requisitions', /BA-2026-0007/, 'Kabelkanal'],
  ['the offers side by side', <Requisitions />, { ...nobody, requisition_list: ok({ requisitions: [] }), list_saved_views: ok({ savedViews: [] }), settings_get: ok({ setting: { key: 'purchasing.alternatives', value: true } }), po_list: ok({ pos: [PO] }), po_rfq_list: ok({ groups: [{ groupId: 'g1', members: [{ poId: 'po_1', number: 'BE-2026-0001', status: 'draft', role: 'origin', supplierName: 'Beispiel Teile AG', totalBaseRappen: 43600 }], lines: [{ key: 'item:item_9', description: null, qty: 10, offers: [{ poId: 'po_1', unitPriceBaseRappen: 4000 }], cheapestPoId: 'po_1' }] }] }) }, '/requisitions?tab=rfq', null, 'Name fehlt'],
  ['the return', <SupplierReturns />, { ...nobody, supplier_return_list: ok({ supplierReturns: [RETURN] }), supplier_return_get: ok({ supplierReturn: { ...RETURN, reopenMode: null }, lines: [{ id: 'rsl_1', grLineId: 'grl_1', description: null, qty: 3, taxCode: 'none', reasonCode: 'defective', expectedNetMinor: 75025, expectedTaxMinor: 0, reopenedQty: 0 }], credits: [], events: [] }) }, '/', /RS-2026-0001/, 'CHF 750.25'],
];

describe('no raw id on a purchasing page', () => {
  it.each(PAGES)('%s', async (_name, page, canned, path, row, arrived) => {
    mount(page, canned, path);
    if (row !== null) await userEvent.setup().click((await screen.findAllByText(row))[0]!);
    await waitFor(() => expect(screen.getAllByText(arrived).length).toBeGreaterThan(0));
    expect(seen()).not.toMatch(RAW_ID);
    expect(seen()).not.toMatch(/\b(?:none|add)\b/);
    cleanup();
  });

  it('would find one', () => {
    render(<p title="vbill_1">BE-2026-0001</p>);
    expect(seen()).toMatch(RAW_ID);
  });
});
