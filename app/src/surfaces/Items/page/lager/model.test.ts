import { describe, expect, it } from 'vitest';

import { binsOf, freeDays, nextGoods, ordersOf, readItemStock, sitesOf, type Location, type LotRow, lotsToday, serialsToday, type AheadMove } from './model';
import { STOCK_BODY, WAREHOUSES, LOCATIONS, LOTS } from './fixture';

const stock = readItemStock(STOCK_BODY);
const locations = LOCATIONS as Location[];
const lots = LOTS as LotRow[];

describe('the answer of item_stock, read', () => {
  it('takes every figure from the engine and works out none', () => {
    expect([stock.onHand, stock.blocked, stock.usable, stock.reserved, stock.free, stock.onOrder, stock.inInspection]).toEqual([115, 18, 97, 115, -18, 25, 300]);
  });
  it('an answer without parts and days reads as empty lists', () => {
    const bare = readItemStock({ itemId: 'x', figures: [{ key: 'on_hand', qty: 4, parts: [] }] });
    expect([bare.onHand, bare.free, bare.places, bare.days, bare.notCounted]).toEqual([4, 0, [], [], []]);
  });
});

describe('places into warehouses', () => {
  it('adds a warehouse up from its locations, in the company\'s order, with its goods in inspection beside the stock', () => {
    expect(sitesOf(stock, WAREHOUSES, locations)).toEqual([
      { id: 'wh_w', name: 'Winterthur', onHand: 83, blocked: 18, usable: 65, inspection: 300 },
      { id: 'wh_c', name: 'Chur', onHand: 32, blocked: 0, usable: 32, inspection: 0 },
    ]);
  });
  it('the warehouses add up to the item, so no figure appears twice or nowhere', () => {
    const sites = sitesOf(stock, WAREHOUSES, locations);
    expect(sites.reduce((n, s) => n + s.onHand, 0)).toBe(stock.onHand);
    expect(sites.reduce((n, s) => n + s.blocked, 0)).toBe(stock.blocked);
    expect(sites.reduce((n, s) => n + s.inspection, 0)).toBe(stock.inInspection);
  });
  it('a location without a warehouse stands under its own name', () => {
    const alone = { ...stock, places: [{ locationId: 'x', name: 'Aussenlager', warehouseId: null, onHand: 3, blocked: 0, usable: 3 }], inspectionParts: [] };
    expect(sitesOf(alone, WAREHOUSES, locations).map((s) => s.name)).toEqual(['Aussenlager']);
  });
});

describe('what lies at a location', () => {
  const bins = binsOf(stock, lots, [], locations);
  it('names each lot with its quantity and why it is blocked', () => {
    expect(bins.map((b) => [b.location, b.number, b.qty, b.state])).toEqual([
      ['A-02', 'L-2607', 65, 'free'],
      ['A-02', 'L-2604', 18, 'held'],
      ['C-01', 'L-2607', 32, 'free'],
      ['A-02', 'L-2612', 300, 'inspection'],
    ]);
  });
  it('without the goods in inspection the rows add up to the stock', () => {
    expect(bins.filter((b) => b.state !== 'inspection').reduce((n, b) => n + b.qty, 0)).toBe(stock.onHand);
  });
  it('goods without a lot keep a row of their own, so nothing on the shelf is left out', () => {
    const loose = binsOf(stock, lots.filter((l) => l.lotNumber === 'L-2607'), [], locations);
    expect(loose.find((b) => b.number === null)).toMatchObject({ location: 'A-02', qty: 18 });
  });
  it('a blocked lot is blocked only at the location the engine names', () => {
    const both = [...lots, { ...lots[1]!, locationId: 'loc_c', qty: 5 }];
    const rows = binsOf({ ...stock, places: stock.places.map((p) => (p.locationId === 'loc_c' ? { ...p, onHand: 37 } : p)) }, both, [], locations);
    expect(rows.filter((b) => b.number === 'L-2604').map((b) => [b.location, b.state])).toEqual([['A-02', 'held'], ['C-01', 'free']]);
  });
  it('pieces with a serial number are one row each', () => {
    const s = { ...stock, places: [{ locationId: 'loc_a', name: 'A-02', warehouseId: 'wh_w', onHand: 2, blocked: 0, usable: 2 }], blockedParts: [], inspectionParts: [] };
    const rows = binsOf(s, [], [{ id: 's1', number: 'SN-1', locationId: 'loc_a', status: 'available', lotId: null }, { id: 's2', number: 'SN-2', locationId: 'loc_a', status: 'available', lotId: null }], locations);
    expect(rows.map((b) => [b.serialId, b.number, b.qty])).toEqual([['s1', 'SN-1', 1], ['s2', 'SN-2', 1]]);
  });
});

describe('what is booked for a later day', () => {
  const lots = [{ lotId: 'a', lotNumber: 'L-A', locationId: 'loc_a', expiryDate: null, status: 'open', qty: 90 }, { lotId: 'b', lotNumber: 'L-B', locationId: 'loc_a', expiryDate: null, status: 'open', qty: 0 }];
  const ahead = (over: Partial<AheadMove>): AheadMove => ({ locationId: 'loc_a', lotId: 'a', serialId: null, qty: -10, ...over });
  it('is taken off the lots again, so they add up to what lies there today', () => {
    expect(lotsToday(lots, [ahead({})]).map((l) => [l.lotNumber, l.qty])).toEqual([['L-A', 100]]);
  });
  it('brings back a lot that only leaves later, and leaves out one that only comes later', () => {
    expect(lotsToday(lots, [ahead({ lotId: 'b', qty: -40 }), ahead({ qty: 90 })]).map((l) => [l.lotNumber, l.qty])).toEqual([['L-B', 40]]);
  });
  it('changes nothing at another place or of another lot', () => {
    expect(lotsToday(lots, [ahead({ locationId: 'loc_c' }), ahead({ lotId: 'z' })])[0]!.qty).toBe(90);
  });
  it('a piece lies today where it was before it moves', () => {
    const piece = (locationId: string | null) => [{ id: 's', number: 'SN', locationId, status: 'available', lotId: null }];
    expect(serialsToday(piece('loc_c'), [ahead({ serialId: 's', qty: -1 }), ahead({ serialId: 's', locationId: 'loc_c', qty: 1 })])[0]!.locationId).toBe('loc_a');
    expect(serialsToday(piece(null), [ahead({ serialId: 's', qty: -1 })])[0]!.locationId).toBe('loc_a');
    expect(serialsToday(piece('loc_a'), [ahead({ serialId: 's', qty: 1 })])[0]!.locationId).toBeNull();
  });
});

describe('a piece that belongs to a lot', () => {
  it('carries its lot, the lot\'s day and the lot\'s block', () => {
    const s = { ...stock, places: [{ locationId: 'loc_a', name: 'A-02', warehouseId: 'wh_w', onHand: 1, blocked: 1, usable: 0 }], blockedParts: [{ lotId: 'l1', serialId: null, number: 'L-1', reason: 'held' as const, locationId: 'loc_a', qty: 1 }], inspectionParts: [] };
    const [b] = binsOf(s, [], [{ id: 's1', number: 'SN-1', locationId: 'loc_a', status: 'available', lotId: 'l1' }], locations, [{ id: 'l1', number: 'L-1', expiry: '2028-01-31' }]);
    expect(b).toMatchObject({ lotId: 'l1', lotNumber: 'L-1', serialId: 's1', number: 'SN-1', state: 'held', expiry: '2028-01-31' });
  });
});

describe('free, day by day', () => {
  it('starts with now, also on a day when something still comes', () => {
    const days = [{ ...stock.days[0]!, stock: 397, events: [{ qty: 300, what: 'arrival' as const, number: 'B-1', id: 'po' }] }, ...stock.days.slice(2)];
    expect(freeDays({ ...stock, days }).slice(0, 2).map((d) => [d.now, d.stock, d.left])).toEqual([[true, 97, stock.free], [false, 397, 282]]);
  });
  it('is what is usable that evening less what is still promised, so the first day says what the line says', () => {
    expect(freeDays(stock).map((d) => [d.day, d.stock, d.stillReserved, d.left])).toEqual([
      ['2026-12-23', 97, 115, -18],
      ['2026-12-24', 397, 115, 282],
      ['2026-12-29', 322, 40, 282],
      ['2027-01-05', 347, 40, 307],
      ['2027-01-08', 307, 0, 307],
    ]);
    expect(freeDays(stock)[0]?.left).toBe(stock.free);
  });
  it('is empty without the right to see the orders, never a figure worked out from half of them', () => {
    expect(freeDays({ ...stock, days: stock.days.map((d) => ({ ...d, events: null })) })).toEqual([]);
  });
});

describe('under the figures', () => {
  it('says what is free once the first goods are there', () => {
    expect(nextGoods(stock)).toEqual({ what: 'inspection', day: '2026-12-24', free: 282 });
  });
  it('says nothing when the person may not see what happens on a day', () => {
    expect(nextGoods({ ...stock, days: stock.days.map((d) => ({ ...d, events: null })) })).toBeNull();
  });
  it('counts an order with two lines once', () => {
    expect(ordersOf({ ...stock, reservedParts: [...stock.reservedParts, { ...stock.reservedParts[0]!, soLineId: 'other' }] })).toBe(2);
  });
});
