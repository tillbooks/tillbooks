/**
 * J03, the valuation POLICY layer: the half of the capability that touches a database. The pure
 * calculators live in `valuation.ts` and never see a `ctx`; everything here builds the snapshots they
 * eat, resolves which method applies on a given date, and records a method change.
 *
 * THE MONEY-PATH INVARIANTS THIS FILE HOLDS (spec §7, asserted in `test/inventory/valuation*.test.mjs`):
 *  (a) APPEND-ONLY: a method assignment is insert-only; the DB triggers in `valuationSchema.ts` abort
 *      any UPDATE or DELETE. This file only ever INSERTs. A correction is another assignment.
 *  (b) IDEMPOTENT ON ROWS (§H-IDEMPOTENT): a replayed idempotency_key writes exactly ONE row and
 *      returns the original; the unique (workspace, key) index is the race guard under the pre-check.
 *  (c) §H-PERIOD: a method change is refused when the period it TAKES EFFECT IN is locked, whatever
 *      the call date is. Checked before any write, so a refusal leaves nothing behind. Without this
 *      a hard-sealed year stays back-restatable by picking an old effective date, which is exactly
 *      the shape of bug a sibling capability shipped once.
 *  (d) §H-TENANT: every read and write scopes by workspace_id, and an item is resolved through a
 *      workspace-scoped lookup, so a foreign id is not_found rather than a leak.
 *  (e) STETIGKEIT (OR 958c): resolution at an as-of date returns the assignment that was in force
 *      THEN. A policy change recorded today does not move a figure that was filed last year.
 *
 * J03 POSTS NOTHING. There is no `postEntry` call in this file and there is not meant to be: the
 * valuation figure reaches the books through J06, which takes these numbers to A02. That is why none
 * of the three writes gates on `post`.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import {
  BUILTIN_DEFAULT_METHOD,
  DEFAULT_ENABLED_METHODS,
  VALUATION_METHODS,
  calculateIssueCosts,
  calculateItemValue,
  calculateItemByLocation,
  calculateValuationBatch,
  buildLayersByLocation,
  capLayersToQty,
  landedForLayers,
  layerValueMinor,
  normaliseMethod,
  requiresStandardCost,
} from './valuation.js';
import type { IssueCost, ItemSnapshot, MovementLine, ValuationMethod, ValuationResult } from './valuation.js';
import { bookToday } from '../time/day.js';
import { RECEIPT_SOURCE_DOCUMENT_TYPE, SUPPLIER_RETURN_SOURCE_DOCUMENT_TYPE } from '../procurement/receiptEnums.js';
import { factPayload, laterStatements, openTest, scopeNames, statementsAt, triedAct } from './writedownFacts.js';
import { OLD_WRITE_DOWNS_OPEN, TAKEOVER_VERB, openWriteDowns } from './writedownQuestion.js';
import type { ActLike, StandingFact } from './writedownFacts.js';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Far enough forward that an omitted `asOf` means "everything recorded so far". */
const OPEN_ENDED = '9999-12-31';

// --- enablement ---------------------------------------------------------------------------------

interface ConfigRow {
  enabled_methods: string;
}

/**
 * The methods this workspace may choose. Absent config means the built-in default (weighted_average
 * and fifo on, standard_cost off). A stored list is filtered through the §H-ENUM on the way out, so a
 * key that stopped existing cannot resurrect itself from an old row.
 */
export function enabledMethods(ctx: WorkspaceContext): ValuationMethod[] {
  const row = ctx.store.db
    .prepare('SELECT enabled_methods FROM inventory_valuation_config WHERE workspace_id = ?')
    .get(ctx.workspaceId) as ConfigRow | undefined;
  if (row === undefined) return [...DEFAULT_ENABLED_METHODS];
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.enabled_methods);
  } catch {
    return [...DEFAULT_ENABLED_METHODS];
  }
  if (!Array.isArray(parsed)) return [...DEFAULT_ENABLED_METHODS];
  const out: ValuationMethod[] = [];
  for (const key of parsed) {
    const method = normaliseMethod(key);
    if (method !== undefined && !out.includes(method)) out.push(method);
  }
  return out;
}

// --- the dated assignment -----------------------------------------------------------------------

interface AssignmentRow {
  id: string;
  scope: string;
  item_id: string | null;
  method: string;
  standard_cost_minor: number | null;
  effective_from: string;
  reason: string | null;
  force_revaluation: number;
  created_at: string;
  created_by: string | null;
}

const ASSIGNMENT_COLUMNS = `id, scope, item_id, method, standard_cost_minor, effective_from, reason,
  force_revaluation, created_at, created_by`;

/**
 * The assignment in force on `asOf` for one scope. Ordered by `(effective_from, created_at, id)`
 * DESC, so two changes recorded for the same effective date resolve to the one recorded LAST, which
 * is the correction the operator meant (the earlier row stays in the history, being append-only).
 */
function assignmentAt(
  ctx: WorkspaceContext,
  scope: 'workspace' | 'item',
  itemId: string | null,
  asOf: string,
): AssignmentRow | undefined {
  const clause = scope === 'item' ? 'item_id = ?' : 'item_id IS NULL';
  const params: unknown[] = scope === 'item' ? [ctx.workspaceId, scope, itemId, asOf] : [ctx.workspaceId, scope, asOf];
  return ctx.store.db
    .prepare(
      `SELECT ${ASSIGNMENT_COLUMNS} FROM inventory_valuation_method
        WHERE workspace_id = ? AND scope = ? AND ${clause} AND effective_from <= ?
        ORDER BY effective_from DESC, created_at DESC, id DESC LIMIT 1`,
    )
    .get(...params) as AssignmentRow | undefined;
}

export interface ResolvedMethod {
  method: ValuationMethod;
  source: 'item' | 'workspace' | 'builtin';
  effectiveFrom: string | null;
  standardCostMinor: number | null;
  assignmentId: string | null;
}

/**
 * Which method values `itemId` at `asOf` (invariant e). Item override beats workspace default beats
 * the built-in, and each is the row that was in force ON THAT DATE, never the current one. A stored
 * key that is no longer in the §H-ENUM falls back rather than throwing: a value that cannot be
 * computed is worse than one computed by the documented default.
 */
export function resolveMethodAt(ctx: WorkspaceContext, itemId: string, asOf: string): ResolvedMethod {
  const item = assignmentAt(ctx, 'item', itemId, asOf);
  if (item !== undefined) {
    const method = normaliseMethod(item.method);
    if (method !== undefined) {
      return {
        method,
        source: 'item',
        effectiveFrom: item.effective_from,
        standardCostMinor: item.standard_cost_minor,
        assignmentId: item.id,
      };
    }
  }
  const ws = assignmentAt(ctx, 'workspace', null, asOf);
  if (ws !== undefined) {
    const method = normaliseMethod(ws.method);
    if (method !== undefined) {
      return { method, source: 'workspace', effectiveFrom: ws.effective_from, standardCostMinor: null, assignmentId: ws.id };
    }
  }
  return { method: BUILTIN_DEFAULT_METHOD, source: 'builtin', effectiveFrom: null, standardCostMinor: null, assignmentId: null };
}

// --- the snapshot builder over J02's ledger -----------------------------------------------------

interface ItemRow {
  id: string;
  name: string;
}

interface MovementDbRow {
  id: string;
  qty: number;
  unit_cost_minor: number | null;
  cost_amount_minor: number | null;
  total_cost_minor: number | null;
  ref_movement_id: string | null;
  moved_at: string;
  movement_type: string | null;
  reason: string;
  location_id: string;
  transfer_group_id: string | null;
  idempotency_key: string;
  lot_id: string | null;
  serial_id: string | null;
  ref_kind: string | null;
  ref_id: string | null;
}

/** §H-TENANT: the ONE item lookup, workspace-scoped, so a foreign id is simply absent. */
function readItem(ctx: WorkspaceContext, id: string): ItemRow | undefined {
  return ctx.store.db
    .prepare('SELECT id, name FROM item WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, id) as ItemRow | undefined;
}

/**
 * The stockable items that actually have a movement at or before `asOf`. Valuing an item with no
 * ledger history would report a confident zero for something nobody has ever stocked.
 */
function itemsWithMovements(ctx: WorkspaceContext, asOf: string, locationId: string | null): ItemRow[] {
  const clauses = ['i.workspace_id = ?', 'm.workspace_id = ?', 'm.moved_at <= ?'];
  const params: unknown[] = [ctx.workspaceId, ctx.workspaceId, asOf];
  if (locationId !== null) {
    clauses.push('m.location_id = ?');
    params.push(locationId);
  }
  return ctx.store.db
    .prepare(
      `SELECT DISTINCT i.id AS id, i.name AS name
         FROM item i JOIN stock_movement m ON m.item_id = i.id
        WHERE ${clauses.join(' AND ')}
        ORDER BY i.name, i.id`,
    )
    .all(...params) as ItemRow[];
}

const TRANSFER_REASONS: ReadonlySet<string> = new Set(['transfer', 'transfer_in', 'transfer_out']);

/**
 * J02's own type vocabulary, applied to a row that may predate it. `movement_type` is NULL on every
 * row D01 wrote, and D01 spelled both legs of a transfer `transfer`, so the direction comes from the
 * sign, exactly as `movement.ts` `mapMovement` does it. Getting this wrong would leave a legacy
 * transfer looking like an ordinary issue, which is the defect this whole change exists to remove.
 */
function movementTypeOf(r: MovementDbRow): string {
  if (r.movement_type !== null && r.movement_type.length > 0) return r.movement_type;
  if (r.reason === 'transfer') return r.qty >= 0 ? 'transfer_in' : 'transfer_out';
  if (r.reason === 'adjust') return 'adjustment';
  return r.reason;
}

/**
 * What binds the two legs of a transfer. J02 writes a real `transfer_group_id`; D01's older pairs
 * have none, so this falls back to the idempotency-key convention BOTH verbs share (the out leg
 * carries `X`, the in leg `X#in`), which pairs a legacy transfer just as deterministically. A row
 * that is not a transfer leg gets null and is never paired with anything.
 */
function transferGroupOf(r: MovementDbRow, type: string): string | null {
  if (!TRANSFER_REASONS.has(type)) return null;
  if (r.transfer_group_id !== null && r.transfer_group_id.length > 0) return r.transfer_group_id;
  // The `#in` strip is a LEGACY fallback and is applied only to rows that predate J02, which are
  // exactly the rows with a NULL `movement_type`. Every J02 transfer carries a real group id and
  // reaches this line never. Narrowing it matters because a D01-era key that itself ended in `#in`
  // would otherwise be stripped and pair the wrong two legs, and a mis-pair puts the original
  // cost-destruction defect straight back with only a `unpaired_transfer_leg` warning to show for it.
  if (r.movement_type !== null && r.movement_type.length > 0) return r.idempotency_key;
  return r.idempotency_key.endsWith('#in') ? r.idempotency_key.slice(0, -3) : r.idempotency_key;
}

/**
 * The receipt a movement takes back, as the receipt's own line has kept the two since the first cancelled receipt. So a
 * book that holds such pairs from before this rule is read right as well, and nothing is written for it.
 */
function receiptTakenBack(ctx: WorkspaceContext, r: MovementDbRow): string | null {
  if (r.qty >= 0 || r.ref_kind !== RECEIPT_SOURCE_DOCUMENT_TYPE || r.ref_id === null) return null;
  const line = ctx.store.db
    .prepare('SELECT movement_id FROM goods_receipt_doc_line WHERE workspace_id = ? AND gr_id = ? AND reversal_movement_id = ?')
    .get(ctx.workspaceId, r.ref_id, r.id) as { movement_id: string | null } | undefined;
  return line?.movement_id ?? null;
}

/**
 * The goods a supplier return sent out, on the movement that takes the return back (A55), read from the return's own line.
 * The two are a cancelling pair (D01 §11): the goods never left. Null on every other movement.
 */
function sentBackAndTakenBack(ctx: WorkspaceContext, r: MovementDbRow): string | null {
  if (r.qty <= 0 || r.ref_kind !== SUPPLIER_RETURN_SOURCE_DOCUMENT_TYPE || r.ref_id === null) return null;
  const line = ctx.store.db
    .prepare('SELECT movement_id FROM supplier_return_line WHERE workspace_id = ? AND return_id = ? AND reversal_movement_id = ?')
    .get(ctx.workspaceId, r.ref_id, r.id) as { movement_id: string | null } | undefined;
  return line?.movement_id ?? null;
}

/**
 * One item's movement stream up to `asOf`, oldest first (§H-TENANT on every column of the filter).
 * The ORDER BY is `(moved_at, created_at, id)`: FIFO consumption depends on the order, so it has to
 * be total and stable rather than merely by date, or two receipts on one day could swap between two
 * runs and change the layer costs.
 *
 * THE STREAM IS NEVER FILTERED BY LOCATION IN SQL, and that is a deliberate reversal. It used to be,
 * and the cost of it was that valuing one location could not see the other end of a transfer: a
 * `transfer_in` carries no cost of its own, and the only record of what those units cost is the
 * layers its partner gave up somewhere else. The whole item's stream comes back and the calculator
 * decides which location to REPORT.
 */
function movementsFor(ctx: WorkspaceContext, itemId: string, asOf: string): MovementLine[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT id, qty, unit_cost_minor, cost_amount_minor, total_cost_minor, ref_movement_id, moved_at, movement_type,
              reason, location_id, transfer_group_id, idempotency_key, lot_id, serial_id, ref_kind, ref_id
         FROM stock_movement WHERE workspace_id = ? AND item_id = ? AND moved_at <= ?
        ORDER BY moved_at ASC, created_at ASC, id ASC`,
    )
    .all(ctx.workspaceId, itemId, asOf) as MovementDbRow[];
  return rows.map((r) => {
    const movementType = movementTypeOf(r);
    return {
      id: r.id,
      movedAt: r.moved_at,
      qty: r.qty,
      unitCostMinor: r.unit_cost_minor,
      costAmountMinor: r.cost_amount_minor,
      totalCostMinor: r.total_cost_minor,
      refMovementId: r.ref_movement_id ?? sentBackAndTakenBack(ctx, r),
      movementType,
      locationId: r.location_id,
      transferGroupId: transferGroupOf(r, movementType),
      takesBackReceiptId: receiptTakenBack(ctx, r),
      lotId: r.lot_id,
      serialId: r.serial_id,
    };
  });
}

/** The locations an item has ever moved through, for the per-location breakdown (F3). */
function locationsFor(ctx: WorkspaceContext, itemId: string, asOf: string): { id: string; name: string }[] {
  return ctx.store.db
    .prepare(
      `SELECT DISTINCT l.id AS id, l.name AS name
         FROM stock_movement m JOIN stock_location l ON l.id = m.location_id
        WHERE m.workspace_id = ? AND m.item_id = ? AND m.moved_at <= ?
        ORDER BY l.name, l.id`,
    )
    .all(ctx.workspaceId, itemId, asOf) as { id: string; name: string }[];
}

/**
 * Build the snapshot the pure calculators eat, with the method resolved as of the same date. The
 * stream is the whole item's; `locationId` narrows what gets REPORTED, not what gets read.
 */
function snapshotFor(
  ctx: WorkspaceContext,
  item: ItemRow,
  asOf: string,
  locationId: string | null,
  methodOverride: ValuationMethod | undefined,
  movements?: MovementLine[],
  writeDownOverride?: readonly StandingFact[],
): { snapshot: ItemSnapshot; resolved: ResolvedMethod; standing: readonly StandingFact[] } {
  const resolved = resolveMethodAt(ctx, item.id, asOf);
  const method = methodOverride ?? resolved.method;
  // The recorded write-downs enter HERE, the one builder every valuation goes through.
  const standing = writeDownOverride ?? statementsAt(ctx, item.id, asOf);
  return {
    snapshot: {
      itemId: item.id,
      itemName: item.name,
      method,
      standardCostMinor: resolved.standardCostMinor,
      movements: movements ?? movementsFor(ctx, item.id, asOf),
      locationId,
      writeDowns: standing,
    },
    resolved,
    standing,
  };
}

/**
 * US-J02.9: what the goods of one item that left by `asOf` cost, by movement, under the method in force that day. An
 * item of another workspace has none (§H-TENANT).
 */
export function goodsIssuedCost(ctx: WorkspaceContext, itemId: string, asOf: string): Map<string, IssueCost> {
  const item = readItem(ctx, itemId);
  return item === undefined ? new Map() : calculateIssueCosts(snapshotFor(ctx, item, asOf, null, undefined, undefined, []).snapshot);
}

// --- the four reads -----------------------------------------------------------------------------

export interface ValuationMethodsResult {
  methods: {
    method: ValuationMethod;
    enabled: boolean;
    requiresStandardCost: boolean;
    isDefault: boolean;
  }[];
  defaultMethod: ValuationMethod;
  defaultSource: 'workspace' | 'builtin';
  defaultEffectiveFrom: string | null;
}

/** The registry read (US-J03.3, US-J03.5): what may be chosen, and what is in force today. */
export function inventoryValuationMethods(ctx: WorkspaceContext): Result {
  const capable = ctx.capabilities.assert('read_master_data');
  if (!capable.ok) return capable;

  const enabled = enabledMethods(ctx);
  const today = bookToday(ctx);
  const ws = assignmentAt(ctx, 'workspace', null, today);
  const defaultMethod = (ws === undefined ? undefined : normaliseMethod(ws.method)) ?? BUILTIN_DEFAULT_METHOD;

  return ok({
    methods: VALUATION_METHODS.map((method) => ({
      method,
      enabled: enabled.includes(method),
      requiresStandardCost: requiresStandardCost(method),
      isDefault: method === defaultMethod,
    })),
    defaultMethod,
    defaultSource: ws === undefined ? 'builtin' : 'workspace',
    defaultEffectiveFrom: ws?.effective_from ?? null,
  });
}

export interface PreviewInput {
  asOf?: string;
  itemIds?: string[];
  methodOverride?: string;
  /** Per item id, the OR 960c net realisable value per unit (Veräusserungswert less costs to come). */
  netRealisableValues?: Record<string, number>;
  valueByLocation?: boolean;
  locationId?: string;
}

/**
 * The pure preview (US-J03.4). Writes NOTHING: no journal, no run row, no cached figure. Every number
 * it returns is derived from the J02 ledger on the spot, which is what lets an agent project a
 * what-if under an alternate method (US-J03.6) without touching the item's stored policy.
 */
export function inventoryValuationPreview(ctx: WorkspaceContext, input: PreviewInput = {}): Result {
  const capable = ctx.capabilities.assert('read_master_data');
  if (!capable.ok) return capable;

  const asOf = typeof input.asOf === 'string' && input.asOf.length > 0 ? input.asOf.slice(0, 10) : OPEN_ENDED;
  if (asOf !== OPEN_ENDED && !DATE_RE.test(asOf)) return err('invalid_input', { field: 'asOf' });

  let methodOverride: ValuationMethod | undefined;
  if (input.methodOverride !== undefined) {
    const normalised = normaliseMethod(input.methodOverride);
    if (normalised === undefined) return err('unknown_method', { method: input.methodOverride, allowed: [...VALUATION_METHODS] });
    // A disabled method is refused even for a what-if: a number nobody may adopt is a number that
    // gets quoted anyway (US-J03.3).
    if (!enabledMethods(ctx).includes(normalised)) return err('method_disabled', { method: normalised });
    methodOverride = normalised;
  }

  // THE THREE LOCATION MODES, each of which now does something (F3). `locationId` used to be dropped
  // unless `valueByLocation` was ALSO true, and `valueByLocation` on its own returned the company-wide
  // figure, so both fields were decoration on most calls.
  //   locationId alone      -> value that one location.
  //   valueByLocation alone -> one row per (item, location), each valued independently.
  //   both                  -> the breakdown, narrowed to that location.
  const onlyLocation = typeof input.locationId === 'string' && input.locationId.length > 0 ? input.locationId : null;
  const breakdown = input.valueByLocation === true;
  if (onlyLocation !== null) {
    const known = ctx.store.db
      .prepare('SELECT id FROM stock_location WHERE workspace_id = ? AND id = ?')
      .get(ctx.workspaceId, onlyLocation) as { id: string } | undefined;
    // §H-TENANT: a foreign location is invisible, so it is not_found rather than an empty valuation
    // that would read as "this location holds nothing".
    if (known === undefined) return err('not_found', { locationId: onlyLocation });
  }

  let items: ItemRow[];
  if (Array.isArray(input.itemIds) && input.itemIds.length > 0) {
    items = [];
    for (const raw of input.itemIds) {
      if (typeof raw !== 'string' || raw.length === 0) return err('invalid_input', { field: 'itemIds' });
      // §H-TENANT: resolved through the workspace-scoped lookup, so a foreign id is not_found and no
      // calculation runs on it (US-J03.7).
      const item = readItem(ctx, raw);
      if (item === undefined) return err('not_found', { itemId: raw });
      items.push(item);
    }
  } else {
    items = itemsWithMovements(ctx, asOf, onlyLocation);
  }

  const nrvMap = input.netRealisableValues ?? {};
  // Read at cost, and named: nobody has answered yet for what an older version had written down (J06 §11.12).
  const openItems = openWriteDowns(ctx, asOf, Array.isArray(input.itemIds) && input.itemIds.length > 0 ? items.map((i) => i.id) : undefined);
  const isOpen = new Set(openItems.map((o) => o.itemId));
  const rows: (ValuationResult & {
    methodSource: string;
    methodEffectiveFrom: string | null;
    locationName: string | null;
    costValueMinor: number;
    standingWriteDown: StandingFact | null;
    standingWriteDowns: readonly (StandingFact & { coveredQty: number; reductionMinor: number; boundQty: number; locationName: string | null; lotNumber: string | null })[];
  })[] = [];
  let totalValueMinor = 0;
  let totalWriteDownMinor = 0;
  // Every value given is answered, also one that changes nothing or names an item this valuation does not reach.
  const givenValues = new Map<string, Record<string, unknown>>();
  for (const [itemId, value] of Object.entries(nrvMap)) {
    givenValues.set(itemId, { itemId, givenUnitValueRappen: value, lowers: false, reason: Number.isInteger(value) && value >= 0 ? 'nothing_to_write_down' : 'invalid_net_realisable_value' });
  }
  for (const item of items) {
    // Read the stream ONCE per item, whatever the mode: the per-location rows are the same stream
    // reported through different windows, so a breakdown cannot disagree with the total it sums to.
    const movements = movementsFor(ctx, item.id, asOf);
    const { snapshot, resolved, standing } = snapshotFor(ctx, item, asOf, null, methodOverride, movements);
    const typed = nrvMap[item.id];
    // A value given for an open item is not applied: the takeover is the one way to say it.
    const nrv = isOpen.has(item.id) ? undefined : typed;
    if (typed !== undefined && nrv === undefined) givenValues.set(item.id, { itemId: item.id, itemName: item.name, givenUnitValueRappen: typed, lowers: false, reason: OLD_WRITE_DOWNS_OPEN, hint: TAKEOVER_VERB });
    const valuationContext = { asOf, netRealisableValueMinor: typeof nrv === 'number' ? nrv : null };
    const whole = calculateItemValue(snapshot, valuationContext);
    // Each standing statement with what it does to this figure now: 0 units when its place or lot is empty.
    const applied = new Map(whole.writeDowns.map((w) => [w.id, w]));
    const standingWriteDowns = standing.map((f) => ({
      ...f,
      coveredQty: applied.get(f.id)?.coveredQty ?? 0,
      reductionMinor: applied.get(f.id)?.reductionMinor ?? 0,
      boundQty: applied.get(f.id)?.boundQty ?? 0,
      ...scopeNames(ctx, f),
    }));
    const forAll = standing.find((f) => f.locationId === null && f.lotId === null) ?? null;
    const decorate = (r: ValuationResult, locationName: string | null): void => {
      totalValueMinor += r.totalValueMinor;
      totalWriteDownMinor += r.writeDownMinor;
      rows.push({
        ...r,
        methodSource: methodOverride === undefined ? resolved.source : 'override',
        methodEffectiveFrom: resolved.effectiveFrom,
        locationName,
        costValueMinor: r.totalValueMinor + r.writeDownMinor,
        standingWriteDown: forAll,
        standingWriteDowns,
      });
    };

    // The item as a whole decides: a value above the recorded write-down is refused here, for the preview, the report
    // and the run alike, because all three come through this door. So is one that is lower on this day and lifts a later one.
    const given = whole.givenValue;
    const rises =
      given === null ? null
      : given.reason === 'write_down_stands' ? asOf
      : given.lowers ? (firstLift(ctx, item.id, actForAll(item.id, asOf, given.unitValueMinor))?.day ?? null)
      : null;
    if (rises !== null) {
      return err('write_down_stands', {
        itemId: item.id,
        unitValueMinor: forAll?.unitValueMinor ?? whole.unitCostMinor,
        since: forAll?.since ?? standing[0]?.since ?? null,
        givenUnitValueMinor: nrv,
        risesOn: rises === OPEN_ENDED ? null : rises,
        hint: 'inventory_writedown_release takes the write-down back; inventory_writedown_set with allowIncrease raises it',
      });
    }
    if (given !== null) {
      const named = (ids: readonly string[]): Record<string, unknown>[] => standing.filter((f) => ids.includes(f.id)).map((f) => factPayload(ctx, f));
      givenValues.set(item.id, {
        itemId: item.id, itemName: item.name, givenUnitValueRappen: given.unitValueMinor, lowers: given.lowers, reason: given.reason,
        replaced: given.lowers && forAll !== null ? factPayload(ctx, forAll) : null,
        nowBinds: given.lowers ? named(given.binds) : [],
        notReached: named(given.passes),
        laterStatements: laterStatements(ctx, item.id, { locationId: null, lotId: null }, asOf).map((f) => factPayload(ctx, f)),
      });
    }

    if (!breakdown && onlyLocation === null) {
      decorate(whole, null);
      continue;
    }

    // EVERY location-scoped read goes through the same allocation, including a single-location one.
    // Under weighted average a location's figure is a share of the item's pooled total, and a share
    // is only well defined against the whole set, so computing one location on its own would give a
    // different answer from the same location inside a breakdown. Same door, same number.
    const known = locationsFor(ctx, item.id, asOf);
    const scopes =
      onlyLocation !== null && !known.some((l) => l.id === onlyLocation)
        ? [...known, { id: onlyLocation, name: null as string | null }]
        : known;
    const valued = calculateItemByLocation(
      snapshot,
      valuationContext,
      scopes.map((l) => l.id),
    );
    valued.forEach((r, i) => {
      const scope = scopes[i] as { id: string; name: string | null };
      if (onlyLocation !== null && scope.id !== onlyLocation) return;
      decorate(r, scope.name);
    });
  }

  return ok({
    asOf: asOf === OPEN_ENDED ? null : asOf,
    locationId: onlyLocation,
    valueByLocation: breakdown,
    items: rows,
    totalValueMinor,
    totalWriteDownMinor,
    givenValues: [...givenValues.values()],
    openWriteDowns: openItems,
  });
}

export interface LayersInput {
  itemId?: string;
  asOf?: string;
  locationId?: string;
}

/** FIFO layer inspection (US-J03.6): what is left, oldest first, and where each remainder came from. */
export function inventoryValuationLayers(ctx: WorkspaceContext, input: LayersInput = {}): Result {
  const capable = ctx.capabilities.assert('read_master_data');
  if (!capable.ok) return capable;
  if (typeof input.itemId !== 'string' || input.itemId.length === 0) return err('invalid_input', { field: 'itemId' });

  const asOf = typeof input.asOf === 'string' && input.asOf.length > 0 ? input.asOf.slice(0, 10) : OPEN_ENDED;
  if (asOf !== OPEN_ENDED && !DATE_RE.test(asOf)) return err('invalid_input', { field: 'asOf' });

  const item = readItem(ctx, input.itemId);
  if (item === undefined) return err('not_found', { itemId: input.itemId });

  const locationId = typeof input.locationId === 'string' && input.locationId.length > 0 ? input.locationId : null;
  // §H-TENANT and the same rule `preview` follows: an unknown or foreign location is not_found, never
  // an empty layer list. This verb used to answer `ok:true, layers: [], totalValueMinor: 0` for a
  // location that does not exist here, which reads as "that store holds nothing" rather than "there
  // is no such store", and the two are very different sentences to put in front of a bookkeeper.
  // Applying the rule to one of the two location-taking verbs and not the other was the gap.
  if (locationId !== null) {
    const known = ctx.store.db
      .prepare('SELECT id FROM stock_location WHERE workspace_id = ? AND id = ?')
      .get(ctx.workspaceId, locationId) as { id: string } | undefined;
    if (known === undefined) return err('not_found', { locationId });
  }
  // The WHOLE item's stream, then the location's queue out of it. Reading only one location's rows
  // would hide the far end of every transfer, and the layers a transfer carried would vanish.
  const movements = movementsFor(ctx, item.id, asOf);
  const built = buildLayersByLocation(movements);
  const rawLayers = locationId === null ? built.merged : (built.byLocation.get(locationId) ?? []);
  // CAP TO ON-HAND, the same discipline `preview` uses, so this verb never reports more units than
  // the ledger holds. The builder already caps each location's queue, so for a location scope this is
  // a no-op; for the item scope it applies the item-net cap the merged queue can still need when a
  // location is net negative. Explicit here rather than assumed, so this verb is correct on its own
  // reading and not only because a shared helper happens to have capped first.
  const scopeOnHand = movements.reduce(
    (s, m) => (locationId === null || m.locationId === locationId ? s + m.qty : s),
    0,
  );
  const layers = capLayersToQty(rawLayers, scopeOnHand);
  const resolved = resolveMethodAt(ctx, item.id, asOf);

  let totalValueMinor = 0n;
  for (const l of layers) totalValueMinor += layerValueMinor(l);
  // I03: the landed cost still carried by these layers, so this verb's roll-up matches the FIFO
  // preview total for the same scope (both add the receipt's landed cost to its base layer value).
  const landed = landedForLayers(movements, layers);
  totalValueMinor += BigInt(landed);

  return ok({
    itemId: item.id,
    itemName: item.name,
    asOf: asOf === OPEN_ENDED ? null : asOf,
    locationId,
    method: resolved.method,
    layers,
    layerQty: layers.reduce((s, l) => s + l.remainingQty, 0),
    landedCostMinor: landed,
    totalValueMinor: Number(totalValueMinor),
    // A location answers for ITS OWN shortfall, exactly as `preview` does. This verb kept reporting
    // the item-wide figure after the preview side was fixed, so Lager B holding 100 fully costed
    // units said `shortfall: 20` because Lager A was short, while `preview` on the same location
    // correctly said nothing was wrong. The two halves of the same pair disagreed about one ledger.
    shortfall: locationId === null ? built.shortfall : (built.shortfallByLocation.get(locationId) ?? 0),
  });
}

export interface MethodHistoryInput {
  itemId?: string;
  scope?: string;
}

/**
 * The Stetigkeit trail (OR 958c). Without this verb the append-only assignment exists but nobody can
 * see it, and "demonstrable" would mean "we promise". Returns the rows in the order they take effect,
 * newest first, with the reason each change stated and the actor who made it.
 */
export function inventoryValuationMethodHistory(ctx: WorkspaceContext, input: MethodHistoryInput = {}): Result {
  const capable = ctx.capabilities.assert('read_master_data');
  if (!capable.ok) return capable;

  const clauses = ['workspace_id = ?'];
  const params: unknown[] = [ctx.workspaceId];
  if (typeof input.scope === 'string' && input.scope.length > 0) {
    if (input.scope !== 'workspace' && input.scope !== 'item') return err('invalid_input', { field: 'scope' });
    clauses.push('scope = ?');
    params.push(input.scope);
  }
  if (typeof input.itemId === 'string' && input.itemId.length > 0) {
    const item = readItem(ctx, input.itemId);
    if (item === undefined) return err('not_found', { itemId: input.itemId });
    clauses.push('item_id = ?');
    params.push(item.id);
  }

  const rows = ctx.store.db
    .prepare(
      `SELECT ${ASSIGNMENT_COLUMNS} FROM inventory_valuation_method WHERE ${clauses.join(' AND ')}
        ORDER BY effective_from DESC, created_at DESC, id DESC`,
    )
    .all(...params) as AssignmentRow[];

  return ok({
    assignments: rows.map((r) => ({
      id: r.id,
      scope: r.scope,
      itemId: r.item_id,
      method: normaliseMethod(r.method) ?? r.method,
      standardCostMinor: r.standard_cost_minor,
      effectiveFrom: r.effective_from,
      reason: r.reason,
      forceRevaluation: r.force_revaluation === 1,
      createdAt: r.created_at,
      createdBy: r.created_by,
    })),
    total: rows.length,
  });
}

// --- the three writes ---------------------------------------------------------------------------

export interface SetEnabledInput {
  method?: string;
  enabled?: boolean;
  idempotencyKey?: string;
}

/**
 * Turn a method on or off for the workspace. Absolute state-setting, so a replay re-asserts the same
 * list; the idempotency record is what makes that a row-level guarantee rather than a coincidence.
 *
 * Disabling the method that is currently the workspace default is refused: it would leave every
 * future valuation pointing at a method the workspace says it does not use, and the repair (change
 * the default first) is one call away.
 */
export function inventoryValuationMethodSetEnabled(ctx: WorkspaceContext, input: SetEnabledInput): Result {
  const capable = ctx.capabilities.assert('inventory.setup');
  if (!capable.ok) return capable;

  const method = normaliseMethod(input.method);
  if (method === undefined) return err('unknown_method', { method: input.method, allowed: [...VALUATION_METHODS] });
  if (typeof input.enabled !== 'boolean') return err('invalid_input', { field: 'enabled' });
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) {
    return err('invalid_input', { field: 'idempotencyKey' });
  }

  const current = enabledMethods(ctx);
  if (!input.enabled) {
    const today = bookToday(ctx);
    const ws = assignmentAt(ctx, 'workspace', null, today);
    const defaultMethod = (ws === undefined ? undefined : normaliseMethod(ws.method)) ?? BUILTIN_DEFAULT_METHOD;
    if (method === defaultMethod) return err('method_is_default', { method });
  }

  const next = input.enabled
    ? current.includes(method)
      ? current
      : [...current, method]
    : current.filter((m) => m !== method);
  const now = ctx.clock.now();

  return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'inventory_valuation_method_set_enabled', () => {
    ctx.store.db
      .prepare(
        `INSERT INTO inventory_valuation_config (workspace_id, enabled_methods, updated_at, updated_by)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(workspace_id) DO UPDATE SET enabled_methods = excluded.enabled_methods,
           updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
      )
      .run(ctx.workspaceId, JSON.stringify(next), now, ctx.actor);
    return ok({ method, enabled: input.enabled === true, enabledMethods: next });
  });
}

interface AssignmentDraft {
  scope: 'workspace' | 'item';
  itemId: string | null;
  method: ValuationMethod;
  standardCostMinor: number | null;
  effectiveFrom: string;
  reason: string | null;
  forceRevaluation: boolean;
  idempotencyKey: string;
}

function assignmentByKey(ctx: WorkspaceContext, key: string): AssignmentRow | undefined {
  return ctx.store.db
    .prepare(`SELECT ${ASSIGNMENT_COLUMNS} FROM inventory_valuation_method WHERE workspace_id = ? AND idempotency_key = ?`)
    .get(ctx.workspaceId, key) as AssignmentRow | undefined;
}

function assignmentPayload(row: AssignmentRow): Record<string, unknown> {
  return {
    assignment: {
      id: row.id,
      scope: row.scope,
      itemId: row.item_id,
      method: normaliseMethod(row.method) ?? row.method,
      standardCostMinor: row.standard_cost_minor,
      effectiveFrom: row.effective_from,
      reason: row.reason,
      forceRevaluation: row.force_revaluation === 1,
      createdAt: row.created_at,
      createdBy: row.created_by,
    },
  };
}

/** The ONE INSERT (invariant a). Every guard has already run by the time this is called. */
function insertAssignment(ctx: WorkspaceContext, draft: AssignmentDraft): AssignmentRow {
  const id = ctx.ids.next('invval');
  ctx.store.db
    .prepare(
      `INSERT INTO inventory_valuation_method
         (id, workspace_id, scope, item_id, method, standard_cost_minor, effective_from, reason,
          force_revaluation, idempotency_key, created_at, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      ctx.workspaceId,
      draft.scope,
      draft.itemId,
      draft.method,
      draft.standardCostMinor,
      draft.effectiveFrom,
      draft.reason,
      draft.forceRevaluation ? 1 : 0,
      draft.idempotencyKey,
      ctx.clock.now(),
      ctx.actor,
    );
  return ctx.store.db
    .prepare(`SELECT ${ASSIGNMENT_COLUMNS} FROM inventory_valuation_method WHERE workspace_id = ? AND id = ?`)
    .get(ctx.workspaceId, id) as AssignmentRow;
}

/**
 * Record an assignment (invariants a, b, c). Shared by both dated writes so the period guard, the
 * replay guard and the single INSERT cannot drift apart between them.
 *
 * ORDER MATTERS. The idempotency pre-check runs first (a replay must not be refused by a period that
 * closed since the original call: the row already exists and returning it changes nothing). Then the
 * §H-PERIOD check against `effectiveFrom`, before any write. Then the insert, inside a transaction
 * that re-checks the replay because the pre-check cannot see a concurrent winner.
 */
function recordAssignment(ctx: WorkspaceContext, draft: AssignmentDraft): Result {
  const replay = assignmentByKey(ctx, draft.idempotencyKey);
  if (replay !== undefined) return ok(assignmentPayload(replay));

  // §H-PERIOD against the date the change TAKES EFFECT, never the call date. A method change dated
  // into a closed year restates that year's inventory figure, so the lock that protects the year is
  // the one that has to answer, and it answers before anything is written.
  const periodOpen = ctx.periods.assertOpen(draft.effectiveFrom);
  if (!periodOpen.ok) return periodOpen;

  try {
    return ctx.store.tx(() => {
      const raced = assignmentByKey(ctx, draft.idempotencyKey);
      if (raced !== undefined) return ok(assignmentPayload(raced));
      return ok(assignmentPayload(insertAssignment(ctx, draft)));
    });
  } catch (e) {
    // A lost idempotency race trips the unique (workspace, key) index; replay the winner's row.
    const winner = assignmentByKey(ctx, draft.idempotencyKey);
    if (winner !== undefined) return ok(assignmentPayload(winner));
    throw e;
  }
}

export interface SetDefaultInput {
  method?: string;
  effectiveFrom?: string;
  forceRevaluation?: boolean;
  reason?: string;
  idempotencyKey?: string;
}

/**
 * Set the workspace default method from `effectiveFrom` on (US-J03.5). Appends; never overwrites.
 *
 * THE STETIGKEIT GUARD, SYMMETRIC WITH `setItemMethod` (owner decision, 2026-08-11). This verb used
 * to have no such guard and an optional reason, which made it the WIDER of the two doors: the item
 * override refused to restate a period that already had movements unless the caller said
 * `forceRevaluation` and why, while a back-dated DEFAULT silently restated every item in the
 * workspace with nothing in the history to say who did it or why. G01 automation is allowed to fire
 * both (the owner's answer to Q2 was to deny nothing), so an unattended rule could have done exactly
 * that at 03:00. It now cannot: the same `forceRevaluation` is required (D204: the reason is optional,
 * stored when given; a blank one is stored as null, never as an empty string), so an unattended restatement always
 * arrives as an explicit, audited act (who and when on the assignment row).
 *
 * The count is over the whole workspace's ledger, because the workspace default reaches every item
 * that has no override of its own.
 */
export function inventoryValuationSetDefault(ctx: WorkspaceContext, input: SetDefaultInput): Result {
  const capable = ctx.capabilities.assert('inventory.setup');
  if (!capable.ok) return capable;

  const method = normaliseMethod(input.method);
  if (method === undefined) return err('unknown_method', { method: input.method, allowed: [...VALUATION_METHODS] });
  if (!enabledMethods(ctx).includes(method)) return err('method_disabled', { method });
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) {
    return err('invalid_input', { field: 'idempotencyKey' });
  }
  const effectiveFrom = (input.effectiveFrom ?? '').slice(0, 10);
  if (!DATE_RE.test(effectiveFrom)) return err('invalid_input', { field: 'effectiveFrom' });

  const reason = typeof input.reason === 'string' && input.reason.trim().length > 0 ? input.reason.trim() : null;
  const force = input.forceRevaluation === true;
  const affected = (
    ctx.store.db
      .prepare('SELECT COUNT(*) AS n FROM stock_movement WHERE workspace_id = ? AND moved_at >= ?')
      .get(ctx.workspaceId, effectiveFrom) as { n: number }
  ).n;
  if (affected > 0 && !force) {
    return err('method_change_blocked_open_period', {
      scope: 'workspace',
      effectiveFrom,
      affectedMovements: affected,
      needs: ['forceRevaluation'],
    });
  }

  return recordAssignment(ctx, {
    scope: 'workspace',
    itemId: null,
    method,
    standardCostMinor: null,
    effectiveFrom,
    reason,
    forceRevaluation: force,
    idempotencyKey: input.idempotencyKey,
  });
}

export interface SetItemMethodInput {
  itemId?: string;
  method?: string;
  effectiveFrom?: string;
  standardCostMinor?: number;
  forceRevaluation?: boolean;
  reason?: string;
  idempotencyKey?: string;
}

/**
 * Override the method for one item from `effectiveFrom` on (US-J03.5).
 *
 * THE STETIGKEIT GUARD. When the item already carries movements dated on or after `effectiveFrom`,
 * those are exactly the movements whose valuation this change restates, so the write is refused with
 * `method_change_blocked_open_period` unless the caller states `forceRevaluation` AND a reason. The
 * reason is not decoration: it is the sentence the Treuhänder reads in the history when asked why a
 * figure moved, and a force with no reason is refused rather than recorded as an empty string.
 */
export function inventoryValuationSetItemMethod(ctx: WorkspaceContext, input: SetItemMethodInput): Result {
  const capable = ctx.capabilities.assert('inventory.setup');
  if (!capable.ok) return capable;

  if (typeof input.itemId !== 'string' || input.itemId.length === 0) return err('invalid_input', { field: 'itemId' });
  const method = normaliseMethod(input.method);
  if (method === undefined) return err('unknown_method', { method: input.method, allowed: [...VALUATION_METHODS] });
  if (!enabledMethods(ctx).includes(method)) return err('method_disabled', { method });
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) {
    return err('invalid_input', { field: 'idempotencyKey' });
  }
  const effectiveFrom = (input.effectiveFrom ?? '').slice(0, 10);
  if (!DATE_RE.test(effectiveFrom)) return err('invalid_input', { field: 'effectiveFrom' });

  const standardCostMinor = input.standardCostMinor ?? null;
  if (standardCostMinor !== null && (!Number.isInteger(standardCostMinor) || standardCostMinor <= 0)) {
    return err('invalid_input', { field: 'standardCostMinor' });
  }
  if (requiresStandardCost(method) && standardCostMinor === null) {
    return err('missing_standard_cost', { itemId: input.itemId, method });
  }

  // §H-TENANT: a foreign item is invisible, so this is not_found rather than a cross-tenant write.
  const item = readItem(ctx, input.itemId);
  if (item === undefined) return err('not_found', { itemId: input.itemId });

  const reason = typeof input.reason === 'string' && input.reason.trim().length > 0 ? input.reason.trim() : null;
  const force = input.forceRevaluation === true;
  const affected = (
    ctx.store.db
      .prepare('SELECT COUNT(*) AS n FROM stock_movement WHERE workspace_id = ? AND item_id = ? AND moved_at >= ?')
      .get(ctx.workspaceId, item.id, effectiveFrom) as { n: number }
  ).n;
  if (affected > 0 && !force) {
    return err('method_change_blocked_open_period', {
      itemId: item.id,
      effectiveFrom,
      affectedMovements: affected,
      needs: ['forceRevaluation'],
    });
  }

  return recordAssignment(ctx, {
    scope: 'item',
    itemId: item.id,
    method,
    standardCostMinor,
    effectiveFrom,
    reason,
    forceRevaluation: force,
    idempotencyKey: input.idempotencyKey,
  });
}

/**
 * I03 seam (read-only): the total book value of ONE item, in Rappen, via the SAME J03 path the
 * preview uses (method resolved as of today, the pure calculator, the recorded write-downs included). It exists so
 * `landed_cost_allocate_confirm` can read an item's value BEFORE and AFTER it writes its cost
 * movements and debit inventory control by EXACTLY that delta: the capitalizable share is then, by
 * construction, whatever J03 will actually carry (the on-hand fraction for weighted-average and FIFO,
 * ZERO for standard cost), so the GL inventory move can never diverge from the sub-ledger (OP11).
 * Deriving the split from this shared path rather than re-deriving it is what stops the two drifting.
 *
 * Valued OPEN-ENDED on purpose: the confirm measures the delta of the movements it just wrote, and an
 * open-ended read on both sides isolates exactly that, whatever the movement's effective date. A recorded
 * write-down counts on both sides: freight on goods already carried at their lower value adds nothing J03 will
 * carry, so it is not capitalised. A foreign or unknown item id is value 0 (§H-TENANT:
 * `readItem` is workspace-scoped). Asserts no capability of its own: the sole caller has already
 * asserted the `procurement.landed_cost` write capability.
 */
export function itemBookValueMinor(ctx: WorkspaceContext, itemId: string): number {
  const item = readItem(ctx, itemId);
  if (item === undefined) return 0;
  const { snapshot } = snapshotFor(ctx, item, OPEN_ENDED, null, undefined);
  return calculateItemValue(snapshot, { asOf: OPEN_ENDED, netRealisableValueMinor: null }).totalValueMinor;
}

/**
 * THE ONE STOCK-VALUE CALCULATOR for every other reader (Lager re-critic round 2, 24.11.2026). D01 used
 * to run its own item-wide FIFO and running moving average, and every disagreement with J06 was a reader
 * asking it. D01 `computeInventoryValue` (stock_valuation_report, stock_run_valuation, the Inventory
 * screen, the stock_value tile) values through here: each item with a movement at or before `asOf`,
 * under its resolved method (what J06 posts), or under `methodOverride` as a what-if. Same stream, same
 * snapshot, same calculator as `inventoryValuationPreview`'s item-level row. §H-TENANT.
 */
export function valueItemsAt(ctx: WorkspaceContext, asOf: string, methodOverride?: ValuationMethod): ValuationResult[] {
  const at = asOf.slice(0, 10);
  return itemsWithMovements(ctx, at, null).map((item) => {
    const { snapshot } = snapshotFor(ctx, item, at, null, methodOverride);
    return calculateItemValue(snapshot, { asOf: at, netRealisableValueMinor: null });
  });
}

/**
 * One item at a day, with named write-downs in place of the recorded ones. For the acts in `writedown.ts` and the check
 * of booked runs. Undefined for an unknown or foreign item.
 */
export function valueItemWith(
  ctx: WorkspaceContext,
  itemId: string,
  asOf: string,
  over: { writeDowns?: readonly StandingFact[]; methodOverride?: ValuationMethod; locationId?: string },
): ValuationResult | undefined {
  const item = readItem(ctx, itemId);
  if (item === undefined) return undefined;
  const { snapshot } = snapshotFor(ctx, item, asOf, over.locationId ?? null, over.methodOverride, undefined, over.writeDowns);
  return calculateItemValue(snapshot, { asOf, netRealisableValueMinor: null });
}

/** A value given to a run or a preview, as the act a person would make for all of the item. */
export function actForAll(itemId: string, asOf: string, unitValueMinor: number): ActLike {
  return triedAct({ id: 'input', itemId, locationId: null, lotId: null, since: asOf, qty: null, unitValueMinor });
}

/**
 * The first day from the act's own day on that would stand higher with it than without it, null when none does. A figure
 * can only change on a day something is recorded for (a movement, an act, a booked run, a change of method), so those days
 * and the open end are all the days there are. Once a later act of the same scope counts, this one has no say any more.
 */
export function firstLift(ctx: WorkspaceContext, itemId: string, tried: ActLike): { day: string; valueNow: number; valueThen: number } | null {
  const item = readItem(ctx, itemId);
  if (item === undefined) return null;
  // The widest scope, all of it, and no higher than what it replaces: it only ever lowers units (J06 §11.4), so there is
  // no day to look at. This is what a run given a value for every item asks, once per item.
  if (tried.locationId === null && tried.lotId === null && tried.qty === null) {
    const replaced = statementsAt(ctx, itemId, tried.since).find((f) => f.locationId === null && f.lotId === null);
    if (replaced === undefined || replaced.unitValueMinor >= (tried.unitValueMinor as number)) return null;
  }
  const all = movementsFor(ctx, itemId, OPEN_ENDED);
  const days = new Set<string>([tried.since, ...all.map((m) => m.movedAt)]);
  const said = ctx.store.db.prepare(
    `SELECT as_of AS day FROM inventory_writedown WHERE workspace_id = ? AND item_id = ?
     UNION SELECT as_of FROM inventory_valuation_run WHERE workspace_id = ? AND status IN ('posted', 'reversed')
     UNION SELECT effective_from FROM inventory_valuation_method WHERE workspace_id = ? AND (item_id IS NULL OR item_id = ?)`,
  );
  for (const { day } of said.all(ctx.workspaceId, itemId, ctx.workspaceId, ctx.workspaceId, itemId) as { day: string }[]) days.add(day);
  days.add(OPEN_ENDED);
  const isOpen = openTest(ctx, itemId);
  for (const day of [...days].filter((d) => d >= tried.since).sort()) {
    // Read at cost with and without it, until a person answers for the old book on that day.
    if (isOpen(day)) continue;
    const then = statementsAt(ctx, itemId, day, tried);
    if (!then.some((f) => f.id === tried.id)) return null;
    const movements = all.filter((m) => m.movedAt <= day);
    const value = (facts: readonly StandingFact[]): number =>
      calculateItemValue(snapshotFor(ctx, item, day, null, undefined, movements, facts).snapshot, { asOf: day, netRealisableValueMinor: null }).totalValueMinor;
    const valueNow = value(statementsAt(ctx, itemId, day));
    const valueThen = value(then);
    if (valueThen > valueNow) return { day, valueNow, valueThen };
  }
  return null;
}

/** The ids of the items with a movement up to `asOf`: what a run at that day values. */
export function itemIdsAt(ctx: WorkspaceContext, asOf: string): string[] {
  return itemsWithMovements(ctx, asOf, null).map((i) => i.id);
}

/** Re-exported for J06, which values the same way the preview does or it values differently. */
export { calculateValuationBatch, calculateItemValue };
