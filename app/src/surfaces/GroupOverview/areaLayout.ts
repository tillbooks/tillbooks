/**
 * D211 point 4: how one person arranged the tiles of an area page, read off `area.layout`. Pure, so the
 * arrangement rules are unit-tested as data (the Übersicht's `layout.ts` precedent, whose `moveSlot`,
 * `moveSlotTo` and `toggleSlot` arrange these slots too).
 *
 * THE VALUE. One object for every area page, keyed by the area's navId; each value the ordered list of
 * that area's tiles, `{ id, on, size? }`. An area the object does not name is the default arrangement.
 *
 * NORMALISED ON EVERY READ against the area's pages in the person's menu (`menuIds`): a stored id that is
 * not a page of the area now is dropped, a page the list never names is appended, shown, at its menu
 * place among the new ones. So a page added to the menu later, or moved in "Menü anpassen", is never lost
 * on an area page, and a preference never shows a page the menu no longer has.
 *
 * SIZE. `large` or `small` when the person chose one. Absent, the page's own default applies: large when
 * it carries a key figure, small otherwise (`isLarge`).
 */
import type { PrefValue } from '../../lib/prefs';

export type AreaTileSize = 'large' | 'small';

/**
 * One tile of an area page: a page navId, shown or hidden, and its size when the person chose one. The
 * shape of the Übersicht's `Slot` plus a size, so its `moveSlotTo` and `toggleSlot` arrange it.
 */
export interface AreaSlot {
  id: string;
  on: boolean;
  size?: AreaTileSize;
}

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

function slotOf(raw: unknown): AreaSlot | null {
  if (!isRecord(raw) || typeof raw.id !== 'string' || raw.id === '') return null;
  return { id: raw.id, on: raw.on !== false, ...(raw.size === 'large' || raw.size === 'small' ? { size: raw.size } : {}) };
}

/** The stored list of `areaId`, each id once in the stored order (nothing for an area never arranged). */
function storedOf(value: unknown, areaId: string): AreaSlot[] {
  const list = isRecord(value) ? value[areaId] : undefined;
  if (!Array.isArray(list)) return [];
  const out: AreaSlot[] = [];
  for (const raw of list) {
    const slot = slotOf(raw);
    if (slot !== null && !out.some((s) => s.id === slot.id)) out.push(slot);
  }
  return out;
}

/** Whether the person arranged `areaId` at all (Zurücksetzen has something to undo). */
export function isArranged(value: unknown, areaId: string): boolean {
  return isRecord(value) && Array.isArray(value[areaId]);
}

/**
 * The tiles of `areaId` in the person's order over the area's pages now (`menuIds`, the person's menu
 * order): the stored slots of those pages first, then every page the list never names, shown.
 */
export function areaArrangement(value: unknown, areaId: string, menuIds: readonly string[]): AreaSlot[] {
  const can = new Set(menuIds);
  const out = storedOf(value, areaId).filter((s) => can.has(s.id));
  for (const id of menuIds) if (!out.some((s) => s.id === id)) out.push({ id, on: true });
  return out;
}

/** The whole preference with `areaId` set to `slots` (only what differs from nothing), the rest kept. */
export function withArea(value: unknown, areaId: string, slots: readonly AreaSlot[]): PrefValue {
  const base = isRecord(value) ? { ...value } : {};
  base[areaId] = slots.map((s) => ({ id: s.id, on: s.on, ...(s.size !== undefined ? { size: s.size } : {}) }));
  return base as unknown as PrefValue;
}

/** The whole preference without `areaId`: that area back to its default, every other area kept. */
export function withoutArea(value: unknown, areaId: string): PrefValue {
  const base = isRecord(value) ? { ...value } : {};
  delete base[areaId];
  return base as unknown as PrefValue;
}

/**
 * Whether a tile shows large: the person's choice, else large exactly when the page carries a key figure
 * (`hasFigure`: the figure is there, or while the read is in flight, the page can carry one).
 */
export function isLarge(slot: AreaSlot, hasFigure: boolean): boolean {
  return slot.size === undefined ? hasFigure : slot.size === 'large';
}

/** `slots` with `id` switched between large and small, from what it shows now, a new array. */
export function toggleSize(slots: readonly AreaSlot[], id: string, largeNow: boolean): AreaSlot[] {
  return slots.map((s) => (s.id === id ? { ...s, size: largeNow ? ('small' as const) : ('large' as const) } : s));
}

/**
 * The column count a grid of `count` large tiles allows at most, so no row is left nearly empty and a
 * lone tile never stretches over the whole width: two for one or two tiles, the count itself up to four,
 * then three or four, whichever fills the last row better (the Übersicht's `balancedColumns` rule).
 */
export function largeColumns(count: number): number {
  if (count <= 2) return 2;
  if (count <= 4) return count;
  const fill = (cols: number): number => (count % cols === 0 ? 1 : (count % cols) / cols);
  return fill(3) > fill(4) ? 3 : 4;
}
