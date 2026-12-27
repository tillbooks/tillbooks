/**
 * J01 US-J01.22: what happens to named lots when an order or a lot changes, and who may take goods named for somebody.
 *
 *  - `settleAsks` runs inside each act that lowers what a line needs and cuts its named lots down to it, the lot that
 *    lasts longest first. Otherwise a line raised again could take back goods named for someone else meanwhile.
 *  - `restoreAsks` gives back what such an act cut when the act is taken back, as far as the lot is free.
 *  - `followMerge` takes the reservations along when goods of one lot go into another.
 *  - `LotClaims` is what an automatic pick may take; `judgeReservedLots` judges what a person takes.
 *
 * They keep the rows true whatever `stock.lot_reservation` says by now, so switching it off and on again finds no
 * reservation of an order that ended meanwhile. All run inside the caller's transaction. §H-TENANT on every query.
 */
import { isGovernedSeat } from '../access/capability.js';
import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Result } from '../result.js';
import { liftOnce } from '../sales/companyRuleOverride.js';
import { retakeBacklogs } from '../sales/salesOrders.js';
import { readAsks, readSteps, shippedFrom, writeTarget } from '../inventory/lotReservationRows.js';
import type { AskRow, AskStep, LotReservationCause } from '../inventory/lotReservationRows.js';
import { LOT_MERGE_REF } from '../inventory/lotMergeRef.js';
import { byExpiry, wholeSteps } from '../inventory/lotShares.js';
import { getSetting } from '../settings/settings.js';
import { bookToday } from '../time/day.js';
import { lotGoods, lotReservationMode, lotSharing, linesInTurn } from './itemStock.js';
import type { LotGoods, LotSharing } from './itemStock.js';

/** `refuse` (default) or `warn`: goods of a lot that a person named for another order leave. */
export const LOT_RESERVED_FOR_OTHER_SETTING = 'stock.lot_reserved_for_other';

const itemOfLot = (ctx: WorkspaceContext, lotId: string): string | undefined =>
  (ctx.store.db.prepare('SELECT item_id AS itemId FROM lot WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, lotId) as { itemId: string } | undefined)?.itemId;

const total = (rows: readonly { ask: number }[]): number => rows.reduce((n, r) => n + r.ask, 0);

/** The lots of one item by id, those without goods too: what they may give and until when they last. */
function lotsById(ctx: WorkspaceContext, itemId: string): Map<string, LotGoods> {
  return new Map(lotGoods(ctx, itemId, bookToday(ctx)).map((l) => [l.lotId, l]));
}

/** Cuts the named lots of these lines to what each still needs. A line of an ended order needs nothing. */
export function settleAsks(ctx: WorkspaceContext, soLineIds: readonly string[], cause: LotReservationCause, causeRef: string | null = null): void {
  for (const soLineId of new Set(soLineIds)) {
    const asks = readAsks(ctx, { soLineId }).filter((a) => a.ask > 0);
    const [first] = asks;
    if (first === undefined) continue;
    const itemId = itemOfLot(ctx, first.lotId) as string;
    let over = total(asks) - (linesInTurn(ctx, itemId).find((l) => l.soLineId === soLineId)?.takable ?? 0);
    const lots = lotsById(ctx, itemId);
    const longestFirst = [...asks].sort((a, b) => byExpiry({ expiry: lots.get(b.lotId)?.expiry ?? null, lotId: b.lotId }, { expiry: lots.get(a.lotId)?.expiry ?? null, lotId: a.lotId }));
    for (const a of longestFirst) {
      if (over <= 0) break;
      const cut = Math.min(over, a.ask);
      writeTarget(ctx, { ...a, target: a.shipped + a.ask - cut, cause, causeRef });
      over -= cut;
    }
  }
}

/** The lines of one order, by the one act that ends or changes it. */
export function settleOrder(ctx: WorkspaceContext, salesOrderId: string, cause: LotReservationCause, causeRef: string | null = null): void {
  settleAsks(ctx, readAsks(ctx, { salesOrderId }).map((a) => a.soLineId), cause, causeRef);
}

/**
 * Gives back what the act `causeRef` cut from these lines. A person who named lots for the line since has said what it
 * takes now, so nothing is given back to it. Never more than the line needs and the lot has beside every open ask.
 */
export function restoreAsks(ctx: WorkspaceContext, soLineIds: readonly string[], causeRef: string): void {
  for (const soLineId of new Set(soLineIds)) {
    const steps = readSteps(ctx, [soLineId]);
    const own = steps.filter((s) => s.causeRef === causeRef && (s.cause === 'delivered' || s.cause === 'delivery_reversed'));
    const lastCut = Math.max(0, ...own.map((s) => s.at));
    if (own.length === 0 || steps.some((s) => s.cause === 'person' && s.at > lastCut)) continue;
    const cutOf = new Map<string, AskStep & { cut: number }>();
    for (const s of own) cutOf.set(s.lotId, { ...s, cut: (cutOf.get(s.lotId)?.cut ?? 0) - s.delta });
    for (const { lotId, salesOrderId, cut } of cutOf.values()) {
      if (cut <= 0) continue;
      const itemId = itemOfLot(ctx, lotId) as string;
      const line = linesInTurn(ctx, itemId).find((l) => l.soLineId === soLineId);
      if (line === undefined) continue;
      const asks = readAsks(ctx, { itemId });
      const needed = line.takable - total(asks.filter((a) => a.soLineId === soLineId));
      const free = (lotsById(ctx, itemId).get(lotId)?.goods ?? 0) - total(asks.filter((a) => a.lotId === lotId));
      const back = wholeSteps(Math.min(cut, needed, free), line.step);
      if (back <= 0) continue;
      const now = asks.find((a) => a.soLineId === soLineId && a.lotId === lotId);
      writeTarget(ctx, { soLineId, salesOrderId, lotId, target: (now?.shipped ?? 0) + (now?.ask ?? 0) + back, cause: 'delivery_reversed', causeRef });
    }
  }
}

/**
 * The sales lines behind a purchase order that goes straight to the customer; none for any other order. Read before a change
 * that may take a line off it.
 */
export function directDeliveryLines(ctx: WorkspaceContext, poId: string): string[] {
  const lines = ctx.store.db
    .prepare(
      `SELECT DISTINCT l.so_line_id AS id FROM po_line l JOIN purchase_order po ON po.workspace_id = l.workspace_id AND po.id = l.po_id
        WHERE l.workspace_id = ? AND l.po_id = ? AND po.dropship = 1 AND l.so_line_id IS NOT NULL`,
    )
    .all(ctx.workspaceId, poId) as { id: string }[];
  return lines.map((l) => l.id);
}

/**
 * A direct delivery was sent, changed, cancelled or closed: what it brings to the customer is not taken from our shelf, so
 * the lines behind it need less, or more again. The purchase order is the act (`cause_ref`). The other orders of the item
 * see another shelf either way, named lots or none, so their backlogs are taken again here, for every such act.
 */
export function directDeliveryChanged(ctx: WorkspaceContext, poId: string, soLineIds: readonly string[] = directDeliveryLines(ctx, poId)): void {
  restoreAsks(ctx, soLineIds, poId);
  settleAsks(ctx, soLineIds, 'delivered', poId);
  const itemOf = ctx.store.db.prepare('SELECT item_id AS id FROM so_line WHERE workspace_id = ? AND id = ? AND item_id IS NOT NULL');
  retakeBacklogs(ctx, soLineIds.flatMap((id) => (itemOf.all(ctx.workspaceId, id) as { id: string }[]).map((r) => r.id)));
}

/**
 * `units` of lot `from` went into lot `to`. What came to `from` out of `to` by a merge goes back first (the way back of a
 * merge). Then: a lot that is empty now takes all its reservations along, short ones too; one that keeps goods gives away
 * only what it no longer covers, the line that is served last first. `movementId` is the merge's own movement. A named share
 * that a short lot did not give may count in the other one, so the backlogs are taken again.
 */
export function followMerge(ctx: WorkspaceContext, itemId: string, from: string, to: string, units: number, movementId: string): void {
  let asks = readAsks(ctx, { itemId });
  if (!asks.some((a) => a.lotId === from && a.ask > 0)) return;
  const lots = lotsById(ctx, itemId);
  const stock = (lotId: string): number => lots.get(lotId)?.stock ?? 0;
  const after = stock(from);
  const turn = new Map(linesInTurn(ctx, itemId).map((l, i) => [l.soLineId, { at: i, step: l.step }]));
  const lastFirst = (): AskRow[] => asks.filter((a) => a.lotId === from && a.ask > 0).sort((a, b) => (turn.get(b.soLineId)?.at ?? Infinity) - (turn.get(a.soLineId)?.at ?? Infinity) || b.soLineId.localeCompare(a.soLineId));
  let movable = after <= 0 ? Infinity : units;
  const move = (a: AskRow, qty: number): void => {
    if (qty <= 0) return;
    const there = asks.find((x) => x.lotId === to && x.soLineId === a.soLineId);
    const row = { soLineId: a.soLineId, salesOrderId: a.salesOrderId, cause: 'lot_merge' as const, causeRef: movementId };
    writeTarget(ctx, { ...row, lotId: from, target: a.shipped + a.ask - qty });
    writeTarget(ctx, { ...row, lotId: to, target: (there?.shipped ?? shippedFrom(ctx, a.soLineId, to)) + (there?.ask ?? 0) + qty });
    movable -= qty;
    asks = readAsks(ctx, { itemId });
  };
  const other = ctx.store.db.prepare(`SELECT lot_id AS a, ref_id AS b FROM stock_movement WHERE workspace_id = ? AND id = ? AND ref_kind = '${LOT_MERGE_REF}'`);
  const between = (ref: string | null): boolean => {
    const m = ref === null ? undefined : (other.get(ctx.workspaceId, ref) as { a: string; b: string } | undefined);
    return m !== undefined && ((m.a === from && m.b === to) || (m.a === to && m.b === from));
  };
  for (const a of lastFirst()) {
    const came = readSteps(ctx, [a.soLineId]).reduce((n, s) => n + (s.lotId === from && s.cause === 'lot_merge' && between(s.causeRef) ? s.delta : 0), 0);
    move(a, wholeSteps(Math.min(came, a.ask, movable), turn.get(a.soLineId)?.step ?? 1));
  }
  for (const a of lastFirst()) {
    if (after <= 0) {
      move(a, a.ask);
      continue;
    }
    const over = Math.min(movable, total(asks.filter((x) => x.lotId === from)) - after);
    if (over <= 0) break;
    const step = turn.get(a.soLineId)?.step ?? 1;
    // A box is never split over two lots: the whole box goes along when the other lot has room for it, else it stays.
    const room = stock(to) - total(asks.filter((x) => x.lotId === to));
    move(a, wholeSteps(Math.min(a.ask, Math.ceil(over / step) * step, room), step));
  }
  retakeBacklogs(ctx, [itemId]);
}

// --- what a person named ---------------------------------------------------------------------------------------------

/**
 * What persons named for a line and is still to come, per lot. An agent that names more, or names again, adds nothing to
 * it and takes nothing away unless it goes below. What an act took off a person's lots and gave back, or put into another
 * lot (a delivery and its reversal, a merge), stays the person's: the rows of one act carry the same `cause_ref`.
 */
export function namedByPersons(ctx: WorkspaceContext, soLineId: string): Map<string, number> {
  const target = new Map<string, number>();
  const persons = new Map<string, number>();
  const taken = new Map<string, number>();
  for (const { lotId, cause, causeRef, delta, by } of readSteps(ctx, [soLineId])) {
    const [now, was] = [(target.get(lotId) ?? 0) + delta, persons.get(lotId) ?? 0];
    target.set(lotId, now);
    if (cause === 'person') {
      persons.set(lotId, by === null || !isGovernedSeat(ctx.store, by) ? now : Math.min(was, now));
      continue;
    }
    // A merge takes goods from one lot to the other; a reversal gives each lot back its own.
    const ref = JSON.stringify(cause === 'lot_merge' ? [causeRef] : [causeRef, lotId]);
    const back = delta > 0 ? Math.min(delta, taken.get(ref) ?? 0) : 0;
    const next = Math.min(now, was + back);
    persons.set(lotId, next);
    taken.set(ref, (taken.get(ref) ?? 0) + was - next);
  }
  return new Map([...persons].map(([lotId, n]) => [lotId, Math.max(0, n - shippedFrom(ctx, soLineId, lotId))] as const).filter(([, n]) => n > 0));
}

// --- who may take what ----------------------------------------------------------------------------------------------

/** What automatic picks go by: the named goods of a line, and what a lot has beside the goods named for other lines. */
export interface LotClaims {
  /** The lots named for a line with what is still to take, first to expire first. */
  own(soLineId: string): { lotId: string; lotNumber: string; qty: number }[];
  /** What this line may take from a lot; without a bound where nothing of it is named for another line. */
  free(soLineId: string, lotId: string): number;
  /** What of a lot is named for other lines. */
  others(soLineId: string, lotId: string): number;
  /** A line takes units of a lot: from its own named goods first. */
  use(soLineId: string, lotId: string, units: number): void;
}

/** The claims on one item's lots, or on every item's. While lots are not reserved nothing is claimed. */
export function lotClaims(ctx: WorkspaceContext, itemId: string | null): LotClaims {
  const sharing = lotSharing(ctx, itemId, { only: 'named' });
  const left = new Map([...sharing.lots.values()].map((l) => [l.lotId, l.goods]));
  const named = sharing.shares.map((s) => ({ ...s }));
  const others = (soLineId: string, lotId: string): number => named.reduce((n, s) => n + (s.lotId === lotId && s.soLineId !== soLineId ? s.named : 0), 0);
  return {
    own: (soLineId) =>
      named
        .filter((s) => s.soLineId === soLineId && s.named > 0)
        .map((s) => ({ lotId: s.lotId, lotNumber: sharing.lots.get(s.lotId)?.number ?? '', expiry: sharing.lots.get(s.lotId)?.expiry ?? null, qty: s.named }))
        .sort(byExpiry)
        .map(({ expiry: _e, ...s }) => s),
    others,
    free: (soLineId, lotId) => {
      const kept = others(soLineId, lotId);
      return kept === 0 ? Infinity : Math.max(0, (left.get(lotId) ?? 0) - kept);
    },
    use: (soLineId, lotId, units) => {
      left.set(lotId, (left.get(lotId) ?? 0) - units);
      const own = named.find((s) => s.soLineId === soLineId && s.lotId === lotId);
      if (own !== undefined) own.named = Math.max(0, own.named - units);
    },
  };
}

export interface ReservedForOther {
  code: 'lot_reserved_for_other';
  lotId: string;
  lotNumber: string;
  itemId: string;
  /** What is taken, and what of the lot is not named for another order. */
  qty: number;
  free: number;
  reserved: number;
  orders?: { salesOrderId: string; number: string; soLineId: string; qty: number }[];
  withheld?: 'read_sales';
}

/** The orders of these lines with their goods, or that they are withheld from this reader. */
export function whoHolds(ctx: WorkspaceContext, sharing: Pick<LotSharing, 'lines'>, held: readonly { soLineId: string; qty: number }[]): Pick<ReservedForOther, 'orders' | 'withheld'> {
  if (!ctx.capabilities.assert('read_sales').ok) return { withheld: 'read_sales' };
  const lineOf = new Map(sharing.lines.map((l) => [l.soLineId, l]));
  return { orders: held.flatMap((h) => { const l = lineOf.get(h.soLineId); return l === undefined ? [] : [{ salesOrderId: l.salesOrderId, number: l.number, soLineId: h.soLineId, qty: h.qty }]; }) };
}

/**
 * Goods named for another order that this act would take: one entry per lot, none while every lot has enough beside them.
 * `salesOrderId` is the order that takes the goods; a movement by hand has none.
 */
export function reservedForOther(ctx: WorkspaceContext, taken: readonly { lotId: string | null; units: number }[], salesOrderId: string | null): ReservedForOther[] {
  if (lotReservationMode(ctx) === 'off') return [];
  const units = new Map<string, number>();
  for (const t of taken) if (t.lotId !== null) units.set(t.lotId, (units.get(t.lotId) ?? 0) + t.units);
  const out: ReservedForOther[] = [];
  for (const [lotId, qty] of units) {
    const itemId = itemOfLot(ctx, lotId);
    if (itemId === undefined) continue;
    const sharing = lotSharing(ctx, itemId, { only: 'named' });
    const orderOf = new Map(sharing.lines.map((l) => [l.soLineId, l.salesOrderId]));
    const held = sharing.shares.filter((s) => s.lotId === lotId && orderOf.get(s.soLineId) !== salesOrderId).map((s) => ({ soLineId: s.soLineId, qty: s.named }));
    const reserved = held.reduce((n, h) => n + h.qty, 0);
    const lot = sharing.lots.get(lotId);
    if (reserved === 0 || lot === undefined || qty <= lot.goods - reserved) continue;
    out.push({ code: 'lot_reserved_for_other', lotId, lotNumber: lot.number, itemId, qty, free: lot.goods - reserved, reserved, ...whoHolds(ctx, sharing, held) });
  }
  return out;
}

export const reservedIsRefused = (ctx: WorkspaceContext): boolean => getSetting<string>(ctx, LOT_RESERVED_FOR_OTHER_SETTING) !== 'warn';

/** Said to somebody who takes goods by hand: the way is to release the lot at the order, there is no exception. */
export function reservedRefusal({ code, ...facts }: ReservedForOther): Result {
  return err(code, { ...facts, setting: LOT_RESERVED_FOR_OTHER_SETTING });
}

/** The lots a delivery note takes, all its lines together: the warnings, the refusal, and the reason that let them through. */
export function judgeReservedLots(
  ctx: WorkspaceContext,
  taken: readonly { lotId: string | null; units: number }[],
  salesOrderId: string,
  ask: { allowReservedLot?: unknown; overrideReason?: unknown },
): { refusal: Result } | { warnings: ReservedForOther[]; reason: string | null } {
  if (ask.allowReservedLot !== undefined && typeof ask.allowReservedLot !== 'boolean') return { refusal: err('invalid_input', { field: 'allowReservedLot' }) };
  const over = reservedForOther(ctx, taken, salesOrderId);
  const [first] = over;
  if (first === undefined || !reservedIsRefused(ctx)) return { warnings: over, reason: null };
  const { code, ...facts } = first;
  const lifted = liftOnce(ctx, { field: 'allowReservedLot', asked: ask.allowReservedLot, reason: ask.overrideReason }, err(code, { ...facts, lots: over, setting: LOT_RESERVED_FOR_OTHER_SETTING, overrideWith: 'allowReservedLot' }));
  return 'refusal' in lifted ? lifted : { warnings: over, reason: lifted.reason };
}

// --- what an order shows ----------------------------------------------------------------------------------------------

export interface LineLot {
  lotId: string;
  number: string;
  expiry: string | null;
  qty: number;
  from: 'named' | 'planned';
  /** A named lot that does not give all that was named: how much is missing, and why. */
  short?: number;
  reason?: 'held' | 'expired' | 'archived' | 'day_unreadable' | 'not_enough';
}

/** The lots of each open line of an order, and what no lot covers; no entry for a line without lots. */
export function lotsOfOrder(ctx: WorkspaceContext, salesOrderId: string): Map<string, { lots: LineLot[]; withoutLot: number }> {
  const out = new Map<string, { lots: LineLot[]; withoutLot: number }>();
  if (lotReservationMode(ctx) === 'off') return out;
  const items = ctx.store.db
    .prepare(
      `SELECT DISTINCT l.item_id AS id FROM so_line l JOIN item i ON i.workspace_id = l.workspace_id AND i.id = l.item_id
        WHERE l.workspace_id = ? AND l.sales_order_id = ? AND i.tracking_mode IN ('lot', 'lot_and_serial')`,
    )
    .all(ctx.workspaceId, salesOrderId) as { id: string }[];
  for (const { id } of items) {
    const lines = linesInTurn(ctx, id);
    const sharing = lotSharing(ctx, id, { lines });
    for (const line of lines.filter((l) => l.salesOrderId === salesOrderId && l.qty > 0)) out.set(line.soLineId, lotsOfLine(sharing, line));
  }
  return out;
}

export function lotsOfLine(sharing: LotSharing, line: { soLineId: string; qty: number }): { lots: LineLot[]; withoutLot: number } {
  const lots: (LineLot & { lotId: string })[] = [];
  const asks = sharing.asks.filter((a) => a.soLineId === line.soLineId && a.ask > 0);
  const shares = sharing.shares.filter((s) => s.soLineId === line.soLineId);
  const facts = (lotId: string): Pick<LineLot, 'lotId' | 'number' | 'expiry'> => ({ lotId, number: sharing.lots.get(lotId)?.number ?? '', expiry: sharing.lots.get(lotId)?.expiry ?? null });
  for (const a of asks) {
    const qty = shares.find((s) => s.lotId === a.lotId)?.named ?? 0;
    const short = a.ask - qty;
    lots.push({ ...facts(a.lotId), qty, from: 'named', ...(short > 0 ? { short, reason: sharing.lots.get(a.lotId)?.blocked ?? 'not_enough' } : {}) });
  }
  for (const s of shares) if (s.planned > 0) lots.push({ ...facts(s.lotId), qty: s.planned, from: 'planned' });
  lots.sort((a, b) => (a.from === b.from ? byExpiry(a, b) : a.from === 'named' ? -1 : 1));
  return { lots, withoutLot: line.qty - shares.reduce((n, s) => n + s.named + s.planned, 0) };
}
