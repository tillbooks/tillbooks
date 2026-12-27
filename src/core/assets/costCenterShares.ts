/**
 * anlagen-4 (US-H01.27, US-H01.28, US-H04.20): one asset serves several cost centres, each with a share, from a day on.
 * The design: `docs/planning/design/asset-cost-centre-shares-paper.md`.
 *
 * TWO THINGS LIVE HERE. The dated sets themselves (`assetCostCenterSharesSet`, `assetCostCenterSharesList`), and the ONE
 * rule that divides a charge among the cost centres (`costCenterParts`), which the depreciation run asks for each line.
 *
 * OFF BY DEFAULT (D172, `assets.cost_center_shares`). Off, the verb refuses and `costCenterParts` answers null, so a run
 * writes what it wrote before this module. Stored sets stay stored; they count again when the setting is on again.
 *
 * NOTHING IS CHANGED OR DELETED. A set is replaced by a later one; the tables refuse UPDATE and DELETE. Every query is
 * fenced by `ctx.workspaceId` (§H-TENANT).
 */

import type { WorkspaceContext } from '../context.js';
import { err, ok } from '../result.js';
import type { Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { bookToday } from '../time/day.js';
import { daysInPeriod } from './depreciation/engine.js';

export const COST_CENTER_SHARES_SETTING = 'assets.cost_center_shares';
export const COST_CENTER_SHARE_MONTH_SETTING = 'assets.cost_center_share_month';

/** The most cost centres one set may name. */
export const MAX_SHARES = 20;
const WHOLE = 10_000;

interface ShareRow {
  id: string;
  asset_id: string;
  set_id: string;
  set_no: number;
  valid_from: string;
  cost_center_id: string | null;
  share_bp: number;
  reason: string | null;
  created_at: string;
  created_by: string | null;
}

/** One set as stored: its day and its rows, in the order they were given. */
interface StoredSet {
  setId: string;
  setNo: number;
  validFrom: string;
  rows: ShareRow[];
}

/** What a line charged one cost centre (null: no cost centre). */
export interface CostCenterPart {
  costCenterId: string | null;
  amountRappen: number;
}

export function sharesOn(ctx: WorkspaceContext): boolean {
  return getSetting<boolean>(ctx, COST_CENTER_SHARES_SETTING) === true;
}

function isDay(v: unknown): v is string {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

/** Every set of an asset, oldest day first, and of one day the earlier written first. */
function storedSets(ctx: WorkspaceContext, assetId: string): StoredSet[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT id, asset_id, set_id, set_no, valid_from, cost_center_id, share_bp, reason, created_at, created_by
         FROM asset_cost_center_share
        WHERE workspace_id = ? AND asset_id = ?
        ORDER BY valid_from, set_no, row_no`,
    )
    .all(ctx.workspaceId, assetId) as unknown as ShareRow[];
  const out: StoredSet[] = [];
  for (const r of rows) {
    const last = out[out.length - 1];
    if (last !== undefined && last.setId === r.set_id) last.rows.push(r);
    else out.push({ setId: r.set_id, setNo: r.set_no, validFrom: r.valid_from, rows: [r] });
  }
  return out;
}

/** The sets that count: of one day only the last written. Oldest day first. */
function countingSets(all: StoredSet[]): StoredSet[] {
  const out: StoredSet[] = [];
  for (const s of all) {
    const last = out[out.length - 1];
    if (last !== undefined && last.validFrom === s.validFrom) out[out.length - 1] = s;
    else out.push(s);
  }
  return out;
}

/** The set in force on a day, or undefined before the first one. */
function inForceOn(sets: StoredSet[], day: string): StoredSet | undefined {
  let found: StoredSet | undefined;
  for (const s of sets) {
    if (s.validFrom <= day) found = s;
    else break;
  }
  return found;
}

function dayOf(period: string, day: number): string {
  return `${period}-${String(day).padStart(2, '0')}`;
}

/**
 * Divide `amount` by integer weights, to the Rappen: each part rounded down, the Rappen left over given one by one to
 * the largest remainders (of equal remainders the larger weight first, then the key). The parts sum to the amount.
 */
export function divideByWeights(amount: number, weights: { key: string; weight: bigint }[]): Map<string, number> {
  const out = new Map<string, number>();
  const total = weights.reduce((t, w) => t + w.weight, 0n);
  if (total <= 0n) return out;
  const big = BigInt(amount);
  const rest: { key: string; weight: bigint; remainder: bigint }[] = [];
  let given = 0;
  for (const w of weights) {
    const exact = big * w.weight;
    const floor = Number(exact / total);
    out.set(w.key, floor);
    given += floor;
    rest.push({ key: w.key, weight: w.weight, remainder: exact % total });
  }
  rest.sort((a, b) => (a.remainder !== b.remainder ? (a.remainder > b.remainder ? -1 : 1) : a.weight !== b.weight ? (a.weight > b.weight ? -1 : 1) : a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  for (let i = 0; given < amount; i += 1, given += 1) {
    const r = rest[i % rest.length] as { key: string };
    out.set(r.key, (out.get(r.key) as number) + 1);
  }
  return out;
}

/** The key of «the asset's own cost centre» while the weights are added up; no cost centre id is empty. */
const OWN = '';

/** The weights of one month: by the days each set was in force, or wholly by the set of the last day. */
function monthWeights(sets: StoredSet[], period: string, startDate: string, byDays: boolean): Map<string, bigint> {
  const days = daysInPeriod(period);
  const last = dayOf(period, days);
  const weights = new Map<string, bigint>();
  const add = (set: StoredSet | undefined, n: number): void => {
    if (set === undefined) {
      weights.set(OWN, (weights.get(OWN) ?? 0n) + BigInt(n) * BigInt(WHOLE));
      return;
    }
    for (const r of set.rows) {
      const key = r.cost_center_id ?? OWN;
      weights.set(key, (weights.get(key) ?? 0n) + BigInt(n) * BigInt(r.share_bp));
    }
  };
  if (!byDays) {
    add(inForceOn(sets, last), 1);
    return weights;
  }
  // The asset serves nobody before it is in use: a month it starts in counts from that day.
  const first = startDate.slice(0, 7) === period ? Number(startDate.slice(8, 10)) : 1;
  let from = first;
  for (const s of sets) {
    if (s.validFrom.slice(0, 7) !== period) continue;
    const day = Number(s.validFrom.slice(8, 10));
    if (day <= from) continue;
    add(inForceOn(sets, dayOf(period, from)), day - from);
    from = day;
  }
  add(inForceOn(sets, dayOf(period, from)), days - from + 1);
  return weights;
}

/**
 * What a charge costs each cost centre, or null when the asset has no shares that count (the line then posts on its one
 * cost centre, as it always did). `monthAmounts` is the line's own (`YYYY-MM` to Rappen); each month is divided by
 * itself, so the parts sum to the line. `own` is the asset's one cost centre (`costCenterFor`), which is charged for the
 * days before the first set and by a set that gives the shares up.
 */
export function costCenterParts(
  ctx: WorkspaceContext,
  assetId: string,
  startDate: string,
  monthAmounts: Record<string, number>,
  own: string | null,
): CostCenterPart[] | null {
  if (!sharesOn(ctx)) return null;
  const sets = countingSets(storedSets(ctx, assetId));
  if (sets.length === 0) return null;
  const byDays = getSetting<string>(ctx, COST_CENTER_SHARE_MONTH_SETTING) !== 'month_end';
  const sums = new Map<string, number>();
  for (const period of Object.keys(monthAmounts).sort()) {
    const amount = monthAmounts[period] as number;
    if (!Number.isSafeInteger(amount) || amount <= 0) continue;
    const weights = [...monthWeights(sets, period, startDate, byDays)].map(([key, weight]) => ({ key, weight }));
    for (const [key, part] of divideByWeights(amount, weights)) sums.set(key, (sums.get(key) ?? 0) + part);
  }
  // The asset's own cost centre may also be named in a set: both are one cost centre.
  const byCenter = new Map<string | null, number>();
  for (const [key, amount] of sums) {
    const cc = key === OWN ? own : key;
    byCenter.set(cc, (byCenter.get(cc) ?? 0) + amount);
  }
  const parts = [...byCenter]
    .filter(([, amountRappen]) => amountRappen > 0)
    .map(([costCenterId, amountRappen]) => ({ costCenterId, amountRappen }))
    .sort((a, b) => (a.costCenterId === b.costCenterId ? 0 : a.costCenterId === null ? 1 : b.costCenterId === null ? -1 : a.costCenterId < b.costCenterId ? -1 : 1));
  // All of it on the asset's one cost centre is what a line says without parts.
  if (parts.length === 0 || (parts.length === 1 && (parts[0] as CostCenterPart).costCenterId === own)) return null;
  return parts;
}

/** The cost centres an asset serves on a day: the ones of the set in force, else its own. For the run's filter. */
export function costCentersOn(ctx: WorkspaceContext, assetId: string, day: string, own: string | null): (string | null)[] {
  if (!sharesOn(ctx)) return [own];
  const set = inForceOn(countingSets(storedSets(ctx, assetId)), day);
  if (set === undefined) return [own];
  return [...new Set(set.rows.map((r) => r.cost_center_id ?? own))];
}

/**
 * The set in force on a day, as the shares it gives (basis points, the asset's own cost centre as null), with the day it
 * counts from and the day before the next one. Null before the first set. Read whether the setting is on or off.
 */
export function sharesInForce(
  ctx: WorkspaceContext,
  assetId: string,
  day: string,
): { validFrom: string; validUntil: string | null; rows: { costCenterId: string | null; bp: number }[] } | null {
  const sets = countingSets(storedSets(ctx, assetId));
  const set = inForceOn(sets, day);
  if (set === undefined) return null;
  const next = sets[sets.indexOf(set) + 1];
  return {
    validFrom: set.validFrom,
    validUntil: next === undefined ? null : new Date(Date.parse(`${next.validFrom}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10),
    rows: set.rows.map((r) => ({ costCenterId: r.cost_center_id, bp: r.share_bp })),
  };
}

/** The newest day a set of the asset counts from, or null without one. */
export function newestSetDay(ctx: WorkspaceContext, assetId: string): string | null {
  const row = ctx.store.db
    .prepare('SELECT MAX(valid_from) AS d FROM asset_cost_center_share WHERE workspace_id = ? AND asset_id = ?')
    .get(ctx.workspaceId, assetId) as { d: string | null } | undefined;
  return row?.d ?? null;
}

/**
 * An amount that belongs to one day (the depreciation a supplier's refund takes back), divided by the shares in force on
 * that day. Without shares it is one part on the asset's own cost centre, as before.
 */
export function partsOn(ctx: WorkspaceContext, assetId: string, day: string, amount: number, own: string | null): CostCenterPart[] {
  const whole = [{ costCenterId: own, amountRappen: amount }];
  if (!sharesOn(ctx)) return whole;
  const set = inForceOn(countingSets(storedSets(ctx, assetId)), day);
  if (set === undefined) return whole;
  const sums = new Map<string | null, number>();
  for (const [key, part] of divideByWeights(amount, set.rows.map((r) => ({ key: r.cost_center_id ?? OWN, weight: BigInt(r.share_bp) })))) {
    const cc = key === OWN ? own : key;
    sums.set(cc, (sums.get(cc) ?? 0) + part);
  }
  const parts = [...sums].filter(([, amountRappen]) => amountRappen > 0).map(([costCenterId, amountRappen]) => ({ costCenterId, amountRappen }));
  return parts.length === 0 ? whole : parts;
}

/**
 * An asset is split: the part serves the cost centres the asset serves. It takes the set in force on the day of the
 * split and every later one, as its own rows (the asset's rows stay as they are). Whether the setting is on or off:
 * what is stored stays stored.
 */
export function carryShares(ctx: WorkspaceContext, fromAssetId: string, toAssetId: string, day: string): void {
  const sets = countingSets(storedSets(ctx, fromAssetId));
  const current = inForceOn(sets, day);
  const taken = sets.filter((s) => s === current || s.validFrom > day);
  if (taken.length === 0) return;
  const at = ctx.clock.now();
  const insert = ctx.store.db.prepare(
    `INSERT INTO asset_cost_center_share (id, workspace_id, asset_id, set_id, set_no, row_no, valid_from, cost_center_id, share_bp, reason, created_at, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  taken.forEach((s, i) => {
    const setId = ctx.ids.next('accs');
    s.rows.forEach((r, k) => insert.run(ctx.ids.next('accr'), ctx.workspaceId, toAssetId, setId, i + 1, k + 1, s.validFrom, r.cost_center_id, r.share_bp, r.reason, at, ctx.actor));
  });
}

/** The parts of every divided line of a run, by line. One read for the run. */
export function storedPartsOfRun(ctx: WorkspaceContext, runId: string): Map<string, CostCenterPart[]> {
  const rows = ctx.store.db
    .prepare(
      `SELECT p.line_id, p.cost_center_id, p.amount_rappen
         FROM asset_depreciation_line_part p
         JOIN asset_depreciation_line l ON l.id = p.line_id AND l.workspace_id = p.workspace_id
        WHERE p.workspace_id = ? AND l.run_id = ?
        ORDER BY p.line_id, p.seq`,
    )
    .all(ctx.workspaceId, runId) as { line_id: string; cost_center_id: string | null; amount_rappen: number }[];
  const out = new Map<string, CostCenterPart[]>();
  for (const r of rows) {
    const list = out.get(r.line_id) ?? [];
    list.push({ costCenterId: r.cost_center_id, amountRappen: r.amount_rappen });
    out.set(r.line_id, list);
  }
  return out;
}

/** Store a line's parts, once, with the line. */
export function writeParts(ctx: WorkspaceContext, lineId: string, parts: CostCenterPart[]): void {
  const stmt = ctx.store.db.prepare('INSERT INTO asset_depreciation_line_part (line_id, seq, workspace_id, cost_center_id, amount_rappen) VALUES (?, ?, ?, ?, ?)');
  parts.forEach((p, i) => stmt.run(lineId, i + 1, ctx.workspaceId, p.costCenterId, p.amountRappen));
}

export interface AssetCostCenterSharesSetInput {
  assetId?: string;
  validFrom?: string;
  shares?: { costCenterId?: string; percent?: number }[];
  reason?: string;
  idempotencyKey?: string;
}

interface AssetHead {
  id: string;
  number: string;
  status: string;
  last_depreciation_period: string | null;
}

function readHead(ctx: WorkspaceContext, assetId: unknown): AssetHead | undefined {
  if (typeof assetId !== 'string' || assetId.length === 0) return undefined;
  return ctx.store.db
    .prepare('SELECT id, number, status, last_depreciation_period FROM asset WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, assetId) as AssetHead | undefined;
}

function setView(ctx: WorkspaceContext, s: StoredSet, counting: StoredSet[], today: string) {
  const i = counting.indexOf(s);
  const next = i >= 0 ? counting[i + 1] : undefined;
  const head = s.rows[0] as ShareRow;
  const name = ctx.store.db.prepare('SELECT code, name FROM cost_center WHERE workspace_id = ? AND id = ?');
  return {
    setId: s.setId,
    validFrom: s.validFrom,
    // The day before the next set's; null while it is the last one. A set another one of the same day replaced counts never.
    validUntil: next === undefined ? null : new Date(Date.parse(`${next.validFrom}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10),
    replaced: i < 0,
    inForce: i >= 0 && inForceOn(counting, today) === s,
    shares: s.rows.map((r) => {
      if (r.cost_center_id === null) return { costCenterId: null, percent: r.share_bp / 100 };
      const cc = name.get(ctx.workspaceId, r.cost_center_id) as { code: string; name: string } | undefined;
      return { costCenterId: r.cost_center_id, code: cc?.code ?? null, name: cc?.name ?? null, percent: r.share_bp / 100 };
    }),
    reason: head.reason,
    setBy: head.created_by,
    setAt: head.created_at,
  };
}

/**
 * US-H01.27: give an asset its cost centres and their shares from a day on. `shares` is one to twenty rows whose
 * percents (two decimals at most) sum to 100, each cost centre once; an empty list gives the shares up from that day
 * (the asset's own cost centre again). Refused for a day in a month a posted run already charged: a posted charge
 * keeps its parts, so that run is reversed first.
 */
export function assetCostCenterSharesSet(ctx: WorkspaceContext, input: AssetCostCenterSharesSetInput): Result {
  const key = input.idempotencyKey;
  if (typeof key !== 'string' || key.length === 0) return err('invalid_input', { field: 'idempotencyKey' });
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, 'asset_cost_center_shares_set');
  if (replayed !== undefined) return replayed;

  if (!sharesOn(ctx)) return err('setting_off', { setting: COST_CENTER_SHARES_SETTING });
  const asset = readHead(ctx, input.assetId);
  if (asset === undefined) return err('not_found', { assetId: input.assetId ?? null });
  if (asset.status === 'disposed' || asset.status === 'archived') return err('asset_terminal', { assetId: asset.id, status: asset.status });
  if (!isDay(input.validFrom)) return err('invalid_input', { field: 'validFrom' });
  const validFrom = input.validFrom;
  if (asset.last_depreciation_period !== null && validFrom.slice(0, 7) <= asset.last_depreciation_period) {
    return err('period_already_charged', { assetId: asset.id, validFrom, lastDepreciationPeriod: asset.last_depreciation_period });
  }
  if (!Array.isArray(input.shares) || input.shares.length > MAX_SHARES) return err('invalid_input', { field: 'shares', reason: 'none to twenty shares' });
  const rows: { costCenterId: string | null; bp: number }[] = [];
  const seen = new Set<string>();
  for (const [i, s] of input.shares.entries()) {
    const field = `shares[${i}]`;
    if (s === null || typeof s !== 'object') return err('invalid_input', { field });
    if (typeof s.costCenterId !== 'string' || s.costCenterId.length === 0) return err('invalid_input', { field: `${field}.costCenterId` });
    if (seen.has(s.costCenterId)) return err('invalid_input', { field: `${field}.costCenterId`, reason: 'each cost centre once' });
    seen.add(s.costCenterId);
    const cc = ctx.store.db.prepare('SELECT archived FROM cost_center WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, s.costCenterId) as { archived: number } | undefined;
    if (cc === undefined) return err('not_found', { costCenterId: s.costCenterId });
    if (cc.archived !== 0) return err('cost_center_archived', { costCenterId: s.costCenterId });
    const bp = typeof s.percent === 'number' ? Math.round(s.percent * 100) : NaN;
    if (!Number.isSafeInteger(bp) || bp <= 0 || bp > WHOLE || Math.abs((s.percent as number) * 100 - bp) > 1e-6) {
      return err('invalid_input', { field: `${field}.percent`, reason: 'above 0, at most 100, two decimals' });
    }
    rows.push({ costCenterId: s.costCenterId, bp });
  }
  if (rows.length > 0 && rows.reduce((t, r) => t + r.bp, 0) !== WHOLE) return err('invalid_input', { field: 'shares', reason: 'the percents do not sum to 100' });
  // Giving the shares up is one row for the whole: the asset's own cost centre again.
  if (rows.length === 0) rows.push({ costCenterId: null, bp: WHOLE });
  const reason = typeof input.reason === 'string' && input.reason.trim().length > 0 ? input.reason.trim().slice(0, 500) : null;

  return ctx.store.rememberIdempotent(ctx.workspaceId, key, 'asset_cost_center_shares_set', (): Result => {
    // Read again inside the write: a run may have posted in between.
    const now = readHead(ctx, asset.id) as AssetHead;
    if (now.last_depreciation_period !== null && validFrom.slice(0, 7) <= now.last_depreciation_period) {
      return err('period_already_charged', { assetId: asset.id, validFrom, lastDepreciationPeriod: now.last_depreciation_period });
    }
    const max = ctx.store.db
      .prepare('SELECT COALESCE(MAX(set_no), 0) AS n FROM asset_cost_center_share WHERE workspace_id = ? AND asset_id = ?')
      .get(ctx.workspaceId, asset.id) as { n: number };
    const setId = ctx.ids.next('accs');
    const at = ctx.clock.now();
    const insert = ctx.store.db.prepare(
      `INSERT INTO asset_cost_center_share (id, workspace_id, asset_id, set_id, set_no, row_no, valid_from, cost_center_id, share_bp, reason, created_at, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    rows.forEach((r, i) => insert.run(ctx.ids.next('accr'), ctx.workspaceId, asset.id, setId, max.n + 1, i + 1, validFrom, r.costCenterId, r.bp, reason, at, ctx.actor));
    ctx.audit.record({ entityKind: 'asset', entityId: asset.id, action: 'update', actor: ctx.actor, at });
    const all = storedSets(ctx, asset.id);
    const counting = countingSets(all);
    const made = all.find((s) => s.setId === setId) as StoredSet;
    return ok({ assetId: asset.id, set: setView(ctx, made, counting, bookToday(ctx, at)) });
  });
}

/** US-H01.28: every set of an asset, newest day first, the one in force today marked. */
export function assetCostCenterSharesList(ctx: WorkspaceContext, input: { assetId?: string }): Result {
  const asset = readHead(ctx, input.assetId);
  if (asset === undefined) return err('not_found', { assetId: input.assetId ?? null });
  const all = storedSets(ctx, asset.id);
  const counting = countingSets(all);
  const today = bookToday(ctx);
  // The asset's one cost centre as a run reads it (`costCenterFor`): its own, else its category's default.
  const one = ctx.store.db
    .prepare(
      `SELECT COALESCE(NULLIF(a.cost_center_id, ''), NULLIF(c.default_cost_center_id, '')) AS id
         FROM asset a LEFT JOIN asset_category c ON c.workspace_id = a.workspace_id AND c.id = a.category_id
        WHERE a.workspace_id = ? AND a.id = ?`,
    )
    .get(ctx.workspaceId, asset.id) as { id: string | null } | undefined;
  return ok({
    assetId: asset.id,
    ownCostCenterId: one?.id ?? null,
    // Off, the sets stay stored and no run uses them.
    used: sharesOn(ctx),
    monthRule: getSetting<string>(ctx, COST_CENTER_SHARE_MONTH_SETTING) === 'month_end' ? 'month_end' : 'by_days',
    sets: all.map((s) => setView(ctx, s, counting, today)).reverse(),
  });
}
