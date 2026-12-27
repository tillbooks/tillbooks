/**
 * J02, Inventory -> Movements (`/inventory-movements`): the surface over the append-only movement
 * ledger. Pick a stockable item on the left; the right pane shows its on-hand (a pure SUM, never a
 * stored figure), the negative-stock policy toggle, and the chronological movement history with a
 * server-computed running balance, type badge, signed quantity, unit-cost snapshot, location,
 * lot/serial and actor. Two drawers write through the one ledger path: Record a movement, and Transfer
 * between locations. No local quantity mutation: after a write the history and balance are re-read.
 *
 * A LIST NEVER OPENS ITSELF (D152 rule 5, the /bank B2 pattern). Nothing is selected on load: the
 * detail pane holds one quiet line until an item is opened by a click (or Enter/Space on its focused
 * row) or by a deep link (`?focus=<itemId>`). A second click on the open item closes it again.
 *
 * Type badge is glyph + label, never colour alone (WCAG 2.2 AA); no new colour token (design-canon).
 *
 * THE PERMISSION GATE HERE IS A CONVENIENCE (the standing Studio rule): capabilities fail open and the
 * engine is the real gate. Write controls disable behind `manage_master_data`; a click that slips
 * through still surfaces the engine's own `permission_denied`.
 *
 * ## BUILT ON THE SHARED UI PRIMITIVES (D118 B2, 2026-08-24)
 *
 * The page header and the two write actions (Record, Transfer) are the shared `SurfaceHeader`, so the
 * primary action sits top-right where the eye expects and the title stops being copy-pasted across the
 * loading/empty branches. The movement history is the shared `DataTable` (frame overflow, sticky
 * header, density and the five states in one place): the quantity, running balance and unit-cost
 * columns are numeric `.t-num` cells, the signed quantity keeps its neutral/dim sign class. Both
 * overlays (Record, Transfer) are the shared `DetailDrawer`, which adds the focus trap, Escape and
 * scrim the bespoke `.im-drawer` panel lacked; the drawer forms adopt the shared `.field` control
 * class, so the one global density toggle reaches them. The per-surface CSS that duplicated the list
 * table, the button set, the drawer chrome and the field inputs is gone; what remains is genuinely
 * this surface's: the master-detail split, the item picker, the on-hand header, the policy toggle and
 * the glyph+label type badge.
 *
 * No `Provenance` (C3): there is no per-movement detail view, and the actor already rides a table
 * column. No `ConsequenceLine` (C4): `inventory_move` / `inventory_transfer` carry no engine
 * consequence sentence, and the Studio never invents one (design law).
 */
import { allLots } from '../../lib/lotPages';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import { usePageParams } from '../../lib/addressState';
import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { CAP, useCapabilities } from '../../lib/capabilities';
import { useWorkspaceId } from '../../app/workspace';
import { useT } from '../../i18n';
import { DateField } from '../../components/DateField';
import { EmptyState, ErrorBanner, NoWorkspaceState, PermissionDenied, Skeleton, useSkeletonHold, refusalText } from '../../components/states';
import { DataTable } from '../../components/DataTable';
import { TableGear, useAllRows, useTableList, type AllRows, type RowPage, type TableColumn } from '../../components/TableList';
import { ActorLabel } from '../../lib/useMemberNames';
import { useSeatLabel } from '../Time/seatLabels';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { DetailDrawer } from '../../components/DetailDrawer';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { Field } from '../../components/Field';
import { Select } from '../../components/Select';
import './InventoryMovements.css';
import { parseStockQty } from '../../lib/stockInput';
import { bookToday } from '../../lib/bookDay';

// The friendly single-leg movement types the Record drawer offers. `transfer_in` / `transfer_out` are
// only produced by the Transfer drawer, so they are not selectable here.
const RECORD_TYPES = ['receipt', 'issue', 'opening', 'adjustment', 'return', 'scrap'] as const;
type RecordType = (typeof RECORD_TYPES)[number];
// The full §H-ENUM, for rendering a badge on any row (including transfer legs and legacy rows).
const ALL_TYPES = ['opening', 'receipt', 'issue', 'transfer_out', 'transfer_in', 'adjustment', 'return', 'scrap'] as const;
const POSITIVE: ReadonlySet<string> = new Set(['receipt', 'opening']);
const NEGATIVE: ReadonlySet<string> = new Set(['issue', 'scrap']);

/** The J02 rejection codes with a surface-scoped message. Others fall through to the global mapping. */
const J02_ERROR_CODES = new Set([
  'insufficient_stock',
  'invalid_qty',
  'invalid_movement_type',
  'lot_required',
  'serial_required',
  'item_not_stockable',
  'lot_item_mismatch',
  'serial_item_mismatch',
  // A serial is a unit of one: the engine refuses an inbound for a serial it already holds, and the
  // operator needs to read WHY rather than the generic fallback.
  'serial_already_in_stock',
]);

const newKey = (): string => crypto.randomUUID();
/** The most movements the verb answers in one page. */
const PAGE = 500;
const itemKey = (i: Item): string => i.id;
const movementKey = (m: Movement): string => m.id;

interface Item {
  id: string;
  name: string;
  sku: string | null;
}
interface Loc {
  id: string;
  name: string;
}
interface Movement {
  id: string;
  movementType: string;
  qty: number;
  unitCostMinor: number | null;
  effectiveDate: string;
  locationId: string;
  lotId: string | null;
  serialId: string | null;
  description: string | null;
  createdBy: string | null;
  runningBalance?: number;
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
    out.push({ id: r.id, name: r.name, sku: typeof r.sku === 'string' ? r.sku : null });
  }
  return out;
}

function parseLocations(body: unknown): Loc[] {
  const rows = (body as { locations?: unknown })?.locations;
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((r): r is Record<string, unknown> => r !== null && typeof r === 'object')
    .map((r) => ({ id: String(r.id ?? ''), name: String(r.name ?? '') }))
    .filter((l) => l.id !== '');
}

function parseMovements(body: unknown): Movement[] {
  const rows = (body as { items?: unknown })?.items;
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((r): r is Record<string, unknown> => r !== null && typeof r === 'object')
    .map((r) => ({
      id: String(r.id ?? ''),
      movementType: String(r.movementType ?? 'adjustment'),
      qty: typeof r.qty === 'number' ? r.qty : 0,
      unitCostMinor: typeof r.unitCostMinor === 'number' ? r.unitCostMinor : null,
      effectiveDate: String(r.effectiveDate ?? ''),
      locationId: String(r.locationId ?? ''),
      lotId: typeof r.lotId === 'string' ? r.lotId : null,
      serialId: typeof r.serialId === 'string' ? r.serialId : null,
      description: typeof r.description === 'string' ? r.description : null,
      createdBy: typeof r.createdBy === 'string' ? r.createdBy : null,
      runningBalance: typeof r.runningBalance === 'number' ? r.runningBalance : undefined,
    }));
}

interface MoveDraft {
  locationId: string;
  movementType: RecordType;
  qty: string;
  unitCostMinor: string;
  effectiveDate: string;
  lotId: string;
  serialId: string;
  description: string;
}
const emptyMove = (): MoveDraft => ({
  locationId: '',
  movementType: 'receipt',
  qty: '',
  unitCostMinor: '',
  effectiveDate: bookToday(),
  lotId: '',
  serialId: '',
  description: '',
});

interface TransferDraft {
  fromLocationId: string;
  toLocationId: string;
  /** lg-tr-lot: the lot a lot-tracked item's transfer moves ('' for none). */
  lotId: string;
  qty: string;
  effectiveDate: string;
  description: string;
}
const emptyTransfer = (): TransferDraft => ({
  fromLocationId: '',
  toLocationId: '',
  lotId: '',
  qty: '',
  effectiveDate: bookToday(),
  description: '',
});

/** Apply the sign the movement type implies (adjustment/return keep the caller's typed sign). */
function signedQty(type: RecordType, n: number): number {
  if (POSITIVE.has(type)) return Math.abs(n);
  if (NEGATIVE.has(type)) return -Math.abs(n);
  return n;
}

/** Every movement of the open item. A part of its own, so the gear names its columns only while it stands there. */
function HistoryTable({ history, locName, emptyState }: { history: AllRows<Movement>; locName: (id: string) => string; emptyState: ReactNode }) {
  const t = useT();
  // K-38: an actor is named through the shared rule, never printed as its raw id.
  const seatLabel = useSeatLabel();
  // The history columns: text left, the quantity/balance/cost numeric and right-aligned via `.t-num`.
  // The signed quantity keeps its neutral/dim sign class (a quantity ledger, not a money page: the
  // sign carries the meaning, so the minus stays a fact rather than a red alarm).
  const columns = useMemo<TableColumn<Movement>[]>(
    () => [
      { key: 'date', name: true, header: t('invMovements.col.date'), kind: 'date', value: (m) => m.effectiveDate },
      // The kind of movement is a category, not a state: the word alone, no bordered badge (K-22).
      { key: 'type', header: t('invMovements.col.type'), kind: 'category', value: (m) => t(`invMovements.type.${m.movementType}`) },
      {
        key: 'qty',
        header: t('invMovements.col.qty'),
        kind: 'number',
        value: (m) => m.qty,
        render: (m) => <span className={m.qty < 0 ? 'im-neg' : 'im-pos'}>{m.qty > 0 ? `+${m.qty}` : m.qty}</span>,
      },
      { key: 'running', header: t('invMovements.col.running'), kind: 'number', ownOrder: true, value: (m) => m.runningBalance, render: (m) => m.runningBalance ?? '-' },
      // The unit-cost snapshot is minor units (Rappen) in the workspace base currency; the movement row
      // carries no currency of its own, so it formats as CHF through the shared formatter (K-71). Before
      // this it rendered the raw integer (3600 for CHF 36.00, a 100x misread) under a plain "Stückkosten".
      {
        key: 'unitCost',
        header: t('invMovements.col.unitCost'),
        kind: 'amount',
        value: (m) => (m.unitCostMinor === null ? null : { minor: m.unitCostMinor, currency: 'CHF' }),
      },
      { key: 'location', header: t('invMovements.col.location'), kind: 'category', value: (m) => locName(m.locationId) },
      { key: 'description', header: t('invMovements.form.description'), value: (m) => m.description, hidden: true },
      {
        key: 'actor',
        header: t('invMovements.col.actor'),
        kind: 'category',
        value: (m) => (m.createdBy === null ? null : seatLabel(m.createdBy).label),
        render: (m) => {
          if (m.createdBy === null) return '-';
          const actor = seatLabel(m.createdBy);
          return <ActorLabel actor={actor} tooltip={t('invMovements.actorTooltip', { id: actor.id })} />;
        },
      },
    ],
    [t, locName, seatLabel],
  );
  const list = useTableList<Movement>({ id: 'item-movements', name: t('invMovements.detailLabel'), columns, rows: history.rows, rowKey: movementKey, loads: history.loads });
  return <DataTable list={list} caption={t('invMovements.detailLabel')} loading={history.loading} skeletonRows={3} emptyState={emptyState} />;
}

export function InventoryMovements() {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const { can } = useCapabilities();
  const canWrite = can(CAP.manageMasterData);

  const [items, setItems] = useState<Item[]>([]);
  const [locations, setLocations] = useState<Loc[]>([]);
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
  // lg-tr-lot: the open item's lots (J01 lot_list), so a lot item can be transferred; empty shows no field.
  const [itemLots, setItemLots] = useState<{ id: string; number: string }[]>([]);
  const [onHand, setOnHand] = useState<number>(0);
  const [allowNegative, setAllowNegative] = useState<boolean>(false);
  const [loading, setLoading] = useState(true);
  // K-34: the skeleton appears only after 200ms and stays at least 300ms once shown.
  const showSkeleton = useSkeletonHold(loading);
  const [failed, setFailed] = useState(false);
  const [denied, setDenied] = useState(false);
  const [writeError, setWriteError] = useState<Err | null>(null);

  const [moveDrawer, setMoveDrawer] = useState(false);
  const [moveDraft, setMoveDraft] = useState<MoveDraft>(emptyMove);
  const [transferDrawer, setTransferDrawer] = useState(false);
  const [transferDraft, setTransferDraft] = useState<TransferDraft>(emptyTransfer);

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
      setOnHand(0);
      setWriteError(null);
      setMoveDrawer(false);
      setMoveDraft(emptyMove());
      setTransferDrawer(false);
      setTransferDraft(emptyTransfer());
    }
  }

  const selected = useMemo(() => items.find((i) => i.id === selectedId) ?? null, [items, selectedId]);
  // The open item's serial numbers, for a movement booked by hand: a person knows the number, never the id.
  const [itemSerials, setItemSerials] = useState<{ id: string; number: string }[]>([]);
  const asked = useRef<string | null>(null);
  const loadTracked = useCallback(
    (serials: boolean) => {
      setItemLots([]);
      setItemSerials([]);
      asked.current = null; // no item open: a late answer fills nothing
      if (selected === null || workspaceId === null) return;
      const itemId = selected.id;
      asked.current = itemId; // a late answer for the item opened before fills nothing
      const named = (rows: unknown): { id: string; number: string }[] =>
        Array.isArray(rows)
          ? rows.filter((r): r is Record<string, unknown> => r !== null && typeof r === 'object').map((r) => ({ id: String(r.id ?? ''), number: String(r.number ?? '') }))
          : [];
      void allLots(client, { workspaceId, itemId }).then((res) => {
        if (liveWorkspace.current === workspaceId && asked.current === itemId) setItemLots(isErr(res.body) ? [] : named((res.body as { lots?: unknown }).lots));
      });
      if (!serials) return;
      void client.call('serial_list', { workspaceId, itemId }).then((res) => {
        if (liveWorkspace.current === workspaceId && asked.current === itemId) setItemSerials(isErr(res.body) ? [] : named((res.body as { serials?: unknown }).serials));
      });
    },
    [client, selected, workspaceId],
  );
  const locName = useCallback((id: string) => locations.find((l) => l.id === id)?.name ?? id, [locations]);

  const localError = useCallback(
    (e: Err | null): string | undefined =>
      e !== null && J02_ERROR_CODES.has(e.error) ? refusalText(t, e, { own: 'invMovements.errors' }) : undefined,
    [t],
  );

  // Every list read is numbered; only the latest may answer, so a read from the workspace just left
  // (or one a refresh overtook) never lands on screen.
  const listSeq = useRef(0);
  // lg-mv-double: one idempotency key per open drawer (a retry of the same booking replays it), and one
  // write in flight at a time, so a double click books once. A new key is minted when a drawer opens.
  const moveKey = useRef(newKey());
  const transferKey = useRef(newKey());
  const inFlight = useRef(false);
  const [saving, setSaving] = useState(false);
  const loadBase = useCallback(async () => {
    if (workspaceId === null) {
      setLoading(false);
      return;
    }
    if (liveWorkspace.current !== workspaceId) return;
    setLoading(true);
    const mine = ++listSeq.current;
    setFailed(false);
    setDenied(false);
    const [itemsRes, stockRes, cfgRes] = await Promise.all([
      client.call('list_items', { workspaceId }),
      client.call('stock_on_hand', { workspaceId }),
      client.call('inventory_get_config', { workspaceId }),
    ]);
    if (mine !== listSeq.current || liveWorkspace.current !== workspaceId) return;
    if (isErr(itemsRes.body)) {
      if (itemsRes.body.error === 'permission_denied' || itemsRes.status === 403) setDenied(true);
      else setFailed(true);
      setLoading(false);
      return;
    }
    const parsed = parseItems(itemsRes.body);
    setItems(parsed);
    setLocations(isErr(stockRes.body) ? [] : parseLocations(stockRes.body));
    setAllowNegative(!isErr(cfgRes.body) && (cfgRes.body as { allowNegativeStock?: boolean }).allowNegativeStock === true);
    // An item that left the list closes; nothing takes its place (D152 rule 5).
    setSelectedId((prev) => (prev !== null && parsed.some((i) => i.id === prev) ? prev : null));
    setLoading(false);
  }, [client, workspaceId]);

  // lg-mv-history: the whole history of the open item, page by page. Another item starts over, its rows never mix.
  const openItem = selected?.id ?? null;
  const readMovements = useCallback(
    async ({ offset }: { offset: number }): Promise<RowPage<Movement> | Err> => {
      const { body } = await client.call('inventory_movement_list', { workspaceId, itemId: openItem, limit: PAGE, offset });
      if (isErr(body)) return body;
      const total = (body as { total?: unknown }).total;
      return { rows: parseMovements(body), total: typeof total === 'number' ? total : 0 };
    },
    [client, workspaceId, openItem],
  );
  const history = useAllRows(workspaceId === null || openItem === null ? null : readMovements);

  // Every detail read is numbered; only the LATEST may answer into the pane. A read that a close or a
  // newer selection overtook is dropped, so the pane never shows one item under another item's pill.
  const detailSeq = useRef(0);
  const loadDetail = useCallback(
    async (item: Item) => {
      if (workspaceId === null) return;
      if (liveWorkspace.current !== workspaceId) return;
      const mine = ++detailSeq.current;
      const balRes = await client.call('inventory_balance', { workspaceId, itemId: item.id });
      if (mine !== detailSeq.current || liveWorkspace.current !== workspaceId) return;
      setOnHand(isErr(balRes.body) ? 0 : ((balRes.body as { qtyOnHand?: number }).qtyOnHand ?? 0));
    },
    [client, workspaceId],
  );

  useEffect(() => {
    void loadBase();
  }, [loadBase]);

  useEffect(() => {
    if (selected !== null) void loadDetail(selected);
    else {
      detailSeq.current += 1;
      setOnHand(0);
    }
  }, [selected, loadDetail]);

  const { reload } = history;
  const refresh = useCallback(async () => {
    await loadBase();
    if (liveWorkspace.current !== workspaceId) return; // the answer belongs to the workspace just left
    reload();
    if (selected !== null) await loadDetail(selected);
    if (liveWorkspace.current !== workspaceId) return; // the answer belongs to the workspace just left
  }, [loadBase, loadDetail, reload, selected]);

  const submitMove = async () => {
    if (selected === null || workspaceId === null || inFlight.current) return;
    inFlight.current = true;
    setSaving(true);
    try {
      await submitMoveOnce();
    } finally {
      inFlight.current = false;
      setSaving(false);
    }
  };

  const submitMoveOnce = async () => {
    if (selected === null || workspaceId === null) return;
    setWriteError(null);
    // lg-mv-input: whole units; "1,5" is refused, never booked as 1.
    const n = parseStockQty(moveDraft.qty, { signed: true }) ?? Number.NaN;
    if (!Number.isInteger(n) || n === 0) {
      setWriteError({ error: 'invalid_qty' } as Err);
      return;
    }
    const cost = moveDraft.unitCostMinor.trim();
    const response = await client.call('inventory_move', {
      workspaceId,
      itemId: selected.id,
      locationId: moveDraft.locationId,
      qty: signedQty(moveDraft.movementType, n),
      movementType: moveDraft.movementType,
      unitCostMinor: cost === '' ? undefined : Number.parseInt(cost, 10),
      effectiveDate: moveDraft.effectiveDate,
      lotId: moveDraft.lotId === '' ? undefined : moveDraft.lotId,
      serialId: moveDraft.serialId === '' ? undefined : moveDraft.serialId,
      description: moveDraft.description.trim() === '' ? undefined : moveDraft.description.trim(),
      idempotencyKey: moveKey.current,
    });
    if (liveWorkspace.current !== workspaceId) return; // the answer belongs to the workspace just left
    if (isErr(response.body)) {
      setWriteError(response.body);
      return;
    }
    moveKey.current = newKey();
    setMoveDrawer(false);
    setMoveDraft(emptyMove());
    await refresh();
  };

  const submitTransfer = async () => {
    if (selected === null || workspaceId === null || inFlight.current) return;
    inFlight.current = true;
    setSaving(true);
    try {
      await submitTransferOnce();
    } finally {
      inFlight.current = false;
      setSaving(false);
    }
  };

  const submitTransferOnce = async () => {
    if (selected === null || workspaceId === null) return;
    setWriteError(null);
    // lg-mv-input: whole units; "1,5" is refused, never moved as 1.
    const n = parseStockQty(transferDraft.qty) ?? Number.NaN;
    if (!Number.isInteger(n) || n <= 0) {
      setWriteError({ error: 'invalid_qty' } as Err);
      return;
    }
    const response = await client.call('inventory_transfer', {
      workspaceId,
      itemId: selected.id,
      fromLocationId: transferDraft.fromLocationId,
      toLocationId: transferDraft.toLocationId,
      qty: n,
      effectiveDate: transferDraft.effectiveDate,
      description: transferDraft.description.trim() === '' ? undefined : transferDraft.description.trim(),
      lotId: transferDraft.lotId === '' ? undefined : transferDraft.lotId,
      idempotencyKey: transferKey.current,
    });
    if (liveWorkspace.current !== workspaceId) return; // the answer belongs to the workspace just left
    if (isErr(response.body)) {
      setWriteError(response.body);
      return;
    }
    transferKey.current = newKey();
    setTransferDrawer(false);
    setTransferDraft(emptyTransfer());
    await refresh();
  };

  const toggleNegative = useCallback(async () => {
    if (workspaceId === null) return;
    setWriteError(null);
    const next = !allowNegative;
    const response = await client.call('inventory_set_config', { workspaceId, allowNegativeStock: next, idempotencyKey: newKey() });
    if (liveWorkspace.current !== workspaceId) return; // the answer belongs to the workspace just left
    if (isErr(response.body)) {
      setWriteError(response.body);
      return;
    }
    setAllowNegative(next);
  }, [client, workspaceId, allowNegative]);

  const itemColumns = useMemo<TableColumn<Item>[]>(
    () => [
      { key: 'name', name: true, header: t('invMovements.listLabel'), value: (i) => i.name },
      { key: 'sku', header: t('invMovements.col.sku'), value: (i) => i.sku, hidden: true },
    ],
    [t],
  );
  const itemList = useTableList<Item>({ id: 'movement-items', name: t('invMovements.listLabel'), columns: itemColumns, rows: items, rowKey: itemKey, loads: 'all' });

  if (workspaceId === null) return <NoWorkspaceState body={t('invMovements.noWorkspace')} />;
  if (denied) return <PermissionDenied title={t('invMovements.title')} />;

  // The two write actions ride the SurfaceHeader actions slot (primary top-right). Both act on the
  // open item, so they exist only once an item is open (D152 rule 3: absent, not a grey button, while
  // the list that unlocks them sits beside them). They disable until the locations they need are
  // present, and behind the A24 capability padlock. The engine is still the real gate.
  const headerActions = (
    <>
      <button
        type="button"
        className="btn btn--ghost"
        disabled={!canWrite || locations.length < 2}
        onClick={() => {
          setWriteError(null);
          setTransferDraft({ ...emptyTransfer(), fromLocationId: locations[0]?.id ?? '', toLocationId: locations[1]?.id ?? '' });
          transferKey.current = newKey();
          loadTracked(false);
          setTransferDrawer(true);
        }}
      >
        {t('invMovements.transfer')}
      </button>
      <button
        type="button"
        className="btn btn--primary"
        disabled={!canWrite || locations.length === 0}
        onClick={() => {
          setWriteError(null);
          setMoveDraft({ ...emptyMove(), locationId: locations[0]?.id ?? '' });
          loadTracked(true);
          moveKey.current = newKey();
          setMoveDrawer(true);
        }}
      >
        {t('invMovements.record')}
      </button>
    </>
  );

  return (
    <div className="im">
      <SurfaceHeader
        title={t('invMovements.title')}
        help={<SurfaceHelp surface="InventoryMovements" />}
        {...(showSkeleton ? {} : itemList.count)}
        actions={
          <>
            {selected !== null && headerActions}
            <TableGear />
          </>
        }
      />

      {failed && (
        <ErrorBanner context="read" message={t('invMovements.error.transport')} onRetry={() => void loadBase()} />
      )}

      {showSkeleton ? (
        <Skeleton rows={4} height={36} />
      ) : items.length === 0 ? (
        <EmptyState title={t('invMovements.empty.title')} hint={t('invMovements.empty.hint')} action={{ to: '/items', label: t('stock.empty_cta') }} />
      ) : (
        <DataTable
          list={itemList}
          caption={t('invMovements.listLabel')}
          isRowCurrent={(i) => i.id === selectedId}
          expand={{
            openKey: selectedId,
            onOpenChange: (key) => choose(key),
            label: (i) => t('invMovements.expandLabel', { name: i.name }),
            name: (i) => i.name,
            render: () =>
              selected === null ? null : (
                <div className="im-detail">
                  <p className="im-onhand">
                    {t('invMovements.onHand')}: <strong>{onHand}</strong>
                  </p>

                  <label className="im-policy">
                    <input type="checkbox" checked={allowNegative} disabled={!canWrite} onChange={() => void toggleNegative()} />
                    <span>{t('invMovements.allowNegative')}</span>
                  </label>

                  {writeError && !moveDrawer && !transferDrawer && <ErrorBanner error={writeError} message={localError(writeError)} />}

                  {history.error !== undefined && <ErrorBanner error={history.error} context="read" onRetry={reload} />}
                  {(history.error === undefined || history.rows.length > 0) && (
                    <HistoryTable
                      history={history}
                      locName={locName}
                      emptyState={
                        <EmptyState
                          title={t('invMovements.noMovements')}
                          action={
                            canWrite && locations.length > 0
                              ? {
                                  label: t('invMovements.record'),
                                  onClick: () => {
                                    setWriteError(null);
                                    setMoveDraft({ ...emptyMove(), locationId: locations[0]?.id ?? '' });
                                    loadTracked(true);
                                    moveKey.current = newKey();
                                    setMoveDrawer(true);
                                  },
                                }
                              : { to: '/inventory', label: t('invRun.toStock') }
                          }
                        />
                      }
                    />
                  )}
                </div>
              ),
          }}
        />
      )}

      {moveDrawer && selected !== null && (
        <DetailDrawer
          open
          onClose={() => setMoveDrawer(false)}
          title={t('invMovements.form.recordTitle')}
          closeLabel={t('invMovements.cancel')}
          footer={
            <>
              <button type="button" className="btn btn--secondary" onClick={() => setMoveDrawer(false)}>
                {t('invMovements.cancel')}
              </button>
              <button type="button" className="btn btn--primary" onClick={() => void submitMove()} disabled={!canWrite || saving}>
                {t('invMovements.save')}
              </button>
            </>
          }
        >
          {writeError && <ErrorBanner error={writeError} message={localError(writeError)} />}
          <div className="form-stack">
          <Field label={t('invMovements.form.type')}>
            <Select
              id="im-type"
              value={moveDraft.movementType}
              onChange={(value) => setMoveDraft({ ...moveDraft, movementType: value as RecordType })}
              options={RECORD_TYPES.map((ty) => ({ value: ty, label: t(`invMovements.type.${ty}`) }))}
              ariaLabel={t('invMovements.form.type')}
            />
          </Field>
          <Field label={t('invMovements.form.location')}>
            <Select
              id="im-loc"
              value={moveDraft.locationId}
              onChange={(value) => setMoveDraft({ ...moveDraft, locationId: value })}
              options={locations.map((l) => ({ value: l.id, label: l.name }))}
              ariaLabel={t('invMovements.form.location')}
            />
          </Field>
          <Field label={t('invMovements.form.qty')} explain="movementSign">
            <input id="im-qty" className="field" type="number" value={moveDraft.qty} onChange={(e) => setMoveDraft({ ...moveDraft, qty: e.target.value })} />
          </Field>
          <Field label={t('invMovements.form.unitCost')}>
            <input id="im-cost" className="field" type="number" min="0" value={moveDraft.unitCostMinor} onChange={(e) => setMoveDraft({ ...moveDraft, unitCostMinor: e.target.value })} />
          </Field>
          <Field label={t('invMovements.form.date')}>
            <DateField draft id="im-date" value={moveDraft.effectiveDate || null} onChange={(iso) => setMoveDraft({ ...moveDraft, effectiveDate: iso ?? '' })} />
          </Field>
          {itemLots.length > 0 && (
            <Field label={t('invMovements.form.lot')}>
              <Select
                id="im-lot"
                value={moveDraft.lotId}
                onChange={(value) => setMoveDraft({ ...moveDraft, lotId: value })}
                options={[{ value: '', label: t('invMovements.form.optional') }, ...itemLots.map((l) => ({ value: l.id, label: l.number }))]}
                ariaLabel={t('invMovements.form.lot')}
              />
            </Field>
          )}
          {itemSerials.length > 0 && (
            <Field label={t('invMovements.form.serial')}>
              <Select
                id="im-serial"
                value={moveDraft.serialId}
                onChange={(value) => setMoveDraft({ ...moveDraft, serialId: value })}
                options={[{ value: '', label: t('invMovements.form.optional') }, ...itemSerials.map((x) => ({ value: x.id, label: x.number }))]}
                ariaLabel={t('invMovements.form.serial')}
              />
            </Field>
          )}
          <Field label={t('invMovements.form.description')}>
            <input id="im-desc" className="field" value={moveDraft.description} onChange={(e) => setMoveDraft({ ...moveDraft, description: e.target.value })} />
          </Field>
          </div>
        </DetailDrawer>
      )}

      {transferDrawer && selected !== null && (
        <DetailDrawer
          open
          onClose={() => setTransferDrawer(false)}
          title={t('invMovements.form.transferTitle')}
          closeLabel={t('invMovements.cancel')}
          footer={
            <>
              <button type="button" className="btn btn--secondary" onClick={() => setTransferDrawer(false)}>
                {t('invMovements.cancel')}
              </button>
              <button type="button" className="btn btn--primary" onClick={() => void submitTransfer()} disabled={!canWrite || saving}>
                {t('invMovements.save')}
              </button>
            </>
          }
        >
          {writeError && <ErrorBanner error={writeError} message={localError(writeError)} />}
          <div className="form-stack">
          <Field label={t('invMovements.form.from')}>
            <Select
              id="im-from"
              value={transferDraft.fromLocationId}
              onChange={(value) => setTransferDraft({ ...transferDraft, fromLocationId: value })}
              options={locations.map((l) => ({ value: l.id, label: l.name }))}
              ariaLabel={t('invMovements.form.from')}
            />
          </Field>
          <Field label={t('invMovements.form.to')}>
            <Select
              id="im-to"
              value={transferDraft.toLocationId}
              onChange={(value) => setTransferDraft({ ...transferDraft, toLocationId: value })}
              options={locations.map((l) => ({ value: l.id, label: l.name }))}
              ariaLabel={t('invMovements.form.to')}
            />
          </Field>
          {itemLots.length > 0 && (
            <Field label={t('invMovements.form.lot')}>
              <Select
                id="im-tlot"
                value={transferDraft.lotId}
                onChange={(value) => setTransferDraft({ ...transferDraft, lotId: value })}
                options={[{ value: '', label: t('invMovements.form.optional') }, ...itemLots.map((l) => ({ value: l.id, label: l.number }))]}
                ariaLabel={t('invMovements.form.lot')}
              />
            </Field>
          )}
          <Field label={t('invMovements.form.qty')}>
            <input id="im-tqty" className="field" type="number" min="1" value={transferDraft.qty} onChange={(e) => setTransferDraft({ ...transferDraft, qty: e.target.value })} />
          </Field>
          <Field label={t('invMovements.form.date')}>
            <DateField draft id="im-tdate" value={transferDraft.effectiveDate || null} onChange={(iso) => setTransferDraft({ ...transferDraft, effectiveDate: iso ?? '' })} />
          </Field>
          <Field label={t('invMovements.form.description')}>
            <input id="im-tdesc" className="field" value={transferDraft.description} onChange={(e) => setTransferDraft({ ...transferDraft, description: e.target.value })} />
          </Field>
          </div>
        </DetailDrawer>
      )}
    </div>
  );
}

export { ALL_TYPES };
