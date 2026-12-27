/** What the engine answers about one document (`get_document`, and every edit of a draft), as the page reads it. */
import type { DocumentDto, HistoryEntry } from '../model';
import type { OfferNeighbour } from './offer';

export type PriceOrigin = 'calculated' | 'typed' | 'source' | string;

export interface PageLine {
  id: string;
  position: number;
  itemId: string | null;
  description: string | null;
  quantityMilli: number;
  unitPriceMinor: number;
  lineTotalMinor: number;
  taxCode: string | null;
  supplyDate: string | null;
  supplyPeriodEnd?: string | null;
  optional?: boolean;
  filledFromItemAt?: string | null;
  unit?: string | null;
  unitNum?: number | null;
  unitDen?: number | null;
  unitLabel?: string | null;
  /** The line waits for its price; `unitPriceMinor` is 0 then and means nothing. */
  priceOpen?: boolean;
  priceOrigin?: PriceOrigin | null;
  source?: { kind: string; id: string | null; number: string | null; openMilli: number | null } | null;
  /** A container on an invoice draft: a deposit, and while they come by themselves whether its number follows the goods or somebody set it. */
  container?: 'follows' | 'hand' | 'deposit';
}

export interface PagePart {
  id: string;
  kind: 'group' | 'text' | 'subtotal' | 'page_break';
  place: 'head' | 'lines' | 'foot';
  afterLineId: string | null;
  seq: number;
  bound: boolean;
  body: string | null;
  label: string | null;
  hidden: boolean;
  lang: string | null;
  sourceKind: string | null;
  sourceId: string | null;
  sourceRef: string | null;
  sourceTextId: string | null;
  sourceVersion: number | null;
  editedAt: string | null;
}

/** A row the person added that the engine has not answered yet, under the page's own name for it. */
export interface Coming {
  id: string;
  line?: PageLine;
  part?: PagePart;
}
/** What a row is until the engine says more; the quantity is the engine's own for one that names none. */
export const NEW_LINE: PageLine = { id: '', position: 0, itemId: null, description: null, quantityMilli: 1000, unitPriceMinor: 0, lineTotalMinor: 0, taxCode: null, supplyDate: null };
export const NEW_PART: PagePart = { id: '', kind: 'text', place: 'lines', afterLineId: null, seq: 0, bound: false, body: null, label: null, hidden: false, lang: null, sourceKind: null, sourceId: null, sourceRef: null, sourceTextId: null, sourceVersion: null, editedAt: null };

export type PageRow = { line: string } | { part: string };

export type PageDocument = DocumentDto & {
  draftVersion?: number | null;
  title?: string | null;
  reference?: string | null;
  intro?: string | null;
  outro?: string | null;
  validUntil?: string | null;
};

/** What may be put right on an issued invoice or credit note (US-A10.34), in the order it is offered. */
export const AFTER_ISSUE_FIELDS = ['reference', 'title', 'notes'] as const;
export type AfterIssueField = (typeof AFTER_ISSUE_FIELDS)[number];

export interface DraftView {
  document: PageDocument;
  lines: PageLine[];
  rows: PageRow[];
  parts: PagePart[];
  history: HistoryEntry[];
  originOrder?: { kind: string; id: string; number: string | null } | null;
  /** The version this offer replaced. */
  replaces?: OfferNeighbour | null;
  /** The words as they were issued, and every change since; absent while nothing was changed. */
  afterIssue?: { issued: Partial<Record<AfterIssueField, string | null>>; changes: { field: AfterIssueField; from: string | null; to: string | null; on: string }[] };
}

/** One named act of `document_edit`; the engine judges every one of them. */
export type EditOp = { op: string } & Record<string, unknown>;

export interface Repriced {
  lineId: string | null;
  position: number;
  beforeMinor?: number | null;
  afterMinor?: number | null;
  [key: string]: unknown;
}

export interface EngineWarning {
  code?: string;
  [key: string]: unknown;
}

/** What an answered act told beside the document. */
export interface Told {
  revisionId: string | null;
  refs: Record<string, string>;
  repriced: Repriced[];
  /** A calculated price that stayed because nothing gives another one now. */
  priceKept: { lineId: string | null; position: number; [key: string]: unknown }[];
  /** A price carried into another unit. */
  priceConverted: { lineId: string | null; position: number; [key: string]: unknown }[];
  warnings: EngineWarning[];
}

type Body = Record<string, unknown>;

/** The view out of an engine answer; rows from an older answer (a fixture without them) are the lines in order. */
export function viewOf(body: Body): DraftView {
  const lines = (body.lines as PageLine[] | undefined) ?? [];
  return {
    document: body.document as PageDocument,
    lines,
    rows: (body.rows as PageRow[] | undefined) ?? lines.map((l) => ({ line: l.id })),
    parts: (body.parts as PagePart[] | undefined) ?? [],
    history: (body.history as HistoryEntry[] | undefined) ?? [],
    ...(body.originOrder !== undefined ? { originOrder: body.originOrder as DraftView['originOrder'] } : {}),
    ...(body.afterIssue !== undefined ? { afterIssue: body.afterIssue as DraftView['afterIssue'] } : {}),
    ...(body.replaces !== undefined ? { replaces: body.replaces as DraftView['replaces'] } : {}),
  };
}

export function toldOf(body: Body): Told {
  return {
    revisionId: (body.revisionId as string | null | undefined) ?? null,
    refs: (body.refs as Record<string, string> | undefined) ?? {},
    repriced: (body.repriced as Repriced[] | undefined) ?? [],
    priceKept: (body.priceKept as Told['priceKept'] | undefined) ?? [],
    priceConverted: (body.priceConverted as Told['priceConverted'] | undefined) ?? [],
    warnings: (body.warnings as EngineWarning[] | undefined) ?? [],
  };
}
