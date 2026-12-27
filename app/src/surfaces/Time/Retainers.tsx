/**
 * B04, the Mandate tab, mounted on B01's `/time` route (spec §6: no new Studio route, a retainer's
 * drawdown is a TIME decision so it lives with time; the invoice document is A11's, so the draft chip
 * deep-links to the existing `/documents` editor).
 *
 * A file DISJOINT from `Time.tsx` (B01) and `Unbilled.tsx` (B02): B04 owns this component and Time
 * mounts it with one line. It reads `retainer_list` and, per row, `retainer_burndown` for the current
 * period, rendering the burn-down as a glyph+number bar (never colour alone, WCAG 2.2 AA). The
 * create/generate/close/run-due controls are HIDDEN without `retainer.manage` (spec §6: never
 * shown-then-rejected); the whole tab shows a lock state when even `billing.read` is missing.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { bookDayOf } from '../../lib/bookDay';
import { CAP, useCapabilities } from '../../lib/capabilities';
import { useWorkspaceId } from '../../app/workspace';
import { useT, useI18n, formatDate, formatMoney } from '../../i18n';
import { EmptyState, ErrorBanner, PermissionDenied, Skeleton, refusalText } from '../../components/states';
import { DataTable } from '../../components/DataTable';
import { TableGear, useTableList, type TableColumn } from '../../components/TableList';
import { HeaderStrip } from '../../components/HeaderFilter/HeaderFilter';
import { RETAINER_LIST_COLUMNS } from '../../../../src/core/customization/prefDefs/recurring.js';
import { Select } from '../../components/Select';
import { DateField } from '../../components/DateField';
import { Status, type StatusKind } from '../../components/Status';
import { TaxCodePicker } from '../Vat/TaxCodePicker';
import type { VatCode } from '../Vat/types';
import { formatMinutes } from './model';
import { SavedViewPicker, type SavedViewDto } from '../Customization/SavedViewPicker';
import { IconButton } from '../../components/IconButton';
import { csvText, downloadCsv } from '../../lib/csv';
import { documentHref } from '../../lib/addresses';
import { usePhone } from '../Projects/usePhone';
import './Retainers.css';

const newKey = () => crypto.randomUUID();

interface Retainer {
  id: string;
  contactId: string;
  projectId: string | null;
  period: RetainerPeriod;
  feeRappen: number;
  includedHours: number;
  /** D234 W1 (US-B04.17): the included time in minutes (includedHours is its read alias). */
  includedMinutes?: number;
  capRappen: number | null;
  rollover: boolean;
  currency: string;
  startsOn: string;
  status: 'draft' | 'active' | 'ended';
  /** US-B04.6: the fee's VAT code (required in a VAT-registered book). */
  taxCode?: string | null;
  /** US-B04.10: true once any period was billed; the identity fields are then read only. */
  hasDraws?: boolean;
  /** US-B04.11: closed periods that still wait to be billed. */
  pendingPeriods?: string[];
  /** D234 W1 (US-B04.15): the Mandat's own name, fee text and payment terms. */
  name?: string | null;
  feeText?: string | null;
  dueDays?: number | null;
  /** D234 W1: US-B04.19 fee timing, US-B04.21 overuse and rollover limit, US-B04.22 cap mode, US-B04.20 notice. */
  feeTiming?: 'arrears' | 'advance';
  overuse?: 'bill' | 'carry';
  rolloverMaxMinutes?: number | null;
  capMode?: 'coverage' | 'ceiling';
  noticeDays?: number | null;
  /** D234 W1 (US-B04.14): the last run outcome; a failed one stays until it drafts. */
  lastRun?: { periodKey: string; outcome: string; error: string | null } | null;
  /** D234 W5 (A12 US-A12.23, the Mandat half): who changed the Mandat, what kind of change and when, oldest first. */
  history?: readonly RetainerChange[];
}

/** One row of a Mandat's history (`retainer_list` row `history`, from the audit chain). */
interface RetainerChange {
  action: string;
  actor: string | null;
  at: string;
}

/** B04 §H-ENUM mirror (`src/core/retainers/enums.ts` RETAINER_PERIODS). */
type RetainerPeriod = 'monthly' | 'quarterly' | 'half_yearly' | 'yearly';
const RETAINER_PERIODS: readonly RetainerPeriod[] = ['monthly', 'quarterly', 'half_yearly', 'yearly'];

/** Hours typed in quarter-hour steps, as whole minutes (US-B04.17). */
function quarterMinutes(hours: string): number {
  if (hours.trim() === '') return 0;
  return Math.round((Number(hours) * 60) / 15) * 15;
}

function minutesOf(r: Retainer): number {
  return typeof r.includedMinutes === 'number' ? r.includedMinutes : r.includedHours * 60;
}

/** The edit dialog's fields, as typed (CHF and hours as text until saved). */
interface EditDraft {
  contactId: string;
  projectId: string;
  period: string;
  fee: string;
  includedHours: string;
  cap: string;
  rollover: boolean;
  taxCode: string;
  reason: string;
  name: string;
  feeText: string;
  dueDays: string;
  feeTiming: string;
  overuse: string;
  capMode: string;
  rolloverMaxHours: string;
  noticeDays: string;
  /** US-B04.18: the month from which a fee or hours change applies (empty: at once). */
  fromMonth: string;
}

function editDraftOf(r: Retainer): EditDraft {
  return {
    contactId: r.contactId,
    projectId: r.projectId ?? '',
    period: r.period,
    fee: (r.feeRappen / 100).toFixed(2),
    includedHours: String(minutesOf(r) / 60),
    cap: r.capRappen === null ? '' : (r.capRappen / 100).toFixed(2),
    rollover: r.rollover,
    taxCode: r.taxCode ?? '',
    reason: '',
    name: r.name ?? '',
    feeText: r.feeText ?? '',
    dueDays: r.dueDays === null || r.dueDays === undefined ? '' : String(r.dueDays),
    feeTiming: r.feeTiming ?? 'arrears',
    overuse: r.overuse ?? 'bill',
    capMode: r.capMode ?? 'coverage',
    rolloverMaxHours: r.rolloverMaxMinutes === null || r.rolloverMaxMinutes === undefined ? '' : String(r.rolloverMaxMinutes / 60),
    noticeDays: r.noticeDays === null || r.noticeDays === undefined ? '' : String(r.noticeDays),
    fromMonth: '',
  };
}

/** US-B04.10: only the fields the person changed go into the patch. */
function editPatch(r: Retainer, d: EditDraft): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  const fee = Math.round(Number(d.fee) * 100);
  if (fee !== r.feeRappen) patch.feeRappen = Number.isFinite(fee) ? fee : d.fee;
  const minutes = quarterMinutes(d.includedHours);
  if (minutes !== minutesOf(r)) patch.includedMinutes = minutes;
  const cap = d.cap === '' ? null : Math.round(Number(d.cap) * 100);
  if (cap !== r.capRappen) patch.capRappen = cap;
  if (d.rollover !== r.rollover) patch.rollover = d.rollover;
  if (d.taxCode !== (r.taxCode ?? '')) patch.taxCode = d.taxCode === '' ? null : d.taxCode;
  // D234 W1: the record members (empty text or number clears).
  if (d.name.trim() !== (r.name ?? '')) patch.name = d.name.trim() === '' ? null : d.name.trim();
  if (d.feeText.trim() !== (r.feeText ?? '')) patch.feeText = d.feeText.trim() === '' ? null : d.feeText.trim();
  const due = d.dueDays === '' ? null : Math.trunc(Number(d.dueDays));
  if (due !== (r.dueDays ?? null)) patch.dueDays = due;
  if (d.feeTiming !== (r.feeTiming ?? 'arrears')) patch.feeTiming = d.feeTiming;
  if (d.overuse !== (r.overuse ?? 'bill')) patch.overuse = d.overuse;
  if (d.capMode !== (r.capMode ?? 'coverage')) patch.capMode = d.capMode;
  const limit = d.rolloverMaxHours === '' ? null : quarterMinutes(d.rolloverMaxHours);
  if (limit !== (r.rolloverMaxMinutes ?? null)) patch.rolloverMaxMinutes = limit;
  const notice = d.noticeDays === '' ? null : Math.trunc(Number(d.noticeDays));
  if (notice !== (r.noticeDays ?? null)) patch.noticeDays = notice;
  if (!r.hasDraws) {
    if (d.period !== r.period) patch.period = d.period;
    if (d.contactId !== r.contactId) patch.contactId = d.contactId;
    if (d.projectId !== (r.projectId ?? '')) patch.projectId = d.projectId === '' ? null : d.projectId;
  }
  return patch;
}

interface BurnDown {
  periodKey: string;
  generated: boolean;
  includedMinutes: number;
  carryoverInMinutes: number;
  coverageMinutes: number;
  consumedMinutes: number;
  coveredMinutes: number;
  remainingMinutes: number;
  overCapMinutes: number;
  capRappen: number | null;
}

function parseRetainers(body: unknown): Retainer[] {
  const raw = (body as { retainers?: unknown })?.retainers;
  if (!Array.isArray(raw)) return [];
  return raw.filter((r): r is Retainer => r !== null && typeof r === 'object' && typeof (r as { id?: unknown }).id === 'string');
}

/** The period_key that CONTAINS a month input (`YYYY-MM`), for the retainer's period type. */
function periodKeyFromMonth(period: RetainerPeriod, month: string): string {
  if (period === 'monthly') return month;
  const year = month.slice(0, 4);
  const m = Number(month.slice(5, 7));
  if (period === 'yearly') return year;
  if (period === 'half_yearly') return `${year}-H${m <= 6 ? 1 : 2}`;
  return `${year}-Q${Math.floor((m - 1) / 3) + 1}`;
}

/** A retainer's state as the one `Status` word (K-22): a running retainer is under way. */
const RETAINER_STATUS_KIND: Record<string, StatusKind> = { active: 'pending', closed: 'inactive' };

/** D234 W3: how the Wiederkehrend page (layout A) mounts the Mandate tab. */
/**
 * D234 W6 (the Mandate half of US-A12.35): the Mandate as CSV on the machine side (P11), the Serien export's shape:
 * semicolon-separated, integer Rappen, ISO dates, the header row always. Every cell through the shared guarded
 * `csvCell`, so a name a spreadsheet would read as a formula is defused.
 */
export function mandateCsv(retainers: readonly Retainer[], contactName: (id: string) => string): string {
  const header = ['id', 'name', 'customer', 'period', 'feeRappen', 'includedMinutes', 'capRappen', 'currency', 'startsOn', 'status'];
  const rows = retainers.map((r) => [
    r.id,
    r.name ?? '',
    contactName(r.contactId),
    r.period,
    r.feeRappen,
    r.includedMinutes ?? Math.round(r.includedHours * 60),
    r.capRappen ?? '',
    r.currency,
    r.startsOn,
    r.status,
  ]);
  return csvText([header, ...rows]);
}

export interface RetainersProps {
  /** Inside the page: the tab names it, so no title of its own. */
  embedded?: boolean;
  /** The page's «Offen» line: only the Mandate whose last period failed to draft. */
  openOnly?: boolean;
  /**
   * US-A12.33: the columns shown besides the customer (`retainers.columns`). The list reads that preference itself; a
   * page that mounts the tab hands it over too, and there the hours past the cap stay off until turned on in the gear.
   */
  visibleColumns?: readonly string[];
}

export function Retainers({ embedded = false, openOnly = false, visibleColumns }: RetainersProps = {}) {
  const t = useT();
  const { locale } = useI18n();
  const phone = usePhone();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const navigate = useNavigate();
  const { can } = useCapabilities();

  const canRead = can(CAP.billingRead);
  const canManage = can(CAP.retainerManage);

  const [retainers, setRetainers] = useState<Retainer[]>([]);
  // B04 US-B04.26: the saved views on `retainer`, through the list's own savedViewId seam.
  const [views, setViews] = useState<readonly SavedViewDto[]>([]);
  const [savedViewId, setSavedViewId] = useState<string | null>(null);
  const [burn, setBurn] = useState<Map<string, BurnDown>>(new Map());
  const [contactNames, setContactNames] = useState<Map<string, string>>(new Map());
  const [contacts, setContacts] = useState<{ id: string; name: string }[]>([]);
  const [projects, setProjects] = useState<{ id: string; label: string }[]>([]);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [denied, setDenied] = useState(false);
  const [writeError, setWriteError] = useState<Err | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [creating, setCreating] = useState(false);
  const [draft, setDraft] = useState({ contactId: '', projectId: '', period: 'monthly', fee: '', includedHours: '', cap: '', rollover: false, startsOn: '', taxCode: '', name: '', currency: 'CHF' });
  const [codes, setCodes] = useState<VatCode[]>([]);
  const [editFor, setEditFor] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState<EditDraft | null>(null);
  const [pendingNotice, setPendingNotice] = useState<string[] | null>(null);
  const [genFor, setGenFor] = useState<string | null>(null);
  const [genMonth, setGenMonth] = useState('');
  // US-B04.20 (D234 W1): the end dialog, an agreed last day and, inside the notice period, a reason.
  const [endFor, setEndFor] = useState<string | null>(null);
  const [endDate, setEndDate] = useState('');
  const [endReason, setEndReason] = useState('');
  const [endAsk, setEndAsk] = useState(false);

  const load = useCallback(async () => {
    if (workspaceId === null || !canRead) {
      setLoading(false);
      if (!canRead) setDenied(true);
      return;
    }
    setLoading(true);
    setFailed(false);
    setDenied(false);
    const [listed, contactList, projectList, codeList, viewList] = await Promise.all([
      client.call('retainer_list', { workspaceId, ...(savedViewId !== null ? { savedViewId } : {}) }),
      client.call('list_contacts', { workspaceId }),
      client.call('project_list', { workspaceId }),
      client.call('vat_codes', { workspaceId }),
      client.call('list_saved_views', { workspaceId, entityKind: 'retainer' }),
    ]);
    if (viewList !== undefined && !isErr(viewList.body)) setViews(((viewList.body as { savedViews?: SavedViewDto[] }).savedViews ?? []) as SavedViewDto[]);
    if (!isErr(codeList.body)) setCodes(((codeList.body as { taxCodes?: VatCode[] }).taxCodes ?? []).filter((c) => c.active));
    if (!isErr(contactList.body)) {
      const raw = (contactList.body as { contacts?: unknown }).contacts;
      if (Array.isArray(raw)) {
        const parsed = raw
          .filter((c): c is { id: string; name?: string } => c !== null && typeof c === 'object' && typeof (c as { id?: unknown }).id === 'string')
          .map((c) => ({ id: c.id, name: c.name ?? c.id }));
        setContacts(parsed);
        setContactNames(new Map(parsed.map((c) => [c.id, c.name])));
      }
    }
    if (!isErr(projectList.body)) {
      const raw = (projectList.body as { projects?: unknown }).projects;
      if (Array.isArray(raw)) {
        setProjects(
          raw
            .filter((p): p is { id: string; code?: string; name?: string } => p !== null && typeof p === 'object' && typeof (p as { id?: unknown }).id === 'string')
            .map((p) => ({ id: p.id, label: `${p.code ?? ''} ${p.name ?? ''}`.trim() })),
        );
      }
    }
    if (isErr(listed.body)) {
      if (listed.body.error === 'permission_denied' || listed.status === 403) setDenied(true);
      else setFailed(true);
      setLoading(false);
      return;
    }
    const parsed = parseRetainers(listed.body);
    setRetainers(parsed);
    // The burn-down read model per row, current period (P5, live).
    const burndowns = await Promise.all(parsed.map((r) => client.call('retainer_burndown', { workspaceId, retainerId: r.id })));
    const map = new Map<string, BurnDown>();
    burndowns.forEach((res, i) => {
      const row = parsed[i];
      if (row !== undefined && !isErr(res.body)) map.set(row.id, res.body as unknown as BurnDown);
    });
    setBurn(map);
    setLoading(false);
  }, [client, workspaceId, canRead, savedViewId]);

  useEffect(() => {
    void load();
  }, [load]);

  const write = useCallback(
    async (action: string, input: Record<string, unknown>): Promise<Record<string, unknown> | null> => {
      if (workspaceId === null) return null;
      setWriteError(null);
      setBusy(true);
      const response = await client.call(action, { workspaceId, ...input });
      setBusy(false);
      if (isErr(response.body)) {
        setWriteError(response.body);
        return null;
      }
      await load();
      return response.body as unknown as Record<string, unknown>;
    },
    [client, workspaceId, load],
  );

  const contactLabel = useCallback((id: string) => contactNames.get(id) ?? id, [contactNames]);

  const createRetainer = useCallback(async () => {
    setWarning(null);
    const fee = Math.round(Number(draft.fee) * 100);
    const cap = draft.cap === '' ? undefined : Math.round(Number(draft.cap) * 100);
    const body = await write('retainer_create', {
      contactId: draft.contactId,
      ...(draft.projectId === '' ? {} : { projectId: draft.projectId }),
      period: draft.period,
      feeRappen: Number.isFinite(fee) ? fee : draft.fee,
      includedMinutes: quarterMinutes(draft.includedHours),
      ...(draft.name.trim() === '' ? {} : { name: draft.name.trim() }),
      ...(draft.currency === 'CHF' ? {} : { currency: draft.currency }),
      ...(cap === undefined ? {} : { capRappen: cap }),
      rollover: draft.rollover,
      startsOn: draft.startsOn,
      ...(draft.taxCode === '' ? {} : { taxCode: draft.taxCode }),
      idempotencyKey: newKey(),
    });
    if (body !== null) {
      if (body.warning === 'cap_below_included') setWarning(t('retainer.warning.cap_below_included'));
      setCreating(false);
      setDraft({ contactId: '', projectId: '', period: 'monthly', fee: '', includedHours: '', cap: '', rollover: false, startsOn: '', taxCode: '', name: '', currency: 'CHF' });
    }
  }, [write, draft, t]);

  const generate = useCallback(
    async (retainer: Retainer) => {
      if (genMonth === '') return;
      const body = await write('retainer_generate_invoice', {
        retainerId: retainer.id,
        periodKey: periodKeyFromMonth(retainer.period, genMonth),
        idempotencyKey: newKey(),
      });
      if (body !== null) {
        setGenFor(null);
        setGenMonth('');
        const invoiceId = (body as { invoiceId?: string }).invoiceId;
        if (typeof invoiceId === 'string') navigate(documentHref(invoiceId));
      }
    },
    [write, genMonth, navigate],
  );

  // US-B04.10/.11: save the edit. A coverage change while a closed period waits to be billed comes back
  // `period_pending`: the dialog then offers to bill that period first, or to apply the change to it
  // with a reason (the audited override).
  const saveEdit = useCallback(
    async (retainer: Retainer, applyToPending: boolean) => {
      if (editDraft === null || workspaceId === null) return;
      const full = editPatch(retainer, editDraft);
      // US-B04.18: "ab Periode" stores the fee and hours change as the one pending change; the other
      // members are saved at once in the same call only when no period is set.
      const from = editDraft.fromMonth === '' ? null : periodKeyFromMonth(retainer.period, editDraft.fromMonth);
      const patch =
        from === null
          ? full
          : Object.fromEntries(Object.entries(full).filter(([k]) => k === 'feeRappen' || k === 'includedMinutes'));
      if (Object.keys(patch).length === 0) {
        setEditFor(null);
        return;
      }
      setWriteError(null);
      setBusy(true);
      const response = await client.call('retainer_update', {
        workspaceId,
        retainerId: retainer.id,
        patch,
        ...(from !== null ? { effectiveFrom: from } : {}),
        ...(applyToPending && from === null ? { applyToPending: true, reason: editDraft.reason } : {}),
        idempotencyKey: newKey(),
      });
      setBusy(false);
      if (isErr(response.body)) {
        const periods = (response.body as { periods?: unknown }).periods;
        if (response.body.error === 'period_pending' && Array.isArray(periods)) {
          setPendingNotice(periods.filter((p): p is string => typeof p === 'string'));
          return;
        }
        setWriteError(response.body);
        return;
      }
      setPendingNotice(null);
      setEditFor(null);
      setEditDraft(null);
      await load();
    },
    [client, workspaceId, editDraft, load],
  );

  // US-B04.20: end the Mandat now or at a set day. An end inside the agreed notice period comes back
  // `needs_confirmation`: the dialog then asks for the reason and confirms (never refused, OR Art. 404).
  const endMandat = useCallback(
    async (retainer: Retainer, confirm: boolean) => {
      if (workspaceId === null) return;
      setWriteError(null);
      setBusy(true);
      const response = await client.call('retainer_close', {
        workspaceId,
        retainerId: retainer.id,
        ...(endDate === '' ? {} : { endsOn: endDate }),
        ...(confirm ? { confirm: true, reason: endReason } : {}),
        idempotencyKey: newKey(),
      });
      setBusy(false);
      if (isErr(response.body)) {
        if (response.body.error === 'needs_confirmation') {
          setEndAsk(true);
          return;
        }
        setWriteError(response.body);
        return;
      }
      setEndFor(null);
      setEndAsk(false);
      await load();
    },
    [client, workspaceId, endDate, endReason, load],
  );

  const openEdit = (r: Retainer) => {
    setGenFor(null);
    setEndFor(null);
    setPendingNotice(null);
    setEditFor(r.id);
    setEditDraft(editDraftOf(r));
  };

  const errorMessage = (error: Err): string => {
    const known = [
      'invalid_fee',
      'invalid_hours',
      'period_not_closed',
      'earlier_period_open',
      'period_pending',
      'retainer_not_found',
      'retainer_not_active',
      'invalid_period_key',
      'currency_mismatch',
      'retainer_has_draws',
      'retainer_ended',
      'invalid_input',
      'not_found',
      'wrong_vat_direction',
      'needs_confirmation',
      'invalid_state',
    ];
    return refusalText(t, error, {
      own: 'retainer.error',
      known,
      keys: { permission_denied: 'retainer.error.permissionDenied' },
      fallback: 'retainer.error.transport',
    });
  };

  // K-21: Generieren and Beenden sit behind the row's one overflow; Beenden, which ends the retainer,
  // comes last and is marked destructive.
  // US-B04.10: "Bearbeiten" is shown to everyone; without retainer.manage it is disabled and says why.
  const retainerActions = (r: Retainer) =>
    !canManage
      ? [{ key: 'edit', label: t('retainer.action.editDenied'), disabled: true, onSelect: () => undefined }]
      : r.status === 'active'
      ? [
          { key: 'edit', label: t('retainer.action.edit'), disabled: busy, onSelect: () => openEdit(r) },
          { key: 'generate', label: t('retainer.action.generate'), onSelect: () => { setEditFor(null); setEndFor(null); setGenFor(r.id); setGenMonth(''); } },
          {
            key: 'close',
            label: t('retainer.action.close'),
            danger: true,
            disabled: busy,
            onSelect: () => { setEditFor(null); setGenFor(null); setEndFor(r.id); setEndDate(''); setEndReason(''); setEndAsk(false); },
          },
        ]
      : [];
  // D311: the shared list. The fee is an amount; the burn-down stays a glyph+number bar (never colour alone).
  const burnKey = [...burn.values()].map((b) => b.periodKey).find((k) => /^\d{4}-\d{2}$/.test(k)) ?? null;
  const burnPeriod =
    burnKey === null ? null : new Intl.DateTimeFormat(locale, { month: 'long', timeZone: 'UTC' }).format(new Date(`${burnKey}-01T12:00:00.000Z`));
  const embeddedChoice = visibleColumns !== undefined;
  const columns = useMemo<TableColumn<Retainer>[]>(
    () => [
      // US-B04.15: the Mandat's name before the customer.
      { key: 'contact', name: true, header: t('retainer.col.contact'), value: (r) => (r.name ? `${r.name} · ${contactLabel(r.contactId)}` : contactLabel(r.contactId)) },
      { key: 'period', header: t('retainer.col.period'), kind: 'category', value: (r) => t(`retainer.field.period.${r.period}`) },
      { key: 'fee', header: t('retainer.col.fee'), kind: 'amount', value: (r) => ({ minor: r.feeRappen, currency: r.currency }) },
      {
        key: 'burndown',
        // #29: the period the figure covers, in the head ("Verbrauch November").
        header: burnPeriod === null ? t('retainer.col.burndown') : `${t('retainer.col.burndown')} ${burnPeriod}`,
        kind: 'number',
        align: 'start',
        // The hours used, as the cell says first.
        value: (r) => {
          const b = burn.get(r.id);
          return b === undefined ? null : Math.round((b.coveredMinutes / 60) * 100) / 100;
        },
        render: (r) => {
          const b = burn.get(r.id);
          if (b === undefined) return '–';
          const pct = b.coverageMinutes > 0 ? Math.min(100, Math.round((b.coveredMinutes / b.coverageMinutes) * 100)) : 0;
          return (
            <div className="retainer-burn" role="group" aria-label={t('retainer.col.burndown')}>
              <div className="retainer-burn-bar" aria-hidden="true">
                <span className="retainer-burn-fill" style={{ transform: `scaleX(${pct / 100})` }} />
              </div>
              <span className="retainer-burn-label">
                {t('retainer.burndown.of', { used: formatMinutes(b.coveredMinutes), total: formatMinutes(b.coverageMinutes) })}
                {b.carryoverInMinutes > 0 && ` (${t('retainer.burndown.carryover')} ${formatMinutes(b.carryoverInMinutes)})`}
              </span>
            </div>
          );
        },
      },
      // #29: the hours past the cap in a column of their own, while any Mandat has some.
      ...([...burn.values()].some((b) => b.overCapMinutes > 0)
        ? [
            {
              key: 'overage',
              header: t('retainer.col.overage'),
              kind: 'number',
              hidden: embeddedChoice,
              value: (r: Retainer) => {
                const b = burn.get(r.id);
                return b === undefined || b.overCapMinutes === 0 ? null : Math.round((b.overCapMinutes / 60) * 100) / 100;
              },
              render: (r: Retainer) => {
                const b = burn.get(r.id);
                return b === undefined || b.overCapMinutes === 0 ? '' : <Status className="retainer-overcap" kind="warn" label={formatMinutes(b.overCapMinutes)} />;
              },
            } satisfies TableColumn<Retainer>,
          ]
        : []),
      {
        key: 'status',
        header: t('retainer.col.status'),
        kind: 'status',
        value: (r) => t(`retainer.status.${r.status}`),
        render: (r) => (
          <>
            <Status kind={RETAINER_STATUS_KIND[r.status] ?? 'neutral'} label={t(`retainer.status.${r.status}`)} />
            {/* US-B04.14: a failed period stays visible until it drafts; its code on hover. */}
            {r.lastRun?.outcome === 'failed' && (
              <>
                {' '}
                <span title={refusalText(t, r.lastRun.error ?? 'transport', { own: 'retainer.error', fallback: 'retainer.error.transport' })}>
                  <Status kind="warn" label={t('retainer.run.failed', { period: r.lastRun.periodKey })} />
                </span>
              </>
            )}
          </>
        ),
      },
      { key: 'since', header: t('retainer.col.since'), kind: 'date', value: (r) => r.startsOn },
    ],
    [t, contactLabel, burn, burnPeriod, embeddedChoice],
  );
  // The page's «Offen» line: only the Mandate whose last period failed to draft.
  const keep = useCallback((r: Retainer) => !openOnly || r.lastRun?.outcome === 'failed', [openOnly]);
  const list = useTableList<Retainer>({
    id: 'retainers',
    columns,
    rows: retainers,
    rowKey: (r) => r.id,
    loads: 'all',
    keep,
    choice: { pref: 'retainers.columns', of: RETAINER_LIST_COLUMNS },
  });

  const generating = genFor === null ? undefined : retainers.find((r) => r.id === genFor);
  const editing = editFor === null ? undefined : retainers.find((r) => r.id === editFor);
  const ending = endFor === null ? undefined : retainers.find((r) => r.id === endFor);

  if (!canRead || denied) {
    return (
      <section className="retainer" aria-labelledby="retainer-title">
        <h2 id="retainer-title" className="time-rates-title">
          {t('retainer.tab.title')}
        </h2>
        <PermissionDenied body={t('retainer.error.permissionDenied')} />
      </section>
    );
  }

  return (
    <section className="retainer" {...(embedded ? { 'aria-label': t('retainer.tab.title') } : { 'aria-labelledby': 'retainer-title' })}>
      <div className="retainer-head">
        {embedded ? null : (
          <h2 id="retainer-title" className="time-rates-title">
            {t('retainer.tab.title')}
          </h2>
        )}
        {views.length > 0 ? (
          <SavedViewPicker
            views={views}
            selected={savedViewId}
            label={t('retainer.savedView')}
            defaultOptionLabel={t('retainer.savedViewDefault')}
            personalGroupLabel={t('retainer.savedViewPersonal')}
            sharedGroupLabel={t('retainer.savedViewShared')}
            onSelect={setSavedViewId}
          />
        ) : null}
        {!embedded && <TableGear />}
        {canManage && retainers.length > 0 && (
          <div className="retainer-head-actions">
            <IconButton icon="download" context={t('retainer.action.export')} onClick={() => downloadCsv('mandate.csv', mandateCsv(retainers, contactLabel))} />
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              disabled={busy}
              onClick={() => void write('retainer_run_due', {})}
            >
              {t('retainer.action.runDue')}
            </button>
            <button type="button" className="btn btn--secondary btn--sm" onClick={() => setCreating(!creating)}>
              {t('retainer.action.create')}
            </button>
          </div>
        )}
      </div>

      {writeError !== null && <ErrorBanner message={errorMessage(writeError)} />}
      {warning !== null && (
        <p className="retainer-warn" role="note">
          <Status kind="warn" label={warning} />
        </p>
      )}
      {failed && <ErrorBanner context="read" message={t('retainer.error.transport')} onRetry={() => void load()} />}

      {canManage && creating && (
        <form
          className="time-editor retainer-form"
          aria-label={t('retainer.action.create')}
          onSubmit={(e) => {
            e.preventDefault();
            if (draft.startsOn === '') return;
            void createRetainer();
          }}
        >
          <div className="time-field">
            <span>{t('retainer.field.contact')}</span>
            <Select
              value={draft.contactId}
              onChange={(val) => setDraft({ ...draft, contactId: val })}
              options={[
                { value: '', label: t('retainer.field.contactPlaceholder') },
                ...contacts.map((c) => ({ value: c.id, label: c.name })),
              ]}
              ariaLabel={t('retainer.field.contact')}
            />
          </div>
          <div className="time-field">
            <span>{t('retainer.field.project')}</span>
            <Select
              value={draft.projectId}
              onChange={(val) => setDraft({ ...draft, projectId: val })}
              options={[
                { value: '', label: t('retainer.field.projectAll') },
                ...projects.map((p) => ({ value: p.id, label: p.label })),
              ]}
              ariaLabel={t('retainer.field.project')}
            />
          </div>
          <div className="time-field">
            <span>{t('retainer.field.periodLabel')}</span>
            <Select
              value={draft.period}
              onChange={(val) => setDraft({ ...draft, period: val })}
              options={RETAINER_PERIODS.map((p) => ({ value: p, label: t(`retainer.field.period.${p}`) }))}
              ariaLabel={t('retainer.field.periodLabel')}
            />
          </div>
          <label className="time-field">
            <span>{t('retainer.field.fee')}</span>
            <input className="field" type="number" min="0.05" step="0.05" value={draft.fee} onChange={(e) => setDraft({ ...draft, fee: e.target.value })} required />
          </label>
          <label className="time-field">
            <span>{t('retainer.field.included')}</span>
            <input className="field" type="number" min="0" step="0.25" value={draft.includedHours} onChange={(e) => setDraft({ ...draft, includedHours: e.target.value })} />
          </label>
          <label className="time-field">
            <span>{t('retainer.field.cap')}</span>
            <input className="field" type="number" min="0.05" step="0.05" value={draft.cap} onChange={(e) => setDraft({ ...draft, cap: e.target.value })} />
          </label>
          <div className="time-field">
            <span>{t('retainer.field.taxCode')}</span>
            <TaxCodePicker ariaLabel={t('retainer.field.taxCode')} codes={codes} value={draft.taxCode} onChange={(code) => setDraft({ ...draft, taxCode: code })} direction="sales" />
          </div>
          <label className="time-field">
            <span>{t('retainer.field.startsOn')}</span>
            <DateField value={draft.startsOn === '' ? null : draft.startsOn} onChange={(iso) => setDraft({ ...draft, startsOn: iso ?? '' })} ariaLabel={t('retainer.field.startsOn')} />
          </label>
          <label className="time-field">
            <span>{t('retainer.field.name')}</span>
            <input className="field" type="text" maxLength={500} value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
          </label>
          {/* US-B04.16: the Mandat's currency (an EUR client), fixed once a period is billed. */}
          <div className="time-field">
            <span>{t('retainer.field.currency')}</span>
            <Select
              value={draft.currency}
              onChange={(val) => setDraft({ ...draft, currency: val })}
              options={[{ value: 'CHF', label: 'CHF' }, { value: 'EUR', label: 'EUR' }]}
              ariaLabel={t('retainer.field.currency')}
            />
          </div>
          <label className="time-field time-field--check">
            <input type="checkbox" checked={draft.rollover} onChange={(e) => setDraft({ ...draft, rollover: e.target.checked })} />
            <span>{t('retainer.field.rollover')}</span>
          </label>
          <div className="time-editor-actions">
            <button type="submit" className="btn btn--secondary btn--sm" disabled={busy}>
              {t('retainer.action.create')}
            </button>
            <button type="button" className="btn btn--secondary btn--sm" onClick={() => setCreating(false)}>
              {t('retainer.action.cancel')}
            </button>
          </div>
        </form>
      )}

      {loading ? (
        <div role="status" aria-busy="true" aria-live="polite">
          <span className="visually-hidden">{t('retainer.loading')}</span>
          <Skeleton rows={3} height={36} />
        </div>
      ) : retainers.length === 0 ? (
        <EmptyState
          title={t('retainer.emptyTitle')}
          hint={t('retainer.emptyHint')}
          {...(canManage ? { action: { label: t('retainer.action.create'), onClick: () => setCreating(true) } } : {})}
        />
      ) : (
        <>
          {phone ? (
            // The phone: a two-line row per Mandat (STOP 3 B3), never the squeezed desktop table.
            <>
            <HeaderStrip view={list.view} />
            <ul className="pz-rows" aria-label={t('retainer.tableCaption')}>
              {list.rows.map((r) => {
                const b = burn.get(r.id);
                return (
                  <li key={r.id} className="pz-row">
                    <div className="pz-row__button">
                      <span className="pz-row__title">{r.name ? `${r.name} · ${contactLabel(r.contactId)}` : contactLabel(r.contactId)}</span>
                      <span className="pz-row__figure t-money">{formatMoney(r.feeRappen, r.currency)}</span>
                      <span className="pz-row__meta">
                        {[
                          t(`retainer.field.period.${r.period}`),
                          ...(b === undefined ? [] : [t('retainer.burndown.of', { used: formatMinutes(b.coveredMinutes), total: formatMinutes(b.coverageMinutes) })]),
                        ].join(' · ')}
                      </span>
                    </div>
                  </li>
                );
              })}
            </ul>
            </>
          ) : (
          <DataTable
            list={list}
            // «Offen» without a failed period leaves nothing: the list says it as it did before.
            {...(openOnly && list.view.activeCount === 0 ? { noMatch: <EmptyState /> } : {})}
            caption={t('retainer.tableCaption')}
            rowActions={retainerActions}
            rowActionsLabel={(r) => t('retainer.rowActions', { contact: contactLabel(r.contactId) })}
            isRowCurrent={(r) => r.id === genFor || r.id === editFor || r.id === endFor}
          />
          )}
          {/* US-B04.10: the row opens in place under the table with its fields (layout A). */}
          {editing !== undefined && editDraft !== null && (
            <form
              className="time-editor retainer-form"
              aria-label={t('retainer.action.edit')}
              onSubmit={(e) => {
                e.preventDefault();
                void saveEdit(editing, false);
              }}
            >
              <div className="time-field">
                <span>{t('retainer.field.contact')}</span>
                <Select
                  value={editDraft.contactId}
                  onChange={(val) => setEditDraft({ ...editDraft, contactId: val })}
                  options={contacts.map((c) => ({ value: c.id, label: c.name }))}
                  ariaLabel={t('retainer.field.contact')}
                  disabled={editing.hasDraws === true}
                />
              </div>
              <div className="time-field">
                <span>{t('retainer.field.project')}</span>
                <Select
                  value={editDraft.projectId}
                  onChange={(val) => setEditDraft({ ...editDraft, projectId: val })}
                  options={[{ value: '', label: t('retainer.field.projectAll') }, ...projects.map((p) => ({ value: p.id, label: p.label }))]}
                  ariaLabel={t('retainer.field.project')}
                  disabled={editing.hasDraws === true}
                />
              </div>
              <div className="time-field">
                <span>{t('retainer.field.periodLabel')}</span>
                <Select
                  value={editDraft.period}
                  onChange={(val) => setEditDraft({ ...editDraft, period: val })}
                  options={RETAINER_PERIODS.map((p) => ({ value: p, label: t(`retainer.field.period.${p}`) }))}
                  ariaLabel={t('retainer.field.periodLabel')}
                  disabled={editing.hasDraws === true}
                />
              </div>
              <label className="time-field">
                <span>{t('retainer.field.fee')}</span>
                <input className="field" type="number" min="0.05" step="0.05" value={editDraft.fee} onChange={(e) => setEditDraft({ ...editDraft, fee: e.target.value })} required />
              </label>
              <label className="time-field">
                <span>{t('retainer.field.included')}</span>
                <input className="field" type="number" min="0" step="0.25" value={editDraft.includedHours} onChange={(e) => setEditDraft({ ...editDraft, includedHours: e.target.value })} />
              </label>
              <label className="time-field">
                <span title={t('retainer.field.fromMonthHint')}>{t('retainer.field.fromMonth')}</span>
                <DateField value={editDraft.fromMonth === '' ? null : `${editDraft.fromMonth}-01`} onChange={(iso) => setEditDraft({ ...editDraft, fromMonth: iso === null ? '' : iso.slice(0, 7) })} ariaLabel={t('retainer.field.fromMonth')} />
              </label>
              <label className="time-field">
                <span>{t('retainer.field.cap')}</span>
                <input className="field" type="number" min="0.05" step="0.05" value={editDraft.cap} onChange={(e) => setEditDraft({ ...editDraft, cap: e.target.value })} />
              </label>
              <div className="time-field">
                <span>{t('retainer.field.taxCode')}</span>
                <TaxCodePicker ariaLabel={t('retainer.field.taxCode')} codes={codes} value={editDraft.taxCode} onChange={(code) => setEditDraft({ ...editDraft, taxCode: code })} direction="sales" />
              </div>
              <label className="time-field time-field--check">
                <input type="checkbox" checked={editDraft.rollover} onChange={(e) => setEditDraft({ ...editDraft, rollover: e.target.checked })} />
                <span>{t('retainer.field.rollover')}</span>
              </label>
              <label className="time-field">
                <span>{t('retainer.field.name')}</span>
                <input className="field" type="text" maxLength={500} value={editDraft.name} onChange={(e) => setEditDraft({ ...editDraft, name: e.target.value })} />
              </label>
              <label className="time-field">
                <span title={t('retainer.field.feeTextHint')}>{t('retainer.field.feeText')}</span>
                <input className="field" type="text" maxLength={500} value={editDraft.feeText} placeholder={t('retainer.field.feeTextPlaceholder')} onChange={(e) => setEditDraft({ ...editDraft, feeText: e.target.value })} />
              </label>
              <label className="time-field">
                <span>{t('retainer.field.dueDays')}</span>
                <input className="field" type="number" min="0" step="1" value={editDraft.dueDays} onChange={(e) => setEditDraft({ ...editDraft, dueDays: e.target.value })} />
              </label>
              <div className="time-field">
                <span>{t('retainer.field.feeTiming')}</span>
                <Select
                  value={editDraft.feeTiming}
                  onChange={(val) => setEditDraft({ ...editDraft, feeTiming: val })}
                  options={[
                    { value: 'arrears', label: t('retainer.field.feeTimingValue.arrears') },
                    { value: 'advance', label: t('retainer.field.feeTimingValue.advance') },
                  ]}
                  ariaLabel={t('retainer.field.feeTiming')}
                />
              </div>
              {/* The "more" group (D234 §6b): off until opened. */}
              <details className="retainer-more">
                <summary>{t('retainer.field.more')}</summary>
                <div className="time-field">
                  <span>{t('retainer.field.capMode')}</span>
                  <Select
                    value={editDraft.capMode}
                    onChange={(val) => setEditDraft({ ...editDraft, capMode: val })}
                    options={[
                      { value: 'coverage', label: t('retainer.field.capModeValue.coverage') },
                      { value: 'ceiling', label: t('retainer.field.capModeValue.ceiling') },
                    ]}
                    ariaLabel={t('retainer.field.capMode')}
                  />
                </div>
                <div className="time-field">
                  <span>{t('retainer.field.overuse')}</span>
                  <Select
                    value={editDraft.overuse}
                    onChange={(val) => setEditDraft({ ...editDraft, overuse: val })}
                    options={[
                      { value: 'bill', label: t('retainer.field.overuseValue.bill') },
                      { value: 'carry', label: t('retainer.field.overuseValue.carry') },
                    ]}
                    ariaLabel={t('retainer.field.overuse')}
                  />
                </div>
                <label className="time-field">
                  <span>{t('retainer.field.rolloverMax')}</span>
                  <input className="field" type="number" min="0" step="0.25" value={editDraft.rolloverMaxHours} onChange={(e) => setEditDraft({ ...editDraft, rolloverMaxHours: e.target.value })} />
                </label>
                <label className="time-field">
                  <span>{t('retainer.field.noticeDays')}</span>
                  <input className="field" type="number" min="0" step="1" value={editDraft.noticeDays} onChange={(e) => setEditDraft({ ...editDraft, noticeDays: e.target.value })} />
                </label>
              </details>
              {/* D234 W5 (US-A12.23): the Verlauf in the opened row, newest first (the Serie's twin). */}
              {(editing.history ?? []).length > 0 ? (
                <DataTable
                  columns={[
                    { key: 'at', header: t('retainer.changes.at'), render: (c: RetainerChange) => formatDate(bookDayOf(c.at)) },
                    { key: 'actor', header: t('retainer.changes.actor'), render: (c: RetainerChange) => c.actor ?? '' },
                    { key: 'what', name: true, header: t('retainer.changes.what'), render: (c: RetainerChange) => t(`audit.action.${c.action}`) },
                  ]}
                  rows={[...(editing.history ?? [])].reverse()}
                  rowKey={(c) => `${c.at}:${c.action}`}
                  caption={t('retainer.changes.title')}
                />
              ) : null}
              {pendingNotice !== null && (
                <div className="retainer-pending" role="alert">
                  <Status kind="warn" label={t('retainer.pending.notice', { periods: pendingNotice.join(', ') })} />
                  <div className="time-editor-actions">
                    <button
                      type="button"
                      className="btn btn--secondary btn--sm"
                      onClick={() => {
                        const first = pendingNotice[0] ?? '';
                        setEditFor(null);
                        setPendingNotice(null);
                        setGenFor(editing.id);
                        setGenMonth(editing.period === 'monthly' ? first : '');
                      }}
                    >
                      {t('retainer.pending.billFirst')}
                    </button>
                  </div>
                  <label className="time-field">
                    <span>{t('retainer.pending.reason')}</span>
                    <input className="field" type="text" value={editDraft.reason} onChange={(e) => setEditDraft({ ...editDraft, reason: e.target.value })} />
                  </label>
                  <div className="time-editor-actions">
                    <button
                      type="button"
                      className="btn btn--secondary btn--sm"
                      disabled={busy || editDraft.reason.trim() === ''}
                      onClick={() => void saveEdit(editing, true)}
                    >
                      {t('retainer.pending.applyAnyway')}
                    </button>
                  </div>
                </div>
              )}
              <div className="time-editor-actions">
                <button type="submit" className="btn btn--secondary btn--sm" disabled={busy}>
                  {t('retainer.action.save')}
                </button>
                <button type="button" className="btn btn--ghost btn--sm" onClick={() => { setEditFor(null); setPendingNotice(null); }}>
                  {t('retainer.action.cancel')}
                </button>
              </div>
            </form>
          )}
          {ending !== undefined && (
            <form
              className="time-editor"
              aria-label={t('retainer.action.close')}
              onSubmit={(e) => {
                e.preventDefault();
                void endMandat(ending, false);
              }}
            >
              <label className="time-field">
                <span title={t('retainer.end.dayHint')}>{t('retainer.end.day')}</span>
                <DateField value={endDate === '' ? null : endDate} onChange={(iso) => setEndDate(iso ?? '')} ariaLabel={t('retainer.end.day')} />
              </label>
              {endAsk && (
                <div className="retainer-pending" role="alert">
                  <Status kind="warn" label={t('retainer.error.needs_confirmation')} />
                  <label className="time-field">
                    <span>{t('retainer.pending.reason')}</span>
                    <input className="field" type="text" value={endReason} onChange={(e) => setEndReason(e.target.value)} />
                  </label>
                  <div className="time-editor-actions">
                    <button type="button" className="btn btn--secondary btn--sm" disabled={busy || endReason.trim() === ''} onClick={() => void endMandat(ending, true)}>
                      {t('retainer.end.confirm')}
                    </button>
                  </div>
                </div>
              )}
              <div className="time-editor-actions">
                <button type="submit" className="btn btn--secondary btn--sm" disabled={busy}>
                  {t('retainer.action.close')}
                </button>
                <button type="button" className="btn btn--ghost btn--sm" onClick={() => setEndFor(null)}>
                  {t('retainer.action.cancel')}
                </button>
              </div>
            </form>
          )}
          {/* The period a retainer bills for, asked under the table (K-21), not inside a cell. */}
          {generating !== undefined && (
            <form
              className="time-editor"
              aria-label={t('retainer.action.generate')}
              onSubmit={(e) => {
                e.preventDefault();
                if (genMonth === '') return;
                void generate(generating);
              }}
            >
              <label className="time-field">
                <span>{t('retainer.field.genPeriod')}</span>
                <DateField value={genMonth === '' ? null : `${genMonth}-01`} onChange={(iso) => setGenMonth(iso === null ? '' : iso.slice(0, 7))} ariaLabel={t('retainer.field.genPeriod')} />
              </label>
              <div className="time-editor-actions">
                <button type="submit" className="btn btn--secondary btn--sm" disabled={busy || genMonth === ''}>
                  {t('retainer.action.generate')}
                </button>
                <button type="button" className="btn btn--ghost btn--sm" onClick={() => setGenFor(null)}>
                  {t('retainer.action.cancel')}
                </button>
              </div>
            </form>
          )}
        </>
      )}
    </section>
  );
}

export default Retainers;
