/**
 * D00 US-D00.25: a recorded item value in words, for the item page's "Verlauf" and for the card of a put-back an agent
 * proposed (Agent surface). Ids (category, account, parent) are named by the caller, who has the lists.
 */
import { formatMoney } from '../../i18n';
import { quantity, unitWord } from './page/itemFields';
import { BLOCK_LEVELS, ITEM_KINDS, ITEM_STATUSES, ITEM_STOCK_TYPES, ITEM_UNITS } from './model';

export type HistoryValue = string | number | boolean | null;

type T = (key: string, params?: Record<string, string | number>) => string;

const MONEY = new Set(['defaultUnitPriceMinor', 'costPriceMinor', 'creditPriceMinor']);
const QUANTITY = new Set(['reorderPointQty']);
/** The currency an amount stands in, the main unit a quantity counts in. */
export interface ReadWith {
  currency?: string | null;
  unit?: string | null;
}
const UNIT = ['item.unit', ITEM_UNITS] as const;
/** Coded values and where their words stand. */
const WORDS: Readonly<Record<string, readonly [string, readonly string[]]>> = {
  kind: ['item.kind', ITEM_KINDS],
  status: ['item.status', ITEM_STATUSES],
  stockType: ['item.stockType', ITEM_STOCK_TYPES],
  saleBlock: ['item.block', BLOCK_LEVELS],
  trackingMode: ['item.trackingMode', ['none', 'lot', 'serial', 'lot_and_serial']],
  unit: UNIT,
  unitPurchase: UNIT,
  unitSales: UNIT,
  unitPrice: UNIT,
  unitShip: UNIT,
};

export function historyFieldLabel(t: T, field: string): string {
  return t(`item.history.field.${field}`);
}

export function historyValueWords(t: T, field: string, value: HistoryValue, { currency, unit }: ReadWith = {}): string {
  if (value === null || value === '') return t('item.history.empty');
  if (typeof value === 'boolean') return t(value ? 'item.history.yes' : 'item.history.no');
  if (typeof value === 'number') {
    if (MONEY.has(field)) return formatMoney(value, currency ?? '').trim().replace(' ', '\u00a0');
    if (QUANTITY.has(field)) return `${quantity(value)}\u00a0${unitWord(t, unit)}`.trim();
    return field === 'kitDiscountBp' ? `${value / 100}%` : String(value);
  }
  const coded = WORDS[field];
  return coded !== undefined && coded[1].includes(value) ? t(`${coded[0]}.${value}`) : value;
}
