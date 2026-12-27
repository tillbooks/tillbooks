/**
 * The area overview (D201, owner 15.11.2026, menu pick A; figures first since D211, 18.11.2026): ONE page
 * of tiles per menu group and per nested parent, at `/area/<navId>`.
 *
 * WHY. A click on a group header in the rail used to land on the group's first page (D135), so a
 * person saw one page of nine and had to open the group to learn what else lived there. Now the click
 * opens this page and expands the group: every page of the area at once, in the full width, with a
 * live search on top (D204 "Find it, then act"). One shared component serves every group and every
 * parent; there is no per-group page.
 *
 * WHAT IT SHOWS (D211 layout B, the owner's pick). The pages whose key figure the engine gives
 * (`area_figures`, one call per area) are LARGE tiles: icon and name on top, the figure as a large
 * tabular number and one short line under it. Every other page sits in a COMPACT row of one-line tiles
 * underneath. Both grids fill the width at every size, without a half-empty row of large tiles or a lone
 * tile stretched over the whole page. A figure that is absent or failed is no figure, never a zero, and
 * its page joins the compact row. With `overview.area_figures = hidden` nothing is read and every page is
 * a plain tile, larger than D201's, using the space.
 *
 * ARRANGED LIKE THE ÜBERSICHT (D211 point 4). Anpassen opens the Übersicht's edit mode (the shared
 * `EditItem`): drag or Alt+Arrow or the Mehr moves, hide (a ghost to bring back). The corner of a tile sizes it
 * at any time, as on every box: its width, and large or small where it has a figure to show. Every
 * change is saved at once in `area.layout`, per person and per area, and Zurücksetzen returns the page to
 * the person's menu order. The default is the person's own menu order (the personal tree, so a page they
 * hid from the menu stays off this page too), pages with a figure large, the rest small. A nested
 * parent's pages follow under the parent's name with that parent's own figures and arrangement.
 *
 * THE WAY BACK. A tile navigates with `backState(here, area name)`, so the page it opens shows the
 * SurfaceHeader back chevron to this overview (D201 point 6).
 */
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { Link, useLocation, useParams } from 'react-router-dom';

import { useT } from '../../i18n';
import { SurfaceHeader, backState } from '../../components/SurfaceHeader';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { HeadSearch } from '../../components/HeadSearch';
import { EmptyState, ErrorBanner, isRightRefusal, PermissionDenied, Skeleton } from '../../components/states';
import { IconButton } from '../../components/IconButton';
import { OverflowMenu } from '../../components/OverflowMenu';
import { BoxGrid, spanAmong } from '../../components/BoxGrid';
import type { Landing } from '../../components/workspace/useCornerPull';
import { EditItem, FaceSnapshot, Ghost, VisibilityToggle } from '../../components/EditItem';
import { ResetGlyph, UndoGlyph } from '../../components/icons';
import { tooltipConsumedEscape } from '../../components/Tooltip';
import { NotFound } from '../../app/NotFound';
import { NavIcon } from '../../app/nav-icons';
import { useRailOptional } from '../../app/nav-prefs';
import { LockMark } from '../../app/LockMark';
import { findAreaIn, isNavParent, NAV_RAIL, type AreaNode, type NavIconName, type NavItem } from '../../app/nav';
import { usePref, type PrefValue } from '../../lib/prefs';
import { useArriveLeave } from '../../lib/motion';
import { VAT_PERIOD_LABEL } from '../../lib/vatPeriodLabel';
import { moveSlotTo, toggleSlot } from '../Uebersicht/layout';
import { useAreaFigures, type AreaFigure, type AreaFiguresState } from './areaFigures';
import { canHaveFigure } from './figurePages';
import { areaArrangement, isArranged, isLarge, resizeTile, rowsOf, withArea, withStoredArea, withoutArea, type AreaSlot } from './areaLayout';
import { BankInboxFigure, FigureValue, SubLine } from './FigureFace';
import './GroupOverview.css';

/** One block of tiles: the area's own pages (no heading), or a nested parent's pages under its name. */
interface TileSection {
  key: string;
  heading: { labelKey: string; icon: NavIconName } | null;
  items: readonly NavItem[];
}

function sectionsOf(area: AreaNode): TileSection[] {
  if (area.kind === 'parent') return [{ key: area.navId, heading: null, items: area.items }];
  const own: NavItem[] = [];
  const nested: TileSection[] = [];
  for (const node of area.items) {
    if (isNavParent(node)) {
      nested.push({ key: node.navId, heading: { labelKey: node.labelKey, icon: node.icon }, items: node.children });
    } else {
      own.push(node);
    }
  }
  return [{ key: area.navId, heading: null, items: own }, ...nested].filter((s) => s.items.length > 0);
}

/** Case- and accent-tolerant match, so "uber" finds "Übersicht" and "MWST" finds "mwst". */
function fold(text: string): string {
  return text.toLocaleLowerCase('de-CH').normalize('NFD').replace(/[̀-ͯ]/g, '');
}

export interface GroupOverviewProps {
  /** The area to show; defaults to the `:groupId` route param. */
  areaId?: string;
  /** One short count or state per page navId ("3 offen"), where a caller can say it cheaply. */
  states?: Readonly<Record<string, string>>;
}

export function GroupOverview({ areaId, states }: GroupOverviewProps) {
  const t = useT();
  const params = useParams();
  const { pathname, search, state } = useLocation();
  const titleId = useId();
  const id = areaId ?? params.groupId ?? '';
  const railState = useRailOptional();
  const personal = railState?.rail;
  // start-1: a page this person cannot open has no tile; under `access.menu_by_role = padlock` its tile carries the padlock.
  const leftOut = railState === null || railState.showLocked ? null : railState.locked;
  const area = useMemo(
    () => (personal === undefined ? null : findAreaIn(personal, id)) ?? findAreaIn(NAV_RAIL, id),
    [personal, id],
  );
  const [query, setQuery] = useState('');
  const [editing, setEditing] = useState(false);
  const [announcement, setAnnouncement] = useState('');
  /** What the last reset replaced: its Rückgängig stands beside it in the menu, nothing announces it (S23, S24). */
  const [replaced, setReplaced] = useState<{ all: PrefValue } | null>(null);
  const rootRef = useRef<HTMLElement | null>(null);
  // A new area starts with an empty search and outside the edit mode: the last area's state is not this one's.
  useEffect(() => {
    setQuery('');
    setEditing(false);
    setReplaced(null);
  }, [id]);

  // D211: the figures switch and the person's arrangement of every area page.
  const [figuresPref, , figuresMeta] = usePref<string>('overview.area_figures');
  const figuresOn = figuresPref !== 'hidden';
  // Until the person's preferences answered, the switch may still turn out hidden: hold the read back.
  const prefsSettled = figuresMeta.status !== 'idle' && figuresMeta.status !== 'loading';
  const [layoutPref, setLayoutPref] = usePref<PrefValue>('area.layout');

  const sections = useMemo(
    () =>
      area === null
        ? []
        : sectionsOf(area)
            .map((s) => (leftOut === null ? s : { ...s, items: s.items.filter((i) => !leftOut.has(i.navId)) }))
            .filter((s) => s.items.length > 0),
    [area, leftOut],
  );
  const q = fold(query.trim());
  const matches = (item: NavItem): boolean => q === '' || fold(t(item.labelKey)).includes(q);

  if (area === null) return <NotFound />;

  const title = t(area.labelKey);
  // A direct link to an area without a page this person can open: the padlock, as each of its pages shows it.
  if (sections.length === 0) return railState?.rightsPending === true ? <Skeleton rows={4} /> : <PermissionDenied title={title} />;
  const arranged = sections.map((s) => ({ section: s, slots: areaArrangement(layoutPref, s.key, s.items.map((i) => i.navId)) }));
  const anyShown = arranged.some((a) => a.slots.some((slot) => (slot.on || editing) && a.section.items.some((i) => i.navId === slot.id && matches(i))));
  const from = backState(`${pathname}${search}`, title, state);
  const custom = sections.some((s) => isArranged(layoutPref, s.key));

  // Every change is laid on what is stored by then: the preference holds the arrangement of every area page.
  const writeArea = (key: string, menuIds: readonly string[], change: AreaChange, message: string): void => {
    void setLayoutPref((all) => withArea(all, key, change(areaArrangement(all, key, menuIds))));
    setAnnouncement(message);
    setReplaced(null);
  };
  const reset = (): void => {
    // What the way back puts back: read where the reset is laid on.
    const before: { all: PrefValue } = { all: layoutPref };
    void setLayoutPref((all) => {
      before.all = all;
      return sections.reduce<PrefValue>((now, s) => withoutArea(now, s.key), all);
    });
    setReplaced(before);
    setAnnouncement(t('groupOverview.edit.resetDone'));
  };
  const undo = (before: { all: PrefValue }): void => {
    void setLayoutPref((all) => sections.reduce<PrefValue>((now, s) => withStoredArea(now, before.all, s.key), all));
    setReplaced(null);
    setAnnouncement(t('dashboard.edit.undone'));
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
    if (event.key !== 'Escape' || event.defaultPrevented || tooltipConsumedEscape(event) || !editing) return;
    event.preventDefault();
    stopEditing();
  };

  const actions = (
    <>
      <HeadSearch value={query} onChange={setQuery} label={t('groupOverview.search', { area: title })} />
      <IconButton
        icon={editing ? 'done' : 'customize'}
        context={t(editing ? 'groupOverview.edit.done' : 'groupOverview.edit.customize')}
        data-edit-toggle=""
        aria-pressed={editing}
        onClick={editing ? stopEditing : startEditing}
      />
      {editing ? (
        <OverflowMenu
          icon="more"
          quiet
          label={t('groupOverview.edit.more', { area: title })}
          tooltip={t('groupOverview.edit.moreTip')}
          items={[
            { key: 'reset', label: t('groupOverview.edit.reset'), glyph: <ResetGlyph size={16} />, onSelect: reset, disabled: !custom },
            ...(replaced === null ? [] : [{ key: 'undo', label: t('dashboard.edit.undo'), glyph: <UndoGlyph size={16} />, onSelect: () => undo(replaced) }]),
          ]}
        />
      ) : null}
    </>
  );

  return (
    <section
      className={['group-overview', editing ? 'is-editing' : ''].filter(Boolean).join(' ')}
      aria-labelledby={titleId}
      ref={rootRef}
      onKeyDown={onRootKeyDown}
    >
      <SurfaceHeader
        title={title}
        titleId={titleId}
        help={<SurfaceHelp surface="GroupOverview" />}
        actions={actions}
        settingsHref="/my-settings"
        settingsContext={t('groupOverview.settings')}
      />
      {!anyShown ? (
        <EmptyState filtered={{ onClear: () => setQuery('') }} />
      ) : (
        arranged.map(({ section, slots }) => (
          <AreaSection
            key={section.key}
            section={section}
            label={section.heading === null ? title : t(section.heading.labelKey)}
            slots={slots}
            matches={matches}
            figuresOn={figuresOn}
            prefsSettled={prefsSettled}
            editing={editing}
            from={from}
            states={states}
            rootRef={rootRef}
            onWrite={(change, message) => writeArea(section.key, section.items.map((i) => i.navId), change, message)}
          />
        ))
      )}
      <p className="visually-hidden" aria-live="polite">
        {announcement}
      </p>
    </section>
  );
}

/** The columns of the page, the least width of a tile, and how high one is, in px (`GroupOverview.css`). */
const TILE_COLUMNS = 4;
const TILE_MIN = 220;
const HIGH = { large: 136, small: 52, plain: 72 };

/** One change to the tiles of an area, whatever stands there when it is laid on. */
type AreaChange = (slots: readonly AreaSlot[]) => AreaSlot[];

interface AreaSectionProps {
  section: TileSection;
  label: string;
  slots: AreaSlot[];
  matches: (item: NavItem) => boolean;
  figuresOn: boolean;
  prefsSettled: boolean;
  editing: boolean;
  from: ReturnType<typeof backState>;
  states: Readonly<Record<string, string>> | undefined;
  rootRef: RefObject<HTMLElement | null>;
  onWrite: (change: AreaChange, message: string) => void;
}

/** Where a tile leads: its page, and on the MWST page exactly the period the figure stands for. */
function figureHref(item: { path: string; navId: string }, figure: AreaFigure | null): string {
  const period = item.navId !== 'mwst' ? undefined : (figure?.sub?.period ?? (figure?.value.kind === 'period' ? figure.value.period : undefined));
  return period === undefined || !VAT_PERIOD_LABEL.test(period) ? item.path : `${item.path}?period=${encodeURIComponent(period)}`;
}

/** Whether a page shows a figure: the answer's, or, while the read is in flight, whether it can carry one. */
function figureState(figures: AreaFiguresState, area: string, navId: string): { figure: AreaFigure | null; expected: boolean } {
  if (figures.status === 'ready') {
    const figure = figures.figures.get(navId) ?? null;
    return { figure, expected: figure !== null };
  }
  if (figures.status === 'loading') return { figure: null, expected: canHaveFigure(area, navId) };
  return { figure: null, expected: false };
}

/** One area's tiles (the page's own, or a nested parent's): its figures, its large row and its compact row. */
function AreaSection({ section, label, slots, matches, figuresOn, prefsSettled, editing, from, states, rootRef, onWrite }: AreaSectionProps) {
  const t = useT();
  const figures = useAreaFigures(section.key, figuresOn, prefsSettled);
  const loading = figuresOn && figures.status === 'loading';
  const byId = useMemo(() => new Map(section.items.map((item) => [item.navId, item])), [section.items]);
  const refocus = useRef<HTMLElement | null>(null);
  const largeRef = useRef<HTMLElement | null>(null);
  const smallRef = useRef<HTMLElement | null>(null);
  /** The tile whose corner had the focus when its size sent it to the other grid, until it stands there. */
  const recorner = useRef<{ id: string; large: boolean } | null>(null);

  const view = slots.flatMap((slot) => {
    const item = byId.get(slot.id);
    if (item === undefined || !matches(item) || (!slot.on && !editing)) return [];
    const { figure, expected } = figureState(figures, section.key, slot.id);
    return [{ slot, item, figure, expected, large: isLarge(slot, figuresOn && expected) }];
  });
  const cornerOf = (navId: string): HTMLElement | null => rootRef.current?.querySelector<HTMLElement>(`[data-slot="${navId}"] .wsp-corner__grip`) ?? null;

  // After a tile moved, the control that moved it keeps the focus (a reorder can move its node).
  useEffect(() => {
    const el = refocus.current;
    refocus.current = null;
    if (el !== null && el.isConnected && document.activeElement !== el) el.focus();
    const to = recorner.current;
    if (to === null || view.find((v) => v.slot.id === to.id)?.large !== to.large) return;
    recorner.current = null;
    if (document.activeElement === document.body) cornerOf(to.id)?.focus();
  });

  const largeRow = view.filter((v) => v.large);
  const smallRow = view.filter((v) => !v.large);

  useArriveLeave(largeRef, largeRow.map((v) => `${v.slot.id}:${v.slot.on ? 1 : 0}${v.slot.c ?? ''}`));
  useArriveLeave(smallRef, smallRow.map((v) => `${v.slot.id}:${v.slot.on ? 1 : 0}${v.slot.c ?? ''}`));

  if (view.length === 0) return null;

  const nameOf = (navId: string): string => t(byId.get(navId)?.labelKey ?? navId);
  const moved = (navId: string, row: readonly { slot: AreaSlot }[], next: readonly AreaSlot[]): string => {
    const order = next.filter((s) => row.some((r) => r.slot.id === s.id));
    return t('dashboard.edit.announce.moved', { name: nameOf(navId), position: order.findIndex((s) => s.id === navId) + 1, count: order.length });
  };
  /** A move by one place within its row (the Mehr moves and Alt+Arrow). */
  const move = (row: readonly { slot: AreaSlot }[], index: number, delta: -1 | 1): void => {
    const here = row[index];
    const neighbour = row[index + delta];
    if (here === undefined || neighbour === undefined) return;
    refocus.current = document.activeElement as HTMLElement | null;
    const change: AreaChange = (is) => moveSlotTo(is, here.slot.id, neighbour.slot.id);
    onWrite(change, moved(here.slot.id, row, change(slots)));
  };
  const drop = (row: readonly { slot: AreaSlot }[]) => (navId: string, overId: string): void => {
    const change: AreaChange = (is) => moveSlotTo(is, navId, overId);
    onWrite(change, moved(navId, row, change(slots)));
  };
  const toggle = (slot: AreaSlot): void =>
    onWrite((is) => (is.find((s) => s.id === slot.id)?.on === slot.on ? toggleSlot(is, slot.id) : [...is]), t(slot.on ? 'dashboard.edit.announce.hidden' : 'dashboard.edit.announce.shown', { name: nameOf(slot.id) }));
  const resize = (slot: AreaSlot, largeNow: boolean, to: { w: number | null; h: number }, words: string): void => {
    // Only a corner that has the focus keeps it: a pull with the pointer gives it none.
    recorner.current = to.h === rowsOf(largeNow) || document.activeElement !== cornerOf(slot.id) ? null : { id: slot.id, large: !largeNow };
    onWrite((is) => resizeTile(is, slot.id, to, largeNow), t('dashboard.edit.announce.sized', { name: nameOf(slot.id), size: words }));
  };

  const overlayOf = (navId: string): ReactNode => {
    const face = rootRef.current?.querySelector(`[data-slot="${navId}"] .uebersicht-item__face`);
    return face === null || face === undefined ? null : <FaceSnapshot face={face} />;
  };

  const boxOf = (v: { slot: AreaSlot }) => ({ own: 1 as const, ...(v.slot.c === undefined ? {} : { c: v.slot.c }) });
  const boxesOf = (row: typeof view) => row.map((v) => ({ id: v.slot.id, ...boxOf(v) }));
  /** Large and small tiles stand in a grid each: what the outline shows is the place in the other one. */
  const lands = (v: (typeof view)[number]): Landing => (to, width) => {
    const large = to.h > 1;
    if (large === v.large) return null;
    const there = view.filter((x) => x === v || x.large === large).map((x) => (x === v && to.w !== null ? { ...x, slot: { ...x.slot, c: to.w } } : x));
    return { span: spanAmong(v.slot.id, boxesOf(there), width, TILE_MIN, TILE_COLUMNS), height: large ? HIGH.large : figuresOn ? HIGH.small : HIGH.plain };
  };

  const mode = editing ? 'editing' : 'rest';
  const tile = (row: typeof view, v: (typeof view)[number], index: number): ReactNode => {
    const name = t(v.item.labelKey);
    const state = states?.[v.item.navId];
    const head = (
      <span className="group-tile-top">
        <span className="group-tile-icon" aria-hidden="true">
          <NavIcon name={v.item.icon ?? 'overview'} size={20} />
        </span>
        <span className="group-tile-name">{name}</span>
        <LockMark navId={v.item.navId} className="lock-mark" />
        {state !== undefined ? <span className="group-tile-state t-num">{state}</span> : null}
      </span>
    );
    let body: ReactNode = null;
    if (v.large && figuresOn) {
      body = (
        <span className="group-tile-body">
          {v.figure !== null ? (
            <>
              {v.item.navId === 'bank-inbox' ? (
                // D276: the Bankzeilen tile leads with the menu's figure and its words.
                <BankInboxFigure figure={v.figure} />
              ) : (
                <>
                  <FigureValue figure={v.figure} />
                  <SubLine sub={v.figure.sub} />
                </>
              )}
            </>
          ) : loading && v.expected ? (
            // The figure's room, held while the read is in flight: nothing moves when it lands.
            <span className="group-tile-placeholder" aria-hidden="true">
              <span />
              <span />
            </span>
          ) : null}
        </span>
      );
    }
    const face =
      editing && !v.slot.on ? (
        <Ghost name={name} />
      ) : (
        <Link
          className={['group-tile', 'panel', 'panel--interactive', v.large ? 'group-tile--large' : 'group-tile--small', figuresOn ? '' : 'is-plain'].filter(Boolean).join(' ')}
          to={figureHref(v.item, v.figure)}
          state={from}
          aria-busy={v.large && loading && v.expected ? true : undefined}
        >
          {head}
          {body}
        </Link>
      );
    return (
      <EditItem
        key={v.slot.id}
        id={v.slot.id}
        name={name}
        mode={mode}
        as="li"
        index={index}
        count={row.length}
        onMove={(delta) => move(row, index, delta)}
        ghost={editing && !v.slot.on}
        size={{ ...boxOf(v), r: rowsOf(v.large) }}
        // Large shows the figure: a page without one has nothing more to show, so it takes a width only.
        most={v.large || (figuresOn && v.expected) ? 2 : 1}
        rowPx={HIGH.large - HIGH.small}
        lands={lands(v)}
        onSize={(to, words) => resize(v.slot, v.large, to, words)}
        tools={<VisibilityToggle name={name} on={v.slot.on} onToggle={() => toggle(v.slot)} />}
      >
        {face}
      </EditItem>
    );
  };

  return (
    <div className="group-overview-section">
      {section.heading !== null && (
        <h2 className="group-overview-heading">
          <NavIcon name={section.heading.icon} size={16} />
          <span>{label}</span>
        </h2>
      )}
      {/* The figures of the area could not be read: plain tiles alone would look as if there were none. A role that may not
          read them sees the tiles only. */}
      {figuresOn && figures.status === 'error' && !isRightRefusal(figures.error) && (
        <ErrorBanner error={figures.error} context="read" onRetry={figures.retry} />
      )}
      {largeRow.length > 0 ? (
        <BoxGrid
          boxes={boxesOf(largeRow)}
          min={TILE_MIN}
          cap={TILE_COLUMNS}
          ids={largeRow.map((v) => v.slot.id)}
          onReorder={drop(largeRow)}
          className="group-overview-grid group-overview-grid--large"
          strategy="rect"
          ariaLabel={label}
          renderOverlay={overlayOf}
          overlayClassName="uebersicht-overlay"
          touch="longPress"
          listRef={largeRef}
        >
          {largeRow.map((v, i) => tile(largeRow, v, i))}
        </BoxGrid>
      ) : null}
      {smallRow.length > 0 ? (
        <BoxGrid
          boxes={boxesOf(smallRow)}
          min={TILE_MIN}
          cap={TILE_COLUMNS}
          ids={smallRow.map((v) => v.slot.id)}
          onReorder={drop(smallRow)}
          className={['group-overview-grid', 'group-overview-grid--small', figuresOn ? '' : 'is-plain'].filter(Boolean).join(' ')}
          strategy="rect"
          ariaLabel={largeRow.length > 0 ? `${label}: ${t('groupOverview.pages')}` : label}
          renderOverlay={overlayOf}
          overlayClassName="uebersicht-overlay"
          touch="longPress"
          listRef={smallRef}
        >
          {smallRow.map((v, i) => tile(smallRow, v, i))}
        </BoxGrid>
      ) : null}
    </div>
  );
}

export default GroupOverview;
