/**
 * The MWST filing calendar: which periods a book files in a year, and in which of them a day lies. A leaf: it reads the method eras
 * and the recorded rhythm and nothing else of the VAT core, so the ledger may ask it too (`src/core/ledger/readyReturn.ts`).
 */

import type { WorkspaceContext } from '../context.js';
import { methodsGoverning } from './saldoGenerations.js';
import { taxedByFlatRate } from './flatRate.js';
import { fixedPattern } from '../text/pattern.js';

/** A filing period's label: `YYYY-Mnn`, `YYYY-Qn`, `YYYY-Hn` or `YYYY-Y`. The one pattern (engine and tool schemas). */
export const VAT_PERIOD_LABEL_PATTERN = '^\\d{4}-(M(0[1-9]|1[0-2])|Q[1-4]|H[12]|Y)$';
/** A label as a sentence says it: «Q3/2026», «07/2026» for a month, «2026» for the year (the Studio's `periodTitle`). */
export function vatPeriodTitle(label: string): string {
  const [year, part = ''] = label.split('-') as [string, string?];
  return part === 'Y' ? year : `${part.replace('M', '')}/${year}`;
}
export const VAT_PERIOD_LABEL_EXPECTED = 'YYYY-Mnn, YYYY-Qn, YYYY-Hn or YYYY-Y';

export const YEAR_RE = /^\d{4}$/;
/** `YYYY-Qn` (quarterly, effektiv), `YYYY-Hn` (semi-annual, Saldo), and with a grant `YYYY-Mnn` or `YYYY-Y` (US-A07.18). */
const PERIOD_LABEL_RE = fixedPattern(VAT_PERIOD_LABEL_PATTERN);

export interface VatPeriod {
  label: string;
  periodStart: string;
  periodEnd: string;
  months: string[];
  filed: boolean;
}

// --- the recorded rhythm (US-A07.18; written in `filingRhythm.ts`) ---

/** `statutory` is what MWSTG Art. 35 Abs. 1 says for the method: quarterly, half-yearly under Saldo. */
export type VatFilingRhythm = 'statutory' | 'monthly' | 'annual';
export const VAT_FILING_RHYTHMS: readonly VatFilingRhythm[] = ['statutory', 'monthly', 'annual'];

export interface RhythmRow {
  readonly validFrom: string;
  readonly rhythm: VatFilingRhythm;
}

/** The rhythm in force on `day`: the last recorded row that starts on or before it. */
export function filingRhythmOn(ctx: WorkspaceContext, day: string): RhythmRow | null {
  const row = ctx.store.db
    .prepare('SELECT valid_from AS validFrom, rhythm FROM vat_filing_rhythm WHERE workspace_id = ? AND valid_from <= ? ORDER BY rowid DESC LIMIT 1')
    .get(ctx.workspaceId, day) as RhythmRow | undefined;
  return row ?? null;
}

const two = (n: number): string => String(n).padStart(2, '0');

/**
 * The labels a method files in `year`. Read per quarter, because every change starts with one; the annual rhythm at
 * 1 January alone. Saldo has no monthly return, so a book that left the effektiv method files its halves again.
 */
export function rhythmLabels(ctx: WorkspaceContext, year: string, method: 'effektiv' | 'saldo'): string[] {
  const at = (month: number): VatFilingRhythm => filingRhythmOn(ctx, `${year}-${two(month)}-01`)?.rhythm ?? 'statutory';
  if (at(1) === 'annual') return [`${year}-Y`];
  if (taxedByFlatRate(method)) return [`${year}-H1`, `${year}-H2`];
  return [1, 2, 3, 4].flatMap((q) => {
    const first = (q - 1) * 3 + 1;
    return at(first) === 'monthly' ? [0, 1, 2].map((i) => `${year}-M${two(first + i)}`) : [`${year}-Q${q}`];
  });
}

// --- the calendar ---

/** The last day of `YYYY-MM`, as an ISO day. */
function endOfMonth(year: number, month: number): string {
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return `${year}-${String(month).padStart(2, '0')}-${String(last).padStart(2, '0')}`;
}

/**
 * The first calendar year a Swiss MWST return can cover. The Mehrwertsteuer replaced the
 * Warenumsatzsteuer on 1 January 1995 (Verordnung über die Mehrwertsteuer of 22 June 1994, in force
 * 1.1.1995; the MWSTG of 1999 and of 2009 followed it), so a VAT period, a VAT export or a filing
 * seal for 1994 or earlier names a return that never existed. Every A07 label and every `export_vat`
 * period is refused below this year (critic L1, 14.10.2026).
 */
export const MWST_FIRST_YEAR = 1995;

/** True for a four-digit year inside the MWST era (`MWST_FIRST_YEAR` onwards). */
export function isMwstYear(year: string): boolean {
  return YEAR_RE.test(year) && Number(year) >= MWST_FIRST_YEAR;
}

/**
 * The months a period label spans, or null when the label is malformed or lies before the MWST era.
 * The months carry the year EXACTLY as the label wrote it: rebuilding it through `Number` dropped the
 * zero padding (`0999-Q1` became `999-01`), which is how a garbled month reached `vat_mark_filed`'s
 * answer and a TypeError reached `export_vat` (critic L1).
 */
export function monthsOfVatPeriod(label: string): string[] | null {
  const m = PERIOD_LABEL_RE.exec(label ?? '');
  if (m === null) return null;
  const [year, tag] = (m[0] as string).split('-') as [string, string];
  if (!isMwstYear(year)) return null;
  const span = { M: 1, Q: 3, H: 6, Y: 12 }[tag[0] as 'M' | 'Q' | 'H' | 'Y'];
  const first = tag === 'Y' ? 1 : (Number(tag.slice(1)) - 1) * span + 1;
  const months: string[] = [];
  for (let i = 0; i < span; i += 1) {
    months.push(`${year}-${String(first + i).padStart(2, '0')}`);
  }
  return months;
}

export function periodOf(label: string): VatPeriod | null {
  const months = monthsOfVatPeriod(label);
  if (months === null) return null;
  const year = Number(label.slice(0, 4));
  const firstMonth = Number((months[0] as string).slice(5));
  const lastMonth = Number((months[months.length - 1] as string).slice(5));
  return {
    label,
    periodStart: `${year}-${String(firstMonth).padStart(2, '0')}-01`,
    periodEnd: endOfMonth(year, lastMonth),
    months,
    filed: false,
  };
}

/** A filing period of a year's calendar, with the method it is filed under. */
export interface FilingPeriod {
  label: string;
  method: 'effektiv' | 'saldo';
}

/**
 * The part of a statutory period that a mid-year method switch cut off (MWSTV Art. 81 Abs. 2): the
 * label it belonged to, the method that governed it, and the days it covers. TILL computes it
 * (`vat_return` by these dates; eCH-0217 with `periodDeviationApproved`) but does not seal it.
 */
export interface SwitchYearStub {
  label: string;
  method: 'effektiv' | 'saldo';
  periodStart: string;
  periodEnd: string;
}

/** A label's first and last day, from its months. */
export function labelSpan(label: string): { start: string; end: string } {
  const p = periodOf(label) as VatPeriod;
  return { start: p.periodStart, end: p.periodEnd };
}

/**
 * The periods a book FILES in `year` (an MWST-era `YYYY`), derived from the METHOD ERAS that govern
 * that year, not from today's method and not from the 01.01 method alone (critic R3-M1, 14.10.2026).
 *
 * MWSTG Art. 35 Abs. 1 ties the frequency to the method: quarterly, half-yearly under Saldo, unless the
 * ESTV granted another one (US-A07.18, `rhythmLabels`). Art. 37
 * Abs. 4 puts an ordinary switch at the start of a Steuerperiode, so most years have one method and its
 * four quarters or two half-years. MWSTV Art. 81 Abs. 2 (AS 2024 485, in force 1.1.2025) also lets a
 * Saldo filer switch to the effektiv method on the day the ESTV adjusts a Saldosteuersatz, inside the
 * year. Then each method files its own statutory periods that lie WHOLLY inside its era: a switch on
 * 01.07 gives H1 (Saldo), Q3 and Q4 (effektiv). A statutory period the switch CUTS (01.10 under Saldo
 * cuts H2 to July to September) is a `stub`: no label of either calendar covers exactly its days, so it
 * is not a filing period here. TILL computes it by dates but does not seal it (A07 names the gap).
 *
 * `method` is the method of 01.01 (what a year-level reader shows). `needsConfig` (the stored method)
 * when no era of the year has an effektiv or Saldo method to derive periods from.
 *
 * The ONE source for "is this label a filing period": `vat_periods` lists `periods`, `vat_mark_filed`
 * refuses anything else (`switch_year_stub_not_modelled` for a label touching a stub,
 * `not_a_filing_period` otherwise), and `export_vat` marks anything else the same way.
 */
export function filingPeriodsOfYear(
  ctx: WorkspaceContext,
  year: string,
):
  | {
      method: 'effektiv' | 'saldo';
      labels: string[];
      periods: FilingPeriod[];
      stubs: SwitchYearStub[];
      switchYear: boolean;
      boundaries: MethodBoundary[];
    }
  | { needsConfig: string } {
  const yearStart = `${year}-01-01`;
  const yearEnd = `${year}-12-31`;
  // The eras clipped to the year, adjacent eras of one method merged (a timing change is not a
  // calendar change).
  const segments: { method: string; from: string; to: string }[] = [];
  for (const e of methodsGoverning(ctx, yearStart, yearEnd)) {
    const from = e.validFrom < yearStart ? yearStart : e.validFrom;
    const to = e.validTo === null || e.validTo > yearEnd ? yearEnd : e.validTo;
    const last = segments[segments.length - 1];
    if (last !== undefined && last.method === e.method) last.to = to;
    else segments.push({ method: e.method, from, to });
  }
  const filed = segments.filter((g) => g.method === 'effektiv' || taxedByFlatRate(g.method));
  const first = segments[0];
  if (filed.length === 0 || first === undefined) return { needsConfig: first?.method ?? 'none' };

  const periods: FilingPeriod[] = [];
  const stubs: SwitchYearStub[] = [];
  for (const g of filed) {
    const method = g.method as 'effektiv' | 'saldo';
    for (const label of rhythmLabels(ctx, year, method)) {
      const span = labelSpan(label);
      if (span.end < g.from || span.start > g.to) continue; // outside this era
      if (span.start >= g.from && span.end <= g.to) periods.push({ label, method });
      else stubs.push({ label, method, periodStart: span.start > g.from ? span.start : g.from, periodEnd: span.end < g.to ? span.end : g.to });
    }
  }
  const head = (first.method === 'effektiv' || taxedByFlatRate(first.method) ? first.method : filed[0]!.method) as 'effektiv' | 'saldo';
  // Every day inside the year where the method changes (a timing-only boundary merged away above).
  const boundaries: MethodBoundary[] = segments.slice(1).map((g, i) => ({ on: g.from, from: segments[i]!.method, to: g.method }));
  return { method: head, labels: periods.map((p) => p.label), periods, stubs, switchYear: filed.length > 1, boundaries };
}

/** A day inside a year on which the method changes, and the two methods either side of it. */
export interface MethodBoundary {
  on: string;
  from: string;
  to: string;
}

/**
 * The year's method boundaries in words, for a refusal reason (critic L-R4-1). Only a Saldo to effektiv
 * switch names a legal basis, MWSTV Art. 81 Abs. 2, because it is the only mid-year switch the engine
 * records today. A book written before the O1 fix can hold others (effektiv to Saldo inside a year, a
 * tax liability recorded as an era from a mid-year day): those are described by their date and methods
 * only, with no basis claimed.
 */
export function describeBoundaries(boundaries: readonly MethodBoundary[]): string {
  return boundaries
    .map((b) =>
      taxedByFlatRate(b.from) && b.to === 'effektiv'
        ? `the method switched from ${b.from} to effektiv on ${b.on} (MWSTV Art. 81 Abs. 2)`
        : `the method changed inside the year on ${b.on} (from ${b.from} to ${b.to})`,
    )
    .join('; ');
}

/** The stubs of `year` whose days overlap `label`'s (empty in a year without a mid-year switch). */
export function stubsTouching(stubs: readonly SwitchYearStub[], label: string): SwitchYearStub[] {
  const span = labelSpan(label);
  return stubs.filter((st) => st.periodStart <= span.end && st.periodEnd >= span.start);
}

/**
 * D216 W3: the label of the MWST filing period a day falls in (`YYYY-Qn` / `YYYY-Hn`, the periods
 * `filingPeriodsOfYear` derives from the method eras), or its calendar quarter when the year files no period
 * TILL can name (no method set, or a stub a mid-year switch cuts). Two days in one label are reported in one
 * return, which is what a booking that must land in the right return asks.
 */
export function filingPeriodLabelOf(ctx: WorkspaceContext, day: string): string {
  return listedPeriodOf(ctx, day) ?? `${day.slice(0, 4)}-Q${Math.floor((Number(day.slice(5, 7)) - 1) / 3) + 1}`;
}

/** The label of the filing period `vat_periods` lists for a day, or null: no method set, or a stub a mid-year switch cut. */
export function listedPeriodOf(ctx: WorkspaceContext, day: string): string | null {
  const year = day.slice(0, 4);
  const derived = filingPeriodsOfYear(ctx, year);
  if (!('needsConfig' in derived)) {
    for (const p of derived.periods) {
      const span = labelSpan(p.label);
      if (span.start <= day && day <= span.end) return p.label;
    }
  }
  return null;
}

/** The year's filing periods as one readable phrase: `2026-H1 (saldo), 2026-Q3 (effektiv), ...`. */
export function describeFilingPeriods(periods: readonly FilingPeriod[]): string {
  return periods.map((p) => `${p.label} (${p.method})`).join(', ');
}
