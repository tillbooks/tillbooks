import { bookThisMonth, bookToday } from '../../lib/bookDay';
import { fiscalYearStartFor, yearRange } from '../../../../src/core/reports/statementPeriod.js';
/**
 * A25's client-side read models: `review_checks` for the page Prüfung, and the filing exports.
 *
 * Every engine payload here is parsed defensively (the wire type is the open `Result`, so a field is `unknown` until
 * this file names it). Nothing is recomputed: figures, reasons and the `seen` token are the engine's.
 */

/** One account of a side, as `list_journal` names it: the main account and how many more the side has. */
export interface ReviewSide {
  accountId: string;
  number: string;
  name: string;
  more: number;
}

/** How the page looks for whoever chose nothing of their own (`src/core/review/checks.ts`). */
export interface ReviewView {
  /** `odd`: four groups with their reasons; `list`: one plain list; `one_by_one`: one entry at a time. */
  layout: string;
  afterApprove: string;
  rowActs: string;
  vatColumn: string;
  /** `right`: after the receipt; `front`: before the date. The workspace's alone, nobody's own. */
  reasonPlace: string;
}
export const REVIEW_VIEW: ReviewView = { layout: 'odd', afterApprove: 'stay', rowActs: 'hover', vatColumn: 'hide', reasonPlace: 'right' };

/** What `review_checks` names about an entry, each with its facts (`src/core/review/checks.ts`). */
export type ReviewReason =
  | { check: 'receipt' }
  | { check: 'account'; usualAccount: { id: string; number: string; name: string }; times: number }
  | { check: 'tax'; usualTaxCode: string | null; usualRateBp: number | null; times: number }
  | { check: 'foreign_supplier'; country: string }
  | { check: 'no_code' }
  | { check: 'round'; amountMinor: number }
  | { check: 'duplicate'; twin: { entryId: string; number: string | null; date: string } };
export type ReviewCheck = ReviewReason['check'];
export const REVIEW_CHECKS: readonly ReviewCheck[] = ['receipt', 'account', 'tax', 'foreign_supplier', 'no_code', 'round', 'duplicate'];

export interface ReviewNote {
  text: string;
  by: string | null;
  at: string;
  source: string;
}

/** What the books still ask of an entry that lacks a MWST code (`src/core/review/checks.ts`). */
export interface CodeQuestion {
  income: boolean;
  payee: string | null;
  /** `always`: the answer can hold for everything the bank paid to this payee on this account. */
  costs: { accountId: string; number: string; name: string; always: boolean }[];
}

/** One standing answer «Keine MWST» and what it holds for in the period on screen. */
export interface Answered {
  statementId: string;
  scope: 'entry' | 'supplier';
  entryId: string;
  supplier: string | null;
  /** There is a name, but this seat may not read the bank. */
  supplierHidden: boolean;
  account: { number: string; name: string } | null;
  entryIds: string[];
  totalMinor: number;
  by: string | null;
  at: string;
}

/** A row of the page: one posted entry with what a reviewer sees before opening it. */
export interface ReviewEntry {
  entryId: string;
  number: string | null;
  date: string;
  ref: string | null;
  description: string | null;
  /** It takes another entry back. */
  reversal: boolean;
  debit: ReviewSide | null;
  credit: ReviewSide | null;
  taxCodes: { code: string; kind: string | null; rateBp: number }[];
  /** The Soll total in the book's own currency. */
  totalMinor: number;
  receipt: { count: number; needed: boolean; fileIds: string[] };
  supplier: string | null;
  status: 'open' | 'flagged' | 'approved';
  note: ReviewNote | null;
  reasons: ReviewReason[];
  codeQuestion: CodeQuestion | null;
  /** The engine's token of what was seen; approving hands it back. */
  seen: string;
}

export interface ReviewStatus {
  period: string;
  periodStart: string;
  periodEnd: string;
  checks: Record<ReviewCheck, boolean>;
  roundFromMinor: number;
  /** What an admin set for everybody; a person's own choice goes first. */
  view: ReviewView;
  entries: ReviewEntry[];
  /** The standing answers «Keine MWST» for bookings of the period, the newest first. */
  answered: Answered[];
}

export type ReviewGroup = 'odd' | 'flagged' | 'calm' | 'approved';
export const REVIEW_GROUPS: readonly ReviewGroup[] = ['odd', 'flagged', 'calm', 'approved'];

export function groupOf(entry: ReviewEntry): ReviewGroup {
  if (entry.status !== 'open') return entry.status;
  return entry.reasons.length > 0 ? 'odd' : 'calm';
}

const BILL_WORD = /^Kreditorenrechnung(?=\s|$)\s*/;
/** A bill without the supplier's own number carries TILL's id in every text made from it; nobody reads that. */
const BILL_ID = /\s*\bvbill_[\w-]+/g;

/**
 * What an entry is, in a list of its kind: a bill names its supplier, not that it is a bill (the engine writes
 * «Kreditorenrechnung RE-4104»; the account beside it says so already). A reversal has the text of the entry it takes
 * back, so it says that it is one. Null when nothing was written.
 */
export function textOf(entry: Pick<ReviewEntry, 'description' | 'ref' | 'supplier' | 'reversal'>, reversalWord: string): string | null {
  const written = (entry.description?.trim() || entry.ref?.trim() || '').replace(BILL_ID, '');
  let text = written;
  if (entry.supplier !== null && BILL_WORD.test(written)) {
    const rest = written.replace(BILL_WORD, '');
    const named = rest.toLocaleLowerCase('de-CH').includes(entry.supplier.toLocaleLowerCase('de-CH'));
    text = named ? rest : [entry.supplier, rest].filter((part) => part !== '').join(', ');
  }
  if (!entry.reversal || new RegExp(`^${reversalWord}(?![\\p{L}\\d])`, 'u').test(text)) return text === '' ? null : text;
  return text === '' ? reversalWord : `${reversalWord}: ${text}`;
}

/** The entry lacks a receipt it needs, and nobody has settled it yet. */
export const lacksReceipt = (entry: ReviewEntry): boolean => entry.receipt.needed && entry.receipt.count === 0 && entry.status !== 'approved';

/** "8.1 / 2.6 %", nothing for an entry without VAT. */
export function ratesOf(entry: ReviewEntry): string {
  const rates = [...new Set(entry.taxCodes.filter((c) => c.rateBp > 0).map((c) => (c.rateBp / 100).toFixed(1)))];
  return rates.length === 0 ? '' : `${rates.join(' / ')} %`;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function str(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function statusOf(value: unknown): ReviewEntry['status'] {
  return value === 'approved' || value === 'flagged' ? value : 'open';
}

function sideOf(value: unknown): ReviewSide | null {
  const r = asRecord(value);
  if (r === null) return null;
  return { accountId: str(r.accountId) ?? '', number: str(r.number) ?? '', name: str(r.name) ?? '', more: num(r.more) ?? 0 };
}

function reasonOf(value: unknown): ReviewReason | null {
  const r = asRecord(value);
  if (r === null) return null;
  const times = num(r.times) ?? 0;
  if (r.check === 'receipt') return { check: 'receipt' };
  if (r.check === 'foreign_supplier') return { check: 'foreign_supplier', country: str(r.country) ?? '' };
  if (r.check === 'no_code') return { check: 'no_code' };
  if (r.check === 'round') return { check: 'round', amountMinor: num(r.amountMinor) ?? 0 };
  if (r.check === 'tax') return { check: 'tax', usualTaxCode: str(r.usualTaxCode), usualRateBp: num(r.usualRateBp), times };
  if (r.check === 'account') {
    const a = asRecord(r.usualAccount);
    return a === null ? null : { check: 'account', usualAccount: { id: str(a.id) ?? '', number: str(a.number) ?? '', name: str(a.name) ?? '' }, times };
  }
  if (r.check === 'duplicate') {
    const twin = asRecord(r.twin);
    return twin === null ? null : { check: 'duplicate', twin: { entryId: str(twin.entryId) ?? '', number: str(twin.number), date: str(twin.date) ?? '' } };
  }
  return null;
}

function codeQuestionOf(value: unknown): CodeQuestion | null {
  const q = asRecord(value);
  if (q === null) return null;
  const costs = (Array.isArray(q.costs) ? q.costs : []).flatMap((raw: unknown) => {
    const c = asRecord(raw);
    const accountId = str(c?.accountId);
    return c === null || accountId === null ? [] : [{ accountId, number: str(c.number) ?? '', name: str(c.name) ?? '', always: c.always === true }];
  });
  return { income: q.income === true, payee: str(q.payee), costs };
}

function answeredOf(value: unknown): Answered[] {
  return (Array.isArray(value) ? value : []).flatMap((raw: unknown) => {
    const a = asRecord(raw);
    const [statementId, entryId] = [str(a?.statementId), str(a?.entryId)];
    if (a === null || statementId === null || entryId === null) return [];
    const account = asRecord(a.account);
    return [
      {
        statementId,
        entryId,
        scope: a.scope === 'supplier' ? 'supplier' as const : 'entry' as const,
        supplier: str(a.supplier),
        supplierHidden: a.supplierHidden === true,
        account: account === null ? null : { number: str(account.number) ?? '', name: str(account.name) ?? '' },
        entryIds: (Array.isArray(a.entryIds) ? a.entryIds : []).filter((id): id is string => typeof id === 'string'),
        totalMinor: num(a.totalMinor) ?? 0,
        by: str(a.by),
        at: str(a.at) ?? '',
      },
    ];
  });
}

/** Parse `review_checks`. Null when the shape is not what this screen can show. */
export function parseReviewChecks(body: unknown): ReviewStatus | null {
  const record = asRecord(body);
  const period = str(record?.period);
  const periodStart = str(record?.periodStart);
  const periodEnd = str(record?.periodEnd);
  if (record === null || period === null || periodStart === null || periodEnd === null || !Array.isArray(record.entries)) return null;
  const on = asRecord(record.checks);
  const entries: ReviewEntry[] = [];
  for (const raw of record.entries as unknown[]) {
    const e = asRecord(raw);
    const entryId = str(e?.entryId);
    const date = str(e?.date);
    if (e === null || entryId === null || date === null) return null;
    const receipt = asRecord(e.receipt);
    const note = asRecord(e.note);
    const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
    entries.push({
      entryId,
      date,
      number: str(e.number),
      ref: str(e.ref),
      description: str(e.description),
      reversal: e.source === 'reversal',
      debit: sideOf(e.debitAccount),
      credit: sideOf(e.creditAccount),
      taxCodes: list(e.taxCodes).flatMap((c) => {
        const r = asRecord(c);
        return r === null ? [] : [{ code: str(r.code) ?? '', kind: str(r.kind), rateBp: num(r.rateBp) ?? 0 }];
      }),
      totalMinor: num(e.totalMinor) ?? 0,
      receipt: { count: num(receipt?.count) ?? 0, needed: receipt?.needed === true, fileIds: list(receipt?.fileIds).filter((f): f is string => typeof f === 'string') },
      supplier: str(asRecord(e.supplier)?.name),
      status: statusOf(e.status),
      note: note === null ? null : { text: str(note.text) ?? '', by: str(note.by), at: str(note.at) ?? '', source: str(note.source) ?? '' },
      reasons: list(e.reasons).map(reasonOf).filter((r): r is ReviewReason => r !== null),
      codeQuestion: codeQuestionOf(e.codeQuestion),
      seen: str(e.seen) ?? '',
    });
  }
  return {
    period,
    periodStart,
    periodEnd,
    checks: Object.fromEntries(REVIEW_CHECKS.map((c) => [c, on?.[c] !== false])) as Record<ReviewCheck, boolean>,
    roundFromMinor: num(record.roundFromMinor) ?? 100000,
    view: Object.fromEntries(Object.entries(REVIEW_VIEW).map(([k, v]) => [k, str(asRecord(record.view)?.[k]) ?? v])) as unknown as ReviewView,
    entries,
    answered: answeredOf(record.answered),
  };
}

// --- exports ------------------------------------------------------------------------------------

/** One engine artifact (journal / a statement / MWST): base64 bytes under an engine-chosen name. */
export interface ExportArtifact {
  filename: string;
  mediaType: string;
  base64: string;
}

function parseArtifact(value: unknown): ExportArtifact | null {
  const record = asRecord(value);
  if (record === null) return null;
  const filename = str(record.filename);
  const mediaType = str(record.mediaType);
  const base64 = str(record.base64);
  if (filename === null || mediaType === null || base64 === null) return null;
  return { filename, mediaType, base64 };
}

/**
 * The outcome of one export call: the artifacts to save, and whether the period was empty (a NOTICE,
 * not a failure: an empty period exports a header-only file, spec §2).
 */
export interface ExportResult {
  artifacts: ExportArtifact[];
  empty: boolean;
  /**
   * The engine's notice, or null: `empty_period`, `empty_extract` (a filtered journal with no match,
   * D190) or `range_not_whole_months` (statements cut mid-month, D190).
   */
  notice: string | null;
}

/** Parse a single-artifact export (`export_journal`, `export_vat`). Null on a shape miss. */
export function parseSingleArtifact(body: unknown): ExportResult | null {
  const record = asRecord(body);
  if (record === null) return null;
  const artifact = parseArtifact(record.artifact);
  if (artifact === null) return null;
  return { artifacts: [artifact], empty: record.empty === true, notice: str(record.notice) };
}

/** Parse the statements pair (`export_statements`): one artifact per statement. Null on a shape miss. */
export function parseArtifactPair(body: unknown): ExportResult | null {
  const record = asRecord(body);
  if (record === null) return null;
  const list = record.artifacts;
  if (!Array.isArray(list)) return null;
  const artifacts: ExportArtifact[] = [];
  for (const raw of list) {
    const artifact = parseArtifact(raw);
    if (artifact === null) return null;
    artifacts.push(artifact);
  }
  if (artifacts.length === 0) return null;
  return { artifacts, empty: record.empty === true, notice: str(record.notice) };
}

/** Decode the engine's base64 artifact into a Blob the browser saves under the engine's own name. */
export function artifactBlob(artifact: ExportArtifact): Blob {
  const binary = atob(artifact.base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: artifact.mediaType });
}

/** Hand the bytes to the browser under the engine's own filename (the A08/A07 export precedent). */
export function saveArtifact(artifact: ExportArtifact): void {
  const url = URL.createObjectURL(artifactBlob(artifact));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = artifact.filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

// --- the period control -------------------------------------------------------------------------

/** Today's month as `YYYY-MM`, the sensible default a Treuhänder opens the current books on. */
export function currentMonth(now: Date = new Date()): string {
  return bookThisMonth(now); // the book's month (engine-book-day EBD-7)
}

// --- D190: the export range, the MWST period, the journal source filter ------------------------

/** An inclusive ISO date range, `YYYY-MM-DD` both ends. */
export interface DateRange {
  from: string;
  to: string;
}

/** The quick picks that fill the range; `custom` is any other range (no pick shows as chosen). */
export type RangeShape = 'month' | 'quarter' | 'year' | 'custom';

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** A real calendar date `YYYY-MM-DD` (rejects `2026-02-30`). */
export function isIsoDate(value: string): boolean {
  const m = ISO_DATE.exec(value);
  if (m === null) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

function lastDay(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** The months `first..last` (1-based, inclusive) of `year` as a range. */
function monthsRange(year: number, first: number, last: number): DateRange {
  return { from: `${year}-${pad(first)}-01`, to: `${year}-${pad(last)}-${pad(lastDay(year, last))}` };
}

/** The whole month, calendar quarter or business year (`fiscalYearStart`, MM-DD) that contains `anchor` (an ISO date). */
export function rangeOfShape(shape: Exclude<RangeShape, 'custom'>, anchor: string, fiscalYearStart = '01-01'): DateRange {
  const year = Number(anchor.slice(0, 4));
  const month = Number(anchor.slice(5, 7));
  if (shape === 'year') return yearRange(Number(fiscalYearStartFor(anchor, fiscalYearStart).slice(0, 4)), fiscalYearStart);
  if (shape === 'quarter') {
    const first = Math.floor((month - 1) / 3) * 3 + 1;
    return monthsRange(year, first, first + 2);
  }
  return monthsRange(year, month, month);
}

/** Which quick pick a range is exactly, or `custom`. */
export function shapeOfRange(range: DateRange, fiscalYearStart = '01-01'): RangeShape {
  if (!isIsoDate(range.from) || !isIsoDate(range.to)) return 'custom';
  for (const shape of ['month', 'quarter', 'year'] as const) {
    const whole = rangeOfShape(shape, range.from, fiscalYearStart);
    if (whole.from === range.from && whole.to === range.to) return shape;
  }
  return 'custom';
}

/** Today as `YYYY-MM-DD`, on the book's calendar (`time.zone`, not UTC; engine-book-day EBD-7). */
export function isoToday(now: Date = new Date()): string {
  return bookToday(now);
}

/**
 * The range a deep link opens on (F-07 and D190): `?period=YYYY-MM` is that month, `?period=YYYY` the business
 * year that starts in it (the lock's own label); anything else (or nothing) is the current month.
 */
export function rangeFromLink(period: string | null, now: Date = new Date(), fiscalYearStart = '01-01'): DateRange {
  if (period !== null && /^\d{4}-(0[1-9]|1[0-2])$/.test(period)) return rangeOfShape('month', `${period}-01`);
  if (period !== null && /^\d{4}$/.test(period)) return yearRange(Number(period), fiscalYearStart);
  return rangeOfShape('month', isoToday(now));
}

/** The MWST period kinds `export_vat` takes (its labels stay fixed, D190: no range for MWST). */
export type VatGranularity = 'quarter' | 'half' | 'month' | 'year';

/** The parts of a MWST period the picker holds. */
export interface VatPeriodParts {
  year: string;
  quarter: string;
  half: string;
  month: string;
}

/** The label `export_vat` parses: `YYYY-Qn`, `YYYY-Hn`, `YYYY-MM` or `YYYY`. */
export function vatPeriodValue(granularity: VatGranularity, parts: VatPeriodParts): string {
  if (granularity === 'quarter') return `${parts.year}-${parts.quarter}`;
  if (granularity === 'half') return `${parts.year}-${parts.half}`;
  if (granularity === 'month') return parts.month;
  return parts.year;
}

/** The quarter (`Q1`..`Q4`) of a `YYYY-MM` month. */
export function quarterOf(month: string): string {
  return `Q${Math.floor((Number(month.slice(5, 7)) - 1) / 3) + 1}`;
}

/** The half-year (`H1`, `H2`) of a `YYYY-MM` month. */
export function halfOf(month: string): string {
  return Number(month.slice(5, 7)) <= 6 ? 'H1' : 'H2';
}

/**
 * The journal "Quelle" values the export filter offers: a MIRROR of `VALID_SOURCES` in
 * `src/core/ledger/postEntry.ts`, in its order (the Journal surface keeps the same mirror). Kept in step
 * by `test/review/export-source-mirror.test.mjs`. Each value has a `journal.source.<value>` label.
 */
export const EXPORT_SOURCES = [
  'manual',
  'invoice',
  'payment',
  'import',
  'agent',
  'reversal',
  'close',
  'fx',
  'purchase',
  'dunning',
  'credit_note',
  'camt',
  'stock',
  'landed_cost',
  'expense_claim',
  'asset_acquisition',
  'asset_depreciation',
  'asset_disposal',
  'asset_private_share',
  'inventory_valuation',
  'accrual',
  'provision',
  'vat_settlement',
  'pos',
] as const;
