/** The ticks and the amount of an opened row (`open-items-2`): what follows what. Every figure is invented. */
import { describe, expect, it } from 'vitest';

import { parseAmountToMinor } from '../Payments/amount';
import type { OpenItem } from './model';
import { amountText, carriedOver, freeNotesOf, partsOf, payablesOf, startSelection, suggestion, tickedMinor, toggle, typeAmount, typePart, type Payable, type PaySelection } from './paySelection';

const p = (id: string, dueMinor: number, dueDate: string, overdue = true, currency = 'CHF'): Payable => ({ id, dueMinor, dueDate, overdue, currency });
const ALL = [p('a', 784050, '2026-09-04'), p('b', 742300, '2026-09-25'), p('c', 318075, '2026-10-23'), p('d', 96540, '2026-11-20'), p('e', 455000, '2027-01-08', false)];
const none = startSelection(ALL) as PaySelection;

describe('the ticks and the amount', () => {
  it('several invoices wait, one stands ticked with what it owes', () => {
    expect(none).toEqual({ currency: 'CHF', ticked: [], amount: '', split: null });
    expect(startSelection([ALL[3]!])).toEqual({ currency: 'CHF', ticked: ['d'], amount: '965.40', split: null });
    expect(startSelection(ALL, 'c')?.ticked).toEqual(['c']);
    expect(startSelection([])).toBeNull();
  });

  it('a tick makes the amount the sum, in the order of the due dates', () => {
    const s = toggle(ALL, toggle(ALL, none, 'b'), 'a');
    expect(s.ticked).toEqual(['a', 'b']);
    expect(s.amount).toBe("15'263.50");
    expect(toggle(ALL, toggle(ALL, s, 'a'), 'b')).toEqual(none);
  });

  it('a typed amount fills from the oldest and ticks what it reaches', () => {
    const s = typeAmount(ALL, none, "10'000.00");
    expect(s.ticked).toEqual(['a', 'b']);
    expect(partsOf(ALL, s)).toEqual({ a: 784050, b: 215950 });
    expect(typeAmount(ALL, s, '').ticked).toEqual([]);
  });

  it('a part of what is ticked keeps the ticks; more than all of it is credit', () => {
    const c = toggle(ALL, none, 'c');
    expect(typeAmount(ALL, c, '100').ticked).toEqual(['c']);
    const more = typeAmount(ALL, none, '99999');
    expect(more.ticked).toHaveLength(5);
    expect(Object.values(partsOf(ALL, more)).reduce((n, x) => n + x, 0)).toBe(ALL.reduce((n, p) => n + p.dueMinor, 0));
  });

  it('an amount beside one invoice is the person\'s own split, never more than it owes', () => {
    const s = typePart(ALL, typeAmount(ALL, none, "10'000.00"), 'a', '5000');
    expect(s.split).toEqual({ a: 500000, b: 215950 });
    expect(s.amount).toBe("7'159.50");
    expect(typePart(ALL, s, 'a', '99999').split).toEqual({ a: 784050, b: 215950 });
    expect(typePart(ALL, s, 'b', '')).toEqual({ currency: 'CHF', ticked: ['a'], amount: "5'000.00", split: { a: 500000 } });
    // A tick or a new amount hands the split back to the engine.
    expect(toggle(ALL, s, 'c').split).toBeNull();
    expect(typeAmount(ALL, s, '100').split).toBeNull();
  });

  it('the suggestion is what is late, else everything, and only while nothing is ticked', () => {
    const s = suggestion(ALL, none);
    expect(s).toMatchObject({ count: 4, overdue: true, amountMinor: 1940965 });
    expect(s?.selection.amount).toBe("19'409.65");
    expect(suggestion(ALL, s!.selection)).toBeNull();
    expect(suggestion([ALL[4]!, p('f', 100, '2027-02-01', false)], none)).toMatchObject({ count: 2, overdue: false });
    expect(suggestion([ALL[4]!], none)).toBeNull();
  });

  it('figures read again keep the ticks and a typed amount, and the sum of the ticks follows them', () => {
    const now = [{ ...ALL[0]!, dueMinor: 384050 }, ...ALL.slice(2)];
    const both = toggle(ALL, toggle(ALL, none, 'a'), 'b');
    expect(carriedOver(now, both)).toMatchObject({ ticked: ['a'], amount: "3'840.50" });
    expect(carriedOver(now, typeAmount(ALL, both, '400'))).toMatchObject({ ticked: ['a'], amount: '400' });
    expect(carriedOver(now, typePart(ALL, both, 'a', '5000'))).toMatchObject({ ticked: ['a'], split: { a: 500000 } });
    // After a refused press the sum of the ticks stays too: only the person changes it.
    expect(carriedOver(now, both, true)).toMatchObject({ ticked: ['a'], amount: both.amount, typed: true });
    expect(carriedOver([], both)).toBeNull();
  });

  it('one payment is one currency', () => {
    const mixed = [...ALL, p('x', 50000, '2026-08-01', true, 'EUR')];
    const s = toggle(mixed, toggle(mixed, none, 'a'), 'x');
    expect(s).toEqual({ currency: 'EUR', ticked: ['x'], amount: '500.00', split: null });
    expect(tickedMinor(mixed, s)).toBe(50000);
    expect(typeAmount(mixed, toggle(mixed, none, 'a'), '999999').ticked).not.toContain('x');
  });

  it('what a field is filled with reads back to the same Rappen', () => {
    for (const minor of [1, 99, 100, 99999, 100000, 123456789]) expect(parseAmountToMinor(amountText(minor))).toBe(minor);
  });
});

it('payables: invoices that still want money, net of their credit notes, oldest due first', () => {
  const item = (over: Partial<OpenItem>) => ({ kind: 'document', direction: 'incoming', currency: 'CHF', creditedOpenMinor: 0, overdue: false, dueDate: null, ...over }) as OpenItem;
  const got = payablesOf([
    item({ documentId: 'late', openMinor: 500, dueDate: '2026-12-01' }),
    item({ documentId: 'undated', openMinor: 700 }),
    item({ documentId: 'first', openMinor: 1000, creditedOpenMinor: 400, dueDate: '2026-01-01' }),
    item({ documentId: 'settled', openMinor: 300, creditedOpenMinor: 300 }),
    item({ documentId: 'credit', openMinor: -400, direction: 'outgoing' }),
    item({ kind: 'on_account', documentId: null, openMinor: -900 }),
  ]);
  expect(got.map((x) => [x.id, x.dueMinor])).toEqual([['first', 600], ['late', 500], ['undated', 700]]);
});

it('credit notes: only what no open invoice uses, shared by the notes of one invoice', () => {
  const note = (id: string, minor: number, of: string | null, payableMinor?: number) => ({ kind: 'document', direction: 'outgoing', currency: 'CHF', documentId: id, creditedDocumentId: of, openMinor: -minor, creditedOpenMinor: 0, ...(payableMinor === undefined ? {} : { payableMinor }) }) as OpenItem;
  const inv = { kind: 'document', direction: 'incoming', currency: 'CHF', documentId: 'd', openMinor: 300, creditedOpenMinor: 900 } as OpenItem;
  const got = (items: OpenItem[]) => freeNotesOf(items).map((n) => [n.item.documentId, n.minor]);
  expect(got([inv, note('a', 500, 'd'), note('b', 400, 'd')])).toEqual([['a', 500], ['b', 100]]);
  expect(got([{ ...inv, openMinor: 1000 }, note('a', 500, 'd'), note('b', 400, 'd')])).toEqual([]);
  expect(got([note('a', 500, 'settled'), note('b', 400, null, 150), note('c', 200, null, 0)])).toEqual([['a', 500], ['b', 150]]);
});
