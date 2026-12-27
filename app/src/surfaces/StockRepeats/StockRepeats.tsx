/**
 * J02 US-J02.8, Lager -> Wiederholungen (`/stock-repeats`): stock movements that come back every so many days, weeks or
 * months. The owner picked the form «Fällige Tage» (25.12.2026) and asked for the three forms he was shown as a view
 * setting, so the page gear switches between them (`inventory.repeats_view`, per person):
 *
 *  - `due_days` (default) «Fällige Tage»: a work list, one row is one day, in the groups Fällig, Kommt (the next day of
 *    each repeat) and Erledigt (folded unless `inventory.repeats_done` says `show`).
 *  - `per_repeat` «Je Wiederholung»: one row is a repeat, its days under it. It stands as the tab «Lager» of «Wiederkehrend»
 *    (`/recurring?tab=lager`), as picked; for a person that page is locked to, it stays here.
 *  - `week_plan` «Wochenplan»: repeats down, weeks across, every day a mark in its week.
 *
 * In all three a day opens in its place (`DayPanel`) and a repeat opens docked at the right (`RepeatForm`). Nothing is booked
 * by the page itself: it reads `stock_repeat_list` and every act is one call. What an agent proposes for a day
 * (`list_drafted_actions`) stands in that day. The company setting `stock.repeats` is off by default; the page then says so
 * and switches it on.
 *
 * A list never opens itself: nothing is open on load. The write controls lock behind `manage_master_data` as a
 * convenience; the engine is the real gate.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Navigate } from 'react-router-dom';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { CAP, useCan } from '../../lib/capabilities';
import { usePageLocked } from '../../lib/page-access';
import { plainNumber } from '../../lib/plainNumber';
import { usePref } from '../../lib/prefs';
import { useMedia } from '../../lib/useMedia';
import { useWorkspaceId } from '../../app/workspace';
import { formatDate, useT } from '../../i18n';
import { DataTable, type DataTableGroup } from '../../components/DataTable';
import { useTableList, type TableColumn } from '../../components/TableList';
import { HeadSearch } from '../../components/HeadSearch';
import { IconButton } from '../../components/IconButton';
import { PageViewMenu } from '../../components/PageViewMenu';
import { Segmented } from '../../components/Segmented';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { Tooltip } from '../../components/Tooltip';
import { useUndoToast } from '../../components/UndoToast';
import { ChevronDownGlyph, ChevronRightGlyph, DashGlyph, DoneCheckGlyph, InboundGlyph, TransferGlyph, UploadGlyph, WarnTriangleGlyph } from '../../components/icons';
import { ErrorBanner, NoWorkspaceState, PermissionDenied, hasMessage, refusalText, useSkeletonHold } from '../../components/states';
import { LockGlyph } from '../../components/states/glyphs';
import { bookToday } from '../../lib/bookDay';
import { announceAttentionChanged } from '../Attention/attentionSummary';
import { ReasonDialog } from '../SalesOrders/ReasonDialog';
import { DayPanel, Locked, saysWhatItIs, type DayAct, type ItemFacts, type Size } from './DayPanel';
import { RepeatForm, type FormTells, type ItemOption, type PlaceOption } from './RepeatForm';
import { WeekPlan } from './WeekPlan';
import { dayKey, dayRows, daysBetween, parseProposals, parseRepeat, parseRepeatIds, repeatDays, weekdayOf, type DayRow, type GoneMove, type Proposal, type Repeat, type RepeatKind } from './repeats';
import './StockRepeats.css';

const KIND_GLYPH: Record<RepeatKind, typeof UploadGlyph> = { issue: UploadGlyph, receipt: InboundGlyph, transfer: TransferGlyph };
/** The verb each act of a day goes to. */
const DAY_VERB: Record<DayAct, string> = { booked: 'stock_repeat_book', back: 'stock_repeat_book', skipped: 'stock_repeat_skip', again: 'stock_repeat_skip' };
const newKey = (): string => crypto.randomUUID();

type Translate = ReturnType<typeof useT>;

/** «jeden Montag», «alle 2 Wochen am Donnerstag», «jeden Monat am 31.» */
export function rhythmWords(t: Translate, r: Pick<Repeat, 'every' | 'unit' | 'startOn'>): string {
  const one = r.every === 1;
  if (r.unit === 'day') return one ? t('stockRepeats.rhythm.day1') : t('stockRepeats.rhythm.day', { n: String(r.every) });
  if (r.unit === 'week') {
    const weekday = t(`stockRepeats.weekday.${weekdayOf(r.startOn)}`);
    return one ? t('stockRepeats.rhythm.week1', { weekday }) : t('stockRepeats.rhythm.week', { n: String(r.every), weekday });
  }
  const day = String(Number(r.startOn.slice(8, 10)));
  return one ? t('stockRepeats.rhythm.month1', { day }) : t('stockRepeats.rhythm.month', { n: String(r.every), day });
}

/** «seit 3 Tagen», «heute», «in 4 Tagen» */
export function whenWords(t: Translate, on: string, today: string): string {
  const n = daysBetween(today, on);
  if (n === 0) return t('stockRepeats.when.today');
  if (n === -1) return t('stockRepeats.when.since1');
  if (n < 0) return t('stockRepeats.when.since', { n: String(-n) });
  return n === 1 ? t('stockRepeats.when.tomorrow') : t('stockRepeats.when.in', { n: String(n) });
}

export const placeWords = (t: Translate, r: Repeat): string => (r.kind === 'transfer' && r.toLocationName !== null ? t('stockRepeats.place.transfer', { from: r.locationName, to: r.toLocationName }) : r.locationName);

function Kind({ kind }: { kind: RepeatKind }) {
  const t = useT();
  const Glyph = KIND_GLYPH[kind];
  return (
    <span className="stock-repeats__kind">
      <Glyph size={16} aria-hidden="true" />
      {t(`stockRepeats.kind.${kind}`)}
    </span>
  );
}

/** How a day stands: how long it is due or how far away, or what became of it. */
function DayState({ day, today }: { day: DayRow; today: string }) {
  const t = useT();
  const late = day.status === 'due' && day.on < today;
  return (
    <span className="stock-repeats__due" data-late={late ? '' : undefined}>
      {late && <WarnTriangleGlyph size={16} aria-hidden="true" />}
      {day.status === 'booked' && <DoneCheckGlyph size={16} aria-hidden="true" />}
      {day.status === 'skipped' && <DashGlyph size={16} aria-hidden="true" />}
      {day.status === 'due' || day.status === 'next' ? whenWords(t, day.on, today) : t(`stockRepeats.when.${day.status}`)}
    </span>
  );
}

/** What stands where a search or a filter leaves nothing. */
function NothingFound({ label, onClear }: { label?: string; onClear?: () => void }) {
  const t = useT();
  return (
    <div className="stock-repeats__none">
      {t('stockRepeats.none.title')}
      {onClear !== undefined && (
        <button type="button" className="btn btn--ghost" onClick={onClear}>
          {label}
        </button>
      )}
    </div>
  );
}

/** «Fällige Tage»: one row is one day. The heads sort and filter; the groups stay Fällig, Kommt, Erledigt. */
function DaysList({
  days,
  keep,
  size,
  today,
  dueTotal,
  searching,
  onClearSearch,
  folded,
  openDay,
  onOpenDay,
  panel,
}: {
  days: readonly DayRow[];
  keep: (d: DayRow) => boolean;
  size: Size;
  today: string;
  /** How many days are due in all, as the engine counts them. */
  dueTotal: number;
  searching: boolean;
  onClearSearch: () => void;
  /** The done days start folded (`inventory.repeats_done`). */
  folded: boolean;
  openDay: string | null;
  onOpenDay: (key: string | null) => void;
  panel: (row: DayRow) => ReactNode;
}) {
  const t = useT();
  const columns = useMemo<TableColumn<DayRow>[]>(() => {
    const name = (small: ((d: DayRow) => string) | null): TableColumn<DayRow> => ({
      key: 'repeat',
      header: t('stockRepeats.col.repeat'),
      name: true, sortOnly: true,
      value: (d) => d.repeat.name,
      render: (d) =>
        small === null ? (
          d.repeat.name
        ) : (
          <span className="stock-repeats__name">
            {d.repeat.name}
            <small className="t-num">{small(d)}</small>
          </span>
        ),
    });
    const due: TableColumn<DayRow> = { key: 'due', header: t('stockRepeats.col.due'), sortOnly: true, align: 'end', width: 154, value: (d) => d.on, render: (d) => <DayState day={d} today={today} /> };
    if (size === 'phone') return [name((d) => [formatDate(d.on), t(`stockRepeats.kind.${d.repeat.kind}`), placeWords(t, d.repeat)].join(', ')), due];
    const day: TableColumn<DayRow> = { key: 'day', header: t('stockRepeats.col.day'), sortOnly: true, width: size === 'wide' ? 126 : 114, value: (d) => d.on, render: (d) => <span className="t-num">{formatDate(d.on)}</span> };
    const kind: TableColumn<DayRow> = { key: 'kind', header: t('stockRepeats.col.kind'), kind: 'category', width: size === 'wide' ? 188 : 136, value: (d) => t(`stockRepeats.kind.${d.repeat.kind}`), render: (d) => <Kind kind={d.repeat.kind} /> };
    if (size === 'mid') return [day, name((d) => placeWords(t, d.repeat)), kind, due];
    return [
      day,
      name(null),
      kind,
      { key: 'place', header: t('stockRepeats.col.place'), kind: 'category', width: 196, value: (d) => placeWords(t, d.repeat) },
      { key: 'items', header: t('stockRepeats.col.item'), sortOnly: true, align: 'end', width: 116, value: (d) => d.repeat.lines.length, render: (d) => <span className="t-num">{d.repeat.lines.length}</span> },
      due,
    ];
  }, [t, today, size]);
  const group = useCallback(
    (rows: readonly DayRow[]): DataTableGroup<DayRow>[] => {
      const of = (name: DayRow['group']) => rows.filter((d) => d.group === name);
      const due = of('due');
      // More days are due than one answer lists: the group says how many of how many (R24).
      const dueCount = !searching && dueTotal > due.length ? t('stockRepeats.group.of', { shown: String(due.length), total: String(dueTotal) }) : String(due.length);
      const head = (name: string, count: string) => (
        <>
          {name} <span className="stock-repeats__count t-num">{count}</span>
        </>
      );
      return [
        { key: 'due', header: head(t('stockRepeats.group.due'), dueCount), rows: due, fixed: true },
        { key: 'next', header: head(t('stockRepeats.group.next'), String(of('next').length)), rows: of('next'), fixed: true },
        { key: 'done', header: head(t('stockRepeats.group.done'), String(of('done').length)), rows: of('done') },
      ].filter((g) => g.rows.length > 0);
    },
    [t, searching, dueTotal],
  );
  const list = useTableList<DayRow>({ id: `stock-repeats.days.${size}`, columns, rows: days, rowKey: (d) => d.key, loads: 'all', keep, group });
  const none = <NothingFound label={t('stockRepeats.none.filter')} onClear={() => { list.view.clearAll(); onClearSearch(); }} />;
  return (
    <DataTable
      plain
      list={list}
      collapsibleGroups
      defaultCollapsedGroups={folded ? ['done'] : []}
      caption={t('stockRepeats.caption.due_days')}
      noMatch={none}
      expand={{ label: (d) => t('stockRepeats.open.day', { name: d.repeat.name, date: formatDate(d.on) }), openKey: openDay, onOpenChange: onOpenDay, render: (d) => <div className="stock-repeats__op">{panel(d)}</div> }}
    />
  );
}

/** «Je Wiederholung»: one row is a repeat; opened, its days stand under it, newest first, and a day opens in its place. */
function RepeatsList({
  repeats,
  keep,
  days,
  size,
  today,
  onClearSearch,
  openRepeat,
  onOpenRepeat,
  openDay,
  onOpenDay,
  panel,
}: {
  repeats: readonly Repeat[];
  keep: (r: Repeat) => boolean;
  days: readonly DayRow[];
  size: Size;
  today: string;
  onClearSearch: () => void;
  openRepeat: string | null;
  onOpenRepeat: (key: string | null) => void;
  openDay: string | null;
  onOpenDay: (key: string | null) => void;
  panel: (row: DayRow) => ReactNode;
}) {
  const t = useT();
  const columns = useMemo<TableColumn<Repeat>[]>(() => {
    const late = (r: Repeat) => (r.dueDays[0] ?? today) < today;
    const nextWords = (r: Repeat): string => (r.closed ? t('stockRepeats.when.closed') : r.nextOn === null ? '' : formatDate(r.nextOn));
    const dueCell = (r: Repeat, words: string) => (
      <span className="stock-repeats__due t-num" data-late={late(r) ? '' : undefined}>
        {late(r) && <WarnTriangleGlyph size={16} aria-hidden="true" />}
        {words}
      </span>
    );
    if (size === 'phone') {
      return [
        {
          key: 'repeat',
          header: t('stockRepeats.col.repeat'),
          name: true, sortOnly: true,
          value: (r) => r.name,
          render: (r) => (
            <span className="stock-repeats__name">
              {r.name}
              <small>{`${rhythmWords(t, r)}, ${t(`stockRepeats.kind.${r.kind}`)}`}</small>
            </span>
          ),
        },
        { key: 'due', header: t('stockRepeats.col.due'), sortOnly: true, align: 'end', width: 124, value: (r) => r.due, render: (r) => (r.due > 0 ? dueCell(r, t('stockRepeats.when.dueCount', { n: String(r.due) })) : <span className="t-num">{nextWords(r)}</span>) },
      ];
    }
    const wide = size === 'wide';
    return [
      { key: 'repeat', header: t('stockRepeats.col.repeat'), name: true, sortOnly: true, value: (r) => r.name },
      { key: 'rhythm', header: t('stockRepeats.col.rhythm'), sortOnly: true, width: wide ? 244 : 160, value: (r) => rhythmWords(t, r), render: (r) => <span className="stock-repeats__rhythm">{rhythmWords(t, r)}</span> },
      { key: 'kind', header: t('stockRepeats.col.kind'), kind: 'category', width: wide ? 156 : 136, value: (r) => t(`stockRepeats.kind.${r.kind}`), render: (r) => <Kind kind={r.kind} /> },
      ...(wide ? [{ key: 'place', header: t('stockRepeats.col.place'), kind: 'category' as const, width: 212, value: (r: Repeat) => placeWords(t, r) }] : []),
      { key: 'next', header: t('stockRepeats.col.next'), sortOnly: true, align: 'end', width: wide ? 136 : 124, value: (r) => (r.closed ? '9999' : (r.nextOn ?? '9999')), render: (r) => <span className="t-num">{nextWords(r)}</span> },
      { key: 'due', header: t('stockRepeats.col.due'), sortOnly: true, align: 'end', width: 110, value: (r) => r.due, render: (r) => dueCell(r, String(r.due)) },
    ];
  }, [t, size, today]);
  const list = useTableList<Repeat>({ id: `stock-repeats.repeats.${size}`, columns, rows: repeats, rowKey: (r) => r.id, loads: 'all', keep });
  const none = <NothingFound label={t('stockRepeats.none.search')} onClear={() => { list.view.clearAll(); onClearSearch(); }} />;
  return (
    <DataTable
      plain
      list={list}
      caption={t('stockRepeats.caption.per_repeat')}
      noMatch={none}
      expand={{
        label: (r) => t('stockRepeats.open.repeat', { name: r.name }),
        openKey: openRepeat,
        onOpenChange: onOpenRepeat,
        render: (r) => (
          <div className="stock-repeats__op">
            {repeatDays(days, r.id).map((d) => {
              const isOpen = d.key === openDay;
              const Chevron = isOpen ? ChevronDownGlyph : ChevronRightGlyph;
              return (
                <div key={d.key}>
                  <button type="button" className="stock-repeats__dayRow" aria-expanded={isOpen} onClick={() => onOpenDay(isOpen ? null : d.key)}>
                    <span className="stock-repeats__dayOn t-num">{formatDate(d.on)}</span>
                    <span className="stock-repeats__dim">{t(`stockRepeats.weekday.${weekdayOf(d.on)}`)}</span>
                    <span className="stock-repeats__gap" />
                    <DayState day={d} today={today} />
                    <Chevron size={16} aria-hidden="true" />
                  </button>
                  {isOpen && panel(d)}
                </div>
              );
            })}
          </div>
        ),
      }}
    />
  );
}

/** The list before its rows are read: six lines in its card. */
function Waiting() {
  const t = useT();
  return (
    <div className="stock-repeats__wait" role="status" aria-label={t('stockRepeats.waiting')}>
      {[0, 1, 2, 3, 4, 5].map((n) => (
        <div key={n}>
          <i />
          <i />
          <i />
        </div>
      ))}
    </div>
  );
}

/** One line in the list's place, with the way on at the right. */
function OneLine({ words, children }: { words: string; children?: ReactNode }) {
  return (
    <div className="stock-repeats__one">
      <span>{words}</span>
      {children}
    </div>
  );
}

/** How much room the list has. Read before the first paint, so it never shows in another form first. */
function useSize(): [(el: HTMLElement | null) => void, Size] {
  const phone = useMedia('(max-width: 719px)');
  const [el, setEl] = useState<HTMLElement | null>(null);
  const [narrow, setNarrow] = useState(false);
  useLayoutEffect(() => {
    if (el === null || typeof ResizeObserver === 'undefined') return undefined;
    const read = () => {
      const width = el.getBoundingClientRect().width;
      if (width > 0) setNarrow(width < 980);
    };
    read();
    const watch = new ResizeObserver(read);
    watch.observe(el);
    return () => watch.disconnect();
  }, [el]);
  return [setEl, phone ? 'phone' : narrow ? 'mid' : 'wide'];
}

type Read = { state: 'loading' } | { state: 'off' } | { state: 'denied'; refusal: Err } | { state: 'error'; error: Err } | { state: 'ok'; repeats: Repeat[]; today: string; dueTotal: number };

export interface StockRepeatsProps {
  /** On a tab of «Wiederkehrend» (`inventory.repeats_view = per_repeat`): the page's own head holds the tools. */
  headSlots?: { tools: HTMLElement | null; act: HTMLElement | null };
  /** How many repeats there are, once they are read. */
  onCount?: (count: number) => void;
}

export function StockRepeats({ headSlots, onCount }: StockRepeatsProps = {}) {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const canWrite = useCan(CAP.manageMasterData);
  const [view] = usePref<string>('inventory.repeats_view');
  const [doneView] = usePref<string>('inventory.repeats_done');
  const canDecide = useCan('manage_agent_dial');
  // Cancelling a delivery note is a sales act that moves goods: the engine asks for both rights.
  const canIssue = useCan(CAP.issue);
  const holdsCancel = useCan(CAP.cancelBookings);
  const canCancel = canIssue && canWrite && holdsCancel;
  const mayTakeBack = canWrite && holdsCancel;
  const canSwitch = useCan(CAP.manageSettings);
  const tabLocked = usePageLocked('recurring');
  const [box, size] = useSize();
  /** The page stays in use beside the form: another repeat's form closes the open one first, so nothing typed in it is lost. */
  const formCloser = useRef<(() => void) | null>(null);
  /** The form: a repeat's id, `new`, or closed. */
  const [form, setForm] = useState<string | null>(null);
  const formNow = useRef<string | null>(null);
  formNow.current = form;
  /** Every new repeat is a form of its own, also right after the one before was written down. */
  const [newNo, setNewNo] = useState(0);
  const openForm = (id: string) => {
    // Also from a message that was said while another form stood open.
    if (id === formNow.current) return;
    if (id === 'new') setNewNo((n) => n + 1);
    formCloser.current?.();
    setForm(id);
  };
  const [read, setRead] = useState<Read>({ state: 'loading' });
  const [readItems, setItems] = useState<(ItemOption & ItemFacts)[]>([]);
  const [places, setPlaces] = useState<PlaceOption[]>([]);
  const [query, setQuery] = useState('');
  const [openDay, setOpenDay] = useState<string | null>(null);
  const [openRepeat, setOpenRepeat] = useState<string | null>(null);
  const [proposals, setProposals] = useState<ReadonlyMap<string, Proposal>>(new Map());
  /** Goods to bring back by cancelling a delivery note: its reason is asked for first. */
  const [cancelling, setCancelling] = useState<{ row: DayRow; move: GoneMove } | null>(null);
  const [readNo, setReadNo] = useState(0);
  const [created, setCreated] = useState<Repeat | null>(null);
  const toast = useUndoToast('pill');
  const seq = useRef(0);
  const showSkeleton = useSkeletonHold(read.state === 'loading');

  const load = useCallback(
    async (quiet: boolean) => {
      if (workspaceId === null) return;
      const mine = ++seq.current;
      if (!quiet) setRead({ state: 'loading' });
      const [dueRes, listRes] = await Promise.all([client.call('stock_repeat_list', { workspaceId, due: true }), client.call('stock_repeat_list', { workspaceId })]);
      if (mine !== seq.current) return;
      const refused = isErr(dueRes.body) ? dueRes.body : isErr(listRes.body) ? listRes.body : null;
      if (refused !== null) {
        if (refused.error === 'setting_off') return setRead({ state: 'off' });
        if (refused.error === 'permission_denied') return setRead({ state: 'denied', refusal: refused });
        return setRead({ state: 'error', error: refused });
      }
      const due = dueRes.body as { today?: unknown; total?: unknown };
      const [details, drafted] = await Promise.all([
        Promise.all(parseRepeatIds(listRes.body).map((repeatId) => client.call('stock_repeat_list', { workspaceId, repeatId }))),
        client.call('list_drafted_actions', { workspaceId, status: 'pending' }),
      ]);
      if (mine !== seq.current) return;
      const failed = details.find((d) => isErr(d.body));
      if (failed !== undefined && isErr(failed.body)) return setRead({ state: 'error', error: failed.body });
      // What an agent proposes is an extra: a person who may not read it sees the plain day.
      setProposals(isErr(drafted.body) ? new Map() : parseProposals(drafted.body));
      setReadNo((n) => n + 1);
      setRead({
        state: 'ok',
        repeats: details.map((d) => parseRepeat(d.body)).filter((r): r is Repeat => r !== null),
        today: typeof due.today === 'string' ? due.today : bookToday(),
        dueTotal: typeof due.total === 'number' ? due.total : 0,
      });
    },
    [client, workspaceId],
  );

  useEffect(() => {
    void load(false);
  }, [load]);

  // What the form and the opened day name beside the repeat: the stocked items with their unit, and the places.
  useEffect(() => {
    if (workspaceId === null) return;
    let live = true;
    void Promise.all([client.call('list_items', { workspaceId }), client.call('stock_on_hand', { workspaceId })]).then(([itemsRes, stockRes]) => {
      if (!live) return;
      const found = isErr(itemsRes.body) ? [] : ((itemsRes.body as { items?: unknown }).items ?? []);
      setItems(
        (Array.isArray(found) ? found : [])
          .filter((r): r is Record<string, unknown> => r !== null && typeof r === 'object' && typeof r.id === 'string' && r.trackStock === true)
          .map((r) => ({ id: String(r.id), name: String(r.name ?? ''), unit: typeof r.unit === 'string' && r.unit !== '' ? r.unit : null, tracking: typeof r.trackingMode === 'string' ? r.trackingMode : null })),
      );
      const locs = isErr(stockRes.body) ? [] : ((stockRes.body as { locations?: unknown }).locations ?? []);
      setPlaces(
        (Array.isArray(locs) ? locs : [])
          .filter((r): r is Record<string, unknown> => r !== null && typeof r === 'object' && typeof r.id === 'string')
          .map((r) => ({ id: String(r.id), name: String(r.name ?? '') })),
      );
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId]);

  // An item's unit in the words the item page prints («Stück» for `piece`); a unit of the company's own stays as written.
  const items = useMemo(() => readItems.map((i) => ({ ...i, unit: i.unit !== null && hasMessage(`item.unit.${i.unit}`) ? t(`item.unit.${i.unit}`) : i.unit })), [readItems, t]);
  const facts = useMemo(() => new Map<string, ItemFacts>(items.map((i) => [i.id, { unit: i.unit, tracking: i.tracking }])), [items]);
  const repeats = read.state === 'ok' ? read.repeats : [];
  const today = read.state === 'ok' ? read.today : '';
  const keepRepeat = useCallback(
    (r: Repeat) => {
      const q = query.trim().toLocaleLowerCase('de-CH');
      return q === '' || [r.name, r.locationName, r.toLocationName ?? '', rhythmWords(t, r), t(`stockRepeats.kind.${r.kind}`), ...r.lines.map((l) => l.itemName)].some((s) => s.toLocaleLowerCase('de-CH').includes(q));
    },
    [query, t],
  );
  const keepDay = useCallback((d: DayRow) => keepRepeat(d.repeat), [keepRepeat]);
  const shown = useMemo(() => repeats.filter(keepRepeat), [repeats, keepRepeat]);
  const allDays = useMemo(() => {
    const g = dayRows(repeats);
    return [...g.due, ...g.next, ...g.done];
  }, [repeats]);
  /** The reason of a refused act of a day, for the page's message. */
  const why = useCallback(
    (body: Err) =>
      typeof body.available === 'number'
        ? t('stockRepeats.day.undoShort', { available: String(body.available) })
        : body.error === 'stock_repeat_booked'
          ? t('stockRepeats.day.already')
          : refusalText(t, body, { own: 'stockRepeats.errors' }),
    [t],
  );

  /**
   * THE one place a day's verb is called from. The page owns the call, so an answer always has somebody to tell: a
   * refusal stands at the day when it is open and is said by the page when it is not, in the words of the act that
   * was refused (never «nicht gebucht» for a take-back). One call per day at a time.
   */
  const [busyDays, setBusyDays] = useState<ReadonlySet<string>>(new Set());
  const [refused, setRefused] = useState<ReadonlyMap<string, Err>>(new Map());
  const running = useRef(new Set<string>());
  const openNow = useRef<string | null>(null);
  openNow.current = openDay;
  /** How each day stands now, for an undo step that somebody has overtaken by hand. */
  const statusNow = useRef(new Map<string, string>());
  statusNow.current = new Map(allDays.map((d) => [d.key, d.status]));
  const forget = useCallback((row: DayRow) => setRefused((now) => (now.has(row.key) ? new Map([...now].filter(([k]) => k !== row.key)) : now)), []);
  const runDay = useCallback(
    async (row: DayRow, what: DayAct, input: Record<string, unknown>, undo = false): Promise<boolean | 'gone'> => {
      if (workspaceId === null || running.current.has(row.key)) return false;
      // An undo step whose day no longer stands as the step left it has nothing to take back (the day was taken back
      // or offered again by its own button): nothing is sent, nothing is said, and the step leaves the line of steps.
      const stands = statusNow.current.get(row.key);
      if (undo && stands !== undefined && stands !== (what === 'back' ? 'booked' : 'skipped')) return 'gone';
      running.current.add(row.key);
      setBusyDays(new Set(running.current));
      forget(row);
      const res = await client.call(DAY_VERB[what], { workspaceId, repeatId: row.repeat.id, on: row.on, ...input, idempotencyKey: newKey() });
      running.current.delete(row.key);
      setBusyDays(new Set(running.current));
      const words = { name: row.repeat.name, date: formatDate(row.on) };
      if (isErr(res.body)) {
        const body = res.body;
        setRefused((now) => new Map(now).set(row.key, body));
        // Open, the day says it at the field that stops it. Closed (or an undo from a message), the page says it.
        if (undo || openNow.current !== row.key) toast.refuse(t(`stockRepeats.day.refused.${what}`, { ...words, why: why(body) }));
        await load(true);
        return false;
      }
      // Only the day that was handled closes: an answer that comes late leaves another opened day alone.
      // Taken back or offered again it stays, now with its fields.
      const seen = openNow.current === row.key;
      if (what === 'booked' || what === 'skipped') setOpenDay((now) => (now === row.key ? null : now));
      await load(true);
      if (undo) return true;
      if (what === 'booked') toast.say(t('stockRepeats.day.said.booked', words), mayTakeBack ? () => runDay(row, 'back', { takeBack: true }, true) : undefined);
      else if (what === 'skipped') toast.say(t('stockRepeats.day.said.skipped', words), () => runDay(row, 'again', { offerAgain: true }, true));
      else if (!seen) toast.say(t(what === 'back' ? 'stockRepeats.day.said.back' : 'stockRepeats.day.said.again', words));
      return true;
    },
    [client, workspaceId, load, t, toast, why, forget, mayTakeBack],
  );
  const onAct = useCallback((row: DayRow, what: DayAct, input: Record<string, unknown>) => void runDay(row, what, input), [runDay]);


  /** What an agent proposes, taken as it is, booked by hand with the person's own changes, or turned down. */
  const decide = useCallback(
    async (row: DayRow, proposal: Proposal, yes: boolean, instead?: Record<string, unknown>) => {
      if (workspaceId === null || running.current.has(row.key)) return;
      if (instead !== undefined) {
        // The day is booked once, by the person; the proposal has nothing left to do and goes.
        if ((await runDay(row, 'booked', instead)) !== true) return;
        await client.call('reject_drafted_action', { workspaceId, actionId: proposal.actionId });
        announceAttentionChanged();
        await load(true);
        return;
      }
      running.current.add(row.key);
      setBusyDays(new Set(running.current));
      forget(row);
      const res = await client.call(yes ? 'approve_drafted_action' : 'reject_drafted_action', { workspaceId, actionId: proposal.actionId });
      running.current.delete(row.key);
      setBusyDays(new Set(running.current));
      const words = { name: row.repeat.name, date: formatDate(row.on) };
      if (isErr(res.body)) {
        const body = res.body;
        setRefused((now) => new Map(now).set(row.key, body));
        if (openNow.current !== row.key) toast.refuse(t(yes ? 'stockRepeats.day.refused.booked' : 'stockRepeats.day.refused.declined', { ...words, why: why(body) }));
        await load(true);
        return;
      }
      announceAttentionChanged();
      if (yes) {
        setOpenDay((now) => (now === row.key ? null : now));
        await load(true);
        toast.say(t('stockRepeats.day.said.booked', words), mayTakeBack ? () => runDay(row, 'back', { takeBack: true }, true) : undefined);
      } else await load(true);
    },
    [client, workspaceId, runDay, load, forget, t, toast, why, mayTakeBack],
  );

  /** Goods are back at the place: the day says no longer that they are missing, once enough are there. */
  const returned = useCallback((row: DayRow, qty: number) => {
    setRefused((now) => {
      const held = now.get(row.key);
      if (held === undefined || typeof held.available !== 'number' || typeof held.requested !== 'number') return now;
      const available = held.available + qty;
      const next = new Map(now);
      if (available >= Math.abs(held.requested)) next.delete(row.key);
      else next.set(row.key, { ...held, available });
      return next;
    });
  }, []);
  const bringBack = useCallback(
    async (row: DayRow, move: GoneMove) => {
      if (move.undo?.act === 'delivery_note_reverse') return setCancelling({ row, move });
      if (move.undo === null) return;
      const { repeatId, on } = move.undo;
      const repeat = repeats.find((r) => r.id === repeatId);
      // An older day than the list holds is taken back all the same.
      const other = allDays.find((d) => d.repeat.id === repeatId && d.on === on) ?? (repeat === undefined ? undefined : { key: dayKey(repeatId, on), group: 'done' as const, repeat, on, status: 'booked' as const, handled: null });
      if (other !== undefined && (await runDay(other, 'back', { takeBack: true })) === true) returned(row, move.qty);
    },
    [allDays, repeats, runDay, returned],
  );
  const cancelNote = async (reason: string): Promise<Err | null> => {
    if (workspaceId === null || cancelling === null || cancelling.move.undo?.act !== 'delivery_note_reverse') return null;
    const { row, move } = cancelling;
    const res = await client.call('delivery_note_reverse', { workspaceId, deliveryNoteId: cancelling.move.undo.deliveryNoteId, reason, idempotencyKey: newKey() });
    if (isErr(res.body)) return res.body;
    setCancelling(null);
    returned(row, move.qty);
    await load(true);
    const unit = facts.get(move.itemId)?.unit ?? '';
    const place = row.repeat.toLocationName ?? row.repeat.locationName;
    toast.say(t('stockRepeats.day.said.cancelled', { name: t('stockRepeats.day.note', { number: move.name ?? '' }), qty: `${plainNumber(move.qty)} ${unit}`.trim(), place: t(saysWhatItIs(place) ? 'stockRepeats.day.backIn' : 'stockRepeats.day.backAt', { place }) }));
    return null;
  };

  const setting = async (value: 'on' | 'off') => {
    if (workspaceId === null) return;
    const res = await client.call('settings_set', { workspaceId, key: 'stock.repeats', value, idempotencyKey: newKey() });
    if (isErr(res.body)) toast.refuse(refusalText(t, res.body));
    else await load(true);
  };

  const panel = (row: DayRow) => {
    const proposal = proposals.get(row.key) ?? null;
    return (
      <DayPanel
        // The lines belong to the key: a line added to the repeat while its day is open gets its field, and so does a proposal.
        key={`${row.key}:${proposal?.actionId ?? ''}:${row.repeat.lines.map((l) => `${l.itemId}x${l.qty}`).join(',')}`}
        row={row}
        size={size}
        today={today}
        items={facts}
        canWrite={canWrite}
        canDecide={canDecide}
        canCancel={canCancel}
        canTakeBack={mayTakeBack}
        proposal={proposal}
        busy={busyDays.has(row.key)}
        refusal={refused.get(row.key) ?? null}
        readNo={readNo}
        onAct={onAct}
        onDecide={(r, p, yes, instead) => void decide(r, p, yes, instead)}
        onReturn={(r, m) => void bringBack(r, m)}
        onClearRefusal={forget}
        onEdit={() => openForm(row.repeat.id)}
      />
    );
  };

  const count = read.state === 'ok' ? read.repeats.length : null;
  useEffect(() => {
    if (count !== null) onCount?.(count);
  }, [count, onCount]);

  if (workspaceId === null) return <NoWorkspaceState body={t('stockRepeats.noWorkspace')} />;

  // «Je Wiederholung» is a tab of «Wiederkehrend» (the owner's pick), for a person that page is open to.
  if (view === 'per_repeat' && headSlots === undefined && !tabLocked && read.state === 'ok') return <Navigate to="/recurring?tab=lager" replace />;

  const switchedOn = read.state !== 'off';
  const gear = (
    <PageViewMenu
      roomy
      keys={view === 'due_days' ? ['inventory.repeats_view', 'inventory.repeats_done'] : ['inventory.repeats_view']}
      labels={{ 'inventory.repeats_view': t('stockRepeats.gear.view'), 'inventory.repeats_done': t('stockRepeats.gear.done') }}
      tables={false}
      reset={false}
      lead={
        <div className="page-view__choice">
          <span className="page-view__label" id="stock-repeats-switch">
            {t('stockRepeats.gear.on')}
          </span>
          <Segmented
            labelledBy="stock-repeats-switch"
            value={switchedOn ? 'on' : 'off'}
            disabled={!canSwitch}
            options={[
              { value: 'off', label: t('stockRepeats.gear.off') },
              { value: 'on', label: t('stockRepeats.gear.onWord') },
            ]}
            onChange={(v) => void setting(v)}
          />
        </div>
      }
    />
  );
  const tools = (
    <>
      <HeadSearch value={query} onChange={setQuery} label={t('stockRepeats.search')} small />
      {gear}
    </>
  );
  const newAct =
    read.state !== 'loading' && (read.state !== 'ok' || repeats.length === 0) ? null : canWrite ? (
      <IconButton icon="add" small context={t('stockRepeats.new')} name={t('stockRepeats.new')} onClick={() => openForm('new')} />
    ) : (
      <Tooltip content={t('stockRepeats.day.noRight')}>
        <button type="button" className="btn btn--ghost btn--icon btn--sm" aria-disabled="true">
          <LockGlyph size={16} />
          <span className="visually-hidden">{t('stockRepeats.new')}</span>
        </button>
      </Tooltip>
    );
  const answered = read.state === 'ok' || read.state === 'off' || read.state === 'loading';
  const header =
    headSlots === undefined ? (
      <SurfaceHeader
        title={t('stockRepeats.title')}
        actions={
          answered ? (
            <>
              {tools}
              {newAct}
            </>
          ) : undefined
        }
      />
    ) : (
      <>
        {headSlots.tools !== null && answered && createPortal(tools, headSlots.tools)}
        {headSlots.act !== null && createPortal(newAct, headSlots.act)}
      </>
    );

  /** What a form tells the page: its writes go over the record's desk or the kept entry, and outlive the form. */
  const tells: FormTells = {
    onSaved: () => void load(true),
    onCreated: (made, here) => {
      toast.say(t('stockRepeats.form.said.new', { name: made.name }));
      // The form goes on as the form of the repeat it wrote down.
      if (here) {
        setCreated(made);
        setForm(made.id);
      }
    },
    onEnded: (name, reopened, undo) => toast.say(t(reopened ? 'stockRepeats.form.said.reopened' : 'stockRepeats.form.said.ended', { name }), reopened ? undefined : undo),
    onRefusedUnseen: (what, name, reason, id) =>
      toast.refuse(t(`stockRepeats.form.refused.${what}`, { name: name === '' ? t('stockRepeats.new') : name, why: reason }), id === null ? undefined : { label: t('stockRepeats.form.open'), run: () => openForm(id) }),
    onUnsendable: (name, missing, id) =>
      toast.refuse(
        t('stockRepeats.form.unsendable', { name: name === '' ? t('stockRepeats.new') : name, what: missing.map((m) => t(`stockRepeats.form.${m}`)).join(', ') }),
        id === null ? undefined : { label: t('stockRepeats.form.open'), run: () => openForm(id) },
      ),
  };

  const closeForm = () => {
    setForm(null);
    setCreated(null);
  };
  // A repeat just written down stands in the form before the list has read it.
  const formRepeat = form === null || form === 'new' ? null : (repeats.find((r) => r.id === form) ?? (created?.id === form ? created : null));
  const drawer =
    form !== null && read.state === 'ok' && (form === 'new' || formRepeat !== null) ? (
      <RepeatForm key={form === 'new' || created?.id === form ? `new-${newNo}` : form} repeat={formRepeat} today={today} items={items} places={places} canWrite={canWrite} workspaceId={workspaceId} tells={tells} closer={formCloser} onClose={closeForm} />
    ) : null;

  const clearSearch = () => setQuery('');
  let body;
  if (read.state === 'loading') {
    body = showSkeleton ? <Waiting /> : null;
  } else if (read.state === 'off') {
    body = (
      <OneLine words={t('stockRepeats.off.title')}>
        {canSwitch ? (
          <button type="button" className="btn btn--secondary" onClick={() => void setting('on')}>
            {t('stockRepeats.off.action')}
          </button>
        ) : (
          <Locked label={t('stockRepeats.off.action')} reason={t('stockRepeats.off.noRight')} />
        )}
      </OneLine>
    );
  } else if (read.state === 'denied') {
    body = <PermissionDenied refusal={read.refusal} />;
  } else if (read.state === 'error') {
    body = <ErrorBanner error={read.error} onRetry={() => void load(false)} />;
  } else if (repeats.length === 0) {
    body = (
      <OneLine words={t('stockRepeats.empty.title')}>
        {form !== null ? null : canWrite ? (
          <button type="button" className="btn btn--secondary" onClick={() => openForm('new')}>
            {t('stockRepeats.new')}
          </button>
        ) : (
          <Locked label={t('stockRepeats.new')} reason={t('stockRepeats.day.noRight')} />
        )}
      </OneLine>
    );
  } else if (view === 'week_plan') {
    body = <WeekPlan key={size} size={size} repeats={shown} today={today} openDay={openDay} onOpenDay={setOpenDay} onEdit={openForm} panel={panel} state={(d) => <DayState day={d} today={today} />} rhythm={(r) => rhythmWords(t, r)} none={<NothingFound />} />;
  } else if (view === 'per_repeat') {
    body = (
      <RepeatsList
        key={size}
        repeats={repeats}
        keep={keepRepeat}
        days={allDays}
        size={size}
        today={today}
        onClearSearch={clearSearch}
        openRepeat={openRepeat}
        onOpenRepeat={(key) => {
          setOpenRepeat(key);
          // The day that waits longest opens with its repeat, else the next one.
          const mine = allDays.filter((d) => d.repeat.id === key);
          setOpenDay((mine.find((d) => d.status === 'due') ?? mine.find((d) => d.status === 'next') ?? mine[0])?.key ?? null);
        }}
        openDay={openDay}
        onOpenDay={setOpenDay}
        panel={panel}
      />
    );
  } else {
    body = <DaysList key={`${doneView}:${size}`} size={size} days={allDays} keep={keepDay} today={today} dueTotal={read.dueTotal} searching={query.trim() !== ''} onClearSearch={clearSearch} folded={doneView !== 'show'} openDay={openDay} onOpenDay={setOpenDay} panel={panel} />;
  }

  return (
    <section ref={box} className="stock-repeats" data-view={view}>
      {header}
      {body}
      {drawer}
      {cancelling !== null && (
        <ReasonDialog
          title={t('stockRepeats.day.cancelTitle', { number: cancelling.move.name ?? '' })}
          actionLabel={t('stockRepeats.day.cancel')}
          onConfirm={cancelNote}
          onClose={() => setCancelling(null)}
          errorText={(e) => refusalText(t, e)}
        />
      )}
      {toast.toast}
    </section>
  );
}

export { dayKey };
export default StockRepeats;
