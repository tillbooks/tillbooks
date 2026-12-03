/**
 * Q04 lo-emp-ref-age: THE AHV REFERENCE AGE BY BIRTH YEAR AND SEX (AHV 21), a dated statutory table.
 *
 * Source: https://www.bsv.admin.ch/de/ahv-21 (Bundesamt für Sozialversicherungen, AHV 21, in force since
 * 1 January 2024). Source fetched 24.11.2026 by the night-12 research (claim ch-ref-age,
 * `docs/ux/benchmarks/_research-lohn-raw.md`). Tag: VERIFIED on 25.11.2026 by the area-12 critic against
 * the BSV and the ESTV (every row, the 1960-and-earlier women's age of 64 before AHV 21 included).
 *
 * The values are data, never constants in logic: `referenceAgeFor` reads the shipped rows below, and a
 * workspace overrides them through the setting `statutory.reference_age` (a JSON list of rows of the same
 * shape; empty means the shipped table). An override row wins over a shipped row for the same sex and year.
 */

export type Sex = 'f' | 'm';

export interface ReferenceAgeRow {
  readonly sex: Sex;
  /** First birth year the row covers (inclusive); null is open towards the past. */
  readonly fromYear: number | null;
  /** Last birth year the row covers (inclusive); null is open towards the future. */
  readonly toYear: number | null;
  readonly years: number;
  readonly months: number;
}

export interface ReferenceAgeTable {
  /** The day the rule took effect (AHV 21). */
  readonly validFrom: string;
  readonly source: string;
  readonly fetched: string;
  readonly tag: 'VERIFIED' | 'PARTIAL' | 'UNVERIFIED';
  /** The day the table was last verified against the source. */
  readonly verified: string;
  readonly rows: readonly ReferenceAgeRow[];
}

export const REFERENCE_AGE_TABLE: ReferenceAgeTable = {
  validFrom: '2024-01-01',
  source: 'https://www.bsv.admin.ch/de/ahv-21',
  fetched: '2026-11-24 (night-12 research)',
  tag: 'VERIFIED',
  verified: '2026-11-25',
  rows: [
    { sex: 'f', fromYear: null, toYear: 1960, years: 64, months: 0 },
    { sex: 'f', fromYear: 1961, toYear: 1961, years: 64, months: 3 },
    { sex: 'f', fromYear: 1962, toYear: 1962, years: 64, months: 6 },
    { sex: 'f', fromYear: 1963, toYear: 1963, years: 64, months: 9 },
    { sex: 'f', fromYear: 1964, toYear: null, years: 65, months: 0 },
    { sex: 'm', fromYear: null, toYear: null, years: 65, months: 0 },
  ],
};

function isRow(v: unknown): v is ReferenceAgeRow {
  if (typeof v !== 'object' || v === null) return false;
  const r = v as Record<string, unknown>;
  const yearOk = (y: unknown): boolean => y === null || y === undefined || (Number.isInteger(y) && (y as number) >= 1900 && (y as number) <= 2100);
  return (
    (r.sex === 'f' || r.sex === 'm') &&
    yearOk(r.fromYear) &&
    yearOk(r.toYear) &&
    Number.isInteger(r.years) && (r.years as number) >= 50 && (r.years as number) <= 75 &&
    Number.isInteger(r.months) && (r.months as number) >= 0 && (r.months as number) <= 11
  );
}

/** Parse the `statutory.reference_age` override: null for empty, `invalid` for a value that is not a row list. */
export function parseReferenceAgeOverride(raw: string): readonly ReferenceAgeRow[] | null | 'invalid' {
  if (raw.trim() === '') return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed) || !parsed.every(isRow)) return 'invalid';
    return parsed.map((r: ReferenceAgeRow) => ({ sex: r.sex, fromYear: r.fromYear ?? null, toYear: r.toYear ?? null, years: r.years, months: r.months }));
  } catch {
    return 'invalid';
  }
}

function covers(row: ReferenceAgeRow, sex: Sex, year: number): boolean {
  return row.sex === sex && (row.fromYear === null || year >= row.fromYear) && (row.toYear === null || year <= row.toYear);
}

/** Add whole years and months to a `YYYY-MM-DD`, clamped to the month's last day. */
export function addYearsMonths(date: string, years: number, months: number): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const total = (y + years) * 12 + (m - 1) + months;
  const ny = Math.floor(total / 12);
  const nm = (total % 12) + 1;
  const last = new Date(Date.UTC(ny, nm, 0)).getUTCDate();
  return `${String(ny).padStart(4, '0')}-${String(nm).padStart(2, '0')}-${String(Math.min(d, last)).padStart(2, '0')}`;
}

export interface ReferenceAge {
  readonly years: number;
  readonly months: number;
  /** The day the reference age is reached. */
  readonly date: string;
  /** Its month (`YYYY-MM`); the Freibetrag and the end of ALV start the month after. */
  readonly month: string;
  readonly source: 'shipped' | 'workspace';
}

/** The reference age of a person, override rows first; null when no row covers the sex and year. */
export function referenceAgeFor(birthDate: string, sex: Sex, override: readonly ReferenceAgeRow[] | null): ReferenceAge | null {
  const year = Number(birthDate.slice(0, 4));
  const own = override?.find((r) => covers(r, sex, year));
  const row = own ?? REFERENCE_AGE_TABLE.rows.find((r) => covers(r, sex, year));
  if (row === undefined) return null;
  const date = addYearsMonths(birthDate, row.years, row.months);
  return { years: row.years, months: row.months, date, month: date.slice(0, 7), source: own === undefined ? 'shipped' : 'workspace' };
}
