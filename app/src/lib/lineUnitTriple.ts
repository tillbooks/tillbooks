/**
 * D00 G1 r6 F2, design v4.4 section 6 (the Studio contract): the unit keys an editor sends with an item line, on every
 * save, through the two builders here and nowhere else. A line that carries a stamp
 * (a unit other than the stock unit, as the engine answered it) sends that stamp; any other item line sends its
 * item's stock unit at the factor 1/1, which the engine reads as "the stock unit, no triple" (`lineDecision.ts`, THE decider). A line
 * that names its unit this way is never a price without its unit, so a Serie saved before units went on still saves.
 * When the item's stock unit is not known (an item outside the loaded catalog), nothing is sent, as before.
 */
export interface UnitTriple {
  unit: string;
  unitNum: number;
  unitDen: number;
}

/**
 * The unit keys of a STORED item line (design v4.4 section 6, shape 1 and 2): its stamp as read; (v4.3, R1) else its
 * label as read (`unitLabel`: a unit name with no factor, the stock unit with that text), sent back as `unit` with no
 * factor, so the line keeps its text (B9l); else the stock unit at 1/1 (shape 2).
 */
export function lineUnitTriple(stamp: UnitTriple | undefined, stockUnit: string | null | undefined, label?: string | null): UnitTriple | { unit: string } | Record<string, never> {
  if (stamp !== undefined) return { unit: stamp.unit, unitNum: stamp.unitNum, unitDen: stamp.unitDen };
  if (typeof label === 'string' && label.trim().length > 0) return { unit: label.trim() };
  if (typeof stockUnit === 'string' && stockUnit.trim().length > 0) return { unit: stockUnit.trim(), unitNum: 1, unitDen: 1 };
  return {};
}

/** What `item_unit_list` answers for one item: whether `items.units` is on, its stock unit and its own units. */
export interface ItemUnitsAnswer {
  enabled: boolean;
  stockUnit?: string | null;
  units: readonly { unit: string; num: number; den: number }[];
}

/**
 * The unit keys of a unit the person TYPED (design v4.4 section 6, shape 3, and shape 4 for a fill): a unit the item
 * knows travels with its live factor from `item_unit_list`, the stock unit at 1/1; a name the item does not know goes
 * as text with no factor (A10, kept as a label). A factor is sent only when the list answers `enabled: true`: with
 * `items.units` off the list still answers the item's units, and a factor would be refused (A5), so the typed text
 * goes as today (D278). No answer (the list could not be read) sends the text alone.
 */
export function typedUnitTriple(units: ItemUnitsAnswer | null | undefined, typed: string | null | undefined): UnitTriple | { unit: string } | Record<string, never> {
  const name = typeof typed === 'string' ? typed.trim() : '';
  if (name === '') return {};
  if (units === null || units === undefined || units.enabled !== true) return { unit: name };
  if (typeof units.stockUnit === 'string' && units.stockUnit === name) return { unit: name, unitNum: 1, unitDen: 1 };
  const known = units.units.find((u) => u.unit === name);
  return known !== undefined ? { unit: name, unitNum: known.num, unitDen: known.den } : { unit: name };
}

/** The `item_unit_list` answer read off a response body, or null when it is not one. */
export function itemUnitsOf(body: unknown): ItemUnitsAnswer | null {
  if (body === null || typeof body !== 'object' || (body as { ok?: unknown }).ok !== true) return null;
  const b = body as { enabled?: unknown; stockUnit?: unknown; units?: unknown };
  const units = Array.isArray(b.units)
    ? (b.units as Record<string, unknown>[])
        .filter((u) => typeof u.unit === 'string' && typeof u.num === 'number' && typeof u.den === 'number')
        .map((u) => ({ unit: u.unit as string, num: u.num as number, den: u.den as number }))
    : [];
  return { enabled: b.enabled === true, stockUnit: typeof b.stockUnit === 'string' ? b.stockUnit : null, units };
}

/** The stock unit of an item in a loaded catalog (`list_items` answers it as `unit`), or undefined. */
export function stockUnitIn(catalog: readonly { id: string; unit?: string | null }[] | null | undefined, itemId: string | null | undefined): string | undefined {
  if (catalog === null || catalog === undefined || typeof itemId !== 'string' || itemId.length === 0) return undefined;
  const unit = catalog.find((i) => i.id === itemId)?.unit;
  return typeof unit === 'string' && unit.length > 0 ? unit : undefined;
}
