/**
 * D236 Einkauf (REQ), the Anforderungen surface: ek-req-edit (a draft opens again in the form and saves with
 * its id), ek-req-fields (project, requester, currency, unit travel), ek-req-po-link (the order by number,
 * as a link), ek-req-split (bySupplier), ek-req-inbox (Meine Freigaben), ek-need-list (Nachbestellen,
 * "Bestellung anlegen" per supplier) and ek-list-errors (a refusal in words, never a code). Copy is read from
 * the message fragment. Synthetic data only.
 */
import { describe, it, expect } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import Requisitions from './index';
import de from './messages.de-CH.json';

type Asked = Array<{ action: string; input: Record<string, unknown> }>;
type Canned = Record<string, RestResponse | ((input: Record<string, unknown>) => RestResponse)>;
const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });
const reject = (error: string): RestResponse => ({ status: 422, body: { ok: false, error } });

function transport(canned: Canned, asked: Asked): Transport {
  return async (action, input) => {
    asked.push({ action, input: input ?? {} });
    const entry = canned[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input ?? {}) : entry;
  };
}

const LINE = (over: Record<string, unknown> = {}) => ({
  id: 'rl_1',
  lineNo: 1,
  itemId: null,
  description: 'Kabelkanal',
  qtyMilli: 3000,
  uom: 'm',
  estimatedUnitCostRappen: 800,
  estimatedTotalRappen: 2400,
  preferredSupplierId: 'c_1',
  convertedQtyMilli: 0,
  openQtyMilli: 3000,
  ...over,
});
const REQ = (over: Record<string, unknown> = {}) => ({
  id: 'req_1',
  number: 'REQ-2026-0007',
  status: 'draft',
  requesterId: 'user_1',
  neededBy: '2026-12-15',
  urgency: 'normal',
  description: 'Werkstatt',
  currency: 'CHF',
  costCenterId: null,
  projectId: 'prj_1',
  totalEstimatedRappen: 2400,
  lines: [LINE()],
  approvalEvents: [],
  openTasks: [],
  conversions: [],
  ...over,
});

const base = (detail: Record<string, unknown>): Canned => ({
  requisition_list: ok({ requisitions: [REQ()] }),
  list_items: ok({ items: [] }),
  list_contacts: ok({ contacts: [{ id: 'c_1', name: 'Holz Beispiel AG' }, { id: 'c_2', name: 'Metall Muster GmbH' }] }),
  list_cost_centers: ok({ costCenters: [] }),
  project_list: ok({ projects: [{ id: 'prj_1', code: 'P-1', name: 'Umbau' }] }),
  list_members: ok({ members: [{ actorId: 'user_1', displayName: 'Anna Beispiel' }] }),
  list_saved_views: ok({ savedViews: [] }),
  requisition_my_pending_approvals: ok({ tasks: [] }),
  requisition_get: ok({ requisition: detail }),
});

function mount(canned: Canned, asked: Asked, path = '/requisitions') {
  return render(
    <TillClientProvider client={new TillClient(transport(canned, asked))}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <MemoryRouter initialEntries={[path]}>
            <Requisitions />
          </MemoryRouter>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
}

describe('D236 requisitions: edit and fields', () => {
  it('ek-req-edit + ek-req-fields: a draft opens in the form and saves with its id, project, currency and unit', async () => {
    const asked: Asked = [];
    mount({ ...base(REQ()), requisition_upsert: ok({ requisition: REQ() }) }, asked);
    const user = userEvent.setup();
    await user.click(await screen.findByText('REQ-2026-0007'));
    await user.click(await screen.findByRole('button', { name: /^bearbeiten/i }));
    expect(await screen.findByText(de.requisitions.edit)).toBeInTheDocument();
    expect(screen.getByLabelText(`${de.requisitions.field.uom} 1`)).toHaveValue('m');
    await user.click(screen.getByText(de.requisitions.action.addLine));
    await user.type(screen.getByLabelText(`${de.requisitions.field.description} 2`), 'Klebeband');
    await user.type(screen.getByLabelText(`${de.requisitions.field.qty} 2`), '1');
    await user.click(screen.getByText(de.requisitions.action.save));
    await waitFor(() => expect(asked.some((a) => a.action === 'requisition_upsert')).toBe(true));
    const call = asked.find((a) => a.action === 'requisition_upsert');
    expect(call?.input.id).toBe('req_1');
    expect(call?.input.projectId).toBe('prj_1');
    expect(call?.input.currency).toBe('CHF');
    const lines = call?.input.lines as Array<Record<string, unknown>>;
    expect(lines.map((l) => l.id)).toEqual(['rl_1', null]); // a stored line keeps its box size, an added one is new
    expect(lines[0].uom).toBe('m');
    expect(lines[0].qtyMilli).toBe(3000);
  });
});

describe('S44: a price nobody knows is not 0.00', () => {
  /** Opens the draft, optionally types a cost over the shown one, saves, and answers the line that was sent. */
  const saved = async (shown: number | null, typed?: string): Promise<Record<string, unknown>> => {
    const asked: Asked = [];
    const detail = REQ({ totalEstimatedRappen: shown, lines: [LINE({ estimatedUnitCostRappen: shown, estimatedTotalRappen: shown })] });
    const { unmount } = mount({ ...base(detail), requisition_upsert: ok({ requisition: detail }) }, asked);
    const user = userEvent.setup();
    await user.click(await screen.findByText('REQ-2026-0007'));
    await user.click(await screen.findByRole('button', { name: /^bearbeiten/i }));
    const field = await screen.findByLabelText(`${de.requisitions.field.unitCost} 1`);
    if (typed !== undefined) {
      await user.clear(field);
      if (typed !== '') await user.type(field, typed);
    }
    await user.click(screen.getByText(de.requisitions.action.save));
    await waitFor(() => expect(asked.some((a) => a.action === 'requisition_upsert')).toBe(true));
    unmount();
    return (asked.find((a) => a.action === 'requisition_upsert')?.input.lines as Record<string, unknown>[])[0];
  };

  it('an empty cost sends nothing, a typed 0 and a shown 0.00 send 0', async () => {
    expect((await saved(null)).estimatedUnitCostRappen).toBeUndefined();
    expect((await saved(800, '')).estimatedUnitCostRappen).toBeUndefined();
    expect((await saved(null, '0')).estimatedUnitCostRappen).toBe(0);
    expect((await saved(0)).estimatedUnitCostRappen).toBe(0);
  });

  it('the list and the line say "Preis fehlt"', async () => {
    const detail = REQ({ totalEstimatedRappen: null, lines: [LINE({ estimatedUnitCostRappen: null, estimatedTotalRappen: null })] });
    mount({ ...base(detail), requisition_list: ok({ requisitions: [detail] }) }, []);
    expect(await screen.findByText('Preis fehlt')).toBeInTheDocument();
    await userEvent.setup().click(screen.getByText('REQ-2026-0007'));
    await waitFor(() => expect(screen.getAllByText('Preis fehlt')).toHaveLength(2));
    expect(screen.queryByText(/0\.00/)).toBeNull();
  });

  it('Nachbestellen says it on the line, and stays empty where no supplier is known', async () => {
    const line = { itemName: 'Kette 11-fach', sku: null, unit: 'piece', locationId: null, onHandQty: 0, incomingQty: 0, reorderPointQty: 10, suggestedQty: 10, lineValueRappen: null };
    const list = {
      suppliers: [{ supplierContactId: 'c_1', supplierName: 'Holz Beispiel AG', estimatedTotalRappen: null, unpricedLines: 1, totals: [], lines: [{ ...line, itemId: 'it_1', currency: 'CHF' }] }],
      unassigned: [{ ...line, itemId: 'it_2', itemName: 'Bremsseil', currency: null }],
      count: 2,
    };
    mount({ ...base(REQ()), reorder_list: ok(list) }, [], '/requisitions?tab=reorder');
    expect(await screen.findByText('Bremsseil')).toBeInTheDocument();
    // On the line and as its supplier's total; the line without a supplier stays empty.
    expect(screen.getAllByText('Preis fehlt')).toHaveLength(2);
  });
});

describe('D236 requisitions: the order link and the split', () => {
  it('ek-req-po-link: a conversion names its order by number, as a link into Bestellungen', async () => {
    const asked: Asked = [];
    const detail = REQ({ status: 'converted', conversions: [{ id: 'cv_1', purchaseOrderId: 'po_9', purchaseOrderNumber: 'B-2026-0042', purchaseOrderStatus: 'draft' }] });
    mount(base(detail), asked);
    const user = userEvent.setup();
    await user.click(await screen.findByText('REQ-2026-0007'));
    const link = await screen.findByRole('link', { name: /B-2026-0042/ });
    expect(link).toHaveAttribute('href', '/purchasing?po=po_9');
    expect(screen.queryByText(/po_9/)).not.toBeInTheDocument();
  });

  it('ek-req-split: two preferred suppliers default to one order each, sent as bySupplier', async () => {
    const asked: Asked = [];
    const detail = REQ({ status: 'approved', lines: [LINE(), LINE({ id: 'rl_2', lineNo: 2, description: 'Winkel', preferredSupplierId: 'c_2' })] });
    mount({ ...base(detail), requisition_convert_to_po: ok({ requisition: { ...detail, status: 'converted' } }) }, asked);
    const user = userEvent.setup();
    await user.click(await screen.findByText('REQ-2026-0007'));
    await user.click(await screen.findByText(de.requisitions.action.convert));
    await user.click(screen.getByText(de.requisitions.action.confirmConvert));
    await waitFor(() => expect(asked.some((a) => a.action === 'requisition_convert_to_po')).toBe(true));
    expect(asked.find((a) => a.action === 'requisition_convert_to_po')?.input.bySupplier).toBe(true);
  });

  it('ek-list-errors: a refusal reads as words from the requisition catalogue, never as its code', async () => {
    const asked: Asked = [];
    mount({ ...base(REQ()), requisition_submit: reject('qty_not_convertible') }, asked);
    const user = userEvent.setup();
    await user.click(await screen.findByText('REQ-2026-0007'));
    await user.click(await screen.findByText(de.requisitions.action.submit));
    expect(await screen.findByText(de.requisitions.errors.qty_not_convertible)).toBeInTheDocument();
    expect(screen.queryByText('qty_not_convertible')).not.toBeInTheDocument();
  });
});

describe('D236 requisitions: the inbox and Nachbestellen tabs', () => {
  it('ek-req-inbox: Meine Freigaben lists the approvals the person may decide', async () => {
    const asked: Asked = [];
    const tasks = [{ taskId: 't1', requisitionId: 'req_1', number: 'REQ-2026-0007', requesterId: 'user_1', neededBy: '2026-12-15', urgency: 'high', totalEstimatedRappen: 2400, currency: 'CHF' }];
    mount({ ...base(REQ()), requisition_my_pending_approvals: ok({ tasks }) }, asked, '/requisitions?tab=inbox');
    const table = await screen.findByRole('table', { name: de.requisitions.inbox.caption });
    expect(await within(table).findByText('REQ-2026-0007')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Meine Freigaben (1)' })).toBeInTheDocument();
  });

  it('ek-need-list: Nachbestellen groups per supplier and drafts that supplier\'s order', async () => {
    const asked: Asked = [];
    const list = {
      suppliers: [
        {
          supplierContactId: 'c_1',
          supplierName: 'Holz Beispiel AG',
          estimatedTotalRappen: 15000,
          totals: [{ currency: 'CHF', totalRappen: 15000 }],
          lines: [{ itemId: 'it_1', itemName: 'Kette 11-fach', sku: null, unit: null, locationId: null, onHandQty: 4, incomingQty: 0, reorderPointQty: 10, suggestedQty: 6, unitPriceRappen: 2500, lineValueRappen: 15000, currency: 'CHF' }],
        },
      ],
      unassigned: [],
      count: 1,
    };
    mount({ ...base(REQ()), reorder_list: ok(list), po_draft_from_candidates: ok({ purchaseOrders: [{ poId: 'po_1' }] }) }, asked, '/requisitions?tab=reorder');
    expect(await screen.findByText('Kette 11-fach')).toBeInTheDocument();
    const user = userEvent.setup();
    await user.click(screen.getByText(de.requisitions.reorder.order));
    await waitFor(() => expect(asked.some((a) => a.action === 'po_draft_from_candidates')).toBe(true));
    const call = asked.find((a) => a.action === 'po_draft_from_candidates');
    expect(call?.input.supplierContactId).toBe('c_1');
    expect(call?.input.idempotencyKey).toBeTypeOf('string');
  });

  it('US-D00.45: a warehouse with its own values has its own line with its name and level; the item line stays as it was', async () => {
    const line = { itemId: 'it_1', itemName: 'Kette 11-fach', sku: null, unit: 'piece', locationId: null, incomingQty: 0, lineValueRappen: 6000, currency: 'CHF' };
    const list = {
      suppliers: [
        {
          supplierContactId: 'c_1',
          supplierName: 'Holz Beispiel AG',
          totals: [{ currency: 'CHF', totalRappen: 12000 }],
          lines: [
            { ...line, warehouseId: 'wh_n', warehouseName: 'Lager Nord', onHandQty: 2, reorderPointQty: 6, safetyStockQty: 3, levelQty: 9, suggestedQty: 7 },
            { ...line, warehouseId: null, warehouseName: null, onHandQty: 4, reorderPointQty: 11, safetyStockQty: null, levelQty: 11, suggestedQty: 7 },
          ],
        },
      ],
      unassigned: [],
      count: 2,
    };
    mount({ ...base(REQ()), reorder_list: ok(list) }, [], '/requisitions?tab=reorder');
    expect(await screen.findByText('Kette 11-fach · Lager Nord')).toBeInTheDocument();
    expect(screen.getByText('Kette 11-fach')).toBeInTheDocument();
    expect(screen.getByText('9')).toHaveAttribute('title', 'Meldebestand 6, Sicherheitsbestand 3');
    expect(screen.getByText('11')).not.toHaveAttribute('title');
  });

  it('A02: a carton says the need and the cartons, the value is the engine\'s, and CHF and EUR are two totals', async () => {
    const line = { itemName: 'Kette 11-fach', sku: null, unit: 'piece', locationId: null, onHandQty: 0, incomingQty: 0, reorderPointQty: 10, suggestedQty: 10, orderQty: 12, unitPriceRappen: 500 };
    const list = {
      suppliers: [
        {
          supplierContactId: 'c_1',
          supplierName: 'Holz Beispiel AG',
          estimatedTotalRappen: null,
          totals: [
            { currency: 'CHF', totalRappen: 6000 },
            { currency: 'EUR', totalRappen: 1500 },
          ],
          lines: [
            { ...line, itemId: 'it_1', orderPurchaseQty: 1, purchaseUnit: 'Karton', purchaseFactor: 12, lineValueRappen: 6000, currency: 'CHF' },
            { ...line, itemId: 'it_2', itemName: 'Bremsseil', orderQty: 10, orderPurchaseQty: null, purchaseUnit: null, purchaseFactor: null, unitPriceRappen: 150, lineValueRappen: 1500, currency: 'EUR' },
          ],
        },
      ],
      unassigned: [],
      count: 2,
    };
    mount({ ...base(REQ()), reorder_list: ok(list) }, [], '/requisitions?tab=reorder');
    expect(await screen.findByText('10 Stück → 1 Karton (12)')).toBeInTheDocument();
    expect(screen.getByText('10 Stück')).toBeInTheDocument();
    expect(screen.getAllByText(/60\.00/).length).toBeGreaterThan(0);
    expect(screen.queryByText(/75\.00/)).toBeNull();
    expect(screen.getByText(/CHF.*60\.00.*·.*EUR.*15\.00/)).toBeInTheDocument();
  });

  it('ek-need-max + ek-need-mto: the line\'s edit control saves maximum, multiple and "pro Auftrag"', async () => {
    const asked: Asked = [];
    const list = {
      suppliers: [
        {
          supplierContactId: 'c_1',
          supplierName: 'Holz Beispiel AG',
          estimatedTotalRappen: 15000,
          totals: [{ currency: 'CHF', totalRappen: 15000 }],
          lines: [{ itemId: 'it_1', itemName: 'Kette 11-fach', sku: null, unit: null, locationId: null, onHandQty: 4, incomingQty: 0, reorderPointQty: 10, suggestedQty: 6, unitPriceRappen: 2500, lineValueRappen: 15000, currency: 'CHF' }],
        },
      ],
      unassigned: [],
      count: 1,
    };
    mount({ ...base(REQ()), reorder_list: ok(list), reorder_policy_list: ok({ policies: [] }), reorder_policy_set: ok({ policy: {} }) }, asked, '/requisitions?tab=reorder');
    expect(await screen.findByText('Kette 11-fach')).toBeInTheDocument();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: /^bearbeiten/i }));
    await user.type(await screen.findByLabelText(de.requisitions.reorder.max), '30');
    await user.type(screen.getByLabelText(de.requisitions.reorder.multiple), '12');
    await user.click(screen.getByRole('radio', { name: de.requisitions.reorder.perOrder }));
    await user.click(screen.getByText(de.requisitions.action.save));
    await waitFor(() => expect(asked.some((a) => a.action === 'reorder_policy_set')).toBe(true));
    const call = asked.find((a) => a.action === 'reorder_policy_set');
    expect(call?.input).toMatchObject({ itemId: 'it_1', maxQty: 30, orderMultiple: 12, buyOnOrder: true });
  });
});

describe('D236 requisitions: the Anfragen tab', () => {
  const group = {
    groupId: 'g1',
    members: [
      { poId: 'po_a', number: 'B-2026-0001', status: 'draft', role: 'origin', supplierName: 'Holz Beispiel AG', totalBaseRappen: 43600 },
      { poId: 'po_b', number: 'B-2026-0002', status: 'draft', role: 'alternative', supplierName: 'Metall Muster GmbH', totalBaseRappen: 40400 },
    ],
    lines: [{ key: 'item:it_1', description: 'Eichenbrett', qty: 10, offers: [{ poId: 'po_a', unitPriceBaseRappen: 4000 }, { poId: 'po_b', unitPriceBaseRappen: 3600 }], cheapestPoId: 'po_b' }],
  };

  it('ek-rfq-*: hidden while purchasing.alternatives is off (default)', async () => {
    const asked: Asked = [];
    mount({ ...base(REQ()), settings_get: ok({ setting: { key: 'purchasing.alternatives', value: false } }) }, asked);
    expect(await screen.findByText('REQ-2026-0007')).toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: de.requisitions.tab.rfq })).not.toBeInTheDocument();
  });

  it('ek-rfq-compare + close-others: on, the cheapest offer is named and "Hier bestellen" chooses that request', async () => {
    const asked: Asked = [];
    mount(
      {
        ...base(REQ()),
        settings_get: ok({ setting: { key: 'purchasing.alternatives', value: true } }),
        po_rfq_list: ok({ groups: [group] }),
        po_list: ok({ pos: [{ id: 'po_a', number: 'B-2026-0001' }] }),
        po_alternative_choose: ok({ groupId: 'g1', orderedPoId: 'po_b', cancelledPoIds: ['po_a'] }),
      },
      asked,
      '/requisitions?tab=rfq',
    );
    expect(await screen.findByText(de.requisitions.rfq.cheapest)).toBeInTheDocument();
    const user = userEvent.setup();
    const buttons = screen.getAllByText(de.requisitions.rfq.orderHere);
    await user.click(buttons[1]);
    await waitFor(() => expect(asked.some((a) => a.action === 'po_alternative_choose')).toBe(true));
    expect(asked.find((a) => a.action === 'po_alternative_choose')?.input.poId).toBe('po_b');
  });
});

describe('D236 requisitions: own fields (slice C1)', () => {
  it('ek-po-fields: the requisition shows its own fields and writes a change on requisition', async () => {
    const asked: Asked = [];
    const def = {
      fieldDefId: 'fd_r',
      entityKind: 'requisition',
      key: 'kostenstelle_alt',
      labelI18n: { 'de-CH': 'Alte Kostenstelle', en: 'Old cost centre' },
      type: 'text',
      options: null,
      required: false,
      defaultValue: null,
      sort: 0,
      archived: false,
      draft: false,
    };
    mount(
      {
        ...base(REQ()),
        list_field_defs: (input) => ok({ fieldDefs: input.entityKind === 'requisition' ? [def] : [] }),
        list_field_values: ok({ values: [] }),
        set_field_value: ok({}),
      },
      asked,
    );
    const user = userEvent.setup();
    await user.click(await screen.findByText('REQ-2026-0007'));
    const group = await screen.findByRole('group', { name: de.requisitions.detail.ownFields });
    await user.type(within(group).getByLabelText('Alte Kostenstelle'), 'KS-12');
    await waitFor(() => expect(asked.some((a) => a.action === 'set_field_value')).toBe(true), { timeout: 2000 });
    const writes = asked.filter((a) => a.action === 'set_field_value');
    expect(writes).toHaveLength(1);
    expect(writes[0]?.input).toMatchObject({ entityKind: 'requisition', entityId: 'req_1', fieldKey: 'kostenstelle_alt', value: 'KS-12' });
  });
});

describe('D236 requisitions: the VAT code of a line (slice REQVAT, ek-use-vat-required)', () => {
  const CODES = ok({
    taxCodes: [
      { code: 'VST-M', kind: 'input', rateBp: 810, formLine: '400', label: 'Vorsteuer Material', active: true },
      { code: 'UST81', kind: 'output', rateBp: 810, formLine: '303', label: 'Umsatzsteuer', active: true },
    ],
  });

  it('the line form offers purchase codes only (never a sales code) and saves the chosen code', async () => {
    const asked: Asked = [];
    mount({ ...base(REQ()), vat_codes: CODES, requisition_upsert: ok({ requisition: REQ() }) }, asked);
    const user = userEvent.setup();
    await user.click(await screen.findByText('REQ-2026-0007'));
    await user.click(await screen.findByRole('button', { name: /^bearbeiten/i }));
    await user.click(await screen.findByRole('combobox', { name: `${de.requisitions.field.taxCode} 1` }));
    expect(screen.queryByRole('option', { name: /UST81/ })).not.toBeInTheDocument();
    await user.click(await screen.findByRole('option', { name: 'VST-M Vorsteuer Material' }));
    await user.click(screen.getByText(de.requisitions.action.save));
    await waitFor(() => expect(asked.some((a) => a.action === 'requisition_upsert')).toBe(true));
    const lines = asked.find((a) => a.action === 'requisition_upsert')?.input.lines as Array<Record<string, unknown>>;
    expect(lines[0].taxCode).toBe('VST-M');
  });

  it('a line refused tax_code_required gets its picker in the convert dialog, and the retry sends taxCodes', async () => {
    const asked: Asked = [];
    const detail = REQ({ status: 'approved' });
    let calls = 0;
    const convert = (input: Record<string, unknown>): RestResponse => {
      calls += 1;
      if (input.taxCodes === undefined) return { status: 422, body: { ok: false, error: 'tax_code_required', lineId: 'rl_1', lineNo: 1, position: 1 } };
      return ok({ requisition: { ...detail, status: 'converted' } });
    };
    mount({ ...base(detail), vat_codes: CODES, requisition_convert_to_po: convert }, asked);
    const user = userEvent.setup();
    await user.click(await screen.findByText('REQ-2026-0007'));
    await user.click(await screen.findByText(de.requisitions.action.convert));
    expect(screen.queryByRole('combobox', { name: `${de.requisitions.field.taxCode} 1` })).not.toBeInTheDocument();
    await user.click(screen.getByText(de.requisitions.action.confirmConvert));
    expect(await screen.findByText(de.requisitions.errors.tax_code_required.replace('{lineNo}', '1'))).toBeInTheDocument();
    await user.click(await screen.findByRole('combobox', { name: `${de.requisitions.field.taxCode} 1` }));
    await user.click(await screen.findByRole('option', { name: de.requisitions.field.noVat }));
    await user.click(screen.getByText(de.requisitions.action.confirmConvert));
    await waitFor(() => expect(calls).toBe(2));
    const retry = asked.filter((a) => a.action === 'requisition_convert_to_po')[1];
    expect(retry?.input.taxCodes).toEqual({ rl_1: 'none' });
  });
});

describe('a request says its need and its order, and what a conversion above the approval did', () => {
  const PALETTE = { needQty: 10, orderQty: 144, purchaseQty: 1, purchaseUnit: 'Palette', purchaseFactor: 144, valueRappen: 72000 };

  it.each([
    ['10 pieces from a Palette of 144', { uom: null, order: PALETTE }, '10 → 1 Palette (144)'],
    ['a unit of its own at a supplier by the piece', { uom: 'Karton', qtyMilli: 2000, order: { needQty: 24, orderQty: 24, purchaseQty: null, purchaseUnit: null, purchaseFactor: null } }, '2 Karton → 24'],
    ['the unit of the supplier', { uom: 'Karton', qtyMilli: 2000, order: { needQty: 24, orderQty: 24, purchaseQty: 2, purchaseUnit: 'Karton', purchaseFactor: 12 } }, '2 Karton (12)'],
    ['need and order alike', { uom: null, order: { needQty: 10, orderQty: 10, purchaseQty: null, purchaseUnit: null, purchaseFactor: null } }, '10'],
    ['an old line', { uom: 'm', qtyMilli: 3000 }, '3 m'],
  ])('%s', async (_name, over, shown) => {
    mount(base(REQ({ lines: [LINE({ qtyMilli: 10000, openQtyMilli: 10000, estimatedTotalRappen: 72000, ...over })] })), []);
    await userEvent.setup().click(await screen.findByText('REQ-2026-0007'));
    expect(await screen.findByRole('cell', { name: shown })).toBeInTheDocument();
  });

  it('counts in the main unit of the item where the line names none', async () => {
    const line = LINE({ itemId: 'it_1', uom: null, qtyMilli: 10000, openQtyMilli: 10000, order: PALETTE });
    mount({ ...base(REQ({ lines: [line] })), list_items: ok({ items: [{ id: 'it_1', name: 'Kabelkanal', unit: 'piece' }] }) }, []);
    await userEvent.setup().click(await screen.findByText('REQ-2026-0007'));
    expect(await screen.findByRole('cell', { name: '10 Stück → 1 Palette (144)' })).toBeInTheDocument();
    expect(screen.getByRole('cell', { name: /10 Stück$/ })).toBeInTheDocument();
  });

  it('a conversion that went back for approval shows the open approval and both amounts', async () => {
    const back = REQ({
      status: 'pending_approval',
      approvalEvents: [{ id: 'ev_1', decision: 'above_approval', comment: 'CHF 60.00 → CHF 720.00', createdAt: '2026-12-01T09:00:00Z', actorId: 'user_1' }],
    });
    mount({ ...base(REQ({ status: 'approved' })), requisition_convert_to_po: ok({ requisition: back, purchaseOrderId: null, purchaseOrders: [], returnedForApproval: { approvedRappen: 6000, orderRappen: 72000, currency: 'CHF' } }) }, []);
    const user = userEvent.setup();
    await user.click(await screen.findByText('REQ-2026-0007'));
    await user.click(await screen.findByText(de.requisitions.action.convert));
    await user.click(screen.getByText(de.requisitions.action.confirmConvert));
    expect(await screen.findByText(de.requisitions.event.above_approval)).toBeInTheDocument();
    expect(screen.getByText(/CHF 60\.00 → CHF 720\.00/)).toBeInTheDocument();
    expect(screen.queryByText(de.requisitions.action.confirmConvert)).not.toBeInTheDocument();
  });

  it('an unknown unit is refused in words that name it', async () => {
    const refusal: RestResponse = { status: 422, body: { ok: false, error: 'unit_unknown_to_supplier', lineNo: 1, unit: 'Gebinde' } };
    mount({ ...base(REQ({ status: 'approved' })), requisition_convert_to_po: refusal }, []);
    const user = userEvent.setup();
    await user.click(await screen.findByText('REQ-2026-0007'));
    await user.click(await screen.findByText(de.requisitions.action.convert));
    await user.click(screen.getByText(de.requisitions.action.confirmConvert));
    expect(await screen.findByText(/Position 1: .*Gebinde/)).toBeInTheDocument();
  });
});
