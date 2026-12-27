/**
 * D352 (D02 §7f): what a buyer wants to know BEFORE an order goes out, in one read (`po_advice`):
 *
 *  - the last day to order and still have the goods on the day they are needed (`purchasing.order_by`, off);
 *  - whether the order is below the supplier's minimum (`purchasing.minimum_order`, silent without a minimum);
 *  - whether a few pieces more reach a cheaper price (`purchasing.break_hint_percent`, 0 = off).
 *
 * It answers for a stored draft, for a request (the day only) and for the lines on the screen. Unsaved lines are priced
 * by the function that prices a saved line, so the answer before and after saving is the same. Nothing is guessed: no
 * lead time gives no day, a line nobody has a price for gives no judgement of the minimum, another currency is named and
 * never converted. The read writes nothing.
 *
 * The minimum itself is kept and judged in `supplierMinimum.ts`.
 */

import type { WorkspaceContext } from '../context.js';
import { isUnitUnknown, likelySupplier, orderedLine, type RequestedLine } from '../procurement/requisitionOrder.js';
import { err, ok } from '../result.js';
import type { Result } from '../result.js';
import { resolveContactRef } from '../sales/contact.js';
import { getSetting } from '../settings/settings.js';
import { bookToday } from '../time/day.js';
import { leadTimeOf } from './leadTime.js';
import { agreedPlaces, placeOf, type AgreedPlace } from './linePlaces.js';
import { isRealIsoDay } from '../vat/dueDate.js';
import { factorOf, perOrderUnit, valueAt } from './orderUnit.js';
import type { MainUnitPrice } from './orderUnit.js';
import { lineMoneyOf, MILLI, priceIsUnknown } from './poLineMath.js';
import { contactExists, poNotFound, readItemRow, readPo, readPoLines } from './poShared.js';
import type { PoLineRow, PoRow } from './poShared.js';
import { agreedPlacesOf, resolveLines, unitsOnOrder } from './purchaseOrders.js';
import type { PoLineInput } from './purchaseOrders.js';
import { prepareCallOff } from './poW3.js';
import type { CallOffLineInput } from './poW3.js';
import { isBlanketOrder, minimumAdviceOf, netKnownOf } from './supplierMinimum.js';
import { nextPriceSteps, resolveSupplierPrice } from './supplierPrices.js';

const DAY_MS = 86_400_000;

export type OrderByMode = 'off' | 'calendar' | 'weekday';

// --- the last day to order --------------------------------------------------------------------------------------------

export interface OrderBy {
  neededOn: string | null;
  leadTimeDays: number | null;
  orderBy: string | null;
  /** The day has passed: ordered today, the goods come too late. */
  late: boolean;
  /** Why there is no day. Null when there is one. */
  reason: 'no_needed_day' | 'no_lead_time' | null;
}

/** `day` minus whole calendar days (the mirror of how an order adds its lead time). */
function dayBefore(day: string, days: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) - days * DAY_MS).toISOString().slice(0, 10);
}

/** Under `weekday` a Saturday or Sunday goes back to the Friday before it. */
function onWeekday(day: string): string {
  const w = new Date(`${day}T00:00:00Z`).getUTCDay();
  return w === 6 ? dayBefore(day, 1) : w === 0 ? dayBefore(day, 2) : day;
}

function orderByOf(ctx: WorkspaceContext, mode: OrderByMode, today: string, neededOn: string | null, leadTimeDays: number | null): OrderBy {
  if (neededOn === null) return { neededOn, leadTimeDays, orderBy: null, late: false, reason: 'no_needed_day' };
  if (leadTimeDays === null) return { neededOn, leadTimeDays, orderBy: null, late: false, reason: 'no_lead_time' };
  const day = dayBefore(neededOn, leadTimeDays + getSetting<number>(ctx, 'purchasing.order_by_safety_days'));
  const orderBy = mode === 'weekday' ? onWeekday(day) : day;
  return { neededOn, leadTimeDays, orderBy, late: orderBy < today, reason: null };
}

// --- the next price step ----------------------------------------------------------------------------------------------

export interface NextStep {
  /** The quantity of the step and what is missing, in the unit the line counts in (thousandths). */
  stepQtyMilli: number;
  missingQtyMilli: number;
  /** The price of one unit of the line from the step on, and the amount of the line then and now. */
  /**
   * The unit the quantity counts in, null and 1 for the main unit. Sent back with it: a line that names no unit takes the
   * one of its price, and 24 pieces would be saved as 24 cartons.
   */
  purchaseUnit: string | null;
  purchaseFactor: number;
  stepUnitPriceMicro: number;
  stepTotalRappen: number;
  lineTotalRappen: number;
  /** Negative: the larger quantity costs less in all. */
  differenceRappen: number;
}

/** One priced line, stored or on the screen. */
interface AdviceLine {
  position: number;
  /** D354 buy-places: its own place, else null. */
  locationId: string | null;
  lineId: string | null;
  itemId: string | null;
  qtyMilli: number;
  unit: string | null;
  factor: number;
  priceUnit: number;
  /** Null: nobody has a price. */
  unitPriceMicro: number | null;
  totalRappen: number | null;
  expectedOn: string | null;
  /** The price is agreed (a call-off of a framework agreement): the supplier's list says nothing about it. */
  agreed: boolean;
  /** D354: the place its agreement line names and whether the goods go elsewhere, else null. */
  place: AgreedPlace | null;
  /** An empty row of the form: the save leaves it out, so it is no line without a price. */
  empty?: boolean;
}

/**
 * The nearest higher step of the supplier's own prices that is cheaper per main unit than the line. `percent` is the most
 * that may be missing, as a share of the step.
 */
function nextStepOf(ctx: WorkspaceContext, a: { supplierContactId: string; currency: string; line: AdviceLine; percent: number; today: string }): NextStep | null {
  const { line } = a;
  if (line.itemId === null || line.agreed || line.unitPriceMicro === null || line.totalRappen === null || line.unitPriceMicro <= 0) return null;
  const mainMilli = line.qtyMilli * line.factor;
  const now: MainUnitPrice = { micro: line.unitPriceMicro, mainMilli: line.priceUnit * line.factor * MILLI };
  const whole = line.factor > 1 || readItemRow(ctx, line.itemId)?.track_stock === 1 || line.qtyMilli % MILLI === 0;
  for (const step of nextPriceSteps(ctx, { supplierContactId: a.supplierContactId, itemId: line.itemId, day: a.today, mainMilli })) {
    const exact = Math.ceil(step.fromMilli / line.factor);
    const stepQtyMilli = whole ? Math.ceil(exact / MILLI) * MILLI : exact;
    // The share is of what would really be ordered: five cartons, not the 50 pieces they reach.
    if ((stepQtyMilli - line.qtyMilli) * 100 > a.percent * stepQtyMilli) return null;
    if (step.currency !== a.currency || !cheaper(step.price, now)) continue;
    // Rounded up to whole units it may reach one step more: the price is the one that quantity is ordered at.
    const hit = resolveSupplierPrice(ctx, { supplierContactId: a.supplierContactId, itemId: line.itemId, at: a.today, qty: (stepQtyMilli * line.factor) / MILLI });
    if (hit === null || hit.price === null || hit.currency !== a.currency || !cheaper(hit.price, now)) continue;
    const stepTotalRappen = valueAt(hit.price, stepQtyMilli * line.factor);
    return {
      stepQtyMilli,
      missingQtyMilli: stepQtyMilli - line.qtyMilli,
      purchaseUnit: line.unit,
      purchaseFactor: line.factor,
      stepUnitPriceMicro: perOrderUnit(hit.price, line.factor),
      stepTotalRappen,
      lineTotalRappen: line.totalRappen,
      differenceRappen: stepTotalRappen - line.totalRappen,
    };
  }
  return null;
}

/** Is `a` cheaper per main unit than `b`? Exact, no division. */
function cheaper(a: MainUnitPrice, b: MainUnitPrice): boolean {
  return BigInt(a.micro) * BigInt(b.mainMilli) < BigInt(b.micro) * BigInt(a.mainMilli);
}

// --- po_advice --------------------------------------------------------------------------------------------------------

export interface PoAdviceInput {
  poId?: string;
  requisitionId?: string;
  supplierContactId?: string;
  currency?: string;
  /** The day the goods are needed, as typed on the order. */
  expectedOn?: string | null;
  locationId?: string | null;
  /** `customer`: straight to a customer, so no place is compared. Left out, the draft says it (`draftPoId`). */
  deliverToKind?: string | null;
  /** The order's day (default today): an agreement that starts later prices a call-off of that day. */
  orderDate?: string | null;
  /** The draft these lines are being edited on: the request it came from says when the goods are needed. */
  draftPoId?: string;
  /** The lines call off this agreement: they cost what it says. */
  blanketId?: string | null;
  lines?: PoLineInput[];
}

interface AdviceSubject {
  supplierContactId: string;
  currency: string;
  locationId: string | null;
  neededOn: string | null;
  blanket: boolean;
  netRappen: number | null;
  lines: AdviceLine[];
}

const readDay = (v: unknown): string | null => (typeof v === 'string' && isRealIsoDay(v.slice(0, 10)) ? v.slice(0, 10) : null);

/** The day on the screen: none, or a real one (2026-02-31 is no day). */
function badDay(input: PoAdviceInput): string | null {
  const bad = (v: unknown): boolean => v !== undefined && v !== null && v !== '' && readDay(v) === null;
  if (bad(input.expectedOn)) return 'expectedOn';
  if (bad(input.orderDate)) return 'orderDate';
  const i = Array.isArray(input.lines) ? input.lines.findIndex((l) => bad(l.expectedOn)) : -1;
  return i < 0 ? null : `lines[${i}].expectedOn`;
}

/** The day the requests this order was made from need the goods: the earliest. The link is the conversion's own row. */
function requestDayOf(ctx: WorkspaceContext, poId: string): string | null {
  const row = ctx.store.db
    .prepare(
      `SELECT MIN(r.needed_by) AS day FROM requisition_conversion c
         JOIN requisition r ON r.id = c.requisition_id AND r.workspace_id = c.workspace_id
        WHERE c.workspace_id = ? AND c.purchase_order_id = ?`,
    )
    .get(ctx.workspaceId, poId) as { day: string | null } | undefined;
  return readDay(row?.day);
}

function storedSubject(ctx: WorkspaceContext, po: PoRow): AdviceSubject {
  const x = po as PoRow & { expected_on_manual?: number | null; location_id?: string | null };
  const rows = readPoLines(ctx, po.id) as (PoLineRow & { expected_on?: string | null; purchase_unit?: string | null; purchase_factor?: number | null; blanket_line_id?: string | null })[];
  const places = agreedPlacesOf(ctx, po, rows);
  return {
    supplierContactId: po.supplier_contact_id,
    currency: po.currency,
    locationId: x.location_id ?? null,
    // A day TILL worked out from the lead time is no day anybody needs the goods.
    neededOn: (x.expected_on_manual === 1 ? readDay(po.expected_on) : null) ?? requestDayOf(ctx, po.id),
    blanket: isBlanketOrder(po),
    netRappen: netKnownOf(ctx, po),
    lines: rows.map((l, i) => {
      const m = lineMoneyOf(l);
      const unknown = priceIsUnknown(l);
      return {
        position: i + 1,
        locationId: placeOf(l),
        lineId: l.id,
        itemId: l.item_id,
        qtyMilli: m.qtyMilli,
        unit: l.purchase_unit ?? null,
        factor: factorOf(l.purchase_factor),
        priceUnit: m.priceUnit,
        unitPriceMicro: unknown ? null : m.unitPriceMicro,
        totalRappen: unknown ? null : m.lineTotalRappen,
        expectedOn: readDay(l.expected_on),
        agreed: (l.blanket_line_id ?? null) !== null,
        place: places[i] ?? null,
      };
    }),
  };
}

/**
 * The lines on the screen, each priced on its own by the pricing of a saved line. A line that cannot be read yet (no
 * quantity, a price without a rate) has no price here, so nothing is said about it.
 */
function screenSubject(ctx: WorkspaceContext, input: PoAdviceInput, supplierContactId: string): AdviceSubject {
  const currency = typeof input.currency === 'string' && input.currency !== '' ? input.currency : 'CHF';
  const locationId = typeof input.locationId === 'string' && input.locationId !== '' ? input.locationId : null;
  const typed: CallOffLineInput[] = Array.isArray(input.lines) ? (input.lines as CallOffLineInput[]) : [];
  // A call-off costs what its agreement says, by the pricing of the save. One that cannot be read has no price here.
  const callOff = typeof input.blanketId === 'string' && input.blanketId !== '' ? prepareCallOff(ctx, { blanketId: input.blanketId, supplierContactId, orderDate: readDay(input.orderDate) ?? bookToday(ctx), currency, standing: true }, typed) : null;
  // As the save: a purchase unit the draft or its agreement already carries stays readable after the setting went off.
  const knownUnits = unitsOnOrder([input.draftPoId, input.blanketId].flatMap((id) => (typeof id === 'string' && readPo(ctx, id) !== undefined ? readPoLines(ctx, id) : [])));
  const stated = callOff?.ok === true ? (callOff as unknown as { lines: CallOffLineInput[] }).lines : typed;
  const drafted = typeof input.draftPoId === 'string' ? (readPo(ctx, input.draftPoId) as (PoRow & { deliver_to_kind?: string | null }) | undefined) : undefined;
  const places = agreedPlaces(
    ctx,
    { blanketId: callOff?.ok === true ? (input.blanketId as string) : null, locationId, deliverToKind: input.deliverToKind !== undefined ? input.deliverToKind : (drafted?.deliver_to_kind ?? null) },
    stated.map((l) => ({ blanketLineId: l.blanketLineId ?? null, locationId: placeOf({ location_id: l.locationId }) })),
  );
  const lines = stated.map((l, i): AdviceLine => {
    const itemId = typeof l.itemId === 'string' && l.itemId !== '' ? l.itemId : null;
    // `carried`: a block or a VAT code never stops the advice; the save says it.
    const priced = resolveLines(ctx, supplierContactId, currency, [{ ...l, taxCode: 'none', projectId: null }], { carried: true, day: bookToday(ctx), locationId, knownUnits });
    const r = priced.ok ? (priced as unknown as { lines: { qtyMilli: number; unitPriceMicro: number; priceUnit: number; lineTotalRappen: number; priceSource: string; purchaseUnit: string | null; purchaseFactor: number | null }[] }).lines[0] : undefined;
    const known = r !== undefined && r.priceSource !== 'unknown' && callOff?.ok !== false;
    return {
      position: i + 1,
      locationId: placeOf({ location_id: l.locationId }),
      lineId: null,
      itemId,
      qtyMilli: r?.qtyMilli ?? 0,
      unit: r?.purchaseUnit ?? null,
      factor: factorOf(r?.purchaseFactor),
      priceUnit: r?.priceUnit ?? 1,
      unitPriceMicro: known ? r.unitPriceMicro : null,
      totalRappen: known ? r.lineTotalRappen : null,
      expectedOn: readDay(l.expectedOn),
      agreed: typeof l.blanketLineId === 'string' && l.blanketLineId !== '',
      place: places[i] ?? null,
      empty: Object.keys(l).length === 0,
    };
  });
  const counted = lines.filter((l) => l.empty !== true);
  const netRappen = counted.some((l) => l.totalRappen === null) ? null : counted.reduce((n, l) => n + (l.totalRappen as number), 0);
  return { supplierContactId, currency, locationId, neededOn: readDay(input.expectedOn) ?? (typeof input.draftPoId === 'string' ? requestDayOf(ctx, input.draftPoId) : null), blanket: false, netRappen, lines };
}

/** The earliest day of the lines that have one; with none, the first reason. */
function earliest(days: OrderBy[]): OrderBy | null {
  return days.reduce<OrderBy | null>((best, d) => (best === null || (d.orderBy !== null && (best.orderBy === null || d.orderBy < best.orderBy)) ? d : best), null);
}

function requisitionAdvice(ctx: WorkspaceContext, requisitionId: string, mode: OrderByMode, today: string): Result {
  const req = ctx.store.db.prepare('SELECT id, needed_by FROM requisition WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, requisitionId) as
    | { id: string; needed_by: string }
    | undefined;
  if (req === undefined) return err('not_found', { requisitionId });
  const rows = ctx.store.db
    .prepare('SELECT id, line_no, item_id, qty_milli - converted_qty_milli AS open_milli, uom, uom_factor, estimated_unit_cost_rappen, preferred_supplier_id, price_rappen, price_main_milli, price_unknown FROM requisition_line WHERE workspace_id = ? AND requisition_id = ? AND qty_milli > converted_qty_milli ORDER BY line_no, id')
    .all(ctx.workspaceId, req.id) as (RequestedLine & { id: string; line_no: number; open_milli: number })[];
  // The lead time of what the order would carry: ten cartons are 120 pieces. Null: nobody knows the unit.
  const leadOf = (l: (typeof rows)[number]): number | null => {
    const supplierContactId = likelySupplier(ctx, l);
    const o = orderedLine(ctx, supplierContactId, l, l.open_milli);
    if (isUnitUnknown(o)) return null;
    const mainMilli = (o.members.qtyMilli ?? (o.members.qty ?? 0) * MILLI) * factorOf(o.members.purchaseFactor);
    return leadTimeOf(ctx, { itemId: l.item_id, supplierContactId, locationId: null, mainMilli });
  };
  const lines = rows.map((l) => ({
    position: l.line_no,
    lineId: l.id,
    itemId: l.item_id,
    orderBy: mode === 'off' ? null : orderByOf(ctx, mode, today, readDay(req.needed_by), leadOf(l)),
    nextStep: null,
  }));
  return ok({ requisitionId: req.id, orderBy: earliest(lines.flatMap((l) => (l.orderBy === null ? [] : [l.orderBy]))), minimum: null, lines });
}

/** The three answers for one draft, one request or the lines on the screen. A read: it writes nothing. */
export function poAdvice(ctx: WorkspaceContext, input: PoAdviceInput): Result {
  const capable = ctx.capabilities.assert('read_master_data');
  if (!capable.ok) return capable;
  const mode = getSetting<OrderByMode>(ctx, 'purchasing.order_by');
  const today = bookToday(ctx);
  const given = (v: unknown): v is string => typeof v === 'string' && v !== '';
  if (given(input.requisitionId)) return requisitionAdvice(ctx, input.requisitionId, mode, today);
  let subject: AdviceSubject;
  if (given(input.poId)) {
    const po = readPo(ctx, input.poId);
    if (po === undefined) return poNotFound(input.poId);
    // The questions are asked before an order goes out; afterwards the answers would describe another day.
    if (po.status !== 'draft') return ok({ poId: po.id, orderBy: null, minimum: null, lines: [] });
    subject = storedSubject(ctx, po);
  } else {
    const contact = contactExists(ctx, input.supplierContactId) ? resolveContactRef(ctx, input.supplierContactId) : null;
    if (contact === null) return err('invalid_reference', { supplierContactId: input.supplierContactId });
    const odd = Array.isArray(input.lines) ? input.lines.findIndex((l) => typeof l !== 'object' || l === null || Array.isArray(l)) : -1;
    if (odd >= 0) return err('invalid_input', { field: `lines[${odd}]` });
    const day = badDay(input);
    if (day !== null) return err('invalid_input', { field: day, expected: 'YYYY-MM-DD' });
    subject = screenSubject(ctx, input, contact.id);
  }
  const breaksOn = getSetting<string>(ctx, 'purchasing.price_breaks') === 'on';
  const percent = breaksOn ? getSetting<number>(ctx, 'purchasing.break_hint_percent') : 0;
  const lines = subject.lines.map((line) => ({
    position: line.position,
    lineId: line.lineId,
    itemId: line.itemId,
    orderBy:
      mode === 'off' || subject.blanket || line.itemId === null
        ? null
        : orderByOf(ctx, mode, today, line.expectedOn ?? subject.neededOn, leadTimeOf(ctx, { itemId: line.itemId, supplierContactId: subject.supplierContactId, locationId: line.locationId ?? subject.locationId, mainMilli: line.qtyMilli * line.factor })),
    nextStep: percent > 0 && !subject.blanket && line.qtyMilli > 0 ? nextStepOf(ctx, { supplierContactId: subject.supplierContactId, currency: subject.currency, line, percent, today }) : null,
    ...(line.place ?? {}),
  }));
  return ok({
    ...(given(input.poId) ? { poId: input.poId } : {}),
    orderBy: earliest(lines.flatMap((l) => (l.orderBy === null ? [] : [l.orderBy]))),
    minimum: subject.blanket || subject.lines.length === 0 ? null : minimumAdviceOf(ctx, subject.supplierContactId, subject.currency, subject.netRappen),
    lines,
  });
}
