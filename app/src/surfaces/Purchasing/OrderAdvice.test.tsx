/**
 * D352 (D02 §7f): the order says the last day to order, what is missing to the supplier's minimum and the next price
 * step, in the form while it is typed and on the draft; the supplier's page keeps the minimum. Copy goes through the catalogue. Invented data only.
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
import Purchasing from './index';
import { stepOfLine } from './OrderAdvice';
import { adviceInputOf, upsertBodyOf } from './Purchasing';
import { SupplierMinimum } from './supplier/SupplierMinimum';
import de from './messages.de-CH.json';
import sup from './supplier/messages.de-CH.json';

type Call = { action: string; input: Record<string, unknown> };
type Canned = Record<string, RestResponse | ((input: Record<string, unknown>) => RestResponse)>;

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });
const PO = { id: 'po_1', number: 'BE-2026-0007', supplierContactId: 'c_1', status: 'draft', revision: 1, currency: 'CHF', totalRappen: 18000, netRappen: 18000, vatRappen: 0, grossRappen: 18000, orderDate: '2026-12-01', expectedOn: '2026-12-18', expectedOnManual: true };
const LINE = { id: 'pl_1', itemId: 'i_1', description: 'Winkel 40', qty: 90, qtyMilli: 90000, unitPriceRappen: 200, unitPriceMicro: 2_000_000, priceUnit: 1, lineTotalRappen: 18000, taxCode: null, receivedQty: 0, openQty: 90 };
const ADVICE = {
  orderBy: { neededOn: '2026-12-18', leadTimeDays: 8, orderBy: '2026-12-10', late: false, reason: null },
  minimum: { minimumRappen: 25000, minimumCurrency: 'CHF', netRappen: 18000, below: true, missingRappen: 7000, reason: null },
  lines: [{ position: 1, lineId: 'pl_1', itemId: 'i_1', orderBy: null, nextStep: { stepQtyMilli: 100000, missingQtyMilli: 10000, purchaseUnit: null, purchaseFactor: 1, stepUnitPriceMicro: 1_700_000, stepTotalRappen: 17000, lineTotalRappen: 18000 } }],
};

function canned(extra: Canned = {}): Canned {
  return {
    whoami: ok({ actor: 'studio', role: null, isMember: true, provisioned: true, memberId: 'm1', userId: 'u1', capabilities: ['read_master_data', 'manage_master_data'] }),
    po_list: ok({ pos: [PO] }),
    po_get: ok({ po: PO, lines: [LINE], receipts: [], matches: [] }),
    po_open_lines: ok({ lines: [] }),
    supplier_price_list: ok({ prices: [] }),
    list_contacts: ok({ contacts: [{ id: 'c_1', name: 'Beispiel Metall AG', partyRole: 'vendor' }] }),
    list_items: ok({ items: [{ id: 'i_1', name: 'Winkel 40' }] }),
    stock_on_hand: ok({ locations: [] }),
    vat_codes: ok({ taxCodes: [] }),
    settings_get: (input) => ok({ setting: { key: input.key, value: input.key === 'purchasing.minimum_order' ? 'show' : 'off' } }),
    po_advice: ok(ADVICE),
    po_upsert: ok({ poId: 'po_1' }),
    ...extra,
  };
}

function mount(node: ReactNode, c: Canned): Call[] {
  const calls: Call[] = [];
  const transport: Transport = async (action, input) => {
    calls.push({ action, input: input ?? {} });
    const entry = c[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input ?? {}) : entry;
  };
  render(
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <CapabilitiesProvider>
            <MemoryRouter>{node}</MemoryRouter>
          </CapabilitiesProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
  return calls;
}

const text = (template: string, values: Record<string, string>) => template.replace(/\{(\w+)\}/g, (_, k: string) => values[k] ?? '');
const plain = (s: string | null) => (s ?? '').replace(/[   ]/g, ' ');

async function openDraft(c: Canned = canned()): Promise<{ calls: Call[]; drawer: HTMLElement }> {
  const calls = mount(<Purchasing />, c);
  await userEvent.click(await screen.findByText(PO.number));
  return { calls, drawer: await screen.findByRole('dialog') };
}

describe('D352: what the order says before it goes out', () => {
  it('US-D02.83 to .85: a draft names the day, what is missing and the cheaper step', async () => {
    const { calls, drawer } = await openDraft();
    await waitFor(() => expect(drawer.querySelector('.po-advice')).not.toBeNull());
    const said = plain(drawer.querySelector('.po-advice')?.textContent ?? null);
    expect(said).toContain(text(de.po.advice.orderBy, { day: '10.12.2026' }));
    expect(said).toContain('70.00');
    expect(said).toContain('250.00');
    const step = plain(drawer.querySelector('.po-advice__step')?.textContent ?? null);
    expect(step).toContain('100');
    expect(step).toContain('170.00');
    expect(step).toContain('180.00');
    expect(calls.find((x) => x.action === 'po_advice')?.input.poId).toBe('po_1');
  });

  it('nothing to say shows nothing, and so does a refusal', async () => {
    for (const answer of [ok({ orderBy: null, minimum: null, lines: [{ position: 1, nextStep: null }] }), { status: 403, body: { ok: false, error: 'forbidden' } }]) {
      const { calls, drawer } = await openDraft(canned({ po_advice: answer }));
      await waitFor(() => expect(calls.some((x) => x.action === 'po_advice')).toBe(true));
      expect(drawer.querySelector('.po-advice, .po-advice__step')).toBeNull();
      document.body.innerHTML = '';
    }
  });
});

describe('D352: the form asks with what is typed', () => {
  const line = { itemId: 'i_1', description: '', qty: '90', price: '2.00', priceTyped: true, blanketLineId: '', priceUnit: '1', taxCode: '', projectId: '', expectedOn: null, locationId: '', purchaseUnit: '', purchaseFactor: '', suggestedUnit: null, suggestedFactor: null, suggestedMicro: null, statedPer: null, suggestedCurrency: null, suggestedSource: null, suggestedMissing: null };
  const draft = { poId: null, supplierId: 'c_1', currency: 'CHF', orderDate: null, expectedOn: '2026-12-18', note: '', deliverToText: '', locationId: '', incoterm: '', incotermPlace: '', shipVia: '', paymentTermsDays: '', headerText: '', footerText: '', kind: 'order', validFrom: null, validTo: null, blanketId: null, confirmBy: null, ownerId: '', deliverToKind: 'own', deliverToContactId: '', projectId: '', lines: [line] };

  it('a line that does not read yet keeps its place, so the answer meets the right line', () => {
    const input = adviceInputOf({ ...draft, lines: [{ ...line, qty: 'x' }, line] });
    expect((input?.lines as unknown[]).length).toBe(2);
    expect((input?.lines as Record<string, unknown>[])[1]?.qtyMilli).toBe(90000);
    // An empty row is sent empty: the engine leaves it out, as the save does.
    const blank = adviceInputOf({ ...draft, lines: [line, { ...line, itemId: '', description: '', qty: '1', price: '' }] });
    expect((blank?.lines as Record<string, unknown>[])[1]).toEqual({});
    expect((input?.lines as Record<string, unknown>[])[0]).toEqual({ description: '' });
    expect(adviceInputOf({ ...draft, supplierId: '' })).toBeNull();
    expect(adviceInputOf({ ...draft, kind: 'blanket' })).toBeNull();
  });

  it('a step taken in an edited draft goes back without the old price and in its own unit', async () => {
    const { calls, drawer } = await openDraft();
    await userEvent.click(within(drawer).getByRole('button', { name: text(de.po.action.more, { number: PO.number }) }));
    await userEvent.click(await screen.findByRole('menuitem', { name: de.po.d236.action.edit }));
    await userEvent.click(await screen.findByRole('button', { name: text(de.po.advice.take, { qty: '100' }) }));
    await userEvent.click(screen.getByRole('button', { name: de.po.action.save }));
    await waitFor(() => expect(calls.some((x) => x.action === 'po_upsert')).toBe(true));
    const line = (calls.find((x) => x.action === 'po_upsert')?.input.lines as Record<string, unknown>[])[0];
    expect(line).toMatchObject({ qtyMilli: 100000, purchaseFactor: 1 });
    expect(line).not.toHaveProperty('unitPriceMicro');
  });

  it('a step stands only on the line it was asked for', () => {
    const two = { ...draft, lines: [line, { ...line, itemId: 'i_2' }] };
    const answer = { ...ADVICE, asked: JSON.stringify(adviceInputOf(two)) };
    expect(stepOfLine(answer, adviceInputOf(two), 0)?.stepQtyMilli).toBe(100000);
    expect(stepOfLine(answer, adviceInputOf({ ...draft, lines: [{ ...line, itemId: 'i_2' }] }), 0)).toBeNull();
  });

  it('D354: an agreement is saved without the places picked before the kind was changed', () => {
    const placed = { ...draft, lines: [{ ...line, locationId: 'loc_n' }] };
    const first = (d: typeof placed) => (upsertBodyOf(d) as { body: { lines: Record<string, unknown>[] } }).body.lines[0];
    expect(first(placed)).toHaveProperty('locationId', 'loc_n');
    expect(first({ ...placed, kind: 'blanket' })).not.toHaveProperty('locationId');
  });

  it('a call-off asks with its agreement', () => {
    expect(adviceInputOf({ ...draft, blanketId: 'po_9' })?.blanketId).toBe('po_9');
  });

  it('a day TILL worked out is not asked as a day somebody needs, and the draft and its day are named', () => {
    const derived = { ...draft, poId: 'po_1', derivedOn: '2026-12-18' };
    expect(adviceInputOf(derived)?.expectedOn).toBeUndefined();
    expect(adviceInputOf({ ...derived, orderDate: '2026-12-01', expectedOn: '2026-12-22' })).toMatchObject({ expectedOn: '2026-12-22', orderDate: '2026-12-01', draftPoId: 'po_1' });
  });
});

describe('D352: the supplier page keeps the minimum', () => {
  const label = sup.sup.minimum.label;
  it('saves an amount in Rappen, and an empty field takes it away', async () => {
    const calls = mount(
      <SupplierMinimum workspaceId="ws_test" contactId="c_1" />,
      canned({ supplier_minimum_list: ok({ minimums: [] }), supplier_minimum_set: (input) => ok({ minimum: input.amountRappen === null ? null : { amountRappen: input.amountRappen, currency: input.currency } }) }),
    );
    const field = await screen.findByRole('textbox', { name: new RegExp(label) });
    await userEvent.type(field, '250.00');
    await userEvent.tab();
    await waitFor(() => expect(calls.find((x) => x.action === 'supplier_minimum_set')?.input).toMatchObject({ amountRappen: 25000, currency: 'CHF' }));
    await waitFor(() => expect(field).toHaveValue('250.00'));
    await userEvent.clear(field);
    await userEvent.tab();
    await waitFor(() => expect(calls.filter((x) => x.action === 'supplier_minimum_set')[1]?.input.amountRappen).toBeNull());
  });

  it('a withheld amount is never shown as an empty field', async () => {
    const calls = mount(<SupplierMinimum workspaceId="ws_test" contactId="c_1" />, canned({ supplier_minimum_list: ok({ minimums: [{ amountRappen: null, currency: 'CHF' }] }) }));
    await waitFor(() => expect(calls.some((x) => x.action === 'supplier_minimum_list')).toBe(true));
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByRole('textbox')).toBeNull();
  });
});

describe('D353: an order on hold', () => {
  const HELD = { ...PO, hold: { reason: 'Preis offen', since: '2026-12-02T09:00:00.000Z', by: 'studio', stopsReceipts: true } };
  const on = (input: Record<string, unknown>) => ok({ setting: { key: input.key, value: input.key === 'purchasing.order_hold' ? 'send_and_receive' : 'off' } });

  it('US-D02.87: a held draft says why, offers no send, and is released with one click', async () => {
    const { calls, drawer } = await openDraft(canned({ settings_get: on, po_list: ok({ pos: [HELD] }), po_get: ok({ po: HELD, lines: [LINE], receipts: [], matches: [] }), po_release: ok({ poId: 'po_1' }) }));
    expect(plain(drawer.textContent)).toContain(text(de.po.hold.said, { day: '02.12.2026', reason: 'Preis offen' }));
    expect(within(drawer).queryByRole('button', { name: new RegExp(`^${de.po.action.send}$`) })).toBeNull();
    await userEvent.click(within(drawer).getByRole('button', { name: de.po.hold.release }));
    await waitFor(() => expect(calls.find((x) => x.action === 'po_release')?.input.poId).toBe('po_1'));
  });

  it('the hold asks for a reason and stands in the menu only while the setting is on', async () => {
    const more = (drawer: HTMLElement) => within(drawer).getByRole('button', { name: text(de.po.action.more, { number: PO.number }) });
    const { calls, drawer } = await openDraft(canned({ settings_get: on, po_hold: ok({ poId: 'po_1' }) }));
    await userEvent.click(more(drawer));
    await userEvent.click(await screen.findByRole('menuitem', { name: de.po.hold.hold }));
    const form = await within(drawer).findByRole('form', { name: de.po.hold.hold });
    expect(within(form).getByRole('button', { name: de.po.hold.hold })).toBeDisabled();
    await userEvent.type(within(form).getByRole('textbox'), 'Preis offen');
    await userEvent.click(within(form).getByRole('button', { name: de.po.hold.hold }));
    await waitFor(() => expect(calls.find((x) => x.action === 'po_hold')?.input.reason).toBe('Preis offen'));
  });

  it('off, the menu has no hold', async () => {
    const { drawer } = await openDraft();
    await userEvent.click(within(drawer).getByRole('button', { name: text(de.po.action.more, { number: PO.number }) }));
    await screen.findAllByRole('menuitem');
    expect(screen.queryByRole('menuitem', { name: de.po.hold.hold })).toBeNull();
  });
});
