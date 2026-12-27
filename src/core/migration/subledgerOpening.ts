/**
 * Owner 02.12.2026, the two SUB-LEDGER opening classes of the Datenübernahme: `inventory` (the stock
 * opening position, J02) and `fixed_assets` (the asset register, H01 + H07).
 *
 * THE ONE SENTENCE THIS MODULE EXISTS TO MAKE TRUE (the G21 model, D86): a migrated sub-ledger row
 * POSTS NOTHING. Its GL effect is the stock or asset line inside A04's SINGLE opening entry, and the
 * sub-ledger must equal that line to the Rappen. Stock rows land as J02 `opening` movements (J02 never
 * posts); asset rows land as an H01 asset plus a non-posting H07 opening row that NAMES A04's entry
 * (`core/assets/migratedOpening.ts`). This file imports no poster.
 *
 * ONE WRITER FOR CHECK AND COMMIT. `writeRows` is the only code that turns classified rows into
 * sub-ledger rows. The commit calls it for real; the G11 `stock_control` / `asset_control` modules call
 * it INSIDE a transaction that is always rolled back (`dryRunTieOut`, the H09 dry-run pattern) and read
 * J06's / H07's own reconciliation there. So the Eröffnungsprüfung sees exactly the figure the commit
 * will produce, and a one-Rappen difference refuses the commit at G09's gate condition 2.
 *
 * ATOMIC (G21): a single row in error refuses the whole batch, every offending row named at once, and
 * nothing is written. A skipped row would break the zero-tolerance tie-out, so there is no skip mode.
 *
 * LOT AND SERIAL TRACKED STOCK (D268): the model is J01's and nothing is added to it. A tracked row names
 * its lot and/or serial; a master TILL does not know is created through J01's own `lotCreate` /
 * `serialCreate` in the same transaction, and the row is still ONE J02 `opening` movement carrying
 * `lot_id` / `serial_id`. J01 stores no quantity, so the quantity per lot IS the sum of these movements.
 *
 * IDEMPOTENT ON ROWS: a row whose standing migrated counterpart already carries the same figures is
 * `skip`; the same key with different figures is a `conflict` the operator resolves (keep existing).
 * Every write key is DERIVED from the step and the commit key (K1), so a rolled-back step re-commits
 * fresh rows and never replays a compensated one. §H-TENANT on every query.
 */

import type { WorkspaceContext } from '../context.js';
import type { Result } from '../result.js';
import { err } from '../result.js';
import { allowAllCapabilities } from '../ports.js';
import { withoutLowStock } from '../stock/crossingFrame.js';
import { inventoryMove } from '../inventory/movement.js';
import { itemSetTrackingMode, lotCreate, serialCreate, type TrackingMode } from '../inventory/tracking.js';
import { getSetting } from '../settings/settings.js';
import { isoDate } from '../payroll/bexioEmployees.js';
import { ensureDefaultLocation, resolveDefaultLocationId } from '../inventory/defaults.js';
import { inventoryReconciliationReport } from '../inventory/reconciliation.js';
import { createAsset } from '../assets/master.js';
import { assetImportRowsFromRecords, planAssetImportRows } from '../assets/importExport.js';
import { assetReconciliationReport } from '../assets/reconciliation.js';
import { assetMigratedOpening, standingMigratedOpenings, reverseMigratedOpening, MIGRATED_OPENING_SOURCE } from '../assets/migratedOpening.js';
import { OPENING_KEY_PREFIX } from '../ledger/openingBalances.js';
import { isLiveNow } from '../ledger/reversalChain.js';
import { recordTieoutEntries } from './tieoutEntries.js';
import type { ParsedRow } from './adapters/parse.js';
import { normalizeCrudRow, parseMinor, appliedColumnMap, type AppliedColumnEntry, type CrudRowResult } from './crudCommit.js';
import type { PlanRow, StepRow } from './plan.js';
import { bookToday } from '../time/day.js';

export const SUBLEDGER_CLASSES = ['inventory', 'fixed_assets'] as const;
export type SubledgerClass = (typeof SUBLEDGER_CLASSES)[number];

export function isSubledgerClass(dataClass: string): dataClass is SubledgerClass {
  return (SUBLEDGER_CLASSES as readonly string[]).includes(dataClass);
}

/** The control kind that ties each class out, and the reason its mismatch is refused with. */
export const TIE_OUT: Readonly<Record<SubledgerClass, { kind: 'stock_control' | 'asset_control'; reason: string }>> = {
  inventory: { kind: 'stock_control', reason: 'stock_value_mismatch' },
  fixed_assets: { kind: 'asset_control', reason: 'asset_value_mismatch' },
};

/** The Übernahmestichtag a migrated row is dated and tied out at (G21: the cutover, else today). */
export function stichtagOf(ctx: WorkspaceContext, plan: Pick<PlanRow, 'cutover_date'>): string {
  return plan.cutover_date ?? bookToday(ctx);
}

const rowRef = (index: number): string => `row:${index}`;

export interface SubledgerRefusal {
  readonly ref: string;
  readonly reason: string;
  readonly field?: string;
  readonly detail?: unknown;
}

/** D268: the lot or serial of a tracked row. `id` null: the writer creates the master (J01). */
interface PlannedLot {
  readonly number: string;
  readonly id: string | null;
  readonly expiryDate: string | null;
}
interface PlannedSerial {
  readonly number: string;
  readonly id: string | null;
}

interface StockPlanned {
  readonly ref: string;
  readonly outcome: 'create' | 'skip' | 'conflict';
  readonly reason?: string;
  readonly itemId: string;
  /** null: the default location, ensured on commit. */
  readonly locationId: string | null;
  readonly qty: number;
  readonly unitCostMinor: number;
  readonly totalCostMinor: number | null;
  readonly existingId?: string;
  /** D268: null on an untracked row. */
  readonly lot: PlannedLot | null;
  readonly serial: PlannedSerial | null;
  /** D268: the mode the writer turns on first for an item that is not tracked yet (`migration.stock_tracking_from_file`). */
  readonly enableTracking: TrackingMode | null;
}

interface AssetPlanned {
  readonly ref: string;
  readonly outcome: 'create' | 'skip' | 'conflict';
  readonly reason?: string;
  readonly number: string;
  readonly name: string;
  readonly categoryId: string;
  readonly acquisitionDate: string;
  readonly costRappen: number;
  readonly accumulatedDeprRappen: number;
  readonly method?: string;
  readonly usefulLifeMonths?: number;
  readonly decliningRateBp?: number;
  readonly locationId: string | null;
  readonly existingId?: string;
}

type Planned = StockPlanned | AssetPlanned;

export interface SubledgerClassified {
  readonly rows: readonly Planned[];
  readonly refusals: readonly SubledgerRefusal[];
  /** D268: what a setting decided without refusing (`row:N:lot_expiry_kept`), for the preview's warnings. */
  readonly notes?: readonly string[];
}

// --- Stock (J02, with J01's lots and serials: D268) ---------------------------------------------

interface StandingStockOpening {
  id: string;
  location_id: string;
  qty: number;
  unit_cost_minor: number | null;
  total_cost_minor: number | null;
}

const STANDING_OPENING_SQL = `SELECT m.id, m.location_id, m.qty, m.unit_cost_minor, m.total_cost_minor FROM stock_movement m
        WHERE m.workspace_id = ? AND m.item_id = ? AND m.movement_type = 'opening' AND m.ref_kind = ?
          AND NOT EXISTS (SELECT 1 FROM stock_movement c WHERE c.workspace_id = m.workspace_id
                            AND c.ref_kind = 'stock_movement' AND c.ref_id = m.id)`;

/**
 * The standing (not compensated) migrated opening movements of one position: an item at a location, on
 * one lot (null: the untracked position). A lot not created yet has none.
 */
function standingStockOpenings(ctx: WorkspaceContext, itemId: string, locationId: string, lotId: string | null): StandingStockOpening[] {
  return ctx.store.db
    .prepare(`${STANDING_OPENING_SQL} AND m.location_id = ? AND COALESCE(m.lot_id, '') = ? AND m.serial_id IS NULL ORDER BY m.created_at, m.id`)
    .all(ctx.workspaceId, itemId, MIGRATED_OPENING_SOURCE, locationId, lotId ?? '') as StandingStockOpening[];
}

/** The standing migrated openings of ONE serial, wherever it sits (a serial is a unit of one in one place). */
function standingSerialOpenings(ctx: WorkspaceContext, itemId: string, serialId: string): StandingStockOpening[] {
  return ctx.store.db
    .prepare(`${STANDING_OPENING_SQL} AND m.serial_id = ? ORDER BY m.created_at, m.id`)
    .all(ctx.workspaceId, itemId, MIGRATED_OPENING_SOURCE, serialId) as StandingStockOpening[];
}

const modeHasLot = (mode: string): boolean => mode === 'lot' || mode === 'lot_and_serial';
const modeHasSerial = (mode: string): boolean => mode === 'serial' || mode === 'lot_and_serial';
/** J01's own bound on a lot or serial number (`tracking.ts`). */
const TRACKING_NUMBER_MAX = 60;

interface StockItem {
  id: string;
  track_stock: number;
  tracking_mode: string;
}

/** One row after the checks that do not depend on the item's tracking mode. */
interface StockDraft {
  readonly ref: string;
  readonly label: string;
  readonly item: StockItem;
  readonly locationId: string | null;
  readonly quantityText: string | undefined;
  readonly unit: number | null;
  readonly value: number | null;
  readonly lotText: string;
  readonly serialText: string;
  readonly expiryText: string;
}

function classifyStock(ctx: WorkspaceContext, rows: readonly ParsedRow[], map: readonly AppliedColumnEntry[]): SubledgerClassified {
  const planned: StockPlanned[] = [];
  const refusals: SubledgerRefusal[] = [];
  const notes: string[] = [];
  const db = ctx.store.db;
  const findBySku = db.prepare('SELECT id, track_stock, tracking_mode FROM item WHERE workspace_id = ? AND lower(item_sku) = lower(?) LIMIT 1');
  const findByName = db.prepare('SELECT id, track_stock, tracking_mode FROM item WHERE workspace_id = ? AND lower(name) = lower(?) ORDER BY id LIMIT 2');
  const findLocation = db.prepare(
    'SELECT id FROM stock_location WHERE workspace_id = ? AND archived = 0 AND (lower(code) = lower(?) OR lower(name) = lower(?)) ORDER BY id LIMIT 1',
  );
  const findLot = db.prepare('SELECT id, status, expiry_date FROM lot WHERE workspace_id = ? AND item_id = ? AND lower(number) = lower(?) LIMIT 1');
  const findSerial = db.prepare('SELECT id, lot_id, status FROM serial WHERE workspace_id = ? AND item_id = ? AND lower(number) = lower(?) LIMIT 1');
  const itemOnHand = db.prepare('SELECT COALESCE(SUM(qty), 0) AS n FROM stock_movement WHERE workspace_id = ? AND item_id = ?');
  const serialOnHand = db.prepare('SELECT COALESCE(SUM(qty), 0) AS n FROM stock_movement WHERE workspace_id = ? AND serial_id = ?');
  const defaultLocation = resolveDefaultLocationId(ctx) ?? null;
  const trackingFromFile = getSetting<string>(ctx, 'migration.stock_tracking_from_file') === 'enable';
  const createMasters = getSetting<string>(ctx, 'migration.stock_missing_masters') === 'create';
  const keepLotExpiry = getSetting<string>(ctx, 'migration.stock_lot_expiry') === 'keep_existing';
  const refuse = (ref: string, reason: string, field?: string, detail?: unknown): void => {
    refusals.push({ ref, reason, ...(field !== undefined ? { field } : {}), ...(detail !== undefined ? { detail } : {}) });
  };

  // PASS 1: the item, the location and the cost of every row. None of it depends on the tracking mode.
  const drafts: StockDraft[] = [];
  rows.forEach((raw, index) => {
    const ref = rowRef(index);
    const n = normalizeCrudRow('inventory', raw, map);

    // The item: SKU first, then an unambiguous name.
    const sku = n.sku?.trim() ?? '';
    const name = n.item?.trim() ?? '';
    const label = sku !== '' ? sku : name;
    let item: StockItem | undefined;
    if (sku !== '') item = findBySku.get(ctx.workspaceId, sku) as StockItem | undefined;
    if (item === undefined && name !== '') {
      const hits = findByName.all(ctx.workspaceId, name) as StockItem[];
      if (hits.length > 1) return refuse(ref, 'item_ambiguous', 'item', name);
      item = hits[0];
    }
    if (sku === '' && name === '') return refuse(ref, 'missing_item', 'item');
    if (item === undefined) {
      return refuse(ref, 'item_unmapped', 'item', {
        item: label,
        hint: 'scope the items class and commit it first, or create the item, then check again',
      });
    }
    if (item.track_stock !== 1) return refuse(ref, 'item_not_stockable', 'item', label);

    // The location: code or name; empty is the default location.
    const locText = n.location?.trim() ?? '';
    let locationId: string | null = defaultLocation;
    if (locText !== '') {
      const loc = findLocation.get(ctx.workspaceId, locText, locText) as { id: string } | undefined;
      if (loc === undefined) return refuse(ref, 'location_unmapped', 'location', locText);
      locationId = loc.id;
    }

    // The cost: a unit cost OR a line value, exactly one, parsed to Rappen without rounding (P2).
    const unit = parseMinor(n.unitCostMinor, n.unitCost);
    const value = parseMinor(n.valueMinor, n.value);
    if (unit === 'invalid') return refuse(ref, 'invalid_cost', 'unitCost', n.unitCost ?? n.unitCostMinor ?? null);
    if (value === 'invalid') return refuse(ref, 'invalid_cost', 'value', n.value ?? n.valueMinor ?? null);
    if (unit !== null && value !== null) return refuse(ref, 'cost_and_value', 'unitCost');
    if (unit === null && value === null) return refuse(ref, 'invalid_cost', 'unitCost', 'missing');

    drafts.push({
      ref,
      label,
      item,
      locationId,
      quantityText: n.quantity,
      unit,
      value,
      lotText: n.lot?.trim() ?? '',
      serialText: n.serial?.trim() ?? '',
      expiryText: n.expiry?.trim() ?? '',
    });
  });

  // THE MODE EACH ITEM IS TAKEN OVER UNDER (D268). A tracked item keeps its mode. An untracked item whose
  // rows carry a lot or a serial is turned on from the file when the setting allows it, J01's own rule
  // holds (no stock on hand) and every row of the item agrees which of the two it carries.
  const byItem = new Map<string, StockDraft[]>();
  for (const d of drafts) byItem.set(d.item.id, [...(byItem.get(d.item.id) ?? []), d]);
  const effective = new Map<string, { mode: string; enable: TrackingMode | null }>();
  const refusedItems = new Set<string>();
  for (const [itemId, list] of byItem) {
    const first = list[0] as StockDraft;
    if (first.item.tracking_mode !== 'none') {
      effective.set(itemId, { mode: first.item.tracking_mode, enable: null });
      continue;
    }
    const carrying = list.filter((d) => d.lotText !== '' || d.serialText !== '');
    if (carrying.length === 0) {
      effective.set(itemId, { mode: 'none', enable: null });
      continue;
    }
    refusedItems.add(itemId);
    const field = (d: StockDraft): string => (d.lotText !== '' ? 'lot' : 'serial');
    if (!trackingFromFile) {
      for (const d of carrying) {
        refuse(d.ref, 'item_not_tracked', field(d), { item: d.label, hint: 'set the item to lot or serial tracking first, or leave the lot and serial columns unmapped' });
      }
      continue;
    }
    if ((itemOnHand.get(ctx.workspaceId, itemId) as { n: number }).n !== 0) {
      for (const d of carrying) refuse(d.ref, 'item_not_tracked', field(d), { item: d.label, reason: 'tracking_mode_requires_zero_stock' });
      continue;
    }
    const shapes = new Set(list.map((d) => `${d.lotText !== '' ? 'lot' : ''}${d.serialText !== '' ? 'serial' : ''}`));
    if (shapes.size !== 1) {
      for (const d of list) refuse(d.ref, 'tracking_inconsistent', 'lot', { item: d.label, hint: 'every row of one item carries a lot, a serial, or both, the same way' });
      continue;
    }
    refusedItems.delete(itemId);
    const mode: TrackingMode = first.lotText !== '' && first.serialText !== '' ? 'lot_and_serial' : first.lotText !== '' ? 'lot' : 'serial';
    effective.set(itemId, { mode, enable: mode });
    // Said in the preview: the file is about to change the item's master data.
    notes.push(`${first.ref}:tracking_enabled:${mode}`);
  }

  // PASS 2: the quantity, the lot and the serial under the item's mode, then skip / conflict / create.
  const seen = new Set<string>();
  const lotExpiryInFile = new Map<string, string>();
  for (const d of drafts) {
    if (refusedItems.has(d.item.id)) continue;
    const { mode, enable } = effective.get(d.item.id) as { mode: string; enable: TrackingMode | null };
    const { ref, item } = d;
    const hasLot = modeHasLot(mode);
    const hasSerial = modeHasSerial(mode);

    if (hasLot && d.lotText === '') { refuse(ref, 'lot_required', 'lot', { item: d.label, trackingMode: mode }); continue; }
    if (hasSerial && d.serialText === '') { refuse(ref, 'serial_required', 'serial', { item: d.label, trackingMode: mode }); continue; }
    if (!hasLot && d.lotText !== '') { refuse(ref, 'tracking_not_applicable', 'lot', { item: d.label, trackingMode: mode }); continue; }
    if (!hasSerial && d.serialText !== '') { refuse(ref, 'tracking_not_applicable', 'serial', { item: d.label, trackingMode: mode }); continue; }
    if (d.lotText.length > TRACKING_NUMBER_MAX) { refuse(ref, 'invalid_lot_number', 'lot', { max: TRACKING_NUMBER_MAX }); continue; }
    if (d.serialText.length > TRACKING_NUMBER_MAX) { refuse(ref, 'invalid_serial_number', 'serial', { max: TRACKING_NUMBER_MAX }); continue; }

    // The quantity: a positive whole number (J02's own rule). A serial is a unit of one (J02 invariant g).
    const qtyText = (d.quantityText ?? '').replace(/'/g, '').trim();
    let qty: number;
    if (hasSerial) {
      if (qtyText !== '' && qtyText !== '1') { refuse(ref, 'serial_quantity_not_one', 'quantity', d.quantityText ?? null); continue; }
      qty = 1;
    } else {
      if (!/^\d+$/.test(qtyText) || Number(qtyText) <= 0 || !Number.isSafeInteger(Number(qtyText))) {
        refuse(ref, 'invalid_quantity', 'quantity', d.quantityText ?? null);
        continue;
      }
      qty = Number(qtyText);
    }
    // A value is carried exactly by J02's `totalCostMinor`; the unit cost beside it is its floor.
    const unitCostMinor = d.unit !== null ? d.unit : Math.floor((d.value as number) / qty);
    const totalCostMinor = d.unit !== null ? null : (d.value as number);

    // One row per position: a serial once in the whole file, a lot once per location.
    const key = hasSerial
      ? `${item.id}\u0000serial\u0000${d.serialText.toLowerCase()}`
      : `${item.id}\u0000${d.locationId ?? ''}\u0000${hasLot ? d.lotText.toLowerCase() : ''}`;
    if (seen.has(key)) { refuse(ref, 'duplicate_in_file', hasSerial ? 'serial' : hasLot ? 'lot' : 'item', d.label); continue; }
    seen.add(key);

    // The lot (J01): a known one is reused, an unknown one is created by the writer.
    let lot: PlannedLot | null = null;
    if (hasLot) {
      let expiryDate: string | null = null;
      if (d.expiryText !== '') {
        expiryDate = isoDate(d.expiryText);
        if (expiryDate === null) { refuse(ref, 'invalid_expiry', 'expiry', d.expiryText); continue; }
      }
      const lotKey = `${item.id}\u0000${d.lotText.toLowerCase()}`;
      const inFile = lotExpiryInFile.get(lotKey);
      if (expiryDate !== null) {
        if (inFile !== undefined && inFile !== expiryDate) { refuse(ref, 'lot_expiry_conflict', 'expiry', { lot: d.lotText, first: inFile, here: expiryDate }); continue; }
        lotExpiryInFile.set(lotKey, expiryDate);
      }
      const known = findLot.get(ctx.workspaceId, item.id, d.lotText) as { id: string; status: string; expiry_date: string | null } | undefined;
      if (known === undefined) {
        if (!createMasters) { refuse(ref, 'lot_unmapped', 'lot', { lot: d.lotText, hint: 'create the lot first (lot_create), or set migration.stock_missing_masters to create' }); continue; }
        lot = { number: d.lotText, id: null, expiryDate };
      } else {
        if (known.status === 'closed' || known.status === 'archived') { refuse(ref, 'lot_closed', 'lot', { lot: d.lotText, status: known.status }); continue; }
        const knownExpiry = known.expiry_date === null ? null : known.expiry_date.slice(0, 10);
        if (expiryDate !== null && knownExpiry !== expiryDate) {
          if (!keepLotExpiry) { refuse(ref, 'lot_expiry_differs', 'expiry', { lot: d.lotText, existing: knownExpiry, file: expiryDate }); continue; }
          notes.push(`${ref}:lot_expiry_kept`);
        }
        lot = { number: d.lotText, id: known.id, expiryDate: knownExpiry };
      }
    }

    // The serial (J01): a unit TILL already holds through another movement is never received twice.
    let serial: PlannedSerial | null = null;
    let standing: StandingStockOpening[] = [];
    if (hasSerial) {
      const known = findSerial.get(ctx.workspaceId, item.id, d.serialText) as { id: string; lot_id: string | null; status: string } | undefined;
      if (known === undefined) {
        if (!createMasters) { refuse(ref, 'serial_unmapped', 'serial', { serial: d.serialText, hint: 'create the serial first (serial_create), or set migration.stock_missing_masters to create' }); continue; }
        serial = { number: d.serialText, id: null };
      } else {
        if (known.status === 'archived' || known.status === 'scrapped') { refuse(ref, 'serial_not_available', 'serial', { serial: d.serialText, status: known.status }); continue; }
        // The serial master and the movement must name the SAME lot, in both directions (J02: the two
        // projections never disagree). A lot this file only now creates (`id` null) cannot be the lot of
        // a serial that already exists, and a serial that carries a lot cannot move without it.
        const rowLotId = lot === null ? null : lot.id;
        if ((lot !== null && rowLotId === null) || known.lot_id !== rowLotId) {
          refuse(ref, 'serial_lot_differs', 'lot', { serial: d.serialText, lot: d.lotText === '' ? null : d.lotText });
          continue;
        }
        standing = standingSerialOpenings(ctx, item.id, known.id);
        if (standing.length === 0 && (serialOnHand.get(ctx.workspaceId, known.id) as { n: number }).n !== 0) {
          refuse(ref, 'serial_already_in_stock', 'serial', { serial: d.serialText });
          continue;
        }
        serial = { number: d.serialText, id: known.id };
      }
    } else if (d.locationId !== null && (lot === null || lot.id !== null)) {
      standing = standingStockOpenings(ctx, item.id, d.locationId, lot === null ? null : lot.id);
    }

    // Idempotent on rows: a standing migrated opening of the same position decides skip or conflict.
    const base = { ref, itemId: item.id, locationId: d.locationId, qty, unitCostMinor, totalCostMinor, lot, serial, enableTracking: enable };
    const first = standing[0];
    if (first === undefined) {
      planned.push({ ...base, outcome: 'create' });
      continue;
    }
    const same =
      standing.length === 1 &&
      (!hasSerial || first.location_id === d.locationId) &&
      first.qty === qty &&
      first.unit_cost_minor === unitCostMinor &&
      (first.total_cost_minor ?? null) === totalCostMinor;
    planned.push({ ...base, outcome: same ? 'skip' : 'conflict', reason: same ? 'already_migrated' : 'stock_opening_differs', existingId: first.id });
  }
  // A lot the writer creates takes the date ANY of its rows gave (the row that creates it may carry none).
  const rowsOut = planned.map((p) =>
    p.lot !== null && p.lot.id === null
      ? { ...p, lot: { ...p.lot, expiryDate: lotExpiryInFile.get(`${p.itemId}\u0000${p.lot.number.toLowerCase()}`) ?? null } }
      : p,
  );
  return { rows: rowsOut, refusals, notes };
}

/**
 * The masters a batch of stock rows needs, made ONCE per item, lot and serial through J01's own verbs
 * (D268). Kept per write so two rows of one lot (two locations, or many serials) share the lot they create.
 */
interface StockMasters {
  readonly tracked: Set<string>;
  readonly lots: Map<string, string>;
}

/** Write one stock row: ONE J02 `opening` movement. J02 posts nothing. Throws `WriteAbort` on refusal. */
function writeStockRow(ctx: WorkspaceContext, plan: PlanRow, p: StockPlanned, asOf: string, key: string, masters: StockMasters): string {
  // The six-leg gate (commit_migration, approval, backup) is the authorisation; J02's and J01's own
  // `manage_master_data` assert would add a requirement the migration spec does not carry.
  const moveCtx: WorkspaceContext = { ...ctx, capabilities: allowAllCapabilities };
  const abort = (res: Result): never => {
    throw new WriteAbort({ ...res, ref: p.ref });
  };

  // An item the file turns tracking on for (J01 `item_set_tracking_mode`: refused while it holds stock).
  if (p.enableTracking !== null && !masters.tracked.has(p.itemId)) {
    const res = itemSetTrackingMode(moveCtx, { itemId: p.itemId, mode: p.enableTracking, idempotencyKey: `${key}:track` });
    if (!res.ok) abort(res);
    // Read the ITEM back, never the answer: a replayed memo says ok without having set anything.
    const now = ctx.store.db
      .prepare('SELECT tracking_mode FROM item WHERE workspace_id = ? AND id = ?')
      .get(ctx.workspaceId, p.itemId) as { tracking_mode: string } | undefined;
    if (now?.tracking_mode !== p.enableTracking) abort(err('idempotency_key_conflict', { itemId: p.itemId, trackingMode: p.enableTracking }));
    masters.tracked.add(p.itemId);
  }

  let lotId: string | null = null;
  if (p.lot !== null) {
    const lotKey = `${p.itemId}\u0000${p.lot.number.toLowerCase()}`;
    lotId = p.lot.id ?? masters.lots.get(lotKey) ?? null;
    if (lotId === null) {
      const res = lotCreate(moveCtx, { itemId: p.itemId, number: p.lot.number, expiryDate: p.lot.expiryDate, idempotencyKey: `${key}:lot` });
      if (!res.ok) abort(res);
      // Trust nothing, our own derived key included: the lot ROW the answer names must be THIS row's
      // lot, open to stock, in this workspace. A replayed answer is a memo, so the row is what is read.
      const madeId = (res as unknown as { lot?: { id?: unknown } }).lot?.id;
      const made = typeof madeId !== 'string' ? undefined : (ctx.store.db
        .prepare('SELECT id, item_id, number, status FROM lot WHERE workspace_id = ? AND id = ?')
        .get(ctx.workspaceId, madeId) as { id: string; item_id: string; number: string; status: string } | undefined);
      if (made === undefined || made.item_id !== p.itemId || made.number.toLowerCase() !== p.lot.number.toLowerCase()
        || made.status === 'closed' || made.status === 'archived') {
        abort(err('idempotency_key_conflict', { lot: p.lot.number }));
      }
      lotId = (made as { id: string }).id;
      masters.lots.set(lotKey, lotId);
    }
  }

  let serialId: string | null = null;
  if (p.serial !== null) {
    serialId = p.serial.id;
    if (serialId === null) {
      const res = serialCreate(moveCtx, { itemId: p.itemId, number: p.serial.number, lotId, idempotencyKey: `${key}:serial` });
      if (!res.ok) abort(res);
      const madeId = (res as unknown as { serial?: { id?: unknown } }).serial?.id;
      const made = typeof madeId !== 'string' ? undefined : (ctx.store.db
        .prepare('SELECT id, item_id, number, lot_id, status FROM serial WHERE workspace_id = ? AND id = ?')
        .get(ctx.workspaceId, madeId) as { id: string; item_id: string; number: string; lot_id: string | null; status: string } | undefined);
      if (made === undefined || made.item_id !== p.itemId || made.number.toLowerCase() !== p.serial.number.toLowerCase()
        || (made.lot_id ?? null) !== lotId || made.status === 'scrapped' || made.status === 'archived') {
        abort(err('idempotency_key_conflict', { serial: p.serial.number }));
      }
      serialId = (made as { id: string }).id;
    }
  }

  const locationId = p.locationId ?? ensureDefaultLocation(ctx).locationId;
  const res = inventoryMove(moveCtx, {
    itemId: p.itemId,
    locationId,
    qty: p.qty,
    movementType: 'opening',
    unitCostMinor: p.unitCostMinor,
    ...(p.totalCostMinor !== null ? { totalCostMinor: p.totalCostMinor } : {}),
    effectiveDate: asOf,
    lotId,
    serialId,
    sourceDocumentType: MIGRATED_OPENING_SOURCE,
    sourceDocumentId: plan.id,
    description: 'Datenübernahme Anfangsbestand',
    idempotencyKey: key,
  });
  if (!res.ok) abort(res);
  return (res as unknown as { movement: { id: string } }).movement.id;
}

// --- Fixed assets (H01 + H07) -------------------------------------------------------------------

/** The live A04 opening entry dated on or before the Stichtag, or undefined (newest first). */
export function liveOpeningEntry(ctx: WorkspaceContext, asOf: string): { id: string; date: string } | undefined {
  const candidates = ctx.store.db
    .prepare(
      `SELECT id, date FROM journal_entry
        WHERE workspace_id = ? AND status = 'posted' AND source = 'import' AND idempotency_key LIKE ? AND date <= ?
        ORDER BY date DESC, id DESC`,
    )
    .all(ctx.workspaceId, `${OPENING_KEY_PREFIX}:%`, asOf) as Array<{ id: string; date: string }>;
  return candidates.find((c) => isLiveNow(ctx, c.id));
}

/** The G10 applied map renames source headers to field names; H09's header words read the rest. */
function assetRecords(rows: readonly ParsedRow[], map: readonly AppliedColumnEntry[]): Array<Record<string, string>> {
  return rows.map((row) => {
    const out: Record<string, string> = {};
    const mapped = new Set<string>();
    for (const e of map) {
      if (e.target === null || e.target === undefined || e.target === '') continue;
      const value = row[e.source];
      if (value === undefined) continue;
      out[e.target] = value;
      mapped.add(e.source);
    }
    for (const [header, value] of Object.entries(row)) {
      if (!mapped.has(header) && out[header] === undefined) out[header] = value;
    }
    return out;
  });
}

function classifyAssets(ctx: WorkspaceContext, plan: PlanRow, rows: readonly ParsedRow[], map: readonly AppliedColumnEntry[]): SubledgerClassified {
  const asOf = stichtagOf(ctx, plan);
  const parsed = assetImportRowsFromRecords(assetRecords(rows, map));
  const plannedRows = planAssetImportRows(ctx, parsed.rows, asOf, parsed.errors);
  const standing = new Map(standingMigratedOpenings(ctx).map((o) => [o.assetNumber.toLowerCase(), o]));
  const planned: AssetPlanned[] = [];
  const refusals: SubledgerRefusal[] = [];
  for (const p of plannedRows) {
    const ref = rowRef(p.index);
    if (p.status === 'error') {
      for (const e of p.errors) refusals.push({ ref, reason: e.code, field: e.field, ...(e.detail !== undefined ? { detail: e.detail } : {}) });
      continue;
    }
    const base = {
      ref,
      number: p.number,
      name: p.name,
      categoryId: p.categoryId as string,
      acquisitionDate: p.acquisitionDate as string,
      costRappen: p.costRappen as number,
      accumulatedDeprRappen: p.accumulatedDeprRappen ?? 0,
      ...(p.method !== undefined ? { method: p.method } : {}),
      ...(p.usefulLifeMonths !== undefined ? { usefulLifeMonths: p.usefulLifeMonths } : {}),
      ...(p.decliningRateBp !== undefined ? { decliningRateBp: p.decliningRateBp } : {}),
      locationId: p.locationId ?? null,
    };
    if (p.status === 'exists') {
      const mine = standing.get(p.number.toLowerCase());
      if (mine === undefined) {
        refusals.push({ ref, reason: 'asset_number_taken', field: 'number', detail: { number: p.number, hint: 'a corrected asset is a new record with a new number (D168)' } });
        continue;
      }
      const same = mine.costRappen === base.costRappen && mine.accumulatedDeprRappen === base.accumulatedDeprRappen;
      planned.push({ ...base, outcome: same ? 'skip' : 'conflict', reason: same ? 'already_migrated' : 'asset_opening_differs', existingId: mine.transactionId });
      continue;
    }
    planned.push({ ...base, outcome: 'create' });
  }
  return { rows: planned, refusals };
}

/** Write one asset row: create it (H01), then seat its non-posting opening (H07 seam). Throws on refusal. */
function writeAssetRow(ctx: WorkspaceContext, plan: PlanRow, p: AssetPlanned, asOf: string, openingEntryId: string, key: string): string {
  const created = createAsset(ctx, {
    categoryId: p.categoryId,
    number: p.number,
    name: p.name,
    acquisitionDate: p.acquisitionDate,
    acquisitionCostRappen: p.costRappen,
    ...(p.method !== undefined ? { depreciationMethod: p.method } : {}),
    ...(p.usefulLifeMonths !== undefined ? { usefulLifeMonths: p.usefulLifeMonths } : {}),
    ...(p.decliningRateBp !== undefined ? { decliningRateBp: p.decliningRateBp } : {}),
    locationId: p.locationId,
    idempotencyKey: `${key}:create`,
  });
  if (!created.ok) throw new WriteAbort({ ...created, ref: p.ref });
  const asset = created.asset as { id: string; number: string };
  // Trust nothing, our own derived key included: the asset that came back must be THIS row's.
  if (String(asset.number).toLowerCase() !== p.number.toLowerCase()) {
    throw new WriteAbort(err('idempotency_key_conflict', { ref: p.ref, number: p.number }));
  }
  const opened = assetMigratedOpening(ctx, {
    assetId: asset.id,
    date: asOf,
    costRappen: p.costRappen,
    accumulatedDeprRappen: p.accumulatedDeprRappen,
    openingEntryId,
    planId: plan.id,
    // The opening re-dates the asset to the Stichtag (H07's own rule); the source purchase date stays readable.
    description: `Datenübernahme Anlage ${p.number}, angeschafft ${p.acquisitionDate}`,
    idempotencyKey: `${key}:open`,
  });
  if (!opened.ok) throw new WriteAbort({ ...opened, ref: p.ref });
  return (opened as unknown as { transactionId: string }).transactionId;
}

// --- The shared classifier and writer -----------------------------------------------------------

/** Classify every row of a sub-ledger step (preview, trial load, check and commit all read this). */
export function classifySubledgerRows(
  ctx: WorkspaceContext,
  plan: PlanRow,
  dataClass: SubledgerClass,
  rows: readonly ParsedRow[],
): SubledgerClassified {
  const map = appliedColumnMap(ctx, plan.id);
  return dataClass === 'inventory' ? classifyStock(ctx, rows, map) : classifyAssets(ctx, plan, rows, map);
}

/** Carries a refusal out of a write transaction, rolling every row of the batch back. */
class WriteAbort {
  constructor(readonly result: Result) {}
}

/** Carries a dry run's reading out of the always-rolled-back transaction. */
class DryRunDone<T> {
  constructor(readonly value: T) {}
}

/** Resolved conflicts keep the existing row (a sub-ledger opening is never overwritten in place). */
function toWrite(classified: SubledgerClassified): Planned[] {
  return classified.rows.filter((r) => r.outcome === 'create');
}

/**
 * Write the `create` rows. THE ONLY WRITER (check and commit both call it). Returns the written target
 * id per ref, or throws `WriteAbort` (the caller's transaction rolls every row back).
 */
function writeRows(ctx: WorkspaceContext, plan: PlanRow, step: Pick<StepRow, 'id' | 'data_class'>, classified: SubledgerClassified, keyBase: string): Map<string, string> {
  const asOf = stichtagOf(ctx, plan);
  const written = new Map<string, string>();
  const creates = toWrite(classified);
  if (step.data_class === 'fixed_assets' && creates.length > 0) {
    const opening = liveOpeningEntry(ctx, asOf);
    if (opening === undefined) {
      throw new WriteAbort(
        err('needs_opening_balance', {
          asOf,
          hint: 'commit the opening_balances step (or set the opening balance) first: the asset lines of that entry carry the register',
        }),
      );
    }
    for (const p of creates as AssetPlanned[]) written.set(p.ref, writeAssetRow(ctx, plan, p, asOf, opening.id, `${keyBase}:${p.ref}`));
    return written;
  }
  const masters: StockMasters = { tracked: new Set(), lots: new Map() };
  for (const p of creates as StockPlanned[]) written.set(p.ref, writeStockRow(ctx, plan, p, asOf, `${keyBase}:${p.ref}`, masters));
  return written;
}

// --- The tie-out (G11 stock_control / asset_control read this) ----------------------------------

export interface TieOutFinding {
  /** Why it differs, where the report knows: `old_write_downs_open`, stock read at cost until a person answers (J06 §11.12). */
  readonly reason?: string;
  readonly scope: string;
  readonly subLedgerMinor: number;
  readonly glMinor: number;
  readonly differenceMinor: number;
}

/** `accountIds`: every control account the tie-out read the GL of (the entries on them are what it matched). */
export type TieOut = { ok: true; findings: TieOutFinding[]; accountIds: string[] } | { ok: false; reason: string; detail: Record<string, unknown> };

function readTieOut(ctx: WorkspaceContext, dataClass: SubledgerClass, asOf: string): TieOut {
  const readCtx: WorkspaceContext = { ...ctx, capabilities: allowAllCapabilities };
  if (dataClass === 'inventory') {
    const report = inventoryReconciliationReport(readCtx, { asOf });
    if (!report.ok) return { ok: false, reason: (report as { error?: string }).error ?? 'reconciliation_unavailable', detail: { report: 'inventory_reconciliation_report' } };
    const accounts = report.accounts as Array<{ accountId: string; subLedgerRappen: number; glBalanceRappen: number; deltaRappen: number }>;
    return {
      ok: true,
      findings: accounts.map((a) => ({ scope: accountNumber(ctx, a.accountId), subLedgerMinor: a.subLedgerRappen, glMinor: a.glBalanceRappen, differenceMinor: a.deltaRappen, ...(typeof report.reason === 'string' && a.deltaRappen !== 0 ? { reason: report.reason } : {}) })),
      accountIds: accounts.map((a) => a.accountId),
    };
  }
  const report = assetReconciliationReport(readCtx, { asOf });
  if (!report.ok) return { ok: false, reason: (report as { error?: string }).error ?? 'reconciliation_unavailable', detail: { report: 'asset_reconciliation_report' } };
  const accounts = report.accounts as Array<{ accountId: string; accountNumber: string; role: string; subLedgerRappen: number; glBalanceRappen: number; deltaRappen: number }>;
  const findings: TieOutFinding[] = accounts.map((a) => ({
    scope: `${a.accountNumber}:${a.role}`,
    subLedgerMinor: a.subLedgerRappen,
    glMinor: a.glBalanceRappen,
    differenceMinor: a.deltaRappen,
  }));
  // H07 reconciles the accounts an asset names. An active category's account that no asset names yet
  // but that carries an opening balance is a register gap, never silently out of view.
  const covered = new Set(accounts.map((a) => a.accountId));
  for (const extra of categoryAccountsWithBalance(ctx, asOf, covered)) findings.push(extra);
  return { ok: true, findings, accountIds: [...covered, ...categoryControlAccounts(ctx)] };
}

/** Every active category's cost and accumulated-depreciation account (the register's control accounts). */
function categoryControlAccounts(ctx: WorkspaceContext): string[] {
  const cats = ctx.store.db
    .prepare('SELECT gl_asset_account_id AS cost, gl_accum_depr_account_id AS accum FROM asset_category WHERE workspace_id = ? AND active = 1')
    .all(ctx.workspaceId) as Array<{ cost: string; accum: string }>;
  return cats.flatMap((c) => [c.cost, c.accum]);
}

function accountNumber(ctx: WorkspaceContext, accountId: string): string {
  const row = ctx.store.db.prepare('SELECT number FROM account WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, accountId) as { number: string } | undefined;
  return row?.number ?? accountId;
}

/** Active categories' control accounts no asset names, with a nonzero GL balance at the Stichtag. */
function categoryAccountsWithBalance(ctx: WorkspaceContext, asOf: string, covered: ReadonlySet<string>): TieOutFinding[] {
  const cats = ctx.store.db
    .prepare('SELECT gl_asset_account_id AS cost, gl_accum_depr_account_id AS accum FROM asset_category WHERE workspace_id = ? AND active = 1')
    .all(ctx.workspaceId) as Array<{ cost: string; accum: string }>;
  const roles = new Map<string, Set<'cost' | 'accumulated_depreciation'>>();
  const addRole = (accountId: string, role: 'cost' | 'accumulated_depreciation'): void => {
    if (covered.has(accountId)) return;
    const set = roles.get(accountId) ?? new Set<'cost' | 'accumulated_depreciation'>();
    set.add(role);
    roles.set(accountId, set);
  };
  for (const c of cats) {
    addRole(c.cost, 'cost');
    addRole(c.accum, 'accumulated_depreciation');
  }
  const out: TieOutFinding[] = [];
  for (const [accountId, set] of roles) {
    const role = set.size > 1 ? 'direct' : set.has('cost') ? 'cost' : 'accumulated_depreciation';
    const expr = role === 'accumulated_depreciation' ? 'l.base_credit_minor - l.base_debit_minor' : 'l.base_debit_minor - l.base_credit_minor';
    const gl = (
      ctx.store.db
        .prepare(
          `SELECT COALESCE(SUM(${expr}), 0) AS bal FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
            WHERE e.status = 'posted' AND e.workspace_id = ? AND l.account_id = ? AND e.date <= ?`,
        )
        .get(ctx.workspaceId, accountId, asOf) as { bal: number }
    ).bal;
    if (gl === 0) continue;
    out.push({ scope: `${accountNumber(ctx, accountId)}:${role}`, subLedgerMinor: 0, glMinor: gl, differenceMinor: -gl });
  }
  return out.sort((a, b) => a.scope.localeCompare(b.scope));
}

/**
 * The tie-out a step WILL produce: before the commit the rows are written inside a transaction that is
 * always rolled back and the reconciliation is read there; after it, the reconciliation is read as it
 * stands. A row the writer refuses comes back as `ok:false` with that row's refusal.
 */
export function dryRunTieOut(ctx: WorkspaceContext, plan: PlanRow, step: StepRow, rows: readonly ParsedRow[]): TieOut {
  const dataClass = step.data_class as SubledgerClass;
  const asOf = stichtagOf(ctx, plan);
  if (step.status === 'committed' || step.status === 'verified') return readTieOut(ctx, dataClass, asOf);
  const classified = classifySubledgerRows(ctx, plan, dataClass, rows);
  const firstRefusal = classified.refusals[0];
  if (firstRefusal !== undefined) {
    return { ok: false, reason: 'rows_refused', detail: { count: classified.refusals.length, first: firstRefusal } };
  }
  try {
    ctx.store.discardingChanges(() =>
      ctx.store.tx(() => {
        writeRows(ctx, plan, step, classified, `migdry:${step.id}`);
        throw new DryRunDone(readTieOut(ctx, dataClass, asOf));
      }),
    );
  } catch (e) {
    if (e instanceof DryRunDone) return e.value as TieOut;
    if (e instanceof WriteAbort) {
      const r = e.result as unknown as Record<string, unknown>;
      return { ok: false, reason: String(r.error ?? 'write_refused'), detail: r };
    }
    throw e;
  }
  return { ok: false, reason: 'dry_run_incomplete', detail: {} };
}

// --- The commit and the rollback (steps.ts routes here) -----------------------------------------

function waived(ctx: WorkspaceContext, step: StepRow, kind: string, scope: string): boolean {
  return (
    ctx.store.db
      .prepare("SELECT 1 FROM migration_control_total WHERE workspace_id = ? AND step_id = ? AND kind = ? AND scope = ? AND status = 'waived'")
      .get(ctx.workspaceId, step.id, kind, scope) !== undefined
  );
}

/**
 * Commit a sub-ledger step: refuse the whole batch on any row in error, write every `create` row through
 * the one writer, then re-read the tie-out on what was written and refuse (rolling everything back) on
 * any unwaived difference. Returns the per-row outcomes for the step's audit trail.
 */
export function commitSubledgerStep(
  ctx: WorkspaceContext,
  plan: PlanRow,
  step: StepRow,
  rows: readonly ParsedRow[],
  commitKey: string,
): Result & { results?: CrudRowResult[] } {
  const dataClass = step.data_class as SubledgerClass;
  const classified = classifySubledgerRows(ctx, plan, dataClass, rows);
  if (classified.refusals.length > 0) {
    return err('rows_refused', {
      dataClass,
      refusals: classified.refusals,
      reason: 'no row was taken over: fix the named rows and retry',
    });
  }
  const targetKind = dataClass === 'inventory' ? 'stock_movement' : 'asset_transaction';
  try {
    return ctx.store.tx(() => {
      const written = writeRows(ctx, plan, step, classified, `migstep:${step.id}:${commitKey}`);
      const tie = readTieOut(ctx, dataClass, stichtagOf(ctx, plan));
      const { kind, reason } = TIE_OUT[dataClass];
      if (!tie.ok) throw new WriteAbort(err(reason, { kind, cause: tie.reason, ...tie.detail }));
      const off = tie.findings.find((f) => f.differenceMinor !== 0 && !waived(ctx, step, kind, f.scope));
      if (off !== undefined) {
        throw new WriteAbort(err(reason, { kind, scope: off.scope, subLedgerMinor: off.subLedgerMinor, glMinor: off.glMinor, differenceMinor: off.differenceMinor, ...(off.reason === undefined ? {} : { cause: off.reason }) }));
      }
      // Critic B1: record the exact entries whose sum the tie-out just matched, in this same transaction. A02
      // refuses to reverse any of them until this step is rolled back (`tieoutEntries.ts`).
      if (written.size > 0) recordTieoutEntries(ctx, step.id, tie.accountIds, stichtagOf(ctx, plan));
      const results: CrudRowResult[] = classified.rows.map((r) => {
        const id = written.get(r.ref);
        if (id !== undefined) return { ref: r.ref, outcome: 'created', targetKind, targetId: id };
        return { ref: r.ref, outcome: 'skipped', targetKind, ...(r.existingId !== undefined ? { targetId: r.existingId } : {}), reason: r.reason ?? 'kept_existing' };
      });
      return { ok: true as const, results };
    });
  } catch (e) {
    if (e instanceof WriteAbort) return e.result;
    throw e;
  }
}

/**
 * Take a committed sub-ledger step back, posting nothing (the GL half is A04's). Stock: one compensating
 * J02 `adjustment` per migrated opening this step wrote (on the same lot and serial; the masters stay), refused `stock_moved_since` while any other
 * movement of that item stands. Assets: one compensating `opening_reversal` per migrated opening and the
 * asset archived, refused `asset_moved_since` while any other event stands on it. All or nothing.
 */
export function rollbackSubledgerStep(ctx: WorkspaceContext, step: StepRow, rollbackKey: string): Result & { undone?: string[] } {
  // Undoing a takeover empties shelves nobody sold from: it is no reason to reorder (D01 §12).
  return withoutLowStock(() => rollbackSubledgerStepRows(ctx, step, rollbackKey));
}

function rollbackSubledgerStepRows(ctx: WorkspaceContext, step: StepRow, rollbackKey: string): Result & { undone?: string[] } {
  const prefix = `migstep:${step.id}:`;
  const undone: string[] = [];
  try {
    return ctx.store.tx(() => {
      if (step.data_class === 'inventory') {
        const openings = ctx.store.db
          .prepare(
            `SELECT m.id, m.item_id, m.location_id, m.lot_id, m.serial_id, m.qty, m.unit_cost_minor, m.moved_at FROM stock_movement m
              WHERE m.workspace_id = ? AND m.movement_type = 'opening' AND m.ref_kind = ? AND m.idempotency_key LIKE ?
                AND NOT EXISTS (SELECT 1 FROM stock_movement c WHERE c.workspace_id = m.workspace_id
                                  AND c.ref_kind = 'stock_movement' AND c.ref_id = m.id)
              ORDER BY m.created_at, m.id`,
          )
          .all(ctx.workspaceId, MIGRATED_OPENING_SOURCE, `${prefix}%`) as Array<{ id: string; item_id: string; location_id: string; lot_id: string | null; serial_id: string | null; qty: number; unit_cost_minor: number | null; moved_at: string }>;
        const moveCtx: WorkspaceContext = { ...ctx, capabilities: allowAllCapabilities };
        // "Another movement" is anything but this step's own openings and a compensated earlier migration
        // opening pair (which nets to nothing): with none, the negative adjustment at the opening's own
        // cost takes exactly the opening's value back under every valuation method.
        const otherMovement = ctx.store.db.prepare(
          `SELECT s.id FROM stock_movement s
            WHERE s.workspace_id = ? AND s.item_id = ?
              AND NOT (s.movement_type = 'opening' AND s.ref_kind = ?
                       AND (s.idempotency_key LIKE ?
                            OR EXISTS (SELECT 1 FROM stock_movement c WHERE c.workspace_id = s.workspace_id
                                         AND c.ref_kind = 'stock_movement' AND c.ref_id = s.id)))
              AND NOT (s.ref_kind = 'stock_movement'
                       AND EXISTS (SELECT 1 FROM stock_movement o WHERE o.workspace_id = s.workspace_id AND o.id = s.ref_id
                                     AND o.movement_type = 'opening' AND o.ref_kind = ?))
            LIMIT 1`,
        );
        for (const o of openings) {
          const other = otherMovement.get(ctx.workspaceId, o.item_id, MIGRATED_OPENING_SOURCE, `${prefix}%`, MIGRATED_OPENING_SOURCE) as { id: string } | undefined;
          if (other !== undefined) throw new WriteAbort(err('stock_moved_since', { itemId: o.item_id, movementId: other.id, hint: 'undo the later movements of this item first' }));
          const res = inventoryMove(moveCtx, {
            itemId: o.item_id,
            locationId: o.location_id,
            qty: -o.qty,
            // D268: the compensation leaves on the opening's own lot and serial (J02 demands them of a tracked item).
            lotId: o.lot_id,
            serialId: o.serial_id,
            movementType: 'adjustment',
            unitCostMinor: o.unit_cost_minor,
            effectiveDate: o.moved_at,
            sourceDocumentType: 'stock_movement',
            sourceDocumentId: o.id,
            description: 'Datenübernahme rückgängig',
            idempotencyKey: `migrollback:${step.id}:${rollbackKey}:${o.id}`,
          }, { storedDay: true });
          if (!res.ok) throw new WriteAbort({ ...res, movementId: o.id });
          undone.push(o.id);
        }
      } else {
        const openings = standingMigratedOpenings(ctx).filter((o) => {
          const k = ctx.store.db.prepare('SELECT idempotency_key FROM asset_transaction WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, o.transactionId) as { idempotency_key: string | null };
          return typeof k.idempotency_key === 'string' && k.idempotency_key.startsWith(prefix);
        });
        for (const o of openings) {
          const res = reverseMigratedOpening(ctx, o, 'Datenübernahme rückgängig');
          if (!res.ok) throw new WriteAbort(res);
          undone.push(o.transactionId);
        }
      }
      return { ok: true as const, undone };
    });
  } catch (e) {
    if (e instanceof WriteAbort) return e.result;
    throw e;
  }
}

/** The refusals of a sub-ledger batch as G09's preview `errors[]` strings (`row:N:reason`). */
export function refusalStrings(classified: SubledgerClassified): string[] {
  return classified.refusals.map((r) => `${r.ref}:${r.reason}`);
}
