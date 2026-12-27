/**
 * Lohn L3, US-Q04.42: ONE STEP TO OPEN A PAYROLL YEAR. `payroll_year_open` lists what changes (the statutory values and the
 * insurer rates of the year beside the year before, and what is still missing), the official texts to look up again because
 * the version read is older than the year (`sourcesToCheck`), and the AHV waivers that go on; with `confirm: true` it writes one `*_years` row with the values as they stood and one `*_person_pay` row per waiver carried
 * over. It writes only the realm's own tables, never a `payroll_profile` version (r3 R2).
 *
 * A value counts as confirmed only while it still equals what was confirmed: a later change asks for a new confirm, and
 * until then the run answers `statutory_value_missing` (`confirmedStatutory`, read by L5 and later slices). The source
 * tax tariffs join with their own slice (L9).
 */

import type { WorkspaceContext } from '../../context.js';
import { err, ok } from '../../result.js';
import type { Result } from '../../result.js';
import { getSetting } from '../../settings/settings.js';
import { bookPeopleFrom, personAge } from './bookFacts.js';
import { contractsIn, insurerRows, ratesFor } from './insurers.js';
import type { RateLine } from './insurers.js';
import { activeWaiver, carryWaiver, personPayRows } from './personPay.js';
import type { PersonPayRow } from './personPay.js';
import { realmRead, realmWrite } from './realm.js';
import type { PayrollRealm } from './realm.js';
import { INHOUSE_TABLES } from './schema.js';
import { knownStatutoryKeys, overrideCantons, statutoryIn, statutoryOver } from './statutory.js';
import type { DatedValue } from './statutory.js';
import { sourcesToCheck } from './statutoryTable.js';
import { insertRow } from './versions.js';
import { ensureWagetypeSeed } from './wagetypes.js';

const TABLE = INHOUSE_TABLES.find((t) => t.name === 'years')!;

interface StatutoryLine {
  readonly key: string;
  readonly canton: string | null;
  /** The value at the end of the year; `values` names every one with its first day when it changes within the year. */
  readonly value: string | null;
  readonly previous: string | null;
  readonly values: readonly DatedValue[];
}

interface InsurerLine {
  readonly contractId: string;
  readonly kind: string | null;
  readonly name: string | null;
  readonly rates: readonly RateLine[] | null;
  readonly previous: readonly RateLine[] | null;
}

/** What one confirmation stored. */
export interface ConfirmedYear {
  readonly statutory: Readonly<Record<string, readonly DatedValue[]>>;
  readonly insurers: Readonly<Record<string, readonly RateLine[]>>;
}

const nameOf = (key: string, canton: string | null): string => (canton === null ? key : `${key}|${canton}`);

function statutoryLines(ctx: WorkspaceContext, realm: PayrollRealm | null, year: number): StatutoryLine[] {
  const at = (key: string, canton: string | null, y: number): string | null => statutoryIn(ctx, realm, { key, canton, year: y })?.value ?? null;
  return knownStatutoryKeys(ctx, realm).flatMap((key) =>
    [null, ...new Set([...overrideCantons(ctx, realm, key, year), ...overrideCantons(ctx, realm, key, year - 1)])].map((canton) => ({ key, canton, value: at(key, canton, year), previous: at(key, canton, year - 1), values: statutoryOver(ctx, realm, key, canton, year) })),
  );
}

function insurerLines(ctx: WorkspaceContext, realm: PayrollRealm | null, year: number): InsurerLine[] {
  if (realm === null) return [];
  const rows = insurerRows(realm, ctx.workspaceId);
  return contractsIn(rows, year).map((c) => ({ contractId: c.contract_id, kind: c.kind, name: c.name, rates: ratesFor(rows, c.contract_id, year) ?? null, previous: ratesFor(rows, c.contract_id, year - 1) ?? null }));
}

/** What a confirmation of `year` would store now: every value that is there. */
function snapshot(statutory: readonly StatutoryLine[], insurers: readonly InsurerLine[]): ConfirmedYear {
  return {
    statutory: Object.fromEntries(statutory.filter((l) => l.values.length > 0).map((l) => [nameOf(l.key, l.canton), l.values])),
    insurers: Object.fromEntries(insurers.filter((l) => l.rates !== null).map((l) => [l.contractId, l.rates as readonly RateLine[]])),
  };
}

/** The newest confirmation of a year, or undefined. */
export function confirmedYear(realm: PayrollRealm | null, workspaceId: string, year: number): ConfirmedYear | undefined {
  if (realm === null) return undefined;
  const row = realm.db.prepare(`SELECT confirmed_json FROM ${realm.tables.years} WHERE workspace_id = ? AND year = ? ORDER BY rowid DESC LIMIT 1`).get(workspaceId, year) as { confirmed_json: string } | undefined;
  return row === undefined ? undefined : (JSON.parse(row.confirmed_json) as ConfirmedYear);
}

/**
 * A statutory value the run may compute with: in force on `asOf` (the run's own day; default 31 December) and confirmed
 * for that day, else `statutory_value_missing`.
 */
export function confirmedStatutory(ctx: WorkspaceContext, realm: PayrollRealm | null, input: { key: string; year: number; canton?: string | null; asOf?: string }): Result {
  const now = statutoryIn(ctx, realm, input);
  if (now === undefined) return err('statutory_value_missing', { year: input.year, key: input.key });
  const confirmed = confirmedYear(realm, ctx.workspaceId, input.year)?.statutory;
  const canton = input.canton ?? null;
  const stored = confirmed?.[nameOf(input.key, canton)] ?? confirmed?.[input.key];
  const day = input.asOf ?? `${input.year}-12-31`;
  if (stored?.filter((v) => v.from <= day).pop()?.value !== now.value) return err('statutory_value_missing', { year: input.year, key: input.key, confirmed: false, reason: 'the value is not confirmed for this year (payroll_year_open)' });
  return ok({ key: input.key, year: input.year, value: now.value, origin: now.origin });
}

/** The waivers in force when the year opens, of everyone still employed, less those already carried or declared for it. */
function waiversToCarry(ctx: WorkspaceContext, realm: PayrollRealm | null, day: string): PersonPayRow[] {
  if (realm === null) return [];
  return bookPeopleFrom(ctx, day)
    .map((p) => activeWaiver(personPayRows(realm, ctx.workspaceId, p.id), day))
    .filter((w): w is PersonPayRow => w !== undefined && w.valid_from < day);
}

/** Everyone past the reference age in some month of the year: whom `payroll.freibetrag_reminder = on` names. */
function peopleToAsk(ctx: WorkspaceContext, realm: PayrollRealm | null, year: number): Record<string, unknown>[] {
  const day = `${year}-01-01`;
  return bookPeopleFrom(ctx, day)
    .filter((p) => {
      const reference = personAge(ctx, p.id).reference;
      return reference !== null && reference.month < `${year}-12`;
    })
    .map((p) => ({ employeeId: p.id, name: p.name, waiver: realm !== null && activeWaiver(personPayRows(realm, ctx.workspaceId, p.id), day) !== undefined }));
}

function answer(ctx: WorkspaceContext, realm: PayrollRealm | null, year: number, statutory: readonly StatutoryLine[], insurers: readonly InsurerLine[], waivers: number): Record<string, unknown> {
  return {
    year,
    statutory: statutory.map(({ values, ...l }) => (values.length > 1 ? { ...l, values } : l)),
    insurers,
    missing: [
      // Also a value that only starts within the year: the months before it have none.
      ...statutory.filter((l) => l.values[0]?.from !== `${year}-01-01`).map((l) => ({ code: 'statutory_value_missing', year, key: l.key, ...(l.canton === null ? {} : { canton: l.canton }) })),
      ...insurers.filter((l) => l.rates === null).map((l) => ({ code: 'insurer_rates_missing', year, contractId: l.contractId })),
    ],
    sourcesToCheck: sourcesToCheck(year),
    waiversCarried: waivers,
    ...(getSetting<string>(ctx, 'payroll.freibetrag_reminder') === 'on' ? { askAboutFreibetrag: peopleToAsk(ctx, realm, year) } : {}),
  };
}

/** `payroll_year_open`: without `confirm` the list, writing nothing; with it, the confirmation and the waivers carried. */
export function payrollYearOpen(ctx: WorkspaceContext, input: { year: number; confirm?: boolean; idempotencyKey?: string }): Result {
  const { year } = input;
  if (!Number.isInteger(year) || year < 2000 || year > 2100) return err('invalid_input', { field: 'year' });
  const day = `${year}-01-01`;
  if (input.confirm !== true) {
    return realmRead(ctx, (realm) => ok({ confirmed: false, ...answer(ctx, realm, year, statutoryLines(ctx, realm, year), insurerLines(ctx, realm, year), waiversToCarry(ctx, realm, day).length) }));
  }
  return realmWrite(ctx, 'payroll_year_open', input as unknown as Record<string, unknown>, (realm, audit) => {
    ensureWagetypeSeed(ctx, realm, audit);
    const statutory = statutoryLines(ctx, realm, year);
    const insurers = insurerLines(ctx, realm, year);
    const waivers = waiversToCarry(ctx, realm, day);
    const now = snapshot(statutory, insurers);
    const base = answer(ctx, realm, year, statutory, insurers, waivers.length);
    if (waivers.length === 0 && JSON.stringify(confirmedYear(realm, ctx.workspaceId, year)) === JSON.stringify(now)) return ok({ confirmed: true, unchanged: true, ...base, realm: realm.kind });
    const id = ctx.ids.next('psh_year');
    insertRow(ctx, realm, TABLE, { id, year, confirmed_json: JSON.stringify(now), waivers_carried: waivers.length });
    audit.record('payroll_year', id, 'open');
    for (const w of waivers) audit.record('payroll_person_pay', carryWaiver(ctx, realm, w, day), 'carry');
    return ok({ confirmed: true, yearId: id, ...base, realm: realm.kind });
  });
}
