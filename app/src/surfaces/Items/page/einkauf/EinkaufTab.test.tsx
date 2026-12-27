/** The tab «Einkauf» against a transport that records every call. Purchase prices are costs: who may not see them asks for none. */
import { beforeEach, describe, expect, it } from 'vitest';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { WorkspaceProvider } from '../../../../app/workspace';
import { I18nProvider } from '../../../../i18n';
import { CapabilitiesProvider } from '../../../../lib/CapabilitiesProvider';
import { noteBookZone, setActiveBook } from '../../../../lib/bookDay';
import { TillClient, type RestResponse, type Transport } from '../../../../lib/client';
import { TillClientProvider } from '../../../../lib/client-context';
import { deskOf } from '../../../../lib/desk';
import { announceChange } from '../../../../lib/live-settings';
import { EinkaufTab } from '.';
import de from './messages.de-CH.json';

const w = de.itemEinkauf;
type Input = Record<string, unknown>;
const ok = (data: Input = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });
const no = (error: string): RestResponse => ({ status: 422, body: { ok: false, error } });
const me = (...capabilities: string[]) => ok({ actor: 'studio', role: null, isMember: true, provisioned: true, memberId: 'm', userId: 'u', capabilities });

const price = (id: string, supplierContactId: string, over: Input = {}) => ({ id, supplierContactId, itemId: 'it_1', supplierSku: `N-${id}`, priceRappen: 84, currency: 'CHF', validFrom: '2026-12-01', validTo: null, leadTimeDays: 12, minQty: 1, rank: null, ...over });
const PRICES = [price('p1', 'k', { rank: 1 }), price('p0', 'k', { validFrom: '2026-01-01', priceRappen: 78, rank: 1 }), price('p2', 'd', { currency: 'EUR', priceRappen: 80, leadTimeDays: 21, rank: 2 })];
const line = (id: string, over: Input = {}): Input => ({ id, itemId: 'it_1', qty: 300, qtyMilli: 300_000, unitPriceMicro: 780_000, priceUnit: 1, purchaseUnit: null, purchaseFactor: null, receivedQty: 300, expectedOn: null, ...over });
const PO: Record<string, Input> = {
  po_4: { po: { number: 'B-0004', status: 'received', currency: 'CHF', orderDate: '2026-10-26', expectedOn: null }, lines: [line('l4'), line('z', { itemId: 'other' })] },
  po_6: { po: { number: 'B-0006', status: 'sent', currency: 'CHF', orderDate: '2026-12-21', expectedOn: '2027-01-08' }, lines: [line('l6', { qty: 25, qtyMilli: 25_000, unitPriceMicro: 840_000, receivedQty: 0 })] },
};
type Answer = RestResponse | ((input: Input) => RestResponse | Promise<RestResponse>);
const base = (): Record<string, Answer> => ({
  whoami: me('read_master_data', 'manage_master_data', 'read_books'),
  supplier_price_list: ok({ prices: PRICES, current: [PRICES[0], PRICES[2]], at: '2026-12-23' }),
  procurement_item_price_trend: ok({
    series: [
      { supplierId: 'k', name: 'Muster Kabel AG', points: [{ date: '2026-10-26', source: 'order', priceRappen: 78, currency: 'CHF', qty: 300, ref: 'B-0004' }, { date: '2026-12-21', source: 'order', priceRappen: 84, currency: 'CHF', qty: 25, ref: 'B-0006' }] },
      { supplierId: 'd', name: 'Beispiel Draht GmbH', points: [] },
    ],
  }),
  goods_receipt_list: ok({ goodsReceipts: [{ id: 'g4', number: 'W-4', status: 'posted', poId: 'po_4', poNumber: 'B-0004', receivedAt: '2026-11-10' }] }),
  po_list: ok({ pos: [{ id: 'po_4', number: 'B-0004' }, { id: 'po_6', number: 'B-0006' }, { id: 'po_9', number: 'B-0009' }] }),
  po_get: (input) => ok(PO[String(input.poId)]),
  goods_receipt_get: ok({ goodsReceipt: { id: 'g4', lines: [{ id: 'x', poLineId: 'l4', itemId: 'it_1' }] } }),
  supplier_price_rank_set: ok(),
});

function show(answers: Record<string, Answer>) {
  const calls: { verb: string; input: Input }[] = [];
  const transport: Transport = async (verb, input) => {
    calls.push({ verb, input: (input ?? {}) as Input });
    const a = answers[verb] ?? { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof a === 'function' ? a((input ?? {}) as Input) : a;
  };
  const client = new TillClient(transport);
  const page = (itemId: string) => (
    <TillClientProvider client={client}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <CapabilitiesProvider>
            <MemoryRouter>
              <EinkaufTab itemId={itemId} unit="m" />
            </MemoryRouter>
          </CapabilitiesProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>
  );
  const view = render(page('it_1'));
  const desk = deskOf(client, { book: 'ws_test', kind: 'item', id: 'it_1' });
  return { view, page, desk, sent: (verb: string) => calls.filter((c) => c.verb === verb).map((c) => c.input), verbs: () => calls.map((c) => c.verb) };
}

beforeEach(() => {
  noteBookZone('ws_test', 'Europe/Zurich');
  setActiveBook('ws_test');
});

describe('Einkauf', () => {
  it('shows the suppliers side by side, each price in its currency, the main one first and open', async () => {
    show(base());
    const table = await screen.findByRole('table', { name: w.suppliers });
    const text = table.textContent ?? '';
    expect(text.indexOf('Muster Kabel AG')).toBeLessThan(text.indexOf('Beispiel Draht GmbH'));
    expect(within(table).getByText(w.main)).toBeInTheDocument();
    expect(text).toMatch(/EUR\s?0\.80/);
    expect(screen.getByRole('table', { name: `${w.prices}, Muster Kabel AG` }).textContent).toContain('01.01.202630.11.2026');
  });
  it('an order is read again when something was booked on the page', async () => {
    let day = '2027-01-08';
    const { desk } = show({ ...base(), po_get: (input) => ok({ ...PO[String(input.poId)], ...(input.poId === 'po_6' ? { po: { ...(PO.po_6!.po as Input), expectedOn: day } } : {}) }) });
    const orders = async () => (await screen.findByRole('table', { name: `${w.orders}, Muster Kabel AG` })).textContent;
    await waitFor(async () => expect(await orders()).toContain('08.01.2027'));
    day = '2027-02-09';
    act(() => void desk.raise());
    await waitFor(async () => expect(await orders()).toContain('09.02.2027'));
  });
  it('an order shows when its goods came and how long that took; an open one shows when it is expected', async () => {
    const { sent } = show(base());
    const orders = await screen.findByRole('table', { name: `${w.orders}, Muster Kabel AG` });
    await within(orders).findByRole('link', { name: 'B-0004' });
    const [open, done] = within(orders).getAllByRole('row').slice(1);
    expect(open!.textContent).toContain('erwartet 08.01.2027');
    expect(done!.textContent).toContain('10.11.2026');
    expect(within(done!).getByText('15')).toBeInTheDocument();
    expect(within(done!).getByRole('link', { name: 'B-0004' })).toHaveAttribute('href', '/purchasing?po=po_4');
    // Only the orders with this item are opened.
    expect(sent('po_get').map((x) => x.poId)).toEqual(['po_4', 'po_6']);
  });
  it('makes another supplier the main one, once, and the way back writes the order before', async () => {
    // LOADING-PROOF-EXEMPT: the role="status" here is the line that says how an act ended, not a skeleton; the act it follows was asked first.
    const user = userEvent.setup();
    let release: (r: RestResponse) => void = () => undefined;
    const { sent } = show({ ...base(), supplier_price_rank_set: () => new Promise((r) => (release = r)) });
    await user.click(await screen.findByRole('button', { name: /^Beispiel Draht GmbH:/ }));
    await user.dblClick(screen.getByRole('button', { name: w.makeMain }));
    expect(sent('supplier_price_rank_set')).toHaveLength(1);
    release(ok());
    await user.click(await screen.findByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(sent('supplier_price_rank_set')).toHaveLength(2));
    release(ok());
    await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
    const [first, back] = sent('supplier_price_rank_set');
    expect(first).toMatchObject({ itemId: 'it_1', supplierContactIds: ['d', 'k'] });
    expect(back).toMatchObject({ supplierContactIds: ['k', 'd'] });
    expect(first!.idempotencyKey).not.toBe(back!.idempotencyKey);
  });
  it('without the right to see costs it asks for no price at all', async () => {
    const { verbs } = show({ ...base(), whoami: me('read_master_data', 'manage_master_data') });
    expect(await screen.findByRole('note')).toBeInTheDocument();
    expect(verbs().filter((v) => v !== 'whoami' && v !== 'pref_get' && v !== 'preferences_get').filter((v) => /price|receipt|movement|stock/.test(v))).toEqual([]);
  });
  it('when the right itself cannot be read, no price is asked for either', async () => {
    const { verbs } = show({ ...base(), whoami: no('store_busy') });
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(verbs().filter((v) => /price/.test(v))).toEqual([]);
  });
  it('says per which unit a price is; a price for a pack says the pack, and beside it what one unit comes to', async () => {
    show(base());
    // Suppliers, prices in time and orders.
    await screen.findByRole('link', { name: 'B-0004' });
    expect(screen.getAllByRole('columnheader', { name: /Preis je m/ })).toHaveLength(3);
    cleanup();
    const roll = price('p2', 'd', { priceRappen: 2100, purchaseUnit: 'Rolle', purchaseFactor: 25, unitPriceMicro: 840_000, minQty: 2, rank: 2 });
    show({ ...base(), supplier_price_list: ok({ prices: [PRICES[0], PRICES[1], roll], current: [PRICES[0], roll] }) });
    const table = await screen.findByRole('table', { name: w.suppliers });
    expect(within(table).getAllByRole('columnheader', { name: /^je m/ })).toHaveLength(1);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: /^Beispiel Draht GmbH:/ }));
    expect(table.textContent).toMatch(/CHF\s?21\.00 für 25 m/);
    expect(table.textContent).toContain('CHF 0.84');
    expect(table.textContent).toContain('Rolle, 25 m');
    // From two rolls on is from 50 m on.
    expect(screen.getByRole('table', { name: `${w.prices}, Beispiel Draht GmbH` }).textContent).toContain('50 m');
  });
  it('an order nobody has a price for says so, never 0.00', async () => {
    show({ ...base(), po_get: (input) => ok(input.poId === 'po_6' ? { ...PO.po_6, lines: [line('l6', { unitPriceMicro: null, receivedQty: 0 })] } : PO.po_4) });
    const row = (await screen.findByRole('link', { name: 'B-0006' })).closest('tr')!;
    expect(row.textContent).toContain('Preis fehlt');
    expect(row.textContent).not.toContain('0.00');
  });
  it('without the right to change master data the act stays, locked', async () => {
    const user = userEvent.setup();
    const { sent } = show({ ...base(), whoami: me('read_master_data', 'read_books') });
    await user.click(await screen.findByRole('button', { name: /^Beispiel Draht GmbH:/ }));
    await waitFor(() => expect(screen.getByRole('button', { name: w.makeMain })).toHaveAttribute('aria-disabled', 'true'));
    await user.click(screen.getByRole('button', { name: w.makeMain }));
    expect(sent('supplier_price_rank_set')).toEqual([]);
  });
  it('one failed read shows no half table', async () => {
    show({ ...base(), procurement_item_price_trend: no('store_busy') });
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.queryByRole('table')).toBeNull();
  });
  it('orders that cannot be read say so in their place, the suppliers stay', async () => {
    show({ ...base(), po_get: no('store_busy') });
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.getByRole('table', { name: w.suppliers })).toBeInTheDocument();
    expect(screen.queryByRole('table', { name: `${w.orders}, Muster Kabel AG` })).toBeNull();
  });
  it('bought by the box, every row says the box and what its price is for', async () => {
    show({ ...base(), po_get: (input) => ok(input.poId === 'po_4' ? { ...PO.po_4, lines: [line('l4', { qty: 3, qtyMilli: 3_000, purchaseUnit: 'Rolle', purchaseFactor: 100, unitPriceMicro: 78_000_000 })] } : PO.po_6) });
    const orders = await screen.findByRole('table', { name: `${w.orders}, Muster Kabel AG` });
    const row = (await within(orders).findByRole('link', { name: 'B-0004' })).closest('tr')!;
    expect(row.textContent).toContain('300 m3 × Rolle');
    expect(row.textContent).toContain('CHF 78.00 je Rolle');
  });
  it('who has no price here cannot be made the main one: nothing would show it afterwards', async () => {
    const user = userEvent.setup();
    show({ ...base(), supplier_price_list: ok({ prices: PRICES.slice(0, 2), current: [PRICES[0]] }) });
    await user.click(await screen.findByRole('button', { name: /^Beispiel Draht GmbH:/ }));
    expect(screen.queryByRole('button', { name: w.makeMain })).toBeNull();
  });
  it('a write that ends after the item changed shows nothing of the old item', async () => {
    // LOADING-PROOF-EXEMPT: the role="status" here is the line that says how an act ended, not a skeleton; the act it follows was asked first.
    const user = userEvent.setup();
    let release: (r: RestResponse) => void = () => undefined;
    const { view, page } = show({
      ...base(),
      supplier_price_list: (input) => ok(input.itemId === 'it_1' ? { prices: PRICES, current: [PRICES[0], PRICES[2]] } : { prices: [], current: [] }),
      procurement_item_price_trend: (input) => (input.itemId === 'it_1' ? (base().procurement_item_price_trend as RestResponse) : ok({ series: [] })),
      supplier_price_rank_set: () => new Promise((r) => (release = r)),
    });
    await user.click(await screen.findByRole('button', { name: /^Beispiel Draht GmbH:/ }));
    await user.click(screen.getByRole('button', { name: w.makeMain }));
    view.rerender(page('it_2'));
    expect(await screen.findByText(w.empty)).toBeInTheDocument();
    release(ok());
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.getByText(w.empty)).toBeInTheDocument();
    expect(screen.queryByRole('status')).toBeNull();
  });
  it('with prices that end switched off, an old end date is neither shown nor counted', async () => {
    const old = price('p1', 'k', { rank: 1, validTo: '2026-02-28', validFrom: '2026-01-01' });
    const setting = (key: string, value: string): Answer => (input) => ok({ setting: { key: input.key, value: input.key === key ? value : undefined } });
    show({ ...base(), supplier_price_list: ok({ prices: [old], current: [old] }), settings_get: setting('purchasing.price_valid_to', 'off') });
    const table = await screen.findByRole('table', { name: w.suppliers });
    await waitFor(() => expect(table.textContent).not.toContain('28.02.2026'));
    expect(table.textContent).toContain('01.01.2026');
  });
  it('a supplier with nothing but a framework agreement shows no empty list of orders', async () => {
    const { sent } = show({ ...base(), po_get: (input) => ok({ ...PO[String(input.poId)], po: { ...(PO[String(input.poId)]!.po as Input), kind: 'blanket' } }) });
    await screen.findByRole('table', { name: w.suppliers });
    await waitFor(() => expect(sent('po_get')).toHaveLength(2));
    await waitFor(() => expect(screen.queryByRole('heading', { name: w.orders })).toBeNull());
    expect(screen.queryByText('B-0004')).toBeNull();
  });
  it('what came says what of it still waits for its inspection and what is still to come', async () => {
    const at = (qty: number, orderQty: number) => ({ ...base(), po_get: (input: Input) => ok(input.poId === 'po_4' ? { ...PO.po_4!, po: { ...(PO.po_4!.po as Input), status: 'sent' }, lines: [line('l4', { qtyMilli: orderQty * 1000, receivedQty: 0 })] } : PO.po_6!), goods_receipt_get: ok({ goodsReceipt: { id: 'g4', lines: [{ id: 'x', poLineId: 'l4', qty, inspectionStatus: 'pending' }] } }) });
    show(at(300, 300));
    await waitFor(async () => expect((await screen.findByRole('link', { name: 'B-0004' })).closest('tr')!.textContent).toMatch(/10\.11\.2026 in Prüfung300 m/));
    cleanup();
    show(at(250, 300));
    await waitFor(async () => expect((await screen.findByRole('link', { name: 'B-0004' })).closest('tr')!.textContent).toMatch(/10\.11\.2026 250 m in Prüfung, noch 50 m300 m/));
  });
  it('one receipt for several orders counts for each, but only while the company books that way', async () => {
    const many = (value: boolean): Record<string, Answer> => ({
      ...base(),
      settings_get: (input) => ok({ setting: { key: input.key, value: input.key === 'goods_receipts.multi_po' ? value : undefined } }),
      // Its head names another order.
      goods_receipt_list: ok({ goodsReceipts: [{ id: 'g9', number: 'W-9', status: 'posted', poId: 'po_9', receivedAt: '2026-11-12' }] }),
      goods_receipt_get: ok({ goodsReceipt: { id: 'g9', lines: [{ id: 'x', poLineId: 'l4', qty: 300, inspectionStatus: 'accepted' }] } }),
    });
    show(many(true));
    expect((await screen.findByRole('link', { name: 'B-0004' })).closest('tr')!.textContent).toContain('12.11.2026');
    cleanup();
    show(many(false));
    await waitFor(async () => expect((await screen.findByRole('link', { name: 'B-0004' })).closest('tr')!.textContent).not.toContain('12.11.2026'));
  });
  it('a receipt that was taken back, or is not booked yet, is no arrival', async () => {
    const { sent } = show({ ...base(), goods_receipt_list: ok({ goodsReceipts: ['reversed', 'draft'].map((status) => ({ id: `g_${status}`, number: status, status, poId: 'po_4', receivedAt: '2026-11-10' })) }) });
    const row = (await screen.findByRole('link', { name: 'B-0004' })).closest('tr')!;
    expect(row.textContent).not.toContain('10.11.2026');
    expect(sent('goods_receipt_get')).toEqual([]);
  });
  it('goods that wait for their check have come: the order does not expect them a second time', async () => {
    show({
      ...base(),
      goods_receipt_list: ok({ goodsReceipts: [{ id: 'g6', number: 'W-6', status: 'posted', poId: 'po_6', receivedAt: '2026-12-22' }] }),
      goods_receipt_get: ok({ goodsReceipt: { id: 'g6', lines: [{ id: 'x', poLineId: 'l6', qty: 25, inspectionStatus: 'pending' }] } }),
    });
    const row = (await screen.findByRole('link', { name: 'B-0006' })).closest('tr')!;
    expect(row.textContent).toContain('22.12.2026');
    expect(row.textContent).not.toContain('noch');
    expect(row.textContent).not.toContain('erwartet');
  });
  it('more than a dozen orders come page by page, none is lost', async () => {
    const user = userEvent.setup();
    const all = Array.from({ length: 14 }, (_, i) => `B-1${String(i).padStart(2, '0')}`);
    const { sent } = show({
      ...base(),
      procurement_item_price_trend: ok({ series: [{ supplierId: 'k', name: 'Muster Kabel AG', points: all.map((ref) => ({ date: '2026-10-01', source: 'order', ref })) }] }),
      po_list: ok({ pos: all.map((number) => ({ id: number, number })) }),
      po_get: (input) => ok({ po: { number: input.poId, status: 'received', currency: 'CHF', orderDate: '2026-10-01', expectedOn: null }, lines: [line(`l_${String(input.poId)}`)] }),
    });
    await screen.findByRole('link', { name: 'B-113' });
    const more = screen.queryByRole('button', { name: /weiter|mehr|laden/i });
    if (more !== null) await user.click(more);
    await waitFor(() => expect(new Set(sent('po_get').map((x) => x.poId)).size).toBe(14));
    expect(await screen.findByRole('link', { name: 'B-100' })).toBeInTheDocument();
  });
  it('the focus stays on the card after the act and after its way back', async () => {
    // LOADING-PROOF-EXEMPT: the role="status" here is the line that says how an act ended, not a skeleton; the act it follows was asked first.
    const user = userEvent.setup();
    show(base());
    await user.click(await screen.findByRole('button', { name: /^Beispiel Draht GmbH:/ }));
    await user.click(screen.getByRole('button', { name: w.makeMain }));
    await user.click(await screen.findByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
    await waitFor(() => expect(document.body).not.toHaveFocus());
  });
  it('a lost answer to «Hauptlieferant» is asked for again under its key, then the list says what holds', async () => {
    const user = userEvent.setup();
    let set = false;
    const ranked = (): Input[] => (set ? [{ ...PRICES[0], rank: 2 }, { ...PRICES[2], rank: 1 }] : [PRICES[0]!, PRICES[2]!]);
    const { sent } = show({ ...base(), supplier_price_list: () => ok({ prices: ranked(), current: ranked() }), supplier_price_rank_set: () => { set = true; return no('transport_error'); } });
    await user.click(await screen.findByRole('button', { name: /^Beispiel Draht GmbH:/ }));
    await user.click(screen.getByRole('button', { name: w.makeMain }));
    await waitFor(() => expect(screen.getByRole('table', { name: w.suppliers }).textContent).toContain(`Beispiel Draht GmbH ${w.main}`));
    expect(sent('supplier_price_rank_set')).toHaveLength(2);
    expect(sent('supplier_price_rank_set')[1]).toEqual(sent('supplier_price_rank_set')[0]);
    expect(document.body.textContent).not.toContain('nichts geändert');
  });
  it('a lost answer to the way back says the same, and the list is read again', async () => {
    const user = userEvent.setup();
    let n = 0;
    const { sent } = show({ ...base(), supplier_price_rank_set: () => ((n += 1) === 1 ? ok() : no('transport_error')) });
    await user.click(await screen.findByRole('button', { name: /^Beispiel Draht GmbH:/ }));
    await user.click(screen.getByRole('button', { name: w.makeMain }));
    const undo = await screen.findByRole('button', { name: 'Rückgängig' });
    const reads = sent('supplier_price_list').length;
    await user.click(undo);
    expect(await screen.findByText(new RegExp(`${w.errors.read_again}$`))).toBeInTheDocument();
    expect(sent('supplier_price_list').length).toBeGreaterThan(reads);
    const back = sent('supplier_price_rank_set').slice(1);
    expect(back).toHaveLength(2);
    expect(back[1]).toEqual(back[0]);
    expect(back[0]!.idempotencyKey).not.toBe(sent('supplier_price_rank_set')[0]!.idempotencyKey);
  });
  it('the same supplier made the main one again after the way back is a new act', async () => {
    // LOADING-PROOF-EXEMPT: the role="status" here is the line that says how an act ended, not a skeleton; the act it follows was asked first.
    const user = userEvent.setup();
    const { sent } = show(base());
    await user.click(await screen.findByRole('button', { name: /^Beispiel Draht GmbH:/ }));
    await user.click(screen.getByRole('button', { name: w.makeMain }));
    await user.click(await screen.findByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
    await user.click(screen.getByRole('button', { name: w.makeMain }));
    await waitFor(() => expect(sent('supplier_price_rank_set')).toHaveLength(3));
    expect(new Set(sent('supplier_price_rank_set').map((c) => c.idempotencyKey)).size).toBe(3);
  });
  it('no supplier yet: one line, and the same button, for who may enter a price', async () => {
    const none = { supplier_price_list: ok({ prices: [], current: [] }), procurement_item_price_trend: ok({ series: [] }) };
    const { view } = show({ ...base(), ...none });
    expect(await screen.findByText(w.empty)).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole('button', { name: w.add }));
    expect(await screen.findByRole('form', { name: w.add })).toBeInTheDocument();
    view.unmount();
    show({ ...base(), ...none, whoami: me('read_master_data', 'read_books') });
    expect(await screen.findByText(w.empty)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: w.add })).toHaveAttribute('aria-disabled', 'true'));
  });
});

describe('Preis erfassen', () => {
  const settings = (on: Record<string, unknown>): Answer => (input) => ok({ setting: { key: input.key, value: on[String(input.key)] } });
  const contacts = ok({ contacts: [{ id: 'k', name: 'Muster Kabel AG', partyRole: 'vendor' }, { id: 'n', name: 'Neu Handel AG', partyRole: 'both' }, { id: 'c', name: 'Nur Kundin AG', partyRole: 'customer' }] });
  const open = async (over: Record<string, Answer> = {}) => {
    const user = userEvent.setup();
    const seen = show({ ...base(), list_contacts: contacts, supplier_price_upsert: ok({ price: { id: 'p9' } }), ...over });
    await user.click(await screen.findByRole('button', { name: w.add }));
    const form = await screen.findByRole('form', { name: w.add });
    const pick = async (name: string) => {
      const box = within(form).getByRole('combobox', { name: w.col.supplier });
      await waitFor(() => expect(box).toBeEnabled());
      await user.click(box);
      await user.click(await screen.findByRole('option', { name }));
    };
    const type = async (label: string, text: string) => {
      const field = within(form).getByLabelText(new RegExp(`^${label.replace(/[()]/g, '\\$&')}(?!\\p{L}| gültig)`, 'u'));
      await user.clear(field);
      await user.type(field, text);
    };
    const save = () => within(form).getByRole('button', { name: w.record });
    const waits = (why: string) => {
      expect(save()).toHaveAttribute('aria-disabled', 'true');
      expect(save()).toHaveAccessibleDescription(why);
    };
    return { user, form, pick, type, save, waits, ...seen };
  };
  it('records the price once, from today on, and shows it as its row; a customer cannot be picked', async () => {
    // LOADING-PROOF-EXEMPT: the role="status" asserted absent here is the line after a save, which the row itself replaces; the save and the read after it are asserted by their calls.
    let list: Input[] = [];
    const { user, form, pick, type, save, waits, sent } = await open({ supplier_price_list: () => ok({ prices: [...list, ...PRICES], current: [...list, ...PRICES] }), supplier_price_upsert: () => { list = [price('p9', 'n', { priceRappen: 125, validFrom: '2026-12-24' })]; return ok({ price: { id: 'p9' } }); } });
    waits('Es fehlt: Lieferant, Preis');
    await user.click(save());
    expect(sent('supplier_price_upsert')).toHaveLength(0);
    await user.click(within(form).getByRole('combobox', { name: w.col.supplier }));
    expect(screen.queryByRole('option', { name: 'Nur Kundin AG' })).toBeNull();
    await user.keyboard('{Escape}');
    await pick('Neu Handel AG');
    await type(w.col.price, '1.25');
    await user.dblClick(save());
    await waitFor(() => expect(document.querySelector('.einkauf-fresh')).toHaveTextContent('1.25'));
    // Its row says it, no line to click away; the focus is back on the button that opened the form.
    expect(screen.queryByRole('status')).toBeNull();
    await waitFor(() => expect(screen.getByRole('button', { name: w.add })).toHaveFocus());
    const writes = sent('supplier_price_upsert');
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ itemId: 'it_1', supplierContactId: 'n', priceRappen: 125, currency: 'CHF' });
    // What a setting switches on is not asked, and nothing empty is sent.
    for (const key of ['minQty', 'validTo', 'purchaseUnit', 'purchaseFactor', 'supplierSku', 'leadTimeDays']) expect(writes[0]).not.toHaveProperty(key);
    expect(screen.queryByRole('form', { name: w.add })).toBeNull();
    expect(sent('supplier_price_list').length).toBeGreaterThan(1);
  });
  it('who is known already brings number and days along; the price is typed anew', async () => {
    const { pick, type, save, user, sent, waits } = await open();
    await pick('Muster Kabel AG');
    waits('Es fehlt: Preis');
    await type(w.col.price, '0.90');
    await user.click(save());
    await waitFor(() => expect(sent('supplier_price_upsert')).toHaveLength(1));
    expect(sent('supplier_price_upsert')[0]).toMatchObject({ supplierSku: 'N-p1', leadTimeDays: 12, priceRappen: 90 });
  });
  const ROLL = { ...PRICES[2]!, purchaseUnit: 'Rolle', purchaseFactor: 25, unitPriceMicro: 32_000 };
  const TWO = { list_contacts: ok({ contacts: [{ id: 'd', name: 'Beispiel Draht GmbH', partyRole: 'vendor' }, { id: 'n', name: 'Neu Handel AG', partyRole: 'vendor' }] }), supplier_price_list: ok({ prices: [ROLL], current: [ROLL] }), settings_get: settings({ 'purchasing.purchase_units': true }) };
  it('a known supplier brings currency and pack along too', async () => {
    const { pick, type, save, user, sent } = await open(TWO);
    await pick('Beispiel Draht GmbH');
    await type(w.col.price, '0.85');
    await user.click(save());
    await waitFor(() => expect(sent('supplier_price_upsert')).toHaveLength(1));
    expect(sent('supplier_price_upsert')[0]).toMatchObject({ supplierContactId: 'd', currency: 'EUR', purchaseUnit: 'Rolle', purchaseFactor: 25, leadTimeDays: 21 });
  });
  it('what the person typed stays, whichever supplier is picked after it', async () => {
    const { user, form, pick, type, save, sent } = await open(TWO);
    await type(w.leadDays, '3');
    await type(w.col.sku, 'NEU-9');
    await type(w.pack, 'Karton');
    await user.type(within(form).getByLabelText(/^Inhalt/), '10');
    await user.click(within(form).getByRole('combobox', { name: w.currency }));
    await user.click(await screen.findByRole('option', { name: 'USD' }));
    await pick('Beispiel Draht GmbH');
    await type(w.col.price, '5');
    await user.click(save());
    await waitFor(() => expect(sent('supplier_price_upsert')).toHaveLength(1));
    expect(sent('supplier_price_upsert')[0]).toMatchObject({ supplierContactId: 'd', currency: 'USD', supplierSku: 'NEU-9', leadTimeDays: 3, purchaseUnit: 'Karton', purchaseFactor: 10 });
  });
  it('a field typed and emptied again is the supplier\u2019s', async () => {
    const { pick, type, save, user, form, sent } = await open(TWO);
    await type(w.col.sku, 'X');
    await user.clear(within(form).getByLabelText(new RegExp(`^${w.col.sku}`)));
    await pick('Beispiel Draht GmbH');
    await type(w.col.price, '5');
    await user.click(save());
    await waitFor(() => expect(sent('supplier_price_upsert')).toHaveLength(1));
    expect(sent('supplier_price_upsert')[0]).toMatchObject({ supplierSku: ROLL.supplierSku });
  });
  it('a pack holds at least two', async () => {
    const { user, form, pick, type, waits } = await open(TWO);
    await pick('Neu Handel AG');
    await type(w.col.price, '5');
    await type(w.pack, 'Rolle');
    await user.type(within(form).getByLabelText(/^Inhalt/), '1');
    waits('Der Inhalt ist mindestens 2.');
  });
  it.each([
    ['nobody had a price', []],
    ['others had one', PRICES],
  ])('stored, and the list lost after it (%s): the page says that the price is recorded, not that nothing changed', async (_, before) => {
    let lost = false;
    const { user, pick, type, save } = await open({
      ...(before.length === 0 ? { procurement_item_price_trend: ok({ series: [] }) } : {}),
      supplier_price_list: () => (lost ? { status: 503, body: { ok: false, error: 'store_busy', retryable: true } } as never : ok({ prices: before, current: before })),
      supplier_price_upsert: () => { lost = true; return ok({ price: { id: 'p9' } }); },
    });
    await pick('Neu Handel AG');
    await type(w.col.price, '1.25');
    await user.click(save());
    expect(await screen.findByRole('alert')).toHaveTextContent(w.kept);
    expect(screen.queryByText(/nichts geändert/)).toBeNull();
    // What stood before stands on; an empty list says nothing about what was just stored.
    expect(screen.queryByRole('region', { name: w.suppliers })).toBeInTheDocument();
    expect(screen.queryByText(w.empty)).toBeNull();
    // Read again, the sentence is gone.
    lost = false;
    await user.click(screen.getByRole('button', { name: 'Erneut versuchen' }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });
  it('from a known supplier to one without a price here, nothing of the first goes along', async () => {
    const { pick, type, save, user, sent } = await open(TWO);
    await type(w.col.price, '1.25');
    await pick('Beispiel Draht GmbH');
    await pick('Neu Handel AG');
    await user.click(save());
    await waitFor(() => expect(sent('supplier_price_upsert')).toHaveLength(1));
    // The price is the person's own word and stays; the rest was the other supplier's.
    expect(sent('supplier_price_upsert')[0]).toMatchObject({ supplierContactId: 'n', currency: 'CHF', priceRappen: 125 });
    for (const k of ['supplierSku', 'leadTimeDays', 'purchaseUnit', 'purchaseFactor']) expect(sent('supplier_price_upsert')[0]).not.toHaveProperty(k);
  });
  it('what was typed before the first supplier is picked stays', async () => {
    const { pick, type, save, user, sent } = await open();
    await type(w.leadDays, '9');
    await type(w.col.price, '1.10');
    await pick('Neu Handel AG');
    await user.click(save());
    await waitFor(() => expect(sent('supplier_price_upsert')).toHaveLength(1));
    expect(sent('supplier_price_upsert')[0]).toMatchObject({ leadTimeDays: 9, priceRappen: 110 });
  });
  it('a second click after a lost answer keeps the key, another price is another act, and the list is read again each time', async () => {
    const { pick, type, save, user, sent, form } = await open({ supplier_price_upsert: no('transport_error') });
    await pick('Neu Handel AG');
    await type(w.col.price, '1.25');
    await user.click(save());
    await within(form).findByText(w.errors.unsure);
    await user.click(save());
    await waitFor(() => expect(sent('supplier_price_upsert')).toHaveLength(4));
    await waitFor(() => expect(save()).toBeEnabled());
    expect(new Set(sent('supplier_price_upsert').map((c) => c.idempotencyKey)).size).toBe(1);
    await type(w.col.price, '1.30');
    await user.click(save());
    await waitFor(() => expect(sent('supplier_price_upsert')).toHaveLength(6));
    expect(sent('supplier_price_upsert')[5]!.idempotencyKey).not.toBe(sent('supplier_price_upsert')[0]!.idempotencyKey);
    await within(form).findByText(w.errors.unsure);
    // Once when it was drawn, once at the end of each of the three acts.
    expect(sent('supplier_price_list')).toHaveLength(4);
  });
  it('with packs, quantities and ends switched on it asks for them, and half a pack is no pack', async () => {
    const { pick, type, save, user, sent, waits } = await open({ settings_get: settings({ 'purchasing.purchase_units': true, 'purchasing.price_breaks': 'on', 'purchasing.price_valid_to': 'on' }) });
    await pick('Neu Handel AG');
    await type(w.col.price, '21');
    await type(w.pack, 'Rolle');
    waits(w.errors.pack);
    await type('Inhalt (m)', '25');
    // It counts what the price is for.
    await type('Ab Menge (Rolle)', '2');
    await user.click(save());
    await waitFor(() => expect(sent('supplier_price_upsert')).toHaveLength(1));
    expect(sent('supplier_price_upsert')[0]).toMatchObject({ priceRappen: 2100, purchaseUnit: 'Rolle', purchaseFactor: 25, minQty: 2 });
  });
  it('an end is sent as the last day, and one before the start is refused before anything goes out', async () => {
    const { form, pick, type, save, user, sent, waits } = await open({ settings_get: settings({ 'purchasing.price_valid_to': 'on' }) });
    await pick('Neu Handel AG');
    await type(w.col.price, '1.25');
    const end = within(form).getByLabelText(new RegExp(`^${w.until}`));
    await user.type(end, '01.01.2020');
    await user.tab();
    expect(within(form).getAllByText(w.errors.late).length).toBeGreaterThan(0);
    waits(w.errors.late);
    await user.clear(end);
    await user.type(end, '31.12.2031');
    await user.tab();
    await user.click(save());
    await waitFor(() => expect(sent('supplier_price_upsert')).toHaveLength(1));
    expect(sent('supplier_price_upsert')[0]).toMatchObject({ validTo: '2031-12-31' });
  });
  it('with quantities and ends switched off neither goes out, not even from an old price', async () => {
    const old = { ...PRICES[2]!, minQty: 5, validTo: '2031-12-31' };
    const { pick, type, save, user, sent } = await open({ ...TWO, supplier_price_list: ok({ prices: [old], current: [old] }) });
    await pick('Beispiel Draht GmbH');
    await type(w.col.price, '0.85');
    await user.click(save());
    await waitFor(() => expect(sent('supplier_price_upsert')).toHaveLength(1));
    for (const k of ['minQty', 'validTo']) expect(sent('supplier_price_upsert')[0]).not.toHaveProperty(k);
  });
  it('while it writes the other acts rest, and the form keeps its refusal', async () => {
    let release: (r: RestResponse) => void = () => undefined;
    const { form, pick, type, save, user, sent } = await open({ supplier_price_upsert: () => new Promise((r) => (release = r)) });
    await pick('Neu Handel AG');
    await type(w.col.price, '1.25');
    await user.click(save());
    await waitFor(() => expect(sent('supplier_price_upsert')).toHaveLength(1));
    expect(save()).toBeDisabled();
    expect(screen.queryByRole('button', { name: w.add })).toBeNull();
    // «Hauptlieferant» of an opened row rests as well: one write at a time.
    await user.click(screen.getByRole('button', { name: /^Beispiel Draht GmbH:/ }));
    expect(screen.getByRole('button', { name: w.makeMain })).toBeDisabled();
    release(no('invalid_reference'));
    expect(await within(form).findByText(w.errors.invalid_reference)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: w.makeMain })).toBeEnabled();
  });
  it('with packs switched off a price once given for a roll asks and sends in the own unit', async () => {
    const { form, pick, type, save, user, sent } = await open({ ...TWO, settings_get: settings({ 'purchasing.price_breaks': 'on' }) });
    await pick('Beispiel Draht GmbH');
    expect(within(form).getByLabelText(/^Preis je m/)).toBeInTheDocument();
    expect(form.textContent).not.toContain('Rolle');
    await type(w.col.price, '0.85');
    await user.type(within(form).getByLabelText(/^Ab Menge \(m\)/), '2');
    await user.click(save());
    await waitFor(() => expect(sent('supplier_price_upsert')).toHaveLength(1));
    expect(sent('supplier_price_upsert')[0]).toMatchObject({ minQty: 2, priceRappen: 85 });
    for (const k of ['purchaseUnit', 'purchaseFactor']) expect(sent('supplier_price_upsert')[0]).not.toHaveProperty(k);
  });
  it('a quantity typed while quantities were on does not go out once they are off', async () => {
    let on: unknown = 'on';
    const { form, pick, type, save, user, sent } = await open({ settings_get: (input) => ok({ setting: { key: input.key, value: input.key === 'purchasing.price_breaks' ? on : undefined } }) });
    await pick('Neu Handel AG');
    await type(w.col.price, '1.25');
    await user.type(await within(form).findByLabelText(/^Ab Menge/), '5');
    on = 'off';
    act(() => announceChange({ kind: 'settings', workspaceId: 'ws_test', origin: 'elsewhere' }));
    await waitFor(() => expect(within(form).queryByLabelText(/^Ab Menge/)).toBeNull());
    await user.click(save());
    await waitFor(() => expect(sent('supplier_price_upsert')).toHaveLength(1));
    expect(sent('supplier_price_upsert')[0]).not.toHaveProperty('minQty');
  });
  it('when every price ran out, currency and pack are those of the newest one, like number and days', async () => {
    const fresh = price('n1', 'd', { currency: 'EUR', priceRappen: 80, validFrom: '2026-06-01', validTo: '2026-09-30', supplierSku: 'NEW' });
    const old = price('n0', 'd', { currency: 'CHF', priceRappen: 9000, validFrom: '2024-01-01', validTo: '2024-12-31', minQty: 100, supplierSku: 'OLD' });
    const { pick, type, save, user, sent } = await open({ ...TWO, settings_get: settings({ 'purchasing.price_breaks': 'on', 'purchasing.price_valid_to': 'on' }), supplier_price_list: ok({ prices: [fresh, old], current: [] }) });
    await waitFor(() => expect(screen.getAllByText(w.state.expired).length).toBeGreaterThan(0));
    await pick('Beispiel Draht GmbH');
    await type(w.col.price, '0.85');
    await user.click(save());
    await waitFor(() => expect(sent('supplier_price_upsert')).toHaveLength(1));
    expect(sent('supplier_price_upsert')[0]).toMatchObject({ supplierSku: 'NEW', currency: 'EUR' });
  });
  it('a lost answer sends the same act under the same key, never a second one', async () => {
    let n = 0;
    const { pick, type, save, user, sent } = await open({ supplier_price_upsert: () => ((n += 1) < 2 ? no('transport_error') : ok()) });
    await pick('Neu Handel AG');
    await type(w.col.price, '1.25');
    await user.click(save());
    await waitFor(() => expect(screen.queryByRole('form')).toBeNull());
    const keys = sent('supplier_price_upsert').map((x) => x.idempotencyKey);
    expect(keys.length).toBeGreaterThan(1);
    expect(new Set(keys).size).toBe(1);
  });
  it('a refusal says its words in the form, and what was typed stays', async () => {
    const { form, pick, type, save, user } = await open({ supplier_price_upsert: no('invalid_reference') });
    await pick('Neu Handel AG');
    await type(w.col.price, '1.25');
    await user.click(save());
    expect(await within(form).findByRole('alert')).toHaveTextContent(w.errors.invalid_reference);
    expect(within(form).getByLabelText(/^Preis/)).toHaveValue('1.25');
  });
  it('without the right to change master data the act stays, locked, and opens nothing', async () => {
    const user = userEvent.setup();
    show({ ...base(), whoami: me('read_master_data', 'read_books') });
    const act = await screen.findByRole('button', { name: w.add });
    expect(act).toHaveAttribute('aria-disabled', 'true');
    await user.click(act);
    expect(screen.queryByRole('form')).toBeNull();
  });
});
