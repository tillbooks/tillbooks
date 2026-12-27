/**
 * The rail's collapsed ICON strip and its flyouts (D118, modernisation phase 1, A4; D178).
 *
 * When the resizable rail is collapsed to 56px (dragged below the minimum, or via the collapse
 * affordance), the full tree is replaced by this: the person's favourites first (D178, US-G16.15), then
 * one icon per top-level entry of the PERSONAL menu (hidden entries left out), and a flyout that opens
 * on hover OR on keyboard focus to reveal that entry's label and destinations. It is a SEPARATE
 * rendering from `NavTree` (a different mode, not a restyle), reading the same rail model, so the icon
 * strip and the tree can never disagree about what exists, where it sits, or which row is lit.
 *
 * THE KINDS OF ENTRY:
 *   - A favourite, or a single destination of the top block, is a `link` icon. Its button navigates on
 *     click; its flyout is a label, a tooltip for the icon.
 *   - A headed group is a `group` icon. Its button opens a flyout listing the group's destinations
 *     (nested parents dissolved into their children in place), led by the group's overview page
 *     (D201, "Bereichsübersicht"). Clicking a row navigates.
 *
 * THE ACCESSIBILITY CONTRACT. The flyout is a disclosure, never a modal: a positioned `div` with
 * `role="group"` and an accessible name (the entry label). Every trigger is a real `<button>` with its
 * own name. Escape closes the flyout and returns focus to the trigger. ONE element carries
 * `aria-current="page"`, chosen by the same `nav.active_rule` as the expanded rail; a group whose page
 * is open is marked by its pill, never by colour alone.
 *
 * The flyout is `position: fixed`, anchored to the trigger's rect, so it escapes the rail's
 * `overflow: hidden` (the "rail never scrolls" law keeps the rail clipped) rather than being cut off.
 *
 * D214 M1 (owner, 20.11.2026): the collapsed rail OPENS IN PLACE. A pointer resting on the strip draws this
 * same strip with `labels`: the same rows in the same order at the same height (40px), the same divider after
 * the favourites, the same head, and only a label column slides in beside each icon. A link then needs no
 * label flyout (its name is on the row); a group still discloses its pages in its flyout, now on hover too.
 * The icon sits in a fixed 38px cell in both states, so it never moves sideways when the labels arrive.
 */
import { useEffect, useMemo, useRef, useState, type FocusEvent, type KeyboardEvent, type ReactNode } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';

import { useT } from '../i18n';
import {
  areaNavIdOf,
  areaPath,
  GROUP_ICON,
  groupKey,
  isNavParent,
  resolveRailActive,
  type NavGroup,
  type NavIconName,
  type NavItem,
} from './nav';
import { NavIcon } from './nav-icons';
import { useRail } from './nav-prefs';
import { LockMark, useLockShown } from './LockMark';
import { usePref } from '../lib/prefs';
import { useKeepInView } from '../lib/useKeepInView';
import { attentionBadgeName, useAttentionBadge, useGroupCount, useRouteCount, type AttentionBadgeState } from './chrome';
import './IconRail.css';

/** The route whose icon carries the waiting-work count (the tree's `railAttention` badge, collapsed). */
const ATTENTION_PATH = '/attention';

/** One reachable destination inside a group flyout. */
interface Destination {
  navId: string;
  path: string;
  labelKey: string;
}

/** A top-level icon: a single destination, or a group that discloses its destinations. */
type IconEntry =
  | { kind: 'link'; key: string; navId: string; labelKey: string; icon: NavIconName; path: string; label?: string }
  | { kind: 'group'; key: string; navId: string; labelKey: string; icon: NavIconName; destinations: Destination[] };

/** The icon that stands for a group: its own group glyph, else the glyph of its first row. */
function groupIcon(group: NavGroup): NavIconName {
  const own = GROUP_ICON[group.navId];
  if (own !== undefined) return own;
  const first = group.items[0];
  if (first === undefined) return 'overview';
  return isNavParent(first) ? first.icon : ((first as NavItem).icon ?? 'overview');
}

/** A group's destinations, top to bottom, with nested parents dissolved into their children in place. */
function groupDestinations(group: NavGroup): Destination[] {
  const out: Destination[] = [];
  for (const node of group.items) {
    if (isNavParent(node)) {
      for (const child of node.children) out.push({ navId: child.navId, path: child.path, labelKey: child.labelKey });
    } else {
      out.push({ navId: node.navId, path: node.path, labelKey: node.labelKey });
    }
  }
  return out;
}

/** The menu's entries: a top-block leaf is a `link`, a headed group one `group` icon. */
function menuEntries(rail: readonly NavGroup[]): IconEntry[] {
  return rail.flatMap((group): IconEntry[] => {
    if (group.labelKey === null) {
      return group.items.flatMap((node): IconEntry[] => {
        if (isNavParent(node)) {
          return [{ kind: 'group', key: node.navId, navId: node.navId, labelKey: node.labelKey, icon: node.icon, destinations: node.children.map((c) => ({ navId: c.navId, path: c.path, labelKey: c.labelKey })) }];
        }
        return [{ kind: 'link', key: node.navId, navId: node.navId, labelKey: node.labelKey, icon: node.icon ?? 'overview', path: node.path }];
      });
    }
    return [
      // A group's key is its group key: three groups share their navId with a page (nav.ts, THE ROW KEY).
      { kind: 'group', key: groupKey(group.navId), navId: group.navId, labelKey: group.labelKey, icon: groupIcon(group), destinations: groupDestinations(group) },
    ];
  });
}

/** How one entry is lit: `current` carries aria-current, `pill` the active fill, `soft` accent ink. */
interface EntryLight {
  current: boolean;
  pill: boolean;
  soft: boolean;
  /** The destination inside a group flyout that carries aria-current. */
  destination: string | null;
  /** D201: the group's own overview page is open (its flyout row carries aria-current). */
  areaOpen: boolean;
}

/** One icon and its flyout. Owns the flyout's viewport position and the focus-return on Escape. */
function IconEntryRow({
  entry,
  light,
  open,
  onOpen,
  onClose,
  onNavigate,
  badge,
  hoverFlyouts = true,
  labels = false,
  inPlace = false,
  word = false,
}: {
  entry: IconEntry;
  light: EntryLight;
  open: boolean;
  onOpen: () => void;
  onClose: () => void;
  onNavigate: (path: string) => void;
  badge?: AttentionBadgeState;
  /** D187: false while the whole menu slides open on hover (the Shell's peek); focus still opens them. */
  hoverFlyouts?: boolean;
  /** D214 M1: the label column beside the icon (the collapsed strip opened in place). */
  labels?: boolean;
  /**
   * D215 point 12 (`nav.peek_groups = in_place`): in the opened strip a group opens IN PLACE, its pages under its
   * row, on a click (never on hover, so no row moves under a passing pointer), never as a flyout beside the menu.
   */
  inPlace?: boolean;
  /** D222: the entry's word under its icon (`nav.icon_words`), for the menu's own rows (a favourite keeps its icon). */
  word?: boolean;
}) {
  const t = useT();
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const [pos, setPos] = useState<{ top: number; left: number }>({ top: 0, left: 0 });
  const label = entry.kind === 'link' && entry.label !== undefined ? entry.label : t(entry.labelKey);
  // The count is part of the NAME ("Pendenzen, 3 offen"), never a corner number alone.
  const badgeName = badge === undefined ? null : attentionBadgeName(t, badge);
  const lockShown = useLockShown(entry.kind === 'link' ? entry.navId : undefined);
  const name = lockShown ? `${label}, ${t('states.permission.title')}` : badgeName === null ? label : `${label}, ${badgeName}`;

  const placed = inPlace && entry.kind === 'group';
  const flyoutRef = useRef<HTMLDivElement | null>(null);
  // A fixed panel beside its icon: a long group still ends inside the window, and scrolls there.
  useKeepInView(flyoutRef, open && !placed && !(labels && entry.kind === 'link'));
  const openFlyout = (): void => {
    const rect = triggerRef.current?.getBoundingClientRect();
    if (rect !== undefined) setPos({ top: rect.top, left: rect.right + 4 });
    onOpen();
  };

  const closeAndReturn = (): void => {
    onClose();
    triggerRef.current?.focus();
  };

  // Close when focus leaves the whole entry (trigger AND flyout).
  const onWrapBlur = (event: FocusEvent<HTMLDivElement>): void => {
    if (!wrapRef.current?.contains(event.relatedTarget as Node | null)) onClose();
  };

  const onWrapKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Escape' && open) {
      event.preventDefault();
      closeAndReturn();
    }
  };

  const className = ['rail-icon-btn', light.pill ? 'rail-icon-btn--active' : '', light.soft ? 'rail-icon-btn--soft' : '']
    .filter(Boolean)
    .join(' ');

  return (
    <div
      ref={wrapRef}
      className={placed && open ? 'rail-icon-entry rail-icon-entry--placed' : 'rail-icon-entry'}
      onMouseEnter={hoverFlyouts && !placed ? openFlyout : undefined}
      onMouseLeave={hoverFlyouts && !placed ? onClose : undefined}
      // D187 fix: after a click on a link icon the pointer is still there but mouseenter will not fire
      // again, so its label never came back. Moving over the icon brings it back. D214 M1: once the labels
      // slid in under a resting pointer, moving on a group opens its flyout the same way.
      onMouseMove={hoverFlyouts && !open && !placed && (entry.kind === 'link' || labels) ? openFlyout : undefined}
      onFocus={placed ? undefined : openFlyout}
      onBlur={onWrapBlur}
      onKeyDown={onWrapKeyDown}
    >
      <button
        ref={triggerRef}
        type="button"
        className={className}
        aria-label={name}
        // A group that holds the open page says so with `true` (the current item of the strip), the
        // page itself keeps `page` for its one row: the flyout destination, when the flyout is open.
        aria-current={light.current ? 'page' : light.pill ? 'true' : undefined}
        aria-haspopup={entry.kind === 'group' ? true : undefined}
        aria-expanded={entry.kind === 'group' ? open : undefined}
        onClick={() => {
          // D187 fix: a click on a group icon OPENS its flyout. It used to toggle, so the flyout the
          // hover (or the focus the click itself gave) had just opened closed under the click.
          if (entry.kind === 'link') onNavigate(entry.path);
          else if (placed) {
            if (open) onClose();
            else onOpen();
          } else openFlyout();
        }}
      >
        {/* D214 M1: the icon in one fixed cell (its count pinned to the cell), the label beside it when open. */}
        <span className="rail-icon-cell">
          <NavIcon name={entry.icon} className="rail-icon" />
          {entry.kind === 'link' && <LockMark navId={entry.navId} className="lock-mark--corner" />}
          {badge !== undefined && badge.kind !== 'none' && (
            <span className={badge.kind === 'error' ? 'rail-icon-count rail-icon-count--warn' : 'rail-icon-count'} aria-hidden="true">
              {badge.kind === 'error' ? '!' : badge.shown}
            </span>
          )}
        </span>
        {labels && (
          <span className="rail-icon-label" aria-hidden="true">
            {label}
          </span>
        )}
        {word && !labels && (
          <span className="rail-icon-word" aria-hidden="true">
            {label}
          </span>
        )}
      </button>
      {/* A link's flyout is its label: with the label on the row, it has none. */}
      {open && placed && entry.kind === 'group' && (
        <div className="rail-inplace" role="group" aria-label={label}>
          <button
            type="button"
            className="rail-flyout-link"
            aria-current={light.areaOpen ? 'page' : undefined}
            onClick={() => onNavigate(areaPath(entry.navId))}
          >
            {t('groupOverview.overview')}
          </button>
          {entry.destinations.map((d) => (
            <button
              key={d.navId}
              type="button"
              className="rail-flyout-link"
              aria-current={d.navId === light.destination ? 'page' : undefined}
              onClick={() => onNavigate(d.path)}
            >
              {t(d.labelKey)}
              <LockMark navId={d.navId} />
            </button>
          ))}
        </div>
      )}
      {open && !placed && !(labels && entry.kind === 'link') && (
        <div ref={flyoutRef} className="rail-flyout" role="group" aria-label={label} style={{ top: pos.top, left: pos.left }}>
          {entry.kind === 'group' ? (
            <>
              <p className="rail-flyout-title" aria-hidden="true">
                {label}
              </p>
              {/* D276: the group's figure in words, one part a line, where the flyout opens. */}
              {badge !== undefined && badge.kind === 'count' &&
                (badge.lines ?? [badgeName ?? badge.shown]).map((line, i) => (
                  <p key={i} className="rail-flyout-words" aria-hidden="true">
                    {line}
                  </p>
                ))}
              <button
                type="button"
                className="rail-flyout-link"
                aria-current={light.areaOpen ? 'page' : undefined}
                onClick={() => onNavigate(areaPath(entry.navId))}
              >
                {t('groupOverview.overview')}
              </button>
              {entry.destinations.map((d) => (
                <button
                  key={d.navId}
                  type="button"
                  className="rail-flyout-link"
                  aria-current={d.navId === light.destination ? 'page' : undefined}
                  onClick={() => onNavigate(d.path)}
                >
                  {t(d.labelKey)}
                  <LockMark navId={d.navId} />
                </button>
              ))}
            </>
          ) : (
            <span className="rail-flyout-label">{badgeName === null ? label : name}</span>
          )}
        </div>
      )}
    </div>
  );
}

/** The `/attention` icon: the same live count the tree's row shows, read from the shared store. */
function AttentionIconEntryRow(props: Omit<Parameters<typeof IconEntryRow>[0], 'badge'>) {
  const badge = useAttentionBadge();
  // The icon's name already says «Pendenzen»: its figure reads «Pendenzen, 3 offen», not the page's name twice.
  return <IconEntryRow {...props} badge={badge.kind === 'count' ? { kind: 'count', shown: badge.shown } : badge} />;
}

/** D222: a page's icon carries what waits for it (the engine's per-route count, `nav.counts`). */
function CountedIconEntryRow(props: Omit<Parameters<typeof IconEntryRow>[0], 'badge'> & { path: string }) {
  const { path, ...rest } = props;
  const badge = useRouteCount(path);
  return <IconEntryRow {...rest} badge={badge} />;
}

/** D222: a group's icon carries what waits on its pages (`nav.folded_count`); D276: with its words. */
function GroupIconEntryRow(props: Omit<Parameters<typeof IconEntryRow>[0], 'badge'> & { paths: readonly string[] }) {
  const { paths, ...rest } = props;
  const t = useT();
  const entry = rest.entry;
  // D276: the same sum the tree's folded group shows, with its words (the group and each part).
  const badge = useGroupCount(paths, entry.kind === 'link' && entry.label !== undefined ? entry.label : t(entry.labelKey));
  return <IconEntryRow {...rest} badge={badge} />;
}

/** The collapsed rail body: the favourites, then the menu's icons, with their flyouts. Exactly one
 *  flyout is open at a time. Choosing a destination navigates and dismisses the drawer. */
export function IconRail({
  onNavigate,
  hoverFlyouts = true,
  labels = false,
  words = false,
  tail,
}: {
  onNavigate?: () => void;
  hoverFlyouts?: boolean;
  labels?: boolean;
  /** D222: each menu icon's word under it (`nav.icon_words`). */
  words?: boolean;
  /** D220 point 1: what follows the groups inside the strip (the Einstellungen row's gear). */
  tail?: ReactNode;
}) {
  const t = useT();
  const location = useLocation();
  const navigate = useNavigate();
  const { rail, resolvedFavourites: allFavourites, look } = useRail();
  const [openId, setOpenId] = useState<string | null>(null);
  // D215 point 12: the group opened in place has its own state, so a pointer passing another row (whose label
  // flyout shares `openId`) never folds it shut under the person.
  const [placedId, setPlacedId] = useState<string | null>(null);
  const [peekGroupsPref] = usePref<string>('nav.peek_groups');
  const [repeatsPref] = usePref<string>('nav.favourite_repeats');
  const inPlace = labels && peekGroupsPref !== 'flyout';
  useEffect(() => {
    if (!labels) setPlacedId(null);
  }, [labels]);
  const entries = useMemo(() => menuEntries(rail), [rail]);
  // D215 point 12 (`nav.favourite_repeats = hide`): a favourite that repeats a row the menu already shows (the
  // Übersicht as a favourite and as the top row) is left out, in the strip and in the strip opened in place alike,
  // so both keep the same rows (D214 M1). `show` lists every favourite.
  const resolvedFavourites = useMemo(() => {
    if (repeatsPref === 'show') return allFavourites;
    const rows = new Set(entries.flatMap((e) => (e.kind === 'link' ? [e.path] : [])));
    return allFavourites.filter((f) => !rows.has(f.surface.path));
  }, [allFavourites, entries, repeatsPref]);

  const favouriteEntries = useMemo<IconEntry[]>(
    () =>
      resolvedFavourites.map((f) => ({
        kind: 'link',
        key: `fav:${f.navId}`,
        navId: f.navId,
        labelKey: f.surface.labelKey,
        icon: f.surface.icon ?? 'overview',
        path: f.surface.path,
        label: f.alias,
      })),
    [resolvedFavourites],
  );
  // The icon strip shows every favourite (it has no folding sections), so its one active answer is
  // computed here with the same rule as the expanded rail.
  const active = useMemo(
    () =>
      resolveRailActive({
        pathname: location.pathname,
        favourites: resolvedFavourites.map((f) => ({ navId: f.navId, path: f.surface.path })),
        rail,
        rule: look.activeRule,
      }),
    [location.pathname, resolvedFavourites, rail, look.activeRule],
  );

  const openArea = areaNavIdOf(location.pathname);
  const lightFor = (entry: IconEntry, favourite: boolean): EntryLight => {
    if (favourite) {
      const lit = entry.navId === active.favouriteNavId;
      return { current: lit, pill: lit, soft: false, destination: null, areaOpen: false };
    }
    if (entry.kind === 'link') {
      const lit = entry.navId === active.treeNavId;
      return { current: lit, pill: lit, soft: entry.navId === active.treeSoftNavId, destination: null, areaOpen: false };
    }
    const holds = (id: string | null): boolean => id !== null && entry.destinations.some((d) => d.navId === id);
    // D201: a group's overview, or a nested parent's inside it, is the group's page too.
    const areaOpen = openArea === entry.navId;
    const areaInside = openArea !== null && rail.some((g) => g.navId === entry.navId && g.items.some((n) => isNavParent(n) && n.navId === openArea));
    return {
      current: false,
      pill: holds(active.treeNavId) || areaOpen || areaInside,
      soft: holds(active.treeSoftNavId),
      destination: active.treeNavId,
      areaOpen,
    };
  };

  const go = (path: string): void => {
    navigate(path);
    onNavigate?.();
    setOpenId(null);
    setPlacedId(null);
  };

  const render = (entry: IconEntry, favourite: boolean) => {
    const placed = inPlace && entry.kind === 'group';
    const props = {
      entry,
      light: lightFor(entry, favourite),
      open: placed ? placedId === entry.key : openId === entry.key,
      onOpen: placed ? () => setPlacedId(entry.key) : () => setOpenId(entry.key),
      onClose: placed
        ? () => setPlacedId((current) => (current === entry.key ? null : current))
        : () => setOpenId((current) => (current === entry.key ? null : current)),
      onNavigate: go,
      hoverFlyouts,
      labels,
      inPlace,
      word: words && !favourite,
    };
    if (entry.kind === 'link' && entry.path === ATTENTION_PATH) return <AttentionIconEntryRow key={entry.key} {...props} />;
    if (entry.kind === 'link') return <CountedIconEntryRow key={entry.key} {...props} path={entry.path} />;
    return <GroupIconEntryRow key={entry.key} {...props} paths={entry.destinations.map((d) => d.path)} />;
  };

  return (
    <div className={labels ? 'rail-icons rail-icons--labelled' : words ? 'rail-icons rail-icons--words' : 'rail-icons'}>
      {favouriteEntries.length > 0 && (
        <>
          <div className="rail-icons-group" role="group" aria-label={t('nav.favourites.label')}>
            {favouriteEntries.map((entry) => render(entry, true))}
          </div>
          <div className="rail-icons-sep" aria-hidden="true" />
        </>
      )}
      {entries.map((entry) => render(entry, false))}
      {tail}
    </div>
  );
}
