/**
 * D02, Einkauf (`/purchasing`): PO -> goods receipt -> 3-way match, plus supplier prices.
 *
 * ONE READ SERVES THE LIST (`po_list`), one serves the open order (`po_get`, carrying its lines,
 * receipts and match records). The lifecycle is a set of actions whose availability follows the PO's
 * status, each a thin call to a `po_*` / `receipt_record` verb: send (P8, files the PDF and stops
 * without transmitting), record a goods receipt (mints the D01 stock movement through stock.move),
 * close-short, cancel and revise. The Offene Mengen tab reads `po_open_lines`; the Lieferantenpreise tab
 * reads/writes `supplier_price_*`. D02 POSTS NOTHING here: the money effect lives on the A17 bill.
 *
 * THE PERMISSION GATE HERE IS A CONVENIENCE, NOT THE ENFORCEMENT (the standing Studio rule): the engine
 * is the real gate. Without the read right the surface is a padlock panel, never an empty list.
 *
 * ## BUILT ON THE SHARED UI PRIMITIVES (D118 B2, 2026-08-24)
 *
 * The page header is the shared `SurfaceHeader`. Every list is the shared `DataTable`, the forms and the
 * order detail are the shared `DetailDrawer`. What stays is genuinely D02-specific: the tab strip, the
 * status glyph+label, the order/receipt/price forms and the embedded 3-way-match panel (BillMatchPanel).
 *
 * ## D236 Einkauf, slice PO
 *
 * One form creates AND edits a draft (the edit of a draft used to have no Studio path): supplier (suppliers
 * first), currency, order and delivery date, note, the delivery and terms members, and lines that are an item
 * or free text, with a de-CH decimal quantity and price (`lib/decimalInput`, never `parseFloat`), the purchase
 * VAT code pre-filled from `po_line_suggest` and the supplier price shown before saving. A SENT order is never
 * edited here: «Ändern» opens its versioned amendment (`po_revise`, the I01 facade, on `/po-versions`). The
 * detail shows net, expected VAT and gross, the supplier's confirmation, the files (E00), the history and the
 * own fields (G00); the list has a saved-view picker, server filters and the to-send, unconfirmed and overdue
 * facets.
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { CAP, useCapabilities } from '../../lib/capabilities';
import { useWorkspaceId } from '../../app/workspace';
import { useI18n, useT, formatMoney, formatDate } from '../../i18n';
import { EmptyState, ErrorBanner, NoWorkspaceState, PermissionDenied, refusalText } from '../../components/states';
import { DataTable, type DataTableColumn } from '../../components/DataTable';
import { Select } from '../../components/Select';
import { Field } from '../../components/Field';
import { FilterBar } from '../../components/FilterBar';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { DetailDrawer } from '../../components/DetailDrawer';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { OverflowMenu } from '../../components/OverflowMenu';
import { Status, type StatusKind } from '../../components/Status';
import { Tabs } from '../../components/Tabs';
import { IconButton } from '../../components/IconButton';
import { DateField } from '../../components/DateField';
import { parseQtyMilli, parseUnitPriceMicro, formatUnitPriceMicro, formatQtyMilli } from '../../lib/decimalInput';
import { useAskReason, optionalReason } from '../../lib/useAskReason';
import { SavedViewPicker, type SavedViewDto } from '../Customization/SavedViewPicker';
import { CustomFieldRow, type FieldDefDto } from '../Customization/CustomFieldRow';
import { LinkedFiles } from '../Files/LinkedFiles';
import type { VatCode } from '../Vat/types';
import { SupplierScorecard } from './SupplierScorecard';
import { SupplierPrices } from './SupplierPrices';
import { PoBillDraftButton } from './PoBillDraftButton';
import { usePref } from '../../lib/prefs';
import { PageViewMenu } from '../../components/PageViewMenu';
import { chosenList, ListColumnChips } from '../../components/PrefChips';
import { PO_LIST_COLUMNS, PO_LIST_COLUMNS_DEFAULT } from '../../../../src/core/customization/prefDefs/purchasing.js';
import { ChainMarks, OrderPanel, chainMarks } from './OrderPanel';
import './Purchasing.css';
import './OrderPanel.css';
import { bookDayOf } from '../../lib/bookDay';

const newKey = () => crypto.randomUUID();

interface PoRow {
  id: string;
  number: string;
  supplierContactId: string;
  status: string;
  revision: number;
  currency: string;
  totalRappen: number;
  netRappen?: number;
  vatRappen?: number;
  grossRappen?: number;
  orderDate?: string | null;
  expectedOn: string | null;
  note?: string | null;
  supplierReference?: string | null;
  confirmedOn?: string | null;
  confirmedDeliveryOn?: string | null;
  deliverToText?: string | null;
  locationId?: string | null;
  paymentTermsDays?: number | null;
  incoterm?: string | null;
  incotermPlace?: string | null;
  shipVia?: string | null;
  headerText?: string | null;
  footerText?: string | null;
  billingStatus?: string;
  overdue?: boolean;
  unconfirmed?: boolean;
  approvalStatus?: string | null;
  sentFileId?: string | null;
  totalBaseRappen?: number;
  confirmBy?: string | null;
  deliverToKind?: string | null;
  deliverToContactId?: string | null;
  ownerId?: string | null;
  projectId?: string | null;
  cancelReason?: string | null;
  kind?: string;
  validFrom?: string | null;
  validTo?: string | null;
  blanketId?: string | null;
  dropship?: boolean;
  /** D236 ek-send-mail: the last paper mailed to the supplier. */
  mailedAt?: string | null;
  mailedTo?: string | null;
}

interface PoLine {
  id: string;
  itemId: string | null;
  description: string | null;
  qty: number;
  qtyMilli?: number;
  unitPriceRappen: number;
  unitPriceMicro?: number;
  priceUnit?: number;
  lineTotalRappen?: number;
  taxCode?: string | null;
  supplierSku?: string | null;
  projectId?: string | null;
  expectedOn?: string | null;
  purchaseUnit?: string | null;
  purchaseFactor?: number | null;
  receivedQty: number;
  billedQty: number;
  openQty: number;
}

/** One bill of the order (`po_bill_links`, ek-use-bill-link). */
interface BillLink {
  billId: string;
  billNumber: string | null;
  billStatus: string | null;
  billCurrency: string | null;
  billNetMinor: number | null;
  source: string;
}

interface ProjectOpt {
  id: string;
  code?: string | null;
  name: string;
}

interface MemberOpt {
  id: string;
  name: string;
}

/** The workspace settings the drawer and the form read (each a side read that degrades to its default). */
interface PoSettings {
  approvalThreshold: number;
  allowReopen: boolean;
  allowDelete: boolean;
  lineDates: boolean;
  /** D236 W3PO: blanket orders (ek-blanket) and purchase units (ek-line-unit). */
  blankets: boolean;
  purchaseUnits: boolean;
  /** ek-line-catalog: `supplier_first` lists the supplier's priced items first in the line's item picker. */
  supplierFirst: boolean;
  /** ek-list-bulk (`purchasing.bulk_actions`): row selection to send, print or cancel several orders at once. */
  bulkActions: boolean;
}

/** D236 ek-list-columns (`purchasing.columns`): the optional columns a stored list names, known ones, in ITS order. */
export function poListColumns(stored: unknown): string[] {
  return chosenList(stored, PO_LIST_COLUMNS, PO_LIST_COLUMNS_DEFAULT);
}

/** A PDF the engine answered as base64, handed to the browser as a download. */
function downloadPdf(base64: string, filename: string): void {
  if (typeof URL.createObjectURL !== 'function') return;
  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  const url = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

/** D236 ek-list-bulk: the per-order verbs the bulk bar runs, in its order. */
export const PO_BULK_ACTIONS = ['send', 'print', 'cancel'] as const;
export type PoBulkAction = (typeof PO_BULK_ACTIONS)[number];

/** One order's outcome of a bulk step: done, or the refusal its own verb answered. */
export interface PoBulkOutcome {
  poId: string;
  number: string;
  ok: boolean;
  error: Err | null;
}

/** ek-blanket-remaining: the derived agreement `po_get` carries for a blanket. */
interface BlanketView {
  validFrom: string | null;
  validTo: string | null;
  state: string;
  lines: { blanketLineId: string; itemId: string | null; description: string | null; agreedQty: number; calledOffQty: number; remainingQty: number }[];
  callOffs: { poId: string; number: string; status: string }[];
}

interface Receipt {
  id: string;
  locationId: string;
  receivedAt: string;
}

interface MatchRow {
  id: string;
  billId: string;
  status: string;
  priceVarianceRappen: number;
}

interface PoDetail {
  po: PoRow;
  lines: PoLine[];
  receipts: Receipt[];
  matches: MatchRow[];
  blanket?: BlanketView;
}

interface OpenLine {
  lineId: string;
  poId: string;
  poNumber: string;
  itemId: string | null;
  qty: number;
  receivedQty: number;
  openQty: number;
}

interface ItemOpt {
  id: string;
  name: string;
}

interface LocationOpt {
  id: string;
  name: string;
  archived: boolean;
}

interface ContactOpt {
  id: string;
  name: string;
  partyRole?: string;
  roles?: string[];
}

interface PriceRow {
  id: string;
  supplierContactId: string;
  itemId: string;
  supplierSku: string | null;
  priceRappen: number;
  currency: string;
  validFrom: string;
  leadTimeDays: number | null;
}

interface HistoryEvent {
  event_type: string;
  event_at: string;
  actor: string | null;
  summary: string;
}

/**
 * An order's state as the one `Status` word (K-22): an icon-set glyph beside the word, never a text
 * glyph and never colour alone (spec §6, WCAG 2.2). A draft has nothing to act on yet, a sent order
 * waits for its goods, a received one is done, a closed or cancelled one is out of play.
 */
const STATUS_KIND: Record<string, StatusKind> = {
  draft: 'neutral',
  sent: 'pending',
  received: 'success',
  closed: 'inactive',
  cancelled: 'inactive',
};

/** D236 ek-match-label: a match row's OWN state, never the order's. */
const MATCH_KIND: Record<string, StatusKind> = { matched: 'success', variance: 'warn', overridden: 'pending' };

/** The purchase VAT kinds a line may carry (the engine's chokepoint refuses the rest). */
const PURCHASE_KINDS = new Set(['input', 'reverse_charge', 'import', 'exempt']);
const CURRENCIES = ['CHF', 'EUR', 'USD', 'GBP'];
const INCOTERMS = ['EXW', 'FCA', 'CPT', 'CIP', 'DAP', 'DPU', 'DDP', 'FAS', 'FOB', 'CFR', 'CIF'];

type Tab = 'orders' | 'open' | 'prices' | 'scorecard';
type Facet = 'toSend' | 'unconfirmed' | 'overdue';

interface LineDraft {
  itemId: string;
  description: string;
  qty: string;
  price: string;
  priceUnit: string;
  taxCode: string;
  /** ek-use-project: the line's project ('' = the order's). ek-line-date: the line's own date. */
  projectId: string;
  expectedOn: string | null;
  /** ek-line-unit: the purchase unit and its factor in stock units ('' = the stock unit). */
  purchaseUnit: string;
  purchaseFactor: string;
  /** The supplier price `po_line_suggest` found, shown before saving (ek-line-price-show). */
  suggestedMicro: number | null;
  suggestedCurrency: string | null;
  suggestedSource: string | null;
}

const EMPTY_LINE: LineDraft = { itemId: '', description: '', qty: '1', price: '', priceUnit: '1', taxCode: '', projectId: '', expectedOn: null, purchaseUnit: '', purchaseFactor: '', suggestedMicro: null, suggestedCurrency: null, suggestedSource: null };

interface OrderDraft {
  poId: string | null;
  supplierId: string;
  currency: string;
  orderDate: string | null;
  expectedOn: string | null;
  note: string;
  deliverToText: string;
  locationId: string;
  incoterm: string;
  incotermPlace: string;
  shipVia: string;
  paymentTermsDays: string;
  headerText: string;
  footerText: string;
  /** ek-blanket: the kind of a new order, the blanket's term; ek-blanket-calloff: the blanket a call-off draws on. */
  kind: string;
  validFrom: string | null;
  validTo: string | null;
  blanketId: string | null;
  /** ek-po-confirm-by, ek-po-buyer, ek-po-deliver-to, ek-po-project-head. */
  confirmBy: string | null;
  ownerId: string;
  deliverToKind: string;
  deliverToContactId: string;
  projectId: string;
  lines: LineDraft[];
}

const EMPTY_ORDER: OrderDraft = {
  poId: null,
  supplierId: '',
  currency: 'CHF',
  orderDate: null,
  expectedOn: null,
  note: '',
  deliverToText: '',
  locationId: '',
  incoterm: '',
  incotermPlace: '',
  shipVia: '',
  paymentTermsDays: '',
  headerText: '',
  footerText: '',
  kind: 'order',
  validFrom: null,
  validTo: null,
  blanketId: null,
  confirmBy: null,
  ownerId: '',
  deliverToKind: 'own',
  deliverToContactId: '',
  projectId: '',
  lines: [{ ...EMPTY_LINE }],
};

function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

function settingValueOf(body: unknown): unknown {
  const setting = body !== null && typeof body === 'object' ? (body as { setting?: unknown }).setting : undefined;
  return setting !== null && typeof setting === 'object' ? (setting as { value?: unknown }).value : undefined;
}

/** A contact that is a supplier: the vendor role, or a supplier role among its roles (ek-use-supplier-pick). */
function isSupplier(c: ContactOpt): boolean {
  return c.partyRole === 'vendor' || c.partyRole === 'both' || (c.roles ?? []).some((r) => /lieferant|supplier|vendor/i.test(r));
}

/** A stored order as the form's draft (the edit of a draft). */
function draftOf(d: PoDetail): OrderDraft {
  const p = d.po;
  return {
    poId: p.id,
    supplierId: p.supplierContactId,
    currency: p.currency,
    orderDate: p.orderDate ?? null,
    expectedOn: p.expectedOn,
    note: p.note ?? '',
    deliverToText: p.deliverToText ?? '',
    locationId: p.locationId ?? '',
    incoterm: p.incoterm ?? '',
    incotermPlace: p.incotermPlace ?? '',
    shipVia: p.shipVia ?? '',
    paymentTermsDays: p.paymentTermsDays === null || p.paymentTermsDays === undefined ? '' : String(p.paymentTermsDays),
    headerText: p.headerText ?? '',
    footerText: p.footerText ?? '',
    kind: p.kind ?? 'order',
    validFrom: p.validFrom ?? null,
    validTo: p.validTo ?? null,
    blanketId: p.blanketId ?? null,
    confirmBy: p.confirmBy ?? null,
    ownerId: p.ownerId ?? '',
    deliverToKind: p.deliverToKind ?? 'own',
    deliverToContactId: p.deliverToContactId ?? '',
    projectId: p.projectId ?? '',
    lines: d.lines.map((l) => ({
      itemId: l.itemId ?? '',
      description: l.description ?? '',
      qty: formatQtyMilli(l.qtyMilli ?? l.qty * 1000),
      price: formatUnitPriceMicro(l.unitPriceMicro ?? l.unitPriceRappen * 10_000),
      priceUnit: String(l.priceUnit ?? 1),
      taxCode: l.taxCode ?? '',
      // A line that carries the order's project shows '' (it follows the head); another project is its own.
      projectId: l.projectId !== null && l.projectId !== undefined && l.projectId !== p.projectId ? l.projectId : '',
      expectedOn: l.expectedOn ?? null,
      purchaseUnit: l.purchaseUnit ?? '',
      purchaseFactor: l.purchaseFactor !== null && l.purchaseFactor !== undefined ? String(l.purchaseFactor) : '',
      suggestedMicro: null,
      suggestedCurrency: null,
      suggestedSource: null,
    })),
  };
}

/** The draft as the `po_upsert` body, or the key of the first line that does not read (a typed refusal). */
export function upsertBodyOf(draft: OrderDraft): { body: Record<string, unknown> } | { bad: 'qty' | 'price' } {
  const lines: Record<string, unknown>[] = [];
  for (const l of draft.lines) {
    if (l.itemId === '' && l.description.trim() === '') continue;
    const qtyMilli = parseQtyMilli(l.qty);
    if (qtyMilli === null) return { bad: 'qty' };
    const line: Record<string, unknown> = { qtyMilli };
    if (l.itemId !== '') line.itemId = l.itemId;
    if (l.description.trim() !== '') line.description = l.description.trim();
    if (l.price.trim() !== '') {
      const micro = parseUnitPriceMicro(l.price);
      if (micro === null) return { bad: 'price' };
      line.unitPriceMicro = micro;
    } else if (l.itemId === '') {
      line.unitPriceMicro = 0;
    }
    if (l.priceUnit !== '1') line.priceUnit = Number(l.priceUnit);
    if (l.taxCode !== '') line.taxCode = l.taxCode;
    if (l.projectId !== '') line.projectId = l.projectId;
    if (l.expectedOn !== null) line.expectedOn = l.expectedOn;
    if (l.purchaseUnit.trim() !== '' && /^\d+$/.test(l.purchaseFactor.trim())) {
      line.purchaseUnit = l.purchaseUnit.trim();
      line.purchaseFactor = Number(l.purchaseFactor.trim());
    }
    lines.push(line);
  }
  const text = (v: string) => (v.trim() === '' ? null : v.trim());
  const body: Record<string, unknown> = {
    ...(draft.poId === null ? { supplierContactId: draft.supplierId } : { poId: draft.poId }),
    ...(draft.poId === null && draft.kind === 'blanket' ? { kind: 'blanket' } : {}),
    ...(draft.poId === null && draft.blanketId !== null ? { blanketId: draft.blanketId } : {}),
    ...(draft.kind === 'blanket' ? { validFrom: draft.validFrom, validTo: draft.validTo } : {}),
    currency: draft.currency,
    lines,
    note: text(draft.note),
    deliverToText: text(draft.deliverToText),
    locationId: draft.locationId === '' ? null : draft.locationId,
    incoterm: draft.incoterm === '' ? null : draft.incoterm,
    incotermPlace: text(draft.incotermPlace),
    shipVia: text(draft.shipVia),
    // ek-po-texts: an empty text on a NEW order is left out, so the workspace's standing text applies; on an edit it clears.
    ...(draft.poId === null && text(draft.headerText) === null ? {} : { headerText: text(draft.headerText) }),
    ...(draft.poId === null && text(draft.footerText) === null ? {} : { footerText: text(draft.footerText) }),
    confirmBy: draft.confirmBy,
    ownerId: draft.ownerId === '' ? null : draft.ownerId,
    deliverToKind: draft.deliverToKind,
    deliverToContactId: draft.deliverToKind === 'customer' && draft.deliverToContactId !== '' ? draft.deliverToContactId : null,
    projectId: draft.projectId === '' ? null : draft.projectId,
  };
  if (draft.orderDate !== null) body.orderDate = draft.orderDate;
  body.expectedOn = draft.expectedOn;
  if (draft.paymentTermsDays.trim() !== '') {
    const days = Number.parseInt(draft.paymentTermsDays, 10);
    if (Number.isInteger(days)) body.paymentTermsDays = days;
  } else {
    body.paymentTermsDays = null;
  }
  return { body };
}

/** The Einkauf page's order layouts (`purchasing.page_layout`): A the list whose row opens below, C list and order side by side. */
export type PurchasingLayout = 'list' | 'split';

/**
 * `embedded`: the Bestellungen tab of the Einkauf page (UI pass 25.11.2026), which carries the title, the help and the
 * gear. Embedded, a row opens the order in place (`layout` list) or beside the list (`layout` split), and the full
 * order (the drawer, every verb) opens from the panel. Standalone the surface keeps its drawer on a row click.
 */
export function Purchasing({ embedded = false, layout = 'list' }: { embedded?: boolean; layout?: PurchasingLayout } = {}) {
  const t = useT();
  const { locale } = useI18n();
  const client = useClient();
  const navigate = useNavigate();
  const workspaceId = useWorkspaceId();
  const { can } = useCapabilities();
  const askReason = useAskReason();

  const [tab, setTab] = useState<Tab>('orders');
  const [pos, setPos] = useState<PoRow[]>([]);
  const [contactRows, setContactRows] = useState<ContactOpt[]>([]);
  const [items, setItems] = useState<ItemOpt[]>([]);
  const [locations, setLocations] = useState<LocationOpt[]>([]);
  const [openLines, setOpenLines] = useState<OpenLine[]>([]);
  const [prices, setPrices] = useState<PriceRow[]>([]);
  const [codes, setCodes] = useState<VatCode[]>([]);
  const [views, setViews] = useState<SavedViewDto[]>([]);
  const [fieldDefs, setFieldDefs] = useState<FieldDefDto[]>([]);
  const [priceUnitsOn, setPriceUnitsOn] = useState(false);
  const [shipMethods, setShipMethods] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [denied, setDenied] = useState(false);
  const [writeError, setWriteError] = useState<Err | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<string | null>(null);
  const [supplierFilter, setSupplierFilter] = useState<string | null>(null);
  const [facet, setFacet] = useState<string | null>(null);
  const [fromDay, setFromDay] = useState<string | null>(null);
  const [toDay, setToDay] = useState<string | null>(null);
  const [savedViewId, setSavedViewId] = useState<string | null>(null);

  const [draft, setDraft] = useState<OrderDraft | null>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  // Embedded, the drawer (the full order) opens only from the panel's "Alle Aktionen"; the row itself opens in place.
  const [full, setFull] = useState(false);
  const [searchParams] = useSearchParams();
  const deepPo = searchParams.get('po');
  useEffect(() => {
    if (deepPo !== null && deepPo !== '') setOpenId(deepPo);
  }, [deepPo]);
  const [detail, setDetail] = useState<PoDetail | null>(null);
  const [history, setHistory] = useState<HistoryEvent[]>([]);
  const [fieldValues, setFieldValues] = useState<Record<string, unknown>>({});
  const [bills, setBills] = useState<BillLink[]>([]);
  const [projects, setProjects] = useState<ProjectOpt[]>([]);
  const [members, setMembers] = useState<MemberOpt[]>([]);
  const [poSettings, setPoSettings] = useState<PoSettings>({ approvalThreshold: 0, allowReopen: false, allowDelete: false, lineDates: false, blankets: false, purchaseUnits: false, supplierFirst: false, bulkActions: false });
  // D236 ek-list-columns: the person's columns; ek-list-bulk: the selection and the outcome of the last bulk step.
  const [columnsPref] = usePref<string[]>('purchasing.columns');
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [bulkOutcome, setBulkOutcome] = useState<PoBulkOutcome[] | null>(null);
  const [bulkRunning, setBulkRunning] = useState(false);

  const canWrite = can(CAP.manageMasterData);
  const contacts = useMemo(() => new Map(contactRows.map((c) => [c.id, c.name])), [contactRows]);

  // The server filters (ek-list-filters) and the saved view (ek-list-views) go to the list read itself.
  const listFilters = useMemo(() => {
    const f: Record<string, unknown> = {};
    if (fromDay !== null) f.from = fromDay;
    if (toDay !== null) f.to = toDay;
    if (facet === 'overdue') f.overdue = true;
    if (facet === 'unconfirmed') f.unconfirmed = true;
    if (facet === 'toSend') f.status = 'draft';
    if (savedViewId !== null) f.savedViewId = savedViewId;
    return f;
  }, [fromDay, toDay, facet, savedViewId]);

  const load = useCallback(async () => {
    if (workspaceId === null) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setFailed(false);
    setDenied(false);
    const [listed, contactList, itemList, onHand, open, priceList, vatCodes, savedViews, defs, unitsSetting, shipSetting, projectList, memberList, ...flags] = await Promise.all([
      client.call('po_list', { workspaceId, ...listFilters }),
      client.call('list_contacts', { workspaceId }),
      client.call('list_items', { workspaceId }),
      client.call('stock_on_hand', { workspaceId }),
      client.call('po_open_lines', { workspaceId }),
      client.call('supplier_price_list', { workspaceId }),
      client.call('vat_codes', { workspaceId }),
      client.call('list_saved_views', { workspaceId, entityKind: 'po' }),
      client.call('list_field_defs', { workspaceId, entityKind: 'po' }),
      client.call('settings_get', { workspaceId, key: 'purchasing.price_units' }),
      client.call('settings_get', { workspaceId, key: 'purchasing.ship_methods' }),
      client.call('project_list', { workspaceId }),
      client.call('list_members', { workspaceId }),
      client.call('settings_get', { workspaceId, key: 'purchasing.approval_threshold_rappen' }),
      client.call('settings_get', { workspaceId, key: 'purchasing.allow_reopen' }),
      client.call('settings_get', { workspaceId, key: 'purchasing.allow_delete_draft' }),
      client.call('settings_get', { workspaceId, key: 'purchasing.line_dates' }),
      client.call('settings_get', { workspaceId, key: 'purchasing.blankets' }),
      client.call('settings_get', { workspaceId, key: 'purchasing.purchase_units' }),
      client.call('settings_get', { workspaceId, key: 'purchasing.item_picker' }),
      client.call('settings_get', { workspaceId, key: 'purchasing.bulk_actions' }),
    ]);
    if (isErr(listed.body)) {
      if (listed.body.error === 'permission_denied' || listed.status === 403) setDenied(true);
      else setFailed(true);
      setLoading(false);
      return;
    }
    setPos(asArray<PoRow>((listed.body as { pos?: unknown }).pos));
    if (!isErr(contactList.body)) setContactRows(asArray<ContactOpt>((contactList.body as { contacts?: unknown }).contacts));
    if (!isErr(itemList.body)) setItems(asArray<ItemOpt>((itemList.body as { items?: unknown }).items));
    if (!isErr(onHand.body)) setLocations(asArray<LocationOpt>((onHand.body as { locations?: unknown }).locations));
    if (!isErr(open.body)) setOpenLines(asArray<OpenLine>((open.body as { lines?: unknown }).lines));
    if (!isErr(priceList.body)) setPrices(asArray<PriceRow>((priceList.body as { prices?: unknown }).prices));
    // Side reads degrade honestly: a refused one leaves its control out, the list intact.
    if (!isErr(vatCodes.body)) setCodes(asArray<VatCode>((vatCodes.body as { taxCodes?: unknown }).taxCodes).filter((c) => c.active && PURCHASE_KINDS.has(c.kind)));
    if (!isErr(savedViews.body)) setViews(asArray<SavedViewDto>((savedViews.body as { savedViews?: unknown }).savedViews));
    if (!isErr(defs.body)) setFieldDefs(asArray<FieldDefDto>((defs.body as { fieldDefs?: unknown }).fieldDefs).filter((d) => !d.archived && !d.draft));
    if (!isErr(unitsSetting.body)) setPriceUnitsOn(settingValueOf(unitsSetting.body) === true);
    if (!isErr(shipSetting.body)) {
      const v = settingValueOf(shipSetting.body);
      setShipMethods(typeof v === 'string' ? v.split(',').map((s) => s.trim()).filter((s) => s !== '') : []);
    }
    if (projectList !== undefined && !isErr(projectList.body)) setProjects(asArray<ProjectOpt>((projectList.body as { projects?: unknown }).projects));
    if (memberList !== undefined && !isErr(memberList.body)) {
      const rows = asArray<{ actorId?: string | null; userId?: string | null; displayName?: string | null; email?: string | null }>((memberList.body as { members?: unknown }).members);
      setMembers(
        rows
          .map((r) => ({ id: r.actorId ?? r.userId ?? '', name: r.displayName ?? r.email ?? r.actorId ?? r.userId ?? '' }))
          .filter((m) => m.id !== '' && m.name !== ''),
      );
    }
    const flag = (i: number): unknown => {
      const f = flags[i];
      return f === undefined || isErr(f.body) ? undefined : settingValueOf(f.body);
    };
    const threshold = flag(0);
    setPoSettings({
      approvalThreshold: typeof threshold === 'number' ? threshold : 0,
      allowReopen: flag(1) === true,
      allowDelete: flag(2) === true,
      lineDates: flag(3) === true,
      blankets: flag(4) === true,
      purchaseUnits: flag(5) === true,
      supplierFirst: flag(6) === 'supplier_first',
      bulkActions: flag(7) === true,
    });
    setLoading(false);
  }, [client, workspaceId, listFilters]);

  useEffect(() => {
    void load();
  }, [load]);

  const loadDetail = useCallback(
    async (id: string) => {
      if (workspaceId === null) return;
      const [res, hist, values, links] = await Promise.all([
        client.call('po_get', { workspaceId, poId: id }),
        client.call('procurement_po_history', { workspaceId, po_id: id }),
        client.call('list_field_values', { workspaceId, entityKind: 'po', entityId: id }),
        client.call('po_bill_links', { workspaceId, poId: id }),
      ]);
      if (!isErr(res.body)) setDetail(res.body as unknown as PoDetail);
      // ek-use-bill-link: the order's bills, read beside it (a refused read leaves the list empty).
      setBills(links === undefined || isErr(links.body) ? [] : asArray<BillLink>((links.body as { links?: unknown }).links));
      setHistory(isErr(hist.body) ? [] : asArray<HistoryEvent>((hist.body as { events?: unknown }).events));
      if (!isErr(values.body)) {
        const list = asArray<{ key: string; value: unknown }>((values.body as { values?: unknown }).values);
        setFieldValues(Object.fromEntries(list.map((v) => [v.key, v.value])));
      } else {
        setFieldValues({});
      }
    },
    [client, workspaceId],
  );

  useEffect(() => {
    if (openId !== null) void loadDetail(openId);
    else setDetail(null);
  }, [openId, loadDetail]);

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
      if (openId !== null) await loadDetail(openId);
      return response.body as unknown as Record<string, unknown>;
    },
    [client, workspaceId, load, loadDetail, openId],
  );

  /** ek-line-price-show, ek-line-vat: what a line would take, read BEFORE saving. */
  const suggest = useCallback(
    async (supplierId: string, itemId: string, index: number) => {
      if (workspaceId === null || supplierId === '') return;
      const res = await client.call('po_line_suggest', { workspaceId, supplierContactId: supplierId, ...(itemId === '' ? {} : { itemId }) });
      if (isErr(res.body)) return;
      const b = res.body as { unitPriceMicro?: number | null; priceCurrency?: string | null; priceSource?: string | null; taxCode?: string | null };
      setDraft((cur) => {
        if (cur === null) return cur;
        const next = cur.lines.slice();
        const line = next[index];
        if (line === undefined) return cur;
        next[index] = {
          ...line,
          suggestedMicro: b.unitPriceMicro ?? null,
          suggestedCurrency: b.priceCurrency ?? null,
          suggestedSource: b.priceSource ?? null,
          taxCode: line.taxCode === '' ? (b.taxCode ?? '') : line.taxCode,
        };
        return { ...cur, lines: next };
      });
    },
    [client, workspaceId],
  );

  const save = useCallback(async () => {
    if (draft === null) return;
    setFormError(null);
    if (draft.poId === null && draft.supplierId === '') {
      setFormError(t('po.error.supplier_required'));
      return;
    }
    const built = upsertBodyOf(draft);
    if ('bad' in built) {
      setFormError(t(built.bad === 'qty' ? 'po.error.invalid_qty' : 'po.error.invalid_price'));
      return;
    }
    const body = await write('po_upsert', { ...built.body, actor: 'Studio', idempotencyKey: newKey() });
    if (body !== null) {
      setDraft(null);
      setMoreOpen(false);
      if (typeof (body as { poId?: unknown }).poId === 'string') setOpenId((body as { poId: string }).poId);
    }
  }, [write, draft, t]);

  /** ek-amd-revise: a sent order changes through its versioned amendment, never as a draft again. */
  const amend = useCallback(
    async (poId: string) => {
      const body = await write('po_revise', { poId, actor: 'Studio', idempotencyKey: newKey() });
      if (body !== null) navigate(`/po-versions?po=${encodeURIComponent(poId)}`);
    },
    [write, navigate],
  );

  const saveField = useCallback(
    async (poId: string, key: string, value: unknown) => {
      if (workspaceId === null) return;
      const res = await client.call('set_field_value', { workspaceId, entityKind: 'po', entityId: poId, fieldKey: key, value, idempotencyKey: newKey() });
      if (isErr(res.body)) setWriteError(res.body);
    },
    [client, workspaceId],
  );

  const errorMessage = (error: Err): string => {
    const known = [
      'no_lines', 'over_receipt', 'variance_exceeded', 'has_receipts', 'nothing_received', 'qty_below_received', 'already_matched',
      'invalid_transition', 'invalid_reference', 'invalid_qty', 'not_found', 'invalid_input', 'bill_not_convertible',
      'tax_code_wrong_direction', 'tax_code_required', 'currency_mismatch', 'approval_required', 'approval_not_required',
      'setting_off', 'reason_required', 'nothing_open', 'po_linked', 'amendment_in_progress', 'needs_fx_rate',
      'blanket_not_billable', 'blanket_not_receivable', 'blanket_not_open', 'blanket_out_of_term', 'supplier_mismatch', 'over_delivery', 'already_invoiced',
      'needs_supplier_email', 'needs_email_config', 'needs_email_transport', 'email_send_failed', 'needs_confirmation', 'send_outcome_unknown',
    ];
    return refusalText(t, error, { own: 'po.error', known, keys: { permission_denied: 'po.error.permissionDenied.write' } });
  };

  if (workspaceId === null) return <NoWorkspaceState />;
  if (denied) return <PermissionDenied body={t('po.error.permissionDenied.read')} />;

  const statusLabel = (s: string) => t(`po.status.${s}`);
  const activeLocations = locations.filter((l) => !l.archived);
  const itemName = (id: string | null) => (id === null ? '' : items.find((i) => i.id === id)?.name ?? id);

  /** Status as the one Status word, assembled once for the list and the drawer. */
  const statusTag = (s: string): ReactNode => <Status kind={STATUS_KIND[s] ?? 'neutral'} label={statusLabel(s)} />;

  const drawerOpen = draft !== null || (openId !== null && (!embedded || full));
  const projectName = (id: string) => projects.find((p) => p.id === id)?.name ?? id;
  // A line with goods in and goods still open marks its order part-delivered (`po_open_lines`).
  const partReceived = new Set(openLines.filter((l) => l.receivedQty > 0 && l.openQty > 0).map((l) => l.poId));

  // D187 List A: the search and the facets narrow the orders; the other tabs take the search only.
  const needle = search.trim().toLocaleLowerCase();
  const shownPos = pos.filter(
    (po) =>
      (needle === '' ||
        po.number.toLocaleLowerCase().includes(needle) ||
        (po.supplierReference ?? '').toLocaleLowerCase().includes(needle) ||
        (contacts.get(po.supplierContactId) ?? '').toLocaleLowerCase().includes(needle)) &&
      (statusFilter === null || po.status === statusFilter) &&
      (supplierFilter === null || po.supplierContactId === supplierFilter),
  );
  const shownOpenLines = openLines.filter(
    (l) => needle === '' || l.poNumber.toLocaleLowerCase().includes(needle) || itemName(l.itemId).toLocaleLowerCase().includes(needle),
  );
  const clearFilters = () => {
    setSearch('');
    setStatusFilter(null);
    setSupplierFilter(null);
    setFacet(null);
    setFromDay(null);
    setToDay(null);
    setSavedViewId(null);
  };
  // ek-use-supplier-pick: suppliers first, then every other contact.
  const supplierOptions = [
    ...contactRows.filter(isSupplier).map((c) => ({ value: c.id, label: c.name })),
    ...contactRows.filter((c) => !isSupplier(c)).map((c) => ({ value: c.id, label: c.name })),
  ];
  const ordersFilter = (
    <FilterBar
      searchValue={search}
      onSearchChange={setSearch}
      searchLabel={t('po.search')}
      searchPlaceholder={t('po.search')}
      facets={[
        {
          key: 'status',
          label: t('po.field.status'),
          options: (['draft', 'sent', 'received', 'closed', 'cancelled'] as const).map((s) => ({ value: s, label: statusLabel(s) })),
          value: statusFilter,
          onChange: setStatusFilter,
        },
        {
          key: 'supplier',
          label: t('po.field.supplier'),
          options: supplierOptions,
          value: supplierFilter,
          onChange: setSupplierFilter,
        },
        {
          // ek-send-dashboard: to send, waiting for a confirmation, late.
          key: 'facet',
          label: t('po.facet.label'),
          options: (['toSend', 'unconfirmed', 'overdue'] as Facet[]).map((f) => ({ value: f, label: t(`po.facet.${f}`) })),
          value: facet,
          onChange: setFacet,
        },
      ]}
    >
      <span className="po-range">
        <DateField value={fromDay} onChange={setFromDay} ariaLabel={t('po.range.from')} max={toDay} />
        <DateField value={toDay} onChange={setToDay} ariaLabel={t('po.range.to')} min={fromDay} />
      </span>
      {views.length > 0 ? (
        <SavedViewPicker
          views={views}
          selected={savedViewId}
          label={t('po.savedView')}
          defaultOptionLabel={t('po.savedViewDefault')}
          personalGroupLabel={t('po.savedViewPersonal')}
          sharedGroupLabel={t('po.savedViewShared')}
          onSelect={setSavedViewId}
        />
      ) : null}
    </FilterBar>
  );
  const searchOnly = (
    <FilterBar searchValue={search} onSearchChange={setSearch} searchLabel={t('po.search')} searchPlaceholder={t('po.search')} />
  );

  const openColumns: DataTableColumn<OpenLine>[] = [
    { key: 'number', header: t('po.field.number'), render: (l) => l.poNumber },
    { key: 'item', header: t('po.field.item'), render: (l) => itemName(l.itemId) },
    { key: 'ordered', header: t('po.field.ordered'), numeric: true, render: (l) => l.qty },
    { key: 'received', header: t('po.field.received'), numeric: true, render: (l) => l.receivedQty },
    { key: 'open', header: t('po.field.open'), numeric: true, render: (l) => l.openQty },
  ];

  // D236 ek-list-columns (`purchasing.columns`): number, supplier and status always; the rest in the person's order.
  const OPTIONAL_PO_COLUMNS: Record<string, DataTableColumn<PoRow>> = {
    orderDate: { key: 'orderDate', header: t('po.d236.field.orderDate'), render: (po) => (po.orderDate ? formatDate(po.orderDate) : '') },
    expectedOn: {
      key: 'expectedOn',
      header: t('po.field.expectedOn'),
      render: (po) =>
        po.expectedOn ? (
          <span className={po.overdue === true ? 'po-overdue' : undefined} title={po.overdue === true ? t('po.facet.overdue') : undefined}>
            {formatDate(po.expectedOn)}
          </span>
        ) : (
          ''
        ),
    },
    billing: { key: 'billing', header: t('po.d236.field.billing'), render: (po) => (po.billingStatus ? t(`po.billing.${po.billingStatus}`) : '') },
    total: { key: 'total', header: t('po.d236.field.total'), numeric: true, render: (po) => formatMoney(po.grossRappen ?? po.totalRappen, po.currency) },
    net: { key: 'net', header: t('po.d236.field.net'), numeric: true, render: (po) => formatMoney(po.netRappen ?? po.totalRappen, po.currency) },
    supplierReference: { key: 'supplierReference', header: t('po.d236.field.supplierReference'), render: (po) => po.supplierReference ?? '' },
    confirmedOn: { key: 'confirmedOn', header: t('po.d.column.confirmedOn'), render: (po) => (po.confirmedOn ? formatDate(po.confirmedOn) : '') },
    mailedAt: { key: 'mailedAt', header: t('po.d.column.mailedAt'), render: (po) => (po.mailedAt ? formatDate(bookDayOf(po.mailedAt)) : '') },
  };
  const poColumns: DataTableColumn<PoRow>[] = [
    { key: 'number', header: t('po.field.number'), render: (po) => <span className="po-code">{po.number}</span> },
    { key: 'supplier', header: t('po.field.supplier'), render: (po) => contacts.get(po.supplierContactId) ?? po.supplierContactId },
    { key: 'status', header: t('po.field.status'), render: (po) => statusTag(po.status) },
    ...(embedded
      ? [{ key: 'marks', header: t('po.marks.header'), headerHidden: true, render: (po: PoRow) => <ChainMarks marks={chainMarks(po, partReceived.has(po.id))} /> }]
      : []),
    ...poListColumns(columnsPref).map((c) => OPTIONAL_PO_COLUMNS[c] as DataTableColumn<PoRow>),
  ];

  // The one order read whole (pick A under its row, pick C beside the list). Only the open row's detail is read.
  const panelFor = (po: PoRow) => (
    <OrderPanel
      detail={detail !== null && detail.po.id === po.id ? detail : null}
      supplierName={contacts.get(po.supplierContactId) ?? po.supplierContactId}
      itemName={itemName}
      projectName={projectName}
      bills={detail !== null && detail.po.id === po.id ? bills : []}
      canWrite={canWrite}
      statusTag={statusTag(po.status)}
      onSend={() => void write('po_send', { poId: po.id, actor: 'Studio', idempotencyKey: newKey() })}
      onReceipt={() => navigate(`/goods-receipts?receiveFor=${encodeURIComponent(po.id)}`)}
      onOpenAll={() => {
        setOpenId(po.id);
        setFull(true);
      }}
    />
  );

  /**
   * D236 ek-list-bulk (`purchasing.bulk_actions`): run one existing verb over the selection, one order after the
   * other, each with its own idempotency key. A refusal never stops the others; the outcome lists every order.
   */
  const runBulk = async (action: PoBulkAction) => {
    if (workspaceId === null) return;
    setBulkRunning(true);
    setWriteError(null);
    const out: PoBulkOutcome[] = [];
    for (const po of shownPos.filter((row) => selected.has(row.id))) {
      const verb = action === 'send' ? 'po_send' : action === 'print' ? 'po_render' : 'po_cancel';
      const input = action === 'print' ? { workspaceId, poId: po.id } : { workspaceId, poId: po.id, actor: 'Studio', idempotencyKey: newKey() };
      const res = await client.call(verb, input);
      if (isErr(res.body)) {
        out.push({ poId: po.id, number: po.number, ok: false, error: res.body });
        continue;
      }
      if (action === 'print') {
        const b = res.body as { contentBase64?: unknown; filename?: unknown };
        if (typeof b.contentBase64 === 'string') downloadPdf(b.contentBase64, typeof b.filename === 'string' ? b.filename : `${po.number}.pdf`);
      }
      out.push({ poId: po.id, number: po.number, ok: true, error: null });
    }
    setBulkOutcome(out);
    setBulkRunning(false);
    setSelected(new Set());
    await load();
  };

  const startNew = () => {
    setWriteError(null);
    setFormError(null);
    setMoreOpen(false);
    setDraft({ ...EMPTY_ORDER, lines: [{ ...EMPTY_LINE }] });
  };

  const ordersEmpty =
    pos.length > 0 || facet !== null || fromDay !== null || toDay !== null || savedViewId !== null ? (
      <EmptyState title={t('po.emptyFiltered')} filtered={{ onClear: clearFilters, clearLabel: t('po.filter.clear') }} />
    ) : (
      <EmptyState title={t('po.empty')} {...(canWrite ? { action: { label: t('po.action.new'), onClick: startNew } } : {})} />
    );

  const headerActions =
    tab === 'orders' ? (
      <>
        {embedded ? null : <PageViewMenu keys={['purchasing.columns']} allHref="/my-settings?area=purchasing" lead={<ListColumnChips prefKey="purchasing.columns" all={PO_LIST_COLUMNS} defaults={PO_LIST_COLUMNS_DEFAULT} label={t('po.d.gear.columns')} labelOf={(c) => t(`po.d.column.${c}`)} />} />}
        {canWrite && (
          <button type="button" className="btn btn--primary" onClick={startNew}>
            {t('po.action.new')}
          </button>
        )}
      </>
    ) : undefined;
  const bulkOn = poSettings.bulkActions && canWrite;

  return (
    <section className="po" aria-labelledby={embedded ? undefined : 'po-title'}>
      {embedded ? (
        <div className="einkauf-tool">{headerActions}</div>
      ) : (
        <SurfaceHeader title={t('po.title')} titleId="po-title" help={<SurfaceHelp surface="Purchasing" />} actions={headerActions} count={tab === 'orders' && !loading ? shownPos.length : undefined} />
      )}

      {!drawerOpen && writeError !== null && <ErrorBanner message={errorMessage(writeError)} />}
      {failed && <ErrorBanner context="read" message={t('po.error.transport')} onRetry={() => void load()} />}

      {/* The shared Tabs (K-11) in its shared-panel model: only the active view renders, so the
          Scorecard, which reads on mount, still mounts only when its tab is chosen. */}
      <Tabs
        label={t('po.title')}
        tabs={(['orders', 'open', 'prices', 'scorecard'] as Tab[]).map((tabId) => ({ id: tabId, label: t(`po.tab.${tabId}`) }))}
        activeId={tab}
        onChange={(id) => {
          setTab(id as Tab);
          setSearch('');
        }}
      >
      {tab === 'orders' ? (
        <>
        {ordersFilter}
        {bulkOn && selected.size > 0 && (
          <div className="po-bulk" role="toolbar" aria-label={t('po.d.bulk.label')}>
            <span className="t-num">{t('po.d.bulk.count', { n: String(selected.size) })}</span>
            {PO_BULK_ACTIONS.map((a) => (
              <button key={a} type="button" className={a === 'cancel' ? 'btn btn--danger btn--sm' : 'btn btn--secondary btn--sm'} disabled={bulkRunning} onClick={() => void runBulk(a)}>
                {t(`po.d.bulk.${a}`)}
              </button>
            ))}
            <IconButton icon="close" small name={t('po.d.bulk.clear')} context={t('po.d.bulk.label')} onClick={() => setSelected(new Set())} />
          </div>
        )}
        {bulkOutcome !== null && (
          <ul className="po-bulk-outcome" aria-label={t('po.d.bulk.outcome')}>
            {bulkOutcome.map((r) => (
              <li key={r.poId}>
                <span className="t-num">{r.number}</span>
                {r.ok ? <Status kind="success" label={t('po.d.bulk.done')} /> : <Status kind="warn" label={r.error === null ? t('po.d.bulk.refused') : errorMessage(r.error)} />}
              </li>
            ))}
            <li>
              <IconButton icon="close" small name={t('po.d.bulk.dismiss')} context={t('po.d.bulk.outcome')} onClick={() => setBulkOutcome(null)} />
            </li>
          </ul>
        )}
        {embedded && layout === 'split' && !loading && shownPos.length > 0 ? (
          <div className="po-split">
            <ul className="po-split__list" aria-label={t('po.list.caption')}>
              {shownPos.map((po) => (
                <li key={po.id}>
                  <button
                    type="button"
                    className="po-split__row"
                    aria-current={po.id === openId ? 'true' : undefined}
                    onClick={() => {
                      setFull(false);
                      setOpenId(po.id === openId ? null : po.id);
                    }}
                  >
                    <span className="po-split__name">{contacts.get(po.supplierContactId) ?? po.supplierContactId}</span>
                    <span className="po-split__amount t-num">{formatMoney(po.netRappen ?? po.totalRappen, po.currency)}</span>
                    <span className="po-split__sub">
                      <span className="po-code">{po.number}</span>
                      <ChainMarks marks={chainMarks(po, partReceived.has(po.id))} />
                      {po.overdue === true ? <span className="po-overdue">{t('po.facet.overdue')}</span> : null}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
            <div className="po-split__pane">
              {openId !== null && shownPos.some((po) => po.id === openId) ? (
                <>
                  <h3 className="po-split__title">{shownPos.find((po) => po.id === openId)?.number}</h3>
                  {panelFor(shownPos.find((po) => po.id === openId) as PoRow)}
                </>
              ) : (
                <div className="po-figs">
                  <div className="po-fig">
                    <span className="po-fig__k">{t('po.panel.openOrders')}</span>
                    <span className="po-fig__v t-num">{shownPos.filter((po) => po.status === 'draft' || po.status === 'sent').length}</span>
                  </div>
                  <div className="po-fig">
                    <span className="po-fig__k">{t('po.panel.toReceive')}</span>
                    <span className="po-fig__v t-num">{shownPos.filter((po) => po.status === 'sent').length}</span>
                  </div>
                  <div className="po-fig">
                    <span className="po-fig__k">{t('po.facet.overdue')}</span>
                    <span className="po-fig__v t-num">{shownPos.filter((po) => po.overdue === true).length}</span>
                  </div>
                </div>
              )}
            </div>
          </div>
        ) : (
          <DataTable
            columns={poColumns}
            rows={shownPos}
            rowKey={(po) => po.id}
            {...(bulkOn
              ? {
                  selection: {
                    isSelected: (po: PoRow) => selected.has(po.id),
                    onToggle: (po: PoRow) =>
                      setSelected((cur) => {
                        const next = new Set(cur);
                        if (next.has(po.id)) next.delete(po.id);
                        else next.add(po.id);
                        return next;
                      }),
                    label: (po: PoRow) => t('po.d.bulk.select', { row: po.number }),
                    allLabel: t('po.d.bulk.selectAll'),
                    onToggleAll: (next: boolean) => setSelected(next ? new Set(shownPos.map((po) => po.id)) : new Set()),
                  },
                }
              : {})}
            caption={t('po.list.caption')}
            loading={loading}
            {...(embedded
              ? {
                  expand: {
                    openKey: openId,
                    onOpenChange: (key: string | null) => {
                      setFull(false);
                      setOpenId(key);
                    },
                    label: (po: PoRow) => t('po.panel.expand', { number: po.number }),
                    render: panelFor,
                  },
                }
              : { onRowClick: (po: PoRow) => setOpenId(po.id) })}
            rowLabel={(po) => po.number}
            isRowCurrent={(po) => po.id === openId}
            emptyState={ordersEmpty}
          />
        )}
        </>
      ) : tab === 'open' ? (
        <>
        {searchOnly}
        <DataTable
          columns={openColumns}
          rows={shownOpenLines}
          rowKey={(l) => l.lineId}
          caption={t('po.open.caption')}
          loading={loading}
          emptyState={
            needle !== '' ? (
              <EmptyState title={t('po.emptyOpen')} filtered={{ onClear: () => setSearch(''), clearLabel: t('po.filter.clear') }} />
            ) : (
              <EmptyState title={t('po.emptyOpen')} action={canWrite ? { label: t('po.action.new'), onClick: () => { setTab('orders'); startNew(); } } : undefined} />
            )
          }
        />
        </>
      ) : tab === 'prices' ? (
        <SupplierPrices search={search} searchBar={searchOnly} prices={prices} contacts={contacts} items={items} t={t} canWrite={canWrite} itemName={itemName} write={write} loading={loading} />
      ) : (
        <SupplierScorecard contacts={contacts} />
      )}
      </Tabs>

      {draft !== null && canWrite && (
        <PoForm
          draft={draft}
          setDraft={setDraft}
          t={t}
          supplierOptions={supplierOptions}
          contactRows={contactRows}
          items={items}
          codes={codes}
          locations={activeLocations}
          projects={projects}
          members={members}
          lineDates={poSettings.lineDates}
          blankets={poSettings.blankets}
          purchaseUnits={poSettings.purchaseUnits}
          supplierFirst={poSettings.supplierFirst}
          prices={prices}
          priceUnitsOn={priceUnitsOn}
          shipMethods={shipMethods}
          moreOpen={moreOpen}
          setMoreOpen={setMoreOpen}
          suggest={suggest}
          formError={formError}
          writeError={writeError}
          errorMessage={errorMessage}
          onClose={() => setDraft(null)}
          onSave={() => void save()}
        />
      )}

      {openId !== null && (!embedded || full) && draft === null && detail !== null && detail.po.id === openId && (
        <PoDetailDrawer
          detail={detail}
          t={t}
          locale={locale}
          workspaceId={workspaceId}
          canWrite={canWrite}
          askReason={askReason}
          itemName={itemName}
          supplierName={contacts.get(detail.po.supplierContactId) ?? detail.po.supplierContactId}
          statusTag={statusTag}
          bills={bills}
          projects={projects}
          members={members}
          contacts={contacts}
          poSettings={poSettings}
          canApprove={can(CAP.post)}
          history={history}
          fieldDefs={fieldDefs}
          fieldValues={fieldValues}
          setFieldValues={setFieldValues}
          saveField={saveField}
          writeError={writeError}
          errorMessage={errorMessage}
          onClose={() => (embedded ? setFull(false) : setOpenId(null))}
          onEdit={() => {
            setWriteError(null);
            setFormError(null);
            setDraft(draftOf(detail));
          }}
          onSend={() => void write('po_send', { poId: detail.po.id, actor: 'Studio', idempotencyKey: newKey() })}
          onCloseShort={() => void write('po_close_short', { poId: detail.po.id, actor: 'Studio', idempotencyKey: newKey() })}
          onCancel={(reason) => void write('po_cancel', { poId: detail.po.id, ...(reason === undefined ? {} : { reason }), actor: 'Studio', idempotencyKey: newKey() })}
          onAmend={() => void amend(detail.po.id)}
          onDuplicate={async () => {
            const body = await write('po_duplicate', { poId: detail.po.id, actor: 'Studio', idempotencyKey: newKey() });
            if (body !== null && typeof (body as { poId?: unknown }).poId === 'string') setOpenId((body as { poId: string }).poId);
          }}
          onConfirm={(input) => void write('po_confirm_record', { poId: detail.po.id, ...input, actor: 'Studio', idempotencyKey: newKey() })}
          // ek-use-two-receipts (e1): ONE receipt UI. The order opens the I02 goods receipt with itself preselected.
          onReceipt={() => navigate(`/goods-receipts?receiveFor=${encodeURIComponent(detail.po.id)}`)}
          onSubmitApproval={() => void write('po_submit', { poId: detail.po.id, actor: 'Studio', idempotencyKey: newKey() })}
          onDecide={(decision, reason) => void write('po_approve', { poId: detail.po.id, decision, ...(reason === undefined ? {} : { reason }), actor: 'Studio', idempotencyKey: newKey() })}
          onReopen={(reason) => void write('po_reopen', { poId: detail.po.id, reason, actor: 'Studio', idempotencyKey: newKey() })}
          onDelete={async () => {
            const body = await write('po_delete', { poId: detail.po.id, actor: 'Studio', idempotencyKey: newKey() });
            if (body !== null) setOpenId(null);
          }}
          onBillDrafted={() => void loadDetail(detail.po.id)}
          onPrint={async () => {
            if (workspaceId === null) return;
            const res = await client.call('po_render', { workspaceId, poId: detail.po.id });
            if (isErr(res.body)) {
              setWriteError(res.body);
              return;
            }
            const b = res.body as { contentBase64?: string; filename?: string };
            if (typeof b.contentBase64 === 'string') downloadPdf(b.contentBase64, b.filename ?? `${detail.po.number}.pdf`);
          }}
          onMail={() => void write('po_mail', { poId: detail.po.id, confirmed: true, actor: 'Studio', idempotencyKey: newKey() })}
          canMail={can(CAP.send)}
          onCallOff={() => {
            setWriteError(null);
            setFormError(null);
            const b = detail.blanket;
            setDraft({
              ...EMPTY_ORDER,
              supplierId: detail.po.supplierContactId,
              currency: detail.po.currency,
              blanketId: detail.po.id,
              lines: (b?.lines ?? [])
                // An item line draws on its agreement line by the item (the engine matches it); a free-text agreement line is typed again.
                .filter((l) => l.remainingQty > 0 && l.itemId !== null)
                .map((l) => ({ ...EMPTY_LINE, itemId: l.itemId ?? '', qty: String(l.remainingQty) })),
            });
          }}
        />
      )}
    </section>
  );
}

interface FormProps {
  draft: OrderDraft;
  setDraft: (fn: (cur: OrderDraft | null) => OrderDraft | null) => void;
  t: ReturnType<typeof useT>;
  supplierOptions: { value: string; label: string }[];
  contactRows: ContactOpt[];
  items: ItemOpt[];
  codes: VatCode[];
  locations: LocationOpt[];
  projects: ProjectOpt[];
  members: MemberOpt[];
  lineDates: boolean;
  blankets: boolean;
  purchaseUnits: boolean;
  supplierFirst: boolean;
  prices: PriceRow[];
  priceUnitsOn: boolean;
  shipMethods: string[];
  moreOpen: boolean;
  setMoreOpen: (v: boolean) => void;
  suggest: (supplierId: string, itemId: string, index: number) => Promise<void>;
  formError: string | null;
  writeError: Err | null;
  errorMessage: (error: Err) => string;
  onClose: () => void;
  onSave: () => void;
}

/** One form for a new order and a draft's edit (ek-po-currency, ek-po-dates, ek-po-note, ek-line-free, ek-line-vat). */
function PoForm(props: FormProps) {
  const { draft, setDraft, t, codes } = props;
  const set = (patch: Partial<OrderDraft>) => setDraft((cur) => (cur === null ? cur : { ...cur, ...patch }));
  const setLine = (index: number, patch: Partial<LineDraft>) =>
    setDraft((cur) => {
      if (cur === null) return cur;
      const next = cur.lines.slice();
      const line = next[index];
      if (line === undefined) return cur;
      next[index] = { ...line, ...patch };
      return { ...cur, lines: next };
    });
  const codeOptions = [{ value: '', label: t('po.d236.field.taxCodePick') }, { value: 'none', label: t('po.d236.field.noVat') }, ...codes.map((c) => ({ value: c.code, label: `${c.code} ${c.label}` }))];
  const title = draft.poId === null ? t('po.action.new') : t('po.d236.action.edit');
  const projectOptions = props.projects.map((p) => ({ value: p.id, label: p.code ? `${p.code} ${p.name}` : p.name }));
  const customerOptions = props.contactRows.map((c) => ({ value: c.id, label: c.name }));
  // ek-line-catalog (purchasing.item_picker): the items this supplier has a price for first, then the rest.
  const priced = new Set(props.prices.filter((p) => p.supplierContactId === draft.supplierId).map((p) => p.itemId));
  const itemOptions = (props.supplierFirst ? [...props.items.filter((i) => priced.has(i.id)), ...props.items.filter((i) => !priced.has(i.id))] : props.items).map((i) => ({ value: i.id, label: i.name }));
  const currencyOptions = [...new Set([draft.currency, ...CURRENCIES])].map((c) => ({ value: c, label: c }));

  return (
    <DetailDrawer
      open
      onClose={props.onClose}
      title={title}
      closeLabel={t('po.action.back')}
      footer={
        <>
          <button type="button" className="btn btn--secondary" onClick={props.onClose}>
            {t('po.action.discard')}
          </button>
          <button type="button" className="btn btn--primary" onClick={props.onSave}>
            {t('po.action.save')}
          </button>
        </>
      }
    >
      {props.formError !== null && <ErrorBanner message={props.formError} />}
      {props.writeError !== null && <ErrorBanner message={props.errorMessage(props.writeError)} />}
      <form
        className="po-form"
        aria-label={title}
        onSubmit={(e) => {
          e.preventDefault();
          props.onSave();
        }}
      >
        {draft.poId === null && (
          <Field label={t('po.field.supplier')} size="name">
            <Select
              value={draft.supplierId}
              onChange={(value) => {
                const c = props.contactRows.find((x) => x.id === value) as (ContactOpt & { defaultCurrency?: string }) | undefined;
                set({ supplierId: value, ...(c?.defaultCurrency ? { currency: c.defaultCurrency } : {}) });
                draft.lines.forEach((l, i) => {
                  if (l.itemId !== '' || l.description !== '') void props.suggest(value, l.itemId, i);
                });
              }}
              options={[{ value: '', label: t('po.field.supplierPick') }, ...props.supplierOptions]}
              ariaLabel={t('po.field.supplier')}
            />
          </Field>
        )}
        {draft.poId === null && draft.blanketId === null && props.blankets && (
          <div className="po-form-row">
            <Field label={t('po.w3.field.kind')} size="short">
              <Select value={draft.kind} onChange={(value) => set({ kind: value })} options={(['order', 'blanket'] as const).map((k) => ({ value: k, label: t(`po.w3.kind.${k}`) }))} ariaLabel={t('po.w3.field.kind')} />
            </Field>
          </div>
        )}
        {draft.kind === 'blanket' && (
          <div className="po-form-row">
            <Field label={t('po.w3.field.validFrom')} size="date">
              <DateField value={draft.validFrom} onChange={(v) => set({ validFrom: v })} ariaLabel={t('po.w3.field.validFrom')} />
            </Field>
            <Field label={t('po.w3.field.validTo')} size="date">
              <DateField value={draft.validTo} onChange={(v) => set({ validTo: v })} ariaLabel={t('po.w3.field.validTo')} min={draft.validFrom} />
            </Field>
          </div>
        )}
        <div className="po-form-row">
          <Field label={t('po.d236.field.currency')} size="code">
            <Select value={draft.currency} onChange={(value) => set({ currency: value })} options={currencyOptions} ariaLabel={t('po.d236.field.currency')} />
          </Field>
          <Field label={t('po.d236.field.orderDate')} size="date">
            <DateField value={draft.orderDate} onChange={(v) => set({ orderDate: v })} ariaLabel={t('po.d236.field.orderDate')} />
          </Field>
          <Field label={t('po.field.expectedOn')} size="date">
            <DateField value={draft.expectedOn} onChange={(v) => set({ expectedOn: v })} ariaLabel={t('po.field.expectedOn')} />
          </Field>
        </div>
        <fieldset className="po-lines">
          <legend>{t('po.field.lines')}</legend>
          {draft.lines.map((line, index) => (
            <div key={index} className="po-line-row">
              <Select
                ariaLabel={t('po.field.item')}
                value={line.itemId}
                onChange={(value) => {
                  setLine(index, { itemId: value, taxCode: '', suggestedMicro: null });
                  void props.suggest(draft.supplierId, value, index);
                }}
                options={[{ value: '', label: t('po.d236.field.freeText') }, ...itemOptions]}
              />
              <input
                className="field"
                type="text"
                aria-label={t('po.d236.field.text')}
                placeholder={line.itemId === '' ? t('po.d236.field.text') : (props.items.find((i) => i.id === line.itemId)?.name ?? '')}
                value={line.description}
                onChange={(e) => setLine(index, { description: e.target.value })}
              />
              <input
                className="field t-num po-num"
                type="text"
                inputMode="decimal"
                aria-label={t('po.field.qty')}
                value={line.qty}
                onChange={(e) => setLine(index, { qty: e.target.value })}
              />
              <input
                className="field t-num po-num"
                type="text"
                inputMode="decimal"
                aria-label={t('po.field.price')}
                placeholder={line.suggestedMicro !== null ? formatUnitPriceMicro(line.suggestedMicro) : '0.00'}
                title={line.suggestedSource !== null ? t(`po.priceSource.${line.suggestedSource}`, { currency: line.suggestedCurrency ?? '' }) : undefined}
                value={line.price}
                onChange={(e) => setLine(index, { price: e.target.value })}
              />
              {props.priceUnitsOn && (
                <Select
                  ariaLabel={t('po.d236.field.priceUnit')}
                  value={line.priceUnit}
                  onChange={(value) => setLine(index, { priceUnit: value })}
                  options={['1', '10', '100', '1000'].map((u) => ({ value: u, label: t('po.d236.field.perUnits', { n: u }) }))}
                />
              )}
              <Select ariaLabel={t('po.d236.field.taxCode')} value={line.taxCode} onChange={(value) => setLine(index, { taxCode: value })} options={codeOptions} />
              {props.projects.length > 0 && (
                <Select
                  ariaLabel={t('po.w3.field.lineProject')}
                  value={line.projectId}
                  onChange={(value) => setLine(index, { projectId: value })}
                  options={[{ value: '', label: t('po.w3.field.projectOfOrder') }, ...projectOptions]}
                />
              )}
              {props.lineDates && (
                <DateField value={line.expectedOn} onChange={(v) => setLine(index, { expectedOn: v })} ariaLabel={t('po.w3.field.lineDate')} />
              )}
              {props.purchaseUnits && (
                <>
                  <input className="field po-unit" type="text" aria-label={t('po.w3.field.purchaseUnit')} placeholder={t('po.w3.field.purchaseUnit')} value={line.purchaseUnit} onChange={(e) => setLine(index, { purchaseUnit: e.target.value })} />
                  <input className="field t-num po-num" type="text" inputMode="numeric" aria-label={t('po.w3.field.purchaseFactor')} title={t('po.w3.field.purchaseFactor')} value={line.purchaseFactor} onChange={(e) => setLine(index, { purchaseFactor: e.target.value })} />
                </>
              )}
              {draft.lines.length > 1 && (
                <IconButton
                  icon="remove"
                  small
                  name={t('po.action.removeLine')}
                  context={t('po.action.addLine')}
                  onClick={() => setDraft((cur) => (cur === null ? cur : { ...cur, lines: cur.lines.filter((_, i) => i !== index) }))}
                />
              )}
            </div>
          ))}
          <button type="button" className="btn btn--secondary btn--sm" onClick={() => setDraft((cur) => (cur === null ? cur : { ...cur, lines: [...cur.lines, { ...EMPTY_LINE }] }))}>
            {t('po.action.addLine')}
          </button>
        </fieldset>
        <Field label={t('po.d236.field.note')} size="full">
          <textarea className="field" rows={2} value={draft.note} onChange={(e) => set({ note: e.target.value })} />
        </Field>
        <button type="button" className="btn btn--ghost btn--sm" aria-expanded={props.moreOpen} onClick={() => props.setMoreOpen(!props.moreOpen)}>
          {t('po.d236.action.moreFields')}
        </button>
        {props.moreOpen && (
          <div className="po-more">
            <div className="po-form-row">
              <Field label={t('po.w3.field.deliverToKind')} size="short">
                <Select
                  value={draft.deliverToKind}
                  onChange={(value) => set({ deliverToKind: value })}
                  options={(['own', 'location', 'customer'] as const).map((k) => ({ value: k, label: t(`po.w3.deliverTo.${k}`) }))}
                  ariaLabel={t('po.w3.field.deliverToKind')}
                />
              </Field>
              {draft.deliverToKind === 'customer' && (
                <Field label={t('po.w3.field.deliverToCustomer')} size="name">
                  <Select
                    value={draft.deliverToContactId}
                    onChange={(value) => set({ deliverToContactId: value })}
                    options={[{ value: '', label: t('po.w3.field.pick') }, ...customerOptions]}
                    ariaLabel={t('po.w3.field.deliverToCustomer')}
                  />
                </Field>
              )}
            </div>
            <Field label={t('po.d236.field.deliverTo')} size="full">
              <textarea className="field" rows={3} value={draft.deliverToText} onChange={(e) => set({ deliverToText: e.target.value })} />
            </Field>
            <div className="po-form-row">
              <Field label={t('po.w3.field.confirmBy')} size="date">
                <DateField value={draft.confirmBy} onChange={(v) => set({ confirmBy: v })} ariaLabel={t('po.w3.field.confirmBy')} />
              </Field>
              {props.members.length > 0 && (
                <Field label={t('po.w3.field.buyer')} size="name">
                  <Select
                    value={draft.ownerId}
                    onChange={(value) => set({ ownerId: value })}
                    options={[{ value: '', label: t('po.w3.field.pick') }, ...props.members.map((m) => ({ value: m.id, label: m.name }))]}
                    ariaLabel={t('po.w3.field.buyer')}
                  />
                </Field>
              )}
              {props.projects.length > 0 && (
                <Field label={t('po.w3.field.project')} size="name">
                  <Select
                    value={draft.projectId}
                    onChange={(value) => set({ projectId: value })}
                    options={[{ value: '', label: t('po.w3.field.pick') }, ...projectOptions]}
                    ariaLabel={t('po.w3.field.project')}
                  />
                </Field>
              )}
            </div>
            <Field label={t('po.field.location')} size="name">
              <Select
                value={draft.locationId}
                onChange={(value) => set({ locationId: value })}
                options={[{ value: '', label: t('po.field.locationPick') }, ...props.locations.map((l) => ({ value: l.id, label: l.name }))]}
                ariaLabel={t('po.field.location')}
              />
            </Field>
            <div className="po-form-row">
              <Field label={t('po.d236.field.incoterm')} size="code">
                <Select value={draft.incoterm} onChange={(value) => set({ incoterm: value })} options={[{ value: '', label: '–' }, ...INCOTERMS.map((c) => ({ value: c, label: c }))]} ariaLabel={t('po.d236.field.incoterm')} />
              </Field>
              <Field label={t('po.d236.field.incotermPlace')} size="short">
                <input className="field" type="text" value={draft.incotermPlace} onChange={(e) => set({ incotermPlace: e.target.value })} />
              </Field>
            </div>
            <div className="po-form-row">
              <Field label={t('po.d236.field.shipVia')} size="short">
                {props.shipMethods.length > 0 ? (
                  <Select value={draft.shipVia} onChange={(value) => set({ shipVia: value })} options={[{ value: '', label: '–' }, ...props.shipMethods.map((m) => ({ value: m, label: m }))]} ariaLabel={t('po.d236.field.shipVia')} />
                ) : (
                  <input className="field" type="text" value={draft.shipVia} onChange={(e) => set({ shipVia: e.target.value })} />
                )}
              </Field>
              <Field label={t('po.d236.field.paymentTerms')} size="short">
                <input className="field" type="text" inputMode="numeric" value={draft.paymentTermsDays} onChange={(e) => set({ paymentTermsDays: e.target.value })} />
              </Field>
            </div>
            <Field label={t('po.d236.field.headerText')} size="full">
              <textarea className="field" rows={2} value={draft.headerText} onChange={(e) => set({ headerText: e.target.value })} />
            </Field>
            <Field label={t('po.d236.field.footerText')} size="full">
              <textarea className="field" rows={2} value={draft.footerText} onChange={(e) => set({ footerText: e.target.value })} />
            </Field>
          </div>
        )}
      </form>
    </DetailDrawer>
  );
}

interface DetailProps {
  detail: PoDetail;
  t: ReturnType<typeof useT>;
  locale: string;
  workspaceId: string;
  canWrite: boolean;
  askReason: boolean;
  itemName: (id: string | null) => string;
  supplierName: string;
  statusTag: (s: string) => ReactNode;
  bills: BillLink[];
  projects: ProjectOpt[];
  members: MemberOpt[];
  contacts: Map<string, string>;
  poSettings: PoSettings;
  canApprove: boolean;
  history: HistoryEvent[];
  fieldDefs: FieldDefDto[];
  fieldValues: Record<string, unknown>;
  setFieldValues: (fn: (cur: Record<string, unknown>) => Record<string, unknown>) => void;
  saveField: (poId: string, key: string, value: unknown) => Promise<void>;
  writeError: Err | null;
  errorMessage: (error: Err) => string;
  onClose: () => void;
  onEdit: () => void;
  onSend: () => void;
  onCloseShort: () => void;
  onCancel: (reason: string | undefined) => void;
  onAmend: () => void;
  onDuplicate: () => void;
  onConfirm: (input: { supplierReference?: string; confirmedDeliveryOn?: string }) => void;
  onReceipt: () => void;
  onSubmitApproval: () => void;
  onDecide: (decision: 'approve' | 'reject', reason: string | undefined) => void;
  onReopen: (reason: string) => void;
  onDelete: () => void;
  onBillDrafted: () => void;
  onCallOff: () => void;
  onPrint: () => void;
  /** D236 ek-send-mail: mail the filed order, amendment or Storno to the supplier (`po_mail`). */
  onMail: () => void;
  canMail: boolean;
}

function PoDetailDrawer(props: DetailProps) {
  const { detail, t, canWrite, itemName, statusTag, bills } = props;
  const status = detail.po.status;
  const cur = detail.po.currency;
  const [cancelling, setCancelling] = useState(false);
  const [cancelReason, setCancelReason] = useState('');
  const [confirmRef, setConfirmRef] = useState(detail.po.supplierReference ?? '');
  const [confirmDay, setConfirmDay] = useState<string | null>(detail.po.confirmedDeliveryOn ?? null);
  const [view, setView] = useState<'lines' | 'history' | 'files'>('lines');
  // ek-po-reopen: a closed order reopens with a reason (the engine refuses without one). ek-po-approval: a reason on a rejection.
  const [reopening, setReopening] = useState(false);
  const [reopenReason, setReopenReason] = useState('');
  const [rejecting, setRejecting] = useState(false);
  const [rejectReason, setRejectReason] = useState('');
  const approval = detail.po.approvalStatus ?? null;
  const needsApproval =
    status === 'draft' && approval !== 'pending' && approval !== 'approved' && props.poSettings.approvalThreshold > 0 && (detail.po.totalBaseRappen ?? detail.po.totalRappen) >= props.poSettings.approvalThreshold;
  const projectName = (id: string | null | undefined) => {
    if (id === null || id === undefined) return '';
    const p = props.projects.find((x) => x.id === id);
    return p === undefined ? id : p.code ? `${p.code} ${p.name}` : p.name;
  };

  const lineColumns: DataTableColumn<PoLine>[] = [
    { key: 'item', header: t('po.field.item'), render: (l) => l.description ?? itemName(l.itemId) },
    { key: 'sku', header: t('po.field.sku'), render: (l) => l.supplierSku ?? '' },
    { key: 'ordered', header: t('po.field.ordered'), numeric: true, render: (l) => (l.qtyMilli !== undefined ? formatQtyMilli(l.qtyMilli) : l.qty) },
    { key: 'price', header: t('po.field.price'), numeric: true, render: (l) => `${formatUnitPriceMicro(l.unitPriceMicro ?? l.unitPriceRappen * 10_000)}${(l.priceUnit ?? 1) > 1 ? ` / ${l.priceUnit}` : ''}` },
    { key: 'tax', header: t('po.d236.field.taxCode'), render: (l) => (l.taxCode === 'none' ? t('po.d236.field.noVat') : (l.taxCode ?? '')) },
    ...(detail.lines.some((l) => (l.projectId ?? null) !== null)
      ? [{ key: 'project', header: t('po.w3.field.project'), render: (l: PoLine) => projectName(l.projectId) }]
      : []),
    ...(detail.lines.some((l) => (l.expectedOn ?? null) !== null)
      ? [{ key: 'lineDate', header: t('po.w3.field.lineDate'), render: (l: PoLine) => (l.expectedOn ? formatDate(l.expectedOn) : '') }]
      : []),
    { key: 'amount', header: t('po.d236.field.amount'), numeric: true, render: (l) => formatMoney(l.lineTotalRappen ?? l.qty * l.unitPriceRappen, cur) },
    { key: 'received', header: t('po.field.received'), numeric: true, render: (l) => l.receivedQty },
    { key: 'billed', header: t('po.field.billed'), numeric: true, render: (l) => l.billedQty },
    { key: 'open', header: t('po.field.open'), numeric: true, render: (l) => l.openQty },
  ];

  // K-08/K-32: the drawer foot holds the one primary (Senden, on a draft) at the bottom right, and
  // every rarer verb in one overflow beside it, the destructive Stornieren last and never a red
  // button in the open.
  const more = [
    ...(canWrite && status === 'draft' ? [{ key: 'edit', label: t('po.d236.action.edit'), onSelect: props.onEdit }] : []),
    // ek-po-approval: submit a draft that reaches the threshold; an approver decides a pending one.
    ...(canWrite && needsApproval ? [{ key: 'submit', label: t('po.w3.action.submit'), onSelect: props.onSubmitApproval }] : []),
    ...(props.canApprove && status === 'draft' && approval === 'pending'
      ? [
          { key: 'approve', label: t('po.w3.action.approve'), onSelect: () => props.onDecide('approve', undefined) },
          { key: 'reject', label: t('po.w3.action.reject'), onSelect: () => setRejecting(true) },
        ]
      : []),
    // ek-po-reopen (purchasing.allow_reopen): a closed order with a late delivery.
    ...(canWrite && status === 'closed' && props.poSettings.allowReopen ? [{ key: 'reopen', label: t('po.w3.action.reopen'), onSelect: () => setReopening(true) }] : []),
    ...(canWrite && (status === 'sent' || status === 'received')
      ? [{ key: 'revise', label: t('po.action.revise'), onSelect: props.onAmend }]
      : []),
    ...(canWrite && status === 'sent' ? [{ key: 'closeShort', label: t('po.action.closeShort'), onSelect: props.onCloseShort }] : []),
    ...(canWrite ? [{ key: 'duplicate', label: t('po.d236.action.duplicate'), onSelect: props.onDuplicate }] : []),
    // ek-blanket-calloff: a sent, open agreement is called off by a new order prefilled with what remains.
    ...(canWrite && detail.po.kind === 'blanket' && status === 'sent' && detail.blanket?.state !== 'expired'
      ? [{ key: 'callOff', label: t('po.w3.action.callOff'), onSelect: props.onCallOff }]
      : []),
    ...(canWrite && (status === 'draft' || status === 'sent')
      ? [{ key: 'cancel', label: t('po.action.cancel'), danger: true, onSelect: () => setCancelling(true) }]
      : []),
    // ek-list-delete (purchasing.allow_delete_draft): a draft made by mistake; the engine refuses one that is linked.
    ...(canWrite && status === 'draft' && props.poSettings.allowDelete ? [{ key: 'delete', label: t('po.w3.action.delete'), danger: true, onSelect: props.onDelete }] : []),
  ];
  const actions: ReactNode[] = [];
  // ek-rfq-print, ek-send-pdf: the order as a PDF (a draft prints as an Anfrage under purchasing.rfq_documents).
  actions.push(<IconButton key="print" icon="download" name={t('po.w3.action.print')} context={detail.po.number} onClick={props.onPrint} />);
  // ek-send-mail: a sent order (and its amendment, or the Storno of a sent order) goes to the supplier by mail.
  if (props.canMail && status !== 'draft' && (status !== 'cancelled' || (detail.po.sentFileId ?? null) !== null)) {
    actions.push(<IconButton key="mail" icon="share" name={t('po.d.action.mail')} context={detail.po.number} onClick={props.onMail} />);
  }
  if (more.length > 0) {
    actions.push(<OverflowMenu key="more" label={t('po.action.more', { number: detail.po.number })} items={more} />);
  }
  if (canWrite && status === 'draft' && !needsApproval && approval !== 'pending') {
    actions.push(
      <button key="send" type="button" className="btn btn--primary" onClick={props.onSend}>
        {t('po.action.send')}
      </button>,
    );
  }
  // ek-use-two-receipts (e1): the one receipt UI is the I02 goods receipt; the order opens it preselected. A blanket
  // is never received (ek-blanket), only called off.
  if (canWrite && detail.po.kind !== 'blanket' && (status === 'sent' || status === 'received') && detail.lines.some((l) => l.openQty > 0)) {
    actions.push(
      <button key="receipt" type="button" className={status === 'sent' ? 'btn btn--primary' : 'btn btn--secondary'} onClick={props.onReceipt}>
        {t('po.action.receipt')}
      </button>,
    );
  }

  const facts: [string, ReactNode][] = [
    [t('po.field.supplier'), props.supplierName],
    [t('po.d236.field.orderDate'), detail.po.orderDate ? formatDate(detail.po.orderDate) : ''],
    [t('po.field.expectedOn'), detail.po.expectedOn ? formatDate(detail.po.expectedOn) : ''],
    ...(detail.po.supplierReference ? ([[t('po.d236.field.supplierReference'), detail.po.supplierReference]] as [string, ReactNode][]) : []),
    ...(detail.po.confirmedDeliveryOn ? ([[t('po.d236.field.confirmedDeliveryOn'), formatDate(detail.po.confirmedDeliveryOn)]] as [string, ReactNode][]) : []),
    ...(detail.po.incoterm ? ([[t('po.d236.field.incoterm'), `${detail.po.incoterm}${detail.po.incotermPlace ? ` ${detail.po.incotermPlace}` : ''}`]] as [string, ReactNode][]) : []),
    ...(detail.po.paymentTermsDays !== null && detail.po.paymentTermsDays !== undefined ? ([[t('po.d236.field.paymentTerms'), String(detail.po.paymentTermsDays)]] as [string, ReactNode][]) : []),
    ...(detail.po.confirmBy ? ([[t('po.w3.field.confirmBy'), formatDate(detail.po.confirmBy)]] as [string, ReactNode][]) : []),
    ...(detail.po.deliverToKind && detail.po.deliverToKind !== 'own'
      ? ([[t('po.w3.field.deliverToKind'), `${t(`po.w3.deliverTo.${detail.po.deliverToKind}`)}${detail.po.deliverToContactId ? ` ${props.contacts.get(detail.po.deliverToContactId) ?? ''}` : ''}`]] as [string, ReactNode][])
      : []),
    ...(detail.po.ownerId ? ([[t('po.w3.field.buyer'), props.members.find((m) => m.id === detail.po.ownerId)?.name ?? detail.po.ownerId]] as [string, ReactNode][]) : []),
    ...(detail.po.projectId ? ([[t('po.w3.field.project'), projectName(detail.po.projectId)]] as [string, ReactNode][]) : []),
    ...(detail.po.cancelReason ? ([[t('po.d236.field.reason'), detail.po.cancelReason]] as [string, ReactNode][]) : []),
    ...(detail.po.note ? ([[t('po.d236.field.note'), detail.po.note]] as [string, ReactNode][]) : []),
    [t('po.d236.field.net'), <span className="t-money">{formatMoney(detail.po.netRappen ?? detail.po.totalRappen, cur)}</span>],
    [t('po.d236.field.vat'), <span className="t-money">{formatMoney(detail.po.vatRappen ?? 0, cur)}</span>],
    [t('po.d236.field.gross'), <span className="t-money">{formatMoney(detail.po.grossRappen ?? detail.po.totalRappen, cur)}</span>],
  ];

  return (
    <DetailDrawer
      open
      onClose={props.onClose}
      title={detail.po.number}
      closeLabel={t('po.action.back')}
      headerExtra={
        <span className="po-detail-status">
          {statusTag(status)}
          {detail.po.revision > 1 && <span className="po-tag">{t('po.field.revision', { n: detail.po.revision })}</span>}
          {detail.po.overdue === true && <Status kind="warn" label={t('po.facet.overdue')} />}
          {detail.po.kind === 'blanket' && <span className="po-tag">{t('po.w3.kind.blanket')}</span>}
          {detail.po.dropship === true && <span className="po-tag">{t('po.w3.dropship')}</span>}
          {approval !== null && <Status kind={approval === 'approved' ? 'success' : approval === 'rejected' ? 'danger' : 'pending'} label={t(`po.w3.approval.${approval}`)} />}
        </span>
      }
      footer={actions.length > 0 ? <>{actions}</> : undefined}
    >
      {props.writeError !== null && <ErrorBanner message={props.errorMessage(props.writeError)} />}

      {cancelling && (
        <form
          className="po-cancel"
          aria-label={t('po.action.cancel')}
          onSubmit={(e) => {
            e.preventDefault();
            props.onCancel(props.askReason ? optionalReason(cancelReason) : undefined);
            setCancelling(false);
          }}
        >
          {props.askReason && (
            <Field label={t('po.d236.field.reason')} size="full">
              <input className="field" type="text" value={cancelReason} onChange={(e) => setCancelReason(e.target.value)} />
            </Field>
          )}
          <button type="button" className="btn btn--secondary btn--sm" onClick={() => setCancelling(false)}>
            {t('po.action.back')}
          </button>
          <button type="submit" className="btn btn--danger btn--sm">
            {t('po.action.cancel')}
          </button>
        </form>
      )}

      {reopening && (
        <form
          className="po-cancel"
          aria-label={t('po.w3.action.reopen')}
          onSubmit={(e) => {
            e.preventDefault();
            if (reopenReason.trim() === '') return;
            props.onReopen(reopenReason.trim());
            setReopening(false);
          }}
        >
          <Field label={t('po.d236.field.reason')} size="full">
            <input className="field" type="text" required value={reopenReason} onChange={(e) => setReopenReason(e.target.value)} />
          </Field>
          <button type="button" className="btn btn--secondary btn--sm" onClick={() => setReopening(false)}>
            {t('po.action.back')}
          </button>
          <button type="submit" className="btn btn--primary btn--sm" disabled={reopenReason.trim() === ''}>
            {t('po.w3.action.reopen')}
          </button>
        </form>
      )}

      {rejecting && (
        <form
          className="po-cancel"
          aria-label={t('po.w3.action.reject')}
          onSubmit={(e) => {
            e.preventDefault();
            props.onDecide('reject', optionalReason(rejectReason));
            setRejecting(false);
          }}
        >
          <Field label={t('po.d236.field.reason')} size="full">
            <input className="field" type="text" value={rejectReason} onChange={(e) => setRejectReason(e.target.value)} />
          </Field>
          <button type="button" className="btn btn--secondary btn--sm" onClick={() => setRejecting(false)}>
            {t('po.action.back')}
          </button>
          <button type="submit" className="btn btn--danger btn--sm">
            {t('po.w3.action.reject')}
          </button>
        </form>
      )}

      <dl className="po-facts">
        {facts.map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>

      <Tabs
        label={detail.po.number}
        tabs={(['lines', 'history', 'files'] as const).map((id) => ({ id, label: t(`po.detailTab.${id}`) }))}
        activeId={view}
        onChange={(id) => setView(id as 'lines' | 'history' | 'files')}
      >
        {view === 'lines' ? (
          <DataTable columns={lineColumns} rows={detail.lines} rowKey={(l) => l.id} caption={t('po.lines.caption')} />
        ) : view === 'history' ? (
          <ol className="po-history">
            {props.history.map((h, i) => (
              <li key={`${h.event_at}-${i}`}>
                <span className="t-num">{formatDate(bookDayOf(h.event_at))}</span> {h.summary}
                {h.actor ? <span className="po-dim"> · {h.actor}</span> : null}
              </li>
            ))}
          </ol>
        ) : (
          <LinkedFiles workspaceId={props.workspaceId} entityKind="po" entityId={detail.po.id} />
        )}
      </Tabs>

      {props.fieldDefs.length > 0 && (
        <div className="po-fields" role="group" aria-label={t('po.d236.field.own')}>
          {props.fieldDefs.map((def) => (
            <CustomFieldRow
              key={def.fieldDefId}
              def={def}
              value={props.fieldValues[def.key] ?? null}
              locale={props.locale}
              currency={cur}
              disabled={!canWrite}
              onChange={(value) => {
                props.setFieldValues((c) => ({ ...c, [def.key]: value }));
                void props.saveField(detail.po.id, def.key, value);
              }}
            />
          ))}
        </div>
      )}

      {canWrite && (status === 'sent' || status === 'received') && (
        <form
          className="po-confirm"
          aria-label={t('po.d236.action.confirm')}
          onSubmit={(e) => {
            e.preventDefault();
            props.onConfirm({ ...(confirmRef.trim() === '' ? {} : { supplierReference: confirmRef.trim() }), ...(confirmDay === null ? {} : { confirmedDeliveryOn: confirmDay }) });
          }}
        >
          <Field label={t('po.d236.field.supplierReference')} size="short">
            <input className="field" type="text" value={confirmRef} onChange={(e) => setConfirmRef(e.target.value)} />
          </Field>
          <Field label={t('po.d236.field.confirmedDeliveryOn')} size="date">
            <DateField value={confirmDay} onChange={setConfirmDay} ariaLabel={t('po.d236.field.confirmedDeliveryOn')} />
          </Field>
          <button type="submit" className="btn btn--secondary btn--sm">
            {t('po.d236.action.confirm')}
          </button>
        </form>
      )}

      {detail.receipts.length > 0 && (
        <div className="po-receipts">
          <h3>{t('po.receipts.title')}</h3>
          <ul>
            {detail.receipts.map((r) => (
              <li key={r.id}>{formatDate(r.receivedAt)}</li>
            ))}
          </ul>
        </div>
      )}

      {detail.blanket !== undefined && (
        <div className="po-blanket" data-testid="po-blanket">
          <h3>
            {t('po.w3.blanket.title')} <Status kind={detail.blanket.state === 'open' ? 'pending' : 'inactive'} label={t(`po.w3.blanket.state.${detail.blanket.state}`)} />
          </h3>
          {(detail.blanket.validFrom !== null || detail.blanket.validTo !== null) && (
            <p className="t-num">
              {detail.blanket.validFrom ? formatDate(detail.blanket.validFrom) : ''} – {detail.blanket.validTo ? formatDate(detail.blanket.validTo) : ''}
            </p>
          )}
          <DataTable
            columns={[
              { key: 'item', header: t('po.field.item'), render: (l) => l.description ?? itemName(l.itemId) },
              { key: 'agreed', header: t('po.w3.blanket.agreed'), numeric: true, render: (l) => l.agreedQty },
              { key: 'called', header: t('po.w3.blanket.calledOff'), numeric: true, render: (l) => l.calledOffQty },
              {
                key: 'remaining',
                header: t('po.w3.blanket.remaining'),
                numeric: true,
                render: (l) => <span className={l.remainingQty < 0 ? 'po-overdue' : undefined}>{l.remainingQty}</span>,
              },
            ]}
            rows={detail.blanket.lines}
            rowKey={(l) => l.blanketLineId}
            caption={t('po.w3.blanket.title')}
          />
        </div>
      )}

      {detail.po.kind !== 'blanket' && (bills.length > 0 || (status === 'sent' || status === 'received')) && (
        <div className="po-bills" data-testid="po-bills">
          <h3>
            {t('po.w3.bills.title')}
            {(status === 'sent' || status === 'received') && (
              <PoBillDraftButton poId={detail.po.id} context={detail.po.number} onDrafted={() => props.onBillDrafted()} />
            )}
          </h3>
          {bills.length > 0 && (
            <ul>
              {bills.map((b) => (
                <li key={b.billId}>
                  <Link to={`/bills?bill=${encodeURIComponent(b.billId)}`}>{b.billNumber ?? t('po.w3.bills.noNumber')}</Link>{' '}
                  {b.billStatus !== null && <Status kind={b.billStatus === 'posted' ? 'success' : b.billStatus === 'void' ? 'inactive' : 'neutral'} label={t(`po.w3.billStatus.${b.billStatus}`)} />}{' '}
                  {b.billNetMinor !== null && <span className="t-money">{formatMoney(b.billNetMinor, b.billCurrency ?? cur)}</span>}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {detail.matches.length > 0 && (
        <div className="po-matches">
          <h3>{t('po.matches.title')}</h3>
          <ul>
            {detail.matches.map((m) => (
              <li key={m.id}>
                {/* D236 ek-match-label: the match's OWN state, and its variance is CHF base (never the order currency). */}
                <Status kind={MATCH_KIND[m.status] ?? 'neutral'} label={t(`po.matchStatus.${m.status}`)} />{' '}
                <span className="t-money">{formatMoney(m.priceVarianceRappen, 'CHF')}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </DetailDrawer>
  );
}

export default Purchasing;
