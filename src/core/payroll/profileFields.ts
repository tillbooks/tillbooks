/**
 * Q04, the payroll profile's field list and code lists: the single source (§H-ENUM, Pattern P10).
 *
 * Every field names whether it is SENSITIVE (AHVG Art. 50e, revDSG Art. 5 and 6: written and read only with
 * `hr.sensitive`) and the setting that switches it on when it is off by default (D172). The engine, the
 * export and the Studio read this list; a new field is one row here.
 */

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
 * Quellensteuer tariff letters (lo-qst-flag). The research lists A, B, C, E, F, G, H, L, M, N, P (ch-qst-tariffs,
 * PARTIAL; D abolished); the cantonal and cross-border letters O, Q, R, S, T, U are admitted too, so a code the
 * canton issues is never refused by TILL. The code is the letter, the number of children (0 to 9) and the church
 * tax flag (Y or N): `A0N`, `B2Y`.
 */
export const QST_TARIFF_LETTERS = ['A', 'B', 'C', 'E', 'F', 'G', 'H', 'L', 'M', 'N', 'O', 'P', 'Q', 'R', 'S', 'T', 'U'] as const;
export const QST_CODE_SHAPE = /^[A-Z][0-9][YN]$/;

export function isQstTariffCode(v: unknown): boolean {
  return typeof v === 'string' && QST_CODE_SHAPE.test(v) && (QST_TARIFF_LETTERS as readonly string[]).includes(v[0] as string);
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
  | 'days';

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
export function fieldProblem(def: ProfileFieldDef, value: unknown, knownCostCenters: (code: string) => boolean): Record<string, unknown> | null {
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
      if (!isQstTariffCode(q.tariffCode)) return { reason: 'source_tax_tariff_code', shape: 'letter, children 0-9, Y or N (A0N)', letters: [...QST_TARIFF_LETTERS] };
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
