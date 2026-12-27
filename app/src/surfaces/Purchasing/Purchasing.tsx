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
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';

import { useClient } from '../../lib/client-context';
import { useKept, useKeptForm, type KeptForm } from '../../lib/useKeptForm';
import { isErr, type Err } from '../../lib/client';
import { CAP, useCapabilities } from '../../lib/capabilities';
import { useWorkspaceId } from '../../app/workspace';
import { useI18n, useT, formatMoney, formatDate } from '../../i18n';
import { EmptyState, ErrorBanner, NoWorkspaceState, PermissionDenied, refusalText } from '../../components/states';
import { DataTable, type DataTableColumn } from '../../components/DataTable';
import { NarrowHeads, useTableList, useTablePick, type TableColumn } from '../../components/TableList';
import { SignedAmount } from '../../components/SignedAmount';
import { Select } from '../../components/Select';
import { Field } from '../../components/Field';
import { TermsField } from '../../components/TermsField';
import { FilterBar } from '../../components/FilterBar';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { DetailDrawer } from '../../components/DetailDrawer';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { OverflowMenu } from '../../components/OverflowMenu';
import { Status, type StatusKind } from '../../components/Status';
import { Tabs } from '../../components/Tabs';
import { IconButton } from '../../components/IconButton';
import { DateField } from '../../components/DateField';
import { parseQtyMilli, parseUnitPriceMicro, formatUnitPriceMicro, formatQtyMilli, unitPriceText } from '../../lib/decimalInput';
import { useAskReason, optionalReason } from '../../lib/useAskReason';
import { SavedViewPicker, type SavedViewDto } from '../Customization/SavedViewPicker';
import { CustomFieldRow, type FieldDefDto } from '../Customization/CustomFieldRow';
import { ChevronRightGlyph } from '../../components/icons';
import { LinkedFiles } from '../Files/LinkedFiles';
import type { VatCode } from '../Vat/types';
import { SupplierScorecard } from './SupplierScorecard';
import { SupplierPrices } from './SupplierPrices';
import { PoBillDraftButton } from './PoBillDraftButton';
import { agreedPlaceNotices, FillWarnings, parseFillWarnings, type FillWarning } from './FillWarnings';
import { paymentTermsRuleOf, termsWords, type PaymentTermsRule } from '../../lib/paymentTerms';
import { HoldForm, HoldMark, HoldNotice, type OrderHoldInfo } from './OrderHold';
import { LastPrices } from './LastPrices';
import { CallOffActs, CallOffTable, callable, callOffEntry, type AgreementLine, type CallOffPick, type Typed } from './CallOff';
import { SendActs, minimumStopOf, type StopState, type SendAnyway } from './SendActs';
import { useSetting } from './supplier/shared';
import { useSetting as useLiveSetting } from '../../lib/useSetting';
import { adviceOfLine, type Advice, NextStep, OrderAdviceHead, stepAt, stepOfLine, useOrderAdvice } from './OrderAdvice';
import { usePref } from '../../lib/prefs';
import { vatWord } from '../../lib/vatWord';
import { PageViewMenu } from '../../components/PageViewMenu';
import { chosenList } from '../../components/PrefChips';
import { PO_LIST_COLUMNS, PO_LIST_COLUMNS_DEFAULT } from '../../../../src/core/customization/prefDefs/purchasing.js';
import { ChainMarks, OrderPanel, chainMarks } from './OrderPanel';
import { unitWord } from '../Items/page/itemFields';
import './Purchasing.css';
import './OrderPanel.css';
import { bookDayOf } from '../../lib/bookDay';
import { billHref } from '../../lib/addresses';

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
  /** Lines nobody has a price for: the totals are not known then. */
  unpricedLines?: number;
  orderDate?: string | null;
  expectedOn: string | null;
  /** False: TILL worked the day out from the lead time, nobody typed it. */
  expectedOnManual?: boolean;
  note?: string | null;
  supplierReference?: string | null;
  confirmedOn?: string | null;
  confirmedDeliveryOn?: string | null;
  deliverToText?: string | null;
  locationId?: string | null;
  paymentTermsDays?: number | null;
  paymentTermsRule?: string;
  incoterm?: string | null;
  incotermPlace?: string | null;
  shipVia?: string | null;
  headerText?: string | null;
  footerText?: string | null;
  billingStatus?: string;
  /** A bill for it stands as a draft: nothing is billed yet, and nobody need write one. */
  billInDraft?: boolean;
  overdue?: boolean;
  unconfirmed?: boolean;
  approvalStatus?: string | null;
  /** D353: on hold, with the reason; null when it is not. */
  hold?: OrderHoldInfo | null;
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
  /** The number of the agreement a call-off draws on (`po_get`). */
  blanketNumber?: string;
  /** D352: a person sent it although it is below the supplier's minimum. */
  sentBelowMinimum?: { at: string; by: string | null; reason: string | null } | null;
  dropship?: boolean;
  /** D236 ek-send-mail: the last paper mailed to the supplier. */
  mailedAt?: string | null;
  mailedTo?: string | null;
}

interface PoLine {
  id: string;
  itemId: string | null;
  itemName?: string | null;
  description: string | null;
  qty: number;
  qtyMilli?: number;
  /** Null while nobody has a price for the line; 0 is a free sample. */
  unitPriceRappen: number | null;
  unitPriceMicro?: number | null;
  priceUnit?: number;
  lineTotalRappen?: number | null;
  taxCode?: string | null;
  supplierSku?: string | null;
  projectId?: string | null;
  expectedOn?: string | null;
  /** D354 buy-places: only on a line with a delivery place of its own. */
  locationId?: string | null;
  locationName?: string | null;
  /** On a call-off line whose agreement line names a place: that place, and whether the goods go elsewhere (null: nobody said). */
  agreedLocationId?: string | null;
  agreedLocationName?: string | null;
  agreedPlaceDiffers?: boolean | null;
  purchaseUnit?: string | null;
  purchaseFactor?: number | null;
  /** The agreement line a call-off line draws on. */
  blanketLineId?: string | null;
  receivedQty: number;
  billedQty: number;
  openQty: number;
}

/** A total of the order, or that it is not known while a line has no price (never the sum of the others). */
function orderMoney(t: (key: string) => string, po: PoRow, rappen: number | undefined): string {
  return (po.unpricedLines ?? 0) > 0 ? t('states.priceMissing') : formatMoney(rappen ?? po.totalRappen, po.currency);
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
  /** D284 `approvals.threshold_rule = above`: only a total over the threshold asks (default «ab», at it). */
  thresholdAbove?: boolean;
  allowReopen: boolean;
  allowDelete: boolean;
  lineDates: boolean;
  linePlaces: boolean;
  /** D236 W3PO: blanket orders (ek-blanket) and purchase units (ek-line-unit). */
  blankets: boolean;
  purchaseUnits: boolean;
  /** ek-line-catalog: `supplier_first` lists the supplier's priced items first in the line's item picker. */
  supplierFirst: boolean;
  /** ek-list-bulk (`purchasing.bulk_actions`): row selection to send, print or cancel several orders at once. */
  bulkActions: boolean;
  /** D353 `purchasing.order_hold`: an order can be put on hold. */
  holds?: boolean;
  /** D352 `purchasing.minimum_order`: what an order below the supplier's minimum meets. */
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
  lines: { blanketLineId: string; itemId: string | null; description: string | null; agreedQty: number; calledOffQty: number; remainingQty: number; unitPriceMicro?: number | null; priceUnit?: number }[];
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
  itemName?: string | null;
  description?: string | null;
  qty: number;
  receivedQty: number;
  openQty: number;
}

interface ItemOpt {
  id: string;
  name: string;
  unit?: string | null;
}

interface LocationOpt {
  id: string;
  name: string;
  archived: boolean;
}

/** The places to choose from; one a line already names stays readable when it is archived. */
function placeOptions(locations: readonly LocationOpt[], chosen: string): { value: string; label: string }[] {
  return locations.filter((l) => !l.archived || l.id === chosen).map((l) => ({ value: l.id, label: l.name }));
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
  /** Somebody typed this price here, as this supplier's, for this item and in this currency (`priceStatement`, by person). */
  priceTyped: boolean;
  /** An earlier price was taken over into the field; what stood there before comes back while it still stands and is per the same unit (`per`). */
  taken?: { price: string; per: string; was: { price: string; priceTyped: boolean } } | undefined;
  priceUnit: string;
  taxCode: string;
  /** ek-use-project: the line's project ('' = the order's). ek-line-date: the line's own date. */
  projectId: string;
  expectedOn: string | null;
  /** D354 buy-places: the line's own delivery place ('' = the order's). */
  locationId: string;
  /** The place its agreement line names: a place taken from it goes with the item. */
  agreedPlace?: string;
  /** ek-line-unit: the purchase unit and its factor in stock units ('' = the stock unit). */
  purchaseUnit: string;
  purchaseFactor: string;
  /** The unit that price is for (`Karton`, 12), as `po_line_suggest` answered it; null: the main unit. */
  suggestedUnit: string | null;
  suggestedFactor: number | null;
  /** The quantity was typed for the unit fields as they stood (an order found again, a loaded draft): nothing is filled in, also when they are empty. */
  unitSettled?: boolean;
  /** The supplier price `po_line_suggest` found, shown before saving (ek-line-price-show). */
  suggestedMicro: number | null;
  /** The price unit the person chose; null: the proposal brings its own (EUR 6.33 per 100). */
  statedPer: string | null;
  /** The currency the supplier or the item states it in (the field shows it in the order's). */
  suggestedCurrency: string | null;
  suggestedSource: string | null;
  /** ek-blanket-calloff: the agreement line this line draws on ('' = by its item). */
  blanketLineId: string;
  /** Why the engine has no price for the item (`unknown`, `needs_fx_rate`, `currency_mismatch`); null: it has, or nobody asked. */
  suggestedMissing: string | null;
  /** US-D00.14a: what the item could not give this line, from the same suggestion. */
  warnings?: FillWarning[];
}

/** The unit of the line stands: a person settled it, or a typed price is per it (no unit shown is the main unit). A later proposal never changes it. */
const unitStands = (l: LineDraft): boolean => l.unitSettled === true || l.price.trim() !== '';

/** What the engine is asked for a line's price: everything `po_upsert` would decide it by. A unit it filled itself is not stated. */
function askOf(order: Pick<OrderDraft, 'supplierId' | 'currency' | 'blanketId' | 'orderDate' | 'poId'>, l: LineDraft): Record<string, unknown> {
  const qtyMilli = parseQtyMilli(l.qty);
  const own = unitStands(l) || l.purchaseUnit !== (l.suggestedUnit ?? '') || l.purchaseFactor !== String(l.suggestedFactor ?? '');
  const factor = /^\d+$/.test(l.purchaseFactor.trim()) ? Number(l.purchaseFactor.trim()) : 0;
  return {
    supplierContactId: order.supplierId,
    currency: order.currency,
    // A call-off costs what its agreement says.
    ...(order.blanketId === null ? {} : { blanketId: order.blanketId, ...(order.orderDate === null ? {} : { orderDate: order.orderDate }) }),
    ...(order.poId === null ? {} : { draftPoId: order.poId }),
    ...(l.itemId === '' ? {} : { itemId: l.itemId }),
    ...(l.blanketLineId === '' || order.blanketId === null ? {} : { blanketLineId: l.blanketLineId }),
    ...(qtyMilli === null ? {} : { qty: qtyMilli / 1000 }),
    ...(l.statedPer === null ? {} : { priceUnit: Number(l.statedPer) }),
    ...(!own ? {} : l.purchaseUnit.trim() !== '' && factor > 0 ? { purchaseUnit: l.purchaseUnit.trim(), purchaseFactor: factor } : l.purchaseUnit.trim() === '' ? { purchaseFactor: 1 } : {}),
  };
}

/**
 * A price is per its unit, so another supplier (or another item) never leaves a typed price beside a unit that changed
 * (`purchasing.typed_price_on_change`): `clear` empties the price, and the form shows the new one for the unit that stands there;
 * `keep` keeps both as they were typed. A line of free text has no unit and no proposal, it stays.
 */
function priceMoves(l: LineDraft, keep: boolean): LineDraft {
  if (l.itemId === '' || l.price.trim() === '') return { ...l, priceTyped: false };
  return keep ? { ...l, priceTyped: false, unitSettled: true } : { ...l, price: '', priceTyped: false, priceUnit: '1', statedPer: null };
}

/** The fields under «Weitere Angaben». */
const MORE = ['deliverToKind', 'deliverToContactId', 'deliverToText', 'confirmBy', 'ownerId', 'projectId', 'locationId', 'incoterm', 'incotermPlace', 'shipVia', 'paymentTermsDays', 'headerText', 'footerText'] as const;
const moreIsTyped = (d: OrderDraft): boolean => MORE.some((name) => d[name] !== EMPTY_ORDER[name]);

const EMPTY_LINE: LineDraft = { itemId: '', description: '', qty: '1', price: '', priceTyped: false, priceUnit: '1', taxCode: '', projectId: '', expectedOn: null, locationId: '', purchaseUnit: '', purchaseFactor: '', suggestedUnit: null, suggestedFactor: null, suggestedMicro: null, statedPer: null, suggestedCurrency: null, suggestedSource: null, blanketLineId: '', suggestedMissing: null };

interface OrderDraft {
  poId: string | null;
  supplierId: string;
  currency: string;
  orderDate: string | null;
  expectedOn: string | null;
  /** The day TILL worked out, shown but not sent back: a save must not turn it into a typed one. */
  derivedOn?: string | null;
  note: string;
  deliverToText: string;
  locationId: string;
  incoterm: string;
  incotermPlace: string;
  shipVia: string;
  paymentTermsDays: string;
  /** How the days are counted; absent on an order that never named a rule, and then not sent. */
  paymentTermsRule?: PaymentTermsRule;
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
  derivedOn: null,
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
    derivedOn: p.expectedOnManual === false ? p.expectedOn : null,
    note: p.note ?? '',
    deliverToText: p.deliverToText ?? '',
    locationId: p.locationId ?? '',
    incoterm: p.incoterm ?? '',
    incotermPlace: p.incotermPlace ?? '',
    shipVia: p.shipVia ?? '',
    paymentTermsDays: p.paymentTermsDays === null || p.paymentTermsDays === undefined ? '' : String(p.paymentTermsDays),
    ...(p.paymentTermsRule === undefined ? {} : { paymentTermsRule: paymentTermsRuleOf(p.paymentTermsRule) }),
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
      price: l.unitPriceRappen === null ? '' : formatUnitPriceMicro(l.unitPriceMicro ?? l.unitPriceRappen * 10_000),
      priceTyped: false,
      priceUnit: String(l.priceUnit ?? 1),
      taxCode: l.taxCode ?? '',
      // A line that carries the order's project shows '' (it follows the head); another project is its own.
      projectId: l.projectId !== null && l.projectId !== undefined && l.projectId !== p.projectId ? l.projectId : '',
      expectedOn: l.expectedOn ?? null,
      locationId: l.locationId ?? '',
      ...(l.agreedLocationId ? { agreedPlace: l.agreedLocationId } : {}),
      purchaseUnit: l.purchaseUnit ?? '',
      purchaseFactor: l.purchaseFactor !== null && l.purchaseFactor !== undefined ? String(l.purchaseFactor) : '',
      suggestedUnit: null,
      suggestedFactor: null,
      unitSettled: true,
      suggestedMicro: null,
      statedPer: (l.priceUnit ?? 1) > 1 ? String(l.priceUnit) : null,
      suggestedCurrency: null,
      suggestedSource: null,
      blanketLineId: l.blanketLineId ?? '',
      suggestedMissing: null,
    })),
  };
}

/** What the price in the field is per: a price put back beside another unit would be another price. */
const priceIsPer = (l: LineDraft): string => JSON.stringify([unitOfLine(l), l.priceUnit]);

/** The purchase unit a line is saved with; nothing: the order says none. */
function unitOfLine(l: LineDraft): { purchaseUnit?: string; purchaseFactor?: number } {
  const unit = l.purchaseUnit.trim();
  const factor = l.purchaseFactor.trim();
  if (unit !== '' && /^\d+$/.test(factor)) return { purchaseUnit: unit, purchaseFactor: Number(factor) };
  // The unit was cleared: the quantity counts in the main unit, said out loud so it never reads as cartons.
  return unit === '' && (factor === '1' || l.suggestedFactor !== null || (unitStands(l) && l.itemId !== '')) ? { purchaseFactor: 1 } : {};
}

/** The unit a line of the agreement counts in: what is left of it is in that unit, so its call-off says it from the start. It stands like a unit a person
 *  settled: a proposal never changes it, and taken away it stays away (the line then counts in the main unit, said out loud). */
const unitAgreed = (l: PoLine | undefined): Partial<LineDraft> => (l?.purchaseUnit && l.purchaseFactor ? { purchaseUnit: l.purchaseUnit, purchaseFactor: String(l.purchaseFactor), unitSettled: true } : {});

/** An agreement goods can be called off from now: sent, not on hold, not expired. Its own quantity fields want something left of a line; the form orders more than was agreed too. */
const canCallOff = (d: PoDetail, inAgreement: boolean): boolean =>
  d.po.kind === 'blanket' && d.po.status === 'sent' && !d.po.hold && d.blanket?.state !== 'expired' && (!inAgreement || (d.blanket?.lines ?? []).some(callable));

/** A new call-off of these lines of the agreement, as the form holds it. */
/** An order found again, without what TILL had proposed into it on another day. */
const asFound = (d: OrderDraft): OrderDraft => ({
  ...d,
  lines: d.lines.map((l) => (l.itemId === '' && l.description === '' ? l : { ...l, suggestedMicro: null, suggestedCurrency: null, suggestedSource: null, suggestedMissing: null, suggestedUnit: null, suggestedFactor: null, unitSettled: true })),
});

function callOffDraft(agreement: PoDetail, picks: readonly CallOffPick[], linePlaces: boolean): OrderDraft {
  return {
    ...EMPTY_ORDER,
    supplierId: agreement.po.supplierContactId,
    currency: agreement.po.currency,
    blanketId: agreement.po.id,
    lines: picks.map((p) => {
      const line = agreement.lines.find((l) => l.id === p.blanketLineId);
      const itemId = agreement.blanket?.lines.find((l) => l.blanketLineId === p.blanketLineId)?.itemId ?? '';
      return { ...EMPTY_LINE, itemId, qty: formatQtyMilli(p.qtyMilli), blanketLineId: p.blanketLineId, ...unitAgreed(line), ...(linePlaces && line?.locationId ? { locationId: line.locationId, agreedPlace: line.locationId } : {}) };
    }),
  };
}

/** Only one half of the purchase unit is there. TILL's own number left beside a cleared unit is none: that line counts in the main unit. */
const halfUnit = (l: LineDraft): boolean => {
  const factor = l.purchaseFactor.trim();
  return l.purchaseUnit.trim() !== '' ? !/^\d+$/.test(factor) : factor !== '' && factor !== '1' && factor !== String(l.suggestedFactor ?? '');
};

/**
 * The draft as the `po_upsert` body (`dayFollows`: a day TILL worked out and nobody touched is left to the engine, which works it
 * out again; sent, it would be stored as typed), or the key of the first line that does not read (a typed refusal). */
export function upsertBodyOf(draft: OrderDraft, dayFollows = false): { body: Record<string, unknown> } | { bad: 'qty' | 'price' | 'unit' } {
  const lines: Record<string, unknown>[] = [];
  for (const l of draft.lines) {
    if (l.itemId === '' && l.description.trim() === '') continue;
    const qtyMilli = parseQtyMilli(l.qty);
    if (qtyMilli === null) return { bad: 'qty' };
    const line: Record<string, unknown> = { qtyMilli };
    if (l.itemId !== '') line.itemId = l.itemId;
    if (l.blanketLineId !== '' && draft.blanketId !== null) line.blanketLineId = l.blanketLineId;
    if (l.description.trim() !== '') line.description = l.description.trim();
    if (l.price.trim() !== '') {
      const micro = parseUnitPriceMicro(l.price);
      if (micro === null) return { bad: 'price' };
      line.unitPriceMicro = micro;
      // An agreement's price holds for the agreed quantity and term, so it is nobody's list price.
      if (l.priceTyped && l.itemId !== '' && draft.kind !== 'blanket') line.priceStatement = { by: 'person' };
    }
    if (l.priceUnit !== '1') line.priceUnit = Number(l.priceUnit);
    if (l.taxCode !== '') line.taxCode = l.taxCode;
    if (l.projectId !== '') line.projectId = l.projectId;
    if (l.expectedOn !== null) line.expectedOn = l.expectedOn;
    // The form of an agreement has no field for its places: those that stand are sent back, and one picked before the kind
    // of a new order was changed stays behind. An emptied place is said as null: left out, the line would lose it with a warning.
    // Goods that go straight to a customer go to no place of ours; the form keeps the places while that is only being tried.
    const place = draft.deliverToKind === 'customer' ? '' : l.locationId;
    if (place !== '' && (draft.kind !== 'blanket' || draft.poId !== null)) line.locationId = place;
    else if (place === '' && draft.poId !== null) line.locationId = null;
    // A unit without its number, or a number without its unit: the price beside it would be taken per piece.
    if (halfUnit(l)) return { bad: 'unit' };
    Object.assign(line, unitOfLine(l));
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
  if (!dayFollows || draft.expectedOn === null || draft.expectedOn !== draft.derivedOn) body.expectedOn = draft.expectedOn;
  const terms = draft.paymentTermsDays.trim();
  if (terms !== '') {
    // What is no number goes out as typed: the engine refuses it by name.
    body.paymentTermsDays = /^\d+$/.test(terms) ? Number(terms) : terms;
    if (draft.paymentTermsRule !== undefined) body.paymentTermsRule = draft.paymentTermsRule;
  } else if (draft.poId !== null) {
    // Empty on a NEW order is left out, so the supplier's own terms apply; on an edit it clears.
    body.paymentTermsDays = null;
  }
  return { body };
}

/** What `po_advice` is asked while the form is open: the lines that read already. Null: nothing to ask yet, or an agreement. */
export function adviceInputOf(draft: OrderDraft): Record<string, unknown> | null {
  if (draft.supplierId === '' || draft.kind === 'blanket') return null;
  const lines = draft.lines.map((l) => {
    const built = upsertBodyOf({ ...draft, lines: [l] });
    // An empty row says nothing; one that does not read yet keeps the order from being judged.
    return 'body' in built ? ((built.body.lines as Record<string, unknown>[])[0] ?? {}) : { description: l.description };
  });
  if (!lines.some((l) => l.qtyMilli !== undefined)) return null;
  return {
    supplierContactId: draft.supplierId,
    currency: draft.currency,
    ...(draft.blanketId === null ? {} : { blanketId: draft.blanketId }),
    lines,
    ...(draft.expectedOn !== null && draft.expectedOn !== draft.derivedOn ? { expectedOn: draft.expectedOn } : {}),
    ...(draft.orderDate === null ? {} : { orderDate: draft.orderDate }),
    ...(draft.locationId === '' ? {} : { locationId: draft.locationId }),
    // Said also for the own address: left out, the draft that is stored would answer.
    deliverToKind: draft.deliverToKind,
    ...(draft.poId === null ? {} : { draftPoId: draft.poId }),
  };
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

  const [searchParams] = useSearchParams();
  const [tab, setTab] = useState<Tab>(searchParams.get('show') === 'prices' ? 'prices' : 'orders');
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
  /** US-D00.14a: the values the last save could not take over, read on that order until it is closed or written again. */
  const [saved, setSaved] = useState<{ poId: string; warnings: FillWarning[] } | null>(null);

  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<string | null>(null);
  const [supplierFilter, setSupplierFilter] = useState<string | null>(null);
  const [facet, setFacet] = useState<string | null>(null);
  const [fromDay, setFromDay] = useState<string | null>(null);
  const [toDay, setToDay] = useState<string | null>(null);
  const [savedViewId, setSavedViewId] = useState<string | null>(null);

  // D315 point 4: a new order half typed is kept. A stored one has fields of its own.
  const [taken, setTaken] = useState(0);
  const kept = useKeptForm(workspaceId, 'purchasing.new', { onAct: () => { setWriteError(null); setFormError(null); setTaken((n) => n + 1); } });
  const [newDraft, setNewDraft] = useKept<OrderDraft>(kept, 'draft', EMPTY_ORDER);
  const [isNew, setIsNew] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  // Embedded, the drawer (the full order) opens only from the panel's "Alle Aktionen"; the row itself opens in place.
  const [full, setFull] = useState(false);
  const minimumMode = useLiveSetting(workspaceId, 'purchasing.minimum_order');
  /** The agreement whose panel said «Abrufen»: its drawer opens with the quantity fields. */
  const [callingFrom, setCallingFrom] = useState<string | null>(null);
  const [detail, setDetail] = useState<PoDetail | null>(null);
  /** The edit of a stored draft. */
  const [otherDraft, setOtherDraft] = useState<OrderDraft | null>(null);
  /** The agreement whose call-off stands in the order form. */
  const [formOf, setFormOf] = useState<string | null>(null);
  // A call-off in the making is one kept entry per agreement: the quantities typed there and the lines of its order form
  // (`docs/planning/design/call-off-kept-paper.md`).
  const agreementId = formOf ?? (detail?.po.kind === 'blanket' ? detail.po.id : null);
  const callOffKept = useKeptForm(workspaceId, `purchasing.callOff?agreement=${agreementId ?? ''}`, { on: agreementId !== null, onAct: () => { setWriteError(null); setFormError(null); setTaken((n) => n + 1); } });
  const [typedCallOff, setTypedCallOff] = useKept<Typed>(callOffKept, 'typed', {});
  const [callOffForm, setCallOffForm] = useKept<{ draft: OrderDraft; touched: boolean } | null>(callOffKept, 'form', null);
  const isCallOff = !isNew && otherDraft === null && formOf !== null && callOffForm !== null;
  const callOffTouched = callOffForm?.touched === true;
  const draft = isNew ? newDraft : otherDraft ?? (isCallOff ? callOffForm.draft : null);
  const change = useCallback(
    (fn: (cur: OrderDraft) => OrderDraft, byPerson: boolean) =>
      isNew
        ? setNewDraft(fn)
        : isCallOff
          ? setCallOffForm((cur) => (cur === null ? cur : { draft: fn(cur.draft), touched: cur.touched || byPerson }))
          : setOtherDraft((cur) => (cur === null ? cur : fn(cur))),
    [isNew, isCallOff, setNewDraft, setCallOffForm],
  );
  const setDraft = useCallback((fn: (cur: OrderDraft) => OrderDraft) => change(fn, true), [change]);
  /** What TILL proposes: nobody's entry, and nothing for a kept form whose save is out or in doubt, which stands as it was sent. */
  const propose = useCallback(
    (fn: (cur: OrderDraft) => OrderDraft) => {
      if ((isNew && kept.entry.state !== 'typing') || (isCallOff && callOffKept.entry.state !== 'typing')) return;
      change(fn, false);
    },
    [change, isNew, isCallOff, kept, callOffKept],
  );
  /** Which form stands: a kept one by its entry, the edit of a stored draft by its opening. The answer of a save is about its own form only. */
  const edits = useRef(0);
  // Asked by the open form, not by its lines: the answer has just emptied those.
  const formNow = isNew ? 'new' : otherDraft !== null ? `edit:${edits.current}` : formOf !== null ? `callOff:${formOf}` : null;
  const standing = useRef(formNow);
  standing.current = formNow;
  const closeDraft = useCallback(() => {
    edits.current += 1;
    setIsNew(false);
    setOtherDraft(null);
    setFormOf(null);
  }, []);
  // The form of an agreement belongs to its company.
  useEffect(() => setFormOf(null), [workspaceId]);
  const callOffInAgreement = usePref<string>('purchasing.call_off_in')[0] !== 'form';
  const deepPo = searchParams.get('po');
  useEffect(() => {
    if (deepPo !== null && deepPo !== '') setOpenId(deepPo);
  }, [deepPo]);
  const [history, setHistory] = useState<HistoryEvent[]>([]);
  const [fieldValues, setFieldValues] = useState<Record<string, unknown>>({});
  const [bills, setBills] = useState<BillLink[]>([]);
  const [projects, setProjects] = useState<ProjectOpt[]>([]);
  const [members, setMembers] = useState<MemberOpt[]>([]);
  const [poSettings, setPoSettings] = useState<PoSettings>({ approvalThreshold: 0, allowReopen: false, allowDelete: false, lineDates: false, linePlaces: false, blankets: false, purchaseUnits: false, supplierFirst: false, bulkActions: false });
  // D236 ek-list-bulk: the selection and the outcome of the last bulk step.
  const [selected, setSelected] = useState<readonly string[]>([]);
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
      client.call('settings_get', { workspaceId, key: 'approvals.threshold_rule' }),
      client.call('settings_get', { workspaceId, key: 'purchasing.order_hold' }),
      client.call('settings_get', { workspaceId, key: 'purchasing.line_places' }),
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
          .map((r) => ({ id: r.actorId ?? r.userId ?? '', name: r.displayName ?? r.email ?? t('seat.unknown') }))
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
      thresholdAbove: flag(8) === 'above',
      holds: typeof flag(9) === 'string' && flag(9) !== 'off',
      linePlaces: flag(10) === true,
    });
    setLoading(false);
  }, [client, workspaceId, listFilters]);

  useEffect(() => {
    void load();
  }, [load]);

  const wanted = useRef<string | null>(null);
  const loadDetail = useCallback(
    async (id: string) => {
      if (workspaceId === null) return;
      const [res, hist, values, links] = await Promise.all([
        client.call('po_get', { workspaceId, poId: id }),
        client.call('procurement_po_history', { workspaceId, po_id: id }),
        client.call('list_field_values', { workspaceId, entityKind: 'po', entityId: id }),
        client.call('po_bill_links', { workspaceId, poId: id }),
      ]);
      // Another order was opened while this one was read: it stays.
      if (wanted.current !== id) return;
      if (!isErr(res.body)) setDetail(res.body as unknown as PoDetail);
      // Somebody deleted it: said on the page, never a drawer that does not open.
      else if (res.body.error === 'not_found') {
        setOpenId(null);
        setWriteError(res.body);
      }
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
    wanted.current = openId;
    if (openId !== null) void loadDetail(openId);
    else setDetail(null);
  }, [openId, loadDetail]);

  // What the open draft says before it is sent: the panel under its row and the full order say the same.
  const draftAdvice = useOrderAdvice(workspaceId, detail?.po.status === 'draft' ? { poId: detail.po.id } : null, { fresh: detail });

  const write = useCallback(
    async (action: string, input: Record<string, unknown>, stored?: (body: Record<string, unknown>) => void): Promise<Record<string, unknown> | null> => {
      if (workspaceId === null) return null;
      setWriteError(null);
      setSaved(null);
      const response = await client.call(action, { workspaceId, ...input });
      if (isErr(response.body)) {
        setWriteError(response.body);
        return null;
      }
      // The form closes with the answer, not after the list: a press in between would be another save.
      stored?.(response.body as unknown as Record<string, unknown>);
      await load();
      // An order just deleted has nothing left to read.
      if (openId !== null && action !== 'po_delete') await loadDetail(openId);
      return response.body as unknown as Record<string, unknown>;
    },
    [client, workspaceId, load, loadDetail, openId],
  );

  /** ek-line-price-show, ek-line-vat: what a line would take, read BEFORE saving. An answer the form has left behind is dropped. */
  const latestAsk = useRef<Record<string, unknown>[]>([]);
  const suggest = useCallback(
    async (ask: Record<string, unknown>, index: number, fillTax: boolean) => {
      if (workspaceId === null || ask.supplierContactId === '') return;
      latestAsk.current[index] = ask;
      const res = await client.call('po_line_suggest', { workspaceId, ...ask });
      if (latestAsk.current[index] !== ask) return;
      if (isErr(res.body)) {
        // No answer is no proposal: the last one was for another currency or quantity.
        propose((cur) => ({ ...cur, lines: cur.lines.map((l, i) => (i === index ? { ...l, suggestedMicro: null, suggestedSource: null, suggestedMissing: null } : l)) }));
        return;
      }
      const b = res.body as { unitPriceMicro?: number | null; priceUnit?: number; sourceCurrency?: string | null; priceSource?: string | null; priceMissing?: string | null; taxCode?: string | null; purchaseUnit?: string | null; purchaseFactor?: number | null };
      propose((cur) => {
        const line = cur.lines[index];
        // The order may have been let go or stored while this was read: another line is not filled with it.
        if (line === undefined || cur.supplierId !== ask.supplierContactId || line.itemId !== (ask.itemId ?? '') || cur.currency !== ask.currency) return cur;
        const next = cur.lines.slice();
        // The price shown is per this unit, so the unit is shown beside it; one the person typed stays.
        const untouched = !unitStands(line) && line.purchaseUnit === (line.suggestedUnit ?? '') && line.purchaseFactor === String(line.suggestedFactor ?? '');
        next[index] = {
          ...line,
          ...(untouched ? { purchaseUnit: b.purchaseUnit ?? '', purchaseFactor: b.purchaseFactor ? String(b.purchaseFactor) : '' } : {}),
          ...(untouched ? { suggestedUnit: b.purchaseUnit ?? null, suggestedFactor: b.purchaseFactor ?? null } : {}),
          // Without a price there is no unit to follow: the one the person chose stays.
          ...(line.price.trim() === '' ? { priceUnit: String((typeof b.unitPriceMicro === 'number' ? b.priceUnit : null) ?? line.statedPer ?? 1) } : {}),
          suggestedMicro: b.unitPriceMicro ?? null,
          suggestedCurrency: b.sourceCurrency ?? null,
          suggestedSource: b.priceSource ?? null,
          suggestedMissing: line.itemId === '' || typeof b.unitPriceMicro === 'number' ? null : (b.priceMissing ?? 'unknown'),
          warnings: parseFillWarnings(res.body, index + 1),
          taxCode: fillTax && line.taxCode === '' ? (b.taxCode ?? '') : line.taxCode,
        };
        return { ...cur, lines: next };
      });
    },
    [client, workspaceId, propose],
  );

  // An order found again, taken back or called a new one shows today's price of the supplier, never the one of the day it was
  // typed: with no price typed the save takes today's. The quantity was typed for the unit that stood there, so that unit
  // counts as the person's: it stays, and the form asks the price for it. Taken away, it is the main unit and does not come back. One whose save is in doubt stands as it was sent.
  const foundAgain = () => {
    if (kept.entry.state === 'typing' && newDraft.lines.some((l) => l.itemId !== '' || l.description !== '')) setNewDraft(asFound);
    if (callOffKept.entry.state === 'typing' && callOffForm !== null) setCallOffForm({ ...callOffForm, draft: asFound(callOffForm.draft) });
  };
  const again = useRef(foundAgain);
  again.current = foundAgain;
  useEffect(() => {
    if (taken > 0) again.current();
  }, [taken]);

  const dayFollows = useSetting('purchasing.expected_day') === 'every_line';
  const save = useCallback(async () => {
    if (draft === null) return;
    setFormError(null);
    if (draft.poId === null && draft.supplierId === '') {
      setFormError(t('po.error.supplier_required'));
      return;
    }
    const built = upsertBodyOf(draft, dayFollows);
    if ('bad' in built) {
      setFormError(t(`po.error.invalid_${built.bad}`));
      return;
    }
    const mine = formNow;
    const { poId: edited } = draft;
    const input = { ...built.body, actor: 'Studio', idempotencyKey: isNew ? kept.key() : isCallOff ? callOffKept.key() : newKey() };
    // What was read of a stored draft is old from here on: it is never offered for editing again.
    if (edited !== null) setDetail(null);
    const body = await write('po_upsert', input, (stored) => {
      const { poId } = stored as { poId?: unknown };
      if (typeof poId === 'string') setSaved({ poId, warnings: parseFillWarnings(stored) });
      // Read again meanwhile, it was still the state from before the save.
      setDetail((cur) => (cur?.po.id === poId ? null : cur));
      // Another form stands by now, or none: the page stays where the person is. Lines changed meanwhile stay in their form.
      if (standing.current !== mine) return;
      if (isCallOff && callOffKept.entry.held) return;
      closeDraft();
      setMoreOpen(false);
      if (typeof poId === 'string') setOpenId(poId);
    });
    if (body !== null) return;
    if (edited !== null) void loadDetail(edited);
    else if (isCallOff && callOffKept.entry.state !== 'typing') void load();
  }, [write, load, loadDetail, draft, t, isNew, isCallOff, formNow, formOf, kept, callOffKept, closeDraft, dayFollows]);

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
      'no_lines', 'price_unknown', 'over_receipt', 'variance_exceeded', 'has_receipts', 'nothing_received', 'qty_below_received', 'already_matched',
      'invalid_transition', 'invalid_reference', 'invalid_qty', 'not_found', 'invalid_input', 'bill_not_convertible',
      'tax_code_wrong_direction', 'tax_code_required', 'currency_mismatch', 'approval_required', 'approval_not_required',
      'setting_off', 'reason_required', 'nothing_open', 'po_linked', 'amendment_in_progress', 'needs_fx_rate',
      'blanket_not_billable', 'blanket_not_receivable', 'blanket_not_open', 'blanket_out_of_term', 'agreement_line_needed', 'supplier_mismatch', 'over_delivery', 'already_invoiced', 'below_supplier_minimum', 'order_on_hold', 'release_by_holder', 'person_only',
      'needs_supplier_email', 'needs_email_config', 'needs_email_transport', 'email_send_failed', 'needs_confirmation', 'send_running', 'send_outcome_unknown',
    ];
    if (error.error === 'invalid_input' && error.field === 'paymentTermsDays') return t('contact.error.paymentTerms');
    if (error.error === 'order_on_hold' && (error as { kind?: unknown }).kind === 'blanket') return t('po.error.agreement_on_hold');
    const position = (error as { position?: unknown }).position;
    return refusalText(t, error, { own: 'po.error', known, ...(typeof position === 'number' ? { params: { position } } : {}), keys: { permission_denied: 'po.error.permissionDenied.write' } });
  };

  // --- the two lists of the page (D311), ahead of the early returns: a hook is called every time ------------------
  const split = embedded && layout === 'split';
  // D187 List A: the page's search and the facets narrow the orders; the other tabs take the search only.
  const needle = search.trim().toLocaleLowerCase();
  const keepOrder = useCallback(
    (po: PoRow) =>
      (needle === '' ||
        po.number.toLocaleLowerCase().includes(needle) ||
        (po.supplierReference ?? '').toLocaleLowerCase().includes(needle) ||
        (contacts.get(po.supplierContactId) ?? '').toLocaleLowerCase().includes(needle)) &&
      (statusFilter === null || po.status === statusFilter) &&
      (supplierFilter === null || po.supplierContactId === supplierFilter),
    [needle, contacts, statusFilter, supplierFilter],
  );
  const poColumns = useMemo<TableColumn<PoRow>[]>(() => {
    // A line with goods in and goods still open marks its order part-delivered (`po_open_lines`).
    const partly = new Set(openLines.filter((l) => l.receivedQty > 0 && l.openQty > 0).map((l) => l.poId));
    const money = (key: 'total' | 'net', header: string, of: (po: PoRow) => number | undefined): TableColumn<PoRow> => ({
      key,
      header,
      kind: 'amount',
      // A total that leaves out a line without a price is not the total: it sorts as blank and says so.
      value: (po) => ((po.unpricedLines ?? 0) > 0 ? null : { minor: of(po) ?? po.totalRappen, currency: po.currency }),
      render: (po) => ((po.unpricedLines ?? 0) > 0 ? t('states.priceMissing') : <SignedAmount minor={of(po) ?? po.totalRappen} currency={po.currency} plus={false} spaced />),
    });
    const day = (key: string, header: string, of: (po: PoRow) => string | null | undefined): TableColumn<PoRow> => ({
      key,
      header,
      kind: 'date',
      value: of,
      render: (po) => {
        const d = of(po);
        return d ? formatDate(d) : '';
      },
    });
    const billing = (po: PoRow): string => (po.billingStatus ? t(`po.billing.${po.billingStatus !== 'billed' && po.billInDraft === true ? 'in_draft' : po.billingStatus}`) : '');
    // D236 ek-list-columns (`purchasing.columns`): number, supplier and status always; the rest in the person's order.
    return [
      { key: 'number', name: true, header: t('po.field.number'), render: (po) => <span className="po-code">{po.number}</span> },
      { key: 'supplier', name: true, header: t('po.field.supplier'), value: (po) => contacts.get(po.supplierContactId) ?? t('states.nameMissing') },
      {
        key: 'status',
        header: t('po.field.status'),
        kind: 'status',
        value: (po) => t(`po.status.${po.status}`),
        render: (po) => {
          const tag = <Status kind={STATUS_KIND[po.status] ?? 'neutral'} label={t(`po.status.${po.status}`)} />;
          return po.hold ? (
            <span className="po-status">
              {tag}
              <HoldMark hold={po.hold} />
            </span>
          ) : (
            tag
          );
        },
      },
      ...(embedded
        ? [{ key: 'marks', header: t('po.marks.header'), control: true, render: (po: PoRow) => <ChainMarks marks={chainMarks(po, partly.has(po.id))} /> }]
        : []),
      // The day it is expected on says more than the day it was ordered; what was billed is the third of the marks.
      day('orderDate', t('po.d236.field.orderDate'), (po) => po.orderDate),
      {
        ...day('expectedOn', t('po.field.expectedOn'), (po) => po.expectedOn),
        render: (po) =>
          po.expectedOn ? (
            po.overdue === true ? (
              <span className="po-overdue" title={t('po.facet.overdue')}>
                {formatDate(po.expectedOn)}
              </span>
            ) : (
              formatDate(po.expectedOn)
            )
          ) : (
            ''
          ),
      },
      { key: 'billing', header: t('po.d236.field.billing'), kind: 'category', value: billing },
      money('total', t('po.d236.field.gross'), (po) => po.grossRappen),
      money('net', t('po.d236.field.net'), (po) => po.netRappen),
      { key: 'supplierReference', header: t('po.d236.field.supplierReference'), value: (po) => po.supplierReference },
      day('confirmedOn', t('po.d.column.confirmedOn'), (po) => po.confirmedOn),
      day('mailedAt', t('po.d.column.mailedAt'), (po) => (po.mailedAt ? bookDayOf(po.mailedAt) : null)),
    ];
  }, [t, contacts, openLines, embedded]);
  const orders = useTableList<PoRow>({
    id: 'purchase-orders',
    name: t('po.tab.orders'),
    columns: poColumns,
    rows: pos,
    rowKey: (po) => po.id,
    loads: 'all',
    keep: keepOrder,
    choice: { pref: 'purchasing.columns', of: PO_LIST_COLUMNS },
    // Beside an open order the list is the narrow one: it has no columns to choose.
    configurable: tab === 'orders' && !split,
  });
  const openColumns = useMemo<TableColumn<OpenLine>[]>(
    () => [
      { key: 'number', name: true, header: t('po.field.number'), value: (l) => l.poNumber },
      { key: 'item', name: true, header: t('po.field.item'), value: (l) => l.itemName ?? l.description ?? (l.itemId === null ? '' : (items.find((i) => i.id === l.itemId)?.name ?? t('states.nameMissing'))) },
      { key: 'ordered', header: t('po.field.ordered'), kind: 'number', value: (l) => l.qty },
      { key: 'received', header: t('po.field.received'), kind: 'number', value: (l) => l.receivedQty },
      { key: 'open', header: t('po.field.open'), kind: 'number', value: (l) => l.openQty },
    ],
    [t, items],
  );
  const keepOpen = useCallback((l: OpenLine) => needle === '' || l.poNumber.toLocaleLowerCase().includes(needle) || (l.itemName ?? l.description ?? '').toLocaleLowerCase().includes(needle), [needle]);
  const openList = useTableList<OpenLine>({ id: 'purchase-open-lines', name: t('po.tab.open'), columns: openColumns, rows: openLines, rowKey: (l) => l.lineId, loads: 'all', keep: keepOpen, configurable: tab === 'open' });
  // Ticks act on the ticked orders the search and the filters leave.
  const pick = useTablePick(orders, { label: (po) => t('po.d.bulk.select', { row: po.number }), allLabel: t('po.d.bulk.selectAll'), ticked: selected, onTicked: setSelected });

  // The marks are pictures: their head is named for a screen reader and not drawn.
  const ordersShown = embedded ? { ...orders, columns: orders.columns.map((c) => (c.key === 'marks' ? { ...c, headerHidden: true } : c)) } : orders;

  if (workspaceId === null) return <NoWorkspaceState />;
  if (denied) return <PermissionDenied body={t('po.error.permissionDenied.read')} />;

  const statusLabel = (s: string) => t(`po.status.${s}`);
  const activeLocations = locations.filter((l) => !l.archived);
  const itemName = (id: string | null) => (id === null ? '' : items.find((i) => i.id === id)?.name ?? t('states.nameMissing'));
  const itemUnit = (id: string | null) => unitWord(t, items.find((i) => i.id === id)?.unit);

  /** Status as the one Status word, assembled once for the list and the drawer. */
  const statusTag = (s: string): ReactNode => <Status kind={STATUS_KIND[s] ?? 'neutral'} label={statusLabel(s)} />;

  const drawerOpen = draft !== null || (openId !== null && (!embedded || full));
  const projectName = (id: string) => projects.find((p) => p.id === id)?.name ?? t('states.nameMissing');
  const partReceived = new Set(openLines.filter((l) => l.receivedQty > 0 && l.openQty > 0).map((l) => l.poId));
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
        // Status and supplier stand at their heads. Without heads (switched off, or the narrow list beside an order) they stay
        // here, and so does one that is set: a filter nobody sees would hide orders.
        ...[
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
        ].filter((f) => f.value !== null || split || !orders.view.enabled),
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
      {/* The narrow list has no heads: their filters are set and taken away from this icon. */}
      {split ? <NarrowHeads view={orders.view} /> : null}
    </FilterBar>
  );
  const searchOnly = (
    <FilterBar searchValue={search} onSearchChange={setSearch} searchLabel={t('po.search')} searchPlaceholder={t('po.search')} />
  );

  const sendOrder = (poId: string, anyway?: SendAnyway) => void write('po_send', { poId, ...anyway, actor: 'Studio', idempotencyKey: newKey() });
  const stopOf = (poId: string): StopState => minimumStopOf(minimumMode, draftAdvice, poId, writeError);
  /** An order that went out below the minimum says so, with who and when. */
  const belowFacts = (po: PoRow): [string, ReactNode][] => {
    const s = po.sentBelowMinimum;
    if (!s) return [];
    const who = members.find((m) => m.id === s.by)?.name;
    return [
      [t('po.minimum.sentBelow'), [who, formatDate(bookDayOf(s.at))].filter(Boolean).join(', ')],
      ...(s.reason === null ? [] : ([[t('po.d236.field.reason'), s.reason]] as [string, ReactNode][])),
    ];
  };
  const editDraft = (d: PoDetail) => {
    setWriteError(null);
    setFormError(null);
    setOtherDraft(draftOf(d));
  };

  /** «Abruf erstellen»: the chosen lines become a draft that draws on the agreement. What the save refuses is put right in the form. */
  const createCallOff = async (agreement: PoDetail, picks: readonly CallOffPick[]): Promise<void> => {
    const next = callOffDraft(agreement, picks, poSettings.linePlaces);
    const built = upsertBodyOf(next, dayFollows);
    if ('bad' in built) return;
    const body = await write('po_upsert', { ...built.body, actor: 'Studio', idempotencyKey: callOffKept.key() });
    if (body === null && callOffKept.entry.state !== 'typing') {
      // It may stand in the books: the head says so, and the list shows it if it does. The agreement is not read again
      // under the person's hands: a line that this very draft used up would lose its field, and the same press its lines.
      void load();
      return;
    }
    const poId = (body as { poId?: unknown } | null)?.poId;
    setCallingFrom(null);
    if (typeof poId === 'string') {
      setSaved({ poId, warnings: parseFillWarnings(body) });
      setOpenId(poId);
    } else {
      setFormError(null);
      setCallOffForm({ draft: next, touched: false });
      // Another order was opened meanwhile: it stays.
      if (wanted.current === agreement.po.id) setFormOf(agreement.po.id);
    }
  };

  /** The form way of a call-off: every open line with all that is left of it. */
  const callOffInForm = (d: PoDetail) => {
    setWriteError(null);
    setFormError(null);
    setFormOf(d.po.id);
    // As it was left; lines nobody changed and nobody sent are proposed anew from what is left now.
    if (callOffForm !== null && (callOffTouched || callOffKept.entry.state !== 'typing')) return foundAgain();
    // An item line draws on its own agreement line (two of them may name one item); a free-text agreement line is typed again.
    const next = callOffDraft(d, (d.blanket?.lines ?? []).filter(callable).map((l) => ({ blanketLineId: l.blanketLineId, qtyMilli: Math.round(l.remainingQty * 1000) })), poSettings.linePlaces);
    setCallOffForm({ draft: next, touched: false });
  };
  const releaseOrder = (poId: string) => void write('po_release', { poId, actor: 'Studio', idempotencyKey: newKey() });

  // The one order read whole (pick A under its row, pick C beside the list). Only the open row's detail is read.
  const panelFor = (po: PoRow) => (
    <>
    <FillWarnings warnings={[...(saved !== null && saved.poId === po.id ? saved.warnings : []), ...agreedPlaceNotices(detail !== null && detail.po.id === po.id ? detail.lines : [])]} />
    <OrderPanel
      detail={detail !== null && detail.po.id === po.id ? detail : null}
      supplierName={contacts.get(po.supplierContactId) ?? t('states.nameMissing')}
      itemName={itemName}
      itemUnit={itemUnit}
      projectName={projectName}
      bills={detail !== null && detail.po.id === po.id ? bills : []}
      canWrite={canWrite}
      statusTag={statusTag(po.status)}
      notice={
        <>
          <HoldNotice hold={po.hold} {...(canWrite ? { onRelease: () => releaseOrder(po.id) } : {})} />
          {detail?.po.id === po.id && <OrderAdviceHead advice={draftAdvice} />}
        </>
      }
      advice={draftAdvice}
      stop={stopOf(po.id)}
      facts={belowFacts(po)}
      onSend={(anyway) => sendOrder(po.id, anyway)}
      onEdit={() => detail !== null && editDraft(detail)}
      onReceipt={() => navigate(`/goods-receipts?receiveFor=${encodeURIComponent(po.id)}`)}
      {...(detail?.po.id === po.id && canWrite && canCallOff(detail, callOffInAgreement) ? { onCallOff: () => {
        if (!callOffInAgreement || callOffTouched) return callOffInForm(detail);
        setCallingFrom(po.id);
        setFull(true);
      } } : {})}
      onOpenAll={() => {
        setCallingFrom(null);
        setOpenId(po.id);
        setFull(true);
      }}
    />
    </>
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
    for (const po of pick.rows) {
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
    setSelected([]);
    await load();
  };

  const startNew = () => {
    setWriteError(null);
    setFormError(null);
    // What was typed under «Weitere Angaben» is in sight when the order comes back.
    setMoreOpen(moreIsTyped(newDraft));
    foundAgain();
    setIsNew(true);
  };

  const ordersEmpty =
    pos.length > 0 || facet !== null || fromDay !== null || toDay !== null || savedViewId !== null ? (
      <EmptyState title={t('po.emptyFiltered')} filtered={{ onClear: clearFilters, clearLabel: t('po.filter.clear') }} />
    ) : (
      <EmptyState title={t('po.empty')} {...(canWrite ? { action: { label: t('po.action.new'), onClick: startNew } } : {})} />
    );

  const gear = embedded ? null : <PageViewMenu keys={tab === 'orders' ? ['purchasing.columns'] : []} allHref="/my-settings?area=purchasing" />;
  const noOpenLines =
    needle !== '' ? (
      <EmptyState title={t('po.emptyOpen')} filtered={{ onClear: () => setSearch(''), clearLabel: t('po.filter.clear') }} />
    ) : (
      <EmptyState title={t('po.emptyOpen')} action={canWrite ? { label: t('po.action.new'), onClick: () => { setTab('orders'); startNew(); } } : undefined} />
    );

  const headerActions =
    tab === 'orders' ? (
      <>
        {gear}
        {canWrite && (
          <button type="button" className="btn btn--primary" onClick={startNew}>
            {t('po.action.new')}
          </button>
        )}
      </>
    ) : (
      gear ?? undefined
    );
  const bulkOn = poSettings.bulkActions && canWrite;

  return (
    <section className="po" aria-labelledby={embedded ? undefined : 'po-title'}>
      {embedded ? (
        <div className="einkauf-tool">{headerActions}</div>
      ) : (
        <SurfaceHeader title={t('po.title')} titleId="po-title" help={<SurfaceHelp surface="Purchasing" />} actions={headerActions} {...(tab === 'orders' && !loading ? orders.count : {})} />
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
        {bulkOn && pick.rows.length > 0 && (
          <div className="po-bulk" role="toolbar" aria-label={t('po.d.bulk.label')}>
            <span className="t-num">{t('po.d.bulk.count', { n: String(pick.rows.length) })}</span>
            {PO_BULK_ACTIONS.map((a) => (
              <button key={a} type="button" className={a === 'cancel' ? 'btn btn--danger btn--sm' : 'btn btn--secondary btn--sm'} disabled={bulkRunning} onClick={() => void runBulk(a)}>
                {t(`po.d.bulk.${a}`)}
              </button>
            ))}
            <IconButton icon="close" small name={t('po.d.bulk.clear')} context={t('po.d.bulk.label')} onClick={pick.clear} />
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
        {split && !loading && orders.rows.length > 0 ? (
          <div className="po-split">
            <ul className="po-split__list" aria-label={t('po.list.caption')}>
              {orders.rows.map((po) => (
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
                    <span className="po-split__name">{contacts.get(po.supplierContactId) ?? t('states.nameMissing')}</span>
                    <span className="po-split__amount t-num">{orderMoney(t, po, po.netRappen)}</span>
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
              {openId !== null && orders.rows.some((po) => po.id === openId) ? (
                <>
                  <h3 className="po-split__title">{orders.rows.find((po) => po.id === openId)?.number}</h3>
                  {panelFor(orders.rows.find((po) => po.id === openId) as PoRow)}
                </>
              ) : (
                <div className="po-figs">
                  <div className="po-fig">
                    <span className="po-fig__k">{t('po.panel.openOrders')}</span>
                    <span className="po-fig__v t-num">{orders.rows.filter((po) => po.status === 'draft' || po.status === 'sent').length}</span>
                  </div>
                  <div className="po-fig">
                    <span className="po-fig__k">{t('po.panel.toReceive')}</span>
                    <span className="po-fig__v t-num">{orders.rows.filter((po) => po.status === 'sent' && po.kind !== 'blanket').length}</span>
                  </div>
                  <div className="po-fig">
                    <span className="po-fig__k">{t('po.facet.overdue')}</span>
                    <span className="po-fig__v t-num">{orders.rows.filter((po) => po.overdue === true).length}</span>
                  </div>
                </div>
              )}
            </div>
          </div>
        ) : (
          <DataTable
            list={ordersShown}
            {...(bulkOn ? { pick } : {})}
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
            noMatch={orders.view.activeCount === 0 ? ordersEmpty : undefined}
          />
        )}
        </>
      ) : tab === 'open' ? (
        <>
        {searchOnly}
        <DataTable
          list={openList}
          caption={t('po.open.caption')}
          loading={loading}
          emptyState={noOpenLines}
          noMatch={openList.view.activeCount === 0 ? noOpenLines : undefined}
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
          {...(isNew ? { kept } : isCallOff ? { kept: { ...callOffKept, held: callOffTouched || callOffKept.doubt !== null, discard: () => { callOffKept.discard(); closeDraft(); } } } : {})}
          workspaceId={workspaceId}
          draft={draft}
          setDraft={setDraft}
          t={t}
          supplierOptions={supplierOptions}
          contactRows={contactRows}
          items={items}
          codes={codes}
          locations={activeLocations}
          linePlaceChoices={locations}
          projects={projects}
          members={members}
          lineDates={poSettings.lineDates}
          linePlaces={poSettings.linePlaces}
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
          onClose={closeDraft}
          onDiscard={() => {
            if (isNew) kept.discard();
            // Only the lines go: a save that is out keeps its key and its question (T-1 of critic 8).
            if (isCallOff) setCallOffForm(null);
            closeDraft();
          }}
          onSave={() => void save()}
        />
      )}

      {openId !== null && (!embedded || full) && draft === null && detail !== null && detail.po.id === openId && (
        <PoDetailDrawer
          detail={detail}
          advice={draftAdvice}
          t={t}
          locale={locale}
          workspaceId={workspaceId}
          canWrite={canWrite}
          askReason={askReason}
          itemName={itemName}
          itemUnit={itemUnit}
          supplierName={contacts.get(detail.po.supplierContactId) ?? t('states.nameMissing')}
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
          warnings={saved !== null && saved.poId === detail.po.id ? saved.warnings : []}
          errorMessage={errorMessage}
          onClose={() => {
            setSaved(null);
            setCallingFrom(null);
            if (embedded) setFull(false);
            else setOpenId(null);
          }}
          onEdit={() => editDraft(detail)}
          stop={stopOf(detail.po.id)}
          belowFacts={belowFacts(detail.po)}
          onSend={(anyway) => sendOrder(detail.po.id, anyway)}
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
          onHold={(reason) => void write('po_hold', { poId: detail.po.id, reason, actor: 'Studio', idempotencyKey: newKey() })}
          onRelease={() => releaseOrder(detail.po.id)}
          onReopen={(reason) => void write('po_reopen', { poId: detail.po.id, reason, actor: 'Studio', idempotencyKey: newKey() })}
          onDelete={() => void write('po_delete', { poId: detail.po.id, actor: 'Studio', idempotencyKey: newKey() }, () => setOpenId(null))}
          onBillDrafted={() => void Promise.all([load(), loadDetail(detail.po.id)])}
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
          callOffKept={callOffKept}
          callOffFormKept={callOffTouched}
          typedCallOff={typedCallOff}
          onTypeCallOff={setTypedCallOff}
          agreementNumber={detail.po.blanketNumber ?? null}
          onAgreement={() => setOpenId(detail.po.blanketId ?? null)}
          onCreateCallOff={(picks) => createCallOff(detail, picks)}
          startCallOff={callingFrom === detail.po.id}
          onCallOffForm={() => callOffInForm(detail)}
        />
      )}
    </section>
  );
}

interface FormProps {
  kept?: KeptForm;
  workspaceId: string;
  draft: OrderDraft;
  setDraft: (fn: (cur: OrderDraft) => OrderDraft) => void;
  t: ReturnType<typeof useT>;
  supplierOptions: { value: string; label: string }[];
  contactRows: ContactOpt[];
  items: ItemOpt[];
  codes: VatCode[];
  locations: LocationOpt[];
  linePlaceChoices: LocationOpt[];
  projects: ProjectOpt[];
  members: MemberOpt[];
  lineDates: boolean;
  linePlaces: boolean;
  blankets: boolean;
  purchaseUnits: boolean;
  supplierFirst: boolean;
  prices: PriceRow[];
  priceUnitsOn: boolean;
  shipMethods: string[];
  moreOpen: boolean;
  setMoreOpen: (v: boolean) => void;
  suggest: (ask: Record<string, unknown>, index: number, fillTax: boolean) => Promise<void>;
  formError: string | null;
  writeError: Err | null;
  errorMessage: (error: Err) => string;
  onClose: () => void;
  /** «Verwerfen»: a new order half typed goes with it; closing keeps it. */
  onDiscard: () => void;
  onSave: () => void;
}

/** One form for a new order and a draft's edit (ek-po-currency, ek-po-dates, ek-po-note, ek-line-free, ek-line-vat). */
function PoForm(props: FormProps) {
  const { draft, setDraft, t, codes } = props;
  const keepPrice = useSetting('purchasing.typed_price_on_change') === 'keep';
  const holds = (field: string, now: boolean): boolean => draft.poId === null && (props.kept?.stands(field, now) ?? now);
  const set = (patch: Partial<OrderDraft>) =>
    setDraft((cur) => {
      // A price typed in francs, or before another supplier was picked, is nobody's word about the new one.
      const moved = (key: 'currency' | 'supplierId'): boolean => patch[key] !== undefined && cur[key] !== '' && patch[key] !== cur[key];
      const lines = patch.lines ?? cur.lines;
      // What stood in the field before an earlier price was taken was about the old one too: it does not come back.
      return { ...cur, ...patch, lines: moved('supplierId') ? lines.map((l) => ({ ...priceMoves(l, keepPrice), taken: undefined })) : moved('currency') ? lines.map((l) => ({ ...l, priceTyped: false, taken: undefined })) : lines };
    });
  const setLine = (index: number, patch: Partial<LineDraft>) =>
    setDraft((cur) => {
      const next = cur.lines.slice();
      const line = next[index];
      if (line === undefined) return cur;
      next[index] = { ...line, ...patch };
      return { ...cur, lines: next };
    });
  // The proposal follows what the engine prices by: the currency, the quantity (a price from 10 on) and the unit.
  const { suggest } = props;
  const askedFor = useRef<string[]>([]);
  const askNow = (ask: Record<string, unknown>, index: number) => {
    askedFor.current[index] = JSON.stringify(ask);
    void suggest(ask, index, true);
  };
  const asSent = props.kept !== undefined && props.kept.entry.state !== 'typing';
  useEffect(() => {
    // A save that is out, or may stand in the books, stands as it was sent: nothing is proposed into it. Refused, every line is asked anew.
    if (asSent) {
      askedFor.current = [];
      return;
    }
    draft.lines.forEach((l, i) => {
      if (l.itemId === '' || l.price.trim() !== '') {
        askedFor.current[i] = '';
        return;
      }
      const ask = askOf(draft, l);
      if (askedFor.current[i] === JSON.stringify(ask)) return;
      askedFor.current[i] = JSON.stringify(ask);
      void suggest(ask, i, false);
    });
  }, [draft, suggest, asSent]);
  const codeOptions = [{ value: '', label: t('po.d236.field.taxCodePick') }, { value: 'none', label: t('po.d236.field.noVat') }, ...codes.map((c) => ({ value: c.code, label: `${c.code} ${c.label}` }))];
  const title = draft.poId === null ? t('po.action.new') : t('po.d236.action.edit');
  const asked = adviceInputOf(draft);
  const advice = useOrderAdvice(props.workspaceId, asked, { waitMs: 400 });
  const lastPrices = Number(useSetting('purchasing.last_prices_shown')) > 0;
  const takePrices = usePref<string>('purchasing.last_price_take')[0] === 'row';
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
      kept={props.kept}
      closeLabel={t('po.action.back')}
      footer={
        <>
          <button type="button" className="btn btn--secondary" onClick={props.onDiscard}>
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
                const currency = c?.defaultCurrency ? c.defaultCurrency : draft.currency;
                set({ supplierId: value, currency });
                draft.lines.forEach((l, i) => {
                  if (l.itemId !== '' || l.description !== '') askNow(askOf({ ...draft, supplierId: value, currency }, draft.supplierId !== '' && draft.supplierId !== value ? priceMoves(l, keepPrice) : l), i);
                });
              }}
              options={[{ value: '', label: t('po.field.supplierPick') }, ...props.supplierOptions]}
              ariaLabel={t('po.field.supplier')}
            />
          </Field>
        )}
        {draft.poId === null && draft.blanketId === null && (props.blankets || draft.kind === 'blanket') && (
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
        <OrderAdviceHead advice={advice} />
        <fieldset className="po-lines">
          <legend>{t('po.field.lines')}</legend>
          {draft.lines.map((line, index) => (
            <div key={index} className="po-line-row">
              <Field label={t('po.field.item')} size="full">
                <Select
                  ariaLabel={t('po.field.item')}
                  value={line.itemId}
                  onChange={(value) => {
                    // Price and unit go together, or stay together: an item picked for a line that had none keeps both, another item with `keep`.
                    const both = line.price.trim() !== '' && (line.itemId === '' || keepPrice);
                    const price = both ? line.price : '';
                    const patch = {
                      itemId: value, price, taken: undefined, priceTyped: line.priceTyped && line.itemId === '', blanketLineId: '', taxCode: '', priceUnit: price === '' ? '1' : line.priceUnit, statedPer: price === '' ? null : line.statedPer,
                      suggestedMicro: null, suggestedMissing: null, warnings: [], suggestedUnit: null, suggestedFactor: null, unitSettled: both && line.unitSettled === true, purchaseUnit: both ? line.purchaseUnit : '', purchaseFactor: both ? line.purchaseFactor : '',
                      ...(line.agreedPlace !== undefined && line.locationId === line.agreedPlace ? { locationId: '' } : {}), agreedPlace: undefined,
                    };
                    setLine(index, patch);
                    askNow(askOf(draft, { ...line, ...patch }), index);
                  }}
                  options={[{ value: '', label: t('po.d236.field.freeText') }, ...itemOptions]}
                />
              </Field>
              <Field label={t('po.d236.field.text')} size="full">
                <input
                  className="field"
                  type="text"
                  aria-label={t('po.d236.field.text')}
                  placeholder={line.itemId === '' ? t('po.d236.field.text') : (props.items.find((i) => i.id === line.itemId)?.name ?? '')}
                  value={line.description}
                  onChange={(e) => setLine(index, { description: e.target.value })}
                />
              </Field>
              <Field label={t('po.field.qty')} size="code">
                <input
                  className="field t-num po-num"
                  type="text"
                  inputMode="decimal"
                  aria-label={t('po.field.qty')}
                  value={line.qty}
                  onChange={(e) => setLine(index, { qty: e.target.value })}
                />
              </Field>
              {/* The two small acts stay beside the price they change, also where the row wraps. */}
              <div className="po-price">
                <Field label={t('po.d236.field.priceIn', { currency: draft.currency })} size="amount" hint={line.price.trim() === '' && line.suggestedMicro !== null && line.suggestedSource !== null && line.suggestedSource !== 'unknown' ? t(`po.priceSource.${line.suggestedSource}`, { currency: line.suggestedCurrency ?? '' }) : undefined}>
                  <input
                    className="field t-num po-num"
                    type="text"
                    inputMode="decimal"
                    aria-label={t('po.field.price')}
                    placeholder={line.suggestedMissing !== null ? t('states.priceMissing') : line.suggestedMicro !== null ? formatUnitPriceMicro(line.suggestedMicro) : t('po.field.price')}
                    value={line.price}
                    onChange={(e) => setLine(index, { price: e.target.value, priceTyped: true, taken: undefined })}
                  />
                </Field>
                <span className="po-price__acts">
                  {lastPrices && line.itemId !== '' && (
                    <LastPrices
                      workspaceId={props.workspaceId}
                      itemId={line.itemId}
                      supplierId={draft.supplierId}
                      unit={unitOfLine(line)}
                      mainUnit={unitWord(t, props.items.find((i) => i.id === line.itemId)?.unit)}
                      currency={draft.currency}
                      // A price of an earlier order is nobody's new word, so it teaches no price list. The field holds it per the line's price unit.
                      {...(takePrices ? { onTake: (micro: number) => {
                        const price = formatUnitPriceMicro(micro * Number(line.priceUnit));
                        setLine(index, { price, priceTyped: false, taken: { price, per: priceIsPer(line), was: { price: line.price, priceTyped: line.priceTyped } } });
                      } } : {})}
                    />
                  )}
                  {line.taken !== undefined && line.taken.price === line.price && line.taken.per === priceIsPer(line) && (
                    <IconButton icon="undo" small name={t('po.lastPrices.takeBack')} context={t('po.field.price')} onClick={() => setLine(index, { ...line.taken?.was, taken: undefined })} />
                  )}
                </span>
              </div>
              {/* What was typed into a new order's line shows, also when its setting is off: a price per hundred is another amount. */}
              {(props.priceUnitsOn || line.priceUnit !== '1' || holds(`priceUnit ${index}`, line.priceUnit !== '1')) && (
                <Field label={t('po.d236.field.priceUnit')} size="code">
                  <Select
                    ariaLabel={t('po.d236.field.priceUnit')}
                    value={line.priceUnit}
                    onChange={(value) => setLine(index, { priceUnit: value, statedPer: value })}
                    options={['1', '10', '100', '1000'].map((u) => ({ value: u, label: t('po.d236.field.perUnits', { n: u }) }))}
                  />
                </Field>
              )}
              <Field label={t('po.d236.field.taxCode')} size="short">
                <Select ariaLabel={t('po.d236.field.taxCode')} value={line.taxCode} onChange={(value) => setLine(index, { taxCode: value })} options={codeOptions} />
              </Field>
              {(props.projects.length > 0 || (draft.poId === null && line.projectId !== '')) && (
                <Field label={t('po.w3.field.lineProject')} size="short">
                  <Select
                    ariaLabel={t('po.w3.field.lineProject')}
                    value={line.projectId}
                    onChange={(value) => setLine(index, { projectId: value })}
                    options={[{ value: '', label: t('po.w3.field.projectOfOrder') }, ...projectOptions]}
                  />
                </Field>
              )}
              {(props.lineDates || holds(`expectedOn ${index}`, line.expectedOn !== null)) && (
                <Field label={t('po.w3.field.lineDate')} size="date">
                  <DateField value={line.expectedOn} onChange={(v) => setLine(index, { expectedOn: v })} ariaLabel={t('po.w3.field.lineDate')} />
                </Field>
              )}
              {draft.kind !== 'blanket' && draft.deliverToKind !== 'customer' && (props.linePlaces || line.locationId !== '') && (
                <Field label={t('po.w3.field.linePlace')} size="short">
                  <Select
                    ariaLabel={t('po.w3.field.linePlace')}
                    value={line.locationId}
                    onChange={(value) => setLine(index, { locationId: value })}
                    options={[{ value: '', label: t('po.w3.field.placeOfOrder') }, ...placeOptions(props.linePlaceChoices, line.locationId)]}
                  />
                </Field>
              )}
              {(props.purchaseUnits || holds(`unit ${index}`, line.purchaseUnit !== '' || line.purchaseFactor !== '')) && (
                <>
                  <Field label={t('po.w3.field.purchaseUnit')} size="short">
                    <input className="field po-unit" type="text" aria-label={t('po.w3.field.purchaseUnit')} value={line.purchaseUnit} onChange={(e) => setLine(index, { purchaseUnit: e.target.value })} />
                  </Field>
                  <Field label={t('po.w3.field.purchaseFactor')} size="code">
                    <input className="field t-num po-num" type="text" inputMode="numeric" aria-label={t('po.w3.field.purchaseFactor')} value={line.purchaseFactor} onChange={(e) => setLine(index, { purchaseFactor: e.target.value })} />
                  </Field>
                </>
              )}
              {line.price.trim() === '' && line.suggestedMissing !== null && line.suggestedMissing !== 'unknown' && (
                <span className="po-line-row__why">
                  <Status kind="warn" label={props.errorMessage({ ok: false, error: line.suggestedMissing })} />
                  {line.suggestedMissing === 'needs_fx_rate' && (
                    <Link className="btn btn--ghost btn--sm" to="/fx">
                      {t('po.action.toRates')}
                      <ChevronRightGlyph size={14} aria-hidden="true" />
                    </Link>
                  )}
                </span>
              )}
              {draft.lines.length > 1 && (
                <IconButton
                  icon="remove"
                  small
                  name={t('po.action.removeLine')}
                  context={t('po.action.addLine')}
                  onClick={() => setDraft((cur) => ({ ...cur, lines: cur.lines.filter((_, i) => i !== index) }))}
                />
              )}
              <NextStep
                step={stepOfLine(advice, asked, index)}
                currency={draft.currency}
                unit={line.itemId === '' ? '' : unitWord(t, props.items.find((i) => i.id === line.itemId)?.unit)}
                // The price goes with the quantity: left empty, the save takes the supplier's price at the step.
                onTake={(step) => setLine(index, { qty: formatQtyMilli(step.stepQtyMilli), price: '', priceTyped: false, priceUnit: '1', purchaseUnit: step.purchaseUnit ?? '', purchaseFactor: String(step.purchaseFactor), suggestedMicro: step.stepUnitPriceMicro })}
              />
              {(line.warnings ?? []).length > 0 && <FillWarnings warnings={(line.warnings ?? []).map((w) => ({ ...w, position: index + 1 }))} />}
              <FillWarnings warnings={agreedPlaceNotices([adviceOfLine(advice, asked, index) ?? {}]).map((w) => ({ ...w, position: index + 1 }))} />
            </div>
          ))}
          <button type="button" className="btn btn--secondary btn--sm" onClick={() => setDraft((cur) => ({ ...cur, lines: [...cur.lines, { ...EMPTY_LINE }] }))}>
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
              {(props.members.length > 0 || (draft.poId === null && draft.ownerId !== '')) && (
                <Field label={t('po.w3.field.buyer')} size="name">
                  <Select
                    value={draft.ownerId}
                    onChange={(value) => set({ ownerId: value })}
                    options={[{ value: '', label: t('po.w3.field.pick') }, ...props.members.map((m) => ({ value: m.id, label: m.name }))]}
                    ariaLabel={t('po.w3.field.buyer')}
                  />
                </Field>
              )}
              {(props.projects.length > 0 || (draft.poId === null && draft.projectId !== '')) && (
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
              <Field label={t('po.d236.field.paymentTerms')} size="name">
                <TermsField ariaLabel={t('po.d236.field.paymentTerms')} days={draft.paymentTermsDays} rule={paymentTermsRuleOf(draft.paymentTermsRule)} onChange={(paymentTermsDays, paymentTermsRule) => set({ paymentTermsDays, paymentTermsRule })} />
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
  /** D352: what the draft says before it is sent. */
  advice: Advice | null;
  detail: PoDetail;
  t: ReturnType<typeof useT>;
  locale: string;
  workspaceId: string;
  canWrite: boolean;
  askReason: boolean;
  itemName: (id: string | null) => string;
  /** The item's main unit, for a line without a purchase unit. */
  itemUnit: (id: string | null) => string;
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
  warnings: FillWarning[];
  errorMessage: (error: Err) => string;
  onClose: () => void;
  onEdit: () => void;
  /** The supplier's minimum stops this draft: the act says so beforehand. */
  stop: StopState;
  belowFacts: readonly [string, ReactNode][];
  onSend: (anyway?: SendAnyway) => void;
  onCloseShort: () => void;
  onCancel: (reason: string | undefined) => void;
  onAmend: () => void;
  onDuplicate: () => void;
  onConfirm: (input: { supplierReference?: string; confirmedDeliveryOn?: string }) => void;
  onReceipt: () => void;
  onSubmitApproval: () => void;
  onDecide: (decision: 'approve' | 'reject', reason: string | undefined) => void;
  onReopen: (reason: string) => void;
  onHold: (reason: string) => void;
  onRelease: () => void;
  onDelete: () => void;
  onBillDrafted: () => void;
  /** The number of the agreement a call-off draws on, while the list knows it. */
  agreementNumber: string | null;
  onAgreement: () => void;
  onCreateCallOff: (picks: CallOffPick[]) => Promise<void>;
  onCallOffForm: () => void;
  /** The call-off being typed: one kept entry per agreement. */
  callOffKept: KeptForm;
  /** Its order form was closed with lines somebody had changed: «Abrufen» leads back to them. */
  callOffFormKept: boolean;
  typedCallOff: Typed;
  onTypeCallOff: (typed: Typed) => void;
  /** Opened by «Abrufen» of the row's panel: the quantity fields are there at once. */
  startCallOff: boolean;
  onPrint: () => void;
  /** D236 ek-send-mail: mail the filed order, amendment or Storno to the supplier (`po_mail`). */
  onMail: () => void;
  canMail: boolean;
}

/** The engine's `reachesThreshold` (src/core/settings/thresholdRule.ts): «ab» by default, «über» under `above`. */
export function reachesPoThreshold(total: number, settings: Pick<PoSettings, 'approvalThreshold' | 'thresholdAbove'>): boolean {
  if (settings.approvalThreshold <= 0) return false;
  return settings.thresholdAbove === true ? total > settings.approvalThreshold : total >= settings.approvalThreshold;
}

function PoDetailDrawer(props: DetailProps) {
  const { detail, t, canWrite, itemName, itemUnit, statusTag, bills } = props;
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
  const [holding, setHolding] = useState(false);
  const held = detail.po.hold ?? null;
  const [rejecting, setRejecting] = useState(false);
  const [rejectReason, setRejectReason] = useState('');
  const approval = detail.po.approvalStatus ?? null;
  const needsApproval =
    status === 'draft' && approval !== 'pending' && approval !== 'approved' && props.poSettings.approvalThreshold > 0 && reachesPoThreshold(detail.po.totalBaseRappen ?? detail.po.totalRappen, props.poSettings);
  // «Abrufen» (`purchasing.call_off_in`): the agreement takes the quantities itself, or the order form opens as before.
  const inAgreement = usePref<string>('purchasing.call_off_in')[0] !== 'form';
  const [callingOff, setCallingOff] = useState(props.startCallOff);
  const agreed: AgreementLine[] = (detail.blanket?.lines ?? []).map((l) => {
    const line = detail.lines.find((x) => x.id === l.blanketLineId);
    return {
      blanketLineId: l.blanketLineId,
      itemId: l.itemId,
      name: l.description ?? line?.itemName ?? itemName(l.itemId),
      // Shown where the call-off takes it along.
      place: props.poSettings.linePlaces ? (line?.locationName ?? null) : null,
      remainingQty: l.remainingQty,
      unitPriceMicro: l.unitPriceMicro ?? null,
      priceUnit: l.priceUnit ?? 1,
      unit: line?.purchaseUnit ? `${line.purchaseUnit} (${line.purchaseFactor ?? 1})` : itemUnit(l.itemId),
    };
  });
  const callOff = callOffEntry(agreed, props.typedCallOff, props.onTypeCallOff);
  const projectName = (id: string | null | undefined) => {
    if (id === null || id === undefined) return '';
    const p = props.projects.find((x) => x.id === id);
    return p === undefined ? t('states.nameMissing') : p.code ? `${p.code} ${p.name}` : p.name;
  };

  const lineColumns: DataTableColumn<PoLine>[] = [
    { key: 'item', name: true, header: t('po.field.item'), render: (l) => (
      <>
        {l.description ?? l.itemName ?? itemName(l.itemId)}
        {l.locationName ? <span className="po-lines__sub">{l.locationName}</span> : null}
        <NextStep step={stepAt(props.advice, detail.lines.indexOf(l))} currency={cur} unit={itemUnit(l.itemId)} />
      </>
    ) },
    // Only when a line has one: an empty column takes the room of the quantity.
    ...(detail.lines.some((l) => (l.supplierSku ?? '') !== '') ? [{ key: 'sku', header: t('po.field.sku'), render: (l: PoLine) => l.supplierSku ?? '' }] : []),
    { key: 'ordered', header: t('po.field.ordered'), numeric: true, render: (l) => `${l.qtyMilli !== undefined ? formatQtyMilli(l.qtyMilli) : l.qty} ${l.purchaseUnit ? `${l.purchaseUnit} (${l.purchaseFactor ?? 1})` : itemUnit(l.itemId)}`.trim() },
    { key: 'price', header: t('po.field.price'), numeric: true, render: (l) => l.unitPriceRappen === null ? t('states.priceMissing') : unitPriceText({ ...l, unitPriceRappen: l.unitPriceRappen }) },
    { key: 'tax', header: t('po.d236.field.taxCode'), render: (l) => vatWord(t, l.taxCode) },
    ...(detail.lines.some((l) => (l.projectId ?? null) !== null)
      ? [{ key: 'project', header: t('po.w3.field.project'), render: (l: PoLine) => projectName(l.projectId) }]
      : []),
    ...(detail.lines.some((l) => (l.expectedOn ?? null) !== null)
      ? [{ key: 'lineDate', header: t('po.w3.field.lineDate'), render: (l: PoLine) => (l.expectedOn ? formatDate(l.expectedOn) : '') }]
      : []),
    { key: 'amount', header: t('po.d236.field.amount'), numeric: true, render: (l) => (l.unitPriceRappen === null ? t('states.priceMissing') : formatMoney(l.lineTotalRappen ?? l.qty * l.unitPriceRappen, cur)) },
    { key: 'received', header: t('po.field.received'), numeric: true, render: (l) => l.receivedQty },
    { key: 'billed', header: t('po.field.billed'), numeric: true, render: (l) => l.billedQty },
    { key: 'open', header: t('po.field.open'), numeric: true, render: (l) => l.openQty },
  ];

  const sendable = canWrite && held === null && status === 'draft' && !needsApproval && approval !== 'pending';
  // K-08/K-32: the drawer foot holds the one primary (Senden, on a draft) at the bottom right, and
  // every rarer verb in one overflow beside it, the destructive Stornieren last and never a red
  // button in the open.
  const more = [
    // «Ergänzen» stands beside the send while the minimum stops it.
    ...(canWrite && status === 'draft' && !(sendable && props.stop !== null && props.stop !== 'unknown') ? [{ key: 'edit', label: t('po.d236.action.edit'), onSelect: props.onEdit }] : []),
    // ek-po-approval: submit a draft that reaches the threshold; an approver decides a pending one.
    ...(canWrite && needsApproval ? [{ key: 'submit', label: t('po.w3.action.submit'), onSelect: props.onSubmitApproval }] : []),
    ...(props.canApprove && status === 'draft' && approval === 'pending'
      ? [
          { key: 'approve', label: t('po.w3.action.approve'), onSelect: () => props.onDecide('approve', undefined) },
          { key: 'reject', label: t('po.w3.action.reject'), onSelect: () => setRejecting(true) },
        ]
      : []),
    // D353 (purchasing.order_hold): stop an order that goes on, with the reason.
    ...(canWrite && props.poSettings.holds === true && held === null && (status === 'draft' || status === 'sent' || status === 'received')
      ? [{ key: 'hold', label: t('po.hold.hold'), onSelect: () => setHolding(true) }]
      : []),
    // ek-po-reopen (purchasing.allow_reopen): a closed order with a late delivery.
    ...(canWrite && status === 'closed' && props.poSettings.allowReopen ? [{ key: 'reopen', label: t('po.w3.action.reopen'), onSelect: () => setReopening(true) }] : []),
    ...(canWrite && (status === 'sent' || status === 'received')
      ? [{ key: 'revise', label: t('po.action.revise'), onSelect: props.onAmend }]
      : []),
    ...(canWrite && status === 'sent' ? [{ key: 'closeShort', label: t('po.action.closeShort'), onSelect: props.onCloseShort }] : []),
    ...(canWrite ? [{ key: 'duplicate', label: t('po.d236.action.duplicate'), onSelect: props.onDuplicate }] : []),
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
  if (props.canMail && held === null && status !== 'draft' && (status !== 'cancelled' || (detail.po.sentFileId ?? null) !== null)) {
    actions.push(<IconButton key="mail" icon="share" name={t('po.d.action.mail')} context={detail.po.number} onClick={props.onMail} />);
  }
  if (more.length > 0) {
    actions.push(<OverflowMenu key="more" label={t('po.action.more', { number: detail.po.number })} items={more} />);
  }
  if (sendable) actions.push(<SendActs key="send" stop={props.stop} onSend={props.onSend} onEdit={props.onEdit} />);
  // ek-blanket-calloff: a sent, open agreement is called off by a new order that draws on its lines.
  if (canWrite && canCallOff(detail, inAgreement)) {
    actions.push(
      <button key="callOff" type="button" className="btn btn--primary" onClick={() => (inAgreement && !props.callOffFormKept ? setCallingOff(true) : props.onCallOffForm())}>
        {t('po.callOff.start')}
      </button>,
    );
  }
  // ek-use-two-receipts (e1): the one receipt UI is the I02 goods receipt; the order opens it preselected. A blanket
  // is never received (ek-blanket), only called off.
  if (canWrite && held?.stopsReceipts !== true && detail.po.kind !== 'blanket' && (status === 'sent' || status === 'received') && detail.lines.some((l) => l.openQty > 0)) {
    actions.push(
      <button key="receipt" type="button" className={status === 'sent' ? 'btn btn--primary' : 'btn btn--secondary'} onClick={props.onReceipt}>
        {t('po.action.receipt')}
      </button>,
    );
  }

  const facts: [string, ReactNode][] = [
    [t('po.field.supplier'), props.supplierName],
    ...(props.agreementNumber !== null
      ? ([[t('po.callOff.from'), <button type="button" className="po-linkish t-num" onClick={props.onAgreement}>{props.agreementNumber}</button>]] as [string, ReactNode][])
      : []),
    [t('po.d236.field.orderDate'), detail.po.orderDate ? formatDate(detail.po.orderDate) : ''],
    [t('po.field.expectedOn'), detail.po.expectedOn ? formatDate(detail.po.expectedOn) : ''],
    ...(detail.po.supplierReference ? ([[t('po.d236.field.supplierReference'), detail.po.supplierReference]] as [string, ReactNode][]) : []),
    ...(detail.po.confirmedDeliveryOn ? ([[t('po.d236.field.confirmedDeliveryOn'), formatDate(detail.po.confirmedDeliveryOn)]] as [string, ReactNode][]) : []),
    ...(detail.po.incoterm ? ([[t('po.d236.field.incoterm'), `${detail.po.incoterm}${detail.po.incotermPlace ? ` ${detail.po.incotermPlace}` : ''}`]] as [string, ReactNode][]) : []),
    ...(detail.po.paymentTermsDays !== null && detail.po.paymentTermsDays !== undefined ? ([[t('po.d236.field.paymentTerms'), detail.po.paymentTermsRule === undefined ? String(detail.po.paymentTermsDays) : termsWords(t, detail.po.paymentTermsDays, paymentTermsRuleOf(detail.po.paymentTermsRule))]] as [string, ReactNode][]) : []),
    ...(detail.po.confirmBy ? ([[t('po.w3.field.confirmBy'), formatDate(detail.po.confirmBy)]] as [string, ReactNode][]) : []),
    ...(detail.po.deliverToKind && detail.po.deliverToKind !== 'own'
      ? ([[t('po.w3.field.deliverToKind'), `${t(`po.w3.deliverTo.${detail.po.deliverToKind}`)}${detail.po.deliverToContactId ? ` ${props.contacts.get(detail.po.deliverToContactId) ?? ''}` : ''}`]] as [string, ReactNode][])
      : []),
    ...(detail.po.ownerId ? ([[t('po.w3.field.buyer'), props.members.find((m) => m.id === detail.po.ownerId)?.name ?? t('states.nameMissing')]] as [string, ReactNode][]) : []),
    ...(detail.po.projectId ? ([[t('po.w3.field.project'), projectName(detail.po.projectId)]] as [string, ReactNode][]) : []),
    ...props.belowFacts,
    ...(detail.po.cancelReason ? ([[t('po.d236.field.reason'), detail.po.cancelReason]] as [string, ReactNode][]) : []),
    ...(detail.po.note ? ([[t('po.d236.field.note'), detail.po.note]] as [string, ReactNode][]) : []),
    [t('po.d236.field.net'), <span className="t-money">{orderMoney(t, detail.po, detail.po.netRappen)}</span>],
    [t('po.d236.field.vat'), <span className="t-money">{orderMoney(t, detail.po, detail.po.vatRappen ?? 0)}</span>],
    [t('po.d236.field.gross'), <span className="t-money">{orderMoney(t, detail.po, detail.po.grossRappen)}</span>],
  ];

  return (
    <DetailDrawer
      open
      onClose={props.onClose}
      title={detail.po.number}
      {...(callingOff || props.callOffKept.doubt !== null || props.callOffKept.undo !== null ? { kept: callingOff ? props.callOffKept : { ...props.callOffKept, mark: {} } } : {})}
      closeLabel={t('po.action.back')}
      headerExtra={
        <span className="po-detail-status">
          {statusTag(status)}
          <HoldMark hold={detail.po.hold} />
          {detail.po.revision > 1 && <span className="po-tag">{t('po.field.revision', { n: detail.po.revision })}</span>}
          {detail.po.overdue === true && <Status kind="warn" label={t('po.facet.overdue')} />}
          {detail.po.kind === 'blanket' && <span className="po-tag">{t('po.w3.kind.blanket')}</span>}
          {detail.po.dropship === true && <span className="po-tag">{t('po.w3.dropship')}</span>}
          {approval !== null && <Status kind={approval === 'approved' ? 'success' : approval === 'rejected' ? 'danger' : 'pending'} label={t(`po.w3.approval.${approval}`)} />}
        </span>
      }
      footer={callingOff ? <CallOffActs entry={callOff} currency={cur} onCreate={props.onCreateCallOff} /> : actions.length > 0 ? <>{actions}</> : undefined}
    >
      {props.writeError !== null && <ErrorBanner message={props.errorMessage(props.writeError)} />}
      <FillWarnings warnings={[...props.warnings, ...agreedPlaceNotices(detail.lines)]} />
      <HoldNotice hold={held} {...(canWrite ? { onRelease: props.onRelease } : {})} />
      {holding && (
        <HoldForm
          onClose={() => setHolding(false)}
          onHold={(reason) => {
            props.onHold(reason);
            setHolding(false);
          }}
        />
      )}
      <OrderAdviceHead advice={props.advice} />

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

      {callingOff ? (
        <>
          <dl className="po-facts">
            <div>
              <dt>{t('po.field.supplier')}</dt>
              <dd>{props.supplierName}</dd>
            </div>
            {(detail.blanket?.validFrom || detail.blanket?.validTo) && (
              <div>
                <dt>{t('po.callOff.term')}</dt>
                <dd className="t-num">{`${detail.blanket.validFrom ? formatDate(detail.blanket.validFrom) : ''} – ${detail.blanket.validTo ? formatDate(detail.blanket.validTo) : ''}`}</dd>
              </div>
            )}
          </dl>
          <CallOffTable entry={callOff} currency={cur} />
        </>
      ) : (
      <>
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
              { key: 'item', name: true, header: t('po.field.item'), render: (l) => l.description ?? itemName(l.itemId) },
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
                  <Link to={billHref(b.billId)}>{b.billNumber ?? t('po.w3.bills.noNumber')}</Link>{' '}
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
      </>
      )}
    </DetailDrawer>
  );
}

export default Purchasing;
