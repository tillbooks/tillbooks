/**
 * D00 US-D00.80 (P7, the rebuild of 23.12.2026): IS WHAT `item_answer` STATES TRUE, AND IS IT ALL? Many invented books with drawn settings, and in each
 * many items with drawn stock, costs, orders and sales. The rows of every answer are worked out again here, all of them, from the verbs that own
 * the figures, and, where money is said, from the log of what this test itself booked. A row too few fails as one too many does, and so does a
 * key that never turned up.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setImmediate as turn } from 'node:timers/promises';

import { itemBook } from '../../app/test-support/itemBook.mjs';
import { ITEM_STATED, ITEM_STATEMENTS } from '../../dist/core/agent/itemStatements.js';
import { movesInRows } from '../../dist/core/sales/itemUnitMovesRows.js';

const TODAY = '2026-12-23';
const BUNDLE = 25;
/** Numbers that are drawn, and the same in every run. */
function dice(seed) {
  let s = seed >>> 0;
  const next = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let x = Math.imul(s ^ (s >>> 15), 1 | s);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
  const int = (a, b) => a + Math.floor(next() * (b - a + 1));
  return { int, chance: (p) => next() < p, pick: (list) => list[int(0, list.length - 1)] };
}

/** What a euro cost the company on the days of this test. */
const RATES = { '2025-06-01': '0.9700', '2026-06-01': '0.9400', [TODAY]: '0.9150' };

/** Eight kinds of book: the switches that change what an answer means. */
function bookOf(n) {
  const b = itemBook({ today: TODAY });
  const on = (bit) => (n >> bit) % 2 === 1;
  const set = (key, value) => b.run('settings_set', { key, value });
  set('stock.reservation', on(0) ? 'off' : 'order_confirmed');
  set('purchasing.reorder_by_location', on(1));
  set('purchasing.buy_on_order', on(2));
  set('purchasing.purchase_units', true);
  set('purchasing.reorder_to_max', on(1));
  set('purchasing.line_places', !on(0));
  if (on(2)) set('purchasing.reorder_safety_stock', 'in_point');
  if (n % 2 === 0) b.run('inventory_set_config', { allowNegativeStock: true });
  for (const [asOf, rate] of Object.entries(RATES)) b.run('record_exchange_rate', { baseCurrency: 'EUR', rate, asOf, source: 'manual' });
  if (n === 5) set('items.site_records', 'off');
  if (n % 3 === 1) b.run('inventory_valuation_set_default', { method: 'fifo', effectiveFrom: '2025-01-01', forceRevaluation: true, reason: 'Test' });
  if (n % 3 === 2) {
    b.run('inventory_valuation_method_set_enabled', { method: 'standard_cost', enabled: true });
    b.run('inventory_valuation_set_default', { method: 'standard_cost', effectiveFrom: '2025-01-01', forceRevaluation: true, reason: 'Test' });
  }
  const warehouse = b.run('warehouse_list').warehouses[0].id;
  const places = [0, 1].map((i) => b.run('location_create', { warehouseId: warehouse, code: `T${i}`, name: `Testfach ${i}`, locationType: 'bin' }).location.id);
  // A second warehouse, which may plan the item by itself or be forbidden to buy it.
  const second = b.run('warehouse_create', { name: 'Testlager Süd', code: 'TS' }).warehouse.id;
  // A third one that is archived later on; nothing lies in it, or it could not be.
  const third = b.run('warehouse_create', { name: 'Testlager Alt', code: 'TA' }).warehouse.id;
  // A fourth one without any place.
  const bare = b.run('warehouse_create', { name: 'Testlager Leer', code: 'TL' }).warehouse.id;
  // A place outside every warehouse stands in no list.
  places.push(b.run('stock_location_upsert', { name: 'Testhof' }).location.id);
  places.push(b.run('location_create', { warehouseId: second, code: 'S0', name: 'Südfach 0', locationType: 'bin' }).location.id);
  b.run('location_create', { warehouseId: third, code: 'A0', name: 'Altfach 0', locationType: 'bin' });
  // One shared category with more items than an answer names.
  const shared = b.run('item_categories_upsert', { name: 'Kategorie gross' }).category.id;
  for (let i = 0; i < 21 && n === 0; i += 1) b.run('create_item', { sku: `G-${i}`, name: `Grossware ${i}`, unit: 'm', stockType: 'stocked', kind: 'product', defaultTaxCode: 'UST81', defaultUnitPriceMinor: 100, categoryId: shared });
  return { ...b, linePlaces: !on(0), shared, places, warehouse, second, third, bare, standard: n % 3 === 2, method: ['weighted_average', 'fifo', 'standard_cost'][n % 3] };
}

/** One item with a drawn life; `log` holds what was booked, as this test knows it. */
function lifeOf(b, d, nr) {
  const log = { units: [], moves: [], standard: null, sales: [], prices: [], orders: [] };
  const attempt = (verb, input) => {
    log.last = b.rest(verb, { workspaceId: b.workspaceId, idempotencyKey: `life:${nr}:${(log.n = (log.n ?? 0) + 1)}`, ...input }).body;
    return log.last.ok ? log.last : null;
  };
  const must = (verb, input) => {
    const r = attempt(verb, input);
    assert.ok(r, `${verb} ${JSON.stringify(input)}: ${JSON.stringify(log.last)}`);
    return r;
  };
  const typed = d.chance(0.6) ? d.int(1, 900) : null;
  const category = d.pick([undefined, undefined, 'own', 'shared']);
  const categoryId = category === 'own' ? must('item_categories_upsert', { name: `Kategorie ${nr}` }).category.id : category === 'shared' ? b.shared : undefined;
  const draft = d.chance(0.1);
  const stocked = !d.chance(0.08);
  const itemId = must('create_item', {
    sku: `T-${nr}`, name: `Testware ${nr}`, unit: 'm', stockType: stocked ? 'stocked' : 'not_stocked', kind: 'product', defaultTaxCode: 'UST81', categoryId, defaultUnitPriceMinor: draft ? 0 : d.int(1, 2000), ...(d.chance(0.15) ? { currency: 'EUR' } : {}),
    ...(draft ? { status: 'draft' } : {}), ...(typed === null ? {} : { costPriceMinor: typed }), ...(d.chance(0.6) ? { reorderPointQty: d.int(1, 120) } : {}),
  }).item.id;
  must('item_unit_set', { itemId, unit: 'Bund', num: BUNDLE, den: 1 });
  log.units.push({ unit: 'Bund', first: { num: BUNDLE, den: 1 }, days: [] });
  const lots = stocked && d.chance(0.3) ? [0, 1].map((i) => ({ i })) : null;
  if (lots !== null) {
    must('item_set_tracking_mode', { itemId, mode: 'lot' });
    for (const l of lots) l.id = must('lot_create', { itemId, number: `L${nr}-${l.i}` }).lot.id;
  }
  if (stocked && b.standard && d.chance(0.5)) {
    log.standard = d.int(1, 700);
    must('inventory_valuation_set_item_method', { itemId, method: 'standard_cost', standardCostMinor: log.standard, effectiveFrom: '2025-01-01', forceRevaluation: true, reason: 'Test' });
  }
  // Planned for next year already: today's answer must not know it.
  if (stocked && d.chance(0.2)) {
    if (b.standard) attempt('inventory_valuation_set_item_method', { itemId, method: 'standard_cost', standardCostMinor: d.int(701, 900), effectiveFrom: '2027-01-01', forceRevaluation: true, reason: 'Test' });
    else must('inventory_valuation_set_item_method', { itemId, method: b.method === 'fifo' ? 'weighted_average' : 'fifo', effectiveFrom: '2027-01-01', forceRevaluation: true, reason: 'Test' });
  }
  const cost = d.pick(['none', 'all', 'all', 'some']);
  // Screws and washers: a fraction of a coin each, on average.
  const cheap = d.chance(0.12);
  for (let i = stocked ? d.int(0, 5) : 0; i > 0; i -= 1) {
    const issue = d.chance(0.35);
    const unitCostMinor = !issue && (cost === 'all' || (cost === 'some' && d.chance(0.5))) ? (cheap ? d.pick([0, 0, 1]) : d.int(0, 800)) : undefined;
    const move = { itemId, reason: issue ? 'issue' : 'receipt', qty: d.int(1, 60), locationId: d.pick(b.places), movedAt: d.pick(['2026-02-01', '2026-05-01', '2026-08-01', '2026-11-01', '2027-02-01']), unitCostMinor, allowNegative: true, ...(lots === null ? {} : { lotId: d.pick(lots).id }) };
    // A receipt without a cost of its own takes the cost typed at the item.
    if (attempt('stock_move', move) !== null) log.moves.push({ ...move, qty: issue ? -move.qty : move.qty, unitCostMinor: unitCostMinor ?? typed ?? undefined });
  }
  // Goods go from one place to another, with what they cost.
  if (lots === null && stocked && d.chance(0.25)) {
    const [from, to] = d.chance(0.5) ? [b.places[0], b.places[1]] : [b.places[1], b.places[0]];
    const [qty, movedAt] = [d.int(1, 30), d.pick(['2026-06-01', '2026-12-01'])];
    if (attempt('inventory_transfer', { itemId, fromLocationId: from, toLocationId: to, qty, effectiveDate: movedAt }) !== null) log.moves.push({ locationId: from, qty: -qty, movedAt, to }, { locationId: to, qty, movedAt, from });
  }
  // Sold out to the last piece, everywhere.
  if (lots === null && stocked && d.chance(0.2)) for (const locationId of b.places) {
    const qty = sumOf(log.moves.filter((m) => m.locationId === locationId && m.movedAt <= TODAY));
    const move = { itemId, reason: 'issue', qty, locationId, movedAt: TODAY };
    if (qty > 0 && attempt('stock_move', move) !== null) log.moves.push({ ...move, qty: -qty });
  }
  if (lots !== null && attempt('lot_set_status', { lotId: lots[0].id, status: 'held' }) !== null) log.held = lots[0].id;
  for (const [i, supplier] of b.suppliers.entries()) {
    if (!d.chance(0.45)) continue;
    const pack = d.chance(0.5) ? { purchaseUnit: 'Rolle', purchaseFactor: d.pick([10, 25, 200]) } : {};
    const currency = i === 2 && d.chance(0.3) ? 'EUR' : 'CHF';
    // One price from one unit on, one from a quantity, one of them, or one that is not valid today.
    const which = d.pick([['one'], ['one'], ['one', 'many'], ['one', 'many'], ['many'], ['ended'], ['later']]);
    for (const w of which) {
      const row = {
        supplierContactId: supplier, itemId, priceRappen: w === 'many' ? d.pick([40, 50]) : d.pick([50, 50, 75]), currency, validFrom: w === 'later' ? '2027-01-01' : '2026-01-01', ...(w === 'ended' ? { validTo: '2026-12-22' } : w !== 'later' && d.chance(0.2) ? { validTo: TODAY } : {}),
        ...(d.chance(0.6) ? { leadTimeDays: d.int(0, 6) * 5 } : {}), ...(w === 'many' ? { minQty: d.pick([2, 100]) } : {}), ...pack,
      };
      must('supplier_price_upsert', row);
      if (w === 'one' || w === 'many') log.prices.push({ ...row, start: (row.minQty ?? 1) * (w === 'many' ? (row.purchaseFactor ?? 1) : 1) });
    }
  }
  for (let i = d.int(0, 2); i > 0 && !draft; i -= 1) {
    const o = must('sales_order_create', { contactId: d.pick(b.customers), ...(d.chance(0.5) ? { expectedOn: '2027-01-15' } : {}), lines: [{ itemId, quantityMilli: d.int(1, 40) * 1000, unitPriceMinor: 500 }] });
    attempt('sales_order_confirm', { salesOrderId: o.salesOrder.id });
  }
  for (let i = d.int(0, 2); i > 0 && !draft; i -= 1) {
    // Everything here in main units: `factor` pieces to a carton, `qty` what is still to come.
    const count = d.int(1, 50);
    const factor = d.pick([1, 1, 12]);
    const order = { qty: count * factor, waiting: 0, state: 'draft', place: b.linePlaces && d.chance(0.4) ? d.pick(b.places) : null };
    log.orders.push(order);
    const { poId } = must('po_upsert', { supplierContactId: d.pick(b.suppliers), ...(d.chance(0.7) ? { expectedOn: d.pick(['2026-12-01', TODAY, '2027-01-20']) } : {}), lines: [{ itemId, qty: count, unitPriceRappen: 60 * factor, ...(factor === 1 ? {} : { purchaseUnit: 'Karton', purchaseFactor: factor }), ...(order.place === null ? {} : { locationId: order.place }) }] });
    if (!d.chance(0.6)) continue;
    must('po_send', { poId });
    order.state = 'sent';
    if (lots !== null || !stocked || !d.chance(0.4)) continue;
    const poLineId = b.rest('po_get', { workspaceId: b.workspaceId, poId }).body.lines[0].id;
    const locationId = order.place ?? b.places[0];
    const receive = (n, inspectionStatus, post) => {
      const gr = must('goods_receipt_create', { poId, receivedAt: TODAY, defaultLocationId: locationId }).goodsReceipt;
      must('goods_receipt_upsert_lines', { grId: gr.id, ops: [{ op: 'add', poLineId, qty: n, inspectionStatus }] });
      return post && attempt('goods_receipt_post', { grId: gr.id }) !== null;
    };
    // Some of it taken in without an inspection: on the shelf, and no longer to come.
    const taken = count > 2 && d.chance(0.4) ? d.int(1, count - 2) : 0;
    if (taken > 0 && receive(taken, 'none', true)) {
      order.qty -= taken * factor;
      log.moves.push({ itemId, reason: 'receipt', qty: taken * factor, locationId, movedAt: TODAY, unitCostMinor: 60 });
    }
    const left = order.qty / factor;
    // A receipt nobody has posted yet changes nothing.
    if (d.chance(0.3)) receive(1, 'pending', false);
    else {
      const waiting = d.pick([1, left, left + 2]);
      if (receive(waiting, 'pending', true)) order.waiting = waiting * factor;
    }
    // Called off or closed while the goods still wait for their inspection.
    const end = d.pick([null, null, 'po_close_short', 'po_cancel']);
    if (end !== null && attempt(end, { poId }) !== null) order.state = 'over';
  }
  if (d.chance(0.6)) attempt('reorder_policy_set', { itemId, locationId: b.places[0], reorderPointQty: d.int(1, 90), ...(d.chance(0.5) ? { maxQty: d.int(100, 150) } : {}) });
  if (d.chance(0.6)) attempt('reorder_policy_set', { itemId, locationId: b.places[2], reorderPointQty: d.int(1, 90) });
  if (d.chance(0.3)) attempt('reorder_policy_set', { itemId, dismissedUntil: d.pick(['2027-01-31', '2027-01-31', '2026-12-01']) });
  if (d.chance(0.3)) attempt('reorder_policy_set', { itemId, maxQty: d.int(130, 200), orderMultiple: d.pick([5, 12]) });
  if (d.chance(0.2)) attempt('reorder_policy_set', { itemId, buyOnOrder: true });
  if (d.chance(0.4)) attempt('item_site_set', { itemId, warehouseId: b.warehouse, defaultLocationId: b.places[1] });
  // The warehouse plans the item by its own values, beside the yard outside it.
  if (d.chance(0.4)) attempt('item_site_set', { itemId, warehouseId: b.warehouse, ...(d.chance(0.7) ? { reorderPointQty: d.int(0, 90) } : {}), ...(d.chance(0.5) ? { safetyStockQty: d.int(0, 30) } : {}), ...(d.chance(0.3) ? { minOrderQty: d.int(1, 60) } : {}) });
  if (d.chance(0.4)) attempt('item_site_set', { itemId, warehouseId: b.second, reorderPointQty: d.pick([0, 20, 70]), ...(d.chance(0.4) ? { purchaseBlock: 'refuse' } : {}), ...(d.chance(0.25) ? { stockType: 'not_kept' } : {}), ...(d.chance(0.4) ? { safetyStockQty: d.int(0, 90) } : {}) });
  if (d.chance(0.3)) attempt('item_site_set', { itemId, warehouseId: d.pick([b.warehouse, b.second]), leadTimeDays: d.int(1, 9) });
  if (d.chance(0.3)) attempt('item_site_set', { itemId, warehouseId: b.third, reorderPointQty: 20, leadTimeDays: 3 });
  if (d.chance(0.15)) attempt('item_site_set', { itemId, warehouseId: b.bare, reorderPointQty: 20 });
  for (let i = d.pick([0, 1, 1, 2, 3]); i > 0 && !draft; i -= 1) {
    // The line keeps the cost the item has that day.
    const costNow = d.chance(0.6) ? d.int(1, 900) : null;
    must('update_item', { itemId, patch: { costPriceMinor: costNow } });
    const bundle = d.chance(0.25);
    const day = d.pick(['2025-06-01', '2026-06-01', '2026-06-01']);
    // `qty` as on the line; a cost is per metre and in francs, whatever the line and the invoice are in.
    const sale = { currency: d.chance(0.25) ? 'EUR' : 'CHF', qty: d.int(1, 9), factor: bundle ? BUNDLE : 1, price: d.pick([0, 0, 300, 7000]), cost: costNow, day };
    // Sold at what it cost: a margin of nothing is a figure.
    if (costNow !== null && !bundle && sale.currency === 'CHF' && d.chance(0.3)) sale.price = costNow;
    const doc = attempt('create_document', { type: 'invoice', contactId: d.pick(b.customers), issueDate: day, dueDate: day, currency: sale.currency, lines: [{ itemId, description: 'Testware', quantityMilli: sale.qty * 1000, unitPriceMinor: sale.price, taxCode: 'UST81', ...(bundle ? { unit: 'Bund' } : {}) }, { description: 'Arbeit', quantityMilli: 1000, unitPriceMinor: 5000, taxCode: 'UST81' }] });
    // An invoice bears the day it is issued on.
    b.at(day);
    const sent = doc === null ? null : attempt('issue_invoice', { invoiceId: doc.document.id });
    b.at(TODAY);
    if (sent === null) continue;
    assert.equal(sent.document.issueDate, day);
    if (sale.currency === 'EUR') assert.equal(Number((sale.rate = RATES[day])), Number(sent.document.fxRate));
    log.sales.push(sale);
    if (!d.chance(0.3)) continue;
    const back = attempt('create_credit_note', { fromInvoiceId: doc.document.id });
    if (back === null) continue;
    const issued = attempt('issue_credit_note', { creditNoteId: back.document.id });
    if (issued !== null) log.sales.push({ ...sale, qty: -sale.qty, day: issued.document.issueDate, rate: issued.document.fxRate });
  }
  if (d.chance(0.07)) attempt('archive_item', { itemId });
  // Units of its own dice, so the lives above stay as they were drawn. The size it began with, and sizes from days that are over, today and to come.
  const u = dice(700_000 + Number(nr));
  for (const unit of ['Karton', 'Drittel']) {
    if (!u.chance(0.5)) continue;
    const size = () => (unit === 'Drittel' ? { num: u.pick([1, 2, 4]), den: 3 } : { num: u.int(2, 60), den: 1 });
    const first = size();
    if (attempt('item_unit_set', { itemId, unit, ...first }) === null) continue;
    const days = [];
    for (const day of ['2026-03-01', TODAY, '2027-02-01', '2027-07-01']) {
      const next = size();
      if (u.chance(0.4) && attempt('item_unit_set', { itemId, unit, ...next, validFrom: day, reason: 'neu gepackt' }) !== null) days.push({ day, size: next });
    }
    log.units.push({ unit, first, days });
  }
  return { itemId, log: Object.assign(log, { bare: b.bare, houses: { [b.warehouse]: b.places.slice(0, 2), [b.second]: [b.places[3]], [b.third]: [], [b.bare]: [] } }) };
}

/** What the owning verbs say about one item, read once. */
function owners(b, itemId, list) {
  const read = (verb, input = {}) => {
    const r = b.rest(verb, { workspaceId: b.workspaceId, ...input }).body;
    assert.equal(r.ok, true, `${verb}: ${JSON.stringify(r)}`);
    return r;
  };
  const { item } = read('get_item', { itemId });
  const kept = item.trackStock;
  const stock = kept ? read('item_stock', { itemId }) : null;
  const figures = kept ? Object.fromEntries(stock.figures.map((f) => [f.key, f])) : null;
  const houses = read('warehouse_list').warehouses;
  return {
    qty: (key) => figures?.[key].qty ?? 0,
    parts: (key) => figures?.[key].parts ?? [],
    drafts: stock?.draftOrders ?? [],
    ahead: stock?.bookedAhead ?? [],
    item,
    kept,
    setting: (key) => read('settings_get', { key }).setting.value,
    valuation: read('inventory_valuation_preview', { itemIds: [itemId], asOf: TODAY }).items[0],
    lines: list.filter((l) => l.itemId === itemId),
    policies: read('reorder_policy_list', { itemId }).policies,
    place: (id) => {
      const { name, warehouseId } = read('location_get', { locationId: id }).location;
      return { name, warehouse: houses.find((w) => w.id === warehouseId)?.name ?? null };
    },
    house: (id) => ({ name: null, warehouse: houses.find((w) => w.id === id).name }),
    live: (id) => houses.find((w) => w.id === id).active,
    contactName: (id) => read('get_contact', { contactId: id }).contact.name,
    price: () => read('price_resolve', { itemId }),
    moves: (day, written) => read('item_unit_moves', { itemId, ...(day === undefined ? {} : { day }), ...(written === undefined ? {} : { written }) }),
    sites: read('item_site_list', { itemId }).sites ?? [],
    others: () => (read('get_item', { itemId }).item.categoryId === null ? null : read('list_items', { categoryId: read('get_item', { itemId }).item.categoryId }).items.filter((i) => i.id !== itemId)),
  };
}

const any = (list, test) => list.some(test);
const byLocation = (o) => (o.setting('purchasing.reorder_by_location') === true ? o.policies.filter((p) => p.locationId !== null && p.reorderPointQty !== null) : []);
/** The warehouses that plan the item by themselves: none of their places has a point that counts. */
const ownSites = (o, log) =>
  (o.setting('items.site_records') === 'on' ? o.sites : []).filter(
    (x) => !any(byLocation(o), (p) => log.houses[x.warehouseId].includes(p.locationId)) && [x.reorderPointQty, x.safetyStockQty, x.minOrderQty, x.preferredSupplierId].some((v) => (v ?? null) !== null),
  );
const sumOf = (rows) => rows.reduce((n, m) => n + m.qty, 0);
/** What lies there today, and with every booking of later days. */
const today = (log) => sumOf(log.moves.filter((m) => m.movedAt <= TODAY));
const net = (log) => sumOf(log.moves);
const costs = (log) => log.moves.filter((m) => m.movedAt <= TODAY && m.qty > 0 && m.unitCostMinor !== undefined);

/**
 * What the goods of today cost, worked out from the log alone: per place a queue of what came in with a cost, oldest first; a transfer takes it
 * along. `short`: more left a place than lay in its queue.
 */
function worth(log) {
  const moves = log.moves.map((m, i) => ({ ...m, i })).filter((m) => m.movedAt <= TODAY).sort((a, b) => a.movedAt.localeCompare(b.movedAt) || a.i - b.i);
  const at = new Map();
  const queue = (id) => at.get(id) ?? at.set(id, []).get(id);
  let short = false;
  const take = (id, qty) => {
    const out = [];
    for (const q = queue(id); qty > 0 && q.length > 0; ) {
      const n = Math.min(qty, q[0].qty);
      out.push({ ...q[0], qty: n });
      q[0].qty -= n;
      qty -= n;
      if (q[0].qty === 0) q.shift();
    }
    if (qty > 0) short = true;
    return out;
  };
  for (const m of moves) {
    if (m.to !== undefined) queue(m.to).push(...take(m.locationId, -m.qty));
    else if (m.from !== undefined) continue;
    else if (m.qty < 0) take(m.locationId, -m.qty);
    else if (m.unitCostMinor !== undefined) queue(m.locationId).push({ qty: m.qty, cost: m.unitCostMinor });
  }
  const left = [...at.values()].flat();
  return { short, qty: sumOf(left), value: left.reduce((n, l) => n + l.qty * l.cost, 0) };
}

/** The lines of the period a statement names, those with a known cost, and what they add up to in the currency of the document. */
const inPeriod = (log, { from, to }) => log.sales.filter((s) => (from === null || s.day >= from) && s.day <= to);
const costedSales = (sales, currency) => sales.filter((s) => s.currency === currency && s.cost !== null);
const turnover = (sales) => sales.reduce((n, s) => n + s.qty * s.price, 0);
const costOf = (sales) => sales.reduce((n, s) => n + Math.sign(s.qty) * Math.round((Math.abs(s.qty) * s.factor * s.cost) / (s.currency === 'CHF' ? 1 : Number(s.rate))), 0);
/** Whole years only, and up to the end of this one: what the two periods asked for are. */
const isPeriod = (p, asked) => (asked === 'all' ? p.from === null && p.to === TODAY : p.from === '2026-01-01' && p.to === '2026-12-31');

/** What a supplier asks today: the price of one metre, and those from a quantity where the book looks at them. */
const one = (log) => log.prices.filter((p) => p.start === 1);
const larger = (o, log) => (o.setting('purchasing.price_breaks') === 'on' ? log.prices.filter((p) => p.start > 1) : []);

/** Everything that came in with a cost, for the average. */
const pool = (log) => ({ qty: sumOf(costs(log)), cost: costs(log).reduce((n, m) => n + m.qty * m.unitCostMinor, 0) });
/** The cost of one metre as the method in force today has it; null where it has none. */
function unitCostOf(log) {
  if (log.method === 'standard_cost') return log.standard;
  if (log.method === 'weighted_average') return pool(log).qty === 0 ? null : Math.round(pool(log).cost / pool(log).qty);
  const w = worth(log);
  // Where a queue ran dry the engine's own cap decides which goods are left.
  if (w.short) return log.engineUnitCost;
  return w.qty === 0 || today(log) < 0 ? null : Math.round(w.value / w.qty);
}
const row = (say, values = {}) => ({ say, values });
const qty = (say, n) => row(say, { qty: n });
const chf = (minor) => ({ minor, currency: 'CHF' });
const each = (minor, currency = 'CHF') => ({ minor, currency, unit: null, factor: null });
const perUnit = (x) => ({ minor: x.priceRappen, currency: x.currency, unit: x.purchaseUnit ?? null, factor: x.purchaseFactor ?? null });
const freeRows = (o) => [...['on_hand', 'blocked', 'usable'].map((k) => qty(k, o.qty(k))), o.setting('stock.reservation') === 'off' ? row('reservation_off') : qty('reserved', o.qty('reserved')), qty('free', o.qty('free'))];
const later = (log, ids) => sumOf(log.moves.filter((m) => m.movedAt > TODAY && (ids === null || ids.includes(m.locationId))));
/** Lots nobody may use, booked for later: the stock figures leave them out, the reorder list counts them. */
const laterBlocked = (log) => sumOf(log.moves.filter((m) => m.movedAt > TODAY && m.lotId !== undefined && m.lotId === log.held));
const laterRow = (n) => (n === 0 ? [] : [qty('booked_later', n)]);
const given = (say, n) => ((n ?? null) === null ? [] : [qty(say, n)]);

/** The rows of `must_order`, by what they speak of. The share of a place in what is on order is the list's own: `coming` is checked apart. */
function needRows(o, log) {
  // From what this test ordered and received: an order still counts for what it has open, goods in inspection included.
  const open = log.orders.filter((x) => x.state !== 'over');
  const coming = sumOf(open);
  const drafts = sumOf(open.filter((x) => x.state === 'draft'));
  const inspected = open.reduce((n, x) => n + Math.min(x.waiting, x.qty), 0);
  const waiting = log.orders.reduce((n, x) => n + x.waiting, 0);
  assert.deepEqual([log.coming, log.drafts, o.qty('in_inspection'), o.qty('on_order')], [coming, drafts, waiting, coming - drafts - inspected]);
  const all = [...(laterBlocked(log) === 0 ? laterRow(later(log, null)) : [qty('booked_later', later(log, null))]), ...(laterBlocked(log) === 0 ? [] : [qty('booked_later_blocked', laterBlocked(log))]), qty('on_hand', o.qty('on_hand')), qty('coming', log.coming), ...(log.drafts > 0 ? [qty('coming_draft', log.drafts)] : []), ...(inspected > 0 ? [qty('coming_inspection', inspected)] : []), ...(waiting > inspected ? [qty('inspection_beside', waiting - inspected)] : [])];
  // Its parts are the whole of it, and the sum down to what is free is the one of «how much is free».
  all.push(...freeRows(o).filter((r) => r.say !== 'on_hand' && r.say !== 'usable' && !(r.say === 'blocked' && r.values.qty === 0)));
  const until = o.policies.find((p) => p.locationId === null)?.dismissedUntil ?? null;
  if (until !== null && until >= TODAY) all.push(row('passed_over', { day: until }));
  const perOrder = o.setting('purchasing.buy_on_order') === true && any(o.policies, (p) => p.buyOnOrder);
  if (o.item.archived) return { all: [...all, row('archived')], groups: [] };
  if (perOrder) return { all: [...all, row('per_order')], groups: [] };
  const own = ownSites(o, log);
  const whole = o.policies.find((p) => p.locationId === null) ?? {};
  const itemPoint = o.item.reorderPointQty ?? 0;
  const inOwn = own.flatMap((x) => log.houses[x.warehouseId]);
  const elsewhere = any(log.moves, (m) => !inOwn.includes(m.locationId)) || any(o.setting('items.site_records') === 'on' ? o.sites : [], (x) => !own.includes(x));
  const lineOf = (locationId, warehouseId) => o.lines.find((l) => l.locationId === locationId && l.warehouseId === warehouseId);
  const rowsOf = (l) =>
    l === undefined
      ? [qty('proposed', 0)]
      : [
          ...(l.suggestedQty === l.orderQty ? [] : [qty('need', l.suggestedQty)]),
          l.purchaseUnit ? row('proposed_packs', { qty: l.orderQty, count: l.orderQty / l.purchaseFactor, unit: l.purchaseUnit }) : qty('proposed', l.orderQty),
          ...(l.supplierContactId === null ? [] : [row('proposed_from', { supplier: o.contactName(l.supplierContactId) })]),
          ...(l.lineValueRappen === null ? [] : [row('proposed_value', { value: { minor: l.lineValueRappen, currency: l.currency } })]),
        ];
  const group = (place, ids, point, line, kept, more = [], level = point) => {
    const lies = sumOf(log.moves.filter((m) => m.movedAt <= TODAY && ids(m.locationId)));
    const ahead = sumOf(log.moves.filter((m) => m.movedAt > TODAY && ids(m.locationId)));
    more.push(...given('max_stock', kept.maxQty), ...given('order_multiple', kept.orderMultiple));
    // A warehouse nothing is proposed for has what is ordered into its own places, and nothing else.
    return { place, line, level, named: sumOf(open.filter((x) => x.place !== null && ids(x.place))), stock: lies + ahead, rows: [...(level > 0 ? rowsOf(line) : []), qty('on_hand', lies), ...laterRow(ahead), qty('reorder_point', point), ...more] };
  };
  const groups = [
    ...byLocation(o).map((p) => group(o.place(p.locationId), (id) => id === p.locationId, p.reorderPointQty, lineOf(p.locationId, null), p)),
    ...own.map((x) => {
      const point = x.reorderPointQty ?? itemPoint;
      const safety = x.safetyStockQty ?? 0;
      const level = o.setting('purchasing.reorder_safety_stock') === 'in_point' ? Math.max(point, safety) : point + safety;
      const why = [...(x.warehouseId === log.bare ? ['no_place'] : []), ...(o.live(x.warehouseId) ? [] : ['warehouse_archived']), ...(x.stockType === 'not_kept' ? ['not_kept'] : []), ...(x.purchaseBlock === 'refuse' ? ['no_buying'] : [])];
      const closed = why.length > 0;
      const onTop = o.setting('purchasing.reorder_safety_stock') !== 'in_point';
      const more = [...given(onTop ? 'safety_on_top' : 'safety_inside', x.safetyStockQty), ...given('min_order', x.minOrderQty), ...why.map((w) => row(w))];
      // The item's multiple rounds every order for a warehouse that may buy; its maximum is one for all places.
      return group(o.house(x.warehouseId), (id) => log.houses[x.warehouseId].includes(id), point, lineOf(null, x.warehouseId), { orderMultiple: closed || level <= 0 ? null : whole.orderMultiple }, more, closed ? 0 : level);
    }),
    ...(byLocation(o).length === 0 && itemPoint > 0 && (own.length === 0 || elsewhere)
      ? [group(own.length === 0 ? null : { name: null, warehouse: null, rest: true }, (id) => !inOwn.includes(id), itemPoint, lineOf(null, null), whole)]
      : []),
  ];
  const [only] = groups;
  // One point of the item itself: its rows are those of the whole item.
  return groups.length === 1 && only.place === null ? { all: [...all, ...only.rows.filter((r) => !['on_hand', 'booked_later'].includes(r.say))], groups: [], alone: only } : { all, groups };
}

/** Every row of every answer, worked out again. `log` never saw the engine. */
const ROWS = {
  why_free_negative: freeRows,
  how_much_free: freeRows,
  where_stock: (o) => [
    qty('on_hand', o.qty('on_hand')),
    ...o.parts('on_hand').flatMap((p) => [row('place_stock', { place: o.place(p.locationId), qty: p.onHand }), ...(p.blocked === 0 ? [] : [row('place_blocked', { place: o.place(p.locationId), qty: p.blocked })])]),
  ],
  what_blocked: (o) => [qty('blocked', o.qty('blocked')), ...o.parts('blocked').map((p) => row('blocked_lot', { number: p.number, place: o.place(p.locationId), why: p.reason, qty: p.qty }))],
  default_bin: (o) => (o.setting('items.site_records') !== 'on' ? [row('site_records_off')] : o.sites.flatMap((x) => (x.defaultLocationId ? [row('default_bin', { place: o.place(x.defaultLocationId) })] : []))),
  who_waits: (o) =>
    o.setting('stock.reservation') === 'off'
      ? [row('reservation_off')]
      : [qty('reserved', o.qty('reserved')), ...o.parts('reserved').map((p) => row(p.dayFrom === 'order_date' ? 'waits_ordered' : 'waits_until', { number: p.number, name: p.contactName, qty: p.qty, day: p.day }))],
  when_goods_arrive: (o, log) => {
    const of = (p) => ({ supplier: p.supplierName, number: p.number, qty: p.qty, poId: p.poId });
    const dated = (say, none, p) => (p.day === null ? row(none, of(p)) : row(say, { ...of(p), day: p.day }));
    // What this test booked for later days is all there is, but for the lot nobody may use.
    assert.equal(sumOf(o.ahead), later(log, null) - laterBlocked(log));
    return [
      qty('on_order', o.qty('on_order')),
      ...o.parts('on_order').map((p) => dated(p.day < TODAY ? 'arrives_late' : 'arrives_by', 'arrives_undated', p)),
      qty('in_inspection', o.qty('in_inspection')),
      ...o.parts('in_inspection').map((p) => row(p.lotBlocked ? 'inspected_blocked' : 'inspected', { number: p.number, qty: p.qty, day: p.receivedAt, grId: p.grId })),
      ...o.drafts.map((p) => dated('draft_by', 'draft_undated', p)),
      ...o.ahead.map((p) => row('booked_on', { qty: p.qty, day: p.day })),
    ];
  },
  lead_time: (o, log) => [
    ...[...one(log), ...larger(o, log)].map((x) => {
      const supplier = o.contactName(x.supplierContactId);
      return x.leadTimeDays === undefined ? (x.start === 1 ? row('lead_open', { supplier }) : row('lead_open_from', { supplier, qty: x.start })) : x.start === 1 ? row('lead', { supplier, days: x.leadTimeDays }) : row('lead_from', { supplier, qty: x.start, days: x.leadTimeDays });
    }),
    ...(o.setting('items.site_records') === 'on' ? o.sites : []).flatMap((x) => (x.leadTimeDays === null || !o.live(x.warehouseId) ? [] : [row('lead_warehouse', { place: o.house(x.warehouseId), days: x.leadTimeDays })])),
  ],
  cheapest_supplier: (o, log) => [
    ...one(log).map((x) => row('offer', { supplier: o.contactName(x.supplierContactId), price: perUnit(x) })),
    ...larger(o, log).map((x) => row('offer_from', { supplier: o.contactName(x.supplierContactId), qty: x.start, price: perUnit(x) })),
  ],
  sales_price: (o) => (o.item.status === 'draft' && o.price().priceMinor === 0 ? [] : [row('list_price', { price: each(o.price().priceMinor, o.item.currency) })]),
  // The heart of it: the value of today's goods, worked out from the log and by the method in force today.
  unit_cost: (o, log) => {
    const typed = typeof o.item.costPriceMinor === 'number' ? [row('typed_cost', { price: each(o.item.costPriceMinor) })] : [];
    if (!o.kept) return typed;
    const [n, cost, w] = [today(log), unitCostOf(log), worth(log)];
    const short = log.method === 'fifo' && w.short;
    const method = {
      standard_cost: () => ({ value: n * log.standard, without: 0 }),
      weighted_average: () => ({ value: Math.round((Math.min(n, pool(log).qty) * pool(log).cost) / pool(log).qty), without: Math.max(0, n - pool(log).qty) }),
      // A queue that ran dry is capped in the engine; there the value is said to be in doubt.
      fifo: () => (short ? { value: o.valuation.totalValueMinor, without: o.valuation.uncostedQty } : { value: w.value, without: n - w.qty }),
    }[log.method];
    const known = n > 0 && cost !== null ? method() : { value: o.valuation.totalValueMinor, without: o.valuation.uncostedQty };
    const doubt = o.valuation.reason === 'insufficient_layers';
    if (doubt) assert.ok(short, 'in doubt without a reason in the log');
    return [
      qty('on_hand', n),
      ...(cost === null ? [] : [cost === 0 ? row('unit_cost_below', { price: each(1) }) : row('unit_cost', { price: each(cost) })]),
      n === 0 || (n > 0 && cost !== null) ? row(doubt ? 'value_in_doubt' : 'stock_value', { value: chf(known.value) }) : row('value_unknown'),
      ...(known.without === 0 ? [] : [qty('value_uncosted', known.without)]),
      ...typed,
    ];
  },
  sales_margin: (_, log) => {
    const period = log.asked === 'all' ? { from: null, to: TODAY } : { from: '2026-01-01', to: '2026-12-31' };
    const sales = inPeriod(log, period);
    return [...new Set(sales.map((x) => x.currency))].flatMap((currency) => {
      const [mine, costed] = [sales.filter((x) => x.currency === currency), costedSales(sales, currency)];
      const net = turnover(costed);
      return [
        row('turnover', { net: { minor: turnover(mine), currency }, period }),
        ...(mine.length === costed.length ? [] : [row('uncosted_lines', { count: mine.length - costed.length, currency, period }), row('turnover_costed', { net: { minor: net, currency }, period })]),
        ...(costed.length === 0 ? [] : [net > 0 ? row('margin', { share: Math.round(((net - costOf(costed)) * 10000) / net), margin: { minor: net - costOf(costed), currency }, period }) : row('margin_money', { margin: { minor: net - costOf(costed), currency }, period })]),
      ];
    });
  },
  same_category: (o) => {
    const others = o.others() ?? [];
    return [...others.slice(0, 20).map((i) => row('category_item', { number: i.sku ?? '', name: i.name, itemId: i.id })), ...(others.length > 20 ? [row('category_more', { count: others.length - 20 })] : [])];
  },
  // From what this test wrote: the day decides which size is said, and one that is over is not said at all.
  unit_sizes: (_, log) => [
    row('main_unit', { unit: 'm' }),
    ...log.units.flatMap(({ unit, first, days }) => {
      const now = days.filter((x) => x.day <= TODAY).at(-1);
      return [now === undefined ? row('holds', { unit, size: first }) : row('holds_since', { unit, size: now.size, day: now.day }), ...days.filter((x) => x.day > TODAY).map((x) => row('holds_from', { unit, size: x.size, day: x.day }))];
    }),
  ],
  // The units asked with a unit, a quantity and a day: worked out from what this test wrote, without the engine's own sums.
  unit_convert: (_, log) => {
    const { unit = 'm', toUnit, quantityMilli = 1000 } = log.ask;
    const count = quantityMilli / 1000;
    const total = frac(quantityMilli * sizeNow(log, unit).num, 1000 * sizeNow(log, unit).den);
    if (toUnit === undefined) return [row('in_main', { count, unit, size: total, day: TODAY })];
    const to = sizeNow(log, toUnit);
    const whole = Math.floor(total.num / total.den / (to.num / to.den) + 1e-9);
    return [row('counted_in', { count, unit, whole, to: toUnit, rest: frac(total.num * to.den - whole * to.num * total.den, total.den * to.den), day: TODAY })];
  },
  unit_codes: (_, log) => log.units.map(({ unit }) => row('bar_code_none', { unit })),
  unit_stock: (_, log) => {
    const n = today(log);
    return [
      qty('on_hand', n),
      ...log.units.map(({ unit }) => {
        const { num, den } = sizeNow(log, unit);
        // So many fit, counted up one by one in whole thirds of a metre; what does not fill one more is the rest.
        let whole = 0;
        while (n > 0 && (whole + 1) * num <= n * den) whole += 1;
        return row('on_hand_in', { unit, whole, rest: frac(n * den - whole * num, den) });
      }),
    ];
  },
  unit_packs: (o, log) => {
    const seen = new Set();
    return [...one(log), ...larger(o, log)].flatMap((x) => {
      const key = `${x.supplierContactId} ${x.purchaseUnit ?? ''} ${x.purchaseFactor ?? ''}`;
      if (seen.has(key)) return [];
      seen.add(key);
      const supplier = o.contactName(x.supplierContactId);
      return [x.purchaseUnit === undefined ? row('supplier_single', { supplier, day: TODAY }) : row('supplier_pack', { supplier, unit: x.purchaseUnit, size: { num: x.purchaseFactor, den: 1 }, day: TODAY })];
    });
  },
  // The price of a Bund is 25 of the item's own: nobody here wrote a price in a unit.
  unit_price: (o, log) => {
    if (o.item.status === 'draft' && o.price().priceMinor === 0) return [];
    const { unit, quantityMilli = 1000 } = log.ask;
    const minor = o.price().priceMinor * (unit === 'Bund' ? BUNDLE : 1);
    const price = { minor, currency: o.item.currency, unit: unit ?? null, factor: null };
    return [row('price_on', { price, day: TODAY }), ...(quantityMilli === 1000 ? [] : [row('price_of', { count: quantityMilli / 1000, unit: unit ?? '', total: { minor: (minor * quantityMilli) / 1000, currency: o.item.currency }, day: TODAY })]), ...(unit === undefined || unit === 'm' ? [] : [row('price_stated', { price: { ...price, minor: o.price().priceMinor, unit: null }, unit, size: sizeNow(log, unit) })])];
  },
  // These two are the answers of their verb read by its one reading, day by day: no second model stands here. That the reading
  // says every field of an answer is held where the verb is tested (test/sales/moves-rows-check.mjs), by change.
  unit_moves: (o) => {
    const first = o.moves();
    return [first, ...first.days.filter((day) => day !== first.day).map((day) => o.moves(day))].flatMap((answer) => movesInRows(answer));
  },
  unit_kept: (o) => movesInRows(o.moves(undefined, 'all')),
};
const gcd = (a, b) => (b === 0 ? Math.abs(a) : gcd(b, a % b));
const frac = (num, den) => ({ num: num / (gcd(num, den) || 1), den: den / (gcd(num, den) || 1) });
/** What one of a unit holds on a day, by the log: the newest size whose day has come, else the one it began with. */
function sizeOn(log, unit, day) {
  if (unit === 'm') return { num: 1, den: 1 };
  const u = log.units.find((x) => x.unit === unit);
  return u.days.filter((x) => x.day <= day).sort((a, b) => (a.day < b.day ? -1 : 1)).at(-1)?.size ?? u.first;
}
const sizeNow = (log, unit) => sizeOn(log, unit, TODAY);
/** Said only where no figure of the book leads to it: these are held by their facts alone, below. */
const BY_FACTS = ['blocked_part', 'inspected_blocked', 'payers_more', 'written_more'];
/** Said only in a book written for it by hand: «the units asked with a unit, a quantity and a day», below. */
const BY_SCENE = ['bar_code', 'pack_on_day', 'price_refused', 'set_moves', 'written_line', 'written_withheld'];
const ASKED = [
  ...Object.keys(ITEM_STATED).map((question) => ({ question })),
  { question: 'sales_margin', period: 'all' },
  { question: 'unit_convert', unit: 'Bund', quantityMilli: 2500 },
  { question: 'unit_convert', quantityMilli: 60000, toUnit: 'Bund' },
  { question: 'unit_price', unit: 'Bund', quantityMilli: 3000 },
];

const sorted = (rows) => rows.map((r) => `${r.say} ${JSON.stringify(Object.entries(r.values).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, v !== null && typeof v === 'object' ? Object.entries(v).sort(([a], [b]) => a.localeCompare(b)) : v]))}`).sort();
const same = (is, should, why) => assert.deepEqual(sorted(is), sorted(should), why);

/** The answer to «must I order», part by part: a heading takes the rows up to the next one. */
function sameNeed(statements, o, log, why, placed) {
  const want = needRows(o, log);
  const parts = [];
  for (const s of statements) {
    if (s.say === 'at_place' || s.say === 'at_all' || parts.length === 0) parts.push({ place: s.values.place ?? null, rows: [] });
    if (s.say !== 'at_place' && s.say !== 'at_all') parts.at(-1).rows.push(s);
  }
  assert.equal(statements.some((s) => s.say === 'at_all'), want.groups.length > 0, why);
  same(parts.at(-1).rows, want.all, why);
  const places = parts.slice(0, -1);
  const key = (p) => JSON.stringify([p.name, p.warehouse, p.rest === true]);
  // What lies outside every point has a heading of its own, with its stock and nothing to judge it by.
  const outside = !any(want.groups, (g) => g.place.rest === true) && places.find((p) => p.place.rest === true) ? { rest: true } : null;
  if (outside !== null) {
    const { rows } = places.find((p) => p.place.rest === true);
    assert.ok(rows.every((r) => ['on_hand', 'booked_later', 'coming'].includes(r.say)) && any(rows, (r) => r.values.qty !== 0), why);
    placed.add('outside');
  }
  assert.deepEqual(places.filter((p) => outside === null || p.place.rest !== true).map((p) => key(p.place)).sort(), want.groups.map((g) => key(g.place)).sort(), why);
  let shared = 0;
  const parted = [];
  for (const g of want.groups) {
    const { rows } = places.find((p) => key(p.place) === key(g.place));
    const coming = rows.filter((r) => r.say === 'coming').map((r) => r.values.qty);
    assert.equal(coming.length, 1, why);
    shared += coming[0];
    // A place that is short of nothing has enough with it; one that is short has the share its line names.
    assert.ok(coming[0] >= 0 && (g.line === undefined ? g.stock + coming[0] >= g.level || g.level <= 0 : g.line.incomingQty === coming[0] && g.stock + coming[0] < g.level), why);
    same(rows.filter((r) => r.say !== 'coming'), g.rows, why);
    if (g.level <= 0) assert.equal(coming[0], g.named, why);
    parted.push(rows);
    placed.add(`${g.line === undefined ? 'point' : 'line'}:${g.place.rest === true ? 'rest' : g.place.name === null ? 'warehouse' : 'place'}`);
  }
  // No place counts for two and none stands outside: with «all others» the parts are the whole, of today, of later days and of what comes.
  const sum = (key, rows) => rows.filter((r) => r.say === key).reduce((n, r) => n + r.values.qty, 0);
  const rest = places.find((p) => p.place.rest === true);
  if (outside !== null) parted.push(rest.rows);
  if (want.groups.length > 0) for (const key of ['on_hand', 'booked_later', 'coming']) assert.equal(sum(key, parted.flat()), sum(key, want.all), `${key}: ${why}`);
}

/** The lists that stand for the whole book, read once: what is on order per item, and the reorder list. */
function listsOf(b) {
  const read = (verb, input) => b.rest(verb, { workspaceId: b.workspaceId, ...input }).body;
  const orders = read('po_list', { limit: 500 }).pos.flatMap((po) => read('po_get', { poId: po.id }).lines.map((l) => ({ itemId: l.itemId, qty: ['draft', 'sent'].includes(po.status) ? (l.qty - l.receivedQty) * (l.purchaseFactor ?? 1) : 0, draft: po.status === 'draft' })));
  const need = read('reorder_list', { includeDismissed: true });
  const qty = (rows) => rows.reduce((n, l) => n + l.qty, 0);
  return {
    need: [...need.suppliers.flatMap((s) => s.lines), ...need.unassigned],
    order: (itemId) => ({ coming: qty(orders.filter((l) => l.itemId === itemId)), drafts: qty(orders.filter((l) => l.itemId === itemId && l.draft)) }),
  };
}

test('every answer about every drawn item is all its rows and no other, and every key of the list turns up', async () => {
  const seen = new Set();
  const placed = new Set();
  for (let n = 0; n < 8; n += 1) {
    const b = bookOf(n);
    const d = dice(1000 + n);
    const lives = Array.from({ length: 40 }, (_, i) => lifeOf(b, d, `${n}${String(i).padStart(2, '0')}`));
    // Prices from a quantity stay in the book when nobody looks at them any more, and so do the points of places.
    if (n % 4 === 3) b.run('settings_set', { key: 'purchasing.price_breaks', value: 'off' });
    if (n === 6) b.run('settings_set', { key: 'purchasing.reorder_by_location', value: false });
    b.run('warehouse_archive', { warehouseId: b.third });
    const lists = listsOf(b);
    for (const { itemId, log } of lives) {
      // SQLite's memory for the statements of a call comes back only when the event loop turns, as between two calls of a server.
      await turn();
      const o = owners(b, itemId, lists.need);
      Object.assign(log, { method: b.method, engineUnitCost: o.valuation?.unitCostMinor ?? null }, lists.order(itemId));
      const offered = new Set(b.rest('item_questions', { workspaceId: b.workspaceId, itemId }).body.questions.map((q) => q.question));
      for (const ask of ASKED) {
        const { question } = ask;
        log.asked = ask.period ?? 'business_year';
        log.ask = ask;
        const r = b.rest('item_answer', { workspaceId: b.workspaceId, itemId, ...ask }).body;
        // Refused is only what is not offered either, like the price of an archived item.
        if (!r.ok && !offered.has(question)) continue;
        assert.equal(r.ok, true, `${question}: ${JSON.stringify(r)}`);
        for (const { say, values } of r.statements) {
          assert.deepEqual(Object.keys(values).sort(), Object.keys(ITEM_STATEMENTS[say].values).sort(), say);
          seen.add(say);
        }
        const why = `book ${n}, ${question}\n${JSON.stringify({ statements: r.statements, sites: o.sites, policies: o.policies, log: { ...log, last: undefined }, valuation: { ...o.valuation, layers: undefined } })}`;
        if (question === 'must_order') {
          sameNeed(r.statements, o, log, why, placed);
          continue;
        }
        assert.ok(ROWS[question], question);
        const want = ROWS[question](o, log);
        // The word of the search stands exactly where the owners give no figure at all.
        same(r.statements, want.length === 0 ? [row('nothing_found')] : want, why);
      }
    }
  }
  assert.deepEqual(Object.keys(ITEM_STATEMENTS).filter((k) => !seen.has(k)).sort(), [...BY_FACTS, ...BY_SCENE].sort());
  assert.deepEqual([...placed].sort(), ['line:place', 'line:rest', 'line:warehouse', 'outside', 'point:place', 'point:rest', 'point:warehouse']);
});

test('what no book leads to is held by its facts', () => {
  const says = (question, facts) => ITEM_STATED[question](facts).map((s) => s.say);
  const valued = (more) => ({ valued: { asOf: TODAY, unitCostMinor: null, totalValueMinor: 0, qtyOnHand: 5, uncostedQty: 0, reason: null, currency: 'CHF', ...more }, typed: null });
  assert.deepEqual(says('unit_cost', valued({ reason: 'invalid_unit_cost' })), ['on_hand', 'value_unknown']);
  // A reason the valuation learns later, with a unit cost or without: never a value.
  assert.deepEqual(says('unit_cost', valued({ reason: 'something_new' })), ['on_hand', 'value_unknown']);
  assert.deepEqual(says('unit_cost', valued({ reason: 'something_new', unitCostMinor: 80, totalValueMinor: 400 })), ['on_hand', 'unit_cost', 'value_unknown']);
  // A part that is blocked never stands without the figure it is a part of, a 0 included.
  const need = { reason: 'no_point', dismissedUntil: null, onHandQty: 40, bookedAheadQty: 0, bookedAheadBlockedQty: 30, blockedQty: 0, reservedQty: 0, reservationOn: true, freeQty: 40, incomingQty: 0, incomingDraftQty: 0, incomingInspectionQty: 0, inspectionBesideQty: 0, safetyOnTop: true, outside: null, points: [] };
  assert.deepEqual(says('must_order', need).filter((k) => k.startsWith('booked_later')), ['booked_later', 'booked_later_blocked']);
  // A receipt in a lot nobody may use.
  assert.deepEqual(says('when_goods_arrive', { onOrder: 0, orders: [], inInspection: 4, receipts: [{ grId: 'g', number: 'W-1', qty: 4, receivedAt: TODAY, lotBlocked: true }], drafts: [], bookedAhead: [] }), ['on_order', 'in_inspection', 'inspected_blocked']);
  // More lines and more payers than the owner of the figures names: said with their number, never left out.
  const answer = (more) => ({ itemId: 'i', stockUnit: 'm', day: '2027-02-01', days: ['2027-02-01'], asked: {}, units: [], prices: [], payersLeft: 0, packs: [], written: [], writtenCount: 0, sets: [], onHand: 0, ...more });
  assert.deepEqual(ITEM_STATED.unit_moves({ answers: [answer({ payersLeft: 3 })] }), [{ say: 'payers_more', values: { count: 3, day: '2027-02-01' } }]);
  assert.deepEqual(ITEM_STATED.unit_kept({ answer: answer({ day: null, writtenCount: 7 }) }), [{ say: 'written_more', values: { count: 7, named: 0, day: null } }]);
  assert.deepEqual(ITEM_STATED.unit_moves({ answers: [answer({}), answer({})] }), [{ say: 'nothing_found', values: {} }]);
  assert.deepEqual(says('what_blocked', { asOf: TODAY, blocked: 2, parts: [{ locationId: 'x', name: 'Testfach', warehouse: null, number: '', reason: 'held', qty: 2 }] }), ['blocked', 'blocked_part']);
});

test('every reason the valuation can give is known here or falls to «unknown», and none of them says a value without a unit cost', () => {
  const source = readFileSync(new URL('../../src/core/inventory/valuation.ts', import.meta.url), 'utf8');
  const reasons = new Set([...source.matchAll(/reason: [^\n]*/g)].flatMap(([line]) => [...line.matchAll(/'([a-z_]+)'/g)].map((m) => m[1])));
  assert.ok(reasons.size >= 6, [...reasons].join());
  for (const reason of [...reasons, null]) {
    const said = ITEM_STATED.unit_cost({ valued: { unitCostMinor: null, totalValueMinor: 0, qtyOnHand: 5, uncostedQty: 5, reason, currency: 'CHF' }, typed: null }).map((s) => s.say);
    assert.ok(!said.includes('stock_value') && said.includes('value_unknown'), `${reason}: ${said.join()}`);
  }
});

test('the word of the search stands alone, and only where a question has no row', () => {
  const empty = {
    default_bin: { kept: true, bins: [] }, lead_time: { asOf: TODAY, suppliers: [], warehouses: [] }, cheapest_supplier: { asOf: TODAY, comparable: true, suppliers: [], fromQuantity: [] },
    sales_price: { kept: false }, unit_cost: { valued: null, typed: null }, sales_margin: { period: { from: null, to: TODAY }, sold: false, byCurrency: [] }, same_category: { kept: false, items: [], more: 0 },
  };
  for (const [question, facts] of Object.entries(empty)) assert.deepEqual(ITEM_STATED[question](facts), [{ say: 'nothing_found', values: {} }], question);
});
