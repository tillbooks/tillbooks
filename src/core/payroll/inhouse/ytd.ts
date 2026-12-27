/**
 * Lohn L4, US-Q05.9: THE YEAR VALUES OF THE PROVIDER BEFORE TILL, read from the file the company exported itself (CSV,
 * D286: no adapter that needs the vendor). Per person: gross, AHV base and deductions since January, and the further bases
 * the file carries, for the slices that compute with a year (L5: a ceiling, the Freibetrag).
 *
 * A file with a row for each person AND MONTH (`month`) is what a payroll that starts within the year computes from (L5,
 * `settlement.ts`): the wage and the wage charged, each for the AHV and the ALV. Sums of a year cannot be told apart by
 * month; they are kept, and the runs of that year say so (`ytd_needs_months`). Two things no file says are asked for: whether
 * somebody within the small-wage limit had asked for the contributions taken, and whether the employments of the months are right.
 *
 * Without `confirm` the answer shows what each person would get and writes nothing. With it, one `file` row keeps the bytes
 * as they came, their digest and the column map, and one row per person names it: in the realm's own table, never as a
 * stored file and never in a staging table of the book, so under `handoff` no copy of a wage sits outside the shadow file.
 * Append-only: a new import names the one it replaces. Needs `hr.sensitive` beside `hr.payroll`.
 */

import { createHash } from 'node:crypto';

import type { WorkspaceContext } from '../../context.js';
import { normaliseAhv } from '../../hr/employees.js';
import { parseSwissAmount } from '../../ledger/importMigration.js';
import { isSourceEncoding, parseGenericCsv, SOURCE_ENCODINGS } from '../../migration/adapters/parse.js';
import type { ParsedRow } from '../../migration/adapters/parse.js';
import { err, ok } from '../../result.js';
import type { Result } from '../../result.js';
import { isCalendarDay } from '../../time/day.js';
import { bookPeople, goneWithoutDay, peopleByNumbers, referenceMonthsOf } from './bookFacts.js';
import { realmRead, realmWrite } from './realm.js';
import type { PayrollRealm } from './realm.js';
import { activeWaiver, personPayRows } from './personPay.js';
import type { RunRecord } from './runCompute.js';
import { releasedRuns, standingRuns } from './runStore.js';
import { INHOUSE_TABLES } from './schema.js';
import { insuranceDays, liableInYear, monthsBetween, smallWageLimit, SMALL_WAGE_KEYS } from './social.js';
import { minorOf, statutoryIn } from './statutory.js';
import { insertRow, isResult, standingOf, textOrNull } from './versions.js';
import { ensureWagetypeSeed } from './wagetypes.js';
import { yearChoicesOf } from './yearChoices.js';

const TABLE = INHOUSE_TABLES.find((t) => t.name === 'ytd')!;
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const MAX_BYTES = 2_000_000;

/** The columns that say whose row it is (one is enough), those every file must carry, and those it may. */
const PERSON_COLUMNS = ['ahv_nr', 'personnel_number', 'employee_id'] as const;
const VALUE_COLUMNS = ['gross', 'ahv_base', 'deductions'] as const;
// `ahv_gross`, `ahv_gross_after` and `alv_gross` are the wage before the Freibetrag, an exemption or a ceiling (L5): the
// whole, and the part earned after the reference age.
const FURTHER_COLUMNS = ['alv_base', 'uvg_base', 'bvg_base', 'qst_base', 'ahv_gross', 'ahv_gross_after', 'alv_gross'] as const;
/** A wage before something was taken off is never smaller than the wage after it. */
const NOT_SMALLER = [['ahv_gross', 'ahv_base'], ['ahv_gross', 'ahv_gross_after'], ['alv_gross', 'alv_base']] as const;
/** The month of a row, and what such a row must say: the wage and the wage charged, for the AHV and for the ALV. */
const MONTH_COLUMN = 'month';
const MONTH_VALUES = ['ahv_gross', 'ahv_base', 'alv_gross', 'alv_base'] as const;
const COLUMNS: readonly string[] = [...PERSON_COLUMNS, MONTH_COLUMN, ...VALUE_COLUMNS, ...FURTHER_COLUMNS];

export interface YtdRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly record: 'file' | 'person';
  readonly import_id: string;
  readonly year: number;
  readonly through_month: string;
  readonly employee_id: string | null;
  readonly gross_minor: number | null;
  readonly ahv_base_minor: number | null;
  readonly deductions_minor: number | null;
  readonly values_json: string | null;
  readonly file_name: string | null;
  readonly content_base64: string | null;
  readonly sha256: string;
  readonly column_map_json: string | null;
  readonly replaces_id: string | null;
  readonly withdrawn: number;
  readonly reason: string | null;
  readonly created_by: string;
  readonly created_at: string;
}

export interface YtdImportInput {
  readonly year: number;
  readonly throughMonth?: string;
  readonly contentBase64?: string;
  readonly fileName?: string;
  readonly encoding?: string;
  readonly columnMap?: Record<string, string>;
  readonly controlSums?: Record<string, number>;
  /** By employee id: whether they had asked for the contributions taken on a wage within the small-wage limit. */
  readonly asked?: Record<string, boolean>;
  readonly employmentsConfirmed?: boolean;
  readonly replaces?: string;
  readonly withdraw?: boolean;
  readonly reason?: string;
  readonly confirm?: boolean;
  readonly idempotencyKey?: string;
}

type Values = Record<string, number>;

interface PersonValues {
  readonly employeeId: string;
  readonly name: string;
  /** The values of the file, those of its months added up. */
  readonly values: Values;
  /** By month (YYYY-MM), when the file has a row for each. */
  readonly months?: ReadonlyMap<string, Values>;
}

/** What a provider paid and charged in one month. */
export interface ProviderMonth {
  readonly month: string;
  readonly grossMinor: number;
  readonly ahvMinor: number;
  readonly ahvChargedMinor: number;
  readonly alvMinor: number;
  readonly alvChargedMinor: number;
  /** Of the AHV wage the part earned after the reference age, where the file says it. */
  readonly afterMinor?: number;
  /** The wage insured for the UVG, where the file says it. */
  readonly uvgMinor?: number;
}

/** The months of a provider before TILL as an import holds them. */
export interface ProviderMonths {
  /** Whether the person had asked for contributions on a small wage; null where nobody had to say it. */
  readonly asked: boolean | null;
  readonly months: readonly ProviderMonth[];
}

const allRows = (realm: PayrollRealm, workspaceId: string): YtdRow[] => realm.db.prepare(`SELECT * FROM ${realm.tables.ytd} WHERE workspace_id = ? ORDER BY rowid`).all(workspaceId) as YtdRow[];

/** The imports that stand, and the person rows of those imports. */
function standing(rows: readonly YtdRow[]): { files: YtdRow[]; people: YtdRow[] } {
  const files = standingOf(rows.filter((r) => r.record === 'file').map((r) => ({ ...r, valid_from: '', valid_to: null }))) as unknown as YtdRow[];
  const ids = new Set(files.map((f) => f.id));
  return { files, people: rows.filter((r) => r.record === 'person' && ids.has(r.import_id)) };
}

/** The person rows of the imports of a year that stand. */
export const standingYtd = (realm: PayrollRealm, workspaceId: string, year: number): YtdRow[] => standing(allRows(realm, workspaceId)).people.filter((r) => r.year === year);

/** The imported year values of a person that stand, or undefined: what L5 starts a mid-year from (`ytd_missing`). */
export function ytdOf(realm: PayrollRealm | null, workspaceId: string, employeeId: string, year: number): YtdRow | undefined {
  return realm === null ? undefined : standing(allRows(realm, workspaceId)).people.find((r) => r.employee_id === employeeId && r.year === year);
}

interface StoredValues {
  readonly asked?: boolean;
  readonly months?: Readonly<Record<string, Values>>;
}
const storedValues = (row: YtdRow): Values & StoredValues => (row.values_json === null ? {} : JSON.parse(row.values_json)) as Values & StoredValues;

/** The months of an import, or null when it holds only sums of the year. */
export function providerMonths(row: YtdRow): ProviderMonths | null {
  const { months, asked } = storedValues(row);
  if (months === undefined) return null;
  return {
    asked: asked ?? null,
    months: Object.entries(months).map(([month, v]) => ({
      month, grossMinor: v.gross!, ahvMinor: v.ahv_gross!, ahvChargedMinor: v.ahv_base!, alvMinor: v.alv_gross!, alvChargedMinor: v.alv_base!, ...(v.ahv_gross_after === undefined ? {} : { afterMinor: v.ahv_gross_after }), ...(v.uvg_base === undefined ? {} : { uvgMinor: v.uvg_base }),
    })),
  };
}

/** Whether a row says that somebody was paid or charged: one of 0.00 only says that nothing is missing. */
export const paysOrCharges = (m: ProviderMonth): boolean => m.ahvMinor > 0 || m.alvMinor > 0 || m.ahvChargedMinor > 0 || m.alvChargedMinor > 0;

/** Whether an import holds a wage of this month for the person: by its row, else by the months its sums reach over. */
export function holdsMonth(row: YtdRow, month: string): boolean {
  const by = providerMonths(row);
  return by === null ? month <= row.through_month : by.months.some((m) => m.month === month && (m.grossMinor > 0 || paysOrCharges(m)));
}

/** Of the rows of a file, the same. */
const inFile = (p: PersonValues, month: string): boolean => p.months === undefined || [...MONTH_VALUES, 'gross'].some((c) => (p.months!.get(month)?.[c] ?? 0) > 0);

/**
 * The released runs of the months an import covers that hold someone of it (R-L93): the month then counts in both, and a
 * calculation that starts from the import would count it twice. Said, not refused: which of the two is wrong is for a
 * person to say.
 */
function overlapping(realm: PayrollRealm, workspaceId: string, year: number, throughMonth: string, people: readonly PersonValues[]): Record<string, unknown>[] {
  const runs = standingRuns(releasedRuns(realm, workspaceId))
    .filter((r) => r.run_month.startsWith(`${year}-`) && r.run_month <= throughMonth)
    .map((r) => ({ runId: r.id, month: r.run_month, employeeIds: (JSON.parse(r.record_json) as RunRecord).people.map((p) => p.employeeId).filter((id) => people.some((p) => p.employeeId === id && inFile(p, r.run_month))) }))
    .filter((r) => r.employeeIds.length > 0);
  return runs.length === 0 ? [] : [{ code: 'ytd_overlaps_run', throughMonth, runs, hint: 'these months already have a released run in TILL: import the values up to the month before the first of them, or take the run back' }];
}

/** A decimal amount in Rappen; a comma is read as the decimal sign when it is one (`1234,50`). */
function amountOf(raw: string | undefined): number | null | undefined {
  const text = (raw ?? '').replace(/[’`]/g, "'").trim();
  return parseSwissAmount(/^[+-]?[\d']+,\d{1,2}$/.test(text) ? text.replace(',', '.') : text);
}

function decodedBytes(contentBase64: unknown): Buffer | Result {
  if (typeof contentBase64 !== 'string' || contentBase64 === '') return err('invalid_input', { field: 'contentBase64', reason: 'the file, base64' });
  if (contentBase64.length > Math.ceil(MAX_BYTES / 3) * 4) return err('invalid_input', { field: 'contentBase64', reason: `at most ${MAX_BYTES} bytes` });
  const bytes = Buffer.from(contentBase64, 'base64');
  return bytes.toString('base64').replace(/(?<!=)=+$/, '') === contentBase64.replace(/\s/g, '').replace(/(?<!=)=+$/, '') ? bytes : err('invalid_input', { field: 'contentBase64', reason: 'not base64' });
}

/** UTF-8 when the bytes are valid UTF-8, else the Windows code page an older export is written in. */
function encodingOf(bytes: Buffer): (typeof SOURCE_ENCODINGS)[number] {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return 'utf-8';
  } catch {
    return 'windows-1252';
  }
}

/** Which header carries which column: what the caller mapped, else a header of the same name. */
function columnsOf(headers: readonly string[], given: unknown): Record<string, string> | Result {
  if (given !== undefined && (typeof given !== 'object' || given === null || Array.isArray(given))) return err('invalid_input', { field: 'columnMap' });
  const map: Record<string, string> = {};
  for (const [column, header] of Object.entries((given ?? {}) as Record<string, unknown>)) {
    if (!COLUMNS.includes(column)) return err('invalid_input', { field: `columnMap.${column}`, values: COLUMNS });
    if (typeof header !== 'string' || !headers.includes(header)) return err('unmapped_column', { column, header, headers });
    map[column] = header;
  }
  for (const column of COLUMNS) if (map[column] === undefined && headers.includes(column)) map[column] = column;
  const required = map[MONTH_COLUMN] === undefined ? VALUE_COLUMNS : [...VALUE_COLUMNS, ...MONTH_VALUES.filter((c) => c !== 'ahv_base')];
  const missing = required.filter((c) => map[c] === undefined);
  if (missing.length > 0) return err('unmapped_column', { columns: missing, headers, hint: 'columnMap names the header of each column' });
  if (!PERSON_COLUMNS.some((c) => map[c] !== undefined)) return err('unmapped_column', { columns: PERSON_COLUMNS, headers, reason: 'one of these says whose row it is' });
  return map;
}

/** The month a cell names: 2027-03, 03.2027, a day of the month, or its number alone. */
function monthOf(raw: string, year: number): string | null {
  const iso = /^(\d{4})-(\d{1,2})(?:-(\d{1,2}))?$/.exec(raw);
  const swiss = /^(?:(\d{1,2})\.)?(\d{1,2})[./](\d{4})$/.exec(raw);
  const [y, m, day] = iso !== null ? [iso[1], iso[2], iso[3]] : swiss !== null ? [swiss[3], swiss[2], swiss[1]] : /^\d{1,2}$/.test(raw) ? [String(year), raw] : [];
  const month = `${y}-${String(m).padStart(2, '0')}`;
  return MONTH.test(month) && (day === undefined || isCalendarDay(`${month}-${day.padStart(2, '0')}`)) ? month : null;
}

/** The rows of the file as year values per person, or every problem of the file at once. */
function readPeople(ctx: WorkspaceContext, rows: readonly ParsedRow[], map: Readonly<Record<string, string>>, year: number, throughMonth: string): { people: PersonValues[]; total: Values | null } | Result {
  const find = peopleByNumbers(ctx);
  const valueColumns = [...VALUE_COLUMNS, ...FURTHER_COLUMNS].filter((c) => map[c] !== undefined);
  const cell = (row: ParsedRow, column: string): string => (map[column] === undefined ? '' : (row[map[column]!] ?? '').trim());
  const people = new Map<string, PersonValues>();
  const byMonth = map[MONTH_COLUMN] !== undefined;
  const required: readonly string[] = byMonth ? [...VALUE_COLUMNS, ...MONTH_VALUES] : VALUE_COLUMNS;
  const months = new Map<string, Map<string, { values: Values; line: number }>>();
  const problems: Record<string, unknown>[] = [];
  let total: Values | null = null;
  rows.forEach((row, i) => {
    const line = i + 2;
    const values: Values = {};
    for (const c of valueColumns) {
      const amount = amountOf(cell(row, c));
      if (amount === null || (amount !== undefined && amount < 0)) problems.push({ line, column: c, reason: amount === null ? 'not an amount' : 'a positive amount; what was given back later comes off the month it was charged for' });
      else if (amount === undefined && required.includes(c)) problems.push({ line, column: c, reason: 'empty' });
      else if (amount !== undefined) values[c] = amount;
    }
    // Within the year a month can be charged more than it paid (a catch-up, a ceiling); the year up to it cannot.
    if (!byMonth) for (const [whole, part] of NOT_SMALLER) if (values[whole] !== undefined && values[part] !== undefined && values[whole]! < values[part]!) problems.push({ line, column: whole, reason: `not smaller than ${part}` });
    const nobody = PERSON_COLUMNS.every((c) => cell(row, c) === '') || PERSON_COLUMNS.some((c) => /^(total|summe|gesamt)/i.test(cell(row, c)));
    if (nobody) {
      // The last row of an export is often its own total: that is a control sum, not a person.
      if (i === rows.length - 1 && Object.values(row).some((v) => /^(total|summe|gesamt)/i.test(v.trim()))) total = values;
      else problems.push({ line, reason: 'names no person' });
      return;
    }
    const ahv = cell(row, 'ahv_nr');
    const hits = [ahv === '' ? null : find.byAhv(normaliseAhv(ahv) ?? ahv), cell(row, 'personnel_number') === '' ? null : find.byNumber(cell(row, 'personnel_number')), cell(row, 'employee_id') === '' ? null : find.byId(cell(row, 'employee_id'))].filter((h) => h !== null);
    const person = hits[0];
    if (person === undefined || hits.some((h) => h === undefined || h.id !== person.id)) problems.push({ line, reason: hits.every((h) => h === undefined) ? 'nobody in the book has this number' : 'the numbers of this row name different people' });
    else if (byMonth) {
      const month = monthOf(cell(row, MONTH_COLUMN), year);
      const own = months.get(person.id) ?? new Map<string, { values: Values; line: number }>();
      if (month === null || month.slice(0, 4) !== String(year) || month > throughMonth) problems.push({ line, column: MONTH_COLUMN, reason: `a month from ${year}-01 to ${throughMonth}, written like ${year}-03, 03.${year} or 3` });
      else if (own.has(month)) problems.push({ line, employeeId: person.id, month, reason: 'this person has two rows for the month; add them up in the file' });
      else own.set(month, { values, line });
      months.set(person.id, own);
      if (!people.has(person.id)) people.set(person.id, { employeeId: person.id, name: person.name, values: {} });
    } else if (people.has(person.id)) problems.push({ line, employeeId: person.id, reason: 'this person has two rows; add them up in the file' });
    else people.set(person.id, { employeeId: person.id, name: person.name, values });
  });
  for (const [employeeId, own] of months) {
    const inOrder = [...own].sort(([a], [b]) => (a < b ? -1 : 1));
    // Only on rows that can all be read: a missing amount would make the others look wrong too.
    if (problems.length === 0 || problems.every((p) => p.month !== undefined)) problems.push(...monthProblems(ctx, employeeId, inOrder));
    const values: Values = {};
    for (const [, r] of inOrder) for (const [c, v] of Object.entries(r.values)) values[c] = (values[c] ?? 0) + v;
    people.set(employeeId, { ...people.get(employeeId)!, values, months: new Map(inOrder.map(([m, r]) => [m, r.values])) });
  }
  if (problems.length > 0) return err('ytd_rows_invalid', { problems: problems.slice(0, 50), count: problems.length });
  return { people: [...people.values()], total };
}

/** What the months of one person cannot be: more charged up to a month than was paid, or an ALV wage nobody can place. */
function monthProblems(ctx: WorkspaceContext, employeeId: string, rows: readonly (readonly [string, { readonly values: Values; readonly line: number }])[]): Record<string, unknown>[] {
  const problems: Record<string, unknown>[] = [];
  const references = referenceMonthsOf(ctx, employeeId).months;
  const upTo: Values = {};
  const over = new Set<string>();
  for (const [month, { values, line }] of rows) {
    for (const [c, v] of Object.entries(values)) upTo[c] = (upTo[c] ?? 0) + v;
    for (const [whole, part] of [['ahv_gross', 'ahv_base'], ['alv_gross', 'alv_base']] as const) {
      if (over.has(part) || (upTo[whole] ?? 0) >= (upTo[part] ?? 0)) continue;
      over.add(part);
      problems.push({ line, column: part, month, reason: `more was charged from January up to this month than ${whole} holds` });
    }
    const after = values.ahv_gross_after;
    if (after !== undefined && after > (values.ahv_gross ?? 0)) problems.push({ line, column: 'ahv_gross_after', month, reason: 'not more than ahv_gross' });
    // After the reference age only pay for work before it is ALV wage: the row has to say which part that is.
    else if (references.length > 0 && references.every((r) => month > r) && (values.alv_gross ?? 0) > (after === undefined ? 0 : (values.ahv_gross ?? 0) - after)) {
      problems.push({ line, column: 'alv_gross', month, reason: 'after the reference age only pay for work before it is ALV wage: give 0.00, or the part earned after it in ahv_gross_after' });
    }
  }
  return problems;
}

/** The control sums: those given and the total row of the file. Each that is there must equal what the rows add up to. */
function refuseMismatch(sums: Values, given: unknown, total: Values | null): Result | null {
  const checks: [string, Values][] = [];
  if (given !== undefined) {
    if (typeof given !== 'object' || given === null || Array.isArray(given)) return err('invalid_input', { field: 'controlSums' });
    for (const [k, v] of Object.entries(given)) {
      if (!(k in sums)) return err('invalid_input', { field: `controlSums.${k}`, values: Object.keys(sums) });
      if (!Number.isSafeInteger(v)) return err('invalid_input', { field: `controlSums.${k}`, reason: 'an amount in Rappen' });
    }
    checks.push(['controlSums', given as Values]);
  }
  if (total !== null) checks.push(['file', total]);
  const wrong = checks.flatMap(([source, control]) => Object.entries(control).filter(([k, v]) => v !== sums[k]).map(([column, v]) => ({ source, column, controlMinor: v, sumMinor: sums[column], diffMinor: sums[column]! - v })));
  return wrong.length === 0 ? null : err('ytd_mismatch', { differences: wrong });
}

/** `payroll_ytd_import`: preview, and with `confirm` the write, of one file; or the replacement or withdrawal of an import. */
export function payrollYtdImport(ctx: WorkspaceContext, input: YtdImportInput): Result {
  const held = ctx.capabilities.assert('hr.sensitive');
  if (!held.ok) return held;
  if (!Number.isInteger(input.year) || input.year < 2000 || input.year > 2100) return err('invalid_input', { field: 'year' });
  const reason = textOrNull(input.reason);
  if (input.withdraw === true) {
    if (input.replaces === undefined) return err('invalid_input', { field: 'replaces', reason: 'a withdrawal names the import it takes back' });
    if (input.contentBase64 !== undefined) return err('invalid_input', { field: 'contentBase64', reason: 'a withdrawal brings no file' });
    return withdrawImport(ctx, input, reason);
  }
  const { throughMonth } = input;
  if (typeof throughMonth !== 'string' || !MONTH.test(throughMonth) || !throughMonth.startsWith(`${input.year}-`)) return err('invalid_input', { field: 'throughMonth', reason: 'the last month the values hold, YYYY-MM of the year' });
  if (input.encoding !== undefined && !isSourceEncoding(input.encoding)) return err('invalid_input', { field: 'encoding', values: SOURCE_ENCODINGS });
  if (input.fileName !== undefined && (typeof input.fileName !== 'string' || input.fileName.length > 200)) return err('invalid_input', { field: 'fileName' });
  const bytes = decodedBytes(input.contentBase64);
  if (!Buffer.isBuffer(bytes)) return bytes;
  const parsed = parseGenericCsv(bytes, { encoding: input.encoding ?? encodingOf(bytes) });
  if ('ok' in parsed || parsed.rows.length === 0) return err('no_rows', { reason: 'the file holds no row' });
  const map = columnsOf(parsed.headers, input.columnMap);
  if (isResult(map)) return map;
  const read = readPeople(ctx, parsed.rows, map, input.year, throughMonth);
  if (isResult(read)) return read;
  if (read.people.length === 0) return err('no_rows', { reason: 'the file holds no person' });
  const sums: Values = {};
  for (const p of read.people) for (const [c, v] of Object.entries(p.values)) sums[c] = (sums[c] ?? 0) + v;
  const mismatch = refuseMismatch(sums, input.controlSums, read.total);
  if (mismatch !== null) return mismatch;
  const byMonth = map[MONTH_COLUMN] !== undefined;
  if (input.asked !== undefined && (typeof input.asked !== 'object' || input.asked === null || Array.isArray(input.asked))) return err('invalid_input', { field: 'asked', reason: 'true or false by employee id' });
  for (const [id, said] of Object.entries(input.asked ?? {})) {
    if (typeof said !== 'boolean' || !byMonth || !read.people.some((p) => p.employeeId === id)) return err('invalid_input', { field: `asked.${id}`, reason: 'true or false, for a person of a file by month' });
  }
  const sha256 = createHash('sha256').update(bytes).digest('hex');

  return realmWrite(
    ctx,
    'payroll_ytd_import',
    input as unknown as Record<string, unknown>,
    (realm, audit) => {
      ensureWagetypeSeed(ctx, realm, audit);
      const now = standing(allRows(realm, ctx.workspaceId));
      const old = input.replaces === undefined ? undefined : replaceable(now.files, input);
      if (isResult(old)) return old;
      const taken = now.people.filter((r) => r.year === input.year && r.import_id !== old?.id && read.people.some((p) => p.employeeId === r.employee_id));
      if (taken.length > 0) return err('ytd_already_imported', { year: input.year, importIds: [...new Set(taken.map((r) => r.import_id))], employeeIds: taken.map((r) => r.employee_id), hint: 'name the import in replaces to correct it' });
      const questions = byMonth ? questionsOf(ctx, realm, input, throughMonth, read.people) : null;
      if (isResult(questions)) return questions;
      const warnings = [
        ...overlapping(realm, ctx.workspaceId, input.year, throughMonth, read.people),
        ...(questions === null && throughMonth < `${input.year}-12` ? [{ code: 'ytd_needs_months', hint: `these are sums of the year: a payroll that starts within ${input.year} needs a row for each person and month (column month, with ahv_gross, ahv_base, alv_gross and alv_base)` }] : []),
        ...(questions === null || questions.missing.length === 0 ? [] : [{ code: 'ytd_missing', people: questions.missing, hint: 'employed in these months and no row in the file: the runs of the year wait for them (0.00 where nothing was paid)' }]),
        ...(questions === null || questions.waiverMissing.length === 0 ? [] : [{ code: 'ytd_waiver_missing', people: questions.waiverMissing, hint: 'charged on the whole wage after the reference age, and the book holds no waiver of the allowance: enter it (payroll_person_pay_set, ahv_waiver) if they waived it, else the first run gives it back' }]),
      ];
      const answer = {
        year: input.year,
        throughMonth,
        people: read.people.map((p) => ({ employeeId: p.employeeId, name: p.name, ...valuesView(p.values), ...monthsView(p.months === undefined ? undefined : Object.fromEntries(p.months)) })),
        sums: valuesView(sums),
        // Whether anything outside the rows confirmed their sum.
        controlled: read.total !== null || input.controlSums !== undefined,
        columnMap: map,
        sha256,
        ...(old === undefined ? {} : { replaces: old.id }),
        realm: realm.kind,
        ...(questions === null ? {} : { employments: questions.employments, askedMissing: questions.askedMissing }),
        ...(warnings.length === 0 ? {} : { warnings }),
      };
      if (input.confirm !== true) return ok({ preview: true, ...answer });
      if (questions !== null && questions.askedMissing.length > 0) return err('ytd_asked_missing', { people: questions.askedMissing, hint: 'their wage is within the small-wage limit and contributions were taken: say for each in asked whether they had asked for them (true or false)' });
      if (questions !== null && input.employmentsConfirmed !== true) return err('employments_unconfirmed', { employments: questions.employments, hint: 'look at the employments of these months, correct them first where they are wrong (hr_employments_set), then send employmentsConfirmed: true' });
      const importId = ctx.ids.next('psh_ytd');
      const common = { import_id: importId, year: input.year, through_month: throughMonth, sha256 };
      insertRow(ctx, realm, TABLE, { ...common, id: importId, record: 'file', file_name: input.fileName ?? null, content_base64: bytes.toString('base64'), column_map_json: JSON.stringify(map), replaces_id: old?.id ?? null, withdrawn: 0, reason });
      for (const p of read.people) {
        const further = {
          ...Object.fromEntries(Object.entries(p.values).filter(([c]) => (FURTHER_COLUMNS as readonly string[]).includes(c))),
          ...(p.months === undefined ? {} : { months: Object.fromEntries(p.months), ...(input.asked?.[p.employeeId] === undefined ? {} : { asked: input.asked[p.employeeId] }) }),
        };
        insertRow(ctx, realm, TABLE, {
          ...common, id: ctx.ids.next('psh_ytd'), record: 'person', employee_id: p.employeeId, gross_minor: p.values.gross, ahv_base_minor: p.values.ahv_base, deductions_minor: p.values.deductions,
          values_json: Object.keys(further).length === 0 ? null : JSON.stringify(further), withdrawn: 0,
        });
      }
      audit.record('payroll_ytd', importId, old === undefined ? 'imported' : 'replaced');
      // The confirmation is kept as who said it and when: the import writes no employment, so nothing can contradict the list.
      if (questions !== null) audit.record('payroll_ytd', importId, 'employments_confirmed');
      return ok({ importId, ...answer });
    },
    { preview: input.confirm !== true },
  );
}

interface Questions {
  /** Every employment of the people of the file, as the book has it. */
  readonly employments: readonly Record<string, unknown>[];
  readonly askedMissing: readonly { readonly employeeId: string; readonly name: string }[];
  readonly missing: readonly { readonly employeeId: string; readonly name: string; readonly months: readonly string[] }[];
  readonly waiverMissing: readonly { readonly employeeId: string; readonly name: string }[];
}

const FREIBETRAG = 'ahv.freibetrag_month';

/** What the months of a provider leave open: what no file says, and which months nobody gave a row for. */
function questionsOf(ctx: WorkspaceContext, realm: PayrollRealm, input: YtdImportInput, throughMonth: string, people: readonly PersonValues[]): Questions | Result {
  const { year } = input;
  const statutory = [...SMALL_WAGE_KEYS, FREIBETRAG].map((key) => ({ key, year, value: statutoryIn(ctx, realm, { key, year, asOf: `${year}-12-31` })?.value }));
  const gone = statutory.find((v) => v.value === undefined);
  if (gone !== undefined) return err('statutory_value_missing', { key: gone.key, year });
  const choices = yearChoicesOf(ctx, realm, year);
  const liable = (birthDate: string | null): boolean => birthDate === null || liableInYear({ statutory }, year, birthDate);
  const within = (p: PersonValues): boolean => liable(referenceMonthsOf(ctx, p.employeeId).birthDate) && p.values.ahv_gross! <= smallWageLimit({ statutory, month: throughMonth }, choices, referenceMonthsOf(ctx, p.employeeId).birthDate);
  const askedMissing = people.filter((p) => input.asked?.[p.employeeId] === undefined && p.values.ahv_base! + p.values.alv_base! > 0 && within(p)).map(({ employeeId, name }) => ({ employeeId, name }));
  const months = monthsBetween(`${year}-01`, throughMonth);
  const held = new Set(standingRuns(releasedRuns(realm, ctx.workspaceId)).map((r) => r.run_month));
  const employments: Record<string, unknown>[] = [];
  const missing: { employeeId: string; name: string; months: string[] }[] = [];
  for (const p of bookPeople(ctx)) {
    const own = people.find((x) => x.employeeId === p.id);
    if (own !== undefined) employments.push({ employeeId: p.id, name: p.name, ...(p.state.employments === null ? { question: 'earlier_employment', known: p.state.known, waiting: p.state.waiting } : { employments: p.state.employments }) });
    const { birthDate } = referenceMonthsOf(ctx, p.id);
    if (p.state.employments === null || goneWithoutDay(p) || !liable(birthDate)) continue;
    const days = insuranceDays(p.state.employments, year);
    const open = months.filter((m, i) => days[i]! > 0 && !held.has(m) && own?.months?.has(m) !== true);
    if (open.length > 0) missing.push({ employeeId: p.id, name: p.name, months: open });
  }
  const allowance = minorOf(statutory.find((v) => v.key === FREIBETRAG)!.value!);
  // After the reference age more was charged than the wage less the allowance: with a waiver, which the book does not hold.
  const waiverMissing = people.filter((p) => {
    const reference = referenceMonthsOf(ctx, p.employeeId).months;
    const last = [...reference].sort().pop();
    if (last === undefined || activeWaiver(personPayRows(realm, ctx.workspaceId, p.employeeId), `${throughMonth}-28`) !== undefined) return false;
    const after = [...p.months!].filter(([m, v]) => m > last && v.ahv_gross! > 0);
    const earned = after.reduce((n, [, v]) => n + (v.ahv_gross_after ?? v.ahv_gross!), 0);
    // What was earned before the age is charged in full, whenever it is paid.
    const charged = after.reduce((n, [, v]) => n + v.ahv_base! - (v.ahv_gross! - (v.ahv_gross_after ?? v.ahv_gross!)), 0);
    return charged > Math.max(0, earned - allowance * after.length);
  }).map(({ employeeId, name }) => ({ employeeId, name }));
  return { employments, askedMissing, missing, waiverMissing };
}

/** The standing import a new one or a withdrawal names, or the refusal. */
function replaceable(files: readonly YtdRow[], input: YtdImportInput): YtdRow | Result {
  const old = files.find((f) => f.id === input.replaces);
  if (old === undefined) return err('not_found', { field: 'replaces', reason: 'an import that stands' });
  return old.year === input.year ? old : err('invalid_input', { field: 'year', reason: 'the year of the import it replaces', importYear: old.year });
}

function withdrawImport(ctx: WorkspaceContext, input: YtdImportInput, reason: string | null): Result {
  return realmWrite(
    ctx,
    'payroll_ytd_import',
    input as unknown as Record<string, unknown>,
    (realm, audit) => {
      const old = replaceable(standing(allRows(realm, ctx.workspaceId)).files, input);
      if (isResult(old)) return old;
      if (input.confirm !== true) return ok({ preview: true, withdraws: old.id, year: old.year });
      const id = ctx.ids.next('psh_ytd');
      insertRow(ctx, realm, TABLE, { id, record: 'file', import_id: id, year: old.year, through_month: old.through_month, sha256: old.sha256, replaces_id: old.id, withdrawn: 1, reason });
      audit.record('payroll_ytd', old.id, 'withdrawn');
      return ok({ withdrawn: old.id, year: old.year, realm: realm.kind });
    },
    { preview: input.confirm !== true },
  );
}

const camel = (c: string): string => `${c.replace(/_(\w)/g, (_, x: string) => x.toUpperCase())}Minor`;
const valuesView = (v: Values): Record<string, number> => Object.fromEntries(Object.entries(v).map(([c, n]) => [camel(c), n]));

const monthsView = (months: Readonly<Record<string, Values>> | undefined): Record<string, unknown> => (months === undefined ? {} : { months: Object.entries(months).map(([month, v]) => ({ month, ...valuesView(v) })) });

/** `list_payroll_ytd`: the year values that stand, per import and person; one import by its id with its file. */
export function listPayrollYtd(ctx: WorkspaceContext, input: { readonly year?: number; readonly importId?: string; readonly history?: boolean }): Result {
  const held = ctx.capabilities.assert('hr.sensitive');
  if (!held.ok) return held;
  if (input.year !== undefined && !Number.isInteger(input.year)) return err('invalid_input', { field: 'year' });
  return realmRead(ctx, (realm) => {
    const rows = realm === null ? [] : allRows(realm, ctx.workspaceId);
    if (input.importId !== undefined && !rows.some((r) => r.record === 'file' && r.id === input.importId)) return err('not_found', { field: 'importId' });
    const stands = new Set(standing(rows).files.map((f) => f.id));
    const files = rows.filter((r) => r.record === 'file' && (input.importId === undefined ? input.history === true || stands.has(r.id) : r.id === input.importId) && (input.year === undefined || r.year === input.year));
    const { byId } = peopleByNumbers(ctx);
    return ok({
      imports: files.map((f) => ({
        importId: f.id,
        year: f.year,
        throughMonth: f.through_month,
        stands: stands.has(f.id),
        fileName: f.file_name,
        sha256: f.sha256,
        ...(f.replaces_id === null ? {} : { replaces: f.replaces_id }),
        ...(f.withdrawn === 1 ? { withdrawn: true } : {}),
        ...(f.reason === null ? {} : { reason: f.reason }),
        by: f.created_by,
        at: f.created_at,
        people: rows.filter((r) => r.record === 'person' && r.import_id === f.id).map((r) => {
          const { months, asked, ...further } = storedValues(r);
          return {
            employeeId: r.employee_id,
            name: byId(r.employee_id!)?.name ?? null,
            ...valuesView({ gross: r.gross_minor!, ahv_base: r.ahv_base_minor!, deductions: r.deductions_minor!, ...further }),
            ...(asked === undefined ? {} : { asked }),
            ...monthsView(months),
          };
        }),
        ...(input.importId === undefined || f.content_base64 === null ? {} : { contentBase64: f.content_base64, columnMap: JSON.parse(f.column_map_json!) as Record<string, string> }),
      })),
    });
  });
}
