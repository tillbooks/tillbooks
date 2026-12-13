/**
 * J04, Inventory -> Cycle Counts / Inventur (`/cycle-counts`): the surface over the cycle-count /
 * stocktake sessions. The left pane lists sessions (type badge, status, freeze date, progress); the
 * right pane opens a session for count entry and variance review. A "New count" drawer opens a full
 * Inventur or a cycle count, freezing a J02 balance snapshot. Counting writes through
 * `inventory_stocktake_count`; approving and committing go through the matching verbs. On commit every
 * non-zero variance becomes an immutable OP13 / J02 movement (never a direct quantity write), so
 * on-hand stays the SUM over the ledger.
 *
 * Status and variance are shown as glyph + label, never colour alone (WCAG 2.2 AA); no new colour
 * token (design-canon). A blind session hides the book column until the session reaches review.
 *
 * A LIST NEVER OPENS ITSELF (D152 rule 5, the /bank B2 pattern). Nothing is selected on load and the
 * list takes the width; a session opens by a click (or Enter/Space on its focused row) or by a deep
 * link (`?focus=<sessionId>`), and a second click closes it. A session's actions appear only where
 * they can act (rule 2): a committed or cancelled session shows none, and "Markierte freigeben"
 * appears only while lines wait for review.
 *
 * ## BUILT ON THE SHARED UI PRIMITIVES (D118 B2, 2026-08-24)
 *
 * The variance line grid is the shared `DataTable` (frame overflow, sticky header, density and the
 * five states in one place); the book, counted and variance columns are numeric, right-aligned `.t-num`
 * cells, and the book/variance pair is dropped from the column set while a blind session is still open.
 * The page header and the primary "New count" action are the shared `SurfaceHeader`, and the create
 * overlay is the shared `DetailDrawer`, which adds the focus trap, Escape and scrim the bespoke
 * dialog-role panel lacked. The per-surface CSS that duplicated the header, the line table chrome and
 * the button set is gone; what stays is genuinely CycleCounts-specific: the master split and the session
 * picker list, the status badges, the per-session action bar, the review/committed banners, the
 * variance +/- colouring and the create form fields.
 *
 * No `Provenance` (C3): the report read model carries no created-by/created-at line to show. No
 * `ConsequenceLine` (C4): the stocktake verbs carry no engine consequence sentence to render.
 *
 * THE PERMISSION GATE HERE IS A CONVENIENCE (the standing Studio rule): capabilities fail open and the
 * engine is the real gate. Write controls disable behind `manage_master_data`; a click that slips
 * through still surfaces the engine's own `permission_denied`.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { CAP, useCapabilities } from '../../lib/capabilities';
import { useWorkspaceId } from '../../app/workspace';
import { useT } from '../../i18n';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { Field } from '../../components/Field';
import { Select } from '../../components/Select';
import { ActionFeedback } from '../../components/ActionFeedback';
import { DataTable, type DataTableColumn } from '../../components/DataTable';
import { DetailDrawer } from '../../components/DetailDrawer';
import { Modal } from '../../components/Modal';
import { ConsequenceLine } from '../../components/ConsequenceLine';
import { EmptyState, ErrorBanner, NoWorkspaceState, PermissionDenied, useSkeletonHold, refusalText } from '../../components/states';
import { OverflowMenu } from '../../components/OverflowMenu';
import { FilterBar } from '../../components/FilterBar';
import { Status, type StatusKind } from '../../components/Status';
import { formatCalendar } from '../../lib/format';
import './CycleCounts.css';
import { parseStockQty } from '../../lib/stockInput';
import { bookToday } from '../../lib/bookDay';

/** A session's and a line's state as the one `Status` word (K-22), never a bordered badge. */
const SESSION_KIND: Record<string, StatusKind> = { open: 'neutral', review: 'warn', committed: 'success', cancelled: 'inactive' };
const LINE_KIND: Record<string, StatusKind> = { pending: 'neutral', counted: 'pending', review_required: 'warn', approved: 'success' };

const SESSION_TYPES = ['full', 'cycle'] as const;
type SessionType = (typeof SESSION_TYPES)[number];

// The alertdialog role travels to the shared Modal as a prop, never as a literal attribute on the
// component, so the modal-role guard reads a bare `<Modal>` and the role lands on the div Modal owns.
const ALERT_DIALOG = 'alertdialog' as const;

/** Which governed write a confirm dialog is fronting: the statutory commit, or the discard cancel. */
type PendingWrite = 'commit' | 'cancel';

/** The J04 rejection codes with a surface-scoped message. Others fall through to the global mapping. */
const J04_ERROR_CODES = new Set([
  'stocktake_not_open',
  'uncounted_or_unapproved_lines',
  'already_committed',
  'period_locked',
  'insufficient_stock',
]);

const newKey = (): string => crypto.randomUUID();

interface SessionSummary {
  id: string;
  type: string;
  status: string;
  freezeAt: string;
  blindCount: boolean;
  progressPct: number;
  totalLines: number;
  countedLines: number;
  reviewRequiredLines: number;
}

interface Line {
  id: string;
  itemId: string;
  itemName: string | null;
  locationId: string;
  locationName: string | null;
  bookQty: number | null;
  countedQty: number | null;
  varianceQty: number | null;
  status: string;
}

interface Detail {
  session: SessionSummary & { inventarDocumentId: string | null; notes: string | null };
  lines: Line[];
  totals?: { over: number; under: number; absVariance: number; exceedingThreshold: number };
}

function num(v: unknown, fallback = 0): number {
  return typeof v === 'number' ? v : fallback;
}

function parseSession(raw: unknown): SessionSummary | null {
  if (raw === null || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'string') return null;
  return {
    id: r.id,
    type: String(r.type ?? 'full'),
    status: String(r.status ?? 'open'),
    freezeAt: String(r.freezeAt ?? ''),
    blindCount: r.blindCount === true,
    progressPct: num(r.progressPct),
    totalLines: num(r.totalLines),
    countedLines: num(r.countedLines),
    reviewRequiredLines: num(r.reviewRequiredLines),
  };
}

function parseLine(raw: unknown): Line | null {
  if (raw === null || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'string') return null;
  return {
    id: r.id,
    itemId: String(r.itemId ?? ''),
    itemName: typeof r.itemName === 'string' ? r.itemName : null,
    locationId: String(r.locationId ?? ''),
    locationName: typeof r.locationName === 'string' ? r.locationName : null,
    bookQty: typeof r.bookQty === 'number' ? r.bookQty : null,
    countedQty: typeof r.countedQty === 'number' ? r.countedQty : null,
    varianceQty: typeof r.varianceQty === 'number' ? r.varianceQty : null,
    status: String(r.status ?? 'pending'),
  };
}

interface CreateDraft {
  type: SessionType;
  freezeAt: string;
  blindCount: boolean;
  varianceQtyThreshold: string;
  variancePctThreshold: string;
  notes: string;
}
const emptyCreate = (): CreateDraft => ({
  type: 'full',
  freezeAt: bookToday(),
  blindCount: false,
  varianceQtyThreshold: '0',
  variancePctThreshold: '0',
  notes: '',
});

/** `embedded`: mounted as the Lager page's Inventur tab (area 8), the page head is the Lager head, so this one draws
 * only its action row. */
export function CycleCounts({ embedded = false }: { embedded?: boolean } = {}) {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const { can } = useCapabilities();
  const canWrite = can(CAP.manageMasterData);

  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [params, setParams] = useSearchParams();
  const focusParam = params.get('focus');
  // D152 rule 5: nothing is selected on load. Only a deep link selects before the person acts, and a
  // link that arrives while the surface is mounted (a search hit, the /w/:ws/ handover) opens too.
  const [selectedId, setSelectedId] = useState<string | null>(focusParam);
  useEffect(() => {
    if (focusParam !== null) setSelectedId(focusParam);
  }, [focusParam]);
  /**
   * The person's own choice. It retires the deep link (`?focus=` is dropped, replacing the history
   * entry), so a row they closed stays closed and following the same link again opens it again.
   */
  const choose = useCallback(
    (id: string | null) => {
      setSelectedId(id);
      if (params.has('focus')) {
        const next = new URLSearchParams(params);
        next.delete('focus');
        setParams(next, { replace: true });
      }
    },
    [params, setParams],
  );
  const [detail, setDetail] = useState<Detail | null>(null);
  const [loading, setLoading] = useState(true);
  // K-34: the list's own skeleton, never before 200ms and never for less than 300ms once shown.
  const showSkeleton = useSkeletonHold(loading);
  const [detailLoading, setDetailLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [denied, setDenied] = useState(false);
  const [writeError, setWriteError] = useState<Err | null>(null);

  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<string | null>(null);
  const [typeFilter, setTypeFilter] = useState<string | null>(null);

  const [createDrawer, setCreateDrawer] = useState(false);
  const [createDraft, setCreateDraft] = useState<CreateDraft>(emptyCreate);
  const [countInputs, setCountInputs] = useState<Record<string, string>>({});
  // The synchronous human confirm the top two approval tiers require (DESIGN C4): the commit fronts a
  // statutory Inventar filing plus permanent inventory movements, and the cancel discards an open
  // session. Neither write fires until the operator confirms in this dialog.
  const [pendingWrite, setPendingWrite] = useState<PendingWrite | null>(null);

  // §H-TENANT (critic round 2): a workspace switch does not remount the surface, so nothing chosen,
  // read or drafted in the workspace just left may survive into the next one. Reset during render
  // (React's "adjust state when a prop changes"), so no effect ever runs with the old selection
  // under the new workspace. The first workspace (null -> id at boot) is not a switch: a deep link
  // made before it resolved stays.
  // The workspace on screen NOW, for a read or a write that started under the previous one: its
  // answer is dropped (a refresh closure from before the switch would otherwise re-read the old
  // workspace and paint it under the new one).
  const liveWorkspace = useRef(workspaceId);
  liveWorkspace.current = workspaceId;
  const [shownWorkspace, setShownWorkspace] = useState(workspaceId);
  if (shownWorkspace !== workspaceId) {
    setShownWorkspace(workspaceId);
    if (shownWorkspace !== null) {
      setSelectedId(null);
      setDetail(null);
      setWriteError(null);
      setCreateDrawer(false);
      setCreateDraft(emptyCreate());
      setCountInputs({});
      setPendingWrite(null);
    }
  }

  const localError = useCallback(
    (e: Err | null): string | undefined =>
      e !== null && J04_ERROR_CODES.has(e.error) ? refusalText(t, e, { own: 'cycleCounts.errors' }) : undefined,
    [t],
  );

  // Every list read is numbered; only the latest may answer, so a read from the workspace just left
  // (or one a refresh overtook) never lands on screen.
  const listSeq = useRef(0);
  const loadList = useCallback(async () => {
    if (workspaceId === null) {
      setLoading(false);
      return;
    }
    if (liveWorkspace.current !== workspaceId) return;
    setLoading(true);
    const mine = ++listSeq.current;
    setFailed(false);
    setDenied(false);
    const res = await client.call('inventory_stocktake_list', { workspaceId });
    if (mine !== listSeq.current || liveWorkspace.current !== workspaceId) return;
    if (isErr(res.body)) {
      if (res.body.error === 'permission_denied' || res.status === 403) setDenied(true);
      else setFailed(true);
      setLoading(false);
      return;
    }
    const rows = (res.body as { sessions?: unknown }).sessions;
    const parsed = Array.isArray(rows) ? rows.map(parseSession).filter((s): s is SessionSummary => s !== null) : [];
    setSessions(parsed);
    // A session that left the list closes; nothing takes its place (D152 rule 5).
    setSelectedId((prev) => (prev !== null && parsed.some((s) => s.id === prev) ? prev : null));
    setLoading(false);
  }, [client, workspaceId]);

  // Every detail read is numbered; only the LATEST may answer into the pane. A read that a close or a
  // newer selection overtook is dropped, so the pane never shows one row under another row's pill.
  const detailSeq = useRef(0);
  const loadDetail = useCallback(
    async (id: string) => {
      if (workspaceId === null) return;
      if (liveWorkspace.current !== workspaceId) return;
      const mine = ++detailSeq.current;
      setDetailLoading(true);
      const res = await client.call('inventory_stocktake_report', { workspaceId, sessionId: id });
      if (mine !== detailSeq.current || liveWorkspace.current !== workspaceId) return;
      if (isErr(res.body)) {
        setDetail(null);
        setDetailLoading(false);
        return;
      }
      const body = res.body as Record<string, unknown>;
      const session = parseSession(body.session);
      const lines = Array.isArray(body.lines) ? body.lines.map(parseLine).filter((l): l is Line => l !== null) : [];
      const totals = body.totals as Detail['totals'];
      if (session !== null) {
        const sRaw = body.session as Record<string, unknown>;
        setDetail({
          session: { ...session, inventarDocumentId: (sRaw.inventarDocumentId as string) ?? null, notes: (sRaw.notes as string) ?? null },
          lines,
          totals,
        });
        setCountInputs({});
      }
      setDetailLoading(false);
    },
    [client, workspaceId],
  );

  useEffect(() => {
    void loadList();
  }, [loadList]);

  useEffect(() => {
    // A changed selection never shows the previous session while its own read is in flight, and a
    // close retires any read still on its way.
    detailSeq.current += 1;
    setDetail(null);
    setDetailLoading(false);
    if (selectedId !== null) void loadDetail(selectedId);
  }, [selectedId, loadDetail]);

  const refresh = useCallback(async () => {
    await loadList();
    if (liveWorkspace.current !== workspaceId) return; // the answer belongs to the workspace just left
    if (selectedId !== null) await loadDetail(selectedId);
    if (liveWorkspace.current !== workspaceId) return; // the answer belongs to the workspace just left
  }, [loadList, loadDetail, selectedId]);

  const submitCreate = useCallback(async () => {
    if (workspaceId === null) return;
    setWriteError(null);
    const res = await client.call('inventory_stocktake_create', {
      workspaceId,
      type: createDraft.type,
      freezeAt: createDraft.freezeAt,
      blindCount: createDraft.blindCount,
      varianceQtyThreshold: Number.parseInt(createDraft.varianceQtyThreshold || '0', 10),
      variancePctThreshold: Number.parseInt(createDraft.variancePctThreshold || '0', 10),
      notes: createDraft.notes.trim() === '' ? undefined : createDraft.notes.trim(),
      idempotencyKey: newKey(),
    });
    if (liveWorkspace.current !== workspaceId) return; // the answer belongs to the workspace just left
    if (isErr(res.body)) {
      setWriteError(res.body);
      return;
    }
    setCreateDrawer(false);
    setCreateDraft(emptyCreate());
    const id = (res.body as { session?: { id?: string } }).session?.id ?? null;
    await loadList();
    if (liveWorkspace.current !== workspaceId) return; // the answer belongs to the workspace just left
    if (id !== null) choose(id);
  }, [client, workspaceId, createDraft, loadList, choose]);

  const saveCount = useCallback(
    async (line: Line) => {
      if (workspaceId === null || detail === null) return;
      setWriteError(null);
      const raw = countInputs[line.id];
      // lg-mv-input: whole units; "1,5" is refused, never counted as 1.
      const n = parseStockQty(raw ?? '') ?? Number.NaN;
      if (!Number.isInteger(n) || n < 0) {
        setWriteError({ error: 'invalid_input' } as Err);
        return;
      }
      const res = await client.call('inventory_stocktake_count', {
        workspaceId,
        sessionId: detail.session.id,
        lines: [{ itemId: line.itemId, locationId: line.locationId, countedQty: n }],
        idempotencyKey: newKey(),
      });
      if (liveWorkspace.current !== workspaceId) return; // the answer belongs to the workspace just left
      if (isErr(res.body)) {
        setWriteError(res.body);
        return;
      }
      await refresh();
      if (liveWorkspace.current !== workspaceId) return; // the answer belongs to the workspace just left
    },
    [client, workspaceId, detail, countInputs, refresh],
  );

  const approveAll = useCallback(async () => {
    if (workspaceId === null || detail === null) return;
    setWriteError(null);
    const res = await client.call('inventory_stocktake_approve_lines', {
      workspaceId,
      sessionId: detail.session.id,
      lineIds: 'all_review_required',
      idempotencyKey: newKey(),
    });
    if (liveWorkspace.current !== workspaceId) return; // the answer belongs to the workspace just left
    if (isErr(res.body)) {
      setWriteError(res.body);
      return;
    }
    await refresh();
    if (liveWorkspace.current !== workspaceId) return; // the answer belongs to the workspace just left
  }, [client, workspaceId, detail, refresh]);

  const requestRecount = useCallback(
    async (line: Line) => {
      if (workspaceId === null || detail === null) return;
      setWriteError(null);
      const res = await client.call('inventory_stocktake_request_recount', {
        workspaceId,
        sessionId: detail.session.id,
        lineIds: [line.id],
        idempotencyKey: newKey(),
      });
      if (liveWorkspace.current !== workspaceId) return; // the answer belongs to the workspace just left
      if (isErr(res.body)) {
        setWriteError(res.body);
        return;
      }
      await refresh();
      if (liveWorkspace.current !== workspaceId) return; // the answer belongs to the workspace just left
    },
    [client, workspaceId, detail, refresh],
  );

  const commit = useCallback(async () => {
    if (workspaceId === null || detail === null) return;
    setWriteError(null);
    const res = await client.call('inventory_stocktake_commit', { workspaceId, sessionId: detail.session.id, idempotencyKey: newKey() });
    if (liveWorkspace.current !== workspaceId) return; // the answer belongs to the workspace just left
    if (isErr(res.body)) {
      setWriteError(res.body);
      return;
    }
    await refresh();
    if (liveWorkspace.current !== workspaceId) return; // the answer belongs to the workspace just left
  }, [client, workspaceId, detail, refresh]);

  const cancel = useCallback(async () => {
    if (workspaceId === null || detail === null) return;
    setWriteError(null);
    const res = await client.call('inventory_stocktake_cancel', { workspaceId, sessionId: detail.session.id, idempotencyKey: newKey() });
    if (liveWorkspace.current !== workspaceId) return; // the answer belongs to the workspace just left
    if (isErr(res.body)) {
      setWriteError(res.body);
      return;
    }
    await refresh();
    if (liveWorkspace.current !== workspaceId) return; // the answer belongs to the workspace just left
  }, [client, workspaceId, detail, refresh]);

  // Run the write the confirm dialog was fronting, then close the dialog. The write leaves the
  // surface ONLY from here, never from the button's first click.
  const confirmPending = useCallback(async () => {
    const write = pendingWrite;
    setPendingWrite(null);
    if (write === 'commit') await commit();
    if (liveWorkspace.current !== workspaceId) return; // the answer belongs to the workspace just left
    else if (write === 'cancel') await cancel();
    if (liveWorkspace.current !== workspaceId) return; // the answer belongs to the workspace just left
  }, [pendingWrite, commit, cancel]);

  // The ONE consequence sentence for the commit confirm (C4). No stocktake verb carries an engine
  // `dialCapability`, so ConsequenceLine renders nothing; the honest consequence is the pending
  // variance summary this surface already computes. A full count also files the statutory Inventar.
  const commitConsequence = useMemo(() => {
    if (detail === null) return '';
    const n = detail.lines.filter((l) => l.varianceQty !== null && l.varianceQty !== 0).length;
    const key = detail.session.type === 'full' ? 'cycleCounts.confirm.commitConsequenceFull' : 'cycleCounts.confirm.commitConsequenceCycle';
    return t(key, { n });
  }, [detail, t]);

  const selected = useMemo(() => sessions.find((s) => s.id === selectedId) ?? null, [sessions, selectedId]);
  const isOpenLike = detail !== null && (detail.session.status === 'open' || detail.session.status === 'review');
  const hideBook = detail !== null && detail.session.blindCount && detail.session.status === 'open';

  // The variance line grid, built from the current session detail. Book, counted and variance are
  // numeric (right-aligned tabular figures); the book/variance pair drops out of the column set while
  // a blind session is still open, so a blind counter never sees the frozen figure.
  const lineColumns = useMemo<DataTableColumn<Line>[]>(() => {
    const showBook = !hideBook;
    const cols: DataTableColumn<Line>[] = [
      { key: 'item', header: t('cycleCounts.col.item'), render: (l) => l.itemName ?? l.itemId },
      { key: 'location', header: t('cycleCounts.col.location'), render: (l) => l.locationName ?? l.locationId },
    ];
    if (showBook) {
      cols.push({ key: 'book', header: t('cycleCounts.col.book'), numeric: true, render: (l) => l.bookQty ?? '-' });
    }
    cols.push({
      key: 'counted',
      header: t('cycleCounts.col.counted'),
      numeric: true,
      render: (l) =>
        isOpenLike ? (
          <input
            className="field cc-count-input"
            type="number"
            min="0"
            aria-label={t('cycleCounts.col.counted')}
            value={countInputs[l.id] ?? (l.countedQty !== null ? String(l.countedQty) : '')}
            onChange={(e) => setCountInputs((prev) => ({ ...prev, [l.id]: e.target.value }))}
          />
        ) : (
          (l.countedQty ?? '-')
        ),
    });
    if (showBook) {
      cols.push({
        key: 'variance',
        header: t('cycleCounts.col.variance'),
        numeric: true,
        render: (l) => (
          <span className={l.varianceQty !== null && l.varianceQty < 0 ? 'cc-neg' : l.varianceQty !== null && l.varianceQty > 0 ? 'cc-pos' : undefined}>
            {l.varianceQty === null ? '-' : l.varianceQty > 0 ? `+${l.varianceQty}` : l.varianceQty}
          </span>
        ),
      });
    }
    cols.push({
      key: 'status',
      header: t('cycleCounts.col.status'),
      render: (l) => <Status kind={LINE_KIND[l.status] ?? 'neutral'} label={t(`cycleCounts.lineStatus.${l.status}`)} />,
    });
    if (isOpenLike) {
      cols.push({
        key: 'actions',
        header: t('cycleCounts.col.actions'),
        // K-21: the count's own commit stays beside its field; Nachzählen sits behind the overflow.
        render: (l) => (
          <span className="cc-row-actions">
            <button type="button" className="btn btn--secondary btn--sm" disabled={!canWrite} onClick={() => void saveCount(l)}>
              {t('cycleCounts.saveCount')}
            </button>
            {l.countedQty !== null && canWrite && (
              <OverflowMenu
                quiet
                label={t('cycleCounts.lineActions', { item: l.itemName ?? l.itemId })}
                items={[{ key: 'recount', label: t('cycleCounts.recount'), onSelect: () => void requestRecount(l) }]}
              />
            )}
          </span>
        ),
      });
    }
    return cols;
  }, [t, hideBook, isOpenLike, countInputs, canWrite, saveCount, requestRecount]);

  if (workspaceId === null) return <NoWorkspaceState body={t('cycleCounts.noWorkspace')} />;
  if (denied) return <PermissionDenied title={t('cycleCounts.title')} />;

  // D187 List A: the search and the two facets narrow the sessions.
  const needle = search.trim().toLocaleLowerCase();
  const shownSessions = sessions.filter(
    (sn) =>
      (needle === '' ||
        t(`cycleCounts.type.${sn.type}`).toLocaleLowerCase().includes(needle) ||
        formatCalendar(sn.freezeAt).toLocaleLowerCase().includes(needle)) &&
      (statusFilter === null || sn.status === statusFilter) &&
      (typeFilter === null || sn.type === typeFilter),
  );
  const clearFilters = () => {
    setSearch('');
    setStatusFilter(null);
    setTypeFilter(null);
  };
  const sessionColumns: DataTableColumn<SessionSummary>[] = [
    { key: 'type', header: t('cycleCounts.form.type'), render: (sn) => <span className="cc-li-type">{t(`cycleCounts.type.${sn.type}`)}</span> },
    { key: 'status', header: t('cycleCounts.col.status'), render: (sn) => <Status kind={SESSION_KIND[sn.status] ?? 'neutral'} label={t(`cycleCounts.status.${sn.status}`)} /> },
    { key: 'freeze', header: t('cycleCounts.freeze'), render: (sn) => formatCalendar(sn.freezeAt) },
    { key: 'progress', header: t('cycleCounts.progress'), numeric: true, render: (sn) => `${sn.progressPct}%` },
    { key: 'lines', header: t('cycleCounts.lineCount', { n: '' }).trim(), numeric: true, headerHidden: true, render: (sn) => t('cycleCounts.lineCount', { n: sn.totalLines }) },
  ];

  const newCount = (
    <button
      type="button"
      className="btn btn--primary"
      disabled={!canWrite}
      onClick={() => {
        setWriteError(null);
        setCreateDraft(emptyCreate());
        setCreateDrawer(true);
      }}
    >
      {t('cycleCounts.new')}
    </button>
  );

  return (
    <div className="cc">
      {embedded ? (
        <div className="cc__toolbar">{newCount}</div>
      ) : (
        <SurfaceHeader
          title={t('cycleCounts.title')}
          help={<SurfaceHelp surface="CycleCounts" />}
          count={showSkeleton ? undefined : shownSessions.length}
          actions={newCount}
        />
      )}

      {failed && (
        <ErrorBanner context="read" message={t('cycleCounts.error.transport')} onRetry={() => void loadList()} />
      )}

      {showSkeleton ? (
        <DataTable columns={[]} rows={[]} rowKey={() => ''} loading skeletonRows={4} />
      ) : sessions.length === 0 ? (
        <EmptyState
          title={t('cycleCounts.empty.title')}
          hint={t('cycleCounts.empty.hint')}
          {...(canWrite
            ? {
                action: {
                  label: t('cycleCounts.new'),
                  onClick: () => {
                    setWriteError(null);
                    setCreateDraft(emptyCreate());
                    setCreateDrawer(true);
                  },
                },
              }
            : {})}
        />
      ) : (
        <>
          <FilterBar
            searchValue={search}
            onSearchChange={setSearch}
            searchLabel={t('cycleCounts.search')}
            searchPlaceholder={t('cycleCounts.search')}
            facets={[
              {
                key: 'status',
                label: t('cycleCounts.col.status'),
                options: (['open', 'review', 'committed', 'cancelled'] as const).map((st) => ({ value: st, label: t(`cycleCounts.status.${st}`) })),
                value: statusFilter,
                onChange: setStatusFilter,
              },
              {
                key: 'type',
                label: t('cycleCounts.form.type'),
                options: SESSION_TYPES.map((ty) => ({ value: ty, label: t(`cycleCounts.type.${ty}`) })),
                value: typeFilter,
                onChange: setTypeFilter,
              },
            ]}
          />
          <DataTable
            columns={sessionColumns}
            rows={shownSessions}
            rowKey={(sn) => sn.id}
            caption={t('cycleCounts.listLabel')}
            isRowCurrent={(sn) => sn.id === selectedId}
            rowLabel={(sn) => `${t(`cycleCounts.type.${sn.type}`)} ${formatCalendar(sn.freezeAt)}`}
            emptyState={
              <EmptyState
                title={t('cycleCounts.emptyFiltered')}
                filtered={{ onClear: clearFilters, clearLabel: t('cycleCounts.filter.clear') }}
              />
            }
            // D187 Work through items B: the session opens in place under its row (count entry and
            // variance review need the table's full width); a deep link (`?focus=`) opens it the same way.
            expand={{
              openKey: selectedId,
              onOpenChange: (key) => choose(key),
              label: (sn) => t('cycleCounts.expandLabel', { type: t(`cycleCounts.type.${sn.type}`), date: formatCalendar(sn.freezeAt) }),
              render: () =>
                selected === null || detail === null ? null : (
                  <section className="cc-detail" aria-label={t('cycleCounts.detailLabel')}>
              <>
                <div className="cc-detail-head">
                  <div>
                    <h2 className="cc-detail-title">
                      {t(`cycleCounts.type.${detail.session.type}`)}{' '}
                      <Status kind={SESSION_KIND[detail.session.status] ?? 'neutral'} label={t(`cycleCounts.status.${detail.session.status}`)} />
                    </h2>
                    <p className="cc-muted">
                      {t('cycleCounts.freeze')}: {formatCalendar(detail.session.freezeAt)} · {t('cycleCounts.progress')}: {detail.session.progressPct}%
                    </p>
                  </div>
                  {/* D152 rule 2: the session's actions exist only while it is open or in review.
                      A committed or cancelled session shows none (they used to sit there disabled),
                      and the approve appears only while lines actually wait for it. */}
                  {/* The commit's precondition stays beside it (round-2 critic): lines over the threshold
                      need an approval before Buchen, so the sentence is visible in the open session. */}
                  {detail.session.reviewRequiredLines > 0 && (
                    <ActionFeedback
                      tone="info"
                      message={t('cycleCounts.reviewBanner', { n: detail.session.reviewRequiredLines })}
                    />
                  )}
                  {isOpenLike && (
                  <div className="cc-actions">
                    {detail.session.reviewRequiredLines > 0 && (
                      <button
                        type="button"
                        className="btn btn--secondary"
                        disabled={!canWrite}
                        onClick={() => void approveAll()}
                      >
                        {t('cycleCounts.approveAll')}
                      </button>
                    )}
                    {/* The commit writes quantity movements and has NO ledger reach
                        (`inventory_stocktake_commit`), so it is not the money tint (K-08, the C2 money
                        critic, F5). The header holds the one primary, so this is secondary; the
                        consequence confirm it opens carries the primary. */}
                    <button type="button" className="btn btn--secondary" disabled={!canWrite} onClick={() => setPendingWrite('commit')}>
                      {t('cycleCounts.commit')}
                    </button>
                    <button type="button" className="btn btn--ghost" disabled={!canWrite} onClick={() => setPendingWrite('cancel')}>
                      {t('cycleCounts.cancel')}
                    </button>
                  </div>
                  )}
                </div>

                {detail.session.status === 'committed' && (
                  <ActionFeedback
                    tone="success"
                    message={
                      t('cycleCounts.committedBanner') +
                      (detail.session.inventarDocumentId !== null ? ` · ${t('cycleCounts.inventarFiled')}` : '')
                    }
                  />
                )}

                {writeError && <ErrorBanner error={writeError} message={localError(writeError)} />}

                <DataTable
                  columns={lineColumns}
                  rows={detail.lines}
                  rowKey={(l) => l.id}
                  caption={t('cycleCounts.detailLabel')}
                  loading={detailLoading}
                  skeletonRows={3}
                  emptyState={<p className="cc-muted">{t('cycleCounts.noLines')}</p>}
                />
              </>
                  </section>
                ),
            }}
          />
        </>
      )}

      <DetailDrawer
        open={createDrawer}
        onClose={() => setCreateDrawer(false)}
        title={t('cycleCounts.form.title')}
        closeLabel={t('cycleCounts.close')}
        footer={
          <>
            <button type="button" className="btn btn--secondary" onClick={() => setCreateDrawer(false)}>
              {t('cycleCounts.close')}
            </button>
            <button type="button" className="btn btn--primary" onClick={() => void submitCreate()} disabled={!canWrite}>
              {t('cycleCounts.create')}
            </button>
          </>
        }
      >
        {writeError && <ErrorBanner error={writeError} message={localError(writeError)} />}
        <div className="form-stack">
        <Field label={t('cycleCounts.form.type')} size="short">
          <Select
            id="cc-type"
            value={createDraft.type}
            onChange={(value) => setCreateDraft({ ...createDraft, type: value as SessionType })}
            options={SESSION_TYPES.map((ty) => ({ value: ty, label: t(`cycleCounts.type.${ty}`) }))}
            ariaLabel={t('cycleCounts.form.type')}
          />
        </Field>
        <Field label={t('cycleCounts.form.freeze')} size="date">
          <input id="cc-freeze" className="field" type="date" value={createDraft.freezeAt} onChange={(e) => setCreateDraft({ ...createDraft, freezeAt: e.target.value })} />
        </Field>
        <label className="cc-check">
          <input type="checkbox" checked={createDraft.blindCount} onChange={(e) => setCreateDraft({ ...createDraft, blindCount: e.target.checked })} />
          <span>{t('cycleCounts.form.blind')}</span>
        </label>
        <div className="form-line">
        <Field label={t('cycleCounts.form.qtyThreshold')} size="code">
          <input id="cc-qt" className="field" type="number" min="0" value={createDraft.varianceQtyThreshold} onChange={(e) => setCreateDraft({ ...createDraft, varianceQtyThreshold: e.target.value })} />
        </Field>
        <Field label={t('cycleCounts.form.pctThreshold')} size="code">
          <input id="cc-pt" className="field" type="number" min="0" value={createDraft.variancePctThreshold} onChange={(e) => setCreateDraft({ ...createDraft, variancePctThreshold: e.target.value })} />
        </Field>
        </div>
        <Field label={t('cycleCounts.form.notes')} size="name">
          <input id="cc-notes" className="field" value={createDraft.notes} onChange={(e) => setCreateDraft({ ...createDraft, notes: e.target.value })} />
        </Field>
        </div>
      </DetailDrawer>

      <Modal
        open={pendingWrite !== null}
        onClose={() => setPendingWrite(null)}
        role={ALERT_DIALOG}
        title={pendingWrite === 'cancel' ? t('cycleCounts.confirm.cancelTitle') : t('cycleCounts.confirm.commitTitle')}
        closeLabel={t('cycleCounts.close')}
        describedById="cc-confirm-body"
        footer={
          <>
            <button type="button" className="btn btn--secondary" onClick={() => setPendingWrite(null)}>
              {t('cycleCounts.confirm.back')}
            </button>
            <button
              type="button"
              className={pendingWrite === 'cancel' ? 'btn btn--danger' : 'btn btn--primary'}
              onClick={() => void confirmPending()}
            >
              {pendingWrite === 'cancel' ? t('cycleCounts.cancel') : t('cycleCounts.commit')}
            </button>
          </>
        }
      >
        <div id="cc-confirm-body">
          <p className="cc-consequence">
            {pendingWrite === 'cancel' ? t('cycleCounts.confirm.cancelConsequence') : commitConsequence}
          </p>
          {/* C4 seam: the shared consequence line. It renders nothing while the stocktake verbs carry a
              null dialCapability, and lights up automatically if the engine ever adds one. The computed
              variance summary above is the operative consequence today. */}
          {pendingWrite === 'commit' && <ConsequenceLine verb="inventory_stocktake_commit" />}
        </div>
      </Modal>
    </div>
  );
}
