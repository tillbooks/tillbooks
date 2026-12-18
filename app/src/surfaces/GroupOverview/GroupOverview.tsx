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
 * `EditItem`): drag or Alt+Arrow or the Mehr moves, hide (a ghost to bring back), large or small; every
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
import { FilterBar } from '../../components/FilterBar';
import { EmptyState } from '../../components/states';
import { IconButton } from '../../components/IconButton';
import { OverflowMenu } from '../../components/OverflowMenu';
import { ActionFeedback } from '../../components/ActionFeedback';
import { SortableList } from '../../components/SortableList';
import { EditItem, FaceSnapshot, Ghost, VisibilityToggle } from '../../components/EditItem';
import { ResetGlyph } from '../../components/icons';
import { tooltipConsumedEscape } from '../../components/Tooltip';
import { NotFound } from '../../app/NotFound';
import { NavIcon } from '../../app/nav-icons';
import { useRailOptional } from '../../app/nav-prefs';
import { findAreaIn, isNavParent, NAV_RAIL, type AreaNode, type NavIconName, type NavItem } from '../../app/nav';
import { usePref, type PrefValue } from '../../lib/prefs';
import { useArriveLeave } from '../../lib/motion';
import { moveSlotTo, toggleSlot } from '../Uebersicht/layout';
import { useAreaFigures, type AreaFigure, type AreaFiguresState } from './areaFigures';
import { canHaveFigure } from './figurePages';
import { areaArrangement, isArranged, isLarge, largeColumns, toggleSize, withArea, withoutArea, type AreaSlot } from './areaLayout';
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
  const { pathname, search } = useLocation();
  const titleId = useId();
  const id = areaId ?? params.groupId ?? '';
  const personal = useRailOptional()?.rail;
  const area = useMemo(
    () => (personal === undefined ? null : findAreaIn(personal, id)) ?? findAreaIn(NAV_RAIL, id),
    [personal, id],
  );
  const [query, setQuery] = useState('');
  const [editing, setEditing] = useState(false);
  const [announcement, setAnnouncement] = useState('');
  const [feedback, setFeedback] = useState<{ message: string; undo: PrefValue } | null>(null);
  const rootRef = useRef<HTMLElement | null>(null);
  // A new area starts with an empty search and outside the edit mode: the last area's state is not this one's.
  useEffect(() => {
    setQuery('');
    setEditing(false);
    setFeedback(null);
  }, [id]);

  // D211: the figures switch and the person's arrangement of every area page.
  const [figuresPref, , figuresMeta] = usePref<string>('overview.area_figures');
  const figuresOn = figuresPref !== 'hidden';
  // Until the person's preferences answered, the switch may still turn out hidden: hold the read back.
  const prefsSettled = figuresMeta.status !== 'idle' && figuresMeta.status !== 'loading';
  const [layoutPref, setLayoutPref] = usePref<PrefValue>('area.layout');

  const sections = useMemo(() => (area === null ? [] : sectionsOf(area)), [area]);
  const q = fold(query.trim());
  const matches = (item: NavItem): boolean => q === '' || fold(t(item.labelKey)).includes(q);

  if (area === null) return <NotFound />;

  const title = t(area.labelKey);
  const arranged = sections.map((s) => ({ section: s, slots: areaArrangement(layoutPref, s.key, s.items.map((i) => i.navId)) }));
  const anyShown = arranged.some((a) => a.slots.some((slot) => (slot.on || editing) && a.section.items.some((i) => i.navId === slot.id && matches(i))));
  const from = backState(`${pathname}${search}`, title);
  const custom = sections.some((s) => isArranged(layoutPref, s.key));

  const write = (next: PrefValue, message: string): void => {
    void setLayoutPref(next);
    setAnnouncement(message);
    setFeedback(null);
  };
  const writeArea = (key: string, slots: readonly AreaSlot[], message: string): void => write(withArea(layoutPref, key, slots), message);
  const reset = (): void => {
    const before = layoutPref;
    let next: unknown = layoutPref;
    for (const s of sections) next = withoutArea(next, s.key);
    void setLayoutPref(next as PrefValue);
    setFeedback({ message: t('groupOverview.edit.resetDone'), undo: before });
    setAnnouncement(t('groupOverview.edit.resetDone'));
  };
  const undo = (before: PrefValue): void => {
    void setLayoutPref(before);
    setFeedback(null);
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
          items={[{ key: 'reset', label: t('groupOverview.edit.reset'), glyph: <ResetGlyph size={16} />, onSelect: reset, disabled: !custom }]}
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
        toolbar={
          <FilterBar
            searchValue={query}
            onSearchChange={setQuery}
            searchLabel={t('groupOverview.search', { area: title })}
            searchPlaceholder={t('groupOverview.searchPlaceholder')}
          />
        }
      />
      {feedback !== null ? (
        <ActionFeedback tone="success" message={feedback.message} className="group-overview-feedback">
          <button type="button" className="btn btn--ghost btn--sm" onClick={() => undo(feedback.undo)}>
            {t('dashboard.edit.undo')}
          </button>
        </ActionFeedback>
      ) : null}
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
            onWrite={(next, message) => writeArea(section.key, next, message)}
          />
        ))
      )}
      <p className="visually-hidden" aria-live="polite">
        {announcement}
      </p>
    </section>
  );
}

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
  onWrite: (slots: AreaSlot[], message: string) => void;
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

  // After a tile moved, the control that moved it keeps the focus (a reorder can move its node).
  useEffect(() => {
    const el = refocus.current;
    refocus.current = null;
    if (el !== null && el.isConnected && document.activeElement !== el) el.focus();
  });

  const view = slots.flatMap((slot) => {
    const item = byId.get(slot.id);
    if (item === undefined || !matches(item) || (!slot.on && !editing)) return [];
    const { figure, expected } = figureState(figures, section.key, slot.id);
    return [{ slot, item, figure, expected, large: isLarge(slot, figuresOn && expected) }];
  });
  const largeRow = view.filter((v) => v.large);
  const smallRow = view.filter((v) => !v.large);

  useArriveLeave(largeRef, largeRow.map((v) => `${v.slot.id}:${v.slot.on ? 1 : 0}`));
  useArriveLeave(smallRef, smallRow.map((v) => `${v.slot.id}:${v.slot.on ? 1 : 0}`));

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
    const next = moveSlotTo(slots, here.slot.id, neighbour.slot.id);
    onWrite(next, moved(here.slot.id, row, next));
  };
  const drop = (row: readonly { slot: AreaSlot }[]) => (navId: string, overId: string): void => {
    const next = moveSlotTo(slots, navId, overId);
    onWrite(next, moved(navId, row, next));
  };
  const toggle = (slot: AreaSlot): void =>
    onWrite(toggleSlot(slots, slot.id), t(slot.on ? 'dashboard.edit.announce.hidden' : 'dashboard.edit.announce.shown', { name: nameOf(slot.id) }));
  const resize = (slot: AreaSlot, largeNow: boolean): void =>
    onWrite(toggleSize(slots, slot.id, largeNow), t(largeNow ? 'groupOverview.edit.announce.small' : 'groupOverview.edit.announce.large', { name: nameOf(slot.id) }));

  const overlayOf = (navId: string): ReactNode => {
    const face = rootRef.current?.querySelector(`[data-slot="${navId}"] .uebersicht-item__face`);
    return face === null || face === undefined ? null : <FaceSnapshot face={face} />;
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
          to={v.item.path}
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
        tools={
          <>
            <VisibilityToggle name={name} on={v.slot.on} onToggle={() => toggle(v.slot)} />
            <IconButton
              icon="resize"
              small
              context={t(v.large ? 'groupOverview.edit.small' : 'groupOverview.edit.large', { name })}
              aria-pressed={v.large}
              onClick={() => resize(v.slot, v.large)}
            />
          </>
        }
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
      {largeRow.length > 0 ? (
        <SortableList
          ids={largeRow.map((v) => v.slot.id)}
          onReorder={drop(largeRow)}
          className="group-overview-grid group-overview-grid--large"
          strategy="rect"
          style={{ ['--area-cols' as string]: largeColumns(largeRow.length) }}
          ariaLabel={label}
          renderOverlay={overlayOf}
          overlayClassName="uebersicht-overlay"
          touch="longPress"
          listRef={largeRef}
        >
          {largeRow.map((v, i) => tile(largeRow, v, i))}
        </SortableList>
      ) : null}
      {smallRow.length > 0 ? (
        <SortableList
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
        </SortableList>
      ) : null}
    </div>
  );
}

export default GroupOverview;
