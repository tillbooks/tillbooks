/**
 * D211 point 4: how one person arranged the tiles of an area page, read off `area.layout`. Pure, so the
 * arrangement rules are unit-tested as data (the Übersicht's `layout.ts` precedent, whose `moveSlot`,
 * `moveSlotTo` and `toggleSlot` arrange these slots too).
 *
 * THE VALUE. One object for every area page, keyed by the area's navId; each value the ordered list of
 * that area's tiles, `{ id, on, size?, c? }`. An area the object does not name is the default arrangement.
 *
 * NORMALISED ON EVERY READ against the area's pages in the person's menu (`menuIds`): a stored id that is
 * not a page of the area now is dropped, a page the list never names is appended, shown, at its menu
 * place among the new ones. So a page added to the menu later, or moved in "Menü anpassen", is never lost
 * on an area page, and a preference never shows a page the menu no longer has.
 *
 * SIZE. `large` or `small` when the person chose one. Absent, the page's own default applies: large when
 * it carries a key figure, small otherwise (`isLarge`). `c` is the width its corner was pulled to, in columns of twelve;
 * absent, the tile is as wide as a column of the page.
 */
import { BOX_WIDTHS } from '../../components/workspace/useCornerPull';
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
  c?: number;
}

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

function slotOf(raw: unknown): AreaSlot | null {
  if (!isRecord(raw) || typeof raw.id !== 'string' || raw.id === '') return null;
  return {
    id: raw.id,
    on: raw.on !== false,
    ...(raw.size === 'large' || raw.size === 'small' ? { size: raw.size } : {}),
    ...(BOX_WIDTHS.some((w) => w === raw.c) ? { c: raw.c as number } : {}),
  };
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

/**
 * `slots` with the stored tiles of `areaId` that are not on the page now, each behind the tile it stood behind: a page
 * the person may not open today (start-1) keeps its place and its size for the day the right returns.
 */
function withUnseen(value: unknown, areaId: string, slots: readonly AreaSlot[]): AreaSlot[] {
  const out = [...slots];
  let before: string | null = null;
  for (const slot of storedOf(value, areaId)) {
    if (!out.some((s) => s.id === slot.id)) out.splice(before === null ? 0 : out.findIndex((s) => s.id === before) + 1, 0, slot);
    before = slot.id;
  }
  return out;
}

/** The whole preference with `areaId` set to `slots` (only what differs from nothing), the rest kept. */
export function withArea(value: unknown, areaId: string, slots: readonly AreaSlot[]): PrefValue {
  const base = isRecord(value) ? { ...value } : {};
  base[areaId] = withUnseen(value, areaId, slots).map((s) => ({ id: s.id, on: s.on, ...(s.size !== undefined ? { size: s.size } : {}), ...(s.c !== undefined ? { c: s.c } : {}) }));
  return base as unknown as PrefValue;
}

/** The whole preference with `areaId` as `before` held it (nothing there: its default), every other area kept. */
export function withStoredArea(value: unknown, before: unknown, areaId: string): PrefValue {
  if (!isArranged(before, areaId)) return withoutArea(value, areaId);
  return { ...(isRecord(value) ? value : {}), [areaId]: (before as Record<string, unknown>)[areaId] } as unknown as PrefValue;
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

/** The rows of a small and of a large tile, as its corner counts them. */
export const rowsOf = (large: boolean): number => (large ? 2 : 1);

/**
 * `slots` with `id` pulled to a size, a new array: the width when one was chosen, large or small only where the pull
 * changed it, so a tile pulled wider still follows its figure.
 */
export function resizeTile(slots: readonly AreaSlot[], id: string, to: { w: number | null; h: number }, largeNow: boolean): AreaSlot[] {
  return slots.map((s) => {
    if (s.id !== id) return s;
    const large = to.h > 1;
    return { ...s, ...(large === largeNow ? {} : { size: large ? ('large' as const) : ('small' as const) }), ...(to.w === null ? {} : { c: to.w }) };
  });
}
