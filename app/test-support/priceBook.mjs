/**
 * A small book for the page «Preise», on the REAL engine (root `dist/`, built first): its tests drive the page against it and its pictures
 * are taken from it. SYNTHETIC BY CONSTRUCTION: every company, item, number and price is invented.
 *
 * What it holds: a cable sold by the metre, the Bund of 25 m and the Palette of 1000 m, priced for a customer, for two groups (one by a
 * percent on the item's own price) and for an EUR customer, with quantity steps, a price that ended and one that comes; a set with its
 * discount; a service without a unit of its own; a draft without a price of its own that one customer has a price for, and an
 * archived customer who still has one.
 */
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DIST = `${resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'dist')}/`;
const load = createRequire(`${DIST}price-book.cjs`);

/** @param {{ location?: string, today?: string, empty?: boolean, units?: boolean }} [options] */
export function priceBook({ location = ':memory:', today = '2026-12-23', empty = false, units = true } = {}) {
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
  const done = (items = {}, customers = {}, lists = {}) => {
    now = `${today}T09:00:00.000Z`;
    return { deps, workspaceId, run, rest: (verb, input) => handleRest(verb, input, deps), items, customers, lists };
  };
  if (empty) return done();
  run('vat_configure', { method: 'effektiv', timing: 'soll', registered: true });
  if (units) run('settings_set', { key: 'items.units', value: 'on' });

  const contact = (name, segments = [], more = {}) => run('create_contact', { name, partyRole: 'customer', segments, ...more }).contact.id;
  const customers = {
    bau: contact('Muster Bau AG', ['Handwerk']),
    elektro: contact('Muster Elektro AG', ['Handwerk']),
    technik: contact('Beispiel Haustechnik GmbH', ['Partner', 'Handwerk']),
    import: contact('Beispiel Import SARL'),
    lang: contact('Muster Gebäudetechnik und Leitungsbau Ostschweiz Genossenschaft'),
    gone: contact('Altkunde Beispiel AG'),
  };
  run('create_contact', { name: 'Muster Kabel AG', partyRole: 'vendor' });

  const accounts = run('list_accounts').accounts;
  const goods = accounts.find((a) => a.number === '3200')?.id ?? accounts.find((a) => String(a.number).startsWith('32'))?.id;
  const item = (sku, name, price, more = {}) => run('create_item', { sku, name, defaultUnitPriceMinor: price, defaultTaxCode: 'UST81', kind: 'product', stockType: 'not_stocked', revenueAccountId: goods, ...more }).item.id;
  const items = {
    cable: item('K-3150', 'Kabel 3 × 1.5', 150, { unit: 'm', stockType: 'stocked', costPriceMinor: 80 }),
    wide: item('K-3250', 'Kabel 3 × 2.5', 240, { unit: 'm', costPriceMinor: 139 }),
    box: item('D-0080', 'Abzweigdose 80 mm', 420, { unit: 'piece', costPriceMinor: 190 }),
    switch: item('S-1100', 'Schalter Schema 0', 1180, { unit: 'piece' }),
    cutting: item('Z-0010', 'Zuschnitt', 12000, { kind: 'service' }),
    drum: item('T-0500', 'Kabeltrommel, Kupfer, 500 m', 123450, { unit: 'piece', costPriceMinor: 98000 }),
    set: item('P-0001', 'Set Installation', 0, { unit: 'piece' }),
    draft: item('E-0001', 'Entwurf Kabelkanal', 0, { unit: 'piece', costPriceMinor: 250 }),
  };
  if (units) {
    run('item_unit_set', { itemId: items.cable, unit: 'Bund', num: 25, den: 1 });
    run('item_unit_set', { itemId: items.cable, unit: 'Palette', num: 1000, den: 1 });
    run('update_item', { itemId: items.cable, patch: { unitSales: 'Bund' } });
  }
  run('update_item', { itemId: items.cable, patch: { priceGroup: 'Kabel' } });
  run('update_item', { itemId: items.wide, patch: { priceGroup: 'Kabel' } });
  run('item_components_set', { itemId: items.set, components: [{ itemId: items.box, quantityMilli: 2000 }, { itemId: items.switch, quantityMilli: 1000 }] });

  const list = (input) => run('price_lists_upsert', input).priceList.id;
  const price = (priceListId, itemId, priceMinor, validFrom, more = {}) => run('price_lists_set_price', { priceListId, itemId, priceMinor, validFrom, ...more });
  const lists = {
    bau: list({ name: 'Muster Bau AG', contactId: customers.bau }),
    handwerk: list({ name: 'Handwerk', segment: 'Handwerk' }),
    partner: list({ name: 'Partner', segment: 'Partner' }),
    import: list({ name: 'Import', contactId: customers.import }),
  };
  price(lists.bau, items.cable, 148, '2026-02-01');
  price(lists.bau, items.cable, 152, '2027-01-01');
  price(lists.handwerk, items.cable, 144, '2026-01-05');
  price(lists.handwerk, items.cable, 140, '2026-01-05', { minQtyMilli: 100000 });
  price(lists.handwerk, items.cable, 136, '2026-01-05', { minQtyMilli: 1000000 });
  price(lists.handwerk, items.box, 390, '2026-01-05', { validTo: '2026-11-30' });
  run('price_lists_set_group_price', { priceListId: lists.partner, priceGroup: 'Kabel', adjustBp: -800, validFrom: '2026-01-05' });
  price(lists.import, items.cable, 155, '2026-01-05', { currency: 'EUR' });

  // A draft nobody gave a price, except Muster Bau AG; and a customer who is archived with the price still in the book.
  run('update_item', { itemId: items.draft, patch: { status: 'draft' } });
  price(lists.bau, items.draft, 650, '2026-02-01');
  price(list({ name: 'Altkunde', contactId: customers.gone }), items.wide, 200, '2026-01-05');
  run('archive_contact', { contactId: customers.gone });

  if (units) {
    const winterthur = run('warehouse_create', { code: 'WIN', name: 'Winterthur', isDefault: true }).warehouse.id;
    const shelf = run('location_create', { warehouseId: winterthur, code: 'A3', name: 'Gestell A, Fach 3', locationType: 'bin' }).location.id;
    now = '2026-01-12T09:00:00.000Z';
    run('stock_move', { itemId: items.cable, reason: 'receipt', locationId: shelf, qty: 1500, unitCostMinor: 84, movedAt: '2026-01-12' });
  }
  return done(items, customers, lists);
}
