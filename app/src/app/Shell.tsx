/**
 * The app shell: one fixed navigation rail plus one scrolling main (G16).
 *
 * The rail is a raised panel that never scrolls (design law: a single fixed rail, only <main>
 * scrolls). Its HEAD and FOOTER stay pinned and only the middle nav region scrolls when the
 * destination list outgrows the viewport (the VS Code / Linear pattern), so the never-scrolls law
 * holds without a scrolling rail. Items are grouped into short, headed clusters. Each item is an
 * icon plus a label; the active item is a soft accent-tinted pill (tint fill + accent text/icon) AND
 * carries `aria-current="page"`, so the active state is never signalled by colour alone and never by
 * a left accent bar. Every link is keyboard-reachable and shows the token focus ring. Labels come
 * from i18n, so there is no hardcoded user-facing copy.
 *
 * THE RAIL IS A COLLAPSIBLE TREE SINCE D118 (modernisation phase 1, A1). The three levels (group
 * heading, item, nested parent children) are unchanged, but groups and parents now COLLAPSE and
 * default to collapsed, and the whole thing is a WAI-ARIA treeview. That rendering, its keyboard
 * model and its per-user expand state live in `NavTree`; the Shell only gives it a home in the rail
 * and a callback to dismiss the mobile drawer. A parent is still a LABEL, never a link, so the number
 * of links stays equal to the number of destinations.
 *
 * G16 adds around the existing frame: one keyboard dispatcher (KeyboardProvider), a first-Tab skip
 * link to <main>, the command-palette trigger in the rail head, the shortcut sheet, and the chrome
 * SLOTS (trust indicator, feedback, theme, reserved bell in the footer; the /agent entry's count
 * badge). Each slot renders `null` when it has no occupant and degrades inside its own boundary.
 */
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Link, Outlet, useLocation, useNavigate } from 'react-router-dom';

import { useT } from '../i18n';
import { ThemeToggle } from '../components/ThemeToggle';
import { DensityToggle } from '../components/DensityToggle';
import { WorkspaceSwitcher } from '../components/WorkspaceSwitcher';
import { useFeedback } from '../components/FeedbackProvider';
import { Tooltip, TooltipPortalContext } from '../components/Tooltip';
import { IconButton } from '../components/IconButton';
import { VOCABULARY } from '../components/icons';
import { CapabilitiesProvider } from '../lib/CapabilitiesProvider';
import { BookZoneGate } from '../lib/BookZoneGate';
import { DemoBanner } from '../surfaces/Onboarding';
import { SearchPalette } from '../surfaces/Search';
import { NavIcon } from './nav-icons';
import { MenuCustomiseEntry, MenuEditHeadButton, MenuSection, RouteCount } from './NavTree';
import { PageViewMenu } from '../components/PageViewMenu';
import { surfaceByNavId } from './nav';
import { FavouritesRail } from './FavouritesRail';
import { IconRail } from './IconRail';
import { RailResizer } from './RailResizer';
import { RAIL_ICON_WIDTH, RAIL_WORDS_WIDTH, RailStateProvider, useRail, useRailPrefs } from './nav-prefs';
import { SettingsNavProvider } from '../surfaces/Settings/SettingsNav';
import { SettingsMenuHead, SettingsRail } from '../surfaces/Settings/SettingsRail';
import { isMenuTopic } from '../surfaces/Settings/topics';
import { KeyboardProvider, useFocusTrap, useKeyboard } from './keyboard';
import { ShortcutSheet } from './ShortcutSheet';
import { AttentionBadge, NotificationBell, SlotBoundary } from './chrome';
import { RailStatusMenu } from './RailStatusMenu';
import { CardFinish } from './finish';
import { usePref, type PrefValue } from '../lib/prefs';
import { ReleaseToast } from '../components/WhatsNew';
import { UpdateMenuMark, UpdateNotice } from '../components/UpdateNotice';
import { menuFootSlotRef } from '../components/noticeSlot';
import { IdentityChip, IdentityGate, ServedShellGate } from './identity';
import { TenantRouteReset, WorkspaceResolver, useWorkspaceId } from './workspace';

/** D187: how long a pointer rests on the collapsed strip before the whole menu slides open. A quick pass
 *  across it on the way to the page opens nothing. */
const PEEK_DELAY_MS = 150;

/** The rail-head trigger that opens the command palette. Shows the platform's own modifier hint. */
function PaletteTrigger() {
  const t = useT();
  const { openPalette } = useKeyboard();
  const modifier = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform) ? 'Cmd K' : 'Ctrl K';
  return (
    <button type="button" className="rail-search" onClick={openPalette} aria-keyshortcuts="Meta+K Control+K">
      <NavIcon name="search" className="rail-icon" />
      <span className="rail-search-label">{t('palette.trigger')}</span>
      <kbd className="rail-search-kbd">{modifier}</kbd>
    </button>
  );
}

/** A double-chevron for the collapse and expand affordances. Points the way the rail will move: left
 *  to collapse it, right to expand it. Inline SVG in currentColor, so it inherits the button's ink. */
function RailToggleIcon({ direction }: { direction: 'left' | 'right' }) {
  return (
    <svg
      className="rail-icon"
      width={16}
      height={16}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      style={direction === 'left' ? undefined : { transform: 'rotate(180deg)' }}
    >
      <path d="M11 6l-6 6 6 6" />
      <path d="M18 6l-6 6 6 6" />
    </svg>
  );
}

/**
 * The rail's ONE expand and collapse control (D201: "a visible expand and collapse toggle"), in the
 * rail head of both modes: the named rail's head row and the icon strip's head. It flips the same
 * `nav.rail` collapsed flag the splitter and Enter on it drive, and it is the single-pointer,
 * non-dragging alternative to the splitter (WCAG 2.5.7). The double chevron points the way the rail
 * will move. Its words show on hover and focus (the `IconButton` anatomy: name, then what it does, the
 * second line the description); it is not an `IconButton` because collapsing has no word in the closed
 * icon vocabulary. One component for both modes, so the head never carries two of these.
 */
function RailToggle({ collapsed, onToggle, name: named }: { collapsed: boolean; onToggle: () => void; name?: string }) {
  const t = useT();
  const descriptionId = useId();
  // D260 fix round: the settings list folds with this same « toggle, under its own name ("Liste zuklappen").
  const name = named ?? t(collapsed ? 'nav.expand' : 'nav.collapse');
  return (
    <Tooltip
      placement="bottom"
      {...(named === undefined ? { descriptionId } : {})}
      content={
        named !== undefined ? (
          <span className="tooltip-name">{name}</span>
        ) : (
          <>
            <span className="tooltip-name">{name}</span>
            <span className="tooltip-context" id={descriptionId}>
              {t(collapsed ? 'nav.expandContext' : 'nav.collapseContext')}
            </span>
          </>
        )
      }
    >
      <button type="button" className="rail-icon-btn rail-toggle" aria-label={name} onClick={onToggle}>
        <RailToggleIcon direction={collapsed ? 'right' : 'left'} />
      </button>
    </Tooltip>
  );
}

/** A speech bubble: the rail footer's feedback entry (K-01). Decorative; the button carries the name. */
function FeedbackGlyph() {
  return (
    <svg
      width={16}
      height={16}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M20 12a8 8 0 0 1-11.7 7.1L4 20l1-4.1A8 8 0 1 1 20 12z" />
    </svg>
  );
}

/** The footer's feedback entry, its words on hover and focus (D204: the shell's icon-only controls name
 *  themselves). The speech bubble is not the vocabulary's Kommentieren, so it is a plain tooltip. */
function FeedbackEntry({ onOpen }: { onOpen: () => void }) {
  const t = useT();
  const descriptionId = useId();
  const name = t('feedback.open');
  return (
    <Tooltip
      descriptionId={descriptionId}
      content={
        <>
          <span className="tooltip-name">{name}</span>
          <span className="tooltip-context" id={descriptionId}>
            {t('feedback.openContext')}
          </span>
        </>
      }
    >
      <button type="button" className="rail-icon-btn" aria-label={name} onClick={onOpen}>
        <FeedbackGlyph />
      </button>
    </Tooltip>
  );
}

/** True below the responsive collapse width (the point where the rail becomes the hamburger drawer).
 *  The resizer and the icon mode are a DESKTOP affordance: below this width the rail is the overlay
 *  drawer instead, so a persisted collapsed state is ignored and the separator is not rendered.
 *  Guarded for environments without `matchMedia` (jsdom), where it stays false (the desktop layout). */
function useIsNarrow(): boolean {
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(max-width: 767px)');
    const update = (): void => setNarrow(mq.matches);
    update();
    mq.addEventListener?.('change', update);
    return () => mq.removeEventListener?.('change', update);
  }, []);
  return narrow;
}

/**
 * F-05: a hash on a client-side navigation scrolls its target into view. A browser only honours
 * `#id` on a full document load; after `pushState` nothing moves, so a door like
 * `/operations#data-title` would land at the top of Betrieb with the panel out of sight. The target
 * usually mounts a beat after the route (the surface reads before it renders), so this polls a few
 * frames for it, then scrolls <main> so the target sits just below the sticky surface header. Renders
 * nothing; inert without a hash.
 */
function HashAnchor() {
  const { pathname, hash, key } = useLocation();
  useEffect(() => {
    if (hash === '' || typeof document === 'undefined') return;
    const id = decodeURIComponent(hash.slice(1));
    let frame = 0;
    let handle = 0;
    const tryScroll = (): void => {
      const target = document.getElementById(id);
      const main = document.getElementById('main-content');
      if (target !== null && main !== null) {
        // The sticky header pins at main's PADDING edge (P6: the band above it is main's opaque mask),
        // so its bottom sits padding-top plus its published height below main's top. Land the target
        // one grid step (8px) under that, not under the header.
        const header = parseFloat(main.style.getPropertyValue('--surface-header-height')) || 0;
        const band = parseFloat(window.getComputedStyle(main).paddingTop) || 0;
        const offset = target.getBoundingClientRect().top - main.getBoundingClientRect().top;
        main.scrollTop += offset - band - header - 8;
        return;
      }
      frame += 1;
      if (frame < 60) handle = window.requestAnimationFrame(tryScroll);
    };
    handle = window.requestAnimationFrame(tryScroll);
    return () => window.cancelAnimationFrame(handle);
  }, [pathname, hash, key]);
  return null;
}

/**
 * The expanded rail's middle band (D178): the Favoriten section above the Menü section. The person's
 * looks ride on it as data attributes, so the stylesheet sets every row from one place: the header
 * style, the favourite style, and the "Menü anpassen" mode (which shows every drag grip).
 */
/** The row pitches the rail steps through to fit (owner, 21.10.2026: "shrink when needed depending on
 *  screen size"): 30px is the D138 rhythm, 24px the floor (the WCAG 2.2 target spacing). */
const RAIL_PITCHES = [30, 28, 26, 24] as const;

/**
 * Fit the rail to the screen: keep the 30px pitch while the nav band's rows fit its height, and step
 * the pitch down (28, 26, 24) only as far as needed when they would overflow; at 24 it scrolls. The
 * phone drawer keeps its 44px rows and is never stepped. Measured on the DOM (a data attribute, no
 * React state, no preference), again whenever the band resizes or its rows change.
 */
function useRailFit(ref: { current: HTMLDivElement | null }, narrow: boolean): void {
  useEffect(() => {
    const el = ref.current;
    if (el === null) return;
    const fit = (): void => {
      for (const pitch of RAIL_PITCHES) {
        if (pitch === 30 || narrow) el.removeAttribute('data-pitch');
        else el.setAttribute('data-pitch', String(pitch));
        if (narrow || el.scrollHeight <= el.clientHeight) return;
      }
    };
    fit();
    if (typeof ResizeObserver === 'undefined' || typeof MutationObserver === 'undefined') return;
    const resize = new ResizeObserver(fit);
    resize.observe(el);
    const rows = new MutationObserver(fit);
    rows.observe(el, { childList: true, subtree: true });
    return () => {
      resize.disconnect();
      rows.disconnect();
    };
  }, [ref, narrow]);
}

/** D216 M1: Suchen on the collapsed strip, one glyph that opens the palette (Cmd K), its words on hover. */
function StripSearch({ words = false }: { words?: boolean }) {
  const t = useT();
  const { openPalette } = useKeyboard();
  // D222: on the worded rail Suchen carries its word under its glyph like every other item.
  if (words) {
    return (
      <button type="button" className="rail-icon-btn rail-strip-search" aria-label={t('palette.trigger')} aria-keyshortcuts="Meta+K Control+K" onClick={() => openPalette()}>
        <span className="rail-icon-cell">
          <NavIcon name="search" className="rail-icon" />
        </span>
        <span className="rail-icon-word" aria-hidden="true">
          {t('palette.trigger')}
        </span>
      </button>
    );
  }
  return <IconButton icon="search" context={t('palette.trigger')} small className="rail-icon-btn rail-strip-search" aria-keyshortcuts="Meta+K Control+K" onClick={() => openPalette()} />;
}

/** The two Einstellungen routes (D216 E3: one shell for both). */
export function isSettingsPath(pathname: string): boolean {
  const p = pathname.replace(/\/+$/, '');
  return p === '/settings' || p.startsWith('/settings/') || p === '/my-settings';
}

/**
 * D220 point 2 (owner's pick B): while the settings are docked beside the menu, the menu folds to its icons on a
 * screen narrower than 1920px, so the rows keep their width. True below that width (false in jsdom).
 */
function useBelowWide(): boolean {
  const [below, setBelow] = useState(false);
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(max-width: 1919px)');
    const update = (): void => setBelow(mq.matches);
    update();
    mq.addEventListener?.('change', update);
    return () => mq.removeEventListener?.('change', update);
  }, []);
  return below;
}

const SettingsGlyph = VOCABULARY.settings.glyph;

/**
 * D220 point 1 (owner, round 5): Einstellungen is the last menu row, below Stammdaten, with the gear in the footer as
 * before (`settings.menu_entry = row`, the default; `gear` keeps D210's gear-only menu). Lit while a settings page
 * is open, in the same pill as every page of the menu.
 */
function SettingsMenuRow({ onNavigate }: { onNavigate: () => void }) {
  const t = useT();
  const [entry] = usePref<string>('settings.menu_entry');
  const { pathname } = useLocation();
  if (entry === 'gear') return null;
  return (
    <div className="rail-settings-row">
      <Link
        to="/settings"
        className="rail-link rail-settings-link"
        aria-current={isSettingsPath(pathname) ? 'page' : undefined}
        onClick={onNavigate}
      >
        <SettingsGlyph size={16} className="rail-icon" />
        <span className="rail-label">{t('nav.settingsRow')}</span>
      </Link>
    </div>
  );
}

/** D220 point 1 on the icon strip: the same row as one gear after the groups, lit on a settings page. */
/** D222 point 7: the menu's own view settings, a menu below the icon in the menu head (the page-gear pattern), with
 *  "Reihenfolge ändern" (the menu editor) in its foot and the full set in Meine Einstellungen › Menü. */
const NAV_VIEW_KEYS = ['nav.group_cue', 'nav.favourites_view', 'nav.favourite_hover', 'nav.counts', 'nav.folded_count', 'nav.favourite_count_twice', 'nav.icon_words', 'nav.peek_style', 'nav.section_headers', 'nav.edit_entry', 'nav.editor_off_areas'] as const;
const EditGlyph = VOCABULARY.edit.glyph;
function RailViewMenu() {
  const t = useT();
  const { setCustomising } = useRail();
  return (
    <PageViewMenu
      keys={NAV_VIEW_KEYS}
      allHref="/my-settings?area=nav"
      align="left"
      icon="customize"
      name={t('nav.view.open')}
      extra={(close) => (
        <button
          type="button"
          className="btn btn--ghost btn--sm"
          onClick={() => {
            close();
            setCustomising(true);
          }}
        >
          <EditGlyph size={16} />
          {t('nav.view.order')}
        </button>
      )}
    />
  );
}

const PHONE_BAR_DEFAULT = ['overview', 'attention', 'bank-inbox'] as const;

/** D222 point 6: the bar at the bottom of the phone (`nav.phone = bar`, the default): three pages with their
 *  counts (`nav.phone_bar`, an unknown page falls back to the default three), Suchen, and Menü for the drawer. */
function PhoneBar({ drawerOpen, onMenu, onNavigate }: { drawerOpen: boolean; onMenu: () => void; onNavigate: () => void }) {
  const t = useT();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const { openPalette } = useKeyboard();
  const [pages] = usePref<PrefValue>('nav.phone_bar');
  const chosen = Array.isArray(pages) && pages.length === 3 && pages.every((id) => typeof id === 'string' && surfaceByNavId(id) !== undefined) ? (pages as string[]) : [...PHONE_BAR_DEFAULT];
  return (
    <nav className="phone-bar" aria-label={t('nav.phoneBar.label')}>
      {chosen.map((navId) => {
        const surface = surfaceByNavId(navId);
        if (surface === undefined) return null;
        const here = pathname === surface.path || pathname.startsWith(`${surface.path}/`);
        return (
          <a
            key={navId}
            href={surface.path}
            className="phone-bar-item"
            aria-current={here ? 'page' : undefined}
            onClick={(event) => {
              if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
              event.preventDefault();
              navigate(surface.path);
              onNavigate();
            }}
          >
            <span className="phone-bar-icon">
              <NavIcon name={surface.icon ?? 'overview'} />
              {surface.path === '/attention' ? <AttentionBadge /> : <RouteCount path={surface.path} />}
            </span>
            <span className="phone-bar-word">{t(surface.labelKey)}</span>
          </a>
        );
      })}
      <button type="button" className="phone-bar-item" onClick={() => openPalette()}>
        <span className="phone-bar-icon">
          <NavIcon name="search" />
        </span>
        <span className="phone-bar-word">{t('palette.trigger')}</span>
      </button>
      <button type="button" className="phone-bar-item" aria-expanded={drawerOpen} aria-controls="studio-rail" onClick={onMenu}>
        <span className="phone-bar-icon">
          <NavIcon name="menu" />
          {/* D276: a dot while the update question or a newer version waits in the menu. */}
          <UpdateMenuMark />
        </span>
        <span className="phone-bar-word">{t('nav.phoneBar.menu')}</span>
      </button>
    </nav>
  );
}

function SettingsStripEntry() {
  const t = useT();
  const navigate = useNavigate();
  const [entry] = usePref<string>('settings.menu_entry');
  const { pathname } = useLocation();
  if (entry === 'gear') return null;
  const here = isSettingsPath(pathname);
  return (
    <>
      <div className="rail-icons-sep" aria-hidden="true" />
      <div className="rail-icon-entry rail-settings-strip">
        <IconButton
          icon="settings"
          name={t('nav.settingsRow')}
          context=""
          className={here ? 'rail-icon-btn rail-icon-btn--active' : 'rail-icon-btn'}
          aria-current={here ? 'page' : undefined}
          onClick={() => navigate('/settings')}
        />
      </div>
    </>
  );
}

/** D210: the footer gear into the Einstellungen page (it links every settings page by area). */
function SettingsEntry() {
  const t = useT();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const here = isSettingsPath(pathname);
  return (
    <IconButton
      icon="settings"
      context={t('nav.settingsEntry')}
      small
      className="rail-icon-btn rail-settings-entry"
      aria-current={here ? 'page' : undefined}
      onClick={() => navigate('/settings')}
    />
  );
}

function RailNavBody({ onNavigate }: { onNavigate: () => void }) {
  const { look, customising } = useRail();
  const ref = useRef<HTMLDivElement | null>(null);
  useRailFit(ref, useIsNarrow());
  return (
    <div
      ref={ref}
      className="rail-nav"
      data-header-style={look.groupHeaderStyle}
      data-fav-style={look.favouriteStyle}
      data-customising={customising ? '' : undefined}
    >
      {/* A3: the Favoriten section, ABOVE the menu. Renders nothing until the first pin. */}
      <FavouritesRail onNavigate={onNavigate} />
      {/* A1 + D178: the Menü section, the personal tree (or its editor) under a folding header. */}
      <MenuSection onNavigate={onNavigate} />
      {/* D220 point 1: Einstellungen, the last row after Stammdaten. */}
      <SettingsMenuRow onNavigate={onNavigate} />
    </div>
  );
}

/**
 * D260 point 1: the rail's state and the settings list's state wrap the whole frame, so the side column can read the
 * menu editor's state (`customising`) and the settings list in it shares its search with the settings page.
 */
function Frame() {
  return (
    <RailStateProvider>
      <SettingsNavProvider>
        <FrameBody />
      </SettingsNavProvider>
    </RailStateProvider>
  );
}

function FrameBody() {
  const t = useT();

  // Responsive collapse (D89 #1): below a comfortable rail width the rail is a hamburger-triggered
  // overlay drawer that traps focus, closes on Esc or a backdrop click, restores focus to the
  // hamburger, and dismisses when a destination is chosen. Above that width CSS keeps the rail fixed
  // and the hamburger hidden, so `drawerOpen` is inert. `prefers-reduced-motion` is honoured in CSS.
  const [drawerOpen, setDrawerOpen] = useState(false);
  const hamburgerRef = useRef<HTMLButtonElement | null>(null);
  const railRef = useRef<HTMLElement | null>(null);

  const closeDrawer = useCallback(() => {
    setDrawerOpen(false);
    hamburgerRef.current?.focus();
  }, []);

  useEffect(() => {
    if (drawerOpen) railRef.current?.querySelector<HTMLElement>('a, button')?.focus();
  }, [drawerOpen]);

  // The collapse drawer is a modal overlay over a scrim, so Tab must not walk out onto the surface
  // behind it (spec US-G16.1 boundary / §6: "a focus-trapped overlay drawer"). Inert above the
  // collapse width, where `drawerOpen` never becomes true because the hamburger is hidden.
  useFocusTrap(railRef, drawerOpen);

  // G08 §2 US-G08.2: feedback belongs in the shell, not on a route. Renders nothing without a provider.
  const feedback = useFeedback();

  // A4 (D118): the resizable rail. Its width and collapsed flag are persisted per workspace; the
  // separator (RailResizer) drives them. Icon mode is a desktop affordance, so it is suppressed on a
  // narrow viewport (where the rail is the hamburger drawer instead). `resizing` suppresses the width
  // transition during a pointer drag, so the rail tracks the pointer instead of lagging behind it.
  const isNarrow = useIsNarrow();
  const { width, collapsed, setWidth, setCollapsed, reset } = useRailPrefs();
  const [resizing, setResizing] = useState(false);
  // K-05 (D137): before the first workspace exists (the first-run door with nothing selected), every
  // row of a full rail would lead into books that do not exist yet. The rail is then the INERT icon
  // column: no expand, no splitter, no live rows, until a door creates or restores a workspace.
  const { pathname, search } = useLocation();
  const preWorkspace = useWorkspaceId() === null && pathname === '/first-run';
  // D220 point 2: on a settings page with the settings docked beside the menu (`settings.screen_model = docked`), the
  // menu folds to its icons below 1920px wide; its toggle unfolds it again for this visit.
  const [screenModel] = usePref<string>('settings.screen_model');
  const belowWide = useBelowWide();
  const onSettings = isSettingsPath(pathname);
  const [unfoldSettings, setUnfoldSettings] = useState(false);
  useEffect(() => {
    if (!onSettings) setUnfoldSettings(false);
  }, [onSettings]);
  const settingsFold = onSettings && screenModel === 'docked' && belowWide && !collapsed && !unfoldSettings;
  // D260 point 1 (Aufbau A, `settings.screen_model = replace`, the default): on a settings page the side column holds
  // the settings list instead of the menu, never a second column beside it. Not on a phone (the page drills in), not
  // before a workspace, and not while the menu editor is open (that is the menu's own work). Its fold is the person's
  // (`settings.nav_folded`); the D220 force-fold above does not apply.
  const { customising } = useRail();
  const replaceModel = screenModel !== 'docked' && screenModel !== 'areas_left';
  const settingsRail = onSettings && replaceModel && !isNarrow && !preWorkspace && !customising;
  const [navFolded, setNavFolded] = usePref<boolean>('settings.nav_folded');
  const settingsFolded = settingsRail && navFolded === true;
  // Fix round (coordinator's call, the owner asked to see menu items added live): on "Menü und Bereiche" the side
  // column shows the REAL menu, headed by "‹ Einstellungen", so every click in the areas panel visibly changes it.
  const [grouping] = usePref<string>('settings.grouping');
  const menuTopic = settingsRail && !settingsFolded && grouping !== 'mine_and_workspace' && isMenuTopic(pathname, search);
  const iconMode = settingsRail ? settingsFolded : (collapsed || preWorkspace || settingsFold) && !isNarrow;
  // D187, the owner's option B: a pointer that RESTS on the collapsed strip (PEEK_DELAY_MS) slides the
  // whole menu open over the page, labels and groups, and it folds back when the pointer leaves. The
  // page under it never moves: a 56px spacer keeps the strip's place while the rail floats. Only a
  // mouse or a pen peeks; a keyboard keeps the strip's own flyouts, so focus never lands in a tree that
  // is swapped under it. Not before a ledger exists (the strip is locked then) and never on a phone.
  // D222 point 5 (`nav.peek_style = groups`, the default): a pointer on a group of the folded rail shows that group's
  // pages beside it (the strip's own flyouts) and the whole menu never floats; `pinned` and `strip` keep D216 and D214.
  const [peekStylePref] = usePref<string>('nav.peek_style');
  const peekGroups = peekStylePref !== 'pinned' && peekStylePref !== 'strip';
  // `click`: a group's pages open beside the rail on a click only, never under a passing pointer.
  const peekClick = peekStylePref === 'click';
  const canPeek = collapsed && !preWorkspace && !isNarrow && !peekGroups && !settingsRail;
  const [peek, setPeek] = useState(false);
  const peekTimer = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (!canPeek) setPeek(false);
  }, [canPeek]);
  useEffect(() => () => window.clearTimeout(peekTimer.current), []);
  const peeking = canPeek && peek;
  // D214 M1 (owner, 20.11.2026): the collapsed rail opens IN PLACE. While it peeks it stays the icon strip (the
  // same rows, order, heights and divider, no 36px head and no search before them) and only a label column
  // slides in with the width. The pinned expanded menu is unchanged.
  // D216 M1 (`nav.peek_style = pinned`, the default): opened under a resting pointer, the collapsed menu is the pinned
  // menu floating over the page (title, Suchen, the same rows and footer); `strip` keeps D214's strip opening in place.
  const peekPinned = peekStylePref === 'pinned';
  // D222: the folded rail carries each icon's word under it (`nav.icon_words`), 80px instead of 56.
  const [iconWordsPref] = usePref<string>('nav.icon_words');
  const iconWords = iconWordsPref !== 'off';
  const iconWidth = settingsRail ? RAIL_ICON_WIDTH : iconWords ? RAIL_WORDS_WIDTH : RAIL_ICON_WIDTH;
  // D222 point 6: the phone bar (`nav.phone = bar`, the default) replaces the hamburger below 768px.
  const [phonePref] = usePref<string>('nav.phone');
  const phoneBar = isNarrow && phonePref !== 'drawer';
  const showIcons = iconMode && !(peeking && peekPinned);
  const railWidthPx = iconMode && !peeking ? iconWidth : width;
  // D214 M2 (pick A, amends D210 point 8): the light/dark glyph in the footer of both menu states
  // (`nav.theme_toggle = footer`, the default); `status_menu` keeps D210's expanded footer without it.
  const [themeTogglePref] = usePref<string>('nav.theme_toggle');
  const themeInFooter = themeTogglePref !== 'status_menu';
  // D215 point 12: the collapsed menu opened under a resting pointer folds its footer into one row (the default).
  const [peekFooterPref] = usePref<string>('nav.peek_footer');
  const peekFooterRow = peekFooterPref !== 'column';
  // D216 M1 (owner, 20.11.2026): the footer on two lines, the icons on one row and the company name in full on its
  // own line at the very bottom, the same in the pinned, hover-open and collapsed menu (`nav.footer_layout =
  // stacked`, the default); `row` keeps D204's one-row footer with the name ending in an ellipsis.
  const [footerLayoutPref] = usePref<string>('nav.footer_layout');
  const stackedFooter = footerLayoutPref !== 'row';
  // Inline width drives BOTH modes on desktop; on a narrow viewport the drawer's CSS width wins, so
  // no inline width is set there.
  const railStyle = isNarrow ? undefined : { width: `${railWidthPx}px`, flexBasis: `${railWidthPx}px` };
  const railClassName = [
    'rail',
    drawerOpen ? 'rail--open' : '',
    showIcons ? 'rail--icon' : '',
    showIcons && iconWords && !peeking && !settingsRail ? 'rail--words' : '',
    settingsRail ? 'rail--settings' : '',
    // While collapsed on a desktop the rail floats over a fixed 56px spacer, open or not, so its width
    // can slide both ways without ever moving the page.
    canPeek ? 'rail--floating' : '',
    peeking ? (peekPinned ? 'rail--peek' : 'rail--peek rail--labelled') : '',
    resizing ? 'rail--resizing' : '',
  ]
    .filter(Boolean)
    .join(' ');

  // K-01 (D137), amended by D201 and D204: the footer is ONE row. D215 point 12: the same row is the footer of the
  // collapsed menu while it is open under a resting pointer (`nav.peek_footer = row`, the default).
  const stackedFooterEl = (
    <TooltipPortalContext.Provider value={true}>
    {/* D276: the menu foot's notice slot (`appearance.toast_place = menu_foot`, the default), above the status row. */}
    <div className="rail-notice" ref={menuFootSlotRef} />
    <div className="rail-footer rail-footer--stacked">
      {/* D216 M1, line 1: the icon buttons, left to right as in the strip: the build status, identity and bell
          (silent locally), feedback, light or dark, Menü anpassen, Einstellungen. */}
      <div className="rail-footer-icons">
        <SlotBoundary slot="environment">
          <RailStatusMenu />
        </SlotBoundary>
        <SlotBoundary slot="identity">
          <CapabilitiesProvider>
            <IdentityChip iconOnly />
          </CapabilitiesProvider>
        </SlotBoundary>
        <SlotBoundary slot="bell">
          <NotificationBell />
        </SlotBoundary>
        {feedback !== null && <FeedbackEntry onOpen={() => feedback.open({ kind: 'idea' })} />}
        {themeInFooter && <ThemeToggle />}
        {/* D222: «Menü anpassen» moved into the menu head's view menu («Reihenfolge ändern»). */}
        <SettingsEntry />
      </div>
      {/* D216 M1, line 2: the company name in full, wrapping rather than cut; a switcher with 2+ workspaces. */}
      <WorkspaceSwitcher />
    </div>
    </TooltipPortalContext.Provider>
  );

  const rowFooter = stackedFooter ? stackedFooterEl : (
    <TooltipPortalContext.Provider value={true}>
    {/* D276: the menu foot's notice slot, above the one-row footer. */}
    <div className="rail-notice" ref={menuFootSlotRef} />
    <div className="rail-footer">
      {/* D24 variant A, calm (D204): the company is plain text, a switcher only with 2+ workspaces.
          Renders nothing while no workspace is selected. */}
      <WorkspaceSwitcher />
      {/* D126 / E07: the environment pill, its dot the egress state (glyph plus words, never
          colour alone). Its own slot boundary; with no landscape it shows the egress word. */}
      <SlotBoundary slot="environment">
        <RailStatusMenu />
      </SlotBoundary>
      {/* M01: the signed-in-identity chip (spec §6, the G15 slot), icon-only in the one row. Its
          own CapabilitiesProvider, because it renders OUTSIDE <main>'s provider, and it reads the same `whoami` through the sanctioned single source. Silent
          in local mode: a laptop user has no login and must not be shown a fake one. */}
      <SlotBoundary slot="identity">
        <CapabilitiesProvider>
          <IdentityChip iconOnly />
        </CapabilitiesProvider>
      </SlotBoundary>
      {/* G06 bell: a reserved slot, silent until G06 wires a reader. */}
      <SlotBoundary slot="bell">
        <NotificationBell />
      </SlotBoundary>
      {feedback !== null && (
        /* A quiet icon control. It NEVER spends the accent (an accent down here would spend it
           on every screen at once). */
        <FeedbackEntry onOpen={() => feedback.open({ kind: 'idea' })} />
      )}
      {/* D214 M2: light or dark beside feedback and the gear, as on the collapsed strip; the status menu
          keeps its "Dunkles Design" checkbox too. */}
      {themeInFooter && <ThemeToggle />}
      {/* "Menü anpassen" while the Menü has no header to carry it (no favourites yet). */}
      <MenuCustomiseEntry />
      {/* D210: the Einstellungen are one gear, never a group of rows: `/settings` links every page.
          Light or dark moved into the status dot's menu beside the density (owner, 18.11.2026), so
          the company's name keeps its room. */}
      <SettingsEntry />
    </div>
    </TooltipPortalContext.Provider>
  );

  // The folded strip's footer: the identity, the status dot, feedback, light or dark and the gear, stacked.
  const iconFooterEl = (
    <div className={stackedFooter ? 'rail-footer rail-footer--icon rail-footer--strip' : 'rail-footer rail-footer--icon'}>
      {/* M01: the signed-in-identity chip, its own CapabilitiesProvider because it renders
          outside <main>'s provider. Icon-only here; silent in local mode. */}
      <SlotBoundary slot="identity">
        <CapabilitiesProvider>
          <IdentityChip iconOnly />
        </CapabilitiesProvider>
      </SlotBoundary>
      {/* D216 M1: the strip stacks the same icons as the two-line footer's first row (the density lives in the
          status menu); `nav.footer_layout = row` keeps D204's strip with its density glyph. */}
      {!stackedFooter && <DensityToggle />}
      <TooltipPortalContext.Provider value={true}>
        <SlotBoundary slot="environment">
          <RailStatusMenu dotOnly />
        </SlotBoundary>
        {feedback !== null && <FeedbackEntry onOpen={() => feedback.open({ kind: 'idea' })} />}
        <ThemeToggle />
        {stackedFooter && !preWorkspace && (
          <SettingsEntry />
        )}
      </TooltipPortalContext.Provider>
    </div>
  );

  return (
    <>
    {/* D214 round 2: the person's card edge, card radius and row hover, stamped on the root like the density. */}
    <CardFinish />
    <div
      className={['frame', drawerOpen ? 'frame--drawer-open' : '', phoneBar ? 'frame--phone-bar' : ''].filter(Boolean).join(' ')}
      // D216 X1: the rail's width for what centres on the content column (the update notice).
      style={{ ['--rail-w' as string]: isNarrow ? '0px' : `${iconMode ? iconWidth : width}px` }}
    >
      {/* US-G16.10: reset a record-scoped route to its list root on a workspace switch. Renders nothing. */}
      <TenantRouteReset />
      {/* F-05: a `#id` on a client-side navigation scrolls its target into view. Renders nothing. */}
      <HashAnchor />
      {/* WCAG 2.2 bypass-blocks: the first focusable element jumps past the rail to the content. */}
      <a className="skip-link" href="#main-content">
        {t('shell.skipToContent')}
      </a>
      {/* The hamburger (CSS shows it only below the collapse width). */}
      <button
        ref={hamburgerRef}
        type="button"
        className="rail-hamburger"
        aria-expanded={drawerOpen}
        aria-controls="studio-rail"
        aria-label={t('shell.nav.more')}
        onClick={() => setDrawerOpen((v) => !v)}
      >
        <span aria-hidden="true">☰</span>
        {/* D276: a dot while the update question or a newer version waits in the menu. */}
        <UpdateMenuMark />
      </button>
      {drawerOpen && <div className="rail-scrim" role="presentation" onClick={closeDrawer} />}
      <nav
        id="studio-rail"
        ref={railRef}
        className={railClassName}
        style={railStyle}
        aria-label={t('nav.label')}
        onPointerEnter={(event) => {
          if (!canPeek || (event.pointerType !== 'mouse' && event.pointerType !== 'pen')) return;
          window.clearTimeout(peekTimer.current);
          peekTimer.current = window.setTimeout(() => setPeek(true), PEEK_DELAY_MS);
        }}
        onPointerLeave={(event) => {
          window.clearTimeout(peekTimer.current);
          // A menu the person opened inside the floating rail (the environment pill, the switcher) keeps
          // it open until that menu closes; otherwise it folds back at once.
          const nav = event.currentTarget;
          if (nav.querySelector('[aria-expanded="true"]') !== null && nav.contains(document.activeElement)) return;
          setPeek(false);
        }}
        onBlur={(event) => {
          if (peeking && !event.currentTarget.contains(event.relatedTarget as Node | null) && !event.currentTarget.matches(':hover')) {
            setPeek(false);
          }
        }}
        onKeyDown={(event) => {
          // The menu editor and the flyouts close themselves on Escape first (and say so).
          if (event.key === 'Escape' && peeking && !event.defaultPrevented) {
            setPeek(false);
            return;
          }
          if (event.key === 'Escape' && drawerOpen && !event.defaultPrevented) {
            event.preventDefault();
            closeDrawer();
          }
        }}
      >
        {menuTopic ? (
          <>
            <SettingsMenuHead />
            <RailNavBody onNavigate={() => setDrawerOpen(false)} />
            {rowFooter}
          </>
        ) : settingsRail ? (
          <>
            {/* D260 point 1: the settings list in the menu's place, the footer as the menu has it (folded: the strip's). */}
            <SettingsRail
              folded={settingsFolded}
              fold={
                <RailToggle
                  collapsed={settingsFolded}
                  name={t(settingsFolded ? 'settingsHub.unfold' : 'settingsHub.fold')}
                  onToggle={() => void setNavFolded(!settingsFolded)}
                />
              }
            />
            {settingsFolded ? iconFooterEl : rowFooter}
          </>
        ) : showIcons ? (
          <>
            {/* A4 icon mode: an expand affordance, then the icon strip, then the theme toggle. The
                head text, switcher and palette label do not fit 56px, so they yield to Cmd/Ctrl+K and
                the expanded rail. */}
            <div className="rail-head rail-head--icon">
              {!preWorkspace && (
                <TooltipPortalContext.Provider value={true}>
                  <RailToggle collapsed onToggle={() => (settingsFold ? setUnfoldSettings(true) : setCollapsed(false))} />
                </TooltipPortalContext.Provider>
              )}
            </div>
            {/* D216 M1: the strip's Suchen, the palette's glyph where the expanded menu has its field. */}
            {!preWorkspace && (
              <TooltipPortalContext.Provider value={true}>
                <StripSearch words={iconWords && !peeking} />
              </TooltipPortalContext.Provider>
            )}
            {/* K-05: inert before the first workspace; the icons stay as the product's outline. */}
            <div className="rail-nav" inert={preWorkspace} data-pre-workspace={preWorkspace ? '' : undefined}>
              {/* D214 M1: peeking, the same strip with its labels; a group's flyout then opens on hover too. */}
              <IconRail
                onNavigate={() => setDrawerOpen(false)}
                hoverFlyouts={!peekClick && (!canPeek || peeking)}
                labels={peeking}
                words={iconWords && !peeking}
                tail={
                  preWorkspace ? undefined : (
                    <TooltipPortalContext.Provider value={true}>
                      <SettingsStripEntry />
                    </TooltipPortalContext.Provider>
                  )
                }
              />
            </div>
            {/* D187: the locked strip says why it does not react, on hover, instead of nothing. It sits
                outside the inert column so the pointer can reach it; a screen reader hears the same
                sentence once, from the visually hidden copy. */}
            {preWorkspace && (
              <div className="rail-locked">
                <span className="rail-locked-tip" aria-hidden="true">
                  {t('nav.locked')}
                </span>
                <span className="visually-hidden">{t('nav.locked')}</span>
              </div>
            )}
            {/* D215 point 12: opened under a resting pointer, the strip's footer folds into the pinned menu's one row
                (`nav.peek_footer = row`); `column` keeps its stacked icons. */}
            {peeking && peekFooterRow ? rowFooter : iconFooterEl}
          </>
        ) : (
          <>
            {/* K-01 (D137), amended by D201: the head has a budget. The wordmark and the expand and
                collapse toggle share ONE 36px row (the tagline lives on the website, the workspace
                switcher in the footer since D201), the palette trigger sits under it, and the tree
                starts one row step below. The toggle is a desktop control: the phone drawer has none. */}
            <div className="rail-head">
              <div className="rail-head-row">
                <p className="rail-title">{t('app.title')}</p>
                <TooltipPortalContext.Provider value={true}>
                  {/* D260 point 5: the pencil «Menü bearbeiten» (`nav.edit_entry = pencil`), before the view menu. */}
                  <MenuEditHeadButton />
                  <RailViewMenu />
                </TooltipPortalContext.Provider>
                {!isNarrow && (
                  <TooltipPortalContext.Provider value={true}>
                    {/* While the collapsed rail peeks open, the toggle offers to keep it open. */}
                    <RailToggle collapsed={collapsed} onToggle={() => setCollapsed(!collapsed)} />
                  </TooltipPortalContext.Provider>
                )}
              </div>
              {/* G16: the palette trigger sits above the nav, the widest door into the product. */}
              <PaletteTrigger />
            </div>
            {/* The Favoriten and Menü sections; choosing a destination dismisses the narrow drawer. */}
            <RailNavBody onNavigate={() => setDrawerOpen(false)} />
            {/* K-01 (D137), amended by D201 and D204: the footer is ONE row. The company is plain text on
                the left (a switcher only with 2+ workspaces), then the build status as a single dot whose
                menu holds the environment switch, "Umgebungen verwalten" and the density switch; the
                feedback and theme icon buttons follow it, each naming itself on hover and focus (D204). The rail
                clips, so their tooltips open in the overlay layer. Nothing here spends the accent. */}
            {rowFooter}
          </>
        )}
      </nav>
      {phoneBar && <PhoneBar drawerOpen={drawerOpen} onMenu={() => setDrawerOpen((v) => !v)} onNavigate={() => setDrawerOpen(false)} />}
      {/* D187: while the collapsed rail floats, this keeps the strip's 56px so the page never moves. */}
      {canPeek && <div className="rail-peek-spacer" aria-hidden="true" />}
      {/* A4: the hand-rolled window splitter (D2: no resize library). A desktop affordance, so it is
          not rendered while the rail is the hamburger drawer, nor on the inert pre-workspace rail. */}
      {!isNarrow && !preWorkspace && !settingsRail && (
        <RailResizer
          width={width}
          collapsed={collapsed}
          controlsId="studio-rail"
          onWidthChange={setWidth}
          onCollapse={() => setCollapsed(true)}
          onReset={reset}
          onDraggingChange={setResizing}
        />
      )}
      {/*
        A24: `whoami` is read once here and published to the tree, because a capability answer is a
        property of the session and the workspace rather than of any one screen. It wraps only the
        outlet: the rail and the chrome gate nothing, and a permission read must never delay them.
      */}
      <main id="main-content">
        <CapabilitiesProvider>
          {/* G12/G03: the one shared workspace-mode banner, above EVERY surface, rendered only while
              the workspace is not live and rendering nothing otherwise. */}
          <DemoBanner />
          {/* M01: the served-access resolver gate. In served mode it shows the "signed in, not a
              member here" page or the 401-shape "sign-in required" page in place of the surface, from
              the same `whoami` this provider read. In local mode and for a resolved member it renders
              the surface unchanged, so nothing changes on a laptop or for an invited user. */}
          <IdentityGate>
            {/* F-02: a cold load with no remembered selection opens the newest existing books, and a
                ledger with none opens on the /first-run door; the surface renders once that is known. */}
            <WorkspaceResolver>
              {/* engine-book-day (EBD-7, critic r2 R2-3): no routed surface renders before the ACTIVE workspace's
                  `time.zone` is known, and a switch remounts it under the new zone, so every default day a
                  surface computes at mount is the book's day. */}
              <BookZoneGate>
                <Outlet />
              </BookZoneGate>
            </WorkspaceResolver>
          </IdentityGate>
          {/* G16: the command palette, one mount for the whole app, opened from the trigger or Cmd/Ctrl+K.
              Inside CapabilitiesProvider (it disables denied verb rows) and KeyboardProvider. */}
          <SearchPalette />
          {/* O00/O01 (D199): the one release toast (What's new, an update ready or running), silent otherwise. */}
          {!preWorkspace && <ReleaseToast />}
          {!preWorkspace && <UpdateNotice />}
        </CapabilitiesProvider>
      </main>
      {/* The shortcut sheet, opened on `?`. Read surface, Esc closes and returns focus to the trigger. */}
      <ShortcutSheet />
    </div>
    </>
  );
}

export function Shell() {
  // One keyboard dispatcher owns the global keydown, the palette/help open state and the nav chords.
  // It renders inside the router (Shell is the layout route element), so `useNavigate` is in context.
  // M01 / F-11: a served stranger or a subject-less served request meets its FULL page here, before
  // any rail, switcher or palette trigger exists to refuse it; everyone else gets the frame.
  return (
    <KeyboardProvider>
      <ServedShellGate>
        <Frame />
      </ServedShellGate>
    </KeyboardProvider>
  );
}
