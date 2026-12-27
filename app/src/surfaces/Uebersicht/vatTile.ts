/**
 * The words of the «MWST fällig» tile: the period it leads with and its date, the MWST booked without a tax code beside it, and on hover
 * the periods nobody marked as paid. The engine (`mwst_due`) picks the period and takes the sum from the return; nothing here, and nothing
 * there, judges whether a period is paid or overdue, so no word says so.
 */
import { formatDate, formatMoney } from '../../i18n';
import { shortDate } from './listDate';
import { vatPeriodName } from './VatDueRow';

type T = (key: string, params?: Record<string, string | number>) => string;
type Tile = { tile: string; valueRappen?: number | null; currency?: string | null; detail?: Record<string, unknown> };

export interface VatTilePeriod {
  period: string;
  dueDate: string;
}

function periodOf(raw: unknown): VatTilePeriod | null {
  const p = (raw ?? {}) as Record<string, unknown>;
  return typeof p.period === 'string' && typeof p.dueDate === 'string' ? { period: p.period, dueDate: p.dueDate } : null;
}

/** The period the tile leads with, or null for another tile (or an engine that names no date). */
export function vatLead(tile: Tile): VatTilePeriod | null {
  return tile.tile === 'mwst_due' ? periodOf(tile.detail) : null;
}

/** The ended periods nobody marked as paid, oldest first. */
export function vatUnmarked(tile: Tile): VatTilePeriod[] {
  const list = tile.tile === 'mwst_due' ? tile.detail?.unmarked : null;
  return Array.isArray(list) ? list.map(periodOf).filter((p): p is VatTilePeriod => p !== null) : [];
}

/** The line under the figure: «Q3/2026, fällig 29.11.», for a credit «Q3/2026, Guthaben». */
export function vatLeadLine(t: T, tile: Tile): string | null {
  const lead = vatLead(tile);
  if (lead === null) return null;
  const period = vatPeriodName(lead.period);
  return typeof tile.valueRappen === 'number' && tile.valueRappen < 0
    ? t('dashboard.vatTile.credit', { period })
    : t('dashboard.vatTile.due', { period, date: shortDate(formatDate(lead.dueDate)) });
}

function withoutCode(tile: Tile): number {
  const minor = vatLead(tile) === null ? 0 : tile.detail?.withoutTaxCodeMinor;
  return typeof minor === 'number' ? minor : 0;
}

/** «810.00 ohne Steuercode» beside the figure, only when there is any. */
export function vatWithoutCodeLine(t: T, tile: Tile): string | null {
  const minor = withoutCode(tile);
  return minor === 0 ? null : t('dashboard.vatTile.withoutCode', { amount: formatMoney(minor, tile.currency ?? 'CHF') });
}

/** How many periods the hover and the widened tile list. */
export const VAT_LISTED = 6;

/** The tile's hover: the sum and whose it is, what the return leaves out, and the periods nobody marked. */
export function vatTips(t: T, tile: Tile): string[] {
  const lead = vatLead(tile);
  if (lead === null) return [];
  const currency = tile.currency ?? 'CHF';
  const params = { period: vatPeriodName(lead.period), date: formatDate(lead.dueDate) };
  // After another rhythm a part can be marked as paid already: the figure is the rest, so it says so.
  const parts = Array.isArray(tile.detail?.paidParts) ? (tile.detail.paidParts as { period: string }[]).map((p) => vatPeriodName(p.period)).join(', ') : '';
  const paidMinor = tile.detail?.paidMinor;
  const tips = [
    typeof tile.valueRappen === 'number' && parts !== '' && typeof paidMinor === 'number'
      ? t(tile.valueRappen < 0 ? 'dashboard.vatTile.restCredit' : 'dashboard.vatTile.rest', { ...params, amount: formatMoney(Math.abs(tile.valueRappen), currency), paid: formatMoney(paidMinor, currency), parts })
      : typeof tile.valueRappen === 'number'
      ? t(tile.valueRappen < 0 ? 'dashboard.vatTile.sumCredit' : 'dashboard.vatTile.sum', { ...params, amount: formatMoney(Math.abs(tile.valueRappen), currency) })
      : t('dashboard.vatTile.noSum', params),
  ];
  const minor = withoutCode(tile);
  if (minor !== 0) tips.push(t('dashboard.vatTile.withoutCodeLong', { amount: formatMoney(minor, currency) }));
  const unmarked = vatUnmarked(tile);
  if (unmarked.length > 0) {
    const named = unmarked.slice(0, VAT_LISTED).map((p) => vatPeriodName(p.period)).join(', ');
    const rest = unmarked.length - VAT_LISTED;
    tips.push(rest > 0 ? t('dashboard.vatTile.unmarkedMore', { periods: named, count: rest }) : t('dashboard.vatTile.unmarked', { periods: named }));
  }
  return tips;
}
