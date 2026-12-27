/**
 * C01, Pipeline (`/deals`): the Kanban board over the deal funnel.
 *
 * ONE READ SERVES THE BOARD. `deals_list` answers the pipelines, the selected pipeline's stages in
 * sort order, its deals (each with its round-once `weightedMinor`), the open-deals weighted total
 * and the base currency it is denominated in; the surface only groups cards under stage columns.
 * The weighted pill shows "-" when no open deal exists (data honesty: never a fabricated CHF 0.00
 * that reads as a real total).
 *
 * MOVES ARE A STAGE PICKER, NOT A DRAG. Every card carries a labelled stage select (the keyboard
 * fallback the spec demands is therefore the primary control; a drag layer is polish for the final
 * UX pass, D46). Picking an OPEN stage calls `deals_move`; picking the won/lost stage routes
 * through `deals_mark`, the engine's ONE door to a terminal status. Picking the lost stage saves at
 * once (D204: no reason needed); only when the workspace asks for one (`audit.ask_reason = optional`)
 * does a short optional note open first, and it never blocks the button.
 *
 * THE PERMISSION GATES HERE ARE A CONVENIENCE AND NOT THE ENFORCEMENT (the standing Studio rule):
 * `whoami` is the one source, it fails open, and the engine is the real gate. Without `deals.read`
 * the board is a padlock panel, never an empty board that looks like "no deals exist".
 *
 * ## BUILT ON THE SHARED UI PRIMITIVES (D118 B2, 2026-08-23)
 *
 * The page header is the shared `SurfaceHeader` (title, help, the write actions) and the filter row
 * the shared `FilterBar` (a client-side quick-filter over title and contact, with the pipeline,
 * saved-view and show-closed controls in its slot and one Clear affordance). The per-surface header
 * and controls-row CSS is gone with them.
 *
 * The board itself is NOT a `DataTable` (a Kanban funnel is not a row list), and the deal detail
 * stays a NON-MODAL two-pane side panel, not the shared `DetailDrawer`: the two-pane layout is a
 * deliberate C01 choice (opening a card shows its detail ALONGSIDE the board, never below a
 * horizontally-scrolling column set), while `DetailDrawer` is a modal overlay that would hide the
 * board behind a scrim. The create and settings panels stay inline expanders for the same reason.
 */
import { textHolds } from '../../../../src/core/search/fold.js';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { usePageParams } from '../../lib/addressState';

import { useClient } from '../../lib/client-context';
import { useKept, useKeptForm } from '../../lib/useKeptForm';
import { isErr, type Err } from '../../lib/client';
import { CAP, useCapabilities } from '../../lib/capabilities';
import { useWorkspaceId } from '../../app/workspace';
import { useT, formatMoney, formatDate } from '../../i18n';
import { DateField } from '../../components/DateField';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { Field } from '../../components/Field';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { FilterBar, type FilterFacet } from '../../components/FilterBar';
import { DetailDrawer } from '../../components/DetailDrawer';
import { Select } from '../../components/Select';
import { Status, type StatusKind } from '../../components/Status';
import { IconButton } from '../../components/IconButton';
import { DataTable } from '../../components/DataTable';
import { TableGear, useTableList, type TableColumn } from '../../components/TableList';
import { EmptyState, ErrorBanner, NoWorkspaceState, PermissionDenied, refusalText } from '../../components/states';
import { optionalReason, useAskReason } from '../../lib/useAskReason';
import { usePref } from '../../lib/prefs';
import './Deals.css';
import { bookDayOf } from '../../lib/bookDay';

/** A fresh key per write, so a retry after a transport failure is a retry and not a second write. */
const newKey = () => crypto.randomUUID();

export interface StageView {
  id: string;
  name: string;
  sort: number;
  probability: number;
  outcome: string | null;
  /** D235 W5 (US-C01.15, pipe-rot): days before a card is marked idle; null is off. */
  rotDays?: number | null;
}

export interface DealView {
  id: string;
  contactId: string;
  stageId: string;
  title: string;
  status: string;
  probability: number;
  valueMinor: number;
  currency: string;
  valueBaseMinor: number;
  weightedMinor: number;
  expectedCloseOn: string | null;
  lostReason: string | null;
  quoteId: string | null;
  /** D235 W3 (US-C01.8, .9, .11, .12, .14): read riders; absent from an older engine. */
  probabilityOverridden?: boolean;
  closedAt?: string | null;
  archivedAt?: string | null;
  nextTask?: { id: string; title: string; dueAt: string | null; reminderAt: string | null } | null;
  chain?: { quote: ChainDoc | null; orders: ChainDoc[]; invoices: ChainDoc[] };
  timeline?: { id: string; kind: string; typeLabel?: string | null; body: string; occurredAt: string }[];
  labels?: string[];
  /** D235 W5 (US-C01.10, .15, .19): owner, source, idle days and the merge pointer. */
  ownerId?: string | null;
  source?: string | null;
  idleDays?: number | null;
  rotting?: boolean;
  mergedInto?: string | null;
}

/** D235 W5: the Add now off options the engine reports, each off by default (D172). */
interface BoardOptions {
  moreFields: boolean;
  allowDelete: boolean;
  allowMerge: boolean;
  leads: boolean;
}

const NO_OPTIONS: BoardOptions = { moreFields: false, allowDelete: false, allowMerge: false, leads: false };

/** The five built-in activity labels of `deals.activity_types`' default: under them the composer stays as it was. */
const BUILT_IN_TYPE_LABELS = new Set(['Notiz', 'Anruf', 'E-Mail', 'Termin', 'Aufgabe']);

interface ChainDoc {
  id: string;
  number: string | null;
  status: string;
}

interface HistoryRow {
  verb: string;
  field: string;
  from: string | null;
  to: string | null;
  actor: string;
  at: string;
}

/** D235 W3 (US-C01.13): the optional table columns (`deals.columns`), in display order. */
export const DEAL_TABLE_COLUMNS = ['contact', 'stage', 'value', 'weighted', 'expectedClose', 'closedAt', 'nextTask'] as const;

function downloadText(text: string, mime: string, filename: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: mime }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

interface DealEdit {
  title: string;
  contactId: string;
  value: string;
  expectedCloseOn: string;
  probability: string;
  /** D235 W3 (US-C01.10): the labels as typed, comma-separated. */
  labels: string;
  /** D235 W5 (US-C01.10): the source, from `deals.sources`; '' is none. */
  source: string;
}

interface Board {
  pipelines: { id: string; name: string; weighted?: boolean; isLeadInbox?: boolean }[];
  pipelineId: string | null;
  stages: StageView[];
  deals: DealView[];
  weightedTotalMinor: number;
  baseCurrency: string;
  lostReasons: string[];
  lostReasonMode: string;
  /** D235 W5: absent from an older engine, then everything stays off. */
  lostReasonRequired: boolean;
  sources: string[];
  activityTypes: { label: string; kind: string }[];
  options: BoardOptions;
}

/** Read the engine's board payload defensively: a shape this surface cannot read is a failed READ. */
function parseBoard(body: unknown): Board | null {
  if (body === null || typeof body !== 'object') return null;
  const b = body as Record<string, unknown>;
  if (!Array.isArray(b.stages) || !Array.isArray(b.deals) || !Array.isArray(b.pipelines)) return null;
  if (typeof b.baseCurrency !== 'string' || typeof b.weightedTotalMinor !== 'number') return null;
  const pipeline = b.pipeline as { id?: unknown } | null;
  return {
    pipelines: (b.pipelines as { id: string; name: string }[]).filter(
      (p) => typeof p?.id === 'string' && typeof p?.name === 'string',
    ),
    pipelineId: pipeline !== null && typeof pipeline === 'object' && typeof pipeline.id === 'string' ? pipeline.id : null,
    stages: (b.stages as StageView[]).filter((s) => typeof s?.id === 'string'),
    deals: (b.deals as DealView[]).filter((d) => typeof d?.id === 'string'),
    weightedTotalMinor: b.weightedTotalMinor,
    baseCurrency: b.baseCurrency,
    lostReasons: Array.isArray(b.lostReasons) ? (b.lostReasons as unknown[]).filter((r): r is string => typeof r === 'string') : [],
    lostReasonMode: typeof b.lostReasonMode === 'string' ? b.lostReasonMode : 'free',
    lostReasonRequired: b.lostReasonRequired === true,
    sources: Array.isArray(b.sources) ? (b.sources as unknown[]).filter((r): r is string => typeof r === 'string') : [],
    activityTypes: Array.isArray(b.activityTypes)
      ? (b.activityTypes as { label?: unknown; kind?: unknown }[]).filter((x): x is { label: string; kind: string } => typeof x?.label === 'string' && typeof x?.kind === 'string')
      : [],
    options: typeof b.options === 'object' && b.options !== null ? { ...NO_OPTIONS, ...(b.options as Partial<BoardOptions>) } : NO_OPTIONS,
  };
}

interface SavedView {
  id: string;
  name: string;
}

function parseViews(body: unknown): SavedView[] {
  const views = (body as { savedViews?: unknown })?.savedViews;
  if (!Array.isArray(views)) return [];
  return views
    .filter((v): v is { viewId?: string; name: string } => v !== null && typeof v === 'object' && typeof (v as { name?: unknown }).name === 'string')
    .map((v) => ({ id: (v.viewId ?? '') as string, name: v.name }))
    .filter((v) => v.id !== '');
}

function parseContacts(body: unknown): Map<string, string> {
  const contacts = (body as { contacts?: unknown })?.contacts;
  const out = new Map<string, string>();
  if (!Array.isArray(contacts)) return out;
  for (const c of contacts) {
    if (c !== null && typeof c === 'object' && typeof (c as { id?: unknown }).id === 'string') {
      const row = c as { id: string; name?: unknown };
      out.set(row.id, typeof row.name === 'string' ? row.name : row.id);
    }
  }
  return out;
}

/** Francs text to integer Rappen; null when it is not a readable amount. */
function toMinor(value: string): number | null {
  const parsed = Number.parseFloat(value.replace(/'/g, '').replace(',', '.'));
  if (Number.isNaN(parsed) || parsed < 0) return null;
  return Math.round(parsed * 100);
}

/**
 * The Status kind per deal status (K-22): the shared glyph plus the word, never a dingbat and never
 * colour alone. An open deal is under way, a won one good, a lost one out of play.
 */
function dealStatusKind(status: string): StatusKind {
  if (status === 'won') return 'success';
  if (status === 'lost') return 'inactive';
  if (status === 'open') return 'pending';
  return 'neutral';
}

/** The single OP5 kind enum C00 owns; mirrored labels live in the catalogue. */
const ACTIVITY_KINDS = ['note', 'call', 'email', 'meeting', 'task'] as const;

interface DealDraft {
  contactId: string;
  title: string;
  value: string;
  currency: string;
  expectedCloseOn: string;
}

const EMPTY_DRAFT: DealDraft = { contactId: '', title: '', value: '', currency: '', expectedCloseOn: '' };

interface ActivityDraft {
  kind: string;
  /** D235 W5 (US-C01.20): an own activity type's label; '' uses the kind. */
  type?: string;
  body: string;
  reminderAt: string;
}

const EMPTY_ACTIVITY: ActivityDraft = { kind: 'note', body: '', reminderAt: '' };

export function Deals() {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const { can } = useCapabilities();

  const [board, setBoard] = useState<Board | null>(null);
  const [contacts, setContacts] = useState<Map<string, string>>(new Map());
  const [views, setViews] = useState<SavedView[]>([]);
  const [viewId, setViewId] = useState('');
  const [pipelineId, setPipelineId] = useState('');
  const [showClosed, setShowClosed] = useState(false);
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [denied, setDenied] = useState(false);
  const [writeError, setWriteError] = useState<Err | null>(null);
  const [creating, setCreating] = useState(false);
  const kept = useKeptForm(workspaceId, 'deals.new', { onAct: () => setWriteError(null) });
  const [draft, setDraft] = useKept<DealDraft>(kept, 'draft', EMPTY_DRAFT);
  const [openId, setOpenId] = useState<string | null>(null);
  const [activity, setActivity] = useState<ActivityDraft>(EMPTY_ACTIVITY);
  const [lostFor, setLostFor] = useState<string | null>(null);
  const [lostReason, setLostReason] = useState('');
  const askReason = useAskReason();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [newStage, setNewStage] = useState({ name: '', probability: '50' });
  const [newPipeline, setNewPipeline] = useState('');
  const [viewName, setViewName] = useState('');
  // D235 W3: archive filter, the edit form, the field history, the drag, and the person prefs.
  const [showArchived, setShowArchived] = useState(false);
  const [editing, setEditing] = useState<DealEdit | null>(null);
  const [history, setHistory] = useState<HistoryRow[]>([]);
  const [dragId, setDragId] = useState<string | null>(null);
  const [lostPick, setLostPick] = useState('');
  // D235 W5: the merge form (US-C01.19) and the pipeline a lead moves into (US-C01.16).
  const [merging, setMerging] = useState<{ mergedId: string; reason: string } | null>(null);
  const [leadTarget, setLeadTarget] = useState('');
  const [viewPref, setViewPref] = usePref<string>('deals.view');
  const [nextPref] = usePref<string>('deals.card_next_activity');

  const canWrite = can(CAP.dealsWrite);
  // D235 W5 (US-C01.20): the composer shows own types only when the list is not the built-in default.
  const ownTypes = (board?.activityTypes ?? []).some((ty) => !BUILT_IN_TYPE_LABELS.has(ty.label));

  const load = useCallback(async () => {
    if (workspaceId === null) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setFailed(false);
    setDenied(false);
    const [listed, savedViews, contactList] = await Promise.all([
      client.call('deals_list', {
        workspaceId,
        ...(viewId === '' ? {} : { savedViewId: viewId }),
        ...(pipelineId === '' ? {} : { pipelineId }),
        ...(showClosed ? { includeClosed: true } : {}),
        ...(showArchived ? { archived: true } : {}),
        includeTimeline: true,
      }),
      client.call('list_saved_views', { workspaceId, entityKind: 'deal' }),
      client.call('list_contacts', { workspaceId }),
    ]);
    if (isErr(listed.body)) {
      if (listed.body.error === 'permission_denied' || listed.status === 403) setDenied(true);
      else setFailed(true);
      setLoading(false);
      return;
    }
    const parsed = parseBoard(listed.body);
    if (parsed === null) {
      setFailed(true);
      setLoading(false);
      return;
    }
    setBoard(parsed);
    // The pickers degrade honestly: a refused side read leaves them empty, the board intact.
    if (!isErr(savedViews.body)) setViews(parseViews(savedViews.body));
    if (!isErr(contactList.body)) setContacts(parseContacts(contactList.body));
    setLoading(false);
  }, [client, workspaceId, viewId, pipelineId, showClosed, showArchived]);

  // `?deal=` (a search hit) opens that deal: on the board in hand, else on the board that holds it, closed and archived
  // ones too. Followed once, then used up.
  const [params, setParams] = usePageParams();
  const linked = params.get('deal');
  /** The deal the link named was not found: it is gone, or not every board could be read. */
  const [missing, setMissing] = useState<'gone' | 'unread' | null>(null);
  useEffect(() => {
    if (linked === null || board === null || loading || workspaceId === null) return undefined;
    let live = true;
    void (async () => {
      let there = board.deals.some((d) => d.id === linked);
      let unread = false;
      if (!there) {
        const places = [false, true].flatMap((archived) => board.pipelines.map((p) => ({ pipelineId: p.id, archived })));
        for (const place of places) {
          const { body } = await client.call('deals_list', { workspaceId, pipelineId: place.pipelineId, includeClosed: true, ...(place.archived ? { archived: true } : {}) });
          if (!live) return;
          const read = isErr(body) ? null : parseBoard(body);
          if (read === null) unread = true;
          const found = read?.deals.find((d) => d.id === linked);
          if (found === undefined) continue;
          there = true;
          setViewId('');
          setSearch('');
          setPipelineId(place.pipelineId);
          setShowClosed(found.status !== 'open');
          setShowArchived(place.archived);
          break;
        }
      }
      if (there) setOpenId(linked);
      setMissing(there ? null : unread ? 'unread' : 'gone');
      setParams((prev) => {
        const next = new URLSearchParams(prev);
        next.delete('deal');
        return next;
      }, { replace: true });
    })();
    return () => {
      live = false;
    };
  }, [linked, board, loading, workspaceId, client, setParams]);

  // D235 W3 (US-C01.12): the open deal's field history, read when it opens and after each write.
  useEffect(() => {
    if (openId === null || workspaceId === null) {
      setHistory([]);
      return;
    }
    let live = true;
    void client.call('deals_history', { workspaceId, dealId: openId }).then((res) => {
      if (!live) return;
      const rows = (res.body as { history?: unknown }).history;
      setHistory(!isErr(res.body) && Array.isArray(rows) ? (rows as HistoryRow[]) : []);
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, openId, board]);

  useEffect(() => {
    void load();
  }, [load]);

  /** Run a write, surface the engine's own refusal, and re-read on success. */
  const write = useCallback(
    async (action: string, input: Record<string, unknown>): Promise<Record<string, unknown> | null> => {
      if (workspaceId === null) return null;
      setWriteError(null);
      const response = await client.call(action, { workspaceId, ...input });
      if (isErr(response.body)) {
        setWriteError(response.body);
        return null;
      }
      await load();
      return response.body as unknown as Record<string, unknown>;
    },
    [client, workspaceId, load],
  );

  const create = useCallback(async () => {
    const valueMinor = toMinor(draft.value);
    const body = await write('deals_create', {
      idempotencyKey: kept.key(),
      contactId: draft.contactId,
      title: draft.title,
      valueMinor: valueMinor ?? -1,
      ...(draft.currency.trim() === '' ? {} : { currency: draft.currency.trim().toUpperCase() }),
      ...(draft.expectedCloseOn === '' ? {} : { expectedCloseOn: draft.expectedCloseOn }),
    });
    if (body !== null) setCreating(false);
  }, [write, draft, kept]);

  const markLost = useCallback(
    async (dealId: string) => {
      // D235 W3 (US-C01.17): a list entry, else the own text ("Anderer Grund" or the free mode).
      const reason = lostPick !== '' && lostPick !== '__other' ? lostPick : optionalReason(lostReason);
      const body = await write('deals_mark', {
        dealId,
        status: 'lost',
        ...(reason === undefined ? {} : { lostReason: reason }),
        idempotencyKey: newKey(),
      });
      if (body !== null) {
        setLostFor(null);
        setLostReason('');
        setLostPick('');
      }
    },
    [write, lostReason, lostPick],
  );

  /** D235 W3 (US-C01.8): save the edit form; only changed fields are sent, an unchanged form saves nothing. */
  const saveEdit = useCallback(
    async (deal: DealView) => {
      if (editing === null) return;
      const patch: Record<string, unknown> = {};
      if (editing.title.trim() !== deal.title) patch.title = editing.title;
      if (editing.contactId !== deal.contactId) patch.contactId = editing.contactId;
      const value = toMinor(editing.value);
      if (value !== null && value !== deal.valueMinor) patch.valueMinor = value;
      if (editing.expectedCloseOn !== (deal.expectedCloseOn ?? '')) patch.expectedCloseOn = editing.expectedCloseOn === '' ? null : editing.expectedCloseOn;
      const probability = Number.parseInt(editing.probability, 10);
      if (editing.probability.trim() !== '' && probability !== deal.probability) patch.probability = Number.isNaN(probability) ? -1 : probability;
      const labels = editing.labels.split(',').map((l) => l.trim()).filter((l) => l !== '');
      if (labels.join('\u0000') !== (deal.labels ?? []).join('\u0000')) patch.labels = labels;
      if (editing.source !== (deal.source ?? '')) patch.source = editing.source === '' ? null : editing.source;
      if (Object.keys(patch).length === 0) {
        setEditing(null);
        return;
      }
      const body = await write('deals_update', { dealId: deal.id, patch, idempotencyKey: newKey() });
      if (body !== null) setEditing(null);
    },
    [editing, write],
  );

  const exportCsv = useCallback(async () => {
    if (workspaceId === null) return;
    const res = await client.call('deals_list', {
      workspaceId,
      ...(pipelineId === '' ? {} : { pipelineId }),
      ...(showClosed ? { includeClosed: true } : {}),
      ...(showArchived ? { archived: true } : {}),
      format: 'csv',
    });
    if (isErr(res.body)) {
      setWriteError(res.body);
      return;
    }
    const csv = (res.body as { csv?: unknown }).csv;
    if (typeof csv === 'string') downloadText(csv, 'text/csv', 'deals.csv');
  }, [client, workspaceId, pipelineId, showClosed, showArchived]);

  /** D204: losing a deal saves at once, unless the workspace offers the optional note first. */
  const startLost = useCallback(
    (dealId: string) => {
      // D235 W5 (US-C01.17): a required reason opens the dialog too.
      if (askReason || board?.lostReasonRequired === true) {
        setLostFor(dealId);
        setLostReason('');
      } else {
        void markLost(dealId);
      }
    },
    [askReason, markLost, board],
  );

  /** A stage pick: an open stage moves, the won stage marks, the lost stage marks lost (D204). */
  const pickStage = useCallback(
    async (deal: DealView, stageId: string) => {
      const stage = board?.stages.find((s) => s.id === stageId);
      if (stage === undefined) return;
      if (stage.outcome === 'won') {
        await write('deals_mark', { dealId: deal.id, status: 'won', idempotencyKey: newKey() });
      } else if (stage.outcome === 'lost') {
        startLost(deal.id);
      } else {
        await write('deals_move', { dealId: deal.id, stageId, idempotencyKey: newKey() });
      }
    },
    [board, write, startLost],
  );

  const logActivity = useCallback(
    async (dealId: string) => {
      const reminder = activity.reminderAt === '' ? undefined : new Date(activity.reminderAt).toISOString();
      const body = await write('deals_log_activity', {
        dealId,
        ...(ownTypes ? { type: activity.type !== undefined && activity.type !== '' ? activity.type : (board?.activityTypes[0]?.label ?? '') } : { kind: activity.kind }),
        body: activity.body,
        ...(reminder === undefined ? {} : { reminderAt: reminder }),
        idempotencyKey: newKey(),
      });
      if (body !== null) setActivity(EMPTY_ACTIVITY);
    },
    [write, activity, ownTypes, board],
  );

  const saveView = useCallback(async () => {
    const body = await write('create_saved_view', {
      entityKind: 'deal',
      name: viewName,
      layout: 'board',
      filters: {
        ...(pipelineId === '' ? {} : { pipelineId }),
        ...(showClosed ? { includeClosed: true } : {}),
      },
      idempotencyKey: newKey(),
    });
    if (body !== null) setViewName('');
  }, [write, viewName, pipelineId, showClosed]);

  const errorMessage = (error: Err): string => {
    const known = [
      'contact_not_found',
      'stage_not_in_pipeline',
      'terminal_stage_use_mark',
      'deal_closed',
      'needs_fx_rate',
      'reminder_in_past',
      'invalid_activity_kind',
      'needs_quotes_module',
      'pipeline_has_no_open_stage',
      'stage_has_deals',
      'has_links',
      'merge_disabled',
      'already_merged',
    ];
    return refusalText(t, error, { own: 'deals.error', known, keys: { permission_denied: 'deals.error.permissionDenied.write' } });
  };

  /** A contact's name for the screen; a contact the list did not return reads as such, never as its id (K-38). */
  const contactName = useCallback((contactId: string): string => contacts.get(contactId) ?? t('deals.unknownContact'), [contacts, t]);

  /** The FilterBar quick-filter: a client-side find over the already-loaded board, title or contact. */
  const dealMatches = (deal: DealView): boolean => textHolds(deal.title, search) || textHolds(contactName(deal.contactId), search);

  /** D235 W3 (US-C01.13, list-deals-view): one table row per deal; `deals.columns` says which columns show. */
  const tableColumns = useMemo<TableColumn<DealView>[]>(() => {
    const stageName = (id: string) => board?.stages.find((st) => st.id === id)?.name ?? '';
    // The board's own order of its stages.
    const stageOrder = new Map((board?.stages ?? []).map((st, i) => [st.id, i]));
    const base = board?.baseCurrency ?? 'CHF';
    return [
      {
        key: 'title',
        header: t('deals.w3.col.title'),
        name: true,
        fill: true,
        value: (deal) => deal.title,
        render: (deal) => (
          <button type="button" className="link-inline" onClick={() => setOpenId((now) => (now === deal.id ? null : deal.id))}>
            {deal.title}
          </button>
        ),
      },
      { key: 'contact', header: t('deals.w3.col.contact'), value: (deal) => contactName(deal.contactId) },
      { key: 'stage', header: t('deals.w3.col.stage'), kind: 'category', value: (deal) => stageName(deal.stageId), order: (deal) => stageOrder.get(deal.stageId) ?? null },
      { key: 'value', header: t('deals.w3.col.value'), kind: 'amount', value: (deal) => ({ minor: deal.valueMinor, currency: deal.currency }) },
      { key: 'weighted', header: t('deals.w3.col.weighted'), kind: 'amount', hidden: true, value: (deal) => ({ minor: deal.weightedMinor, currency: base }) },
      { key: 'expectedClose', header: t('deals.w3.col.expectedClose'), kind: 'date', value: (deal) => deal.expectedCloseOn },
      { key: 'closedAt', header: t('deals.w3.col.closedAt'), kind: 'date', hidden: true, value: (deal) => (deal.closedAt ? bookDayOf(deal.closedAt) : null) },
      { key: 'nextTask', header: t('deals.w3.col.nextTask'), hidden: true, value: (deal) => deal.nextTask?.title ?? null },
      { key: 'status', header: t('deals.field.status'), kind: 'status', hidden: true, value: (deal) => t(`deals.status.${deal.status}`) },
      { key: 'probability', header: t('deals.field.probability'), kind: 'number', hidden: true, value: (deal) => deal.probability },
    ];
  }, [board, contactName, t]);
  const list = useTableList<DealView>({
    id: 'deals.list',
    columns: tableColumns,
    rows: board?.deals ?? [],
    keep: dealMatches,
    rowKey: (deal) => deal.id,
    loads: 'all',
    choice: { pref: 'deals.columns', of: DEAL_TABLE_COLUMNS },
  });

  if (workspaceId === null) return <NoWorkspaceState />;
  if (denied) return <PermissionDenied body={t('deals.error.permissionDenied.read')} />;

  const openDeals = board?.deals.filter((d) => d.status === 'open') ?? [];
  const selected = openId === null ? undefined : board?.deals.find((d) => d.id === openId);


  /**
   * The lost dialog (D204: opened only where the workspace asks for a reason). D235 W3 (US-C01.17): under
   * `deals.lost_reason_mode` list or list_or_free the reasons come from the workspace list; list_or_free adds
   * "Anderer Grund" with its own text; free keeps today's text field.
   */
  const lostForm = (deal: DealView) => {
    const mode = board?.lostReasonMode ?? 'free';
    const list = mode === 'free' ? [] : (board?.lostReasons ?? []);
    const showText = list.length === 0 || (mode === 'list_or_free' && lostPick === '__other');
    return (
      <form
        className="deals-lost-form"
        aria-label={t('deals.lost.label', { title: deal.title })}
        onSubmit={(e) => {
          e.preventDefault();
          void markLost(deal.id);
        }}
      >
        {list.length > 0 && (
          <Field label={t('deals.w3.reasonPick')}>
            <Select
              value={lostPick}
              onChange={setLostPick}
              options={[
                { value: '', label: '-' },
                ...list.map((r) => ({ value: r, label: r })),
                ...(mode === 'list_or_free' ? [{ value: '__other', label: t('deals.w3.reasonOther') }] : []),
              ]}
              ariaLabel={t('deals.w3.reasonPick')}
            />
          </Field>
        )}
        {showText && (
          <Field label={list.length > 0 ? t('deals.w3.reasonText') : t('deals.lost.reason')}>
            <input className="field" type="text" value={lostReason} onChange={(e) => setLostReason(e.target.value)} />
          </Field>
        )}
        <div className="deals-form-actions">
          <button type="submit" className="btn btn--secondary btn--sm">
            {t('deals.action.markLost')}
          </button>
          <button type="button" className="btn btn--ghost btn--sm" onClick={() => setLostFor(null)}>
            {t('deals.editor.discard')}
          </button>
        </div>
      </form>
    );
  };

  const card = (deal: DealView) => {
    const live = deal.status === 'open';
    return (
      <li
        key={deal.id}
        className="deals-card"
        draggable={live && canWrite}
        onDragStart={(e) => {
          e.dataTransfer.setData('text/plain', deal.id);
          setDragId(deal.id);
        }}
        onDragEnd={() => setDragId(null)}
      >
        <button type="button" className="deals-card-main" onClick={() => setOpenId(openId === deal.id ? null : deal.id)}>
          <span className="deals-card-title">{deal.title}</span>
          <span className="deals-card-contact">{contactName(deal.contactId)}</span>
          <span className="deals-card-meta">
            <span className="t-money">{formatMoney(deal.valueMinor, deal.currency)}</span>
            <span className="t-num">{deal.probability}%</span>
            {deal.status !== 'open' && (
              <Status kind={dealStatusKind(deal.status)} label={t(`deals.status.${deal.status}`)} />
            )}
            {/* D235 W5 (US-C01.15, pipe-rot): idle past the stage's rotDays. */}
            {live && deal.rotting === true && <Status kind="warn" label={t('deals.w5.idle', { days: String(deal.idleDays ?? 0) })} />}
          </span>
          {(deal.labels ?? []).length > 0 && (
            <span className="deals-card-labels">
              {(deal.labels ?? []).map((l) => (
                <span key={l} className="deals-label">
                  {l}
                </span>
              ))}
            </span>
          )}
          {live && nextPref !== 'off' && deal.nextTask !== undefined && (
            <span className="deals-card-next" aria-label={t('deals.w3.nextTask')}>
              {deal.nextTask === null
                ? t('deals.w3.nothingPlanned')
                : `${deal.nextTask.title}${deal.nextTask.dueAt !== null ? ` · ${formatDate(deal.nextTask.dueAt.slice(0, 10))}` : ''}`}
            </span>
          )}
        </button>
        {live && canWrite && (
          <div className="deals-move">
            <span>{t('deals.action.move')}</span>
            <Select
              value={deal.stageId}
              onChange={(value) => void pickStage(deal, value)}
              options={(board?.stages ?? []).map((stage) => ({ value: stage.id, label: stage.name }))}
              ariaLabel={t('deals.action.move')}
            />
          </div>
        )}
        {lostFor === deal.id && lostForm(deal)}
      </li>
    );
  };

  const column = (stage: StageView) => {
    const cards = (board?.deals ?? []).filter((deal) => deal.stageId === stage.id && dealMatches(deal));
    return (
      <section
        key={stage.id}
        className={`deals-column${dragId !== null ? ' deals-column--droppable' : ''}`}
        aria-labelledby={`deals-col-${stage.id}`}
        onDragOver={(e) => {
          if (dragId !== null) e.preventDefault();
        }}
        onDrop={(e) => {
          e.preventDefault();
          const id = e.dataTransfer.getData('text/plain') || dragId;
          setDragId(null);
          const dropped = board?.deals.find((d) => d.id === id);
          // D235 W3 (US-C01.13, list-drag): a drop is the stage picker's own call; a refusal snaps back.
          if (dropped !== undefined && dropped.stageId !== stage.id) void pickStage(dropped, stage.id);
        }}
      >
        <h2 id={`deals-col-${stage.id}`} className="deals-column-title">
          {stage.name}
          <span className="deals-count t-num">{cards.length}</span>
        </h2>
        {cards.length === 0 ? (
          <p className="deals-column-empty">{t('deals.emptyColumn')}</p>
        ) : (
          <ul className="deals-cards">{cards.map(card)}</ul>
        )}
      </section>
    );
  };

  const facets: FilterFacet[] = [
    ...((board?.pipelines.length ?? 0) > 1
      ? [
          {
            key: 'pipeline',
            label: t('deals.pipeline.label'),
            options: (board?.pipelines ?? []).map((p) => ({ value: p.id, label: p.name })),
            value: pipelineId === '' ? null : pipelineId,
            onChange: (value: string | null) => setPipelineId(value ?? ''),
          } satisfies FilterFacet,
        ]
      : []),
    ...(views.length > 0
      ? [
          {
            key: 'view',
            label: t('deals.view.label'),
            options: views.map((view) => ({ value: view.id, label: view.name })),
            value: viewId === '' ? null : viewId,
            onChange: (value: string | null) => setViewId(value ?? ''),
          } satisfies FilterFacet,
        ]
      : []),
    {
      key: 'closed',
      label: t('deals.filter.showClosed'),
      options: [{ value: '1', label: t('deals.filter.showClosed') }],
      value: showClosed ? '1' : null,
      onChange: (value) => setShowClosed(value !== null),
    },
    {
      key: 'archived',
      label: t('deals.w3.showArchived'),
      options: [{ value: '1', label: t('deals.w3.showArchived') }],
      value: showArchived ? '1' : null,
      onChange: (value) => setShowArchived(value !== null),
    },
    {
      key: 'layout',
      label: t('deals.w3.viewLabel'),
      options: [
        { value: 'board', label: t('deals.w3.viewBoard') },
        { value: 'list', label: t('deals.w3.viewList') },
      ],
      value: viewPref === 'list' ? 'list' : null,
      onChange: (value) => void setViewPref(value === 'list' ? 'list' : 'board'),
    },
  ];

  const filtersActive = search.trim() !== '' || pipelineId !== '' || viewId !== '' || showClosed || showArchived;
  const clearFilters = () => {
    setSearch('');
    setPipelineId('');
    setViewId('');
    setShowClosed(false);
    setShowArchived(false);
    list.view.clearAll();
  };

  const stageName = (id: string) => board?.stages.find((st) => st.id === id)?.name ?? '';
  const visibleCount = (board?.deals ?? []).filter(dealMatches).length;

  /** A history value for the screen: a stage or contact by its name, money in francs, a day as a date, never an id (K-38). */
  const historyValue = (field: string, value: string | null): string => {
    if (value === null || value === '') return '-';
    if (field === 'stageId') return stageName(value) || '-';
    if (field === 'contactId') return contactName(value);
    if (field === 'valueMinor') return formatMoney(Number(value), selected?.currency ?? board?.baseCurrency ?? 'CHF');
    if (field === 'probability') return `${value}%`;
    if (field === 'expectedCloseOn' || field === 'closedAt') return formatDate(bookDayOf(value));
    if (field === 'status') return t(`deals.status.${value}`);
    if (field === 'archived' || field === 'probabilityPinned') return value === 'yes' ? '✓' : '-';
    return value;
  };

  return (
    <section className="deals" aria-labelledby="deals-title">
      <SurfaceHeader
        title={t('deals.route.title')}
        titleId="deals-title"
        {...(loading || failed || board === null
          ? {}
          : viewPref === 'list' && list.view.activeCount > 0
            ? list.count
            : { count: board.deals.filter(dealMatches).length })}
        help={<SurfaceHelp surface="Deals" />}
        actions={
          canWrite ? (
            <>
              {viewPref === 'list' && <TableGear />}
              <IconButton icon="download" name={t('deals.w3.export')} context={t('deals.route.title')} onClick={() => void exportCsv()} />
              <button type="button" className="btn btn--secondary" aria-label={t('deals.settings.open')} onClick={() => setSettingsOpen(!settingsOpen)}>
                {t('deals.settings.open')}
              </button>
              <button type="button" className="btn btn--primary" onClick={() => setCreating(!creating)}>
                {t('deals.action.create')}
              </button>
            </>
          ) : viewPref === 'list' ? (
            <TableGear />
          ) : undefined
        }
      />

      <span className="deals-pill" aria-label={t('deals.weighted.label')}>
        {t('deals.weighted.label')}:{' '}
        <strong className="t-money">
          {openDeals.length === 0 || board === null ? '-' : formatMoney(board.weightedTotalMinor, board.baseCurrency)}
        </strong>
      </span>

      <FilterBar
        searchValue={search}
        onSearchChange={setSearch}
        searchLabel={t('deals.search')}
        searchPlaceholder={t('deals.search')}
        onClear={clearFilters}
        clearLabel={t('deals.filter.clear')}
        active={filtersActive}
        facets={facets}
      />

      {writeError !== null && <ErrorBanner message={errorMessage(writeError)} />}
      {missing !== null && <ErrorBanner message={t(missing === 'gone' ? 'deals.gone' : 'deals.error.transport')} />}
      {failed && <ErrorBanner message={t('deals.error.transport')} onRetry={() => void load()} />}

      {creating && canWrite && (
        <DetailDrawer
          open
          onClose={() => setCreating(false)}
          title={t('deals.action.create')}
          closeLabel={t('deals.drawer.close')}
          kept={kept}
          footer={
            <>
              <button type="button" className="btn btn--secondary" onClick={() => { kept.discard(); setCreating(false); }}>
                {t('deals.editor.discard')}
              </button>
              <button type="submit" form="deals-create-form" className="btn btn--primary">
                {t('deals.editor.save')}
              </button>
            </>
          }
        >
          {writeError !== null && <ErrorBanner message={errorMessage(writeError)} />}
          <form
            id="deals-create-form"
            className="form-stack"
            aria-label={t('deals.action.create')}
            onSubmit={(e) => {
              e.preventDefault();
              void create();
            }}
          >
            <Field label={t('deals.field.contact')}>
              <Select
                value={draft.contactId}
                onChange={(value) => setDraft({ ...draft, contactId: value })}
                options={[
                  { value: '', label: t('deals.field.contactPick') },
                  ...[...contacts.entries()].map(([id, name]) => ({ value: id, label: name })),
                ]}
                ariaLabel={t('deals.field.contact')}
              />
            </Field>
            <Field label={t('deals.field.title')}>
              <input className="field" type="text" value={draft.title} onChange={(e) => setDraft({ ...draft, title: e.target.value })} required />
            </Field>
            <div className="form-line">
              <Field label={t('deals.field.value')} size="amount">
                <input
                  className="field"
                  type="text"
                  inputMode="decimal"
                  value={draft.value}
                  placeholder="25'000.00"
                  onChange={(e) => setDraft({ ...draft, value: e.target.value })}
                  required
                />
              </Field>
              <Field label={t('deals.field.currency')} size="code">
                <input
                  className="field"
                  type="text"
                  value={draft.currency}
                  maxLength={3}
                  placeholder="CHF"
                  onChange={(e) => setDraft({ ...draft, currency: e.target.value })}
                />
              </Field>
            </div>
            <Field label={t('deals.field.expectedClose')} size="date">
              <DateField draft value={draft.expectedCloseOn || null} onChange={(iso) => setDraft({ ...draft, expectedCloseOn: iso ?? '' })} />
            </Field>
          </form>
        </DetailDrawer>
      )}

      {settingsOpen && canWrite && board !== null && (
        <DetailDrawer open onClose={() => setSettingsOpen(false)} title={t('deals.settings.title')} closeLabel={t('deals.drawer.close')}>
          <ul className="deals-settings-stages">
            {board.stages.map((stage) => (
              <li key={stage.id}>
                <span className="deals-settings-stage-name">{stage.name}</span>
                <span className="deals-settings-stage-meta t-num">
                  {stage.probability}%{stage.outcome !== null && ` · ${t(`deals.status.${stage.outcome === 'won' ? 'won' : 'lost'}`)}`}
                </span>
                {/* D235 W5 (US-C01.15, pipe-rot): days before a card here is marked idle; empty is off. */}
                {stage.outcome === null && (
                  <input
                    className="field field--code t-num"
                    type="number"
                    min={1}
                    max={3650}
                    aria-label={t('deals.w5.rotDays', { stage: stage.name })}
                    title={t('deals.w5.rotDays', { stage: stage.name })}
                    defaultValue={stage.rotDays ?? ''}
                    onBlur={(e) => {
                      const raw = e.target.value.trim();
                      const next = raw === '' ? null : Number.parseInt(raw, 10);
                      if (next === (stage.rotDays ?? null)) return;
                      void write('pipeline_stages_upsert', { pipelineId: board.pipelineId, stageId: stage.id, rotDays: next, idempotencyKey: newKey() });
                    }}
                  />
                )}
                {/* D235 W3 (US-C01.15, pipe-archive): an open stage archives; one holding open deals is refused. */}
                {stage.outcome === null && (
                  <IconButton
                    icon="hide"
                    small
                    name={t('deals.w3.archiveStage')}
                    context={stage.name}
                    onClick={() => void write('pipeline_stages_upsert', { pipelineId: board.pipelineId, stageId: stage.id, archived: true, idempotencyKey: newKey() })}
                  />
                )}
              </li>
            ))}
          </ul>
          {/* D235 W5 (US-C01.15, pipe-weighted): the pipeline sums weighted (default) or at full value. */}
          {board.pipelineId !== null && (
            <label className="check-line">
              <input
                type="checkbox"
                checked={board.pipelines.find((p) => p.id === board.pipelineId)?.weighted !== false}
                onChange={(e) => void write('pipelines_upsert', { pipelineId: board.pipelineId, weighted: e.target.checked, idempotencyKey: newKey() })}
              />
              {t('deals.w5.weighted')}
            </label>
          )}
          {board.pipelines.length > 1 && board.pipelineId !== null && (
            <IconButton
              icon="hide"
              name={t('deals.w3.archivePipeline')}
              context={board.pipelines.find((p) => p.id === board.pipelineId)?.name ?? ''}
              onClick={() => {
                void write('pipelines_upsert', { pipelineId: board.pipelineId, archived: true, idempotencyKey: newKey() }).then((b) => {
                  if (b !== null) setPipelineId('');
                });
              }}
            />
          )}
          <form
            className="form-line"
            aria-label={t('deals.w3.addPipeline')}
            onSubmit={(e) => {
              e.preventDefault();
              void write('pipelines_upsert', { name: newPipeline, idempotencyKey: newKey() }).then((b) => {
                if (b !== null) setNewPipeline('');
              });
            }}
          >
            <Field label={t('deals.w3.pipelineName')} size="name">
              <input className="field" type="text" value={newPipeline} onChange={(e) => setNewPipeline(e.target.value)} required />
            </Field>
            <button type="submit" className="btn btn--secondary btn--sm">
              {t('deals.w3.addPipeline')}
            </button>
          </form>
          <form
            className="form-line"
            aria-label={t('deals.settings.addStage')}
            onSubmit={(e) => {
              e.preventDefault();
              void (async () => {
                const body = await write('pipeline_stages_upsert', {
                  pipelineId: board.pipelineId,
                  name: newStage.name,
                  probability: Number.parseInt(newStage.probability, 10),
                  idempotencyKey: newKey(),
                });
                if (body !== null) setNewStage({ name: '', probability: '50' });
              })();
            }}
          >
            <Field label={t('deals.settings.stageName')} size="name">
              <input className="field" type="text" value={newStage.name} onChange={(e) => setNewStage({ ...newStage, name: e.target.value })} required />
            </Field>
            <Field label={t('deals.field.probability')} size="code">
              <input
                className="field"
                type="number"
                min={0}
                max={100}
                value={newStage.probability}
                onChange={(e) => setNewStage({ ...newStage, probability: e.target.value })}
              />
            </Field>
            <button type="submit" className="btn btn--secondary btn--sm">
              {t('deals.settings.addStage')}
            </button>
          </form>
          <form
            className="form-line"
            aria-label={t('deals.customization.save_view')}
            onSubmit={(e) => {
              e.preventDefault();
              void saveView();
            }}
          >
            <Field label={t('deals.customization.viewName')} size="name">
              <input className="field" type="text" value={viewName} onChange={(e) => setViewName(e.target.value)} required />
            </Field>
            <button type="submit" className="btn btn--secondary btn--sm">
              {t('deals.customization.save_view')}
            </button>
          </form>
        </DetailDrawer>
      )}

      <div className="deals-workspace">
        <div className="deals-main">
          {loading ? (
            <div className="deals-board-skeleton" role="status" aria-busy="true" aria-live="polite">
              <span className="deals-sr">{t('deals.loading')}</span>
              {[0, 1, 2].map((skeletonColumn) => (
                <div key={skeletonColumn} className="deals-skeleton-column" aria-hidden="true">
                  <span className="skeleton deals-skeleton-title" />
                  <span className="skeleton deals-skeleton-card" />
                  <span className="skeleton deals-skeleton-card" />
                </div>
              ))}
            </div>
          ) : failed ? null : showArchived && (board === null || board.deals.length === 0) ? (
            <EmptyState title={t('deals.w3.emptyArchived')} filtered={{ onClear: clearFilters }} />
          ) : board === null || board.deals.length === 0 ? (
            <EmptyState
              title={t('deals.empty')}
              hint={t('deals.emptyHint')}
              {...(canWrite ? { action: { label: t('deals.action.create'), onClick: () => setCreating(true) } } : {})}
            />
          ) : visibleCount === 0 ? (
            <EmptyState title={t('deals.w3.emptySearch')} filtered={{ onClear: clearFilters }} />
          ) : viewPref === 'list' ? (
            <DataTable list={list} />
          ) : (
            <div className="deals-board">{board.stages.map(column)}</div>
          )}
        </div>

        {selected !== undefined && (
          <section className="deals-drawer" aria-labelledby="deals-drawer-title">
          <header className="deals-drawer-head">
            <h2 id="deals-drawer-title">{selected.title}</h2>
            {canWrite && selected.status === 'open' && (
              <IconButton
                icon="edit"
                small
                name={t('deals.w3.edit')}
                context={selected.title}
                onClick={() =>
                  setEditing({
                    title: selected.title,
                    contactId: selected.contactId,
                    value: (selected.valueMinor / 100).toFixed(2),
                    expectedCloseOn: selected.expectedCloseOn ?? '',
                    probability: String(selected.probability),
                    labels: (selected.labels ?? []).join(', '),
                    source: selected.source ?? '',
                  })
                }
              />
            )}
            {canWrite && (
              <IconButton icon="copy" small name={t('deals.w3.duplicate')} context={selected.title} onClick={() => void write('deals_duplicate', { dealId: selected.id, idempotencyKey: newKey() })} />
            )}
            {canWrite && (
              <IconButton
                icon={selected.archivedAt ? 'restore' : 'hide'}
                small
                name={selected.archivedAt ? t('deals.w3.unarchive') : t('deals.w3.archive')}
                context={selected.title}
                onClick={() => {
                  void write(selected.archivedAt ? 'deals_unarchive' : 'deals_archive', { dealId: selected.id, idempotencyKey: newKey() }).then((b) => {
                    if (b !== null) setOpenId(null);
                  });
                }}
              />
            )}
            {/* D235 W5 (US-C01.19): merge, under deals.allow_merge = on. */}
            {canWrite && board?.options.allowMerge === true && selected.status === 'open' && !selected.archivedAt && (
              <IconButton icon="link" small name={t('deals.w5.merge')} context={selected.title} onClick={() => setMerging(merging === null ? { mergedId: '', reason: '' } : null)} />
            )}
            {/* D235 W5 (US-C01.11): delete, under deals.allow_delete = on; a deal with links is refused has_links. */}
            {canWrite && board?.options.allowDelete === true && (
              <IconButton
                icon="remove"
                small
                name={t('deals.w5.delete')}
                context={selected.title}
                onClick={() => {
                  if (!window.confirm(t('deals.w5.deleteConfirm', { title: selected.title }))) return;
                  void write('deals_delete', { dealId: selected.id, idempotencyKey: newKey() }).then((b) => {
                    if (b !== null) setOpenId(null);
                  });
                }}
              />
            )}
            <IconButton icon="close" small name={t('deals.drawer.close')} context={selected.title} onClick={() => setOpenId(null)} />
          </header>
          {merging !== null && canWrite && (
            <form
              className="form-line deals-merge"
              aria-label={t('deals.w5.merge')}
              onSubmit={(e) => {
                e.preventDefault();
                void write('deals_merge', { survivorId: selected.id, mergedId: merging.mergedId, reason: merging.reason, idempotencyKey: newKey() }).then((b) => {
                  if (b !== null) setMerging(null);
                });
              }}
            >
              <Field label={t('deals.w5.mergeWith')} size="name">
                <Select
                  value={merging.mergedId}
                  onChange={(value) => setMerging({ ...merging, mergedId: value })}
                  options={[
                    { value: '', label: '-' },
                    ...(board?.deals ?? [])
                      .filter((d) => d.id !== selected.id && d.contactId === selected.contactId && d.status === 'open' && !d.archivedAt)
                      .map((d) => ({ value: d.id, label: d.title })),
                  ]}
                  ariaLabel={t('deals.w5.mergeWith')}
                />
              </Field>
              <Field label={t('deals.w5.mergeReason')} size="name">
                <input className="field" type="text" value={merging.reason} onChange={(e) => setMerging({ ...merging, reason: e.target.value })} required />
              </Field>
              <button type="submit" className="btn btn--secondary btn--sm" disabled={merging.mergedId === ''}>
                {t('deals.w5.merge')}
              </button>
            </form>
          )}
          {/* D235 W5 (US-C01.16, lead-convert): a lead moves into a sales pipeline, its timeline staying on the deal. */}
          {canWrite && selected.status === 'open' && board?.pipelines.find((p) => p.id === board.pipelineId)?.isLeadInbox === true && (
            <form
              className="form-line deals-lead-move"
              aria-label={t('deals.w5.toPipeline')}
              onSubmit={(e) => {
                e.preventDefault();
                void write('deals_move', { dealId: selected.id, pipelineId: leadTarget, idempotencyKey: newKey() }).then((b) => {
                  if (b !== null) {
                    setLeadTarget('');
                    setOpenId(null);
                  }
                });
              }}
            >
              <Field label={t('deals.w5.toPipeline')} size="name">
                <Select
                  value={leadTarget}
                  onChange={setLeadTarget}
                  options={[{ value: '', label: '-' }, ...(board?.pipelines ?? []).filter((p) => p.isLeadInbox !== true).map((p) => ({ value: p.id, label: p.name }))]}
                  ariaLabel={t('deals.w5.toPipeline')}
                />
              </Field>
              <button type="submit" className="btn btn--secondary btn--sm" disabled={leadTarget === ''}>
                {t('deals.w5.convert')}
              </button>
            </form>
          )}
          <dl className="deals-drawer-facts">
            <dt>{t('deals.field.contact')}</dt>
            <dd>{contactName(selected.contactId)}</dd>
            <dt>{t('deals.field.value')}</dt>
            <dd>
              <span className="t-money">{formatMoney(selected.valueMinor, selected.currency)}</span>
              {board !== null && selected.currency !== board.baseCurrency && (
                <span className="deals-base">
                  {' ('}
                  <span className="t-money">{formatMoney(selected.valueBaseMinor, board.baseCurrency)}</span>
                  {')'}
                </span>
              )}
            </dd>
            <dt>{t('deals.field.weighted')}</dt>
            <dd>
              {board === null ? '-' : <span className="t-money">{formatMoney(selected.weightedMinor, board.baseCurrency)}</span>}
            </dd>
            <dt>{t('deals.field.status')}</dt>
            <dd>
              <Status kind={dealStatusKind(selected.status)} label={t(`deals.status.${selected.status}`)} />
              {selected.lostReason !== null && <span className="deals-lost-reason"> ({selected.lostReason})</span>}
            </dd>
            <dt>{t('deals.field.probability')}</dt>
            <dd>
              <span className="t-num">{selected.probability}%</span>
              {selected.probabilityOverridden === true && (
                <>
                  <span className="deals-pinned"> ({t('deals.w3.pinned')})</span>
                  {canWrite && selected.status === 'open' && (
                    <IconButton
                      icon="reset"
                      small
                      name={t('deals.w3.unpin')}
                      context={selected.title}
                      onClick={() => void write('deals_update', { dealId: selected.id, patch: { probability: null }, idempotencyKey: newKey() })}
                    />
                  )}
                </>
              )}
            </dd>
            {board?.options.moreFields === true && selected.source !== null && selected.source !== undefined && (
              <>
                <dt>{t('deals.w5.source')}</dt>
                <dd>{selected.source}</dd>
              </>
            )}
            {selected.expectedCloseOn !== null && (
              <>
                <dt>{t('deals.field.expectedClose')}</dt>
                <dd>{formatDate(selected.expectedCloseOn)}</dd>
              </>
            )}
            {selected.closedAt !== null && selected.closedAt !== undefined && selected.status !== 'open' && (
              <>
                <dt>{selected.status === 'won' ? t('deals.w3.closedWon') : t('deals.w3.closedLost')}</dt>
                <dd>{formatDate(bookDayOf(selected.closedAt))}</dd>
              </>
            )}
            {selected.status === 'open' && selected.nextTask !== undefined && (
              <>
                <dt>{t('deals.w3.nextTask')}</dt>
                <dd>{selected.nextTask === null ? t('deals.w3.nothingPlanned') : selected.nextTask.title}</dd>
              </>
            )}
            {selected.chain !== undefined && (selected.chain.orders.length > 0 || selected.chain.invoices.length > 0) && (
              <>
                <dt>{t('deals.w3.orders')}</dt>
                <dd>
                  <Link className="link-inline" to="/sales-orders">
                    {selected.chain.orders.map((o) => o.number ?? '-').join(', ') || '-'}
                  </Link>
                </dd>
                <dt>{t('deals.w3.invoices')}</dt>
                <dd>{selected.chain.invoices.map((i) => `${i.number ?? '-'} (${i.status})`).join(', ') || '-'}</dd>
              </>
            )}
            {selected.quoteId !== null && (
              <>
                <dt>{t('deals.field.quote')}</dt>
                {/* The quote's id is a machine value (K-38): the fact is that one exists, and the way
                    there is the Offerten list. */}
                <dd>
                  <Link className="link-inline" to="/quotes">
                    {t('deals.field.quoteLinked')}
                  </Link>
                </dd>
              </>
            )}
          </dl>
          {canWrite && (
            <div className="deals-drawer-actions">
              {selected.status === 'open' && (
                <button
                  type="button"
                  className="btn btn--secondary btn--sm"
                  onClick={() => void write('deals_mark', { dealId: selected.id, status: 'won', idempotencyKey: newKey() })}
                >
                  {t('deals.action.markWon')}
                </button>
              )}
              {selected.status === 'open' && (
                <button type="button" className="btn btn--secondary btn--sm" onClick={() => startLost(selected.id)}>
                  {t('deals.action.markLost')}
                </button>
              )}
              {selected.status !== 'open' && (
                <button
                  type="button"
                  className="btn btn--secondary btn--sm"
                  onClick={() => void write('deals_mark', { dealId: selected.id, status: 'open', idempotencyKey: newKey() })}
                >
                  {t('deals.action.reopen')}
                </button>
              )}
              {selected.quoteId === null && (
                <button
                  type="button"
                  className="btn btn--secondary btn--sm"
                  onClick={() => void write('deals_to_quote', { dealId: selected.id, idempotencyKey: newKey() })}
                >
                  {t('deals.action.to_quote')}
                </button>
              )}
            </div>
          )}
          {lostFor === selected.id && lostForm(selected)}
          {editing !== null && canWrite && (
            <form
              className="form-stack deals-edit"
              aria-label={t('deals.w3.edit')}
              onSubmit={(e) => {
                e.preventDefault();
                void saveEdit(selected);
              }}
            >
              <Field label={t('deals.field.title')}>
                <input className="field" type="text" value={editing.title} onChange={(e) => setEditing({ ...editing, title: e.target.value })} required />
              </Field>
              <Field label={t('deals.field.contact')}>
                <Select
                  value={editing.contactId}
                  onChange={(value) => setEditing({ ...editing, contactId: value })}
                  options={[...contacts.entries()].map(([id, name]) => ({ value: id, label: name }))}
                  ariaLabel={t('deals.field.contact')}
                />
              </Field>
              <div className="form-line">
                <Field label={t('deals.field.value')} size="amount">
                  <input className="field" type="text" inputMode="decimal" value={editing.value} onChange={(e) => setEditing({ ...editing, value: e.target.value })} />
                </Field>
                <Field label={t('deals.field.probability')} size="code">
                  <input className="field" type="number" min={0} max={100} value={editing.probability} onChange={(e) => setEditing({ ...editing, probability: e.target.value })} />
                </Field>
              </div>
              <Field label={t('deals.field.expectedClose')} size="date">
                <DateField draft value={editing.expectedCloseOn || null} onChange={(iso) => setEditing({ ...editing, expectedCloseOn: iso ?? '' })} />
              </Field>
              <Field label={t('deals.w3.labels')}>
                <input className="field" type="text" value={editing.labels} onChange={(e) => setEditing({ ...editing, labels: e.target.value })} />
              </Field>
              {/* D235 W5 (US-C01.10): the source under deals.more_fields = shown (the stand-in for G23's deal.more). */}
              {board?.options.moreFields === true && board.sources.length > 0 && (
                <Field label={t('deals.w5.source')} size="name">
                  <Select
                    value={editing.source}
                    onChange={(value) => setEditing({ ...editing, source: value })}
                    options={[{ value: '', label: '-' }, ...board.sources.map((src) => ({ value: src, label: src }))]}
                    ariaLabel={t('deals.w5.source')}
                  />
                </Field>
              )}
              <div className="deals-form-actions">
                <button type="submit" className="btn btn--primary btn--sm">
                  {t('deals.editor.save')}
                </button>
                <button type="button" className="btn btn--ghost btn--sm" onClick={() => setEditing(null)}>
                  {t('deals.editor.discard')}
                </button>
              </div>
            </form>
          )}
          <section className="deals-history" aria-label={t('deals.w3.timeline')}>
            <h3>{t('deals.w3.timeline')}</h3>
            {(selected.timeline ?? []).length === 0 ? (
              <p className="deals-column-empty">{t('deals.w3.noActivity')}</p>
            ) : (
              <ul className="deals-history-list">
                {(selected.timeline ?? []).map((a) => (
                  <li key={a.id}>
                    <span className="deals-history-at">{formatDate(bookDayOf(a.occurredAt))}</span> {a.body}
                  </li>
                ))}
              </ul>
            )}
          </section>
          {history.length > 0 && (
            <section className="deals-history" aria-label={t('deals.w3.history')}>
              <h3>{t('deals.w3.history')}</h3>
              <ul className="deals-history-list">
                {history.map((h, i) => (
                  <li key={`${h.at}-${i}`}>
                    <span className="deals-history-at">{formatDate(bookDayOf(h.at))}</span> {t(`deals.w3.field.${h.field}`)}: {historyValue(h.field, h.from)} {'→'} {historyValue(h.field, h.to)}
                  </li>
                ))}
              </ul>
            </section>
          )}
          {canWrite && (
            <form
              className="deals-activity"
              aria-label={t('deals.activity.label')}
              onSubmit={(e) => {
                e.preventDefault();
                void logActivity(selected.id);
              }}
            >
              <h3>{t('deals.activity.label')}</h3>
              <Field label={t('deals.activity.kind')} size="short">
                {ownTypes ? (
                  // D235 W5 (US-C01.20): own activity types from deals.activity_types; the label is sent, its kind stored.
                  <Select
                    value={activity.type !== undefined && activity.type !== '' ? activity.type : (board?.activityTypes[0]?.label ?? '')}
                    onChange={(value) => setActivity({ ...activity, type: value })}
                    options={(board?.activityTypes ?? []).map((ty) => ({ value: ty.label, label: ty.label }))}
                    ariaLabel={t('deals.activity.kind')}
                  />
                ) : (
                  <Select
                    value={activity.kind}
                    onChange={(value) => setActivity({ ...activity, kind: value })}
                    options={ACTIVITY_KINDS.map((kind) => ({ value: kind, label: t(`deals.activity.kinds.${kind}`) }))}
                    ariaLabel={t('deals.activity.kind')}
                  />
                )}
              </Field>
              <Field label={t('deals.activity.body')}>
                <textarea className="field" value={activity.body} onChange={(e) => setActivity({ ...activity, body: e.target.value })} required rows={2} />
              </Field>
              <Field label={t('deals.activity.reminder')} size="name">
                <input
                  className="field"
                  type="datetime-local"
                  value={activity.reminderAt}
                  onChange={(e) => setActivity({ ...activity, reminderAt: e.target.value })}
                />
              </Field>
              <button type="submit" className="btn btn--secondary btn--sm">
                {t('deals.activity.log')}
              </button>
            </form>
          )}
        </section>
        )}
      </div>
    </section>
  );
}
export default Deals;
