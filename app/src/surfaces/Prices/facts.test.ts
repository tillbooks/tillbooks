/**
 * A rule may leave days out (`except`): an action of a week inside the price of a year. The page asks on the days where that changes
 * something and names the price that comes back. The engine here is a stub with one line of prices. SYNTHETIC BY CONSTRUCTION.
 */
import { expect, it } from 'vitest';

import type { RestResponse } from '../../lib/client';
import { askPrice, stretchesOf, type Call, type Rule } from './facts';

const YEAR: Rule = { id: 'r1', name: 'Jahr', priceListId: 'l1', who: { contactId: 'c1' }, unit: null, minQtyMilli: null, from: '2026-01-05', to: null, except: [{ from: '2026-03-02', to: '2026-03-08' }] };
const WEEK: Rule = { id: 'r2', name: 'Aktion', priceListId: 'l2', who: { contactId: 'c1' }, unit: null, minQtyMilli: null, from: '2026-03-02', to: '2026-03-08' };

const engine = (day: string, rules = [YEAR, WEEK]): { call: Call; asked: () => Record<string, unknown>[] } => {
  let columns: Record<string, unknown>[] = [];
  const at = (d: string) => (d >= '2026-03-02' && d <= '2026-03-08' ? 90 : 100);
  const call: Call = async (action, input) => {
    if (action === 'price_sheet') columns = input.columns as typeof columns;
    const body = {
      price_explain: { ok: true, priceMinor: at(day), currency: 'CHF', unit: null, day, steps: [], notUsed: [] },
      price_rules_list: { ok: true, rules, nextOffset: null },
      price_sheet: { ok: true, rows: [{ cells: columns.map((c) => ({ priceMinor: at(c.at as string), currency: 'CHF', source: 'list' })) }] },
    }[action];
    return { status: 200, body } as unknown as RestResponse;
  };
  return { call, asked: () => columns };
};
const question = (at: string) => ({ item: 'i1', contact: 'c1', milli: 1000, unit: null, at });

it('a window without its exceptions, day for day', () => {
  expect(stretchesOf(WEEK)).toEqual([{ from: '2026-03-02', to: '2026-03-08' }]);
  expect(stretchesOf(YEAR)).toEqual([{ from: '2026-01-05', to: '2026-03-01' }, { from: '2026-03-09', to: null }]);
});

it('before the week: both days are asked, and each price is named on its day', async () => {
  const { call } = engine('2026-02-01');
  const answer = await askPrice(call, 'ws', question('2026-02-01'), [], []);
  expect(answer.ok && answer.facts.changes).toEqual([
    { day: '2026-03-02', name: 'Aktion', ends: false, minor: 90, currency: 'CHF' },
    { day: '2026-03-09', name: 'Jahr', ends: false, minor: 100, currency: 'CHF' },
  ]);
});

it('in the week the rule of the year does not count: nobody is asked for because of it', async () => {
  const askedFor = async (rules: Rule[]) => {
    const { call, asked } = engine('2026-03-03', rules);
    await askPrice(call, 'ws', { ...question('2026-03-03'), contact: null }, [], []);
    return asked().map((c) => c.contactId);
  };
  expect(await askedFor([YEAR, WEEK])).toEqual(['c1']);
  expect(await askedFor([YEAR])).toEqual([]);
});

it('a change is named only where one price alone can be the reason', async () => {
  const own: Rule = { ...WEEK, id: 'r3', name: 'Eigener', from: '2026-01-01', to: '2026-03-01' };
  const group = (minQtyMilli: number | null): Rule => ({ id: 'r4', name: 'Gruppe', priceListId: 'l4', who: { segment: 'Handwerk' }, unit: null, minQtyMilli, from: '2026-03-02', to: null });
  const named = async (rules: Rule[]) => {
    const answer = await askPrice(engine('2026-02-01', rules).call, 'ws', question('2026-02-01'), [], ['Handwerk']);
    return answer.ok && answer.facts.changes.map(({ day, name, ends }) => ({ day, name, ends }))[0];
  };
  expect(await named([own])).toEqual({ day: '2026-03-02', name: 'Eigener', ends: true });
  // The group's begins on the day the own one ends: either can be it.
  expect(await named([own, group(null)])).toEqual({ day: '2026-03-02', name: null, ends: false });
  // One from 100 pieces says nothing about one piece.
  expect(await named([own, group(100000)])).toEqual({ day: '2026-03-02', name: 'Eigener', ends: true });
});

it('every day is asked, however many there are', async () => {
  const months = Array.from({ length: 40 }, (_, i): Rule => ({ ...WEEK, id: `m${i}`, from: `${2027 + Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, '0')}-01`, to: null }));
  const { call, asked } = engine('2026-12-01', months);
  await askPrice(call, 'ws', question('2026-12-01'), [], []);
  expect(new Set(asked().map((c) => c.at)).size).toBe(41);
});
