/**
 * The tab «Lager» of the item page. A transport answers the reads and records every call, so an act is asserted by what it
 * sends: the right verb, the right goods, one key, once. Words come from the catalogue, never typed here.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { WorkspaceProvider } from '../../../../app/workspace';
import { I18nProvider } from '../../../../i18n';
import { TillClient, type RestResponse, type Transport } from '../../../../lib/client';
import { TillClientProvider } from '../../../../lib/client-context';
import { CapabilitiesProvider } from '../../../../lib/CapabilitiesProvider';
import { bookToday, noteBookZone, setActiveBook } from '../../../../lib/bookDay';
import { TabRoom } from '../parts/TabRoom';
import { LagerTab } from '.';
import de from './messages.de-CH.json';
import moveWords from '../../../InventoryMovements/messages.de-CH.json';
import { LOCATIONS, LOTS, STOCK_BODY, WAREHOUSES } from './fixture';

const w = de.itemLager;
type Input = Record<string, unknown>;
type Answer = RestResponse | ((input: Input) => RestResponse | Promise<RestResponse>);
type Call = { verb: string; input: Input };

const ok = (data: Input = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });
const no = (error: string, extra: Input = {}): RestResponse => ({ status: 422, body: { ok: false, error, ...extra } });

const move = (over: Input = {}): Input => ({
  id: 'mv_1', movementType: 'receipt', qty: 65, effectiveDate: '2026-11-03', locationId: 'loc_a', lotId: 'lot_1', serialId: null,
  sourceDocumentType: 'goods_receipt', sourceDocumentId: 'gr_0', description: null, runningBalance: 65, ...over,
});

/** The movements; what is booked for a later day (`fromDate`) is asked apart. */
const moves = (...items: Input[]): Answer => (input) => (input.fromDate === undefined ? ok({ items, total: items.length }) : ok({ items: [], total: 0 }));
const base = (): Record<string, Answer> => ({
  whoami: ok({ actor: 'studio', role: null, isMember: true, provisioned: true, memberId: 'm1', userId: 'u1', capabilities: ['read_master_data', 'manage_master_data', 'read_sales'] }),
  item_stock: ok(STOCK_BODY),
  warehouse_list: ok({ warehouses: WAREHOUSES }),
  location_list: ok({ locations: LOCATIONS }),
  inventory_on_hand_by_lot: ok({ rows: LOTS }),
  serial_list: ok({ serials: [] }),
  inventory_movement_list: moves(move(), move({ id: 'mv_0', movementType: 'issue', qty: -5, sourceDocumentType: 'delivery_note', sourceDocumentId: 'dn_1', runningBalance: 60 })),
  goods_receipt_list: ok({ goodsReceipts: [{ id: 'gr_0', number: 'WE-0003', supplierName: 'Muster Kabel AG' }] }),
  lot_list: ok({ lots: [{ id: 'lot_1', number: 'L-2607' }] }),
  inventory_reason_list: ok({ reasons: [{ id: 'r_1', name: 'Bruch', requiresNote: true, defaultForStocktake: false }, { id: 'r_2', name: 'Zähldifferenz', requiresNote: false, defaultForStocktake: true }] }),
});

function show(answers: Record<string, Answer>, props: Partial<Parameters<typeof LagerTab>[0]> = {}) {
  const calls: Call[] = [];
  /** The lots as the engine keeps them: an act looks at its lot before it changes it. */
  const status: Record<string, unknown> = { lot_1: 'open', lot_2: String(JSON.stringify(answers.item_stock)).includes('"reason":"archived"') ? 'closed' : 'held' };
  const transport: Transport = async (verb, input) => {
    calls.push({ verb, input: (input ?? {}) as Input });
    const a = answers[verb];
    if (verb === 'lot_get' && a === undefined) return ok({ lot: { status: status[String(input?.lotId)] } });
    if (verb === 'lot_set_status' && a !== undefined) {
      const res = await (typeof a === 'function' ? a((input ?? {}) as Input) : a);
      if ((res.body as { ok: boolean }).ok) status[String(input?.lotId)] = input?.status;
      return res;
    }
    if (a === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof a === 'function' ? a((input ?? {}) as Input) : a;
  };
  const page = (itemId: string) => (
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <CapabilitiesProvider>
            <MemoryRouter>
              <TabRoom>
                <LagerTab itemId={itemId} {...props} />
              </TabRoom>
            </MemoryRouter>
          </CapabilitiesProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>
  );
  const view = render(page('it_1'));
  const sent = (verb: string) => calls.filter((c) => c.verb === verb).map((c) => c.input);
  return { calls, sent, view, page };
}

const door = (name: string) => screen.getByRole('button', { name: new RegExp(`^${name}`), pressed: false });
const figure = async (name: string) => (await screen.findByRole('group', { name: w.line })).querySelector(`[data-door="${name}"]`) as HTMLElement;
/** Opens the row of a lot at a place. */
async function openLot(user: ReturnType<typeof userEvent.setup>, name: string) {
  await user.click(await screen.findByRole('button', { name: new RegExp(`^${name}:`) }));
}
/** A cell by all it says, also when a part of it stands in its own element. */
const says = (text: string) => (_: string, el: Element | null) => el?.tagName === 'TD' && el.textContent?.trim() === text;
const fill = (t: string, p: Record<string, string>) => t.replace(/\{(\w+)\}/g, (_, k: string) => p[k] ?? '');

const wait = (ms: number) => act(async () => void (await new Promise((r) => setTimeout(r, ms))));

beforeEach(() => {
  noteBookZone('ws_test', 'Europe/Zurich');
  setActiveBook('ws_test');
});

describe('the stock line', () => {
  it('shows the engine\'s figures as one sum, each with what it is made of', async () => {
    show(base());
    expect((await figure('on_hand')).textContent).toBe(`${w.figure.on_hand}115 mWinterthur 83 · Chur 32`);
    expect((await figure('blocked')).textContent).toBe(`${w.figure.blocked}18 mL-2604`);
    expect((await figure('reserved')).textContent).toBe(`${w.figure.reserved}115 m2 Aufträge`);
    expect((await figure('free')).textContent).toBe(`${w.figure.free}\u221218 mnach der Prüfung 282`);
    expect((await figure('inbound')).textContent).toBe(`${w.figure.inbound}325 min Prüfung 300 · bestellt 25`);
  });
  it('marks only the figure below zero', async () => {
    show(base());
    await figure('free');
    expect([...document.querySelectorAll('.stock-line [data-negative]')].map((e) => e.textContent)).toEqual(['\u221218 m']);
  });
  it('every figure opens its own table, and tells the shell which one', async () => {
    const user = userEvent.setup();
    const seen: string[] = [];
    show(base(), { onSel: (d) => seen.push(d) });
    await figure('on_hand');
    for (const [name, key] of [[w.figure.blocked, 'blocked'], [w.figure.reserved, 'reserved'], [w.figure.free, 'free'], [w.figure.inbound, 'inbound'], [w.figure.moves, 'moves'], [w.figure.on_hand, 'on_hand']] as const) {
      await user.click(door(name));
      expect(await screen.findByRole('region', { name: w.figure[key] })).toBeInTheDocument();
    }
    expect(seen).toEqual(['blocked', 'reserved', 'free', 'inbound', 'moves', 'on_hand']);
  });
});

describe('what a figure opens', () => {
  it('starts on the places, the first one open with its lots', async () => {
    show(base());
    const bins = await screen.findByRole('table', { name: fill(w.binsOf, { site: 'Winterthur' }) });
    expect(within(bins).getByText('L-2607')).toBeInTheDocument();
    expect(within(bins).getByText(w.state.held)).toBeInTheDocument();
    expect(within(bins).getByText(w.state.inspection)).toBeInTheDocument();
    expect(screen.queryByRole('table', { name: fill(w.binsOf, { site: 'Chur' }) })).toBeNull();
  });
  it('a lot shows its own movements, with the receipt as a door', async () => {
    const user = userEvent.setup();
    const { sent } = show(base());
    await openLot(user, 'A-02 L-2607');
    const moves = await screen.findByRole('table', { name: fill(w.movesOf, { name: 'L-2607' }) });
    expect(await within(moves).findByRole('link', { name: 'WE-0003' })).toHaveAttribute('href', '/goods-receipts?focus=gr_0');
    expect(within(moves).getByText(w.doc.delivery_note)).toBeInTheDocument();
    expect(within(moves).getByText('\u22125 m')).toBeInTheDocument();
    expect(sent('inventory_movement_list').find((x) => x.lotId !== undefined)).toMatchObject({ itemId: 'it_1', lotId: 'lot_1', locationId: 'loc_a' });
  });
  it('free by day starts with what the line says and adds up in sight', async () => {
    const user = userEvent.setup();
    show(base());
    await figure('free');
    await user.click(door(w.figure.free));
    const table = await screen.findByRole('table', { name: w.freeByDay });
    const first = within(table).getAllByRole('row')[1]!;
    expect(first.textContent).toContain(`${w.event.today}97 m115 m\u221218 m`);
    expect(screen.getByRole('table', { name: w.notCounted.title }).textContent).toContain(`B-0009${w.notCounted.late}`);
  });
  it('a transfer says where to and where from, a correction its reason', async () => {
    const user = userEvent.setup();
    show({
      ...base(),
      inventory_movement_list: moves(
          move({ id: 'a', movementType: 'transfer_in', qty: 5, locationId: 'loc_c', transferGroupId: 'x1', sourceDocumentType: null, sourceDocumentId: null }),
          move({ id: 'b', movementType: 'transfer_out', qty: -5, transferGroupId: 'x1', sourceDocumentType: null, sourceDocumentId: null }),
          move({ id: 'c', movementType: 'adjustment', qty: -1, sourceDocumentType: 'inventory_adjustment', sourceDocumentId: 'adj_1', description: 'nass' }),
      ),
      inventory_adjust_list: ok({ items: [{ movementId: 'c', reasonName: 'Bruch', note: 'nass' }], total: 1 }),
    });
    await figure('free');
    await user.click(door(w.figure.moves));
    const table = await screen.findByRole('table', { name: w.figure.moves });
    expect(await within(table).findByText(says('von Winterthur · A-02'))).toBeInTheDocument();
    expect(within(table).getByText(says('nach Chur · C-01'))).toBeInTheDocument();
    expect(await within(table).findByText('Bruch, nass')).toBeInTheDocument();
  });
  it('in one place a transfer still says where the goods went', async () => {
    const user = userEvent.setup();
    const half = move({ id: 'b', movementType: 'transfer_out', qty: -5, transferGroupId: 'x1', sourceDocumentType: null, sourceDocumentId: null });
    show({ ...base(), inventory_movement_list: (input: Input) => ok(input.fromDate !== undefined ? { items: [] } : input.movementType === undefined ? { items: [half], total: 1 } : { items: [half, { ...half, id: 'a', movementType: 'transfer_in', qty: 5, locationId: 'loc_c' }], total: 2 }) });
    await openLot(user, 'A-02 L-2607');
    expect(await screen.findByText(says('nach Chur · C-01'))).toBeInTheDocument();
  });
  it('the movements show every sign and the house; the stock after each waits in the column chooser', async () => {
    const user = userEvent.setup();
    show(base());
    await figure('free');
    await user.click(door(w.figure.moves));
    const table = await screen.findByRole('table', { name: w.figure.moves });
    expect(await within(table).findByText('+65 m')).toBeInTheDocument();
    // Why: the supplier of the receipt.
    expect(await within(table).findByText(/Muster Kabel AG$/)).toBeInTheDocument();
    expect(within(table).getByText(moveWords.invMovements.type.issue)).toBeInTheDocument();
    expect(within(table).getAllByText('Winterthur').length).toBeGreaterThan(0);
    expect(within(table).queryByText(w.col.after)).toBeNull();
  });
  it('an order is a door in «Reserviert» and in «Frei»; what runs out is named by its lot', async () => {
    const user = userEvent.setup();
    const freeOn = STOCK_BODY.freeOn as Input & { days: Input[] };
    const late = { day: '2028-07-01', change: -32, stock: 275, free: 275, events: [{ day: '2028-07-01', qty: -32, what: 'expiry', number: 'WE-0001', id: 'lot_1' }] };
    show({ ...base(), item_stock: ok({ ...STOCK_BODY, freeOn: { ...freeOn, days: [...freeOn.days, late] } }) });
    await figure('free');
    await user.click(door(w.figure.reserved));
    expect(await screen.findByRole('link', { name: 'AU-0101' })).toHaveAttribute('href', '/sales-orders?open=so_1');
    await user.click(door(w.figure.free));
    expect(await screen.findByText(says('L-2607 läuft ab −32 m'))).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'AU-0104' })).toHaveAttribute('href', '/sales-orders?open=so_2');
  });
});

describe('the acts', () => {
  it('moves goods once, however often it is clicked, and books the way back', async () => {
    const user = userEvent.setup();
    let release: (r: RestResponse) => void = () => undefined;
    const { sent } = show({ ...base(), inventory_transfer: () => new Promise((r) => (release = r)) });
    await openLot(user, 'A-02 L-2607');
    await user.click(screen.getByRole('button', { name: w.act.move }));
    const qty = screen.getByLabelText(fill(w.field.qty, { unit: 'm' }));
    await user.clear(qty);
    await user.type(qty, '25');
    // The place that holds the item already comes first.
    expect(screen.getByRole('radio', { name: 'Chur · C-01' })).toBeChecked();
    const go = screen.getAllByRole('button', { name: w.act.move }).at(-1)!;
    await user.dblClick(go);
    await waitFor(() => expect(sent('inventory_transfer')).toHaveLength(1));
    release(ok());
    const done = await screen.findByText(fill(w.done.moved, { qty: '25 m', to: 'Chur · C-01' }));
    expect(sent('inventory_transfer')[0]).toMatchObject({ itemId: 'it_1', fromLocationId: 'loc_a', toLocationId: 'loc_c', qty: 25, lotId: 'lot_1' });
    // The shelf before the booking, and the figures after it.
    expect(sent('item_stock')).toHaveLength(3);
    expect(sent('inventory_transfer')).toHaveLength(1);
    await user.click(within(done.parentElement!).getByRole('button', { name: w.undo }));
    release(ok());
    await waitFor(() => expect(sent('inventory_transfer')).toHaveLength(2));
    expect(sent('inventory_transfer')[1]).toMatchObject({ fromLocationId: 'loc_c', toLocationId: 'loc_a', qty: 25, lotId: 'lot_1' });
    expect(sent('inventory_transfer')[1]!.idempotencyKey).not.toBe(sent('inventory_transfer')[0]!.idempotencyKey);
    // The way back changed the shelf as well: the figures are read again.
    await waitFor(() => expect(sent('item_stock')).toHaveLength(4));
  });
  it('goods that are blocked stay where they are: no «Umlagern» on them', async () => {
    const user = userEvent.setup();
    show(base());
    await openLot(user, 'A-02 L-2604');
    expect(await screen.findByRole('button', { name: w.act.correct })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: w.act.move })).toBeNull();
  });
  it.each(['0', '66', '1,5', ''])('does not move «%s» of 65', async (typed) => {
    const user = userEvent.setup();
    const { sent } = show({ ...base(), inventory_transfer: ok() });
    await openLot(user, 'A-02 L-2607');
    await user.click(screen.getByRole('button', { name: w.act.move }));
    const qty = screen.getByLabelText(fill(w.field.qty, { unit: 'm' }));
    await user.clear(qty);
    if (typed !== '') await user.type(qty, typed);
    expect(screen.getAllByRole('button', { name: w.act.move }).at(-1)).toBeDisabled();
    await user.type(qty, '{Enter}');
    expect(sent('inventory_transfer')).toHaveLength(0);
  });
  it('a refusal stays in the form with the engine\'s number, and asking again is a new act', async () => {
    const user = userEvent.setup();
    const { sent } = show({ ...base(), inventory_transfer: no('insufficient_stock', { available: 40 }) });
    await openLot(user, 'A-02 L-2607');
    await user.click(screen.getByRole('button', { name: w.act.move }));
    const go = screen.getAllByRole('button', { name: w.act.move }).at(-1)!;
    await user.click(go);
    expect(await screen.findByText(fill(w.errors.only_available, { n: '40' }))).toBeInTheDocument();
    await user.click(go);
    const keys = sent('inventory_transfer').map((c) => c.idempotencyKey);
    expect(keys).toHaveLength(2);
    expect(keys[0]).not.toBe(keys[1]);
  });
  it('corrects by the difference, with the reason, and wants the note when the reason does', async () => {
    const user = userEvent.setup();
    const { sent } = show({ ...base(), inventory_adjust: ok({ adjustment: { id: 'adj_1' } }), inventory_adjust_reverse: ok() });
    await openLot(user, 'A-02 L-2607');
    await user.click(screen.getByRole('button', { name: w.act.correct }));
    const stock = screen.getByLabelText(fill(w.field.newStock, { unit: 'm' }));
    const go = () => screen.getByRole('button', { name: w.act.book });
    await waitFor(() => expect(screen.getByRole('combobox')).toHaveTextContent('Zähldifferenz'));
    expect(go()).toBeDisabled();
    await user.clear(stock);
    await user.type(stock, '60');
    expect(screen.getByText('\u22125 m', { selector: '.ip-form__delta' })).toBeInTheDocument();
    await user.click(screen.getByRole('combobox'));
    await user.click(await screen.findByRole('option', { name: 'Bruch' }));
    expect(go()).toBeDisabled();
    await user.type(screen.getByLabelText(w.field.note), 'Kante gequetscht');
    await user.click(go());
    const done = await screen.findByText(fill(w.done.corrected, { place: 'A-02', qty: '\u22125 m' }));
    expect(sent('inventory_adjust')).toHaveLength(1);
    expect(sent('inventory_adjust')[0]).toMatchObject({ itemId: 'it_1', locationId: 'loc_a', lotId: 'lot_1', qtyDelta: -5, reasonCodeId: 'r_1', note: 'Kante gequetscht' });
    await user.click(within(done.parentElement!).getByRole('button', { name: w.undo }));
    await waitFor(() => expect(sent('inventory_adjust_reverse')).toHaveLength(1));
    expect(sent('inventory_adjust_reverse')[0]).toMatchObject({ adjustmentId: 'adj_1', reasonCodeId: 'r_1', note: 'Kante gequetscht' });
  });
  it('a note typed for one reason does not go out with another', async () => {
    const user = userEvent.setup();
    const { sent } = show({ ...base(), inventory_adjust: ok({ adjustment: { id: 'adj_1' } }) });
    await openLot(user, 'A-02 L-2607');
    await user.click(screen.getByRole('button', { name: w.act.correct }));
    const pick = async (name: string) => {
      await user.click(screen.getByRole('combobox'));
      await user.click(await screen.findByRole('option', { name }));
    };
    await waitFor(() => expect(screen.getByRole('combobox')).toHaveTextContent('Zähldifferenz'));
    await pick('Bruch');
    await user.type(screen.getByLabelText(w.field.note), 'Kante gequetscht');
    await pick('Zähldifferenz');
    const stock = screen.getByLabelText(fill(w.field.newStock, { unit: 'm' }));
    await user.clear(stock);
    await user.type(stock, '60');
    await user.click(screen.getByRole('button', { name: w.act.book }));
    await waitFor(() => expect(sent('inventory_adjust')).toHaveLength(1));
    expect(sent('inventory_adjust')[0]).not.toHaveProperty('note');
    await screen.findByText(fill(w.done.corrected, { place: 'A-02', qty: '\u22125 m' }));
  });
  it('when somebody took goods since the page was read, «Korrigieren» books nothing and shows what lies there now', async () => {
    const user = userEvent.setup();
    const answers: Record<string, Answer> = { ...base(), inventory_adjust: ok({ adjustment: { id: 'adj_1' } }) };
    const { sent } = show(answers);
    await openLot(user, 'A-02 L-2607');
    await user.click(screen.getByRole('button', { name: w.act.correct }));
    await waitFor(() => expect(screen.getByRole('combobox')).toHaveTextContent('Zähldifferenz'));
    const stock = screen.getByLabelText(fill(w.field.newStock, { unit: 'm' }));
    await user.clear(stock);
    await user.type(stock, '60');
    // 20 m leave the shelf elsewhere.
    answers.inventory_on_hand_by_lot = ok({ rows: LOTS.map((l) => (l.lotId === 'lot_1' && l.locationId === 'loc_a' ? { ...l, qty: 45 } : l)) });
    answers.item_stock = ok({ ...STOCK_BODY, figures: (STOCK_BODY.figures as Input[]).map((f) => (f.key === 'on_hand' ? { ...f, qty: 95, parts: [{ locationId: 'loc_a', name: 'A-02', warehouseId: 'wh_w', onHand: 63, blocked: 18, usable: 45 }, (f.parts as Input[])[1]] } : f)) });
    await user.click(screen.getByRole('button', { name: w.act.book }));
    expect(await screen.findByText(fill(w.errors.stock_changed, { n: '45' }))).toBeInTheDocument();
    expect(sent('inventory_adjust')).toHaveLength(0);
    // The number typed stays, and what would be booked now stands beside it.
    expect(screen.getByText('+15 m', { selector: '.ip-form__delta' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: w.act.book }));
    await waitFor(() => expect(sent('inventory_adjust')).toHaveLength(1));
    expect(sent('inventory_adjust')[0]).toMatchObject({ qtyDelta: 15 });
    await screen.findByText(fill(w.done.corrected, { place: 'A-02', qty: '+15 m' }));
  });
  it('a write that ends after the item changed leaves nothing of the old item on the new page', async () => {
    // LOADING-PROOF-EXEMPT: the role="status" here is the line that says how an act ended, not a skeleton; the act it follows was asked first.
    const user = userEvent.setup();
    let release: (r: RestResponse) => void = () => undefined;
    const other = { ...STOCK_BODY, itemId: 'it_2', figures: (STOCK_BODY.figures as Input[]).map((f) => ({ ...f, qty: 7, parts: [] })) };
    const { view, page } = show({ ...base(), item_stock: (input) => ok(input.itemId === 'it_1' ? STOCK_BODY : other), lot_set_status: () => new Promise((r) => (release = r)) });
    await openLot(user, 'A-02 L-2607');
    await user.click(screen.getByRole('button', { name: w.act.block }));
    view.rerender(page('it_2'));
    await waitFor(async () => expect((await figure('on_hand')).textContent).toContain('7 m'));
    release(ok());
    await new Promise((r) => setTimeout(r, 50));
    expect((await figure('on_hand')).textContent).toContain('7 m');
    expect(screen.queryByRole('status')).toBeNull();
  });
  it('a refused way back says so and does not read as done; one that got lost can be asked again under its key', async () => {
    const user = userEvent.setup();
    let back: RestResponse = no('store_busy');
    const { sent } = show({ ...base(), lot_set_status: (input) => (input.status === 'held' ? ok() : back) });
    await openLot(user, 'A-02 L-2607');
    await user.click(screen.getByRole('button', { name: w.act.block }));
    const note = (await screen.findByText(fill(w.done.blocked, { lot: 'L-2607' }))).parentElement!;
    back = no('transport_error');
    await user.click(within(note).getByRole('button', { name: w.undo }));
    await waitFor(() => expect(within(note).queryByText(fill(w.done.blocked, { lot: 'L-2607' }))).toBeNull());
    back = no('lot_archived');
    await user.click(within(note).getByRole('button', { name: w.undo }));
    await waitFor(() => expect(within(note).queryByRole('button', { name: w.undo })).toBeNull());
    expect(note).toBeInTheDocument();
    const undone = sent('lot_set_status').filter((c) => c.status === 'open');
    expect(undone.map((c) => c.lotId)).toEqual(['lot_1', 'lot_1', 'lot_1']);
    expect(new Set(undone.map((c) => c.idempotencyKey)).size).toBe(1);
  });
  it('the same act asked again after it was undone is a new one, and the focus never falls off the page', async () => {
    // LOADING-PROOF-EXEMPT: the role="status" here is the line that says how an act ended, not a skeleton; the act it follows was asked first.
    const user = userEvent.setup();
    const { sent } = show({ ...base(), lot_set_status: ok() });
    await openLot(user, 'A-02 L-2607');
    for (let i = 0; i < 2; i += 1) {
      await user.click(screen.getByRole('button', { name: w.act.block }));
      const note = (await screen.findByText(fill(w.done.blocked, { lot: 'L-2607' }))).parentElement!;
      await user.click(within(note).getByRole('button', { name: w.undo }));
      await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
      await waitFor(() => expect(document.activeElement).not.toBe(document.body));
    }
    const keys = sent('lot_set_status').map((c) => c.idempotencyKey);
    expect(new Set(keys).size).toBe(4);
  });

  it('blocks a whole lot and releases a blocked one', async () => {
    const user = userEvent.setup();
    const { sent } = show({ ...base(), lot_set_status: ok() });
    await openLot(user, 'A-02 L-2607');
    await user.click(screen.getByRole('button', { name: w.act.block }));
    await screen.findByText(fill(w.done.blocked, { lot: 'L-2607' }));
    await user.click(door(w.figure.blocked));
    await user.click(await screen.findByRole('button', { name: w.act.release }));
    await screen.findByText(fill(w.done.released, { lot: 'L-2604' }));
    expect(sent('lot_set_status').map((c) => [c.lotId, c.status])).toEqual([['lot_1', 'held'], ['lot_2', 'open']]);
  });
  it('a lot that was closed while goods of it are here says so and can be put back to use, without a way back the engine refuses', async () => {
    const user = userEvent.setup();
    const closed = JSON.parse(JSON.stringify(STOCK_BODY).replace('"reason":"held"', '"reason":"archived"')) as Input;
    const { sent } = show({ ...base(), item_stock: ok(closed), lot_set_status: ok() });
    await figure('blocked');
    expect(screen.getByRole('table', { name: fill(w.binsOf, { site: 'Winterthur' }) }).textContent).toContain(w.state.archived);
    await user.click(door(w.figure.blocked));
    const card = await screen.findByRole('region', { name: w.figure.blocked });
    expect(card.textContent).not.toContain('itemLager.');
    await user.click(within(card).getByRole('button', { name: w.act.release }));
    await waitFor(() => expect(sent('lot_set_status')).toHaveLength(1));
    expect(sent('lot_set_status')[0]).toMatchObject({ lotId: 'lot_2', status: 'open' });
    await screen.findByText(fill(w.done.released, { lot: 'L-2604' }));
    expect(screen.queryByRole('button', { name: w.undo })).toBeNull();
  });
  it('while a form writes the acts rest, so its refusal has a place and no other form is closed by it', async () => {
    const user = userEvent.setup();
    let release: (r: RestResponse) => void = () => undefined;
    const { sent } = show({ ...base(), inventory_transfer: () => new Promise((r) => (release = r)) });
    await openLot(user, 'A-02 L-2607');
    await user.click(screen.getByRole('button', { name: w.act.move }));
    await user.click(screen.getAllByRole('button', { name: w.act.move }).at(-1)!);
    await waitFor(() => expect(sent('inventory_transfer')).toHaveLength(1));
    for (const act of [w.act.block, w.act.count, w.act.correct]) expect(screen.getByRole('button', { name: act })).toBeDisabled();
    expect(screen.getAllByRole('button', { name: w.act.move })[0]).toBeDisabled();
    release(no('insufficient_stock', { available: 3 }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: w.act.correct })).toBeEnabled();
  });
  it('another row opened while a form writes: its acts rest too, and the refusal is said by name on the line below', async () => {
    // LOADING-PROOF-EXEMPT: the role="status" here is the line that says how an act ended, not a skeleton; the act it follows was asked first.
    const user = userEvent.setup();
    let release: (r: RestResponse) => void = () => undefined;
    const { sent } = show({ ...base(), inventory_transfer: () => new Promise((r) => (release = r)) });
    await openLot(user, 'A-02 L-2607');
    await user.click(screen.getByRole('button', { name: w.act.move }));
    await user.click(screen.getAllByRole('button', { name: w.act.move }).at(-1)!);
    await waitFor(() => expect(sent('inventory_transfer')).toHaveLength(1));
    await openLot(user, 'A-02 L-2604');
    for (const act of [w.act.release, w.act.count, w.act.correct]) expect(screen.getByRole('button', { name: act })).toBeDisabled();
    release(no('period_locked'));
    expect(await screen.findByRole('status')).toHaveTextContent(`A-02 L-2607, ${w.act.move}: ${w.errors.period_locked}`);
    for (const act of [w.act.release, w.act.count, w.act.correct]) expect(screen.getByRole('button', { name: act })).toBeEnabled();
  });
  it('gone from the form when its answer gets lost too: the page reads itself again and says so', async () => {
    // LOADING-PROOF-EXEMPT: the role="status" here is the line that says how an act ended, not a skeleton; the act it follows was asked first.
    const user = userEvent.setup();
    let release: (r: RestResponse) => void = () => undefined;
    let lost = false;
    const { sent } = show({ ...base(), inventory_movement_list: (input) => (lost && input.fromDate === bookToday() ? no('transport_error') : ok({ items: [], total: 0 })), inventory_transfer: () => new Promise((r) => (release = r)) });
    await openLot(user, 'A-02 L-2607');
    await user.click(screen.getByRole('button', { name: w.act.move }));
    await user.click(screen.getAllByRole('button', { name: w.act.move }).at(-1)!);
    await waitFor(() => expect(sent('inventory_transfer')).toHaveLength(1));
    await openLot(user, 'A-02 L-2604');
    const reads = sent('item_stock').length;
    lost = true;
    release(no('transport_error'));
    // The ledger cannot say either: whether it was booked is open, so the page reads what is.
    expect(await screen.findByRole('status')).toHaveTextContent(`A-02 L-2607, ${w.act.move}: ${w.errors.read_again}`);
    await waitFor(() => expect(sent('item_stock').length).toBeGreaterThan(reads));
    expect(sent('inventory_transfer')).toHaveLength(1);
  });
  it('while a way back is written every act rests; refused, it says so and stays', async () => {
    // LOADING-PROOF-EXEMPT: the role="status" here is the line that says how an act ended, not a skeleton; the act it follows was asked first.
    const user = userEvent.setup();
    let release: (r: RestResponse) => void = () => undefined;
    let n = 0;
    show({ ...base(), lot_set_status: () => ((n += 1) === 2 ? new Promise((r) => (release = r)) : ok()) });
    await openLot(user, 'A-02 L-2607');
    await user.click(screen.getByRole('button', { name: w.act.block }));
    await user.click(await screen.findByRole('button', { name: w.undo }));
    await user.click(door(w.figure.blocked));
    const other = await screen.findByRole('button', { name: w.act.release });
    expect(other).toBeDisabled();
    // Closed meanwhile: the refusal is said all the same.
    await user.click(within(screen.getByRole('status')).getByRole('button', { name: new RegExp(`^${w.close}`) }));
    release(no('lot_archived'));
    expect(await screen.findByRole('status')).toHaveTextContent(w.errors.lot_archived);
    expect(other).toBeEnabled();
  });
  it('while another act runs an open form cannot book, and «Prüfen und einbuchen» rests', async () => {
    const user = userEvent.setup();
    let release: (r: RestResponse) => void = () => undefined;
    show({ ...base(), lot_set_status: (input) => (input.status === 'held' ? ok() : new Promise((r) => (release = r))) });
    await openLot(user, 'A-02 L-2607');
    await user.click(screen.getByRole('button', { name: w.act.block }));
    const undo = await screen.findByRole('button', { name: w.undo });
    await user.click(screen.getByRole('button', { name: w.act.move }));
    await user.click(undo);
    expect(screen.getAllByRole('button', { name: w.act.move }).at(-1)).toBeDisabled();
    await user.click(door(w.figure.inbound));
    const accept = (await screen.findAllByRole('button', { name: w.act.accept }))[0]!;
    expect(accept).toBeDisabled();
    release(ok());
    await waitFor(() => expect(accept).toBeEnabled());
  });
  it('a closed lot is put back to use from its opened row too, without a way back the engine refuses', async () => {
    const user = userEvent.setup();
    const closed = JSON.parse(JSON.stringify(STOCK_BODY).replace('"reason":"held"', '"reason":"archived"')) as Input;
    const { sent } = show({ ...base(), item_stock: ok(closed), lot_set_status: ok() });
    await openLot(user, 'A-02 L-2604');
    await user.click(await screen.findByRole('button', { name: w.act.release }));
    await waitFor(() => expect(sent('lot_set_status')).toHaveLength(1));
    expect(sent('lot_set_status')[0]).toMatchObject({ lotId: 'lot_2', status: 'open' });
    await screen.findByText(fill(w.done.released, { lot: 'L-2604' }));
    expect(screen.queryByRole('button', { name: w.undo })).toBeNull();
  });
  it('every move is an act of its own, asked again after a refusal too', async () => {
    const user = userEvent.setup();
    const { sent } = show({ ...base(), inventory_transfer: no('period_locked') });
    await openLot(user, 'A-02 L-2607');
    await user.click(screen.getByRole('button', { name: w.act.move }));
    const go = () => screen.getAllByRole('button', { name: w.act.move }).at(-1)!;
    const send = async (n: number) => {
      await waitFor(() => expect(go()).toBeEnabled());
      await user.click(go());
      await waitFor(() => expect(sent('inventory_transfer')).toHaveLength(n));
    };
    await send(1);
    await send(2);
    const qty = screen.getByLabelText(fill(w.field.qty, { unit: 'm' }));
    await waitFor(() => expect(go()).toBeEnabled());
    await user.clear(qty);
    await user.type(qty, '20');
    await send(3);
    await user.click(screen.getAllByRole('radio', { checked: false })[0]!);
    await send(4);
    const all = sent('inventory_transfer');
    const keys = all.map((c) => c.idempotencyKey);
    expect(keys[0]).toBeTruthy();
    expect(all[2]!.toLocationId).toBe(all[0]!.toLocationId);
    expect(all[3]!.toLocationId).not.toBe(all[2]!.toLocationId);
    expect(new Set(keys).size).toBe(4);
  });
  it('another reason, or another note, is another correction', async () => {
    const user = userEvent.setup();
    const { sent } = show({ ...base(), inventory_reason_list: ok({ reasons: ['r_1', 'r_2'].map((id, i) => ({ id, name: ['Bruch', 'Verschnitt'][i], requiresNote: true, defaultForStocktake: i === 0 })) }), inventory_adjust: no('period_locked') });
    await openLot(user, 'A-02 L-2607');
    await user.click(screen.getByRole('button', { name: w.act.correct }));
    await waitFor(() => expect(screen.getByRole('combobox')).toHaveTextContent('Bruch'));
    const stock = screen.getByLabelText(fill(w.field.newStock, { unit: 'm' }));
    await user.clear(stock);
    await user.type(stock, '60');
    const note = screen.getByLabelText(w.field.note);
    const send = async (n: number) => {
      await waitFor(() => expect(screen.getByRole('button', { name: w.act.book })).toBeEnabled());
      await user.click(screen.getByRole('button', { name: w.act.book }));
      await waitFor(() => expect(sent('inventory_adjust')).toHaveLength(n));
    };
    await user.type(note, 'Kante');
    await send(1);
    await waitFor(() => expect(screen.getByRole('button', { name: w.act.book })).toBeEnabled());
    await user.type(note, ' gequetscht');
    await send(2);
    await waitFor(() => expect(screen.getByRole('button', { name: w.act.book })).toBeEnabled());
    await user.click(screen.getByRole('combobox'));
    await user.click(await screen.findByRole('option', { name: 'Verschnitt' }));
    await send(3);
    expect(sent('inventory_adjust').map((c) => [c.reasonCodeId, c.note])).toEqual([['r_1', 'Kante'], ['r_1', 'Kante gequetscht'], ['r_2', 'Kante gequetscht']]);
    expect(new Set(sent('inventory_adjust').map((c) => c.idempotencyKey)).size).toBe(3);
  });
  it('booking in asked again after a lost answer is the same act', async () => {
    const user = userEvent.setup();
    const { sent } = show({ ...base(), goods_receipt_get: ok({ goodsReceipt: { id: 'gr_1', lines: [{ id: 'l1', itemId: 'it_1', lotId: 'lot_3', locationId: 'loc_a', inspectionStatus: 'pending' }] } }), goods_receipt_accept_lines: no('transport_error') });
    await figure('inbound');
    await user.click(door(w.figure.inbound));
    const go = () => screen.getByRole('button', { name: w.act.accept });
    await user.click(await screen.findByRole('button', { name: w.act.accept }));
    await screen.findByText(w.errors.read_again);
    await waitFor(() => expect(go()).toBeEnabled());
    await user.click(go());
    await waitFor(() => expect(sent('goods_receipt_accept_lines')).toHaveLength(4));
    expect(new Set(sent('goods_receipt_accept_lines').map((c) => c.idempotencyKey)).size).toBe(1);
  });
  it('every correction is an act of its own, asked again after a refusal too, and so is its way back', async () => {
    const user = userEvent.setup();
    let refuse = true;
    const { sent } = show({ ...base(), inventory_adjust: () => (refuse ? no('period_locked') : ok({ adjustment: { id: 'adj_1' } })), inventory_adjust_reverse: ok() });
    await openLot(user, 'A-02 L-2607');
    await user.click(screen.getByRole('button', { name: w.act.correct }));
    const stock = () => screen.getByLabelText(fill(w.field.newStock, { unit: 'm' }));
    const book = () => screen.getByRole('button', { name: w.act.book });
    const send = async (n: number) => {
      await waitFor(() => expect(book()).toBeEnabled());
      await user.click(book());
      await waitFor(() => expect(sent('inventory_adjust')).toHaveLength(n));
    };
    await user.clear(stock());
    await user.type(stock(), '60');
    await send(1);
    await send(2);
    await user.clear(stock());
    await user.type(stock(), '61');
    await send(3);
    const keys = () => sent('inventory_adjust').map((c) => c.idempotencyKey);
    expect(keys()[0]).toBeTruthy();
    expect(new Set(keys()).size).toBe(3);
    refuse = false;
    await send(4);
    await user.click(await screen.findByRole('button', { name: w.undo }));
    await waitFor(() => expect(sent('inventory_adjust_reverse')).toHaveLength(1));
    expect(sent('inventory_adjust_reverse')[0]!.idempotencyKey).toBeTruthy();
    expect(keys()).not.toContain(sent('inventory_adjust_reverse')[0]!.idempotencyKey);
  });
  it('books goods in inspection in: only the waiting lines of this item, lot and place', async () => {
    const user = userEvent.setup();
    const line = { itemId: 'it_1', lotId: 'lot_3', locationId: 'loc_a', inspectionStatus: 'pending' };
    const { sent } = show({
      ...base(),
      goods_receipt_get: ok({ goodsReceipt: { id: 'gr_1', lines: [{ id: 'l1', ...line }, { id: 'l2', ...line, itemId: 'other' }, { id: 'l3', ...line, inspectionStatus: 'accepted' }, { id: 'l4', ...line, lotId: 'lot_9' }, { id: 'l5', ...line, locationId: 'loc_c' }] } }),
      goods_receipt_accept_lines: ok(),
    });
    await figure('inbound');
    await user.click(door(w.figure.inbound));
    await user.click(await screen.findByRole('button', { name: w.act.accept }));
    await screen.findByText(fill(w.done.accepted, { qty: '300 m', receipt: 'WE-0011' }));
    expect(sent('goods_receipt_accept_lines')).toHaveLength(1);
    expect(sent('goods_receipt_accept_lines')[0]).toMatchObject({ grId: 'gr_1', lineIds: ['l1'] });
  });
  it('without the right to change stock every act stays, locked, and does nothing', async () => {
    const user = userEvent.setup();
    const { calls } = show({ ...base(), whoami: ok({ actor: 'x', role: null, isMember: true, provisioned: true, memberId: 'm', userId: 'u', capabilities: ['read_master_data', 'read_sales'] }) });
    await openLot(user, 'A-02 L-2607');
    await screen.findByRole('table', { name: fill(w.movesOf, { name: 'L-2607' }) });
    for (const act of [w.act.move, w.act.block, w.act.count, w.act.correct]) {
      await waitFor(() => expect(screen.getByRole('button', { name: act })).toHaveAttribute('aria-disabled', 'true'));
      await user.click(screen.getByRole('button', { name: act }));
    }
    expect(screen.queryByRole('form')).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
    await user.click(door(w.figure.inbound));
    await screen.findByRole('table', { name: w.figure.inbound });
    expect(screen.getByRole('button', { name: w.act.accept })).toHaveAttribute('aria-disabled', 'true');
    await user.click(screen.getByRole('button', { name: w.act.accept }));
    expect(calls.map((c) => c.verb).filter((v) => /transfer|status|stocktake|adjust$|accept/.test(v))).toEqual([]);
  });
});

describe('counting', () => {
  const line = (id: string, lotId: string, bookQty: number, over: Input = {}) => ({ id, itemId: 'it_1', locationId: 'loc_a', lotId, serialId: null, bookQty, countedQty: null, varianceQty: null, status: 'pending', ...over });
  const session = [line('c1', 'lot_1', 65), line('c2', 'lot_2', 18)];
  const counting = (updated: Input[], over: Record<string, Answer> = {}): Record<string, Answer> => ({
    ...base(),
    inventory_stocktake_create: ok({ session: { id: 'cc_1' }, lines: session }),
    inventory_stocktake_count: ok({ session: { id: 'cc_1' }, updatedLines: updated }),
    inventory_stocktake_approve_lines: ok(),
    inventory_stocktake_commit: ok(),
    inventory_stocktake_cancel: ok(),
    inventory_stocktake_get: ok({ session: { id: 'cc_1', status: 'open' } }),
    ...over,
  });
  async function count(user: ReturnType<typeof userEvent.setup>, qty: string) {
    await openLot(user, 'A-02 L-2607');
    await user.click(screen.getByRole('button', { name: w.act.count }));
    const field = screen.getByLabelText(fill(w.field.countedLot, { lot: 'L-2607', unit: 'm' }));
    await user.clear(field);
    await user.type(field, qty);
    await user.click(screen.getAllByRole('button', { name: w.act.count }).at(-1)!);
  }
  const same = [{ ...session[0], countedQty: 65, varianceQty: 0, status: 'approved' }, { ...session[1], countedQty: 18, varianceQty: 0, status: 'approved' }];
  const less = [{ ...session[0], countedQty: 63, varianceQty: -2, status: 'review_required' }, { ...session[1], countedQty: 18, varianceQty: 0, status: 'approved' }];

  it('counts every lot at the place and closes the session when nothing differs', async () => {
    const user = userEvent.setup();
    const { sent } = show(counting(same));
    await count(user, '65');
    await screen.findByText(fill(w.done.countedSame, { place: 'A-02' }));
    expect(sent('inventory_stocktake_create')[0]).toMatchObject({ type: 'cycle', locationIds: ['loc_a'], itemIds: ['it_1'] });
    expect(sent('inventory_stocktake_count')[0]!.lines).toEqual([
      { itemId: 'it_1', locationId: 'loc_a', lotId: 'lot_1', countedQty: 65 },
      { itemId: 'it_1', locationId: 'loc_a', lotId: 'lot_2', countedQty: 18 },
    ]);
    expect(sent('inventory_stocktake_approve_lines')).toHaveLength(0);
    expect(sent('inventory_stocktake_commit')).toHaveLength(1);
    expect(sent('inventory_stocktake_cancel')).toHaveLength(0);
  });
  it('stops at a difference: nothing is booked before the person says so', async () => {
    const user = userEvent.setup();
    const { sent } = show(counting(less));
    await count(user, '63');
    expect(await screen.findByText(fill(w.count.diff, { book: '65', counted: '63 m', diff: '\u22122 m' }))).toBeInTheDocument();
    expect(sent('inventory_stocktake_commit')).toHaveLength(0);
    await user.click(screen.getByRole('button', { name: w.act.bookDifference }));
    await screen.findByText(fill(w.done.counted, { place: 'A-02', qty: '\u22122 m' }));
    expect(sent('inventory_stocktake_approve_lines')).toHaveLength(1);
    expect(sent('inventory_stocktake_commit')).toHaveLength(1);
    expect(sent('inventory_stocktake_cancel')).toHaveLength(0);
  });
  it('«Lassen» at the difference cancels the session, so none stays open', async () => {
    const user = userEvent.setup();
    const { sent } = show(counting(less));
    await count(user, '63');
    await screen.findByRole('button', { name: w.act.bookDifference });
    await user.click(screen.getByRole('button', { name: w.act.leave }));
    await waitFor(() => expect(sent('inventory_stocktake_cancel')).toHaveLength(1));
    expect(sent('inventory_stocktake_commit')).toHaveLength(0);
  });
  it('leaving the row while the difference waits cancels it too', async () => {
    const user = userEvent.setup();
    const { sent } = show(counting(less));
    await count(user, '63');
    await screen.findByRole('button', { name: w.act.bookDifference });
    await user.click(door(w.figure.free));
    await waitFor(() => expect(sent('inventory_stocktake_cancel')).toHaveLength(1));
  });
  it('leaving while the session is still being made closes it as soon as it has a number', async () => {
    const user = userEvent.setup();
    let release: (r: RestResponse) => void = () => undefined;
    const { sent } = show(counting(same, { inventory_stocktake_create: () => new Promise((r) => (release = r)) }));
    await count(user, '65');
    await user.click(door(w.figure.free));
    release(ok({ session: { id: 'cc_1' }, lines: session }));
    await waitFor(() => expect(sent('inventory_stocktake_cancel')).toEqual([expect.objectContaining({ sessionId: 'cc_1' })]));
    expect(sent('inventory_stocktake_count')).toHaveLength(0);
  });
  it.each(['inventory_stocktake_count', 'inventory_stocktake_commit'])('when %s is refused the session is cancelled', async (verb) => {
    const user = userEvent.setup();
    const { sent } = show(counting(same, { [verb]: no('store_busy'), inventory_stocktake_get: ok({ session: { id: 'cc_1', status: 'review' } }) }));
    await count(user, '65');
    await waitFor(() => expect(sent('inventory_stocktake_cancel')).toHaveLength(1));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
  });
  it('a refusal whose session does not close says that it still stands open, and one that was booked after all says that', async () => {
    // LOADING-PROOF-EXEMPT: the role="status" here is the line that says how an act ended, not a skeleton; the act it follows was asked first.
    const user = userEvent.setup();
    const first = show(counting(same, { inventory_stocktake_count: no('store_busy'), inventory_stocktake_cancel: no('transport_error') }));
    await count(user, '65');
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain(w.count.leftOpen));
    first.view.unmount();
    show(counting(same, { inventory_stocktake_commit: no('store_busy'), inventory_stocktake_cancel: no('already_committed') }));
    await count(user, '65');
    await screen.findByText(fill(w.done.countedSame, { place: 'A-02' }));
    expect(screen.queryByRole('alert')).toBeNull();
  });
  it('a first session that cannot be closed when other numbers are counted is said, beside what was counted', async () => {
    // LOADING-PROOF-EXEMPT: the role="status" here is the line that says how an act ended, not a skeleton; the act it follows was asked first.
    const user = userEvent.setup();
    const made: string[] = [];
    let lost = 0;
    show(
      counting(same, {
        inventory_stocktake_create: (input) => {
          const key = String(input.idempotencyKey);
          if (!made.includes(key)) made.push(key);
          return made.length === 1 && ++lost <= 2 ? no('transport_error') : ok({ session: { id: `cc_${made.indexOf(key) + 1}` }, lines: session });
        },
        inventory_stocktake_cancel: no('transport_error'),
      }),
    );
    await count(user, '65');
    await screen.findByRole('alert');
    const field = screen.getByLabelText(fill(w.field.countedLot, { lot: 'L-2607', unit: 'm' }));
    await user.clear(field);
    await user.type(field, '64');
    await user.click(screen.getAllByRole('button', { name: w.act.count }).at(-1)!);
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain(w.count.leftOpen));
    const close = screen.getByRole('button', { name: /^Schliessen/ });
    await waitFor(() => expect(close).toBeEnabled());
    await wait(500);
    await user.click(close);
    await screen.findByText(fill(w.done.countedSame, { place: 'A-02' }));
  });
  it('goods that came since the page was read are not guessed: the count is cancelled and asked again under a new key', async () => {
    const user = userEvent.setup();
    const { sent } = show(counting(same, { inventory_stocktake_create: ok({ session: { id: 'cc_1' }, lines: [...session, line('c3', 'lot_7', 4)] }) }));
    await count(user, '65');
    expect(await screen.findByText(w.errors.count_changed)).toBeInTheDocument();
    expect(sent('inventory_stocktake_count')).toHaveLength(0);
    expect(sent('inventory_stocktake_cancel')).toHaveLength(1);
    await user.click(screen.getAllByRole('button', { name: w.act.count }).at(-1)!);
    await waitFor(() => expect(sent('inventory_stocktake_create')).toHaveLength(2));
    const [a, b] = sent('inventory_stocktake_create');
    expect(a!.idempotencyKey).not.toBe(b!.idempotencyKey);
  });
  it('goods that came since are read in, so the same place can be counted after all', async () => {
    const user = userEvent.setup();
    const extra = { lotId: 'lot_7', lotNumber: 'L-2620', locationId: 'loc_a', expiryDate: null, status: 'open', qty: 4 };
    const answers = counting([...same, { ...line('c3', 'lot_7', 4), countedQty: 4, varianceQty: 0, status: 'approved' }], { inventory_stocktake_create: ok({ session: { id: 'cc_1' }, lines: [...session, line('c3', 'lot_7', 4)] }) });
    const { sent } = show(answers);
    await openLot(user, 'A-02 L-2607');
    await user.click(screen.getByRole('button', { name: w.act.count }));
    answers.inventory_on_hand_by_lot = ok({ rows: [...LOTS, extra] });
    answers.item_stock = ok({ ...STOCK_BODY, figures: (STOCK_BODY.figures as Input[]).map((f) => (f.key === 'on_hand' ? { ...f, qty: 119, parts: [{ locationId: 'loc_a', name: 'A-02', warehouseId: 'wh_w', onHand: 87, blocked: 18, usable: 69 }, (f.parts as Input[])[1]] } : f)) });
    await user.click(screen.getAllByRole('button', { name: w.act.count }).at(-1)!);
    expect(await screen.findByText(w.errors.count_changed)).toBeInTheDocument();
    // The new lot has its own field, empty: nobody counted it yet.
    const field = await screen.findByLabelText(fill(w.field.countedLot, { lot: 'L-2620', unit: 'm' }));
    expect(field).toHaveValue('');
    expect(screen.getAllByRole('button', { name: w.act.count }).at(-1)).toBeDisabled();
    await user.type(field, '4');
    await user.click(screen.getAllByRole('button', { name: w.act.count }).at(-1)!);
    await screen.findByText(fill(w.done.countedSame, { place: 'A-02' }));
    expect((sent('inventory_stocktake_count')[0]!.lines as Input[]).map((l) => [l.lotId, l.countedQty])).toEqual([['lot_1', 65], ['lot_2', 18], ['lot_7', 4]]);
  });
  it('a lot that left since is a change too: fewer lines are not counted as if nothing happened', async () => {
    const user = userEvent.setup();
    const { sent } = show(counting(same, { inventory_stocktake_create: ok({ session: { id: 'cc_1' }, lines: [session[0]!] }) }));
    await count(user, '65');
    expect(await screen.findByText(w.errors.count_changed)).toBeInTheDocument();
    expect(sent('inventory_stocktake_count')).toHaveLength(0);
  });
  it('left after the answer to its making was lost, the session is found again and closed', async () => {
    const user = userEvent.setup();
    let tries = 0;
    const { sent } = show(counting(same, { inventory_stocktake_create: () => (++tries <= 2 ? no('transport_error') : ok({ session: { id: 'cc_1' }, lines: session })) }));
    await count(user, '65');
    await screen.findByRole('alert');
    await user.click(screen.getByRole('button', { name: w.act.leave }));
    await waitFor(() => expect(sent('inventory_stocktake_cancel')).toEqual([expect.objectContaining({ sessionId: 'cc_1' })]));
    const asked = sent('inventory_stocktake_create');
    expect(asked).toHaveLength(3);
    expect(new Set(asked.map((x) => x.idempotencyKey)).size).toBe(1);
  });
  it('other numbers after a lost answer close the first session before they open their own', async () => {
    const user = userEvent.setup();
    const made: string[] = [];
    let lostTwice = 0;
    const { calls } = show(
      counting(same, {
        inventory_stocktake_create: (input) => {
          const key = String(input.idempotencyKey);
          if (!made.includes(key)) made.push(key);
          return made.length === 1 && ++lostTwice <= 2 ? no('transport_error') : ok({ session: { id: `cc_${made.indexOf(key) + 1}` }, lines: session });
        },
      }),
    );
    await count(user, '65');
    await screen.findByRole('alert');
    const field = screen.getByLabelText(fill(w.field.countedLot, { lot: 'L-2607', unit: 'm' }));
    await user.clear(field);
    await user.type(field, '64');
    await user.click(screen.getAllByRole('button', { name: w.act.count }).at(-1)!);
    await screen.findByText(fill(w.done.countedSame, { place: 'A-02' }));
    const log = calls.filter((c) => /stocktake_(cancel|count|commit)/.test(c.verb)).map((c) => `${c.verb.replace('inventory_stocktake_', '')} ${String(c.input.sessionId)}`);
    expect(log).toEqual(['cancel cc_1', 'count cc_2', 'commit cc_2']);
  });
  it('a lot whose quantity changed since the page was read is a change too', async () => {
    const user = userEvent.setup();
    const { sent } = show(counting(same, { inventory_stocktake_create: ok({ session: { id: 'cc_1' }, lines: [session[0], { ...session[1], bookQty: 16 }] }) }));
    await count(user, '65');
    expect(await screen.findByText(w.errors.count_changed)).toBeInTheDocument();
    expect(sent('inventory_stocktake_count')).toHaveLength(0);
    expect(sent('inventory_stocktake_cancel')).toHaveLength(1);
  });
  it('at a difference the focus stands on the difference, not on the button that books it', async () => {
    const user = userEvent.setup();
    show(counting(less));
    await count(user, '63');
    const go = await screen.findByRole('button', { name: w.act.bookDifference });
    await waitFor(() => expect(go.closest('form')!.querySelector('dl')).toHaveFocus());
  });
  it('a count the engine refuses names what is booked for later of that lot', async () => {
    const user = userEvent.setup();
    const ahead: Input[] = [move({ id: 'mv_9', movementType: 'issue', qty: -60, effectiveDate: '2099-01-01', locationId: 'loc_a', lotId: 'lot_1' }), move({ id: 'mv_8', qty: 90, effectiveDate: '2099-01-01', locationId: 'loc_a', lotId: 'lot_2' })];
    show(
      counting(less, {
        inventory_on_hand_by_lot: ok({ rows: LOTS.map((l) => (l.locationId !== 'loc_a' ? l : l.lotId === 'lot_1' ? { ...l, qty: 5 } : l.lotId === 'lot_2' ? { ...l, qty: 108 } : l)) }),
        inventory_movement_list: (input) => (input.fromDate === undefined ? ok({ items: [], total: 0 }) : ok({ items: ahead, total: 2 })),
        inventory_stocktake_commit: no('insufficient_stock', { available: 5, lotId: 'lot_1' }),
      }),
    );
    await count(user, '63');
    await user.click(await screen.findByRole('button', { name: w.act.bookDifference }));
    expect(await screen.findByText(fill(w.errors.booked_later, { n: '5' }))).toBeInTheDocument();
  });
  it('left while the answer to its making gets lost, the session is still found and closed', async () => {
    const user = userEvent.setup();
    let tries = 0;
    let release: () => void = () => undefined;
    const { sent } = show(counting(same, { inventory_stocktake_create: () => (++tries === 2 ? new Promise((r) => (release = () => r(no('transport_error')))) : tries === 1 ? no('transport_error') : ok({ session: { id: 'cc_1' }, lines: session })) }));
    await count(user, '65');
    await waitFor(() => expect(tries).toBe(2));
    await user.click(door(w.figure.free));
    release();
    await waitFor(() => expect(sent('inventory_stocktake_cancel').at(-1)).toMatchObject({ sessionId: 'cc_1' }));
    expect(sent('inventory_stocktake_commit')).toHaveLength(0);
  });
  it('a refused approval books nothing', async () => {
    const user = userEvent.setup();
    const { sent } = show(counting(less, { inventory_stocktake_approve_lines: no('person_only') }));
    await count(user, '63');
    await user.click(await screen.findByRole('button', { name: w.act.bookDifference }));
    expect(await screen.findByText(w.errors.person_only)).toBeInTheDocument();
    expect(sent('inventory_stocktake_commit')).toHaveLength(0);
  });
  it('left while the numbers are on their way, nothing is booked', async () => {
    const user = userEvent.setup();
    let release: (r: RestResponse) => void = () => undefined;
    const { sent } = show(counting(same, { inventory_stocktake_count: () => new Promise((r) => (release = r)) }));
    await count(user, '65');
    await waitFor(() => expect(sent('inventory_stocktake_count')).toHaveLength(1));
    await user.click(door(w.figure.free));
    release(ok({ session: { id: 'cc_1' }, updatedLines: same }));
    await waitFor(() => expect(sent('inventory_stocktake_cancel')).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 30));
    expect(sent('inventory_stocktake_commit')).toHaveLength(0);
  });
  const notBooked = `A-02 L-2607, ${w.act.count}: ${w.count.notBooked}`;
  it('a difference left waiting is cancelled and said; «Lassen» says nothing', async () => {
    // LOADING-PROOF-EXEMPT: the role="status" here is the line that says how an act ended, not a skeleton; the act it follows was asked first.
    const user = userEvent.setup();
    const { sent } = show(counting(less));
    await count(user, '63');
    await screen.findByRole('button', { name: w.act.bookDifference });
    await user.click(screen.getByRole('button', { name: w.act.leave }));
    await waitFor(() => expect(sent('inventory_stocktake_cancel')).toHaveLength(1));
    await waitFor(() => expect(screen.getByRole('button', { name: w.act.correct })).toBeEnabled());
    expect(screen.queryByRole('status')).toBeNull();
    await user.click(screen.getByRole('button', { name: w.act.count }));
    await user.click(screen.getAllByRole('button', { name: w.act.count }).at(-1)!);
    await screen.findByRole('button', { name: w.act.bookDifference });
    await user.click(door(w.figure.free));
    expect(await screen.findByRole('status')).toHaveTextContent(notBooked);
    expect(sent('inventory_stocktake_cancel')).toHaveLength(2);
  });
  it('left while a way back is written, the count is cancelled behind it, and both are said', async () => {
    // LOADING-PROOF-EXEMPT: the role="status" here is the line that says how an act ended, not a skeleton; the act it follows was asked first.
    const user = userEvent.setup();
    let release: (r: RestResponse) => void = () => undefined;
    const { sent } = show(counting(less, { lot_set_status: (input) => (input.status === 'held' ? ok() : new Promise((r) => (release = r))) }));
    await openLot(user, 'A-02 L-2607');
    await user.click(screen.getByRole('button', { name: w.act.block }));
    const undo = await screen.findByRole('button', { name: w.undo });
    await user.click(screen.getByRole('button', { name: w.act.count }));
    await user.click(screen.getAllByRole('button', { name: w.act.count }).at(-1)!);
    await screen.findByRole('button', { name: w.act.bookDifference });
    await user.click(undo);
    await user.click(door(w.figure.free));
    expect(sent('inventory_stocktake_cancel')).toHaveLength(0);
    release(no('lot_archived'));
    await waitFor(() => expect(sent('inventory_stocktake_cancel')).toHaveLength(1));
    expect(screen.getByRole('status')).toHaveTextContent(w.errors.lot_archived);
    await waitFor(() => expect(door(w.figure.blocked)).toBeInTheDocument());
    await user.click(within(screen.getByRole('status')).getByRole('button', { name: new RegExp(`^${w.close}`) }));
    expect(await screen.findByRole('status')).toHaveTextContent(notBooked);
  });
  it('left while the page reads after the first look at the difference: cancelled once, and said', async () => {
    // LOADING-PROOF-EXEMPT: the role="status" here is the line that says how an act ended, not a skeleton; the act it follows was asked first.
    const user = userEvent.setup();
    const answers = counting(less);
    const { sent } = show(answers);
    await figure('on_hand');
    let read: (r: RestResponse) => void = () => undefined;
    answers.inventory_stocktake_count = () => {
      answers.item_stock = () => new Promise((r) => (read = r));
      return ok({ session: { id: 'cc_1' }, updatedLines: less });
    };
    await count(user, '63');
    await waitFor(() => expect(sent('item_stock').length).toBeGreaterThan(1));
    await user.click(door(w.figure.free));
    answers.item_stock = ok(STOCK_BODY);
    read(ok(STOCK_BODY));
    expect(await screen.findByRole('status')).toHaveTextContent(notBooked);
    expect(sent('inventory_stocktake_cancel')).toHaveLength(1);
  });
  it('a booking without an answer that cannot be looked up is open, never «not booked», and nothing is cancelled', async () => {
    const user = userEvent.setup();
    const { sent } = show(counting(same, { inventory_stocktake_commit: no('transport_error'), inventory_stocktake_get: no('transport_error') }));
    await count(user, '65');
    expect(await screen.findByRole('alert')).toHaveTextContent(w.errors.count_open);
    await user.click(door(w.figure.free));
    await new Promise((r) => setTimeout(r, 30));
    expect(sent('inventory_stocktake_cancel')).toHaveLength(0);
    expect(document.body.textContent).not.toContain(w.count.notBooked);
  });
  it('a cancel that comes too late says that the count is booked; one that is refused says that it stands open', async () => {
    // LOADING-PROOF-EXEMPT: the role="status" here is the line that says how an act ended, not a skeleton; the act it follows was asked first.
    const user = userEvent.setup();
    const answers = counting(less, { inventory_stocktake_cancel: no('already_committed') });
    show(answers);
    await count(user, '63');
    await screen.findByRole('button', { name: w.act.bookDifference });
    await user.click(door(w.figure.free));
    expect(await screen.findByRole('status')).toHaveTextContent(fill(w.done.counted, { place: 'A-02', qty: '\u22122 m' }));
    answers.inventory_stocktake_cancel = no('store_busy');
    await user.click(door(w.figure.on_hand));
    await count(user, '63');
    await screen.findByRole('button', { name: w.act.bookDifference });
    await user.click(door(w.figure.free));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(`A-02 L-2607, ${w.act.count}: ${w.count.leftOpen}`));
  });
  it('an answer that got lost after the booking reads as booked, not as failed', async () => {
    const user = userEvent.setup();
    const { sent } = show(counting(same, { inventory_stocktake_commit: no('transport_error'), inventory_stocktake_get: ok({ session: { id: 'cc_1', status: 'committed' } }) }));
    await count(user, '65');
    await screen.findByText(fill(w.done.countedSame, { place: 'A-02' }));
    expect(sent('inventory_stocktake_cancel')).toHaveLength(0);
  });
});

describe('when an answer is lost, or the shelf moved on', () => {
  async function correctTo(user: ReturnType<typeof userEvent.setup>, qty: string) {
    await openLot(user, 'A-02 L-2607');
    await user.click(screen.getByRole('button', { name: w.act.correct }));
    await waitFor(() => expect(screen.getByRole('combobox')).toHaveTextContent('Zähldifferenz'));
    const stock = screen.getByLabelText(fill(w.field.newStock, { unit: 'm' }));
    await user.clear(stock);
    await user.type(stock, qty);
    await user.click(screen.getByRole('button', { name: w.act.book }));
  }
  /** The book as it is once lot L-2607 at A-02 holds `qty`. */
  const holding = (qty: number): Record<string, Answer> => ({
    inventory_on_hand_by_lot: ok({ rows: LOTS.map((l) => (l.lotId === 'lot_1' && l.locationId === 'loc_a' ? { ...l, qty } : l)) }),
    item_stock: ok({ ...STOCK_BODY, figures: (STOCK_BODY.figures as Input[]).map((f) => (f.key === 'on_hand' ? { ...f, qty: 50 + qty, parts: [{ locationId: 'loc_a', name: 'A-02', warehouseId: 'wh_w', onHand: 18 + qty, blocked: 18, usable: qty }, (f.parts as Input[])[1]] } : f)) }),
  });

  /** A book that keeps what it is told, with answers that can get lost on the way there (`dropped`) or back (`lost`). */
  const ledger = (answers: Record<string, Answer>, verb: 'inventory_transfer' | 'inventory_adjust', left: number, ...fate: ('lost' | 'dropped')[]) => {
    const held = new Set<string>();
    answers[verb] = (input) => {
      const key = String(input.idempotencyKey);
      const now = fate.shift();
      if (now === 'dropped') return no('transport_error');
      held.add(verb === 'inventory_adjust' ? `adj:${key}` : key);
      Object.assign(answers, holding(left));
      return now === 'lost' ? no('transport_error') : ok({ adjustment: { id: 'adj_1' } });
    };
    answers.inventory_movement_list = (input) =>
      input.fromDate === undefined ? ok({ items: [], total: 0 }) : ok({ items: input.fromDate === '2026-12-23' ? [...held].map((k) => move({ id: k, idempotencyKey: k, effectiveDate: '2026-12-23' })) : [], total: held.size });
    return held;
  };
  async function moveSome(user: ReturnType<typeof userEvent.setup>, qty: string) {
    await openLot(user, 'A-02 L-2607');
    await user.click(screen.getByRole('button', { name: w.act.move }));
    const field = screen.getByLabelText(fill(w.field.qty, { unit: 'm' }));
    await user.clear(field);
    await user.type(field, qty);
    await user.click(screen.getAllByRole('button', { name: w.act.move }).at(-1)!);
  }
  beforeEach(() => vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-23T09:00:00Z') }));
  afterEach(() => vi.useRealTimers());

  it('a correction that was booked though its answer got lost ends as booked, once, with its way back', async () => {
    const user = userEvent.setup();
    const answers = base();
    const held = ledger(answers, 'inventory_adjust', 60, 'lost');
    const { sent } = show(answers);
    await correctTo(user, '60');
    const note = await screen.findByText(fill(w.done.corrected, { place: 'A-02', qty: '\u22125 m' }));
    expect(within(note.parentElement!).getByRole('button', { name: w.undo })).toBeInTheDocument();
    expect(held.size).toBe(1);
    const [a, b] = sent('inventory_adjust');
    expect(b).toEqual(a);
    expect(screen.queryByRole('alert')).toBeNull();
  });
  it('a move that was booked though its answer got lost ends as booked, and is not offered again', async () => {
    const user = userEvent.setup();
    const answers = base();
    const held = ledger(answers, 'inventory_transfer', 61, 'lost');
    show(answers);
    await moveSome(user, '4');
    await screen.findByText(fill(w.done.moved, { qty: '4 m', to: 'Chur · C-01' }));
    expect(held.size).toBe(1);
    expect(screen.queryByLabelText(fill(w.field.qty, { unit: 'm' }))).toBeNull();
  });
  it('looks for the booking past the first page of the ledger, so a busy day hides none', async () => {
    // LOADING-PROOF-EXEMPT: the role="status" here is the line that says how an act ended, not a skeleton; the act it follows was asked first.
    const user = userEvent.setup();
    const answers = base();
    const held = ledger(answers, 'inventory_adjust', 60, 'lost');
    const list = answers.inventory_movement_list as (input: Input) => RestResponse;
    const crowd = Array.from({ length: 500 }, (_, i) => move({ id: `x${i}`, idempotencyKey: `x${i}`, effectiveDate: '2026-12-23' }));
    answers.inventory_movement_list = (input) => (input.fromDate === '2026-12-23' && input.offset === 0 ? ok({ items: crowd, total: 501 }) : list(input));
    show(answers);
    await correctTo(user, '60');
    await screen.findByText(fill(w.done.corrected, { place: 'A-02', qty: '\u22125 m' }));
    expect(held.size).toBe(1);
    expect(screen.queryByRole('alert')).toBeNull();
  });
  it('a request that never arrived says that nothing was booked, and the next click books it', async () => {
    const user = userEvent.setup();
    const answers = base();
    const held = ledger(answers, 'inventory_transfer', 61, 'dropped');
    const { sent } = show(answers);
    await moveSome(user, '4');
    expect(await screen.findByText(w.errors.not_booked)).toBeInTheDocument();
    expect(held.size).toBe(0);
    await user.click(screen.getAllByRole('button', { name: w.act.move }).at(-1)!);
    await screen.findByText(fill(w.done.moved, { qty: '4 m', to: 'Chur · C-01' }));
    expect(held.size).toBe(1);
    expect(new Set(sent('inventory_transfer').map((x) => x.idempotencyKey)).size).toBe(1);
  });
  it('a correction that never arrived is not sent again against another shelf', async () => {
    const user = userEvent.setup();
    const answers = base();
    const held = ledger(answers, 'inventory_adjust', 60, 'dropped');
    const { sent } = show(answers);
    await correctTo(user, '60');
    await screen.findByText(w.errors.not_booked);
    Object.assign(answers, holding(55));
    await user.click(screen.getByRole('button', { name: w.act.book }));
    expect(await screen.findByText(fill(w.errors.stock_changed, { n: '55' }))).toBeInTheDocument();
    expect(sent('inventory_adjust')).toHaveLength(1);
    expect(held.size).toBe(0);
  });
  it('while the ledger cannot say, nothing new goes out: the next click settles the first try, whatever stands in the form by then', async () => {
    const user = userEvent.setup();
    const answers = base();
    const held = ledger(answers, 'inventory_transfer', 61, 'lost');
    const readable = answers.inventory_movement_list as (i: Input) => RestResponse;
    let mute = false;
    answers.inventory_movement_list = (input) => (mute && input.fromDate === '2026-12-23' ? no('transport_error') : readable(input));
    const { sent } = show(answers);
    await figure('on_hand');
    mute = true;
    await moveSome(user, '4');
    expect(await screen.findByText(w.errors.unsure)).toBeInTheDocument();
    mute = false;
    const field = screen.getByLabelText(fill(w.field.qty, { unit: 'm' }));
    await user.clear(field);
    await user.type(field, '7');
    await user.click(screen.getAllByRole('button', { name: w.act.move }).at(-1)!);
    await screen.findByText(fill(w.done.moved, { qty: '4 m', to: 'Chur · C-01' }));
    expect(held.size).toBe(1);
    expect(sent('inventory_transfer').every((x) => x.qty === 4)).toBe(true);
  });
  it('without an answer the figures are read again at once, and leaving the form asks nothing more', async () => {
    const user = userEvent.setup();
    const answers = base();
    const held = ledger(answers, 'inventory_transfer', 61, 'lost');
    const readable = answers.inventory_movement_list as (i: Input) => RestResponse;
    let mute = false;
    answers.inventory_movement_list = (input) => (mute && input.fromDate === '2026-12-23' ? no('transport_error') : readable(input));
    const { sent } = show(answers);
    await figure('on_hand');
    mute = true;
    await moveSome(user, '4');
    await screen.findByText(w.errors.unsure);
    expect((await screen.findAllByText('61 m')).length).toBeGreaterThan(0);
    const before = sent('item_stock').length;
    await user.click(screen.getByRole('button', { name: w.act.leave }));
    expect(sent('item_stock').length).toBe(before);
    expect(held.size).toBe(1);
  });
  it('a page older than the shelf moves nothing', async () => {
    const user = userEvent.setup();
    const answers: Record<string, Answer> = { ...base(), inventory_transfer: ok() };
    const { sent } = show(answers);
    await openLot(user, 'A-02 L-2607');
    await user.click(screen.getByRole('button', { name: w.act.move }));
    Object.assign(answers, holding(61));
    await user.click(screen.getAllByRole('button', { name: w.act.move }).at(-1)!);
    expect(await screen.findByText(fill(w.errors.stock_changed, { n: '61' }))).toBeInTheDocument();
    expect(sent('inventory_transfer')).toHaveLength(0);
  });
  it('a refusal gives the focus back to its form', async () => {
    const user = userEvent.setup();
    show({ ...base(), inventory_transfer: no('insufficient_stock', { available: 40 }) });
    await moveSome(user, '65');
    await screen.findByText(fill(w.errors.only_available, { n: '40' }));
    await waitFor(() => expect(screen.getAllByRole('button', { name: w.act.move }).at(-1)).toHaveFocus());
  });
  it('when everything moved away the card takes the focus, because the row is gone', async () => {
    const user = userEvent.setup();
    const answers = base();
    ledger(answers, 'inventory_transfer', 0);
    show(answers);
    await moveSome(user, '65');
    await screen.findByText(fill(w.done.moved, { qty: '65 m', to: 'Chur · C-01' }));
    await waitFor(() => expect(screen.getByRole('region', { name: w.figure.on_hand })).toHaveFocus());
  });
  it('blocking a lot without an answer asks once more, then reads the page and says so', async () => {
    const user = userEvent.setup();
    const { sent } = show({ ...base(), lot_set_status: no('transport_error') });
    await openLot(user, 'A-02 L-2607');
    await user.click(screen.getByRole('button', { name: w.act.block }));
    expect(await screen.findByText(w.errors.read_again)).toBeInTheDocument();
    expect(sent('lot_set_status')).toHaveLength(2);
    expect(sent('lot_set_status')[1]).toEqual(sent('lot_set_status')[0]);
    expect(sent('item_stock')).toHaveLength(2);
  });
  it('booking in names what waits there now, in the item\'s unit and not in the receipt\'s', async () => {
    const user = userEvent.setup();
    const answers: Record<string, Answer> = {
      ...base(),
      goods_receipt_get: ok({ goodsReceipt: { id: 'gr_1', lines: [{ id: 'l1', itemId: 'it_1', lotId: 'lot_3', locationId: 'loc_a', inspectionStatus: 'pending', qty: 2 }] } }),
      goods_receipt_accept_lines: ok(),
    };
    show(answers);
    await figure('inbound');
    await user.click(door(w.figure.inbound));
    answers.item_stock = ok({ ...STOCK_BODY, figures: (STOCK_BODY.figures as Input[]).map((f) => (f.key === 'in_inspection' ? { ...f, qty: 50, parts: (f.parts as Input[]).map((x) => ({ ...x, qty: 50 })) } : f)) });
    await user.click(await screen.findByRole('button', { name: w.act.accept }));
    expect(await screen.findByText(new RegExp('^50 m '))).toBeInTheDocument();
  });
  it('a stock that cannot be read again is not corrected', async () => {
    const user = userEvent.setup();
    const answers: Record<string, Answer> = { ...base(), inventory_adjust: ok() };
    const { sent } = show(answers);
    await figure('on_hand');
    await openLot(user, 'A-02 L-2607');
    await user.click(screen.getByRole('button', { name: w.act.correct }));
    answers.item_stock = no('store_busy', { retryable: true });
    await waitFor(() => expect(screen.getByRole('combobox')).toHaveTextContent('Zähldifferenz'));
    const stock = screen.getByLabelText(fill(w.field.newStock, { unit: 'm' }));
    await user.clear(stock);
    await user.type(stock, '60');
    await user.click(screen.getByRole('button', { name: w.act.book }));
    expect(await screen.findByText(w.errors.not_read)).toBeInTheDocument();
    expect(sent('inventory_adjust')).toHaveLength(0);
  });
  it('goods that are gone altogether are said, though their row is gone with them', async () => {
    const user = userEvent.setup();
    const answers: Record<string, Answer> = { ...base(), inventory_adjust: ok() };
    const { sent } = show(answers);
    await openLot(user, 'A-02 L-2607');
    await user.click(screen.getByRole('button', { name: w.act.correct }));
    await waitFor(() => expect(screen.getByRole('combobox')).toHaveTextContent('Zähldifferenz'));
    const stock = screen.getByLabelText(fill(w.field.newStock, { unit: 'm' }));
    await user.clear(stock);
    await user.type(stock, '60');
    Object.assign(answers, holding(0));
    await user.click(screen.getByRole('button', { name: w.act.book }));
    expect(await screen.findByText(fill(w.errors.gone, { place: 'A-02' }))).toBeInTheDocument();
    expect(sent('inventory_adjust')).toHaveLength(0);
    await waitFor(() => expect(document.body).not.toHaveFocus());
  });
  it('a refusal names what is already booked for later, not a second figure for today', async () => {
    const user = userEvent.setup();
    const ahead: Input[] = [move({ id: 'mv_9', movementType: 'issue', qty: -60, effectiveDate: '2099-01-01', locationId: 'loc_a', lotId: 'lot_1' })];
    show({
      ...base(),
      // The lots answer for the end of time, so the later movement is in them already.
      inventory_on_hand_by_lot: ok({ rows: LOTS.map((l) => (l.lotId === 'lot_1' && l.locationId === 'loc_a' ? { ...l, qty: 5 } : l)) }),
      inventory_movement_list: (input) => (input.fromDate === undefined ? ok({ items: [], total: 0 }) : ok({ items: ahead, total: 1 })),
      inventory_transfer: no('insufficient_stock', { available: 5 }),
    });
    await openLot(user, 'A-02 L-2607');
    await user.click(screen.getByRole('button', { name: w.act.move }));
    const qty = screen.getByLabelText(fill(w.field.qty, { unit: 'm' }));
    expect(qty).toHaveValue('65');
    await user.click(screen.getAllByRole('button', { name: w.act.move }).at(-1)!);
    expect(await screen.findByText(fill(w.errors.booked_later, { n: '5' }))).toBeInTheDocument();
  });
  it('goods accepted elsewhere are read again, and the button goes', async () => {
    const user = userEvent.setup();
    const answers: Record<string, Answer> = { ...base(), goods_receipt_get: ok({ goodsReceipt: { id: 'gr_1', lines: [{ id: 'l1', itemId: 'it_1', lotId: 'lot_3', locationId: 'loc_a', inspectionStatus: 'accepted' }] } }) };
    const { sent } = show(answers);
    await figure('inbound');
    await user.click(door(w.figure.inbound));
    answers.item_stock = ok({ ...STOCK_BODY, figures: (STOCK_BODY.figures as Input[]).map((f) => (f.key === 'in_inspection' ? { ...f, qty: 0, parts: [] } : f)) });
    await user.click(await screen.findByRole('button', { name: w.act.accept }));
    expect(await screen.findByText(w.errors.inspection_gone)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: w.act.accept })).toBeNull();
    expect(sent('goods_receipt_accept_lines')).toHaveLength(0);
    await waitFor(() => expect(document.body).not.toHaveFocus());
  });
});

describe('what is booked for a later day', () => {
  const ahead = (n: number, over: Input = {}): Input[] => Array.from({ length: n }, (_, i) => move({ id: `mv_a${i}`, qty: -1, locationId: 'loc_a', lotId: 'lot_1', ...over }));
  it('is asked from tomorrow on, every page of it, and taken off the lots again', async () => {
    const { sent } = show({
      ...base(),
      inventory_on_hand_by_lot: (input) => ok({ rows: input.includeZero === true ? LOTS.map((l) => (l.lotId === 'lot_1' && l.locationId === 'loc_a' ? { ...l, qty: 65 - 510 } : l)) : [] }),
      inventory_movement_list: (input) => (input.fromDate === undefined ? ok({ items: [], total: 0 }) : ok({ items: input.offset === 0 ? ahead(500) : ahead(10), total: 510 })),
    });
    const bins = await screen.findByRole('table', { name: fill(w.binsOf, { site: 'Winterthur' }) });
    expect(within(bins).getByText('L-2607').closest('tr')!.textContent).toContain('65 m');
    const asked = sent('inventory_movement_list').filter((i) => i.fromDate !== undefined);
    expect(asked.map((i) => i.offset)).toEqual([0, 500]);
    const now = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Zurich' }).format(new Date());
    expect(String(asked[0]!.fromDate) > now).toBe(true);
  });
  it('pieces stand where they are today, not where they will go', async () => {
    show({
      ...base(),
      inventory_on_hand_by_lot: ok({ rows: [] }),
      item_stock: ok({ ...STOCK_BODY, figures: [{ key: 'on_hand', kind: 'actual', qty: 1, parts: [{ locationId: 'loc_a', name: 'A-02', warehouseId: 'wh_w', onHand: 1, blocked: 0, usable: 1 }] }] }),
      serial_list: ok({ serials: [{ id: 'sn_1', number: 'SN-77', currentLocationId: null, status: 'issued', lotId: null }] }),
      inventory_movement_list: (input) => (input.fromDate === undefined ? ok({ items: [], total: 0 }) : ok({ items: [move({ qty: -1, movementType: 'issue', locationId: 'loc_a', lotId: null, serialId: 'sn_1' })], total: 1 })),
    });
    const bins = await screen.findByRole('table', { name: fill(w.binsOf, { site: 'Winterthur' }) });
    expect(within(bins).getByText('SN-77')).toBeInTheDocument();
  });
  it('when it cannot be read, nothing half is shown', async () => {
    show({ ...base(), inventory_movement_list: (input) => (input.fromDate === undefined ? ok({ items: [], total: 0 }) : no('store_busy')) });
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: w.line })).toBeNull();
  });
});

describe('a single piece', () => {
  const piece = (): Record<string, Answer> => ({
    ...base(),
    inventory_on_hand_by_lot: ok({ rows: [] }),
    item_stock: ok({ ...STOCK_BODY, figures: [{ key: 'on_hand', kind: 'actual', qty: 1, parts: [{ locationId: 'loc_a', name: 'A-02', warehouseId: 'wh_w', onHand: 1, blocked: 0, usable: 1 }] }] }),
    serial_list: ok({ serials: [{ id: 'sn_1', number: 'SN-77', currentLocationId: 'loc_a', status: 'in_stock', lotId: null }] }),
  });
  it('moves by its number, and is neither counted nor corrected as a quantity', async () => {
    // LOADING-PROOF-EXEMPT: the role="status" here is the line that says how an act ended, not a skeleton; the act it follows was asked first.
    const user = userEvent.setup();
    const { sent } = show({ ...piece(), inventory_transfer: ok() });
    await openLot(user, 'A-02 SN-77');
    expect(screen.queryByRole('button', { name: w.act.correct })).toBeNull();
    expect(screen.queryByRole('button', { name: w.act.count })).toBeNull();
    await user.click(screen.getByRole('button', { name: w.act.move }));
    await user.click(screen.getAllByRole('button', { name: w.act.move }).at(-1)!);
    await waitFor(() => expect(sent('inventory_transfer')).toHaveLength(1));
    expect(sent('inventory_transfer')[0]).toMatchObject({ serialId: 'sn_1', qty: 1 });
    await screen.findByRole('status');
  });
});

describe('when something is missing', () => {
  it('an item without stock says so in one line, without an error', async () => {
    show({ ...base(), item_stock: no('item_not_stockable') });
    expect(await screen.findByText(w.empty.notStocked)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });
  it('one part that cannot be read shows no half sum, and reads again on demand', async () => {
    const user = userEvent.setup();
    const answers: Record<string, Answer> = { ...base(), inventory_on_hand_by_lot: no('store_busy') };
    show(answers);
    const alert = await screen.findByRole('alert');
    expect(screen.queryByRole('group', { name: w.line })).toBeNull();
    answers.inventory_on_hand_by_lot = ok({ rows: LOTS });
    await user.click(within(alert).getByRole('button', { name: /erneut|nochmals/i }));
    expect(await figure('on_hand')).toBeInTheDocument();
  });
  it('without the right to see orders the figure stays and the orders do not', async () => {
    const user = userEvent.setup();
    const figures = (STOCK_BODY.figures as Input[]).map((f) => (f.key === 'reserved' ? { ...f, parts: [], withheld: 'read_sales' } : f));
    const freeOn = STOCK_BODY.freeOn as { days: Input[] };
    show({ ...base(), item_stock: ok({ ...STOCK_BODY, figures, freeOn: { ...freeOn, days: freeOn.days.map(({ events: _e, ...d }) => d) } }) });
    expect((await figure('reserved')).textContent).toBe(`${w.figure.reserved}115 m`);
    await user.click(door(w.figure.reserved));
    expect(screen.queryByText('Muster Bau AG')).toBeNull();
    await user.click(door(w.figure.free));
    expect(screen.queryByRole('table', { name: w.freeByDay })).toBeNull();
  });
  it('an item with nothing anywhere shows zeros and one line', async () => {
    show({ ...base(), item_stock: ok({ itemId: 'it_1', itemName: 'x', unit: 'piece', asOf: '2026-12-23', figures: [], freeOn: { days: [], notCounted: [] } }), inventory_on_hand_by_lot: ok({ rows: [] }) });
    expect((await figure('on_hand')).textContent).toBe(`${w.figure.on_hand}0 Stück`);
    expect(screen.getByText(w.empty.on_hand)).toBeInTheDocument();
  });
});

const roomOf = (width: number) => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(width);
};
describe('a tight tab says what a wide one says', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
  it.each([[w.figure.inbound, ['B-0018', 'Kabelwerk Muster AG', '05.01.2027', 'erwartet', 'L-2612']], [w.figure.moves, ['Winterthur', 'L-2607', '65 m', 'WE-0003', 'Muster Kabel AG']]] as const)('%s at 1200 and at 700', async (name, facts) => {
    for (const width of [1200, 700]) {
      roomOf(width);
      const user = userEvent.setup();
      const { view } = show(base());
      await figure('on_hand');
      await user.click(door(name));
      const card = await screen.findByRole('region', { name });
      await waitFor(() => { for (const f of facts) expect(card.textContent, `${f} at ${width}`).toContain(f); });
      if (width === 700) expect(card.querySelector('.ip-two')).not.toBeNull();
      view.unmount();
    }
  });
});
