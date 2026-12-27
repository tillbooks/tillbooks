/**
 * D178 points 12 and 13, D180: what the Übersicht shows, read off the person's preferences. Pure, so the
 * arrangement rules are unit-tested as data.
 *
 * The widget and tile ids and each content's default set come from the engine's own preference registry
 * (`src/core/customization/prefDefs/overview.ts`, imported at runtime like every pref default), so the
 * Studio and an agent reading `overview.widgets` or `overview.tiles` agree on the vocabulary by
 * construction.
 *
 * D180 made the cards ONE free library: every one of the six cards is a slot, shown or hidden, in any
 * content. `overview.content` is only the default set an empty list stands for (and the set it fills in
 * for a card a stored list never names), so an old stored list keeps meaning what it meant.
 */
import {
  OVERVIEW_COMPARE_MODES,
  OVERVIEW_CONTENT_WIDGETS,
  OVERVIEW_TILE_IDS,
  OVERVIEW_TILES_DOUBLE_BY_DEFAULT,
  OVERVIEW_TILES_FULL_BY_DEFAULT,
  OVERVIEW_TILES_LEAD_BY_DEFAULT,
  OVERVIEW_TILES_OFF_BY_DEFAULT,
  OVERVIEW_WIDGET_IDS,
  type OverviewTileId,
  type OverviewWidgetId,
} from '../../../../src/core/customization/prefDefs/overview.js';
import { BOX_WIDTHS } from '../../components/workspace/useCornerPull';

export type OverviewContent = 'bexio' | 'trends' | 'figures';
/** D214 point 6 adds `footer`: the waiting count and Bankzeilen buchen as the bank card's last line. */
export type BankActionPlace = 'tile' | 'card' | 'bar' | 'footer';
export type { OverviewTileId, OverviewWidgetId };

/** Anything arranged on the page: an id, and whether it shows. */
export interface Slot<Id extends string = string> {
  id: Id;
  on: boolean;
}

/** The size a person pulled a box to (24.12.2026): columns of twelve and rows. Absent, the box has the size it always had. */
export interface PulledSize {
  c?: number;
  r?: number;
}

/** A card under the key figures. `w: 'full'` spans the whole row; absent is half. A pulled width (`c`) goes before it. */
export interface WidgetSlot extends Slot<OverviewWidgetId>, PulledSize {
  w?: 'full';
}

/** D186: what a key figure compares with; `none` is no comparison line. */
export type CompareMode = (typeof OVERVIEW_COMPARE_MODES)[number];

/**
 * A key figure (the bank item, `bank_inbox`, among them while it sits in the tile zone). D186: its width
 * (`w`, absent is the tile's default: double for the bank figure, single for the rest), its own
 * comparison (`compare`, absent follows the page's `overview.compare`) and its twelve-month line (`trend`).
 * D201: the suggestions card spans the whole row (`full`, its default) or two columns (`double`).
 */
export interface TileSlot extends Slot<OverviewTileId>, PulledSize {
  w?: 'single' | 'double' | 'full';
  compare?: CompareMode;
  /** D216 U3: the card's own choice of its twelve-month line; absent follows `overview.figure_trend`. */
  trend?: boolean;
}

const COMPARE_SET: ReadonlySet<string> = new Set(OVERVIEW_COMPARE_MODES);
/** The key figures D186 added (09.11.2026): a layout saved before them never names them. */
const ADDED_BY_D186: ReadonlySet<string> = new Set(['bank_balance', 'free_cash', 'runway', 'low_point', 'expense', 'result', 'margin', 'revenue_ltm', 'dso', 'top_customer', 'auto_rate', 'receipt_rate', 'suggestions']);
const OFF_BY_DEFAULT: ReadonlySet<string> = new Set(OVERVIEW_TILES_OFF_BY_DEFAULT);
const DOUBLE_BY_DEFAULT: ReadonlySet<string> = new Set(OVERVIEW_TILES_DOUBLE_BY_DEFAULT);
const FULL_BY_DEFAULT: ReadonlySet<string> = new Set(OVERVIEW_TILES_FULL_BY_DEFAULT);
const LEAD_BY_DEFAULT: ReadonlySet<string> = new Set(OVERVIEW_TILES_LEAD_BY_DEFAULT);

/** D201: the items whose size choice is the whole row or two columns (the suggestions card). */
export function spansRow(id: string): boolean {
  return FULL_BY_DEFAULT.has(id);
}

/** D201: whether an item spans the whole row: its own choice, else its default. */
export function isFull(slot: TileSlot): boolean {
  if (slot.c !== undefined) return slot.c === 12;
  if (!spansRow(slot.id)) return false;
  return slot.w === undefined || slot.w === 'full';
}

/** Whether a tile shows double width, and what a wide one shows: from a half on when pulled, its own choice, else its default. */
export function isDouble(slot: TileSlot): boolean {
  if (slot.c !== undefined) return slot.c >= 6 && slot.c < 12;
  if (spansRow(slot.id)) return slot.w === 'double';
  return slot.w === undefined ? DOUBLE_BY_DEFAULT.has(slot.id) : slot.w === 'double';
}

/** The comparison a tile shows: its own, else the page's. */
export function compareOf(slot: TileSlot, page: CompareMode): CompareMode {
  return slot.compare ?? page;
}

export function asCompare(value: unknown): CompareMode {
  return typeof value === 'string' && COMPARE_SET.has(value) ? (value as CompareMode) : 'previous_year';
}

const KNOWN_WIDGETS: ReadonlySet<string> = new Set(OVERVIEW_WIDGET_IDS);
const KNOWN_TILES: ReadonlySet<string> = new Set(OVERVIEW_TILE_IDS);

/** A pulled size as stored: only the named widths and one to three rows count, anything else is as if nobody pulled. */
function pulledOf(raw: { c?: unknown; r?: unknown }): PulledSize {
  return {
    ...(BOX_WIDTHS.some((w) => w === raw.c) ? { c: raw.c as number } : {}),
    ...(raw.r === 2 || raw.r === 3 ? { r: raw.r } : {}),
  };
}

function widgetOf(raw: unknown): WidgetSlot | null {
  if (raw === null || typeof raw !== 'object') return null;
  const { id, on, w } = raw as { id?: unknown; on?: unknown; w?: unknown };
  if (typeof id !== 'string' || !KNOWN_WIDGETS.has(id)) return null;
  return { id: id as OverviewWidgetId, on: on !== false, ...(w === 'full' ? { w: 'full' as const } : {}), ...pulledOf(raw) };
}

function tileOf(raw: unknown): TileSlot | null {
  if (raw === null || typeof raw !== 'object') return null;
  const { id, on, w, compare, trend } = raw as { id?: unknown; on?: unknown; w?: unknown; compare?: unknown; trend?: unknown };
  if (typeof id !== 'string' || !KNOWN_TILES.has(id)) return null;
  return {
    id: id as OverviewTileId,
    on: on !== false,
    ...(w === 'single' || w === 'double' || (w === 'full' && spansRow(id)) ? { w } : {}),
    ...(typeof compare === 'string' && COMPARE_SET.has(compare) ? { compare: compare as CompareMode } : {}),
    ...(typeof trend === 'boolean' ? { trend } : {}),
    ...pulledOf(raw),
  };
}

/** A slot as stored: only what differs from nothing (D186 widths, comparisons and lines included). */
function storedTile(s: TileSlot): TileSlot {
  return {
    id: s.id,
    on: s.on,
    ...(s.w !== undefined ? { w: s.w } : {}),
    ...(s.compare !== undefined ? { compare: s.compare } : {}),
    ...(typeof s.trend === 'boolean' ? { trend: s.trend } : {}),
    ...pulledOf(s),
  };
}

/** The stored entries a reader understands, each id once, in the stored order. */
function storedSlots<T extends Slot>(stored: unknown, read: (raw: unknown) => T | null): T[] {
  const out: T[] = [];
  if (!Array.isArray(stored)) return out;
  for (const raw of stored) {
    const slot = read(raw);
    if (slot !== null && !out.some((s) => s.id === slot.id)) out.push(slot);
  }
  return out;
}

/**
 * All six cards in the person's order: the stored slots first (each once, any card, D180), then every
 * card of the chosen content the list never names, shown, then every other card, hidden. An empty list is
 * therefore exactly the content's default set, with the rest waiting as hidden slots.
 */
export function arrangement(content: OverviewContent, stored: unknown): WidgetSlot[] {
  const offered = OVERVIEW_CONTENT_WIDGETS[content];
  const out = storedSlots(stored, widgetOf);
  for (const id of offered) if (!out.some((s) => s.id === id)) out.push({ id, on: true });
  for (const id of OVERVIEW_WIDGET_IDS) if (!out.some((s) => s.id === id)) out.push({ id, on: false });
  return out;
}

/** The value to store for the cards: every slot, its width only when it is full. */
export function withSlots(slots: readonly WidgetSlot[]): WidgetSlot[] {
  return slots.map((s) => ({ id: s.id, on: s.on, ...(s.w === 'full' ? { w: 'full' as const } : {}), ...pulledOf(s) }));
}

/**
 * The key figures in the person's order, over the tiles this person can see right now (`available`, in
 * the order the read answered): the stored slots of those first, then every available tile the list
 * never names, shown. A stored id that is not available (no right, not set up, unknown) is dropped here,
 * so a preference never widens what the read returned.
 */
export function tileArrangement(stored: unknown, available: readonly string[]): TileSlot[] {
  const can = new Set(available);
  const out = storedSlots(stored, tileOf).filter((s) => can.has(s.id));
  // D186: a tile the list never names starts shown, unless it is one of the library's hidden ones. The
  // books' cash figure yields to the bank figure only where the bank figure is there to replace it: a role
  // that may not read bank lines keeps the books' figure as its money tile.
  const offByDefault = (id: string): boolean => OFF_BY_DEFAULT.has(id) && (id !== 'cash' || can.has('bank_balance'));
  const lead: TileSlot[] = [];
  for (const id of available) {
    if (!KNOWN_TILES.has(id) || out.some((s) => s.id === id)) continue;
    // D201: an item that leads by default (the suggestions card) leads a list saved before it existed too.
    if (LEAD_BY_DEFAULT.has(id)) lead.push({ id: id as OverviewTileId, on: !offByDefault(id) });
    else out.push({ id: id as OverviewTileId, on: !offByDefault(id) });
  }
  return [...lead, ...out];
}

/**
 * The value to store for the tiles: the arranged slots, and the stored ones this person cannot see now, each kept behind
 * the one it stood behind. The list is one for every company, so a card without the right to it here keeps its place there.
 */
export function withTiles(stored: unknown, slots: readonly TileSlot[]): TileSlot[] {
  const out = slots.map(storedTile);
  const before = storedSlots(stored, tileOf);
  before.forEach((slot, i) => {
    if (out.some((s) => s.id === slot.id)) return;
    // The ones before it are in `out` by now, seen or not, so the first entry leads and every other one has a neighbour.
    const neighbour = i === 0 ? -1 : out.findIndex((s) => s.id === before[i - 1]?.id);
    out.splice(neighbour + 1, 0, slot);
  });
  return out;
}

/** `slots` with the one at `index` moved by `delta` (clamped), a new array. */
export function moveSlot<T>(slots: readonly T[], index: number, delta: number): T[] {
  const next = [...slots];
  const target = Math.max(0, Math.min(next.length - 1, index + delta));
  const [moved] = next.splice(index, 1);
  if (moved !== undefined) next.splice(target, 0, moved);
  return next;
}

/** `slots` with `id` moved into `overId`'s place (a drop), a new array; unchanged for an unknown id. */
export function moveSlotTo<T extends Slot>(slots: readonly T[], id: string, overId: string): T[] {
  const from = slots.findIndex((s) => s.id === id);
  const to = slots.findIndex((s) => s.id === overId);
  if (from < 0 || to < 0) return [...slots];
  return moveSlot(slots, from, to - from);
}

/** `slots` with `id` switched on or off, a new array. */
export function toggleSlot<T extends Slot>(slots: readonly T[], id: string): T[] {
  return slots.map((s) => (s.id === id ? { ...s, on: !s.on } : s));
}

/** D186: the tile `id` with its own comparison, or following the page again (`null`), a new array. */
export function setTileCompare(slots: readonly TileSlot[], id: string, mode: CompareMode | null): TileSlot[] {
  return slots.map((s) => {
    if (s.id !== id) return s;
    const { compare: _drop, ...rest } = s;
    return mode === null ? rest : { ...rest, compare: mode };
  });
}

/**
 * D186: the tile `id` with its twelve-month line switched on or off, a new array. D216 U3: `byDefault` is the
 * person's `overview.figure_trend` (on by default); a card that matches it stores nothing, one that differs says so.
 */
export function toggleTileTrend(slots: readonly TileSlot[], id: string, byDefault = false): TileSlot[] {
  return slots.map((s) => {
    if (s.id !== id) return s;
    const { trend, ...rest } = s;
    const next = !(trend ?? byDefault);
    return next === byDefault ? rest : { ...rest, trend: next };
  });
}

/** D216 U3: whether a card shows its twelve-month line: its own choice, else the person's default. */
export function trendShown(slot: Pick<TileSlot, 'trend'>, byDefault: boolean): boolean {
  return slot.trend ?? byDefault;
}

/** The box `id` pulled to a size, a new array. One row is every box's own height, so it is not stored. */
export function resizeSlot<T extends Slot & PulledSize>(slots: readonly T[], id: string, size: { w: number | null; h: number }): T[] {
  return slots.map((s) => {
    if (s.id !== id) return s;
    const { c: _c, r: _r, ...rest } = s;
    return { ...(rest as T), ...(size.w === null ? {} : { c: size.w }), ...(size.h > 1 ? { r: size.h } : {}) };
  });
}

/** The layout a saved dashboard view carries (D180), read defensively. */
export interface ViewLayout {
  rangePreset?: 'month' | 'quarter' | 'year' | 'custom';
  /** The dates of a `custom` period, when the view stored them. */
  custom?: { from: string; to: string };
  widgets?: WidgetSlot[];
  bankAction?: BankActionPlace;
  /** The whole key-figure arrangement, every tile shown or hidden: replaces the person's. */
  tiles?: TileSlot[];
  /**
   * Only an order (a view saved before D180, or by an agent with `columns` alone): these tiles first,
   * shown, and every tile it does not name left exactly as the person has it (`withTileOrder`).
   */
  tileOrder?: OverviewTileId[];
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * What applying a saved view writes. A D180 view carries the whole layout in `filters`
 * (`{ rangePreset, from?, to?, widgets, bankAction, tiles }`); `columns` (the visible tiles in order)
 * stays for agents. An older view, or one an agent saved with `columns` only, says nothing about the
 * tiles it does not name, so those (the bank item among them) are left as they are rather than
 * hidden. A part the view does not carry is left alone.
 */
export function viewLayout(view: { filters?: unknown; columns?: unknown }): ViewLayout {
  const out: ViewLayout = {};
  const f = view.filters !== null && typeof view.filters === 'object' ? (view.filters as Record<string, unknown>) : {};
  const preset = f.rangePreset;
  if (preset === 'month' || preset === 'quarter' || preset === 'year' || preset === 'custom') out.rangePreset = preset;
  if (preset === 'custom' && typeof f.from === 'string' && typeof f.to === 'string' && ISO_DAY.test(f.from) && ISO_DAY.test(f.to)) {
    out.custom = { from: f.from, to: f.to };
  }
  if (Array.isArray(f.widgets)) out.widgets = storedSlots(f.widgets, widgetOf);
  if (f.bankAction === 'tile' || f.bankAction === 'card' || f.bankAction === 'bar' || f.bankAction === 'footer') out.bankAction = f.bankAction;
  if (Array.isArray(f.tiles)) {
    out.tiles = storedSlots(f.tiles, tileOf);
    return out;
  }
  const columns = Array.isArray(view.columns)
    ? [...new Set(view.columns.filter((c): c is OverviewTileId => typeof c === 'string' && KNOWN_TILES.has(c)))]
    : [];
  if (columns.length === 0) return out;
  if (out.widgets !== undefined || out.bankAction !== undefined) {
    // A layout view without a tiles list: what it does not name, it hides.
    out.tiles = [
      ...columns.map((id) => ({ id, on: true })),
      // A tile D186 added after such a view was saved is not the view's to hide: it keeps its default.
      ...OVERVIEW_TILE_IDS.filter((id) => !columns.includes(id) && !ADDED_BY_D186.has(id)).map((id) => ({ id, on: false })),
    ];
  } else {
    out.tileOrder = columns;
  }
  return out;
}

/** `current` with `order` moved to the front and shown, every other tile left as it is. */
export function withTileOrder(current: readonly TileSlot[], order: readonly OverviewTileId[]): TileSlot[] {
  // A tile the view names keeps its width, comparison and line: the view orders, it does not reset.
  const byId = new Map(current.map((s) => [s.id, s]));
  return [...order.map((id) => ({ ...(byId.get(id) ?? { id }), id, on: true })), ...current.filter((s) => !order.includes(s.id))];
}

export function asContent(value: unknown): OverviewContent {
  return value === 'trends' || value === 'figures' ? value : 'bexio';
}

export function asBankPlace(value: unknown): BankActionPlace {
  return value === 'card' || value === 'bar' || value === 'footer' ? value : 'tile';
}

/** The twelve calendar months ending with the month of `to` (an ISO day): the charts' window. */
export function seriesWindow(to: string): { from: string; to: string } {
  const year = Number(to.slice(0, 4));
  const month = Number(to.slice(5, 7));
  const startMonth = month === 12 ? 1 : month + 1;
  const startYear = month === 12 ? year : year - 1;
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return {
    from: `${startYear}-${String(startMonth).padStart(2, '0')}-01`,
    to: `${to.slice(0, 7)}-${String(last).padStart(2, '0')}`,
  };
}
