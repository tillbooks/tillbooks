// @ts-nocheck
/**
 * Non-author critic of 23.12.2026: a price row that names the item's own unit (`priceLists.ts`) meets an invoice that departs
 * from its quote (`agreedPrice.ts`). Random lives of draft invoices made from quotes, held against a model that shares no code
 * with the engine, and the ways into the line that do not go through `document_edit`. A `todo` is a finding of
 * docs/planning/critics/train-10-price-meeting-critic-2312.md and states what should hold. Every figure is invented.
 */
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { handleRest } from '../../dist/api/rest.js';
import { book } from './so-w0-support.mjs';

const TODAY = '2026-07-16';
/** Every book is closed after its seed or its test: an open one holds its whole database in memory. */
const books = new Set();
const closeAll = () => {
  for (const store of books) store.close();
  books.clear();
};
afterEach(closeAll);
/** `CRITIC_SEEDS=200-239` runs other seeds than the committed ones; at most 40 per process. */
const [FIRST, LAST] = (process.env.CRITIC_SEEDS ?? '1-24').split('-').map(Number);
const seeds = (step = 1) => Array.from({ length: Math.min(40, LAST - FIRST + 1) }, (_, i) => FIRST + i).filter((n) => n % step === 0);
/** One of the unit in kg, as a fraction. */
const UNITS = { kg: [1, 1], Sack: [25, 1], Pack: [1, 4], Prise: [1, 1000] };
const named = (unit) => (unit === 'kg' ? { unit } : { unit, unitNum: UNITS[unit][0], unitDen: UNITS[unit][1] });

/** mulberry32: the same lives on every run. */
function random(seed) {
  let s = seed;
  return (n) => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
}

/** The price of one `to` of a price per `from`, rounded half away from zero (no price here is negative). */
function carried(minor, from, to) {
  const num = BigInt(minor) * BigInt(UNITS[from][1]) * BigInt(UNITS[to][0]);
  const den = BigInt(UNITS[from][0]) * BigInt(UNITS[to][1]);
  return Number((2n * num + den) / (2n * den));
}

function world({ spelling = 'kg', settings = {}, on = {} } = {}) {
  const w = book({ name: 'Muster Handel GmbH', ...on });
  books.add(w.store);
  const run = (verb, input) => w.run(verb, { ...input, idempotencyKey: w.key('k') });
  const must = (verb, input) => w.must(verb, { ...input, idempotencyKey: w.key('k') });
  for (const [key, value] of Object.entries({ 'items.units': 'on', 'sales_orders.invoicing_policy': 'ordered', ...settings })) must('settings_set', { key, value });
  const itemId = must('create_item', { name: 'Mehl', sku: 'Mehl', unit: 'kg', kind: 'product', defaultUnitPriceMinor: 2000, defaultTaxCode: 'UST81' }).item.id;
  w.must('update_item', { itemId, patch: { priceGroup: 'MEHL' } });
  for (const [unit, [num, den]] of Object.entries(UNITS)) if (unit !== 'kg') must('item_unit_set', { itemId, unit, num, den });
  const contactId = must('create_contact', { name: 'Bäckerei Muster', partyRole: 'customer' }).contact.id;
  const otherId = must('create_contact', { name: 'Kundin Zwei', partyRole: 'customer' }).contact.id;
  const priceListId = must('price_lists_upsert', { name: 'Bäckerei Muster', contactId }).priceList.id;
  /** A row per kg, in the spelling of this world: it names the item's own unit, or none. */
  const row = (more = {}) =>
    must('price_lists_set_group_price', { priceListId, priceGroup: 'MEHL', validFrom: '2020-01-01', ...(spelling === 'kg' ? { unit: 'kg' } : {}), ...(more.adjustBp === undefined && more.adjustMinor === undefined ? { priceMinor: 1500 } : {}), ...more });
  const accepted = (lines) => {
    const quoteId = must('quotes_create', { contactId, lines }).document.id;
    must('quotes_send', { quoteId });
    must('quotes_accept', { quoteId });
    return quoteId;
  };
  const bill = (quoteId, more = {}) => must('quotes_convert', { quoteId, to: 'invoice', target: 'invoice', ...more }).document.id;
  const rows = (documentId) => w.store.db.prepare('SELECT * FROM document_line WHERE document_id = ? ORDER BY position').all(documentId);
  const read = (documentId) => w.must('get_document', { documentId });
  const told = (documentId) => read(documentId).agreedPriceDiffers.map((d) => [d.position, d.field, d.order, d.invoice]);
  const set = (documentId, n, fields) => run('document_edit', { documentId, ops: [{ op: 'line_set', lineId: rows(documentId)[n].id, fields }] });
  const head = (documentId, fields) => run('document_edit', { documentId, ops: [{ op: 'set', fields }] });
  const issue = (invoiceId, more = {}) => run('issue_invoice', { invoiceId, ...more });
  const entry = (documentId) => {
    const lines = w.store.db.prepare('SELECT jl.* FROM journal_line jl JOIN document d ON d.posted_entry_id = jl.entry_id WHERE d.id = ? ORDER BY jl.rowid').all(documentId);
    assert.ok(lines.length > 1, 'booked');
    return lines.map((l) => [l.account_id, l.debit_minor, l.credit_minor]);
  };
  return { w, run, must, itemId, contactId, otherId, row, accepted, bill, rows, read, told, set, head, issue, entry };
}
const departed = (r) => (r.warnings ?? []).filter((x) => x.code === 'agreed_price_differs').flatMap((x) => x.lines.map((l) => [l.position, l.field, l.order, l.invoice]));

/** One life: a quote, rows written around it, random acts on the draft, the issue. Returns everything a caller was answered. */
function life(seed, spelling, { mixed = false } = {}) {
  const rnd = random(seed);
  const pick = (list) => list[rnd(list.length)];
  const reprice = pick(['on_change', 'on_change', 'keep']);
  const asks = pick(['warn', 'reason']);
  const s = world({ spelling, settings: { 'documents.reprice_lines': reprice, 'documents.agreed_price_differs': asks } });
  let from = 0;
  const write = () => {
    from += 1;
    // Each row begins later than the one before, so no two of one spelling ever overlap by mistake.
    const kind = pick([{ priceMinor: 100 * (5 + rnd(30)) }, { priceMinor: 1500, minQtyMilli: 10_000 }, { adjustBp: -1000 }, { adjustMinor: -100 }, { priceMinor: 2000 }]);
    return s.run('price_lists_set_group_price', { priceListId: s.w.store.db.prepare('SELECT id FROM price_list WHERE contact_id = ?').get(s.contactId).id, priceGroup: 'MEHL', validFrom: `2026-0${Math.min(from, 6)}-0${1 + (from % 9)}`, ...((mixed ? rnd(2) === 0 : spelling === 'kg') ? { unit: 'kg' } : {}), ...kind }).ok;
  };
  if (rnd(3) === 0) write();
  const lines = Array.from({ length: 1 + rnd(3) }, () => {
    const unit = pick(['kg', 'kg', 'Sack', 'Pack']);
    return { itemId: s.itemId, quantityMilli: 1000 * (1 + rnd(30)), ...(rnd(2) === 0 && unit === 'kg' ? {} : named(unit)), ...(rnd(3) === 0 ? { unitPriceMinor: 100 * (3 + rnd(60)), ...named(unit) } : {}) };
  });
  const quoteId = s.accepted(lines);
  const quoted = s.rows(quoteId).map((l) => ({ minor: l.unit_price_minor, unit: l.unit_num === null ? 'kg' : l.unit }));
  if (rnd(3) > 0) write();
  const id = s.bill(quoteId);
  const log = [];
  const count = { kept: 0, asked: 0, told: 0, refused: 0 };
  const unitOf = (l) => (l.unit_num === null ? 'kg' : l.unit);
  const doc = () => s.w.store.db.prepare('SELECT * FROM document WHERE id = ?').get(id);
  const check = (what) => {
    const now = s.rows(id);
    const expected = now.flatMap((l, i) => {
      const due = carried(quoted[i].minor, quoted[i].unit, unitOf(l));
      // A price that rounds away to 0.00 is told with the whole price that was lost (US-A10.32).
      if (due === 0 && l.unit_price_minor === 0) return [[i + 1, 'unitPriceMinor', quoted[i].minor, 0]];
      return l.unit_price_minor === due ? [] : [[i + 1, 'unitPriceMinor', due, l.unit_price_minor]];
    });
    assert.deepEqual(s.told(id), expected, `${seed} ${what}: told is what differs`);
    count.told += expected.length;
    return expected;
  };
  check('billed');
  for (let step = 0; step < 10; step += 1) {
    const before = s.rows(id);
    const headBefore = doc();
    const n = rnd(before.length);
    const act = pick(['quantity', 'quantity', 'unit', 'unit', 'date', 'headDate', 'contact', 'rewrite', 'ask', 'ask', 'typed', 'row', 'undo', 'text']);
    let r;
    let touched = null;
    if (act === 'quantity') r = s.set(id, (touched = n), { quantityMilli: 1000 * (1 + rnd(40)) });
    else if (act === 'unit') r = s.set(id, (touched = n), named(pick(Object.keys(UNITS))));
    else if (act === 'date') r = s.set(id, (touched = n), { supplyDate: pick(['2026-01-15', '2026-04-15', TODAY]) });
    else if (act === 'text') r = s.set(id, (touched = n), { description: `Text ${step}` });
    else if (act === 'ask') r = s.set(id, (touched = n), { price: 'calculated' });
    else if (act === 'typed') r = s.set(id, (touched = n), { unitPriceMinor: 100 * (3 + rnd(60)) });
    else if (act === 'headDate') r = s.head(id, { supplyDate: pick(['2026-02-15', TODAY]) });
    else if (act === 'contact') r = s.head(id, { contactId: pick([s.contactId, s.otherId]) });
    else if (act === 'rewrite') r = s.run('update_document', { documentId: id, patch: { lines: before.map((l) => ({ id: l.id, itemId: l.item_id, quantityMilli: l.quantity_milli + 1000, unitPriceMinor: l.unit_price_minor, taxCode: l.tax_code, supplyDate: l.supply_date, ...(l.unit === null ? {} : l.unit_num === null ? { unit: l.unit } : { unit: l.unit, unitNum: l.unit_num, unitDen: l.unit_den }) })) } });
    else if (act === 'row') {
      log.push([act, write()]);
      assert.deepEqual(s.rows(id), before, `${seed} ${step}: a new list price touches no line`);
      continue;
    } else {
      const revisionId = s.w.must('document_history', { documentId: id }).undoable;
      if (!revisionId) continue;
      r = s.run('document_undo', { documentId: id, revisionId });
    }
    const after = s.rows(id);
    log.push([act, touched, r.ok ? 'ok' : r.error, r.repriced, r.priceKept, r.priceConverted, after.map((l) => [l.unit_price_minor, l.price_origin, l.quantity_milli, l.unit_num])]);
    const what = `${seed} ${step} ${act} ${JSON.stringify(log.at(-1))}`;
    if (!r.ok) {
      count.refused += 1;
      assert.deepEqual(after, before, `${what}: a refusal changes nothing`);
      continue;
    }
    for (const [i, l] of after.entries()) {
      const was = before[i];
      if (act === 'undo') continue;
      if (was.price_origin === 'source' && !(i === touched && (act === 'ask' || act === 'typed'))) {
        assert.deepEqual([l.unit_price_minor, l.price_origin], [carried(quoted[i].minor, quoted[i].unit, unitOf(l)), 'source'], `${what}: an agreed line keeps what was agreed`);
        count.kept += 1;
      }
      const moved = act === 'rewrite' || act === 'headDate' || act === 'contact' || i === touched;
      // What the price depends on, by value: the same customer set again is no change, and a line with its own day does not follow the document's.
      const dayOf = (l, head) => l.supply_date ?? head.supply_date;
      const depends = was.quantity_milli !== l.quantity_milli || unitOf(was) !== unitOf(l) || dayOf(was, headBefore) !== dayOf(l, doc()) || headBefore.contact_id !== doc().contact_id;
      if (was.price_origin === 'calculated' && l.price_origin === 'calculated' && !depends && act !== 'ask') assert.equal(l.unit_price_minor, was.unit_price_minor, `${what}: nothing changed, nothing asked`);
      if ((i === touched && act === 'ask') || (was.price_origin === 'calculated' && moved && depends && act !== 'typed' && reprice === 'on_change')) {
        const list = s.w.run('price_resolve', { itemId: s.itemId, contactId: doc().contact_id, at: l.supply_date ?? doc().supply_date ?? TODAY, quantityMilli: l.quantity_milli, ...(unitOf(l) === 'kg' ? {} : { unit: unitOf(l) }) });
        if (list.ok) assert.deepEqual([l.unit_price_minor, l.price_origin], [list.priceMinor, 'calculated'], `${what}: the list's own answer`);
        else assert.equal(r.priceKept?.some((k) => k.position === i + 1), true, `${what}: a price the list refuses is named`);
        if (list.ok && l.unit_price_minor !== was.unit_price_minor) assert.equal(r.repriced.some((m) => m.position === i + 1 && m.beforeMinor === was.unit_price_minor && m.afterMinor === l.unit_price_minor), true, `${what}: the move is answered`);
        count.asked += 1;
      }
    }
    check(what);
  }
  const expected = check('before the issue');
  const lost = s.rows(id).some((l, i) => l.unit_price_minor === 0 && quoted[i].minor !== 0);
  let done = s.issue(id);
  if (asks === 'reason' && expected.length > 0) {
    assert.deepEqual([done.error, done.deviations?.map((d) => [d.position, d.field, d.order, d.invoice])], ['order_line_differs', expected], `${seed}: asked`);
    done = s.issue(id, { overrideReason: 'Abgemacht am Telefon' });
  }
  if (lost) return { log, count };
  assert.equal(done.ok, true, `${seed} ${JSON.stringify(done).slice(0, 300)}`);
  if (asks === 'warn') assert.deepEqual(departed(done), expected, `${seed}: named at the issue`);
  // The same lines with the same prices, typed on an invoice nobody quoted: the same amounts are booked.
  const plain = s.must('create_document', { type: 'invoice', contactId: doc().contact_id, supplyDate: doc().supply_date ?? undefined, lines: s.rows(id).map((l) => ({ itemId: l.item_id, quantityMilli: l.quantity_milli, unitPriceMinor: l.unit_price_minor, taxCode: l.tax_code, ...(l.supply_date === null ? {} : { supplyDate: l.supply_date }), ...named(unitOf(l)) })) }).document.id;
  assert.equal(s.issue(plain).ok, true);
  assert.deepEqual(s.entry(id), s.entry(plain), `${seed}: booked as it stands`);
  const net = s.rows(id).reduce((sum, l) => sum + Math.round((l.unit_price_minor * l.quantity_milli) / 1000), 0);
  assert.equal(doc().subtotal_minor, net, `${seed}: the net amount`);
  log.push(['issue', done.document.totalMinor, departed(done)]);
  return { log, count };
}

test('1 random lives: an agreed line moves only when asked by name, told is exactly what differs, and it is booked as it stands', () => {
  const sum = { kept: 0, asked: 0, told: 0, refused: 0, seeds: 0 };
  for (const seed of seeds()) {
    for (const [k, v] of Object.entries(life(seed, 'kg', { mixed: seed % 3 === 0 }).count)) sum[k] += v;
    sum.seeds += 1;
    closeAll();
  }
  console.log(`# tried ${JSON.stringify(sum)}`);
  if (process.env.CRITIC_SEEDS === undefined) assert.ok(sum.kept > 100 && sum.asked > 30 && sum.told > 100, `everything was tried: ${JSON.stringify(sum)}`);
});

test('2 a row that names the own unit and one that names none give the same life, answer for answer', () => {
  for (const seed of seeds(3)) {
    const kg = life(seed, 'kg').log;
    closeAll();
    assert.deepEqual(kg, life(seed, 'none').log, `seed ${seed}`);
    closeAll();
  }
});

const LINE = (s, more = {}) => ({ itemId: s.itemId, quantityMilli: 1000, ...more });
/** Price, origin, what is told: one line of a draft or an issued invoice. */
const state = (s, id, n = 0) => {
  const l = s.rows(id)[n];
  return [l.unit_price_minor, l.price_origin, s.told(id).filter((d) => d[0] === n + 1).map((d) => d.slice(1))];
};
const ON = (due, price) => [['unitPriceMinor', due, price]];

test('3 items.units off and on again: only a line that was asked by name follows the list, and it is told each time', () => {
  const s = world();
  const quoteId = s.accepted([LINE(s), LINE(s, named('Sack')), LINE(s)]);
  s.row();
  const id = s.bill(quoteId);
  s.set(id, 0, { price: 'calculated' });
  s.set(id, 1, { price: 'calculated' });
  assert.deepEqual([state(s, id, 0), state(s, id, 1)], [[1500, 'calculated', ON(2000, 1500)], [37_500, 'calculated', ON(50_000, 37_500)]]);
  s.must('settings_set', { key: 'items.units', value: 'off' });
  assert.deepEqual([state(s, id, 0)[0], state(s, id, 1)[0]], [1500, 37_500], 'a setting moves no line');
  const one = s.set(id, 0, { quantityMilli: 2000 });
  assert.deepEqual([one.repriced.map((r) => [r.beforeMinor, r.afterMinor]), state(s, id, 0)], [[[1500, 2000]], [2000, 'calculated', []]], 'a row that names a unit counts nowhere while units are off');
  const sack = s.set(id, 1, { quantityMilli: 2000 });
  assert.deepEqual([sack.ok ? state(s, id, 1) : s.rows(id)[1].unit_price_minor], [sack.ok ? [37_500, 'calculated', ON(50_000, 37_500)] : 37_500], JSON.stringify(sack));
  s.set(id, 2, { quantityMilli: 7000 });
  assert.deepEqual(state(s, id, 2), [2000, 'source', []]);
  s.must('settings_set', { key: 'items.units', value: 'on' });
  for (const n of [0, 2]) s.set(id, n, { quantityMilli: 3000 });
  assert.deepEqual([state(s, id, 0), state(s, id, 2)], [[1500, 'calculated', ON(2000, 1500)], [2000, 'source', []]]);
});

test('4 the item gets the unit its price names only after the quote: the agreed price stays, the list price is told', () => {
  const s = world();
  s.w.store.db.prepare('UPDATE item SET unit = NULL WHERE id = ?').run(s.itemId);
  s.row();
  const id = s.bill(s.accepted([LINE(s)]));
  s.w.must('update_item', { itemId: s.itemId, patch: { unit: 'kg' } });
  s.set(id, 0, { quantityMilli: 2000 });
  assert.deepEqual(state(s, id), [2000, 'source', []]);
  s.set(id, 0, named('Sack'));
  assert.deepEqual(state(s, id), [50_000, 'source', []]);
  s.set(id, 0, { price: 'calculated' });
  assert.deepEqual(state(s, id), [37_500, 'calculated', ON(50_000, 37_500)]);
  // From one unit to another the item can not go while the quote or its draft counts in it.
  assert.equal(s.w.run('update_item', { itemId: s.itemId, patch: { unit: 'g' } }).error, 'main_unit_in_use');
});

test('5 a row in another currency, one below zero and one that is not exact: the agreed line is never asked, by name it is refused and keeps its price', () => {
  for (const [more, unit, error] of [[{ priceMinor: 1500, currency: 'EUR' }, 'kg', 'currency_mismatch'], [{ adjustMinor: -3000 }, 'kg', 'invalid_price'], [{ priceMinor: 1501 }, 'Prise', 'unit_conversion_inexact']]) {
    const s = world();
    const quoteId = s.accepted([LINE(s, named(unit))]);
    s.row(more);
    const id = s.bill(quoteId);
    const due = carried(2000, 'kg', unit);
    s.set(id, 0, { quantityMilli: 9000 });
    assert.deepEqual(state(s, id), [due, 'source', []], error);
    assert.equal(s.set(id, 0, { price: 'calculated' }).error, error);
    assert.deepEqual(state(s, id), [due, 'source', []], error);
    // Asked before the row existed, the line follows the list: what it can not answer is named, and the price stands.
    const t = world();
    const asked = t.bill(t.accepted([LINE(t, named(unit))]));
    t.set(asked, 0, { price: 'calculated' });
    t.row(more);
    const r = t.set(asked, 0, { quantityMilli: 9000 });
    assert.deepEqual([r.priceKept.map((k) => [k.priceMinor, k.reason]), state(t, asked)], [[[due, error]], [due, 'calculated', []]], error);
  }
});

test('6 a line from before the origin column: typed keeps the agreed price, calculated is asked and told', () => {
  for (const [filled, unit, after] of [[null, 'kg', [2000, 'typed', []]], [2000, 'kg', [1500, 'calculated', ON(2000, 1500)]], [null, 'Sack', [50_000, 'source', []]], [2000, 'Sack', [37_500, 'calculated', ON(50_000, 37_500)]]]) {
    const s = world();
    const quoteId = s.accepted([LINE(s)]);
    s.row();
    const id = s.bill(quoteId);
    s.w.store.db.prepare('UPDATE document_line SET price_origin = NULL, agreed_price_minor = NULL, agreed_unit = NULL, filled_price_minor = ? WHERE document_id = ?').run(filled, id);
    s.set(id, 0, unit === 'kg' ? { quantityMilli: 3000 } : named(unit));
    assert.deepEqual(state(s, id), after, `${filled} ${unit}`);
  }
});

test('7 over an order: an A10 order is held like a quote, a D03 order asks for the reason under both settings', () => {
  for (const asks of ['warn', 'reason']) {
    const s = world({ settings: { 'documents.agreed_price_differs': asks } });
    const quoteId = s.accepted([LINE(s, { quantityMilli: 4000 })]);
    s.row();
    const salesOrderId = s.must('sales_order_from_quote', { quoteId }).salesOrder.id;
    s.must('sales_order_confirm', { salesOrderId });
    const id = s.must('sales_order_invoice', { salesOrderId }).invoiceId;
    s.set(id, 0, { quantityMilli: 3000 });
    assert.deepEqual(state(s, id), [2000, 'source', []]);
    s.set(id, 0, { price: 'calculated' });
    s.set(id, 0, { quantityMilli: 2000 });
    const refused = s.issue(id);
    assert.deepEqual([refused.error, refused.deviations.map((d) => [d.field, d.order, d.invoice])], ['order_line_differs', ON(2000, 1500)]);
    assert.equal(s.issue(id, { overrideReason: 'Abgemacht' }).ok, true);

    const t = world({ settings: { 'documents.agreed_price_differs': asks } });
    const second = t.accepted([LINE(t, { quantityMilli: 4000 })]);
    t.row();
    const order = t.must('quotes_convert', { quoteId: second, to: 'order' }).document.id;
    t.set(order, 0, { quantityMilli: 5000 });
    for (const to of ['issued', 'sent', 'accepted', 'confirmed']) t.run('transition_document', { documentId: order, to });
    const billed = t.must('convert_document', { documentId: order, toType: 'invoice' }).document.id;
    t.set(billed, 0, { quantityMilli: 1000 });
    assert.deepEqual(state(t, billed), [2000, 'source', []]);
    t.set(billed, 0, { price: 'calculated' });
    assert.deepEqual(state(t, billed), [1500, 'calculated', ON(2000, 1500)]);
    assert.equal(t.issue(billed).ok, asks === 'warn');
  }
});

test('8 the draft hint, the undo, a duplicate, a part of the quote and the credit note', () => {
  const s = world({ settings: { 'masterdata.drafts': 'refresh' } });
  const quoteId = s.accepted([LINE(s), LINE(s, { quantityMilli: 20_000 })]);
  const id = s.bill(quoteId, { positions: [2] });
  const hint = () => s.w.must('document_item_changes', { documentId: id });
  const undo = () => s.must('document_undo', { documentId: id, revisionId: s.w.must('document_history', { documentId: id }).undoable });
  // Asked while the list still says the agreed price, and taken back: the line is agreed again, and no hint may move it.
  s.set(id, 0, { price: 'calculated' });
  undo();
  s.row({ minQtyMilli: 10_000 });
  assert.deepEqual([state(s, id), hint().changes], [[2000, 'source', []], []]);
  // Asked and left: the list moves on, the hint offers it, and what is taken is told.
  s.set(id, 0, { price: 'calculated' });
  s.row({ minQtyMilli: 10_000, validFrom: '2020-02-01', priceMinor: 1400 });
  const offered = hint();
  assert.deepEqual(offered.changes.map((c) => [c.field, c.from, c.to]), [['unitPriceMinor', 1500, 1400]]);
  s.must('document_item_changes_apply', { documentId: id, version: offered.version });
  assert.deepEqual(state(s, id), [1400, 'calculated', [['unitPriceMinor', 2000, 1400]]]);
  s.set(id, 0, { quantityMilli: 9000 });
  assert.deepEqual(state(s, id), [2000, 'calculated', []], 'below the break the list says the agreed price');
  s.set(id, 0, { quantityMilli: 20_000 });
  const done = s.issue(id);
  assert.deepEqual([departed(done), done.document.subtotalMinor], [[[1, 'unitPriceMinor', 2000, 1400]], 28_000]);
  const credit = s.must('create_credit_note', { fromInvoiceId: id, mode: 'full' }).document.id;
  assert.deepEqual([s.rows(credit)[0].unit_price_minor, s.set(credit, 0, { price: 'calculated' }).error], [1400, 'credit_note_lines_derived']);
  // A duplicate of an untouched invoice keeps the agreed price whatever its quantity.
  const t = world();
  const first = t.bill(t.accepted([LINE(t)]));
  t.row();
  const copy = t.must('duplicate_document', { documentId: first }).document.id;
  t.set(copy, 0, { quantityMilli: 12_000 });
  assert.deepEqual(state(t, copy), [2000, 'source', []]);
});

test('9 the agent asks the list itself and proposes the issue: the card names it, a later row moves neither the draft nor the card', () => {
  const s = world();
  const agent = (verb, input) => handleRest(verb, { workspaceId: s.w.workspaceId, idempotencyKey: s.w.key('a'), ...input }, { store: s.w.store, clock: s.w.ctx.clock, ids: s.w.ids, actor: 'agent' }).body;
  const quoteId = s.accepted([LINE(s), LINE(s, named('Sack'))]);
  s.row();
  const id = s.bill(quoteId);
  const asked = agent('document_edit', { documentId: id, ops: s.rows(id).map((l) => ({ op: 'line_set', lineId: l.id, fields: { price: 'calculated' } })) });
  assert.equal(asked.ok, true, JSON.stringify(asked).slice(0, 300));
  const proposed = agent('issue_invoice', { invoiceId: id });
  assert.equal(proposed.drafted, true, JSON.stringify(proposed).slice(0, 300));
  const card = () => {
    const a = s.w.must('list_drafted_actions', { status: 'pending' }).actions.find((x) => x.actionId === proposed.actionId);
    return [(a.figures.departures ?? []).map((d) => [d.position, d.field, d.order, d.invoice]), a.figures.amountMinor, a.changedSinceProposal];
  };
  const expected = [[1, 'unitPriceMinor', 2000, 1500], [2, 'unitPriceMinor', 50_000, 37_500]];
  assert.deepEqual(card(), [expected, 39_000, false]);
  s.row({ validFrom: '2020-02-01', priceMinor: 900 });
  assert.deepEqual(card(), [expected, 39_000, false]);
  const done = s.w.must('approve_drafted_action', { actionId: proposed.actionId });
  assert.deepEqual([departed(done.result), s.told(id)], [expected, expected]);
});

test('10 the same key again changes nothing, and another company with the same article stays as it was', () => {
  const s = world();
  const other = world({ on: { store: s.w.store, ids: s.w.ids } });
  const theirs = other.bill(other.accepted([LINE(other)]));
  const seen = () => JSON.stringify([other.rows(theirs), other.read(theirs), other.w.store.db.prepare('SELECT * FROM audit_log WHERE workspace_id = ?').all(other.w.workspaceId)]);
  const before = seen();
  const quoteId = s.accepted([LINE(s)]);
  s.row();
  const id = s.bill(quoteId);
  const act = { documentId: id, ops: [{ op: 'line_set', lineId: s.rows(id)[0].id, fields: { price: 'calculated' } }], idempotencyKey: 'once' };
  const first = s.w.run('document_edit', act);
  const revisions = () => s.w.store.db.prepare('SELECT draft_version FROM document WHERE id = ?').get(id).draft_version;
  const version = revisions();
  assert.deepEqual([s.w.run('document_edit', act).repriced, revisions()], [first.repriced, version]);
  const issued = s.w.run('issue_invoice', { invoiceId: id, idempotencyKey: 'issue once' });
  const again = s.w.run('issue_invoice', { invoiceId: id, idempotencyKey: 'issue once' });
  assert.deepEqual([departed(issued), departed(again)], [[[1, 'unitPriceMinor', 2000, 1500]], [[1, 'unitPriceMinor', 2000, 1500]]]);
  const count = (sql) => s.w.store.db.prepare(sql).get(s.w.workspaceId).n;
  assert.deepEqual([count('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?'), count("SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ? AND action = 'agreed_price_departed'")], [1, 1]);
  assert.equal(seen(), before);
  assert.deepEqual(state(other, theirs), [2000, 'source', []]);
});

/** Finding 1, older than the meeting: `b39437059` alone does the same with a row that names no unit. */
for (const spelling of ['kg', 'none']) {
  test(`11 a rewrite that names neither the line nor its price (row: ${spelling}) does not lose the quote in silence`, { todo: 'finding 1' }, () => {
    const s = world({ spelling, settings: { 'documents.agreed_price_differs': 'reason' } });
    const quoteId = s.accepted([LINE(s)]);
    s.row();
    const id = s.bill(quoteId);
    const r = s.run('update_document', { documentId: id, patch: { lines: [{ itemId: s.itemId, quantityMilli: 2000, taxCode: 'UST81' }] } });
    // Refused, or the agreed price, or told: any of the three. Today: 15.00, `repriced` absent, nothing told, issued without a question.
    const [price, , told] = state(s, id);
    assert.ok(!r.ok || price === 2000 || told.length > 0, JSON.stringify([r.ok, price, told, r.repriced ?? null, s.issue(id).ok]));
  });
}
