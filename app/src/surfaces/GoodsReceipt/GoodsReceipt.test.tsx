/**
 * I02, the Einkauf -> Wareneingänge surface. The suite follows the Studio discipline: a transport
 * answers `whoami` and the list + detail reads, loading is asserted through the rendered document,
 * and copy is read from the message fragment, never typed here.
 *
 * The cases that matter for a money-path surface are the ones where the UI could LIE about the
 * engine: that Post stays disabled while the pure preview reports an issue, that the engine's own
 * rejection is what the operator reads, that a posted receipt offers no edit, and that every write
 * carries an idempotency key.
 */
import { describe, it, expect, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider, useWorkspace } from '../../app/workspace';
import { exactUnitCost } from './GoodsReceipt';
import GoodsReceipt from './index';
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

const ROW = (over: Record<string, unknown> = {}) => ({
  id: 'gr_1',
  number: 'GR-2026-0001',
  status: 'draft',
  poId: 'po_1',
  poNumber: 'PO-2026-0001',
  supplierName: 'Lieferant GmbH',
  receivedAt: '2026-03-04',
  lineCount: 1,
  valueRappen: 40000,
  overReceiptQty: 0,
  ...over,
});

const LINE = (over: Record<string, unknown> = {}) => ({
  id: 'grl_1',
  poLineId: 'pol_1',
  description: 'Rohstoff',
  qty: 4,
  unitCostRappen: 10000,
  inspectionStatus: 'none',
  movementId: null,
  reversalMovementId: null,
  rejectReason: null,
  overReceiptQty: 0,
  ...over,
});

const DETAIL = (over: Record<string, unknown> = {}, lines = [LINE()]) => ({
  goodsReceipt: {
    id: 'gr_1',
    number: 'GR-2026-0001',
    status: 'draft',
    poId: 'po_1',
    receivedAt: '2026-03-04',
    note: null,
    hasOverReceipt: false,
    lines,
    events: [{ id: 'ev_1', eventType: 'created', reason: null, actor: 'studio', createdAt: '2026-03-04T08:00:00.000Z' }],
    ...over,
  },
});

const PREVIEW = (over: Record<string, unknown> = {}) => ({
  valueRappen: 40000,
  postable: true,
  issues: [],
  lines: [
    {
      lineId: 'grl_1',
      ordered: 6,
      alreadyReceived: 0,
      open: 6,
      proposed: 4,
      resultingReceived: 4,
      movesStock: true,
      overReceipt: false,
      overReceiptQty: 0,
      issues: [],
    },
  ],
  ...over,
});

const whoamiWith = (capabilities: string[]): RestResponse =>
  ok({ actor: 'studio', role: null, isMember: true, provisioned: true, memberId: 'm1', userId: 'u1', capabilities });

const baseCanned = (): Canned => ({
  whoami: whoamiWith(['read_master_data', 'manage_master_data']),
  goods_receipt_list: ok({ goodsReceipts: [ROW()] }),
  goods_receipt_get: ok(DETAIL()),
  goods_receipt_preview: ok(PREVIEW()),
  po_list: ok({ pos: [{ id: 'po_1', number: 'PO-2026-0001', status: 'sent' }] }),
  po_get: ok({ lines: [{ id: 'pol_1', itemId: 'it_1', description: 'Rohstoff', openQty: 6 }] }),
  list_items: ok({ items: [{ id: 'it_1', name: 'Rohstoff', trackStock: true }] }),
  lot_list: ok({ lots: [] }),
  serial_list: ok({ serials: [] }),
});

function renderSurface(canned: Canned, asked?: Array<{ action: string; input: Record<string, unknown> }>, path = '/goods-receipts') {
  return render(
    <TillClientProvider client={new TillClient(fakeTransport(canned, asked))}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <MemoryRouter initialEntries={[path]}>
            <GoodsReceipt />
          </MemoryRouter>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
}

type Asked = Array<{ action: string; input: Record<string, unknown> }>;

/** D152 rule 5: a receipt opens by the person's act. Click its row, as the person would. */
async function openReceipt(name: RegExp = /GR-2026-0001/) {
  await userEvent.click(await screen.findByRole('row', { name }));
}

describe('GoodsReceipt, the receipt document surface', () => {
  it('shows the exact unit cost only where the rounded one does not give the value', () => {
    const plain = (x: string | null) => x?.replace(/\s/g, ' ') ?? null;
    expect(exactUnitCost(4, 50000, 200000)).toBeNull();
    expect(plain(exactUnitCost(4, 50000, 200001))).toBe('CHF 500.0025');
    expect(plain(exactUnitCost(1000, 0, 12))).toBe('CHF 0.0001');
    expect(plain(exactUnitCost(3, 123456, 370370))).toBe("CHF 1'234.5667");
    expect(exactUnitCost(4, 50000, null)).toBeNull();
    expect(exactUnitCost(0, 50000, 0)).toBeNull();
  });

  it('renders a receipt with its status badge, its line and the receipt value', async () => {
    renderSurface(baseCanned());
    await openReceipt();
    await waitFor(() => expect(screen.getByText('Rohstoff')).toBeInTheDocument());
    // Status is glyph AND label, never colour alone.
    expect(screen.getAllByText(new RegExp(de.goodsReceipt.status.draft)).length).toBeGreaterThan(0);
    // Money is rendered from integer Rappen, never a float on the wire.
    // D236 (ek-gr-total): the value shows on the list row and in the detail.
    expect(screen.getAllByText('CHF 400.00').length).toBeGreaterThan(0);
    // The fixed-date rule is stated rather than implied by a missing field.
    expect(screen.getAllByText(de.goodsReceipt.dateIsFixed).length).toBeGreaterThan(0);
    // K-38: the day reads TT.MM.JJJJ in the list, the detail and the trail, never the ISO form.
    expect(screen.getAllByText(/04\.03\.2026/).length).toBeGreaterThan(0);
    expect(screen.queryAllByText(/2026-03-04/)).toHaveLength(0);
    // K-22: the status is the shared Status word, an icon-set glyph beside it, no text dingbat.
    const status = screen.getAllByText(de.goodsReceipt.status.draft)[0]?.closest('.status-word');
    expect(status?.querySelector('svg')).not.toBeNull();
  });

  it('posts through goods_receipt_post with an idempotency key and no date parameter', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const canned = baseCanned();
    canned.goods_receipt_post = ok(DETAIL({ status: 'posted' }));
    renderSurface(canned, asked);

    await openReceipt();
    const post = await screen.findByRole('button', { name: de.goodsReceipt.post });
    await waitFor(() => expect(post).not.toBeDisabled());
    await userEvent.click(post);
    // D236 (ek-gr-reverse-confirm): Buchen asks first.
    await userEvent.click(await screen.findByRole('button', { name: de.goodsReceipt.confirm.post }));

    await waitFor(() => expect(asked.some((a) => a.action === 'goods_receipt_post')).toBe(true));
    const call = asked.find((a) => a.action === 'goods_receipt_post');
    expect(call?.input.grId).toBe('gr_1');
    expect(typeof call?.input.idempotencyKey).toBe('string');
    // The engine takes no date on post: the surface must not invent one.
    expect(call?.input.receivedAt).toBeUndefined();
    expect(call?.input.effectiveDate).toBeUndefined();
  });

  it('keeps Post disabled while the pure preview reports an issue, and names that issue on the line', async () => {
    const canned = baseCanned();
    canned.goods_receipt_preview = ok(
      PREVIEW({
        postable: false,
        lines: [
          {
            lineId: 'grl_1',
            ordered: 6,
            alreadyReceived: 0,
            open: 6,
            proposed: 9,
            resultingReceived: 9,
            movesStock: true,
            overReceipt: true,
            overReceiptQty: 3,
            issues: ['qty_exceeds_open'],
          },
        ],
      }),
    );
    renderSurface(canned);

    await openReceipt();
    await waitFor(() => expect(screen.getByRole('button', { name: de.goodsReceipt.post })).toBeDisabled());
    expect(await screen.findByText(de.goodsReceipt.errors.qty_exceeds_open)).toBeInTheDocument();
  });

  it('surfaces the engine own rejection rather than a generic failure', async () => {
    const canned = baseCanned();
    canned.goods_receipt_post = reject('period_locked', { period: '2026', kind: 'hard', reason: 'year_close' });
    renderSurface(canned);

    await openReceipt();
    const post = await screen.findByRole('button', { name: de.goodsReceipt.post });
    await waitFor(() => expect(post).not.toBeDisabled());
    await userEvent.click(post);
    // D236 (ek-gr-reverse-confirm): Buchen asks first.
    await userEvent.click(await screen.findByRole('button', { name: de.goodsReceipt.confirm.post }));

    expect(await screen.findByText(de.goodsReceipt.errors.period_locked)).toBeInTheDocument();
  });

  it('D204 offers no edit on a POSTED receipt, only the reversal, ready with no reason field', async () => {
    const canned = baseCanned();
    canned.goods_receipt_list = ok({ goodsReceipts: [ROW({ status: 'posted' })] });
    canned.goods_receipt_get = ok(DETAIL({ status: 'posted' }, [LINE({ movementId: 'stockmv_1' })]));
    renderSurface(canned);

    await openReceipt();
    await waitFor(() => expect(screen.queryByRole('button', { name: de.goodsReceipt.post })).not.toBeInTheDocument());
    expect(screen.queryByRole('button', { name: de.goodsReceipt.addLine })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: de.goodsReceipt.cancel })).not.toBeInTheDocument();
    // The line says it was booked into stock, in a word: the movement's id is nobody's name.
    // Beside «Gebucht» in the status column of the list, the line's own cell says it.
    expect(screen.getAllByRole('cell', { name: de.goodsReceipt.moved })).toHaveLength(2);
    // D204: the reverse needs no reason (the event keeps who and when), so it is ready at once.
    expect(screen.getByRole('button', { name: de.goodsReceipt.reverse })).not.toBeDisabled();
    expect(screen.queryByLabelText(de.goodsReceipt.form.reverseReason)).toBeNull();
  });

  it('D204 shows held lines with an accept and a reject; the reject sends no reason', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const canned = baseCanned();
    canned.goods_receipt_list = ok({ goodsReceipts: [ROW({ status: 'posted' })] });
    canned.goods_receipt_get = ok(DETAIL({ status: 'posted' }, [LINE({ inspectionStatus: 'pending' })]));
    canned.goods_receipt_reject_lines = ok(DETAIL({ status: 'posted' }, [LINE({ inspectionStatus: 'rejected' })]));
    renderSurface(canned, asked);

    await openReceipt();
    expect(await screen.findByText(de.goodsReceipt.holdTitle)).toBeInTheDocument();
    expect(screen.queryByLabelText(de.goodsReceipt.form.rejectReason)).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: de.goodsReceipt.reject }));

    await waitFor(() => expect(asked.some((a) => a.action === 'goods_receipt_reject_lines')).toBe(true));
    const call = asked.find((a) => a.action === 'goods_receipt_reject_lines');
    expect(call?.input).not.toHaveProperty('reason');
    expect(call?.input.lineIds).toEqual(['grl_1']);
  });

  it('D236 ek-use-two-receipts: the order drawer link opens the one receipt form on that order', async () => {
    const asked: Asked = [];
    const canned = baseCanned();
    canned.goods_receipt_create = ok(DETAIL());
    renderSurface(canned, asked, '/goods-receipts?receiveFor=po_1');

    const dialog = await screen.findByRole('dialog', { name: de.goodsReceipt.form.createTitle });
    await userEvent.click(within(dialog).getByRole('button', { name: de.goodsReceipt.save }));
    await waitFor(() => expect(asked.some((a) => a.action === 'goods_receipt_create')).toBe(true));
    expect(asked.find((a) => a.action === 'goods_receipt_create')?.input.poId).toBe('po_1');
  });

  it('adds a line against the order open quantity, and can hold it for inspection', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const canned = baseCanned();
    canned.goods_receipt_upsert_lines = ok(DETAIL());
    renderSurface(canned, asked);

    await openReceipt();
    await userEvent.click(await screen.findByRole('button', { name: de.goodsReceipt.addLine }));
    await screen.findByRole('dialog', { name: de.goodsReceipt.form.lineTitle });

    await userEvent.click(screen.getByLabelText(de.goodsReceipt.form.hold));
    await userEvent.click(screen.getByRole('button', { name: de.goodsReceipt.save }));

    await waitFor(() => expect(asked.some((a) => a.action === 'goods_receipt_upsert_lines')).toBe(true));
    const call = asked.find((a) => a.action === 'goods_receipt_upsert_lines');
    const ops = call?.input.ops as Array<Record<string, unknown>>;
    expect(ops[0]?.op).toBe('add');
    expect(ops[0]?.poLineId).toBe('pol_1');
    expect(ops[0]?.qty).toBe(6);
    expect(ops[0]?.inspectionStatus).toBe('pending');
  });

  it('shows an accepted over-delivery as an exception on the row, the line and in words', async () => {
    // The owner posture: an over-delivery POSTS and is recorded. The surface must say so, or an
    // operator reads a silently inflated quantity and has no idea a discrepancy was accepted.
    const canned = baseCanned();
    canned.goods_receipt_list = ok({ goodsReceipts: [ROW({ status: 'posted', overReceiptQty: 4 })] });
    canned.goods_receipt_get = ok(
      DETAIL({ status: 'posted', hasOverReceipt: true }, [LINE({ qty: 10, movementId: 'stockmv_1', overReceiptQty: 4 })]),
    );
    renderSurface(canned);

    await openReceipt();
    // On the list row, where a buyer scans.
    expect(await screen.findByText(new RegExp(`${de.goodsReceipt.overReceipt.badge}.*4`))).toBeInTheDocument();
    // On the line, with the quantity interpolated. Awaited: the detail read lands after the list
    // row, so a synchronous get races the fetch under a loaded box.
    expect(await screen.findByText(new RegExp(de.goodsReceipt.overReceipt.line.replace('{qty}', '4')))).toBeInTheDocument();
    // And the reason it was accepted rather than blocked.
    expect(await screen.findByText(de.goodsReceipt.overReceiptHint)).toBeInTheDocument();
  });

  it('offers a lot picker for a lot-tracked item and sends the chosen lot', async () => {
    // The surface used to ship "choose a lot for the line" as an error message while offering no way
    // to choose one, so a lot-tracked item could not be received through Studio at all.
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const canned = baseCanned();
    canned.lot_list = ok({ lots: [{ id: 'lot_1', number: 'CH-2026-01' }] });
    canned.goods_receipt_upsert_lines = ok(DETAIL());
    renderSurface(canned, asked);

    await openReceipt();
    await userEvent.click(await screen.findByRole('button', { name: de.goodsReceipt.addLine }));
    await screen.findByRole('dialog', { name: de.goodsReceipt.form.lineTitle });

    const picker = await screen.findByLabelText(de.goodsReceipt.form.lot);
    await userEvent.click(picker);
    await userEvent.click(await screen.findByRole('option', { name: 'CH-2026-01' }));
    await userEvent.click(screen.getByRole('button', { name: de.goodsReceipt.save }));

    await waitFor(() => expect(asked.some((a) => a.action === 'goods_receipt_upsert_lines')).toBe(true));
    const ops = asked.find((a) => a.action === 'goods_receipt_upsert_lines')?.input.ops as Array<Record<string, unknown>>;
    expect(ops[0]?.lotId).toBe('lot_1');
    // The lookup is scoped to the order line's own item, never the whole catalogue.
    expect(asked.find((a) => a.action === 'lot_list')?.input.itemId).toBe('it_1');
  });

  it('offers the NEW-lot field on the first delivery, when the item has no lots yet', async () => {
    // The dead end this replaces: a fresh lot-tracked item has no lots, so hiding the fields left
    // the operator reading "pick a lot" with no way to pick one. A goods receipt is the normal
    // moment a purchased lot comes into existence, so the create field is what has to be there.
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const canned = baseCanned();
    canned.lot_create = ok({ lot: { id: 'lot_new', number: 'CH-2026-09' } });
    canned.goods_receipt_upsert_lines = ok(DETAIL());
    renderSurface(canned, asked);

    await openReceipt();
    await userEvent.click(await screen.findByRole('button', { name: de.goodsReceipt.addLine }));
    await screen.findByRole('dialog', { name: de.goodsReceipt.form.lineTitle });

    // No lots exist, so there is no picker, but the create field is offered anyway.
    expect(screen.queryByLabelText(de.goodsReceipt.form.lot)).not.toBeInTheDocument();
    await userEvent.type(await screen.findByLabelText(de.goodsReceipt.form.newLot), 'CH-2026-09');
    await userEvent.click(screen.getByRole('button', { name: de.goodsReceipt.save }));

    await waitFor(() => expect(asked.some((a) => a.action === 'lot_create')).toBe(true));
    const created = asked.find((a) => a.action === 'lot_create');
    expect(created?.input.itemId).toBe('it_1');
    expect(created?.input.number).toBe('CH-2026-09');
    // And the minted lot is what the line then carries.
    const ops = asked.find((a) => a.action === 'goods_receipt_upsert_lines')?.input.ops as Array<Record<string, unknown>>;
    expect(ops[0]?.lotId).toBe('lot_new');
  });

  it('offers a serial by LOCATION, never by status: on-hand units are hidden and a never-received one is not', async () => {
    // `serial_list` is the source, NOT `inventory_available_serials`: that verb returns serials
    // already ON HAND, which are exactly the ones a receipt must not take again.
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const canned = baseCanned();
    canned.serial_list = ok({
      serials: [
        // Every shape the owning capabilities call "on hand", and each was reachable:
        { id: 'ser_in', number: 'SN-IN-STOCK', status: 'available', currentLocationId: 'loc_1' },
        // J01 treats `reserved` as still notionally in stock (its own archive guard says so).
        { id: 'ser_res', number: 'SN-RESERVED', status: 'reserved', currentLocationId: 'loc_1' },
        // A CUSTOMER RETURN: J02 parks the unit back at a location and leaves the status `returned`,
        // so a status-only filter offers a serial that is physically on the shelf.
        { id: 'ser_back_in', number: 'SN-RETURNED-TO-STOCK', status: 'returned', currentLocationId: 'loc_1' },
        // Returned TO THE VENDOR: not on hand, so genuinely receivable again.
        { id: 'ser_gone', number: 'SN-SENT-BACK', status: 'returned', currentLocationId: null },
        // NEVER RECEIVED. This is the default state of every serial J01 mints (serial_create and
        // serial_create_bulk both write `available` with a null location), so it is the ordinary
        // case, not an edge one: a unit pre-registered from a supplier ASN. Keying the filter on
        // status hid exactly this, and then there was no control to pick it with and retyping the
        // number returned serial_number_taken.
        { id: 'ser_fresh', number: 'SN-FRESH', status: 'available', currentLocationId: null },
      ],
    });
    renderSurface(canned, asked);

    await openReceipt();
    await userEvent.click(await screen.findByRole('button', { name: de.goodsReceipt.addLine }));
    await screen.findByRole('dialog', { name: de.goodsReceipt.form.lineTitle });

    const picker = await screen.findByLabelText(de.goodsReceipt.form.serial);
    await userEvent.click(picker);
    expect(screen.queryByRole('option', { name: 'SN-IN-STOCK' })).not.toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'SN-RESERVED' })).not.toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'SN-RETURNED-TO-STOCK' })).not.toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'SN-SENT-BACK' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'SN-FRESH' })).toBeInTheDocument();
    // And the outbound allocation query is never consulted at all.
    expect(asked.some((a) => a.action === 'inventory_available_serials')).toBe(false);
  });

  it('offers no lot or serial fields on a line whose item carries no stock', async () => {
    const canned = baseCanned();
    canned.list_items = ok({ items: [{ id: 'it_1', name: 'Beratung', trackStock: false }] });
    renderSurface(canned);
    await openReceipt();
    await userEvent.click(await screen.findByRole('button', { name: de.goodsReceipt.addLine }));
    await screen.findByRole('dialog', { name: de.goodsReceipt.form.lineTitle });
    expect(screen.queryByLabelText(de.goodsReceipt.form.newLot)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(de.goodsReceipt.form.newSerial)).not.toBeInTheDocument();
  });

  it('shows WHY Post is unavailable when the reason belongs to the document, not to a line', async () => {
    // A sealed period greys Post out with every line clean. Without this the operator saw a disabled
    // button and nothing at all explaining it, which defeats the point of the preview contract.
    const canned = baseCanned();
    canned.goods_receipt_preview = ok(PREVIEW({ postable: false, issues: ['period_locked'] }));
    renderSurface(canned);

    await openReceipt();
    await waitFor(() => expect(screen.getByRole('button', { name: de.goodsReceipt.post })).toBeDisabled());
    expect(await screen.findByText(new RegExp(de.goodsReceipt.errors.period_locked))).toBeInTheDocument();
  });

  it('keeps a minted lot reachable when the line add then fails', async () => {
    // The orphan-lot dead end: the lot is written, the add fails, the dropdown is never re-read, and
    // retyping the same number gives lot_number_taken telling the operator to pick it from a list
    // that does not contain it.
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const canned = baseCanned();
    canned.lot_create = ok({ lot: { id: 'lot_new', number: 'CH-2026-09' } });
    canned.goods_receipt_upsert_lines = reject('qty_exceeds_open', { open: 6 });
    // Once minted, the lot is what `lot_list` returns on the re-read.
    let lotCalls = 0;
    canned.lot_list = () => {
      lotCalls += 1;
      return lotCalls === 1 ? ok({ lots: [] }) : ok({ lots: [{ id: 'lot_new', number: 'CH-2026-09' }] });
    };
    renderSurface(canned, asked);

    await openReceipt();
    await userEvent.click(await screen.findByRole('button', { name: de.goodsReceipt.addLine }));
    await screen.findByRole('dialog', { name: de.goodsReceipt.form.lineTitle });
    await userEvent.type(await screen.findByLabelText(de.goodsReceipt.form.newLot), 'CH-2026-09');
    await userEvent.click(screen.getByRole('button', { name: de.goodsReceipt.save }));

    // The add was refused and the operator can see why.
    expect(await screen.findByText(de.goodsReceipt.errors.qty_exceeds_open)).toBeInTheDocument();
    // The lot that WAS minted is now in the picker, so the retry is not a dead end.
    const picker = await screen.findByLabelText(de.goodsReceipt.form.lot);
    await userEvent.click(picker);
    expect(screen.getByRole('option', { name: 'CH-2026-09' })).toBeInTheDocument();
    expect(asked.filter((a) => a.action === 'lot_create')).toHaveLength(1);
  });

  it('keeps a minted SERIAL reachable when the line add then fails', async () => {
    // The mirror of the lot case, and it only works because the filter keys on location: a freshly
    // minted serial is `available` with a null location, so a status-based filter would have hidden
    // the very row this re-read exists to expose, and the comment promising it was reachable would
    // have been false.
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const canned = baseCanned();
    canned.serial_create = ok({ serial: { id: 'ser_new', number: 'SN-NEW' } });
    canned.goods_receipt_upsert_lines = reject('qty_exceeds_open', { open: 6 });
    let serialCalls = 0;
    canned.serial_list = () => {
      serialCalls += 1;
      return serialCalls === 1
        ? ok({ serials: [] })
        : ok({ serials: [{ id: 'ser_new', number: 'SN-NEW', status: 'available', currentLocationId: null }] });
    };
    renderSurface(canned, asked);

    await openReceipt();
    await userEvent.click(await screen.findByRole('button', { name: de.goodsReceipt.addLine }));
    await screen.findByRole('dialog', { name: de.goodsReceipt.form.lineTitle });
    await userEvent.type(await screen.findByLabelText(de.goodsReceipt.form.newSerial), 'SN-NEW');
    await userEvent.click(screen.getByRole('button', { name: de.goodsReceipt.save }));

    expect(await screen.findByText(de.goodsReceipt.errors.qty_exceeds_open)).toBeInTheDocument();
    const picker = await screen.findByLabelText(de.goodsReceipt.form.serial);
    await userEvent.click(picker);
    expect(screen.getByRole('option', { name: 'SN-NEW' })).toBeInTheDocument();
    expect(asked.filter((a) => a.action === 'serial_create')).toHaveLength(1);
  });

  it('shows the permission-denied state when the list read is refused', async () => {
    // The Studio capability gate fails open by design, so the real denied path a surface handles is
    // the engine refusing the read.
    const canned = baseCanned();
    canned.goods_receipt_list = reject('permission_denied', {}, 403);
    renderSurface(canned);
    await waitFor(() => expect(screen.queryByRole('button', { name: de.goodsReceipt.new })).not.toBeInTheDocument());
    expect(screen.queryByRole('row', { name: /GR-2026-0001/ })).not.toBeInTheDocument();
  });

  it('shows the empty state when nothing has been received yet', async () => {
    const canned = baseCanned();
    canned.goods_receipt_list = ok({ goodsReceipts: [] });
    renderSurface(canned);
    expect(await screen.findByText(de.goodsReceipt.empty.title)).toBeInTheDocument();
  });
});

describe('GoodsReceipt, a list never opens itself (D152 rule 5)', () => {
  const twoReceipts = (): Canned => {
    const canned = baseCanned();
    canned.goods_receipt_list = ok({ goodsReceipts: [ROW(), ROW({ id: 'gr_2', number: 'GR-2026-0002' })] });
    canned.goods_receipt_get = (input) =>
      ok(DETAIL(input.grId === 'gr_2' ? { id: 'gr_2', number: 'GR-2026-0002' } : {}));
    return canned;
  };

  it('selects nothing on load: no current row, no detail, no Buchen and no verwerfen, the list takes the width', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const { container } = renderSurface(twoReceipts(), asked);
    await screen.findByRole('row', { name: /GR-2026-0001/ });
    await screen.findByRole('row', { name: /GR-2026-0002/ });
    expect(container.querySelector('[aria-current="true"]')).toBeNull();
    expect(screen.queryByRole('region', { name: de.goodsReceipt.detailLabel })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: de.goodsReceipt.post })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: de.goodsReceipt.cancel })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: de.goodsReceipt.addLine })).not.toBeInTheDocument();
    // The list takes the width: every row's chevron reports itself closed.
    for (const toggle of screen.getAllByRole('button', { name: /Details zu GR-2026-000/ })) {
      expect(toggle).toHaveAttribute('aria-expanded', 'false');
    }
    // Nothing was read for a receipt nobody opened.
    expect(asked.some((a) => a.action === 'goods_receipt_get' || a.action === 'goods_receipt_preview')).toBe(false);
  });

  it('opens the receipt a deep link names (?focus=), and only that one', async () => {
    renderSurface(twoReceipts(), undefined, '/goods-receipts?focus=gr_2');
    const row = await screen.findByRole('row', { name: /GR-2026-0002/ });
    await waitFor(() => expect(row).toHaveAttribute('aria-current', 'true'));
    expect(await screen.findByRole('heading', { name: 'GR-2026-0002' })).toBeInTheDocument();
    expect(screen.getByRole('row', { name: /GR-2026-0001/ })).not.toHaveAttribute('aria-current');
  });

  it('a click opens the receipt with the same actions, a second click closes it, and Enter reopens it', async () => {
    renderSurface(twoReceipts());
    await openReceipt();
    const row = screen.getByRole('row', { name: /GR-2026-0001/ });
    expect(row).toHaveAttribute('aria-current', 'true');
    expect(await screen.findByRole('button', { name: de.goodsReceipt.post })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: de.goodsReceipt.cancel })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: de.goodsReceipt.addLine })).toBeInTheDocument();
    const toggle = screen.getByRole('button', { name: /Details zu GR-2026-0001/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'true');

    await userEvent.click(row);
    await waitFor(() => expect(screen.queryByRole('button', { name: de.goodsReceipt.post })).not.toBeInTheDocument());
    expect(row).not.toHaveAttribute('aria-current');

    // Closed again: the chevron is the keyboard control of an expandable row, Enter on it reopens.
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    toggle.focus();
    await userEvent.keyboard('{Enter}');
    expect(await screen.findByRole('button', { name: de.goodsReceipt.post })).toBeInTheDocument();
  });
});

describe('GoodsReceipt, a workspace switch leaves the old workspace behind (critic round 2)', () => {
  it('closes the open receipt and an open create drawer, so no draft names the old workspace order', async () => {
    let switchTo: (id: string) => void = () => undefined;
    function Switcher() {
      const { setWorkspaceId } = useWorkspace();
      switchTo = (id: string) => setWorkspaceId(id);
      return null;
    }
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    render(
      <TillClientProvider client={new TillClient(fakeTransport(baseCanned(), asked))}>
        <I18nProvider>
          <WorkspaceProvider initialId="ws_a">
            <MemoryRouter initialEntries={['/goods-receipts?focus=gr_1']}>
              <Switcher />
              <GoodsReceipt />
            </MemoryRouter>
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>,
    );
    expect(await screen.findByRole('button', { name: de.goodsReceipt.post })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: de.goodsReceipt.new }));
    await screen.findByRole('dialog');
    act(() => switchTo('ws_b'));
    await waitFor(() => expect(asked.some((a) => a.action === 'goods_receipt_list' && a.input.workspaceId === 'ws_b')).toBe(true));
    await screen.findByRole('row', { name: /GR-2026-0001/ });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: de.goodsReceipt.post })).not.toBeInTheDocument();
    expect(screen.getByRole('row', { name: /GR-2026-0001/ })).not.toHaveAttribute('aria-current');
    expect(asked.some((a) => a.input.workspaceId === 'ws_b' && a.action === 'goods_receipt_get')).toBe(false);
  });
});

describe('GoodsReceipt, a write in flight across a workspace switch (critic round 3 prep)', () => {
  it('Buchen answered after the switch speaks nowhere and re-reads nothing in the new workspace', async () => {
    let switchTo: (id: string) => void = () => undefined;
    function Switcher() {
      const { setWorkspaceId } = useWorkspace();
      switchTo = (id: string) => setWorkspaceId(id);
      return null;
    }
    let answer: (r: RestResponse) => void = () => undefined;
    const pending = new Promise<RestResponse>((r) => {
      answer = r;
    });
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const canned = baseCanned();
    canned.goods_receipt_post = (() => pending) as unknown as CannedHandler;
    render(
      <TillClientProvider client={new TillClient(fakeTransport(canned, asked))}>
        <I18nProvider>
          <WorkspaceProvider initialId="ws_a">
            <MemoryRouter initialEntries={['/goods-receipts?focus=gr_1']}>
              <Switcher />
              <GoodsReceipt />
            </MemoryRouter>
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>,
    );
    const post = await screen.findByRole('button', { name: de.goodsReceipt.post });
    await waitFor(() => expect(post).not.toBeDisabled());
    await userEvent.click(post);
    // D236 (ek-gr-reverse-confirm): Buchen asks first.
    await userEvent.click(await screen.findByRole('button', { name: de.goodsReceipt.confirm.post }));
    await waitFor(() => expect(asked.some((a) => a.action === 'goods_receipt_post')).toBe(true));
    // The post went out under ws_a, with its own receipt id: the engine call itself is unchanged.
    expect(asked.find((a) => a.action === 'goods_receipt_post')?.input).toMatchObject({ workspaceId: 'ws_a', grId: 'gr_1' });

    act(() => switchTo('ws_b'));
    await waitFor(() => expect(asked.some((a) => a.action === 'goods_receipt_list' && a.input.workspaceId === 'ws_b')).toBe(true));
    await screen.findByRole('row', { name: /GR-2026-0001/ });
    const before = asked.length;
    await act(async () => {
      answer(reject('period_locked', { period: '2026', kind: 'hard', reason: 'year_close' }));
      await pending;
    });
    // Nothing was re-read because of ws_a's answer.
    expect(asked.slice(before)).toEqual([]);
    // And ws_a's refusal is not told under ws_b, not even in the receipt the person opens next.
    await userEvent.click(screen.getByRole('row', { name: /GR-2026-0001/ }));
    expect(await screen.findByRole('button', { name: de.goodsReceipt.post })).toBeInTheDocument();
    expect(screen.queryByText(de.goodsReceipt.errors.period_locked)).not.toBeInTheDocument();
  });
});

describe('GoodsReceipt, a line submit spanning a workspace switch completes where it was made (critic round 3)', () => {
  it('the add still goes out under ws_a after the lot, and its refusal never shows under ws_b', async () => {
    let switchTo: (id: string) => void = () => undefined;
    function Switcher() {
      const { setWorkspaceId } = useWorkspace();
      switchTo = (id: string) => setWorkspaceId(id);
      return null;
    }
    let mint: (r: RestResponse) => void = () => undefined;
    const minting = new Promise<RestResponse>((r) => {
      mint = r;
    });
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const canned = baseCanned();
    canned.lot_create = (() => minting) as unknown as CannedHandler;
    canned.goods_receipt_upsert_lines = reject('qty_exceeds_open', { open: 6 });
    render(
      <TillClientProvider client={new TillClient(fakeTransport(canned, asked))}>
        <I18nProvider>
          <WorkspaceProvider initialId="ws_a">
            <MemoryRouter initialEntries={['/goods-receipts?focus=gr_1']}>
              <Switcher />
              <GoodsReceipt />
            </MemoryRouter>
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>,
    );
    await userEvent.click(await screen.findByRole('button', { name: de.goodsReceipt.addLine }));
    await screen.findByRole('dialog', { name: de.goodsReceipt.form.lineTitle });
    await userEvent.type(await screen.findByLabelText(de.goodsReceipt.form.newLot), 'CH-2026-09');
    await userEvent.click(screen.getByRole('button', { name: de.goodsReceipt.save }));
    await waitFor(() => expect(asked.some((a) => a.action === 'lot_create')).toBe(true));

    act(() => switchTo('ws_b'));
    await waitFor(() => expect(asked.some((a) => a.action === 'goods_receipt_list' && a.input.workspaceId === 'ws_b')).toBe(true));
    await act(async () => {
      mint(ok({ lot: { id: 'lot_new', number: 'CH-2026-09' } }));
      await minting;
    });
    await waitFor(() => expect(asked.some((a) => a.action === 'goods_receipt_upsert_lines')).toBe(true));
    const add = asked.find((a) => a.action === 'goods_receipt_upsert_lines')?.input as Record<string, unknown>;
    expect(add.workspaceId).toBe('ws_a');
    expect((add.ops as Array<Record<string, unknown>>)[0]?.lotId).toBe('lot_new');
    // Under ws_b: no drawer, no banner, not even in the receipt the person opens next.
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await userEvent.click(await screen.findByRole('row', { name: /GR-2026-0001/ }));
    expect(await screen.findByRole('button', { name: de.goodsReceipt.post })).toBeInTheDocument();
    expect(screen.queryByText(de.goodsReceipt.errors.qty_exceeds_open)).not.toBeInTheDocument();
  });
});

describe('GoodsReceipt, D236 Einkauf (slice RCV)', () => {
  it('ek-gr-short: a short delivery asks keep or close, and close sends rest close', async () => {
    const asked: Asked = [];
    const canned = baseCanned();
    canned.goods_receipt_preview = ok(PREVIEW({ restOpenQty: 2 }));
    canned.goods_receipt_post = ok(DETAIL({ status: 'posted' }));
    renderSurface(canned, asked);
    await openReceipt();
    const post = await screen.findByRole('button', { name: de.goodsReceipt.post });
    await waitFor(() => expect(post).not.toBeDisabled());
    await userEvent.click(post);
    const dialog = await screen.findByRole('alertdialog', { name: de.goodsReceipt.confirm.postTitle.replace('{number}', 'GR-2026-0001') });
    expect(dialog).toBeInTheDocument();
    // Nothing is posted before the confirm.
    expect(asked.some((a) => a.action === 'goods_receipt_post')).toBe(false);
    await userEvent.click(screen.getByRole('radio', { name: de.goodsReceipt.confirm.restClose }));
    await userEvent.click(screen.getByRole('button', { name: de.goodsReceipt.confirm.post }));
    await waitFor(() => expect(asked.some((a) => a.action === 'goods_receipt_post')).toBe(true));
    expect(asked.find((a) => a.action === 'goods_receipt_post')?.input.rest).toBe('close');
  });

  it('ek-gr-short: a delivery that completes the order offers no rest choice and sends none', async () => {
    const asked: Asked = [];
    const canned = baseCanned();
    canned.goods_receipt_preview = ok(PREVIEW({ restOpenQty: 0 }));
    canned.goods_receipt_post = ok(DETAIL({ status: 'posted' }));
    renderSurface(canned, asked);
    await openReceipt();
    const post = await screen.findByRole('button', { name: de.goodsReceipt.post });
    await waitFor(() => expect(post).not.toBeDisabled());
    await userEvent.click(post);
    await screen.findByRole('alertdialog');
    expect(screen.queryByRole('radio', { name: de.goodsReceipt.confirm.restClose })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: de.goodsReceipt.confirm.post }));
    await waitFor(() => expect(asked.some((a) => a.action === 'goods_receipt_post')).toBe(true));
    expect(asked.find((a) => a.action === 'goods_receipt_post')?.input).not.toHaveProperty('rest');
  });

  it('ek-gr-reverse-confirm: Stornieren asks first; closing the dialog reverses nothing', async () => {
    const asked: Asked = [];
    const canned = baseCanned();
    canned.goods_receipt_list = ok({ goodsReceipts: [ROW({ status: 'posted' })] });
    canned.goods_receipt_get = ok(DETAIL({ status: 'posted' }, [LINE({ movementId: 'stockmv_1' })]));
    canned.goods_receipt_reverse = ok(DETAIL({ status: 'reversed' }));
    renderSurface(canned, asked);
    await openReceipt();
    await userEvent.click(await screen.findByRole('button', { name: de.goodsReceipt.reverse }));
    await screen.findByRole('alertdialog', { name: de.goodsReceipt.confirm.reverseTitle.replace('{number}', 'GR-2026-0001') });
    await userEvent.click(screen.getAllByRole('button', { name: de.goodsReceipt.close }).at(-1) as HTMLElement);
    expect(asked.some((a) => a.action === 'goods_receipt_reverse')).toBe(false);
    await userEvent.click(screen.getByRole('button', { name: de.goodsReceipt.reverse }));
    await userEvent.click(await screen.findByRole('button', { name: de.goodsReceipt.confirm.reverse }));
    await waitFor(() => expect(asked.some((a) => a.action === 'goods_receipt_reverse')).toBe(true));
    expect(asked.find((a) => a.action === 'goods_receipt_reverse')?.input).not.toHaveProperty('reason');
  });

  it('ek-gr-edit: a draft line is changed through a change op and removed through a remove op', async () => {
    const asked: Asked = [];
    const canned = baseCanned();
    canned.goods_receipt_upsert_lines = ok(DETAIL());
    renderSurface(canned, asked);
    await openReceipt();
    await userEvent.click(await screen.findByRole('button', { name: /Bearbeiten/ }));
    await screen.findByRole('dialog', { name: de.goodsReceipt.form.lineEditTitle });
    const qty = screen.getByLabelText(de.goodsReceipt.form.qty);
    await userEvent.clear(qty);
    await userEvent.type(qty, '3');
    await userEvent.click(screen.getByRole('button', { name: de.goodsReceipt.save }));
    await waitFor(() => expect(asked.some((a) => a.action === 'goods_receipt_upsert_lines')).toBe(true));
    const change = (asked.find((a) => a.action === 'goods_receipt_upsert_lines')?.input.ops as Array<Record<string, unknown>>)[0];
    expect(change).toMatchObject({ op: 'change', lineId: 'grl_1', qty: 3 });
    expect(change).not.toHaveProperty('poLineId');

    await userEvent.click(await screen.findByRole('button', { name: /Position entfernen/ }));
    await waitFor(() => expect(asked.filter((a) => a.action === 'goods_receipt_upsert_lines').length).toBe(2));
    const remove = (asked.filter((a) => a.action === 'goods_receipt_upsert_lines')[1]?.input.ops as Array<Record<string, unknown>>)[0];
    expect(remove).toEqual({ op: 'remove', lineId: 'grl_1' });
  });

  it('ek-gr-inspect-lines: only the chosen held lines are accepted', async () => {
    const asked: Asked = [];
    const canned = baseCanned();
    canned.goods_receipt_list = ok({ goodsReceipts: [ROW({ status: 'posted' })] });
    canned.goods_receipt_get = ok(
      DETAIL({ status: 'posted' }, [
        LINE({ id: 'grl_1', description: 'Schraube', inspectionStatus: 'pending' }),
        LINE({ id: 'grl_2', description: 'Mutter', inspectionStatus: 'pending' }),
      ]),
    );
    canned.goods_receipt_accept_lines = ok(DETAIL({ status: 'posted' }));
    renderSurface(canned, asked);
    await openReceipt();
    const second = await screen.findByRole('checkbox', { name: de.goodsReceipt.pickLine.replace('{line}', 'Mutter') });
    expect(second).toBeChecked();
    await userEvent.click(second);
    await userEvent.click(screen.getByRole('button', { name: de.goodsReceipt.accept }));
    await waitFor(() => expect(asked.some((a) => a.action === 'goods_receipt_accept_lines')).toBe(true));
    expect(asked.find((a) => a.action === 'goods_receipt_accept_lines')?.input.lineIds).toEqual(['grl_1']);
  });

  it('ek-gr-dn-ref, ek-list-views, ek-gr-billed, ek-gr-files: the delivery note is sent, the view reaches the list, billing shows, files hang on the receipt', async () => {
    const asked: Asked = [];
    const canned = baseCanned();
    canned.goods_receipt_list = ok({ goodsReceipts: [ROW({ status: 'posted', billingStatus: 'partial', supplierDeliveryNote: 'LS-4711' })] });
    canned.goods_receipt_get = ok(DETAIL({ status: 'posted', supplierDeliveryNote: 'LS-4711' }, [LINE({ movementId: 'stockmv_1' })]));
    canned.list_saved_views = ok({
      savedViews: [{ viewId: 'sv_1', entityKind: 'goods_receipt', name: 'Offen', shared: false, ownerActor: 'studio', filters: {}, sort: [], columns: [], layout: 'table', isDefault: false }],
    });
    canned.files_list_linked = ok({ files: [] });
    canned.goods_receipt_create = ok(DETAIL());
    renderSurface(canned, asked);
    // The billing word and the delivery note sit on the row.
    expect(await screen.findByText(de.goodsReceipt.billing.partial)).toBeInTheDocument();
    expect(screen.getByText(/LS-4711/)).toBeInTheDocument();
    await openReceipt();
    await waitFor(() => expect(asked.some((a) => a.action === 'files_list_linked' && a.input.entityKind === 'goods_receipt' && a.input.entityId === 'gr_1')).toBe(true));
    expect(asked.find((a) => a.action === 'list_saved_views')?.input.entityKind).toBe('goods_receipt');

    await userEvent.click(screen.getByRole('button', { name: de.goodsReceipt.new }));
    await screen.findByRole('dialog', { name: de.goodsReceipt.form.createTitle });
    await userEvent.type(screen.getByLabelText(de.goodsReceipt.form.deliveryNote), 'LS-0815');
    // Carrier and tracking stay hidden while goods_receipts.carrier_fields is off.
    expect(screen.queryByLabelText(de.goodsReceipt.form.carrier)).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: de.goodsReceipt.save }));
    await waitFor(() => expect(asked.some((a) => a.action === 'goods_receipt_create')).toBe(true));
    expect(asked.find((a) => a.action === 'goods_receipt_create')?.input.supplierDeliveryNote).toBe('LS-0815');
  });

  it('ek-list-errors: a cost override refusal reads in words', async () => {
    const canned = baseCanned();
    canned.goods_receipt_post = reject('rest_has_held_lines', { grId: 'gr_1' });
    renderSurface(canned);
    await openReceipt();
    const post = await screen.findByRole('button', { name: de.goodsReceipt.post });
    await waitFor(() => expect(post).not.toBeDisabled());
    await userEvent.click(post);
    await userEvent.click(await screen.findByRole('button', { name: de.goodsReceipt.confirm.post }));
    expect(await screen.findByText(de.goodsReceipt.errors.rest_has_held_lines)).toBeInTheDocument();
    for (const code of ['cost_override_required', 'needs_fx_rate', 'not_found', 'invalid_input', 'invalid_reference']) {
      expect((de.goodsReceipt.errors as Record<string, string>)[code]).toBeTruthy();
    }
  });

  it('ek-gr-multi-po: off, no further orders are offered; on, same-supplier orders join the receipt as poIds', async () => {
    const pos = [
      { id: 'po_1', number: 'PO-2026-0001', status: 'sent', supplierContactId: 'c_1' },
      { id: 'po_2', number: 'PO-2026-0002', status: 'sent', supplierContactId: 'c_1' },
      { id: 'po_3', number: 'PO-2026-0003', status: 'sent', supplierContactId: 'c_9' },
    ];
    const off = baseCanned();
    off.po_list = ok({ pos });
    const { unmount } = renderSurface(off);
    await userEvent.click(await screen.findByRole('button', { name: de.goodsReceipt.new }));
    await screen.findByRole('dialog', { name: de.goodsReceipt.form.createTitle });
    expect(screen.queryByText(de.goodsReceipt.form.morePos)).toBeNull();
    unmount();

    const asked: Asked = [];
    const on = baseCanned();
    on.po_list = ok({ pos });
    on.settings_get = (input) => ok({ setting: { key: input.key, value: input.key === 'goods_receipts.multi_po' } });
    on.goods_receipt_create = ok(DETAIL());
    renderSurface(on, asked);
    await userEvent.click(await screen.findByRole('button', { name: de.goodsReceipt.new }));
    await screen.findByText(de.goodsReceipt.form.morePos);
    // Only the same supplier's other order is offered.
    expect(screen.queryByRole('checkbox', { name: 'PO-2026-0003' })).toBeNull();
    await userEvent.click(screen.getByRole('checkbox', { name: 'PO-2026-0002' }));
    await userEvent.click(screen.getByRole('button', { name: de.goodsReceipt.save }));
    await waitFor(() => expect(asked.some((a) => a.action === 'goods_receipt_create')).toBe(true));
    expect(asked.find((a) => a.action === 'goods_receipt_create')?.input).toMatchObject({ poId: 'po_1', poIds: ['po_2'] });
  });
});

describe('GoodsReceipt, D236 slice C1', () => {
  const FIELD_DEF = {
    fieldDefId: 'fd_1',
    entityKind: 'goods_receipt',
    key: 'rampe',
    labelI18n: { 'de-CH': 'Rampe', en: 'Ramp' },
    type: 'text',
    options: null,
    required: false,
    defaultValue: null,
    sort: 0,
    archived: false,
    draft: false,
  };

  it('ek-po-location: a new receipt starts at the location the order names, and sends it', async () => {
    const asked: Asked = [];
    const canned = baseCanned();
    canned.po_list = ok({ pos: [{ id: 'po_1', number: 'PO-2026-0001', status: 'sent', supplierContactId: 'c_1', locationId: 'loc_2' }] });
    canned.location_list = ok({ locations: [{ id: 'loc_1', name: 'Hauptlager' }, { id: 'loc_2', name: 'Rampe Ost' }] });
    canned.goods_receipt_create = ok(DETAIL());
    renderSurface(canned, asked);
    await userEvent.click(await screen.findByRole('button', { name: de.goodsReceipt.new }));
    await screen.findByRole('dialog', { name: de.goodsReceipt.form.createTitle });
    expect(screen.getByText('Rampe Ost')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: de.goodsReceipt.save }));
    await waitFor(() => expect(asked.some((a) => a.action === 'goods_receipt_create')).toBe(true));
    expect(asked.find((a) => a.action === 'goods_receipt_create')?.input.defaultLocationId).toBe('loc_2');
  });

  it('D354: a line ordered for a branch is received there, and the receipt\'s own place is no answer for it', async () => {
    const asked: Asked = [];
    const canned = baseCanned();
    canned.goods_receipt_get = ok(DETAIL({}, []));
    canned.location_list = ok({ locations: [{ id: 'loc_1', name: 'Hauptlager' }, { id: 'loc_2', name: 'Rampe Ost' }] });
    canned.po_get = ok({ lines: [{ id: 'pol_1', itemId: 'it_1', description: 'Rohstoff', openQty: 6, locationId: 'loc_2', locationName: 'Rampe Ost' }] });
    canned.goods_receipt_upsert_lines = ok(DETAIL());
    renderSurface(canned, asked);
    await openReceipt();
    await userEvent.click(await screen.findByRole('button', { name: de.goodsReceipt.addLine }));
    const drawer = await screen.findByRole('dialog', { name: de.goodsReceipt.form.lineTitle });
    expect(drawer.textContent).toContain('Rohstoff, Rampe Ost');
    expect(drawer.textContent).not.toContain(de.goodsReceipt.form.defaultLocation);
    await userEvent.click(within(drawer).getByRole('button', { name: de.goodsReceipt.save }));
    await waitFor(() => expect(asked.some((a) => a.action === 'goods_receipt_upsert_lines')).toBe(true));
    expect((asked.find((a) => a.action === 'goods_receipt_upsert_lines')?.input.ops as Record<string, unknown>[])[0]).toMatchObject({ poLineId: 'pol_1', qty: 6, locationId: 'loc_2' });
  });

  it('ek-po-location: an order without a location sends none, so the engine default applies', async () => {
    const asked: Asked = [];
    const canned = baseCanned();
    canned.location_list = ok({ locations: [{ id: 'loc_1', name: 'Hauptlager' }, { id: 'loc_2', name: 'Rampe Ost' }] });
    canned.goods_receipt_create = ok(DETAIL());
    renderSurface(canned, asked);
    await userEvent.click(await screen.findByRole('button', { name: de.goodsReceipt.new }));
    await screen.findByRole('dialog', { name: de.goodsReceipt.form.createTitle });
    await userEvent.click(screen.getByRole('button', { name: de.goodsReceipt.save }));
    await waitFor(() => expect(asked.some((a) => a.action === 'goods_receipt_create')).toBe(true));
    expect(asked.find((a) => a.action === 'goods_receipt_create')?.input.defaultLocationId).toBeUndefined();
  });

  it('ek-po-fields: the receipt shows its own fields and writes a change on goods_receipt', async () => {
    const asked: Asked = [];
    const canned = baseCanned();
    canned.files_list_linked = ok({ files: [] });
    canned.list_field_defs = (input) => ok({ fieldDefs: input.entityKind === 'goods_receipt' ? [FIELD_DEF] : [] });
    canned.list_field_values = ok({ values: [{ key: 'rampe', value: 'Nord' }] });
    canned.set_field_value = ok({});
    renderSurface(canned, asked);
    await openReceipt();
    const input = await screen.findByLabelText('Rampe');
    await waitFor(() => expect(input).toHaveValue('Nord'));
    expect(screen.getByRole('group', { name: de.goodsReceipt.ownFields })).toBeInTheDocument();
    await userEvent.clear(input);
    await userEvent.type(input, 'Ost');
    await waitFor(() => expect(asked.some((a) => a.action === 'set_field_value')).toBe(true), { timeout: 2000 });
    const writes = asked.filter((a) => a.action === 'set_field_value');
    // One write per pause, never one per keystroke.
    expect(writes).toHaveLength(1);
    expect(writes[0]?.input).toMatchObject({ entityKind: 'goods_receipt', entityId: 'gr_1', fieldKey: 'rampe', value: 'Ost' });
    expect(typeof writes[0]?.input.idempotencyKey).toBe('string');
  });

  it('ek-po-fields: a kind without a live field shows no empty group', async () => {
    const canned = baseCanned();
    canned.files_list_linked = ok({ files: [] });
    canned.list_field_defs = ok({ fieldDefs: [{ ...FIELD_DEF, archived: true }] });
    renderSurface(canned);
    await openReceipt();
    await screen.findByText(de.goodsReceipt.trailTitle);
    expect(screen.queryByRole('group', { name: de.goodsReceipt.ownFields })).toBeNull();
  });
});

describe('GoodsReceipt, a half-typed new receipt (D315)', () => {
  it('is there again after the page changed, and the form opens empty once saved', async () => {
    const asked: Asked = [];
    const canned = baseCanned();
    canned.goods_receipt_create = ok(DETAIL());
    const open = async () => {
      const page = renderSurface(canned, asked);
      await screen.findByText('GR-2026-0001');
      await userEvent.click(screen.getByRole('button', { name: de.goodsReceipt.new }));
      return { page, note: await screen.findByLabelText(de.goodsReceipt.form.deliveryNote) };
    };
    let form = await open();
    await userEvent.type(form.note, 'LS-0815');
    form.page.unmount();
    form = await open();
    expect(form.note).toHaveValue('LS-0815');
    await userEvent.click(screen.getByRole('button', { name: de.goodsReceipt.save }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: de.goodsReceipt.form.createTitle })).toBeNull());
    expect(asked.find((a) => a.action === 'goods_receipt_create')?.input).toMatchObject({ poId: 'po_1', supplierDeliveryNote: 'LS-0815' });
    form.page.unmount();
    expect((await open()).note).toHaveValue('');
  });

  it('a link to an order has its own entry: what was begun by hand stays, and both are found again', async () => {
    const at = async (route?: string) => {
      const page = renderSurface(baseCanned(), [], route);
      await screen.findByText('GR-2026-0001');
      if (route === undefined) await userEvent.click(screen.getByRole('button', { name: de.goodsReceipt.new }));
      return { page, note: await screen.findByLabelText(de.goodsReceipt.form.deliveryNote) };
    };
    const linked = '/goods-receipts?receiveFor=po_1';
    let form = await at();
    await userEvent.type(form.note, 'LS-1');
    form.page.unmount();
    form = await at(linked);
    expect(form.note).toHaveValue('');
    await userEvent.type(form.note, 'LS-2');
    form.page.unmount();
    form = await at();
    expect(form.note).toHaveValue('LS-1');
    form.page.unmount();
    expect((await at(linked)).note).toHaveValue('LS-2');
  });

  const ORDERS = ['po_1', 'po_2', 'po_3'].map((id, i) => ({ id, number: `PO-2026-000${i + 1}`, status: 'sent', supplierContactId: 'c_1', locationId: i === 0 ? 'loc_1' : 'loc_2' }));
  const mounted = async (orders: unknown[], asked: Asked = [], route?: string, bare = false) => {
    const canned = baseCanned();
    canned.po_list = ok({ pos: orders });
    canned.location_list = ok({ locations: [{ id: 'loc_1', name: 'Hauptlager' }, ...(bare ? [] : [{ id: 'loc_2', name: 'Rampe Ost' }, { id: 'loc_3', name: 'Rampe West' }])] });
    if (!bare) canned.settings_get = (input) => ok({ setting: { key: input.key, value: input.key === 'goods_receipts.multi_po' || input.key === 'goods_receipts.carrier_fields' } });
    canned.goods_receipt_create = { status: 500, body: { ok: false, error: 'transport_error' } };
    const page = renderSurface(canned, asked, route);
    await screen.findByText('GR-2026-0001');
    if (route === undefined) await userEvent.click(screen.getByRole('button', { name: de.goodsReceipt.new }));
    return { page, note: await screen.findByLabelText(de.goodsReceipt.form.deliveryNote), order: await screen.findByLabelText(de.goodsReceipt.form.po) };
  };
  const choose = async (label: string, option: string) => {
    await userEvent.click(await screen.findByLabelText(label));
    await userEvent.click(await screen.findByRole('option', { name: option }));
  };
  const save = async (asked: Asked, times: number) => {
    await userEvent.click(screen.getByRole('button', { name: de.goodsReceipt.save }));
    const sent = () => asked.filter((a) => a.action === 'goods_receipt_create').map((a) => a.input);
    await waitFor(() => expect(sent()).toHaveLength(times));
    return sent()[times - 1];
  };

  it('every field and the day come back: the second save after a lost answer is the first one again, a day later', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-07-14T10:00:00Z') });
    try {
      const asked: Asked = [];
      let form = await mounted(ORDERS, asked);
      await choose(de.goodsReceipt.form.po, 'PO-2026-0002');
      await userEvent.click(await screen.findByRole('checkbox', { name: 'PO-2026-0003' }));
      await userEvent.type(form.note, 'LS-9');
      await choose(de.goodsReceipt.form.location, 'Rampe West');
      await userEvent.type(await screen.findByLabelText(de.goodsReceipt.form.carrier), 'Fuhrhalterei Muster');
      await userEvent.type(screen.getByLabelText(de.goodsReceipt.form.tracking), 'T-1');
      await userEvent.type(screen.getByLabelText(de.goodsReceipt.form.note), 'zwei Paletten');
      const first = await save(asked, 1);
      expect(first).toMatchObject({ poId: 'po_2', poIds: ['po_3'], receivedAt: '2026-07-14', supplierDeliveryNote: 'LS-9', defaultLocationId: 'loc_3', carrier: 'Fuhrhalterei Muster', tracking: 'T-1', note: 'zwei Paletten' });
      form.page.unmount();
      vi.setSystemTime(new Date('2026-07-15T10:00:00Z'));
      // Meanwhile the orders were closed, the location is gone and no setting is read: all of it still stands, and the engine is the one to answer.
      form = await mounted(ORDERS.slice(0, 1), asked, undefined, true);
      expect(screen.getByLabelText(de.goodsReceipt.form.location)).toHaveTextContent('Rampe West');
      expect(screen.getByLabelText(de.goodsReceipt.form.carrier)).toHaveValue('Fuhrhalterei Muster');
      expect(form.order).toHaveTextContent('PO-2026-0002');
      expect(screen.getByRole('checkbox', { name: 'PO-2026-0003' })).toBeChecked();
      expect(await save(asked, 2)).toEqual(first);
    } finally {
      vi.useRealTimers();
    }
  });

  it('what was typed belongs to the order on screen: neither a newer order nor its closing moves it to another', async () => {
    const asked: Asked = [];
    let form = await mounted(ORDERS.slice(1), asked);
    await userEvent.type(form.note, 'LS-9');
    form.page.unmount();
    form = await mounted(ORDERS, asked);
    expect(form.order).toHaveTextContent('PO-2026-0002');
    form.page.unmount();
    form = await mounted(ORDERS.slice(0, 1), asked);
    expect(form.order).toHaveTextContent('PO-2026-0002');
    expect(await save(asked, 1)).toMatchObject({ poId: 'po_2', supplierDeliveryNote: 'LS-9' });
  });

  it('nothing typed: a save that got no answer keeps the order it was sent for', async () => {
    const asked: Asked = [];
    const form = await mounted(ORDERS.slice(1), asked);
    const first = await save(asked, 1);
    form.page.unmount();
    expect((await mounted(ORDERS, asked)).order).toHaveTextContent('PO-2026-0002');
    expect(await save(asked, 2)).toEqual(first);
  });

  it('a link receives its own order and no other: the order is fixed there, and open by hand', async () => {
    const linked = await mounted(ORDERS, [], '/goods-receipts?receiveFor=po_2');
    expect(linked.order).toHaveTextContent('PO-2026-0002');
    expect(linked.order).toBeDisabled();
    linked.page.unmount();
    expect((await mounted(ORDERS)).order).toBeEnabled();
  });
});
