/**
 * J03, the PURE inventory valuation calculators (OP12). This file has no `ctx`, opens no database and
 * calls no clock: it takes a snapshot of J02 movements and returns the value of what is left. That is
 * the whole point of the split. The money arithmetic can be read, and refuted, without a store in
 * scope, and every §H-TENANT filter lives one file over in `valuationPolicy.ts`, which is the only
 * half that touches SQL.
 *
 * WHAT THIS PRODUCES IS A BALANCE-SHEET FIGURE. J03 never posts: J06 takes these numbers to A02. But
 * the number it takes is decided here, so the four rules below are load-bearing.
 *
 *  (1) NO FLOATING POINT, ANYWHERE. Every intermediate is an integer Rappen or an exact `bigint`
 *      ratio. `commercialRound` divides two bigints half-away-from-zero, so a quantity times a cost
 *      cannot silently lose precision above 2^53 the way `number` arithmetic would.
 *  (2) ROUNDING HAPPENS ONCE PER REPORTED FIGURE AND NEVER FEEDS ANOTHER. The weighted-average total
 *      is the EXACT cost pool scaled to the quantity, not `qty x roundedUnitCost`: rounding a unit
 *      cost by half a Rappen and then multiplying by 10'000 units is CHF 50 of drift in a filed
 *      figure. FIFO totals exactly by construction (a sum of layer qty x layer cost, no division at
 *      all), so exact-total is also the only way the two methods mean the same thing by "the value".
 *  (3) AN IMPOSSIBLE INPUT IS REFUSED, NOT COMPUTED. A negative unit cost, a negative on-hand, a
 *      missing standard cost: each returns a value of zero WITH a `reason`, never an arithmetic
 *      answer derived from corrupt input and never a silent clamp.
 *  (4) THE OR 960c CLAMP IS COMPULSORY. "Liegt ... der Veräusserungswert unter Berücksichtigung noch
 *      anfallender Kosten am Bilanzstichtag unter den Anschaffungs- oder Herstellungskosten, so muss
 *      dieser Wert eingesetzt werden." A lower value a person stated, or one supplied to this call, is
 *      used (`applyWriteDowns`). There is no flag that turns that off. It is surfaced, never posted.
 *
 * OR 960a Abs. 2's cost cap (a later valuation may not exceed acquisition cost) is STRUCTURAL here
 * rather than checked: no path below can return more than the cost pool, because the only inputs to a
 * value are movement unit costs, a standard cost the operator set, and a clamp that can only lower.
 */

/**
 * §H-ENUM, the valuation methods. The registry point: a localisation or industry pack adding a method
 * adds it here and nowhere else, and `test/style/studio-mirrors-engine-enums.test.mjs` holds the
 * Studio picker to this list.
 */
export const VALUATION_METHODS = ['weighted_average', 'fifo', 'standard_cost'] as const;
export type ValuationMethod = (typeof VALUATION_METHODS)[number];
const METHOD_SET: ReadonlySet<string> = new Set(VALUATION_METHODS);

/** The methods a fresh workspace may choose. `standard_cost` is registered but off until asked for. */
export const DEFAULT_ENABLED_METHODS: readonly ValuationMethod[] = ['weighted_average', 'fifo'];

/** The method a workspace that has never recorded an assignment values at. */
export const BUILTIN_DEFAULT_METHOD: ValuationMethod = 'weighted_average';

/**
 * D01 wrote `weighted_avg` (OP2, `core/stock/enums.ts`). It is accepted as a READ-TIME alias so a
 * pre-J03 valuation run resolves, and it is never written: `normaliseMethod` is the only door in, so
 * there is no dual storage to keep in step.
 */
export function normaliseMethod(key: unknown): ValuationMethod | undefined {
  if (typeof key !== 'string') return undefined;
  if (key === 'weighted_avg') return 'weighted_average';
  return METHOD_SET.has(key) ? (key as ValuationMethod) : undefined;
}

export function isValuationMethod(x: unknown): x is ValuationMethod {
  return typeof x === 'string' && METHOD_SET.has(x);
}

/** Whether a method cannot be valued without a per-item standard cost. */
export function requiresStandardCost(method: ValuationMethod): boolean {
  return method === 'standard_cost';
}

// --- the shapes ---------------------------------------------------------------------------------

/** One J02 movement, reduced to what a valuation needs. `movedAt` is a DATE (`YYYY-MM-DD`). */
export interface MovementLine {
  id: string;
  movedAt: string;
  qty: number;
  unitCostMinor: number | null;
  /**
   * I03 cost-adjustment seam: the signed Rappen a `landed_cost` movement carries. Null on every
   * quantity-moving movement. Folded into the value (weighted-average pool, FIFO referenced layer,
   * standard-cost variance) WITHOUT changing quantity, see `tally` and `landedForLayers`.
   */
  costAmountMinor: number | null;
  /** I03: the receipt movement a `landed_cost` movement adjusts, so cost follows the goods. */
  refMovementId: string | null;
  /**
   * The EXACT Rappen cost of the whole inbound quantity (`stock_movement.total_cost_minor`), carried when the
   * writer knows a figure `qty x unitCostMinor` cannot state: an I02 receipt line priced below one Rappen, 10'000
   * at CHF 0.1235, is 123'500 Rappen where the whole-Rappen unit cost 12 says 120'000. Read only beside a non-null
   * `unitCostMinor`. Null or absent: the old `qty x unitCostMinor`.
   */
  totalCostMinor?: number | null;
  movementType: string;
  locationId: string;
  /**
   * The id that binds the two legs of a transfer. J02 writes a real `transfer_group_id`; D01's older
   * pairs have none, so the policy layer synthesises one from the `X` / `X#in` idempotency-key
   * convention both verbs use. Null on everything that is not a transfer leg.
   */
  transferGroupId: string | null;
  /**
   * On the movement that takes a goods receipt back whole (I02 US-I02.4): the receipt it takes back, as the document's own
   * line keeps the two. The pair is read as goods that never came (`cancellations`). Null or absent on everything else.
   */
  takesBackReceiptId?: string | null;
  /** The lot and serial the movement names (null for an untracked item). A cancelling pair matches on both. */
  lotId?: string | null;
  serialId?: string | null;
}

/**
 * One item's stream, filtered to `movedAt <= asOf` and sorted by `(movedAt, created_at, id)`.
 *
 * THE STREAM IS ALWAYS THE WHOLE ITEM'S, ACROSS EVERY LOCATION, even when only one location is being
 * valued. That is not an oversight: a `transfer_in` carries no cost of its own, and the only place its
 * cost basis exists is in the layers its paired `transfer_out` consumed at the OTHER end. Filter the
 * stream in SQL and that partner disappears, and with it the cost of everything that ever moved
 * between locations. `locationId` below says which location to REPORT, never which rows to read.
 */
export interface ItemSnapshot {
  itemId: string;
  itemName: string;
  method: ValuationMethod;
  standardCostMinor: number | null;
  movements: MovementLine[];
  /** Report this location only. Null (the default) reports the item across every location. */
  locationId?: string | null;
  /** The write-downs standing on the item at the cut-off (`writedownFacts.ts`). Empty or absent: none. */
  writeDowns?: readonly WriteDownStatement[];
}

/**
 * What a person stated (J06 §11): from `since` on, this quantity of the item (null: all of it), at this place and of this
 * lot when named, is worth at most `unitValueMinor` per unit. No movement changes it.
 */
export interface WriteDownStatement {
  id: string;
  locationId: string | null;
  lotId: string | null;
  qty: number | null;
  unitValueMinor: number;
  /** The balance day it was made for (`YYYY-MM-DD`). */
  since: string;
  /** Its place among the statements of that day: the higher number was recorded later. */
  seq: number;
}

/** A statement as one valuation used it: the units it counts for, and how much it took off. */
export interface AppliedWriteDown extends WriteDownStatement {
  coveredQty: number;
  reductionMinor: number;
  /** Units it would cover, had a wider statement made later not set them lower. */
  boundQty: number;
  /** The narrower statements it took units from, because it was made later and is lower. */
  binds: string[];
  /** The narrower statements that keep their units although this one is about them too. */
  passes: string[];
}

/** What became of a value given to one valuation (`netRealisableValueMinor`). It never stays without an answer. */
export interface GivenValue {
  unitValueMinor: number;
  lowers: boolean;
  /** Why it changed nothing, null when it lowers the figure. */
  reason: 'value_not_below_cost' | 'narrower_write_down_stands' | 'already_stands' | 'nothing_to_write_down' | 'write_down_stands' | 'invalid_net_realisable_value' | null;
  /** The statement for all of the item it stands in for. */
  replaces: WriteDownStatement | null;
  binds: string[];
  passes: string[];
}

/** A FIFO cost layer: an inbound movement's unconsumed remainder. */
export interface CostLayer {
  sourceMovementId: string;
  receiptDate: string;
  originalQty: number;
  remainingQty: number;
  unitCostMinor: number;
  /**
   * The exact Rappen value of `remainingQty`, present only when the source movement stated a total that
   * `qty x unitCostMinor` does not reach (see `MovementLine.totalCostMinor`). Absent, the layer is worth
   * `remainingQty x unitCostMinor`, as every layer was before. Read it through `layerValueMinor`.
   */
  valueMinor?: number;
}

/** What a layer is worth: its exact carried value when it has one, else `remainingQty x unitCostMinor`. */
export function layerValueMinor(l: Pick<CostLayer, 'remainingQty' | 'unitCostMinor' | 'valueMinor'>): bigint {
  return l.valueMinor !== undefined ? BigInt(l.valueMinor) : BigInt(l.remainingQty) * BigInt(l.unitCostMinor);
}

/** The exact cost an inbound movement brings in: its stated total, else `qty x unitCostMinor` (null: uncosted). */
function inboundCost(m: MovementLine): bigint | null {
  if (m.unitCostMinor === null) return null;
  if (m.totalCostMinor !== null && m.totalCostMinor !== undefined) return BigInt(m.totalCostMinor);
  return BigInt(m.qty) * BigInt(m.unitCostMinor);
}

/**
 * The share of a carried layer value that `take` of its `remaining` units take with them. Rounded once
 * (commercially) on the proportional share, and the LAST units out take whatever is left, so the remainder
 * rides on the last unit and a layer that empties leaves exactly 0: 10'000 units worth 123'500 issued 3 and
 * then 9'997 take 37 and 123'463, never 37 x something that drifts.
 */
function shareOf(value: number, remaining: number, take: number): number {
  if (take >= remaining) return value;
  return commercialRound(BigInt(value) * BigInt(take), BigInt(remaining));
}

export interface ValuationContext {
  asOf: string;
  /** Per unit, OR 960c: the Veräusserungswert LESS the costs still to be incurred. */
  netRealisableValueMinor?: number | null;
}

export interface ValuationResult {
  itemId: string;
  itemName: string;
  asOf: string;
  method: ValuationMethod;
  /** The location reported, or null for the item across every location. */
  locationId: string | null;
  qtyOnHand: number;
  costedQty: number;
  uncostedQty: number;
  unitCostMinor: number | null;
  totalValueMinor: number;
  layers: CostLayer[];
  lcmApplied: boolean;
  /** How far below its cost the position stands. Cost = `totalValueMinor + writeDownMinor`, always. */
  writeDownMinor: number;
  /** `standing`: the recorded write-downs decided it. `input`: this call's net realisable value lowered it. */
  writeDownSource: 'standing' | 'input' | null;
  /** The statements this figure was worked out with, narrowest first. On a row per place: those that lower it. */
  writeDowns: AppliedWriteDown[];
  /** Null when no value was given to this call. */
  givenValue: GivenValue | null;
  varianceMinor: number | null;
  reason: string | null;
  warnings: string[];
  /**
   * The movements whose quantity arrived with no cost snapshot. Computing this and then dropping it
   * was the reason an operator could not see WHY a figure looked light: the bare `missing_unit_cost`
   * warning said that something was uncosted without saying what, which is exactly the diagnostic the
   * transfer defect needed. Empty unless `missing_unit_cost` is among the warnings.
   */
  missingCostMovementIds: string[];
  /**
   * How the location figure was arrived at, and it is not decoration (owner decision, 2026-08-11).
   *
   * `direct`  the figure was computed from this scope's own movements. Always the case at item level.
   *           For FIFO at a location it holds while the location rows really are additive, which they
   *           stop being when one location is net short or the item position has been written down;
   *           in either case the rows are reconciled by allocation and say so.
   * `allocated` the figure is this location's SHARE of the item's figure. Weighted average has ONE
   *           cost pool per item by definition, so a location cannot be valued on its own receipts
   *           without inventing a second pool: value each location on its own average and the rows
   *           stop summing to the item total, which would let a display toggle move the workspace
   *           inventory figure. A per-location weighted average is therefore a decomposition, never
   *           an independent valuation, and this field says so rather than leaving a reader to assume.
   */
  valuationBasis: 'direct' | 'allocated';
  explanation: string;
}

// --- exact money arithmetic ---------------------------------------------------------------------

/**
 * Divide two bigints and round HALF AWAY FROM ZERO (commercial rounding, P2). The
 * `roundHalfAwayFromZero` shape A06/A07/A14 already use, widened to bigint so `qty x cost` cannot
 * exceed what the arithmetic can represent: at `number` precision a 2'000'000-unit position at
 * CHF 50'000'000 a unit would start losing whole Rappen, and a silent loss of precision in a
 * balance-sheet figure is precisely what P2 exists to forbid.
 *
 * `Math.round` is NOT this function: it rounds half toward +Infinity, so it disagrees on every
 * negative half (`Math.round(-0.5)` is `-0`, commercial rounding gives `-1`). Valuation figures reach
 * zero from both sides (a write-down, a variance), so the difference is not academic.
 */
export function commercialRound(numerator: bigint, denominator: bigint): number {
  if (denominator === 0n) throw new Error('valuation: division by zero');
  let n = numerator;
  let d = denominator;
  if (d < 0n) {
    n = -n;
    d = -d;
  }
  const negative = n < 0n;
  const abs = negative ? -n : n;
  // (2*abs + d) / (2*d) is floor(abs/d + 1/2), which is half-UP on the magnitude, and applying the
  // sign afterwards makes it half-AWAY-FROM-ZERO.
  const rounded = (2n * abs + d) / (2n * d);
  const signed = negative ? -rounded : rounded;
  return Number(signed);
}

// --- FIFO layers --------------------------------------------------------------------------------

const TRANSFER_TYPES: ReadonlySet<string> = new Set(['transfer_in', 'transfer_out']);

/** A layer with its creation order, so the item-level view can merge the per-location queues. */
interface SeqLayer extends CostLayer {
  seq: number;
}

/** Take `demand` units off the front of a queue, returning what came off and what could not. */
function consume(queue: SeqLayer[], demand: number): { taken: SeqLayer[]; unmet: number } {
  const taken: SeqLayer[] = [];
  let left = demand;
  while (left > 0 && queue.length > 0) {
    const oldest = queue[0] as SeqLayer;
    const take = Math.min(oldest.remainingQty, left);
    // A layer carrying an exact value gives up its proportional share and keeps the rest, so it empties to 0.
    const slice: SeqLayer = { ...oldest, originalQty: take, remainingQty: take };
    if (oldest.valueMinor !== undefined) {
      const share = shareOf(oldest.valueMinor, oldest.remainingQty, take);
      oldest.valueMinor -= share;
      slice.valueMinor = share;
    }
    oldest.remainingQty -= take;
    left -= take;
    taken.push(slice);
    if (oldest.remainingQty === 0) queue.shift();
  }
  return { taken, unmet: left };
}

export interface LocationLayers {
  /** The remaining layers per location, oldest first within each. */
  byLocation: Map<string, CostLayer[]>;
  /** Every remaining layer across all locations, oldest first. The item-level view. */
  merged: CostLayer[];
  /** Outbound demand that outlived the layers, anywhere. */
  shortfall: number;
  /**
   * The same figure PER LOCATION. A location-scoped result must answer for its own shortfall and no
   * one else's: before this existed the item-wide number was applied to every location, so a store
   * holding 100 fully costed units reported `insufficient_layers` because a DIFFERENT store had gone
   * short, and an empty location said `insufficient_layers` where the truth was `zero_quantity`. The
   * value was right and the reason lied, which is the worse of the two failures to ship.
   */
  shortfallByLocation: Map<string, number>;
  /** Movement ids of transfer legs whose two halves were both present and handled as a pair. */
  pairedLegIds: Set<string>;
  /** For a paired `transfer_in`, what it inherited. Keyed by that leg's movement id. */
  inheritedByLeg: Map<string, CostLayer[]>;
  /** Units of a paired `transfer_in` that came on the strength of a cancelled receipt and left again: no cost is missing. */
  passedThroughByLeg: Map<string, number>;
  /** Transfer legs whose partner is missing from the stream, handled as ordinary movements. */
  orphanTransferLegIds: string[];
  /** Paired transfer legs that carried a `unit_cost_minor`, which valuation deliberately ignores. */
  ignoredTransferCostLegIds: string[];
  /** D01 §11: the quantity of each outbound movement that a linked return cancels, keyed by the issue id. */
  cancelledByIssue: Map<string, number>;
  /** D01 §11: the returns read as the cancelling half of a pair (no layer, no pool cost). */
  cancellingReturnIds: Set<string>;
  /** I02 US-I02.4: a cancelled receipt and the movement that took it back, by id: neither a purchase nor an issue. */
  neverCameIds: Set<string>;
  /** D01 §11: returns that name an issue they cannot cancel, read as ordinary inbounds and warned. */
  unpairedCancellationIds: string[];
  /** US-J02.9: the layers each outbound movement that is no transfer took, in the order they were taken. */
  takenByIssue: Map<string, CostLayer[]>;
}

/** The pairing of issues with the returns that cancel them (D01 §11), read once per stream. */
export interface Cancellations {
  cancelledByIssue: Map<string, number>;
  cancellingReturnIds: Set<string>;
  neverCameIds: Set<string>;
  unpairedCancellationIds: string[];
}

const NOT_CANCELLABLE: ReadonlySet<string> = new Set(['transfer_in', 'transfer_out', 'landed_cost']);

/**
 * D01 §11, the CANCELLING PAIR. A delivery-note reversal books a `return` that names the issue it cancels in
 * `refMovementId` (only the engine writes that link). Read like a transfer pair: once both rows lie inside the
 * stream (the stream is already cut at `asOf`), the issue's quantity is reduced by its linked returns AT THE
 * ISSUE'S OWN PLACE, and the returns open no layer and add no cost to the pool. Every method then values the book
 * exactly as if the cancelled quantity had never left. A return is paired only when it is a positive `return` of
 * the same location, lot and serial as an outbound non-transfer movement in the stream, and the linked returns
 * do not exceed the issue's quantity (in stream order); anything else stays an ordinary inbound and is named in
 * `unpairedCancellationIds` (warning `unpaired_cancellation`). A return whose issue lies after `asOf` (or outside
 * the stream) is unpaired too, which is right: before the pair is complete the book showed the goods out.
 * A return without a link (every return booked before this rule) is an ordinary inbound, as it was read and posted.
 * The adjustment that takes a negative adjustment back carries the same link since 22.12.2026 and is read the same way:
 * before, FIFO lost the cost layer the miscount had consumed. One booked earlier has no link and stays as it was read.
 *
 * A CANCELLED GOODS RECEIPT is the same the other way round (`takesBackReceiptId`): the receipt opens no layer and adds
 * nothing to the pool, and the movement that takes it back consumes nothing. Read as a purchase and an ordinary issue, the
 * cancelled price stayed in the average for good, and FIFO gave up older goods and kept the cancelled ones. Goods sold
 * or moved before the cancelling were then goods of the receipts that stand (`buildLayersByLocation`). Only the whole receipt at its own place, lot and
 * serial is a pair; anything else stays what it was and is warned about.
 */
export function cancellations(movements: readonly MovementLine[]): Cancellations {
  const byId = new Map<string, MovementLine>();
  for (const m of movements) byId.set(m.id, m);
  const cancelledByIssue = new Map<string, number>();
  const cancellingReturnIds = new Set<string>();
  const neverCameIds = new Set<string>();
  const unpairedCancellationIds: string[] = [];
  for (const m of movements) {
    if (m.takesBackReceiptId !== null && m.takesBackReceiptId !== undefined) {
      const receipt = byId.get(m.takesBackReceiptId);
      const whole =
        receipt !== undefined &&
        receipt.movementType === 'receipt' &&
        receipt.qty > 0 &&
        receipt.qty === -m.qty &&
        receipt.locationId === m.locationId &&
        (receipt.lotId ?? null) === (m.lotId ?? null) &&
        (receipt.serialId ?? null) === (m.serialId ?? null) &&
        !neverCameIds.has(receipt.id);
      if (whole) neverCameIds.add((receipt as MovementLine).id).add(m.id);
      else unpairedCancellationIds.push(m.id);
      continue;
    }
    if ((m.movementType !== 'return' && m.movementType !== 'adjustment') || m.refMovementId === null || m.refMovementId === undefined) continue;
    // Goods counted in by mistake and taken out again leave like any issue: only goods that come back are a pair.
    if (m.movementType === 'adjustment' && m.qty <= 0) continue;
    const issue = byId.get(m.refMovementId);
    const matches =
      issue !== undefined &&
      m.qty > 0 &&
      issue.qty < 0 &&
      !NOT_CANCELLABLE.has(issue.movementType) &&
      issue.locationId === m.locationId &&
      (issue.lotId ?? null) === (m.lotId ?? null) &&
      (issue.serialId ?? null) === (m.serialId ?? null);
    const already = issue === undefined ? 0 : (cancelledByIssue.get(issue.id) ?? 0);
    if (!matches || already + m.qty > -(issue as MovementLine).qty) {
      unpairedCancellationIds.push(m.id);
      continue;
    }
    cancelledByIssue.set((issue as MovementLine).id, already + m.qty);
    cancellingReturnIds.add(m.id);
  }
  return { cancelledByIssue, cancellingReturnIds, neverCameIds, unpairedCancellationIds };
}

/**
 * Build the remaining FIFO cost layers PER LOCATION, moving cost with the goods across transfers
 * (US-J03.2, US-J03.7). Inbound movements that carry a cost open a layer at their location; every
 * outbound consumes the OLDEST layer AT THAT LOCATION first. Demand that outlives the layers
 * accumulates into `shortfall` rather than driving a layer negative: a cost layer that could go
 * negative is a stock position that costs less than nothing, which is not a thing.
 *
 * WHY A TRANSFER IS NOT AN ISSUE FOLLOWED BY A RECEIPT, which is the defect this replaced. J02's
 * `inventory_transfer` leaves `unit_cost_minor` NULL on both legs, and rightly so: an operator moving
 * their own pallet from Bern to Zürich is not buying anything, so there is no new cost to state.
 * Treating the legs as ordinary movements made FIFO consume the oldest layer on the way out and open
 * NO layer on the way in, so an internal relocation destroyed cost basis and understated the balance
 * sheet: a single receipt of 100 at 1000, then a transfer of 30, reported CHF 700.00 where nothing had
 * been bought, sold or scrapped, with `reason: null` so the number looked clean. J06 is specified to
 * take that number to the general ledger.
 *
 * So a PAIR is processed atomically, at the position of whichever leg is met first (both legs share
 * `moved_at`, so the order between them carries no meaning): the source location gives up its oldest
 * layers, and those exact layers, at their own unit costs, are what the destination receives. Value is
 * conserved by construction, which is the property an internal move has to have. A `unit_cost_minor`
 * on a transfer leg is IGNORED and reported: cost follows the goods, and honouring a restated cost on
 * one leg while the other consumed the real layers would change an item's value by moving it.
 *
 * A leg whose partner is absent (a hand-written row, a half-migrated ledger) is not silently paired
 * with something else. It falls back to being an ordinary movement and is named in
 * `orphanTransferLegIds`, so the caller can say so rather than guess.
 *
 * Movements with no cost snapshot open NO layer. They still move the J02 on-hand SUM, which is why
 * the caller compares the layer quantity against that SUM and reports the gap as `uncostedQty`
 * instead of quietly valuing those units at the neighbours' price.
 */
export function buildLayersByLocation(movements: readonly MovementLine[]): LocationLayers {
  const byLocation = new Map<string, SeqLayer[]>();
  const pairedLegIds = new Set<string>();
  const inheritedByLeg = new Map<string, CostLayer[]>();
  const passedThroughByLeg = new Map<string, number>();
  const orphanTransferLegIds: string[] = [];
  const ignoredTransferCostLegIds: string[] = [];
  let shortfall = 0;
  const shortfallByLocation = new Map<string, number>();
  const addShortfall = (locationId: string, n: number): void => {
    if (n <= 0) return;
    shortfall += n;
    shortfallByLocation.set(locationId, (shortfallByLocation.get(locationId) ?? 0) + n);
  };
  let seq = 0;
  const pairs = cancellations(movements);
  const takenByIssue = new Map<string, CostLayer[]>();
  const take = (id: string, slices: readonly SeqLayer[]): void => {
    if (slices.length > 0) takenByIssue.set(id, [...(takenByIssue.get(id) ?? []), ...slices.map((l) => ({ ...l }))]);
  };
  /** What a place gave out before it had it. `id` is null for a transfer: its goods stand uncosted at the other end. */
  const unmet: { id: string | null; locationId: string; qty: number }[] = [];

  // GOODS THAT LEFT ON THE STRENGTH OF A RECEIPT CANCELLED LATER. The pair is out of the stream, so a movement can find its
  // place empty although the goods were there on the day. Such a movement WAITS until goods come to the place, and then runs
  // like any other. The goods are counted, priced or not; the layers are never asked whether goods are there. A stream
  // without a cancelled receipt, or whose standing goods cover every movement, never waits and is read as it always was.
  /** Goods at a place, without the cancelled pair. */
  const there = new Map<string, number>();
  /** What was at the place on the day beyond that: brought by cancelled receipts, plus waiting to come, less waiting to go. */
  const beyond = new Map<string, number>();
  interface Waiting { qty: number; out: MovementLine; into: MovementLine | null }
  const waitingAt = new Map<string, Waiting[]>();
  const add = (counts: Map<string, number>, place: string, n: number): void => void counts.set(place, (counts.get(place) ?? 0) + n);
  /** Hold `n` units of a movement back, or (negative) let them go. */
  const hold = (w: Waiting, n: number): void => {
    w.qty += n;
    add(beyond, w.out.locationId, -n);
    if (w.into !== null) add(beyond, w.into.locationId, n);
  };
  /** Run `n` units of an outbound now. A transfer hands over the layers it takes, at their own cost. */
  const run = (n: number, out: MovementLine, into: MovementLine | null, day: string): void => {
    const gone = consume(queueOf(out.locationId), n);
    const { taken } = gone;
    addShortfall(out.locationId, gone.unmet);
    if (into === null) take(out.id, taken);
    if (gone.unmet > 0) unmet.push({ id: into === null ? out.id : null, locationId: out.locationId, qty: gone.unmet });
    there.set(out.locationId, Math.max(0, (there.get(out.locationId) ?? 0) - n));
    if (into === null) return;
    const inherited = inheritedByLeg.get(into.id) ?? [];
    inheritedByLeg.set(into.id, inherited);
    for (const slice of taken) {
      // The slice keeps its own unit cost and its provenance; what changes is where it sits and,
      // for consumption order at the destination, when it got there.
      const arrival: SeqLayer = { ...slice, receiptDate: day, seq: seq++ };
      queueOf(into.locationId).push(arrival);
      // A COPY, deliberately, and the copy is load-bearing. `arrival` stays in the destination
      // queue and `consume()` MUTATES its `remainingQty` as later movements are processed, so
      // storing the live object here would make `inheritedByLeg` report what is LEFT rather than
      // what ARRIVED. The tally reads this after the whole stream has run: a transfer of 100
      // followed by an issue of 40 at the destination would look like a delivery of 60, shrinking
      // the cost pool, reporting the other 40 as uncosted, and putting the location figure
      // CHF 133.33 above the item-level figure for the same stream.
      inherited.push({ ...arrival });
    }
    add(there, into.locationId, n);
  };
  /** Goods came to a place: what waits there runs, oldest first, and what that brings elsewhere runs on there. */
  const release = (first: string, day: string): void => {
    const places = [first];
    for (let place = places.pop(); place !== undefined; place = places.pop()) {
      const waiting = waitingAt.get(place) ?? [];
      const w = waiting[0];
      const n = Math.min(w?.qty ?? 0, there.get(place) ?? 0);
      if (w === undefined || n <= 0) continue;
      hold(w, -n);
      if (w.qty === 0) waiting.shift();
      run(n, w.out, w.into, day);
      places.push(place);
      if (w.into !== null) places.push(w.into.locationId);
    }
  };
  /** An outbound of `n` units: what the goods cover runs, what only the goods of the day covered waits, the rest is short. */
  const leave = (n: number, out: MovementLine, into: MovementLine | null): void => {
    const short = Math.max(0, n - (there.get(out.locationId) ?? 0));
    const waits = Math.min(short, Math.max(0, beyond.get(out.locationId) ?? 0));
    const day = (into ?? out).movedAt;
    run(n - waits, out, into, day);
    if (waits > 0) {
      const w: Waiting = { qty: 0, out, into };
      hold(w, waits);
      const waiting = waitingAt.get(out.locationId) ?? [];
      waiting.push(w);
      waitingAt.set(out.locationId, waiting);
    }
    if (into !== null) release(into.locationId, day);
  };

  const queueOf = (locationId: string): SeqLayer[] => {
    const existing = byLocation.get(locationId);
    if (existing !== undefined) return existing;
    const fresh: SeqLayer[] = [];
    byLocation.set(locationId, fresh);
    return fresh;
  };

  // Index the legs by group first, so a pair is handled as a pair whatever order the two rows sort
  // in. Both legs share `moved_at` and `created_at`, so the id is what breaks the tie, and an id
  // generator is not obliged to make that meaningful.
  const groups = new Map<string, { out?: MovementLine; into?: MovementLine; oversubscribed?: boolean }>();
  for (const m of movements) {
    const group = m.transferGroupId ?? null;
    if (!TRANSFER_TYPES.has(m.movementType) || group === null) continue;
    const entry = groups.get(group) ?? {};
    // A group is EXACTLY two legs. A third would previously have overwritten one of them silently,
    // pairing two of the three arbitrarily and leaving the odd one to be handled as an ordinary
    // movement, which is the cost-destruction defect again on whichever leg lost the draw. An
    // over-subscribed group is refused as a group: every one of its legs falls back to ordinary
    // handling and is reported, so the result is visibly odd rather than quietly wrong.
    if (m.qty < 0) {
      if (entry.out !== undefined) entry.oversubscribed = true;
      entry.out = m;
    } else {
      if (entry.into !== undefined) entry.oversubscribed = true;
      entry.into = m;
    }
    groups.set(group, entry);
  }
  for (const [, pair] of groups) {
    if (pair.oversubscribed === true) continue;
    if (pair.out === undefined || pair.into === undefined) continue;
    pairedLegIds.add(pair.out.id);
    pairedLegIds.add(pair.into.id);
    if (pair.out.unitCostMinor !== null) ignoredTransferCostLegIds.push(pair.out.id);
    if (pair.into.unitCostMinor !== null) ignoredTransferCostLegIds.push(pair.into.id);
  }

  const handled = new Set<string>();
  for (const m of movements) {
    const isTransfer = TRANSFER_TYPES.has(m.movementType);
    const group = m.transferGroupId ?? null;
    const paired = isTransfer && group !== null && pairedLegIds.has(m.id);

    if (isTransfer && !paired) {
      // The partner is missing. Fall back to ordinary handling and say so, rather than inventing a
      // counterparty for a row whose other half nobody can see.
      orphanTransferLegIds.push(m.id);
    } else if (paired) {
      if (handled.has(group as string)) continue;
      handled.add(group as string);
      const pair = groups.get(group as string) as { out: MovementLine; into: MovementLine };
      // J01 US-J01.14: both legs at ONE place is a new name for the same goods (a lot merged into another). Nothing came
      // and nothing went, so the layers keep their place in the queue: sending them to its end would change what the next
      // issue costs. `tally` knows such a pair by the missing entry in `inheritedByLeg`.
      if (pair.out.locationId === pair.into.locationId) continue;
      inheritedByLeg.set(pair.into.id, []);
      leave(Math.abs(pair.out.qty), pair.out, pair.into);
      continue;
    }

    // D01 §11: a cancelling return opens no layer; its issue consumed only what was not cancelled.
    if (pairs.cancellingReturnIds.has(m.id)) continue;
    if (pairs.neverCameIds.has(m.id)) {
      if (m.qty > 0) add(beyond, m.locationId, m.qty);
      continue;
    }
    if (m.qty > 0) {
      add(there, m.locationId, m.qty);
      const cost = inboundCost(m);
      if (cost === null || m.unitCostMinor === null) {
        release(m.locationId, m.movedAt);
        continue;
      }
      const layer: SeqLayer = {
        sourceMovementId: m.id,
        receiptDate: m.movedAt,
        originalQty: m.qty,
        remainingQty: m.qty,
        unitCostMinor: m.unitCostMinor,
        seq: seq++,
      };
      // The stated total is the layer's value (FIFO layer value = total). A total equal to `qty x unit` changes
      // nothing, so the layer stays in the plain shape every whole-Rappen receipt has always had.
      if (cost !== BigInt(m.qty) * BigInt(m.unitCostMinor)) layer.valueMinor = Number(cost);
      queueOf(m.locationId).push(layer);
      release(m.locationId, m.movedAt);
      continue;
    }
    const demand = -m.qty - (pairs.cancelledByIssue.get(m.id) ?? 0);
    if (demand > 0) leave(demand, m, null);
  }
  // Nothing came any more. Units that waited to come to a place and to leave it again only passed through: no cost is
  // missing for them. The others are a shortfall after all, at the place they waited to leave.
  const stillWaiting = [...waitingAt.values()].flat();
  const passing = new Map<string, number>();
  for (const w of stillWaiting) add(passing, w.out.locationId, w.qty);
  for (const w of stillWaiting) {
    if (w.into === null) {
      unmet.push({ id: w.out.id, locationId: w.out.locationId, qty: w.qty });
      continue;
    }
    const n = Math.min(w.qty, passing.get(w.into.locationId) ?? 0);
    if (n === 0) continue;
    add(passing, w.into.locationId, -n);
    passedThroughByLeg.set(w.into.id, n);
  }
  for (const [place, n] of passing) addShortfall(place, n);

  const strip = (l: SeqLayer): CostLayer => ({
    sourceMovementId: l.sourceMovementId,
    receiptDate: l.receiptDate,
    originalQty: l.originalQty,
    remainingQty: l.remainingQty,
    unitCostMinor: l.unitCostMinor,
    ...(l.valueMinor === undefined ? {} : { valueMinor: l.valueMinor }),
  });

  // THE CAP LIVES HERE, IN THE PRODUCER, PER LOCATION. This is the fix for the defect that kept
  // landing on one half of a pair. The layers must never say a location holds more than the ledger
  // does, and a stream can leave them saying exactly that: an issue dated BEFORE the receipt that
  // funds it is accepted by `inventory_move` (the `insufficient_stock` guard tests availability
  // today, not as of the movement date), so it consumes an empty queue as a shortfall and the later
  // receipt opens a layer nobody consumed. `Sigma remainingQty` at that location then exceeds its
  // on-hand SUM. Capping HERE, once, means every consumer (`byLocation`, `merged`, `buildFifoLayers`,
  // `fifo()`, and the `inventory_valuation_layers` verb) reads capped layers by construction, rather
  // than each remembering to cap and one of them forgetting. Per-location because the trim must fall
  // on the SHORT location's own oldest layers, never on another location's stock (which is what a cap
  // on the merged item queue would do, moving value between locations).
  //
  // On-hand per location is the plain SUM of that location's movement quantities, transfer legs
  // included, which is exactly how the tally derives a location's `qtyOnHand`, so the two agree. A
  // negative on-hand caps to nothing here and carries its own `negative_quantity` reason downstream;
  // an uncosted receipt (on-hand above layer quantity) trims nothing, so uncosted stock is still
  // reported rather than valued.
  const onHandByLocation = new Map<string, number>();
  for (const m of movements) {
    onHandByLocation.set(m.locationId, (onHandByLocation.get(m.locationId) ?? 0) + m.qty);
  }

  const publicByLocation = new Map<string, CostLayer[]>();
  const cappedSeq: SeqLayer[] = [];
  for (const [locationId, queue] of byLocation) {
    const live = queue.filter((l) => l.remainingQty > 0);
    const held = Math.max(onHandByLocation.get(locationId) ?? 0, 0);
    const capped = capLayersToQty(live, held);
    // US-J02.9: what the cap trims was issued before its receipt was dated, so the issues that went short take it.
    const trimmed = consume(live.map((l) => ({ ...l })), Math.max(live.reduce((s, l) => s + l.remainingQty, 0) - held, 0)).taken;
    for (const short of unmet) {
      if (short.locationId !== locationId || trimmed.length === 0) continue;
      const late = consume(trimmed, short.qty);
      short.qty = late.unmet;
      if (short.id !== null) take(short.id, late.taken);
    }
    cappedSeq.push(...capped);
    publicByLocation.set(
      locationId,
      capped.map(strip),
    );
  }

  return {
    byLocation: publicByLocation,
    // Merged is rebuilt FROM the per-location capped queues, in creation order, so the item view is
    // exactly the union of the location views and cannot over-report where a location was trimmed.
    merged: cappedSeq
      .slice()
      .sort((a, b) => a.seq - b.seq)
      .map(strip),
    shortfall,
    shortfallByLocation,
    pairedLegIds,
    inheritedByLeg,
    passedThroughByLeg,
    orphanTransferLegIds,
    ignoredTransferCostLegIds,
    cancelledByIssue: pairs.cancelledByIssue,
    cancellingReturnIds: pairs.cancellingReturnIds,
    neverCameIds: pairs.neverCameIds,
    unpairedCancellationIds: pairs.unpairedCancellationIds,
    takenByIssue,
  };
}

/**
 * The item-level layers, oldest first. Kept as the name J06 and the layer verb call, and now a thin
 * view over the per-location engine so there is one FIFO implementation rather than two that can
 * disagree about what a transfer means.
 */
export function buildFifoLayers(movements: readonly MovementLine[]): { layers: CostLayer[]; shortfall: number } {
  const built = buildLayersByLocation(movements);
  // `merged` is already per-location capped. The one thing left it can over-report is the ITEM's net
  // position when some location is net negative: the merged layers then exceed the item on-hand SUM.
  // Cap to that here too, so this exported helper (J06 is a future consumer) can never hand a caller
  // more units than the item holds.
  const itemOnHand = movements.reduce((s, m) => s + m.qty, 0);
  return { layers: capLayersToQty(built.merged, itemOnHand), shortfall: built.shortfall };
}

// --- the calculators ----------------------------------------------------------------------------

interface Totals {
  qtyOnHand: number;
  costedInQty: number;
  costedInCost: bigint;
  uncostedInQty: number;
  hasNegativeCost: boolean;
  missingCostIds: string[];
}

/**
 * One pass over the stream, shared by all three methods so they cannot disagree about the inputs.
 *
 * A PAIRED TRANSFER LEG IS NOT A PURCHASE AND NOT A LOSS. At item level both legs are skipped for
 * cost entirely: their quantities net to zero and no money entered or left the business, so counting
 * the inbound leg as an uncosted receipt (which is what the raw stream looks like) both warned about
 * a cost that was never missing and, under FIFO, wrote 30 percent of the value off. At LOCATION level
 * the legs are real quantity changes, so the inbound leg contributes the cost it inherited from the
 * layers its partner gave up, which is what keeps weighted average at a location honest too.
 */
function tally(
  movements: readonly MovementLine[],
  scope: { locationId: string | null; built: LocationLayers },
): Totals {
  const { locationId, built } = scope;
  let qtyOnHand = 0;
  let costedInQty = 0;
  let costedInCost = 0n;
  let uncostedInQty = 0;
  let hasNegativeCost = false;
  const missingCostIds: string[] = [];
  for (const m of movements) {
    if (locationId !== null && m.locationId !== locationId) continue;
    qtyOnHand += m.qty;
    // A cancelled receipt and its counterpart: quantity only, and the two net to zero. Freight stated on it goes with it.
    if (built.neverCameIds.has(m.id) || (m.movementType === 'landed_cost' && m.refMovementId !== null && built.neverCameIds.has(m.refMovementId))) continue;
    if (m.unitCostMinor !== null && m.unitCostMinor < 0) hasNegativeCost = true;

    // I03: a cost adjustment adds VALUE, not QUANTITY (its qty is 0). Fold the signed lump into the
    // cost pool and move on: quantity is untouched, so weighted-average unit cost rises and
    // standard-cost variance widens by exactly this amount, which is §4's contract for those two
    // methods. FIFO does not read the pool for its total (it sums layers), so it reads landed cost
    // separately, by referenced layer, in `landedForLayers`. A negative amount (a reverse) nets it
    // straight back out, which is why the pool is signed and not clamped here.
    if (m.movementType === 'landed_cost') {
      if (m.costAmountMinor !== null) costedInCost += BigInt(m.costAmountMinor);
      continue;
    }

    // D01 §11: the cancelling half of a pair is quantity only. Its issue never took cost out of the pool
    // (the pool sums inbounds only), so adding the return's units or cost would count the goods twice.
    if (built.cancellingReturnIds.has(m.id)) continue;

    if (built.pairedLegIds.has(m.id)) {
      // Item level: quantity only, no cost either way (the pair nets to zero).
      if (locationId === null) continue;
      if (m.qty <= 0) continue;
      const inherited = built.inheritedByLeg.get(m.id);
      // No entry at all: the pair stayed at one place, so its units are already in this place's pool.
      if (inherited === undefined) continue;
      let inheritedQty = 0;
      for (const layer of inherited) {
        inheritedQty += layer.remainingQty;
        costedInCost += layerValueMinor(layer);
      }
      costedInQty += inheritedQty;
      // A transfer out of a location that had no layers left arrives carrying nothing.
      const missing = m.qty - inheritedQty - (built.passedThroughByLeg.get(m.id) ?? 0);
      if (missing > 0) {
        uncostedInQty += missing;
        missingCostIds.push(m.id);
      }
      continue;
    }

    if (m.qty <= 0) continue;
    const cost = inboundCost(m);
    if (cost === null) {
      uncostedInQty += m.qty;
      missingCostIds.push(m.id);
      continue;
    }
    // The pool adds the inbound's exact total when it states one, never `qty x a whole-Rappen unit cost`.
    if (cost < 0n) hasNegativeCost = true;
    costedInQty += m.qty;
    costedInCost += cost;
  }
  return { qtyOnHand, costedInQty, costedInCost, uncostedInQty, hasNegativeCost, missingCostIds };
}

function emptyResult(
  snapshot: ItemSnapshot,
  context: ValuationContext,
  over: Partial<ValuationResult>,
): ValuationResult {
  return {
    itemId: snapshot.itemId,
    itemName: snapshot.itemName,
    asOf: context.asOf,
    method: snapshot.method,
    locationId: snapshot.locationId ?? null,
    qtyOnHand: 0,
    costedQty: 0,
    uncostedQty: 0,
    unitCostMinor: null,
    totalValueMinor: 0,
    layers: [],
    lcmApplied: false,
    writeDownMinor: 0,
    writeDownSource: null,
    writeDowns: [],
    givenValue: null,
    varianceMinor: null,
    reason: null,
    warnings: [],
    missingCostMovementIds: [],
    valuationBasis: 'direct',
    explanation: 'invValuation.explain.none',
    ...over,
  };
}

/**
 * Value one item at `context.asOf` (US-J03.1, .2, .3). Deterministic: the same snapshot and context
 * produce the same bytes every time, and nothing here is stateful, so concurrent previews cannot
 * interfere (US-J03.7).
 *
 * A LOCATION SCOPE IS REFUSED HERE unless the method can answer one directly. Weighted average and
 * standard cost cannot: their location figure is a SHARE of the item's pooled total, and computing
 * one straight from a location's own movements mints a second cost pool. That is not hypothetical
 * arithmetic, it is a different number (100'000 for a location the allocation values at 150'000), and
 * this function is exported, so J06 could reach it. `calculateItemByLocation` is the door for a
 * location figure; refusing loudly here is better than handing a caller a plausible wrong one.
 */
export function calculateItemValue(snapshot: ItemSnapshot, context: ValuationContext): ValuationResult {
  const scope = snapshot.locationId ?? null;
  if (scope !== null && snapshot.method !== 'fifo') {
    return emptyResult(snapshot, context, {
      reason: 'location_needs_allocation',
      warnings: ['location_needs_allocation'],
      explanation: 'invValuation.explain.locationNeedsAllocation',
    });
  }
  // A write-down is shared between the places by the item, so one place alone cannot answer with it.
  if (scope !== null && (snapshot.writeDowns ?? []).length > 0) {
    return emptyResult(snapshot, context, {
      reason: 'location_needs_allocation',
      warnings: ['location_needs_allocation'],
      explanation: 'invValuation.explain.locationNeedsAllocation',
    });
  }
  return valued(snapshot, context).item;
}

/** The figure at cost, then the statements on top of it. The one path of the item, the places and every reader. */
function valued(snapshot: ItemSnapshot, context: ValuationContext): { item: ValuationResult; places: ReadonlyMap<string, PlaceShare> } {
  const cost = valueAtScope(snapshot, context);
  const nrv = context.netRealisableValueMinor;
  const recorded = snapshot.writeDowns ?? [];
  if (nrv === undefined || nrv === null) return applyWriteDowns(cost, snapshot, context, recorded);
  // A value for this one call is tried as the statement a person would make now: all of the item, in place of the one
  // that stands for all of it, later than every other. It never lifts what stands: that is an act of its own.
  const isForAll = (w: WriteDownStatement): boolean => w.locationId === null && w.lotId === null;
  const answer = (lowers: boolean, reason: GivenValue['reason'], own?: AppliedWriteDown): GivenValue => ({
    unitValueMinor: nrv, lowers, reason, replaces: recorded.find(isForAll) ?? null, binds: own?.binds ?? [], passes: own?.passes ?? [],
  });
  // A negative or fractional net realisable value is an impossible input, so it is refused rather than ignored (rule 3).
  if (!Number.isInteger(nrv) || nrv < 0) {
    const reason = 'invalid_net_realisable_value';
    return {
      item: { ...cost, totalValueMinor: 0, reason, warnings: [...cost.warnings, reason], explanation: 'invValuation.explain.invalidNrv', givenValue: answer(false, reason) },
      places: new Map(),
    };
  }
  const now = applyWriteDowns(cost, snapshot, context, recorded);
  const tried: WriteDownStatement = { id: 'input', locationId: null, lotId: null, qty: null, unitValueMinor: nrv, since: context.asOf, seq: Number.MAX_SAFE_INTEGER };
  const then = applyWriteDowns(cost, snapshot, context, [...recorded.filter((w) => !isForAll(w)), tried]);
  const own = then.item.writeDowns.find((w) => w.id === tried.id) as AppliedWriteDown;
  if (then.item.totalValueMinor < now.item.totalValueMinor) return { ...then, item: { ...then.item, writeDownSource: 'input', givenValue: answer(true, null, own) } };
  const lifts = then.item.totalValueMinor > now.item.totalValueMinor;
  const reason: GivenValue['reason'] =
    lifts ? 'write_down_stands'
    : cost.costedQty <= 0 || cost.totalValueMinor <= 0 ? 'nothing_to_write_down'
    : own.coveredQty === 0 ? 'narrower_write_down_stands'
    : own.reductionMinor <= 0 ? 'value_not_below_cost'
    : 'already_stands';
  return { ...now, item: { ...now.item, warnings: lifts ? [...now.item.warnings, 'write_down_stands'] : now.item.warnings, givenValue: answer(false, reason, own) } };
}

/**
 * The calculator at cost. Private on purpose: it will happily value any scope it is handed, which is
 * exactly what `calculateItemByLocation` needs when it is about to reconcile the rows, and exactly
 * what no other caller should have.
 */
function valueAtScope(snapshot: ItemSnapshot, context: ValuationContext): ValuationResult {
  const locationId = snapshot.locationId ?? null;
  // The layer engine runs ONCE, over the whole item's stream, and both the tally and the FIFO branch
  // read the same result. Running it twice would let the two disagree about what a transfer did.
  const built = buildLayersByLocation(snapshot.movements);
  const t = tally(snapshot.movements, { locationId, built });

  // (3) An impossible input is refused, not computed. J02's boundary rejects a negative unitCostMinor,
  // but a D01-era row predates that guard, so the calculator refuses rather than trusting it.
  if (t.hasNegativeCost) {
    return emptyResult(snapshot, context, {
      qtyOnHand: t.qtyOnHand,
      reason: 'invalid_unit_cost',
      warnings: ['invalid_unit_cost'],
      explanation: 'invValuation.explain.invalidUnitCost',
    });
  }

  const warnings: string[] = [];
  if (t.uncostedInQty > 0) warnings.push('missing_unit_cost');
  // A transfer leg whose partner is absent, and a transfer leg carrying a unit cost valuation does
  // not honour: both are inputs the caller is entitled to know were treated unusually.
  if (built.orphanTransferLegIds.length > 0) warnings.push('unpaired_transfer_leg');
  if (built.ignoredTransferCostLegIds.length > 0) warnings.push('transfer_cost_ignored');
  if (built.unpairedCancellationIds.length > 0) warnings.push('unpaired_cancellation');

  const atCost =
    snapshot.method === 'standard_cost'
      ? standardCost(snapshot, context, t, warnings)
      : snapshot.method === 'fifo'
        ? fifo(snapshot, context, t, warnings, built, locationId)
        : weightedAverage(snapshot, context, t, warnings);

  // The uncosted movements are named on the way out (F4). Computing this list and then discarding it
  // was why an operator could see that something was uncosted but never which row, which is the one
  // diagnostic that would have made the transfer defect obvious from the screen.
  return { ...atCost, missingCostMovementIds: t.missingCostIds };
}

// --- the write-down (OR 960c), one function for every reader --------------------------------------

/** An exact fraction of Rappen or units. Nothing is rounded before the item's one figure. */
interface Frac {
  n: bigint;
  d: bigint;
}
const gcd = (a: bigint, b: bigint): bigint => (b === 0n ? (a < 0n ? -a : a) : gcd(b, a % b));
function frac(n: bigint, d = 1n): Frac {
  if (n === 0n) return { n: 0n, d: 1n };
  const g = gcd(n, d);
  return { n: n / g, d: d / g };
}
const ZERO: Frac = { n: 0n, d: 1n };
const plus = (a: Frac, b: Frac): Frac => frac(a.n * b.d + b.n * a.d, a.d * b.d);
const minus = (a: Frac, b: Frac): Frac => frac(a.n * b.d - b.n * a.d, a.d * b.d);
const times = (a: Frac, b: Frac): Frac => frac(a.n * b.n, a.d * b.d);
const over = (a: Frac, b: Frac): Frac => frac(a.n * b.d, a.d * b.n);
const less = (a: Frac, b: Frac): boolean => a.n * b.d < b.n * a.d;
const rounded = (a: Frac): number => commercialRound(a.n, a.d);

/** Units of one lot at one place that carry a cost, what they cost, and which statement counts for them so far. */
interface Cell {
  locationId: string;
  lotId: string | null;
  units: Frac;
  unitCost: Frac;
  /** Null: no statement took them yet. */
  group: Group | null;
  /** The latest statement made for these units among those looked at (the narrower ones). */
  newest: WriteDownStatement | null;
}

/** Units compared with one stated value as one position. */
interface Group {
  by: number;
}

/** What the statements took off one place, exactly, and which statements did. */
export interface PlaceShare {
  off: Frac;
  by: WriteDownStatement[];
}

/**
 * Where the item's cost lies. FIFO knows the layers of each place. Under the pooled methods, and as soon as one place is
 * short, every unit carries the item's one cost per unit. No method keeps the cost of a lot apart, so a lot carries the
 * cost per unit of its place. Units without a cost are worth nothing already: a cell holds costed units only.
 */
function cellsOf(cost: ValuationResult, snapshot: ItemSnapshot, context: ValuationContext): Cell[] {
  const held = new Map<string, Map<string | null, number>>();
  for (const m of snapshot.movements) {
    const lots = held.get(m.locationId) ?? new Map<string | null, number>();
    lots.set(m.lotId ?? null, (lots.get(m.lotId ?? null) ?? 0) + m.qty);
    held.set(m.locationId, lots);
  }
  const only = snapshot.locationId ?? null;
  const places = [...held]
    .filter(([locationId]) => only === null || locationId === only)
    .map(([locationId, lots]) => ({ locationId, lots, qty: [...lots.values()].reduce((s, q) => s + q, 0) }));
  const direct = snapshot.method === 'fifo' && !places.some((p) => p.qty < 0);
  const onHand = places.reduce((s, p) => s + Math.max(p.qty, 0), 0);
  const own = new Map(direct ? places.map((p) => [p.locationId, valueAtScope({ ...snapshot, locationId: p.locationId }, { asOf: context.asOf })]) : []);
  // Freight on one receipt in two places is rounded per place, so the places can miss the item by a Rappen: scaled to it.
  const placed = [...own.values()].reduce((s, r) => s + r.totalValueMinor, 0);
  const cells: Cell[] = [];
  for (const p of places) {
    if (p.qty <= 0) continue;
    const mine = own.get(p.locationId);
    const units = mine !== undefined ? frac(BigInt(mine.costedQty)) : frac(BigInt(cost.costedQty) * BigInt(p.qty), BigInt(onHand));
    if (units.n <= 0n) continue;
    const unitCost =
      mine === undefined
        ? frac(BigInt(cost.totalValueMinor), BigInt(cost.costedQty))
        : placed === 0
          ? ZERO
          : frac(BigInt(mine.totalValueMinor) * BigInt(cost.totalValueMinor), BigInt(mine.costedQty) * BigInt(placed));
    const lots = [...p.lots].filter(([, q]) => q > 0);
    const sum = lots.reduce((s, [, q]) => s + q, 0);
    for (const [lotId, q] of lots) cells.push({ locationId: p.locationId, lotId, units: times(units, frac(BigInt(q), BigInt(sum))), unitCost, group: null, newest: null });
  }
  return cells;
}

/** Narrowest first: a lot at a place, a lot, a place, the item. One statement stands per scope, so there are no ties that overlap. */
const width = (w: WriteDownStatement): number => (w.lotId === null ? 2 : 0) + (w.locationId === null ? 1 : 0);

/** Was `a` made after `b`: for a later day, or for the same day and recorded later. */
export const madeAfter = (a: Pick<WriteDownStatement, 'since' | 'seq'>, b: Pick<WriteDownStatement, 'since' | 'seq'>): boolean =>
  a.since > b.since || (a.since === b.since && a.seq > b.seq);

/**
 * value = cost - round( sum over the groups of max(0, cost of the units - units x stated value) ), J06 §11.
 *
 * For one unit of stock a statement stops counting once a narrower one was made for it later; of those that still count,
 * the lowest value holds. Worked out from the narrowest to the widest: each takes the units nobody took yet, then those
 * whose statement is older and higher (it binds them). A quantity is spent in that order. No unit counts twice.
 * The units a statement takes freely are compared as ONE position (OR 960 Abs. 1: like goods are valued as a group,
 * Müller/Henry/Barmettler, OFK-OR, Art. 960 N 12, 15, 18 and 24), at the average cost of the units there. Units it takes
 * over from a narrower one stay a position of their own, so a lower statement never lifts the figure by an average. The
 * figure is never above cost, never below zero, and rounded once, from exact totals and never from a rounded unit cost.
 */
export function applyWriteDowns(
  cost: ValuationResult,
  snapshot: ItemSnapshot,
  context: ValuationContext,
  statements: readonly WriteDownStatement[],
): { item: ValuationResult; places: ReadonlyMap<string, PlaceShare> } {
  const places = new Map<string, PlaceShare>();
  if (statements.length === 0) return { item: cost, places };
  const order = [...statements].sort((a, b) => width(a) - width(b) || (a.id < b.id ? -1 : 1));
  const worthless = cost.reason === 'invalid_unit_cost' || cost.reason === 'negative_quantity' || cost.costedQty <= 0 || cost.totalValueMinor <= 0;
  const cells = worthless ? [] : cellsOf(cost, snapshot, context);
  const seen = order.map(() => ({ bound: ZERO, binds: new Set<number>(), passes: new Set<number>() }));

  order.forEach((w, at) => {
    const scope = cells.filter((c) => (w.locationId === null || c.locationId === w.locationId) && (w.lotId === null || c.lotId === w.lotId));
    let left: Frac | null = w.qty === null ? null : frac(BigInt(w.qty));
    /** Take what is left of the quantity from these cells, in proportion; a cell taken in part is split. */
    const take = (from: Cell[], change: (c: Cell) => void): void => {
      const there = from.reduce((s, c) => plus(s, c.units), ZERO);
      if (there.n === 0n || (left !== null && left.n === 0n)) return;
      const part = left !== null && less(left, there) ? over(left, there) : null;
      for (const c of from) {
        if (part !== null) {
          const units = times(c.units, part);
          cells.push({ ...c, units: minus(c.units, units) });
          c.units = units;
        }
        change(c);
      }
      if (left !== null) left = part !== null ? ZERO : minus(left, there);
    };
    const free: Group = { by: at };
    take(scope.filter((c) => c.group === null), (c) => { c.group = free; c.newest = w; });
    const older = scope.filter((c) => c.group !== null && c.group !== free && madeAfter(w, c.newest as WriteDownStatement));
    const valueOf = (c: Cell): number => (order[(c.group as Group).by] as WriteDownStatement).unitValueMinor;
    const mine = seen[at] as (typeof seen)[number];
    const bound = new Map<Group, Group>();
    take(older.filter((c) => valueOf(c) > w.unitValueMinor), (c) => {
      const from = c.group as Group;
      const own = bound.get(from) ?? { by: at };
      bound.set(from, own);
      const loser = seen[from.by] as (typeof seen)[number];
      loser.bound = plus(loser.bound, c.units);
      mine.binds.add(from.by);
      c.group = own;
      c.newest = w;
    });
    if (left !== null && (left as Frac).n === 0n) return;
    for (const c of scope) if (c.group !== null && c.group.by !== at) mine.passes.add(c.group.by);
    // Not lowered, yet said for them later than what a wider, older statement says: that one no longer counts here.
    take(older.filter((c) => (c.group as Group).by !== at), (c) => { c.newest = w; });
  });

  const groups = new Map<Group, Cell[]>();
  for (const c of cells) {
    if (c.group === null) continue;
    const of = groups.get(c.group);
    if (of === undefined) groups.set(c.group, [c]);
    else of.push(c);
  }
  const taken = order.map(() => ({ units: ZERO, off: ZERO }));
  let off = ZERO;
  for (const [group, own] of groups) {
    const w = order[group.by] as WriteDownStatement;
    const sum = taken[group.by] as (typeof taken)[number];
    const units = own.reduce((s, c) => plus(s, c.units), ZERO);
    const costOf = own.reduce((s, c) => plus(s, times(c.units, c.unitCost)), ZERO);
    const reduction = minus(costOf, times(units, frac(BigInt(w.unitValueMinor))));
    sum.units = plus(sum.units, units);
    if (reduction.n <= 0n) continue;
    sum.off = plus(sum.off, reduction);
    off = plus(off, reduction);
    // Each place bears it by what its units cost, so no place falls below zero or stands above its own cost.
    for (const c of own) {
      const part = times(reduction, over(times(c.units, c.unitCost), costOf));
      if (part.n === 0n) continue;
      const p = places.get(c.locationId) ?? { off: ZERO, by: [] };
      places.set(c.locationId, { off: plus(p.off, part), by: p.by.includes(w) ? p.by : [...p.by, w] });
    }
  }
  const idsOf = (at: Set<number>): string[] => [...at].map((i) => (order[i] as WriteDownStatement).id);
  const writeDowns = order.map((w, i): AppliedWriteDown => {
    const t = taken[i] as (typeof taken)[number];
    const x = seen[i] as (typeof seen)[number];
    return { ...w, coveredQty: rounded(t.units), reductionMinor: rounded(t.off), boundQty: rounded(x.bound), binds: idsOf(x.binds), passes: idsOf(x.passes) };
  });
  const writeDownMinor = rounded(off);
  if (writeDownMinor <= 0) return { item: { ...cost, writeDowns }, places: new Map() };
  const total = cost.totalValueMinor - writeDownMinor;
  return {
    item: {
      ...cost,
      unitCostMinor: commercialRound(BigInt(total), BigInt(cost.costedQty)),
      totalValueMinor: total,
      lcmApplied: true,
      writeDownMinor,
      writeDownSource: 'standing',
      writeDowns,
      explanation: 'invValuation.explain.lcm',
    },
    places,
  };
}

/**
 * Weighted average, periodic over the whole stream up to as_of (US-J03.1). The cost pool is the sum
 * of every costed inbound movement; the value is that pool scaled to the quantity still on hand, in
 * exact integer arithmetic. `unitCostMinor` is the rounded per-unit figure a human reads and is NOT
 * what the total is derived from (rule 2).
 */
function weightedAverage(
  snapshot: ItemSnapshot,
  context: ValuationContext,
  t: Totals,
  warnings: string[],
): ValuationResult {
  // Both quantities speak of the stock on hand, on every way out below: what was issued is on neither side (capped, see there).
  const valuedQty = Math.min(Math.max(t.qtyOnHand, 0), t.costedInQty);
  const base = emptyResult(snapshot, context, {
    qtyOnHand: t.qtyOnHand,
    costedQty: valuedQty,
    uncostedQty: Math.max(t.qtyOnHand, 0) - valuedQty,
    warnings,
  });

  const poolUnit = t.costedInQty > 0 ? commercialRound(t.costedInCost, BigInt(t.costedInQty)) : null;

  if (t.qtyOnHand < 0) {
    // A short position carries no positive book value (OR 960c prudence), and it is not presented as
    // a clean zero either: the negative quantity and the reason both travel with the result.
    return { ...base, unitCostMinor: poolUnit, reason: 'negative_quantity', warnings: [...warnings, 'negative_on_hand'], explanation: 'invValuation.explain.negativeQuantity' };
  }
  if (t.qtyOnHand === 0) {
    return { ...base, unitCostMinor: poolUnit, reason: 'zero_quantity', explanation: 'invValuation.explain.zeroQuantity' };
  }
  if (t.costedInQty === 0) {
    // Stock on hand, no cost anywhere in the stream: the value is zero and the reason says so.
    return { ...base, reason: 'missing_unit_cost', explanation: 'invValuation.explain.noCostBasis' };
  }

  // The cost pool covers `costedInQty` units and no more, so the quantity it is scaled to is capped
  // there and any excess is valued at zero rather than at the pool average.
  //
  // WHAT THAT CAP ASSUMES, STATED RATHER THAN LEFT IMPLICIT. Capping at `costedInQty` means that when
  // a stream mixes costed and uncosted receipts, whatever has already been issued is treated as
  // having come out of the UNCOSTED units first. With 50 costed at 1000, 50 uncosted and an issue of
  // 60, the 40 that remain are all valued at 1000 (40_000) rather than treated as 40 uncosted units
  // worth nothing. That is the value-maximising reading, not the prudent one. It is bounded: the
  // figure can never exceed the cost pool, so OR 960a Abs. 2 holds either way. It is also visible:
  // any stream where it bites carries `missing_unit_cost` and names the movements. FIFO does not
  // guess at all, because its layers record which units were costed, so an operator who needs the
  // question answered rather than assumed should value that item under FIFO.
  const total = commercialRound(BigInt(valuedQty) * t.costedInCost, BigInt(t.costedInQty));

  return {
    ...base,
    unitCostMinor: poolUnit,
    totalValueMinor: total,
    explanation: 'invValuation.explain.weightedAverage',
  };
}

/**
 * FIFO (US-J03.2). The layers are the truth: the total is their exact sum, with no division anywhere,
 * so `Σ remainingQty x unitCostMinor === totalValueMinor` holds to the Rappen by construction rather
 * than by rounding luck. `unitCostMinor` is the derived average of what is left, for display.
 */
/**
 * Trim a layer queue from the OLDEST end until it holds no more than `qtyOnHand` units.
 *
 * Generic over the layer shape so it caps a `SeqLayer` queue inside the builder and a bare
 * `CostLayer` queue at the verb boundary with one implementation. Returns the queue untouched when it
 * already fits. A zero or NEGATIVE on-hand holds no positive FIFO value, so it caps to the empty
 * queue: a net-short position is worth zero on the balance sheet (fifo() reports it as
 * `negative_quantity`), and every seam that sums layers (the layers verb, the J06 buildFifoLayers
 * seam, preview's own layers array) reads through here, so returning the raw queue for a negative
 * on-hand made all three over-report while the scalar read zero. Pure: the input is not mutated.
 */
export function capLayersToQty<T extends { remainingQty: number; valueMinor?: number }>(queue: readonly T[], qtyOnHand: number): T[] {
  if (qtyOnHand <= 0) return [];
  let excess = queue.reduce((s, l) => s + l.remainingQty, 0) - qtyOnHand;
  if (excess <= 0) return [...queue];
  const out: T[] = [];
  for (const layer of queue) {
    if (excess <= 0) {
      out.push(layer);
      continue;
    }
    if (layer.remainingQty <= excess) {
      excess -= layer.remainingQty;
      continue;
    }
    const kept = layer.remainingQty - excess;
    // A carried value loses the trimmed units' share by the same rule an issue takes it, so it never drifts.
    out.push(
      layer.valueMinor === undefined
        ? { ...layer, remainingQty: kept }
        : { ...layer, remainingQty: kept, valueMinor: layer.valueMinor - shareOf(layer.valueMinor, layer.remainingQty, excess) },
    );
    excess = 0;
  }
  return out;
}

/**
 * I03: the landed cost still carried by a set of FIFO layers, in exact integer Rappen.
 *
 * A `landed_cost` movement binds a lump of cost to the receipt movement it names (`refMovementId`).
 * That cost spreads across the receipt's ORIGINAL units, so the cost still on the layers is the lump
 * scaled by how many of those units remain: `cost x remaining / originalQty`. Rounded ONCE per source
 * movement (each is a reported cost component), so when the whole receipt is still on hand the answer
 * is the lump exactly, and when FIFO has issued some of it the issued units' share has left with the
 * goods (to COGS), never lingering on the balance sheet.
 *
 * `layers` is the scope's already-capped queue, so this reads the same units the base total does:
 * cost follows the goods across a transfer because a moved layer keeps its `sourceMovementId`, so its
 * share of the receipt's landed cost shows up wherever the units now sit.
 */
export function landedForLayers(movements: readonly MovementLine[], layers: readonly CostLayer[]): number {
  const refCost = new Map<string, bigint>();
  const sourceQty = new Map<string, number>();
  for (const m of movements) {
    if (m.movementType === 'landed_cost') {
      if (m.refMovementId !== null && m.costAmountMinor !== null) {
        refCost.set(m.refMovementId, (refCost.get(m.refMovementId) ?? 0n) + BigInt(m.costAmountMinor));
      }
    } else if (m.qty > 0) {
      sourceQty.set(m.id, (sourceQty.get(m.id) ?? 0) + m.qty);
    }
  }
  if (refCost.size === 0) return 0;
  const remainingBySource = new Map<string, number>();
  for (const l of layers) {
    remainingBySource.set(l.sourceMovementId, (remainingBySource.get(l.sourceMovementId) ?? 0) + l.remainingQty);
  }
  let landed = 0;
  for (const [movementId, cost] of refCost) {
    const originalQty = sourceQty.get(movementId);
    if (originalQty === undefined || originalQty <= 0) continue;
    const remaining = remainingBySource.get(movementId) ?? 0;
    if (remaining <= 0) continue;
    landed += commercialRound(cost * BigInt(remaining), BigInt(originalQty));
  }
  return landed;
}

function fifo(
  snapshot: ItemSnapshot,
  context: ValuationContext,
  t: Totals,
  warnings: string[],
  built: LocationLayers,
  locationId: string | null,
): ValuationResult {
  // One location's queue, or every remaining layer merged in creation order for the item as a whole.
  const queue = locationId === null ? built.merged : (built.byLocation.get(locationId) ?? []);
  // FIFO MUST NEVER VALUE MORE UNITS THAN ARE ON HAND. A stream can leave more in the layers than the
  // ledger says exists, and it needs nothing exotic to do so: an issue dated BEFORE the receipt that
  // funds it is accepted by `inventory_move`, because the `insufficient_stock` guard tests
  // availability today rather than as of the movement date. That issue consumes an empty queue and is
  // recorded as a shortfall, then the later receipt opens a layer nobody ever consumed. One receipt
  // of 100 at CHF 10.00 on 2026-01-02 with an issue of 60 dated 2026-01-01 left on-hand at 40 and the
  // layers at 100, so the item was valued at CHF 1'000.00 where weighted average and standard cost
  // both said CHF 400.00. Across a random sweep 27 percent of streams hit it. It was an overstated
  // Bilanzwert (OR 960 Abs. 2), returned with `reason: 'insufficient_layers'` set but the number still
  // summed into the workspace total and still handed to J06.
  //
  // Trimming from the OLDEST end is what FIFO means here: the excess is quantity that has already
  // been issued, and under first-in-first-out what went out was the oldest.
  const layers = capLayersToQty(queue, t.qtyOnHand);
  // A location answers for ITS OWN shortfall, never the item's. Using the item-wide figure here made
  // a store holding 100 fully costed units report `insufficient_layers` because a DIFFERENT store had
  // gone short, and made an empty location say `insufficient_layers` where the truth was
  // `zero_quantity`. The value was right and the reason lied, which is the worse failure of the two:
  // a wrong number gets questioned, a wrong explanation gets believed.
  const shortfall = locationId === null ? built.shortfall : (built.shortfallByLocation.get(locationId) ?? 0);
  const layerQty = layers.reduce((s, l) => s + l.remainingQty, 0);
  let total = 0n;
  for (const l of layers) total += layerValueMinor(l);
  // I03: the landed cost still attached to these very layers (§4 FIFO contract). Added to the total
  // and reflected in the display unit cost; the base layers keep their own receipt unit cost, so the
  // per-layer detail an operator drills into is undisturbed and only the roll-up carries the extra.
  const landed = landedForLayers(snapshot.movements, layers);
  total += BigInt(landed);

  const allWarnings = shortfall > 0 ? [...warnings, 'insufficient_layers'] : warnings;
  const base = emptyResult(snapshot, context, {
    qtyOnHand: t.qtyOnHand,
    costedQty: layerQty,
    uncostedQty: Math.max(t.qtyOnHand - layerQty, 0),
    layers,
    warnings: allWarnings,
  });

  if (t.qtyOnHand < 0) {
    return { ...base, reason: 'negative_quantity', warnings: [...allWarnings, 'negative_on_hand'], explanation: 'invValuation.explain.negativeQuantity' };
  }
  if (layerQty === 0) {
    return {
      ...base,
      reason: shortfall > 0 ? 'insufficient_layers' : t.qtyOnHand === 0 ? 'zero_quantity' : 'missing_unit_cost',
      explanation: shortfall > 0 ? 'invValuation.explain.insufficientLayers' : 'invValuation.explain.zeroQuantity',
    };
  }

  return {
    ...base,
    unitCostMinor: commercialRound(total, BigInt(layerQty)),
    totalValueMinor: Number(total),
    reason: shortfall > 0 ? 'insufficient_layers' : null,
    explanation: 'invValuation.explain.fifo',
  };
}

/**
 * Standard cost (US-J03.3). The inventory is carried at the operator's standard and the purchase
 * price variance is exposed beside it: positive means the workspace paid ABOVE standard. J03 only
 * surfaces the variance; posting it is J06's.
 */
function standardCost(
  snapshot: ItemSnapshot,
  context: ValuationContext,
  t: Totals,
  warnings: string[],
): ValuationResult {
  const std = snapshot.standardCostMinor;
  const base = emptyResult(snapshot, context, {
    qtyOnHand: t.qtyOnHand,
    costedQty: t.qtyOnHand,
    uncostedQty: 0,
    warnings,
  });
  if (std === null || std <= 0) {
    return { ...base, costedQty: 0, reason: 'missing_standard_cost', explanation: 'invValuation.explain.missingStandardCost' };
  }

  const variance = Number(t.costedInCost - BigInt(t.costedInQty) * BigInt(std));

  if (t.qtyOnHand < 0) {
    return {
      ...base,
      costedQty: 0,
      unitCostMinor: std,
      varianceMinor: variance,
      reason: 'negative_quantity',
      warnings: [...warnings, 'negative_on_hand'],
      explanation: 'invValuation.explain.negativeQuantity',
    };
  }

  return {
    ...base,
    unitCostMinor: std,
    // Exact integers: a standard cost times a quantity needs no division and therefore no rounding.
    totalValueMinor: Number(BigInt(t.qtyOnHand) * BigInt(std)),
    varianceMinor: variance,
    reason: t.qtyOnHand === 0 ? 'zero_quantity' : null,
    explanation: 'invValuation.explain.standardCost',
  };
}

/** What one outbound movement cost, for the part of it that did not come back. */
export interface IssueCost {
  qty: number;
  /** Units a cost is known for. The rest is never guessed. */
  costedQty: number;
  costMinor: number;
}

/**
 * US-J02.9: what the goods that left cost, movement by movement, by the method of the snapshot, on the same layers and
 * the same pool that value what is left. So under FIFO and weighted average the stock at cost and the costs answered
 * here add up to the cost bought in, to the Rappen: each share is the difference of two rounded running totals. (Not
 * while a place holds less than nothing: FIFO then knows no cost for what it gave out, and says so by `costedQty`.)
 * At cost: a write-down lowered the goods in the store, not the ones that left.
 */
export function calculateIssueCosts(snapshot: ItemSnapshot): Map<string, IssueCost> {
  const { movements } = snapshot;
  const built = buildLayersByLocation(movements);
  const t = tally(movements, { locationId: null, built });
  const out = new Map<string, IssueCost>();
  for (const m of movements) {
    // The movement that took a cancelled goods receipt back is no issue: those goods never came.
    if (m.qty >= 0 || built.pairedLegIds.has(m.id) || built.neverCameIds.has(m.id)) continue;
    const qty = -m.qty - (built.cancelledByIssue.get(m.id) ?? 0);
    if (qty > 0) out.set(m.id, { qty, costedQty: 0, costMinor: 0 });
  }
  if (t.hasNegativeCost) return out;

  if (snapshot.method === 'standard_cost') {
    const std = snapshot.standardCostMinor;
    if (std === null || std <= 0) return out;
    for (const c of out.values()) {
      c.costedQty = c.qty;
      c.costMinor = Number(BigInt(c.qty) * BigInt(std));
    }
    return out;
  }

  if (snapshot.method === 'fifo') {
    // The freight of a receipt leaves with its units (I03), as `landedForLayers` keeps the share of those that stay.
    const freight = new Map<string, { cost: bigint; units: number; left: number }>();
    for (const m of movements) if (m.qty > 0) freight.set(m.id, { cost: 0n, units: m.qty, left: m.qty });
    for (const m of movements) {
      const f = m.movementType === 'landed_cost' && m.refMovementId !== null ? freight.get(m.refMovementId) : undefined;
      if (f !== undefined && m.costAmountMinor !== null) f.cost += BigInt(m.costAmountMinor);
    }
    for (const [id, layers] of built.takenByIssue) {
      const c = out.get(id);
      if (c === undefined) continue;
      let cost = 0n;
      for (const l of layers) {
        c.costedQty += l.remainingQty;
        cost += layerValueMinor(l);
        const f = freight.get(l.sourceMovementId);
        if (f === undefined || f.cost === 0n) continue;
        const kept = (left: number): bigint => BigInt(commercialRound(f.cost * BigInt(left), BigInt(f.units)));
        cost += kept(f.left) - kept(f.left - l.remainingQty);
        f.left -= l.remainingQty;
      }
      c.costMinor = Number(cost);
    }
    return out;
  }

  // Weighted average: `weightedAverage` lets the units without a cost leave first, so the pool prices the ones after them.
  if (t.costedInQty === 0) return out;
  const poolQty = BigInt(t.costedInQty);
  const gone = (units: number): bigint => t.costedInCost - BigInt(commercialRound(t.costedInCost * (poolQty - BigInt(units)), poolQty));
  const priced = (units: number): number => Math.min(Math.max(units - t.uncostedInQty, 0), t.costedInQty);
  let before = 0;
  for (const c of out.values()) {
    const from = priced(before);
    before += c.qty;
    const to = priced(before);
    c.costedQty = to - from;
    c.costMinor = Number(gone(to) - gone(from));
  }
  return out;
}

/** The batch J06 and the preview verb both call, so a roll-up cannot disagree with its own rows. */
export function calculateValuationBatch(
  snapshots: readonly ItemSnapshot[],
  context: ValuationContext,
): ValuationResult[] {
  return snapshots.map((s) => calculateItemValue(s, context));
}

/**
 * Split `total` across `weights` so the parts sum to EXACTLY `total` (largest remainder).
 *
 * Each part gets the floor of its exact share, and the Rappen left over by that flooring go to the
 * largest fractional remainders, ties broken by position so the result is deterministic. Rounding
 * each share independently would leave the parts summing to something other than the whole, which is
 * the entire property this exists to guarantee.
 */
function allocateExactly(total: number, weights: readonly number[]): number[] {
  const positive = weights.map((w) => (w > 0 ? w : 0));
  const totalWeight = positive.reduce((s, w) => s + w, 0);
  if (totalWeight === 0 || total === 0) return weights.map(() => 0);

  const T = BigInt(total);
  const W = BigInt(totalWeight);
  const floors = positive.map((w) => (T * BigInt(w)) / W);
  const remainders = positive.map((w, i) => ({ i, rem: T * BigInt(w) - (floors[i] as bigint) * W }));
  let left = T - floors.reduce((s, f) => s + f, 0n);
  // `left` is the number of whole Rappen the flooring dropped; it is always smaller than the number
  // of parts, so one pass in descending remainder order places every one of them.
  remainders.sort((a, b) => (b.rem === a.rem ? a.i - b.i : b.rem > a.rem ? 1 : -1));
  const out = floors.map((f) => Number(f));
  for (const { i } of remainders) {
    if (left <= 0n) break;
    out[i] = (out[i] as number) + 1;
    left -= 1n;
  }
  return out;
}

/**
 * Value one item at EVERY location it has moved through, with the parts guaranteed to sum to the
 * item's own figure (owner decision, 2026-08-11).
 *
 * FIFO is additive by construction: its layers are partitioned across the location queues, so those rows are
 * `direct` and are returned as computed. A write-down is decided on the item and borne by the places its units lie at.
 *
 * STANDARD COST LOOKS ADDITIVE AND IS NOT, once a location goes short. `qty x standard` does
 * distribute over a sum, but a SHORT location returns zero rather than a negative book value (OR 960
 * Abs. 2 prudence), while the item figure nets that short position in. With 100 units in Bern, minus
 * 20 in Zürich and a standard of 1000, the item is 80'000 and the rows are 100'000 and 0. It is
 * reachable through shipped verbs, because `inventory_move` accepts a backdated issue and the
 * `insufficient_stock` guard tests availability TODAY, not as of the valuation date. So standard cost
 * joins the allocation below, where in the ordinary case the share is exactly `qty x standard`
 * anyway (the division is exact) and the only thing that changes is that a short position is netted
 * instead of dropped.
 *
 * WEIGHTED AVERAGE IS NOT ADDITIVE EITHER, AND CANNOT BE MADE SO BY VALUING EACH LOCATION SEPARATELY. A periodic
 * weighted average has ONE cost pool per item; give each location its own average over its own
 * receipts and the parts stop summing to the whole. Measured, with no transfer involved: 100 at 1000
 * in Bern and 100 at 2000 in Zürich, then an issue of 50 in Bern, gives 225'000 item-wide and 250'000
 * summed per location. A display toggle would have moved the workspace inventory total by CHF 250.
 *
 * So each location shows its own QUANTITY at the ITEM's pooled average, and the exact allocation
 * below distributes the item's cost so the Rappen add up; the write-down is then taken off where its units lie.
 * Those rows are marked `allocated`, because a reader is entitled to know the number is a share of a
 * pooled figure rather than a valuation of that location's own goods.
 */
export function calculateItemByLocation(
  snapshot: ItemSnapshot,
  context: ValuationContext,
  locationIds: readonly string[],
): ValuationResult[] {
  const { item, places } = valued({ ...snapshot, locationId: null }, context);
  // Every row is valued at cost first and then bears its own part of the write-down, which was decided once, on the item.
  const rowContext = { asOf: context.asOf };
  const costRows = locationIds.map((locationId) => valueAtScope({ ...snapshot, locationId, writeDowns: [] }, rowContext));

  // FIFO rows are additive as long as no location is net SHORT: such a location contributes zero (it has no layers)
  // while the item figure nets its negative quantity in, so the rows are then reconciled by allocation. (Freight on one
  // receipt lying in two places is rounded per place; the odd Rappen is allocated away the same way.)
  const itemCost = item.totalValueMinor + item.writeDownMinor;
  const refused = item.reason === 'invalid_net_realisable_value' || item.reason === 'invalid_unit_cost';
  const additive = snapshot.method === 'fifo' && !costRows.some((r) => r.qtyOnHand < 0);
  const direct = additive && costRows.reduce((s, r) => s + r.totalValueMinor, 0) === itemCost;

  // WEIGHT BY QUANTITY, which is the owner's ruling stated generally: a location shows ITS quantity at the ITEM's unit
  // cost. Weighted average has one pooled average by definition; standard cost has one standard, and the division is
  // exact. A location holding nothing, or short, carries no share and keeps the reason it worked out for itself:
  // allocating a positive figure onto a negative position would invent an asset.
  const onHand = costRows.reduce((s, r) => s + Math.max(r.qtyOnHand, 0), 0);
  const shares = direct ? null : allocateExactly(itemCost, additive ? costRows.map((r) => r.totalValueMinor) : costRows.map((r) => r.qtyOnHand));
  const itemUnitCost = item.lcmApplied ? commercialRound(BigInt(itemCost), BigInt(item.costedQty)) : item.unitCostMinor;
  const rows = costRows.map((r, i): ValuationResult => {
    if (refused) return { ...r, totalValueMinor: 0, reason: item.reason, warnings: item.warnings };
    if (shares === null) return r;
    if (r.qtyOnHand <= 0) return { ...r, unitCostMinor: itemUnitCost, valuationBasis: 'allocated' };
    return { ...r, unitCostMinor: additive ? r.unitCostMinor : itemUnitCost, totalValueMinor: shares[i] as number, valuationBasis: 'allocated', explanation: 'invValuation.explain.allocated' };
  });
  if (!item.lcmApplied) return rows;

  const offs = allocateFractions(item.writeDownMinor, rows.map((r) => places.get(r.locationId as string)?.off ?? ZERO), rows.map((r) => r.totalValueMinor));
  return rows.map((r, i): ValuationResult => {
    const share = places.get(r.locationId as string);
    if (share === undefined) return r;
    const value = r.totalValueMinor - (offs[i] as number);
    const by = item.writeDowns.filter((w) => share.by.some((b) => b.id === w.id));
    return {
      ...r,
      // Per costed unit of this place, as the item's own figure is.
      unitCostMinor: additive ? commercialRound(BigInt(value), BigInt(r.costedQty)) : commercialRound(BigInt(value) * BigInt(onHand), BigInt(item.costedQty) * BigInt(r.qtyOnHand)),
      totalValueMinor: value,
      writeDownMinor: offs[i] as number,
      lcmApplied: true,
      writeDownSource: item.writeDownSource,
      writeDowns: by,
      valuationBasis: 'allocated',
      explanation: 'invValuation.explain.lcm',
    };
  });
}

/**
 * Split a whole number of Rappen by exact parts that add up to it before rounding: every part its floor, the Rappen left
 * over to the largest remainders, and never more than `most` on one row, so no row falls below zero.
 */
function allocateFractions(total: number, parts: readonly Frac[], most: readonly number[]): number[] {
  const out = parts.map((p, i) => Math.min(Number(p.n / p.d), most[i] as number));
  let left = total - out.reduce((s, v) => s + v, 0);
  const rest = parts.map((p, i) => ({ i, r: frac(p.n % p.d, p.d) })).filter((x) => (parts[x.i] as Frac).n > 0n);
  rest.sort((a, b) => (less(b.r, a.r) ? -1 : less(a.r, b.r) ? 1 : a.i - b.i));
  while (left > 0) {
    const before = left;
    for (const { i } of rest) {
      if (left <= 0) break;
      if ((out[i] as number) >= (most[i] as number)) continue;
      out[i] = (out[i] as number) + 1;
      left -= 1;
    }
    if (left === before) break;
  }
  return out;
}
