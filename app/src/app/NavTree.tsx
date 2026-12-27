/**
 * The rail's Menü section: its header and the tree under it (D118 A1, D178 points 6, 16 and 17).
 *
 * WHAT THIS REPLACES. The rail used to be a flat run of grouped `NavLink`s: 71 destinations, every
 * one always rendered, and the middle band scrolled heavily. That violated the DESIGN.md law that
 * the rail never scrolls. This turns the same model into a WAI-ARIA treeview: headed groups and
 * nested parents collapse, everything collapsible defaults to collapsed, and a fresh workspace shows
 * roughly fifteen rows that fit without a scrollbar.
 *
 * WHAT IT RENDERS SINCE D178. The PERSONAL tree (`useRail().rail`): the canonical taxonomy of `nav.ts`
 * in the person's own order, hidden rows left out. Which leaf lights is not decided here: the rail's one
 * model (`resolveRailActive`) names the ONE element that carries `aria-current`, so a pinned page no
 * longer lights its favourite AND its menu row. The headers follow `nav.group_header_style`: by default
 * (D201) 14px/500 with a group icon and the rows flush below, each with its own icon, or 14px/600 at the
 * icon column with no group icon, or the K-23 12px label. Every leaf carries its surface's icon (D201).
 *
 * THE ACCESSIBILITY CONTRACT (the a11y-critical core; verified with jest-axe in both themes):
 *   - `role="tree"` on the container, one accessible name.
 *   - `role="treeitem"` on every node: group headers and parents (with `aria-expanded`), and leaves
 *     (with `aria-current="page"` and `aria-selected` on the lit one).
 *   - `role="group"` on each expanded child list, linked to its owning treeitem via `aria-owns`, so
 *     the parent/child relationship survives even though the group is a DOM sibling of its header
 *     (a sibling, not a child, so a click on a child never bubbles into the header's toggle, and the
 *     header's accessible name never absorbs its descendants).
 *   - ROVING TABINDEX: exactly one treeitem is in the tab order (`tabindex=0`, the lit leaf or the
 *     first row); the rest are `tabindex=-1` and reached with the arrow keys. One Tab stop, per APG.
 *   - KEYBOARD: Up/Down move between visible rows; Right expands a collapsed node or steps into the
 *     first child; Left collapses an expanded node or steps out to the parent; Home/End jump to the
 *     first/last visible row; Enter and Space activate a leaf or toggle a node.
 *   - MOTION: the chevron rotation and the group's height (D201: `grid-template-rows` 0fr to 1fr over
 *     `--t-motion-reveal`, the closed list mounted and `inert`) are CSS only, inside the 120-200ms
 *     budget, and reduced motion or `data-motion="off"` makes them instant (see global.css).
 *
 * A leaf is a REAL LINK (F-05, friction ledger Phase 2): an `<a href>` that carries the `treeitem`
 * role, the roving tabindex and `aria-current`, so middle-click, Cmd/Ctrl-click, "copy link" and
 * "open in new tab" all work the way a browser link does. The A3 pin star rides inside the anchor as an
 * ARIA button on a span (a real button may neither be an anchor's child nor a direct child of the tree).
 */
import { Fragment, useId, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';

import { useT } from '../i18n';
import { IconButton } from '../components/IconButton';
import { OverflowMenu } from '../components/OverflowMenu';
import { Tooltip, TooltipPortalContext } from '../components/Tooltip';
import {
  areaNavIdOf,
  areaPath,
  GROUP_ICON,
  groupKey,
  isMenuParent,
  isNavParent,
  surfaceByNavId,
  type NavGroup,
  type NavIconName,
  type NavItem,
  type NavParent,
} from './nav';
import { NavIcon } from './nav-icons';
import { useRail, useRailOptional } from './nav-prefs';
import { LockMark } from './LockMark';
import { AgentBadge, AttentionBadge, SlotBoundary, attentionBadgeName, useGroupCount, useRouteCount, type AttentionBadgeState } from './chrome';
import { useKeyboardOptional } from './keyboard';
import { MenuCustomiser, MenuUndoToast } from './MenuCustomiser';

/** One row in the flattened list of VISIBLE nodes, the model the keyboard math walks. `key` is unique
 *  (a headed group is `group:<navId>`, because three groups share their navId with a page inside them);
 *  `navId` is what the expand state and the routes are keyed by. */
interface VisibleRow {
  key: string;
  navId: string;
  level: number;
  expandable: boolean;
  expanded: boolean;
  path: string | null;
}

/**
 * A section header of the rail, "Favoriten" or "Menü" (D178): a disclosure button that folds the
 * section. It reads one step quieter than a group header (judge round 1 M1, the owner's picker): the
 * chevron in the icon column, the label at the text column in the 12px label type (dim under the 14px
 * group styles, full ink under the 12px group label), so "Favoriten" and "Menü" never pass for groups.
 * `location` marks the folded header that holds the open page (`aria-current="location"`, accent ink).
 * `trailing` is an optional control beside it (the Menü's "Menü anpassen"); it is a sibling of the
 * button, never inside it, so the header never nests one control in another.
 */
export function RailSectionHeader({
  label,
  folded,
  onToggle,
  controlsId,
  location = false,
  trailing,
}: {
  label: string;
  folded: boolean;
  onToggle: () => void;
  controlsId: string;
  location?: boolean;
  trailing?: ReactNode;
}) {
  return (
    <div className="rail-section-head" data-trailing={trailing === undefined ? undefined : ''}>
      <button
        type="button"
        className="rail-section-toggle"
        aria-expanded={!folded}
        aria-controls={folded ? undefined : controlsId}
        aria-current={location ? 'location' : undefined}
        onClick={onToggle}
      >
        <span className="rail-section-chevron" aria-hidden="true">
          <NavIcon name="chevron" size={16} className="rail-chevron" />
        </span>
        <span className="rail-section-label">{label}</span>
      </button>
      {trailing}
    </div>
  );
}

/** "Menü anpassen": the pencil that opens the editor. Shown always in the drawer and on touch, on
 *  hover and keyboard focus at the desktop rail (judge round 1 M5). */
function CustomiseButton({
  className,
  icon = 'edit',
  onOpen,
}: {
  className: string;
  icon?: 'edit' | 'customize';
  onOpen?: () => void;
}) {
  const t = useT();
  const { setCustomising } = useRail();
  return (
    <TooltipPortalContext.Provider value={true}>
      <IconButton
        icon={icon}
        context={t('nav.customise.open')}
        small
        className={className}
        onClick={() => {
          onOpen?.();
          setCustomising(true);
        }}
      />
    </TooltipPortalContext.Provider>
  );
}

/**
 * D216 M1: "Menü anpassen" in the two-line footer (`nav.footer_layout = stacked`). The company name has its own
 * line there, so the sliders glyph always fits the icon row; it hides only while the editor is open (the editor
 * carries Fertig) or while the Menü header carries the pencil (one act, one place). `onOpen` lets the collapsed
 * strip expand the menu first, so the editor has a place to show.
 */
export function MenuCustomiseFooterEntry({ onOpen }: { onOpen?: () => void }) {
  const rail = useRailOptional();
  if (rail === null || rail.customising || rail.menuHeader) return null;
  return <CustomiseButton className="rail-icon-btn rail-customise-entry" icon="customize" onOpen={onOpen} />;
}

/**
 * The way into "Menü anpassen" when the Menü has no header (no favourites yet, judge round 1 M3): the
 * same pencil, in the rail's footer row, always visible. Renders nothing while the header carries it.
 * D210: with the section headings off (the default) the pencil stays out of the footer too: "Menü
 * anpassen" is an entry of the status dot's menu, and a sixth footer icon cut the company name short.
 */
export function MenuCustomiseEntry() {
  const rail = useRailOptional();
  // D222: only with both titles shown (`nav.section_headers = shown`); by default «Menü anpassen» sits in the head's view menu.
  if (rail === null || rail.menuHeader || rail.customising || !rail.look.menuHeader) return null;
  return <CustomiseButton className="rail-icon-btn rail-customise-entry" />;
}

/**
 * D260 point 5 (M1): "Menü bearbeiten", the pencil in the menu head beside "Menü einstellen" (`nav.edit_entry =
 * pencil`, the default; `view_menu` leaves only the view menu's entry). It opens the editor in place of the tree and
 * stays in the head while it is open (pressed), so a second click closes it; no menu change can hide it.
 */
export function MenuEditHeadButton() {
  const t = useT();
  const rail = useRailOptional();
  if (rail === null || rail.look.editEntry !== 'pencil') return null;
  return (
    <IconButton
      icon="edit"
      name={t('nav.customise.edit')}
      context=""
      small
      className="rail-icon-btn rail-edit-entry"
      aria-pressed={rail.customising}
      onClick={() => rail.setCustomising(!rail.customising)}
    />
  );
}

/**
 * The Menü section: its header (with "Menü anpassen") while there are favourites above it, and, unless
 * folded, the tree, or the editor while "Menü anpassen" is open. Without favourites the menu stands
 * alone and needs no title: the header (and its row of height) is left out.
 */
export function MenuSection({ onNavigate }: { onNavigate?: () => void }) {
  const t = useT();
  const { sections, toggleSection, customising, menuHeader, location } = useRail();
  const bodyId = useId();
  const folded = sections.menu && !customising;
  return (
    <div className="rail-section rail-section--menu">
      {/* D260: while the menu is edited the editor's own head names it, so the section header steps aside. */}
      {menuHeader && !customising && (
        <RailSectionHeader
          label={t('nav.sections.menu')}
          folded={folded}
          onToggle={() => toggleSection('menu')}
          controlsId={bodyId}
          location={location === 'menu'}
          trailing={<CustomiseButton className="rail-section-action" />}
        />
      )}
      {!folded && (
        <div id={bodyId}>{customising ? <MenuCustomiser /> : <NavTree onNavigate={onNavigate} />}</div>
      )}
      {/* D260: the menu editor's undo toast, outliving "Fertig" (a panel on "Menü und Bereiche" hosts it instead). */}
      <MenuUndoToast host="rail" />
    </div>
  );
}

export function NavTree({ onNavigate }: { onNavigate?: () => void }) {
  const t = useT();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  // D201: the node whose overview page is open; its header carries the mark.
  const openArea = areaNavIdOf(pathname);
  const treeRef = useRef<HTMLDivElement | null>(null);
  const { rail, active, expansion, favourites, look, sections, locked, showLocked } = useRail();
  const favouriteListOpen = favouriteCountOnlyInList(look, sections);
  const { isExpanded, toggle } = expansion;
  const { isFavourite, toggleFavourite } = favourites;
  // "Suche" opens the command palette OVER the current surface instead of routing to the full-screen
  // /search page (owner request). Read optionally: the unit tests mount the tree without the shell.
  const keyboard = useKeyboardOptional();
  const headerStyle = look.groupHeaderStyle;

  // The accordion set (D135): the top-level headed groups of the personal tree, an accordion only under
  // `nav.group_open = one` (D211). Under `many`, the default, opening a group never closes another.
  const accordion = look.groupOpen === 'one';
  const topLevelGroupIds = useMemo(() => rail.filter((g) => g.labelKey !== null).map((g) => g.navId), [rail]);
  const accordionSetFor = (navId: string): readonly string[] | undefined =>
    accordion && topLevelGroupIds.includes(navId) ? topLevelGroupIds : undefined;

  /**
   * A header row's activation (D201, menu pick A; it replaced D135's "land on the first child"): it opens
   * the node's overview page AND expands the node. On its own open overview it is the pure toggle, so a
   * second click folds the group without leaving the page.
   */
  const activateHeader = (navId: string, expanded: boolean): void => {
    const accordionSet = accordionSetFor(navId);
    if (openArea === navId) {
      toggle(navId, accordionSet);
      return;
    }
    navigate(areaPath(navId));
    onNavigate?.();
    if (!expanded) toggle(navId, accordionSet);
  };

  // The visible rows, top to bottom, respecting the current expand state.
  const visible = useMemo<VisibleRow[]>(() => {
    const rows: VisibleRow[] = [];
    const pushParent = (node: NavParent, level: number): void => {
      const open = isExpanded(node.navId);
      rows.push({ key: node.navId, navId: node.navId, level, expandable: true, expanded: open, path: null });
      if (!open) return;
      for (const child of node.children) {
        rows.push({ key: child.navId, navId: child.navId, level: level + 1, expandable: false, expanded: false, path: child.path });
      }
    };
    for (const group of rail) {
      if (group.labelKey === null) {
        for (const node of group.items) {
          if (isNavParent(node)) pushParent(node, 1);
          else rows.push({ key: node.navId, navId: node.navId, level: 1, expandable: false, expanded: false, path: node.path });
        }
        continue;
      }
      const groupExpanded = isExpanded(group.navId);
      rows.push({ key: groupKey(group.navId), navId: group.navId, level: 1, expandable: true, expanded: groupExpanded, path: null });
      if (!groupExpanded) continue;
      for (const node of group.items) {
        if (isNavParent(node)) pushParent(node, 2);
        else rows.push({ key: node.navId, navId: node.navId, level: 2, expandable: false, expanded: false, path: node.path });
      }
    }
    return rows;
  }, [rail, isExpanded]);

  // The rows on screen (a closed group's rows stay mounted for the height animation, D201, but are not).
  const onScreenKeys = useMemo(() => new Set(visible.map((r) => r.key)), [visible]);

  // EXACTLY ONE aria-current (judge round 1 M4): when the lit leaf sits inside a group or parent the
  // person closed, the collapsed row on screen that holds it carries aria-current="location" and the
  // accent ink, so the open page always has one mark in the rail.
  const locationKey = useMemo<string | null>(() => {
    if (active.treeNavId === null || visible.some((r) => r.key === active.treeNavId)) return null;
    return visible.find((r) => r.expandable && !r.expanded && active.expand.has(r.navId))?.key ?? null;
  }, [active, visible]);

  // The roving tab stop: the user's last focus, else the lit leaf (or the row standing in for it), else
  // the first row; always a row on screen, so collapsing a subtree can never leave the single Tab stop
  // pointing at a hidden node.
  const [focusedNavId, setFocusedNavId] = useState<string | null>(null);
  const effectiveFocus = useMemo<string | null>(() => {
    const onScreen = (key: string | null): boolean => key !== null && visible.some((r) => r.key === key);
    if (onScreen(focusedNavId)) return focusedNavId;
    if (onScreen(active.treeNavId)) return active.treeNavId;
    if (onScreen(locationKey)) return locationKey;
    // D201: on an overview page, its header holds the tab stop.
    const areaRow = openArea === null ? undefined : visible.find((r) => r.expandable && r.navId === openArea);
    if (areaRow !== undefined) return areaRow.key;
    return visible[0]?.key ?? null;
  }, [focusedNavId, active.treeNavId, locationKey, visible, openArea]);

  const tabIndexFor = (key: string): 0 | -1 => (key === effectiveFocus ? 0 : -1);

  const focusRow = (key: string): void => {
    const el = treeRef.current?.querySelector<HTMLElement>(`[data-tree-key="${key}"]`);
    if (el !== null && el !== undefined) {
      el.focus();
      setFocusedNavId(key);
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const target = (event.target as HTMLElement).closest<HTMLElement>('[data-tree-key]');
    if (target === null) return;
    // Only the treeitem row itself drives tree keys: a key on the pin star is the star's business.
    if (event.target !== target) return;
    const key = target.dataset.treeKey;
    if (key === undefined) return;
    const index = visible.findIndex((r) => r.key === key);
    if (index === -1) return;
    const row = visible[index];

    switch (event.key) {
      case 'ArrowDown': {
        event.preventDefault();
        const next = visible[index + 1];
        if (next !== undefined) focusRow(next.key);
        break;
      }
      case 'ArrowUp': {
        event.preventDefault();
        const prev = visible[index - 1];
        if (prev !== undefined) focusRow(prev.key);
        break;
      }
      case 'Home': {
        event.preventDefault();
        if (visible[0] !== undefined) focusRow(visible[0].key);
        break;
      }
      case 'End': {
        event.preventDefault();
        if (visible.length > 0) focusRow(visible[visible.length - 1].key);
        break;
      }
      case 'ArrowRight': {
        event.preventDefault();
        if (row.expandable && !row.expanded) {
          toggle(row.navId, accordionSetFor(row.navId));
        } else if (row.expandable && row.expanded) {
          const child = visible[index + 1];
          if (child !== undefined && child.level > row.level) focusRow(child.key);
        }
        break;
      }
      case 'ArrowLeft': {
        event.preventDefault();
        if (row.expandable && row.expanded) {
          toggle(row.navId);
        } else {
          for (let i = index - 1; i >= 0; i -= 1) {
            if (visible[i].level < row.level) {
              focusRow(visible[i].key);
              break;
            }
          }
        }
        break;
      }
      case 'Enter': {
        event.preventDefault();
        if (row.expandable) {
          // D201: Enter on a header opens its overview and expands it, like a pointer click.
          activateHeader(row.navId, row.expanded);
        } else if (row.path !== null) {
          navigate(row.path);
          onNavigate?.();
        }
        break;
      }
      case ' ':
      case 'Spacebar': {
        event.preventDefault();
        if (row.expandable) {
          toggle(row.navId, accordionSetFor(row.navId));
        } else if (row.path !== null) {
          navigate(row.path);
          onNavigate?.();
        }
        break;
      }
      default:
        break;
    }
  };

  /** A destination row: the `treeitem` itself, a REAL `<a href>` (F-05), holding the pin star as an
   *  ARIA button on a span. It carries `aria-current` only when the rail's one model names it; under
   *  `both_soft` the menu copy of a pinned page is drawn in accent ink without the fill and without
   *  `aria-current` (`data-soft-current`). The pin star shows on hover and focus only, filled when the
   *  page is pinned, so a pinned page draws no second accent in the menu. */
  const renderLeaf = (item: NavItem, level: number, nested: boolean): ReactNode => {
    // A leaf inside a closed (mounted, inert) group never carries the mark: the collapsed row that holds
    // it does (`locationKey`), so the rail keeps exactly one `aria-current`.
    const onScreen = onScreenKeys.has(item.navId);
    const lit = onScreen && item.navId === active.treeNavId;
    const soft = onScreen && item.navId === active.treeSoftNavId;
    const pinned = isFavourite(item.navId);
    const label = t(item.labelKey);
    const labelId = `nav-leaf-${item.navId}`;
    return (
      <a
        key={item.navId}
        role="treeitem"
        href={item.path}
        aria-level={level}
        aria-current={lit ? 'page' : undefined}
        aria-selected={lit}
        aria-labelledby={labelId}
        aria-description={showLocked && locked.has(item.navId) ? t('states.permission.title') : undefined}
        tabIndex={tabIndexFor(item.navId)}
        data-tree-navid={item.navId}
        data-tree-key={item.navId}
        data-soft-current={soft ? '' : undefined}
        className={nested ? 'rail-leaf rail-link rail-link--nested' : 'rail-leaf rail-link'}
        onClick={(event) => {
          if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
          event.preventDefault();
          if (item.path === '/search' && keyboard !== null) {
            keyboard.openPalette();
            onNavigate?.();
            return;
          }
          navigate(item.path);
          onNavigate?.();
        }}
        onFocus={(event) => {
          if (event.target === event.currentTarget) setFocusedNavId(item.navId);
        }}
      >
        {item.icon !== undefined && <NavIcon name={item.icon} className="rail-icon" />}
        <span id={labelId} className="rail-label">
          {label}
        </span>
        {item.path === '/agent' && (
          <SlotBoundary slot="agent-badge">
            <AgentBadge />
          </SlotBoundary>
        )}
        {item.path === '/attention' && (
          <SlotBoundary slot="attention-badge">
            <AttentionBadge />
          </SlotBoundary>
        )}
        {item.path !== '/attention' && item.path !== '/agent' && !(pinned && favouriteListOpen) && <RouteCount path={item.path} />}
        <LockMark navId={item.navId} />
        {look.favouriteHover === 'calm' ? (
          // D261 calm (the 03.12 pick "Ruhig"): one Mehr takes the count's place under the pointer, with "Zu Favoriten"
          // or "Aus Favoriten entfernen". The wrapper keeps its clicks and keys (the menu's portal bubbles through the
          // React tree) from reaching the row's link and the tree's arrow keys.
          <span
            className="rail-leaf-more"
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
            }}
            onKeyDown={(event) => event.stopPropagation()}
          >
            <OverflowMenu
              label={t('nav.favourites.pageMore', { name: label })}
              triggerTabIndex={item.navId === effectiveFocus ? 0 : -1}
              items={[{ key: 'pin', label: t(pinned ? 'nav.favourites.unpinItem' : 'nav.favourites.pinItem'), glyph: <NavIcon name={pinned ? 'starFilled' : 'star'} size={16} />, onSelect: () => toggleFavourite(item.navId) }]}
            />
          </span>
        ) : (
          <span
            role="button"
            className={pinned ? 'rail-pin rail-pin--on' : 'rail-pin'}
            aria-pressed={pinned}
            aria-label={t(pinned ? 'nav.favourites.unpin' : 'nav.favourites.pin', { name: label })}
            tabIndex={item.navId === effectiveFocus ? 0 : -1}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              toggleFavourite(item.navId);
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ' || event.key === 'Spacebar') {
                event.preventDefault();
                event.stopPropagation();
                toggleFavourite(item.navId);
              }
            }}
          >
            <NavIcon name={pinned ? 'starFilled' : 'star'} size={16} className="rail-pin-glyph" />
          </span>
        )}
      </a>
    );
  };

  /** An expandable node (a headed group or a nested parent). A click on the ROW opens its overview page
   *  AND expands it (D201); the chevron keeps the pure toggle. While its overview is open the header
   *  carries `aria-current="page"` and the active pill: the overview has no leaf of its own. A group
   *  header is set in the person's header style; a parent keeps the leaf's type, with its icon. */
  const renderExpandable = (
    node: { navId: string; labelKey: string; icon?: NavIconName },
    level: number,
    variant: 'group' | 'parent',
    children: ReactNode,
  ): ReactNode => {
    const rowKey = variant === 'group' ? groupKey(node.navId) : node.navId;
    const expanded = isExpanded(node.navId);
    const labelId = `nav-label-${node.navId}`;
    const groupId = `nav-group-${node.navId}`;
    const accordionSet = accordionSetFor(node.navId);
    const current = rowKey === locationKey ? 'location' : openArea === node.navId ? 'page' : undefined;
    const icon = variant === 'group' ? (headerStyle === 'icon_14' ? GROUP_ICON[node.navId] : undefined) : node.icon;
    return (
      <Fragment key={node.navId}>
        <div
          role="treeitem"
          aria-level={level}
          aria-expanded={expanded}
          aria-current={current}
          aria-labelledby={labelId}
          aria-owns={expanded ? groupId : undefined}
          tabIndex={tabIndexFor(rowKey)}
          data-tree-navid={node.navId}
          data-tree-key={rowKey}
          className={
            variant === 'group' ? 'rail-treeitem rail-group-row rail-header-row' : 'rail-treeitem rail-parent-row'
          }
          onClick={() => {
            activateHeader(node.navId, expanded);
            setFocusedNavId(rowKey);
          }}
          onFocus={() => setFocusedNavId(rowKey)}
        >
          {icon !== undefined && <NavIcon name={icon} className="rail-icon" />}
          <span id={labelId} className={variant === 'group' ? 'rail-header-label rail-group-label' : 'rail-label'}>
            {t(node.labelKey)}
          </span>
          {/* D222: a folded group shows what waits on its pages (`nav.folded_count`); D260: an open one what waits on
              the pages the person hid in it. */}
          {variant === 'group' && <GroupCount navId={node.navId} expanded={expanded} groupName={t(node.labelKey)} />}
          <NavIcon
            name="chevron"
            size={16}
            className="rail-chevron"
            onClick={(event: MouseEvent<SVGSVGElement>) => {
              event.stopPropagation();
              event.preventDefault();
              toggle(node.navId, accordionSet);
              setFocusedNavId(rowKey);
            }}
          />
        </div>
        {/* D201/D204 Arrive and leave: the child list stays MOUNTED so its height can animate
            (`grid-template-rows` 0fr to 1fr, global.css). While closed it is `inert` (no focus, no
            pointer, out of the accessibility tree) and `aria-hidden` for the engines that do not know
            `inert` yet; the header's `aria-owns` points at it only while it is open. */}
        <div
          className="rail-tree-body"
          data-open={expanded ? '' : undefined}
          inert={!expanded}
          aria-hidden={expanded ? undefined : true}
        >
          <div className="rail-tree-clip">
            <div
              role="group"
              id={groupId}
              aria-labelledby={labelId}
              className={variant === 'group' ? 'rail-tree-group rail-tree-group--group' : 'rail-tree-group rail-tree-group--parent'}
            >
              {children}
            </div>
          </div>
        </div>
      </Fragment>
    );
  };

  const renderParent = (node: NavParent, level: number): ReactNode =>
    renderExpandable(
      { navId: node.navId, labelKey: node.labelKey, icon: node.icon },
      level,
      'parent',
      node.children.map((child) => renderLeaf(child, level + 1, true)),
    );

  const renderGroup = (group: NavGroup): ReactNode => {
    if (group.labelKey === null) {
      return group.items.map((node) => (isNavParent(node) ? renderParent(node, 1) : renderLeaf(node, 1, false)));
    }
    return renderExpandable(
      { navId: group.navId, labelKey: group.labelKey },
      1,
      'group',
      group.items.map((node) => (isNavParent(node) ? renderParent(node, 2) : renderLeaf(node, 2, false))),
    );
  };

  return (
    <div ref={treeRef} role="tree" aria-label={t('nav.label')} className="rail-tree" data-group-cue={look.groupCue} onKeyDown={onKeyDown}>
      {rail.map((group) => (
        <Fragment key={group.navId}>{renderGroup(group)}</Fragment>
      ))}
    </div>
  );
}

/**
 * D276: a menu figure with its words: on hover and focus (the tooltip, one part a line) and as its accessible name.
 * The count itself stays the `.rail-count` element every rail, flyout and phone-bar rule places (a direct child of its
 * row or icon); the hover words wrap only the figure inside it, so the tooltip's wrapper never moves the count.
 */
export function CountFigure({ badge, group = false }: { badge: AttentionBadgeState & { kind: 'count' }; group?: boolean }) {
  const t = useT();
  const words = attentionBadgeName(t, badge) ?? badge.shown;
  const lines = badge.lines ?? [words];
  return (
    <span className={group ? 'rail-count rail-count--group' : 'rail-count'} role="img" aria-label={words} data-count={group ? 'group' : 'page'}>
      <Tooltip
        content={
          <span className="rail-count__words">
            {lines.map((line, i) => (
              <span key={i} className="rail-count__line">
                {i === 0 && lines.length > 1 ? `${line}:` : line}
              </span>
            ))}
          </span>
        }
        placement="bottom"
        align="start"
      >
        <span className="rail-count__figure" tabIndex={-1}>
          {badge.shown}
        </span>
      </Tooltip>
    </span>
  );
}

/** D222: the count of what waits for one page, plain dim figures at the row's end (never a box on the word). */
export function RouteCount({ path }: { path: string }) {
  const badge = useRouteCount(path);
  if (badge.kind !== 'count') return null;
  return <CountFigure badge={badge} />;
}

/**
 * D222: a favourite's count shows once, in the open Favoriten list (not again on its menu row). D276
 * (`nav.favourite_count_twice = on`, the default): it shows on its menu row too, so an opened group adds up. True
 * when the Favoriten list carries a pinned page's count and its menu row does not.
 */
export function favouriteCountOnlyInList(
  look: { sectionHeaders: boolean; favouritesView: string; favouriteCountTwice: boolean },
  sections: { favourites: boolean },
): boolean {
  return look.sectionHeaders && !sections.favourites && look.favouritesView !== 'icons' && !look.favouriteCountTwice;
}

/**
 * D222: what waits on a folded group's pages (the engine's per-page counts of its own paths, added). D260: a page the
 * person hid lends its count to its group, folded or open, so hiding a page never hides what waits on it. A page of
 * a switched-off area does not (the book left it out, and switching the area off said what waited there).
 * D276 (critic S3): the folded figure adds exactly the figures its opened rows show, under every setting. When a
 * pinned page's count stands in Favoriten only (`favouriteCountOnlyInList`), its row shows none, so the group's figure
 * and its words leave it out too (folded «Bank 2», opened «Bankkonten 2», the 4 in Favoriten).
 */
function GroupCount({ navId, expanded, groupName }: { navId: string; expanded: boolean; groupName: string }) {
  const { rail, menu, bookHidden, locked, favourites, look, sections } = useRail();
  const onlyInList = favouriteCountOnlyInList(look, sections);
  const { isFavourite } = favourites;
  const paths = useMemo(() => {
    // start-1: a page the person cannot open lends nothing: she would have no row to find it on.
    const counted = (id: string): boolean => !locked.has(id) && !(onlyInList && isFavourite(id));
    const group = rail.find((g) => g.navId === navId);
    const leaves = group === undefined ? [] : group.items.flatMap((n) => (isNavParent(n) ? n.children : [n]));
    const shownSet = new Set(leaves.map((n) => n.path));
    const shown = leaves.filter((n) => counted(n.navId)).map((n) => n.path);
    const rows = (menu.layout.containers[navId] ?? []).filter((row) => !bookHidden.has(row));
    const lent = rows
      .flatMap((row) => (isMenuParent(row) ? (menu.layout.containers[row] ?? []).filter((id) => !bookHidden.has(id)) : [row]))
      .filter(counted)
      .flatMap((id) => surfaceByNavId(id)?.path ?? [])
      .filter((path) => !shownSet.has(path));
    return expanded ? lent : [...shown, ...lent];
  }, [rail, navId, menu.layout, bookHidden, locked, expanded, onlyInList, isFavourite]);
  const badge = useGroupCount(paths, groupName);
  if (badge.kind !== 'count') return null;
  return <CountFigure badge={badge} group />;
}
