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
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { bookDayOf } from '../../lib/bookDay';
import { useWorkspaceId } from '../../app/workspace';
import { useCapabilities, CAP } from '../../lib/capabilities';
import { useT, useI18n, formatDate, formatMoney } from '../../i18n';
import { CustomFieldRow, type FieldDefDto } from '../Customization/CustomFieldRow';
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
import { FilterBar, type FilterFacet } from '../../components/FilterBar';
import { DetailDrawer } from '../../components/DetailDrawer';
import type { OverflowMenuItem } from '../../components/OverflowMenu';
import { DataTable, type DataTableColumn } from '../../components/DataTable';
import { SavedViewPicker, type SavedViewDto } from '../Customization/SavedViewPicker';
import { Modal } from '../../components/Modal';
import { Field } from '../../components/Field';
import { Select } from '../../components/Select';
import { usePref } from '../../lib/prefs';
import { csvText, downloadCsv } from '../../lib/csv';
import {
  RecurringEditor,
  EMPTY_EDITOR,
  nextFirstOfMonth,
  parsePriceMinor,
  parsePercentBp,
  parseQuantityMilli,
  type ContactOption,
  type EditorLine,
  type EditorValue,
} from './RecurringEditor';
import type { VatCode } from '../Vat/types';
import type { PickerItem } from '../Documents/ItemPicker';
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
  outcome: 'due' | 'skipped' | 'refused' | 'paused_unpaid';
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
    const quantity = line.quantityMilli ?? 1000;
    return sum + Math.round((line.unitPriceMinor * quantity) / 1000);
  }, 0);
}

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
  /** Inside the page: no header of its own, its actions as a toolbar over the list. */
  embedded?: boolean;
  /** The page's «Offen» line: only the Serien whose last run failed or waits behind a lock. */
  openOnly?: boolean;
  /** US-A12.33: the columns shown besides the name (`recurring.columns`); undefined shows all. */
  visibleColumns?: readonly string[];
}

/** A Serie that needs the person: its last run failed or waits behind a locked period (the page's «Offen»). */
export function isOpenSchedule(schedule: Pick<ScheduleDto, 'status' | 'lastOutcome'>): boolean {
  return schedule.status !== 'ended' && (schedule.lastOutcome === 'failed' || schedule.lastOutcome === 'skipped_locked');
}

export function Recurring({ embedded = false, openOnly = false, visibleColumns }: RecurringProps = {}) {
  const t = useT();
  const { locale } = useI18n();
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<string | null>(null);
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const caps = useCapabilities();

  const [state, setState] = useState<LoadState>({ kind: 'loading' });
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [busy, setBusy] = useState(false);
  const [savedViewId, setSavedViewId] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ scheduleId: string | null; value: EditorValue } | null>(null);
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
    /** D234 W4 (US-A12.24): the term running today and the last day to give notice. */
    contract?: { termEnd: string | null; lastNoticeDay: string | null } | null;
    /** D234 W4 (US-A12.15): the workspace's own fields on a Serie and this Serie's values. */
    fieldDefs?: readonly FieldDefDto[];
    fieldValues?: Readonly<Record<string, unknown>>;
  } | null>(null);
  const [fieldEdits, setFieldEdits] = useState<Record<string, unknown>>({});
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
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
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
    const schedules = (schedulesRes.body as unknown as { schedules: readonly ScheduleDto[] }).schedules;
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
    setState({ kind: 'ok', schedules, views, contacts, taxCodes, items, currencies: [...kept].sort(), baseCurrency });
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
    async (scheduleId: string) => {
      const response = await client.call('get_recurring_schedule', { workspaceId, scheduleId });
      if (isErr(response.body)) {
        setFeedback({ tone: 'error', text: refusal(response.body) });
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
      const [defsRes, valuesRes] = await Promise.all([
        client.call('list_field_defs', { workspaceId, entityKind: 'recurring_schedule' }),
        client.call('list_field_values', { workspaceId, entityKind: 'recurring_schedule', entityId: scheduleId }),
      ]);
      const fieldDefs = defsRes === undefined || isErr(defsRes.body) ? [] : (((defsRes.body as { fieldDefs?: FieldDefDto[] }).fieldDefs ?? []) as FieldDefDto[]);
      const fieldValues: Record<string, unknown> = {};
      if (valuesRes !== undefined && !isErr(valuesRes.body)) {
        for (const v of ((valuesRes.body as { values?: { key: string; value: unknown }[] }).values ?? [])) fieldValues[v.key] = v.value;
      }
      setFieldEdits({});
      setDetail({
        scheduleId,
        runs: body.runs,
        upcoming: body.upcoming ?? [],
        changes: body.history ?? [],
        contract: body.contract ?? null,
        fieldDefs,
        fieldValues,
        preview: isErr(preview.body) ? null : (preview.body as unknown as PreviewDto),
        previewRefusal: isErr(preview.body) ? refusal(preview.body) : null,
      });
    },
    [client, workspaceId, refusal],
  );

  async function saveEditor(value: EditorValue) {
    setBusy(true);
    setEditorError(null);
    setFeedback(null);
    // F-03 (J3.8): a position left without a description carries the series name.
    const fallbackDescription = value.name.trim();
    const toLines = (list: readonly EditorLine[]) => list
      .filter((line) => line.unitPrice.trim() !== '' || line.description.trim() !== '' || line.fill === true)
      .map((line) => {
        const quantity = parseQuantityMilli(line.quantity) !== null ? { quantityMilli: parseQuantityMilli(line.quantity) } : {};
        const unit = (line.unit ?? '').trim() !== '' ? { unit: (line.unit ?? '').trim() } : {};
        const item = line.itemId !== undefined && line.itemId !== '' ? { itemId: line.itemId } : {};
        // D234 W3 (US-A12.12): a just-picked line is filled by the engine, once (Artikel's one filler): the item,
        // the quantity, the code shown, and a text or unit only when typed over the item's.
        if (line.fill === true && line.itemId !== undefined && line.itemId !== '') {
          return { ...item, ...quantity, ...unit, fillFromItem: true, ...(line.taxCode !== '' ? { taxCode: line.taxCode } : {}) } as Record<string, unknown> & { unitPriceMinor?: number };
        }
        return {
          ...item,
          ...(line.description.trim() !== ''
            ? { description: line.description.trim() }
            : fallbackDescription !== ''
              ? { description: fallbackDescription }
              : {}),
          ...quantity,
          ...unit,
          unitPriceMinor: parsePriceMinor(line.unitPrice) ?? -1,
          ...(line.taxCode !== '' ? { taxCode: line.taxCode } : {}),
        } as Record<string, unknown> & { unitPriceMinor?: number };
      });
    const lines = toLines(value.lines);
    // D234 W4 (US-A12.10): the one-off lines, when the group "Änderung" is shown (an empty list clears them).
    const initialValue = editing?.value;
    const oneOffChanged = JSON.stringify(value.nextOnly ?? []) !== JSON.stringify(initialValue?.nextOnly ?? []);
    const oneOff = showChange && editing?.scheduleId != null && oneOffChanged ? toLines(value.nextOnly ?? []) : null;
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
    const shared = {
      ...(value.name.trim() !== '' ? { name: value.name.trim() } : {}),
      ...(value.contactId !== '' ? { contactId: value.contactId } : {}),
      lines,
      interval: value.interval,
      ...(value.interval === 'custom' ? { customDays: Number(value.customDays) } : {}),
      anchorDate: value.anchorDate,
      ...(value.endDate !== '' ? { endDate: value.endDate } : {}),
      ...(value.maxOccurrences !== '' ? { maxOccurrences: Number(value.maxOccurrences) } : {}),
      ...(value.dueDays !== '' ? { dueDays: Number(value.dueDays) } : {}),
      autoIssue: value.autoIssue,
      ...(value.notes.trim() !== '' ? { notes: value.notes.trim() } : {}),
      ...(value.billingTiming !== '' ? { billingTiming: value.billingTiming } : {}),
      ...(value.interval !== 'custom' && value.intervalCount.trim() !== '' ? { intervalCount: Number(value.intervalCount) } : {}),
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
    // D234 W4 (US-A12.24): the contract terms, from the group "Vertrag"; on an edit a cleared field clears it.
    if (showContract) {
      const isEdit = editing?.scheduleId != null;
      const num = (raw: string | undefined) => ((raw ?? '').trim() === '' ? null : Number((raw ?? '').trim()));
      const day = (raw: string | undefined) => ((raw ?? '').trim() === '' ? null : (raw ?? '').trim());
      const terms: Record<string, unknown> = { noticeDays: num(value.noticeDays), minimumTermEnd: day(value.minimumTermEnd), renewalMonths: num(value.renewalMonths) };
      for (const [k, v] of Object.entries(terms)) {
        if (v !== null || isEdit) (shared as Record<string, unknown>)[k] = v;
      }
    }
    // D234 W5 (US-A12.38): periods billed ahead, only while the setting shows the field; '' on an edit resets to 1.
    if (prebillOn) {
      const raw = (value.prebillPeriods ?? '').trim();
      if (raw !== '') (shared as Record<string, unknown>).prebillPeriods = Number(raw);
      else if (editing?.scheduleId != null) (shared as Record<string, unknown>).prebillPeriods = null;
    }
    // D234 W4 (US-A12.21): an introductory price: the edited lines bill N periods, the stored ones after them.
    const introPeriods = showChange && editing?.scheduleId != null && (value.introPeriods ?? '').trim() !== '' ? Number((value.introPeriods ?? '').trim()) : null;
    // US-A12.21: a change from a day carries only the positions and terms; the tick applies it on that day.
    const dated =
      value.effectiveFrom !== ''
        ? {
            patch: {
              lines,
              ...(value.dueDays !== '' ? { dueDays: Number(value.dueDays) } : {}),
              ...(value.notes.trim() !== '' ? { notes: value.notes.trim() } : {}),
              ...(value.name.trim() !== '' ? { name: value.name.trim() } : {}),
              autoIssue: value.autoIssue,
            },
            effectiveFrom: value.effectiveFrom,
          }
        : null;
    const response =
      editing?.scheduleId != null
        ? await client.call('update_recurring_schedule', {
            workspaceId,
            scheduleId: editing.scheduleId,
            ...(introPeriods !== null
              ? { patch: Object.fromEntries(Object.entries(shared).filter(([k]) => k !== 'lines')), introductory: { periods: introPeriods, lines } }
              : (dated ?? { patch: shared })),
            ...(oneOff !== null ? { nextOnly: oneOff } : {}),
          })
        : await client.call('create_recurring_schedule', {
            workspaceId,
            ...shared,
            idempotencyKey: newIdempotencyKey(),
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
      }
      return;
    }
    setEditing(null);
    setFeedback({ tone: 'success', text: t('recurring.saved') });
    await load();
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
    if (action === 'delete_recurring_schedule' && detail?.scheduleId === scheduleId) setDetail(null);
    await load();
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
    await load();
    if (detail?.scheduleId === scheduleId) await openDetail(scheduleId);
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
    await load();
    if (detail !== null) await openDetail(detail.scheduleId);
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
    await load();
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
    await openDetail(scheduleId);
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
    const response = await client.call('update_recurring_schedule', {
      workspaceId,
      scheduleId: schedule.id,
      patch: {},
      confirmIndex: lik ? { likFrom: from, likTo: to } : {},
    });
    setBusy(false);
    if (isErr(response.body)) {
      setFeedback({ tone: 'error', text: refusal(response.body) });
      return;
    }
    setLikFrom('');
    setLikTo('');
    setFeedback({ tone: 'success', text: t('recurring.change.indexConfirmed') });
    await load();
  }

  /**
   * D234 W4 (US-A12.34): one act on the selected Serien, through the per-item verbs one by one (no bulk verb): one
   * refusal never stops the others, and the result names each. A resume keeps its own catch-up and the workspace's
   * resume choice; "run" runs only the selected Serien's due periods (`run_due_recurring.scheduleIds`).
   */
  async function bulk(act: 'pause' | 'resume' | 'end' | 'run') {
    if (state.kind !== 'ok' || selected.size === 0) return;
    setBusy(true);
    setFeedback(null);
    const chosen = state.schedules.filter((x) => selected.has(x.id));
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
    setSelected(new Set());
    await load();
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
    await load();
  }

  function startEdit(schedule: ScheduleDto) {
    setEditorError(null);
    setEditing({
      scheduleId: schedule.id,
      value: {
        name: schedule.name ?? '',
        contactId: schedule.contactId,
        lines: schedule.lines.map((line) => ({
          description: line.description ?? '',
          quantity: String((line.quantityMilli ?? 1000) / 1000),
          unitPrice: (line.unitPriceMinor / 100).toFixed(2),
          taxCode: line.taxCode ?? '',
          // D234 W3 (US-A12.12): the item is kept across an edit, so its account still books.
          ...(typeof line.itemId === 'string' && line.itemId !== '' ? { itemId: line.itemId } : {}),
          ...(typeof line.unit === 'string' ? { unit: line.unit } : {}),
        })),
        currency: schedule.currency ?? '',
        interval: schedule.interval,
        customDays: String(schedule.customDays ?? 30),
        anchorDate: schedule.anchorDate,
        endDate: schedule.endDate ?? '',
        maxOccurrences: schedule.maxOccurrences === null ? '' : String(schedule.maxOccurrences),
        dueDays: schedule.dueDays === null ? '' : String(schedule.dueDays),
        autoIssue: schedule.autoIssue,
        notes: schedule.notes ?? '',
        billingTiming: schedule.billingTiming ?? 'advance',
        intervalCount: String(schedule.intervalCount ?? 1),
        effectiveFrom: '',
        // D234 W4: the group "Änderung" starts from what the Serie stores.
        nextOnly: (schedule.nextOnly ?? []).map((line) => ({
          description: line.description ?? '',
          quantity: String((line.quantityMilli ?? 1000) / 1000),
          unitPrice: (line.unitPriceMinor / 100).toFixed(2),
          taxCode: line.taxCode ?? '',
        })),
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
  const customerName = (schedule: ScheduleDto): string => schedule.contactName ?? t('recurring.customerGone');

  /** What the row is called: the given name, else the customer. Never blank, and never an id. */
  const displayName = (schedule: ScheduleDto): string => schedule.name ?? customerName(schedule);

  // The schedule LIST, on the shared DataTable (D118 B2): the frame overflow, the sticky header, the
  // density and the numeric right-alignment are the primitive's now. The name stays a real button so
  // the row's history is keyboard-reachable, and the row is NOT itself click-to-open, because its
  // controls column carries its own buttons that a row-level click would swallow.
  const columns: DataTableColumn<ScheduleDto>[] = [
    {
      key: 'name',
      header: t('recurring.col.name'),
      render: (schedule) => (
        <button
          type="button"
          className="recurring__nameLink"
          onClick={() => void openDetail(schedule.id)}
          aria-expanded={detail?.scheduleId === schedule.id}
        >
          {displayName(schedule)}
        </button>
      ),
    },
    { key: 'customer', header: t('recurring.col.customer'), render: (schedule) => customerName(schedule) },
    {
      key: 'interval',
      header: t('recurring.col.interval'),
      render: (schedule) =>
        `${t(`recurring.interval.${schedule.interval}`)}${
          schedule.interval === 'custom' && schedule.customDays !== null
            ? ` (${t('recurring.customDaysShort', { n: String(schedule.customDays) })})`
            : (schedule.intervalCount ?? 1) > 1
              ? ` (${t('recurring.everyN', { n: String(schedule.intervalCount) })})`
              : ''
        }${schedule.billingTiming === 'arrears' ? `, ${t('recurring.timing.arrears')}` : ''}`,
    },
    {
      key: 'amount',
      header: t('recurring.col.amount'),
      numeric: true,
      render: (schedule) => formatMoney(templateTotalMinor(schedule.lines), schedule.currency ?? 'CHF'),
    },
    {
      key: 'nextRun',
      header: t('recurring.col.nextRun'),
      render: (schedule) => (schedule.status === 'ended' ? '' : formatDate(schedule.nextRunDate)),
    },
    {
      key: 'status',
      header: t('recurring.col.status'),
      render: (schedule) => (
        <>
          <span aria-hidden="true">{STATUS_MARK[schedule.status]}</span>{' '}
          {t(`recurring.status.${schedule.status}`)}
          {schedule.autoIssue ? <span className="recurring__badge">{t('recurring.autoIssueBadge')}</span> : null}
          {/* C5: a schedule whose LAST run failed or waits behind a lock says so on the list, with the
              reason, instead of hiding the fact in the per-schedule history. Dimmed prose, not an alarm
              colour: the words carry the state. */}
          {schedule.status !== 'ended' &&
          (schedule.lastOutcome === 'failed' || schedule.lastOutcome === 'skipped_locked') ? (
            <span className="recurring__reason">
              {' '}
              {t(`recurring.outcome.${schedule.lastOutcome}`)}
              {schedule.lastError !== null ? `: ${reason(schedule.lastError)}` : ''}
            </span>
          ) : null}
        </>
      ),
    },
  ];

  // D187 Listen A: the verbs of a row sit behind its overflow, end last. Disabled (never absent) for an
  // actor without `issue`, with the reason stated once in prose under the title.
  const rowActions = (schedule: ScheduleDto): OverflowMenuItem[] =>
    schedule.status === 'ended'
      ? // US-A12.16: an ended Serie can still be copied; the copy starts fresh.
        [{ key: 'duplicate', label: t('recurring.action.duplicate'), disabled: !canIssue || busy, onSelect: () => void copyOrDelete('duplicate_recurring_schedule', schedule.id) }]
      : [
          { key: 'edit', label: t('recurring.action.edit'), disabled: !canIssue || busy, onSelect: () => startEdit(schedule) },
          schedule.status === 'active'
            ? {
                key: 'pause',
                label: t('recurring.action.pause'),
                disabled: !canIssue || busy,
                onSelect: () => void control('pause_recurring_schedule', schedule.id),
              }
            : {
                key: 'resume',
                label: t('recurring.action.resume'),
                disabled: !canIssue || busy,
                // US-A12.18: the resume asks what to do with the missed periods.
                onSelect: () =>
                  resumeMode === 'ask'
                    ? setResumeAsk({ scheduleId: schedule.id, reasonNeeded: false })
                    : void control('resume_recurring_schedule', schedule.id),
              },
          { key: 'duplicate', label: t('recurring.action.duplicate'), disabled: !canIssue || busy, onSelect: () => void copyOrDelete('duplicate_recurring_schedule', schedule.id) },
          // US-A12.16: only a Serie that never ran can be deleted; every other one is ended.
          ...(schedule.occurrencesDone === 0 && (schedule.lastOutcome ?? null) === null
            ? [{ key: 'delete', label: t('recurring.action.delete'), disabled: !canIssue || busy, danger: true, onSelect: () => void copyOrDelete('delete_recurring_schedule', schedule.id) }]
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

  // The per-schedule run history, on the same DataTable: period, outcome (glyph AND text) and the
  // link into the produced document (A10's screen takes over there).
  // D234 W3 (US-A12.27): the next twelve runs, each with its period in words and its net amount.
  const upcomingColumns: DataTableColumn<UpcomingDto>[] = [
    { key: 'due', header: t('recurring.upcoming.due'), render: (run) => formatDate(run.dueOn) },
    { key: 'period', header: t('recurring.col.period'), render: (run) => runPeriodLabel(run.periodKey, run.prebilledPeriods, formatDate, run.periodText) },
    {
      key: 'amount',
      header: t('recurring.col.amount'),
      numeric: true,
      render: (run) =>
        run.outcome === 'due'
          ? `${formatMoney(run.amountMinor ?? 0, detailSchedule?.currency ?? 'CHF')}${run.changeApplies === true ? ` · ${t('recurring.upcoming.change')}` : ''}`
          : t(`recurring.upcoming.${run.outcome}`),
    },
  ];

  const historyColumns: DataTableColumn<RunDto>[] = [
    { key: 'period', header: t('recurring.col.period'), render: (run) => formatDate(run.periodKey) },
    {
      key: 'outcome',
      header: t('recurring.col.outcome'),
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
      render: (run) =>
        run.documentId !== null ? (
          <Link className="link-inline" to={`/documents/${run.documentId}`}>{run.documentNumber ?? t('recurring.history.draft')}</Link>
        ) : (
          ''
        ),
    },
  ];

  if (workspaceId === null) {
    return <NoWorkspaceState body={t('recurring.noWorkspaceHint')} />;
  }

  const needle = search.trim().toLowerCase();
  const shown =
    state.kind !== 'ok'
      ? []
      : state.schedules.filter(
          (schedule) =>
            (statusFilter === null || schedule.status === statusFilter) &&
            (!openOnly || isOpenSchedule(schedule)) &&
            (needle === '' || `${displayName(schedule)} ${customerName(schedule)}`.toLowerCase().includes(needle)),
        );
  const facets: FilterFacet[] = [
    {
      key: 'status',
      label: t('recurring.col.status'),
      options: ['active', 'paused', 'ended'].map((status) => ({ value: status, label: t(`recurring.status.${status}`) })),
      value: statusFilter,
      onChange: setStatusFilter,
    },
  ];

  const headerActions =
          state.kind === 'ok' ? (
            <>
              <button
                type="button"
                className="btn btn--secondary"
                disabled={!canIssue || busy}
                onClick={() => void tickNow()}
              >
                {t('recurring.tick.now')}
              </button>
              <button
                type="button"
                className="btn btn--secondary"
                disabled={!canIssue || busy}
                aria-expanded={dueUntil !== null}
                onClick={() => {
                  setDueRows(null);
                  setDueConfirm(null);
                  setDueUntil(dueUntil === null ? '' : null);
                }}
              >
                {t('recurring.due.open')}
              </button>
              <IconButton
                icon="download"
                context={t('recurring.export')}
                onClick={() => downloadCsv('serien.csv', serienCsv(state.schedules))}
              />
              <button
                type="button"
                className="btn btn--primary"
                disabled={!canIssue}
                onClick={() => {
                  setEditorError(null);
                  // F-03 (J3.8): a new series starts next month unless told otherwise.
                  setEditing({ scheduleId: null, value: { ...EMPTY_EDITOR, anchorDate: nextFirstOfMonth(new Date()) } });
                }}
              >
                {t('recurring.new')}
              </button>
            </>
          ) : undefined;

  return (
    <section className="recurring">
      {embedded ? (
        <div className="recurring__toolbar">{headerActions}</div>
      ) : (
      <SurfaceHeader
          title={t('recurring.title')}
          count={state.kind === 'ok' ? shown.length : undefined}
          actions={headerActions}
          help={
            <>
              <SurfaceHelp surface="Recurring" />
              <IconButton icon="info" small context={t('recurring.lede')} />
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
        <ErrorBanner error={state.error} onRetry={() => void load()} />
      ) : (
        <div className="recurring__panel">
          <FilterBar
            searchValue={search}
            onSearchChange={setSearch}
            searchLabel={t('recurring.search')}
            searchPlaceholder={t('recurring.search')}
            facets={facets}
          >
            {state.views.length > 0 ? (
              <SavedViewPicker
                views={state.views}
                selected={savedViewId}
                label={t('recurring.savedView')}
                defaultOptionLabel={t('recurring.savedViewDefault')}
                personalGroupLabel={t('recurring.savedViewPersonal')}
                sharedGroupLabel={t('recurring.savedViewShared')}
                onSelect={setSavedViewId}
              />
            ) : null}
          </FilterBar>

          {dueUntil !== null ? (
            <section className="recurring__due" aria-label={t('recurring.due.open')}>
              <Field label={t('recurring.due.until')} id="recurring-due-until">
                <input
                  className="field"
                  id="recurring-due-until"
                  type="date"
                  value={dueUntil}
                  onChange={(e) => {
                    setDueUntil(e.currentTarget.value);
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
                    <DataTable
                      columns={[
                        {
                          key: 'name',
                          header: t('recurring.col.name'),
                          render: (row: DueRow) => {
                            const s = state.schedules.find((x) => x.id === row.scheduleId);
                            return s !== undefined ? displayName(s) : '';
                          },
                        },
                        { key: 'period', header: t('recurring.col.period'), render: (row: DueRow) => runPeriodLabel(row.periodKey, row.prebilledPeriods, formatDate) },
                        {
                          key: 'amount',
                          header: t('recurring.col.amount'),
                          numeric: true,
                          render: (row: DueRow) =>
                            row.outcome === 'due' ? formatMoney(row.amountMinor ?? 0, state.schedules.find((x) => x.id === row.scheduleId)?.currency ?? 'CHF') : t(`recurring.outcome.${row.outcome}`),
                        },
                      ]}
                      rows={[...dueRows]}
                      rowKey={(row) => `${row.scheduleId}:${row.periodKey}`}
                      caption={t('recurring.due.open')}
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
                onSave={(value) => void saveEditor(value)}
                onCancel={() => setEditing(null)}
              />
            ) : null}
          </DetailDrawer>

          {bulkOn && selected.size > 0 ? (
            <div className="recurring__bulk" role="toolbar" aria-label={t('recurring.bulk.bar')}>
              <span>{t('recurring.bulk.count', { n: String(selected.size) })}</span>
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
              <button type="button" className="btn btn--ghost btn--sm" onClick={() => setSelected(new Set())}>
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

          <DataTable
            columns={visibleColumns === undefined ? columns : columns.filter((c) => c.key === 'name' || visibleColumns.includes(c.key))}
            selection={
              bulkOn
                ? {
                    isSelected: (schedule) => selected.has(schedule.id),
                    onToggle: (schedule) =>
                      setSelected((prev) => {
                        const next = new Set(prev);
                        if (next.has(schedule.id)) next.delete(schedule.id);
                        else next.add(schedule.id);
                        return next;
                      }),
                    label: (schedule) => t('recurring.bulk.select', { name: displayName(schedule) }),
                    isDisabled: (schedule) => schedule.status === 'ended',
                    allLabel: t('recurring.bulk.selectAll'),
                    onToggleAll: (next) => setSelected(next ? new Set(shown.filter((x) => x.status !== 'ended').map((x) => x.id)) : new Set()),
                  }
                : undefined
            }
            rows={shown}
            rowKey={(schedule) => schedule.id}
            caption={t('recurring.title')}
            rowActions={rowActions}
            rowActionsLabel={(schedule) => t('recurring.rowActions', { name: displayName(schedule) })}
            // Ended is a resolved state somebody chose, not a fault, so the row is dimmed (never an
            // alarm colour); the glyph and words already carry the status for a screen reader.
            rowClassName={(schedule) => (schedule.status === 'ended' ? 'recurring-row--ended' : undefined)}
            emptyState={<EmptyState title={t('recurring.empty.title')} hint={t('recurring.empty.hint')} />}
          />

          {detail !== null && detailSchedule !== null ? (
            <section className="recurring__detail" aria-label={t('recurring.history.title')}>
              <h2>
                {t('recurring.history.title')}: {displayName(detailSchedule)}
              </h2>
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
              {detailSchedule.status === 'active' ? (
                pauseUntil === null ? (
                  <button type="button" className="btn btn--secondary btn--sm" disabled={!canIssue || busy} onClick={() => setPauseUntil('')}>
                    {t('recurring.pauseUntil.open')}
                  </button>
                ) : (
                  <div className="recurring__skip">
                    <Field label={t('recurring.pauseUntil.day')} id="recurring-pause-until">
                      <input className="field" id="recurring-pause-until" type="date" value={pauseUntil} onChange={(e) => setPauseUntil(e.currentTarget.value)} />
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
                )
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
              {/* US-A12.19: skip the next period without pausing, with a reason. */}
              {detailSchedule.status !== 'ended' ? (
                skipReason === null ? (
                  <button type="button" className="btn btn--secondary btn--sm" disabled={!canIssue || busy} onClick={() => setSkipReason('')}>
                    {t('recurring.skip.open', { date: formatDate(detailSchedule.nextRunDate) })}
                  </button>
                ) : (
                  <div className="recurring__skip">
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
                )
              ) : null}
              {detail.preview != null || (detail.previewRefusal ?? null) !== null ? (
                <section className="recurring__preview" aria-label={t('recurring.preview.title')}>
                  <h4 className="recurring__subhead">{t('recurring.preview.title')}</h4>
                  {detail.preview != null ? (
                    <>
                      <ul className="recurring__previewLines">
                        {detail.preview.lines.map((line, i) => (
                          // eslint-disable-next-line react/no-array-index-key
                          <li key={i} className="recurring__previewLine">
                            <span>{line.description ?? ''}</span>
                            <span className="num">{formatMoney(line.netMinor, detail.preview?.currency ?? 'CHF')}</span>
                          </li>
                        ))}
                      </ul>
                      <p className="recurring__previewTotal">
                        <span>{t('recurring.preview.vat')}</span> <span className="num">{formatMoney(detail.preview.taxMinor, detail.preview.currency)}</span>{' '}
                        <span>{t('recurring.preview.total')}</span> <b className="num">{formatMoney(detail.preview.totalMinor, detail.preview.currency)}</b>
                        {detail.preview.dueDate !== null ? <> · {t('recurring.preview.due', { date: formatDate(detail.preview.dueDate) })}</> : null}
                      </p>
                    </>
                  ) : (
                    <p className="recurring__fieldError" role="alert">
                      {detail.previewRefusal}
                    </p>
                  )}
                </section>
              ) : null}
              {(detail.upcoming ?? []).length > 0 ? (
                <DataTable
                  columns={upcomingColumns}
                  rows={[...(detail.upcoming ?? [])]}
                  rowKey={(run) => run.periodKey}
                  caption={t('recurring.upcoming.title')}
                />
              ) : null}
              {detail.runs.length === 0 ? (
                <p className="recurring__historyEmpty">{t('recurring.history.empty')}</p>
              ) : (
                <>
                  <DataTable
                    columns={historyColumns}
                    rows={[...detail.runs]}
                    rowKey={(run) => run.id}
                    caption={t('recurring.history.title')}
                  />
                  {/* Spec §4b, said where the operator acts: a waiting draft may be issued by hand
                      or discarded, and either way the Serie carries on by itself. */}
                  {detail.runs.some((run) => run.outcome === 'skipped_locked') ? (
                    <p className="recurring__hint">{t('recurring.history.skippedHint')}</p>
                  ) : null}
                </>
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
                      onChange={(v) => setFieldEdits((prev) => ({ ...prev, [def.key]: v }))}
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
                    { key: 'actor', header: t('recurring.changes.actor'), render: (c: ChangeDto) => c.actor ?? '' },
                    { key: 'what', header: t('recurring.changes.what'), render: (c: ChangeDto) => t(`audit.action.${c.action}`) },
                  ]}
                  rows={[...(detail.changes ?? [])].reverse()}
                  rowKey={(c) => `${c.at}:${c.action}`}
                  caption={t('recurring.changes.title')}
                />
              ) : null}
              <button type="button" className="btn btn--secondary btn--sm" onClick={() => setDetail(null)}>
                {t('recurring.history.close')}
              </button>
            </section>
          ) : null}
        </div>
      )}
    </section>
  );
}

export default Recurring;
