/**
 * Q04, the payroll profile's field list and code lists: the single source (§H-ENUM, Pattern P10).
 *
 * Every field names whether it is SENSITIVE (AHVG Art. 50e, revDSG Art. 5 and 6: written and read only with
 * `hr.sensitive`) and the setting that switches it on when it is off by default (D172). The engine, the
 * export and the Studio read this list; a new field is one row here.
 */

import { parseWorkDays } from './absenceDays.js';

/** Residence permits (Ausländerausweise) the profile admits (lo-emp-nationality). */
export const PERMIT_CODES = ['B', 'C', 'F', 'G', 'L', 'N', 'S', 'Ci'] as const;

/** Civil status values (Zivilstand). Machine codes in ASCII; the Studio shows each in words. */
export const CIVIL_STATUSES = ['ledig', 'verheiratet', 'eingetragen', 'geschieden', 'getrennt', 'verwitwet', 'dissolved'] as const;

/** The 26 cantons. */
export const CANTON_CODES = [
  'AG', 'AI', 'AR', 'BE', 'BL', 'BS', 'FR', 'GE', 'GL', 'GR', 'JU', 'LU', 'NE',
  'NW', 'OW', 'SG', 'SH', 'SO', 'SZ', 'TG', 'TI', 'UR', 'VD', 'VS', 'ZG', 'ZH',
] as const;

/** Exit reasons (lo-emp-exit-reason). */
export const EXIT_REASONS = ['kuendigung_an', 'kuendigung_ag', 'vereinbarung', 'befristet', 'pensionierung', 'tod', 'andere'] as const;

/**
 * Quellensteuer tariff codes (lo-qst-flag, li-qst-letters, D282 point 3): exactly the codes the ESTV defines in
 * «Aufbau und Recordformate der Quellensteuer-Tarife für den Import in Lohnbuchhaltungssysteme, gültig ab
 * 1. Januar 2027» (§4.2, §4.5; https://www.estv.admin.ch/dam/de/sd-web/RstQtKFUkAUH/qst-tarife-recordformate-loehne-2027-de.pdf),
 * read 17.12.2026, and QStV Art. 1.
 *
 * A code is the tariff group, the number of children 0 to 9 and the church tax flag (Y or N): `A0N`, `C3Y`.
 *  - A, B, C, D, E, H; L, M, N, P, Q (cross-border from Germany); R, S, T, U, V (Italian cross-border under the
 *    CH-IT agreement, only GR, TI and VS since 2024); W, X, Y, Z (residents abroad outside that agreement, only TI,
 *    from 1 January 2027).
 *  - H, P and U only with 1 to 9 children. G, Q and V have one progressive tariff, always written G9N, Q9N, V9N.
 *  - The fixed categories carry no children: HEN, HEY (board fees, DBG Art. 93), MEN, MEY (employee
 *    participations, DBG Art. 97a), NON, NOY (correction value), SFN (French cross-border under the special
 *    agreement of BE, BS, BL, JU, NE, SO, VD, VS).
 * F is repealed since 1 January 2024 and O never existed: a refusal names them as retired, so an old code reads as
 * a hint, not as a typo. `payroll.qst_code_check = shape` keeps the check before 17.12.2026 (any letter, digit and
 * flag, plus the fixed categories), for a code a canton issues before TILL knows it.
 */
export const QST_TARIFF_LETTERS = ['A', 'B', 'C', 'D', 'E', 'G', 'H', 'L', 'M', 'N', 'P', 'Q', 'R', 'S', 'T', 'U', 'V', 'W', 'X', 'Y', 'Z'] as const;
export const QST_FIXED_CODES = ['HEN', 'HEY', 'MEN', 'MEY', 'NON', 'NOY', 'SFN'] as const;
export const QST_RETIRED_LETTERS = ['F', 'O'] as const;
export const QST_CODE_SHAPE = /^[A-Z][0-9][YN]$/;
/** Letters a tariff file of only some cantons carries (§4.2). */
const QST_LETTER_CANTONS: Readonly<Record<string, readonly string[]>> = {
  R: ['GR', 'TI', 'VS'], S: ['GR', 'TI', 'VS'], T: ['GR', 'TI', 'VS'], U: ['GR', 'TI', 'VS'], V: ['GR', 'TI', 'VS'],
  W: ['TI'], X: ['TI'], Y: ['TI'], Z: ['TI'],
  // ESTV record format 2027, §4.4: "Tarifcodes D (nur Tarifdatei des Kantons Genf)" (critic r1).
  D: ['GE'],
};
const QST_SF_CANTONS = ['BE', 'BS', 'BL', 'JU', 'NE', 'SO', 'VD', 'VS'] as const;

/** `payroll.qst_code_check`: `law` (default) admits exactly the ESTV codes; `shape` only their form. */
export type QstCodeCheck = 'law' | 'shape';

/**
 * Why a tariff code is refused, or null when it is admitted. `canton` (the source-tax canton) is checked for the
 * letters and the category only some cantons' tariff files carry; without a canton that part is skipped.
 */
export function qstTariffCodeProblem(v: unknown, canton?: unknown, check: QstCodeCheck = 'law'): Record<string, unknown> | null {
  if (typeof v !== 'string') return { reason: 'source_tax_tariff_code' };
  if (check === 'shape') {
    return QST_CODE_SHAPE.test(v) || /^[A-Z]{2}[YN]$/.test(v) ? null : { reason: 'source_tax_tariff_code', shape: 'letter, children 0-9, Y or N (A0N), or a fixed category (HEN)' };
  }
  if ((QST_FIXED_CODES as readonly string[]).includes(v)) {
    if (v === 'SFN' && typeof canton === 'string' && !(QST_SF_CANTONS as readonly string[]).includes(canton)) {
      return { reason: 'source_tax_tariff_canton', code: v, cantons: [...QST_SF_CANTONS] };
    }
    return null;
  }
  const letter = v[0] as string;
  if ((QST_RETIRED_LETTERS as readonly string[]).includes(letter)) {
    return { reason: 'source_tax_tariff_retired', letter, hint: letter === 'F' ? 'tariff F is repealed since 1 January 2024' : 'there is no tariff O' };
  }
  if (!QST_CODE_SHAPE.test(v) || !(QST_TARIFF_LETTERS as readonly string[]).includes(letter)) {
    return { reason: 'source_tax_tariff_code', shape: 'letter, children 0-9, Y or N (A0N), or a fixed category', letters: [...QST_TARIFF_LETTERS], fixed: [...QST_FIXED_CODES] };
  }
  const children = Number(v[1]);
  if ((letter === 'G' || letter === 'Q' || letter === 'V') && v !== `${letter}9N`) {
    return { reason: 'source_tax_tariff_progressive', code: v, expected: `${letter}9N` };
  }
  if ((letter === 'H' || letter === 'P' || letter === 'U') && children === 0) {
    return { reason: 'source_tax_tariff_children', code: v, children: '1 to 9' };
  }
  const only = QST_LETTER_CANTONS[letter];
  if (only !== undefined && typeof canton === 'string' && !only.includes(canton)) {
    return { reason: 'source_tax_tariff_canton', code: v, cantons: [...only] };
  }
  return null;
}

export function isQstTariffCode(v: unknown, canton?: unknown, check: QstCodeCheck = 'law'): boolean {
  return qstTariffCodeProblem(v, canton, check) === null;
}

export type ProfileFieldKind =
  | 'text'
  | 'date'
  | 'sex'
  | 'country'
  | 'permit'
  | 'civil'
  | 'canton'
  | 'hours'
  | 'children'
  | 'exitReason'
  | 'costCenterSplit'
  | 'sourceTax'
  | 'boolean'
  | 'crossBorder'
  | 'holidayWeeks'
  | 'days'
  | 'workDays';

/**
 * The right a `sensitive` field is written and read under. Named once: the profile's own gate and mask
 * (`profile.ts`) and the personnel field table (`agent/personnelNeeds.ts`) both read it.
 */
export const SENSITIVE_PROFILE_RIGHT = 'hr.sensitive' as const;

export interface ProfileFieldDef {
  readonly key: string;
  readonly kind: ProfileFieldKind;
  readonly sensitive: boolean;
  /** The on/off setting that must read `on` before the field may be written (off by default). */
  readonly setting?: string;
}

/** The fields, in the order the export and the Studio show them. */
export const PROFILE_FIELDS: readonly ProfileFieldDef[] = [
  { key: 'personnelNumber', kind: 'text', sensitive: false },
  { key: 'birthDate', kind: 'date', sensitive: true },
  { key: 'sex', kind: 'sex', sensitive: true },
  { key: 'nationality', kind: 'country', sensitive: true },
  { key: 'permit', kind: 'permit', sensitive: true },
  { key: 'civilStatus', kind: 'civil', sensitive: true },
  { key: 'residenceCanton', kind: 'canton', sensitive: false },
  { key: 'residenceMunicipality', kind: 'text', sensitive: false },
  { key: 'workCanton', kind: 'canton', sensitive: false },
  { key: 'workplace', kind: 'text', sensitive: false },
  { key: 'weeklyHours', kind: 'hours', sensitive: false },
  { key: 'holidayWeeks', kind: 'holidayWeeks', sensitive: false },
  { key: 'holidayCarryoverDays', kind: 'days', sensitive: false },
  { key: 'children', kind: 'children', sensitive: true, setting: 'hr.children' },
  { key: 'exitReason', kind: 'exitReason', sensitive: false, setting: 'hr.exit_reason' },
  { key: 'lastWorkingDay', kind: 'date', sensitive: false, setting: 'hr.exit_reason' },
  { key: 'costCenterSplit', kind: 'costCenterSplit', sensitive: false, setting: 'hr.cost_center_split' },
  { key: 'sourceTax', kind: 'sourceTax', sensitive: true, setting: 'payroll.source_tax' },
  { key: 'spouseSwissOrC', kind: 'boolean', sensitive: true, setting: 'payroll.source_tax' },
  { key: 'crossBorder', kind: 'crossBorder', sensitive: true, setting: 'payroll.cross_border' },
  { key: 'workDays', kind: 'workDays', sensitive: false },
];

export const PROFILE_FIELD_KEYS: readonly string[] = PROFILE_FIELDS.map((f) => f.key);
const BY_KEY: ReadonlyMap<string, ProfileFieldDef> = new Map(PROFILE_FIELDS.map((f) => [f.key, f]));

export function profileField(key: string): ProfileFieldDef | undefined {
  return BY_KEY.get(key);
}

export function isSensitiveField(key: string): boolean {
  return BY_KEY.get(key)?.sensitive === true;
}

function isCalendarDate(v: unknown): v is string {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

const inList = (list: readonly string[], v: unknown): boolean => typeof v === 'string' && list.includes(v);

/** Validate one field value (null clears and is always admitted). Returns the refusal detail or null. */
export function fieldProblem(
  def: ProfileFieldDef,
  value: unknown,
  knownCostCenters: (code: string) => boolean,
  qstCheck: QstCodeCheck = 'law',
): Record<string, unknown> | null {
  if (value === null) return null;
  switch (def.kind) {
    case 'text':
      return typeof value === 'string' && value.trim().length > 0 && value.length <= 120 ? null : { reason: 'text_1_to_120' };
    case 'date':
      return isCalendarDate(value) ? null : { reason: 'date_yyyy_mm_dd' };
    case 'sex':
      return value === 'f' || value === 'm' ? null : { allowed: ['f', 'm'] };
    case 'country':
      return typeof value === 'string' && /^[A-Z]{2}$/.test(value) ? null : { reason: 'iso_3166_alpha2' };
    case 'permit':
      return inList(PERMIT_CODES, value) ? null : { allowed: [...PERMIT_CODES] };
    case 'civil':
      return inList(CIVIL_STATUSES, value) ? null : { allowed: [...CIVIL_STATUSES] };
    case 'canton':
      return inList(CANTON_CODES, value) ? null : { allowed: [...CANTON_CODES] };
    case 'exitReason':
      return inList(EXIT_REASONS, value) ? null : { allowed: [...EXIT_REASONS] };
    case 'boolean':
      return typeof value === 'boolean' ? null : { reason: 'boolean' };
    case 'hours':
      return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 80 && Math.round(value * 100) === value * 100
        ? null
        : { reason: 'hours_0_to_80_two_decimals' };
    case 'holidayWeeks':
      return Number.isInteger(value) && (value as number) >= 4 && (value as number) <= 10 ? null : { reason: 'integer_4_to_10' };
    case 'days':
      return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 100 && Math.round(value * 2) === value * 2
        ? null
        : { reason: 'half_days_within_100' };
    case 'workDays':
      return parseWorkDays(value) === null ? { reason: 'work_days_like_mon,tue,wed-am' } : null;
    case 'children': {
      if (!Array.isArray(value) || value.length > 20) return { reason: 'list_of_children' };
      for (const c of value) {
        if (typeof c !== 'object' || c === null) return { reason: 'child_object' };
        const ch = c as Record<string, unknown>;
        if (typeof ch.firstName !== 'string' || ch.firstName.trim() === '' || ch.firstName.length > 80) return { reason: 'child_first_name' };
        if (!isCalendarDate(ch.birthDate)) return { reason: 'child_birth_date' };
        if (ch.inEducation !== undefined && typeof ch.inEducation !== 'boolean') return { reason: 'child_in_education' };
        const extra = Object.keys(ch).filter((k) => !['firstName', 'birthDate', 'inEducation'].includes(k));
        if (extra.length > 0) return { reason: 'child_unknown_key', keys: extra };
      }
      return null;
    }
    case 'costCenterSplit': {
      if (!Array.isArray(value) || value.length === 0 || value.length > 20) return { reason: 'list_of_shares' };
      let sum = 0;
      const seen = new Set<string>();
      for (const s of value) {
        if (typeof s !== 'object' || s === null) return { reason: 'share_object' };
        const sh = s as Record<string, unknown>;
        if (typeof sh.costCenter !== 'string' || sh.costCenter === '') return { reason: 'share_cost_center' };
        if (!Number.isInteger(sh.pct) || (sh.pct as number) <= 0 || (sh.pct as number) > 100) return { reason: 'share_pct_1_to_100' };
        if (seen.has(sh.costCenter)) return { reason: 'share_duplicate', costCenter: sh.costCenter };
        seen.add(sh.costCenter);
        if (!knownCostCenters(sh.costCenter)) return { code: 'unknown_cost_center', costCenter: sh.costCenter };
        sum += sh.pct as number;
      }
      return sum === 100 ? null : { reason: 'shares_sum_to_100', sum };
    }
    case 'sourceTax': {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) return { reason: 'source_tax_object' };
      const q = value as Record<string, unknown>;
      if (!inList(CANTON_CODES, q.canton)) return { reason: 'source_tax_canton', allowed: [...CANTON_CODES] };
      const tariff = qstTariffCodeProblem(q.tariffCode, q.canton, qstCheck);
      if (tariff !== null) return tariff;
      const extra = Object.keys(q).filter((k) => !['canton', 'tariffCode'].includes(k));
      return extra.length > 0 ? { reason: 'source_tax_unknown_key', keys: extra } : null;
    }
    case 'crossBorder': {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) return { reason: 'cross_border_object' };
      const c = value as Record<string, unknown>;
      if (typeof c.residenceCountry !== 'string' || !/^[A-Z]{2}$/.test(c.residenceCountry) || c.residenceCountry === 'CH') {
        return { reason: 'cross_border_residence_country_abroad' };
      }
      if (typeof c.certificateOfResidence !== 'boolean') return { reason: 'cross_border_certificate_boolean' };
      const extra = Object.keys(c).filter((k) => !['residenceCountry', 'certificateOfResidence'].includes(k));
      return extra.length > 0 ? { reason: 'cross_border_unknown_key', keys: extra } : null;
    }
  }
}
