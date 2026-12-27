import { formatMoney } from '../../i18n';

/** A supplier price with the unit it is for: `CHF 60.00 / Karton (12)`; without one it is per main unit. */
export function supplierPriceText(p: { priceRappen: number; currency: string; purchaseUnit?: string | null; purchaseFactor?: number | null }): string {
  const money = formatMoney(p.priceRappen, p.currency);
  return p.purchaseUnit ? `${money} / ${p.purchaseUnit} (${p.purchaseFactor ?? 1})` : money;
}
