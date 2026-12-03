/**
 * D241 an-cat-seed (US-H00.9): a new book starts with the Swiss fixed-asset categories at the normal
 * rates of the ESTV Merkblatt A 1995 (direct federal tax), on the KMU chart's accounts.
 *
 * `assets.category_seed` picks the form (D172):
 * - `estv_degressive` (default, decisions a1 and a2): declining balance at the Merkblatt's rate on the
 *   book value;
 * - `estv_linear`: straight line at half the rate on cost (the Merkblatt's halving rule), the useful
 *   life being 12 / (rate / 2) years, rounded to whole months;
 * - `none`: nothing.
 *
 * Every category carries the Merkblatt rate on the book value as `taxMaxRateBp` and its class as
 * `estvClass`, the read the tax-allowable report compares against (an-ch-tax-allowable).
 *
 * SOURCE, honestly: the rates are the table of `docs/ux/benchmarks/anlagen-reference.md` §2.6, read from
 * a cantonal copy of the Merkblatt in the 24.11.2026 night run. The ESTV and fedlex hosts were refused by
 * this build's network policy, so the money-path critic re-reads the Merkblatt before landing (open
 * point 1 of the area handoff). Each rate is a plain value on its category: the owner edits it there.
 *
 * Only a NEW book is seeded (onboarding), never an existing one (U3); a seed is idempotent on the code,
 * so a replayed onboarding or a second call adds nothing.
 */

import type { WorkspaceContext } from '../context.js';
import type { Result } from '../result.js';
import { ok, err } from '../result.js';
import { createAssetCategory } from './category.js';

export type CategorySeedMode = 'estv_degressive' | 'estv_linear' | 'none';
export const CATEGORY_SEED_MODES: ReadonlySet<string> = new Set(['estv_degressive', 'estv_linear', 'none']);

interface SeedCategory {
  code: string;
  name: string;
  /** The Merkblatt A 1995 normal rate on the book value, basis points; 0 for land (never depreciated). */
  rateBp: number;
  estvClass: string;
  asset: string;
  contra: string;
  property: 'movable' | 'immovable';
}

/** The Merkblatt classes a small Swiss business meets, on the KMU accounts (an-ch-accounts). */
export const ESTV_SEED: readonly SeedCategory[] = [
  { code: 'MOB', name: 'Mobiliar und Einrichtungen', rateBp: 2500, estvClass: 'Geschäftsmobiliar und Einrichtungen', asset: '1510', contra: '1519', property: 'movable' },
  { code: 'MAS', name: 'Produktionsmaschinen', rateBp: 3000, estvClass: 'Produktionsmaschinen', asset: '1500', contra: '1509', property: 'movable' },
  { code: 'FZG', name: 'Motorfahrzeuge', rateBp: 4000, estvClass: 'Motorfahrzeuge', asset: '1530', contra: '1539', property: 'movable' },
  { code: 'EDV', name: 'Informatik, Hard- und Software', rateBp: 4000, estvClass: 'EDV (Hard- und Software)', asset: '1520', contra: '1529', property: 'movable' },
  { code: 'WZG', name: 'Werkzeuge und Geräte', rateBp: 4500, estvClass: 'Werkzeuge und Geräte', asset: '1540', contra: '1549', property: 'movable' },
  { code: 'IMM', name: 'Immaterielle Werte', rateBp: 4000, estvClass: 'Immaterielle Werte', asset: '1700', contra: '1709', property: 'movable' },
  { code: 'GESH', name: 'Geschäftshaus (Gebäude allein)', rateBp: 400, estvClass: 'Geschäftshäuser', asset: '1600', contra: '1609', property: 'immovable' },
  { code: 'FABR', name: 'Fabrik-, Lager- und Gewerbebau (Gebäude allein)', rateBp: 800, estvClass: 'Fabrik-, Lager- und Gewerbebauten', asset: '1600', contra: '1609', property: 'immovable' },
  { code: 'LAND', name: 'Land', rateBp: 0, estvClass: 'Land', asset: '1600', contra: '1609', property: 'immovable' },
];

/** The straight-line life in months for a Merkblatt rate under the halving rule: 12 / (rate / 2) years. */
export function linearLifeMonths(rateBp: number): number {
  return Math.round((12 * 10000 * 2) / rateBp);
}

/**
 * Seed the categories into this workspace in `mode`. A code the book already has is left alone; a seed
 * account the chart lacks (a chart edited before the seed ran) skips its category and is named in
 * `skipped`, never invented. §H-TENANT: every read and write runs under `ctx.workspaceId`.
 */
export function seedAssetCategories(ctx: WorkspaceContext, mode: string): Result {
  if (!CATEGORY_SEED_MODES.has(mode)) return err('invalid_input', { field: 'assetCategorySeed', allowed: [...CATEGORY_SEED_MODES] });
  if (mode === 'none') return ok({ seeded: [], skipped: [] });
  const accountId = (n: string): string | undefined =>
    (ctx.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(ctx.workspaceId, n) as { id: string } | undefined)?.id;
  const expense = accountId('6800');
  const seeded: string[] = [];
  const skipped: { code: string; missingAccount: string }[] = [];
  for (const c of ESTV_SEED) {
    const asset = accountId(c.asset);
    const contra = accountId(c.contra);
    const missing = asset === undefined ? c.asset : contra === undefined ? c.contra : expense === undefined ? '6800' : null;
    if (missing !== null) {
      skipped.push({ code: c.code, missingAccount: missing });
      continue;
    }
    const exists = ctx.store.db
      .prepare('SELECT 1 FROM asset_category WHERE workspace_id = ? AND lower(code) = lower(?)')
      .get(ctx.workspaceId, c.code);
    // The code check is the seed's idempotency; the inner key is minted (K1), never derivable.
    if (exists !== undefined) continue;
    const land = c.rateBp === 0;
    const linear = mode === 'estv_linear';
    const r = createAssetCategory(ctx, {
      code: c.code,
      name: c.name,
      depreciationMethod: land ? 'none' : linear ? 'straight_line' : 'declining_balance',
      ...(land ? {} : { usefulLifeMonths: linearLifeMonths(c.rateBp) }),
      ...(land || linear ? {} : { decliningRateBp: c.rateBp }),
      glAssetAccountId: asset as string,
      glAccumDeprAccountId: contra as string,
      glDeprExpenseAccountId: expense as string,
      vatPropertyKind: c.property,
      estvClass: c.estvClass,
      ...(land ? {} : { taxMaxRateBp: c.rateBp }),
      idempotencyKey: JSON.stringify(['asset_category_seed', ctx.ids.next('acs')]),
    });
    if (!r.ok) return r;
    seeded.push(c.code);
  }
  return ok({ seeded, skipped });
}
