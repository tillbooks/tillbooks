/**
 * F00, Übersicht (`/uebersicht`): the KPI tile wall, and the Studio landing page.
 *
 * ONE read (`dashboard_overview`) renders the whole grid: every tile arrives with its value, its
 * as-of, its drill descriptor and its structured state, so this surface composes NOTHING itself. A
 * degraded tile (`ok:false`) is HIDDEN behind the "Weitere Kacheln" hint (spec US-F00.5: an
 * unconfigured module is "not applicable", never a fake zero); an OMITTED tile (RBAC, US-F00.6) is
 * a single neutral footnote, because the omission already happened server-side and repeating it per
 * tile would turn a permission boundary into a wall of warnings.
 *
 * Range presets are computed client-side from the calendar; aligning the year preset to a
 * non-calendar fiscal year is a named refinement for the final UX pass (spec US-F00.3 boundary).
 *
 * D178 points 12 to 14 (N5): the bank action is a tile in the grid with its own button (or a card on
 * top, or the slim D142 bar: `overview.bank_action`); under the key figures sit the cards; the headline
 * figures count up under the Lively motion level, never the cash or a bank figure.
 *
 * D180 (owner, 24.10.2026): the page is arranged IN PLACE. One header icon, Anpassen, turns edit mode on
 * (it becomes Fertig; Escape is its twin). The key figures and the cards are two sortable zones: drag
 * the grip, or Alt+Arrow, or the item's Mehr menu (WCAG 2.5.7). The eye hides an item, which stays in
 * its slot as a ghost until Fertig, so all six cards are on the page while editing and that is the whole
 * card library. A card's width and the bank item's size sit behind Grösse ändern. Every change writes
 * at once through `usePref` (`overview.tiles`, `overview.widgets`, `overview.bank_action`), optimistic
 * and rolled back on a refusal, so there is no save button. Only the two bulk acts, Standard
 * wiederherstellen and applying a saved view, offer Rückgängig.
 *
 * D201 (owner, 15.11.2026) and D204: the page is arranged IN PLACE by default, with no mode to enter. Each
 * item shows its toolbar on hover or focus (the eye, the size, Mehr, the grip); a click on its face still
 * drills, a mouse drags only from the grip and a touch after a long press. D180's edit mode survives behind
 * `overview.customize = edit_mode`. What shows is picked in the card sheet over the live page ("+ Karte",
 * or Karten wählen in the page's Mehr; `/overview/kennzahlen` opens the page with the sheet), never on a
 * page of checkboxes. A show, a hide, a move and a resize play the Arrive and leave moment. The agent's
 * suggestions are the first item, over the whole row (`SuggestionsCard`); the old "Wartet auf dich" list
 * stays behind `overview.waiting_list`. Neue Buchung and Sichern left the header (`overview.doors`), and a
 * drill carries `{ from: '/overview' }` so the page it opens can lead back.
 *
 * Saved views ride G00's own verbs (`list_saved_views` / `create_saved_view`, entityKind `workspace`,
 * layout `dashboard`): `columns` are the visible key figures in order and `filters` carry the period,
 * the cards and the bank place. Choosing a view writes that layout into the person's preferences and
 * restores its period. Sharing is pre-disabled without `manage_saved_views`, the standing Studio rule:
 * a convenience, not the enforcement, G00's in-engine gate decides.
 */
import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';

import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import { CAP, useCapabilities } from '../../lib/capabilities';
import { useWorkspaceId } from '../../app/workspace';
import { useT, formatMoney, formatDate } from '../../i18n';
import { EmptyState, ErrorBanner, NoWorkspaceState, SKELETON_DELAY_MS, Skeleton, useSkeletonHold } from '../../components/states';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { Segmented } from '../../components/Segmented';
import { DateField } from '../../components/DateField';
import { Select } from '../../components/Select';
import { IconButton } from '../../components/IconButton';
import { OverflowMenu } from '../../components/OverflowMenu';
import { ActionFeedback } from '../../components/ActionFeedback';
import { TooltipPortalContext, tooltipConsumedEscape } from '../../components/Tooltip';
import { SortableList } from '../../components/SortableList';
import type { SavedViewDto } from '../Customization/SavedViewPicker';
import { ViewPicker } from './ViewPicker';
import { AttentionStrip } from './AttentionStrip';
import { SuggestionsCard, useSuggestions } from './SuggestionsCard';
import { CardSheet, type CardSheetRow } from './CardSheet';
import { MandatesStrip } from './MandatesStrip';
import { workspaceHasData } from './workspaceHasData';
import { EinrichtenRow } from '../Einrichten/EinrichtenRow';
import { HomeDoors } from './HomeDoors';
import { BankBand } from './BankBand';
import { BankTile, bankFigures, type BankButtonPlace } from './BankTile';
import { EditItem, FaceSnapshot, Ghost, VisibilityToggle } from './EditControls';
import { CalendarGlyph, ChevronDownGlyph, ChevronRightGlyph, ResetGlyph, SaveViewGlyph, VOCABULARY } from '../../components/icons';
import { OverviewWidget, SERIES_WIDGETS, useSeries, type SeriesView } from './widgets';
import {
  arrangement,
  asBankPlace,
  asCompare,
  asContent,
  compareOf,
  isDouble,
  isFull,
  moveSlot,
  moveSlotTo,
  seriesWindow,
  setTileCompare,
  spansRow,
  tileArrangement,
  toggleSlot,
  toggleTileTrend,
  trendShown,
  toggleTileWidth,
  toggleWidth,
  viewLayout,
  withSlots,
  withTileOrder,
  withTiles,
  type BankActionPlace,
  type CompareMode,
  type TileSlot,
  type WidgetSlot,
} from './layout';
import { BankBalanceFace, CompareLine, EstimateLine, KpiDetail, LIBRARY_GROUPS, estimateTip, hasFigure, valueOf, type KpiTile } from './Kpi';
import { Tooltip } from '../../components/Tooltip';
import { usePref, type PrefValue } from '../../lib/prefs';
import { useArriveLeave, useCountUp } from '../../lib/motion';
import { Sparkline } from '../../components/charts/LineChart';
import { Fill } from './Fill';
import { UebersichtGear } from './UebersichtGear';
import { shortDate, trueMinus } from './listDate';
import './Uebersicht.css';
import { bookToday } from '../../lib/bookDay';

/** A fresh key per write, so a retry after a transport failure is a retry and not a second write. */
const newKey = () => crypto.randomUUID();

export interface DrillDescriptor {
  studioRoute: string;
  mcpTool: string;
  params: Record<string, unknown>;
}

export interface DashboardTileView {
  tile: string;
  ok: boolean;
  error?: string;
  valueRappen?: number;
  valueBp?: number | null;
  currency?: string;
  asOf?: string;
  range?: { from: string; to: string };
  trendBp?: number | null;
  glyph?: string;
  drill?: DrillDescriptor;
  detail?: Record<string, unknown>;
}

interface OverviewView {
  tiles: DashboardTileView[];
  omitted: { tile: string; error: string }[];
}

/** Read the engine's payload defensively: a shape this surface cannot read is a failed READ. */
function parseOverview(body: unknown): OverviewView | null {
  if (body === null || typeof body !== 'object') return null;
  const tiles = (body as { tiles?: unknown }).tiles;
  const omitted = (body as { omitted?: unknown }).omitted;
  if (!Array.isArray(tiles) || !Array.isArray(omitted)) return null;
  const parsed: DashboardTileView[] = [];
  for (const raw of tiles) {
    if (raw === null || typeof raw !== 'object') return null;
    const t = raw as Record<string, unknown>;
    if (typeof t.tile !== 'string' || typeof t.ok !== 'boolean') return null;
    parsed.push(t as unknown as DashboardTileView);
  }
  return {
    tiles: parsed,
    omitted: omitted.filter(
      (o): o is { tile: string; error: string } =>
        o !== null && typeof o === 'object' && typeof (o as { tile?: unknown }).tile === 'string',
    ),
  };
}

/**
 * The dashboard-layout saved views `list_saved_views` returned, read defensively into the SHARED
 * picker's DTO (the same `SavedViewDto` Customization and Recurring feed their picker). A view of
 * another layout is not this surface's, and an unreadable row is dropped rather than trusted.
 */
function parseViews(body: unknown): SavedViewDto[] {
  const views = (body as { savedViews?: unknown })?.savedViews;
  if (!Array.isArray(views)) return [];
  return views.filter(
    (v): v is SavedViewDto =>
      v !== null &&
      typeof v === 'object' &&
      typeof (v as { viewId?: unknown }).viewId === 'string' &&
      typeof (v as { name?: unknown }).name === 'string' &&
      (v as { layout?: unknown }).layout === 'dashboard',
  );
}

/**
 * The tiles the band renders instead of the grid (D142): `bank_inbox` is the Bankeingang, a queue with
 * its own doors, not a figure among figures. It joins the tile zone as the bank ITEM (D180).
 */
const BANK = 'bank_inbox';

/** D201 pick B: the agent's suggestions, an item of the tile zone like the bank item. */
const SUGGESTIONS = 'suggestions';

/** D214 point 1: `overview.layout`, one grid (the default), two zones, or the key figures first. D219: by question
 * (`sections`, the switch "Nach Fragen ordnen" in the page gear) or the key figures as one strip (`strip`). */
export type OverviewLayout = 'grid' | 'zones' | 'figures_first' | 'sections' | 'strip';

/** D219: the three questions of the `sections` layout, in their order on the page. */
export type OverviewSection = 'todo' | 'money' | 'business';
export const OVERVIEW_SECTIONS: readonly OverviewSection[] = ['todo', 'money', 'business'];

const TODO_ITEMS: ReadonlySet<string> = new Set(['suggestions', 'bank_inbox', 'ap_aging', 'ar_aging', 'auto_rate', 'receipt_rate', 'open_creditors', 'open_tasks']);
const MONEY_ITEMS: ReadonlySet<string> = new Set(['bank_balance', 'cash', 'free_cash', 'runway', 'low_point', 'mwst_due', 'balance_history', 'cash_flow', 'money_in_out']);

/** D219: which question a key figure or a card answers: what waits for me, where the money stands, how business goes. */
export function sectionOf(id: string): OverviewSection {
  if (TODO_ITEMS.has(id)) return 'todo';
  if (MONEY_ITEMS.has(id)) return 'money';
  return 'business';
}

/** D214 point 1: the three zones of the `zones` and `figures_first` layouts. */
export type OverviewZone = 'lead' | 'side' | 'figures';

/** The suggestions lead; the money on the bank and the Bankeingang stack beside them; the rest are figures. */
export function zoneOf(id: string): OverviewZone {
  if (id === SUGGESTIONS) return 'lead';
  if (id === 'bank_balance' || id === BANK) return 'side';
  return 'figures';
}

/** The state a drill hands the page it opens, so that page can lead back (D201 point 6). */
export const DRILL_STATE = { from: '/overview' } as const;

/** The card sheet's preview glyph per card (a key figure brings its own from the read). */
const CARD_GLYPH: Readonly<Record<string, string>> = {
  revenue_months: '▥',
  balance_history: '◠',
  expense_donut: '◔',
  expense_bars: '▤',
  money_in_out: '⇅',
  cash_flow: '≈',
  open_creditors: '≡',
  open_tasks: '☐',
};

const AddGlyph = VOCABULARY.add.glyph;

/**
 * Where a tile's click lands: its Studio route WITH the drill's params as a query string, so the
 * surface opens on what the figure counted (the drill used to drop them). `workspaceId` is the Studio's
 * own context, never a URL parameter, and only plain values travel.
 */
export function drillHref(drill: DrillDescriptor): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(drill.params ?? {})) {
    if (key === 'workspaceId') continue;
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') query.set(key, String(value));
  }
  const qs = query.toString();
  return qs === '' ? drill.studioRoute : `${drill.studioRoute}?${qs}`;
}

export type RangePreset = 'month' | 'quarter' | 'year' | 'custom';

/** The calendar window of a preset around `today` (an ISO day). */
export function presetRange(preset: RangePreset, today: string): { from: string; to: string } {
  const year = Number(today.slice(0, 4));
  const month = Number(today.slice(5, 7));
  const pad = (n: number) => String(n).padStart(2, '0');
  const endOfMonth = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();
  if (preset === 'month') {
    return { from: `${year}-${pad(month)}-01`, to: `${year}-${pad(month)}-${pad(endOfMonth(year, month))}` };
  }
  if (preset === 'quarter') {
    const q0 = Math.floor((month - 1) / 3) * 3 + 1;
    return { from: `${year}-${pad(q0)}-01`, to: `${year}-${pad(q0 + 2)}-${pad(endOfMonth(year, q0 + 2))}` };
  }
  // 'year' and the 'custom' seed: the calendar year.
  return { from: `${year}-01-01`, to: `${year}-12-31` };
}

/**
 * A headline money figure that counts up under Lively (D178 point 14). While it moves, assistive tech
 * reads the final figure and the moving one is hidden from it; once landed it is plain text.
 */
/**
 * D216 U3: a key figure as the preview sets it, "18'240.00": the book currency is said by the page, so the big
 * figure carries no code (a screen reader still hears it, from the hidden full text), and a minus is the true minus.
 */
function HeadlineMoney({ minor, currency, still = false }: { minor: number; currency: string; still?: boolean }) {
  // A bank or cash figure (STILL_TILES) never counts up: it is something a person acts on.
  const counted = useCountUp(minor);
  const shown = still ? minor : counted;
  const bare = (value: number): string => {
    const text = formatMoney(value, currency);
    return trueMinus(text.startsWith(`${currency} `) ? text.slice(currency.length + 1) : text);
  };
  return (
    <>
      <span className="visually-hidden">{formatMoney(minor, currency)}</span>
      <span aria-hidden="true">{bare(shown)}</span>
    </>
  );
}

/**
 * B5 (D178): the key-figure grid's column count on a wide home, chosen so no row is left nearly empty
 * (nine tiles are three rows of three, never four, four and one). Four unless three fills the last
 * row better; below the wide breakpoint the grid fills automatically.
 */
export function balancedColumns(count: number): number {
  const fill = (cols: number) => (count % cols === 0 ? 1 : (count % cols) / cols);
  return fill(3) > fill(4) ? 3 : 4;
}

/**
 * D214 U12: how many columns the grid shows at the window's width, so the loading skeleton has the page's own
 * shape (one column on a phone, the wide home's four). The rail and the page gutters come off the width first.
 */
export function liveColumns(windowWidth: number): number {
  if (windowWidth <= 640) return 1;
  if (windowWidth >= 1280) return 4;
  return Math.max(1, Math.min(4, Math.floor((windowWidth - 272 + 16) / (224 + 16))));
}

function useLiveColumns(): number {
  const [width, setWidth] = useState(() => (typeof window === 'undefined' ? 1280 : window.innerWidth));
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onResize = () => setWidth(window.innerWidth);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  return liveColumns(width);
}

/** D216 U7: true at phone width (40rem and below, the Übersicht's own phone breakpoint). False without `matchMedia`. */
function useIsPhone(): boolean {
  const [phone, setPhone] = useState(false);
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined;
    const mq = window.matchMedia('(max-width: 40rem)');
    const update = (): void => setPhone(mq.matches);
    update();
    mq.addEventListener?.('change', update);
    return () => mq.removeEventListener?.('change', update);
  }, []);
  return phone;
}

/**
 * D216 U1: the period as quiet words beside the controls, the year said once when both ends share it
 * ("01.11.–30.11.2026"); a format without the year at its end (ISO) keeps both dates whole.
 */
export function rangeWords(from: string, to: string): string {
  const a = formatDate(from);
  const b = formatDate(to);
  const year = from.slice(0, 4);
  if (year === to.slice(0, 4) && a.endsWith(`.${year}`) && b.endsWith(`.${year}`)) return `${a.slice(0, -year.length)}–${b}`;
  return `${a}–${b}`;
}

/** Tiles whose figure never counts up: a bank or cash figure is something a person acts on. */
const STILL_TILES: ReadonlySet<string> = new Set(['cash', BANK, 'bank_balance', 'free_cash', 'low_point']);

/** D186: the tiles that carry a comparison (the menu offers its modes) or a twelve-month line. */
const COMPARABLE: ReadonlySet<string> = new Set(['revenue', 'expense', 'result', 'margin', 'revenue_ltm', 'dso', 'auto_rate', 'receipt_rate']);
const TRENDABLE: ReadonlySet<string> = new Set(['revenue', 'expense', 'result', 'cash', 'bank_balance', 'free_cash']);
/** D243 R01 ka-use-liquid-tile (k16): under `dashboard.cash_scope=bank_only` the cash tile says it is the bank only. */
function tileLabelKey(tile: { tile: string; detail?: unknown }): string {
  const scope = (tile.detail as { scope?: unknown } | undefined)?.scope;
  return tile.tile === 'cash' && scope === 'bank_only' ? 'dashboard.tile.cash_bank_only' : `dashboard.tile.${tile.tile}`;
}

/** D186: the derived figures whose one sentence rides the tooltip (`dashboard.tileTip.*`). */
const TIPPED: ReadonlySet<string> = new Set(['revenue', 'bank_balance', 'free_cash', 'runway', 'low_point', 'margin', 'revenue_ltm', 'dso', 'top_customer', 'auto_rate', 'receipt_rate']);

/** D186: the twelve-month line a tile can show, from the series read the cards already make. */
function trendValues(id: string, series: SeriesView | null): number[] | null {
  if (series === null) return null;
  const r = series.result;
  if (id === 'revenue' && r !== null) return r.map((m) => m.revenueMinor);
  if (id === 'expense' && r !== null) return r.map((m) => m.expenseMinor);
  if (id === 'result' && r !== null) return r.map((m) => m.revenueMinor - m.expenseMinor);
  if (id === 'cash') {
    // The books' line: the month-end books where the series has them, else the running net of the months.
    if (series.balances !== null) return series.balances.map((b) => b.bookedMinor);
    return series.months.reduce<number[]>((acc, m) => [...acc, (acc[acc.length - 1] ?? 0) + m.inMinor - m.outMinor], []);
  }
  if ((id === 'bank_balance' || id === 'free_cash') && series.balances !== null) return series.balances.map((b) => b.bankMinor ?? b.bookedMinor);
  return null;
}

/**
 * D214 point 5 (U9): where the source of a figure is set up, for `overview.unset_tiles = setup`: Auslastung
 * needs time tracking, Automatisch gebucht the Buchungsregeln (the sheet behind the Bank page's header link),
 * Belege vollständig the receipt inbox. A figure without an entry here shows "–" and no link.
 */
export const SETUP_ROUTES: Readonly<Record<string, string>> = {
  utilisation: '/time',
  auto_rate: '/bank',
  receipt_rate: '/capture-inbox',
};

/** D214 point 4 (U4): the tiles whose `asOf` is the end of the chosen period (`dashboards.ts`). */
const PERIOD_END_TILES: ReadonlySet<string> = new Set(['ar_aging', 'project_margin', 'stock_value']);

/**
 * D215 point 11: does a tile's figure change with the chosen period? A figure of a period (it carries a range), a
 * figure at the period's end, and the VAT due of the period the range ends in. The money on the bank, today's
 * payables and the like stay as they are while a new period loads.
 */
export function followsPeriod(tile: Pick<DashboardTileView, 'tile' | 'range'>): boolean {
  return tile.range !== undefined || PERIOD_END_TILES.has(tile.tile) || tile.tile === 'mwst_due';
}

/** D215 point 11: `overview.loading`, the figures as bars of their size (default), dimmed, or no loading state. */
export type LoadingMode = 'skeleton' | 'keep_dim' | 'instant';

export { shortDate };

/**
 * D214 point 4 (U4, owner pick B): the date under a key figure always carries its word. The engine's one `asOf`
 * means three things (`src/core/dashboards/dashboards.ts`): today (Kreditoren offen, Frei verfügbar,
 * Reichweite, Tiefpunkt), the end of the chosen period (Debitoren offen, Projektmarge, Lagerwert), and the end
 * of the current VAT period (MWST fällig). `short` is the face ("Stand 20.11.", "Stichtag 30.11.", "Periode bis
 * 31.12."), `long` the tooltip ("Stand heute, 20.11.2026"). Null for a figure of a period (it carries a range).
 */
export function tileDateWords(
  t: (key: string, params?: Record<string, string | number>) => string,
  tile: Pick<DashboardTileView, 'tile' | 'asOf' | 'range'>,
  today: string,
): { short: string; long: string } | null {
  if (tile.asOf === undefined || tile.range !== undefined || !/^\d{4}-\d{2}-\d{2}/.test(tile.asOf)) return null;
  const iso = tile.asOf.slice(0, 10);
  const date = formatDate(iso);
  const short = shortDate(date);
  if (tile.tile === 'mwst_due') return { short: t('dashboard.asOf.vatShort', { date: short }), long: t('dashboard.asOf.vatLong', { date }) };
  if (iso === today) return { short: t('dashboard.asOf.todayShort', { date: short }), long: t('dashboard.asOf.todayLong', { date }) };
  return {
    short: t('dashboard.asOf.cutoffShort', { date: short }),
    long: t(PERIOD_END_TILES.has(tile.tile) ? 'dashboard.asOf.periodEndLong' : 'dashboard.asOf.cutoffLong', { date }),
  };
}

/** D214 point 4: `overview.tile_date`, the word and date on the face (default), in the tooltip only, or none. */
export type TileDateMode = 'shown' | 'hover' | 'hidden';

/**
 * A key figure's face (D186, "reduce to max"): label, ONE value, at most one line under it (the
 * comparison, or the turnover's estimate). A widened tile, or one whose line the person switched on,
 * reveals more (`KpiDetail`). Explanations are the tile's tooltip, never the face.
 */
function TileBody({
  tile,
  slot,
  mode,
  showEstimate,
  trend,
  trendContent,
  dateMode,
  today,
  fill = false,
  trendDefault = false,
}: {
  tile: DashboardTileView;
  slot: TileSlot;
  mode: CompareMode;
  showEstimate: boolean;
  trend: number[] | null;
  trendContent: boolean;
  dateMode: TileDateMode;
  today: string;
  /** D215 point 9: fill a tile taller than its content with more of its own (`overview.item_height = row_filled`). */
  fill?: boolean;
  /** D216 U3: the person's default for a card's twelve-month line (`overview.figure_trend`). */
  trendDefault?: boolean;
}) {
  const t = useT();
  const kpi = tile as unknown as KpiTile;
  const value = valueOf(t, kpi);
  const double = isDouble(slot);
  // Under the Verlauf content the money tiles carry their line by default, as the cash tile always did.
  const line = trendShown(slot, trendDefault) || double || (trendContent && (tile.tile === 'cash' || tile.tile === 'bank_balance')) ? trend : null;
  // D214 point 4: never a bare date; the word comes with it, or the date waits in the tooltip.
  const caption = dateMode === 'shown' ? (tileDateWords(t, tile, today)?.short ?? '') : '';
  return (
    <>
      <span className="uebersicht-tile-head">
        <span aria-hidden="true" className="uebersicht-glyph">
          {tile.glyph ?? ''}
        </span>
        <span className="uebersicht-label">{t(tileLabelKey(tile))}</span>
      </span>
      {/* A money figure is a money cell: tabular and never wrapped (K-18, the core's .t-money). */}
      <span className={value.money ? 'uebersicht-value t-money' : 'uebersicht-value'}>
        {value.money && typeof tile.valueRappen === 'number' ? (
          // D216 U3: every money figure as the preview sets it, without its code; a still figure does not count up.
          <HeadlineMoney minor={tile.valueRappen} currency={tile.currency ?? 'CHF'} still={STILL_TILES.has(tile.tile)} />
        ) : (
          value.text
        )}
      </span>
      {showEstimate ? <EstimateLine tile={kpi} /> : null}
      <CompareLine tile={kpi} mode={mode} />
      {double ? <KpiDetail tile={kpi} mode={mode} trend={line} /> : line !== null ? <Sparkline values={line} /> : null}
      {caption !== '' ? <span className="uebersicht-asof">{caption}</span> : null}
      {/* D215 point 9: what a widened tile reveals (its detail, its twelve-month line) fills the spare room of a
          tile its row made taller; a unit that does not fit whole stays out (`Fill`). */}
      {fill && !double ? (
        <Fill>
          <KpiDetail tile={kpi} mode={mode} trend={line === null ? trend : null} />
        </Fill>
      ) : null}
    </>
  );
}

/** What a bulk act (reset, a view applied) replaced, so its Rückgängig can put it back. */
interface Snapshot {
  tiles: PrefValue;
  widgets: PrefValue;
  bank: string;
  preset: RangePreset;
  custom: { from: string; to: string };
  viewId: string | null;
}

const BANK_PLACES: readonly BankActionPlace[] = ['tile', 'card', 'bar', 'footer'];

export function Uebersicht() {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const navigate = useNavigate();
  // D204 rule 2: the old key-figure screen's address opens the page with the card sheet over it.
  const sheetRoute = useLocation().pathname.replace(/\/+$/, '') === '/overview/kennzahlen';
  const [sheetAsked, setSheetAsked] = useState(false);
  const sheetOpen = sheetAsked || sheetRoute;
  const { can } = useCapabilities();

  const today = bookToday(); // read at render: the book's zone seam, never frozen at mount (zone re-cut)
  const [preset, setPreset] = useState<RangePreset>('month');
  const [custom, setCustom] = useState<{ from: string; to: string }>(() => presetRange('month', today));
  const range = preset === 'custom' ? custom : presetRange(preset, today);

  const [overview, setOverview] = useState<OverviewView | null>(null);
  // D215 point 11: the figures without a value at the visit's first answered read (see `unsetFigure`).
  const unsetAtVisit = useRef<{ ws: string; ids: ReadonlySet<string> } | null>(null);
  const [views, setViews] = useState<SavedViewDto[]>([]);
  // The saved view last applied, shown in the picker until the layout is changed again.
  const [viewId, setViewId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [rangeError, setRangeError] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveName, setSaveName] = useState('');
  const [saveShared, setSaveShared] = useState(false);
  const [saveFailed, setSaveFailed] = useState<string | null>(null);

  // D180: the edit mode, its announcements, and the one bulk feedback with its Rückgängig.
  const [editing, setEditing] = useState(false);
  const [announcement, setAnnouncement] = useState('');
  const [feedback, setFeedback] = useState<{ message: string; undo: Snapshot } | null>(null);
  const rootRef = useRef<HTMLElement | null>(null);
  // The control that held the focus when an item moved: put back after the reorder renders.
  const refocus = useRef<HTMLElement | null>(null);

  const canShare = can(CAP.manageSavedViews);

  // D178 points 12 and 13, D180: the person's arrangement of this home.
  const [contentPref] = usePref<string>('overview.content');
  const [bankPref, setBankPref, bankMeta] = usePref<string>('overview.bank_action');
  const [widgetsPref, setWidgetsPref, widgetsMeta] = usePref<PrefValue>('overview.widgets');
  const [tilesPref, setTilesPref, tilesMeta] = usePref<PrefValue>('overview.tiles');
  // D186: what the key figures compare with, the estimate's basis and the runway's average.
  const [comparePref, setComparePref] = usePref<string>('overview.compare');
  const [basisPref] = usePref<string>('overview.estimate_basis');
  const [runwayPref] = usePref<string>('overview.runway_months');
  const [cutPref] = usePref<string>('overview.compare_cut');
  // D201: how the page is arranged, the header doors, the suggestions card's empty state, the old list.
  const [customizePref] = usePref<string>('overview.customize');
  const [doorsPref] = usePref<string>('overview.doors');
  const [suggestionsEmptyPref] = usePref<string>('overview.suggestions_empty');
  const [waitingPref] = usePref<string>('overview.waiting_list');
  // D214 (owner, 20.11.2026): the cards fit their content, the layout, and the suggestions card's frame.
  const [layoutPref] = usePref<string>('overview.layout');
  const [itemHeightPref] = usePref<string>('overview.item_height');
  const [framePref] = usePref<string>('overview.suggestions_frame');
  const [tileDatePref] = usePref<string>('overview.tile_date');
  const [unsetPref] = usePref<string>('overview.unset_tiles');
  // D215 point 10: the key figures fold away by one icon (`icon`, the default), a heading or a switch; the folded
  // state is the person's own preference, so it is the same on the next visit and on every device.
  const [figuresTogglePref] = usePref<string>('overview.figures_toggle');
  const [foldedPref, setFoldedPref] = usePref<boolean>('overview.figures_folded');
  const figuresToggle: 'icon' | 'heading' | 'segments' = figuresTogglePref === 'heading' || figuresTogglePref === 'segments' ? figuresTogglePref : 'icon';
  const folded = foldedPref === true;
  // D215 point 11: what a period change shows while the new figures load; no tile opens, folds or moves.
  const [loadingPref] = usePref<string>('overview.loading');
  const loadingMode: LoadingMode = loadingPref === 'keep_dim' || loadingPref === 'instant' ? loadingPref : 'skeleton';
  // D215 point 12: the Bankzeilen button beside its count when the tile has room (`beside`), or always under it.
  const [bankButtonPref] = usePref<string>('overview.bank_button');
  // D216 U1: the title and the controls on one row (`overview.header = one_row`, the default); U7 (version B): on a
  // phone the period is one segment and the comparison sits in Mehr (`overview.phone_period = segment`); X5: a card's
  // tools only while the pointer is on its head (`overview.card_tools = head_hover`).
  const [headerPref] = usePref<string>('overview.header');
  const [phonePeriodPref] = usePref<string>('overview.phone_period');
  const [cardToolsPref] = usePref<string>('overview.card_tools');
  // D216 U3 (version A): the accounts on the bank as one table with a total (`overview.bank_tile = table`).
  const [bankTilePref] = usePref<string>('overview.bank_tile');
  const bankTable = bankTilePref !== 'tiles';
  // D216 U3 (the owner confirmed the preview): every key figure with a trend shows its twelve-month line by default
  // (`overview.figure_trend = shown`); a card may still switch its own off in its Mehr, `hidden` makes off the default.
  const [figureTrendPref] = usePref<string>('overview.figure_trend');
  const trendDefault = figureTrendPref !== 'hidden';
  const oneRow = headerPref !== 'two_rows';
  const phone = useIsPhone();
  const phoneSegment = phone && phonePeriodPref !== 'selects';
  const cardTools = cardToolsPref === 'always' ? 'always' : 'head_hover';
  const bankButton: BankButtonPlace = bankButtonPref === 'below' ? 'below' : 'beside';
  const unsetShown = unsetPref === 'setup';
  const tileDate: TileDateMode = tileDatePref === 'hover' || tileDatePref === 'hidden' ? tileDatePref : 'shown';
  const layout: OverviewLayout =
    layoutPref === 'zones' || layoutPref === 'figures_first' || layoutPref === 'sections' || layoutPref === 'strip' ? layoutPref : 'grid';
  // D215 point 9 (amends D214 point 1): `row_filled` (the default) makes the items of a row equally tall and fills
  // a shorter one with more of its own content; `content` keeps D214's fitted items, `row` D178 B5's stretch.
  const itemHeight: 'row_filled' | 'content' | 'row' = itemHeightPref === 'content' || itemHeightPref === 'row' ? itemHeightPref : 'row_filled';
  const fitContent = itemHeight === 'content';
  const filled = itemHeight === 'row_filled';
  const suggestionsFrame = framePref === 'none' ? 'none' : 'card';
  const inline = customizePref !== 'edit_mode';
  const [suggestions, reloadSuggestions] = useSuggestions(workspaceId);
  const compareCut = cutPref === 'whole_period' ? 'whole_period' : 'same_day';
  const pageCompare = asCompare(comparePref);
  const basis = basisPref === 'all' || basisPref === 'off' ? basisPref : 'rules';
  const runwayMonths = runwayPref === '3' || runwayPref === '12' ? Number(runwayPref) : 6;
  const content = asContent(contentPref);
  const bankPlace = asBankPlace(bankPref);
  const slots = arrangement(content, widgetsPref);
  const shownSlots = slots.filter((slot) => slot.on);
  const window12 = seriesWindow(range.to);
  const tileSlotsStored = Array.isArray(tilesPref) ? (tilesPref as unknown as TileSlot[]) : [];
  // D186: a widened or lined trend tile draws from the same series read the cards make.
  const tilesNeedSeries = trendDefault || tileSlotsStored.some((s) => s !== null && typeof s === 'object' && (s.trend === true || s.w === 'double') && TRENDABLE.has(s.id)) ||
    !tileSlotsStored.some((s) => s?.id === 'bank_balance' && s.w === 'single');
  // D215 point 9: a filled tile and the filled bank card draw their line from the same series read.
  const needsSeries = content === 'trends' || shownSlots.some((slot) => SERIES_WIDGETS.has(slot.id)) || tilesNeedSeries || filled;
  const [series, reloadSeries] = useSeries(workspaceId ?? '', window12, workspaceId !== null && needsSeries);

  const load = useCallback(async () => {
    if (workspaceId === null) {
      setLoading(false);
      return;
    }
    if (range.from > range.to) {
      setRangeError(true);
      return;
    }
    setRangeError(false);
    setLoading(true);
    setFailed(false);
    const [wall, savedViews] = await Promise.all([
      client.call('dashboard_overview', { workspaceId, from: range.from, to: range.to, runwayMonths, compareCut, ...(basis === 'off' ? {} : { estimateBasis: basis }) }),
      client.call('list_saved_views', { workspaceId, entityKind: 'workspace' }),
    ]);
    if (isErr(wall.body)) {
      setFailed(true);
      setLoading(false);
      return;
    }
    const parsed = parseOverview(wall.body);
    if (parsed === null) {
      setFailed(true);
      setLoading(false);
      return;
    }
    if (unsetAtVisit.current?.ws !== workspaceId) {
      unsetAtVisit.current = { ws: workspaceId, ids: new Set(parsed.tiles.filter((tile) => tile.ok && !hasFigure(tile as unknown as KpiTile)).map((tile) => tile.tile)) };
    }
    setOverview(parsed);
    // The picker degrades honestly: a refused view read leaves the picker empty, the wall intact.
    if (!isErr(savedViews.body)) setViews(parseViews(savedViews.body));
    setLoading(false);
  }, [client, workspaceId, range.from, range.to, runwayMonths, basis, compareCut]);

  useEffect(() => {
    void load();
  }, [load]);

  // After an item moved, the control that moved it keeps the focus (a reorder can move its node).
  useEffect(() => {
    const el = refocus.current;
    refocus.current = null;
    if (el !== null && el.isConnected && document.activeElement !== el) el.focus();
  });

  const wall = overview?.tiles.filter((tile) => tile.tile !== BANK) ?? [];
  // D178 point 12: the bank action's figures, from the same answer (null when omitted or degraded).
  const bankTile = bankFigures(overview?.tiles.find((tile) => tile.tile === BANK));
  const shown = wall.filter((tile) => tile.ok);
  const hiddenCount = wall.length - shown.length;
  // The bank is in the read (ok or degraded) unless RBAC omitted it: a degraded bank keeps its band,
  // whose own error state reads again; an omitted one is only the omitted footnote.
  const bankInRead = overview?.tiles.some((tile) => tile.tile === BANK) === true;
  const byTile = new Map(shown.map((tile) => [tile.tile, tile]));
  // D216 U4: the base currency, read off the money on the bank (whose figures are in it); a row in it carries no code.
  const baseCurrency = (byTile.get('bank_balance') as { currency?: unknown } | undefined)?.currency;
  // The bank item leads the tile zone by default, where the bank tile always stood.
  // D186: the money on the bank leads, then the bank item, then the figures in the read's order.
  const shownIds = shown.map((tile) => tile.tile);
  // D201: the suggestions lead (a list saved before them gets them first too), then the money on the bank.
  const available = [SUGGESTIONS, ...shownIds.filter((id) => id === 'bank_balance'), ...(bankInRead ? [BANK] : []), ...shownIds.filter((id) => id !== 'bank_balance')];
  const tileSlots = tileArrangement(tilesPref, available);
  const bankOn = tileSlots.find((slot) => slot.id === BANK)?.on ?? true;

  const tileName = (id: string): string =>
    id === BANK ? t('dashboard.bank.title') : id === SUGGESTIONS ? t('dashboard.suggestions.title') : t(`dashboard.tile.${id}`);
  const cardName = (id: string): string => t(`dashboard.widget.name.${id}`);

  const snapshot = (): Snapshot => ({ tiles: tilesPref, widgets: widgetsPref, bank: bankPlace, preset, custom, viewId });

  /** Any single change: written at once, announced, and the last bulk feedback retired. */
  const changed = (message: string): void => {
    setAnnouncement(message);
    setFeedback(null);
    setViewId(null);
  };
  const writeTiles = (next: TileSlot[], message: string): void => {
    void setTilesPref(withTiles(tilesPref, next) as unknown as PrefValue);
    changed(message);
  };
  const writeCards = (next: WidgetSlot[], message: string): void => {
    void setWidgetsPref(withSlots(next) as unknown as PrefValue);
    changed(message);
  };
  const moved = (name: string, list: readonly { id: string }[], id: string): string =>
    t('dashboard.edit.announce.moved', { name, position: list.findIndex((s) => s.id === id) + 1, count: list.length });

  // D186: a move steps over the SHOWN tiles (the hidden ones live in the library, not in the grid).
  // D214: in the zones layouts a move steps within the item's own zone (`among`).
  const moveTile = (id: string, delta: -1 | 1, among?: readonly string[]): void => {
    const shownNow = tileSlots.filter((s) => s.on && (among === undefined || among.includes(s.id)));
    const at = shownNow.findIndex((s) => s.id === id);
    const neighbour = shownNow[at + delta];
    if (at < 0 || neighbour === undefined) return;
    refocus.current = document.activeElement as HTMLElement | null;
    const next = moveSlotTo(tileSlots, id, neighbour.id);
    const nextShown = next.filter((s) => s.on);
    writeTiles(next, moved(tileName(id), nextShown, id));
  };
  const moveCard = (index: number, delta: -1 | 1): void => {
    const slot = slots[index];
    if (slot === undefined) return;
    refocus.current = document.activeElement as HTMLElement | null;
    const next = moveSlot(slots, index, delta);
    writeCards(next, moved(cardName(slot.id), next, slot.id));
  };
  const dropTile = (id: string, overId: string): void => {
    const next = moveSlotTo(tileSlots, id, overId);
    writeTiles(next, moved(tileName(id), next, id));
  };
  const dropCard = (id: string, overId: string): void => {
    const next = moveSlotTo(slots, id, overId);
    writeCards(next, moved(cardName(id), next, id));
  };
  const toggleTile = (slot: TileSlot): void =>
    writeTiles(toggleSlot(tileSlots, slot.id), t(slot.on ? 'dashboard.edit.announce.hidden' : 'dashboard.edit.announce.shown', { name: tileName(slot.id) }));
  const toggleCard = (slot: WidgetSlot): void =>
    writeCards(toggleSlot(slots, slot.id), t(slot.on ? 'dashboard.edit.announce.hidden' : 'dashboard.edit.announce.shown', { name: cardName(slot.id) }));
  const resizeCard = (slot: WidgetSlot): void =>
    writeCards(toggleWidth(slots, slot.id), t(slot.w === 'full' ? 'dashboard.edit.announce.half' : 'dashboard.edit.announce.full', { name: cardName(slot.id) }));
  const resizeTile = (slot: TileSlot): void =>
    writeTiles(
      toggleTileWidth(tileSlots, slot.id),
      spansRow(slot.id)
        ? t(isFull(slot) ? 'dashboard.edit.announce.double' : 'dashboard.edit.announce.full', { name: tileName(slot.id) })
        : t(isDouble(slot) ? 'dashboard.edit.single' : 'dashboard.edit.double', { name: tileName(slot.id) }),
    );
  const compareTile = (slot: TileSlot, mode: CompareMode | null): void => writeTiles(setTileCompare(tileSlots, slot.id, mode), tileName(slot.id));
  const trendTile = (slot: TileSlot): void => writeTiles(toggleTileTrend(tileSlots, slot.id, trendDefault), tileName(slot.id));
  const placeBank = (place: BankActionPlace): void => {
    void setBankPref(place);
    changed(t(`dashboard.edit.announce.bank.${place}`));
  };

  /** Put back what a bulk act replaced. */
  const restore = (before: Snapshot): void => {
    void setTilesPref(before.tiles);
    void setWidgetsPref(before.widgets);
    void setBankPref(before.bank);
    setPreset(before.preset);
    setCustom(before.custom);
    setViewId(before.viewId);
    setFeedback(null);
    setAnnouncement(t('dashboard.edit.undone'));
  };

  const isDefault = tilesMeta.isDefault && widgetsMeta.isDefault && bankMeta.isDefault;
  // While the layout matches neither the standard nor the view last applied, the picker says so.
  const customised = viewId === null && !isDefault;
  const resetLayout = (): void => {
    const before = snapshot();
    void tilesMeta.reset();
    void widgetsMeta.reset();
    void bankMeta.reset();
    setViewId(null);
    setFeedback({ message: t('dashboard.edit.resetDone'), undo: before });
  };

  const applyView = (id: string | null): void => {
    if (id === null) {
      resetLayout();
      return;
    }
    const view = views.find((v) => v.viewId === id);
    if (view === undefined) return;
    const before = snapshot();
    const layout = viewLayout(view);
    if (layout.tiles !== undefined) void setTilesPref(layout.tiles as unknown as PrefValue);
    else if (layout.tileOrder !== undefined) void setTilesPref(withTiles(tilesPref, withTileOrder(tileSlots, layout.tileOrder)) as unknown as PrefValue);
    if (layout.widgets !== undefined) void setWidgetsPref(layout.widgets as unknown as PrefValue);
    if (layout.bankAction !== undefined) void setBankPref(layout.bankAction);
    if (layout.rangePreset !== undefined) setPreset(layout.rangePreset);
    if (layout.custom !== undefined) setCustom(layout.custom);
    setViewId(id);
    setFeedback({ message: t('dashboard.edit.viewApplied', { name: view.name }), undo: before });
  };

  const saveView = useCallback(async () => {
    if (workspaceId === null || saveName.trim() === '') return;
    setSaveFailed(null);
    const response = await client.call('create_saved_view', {
      workspaceId,
      entityKind: 'workspace',
      name: saveName.trim(),
      layout: 'dashboard',
      // The visible key figures in order (the suggestions card is an item of the page, not a figure).
      columns: tileSlots.filter((slot) => slot.on && slot.id !== SUGGESTIONS).map((slot) => slot.id),
      filters: {
        rangePreset: preset,
        ...(preset === 'custom' ? { from: custom.from, to: custom.to } : {}),
        widgets: withSlots(slots),
        bankAction: bankPlace,
        tiles: withTiles(tilesPref, tileSlots),
      },
      ...(saveShared ? { shared: true } : {}),
      idempotencyKey: newKey(),
    });
    if (isErr(response.body)) {
      setSaveFailed(response.body.error);
      return;
    }
    const created = (response.body as unknown as { savedView?: { viewId?: string } }).savedView;
    setSaving(false);
    setSaveName('');
    setSaveShared(false);
    await load();
    if (typeof created?.viewId === 'string') setViewId(created.viewId);
  }, [client, workspaceId, saveName, saveShared, preset, custom, tilesPref, tileSlots, slots, bankPlace, load]);

  const openSheet = (): void => setSheetAsked(true);
  const closeSheet = (): void => {
    setSheetAsked(false);
    if (sheetRoute) navigate('/overview', { replace: true });
  };

  const toggleButton = (): HTMLElement | null => rootRef.current?.querySelector<HTMLElement>('[data-edit-toggle]') ?? null;
  const startEditing = (): void => {
    setEditing(true);
    setAnnouncement(t('dashboard.edit.announce.start'));
  };
  const stopEditing = (): void => {
    setEditing(false);
    setAnnouncement(t('dashboard.edit.announce.end'));
    toggleButton()?.focus();
  };
  const onRootKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    // The Escape that only closed a tooltip bubble is spent on it; the next one leaves the mode.
    if (event.key !== 'Escape' || event.defaultPrevented || tooltipConsumedEscape(event)) return;
    if (sheetOpen) {
      event.preventDefault();
      closeSheet();
      return;
    }
    if (saving) {
      event.preventDefault();
      setSaving(false);
      return;
    }
    if (editing) {
      event.preventDefault();
      stopEditing();
    }
  };

  // K-34: nothing before 200ms, and a skeleton that appeared stays at least 300ms.
  const showSkeleton = useSkeletonHold(loading);
  // D215 point 11: a read asked again (Monat, Quartal, Jahr) keeps the page as it stands: the same tiles in the same
  // places, only the figures that follow the period wait, in the shape `overview.loading` chooses, after K-34's
  // 200ms (a quick answer shows no loading state at all). The cards whose charts read the series wait the same way.
  const refreshing = loading && overview !== null;
  const seriesRefreshing = series.state === 'ready' && series.refreshing === true;
  const waiting = refreshing || seriesRefreshing;
  const [waitShown, setWaitShown] = useState(false);
  useEffect(() => {
    if (!waiting) {
      setWaitShown(false);
      return undefined;
    }
    const timer = window.setTimeout(() => setWaitShown(true), SKELETON_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [waiting]);
  const waitLook = waitShown && loadingMode !== 'instant' ? loadingMode : undefined;
  const skeletonColumns = useLiveColumns();

  // Outside edit mode the zones hold what shows; inside, every slot (hidden ones as ghosts), and the bank
  // item sits in the tile zone whatever its place.
  // D186: while editing, the library lists every key figure with its checkbox, so the grid holds only the
  // shown ones (no ghost per hidden tile: twenty ghosts would bury the six that show).
  // D201: with nothing open and `overview.suggestions_empty = hide`, the suggestions card steps out.
  // D214 point 6: under `footer` the Bankeingang is the bank card's last line, so it needs the bank card on the
  // page; without it the Bankeingang keeps its own tile rather than vanish.
  const balanceShown = byTile.has('bank_balance') && (tileSlots.find((slot) => slot.id === 'bank_balance')?.on ?? false);
  const bankFooter = bankOn && bankPlace === 'footer' && balanceShown && bankTile !== null ? bankTile : null;
  // D215 point 11 (found in the render check: a figure without a value this month but one for the quarter opened a
  // new tile on Quartal): which figures wait off the page is decided by the visit's first answered read and held
  // for every period change after it, so a period change never opens or closes a tile. A held figure that loses its
  // value shows its "–"; one that gains a value later shows on the next visit. A workspace switch decides again.
  const unsetFigure = (id: string): boolean => {
    if (id === SUGGESTIONS || id === BANK || id === 'bank_balance') return false;
    if (unsetAtVisit.current !== null && unsetAtVisit.current.ws === workspaceId) return unsetAtVisit.current.ids.has(id);
    const tile = byTile.get(id);
    return tile !== undefined && !hasFigure(tile as unknown as KpiTile);
  };
  const suggestionsQuiet = suggestionsEmptyPref === 'hide' && suggestions.state === 'ready' && suggestions.items.length === 0;
  const gridSlotsAll = editing
    ? tileSlots.filter((slot) => slot.on)
    : tileSlots.filter(
        (slot) =>
          slot.on &&
          (slot.id !== BANK || ((bankPlace === 'tile' || (bankPlace === 'footer' && !balanceShown)) && bankTile !== null)) &&
          !(slot.id === SUGGESTIONS && suggestionsQuiet) &&
          // D214 point 5 (U9): a figure whose source is not set up waits off the page until it has one (it stays
          // in the card sheet); a real zero is a figure and stays.
          !(!unsetShown && unsetFigure(slot.id)),
      );
  // D215 point 10: the key figures fold away (the suggestions and the bank stay, they are work, not figures), so
  // the charts come up; under `segments` the open side shows the key figures without the charts. Arranging shows
  // everything, folded or not.
  const figureCount = gridSlotsAll.filter((slot) => zoneOf(slot.id) === 'figures').length;
  const figuresFolded = !editing && folded;
  const cardsFolded = !editing && figuresToggle === 'segments' && !folded;
  const gridSlots = figuresFolded ? gridSlotsAll.filter((slot) => zoneOf(slot.id) !== 'figures') : gridSlotsAll;
  const cardSlots = cardsFolded ? [] : editing ? slots : shownSlots;
  // D215 (say each fact once): while the Vorschläge card is on the page, the Bankzeilen tile's fill skips the bank
  // lines it already shows and lists the next ones.
  const vorschlagLines =
    gridSlots.some((slot) => slot.id === SUGGESTIONS) && suggestions.state === 'ready'
      ? suggestions.items.flatMap((item) => (typeof item.payload.bankTxnId === 'string' ? [item.payload.bankTxnId] : []))
      : [];
  // D204: a show, a hide, a move or a resize plays Arrive and leave in both zones.
  const gridRef = useRef<HTMLElement | null>(null);
  const cardsRef = useRef<HTMLElement | null>(null);
  useArriveLeave(gridRef, gridSlots.map((slot) => `${slot.id}:${isFull(slot) ? 'f' : isDouble(slot) ? 'd' : 's'}`));
  useArriveLeave(cardsRef, cardSlots.map((slot) => `${slot.id}:${slot.on ? 1 : 0}:${slot.w ?? ''}`));

  if (workspaceId === null) return <NoWorkspaceState />;

  const seriesData = series.state === 'ready' ? series.data : null;
  const rangeOptions = (['month', 'quarter', 'year', 'custom'] as const).map((p) => ({ value: p, label: t(`dashboard.range.${p}`) }));

  // A row-wide item takes no column of the balance (B5): only the figures beside each other count.
  const gridSpan = gridSlots.reduce((n, slot) => n + (isFull(slot) ? 0 : isDouble(slot) ? 2 : 1), 0);
  const ready = !failed && overview !== null;
  const mode: 'inline' | 'editing' | 'rest' = inline ? 'inline' : editing ? 'editing' : 'rest';

  const bankTools = (
    <OverflowMenu
      icon="resize"
      quiet
      portal
      className="uebersicht-bank-size"
      label={t('dashboard.edit.bankSize', { name: tileName(BANK) })}
      tooltip={t('dashboard.edit.bankSizeTip', { place: t(`dashboard.edit.bankPlace.${bankPlace}`) })}
      items={BANK_PLACES.map((place) => ({
        key: place,
        label: t(`dashboard.edit.bankPlace.${place}`),
        onSelect: () => placeBank(place),
        checked: place === bankPlace,
      }))}
    />
  );

  /** D215 point 11: a tile whose figure the period change is reloading. */
  const staleTile = (id: string): boolean => {
    const tile = byTile.get(id);
    return tile !== undefined && followsPeriod(tile);
  };

  const tileItem = (slot: TileSlot, index: number, zone?: readonly TileSlot[]): ReactNode => {
    // D214: in the zones layouts an item moves within its zone; in the grid, over every shown tile.
    const among = zone?.map((z) => z.id);
    const zoneCount = zone?.length ?? gridSlots.length;
    const name = tileName(slot.id);
    const compare = compareOf(slot, pageCompare);
    const sizable = slot.id !== BANK;
    const full = isFull(slot);
    // D201: the toolbar on the item (hide, size, Mehr); the comparison and the line sit in its Mehr.
    const tools = (
      <>
        <VisibilityToggle name={name} on={slot.on} onToggle={() => toggleTile(slot)} />
        {slot.id === BANK ? bankTools : null}
        {sizable ? (
          <IconButton
            icon="resize"
            small
            context={
              spansRow(slot.id)
                ? t(full ? 'dashboard.edit.widthDouble' : 'dashboard.edit.widthFull', { name })
                : t(isDouble(slot) ? 'dashboard.edit.widthSingle' : 'dashboard.edit.widthDouble', { name })
            }
            aria-pressed={spansRow(slot.id) ? full : isDouble(slot)}
            onClick={() => resizeTile(slot)}
          />
        ) : null}
      </>
    );
    const compareGroup = t('dashboard.edit.compareGroup');
    const menuItems = [
      ...(COMPARABLE.has(slot.id)
        ? [
            { key: 'compare-page', group: compareGroup, label: t('dashboard.edit.comparePage'), checked: slot.compare === undefined, onSelect: () => compareTile(slot, null) },
            ...(['previous_year', 'previous_period', 'none'] as const).map((m) => ({
              key: `compare-${m}`,
              group: compareGroup,
              label: t(`dashboard.settings.modes.${m}`),
              checked: slot.compare === m,
              onSelect: () => compareTile(slot, m),
            })),
          ]
        : []),
      ...(TRENDABLE.has(slot.id)
        ? [{ key: 'trend', label: t(trendShown(slot, trendDefault) ? 'dashboard.edit.trendOff' : 'dashboard.edit.trendOn'), onSelect: () => trendTile(slot) }]
        : []),
    ];
    let face: ReactNode;
    if (editing && !slot.on) {
      face = <Ghost name={name} />;
    } else if (slot.id === SUGGESTIONS) {
      // D208 point 2: no card frame; the card's own tools (Ausblenden, Grösse ändern, Mehr) sit square in its
      // heading and show on hover. While arranging, the item's edit toolbar carries them instead.
      face = (
        <SuggestionsCard
          load={suggestions}
          reload={reloadSuggestions}
          workspaceId={workspaceId}
          frame={suggestionsFrame}
          fill={filled}
          {...(mode !== 'editing'
            ? {
                tools: (
                  <>
                    {tools}
                    <OverflowMenu
                      icon="more"
                      quiet
                      portal
                      label={t('dashboard.edit.more', { name })}
                      tooltip={t('dashboard.edit.moreTip', { name })}
                      items={[
                        { key: 'forward', label: t('dashboard.edit.forward'), onSelect: () => moveTile(slot.id, -1, among), disabled: index === 0 },
                        { key: 'back', label: t('dashboard.edit.back'), onSelect: () => moveTile(slot.id, 1, among), disabled: index === zoneCount - 1 },
                        ...menuItems,
                      ]}
                      className="uebersicht-tools__more"
                    />
                  </>
                ),
              }
            : {})}
        />
      );
    } else if (slot.id === BANK) {
      // A degraded bank (its figures did not read) is still arrangeable: a plain face with its name.
      face = bankTile === null ? <Ghost name={name} state={t('dashboard.edit.unavailable')} /> : <BankTile figures={bankTile} variant="tile" fill={filled} button={bankButton} skip={vorschlagLines} base={typeof baseCurrency === 'string' ? baseCurrency : 'CHF'} />;
    } else if (slot.id === 'bank_balance') {
      const tile = byTile.get(slot.id);
      if (tile === undefined) return null;
      // D186: the money on the bank. Not a drill button: it holds its own door (Buchen) where lines wait.
      face = (
        <BankBalanceFace
          tile={tile as unknown as KpiTile}
          bookHere={!(bankOn && bankInRead)}
          footer={editing ? null : bankFooter}
          // D215 point 9: the balance line fills a bank card its row made taller.
          fill={filled ? (trendValues('bank_balance', seriesData) ?? []) : null}
          table={bankTable}
        />
      );
    } else {
      const tile = byTile.get(slot.id);
      if (tile === undefined) return null;
      const drill = tile.drill;
      const body = (
        <TileBody
          tile={tile}
          slot={slot}
          mode={compare}
          showEstimate={basis !== 'off'}
          trend={trendValues(slot.id, seriesData)}
          trendContent={content === 'trends'}
          dateMode={tileDate}
          today={today}
          fill={filled}
          trendDefault={trendDefault}
        />
      );
      // The one sentence a derived figure needs, and the estimate's, ride the tile's tooltip; so does the date
      // in its long words under `overview.tile_date = hover` (D214 point 4).
      const tips = [
        TIPPED.has(slot.id) ? t(`dashboard.tileTip.${slot.id}`) : null,
        basis !== 'off' ? estimateTip(t, tile as unknown as KpiTile) : null,
        tileDate === 'hover' ? (tileDateWords(t, tile, today)?.long ?? null) : null,
      ].filter(
        (x): x is string => typeof x === 'string' && x !== '',
      );
      // D214 point 5: `overview.unset_tiles = setup` shows a figure without a source with one link to set it up.
      const setupRoute = unsetShown && !hasFigure(tile as unknown as KpiTile) ? (SETUP_ROUTES[slot.id] ?? null) : null;
      // A tile that drills is a real control: the Wave 1 `.panel--interactive` treatment gives it a
      // pointer, a resting control shadow and a hover-lift. A tile with no drill, and every tile while
      // editing, is inert, so arranging never navigates away.
      const button =
        drill !== undefined && setupRoute === null ? (
          <button
            type="button"
            className="uebersicht-tile panel--interactive"
            // While editing the same button stays mounted (inside the item's inert face), so switching
            // modes never remounts the figure or replays its count-up.
            onClick={() => {
              // D201 point 6: the page a figure opens can lead back to the Übersicht.
              if (!editing) navigate(drillHref(drill), { state: DRILL_STATE });
            }}
          >
            {body}
          </button>
        ) : null;
      face =
        button !== null ? (
          tips.length > 0 ? (
            <Tooltip content={tips.join(' ')} suppressed={editing}>
              {button}
            </Tooltip>
          ) : (
            button
          )
        ) : setupRoute !== null ? (
          <div className="uebersicht-tile uebersicht-tile--inert uebersicht-tile--unset">
            {body}
            <Link to={setupRoute} className="uebersicht-tile__setup" state={DRILL_STATE}>
              {t(`dashboard.setupSource.${slot.id}`)}
            </Link>
          </div>
        ) : tips.length > 0 ? (
          <Tooltip content={tips.join(' ')} suppressed={editing}>
            <div className="uebersicht-tile uebersicht-tile--inert">{body}</div>
          </Tooltip>
        ) : (
          <div className="uebersicht-tile uebersicht-tile--inert">{body}</div>
        );
    }
    return (
      <EditItem
        key={slot.id}
        id={slot.id}
        name={name}
        // D208: the suggestions card carries its tools in its own heading; the item's pill appears only while arranging.
        mode={slot.id === SUGGESTIONS && mode !== 'editing' ? 'rest' : mode}
        as="li"
        className={
          [full ? 'uebersicht-item--full' : isDouble(slot) ? 'uebersicht-item--double' : '', refreshing && staleTile(slot.id) ? 'is-stale' : '']
            .filter(Boolean)
            .join(' ') || undefined
        }
        index={index}
        count={zoneCount}
        onMove={(delta) => moveTile(slot.id, delta, among)}
        tools={tools}
        menuItems={menuItems}
        ghost={editing && !slot.on}
      >
        {face}
      </EditItem>
    );
  };

  const cardItem = (slot: WidgetSlot, index: number): ReactNode => {
    const name = cardName(slot.id);
    const full = slot.w === 'full';
    return (
      <EditItem
        key={slot.id}
        id={slot.id}
        name={name}
        mode={mode}
        as="div"
        className={['uebersicht-card', full ? 'uebersicht-widget--full' : '', seriesRefreshing && SERIES_WIDGETS.has(slot.id) ? 'is-stale' : ''].filter(Boolean).join(' ')}
        index={index}
        count={cardSlots.length}
        onMove={(delta) => moveCard(index, delta)}
        ghost={editing && !slot.on}
        tools={
          <>
            <VisibilityToggle name={name} on={slot.on} onToggle={() => toggleCard(slot)} />
            <IconButton
              icon="resize"
              small
              context={t(full ? 'dashboard.edit.widthHalf' : 'dashboard.edit.widthFull', { name })}
              aria-pressed={full}
              onClick={() => resizeCard(slot)}
            />
          </>
        }
      >
        {editing && !slot.on ? (
          <Ghost name={name} />
        ) : (
          <OverviewWidget
            id={slot.id}
            workspaceId={workspaceId}
            series={series}
            reloadSeries={reloadSeries}
            compare={pageCompare}
            estimateMinor={basis === 'off' ? 0 : ((byTile.get('revenue') as unknown as KpiTile | undefined)?.estimate?.revenueMinor ?? 0)}
            fill={filled}
          />
        )}
      </EditItem>
    );
  };

  /**
   * What follows the pointer while an item is dragged: a DOM clone of the item's own face (never a
   * serialised string), lifted. Nothing mounts a second time, so a card never reads again for its
   * preview, and the slot it left reads as the drop placeholder.
   */
  const overlayOf = (id: string): ReactNode => {
    const face = rootRef.current?.querySelector(`[data-slot="${id}"] .uebersicht-item__face`);
    if (face === null || face === undefined) return null;
    return <FaceSnapshot face={face} />;
  };

  // D204 rule 2: the card sheet's rows, every item the page can show, grouped as the old library was.
  const sheetRows = (): CardSheetRow[] => {
    const glyphOf = (id: string): string => overview?.tiles.find((tile) => tile.tile === id)?.glyph ?? '◆';
    const groupOf = (id: string): string => {
      const g = LIBRARY_GROUPS.find((x) => x.tiles.includes(id));
      return t(`dashboard.library.groups.${g?.id ?? 'operations'}`);
    };
    const tileRows = tileSlots.map((slot) => ({
      id: `tile:${slot.id}`,
      name: tileName(slot.id),
      glyph: slot.id === SUGGESTIONS ? '✦' : glyphOf(slot.id),
      on: slot.on,
      group: slot.id === SUGGESTIONS ? t('dashboard.sheet.groups.work') : groupOf(slot.id),
    }));
    // The groups in the library's order, the suggestions first.
    const order = [t('dashboard.sheet.groups.work'), ...LIBRARY_GROUPS.map((g) => t(`dashboard.library.groups.${g.id}`))];
    tileRows.sort((x, y) => order.indexOf(x.group) - order.indexOf(y.group));
    const cardRows = slots.map((slot) => ({ id: `card:${slot.id}`, name: cardName(slot.id), glyph: CARD_GLYPH[slot.id] ?? '▦', on: slot.on, group: t('dashboard.sheet.groups.cards') }));
    return [...tileRows, ...cardRows];
  };
  const toggleFromSheet = (rowId: string): void => {
    const [kind, id] = rowId.split(':') as [string, string];
    if (kind === 'tile') {
      const slot = tileSlots.find((x) => x.id === id);
      if (slot !== undefined) toggleTile(slot);
    } else {
      const slot = slots.find((x) => x.id === id);
      if (slot !== undefined) toggleCard(slot);
    }
  };

  const fresh = overview !== null && !workspaceHasData(overview.tiles);
  const doorsShown = doorsPref === 'shown';

  // D214: an item is as tall as its content (`overview.item_height = content`, the default); `row` keeps
  // D178 B5's equal heights per row.
  // D215 point 9: `row_filled` stretches the items of a row and lets each fill its room (`Fill`).
  const gridClass = fitContent ? 'uebersicht-grid uebersicht-grid--fit' : filled ? 'uebersicht-grid uebersicht-grid--filled' : 'uebersicht-grid';
  // D204 rule 2: "+ Karte" opens the card sheet over the live page; it closes the key figures.
  const addCell = (
    <li className="uebersicht-add" data-arrive-key="__add">
      <button type="button" className="uebersicht-add__button" aria-haspopup="dialog" aria-expanded={sheetOpen} onClick={openSheet}>
        <AddGlyph size={16} />
        <span>{t('dashboard.sheet.add')}</span>
      </button>
    </li>
  );
  // D214 point 1: which zone an item sits in under `zones` and `figures_first`.
  const leadSlots = gridSlots.filter((slot) => zoneOf(slot.id) === 'lead');
  const sideSlots = gridSlots.filter((slot) => zoneOf(slot.id) === 'side');
  const figureSlots = gridSlots.filter((slot) => zoneOf(slot.id) === 'figures');
  const zoneList = (zone: readonly TileSlot[], name: OverviewZone, extra: ReactNode = null): ReactNode => (
    <SortableList
      ids={zone.map((slot) => slot.id)}
      onReorder={dropTile}
      className={`${gridClass} uebersicht-zone uebersicht-zone--${name}`}
      strategy="rect"
      ariaLabel={editing || inline ? t('dashboard.edit.tilesLabel') : undefined}
      renderOverlay={overlayOf}
      overlayClassName="uebersicht-overlay"
      touch="longPress"
      {...(inline ? { mouse: 'handle' as const } : {})}
    >
      {zone.map((slot, i) => tileItem(slot, i, zone))}
      {extra}
    </SortableList>
  );
  const figuresList = figuresFolded ? null : zoneList(figureSlots, 'figures', addCell);
  const fold = (next: boolean): void => {
    void setFoldedPref(next);
    setAnnouncement(t(next ? 'dashboard.fold.announceFolded' : 'dashboard.fold.announceOpen', { count: figureCount }));
  };
  // D215 point 10, `heading` and `segments`: the control over the key figures, in a row of its own that stays put.
  const foldRow =
    !ready || editing || figuresToggle === 'icon' ? null : figuresToggle === 'heading' ? (
      <div className="uebersicht-fold-row">
        <button type="button" className="uebersicht-fold" aria-expanded={!folded} onClick={() => fold(!folded)}>
          {folded ? <ChevronRightGlyph size={16} /> : <ChevronDownGlyph size={16} />}
          <span className="uebersicht-fold__title">{t('dashboard.fold.title')}</span>
          {folded ? <span className="uebersicht-fold__count t-num">{t('dashboard.fold.hidden', { count: figureCount })}</span> : null}
        </button>
      </div>
    ) : (
      <div className="uebersicht-fold-row">
        <Segmented
          className="uebersicht-fold-switch"
          label={t('dashboard.fold.label')}
          options={[
            { value: 'figures', label: t('dashboard.fold.figures') },
            { value: 'charts', label: t('dashboard.fold.charts') },
          ]}
          value={folded ? 'charts' : 'figures'}
          onChange={(next) => fold(next === 'charts')}
        />
      </div>
    );

  // D216 U1 and U7: the header's controls, once, placed in the title's row (`overview.header = one_row`) or on a row
  // of their own under it (`two_rows`). On a phone with `overview.phone_period = segment` the period is one segment,
  // the custom range its calendar glyph, and the comparison moves into the page's Mehr.
  const compareModes = ['previous_year', 'previous_period', 'none'] as const;
  const phoneRangeOptions = rangeOptions.map((o) => (o.value === 'custom' ? { ...o, icon: <CalendarGlyph size={16} /> } : o));
  const feedbackLine =
    feedback !== null ? (
      <ActionFeedback tone="success" message={feedback.message} className="uebersicht-feedback">
        <button type="button" className="btn btn--ghost btn--sm uebersicht-feedback__undo" onClick={() => restore(feedback.undo)}>
          {t('dashboard.edit.undo')}
        </button>
      </ActionFeedback>
    ) : null;
  const controlParts = (
    <>
      {/* K-11/K-12 (D137): the range is the shared Segmented control, four sibling values of one view. Its chosen
          segment is a neutral raise. */}
      <Segmented
        className={phoneSegment ? 'uebersicht-range uebersicht-range--phone' : 'uebersicht-range'}
        label={t('dashboard.range.label')}
        options={phoneSegment ? phoneRangeOptions : rangeOptions}
        value={preset}
        onChange={setPreset}
      />
      {/* B5 (D178): at phone width with `overview.phone_period = selects` the same choice is the shared Select; CSS
          shows exactly one of the two. */}
      {phoneSegment ? null : (
        <Select
          className="uebersicht-range-select"
          ariaLabel={t('dashboard.range.label')}
          options={rangeOptions}
          value={preset}
          onChange={(next) => setPreset(next as RangePreset)}
        />
      )}
      {/* D186: what the key figures compare with, the person's setting (each tile may choose its own). */}
      {phoneSegment ? null : (
        <Select
          className="uebersicht-compare-select"
          ariaLabel={t('dashboard.compare.label')}
          options={compareModes.map((m) => ({ value: m, label: t(`dashboard.compare.${m}`) }))}
          value={pageCompare}
          onChange={(next) => void setComparePref(next)}
        />
      )}
      {preset === 'custom' ? (
        // D215 point 12: the shared DateField, typed and shown in the person's date format (`appearance.date_format`,
        // TT.MM.JJJJ by default), with the calendar glyph inside and the Studio's calendar on a click or Alt+ArrowDown,
        // as tall as the period segments beside it (D216 U2: 32px, measured).
        <div className="uebersicht-custom">
          <DateField
            className="uebersicht-date"
            value={custom.from}
            ariaLabel={t('dashboard.range.from')}
            max={custom.to}
            onChange={(iso) => {
              if (iso !== null) setCustom((c) => ({ ...c, from: iso }));
            }}
          />
          <DateField
            className="uebersicht-date"
            value={custom.to}
            ariaLabel={t('dashboard.range.to')}
            min={custom.from}
            onChange={(iso) => {
              if (iso !== null) setCustom((c) => ({ ...c, to: iso }));
            }}
          />
        </div>
      ) : oneRow && !phoneSegment ? (
        // D216 U1: the period's dates as quiet words beside the controls, said once (the custom fields say them there).
        <p className="uebersicht-caption uebersicht-caption--inline t-num">{rangeWords(range.from, range.to)}</p>
      ) : null}
      {/* The SHARED saved-view picker, shown only once a dashboard view exists: with none, a lone "Standardansicht"
          option is noise. Choosing a view applies its layout and its period. */}
      {views.length > 0 ? (
        <ViewPicker
          views={views}
          selected={viewId}
          customised={customised}
          label={t('dashboard.view.label')}
          defaultOptionLabel={t('dashboard.view.default')}
          customisedLabel={t('dashboard.view.customised')}
          personalGroupLabel={t('dashboard.view.personalGroup')}
          sharedGroupLabel={t('dashboard.view.sharedGroup')}
          onSelect={applyView}
        />
      ) : null}
      {oneRow ? feedbackLine : null}
    </>
  );
  const pageTools = ready ? (
    <div className="uebersicht-controls__tools">
      {/* D201: arranged in place, there is no mode to enter; D180's Anpassen only by its setting. */}
      {inline ? null : (
        <IconButton
          icon={editing ? 'done' : 'customize'}
          context={t(editing ? 'dashboard.edit.done' : 'dashboard.edit.customize')}
          data-edit-toggle=""
          onClick={editing ? stopEditing : startEditing}
        />
      )}
      {/* D215 point 10 (pick C): one icon at the end of the row folds the key figures away; its words on hover. */}
      {figuresToggle === 'icon' && !editing ? (
        <IconButton
          icon={folded ? 'show' : 'hide'}
          name={t(folded ? 'dashboard.fold.show' : 'dashboard.fold.hide')}
          // No helper sentence (CLAUDE.md): folded, the hover says how many wait; open, the name alone.
          context={folded ? t('dashboard.fold.hidden', { count: figureCount }) : ''}
          aria-expanded={!folded}
          data-fold-toggle=""
          onClick={() => fold(!folded)}
        />
      ) : null}
      {/* D219: "Ansicht anpassen", the page's own view settings in a menu below the gear, led by "Nach Fragen ordnen". */}
      <UebersichtGear />
      <OverflowMenu
        icon="more"
        quiet
        portal
        label={t('dashboard.edit.pageMore')}
        tooltip={t('dashboard.edit.pageMoreTip')}
        items={[
          // D216 U7 (version B): on a phone the comparison moves here from the header.
          ...(phoneSegment
            ? compareModes.map((m) => ({
                key: `compare-${m}`,
                group: t('dashboard.compare.label'),
                label: t(`dashboard.settings.modes.${m}`),
                checked: pageCompare === m,
                onSelect: () => void setComparePref(m),
              }))
            : []),
          { key: 'kpis', label: t('dashboard.sheet.open'), onSelect: openSheet },
          { key: 'save', label: t('dashboard.edit.saveView'), glyph: <SaveViewGlyph size={16} />, onSelect: () => setSaving(true) },
          { key: 'reset', label: t('dashboard.edit.reset'), glyph: <ResetGlyph size={16} />, onSelect: resetLayout, disabled: isDefault },
        ]}
      />
    </div>
  ) : null;

  return (
    // Every tooltip on this surface opens in the overlay layer: flipped and held 8px inside the viewport,
    // so a corner icon's bubble never runs off the page or widens it.
    <TooltipPortalContext.Provider value={true}>
    <section
      className={['uebersicht', editing ? 'is-editing' : '', sheetOpen ? 'has-sheet' : ''].filter(Boolean).join(' ')}
      aria-labelledby="uebersicht-title"
      data-loading={waitLook}
      data-header={oneRow ? 'one_row' : 'two_rows'}
      data-card-tools={cardTools}
      aria-busy={waiting ? true : undefined}
      ref={rootRef}
      onKeyDown={onRootKeyDown}
    >
      {/* F-13 (J2.5): a member of several mandates sees every mandate's waiting count here, on the
          one personalised home (D118 A5); it renders nothing for a single workspace. */}
      <MandatesStrip />
      <SurfaceHeader
        title={t('dashboard.route.title')}
        titleId="uebersicht-title"
        help={<SurfaceHelp surface="Uebersicht" />}
        // F-05, amended by D201 point 5: Neue Buchung and Sichern sit here only by `overview.doors`; the
        // demo door of an empty workspace shows either way. D216 U1: in the one-row header the page tools (the fold
        // eye and Mehr) close the title's row.
        actions={
          (doorsShown || fresh) || (oneRow && pageTools !== null) ? (
            <>
              {doorsShown || fresh ? <HomeDoors fresh={fresh} doors={doorsShown} /> : null}
              {oneRow ? pageTools : null}
            </>
          ) : undefined
        }
        toolbar={oneRow ? <div className="uebersicht-controls uebersicht-controls--head">{controlParts}</div> : undefined}
      />
      {/* The one Einrichten row (02.12.2026, replacing the setup card): what is open and the step next, under the
          header and above the range controls; `setup.overview_row` says when it shows. */}
      {/* D215 point 11: kept while a new period loads, so nothing above the tiles moves. */}
      {ready ? <EinrichtenRow workspaceId={workspaceId} /> : null}
      {/* D142: the Bankeingang band, or the bank card, above the range controls because it is current
          work, not a figure of the chosen period. While editing, the bank item sits in the tile zone. */}
      {/* Only where the read returned the bank: an omitted one is the footnote's, like any tile. */}
      {!editing && bankOn && bankPlace === 'bar' && bankInRead ? <BankBand /> : null}
      {!editing && bankOn && bankPlace === 'card' && bankTile !== null ? <BankTile figures={bankTile} variant="card" /> : null}
      {/* A degraded bank in the card place shows the band, whose own error state reads again (as in the bar). */}
      {!editing && bankOn && bankPlace === 'card' && bankTile === null && bankInRead ? <BankBand /> : null}
      {oneRow ? null : (
        <div className="uebersicht-controls">
          {controlParts}
          {pageTools}
        </div>
      )}
      {saving ? (
        <form
          className="uebersicht-save-form"
          onSubmit={(event) => {
            event.preventDefault();
            void saveView();
          }}
        >
          <label>
            {t('dashboard.view.name')}
            {/* The field opens because the person asked for it, so it takes the focus. */}
            {/* eslint-disable-next-line jsx-a11y/no-autofocus */}
            <input type="text" className="field" value={saveName} onChange={(e) => setSaveName(e.target.value)} maxLength={120} autoFocus />
          </label>
          <label className="uebersicht-share">
            <input type="checkbox" checked={saveShared} disabled={!canShare} onChange={(e) => setSaveShared(e.target.checked)} />
            {t('dashboard.view.shared')}
          </label>
          <IconButton icon="done" type="submit" small name={t('dashboard.edit.saveConfirm')} context={t('dashboard.edit.saveConfirmContext')} disabled={saveName.trim() === ''} />
          <IconButton icon="close" small context={t('dashboard.edit.saveCancel')} onClick={() => setSaving(false)} />
          {saveFailed !== null ? (
            <span role="alert" className="uebersicht-save-error">
              {t('dashboard.view.save_failed')}
            </span>
          ) : null}
        </form>
      ) : null}

      {/* The period caption and, beside it, the one quiet line a bulk act leaves (with its Rückgängig):
          the line shares the caption's row, so nothing below it moves. D216 U1: in the one-row header both sit in the
          title's row instead. */}
      {oneRow ? null : (
        <div className="uebersicht-caption-row">
          <p className="uebersicht-caption">
            {formatDate(range.from)} – {formatDate(range.to)}
          </p>
          {feedbackLine}
        </div>
      )}

      {rangeError ? (
        <p className="uebersicht-range-error" role="alert">
          {t('dashboard.error.invalid_range')}
        </p>
      ) : null}

      {foldRow}

      {showSkeleton && overview === null ? (
        // D215 point 11: only the FIRST read waits on this skeleton; a period change keeps the page (above).
        // K-34: eight tiles in the wall's own shape, not four full-width bars that grow later; D214 U12: the live
        // column count, so a phone waits on one column of tiles, never four narrow ones.
        <div className="uebersicht-grid-skeleton">
          <Skeleton rows={skeletonColumns === 1 ? 4 : 8} columns={skeletonColumns} height={112} />
        </div>
      ) : failed ? (
        // K-35: a failed READ says so (no "prüfe die Eingaben" on a page load) and can be reported.
        <ErrorBanner context="read" message={t('dashboard.error.read')} onRetry={() => void load()} />
      ) : overview === null ? null : shown.length === 0 ? (
        // K-33: the first booking is what fills the wall, so the empty state offers it.
        <EmptyState title={t('dashboard.empty.title')} hint={t('dashboard.empty.hint')} action={{ label: t('command.post_entry.label'), to: '/journal?new=1' }} />
      ) : layout === 'sections' ? (
        // D219: by question. Each section holds its key figures in its own grid (a drag moves within the section)
        // and, under them, its cards; a section with nothing to show steps out.
        <div className="uebersicht-sections" data-layout="sections" aria-label={t('dashboard.sections.label')} ref={gridRef as RefObject<HTMLDivElement>}>
          {OVERVIEW_SECTIONS.map((section) => {
            const tiles = gridSlots.filter((slot) => sectionOf(slot.id) === section);
            const cards = ready ? cardSlots.filter((slot) => sectionOf(slot.id) === section) : [];
            const last = section === 'business';
            if (tiles.length === 0 && cards.length === 0 && !(last && !figuresFolded)) return null;
            const span = tiles.reduce((n, slot) => n + (isFull(slot) ? 0 : isDouble(slot) ? 2 : 1), 0);
            return (
              <section key={section} className="uebersicht-section" data-section={section} aria-labelledby={`uebersicht-section-${section}`}>
                <h2 className="uebersicht-section__title" id={`uebersicht-section-${section}`}>
                  {t(`dashboard.sections.${section}`)}
                </h2>
                {tiles.length > 0 || last ? (
                  <SortableList
                    ids={tiles.map((slot) => slot.id)}
                    onReorder={dropTile}
                    className={gridClass}
                    strategy="rect"
                    style={{ ['--uebersicht-cols' as string]: balancedColumns(Math.max(1, span)) }}
                    ariaLabel={editing || inline ? t('dashboard.edit.tilesLabel') : undefined}
                    renderOverlay={overlayOf}
                    overlayClassName="uebersicht-overlay"
                    touch="longPress"
                    {...(inline ? { mouse: 'handle' as const } : {})}
                  >
                    {tiles.map((slot, i) => tileItem(slot, i, tiles))}
                    {last && !figuresFolded ? addCell : null}
                  </SortableList>
                ) : null}
                {cards.length > 0 ? (
                  <SortableList
                    ids={cards.map((slot) => slot.id)}
                    onReorder={dropCard}
                    className="uebersicht-widgets"
                    as="div"
                    strategy="rect"
                    renderOverlay={overlayOf}
                    overlayClassName="uebersicht-overlay"
                    touch="longPress"
                    {...(inline ? { mouse: 'handle' as const } : {})}
                  >
                    {cards.map((slot, i) => cardItem(slot, i))}
                  </SortableList>
                ) : null}
              </section>
            );
          })}
        </div>
      ) : layout === 'grid' ? (
        <SortableList
          ids={gridSlots.map((slot) => slot.id)}
          onReorder={dropTile}
          className={gridClass}
          strategy="rect"
          style={{ ['--uebersicht-cols' as string]: balancedColumns(gridSpan) }}
          ariaLabel={editing || inline ? t('dashboard.edit.tilesLabel') : undefined}
          renderOverlay={overlayOf}
          overlayClassName="uebersicht-overlay"
          touch="longPress"
          {...(inline ? { mouse: 'handle' as const } : {})}
          listRef={gridRef}
        >
          {gridSlots.map((slot, i) => tileItem(slot, i))}
          {figuresFolded ? null : addCell}
        </SortableList>
      ) : (
        // D214 point 1: two zones on the golden ratio (the suggestions left, the bank stacked right) with the
        // key figures in a dense row, below them or (`figures_first`) above. Each zone is its own sortable
        // list, so a drag reorders within the zone and the order inside it is the person's arrangement.
        <div className={`uebersicht-zones uebersicht-zones--${layout}${filled ? ' uebersicht-zones--filled' : ''}`} data-layout={layout} ref={gridRef as RefObject<HTMLDivElement>}>
          {layout === 'figures_first' || layout === 'strip' ? figuresList : null}
          {leadSlots.length > 0 || sideSlots.length > 0 ? (
            <div className={leadSlots.length > 0 && sideSlots.length > 0 ? 'uebersicht-zones__work has-both' : 'uebersicht-zones__work'}>
              {leadSlots.length > 0 ? zoneList(leadSlots, 'lead') : null}
              {sideSlots.length > 0 ? zoneList(sideSlots, 'side') : null}
            </div>
          ) : null}
          {layout === 'zones' ? figuresList : null}
        </div>
      )}


      {/* D90 D-2, placed by the B5 judge (D178): the waiting work, one line per item, BELOW the title and
          the key figures, fed by G15's attention_summary. D201: the suggestions card replaced it; it shows
          only by `overview.waiting_list`. */}
      {waitingPref === 'shown' ? <AttentionStrip /> : null}

      {/* D178 point 13, D180: the cards, in the person's order and width. */}
      {ready && cardSlots.length > 0 && layout !== 'sections' ? (
        <SortableList
          ids={cardSlots.map((slot) => slot.id)}
          onReorder={dropCard}
          className="uebersicht-widgets"
          as="div"
          strategy="rect"
          renderOverlay={overlayOf}
          overlayClassName="uebersicht-overlay"
          touch="longPress"
          {...(inline ? { mouse: 'handle' as const } : {})}
          listRef={cardsRef}
        >
          {cardSlots.map((slot, i) => cardItem(slot, i))}
        </SortableList>
      ) : null}

      {overview !== null && (hiddenCount > 0 || overview.omitted.length > 0) ? (
        <div className="uebersicht-note">
          <IconButton
            icon="info"
            small
            context={
              <>
                {hiddenCount > 0 ? <span>{t('dashboard.more_tiles')}</span> : null}
                {hiddenCount > 0 && (overview?.omitted.length ?? 0) > 0 ? ' ' : null}
                {(overview?.omitted.length ?? 0) > 0 ? <span>{t('dashboard.omitted_note')}</span> : null}
              </>
            }
          />
        </div>
      ) : null}

      <p className="visually-hidden" aria-live="polite">
        {announcement}
      </p>

      {sheetOpen ? <CardSheet rows={sheetRows()} onToggle={toggleFromSheet} onClose={closeSheet} /> : null}
    </section>
    </TooltipPortalContext.Provider>
  );
}

export default Uebersicht;
