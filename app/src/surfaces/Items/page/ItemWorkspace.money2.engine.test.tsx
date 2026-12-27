/** What critic 9 found on `0f7082a9e0`: each test books on the real engine and says what the page should say. Invented data only. */
import { act, cleanup } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import { itemBook } from '../../../../test-support/itemBook.mjs';
import { S, figures, item, newBook, open, receive, run } from './engineBook';

beforeAll(() => void itemBook(), 90_000);
beforeEach(newBook);
afterEach(cleanup);
const settle = (ms = 900) => act(() => new Promise((r) => setTimeout(r, ms)));
const place = (itemId: string) => run('inventory_balance_by_location', { itemId }).rows[0].locationId;
const costTab = () => document.querySelector('.ipage-tab')!.textContent!;

it('two Bund of 25 m sold are 50 m, not 2 m, and cost 40.00, not 1.60', async () => {
  const id = S.book.items.cable;
  const { document } = run('create_document', { type: 'invoice', contactId: S.book.customers[0], issueDate: '2026-12-10', dueDate: '2026-12-31', lines: [{ itemId: id, description: 'x', quantityMilli: 2000, unit: 'Bund', unitPriceMinor: 3700, taxCode: 'UST81' }] });
  run('issue_invoice', { invoiceId: document.id });
  open(`/items/${id}?tab=verkauf`);
  const f = (await figures('Zahlen zum Verkauf')).join(' ; ');
  // 440 m before, turnover 660.00 + 74.00, cost 352.00 + 40.00.
  expect.soft(f).not.toContain('Verkauft442 m');
  expect.soft(f).not.toContain('CHF 380.40');
});

it('100 m whose cost nobody knows: no stock value of CHF 0.00 without a word that they are left out', async () => {
  const a = item('Ohne');
  run('stock_move', { itemId: a, reason: 'receipt', locationId: run('location_list', {}).locations[0].id, qty: 100, movedAt: '2026-12-02' });
  expect(run('inventory_valuation_preview', { itemIds: [a] }).items[0]).toMatchObject({ uncostedQty: 100, unitCostMinor: null });
  open(`/items/${a}?tab=kosten`);
  await settle();
  expect(costTab()).toContain('100 m ohne Einstand');
  expect(costTab()).not.toContain('CHF 0.00');
});

it('goods booked for January are not in stock today: 10 m at 0.78, as «Lager» says', async () => {
  const a = item('Januar');
  receive(a, 10, 78, '2026-12-01');
  run('stock_move', { itemId: a, reason: 'receipt', locationId: place(a), qty: 90, unitCostMinor: 200, movedAt: '2027-01-15' });
  expect(run('item_stock', { itemId: a }).figures[0]).toMatchObject({ key: 'on_hand', qty: 10 });
  expect(run('inventory_valuation_preview', { itemIds: [a], asOf: '2026-12-23' }).items[0]).toMatchObject({ qtyOnHand: 10, unitCostMinor: 78 });
  open(`/items/${a}?tab=kosten`);
  await settle();
  expect(costTab()).toContain('CHF 0.78');
  expect(costTab()).toContain('CHF 7.80');
});

it('sold in euros: a cost of CHF 1.60 is taken off as the EUR 1.68 it was that day', async () => {
  run('record_exchange_rate', { baseCurrency: 'EUR', quoteCurrency: 'CHF', rate: '0.9500', asOf: '2026-12-22', method: 'daily' });
  const a = item('Euro', { costPriceMinor: 80 });
  const { document } = run('create_document', { type: 'invoice', contactId: S.book.customers[0], currency: 'EUR', issueDate: '2026-12-10', dueDate: '2026-12-31', lines: [{ itemId: a, description: 'x', quantityMilli: 2000, unitPriceMinor: 100, taxCode: 'UST81' }] });
  run('issue_invoice', { invoiceId: document.id });
  open(`/items/${a}?tab=verkauf`);
  const f = (await figures('Zahlen zum Verkauf')).join(' ; ');
  expect(f).toContain('EUR 0.32');
  expect(f).toContain('16.0 %');
});

it('«Kosten» when the right could not be read (the store is in use): no cost and no margin', async () => {
  S.between = (x) => (x === 'whoami' ? ({ status: 503, body: { ok: false, error: 'store_busy', retryable: true } } as never) : undefined);
  open(`/items/${S.book.items.cable}?tab=kosten`);
  await settle();
  await settle();
  expect(costTab()).not.toMatch(/Einstand\b|Lagerwert|0\.80|%/);
});
