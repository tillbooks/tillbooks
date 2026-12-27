import { describe, expect, it } from 'vitest';

import { datedPrices, orderRows, rankedNow, suppliersOf, type Po, type PoLine, type PriceRow, type Receipt } from './model';

const row = (over: Partial<PriceRow>): PriceRow => ({ id: 'p', supplierContactId: 's1', supplierSku: null, priceRappen: 100, currency: 'CHF', validFrom: '2026-01-01', validTo: null, leadTimeDays: 12, minQty: 1, rank: null, ...over });
const base = { series: [], today: '2026-12-23' };

describe('prices in time', () => {
  it('a price ends the day before the next one, or on its own end when that comes first', () => {
    const rows = [row({ id: 'a' }), row({ id: 'b', validFrom: '2026-08-01', validTo: '2026-10-31' }), row({ id: 'c', validFrom: '2026-12-01' })];
    expect(datedPrices(rows).map((p) => [p.from, p.to])).toEqual([['2026-01-01', '2026-07-31'], ['2026-08-01', '2026-10-31'], ['2026-11-01', '2026-11-30'], ['2026-12-01', null]]);
  });
  it('a price for a pack keeps the pack and says what one unit comes to; its smallest quantity counts packs', () => {
    const [p] = datedPrices([row({ priceRappen: 6015, purchaseUnit: 'Karton', purchaseFactor: 12, unitPriceMicro: 5_012_500, minQty: 2 })]);
    expect([p!.minQty, p!.price]).toEqual([24, { minor: 6015, currency: 'CHF', pack: { unit: 'Karton', factor: 12 }, each: 5_012_500 }]);
    expect(datedPrices([row({})])[0]!.price).toEqual({ minor: 100, currency: 'CHF', pack: null, each: 1_000_000 });
  });
  it('a price for a bigger quantity runs beside the base price, never cuts it', () => {
    const rows = [row({ id: 'a' }), row({ id: 'b', validFrom: '2026-06-01', minQty: 500, priceRappen: 90 })];
    expect(datedPrices(rows).map((p) => [p.minQty, p.to])).toEqual([[1, null], [500, null]]);
  });
  it('when a price for a time is over, the one before it holds again, with a row of its own', () => {
    const rows = [row({ id: 'a' }), row({ id: 'b', validFrom: '2026-03-01', validTo: '2026-06-30', priceRappen: 80 })];
    expect(datedPrices(rows).map((p) => [p.from, p.to, p.price.minor])).toEqual([['2026-01-01', '2026-02-28', 100], ['2026-03-01', '2026-06-30', 80], ['2026-07-01', null, 100]]);
  });
  it('between two prices that both ended nobody has a price', () => {
    const rows = [row({ id: 'a', validTo: '2026-02-28' }), row({ id: 'b', validFrom: '2026-04-01' })];
    expect(datedPrices(rows).map((p) => [p.from, p.to])).toEqual([['2026-01-01', '2026-02-28'], ['2026-04-01', null]]);
  });
  it('of two entries for one day only the last one counts', () => {
    // The engine's order: newest day first, and for one day the last entry first.
    const [s] = suppliersOf({ ...base, prices: [row({ id: 'new', priceRappen: 95 }), row({ id: 'old', priceRappen: 100 })], current: [row({ id: 'new', priceRappen: 95 })] });
    expect(s!.prices.map((p) => p.price.minor)).toEqual([95]);
  });
});

describe('suppliers', () => {
  it('stand in the order the company set, then by name; the first is the main one', () => {
    const prices = [row({ id: '1', supplierContactId: 'b', rank: 2 }), row({ id: '2', supplierContactId: 'a', rank: 1 }), row({ id: '3', supplierContactId: 'z' }), row({ id: '4', supplierContactId: 'c' })];
    const series = [['a', 'Alpha'], ['b', 'Beta'], ['z', 'Zett'], ['c', 'Ceta']].map(([supplierId, name]) => ({ supplierId: supplierId!, name: name!, points: [] }));
    const list = suppliersOf({ ...base, series, prices, current: prices });
    expect(list.map((s) => [s.name, s.main])).toEqual([['Alpha', true], ['Beta', false], ['Ceta', false], ['Zett', false]]);
    expect(rankedNow(list)).toEqual(['a', 'b']);
  });
  it('nobody is the main supplier while the company set no order', () => {
    expect(suppliersOf({ ...base, prices: [row({})], current: [row({})] })[0]!.main).toBe(false);
  });
  it('without a price today it says why: over, not yet, or none at all', () => {
    const list = suppliersOf({
      ...base,
      prices: [row({ supplierContactId: 'over', validTo: '2026-09-30' }), row({ supplierContactId: 'later', validFrom: '2027-01-01' })],
      current: [],
      series: [{ supplierId: 'orders', name: 'Nur Bestellt AG', points: [] }],
    });
    expect(Object.fromEntries(list.map((s) => [s.id, s.state]))).toEqual({ over: 'expired', later: 'later', orders: 'none' });
    expect(list.every((s) => s.price === null)).toBe(true);
  });
  it('a price that only holds from a larger quantity is not over', () => {
    const [s] = suppliersOf({ ...base, prices: [row({ minQty: 500 }), row({ id: 'q', minQty: 100 })], current: [] });
    expect([s!.state, s!.fromQty]).toEqual(['from', 100]);
  });
  it('who has only orders has no price row, so no place in the order can be read back', () => {
    const [s] = suppliersOf({ ...base, prices: [], current: [], series: [{ supplierId: 's1', name: 'Eins', points: [{ date: '2026-01-01', source: 'order', priceRappen: 1, currency: 'CHF', ref: 'B-1' }, { date: '2026-02-01', source: 'order', priceRappen: 1, currency: 'CHF', ref: 'B-2' }, { date: '2026-02-01', source: 'order', priceRappen: 2, currency: 'CHF', ref: 'B-2' }] }] });
    expect([s!.listed, s!.orders]).toEqual([false, ['B-2', 'B-1']]);
  });
});

describe('orders and receipts', () => {
  const line = (over: Partial<PoLine> = {}): PoLine => ({ id: 'l1', itemId: 'it', qtyMilli: 300_000, unitPriceMicro: 780_000, priceUnit: 1, purchaseUnit: null, purchaseFactor: null, received: 0, expectedOn: null, ...over });
  const po = (over: Partial<Po> = {}): Po => ({ id: 'po1', number: 'B-1', kind: 'order', status: 'received', currency: 'CHF', orderDate: '2026-10-26', expectedOn: null, lines: [line()], ...over });
  const came = (poLineId: string, receivedAt: string, status = 'posted'): Receipt => ({ status, receivedAt, lines: [{ poLineId, waits: 0 }] });

  it('each line has the first day its own goods came, counted from the day of the order; the newest order first', () => {
    const second = po({ id: 'po2', number: 'B-2', status: 'sent', orderDate: '2026-12-21', expectedOn: '2027-01-08', lines: [line({ id: 'l2', qtyMilli: 25_000 })] });
    const rows = orderRows('it', [po(), second], [came('l1', '2026-11-20'), came('l1', '2026-11-10')]);
    expect(rows.map((o) => [o.number, o.day, o.arrived, o.days, o.open])).toEqual([
      ['B-2', '2026-12-21', null, null, { qty: 25, day: '2027-01-08' }],
      ['B-1', '2026-10-26', '2026-11-10', 15, null],
    ]);
  });
  it('two lines of one order for the item stay apart: one came, the other is still open with its own day', () => {
    const rows = orderRows('it', [po({ status: 'sent', lines: [line({ id: 'a', qtyMilli: 100_000, received: 100 }), line({ id: 'b', qtyMilli: 200_000, expectedOn: '2026-12-01' })] })], [came('a', '2026-11-10')]);
    expect(rows.map((o) => [o.qty, o.arrived, o.open])).toEqual([[100, '2026-11-10', null], [200, null, { qty: 200, day: '2026-12-01' }]]);
  });
  it('goods that wait for their check have come: they are not waited for a second time', () => {
    const open = po({ status: 'sent', lines: [line()] });
    const at = (waits: number): Receipt[] => [{ status: 'posted', receivedAt: '2026-11-10', lines: [{ poLineId: 'l1', waits }] }];
    expect(orderRows('it', [open], at(300))[0]!.open).toBeNull();
    expect(orderRows('it', [open], at(250))[0]!.open).toEqual({ qty: 50, day: null });
    // And say so, in the item's own unit.
    expect([at(300), at(0)].map((r) => orderRows('it', [open], r)[0]!.waits)).toEqual([300, 0]);
    expect(orderRows('it', [po({ status: 'sent', lines: [line({ qtyMilli: 4_000, purchaseUnit: 'Rolle', purchaseFactor: 25 })] })], at(4))[0]!.waits).toBe(100);
  });
  it('the rest of a line keeps its fraction', () => {
    expect(orderRows('it', [po({ status: 'sent', lines: [line({ qtyMilli: 2_500, received: 1 })] })], [])[0]!.open).toEqual({ qty: 1.5, day: null });
    // Hours and litres: what is left is counted, not what a computer makes of 2.3 less 2.
    for (const [qtyMilli, received, qty] of [[2_300, 2, 0.3], [1_100, 1, 0.1]] as const) expect(orderRows('it', [po({ status: 'sent', lines: [line({ qtyMilli, received })] })], [])[0]!.open).toEqual({ qty, day: null });
  });
  it('a framework agreement is no order: only what was called off is', () => {
    const rows = orderRows('it', [po({ id: 'fw', number: 'B-7', kind: 'blanket', status: 'sent', lines: [line({ id: 'x', qtyMilli: 1_000_000 })] }), po({ id: 'po8', number: 'B-8', kind: 'release', status: 'sent', lines: [line({ id: 'y', qtyMilli: 200_000 })] })], []);
    expect(rows.map((r) => [r.number, r.open?.qty])).toEqual([['B-8', 200]]);
  });
  it('the line of another item in the same order is not this item', () => {
    expect(orderRows('it', [po({ lines: [line({ itemId: 'other' })] })], [])).toEqual([]);
  });
  it('bought by the box it counts in the item\'s own unit, and says the box and what its price is for', () => {
    const [o] = orderRows('it', [po({ status: 'sent', lines: [line({ qtyMilli: 3_000, purchaseUnit: 'Rolle', purchaseFactor: 100, received: 1 })] })], []);
    expect([o!.qty, o!.packs, o!.per, o!.open]).toEqual([300, { n: 3, unit: 'Rolle' }, { n: 1, unit: 'Rolle' }, { qty: 200, day: null }]);
  });
  it('a part of a unit and a part of a Rappen stay what they are', () => {
    const [o] = orderRows('it', [po({ lines: [line({ qtyMilli: 1_500, unitPriceMicro: 7_650, priceUnit: 100 })] })], []);
    expect([o!.qty, o!.price?.micro, o!.per]).toEqual([1.5, 7_650, { n: 100, unit: null }]);
  });
  it('a line without a price has none, never nought', () => {
    expect(orderRows('it', [po({ lines: [line({ unitPriceMicro: null })] })], [])[0]!.price).toBeNull();
    expect(orderRows('it', [po({ lines: [line({ unitPriceMicro: 0 })] })], [])[0]!.price).toEqual({ micro: 0, currency: 'CHF' });
  });
  it('a reversed or draft receipt is no arrival, and what is closed is not waited for', () => {
    for (const status of ['reversed', 'draft', 'cancelled']) expect(orderRows('it', [po()], [came('l1', '2026-11-10', status)])[0]!.arrived).toBeNull();
    expect(orderRows('it', [po({ status: 'closed', lines: [line({ received: 290 })] })], [])[0]!.open).toBeNull();
  });
  it('days are calendar days, across the change of the clocks too', () => {
    expect(orderRows('it', [po({ orderDate: '2026-10-24' })], [came('l1', '2026-10-26')])[0]!.days).toBe(2);
  });
});
