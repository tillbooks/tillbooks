/**
 * J03, Inventory -> Bewertung (`/inventory-valuation`): the surface over the valuation basis and the
 * figure it produces. Three panes on one route (spec §6, reconciliation item 8):
 *
 *  1. METHODS. Every registered method with its description, an enable toggle, and the workspace
 *     default with the date it took effect. The list is READ FROM THE ENGINE
 *     (`inventory_valuation_methods`), not restated here: a surface that carried its own copy of a
 *     §H-ENUM would be a mirror to keep in step, and the verb already answers the question.
 *  2. COSTING, per item. On-hand, unit cost, total value, the FIFO layer table when the effective
 *     method is fifo, the "Bewertung per" date picker that re-runs the pure preview at any as-of
 *     date, and the OR 960c net-realisable-value field that applies the write-down live. Leaving the
 *     field (or Enter) records it (`inventory_writedown_set`), so the figure shown is the one the
 *     next valuation run books; it stays until a person takes it back beside the figure. The pane is a
 *     PREVIEW and says so; its one act towards the books starts a run (J06) with the day and the value.
 *  3. HISTORY. The append-only assignment trail, which is the OR 958c Stetigkeit evidence.
 *
 * A LIST NEVER OPENS ITSELF (D152 rule 5, the /bank B2 pattern). Nothing is selected on load: the
 * detail pane holds one quiet line until an item is opened by a click (or Enter/Space on its focused
 * row) or by a deep link (`?focus=<itemId>`). A second click on the open item closes it again.
 *
 * NOTHING HERE WRITES A FIGURE. The four reads are pure and the three writes touch policy only; the
 * valuation reaches the books through J06. After a policy write the surface re-reads rather than
 * patching state locally, so what it shows is always what the engine would answer.
 *
 * A method change is DATED: the form asks for the date it takes effect, because that is what the
 * engine's period lock answers to. When the engine refuses (a closed period, movements the change
 * would restate) the reason is shown as written, never swallowed.
 *
 * THE PERMISSION GATE HERE IS A CONVENIENCE (the standing Studio rule): capabilities fail open and
 * the engine is the real gate. Write controls disable behind `manage_master_data`; a click that slips
 * through still surfaces the engine's own `permission_denied`.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { useNavigate } from 'react-router-dom';

import { usePageParams } from '../../lib/addressState';
import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { CAP, useCapabilities } from '../../lib/capabilities';
import { useWorkspaceId } from '../../app/workspace';
import { useT, formatMoney } from '../../i18n';
import { DateField } from '../../components/DateField';
import { EmptyState, ErrorBanner, NoWorkspaceState, PermissionDenied, Skeleton, useSkeletonHold, refusalText } from '../../components/states';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { DataTable, type DataTableColumn } from '../../components/DataTable';
import { Field } from '../../components/Field';
import { IconButton } from '../../components/IconButton';
import { Select } from '../../components/Select';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { TableGear, useTableList, type TableColumn } from '../../components/TableList';
import { DetailDrawer } from '../../components/DetailDrawer';
import type { RunStart } from '../ValuationRuns/LowerValues';
import './InventoryValuation.css';
import { parseFrancsToMinor } from '../../lib/stockInput';
import { bookToday } from '../../lib/bookDay';
import { WriteDownNotes, recordedNotes } from '../../components/WriteDownNotes';

/** The J03 rejection codes with a surface-scoped message. Others fall through to the global mapping. */
const J03_ERROR_CODES = new Set([
  'method_disabled',
  'method_is_default',
  'method_change_blocked_open_period',
  'missing_standard_cost',
  'unknown_method',
  'period_locked',
  'write_down_stands',
  'value_not_below_cost',
  'nothing_to_write_down',
  'no_write_down',
  'reason_required',
  'write_down_changed',
  'narrower_write_down_stands',
]);

const today = (): string => bookToday();
const newKey = (): string => crypto.randomUUID();

interface Item {
  id: string;
  name: string;
}
interface MethodRow {
  method: string;
  enabled: boolean;
  requiresStandardCost: boolean;
  isDefault: boolean;
}
interface Layer {
  sourceMovementId: string;
  receiptDate: string;
  originalQty: number;
  remainingQty: number;
  unitCostMinor: number;
}
/** A write-down somebody stated: for the whole item, or for one place or lot. */
interface Statement {
  id: string;
  unitValueMinor: number;
  since: string;
  qty: number | null;
  locationId: string | null;
  lotId: string | null;
  locationName: string | null;
  lotNumber: string | null;
  /** A wider statement made later holds these units at a lower value. */
  bound: boolean;
}
interface ValuationRow {
  itemId: string;
  itemName: string;
  method: string;
  methodSource: string;
  methodEffectiveFrom: string | null;
  qtyOnHand: number;
  costedQty: number;
  uncostedQty: number;
  unitCostMinor: number | null;
  totalValueMinor: number;
  layers: Layer[];
  lcmApplied: boolean;
  writeDownMinor: number;
  statements: Statement[];
  varianceMinor: number | null;
  reason: string | null;
  warnings: string[];
  missingCostMovementIds: string[];
  valuationBasis: string;
}
interface Assignment {
  id: string;
  scope: string;
  itemId: string | null;
  method: string;
  effectiveFrom: string;
  reason: string | null;
  forceRevaluation: boolean;
  createdBy: string | null;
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
    out.push({ id: r.id, name: r.name });
  }
  return out;
}

function parseMethods(body: unknown): MethodRow[] {
  const rows = (body as { methods?: unknown })?.methods;
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((r): r is Record<string, unknown> => r !== null && typeof r === 'object')
    .map((r) => ({
      method: String(r.method ?? ''),
      enabled: r.enabled === true,
      requiresStandardCost: r.requiresStandardCost === true,
      isDefault: r.isDefault === true,
    }))
    .filter((m) => m.method !== '');
}

function parseLayers(raw: unknown): Layer[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((l): l is Record<string, unknown> => l !== null && typeof l === 'object')
    .map((l) => ({
      sourceMovementId: String(l.sourceMovementId ?? ''),
      receiptDate: String(l.receiptDate ?? ''),
      originalQty: typeof l.originalQty === 'number' ? l.originalQty : 0,
      remainingQty: typeof l.remainingQty === 'number' ? l.remainingQty : 0,
      unitCostMinor: typeof l.unitCostMinor === 'number' ? l.unitCostMinor : 0,
    }));
}

/** The write-downs in force on the item. */
function parseStatements(raw: unknown): Statement[] {
  if (!Array.isArray(raw)) return [];
  const text = (v: unknown): string | null => (typeof v === 'string' ? v : null);
  return raw
    .filter((s): s is Record<string, unknown> => s !== null && typeof s === 'object' && typeof (s as { unitValueMinor?: unknown }).unitValueMinor === 'number')
    .map((s) => ({
      id: String(s.id ?? ''),
      unitValueMinor: s.unitValueMinor as number,
      since: String(s.since ?? ''),
      qty: typeof s.qty === 'number' ? s.qty : null,
      locationId: text(s.locationId),
      lotId: text(s.lotId),
      locationName: text(s.locationName),
      lotNumber: text(s.lotNumber),
      bound: typeof s.boundQty === 'number' && s.boundQty > 0,
    }));
}

/** Rappen as the field writes them: 1250 is "12.50". */
const francs = (minor: number): string => `${Math.floor(minor / 100)}.${String(minor % 100).padStart(2, '0')}`;

function parseValuation(body: unknown): ValuationRow[] {
  const rows = (body as { items?: unknown })?.items;
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((r): r is Record<string, unknown> => r !== null && typeof r === 'object')
    .map((r) => ({
      itemId: String(r.itemId ?? ''),
      itemName: String(r.itemName ?? ''),
      method: String(r.method ?? ''),
      methodSource: String(r.methodSource ?? ''),
      methodEffectiveFrom: typeof r.methodEffectiveFrom === 'string' ? r.methodEffectiveFrom : null,
      qtyOnHand: typeof r.qtyOnHand === 'number' ? r.qtyOnHand : 0,
      costedQty: typeof r.costedQty === 'number' ? r.costedQty : 0,
      uncostedQty: typeof r.uncostedQty === 'number' ? r.uncostedQty : 0,
      unitCostMinor: typeof r.unitCostMinor === 'number' ? r.unitCostMinor : null,
      totalValueMinor: typeof r.totalValueMinor === 'number' ? r.totalValueMinor : 0,
      layers: parseLayers(r.layers),
      lcmApplied: r.lcmApplied === true,
      writeDownMinor: typeof r.writeDownMinor === 'number' ? r.writeDownMinor : 0,
      statements: parseStatements(r.standingWriteDowns),
      varianceMinor: typeof r.varianceMinor === 'number' ? r.varianceMinor : null,
      reason: typeof r.reason === 'string' ? r.reason : null,
      warnings: Array.isArray(r.warnings) ? r.warnings.filter((w): w is string => typeof w === 'string') : [],
      missingCostMovementIds: Array.isArray(r.missingCostMovementIds)
        ? r.missingCostMovementIds.filter((m): m is string => typeof m === 'string')
        : [],
      valuationBasis: typeof r.valuationBasis === 'string' ? r.valuationBasis : 'direct',
    }));
}

function parseAssignments(body: unknown): Assignment[] {
  const rows = (body as { assignments?: unknown })?.assignments;
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((r): r is Record<string, unknown> => r !== null && typeof r === 'object')
    .map((r) => ({
      id: String(r.id ?? ''),
      scope: String(r.scope ?? ''),
      itemId: typeof r.itemId === 'string' ? r.itemId : null,
      method: String(r.method ?? ''),
      effectiveFrom: String(r.effectiveFrom ?? ''),
      reason: typeof r.reason === 'string' ? r.reason : null,
      forceRevaluation: r.forceRevaluation === true,
      createdBy: typeof r.createdBy === 'string' ? r.createdBy : null,
    }));
}

/** A layer that went to another place keeps the id of its receipt, so the id alone stands for several rows. */
type LayerRow = Layer & { key: string };
const layerKey = (l: LayerRow): string => l.key;
const assignmentKey = (a: Assignment): string => a.id;

/** The cost layers of the open item. A part of its own, so the gear names its columns only while it stands there. */
function LayerTable({ layers }: { layers: readonly Layer[] }) {
  const t = useT();
  // The FIFO layer table. Every quantity and money cell renders verbatim from the engine's layer
  // read; the value cell is the layer's remaining quantity at its own recorded unit cost, the same
  // figure the engine's FIFO consumes, never a re-valuation.
  const columns = useMemo<TableColumn<LayerRow>[]>(
    () => [
      { key: 'receiptDate', name: true, header: t('invValuation.layers.receiptDate'), kind: 'date', value: (l) => l.receiptDate },
      { key: 'remaining', header: t('invValuation.layers.remaining'), kind: 'number', value: (l) => l.remainingQty },
      { key: 'original', header: t('invValuation.layers.original'), kind: 'number', value: (l) => l.originalQty },
      { key: 'unitCost', header: t('invValuation.layers.unitCost'), kind: 'amount', value: (l) => ({ minor: l.unitCostMinor, currency: 'CHF' }) },
      {
        key: 'value',
        header: t('invValuation.layers.value'),
        kind: 'amount',
        value: (l) => ({ minor: l.remainingQty * l.unitCostMinor, currency: 'CHF' }),
      },
    ],
    [t],
  );
  const rows = useMemo(() => layers.map((l, i) => ({ ...l, key: `${l.sourceMovementId}-${i}` })), [layers]);
  const list = useTableList<LayerRow>({ id: 'cost-layers', name: t('invValuation.layers.title'), columns, rows, rowKey: layerKey, loads: 'all' });
  return <DataTable list={list} />;
}

export function InventoryValuation() {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const { can } = useCapabilities();
  const canWrite = can(CAP.manageMasterData);
  const canRun = can(CAP.post);
  const navigate = useNavigate();

  const [items, setItems] = useState<Item[]>([]);
  const [methods, setMethods] = useState<MethodRow[]>([]);
  const [defaultMethod, setDefaultMethod] = useState<string>('');
  const [defaultEffectiveFrom, setDefaultEffectiveFrom] = useState<string | null>(null);
  const [assignments, setAssignments] = useState<Assignment[]>([]);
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
  const [valuation, setValuation] = useState<ValuationRow | null>(null);
  const [totalValueMinor, setTotalValueMinor] = useState(0);

  const [asOf, setAsOf] = useState<string>(today());
  // What the person is typing; null while the field shows the recorded value (or nothing).
  const [nrvDraft, setNrvDraft] = useState<string | null>(null);
  const nrv = nrvDraft ?? '';
  // Asked for only when the company requires one (`valuation.writedown_reason_required`): the engine says so.
  const [reasonAsked, setReasonAsked] = useState(false);
  const [reason, setReason] = useState('');
  const recording = useRef(false);
  /** The day as the field last handed it on, for an act in the same moment the field is left. */
  const day = useRef(asOf);
  day.current = asOf;
  const dayField = useRef<HTMLInputElement | null>(null);

  const [loading, setLoading] = useState(true);
  // K-34: the skeleton appears only after 200ms and stays at least 300ms once shown.
  const showSkeleton = useSkeletonHold(loading);
  const [detailLoading, setDetailLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [denied, setDenied] = useState(false);
  const [writeError, setWriteError] = useState<Err | null>(null);
  // What the last recorded value does not reach, of the item on screen.
  const [recorded, setRecorded] = useState<ReturnType<typeof recordedNotes>>([]);

  const [defaultDrawer, setDefaultDrawer] = useState(false);
  const [defaultDraft, setDefaultDraft] = useState({ method: '', effectiveFrom: today(), reason: '', forceRevaluation: false });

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
      setValuation(null);
      setNrvDraft(null);
      setReasonAsked(false);
      setReason('');
      setWriteError(null);
      setRecorded([]);
      setDefaultDrawer(false);
    }
  }

  const selected = useMemo(() => items.find((i) => i.id === selectedId) ?? null, [items, selectedId]);

  const localError = useCallback(
    (e: Err | null): string | undefined => (e !== null && J03_ERROR_CODES.has(e.error) ? refusalText(t, e.cause === 'smaller_quantity' ? { ...e, error: 'smaller_quantity' } : e, { own: 'invValuation.errors' }) : undefined),
    [t],
  );

  // Every list read is numbered; only the latest may answer, so a read from the workspace just left
  // (or one a refresh overtook) never lands on screen.
  const listSeq = useRef(0);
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
    const [itemsRes, methodsRes, historyRes, rollupRes] = await Promise.all([
      client.call('list_items', { workspaceId }),
      client.call('inventory_valuation_methods', { workspaceId }),
      client.call('inventory_valuation_method_history', { workspaceId }),
      client.call('inventory_valuation_preview', { workspaceId }),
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
    if (!isErr(methodsRes.body)) {
      const body = methodsRes.body as { defaultMethod?: string; defaultEffectiveFrom?: string | null };
      setMethods(parseMethods(methodsRes.body));
      setDefaultMethod(body.defaultMethod ?? '');
      setDefaultEffectiveFrom(body.defaultEffectiveFrom ?? null);
    }
    setAssignments(isErr(historyRes.body) ? [] : parseAssignments(historyRes.body));
    setTotalValueMinor(isErr(rollupRes.body) ? 0 : ((rollupRes.body as { totalValueMinor?: number }).totalValueMinor ?? 0));
    // An item that left the list closes; nothing takes its place (D152 rule 5).
    setSelectedId((prev) => (prev !== null && parsed.some((i) => i.id === prev) ? prev : null));
    setLoading(false);
  }, [client, workspaceId]);

  // Every detail read is numbered; only the LATEST may answer into the pane. A read that a close or a
  // newer selection or as-of date overtook is dropped, so the pane never shows one item under another item's pill.
  const detailSeq = useRef(0);
  const loadDetail = useCallback(
    async (item: Item, at: string, netRealisable: string) => {
      if (workspaceId === null) return;
      if (liveWorkspace.current !== workspaceId) return;
      const mine = ++detailSeq.current;
      setDetailLoading(true);
      // lg-val-nrv-input: the field takes francs per unit ("12,50"), read exactly into Rappen.
      const parsedNrv = parseFrancsToMinor(netRealisable);
      const response = await client.call('inventory_valuation_preview', {
        workspaceId,
        itemIds: [item.id],
        asOf: at,
        ...(parsedNrv !== null ? { netRealisableValues: { [item.id]: parsedNrv } } : {}),
      });
      if (mine !== detailSeq.current || liveWorkspace.current !== workspaceId) return;
      if (isErr(response.body) && response.body.error === 'write_down_stands') {
        // A value above the recorded write-down: the figure on screen stays the one a run would book.
        setDetailLoading(false);
        return;
      }
      setValuation(isErr(response.body) ? null : (parseValuation(response.body)[0] ?? null));
      setDetailLoading(false);
    },
    [client, workspaceId],
  );

  useEffect(() => {
    void loadBase();
  }, [loadBase]);

  useEffect(() => {
    if (selected !== null) void loadDetail(selected, asOf, nrv);
    else {
      detailSeq.current += 1;
      setValuation(null);
      setDetailLoading(false);
    }
  }, [selected, asOf, nrv, loadDetail]);

  const refresh = useCallback(async () => {
    await loadBase();
    if (liveWorkspace.current !== workspaceId) return; // the answer belongs to the workspace just left
    if (selected !== null) await loadDetail(selected, asOf, nrv);
    if (liveWorkspace.current !== workspaceId) return; // the answer belongs to the workspace just left
  }, [loadBase, loadDetail, selected, asOf, nrv]);

  // The typed value belongs to one item; another item starts from its own recorded value.
  useEffect(() => {
    setNrvDraft(null);
    setReasonAsked(false);
    setReason('');
    setRecorded([]);
  }, [selectedId]);

  // The field speaks for the whole item; a statement about one place or lot is listed beside the figure.
  const statements = useMemo(() => valuation?.statements ?? [], [valuation]);
  const whole = statements.find((s) => s.locationId === null && s.lotId === null) ?? null;
  const standing = whole?.unitValueMinor ?? null;
  const liveItem = useRef(selectedId);
  liveItem.current = selectedId;

  /**
   * Record the typed value for the whole item, or take one statement back. Both say which statement this screen shows, so a
   * newer one of somebody else is never overwritten. On a refusal the screen returns to what stands. Enter on the value
   * that stands states it again for the day chosen: the review of a balance day.
   */
  const recordWriteDown = useCallback(
    async (act: 'set' | 'renew' | Statement) => {
      if (workspaceId === null || selected === null || !canWrite || recording.current) return;
      const typed = nrvDraft === null || nrvDraft.trim() === '' ? null : nrvDraft;
      const value = typed === null ? standing : parseFrancsToMinor(typed);
      if (act === 'set' || act === 'renew') {
        if (typed !== null && value === null) {
          setNrvDraft(null);
          setWriteError({ ok: false, error: 'no_amount', typed, refusedFor: selected.id });
          return;
        }
        const again = act === 'renew' && whole !== null && whole.since < asOf;
        // Typed again while a place or lot keeps a higher value of its own: stated anew, it holds there too.
        const beside = typed !== null && statements.some((s) => s !== whole && !s.bound && value !== null && s.unitValueMinor > value);
        if (value === null || (value === standing && !again && !beside) || asOf === '') {
          setNrvDraft(null);
          setWriteError(null); // the field is back at what stands, so an older refusal says nothing any more
          return;
        }
      }
      recording.current = true;
      setWriteError(null);
      setRecorded([]);
      const why = reason.trim() === '' ? {} : { reason: reason.trim() };
      const base = { workspaceId, itemId: selected.id, asOf, ...why, idempotencyKey: newKey() };
      const response =
        act === 'set' || act === 'renew'
          ? await client.call('inventory_writedown_set', { ...base, netRealisableValueMinor: value as number, seenWriteDownId: whole?.id ?? 'none' })
          : await client.call('inventory_writedown_release', {
              ...base,
              ...(act.locationId === null ? {} : { locationId: act.locationId }),
              ...(act.lotId === null ? {} : { lotId: act.lotId }),
              seenWriteDownId: act.id,
            });
      recording.current = false;
      if (liveWorkspace.current !== workspaceId) return; // the answer belongs to the workspace just left
      const sameItem = liveItem.current === selected.id;
      if (isErr(response.body)) {
        // The refusal keeps what was typed, except where a newer value of somebody else stands in its place.
        setWriteError(response.body.error === 'write_down_changed' || typed === null ? response.body : { ...response.body, typed, refusedFor: selected.id });
        if (!sameItem) return;
        if (response.body.error === 'reason_required') setReasonAsked(true);
        else setNrvDraft(null);
        // Somebody else stated a newer value: show it.
        if (response.body.error === 'write_down_changed') await loadDetail(selected, asOf, '');
        return;
      }
      if (sameItem) {
        setReasonAsked(false);
        setReason('');
        setNrvDraft(null);
        setRecorded(recordedNotes(response.body));
      }
      await loadBase();
      if (liveWorkspace.current !== workspaceId) return; // the answer belongs to the workspace just left
      if (liveItem.current === selected.id) await loadDetail(selected, asOf, '');
    },
    [workspaceId, selected, canWrite, nrvDraft, standing, whole, statements, asOf, reason, client, loadBase, loadDetail],
  );

  /**
   * The run is made on its own page and gets the day in the field and what the person says: the value being typed, or the
   * one whose refusal stands above. There it is in its field with what it takes off, or with the reason why it does not
   * count, before anything is booked. What stands is the run's to read and is never stated again here: that would bind a
   * place or lot with a value of its own. Only the value in the field that begins after the day chosen goes along, marked
   * with the day it begins, since the run does not find it. Once the day field is left, the value field speaks for that day.
   */
  const startRun = () => {
    if (workspaceId === null || selected === null) return;
    flushSync(() => dayField.current?.blur()); // a day still being typed is handed on, or marked as none
    if (day.current === '' || dayField.current?.getAttribute('aria-invalid') === 'true') {
      dayField.current?.focus();
      return;
    }
    const refused = writeError?.refusedFor === selected.id ? String(writeError.typed) : null;
    const later = whole !== null && whole.since > day.current ? { text: francs(whole.unitValueMinor), since: whole.since } : { text: '' };
    const said = nrvDraft ?? refused;
    const value = said === null ? later : { text: said };
    const lower = value.text.trim() === '' ? undefined : { itemId: selected.id, itemName: selected.name, reason: reason.trim(), ...value };
    navigate('/inventory-valuation-runs', { state: { valuationRun: { workspaceId, asOf: day.current, lower } satisfies RunStart } });
  };

  const toggleMethod = useCallback(
    async (method: string, enabled: boolean) => {
      if (workspaceId === null) return;
      setWriteError(null);
      const response = await client.call('inventory_valuation_method_set_enabled', {
        workspaceId,
        method,
        enabled,
        idempotencyKey: newKey(),
      });
      if (liveWorkspace.current !== workspaceId) return; // the answer belongs to the workspace just left
      if (isErr(response.body)) {
        setWriteError(response.body);
        return;
      }
      await refresh();
      if (liveWorkspace.current !== workspaceId) return; // the answer belongs to the workspace just left
    },
    [client, workspaceId, refresh],
  );

  const submitDefault = useCallback(async () => {
    if (workspaceId === null) return;
    setWriteError(null);
    const response = await client.call('inventory_valuation_set_default', {
      workspaceId,
      method: defaultDraft.method,
      effectiveFrom: defaultDraft.effectiveFrom,
      // The engine refuses a change that would restate movements already on the ledger unless BOTH
      // are present, so the form offers both rather than letting an operator meet a refusal with no
      // way to answer it.
      forceRevaluation: defaultDraft.forceRevaluation,
      reason: defaultDraft.reason.trim() === '' ? undefined : defaultDraft.reason.trim(),
      idempotencyKey: newKey(),
    });
    if (liveWorkspace.current !== workspaceId) return; // the answer belongs to the workspace just left
    if (isErr(response.body)) {
      setWriteError(response.body);
      return;
    }
    setDefaultDrawer(false);
    await refresh();
    if (liveWorkspace.current !== workspaceId) return; // the answer belongs to the workspace just left
  }, [client, workspaceId, defaultDraft, refresh]);

  // The append-only method-assignment trail (OR 958c Stetigkeit evidence). Actor and date come from
  // the history read verb, so this is where a real actor/date lives; the C3 provenance line is not
  // used, because the per-item valuation preview carries no actor or path.
  const historyColumns = useMemo<TableColumn<Assignment>[]>(
    () => [
      { key: 'effectiveFrom', name: true, header: t('invValuation.history.effectiveFrom'), kind: 'date', value: (a) => a.effectiveFrom },
      { key: 'scope', header: t('invValuation.history.scope'), kind: 'category', value: (a) => t(`invValuation.scope.${a.scope}`) },
      { key: 'method', name: true, header: t('invValuation.col.method'), kind: 'category', value: (a) => t(`invValuation.method.${a.method}`) },
      {
        key: 'reason',
        fill: true,
        header: t('invValuation.history.reason'),
        value: (a) => a.reason,
        render: (a) => (
          <>
            {a.reason ?? '-'}
            {a.forceRevaluation && <span className="iv-tag">{t('invValuation.history.forced')}</span>}
          </>
        ),
      },
      { key: 'actor', header: t('invValuation.history.actor'), kind: 'category', value: (a) => a.createdBy },
    ],
    [t],
  );
  const historyList = useTableList<Assignment>({ id: 'valuation-methods', name: t('invValuation.history.title'), columns: historyColumns, rows: assignments, rowKey: assignmentKey, loads: 'all' });

  if (workspaceId === null) return <NoWorkspaceState body={t('invValuation.noWorkspace')} />;
  if (denied) return <PermissionDenied title={t('invValuation.title')} />;

  // The method registry, read from the engine, as a shared DataTable. The enable toggle and the
  // default badge ride the cell render; nothing here is a figure, so no column is numeric.
  const methodColumns: DataTableColumn<MethodRow>[] = [
    { key: 'method', header: t('invValuation.col.method'), render: (m) => t(`invValuation.method.${m.method}`) },
    {
      key: 'description',
      name: true,
      header: t('invValuation.col.description'),
      render: (m) => <span className="iv-desc">{t(`invValuation.methodDesc.${m.method}`)}</span>,
    },
    {
      key: 'enabled',
      header: t('invValuation.col.enabled'),
      render: (m) => (
        <label className="iv-toggle">
          <input
            type="checkbox"
            checked={m.enabled}
            disabled={!canWrite}
            aria-label={t('invValuation.enableAria', { method: t(`invValuation.method.${m.method}`) })}
            onChange={() => void toggleMethod(m.method, !m.enabled)}
          />
        </label>
      ),
    },
    {
      key: 'default',
      header: t('invValuation.col.default'),
      render: (m) => (m.isDefault ? <span className="iv-tag">{t('invValuation.isDefault')}</span> : null),
    },
  ];

  return (
    <div className="iv">
      <SurfaceHeader
        title={t('invValuation.title')}
        help={<SurfaceHelp surface="InventoryValuation" />}
        actions={
          <>
            <p className="iv-total">
              {t('invValuation.workspaceTotal')}: <strong className="t-money">{formatMoney(totalValueMinor, 'CHF')}</strong>
            </p>
            <TableGear />
          </>
        }
        /* D187 (Berichte A): the valuation date and the net realisable value of the chosen item sit in
           the sticky header's second row; its figures follow beneath. */
        toolbar={
          selected === null ? undefined : (
            <>
              <Field label={t('invValuation.asOf')}>
                <DateField
                  inputRef={dayField}
                  value={asOf || null}
                  onChange={(iso) => {
                    day.current = iso ?? '';
                    setAsOf(iso ?? '');
                  }}
                />
              </Field>
              <Field label={t('invValuation.netRealisableValue')} explain="netRealisable">
                <input
                  className="field"
                  inputMode="decimal"
                  readOnly={!canWrite}
                  value={nrvDraft ?? (standing === null ? '' : francs(standing))}
                  onChange={(e) => setNrvDraft(e.target.value)}
                  onBlur={() => {
                    if (nrvDraft !== null && !reasonAsked) void recordWriteDown('set');
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void recordWriteDown('renew');
                  }}
                />
              </Field>
              {reasonAsked && (
                <Field label={t('invValuation.writeDownReason')}>
                  <input
                    className="field"
                    value={reason}
                    onChange={(e) => setReason(e.target.value)}
                    onBlur={() => {
                      if (reason.trim() !== '' && nrvDraft !== null) void recordWriteDown('set');
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && nrvDraft !== null) void recordWriteDown('set');
                    }}
                  />
                </Field>
              )}
              <button type="button" className="btn btn--secondary" disabled={!canRun} onMouseDown={(e) => e.preventDefault()} onClick={startRun}>
                {t('invValuation.startRun')}
              </button>
            </>
          )
        }
      />

      {failed && <ErrorBanner context="read" message={t('invValuation.error.transport')} onRetry={() => void loadBase()} />}
      {writeError && (
        <ErrorBanner error={writeError} message={writeError.error === 'no_amount' ? t('invValuation.errors.no_amount', { typed: String(writeError.typed) }) : localError(writeError)} />
      )}

      {showSkeleton ? (
        <Skeleton rows={5} height={36} />
      ) : (
        <>
          <section className="iv-panel" aria-label={t('invValuation.methodsLabel')}>
            <div className="iv-panel-head">
              <h2 className="iv-panel-title">{t('invValuation.methodsTitle')}</h2>
              <button
                type="button"
                className="btn btn--primary"
                disabled={!canWrite}
                onClick={() => {
                  setWriteError(null);
                  setDefaultDraft({ method: defaultMethod, effectiveFrom: today(), reason: '', forceRevaluation: false });
                  setDefaultDrawer(true);
                }}
              >
                {t('invValuation.changeDefault')}
              </button>
            </div>
            <p className="iv-muted">
              {t('invValuation.defaultInForce', { method: t(`invValuation.method.${defaultMethod}`) })}
              {defaultEffectiveFrom !== null && ` (${t('invValuation.since', { date: defaultEffectiveFrom })})`}
            </p>
            <DataTable columns={methodColumns} rows={methods} rowKey={(m) => m.method} caption={t('invValuation.methodsLabel')} />
          </section>

          {items.length === 0 ? (
            <EmptyState title={t('invValuation.empty.title')} hint={t('invValuation.empty.hint')} action={{ to: '/items', label: t('stock.empty_cta') }} />
          ) : (
            <div className="iv-split">
              <section className="iv-pane" aria-label={t('invValuation.listLabel')}>
                <ul className="iv-list">
                  {items.map((i) => (
                    <li key={i.id}>
                      <button
                        type="button"
                        className="iv-list-item"
                        aria-current={i.id === selectedId ? 'true' : undefined}
                        onClick={() => choose(selectedId === i.id ? null : i.id)}
                      >
                        {i.name}
                      </button>
                    </li>
                  ))}
                </ul>
              </section>

              <section className="iv-pane iv-detail" aria-label={t('invValuation.detailLabel')}>
                {selected === null ? (
                  <p className="iv-muted">{t('invValuation.selectHint')}</p>
                ) : (
                  <>
                    <div className="iv-panel-head">
                      <h2 className="iv-detail-title">{selected.name}</h2>
                      <span className="iv-tag">{t('invValuation.previewOnly')}</span>
                    </div>

                    {detailLoading ? (
                      <Skeleton rows={3} height={36} />
                    ) : valuation === null ? (
                      <p className="iv-muted">{t('invValuation.noValuation')}</p>
                    ) : (
                      <>
                        <dl className="iv-figures">
                          <div>
                            <dt>{t('invValuation.effectiveMethod')}</dt>
                            <dd>
                              {t(`invValuation.method.${valuation.method}`)}{' '}
                              <span className="iv-tag">{t(`invValuation.source.${valuation.methodSource}`)}</span>
                            </dd>
                          </div>
                          <div>
                            <dt>{t('invValuation.onHand')}</dt>
                            <dd>{valuation.qtyOnHand}</dd>
                          </div>
                          <div>
                            <dt>{t('invValuation.unitCost')}</dt>
                            <dd className="t-money">{valuation.unitCostMinor === null ? '-' : formatMoney(valuation.unitCostMinor, 'CHF')}</dd>
                          </div>
                          <div>
                            <dt>{t('invValuation.totalValue')}</dt>
                            <dd>
                              <strong className="t-money">{formatMoney(valuation.totalValueMinor, 'CHF')}</strong>
                              {/* An allocated figure is a SHARE of the item's pooled total, not a
                                  valuation of this location's own goods. Saying so on the figure
                                  itself is the point: a reader who does not know that would compare
                                  it against that location's own purchase invoices and find a gap. */}
                              {valuation.valuationBasis === 'allocated' && (
                                <>
                                  {' '}
                                  <span className="iv-tag">{t('invValuation.basis.allocated')}</span>
                                </>
                              )}
                            </dd>
                          </div>
                          {(valuation.lcmApplied || statements.length > 0) && (
                            <div>
                              <dt>{t('invValuation.writeDown')}</dt>
                              <dd>
                                {valuation.lcmApplied && <span className="iv-tag">{t('invValuation.lcmApplied')}</span>}{' '}
                                <span className="t-money">{formatMoney(valuation.writeDownMinor, 'CHF')}</span>
                                {whole !== null && canWrite && (
                                  <IconButton small icon="restore" name={t('invValuation.release')} context={t('invValuation.releaseContext')} onClick={() => void recordWriteDown(whole)} />
                                )}
                              </dd>
                              {recorded.length > 0 && (
                                <dd className="iv-muted">
                                  <WriteDownNotes notes={recorded} />
                                </dd>
                              )}
                              {statements
                                .filter((s) => s !== whole)
                                .map((s) => (
                                  <dd key={s.id} className="iv-muted">
                                    {[s.lotNumber, s.locationName].filter((x) => x !== null).join(', ')}
                                    {s.qty !== null && ` × ${s.qty}`}: <span className="t-money">{formatMoney(s.unitValueMinor, 'CHF')}</span>
                                    {s.bound && ` (${t('invValuation.bound')})`}
                                    {canWrite && (
                                      <IconButton small icon="restore" name={t('invValuation.releaseScope', { scope: s.lotNumber ?? s.locationName ?? '' })} context={t('invValuation.releaseContext')} onClick={() => void recordWriteDown(s)} />
                                    )}
                                  </dd>
                                ))}
                            </div>
                          )}
                          {valuation.varianceMinor !== null && (
                            <div>
                              <dt>{t('invValuation.variance')}</dt>
                              <dd className="t-money">{formatMoney(valuation.varianceMinor, 'CHF')}</dd>
                            </div>
                          )}
                        </dl>

                        {valuation.reason !== null && (
                          <p className="iv-reason">{t(`invValuation.reason.${valuation.reason}`)}</p>
                        )}
                        {valuation.warnings.includes('missing_unit_cost') && (valuation.uncostedQty > 0 || (valuation.method === 'weighted_average' && valuation.qtyOnHand > 0)) && (
                          <p className="iv-reason">
                            {valuation.uncostedQty > 0 ? t('invValuation.warning.missing_unit_cost', { qty: valuation.uncostedQty }) : t('invValuation.warning.uncosted_left_first')}
                            {valuation.missingCostMovementIds.length > 0 && (
                              <>
                                {' '}
                                <span className="iv-muted">{valuation.missingCostMovementIds.join(', ')}</span>
                              </>
                            )}
                          </p>
                        )}
                        {valuation.warnings.includes('transfer_cost_ignored') && (
                          <p className="iv-reason">{t('invValuation.warning.transfer_cost_ignored')}</p>
                        )}
                        {valuation.warnings.includes('unpaired_transfer_leg') && (
                          <p className="iv-reason">{t('invValuation.warning.unpaired_transfer_leg')}</p>
                        )}

                        {valuation.layers.length > 0 && (
                          <>
                            <h3 className="iv-sub">{t('invValuation.layers.title')}</h3>
                            <LayerTable layers={valuation.layers} />
                          </>
                        )}
                      </>
                    )}
                  </>
                )}
              </section>
            </div>
          )}

          <section className="iv-panel" aria-label={t('invValuation.history.title')}>
            <h2 className="iv-panel-title">{t('invValuation.history.title')}</h2>
            <DataTable
              list={historyList}
              caption={t('invValuation.history.title')}
              emptyState={<p className="iv-muted">{t('invValuation.history.empty')}</p>}
            />
          </section>
        </>
      )}

      <DetailDrawer
        open={defaultDrawer}
        onClose={() => setDefaultDrawer(false)}
        title={t('invValuation.form.defaultTitle')}
        closeLabel={t('invValuation.cancel')}
        footer={
          <>
            <button type="button" className="btn btn--ghost" onClick={() => setDefaultDrawer(false)}>
              {t('invValuation.cancel')}
            </button>
            <button type="button" className="btn btn--primary" onClick={() => void submitDefault()} disabled={!canWrite}>
              {t('invValuation.save')}
            </button>
          </>
        }
      >
        {writeError && <ErrorBanner error={writeError} message={localError(writeError)} />}
        <div className="form-stack">
          <Field label={t('invValuation.col.method')}>
            <Select
              value={defaultDraft.method}
              onChange={(value) => setDefaultDraft({ ...defaultDraft, method: value })}
              options={methods
                .filter((m) => m.enabled)
                .map((m) => ({ value: m.method, label: t(`invValuation.method.${m.method}`) }))}
              ariaLabel={t('invValuation.col.method')}
            />
          </Field>
          <Field label={t('invValuation.effectiveFrom')} hint={t('invValuation.effectiveFromHint')}>
            <DateField
              draft
              value={defaultDraft.effectiveFrom || null}
              onChange={(iso) => setDefaultDraft({ ...defaultDraft, effectiveFrom: iso ?? '' })}
            />
          </Field>
          <Field label={t('invValuation.history.reason')} explain="methodReason">
            <input value={defaultDraft.reason} onChange={(e) => setDefaultDraft({ ...defaultDraft, reason: e.target.value })} />
          </Field>
          <div className="iv-check-row">
            <label className="iv-check">
              <input
                type="checkbox"
                checked={defaultDraft.forceRevaluation}
                aria-describedby="iv-force-hint"
                onChange={(e) => setDefaultDraft({ ...defaultDraft, forceRevaluation: e.target.checked })}
              />
              <span>{t('invValuation.forceRevaluation')}</span>
            </label>
          </div>
          <p id="iv-force-hint" className="field-hint">
            {t('invValuation.forceHint')}
          </p>
        </div>
      </DetailDrawer>
    </div>
  );
}
