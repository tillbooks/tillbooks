/**
 * I02, Einkauf -> Wareneingänge (`/goods-receipts`): the surface over the goods-receipt document.
 *
 * Left, the receipts with their status, order, supplier, date and value. Right, the opened one:
 * its lines with the quantity, the unit-cost snapshot, the location, the inspection state and the
 * J02 movement each recognised line minted, plus the pure impact preview and the actions the
 * document's state allows. A draft is editable and postable; a posted one is READ-ONLY and can only
 * be reversed or have its held lines accepted / rejected; a reversed or cancelled one is inert.
 *
 * A LIST NEVER OPENS ITSELF (D152 rule 5, the /bank B2 pattern). Nothing is selected on load, so
 * Buchen and "Wareneingang verwerfen" exist only inside a receipt the person opened: a click on its
 * row, Enter or Space on the focused row, or a deep link (`?focus=<grId>`, the shape a search hit
 * opens with). Until then the list takes the whole width; a second click on the open row closes it.
 *
 * WHY THERE IS NO DATE FIELD ON THE POST BUTTON. The receipt carries ONE date, set when it is
 * opened, and every stock movement it writes is stamped with it. The engine asserts that period is
 * open at post, at accept and at reverse, so a sealed year cannot be back-charged by re-dating a
 * posting. Offering a date here would imply a choice the engine deliberately does not give.
 *
 * Status is glyph + label, never colour alone (WCAG 2.2 AA); no new colour token (design-canon).
 *
 * ## BUILT ON THE SHARED UI PRIMITIVES (D118 B2, 2026-08-24)
 *
 * The receipt master list and the line table are the shared `DataTable` now (frame overflow, sticky
 * header, density and the five states in one place), instead of a bespoke `<ul>` of buttons and a
 * hand-rolled `<table>`. The page header is the shared `SurfaceHeader`, and the create and add-line
 * overlays are the shared `DetailDrawer` (focus trap, Escape, independent body scroll). The
 * per-surface CSS that duplicated all of that is gone; what remains in GoodsReceipt.css is genuinely
 * surface-specific (the master-detail layout, the status/inspection badges, the selection and
 * over-delivery row cues, the movement cell, the over-receipt/issue markers, the audit trail,
 * the hold panel and the drawer form fields). There is no FilterBar: this surface has no search or
 * filter row, and the B2 rule is not to invent one. The C3 Provenance line (added P1.8) is preserved.
 *
 * C4 (ConsequenceLine) is NOT adopted here: no goods_receipt verb carries a non-null `dialCapability`
 * in `command-source.generated.json`. D236 (ek-gr-reverse-confirm) adds a confirm step to post and
 * reverse: the post's step also asks, on a short delivery, whether the rest stays open (ek-gr-short).
 *
 * D236 Einkauf (slice RCV) also adds: the value and the billing word on each row (ek-gr-total,
 * ek-gr-billed), the saved views (ek-list-views), the delivery note, carrier and tracking
 * (ek-gr-dn-ref, ek-gr-carrier, the latter behind `goods_receipts.carrier_fields`), the location per
 * line (ek-gr-location), changing and removing a draft line (ek-gr-edit), choosing which held lines
 * are accepted or rejected (ek-gr-inspect-lines) and the shared Dateien panel (ek-gr-files).
 *
 * THE PERMISSION GATE HERE IS A CONVENIENCE (the standing Studio rule): capabilities fail open and
 * the engine is the real gate. Write controls disable behind `manage_master_data`; a click that
 * slips through still surfaces the engine's own `permission_denied`.
 */
import { allLots } from '../../lib/lotPages';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';

import { usePageParams } from '../../lib/addressState';
import { useClient } from '../../lib/client-context';
import { choiceFrom, withHeldChoice, type HeldChoice } from '../../lib/heldChoice';
import { useKept, useKeptDay, useKeptForm } from '../../lib/useKeptForm';
import { isErr, type Err } from '../../lib/client';
import { CAP, useCapabilities } from '../../lib/capabilities';
import { useWorkspaceId } from '../../app/workspace';
import { formatMoney, useT } from '../../i18n';
import { DateField } from '../../components/DateField';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { DataTable, type DataTableColumn } from '../../components/DataTable';
import { DetailDrawer } from '../../components/DetailDrawer';
import { FilterBar } from '../../components/FilterBar';
import { Field } from '../../components/Field';
import { IconButton } from '../../components/IconButton';
import { Select } from '../../components/Select';
import { Provenance } from '../../components/Provenance';
import { EmptyState, ErrorBanner, NoWorkspaceState, PermissionDenied, useSkeletonHold, refusalText } from '../../components/states';
import { Status, type StatusKind } from '../../components/Status';
import { usePhone } from '../Journal/usePhone';
import { formatCalendar } from '../../lib/format';
import { useSeatLabel } from '../Time/seatLabels';
import { optionalReason, useAskReason } from '../../lib/useAskReason';
import { Modal } from '../../components/Modal';
import { Segmented } from '../../components/Segmented';
import { LinkedFiles } from '../Files/LinkedFiles';
import { SavedViewPicker, type SavedViewDto } from '../Customization/SavedViewPicker';
import { EntityOwnFields } from '../Customization/EntityOwnFields';
import { EvvSlot } from './EvvSlot';
import { usePref } from '../../lib/prefs';
import { PageViewMenu } from '../../components/PageViewMenu';
import { chosenList, ListColumnChips } from '../../components/PrefChips';
import { PageExplain } from '../../components/PageExplain';
import { GR_LIST_COLUMNS, GR_LIST_COLUMNS_DEFAULT } from '../../../../src/core/customization/prefDefs/purchasing.js';
import './GoodsReceipt.css';
import { bookToday } from '../../lib/bookDay';

// The post and reverse confirms are consequential: an alertdialog, passed to the shared Modal (which hosts it on a
// `div`) through a constant, as the modal-role guard asks of a role handed to a component.
const ALERT_DIALOG = 'alertdialog' as const;

/**
 * A receipt's and a line's state as the one `Status` word (K-22): an icon-set glyph beside the word,
 * never a text dingbat and never colour alone (design-canon, WCAG 2.2).
 */
const STATUS_KIND: Record<string, StatusKind> = {
  draft: 'neutral',
  posted: 'success',
  reversed: 'inactive',
  cancelled: 'inactive',
};

const INSPECTION_KIND: Record<string, StatusKind> = {
  none: 'neutral',
  pending: 'pending',
  accepted: 'success',
  rejected: 'danger',
};

/** The I02 rejection codes with a surface-scoped message. Others fall through to the global mapping. */
const I02_ERROR_CODES = new Set([
  'nothing_open',
  'qty_exceeds_open',
  'over_receipt',
  'line_already_billed',
  'location_required',
  'period_locked',
  'insufficient_stock',
  'invalid_transition',
  'order_on_hold',
  'line_place_differs',
  'invalid_qty',
  'lot_required',
  'serial_required',
  'tracking_not_applicable',
  'lot_number_taken',
  'serial_number_taken',
  // D236 (ek-list-errors): every refusal the receipt verbs return has words here.
  'cost_override_required',
  'rest_has_held_lines',
  'needs_fx_rate',
  'not_found',
  'invalid_input',
  'invalid_reference',
  'lot_item_mismatch',
  'serial_item_mismatch',
  'location_archived',
  'human_only',
]);

/** D236 (ek-gr-billed): the billing word of a posted receipt, glyph and label. */
const BILLING_KIND: Record<string, StatusKind> = {
  unbilled: 'neutral',
  partial: 'pending',
  billed: 'success',
};

const newKey = (): string => crypto.randomUUID();
const today = (): string => bookToday();

interface ReceiptRow {
  id: string;
  number: string;
  status: string;
  poId: string;
  poNumber: string;
  supplierName: string;
  receivedAt: string;
  lineCount: number;
  valueRappen: number;
  overReceiptQty: number;
  supplierDeliveryNote: string | null;
  billingStatus: string;
}

interface ReceiptLine {
  id: string;
  poLineId: string;
  description: string | null;
  qty: number;
  unitCostRappen: number;
  /** The unit cost with the decimals it is counted in, where quantity times whole Rappen misses the line's value. */
  unitCostExact: string | null;
  inspectionStatus: string;
  movementId: string | null;
  reversalMovementId: string | null;
  rejectReason: string | null;
  overReceiptQty: number;
  locationId: string | null;
  locationName: string | null;
}

interface ReceiptEvent {
  id: string;
  eventType: string;
  reason: string | null;
  actor: string | null;
  createdAt: string;
}

interface ReceiptDetail {
  id: string;
  number: string;
  status: string;
  poId: string;
  receivedAt: string;
  note: string | null;
  hasOverReceipt: boolean;
  /** D236 (ek-gr-multi-po): every order the receipt carries, the header order first. */
  poIds: string[];
  supplierDeliveryNote: string | null;
  carrier: string | null;
  tracking: string | null;
  lines: ReceiptLine[];
  events: ReceiptEvent[];
}

interface LocationOption {
  id: string;
  name: string;
}

interface PreviewLine {
  lineId: string;
  overReceiptQty: number;
  ordered: number;
  alreadyReceived: number;
  open: number;
  proposed: number;
  resultingReceived: number;
  movesStock: boolean;
  overReceipt: boolean;
  issues: string[];
}

interface Preview {
  valueRappen: number;
  postable: boolean;
  lines: PreviewLine[];
  /** Refusals that belong to the DOCUMENT, not to any line: today `period_locked`. */
  issues: string[];
  /** D236 (ek-gr-short): what the order still has open once this receipt posts. */
  restOpenQty?: number;
}

interface OpenPoLine {
  id: string;
  itemId: string | null;
  description: string | null;
  openQty: number;
  /** D354 buy-places: the place the order line goes to, when it names one. */
  locationId: string | null;
  locationName: string | null;
}

/** A J01 lot or serial the selected order line's item actually has. */
interface TrackingOption {
  id: string;
  number: string;
}

interface PoOption {
  id: string;
  number: string;
  status: string;
  supplierContactId: string;
  /** D236 (ek-po-location): where the order said the goods land, prefilled on a new receipt. */
  locationId: string | null;
}

function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const num = (v: unknown): number => (typeof v === 'number' ? v : 0);

function parseReceipts(body: unknown): ReceiptRow[] {
  return asArray<Record<string, unknown>>((body as { goodsReceipts?: unknown })?.goodsReceipts).map((r) => ({
    id: str(r.id),
    number: str(r.number),
    status: str(r.status),
    poId: str(r.poId),
    poNumber: str(r.poNumber),
    supplierName: str(r.supplierName),
    receivedAt: str(r.receivedAt),
    lineCount: num(r.lineCount),
    valueRappen: num(r.valueRappen),
    overReceiptQty: num(r.overReceiptQty),
    supplierDeliveryNote: typeof r.supplierDeliveryNote === 'string' ? r.supplierDeliveryNote : null,
    billingStatus: str(r.billingStatus),
  }));
}

const textOrNull = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);

/** 4 pieces worth 2'000.01 cost 500.0025 each: said in full, so the sum below can be checked. Null: whole Rappen say it. */
export function exactUnitCost(qty: number, unitCostRappen: number, valueRappen: number | null): string | null {
  if (valueRappen === null || qty <= 0 || qty * unitCostRappen === valueRappen) return null;
  const [whole, decimals] = (valueRappen / qty / 100).toFixed(4).split('.') as [string, string];
  return `${formatMoney(Number(whole) * 100, 'CHF').slice(0, -2)}${decimals}`;
}

function parseDetail(body: unknown): ReceiptDetail | null {
  const gr = (body as { goodsReceipt?: Record<string, unknown> })?.goodsReceipt;
  if (gr === undefined || gr === null) return null;
  return {
    id: str(gr.id),
    number: str(gr.number),
    status: str(gr.status),
    poId: str(gr.poId),
    receivedAt: str(gr.receivedAt),
    note: typeof gr.note === 'string' ? gr.note : null,
    hasOverReceipt: gr.hasOverReceipt === true,
    poIds: asArray<unknown>(gr.poIds).filter((x): x is string => typeof x === 'string'),
    supplierDeliveryNote: textOrNull(gr.supplierDeliveryNote),
    carrier: textOrNull(gr.carrier),
    tracking: textOrNull(gr.tracking),
    lines: asArray<Record<string, unknown>>(gr.lines).map((l) => ({
      id: str(l.id),
      poLineId: str(l.poLineId),
      description: typeof l.description === 'string' && l.description !== '' ? l.description : typeof l.itemName === 'string' ? l.itemName : null,
      qty: num(l.qty),
      unitCostRappen: num(l.unitCostRappen),
      unitCostExact: exactUnitCost(num(l.qty), num(l.unitCostRappen), typeof l.valueRappen === 'number' ? l.valueRappen : null),
      inspectionStatus: str(l.inspectionStatus),
      movementId: typeof l.movementId === 'string' ? l.movementId : null,
      reversalMovementId: typeof l.reversalMovementId === 'string' ? l.reversalMovementId : null,
      rejectReason: typeof l.rejectReason === 'string' ? l.rejectReason : null,
      overReceiptQty: num(l.overReceiptQty),
      locationId: typeof l.locationId === 'string' ? l.locationId : null,
      locationName: typeof l.locationName === 'string' ? l.locationName : null,
    })),
    events: asArray<Record<string, unknown>>(gr.events).map((e) => ({
      id: str(e.id),
      eventType: str(e.eventType),
      reason: typeof e.reason === 'string' ? e.reason : null,
      actor: typeof e.actor === 'string' ? e.actor : null,
      createdAt: str(e.createdAt),
    })),
  };
}

/** `embedded`: a tab of the Einkauf page, which carries the title, the help and the gear (UI pass 25.11.2026). */
export function GoodsReceipt({ embedded = false }: { embedded?: boolean } = {}) {
  const phone = usePhone();
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const { can } = useCapabilities();
  const canWrite = can(CAP.manageMasterData);
  const canCancel = canWrite && can(CAP.cancelBookings);
  // D236 ek-list-columns (`goods_receipts.columns`): the person's optional columns, in their order.
  const [columnsPref] = usePref<string[]>('goods_receipts.columns');

  const [receipts, setReceipts] = useState<ReceiptRow[]>([]);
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
  const [detail, setDetail] = useState<ReceiptDetail | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [openLines, setOpenLines] = useState<OpenPoLine[]>([]);
  const [pos, setPos] = useState<PoOption[]>([]);
  const [loading, setLoading] = useState(true);
  // K-34: the table's own skeleton, never before 200ms and never for less than 300ms once shown.
  const showSkeleton = useSkeletonHold(loading);
  // K-38: an actor is named, never printed as its raw id.
  const seatLabel = useSeatLabel();
  const [failed, setFailed] = useState(false);
  const [denied, setDenied] = useState(false);
  const [writeError, setWriteError] = useState<Err | null>(null);

  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<string | null>(null);
  const [overOnly, setOverOnly] = useState<string | null>(null);

  const [createDrawer, setCreateDrawer] = useState(false);
  const [linkedPo, setLinkedPo] = useState('');
  // A link to an order has an entry of its own, and that entry stays with the order: another one is received through «Neu».
  const kept = useKeptForm(workspaceId, linkedPo === '' ? 'goodsReceipt.new' : `goodsReceipt.new?po=${linkedPo}`, { onAct: () => setWriteError(null) });
  // null: not chosen yet, so the linked or first order and that order's location stand.
  const [pickedPo, setPickedPo] = useKept<HeldChoice | null>(kept, 'po', null);
  const [pickedLocation, setPickedLocation] = useKept<HeldChoice | null>(kept, 'location', null);
  const [newDate, setNewDate, seedDate] = useKeptDay(kept, 'receivedAt', today);
  const [newNote, setNewNote] = useKept(kept, 'note', '');
  // D236: the delivery facts and the default location of a new receipt (ek-gr-dn-ref, ek-gr-carrier, ek-gr-location).
  const [newDn, setNewDn] = useKept(kept, 'deliveryNote', '');
  const [newCarrier, setNewCarrier] = useKept(kept, 'carrier', '');
  const [newTracking, setNewTracking] = useKept(kept, 'tracking', '');
  const [locations, setLocations] = useState<LocationOption[]>([]);
  const [carrierFields, setCarrierFields] = useState(false);
  // D236 (ek-gr-multi-po, off by default): further orders of the same supplier on one receipt.
  const [multiPo, setMultiPo] = useState(false);
  // Held as a list: a Set cannot be stored.
  const [extraPos, setExtraPos] = useKept<HeldChoice[]>(kept, 'extraPos', []);
  const newPo = useMemo((): HeldChoice => {
    const linked = linkedPo === '' ? undefined : pos.find((p) => p.id === linkedPo);
    const stands = linked ?? (pickedPo === null ? pos[0] : undefined);
    return stands === undefined ? (pickedPo ?? { id: '', label: '' }) : { id: stands.id, label: stands.number };
  }, [linkedPo, pickedPo, pos]);
  const newPoId = newPo.id;
  const orderLocation = pos.find((p) => p.id === newPoId)?.locationId ?? null;
  // D236 (ek-po-location): the order's receiving location, while that still takes goods in.
  const newLocationId = pickedLocation?.id ?? (orderLocation !== null && locations.some((l) => l.id === orderLocation) ? orderLocation : '');
  /** Something typed belongs to the order on screen: a newer order must not take it over. */
  const pinOrder = (): void => setPickedPo(newPo);
  // D236 (ek-list-views): the G00 saved views over this list.
  const [views, setViews] = useState<SavedViewDto[]>([]);
  const [savedViewId, setSavedViewId] = useState<string | null>(null);
  // D236 (ek-gr-edit): the draft line the drawer changes, or null when it adds one.
  const [editLineId, setEditLineId] = useState<string | null>(null);
  const [lineLocationId, setLineLocationId] = useState('');
  // D236 (ek-gr-inspect-lines): the held lines chosen for accept or reject.
  const [heldPick, setHeldPick] = useState<Set<string>>(new Set());
  // D236 (ek-gr-reverse-confirm, ek-gr-short): the open confirm step, the rest choice and the optional note.
  const [confirm, setConfirm] = useState<'post' | 'reverse' | null>(null);
  const [restChoice, setRestChoice] = useState<'keep' | 'close'>('keep');
  const [postReason, setPostReason] = useState('');

  const [lineDrawer, setLineDrawer] = useState(false);
  const [linePoLineId, setLinePoLineId] = useState('');
  const [lineQty, setLineQty] = useState('');
  const [lineHold, setLineHold] = useState(false);
  const [lineLotId, setLineLotId] = useState('');
  const [lineSerialId, setLineSerialId] = useState('');
  const [lots, setLots] = useState<TrackingOption[]>([]);
  const [serials, setSerials] = useState<TrackingOption[]>([]);
  const [newLotNumber, setNewLotNumber] = useState('');
  const [newSerialNumber, setNewSerialNumber] = useState('');
  const [stockedItemIds, setStockedItemIds] = useState<Set<string>>(new Set());

  const [rejectReason, setRejectReason] = useState('');
  // D204: reverse and reject need no reason; the optional note shows only when the workspace asks.
  const askReason = useAskReason();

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
      setPreview(null);
      setOpenLines([]);
      setWriteError(null);
      setCreateDrawer(false);
      setLinkedPo('');
      setSavedViewId(null);
      setEditLineId(null);
      setHeldPick(new Set());
      setConfirm(null);
      setPostReason('');
      setLineDrawer(false);
      setLinePoLineId('');
      setLineQty('');
      setLineHold(false);
      setLineLotId('');
      setLineSerialId('');
      setLots([]);
      setSerials([]);
      setNewLotNumber('');
      setNewSerialNumber('');
      setRejectReason('');
    }
  }

  const localError = useCallback(
    (e: Err | null): string | undefined => (e !== null && I02_ERROR_CODES.has(e.error) ? refusalText(t, e, { own: 'goodsReceipt.errors' }) : undefined),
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
    const [listRes, poRes, itemRes, viewRes, locRes, carrierRes, multiRes] = await Promise.all([
      client.call('goods_receipt_list', { workspaceId, ...(savedViewId === null ? {} : { savedViewId }) }),
      client.call('po_list', { workspaceId }),
      client.call('list_items', { workspaceId }),
      client.call('list_saved_views', { workspaceId, entityKind: 'goods_receipt' }),
      // lg-loc-archived: only active locations take goods in.
      client.call('location_list', { workspaceId, active: true }),
      client.call('settings_get', { workspaceId, key: 'goods_receipts.carrier_fields' }),
      client.call('settings_get', { workspaceId, key: 'goods_receipts.multi_po' }),
    ]);
    if (mine !== listSeq.current || liveWorkspace.current !== workspaceId) return;
    if (isErr(listRes.body)) {
      if (listRes.body.error === 'permission_denied' || listRes.status === 403) setDenied(true);
      else setFailed(true);
      setLoading(false);
      return;
    }
    const rows = parseReceipts(listRes.body);
    setReceipts(rows);
    setViews(isErr(viewRes.body) ? [] : asArray<SavedViewDto>((viewRes.body as { savedViews?: unknown }).savedViews));
    setLocations(
      isErr(locRes.body)
        ? []
        : asArray<Record<string, unknown>>((locRes.body as { locations?: unknown }).locations)
            .filter((l) => typeof l.id === 'string')
            .map((l) => ({ id: str(l.id), name: str(l.name) || t('states.nameMissing') })),
    );
    setCarrierFields(!isErr(carrierRes.body) && (carrierRes.body as { setting?: { value?: unknown } }).setting?.value === true);
    setMultiPo(!isErr(multiRes.body) && (multiRes.body as { setting?: { value?: unknown } }).setting?.value === true);
    // Which items carry stock at all. That, not "does it already have lots", is what decides whether
    // the lot / serial fields are offered on a line (see `loadTracking`).
    setStockedItemIds(
      new Set(
        isErr(itemRes.body)
          ? []
          : asArray<Record<string, unknown>>((itemRes.body as { items?: unknown }).items)
              .filter((i) => i.trackStock === true)
              .map((i) => str(i.id)),
      ),
    );
    setPos(
      isErr(poRes.body)
        ? []
        : asArray<Record<string, unknown>>((poRes.body as { pos?: unknown }).pos)
            .filter((p) => p.kind !== 'blanket')
            .map((p) => ({
              id: str(p.id),
              number: str(p.number),
              status: str(p.status),
              supplierContactId: str(p.supplierContactId),
              locationId: typeof p.locationId === 'string' && p.locationId.length > 0 ? p.locationId : null,
            }))
            // Only an order that can still receive (never a framework agreement, only its call-offs): `sent`, or `received` with quantity reopened by
            // a reversal (D02 has no received -> sent edge, so the status alone does not say).
            .filter((p) => p.status === 'sent' || p.status === 'received'),
    );
    // A receipt that left the list closes; nothing is put in its place (D152 rule 5).
    setSelectedId((prev) => (prev !== null && rows.some((r) => r.id === prev) ? prev : null));
    setLoading(false);
  }, [client, workspaceId, savedViewId, t]);

  // Every detail read is numbered; only the LATEST may answer into the pane. A read that a close or a
  // newer selection overtook is dropped, so the pane never shows one row under another row's pill.
  const detailSeq = useRef(0);
  const loadDetail = useCallback(
    async (grId: string) => {
      if (workspaceId === null) return;
      if (liveWorkspace.current !== workspaceId) return;
      const mine = ++detailSeq.current;
      const [getRes, previewRes] = await Promise.all([
        client.call('goods_receipt_get', { workspaceId, grId }),
        client.call('goods_receipt_preview', { workspaceId, grId }),
      ]);
      if (mine !== detailSeq.current || liveWorkspace.current !== workspaceId) return;
      const parsed = isErr(getRes.body) ? null : parseDetail(getRes.body);
      setDetail(parsed);
      // D236 (ek-gr-inspect-lines): every held line starts chosen; the person unticks what stays held.
      setHeldPick(new Set((parsed?.lines ?? []).filter((l) => l.inspectionStatus === 'pending').map((l) => l.id)));
      const previewBody = isErr(previewRes.body) ? null : (previewRes.body as unknown as Preview);
      // Defensive: an older engine has no document-level array, and reading `undefined.length` in the
      // render would blank the surface rather than degrade.
      setPreview(previewBody === null ? null : { ...previewBody, issues: previewBody.issues ?? [] });
      if (parsed !== null) {
        // D236 (ek-gr-multi-po): the open lines of every order the receipt carries (one, unless the setting is on).
        const orderIds = parsed.poIds.length > 0 ? parsed.poIds : [parsed.poId];
        const poResults = await Promise.all(orderIds.map((poId) => client.call('po_get', { workspaceId, poId })));
        if (mine !== detailSeq.current || liveWorkspace.current !== workspaceId) return;
        setOpenLines(
          poResults.flatMap((poRes) =>
            isErr(poRes.body)
              ? []
              : asArray<Record<string, unknown>>((poRes.body as { lines?: unknown }).lines)
                  .map((l) => ({
                    id: str(l.id),
                    itemId: typeof l.itemId === 'string' ? l.itemId : null,
                    description: typeof l.description === 'string' && l.description !== '' ? l.description : typeof l.itemName === 'string' ? l.itemName : null,
                    openQty: num(l.openQty),
                    locationId: textOrNull(l.locationId),
                    locationName: textOrNull(l.locationName),
                  }))
                  .filter((l) => l.openQty > 0),
          ),
        );
      } else setOpenLines([]);
    },
    [client, workspaceId],
  );

  useEffect(() => {
    void loadList();
  }, [loadList]);

  useEffect(() => {
    // A changed selection never shows the previous receipt while its own read is in flight, and a
    // close retires any read still on its way.
    detailSeq.current += 1;
    setDetail(null);
    setPreview(null);
    setOpenLines([]);
    setHeldPick(new Set());
    setConfirm(null);
    if (selectedId !== null) void loadDetail(selectedId);
  }, [selectedId, loadDetail]);

  const refresh = useCallback(async () => {
    await loadList();
    if (liveWorkspace.current !== workspaceId) return; // the answer belongs to the workspace just left
    if (selectedId !== null) await loadDetail(selectedId);
    if (liveWorkspace.current !== workspaceId) return; // the answer belongs to the workspace just left
  }, [loadList, loadDetail, selectedId]);

  /** One call shape for every write: run it, surface the engine's own rejection, then re-read. */
  const run = useCallback(
    async (tool: string, input: Record<string, unknown>): Promise<boolean> => {
      if (workspaceId === null) return false;
      // A step of an act made before a switch still runs here (submitLine); it touches no banner.
      if (liveWorkspace.current === workspaceId) setWriteError(null);
      const response = await client.call(tool, { workspaceId, ...input, idempotencyKey: newKey() });
      if (liveWorkspace.current !== workspaceId) return false; // the answer belongs to the workspace just left
      if (isErr(response.body)) {
        setWriteError(response.body);
        return false;
      }
      await refresh();
      if (liveWorkspace.current !== workspaceId) return false; // the answer belongs to the workspace just left
      return true;
    },
    [client, workspaceId, refresh],
  );

  /**
   * The J01 lots and serials a receipt line may name.
   *
   * TWO THINGS HERE ARE DELIBERATE AND BOTH WERE WRONG BEFORE.
   *
   * 1. SERIALS COME FROM `serial_list`, never from `inventory_available_serials`, and WHETHER A UNIT
   *    IS ON HAND IS DECIDED BY ITS LOCATION, NOT BY ITS STATUS. `inventory_available_serials` is
   *    documented as the allocation query an agent runs BEFORE PICKING UNITS: it returns serials
   *    already IN stock, which are exactly the ones a receipt must not take again. J02 has no guard
   *    against re-receiving an on-hand serial, so a wrong predicate here is a silent double-count of
   *    a unit of one.
   *
   *    THE SIGNAL IS `currentLocationId`, and it is J02's own. `updateSerialProjection` parks a unit
   *    at a location on every inbound leg and nulls it on every outbound one, so a non-null location
   *    means on hand whatever the status column says. It is the only signal that gets all four
   *    on-hand shapes right, including the one a status check misses entirely: a CUSTOMER RETURN
   *    (`movementType:'return'` with a POSITIVE quantity) leaves the status `returned` while putting
   *    the unit physically back on the shelf.
   *
   *    STATUS IS NOT THAT SIGNAL, and reaching for it cost two rounds. `serial_create` and
   *    `serial_create_bulk` mint `status:'available'` with a NULL location, so `available` is the
   *    default state of every serial J01 can produce and most of them have never been received at
   *    all. Filtering it out hid exactly the case this picker exists for: a serial pre-registered
   *    from a supplier ASN, which could then be neither picked (no control renders for an empty
   *    list) nor retyped (`serial_number_taken`).
   *
   *    NO status is consulted. An earlier revision also excluded `reserved`, reasoning from J01's
   *    `serialArchive` that a unit somebody has spoken for should not be offered. A critic enumerated
   *    the reachable states and that clause never helped: `reserved` can only change the answer when
   *    the location is already null, and every clean `location === null` state has a movement sum of
   *    zero, so the ledger says OFFER in all of them. It had zero states where it improved agreement
   *    and one where it broke it (a serial pre-registered from an ASN and reserved before arrival was
   *    hidden, which is the very dead end this filter was rewritten to fix). Excluding a shape "in
   *    the safe direction" is the same mistake as excluding `available` was: hiding a receivable unit
   *    is not caution, it is the bug.
   *
   *    The real authority is `SUM(stock_movement.qty)` for that serial, which this surface cannot get
   *    in one read. Location is the projection J02 maintains from those very movements, so it is the
   *    faithful stand-in, and where the projection itself drifts from the sum (J02's unpaired
   *    `transfer_out` leaves it stale) that is J02's defect to close, not this filter's to guess at.
   * 2. WHETHER TO OFFER THE FIELDS AT ALL is decided by the item being STOCK-TRACKED, not by whether
   *    it already has lots. A goods receipt is the normal moment a purchased lot comes into
   *    existence, because the supplier's lot number arrives on the delivery note, so an empty list
   *    is the FIRST delivery rather than evidence of an untracked item. Hiding the fields there left
   *    the operator reading "choose a lot" with no way to choose one, which is the dead end this
   *    surface shipped.
   *
   * The engine stays the real gate: `lot_create` refuses `tracking_not_applicable` on an item that
   * is not lot-tracked, and the post still refuses `lot_required` if the field is left empty.
   */
  const loadTracking = useCallback(
    async (poLineId: string) => {
      const itemId = openLines.find((l) => l.id === poLineId)?.itemId ?? null;
      if (workspaceId === null || itemId === null) {
        setLots([]);
        setSerials([]);
        return;
      }
      const [lotRes, serialRes] = await Promise.all([
        allLots(client, { workspaceId, itemId }),
        client.call('serial_list', { workspaceId, itemId }),
      ]);
      if (liveWorkspace.current !== workspaceId) return; // the answer belongs to the workspace just left
      const pick = (body: unknown, key: string): Array<TrackingOption & { status: string; currentLocationId: string | null }> =>
        asArray<Record<string, unknown>>((body as Record<string, unknown>)?.[key])
          .map((r) => ({
            id: str(r.id),
            number: str(r.number),
            status: str(r.status),
            currentLocationId: typeof r.currentLocationId === 'string' ? r.currentLocationId : null,
          }))
          .filter((x) => x.id !== '');
      setLots(isErr(lotRes.body) ? [] : pick(lotRes.body, 'lots'));
      setSerials(
        isErr(serialRes.body)
          ? []
          : pick(serialRes.body, 'serials').filter((x) => x.currentLocationId === null),
      );
    },
    [client, workspaceId, openLines],
  );

  /** The place the order line names, or null. */
  const placeOfLine = (poLineId: string): string | null => openLines.find((l) => l.id === poLineId)?.locationId ?? null;

  const submitCreate = useCallback(async () => {
    if (newPoId === '') {
      setWriteError({ error: 'invalid_input' } as Err);
      return;
    }
    if (workspaceId === null) return;
    setWriteError(null);
    setPickedPo(newPo);
    const response = await client.call('goods_receipt_create', {
      idempotencyKey: kept.key(),
      workspaceId,
      poId: newPoId,
      receivedAt: newDate,
      note: newNote.trim() === '' ? undefined : newNote.trim(),
      // D236: the delivery facts, omitted when empty (ek-gr-dn-ref, ek-gr-carrier), and the default location.
      ...(newDn.trim() === '' ? {} : { supplierDeliveryNote: newDn.trim() }),
      ...(newCarrier.trim() === '' ? {} : { carrier: newCarrier.trim() }),
      ...(newTracking.trim() === '' ? {} : { tracking: newTracking.trim() }),
      ...(newLocationId === '' ? {} : { defaultLocationId: newLocationId }),
      ...(extraPos.length > 0 ? { poIds: extraPos.map((p) => p.id) } : {}),
    });
    if (liveWorkspace.current !== workspaceId) return; // the answer belongs to the workspace just left
    if (isErr(response.body)) {
      setWriteError(response.body);
      return;
    }
    const created = parseDetail(response.body);
    setCreateDrawer(false);
    setLinkedPo('');
    await loadList();
    if (liveWorkspace.current !== workspaceId) return; // the answer belongs to the workspace just left
    if (created !== null) choose(created.id);
  }, [client, workspaceId, newPo, newPoId, newDate, newNote, newDn, newCarrier, newTracking, newLocationId, extraPos, loadList, choose, kept, setPickedPo]);

  const lineItemId = useMemo(
    () => openLines.find((l) => l.id === linePoLineId)?.itemId ?? null,
    [openLines, linePoLineId],
  );
  /** Whether this line's item carries stock at all, which is what decides the lot / serial fields. */
  const lineIsStocked = lineItemId !== null && stockedItemIds.has(lineItemId);

  const submitLine = useCallback(async () => {
    if (detail === null || workspaceId === null) return;
    const qty = Number.parseInt(lineQty, 10);
    if (!Number.isInteger(qty) || qty <= 0) {
      setWriteError({ error: 'invalid_qty' } as Err);
      return;
    }
    setWriteError(null);
    // THE SUBMIT IS ONE ACT IN THE WORKSPACE IT WAS MADE IN (critic round 3). Every step already
    // submitted (mint the lot, mint the serial, add the line) runs to completion under this closure's
    // workspace, so a switch between the steps never strands a minted lot without its line. Only what
    // the person would SEE is suppressed after a switch: no banner, no re-read, no drawer change.
    const here = () => liveWorkspace.current === workspaceId;

    // A goods receipt is the normal moment a purchased lot or serial comes into existence, because
    // the supplier's number arrives on the delivery note. Minting it here, before the line is added,
    // is what makes the FIRST delivery of a tracked item possible at all. The engine is the gate:
    // an item that is not lot-tracked refuses with `tracking_not_applicable`, and a number already
    // used refuses with `lot_number_taken`, both of which this surface has copy for.
    let lotId = lineLotId;
    if (newLotNumber.trim() !== '' && lineItemId !== null) {
      const created = await client.call('lot_create', {
        workspaceId,
        itemId: lineItemId,
        number: newLotNumber.trim(),
        idempotencyKey: newKey(),
      });
      if (isErr(created.body)) {
        if (here()) setWriteError(created.body);
        return;
      }
      lotId = str((created.body as { lot?: Record<string, unknown> }).lot?.id);
      // The lot is WRITTEN now, whatever happens to the rest of this submit. Re-read the pickers so a
      // later failure leaves it visible in the dropdown: without this the operator retyped the same
      // number, got `lot_number_taken` ("pick it from the list instead"), and the list was empty.
      if (here()) {
        await loadTracking(linePoLineId);
        setNewLotNumber('');
        setLineLotId(lotId);
      }
    }

    let serialId = lineSerialId;
    if (newSerialNumber.trim() !== '' && lineItemId !== null) {
      const created = await client.call('serial_create', {
        workspaceId,
        itemId: lineItemId,
        number: newSerialNumber.trim(),
        // A `lot_and_serial` item needs its serial to name the lot it belongs to.
        ...(lotId === '' ? {} : { lotId }),
        idempotencyKey: newKey(),
      });
      if (isErr(created.body)) {
        if (here()) setWriteError(created.body);
        return;
      }
      serialId = str((created.body as { serial?: Record<string, unknown> }).serial?.id);
      // Same reasoning as the lot above: it exists now, so it has to be reachable now.
      if (here()) {
        await loadTracking(linePoLineId);
        setNewSerialNumber('');
        setLineSerialId(serialId);
      }
    }

    const okDone = await run('goods_receipt_upsert_lines', {
      grId: detail.id,
      ops: [
        {
          // D236 (ek-gr-edit): the drawer changes a draft line in place, or adds one.
          ...(editLineId === null ? { op: 'add', poLineId: linePoLineId } : { op: 'change', lineId: editLineId }),
          qty,
          inspectionStatus: lineHold ? 'pending' : 'none',
          // Omitted rather than sent empty: an empty string is not a missing value, and the engine
          // refuses an unknown reference with `invalid_reference` rather than throwing.
          ...(lotId === '' ? {} : { lotId }),
          ...(serialId === '' ? {} : { serialId }),
          // D236 (ek-gr-location): the line's own location; empty means the receipt's default.
          ...(lineLocationId === '' ? {} : { locationId: lineLocationId }),
        },
      ],
    });
    // The add ran under this act's workspace; after a switch nothing of its outcome is shown.
    if (!here()) return;
    if (okDone) {
      setLineDrawer(false);
      setEditLineId(null);
      setLineLocationId('');
      setLineQty('');
      setLineHold(false);
      setLineLotId('');
      setLineSerialId('');
      setNewLotNumber('');
      setNewSerialNumber('');
    } else {
      // The add failed AFTER any mint. Whatever was minted has to be in the dropdown before the
      // operator tries again.
      await loadTracking(linePoLineId);
    }
  }, [
    detail,
    workspaceId,
    client,
    lineQty,
    linePoLineId,
    lineItemId,
    lineHold,
    lineLotId,
    lineSerialId,
    newLotNumber,
    newSerialNumber,
    loadTracking,
    run,
    editLineId,
    lineLocationId,
  ]);

  const heldLines = useMemo(() => (detail?.lines ?? []).filter((l) => l.inspectionStatus === 'pending'), [detail]);
  const pickedHeld = useMemo(() => heldLines.filter((l) => heldPick.has(l.id)).map((l) => l.id), [heldLines, heldPick]);
  const locationName = useCallback((id: string | null): string => (id === null ? '' : (locations.find((l) => l.id === id)?.name ?? t('states.nameMissing'))), [locations, t]);

  /** D236 (ek-gr-edit): open the line drawer on an existing draft line, prefilled. */
  const editLine = useCallback(
    (line: ReceiptLine) => {
      setWriteError(null);
      setEditLineId(line.id);
      setLinePoLineId(line.poLineId);
      setLineQty(String(line.qty));
      setLineHold(line.inspectionStatus === 'pending');
      setLineLocationId(line.locationId ?? '');
      setLineLotId('');
      setLineSerialId('');
      void loadTracking(line.poLineId);
      setLineDrawer(true);
    },
    [loadTracking],
  );

  /** D236 (ek-gr-reverse-confirm, ek-gr-short): the confirmed post or reversal, with the choice and the note. */
  const confirmAct = useCallback(async () => {
    if (detail === null || confirm === null) return;
    const reason = optionalReason(postReason);
    const ok =
      confirm === 'post'
        ? await run('goods_receipt_post', {
            grId: detail.id,
            ...((preview?.restOpenQty ?? 0) > 0 && restChoice === 'close' ? { rest: 'close' } : {}),
            ...(reason === undefined ? {} : { reason }),
          })
        : await run('goods_receipt_reverse', { grId: detail.id, ...(reason === undefined ? {} : { reason }) });
    if (liveWorkspace.current !== workspaceId) return;
    setConfirm(null);
    setPostReason('');
    setRestChoice('keep');
    void ok;
  }, [detail, confirm, postReason, preview, restChoice, run, workspaceId]);
  const issuesFor = useCallback(
    (lineId: string): string[] => preview?.lines.find((p) => p.lineId === lineId)?.issues ?? [],
    [preview],
  );

  // D236 (ek-use-two-receipts): the order drawer's "Wareneingang erfassen" lands here with `?receiveFor=<poId>`, so
  // there is one receipt form. Once the open orders are loaded, the link opens the create drawer on that order and
  // retires itself (an order that takes no receipt any more simply opens nothing). Above every early return: a hook.
  const receiveFor = params.get('receiveFor');
  useEffect(() => {
    if (receiveFor === null || !canWrite || !pos.some((p) => p.id === receiveFor)) return;
    setWriteError(null);
    setLinkedPo(receiveFor);
    seedDate(today());
    setCreateDrawer(true);
    const next = new URLSearchParams(params);
    next.delete('receiveFor');
    setParams(next, { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [receiveFor, canWrite, pos, locations]);

  if (workspaceId === null) return <NoWorkspaceState body={t('goodsReceipt.noWorkspace')} />;
  if (denied) return <PermissionDenied title={t('goodsReceipt.title')} />;

  const needle = search.trim().toLocaleLowerCase();
  const shownReceipts = receipts.filter(
    (r) =>
      (needle === '' ||
        r.number.toLocaleLowerCase().includes(needle) ||
        r.poNumber.toLocaleLowerCase().includes(needle) ||
        r.supplierName.toLocaleLowerCase().includes(needle) ||
        (r.supplierDeliveryNote ?? '').toLocaleLowerCase().includes(needle)) &&
      (statusFilter === null || r.status === statusFilter) &&
      (overOnly === null || r.overReceiptQty > 0),
  );
  const clearFilters = () => {
    setSearch('');
    setStatusFilter(null);
    setOverOnly(null);
  };

  const isDraft = detail?.status === 'draft';
  const isPosted = detail?.status === 'posted';

  // The receipt master list. Two columns: the number over its order/supplier/date meta, and the
  // status (glyph + label, never colour alone) with the over-delivery exception badge where a buyer
  // scans. Headers are visually hidden (the compact list carried none), still named for assistive tech.
  // D236 ek-list-columns (`goods_receipts.columns`): the number and the status always; the order, supplier, date,
  // delivery note and line count ride under the number in the person's order, the value is its own column.
  const grCols = chosenList(columnsPref, GR_LIST_COLUMNS, GR_LIST_COLUMNS_DEFAULT);
  const metaOf = (r: ReceiptRow): string[] =>
    grCols.flatMap((c) => {
      if (c === 'order') return [r.poNumber];
      if (c === 'supplier') return [r.supplierName];
      if (c === 'receivedAt') return [formatCalendar(r.receivedAt)];
      if (c === 'deliveryNote') return r.supplierDeliveryNote !== null && r.supplierDeliveryNote !== undefined ? [r.supplierDeliveryNote] : [];
      if (c === 'lines') return [t('goodsReceipt.list.lineCount', { n: String(r.lineCount) })];
      return [];
    });
  const badgesOf = (r: ReceiptRow) => (
    <span className="gr-list-badges">
      <Status kind={STATUS_KIND[r.status] ?? 'neutral'} label={t(`goodsReceipt.status.${r.status}`)} />
      {/* The exception is visible where a buyer scans, not buried in the detail. Glyph AND label,
          never colour alone (design-canon, WCAG 2.2 AA). */}
      {r.overReceiptQty > 0 && (
        <Status kind="warn" label={`${t('goodsReceipt.overReceipt.badge')} +${r.overReceiptQty}`} />
      )}
      {/* D236 (ek-gr-billed): how much of a posted receipt the supplier bills consumed. */}
      {r.status === 'posted' && BILLING_KIND[r.billingStatus] !== undefined && (
        <Status kind={BILLING_KIND[r.billingStatus] ?? 'neutral'} label={t(`goodsReceipt.billing.${r.billingStatus}`)} />
      )}
    </span>
  );
  const receiptColumns: DataTableColumn<ReceiptRow>[] = [
    {
      key: 'receipt',
      header: t('goodsReceipt.col.receipt'),
      headerHidden: true,
      render: (r) => {
        const meta = metaOf(r);
        return (
          <span className="gr-list-cell">
            <span className="gr-list-number">{r.number}</span>
            {meta.length > 0 && <span className="gr-muted">{meta.join(' · ')}</span>}
            {/* A phone reads a receipt in one cell: what it is worth and where it stands below its number. */}
            {phone && (
              <span className="gr-list-line">
                {grCols.includes('value') && <span className="t-money">{formatMoney(r.valueRappen, 'CHF')}</span>}
                {badgesOf(r)}
              </span>
            )}
          </span>
        );
      },
    },
    // D236 (ek-gr-total): the value of what the receipt recognised, held and rejected lines left out.
    ...(grCols.includes('value') && !phone
      ? [
          {
            key: 'value',
            header: t('goodsReceipt.value'),
            headerHidden: true,
            numeric: true,
            render: (r: ReceiptRow) => <span className="t-money">{formatMoney(r.valueRappen, 'CHF')}</span>,
          },
        ]
      : []),
    ...(phone
      ? []
      : [
          {
            key: 'status',
            header: t('goodsReceipt.col.status'),
            headerHidden: true,
            align: 'end',
            render: badgesOf,
          } satisfies DataTableColumn<ReceiptRow>,
        ]),
  ];

  // The lines of the selected receipt: numeric qty and unit-cost right-align (DataTable `numeric`),
  // the inspection state is a glyph + label badge, whether the J02 movement was minted is said in a word (its id is nobody's name), and the note cell
  // carries the over-delivery marker, any preview issue and the rejection reason.
  const lineColumns: DataTableColumn<ReceiptLine>[] = [
    { key: 'description', name: true, header: t('goodsReceipt.col.description'), render: (l) => l.description ?? t('states.nameMissing') },
    { key: 'qty', header: t('goodsReceipt.col.qty'), numeric: true, render: (l) => l.qty },
    { key: 'unitCost', header: t('goodsReceipt.col.unitCost'), numeric: true, render: (l) => l.unitCostExact ?? formatMoney(l.unitCostRappen, 'CHF') },
    // D236 (ek-gr-location): where the line lands.
    { key: 'location', header: t('goodsReceipt.col.location'), render: (l) => l.locationName ?? locationName(l.locationId) },
    {
      key: 'inspection',
      header: t('goodsReceipt.col.inspection'),
      render: (l) => (
        <Status
          kind={INSPECTION_KIND[l.inspectionStatus] ?? 'neutral'}
          label={t(`goodsReceipt.inspection.${l.inspectionStatus}`)}
        />
      ),
    },
    {
      key: 'movement',
      header: t('goodsReceipt.col.movement'),
      render: (l) => l.reversalMovementId !== null ? t('goodsReceipt.reversed') : t(l.movementId !== null ? 'goodsReceipt.moved' : 'goodsReceipt.noMovement'),
    },
    {
      key: 'note',
      header: t('goodsReceipt.col.note'),
      render: (l) => (
        <>
          {l.overReceiptQty > 0 && (
            <Status
              className="gr-issue"
              kind="warn"
              label={t('goodsReceipt.overReceipt.line', { qty: String(l.overReceiptQty) })}
            />
          )}
          {/* Only a code this surface has copy for is translated; anything else is shown raw rather
              than asking the i18n layer for a key that does not exist (which would warn on the console
              and redden the gate). */}
          {issuesFor(l.id).map((code) => (
            <span key={code} className="gr-issue">
              {I02_ERROR_CODES.has(code) ? refusalText(t, code, { own: 'goodsReceipt.errors' }) : code}
            </span>
          ))}
          {l.rejectReason}
        </>
      ),
    },
    // D236 (ek-gr-edit): a draft line is changed or removed in place; (ek-gr-inspect-lines) a held line of a
    // posted receipt is chosen for the accept or the reject.
    ...(detail?.status === 'draft'
      ? [
          {
            key: 'actions',
            header: t('goodsReceipt.col.actions'),
            headerHidden: true,
            align: 'end' as const,
            render: (l: ReceiptLine) => (
              <span className="gr-row-actions">
                <IconButton icon="edit" small context={t('goodsReceipt.editLine')} disabled={!canWrite} onClick={() => editLine(l)} />
                <IconButton
                  icon="remove"
                  small
                  context={t('goodsReceipt.removeLine')}
                  disabled={!canWrite}
                  onClick={() => void run('goods_receipt_upsert_lines', { grId: detail.id, ops: [{ op: 'remove', lineId: l.id }] })}
                />
              </span>
            ),
          },
        ]
      : []),
    ...(detail?.status === 'posted' && heldLines.length > 0
      ? [
          {
            key: 'pick',
            header: t('goodsReceipt.col.pick'),
            headerHidden: true,
            render: (l: ReceiptLine) =>
              l.inspectionStatus === 'pending' ? (
                <input
                  type="checkbox"
                  aria-label={t('goodsReceipt.pickLine', { line: l.description ?? t('states.nameMissing') })}
                  checked={heldPick.has(l.id)}
                  onChange={(e) => {
                    const next = new Set(heldPick);
                    if (e.target.checked) next.add(l.id);
                    else next.delete(l.id);
                    setHeldPick(next);
                  }}
                />
              ) : null,
          },
        ]
      : []),
  ];

  const locationOptions = [{ value: '', label: t('goodsReceipt.form.defaultLocation') }, ...locations.map((l) => ({ value: l.id, label: l.name }))];

  // Choosing the order brings that order's location; the person may still pick another.
  const pickOrder = (poId: string): void => {
    setPickedPo({ id: poId, label: pos.find((p) => p.id === poId)?.number ?? '' });
    setPickedLocation(null);
  };


  const startReceipt = (): void => {
    setWriteError(null);
    setLinkedPo('');
    seedDate(today());
    setCreateDrawer(true);
  };

  const headerActions = (
    <>
    {!embedded && <PageViewMenu
      keys={['goods_receipts.columns']}
      allHref="/my-settings?area=goods_receipts"
      lead={
        <ListColumnChips
          prefKey="goods_receipts.columns"
          all={GR_LIST_COLUMNS}
          defaults={GR_LIST_COLUMNS_DEFAULT}
          label={t('goodsReceipt.list.columns')}
          labelOf={(c) => t(`goodsReceipt.list.column.${c}`)}
        />
      }
    />}
    <button
      type="button"
      className="btn btn--primary"
      disabled={!canWrite || pos.length === 0}
      onClick={startReceipt}
    >
      {t('goodsReceipt.new')}
    </button>
    </>
  );

  return (
    <div className="gr">
      {embedded ? (
        <div className="einkauf-tool">{headerActions}</div>
      ) : (
        <SurfaceHeader
          title={t('goodsReceipt.title')}
          help={<SurfaceHelp surface="GoodsReceipt" />}
          count={showSkeleton ? undefined : shownReceipts.length}
          actions={headerActions}
        />
      )}

      {failed && (
        <ErrorBanner context="read" message={t('goodsReceipt.error.transport')} onRetry={() => void loadList()} />
      )}

      {showSkeleton ? (
        <DataTable columns={receiptColumns} rows={[]} rowKey={(r) => r.id} loading skeletonRows={4} />
      ) : receipts.length === 0 ? (
        <EmptyState
          title={t('goodsReceipt.empty.title')}
          hint={t('goodsReceipt.empty.hint')}
          action={canWrite && pos.length > 0 ? { label: t('goodsReceipt.new'), onClick: startReceipt } : { label: t('goodsReceipt.toOrders'), to: '/purchasing' }}
        />
      ) : (
        <>
          <FilterBar
            searchValue={search}
            onSearchChange={setSearch}
            searchLabel={t('goodsReceipt.search')}
            searchPlaceholder={t('goodsReceipt.search')}
            facets={[
              {
                key: 'status',
                label: t('goodsReceipt.col.status'),
                options: ['draft', 'posted', 'reversed', 'cancelled'].map((st) => ({ value: st, label: t(`goodsReceipt.status.${st}`) })),
                value: statusFilter,
                onChange: setStatusFilter,
              },
              {
                key: 'over',
                label: t('goodsReceipt.overReceipt.badge'),
                options: [{ value: '1', label: t('goodsReceipt.overReceipt.badge') }],
                value: overOnly,
                onChange: setOverOnly,
              },
            ]}
          >
            {/* D236 (ek-list-views): the G00 saved views; the chosen one goes to goods_receipt_list as savedViewId. */}
            {views.length > 0 ? (
              <SavedViewPicker
                views={views}
                selected={savedViewId}
                label={t('goodsReceipt.savedView')}
                defaultOptionLabel={t('goodsReceipt.savedViewDefault')}
                personalGroupLabel={t('goodsReceipt.savedViewPersonal')}
                sharedGroupLabel={t('goodsReceipt.savedViewShared')}
                onSelect={setSavedViewId}
              />
            ) : null}
          </FilterBar>
          <DataTable
            columns={receiptColumns}
            rows={shownReceipts}
            rowKey={(r) => r.id}
            caption={t('goodsReceipt.listLabel')}
            isRowCurrent={(r) => r.id === selectedId}
            rowLabel={(r) => `${r.number} ${t(`goodsReceipt.status.${r.status}`)} ${r.poNumber} ${r.supplierName}`}
            emptyState={
              <EmptyState
                title={t('goodsReceipt.emptyFiltered')}
                filtered={{ onClear: clearFilters, clearLabel: t('goodsReceipt.filter.clear') }}
              />
            }
            // D187 Work through items B: the receipt opens in place under its row; a click on the row
            // or its chevron toggles it, and a deep link (`?focus=`) opens it the same way.
            expand={{
              openKey: selectedId,
              onOpenChange: (key) => choose(key),
              label: (r) => t('goodsReceipt.expandLabel', { number: r.number }),
              name: (r) => r.number,
              render: () =>
                detail === null ? null : (
                  <section className="gr-detail" aria-label={t('goodsReceipt.detailLabel')}>
              <>
                <div className="gr-detail-head">
                  <div>
                    <h2 className="gr-detail-title">{detail.number}</h2>
                    <p className="gr-muted">
                      {t('goodsReceipt.field.receivedAt')}: <strong>{formatCalendar(detail.receivedAt)}</strong>
                      {' · '}
                      <Status kind={STATUS_KIND[detail.status] ?? 'neutral'} label={t(`goodsReceipt.status.${detail.status}`)} />
                      <PageExplain of="receiptDate" />
                    </p>
                    {/* D236 (ek-gr-dn-ref, ek-gr-carrier): the delivery facts, only when the receipt has them. */}
                    {(detail.supplierDeliveryNote !== null || detail.carrier !== null || detail.tracking !== null) && (
                      <p className="gr-muted">
                        {[
                          detail.supplierDeliveryNote !== null ? `${t('goodsReceipt.field.deliveryNote')}: ${detail.supplierDeliveryNote}` : null,
                          detail.carrier !== null ? `${t('goodsReceipt.field.carrier')}: ${detail.carrier}` : null,
                          detail.tracking !== null ? `${t('goodsReceipt.field.tracking')}: ${detail.tracking}` : null,
                        ]
                          .filter((x): x is string => x !== null)
                          .join(' · ')}
                      </p>
                    )}
                    {/* C3: the quiet provenance of the receipt, from its creation event (who + when),
                        at the point of judgement. Broad rollout to other detail views is Phase 2. */}
                    {detail.events.length > 0 && (
                      <Provenance
                        origin={detail.events[0].actor !== null ? 'human' : 'unknown'}
                        actor={detail.events[0].actor === 'studio' ? 'studio' : seatLabel(detail.events[0].actor).label || null}
                        action={t(`goodsReceipt.event.${detail.events[0].eventType}`)}
                        timestamp={detail.events[0].createdAt}
                      />
                    )}
                  </div>
                  <div className="gr-actions">
                    {isDraft && (
                      <>
                        <button
                          type="button"
                          className="btn btn--secondary"
                          disabled={!canWrite || openLines.length === 0}
                          onClick={() => {
                            setWriteError(null);
                            const first = openLines[0]?.id ?? '';
                            setEditLineId(null);
                            setLineLocationId(openLines[0]?.locationId ?? '');
                            setLinePoLineId(first);
                            setLineQty(String(openLines[0]?.openQty ?? 1));
                            setLineLotId('');
                            setLineSerialId('');
                            void loadTracking(first);
                            setLineDrawer(true);
                          }}
                        >
                          {t('goodsReceipt.addLine')}
                        </button>
                        <button
                          type="button"
                          className="btn btn--primary"
                          disabled={!canWrite || preview?.postable !== true}
                          onClick={() => {
                            setWriteError(null);
                            setRestChoice('keep');
                            setPostReason('');
                            setConfirm('post');
                          }}
                        >
                          {t('goodsReceipt.post')}
                        </button>
                        <button
                          type="button"
                          className="btn btn--ghost"
                          disabled={!canWrite}
                          onClick={() => void run('goods_receipt_cancel', { grId: detail.id })}
                        >
                          {t('goodsReceipt.cancel')}
                        </button>
                      </>
                    )}
                    {isPosted && (
                      <button
                        type="button"
                        className="btn btn--secondary"
                        disabled={!canCancel}
                        onClick={() => {
                          setWriteError(null);
                          setPostReason('');
                          setConfirm('reverse');
                        }}
                      >
                        {t('goodsReceipt.reverse')}
                      </button>
                    )}
                  </div>
                </div>

                {/* WHY Post is unavailable, when the reason belongs to the document rather than to
                    any line. Without this a sealed period greyed the button out with every line
                    clean and nothing on screen explaining it, which is the exact opposite of what
                    the preview contract is for. */}
                {(preview?.issues ?? []).length > 0 && (
                  <p className="gr-issue">
                    <Status
                      kind="warn"
                      label={(preview?.issues ?? [])
                        .map((code) => (I02_ERROR_CODES.has(code) ? refusalText(t, code, { own: 'goodsReceipt.errors' }) : code))
                        .join(' ')}
                    />
                  </p>
                )}

                {writeError && !createDrawer && !lineDrawer && confirm === null && <ErrorBanner error={writeError} message={localError(writeError)} />}

                <DataTable
                  columns={lineColumns}
                  rows={detail.lines}
                  rowKey={(l) => l.id}
                  caption={t('goodsReceipt.detailLabel')}
                  emptyState={<p className="gr-muted">{t('goodsReceipt.noLines')}</p>}
                />

                {preview !== null && (
                  <p className="gr-total">
                    {t('goodsReceipt.value')}: <strong className="t-money">{formatMoney(preview.valueRappen, 'CHF')}</strong>
                  </p>
                )}

                {/* Say WHY an over-delivery is about to post rather than letting it look like a bug.
                    Shown on a draft that carries one and on a posted receipt that recorded one. */}
                {(detail.hasOverReceipt || (preview?.lines ?? []).some((l) => l.overReceiptQty > 0)) && (
                  <p className="gr-muted">
                    <PageExplain of="overReceipt" />
                    {/* D236 (ek-gr-over): the hint points to a real control, the setting on the settings screen. */}
                    <Link className="gr-settings-link" to="/settings/verkauf?focus=goods_receipts.over_receipt">
                      {t('goodsReceipt.overReceiptSetting')}
                    </Link>
                  </p>
                )}

                {isPosted && heldLines.length > 0 && (
                  <div className="gr-hold">
                    <h3 className="gr-subtitle">{t('goodsReceipt.holdTitle')}</h3>
                    {askReason && (
                      <Field label={t('goodsReceipt.form.rejectReason')} size="name">
                        <input id="gr-reject-reason" className="field" value={rejectReason} onChange={(e) => setRejectReason(e.target.value)} />
                      </Field>
                    )}
                    <div className="gr-actions">
                      <button
                        type="button"
                        className="btn btn--secondary"
                        disabled={!canWrite || pickedHeld.length === 0}
                        onClick={() => void run('goods_receipt_accept_lines', { grId: detail.id, lineIds: pickedHeld })}
                      >
                        {t('goodsReceipt.accept')}
                      </button>
                      <button
                        type="button"
                        className="btn btn--secondary"
                        disabled={!canWrite || pickedHeld.length === 0}
                        onClick={() =>
                          void run('goods_receipt_reject_lines', {
                            grId: detail.id,
                            lineIds: pickedHeld,
                            ...(optionalReason(rejectReason) === undefined ? {} : { reason: optionalReason(rejectReason) }),
                          })
                        }
                      >
                        {t('goodsReceipt.reject')}
                      </button>
                    </div>
                  </div>
                )}

                <h3 className="gr-subtitle">{t('goodsReceipt.trailTitle')}</h3>
                <ul className="gr-trail">
                  {detail.events.map((e) => (
                    <li key={e.id}>
                      <span className="t-num">{formatCalendar(e.createdAt)}</span> {t(`goodsReceipt.event.${e.eventType}`)}
                      {e.actor !== null ? ` · ${seatLabel(e.actor).label}` : ''}
                      {e.reason !== null ? ` · ${e.eventType === 'line_changed' ? t(`goodsReceipt.lineOp.${e.reason}`) : e.reason}` : ''}
                    </li>
                  ))}
                </ul>

                {/* D236 (ek-po-fields): the G00 own fields of the receipt, editable while the person may write. */}
                <EntityOwnFields
                  workspaceId={workspaceId}
                  entityKind="goods_receipt"
                  entityId={detail.id}
                  label={t('goodsReceipt.ownFields')}
                  disabled={!canWrite}
                  onError={setWriteError}
                  className="gr-own-fields"
                />

                {/* D236 (ek-ch-evv): the Veranlagungsverfügung of a posted receipt, the Einfuhrsteuer proof. */}
                {isPosted && <EvvSlot workspaceId={workspaceId} entityKind="goods_receipt" entityId={detail.id} canWrite={canWrite} onError={setWriteError} />}

                {/* D236 (ek-gr-files): the delivery-note scan and any other file, the shared E00 panel. */}
                <LinkedFiles workspaceId={workspaceId} entityKind="goods_receipt" entityId={detail.id} />
              </>
                  </section>
                ),
            }}
          />
        </>
      )}

      {createDrawer && (
        <DetailDrawer
          open
          onClose={() => setCreateDrawer(false)}
          title={t('goodsReceipt.form.createTitle')}
          closeLabel={t('goodsReceipt.close')}
          kept={kept}
          footer={
            <>
              <button type="button" className="btn btn--secondary" onClick={() => setCreateDrawer(false)}>
                {t('goodsReceipt.close')}
              </button>
              <button type="button" className="btn btn--primary" onClick={() => void submitCreate()} disabled={!canWrite}>
                {t('goodsReceipt.save')}
              </button>
            </>
          }
        >
          {writeError && <ErrorBanner error={writeError} message={localError(writeError)} />}
          <div className="form-stack">
          <Field label={t('goodsReceipt.form.po')} size="short">
            <Select
              id="gr-po"
              value={newPoId}
              onChange={(value) => {
                pickOrder(value);
                setExtraPos([]);
              }}
              disabled={linkedPo !== ''}
              options={withHeldChoice(pos.map((p) => ({ value: p.id, label: p.number })), newPo)}
              ariaLabel={t('goodsReceipt.form.po')}
            />
          </Field>
          {/* D236 (ek-gr-multi-po): further open orders of the same supplier, only while the setting is on. */}
          {(multiPo || extraPos.length > 0) &&
            (() => {
              const supplier = pos.find((p) => p.id === newPoId)?.supplierContactId ?? '';
              const offered = pos.filter((p) => p.id !== newPoId && p.supplierContactId !== '' && p.supplierContactId === supplier).map((p) => ({ id: p.id, label: p.number }));
              // One that was ticked and is no longer offered still travels, so it still shows and can be unticked.
              const siblings = [...offered, ...extraPos.filter((e) => !offered.some((p) => p.id === e.id))];
              return siblings.length === 0 ? null : (
                <fieldset className="gr-more-pos">
                  <legend>{t('goodsReceipt.form.morePos')}</legend>
                  {siblings.map((p) => (
                    <label key={p.id} className="gr-check">
                      <input
                        type="checkbox"
                        checked={extraPos.some((e) => e.id === p.id)}
                        onChange={(e) => {
                          const others = extraPos.filter((x) => x.id !== p.id);
                          pinOrder();
                          setExtraPos(e.target.checked ? [...others, p] : others);
                        }}
                      />
                      <span>{p.label}</span>
                    </label>
                  ))}
                </fieldset>
              );
            })()}
          <Field label={t('goodsReceipt.form.receivedAt')} explain="receiptDate" size="date">
            <DateField draft id="gr-date" value={newDate || null} onChange={(iso) => { pinOrder(); setNewDate(iso ?? ''); }} />
          </Field>
          <Field label={t('goodsReceipt.form.deliveryNote')} size="short">
            <input id="gr-dn" className="field" value={newDn} maxLength={200} onChange={(e) => { pinOrder(); setNewDn(e.target.value); }} />
          </Field>
          {(locations.length > 1 || (pickedLocation !== null && pickedLocation.id !== '')) && (
            <Field label={t('goodsReceipt.form.location')} size="short">
              <Select
                id="gr-location"
                value={newLocationId}
                onChange={(value) => {
                  pinOrder();
                  setPickedLocation(choiceFrom(locationOptions, value));
                }}
                options={withHeldChoice(locationOptions, pickedLocation)}
                ariaLabel={t('goodsReceipt.form.location')}
              />
            </Field>
          )}
          {(carrierFields || kept.stands('carrier', newCarrier !== '' || newTracking !== '')) && (
            <>
              <Field label={t('goodsReceipt.form.carrier')} size="short">
                <input id="gr-carrier" className="field" value={newCarrier} maxLength={200} onChange={(e) => { pinOrder(); setNewCarrier(e.target.value); }} />
              </Field>
              <Field label={t('goodsReceipt.form.tracking')} size="short">
                <input id="gr-tracking" className="field" value={newTracking} maxLength={200} onChange={(e) => { pinOrder(); setNewTracking(e.target.value); }} />
              </Field>
            </>
          )}
          <Field label={t('goodsReceipt.form.note')} size="name">
            <input id="gr-note" className="field" value={newNote} onChange={(e) => { pinOrder(); setNewNote(e.target.value); }} />
          </Field>
          </div>
        </DetailDrawer>
      )}

      {lineDrawer && detail !== null && (
        <DetailDrawer
          open
          onClose={() => setLineDrawer(false)}
          title={editLineId === null ? t('goodsReceipt.form.lineTitle') : t('goodsReceipt.form.lineEditTitle')}
          closeLabel={t('goodsReceipt.close')}
          footer={
            <>
              <button type="button" className="btn btn--secondary" onClick={() => setLineDrawer(false)}>
                {t('goodsReceipt.close')}
              </button>
              <button type="button" className="btn btn--primary" onClick={() => void submitLine()} disabled={!canWrite}>
                {t('goodsReceipt.save')}
              </button>
            </>
          }
        >
          {writeError && <ErrorBanner error={writeError} message={localError(writeError)} />}
          <div className="form-stack">
          <Field label={t('goodsReceipt.form.poLine')}>
            <Select
              id="gr-poline"
              disabled={editLineId !== null}
              value={linePoLineId}
              onChange={(value) => {
                setLinePoLineId(value);
                setLineLocationId(placeOfLine(value) ?? '');
                setLineLotId('');
                setLineSerialId('');
                void loadTracking(value);
              }}
              options={[
                ...openLines.map((l) => ({
                  value: l.id,
                  label: `${l.description ?? t('states.nameMissing')}${l.locationName !== null ? `, ${l.locationName}` : ''} (${t('goodsReceipt.form.open')}: ${l.openQty})`,
                })),
                // A line being changed may name an order line that has nothing open any more.
                ...(editLineId !== null && !openLines.some((l) => l.id === linePoLineId)
                  ? [{ value: linePoLineId, label: detail.lines.find((l) => l.id === editLineId)?.description ?? t('states.nameMissing') }]
                  : []),
              ]}
              ariaLabel={t('goodsReceipt.form.poLine')}
            />
          </Field>
          <Field label={t('goodsReceipt.form.qty')} size="code">
            <input id="gr-qty" className="field" type="number" min="1" value={lineQty} onChange={(e) => setLineQty(e.target.value)} />
          </Field>
          {locations.length > 1 && (
            <Field label={t('goodsReceipt.form.location')} size="short">
              <Select
                id="gr-line-location"
                value={lineLocationId}
                onChange={setLineLocationId}
                // A line ordered for a place arrives there unless another one is chosen: the receipt's is no answer for it.
                options={[...(placeOfLine(linePoLineId) === null ? [{ value: '', label: t('goodsReceipt.form.defaultLocation') }] : []), ...locations.map((l) => ({ value: l.id, label: l.name }))]}
                ariaLabel={t('goodsReceipt.form.location')}
              />
            </Field>
          )}
          {/* Shown only when the item actually HAS lots or serials, so an untracked item keeps the
              drawer short. Without these the surface shipped an error message ("choose a lot for the
              line") pointing at an affordance that did not exist, which is a lie rather than a
              missing polish item. The engine stays the real gate: skipping a required one still
              comes back as lot_required. */}
          {lineIsStocked && (
            <>
              {lots.length > 0 && (
                <Field label={t('goodsReceipt.form.lot')} size="short">
                  <Select
                    id="gr-lot"
                    value={lineLotId}
                    onChange={setLineLotId}
                    options={[
                      { value: '', label: t('goodsReceipt.form.noneSelected') },
                      ...lots.map((l) => ({ value: l.id, label: l.number })),
                    ]}
                    ariaLabel={t('goodsReceipt.form.lot')}
                  />
                </Field>
              )}
              <Field label={t('goodsReceipt.form.newLot')} explain="newLot" size="short">
                <input
                  id="gr-new-lot"
                  className="field"
                  value={newLotNumber}
                  onChange={(e) => setNewLotNumber(e.target.value)}
                  placeholder={t('goodsReceipt.form.optional')}
                />
              </Field>
              {serials.length > 0 && (
                <Field label={t('goodsReceipt.form.serial')} explain="returnedSerial" size="short">
                  <Select
                    id="gr-serial"
                    value={lineSerialId}
                    onChange={setLineSerialId}
                    options={[
                      { value: '', label: t('goodsReceipt.form.noneSelected') },
                      ...serials.map((o) => ({ value: o.id, label: o.number })),
                    ]}
                    ariaLabel={t('goodsReceipt.form.serial')}
                  />
                </Field>
              )}
              <Field label={t('goodsReceipt.form.newSerial')} explain="newSerial" size="short">
                <input
                  id="gr-new-serial"
                  className="field"
                  value={newSerialNumber}
                  onChange={(e) => setNewSerialNumber(e.target.value)}
                  placeholder={t('goodsReceipt.form.optional')}
                />
              </Field>
            </>
          )}
          <label className="gr-check">
            <input type="checkbox" checked={lineHold} onChange={(e) => setLineHold(e.target.checked)} />
            <span>{t('goodsReceipt.form.hold')}</span>
          </label>
          </div>
        </DetailDrawer>
      )}

      {/* D236 (ek-gr-reverse-confirm, ek-gr-short): post and reverse ask first. A short delivery chooses what
          happens to the rest; the note shows only when the workspace offers a reason field (audit.ask_reason). */}
      {confirm !== null && detail !== null && (
        <Modal
          open
          role={ALERT_DIALOG}
          onClose={() => setConfirm(null)}
          title={confirm === 'post' ? t('goodsReceipt.confirm.postTitle', { number: detail.number }) : t('goodsReceipt.confirm.reverseTitle', { number: detail.number })}
          closeLabel={t('goodsReceipt.close')}
          footer={
            <>
              <button type="button" className="btn btn--secondary" onClick={() => setConfirm(null)}>
                {t('goodsReceipt.close')}
              </button>
              <button type="button" className="btn btn--primary" disabled={!(confirm === 'reverse' ? canCancel : canWrite)} onClick={() => void confirmAct()}>
                {confirm === 'post' ? t('goodsReceipt.confirm.post') : t('goodsReceipt.confirm.reverse')}
              </button>
            </>
          }
        >
          {writeError && <ErrorBanner error={writeError} message={localError(writeError)} />}
          <div className="form-stack">
            {confirm === 'post' && preview !== null && (
              <p>
                {t('goodsReceipt.value')}: <strong className="t-money">{formatMoney(preview.valueRappen, 'CHF')}</strong>
              </p>
            )}
            {confirm === 'post' && (preview?.restOpenQty ?? 0) > 0 && (
              <Segmented
                label={t('goodsReceipt.confirm.restLabel', { qty: String(preview?.restOpenQty ?? 0) })}
                value={restChoice}
                onChange={setRestChoice}
                options={[
                  { value: 'keep', label: t('goodsReceipt.confirm.restKeep') },
                  { value: 'close', label: t('goodsReceipt.confirm.restClose') },
                ]}
              />
            )}
            {askReason && (
              <Field label={confirm === 'post' ? t('goodsReceipt.form.postReason') : t('goodsReceipt.form.reverseReason')} size="name">
                <input id="gr-confirm-reason" className="field" value={postReason} onChange={(e) => setPostReason(e.target.value)} />
              </Field>
            )}
          </div>
        </Modal>
      )}
    </div>
  );
}

export { STATUS_KIND };
