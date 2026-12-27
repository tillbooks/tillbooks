/**
 * THE NAMES OF A TABLE'S VIEWS ON ITS PAGE (US-G00.17, the owner's pick of 23.12.2026): a row of tabs over the list, a menu at
 * the title, or a column beside it (`tables.view_names`). The same views as in the gear, by the same acts (`TableViewsApi`);
 * nothing is kept here. A page takes it in three lines:
 *
 *     const list = useTableList({ ..., views: { kind }, namesOnPage: true });
 *     const names = useViewNames(list);
 *     <SurfaceHeader titleMenu={names.titleMenu} toolbar={names.bar} ... />  {names.side} <div {...names.panel}>the table</div>
 *
 * With «Standard» alone there is no row and no column: the title carries the menu. The column needs room; without it the title
 * does as well. Arrow keys walk the tabs and Enter opens one (opening reads and is remembered); the open tab carries its menu.
 */
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';

import { useT } from '../../i18n';
import type { Err } from '../../lib/client';
import { plainNumber } from '../../lib/plainNumber';
import { usePref } from '../../lib/prefs';
import { PHONE, useMedia } from '../../lib/useMedia';
import { ChevronDownGlyph, PeopleGlyph, PersonGlyph } from '../icons';
import { menuGlyph } from '../icons/menuGlyph';
import { IconButton } from '../IconButton';
import { OverflowMenu, type OverflowMenuItem } from '../OverflowMenu';
import { Tooltip } from '../Tooltip';
import { MAX_VIEW_NAME, type NameProblem, type TableView, type TableViewsApi } from './tableViews';
import { ViewProblem } from './TableViewsMenu';
import { ViewNameField } from './ViewNameField';
import type { TableList } from './useTableList';
import './TableViewNames.css';

/** Narrower than this the column of names takes the list's room: the title carries them. */
const NARROW = '(max-width: 1299px)';
/** From this many letters a name may be cut in its tab, and says itself in full on hover; on the phone a tab is narrower. */
const LONG_NAME = 24;
const LONG_NAME_PHONE = 14;
/** Names that fit no more stand behind «n weitere»: its room, in px. */
const MORE_ROOM = 112;
/** How often a name somebody took meanwhile is counted on. */
const TRIES = 5;

export interface ViewNames {
  /** For `SurfaceHeader.titleMenu`. */
  titleMenu: ReactNode;
  /** For the row under the title (`SurfaceHeader.toolbar`): the tabs, and what there is to say about a view. */
  bar: ReactNode | undefined;
  /** The column beside the list; null in every other way. */
  side: ReactNode;
  /** On the element that holds the table. */
  panel: { role?: 'tabpanel'; id?: string; 'aria-labelledby'?: string };
}

type T = ReturnType<typeof useT>;

/** «Meine Ansicht», «Meine Ansicht 2»: the first that is free, `skip` further on. */
export function freeName(base: string, taken: readonly string[], skip = 0): string {
  const used = new Set(taken.map((name) => name.trim().toLocaleLowerCase('de-CH')));
  const stem = base.replace(/ \d+$/, '');
  let left = skip;
  for (let n = 1; ; n += 1) {
    const end = n === 1 ? '' : ` ${n}`;
    const name = `${stem.slice(0, MAX_VIEW_NAME - end.length).trimEnd()}${end}`;
    if (used.has(name.toLocaleLowerCase('de-CH'))) continue;
    if (left === 0) return name;
    left -= 1;
  }
}

/** What one can do with the open view. «Standard» can only be copied, and put back while its columns are moved. */
function actsOf(views: TableViewsApi, t: T, does: { rename: () => void; copy: () => void }): OverflowMenuItem[] {
  const { open, canShare, canTake } = views;
  const copy: OverflowMenuItem = { key: 'copy', glyph: menuGlyph('copy'), label: t('dataTable.views.copy'), onSelect: does.copy };
  const changes: OverflowMenuItem[] = [
    ...(views.waits && canTake ? [{ key: 'take', glyph: menuGlyph('done'), label: t(open?.shared === true ? 'dataTable.views.takeAll' : 'dataTable.views.take'), onSelect: views.take }] : []),
    ...(views.waits || views.moved ? [{ key: 'drop', glyph: menuGlyph('reset'), label: t('dataTable.views.drop'), onSelect: views.drop }] : []),
    ...(views.undo !== null && !views.waits ? [{ key: 'undo', glyph: menuGlyph('restore'), label: t('dataTable.views.undo'), onSelect: views.undo }] : []),
  ];
  const below = (items: OverflowMenuItem[]) => items.map((item, i) => (i === 0 && changes.length > 0 ? { ...item, rule: true } : item));
  if (open === null || (open.shared && !canShare)) return [...changes, ...below([copy])];
  return [
    ...changes,
    ...below([
      { key: 'rename', glyph: menuGlyph('edit'), label: t('dataTable.views.rename'), onSelect: does.rename },
      copy,
      ...(canShare ? [{ key: 'share', glyph: open.shared ? <PersonGlyph size={16} /> : <PeopleGlyph size={16} />, label: t(open.shared ? 'dataTable.views.onlyMe' : 'dataTable.views.forAll'), onSelect: () => views.share(open.id, !open.shared) }] : []),
      ...(canShare && open.shared ? [{ key: 'first', glyph: menuGlyph('pin'), label: t(open.first ? 'dataTable.views.notFirst' : 'dataTable.views.first'), onSelect: () => views.openFirst(open.id, !open.first) }] : []),
      { key: 'remove', glyph: menuGlyph('remove'), label: t('dataTable.views.remove'), onSelect: () => views.remove(open.id), rule: true },
    ]),
  ];
}

/** Which names fit in the row, the open one always; the order stays. `null`: every one. */
function fitting(cells: readonly HTMLElement[], openAt: number, room: number): ReadonlySet<number> | null {
  const last = cells[cells.length - 1];
  if (last === undefined || last.offsetLeft + last.offsetWidth <= room) return null;
  const width = (i: number) => (cells[i + 1]?.offsetLeft ?? last.offsetLeft + last.offsetWidth) - (cells[i] as HTMLElement).offsetLeft;
  const kept = new Set<number>([openAt]);
  let left = room - MORE_ROOM - width(openAt);
  for (let i = 0; i < cells.length; i += 1) {
    if (i === openAt) continue;
    if (width(i) > left) break;
    left -= width(i);
    kept.add(i);
  }
  return kept;
}

export function useViewNames<Row>(list: TableList<Row>): ViewNames {
  const t = useT();
  const { views } = list;
  const [chosen] = usePref<string>('tables.view_names');
  const narrow = useMedia(NARROW);
  const phone = useMedia(PHONE);
  const id = useId();
  const wrongId = `${id}-wrong`;
  const panelId = `${id}-panel`;
  const [naming, setNaming] = useState(false);
  const [wrong, setWrong] = useState<NameProblem | Err | null>(null);
  const [making, setMaking] = useState(false);
  const [away, setAway] = useState<readonly number[]>([]);
  const row = useRef<HTMLDivElement | null>(null);
  const tablist = useRef<HTMLDivElement | null>(null);
  const rest = useRef<HTMLSpanElement | null>(null);

  const open = views?.open ?? null;
  const openId = open?.id ?? null;
  /** A new view is being kept: once it is open, its name is ready to type. */
  const coming = useRef(false);
  useEffect(() => {
    setNaming(coming.current && openId !== null);
    coming.current = false;
    setWrong(null);
  }, [openId]);

  // The focus goes with what it was on: an act that opens another view, or takes one away, leaves it on the open one.
  const inside = useRef(false);
  useEffect(() => {
    if (!inside.current || document.activeElement !== document.body || naming) return;
    const at = tablist.current ?? document.querySelector(`[data-view-menu="${id}"]`)?.closest('.surface-header-name');
    at?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"], [data-view-menu]')?.focus();
  });

  const alone = views === null || views.list.length === 0;
  const way = alone || (chosen === 'side' && narrow) || chosen === 'menu' ? 'menu' : chosen === 'side' ? 'side' : 'tabs';
  const ready = views !== null && list.viewsReady;

  const signature = views === null ? '' : JSON.stringify([views.list.map((v) => [v.id, v.name, v.shared]), openId, naming, views.waits, views.moved, views.idle]);
  const fit = useCallback(() => {
    const box = row.current;
    const cells = [...(tablist.current?.querySelectorAll<HTMLElement>('[data-view-cell]') ?? [])];
    if (box === null || cells.length === 0) return;
    for (const cell of cells) cell.hidden = false;
    const openAt = Math.max(0, cells.findIndex((cell) => cell.dataset.viewCell === (openId ?? '')));
    if (phone) {
      const cell = cells[openAt] as HTMLElement;
      // The names begin after the row's own margin, and the open one keeps that margin on its far side too.
      const margins = parseFloat(getComputedStyle(box).paddingLeft) * 2 || 0;
      if (cell.offsetLeft < box.scrollLeft || cell.offsetLeft + cell.offsetWidth + margins > box.scrollLeft + box.clientWidth) box.scrollLeft = cell.offsetLeft - Math.max(0, (box.clientWidth - cell.offsetWidth) / 2);
      setAway([]);
      return;
    }
    const kept = fitting(cells, openAt, box.clientWidth - (rest.current?.offsetWidth ?? 0));
    const gone = kept === null ? [] : cells.flatMap((_, i) => (kept.has(i) ? [] : [i]));
    // The attribute is this effect's alone: what React drew last does not know what was measured.
    for (const i of gone) (cells[i] as HTMLElement).hidden = true;
    setAway((was) => (was.length === gone.length && was.every((x, i) => x === gone[i]) ? was : gone));
  }, [openId, phone]);
  useLayoutEffect(() => {
    if (way !== 'tabs') return undefined;
    fit();
    const box = row.current;
    if (box === null) return undefined;
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(fit);
    observer?.observe(box);
    // The names are wider or narrower once the typeface is here.
    let live = true;
    void document.fonts?.ready.then(() => live && fit());
    return () => {
      live = false;
      observer?.disconnect();
    };
  }, [way, ready, fit, signature]);

  // Counted from the rows this window holds, once per view until they or the filters change.
  const { countView } = list;
  const counts = useMemo(() => ({ by: new Map<string, number | null>(), countView, of: views?.list }), [countView, views?.list]);

  if (!ready || views === null) return { titleMenu: null, bar: undefined, side: null, panel: {} };

  /** Keeps what is on screen under a free name and opens it, its name ready to type. */
  const make = async (base: string) => {
    if (making) return;
    setMaking(true);
    setWrong(null);
    coming.current = true;
    const names = [...views.list.map((v) => v.name), t('dataTable.views.standard')];
    let answer: NameProblem | Err | null = 'taken';
    // A colleague may have shared a view by that name since the list was read.
    for (let skip = 0; answer === 'taken' && skip < TRIES; skip += 1) answer = await views.keep(freeName(base, names, skip));
    if (answer !== null) {
      coming.current = false;
      setWrong(answer);
    }
    setMaking(false);
  };
  /** Another view begins at its first row. */
  const go = (view: string | null) => {
    if (view !== openId) (document.querySelector('main') ?? document.documentElement).scrollTop = 0;
    views.show(view);
  };
  const standard = t('dataTable.views.standard');
  const openName = open?.name ?? standard;
  const makeNew = () => void make(t('dataTable.views.newDefault'));
  // The person's own removal says nothing and its way back stands in the menu (S24; owner, 24.12.2026). One a colleague
  // removed is said on the page, and so is one a change still waits over.
  const gone = views.removed;
  const told = gone !== null && (gone.waits || !gone.mine) ? gone : null;
  const bringBack: OverflowMenuItem[] = gone === null || told !== null ? [] : [{ key: 'restore', glyph: menuGlyph('restore'), label: t('dataTable.views.restoreNamed', { name: gone.name }), onSelect: views.restore, rule: true }];
  const acts = [...actsOf(views, t, { rename: () => setNaming(true), copy: () => void make(open?.name ?? t('dataTable.views.newDefault')) }), ...bringBack];
  const differs = views.waits || views.moved;

  /** Everything a sign shows, in words. */
  const said = (view: TableView | null, count?: string): string => {
    const on = (view?.id ?? null) === openId;
    return [
      view?.name ?? standard,
      ...(count === undefined ? [] : [count]),
      ...(view?.shared === true ? [t(view.first ? 'dataTable.views.isFirst' : 'dataTable.views.shared')] : []),
      ...(on && differs ? [t('dataTable.views.changed')] : []),
    ].join(', ');
  };
  const countOf = (view: TableView | null): string | undefined => {
    const key = view?.id ?? '';
    if (!counts.by.has(key)) counts.by.set(key, counts.countView(view?.kept.filters ?? {}));
    const n = counts.by.get(key) ?? null;
    return n === null ? undefined : plainNumber(n);
  };
  const own = views.list.filter((v) => !v.shared);
  const company = views.list.filter((v) => v.shared);

  const nameField = open !== null && naming && (
    <ViewNameField
      className="field view-names__field"
      key={open.id}
      view={open}
      label={t('dataTable.views.newName', { name: open.name })}
      wrongId={wrongId}
      invalid={wrong !== null}
      onSave={async (name, was) => {
        const answer = await views.rename(open.id, name, was);
        setWrong(answer);
        return answer;
      }}
      onDone={(refocus) => {
        inside.current = refocus;
        setNaming(false);
        setWrong(null);
      }}
    />
  );
  const holds = {
    onFocus: () => {
      inside.current = true;
    },
    onBlur: () => {
      inside.current = false;
    },
  };

  const walk = (event: KeyboardEvent<HTMLElement>) => {
    const from = event.target as HTMLElement;
    if (from.getAttribute('role') !== 'tab' || event.altKey || event.ctrlKey || event.metaKey) return;
    const [back, on] = way === 'side' ? ['ArrowUp', 'ArrowDown'] : ['ArrowLeft', 'ArrowRight'];
    const stops = [...(tablist.current?.querySelectorAll<HTMLElement>('[role="tab"]') ?? [])].filter((tab) => tab.closest('[hidden]') === null);
    const at = stops.indexOf(from);
    const to = event.key === back ? at - 1 : event.key === on ? at + 1 : event.key === 'Home' ? 0 : event.key === 'End' ? stops.length - 1 : null;
    if (to === null) return;
    event.preventDefault();
    event.stopPropagation();
    stops[(to + stops.length) % stops.length]?.focus();
  };

  const tabId = (view: TableView | null) => `${id}-tab-${view?.id ?? ''}`;
  /** One name: in the row and in the column. The open one is the trigger of its own menu. */
  const tab = (view: TableView | null, begins: boolean) => {
    const on = (view?.id ?? null) === openId;
    const count = way === 'side' ? countOf(view) : undefined;
    const name = view?.name ?? standard;
    const long = name.length > (phone ? LONG_NAME_PHONE : LONG_NAME) ? name : undefined;
    const words = (
      <>
        <span className="view-names__words">{name}</span>
        {view?.shared === true && way === 'tabs' && <PeopleGlyph size={14} className="view-names__sign" />}
        {on && differs && <span className="view-names__dot" aria-hidden="true" />}
        {count !== undefined && <span className="view-names__count t-num">{count}</span>}
        {on && <ChevronDownGlyph size={14} className="view-names__sign" />}
      </>
    );
    // While a name is typed the row holds a field, which no tablist may: for that time its names are plain buttons.
    const role = naming ? undefined : 'tab';
    const button = !on ? (
      <button type="button" role={role} id={tabId(view)} aria-selected={naming ? undefined : false} aria-controls={panelId} aria-label={said(view, count)} tabIndex={naming ? undefined : -1} className="view-names__tab" onClick={() => go(view?.id ?? null)}>
        {words}
      </button>
    ) : (
      <OverflowMenu
        label={said(view, count)}
        triggerLabel={words}
        triggerClassName="view-names__tab view-names__tab--on"
        tooltip={long}
        items={acts}
        dense
        triggerProps={{ role, id: tabId(view), 'aria-selected': naming ? undefined : true, 'aria-controls': panelId }}
      />
    );
    return (
      <span key={view?.id ?? ''} data-view-cell={view?.id ?? ''} className={`view-names__cell${begins ? ' view-names__cell--begins' : ''}`}>
        {on && nameField ? nameField : !on && long !== undefined ? <Tooltip content={long}>{button}</Tooltip> : button}
      </span>
    );
  };

  const plus = (
    <IconButton icon="add" small name={t('dataTable.views.new')} context="" disabled={making} onClick={makeNew} />
  );
  const idle = views.idle && <IconButton icon="info" small name={t('dataTable.views.idle')} context={t('dataTable.views.idleWhy')} />;
  const word = typeof wrong === 'string' ? wrong : null;
  const about = (
    <>
      {word !== null && (
        <p className="field-error view-names__line" id={wrongId} role="alert">
          {t(`dataTable.views.${word}`)}
        </p>
      )}
      {wrong !== null && typeof wrong !== 'string' && (
        <div id={wrongId} className="view-names__line">
          <ViewProblem error={wrong} />
        </div>
      )}
      {told !== null && (
        <div className="view-names__line view-names__removed" role="status">
          <span>{t('dataTable.views.removed', { name: told.name })}</span>
          <IconButton icon="restore" small name={t('dataTable.views.restore')} context={told.name} onClick={views.restore} />
          <IconButton icon="close" small name={told.waits ? t('dataTable.views.drop') : undefined} context={told.name} onClick={views.setAside} />
        </div>
      )}
      {views.problem !== null && (
        <div className="view-names__line">
          <ViewProblem error={views.problem} />
        </div>
      )}
    </>
  );
  const hasAbout = wrong !== null || told !== null || views.problem !== null;

  if (way === 'tabs') {
    const all = [null, ...own, ...company];
    return {
      titleMenu: null,
      bar: (
        <div className="view-names" data-phone={phone ? '' : undefined} {...holds}>
          <div className="view-names__row" ref={row}>
            <div role={naming ? 'group' : 'tablist'} aria-label={t('dataTable.views.names')} className="view-names__tabs" ref={tablist} onKeyDownCapture={walk}>
              {all.map((view) => tab(view, view !== null && (view === own[0] || (own.length === 0 && view === company[0]))))}
            </div>
            {away.length > 0 && (
              <OverflowMenu
                label={t('dataTable.views.moreNames', { n: away.length })}
                triggerClassName="view-names__tab view-names__more"
                triggerLabel={
                  <>
                    {t('dataTable.views.more', { n: away.length })}
                    <ChevronDownGlyph size={14} className="view-names__sign" />
                  </>
                }
                dense
                items={away.flatMap((i) => {
                  const view = all[i];
                  if (view == null) return [];
                  const n = countOf(view);
                  return [{ key: view.id, label: view.name, onSelect: () => go(view.id), ...(n === undefined ? {} : { end: n }), ...(view.shared ? { sign: { glyph: <PeopleGlyph size={14} />, name: t('dataTable.views.shared') } } : {}) }];
                })}
              />
            )}
            <span className="view-names__rest" ref={rest}>
              {plus}
              {idle}
            </span>
          </div>
          {about}
        </div>
      ),
      side: null,
      panel: { role: 'tabpanel', id: panelId, 'aria-labelledby': tabId(open) },
    };
  }

  const bar = hasAbout ? (
    <div className="view-names" {...holds}>
      {about}
    </div>
  ) : undefined;

  if (way === 'side') {
    const group = (label: string, of: readonly (TableView | null)[]) =>
      of.length === 0 ? null : (
        <>
          <span className="view-names__group" aria-hidden="true">
            {label}
          </span>
          {of.map((view) => tab(view, false))}
        </>
      );
    return {
      titleMenu: null,
      bar,
      side: (
        <div className="view-names view-names--side" {...holds}>
          <div role={naming ? 'group' : 'tablist'} aria-orientation={naming ? undefined : 'vertical'} aria-label={t('dataTable.views.names')} className="view-names__tabs" ref={tablist} onKeyDownCapture={walk}>
            {group(t('dataTable.views.ofTill'), [null])}
            {group(t('dataTable.views.ofMine'), own)}
            {group(t('dataTable.views.ofCompany'), company)}
          </div>
          <span className="view-names__rest">
            <button type="button" className="btn btn--ghost btn--sm view-names__new" disabled={making} onClick={makeNew}>
              {menuGlyph('add')}
              {t('dataTable.views.new')}
            </button>
            {idle}
          </span>
        </div>
      ),
      panel: { role: 'tabpanel', id: panelId, 'aria-labelledby': tabId(open) },
    };
  }

  const line = (view: TableView | null, group: string): OverflowMenuItem => {
    const end = [...(view?.shared === true && view.first ? [t('dataTable.views.firstShort')] : []), ...[countOf(view)].filter((n): n is string => n !== undefined)].join(' · ');
    return { key: view?.id ?? 'standard', label: view?.name ?? standard, group, checked: (view?.id ?? null) === openId, onSelect: () => go(view?.id ?? null), ...(end === '' ? {} : { end }) };
  };
  return {
    titleMenu: (
      <span className="view-title" {...holds}>
        {nameField ? (
          nameField
        ) : (
          <OverflowMenu
            label={`${t('dataTable.views.label')}: ${said(open)}`}
            anchor=".surface-header-name"
            triggerClassName="view-title__open"
            triggerProps={{ 'data-view-menu': id }}
            triggerLabel={
              <>
                {open !== null && <span className="view-names__words">{open.name}</span>}
                {open?.shared === true && <PeopleGlyph size={16} className="view-names__sign" />}
                {differs && <span className="view-names__dot" aria-hidden="true" />}
                <ChevronDownGlyph size={16} className="view-names__sign" />
              </>
            }
            dense
            items={[
              line(null, t('dataTable.views.ofTill')),
              ...own.map((v) => line(v, t('dataTable.views.ofMine'))),
              ...company.map((v) => line(v, t('dataTable.views.ofCompany'))),
              { key: 'new', glyph: menuGlyph('add'), label: t('dataTable.views.new'), rule: true, onSelect: makeNew },
              // What one can do with the open view, under its name. «Standard» as TILL has it offers nothing but a copy: «Neue Ansicht».
              ...(open !== null || views.moved ? acts.map((act) => ({ ...act, key: `act-${act.key}`, group: openName })) : bringBack),
            ]}
          />
        )}
        {idle}
      </span>
    ),
    bar,
    side: null,
    panel: {},
  };
}
