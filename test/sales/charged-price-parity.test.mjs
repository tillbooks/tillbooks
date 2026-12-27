// @ts-nocheck
/**
 * D04.4b piece A (spec D04 §4.11, test 1, 5 and 7): THE DOOR IS THE RESOLVER. The same random book is written three times:
 * with `items.price.rules` off, on, and on with drafts in it. Every answer and every column of every line, document,
 * order, deal and kept price is the same, key for key.
 *
 * Against another build: `CHARGED_OUT=<file> node --test test/sales/charged-price-parity.test.mjs` writes everything this
 * build answered and stored; run it on both builds and compare the files. Done for piece A against develop, see
 * `docs/planning/PRICE-BUILD.md`. No such file is kept here: every later slice adds columns.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';

import { fixedClock } from '../../dist/core/clock.js';
import { getAction } from '../../dist/api/registry.js';
import { book } from './so-w0-support.mjs';

const BOOKS = 8;
const DAY = '2026-07-16';
const rng = (seed) => { let s = seed; return (n) => { s = (s * 1103515245 + 12345) & 0x7fffffff; return (s >> 8) % n; }; };
const TABLES = ['document_line', 'document', 'so_line', 'sales_order', 'deal_line', 'deal', 'recurring_schedule', 'recurring_run_log', 'price_trace', 'price_list_item', 'price_list_group_price'];

/** One random book. `mode`: the switch, and whether drafts stand beside. Every answer goes into the log. */
function run(seed, mode, options = {}) {
  const r = rng(seed * 104729 + 7);
  const pick = (list) => list[r(list.length)];
  // Ids counted per kind, and the switch and the drafts take theirs aside: they move no other id.
  const counts = new Map();
  let aside = true;
  const ids = { next: (of) => { const kind = aside ? `aside_${of}` : of; const n = (counts.get(kind) ?? 0) + 1; counts.set(kind, n); return `${kind}_${String(n).padStart(6, '0')}`; } };
  const w = book({ name: 'Muster Handel GmbH', ids });
  const log = [];
  let k = 0;
  const call = (verb, input, day) => {
    const ctx = { ...w.ctx, ...(day ? { clock: fixedClock(`${day}T08:00:00.000Z`) } : {}), origin: undefined };
    const res = getAction(verb).run(ctx, { workspaceId: w.workspaceId, ...input });
    log.push([verb, res]);
    return res;
  };
  const act = (verb, input, day) => call(verb, { ...input, idempotencyKey: `k${(k += 1)}` }, day);
  const set = (key, value) => act('settings_set', { key, value });
  if (mode !== 'off') w.must('settings_set', { key: 'items.price.rules', value: 'on', idempotencyKey: 'rules' });
  aside = false;
  const units = seed % 2 === 0;
  if (units) set('items.units', 'on');
  set('items.price.credit', pick(['own', 'invoice']));
  set('items.price.segment_order', pick(['contact_order', 'lowest_price']));
  set('documents.reprice_lines', pick(['keep', 'on_change']));
  set('recurring.item_price', pick(['template', 'item_current']));
  set('documents.duplicate.prices', pick(['as_copied', 'current']));
  const items = Array.from({ length: 6 }, (_, i) => {
    const itemId = act('create_item', { name: `Artikel ${i}`, sku: `A${i}`, unit: 'piece', kind: 'product', defaultUnitPriceMinor: 60 * (1 + r(500)), currency: r(9) === 0 ? 'EUR' : 'CHF', defaultTaxCode: 'UST81' }).item.id;
    if (units && r(2) === 0) act('item_unit_set', { itemId, unit: 'Karton', num: pick([12, 6]), den: 1 });
    call('update_item', { itemId, patch: { ...(r(2) === 0 ? { priceGroup: 'G1' } : {}), ...(r(3) === 0 ? { creditPriceMinor: 60 * (1 + r(300)) } : {}) } });
    return itemId;
  });
  const contacts = [[], ['S1'], ['S1', 'S2']].map((segments, i) => act('create_contact', { name: `Kundschaft ${i}`, partyRole: 'customer', segments }).contact.id);
  if (mode === 'drafts') {
    aside = true;
    for (const [i, input] of [{ valueBp: -5000 }, { step: 'customer', whoAll: undefined, who: [{ axis: 'segment', value: 'S1' }], valueBp: -2500 }, { kind: 'price', valueBp: undefined, valueMinor: 1, currency: 'CHF' }].entries()) {
      w.must('price_rules_draft', { name: `Entwurf ${i}`, step: 'discount', kind: 'percent', whoAll: true, whatAll: true, ...input, idempotencyKey: `draft${i}` });
    }
    aside = false;
  }
  const lists = [{ contactId: contacts[0] }, { segment: 'S1' }, { segment: 'S2' }].map((who, i) => act('price_lists_upsert', { name: `Liste ${i}`, ...who }).priceList.id);
  const price = () => {
    const day = pick(['2026-01-01', '2026-07-01', '2026-07-17', '2026-08-01']);
    const more = r(3) === 0 ? { minQtyMilli: 1000 * (2 + r(8)) } : {};
    if (r(4) === 0) act('price_lists_set_group_price', { priceListId: pick(lists), priceGroup: 'G1', adjustBp: -100 * (1 + r(20)), validFrom: day, ...more });
    else act('price_lists_set_price', { priceListId: pick(lists), itemId: pick(items), priceMinor: 60 * (1 + r(400)), validFrom: day, ...more });
  };
  for (let i = 0; i < 10; i += 1) price();
  const line = () => ({ itemId: pick(items), quantityMilli: 1000 * (1 + r(12)), ...(units && r(4) === 0 ? { unit: 'Karton' } : {}), ...(r(3) > 0 ? { fillFromItem: true } : { description: 'von Hand', unitPriceMinor: 100 * (1 + r(90)), taxCode: 'UST81' }) });
  const docs = [];
  const orders = [];
  const deals = [];
  const series = [];
  const idOf = (res) => res.document?.id ?? res.quote?.id ?? res.documentId;
  const steps = [
    () => { const x = act('create_document', { type: pick(['invoice', 'quote']), contactId: pick(contacts), lines: [line(), line()] }); if (x.ok) docs.push(idOf(x)); },
    () => { const x = act('quotes_create', { contactId: pick(contacts), lines: [{ itemId: pick(items), quantityMilli: 2000, taxCode: 'UST81' }] }); if (x.ok) docs.push(idOf(x)); },
    () => { const x = act('sales_order_create', { contactId: pick(contacts), lines: [{ itemId: pick(items), quantityMilli: 1000 * (1 + r(9)) }] }); if (x.ok) orders.push(x.salesOrder?.id ?? x.order?.id); },
    () => { const x = act('deals_create', { contactId: pick(contacts), title: 'Chance', lines: [{ itemId: pick(items), quantityMilli: 3000 }] }); if (x.ok) deals.push(x.dealId); },
    () => { const x = act('create_recurring_schedule', { contactId: pick(contacts), interval: 'monthly', anchorDate: '2026-07-01', lines: [{ itemId: pick(items), fillFromItem: true, quantityMilli: 1000 * (1 + r(5)) }] }); if (x.ok) series.push(x.schedule.id); },
    () => { if (docs.length > 0) { const id = pick(docs); const d = call('get_document', { documentId: id }).document; if (d) act('update_document', { documentId: id, patch: { lines: (d.lines ?? w.must('get_document', { documentId: id }).lines).map(({ itemId, description, unitPriceMinor, taxCode, id: lineId }) => ({ id: lineId, itemId, description, unitPriceMinor, taxCode, quantityMilli: 1000 * (1 + r(12)) })) } }); } },
    () => { if (docs.length > 0) act('update_document', { documentId: pick(docs), patch: { contactId: pick(contacts) } }); },
    () => { if (docs.length > 0) { const x = act('duplicate_document', { documentId: pick(docs) }, '2026-08-03'); if (x.ok) docs.push(idOf(x)); } },
    () => { if (docs.length > 0) call('document_item_changes', { documentId: pick(docs) }); },
    () => { if (deals.length > 0) act('deals_to_quote', { dealId: pick(deals) }); },
    () => { if (orders.length > 0) act('sales_order_duplicate', { salesOrderId: pick(orders) }); },
    () => { call('run_due_recurring', {}, pick([DAY, '2026-08-02', '2026-09-02'])); },
    () => { set('items.price.approval', pick(['off', 'by_other'])); price(); call('update_item', { itemId: pick(items), patch: { priceGroup: pick(['G1', null]) } }); },
    () => call('update_contact', { contactId: pick(contacts), patch: { segments: pick([[], ['S1'], ['S2', 'S1']]) } }),
    () => call('price_lists_list', { segmentEffects: true }),
    () => call('price_rules_list', { limit: 1000 }),
    () => call('price_sheet', { items, columns: [{}, { contactId: pick(contacts), quantityMilli: 5000 }, { segment: 'S1', at: '2026-08-01' }] }),
    () => { const q = { itemId: pick(items), contactId: pick(contacts), at: pick([DAY, '2026-08-01']), quantityMilli: 1000 * (1 + r(12)), ...(r(5) === 0 ? { forCredit: true } : {}) }; call('price_resolve', q); call('price_explain', q); },
    () => { const l = w.store.db.prepare('SELECT id FROM document_line ORDER BY rowid').all(); if (l.length > 0) call('price_explain', { lineId: pick(l).id }); },
  ];
  for (let i = 0; i < (options.steps ?? 90); i += 1) steps[i < steps.length ? i : r(steps.length)]();
  const stored = Object.fromEntries(TABLES.map((t) => [t, w.store.db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all().map((x) => ({ ...x }))]));
  return { log, stored, w, items, contacts };
}

if (typeof process.env.CHARGED_OUT === 'string') {
  test('writes what this build answers and stores', () => {
    const out = [];
    for (let seed = 1; seed <= 24; seed += 1) for (const mode of ['off', 'on', 'drafts']) { const { log, stored } = run(seed, mode); out.push({ seed, mode, log, stored }); }
    writeFileSync(process.env.CHARGED_OUT, out.map((x) => JSON.stringify(x)).join('\n'));
  });
} else {
  test('off, on, and on with drafts: every answer and every stored column is the same', () => {
    const seen = new Map();
    const lines = { document_line: 0, so_line: 0, deal_line: 0, recurring_schedule: 0, price_trace: 0 };
    for (let seed = 1; seed <= BOOKS; seed += 1) {
      const off = run(seed, 'off');
      for (const mode of ['on', 'drafts']) {
        const other = run(seed, mode);
        assert.equal(other.log.length, off.log.length);
        other.log.forEach((entry, i) => assert.deepEqual(entry, off.log[i], `book ${seed}, ${mode}, call ${i} ${entry[0]}`));
        assert.deepEqual(other.stored, off.stored, `book ${seed}, ${mode}`);
      }
      for (const [verb, res] of off.log) if (res.ok) seen.set(verb, (seen.get(verb) ?? 0) + 1);
      for (const t of Object.keys(lines)) lines[t] += off.stored[t].length;
    }
    // Everything the door serves was really asked and answered.
    for (const verb of ['create_document', 'quotes_create', 'sales_order_create', 'deals_create', 'deals_to_quote', 'create_recurring_schedule', 'update_document', 'duplicate_document', 'sales_order_duplicate', 'document_item_changes', 'run_due_recurring', 'price_resolve', 'price_explain', 'price_sheet', 'price_lists_list']) {
      assert.ok((seen.get(verb) ?? 0) > 0, `${verb} never answered`);
    }
    for (const [t, n] of Object.entries(lines)) assert.ok(n > 5, `${t}: ${n}`);
  });

  test('the day a price is asked for, path by path', () => {
    const w = book({ name: 'Muster Handel GmbH' });
    const must = (verb, input, day = DAY) => {
      const res = getAction(verb).run({ ...w.ctx, clock: fixedClock(`${day}T08:00:00.000Z`), origin: undefined }, { workspaceId: w.workspaceId, ...input, ...(verb.startsWith('price_') && !/set_price|upsert/.test(verb) ? {} : { idempotencyKey: w.key('k') }) });
      assert.ok(res.ok, `${verb}: ${JSON.stringify(res)}`);
      return res;
    };
    const itemId = must('create_item', { name: 'Kabel', sku: 'K', unit: 'piece', kind: 'product', defaultUnitPriceMinor: 9900, defaultTaxCode: 'UST81' }).item.id;
    const contactId = must('create_contact', { name: 'Anna Muster', partyRole: 'customer' }).contact.id;
    const priceListId = must('price_lists_upsert', { name: 'Anna', contactId }).priceList.id;
    // A price per month: what was asked for reads as its month.
    for (const m of [6, 7, 8, 9]) must('price_lists_set_price', { priceListId, itemId, priceMinor: m * 100, validFrom: `2026-0${m}-01` });
    const last = (table, column) => w.store.db.prepare(`SELECT ${column} AS p FROM ${table} ORDER BY rowid DESC LIMIT 1`).get().p;
    const doc = (input, line) => { must('create_document', { type: 'invoice', contactId, ...input, lines: [{ itemId, quantityMilli: 1000, fillFromItem: true, ...line }] }, '2026-08-05'); return last('document_line', 'unit_price_minor'); };
    assert.equal(doc({}), 800, 'no Leistungsdatum: the day of the document, for a draft the day it is made');
    assert.equal(doc({ supplyDate: '2026-06-20' }), 600, 'the Leistungsdatum of the document');
    assert.equal(doc({ supplyDate: '2026-06-20' }, { supplyDate: '2026-09-02' }), 900, 'the one of the line before it');
    must('quotes_create', { contactId, lines: [{ itemId, quantityMilli: 1000, supplyDate: '2026-06-20' }] }, '2026-08-05');
    assert.equal(last('document_line', 'unit_price_minor'), 800, 'a quote line without a fill: the day of the document');
    must('sales_order_create', { contactId, lines: [{ itemId, quantityMilli: 1000 }] }, '2026-09-05');
    assert.equal(last('so_line', 'unit_price_rappen'), 900, 'an order: the day it is made');
    must('deals_create', { contactId, title: 'Chance', lines: [{ itemId, quantityMilli: 1000 }] });
    assert.equal(last('deal_line', 'unit_price_minor'), 700, 'a deal: today');
    for (const mode of ['template', 'item_current']) {
      must('settings_set', { key: 'recurring.item_price', value: mode });
      const { schedule } = must('create_recurring_schedule', { contactId, interval: 'monthly', anchorDate: '2026-08-01', lines: [{ itemId, fillFromItem: true, quantityMilli: 1000 }] });
      assert.equal(schedule.lines[0].unitPriceMinor, 700, 'a template: today');
      const run = getAction('run_due_recurring').run({ ...w.ctx, clock: fixedClock('2026-09-20T08:00:00.000Z'), origin: undefined }, { workspaceId: w.workspaceId, scheduleId: schedule.id });
      assert.ok(run.ok, JSON.stringify(run));
      const billed = w.store.db.prepare("SELECT unit_price_minor AS p FROM document_line WHERE document_id IN (SELECT document_id FROM recurring_run_log WHERE schedule_id = ? AND document_id IS NOT NULL) ORDER BY rowid").all(schedule.id).map((x) => x.p);
      assert.ok(billed.length > 0);
      assert.ok(billed.every((p) => p === (mode === 'template' ? 700 : 900)), `${mode}: ${billed}, the day the run is made, also for the period it catches up`);
    }
    for (const [verb, read] of [['price_resolve', (x) => x.priceMinor], ['price_explain', (x) => x.priceMinor]]) assert.equal(read(must(verb, { itemId, contactId })), 700, `${verb} without a day: today`);
    assert.equal(must('price_sheet', { items: [itemId], columns: [{ contactId }] }).rows[0].cells[0].priceMinor, 700);
  });

  test('the door costs nothing beside the resolver', async () => {
    const { chargedPrice } = await import('../../dist/core/sales/chargedPrice.js');
    const { resolvePriceDetailed } = await import('../../dist/core/sales/priceLists.js');
    const { w, items, contacts } = run(2, 'on', { steps: 0 });
    const ask = { itemId: items[0], contactId: contacts[1], at: DAY, quantityMilli: 3000 };
    for (const opts of [{}, { trail: true }, { ignoreArchived: true, segments: ['S2'] }, { ignoreSegments: true }, { ignoreContactLists: true, waitingSegments: true }]) {
      assert.deepEqual(chargedPrice(w.ctx, ask, opts), resolvePriceDetailed(w.ctx, ask, opts));
    }
    // The least of many short rounds, taken in turn: load on the machine lengthens some rounds, never all of them.
    const time = (f) => { const t = process.hrtime.bigint(); for (let i = 0; i < 40; i += 1) f(w.ctx, ask); return Number(process.hrtime.bigint() - t) / 40 / 1e6; };
    let [door, direct] = [Infinity, Infinity];
    for (let i = 0; i < 40; i += 1) { door = Math.min(door, time(chargedPrice)); direct = Math.min(direct, time(resolvePriceDetailed)); }
    assert.ok(door - direct <= 0.05, `${(door - direct).toFixed(4)} ms more a price`);
  });
}
