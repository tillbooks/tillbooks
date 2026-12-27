/**
 * A04, the opening-balance step: the pure half of the page. Every figure the page shows is the engine's,
 * read off `get_opening_balances`, `preview_opening_balances` and `preview_opening_import`; the one thing
 * computed here is the RUNNING difference while the person types, which is a reading aid and never what
 * is booked (the preview, and then the post, recompute it in the engine and refuse an unbalanced set).
 *
 * Amounts are integer Rappen from the first keystroke: a typed "1'250,50" goes through the shared de-CH
 * decimal parser, digit by digit, never through a float.
 */
import { parseAmountMinor } from '../../lib/decimalInput';

/** The balance-sheet account types an opening position carries (A04: Aktiven, Passiven, Eigenkapital). */
export const BALANCE_TYPES = ['asset', 'liability', 'equity'] as const;
export type BalanceType = (typeof BALANCE_TYPES)[number];

export interface ChartAccount {
  id: string;
  number: string;
  name: string;
  type: string;
}

export interface OpeningLineView {
  accountId: string;
  number: string;
  name: string;
  type: string;
  debitMinor: number;
  creditMinor: number;
  /** Preview only: `difference` marks the line the chosen difference account carries. */
  role?: 'position' | 'difference';
}

/** What `get_opening_balances` answers, narrowed to what the page reads. */
export interface OpeningState {
  year: string;
  asOf: string;
  source: 'entry' | 'carried_forward' | 'none';
  entryId: string | null;
  origin: 'migration' | 'direct' | null;
  openingYears: string[];
  reference: string | null;
  carriedFromYear: string | null;
  /** The engine's word that a storno dated on the opening date can post (direct, date not locked). */
  reversible: boolean;
  lines: OpeningLineView[];
  totalDebitMinor: number;
  totalCreditMinor: number;
  baseCurrency: string;
}

export interface OpeningPreview {
  asOf: string;
  year: string;
  lines: OpeningLineView[];
  totalDebitMinor: number;
  totalCreditMinor: number;
  differenceMinor: number;
  baseCurrency: string;
  previewSha256: string | null;
}

export interface ImportFile {
  container: string;
  sheets: string[];
  sheet: string | null;
  headers: string[];
  rows: Record<string, string>[];
  rowCount: number;
  suggestedMapping: ImportMapping;
}

/** The column roles of an import (`src/core/ledger/importMigration.ts` ImportMapping). */
export interface ImportMapping {
  account?: string;
  name?: string;
  debit?: string;
  credit?: string;
  balance?: string;
}
export const MAPPING_ROLES = ['account', 'name', 'balance', 'debit', 'credit'] as const;
export type MappingRole = (typeof MAPPING_ROLES)[number];

export interface ImportPreviewLine {
  account: string;
  debitMinor: number;
  creditMinor: number;
  name?: string;
}

export interface ImportPreview {
  lines: ImportPreviewLine[];
  unmapped: ImportPreviewLine[];
  totalDebitMinor: number;
  totalCreditMinor: number;
  differenceMinor: number;
  balanced: boolean;
  previewSha256: string | null;
}

const rec = (v: unknown): Record<string, unknown> | null => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const int = (v: unknown): number => (typeof v === 'number' && Number.isSafeInteger(v) ? v : 0);

function lineOf(v: unknown): OpeningLineView | null {
  const r = rec(v);
  if (r === null || str(r.accountId) === null) return null;
  const role = r.role === 'difference' ? 'difference' : r.role === 'position' ? 'position' : undefined;
  return {
    accountId: r.accountId as string,
    number: str(r.number) ?? '',
    name: str(r.name) ?? '',
    type: str(r.type) ?? '',
    debitMinor: int(r.debitMinor),
    creditMinor: int(r.creditMinor),
    ...(role !== undefined ? { role } : {}),
  };
}

const linesOf = (v: unknown): OpeningLineView[] => (Array.isArray(v) ? v.map(lineOf).filter((l): l is OpeningLineView => l !== null) : []);

/** `get_opening_balances` into the page state, or null when the body is not that shape. */
export function parseOpeningState(body: unknown): OpeningState | null {
  const r = rec(body);
  if (r === null || r.ok !== true) return null;
  const source = r.source === 'entry' || r.source === 'carried_forward' || r.source === 'none' ? r.source : null;
  const year = str(r.year);
  const asOf = str(r.asOf);
  if (source === null || year === null || asOf === null) return null;
  const origin = r.origin === 'migration' || r.origin === 'direct' ? r.origin : null;
  return {
    year,
    asOf,
    source,
    entryId: str(r.entryId),
    origin,
    openingYears: Array.isArray(r.openingYears) ? r.openingYears.filter((y): y is string => typeof y === 'string') : [],
    reference: str(r.reference),
    carriedFromYear: str(r.carriedFromYear),
    reversible: r.reversible === true,
    lines: linesOf(r.lines),
    totalDebitMinor: int(r.totalDebitMinor),
    totalCreditMinor: int(r.totalCreditMinor),
    baseCurrency: str(r.baseCurrency) ?? 'CHF',
  };
}

/** `preview_opening_balances` into the plan the page shows. */
export function parseOpeningPreview(body: unknown): OpeningPreview | null {
  const r = rec(body);
  if (r === null || r.ok !== true || str(r.asOf) === null) return null;
  return {
    asOf: r.asOf as string,
    year: str(r.year) ?? '',
    lines: linesOf(r.lines),
    totalDebitMinor: int(r.totalDebitMinor),
    totalCreditMinor: int(r.totalCreditMinor),
    differenceMinor: int(r.differenceMinor),
    baseCurrency: str(r.baseCurrency) ?? 'CHF',
    previewSha256: str(r.previewSha256),
  };
}

/** `list_accounts` narrowed to the balance-sheet accounts, in chart order. */
export function balanceAccountsOf(body: unknown): ChartAccount[] {
  return chartOf(body).filter((a) => (BALANCE_TYPES as readonly string[]).includes(a.type));
}

/** Every account of `list_accounts`, in chart order (the difference account may be any account). */
export function chartOf(body: unknown): ChartAccount[] {
  const r = rec(body);
  const list = r !== null && Array.isArray(r.accounts) ? r.accounts : [];
  const out: ChartAccount[] = [];
  for (const a of list) {
    const x = rec(a);
    if (x === null || str(x.id) === null || str(x.number) === null) continue;
    if (x.archived === true) continue;
    out.push({ id: x.id as string, number: x.number as string, name: str(x.name) ?? '', type: str(x.type) ?? '' });
  }
  return out.sort((a, b) => a.number.localeCompare(b.number, 'de-CH', { numeric: true }));
}

/** The value a `settings_get` answers (`{ setting: { value } }`), as a string, or null. */
export function settingValueOf(body: unknown): string | null {
  const setting = rec(rec(body)?.setting);
  return setting === null ? null : str(setting.value);
}

/** One typed row of the grid: the raw text of its two fields. */
export interface DraftRow {
  debit: string;
  credit: string;
}

export interface DraftTotals {
  debitMinor: number;
  creditMinor: number;
  differenceMinor: number;
  /** Account ids whose field does not read as an amount, or that carry both sides. */
  invalid: string[];
  /** The lines the engine receives: every account with an amount, by id. */
  lines: { account: string; debitMinor: number; creditMinor: number }[];
}

/**
 * The running totals of the grid, and the lines it would send. A field that is not an amount, or a row
 * with both a Soll and a Haben, is named in `invalid` and sent as typed would be refused by the engine,
 * so it is left out of `lines` and the page keeps the preview closed until it is fixed.
 */
export function draftTotals(accounts: readonly ChartAccount[], draft: Readonly<Record<string, DraftRow>>): DraftTotals {
  let debitMinor = 0;
  let creditMinor = 0;
  const invalid: string[] = [];
  const lines: DraftTotals['lines'] = [];
  for (const account of accounts) {
    const row = draft[account.id];
    if (row === undefined) continue;
    const debitText = row.debit.trim();
    const creditText = row.credit.trim();
    const debit = debitText === '' ? 0 : parseAmountMinor(debitText);
    const credit = creditText === '' ? 0 : parseAmountMinor(creditText);
    if (debit === null || credit === null || (debit > 0 && credit > 0)) {
      invalid.push(account.id);
      continue;
    }
    if (debit === 0 && credit === 0) continue;
    debitMinor += debit;
    creditMinor += credit;
    lines.push({ account: account.id, debitMinor: debit, creditMinor: credit });
  }
  return { debitMinor, creditMinor, differenceMinor: debitMinor - creditMinor, invalid, lines };
}

/** `read_opening_import_file` into the file the page maps. */
export function parseImportFile(body: unknown): ImportFile | null {
  const r = rec(body);
  if (r === null || r.ok !== true || !Array.isArray(r.headers) || !Array.isArray(r.rows)) return null;
  const mapping = rec(r.suggestedMapping) ?? {};
  const suggested: ImportMapping = {};
  for (const role of MAPPING_ROLES) {
    const column = str(mapping[role]);
    if (column !== null) suggested[role] = column;
  }
  return {
    container: str(r.container) ?? 'csv',
    sheets: Array.isArray(r.sheets) ? r.sheets.filter((s): s is string => typeof s === 'string') : [],
    sheet: str(r.sheet),
    headers: r.headers.filter((h): h is string => typeof h === 'string'),
    rows: r.rows.map((row) => {
      const x = rec(row) ?? {};
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(x)) out[k] = typeof v === 'string' ? v : String(v ?? '');
      return out;
    }),
    rowCount: int(r.rowCount),
    suggestedMapping: suggested,
  };
}

/** `preview_opening_import` (its `preview` block plus the digest) into what the page shows. */
export function parseImportPreview(body: unknown): ImportPreview | null {
  const r = rec(body);
  const p = rec(r?.preview);
  if (r === null || r.ok !== true || p === null) return null;
  const linesOfImport = (v: unknown): ImportPreviewLine[] =>
    Array.isArray(v)
      ? v
          .map((x) => rec(x))
          .filter((x): x is Record<string, unknown> => x !== null && str(x.account) !== null)
          .map((x) => ({
            account: x.account as string,
            debitMinor: int(x.debitMinor),
            creditMinor: int(x.creditMinor),
            ...(str(x.name) !== null ? { name: x.name as string } : {}),
          }))
      : [];
  return {
    lines: linesOfImport(p.lines),
    unmapped: linesOfImport(p.unmapped),
    totalDebitMinor: int(p.totalDebitMinor),
    totalCreditMinor: int(p.totalCreditMinor),
    differenceMinor: int(p.differenceMinor),
    balanced: p.balanced === true,
    previewSha256: str(r.previewSha256),
  };
}

/**
 * A mapping with only the roles that name a column. A balance column and a debit/credit pair are
 * alternatives: when the balance role is set, the pair is dropped, as the engine's reader expects.
 */
export function cleanMapping(mapping: ImportMapping): ImportMapping {
  const out: ImportMapping = {};
  for (const role of MAPPING_ROLES) {
    const column = mapping[role];
    if (column !== undefined && column !== '') out[role] = column;
  }
  if (out.balance !== undefined) {
    delete out.debit;
    delete out.credit;
  }
  return out;
}

/** Bytes as base64, in slices so a large workbook never overflows the argument list. */
export function base64Of(bytes: Uint8Array): string {
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

/** The refusal fields the page words: the code and the figures it names. */
export interface RefusalView {
  code: string;
  differenceMinor: number | null;
  differenceAccountHint: string | null;
  account: string | null;
  /** The days of the openings that stand on those accounts (`openings`), oldest first, each once. */
  openedOn: string[];
  /** The last day of the business year before: where an opening with income and expenses belongs. */
  lastDayBefore: string | null;
}

export function refusalViewOf(body: unknown): RefusalView | null {
  const r = rec(body);
  if (r === null || r.ok !== false || typeof r.error !== 'string') return null;
  // `account` (one line), `unmapped` (an import's unknown numbers) or `accounts` (the occupied ones, by number).
  const named = (list: unknown[]): string =>
    list
      .map((x) => (typeof x === 'string' ? x : str(rec(x)?.number)))
      .filter((x): x is string => x !== null)
      .join(', ');
  const accountField =
    str(r.account) ?? (Array.isArray(r.unmapped) ? named(r.unmapped) : Array.isArray(r.accounts) ? named(r.accounts) : null);
  return {
    code: r.error,
    differenceMinor: typeof r.differenceMinor === 'number' ? r.differenceMinor : null,
    differenceAccountHint: str(r.differenceAccountHint),
    account: accountField === '' ? null : accountField,
    lastDayBefore: str(r.lastDayBefore),
    openedOn: Array.isArray(r.openings) ? [...new Set(r.openings.map((o) => str(rec(o)?.date)).filter((d): d is string => d !== null))].sort() : [],
  };
}
