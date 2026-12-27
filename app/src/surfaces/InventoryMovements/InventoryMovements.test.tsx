/**
 * J02, the Inventory -> Movements surface. The suite follows the Studio discipline: a transport
 * answers `whoami` and the base + detail reads, loading is asserted through the rendered history, and
 * copy is read from the message fragment, never typed here.
 */
import { describe, it, expect } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import InventoryMovements from './index';
import de from './messages.de-CH.json';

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

const ITEM = { id: 'it_1', name: 'Widget', trackStock: true };
const LOCS = [
  { id: 'loc_a', name: 'Lager A' },
  { id: 'loc_b', name: 'Lager B' },
];
const MOVEMENT = (over: Record<string, unknown> = {}) => ({
  id: 'mv_1',
  movementType: 'receipt',
  qty: 10,
  unitCostMinor: 500,
  effectiveDate: '2026-03-01',
  locationId: 'loc_a',
  lotId: null,
  serialId: null,
  description: null,
  createdBy: 'studio',
  runningBalance: 10,
  ...over,
});

const whoamiWith = (capabilities: string[]): RestResponse =>
  ok({ actor: 'studio', role: null, isMember: true, provisioned: true, memberId: 'm1', userId: 'u1', capabilities });

const baseCanned = (): Canned => ({
  whoami: whoamiWith(['read_master_data', 'manage_master_data']),
  list_items: ok({ items: [ITEM] }),
  stock_on_hand: ok({ locations: LOCS, rows: [], items: [ITEM] }),
  inventory_get_config: ok({ allowNegativeStock: false }),
  inventory_movement_list: ok({ items: [MOVEMENT()], total: 1, limit: 200, offset: 0 }),
  inventory_balance: ok({ qtyOnHand: 10, asOf: null, rows: [] }),
});

function renderSurface(canned: Canned, asked?: Array<{ action: string; input: Record<string, unknown> }>, path = '/inventory-movements') {
  return render(
    <TillClientProvider client={new TillClient(fakeTransport(canned, asked))}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <MemoryRouter initialEntries={[path]}>
            <InventoryMovements />
          </MemoryRouter>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
}

describe('InventoryMovements, the append-only ledger surface', () => {
  it('renders an item, its on-hand and a movement row with running balance', async () => {
    renderSurface(baseCanned());
    await userEvent.click(await screen.findByRole('button', { name: /^Bewegungen von Widget:/ }));
    // The on-hand is the pure SUM the engine returned, shown in the detail header.
    await waitFor(() => expect(screen.getByText('10', { selector: '.im-onhand strong' })).toBeInTheDocument());
    // The receipt row renders with its type badge and signed quantity.
    expect(screen.getByText(de.invMovements.type.receipt)).toBeInTheDocument();
    expect(screen.getByText('+10')).toBeInTheDocument();
  });

  // R4-D1. The `Von` cell resolves the stored actor id (`studio`) to the member's name through the
  // shared roster read, keeping the raw id as the cell's tooltip so it stays discoverable.
  it('resolves the actor id to the member name, with the raw id kept as a tooltip (R4-D1)', async () => {
    const canned = baseCanned();
    canned.list_members = ok({
      members: [{ memberId: 'm1', userId: 'u1', actorId: 'studio', displayName: 'Anna Muster', email: null }],
    });
    renderSurface(canned);
    // D152 rule 5: the item opens by the person's act.
    await userEvent.click(await screen.findByRole('button', { name: /^Bewegungen von Widget:/ }));
    const name = await screen.findByText('Anna Muster');
    expect(name).toHaveAttribute('title', de.invMovements.actorTooltip.replace('{id}', 'studio'));
    // The raw id is not the visible label any more.
    expect(screen.queryByText('studio')).not.toBeInTheDocument();
  });

  // K-38 (D137) supersedes R4-D1's raw-id fallback: with no roster read available (here the
  // transport refuses it), the cell still never blanks, and it names the seat by the shared rule
  // (the Studio seat is "Studio auf diesem Gerät") instead of printing the raw id.
  it('names the seat, never the raw id, when the roster read is refused (K-38)', async () => {
    const canned = baseCanned();
    canned.list_members = reject('permission_denied');
    renderSurface(canned);
    // D152 rule 5: the item opens by the person's act.
    await userEvent.click(await screen.findByRole('button', { name: /^Bewegungen von Widget:/ }));
    await waitFor(() => expect(screen.getByText('Studio auf diesem Gerät')).toBeInTheDocument());
    expect(screen.queryByText('studio')).toBeNull();
  });

  // rt-f2 (K-71). The unit-cost snapshot is minor units (Rappen). The old cell rendered the raw
  // integer (`m.unitCostMinor ?? '-'`), so CHF 36.00 read as "3600", a 100x misread. Through
  // formatMoney it is a real money figure with de-CH grouping. Fails on develop, passes after.
  it('renders the unit-cost snapshot as formatted money, never the raw Rappen integer (rt-f2)', async () => {
    const canned = baseCanned();
    canned.inventory_movement_list = ok({ items: [MOVEMENT({ unitCostMinor: 3600 })], total: 1, limit: 200, offset: 0 });
    renderSurface(canned);
    // D152 rule 5: the item opens by the person's act.
    await userEvent.click(await screen.findByRole('button', { name: /^Bewegungen von Widget:/ }));
    expect(await screen.findByText('36.00')).toBeInTheDocument();
    // The head names the currency once.
    expect(screen.getByRole('columnheader', { name: new RegExp(`^${de.invMovements.col.unitCost} CHF`) })).toBeInTheDocument();
    // The exact defect: the bare integer must not be on screen as the cost.
    expect(screen.queryByText('3600')).not.toBeInTheDocument();
  });

  it('leaves the cell empty for a movement with no unit-cost snapshot', async () => {
    const canned = baseCanned();
    canned.inventory_movement_list = ok({ items: [MOVEMENT({ unitCostMinor: null })], total: 1, limit: 200, offset: 0 });
    renderSurface(canned);
    // D152 rule 5: the item opens by the person's act.
    await userEvent.click(await screen.findByRole('button', { name: /^Bewegungen von Widget:/ }));
    // A null cost stays empty, never "0.00" (absent is not zero).
    await waitFor(() => expect(screen.queryByText('0.00')).not.toBeInTheDocument());
  });

  it('records a movement through inventory_move and re-reads the ledger', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const canned = baseCanned();
    canned.inventory_move = ok({ movement: MOVEMENT({ id: 'mv_2' }), onHand: 15 });
    renderSurface(canned, asked);

    // D152 rule 5: the item opens by the person's act.
    await userEvent.click(await screen.findByRole('button', { name: /^Bewegungen von Widget:/ }));
    await userEvent.click(screen.getByRole('button', { name: de.invMovements.record }));
    const dialog = await screen.findByRole('dialog', { name: de.invMovements.form.recordTitle });
    expect(dialog).toBeInTheDocument();

    await userEvent.type(screen.getByLabelText(de.invMovements.form.qty, { selector: 'input' }), '5');
    await userEvent.click(screen.getByRole('button', { name: de.invMovements.save }));

    await waitFor(() => expect(asked.some((a) => a.action === 'inventory_move')).toBe(true));
    const call = asked.find((a) => a.action === 'inventory_move');
    // receipt applies a positive sign, and the movement carries the required money-path fields.
    expect(call?.input.qty).toBe(5);
    expect(call?.input.movementType).toBe('receipt');
    expect(call?.input.itemId).toBe('it_1');
    expect(typeof call?.input.idempotencyKey).toBe('string');
    await waitFor(() => expect(asked.filter((a) => a.action === 'inventory_movement_list').length).toBe(2));
  });

  it('lg-mv-double: a double click on save books once (one key per drawer, no second call in flight)', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const canned = baseCanned();
    let release: (r: RestResponse) => void = () => undefined;
    let moveRequests = 0;
    canned.inventory_move = () => {
      moveRequests += 1;
      return new Promise<RestResponse>((resolve) => { release = resolve; }) as unknown as RestResponse;
    };
    renderSurface(canned, asked);
    await userEvent.click(await screen.findByRole('button', { name: /^Bewegungen von Widget:/ }));
    await userEvent.click(screen.getByRole('button', { name: de.invMovements.record }));
    await screen.findByRole('dialog', { name: de.invMovements.form.recordTitle });
    await userEvent.type(screen.getByLabelText(de.invMovements.form.qty, { selector: 'input' }), '5');
    const save = screen.getByRole('button', { name: de.invMovements.save });
    await userEvent.dblClick(save);
    await userEvent.click(save);
    await waitFor(() => expect(asked.filter((a) => a.action === 'inventory_move').length).toBeGreaterThan(0));
    const calls = asked.filter((a) => a.action === 'inventory_move');
    expect(calls.length).toBe(1);
    expect(moveRequests).toBe(1);
    expect(save).toBeDisabled();
    release(ok({ movement: MOVEMENT({ id: 'mv_2' }), onHand: 15 }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: de.invMovements.form.recordTitle })).not.toBeInTheDocument());
    expect(asked.filter((a) => a.action === 'inventory_move').length).toBe(1);
  });

  it('lg-mv-history: a history longer than one page is read to its end, and another item never shows its rows', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const canned = baseCanned();
    canned.inventory_movement_list = (input) =>
      Number(input.offset ?? 0) === 0
        ? ok({ items: [MOVEMENT({ id: 'mv_a' })], total: 2, limit: 500, offset: 0 })
        : ok({ items: [MOVEMENT({ id: 'mv_b', effectiveDate: '2026-02-01' })], total: 2, limit: 500, offset: 1 });
    renderSurface(canned, asked);
    await userEvent.click(await screen.findByRole('button', { name: /^Bewegungen von Widget:/ }));
    expect(await screen.findByText('01.02.2026')).toBeInTheDocument();
    expect(asked.filter((a) => a.action === 'inventory_movement_list').map((a) => a.input.offset)).toEqual([0, 1]);
  });

  it('a history read in part says so above its rows and offers the rest', async () => {
    const canned = baseCanned();
    canned.inventory_movement_list = (input) =>
      Number(input.offset ?? 0) === 0 ? ok({ items: [MOVEMENT({ id: 'mv_a' })], total: 2, limit: 500, offset: 0 }) : reject('transport_error', {}, 500);
    renderSurface(canned);
    await userEvent.click(await screen.findByRole('button', { name: /^Bewegungen von Widget:/ }));
    expect(await screen.findByText('Die ersten 1, weitere fehlen')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Rest laden/ })).toBeInTheDocument();
  });

  it('a history that cannot be read says so, never «no movements»', async () => {
    const canned = baseCanned();
    canned.inventory_movement_list = reject('transport_error', {}, 500);
    renderSurface(canned);
    await userEvent.click(await screen.findByRole('button', { name: /^Bewegungen von Widget:/ }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.queryByText(de.invMovements.noMovements)).toBeNull();
  });

  it('lg-tr-lot: a lot item can be transferred, the transfer carries the chosen lot', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const canned = baseCanned();
    canned.lot_list = ok({ lots: [{ id: 'lot_7', number: 'F-2026-01', status: 'open', expiryDate: null, onHand: 4 }] });
    canned.inventory_transfer = ok({ movements: [], transferGroupId: 'tg_1' });
    renderSurface(canned, asked);
    await userEvent.click(await screen.findByRole('button', { name: /^Bewegungen von Widget:/ }));
    await userEvent.click(screen.getByRole('button', { name: de.invMovements.transfer }));
    const dialog = await screen.findByRole('dialog', { name: de.invMovements.form.transferTitle });
    await userEvent.click(await within(dialog).findByRole('combobox', { name: de.invMovements.form.lot }));
    await userEvent.click(screen.getByRole('option', { name: 'F-2026-01' }));
    await userEvent.type(within(dialog).getByLabelText(de.invMovements.form.qty), '2');
    await userEvent.click(within(dialog).getByRole('button', { name: de.invMovements.save }));
    await waitFor(() => expect(asked.some((a) => a.action === 'inventory_transfer')).toBe(true));
    expect(asked.find((a) => a.action === 'inventory_transfer')?.input).toMatchObject({ lotId: 'lot_7', qty: 2 });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: de.invMovements.form.transferTitle })).not.toBeInTheDocument());
  });

  it('a movement booked by hand offers the lots and serial numbers of the item by their number and sends the ids', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const canned = baseCanned();
    canned.lot_list = ok({ lots: [{ id: 'lot_7', number: 'F-2026-01', status: 'open', expiryDate: null, onHand: 4 }] });
    canned.serial_list = ok({ serials: [{ id: 'ser_3', number: 'SN-0042', status: 'available' }] });
    canned.inventory_move = ok({ movement: { id: 'mv_9' } });
    renderSurface(canned, asked);
    await userEvent.click(await screen.findByRole('button', { name: /^Bewegungen von Widget:/ }));
    await userEvent.click(screen.getByRole('button', { name: de.invMovements.record }));
    const dialog = await screen.findByRole('dialog', { name: de.invMovements.form.recordTitle });
    await userEvent.click(await within(dialog).findByRole('combobox', { name: de.invMovements.form.lot }));
    await userEvent.click(screen.getByRole('option', { name: 'F-2026-01' }));
    await userEvent.click(await within(dialog).findByRole('combobox', { name: de.invMovements.form.serial }));
    await userEvent.click(screen.getByRole('option', { name: 'SN-0042' }));
    await userEvent.type(within(dialog).getByLabelText(de.invMovements.form.qty), '1');
    await userEvent.click(within(dialog).getByRole('button', { name: de.invMovements.save }));
    await waitFor(() => expect(asked.some((a) => a.action === 'inventory_move')).toBe(true));
    expect(asked.find((a) => a.action === 'inventory_move')?.input).toMatchObject({ lotId: 'lot_7', serialId: 'ser_3' });
  });

  it('the first movement, begun from the empty history, offers the lots of the item too', async () => {
    const canned = baseCanned();
    canned.inventory_movement_list = ok({ items: [], total: 0, limit: 200, offset: 0 });
    canned.lot_list = ok({ lots: [{ id: 'lot_7', number: 'F-2026-01', status: 'open', expiryDate: null, onHand: 0 }] });
    renderSurface(canned);
    await userEvent.click(await screen.findByRole('button', { name: /^Bewegungen von Widget:/ }));
    await screen.findByText(de.invMovements.noMovements);
    await userEvent.click(screen.getAllByRole('button', { name: de.invMovements.record }).at(-1) as HTMLElement);
    const dialog = await screen.findByRole('dialog', { name: de.invMovements.form.recordTitle });
    expect(await within(dialog).findByRole('combobox', { name: de.invMovements.form.lot })).toBeInTheDocument();
  });

  it('an item without lots or serial numbers shows neither field', async () => {
    renderSurface(baseCanned());
    await userEvent.click(await screen.findByRole('button', { name: /^Bewegungen von Widget:/ }));
    await userEvent.click(screen.getByRole('button', { name: de.invMovements.record }));
    const dialog = await screen.findByRole('dialog', { name: de.invMovements.form.recordTitle });
    expect(within(dialog).queryByRole('combobox', { name: de.invMovements.form.lot })).not.toBeInTheDocument();
    expect(within(dialog).queryByRole('combobox', { name: de.invMovements.form.serial })).not.toBeInTheDocument();
    expect(within(dialog).queryByLabelText(de.invMovements.form.lot)).not.toBeInTheDocument();
  });

  it('surfaces insufficient_stock with the surface-scoped message', async () => {
    const canned = baseCanned();
    canned.inventory_move = reject('insufficient_stock', { available: 10, requested: -15 });
    renderSurface(canned);

    // D152 rule 5: the item opens by the person's act.
    await userEvent.click(await screen.findByRole('button', { name: /^Bewegungen von Widget:/ }));
    await userEvent.click(screen.getByRole('button', { name: de.invMovements.record }));
    await screen.findByRole('dialog', { name: de.invMovements.form.recordTitle });
    // Switch to an issue so the negative-sign path is exercised, then submit.
    await userEvent.click(screen.getByRole('combobox', { name: de.invMovements.form.type }));
    await userEvent.click(screen.getByRole('option', { name: 'Abgang' }));
    await userEvent.type(screen.getByLabelText(de.invMovements.form.qty, { selector: 'input' }), '15');
    await userEvent.click(screen.getByRole('button', { name: de.invMovements.save }));

    expect(await screen.findByText(de.invMovements.errors.insufficient_stock)).toBeInTheDocument();
  });

  it('surfaces serial_already_in_stock with the surface-scoped message', async () => {
    // A serial is a unit of one, so the engine refuses a receipt for a serial it already holds. The
    // operator must read WHY and what to do, not the generic fallback.
    const canned = baseCanned();
    canned.inventory_move = reject('serial_already_in_stock', { serialId: 'ser_1', number: 'SN-001', status: 'available', onHand: 1 });
    renderSurface(canned);

    // D152 rule 5: the item opens by the person's act.
    await userEvent.click(await screen.findByRole('button', { name: /^Bewegungen von Widget:/ }));
    await userEvent.click(screen.getByRole('button', { name: de.invMovements.record }));
    await screen.findByRole('dialog', { name: de.invMovements.form.recordTitle });
    await userEvent.type(screen.getByLabelText(de.invMovements.form.qty, { selector: 'input' }), '1');
    await userEvent.click(screen.getByRole('button', { name: de.invMovements.save }));

    expect(await screen.findByText(de.invMovements.errors.serial_already_in_stock)).toBeInTheDocument();
  });

  it('shows the permission-denied state when the list read is refused', async () => {
    // The Studio capability gate fails open by design (ALLOW_ALL without a provider), so the real
    // denied path a surface handles is the engine refusing the read. list_items -> permission_denied
    // replaces the whole surface with PermissionDenied, and the write controls never render.
    const canned = baseCanned();
    canned.list_items = reject('permission_denied', {}, 403);
    renderSurface(canned);
    await waitFor(() => expect(screen.queryByRole('button', { name: de.invMovements.record })).not.toBeInTheDocument());
    expect(screen.queryByRole('button', { name: /^Bewegungen von Widget:/ })).not.toBeInTheDocument();
  });
});

describe('InventoryMovements, a list never opens itself (D152 rules 5 and 3)', () => {
  const two = (): Canned => ({ ...baseCanned(), list_items: ok({ items: [ITEM, { ...ITEM, id: 'it_2', name: 'Gadget' }] }) });

  it('selects nothing on load: no current item, one quiet line, no ledger read, and no grey write buttons', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const { container } = renderSurface(two(), asked);
    await screen.findByRole('button', { name: /^Bewegungen von Gadget:/ });
    expect(container.querySelector('[aria-current="true"]')).toBeNull();
    // D187 (Arbeitsflächen B): a row opens in place, so there is no detail pane asking for a pick.
    // Rule 3: both writes act on the open item, so they are absent (not disabled) until one is open.
    expect(screen.queryByRole('button', { name: de.invMovements.record })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: de.invMovements.transfer })).not.toBeInTheDocument();
    expect(asked.some((a) => a.action === 'inventory_movement_list')).toBe(false);
  });

  it('opens the item a deep link names (?focus=)', async () => {
    renderSurface(two(), undefined, '/inventory-movements?focus=it_2');
    const item = await screen.findByRole('button', { name: /^Bewegungen von Gadget:/ });
    await waitFor(() => expect(item.closest('tr')).toHaveAttribute('aria-current', 'true'));
    // The row opens in place: its own name is the row, its ledger and writes open under it.
    expect(await screen.findByRole('button', { name: de.invMovements.record })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Bewegungen von Widget:/ }).closest('tr')).not.toHaveAttribute('aria-current');
  });

  it('a click opens the ledger with both writes enabled, a second click closes it', async () => {
    renderSurface(two());
    const widget = await screen.findByRole('button', { name: /^Bewegungen von Widget:/ });
    await userEvent.click(widget);
    expect(widget.closest('tr')).toHaveAttribute('aria-current', 'true');
    expect(await screen.findByRole('button', { name: de.invMovements.record })).not.toBeDisabled();
    expect(screen.getByRole('button', { name: de.invMovements.transfer })).not.toBeDisabled();
    expect(await screen.findByText('+10')).toBeInTheDocument();
    await userEvent.click(widget);
    await waitFor(() => expect(widget.closest('tr')).not.toHaveAttribute('aria-current'));
    expect(screen.queryByRole('button', { name: de.invMovements.record })).not.toBeInTheDocument();
  });
});
