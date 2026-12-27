/**
 * The wage file reader (Q05, rebuilt 23.12.2026 from `docs/planning/lohn-wage-file-reader.md` after five critics found one kind
 * of defect: a value with a separator and no quotes moves its row, and a neighbour is booked, balanced, in silence).
 *
 * In francs a file is read as its writer meant it or refused with its row; nothing is guessed. Two readers:
 *   - `strictLines`: semicolon and tab files, and a comma file in francs, which must hold every filled cell in quotes;
 *   - `rappenCommaLines`: a comma file in whole Rappen, the documented format, read as it always was.
 * The page reads the same cells for its mapping step (`csvTable` in `app/src/surfaces/Hr/PayrollColumnMap.tsx`); both are tested on
 * `test/payroll/fixtures/wage-tables.json`.
 */
import { err } from '../result.js';
import type { Result } from '../result.js';
import { FRANC_COLUMNS, RAPPEN_COLUMNS, mixesAmountUnits } from './mappings.js';

/** A raw (pre-resolution) wage line, from `lines[]` or a parsed file row. */
export interface RawWageLine {
  accountNumber?: string;
  accountId?: string;
  debitMinor: number;
  creditMinor: number;
  costCenter?: string;
  description?: string;
  date?: string;
  project?: string;
  /** The line of the file it stands on, for a refusal that names it. */
  line?: number;
}

/** How the amounts of a wage file were read. */
export type WageFileUnit = 'francs' | 'rappen';

type Refused = { ok: false; error: Result };
type Parsed = { ok: true; lines: RawWageLine[]; unit: WageFileUnit } | Refused;
const refuse = (code: string, detail: Record<string, unknown>): Refused => ({ ok: false, error: err(code, detail) });

const CANONICAL_WAGE_COLUMNS = [
  'account_number',
  'debit',
  'credit',
  'debit_rappen',
  'credit_rappen',
  'cost_center',
  'description',
  // Q01 lo-use-date-column (A34 §106 specified it; the parser never read it) and lo-use-project.
  'date',
  'project',
] as const;

/** UTF-16 says so in its first bytes (Excel's «Unicode-Text»); valid UTF-8 is UTF-8, anything else Windows-1252: a Swiss Excel writes `6’000.00` with the byte 0x92. */
export function decodeWageFile(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('windows-1252').decode(bytes);
  }
}

/** The CSV row splitter wage files were always read with: quotes toggle wherever they stand. */
function looseCells(line: string, separator: string): string[] {
  const out: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inQuotes) {
      if (ch !== '"') cur += ch;
      else if (line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else inQuotes = false;
    } else if (ch === '"') inQuotes = true;
    else if (ch === separator) {
      out.push(cur);
      cur = '';
    } else cur += ch;
  }
  out.push(cur);
  return out;
}

interface Cell {
  /** Without its quotes and outer spaces. */
  text: string;
  quoted: boolean;
  /** Holds no character at all, not even quotes: how a writer that keeps empty cells writes one. */
  bare: boolean;
}

/** A row under strict quotes: they open at the start of a cell and close right before a separator or the end. Null otherwise. */
function strictCells(line: string, separator: string): Cell[] | null {
  const out: Cell[] = [];
  let i = 0;
  for (;;) {
    if (line[i] === '"') {
      let text = '';
      i += 1;
      for (;;) {
        if (i >= line.length) return null;
        if (line[i] === '"') {
          if (line[i + 1] !== '"') break;
          i += 1;
        }
        text += line[i];
        i += 1;
      }
      i += 1;
      if (i < line.length && line[i] !== separator) return null;
      out.push({ text: text.trim(), quoted: true, bare: false });
    } else {
      const to = line.indexOf(separator, i);
      const text = line.slice(i, to < 0 ? line.length : to);
      if (text.includes('"')) return null;
      out.push({ text: text.trim(), quoted: false, bare: text === '' });
      i = to < 0 ? line.length : to;
    }
    if (i >= line.length) return out;
    i += 1;
  }
}

interface Line {
  /** The line's number in the file, as an editor counts it. */
  number: number;
  text: string;
}
const isRemark = (text: string): boolean => /^\s*(?:"\s*)?#/.test(text);
/** The semicolons and tabs of a line, outside quotes. */
const marks = (text: string): string[] => {
  const outside = text.replace(/"(?:[^"]|"")*"/g, '');
  return [';', '\t'].filter((c) => outside.includes(c));
};
/** «#;Konto;Soll;Haben»: a running number named `#`, no remark. In a comma file only in quotes: without them it always was a remark. */
const isNumberedHeader = (text: string): boolean => {
  const separator = marks(text)[0] ?? ',';
  const [first, ...names] = looseCells(text, separator).map((c) => c.trim());
  return first === '#' && names.filter((n) => n !== '').length >= 3 && (separator !== ',' || text.trimStart().startsWith('"'));
};

/** The filled lines from the header on, and the separator the header shows; null for both `;` and tab. */
function wageLines(content: string): { header: Line | undefined; rows: Line[]; separator: string | null } {
  const filled = content
    .replace(/^\uFEFF/, '')
    .split(content.includes('\n') ? /\r?\n/ : '\r')
    .map((text, i) => ({ number: i + 1, text }))
    .filter((l) => l.text.trim() !== '');
  if (filled[0] !== undefined && /^"?sep=/i.test(filled[0].text)) filled.shift();
  const at = filled.findIndex((l) => !isRemark(l.text) || isNumberedHeader(l.text));
  const header = at < 0 ? undefined : filled[at];
  const found = marks(header?.text ?? '');
  return { header, rows: at < 0 ? [] : filled.slice(at + 1), separator: found.length === 2 ? null : (found[0] ?? ',') };
}

/** The header and the rows as the reader sees them, cell by cell, without remarks. For the test shared with the page. */
export function wageTable(content: string): { headers: string[]; rows: string[][] } {
  const { header, rows, separator } = wageLines(content);
  if (header === undefined || separator === null) return { headers: [], rows: [] };
  const cells = (l: Line): string[] => looseCells(l.text, separator).map((c) => c.trim());
  return { headers: cells(header), rows: rows.filter((l) => !isRemark(l.text)).map(cells) };
}

/** Parse an integer Rappen amount from a cell; empty is 0, anything non-integer is a defect. */
function parseRappen(value: string | undefined): number | null {
  const s = (value ?? '').trim();
  if (s === '') return 0;
  if (!/^-?\d+$/.test(s)) return null;
  return Number(s);
}

/**
 * A franc amount of a wage file as integer Rappen, by string arithmetic. Thousands marks: apostrophe, space, or a comma
 * or dot when the other one marks the decimals (`6,000.00`, `6.000,00`). Decimals: one or two digits, or `.-`. A lone
 * `6,000` or `6.000` reads as six thousand or as six, so it is null like anything else that is not an amount: a wage
 * is never guessed.
 */
export function parseFrancs(value: string): number | null {
  const s = value.trim().replace(/[\u2019\u00b4`]/g, "'").replace(/[\u00a0\u202f\u2009]/g, ' ');
  const m =
    /^(-?)(0|[1-9]\d*|[1-9]\d{0,2}(?:'\d{3})+|[1-9]\d{0,2}(?: \d{3})+)(?:[.,](\d{1,2}|[-\u2013]))?$/.exec(s) ??
    /^(-?)([1-9]\d{0,2}(?:,\d{3})+)\.(\d{1,2}|[-\u2013])$/.exec(s) ??
    /^(-?)([1-9]\d{0,2}(?:\.\d{3})+),(\d{1,2}|[-\u2013])$/.exec(s);
  if (m === null) return null;
  const decimals = /^\d/.test(m[3] ?? '') ? (m[3] as string) : '';
  const minor = BigInt((m[2] as string).replace(/\D/g, '')) * 100n + BigInt(decimals.padEnd(2, '0'));
  if (minor > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return m[1] === '-' ? -Number(minor) : Number(minor);
}

/** An amount cell of the strict reader: empty and a lone dash are zero, a sign is refused, Rappen are digits only. */
function strictAmount(text: string, unit: WageFileUnit): number | null {
  if (text === '' || /^[-\u2013]$/.test(text)) return 0;
  if (unit === 'francs') return text.startsWith('-') ? null : parseFrancs(text);
  const minor = /^\d+$/.test(text) ? Number(text) : null;
  return minor !== null && Number.isSafeInteger(minor) ? minor : null;
}

/** A provider header that says its amounts are Rappen. */
const SAYS_RAPPEN = { test: (h: string): boolean => /rappen|(?:^|[^\p{L}])(?:rp|cts?|centimes)(?:$|[^\p{L}])/iu.test(h) || /\p{Ll}(?:Rp|Cts?)(?:$|[^\p{L}])/u.test(h) };

const CURRENCIES: ReadonlySet<string> = new Set(Intl.supportedValuesOf('currency'));
const SAYS_CURRENCY = /(?:^|[^\p{L}])(?:währung|waehrung|whg|devise|monnaie|currency|ccy)(?:$|[^\p{L}])/iu;
/** Another currency named in the head of an amount column: «Soll EUR», «Haben €», «Soll Euro». */
const foreignIn = (head: string): string | undefined => /[€$£¥]|(?<!\p{L})euros?(?!\p{L})|(?<!\p{L})eur(?!\p{L})/iu.exec(head)?.[0] ?? (head.match(/(?<!\p{L})[A-Z]{3}(?!\p{L})/gu) ?? []).find((w) => w !== 'CHF' && CURRENCIES.has(w));

/** One number or one date, so no text that could hold the separator. */
const isNumberOrDate = (text: string): boolean =>
  parseFrancs(text) !== null || /^[-+]?\d+(?:[.,]\d+)?$/.test(text) || /^(?:\d{1,2}\.\d{1,2}\.(?:\d{2}|\d{4})|\d{4}-\d{2}(?:-\d{2})?|\d{1,2}\/\d{1,2}\/\d{4})$/.test(text);

/** `31.12.2026` as `2026-12-31`; anything else stays for the date check to refuse. */
function isoDate(text: string): string {
  const m = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(text);
  return m === null ? text : `${m[3]}-${(m[2] as string).padStart(2, '0')}-${(m[1] as string).padStart(2, '0')}`;
}

interface Columns {
  index: Record<string, number>;
  unit: WageFileUnit;
  debit: string;
  credit: string;
}

function amountUnitMixed(columns: readonly string[]): Refused {
  return refuse('amount_unit_mixed', { columns: [...columns], reason: 'francs (debit, credit) and Rappen (debit_rappen, credit_rappen) in one file', hint: 'map one pair with columnMap' });
}

/** Which file column supplies each canonical field, and the unit: the pair of amount columns the map or the header names. */
function columnsOf(header: readonly string[], columnMap: Record<string, string> | undefined): { ok: true; columns: Columns } | Refused {
  const index: Record<string, number> = {};
  const amountColumns: readonly string[] = [...FRANC_COLUMNS, ...RAPPEN_COLUMNS];
  const mapped = amountColumns.filter((c) => typeof columnMap?.[c] === 'string');
  // Without a map a file carrying both Rappen columns is read by them, as it always was, whatever stands beside.
  const ownRappen = mapped.length === 0 && RAPPEN_COLUMNS.every((c) => header.includes(c));
  const pair: readonly string[] = ownRappen ? RAPPEN_COLUMNS : mapped.length === 0 ? amountColumns : FRANC_COLUMNS.some((c) => mapped.includes(c)) ? FRANC_COLUMNS : RAPPEN_COLUMNS;
  if (mixesAmountUnits(mapped)) return amountUnitMixed(mapped);
  for (const canonical of CANONICAL_WAGE_COLUMNS) {
    // A mapped amount column decides the unit; a column of the other pair the file happens to carry is not read.
    if (amountColumns.includes(canonical) && !pair.includes(canonical)) continue;
    const at = header.indexOf(columnMap?.[canonical] ?? canonical);
    if (at >= 0) index[canonical] = at;
  }
  const found = amountColumns.filter((c) => index[c] !== undefined);
  if (mixesAmountUnits(found)) return amountUnitMixed(found);
  const unit: WageFileUnit = RAPPEN_COLUMNS.some((c) => found.includes(c) || mapped.includes(c)) ? 'rappen' : 'francs';
  const [debit, credit] = unit === 'rappen' ? RAPPEN_COLUMNS : FRANC_COLUMNS;
  if (index['account_number'] === undefined || index[debit] === undefined || index[credit] === undefined) {
    return refuse('missing_columns', { required: ['account_number', debit, credit], header: [...header], hint: 'amounts in francs are debit and credit, amounts in whole Rappen debit_rappen and credit_rappen; map other headers with columnMap' });
  }
  if (unit === 'francs') {
    const says = [debit, credit].map((c) => header[index[c] as number] as string).find((h) => SAYS_RAPPEN.test(h));
    if (says !== undefined) return refuse('amount_unit_conflict', { header: says, reason: 'the column says Rappen and is mapped as francs', hint: 'map it to debit_rappen / credit_rappen' });
  }
  return { ok: true, columns: { index, unit, debit, credit } };
}

const NEGATIVE = /^[-\u2013\u2212]\s*\d|\d\s*[-\u2013\u2212]$/;
/** Decimals in an amount that is not zero: what a file in Rappen never holds, so the file is in francs. */
const hasDecimals = (amount: string): boolean => {
  const end = /[.,](?:\d{1,2}|[-\u2013])$/.exec(amount);
  if (end === null) return false;
  const before = amount.slice(0, end.index).split(/[\n\r\u2028\u2029]/);
  return /[1-9]/.test(end[0]) || /[1-9]/.test(before[before.length - 1]!);
};
/** A day of the calendar as YYYY-MM-DD. */
const isDay = (iso: string): boolean => /^\d{4}-\d{2}-\d{2}$/.test(iso) && !Number.isNaN(Date.parse(iso)) && new Date(iso).toISOString().startsWith(iso);

/** A row's fields once its amounts are read. */
function rawLine(line: number, cell: (canonical: string) => string, debitMinor: number, creditMinor: number, date: string): RawWageLine {
  const [costCenter, description, project] = [cell('cost_center'), cell('description'), cell('project')];
  return {
    line,
    accountNumber: cell('account_number'),
    debitMinor,
    creditMinor,
    ...(costCenter !== '' ? { costCenter } : {}),
    ...(description !== '' ? { description } : {}),
    ...(date !== '' ? { date } : {}),
    ...(project !== '' ? { project } : {}),
  };
}

/** A comma file in whole Rappen, the documented format: rows as they always were read, `#` rows left out. */
function rappenCommaLines(rows: readonly Line[], { index, unit, debit, credit }: Columns): Parsed {
  const lines: RawWageLine[] = [];
  for (const [i, row] of rows.filter((l) => !l.text.trimStart().startsWith('#')).entries()) {
    const cells = looseCells(row.text, ',');
    const cell = (canonical: string): string => (index[canonical] === undefined ? '' : (cells[index[canonical]] ?? '').trim());
    const [d, c] = [parseRappen(cell(debit)), parseRappen(cell(credit))];
    if (d === null || c === null) {
      return refuse('invalid_amount', { row: i + 1, line: row.number, unit, value: cell(d === null ? debit : credit), reason: 'debit_rappen / credit_rappen must be integer Rappen', hint: 'map the columns to debit / credit when the file is in francs' });
    }
    if (cell('account_number') === '') return refuse('missing_account', { row: i + 1, line: row.number });
    lines.push(rawLine(row.number, cell, d, c, cell('date')));
  }
  return { ok: true, lines, unit };
}

/** Semicolon and tab files, and a fully quoted comma file in francs. */
function strictLines(headerLine: Line, rows: readonly Line[], separator: string, columnMap: Record<string, string> | undefined, unitFromSaved: boolean): Parsed {
  const head = strictCells(headerLine.text, separator);
  if (head === null) return refuse('invalid_quotes', { line: headerLine.number, reason: 'quotes open at the start of a cell and close right before a separator' });
  const header = head.map((h) => h.text);
  // In a comma file every filled cell stands in quotes, the header too: no exception, five of them were wrong.
  const commaBare = (cells: readonly Cell[]): boolean => separator === ',' && cells.some((c) => c.text !== '' && !c.quoted);
  const useSemicolon = (line: number): Refused => refuse('comma_without_quotes', { line, reason: 'in a comma file in francs a comma without quotes can belong to a value', hint: 'save the file as CSV with semicolons, or write every value in quotes' });
  if (commaBare(head)) return useSemicolon(headerLine.number);

  // A name given for a column must stand in the file once: a missing cost centre was lost in silence.
  const used = CANONICAL_WAGE_COLUMNS.map((c) => columnMap?.[c] ?? (header.includes(c) ? c : undefined)).filter((h): h is string => typeof h === 'string');
  const twice = used.find((h) => header.indexOf(h) !== header.lastIndexOf(h));
  if (twice !== undefined) return refuse('duplicate_column', { header: twice, reason: 'the header holds this name twice' });
  const found = columnsOf(header, columnMap);
  if (!found.ok) return found;
  const { index, unit, debit, credit } = found.columns;
  const absent = used.find((h) => !header.includes(h));
  if (absent !== undefined) return refuse('unknown_column', { header: absent, reason: 'the mapping names a column the file does not have' });

  const amountHeads = [debit, credit].map((c) => header[index[c] as number] as string);
  const unitUnknown = (): Refused => refuse('amount_unit_unknown', { headers: amountHeads, reason: 'the unit comes from a saved mapping, and the file does not show it', hint: 'ask whether the amounts are francs or Rappen, then pass columnMap with debit / credit for francs or debit_rappen / credit_rappen for whole Rappen' });
  if (unitFromSaved && unit === 'rappen' && !amountHeads.some((h) => SAYS_RAPPEN.test(h))) return unitUnknown();
  const foreign = amountHeads.map(foreignIn).find((c) => c !== undefined);
  if (foreign !== undefined) return refuse('unsupported_currency', { currency: foreign, reason: 'a wage journal posts in CHF' });

  const read: { row: number; line: number; cells: Cell[] }[] = [];
  for (const row of rows) {
    const cells = strictCells(row.text, separator);
    const at = { row: read.length + 1, line: row.number };
    if (isRemark(row.text)) {
      if ((cells?.length ?? 2) === 1) continue;
      return refuse('hash_row', { ...at, reason: 'a row that begins with # below the header is a remark or a broken value, nobody can tell', hint: 'delete the row or correct it' });
    }
    if (cells === null) return refuse('invalid_quotes', { ...at, reason: 'quotes open at the start of a cell and close right before a separator' });
    if (cells.every((c) => c.text === '')) continue;
    if (commaBare(cells)) return useSemicolon(row.number);
    if (cells.length !== header.length) {
      return refuse('row_length', { ...at, cells: cells.length, columns: header.length, reason: 'the row does not have as many cells as the header', hint: 'fill the last column in every row or delete it; a value with a separator needs quotes' });
    }
    read.push({ ...at, cells });
  }
  if (read.length === 0) return refuse('no_rows', { reason: 'the wage file holds a header and no rows' });

  const notAnAmount = (at: { row: number; line: number }, value: string): Refused =>
    refuse('invalid_amount', {
      row: at.row, line: at.line, unit, value,
      ...(NEGATIVE.test(value)
        ? { negative: true, reason: 'a negative amount', hint: 'write it without the sign in the other column' }
        : unit === 'rappen'
          ? { reason: 'an amount in Rappen is digits only', hint: 'map the columns to debit / credit when the file is in francs' }
          : { reason: 'not a franc amount with at most two decimals, or one that can be read two ways' }),
    });

  // A separator in a text without quotes moves what stands right of it, and the row can still count right. Nothing in a file shows
  // that it did not happen (six critics each found the second reading of a sign), so such a text is refused wherever it stands.
  const reach = Math.max(...Object.entries(index).filter(([c]) => c !== 'description').map(([, i]) => i));
  for (const r of read) {
    const at = r.cells.findIndex((c, i) => i < reach && !c.quoted && c.text !== '' && !isNumberOrDate(c.text));
    if (at >= 0) {
      const value = r.cells[at]?.text as string;
      // «CHF 6000» under Soll: refused as the amount it was meant to be.
      if ((at === index[debit] || at === index[credit]) && !/^[-\u2013]$/.test(value)) return notAnAmount(r, value);
      // «Total», not «5000-1»: a book may hold account numbers with letters and signs, those only need quotes.
      const account = at === index['account_number'] && !/\d/.test(value);
      return refuse('text_before_column', { row: r.row, line: r.line, header: header[at], value, ...(account ? { column: 'account_number' } : {}), reason: 'a text without quotes stands before a column that is read: a separator in it would move the row', hint: account ? 'this is no account number: correct the row, or delete it when it is a total' : 'put the text column last, or write the texts in quotes; an empty cell or 0 instead of a dash' });
    }
  }

  for (const [i, name] of header.entries()) {
    const values = read.map((r) => ({ ...r, value: r.cells[i]?.text ?? '' })).filter((r) => r.value !== '');
    const other = values.find((v) => v.value.toUpperCase() !== 'CHF');
    const says = SAYS_CURRENCY.test(name) || name === columnMap?.['currency'];
    // A cost centre may be called SEK: a column that is mapped is no list of currencies.
    if (other !== undefined && (says || (!Object.values(index).includes(i) && values.every((v) => CURRENCIES.has(v.value))))) {
      return refuse('unsupported_currency', { row: other.row, line: other.line, header: name, currency: other.value, reason: 'a wage journal posts in CHF' });
    }
  }

  const lines: RawWageLine[] = [];
  for (const r of read) {
    const cell = (canonical: string): string => (index[canonical] === undefined ? '' : (r.cells[index[canonical]]?.text ?? ''));
    const [d, c] = [strictAmount(cell(debit), unit), strictAmount(cell(credit), unit)];
    if (d === null || c === null) {
      return notAnAmount(r, cell(d === null ? debit : credit));
    }
    if (cell('account_number') === '') return refuse('missing_account', { row: r.row, line: r.line });
    const date = isoDate(cell('date'));
    if (date !== '' && !isDay(date)) return refuse('invalid_date', { row: r.row, line: r.line, header: header[index['date'] as number], value: cell('date'), reason: 'a row date is a day as 31.12.2026 or 2026-12-31' });
    lines.push(rawLine(r.line, cell, d, c, date));
  }
  if (unitFromSaved && unit === 'francs' && !read.some((r) => [debit, credit].some((c) => hasDecimals(r.cells[index[c] as number]?.text ?? '')))) return unitUnknown();
  return { ok: true, lines, unit };
}

/**
 * Parse a provider wage file into raw lines, translating provider headers through `columnMap` (canonical column -> provider
 * header) when given. `unitFromSaved`: the unit of the map comes from a saved mapping alone, which is no answer about this file.
 */
export function parseWageFile(bytes: Uint8Array, columnMap: Record<string, string> | undefined, unitFromSaved = false): Parsed {
  const { header, rows, separator } = wageLines(decodeWageFile(bytes));
  if (header === undefined) return refuse('no_rows', {});
  // Q01 lo-imp-empty (Fix): a header-only file has no rows. It answered `unbalanced` ("at least two lines")
  // before, which sent the person looking for a balance error in a file that holds nothing (A34 §145).
  if (rows.length === 0) return refuse('no_rows', { reason: 'the wage file holds a header and no rows' });
  if (separator === null) return refuse('separator_unclear', { line: header.number, reason: 'the header holds semicolons and tabs' });
  if (separator === ',') {
    const heads = looseCells(header.text, ',').map((h) => h.trim());
    const found = columnsOf(heads, columnMap);
    if (!found.ok) return found;
    if (found.columns.unit === 'rappen') {
      // The documented format refuses a currency column outright, as it always did.
      if (heads.includes(columnMap?.['currency'] ?? 'currency')) return refuse('unsupported_currency', { reason: 'a wage journal posts in CHF; remove the currency column' });
      const read = rappenCommaLines(rows, found.columns);
      return read.ok && read.lines.length === 0 ? refuse('no_rows', { reason: 'the wage file holds a header and no rows' }) : read;
    }
  }
  return strictLines(header, rows, separator, columnMap, unitFromSaved);
}
