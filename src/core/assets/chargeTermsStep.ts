/**
 * THE STEP TO GENERATION 52: `asset_charge_terms` for every charge posted before it (US-H02.14).
 *
 * A book from before holds the asset's terms of today and, per method change, what stood before it. No refund of a
 * supplier can be in it, so the changes are the only thing that moved the terms, and walking back over them gives the terms
 * a line was worked out with. What the book never said (whether a life or a total was corrected, by which rule a degressive
 * month ran) is a fixed list of readings, and the calculators that post are asked for each: a reading fits only if every
 * month comes out to the Rappen, and two that fit are told apart by what the refund itself would work out
 * (`causedInMonths`). This file has no formula of its own and nothing here fits without an equal amount
 * (`docs/planning/design/asset-refund-paper.md`, Parts 2b and 2c). A charge no reading gives is marked `estimated`, and a refund
 * that needs it says so.
 */
import type { Database } from 'better-sqlite3';
import type { WorkspaceContext } from '../context.js';
import { settingDef, type SettingValue } from '../settings/registry.js';
import { getSetting } from '../settings/settings.js';
import { fiscalYearStartOf } from '../ledger/periods.js';
import { chargeTermsOf, writeTerms, type ChargeTerms } from './chargeTerms.js';
import { businessYearOf, calculateDepreciation, daysInPeriod } from './depreciation/engine.js';
import type { AssetSnapshot, CalcContext } from './depreciation/types.js';
import { chargedInMonths, chargedInYear, depreciationStartDate, lineMonthAmounts, monthsFrom, monthsWrittenOff, spanOptions, startMonth } from './depreciationSpan.js';
import type { LineMonthsRow, SpanAssetRow } from './depreciationSpan.js';
import { causedAtTakeover, causedInMonths, COST_EVENTS, sharesBase } from './costReductionRows.js';
import { orderRestoredRegisters } from './restoredOrder.js';
import { monthsShift, residualAfter, splitOrigin } from './splitHistory.js';

interface Terms extends Pick<ChargeTerms, 'method' | 'life' | 'rateBp' | 'lifeFrom' | 'unitsCorrected'> {
  total: number | null;
  startDate: string | null;
}

interface ChangeRow {
  effective_period: string;
  new_method: string;
  old_method: string;
  old_useful_life_months: number | null;
  old_declining_rate_bp: number | null;
  old_total_estimated_units: number | null;
  new_total_estimated_units: number | null;
  old_depreciation_start_date: string | null;
  new_depreciation_start_date: string | null;
  created_at: string;
}

interface HistoryRow extends Omit<LineMonthsRow, 'amount_rappen'> {
  at: number;
  run_status: string | null;
  id: string;
  type: string;
  dc: number;
  da: number;
  made: string;
  amount_rappen: number | null;
  accumulated_before_rappen: number;
  accumulated_after_rappen: number;
  nbv_after_rappen: number;
  units_produced: number | null;
  days_in_service: number | null;
  pro_rata: string | null;
  calculated_at: string | null;
}

interface Before {
  /** The place of the last row written before the change. */
  at: number;
  written: string;
  terms: Terms;
  before: Corrected;
  /** It stated another start: the month a corrected life counted from may have been another one before it. */
  restated: boolean;
  /** It keeps a total or a start: no published beta made it. */
  newer: boolean;
}

/** What had been corrected in use at one moment in an asset's life, as far as its changes tell. */
interface Corrected {
  life: boolean;
  units: boolean;
  /** The units made before were on record: worked out at the first change of an asset by output whose total was stated. No total is corrected without them. */
  known: boolean;
  /** Nothing can have been corrected: no change came before, here or where a part was split off. */
  untouched: boolean;
}

/** The register of one asset, each charge with its line and run. */
function historyOf(ctx: WorkspaceContext, assetId: string): HistoryRow[] {
  return ctx.store.db
    .prepare(
      `SELECT t.rowid AS at, t.id, t.type, t.delta_cost_rappen AS dc, t.delta_accum_depr_rappen AS da, t.created_at AS made,
              l.amount_rappen, l.from_period, l.months, l.month_amounts, l.accumulated_before_rappen, l.accumulated_after_rappen, l.nbv_after_rappen,
              l.units_produced, l.days_in_service, l.pro_rata, r.period, r.period_end, r.calculated_at, r.status AS run_status
         FROM asset_transaction t
         LEFT JOIN asset_depreciation_run r ON t.type = 'depreciation' AND r.workspace_id = t.workspace_id AND r.journal_entry_id = t.journal_entry_id
         LEFT JOIN asset_depreciation_line l ON l.workspace_id = r.workspace_id AND l.run_id = r.id AND l.asset_id = t.asset_id
        WHERE t.workspace_id = ? AND t.asset_id = ? ORDER BY t.rowid`,
    )
    .all(ctx.workspaceId, assetId) as HistoryRow[];
}

/**
 * A line worked out by a published beta. Lines carry their pro-rata rule since the release that first corrected a life or a
 * total, and none before it does: in such a line nothing was corrected (Part 2b, point 6).
 */
const byBeta = (r: HistoryRow): boolean => r.amount_rappen !== null && r.pro_rata === null;

/** What a part split off took over from the asset it comes from. */
function atSplit(ctx: WorkspaceContext, a: SpanAssetRow): Corrected {
  const origin = splitOrigin(ctx, a.id);
  if (origin === null) return { life: false, units: false, known: false, untouched: true };
  const whole = ctx.store.db.prepare('SELECT * FROM asset WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, origin.assetId) as SpanAssetRow;
  const next = chainOf(ctx, whole, historyOf(ctx, whole.id)).find((c) => c.at >= origin.at);
  if (next !== undefined) return { ...next.before, known: next.before.known || byOutput(next.terms.method, next.terms.total) };
  const corrected = { life: typeof whole.life_from === 'string', units: whole.units_corrected === 1 };
  return { ...corrected, known: typeof whole.units_made_before === 'number' || byOutput(whole.depreciation_method, totalOf(whole)), untouched: !corrected.life && !corrected.units };
}

const byOutput = (method: string, total: number | null): boolean => method === 'units_of_production' && total !== null;

/** The terms before each change, oldest first. */
function chainOf(ctx: WorkspaceContext, a: SpanAssetRow, rows: readonly HistoryRow[]): Before[] {
  const changes = ctx.store.db.prepare('SELECT * FROM asset_method_change WHERE workspace_id = ? AND asset_id = ? ORDER BY rowid').all(ctx.workspaceId, a.id) as ChangeRow[];
  // Terms change at once when a change is written, whatever month it names. Where the clock cannot tell, a change is never
  // for a month already charged; whether another row came first is then left to the amounts.
  const places = changes.map((c) => {
    const before = rows.filter((r) => r.made < c.created_at || (r.made === c.created_at && (r.amount_rappen === null ? ['acquisition', 'opening', 'split_in'].includes(r.type) : (r.period_end ?? r.period) < c.effective_period)));
    return before.at(-1)?.at ?? 0;
  });
  for (let i = places.length - 2; i >= 0; i -= 1) places[i] = Math.min(places[i] as number, places[i + 1] as number);
  // Releases up to beta 11 kept neither a total nor a start date with a change, and moved neither.
  const totals: (number | null)[] = [];
  const starts: (string | null)[] = [];
  for (let i = changes.length - 1; i >= 0; i -= 1) {
    const c = changes[i] as ChangeRow;
    const kept = (from: unknown, to: unknown): boolean => from !== null || to !== null;
    totals[i] = kept(c.old_total_estimated_units, c.new_total_estimated_units) ? c.old_total_estimated_units : (totals[i + 1] ?? totalOf(a));
    starts[i] = kept(c.old_depreciation_start_date, c.new_depreciation_start_date) ? c.old_depreciation_start_date : i + 1 < changes.length ? (starts[i + 1] as string | null) : (a.depreciation_start_date ?? null);
  }
  const start = startMonth(a, spanOptions(ctx).proRata);
  let state = atSplit(ctx, a);
  return changes.map((c, i) => {
    const at = places[i] as number;
    const before = state;
    const terms: Terms = {
      method: c.old_method, life: c.old_useful_life_months, rateBp: c.old_declining_rate_bp, total: totals[i] ?? null, startDate: starts[i] ?? null,
      lifeFrom: before.life ? (a.life_from ?? null) : null, unitsCorrected: before.units,
    };
    const inUse = rows.reduce((n, r) => n + (r.at <= at ? r.da : 0), 0) > 0;
    const known = before.known || byOutput(c.old_method, c.old_total_estimated_units);
    const restated = c.old_depreciation_start_date !== c.new_depreciation_start_date;
    const newer = [c.old_total_estimated_units, c.new_total_estimated_units, c.old_depreciation_start_date, c.new_depreciation_start_date].some((v) => v !== null);
    // A beta went on working lines out after it, so a beta made this change: it corrected nothing.
    if (rows.some((r) => byBeta(r) && (r.calculated_at ?? r.made) > c.created_at)) return { at, written: c.created_at, terms, before, restated, newer };
    state = {
      life: before.life || (c.new_method === 'straight_line' && inUse) || (a.life_from === c.effective_period && c.effective_period > start),
      // Only a release that keeps the total with a change corrects one.
      units:
        c.new_method === 'units_of_production' && c.new_total_estimated_units !== null && known &&
        (before.units || (inUse && (c.old_method !== c.new_method || c.old_total_estimated_units !== c.new_total_estimated_units))),
      known,
      untouched: false,
    };
    return { at, written: c.created_at, terms, before, restated, newer };
  });
}

const totalOf = (a: SpanAssetRow): number | null => (typeof a.total_estimated_units === 'number' ? a.total_estimated_units : null);

/** What a line was charged under beside the asset's terms: the company's settings, kept with every change since beta 3. */
interface Under {
  pct: number;
  years: number;
  base: string;
}

/**
 * The settings in force from `from` to `to`, walked back from today's over the kept changes. A change on the same clock tick
 * may have come before or after, so both values are given; mostly there is one.
 */
function settingsAt(ctx: WorkspaceContext, from: string, to: string): Under[] {
  const changes = ctx.store.db.prepare('SELECT key, old_value_json AS old, at FROM workspace_setting_change WHERE workspace_id = ? AND at >= ? ORDER BY rowid DESC').all(ctx.workspaceId, from) as { key: string; old: string | null; at: string }[];
  const values = <T extends SettingValue>(key: string): T[] => {
    let now = getSetting<T>(ctx, key);
    const out = new Set<T>();
    for (const c of changes) {
      if (c.key !== key) continue;
      if (c.at <= to) out.add(now);
      now = c.old === null ? (settingDef(key)?.default as T) : (JSON.parse(c.old) as T);
    }
    return [...out.add(now)];
  };
  return values<number>('assets.immediate_pct_bp').flatMap((pct) => values<number>('assets.immediate_years').flatMap((years) => values<string>('assets.declining_base').map((base) => ({ pct, years, base }))));
}

/** The years a Sofortabschreibung takes its share in count from the start (up to beta 11 and a while after), or from the first year charged. */
type YearRule = 'by_start' | 'by_charge';

type Used = readonly [bigint, bigint];
const WHOLE = 1_000_000_000_000n;

interface Line {
  row: HistoryRow;
  /** The cost and the residual value the line was worked out with. */
  cost: number;
  residual: number;
  /** The months charged before it, on the asset and on the one it was split from. */
  charged: readonly string[];
  under: readonly Under[];
  /** The lowest and the highest part any cost of the asset had used up before, of `WHOLE`. */
  behind: Used;
}

interface Reading {
  terms: Terms;
  /** The calculators give every month of the charge. */
  fits: boolean;
  valueFrom: string | null;
  openingBase: Record<string, number> | null;
  /** The same two parts after this charge, as a refund would work them out by these terms. */
  used: Used;
}

/** The same terms corrected in use, or null when this asset never had such a correction: what tells of one stays once stored. */
function corrected(a: SpanAssetRow, t: Terms): Terms | null {
  if (t.method === 'straight_line') return typeof a.life_from === 'string' ? { ...t, lifeFrom: a.life_from } : null;
  return t.method === 'units_of_production' && typeof a.units_made_before === 'number' ? { ...t, unitsCorrected: true } : null;
}

/** Reads one posted charge by `t`: whether the calculators give its months, and the opening values they ran on. */
function read(ctx: WorkspaceContext, a: SpanAssetRow, { row, cost, residual, charged: before, behind }: Line, t: Terms, under: Under, rule: YearRule): Reading {
  const yearStart = fiscalYearStartOf(ctx);
  const started = depreciationStartDate({ ...a, depreciation_start_date: t.startDate });
  const out: Reading = { terms: t, fits: true, valueFrom: null, openingBase: null, used: behind };
  const unitsMade = !(t.unitsCorrected && t.method === 'units_of_production') ? null : typeof a.units_made_before === 'number' ? a.units_made_before + unitsBefore(ctx, a.id, row.at) : Number.NaN;
  const shifts = t.method === 'straight_line' && t.lifeFrom === null && t.life !== null && t.life > 0 ? [0, monthsShift(ctx, a.id, t.life, row.at)] : [0];
  // Which years a Sofortabschreibung counts, as the release of that rule counted them.
  const countFrom = rule === 'by_start' ? '01-01' : yearStart;
  const yearOf = (m: string): string => businessYearOf(m, countFrom);
  const written = new Set(before.map(yearOf));
  let accum = row.accumulated_before_rappen;
  const inLine: [string, number][] = [];
  const charged = lineMonthAmounts({ ...row, amount_rappen: row.amount_rappen as number });
  for (const [month, amount] of charged) {
    const value = cost - accum;
    const byDays = (days: number): Partial<CalcContext> => ({ proRata: 'actual_days', daysInService: days });
    const served: Partial<CalcContext>[] =
      row.days_in_service !== null && month === (row.period_end ?? row.period)
        ? [byDays(row.days_in_service)]
        : month === started.slice(0, 7) && (row.pro_rata === null || row.pro_rata === 'actual_days')
          ? [byDays(daysInPeriod(month) - Number(started.slice(8, 10)) + 1), ...(row.pro_rata === null ? [{}] : [])]
          : [{}];
    const snapshot: AssetSnapshot = {
      id: a.id, workspaceId: a.workspace_id, status: 'active', acquisitionDate: a.acquisition_date, acquisitionCostRappen: cost, residualValueRappen: residual,
      usefulLifeMonths: t.life, depreciationMethod: t.method, decliningRateBp: t.rateBp, totalEstimatedUnits: t.total, unitsMade, lifeFrom: t.lifeFrom,
      accumulatedDeprRappen: accum, netBookValueRappen: value, lastDepreciationPeriod: null,
    };
    const gives = (rule: Partial<CalcContext>): boolean =>
      !Number.isNaN(unitsMade) &&
      shifts.some((monthsShiftRappen) =>
        served.some((days) => calculateDepreciation({ ...snapshot, monthsShiftRappen }, { period: month, businessYearStart: countFrom, ...(row.units_produced === null ? {} : { unitsProduced: row.units_produced }), ...rule, ...days }).amountRappen === amount),
      );
    if (t.method === 'declining_balance' || t.method === 'immediate') {
      const openings = ([[yearStart, false], ['01-01', false], [yearStart, true], ['01-01', true]] as const).map(([from, own]) => {
        const year = businessYearOf(month, from);
        const first = `${year}-${from.slice(0, 2)}`;
        const last = monthsFrom(first, `${Number(year) + 1}-12`)[11] as string;
        const before = own ? chargedInMonths(ctx, a.id, first, last, 0, row.at) : chargedInYear(ctx, a.id, year, from, row.at);
        return value + before + inLine.reduce((n, [m, v]) => n + (m >= first ? v : 0), 0);
      });
      const first = rule === 'by_start' ? yearOf(started) : ([...written].sort()[0] ?? null);
      const immediate: Partial<CalcContext> = { immediatePctBp: under.pct, immediateYears: under.years === 2 ? 2 : 1, chargedYears: { first, thisOne: written.has(yearOf(month)) } };
      const past = t.method === 'declining_balance' || (first !== null && Number(yearOf(month)) - Number(first) >= (immediate.immediateYears as number));
      if (!past) {
        out.fits &&= gives(immediate);
      } else {
        const opening = openings.find((base) => gives({ ...immediate, decliningBaseRappen: base }));
        const running = gives(immediate);
        out.fits &&= opening !== undefined || running;
        if (t.method === 'immediate') out.valueFrom ??= month;
        // What fits neither is judged later by the opening value of its year, the most that a year is charged on.
        const base = opening ?? (running ? undefined : (openings[0] as number));
        if (base !== undefined && (!running || under.base === 'year_opening')) (out.openingBase ??= {})[month] = base;
      }
      written.add(yearOf(month));
    } else {
      out.fits &&= gives({});
    }
    accum += amount;
    inLine.push([month, amount]);
  }
  const after = (part: bigint): bigint => causedInMonths({ ...t, residual, valueFrom: out.valueFrom }, cost, cost - row.accumulated_before_rappen, charged, WHOLE, part).at(-1) ?? part;
  out.used = [after(behind[0]), after(behind[1])];
  return out;
}

/** The units on this asset's posted lines before the place `at`. */
function unitsBefore(ctx: WorkspaceContext, assetId: string, at: number): number {
  const row = ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(l.units_produced), 0) AS units
         FROM asset_depreciation_line l
         JOIN asset_depreciation_run r ON r.id = l.run_id AND r.workspace_id = l.workspace_id
         JOIN asset_transaction t ON t.workspace_id = l.workspace_id AND t.asset_id = l.asset_id AND t.journal_entry_id = r.journal_entry_id
        WHERE l.workspace_id = ? AND l.asset_id = ? AND r.status = 'posted' AND t.type = 'depreciation' AND t.rowid < ?`,
    )
    .get(ctx.workspaceId, assetId, at) as { units: number };
  return row.units;
}

/** Two readings that would take back amounts further apart than rounding explains. */
const APART = WHOLE / 100_000n;
const apart = (a: Used, b: Used): boolean => a.some((v, i) => v - (b[i] as bigint) > APART || (b[i] as bigint) - v > APART);

/** The terms of one charge, from the readings that can be meant. */
function termsOf(ctx: WorkspaceContext, a: SpanAssetRow, line: Line, chain: readonly Before[], today: Terms): Reading & { estimated: boolean } {
  const { row } = line;
  const calculated = row.calculated_at ?? row.made;
  const next = chain.find((c) => c.at >= row.at);
  const atPosting = next?.terms ?? today;
  const tick = chain.some((c) => c.written === calculated);
  // A draft is worked out once more at posting since the release that writes the rule on the line. A beta's draft with a
  // change before its posting was posted by either, unless the change is one no beta made (Part 2b, point 2).
  const between = chain.filter((c) => c.written > calculated && c.at < row.at);
  const byNewer = !byBeta(row) || between.some((c) => c.newer);
  const either = !byNewer && (tick || between.length > 0);
  const plain = (t: Terms): Terms => ({ ...t, lifeFrom: null, unitsCorrected: false });
  const uncorrected = !byNewer && !either;
  const likely = uncorrected ? plain(atPosting) : atPosting;
  // Each set of terms is read under every setting and by every rule it can have been charged under. A line of the newer
  // release was mostly charged by its rule, an older one by the older; the other rule is asked too.
  const rules: YearRule[] = byBeta(row) ? ['by_start', 'by_charge'] : ['by_charge', 'by_start'];
  const ask = (t: Terms): Reading[] => (t.method === 'immediate' ? rules : rules.slice(0, 1)).flatMap((rule) => line.under.map((under) => read(ctx, a, line, t, under, rule)));
  const fits = (list: Terms[]): Reading[] => list.flatMap(ask).filter((r) => r.fits);
  const likeliest = ask(likely);
  const first = likeliest.find((r) => r.fits) ?? (likeliest[0] as Reading);
  // The asset still has these terms and says itself what was corrected, or nothing was yet: only the rule can be open.
  const settled = first.fits && !tick && !either && (next === undefined || next.before.untouched);
  const other: Terms | null = settled || uncorrected ? null : sharesBase(likely) ? corrected(a, likely) : plain(likely);
  const everyone = tick ? [...chain.map((c) => c.terms), today] : [];
  const posted = [...likeliest.filter((r) => r.fits), ...fits([...(other === null ? [] : [other]), ...everyone])];
  const drafted = either ? fits((tick ? everyone : [chain.find((c) => c.written > calculated)?.terms ?? today]).map(plain)) : [];
  const fitting = [...posted, ...drafted];
  // Where «not corrected» gives the amount, «corrected» cannot be excluded: its terms may have moved since (Part 2b, point 5).
  const also = settled || uncorrected ? [] : posted.flatMap((r) => (sharesBase(r.terms) ? (corrected(a, r.terms) ?? []) : [])).flatMap(ask);
  // Corrected terms that may have moved since are not excluded by an amount they do not give today.
  const restated = chain.some((c) => c.restated && c.at >= row.at);
  const lost = (t: Terms): boolean => !sharesBase(t) && (t.method === 'units_of_production' || (t.method === 'straight_line' && restated));
  const unread = either && posted.length === 0 ? [likely, ...(other === null ? [] : [other])].filter(lost).flatMap(ask) : [];
  const possible = [...fitting, ...also, ...unread];
  // The changes say corrected and only «not corrected» is found. Where the month a life counts from can have moved, or a
  // total, the figure follows the changes; else the reading that gives the amount is the figure. The charge is named.
  const canMove = likely.method !== 'straight_line' || restated;
  const moved = canMove && other !== null && !sharesBase(likely) && sharesBase(other) && fitting[0]?.terms === other;
  const found = first.fits || moved ? first : (fitting[0] ?? first);
  return { ...found, estimated: fitting.length === 0 || possible.some((r) => apart(r.used, found.used)) };
}

/** What an asset's history leaves used up of its costs, by the place of each row: the lowest and the highest part. */
type Behind = { at: number; used: Used }[];

/** Writes the terms of an asset's charges, and those of the asset it was split from before it: the part goes on from there. */
function writeAsset(ctx: WorkspaceContext, assetId: string, done: Map<string, Behind>): Behind {
  const known = done.get(assetId);
  if (known !== undefined) return known;
  const a = ctx.store.db.prepare('SELECT * FROM asset WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, assetId) as SpanAssetRow;
  const rows = historyOf(ctx, a.id);
  const chain = chainOf(ctx, a, rows);
  const today: Terms = { method: a.depreciation_method, life: a.useful_life_months, rateBp: a.declining_rate_bp, total: totalOf(a), startDate: a.depreciation_start_date ?? null, lifeFrom: a.life_from ?? null, unitsCorrected: a.units_corrected === 1 };
  const kept = chargeTermsOf(ctx, a.id);
  const out: Behind = [];
  let cost = 0;
  let used: Used | null = null;
  const keep = (row: HistoryRow, terms: ChargeTerms): void => {
    if (!kept.has(row.id)) writeTerms(ctx, row.id, a.id, terms);
  };
  for (const row of rows) {
    if (row.type === 'depreciation') {
      const residual = residualAfter(ctx, a.id, row.at);
      if (row.amount_rappen === null) {
        const { total: _total, startDate: _startDate, ...terms } = chain.find((c) => c.at >= row.at)?.terms ?? today;
        keep(row, { ...terms, residual, valueFrom: null, openingBase: null, estimated: true });
      } else {
        const drafted = row.nbv_after_rappen + row.accumulated_after_rappen;
        const { startDate } = chain.find((c) => c.at >= row.at)?.terms ?? today;
        const line: Line = {
          row, cost: drafted, residual, behind: used ?? [0n, 0n],
          charged: monthsWrittenOff(ctx, { ...a, depreciation_start_date: startDate }, row.at),
          under: settingsAt(ctx, row.calculated_at ?? row.made, row.made),
        };
        const { terms: found, valueFrom, openingBase, estimated, used: after } = termsOf(ctx, a, line, chain, today);
        const { total: _total, startDate: _startDate, ...terms } = found;
        keep(row, { ...terms, residual, valueFrom, openingBase, estimated: estimated || drafted !== cost });
        // A reversed run caused nothing.
        if (row.run_status === 'posted') used = after;
      }
    } else if (COST_EVENTS.includes(row.type)) {
      let came: Used = [0n, 0n];
      const origin = row.type === 'split_in' ? splitOrigin(ctx, a.id) : null;
      if (origin !== null) {
        came = writeAsset(ctx, origin.assetId, done).filter((b) => b.at < origin.at).at(-1)?.used ?? came;
      } else if (row.da > 0) {
        const part = causedAtTakeover(chain[0]?.terms.method ?? a.depreciation_method, residualAfter(ctx, a.id, row.at), row, WHOLE);
        came = [part, part];
      }
      used = used === null ? came : [used[0] < came[0] ? used[0] : came[0], used[1] > came[1] ? used[1] : came[1]];
    }
    out.push({ at: row.at, used: used ?? [0n, 0n] });
    cost += row.dc;
  }
  done.set(assetId, out);
  return out;
}

/** The step, for every company in the book, once its register stands in the order it was written. Charges that have their terms already keep them. */
export function writeChargeTerms(db: Database): void {
  orderRestoredRegisters(db);
  const missing = `SELECT 1 FROM asset_transaction t WHERE t.type = 'depreciation' AND NOT EXISTS (SELECT 1 FROM asset_charge_terms c WHERE c.transaction_id = t.id)`;
  if (db.prepare(`SELECT 1 FROM asset_cost_reduction WHERE EXISTS (${missing}) LIMIT 1`).get() !== undefined) {
    throw new Error('h02-charge-terms: the book holds a supplier refund on an asset but charges without their terms. It was written by an unreleased build; restore the backup from before it.');
  }
  const assets = db.prepare(`SELECT id, workspace_id FROM asset WHERE id IN (SELECT t.asset_id FROM asset_transaction t WHERE t.type = 'depreciation' AND NOT EXISTS (SELECT 1 FROM asset_charge_terms c WHERE c.transaction_id = t.id))`).all() as { id: string; workspace_id: string }[];
  const done = new Map<string, Behind>();
  // Only the book and the company are read, as every reader above does.
  for (const a of assets) writeAsset({ store: { db }, workspaceId: a.workspace_id } as unknown as WorkspaceContext, a.id, done);
}
