/**
 * J00, Inventory -> Warehouses & Locations (`/warehouses`): the master surface where a workspace's
 * warehouses and their nested location tree live, so every stock movement can carry an explicit,
 * hierarchical location and on-hand can be read per location.
 *
 * Master-detail: the left pane lists warehouses (code, name, default badge, active); selecting one
 * loads its location tree on the right, plus its on-hand-by-location breakdown from
 * `inventory_balance_by_location`. Create/edit happen in a right-hand drawer. Status is glyph + label,
 * never colour alone (WCAG 2.2 AA). No new colour token (design-canon).
 *
 * A LIST NEVER OPENS ITSELF (D152 rule 5, the /bank B2 pattern). Nothing is selected on load and the
 * list takes the width; a warehouse opens by a click on its row, Enter or Space on the focused row, or
 * a deep link (`?focus=<warehouseId>`). A second click on the open row closes it again.
 *
 * ## BUILT ON THE SHARED UI PRIMITIVES (D118 B2, 2026-08-24)
 *
 * The three tables (the warehouse master list, the location tree, the on-hand-by-location breakdown)
 * are the shared `DataTable` now (frame overflow, sticky header, density and the five states in one
 * place), instead of a bespoke `<ul>` of buttons and two hand-rolled `<table>`s. The page header is
 * the shared `SurfaceHeader`, the two create/edit overlays are the shared `DetailDrawer`, and the
 * archive confirm is the shared `Modal` alertdialog. The per-surface CSS that duplicated all of that
 * is gone; what remains in Warehouses.css is genuinely surface-specific (the master-detail layout, the
 * location/default badges, the mono code cell, the drawer form fields).
 *
 * There is no FilterBar: this surface has no search box, only a show-archived toggle, and the B2 rule
 * is not to invent a search row that never existed. The toggle sits in the header action slot.
 *
 * THE PERMISSION GATE HERE IS A CONVENIENCE (the standing Studio rule): `whoami`/capabilities fail
 * open and the engine is the real gate. Write controls disable behind `manage_master_data`; a click
 * that slips through still surfaces the engine's own `permission_denied`.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { usePageParams } from '../../lib/addressState';
import { useClient } from '../../lib/client-context';
import { useKept, useKeptForm } from '../../lib/useKeptForm';
import { isErr, type Err } from '../../lib/client';
import { CAP, useCapabilities } from '../../lib/capabilities';
import { useWorkspaceId } from '../../app/workspace';
import { useT } from '../../i18n';
import { EmptyState, ErrorBanner, NoWorkspaceState, PermissionDenied, Skeleton, useSkeletonHold, refusalText } from '../../components/states';
import { OverflowMenu, type OverflowMenuItem } from '../../components/OverflowMenu';
import { Status } from '../../components/Status';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { Field } from '../../components/Field';
import { Select } from '../../components/Select';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { FilterBar } from '../../components/FilterBar';
import { DataTable } from '../../components/DataTable';
import { TableGear, useTableList, type TableColumn } from '../../components/TableList';
import { DetailDrawer } from '../../components/DetailDrawer';
import { Modal } from '../../components/Modal';
import { orEmptied } from '../../lib/emptied';
import './Warehouses.css';

const LOCATION_TYPES = ['zone', 'aisle', 'shelf', 'bin', 'staging', 'other'] as const;
type LocationType = (typeof LOCATION_TYPES)[number];

/** The archive confirm is a consequential dialog. Held as a value so the Modal role travels as a
 *  prop, not a literal attribute on the component (the modal-role source guard). */
const ALERT_DIALOG = 'alertdialog' as const;

/**
 * The J00 rejection codes with a surface-scoped message (`warehouses.errors.<code>`). Kept out of the
 * shared global `errors.*` namespace so a code like `duplicate_code` does not collide with another
 * surface's wording. Any code NOT here (permission_denied, invalid_input, ...) falls through to
 * ErrorBanner's own global mapping.
 */
const J00_ERROR_CODES = new Set([
  'invalid_code',
  'duplicate_code',
  'parent_warehouse_mismatch',
  'location_cycle',
  'location_has_stock',
  'location_in_use',
  'cannot_archive_default',
  'warehouse_archived',
  'location_archived',
  'invalid_location_type',
  'max_depth_exceeded',
]);

const newKey = () => crypto.randomUUID();
const warehouseKey = (w: Warehouse): string => w.id;
const balanceKey = (r: BalanceRow): string => `${r.itemId}-${r.locationId}`;

export interface Warehouse {
  id: string;
  code: string;
  name: string;
  description: string | null;
  city: string | null;
  isDefault: boolean;
  active: boolean;
}

export interface LocationNode {
  id: string;
  code: string | null;
  name: string;
  locationType: string | null;
  description?: string | null;
  depth: number;
  isDefaultForWarehouse: boolean;
  active: boolean;
  children: LocationNode[];
}

interface BalanceRow {
  itemId: string;
  itemName: string;
  locationId: string;
  locationCode: string | null;
  locationName: string;
  qty: number;
}

function parseWarehouses(body: unknown): Warehouse[] | null {
  const rows = (body as { warehouses?: unknown })?.warehouses;
  if (!Array.isArray(rows)) return null;
  const out: Warehouse[] = [];
  for (const raw of rows) {
    if (raw === null || typeof raw !== 'object') return null;
    const w = raw as Record<string, unknown>;
    if (typeof w.id !== 'string' || typeof w.code !== 'string' || typeof w.name !== 'string') return null;
    out.push({
      id: w.id,
      code: w.code,
      name: w.name,
      description: typeof w.description === 'string' ? w.description : null,
      city: typeof w.city === 'string' ? w.city : null,
      isDefault: w.isDefault === true,
      active: w.active === true,
    });
  }
  return out;
}

function parseTree(body: unknown): LocationNode[] {
  const roots = (body as { tree?: unknown })?.tree;
  return Array.isArray(roots) ? (roots.filter((n) => n !== null && typeof n === 'object') as LocationNode[]) : [];
}

function parseBalance(body: unknown): BalanceRow[] {
  const rows = (body as { rows?: unknown })?.rows;
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((r): r is Record<string, unknown> => r !== null && typeof r === 'object')
    .map((r) => ({
      itemId: String(r.itemId ?? ''),
      itemName: String(r.itemName ?? ''),
      locationId: String(r.locationId ?? ''),
      locationCode: typeof r.locationCode === 'string' ? r.locationCode : null,
      locationName: String(r.locationName ?? ''),
      qty: typeof r.qty === 'number' ? r.qty : 0,
    }));
}

/** Flatten the tree in display order so a dense indented list renders it with one map. */
function flatten(nodes: LocationNode[], includeArchived: boolean): LocationNode[] {
  const out: LocationNode[] = [];
  const walk = (list: LocationNode[]) => {
    for (const n of list) {
      if (includeArchived || n.active) out.push(n);
      if (Array.isArray(n.children)) walk(n.children);
    }
  };
  walk(nodes);
  return out;
}

interface WarehouseDraft {
  code: string;
  name: string;
  city: string;
  description: string;
}
const EMPTY_WH: WarehouseDraft = { code: '', name: '', city: '', description: '' };

interface LocationDraft {
  code: string;
  name: string;
  locationType: LocationType | '';
  parentId: string;
  description: string;
}
const EMPTY_LOC: LocationDraft = { code: '', name: '', locationType: '', parentId: '', description: '' };

/** What lies in the open warehouse. A part of its own, so the gear names its columns only while it stands there. */
function BalanceTable({ rows }: { rows: readonly BalanceRow[] }) {
  const t = useT();
  const columns = useMemo<TableColumn<BalanceRow>[]>(
    () => [
      { key: 'item', name: true, header: t('warehouses.balance.col.item'), value: (r) => r.itemName },
      { key: 'location', header: t('warehouses.balance.col.location'), kind: 'category', value: (r) => r.locationCode ?? r.locationName },
      { key: 'place', header: t('warehouses.balance.col.place'), kind: 'category', value: (r) => r.locationName, hidden: true },
      { key: 'qty', header: t('warehouses.balance.col.qty'), kind: 'number', value: (r) => r.qty },
    ],
    [t],
  );
  const list = useTableList<BalanceRow>({ id: 'warehouse-balance', name: t('warehouses.balance.title'), columns: columns, rows, rowKey: balanceKey, loads: 'all' });
  return <DataTable list={list} caption={t('warehouses.balance.title')} emptyState={<p className="wh-muted">{t('warehouses.balance.empty')}</p>} />;
}

const locationKey = (n: LocationNode): string => n.id;

/**
 * The open warehouse's location tree. D311: the shared list for its columns; no sort and no filter, the order and the
 * indentation say which place lies in which. A part of its own, so the gear names its columns only while it stands there.
 */
function LocationTable({
  rows,
  loading,
  onOpen,
  actions,
}: {
  rows: readonly LocationNode[];
  loading: boolean;
  onOpen: ((n: LocationNode) => void) | undefined;
  actions: ((n: LocationNode) => OverflowMenuItem[]) | undefined;
}) {
  const t = useT();
  const columns = useMemo<TableColumn<LocationNode>[]>(
    () => [
      {
        key: 'code',
        name: true,
        header: t('warehouses.locations.col.code'),
        value: (n) => n.code,
        // Depth is the tree's indentation, added on top of the cell's own left padding.
        render: (n) => (
          <span className="wh-name-cell" style={{ paddingLeft: `${n.depth * 16}px` }}>
            <span className="wh-code">{n.code}</span>
            {n.isDefaultForWarehouse && <span className="wh-tag">{t('warehouses.default')}</span>}
          </span>
        ),
      },
      { key: 'name', name: true, fill: true, header: t('warehouses.locations.col.name'), value: (n) => n.name },
      {
        key: 'type',
        header: t('warehouses.locations.col.type'),
        kind: 'category',
        value: (n) => (n.locationType === null ? null : t(`warehouses.locations.type.${n.locationType}`)),
        render: (n) => (n.locationType === null ? '-' : t(`warehouses.locations.type.${n.locationType}`)),
      },
    ],
    [t],
  );
  const list = useTableList<LocationNode>({ id: 'warehouse-locations', name: t('warehouses.locations.title'), columns, rows, rowKey: locationKey, loads: 'all', sortable: false, filterable: false });
  return (
    <DataTable
      list={list}
      caption={t('warehouses.locations.title')}
      loading={loading}
      skeletonRows={3}
      emptyState={<p className="wh-muted">{t('warehouses.locations.empty')}</p>}
      rowClassName={(n) => (n.active ? undefined : 'wh-archived')}
      onRowClick={onOpen}
      rowLabel={(n) => n.code ?? n.name}
      rowActions={actions}
      rowActionsLabel={(n) => t('warehouses.locations.actionsFor', { code: n.code ?? n.name })}
    />
  );
}

/** `embedded`: mounted as the Lager page's Lagerorte tab (area 8); the page head is the Lager head. */
export function Warehouses({ embedded = false }: { embedded?: boolean } = {}) {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const { can } = useCapabilities();

  const [warehouses, setWarehouses] = useState<Warehouse[]>([]);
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
  const [tree, setTree] = useState<LocationNode[]>([]);
  const [balance, setBalance] = useState<BalanceRow[]>([]);
  const [showArchived, setShowArchived] = useState(false);
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  // K-34: the table's own skeleton, never before 200ms and never for less than 300ms once shown.
  const showSkeleton = useSkeletonHold(loading);
  const [detailLoading, setDetailLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [denied, setDenied] = useState(false);
  const [writeError, setWriteError] = useState<Err | null>(null);

  const [whDrawer, setWhDrawer] = useState<'closed' | 'create' | string>('closed');
  // Only the new warehouse is kept; the edit of a stored one starts from its row.
  const kept = useKeptForm(workspaceId, 'warehouses.new', { onAct: () => setWriteError(null) });
  const [newWh, setNewWh] = useKept<WarehouseDraft>(kept, 'draft', EMPTY_WH);
  const [editWh, setEditWh] = useState<WarehouseDraft>(EMPTY_WH);
  const whDraft = whDrawer === 'create' ? newWh : editWh;
  const setWhDraft = whDrawer === 'create' ? setNewWh : setEditWh;
  const [locDrawer, setLocDrawer] = useState<'closed' | 'create' | string>('closed');
  const [locDraft, setLocDraft] = useState<LocationDraft>(EMPTY_LOC);
  const [locWas, setLocWas] = useState<LocationNode | null>(null);
  const [confirm, setConfirm] = useState<{ kind: 'warehouse' | 'location'; id: string; label: string } | null>(null);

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
      setTree([]);
      setBalance([]);
      setWriteError(null);
      setWhDrawer('closed');
      setEditWh(EMPTY_WH);
      setLocDrawer('closed');
      setLocDraft(EMPTY_LOC);
      setConfirm(null);
    }
  }

  const canWrite = can(CAP.manageMasterData);
  // Resolve a J00 rejection to its surface-scoped message, or undefined to let ErrorBanner map it.
  const localError = useCallback(
    (e: Err | null): string | undefined =>
      e !== null && J00_ERROR_CODES.has(e.error) ? refusalText(t, e, { own: 'warehouses.errors' }) : undefined,
    [t],
  );
  const selected = useMemo(() => warehouses.find((w) => w.id === selectedId) ?? null, [warehouses, selectedId]);
  const flatLocations = useMemo(() => flatten(tree, showArchived), [tree, showArchived]);
  const activeLocations = useMemo(() => flatten(tree, false), [tree]);

  // Every list read is numbered; only the latest may answer, so a read from the workspace just left
  // (or one a refresh overtook) never lands on screen.
  const listSeq = useRef(0);
  const loadWarehouses = useCallback(async () => {
    if (workspaceId === null) {
      setLoading(false);
      return;
    }
    if (liveWorkspace.current !== workspaceId) return;
    setLoading(true);
    const mine = ++listSeq.current;
    setFailed(false);
    setDenied(false);
    const listed = await client.call('warehouse_list', {
      workspaceId,
      ...(showArchived ? {} : { active: true }),
    });
    if (mine !== listSeq.current || liveWorkspace.current !== workspaceId) return;
    if (isErr(listed.body)) {
      if (listed.body.error === 'permission_denied' || listed.status === 403) setDenied(true);
      else setFailed(true);
      setLoading(false);
      return;
    }
    const parsed = parseWarehouses(listed.body);
    if (parsed === null) {
      setFailed(true);
      setLoading(false);
      return;
    }
    setWarehouses(parsed);
    // A warehouse that left the list (archived, filtered) closes; nothing takes its place.
    setSelectedId((prev) => (prev !== null && parsed.some((w) => w.id === prev) ? prev : null));
    setLoading(false);
  }, [client, workspaceId, showArchived]);

  // Every detail read is numbered; only the LATEST may answer into the pane. A read that a close or a
  // newer selection overtook is dropped, so the pane never shows one row under another row's pill.
  const detailSeq = useRef(0);
  const loadDetail = useCallback(
    async (warehouseId: string) => {
      if (workspaceId === null) return;
      if (liveWorkspace.current !== workspaceId) return;
      const mine = ++detailSeq.current;
      setDetailLoading(true);
      const [treeRes, balRes] = await Promise.all([
        client.call('location_tree', { workspaceId, warehouseId }),
        client.call('inventory_balance_by_location', { workspaceId, warehouseId }),
      ]);
      if (mine !== detailSeq.current || liveWorkspace.current !== workspaceId) return;
      setTree(isErr(treeRes.body) ? [] : parseTree(treeRes.body));
      setBalance(isErr(balRes.body) ? [] : parseBalance(balRes.body));
      setDetailLoading(false);
    },
    [client, workspaceId],
  );

  useEffect(() => {
    void loadWarehouses();
  }, [loadWarehouses]);

  useEffect(() => {
    // A changed selection starts from an empty pane; a close retires any read still on its way.
    detailSeq.current += 1;
    setTree([]);
    setBalance([]);
    setDetailLoading(false);
    if (selectedId !== null) void loadDetail(selectedId);
  }, [selectedId, loadDetail]);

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
      await loadWarehouses();
      if (liveWorkspace.current !== workspaceId) return false; // the answer belongs to the workspace just left
      if (selectedId !== null) await loadDetail(selectedId);
      if (liveWorkspace.current !== workspaceId) return false; // the answer belongs to the workspace just left
      return true;
    },
    [client, workspaceId, loadWarehouses, loadDetail, selectedId],
  );

  const ensureDefault = useCallback(async () => {
    await write('inventory_ensure_default_location', {});
    if (liveWorkspace.current !== workspaceId) return; // the answer belongs to the workspace just left
  }, [write]);

  // --- warehouse drawer ---
  const openWhCreate = () => {
    setWriteError(null);
    setWhDrawer('create');
  };
  const openWhEdit = (w: Warehouse) => {
    setWriteError(null);
    setEditWh({ code: w.code, name: w.name, city: w.city ?? '', description: w.description ?? '' });
    setWhDrawer(w.id);
  };
  const submitWh = useCallback(async () => {
    const was = warehouses.find((w) => w.id === whDrawer);
    const shared = { name: whDraft.name.trim(), city: orEmptied(whDraft.city.trim(), was?.city), description: orEmptied(whDraft.description.trim(), was?.description) };
    let ok = false;
    if (whDrawer === 'create') {
      ok = await write('warehouse_create', { idempotencyKey: kept.key(), code: whDraft.code.trim(), ...shared });
      if (liveWorkspace.current !== workspaceId) return; // the answer belongs to the workspace just left
    } else {
      ok = await write('warehouse_update', { warehouseId: whDrawer, patch: shared, idempotencyKey: newKey() });
      if (liveWorkspace.current !== workspaceId) return; // the answer belongs to the workspace just left
    }
    if (ok) setWhDrawer('closed');
  }, [write, whDraft, whDrawer, warehouses, kept]);

  // --- location drawer ---
  const openLocCreate = () => {
    setWriteError(null);
    setLocDraft(EMPTY_LOC);
    setLocDrawer('create');
  };
  const openLocEdit = (n: LocationNode) => {
    setWriteError(null);
    setLocDraft({
      code: n.code ?? '',
      name: n.name,
      locationType: (LOCATION_TYPES.includes(n.locationType as LocationType) ? n.locationType : '') as LocationType | '',
      parentId: '',
      description: n.description ?? '',
    });
    setLocWas(n);
    setLocDrawer(n.id);
  };
  const submitLoc = useCallback(async () => {
    if (selected === null) return;
    const locationType = locDraft.locationType === '' ? undefined : locDraft.locationType;
    let ok = false;
    if (locDrawer === 'create') {
      ok = await write('location_create', {
        warehouseId: selected.id,
        code: locDraft.code.trim(),
        name: locDraft.name.trim(),
        parentId: locDraft.parentId === '' ? undefined : locDraft.parentId,
        locationType,
        description: locDraft.description.trim() === '' ? undefined : locDraft.description.trim(),
        idempotencyKey: newKey(),
      });
      if (liveWorkspace.current !== workspaceId) return; // the answer belongs to the workspace just left
    } else {
      ok = await write('location_update', {
        locationId: locDrawer,
        patch: {
          name: locDraft.name.trim(),
          locationType: orEmptied(locDraft.locationType, locWas?.locationType),
          description: orEmptied(locDraft.description.trim(), locWas?.description),
        },
        idempotencyKey: newKey(),
      });
      if (liveWorkspace.current !== workspaceId) return; // the answer belongs to the workspace just left
    }
    if (ok) setLocDrawer('closed');
  }, [write, locDraft, locDrawer, locWas, selected]);

  const doConfirm = useCallback(async () => {
    if (confirm === null) return;
    const ok =
      confirm.kind === 'warehouse'
        ? await write('warehouse_archive', { warehouseId: confirm.id, idempotencyKey: newKey() })
        : await write('location_archive', { locationId: confirm.id, idempotencyKey: newKey() });
    if (liveWorkspace.current !== workspaceId) return; // the answer belongs to the workspace just left
    if (ok) setConfirm(null);
  }, [write, confirm]);

  const warehouseColumns = useMemo<TableColumn<Warehouse>[]>(
    () => [
      { key: 'code', name: true, header: t('warehouses.field.code'), value: (w) => w.code, render: (w) => <span className="wh-code">{w.code}</span> },
      {
        key: 'name',
        name: true,
        fill: true,
        header: t('warehouses.field.name'),
        value: (w) => w.name,
        render: (w) => (
          <span className="wh-name-cell">
            <span className="wh-name">{w.name}</span>
            {/* "Standard" is a property, so a quiet tag and never the accent; archived is a state, so
                the Status word (K-22). */}
            {w.isDefault && <span className="wh-tag">{t('warehouses.default')}</span>}
            {!w.active && <Status kind="inactive" label={t('warehouses.archived')} />}
          </span>
        ),
      },
      { key: 'city', header: t('warehouses.field.city'), kind: 'category', value: (w) => w.city, hidden: true },
      { key: 'description', header: t('warehouses.field.description'), value: (w) => w.description, hidden: true },
    ],
    [t],
  );
  const needle = search.trim().toLowerCase();
  const keep = useCallback((w: Warehouse) => needle === '' || `${w.code} ${w.name}`.toLowerCase().includes(needle), [needle]);
  const list = useTableList<Warehouse>({ id: 'warehouses', name: t('warehouses.listLabel'), columns: warehouseColumns, rows: warehouses, rowKey: warehouseKey, loads: 'all', keep });

  if (workspaceId === null) return <NoWorkspaceState body={t('warehouses.noWorkspace')} />;
  if (denied) return <PermissionDenied title={t('warehouses.title')} />;

  // K-21: a location row opens its editor; "Als Standard" and "Archivieren" sit behind one overflow.
  const locationActions = (n: LocationNode) => [
    ...(!n.isDefaultForWarehouse && n.active
      ? [
          {
            key: 'default',
            label: t('warehouses.makeDefault'),
            onSelect: () => void write('location_set_default', { locationId: n.id, idempotencyKey: newKey() }),
          },
        ]
      : []),
    ...(n.active
      ? [
          {
            key: 'archive',
            label: t('warehouses.archive'),
            onSelect: () => {
              setWriteError(null);
              setConfirm({ kind: 'location', id: n.id, label: n.code ?? n.name });
            },
          },
        ]
      : []),
  ];

  const headerActions = (
    <>
      <button type="button" className="btn btn--primary" onClick={openWhCreate} disabled={!canWrite}>
        {t('warehouses.newWarehouse')}
      </button>
      {!embedded && <TableGear />}
    </>
  );

  return (
    <div className="wh">
      {embedded ? (
        <div className="wh__toolbar">{headerActions}</div>
      ) : (
        <SurfaceHeader
          title={t('warehouses.title')}
          help={<SurfaceHelp surface="Warehouses" />}
          actions={headerActions}
          {...(showSkeleton ? {} : list.count)}
        />
      )}

      <FilterBar
        searchValue={search}
        onSearchChange={setSearch}
        searchLabel={t('warehouses.search')}
        searchPlaceholder={t('warehouses.search')}
        facets={[
          {
            key: 'archived',
            label: t('warehouses.showArchived'),
            options: [{ value: '1', label: t('warehouses.showArchived') }],
            value: showArchived ? '1' : null,
            onChange: (value) => setShowArchived(value !== null),
          },
        ]}
      />

      {failed && (
        <ErrorBanner context="read" message={t('warehouses.error.transport')} onRetry={() => void loadWarehouses()} />
      )}

      {showSkeleton ? (
        <Skeleton rows={4} height={36} />
      ) : warehouses.length === 0 ? (
        <div className="wh-empty">
          <EmptyState
            title={t('warehouses.empty.title')}
            hint={t('warehouses.empty.hint')}
            action={canWrite ? { label: t('warehouses.empty.cta'), onClick: openWhCreate } : undefined}
          />
          {canWrite && (
            <button type="button" className="btn btn--ghost" onClick={() => void ensureDefault()}>
              {t('warehouses.empty.ensure')}
            </button>
          )}
        </div>
      ) : (
        <div className={selected === null ? 'wh-split wh-split--solo' : 'wh-split'}>
          <section className="wh-pane" aria-label={t('warehouses.listLabel')}>
            <DataTable
              list={list}
              caption={t('warehouses.listLabel')}
              onRowClick={(w) => choose(selectedId === w.id ? null : w.id)}
              rowLabel={(w) => `${w.code} ${w.name}`}
              // K-24: the open warehouse wears the selection pill on every cell, no side bar.
              isRowCurrent={(w) => w.id === selectedId}
              rowClassName={(w) => (w.active ? undefined : 'wh-archived')}
            />
          </section>

          {selected !== null && (
            <section className="wh-pane wh-detail" aria-label={t('warehouses.detailLabel')}>
              <div className="wh-detail-head">
                <div>
                  <h2 className="wh-detail-title">
                    {selected.code} <span className="wh-muted">{selected.name}</span>
                  </h2>
                </div>
                {/* K-21: Bearbeiten in the open, the rarer verbs behind one overflow. */}
                <div className="wh-detail-actions">
                  <button type="button" className="btn btn--secondary btn--sm" onClick={() => openWhEdit(selected)} disabled={!canWrite}>
                    {t('warehouses.edit')}
                  </button>
                  {canWrite && (!selected.isDefault || selected.active) && (
                    <OverflowMenu
                      quiet
                      label={t('warehouses.actionsFor', { code: selected.code })}
                      items={[
                        ...(!selected.isDefault && selected.active
                          ? [
                              {
                                key: 'default',
                                label: t('warehouses.makeDefault'),
                                onSelect: () =>
                                  void write('warehouse_set_default', { warehouseId: selected.id, idempotencyKey: newKey() }),
                              },
                            ]
                          : []),
                        ...(selected.active
                          ? [
                              {
                                key: 'archive',
                                label: t('warehouses.archive'),
                                onSelect: () => {
                                  setWriteError(null);
                                  setConfirm({ kind: 'warehouse', id: selected.id, label: selected.code });
                                },
                              },
                            ]
                          : []),
                      ]}
                    />
                  )}
                </div>
              </div>

              <div className="wh-subhead">
                <h3 className="wh-h3">{t('warehouses.locations.title')}</h3>
                <button type="button" className="btn btn--secondary btn--sm" onClick={openLocCreate} disabled={!canWrite || !selected.active}>
                  {t('warehouses.locations.new')}
                </button>
              </div>

              <LocationTable
                rows={flatLocations}
                loading={detailLoading}
                onOpen={canWrite ? openLocEdit : undefined}
                actions={canWrite ? locationActions : undefined}
              />

              <h3 className="wh-h3 wh-onhand-head">{t('warehouses.balance.title')}</h3>
              <BalanceTable rows={balance} />
            </section>
          )}
        </div>
      )}

      {whDrawer !== 'closed' && (
        <DetailDrawer
          open
          onClose={() => setWhDrawer('closed')}
          title={whDrawer === 'create' ? t('warehouses.form.createTitle') : t('warehouses.form.editTitle')}
          closeLabel={t('warehouses.cancel')}
          {...(whDrawer === 'create' ? { kept } : {})}
          footer={
            <>
              <button type="button" className="btn btn--secondary" onClick={() => setWhDrawer('closed')}>
                {t('warehouses.cancel')}
              </button>
              <button type="button" className="btn btn--primary" onClick={() => void submitWh()} disabled={!canWrite}>
                {t('warehouses.save')}
              </button>
            </>
          }
        >
          {writeError && <ErrorBanner error={writeError} message={localError(writeError)} />}
          <div className="form-stack">
          <Field label={t('warehouses.field.code')} size="code">
            <input
              id="wh-code"
              className="field"
              value={whDraft.code}
              maxLength={20}
              disabled={whDrawer !== 'create'}
              onChange={(e) => setWhDraft({ ...whDraft, code: e.target.value })}
            />
          </Field>
          <Field label={t('warehouses.field.name')}>
            <input id="wh-name" className="field" value={whDraft.name} onChange={(e) => setWhDraft({ ...whDraft, name: e.target.value })} />
          </Field>
          <Field label={t('warehouses.field.city')} size="short">
            <input id="wh-city" className="field" value={whDraft.city} onChange={(e) => setWhDraft({ ...whDraft, city: e.target.value })} />
          </Field>
          <Field label={t('warehouses.field.description')}>
            <input id="wh-desc" className="field" value={whDraft.description} onChange={(e) => setWhDraft({ ...whDraft, description: e.target.value })} />
          </Field>
          </div>
        </DetailDrawer>
      )}

      {locDrawer !== 'closed' && selected !== null && (
        <DetailDrawer
          open
          onClose={() => setLocDrawer('closed')}
          title={locDrawer === 'create' ? t('warehouses.locations.form.createTitle') : t('warehouses.locations.form.editTitle')}
          closeLabel={t('warehouses.cancel')}
          footer={
            <>
              <button type="button" className="btn btn--secondary" onClick={() => setLocDrawer('closed')}>
                {t('warehouses.cancel')}
              </button>
              <button type="button" className="btn btn--primary" onClick={() => void submitLoc()} disabled={!canWrite}>
                {t('warehouses.save')}
              </button>
            </>
          }
        >
          {writeError && <ErrorBanner error={writeError} message={localError(writeError)} />}
          <div className="form-stack">
          <Field label={t('warehouses.locations.field.code')} size="code">
            <input
              id="loc-code"
              className="field"
              value={locDraft.code}
              maxLength={30}
              disabled={locDrawer !== 'create'}
              onChange={(e) => setLocDraft({ ...locDraft, code: e.target.value })}
            />
          </Field>
          <Field label={t('warehouses.locations.field.name')}>
            <input id="loc-name" className="field" value={locDraft.name} onChange={(e) => setLocDraft({ ...locDraft, name: e.target.value })} />
          </Field>
          <Field label={t('warehouses.locations.field.type')} size="short">
            <Select
              id="loc-type"
              value={locDraft.locationType}
              onChange={(value) => setLocDraft({ ...locDraft, locationType: value as LocationType | '' })}
              options={[
                { value: '', label: t('warehouses.locations.field.noType') },
                ...LOCATION_TYPES.map((ty) => ({ value: ty, label: t(`warehouses.locations.type.${ty}`) })),
              ]}
              ariaLabel={t('warehouses.locations.field.type')}
            />
          </Field>
          {locDrawer === 'create' && (
            <Field label={t('warehouses.locations.field.parent')}>
              <Select
                id="loc-parent"
                value={locDraft.parentId}
                onChange={(value) => setLocDraft({ ...locDraft, parentId: value })}
                options={[
                  { value: '', label: t('warehouses.locations.field.rootParent') },
                  ...activeLocations.map((n) => ({
                    value: n.id,
                    // The tree indent uses a non-breaking space so it survives HTML whitespace collapse.
                    label: `${'\u00A0'.repeat(n.depth * 2)}${n.code ?? n.name}`,
                  })),
                ]}
                ariaLabel={t('warehouses.locations.field.parent')}
              />
            </Field>
          )}
          <Field label={t('warehouses.locations.field.description')}>
            <input id="loc-desc" className="field" value={locDraft.description} onChange={(e) => setLocDraft({ ...locDraft, description: e.target.value })} />
          </Field>
          </div>
        </DetailDrawer>
      )}

      {confirm !== null && (
        <Modal
          open
          // A consequential confirm is an alertdialog (Modal hosts the role on its own div; the role
          // travels as a prop rather than a literal attribute on this component, per the modal-role
          // guard). It does not dismiss on a stray scrim click.
          role={ALERT_DIALOG}
          onClose={() => setConfirm(null)}
          title={t('warehouses.confirmTitle')}
          closeLabel={t('warehouses.cancel')}
          describedById="wh-confirm-msg"
          footer={
            <>
              <button type="button" className="btn btn--secondary" onClick={() => setConfirm(null)}>
                {t('warehouses.cancel')}
              </button>
              <button type="button" className="btn btn--danger" onClick={() => void doConfirm()}>
                {t('warehouses.archive')}
              </button>
            </>
          }
        >
          <p id="wh-confirm-msg">
            {confirm.kind === 'warehouse'
              ? t('warehouses.confirmArchiveWarehouse', { code: confirm.label })
              : t('warehouses.confirmArchiveLocation', { code: confirm.label })}
          </p>
          {writeError && <ErrorBanner error={writeError} message={localError(writeError)} />}
        </Modal>
      )}
    </div>
  );
}
