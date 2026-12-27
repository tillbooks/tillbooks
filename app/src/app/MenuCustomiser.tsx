/**
 * "Menü anpassen": the person's own menu order, edited in place in the rail (D178 point 6), and since D260 point 5
 * the same editor on the topic "Menü und Bereiche" (`MenuAreasPanel`).
 *
 * WHAT A PERSON CAN DO. Reorder the headed groups; reorder the rows of a group, of a nested parent and
 * of the always-visible top block; move a page into another group or parent ("Verschieben nach…"), or a
 * nested parent into another group; hide any row or group; make a page a favourite; and "Zurücksetzen" back to
 * the canonical tree. Every change is written to `nav.menu_layout` (or `nav.favourites`) at once (G00 §10, per
 * person per workspace), so "Fertig" only closes the mode. Hidden pages stay reachable through Suche and the
 * palette, which search the catalog, not this layout; the editor says so.
 *
 * D260 POINT 5, WHAT CAME WITH IT.
 *   - The pages of an area the book switched off (D257, `areas.<id>`) stand dimmed with a switch that turns the
 *     area on for everyone in the book (`nav.editor_off_areas = dim`, the default; `hidden` keeps them out as
 *     before). The switch needs `manage_settings`; without it, it is disabled and a padlock names the cause.
 *   - "Seite hinzufügen" at the end of each group and "Favorit hinzufügen" under Favoriten: a search below the row
 *     over every page, the hidden ones, those of a switched-off area (switching it on), and the pages with no menu
 *     row (`OFF_RAIL`), which become favourites (`menuAddCandidates`, nav.ts).
 *   - A change of the person's own menu is stored without a word (owner, 24.12.2026): what shows is the menu itself, and
 *     after Zurücksetzen its icon is the way back. A switch of an area acts for the whole book, so it keeps its toast
 *     with Rückgängig (`showMenuToast`, nav-prefs.ts), and so does everything refused.
 *   - Switching an area OFF while something waits there asks once: the first click names the count, the second
 *     switches it off.
 *   - The settings entry and the pencil are not rows of the layout, so no change here can hide them.
 *
 * THE ACCESSIBILITY CONTRACT.
 *   - Pointer drag (dnd-kit) reorders inside one list. The grip is pointer-only and hidden from
 *     assistive tech; it is always visible in this mode.
 *   - The MANDATORY single-pointer, non-dragging alternative (WCAG 2.5.7) is each row's Mehr menu:
 *     "Nach oben", "Nach unten", "Verschieben nach…". It is also the keyboard path, with Alt+ArrowUp and
 *     Alt+ArrowDown as a shortcut on the focused row. Every move is announced in a polite live region.
 *   - A visibility checkbox per row and per group, named "<Seite> im Menü zeigen".
 *   - Escape or "Fertig" closes the mode; the Menü header's button had opened it.
 *
 * WHY A MENU AND NOT ARROW BUTTONS, AND WHY THE STAR SITS IN IT. D154 (Ruhig 3) admits an icon-only control only
 * from the closed vocabulary, which has neither arrows nor a star; "Mehr" is in it. So "Zu den Favoriten" is an
 * entry of the row's Mehr menu, like the moves.
 *
 * THE HANDLE. On a touch pointer or a phone-width drawer the grip is a 44px square (D116), so a finger
 * can take it without landing on the checkbox beside it; on a fine pointer it stays the icon's width
 * inside the 28px band.
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type FocusEvent,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';

import { useI18n, useT } from '../i18n';
import { OverflowMenu, type OverflowMenuItem } from '../components/OverflowMenu';
import { SortableList, prefersReducedMotion } from '../components/SortableList';
import { Select } from '../components/Select';
import { Combobox, type ComboboxOption } from '../components/AccountCombobox';
import { IconButton } from '../components/IconButton';
import { Tooltip, TooltipPortalContext } from '../components/Tooltip';
import { VOCABULARY } from '../components/icons';
import { LockGlyph } from '../components/states/glyphs';
import { useCapabilities } from '../lib/capabilities';
import { useClient } from '../lib/client-context';
import { isErr } from '../lib/client';
import { reloadSettingsCatalog } from '../lib/settings-index';
import { useKeepInView } from '../lib/useKeepInView';
import { useAttentionSummary } from '../surfaces/Attention/attentionSummary';
import { BOOK_AREA_DEFS, bookAreaKey, type BookArea } from '../../../src/core/settings/bookAreas.js';
import {
  ADDABLE_OFF_RAIL,
  OPENED_FROM,
  GROUP_ICON,
  TOP_CONTAINER,
  addPageToGroup,
  areaOfRow,
  areaPages,
  groupKey,
  isGroupKey,
  isMenuParent,
  navIdOfKey,
  menuAddCandidates,
  menuContainerLabelKey,
  menuMoveTargets,
  moveMenuRow,
  moveMenuRowTo,
  reorderMenuRow,
  setMenuRowHidden,
  surfaceByNavId,
  type MenuAddCandidate,
  type MenuLayout,
  type NavIconName,
} from './nav';
import { NavIcon } from './nav-icons';
import { clearMenuToast, showMenuToast, useMenuToast, useRail, type NavFavourite } from './nav-prefs';
import { SettingSwitch } from '../surfaces/Settings/SettingControl';
import { useBookAreas } from './book-areas';
import { useWorkspaceId } from './workspace';
// The one switch look of the Studio (`.settings-switch`, the settings rows' switch): the book-area switch wears it.
import '../surfaces/Settings/Settings.css';

const AddGlyph = VOCABULARY.add.glyph;
const SearchGlyph = VOCABULARY.search.glyph;

/** The width of the "Seite hinzufügen" card, wider than the rail so a page's note reads whole. */
const ADD_POP_WIDTH = 380;

/** How long the undo toast stands (the Einstellungen toast's time). */
export const MENU_TOAST_MS = 8000;

/** The label key and glyph of any editor row, by row key: a headed group (`group:<navId>`), a page or a
 *  nested parent. A group is looked up as a group first: three share their navId with a page. */
function rowFacts(key: string): { labelKey: string; icon?: NavIconName } {
  if (isGroupKey(key)) {
    const id = navIdOfKey(key);
    return { labelKey: menuContainerLabelKey(id) ?? id, icon: GROUP_ICON[id] };
  }
  const surface = surfaceByNavId(key);
  if (surface !== undefined) return { labelKey: surface.labelKey, icon: surface.icon };
  return { labelKey: menuContainerLabelKey(key) ?? key };
}

// --- The shared edits (both doors): undo, the book's areas, adding a page -----------------------------

/** Whether the person may switch the book's areas (`manage_settings`, D257). An unread answer allows: the engine
 *  is the gate that matters (CapabilitiesProvider's rule). */
export function useCanManageSettings(): boolean {
  const { whoami } = useCapabilities();
  const caps = (whoami as { capabilities?: unknown } | null)?.capabilities;
  return !Array.isArray(caps) || caps.includes('manage_settings');
}

/**
 * The open supplier bills of the book: posted, with an amount still open (the Übersicht's "Kreditoren offen" rule).
 * An open bill waits on no attention queue, so the attention summary alone left Kreditoren at nothing. One read per
 * book while an editor is mounted, shared by every row that asks.
 */
interface OpenBillsEntry {
  count: number;
  listeners: Set<() => void>;
}
const OPEN_BILLS = new WeakMap<object, Map<string, OpenBillsEntry>>();

/** The number of open bills in a `list_vendor_bills` answer. */
export function countOpenBills(body: unknown): number {
  const bills = (body as { bills?: unknown } | null)?.bills;
  if (!Array.isArray(bills)) return 0;
  return bills.filter((r) => {
    const row = r as { status?: unknown; openMinor?: unknown } | null;
    return row !== null && typeof row === 'object' && row.status === 'posted' && typeof row.openMinor === 'number' && row.openMinor > 0;
  }).length;
}

function useOpenSupplierBills(): number {
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const subscribe = useCallback(
    (listener: () => void): (() => void) => {
      if (workspaceId === null) return () => undefined;
      const books = OPEN_BILLS.get(client) ?? new Map<string, OpenBillsEntry>();
      OPEN_BILLS.set(client, books);
      let entry = books.get(workspaceId);
      if (entry === undefined) {
        const fresh: OpenBillsEntry = { count: 0, listeners: new Set() };
        books.set(workspaceId, fresh);
        void client.call('list_vendor_bills', { workspaceId }).then((r) => {
          fresh.count = isErr(r.body) ? 0 : countOpenBills(r.body);
          for (const l of fresh.listeners) l();
        });
        entry = fresh;
      }
      const mine = entry;
      mine.listeners.add(listener);
      return () => {
        mine.listeners.delete(listener);
        if (mine.listeners.size === 0 && books.get(workspaceId) === mine) books.delete(workspaceId);
      };
    },
    [client, workspaceId],
  );
  const snapshot = useCallback((): number => (workspaceId === null ? 0 : (OPEN_BILLS.get(client)?.get(workspaceId)?.count ?? 0)), [client, workspaceId]);
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

/**
 * What waits in each area: the attention summary's per-route counts on the area's pages, and for Kreditoren the
 * open supplier bills in place of the bill page's queue (a bill is counted once).
 */
export function useAreaWaiting(): (area: BookArea) => number {
  const state = useAttentionSummary();
  const openBills = useOpenSupplierBills();
  return useCallback(
    (area: BookArea): number => {
      const billPath = surfaceByNavId('bills')?.path;
      const paths = new Set(areaPages(area).flatMap((id) => surfaceByNavId(id)?.path ?? []));
      if (area === 'kreditoren' && billPath !== undefined) paths.delete(billPath);
      const queued = state.status === 'ok' ? state.data.routes.reduce((sum, r) => (paths.has(OPENED_FROM[r.route] ?? r.route) ? sum + r.count : sum), 0) : 0;
      return queued + (area === 'kreditoren' ? openBills : 0);
    },
    [state, openBills],
  );
}

/** An area's name in the open locale. */
export function useAreaName(): (area: BookArea) => string {
  const { locale } = useI18n();
  return useCallback((area: BookArea) => BOOK_AREA_DEFS.find((d) => d.id === area)?.label[locale] ?? area, [locale]);
}

/** A change and its way back: `undo` gives what stood there where the change was laid on last. */
function wayBack<T>(next: (now: T) => T): { act: (now: T) => T; undo: (now: T) => T } {
  let before: { was: T } | null = null;
  return {
    act: (now) => {
      before = { was: now };
      return next(now);
    },
    undo: (now) => (before === null ? now : before.was),
  };
}

/**
 * The menu editor's writes. The person's own menu and favourites are stored without a word; an area is switched for the
 * whole book, with its toast and Rückgängig. `layout` is snapshotted where a change is laid on, so Rückgängig puts the exact
 * earlier value back, also one that was not read yet at the click; an area goes back with the opposite switch.
 */
export function useMenuEdits() {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const { menu, favourites } = useRail();
  const areasOn = useBookAreas(workspaceId);
  const waiting = useAreaWaiting();
  const areaName = useAreaName();
  const canManage = useCanManageSettings();
  const [offAsk, setOffAsk] = useState<BookArea | null>(null);
  /** Takes the last Zurücksetzen back, while the menu still stands as shipped. */
  const [unreset, setUnreset] = useState<(() => void) | null>(null);

  const nameOf = useCallback((key: string): string => t(rowFacts(key).labelKey), [t]);

  const changeLayout = useCallback(
    (next: (current: MenuLayout) => MenuLayout): void => {
      menu.setLayout(next);
    },
    [menu],
  );

  const changeFavourites = useCallback(
    (next: (current: NavFavourite[]) => NavFavourite[]): void => {
      favourites.replace(next);
    },
    [favourites],
  );

  const toggleFavourite = useCallback(
    (navId: string): void => {
      const pinned = favourites.isFavourite(navId);
      changeFavourites(
        (list) => (pinned ? list.filter((f) => f.navId !== navId) : list.some((f) => f.navId === navId) ? list : [...list, { navId }]),
      );
    },
    [favourites, changeFavourites],
  );

  const writeArea = useCallback(
    async (area: BookArea, on: boolean): Promise<boolean> => {
      if (workspaceId === null) return false;
      const { body } = await client.call('settings_set', {
        workspaceId,
        key: bookAreaKey(area),
        value: on,
        idempotencyKey: `menu-area-${crypto.randomUUID()}`,
      });
      if (isErr(body)) return false;
      reloadSettingsCatalog();
      return true;
    },
    [client, workspaceId],
  );

  /** Switch an area for everyone in the book. Off with something waiting asks once (the first click names it). */
  const switchArea = useCallback(
    async (area: BookArea, on: boolean): Promise<boolean> => {
      if (!canManage) return false;
      const count = on ? 0 : waiting(area);
      if (!on && count > 0 && offAsk !== area) {
        setOffAsk(area);
        showMenuToast(t('nav.customise.toast.offAsk', { area: areaName(area), count }), null);
        return false;
      }
      setOffAsk(null);
      const ok = await writeArea(area, on);
      if (!ok) {
        showMenuToast(t('nav.customise.toast.areaFailed', { area: areaName(area) }), null);
        return false;
      }
      showMenuToast(t(on ? 'nav.customise.toast.areaOn' : 'nav.customise.toast.areaOff', { area: areaName(area) }), () => void writeArea(area, !on));
      return true;
    },
    [canManage, waiting, offAsk, writeArea, t, areaName],
  );

  const reset = useCallback((): void => {
    const back = wayBack((now: MenuLayout) => now);
    menu.resetLayout(back.act);
    setUnreset(() => () => {
      setUnreset(null);
      menu.setLayout(back.undo);
    });
  }, [menu]);

  /** "Seite hinzufügen" / "Favorit hinzufügen": the page lands where it was asked for. */
  const addPage = useCallback(
    async (candidate: MenuAddCandidate, target: string): Promise<void> => {
      const name = nameOf(candidate.navId);
      if (target === 'favourites' || candidate.kind === 'favourite') {
        changeFavourites(
          (list) => (list.some((f) => f.navId === candidate.navId) ? list : [...list, { navId: candidate.navId }]),
        );
        return;
      }
      const back = wayBack((current: MenuLayout) => addPageToGroup(current, candidate.navId, target));
      if (candidate.kind === 'area' && candidate.area !== undefined) {
        const area = candidate.area;
        if (!canManage || !(await writeArea(area, true))) {
          showMenuToast(t('nav.customise.toast.areaFailed', { area: areaName(area) }), null);
          return;
        }
        menu.setLayout(back.act);
        showMenuToast(t('nav.customise.toast.addedWithArea', { name, area: areaName(area) }), () => {
          menu.setLayout(back.undo);
          void writeArea(area, false);
        });
        return;
      }
      menu.setLayout(back.act);
    },
    [nameOf, changeFavourites, menu, canManage, writeArea, t, areaName],
  );

  return { nameOf, changeLayout, toggleFavourite, changeFavourites, switchArea, reset, unreset, addPage, areasOn, canManage, areaName };
}

// --- One row ---------------------------------------------------------------------------------------------

interface RowProps {
  /** The row key: `group:<navId>` for a headed group, the navId for a page or a parent. */
  rowKey: string;
  /** `group` a headed group, `parent` a nested parent, `leaf` a page. */
  kind: 'group' | 'parent' | 'leaf';
  hidden: boolean;
  /** A row inside a hidden group or parent: shown dimmed, its own checkbox still works. */
  inheritedHidden: boolean;
  first: boolean;
  last: boolean;
  expanded?: boolean;
  onToggleExpanded?: () => void;
  onMove: (direction: 'up' | 'down') => void;
  onHide: (hidden: boolean) => void;
  moveTargets: readonly string[];
  moving: boolean;
  onStartMove: () => void;
  onMoveTo: (target: string) => void;
  onCancelMove: () => void;
  /** D260: a page's favourite entry in its Mehr menu (pages only). */
  favourite?: { pinned: boolean; onToggle: () => void };
  /** D260: the row belongs to an area the book switched off: dimmed, the area's switch in place of the controls. */
  offArea?: ReactNode;
  children?: ReactNode;
}

function EditorRow({
  rowKey,
  kind,
  hidden,
  inheritedHidden,
  first,
  last,
  expanded,
  onToggleExpanded,
  onMove,
  onHide,
  moveTargets,
  moving,
  onStartMove,
  onMoveTo,
  onCancelMove,
  favourite,
  offArea,
  children,
}: RowProps) {
  const t = useT();
  const facts = rowFacts(rowKey);
  const name = t(facts.labelKey);
  const { listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({ id: rowKey });
  const moveRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (moving) moveRef.current?.querySelector<HTMLElement>('[role="combobox"]')?.focus();
  }, [moving]);

  const items: OverflowMenuItem[] = [
    { key: 'up', label: t('nav.customise.moveUp'), onSelect: () => onMove('up'), disabled: first },
    { key: 'down', label: t('nav.customise.moveDown'), onSelect: () => onMove('down'), disabled: last },
  ];
  if (kind !== 'group' && moveTargets.length > 0) {
    items.push({ key: 'to', label: t('nav.customise.moveTo'), onSelect: onStartMove });
  }
  if (favourite !== undefined) {
    items.push({
      key: 'favourite',
      label: t(favourite.pinned ? 'nav.customise.unpin' : 'nav.customise.pin'),
      onSelect: favourite.onToggle,
    });
  }

  const targetLabel = (id: string): string => {
    if (id === TOP_CONTAINER) return t('nav.customise.top');
    const key = menuContainerLabelKey(id);
    return key === null ? id : t(key);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLLIElement>): void => {
    if (!event.altKey || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
    // Only the row's own controls, never a nested row's (that row handles its own keys).
    if ((event.target as HTMLElement).closest('[data-edit-key]') !== event.currentTarget) return;
    event.preventDefault();
    event.stopPropagation();
    onMove(event.key === 'ArrowUp' ? 'up' : 'down');
  };

  const isHeader = kind === 'group';
  // A name the row cannot hold is shown whole in the tooltip, and only then (judge round 1 H3).
  const titleIfCut = (event: PointerEvent<HTMLElement> | FocusEvent<HTMLElement>): void => {
    const el = event.currentTarget.querySelector<HTMLElement>('.rail-edit-label') ?? event.currentTarget;
    if (el.scrollWidth > el.clientWidth) el.setAttribute('title', name);
    else el.removeAttribute('title');
  };

  return (
    <li
      ref={setNodeRef}
      style={{ transform: CSS.Transform.toString(transform), transition: prefersReducedMotion() ? undefined : transition }}
      className={isDragging ? 'rail-edit-item rail-edit-item--dragging' : 'rail-edit-item'}
      data-edit-key={rowKey}
      data-hidden={hidden || inheritedHidden ? '' : undefined}
      data-off-area={offArea !== undefined ? '' : undefined}
      onKeyDown={onKeyDown}
      aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
    >
      <div className={isHeader ? 'rail-edit-row rail-edit-row--group rail-header-row' : 'rail-edit-row'}>
        <span ref={setActivatorNodeRef} className="rail-edit-grip" aria-hidden="true" {...listeners}>
          <NavIcon name="grip" />
        </span>
        {/* Edit mode drops the page icon: the checkbox takes the icon column, and its label box is the
            44px target at phone width (judge round 1 H1, H3). A row of a switched-off area keeps the column empty. */}
        {offArea !== undefined ? (
          <span className="rail-edit-checkwrap" aria-hidden="true" />
        ) : (
          <label className="rail-edit-checkwrap">
            <input
              type="checkbox"
              className="rail-edit-check"
              checked={!hidden}
              aria-label={t('nav.customise.show', { name })}
              onChange={(event) => onHide(!event.target.checked)}
            />
          </label>
        )}
        {onToggleExpanded === undefined || offArea !== undefined ? (
          <span className="rail-label rail-edit-label" onPointerEnter={titleIfCut}>
            {name}
          </span>
        ) : (
          // A group or a parent: its name is the disclosure that shows its rows, the chevron beside it.
          <button
            type="button"
            className={isHeader ? 'rail-edit-expand rail-header-label' : 'rail-edit-expand rail-label'}
            aria-expanded={expanded === true}
            onClick={onToggleExpanded}
            onPointerEnter={titleIfCut}
            onFocus={titleIfCut}
          >
            <span className="rail-edit-label">{name}</span>
            <NavIcon name="chevron" size={16} className="rail-chevron" />
          </button>
        )}
        {offArea !== undefined ? offArea : <OverflowMenu label={t('nav.customise.more', { name })} items={items} quiet className="rail-edit-more" />}
      </div>
      {moving && (
        <div
          className="rail-edit-move"
          ref={moveRef}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              onCancelMove();
            }
          }}
        >
          <Select
            value=""
            placeholder={t('nav.customise.moveToPlaceholder')}
            ariaLabel={t('nav.customise.moveToLabel', { name })}
            options={moveTargets.map((id) => ({ value: id, label: targetLabel(id) }))}
            onChange={onMoveTo}
          />
          <button type="button" className="btn btn--ghost btn--sm" onClick={onCancelMove}>
            {t('nav.customise.cancelMove')}
          </button>
        </div>
      )}
      {children}
    </li>
  );
}

/** A switch for one book area (D257's `areas.<id>`, for everyone in the book). Without `manage_settings` it is
 *  disabled and a padlock beside it names the cause on hover and focus. */
export function AreaSwitch({
  area,
  on,
  label,
  locked,
  lockMark = true,
  hint = false,
  onSwitch,
}: {
  area: BookArea;
  on: boolean;
  label: string;
  locked: boolean;
  /** The padlock beside the switch; off where one padlock heads a list of switches. */
  lockMark?: boolean;
  /** Its name as the hover word too (the editor's rows, where nothing visible names what it switches). */
  hint?: boolean;
  onSwitch: (on: boolean) => void;
}) {
  const t = useT();
  // The Studio's one switch (the settings rows' `SettingSwitch`).
  const control = <SettingSwitch on={on} label={label} disabled={locked} onToggle={() => onSwitch(!on)} />;
  return (
    <span className="rail-area-switch" data-area={area}>
      {locked && lockMark && (
        <Tooltip content={t('nav.customise.locked')}>
          <span className="rail-area-lock" tabIndex={0} aria-label={t('nav.customise.locked')}>
            <LockGlyph size={14} />
          </span>
        </Tooltip>
      )}
      {hint ? (
        <TooltipPortalContext.Provider value={true}>
          <Tooltip content={label}>{control}</Tooltip>
        </TooltipPortalContext.Provider>
      ) : (
        control
      )}
    </span>
  );
}

/** "Seite hinzufügen" / "Favorit hinzufügen": a row, and under it the search over every page it may add. */
function AddRow({
  target,
  edits,
}: {
  /** A headed group's navId, or `favourites`. */
  target: string;
  edits: ReturnType<typeof useMenuEdits>;
}) {
  const t = useT();
  const { menu, favourites, look, bookHidden, locked } = useRail();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const forFavourites = target === 'favourites';

  const candidates = useMemo(
    () =>
      open
        ? menuAddCandidates(menu.layout, {
            target,
            areasOn: edits.areasOn,
            favourites: favourites.favourites.map((f) => f.navId),
            scope: look.menuScope,
            bookHidden,
            locked,
          })
        : [],
    [open, menu.layout, target, edits.areasOn, favourites.favourites, look.menuScope, bookHidden, locked],
  );

  const groupName = (group: string | null): string => {
    if (group === null) return t('nav.customise.top');
    const key = menuContainerLabelKey(group);
    return key === null ? group : t(key);
  };
  const metaOf = (c: MenuAddCandidate): string => {
    if (forFavourites) return ADDABLE_OFF_RAIL.includes(c.navId) ? t('nav.customise.addMeta.noRow') : groupName(c.group);
    if (c.kind === 'hidden') return t('nav.customise.addMeta.hidden');
    if (c.kind === 'area' && c.area !== undefined) return t('nav.customise.addMeta.area', { area: edits.areaName(c.area) });
    if (c.kind === 'favourite') return t('nav.customise.addMeta.favourite');
    return groupName(c.group);
  };
  const options: ComboboxOption[] = candidates.map((c) => ({
    id: c.navId,
    label: edits.nameOf(c.navId),
    meta: metaOf(c),
    disabled: c.kind === 'area' && !edits.canManage,
  }));

  const close = (): void => {
    setOpen(false);
    triggerRef.current?.focus();
  };

  // The card floats BELOW its row, over the page (the rail clips and is narrower than a page's note), held to the
  // viewport; a pointer press outside it closes it, as the shared picker's popover does.
  const popRef = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number; maxHeight: number } | null>(null);
  useKeepInView(popRef, open && pos !== null, triggerRef);
  useLayoutEffect(() => {
    if (!open) {
      setPos(null);
      return undefined;
    }
    const compute = (): void => {
      const r = triggerRef.current?.getBoundingClientRect();
      if (r === undefined) return;
      const left = Math.max(8, Math.min(r.left, window.innerWidth - ADD_POP_WIDTH - 8));
      setPos({ left, top: r.bottom + 4, maxHeight: Math.max(200, Math.min(420, window.innerHeight - r.bottom - 12)) });
    };
    compute();
    window.addEventListener('scroll', compute, true);
    window.addEventListener('resize', compute);
    return () => {
      window.removeEventListener('scroll', compute, true);
      window.removeEventListener('resize', compute);
    };
  }, [open]);
  useEffect(() => {
    if (!open) return undefined;
    const onDown = (event: globalThis.PointerEvent): void => {
      const target = event.target as Node;
      if (triggerRef.current?.contains(target) === true || popRef.current?.contains(target) === true) return;
      setOpen(false);
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [open]);
  const popStyle: CSSProperties = {
    position: 'fixed',
    zIndex: 'var(--t-z-listbox)',
    width: ADD_POP_WIDTH,
    left: pos?.left ?? 0,
    top: pos?.top ?? 0,
    ['--picker-max-h' as string]: `${pos?.maxHeight ?? 420}px`,
  };

  return (
    <li className="rail-edit-add" data-add-for={target}>
      <button
        ref={triggerRef}
        type="button"
        className="rail-edit-add-btn"
        aria-expanded={open}
        aria-haspopup="listbox"
        onClick={() => setOpen((v) => !v)}
      >
        <AddGlyph size={16} />
        <span>{t(forFavourites ? 'nav.customise.addFavourite' : 'nav.customise.addPage')}</span>
      </button>
      {open &&
        typeof document !== 'undefined' &&
        createPortal(
          <div ref={popRef} className="picker-pop rail-edit-add-pop" data-add-for={target} style={popStyle}>
            <SearchGlyph size={16} className="rail-edit-add-glyph" aria-hidden="true" />
            <Combobox
              inline
              autoFocus
              ariaLabel={t('nav.customise.addSearch')}
              placeholder={t('nav.customise.addSearch')}
              noMatchLabel={t('nav.customise.addNone')}
              inputClassName="field rail-edit-add-input"
              options={options}
              value=""
              onChange={(id) => {
                const picked = candidates.find((c) => c.navId === id);
                close();
                if (picked !== undefined) void edits.addPage(picked, target);
              }}
              onDismiss={close}
            />
          </div>,
          document.body,
        )}
    </li>
  );
}

/** A favourite in the panel's editor: drag, or Mehr (up, down, out of the favourites). */
function FavouriteRow({
  favourite,
  first,
  last,
  onMove,
  onUnpin,
}: {
  favourite: NavFavourite;
  first: boolean;
  last: boolean;
  onMove: (direction: 'up' | 'down') => void;
  onUnpin: () => void;
}) {
  const t = useT();
  const surface = surfaceByNavId(favourite.navId);
  const name = favourite.alias ?? (surface === undefined ? favourite.navId : t(surface.labelKey));
  const { listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({ id: favourite.navId });
  const items: OverflowMenuItem[] = [
    { key: 'up', label: t('nav.customise.moveUp'), onSelect: () => onMove('up'), disabled: first },
    { key: 'down', label: t('nav.customise.moveDown'), onSelect: () => onMove('down'), disabled: last },
    { key: 'unpin', label: t('nav.customise.unpin'), onSelect: onUnpin },
  ];
  return (
    <li
      ref={setNodeRef}
      style={{ transform: CSS.Transform.toString(transform), transition: prefersReducedMotion() ? undefined : transition }}
      className={isDragging ? 'rail-edit-item rail-edit-item--dragging' : 'rail-edit-item'}
      data-edit-key={`fav:${favourite.navId}`}
    >
      <div className="rail-edit-row">
        <span ref={setActivatorNodeRef} className="rail-edit-grip" aria-hidden="true" {...listeners}>
          <NavIcon name="grip" />
        </span>
        <span className="rail-edit-checkwrap" aria-hidden="true">
          {surface?.icon !== undefined && <NavIcon name={surface.icon} size={16} />}
        </span>
        <span className="rail-label rail-edit-label">{name}</span>
        <OverflowMenu label={t('nav.customise.moreFavourite', { name })} items={items} quiet className="rail-edit-more" />
      </div>
    </li>
  );
}

// --- The editor list (both doors) ----------------------------------------------------------------------

/**
 * The editor's lists: Favoriten with its pins and "Favorit hinzufügen" under them (in the rail the favourites lane
 * steps aside while the editor is open, so the block shows once), the top block, then every headed group with its rows, the rows of a switched-off
 * area dimmed with their switch, and "Seite hinzufügen" at each group's end. Every group starts open, so every
 * page of the book shows at once (D260 story 10.2).
 */
export function MenuEditList({ place }: { place: 'rail' | 'panel' }) {
  const t = useT();
  const { menu, favourites, look, bookHidden, locked } = useRail();
  const { layout } = menu;
  const edits = useMenuEdits();
  const { nameOf, changeLayout } = edits;
  const [announcement, setAnnouncement] = useState('');
  const [moving, setMoving] = useState<string | null>(null);
  const [closed, setClosed] = useState<ReadonlySet<string>>(new Set());
  const hidden = useMemo(() => new Set(layout.hidden), [layout.hidden]);
  const dimOff = look.editorOffAreas === 'dim';

  /** A row the book leaves out because its area is off (not the Einrichten row, which is not an area). */
  const offAreaOf = (id: string): BookArea | null => (bookHidden.has(id) ? areaOfRow(id) : null);
  // start-1: the editor never offers a page this person cannot open, nor a parent or a group that holds nothing else.
  // They stay stored where they are; every move steps over them.
  const holdsOnlyLocked = (container: string): boolean => {
    const rows = layout.containers[container] ?? [];
    return rows.length > 0 && rows.every(cannotOpen);
  };
  const cannotOpen = (id: string): boolean => (isMenuParent(id) ? holdsOnlyLocked(id) : locked.has(id));
  const listed = (id: string): boolean => !cannotOpen(id) && (!bookHidden.has(id) || (dimOff && offAreaOf(id) !== null));

  /** A container's name: the top block, a headed group or a parent (containers are never pages). */
  const containerName = (id: string): string => {
    if (id === TOP_CONTAINER) return t('nav.customise.top');
    const labelKey = menuContainerLabelKey(id);
    return labelKey === null ? id : t(labelKey);
  };

  const apply = (next: (current: MenuLayout) => MenuLayout, message: string): void => {
    changeLayout(next);
    setAnnouncement(message);
  };

  const toggleOpen = (id: string): void =>
    setClosed((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const rowFor = (id: string, kind: RowProps['kind'], list: readonly string[], index: number, parentHidden: boolean): ReactNode => {
    const area = kind === 'group' ? null : offAreaOf(id);
    const expandable = kind !== 'leaf' && area === null;
    // D257: a row of an area the book switched off is not the person's to show; D260 lists it dimmed with its switch.
    const childIds = expandable ? (layout.containers[navIdOfKey(id)] ?? []).filter(listed) : [];
    const isOpen = !closed.has(id);
    // The first dimmed row of a run names its area, muted at the row's end, unless the row already reads as the area
    // ("Pipeline", "Personal"); the rest of the run stays quiet.
    const firstOfRun =
      area !== null && (index === 0 || offAreaOf(list[index - 1]!) !== area) && edits.areaName(area) !== nameOf(id);
    const offSwitch =
      area === null ? undefined : (
        <>
          {firstOfRun && <span className="rail-edit-area-name">{edits.areaName(area)}</span>}
          <AreaSwitch
            area={area}
            on={false}
            label={t('nav.customise.areaOn', { area: edits.areaName(area) })}
            locked={!edits.canManage}
            hint
            onSwitch={(on) => void edits.switchArea(area, on)}
          />
        </>
      );
    return (
      <EditorRow
        key={id}
        rowKey={id}
        kind={kind}
        hidden={hidden.has(id)}
        inheritedHidden={parentHidden}
        first={index === 0}
        last={index === list.length - 1}
        expanded={expandable ? isOpen : undefined}
        onToggleExpanded={expandable ? () => toggleOpen(id) : undefined}
        onMove={(direction) =>
          apply(
            (current) => moveMenuRow(current, id, direction, kind === 'group' ? holdsOnlyLocked : (row) => !listed(row)),
            t(direction === 'up' ? 'nav.customise.announce.movedUp' : 'nav.customise.announce.movedDown', { name: nameOf(id) }),
          )
        }
        onHide={(hide) =>
          apply(
            (current) => setMenuRowHidden(current, id, hide),
            t(hide ? 'nav.customise.announce.hidden' : 'nav.customise.announce.shown', { name: nameOf(id) }),
          )
        }
        moveTargets={kind === 'group' ? [] : menuMoveTargets(layout, id).filter((target) => !holdsOnlyLocked(target))}
        moving={moving === id}
        onStartMove={() => setMoving(id)}
        onCancelMove={() => setMoving(null)}
        onMoveTo={(target) => {
          setMoving(null);
          apply(
            (current) => moveMenuRowTo(current, id, target),
            t('nav.customise.announce.movedTo', { name: nameOf(id), target: containerName(target) }),
          );
        }}
        favourite={
          kind === 'leaf' && surfaceByNavId(id) !== undefined
            ? { pinned: favourites.isFavourite(id), onToggle: () => edits.toggleFavourite(id) }
            : undefined
        }
        offArea={offSwitch}
      >
        {expandable && isOpen && (
          <SortableList
            ids={childIds}
            className="rail-edit-list rail-edit-list--nested"
            onReorder={(dragged, over) =>
              apply((current) => reorderMenuRow(current, dragged, over), t('nav.customise.announce.moved', { name: nameOf(dragged) }))
            }
          >
            {childIds.length === 0 && kind !== 'group' ? (
              <li className="rail-edit-empty">{t('nav.customise.empty')}</li>
            ) : (
              childIds.map((child, i) =>
                rowFor(child, isMenuParent(child) ? 'parent' : 'leaf', childIds, i, parentHidden || hidden.has(id)),
              )
            )}
            {kind === 'group' && <AddRow target={navIdOfKey(id)} edits={edits} />}
          </SortableList>
        )}
      </EditorRow>
    );
  };

  const topIds = (layout.containers[TOP_CONTAINER] ?? []).filter((c) => !bookHidden.has(c) && !cannotOpen(c));
  // A headed group's row key (THE ROW KEY, nav.ts): three groups share their navId with a page.
  const groupKeys = layout.groups.filter((g) => !holdsOnlyLocked(g)).map(groupKey);
  const pins = favourites.favourites.filter((f) => !locked.has(f.navId));

  return (
    <div className="rail-edit-lists" data-place={place}>
      <p className="rail-edit-heading">{t('nav.favourites.label')}</p>
      <SortableList
        ids={pins.map((f) => f.navId)}
        className="rail-edit-list rail-edit-list--favourites"
        onReorder={(dragged, over) => {
          edits.changeFavourites(
            (list) => {
              const from = list.findIndex((f) => f.navId === dragged);
              const to = list.findIndex((f) => f.navId === over);
              if (from < 0 || to < 0) return list;
              const next = [...list];
              const [moved] = next.splice(from, 1);
              next.splice(to, 0, moved);
              return next;
            },
          );
          setAnnouncement(t('nav.customise.announce.moved', { name: nameOf(dragged) }));
        }}
      >
        {pins.map((f, i) => (
            <FavouriteRow
              key={f.navId}
              favourite={f}
              first={i === 0}
              last={i === pins.length - 1}
              onUnpin={() => edits.toggleFavourite(f.navId)}
              onMove={(direction) => {
                edits.changeFavourites(
                  (list) => {
                    const from = list.findIndex((p) => p.navId === f.navId);
                    const to = list.findIndex((p) => p.navId === pins[direction === 'up' ? i - 1 : i + 1]?.navId);
                    if (from < 0 || to < 0) return list;
                    const next = [...list];
                    [next[from], next[to]] = [next[to], next[from]];
                    return next;
                  },
                );
                setAnnouncement(t(direction === 'up' ? 'nav.customise.announce.movedUp' : 'nav.customise.announce.movedDown', { name: nameOf(f.navId) }));
              }}
            />
          ))}
        <AddRow target="favourites" edits={edits} />
      </SortableList>

      {/* The top block has no caption (judge round 1 M5): its rows read as the menu's own top rows, and
          "Ohne Gruppe" names it only where it is a place to move to (Verschieben nach). */}
      <SortableList
        ids={topIds}
        className="rail-edit-list"
        onReorder={(dragged, over) =>
          apply((current) => reorderMenuRow(current, dragged, over), t('nav.customise.announce.moved', { name: nameOf(dragged) }))
        }
      >
        {topIds.map((id, i) => rowFor(id, 'leaf', topIds, i, false))}
      </SortableList>

      <SortableList
        ids={groupKeys}
        className="rail-edit-list rail-edit-list--groups"
        onReorder={(dragged, over) =>
          apply((current) => reorderMenuRow(current, dragged, over), t('nav.customise.announce.moved', { name: nameOf(dragged) }))
        }
      >
        {groupKeys.map((key, i) => rowFor(key, 'group', groupKeys, i, false))}
      </SortableList>

      <p className="visually-hidden" aria-live="polite">
        {announcement}
      </p>
    </div>
  );
}

/** Zurücksetzen as a quiet icon. The menu then stands as shipped, with nothing left to reset: the same icon takes the reset back. */
export function MenuReset({ edits, isCustom, className }: { edits: ReturnType<typeof useMenuEdits>; isCustom: boolean; className: string }) {
  const t = useT();
  const { unreset } = edits;
  if (!isCustom && unreset !== null) return <IconButton icon="undo" name={t('nav.customise.undo')} context="" small className={className} onClick={unreset} />;
  return <IconButton icon="reset" name={t('nav.customise.reset')} context="" small className={className} disabled={!isCustom} onClick={edits.reset} />;
}

/** The editor itself, mounted in the Menü section while "Menü anpassen" is open. */
export function MenuCustomiser() {
  const t = useT();
  const { menu, setCustomising } = useRail();
  const { isCustom, error } = menu;
  const edits = useMenuEdits();
  const rootRef = useRef<HTMLElement | null>(null);

  const close = (): void => {
    setCustomising(false);
  };

  // Move focus into the editor when it opens, so a keyboard user lands where the work is.
  useEffect(() => {
    rootRef.current?.querySelector<HTMLElement>('.rail-edit-done')?.focus();
  }, []);

  return (
    <section
      className="rail-edit"
      ref={rootRef}
      aria-label={t('nav.customise.title')}
      onKeyDown={(event) => {
        // A move picker or a page search open in the editor takes Escape first.
        const inner = rootRef.current?.querySelector('.rail-edit-move') ?? document.querySelector('.rail-edit-add-pop');
        if (event.key === 'Escape' && !event.defaultPrevented && inner === null) {
          event.preventDefault();
          close();
        }
      }}
    >
      {/* D260: the editor's own head takes the rail head's place while it is open (global.css hides the Studio
          title and the search): its name, Zurücksetzen as a quiet icon with its word on hover, and Fertig outlined. */}
      <div className="rail-edit-head">
        <h2 className="rail-edit-title">
          {t('nav.customise.edit')}
        </h2>
        <TooltipPortalContext.Provider value={true}>
          <MenuReset edits={edits} isCustom={isCustom} className="rail-icon-btn rail-edit-reset" />
        </TooltipPortalContext.Provider>
        <button type="button" className="btn btn--secondary btn--sm rail-edit-done" onClick={close}>
          {t('nav.customise.done')}
        </button>
      </div>
      {error !== null && (
        <p className="rail-save-note" role="status">
          {t('nav.customise.saveFailed')}
        </p>
      )}
      <MenuEditList place="rail" />
    </section>
  );
}

/**
 * The undo toast of the menu editor (D260): what the last change did, with Rückgängig, for eight seconds. `host`
 * says where it is mounted: the rail's Menü section always, a panel while one is open; the panel wins, so one
 * toast shows.
 */
export function MenuUndoToast({ host }: { host: 'rail' | 'panel' }) {
  const t = useT();
  const { toast, panels } = useMenuToast();
  useEffect(() => {
    if (toast === null) return;
    const id = toast.id;
    const timer = window.setTimeout(() => clearMenuToast(id), MENU_TOAST_MS);
    return () => window.clearTimeout(timer);
  }, [toast]);
  if (toast === null || (host === 'rail' && panels > 0) || typeof document === 'undefined') return null;
  return createPortal(
    <div className="rail-undo-toast" role="status" data-host={host}>
      <span>{toast.text}</span>
      {toast.undo !== null && (
        <button
          type="button"
          className="btn btn--secondary btn--sm"
          onClick={() => {
            const undo = toast.undo;
            clearMenuToast();
            undo?.();
          }}
        >
          {t('nav.customise.undo')}
        </button>
      )}
    </div>,
    document.body,
  );
}
