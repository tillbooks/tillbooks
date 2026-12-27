/**
 * J01, Inventory -> Lot & Serial Tracking (`/lot-serial-tracking`): the surface where a workspace sets
 * an item's tracking mode and then manages that item's lots (batches) and serials (units).
 *
 * Item-centric master-detail: pick a stockable item on the left; the right pane shows its tracking
 * mode (with a control to change it, disabled while on-hand is non-zero, the engine is the real gate)
 * and, depending on the mode, its Lots and/or Serials tables with a create drawer and status actions.
 * Status is glyph + label, never colour alone (WCAG 2.2 AA). No new colour token (design-canon).
 *
 * A LIST NEVER OPENS ITSELF (D152 rule 5, the /bank B2 pattern). Nothing is selected on load: the
 * detail pane holds one quiet line until an item is opened by a click (or Enter/Space on its focused
 * row) or by a deep link (`?focus=<itemId>`). A second click on the open item closes it again.
 *
 * THE PERMISSION GATE HERE IS A CONVENIENCE (the standing Studio rule): `whoami`/capabilities fail
 * open and the engine is the real gate. Write controls disable behind `manage_master_data`; a click
 * that slips through still surfaces the engine's own `permission_denied`.
 *
 * ## BUILT ON THE SHARED UI PRIMITIVES (D118 B2, 2026-08-24)
 *
 * The page header is the shared `SurfaceHeader`. The Lots and Serials detail tables are the shared
 * `DataTable` (frame overflow, sticky header, density and the empty state in one place); the on-hand
 * column is a numeric, right-aligned `.t-num` cell and an archived row dims through the `rowClassName`
 * hook. Both create overlays are the shared `DetailDrawer`, which adds the focus trap, Escape and
 * scrim the bespoke dialog-role panel lacked. The buttons are the shared `.btn` set. The
 * per-surface CSS that duplicated the tables, the drawer chrome, the button set and the page head is
 * gone; what remains is genuinely LotSerial-specific: the master-detail split, the item navigation
 * list, the mode selector, the status badges and the drawer form fields.
 *
 * The items, the lots and the serials are lists of `useTableList` (D311): each with its own columns, widths, sort and filters in
 * the page's gear. No `Provenance` (C3): the lot/serial read model carries no actor/timestamp to show.
 * No `ConsequenceLine` (C4): no J01 verb carries a dial-capability consequence sentence.
 */
import { allLots } from '../../lib/lotPages';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { usePageParams } from '../../lib/addressState';
import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { CAP, useCapabilities } from '../../lib/capabilities';
import { useWorkspaceId } from '../../app/workspace';
import { useT } from '../../i18n';
import { formatCalendar } from '../../lib/format';
import { DateField } from '../../components/DateField';
import { EmptyState, ErrorBanner, NoWorkspaceState, PermissionDenied, Skeleton, useSkeletonHold, refusalText } from '../../components/states';
import { Status, type StatusKind } from '../../components/Status';
import { DataTable } from '../../components/DataTable';
import { TableGear, useTableList, type TableColumn } from '../../components/TableList';
import { Field } from '../../components/Field';
import { Select } from '../../components/Select';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { DetailDrawer } from '../../components/DetailDrawer';
import { FilterBar } from '../../components/FilterBar';
import type { OverflowMenuItem } from '../../components/OverflowMenu';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import './LotSerial.css';

/** A lot's and a serial's state as the one `Status` word (K-22), never a bordered badge. */
const LOT_KIND: Record<string, StatusKind> = { open: 'neutral', held: 'warn', expired: 'danger', closed: 'inactive', archived: 'inactive' };
const SERIAL_KIND: Record<string, StatusKind> = {
  available: 'success',
  reserved: 'pending',
  issued: 'inactive',
  returned: 'neutral',
  scrapped: 'inactive',
  archived: 'inactive',
};

const TRACKING_MODES = ['none', 'lot', 'serial', 'lot_and_serial'] as const;
type TrackingMode = (typeof TRACKING_MODES)[number];
const LOT_STATUSES = ['open', 'held', 'expired', 'closed', 'archived'] as const;
const SERIAL_STATUSES = ['available', 'reserved', 'issued', 'returned', 'scrapped', 'archived'] as const;

/**
 * The J01 rejection codes with a surface-scoped message (`lotSerial.errors.<code>`). Kept out of the
 * shared global `errors.*` namespace so a code does not collide with another surface's wording (the
 * J00 lesson). Any code NOT here falls through to ErrorBanner's own global mapping.
 */
const J01_ERROR_CODES = new Set([
  'tracking_not_applicable',
  'tracking_mode_requires_zero_stock',
  'invalid_tracking_mode',
  'lot_number_taken',
  'serial_number_taken',
  'lot_has_balance',
  'serial_has_balance',
  'lot_reference_required',
  'lot_item_mismatch',
  'invalid_lot_status',
  'invalid_serial_status',
]);

const newKey = () => crypto.randomUUID();

interface Item {
  id: string;
  name: string;
  sku: string | null;
  trackStock: boolean;
  trackingMode: TrackingMode;
}

interface Lot {
  id: string;
  number: string;
  status: string;
  expiryDate: string | null;
  /** The stored last day is no day of the calendar (from before days were checked): shown as it is, for a person to correct. */
  dayUnreadable: boolean;
  supplierReference: string | null;
  onHand: number;
}

interface Serial {
  id: string;
  number: string;
  status: string;
  lotId: string | null;
}

function modeHasLot(mode: string): boolean {
  return mode === 'lot' || mode === 'lot_and_serial';
}
function modeHasSerial(mode: string): boolean {
  return mode === 'serial' || mode === 'lot_and_serial';
}

function parseItems(body: unknown): Item[] {
  const rows = (body as { items?: unknown })?.items;
  if (!Array.isArray(rows)) return [];
  const out: Item[] = [];
  for (const raw of rows) {
    if (raw === null || typeof raw !== 'object') continue;
    const r = raw as Record<string, unknown>;
    if (typeof r.id !== 'string' || typeof r.name !== 'string') continue;
    if (r.trackStock !== true) continue;
    const mode = typeof r.trackingMode === 'string' ? r.trackingMode : 'none';
    out.push({
      id: r.id,
      name: r.name,
      sku: typeof r.sku === 'string' && r.sku !== '' ? r.sku : null,
      trackStock: true,
      trackingMode: (TRACKING_MODES.includes(mode as TrackingMode) ? mode : 'none') as TrackingMode,
    });
  }
  return out;
}

function parseLots(body: unknown): Lot[] {
  const rows = (body as { lots?: unknown })?.lots;
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((r): r is Record<string, unknown> => r !== null && typeof r === 'object')
    .map((r) => ({
      id: String(r.id ?? ''),
      number: String(r.number ?? ''),
      status: String(r.status ?? 'open'),
      expiryDate: typeof r.expiryDate === 'string' ? r.expiryDate : null,
      dayUnreadable: Array.isArray(r.invalidDays) && r.invalidDays.includes('expiryDate'),
      supplierReference: typeof r.supplierReference === 'string' ? r.supplierReference : null,
      onHand: typeof r.onHand === 'number' ? r.onHand : 0,
    }));
}

function parseSerials(body: unknown): Serial[] {
  const rows = (body as { serials?: unknown })?.serials;
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((r): r is Record<string, unknown> => r !== null && typeof r === 'object')
    .map((r) => ({
      id: String(r.id ?? ''),
      number: String(r.number ?? ''),
      status: String(r.status ?? 'available'),
      lotId: typeof r.lotId === 'string' ? r.lotId : null,
    }));
}

interface LotDraft {
  number: string;
  expiryDate: string;
  supplierReference: string;
}
const EMPTY_LOT: LotDraft = { number: '', expiryDate: '', supplierReference: '' };

interface SerialDraft {
  numbers: string;
  lotId: string;
}
const EMPTY_SERIAL: SerialDraft = { numbers: '', lotId: '' };

const byId = (row: { id: string }) => row.id;

/** The lots of one item. An archived one dims down the whole row; its state is a glyph and a word, never colour alone. */
function LotTable({ lots, rowActions }: { lots: readonly Lot[]; rowActions: ((l: Lot) => OverflowMenuItem[]) | undefined }) {
  const t = useT();
  const columns = useMemo<TableColumn<Lot>[]>(
    () => [
      { key: 'number', name: true, header: t('lotSerial.lots.col.number'), value: (l) => l.number, render: (l) => <span className="ls-code">{l.number}</span> },
      {
        key: 'status',
        header: t('lotSerial.lots.col.status'),
        kind: 'status',
        value: (l) => t(`lotSerial.lotStatus.${l.status}`),
        render: (l) => <Status kind={LOT_KIND[l.status] ?? 'neutral'} label={t(`lotSerial.lotStatus.${l.status}`)} />,
      },
      { key: 'expiry', header: t('lotSerial.lots.col.expiry'), kind: 'date', value: (l) => (l.dayUnreadable ? null : l.expiryDate), render: (l) => (l.dayUnreadable && l.expiryDate !== null ? <Status kind="warn" label={t('lotSerial.lots.dayUnreadable', { text: l.expiryDate })} /> : l.expiryDate === null ? null : formatCalendar(l.expiryDate)) },
      { key: 'supplier', header: t('lotSerial.lots.field.supplier'), value: (l) => l.supplierReference, hidden: true },
      { key: 'onHand', header: t('lotSerial.lots.col.onHand'), kind: 'number', value: (l) => l.onHand },
    ],
    [t],
  );
  const list = useTableList<Lot>({ id: 'lots', name: t('lotSerial.lots.title'), columns, rows: lots, rowKey: byId, loads: 'all' });
  return (
    <DataTable
      list={list}
      caption={t('lotSerial.lots.title')}
      rowClassName={(l) => (l.status === 'archived' ? 'ls-archived' : undefined)}
      rowActions={rowActions}
      rowActionsLabel={(l) => t('lotSerial.rowActions', { number: l.number })}
      emptyState={<p className="ls-muted">{t('lotSerial.lots.empty')}</p>}
    />
  );
}

/** The serial numbers of one item; the lot one came in, where the item keeps both. */
function SerialTable({ serials, lots, rowActions }: { serials: readonly Serial[]; lots: readonly Lot[]; rowActions: ((s: Serial) => OverflowMenuItem[]) | undefined }) {
  const t = useT();
  const columns = useMemo<TableColumn<Serial>[]>(() => {
    const lotNumber = new Map(lots.map((l) => [l.id, l.number]));
    return [
      { key: 'number', name: true, header: t('lotSerial.serials.col.number'), value: (s) => s.number, render: (s) => <span className="ls-code">{s.number}</span> },
      {
        key: 'status',
        header: t('lotSerial.serials.col.status'),
        kind: 'status',
        value: (s) => t(`lotSerial.serialStatus.${s.status}`),
        render: (s) => <Status kind={SERIAL_KIND[s.status] ?? 'neutral'} label={t(`lotSerial.serialStatus.${s.status}`)} />,
      },
      ...(lots.length === 0 ? [] : [{ key: 'lot', header: t('lotSerial.serials.field.lot'), value: (s: Serial) => (s.lotId === null ? null : (lotNumber.get(s.lotId) ?? null)), hidden: true }]),
    ];
  }, [t, lots]);
  const list = useTableList<Serial>({ id: 'serials', name: t('lotSerial.serials.title'), columns, rows: serials, rowKey: byId, loads: 'all' });
  return (
    <DataTable
      list={list}
      caption={t('lotSerial.serials.title')}
      rowClassName={(s) => (s.status === 'archived' ? 'ls-archived' : undefined)}
      rowActions={rowActions}
      rowActionsLabel={(s) => t('lotSerial.rowActions', { number: s.number })}
      emptyState={<p className="ls-muted">{t('lotSerial.serials.empty')}</p>}
    />
  );
}

/** `embedded`: mounted under the Lager page's Lagerorte und Chargen tab (area 8), headed by a sub-title of its own. */
export function LotSerial({ embedded = false }: { embedded?: boolean } = {}) {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const { can } = useCapabilities();
  const canWrite = can(CAP.manageMasterData);

  const [items, setItems] = useState<Item[]>([]);
  const [params, setParams] = usePageParams();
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
  const [lots, setLots] = useState<Lot[]>([]);
  const [serials, setSerials] = useState<Serial[]>([]);
  const [loading, setLoading] = useState(true);
  // K-34: the skeleton appears only after 200ms and stays at least 300ms once shown.
  const showSkeleton = useSkeletonHold(loading);
  const [detailLoading, setDetailLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [denied, setDenied] = useState(false);
  const [writeError, setWriteError] = useState<Err | null>(null);

  const [search, setSearch] = useState('');
  const [modeFilter, setModeFilter] = useState<string | null>(null);

  const [lotDrawer, setLotDrawer] = useState(false);
  const [lotDraft, setLotDraft] = useState<LotDraft>(EMPTY_LOT);
  const [serialDrawer, setSerialDrawer] = useState(false);
  const [serialDraft, setSerialDraft] = useState<SerialDraft>(EMPTY_SERIAL);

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
      setLots([]);
      setSerials([]);
      setWriteError(null);
      setLotDrawer(false);
      setLotDraft(EMPTY_LOT);
      setSerialDrawer(false);
      setSerialDraft(EMPTY_SERIAL);
    }
  }

  const selected = useMemo(() => items.find((i) => i.id === selectedId) ?? null, [items, selectedId]);

  const localError = useCallback(
    (e: Err | null): string | undefined =>
      e !== null && J01_ERROR_CODES.has(e.error) ? refusalText(t, e, { own: 'lotSerial.errors' }) : undefined,
    [t],
  );

  // Every list read is numbered; only the latest may answer, so a read from the workspace just left
  // (or one a refresh overtook) never lands on screen.
  const listSeq = useRef(0);
  const loadItems = useCallback(async () => {
    if (workspaceId === null) {
      setLoading(false);
      return;
    }
    if (liveWorkspace.current !== workspaceId) return;
    setLoading(true);
    const mine = ++listSeq.current;
    setFailed(false);
    setDenied(false);
    const listed = await client.call('list_items', { workspaceId });
    if (mine !== listSeq.current || liveWorkspace.current !== workspaceId) return;
    if (isErr(listed.body)) {
      if (listed.body.error === 'permission_denied' || listed.status === 403) setDenied(true);
      else setFailed(true);
      setLoading(false);
      return;
    }
    const parsed = parseItems(listed.body);
    setItems(parsed);
    // An item that left the list closes; nothing takes its place (D152 rule 5).
    setSelectedId((prev) => (prev !== null && parsed.some((i) => i.id === prev) ? prev : null));
    setLoading(false);
  }, [client, workspaceId]);

  // Every detail read is numbered; only the LATEST may answer into the pane. A read that a close or a
  // newer selection overtook is dropped, so the pane never shows one item under another item's pill.
  const detailSeq = useRef(0);
  const loadDetail = useCallback(
    async (item: Item) => {
      if (workspaceId === null) return;
      if (liveWorkspace.current !== workspaceId) return;
      const mine = ++detailSeq.current;
      setDetailLoading(true);
      const calls: Promise<unknown>[] = [];
      if (modeHasLot(item.trackingMode)) {
        calls.push(
          allLots(client, { workspaceId, itemId: item.id, includeArchived: true }).then((r) => {
            if (mine !== detailSeq.current || liveWorkspace.current !== workspaceId) return;
            setLots(isErr(r.body) ? [] : parseLots(r.body));
          }),
        );
      } else {
        setLots([]);
      }
      if (modeHasSerial(item.trackingMode)) {
        calls.push(
          client.call('serial_list', { workspaceId, itemId: item.id, includeArchived: true }).then((r) => {
            if (mine !== detailSeq.current || liveWorkspace.current !== workspaceId) return;
            setSerials(isErr(r.body) ? [] : parseSerials(r.body));
          }),
        );
      } else {
        setSerials([]);
      }
      await Promise.all(calls);
      if (mine !== detailSeq.current || liveWorkspace.current !== workspaceId) return;
      setDetailLoading(false);
    },
    [client, workspaceId],
  );

  useEffect(() => {
    void loadItems();
  }, [loadItems]);

  useEffect(() => {
    if (selected !== null) void loadDetail(selected);
    else {
      detailSeq.current += 1;
      setLots([]);
      setSerials([]);
      setDetailLoading(false);
    }
  }, [selected, loadDetail]);

  const write = useCallback(
    async (action: string, input: Record<string, unknown>): Promise<boolean> => {
      if (workspaceId === null) return false;
      setWriteError(null);
      const response = await client.call(action, { workspaceId, ...input });
      if (liveWorkspace.current !== workspaceId) return false; // the answer belongs to the workspace just left
      if (isErr(response.body)) {
        setWriteError(response.body);
        return false;
      }
      await loadItems();
      if (liveWorkspace.current !== workspaceId) return false; // the answer belongs to the workspace just left
      if (selected !== null) await loadDetail(selected);
      if (liveWorkspace.current !== workspaceId) return false; // the answer belongs to the workspace just left
      return true;
    },
    [client, workspaceId, loadItems, loadDetail, selected],
  );

  const setMode = useCallback(
    async (mode: TrackingMode) => {
      if (selected === null) return;
      await write('item_set_tracking_mode', { itemId: selected.id, mode, idempotencyKey: newKey() });
      if (liveWorkspace.current !== workspaceId) return; // the answer belongs to the workspace just left
    },
    [write, selected],
  );

  const submitLot = useCallback(async () => {
    if (selected === null) return;
    const ok = await write('lot_create', {
      itemId: selected.id,
      number: lotDraft.number.trim(),
      expiryDate: lotDraft.expiryDate.trim() === '' ? undefined : lotDraft.expiryDate.trim(),
      supplierReference: lotDraft.supplierReference.trim() === '' ? undefined : lotDraft.supplierReference.trim(),
      idempotencyKey: newKey(),
    });
    if (liveWorkspace.current !== workspaceId) return; // the answer belongs to the workspace just left
    if (ok) {
      setLotDrawer(false);
      setLotDraft(EMPTY_LOT);
    }
  }, [write, selected, lotDraft]);

  const submitSerial = useCallback(async () => {
    if (selected === null) return;
    const numbers = serialDraft.numbers
      .split(/[\n,]/)
      .map((n) => n.trim())
      .filter((n) => n.length > 0);
    if (numbers.length === 0) return;
    const lotId = serialDraft.lotId === '' ? undefined : serialDraft.lotId;
    const ok =
      numbers.length === 1
        ? await write('serial_create', { itemId: selected.id, number: numbers[0], lotId, idempotencyKey: newKey() })
        : await write('serial_create_bulk', { itemId: selected.id, numbers, lotId, idempotencyKey: newKey() });
    if (liveWorkspace.current !== workspaceId) return; // the answer belongs to the workspace just left
    if (ok) {
      setSerialDrawer(false);
      setSerialDraft(EMPTY_SERIAL);
    }
  }, [write, selected, serialDraft]);

  const itemColumns = useMemo<TableColumn<Item>[]>(
    () => [
      { key: 'name', name: true, header: t('lotSerial.col.item'), value: (i) => i.name, render: (i) => <span className="ls-item-name">{i.name}</span> },
      { key: 'sku', header: t('lotSerial.col.sku'), value: (i) => i.sku, hidden: true },
      { key: 'mode', header: t('lotSerial.modeLabel'), kind: 'category', value: (i) => t(`lotSerial.mode.${i.trackingMode}`), render: (i) => <span className="ls-tag">{t(`lotSerial.mode.${i.trackingMode}`)}</span> },
    ],
    [t],
  );
  const needle = search.trim().toLocaleLowerCase();
  const keep = useCallback((i: Item) => (needle === '' || i.name.toLocaleLowerCase().includes(needle)) && (modeFilter === null || i.trackingMode === modeFilter), [needle, modeFilter]);
  const list = useTableList<Item>({ id: 'lot-items', name: t('lotSerial.listLabel'), columns: itemColumns, rows: items, rowKey: byId, loads: 'all', keep });

  if (workspaceId === null) return <NoWorkspaceState body={t('lotSerial.noWorkspace')} />;
  if (denied) return <PermissionDenied title={t('lotSerial.title')} />;

  const activeLots = lots.filter((l) => l.status !== 'archived');
  const clearFilters = () => {
    setSearch('');
    setModeFilter(null);
  };

  // K-21: every status change and the archive sit behind the row's one overflow, archive last.
  // An archived one has its way back only: goods of an older book can still lie in it, blocked.
  const lotActions = (l: Lot) => [
    ...LOT_STATUSES.filter((s) => (l.status === 'archived' ? s === 'open' : s !== 'archived' && s !== l.status)).map((s) => ({
      key: s,
      label: t('lotSerial.statusTo', { status: t(`lotSerial.lotStatus.${s}`) }),
      onSelect: () => void write('lot_set_status', { lotId: l.id, status: s, idempotencyKey: newKey() }),
    })),
    ...(l.status === 'archived' ? [] : [{ key: 'archive', label: t('lotSerial.archive'), danger: true, onSelect: () => void write('lot_archive', { lotId: l.id, idempotencyKey: newKey() }) }]),
  ];

  const serialActions = (s: Serial) => [
    ...SERIAL_STATUSES.filter((st) => (s.status === 'archived' ? st === 'available' : st !== 'archived' && st !== s.status)).map((st) => ({
      key: st,
      label: t('lotSerial.statusTo', { status: t(`lotSerial.serialStatus.${st}`) }),
      onSelect: () => void write('serial_set_status', { serialId: s.id, status: st, idempotencyKey: newKey() }),
    })),
    ...(s.status === 'archived' ? [] : [{ key: 'archive', label: t('lotSerial.archive'), danger: true, onSelect: () => void write('serial_archive', { serialId: s.id, idempotencyKey: newKey() }) }]),
  ];

  return (
    <div className="ls">
      {embedded ? (
        <h2 className="ls__subtitle">{t('lotSerial.title')}</h2>
      ) : (
        <SurfaceHeader title={t('lotSerial.title')} help={<SurfaceHelp surface="LotSerial" />} {...(showSkeleton ? {} : list.count)} actions={<TableGear />} />
      )}

      {failed && <ErrorBanner context="read" message={t('lotSerial.error.transport')} onRetry={() => void loadItems()} />}

      {showSkeleton ? (
        <Skeleton rows={4} height={36} />
      ) : items.length === 0 ? (
        <EmptyState title={t('lotSerial.empty.title')} hint={t('lotSerial.empty.hint')} action={{ to: '/items', label: t('stock.empty_cta') }} />
      ) : (
        <>
          <FilterBar
            searchValue={search}
            onSearchChange={setSearch}
            searchLabel={t('lotSerial.search')}
            searchPlaceholder={t('lotSerial.search')}
            // The heads filter by it; here it stands while they are switched off.
            facets={list.view.enabled ? undefined : [
              {
                key: 'mode',
                label: t('lotSerial.modeLabel'),
                options: TRACKING_MODES.map((m) => ({ value: m, label: t(`lotSerial.mode.${m}`) })),
                value: modeFilter,
                onChange: setModeFilter,
              },
            ]}
          />
          <DataTable
            list={list}
            caption={t('lotSerial.listLabel')}
            isRowCurrent={(i) => i.id === selectedId}
            rowLabel={(i) => i.name}
            emptyState={
              <EmptyState
                title={t('lotSerial.emptyFiltered')}
                filtered={{ onClear: clearFilters, clearLabel: t('lotSerial.filter.clear') }}
              />
            }
            // D187 Work through items B: the item opens in place under its row (its tracking mode, its
            // lots and its serials); a deep link (`?focus=`) opens it the same way.
            expand={{
              openKey: selectedId,
              onOpenChange: (key) => choose(key),
              label: (i) => t('lotSerial.expandLabel', { name: i.name }),
              name: (i) => i.name,
              render: () =>
                selected === null ? null : (
                  <section className="ls-detail" aria-label={t('lotSerial.detailLabel')}>
              <>
                <div className="ls-mode">
                  <h2 className="ls-detail-title">{selected.name}</h2>
                  <div className="ls-field-inline">
                    <span>{t('lotSerial.modeLabel')}</span>
                    <Select
                      id="ls-mode-select"
                      value={selected.trackingMode}
                      disabled={!canWrite}
                      onChange={(value) => void setMode(value as TrackingMode)}
                      options={TRACKING_MODES.map((m) => ({ value: m, label: t(`lotSerial.mode.${m}`) }))}
                      ariaLabel={t('lotSerial.modeLabel')}
                    />
                  </div>
                </div>
                {writeError && !lotDrawer && !serialDrawer && (
                  <ErrorBanner error={writeError} message={localError(writeError)} />
                )}

                {selected.trackingMode === 'none' ? (
                  <p className="ls-muted">{t('lotSerial.notTracked')}</p>
                ) : detailLoading ? (
                  <Skeleton rows={3} height={36} />
                ) : (
                  <>
                    {modeHasLot(selected.trackingMode) && (
                      <section className="ls-section">
                        <div className="ls-subhead">
                          <h3 className="ls-h3">{t('lotSerial.lots.title')}</h3>
                          <button
                            type="button"
                            className="btn btn--primary"
                            onClick={() => {
                              setWriteError(null);
                              setLotDraft(EMPTY_LOT);
                              setLotDrawer(true);
                            }}
                            disabled={!canWrite}
                          >
                            {t('lotSerial.lots.new')}
                          </button>
                        </div>
                        <LotTable lots={lots} rowActions={canWrite ? lotActions : undefined} />
                      </section>
                    )}

                    {modeHasSerial(selected.trackingMode) && (
                      <section className="ls-section">
                        <div className="ls-subhead">
                          <h3 className="ls-h3">{t('lotSerial.serials.title')}</h3>
                          <button
                            type="button"
                            className="btn btn--secondary"
                            onClick={() => {
                              setWriteError(null);
                              setSerialDraft(EMPTY_SERIAL);
                              setSerialDrawer(true);
                            }}
                            disabled={!canWrite}
                          >
                            {t('lotSerial.serials.new')}
                          </button>
                        </div>
                        <SerialTable serials={serials} lots={lots} rowActions={canWrite ? serialActions : undefined} />
                      </section>
                    )}
                  </>
                )}
              </>
                  </section>
                ),
            }}
          />
        </>
      )}

      {lotDrawer && selected !== null && (
        <DetailDrawer
          open
          onClose={() => setLotDrawer(false)}
          title={t('lotSerial.lots.form.title')}
          closeLabel={t('lotSerial.cancel')}
          footer={
            <>
              <button type="button" className="btn btn--secondary" onClick={() => setLotDrawer(false)}>
                {t('lotSerial.cancel')}
              </button>
              <button type="button" className="btn btn--primary" onClick={() => void submitLot()} disabled={!canWrite}>
                {t('lotSerial.save')}
              </button>
            </>
          }
        >
          {writeError && <ErrorBanner error={writeError} message={localError(writeError)} />}
          <div className="form-stack">
          <Field label={t('lotSerial.lots.field.number')} size="short">
            <input className="field" maxLength={60} value={lotDraft.number} onChange={(e) => setLotDraft({ ...lotDraft, number: e.target.value })} />
          </Field>
          <Field label={t('lotSerial.lots.field.expiry')} size="date">
            <DateField draft value={lotDraft.expiryDate || null} onChange={(iso) => setLotDraft({ ...lotDraft, expiryDate: iso ?? '' })} />
          </Field>
          <Field label={t('lotSerial.lots.field.supplier')} size="name">
            <input className="field" value={lotDraft.supplierReference} onChange={(e) => setLotDraft({ ...lotDraft, supplierReference: e.target.value })} />
          </Field>
          </div>
        </DetailDrawer>
      )}

      {serialDrawer && selected !== null && (
        <DetailDrawer
          open
          onClose={() => setSerialDrawer(false)}
          title={t('lotSerial.serials.form.title')}
          closeLabel={t('lotSerial.cancel')}
          footer={
            <>
              <button type="button" className="btn btn--secondary" onClick={() => setSerialDrawer(false)}>
                {t('lotSerial.cancel')}
              </button>
              <button type="button" className="btn btn--primary" onClick={() => void submitSerial()} disabled={!canWrite}>
                {t('lotSerial.save')}
              </button>
            </>
          }
        >
          {writeError && <ErrorBanner error={writeError} message={localError(writeError)} />}
          <div className="form-stack">
          <Field label={t('lotSerial.serials.field.numbers')} explain="manySerials" size="full">
            <textarea
              className="field"
              rows={4}
              value={serialDraft.numbers}
              onChange={(e) => setSerialDraft({ ...serialDraft, numbers: e.target.value })}
            />
          </Field>
          {selected.trackingMode === 'lot_and_serial' && (
            <Field label={t('lotSerial.serials.field.lot')} size="short">
              <Select
                value={serialDraft.lotId}
                onChange={(value) => setSerialDraft({ ...serialDraft, lotId: value })}
                options={[
                  { value: '', label: t('lotSerial.serials.field.noLot') },
                  ...activeLots.map((l) => ({ value: l.id, label: l.number })),
                ]}
                ariaLabel={t('lotSerial.serials.field.lot')}
              />
            </Field>
          )}
          </div>
        </DetailDrawer>
      )}
    </div>
  );
}
