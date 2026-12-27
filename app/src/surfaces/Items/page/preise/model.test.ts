import { describe, expect, it } from 'vitest';

import { columnOf, payersOf, type Rule } from './model';
import { shareText, money } from './words';

const rule = (id: string, over: Partial<Rule> = {}): Rule => ({ id, kind: 'price', who: {}, where: {}, priceMinor: 150, currency: 'CHF', unit: null, minQtyMilli: null, from: null, to: null, state: 'live', origin: 'list_item', ...over });
const TODAY = '2026-12-23';

describe('who pays what', () => {
  const rules = [
    rule('i', { origin: 'item' }),
    rule('c1', { who: { contactId: 'c' }, from: '2026-01-01' }),
    rule('c2', { who: { contactId: 'c' }, minQtyMilli: 100_000, from: '2026-06-01', to: '2026-12-24' }),
    rule('s', { who: { segment: 'Handwerk' }, to: '2026-12-31' }),
    rule('old', { who: { contactId: 'past' }, to: '2026-12-22' }),
    rule('wh', { who: { contactId: 'w' }, where: { warehouseId: 'wh_1' }, from: '2026-12-28' }),
    rule('off', { who: { contactId: 'o' }, off: ['items.units'], from: '2026-12-28' }),
    rule('unread', { who: { contactId: 'u' }, unread: true }),
    rule('waits', { who: { contactId: 'x' }, state: 'waiting' }),
    rule('back', { who: { contactId: 'r' }, origin: 'credit' }),
  ];
  it('everybody, then segments, then customers whose own price holds today or later', () => {
    expect(payersOf(rules, TODAY).map((p) => p.key)).toEqual(['all', 's:Handwerk', 'c:c']);
    expect(payersOf([rule('t', { who: { contactId: 'c' }, to: TODAY })], TODAY)).toHaveLength(2);
  });
  it('one column of the sheet per payer and day', () => {
    expect(columnOf({ key: 'all' }, null)).toEqual({});
    expect(columnOf({ key: 's', segment: 'Handwerk' }, '2027-01-01')).toEqual({ segment: 'Handwerk', at: '2027-01-01' });
    expect(columnOf({ key: 'c', contactId: 'c' }, null)).toEqual({ contactId: 'c' });
  });
});

describe('the words of a figure', () => {
  it('an amount without its currency', () => {
    expect(money(-296, 'CHF')).toBe('\u22122.96');
    expect(money(123_456, 'CHF')).toBe("1'234.56");
  });
  it('margin on the price, markup on the cost, and nothing without a price', () => {
    expect(shareText(150, 77, 'margin')).toBe('48.7 %');
    expect(shareText(150, 77, 'markup')).toBe('94.8 %');
    expect(shareText(70, 77, 'margin')).toBe('\u221210.0 %');
    expect(shareText(0, 77, 'margin')).toBeNull();
  });
});
