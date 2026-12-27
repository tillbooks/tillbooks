/** What «Kosten», «Preise» and «Verkauf» say, against what the engine booked. Invented data only. */
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { itemBook } from '../../../../test-support/itemBook.mjs';
import { S, figures, item, key, newBook, open, receive, run } from './engineBook';

beforeAll(() => void itemBook(), 90_000);
beforeEach(newBook);
afterEach(cleanup);
const settle = (ms = 500) => act(() => new Promise((r) => setTimeout(r, ms)));
const costTab = async () => { await waitFor(() => expect(document.querySelector('.ipage-tab dl')).not.toBeNull()); return document.querySelector('.ipage-tab dl')!.textContent!; };
const box = async (name: string) => (await screen.findByRole('group', { name })).querySelector('table,dl')?.textContent ?? '';

const soldBefore = () => {
  const deps = S.book.deps as { clock: unknown };
  const clock = deps.clock;
  deps.clock = { now: () => '2025-12-10T09:00:00.000Z' };
  const { document } = run('create_document', { type: 'invoice', contactId: S.book.customers[0], issueDate: '2025-12-10', dueDate: '2025-12-31', lines: [{ itemId: S.book.items.cable, description: 'x', quantityMilli: 60_000, unitPriceMinor: 150, taxCode: 'UST81' }] });
  run('issue_invoice', { invoiceId: document.id });
  deps.clock = clock;
  expect(run('item_sales_summary', { itemId: S.book.items.cable, period: 'all' }).items[0].quantityMilli).toBe(500_000);
};

describe('Kosten', () => {
  it('1 Rolle of 100 m at 79.55 is worth 79.55, not 100 × 0.80', async () => {
    run('settings_set', { key: 'purchasing.purchase_units', value: true });
    const a = item('Rolle');
    receive(a, 1, 7955, '2026-12-01', { purchaseUnit: 'Rolle', purchaseFactor: 100 });
    open(`/items/${a}?tab=kosten`);
    expect(await costTab()).toContain('CHF 79.55');
  });
  it('sold out: the first page and the tab say the same about the cost', async () => {
    const a = item('Weg');
    receive(a, 10, 77, '2026-12-01');
    run('stock_move', { itemId: a, reason: 'issue', locationId: run('inventory_balance_by_location', { itemId: a }).rows[0].locationId, qty: 10, movedAt: '2026-12-02' });
    const p = open(`/items/${a}`);
    await settle();
    const first = await box('Kosten');
    p.unmount();
    open(`/items/${a}?tab=kosten`);
    expect(first).toMatch(/0\.77.*zuletzt/);
    expect(await costTab()).toBe(first);
  });
});

describe('the box «Preise» on the first page against the engine', () => {
  it('an item priced per Bund (37.50 for 25 m) costs 1.50 je m', async () => {
    const a = item('Bund', { defaultUnitPriceMinor: 3750, costPriceMinor: 80 });
    run('item_unit_set', { itemId: a, unit: 'Bund', num: 25, den: 1 });
    run('update_item', { itemId: a, patch: { unitPrice: 'Bund' } });
    expect(run('price_explain', { itemId: a, quantityMilli: 1000 })).toMatchObject({ priceMinor: 150, unit: 'm' });
    open(`/items/${a}`);
    await settle();
    expect(await box('Preise')).toBe('WerCHF je mMargeAlle1.5046.7 %');
  });
  it('a set priced as the sum of its parts shows that sum', async () => {
    const part = item('Teil', { defaultUnitPriceMinor: 1000, stockType: 'not_stocked' });
    const set = item('Set', { defaultUnitPriceMinor: 9900, stockType: 'not_stocked', costPriceMinor: 700 });
    run('item_components_set', { itemId: set, components: [{ itemId: part, quantityMilli: 2000 }] });
    run('settings_set', { key: 'items.price.kit_mode', value: 'sum' });
    expect(run('price_explain', { itemId: set, quantityMilli: 1000 }).priceMinor).toBe(2000);
    open(`/items/${set}`);
    await settle();
    expect(await box('Preise')).toBe('WerCHF je mMargeAlle20.0065.0 %');
  });
  it('the margin is on what the goods cost, as in the box «Kosten» beside it and on the tab', async () => {
    const a = item('Getippt', { costPriceMinor: 80 });
    receive(a, 10, 120, '2026-12-01');
    const p = open(`/items/${a}?tab=preise`);
    expect(await screen.findByRole('row', { name: /Alle\s*1\.50\s*20\.0 %/ })).toBeInTheDocument();
    p.unmount();
    open(`/items/${a}`);
    await settle();
    expect(await box('Kosten')).toContain('CHF 1.20');
    expect(await box('Preise')).toBe('WerCHF je mMargeAlle1.5020.0 %');
  });
  it('a price through the price group of a list (10 % off) stands there too', async () => {
    const a = item('Gruppe', { defaultUnitPriceMinor: 1000 });
    run('update_item', { itemId: a, patch: { priceGroup: 'A' } });
    const l = run('price_lists_upsert', { name: 'Haustechnik', contactId: S.book.customers[1] }).priceList.id;
    run('price_lists_set_group_price', { priceListId: l, priceGroup: 'A', adjustBp: -1000, validFrom: '2026-01-01', idempotencyKey: key() });
    open(`/items/${a}`);
    await settle();
    expect(await box('Preise')).toContain('Muster Elektro AG9.00');
  });
});

describe('the box «Preise» and prices that are not for one unit today', () => {
  const list = (name: string, more: object, itemId: string) => {
    const contactId = run('create_contact', { name: `Beispiel ${name} AG`, partyRole: 'customer' }).contact.id;
    const priceListId = run('price_lists_upsert', { name, contactId }).priceList.id;
    run('price_lists_set_price', { priceListId, itemId, priceMinor: 100, currency: 'CHF', validFrom: '2026-01-01', idempotencyKey: key(), ...more });
  };
  it('a customer whose own price starts at 100 m, or next year, pays today what everybody pays: no row', async () => {
    const a = item('Später');
    list('Menge', { minQtyMilli: 100_000 }, a);
    list('Jahr', { validFrom: '2027-01-01' }, a);
    open(`/items/${a}`);
    await settle();
    expect(await box('Preise')).toBe('WerCHF je mAlle1.50');
  });
  it('a price in euros says so and gets no margin on a cost in francs', async () => {
    const a = item('Euro', { costPriceMinor: 80 });
    list('Euro', { currency: 'EUR' }, a);
    open(`/items/${a}`);
    await settle();
    expect(await box('Preise')).toContain('EUR 1.00–');
  });
});

describe('the same words on the first page and on the tab', () => {
  it('a margin says how many lines it leaves out', async () => {
    const real = run('item_sales_summary', { itemId: S.book.items.cable, period: 'business_year' });
    const items = real.items.map((x: { byCurrency: object[] }) => ({ ...x, byCurrency: x.byCurrency.map((c) => ({ ...c, uncostedLines: 2 })) }));
    S.between = (a) => (a === 'item_sales_summary' ? ({ status: 200, body: { ...real, items } } as never) : undefined);
    open(`/items/${S.book.items.cable}`);
    await settle();
    expect(await screen.findByText('2 Zeilen ohne Einstand')).toBeInTheDocument();
  });
  it('a customer put into the archive keeps the name beside the price', async () => {
    const id = S.book.customers[0];
    const { name } = run('get_contact', { contactId: id }).contact;
    run('archive_contact', { contactId: id });
    const p = open(`/items/${S.book.items.cable}`);
    await settle();
    expect(await box('Preise')).toContain(name);
    p.unmount();
    open(`/items/${S.book.items.cable}?tab=preise`);
    expect((await screen.findByRole('row', { name: new RegExp(name) })).textContent).toContain(name);
    expect(document.body.textContent).not.toContain('Unbekannter Kunde');
  });
});

describe('a question that is still open', () => {
  it('«Verkauf»: a new period never names the figures of the old one, also when its read fails', async () => {
    soldBefore();
    S.between = (a, i) => (a === 'item_sales_summary' && i.period === 'all' ? ({ status: 503, body: { ok: false, error: 'store_busy' } } as never) : undefined);
    open(`/items/${S.book.items.cable}?tab=verkauf`);
    expect((await figures('Zahlen zum Verkauf'))[0]).toBe('Verkauft440 mseit 01.01.2026');
    fireEvent.click(screen.getByRole('button', { name: 'Ansicht anpassen' }));
    fireEvent.click(await screen.findByRole('radio', { name: 'Alles' }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Zahlen zum Verkauf' })).toBeNull();
  });
  it('«Verkauf»: nor while the read of the new period is still on its way', async () => {
    let asked = 0;
    S.between = (a, i) => {
      if (a !== 'item_sales_summary' || i.period !== 'all') return undefined;
      asked += 1;
      return new Promise<void>(() => {});
    };
    soldBefore();
    open(`/items/${S.book.items.cable}?tab=verkauf`);
    expect((await figures('Zahlen zum Verkauf'))[0]).toBe('Verkauft440 mseit 01.01.2026');
    fireEvent.click(screen.getByRole('button', { name: 'Ansicht anpassen' }));
    fireEvent.click(await screen.findByRole('radio', { name: 'Alles' }));
    await settle(800);
    expect(asked).toBeGreaterThan(0);
    expect(Array.from(document.querySelectorAll('[data-figure="sold"]')).map((f) => f.textContent)).not.toContain('Verkauft440 minsgesamt');
  });
});
