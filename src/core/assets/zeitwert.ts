/**
 * D241 an-ch-vat-zeitwert: the input tax still in an asset's Zeitwert, the figure a change of use corrects
 * (MWSTG Art. 31 Eigenverbrauch, Art. 32 Einlageentsteuerung). The statute reduces the input tax linearly
 * by one fifth for every elapsed year of a movable good and by one twentieth for an immovable one,
 * whatever the books depreciate; the book depreciation and this schedule are two different figures on
 * the same asset (anlagen-reference §2.6).
 *
 * A READ beside the books: it posts nothing and files nothing. The correction itself waits for A52
 * ("Eigenverbrauch, Einlageentsteuerung und Meldeverfahren", reserved, no file).
 *
 * D172: how the years count is a setting, `assets.zeitwert_years`. `tax_periods` (default) is MWSTV Art. 70
 * Abs. 2 (read on fedlex, version of 28.10.2026): in the first tax period of use the loss of value counts for
 * the whole period, and in the last, not yet elapsed one there is none, unless the change of use falls on its
 * last day; the tax period is the calendar year (MWSTG 34 Abs. 2). The alternatives: `full_years`, completed
 * twelve-month periods since the start of use; `started_years`, every calendar year begun, the current one
 * included.
 *
 * Off by default with the rest of the Vorsteuer tracking (`assets.input_tax_tracking`). §H-TENANT.
 */

import type { WorkspaceContext } from '../context.js';
import type { Result } from '../result.js';
import { ok, err } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { bookToday } from '../time/day.js';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Years of use counted at `asOf` for a use that started on `start` (both ISO dates). */
export type ZeitwertYears = 'tax_periods' | 'full_years' | 'started_years';

export function zeitwertYears(start: string, asOf: string, mode: ZeitwertYears): number {
  if (asOf < start) return 0;
  const [sy, sm, sd] = start.split('-').map(Number) as [number, number, number];
  const [ay, am, ad] = asOf.split('-').map(Number) as [number, number, number];
  if (mode === 'tax_periods') return ay - sy + (asOf.slice(5) === '12-31' ? 1 : 0);
  if (mode === 'started_years') return ay - sy + 1;
  let months = (ay - sy) * 12 + (am - sm);
  if (ad < sd) months -= 1;
  return Math.floor(Math.max(0, months) / 12);
}

/** The input tax left in the Zeitwert: one fifth (movable) or one twentieth (immovable) gone per year. */
export function zeitwertRappen(inputTax: number, years: number, kind: 'movable' | 'immovable'): number {
  const life = kind === 'immovable' ? 20 : 5;
  const left = Math.max(0, life - years);
  return Math.round((inputTax * left) / life);
}

export function assetInputTaxZeitwert(ctx: WorkspaceContext, input: { asOfDate?: string; assetId?: string }): Result {
  if (getSetting<boolean>(ctx, 'assets.input_tax_tracking') !== true) {
    return err('setting_off', { setting: 'assets.input_tax_tracking' });
  }
  const asOf = typeof input.asOfDate === 'string' ? input.asOfDate : bookToday(ctx);
  if (!ISO_DATE.test(asOf)) return err('invalid_input', { field: 'asOfDate' });
  const set = getSetting<string>(ctx, 'assets.zeitwert_years');
  const mode: ZeitwertYears = set === 'started_years' || set === 'full_years' ? set : 'tax_periods';
  const rows = ctx.store.db
    .prepare(
      `SELECT a.id, a.number, a.name, a.input_tax_rappen,
              COALESCE(a.vat_property_kind, c.vat_property_kind, 'movable') AS kind,
              COALESCE(NULLIF(a.depreciation_start_date, ''), a.acquisition_date) AS start
         FROM asset a LEFT JOIN asset_category c ON c.id = a.category_id AND c.workspace_id = a.workspace_id
        WHERE a.workspace_id = ? AND a.status IN ('active', 'fully_depreciated')
          AND a.input_tax_rappen IS NOT NULL AND a.input_tax_rappen > 0
          ${typeof input.assetId === 'string' ? 'AND a.id = ?' : ''}
        ORDER BY a.number`,
    )
    .all(...[ctx.workspaceId, ...(typeof input.assetId === 'string' ? [input.assetId] : [])]) as {
    id: string;
    number: string;
    name: string;
    input_tax_rappen: number;
    kind: string;
    start: string;
  }[];
  const assets = rows.map((r) => {
    const kind = r.kind === 'immovable' ? 'immovable' : 'movable';
    const years = zeitwertYears(r.start, asOf, mode);
    return {
      assetId: r.id,
      number: r.number,
      name: r.name,
      propertyKind: kind,
      inUseSince: r.start,
      inputTaxRappen: r.input_tax_rappen,
      yearsCounted: years,
      zeitwertInputTaxRappen: zeitwertRappen(r.input_tax_rappen, years, kind),
    };
  });
  return ok({
    asOfDate: asOf,
    yearsMode: mode,
    assets,
    totalZeitwertInputTaxRappen: assets.reduce((s, a) => s + a.zeitwertInputTaxRappen, 0),
  });
}
