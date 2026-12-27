/**
 * Lohn L2, US-Q04.44 (li-stat-table) and US-Q04.26 (in kind): the dated statutory table and its overrides.
 *
 * A value is the shipped row of `statutoryTable.ts` for (key, year), unless the book stored an override for the same
 * key, year and canton whose `validFrom` is on or before the day asked: the newest such override wins ("a dated override
 * beats a shipped value"). An override is a row of the realm's `*_statutory_values` table (the shadow file under
 * `handoff`), written by `payroll_statutory_set`, append-only. A year without a row answers `statutory_value_missing`
 * naming the year and the key.
 */

import type Database from 'better-sqlite3';

import type { WorkspaceContext } from '../../context.js';
import { err, ok } from '../../result.js';
import type { Result } from '../../result.js';
import { isCalendarDay } from '../../time/day.js';
import { realmRead, realmWrite } from './realm.js';
import type { PayrollRealm } from './realm.js';
import { roundPayroll } from './round.js';
import { INHOUSE_TABLES } from './schema.js';
import { MIN_WAGE_CANTONS, MIN_WAGE_KEY, STATUTORY_KEYS, STATUTORY_PAYROLL_VALUES, statutoryUnit } from './statutoryTable.js';
import type { StatutoryRow } from './statutoryTable.js';
import { missingReferences, refuseForeignReferences, referenceWarning } from './references.js';
import type { MissingReference } from './references.js';
import { ensureWagetypeSeed } from './wagetypes.js';

const TABLE = INHOUSE_TABLES.find((t) => t.name === 'statutory_values')!;

interface OverrideRow {
  id: string;
  workspace_id: string;
  key: string;
  year: number;
  valid_from: string;
  canton: string | null;
  value: string;
  note: string;
  source: string | null;
  file_id: string | null;
  created_by: string;
  created_at: string;
}

/** A plain decimal of zero or more: no statutory rate, threshold or amount is negative. */
const DECIMAL = /^\d{1,12}(\.\d{1,6})?$/;

function overridesOf(realm: PayrollRealm | null, workspaceId: string): OverrideRow[] {
  if (realm === null) return [];
  return realm.db.prepare(`SELECT * FROM ${realm.tables.statutory_values} WHERE workspace_id = ? ORDER BY valid_from, rowid`).all(workspaceId) as OverrideRow[];
}

/** The value in force for (key, year, canton) on `asOf`: the newest override valid by then, else the shipped row. */
function resolveValue(
  shipped: readonly StatutoryRow[],
  overrides: readonly OverrideRow[],
  key: string,
  year: number,
  canton: string | null,
  asOf: string,
): { value: string; origin: 'shipped' | 'override'; row: StatutoryRow | OverrideRow } | undefined {
  const own = overrides.filter((o) => o.key === key && o.year === year && (o.canton ?? null) === canton && o.valid_from <= asOf);
  const last = own[own.length - 1];
  if (last !== undefined) return { value: last.value, origin: 'override', row: last };
  if (canton !== null) return resolveValue(shipped, overrides, key, year, null, asOf);
  const base = shipped.find((r) => r.key === key && r.year === year);
  return base === undefined ? undefined : { value: base.value, origin: 'shipped', row: base };
}

/** The value in force for a key, inside a realm call; `asOf` defaults to 31 December of the year. */
export function statutoryIn(
  ctx: WorkspaceContext,
  realm: PayrollRealm | null,
  input: { key: string; year: number; canton?: string | null; asOf?: string },
): { value: string; origin: 'shipped' | 'override' } | undefined {
  const hit = resolveValue(STATUTORY_PAYROLL_VALUES, overridesOf(realm, ctx.workspaceId), input.key, input.year, input.canton ?? null, input.asOf ?? `${input.year}-12-31`);
  return hit === undefined ? undefined : { value: hit.value, origin: hit.origin };
}

/** One value of a year and the day it starts. */
export interface DatedValue {
  readonly from: string;
  readonly value: string;
}

/** Every value of a key in `year`, each from its first day (an override may start within the year). */
export function statutoryOver(ctx: WorkspaceContext, realm: PayrollRealm | null, key: string, canton: string | null, year: number): DatedValue[] {
  const first = `${year}-01-01`;
  const days = overridesOf(realm, ctx.workspaceId).filter((o) => o.key === key && o.year === year && (o.canton === null || o.canton === canton) && o.valid_from > first).map((o) => o.valid_from);
  const out: DatedValue[] = [];
  for (const from of [...new Set([first, ...days])].sort()) {
    const value = statutoryIn(ctx, realm, { key, canton, year, asOf: from })?.value;
    if (value !== undefined && value !== out[out.length - 1]?.value) out.push({ from, value });
  }
  return out;
}

/** Every key a run computes with: those of the shipped table. The minimum wage only warns and opens no payroll year. */
export function knownStatutoryKeys(ctx: WorkspaceContext, realm: PayrollRealm | null): string[] {
  return [...new Set([...STATUTORY_KEYS, ...overridesOf(realm, ctx.workspaceId).map((o) => o.key)])].filter((k) => k !== MIN_WAGE_KEY).sort();
}

/** The cantons a key has an override for in a year. */
export function overrideCantons(ctx: WorkspaceContext, realm: PayrollRealm | null, key: string, year: number): string[] {
  return [...new Set(overridesOf(realm, ctx.workspaceId).filter((o) => o.key === key && o.year === year && o.canton !== null).map((o) => o.canton as string))].sort();
}

/** The value of `key` for `year` (and canton) on `asOf`, or `statutory_value_missing`. Reads the realm, writes nothing. */
export function statutoryValue(ctx: WorkspaceContext, input: { key: string; year: number; canton?: string | null; asOf?: string }): Result {
  return realmRead(ctx, (realm) => {
    const hit = statutoryIn(ctx, realm, input);
    if (hit === undefined) return err('statutory_value_missing', { year: input.year, key: input.key });
    return ok({ key: input.key, year: input.year, value: hit.value, origin: hit.origin });
  });
}

/**
 * `list_payroll_statutory`: every (key, year) the table or an override knows, with the value in force and its source. For
 * a year it lists EVERY known key: one without a value reads `value: null` and `missing` names
 * them (a year is complete only when nothing is missing).
 */
export function listPayrollStatutory(ctx: WorkspaceContext, input: { year?: number; key?: string; asOf?: string }): Result {
  if (input.year !== undefined && (!Number.isInteger(input.year) || input.year < 2000 || input.year > 2100)) return err('invalid_input', { field: 'year' });
  if (input.asOf !== undefined && (typeof input.asOf !== 'string' || !isCalendarDay(input.asOf))) return err('invalid_input', { field: 'asOf' });
  return realmRead(ctx, (realm) => {
    const overrides = overridesOf(realm, ctx.workspaceId);
    const pairs = new Map<string, { key: string; year: number; canton: string | null }>();
    for (const r of STATUTORY_PAYROLL_VALUES) pairs.set(`${r.key}|${r.year}|`, { key: r.key, year: r.year, canton: null });
    for (const o of overrides) pairs.set(`${o.key}|${o.year}|${o.canton ?? ''}`, { key: o.key, year: o.year, canton: o.canton });
    if (input.year !== undefined) {
      for (const key of STATUTORY_KEYS) if (!pairs.has(`${key}|${input.year}|`)) pairs.set(`${key}|${input.year}|`, { key, year: input.year, canton: null });
    }
    const missing: MissingReference[] = [];
    const values = [...pairs.values()]
      .filter((p) => (input.year === undefined || p.year === input.year) && (input.key === undefined || p.key === input.key))
      .sort((a, b) => (a.key === b.key ? (a.year === b.year ? (a.canton ?? '').localeCompare(b.canton ?? '') : a.year - b.year) : a.key < b.key ? -1 : 1))
      .map((p) => {
        const asOf = input.asOf ?? `${p.year}-12-31`;
        const shipped = STATUTORY_PAYROLL_VALUES.find((r) => r.key === p.key && r.year === p.year);
        const hit = resolveValue(STATUTORY_PAYROLL_VALUES, overrides, p.key, p.year, p.canton, asOf);
        const own = overrides.filter((o) => o.key === p.key && o.year === p.year && (o.canton ?? null) === p.canton);
        for (const o of own) missing.push(...missingReferences(ctx, TABLE, realm?.tables.statutory_values ?? '', o as unknown as Record<string, unknown>));
        return {
          key: p.key,
          year: p.year,
          canton: p.canton,
          value: hit?.value ?? null,
          origin: hit?.origin ?? null,
          unit: shipped?.unit ?? statutoryUnit(p.key),
          shipped: shipped === undefined ? null : { value: shipped.value, source: shipped.source, stand: shipped.stand, tag: shipped.tag, fetched: shipped.fetched, ...(shipped.note === undefined ? {} : { note: shipped.note }) },
          overrides: own.map((o) => ({ overrideId: o.id, value: o.value, validFrom: o.valid_from, note: o.note, source: o.source, fileId: o.file_id, createdBy: o.created_by, createdAt: o.created_at })),
        };
      });
    const warning = referenceWarning(missing);
    const without = input.year === undefined ? [] : [...new Set(values.filter((v) => v.canton === null && v.value === null).map((v) => v.key))];
    return ok({
      values,
      ...(without.length === 0 ? {} : { missing: { code: 'statutory_value_missing', year: input.year, ...(input.key === undefined ? { keys: without } : { key: input.key }) } }),
      ...(warning === undefined ? {} : { warnings: [warning] }),
    });
  });
}

export interface StatutorySetInput {
  key: string;
  year: number;
  value: unknown;
  note: string;
  validFrom?: string;
  canton?: string | null;
  source?: string | null;
  fileId?: string | null;
  idempotencyKey?: string;
}

/** `payroll_statutory_set`: one dated override of a shipped value, with its note (append-only). */
export function payrollStatutorySet(ctx: WorkspaceContext, input: StatutorySetInput): Result {
  if (typeof input.key !== 'string' || (!STATUTORY_KEYS.includes(input.key) && input.key !== MIN_WAGE_KEY)) return err('invalid_input', { field: 'key', reason: 'an override names a key of the shipped table' });
  if (input.key === MIN_WAGE_KEY && !MIN_WAGE_CANTONS.includes(String(input.canton))) return err('invalid_input', { field: 'canton', values: MIN_WAGE_CANTONS, reason: 'the minimum wage is entered per canton' });
  if (!Number.isInteger(input.year) || input.year < 2000 || input.year > 2100) return err('invalid_input', { field: 'year' });
  const value = typeof input.value === 'number' ? String(input.value) : input.value;
  if (typeof value !== 'string' || !DECIMAL.test(value.trim())) return err('invalid_input', { field: 'value', reason: 'an override carries a value (a decimal number)' });
  if (typeof input.note !== 'string' || input.note.trim().length === 0) return err('invalid_input', { field: 'note', reason: 'an override carries its note (the source the book relies on)' });
  const validFrom = input.validFrom ?? `${input.year}-01-01`;
  if (typeof validFrom !== 'string' || !isCalendarDay(validFrom) || !validFrom.startsWith(`${input.year}-`)) return err('invalid_input', { field: 'validFrom', reason: 'a day of the year the value is for' });
  if (input.canton !== undefined && input.canton !== null && (typeof input.canton !== 'string' || !/^[A-Z]{2}$/.test(input.canton))) return err('invalid_input', { field: 'canton' });
  if (input.source !== undefined && input.source !== null && typeof input.source !== 'string') return err('invalid_input', { field: 'source', reason: 'a text' });
  const values = { file_id: input.fileId ?? null };
  const refused = refuseForeignReferences(ctx, TABLE, values, () => 'fileId');
  if (refused !== null) return refused;
  return realmWrite(ctx, 'payroll_statutory_set', input as unknown as Record<string, unknown>, (realm, audit) => {
    ensureWagetypeSeed(ctx, realm, audit);
    const id = ctx.ids.next('psh_stat');
    realm.db
      .prepare(
        `INSERT INTO ${realm.tables.statutory_values} (id, workspace_id, key, year, valid_from, canton, value, note, source, file_id, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, ctx.workspaceId, input.key, input.year, validFrom, input.canton ?? null, value.trim(), input.note.trim(), input.source ?? null, input.fileId ?? null, ctx.actor, ctx.clock.now());
    audit.record('payroll_statutory_value', id, 'override');
    return ok({ overrideId: id, key: input.key, year: input.year, value: value.trim(), validFrom, realm: realm.kind });
  });
}

// --- in kind (US-Q04.26), pure computations over the table --------------------------------------------------------------

/** A decimal string as an exact fraction (`'0.9'` is 9 over 10), so no float ever decides a Rappen. */
function fractionOf(decimal: string): { num: bigint; den: bigint } {
  const [whole = '0', frac = ''] = decimal.split('.');
  return { num: BigInt(`${whole}${frac}`), den: 10n ** BigInt(frac.length) };
}

/** Minor units (Rappen) of a decimal CHF string, half up. */
export function minorOf(chf: string): number {
  const { num, den } = fractionOf(chf);
  return roundPayroll(num * 100n, den, 'one_rappen');
}

/**
 * The monthly private share of a company car: `in_kind.car_pct_month` of the purchase price (without VAT), at least
 * `in_kind.car_min_month` where the price is under `in_kind.car_min_price`. A price of 0 or less is `invalid_amount`.
 */
export function companyCarMonthlyMinor(values: { pct: string; minMonth: string; minPrice: string }, priceMinor: number): Result {
  if (!Number.isInteger(priceMinor) || priceMinor <= 0) return err('invalid_amount', { field: 'priceMinor' });
  const pct = fractionOf(values.pct);
  const share = roundPayroll(BigInt(priceMinor) * pct.num, pct.den * 100n, 'one_rappen');
  const floor = priceMinor < minorOf(values.minPrice) ? minorOf(values.minMonth) : 0;
  return ok({ amountMinor: Math.max(share, floor) });
}

/** Board and lodging for `days` at the table's daily rates (`full` uses the full board and lodging rate). */
export function boardLodgingMinor(rates: Readonly<Record<string, string>>, days: number, parts: readonly ('breakfast' | 'lunch' | 'dinner' | 'lodging' | 'full_board_lodging')[]): Result {
  if (!Number.isInteger(days) || days < 0) return err('invalid_input', { field: 'days' });
  let perDay = 0;
  for (const p of parts) {
    const rate = rates[p];
    if (rate === undefined) return err('statutory_value_missing', { key: `in_kind.${p}_day` });
    perDay += minorOf(rate);
  }
  return ok({ amountMinor: perDay * days });
}

/** Re-exported for tests: the overrides of a realm connection. */
export function statutoryOverridesOf(db: Database.Database, table: string, workspaceId: string): number {
  return (db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?`).get(workspaceId) as { n: number }).n;
}
