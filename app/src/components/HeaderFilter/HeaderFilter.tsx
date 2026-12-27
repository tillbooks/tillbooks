/**
 * D262, THE SHARED COLUMN HEAD, option B «Menü am Kopf» (the owner's pick of 04.12.2026). Every list sorts and filters
 * through it:
 *
 * - A click on a column's NAME sorts: first click, second click the other way, third click back to the list's own
 *   order (`tables.sort_cycle`). The arrow beside the name shows the direction.
 * - The FUNNEL beside the name opens a menu below it: Auf, Ab, Standard; a field for the signs (`lib/headerQuery.ts`);
 *   the column's values with their counts (an amount column gets the quick list instead). A click on a value cycles
 *   only this, without this, all again. Enter or a press outside closes the menu.
 * - An active filter stands in the same row, beside the funnel, with its cross; the head stays ONE row, no taller than
 *   a list's head without filters (the owner, 04.12.2026: no dead space). Beside the heads: a term that was not
 *   understood, the clear-all (with its undo for a few seconds) and the sign list.
 * - On a narrow list (a phone) the heads become one strip of chips that scrolls sideways; a funnel opens the same
 *   menu as a dialog with «n Zeilen zeigen».
 *
 * Generic: `HeaderFilterHead` sits in a `BzGrid` (Bank, Pendenzen); `HeadCell` and `HeadTools` render in any head
 * (a `DataTable` `<th>`), each driven by the `view` of `useHeaderFilter`.
 */
import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

import { useT } from '../../i18n';
import { termFor } from '../../lib/headerQuery';
import { useKeepInView } from '../../lib/useKeepInView';
import { BzReceiptHead, useBzNarrow } from '../Buchungszeile/Buchungszeile';
import { IconButton } from '../IconButton';
import { Modal } from '../Modal';
import { Tooltip } from '../Tooltip';
import { SortDownGlyph, SortUpGlyph, StatusWarnGlyph } from '../icons';
import type { HeaderColumn, HeaderFilterView, HeaderSortDir } from './useHeaderFilter';
import './HeaderFilter.css';
import { PageExplain } from '../PageExplain';

type T = ReturnType<typeof useT>;

function sortWords(t: T, label: string, next: HeaderSortDir | null): string {
  return t(next === 'asc' ? 'headerFilter.nextAsc' : next === 'desc' ? 'headerFilter.nextDesc' : 'headerFilter.nextOff', { column: label });
}

/** The name of a head that does not sort. */
function HeadName<R>({ column }: { column: HeaderColumn<R> }) {
  const name = <span className="hf-label" tabIndex={column.tip === undefined ? undefined : 0}>{column.label}</span>;
  return column.tip === undefined ? name : <Tooltip content={column.tip} placement="bottom">{name}</Tooltip>;
}

/** The column's name as its sort button, the arrow when the list is sorted by it. */
export function SortButton<R>({ view, column, unit }: { view: HeaderFilterView<R>; column: HeaderColumn<R>; /** The currency every figure is in, beside the name. */ unit?: string }) {
  const t = useT();
  const s = view.state.sort;
  const dir = s !== null && s.key === column.key ? s.dir : null;
  const quiet = s === null && view.defaultSort !== null && view.defaultSort.key === column.key ? view.defaultSort.dir : null;
  const shown = dir ?? quiet;
  const next = sortWords(t, column.label, view.nextSort(column.key));
  const tip = column.tip === undefined ? next : `${column.tip}. ${next}`;
  const name = unit === undefined ? column.label : `${column.label} ${unit}`;
  return (
    <Tooltip content={tip} placement="bottom">
      <button
        type="button"
        className={`hf-sort${dir !== null ? ' hf-sort--on' : ''}`}
        aria-label={dir === null ? name : `${name}, ${t(dir === 'asc' ? 'headerFilter.sortedAsc' : 'headerFilter.sortedDesc')}`}
        data-sort={dir ?? undefined}
        onClick={() => view.cycleSort(column.key)}
      >
        <span className="hf-sort__label">{column.label}</span>
        {unit !== undefined && <span className="hf-unit">{unit}</span>}
        {/* The arrow keeps its room while the column is unsorted, so a sort never moves the columns. */}
        <span className={`hf-sort__arrow${dir === null && quiet !== null ? ' hf-sort__arrow--quiet' : ''}`} aria-hidden="true">
          {shown === 'asc' && <SortUpGlyph size={16} />}
          {shown === 'desc' && <SortDownGlyph size={16} />}
        </span>
      </button>
    </Tooltip>
  );
}

/** The menu's body: the sort, the field, the values. */
export function FilterMenuBody<R>({ view, column, onDone, autoFocus = true }: { view: HeaderFilterView<R>; column: HeaderColumn<R>; onDone: () => void; autoFocus?: boolean }) {
  const t = useT();
  const s = view.state.sort;
  const dir = s !== null && s.key === column.key ? s.dir : null;
  const chosen = column.chosenText?.(view.filterOf(column.key)) ?? null;
  const src = chosen === null ? view.filterOf(column.key) : '';
  const q = view.queryOf(column.key);
  const inputRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    if (autoFocus) inputRef.current?.focus({ preventScroll: true });
  }, [autoFocus]);
  const onKey = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      onDone();
    }
  };
  const seg = (value: HeaderSortDir | null, words: string, glyph: ReactNode) => (
    <button type="button" aria-pressed={dir === value} onClick={() => view.setSort(column.key, value)}>
      {glyph}
      {words}
    </button>
  );
  return (
    <>
      <div className="hf-menu__top">
        <div className="hf-seg" role="group" aria-label={t('headerFilter.sortGroup')}>
          {seg('asc', t('headerFilter.sortAsc'), <SortUpGlyph size={16} />)}
          {seg('desc', t('headerFilter.sortDesc'), <SortDownGlyph size={16} />)}
          {seg(null, t('headerFilter.sortOff'), null)}
        </div>
        <label className={`hf-field${src !== '' ? ' hf-field--on' : ''}${q.bad.length > 0 ? ' hf-field--bad' : ''}`}>
          <input
            ref={inputRef}
            value={src}
            aria-label={t('headerFilter.filter', { column: column.label })}
            aria-invalid={q.bad.length > 0 ? true : undefined}
            autoComplete="off"
            spellCheck={false}
            inputMode={column.kind === 'amount' ? 'decimal' : undefined}
            onChange={(e) => view.setFilter(column.key, e.target.value)}
            onKeyDown={onKey}
          />
          {src !== '' && <IconButton icon="close" small name={t('headerFilter.clear', { column: column.label })} context="" onClick={() => view.setFilter(column.key, '')} />}
        </label>
        {q.bad.length > 0 && (
          <span className="hf-bad">
            <StatusWarnGlyph size={16} />
            {q.bad.join(', ')}
          </span>
        )}
      </div>
      <div className="hf-sep" />
      {column.kind === 'amount' ? <QuickList view={view} column={column} /> : <ValueList view={view} column={column} />}
    </>
  );
}

const QUICK: readonly (readonly [string, string])[] = [
  ['+', 'headerFilter.quickIn'],
  ['-', 'headerFilter.quickOut'],
  ['<100', 'headerFilter.quickUnder'],
  ["100..1'000", 'headerFilter.quickBetween'],
  [">1'000", 'headerFilter.quickOver'],
  ['!CHF', 'headerFilter.quickForeign'],
];

function QuickList<R>({ view, column }: { view: HeaderFilterView<R>; column: HeaderColumn<R> }) {
  const t = useT();
  const cur = view.filterOf(column.key).trim();
  const list = column.quick ?? QUICK.map(([term, key]) => [term, t(key)] as const);
  return (
    <div className="hf-values">
      {list.map(([term, words]) => {
        const n = view.countWith(column.key, term);
        return (
          <button key={term} type="button" className={`hf-value${n === 0 ? ' hf-value--zero' : ''}`} aria-pressed={cur === term} onClick={() => view.setFilter(column.key, cur === term ? '' : term)}>
            <span className="hf-value__text">
              {words} <code className="hf-sign">{term}</code>
            </span>
            {n !== null && <span className="hf-value__count t-num">{n}</span>}
          </button>
        );
      })}
    </div>
  );
}

function ValueList<R>({ view, column }: { view: HeaderFilterView<R>; column: HeaderColumn<R> }) {
  const t = useT();
  const values = view.valuesOf(column.key);
  const q = view.queryOf(column.key);
  const allCount = values.reduce((n, e) => n + e.count, 0);
  return (
    <div className="hf-values">
      <button type="button" className="hf-value" role="checkbox" aria-checked={!q.active} onClick={() => view.setFilter(column.key, '')}>
        <span className={`hf-check${q.active ? '' : ' hf-check--in'}`} aria-hidden="true" />
        <span className="hf-value__text">{t('headerFilter.all')}</span>
        <span className="hf-value__count t-num">{allCount}</span>
      </button>
      <div className="hf-sep" />
      {values.map((e) => (
        <Tooltip key={e.bucket.key} placement="left" content={t(e.state === '' ? 'headerFilter.only' : e.state === 'in' ? 'headerFilter.without' : 'headerFilter.again')}>
          <button
            type="button"
            className={`hf-value${e.count === 0 ? ' hf-value--zero' : ''}${e.state === 'out' ? ' hf-value--out' : ''}`}
            role="checkbox"
            aria-checked={e.state === 'in' ? true : e.state === 'out' ? 'mixed' : false}
            data-term={termFor(e.bucket.key)}
            onClick={() => view.cycleValueOf(column.key, e.bucket.key)}
          >
            <span className={`hf-check${e.state === 'in' ? ' hf-check--in' : e.state === 'out' ? ' hf-check--out' : ''}`} aria-hidden="true" />
            <span className="hf-value__text" title={e.bucket.text}>
              {e.bucket.key === '' ? (column.blankLabel ?? t('headerFilter.blank')) : e.bucket.label}
            </span>
            <span className="hf-value__count t-num">{e.count}</span>
          </button>
        </Tooltip>
      ))}
    </div>
  );
}

/** A panel in the overlay layer, fixed below its anchor; Escape and a press outside close it. */
function Popover({ anchor, align, onClose, label, size = 'menu', children }: { anchor: HTMLElement | null; align: 'start' | 'end'; onClose: (refocus: boolean) => void; label: string; size?: 'menu' | 'wide' | 'fit'; children: ReactNode }) {
  const panelRef = useRef<HTMLDivElement | null>(null);
  const [place, setPlace] = useState<CSSProperties | null>(null);
  const anchorRef = useRef<HTMLElement | null>(null);
  anchorRef.current = anchor;
  useKeepInView(panelRef, place !== null, anchorRef);
  useLayoutEffect(() => {
    const at = () => {
      const rect = anchor?.getBoundingClientRect();
      if (rect === undefined) return;
      // The panel's own width, measured: it opens under its anchor's start (or end) and never past the window.
      const width = panelRef.current?.offsetWidth ?? 0;
      // In a window of its own (a dialog) it stays inside that window's edge.
      const inside = anchor?.closest('[aria-modal="true"]')?.getBoundingClientRect();
      const room = Math.min(window.innerWidth, inside === undefined || inside.width === 0 ? Infinity : inside.right) - 8;
      const wanted = align === 'end' ? rect.right - width : rect.left;
      const left = Math.max(8, Math.min(wanted, room - width));
      setPlace({ position: 'fixed', top: rect.bottom + 4, left, right: 'auto' });
    };
    at();
    window.addEventListener('resize', at);
    window.addEventListener('scroll', at, true);
    return () => {
      window.removeEventListener('resize', at);
      window.removeEventListener('scroll', at, true);
    };
  }, [anchor, align]);
  useEffect(() => {
    const onDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (panelRef.current?.contains(target) === true || anchor?.contains(target) === true) return;
      // A tooltip bubble of the panel sits in the portal layer too: a press on it is not outside.
      if (target instanceof Element && target.closest('.tooltip') !== null) return;
      onClose(false);
    };
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose(true);
      }
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [anchor, onClose]);
  return createPortal(
    <div ref={panelRef} className={`overflow-menu-list overflow-menu-list--portal hf-menu${size !== 'menu' ? ` hf-menu--${size}` : ''}`} role="group" aria-label={label} style={place ?? { position: 'fixed', visibility: 'hidden' }}>
      {children}
    </div>,
    document.body,
  );
}

/** One column's head: the name that sorts, the funnel that opens the menu, the active filter with its cross. */
export function HeadCell<R>({ view, column, className, unit }: { view: HeaderFilterView<R>; column: HeaderColumn<R>; className?: string; /** The currency every figure is in. */ unit?: string }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const cellRef = useRef<HTMLSpanElement | null>(null);
  const funnelRef = useRef<HTMLSpanElement | null>(null);
  const src = view.filterOf(column.key);
  const q = view.queryOf(column.key);
  const filterable = column.filterable !== false && !view.sortOnly;
  // A remembered filter that is not in force here shows no sign.
  const active = filterable && src.trim() !== '';
  const shownFilter = column.chosenText?.(src) ?? src;
  const close = useCallback((refocus: boolean) => {
    setOpen(false);
    if (refocus) funnelRef.current?.querySelector('button')?.focus();
  }, []);
  const label = t('headerFilter.filter', { column: column.label });
  return (
    <span ref={cellRef} className={['hf-cell', column.align === 'end' ? 'hf-cell--end' : '', className ?? column.className ?? ''].filter(Boolean).join(' ')} data-col={column.key} data-kind={column.kind}>
        {column.sortable === false ? <HeadName column={column} /> : <SortButton view={view} column={column} unit={unit} />}
        {column.sortable === false && unit !== undefined && <span className="hf-unit">{unit}</span>}
        {filterable && <span className="hf-funnel" ref={funnelRef}>
          <IconButton
            icon="filter"
            small
            name={label}
            context={active ? shownFilter : ''}
            className={active ? 'hf-funnel--on' : undefined}
            aria-expanded={open}
            aria-haspopup="true"
            onClick={() => setOpen((o) => !o)}
          />
        </span>}
      {/* The filter in the same row: it takes the room the cell has and never widens the column (`contain`). */}
      {active && (
        <span className={`hf-active${q.bad.length > 0 ? ' hf-active--bad' : ''}`}>
          <span className="hf-active__text" title={shownFilter}>
            {shownFilter}
          </span>
          <IconButton icon="close" small name={t('headerFilter.clear', { column: column.label })} context="" onClick={() => view.setFilter(column.key, '')} />
        </span>
      )}
      {open && (
        <Popover anchor={cellRef.current} align={column.align === 'end' ? 'end' : 'start'} onClose={close} label={label} size={column.kind === 'account' ? 'wide' : 'menu'}>
          <FilterMenuBody view={view} column={column} onDone={() => close(true)} />
        </Popover>
      )}
    </span>
  );
}

/** The sign list: what every sign does. */
export function SignLegend({ signed }: { signed: boolean }) {
  const t = useT();
  const rows: readonly (readonly [string, string])[] = [
    ['!x', 'without'],
    ['>  <  >=  <=', 'compare'],
    ['a..b  a-b', 'range'],
    ['*', 'any'],
    ['a, b', 'oneOf'],
    ['=  !=', 'blank'],
    ['+  -', 'inOut'],
    ['USD', 'currency'],
    ['>100', signed ? 'signed' : 'size'],
    ['1× 2× 3×', 'cycle'],
    ["1'234.50", 'amount'],
    ['31.12.2026', 'date'],
  ];
  return (
    <div className="hf-legend">
      {rows.map(([sign, key]) => (
        <span key={key} className="hf-legend__row">
          <code className="hf-sign">{sign}</code>
          <span>{t(`headerFilter.legend.${key}`)}</span>
        </span>
      ))}
    </div>
  );
}

/**
 * D262 round 3 (the coordinator's (b)): a filter of the list that no column head covers ("Ohne Beleg", "Bereich").
 * The heads' tools offer them behind one icon, "Weitere Filter", in the heads' own menu style; a set one shows as a
 * chip with its cross where the host puts it.
 */
export interface MoreFilter {
  key: string;
  /** The facet's name, a heading over its values when a facet has several. */
  group?: string;
  label: string;
  checked: boolean;
  onSelect: () => void;
}

function MoreFilterList({ more, onDone }: { more: readonly MoreFilter[]; onDone?: () => void }) {
  let last: string | undefined;
  return (
    <div className="hf-values hf-more">
      {more.map((m) => {
        const head = m.group !== undefined && m.group !== last ? m.group : null;
        last = m.group;
        return (
          <Fragment key={m.key}>
            {head !== null && <span className="hf-more__group">{head}</span>}
            <button
              type="button"
              className="hf-value"
              role="checkbox"
              aria-checked={m.checked}
              onClick={() => {
                m.onSelect();
                onDone?.();
              }}
            >
              <span className={`hf-check${m.checked ? ' hf-check--in' : ''}`} aria-hidden="true" />
              <span className="hf-value__text">{m.label}</span>
            </button>
          </Fragment>
        );
      })}
    </div>
  );
}

/** The heads' icon for the filters no head covers; nothing when the list has none. */
export function MoreFilters({ more }: { more: readonly MoreFilter[] }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLSpanElement | null>(null);
  const close = useCallback((refocus: boolean) => {
    setOpen(false);
    if (refocus) ref.current?.querySelector('button')?.focus();
  }, []);
  if (more.length === 0) return null;
  const on = more.some((m) => m.checked);
  return (
    <>
      <span ref={ref} className="hf-more-btn">
        <IconButton icon="filter" small name={t('headerFilter.more')} context="" className={on ? 'hf-funnel--on' : undefined} aria-expanded={open} aria-haspopup="true" onClick={() => setOpen((o) => !o)} />
      </span>
      {open && (
        <Popover anchor={ref.current} align="end" onClose={close} label={t('headerFilter.more')}>
          <MoreFilterList more={more} onDone={() => close(true)} />
        </Popover>
      )}
    </>
  );
}

/** Beside the heads: the terms not understood, clear-all (then its undo) and the sign list. */
export function HeadTools<R>({ view, className, hiddenSelected = 0, more = [], reserve = false, one = false, signs = true }: { view: HeaderFilterView<R>; className?: string; hiddenSelected?: number; more?: readonly MoreFilter[]; reserve?: boolean; /** One place for all: the way back while there is one, else the signs. A list whose last cell holds nothing else keeps no empty strip. */ one?: boolean; /** Off where the page says the signs elsewhere: a narrow list keeps the room. */ signs?: boolean }) {
  const t = useT();
  const [legend, setLegend] = useState(false);
  const signsRef = useRef<HTMLSpanElement | null>(null);
  const closeLegend = useCallback((refocus: boolean) => {
    setLegend(false);
    if (refocus) signsRef.current?.querySelector('button')?.focus();
  }, []);
  return (
    <span className={['hf-tools', className ?? ''].filter(Boolean).join(' ')}>
      {hiddenSelected > 0 && <span className="hf-hidden t-num">{t('headerFilter.hiddenSelected', { count: hiddenSelected })}</span>}
      {view.bad.length > 0 && (
        <Tooltip content={t('headerFilter.bad')}>
          <span className="hf-bad" tabIndex={0}>
            <StatusWarnGlyph size={16} />
            <span className="hf-bad__terms">{view.bad.join(', ')}</span>
          </span>
        </Tooltip>
      )}
      {view.activeCount > 0 && <IconButton icon="reset" small name={t('headerFilter.clearAll', { count: view.activeCount })} context="" onClick={view.clearAll} />}
      {view.activeCount === 0 && view.undoClear !== null && <IconButton icon="restore" small name={t('headerFilter.undo')} context={t('headerFilter.undoContext')} onClick={view.undoClear} />}
      {/* D262 round 3, item 1: over a list whose actions column fits its buttons, the clear-all (or its undo) keeps its
          place while no filter is set, so setting one never pushes the tools over the Betrag funnel. */}
      {reserve && view.activeCount === 0 && view.undoClear === null && <span className="hf-slot" aria-hidden="true" />}
      <MoreFilters more={more} />
      {signs && (!one || (view.activeCount === 0 && view.undoClear === null)) && (
        <PageExplain
          of={view.signed ? 'filterSignsSigned' : 'filterSigns'}
          draw={() => (
            <span ref={signsRef}>
              <IconButton icon="info" small name={t('headerFilter.signs')} context="" aria-expanded={legend} aria-haspopup="true" onClick={() => setLegend((o) => !o)} />
            </span>
          )}
        />
      )}
      {legend && (
        <Popover anchor={signsRef.current} align="end" onClose={closeLegend} label={t('headerFilter.signs')} size="fit">
          <SignLegend signed={view.signed} />
        </Popover>
      )}
    </span>
  );
}

/** A phone window (the Studio's phone breakpoint): the list head costs no line there until a filter is set. */
function phoneWindow(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 719px)').matches;
}

/** One column as a phone chip: the name that sorts, the filter's value, the funnel that opens its menu. */
function PhoneChip<R>({ view, column, onOpen }: { view: HeaderFilterView<R>; column: HeaderColumn<R>; onOpen: (key: string) => void }) {
  const t = useT();
  const src = view.filterOf(column.key);
  return (
    <span className={`hf-chip${src !== '' ? ' hf-chip--on' : ''}`} data-col={column.key}>
      {column.sortable === false ? <span className="hf-label">{column.label}</span> : <SortButton view={view} column={column} />}
      {src !== '' && <span className="hf-chip__text">{column.chosenText?.(src) ?? src}</span>}
      {column.filterable !== false && !view.sortOnly && (
        <IconButton icon="filter" small name={t('headerFilter.filter', { column: column.label })} context="" className={src !== '' ? 'hf-funnel--on' : undefined} onClick={() => onOpen(column.key)} />
      )}
    </span>
  );
}

/** The phone's sheet: '' lists every column (sort and filter each), a key opens that column's menu. */
function ColumnSheet<R>({ view, openKey, setOpenKey, more = [] }: { view: HeaderFilterView<R>; openKey: string; setOpenKey: (key: string | null) => void; more?: readonly MoreFilter[] }) {
  const t = useT();
  const col = openKey === '' ? undefined : view.columns.find((c) => c.key === openKey);
  return (
    <Modal
      open
      title={col === undefined ? t('headerFilter.columns') : col.label}
      closeLabel={t('headerFilter.close')}
      onClose={() => setOpenKey(null)}
      footer={
        <button type="button" className="btn btn--secondary" onClick={() => setOpenKey(null)}>
          {t('headerFilter.show', { count: view.shown })}
        </button>
      }
    >
      <div className="hf-sheet">
        {col === undefined ? (
          <div className="hf-sheet__cols">
            {view.columns.map((c) => (
              <PhoneChip key={c.key} view={view} column={c} onOpen={setOpenKey} />
            ))}
            {more.length > 0 && (
              <>
                <span className="hf-more__group">{t('headerFilter.more')}</span>
                <MoreFilterList more={more} />
              </>
            )}
          </div>
        ) : (
          <FilterMenuBody view={view} column={col} onDone={() => setOpenKey(null)} autoFocus={false} />
        )}
      </div>
    </Modal>
  );
}

/**
 * The phone's way into the heads, beside the page's search (the host places it): one icon that opens every column.
 * Hidden on a wider window, where the heads stand over the list.
 */
export function HeaderFilterButton<R>({ view, more = [] }: { view: HeaderFilterView<R>; more?: readonly MoreFilter[] }) {
  const t = useT();
  const [openKey, setOpenKey] = useState<string | null>(null);
  if (!view.enabled) return null;
  const on = view.activeCount > 0 || view.state.sort !== null || more.some((m) => m.checked);
  return (
    <span className="hf-phone-only">
      <IconButton icon="sort" small name={t('headerFilter.columns')} context="" className={on ? 'hf-funnel--on' : undefined} aria-haspopup="dialog" onClick={() => setOpenKey('')} />
      {openKey !== null && <ColumnSheet view={view} openKey={openKey} setOpenKey={setOpenKey} more={more} />}
    </span>
  );
}

/**
 * The phone: the strip of the filtered columns, only while a filter is set (at rest the page's sort icon carries the
 * heads, so the list starts where it did). A narrow list in a wide window keeps the strip of every column.
 */
export function HeaderStrip<R>({ view, hiddenSelected = 0, more = [] }: { view: HeaderFilterView<R>; hiddenSelected?: number; more?: readonly MoreFilter[] }) {
  const [openKey, setOpenKey] = useState<string | null>(null);
  const phone = phoneWindow();
  // With the last filter gone it stays as long as clearing can be taken back.
  if (phone && view.activeCount === 0 && openKey === null && view.undoClear === null) return null;
  const order = view.columns
    .filter((c) => !phone || view.filterOf(c.key) !== '')
    .map((c, i) => ({ c, i, w: view.filterOf(c.key) !== '' ? 0 : view.state.sort?.key === c.key ? 1 : 2 }))
    .sort((a, b) => a.w - b.w || a.i - b.i)
    .map((x) => x.c);
  return (
    <div className="hf-strip bz-sub">
      <div className="hf-strip__in">
        <div className="hf-strip__chips">
          {order.map((c) => (
            <PhoneChip key={c.key} view={view} column={c} onOpen={setOpenKey} />
          ))}
        </div>
        <HeadTools view={view} hiddenSelected={hiddenSelected} more={more} />
      </div>
      {openKey !== null && <ColumnSheet view={view} openKey={openKey} setOpenKey={setOpenKey} more={more} />}
    </div>
  );
}

/**
 * Nothing moves when a filter is set (the owner, 04.12.2026): the list's columns are as wide as their longest entry,
 * so fewer rows would narrow them. While a filter is set the grid keeps the widths it had without one; a resize lets
 * them follow the window again.
 */
function useHoldColumns(headRef: { current: HTMLElement | null }, holding: boolean) {
  const rest = useRef<string | null>(null);
  useLayoutEffect(() => {
    const grid = headRef.current?.parentElement;
    if (grid === null || grid === undefined || typeof getComputedStyle !== 'function') return;
    if (!holding) {
      grid.style.gridTemplateColumns = '';
      rest.current = getComputedStyle(grid).gridTemplateColumns;
    } else if (rest.current !== null && rest.current !== '' && grid.style.gridTemplateColumns === '') {
      grid.style.gridTemplateColumns = rest.current;
    }
  });
  useEffect(() => {
    if (!holding) return undefined;
    const grid = headRef.current?.parentElement;
    const release = () => {
      rest.current = null;
      if (grid !== null && grid !== undefined) grid.style.gridTemplateColumns = '';
    };
    window.addEventListener('resize', release);
    return () => {
      window.removeEventListener('resize', release);
      release();
    };
  }, [holding, headRef]);
}

/**
 * The heads of a `BzGrid` list (Bank, Pendenzen): on the list's own tracks, the tools in the actions column. On a
 * narrow list the strip; with `tables.header_filter = off` the names only.
 */
export function HeaderFilterHead<R>({ view, box, sticky = false, hiddenSelected = 0, more = [] }: { view: HeaderFilterView<R>; box?: ReactNode; sticky?: boolean; hiddenSelected?: number; more?: readonly MoreFilter[] }) {
  const narrow = useBzNarrow();
  const headRef = useRef<HTMLDivElement | null>(null);
  useHoldColumns(headRef, view.activeCount > 0 && view.enabled && !narrow);
  if (!view.enabled) {
    return (
      <div className={`bz-head${sticky ? ' bz-head--sticky' : ''}`} aria-hidden="true">
        {box !== undefined && <span className="bz-c bz-c--box">{box}</span>}
        {view.columns.map((c) => (
          <span key={c.key} className={c.className}>
            {c.label}
          </span>
        ))}
        <BzReceiptHead />
      </div>
    );
  }
  if (narrow) return <HeaderStrip view={view} hiddenSelected={hiddenSelected} more={more} />;
  return (
    <div ref={headRef} className={`bz-head hf-head${sticky ? ' bz-head--sticky' : ''}`}>
      {box !== undefined && <span className="bz-c bz-c--box">{box}</span>}
      {view.columns.map((c) => (
        <HeadCell key={c.key} view={view} column={c} />
      ))}
      {/* D271: the receipt column's head (the paperclip), only on a list that carries the column. */}
      <BzReceiptHead />
      <HeadTools view={view} className="bz-c bz-c--acts" hiddenSelected={hiddenSelected} more={more} reserve />
    </div>
  );
}

/** The list when the head's filters leave no row: the words and the way back. */
export function HeaderFilterEmpty<R>({ view, clear }: { view: HeaderFilterView<R>; /** A page's own words for the way back. */ clear?: string }) {
  const t = useT();
  return (
    <div className="hf-empty bz-sub">
      <span>{t('headerFilter.empty')}</span>
      {view.activeCount > 0 && (
        <button type="button" className="btn btn--secondary btn--sm" onClick={view.clearAll}>
          {clear ?? t('headerFilter.clearFilters')}
        </button>
      )}
    </div>
  );
}
