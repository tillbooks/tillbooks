/**
 * B01, Zeit (`/time`): timers, the timesheet, the submit/approve/lock chain, and the Tarife card.
 *
 * WHY IT IS A ROUTE OF ITS OWN (spec §6): no existing surface hosts a live timer plus a timesheet;
 * it is the cluster-B entry point beside `/projects`. The Tarife card lives here as a SECTION
 * rather than on Setup, because Setup is A00's surface (the reconciled spec records the move).
 *
 * THE PERMISSION GATES HERE ARE A CONVENIENCE AND NOT THE ENFORCEMENT (the standing Studio rule):
 * `whoami` is the one source, it fails open, and the engine is the real gate. Freigeben/Sperren
 * are HIDDEN without `time.approve` (spec §6: never shown-then-rejected), the capture controls
 * follow `time.write`, and the Tarife form follows `manage_master_data`.
 *
 * The `no_rate_defined` refusal renders as the honest empty-state hint "Bitte zuerst einen Tarif
 * hinterlegen" pointing at the Tarife card below, never as a silent 0-rate entry (US-B01.5).
 *
 * D239 (area 09, layout A: a list with a row detail): the Stop pill names only the person's own timer
 * (pj-te-timer-other); every write runs once per click (`writeOnce.ts`, pj-te-double); Einreichen submits the
 * person's own period (pj-appr-own); a refusal that asks for a reason (a locked period, a paused project) offers
 * one inline and repeats the write with it; a forgotten timer asks for its real end (pj-te-timer-long); the
 * entry form is the G23 `time_entry` form (`EntryForm.tsx`); the sheet filters by project, person, status and
 * days (pj-list-time) and, when the setting is on, acts on a selection (pj-list-bulk); the Woche view is the grid
 * (pj-te-week); the row detail carries why and the history (`EntryDetail.tsx`); CSV in and out (pj-io-*). The
 * Tarife form names a client, a person or an activity by name (pj-rate-ref) and sets the cost rate, the currency
 * and, when day rates are on, the unit (pj-rate-cost-ui, pj-rate-day).
 */
import { useCallback, useEffect, useMemo, useState } from 'react';

import { usePageParams } from '../../lib/addressState';
import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { CAP, useCapabilities } from '../../lib/capabilities';
import { useLandingTab } from '../../lib/page-access';
import { useWorkspaceId } from '../../app/workspace';
import { useT, useI18n, formatMoney } from '../../i18n';
import { EmptyState, ErrorBanner, NoWorkspaceState, PermissionDenied, useSkeletonHold, refusalText } from '../../components/states';
import { Status, type StatusKind } from '../../components/Status';
import { formatCalendar } from '../../lib/format';
import { LockGlyph } from '../../components/states/glyphs';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { DataTable } from '../../components/DataTable';
import { useTableList, useTablePick, type TableColumn } from '../../components/TableList';
import { HeaderStrip } from '../../components/HeaderFilter/HeaderFilter';
import { Select } from '../../components/Select';
import { Segmented } from '../../components/Segmented';
import { IconButton } from '../../components/IconButton';
import { OverflowMenu, type OverflowMenuItem } from '../../components/OverflowMenu';
import { ActorLabel } from '../../lib/useMemberNames';
import { useSeatLabel } from './seatLabels';
import {
  TIME_STATUSES,
  formatMinutes,
  parseEntries,
  parseRateCards,
  type RateCard,
  type TimeEntry,
  hoursBucket,
  hoursOf,
} from './model';
import { EntryForm, type Ref } from './EntryForm';
import { EntryDetail } from './EntryDetail';
import { ImportPanel } from './ImportPanel';
import { WeekGrid, addDays, mondayOf } from './WeekGrid';
import { useTimeSettings } from './timeSettings';
import { useWriteOnce } from './writeOnce';
import { useKeptForm } from '../../lib/useKeptForm';
import { Unbilled } from './Unbilled';
import { Retainers } from './Retainers';
import { HoursBoard } from './HoursBoard';
import { Link } from 'react-router-dom';
import { Tabs } from '../../components/Tabs';
import { PageViewMenu } from '../../components/PageViewMenu';
import { usePref } from '../../lib/prefs';
import { DateField } from '../../components/DateField';
import { FilterBar } from '../../components/FilterBar';
import { usePhone } from '../Projects/usePhone';
import { RETAINER_LIST_COLUMNS } from '../../../../src/core/customization/prefDefs/recurring.js';
import './Time.css';
import { bookToday } from '../../lib/bookDay';

interface ProjectRef {
  id: string;
  code: string;
  name: string;
}

function parseProjects(body: unknown): ProjectRef[] {
  const raw = (body as { projects?: unknown })?.projects;
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((p): p is { id: string; code?: string; name?: string } => p !== null && typeof p === 'object' && typeof (p as { id?: unknown }).id === 'string')
    .map((p) => ({ id: p.id, code: typeof p.code === 'string' ? p.code : '', name: typeof p.name === 'string' ? p.name : '' }));
}

function parseRefs(body: unknown, key: string, keep: (row: Record<string, unknown>) => boolean = () => true): Ref[] {
  const raw = (body as Record<string, unknown>)?.[key];
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((r): r is Record<string, unknown> => r !== null && typeof r === 'object' && typeof (r as { id?: unknown }).id === 'string')
    .filter(keep)
    .map((r) => ({ id: r.id as string, label: typeof r.name === 'string' ? r.name : (r.id as string) }));
}

interface SavedView {
  id: string;
  name: string;
}

function parseViews(body: unknown): SavedView[] {
  const raw = (body as { savedViews?: unknown })?.savedViews;
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((v): v is { viewId?: string; id?: string; name: string } => v !== null && typeof v === 'object' && typeof (v as { name?: unknown }).name === 'string')
    .map((v) => ({ id: (v.viewId ?? v.id ?? '') as string, name: v.name }))
    .filter((v) => v.id !== '');
}

/**
 * An entry's state as the one `Status` word (K-22): open has nothing to act on yet, submitted waits
 * for approval, approved and billed are done, a locked period is out of play. An icon-set glyph
 * beside the word, never a text glyph.
 */
const TIME_TABS = ['time', 'bill', 'ret'] as const;

const TIME_STATUS_KIND: Record<TimeEntry['status'], StatusKind> = {
  open: 'neutral',
  submitted: 'pending',
  approved: 'success',
  locked: 'inactive',
  billed: 'success',
};

/** A refused write that a reason (or a real end) may carry through: the write to repeat with it. */
interface Pending {
  slot: string;
  action: string;
  input: Record<string, unknown>;
  error: Err;
}

interface Filters {
  projectId: string;
  userId: string;
  status: string;
  from: string;
  to: string;
}

const NO_FILTERS: Filters = { projectId: '', userId: '', status: '', from: '', to: '' };

/** The current period in the unit the workspace submits by (pj-appr-week). */
function currentPeriod(unit: 'month' | 'week'): string {
  const today = bookToday();
  if (unit === 'month') return today.slice(0, 7);
  const d = new Date(`${today}T12:00:00.000Z`);
  const dow = d.getUTCDay() === 0 ? 7 : d.getUTCDay();
  const thursday = new Date(d.getTime() + (4 - dow) * 86400000);
  const year = thursday.getUTCFullYear();
  const week = Math.floor((thursday.getTime() - Date.UTC(year, 0, 1, 12)) / (7 * 86400000)) + 1;
  return `${year}-W${String(week).padStart(2, '0')}`;
}

/**
 * The periods a person submits, newest first: the current one and the eleven before it, `YYYY-MM` or `YYYY-Www`.
 * A select of named periods instead of a native month or week input (house rule, STOP 3 B6).
 */
function recentPeriods(unit: 'month' | 'week'): string[] {
  const out: string[] = [];
  const today = new Date(`${bookToday()}T12:00:00.000Z`);
  if (unit === 'month') {
    for (let i = 0; i < 12; i += 1) {
      const d = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - i, 1, 12));
      out.push(d.toISOString().slice(0, 7));
    }
    return out;
  }
  for (let i = 0; i < 12; i += 1) {
    const d = new Date(today.getTime() - i * 7 * 86400000);
    const dow = d.getUTCDay() === 0 ? 7 : d.getUTCDay();
    const thursday = new Date(d.getTime() + (4 - dow) * 86400000);
    const year = thursday.getUTCFullYear();
    const week = Math.floor((thursday.getTime() - Date.UTC(year, 0, 1, 12)) / (7 * 86400000)) + 1;
    out.push(`${year}-W${String(week).padStart(2, '0')}`);
  }
  return out;
}

/** A period in words: "November 2026" or "KW 48 2026". */
function periodLabelIn(locale: string, period: string, weekWord: string): string {
  const week = /^(\d{4})-W(\d{2})$/.exec(period);
  if (week !== null) return `${weekWord} ${Number(week[2])} ${week[1]}`;
  const d = new Date(`${period}-01T12:00:00.000Z`);
  return Number.isNaN(d.getTime()) ? period : new Intl.DateTimeFormat(locale, { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(d);
}

/** Whether an entry's work day falls in a period (`YYYY-MM` or `YYYY-Www`). */
function inPeriod(entry: TimeEntry, period: string): boolean {
  if (/^\d{4}-\d{2}$/.test(period)) return entry.workDay.startsWith(period);
  const m = /^(\d{4})-W(\d{2})$/.exec(period);
  if (m === null) return false;
  const jan4 = new Date(Date.UTC(Number(m[1]), 0, 4, 12));
  const dow = jan4.getUTCDay() === 0 ? 7 : jan4.getUTCDay();
  const monday = new Date(jan4.getTime() - (dow - 1) * 86400000 + (Number(m[2]) - 1) * 7 * 86400000).toISOString().slice(0, 10);
  return mondayOf(entry.workDay) === monday;
}

function download(name: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
}

export function Time() {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const { can, whoami } = useCapabilities();
  // K-38: a seat is named through the shared rule, never printed as "user_1".
  const seatLabel = useSeatLabel();
  const { settings, groups } = useTimeSettings(workspaceId);
  const { keyFor, once, saving } = useWriteOnce();

  const [entries, setEntries] = useState<TimeEntry[]>([]);
  const [totalMinutes, setTotalMinutes] = useState(0);
  const [billableMinor, setBillableMinor] = useState(0);
  const [ratesHidden, setRatesHidden] = useState(false);
  const [cards, setCards] = useState<RateCard[]>([]);
  const [projects, setProjects] = useState<ProjectRef[]>([]);
  const [activities, setActivities] = useState<Ref[]>([]);
  const [contacts, setContacts] = useState<Ref[]>([]);
  const [members, setMembers] = useState<Ref[]>([]);
  const [views, setViews] = useState<SavedView[]>([]);
  const [viewId, setViewId] = useState('');
  const [filters, setFilters] = useState<Filters>(NO_FILTERS);
  const [loading, setLoading] = useState(true);
  // K-34: the table's own skeleton, never before 200ms and never for less than 300ms once shown.
  const showSkeleton = useSkeletonHold(loading);
  const [failed, setFailed] = useState(false);
  const [denied, setDenied] = useState(false);
  const [writeError, setWriteError] = useState<Err | null>(null);
  // The entry just saved stands at the same time as another one of the same person (`time.overlap` = `warn`).
  const [overlaps, setOverlaps] = useState(false);
  const [pending, setPending] = useState<Pending | null>(null);
  const [reason, setReason] = useState('');
  const [realEnd, setRealEnd] = useState('');
  const [timerProjectId, setTimerProjectId] = useState('');
  const [logging, setLogging] = useState(false);
  const newEntry = useKeptForm(workspaceId, 'time.entry.new', { onAct: () => setWriteError(null) });
  const [editingId, setEditingId] = useState<string | null>(null);
  const [detailId, setDetailId] = useState<string | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [moveTo, setMoveTo] = useState('');
  const [mode, setMode] = useState<'list' | 'week' | null>(null);
  const [importing, setImporting] = useState(false);
  const [period, setPeriod] = useState(() => currentPeriod('month'));
  const [approvePerson, setApprovePerson] = useState('');
  const [search, setSearch] = useState('');
  const [datesShown, setDatesShown] = useState(false);
  const [filtersShown, setFiltersShown] = useState(false);
  const [billSummary, setBillSummary] = useState<string | null>(null);

  // UI pass 25.11.2026 (pick A): Zeit, Nicht verrechnet and Mandate are tabs of one page, no longer one long scroll.
  const [params, setParams] = usePageParams();
  // Without a tab in the address the page opens on the first one the person may read (ui87, A5a).
  const landing = useLandingTab('time', TIME_TABS, null);
  const tab = TIME_TABS.find((id) => id === params.get('tab')) ?? landing;
  const setTab = (id: string) => {
    const next = new URLSearchParams(params);
    if (id === landing) next.delete('tab');
    else next.set('tab', id);
    setParams(next, { replace: true });
  };
  const [layout] = usePref<string>('projects.page_layout');
  const [personView] = usePref<string>('time.capture_view_person');
  const [capacityShown] = usePref<string>('time.week_capacity');
  const [mandateColumns] = usePref<string[]>('retainers.columns');
  const [weeklyCapacity, setWeeklyCapacity] = useState<number | null>(null);
  const flow = layout === 'flow';
  const phone = usePhone();
  const { locale } = useI18n();
  const periodLabel = (p: string) => periodLabelIn(locale, p, t('time.period.week'));

  const canWrite = can(CAP.timeWrite);
  const canApprove = can(CAP.timeApprove);
  const view = mode ?? (personView === 'list' || personView === 'week' ? personView : settings.captureView);

  const me = whoami?.userId ?? whoami?.actor ?? 'studio';

  // The period follows the workspace's unit once the settings are read.
  useEffect(() => {
    setPeriod(currentPeriod(settings.periodUnit));
  }, [settings.periodUnit]);

  const load = useCallback(async () => {
    if (workspaceId === null) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setFailed(false);
    setDenied(false);
    const filter: Record<string, unknown> = {};
    if (filters.projectId !== '') filter.projectId = filters.projectId;
    if (filters.userId !== '') filter.userId = filters.userId;
    if (filters.status !== '') filter.status = filters.status;
    if (filters.from !== '') filter.from = filters.from;
    if (filters.to !== '') filter.to = filters.to;
    const [listed, rateCards, projectList, savedViews, items, contactList, memberList] = await Promise.all([
      client.call('time_list', { workspaceId, ...filter, ...(viewId === '' ? {} : { savedViewId: viewId }) }),
      client.call('rate_card_list', { workspaceId }),
      client.call('project_list', { workspaceId }),
      client.call('list_saved_views', { workspaceId, entityKind: 'time_entry' }),
      client.call('list_items', { workspaceId }),
      client.call('list_contacts', { workspaceId }),
      client.call('list_members', { workspaceId }),
    ]);
    if (isErr(listed.body)) {
      if (listed.body.error === 'permission_denied' || listed.status === 403) setDenied(true);
      else setFailed(true);
      setLoading(false);
      return;
    }
    const parsed = parseEntries(listed.body);
    if (parsed === null) {
      setFailed(true);
      setLoading(false);
      return;
    }
    setEntries(parsed.entries);
    setTotalMinutes(parsed.totalMinutes);
    setBillableMinor(parsed.billableMinor);
    setRatesHidden(parsed.ratesHidden);
    // Sections degrade honestly: a refused register read leaves its section empty, the sheet intact.
    if (!isErr(rateCards.body)) setCards(parseRateCards(rateCards.body));
    if (!isErr(projectList.body)) setProjects(parseProjects(projectList.body));
    if (!isErr(savedViews.body)) setViews(parseViews(savedViews.body));
    // pj-task-activity (e1): an activity is a service item; a product is never one.
    if (!isErr(items.body)) setActivities(parseRefs(items.body, 'items', (r) => r.kind !== 'product' && r.status !== 'archived'));
    if (!isErr(contactList.body)) setContacts(parseRefs(contactList.body, 'contacts'));
    if (!isErr(memberList.body)) {
      const raw = (memberList.body as unknown as { members?: { userId?: string | null; actorId?: string | null }[] }).members ?? [];
      setMembers(
        raw
          .map((m) => m.userId ?? m.actorId ?? '')
          .filter((id) => id !== '')
          .map((id) => ({ id, label: id })),
      );
    }
    setLoading(false);
    // T10: my weekly capacity beside the week grid; a refused or absent read leaves the bar off.
    const capacity = await client.call('costing_capacity_list', { workspaceId });
    if (!isErr(capacity.body)) {
      const c = capacity.body as unknown as { defaultWeeklyMinutes?: number; people?: { userId: string; weeklyMinutes: number }[] };
      const mine = c.people?.find((x) => x.userId === (whoami?.userId ?? whoami?.actor));
      setWeeklyCapacity(mine?.weeklyMinutes ?? (typeof c.defaultWeeklyMinutes === 'number' ? c.defaultWeeklyMinutes : null));
    }
  }, [client, workspaceId, viewId, filters, whoami]);

  useEffect(() => {
    void load();
  }, [load]);

  /**
   * Run a write ONCE per slot (pj-te-double), surface the engine's own refusal, and re-read on success. A refusal
   * that a reason or a real end can carry through (`needs`) is kept as `pending`, so the person answers it inline.
   */
  const write = useCallback(
    async (slot: string, action: string, input: Record<string, unknown>): Promise<Record<string, unknown> | null> => {
      if (workspaceId === null) return null;
      setWriteError(null);
      setOverlaps(false);
      return once(slot, async (idempotencyKey) => {
        // The new entry's form is kept, and with it the key of its save; the week grid's cells are acts of their own.
        const response = await client.call(action, { workspaceId, ...input, idempotencyKey: slot === 'log' ? newEntry.key() : idempotencyKey });
        if (isErr(response.body)) {
          const refusal = response.body;
          if ((refusal as { needs?: unknown }).needs !== undefined) {
            setPending({ slot, action, input, error: refusal });
            setReason('');
            setRealEnd('');
          } else {
            setWriteError(refusal);
          }
          return { landed: false, value: null };
        }
        setPending(null);
        setOverlaps(((response.body as { warnings?: { code: string }[] }).warnings ?? []).some((w) => w.code === 'entries_overlap'));
        await load();
        return { landed: true, value: response.body as unknown as Record<string, unknown> };
      });
    },
    [client, workspaceId, load, once, newEntry],
  );

  const projectLabel = useMemo(() => {
    const byId = new Map(projects.map((p) => [p.id, p]));
    return (id: string) => {
      const p = byId.get(id);
      return p === undefined ? id : `${p.code} ${p.name}`.trim();
    };
  }, [projects]);
  const projectRefs = useMemo<Ref[]>(() => projects.map((p) => ({ id: p.id, label: `${p.code} ${p.name}`.trim() })), [projects]);
  const personLabel = useCallback((id: string) => seatLabel(id).label, [seatLabel]);

  // pj-te-timer-other: the pill is the person's OWN running timer, never a colleague's.
  const running = entries.find((e) => e.endedAt === null && e.userId === me);
  const noCards = cards.length === 0;
  const runningMinutes = running === undefined ? 0 : Math.round((Date.now() - Date.parse(running.startedAt)) / 60000);
  const runningLong = running !== undefined && settings.timerMaxMinutes > 0 && runningMinutes > settings.timerMaxMinutes;

  const startTimer = useCallback(async () => {
    if (timerProjectId === '') return;
    await write('start', 'time_start', { userId: me, projectId: timerProjectId });
  }, [write, me, timerProjectId]);

  const logTime = useCallback(
    async (payload: Record<string, unknown>) => {
      const body = await write('log', 'time_log', { userId: me, ...payload });
      if (body !== null) setLogging(false);
    },
    [write, me],
  );

  const saveEdit = useCallback(
    async (entryId: string, payload: Record<string, unknown>) => {
      const body = await write(`edit:${entryId}`, 'time_update', { entryId, patch: payload });
      if (body !== null) setEditingId(null);
    },
    [write],
  );

  const inThisPeriod = entries.filter((e) => inPeriod(e, period));
  const submittedInPeriod = inThisPeriod.filter((e) => e.status === 'submitted');
  const submittedPeople = [...new Set(submittedInPeriod.map((e) => e.userId))];

  // D311: the shared list. pj-rate-visible: a seat the setting hides prices from reads hours only, so the price column goes.
  const timesheetColumns = useMemo<TableColumn<TimeEntry>[]>(() => {
    return [
      { key: 'date', header: t('time.col.date'), name: true, kind: 'date', value: (entry) => entry.workDay, render: (entry) => formatCalendar(entry.workDay) },
      {
        key: 'user',
        header: t('time.col.user'),
        value: (entry) => personLabel(entry.userId),
        render: (entry) => {
          const actor = seatLabel(entry.userId);
          return (
            <span className="time-cell time-cell--person">
              <ActorLabel actor={actor} tooltip={t('time.actorTooltip', { id: actor.id })} />
            </span>
          );
        },
      },
      {
        key: 'project',
        header: t('time.col.project'),
        value: (entry) => projectLabel(entry.projectId),
        render: (entry) => (
          <span className="time-cell time-cell--project" title={projectLabel(entry.projectId)}>
            {projectLabel(entry.projectId)}
          </span>
        ),
      },
      ...(activities.length > 0 && entries.some((e) => e.itemId != null)
        ? [
            {
              key: 'activity',
              header: t('time.field.activity'),
              value: (entry: TimeEntry) => activities.find((a) => a.id === entry.itemId)?.label ?? '',
              render: (entry: TimeEntry) => <span className="time-cell">{activities.find((a) => a.id === entry.itemId)?.label ?? ''}</span>,
            } satisfies TableColumn<TimeEntry>,
          ]
        : []),
      {
        key: 'notes',
        header: t('time.col.notes'),
        // Class j: Notiz is the sheet's one text column; every figure, date and status keeps its content width. Its
        // minimum is 8ch, so at 1512 the Wert, Status and the row's menu stay inside the frame (measured).
        fill: '8ch',
        value: (entry) => entry.notes ?? '',
        render: (entry) => (
          <span className="time-cell time-cell--notes" title={entry.notes ?? undefined}>
            {entry.notes ?? ''}
          </span>
        ),
      },
      {
        key: 'duration',
        header: t('time.col.duration'),
        kind: 'number',
        // In hours; the cell says them as h:mm, and a running timer says so.
        value: (entry) => hoursOf(entry.minutes),
        bucket: (entry) => hoursBucket(entry.minutes),
        render: (entry) => (entry.minutes === null ? t('time.timer.badge') : formatMinutes(entry.minutes)),
      },
      {
        // The minutes the entry bills (its split and rounding), beside what was worked (round 2 #19).
        key: 'billed',
        header: t('time.col.billed'),
        kind: 'number',
        value: (entry) => hoursOf(entry.billedMinutes),
        bucket: (entry) => hoursBucket(entry.billedMinutes),
        render: (entry) => (entry.billedMinutes === null ? '' : formatMinutes(entry.billedMinutes)),
      },
      ...(ratesHidden
        ? []
        : [
            {
              key: 'value',
              header: t('time.col.value'),
              kind: 'amount',
              value: (entry: TimeEntry) => (entry.valueMinor === null ? null : { minor: entry.valueMinor, currency: entry.rateCurrency }),
            } satisfies TableColumn<TimeEntry>,
          ]),
      {
        key: 'status',
        header: t('time.col.status'),
        kind: 'status',
        value: (entry) => t(`time.status.${entry.status}`),
        render: (entry) => <Status kind={TIME_STATUS_KIND[entry.status]} label={t(`time.status.${entry.status}`)} />,
      },
    ];
  }, [t, seatLabel, personLabel, projectLabel, activities, entries, ratesHidden]);
  const q = search.trim().toLowerCase();
  const keep = useCallback(
    (e: TimeEntry) => q === '' || [e.notes ?? '', projectLabel(e.projectId), e.externalRef ?? ''].some((x) => x.toLowerCase().includes(q)),
    [q, projectLabel],
  );
  // The gear offers the sheet's columns only while the sheet is on screen: not on another tab, the week, the board or the phone.
  const sheetList = tab === 'time' && view === 'list' && !flow && !phone;
  const list = useTableList<TimeEntry>({ id: 'time.entries', columns: timesheetColumns, rows: entries, rowKey: (e) => e.id, loads: 'all', keep, configurable: sheetList });
  // The board has no column heads: it shows what the page's own search and filters leave.
  const shown = useMemo(() => entries.filter(keep), [entries, keep]);
  const ticked = useMemo(() => [...selected], [selected]);
  const onTicked = useCallback((keys: readonly string[]) => setSelected(new Set(keys)), []);
  const pick = useTablePick(list, {
    ticked,
    onTicked,
    label: (row) => t('time.bulk.select', { date: formatCalendar(row.workDay), project: projectLabel(row.projectId) }),
    allLabel: t('time.bulk.selectAll'),
  });

  const approveSubmitted = useCallback(async () => {
    if (approvePerson !== '') {
      await write(`approve:${period}:${approvePerson}`, 'time_approve', { userId: approvePerson, period });
      return;
    }
    const ids = submittedInPeriod.map((e) => e.id);
    if (ids.length === 0) return;
    await write(`approve:${period}`, 'time_approve', { entryIds: ids });
  }, [write, submittedInPeriod, period, approvePerson]);

  const known = [
    'timer_already_running', 'timer_not_running', 'entry_locked', 'invalid_minutes', 'no_rate_defined', 'nothing_to_submit',
    'nothing_to_lock', 'rate_card_overlap', 'invalid_rate_card', 'rate_card_already_ended', 'invalid_transition', 'project_not_found',
    'period_locked', 'project_not_open', 'timer_too_long', 'not_your_entry', 'self_approval', 'day_limit_exceeded', 'entries_overlap',
    'activity_required', 'note_required', 'item_not_service', 'item_not_found', 'contact_not_found', 'reopen_disabled', 'nothing_to_approve', 'ceiling_used_up',
  ];
  const errorMessage = (error: Err): string =>
    refusalText(t, error, {
      own: 'time.error',
      known,
      keys: { permission_denied: 'time.error.permissionDenied.write' },
      params: { minutes: String((error as { elapsedMinutes?: unknown }).elapsedMinutes ?? '') },
    });

  // K-21: the row's verbs, behind one overflow; Löschen last and marked destructive.
  const entryActions = (entry: TimeEntry) => {
    const editable = entry.status === 'open' || entry.status === 'submitted';
    return [
      ...(entry.endedAt === null && entry.userId === me
        ? [{ key: 'stop', label: t('time.timer.stop'), onSelect: () => void write(`stop:${entry.id}`, 'time_stop', { entryId: entry.id }) }]
        : []),
      ...(editable && entry.endedAt !== null
        ? [
            {
              key: 'edit',
              label: t('time.action.edit'),
              onSelect: () => setEditingId(entry.id),
            },
          ]
        : []),
      ...(editable
        ? [
            {
              key: 'delete',
              label: t('time.action.delete'),
              danger: true,
              onSelect: () => void write(`delete:${entry.id}`, 'time_delete', { entryId: entry.id }),
            },
          ]
        : []),
    ];
  };
  const editing = editingId === null ? undefined : entries.find((entry) => entry.id === editingId);
  const detail = detailId === null ? undefined : entries.find((entry) => entry.id === detailId);

  if (workspaceId === null) return <NoWorkspaceState />;
  // The other two tabs stand under the billing right: with neither, the page is the padlock.
  if (denied && !can(CAP.billingRead)) return <PermissionDenied body={t('time.error.permissionDenied.read')} />;
  const sheet = tab === 'time' && !denied;

  // The head's figures are of the entries on the page: a search or a filter that hides some says «n von N», and their sums follow
  // the engine's own rule (`time_list`: a running timer counts nowhere, the value only where it is billable).
  const rowsOnPage = view === 'week' && !flow ? entries : flow ? shown : list.rows;
  const part = sheet && !loading && rowsOnPage.length < entries.length;
  const done = rowsOnPage.filter((e) => e.minutes !== null);
  const onPage = part
    ? { minutes: done.reduce((n, e) => n + (e.minutes ?? 0), 0), billableMinor: done.reduce((n, e) => n + (e.billable ? (e.valueMinor ?? 0) : 0), 0) }
    : { minutes: totalMinutes, billableMinor };

  const exportCsv = () => {
    void client.call('time_export', { workspaceId, ...(filters.projectId === '' ? {} : { projectId: filters.projectId }) }).then(({ body }) => {
      if (!isErr(body)) download('zeit.csv', (body as unknown as { csv: string }).csv);
    });
  };
  const bulkOn = settings.bulkActions && canWrite;
  // An act takes the ticked rows the search and the heads leave, never a hidden one.
  const selectedRows = entries.filter((e) => pick.keys.includes(e.id));
  const bulk = async (kind: 'approve' | 'billable' | 'notBillable' | 'move') => {
    if (kind === 'approve') {
      const ids = selectedRows.filter((e) => e.status === 'submitted').map((e) => e.id);
      if (ids.length > 0) await write(`bulk-approve:${ids.join('+')}`, 'time_approve', { entryIds: ids });
    } else {
      for (const e of selectedRows.filter((x) => (x.status === 'open' || x.status === 'submitted') && x.endedAt !== null)) {
        const patch = kind === 'move' ? { projectId: moveTo } : { billable: kind === 'billable' };
        await write(`bulk-${kind}:${e.id}`, 'time_update', { entryId: e.id, patch });
      }
    }
    setSelected(new Set());
  };

  // The phone header's one menu (R3): the person to approve, the period's acts, then filter, export and import.
  const phoneMenu: OverflowMenuItem[] = [
    ...(canApprove && submittedPeople.length > 1
      ? [{ value: '', label: t('time.field.personAll') }, ...submittedPeople.map((id) => ({ value: id, label: personLabel(id) }))].map((o) => ({
          key: `person:${o.value}`,
          label: o.label,
          group: t('time.action.approvePerson'),
          checked: approvePerson === o.value,
          onSelect: () => setApprovePerson(o.value),
        }))
      : []),
    ...(canWrite ? [{ key: 'submit', label: t('time.action.submit'), disabled: saving, onSelect: () => void write(`submit:${period}`, 'time_submit', { period, userId: me }) }] : []),
    ...(canApprove ? [{ key: 'approve', label: t('time.action.approve'), disabled: submittedInPeriod.length === 0 || saving, onSelect: () => void approveSubmitted() }] : []),
    ...(canApprove ? [{ key: 'lock', label: t('time.action.lock'), disabled: saving, onSelect: () => void write(`lock:${period}`, 'time_lock', { period }) }] : []),
    ...(flow ? [{ key: 'filter', label: t('time.filters.toggle'), onSelect: () => setFiltersShown(!filtersShown) }] : []),
    { key: 'export', label: t('time.action.export'), onSelect: exportCsv },
    ...(canWrite ? [{ key: 'import', label: t('time.action.import'), onSelect: () => setImporting(true) }] : []),
    // A saved view is never lost on the phone: the views ride in the same menu as a choice.
    ...(views.length > 0
      ? [{ id: '', name: t('time.view.all') }, ...views].map((v) => ({
          key: `view:${v.id}`,
          label: v.name,
          group: t('time.view.label'),
          checked: viewId === v.id,
          onSelect: () => setViewId(v.id),
        }))
      : []),
  ];

  return (
    <section className="time" aria-labelledby="time-title">
      <SurfaceHeader
        title={t('time.route.title')}
        titleId="time-title"
        help={<SurfaceHelp surface="Time" />}
        {...(part ? { count: rowsOnPage.length, countOf: entries.length } : {})}
        titleAside={
          tab === 'bill' ? (
            billSummary !== null ? <span className="time-head-sum t-num">{billSummary}</span> : undefined
          ) : sheet && !loading && entries.length > 0 ? (
            <span className="time-head-sum t-num">
              {t('time.totals.head', { minutes: formatMinutes(onPage.minutes) })}
              {!ratesHidden && <> · {t('time.totals.billable')} <span className="t-money">{formatMoney(onPage.billableMinor, 'CHF')}</span></>}
            </span>
          ) : undefined
        }
        actions={
          <div className="time-view-picker">
            {sheet && phone && (
              // Class d (R3): the phone header keeps the period and ONE menu; the desktop header below is unchanged.
              <>
                {(canWrite || canApprove) && (
                  <Select
                    value={period}
                    onChange={(val) => setPeriod(val)}
                    options={recentPeriods(settings.periodUnit).map((p) => ({ value: p, label: periodLabel(p) }))}
                    ariaLabel={t('time.period.label')}
                  />
                )}
                <OverflowMenu label={t('time.action.menu', { period: periodLabel(period) })} items={phoneMenu} />
              </>
            )}
            {sheet && !phone && (
              <>
            {(canWrite || canApprove) && (
              // One period control for the page: the period and its acts in the header, never a bar under the sheet (N4).
              <span className="time-period" role="group" aria-label={t('time.period.label')}>
                <Select
                  value={period}
                  onChange={(val) => setPeriod(val)}
                  options={recentPeriods(settings.periodUnit).map((p) => ({ value: p, label: periodLabel(p) }))}
                  ariaLabel={t('time.period.label')}
                />
                {canApprove && submittedPeople.length > 1 && (
                  <Select
                    value={approvePerson}
                    onChange={(val) => setApprovePerson(val)}
                    options={[{ value: '', label: t('time.field.personAll') }, ...submittedPeople.map((id) => ({ value: id, label: personLabel(id) }))]}
                    ariaLabel={t('time.action.approvePerson')}
                  />
                )}
                {canWrite && (
                  <IconButton icon="share" name={t('time.action.submit')} context={periodLabel(period)} small disabled={saving} onClick={() => void write(`submit:${period}`, 'time_submit', { period, userId: me })} />
                )}
                {canApprove && (
                  <IconButton icon="approve" name={t('time.action.approve')} context={periodLabel(period)} small disabled={submittedInPeriod.length === 0 || saving} onClick={() => void approveSubmitted()} />
                )}
                {canApprove && (
                  // The vocabulary has no lock glyph for an IconButton: the padlock keeps its word (icon guard).
                  <button
                    type="button"
                    className="btn btn--ghost btn--sm"
                    disabled={saving}
                    onClick={() => void write(`lock:${period}`, 'time_lock', { period })}
                  >
                    <LockGlyph size={14} /> {t('time.action.lock')}
                  </button>
                )}
              </span>
            )}
            {flow && <IconButton icon="filter" name={t('time.filters.toggle')} context={t('time.tableCaption')} small aria-expanded={filtersShown} onClick={() => setFiltersShown(!filtersShown)} />}
            <IconButton icon="download" name={t('time.action.export')} context={t('time.tableCaption')} small onClick={exportCsv} />
            {canWrite && <IconButton icon="import" name={t('time.action.import')} context={t('time.import.title')} small onClick={() => setImporting(true)} />}
            {views.length > 0 && (
              <>
                <span>{t('time.view.label')}</span>
                <Select
                  value={viewId}
                  onChange={(val) => setViewId(val)}
                  options={[{ value: '', label: t('time.view.all') }, ...views.map((v) => ({ value: v.id, label: v.name }))]}
                  ariaLabel={t('time.view.label')}
                />
              </>
            )}
              </>
            )}
            <PageViewMenu
              keys={['projects.page_layout', ...(tab === 'time' ? ['time.capture_view_person', 'time.week_capacity', 'time.board_lane_value'] : tab === 'bill' ? ['billing.page_group'] : [])]}
              allHref="/my-settings?area=time"
            />
          </div>
        }
      />

      <Tabs
        label={t('time.tabs.label')}
        activeId={tab}
        onChange={setTab}
        tabs={[
          { id: 'time', label: t('time.tabs.time') },
          { id: 'bill', label: t('time.tabs.bill') },
          { id: 'ret', label: t('time.tabs.ret') },
        ]}
      >
      {tab === 'bill' ? (
        <Unbilled embedded onSummary={setBillSummary} />
      ) : tab === 'ret' ? (
        <Retainers embedded visibleColumns={Array.isArray(mandateColumns) ? mandateColumns.filter((c) => (RETAINER_LIST_COLUMNS as readonly string[]).includes(c)) : [...RETAINER_LIST_COLUMNS]} />
      ) : denied ? (
        <PermissionDenied body={t('time.error.permissionDenied.read')} />
      ) : (
      <>

      {writeError !== null && <ErrorBanner message={errorMessage(writeError)} />}
      {overlaps && <Status kind="warn" label={t('time.savedOverlap')} />}
      {failed && <ErrorBanner context="read" message={t('time.error.transport')} onRetry={() => void load()} />}

      {pending !== null && (
        // A refusal that asks for something the person can give: a reason (a locked period, a paused project) or
        // the real end of a forgotten timer. Answering repeats the same write with it.
        <form
          className="time-editor time-pending"
          aria-label={errorMessage(pending.error)}
          onSubmit={(e) => {
            e.preventDefault();
            if (pending.error.error === 'timer_too_long') {
              if (realEnd === '') return;
              void write(pending.slot, pending.action, { ...pending.input, endedAt: new Date(realEnd).toISOString() });
              return;
            }
            if (reason.trim() === '') return;
            void write(pending.slot, pending.action, { ...pending.input, overrideReason: reason });
          }}
        >
          <p role="alert">{errorMessage(pending.error)}</p>
          {pending.error.error === 'timer_too_long' ? (
            <>
              <label className="time-field">
                <span>{t('time.timer.realEnd')}</span>
                <input className="field" type="datetime-local" value={realEnd} onChange={(e) => setRealEnd(e.target.value)} required />
              </label>
              <button type="submit" className="btn btn--secondary btn--sm" disabled={saving}>
                {t('time.timer.stopAt')}
              </button>
              <button
                type="button"
                className="btn btn--ghost btn--sm"
                disabled={saving}
                onClick={() => void write(pending.slot, pending.action, { ...pending.input, keepElapsed: true })}
              >
                {t('time.timer.keep')}
              </button>
            </>
          ) : (
            <>
              <label className="time-field">
                <span>{t('time.field.reason')}</span>
                <input className="field" type="text" value={reason} onChange={(e) => setReason(e.target.value)} required />
              </label>
              <button type="submit" className="btn btn--secondary btn--sm" disabled={saving || reason.trim() === ''}>
                {t('time.override.confirm')}
              </button>
            </>
          )}
          <button type="button" className="btn btn--ghost btn--sm" onClick={() => setPending(null)}>
            {t('time.editor.discard')}
          </button>
        </form>
      )}

      {canWrite && (
        <div className="time-capture" role="group" aria-label={t('time.capture.label')}>
          {running !== undefined ? (
            <div className="time-timer time-timer--running">
              <Status
                className="time-timer-label"
                kind={runningLong ? 'warn' : 'pending'}
                label={
                  runningLong
                    ? `${t('time.timer.running', { project: projectLabel(running.projectId) })} · ${t('time.timer.long', { hours: String(Math.floor(settings.timerMaxMinutes / 60)) })}`
                    : t('time.timer.running', { project: projectLabel(running.projectId) })
                }
              />
              <button
                type="button"
                className="btn btn--secondary btn--sm"
                disabled={saving}
                onClick={() => void write(`stop:${running.id}`, 'time_stop', { entryId: running.id })}
              >
                {t('time.timer.stop')}
              </button>
            </div>
          ) : (
            <form
              className="time-timer"
              aria-label={t('time.timer.start')}
              onSubmit={(e) => {
                e.preventDefault();
                void startTimer();
              }}
            >
              <div className="time-timer-project">
                <Select
                  value={timerProjectId}
                  onChange={(val) => setTimerProjectId(val)}
                  options={[
                    { value: '', label: t('time.field.projectPlaceholder') },
                    ...projects.map((p) => ({ value: p.id, label: `${p.code} ${p.name}` })),
                  ]}
                  ariaLabel={t('time.field.project')}
                />
              </div>
              <button type="submit" className="btn btn--secondary btn--sm" disabled={timerProjectId === '' || saving}>
                {t('time.timer.start')}
              </button>
              <IconButton icon="add" name={t('time.action.log')} context={t('time.tableCaption')} small aria-expanded={logging} onClick={() => setLogging(!logging)} />
            </form>
          )}

          {logging && (
            <EntryForm
              workspaceId={workspaceId}
              mode="log"
              kept={newEntry}
              projects={projectRefs}
              activities={activities}
              contacts={contacts}
              groups={groups}
              saving={saving}
              onSubmit={(payload) => void logTime(payload)}
              onCancel={() => setLogging(false)}
            />
          )}
        </div>
      )}

      {canWrite && noCards && !loading && (
        <p className="time-hint" role="note">
          {t('time.error.no_rate_defined')} <Link className="link-inline" to="/settings/verkauf">{t('time.rates.title')}</Link>
        </p>
      )}

      {/* pj-list-time: project, person, status and days. The project, person and status sit under the filter glyph
          (chips while set), the days behind their own glyph, so the phone sees one row before the first entry (B20).
          In the flow the lanes are the status, and the whole row waits behind the header's filter glyph (#39). */}
      {(!flow || filtersShown) && (
        <FilterBar
          searchValue={search}
          onSearchChange={setSearch}
          searchLabel={t('time.search.label')}
          searchPlaceholder={t('time.search.placeholder')}
          active={search.trim() !== '' || filters.projectId !== '' || filters.userId !== '' || filters.status !== '' || filters.from !== '' || filters.to !== ''}
          onClear={() => {
            setSearch('');
            setFilters(NO_FILTERS);
          }}
          clearLabel={t('time.filters.clear')}
          facetsAsIcon
          facets={[
            {
              key: 'project',
              label: t('time.field.project'),
              options: projectRefs.map((p) => ({ value: p.id, label: p.label })),
              value: filters.projectId === '' ? null : filters.projectId,
              onChange: (value) => setFilters({ ...filters, projectId: value ?? '' }),
            },
            {
              key: 'person',
              label: t('time.field.person'),
              options: members.map((m) => ({ value: m.id, label: personLabel(m.id) })),
              value: filters.userId === '' ? null : filters.userId,
              onChange: (value) => setFilters({ ...filters, userId: value ?? '' }),
            },
            ...(flow
              ? []
              : [
                  {
                    key: 'status',
                    label: t('time.field.status'),
                    options: TIME_STATUSES.map((st) => ({ value: st, label: t(`time.status.${st}`) })),
                    value: filters.status === '' ? null : filters.status,
                    onChange: (value: string | null) => setFilters({ ...filters, status: value ?? '' }),
                  },
                ]),
          ]}
        >
          {!flow && (
            <Segmented
              value={view}
              onChange={(v) => setMode(v as 'list' | 'week')}
              options={[
                { value: 'list', label: t('time.viewMode.list') },
                { value: 'week', label: t('time.viewMode.week') },
              ]}
              label={t('time.viewMode.label')}
            />
          )}
          <IconButton
            icon="history"
            name={t('time.filters.days')}
            context={t('time.tableCaption')}
            small
            aria-expanded={datesShown || filters.from !== '' || filters.to !== ''}
            onClick={() => setDatesShown(!datesShown)}
          />
          {(datesShown || filters.from !== '' || filters.to !== '') && (
            <span className="time-days" role="group" aria-label={t('time.filters.days')}>
              <span title={t('time.field.filterFrom')}>
                <DateField
                  value={filters.from === '' ? null : filters.from}
                  onChange={(iso) => setFilters({ ...filters, from: iso ?? '' })}
                  ariaLabel={t('time.field.filterFrom')}
                  max={filters.to === '' ? null : filters.to}
                />
              </span>
              <span title={t('time.field.filterTo')}>
                <DateField
                  value={filters.to === '' ? null : filters.to}
                  onChange={(iso) => setFilters({ ...filters, to: iso ?? '' })}
                  ariaLabel={t('time.field.filterTo')}
                  min={filters.from === '' ? null : filters.from}
                  invalid={filters.from !== '' && filters.to !== '' && filters.from > filters.to}
                />
              </span>
            </span>
          )}
        </FilterBar>
      )}

      {showSkeleton ? (
        // The sheet's own shape while the read is in flight (K-34), named for a screen reader.
        <div role="status" aria-live="polite">
          <span className="visually-hidden">{t('time.loading')}</span>
          <DataTable list={list} loading skeletonRows={4} />
        </div>
      ) : failed ? null : projects.length === 0 ? (
        <EmptyState
          title={t('time.empty.noProjects.title')}
          hint={t('time.empty.noProjects.body')}
          action={{ label: t('time.empty.noProjects.cta'), to: '/projects' }}
        />
      ) : view === 'week' ? (
        <WeekGrid
          entries={entries}
          me={me}
          projects={projectRefs}
          canWrite={canWrite}
          saving={saving}
          initialMonday={mondayOf(bookToday())}
          onLog={(projectId, day, minutes) => void write(`week:${projectId}:${day}`, 'time_log', { userId: me, projectId, startedAt: day, minutes })}
        />
      ) : entries.length === 0 ? (
        // K-33: the first entry is one step away, so the empty sheet offers it.
        <EmptyState
          title={t('time.empty.title')}
          hint={t('time.empty.body')}
          {...(canWrite ? { action: { label: t('time.action.log'), onClick: () => setLogging(true) } } : {})}
        />
      ) : (
        <>
          {bulkOn && !flow && !phone && selectedRows.length > 0 && (
            <div className="time-bulk" role="toolbar" aria-label={t('time.bulk.count', { count: String(selectedRows.length) })}>
              <span>{t('time.bulk.count', { count: String(selectedRows.length) })}</span>
              {canApprove && (
                <button type="button" className="btn btn--secondary btn--sm" disabled={saving} onClick={() => void bulk('approve')}>
                  {t('time.bulk.approve')}
                </button>
              )}
              <button type="button" className="btn btn--secondary btn--sm" disabled={saving} onClick={() => void bulk('billable')}>
                {t('time.bulk.billable')}
              </button>
              <button type="button" className="btn btn--secondary btn--sm" disabled={saving} onClick={() => void bulk('notBillable')}>
                {t('time.bulk.notBillable')}
              </button>
              <Select
                value={moveTo}
                onChange={(val) => setMoveTo(val)}
                options={[{ value: '', label: t('time.bulk.move') }, ...projectRefs.map((p) => ({ value: p.id, label: p.label }))]}
                ariaLabel={t('time.bulk.move')}
              />
              <button type="button" className="btn btn--secondary btn--sm" disabled={saving || moveTo === ''} onClick={() => void bulk('move')}>
                {t('time.bulk.move')}
              </button>
            </div>
          )}
          {flow ? (
            <HoursBoard
              entries={shown}
              projectCode={(id) => projects.find((p) => p.id === id)?.code ?? id}
              personLabel={personLabel}
              columns={timesheetColumns}
              acts={{
                ...(canWrite ? { open: { label: t('time.board.act.open'), onClick: () => void write(`submit:${period}`, 'time_submit', { period, userId: me }), disabled: saving } } : {}),
                ...(canApprove ? { submitted: { label: t('time.board.act.submitted'), onClick: () => void approveSubmitted(), disabled: submittedInPeriod.length === 0 || saving } } : {}),
                approved: { label: t('time.board.act.approved'), onClick: () => setTab('bill') },
                draft: { label: t('time.board.act.draft'), onClick: () => setTab('bill') },
                billed: { label: t('time.board.act.billed'), onClick: exportCsv },
              }}
            />
          ) : phone ? (
            <>
            <HeaderStrip view={list.view} />
            <ul className="pz-rows" aria-label={t('time.tableCaption')}>
              {list.rows.map((entry) => (
                <li key={entry.id} className="pz-row">
                  <button type="button" className="pz-row__button" onClick={() => setDetailId(entry.id)}>
                    <span className="pz-row__title">{projectLabel(entry.projectId)}</span>
                    <span className="pz-row__figure t-num">{entry.minutes === null ? t('time.timer.badge') : formatMinutes(entry.minutes)}</span>
                    <span className="pz-row__meta">
                      {[formatCalendar(entry.workDay), seatLabel(entry.userId).label, t(`time.status.${entry.status}`)].join(' · ')}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
            </>
          ) : (
          <DataTable
            list={list}
            {...(q !== '' && list.view.activeCount === 0 ? { noMatch: <EmptyState /> } : {})}
            caption={t('time.tableCaption')}
            rowActions={canWrite ? entryActions : undefined}
            rowActionsLabel={(entry) => t('time.rowActions', { date: formatCalendar(entry.workDay), project: projectLabel(entry.projectId) })}
            isRowCurrent={(entry) => entry.id === editingId || entry.id === detailId}
            onRowClick={(entry) => setDetailId(entry.id)}
            rowLabel={(entry) => `${t('time.action.detail')}: ${formatCalendar(entry.workDay)}, ${projectLabel(entry.projectId)}`}
            {...(bulkOn ? { pick } : {})}
          />
          )}

          {/* The one entry being edited, opened from its row's overflow: the form stands under the
              sheet rather than inside a cell, so the row keeps its height (K-20). */}
          {editing !== undefined && (
            <EntryForm
              key={editing.id}
              workspaceId={workspaceId}
              mode="edit"
              entry={editing}
              projects={projectRefs}
              activities={activities}
              contacts={contacts}
              groups={groups}
              saving={saving}
              onSubmit={(payload) => void saveEdit(editing.id, payload)}
              onCancel={() => setEditingId(null)}
            />
          )}

        </>
      )}

      {view === 'week' && capacityShown !== 'off' && weeklyCapacity !== null && weeklyCapacity > 0 && !showSkeleton && (
        <CapacityBar
          minutes={entries
            .filter((e) => e.userId === me && e.workDay >= mondayOf(bookToday()) && e.workDay < addDays(mondayOf(bookToday()), 7))
            .reduce((sum, e) => sum + (e.minutes ?? 0), 0)}
          capacity={weeklyCapacity}
          label={t('time.capacity.label')}
        />
      )}

      {detail !== undefined && (
        <EntryDetail
          workspaceId={workspaceId}
          entry={detail}
          projectLabel={projectLabel}
          personLabel={personLabel}
          canApprove={canApprove}
          reopenAllowed={settings.reopenApproval}
          saving={saving}
          onReturn={(verb, why) => void write(`${verb}:${detail.id}`, verb, { entryIds: [detail.id], reason: why })}
          onClose={() => setDetailId(null)}
        />
      )}

      {importing && (
        <ImportPanel workspaceId={workspaceId} me={me} keyFor={keyFor} saving={saving} onImported={() => void load()} onClose={() => setImporting(false)} />
      )}

      </>
      )}
      </Tabs>
    </section>
  );
}
/** T10: my week hours against my weekly capacity, a bar and the two figures (H:MM). */
function CapacityBar({ minutes, capacity, label }: { minutes: number; capacity: number; label: string }) {
  const share = Math.min(1, minutes / capacity);
  return (
    <div className="time-capacity" role="img" aria-label={`${label}: ${formatMinutes(minutes)} / ${formatMinutes(capacity)}`}>
      <span className="time-capacity-bar" aria-hidden="true">
        <span className={`time-capacity-fill${minutes > capacity ? ' time-capacity-fill--over' : ''}`} style={{ transform: `scaleX(${share})` }} />
      </span>
      <span className="t-num">
        {formatMinutes(minutes)} / {formatMinutes(capacity)}
      </span>
    </div>
  );
}

export default Time;
