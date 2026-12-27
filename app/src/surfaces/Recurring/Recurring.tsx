/**
 * A12, the Serien surface: every recurring invoice schedule, and what each period of it produced.
 *
 * WHY A RAIL ITEM AND NOT A BELEGE TAB. The Belege tab set is a set of document TYPES, and a Serie
 * is not a document: it is the standing instruction that produces one per period. A12's code does
 * not live inside A10's screen (the argument G00 and G01 recorded for their own rail items), and a
 * Serie is configured once and then visited rarely, exactly the Verkauf group's slowest rhythm.
 *
 * THE PERMISSION STORY MIRRORS THE ENGINE EXACTLY (the F5 padlock idiom). Every A12 write is gated
 * on `issue`, so every write control here is pre-disabled without it, with the reason stated beside
 * the control in a `.lock-note`, never hung on a hover-only `title`. There is no ungated stop
 * button here, unlike Automatisierungen, because the engine gates `pause` too: a schedule's default
 * output is a review draft, not an unattended posting, so the emergency-stop argument does not
 * carry, and the screen must not promise a control the engine would refuse.
 *
 * THE RUN HISTORY IS THE PROVENANCE (spec §4): a generated invoice's link to its Serie lives in the
 * run log, so the detail panel lists each period with its outcome and links the produced document
 * into the Belege surface, where A10's own screen takes over. BOTH operator responses to a waiting
 * skipped draft are legal there (spec §4b): issue it by hand and the next tick settles the period
 * as issued; discard it and the next tick settles it as `discarded`, which this history renders as
 * its own outcome rather than an error.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router-dom';

import { useClient } from '../../lib/client-context';
import { useKeptForm } from '../../lib/useKeptForm';
import { isErr, type Err } from '../../lib/client';
import { bookDayOf, bookToday } from '../../lib/bookDay';
import { useWorkspaceId } from '../../app/workspace';
import { useCapabilities, CAP } from '../../lib/capabilities';
import { displayName as seatName, type SeatMember } from '../../lib/displayName';
import { useT, useI18n, formatDate, formatMoney } from '../../i18n';
import { CustomFieldRow, type FieldDefDto } from '../Customization/CustomFieldRow';
import { DateField } from '../../components/DateField';
import {
  EmptyState,
  ErrorBanner,
  NoWorkspaceState,
  Skeleton,
  ownsWording,
  refusalSuffix,
  refusalText,
  sharedRefusalKey,
} from '../../components/states';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { IconButton } from '../../components/IconButton';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { HeaderFilterButton } from '../../components/HeaderFilter';
import { DetailDrawer } from '../../components/DetailDrawer';
import { OverflowMenu, type OverflowMenuItem } from '../../components/OverflowMenu';
import { DataTable, type DataTableColumn } from '../../components/DataTable';
import { SignedAmount } from '../../components/SignedAmount';
import { TableGear, useTableList, useTablePick, type TableColumn } from '../../components/TableList';
import { RECURRING_LIST_COLUMNS } from '../../../../src/core/customization/prefDefs/recurring.js';
import type { SavedViewDto } from '../Customization/SavedViewPicker';
import { Modal } from '../../components/Modal';
import { Field } from '../../components/Field';
import { Select } from '../../components/Select';
import { PageExplain } from '../../components/PageExplain';
import { usePref } from '../../lib/prefs';
import { csvText, downloadCsv } from '../../lib/csv';
import {
  RecurringEditor,
  EMPTY_EDITOR,
  nextFirstOfMonth,
  parsePercentBp,
  type ContactOption,
  type EditorValue,
} from './RecurringEditor';
import type { VatCode } from '../Vat/types';
import type { PickerItem } from '../Documents/ItemPicker';
import { asForm, oneOffAsForm, serieLines, unitsToSay, unreadQuantity } from './serieLine';
import { unreadNumber } from './wholeNumber';
import { documentHref } from '../../lib/addresses';
import { orEmptied } from '../../lib/emptied';
import { ConfirmDialog } from '../Accounts/ConfirmDialog';
import { HeadSearch } from '../Dispatch/HeadSearch';
import { usePhone } from '../Projects/usePhone';
import { lineGross } from '../../../../src/core/sales/lineAmount';
// The confirm dialog's own rules live there (the way Artikel takes them).
import '../Accounts/Accounts.css';
import './Recurring.css';

/** §H-IDEMPOTENT: a retry with the same key never mints a second schedule. */
function newIdempotencyKey(): string {
  return crypto.randomUUID();
}

export interface ScheduleLineDto {
  itemId?: string | null;
  description?: string | null;
  quantityMilli?: number;
  unitPriceMinor: number;
  taxCode?: string | null;
  /** D234 W3 (US-A12.12). */
  unit?: string | null;
  /** G1 re-cut v3.1: the unit's factor, on a line stamped in another unit than stock. */
  unitNum?: number;
  unitDen?: number;
  /** The template line's id: it stays through a save, so the line keeps its discount and its unit. */
  id?: string;
  /** D04.3a: what comes off the line, as the engine said it; the form shows none and sends it back as read. */
  discount?: object;
}

export interface ScheduleDto {
  id: string;
  name: string | null;
  contactId: string;
  /** Resolved by the engine's list read; null when the contact was since removed or anonymised. */
  contactName: string | null;
  lines: ScheduleLineDto[];
  currency: string | null;
  notes: string | null;
  dueDays: number | null;
  interval: 'monthly' | 'quarterly' | 'yearly' | 'custom' | 'weekly';
  customDays: number | null;
  anchorDate: string;
  nextRunDate: string;
  endDate: string | null;
  maxOccurrences: number | null;
  occurrencesDone: number;
  autoIssue: boolean;
  /** US-A12.29. */
  autoSend?: boolean;
  sendHeldFor?: 'nobody_allowed';
  status: 'active' | 'paused' | 'ended';
  /** D234 W2: the timing, every N periods, and the one pending change (null: none). */
  billingTiming?: 'advance' | 'arrears';
  intervalCount?: number;
  pendingChange?: { effectiveFrom: string } | null;
  /** D234 W4 (US-A12.18, .10, .22): the pause-until day, the one-off lines, the index clause and its waiting proposal. */
  resumeOn?: string | null;
  /** D234 W4 (US-A12.24): the contract terms and why it ended. */
  noticeDays?: number | null;
  minimumTermEnd?: string | null;
  renewalMonths?: number | null;
  /** D234 W5 (US-A12.38): periods one invoice bills ahead (1 is today's behaviour). */
  prebillPeriods?: number;
  endReason?: string | null;
  nextOnly?: ScheduleLineDto[];
  indexation?: { kind: 'percent' | 'lik'; indexDate: string; percentBp?: number; bothWays?: boolean } | null;
  indexProposal?: { indexDate: string; kind: string; lines?: { description: string | null; from: number; to: number }[]; needsIndexValues?: boolean } | null;
  /** The latest run's outcome and error (critic C5): how a dead schedule is visible on the LIST. */
  lastOutcome: RunDto['outcome'] | null;
  lastError: string | null;
}

/** D234 W4 (US-A12.23): one row of a Serie's history (`get_recurring_schedule.history`). */
export interface ChangeDto {
  action: string;
  actor: string | null;
  at: string;
}

export interface RunDto {
  id: string;
  periodKey: string;
  documentId: string | null;
  documentNumber: string | null;
  documentStatus: string | null;
  outcome: 'drafted' | 'issued' | 'discarded' | 'skipped_locked' | 'failed' | 'skipped';
  error: string | null;
  ranAt: string;
}

/** D234 W2 (US-A12.20): one row of the "Fällige bis" list (a dry run of the tick). */
interface DueRow {
  scheduleId: string;
  periodKey: string;
  outcome: string;
  amountMinor?: number;
  /** D234 W6 (US-A12.38): every period the one invoice covers while `recurring.prebill` is on. */
  prebilledPeriods?: readonly string[];
}

/** D234 W6 (US-A12.38): a run's period, or the span its one prebilled invoice covers (first – last). */
export function runPeriodLabel(periodKey: string, prebilled: readonly string[] | undefined, format: (iso: string) => string, single?: string | null): string {
  if (prebilled !== undefined && prebilled.length > 1) return `${format(prebilled[0] ?? periodKey)} – ${format(prebilled[prebilled.length - 1] ?? periodKey)}`;
  return single ?? format(periodKey);
}

/** D234 W3 (US-A12.27): one coming run, as `get_recurring_schedule.upcoming` sends it. */
export interface UpcomingDto {
  periodKey: string;
  dueOn: string;
  outcome: 'due' | 'skipped' | 'refused' | 'paused_unpaid' | 'discarded' | 'issued';
  /** The period's draft is made and waits (US-A12.10); `amountMinor` is its own net. */
  waiting?: boolean;
  amountMinor?: number;
  periodText?: string | null;
  reason?: string;
  error?: string;
  changeApplies?: boolean;
  /** D234 W6 (US-A12.38): every period this one invoice covers while `recurring.prebill` is on. */
  prebilledPeriods?: readonly string[];
}

/** D234 W3 (US-A12.27): the next invoice, as `preview_recurring_invoice` sends it (integer Rappen). */
export interface PreviewDto {
  periodKey: string;
  currency: string;
  lines: readonly { description: string | null; quantityMilli: number; unitPriceMinor: number; taxCode: string | null; netMinor: number; taxMinor: number }[];
  netMinor: number;
  taxMinor: number;
  totalMinor: number;
  dueDate: string | null;
}

type LoadState =
  | { kind: 'loading' }
  | { kind: 'error'; error: Err }
  | {
      kind: 'ok';
      schedules: readonly ScheduleDto[];
      /** Whether TILL can send mail itself. */
      mailConnected: boolean;
      views: readonly SavedViewDto[];
      contacts: readonly ContactOption[];
      taxCodes: readonly VatCode[];
      /** D234 W3 (US-A12.12): the line picker's catalog; null when it cannot be read (a plain field then). */
      items: readonly PickerItem[] | null;
      /** D234 W3 (US-A12.13): the foreign currencies the book keeps (a bank account's, a recorded rate's). */
      currencies: readonly string[];
      baseCurrency: string;
    };

interface Feedback {
  tone: 'success' | 'error';
  text: string;
}

/** Status as glyph AND text, never colour or shape alone (WCAG 2.2 AA; the DESIGN.md status set). */
const STATUS_MARK: Record<ScheduleDto['status'], string> = {
  active: '●',
  paused: '‖',
  ended: '□',
};

const OUTCOME_MARK: Record<RunDto['outcome'], string> = {
  drafted: '◐',
  issued: '✓',
  discarded: '⊘',
  skipped_locked: '–',
  failed: '✕',
  skipped: '↷',
};

/** The template's total per period, for the list column: one glance answers "how much is this Serie". */
function templateTotalMinor(lines: readonly ScheduleLineDto[]): number {
  return lines.reduce((sum, line) => {
    return sum + lineGross(line.quantityMilli ?? 1000, line.unitPriceMinor);
  }, 0);
}

/** How many dates the open Serie names after the next invoice. */
const DATES_AFTER = 3;

/** An amount in the open Serie: the currency stands once, at the total. */
const amountOnly = (minor: number) => formatMoney(minor, '').trim();

/** D234 W3: how the Wiederkehrend page (layout A) mounts the Serien tab. */
/**
 * D234 W4 (US-A12.35): the Serien as CSV on the machine side (P11): semicolon-separated, integer Rappen, ISO dates,
 * the header row always (an empty list exports it alone). The figures are the list read's; nothing is summed but the
 * template total of each Serie, the same total the list's Betrag column shows.
 */
export function serienCsv(schedules: readonly ScheduleDto[]): string {
  // CSV injection (CWE-1236): every cell goes through the shared guarded `csvCell` (`lib/csv`, D234 W6).
  const header = ['id', 'name', 'customer', 'interval', 'intervalCount', 'amountMinor', 'currency', 'nextRunDate', 'endDate', 'occurrencesDone', 'status'];
  const rows = schedules.map((s) => [
    s.id,
    s.name,
    s.contactName,
    s.interval,
    s.intervalCount ?? 1,
    templateTotalMinor(s.lines),
    s.currency ?? '',
    s.nextRunDate,
    s.endDate,
    s.occurrencesDone,
    s.status,
  ]);
  return csvText([header, ...rows]);
}

export interface RecurringProps {
  /** Inside the page: no header of its own; its search, its rare acts and its one main act stand in the page's head. */
  embedded?: boolean;
  /** The two places in the page's head: beside the gear, and at the right edge. */
  headSlots?: { tools: HTMLElement | null; act: HTMLElement | null };
  /** The page's «Offen» line: only the Serien whose last run failed or waits behind a lock. */
  openOnly?: boolean;
}

/** A Serie that needs the person: its last run failed or waits behind a locked period (the page's «Offen»). */
export function isOpenSchedule(schedule: Pick<ScheduleDto, 'status' | 'lastOutcome'>): boolean {
  return schedule.status !== 'ended' && (schedule.lastOutcome === 'failed' || schedule.lastOutcome === 'skipped_locked');
}

/** A period whose document a run made already stands in the history below, not among the dates to come. */
const isMade = (run: UpcomingDto): boolean => run.waiting === true || run.outcome === 'discarded' || run.outcome === 'issued';

/** The days after the next invoice, on one line: the shared amount once, a run that differs says so beside its day. */
function DatesAfter({ runs }: { runs: readonly UpcomingDto[] }) {
  const t = useT();
  if (runs.length === 0) return null;
  const amounts = new Set(runs.map((run) => (run.outcome === 'due' ? (run.amountMinor ?? 0) : null)));
  const [only] = amounts;
  const shared = amounts.size === 1 && typeof only === 'number' ? only : null;
  return (
    <p className="recurring__after">
      <span className="recurring__reason">{t('recurring.upcoming.after')}</span>
      {runs.map((run) => (
        <span key={run.periodKey} className="recurring__day">
          {formatDate(run.dueOn)}
          {run.outcome !== 'due' ? (
            <span className="recurring__reason"> {t(`recurring.upcoming.${run.outcome}`)}</span>
          ) : shared === null ? (
            <span className="recurring__reason"> {amountOnly(run.amountMinor ?? 0)}</span>
          ) : null}
          {run.changeApplies === true ? <span className="recurring__reason"> {t('recurring.upcoming.change')}</span> : null}
        </span>
      ))}
      {shared !== null ? <span className="recurring__reason">{t('recurring.upcoming.each', { amount: amountOnly(shared) })}</span> : null}
    </p>
  );
}

const NO_SCHEDULES: readonly ScheduleDto[] = [];
const scheduleKey = (schedule: ScheduleDto): string => schedule.id;
const isEndedSchedule = (schedule: ScheduleDto): boolean => schedule.status === 'ended';
const runKey = (run: RunDto): string => run.id;
const dueKey = (row: DueRow): string => `${row.scheduleId}:${row.periodKey}`;

/** The run history of one Serie: period, outcome (glyph AND text) and the link into the produced document (A10's screen takes over there). */
function HistoryTable({ scheduleId, runs, reason }: { scheduleId: string; runs: readonly RunDto[]; reason: (error: string) => string }) {
  const t = useT();
  const columns = useMemo<TableColumn<RunDto>[]>(
    () => [
      { key: 'period', header: t('recurring.col.period'), kind: 'date', value: (run) => run.periodKey, render: (run) => formatDate(run.periodKey) },
      {
        key: 'outcome',
        header: t('recurring.col.outcome'),
        kind: 'category',
        value: (run) => t(`recurring.outcome.${run.outcome}`),
        render: (run) => (
          <>
            <span aria-hidden="true">{OUTCOME_MARK[run.outcome]}</span> {t(`recurring.outcome.${run.outcome}`)}
            {run.error !== null ? <span className="recurring__reason"> {reason(run.error)}</span> : null}
          </>
        ),
      },
      {
        key: 'document',
        header: t('recurring.col.document'),
        value: (run) => (run.documentId === null ? '' : (run.documentNumber ?? t('recurring.history.draft'))),
        render: (run) =>
          run.documentId !== null ? (
            <Link className="link-inline" to={documentHref(run.documentId)}>{run.documentNumber ?? t('recurring.history.draft')}</Link>
          ) : (
            ''
          ),
      },
    ],
    [t, reason],
  );
  // A filter names periods of this Serie, so each one remembers its own.
  const list = useTableList<RunDto>({ id: 'recurring.runs', headId: `recurring.runs.${scheduleId}`, name: t('recurring.history.title'), columns, rows: runs, rowKey: runKey, loads: 'all' });
  return <DataTable list={list} caption={t('recurring.history.title')} />;
}

/** What «Fällige zeigen» would make. It sorts and never filters: the run makes every due row, so none may be out of sight. */
function DueTable({ rows, nameOf, currencyOf }: { rows: readonly DueRow[]; nameOf: (row: DueRow) => string; currencyOf: (row: DueRow) => string }) {
  const t = useT();
  const columns: TableColumn<DueRow>[] = [
    { key: 'name', name: true, header: t('recurring.col.name'), value: nameOf },
    {
      key: 'period',
      header: t('recurring.col.period'),
      kind: 'date',
      value: (row) => row.periodKey,
      render: (row) => runPeriodLabel(row.periodKey, row.prebilledPeriods, formatDate),
    },
    {
      key: 'amount',
      header: t('recurring.col.amount'),
      kind: 'amount',
      value: (row) => (row.outcome === 'due' ? { minor: row.amountMinor ?? 0, currency: currencyOf(row) } : null),
      render: (row) => (row.outcome === 'due' ? <SignedAmount minor={row.amountMinor ?? 0} currency={currencyOf(row)} plus={false} spaced /> : t(`recurring.outcome.${row.outcome}`)),
    },
  ];
  const list = useTableList<DueRow>({ id: 'recurring.due', name: t('recurring.due.open'), columns, rows, rowKey: dueKey, loads: 'all', filterable: false });
  return <DataTable list={list} caption={t('recurring.due.open')} />;
}

export function Recurring({ embedded = false, headSlots, openOnly = false }: RecurringProps = {}) {
  const t = useT();
  const { locale } = useI18n();
  const [search, setSearch] = useState('');
  const phone = usePhone();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const caps = useCapabilities();

  const [state, setState] = useState<LoadState>({ kind: 'loading' });
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [busy, setBusy] = useState(false);
  const [savedViewId, setSavedViewId] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ scheduleId: string | null; value: EditorValue; dueFrom?: string | undefined; sendHeldFor?: ScheduleDto['sendHeldFor'] } | null>(null);
  const kept = useKeptForm(workspaceId, 'recurring.new', { onAct: () => { setEditorError(null); setEditorErrorField(null); setFeedback(null); } });
  const [editorError, setEditorError] = useState<string | null>(null);
  const [editorErrorField, setEditorErrorField] = useState<string | null>(null);
  const [detail, setDetail] = useState<{
    scheduleId: string;
    runs: readonly RunDto[];
    /** D234 W3 (US-A12.27): the next twelve runs and the next invoice, both read through the tick's decisions. */
    upcoming?: readonly UpcomingDto[];
    preview?: PreviewDto | null;
    previewRefusal?: string | null;
    /** D234 W4 (US-A12.23): who changed the Serie, what kind of change, and when, from the audit chain. */
    changes?: readonly ChangeDto[];
    /** The roster the change list names people from (a courtesy read: refused, the shared seat words stand). */
    members?: readonly SeatMember[];
    /** D234 W4 (US-A12.24): the term running today and the last day to give notice. */
    contract?: { termEnd: string | null; lastNoticeDay: string | null } | null;
    /** D234 W4 (US-A12.15): the workspace's own fields on a Serie and this Serie's values. */
    fieldDefs?: readonly FieldDefDto[];
    fieldValues?: Readonly<Record<string, unknown>>;
  } | null>(null);
  /**
   * The latest read of an open Serie: a new object per read, null once the person closed it. An answer whose read is no
   * longer this one is late (another Serie is open, or none) and is dropped.
   */
  const detailRead = useRef<{ scheduleId: string } | null>(null);
  const sent = useRef({ payload: '', key: '' });
  const closeDetail = useCallback(() => {
    detailRead.current = null;
    setDetail(null);
  }, []);
  // Typed own fields belong to the Serie they were typed in: another one opening meanwhile never takes them over.
  const [typedFields, setTypedFields] = useState<{ of: string; values: Record<string, unknown> } | null>(null);
  const fieldEdits = typedFields !== null && typedFields.of === detail?.scheduleId ? typedFields.values : {};
  /** The never-run Serie the delete dialog asks about. */
  const [deleteAsk, setDeleteAsk] = useState<ScheduleDto | null>(null);
  /** The Serie a finished skip hands the focus back to: its form is gone and the list was drawn anew. */
  const [refocus, setRefocus] = useState<string | null>(null);
  const root = useRef<HTMLElement>(null);
  // D234 W4 (US-A12.24): the end dialog (a reason, and the confirm of an end before the term is over).
  const [endAsk, setEndAsk] = useState<{ scheduleId: string; termEnd: string | null } | null>(null);
  const [endReason, setEndReason] = useState('');
  // D234 W2: the resume question (US-A12.18), the skip form (US-A12.19), the "Fällige bis" list (US-A12.20).
  const [resumeAsk, setResumeAsk] = useState<{ scheduleId: string; reasonNeeded: boolean } | null>(null);
  const [resumeReason, setResumeReason] = useState('');
  const [skipReason, setSkipReason] = useState<string | null>(null);
  const [dueUntil, setDueUntil] = useState<string | null>(null);
  const [dueRows, setDueRows] = useState<readonly DueRow[] | null>(null);
  const [dueConfirm, setDueConfirm] = useState<number | null>(null);
  // US-A12.18: `recurring.resume_missed`; only `ask` puts the question before a resume.
  const [resumeMode, setResumeMode] = useState<string>('bill');
  // D234 W5 (US-A12.38): the field "Perioden im Voraus" shows only while the workspace turned `recurring.prebill` on.
  const [prebillOn, setPrebillOn] = useState(false);

  const canIssue = caps.can(CAP.issue);
  // D234 W4: the editor's group "Änderung" (US-A12.10, .21, .22) and the selection bar (US-A12.34), both off by default.
  const [formChangePref] = usePref<string>('recurring.form_change');
  const showChange = formChangePref === 'on';
  const [contractPref] = usePref<string>('recurring.form_contract');
  const showContract = contractPref === 'on';
  const [bulkPref] = usePref<string>('recurring.bulk_actions');
  const bulkOn = bulkPref === 'on';
  const [bulkResults, setBulkResults] = useState<readonly { name: string; text: string; ok: boolean }[] | null>(null);
  const [pauseUntil, setPauseUntil] = useState<string | null>(null);
  const [likFrom, setLikFrom] = useState('');
  const [likTo, setLikTo] = useState('');

  /**
   * An engine rejection in the operator's words, through the one refusal path (`refusalText`): the
   * shared sentence first when only it is true (a refusal raised after the call had already saved, a
   * tick that issued one invoice and then met a newer TILL, or the newer-book refusal itself), then
   * A12's own catalogue, then the SHARED `errors.*` catalogue that carries the cross-cutting codes
   * (`permission_denied`, `store_busy`), and only then the bare code, which is at least the string a
   * person can search for and quote. `reason` takes a stored code (a run's, a schedule's last error).
   */
  const refusal = useCallback(
    (error: Err | string): string =>
      refusalText(t, error, { own: 'recurring.error', fallbackText: typeof error === 'string' ? error : error.error }),
    [t],
  );
  const reason = refusal;

  const load = useCallback(async () => {
    if (workspaceId === null) return;
    setState({ kind: 'loading' });
    const [schedulesRes, viewsRes, contactsRes, codesRes, itemsRes, banksRes, ratesRes, profileRes] = await Promise.all([
      client.call('list_recurring_schedules', {
        workspaceId,
        ...(savedViewId !== null ? { savedViewId } : {}),
      }),
      client.call('list_saved_views', { workspaceId, entityKind: 'recurring_schedule' }),
      client.call('list_contacts', { workspaceId, partyRole: 'customer' }),
      // The A05 codes for the per-line picker, the same read the Belege editor performs.
      client.call('vat_codes', { workspaceId }),
      // D234 W3: the item catalog (US-A12.12) and what tells which currencies the book keeps (US-A12.13).
      client.call('list_items', { workspaceId }),
      client.call('list_bank_accounts', { workspaceId }),
      client.call('list_exchange_rates', { workspaceId }),
      client.call('get_company_profile', { workspaceId }),
    ]);
    if (isErr(schedulesRes.body)) return setState({ kind: 'error', error: schedulesRes.body });
    const { schedules, mailConnected } = schedulesRes.body as unknown as { schedules: readonly ScheduleDto[]; mailConnected?: boolean };
    // The pickers degrade to empty rather than failing the list: a viewer without the master-data
    // read still sees the Serien, which is the read this screen exists for. An empty tax-code list
    // is NOT silent, though: the picker itself renders its needs-config CTA into /vat.
    const views = isErr(viewsRes.body)
      ? []
      : (viewsRes.body as unknown as { savedViews: readonly SavedViewDto[] }).savedViews;
    const contacts = isErr(contactsRes.body)
      ? []
      : (contactsRes.body as unknown as { contacts: readonly { id: string; name: string }[] }).contacts;
    const taxCodes = isErr(codesRes.body)
      ? []
      : ((codesRes.body as unknown as { taxCodes: readonly VatCode[] }).taxCodes ?? []);
    const items = itemsRes === undefined || isErr(itemsRes.body) ? null : (((itemsRes.body as { items?: PickerItem[] }).items ?? []) as PickerItem[]);
    const profile = profileRes === undefined || isErr(profileRes.body) ? null : ((profileRes.body as { profile?: { baseCurrency?: string | null } }).profile ?? null);
    const baseCurrency = typeof profile?.baseCurrency === 'string' && profile.baseCurrency !== '' ? profile.baseCurrency : 'CHF';
    const kept = new Set<string>();
    if (banksRes !== undefined && !isErr(banksRes.body)) {
      for (const b of ((banksRes.body as { bankAccounts?: { currency?: string }[]; accounts?: { currency?: string }[] }).bankAccounts ??
        (banksRes.body as { accounts?: { currency?: string }[] }).accounts ??
        []) as { currency?: string }[]) {
        if (typeof b.currency === 'string') kept.add(b.currency);
      }
    }
    if (ratesRes !== undefined && !isErr(ratesRes.body)) {
      for (const r of ((ratesRes.body as { rates?: { baseCurrency?: string; quoteCurrency?: string }[] }).rates ?? [])) {
        if (typeof r.baseCurrency === 'string') kept.add(r.baseCurrency);
        if (typeof r.quoteCurrency === 'string') kept.add(r.quoteCurrency);
      }
    }
    kept.delete(baseCurrency);
    setState({ kind: 'ok', schedules, views, contacts, taxCodes, items, currencies: [...kept].sort(), baseCurrency, mailConnected: mailConnected === true });
    const mode = await client.call('settings_get', { workspaceId, key: 'recurring.resume_missed' });
    if (!isErr(mode.body)) {
      const value = ((mode.body as { setting?: { value?: unknown } }).setting ?? {}).value;
      setResumeMode(typeof value === 'string' ? value : 'bill');
    }
    const prebill = await client.call('settings_get', { workspaceId, key: 'recurring.prebill' });
    if (!isErr(prebill.body)) setPrebillOn(((prebill.body as { setting?: { value?: unknown } }).setting ?? {}).value === 'on');
  }, [client, workspaceId, savedViewId]);

  useEffect(() => {
    void load();
  }, [load]);

  const openDetail = useCallback(
    async (scheduleId: string, afterWrite = false) => {
      // An own field typed but not saved stays through a write to the same Serie; opening one starts fresh.
      if (!afterWrite) setTypedFields(null);
      const read = { scheduleId };
      detailRead.current = read;
      const response = await client.call('get_recurring_schedule', { workspaceId, scheduleId });
      if (detailRead.current !== read) return;
      if (isErr(response.body)) {
        // What stood open was read before this: it may name a day or an amount that no longer holds.
        closeDetail();
        // The write before this stands and keeps its words: a refusal of the read says «nothing was changed».
        const why = refusal(response.body);
        setFeedback((said) => (afterWrite ? { tone: said?.tone ?? 'error', text: [said?.text, t('recurring.notReadAgain')].filter(Boolean).join(' ') } : { tone: 'error', text: why }));
        return;
      }
      const body = response.body as unknown as {
        runs: readonly RunDto[];
        upcoming?: readonly UpcomingDto[];
        history?: readonly ChangeDto[];
        contract?: { termEnd: string | null; lastNoticeDay: string | null } | null;
      };
      const preview = await client.call('preview_recurring_invoice', { workspaceId, scheduleId });
      // D234 W4 (US-A12.15): own fields (G00) on a Serie; none defined, no group.
      const [defsRes, valuesRes, membersRes] = await Promise.all([
        client.call('list_field_defs', { workspaceId, entityKind: 'recurring_schedule' }),
        client.call('list_field_values', { workspaceId, entityKind: 'recurring_schedule', entityId: scheduleId }),
        client.call('list_members', { workspaceId }),
      ]);
      const fieldDefs = defsRes === undefined || isErr(defsRes.body) ? [] : (((defsRes.body as { fieldDefs?: FieldDefDto[] }).fieldDefs ?? []) as FieldDefDto[]);
      const fieldValues: Record<string, unknown> = {};
      if (valuesRes !== undefined && !isErr(valuesRes.body)) {
        for (const v of ((valuesRes.body as { values?: { key: string; value: unknown }[] }).values ?? [])) fieldValues[v.key] = v.value;
      }
      if (detailRead.current !== read) return;
      setDetail({
        scheduleId,
        runs: body.runs,
        upcoming: body.upcoming ?? [],
        changes: body.history ?? [],
        members: membersRes === undefined || isErr(membersRes.body) ? [] : ((membersRes.body as { members?: SeatMember[] }).members ?? []),
        contract: body.contract ?? null,
        fieldDefs,
        fieldValues,
        preview: isErr(preview.body) ? null : (preview.body as unknown as PreviewDto),
        previewRefusal: isErr(preview.body) ? refusal(preview.body) : null,
      });
    },
    [client, workspaceId, refusal, closeDetail, t],
  );

  /** After a write: the list, then the Serie standing open, so its panel never keeps what was true before. */
  async function reload() {
    await load();
    const open = detailRead.current;
    if (open !== null) await openDetail(open.scheduleId, true);
  }

  /** The same change sent again goes under its first key: after a lost answer the engine says what it did and does nothing twice. */
  async function update(change: Record<string, unknown>, about?: unknown) {
    const payload = JSON.stringify([change, about]);
    if (sent.current.payload !== payload) sent.current = { payload, key: newIdempotencyKey() };
    const response = await client.call('update_recurring_schedule', { workspaceId, ...change, idempotencyKey: sent.current.key });
    if (!isErr(response.body)) sent.current = { payload: '', key: '' };
    return response;
  }

  async function saveEditor(value: EditorValue) {
    setBusy(true);
    setEditorError(null);
    setEditorErrorField(null);
    setFeedback(null);
    // F-03 (J3.8): a position left without a description carries the series name.
    const fallbackDescription = value.name.trim();
    const catalog = state.kind === 'ok' ? state.items : null;
    const facts = {
      catalog,
      units: await unitsToSay([...value.lines, ...(value.nextOnly ?? [])], catalog, async (itemId) => (await client.call('item_unit_list', { workspaceId, itemId })).body),
      fallbackDescription,
      stored: editing?.scheduleId != null,
    };
    const lines = serieLines(value.lines, facts);
    // D234 W4 (US-A12.10): the one-off lines, when the group "Änderung" is shown (an empty list clears them).
    const initialValue = editing?.value;
    const oneOffChanged = JSON.stringify(value.nextOnly ?? []) !== JSON.stringify(initialValue?.nextOnly ?? []);
    const oneOff = showChange && editing?.scheduleId != null && oneOffChanged ? serieLines(value.nextOnly ?? [], facts) : null;
    const indexChanged =
      initialValue !== undefined &&
      (value.indexation !== initialValue.indexation ||
        value.indexDate !== initialValue.indexDate ||
        value.indexPercent !== initialValue.indexPercent ||
        value.indexBothWays !== initialValue.indexBothWays);
    // A malformed price is caught HERE, on the field that owns it, more precisely than the engine's
    // needs_positions could say it.
    if ([...lines, ...(oneOff ?? [])].some((line) => line.fillFromItem !== true && (line.unitPriceMinor ?? -1) < 0)) {
      setBusy(false);
      setEditorError('needs_positions');
      return;
    }
    for (const [list, sent] of [['lines', value.lines], ['nextOnly', oneOff === null ? [] : (value.nextOnly ?? [])]] as const) {
      const at = unreadQuantity(sent);
      if (at === -1) continue;
      setBusy(false);
      setEditorError('needs_quantity');
      setEditorErrorField(`${list}[${at + 1}]`);
      return;
    }
    // A number nobody can read is refused at its field: over HTTP it would arrive as `null`, which clears what was stored.
    const unread = unreadNumber({
      ...(value.interval === 'custom' ? { customDays: value.customDays } : { intervalCount: value.intervalCount }),
      maxOccurrences: value.maxOccurrences,
      dueDays: value.dueDays,
      ...(showContract || editing?.scheduleId == null ? { noticeDays: value.noticeDays, renewalMonths: value.renewalMonths } : {}),
      ...(prebillOn || editing?.scheduleId == null ? { prebillPeriods: value.prebillPeriods } : {}),
      ...(showChange && editing?.scheduleId != null ? { introPeriods: value.introPeriods } : {}),
    });
    if (unread !== null) {
      setBusy(false);
      setEditorError('needs_number');
      setEditorErrorField(unread);
      return;
    }
    // What the stored Serie had and the form shows empty is cleared (`orEmptied`); a new Serie has nothing to clear.
    const isEdit = editing?.scheduleId != null;
    const was = isEdit ? initialValue : undefined;
    const dueDays = orEmptied(value.dueDays.trim() === '' ? null : Number(value.dueDays), was?.dueDays);
    const notes = orEmptied(value.notes.trim(), was?.notes);
    const name = orEmptied(value.name.trim(), was?.name);
    // A stored Serie is told a switch only where this form changed it: repeated as it was read, it would undo what somebody else
    // switched meanwhile. The issuing repeated is the person's yes to what an agent changed. A sending nobody stands behind shows as off, and is stored as shown.
    const sends = value.autoIssue && value.autoSend === true;
    const switches = {
      ...(value.autoIssue || was?.autoIssue !== false ? { autoIssue: value.autoIssue } : {}),
      ...(sends !== (was?.autoSend === true) || (editing?.sendHeldFor !== undefined && value.effectiveFrom === '') ? { autoSend: sends } : {}),
    };
    const shared = {
      name,
      ...(value.contactId !== '' ? { contactId: value.contactId } : {}),
      lines,
      interval: value.interval,
      ...(value.interval === 'custom' ? { customDays: Number(value.customDays) } : {}),
      anchorDate: value.anchorDate,
      endDate: orEmptied(value.endDate, was?.endDate),
      maxOccurrences: orEmptied(value.maxOccurrences.trim() === '' ? null : Number(value.maxOccurrences), was?.maxOccurrences),
      dueDays,
      ...switches,
      notes,
      ...(value.billingTiming !== '' ? { billingTiming: value.billingTiming } : {}),
      intervalCount: orEmptied(value.interval === 'custom' || value.intervalCount.trim() === '' ? null : Number(value.intervalCount), was?.intervalCount),
      // D234 W3 (US-A12.13): '' is the base currency; on an edit the patch names it so a switch back clears it.
      ...((value.currency ?? '') !== '' ? { currency: value.currency } : editing?.scheduleId != null ? { currency: null } : {}),
      // D234 W4 (US-A12.22): the index clause, from the group "Änderung" on an edit.
      ...(showChange && editing?.scheduleId != null && indexChanged && value.indexation !== undefined && value.indexation !== ''
        ? value.indexation === 'none'
          ? { indexation: 'none' }
          : {
              indexation: value.indexation,
              indexDate: value.indexDate ?? '',
              ...(value.indexation === 'percent' ? { indexPercentBp: parsePercentBp(value.indexPercent ?? '') ?? Number.NaN } : {}),
              indexBothWays: value.indexBothWays === true,
            }
        : {}),
    };
    // D234 W4 (US-A12.24): the contract terms, from the group "Vertrag"; on an edit a cleared field clears it. A new Serie
    // sends what its form shows, also when the setting is off by now or could not be read.
    if (showContract || !isEdit) {
      const num = (raw: string | undefined) => ((raw ?? '').trim() === '' ? null : Number((raw ?? '').trim()));
      const day = (raw: string | undefined) => ((raw ?? '').trim() === '' ? null : (raw ?? '').trim());
      const terms: Record<string, unknown> = { noticeDays: num(value.noticeDays), minimumTermEnd: day(value.minimumTermEnd), renewalMonths: num(value.renewalMonths) };
      for (const [k, v] of Object.entries(terms)) {
        if (v !== null || isEdit) (shared as Record<string, unknown>)[k] = v;
      }
    }
    // D234 W5 (US-A12.38): periods billed ahead, from the field when the form shows it; '' on an edit resets to 1.
    if (prebillOn || !isEdit) {
      const raw = (value.prebillPeriods ?? '').trim();
      if (raw !== '') (shared as Record<string, unknown>).prebillPeriods = Number(raw);
      else if (isEdit) (shared as Record<string, unknown>).prebillPeriods = null;
    }
    // D234 W4 (US-A12.21): an introductory price: the edited lines bill N periods, the stored ones after them.
    const introPeriods = showChange && editing?.scheduleId != null && (value.introPeriods ?? '').trim() !== '' ? Number((value.introPeriods ?? '').trim()) : null;
    // US-A12.21: a change from a day carries only the positions and terms; the tick applies it on that day.
    const dated =
      value.effectiveFrom !== ''
        ? {
            patch: {
              lines,
              dueDays,
              notes,
              name,
              ...switches,
            },
            effectiveFrom: value.effectiveFrom,
          }
        : null;
    const response =
      editing?.scheduleId != null
        ? await update({
            scheduleId: editing.scheduleId,
            // Turned off by somebody else while this form stood open, the issuing stays off.
            ...(switches.autoIssue !== undefined && was !== undefined ? { autoIssueRead: was.autoIssue } : {}),
            ...(introPeriods !== null
              ? { patch: Object.fromEntries(Object.entries(shared).filter(([k]) => k !== 'lines')), introductory: { periods: introPeriods, lines } }
              : (dated ?? { patch: shared })),
            // US-A12.10: with the ids this form read, so a line that joined or left the list meanwhile is never dropped unread.
            ...(oneOff !== null ? { nextOnly: oneOff, nextOnlyRead: (initialValue?.nextOnly ?? []).flatMap((line) => (typeof line.lineId === 'string' ? [line.lineId] : [])) } : {}),
          })
        : await client.call('create_recurring_schedule', {
            idempotencyKey: kept.key(),
            workspaceId,
            ...shared,
          });
    setBusy(false);
    if (isErr(response.body)) {
      // The editor words only its own catalogue's codes inline (`recurring.error.*`); every other
      // refusal, a newer book's, one raised after the save had written, `store_busy` or a transport
      // failure, is the page's sentence through the one refusal path, never a raw key (critic R5-1).
      // A save that landed WHOLE before the book moved on closes the editor: its sentence says not to
      // repeat it, and an open form with Save beside it would invite exactly that.
      if (sharedRefusalKey(response.body) !== undefined || !ownsWording('recurring.error', response.body.error)) {
        setFeedback({ tone: 'error', text: refusal(response.body) });
        if (refusalSuffix(response.body) === '_saved') setEditing(null);
      } else {
        setEditorError(response.body.error);
        const field = (response.body as { field?: unknown }).field;
        setEditorErrorField(typeof field === 'string' ? field : null);
        // These two say «open the series again»: the form opened then reads the list, so the list is read now.
        if (response.body.error === 'line_ids_needed' || response.body.error === 'line_id_unknown') await reload();
      }
      return;
    }
    setEditing(null);
    setFeedback({ tone: 'success', text: t('recurring.saved') });
    await reload();
  }

  // D234 W3 (US-A12.16): a copy for the same customer (auto-issue off), and the delete of a Serie that never ran.
  async function copyOrDelete(action: 'duplicate_recurring_schedule' | 'delete_recurring_schedule', scheduleId: string) {
    setBusy(true);
    setFeedback(null);
    const response = await client.call(action, { workspaceId, scheduleId, idempotencyKey: newIdempotencyKey() });
    setBusy(false);
    if (isErr(response.body)) {
      setFeedback({ tone: 'error', text: refusal(response.body) });
      return;
    }
    setFeedback({ tone: 'success', text: t(action === 'duplicate_recurring_schedule' ? 'recurring.duplicated' : 'recurring.deleted') });
    if (action === 'delete_recurring_schedule' && detailRead.current?.scheduleId === scheduleId) closeDetail();
    await reload();
  }

  async function control(
    action: 'pause_recurring_schedule' | 'resume_recurring_schedule' | 'end_recurring_schedule',
    scheduleId: string,
    extra: Record<string, unknown> = {},
  ) {
    setBusy(true);
    setFeedback(null);
    const response = await client.call(action, { workspaceId, scheduleId, ...extra });
    setBusy(false);
    if (isErr(response.body)) {
      // US-A12.18: a choice that differs from the setting asks for its reason, in the same dialog.
      if (action === 'resume_recurring_schedule' && response.body.error === 'invalid_input' && (response.body as { field?: unknown }).field === 'reason') {
        setResumeAsk({ scheduleId, reasonNeeded: true });
        return;
      }
      // US-A12.24: an end before the term is over asks once more, naming the term; never refused.
      if (action === 'end_recurring_schedule' && response.body.error === 'needs_confirmation') {
        const termEnd = (response.body as { termEnd?: unknown }).termEnd;
        setEndAsk({ scheduleId, termEnd: typeof termEnd === 'string' ? termEnd : null });
        return;
      }
      setFeedback({ tone: 'error', text: refusal(response.body) });
      return;
    }
    setResumeAsk(null);
    setResumeReason('');
    setEndAsk(null);
    setEndReason('');
    setFeedback({
      tone: 'success',
      text: t(
        action === 'pause_recurring_schedule'
          ? 'recurring.paused'
          : action === 'resume_recurring_schedule'
            ? 'recurring.resumed'
            : 'recurring.endedNow',
      ),
    });
    await reload();
  }

  async function tickNow() {
    setBusy(true);
    setFeedback(null);
    const response = await client.call('run_due_recurring', { workspaceId });
    setBusy(false);
    if (isErr(response.body)) {
      setFeedback({ tone: 'error', text: refusal(response.body) });
      return;
    }
    // "Erstellt wurden 1 Rechnungen" is what a `{n}`-into-a-plural-sentence template produces on the
    // single most common outcome, and `t()` has no plural rule to reach for. The copy is therefore
    // written so it reads correctly for EVERY count, and the zero case gets its own sentence, because
    // "Neue Rechnungen: 0" answers a different question than the one a person pressing this button
    // asked ("was anything due?").
    const generated = (response.body as unknown as { generated?: number }).generated ?? 0;
    setFeedback({
      tone: 'success',
      text: generated === 0 ? t('recurring.tick.nothingDue') : t('recurring.tick.done', { n: String(generated) }),
    });
    await reload();
  }

  /** US-A12.19: skip the Serie's next period, with the reason typed. */
  async function skipNext(schedule: ScheduleDto, why: string) {
    setBusy(true);
    setFeedback(null);
    const response = await client.call('skip_recurring_period', {
      workspaceId,
      scheduleId: schedule.id,
      period: schedule.nextRunDate,
      reason: why,
      idempotencyKey: newIdempotencyKey(),
    });
    setBusy(false);
    if (isErr(response.body)) {
      setFeedback({ tone: 'error', text: refusal(response.body) });
      return;
    }
    setSkipReason(null);
    setFeedback({ tone: 'success', text: t('recurring.skip.done', { date: formatDate(schedule.nextRunDate) }) });
    await reload();
    setRefocus(schedule.id);
  }

  /** D234 W4 (US-A12.15): write the edited own fields of the open Serie, one value each (G00's verb). */
  async function saveFields(scheduleId: string) {
    setBusy(true);
    setFeedback(null);
    for (const [fieldKey, value] of Object.entries(fieldEdits)) {
      const response = await client.call('set_field_value', { workspaceId, entityKind: 'recurring_schedule', entityId: scheduleId, fieldKey, value });
      if (isErr(response.body)) {
        setBusy(false);
        setFeedback({ tone: 'error', text: refusal(response.body) });
        return;
      }
    }
    setBusy(false);
    setFeedback({ tone: 'success', text: t('recurring.saved') });
    if (detailRead.current?.scheduleId === scheduleId) {
      setTypedFields(null);
      await openDetail(scheduleId, true);
    }
  }

  /** D234 W4 (US-A12.18): pause until a day; the tick resumes the Serie on it with the workspace's choice. */
  async function pauseTill(schedule: ScheduleDto, day: string) {
    await control('pause_recurring_schedule', schedule.id, { resumeOn: day });
    setPauseUntil(null);
  }

  /** D234 W4 (US-A12.22): confirm the waiting index adjustment; with the LIK the two index values. */
  async function confirmIndex(schedule: ScheduleDto) {
    const lik = schedule.indexProposal?.kind === 'lik';
    const from = Number(likFrom.trim().replace(',', '.'));
    const to = Number(likTo.trim().replace(',', '.'));
    setBusy(true);
    setFeedback(null);
    const response = await update({
      scheduleId: schedule.id,
      patch: {},
      confirmIndex: lik ? { likFrom: from, likTo: to } : {},
    }, schedule.indexProposal); // next year's adjustment is another one, whatever it is confirmed with
    setBusy(false);
    if (isErr(response.body)) {
      setFeedback({ tone: 'error', text: refusal(response.body) });
      return;
    }
    setLikFrom('');
    setLikTo('');
    setFeedback({ tone: 'success', text: t('recurring.change.indexConfirmed') });
    await reload();
  }

  /**
   * D234 W4 (US-A12.34): one act on the selected Serien, through the per-item verbs one by one (no bulk verb): one
   * refusal never stops the others, and the result names each. A resume keeps its own catch-up and the workspace's
   * resume choice; "run" runs only the selected Serien's due periods (`run_due_recurring.scheduleIds`).
   */
  async function bulk(act: 'pause' | 'resume' | 'end' | 'run') {
    if (state.kind !== 'ok' || pick.rows.length === 0) return;
    setBusy(true);
    setFeedback(null);
    const chosen = pick.rows;
    const results: { name: string; text: string; ok: boolean }[] = [];
    if (act === 'run') {
      const response = await client.call('run_due_recurring', { workspaceId, scheduleIds: chosen.map((x) => x.id) });
      if (isErr(response.body)) {
        results.push({ name: t('recurring.bulk.all'), text: refusal(response.body), ok: false });
      } else {
        const generated = (response.body as unknown as { generated?: number }).generated ?? 0;
        results.push({ name: t('recurring.bulk.all'), text: generated === 0 ? t('recurring.tick.nothingDue') : t('recurring.tick.done', { n: String(generated) }), ok: true });
      }
    } else {
      const verb = act === 'pause' ? 'pause_recurring_schedule' : act === 'resume' ? 'resume_recurring_schedule' : 'end_recurring_schedule';
      for (const schedule of chosen) {
        const response = await client.call(verb, { workspaceId, scheduleId: schedule.id });
        results.push({
          name: displayName(schedule),
          text: isErr(response.body) ? refusal(response.body) : t(act === 'pause' ? 'recurring.paused' : act === 'resume' ? 'recurring.resumed' : 'recurring.endedNow'),
          ok: !isErr(response.body),
        });
      }
    }
    setBusy(false);
    setBulkResults(results);
    pick.clear();
    await reload();
  }

  /** US-A12.20: list what is due up to the day (a dry run), or make it (`confirm` after the warning). */
  async function runUntil(make: boolean, confirm = false) {
    if (dueUntil === null || dueUntil === '') return;
    setBusy(true);
    setFeedback(null);
    const response = await client.call('run_due_recurring', { workspaceId, until: dueUntil, ...(make ? {} : { dryRun: true }), ...(confirm ? { confirm: true } : {}) });
    setBusy(false);
    if (isErr(response.body)) {
      if (response.body.error === 'needs_confirmation') {
        setDueConfirm(Number((response.body as { count?: unknown }).count ?? 0));
        return;
      }
      setFeedback({ tone: 'error', text: refusal(response.body) });
      return;
    }
    const results = (response.body as unknown as { results: readonly DueRow[] }).results;
    if (!make) {
      setDueRows(results);
      return;
    }
    setDueRows(null);
    setDueConfirm(null);
    setDueUntil(null);
    const generated = (response.body as unknown as { generated?: number }).generated ?? 0;
    setFeedback({ tone: 'success', text: generated === 0 ? t('recurring.tick.nothingDue') : t('recurring.tick.done', { n: String(generated) }) });
    await reload();
  }

  function startEdit(schedule: ScheduleDto) {
    // A key lasts as long as its form: the same words in a form opened later are a change of their own.
    sent.current = { payload: '', key: '' };
    setEditorError(null);
    setEditorErrorField(null);
    setEditing({
      scheduleId: schedule.id,
      sendHeldFor: schedule.sendHeldFor,
      dueFrom: schedule.status !== 'ended' && schedule.nextRunDate <= bookToday() && (schedule.endDate === null || schedule.nextRunDate <= schedule.endDate) ? schedule.nextRunDate : undefined,
      value: {
        name: schedule.name ?? '',
        contactId: schedule.contactId,
        lines: schedule.lines.map(asForm),
        currency: schedule.currency ?? '',
        interval: schedule.interval,
        customDays: String(schedule.customDays ?? 30),
        anchorDate: schedule.anchorDate,
        endDate: schedule.endDate ?? '',
        maxOccurrences: schedule.maxOccurrences === null ? '' : String(schedule.maxOccurrences),
        dueDays: schedule.dueDays === null ? '' : String(schedule.dueDays),
        autoIssue: schedule.autoIssue,
        autoSend: schedule.autoSend === true && schedule.sendHeldFor === undefined,
        notes: schedule.notes ?? '',
        billingTiming: schedule.billingTiming ?? 'advance',
        intervalCount: String(schedule.intervalCount ?? 1),
        effectiveFrom: '',
        // D234 W4: the group "Änderung" starts from what the Serie stores.
        nextOnly: (schedule.nextOnly ?? []).map(oneOffAsForm),
        introPeriods: '',
        indexation: schedule.indexation?.kind ?? 'none',
        indexDate: schedule.indexation?.indexDate ?? '',
        indexPercent: schedule.indexation?.percentBp !== undefined ? (schedule.indexation.percentBp / 100).toFixed(2) : '',
        indexBothWays: schedule.indexation?.bothWays === true,
        noticeDays: schedule.noticeDays == null ? '' : String(schedule.noticeDays),
        minimumTermEnd: schedule.minimumTermEnd ?? '',
        renewalMonths: schedule.renewalMonths == null ? '' : String(schedule.renewalMonths),
        prebillPeriods: schedule.prebillPeriods == null || schedule.prebillPeriods === 1 ? '' : String(schedule.prebillPeriods),
      },
    });
  }

  const detailSchedule = useMemo(
    () =>
      state.kind === 'ok' && detail !== null
        ? (state.schedules.find((s) => s.id === detail.scheduleId) ?? null)
        : null,
    [state, detail],
  );

  /**
   * Who the Serie bills, in words. `contactName` is null when the contact was removed or
   * anonymised, and the id underneath it is a machine string no operator can read or act on, so it
   * never reaches the screen: the row says the customer is gone, which is the fact.
   */
  const customerName = useCallback((schedule: ScheduleDto): string => schedule.contactName ?? t('recurring.customerGone'), [t]);

  /** What the row is called: the given name, else the customer. Never blank, and never an id. */
  const displayName = useCallback((schedule: ScheduleDto): string => schedule.name ?? customerName(schedule), [customerName]);
  /** The Serie's own name, null where it has none beside its customer's. */
  const ownName = (schedule: ScheduleDto): string | null => (displayName(schedule) === customerName(schedule) ? null : displayName(schedule));

  // The schedule LIST, on the shared list (D311). A click anywhere on the row opens the Serie below it; the row's chevron
  // is the keyboard's control.
  const cadence = useCallback(
    (schedule: ScheduleDto): string =>
      `${t(`recurring.interval.${schedule.interval}`)}${
        schedule.interval === 'custom' && schedule.customDays !== null
          ? ` (${t('recurring.customDaysShort', { n: String(schedule.customDays) })})`
          : (schedule.intervalCount ?? 1) > 1
            ? ` (${t('recurring.everyN', { n: String(schedule.intervalCount) })})`
            : ''
      }${schedule.billingTiming === 'arrears' ? `, ${t('recurring.timing.arrears')}` : ''}`,
    [t],
  );
  const nextRun = (schedule: ScheduleDto): string => (schedule.status === 'ended' ? '' : formatDate(schedule.nextRunDate));
  const stateCell = useCallback((schedule: ScheduleDto) => (
    <>
      <span aria-hidden="true">{STATUS_MARK[schedule.status]}</span>{' '}
      {t(`recurring.status.${schedule.status}`)}
      {schedule.autoIssue ? <span className="recurring__badge">{t('recurring.autoIssueBadge')}</span> : null}
      {/* C5: a schedule whose LAST run failed or waits behind a lock says so on the list, with the
          reason, instead of hiding the fact in the per-schedule history. Dimmed prose, not an alarm
          colour: the words carry the state. */}
      {isOpenSchedule(schedule) ? (
        <span className="recurring__reason">
          {' '}
          {t(`recurring.outcome.${schedule.lastOutcome}`)}
          {schedule.lastError !== null ? `: ${reason(schedule.lastError)}` : ''}
        </span>
      ) : null}
    </>
  ), [t, reason]);
  // A Serie without a currency of its own bills in the book's (the engine's `row.currency ?? baseCurrencyOf`).
  const baseCurrency = state.kind === 'ok' ? state.baseCurrency : 'CHF';
  const columns = useMemo<TableColumn<ScheduleDto>[]>(() => [
    {
      key: 'name',
      name: true,
      header: t('recurring.col.name'),
      value: displayName,
      render: (schedule) => (
        <span className="recurring__name" title={displayName(schedule)}>
          {displayName(schedule)}
        </span>
      ),
    },
    {
      key: 'customer',
      header: t('recurring.col.customer'),
      fill: '12ch',
      value: customerName,
      render: (schedule) => <span title={customerName(schedule)}>{customerName(schedule)}</span>,
    },
    { key: 'interval', header: t('recurring.col.interval'), value: cadence },
    {
      key: 'nextRun',
      header: t('recurring.col.nextRun'),
      kind: 'date',
      value: (schedule) => (schedule.status === 'ended' ? '' : schedule.nextRunDate),
      render: nextRun,
    },
    { key: 'status', header: t('recurring.col.status'), value: (schedule) => t(`recurring.status.${schedule.status}`), render: stateCell },
    {
      key: 'amount',
      header: t('recurring.col.amount'),
      kind: 'amount',
      value: (schedule) => ({ minor: templateTotalMinor(schedule.lines), currency: schedule.currency ?? baseCurrency }),
      render: (schedule) => <SignedAmount minor={templateTotalMinor(schedule.lines)} currency={schedule.currency ?? baseCurrency} plus={false} spaced />,
    },
  ], [t, displayName, customerName, cadence, stateCell, baseCurrency]);
  const needle = search.trim().toLowerCase();
  const schedules = state.kind === 'ok' ? state.schedules : NO_SCHEDULES;
  // The next invoice first (recurring-1); an ended Serie has none and stands last.
  const sorted = useMemo(() => {
    const due = (schedule: ScheduleDto): string => (schedule.status === 'ended' ? '9999' : schedule.nextRunDate);
    return [...schedules].sort((a, b) => due(a).localeCompare(due(b)));
  }, [schedules]);
  const keep = useCallback(
    (schedule: ScheduleDto) =>
      (!openOnly || isOpenSchedule(schedule)) && (needle === '' || `${displayName(schedule)} ${customerName(schedule)}`.toLowerCase().includes(needle)),
    [openOnly, needle, displayName, customerName],
  );
  // D262: the column heads sort and filter the list; the search is the magnifier in the page head.
  const list = useTableList<ScheduleDto>({
    id: 'recurring',
    name: t('recurring.title'),
    columns,
    rows: sorted,
    rowKey: scheduleKey,
    loads: 'all',
    keep,
    defaultSort: { key: 'nextRun', dir: 'asc' },
    choice: { pref: 'recurring.columns', of: RECURRING_LIST_COLUMNS },
  });
  const pick = useTablePick(list, {
    label: (schedule) => t('recurring.bulk.select', { name: displayName(schedule) }),
    allLabel: t('recurring.bulk.selectAll'),
    isDisabled: isEndedSchedule,
  });
  const shown = list.rows;
  const filtered = needle !== '' || list.view.activeCount > 0;
  const shownKeys = new Set(list.columns.map((c) => c.key));
  const shownColumn = (key: string) => shownKeys.has(key);

  // A phone holds two columns: what the Serie is and for whom, then its amount and its next day. The person's column
  // choice decides there too, and a state other than running is said under the name.
  const phoneColumns: DataTableColumn<ScheduleDto>[] = [
    {
      key: 'name',
      header: t('recurring.col.name'),
      fill: true,
      render: (schedule) => (
        <span className="recurring__two">
          <span>{displayName(schedule)}</span>
          {shownColumn('customer') ? <span className="recurring__reason">{customerName(schedule)}</span> : null}
          {shownColumn('status') && (schedule.status !== 'active' || isOpenSchedule(schedule)) ? <span className="recurring__stateLine">{stateCell(schedule)}</span> : null}
        </span>
      ),
    },
    {
      key: 'amount',
      header: t('recurring.col.amount'),
      numeric: true,
      render: (schedule) => (
        <span className="recurring__two">
          {shownColumn('amount') ? <span>{formatMoney(templateTotalMinor(schedule.lines), schedule.currency ?? baseCurrency)}</span> : null}
          {shownColumn('nextRun') ? <span className="recurring__reason">{nextRun(schedule)}</span> : null}
        </span>
      ),
    },
  ];

  // The acts of the open Serie: edit in words, pause, skip and duplicate as icons, the rest behind ⋯, end last. Disabled
  // (never absent) for an actor without `issue`, with the reason stated once in prose over the list.
  const rareActs = (schedule: ScheduleDto): OverflowMenuItem[] =>
    schedule.status === 'ended'
      ? []
      : [
          ...(schedule.status === 'active'
            ? [{ key: 'pauseUntil', label: t('recurring.pauseUntil.open'), disabled: !canIssue || busy, onSelect: () => setPauseUntil('') }]
            : []),
          // US-A12.16: only a Serie that never ran can be deleted; every other one is ended.
          ...(schedule.occurrencesDone === 0 && (schedule.lastOutcome ?? null) === null
            ? [{ key: 'delete', label: t('recurring.action.delete'), disabled: !canIssue || busy, danger: true, onSelect: () => setDeleteAsk(schedule) }]
            : []),
          {
            key: 'end',
            label: t('recurring.action.end'),
            disabled: !canIssue || busy,
            danger: true,
            onSelect: () => {
              setEndReason('');
              setEndAsk({ scheduleId: schedule.id, termEnd: null });
            },
          },
        ];
  const acts = (schedule: ScheduleDto) => {
    const rare = rareActs(schedule);
    return (
      <div className="recurring__acts">
        {schedule.status !== 'ended' ? (
          <button type="button" className="btn btn--secondary btn--sm" disabled={!canIssue || busy} onClick={() => startEdit(schedule)}>
            {t('recurring.action.edit')}
          </button>
        ) : null}
        <span className="recurring__actIcons">
          {schedule.status === 'active' ? (
            <IconButton
              icon="pause"
              small
              name={t('recurring.action.pause')}
              context=""
              disabled={!canIssue || busy}
              onClick={() => void control('pause_recurring_schedule', schedule.id)}
            />
          ) : schedule.status === 'paused' ? (
            <IconButton
              icon="resume"
              small
              name={t('recurring.action.resume')}
              context=""
              disabled={!canIssue || busy}
              // US-A12.18: the resume asks what to do with the missed periods.
              onClick={() =>
                resumeMode === 'ask'
                  ? setResumeAsk({ scheduleId: schedule.id, reasonNeeded: false })
                  : void control('resume_recurring_schedule', schedule.id)
              }
            />
          ) : null}
          {/* US-A12.19: skip the next period without pausing, with a reason. */}
          {schedule.status !== 'ended' ? (
            <IconButton
              icon="skip"
              small
              name={t('recurring.skip.confirm')}
              context={formatDate(schedule.nextRunDate)}
              disabled={!canIssue || busy}
              aria-expanded={skipReason !== null}
              onClick={() => setSkipReason((now) => (now === null ? '' : null))}
            />
          ) : null}
          {/* US-A12.16: an ended Serie can still be copied; the copy starts fresh. */}
          <IconButton
            icon="copy"
            small
            name={t('recurring.action.duplicate')}
            context=""
            disabled={!canIssue || busy}
            onClick={() => void copyOrDelete('duplicate_recurring_schedule', schedule.id)}
          />
          {rare.length > 0 ? <OverflowMenu label={t('recurring.rowActions', { name: displayName(schedule) })} items={rare} /> : null}
        </span>
      </div>
    );
  };

  // The focus goes to the same Serie's skip control, or to its row where the control is gone (the skip ended the Serie,
  // or it was closed meanwhile); never away from where the person went in the meantime.
  useEffect(() => {
    if (refocus === null) return;
    setRefocus(null);
    if (document.activeElement !== null && document.activeElement !== document.body) return;
    const control = detail?.scheduleId === refocus ? root.current?.querySelector<HTMLElement>('.recurring__detail [data-icon="skip"]:not([disabled])') : null;
    const rowToggle = root.current?.querySelectorAll<HTMLElement>('.data-table-expand-toggle')[shown.findIndex((schedule) => schedule.id === refocus)];
    (control ?? rowToggle)?.focus();
  }, [refocus, detail, shown]);

  if (workspaceId === null) {
    return <NoWorkspaceState body={t('recurring.noWorkspaceHint')} />;
  }

  // The head's rare acts, and the saved views while there are any.
  const headMore: OverflowMenuItem[] =
    state.kind !== 'ok'
      ? []
      : [
          { key: 'tick', label: t('recurring.tick.now'), disabled: !canIssue || busy, onSelect: () => void tickNow() },
          {
            key: 'due',
            label: t('recurring.due.open'),
            disabled: !canIssue || busy,
            onSelect: () => {
              setDueRows(null);
              setDueConfirm(null);
              setDueUntil(dueUntil === null ? '' : null);
            },
          },
          { key: 'export', label: t('recurring.export'), onSelect: () => downloadCsv('serien.csv', serienCsv(state.schedules)) },
          ...(state.views.length === 0
            ? []
            : [
                { key: 'view-all', label: t('recurring.savedViewDefault'), group: t('recurring.savedView'), checked: savedViewId === null, onSelect: () => setSavedViewId(null) },
                ...state.views.map((view) => ({
                  key: `view-${view.viewId}`,
                  label: view.name,
                  group: t('recurring.savedView'),
                  checked: savedViewId === view.viewId,
                  onSelect: () => setSavedViewId(view.viewId),
                })),
              ]),
        ];
  const headTools =
    state.kind === 'ok' ? (
      <>
        <HeadSearch value={search} onChange={setSearch} label={t('recurring.search')} />
        <HeaderFilterButton view={list.view} />
        <OverflowMenu label={t('recurring.more')} items={headMore} />
      </>
    ) : null;
  const headAct =
    state.kind === 'ok' ? (
      <button
        type="button"
        className="btn btn--primary"
        disabled={!canIssue}
        onClick={() => {
          setEditorError(null);
          setEditorErrorField(null);
          // F-03 (J3.8): a new series starts next month unless told otherwise.
          setEditing({ scheduleId: null, value: { ...EMPTY_EDITOR, anchorDate: nextFirstOfMonth(new Date()) } });
        }}
      >
        {t('recurring.new')}
      </button>
    ) : null;

  const noRows = filtered ? (
    <EmptyState
      filtered={{
        onClear: () => {
          setSearch('');
          list.view.clearAll();
        },
      }}
    />
  ) : (
    <EmptyState title={t('recurring.empty.title')} hint={t('recurring.empty.hint')} />
  );
  // Ended is a resolved state somebody chose, not a fault, so the row is dimmed (never an alarm colour); the glyph and
  // words already carry the status for a screen reader.
  const rowClassName = (schedule: ScheduleDto) => (schedule.status === 'ended' ? 'recurring-row--ended' : undefined);
  const expand = {
    render: () => detailPanel,
    label: (schedule: ScheduleDto) => displayName(schedule),
    openKey: detail !== null && detailSchedule !== null ? detail.scheduleId : null,
    onOpenChange: (key: string | null) => {
      // A form begun on one Serie never stands open in the next one.
      setSkipReason(null);
      setPauseUntil(null);
      if (key === null) closeDetail();
      else void openDetail(key);
    },
  };

  /** The open Serie, below its own row (the shared DataTable expand, as on Bank and Aufträge). */
  const detailPanel =
    detail !== null && detailSchedule !== null ? (
      <section className="recurring__detail" aria-label={displayName(detailSchedule)}>
        {ownName(detailSchedule) !== null ? <p className="recurring__open">{ownName(detailSchedule)}</p> : null}
        {acts(detailSchedule)}
        {detailSchedule.pendingChange != null ? (
          <p className="recurring__hint">{t('recurring.pendingChange', { date: formatDate(detailSchedule.pendingChange.effectiveFrom) })}</p>
        ) : null}
        {detail.contract?.lastNoticeDay != null && detail.contract.termEnd !== null ? (
          <p className="recurring__hint">
            {t('recurring.contract.lastNoticeDay', { date: formatDate(detail.contract.lastNoticeDay), end: formatDate(detail.contract.termEnd) })}
          </p>
        ) : null}
        {(detailSchedule.endReason ?? null) !== null ? (
          <p className="recurring__hint">
            {t('recurring.contract.endReason', {
              reason: ['price', 'service_missing', 'provider_switched', 'not_needed', 'job_done', 'other'].includes(detailSchedule.endReason as string)
                ? t(`recurring.contract.reason.${detailSchedule.endReason as string}`)
                : (detailSchedule.endReason as string),
            })}
          </p>
        ) : null}
        {/* D234 W4 (US-A12.18): the day a paused Serie resumes by itself, and "Pausieren bis" on an active one. */}
        {detailSchedule.status === 'paused' && (detailSchedule.resumeOn ?? null) !== null ? (
          <p className="recurring__hint">{t('recurring.pauseUntil.resumesOn', { date: formatDate(detailSchedule.resumeOn as string) })}</p>
        ) : null}
        {detailSchedule.status === 'active' && pauseUntil !== null ? (
            <div className="recurring__skip">
              <Field label={t('recurring.pauseUntil.day')} id="recurring-pause-until">
                <DateField draft id="recurring-pause-until" value={pauseUntil || null} onChange={(iso) => setPauseUntil(iso ?? '')} />
              </Field>
              <button
                type="button"
                className="btn btn--primary btn--sm"
                disabled={busy || pauseUntil === ''}
                onClick={() => void pauseTill(detailSchedule, pauseUntil)}
              >
                {t('recurring.action.pause')}
              </button>
              <button type="button" className="btn btn--secondary btn--sm" onClick={() => setPauseUntil(null)}>
                {t('recurring.form.cancel')}
              </button>
            </div>
        ) : null}
        {/* D234 W4 (US-A12.22): the waiting index adjustment, confirmed here; it never applies by itself. */}
        {detailSchedule.indexProposal != null ? (
          <section className="recurring__preview" aria-label={t('recurring.change.indexDue')}>
            <h4 className="recurring__subhead">{t('recurring.change.indexDue')}</h4>
            {(detailSchedule.indexProposal.lines ?? []).length > 0 ? (
              <ul className="recurring__previewLines">
                {(detailSchedule.indexProposal.lines ?? []).map((line, i) => (
                  // eslint-disable-next-line react/no-array-index-key
                  <li key={i} className="recurring__previewLine">
                    <span>{line.description ?? ''}</span>
                    <span className="num">
                      {formatMoney(line.from, detailSchedule.currency ?? 'CHF')} → {formatMoney(line.to, detailSchedule.currency ?? 'CHF')}
                    </span>
                  </li>
                ))}
              </ul>
            ) : null}
            {detailSchedule.indexProposal.kind === 'lik' ? (
              <div className="recurring__skip">
                <Field label={t('recurring.change.likFrom')} id="recurring-lik-from">
                  <input className="field" id="recurring-lik-from" inputMode="decimal" value={likFrom} onChange={(e) => setLikFrom(e.currentTarget.value)} />
                </Field>
                <Field label={t('recurring.change.likTo')} id="recurring-lik-to">
                  <input className="field" id="recurring-lik-to" inputMode="decimal" value={likTo} onChange={(e) => setLikTo(e.currentTarget.value)} />
                </Field>
              </div>
            ) : null}
            <button
              type="button"
              className="btn btn--primary btn--sm"
              disabled={!canIssue || busy || (detailSchedule.indexProposal.kind === 'lik' && (likFrom.trim() === '' || likTo.trim() === ''))}
              onClick={() => void confirmIndex(detailSchedule)}
            >
              {t('recurring.change.indexConfirm')}
            </button>
          </section>
        ) : null}
        {detailSchedule.status !== 'ended' && skipReason !== null ? (
            <div className="recurring__skip" role="group" aria-label={t('recurring.skip.open', { date: formatDate(detailSchedule.nextRunDate) })}>
              <Field label={t('recurring.skip.reason')} id="recurring-skip-reason">
                <input className="field" id="recurring-skip-reason" value={skipReason} onChange={(e) => setSkipReason(e.currentTarget.value)} />
              </Field>
              <button
                type="button"
                className="btn btn--primary btn--sm"
                disabled={busy || skipReason.trim() === ''}
                onClick={() => void skipNext(detailSchedule, skipReason.trim())}
              >
                {t('recurring.skip.confirm')}
              </button>
              <button type="button" className="btn btn--secondary btn--sm" onClick={() => setSkipReason(null)}>
                {t('recurring.form.cancel')}
              </button>
            </div>
        ) : null}
        {detail.preview != null ? (
          <dl className="recurring__next" aria-label={t('recurring.preview.title')} role="group">
            <div className="recurring__nextHead">
              <dt>{t(detailSchedule.status === 'paused' ? 'recurring.preview.nextPaused' : 'recurring.preview.next', { date: formatDate((detail.upcoming ?? []).find((run) => run.periodKey === detail.preview?.periodKey)?.dueOn ?? detail.preview.periodKey) })}</dt>
              <dd>{t('recurring.preview.amount')}</dd>
            </div>
            {detail.preview.lines.map((line, i) => (
              // eslint-disable-next-line react/no-array-index-key
              <div key={i}>
                <dt>
                  {line.description ?? ''}
                  {line.quantityMilli !== 1000 ? (
                    <span className="recurring__reason">
                      {' '}
                      {line.quantityMilli / 1000} × {amountOnly(line.unitPriceMinor)}
                    </span>
                  ) : null}
                </dt>
                <dd className="t-money">{amountOnly(line.netMinor)}</dd>
              </div>
            ))}
            {detail.preview.taxMinor !== 0 ? (
              <div className="recurring__nextVat">
                <dt>{t('recurring.preview.vat')}</dt>
                <dd className="t-money">{amountOnly(detail.preview.taxMinor)}</dd>
              </div>
            ) : null}
            <div className="recurring__nextTotal">
              <dt>
                {detail.preview.dueDate === null
                  ? t('recurring.preview.total')
                  : t('recurring.preview.totalDue', { date: formatDate(detail.preview.dueDate) })}
              </dt>
              <dd className="t-money">{formatMoney(detail.preview.totalMinor, detail.preview.currency)}</dd>
            </div>
          </dl>
        ) : (detail.previewRefusal ?? null) !== null && detailSchedule.status !== 'ended' ? (
          <section className="recurring__preview" aria-label={t('recurring.preview.title')}>
            <p className="recurring__fieldError" role="alert">
              {detail.previewRefusal}
            </p>
          </section>
        ) : null}
        <DatesAfter runs={(detail.upcoming ?? []).filter((run) => run.periodKey !== detail.preview?.periodKey && !isMade(run)).slice(0, DATES_AFTER)} />
        {detail.runs.length === 0 ? null : (
          <section className="recurring__preview" aria-label={t('recurring.history.title')}>
            <h3 className="recurring__subhead">{t('recurring.history.title')}</h3>
            <HistoryTable key={detail.scheduleId} scheduleId={detail.scheduleId} runs={detail.runs} reason={reason} />
            {/* Spec §4b, said where the operator acts: a waiting draft may be issued by hand
                or discarded, and either way the Serie carries on by itself. */}
            {detail.runs.some((run) => run.outcome === 'skipped_locked') ? (
              <p className="recurring__hint">{t('recurring.history.skippedHint')}</p>
            ) : null}
          </section>
        )}
        {(detail.fieldDefs ?? []).length > 0 ? (
          <section className="recurring__preview" aria-label={t('recurring.fields.title')}>
            <h4 className="recurring__subhead">{t('recurring.fields.title')}</h4>
            {(detail.fieldDefs ?? []).map((def) => (
              <CustomFieldRow
                key={def.key}
                def={def}
                locale={locale}
                currency={detailSchedule.currency ?? 'CHF'}
                disabled={!canIssue || busy}
                value={def.key in fieldEdits ? fieldEdits[def.key] : (detail.fieldValues ?? {})[def.key] ?? null}
                onChange={(v) => setTypedFields((prev) => ({ of: detail.scheduleId, values: { ...(prev?.of === detail.scheduleId ? prev.values : {}), [def.key]: v } }))}
              />
            ))}
            <button
              type="button"
              className="btn btn--primary btn--sm"
              disabled={!canIssue || busy || Object.keys(fieldEdits).length === 0}
              onClick={() => void saveFields(detailSchedule.id)}
            >
              {t('recurring.form.save')}
            </button>
          </section>
        ) : null}
        {(detail.changes ?? []).length > 0 ? (
          <DataTable
            columns={[
              { key: 'at', header: t('recurring.changes.at'), render: (c: ChangeDto) => formatDate(bookDayOf(c.at)) },
              { key: 'actor', header: t('recurring.changes.actor'), render: (c: ChangeDto) => seatName(c.actor, detail.members ?? [], t).label },
              { key: 'what', name: true, header: t('recurring.changes.what'), render: (c: ChangeDto) => t(`audit.action.${c.action}`) },
            ]}
            rows={[...(detail.changes ?? [])].reverse()}
            rowKey={(c) => `${c.at}:${c.action}`}
            caption={t('recurring.changes.title')}
          />
        ) : null}
      </section>
    ) : null;

  return (
    <section className="recurring" ref={root}>
      {embedded ? (
        <>
          {headSlots?.tools != null ? createPortal(headTools, headSlots.tools) : null}
          {headSlots?.act != null ? createPortal(headAct, headSlots.act) : null}
        </>
      ) : (
      <SurfaceHeader
          title={t('recurring.title')}
          count={state.kind === 'ok' ? shown.length : undefined}
          actions={
            headTools === null ? undefined : (
              <>
                {headTools}
                <TableGear />
                {headAct}
              </>
            )
          }
          help={
            <>
              <SurfaceHelp surface="Recurring" />
              <PageExplain of="recurring" />
            </>
          }
        />
      )}

      {!canIssue ? <p className="lock-note">{t('recurring.needsPermission')}</p> : null}

      {feedback !== null ? (
        <p
          className={`recurring__feedback recurring__feedback--${feedback.tone}`}
          role={feedback.tone === 'error' ? 'alert' : 'status'}
        >
          {feedback.text}
        </p>
      ) : null}

      {state.kind === 'loading' ? (
        <div className="recurring__skeletons">
          <Skeleton />
          <Skeleton />
          <Skeleton />
        </div>
      ) : state.kind === 'error' ? (
        <ErrorBanner context="read" error={state.error} onRetry={() => void load()} />
      ) : (
        <div className="recurring__panel">
          {dueUntil !== null ? (
            <section className="recurring__due" aria-label={t('recurring.due.open')}>
              <Field label={t('recurring.due.until')} id="recurring-due-until">
                <DateField
                  draft
                  id="recurring-due-until"
                  value={dueUntil || null}
                  onChange={(iso) => {
                    setDueUntil(iso ?? '');
                    setDueRows(null);
                    setDueConfirm(null);
                  }}
                />
              </Field>
              <button type="button" className="btn btn--secondary btn--sm" disabled={busy || dueUntil === ''} onClick={() => void runUntil(false)}>
                {t('recurring.due.show')}
              </button>
              {dueRows !== null ? (
                dueRows.length === 0 ? (
                  <p className="recurring__historyEmpty">{t('recurring.due.none')}</p>
                ) : (
                  <>
                    <DueTable
                      rows={dueRows}
                      nameOf={(row) => {
                        const of = state.schedules.find((x) => x.id === row.scheduleId);
                        return of !== undefined ? displayName(of) : '';
                      }}
                      currencyOf={(row) => state.schedules.find((x) => x.id === row.scheduleId)?.currency ?? state.baseCurrency}
                    />
                    {dueConfirm !== null ? (
                      <p className="recurring__hint" role="status">
                        {t('recurring.due.confirm', { n: String(dueConfirm) })}
                      </p>
                    ) : null}
                    <button
                      type="button"
                      className="btn btn--primary btn--sm"
                      disabled={busy || !dueRows.some((r) => r.outcome === 'due')}
                      onClick={() => void runUntil(true, dueConfirm !== null)}
                    >
                      {dueConfirm !== null ? t('recurring.due.makeAnyway') : t('recurring.due.make')}
                    </button>
                  </>
                )
              ) : null}
            </section>
          ) : null}

          <Modal
            open={resumeAsk !== null}
            title={t('recurring.resume.title')}
            closeLabel={t('recurring.history.close')}
            onClose={() => {
              setResumeAsk(null);
              setResumeReason('');
            }}
            footer={
              <>
                <button
                  type="button"
                  className="btn btn--secondary"
                  disabled={busy || (resumeAsk?.reasonNeeded === true && resumeReason.trim() === '')}
                  onClick={() =>
                    resumeAsk !== null &&
                    void control('resume_recurring_schedule', resumeAsk.scheduleId, { missed: 'skip', ...(resumeReason.trim() !== '' ? { reason: resumeReason.trim() } : {}) })
                  }
                >
                  {t('recurring.resume.skip')}
                </button>
                <button
                  type="button"
                  className="btn btn--primary"
                  disabled={busy || (resumeAsk?.reasonNeeded === true && resumeReason.trim() === '')}
                  onClick={() =>
                    resumeAsk !== null &&
                    void control('resume_recurring_schedule', resumeAsk.scheduleId, { missed: 'bill', ...(resumeReason.trim() !== '' ? { reason: resumeReason.trim() } : {}) })
                  }
                >
                  {t('recurring.resume.bill')}
                </button>
              </>
            }
          >
            <p>{t('recurring.resume.body')}</p>
            {resumeAsk?.reasonNeeded === true ? (
              <Field label={t('recurring.resume.reason')} id="recurring-resume-reason">
                <input
                  className="field"
                  id="recurring-resume-reason"
                  value={resumeReason}
                  onChange={(e) => setResumeReason(e.currentTarget.value)}
                />
              </Field>
            ) : null}
          </Modal>

          <Modal
            open={endAsk !== null}
            title={t('recurring.contract.endTitle')}
            closeLabel={t('recurring.history.close')}
            onClose={() => setEndAsk(null)}
            footer={
              <>
                <button type="button" className="btn btn--secondary" onClick={() => setEndAsk(null)}>
                  {t('recurring.form.cancel')}
                </button>
                <button
                  type="button"
                  className="btn btn--danger"
                  disabled={busy}
                  onClick={() =>
                    endAsk !== null &&
                    void control('end_recurring_schedule', endAsk.scheduleId, {
                      ...(endReason.trim() !== '' ? { reason: endReason.trim() } : {}),
                      ...(endAsk.termEnd !== null ? { confirm: true } : {}),
                    })
                  }
                >
                  {endAsk?.termEnd != null ? t('recurring.contract.endAnyway') : t('recurring.action.end')}
                </button>
              </>
            }
          >
            {endAsk?.termEnd != null ? <p role="status">{t('recurring.contract.endBeforeTerm', { date: formatDate(endAsk.termEnd) })}</p> : null}
            <Field label={t('recurring.contract.endReasonLabel')} id="recurring-end-reason">
              <Select
                id="recurring-end-reason"
                value={endReason}
                onChange={setEndReason}
                options={[
                  { value: '', label: '' },
                  ...(['price', 'service_missing', 'provider_switched', 'not_needed', 'job_done', 'other'] as const).map((code) => ({
                    value: code,
                    label: t(`recurring.contract.reason.${code}`),
                  })),
                ]}
                ariaLabel={t('recurring.contract.endReasonLabel')}
              />
            </Field>
          </Modal>

          <DetailDrawer
            open={editing !== null}
            onClose={() => setEditing(null)}
            title={editing?.scheduleId === null ? t('recurring.new') : t('recurring.action.edit')}
            {...(editing?.scheduleId === null ? { kept } : {})}
            closeLabel={t('recurring.history.close')}
          >
            {editing !== null ? (
              <RecurringEditor
                contacts={state.contacts}
                taxCodes={state.taxCodes}
                items={state.items}
                currencies={state.currencies}
                baseCurrency={state.baseCurrency}
                initial={editing.value}
                busy={busy}
                errorCode={editorError}
                errorField={editorErrorField}
                editing={editing.scheduleId !== null}
                showChange={showChange}
                showContract={showContract}
                showPrebill={prebillOn}
                mailConnected={state.mailConnected}
                sendHeldFor={editing.sendHeldFor}
                dueFrom={editing.dueFrom}
                {...(editing.scheduleId === null ? { kept } : {})}
                onSave={(value) => void saveEditor(value)}
                onCancel={() => setEditing(null)}
              />
            ) : null}
          </DetailDrawer>

          {bulkOn && pick.rows.length > 0 ? (
            <div className="recurring__bulk" role="toolbar" aria-label={t('recurring.bulk.bar')}>
              <span>{t('recurring.bulk.count', { n: String(pick.rows.length) })}</span>
              <button type="button" className="btn btn--secondary btn--sm" disabled={!canIssue || busy} onClick={() => void bulk('pause')}>
                {t('recurring.action.pause')}
              </button>
              <button type="button" className="btn btn--secondary btn--sm" disabled={!canIssue || busy} onClick={() => void bulk('resume')}>
                {t('recurring.action.resume')}
              </button>
              <button type="button" className="btn btn--secondary btn--sm" disabled={!canIssue || busy} onClick={() => void bulk('run')}>
                {t('recurring.bulk.run')}
              </button>
              <button type="button" className="btn btn--danger btn--sm" disabled={!canIssue || busy} onClick={() => void bulk('end')}>
                {t('recurring.action.end')}
              </button>
              <button type="button" className="btn btn--ghost btn--sm" onClick={pick.clear}>
                {t('recurring.form.cancel')}
              </button>
            </div>
          ) : null}
          {bulkResults !== null ? (
            <ul className="recurring__bulkResults" role="status" aria-label={t('recurring.bulk.results')}>
              {bulkResults.map((r, i) => (
                // eslint-disable-next-line react/no-array-index-key
                <li key={i} className={r.ok ? undefined : 'recurring__fieldError'}>
                  {r.name}: {r.text}
                </li>
              ))}
            </ul>
          ) : null}

          {phone ? (
            // The phone form of the same list: two columns, and it sorts and filters through the button in the page head.
            <DataTable
              columns={phoneColumns}
              rows={list.rows}
              rowKey={scheduleKey}
              tableId="recurring"
              selection={bulkOn ? pick.selection : undefined}
              caption={t('recurring.title')}
              expand={expand}
              rowClassName={rowClassName}
              emptyState={noRows}
            />
          ) : (
            <DataTable
              list={list}
              pick={bulkOn ? pick : undefined}
              caption={t('recurring.title')}
              expand={expand}
              rowClassName={rowClassName}
              emptyState={noRows}
              noMatch={filtered ? noRows : undefined}
            />
          )}
        </div>
      )}
      {deleteAsk !== null ? (
        <ConfirmDialog
          message={t('recurring.deleteAsk', { name: displayName(deleteAsk) })}
          confirmLabel={t('recurring.action.delete')}
          cancelLabel={t('recurring.form.cancel')}
          onConfirm={() => {
            setDeleteAsk(null);
            void copyOrDelete('delete_recurring_schedule', deleteAsk.id);
          }}
          onCancel={() => setDeleteAsk(null)}
        />
      ) : null}
    </section>
  );
}

export default Recurring;
