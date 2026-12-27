/**
 * SurfaceHeader: the one page header for a Studio surface (D118 B2).
 *
 * Every surface hand-rolled `<div className="<name>-head">` with an `<h1>`, an inline `SurfaceHelp`
 * and a right-aligned action slot, and several repeated that `<h1>` verbatim across their loading,
 * empty and error branches. This is that block once: a title (the surface's accessible name via an
 * optional id), an optional subtitle, an inline help slot, and an actions slot pinned right.
 *
 * It is sticky at the top of the scrolling main, so the title and the primary action stay in view as
 * a long surface scrolls, and it is density-aware through the shared tokens. It pins flush under
 * main's opaque top-padding mask (global.css), and shows a hairline only once content has scrolled
 * under it (`data-stuck`). It renders regardless of
 * the surface's state, so the title stops being copy-pasted into every early return.
 *
 * TWO SLOTS OF THE CALM STUDIO (D201 point 6, D204 "Find it, then act"):
 *   - `back`: a page reached by drilling down shows a back chevron with the origin's name
 *     ("‹ Übersicht"). By default it is fed by the navigation state: whoever navigates into a page
 *     passes `state: backState(path, label)` (a tile, a KPI, a row), and every SurfaceHeader below it
 *     shows the way back without the surface wiring anything. `back` overrides it with an explicit
 *     target, `back={false}` suppresses it.
 *   - `settingsHref`: one settings icon (the vocabulary's Einstellungen gear) in the header's action
 *     slot, opening the settings section that governs the page.
 */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useInRouterContext, useLocation, useNavigate } from 'react-router-dom';

import { AgentButton } from '../app/agent/AgentButton';
import { useAgentContext, useAgentPage, useAgentSees } from '../app/agent/store';
import { useT } from '../i18n';
import { isCut } from '../lib/useCut';
import { PHONE, useMedia } from '../lib/useMedia';
import { HintsChip, type Hint } from './HintsChip';
import { IconButton } from './IconButton';
import { ChevronRightGlyph } from './icons';
import { noticeSlotRef } from './noticeSlot';
import { plainNumber } from '../lib/plainNumber';
import { PageExplain } from './PageExplain';
import type { PageExplainKey } from './pageExplains';
import { SurfaceAbout } from './SurfaceHelp';
import { Tooltip } from './Tooltip';
import './SurfaceHeader.css';

/** Where a drilled page came from: the path to go back to and the name of that page. */
export interface BackFrom {
  path: string;
  label: string;
  /** Where that page itself was opened from, so its own way back stands again after the return. */
  from?: BackFrom;
}

/** Two pages that link to each other add a step each time: older ones are forgotten. */
const STEPS = 5;

/** The navigation state that gives the next page its back chevron: `navigate(to, { state: backState(...) })`; `here` is the state of the page the link stands on. */
export function backState(path: string, label: string, here?: unknown): { from: BackFrom } {
  const before = backFromState(here, STEPS - 1);
  return { from: before === null ? { path, label } : { path, label, from: before } };
}

/** The same for the page a link stands on, as its address is now: `<Link to={…} state={useBackHere(t('…title'))}>`. */
export function useBackHere(label: string): { from: BackFrom } {
  const { pathname, search, state } = useLocation();
  return backState(`${pathname}${search}`, label, state);
}

/** Read a `BackFrom` out of a router location state, defensively: anything else reads as none. */
export function backFromState(state: unknown, steps = STEPS): BackFrom | null {
  if (steps === 0 || state === null || typeof state !== 'object') return null;
  const from = (state as { from?: unknown }).from;
  if (from === null || typeof from !== 'object') return null;
  const { path, label } = from as { path?: unknown; label?: unknown };
  if (typeof path !== 'string' || !path.startsWith('/') || typeof label !== 'string' || label === '') return null;
  const before = backFromState(from, steps - 1);
  return before === null ? { path, label } : { path, label, from: before };
}

export interface SurfaceHeaderProps {
  /** The surface title. Sentence case, one ink (design law). */
  title: string;
  /** An id for the `<h1>`, so the surface `<section>` can point `aria-labelledby` at it. */
  titleId?: string;
  /**
   * The links of the page's area (`KreditorenNav`), in the title's place: the current one says what the page is, so the title
   * itself is only read out. On a phone the title stays and the links are the row under it.
   */
  nav?: ReactNode;
  /** One visible line under the title, for a FACT only: a period, a method, an amount, a state, a name (S15). */
  subtitle?: string;
  /**
   * A sentence that explains the page: never a line, it stands behind the page's own (?) beside the title, before what that
   * says already; without a `help` it brings the (?) itself.
   */
  about?: PageExplainKey;
  /** An inline help affordance beside the title, e.g. the shared `<SurfaceHelp surface=... />`. */
  help?: ReactNode;
  /** US-G00.17: a menu that belongs to the title (the views of the list): it stands right after the name, and the name opens it too. */
  titleMenu?: ReactNode;
  /** D216 B1: one status chip beside the title and its help (Bank's balance check), never a line of its own. */
  titleAside?: ReactNode;
  /**
   * The action slot, pinned to the right. One primary action at most, secondary and overflow to its
   * left, per the design law. Capability-gated by the caller (hide, never show-then-reject).
   */
  actions?: ReactNode;
  /** D187: how many rows a list holds, quiet beside the title ("Belege 128"). */
  count?: number;
  /** D262 round 3: while a filter hides rows, the count reads "n von N" (`count` von `countOf`). */
  countOf?: number;
  /** D187 (the owner's pick "Hinweise A"): the page's notices, folded into one "N Hinweise" chip. */
  hints?: readonly Hint[];
  /**
   * D187 (the owner's pick "Berichte A"): a second row inside the sticky header, for a report's period,
   * its filters, or a list's search and filter chips, so they stay in view while the result scrolls.
   */
  toolbar?: ReactNode;
  /**
   * D201: the back chevron. Omitted, it follows the navigation state (`backState`); an explicit
   * `{ path, label }` overrides it; `false` shows none.
   */
  back?: BackFrom | false;
  /**
   * D324 (COMPONENTS.md block 3): the head of a record, on ONE line: the way back, `lead` (the neighbours and the search),
   * then the name. `name`: `heading` where the page shows no name of its own, `copy` once the page's own large name has
   * scrolled away, `none` while it is in view (the name keeps its room, so nothing in the line moves).
   */
  record?: { lead: ReactNode; name: 'heading' | 'copy' | 'none'; /** What the agent's line on top calls the record; the title where it is left out. */ says?: string; /** Which record it is: the agent's answers go when another one opens. */ id?: string };
  /** While rows are ticked: what one can do with them, in the place of the title and the actions. The title stays for a reader. */
  instead?: ReactNode;
  /** D204: the page's settings section; renders one settings icon button at the end of the actions. */
  settingsHref?: string;
  /** What the settings icon opens, its tooltip's second line. Defaults to "Für diese Seite". */
  settingsContext?: string;
}

/** The state the back chevron hands the page it returns to: that page stands where it was left (`ScrollKeeper`). */
export function returnTo(from: BackFrom): { returned: true; from?: BackFrom } {
  return from.from === undefined ? { returned: true } : { returned: true, from: from.from };
}

/** Where the page on screen was opened from, for a head that draws its own arrow; null when it was opened by itself. */
export function useWayBack(): BackFrom | null {
  return backFromState(useLocation().state);
}

/** The back chevron: a real link with the origin's name beside the glyph, never a glyph alone. */
function BackLink({ from }: { from: BackFrom }) {
  const t = useT();
  return (
    <Link className="surface-header-back" to={from.path} state={returnTo(from)} aria-label={t('surfaceHeader.back', { label: from.label })}>
      <ChevronRightGlyph size={16} className="surface-header-back-glyph" />
      <span>{from.label}</span>
    </Link>
  );
}

/** The back chevron fed by the navigation state, only inside a router. */
function StateBackLink() {
  const location = useLocation();
  const from = backFromState(location.state);
  return from === null ? null : <BackLink from={from} />;
}

/** The settings icon: the vocabulary's gear, navigating to the page's settings section. */
function SettingsButton({ href, context }: { href: string; context?: string }) {
  const t = useT();
  const navigate = useNavigate();
  return <IconButton icon="settings" context={context ?? t('surfaceHeader.settingsContext')} onClick={() => navigate(href)} />;
}

/** D262: «n von N» while a list's heads hide rows; its own component, so the words load only when it shows. On a phone the
 *  number found stands alone, as the one row has room for no more; a reader still hears both. */
function CountWords({ shown, total }: { shown: number; total: number }) {
  return <>{useT()('headerFilter.rows', { shown: plainNumber(shown), total: plainNumber(total) })}</>;
}

function CountOf({ shown, total, phone }: { shown: number; total: number; phone: boolean }) {
  const words = <CountWords shown={shown} total={total} />;
  if (!phone) return words;
  return (
    <>
      <span aria-hidden="true">{plainNumber(shown)}</span>
      <span className="visually-hidden">{words}</span>
    </>
  );
}

function AboutHint({ title, about }: { title: string; about: PageExplainKey }) {
  const t = useT();
  return <PageExplain of={about} help={{ label: t('help.surface', { title }), title }} />;
}

export function SurfaceHeader({
  title,
  titleId,
  nav,
  subtitle,
  about,
  help,
  titleMenu,
  titleAside,
  actions,
  count,
  countOf,
  hints,
  toolbar,
  back,
  record,
  instead,
  settingsHref,
  settingsContext,
}: SurfaceHeaderProps) {
  const inRouter = useInRouterContext();
  const headerRef = useRef<HTMLElement>(null);
  const phone = useMedia(PHONE);
  // Round 2412-3: the agent knows the page one is on, and the record where the head is a record's. On a record the page is
  // the list one came from, which the way back names.
  // One button per page: where a page draws a second head, or a head stands in a dialog, the first one of the page has it.
  const [leads, setLeads] = useState(true);
  useLayoutEffect(() => {
    const own = headerRef.current;
    if (own === null) return;
    const heads = own.closest('main')?.querySelectorAll('.surface-header');
    setLeads(own.closest('[role=dialog], dialog, .detail-drawer') === null && (heads === undefined || heads[0] === own));
  });
  const hasAgent = useAgentContext()?.button === true && leads;
  const listName = record === undefined || back === undefined || back === false ? null : back.label;
  useAgentPage(leads ? (listName ?? title) : null);
  useAgentSees('record', !leads || record === undefined || listName === null ? null : record.says !== undefined && record.says !== '' ? record.says : title, record?.id);

  // On a phone the title gives way last (SurfaceHeader.css). Where it would be cut, or the name of the view that stands in
  // its place, the count leaves the row first, whole: half a number would be another number. A reader still hears it. What
  // left the row or is cut stands in the name's words on hover, focus or a long press.
  const [away, setAway] = useState<{ words: string; count: boolean } | null>(null);
  const nameRef = useRef<HTMLSpanElement>(null);
  const lookRef = useRef(() => {
    const name = nameRef.current;
    const header = headerRef.current;
    if (name === null || header === null) return;
    const words = [...name.querySelectorAll<HTMLElement>('.surface-header-title, .view-names__words')].filter((el) => el.clientWidth > 1);
    header.removeAttribute('data-count-away');
    let cut = words.find(isCut);
    const count = cut !== undefined && header.querySelector('.surface-header-count') !== null;
    if (count) {
      header.setAttribute('data-count-away', '');
      cut = words.find(isCut);
    }
    const said = (cut ?? words.at(-1))?.textContent ?? '';
    setAway((was) => (cut === undefined && !count ? null : was?.words === said && was.count === count ? was : { words: said, count }));
  });
  const oneRow = phone && record === undefined;
  useLayoutEffect(() => {
    if (oneRow) lookRef.current();
  });
  useLayoutEffect(() => {
    if (!oneRow || nameRef.current === null || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(() => lookRef.current());
    observer.observe(nameRef.current);
    // With the count out of the row the name may have all it asks for, and only the row says when there is room again.
    if (headerRef.current !== null) observer.observe(headerRef.current);
    return () => observer.disconnect();
  }, [oneRow]);

  // S1 (N5 sweep): the sticky DataTable thead and this sticky header live in the ONE .frame>main
  // scroll region, so the thead must stick just BELOW the header or the opaque header hides the
  // column labels on every list surface. Publish the header's ACTUAL rendered height as
  // --surface-header-height on the scroll region, so the thead offset (DataTable.css:
  // `top: var(--surface-header-height, 0px)`) is always exact: it tracks a subtitle, the density
  // toggle and a wrapped title with no per-surface tuning and no magic number. A layout effect sets
  // it BEFORE the first paint, so there is no collision flash; a ResizeObserver keeps it current
  // across density and viewport changes. Guarded for jsdom (no layout, no ResizeObserver).
  useLayoutEffect(() => {
    const header = headerRef.current;
    if (header === null) return;
    // The header always renders inside <main> (the Shell scroll region); documentElement is a
    // defensive fallback so a header mounted elsewhere still publishes somewhere its thead inherits.
    const scope: HTMLElement = header.closest('main') ?? document.documentElement;
    const publish = (): void => {
      const measured = header.offsetHeight;
      if (measured > 0) scope.style.setProperty('--surface-header-height', `${measured}px`);
    };
    publish();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(publish);
    observer?.observe(header);
    return () => {
      observer?.disconnect();
      scope.style.removeProperty('--surface-header-height');
    };
  }, []);

  // The scrolled-state hairline (P6). At rest the header carries no border; once it is PINNED and
  // content has scrolled under it, `data-stuck` turns on one --t-border hairline (SurfaceHeader.css).
  // Pinned means the header's top sits at the scroll region's padding edge, where `top: 0` holds it,
  // and the region has scrolled. A banner above the header delays that until the banner has gone, so
  // the line never appears over content that is still above the header. A passive scroll listener,
  // coalesced to one read per frame, and nothing for jsdom to trip over: without layout every rect
  // is zero, so there the attribute follows scrollTop alone.
  const [stuck, setStuck] = useState(false);
  useEffect(() => {
    const header = headerRef.current;
    const scroller = header?.closest('main') ?? null;
    if (header === null || scroller === null) return;
    const raf = typeof window.requestAnimationFrame === 'function';
    let frame = 0;
    const measure = (): void => {
      frame = 0;
      const paddingTop = parseFloat(window.getComputedStyle(scroller).paddingTop) || 0;
      const edge = scroller.getBoundingClientRect().top + scroller.clientTop + paddingTop;
      setStuck(scroller.scrollTop > 0 && header.getBoundingClientRect().top <= edge + 0.5);
    };
    const onScroll = (): void => {
      if (!raf) measure();
      else if (frame === 0) frame = window.requestAnimationFrame(measure);
    };
    measure();
    scroller.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      scroller.removeEventListener('scroll', onScroll);
      if (frame !== 0) window.cancelAnimationFrame(frame);
    };
  }, []);

  // D216 U1, amended 16.12.2026: when the row's own parts (the title, an in-row toolbar such as the Übersicht's period,
  // the actions) leave no room for the notice, the notice takes its own line under the title row WITH its words (a
  // question or a version without its words means nothing, owner 16.12.2026). It goes back into the row once its full
  // width fits there again. A phone puts the notice on its own strip anyway.
  const [noticeCompact, setNoticeCompact] = useState(false);
  const compactRef = useRef(false);
  const fullChipWidth = useRef(0);
  useLayoutEffect(() => {
    const header = headerRef.current;
    const slot = header?.querySelector<HTMLElement>(':scope > .surface-header-notice') ?? null;
    if (header === null || slot === null || typeof window.matchMedia !== 'function') return;
    const set = (next: boolean): void => {
      if (compactRef.current === next) return;
      compactRef.current = next;
      setNoticeCompact(next);
    };
    const check = (): void => {
      const chip = slot.firstElementChild as HTMLElement | null;
      if (chip === null || window.matchMedia('(max-width: 767px)').matches) {
        set(false);
        return;
      }
      const titles = header.querySelector<HTMLElement>(':scope > .surface-header-titles');
      if (titles === null) return;
      const line = titles.getBoundingClientRect();
      if (line.height === 0) return;
      const actions = header.querySelector<HTMLElement>(':scope > .surface-header-actions');
      const wrapped = [slot, actions].some((el) => el !== null && el.getBoundingClientRect().top >= line.bottom - 1);
      if (!compactRef.current) {
        if (wrapped) {
          fullChipWidth.current = chip.getBoundingClientRect().width;
          set(true);
        }
        return;
      }
      // On its own line: come back into the row only when the title row has the notice's full width free.
      if (actions !== null && actions.getBoundingClientRect().top >= line.bottom - 1) return;
      const onRow = [...header.children].filter((el) => el !== slot && el !== actions && el.getBoundingClientRect().height > 0 && el.getBoundingClientRect().top < line.bottom - 1);
      const leftEdge = Math.max(...onRow.map((el) => el.getBoundingClientRect().right), line.right);
      const rightEdge = actions === null ? header.getBoundingClientRect().right : actions.getBoundingClientRect().left;
      const free = rightEdge - leftEdge - 16;
      if (free >= Math.max(fullChipWidth.current, chip.getBoundingClientRect().width)) set(false);
    };
    check();
    const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(check);
    resize?.observe(header);
    for (const el of header.children) resize?.observe(el);
    const mutate = typeof MutationObserver === 'undefined' ? null : new MutationObserver(check);
    mutate?.observe(slot, { childList: true });
    mutate?.observe(header, { childList: true, subtree: true });
    return () => {
      resize?.disconnect();
      mutate?.disconnect();
    };
  }, []);

  const heading = (
    <h1 id={titleId} className="surface-header-title">
      {title}
    </h1>
  );

  const awayWords =
    away === null ? null : !away.count || count === undefined ? (
      away.words
    ) : (
      <>
        {away.words}, {countOf !== undefined && countOf !== count ? <CountWords shown={count} total={countOf} /> : plainNumber(count)}
      </>
    );

  return (
    <header
      ref={headerRef}
      className={`surface-header${toolbar === undefined ? '' : ' surface-header--toolbar'}${record === undefined ? '' : ' surface-header--record'}${nav === undefined || nav === null ? '' : ' surface-header--nav'}`}
      data-stuck={stuck ? '' : undefined}
      data-notice-compact={noticeCompact ? '' : undefined}
    >
      <div className={`surface-header-titles${instead === undefined ? '' : ' visually-hidden'}`}>
        {back === undefined ? inRouter && <StateBackLink /> : back !== false && <BackLink from={back} />}
        {record?.lead}
        {/* D187: the help trigger sits BESIDE the h1, not inside it. Inside, its hover name became part
            of the heading's accessible name ("Kontakte Hilfe zu Kontakte"). */}
        <div className="surface-header-titleline">
          {record === undefined || record.name === 'heading' ? (
            oneRow ? (
              <Tooltip content={awayWords} placement="bottom">
                <span className="surface-header-name" ref={nameRef}>
                  {heading}
                  {titleMenu}
                </span>
              </Tooltip>
            ) : titleMenu === undefined || titleMenu === null ? (
              heading
            ) : (
              <span className="surface-header-name">
                {heading}
                {titleMenu}
              </span>
            )
          ) : (
            <span className="surface-header-title" aria-hidden="true" data-shown={record.name === 'copy'}>
              {title}
            </span>
          )}
          {nav !== undefined && nav !== null && <div className="surface-header-nav">{nav}</div>}
          {count !== undefined && (
            <span className="surface-header-count t-num">{countOf !== undefined && countOf !== count ? <CountOf shown={count} total={countOf} phone={phone} /> : plainNumber(count)}</span>
          )}
          {help !== undefined ? (
            <span className="surface-header-help">
              <SurfaceAbout.Provider value={about ?? null}>{help}</SurfaceAbout.Provider>
            </span>
          ) : (
            about !== undefined && (
              <span className="surface-header-help">
                <AboutHint title={title} about={about} />
              </span>
            )
          )}
          {titleAside !== undefined && titleAside !== null && <span className="surface-header-aside">{titleAside}</span>}
          {hints !== undefined && hints.length > 0 && <HintsChip hints={hints} />}
        </div>
        {subtitle !== undefined && <p className="surface-header-subtitle">{subtitle}</p>}
      </div>
      {instead !== undefined && <div className="surface-header-instead">{instead}</div>}
      {/* D216 X1: the page's notice slot (the installed-update chip), left of the actions, so dismissing it never moves
          them; empty, it takes no room. */}
      <span className="surface-header-notice" ref={noticeSlotRef} />
      {instead === undefined && (actions !== undefined || settingsHref !== undefined || hasAgent) && (
        <div className="surface-header-actions">
          {actions}
          {settingsHref !== undefined && <SettingsButton href={settingsHref} context={settingsContext} />}
          {leads && <AgentButton />}
        </div>
      )}
      {/* Rows are ticked: the agent stays in reach, it is what one asks about them. */}
      {instead !== undefined && hasAgent && (
        <div className="surface-header-actions">
          <AgentButton />
        </div>
      )}
      {toolbar !== undefined && <div className="surface-header-toolbar">{toolbar}</div>}
    </header>
  );
}
