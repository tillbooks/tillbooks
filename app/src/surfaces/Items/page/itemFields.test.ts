/** The cost of an item is always in the company's currency; the margin stands only against a price in that one. Invented figures. */
import { describe, expect, it } from 'vitest';

import type { Figures } from './figures/useFigures';
import { FIELDS, type FieldRoom } from './itemFields';

const ok = <T,>(value: T) => ({ at: 'ok' as const, value, stale: null });
const goods = (minor: number, currency = 'CHF') => ok({ minor, currency, from: 'goods' as const });
const WAIT = { at: 'wait' as const };
const figures = (more: Partial<Figures>): Figures => ({ priceUnit: ok(null), unitPrice: WAIT, cost: WAIT, worth: WAIT, currency: WAIT, again: () => undefined, ...more });
type Room = Partial<Omit<FieldRoom, 'item'>> & { item?: Partial<FieldRoom['item']> };
const said = (id: string, { item, ...room }: Room): string => {
  const whole = { t: (key: string, p?: Record<string, unknown>) => (key === 'itemPage.per' ? `${p!.amount} je ${p!.unit}` : key.replace('item.unit.', '')), item: { id: 'i', name: 'Kabel', status: 'active', unit: 'm', defaultUnitPriceMinor: 20000, costPriceMinor: 9600, ...item }, baseCurrency: 'CHF', marginView: 'margin', figures: figures({}), ...room } as unknown as FieldRoom;
  return FIELDS.find((f) => f.id === id)!.value(whole);
};

describe('cost and margin of an item', () => {
  it.each([
    ['CHF', 'CHF', 'CHF 96.00', '52.0 %'],
    ['EUR', 'CHF', 'CHF 96.00', ''],
    ['EUR', 'EUR', 'EUR 96.00', '52.0 %'],
    ['CHF', 'EUR', 'EUR 96.00', ''],
    // The company's currency could not be read: the amount stands without one, never with a guess.
    ['CHF', '', '96.00', ''],
  ])('sold in %s by a company in %s', (currency, baseCurrency, cost, margin) => {
    for (const id of ['i', '']) {
      const room: Room = { item: { id, currency, unit: null }, baseCurrency, figures: figures({ unitPrice: ok({ minor: 20000, currency }), cost: goods(9600, baseCurrency) }) };
      expect([said('cost.typed_cost', room).trim(), said('own.margin', room)]).toEqual([cost, margin]);
    }
  });

  it('takes price and cost of one unit from the engine, never from what is typed on a stored item', () => {
    const typed = { defaultUnitPriceMinor: 3750, costPriceMinor: 80, currency: 'CHF' };
    expect(said('own.margin', { item: typed, figures: figures({ unitPrice: ok({ minor: 150, currency: 'CHF' }), cost: goods(120) }) })).toBe('20.0 %');
    expect(said('own.margin', { item: typed, figures: figures({ unitPrice: ok(null), cost: goods(120) }) })).toBe('');
    expect(said('own.margin', { item: typed, figures: figures({ unitPrice: { at: 'wait' }, cost: goods(120) }) })).toBe('');
    expect(said('own.margin', { item: typed, figures: figures({ unitPrice: ok({ minor: 150, currency: 'CHF' }), cost: { at: 'wait' } }) })).toBe('');
    // A new one has only what is typed.
    expect(said('own.margin', { item: { ...typed, id: '', defaultUnitPriceMinor: 160 } })).toBe('50.0 %');
  });

  it('says the list price in the unit it is for, and without one while that is not known', () => {
    const item = { defaultUnitPriceMinor: 3750, currency: 'CHF', unitPrice: 'Bund' };
    expect(said('sales.list_price', { item, figures: figures({ priceUnit: ok('Bund') }) })).toBe('CHF 37.50 je Bund');
    expect(said('sales.list_price', { item, figures: figures({ priceUnit: WAIT }) })).toBe('CHF 37.50');
    expect(said('sales.list_price', { item, figures: figures({ priceUnit: ok('m') }) })).toBe('CHF 37.50 je m');
  });
});
