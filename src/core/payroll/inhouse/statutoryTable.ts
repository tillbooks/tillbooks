/**
 * Lohn L2, US-Q04.44 (li-stat-table): THE SHIPPED STATUTORY PAYROLL VALUES, one dated row per key and year with its
 * official source, its Stand and its tag (the `referenceAge.ts` pattern). Data, never constants in logic: the engine
 * reads a value only through `statutoryValue` (`statutory.ts`), and a book overrides a row with its own dated row
 * (`payroll_statutory_set`, stored in the realm's `*_statutory_values` table). A TILL update adds rows here and never
 * changes an override.
 *
 * Every row below was read on the day in `fetched` (18., 20. or 23.12.2026) from the document named in `source`, at the
 * Stand named in `stand`; where its text was seen in a search excerpt only, the note says so. A year whose value was not read has no row (the run answers `statutory_value_missing`), and a
 * row read from a document whose Stand predates the year is tagged PARTIAL. Percent values are decimal strings in
 * percent, amounts are decimal strings in CHF.
 */

export type StatutoryTag = 'VERIFIED' | 'PARTIAL' | 'UNVERIFIED';

export interface StatutoryRow {
  readonly key: string;
  readonly year: number;
  readonly value: string;
  readonly unit: 'pct' | 'chf' | 'chf_month' | 'chf_day' | 'chf_hour' | 'chf_year' | 'birthday' | 'days';
  readonly source: string;
  readonly stand: string;
  readonly fetched: string;
  readonly tag: StatutoryTag;
  readonly note?: string;
}

const FETCHED = '2026-12-20';

const M201 = { source: 'https://www.ahv-iv.ch/p/2.01.d', stand: 'Merkblatt 2.01 Lohnbeiträge an die AHV, die IV und die EO, Stand am 1. Januar 2026' };
const M208 = { source: 'https://www.ahv-iv.ch/p/2.08.d', stand: 'Merkblatt 2.08 Beiträge an die Arbeitslosenversicherung, Stand am 1. Januar 2025', fetched: '2026-12-23' };
const AHVG_2027 = {
  source: 'https://www.fedlex.admin.ch/filestore/fedlex.data.admin.ch/eli/cc/63/837_843_843/20270101/de/html/fedlex-data-admin-ch-eli-cc-63-837_843_843-20270101-de-html.html',
  stand: 'AHVG (SR 831.10) Art. 5 Abs. 1 und Art. 13, Fassung vom 1. Januar 2027',
};
const BSV_BVG = {
  source: 'https://www.bsv.admin.ch/dam/de/sd-web/GZplHByBJoFc/Internet_Masszahlenarticles_25_26_d.pdf',
  stand: 'BSV, Wichtige Masszahlen im Bereich der beruflichen Vorsorge, Spalten 2026 und 2027',
};
const BSV_2027 = {
  source: 'https://www.bsv.admin.ch/dam/de/sd-web/7b0mzel2zpRw/d_neue-Betraege-2027_bf.pdf',
  stand: 'BSV, Beträge gültig ab dem 1. Januar 2027',
};
const BSV_2024 = {
  source: 'https://www.bsv.admin.ch/dam/bsv/de/dokumente/ahv/uebersichten/renten-und-beitraege-01012024.pdf.download.pdf/renten-und-beitraege-01012024.pdf',
  stand: 'BSV, Beträge gültig ab dem 1. Januar 2024',
  fetched: '2026-12-23',
};
const BSV_2026 = {
  source: 'https://www.bsv.admin.ch/dam/de/sd-web/sAgdISSXenMT/d_Betr%C3%A4ge%202026.pdf',
  stand: 'BSV, Beträge gültig ab dem 1. Januar 2026',
  fetched: '2026-12-23',
};
const AHVV_2027 = {
  source: 'https://www.fedlex.admin.ch/filestore/fedlex.data.admin.ch/eli/cc/63/1185_1183_1185/20270101/de/html/fedlex-data-admin-ch-eli-cc-63-1185_1183_1185-20270101-de-html.html',
  stand: 'AHVV (SR 831.101) Art. 6quater, Fassung vom 1. Januar 2027',
};
const AVIG_2026 = {
  source: 'https://www.fedlex.admin.ch/filestore/fedlex.data.admin.ch/eli/cc/1982/2184_2184_2184/20260101/de/html/fedlex-data-admin-ch-eli-cc-1982-2184_2184_2184-20260101-de-html.html',
  stand: 'AVIG (SR 837.0) Art. 3, Fassung vom 1. Januar 2026',
  fetched: '2026-12-18',
};
const UVV_2027 = {
  source: 'https://www.fedlex.admin.ch/filestore/fedlex.data.admin.ch/eli/cc/1983/38_38_38/20270101/de/html/fedlex-data-admin-ch-eli-cc-1983-38_38_38-20270101-de-html.html',
  stand: 'UVV (SR 832.202) Art. 22 Abs. 1, Fassung vom 1. Januar 2027',
};
const FAMZG_2026 = {
  source: 'https://www.fedlex.admin.ch/filestore/fedlex.data.admin.ch/eli/cc/2008/51/20260101/de/html/fedlex-data-admin-ch-eli-cc-2008-51-20260101-de-html.html',
  stand: 'FamZG (SR 836.2) Art. 5, Fassung vom 1. Januar 2026',
  fetched: '2026-12-18',
};
const FAMZ_2027 = {
  source: 'https://www.bsv.admin.ch/dam/de/sd-web/eTEJAvQCrcOa/Ans%C3%A4tze%20FamZ-Montants%20AFam-2027.pdf',
  stand: 'BSV, Ansätze der Familienzulagen 2027',
  fetched: '2026-12-18',
};
const LA_2026 = {
  source: 'https://www.estv.admin.ch/dam/de/sd-web/afP1GDFr8gE3/dbst-form-lohna-wegleitung-2026-de.pdf',
  stand: 'ESTV, Wegleitung zum Ausfüllen des Lohnausweises 2026, Rz 21 (Ziffer 2.2)',
};

const BVG_CREDITS = {
  source: 'https://www.fedlex.admin.ch/filestore/fedlex.data.admin.ch/eli/cc/1983/797_797_797/20270101/de/html/fedlex-data-admin-ch-eli-cc-1983-797_797_797-20270101-de-html.html',
  stand: 'BVG (SR 831.40) Art. 16, Fassung vom 1. Januar 2027',
};
const BVG_2027 = {
  source: 'https://www.fedlex.admin.ch/filestore/fedlex.data.admin.ch/eli/cc/1983/797_797_797/20270101/de/html/fedlex-data-admin-ch-eli-cc-1983-797_797_797-20270101-de-html.html',
  stand: 'BVG (SR 831.40) Art. 7 Abs. 1, Fassung vom 1. Januar 2027',
};

const row = (key: string, year: number, value: string, unit: StatutoryRow['unit'], src: { source: string; stand: string; fetched?: string }, tag: StatutoryTag, note?: string): StatutoryRow =>
  Object.freeze({ key, year, value, unit, source: src.source, stand: src.stand, fetched: src.fetched ?? FETCHED, tag, ...(note === undefined ? {} : { note }) });

/** The shipped rows, sorted by key and year. */
export const STATUTORY_PAYROLL_VALUES: readonly StatutoryRow[] = Object.freeze(
  [
    // AHV/IV/EO (Merkblatt 2.01 Ziff. 3: AHV 8,7 %, IV 1,4 %, EO 0,5 %, total 10,6 %, 5,3 % each side).
    row('ahv.rate_total_pct', 2026, '8.7', 'pct', M201, 'VERIFIED'),
    row('ahv.rate_total_pct', 2027, '8.7', 'pct', AHVG_2027, 'VERIFIED', 'Art. 5 Abs. 1 and Art. 13: 4,35 Prozent each side'),
    row('iv.rate_total_pct', 2026, '1.4', 'pct', M201, 'VERIFIED'),
    row('iv.rate_total_pct', 2027, '1.4', 'pct', BSV_2027, 'PARTIAL', 'no 2027 Merkblatt read; the BSV amounts for 2027 show no rate change'),
    row('eo.rate_total_pct', 2026, '0.5', 'pct', M201, 'VERIFIED'),
    row('eo.rate_total_pct', 2027, '0.5', 'pct', BSV_2027, 'PARTIAL', 'no 2027 Merkblatt read; the BSV amounts for 2027 show no rate change'),
    // The Freibetrag after the reference age (Merkblatt 2.01 Ziff. 15 to 17).
    row('ahv.freibetrag_year', 2026, '16800', 'chf_year', M201, 'VERIFIED'),
    row('ahv.freibetrag_year', 2027, '16800', 'chf_year', AHVV_2027, 'VERIFIED'),
    row('ahv.freibetrag_month', 2026, '1400', 'chf_month', M201, 'VERIFIED', 'per full or started calendar month of a part year'),
    row('ahv.freibetrag_month', 2027, '1400', 'chf_month', AHVV_2027, 'VERIFIED', 'per full or started calendar month of a part year'),
    // Geringfügige Löhne (Merkblatt 2.01 Ziff. 19; BSV 2027 «Grenzbetrag für geringfügige Löhne»).
    row('ahv.small_wage_year', 2026, '2500', 'chf_year', M201, 'VERIFIED'),
    row('ahv.small_wage_year', 2027, '2500', 'chf_year', BSV_2027, 'VERIFIED'),
    // AHV/IV/EO minimum contribution (BSV 2027: AHV 444, IV 71, EO 26).
    row('ahv.min_contribution_year', 2024, '514', 'chf_year', BSV_2024, 'PARTIAL', 'AHV 422, IV 68, EO 24; read in a search excerpt of the document'),
    row('ahv.min_contribution_year', 2025, '530', 'chf_year', BSV_2026, 'VERIFIED', 'the paper of 2026 names no change against 1 January 2025'),
    row('ahv.min_contribution_year', 2026, '530', 'chf_year', BSV_2026, 'VERIFIED', 'AHV 435, IV 70, EO 25'),
    row('ahv.min_contribution_year', 2027, '541', 'chf_year', BSV_2027, 'VERIFIED'),
    // Household staff: the small wage of the young (Merkblatt 2.01 Ziff. 19).
    row('ahv.household_wage_year', 2026, '750', 'chf_year', M201, 'VERIFIED', 'per employer, until 31 December of the year of the 25th birthday'),
    row('ahv.household_wage_year', 2027, '750', 'chf_year', M201, 'PARTIAL', 'the Merkblatt read carries the Stand 1.1.2026'),
    row('ahv.household_until_birthday', 2026, '25', 'birthday', M201, 'VERIFIED', 'until 31 December after the 25th birthday'),
    row('ahv.household_until_birthday', 2027, '25', 'birthday', M201, 'PARTIAL', 'the Merkblatt read carries the Stand 1.1.2026'),
    // The insurance days of a year, 30 a month (Merkblatt 2.08 Ziff. 5: 148'200 divided by 360 days).
    row('alv.day_basis', 2026, '360', 'days', M208, 'PARTIAL', 'Ziff. 3 to 6: 30 a month; the Merkblatt read carries the Stand 1.1.2025'),
    row('alv.day_basis', 2027, '360', 'days', M208, 'PARTIAL', 'Ziff. 3 to 6: 30 a month; the Merkblatt read carries the Stand 1.1.2025'),
    // ALV (Merkblatt 2.08 Ziff. 1 to 3: 2,2 % up to 148'200 a year; its Stand predates 2026, so the ceiling is PARTIAL).
    row('alv.rate_total_pct', 2026, '2.2', 'pct', { ...AVIG_2026, fetched: '2026-12-23' }, 'VERIFIED', 'Art. 3: half each; the same in Merkblatt 2.08, Stand 1.1.2025'),
    row('alv.rate_total_pct', 2027, '2.2', 'pct', AVIG_2026, 'PARTIAL', 'no 2027 consolidation of the AVIG was there to read'),
    row('alv.max_insured_year', 2026, '148200', 'chf_year', M208, 'PARTIAL', 'the Merkblatt read carries the Stand 1.1.2025'),
    row('alv.max_insured_year', 2027, '148200', 'chf_year', UVV_2027, 'PARTIAL', 'the UVG maximum of 2027, which the ALV follows'),
    // UVG: the highest insured earnings (UVV Art. 22 Abs. 1).
    row('uvg.max_insured_year', 2026, '148200', 'chf_year', UVV_2027, 'PARTIAL', 'read in the text in force from 1 January 2027, the same amount as before'),
    row('uvg.max_insured_year', 2027, '148200', 'chf_year', UVV_2027, 'VERIFIED'),
    // Family allowances, the federal minimum (FamZG Art. 5); a canton may pay more (an override with its canton).
    row('fak.child_allowance_min_month', 2026, '215', 'chf_month', FAMZG_2026, 'VERIFIED'),
    row('fak.child_allowance_min_month', 2027, '215', 'chf_month', FAMZ_2027, 'PARTIAL', 'from the BSV list of 2027, not from the law text'),
    row('fak.education_allowance_min_month', 2026, '268', 'chf_month', FAMZG_2026, 'VERIFIED'),
    row('fak.education_allowance_min_month', 2027, '268', 'chf_month', FAMZ_2027, 'PARTIAL', 'from the BSV list of 2027, not from the law text'),
    // BVG (BSV Masszahlen, columns 2026 and 2027; 2027 also in the BSV 2027 amounts).
    row('bvg.entry_threshold_year', 2026, '22680', 'chf_year', BSV_BVG, 'VERIFIED'),
    row('bvg.entry_threshold_year', 2027, '23040', 'chf_year', BSV_2027, 'VERIFIED'),
    row('bvg.coordination_deduction_year', 2026, '26460', 'chf_year', BSV_BVG, 'VERIFIED'),
    row('bvg.coordination_deduction_year', 2027, '26880', 'chf_year', BSV_2027, 'VERIFIED'),
    row('bvg.upper_limit_year', 2026, '90720', 'chf_year', BSV_BVG, 'VERIFIED'),
    row('bvg.upper_limit_year', 2027, '92160', 'chf_year', BSV_2027, 'VERIFIED'),
    row('bvg.min_coordinated_year', 2026, '3780', 'chf_year', BSV_BVG, 'VERIFIED'),
    row('bvg.min_coordinated_year', 2027, '3840', 'chf_year', BSV_2027, 'VERIFIED'),
    row('bvg.max_coordinated_year', 2026, '64260', 'chf_year', BSV_BVG, 'VERIFIED'),
    row('bvg.max_coordinated_year', 2027, '65280', 'chf_year', BSV_BVG, 'VERIFIED'),
    // The age credits of the law, of the coordinated wage (Art. 16): both sides together, from the year the age is reached.
    row('bvg.credit_from_25_pct', 2026, '7', 'pct', BVG_CREDITS, 'PARTIAL', 'read in the version of 1.1.2027'),
    row('bvg.credit_from_25_pct', 2027, '7', 'pct', BVG_CREDITS, 'VERIFIED'),
    row('bvg.credit_from_35_pct', 2026, '10', 'pct', BVG_CREDITS, 'PARTIAL', 'read in the version of 1.1.2027'),
    row('bvg.credit_from_35_pct', 2027, '10', 'pct', BVG_CREDITS, 'VERIFIED'),
    row('bvg.credit_from_45_pct', 2026, '15', 'pct', BVG_CREDITS, 'PARTIAL', 'read in the version of 1.1.2027'),
    row('bvg.credit_from_45_pct', 2027, '15', 'pct', BVG_CREDITS, 'VERIFIED'),
    row('bvg.credit_from_55_pct', 2026, '18', 'pct', BVG_CREDITS, 'PARTIAL', 'read in the version of 1.1.2027'),
    row('bvg.credit_from_55_pct', 2027, '18', 'pct', BVG_CREDITS, 'VERIFIED'),
    // The age windows (US-Q04.34, `personRules.ts`): the birthday after which a rule starts on the next 1 January.
    row('person.ahv_after_birthday', 2026, '17', 'birthday', M201, 'VERIFIED', 'Ziff. 1 and 2: from 1 January after the 17th birthday, apprentices included'),
    row('person.ahv_after_birthday', 2027, '17', 'birthday', M201, 'PARTIAL', 'the Merkblatt read carries the Stand 1.1.2026'),
    row('person.family_in_kind_free_until_birthday', 2026, '20', 'birthday', M201, 'VERIFIED', 'Ziff. 2: cash wage only until 31 December of the year of the 20th birthday, and again after the reference age'),
    row('person.family_in_kind_free_until_birthday', 2027, '20', 'birthday', M201, 'PARTIAL', 'the Merkblatt read carries the Stand 1.1.2026'),
    row('person.bvg_risk_after_birthday', 2026, '17', 'birthday', BVG_2027, 'PARTIAL', 'read in the version of 1.1.2027'),
    row('person.bvg_risk_after_birthday', 2027, '17', 'birthday', BVG_2027, 'VERIFIED'),
    row('person.bvg_saving_after_birthday', 2026, '24', 'birthday', BVG_2027, 'PARTIAL', 'read in the version of 1.1.2027'),
    row('person.bvg_saving_after_birthday', 2027, '24', 'birthday', BVG_2027, 'VERIFIED'),
    // In kind (US-Q04.26): the company car (Wegleitung 2026 Rz 21) and board and lodging (Merkblatt 2.01 Ziff. 12).
    row('in_kind.car_pct_month', 2026, '0.9', 'pct', LA_2026, 'VERIFIED', 'of the purchase price without VAT, per month'),
    row('in_kind.car_min_month', 2026, '150', 'chf_month', LA_2026, 'VERIFIED', 'where the purchase price is under CHF 16667'),
    row('in_kind.car_min_price', 2026, '16667', 'chf', LA_2026, 'VERIFIED'),
    row('in_kind.breakfast_day', 2026, '3.50', 'chf_day', M201, 'VERIFIED'),
    row('in_kind.lunch_day', 2026, '10.00', 'chf_day', M201, 'VERIFIED'),
    row('in_kind.dinner_day', 2026, '8.00', 'chf_day', M201, 'VERIFIED'),
    row('in_kind.lodging_day', 2026, '11.50', 'chf_day', M201, 'VERIFIED'),
    row('in_kind.full_board_lodging_day', 2026, '33.00', 'chf_day', M201, 'VERIFIED'),
  ].sort((a, b) => (a.key === b.key ? a.year - b.year : a.key < b.key ? -1 : 1)),
);

/** The keys the shipped table knows (an override names one of them). */
export const STATUTORY_KEYS: readonly string[] = Object.freeze([...new Set(STATUTORY_PAYROLL_VALUES.map((r) => r.key))].sort());

/**
 * US-Q04.37 (li-min-wage): the cantonal minimum wage per hour, for the review flag only. TILL ships no value of it: the
 * book enters the canton's own (`payroll_statutory_set` with the canton). The cantons named by the story; which others
 * have one, and what any of them pays, was not read at an official source.
 */
export const MIN_WAGE_KEY = 'min_wage.hour';
export const MIN_WAGE_CANTONS: readonly string[] = Object.freeze(['BS', 'GE', 'JU', 'NE', 'TI']);

/** The unit of a key, also in a year without a shipped value. */
export function statutoryUnit(key: string): StatutoryRow['unit'] | null {
  return key === MIN_WAGE_KEY ? 'chf_hour' : (STATUTORY_PAYROLL_VALUES.find((r) => r.key === key)?.unit ?? null);
}

/** A text a RULE of the seed or the engine rests on (not a number): the article, and the version that was read. */
interface RuleSource {
  readonly article: string;
  readonly rule: string;
  /** The first day of the version that was read. */
  readonly version: string;
  readonly source: string;
  readonly note?: string;
}

/**
 * Art. 6quater, Art. 34d and the Merkblatt were read on 20.12.2026 (quoted in Q04 US-Q04.32), the others on 22.12.2026
 * (docs/planning/lane-rulings/lohn-sources-2212.md).
 */
const RULE_SOURCES: readonly RuleSource[] = Object.freeze([
  { article: 'UVV Art. 115 Abs. 1 lit. a', rule: 'usual child, education and household allowances carry no UVG premium', version: '2026-01-01', source: 'https://fedlex.data.admin.ch/filestore/fedlex.data.admin.ch/eli/cc/1983/38_38_38/20260101/de/pdf-a/fedlex-data-admin-ch-eli-cc-1983-38_38_38-20260101-de-pdf-a.pdf' },
  { article: 'AHVV Art. 6 Abs. 2 lit. f', rule: 'usual family allowances are no AHV wage', version: '2026-01-01', source: 'https://fedlex.data.admin.ch/filestore/fedlex.data.admin.ch/eli/cc/63/1185_1183_1185/20260101/de/pdf-a/fedlex-data-admin-ch-eli-cc-63-1185_1183_1185-20260101-de-pdf-a.pdf', note: 'AS 2026 541 changes the AHVV on 1 January 2027; its effect on Art. 6 was not checked' },
  { article: 'AHVV Art. 6quater', rule: 'from when the Freibetrag applies, and until when a waiver is in time', version: '2027-01-01', source: AHVV_2027.source },
  { article: 'AHVV Art. 34d', rule: 'a small wage pays contributions only when the person asks before the payment', version: '2027-01-01', source: AHVV_2027.source },
  { article: 'Merkblatt 2.01 Ziff. 10, 11, 16 and 19', rule: 'the AHV flags of the wage types, the waiver per employer, small wages', version: '2026-01-01', source: M201.source },
  { article: 'FamZG Art. 16 Abs. 2', rule: 'the FAK contribution is a percentage of the AHV wage', version: '2025-01-01', source: 'https://fedlex.data.admin.ch/filestore/fedlex.data.admin.ch/eli/cc/2008/51/20250101/de/pdf-a/fedlex-data-admin-ch-eli-cc-2008-51-20250101-de-pdf-a-3.pdf', note: 'rate, split and any ceiling are the canton\'s and the fund\'s: they are entered with the contract' },
  { article: 'Wegleitung zum Lohnausweis, Rz 13 to 31', rule: 'the Ziffer of each wage type', version: '2026-01-01', source: LA_2026.source },
]);

/**
 * What a person looks up before opening `year` (US-Q04.42): every rule text whose version read is older than the year,
 * and every shipped value of the year that was not read in a text of that year (PARTIAL), grouped by its source.
 */
export function sourcesToCheck(year: number): Record<string, unknown>[] {
  const rules = RULE_SOURCES.filter((r) => r.version < `${year}-01-01`).map((r) => ({ kind: 'rule', ...r }));
  const values = new Map<string, { kind: 'value'; stand: string; source: string; keys: string[] }>();
  for (const r of STATUTORY_PAYROLL_VALUES) {
    if (r.year !== year || r.tag !== 'PARTIAL') continue;
    const at = `${r.source}|${r.stand}`;
    if (!values.has(at)) values.set(at, { kind: 'value', stand: r.stand, source: r.source, keys: [] });
    values.get(at)!.keys.push(r.key);
  }
  return [...rules, ...values.values()];
}
