/**
 * A small book for the item page, on the REAL engine (root `dist/`, built first): its tests drive the page against it and its pictures are
 * taken from it. SYNTHETIC BY CONSTRUCTION: every company, item, number and price is invented; the barcodes are of the range
 * GS1 keeps for use inside a company (2...).
 */
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DIST = `${resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'dist')}/`;
const load = createRequire(`${DIST}item-book.cjs`);

/** Whether the engine calls this verb a write, by its own list. */
export const isWrite = (verb) => load(`${DIST}api/registry.js`).getAction(verb)?.kind === 'write';

/** The page asks for the day it is: a book that stood still would call what is booked today goods of tomorrow. */
const ZURICH = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Zurich' });

/** @param {{ location?: string, today?: string }} [options] */
export function itemBook({ location = ':memory:', today = ZURICH.format(new Date()) } = {}) {
  const { SqliteStore } = load(`${DIST}core/store/sqlite-store.js`);
  const { sequenceIdGen } = load(`${DIST}core/ids.js`);
  const { handleRest } = load(`${DIST}api/rest.js`);
  let now = '2025-11-03T09:00:00.000Z';
  const clock = { now: () => now };
  const deps = { store: new SqliteStore({ location, clock }), clock, ids: sequenceIdGen(), actor: 'user_1' };
  let n = 0;
  /** One public verb; a refusal stops the build of the book. */
  const call = (verb, input = {}) => {
    const { body } = handleRest(verb, { idempotencyKey: `book:${(n += 1)}`, ...input }, deps);
    if (body.ok === false) throw new Error(`${verb}: ${JSON.stringify(body)}`);
    return body;
  };
  const { workspaceId } = call('create_workspace', { name: 'Muster Elektrohandel GmbH' });
  const run = (verb, input = {}) => call(verb, { workspaceId, ...input });
  run('vat_configure', { method: 'effektiv', timing: 'soll', registered: true });
  for (const [key, value] of [['items.units', 'on'], ['items.site_records', 'on'], ['purchasing.price_breaks', 'on'], ['purchasing.price_valid_to', 'on'], ['invoices.issue_without_payment_part', 'allow']]) run('settings_set', { key, value });

  const contact = (name, partyRole) => run('create_contact', { name, partyRole }).contact.id;
  const suppliers = ['Muster Kabel AG', 'Beispiel Draht GmbH', 'Kabelwerk Demo AG'].map((x) => contact(x, 'vendor'));
  const customers = ['Muster Bau AG', 'Muster Elektro AG', 'Beispiel Haustechnik GmbH'].map((x) => contact(x, 'customer'));
  const category = (name) => run('item_categories_upsert', { name }).category.id;
  const cables = category('Kabel und Leitungen');
  const material = category('Installationsmaterial');

  const winterthur = run('warehouse_create', { code: 'WIN', name: 'Winterthur', isDefault: true }).warehouse.id;
  const chur = run('warehouse_create', { code: 'CHU', name: 'Chur' }).warehouse.id;
  const place = (warehouseId, code, name) => run('location_create', { warehouseId, code, name, locationType: 'bin' }).location.id;
  const shelf = place(winterthur, 'A3', 'Gestell A, Fach 3');
  const back = place(chur, 'B1', 'Gestell B, Fach 1');

  const accounts = run('list_accounts').accounts;
  const goods = accounts.find((a) => a.number === '3200')?.id ?? accounts.find((a) => String(a.number).startsWith('32'))?.id;
  const item = (sku, name, price, more = {}) => run('create_item', { sku, name, defaultUnitPriceMinor: price, defaultTaxCode: 'UST81', kind: 'product', unit: 'm', categoryId: cables, stockType: 'stocked', revenueAccountId: goods, ...more }).item.id;
  item('K-3075', 'Kabel 3 × 0.75', 95, { costPriceMinor: 52 });
  const cable = item('K-3150', 'Kabel 3 × 1.5', 150, { costPriceMinor: 80, reorderPointQty: 60, description: 'Installationskabel, drei Adern, grau, Meterware', note: 'Trommel beim Zuschneiden nicht drehen' });
  item('K-3250', 'Kabel 3 × 2.5', 240, { costPriceMinor: 139 });
  const box = item('D-0080', 'Abzweigdose 80 mm', 420, { unit: 'piece', categoryId: material, costPriceMinor: 190 });
  item('D-0081', 'Abzweigdose 80 mm, weiss', 450, { unit: undefined, variantOfId: box, kind: undefined, categoryId: undefined, stockType: undefined, defaultTaxCode: undefined, revenueAccountId: undefined });
  const service = item('S-0010', 'Zuschnitt', 12000, { kind: 'service', unit: 'hour', categoryId: undefined, stockType: 'not_stocked' });
  const draft = item(undefined, 'Kabelkanal 40 × 60', 0, { status: 'draft', categoryId: undefined, defaultTaxCode: undefined, revenueAccountId: undefined, stockType: 'not_stocked' });

  run('item_unit_set', { itemId: cable, unit: 'Bund', num: 25, den: 1, gtin: '2000000000015' });
  run('item_unit_set', { itemId: cable, unit: 'Palette', num: 1000, den: 1 });
  run('item_site_set', { itemId: cable, warehouseId: winterthur, defaultLocationId: shelf });

  const buy = (supplierContactId, priceRappen, more) => run('supplier_price_upsert', { supplierContactId, itemId: cable, priceRappen, currency: 'CHF', validFrom: '2026-01-05', ...more });
  buy(suppliers[0], 84, { supplierSku: 'MK-1503', leadTimeDays: 14 });
  buy(suppliers[1], 76, { supplierSku: '88-315', leadTimeDays: 21 });
  buy(suppliers[2], 91, { validFrom: '2025-11-03', validTo: '2026-06-30' });
  run('supplier_price_rank_set', { itemId: cable, supplierContactIds: suppliers.slice(0, 2) });

  const list = (input) => run('price_lists_upsert', input).priceList.id;
  const price = (priceListId, priceMinor) => run('price_lists_set_price', { priceListId, itemId: cable, priceMinor, validFrom: '2026-01-05' });
  price(list({ name: 'Handwerk', segment: 'handwerk' }), 144);
  price(list({ name: 'Muster Bau AG', contactId: customers[0] }), 148);
  price(list({ name: 'Beispiel Haustechnik GmbH', contactId: customers[2] }), 142);

  const move = (locationId, qty, unitCostMinor) => run('stock_move', { itemId: cable, reason: 'receipt', locationId, qty, unitCostMinor, movedAt: '2026-01-12' });
  now = '2026-01-12T09:00:00.000Z';
  move(shelf, 83, 80);
  move(back, 32, 80);

  const sell = (contactId, metres, date) => {
    now = `${date}T09:00:00.000Z`;
    const { document } = run('create_document', { type: 'invoice', contactId, issueDate: date, dueDate: date, lines: [{ itemId: cable, description: 'Kabel 3 × 1.5', quantityMilli: metres * 1000, unitPriceMinor: 150, taxCode: 'UST81' }] });
    run('issue_invoice', { invoiceId: document.id });
  };
  sell(customers[1], 260, '2026-03-16');
  sell(customers[0], 120, '2026-05-11');
  sell(customers[2], 60, '2026-09-07');
  const at = (day) => {
    now = `${day}T09:00:00.000Z`;
  };
  at(today);
  return { deps, workspaceId, run, at, rest: (verb, input) => handleRest(verb, input, deps), items: { cable, box, service, draft }, suppliers, customers };
}
