/**
 * Kostenstellen einer Anlage (H01 US-H01.27/28, the owner's answer of 26.12.2026): what the three views share. The
 * engine holds dated sets of shares per asset (`asset_cost_center_shares_list`); these helpers read its answer and say
 * which shares count on a day. No money is worked out here: every Rappen on the screen comes from the engine.
 */
import { isErr, type TillClient } from '../../lib/client';

export interface Share {
  /** null: the asset's own cost centre again. */
  costCenterId: string | null;
  /** In hundredths of a percent, so 12.5 % is 1250. */
  bp: number;
}

export interface ShareSet {
  setId: string;
  validFrom: string;
  validUntil: string | null;
  /** Another set of the same day took its place: it counts on no day. */
  replaced: boolean;
  inForce: boolean;
  shares: Share[];
  setBy: string | null;
  setAt: string | null;
}

export interface SharesAnswer {
  used: boolean;
  monthRule: 'by_days' | 'month_end';
  /** Newest first, as the engine answers. */
  sets: ShareSet[];
  /** The asset's one cost centre as the runs read it (its own, else its category's); undefined from an older book. */
  own?: string | null;
}

export const WHOLE = 10000;

const rec = (v: unknown): Record<string, unknown> | null => (v !== null && typeof v === 'object' ? (v as Record<string, unknown>) : null);
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

export function parseShares(body: unknown): SharesAnswer | null {
  const b = rec(body);
  if (b === null || !Array.isArray(b.sets)) return null;
  const sets: ShareSet[] = [];
  for (const raw of b.sets) {
    const s = rec(raw);
    if (s === null || typeof s.setId !== 'string' || typeof s.validFrom !== 'string' || !Array.isArray(s.shares)) return null;
    const shares: Share[] = [];
    for (const r of s.shares) {
      const row = rec(r);
      if (row === null || typeof row.percent !== 'number') return null;
      shares.push({ costCenterId: str(row.costCenterId), bp: Math.round(row.percent * 100) });
    }
    sets.push({
      setId: s.setId,
      validFrom: s.validFrom,
      validUntil: str(s.validUntil),
      replaced: s.replaced === true,
      inForce: s.inForce === true,
      shares,
      setBy: str(s.setBy),
      setAt: str(s.setAt),
    });
  }
  return { used: b.used === true, monthRule: b.monthRule === 'month_end' ? 'month_end' : 'by_days', sets, ...('ownCostCenterId' in b ? { own: str(b.ownCostCenterId) } : {}) };
}

/** The sets that count, oldest first. */
export const counting = (sets: readonly ShareSet[]): ShareSet[] => sets.filter((s) => !s.replaced).sort((a, b) => (a.validFrom < b.validFrom ? -1 : a.validFrom > b.validFrom ? 1 : 0));

/** The set in force on `day`, or null while the asset still charges its own cost centre alone. */
export function setOn(sets: readonly ShareSet[], day: string): ShareSet | null {
  let hit: ShareSet | null = null;
  for (const s of counting(sets)) if (s.validFrom <= day) hit = s;
  return hit;
}

/** The shares on `day` with the asset's own cost centre written out. */
export function sharesOn(sets: readonly ShareSet[], day: string, own: string | null): Share[] {
  const s = setOn(sets, day);
  if (s === null) return [{ costCenterId: own, bp: WHOLE }];
  return s.shares.map((r) => ({ costCenterId: r.costCenterId ?? own, bp: r.bp }));
}

/** The same cost centres with the same shares, in whatever order they stand. */
/** No cost centre is said as null by the book and as '' by a field: both are the same one. */
const centre = (id: string | null): string => id ?? '';
/** The same shares, in whatever order they stand. */
export const sameShares = (a: readonly Share[], b: readonly Share[]): boolean =>
  a.length === b.length && a.every((r) => b.some((o) => centre(o.costCenterId) === centre(r.costCenterId) && o.bp === r.bp));

const pad = (n: number): string => String(n).padStart(2, '0');
export const nextMonth = (period: string): string => {
  const y = Number(period.slice(0, 4));
  const m = Number(period.slice(5, 7));
  return m === 12 ? `${y + 1}-01` : `${y}-${pad(m + 1)}`;
};
export const daysIn = (period: string): number => new Date(Date.UTC(Number(period.slice(0, 4)), Number(period.slice(5, 7)), 0)).getUTCDate();
export const dayBefore = (day: string): string => new Date(Date.parse(`${day}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);

/** The first day whose shares can still change: the month after the last one a posted run charged. */
export function firstFreeDay(lastDepreciationPeriod: string | null | undefined, start: string): string {
  if (typeof lastDepreciationPeriod !== 'string' || lastDepreciationPeriod === '') return start;
  const free = `${nextMonth(lastDepreciationPeriod)}-01`;
  return free > start ? free : start;
}

/** The day an editor opens on: the newest set while it can still be changed, else the first free day. */
export function startDay(sets: readonly ShareSet[], free: string): string {
  const last = counting(sets).pop();
  return last !== undefined && last.validFrom >= free ? last.validFrom : free;
}

/** What a person typed as a percent («12,5», «12.5 %»), in hundredths; null when it is none. */
export function parsePercent(text: string): number | null {
  const cleaned = text.replace('%', '').replace(',', '.').trim();
  if (cleaned === '') return 0;
  if (!/^\d{1,3}(\.\d{1,2})?$/.test(cleaned)) return null;
  const bp = Math.round(Number(cleaned) * 100);
  return bp >= 0 && bp <= WHOLE ? bp : null;
}

export const percentText = (bp: number): string => (bp === 0 ? '' : String(bp / 100).replace('.', ','));
export const percentLabel = (bp: number): string => `${String(bp / 100).replace('.', ',')} %`;

/** One month of the band: the stretches of days that share one set. */
export interface MonthStretch {
  fromDay: number;
  toDay: number;
  shares: Share[];
}

export function stretchesOf(sets: readonly ShareSet[], period: string, own: string | null, rule: 'by_days' | 'month_end', firstDay = 1): MonthStretch[] {
  const last = daysIn(period);
  const day = (d: number): string => `${period}-${pad(d)}`;
  if (rule === 'month_end') return [{ fromDay: firstDay, toDay: last, shares: sharesOn(sets, day(last), own) }];
  const cuts = counting(sets)
    .filter((s) => s.validFrom.slice(0, 7) === period && Number(s.validFrom.slice(8)) > firstDay)
    .map((s) => Number(s.validFrom.slice(8)));
  const out: MonthStretch[] = [];
  let from = firstDay;
  for (const cut of [...new Set(cuts)].sort((a, b) => a - b)) {
    out.push({ fromDay: from, toDay: cut - 1, shares: sharesOn(sets, day(from), own) });
    from = cut;
  }
  out.push({ fromDay: from, toDay: last, shares: sharesOn(sets, day(from), own) });
  return out;
}

export type StoreResult = { ok: true } | { ok: false; error: { error: string; details?: Record<string, unknown> } };

/** Stores `shares` from `day` on; a single row on the asset's own cost centre gives the shares up from that day. */
export async function storeShares(client: TillClient, workspaceId: string, assetId: string, day: string, shares: readonly Share[], own: string | null): Promise<StoreResult> {
  const alone = shares.length === 1 && shares[0]?.costCenterId === own;
  const res = await client.call('asset_cost_center_shares_set', {
    workspaceId,
    assetId,
    validFrom: day,
    shares: alone ? [] : shares.map((s) => ({ costCenterId: s.costCenterId, percent: s.bp / 100 })),
    idempotencyKey: crypto.randomUUID(),
  });
  if (isErr(res.body)) return { ok: false, error: res.body as { error: string; details?: Record<string, unknown> } };
  return { ok: true };
}
