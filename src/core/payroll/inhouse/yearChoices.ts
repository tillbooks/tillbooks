/**
 * Lohn L5, paper 5 slice B: THE COMPANY'S CHOICES OF A PAYROLL YEAR, one dated row for each year (D172).
 *
 * Where the law leaves the employer a choice about the contributions, a setting holds it. A year is settled as one, so it
 * needs one answer: the first release of the year writes the settings down as that year's row, and from then on every run,
 * correction and replacement of the year reads the newest row and never the settings. A changed setting is for the next
 * year. Changing the running year is a call of its own, `payroll_year_choices_set`: a person's decision, audited, with a
 * reason where the company keeps one, and it holds for the whole year: the next run settles the months before it.
 *
 * A trial payroll (`payroll.mode = handoff`) releases nothing, so it has no such row and reads today's settings.
 */

import { isGovernedSeat } from '../../access/capability.js';
import type { WorkspaceContext } from '../../context.js';
import { err, ok } from '../../result.js';
import type { Result } from '../../result.js';
import { getSetting } from '../../settings/settings.js';
import { payrollModeOf, realmRead, realmWrite } from './realm.js';
import type { PayrollRealm, RealmAudit } from './realm.js';
import { LIVE_ONLY_TABLES, YEAR_CHOICES } from './schema.js';
import type { YearChoiceColumn } from './schema.js';
import type { SocialSettings } from './social.js';
import { insertRow, textOrNull } from './versions.js';

const TABLE = LIVE_ONLY_TABLES.find((t) => t.name === 'year_choices')!;

/** The choices as the settings and the table spell them, by column. */
export type YearChoices = Readonly<Record<YearChoiceColumn, string>>;

const COLUMNS = Object.keys(YEAR_CHOICES) as YearChoiceColumn[];
const settingOf = (column: YearChoiceColumn): string => `payroll.${column}`;
/** The field of the verb for a column: `alv_ceiling_method` is `alvCeilingMethod`. */
const fieldOf = (column: YearChoiceColumn): string => column.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());

interface YearChoiceRow extends YearChoices {
  readonly id: string;
  readonly year: number;
  readonly origin: 'first_release' | 'person';
  readonly run_id: string | null;
  readonly reason: string | null;
  readonly created_by: string;
  readonly created_at: string;
}

/** The rows of a year, oldest first. Only the live realm has any. */
function rowsOf(realm: PayrollRealm | null, workspaceId: string, year: number): YearChoiceRow[] {
  if (realm === null || realm.kind !== 'live') return [];
  return realm.db.prepare(`SELECT * FROM ${realm.tables.year_choices} WHERE workspace_id = ? AND year = ? ORDER BY rowid`).all(workspaceId, year) as YearChoiceRow[];
}

const pick = (row: YearChoices): YearChoices => Object.fromEntries(COLUMNS.map((c) => [c, row[c]])) as YearChoices;

/** The choices as the settings stand today. */
const settingsNow = (ctx: WorkspaceContext): YearChoices => Object.fromEntries(COLUMNS.map((c) => [c, getSetting<string>(ctx, settingOf(c))])) as YearChoices;

const socialOfChoices = (c: YearChoices): SocialSettings => ({
  alvMethod: c.alv_ceiling_method as SocialSettings['alvMethod'],
  smallWageRule: c.small_wage_rule as SocialSettings['smallWageRule'],
  smallWageCatchup: c.small_wage_catchup as SocialSettings['smallWageCatchup'],
  catchupShortfall: c.catchup_shortfall as SocialSettings['catchupShortfall'],
  household: c.household_employer === 'on',
  culture: c.culture_employer === 'on',
  refundOrder: c.refund_order as SocialSettings['refundOrder'],
  fundChangeInMonth: c.fund_change_in_month as SocialSettings['fundChangeInMonth'],
  bvgPartMonth: c.bvg_part_month as SocialSettings['bvgPartMonth'],
  bvgWageChange: c.bvg_wage_change as SocialSettings['bvgWageChange'],
  bvgOwnCredits: c.bvg_own_credits === 'on',
});

/** What a run of `year` computes with: the year's newest row, else today's settings. */
export function yearChoicesOf(ctx: WorkspaceContext, realm: PayrollRealm, year: number): SocialSettings {
  const row = rowsOf(realm, ctx.workspaceId, year).pop();
  return socialOfChoices(row === undefined ? settingsNow(ctx) : row);
}

/** The first release of a year writes its row; every later one finds it. Called within the release's own write. */
export function fixYearChoices(ctx: WorkspaceContext, realm: PayrollRealm, audit: RealmAudit, year: number, runId: string): void {
  if (rowsOf(realm, ctx.workspaceId, year).length > 0) return;
  const id = ctx.ids.next('pay_choice');
  insertRow(ctx, realm, TABLE, { id, year, ...settingsNow(ctx), origin: 'first_release', run_id: runId });
  audit.record('payroll_year_choices', id, 'fixed');
}

const viewOf = (c: YearChoices): Record<string, string> => Object.fromEntries(COLUMNS.map((k) => [fieldOf(k), c[k]]));
/** What differs, field by field, or an empty list. */
const changes = (from: YearChoices, to: YearChoices): { field: string; from: string; to: string }[] =>
  COLUMNS.filter((c) => from[c] !== to[c]).map((c) => ({ field: fieldOf(c), from: from[c], to: to[c] }));

const badYear = (year: unknown): Result | null => (Number.isInteger(year) && (year as number) >= 2000 && (year as number) <= 2100 ? null : err('invalid_input', { field: 'year' }));

/** `payroll_year_choices_get`: what the year computes with, where it comes from, and every change of it. */
export function payrollYearChoicesGet(ctx: WorkspaceContext, input: { readonly year: number }): Result {
  const bad = badYear(input.year);
  if (bad !== null) return bad;
  return realmRead(ctx, (realm) => {
    const rows = rowsOf(realm, ctx.workspaceId, input.year);
    const settings = settingsNow(ctx);
    const newest = rows[rows.length - 1];
    return ok({
      year: input.year,
      // Not fixed: no run of the year was released, and a changed setting still counts for it.
      fixed: newest !== undefined,
      choices: viewOf(newest === undefined ? settings : pick(newest)),
      ...(newest === undefined ? {} : { settingsDiffer: changes(pick(newest), settings).map(({ field, from, to }) => ({ field, year: from, setting: to })) }),
      history: rows.map((r, i) => ({
        origin: r.origin,
        by: r.created_by,
        at: r.created_at,
        ...(r.run_id === null ? {} : { runId: r.run_id }),
        ...(r.reason === null ? {} : { reason: r.reason }),
        ...(i === 0 ? {} : { changed: changes(pick(rows[i - 1]!), pick(r)) }),
      })),
      ...(realm === null ? {} : { realm: realm.kind }),
    });
  });
}

export type YearChoicesInput = { readonly year: number; readonly reason?: string | null; readonly preview?: boolean; readonly idempotencyKey?: string } & Readonly<Record<string, unknown>>;

/**
 * `payroll_year_choices_set`: change what a year already fixed computes with. Only the fields given change; the row before
 * stays. The released runs stay as they are: what the year owes differently is written by the next run of the year, or by
 * a correction of its December.
 */
export function payrollYearChoicesSet(ctx: WorkspaceContext, input: YearChoicesInput): Result {
  if (isGovernedSeat(ctx.store, ctx.actor)) return err('person_only', { reason: 'a person decides how the contributions of a year are computed, never an agent' });
  const mode = payrollModeOf(ctx);
  if (mode === 'off') return err('payroll_mode_off', { reason: 'payroll is switched off for this book' });
  if (mode !== 'inhouse') return trial();
  const bad = badYear(input.year);
  if (bad !== null) return bad;
  const wanted: Partial<Record<YearChoiceColumn, string>> = {};
  for (const c of COLUMNS) {
    const value = input[fieldOf(c)];
    if (value === undefined) continue;
    if (!(YEAR_CHOICES[c] as readonly unknown[]).includes(value)) return err('invalid_input', { field: fieldOf(c), values: YEAR_CHOICES[c] });
    wanted[c] = value as string;
  }
  if (Object.keys(wanted).length === 0) return err('invalid_input', { field: 'year', reason: 'name at least one choice', fields: COLUMNS.map(fieldOf) });
  return realmWrite(
    ctx,
    'payroll_year_choices_set',
    input as Record<string, unknown>,
    (realm, audit) => {
      if (realm.kind !== 'live') return trial();
      const before = rowsOf(realm, ctx.workspaceId, input.year).pop();
      if (before === undefined) {
        return err('year_choices_open', { year: input.year, settings: COLUMNS.filter((c) => wanted[c] !== undefined).map(settingOf), hint: 'no run of this year is released yet: change the setting, it still counts for the year' });
      }
      const after = { ...pick(before), ...wanted } as YearChoices;
      const changed = changes(pick(before), after);
      const base = { year: input.year, choices: viewOf(after), changed, realm: realm.kind };
      if (changed.length === 0) return ok({ ...base, unchanged: true });
      const id = ctx.ids.next('pay_choice');
      insertRow(ctx, realm, TABLE, { id, year: input.year, ...after, origin: 'person', reason: textOrNull(input.reason) });
      audit.record('payroll_year_choices', id, 'changed');
      return ok({ ...base, ...(input.preview === true ? { preview: true } : {}) });
    },
    { preview: input.preview === true },
  );
}

const trial = (): Result => err('payroll_mode_not_inhouse', { reason: 'the payroll of this book still comes from your provider: a trial run reads the settings as they stand' });
