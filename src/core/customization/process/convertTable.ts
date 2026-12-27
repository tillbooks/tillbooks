/**
 * THE ONE CONVERT TABLE (K6, G24 US-G24.23 boundary): which document kind may become which, from which status of the
 * source, and through which verb. Every convert verb reads it; before K6 each held its own copy (A10's `CONVERSIONS`
 * in `document.ts`, D03's literal `'accepted'` in `salesOrderFromQuote`, D03's `draft`/`cancelled` refusals in
 * `salesOrderInvoice`, `createDeliveryNote` and `poDraftFromSalesOrder`, I-family's `approved`/`partially_converted`
 * in `requisitionConvertToPo`).
 *
 * K6 CHANGES NO BEHAVIOUR. Every row below is what the code converted on the commit before K6, read off the verbs,
 * nothing added or removed; every verb keeps its own refusal code (`illegal_transition`, `quote_not_accepted`,
 * `invalid_transition`). A kind of the book (K8) narrows these pairs and never widens them: a pair this table does not
 * hold cannot be switched on by configuration.
 *
 * NOT IN THE TABLE, deliberately: corrections and generation. A credit note from an invoice and a cancel are
 * corrections, which K8 can never switch off (US-G24.20); an invoice generated from time (B02), a retainer (B04) or a
 * recurring schedule (A12) has no source document of a kind. A copy (`duplicate_document`, `sales_order_duplicate`)
 * keeps its kind and is not a conversion.
 *
 * `flow_not_allowed` (US-G24.23 Error) is RESERVED here for K8: a conversion on a pair a kind switched off. With no
 * kinds in the book it is not reachable in K6, and `flowRefusal` always answers null.
 */
import type { Result } from '../../result.js';

/** The kinds a conversion joins, today's base types (K8 adds the book's own kinds beneath them). */
export type ConvertKind = 'quote' | 'order' | 'invoice' | 'sales_order' | 'delivery_note' | 'purchase_order' | 'requisition';

export interface ConvertEdge {
  readonly source: ConvertKind;
  readonly target: ConvertKind;
  /** The statuses of the source the code converts from (today's guard, as a list). */
  readonly from: readonly string[];
  /** The verbs that perform this conversion. */
  readonly verbs: readonly string[];
  /** The legal status the source is marked with on success, when the conversion marks it (A10 and D03 `converted`). */
  readonly marksSource: string | null;
}

/** The D03 sales-order statuses a sales order is invoiced, delivered from, or drop-shipped from: all but draft and cancelled. */
const SO_LIVE = ['confirmed', 'partially_delivered', 'delivered', 'invoiced'] as const;

export const CONVERT_TABLE: readonly ConvertEdge[] = [
  // A10 (`convert_document`) and C02 (`quotes_convert`, a 1:1 pass-through to `convertDocument`).
  { source: 'quote', target: 'order', from: ['accepted'], verbs: ['convert_document', 'quotes_convert'], marksSource: 'converted' },
  { source: 'quote', target: 'invoice', from: ['accepted'], verbs: ['convert_document', 'quotes_convert'], marksSource: 'converted' },
  { source: 'order', target: 'invoice', from: ['confirmed'], verbs: ['convert_document'], marksSource: 'converted' },
  // D03: the order with delivery, born from an accepted quote (the quote is marked `converted` by the same plan).
  { source: 'quote', target: 'sales_order', from: ['accepted'], verbs: ['sales_order_from_quote'], marksSource: 'converted' },
  { source: 'sales_order', target: 'delivery_note', from: ['confirmed', 'partially_delivered'], verbs: ['delivery_note_create'], marksSource: null },
  { source: 'sales_order', target: 'invoice', from: SO_LIVE, verbs: ['sales_order_invoice'], marksSource: null },
  // D02 W3: a drop-ship purchase order drafted from a sales order.
  { source: 'sales_order', target: 'purchase_order', from: SO_LIVE, verbs: ['po_draft_from_sales_order'], marksSource: null },
  // I-family: an approved requisition (whole or in part) becomes purchase-order lines; the requisition walks to
  // `partially_converted` / `converted` through the one status door.
  { source: 'requisition', target: 'purchase_order', from: ['approved', 'partially_converted'], verbs: ['requisition_convert_to_po'], marksSource: null },
];

/** The edge from `source` to `target`, or undefined when the code converts no such pair. */
export function convertEdge(source: string, target: string): ConvertEdge | undefined {
  return CONVERT_TABLE.find((e) => e.source === source && e.target === target);
}

/** The edge `verb` performs from `source` to `target`, or undefined when that verb does not convert that pair. */
export function convertEdgeFor(verb: string, source: string, target: string): ConvertEdge | undefined {
  const edge = convertEdge(source, target);
  return edge !== undefined && edge.verbs.includes(verb) ? edge : undefined;
}

/** May a source of kind `source` in `status` be converted into `target` by the code? */
export function convertsFrom(source: string, target: string, status: string): boolean {
  return convertEdge(source, target)?.from.includes(status) ?? false;
}

/** The kinds `source` may become, in table order. */
export function convertTargetsOf(source: string): ConvertKind[] {
  return CONVERT_TABLE.filter((e) => e.source === source).map((e) => e.target);
}

/** The refusal K8 will answer on a pair a kind switched off (US-G24.23 Error). Reserved: not reachable in K6. */
export const FLOW_NOT_ALLOWED = 'flow_not_allowed';

/**
 * The flow check every convert verb will call once kinds exist (K8). In K6 no book has a kind, so every pair the table
 * holds is open and the answer is always null: today's behaviour.
 */
export function flowRefusal(_edge: ConvertEdge): Result | null {
  return null;
}
