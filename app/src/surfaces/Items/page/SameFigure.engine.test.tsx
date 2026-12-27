/**
 * ONE FIGURE, ONE ANSWER: for a dozen kinds of item, every figure that stands on the first page (box), among its fields (field) and on a
 * tab says the same, and what it says is what the engine answers. Invented data only.
 */
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import { itemBook } from '../../../../test-support/itemBook.mjs';
import { S, item, key, newBook, open, receive, run } from './engineBook';

beforeAll(() => void itemBook(), 90_000);
beforeEach(newBook);
afterEach(cleanup);
const settle = (ms = 700) => act(() => new Promise((r) => setTimeout(r, ms)));
const place = (itemId: string): string => run('inventory_balance_by_location', { itemId }).rows[0]?.locationId ?? run('location_list', {}).locations[0].id;
const issue = (itemId: string, qty: number) => run('stock_move', { itemId, reason: 'issue', locationId: place(itemId), qty, movedAt: '2026-12-02' });
const free = (itemId: string, qty: number) => run('stock_move', { itemId, reason: 'receipt', locationId: place(itemId), qty, movedAt: '2026-12-02' });
const sell = (itemId: string, qty: number, unitPriceMinor: number, currency = 'CHF') => {
  const { document } = run('create_document', { type: 'invoice', contactId: S.book.customers[0], currency, issueDate: '2026-12-10', dueDate: '2026-12-31', lines: [{ itemId, description: 'x', quantityMilli: qty * 1000, unitPriceMinor, taxCode: 'UST81' }] });
  run('issue_invoice', { invoiceId: document.id });
};
const bund = (itemId: string) => {
  run('item_unit_set', { itemId, unit: 'Bund', num: 25, den: 1 });
  run('update_item', { itemId, patch: { unitPrice: 'Bund' } });
};

const standard = () => {
  run('inventory_valuation_method_set_enabled', { method: 'standard_cost', enabled: true, idempotencyKey: key() });
  run('inventory_valuation_set_default', { method: 'standard_cost', effectiveFrom: '2026-12-20', idempotencyKey: key() });
};

/** Every kind: how it comes about, and what its «Marge» must be. */
const KINDS: [string, () => string, string | null][] = [
  ['a typed cost', () => item('Getippt', { costPriceMinor: 80 }), '46.7 %'],
  ['goods with a cost of their own', () => { const a = item('Ware', { costPriceMinor: 80 }); receive(a, 10, 120, '2026-12-01'); return a; }, '20.0 %'],
  ['priced per Bund', () => { const a = item('Bund', { defaultUnitPriceMinor: 3750, costPriceMinor: 80 }); bund(a); return a; }, '46.7 %'],
  ['a set priced by its parts', () => {
    const part = item('Teil', { defaultUnitPriceMinor: 1000, stockType: 'not_stocked' });
    const set = item('Set', { defaultUnitPriceMinor: 9900, stockType: 'not_stocked', costPriceMinor: 700 });
    run('item_components_set', { itemId: set, components: [{ itemId: part, quantityMilli: 2000 }] });
    run('settings_set', { key: 'items.price.kit_mode', value: 'sum' });
    return set;
  }, '65.0 %'],
  ['sold in euros', () => item('Euro', { currency: 'EUR', costPriceMinor: 80 }), null],
  ['without a unit', () => { const a = item('Ohne Einheit', { unit: null, costPriceMinor: 80 }); return a; }, '46.7 %'],
  ['sold out', () => { const a = item('Weg', { costPriceMinor: 80 }); receive(a, 10, 77, '2026-12-01'); issue(a, 10); return a; }, '48.7 %'],
  ['below zero', () => { const a = item('Minus', { costPriceMinor: 80 }); receive(a, 10, 77, '2026-12-01'); run('inventory_set_config', { allowNegativeStock: true, idempotencyKey: key() }); run('stock_move', { itemId: a, reason: 'issue', locationId: place(a), qty: 15, movedAt: '2026-12-02', allowNegative: true }); return a; }, null],
  ['no cost at all', () => { const a = item('Unbekannt'); free(a, 100); return a; }, null],
  ['a part issued of goods without a cost', () => { const a = item('Halb'); free(a, 100); issue(a, 60); return a; }, null],
  ['some goods without a cost', () => { const a = item('Gemischt'); receive(a, 10, 120, '2026-12-01'); free(a, 5); return a; }, '20.0 %'],
  ['a service', () => item('Montage', { kind: 'service', stockType: 'not_stocked', unit: 'hour', costPriceMinor: 90 }), '40.0 %'],
  ['sold under its cost', () => item('Verlust', { costPriceMinor: 200 }), '\u221233.3 %'],
  ['first in first out, with sales', () => {
    const a = item('Fifo');
    run('inventory_valuation_set_item_method', { itemId: a, method: 'fifo', effectiveFrom: '2026-01-01', idempotencyKey: key() });
    receive(a, 10, 77, '2026-12-01');
    receive(a, 10, 90, '2026-12-03');
    sell(a, 3, 2000);
    return a;
  }, null],
  ['a standard cost of its own', () => { const a = item('Fest', { costPriceMinor: 80 }); receive(a, 100, 78, '2026-12-01'); standard(); run('inventory_valuation_set_item_method', { itemId: a, method: 'standard_cost', standardCostMinor: 90, effectiveFrom: '2026-12-20', idempotencyKey: key() }); return a; }, '40.0 %'],
  ['sold out, with a standard cost', () => { const a = item('Fest weg'); receive(a, 10, 78, '2026-12-01'); issue(a, 10); standard(); run('inventory_valuation_set_item_method', { itemId: a, method: 'standard_cost', standardCostMinor: 90, effectiveFrom: '2026-12-20', idempotencyKey: key() }); return a; }, '40.0 %'],
  ['sold out, without a standard', () => { const a = item('Weg ohne Standard', { costPriceMinor: 80 }); receive(a, 10, 78, '2026-12-01'); issue(a, 10); standard(); return a; }, null],
  ['at standard cost, without a standard', () => { const a = item('Ohne Standard', { costPriceMinor: 80 }); receive(a, 100, 78, '2026-12-01'); standard(); return a; }, '46.7 %'],
];
const text = (el: Element | null | undefined): string => (el?.textContent ?? '').trim();
const box = (name: string): Record<string, string> => {
  const at = screen.getByRole('group', { name });
  const facts = Object.fromEntries(Array.from(at.querySelectorAll('dl > div')).map((d) => [text(d.querySelector('dt')), text(d.querySelector('dd'))]));
  const lines = Object.fromEntries(Array.from(at.querySelectorAll('tbody tr')).map((r) => [text(r.children[0]), Array.from(r.children).slice(1).map(text).join(' | ')]));
  return { ...facts, ...lines, off: Array.from(at.querySelectorAll('.ibx-none')).map(text).join(' ') };
};
const figure = (group: string, id: string): string[] | null => {
  const at = screen.getByRole('group', { name: group }).querySelector(`[data-figure="${id}"]`);
  return at === null ? null : Array.from(at.querySelectorAll('strong, small, span, b')).filter((x) => x.children.length === 0).map(text).concat(text(at));
};

it.each(KINDS)('%s: field, box and tab say one figure', async (_, make, margin) => {
  const id = make();
  const worth = run('inventory_valuation_preview', { itemIds: [id], asOf: '2026-12-23' }).items[0];
  const first = open(`/items/${id}`);
  await settle(1200);
  const [prices, sales, costs] = [box('Preise'), box('Verkauf'), box('Kosten')];
  fireEvent.click(screen.getByRole('button', { name: /^Felder/ }));
  await settle(200);
  fireEvent.click(screen.getByRole('button', { name: /^Preis und Verkauf/ }));
  const drawer = text(document.querySelector('aside, [role="complementary"], .docked-panel'));
  first.unmount();
  const [price, share] = (prices['Alle'] ?? '').split(' | ');

  open(`/items/${id}?tab=preise`);
  await settle(1000);
  const alle = text(Array.from(document.querySelectorAll('.ipage-tab tbody tr')).find((r) => text(r.children[0]) === 'Alle'));
  expect.soft(alle, 'price and margin: box and «Preise»').toBe(`Alle${price ?? ''}${share ?? ''}`);
  cleanup();

  open(`/items/${id}?tab=kosten`);
  await settle(1000);
  const tab = document.querySelector('.ipage-tab') as HTMLElement;
  if (margin !== null) expect.soft(share).toBe(margin);
  if (share !== undefined && share !== '–') expect.soft(drawer, 'margin: field').toContain(share);
  // What one cost: the same amount, and whether it is the last one.
  const cost = costs['Einstand'] ?? costs['Einstandspreis'];
  const amount = /[A-Z]{3} [\d.’']+/.exec(cost ?? '')?.[0];
  if (amount === undefined) expect.soft(text(tab)).toMatch(/Noch kein Einstand|darum kein Einstand|fehlt der Standardpreis|m ohne Einstand/);
  else expect.soft(text(tab), 'cost').toContain(amount);
  expect.soft(/zuletzt/.test(cost ?? ''), 'last cost').toBe(/zuletzt/.test(text(tab)));
  // What the stock is worth and what of it has no cost.
  if (costs['Lagerwert'] !== undefined) expect.soft(text(tab), 'worth').toContain(costs['Lagerwert']);
  const left = /^([\d.’']+) m ohne Einstand/.exec(costs.off ?? '')?.[1];
  if (left !== undefined) expect.soft(text(tab), 'without a cost: box and tab').toContain(`${left} m ohne Einstand`);
  expect.soft(Number(left ?? 0), 'never more than in stock').toBeLessThanOrEqual(Math.max(0, worth?.qtyOnHand ?? 0));
  if ((worth?.qtyOnHand ?? 0) < 0) expect.soft(costs['Lagerwert']).toBe('–');
  // A standard cost holds, it is not «zuletzt»; and it is missed only while goods stand there.
  if (worth?.method === 'standard_cost' && worth.unitCostMinor !== null) expect.soft(cost).not.toMatch(/zuletzt/);
  expect.soft(/fehlt der Standardpreis/.test(costs.off ?? ''), 'a missing standard is said').toBe(worth?.reason === 'missing_standard_cost' && worth.qtyOnHand !== 0);
  cleanup();

  open(`/items/${id}?tab=verkauf`);
  await settle(1000);
  const sold = figure('Zahlen zum Verkauf', 'margin-CHF');
  if (sales['Marge'] !== undefined && sales['Marge'] !== 'unbekannt') expect.soft(sold?.join(' '), 'sales margin').toContain(sales['Marge']);
  if (sales['Umsatz'] !== undefined) expect.soft(figure('Zahlen zum Verkauf', 'net-CHF'), 'turnover').toContain(sales['Umsatz']);
}, 30_000);
