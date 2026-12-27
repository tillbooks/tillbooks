// @ts-nocheck
/**
 * D00 US-D00.37: `item_unit_moves` names the lines of open records that store another size (`written`), and `item_unit_set`
 * which kinds of them there are (`keeps`). Every place that stores a line with the size of its unit (`stamped` in
 * `UNIT_COLUMNS`) is walked here: written with 12, named, and gone from the answer once its record is done; and what its
 * ordinary next step after the day writes, so that nobody changes that unseen. A new such place without a walk fails.
 * Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book, stockItem, deliver } from './so-w0-support.mjs';
import { getAction } from '../../dist/api/registry.js';
import { makeContext } from '../../dist/core/context.js';
import { fixedClock } from '../../dist/core/clock.js';
import { UNIT_COLUMNS } from '../../dist/core/sales/itemUnits.js';

const [FEB, AFTER] = ['2027-02-01', '2027-02-05T09:00:00.000Z'];

function world() {
  const w = book({ name: 'Muster Elektrohandel GmbH', at: '2027-01-20T09:00:00.000Z' });
  const set = (key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key('set') });
  set('items.units', 'on');
  set('sales_orders.call_off', 'on');
  const { itemId, locationId } = stockItem(w, 1236, 'LED-Röhre 120 cm');
  w.must('update_item', { itemId, patch: { unit: 'piece', defaultUnitPriceMinor: 90 } });
  const size = (over) => w.must('item_unit_set', { itemId, unit: 'Karton', reason: 'neu gepackt', idempotencyKey: w.key('u'), ...over });
  size({ num: 12 });
  const at = (day) => {
    const ctx = makeContext(w.store, { workspaceId: w.workspaceId, actor: w.ctx.actor, clock: fixedClock(day), ids: w.ids });
    return (verb, input) => {
      const r = getAction(verb).run({ ...ctx, origin: undefined }, { workspaceId: w.workspaceId, idempotencyKey: w.key('later'), ...input });
      assert.equal(r.ok, true, `${verb}: ${JSON.stringify(r)}`);
      return r;
    };
  };
  const moves = (over = {}) => w.must('item_unit_moves', { itemId, day: FEB, unit: 'Karton', num: 10, ...over });
  const rows = (sql) => w.store.db.prepare(sql).all().map((r) => Object.values(r));
  const line = (over = {}) => ({ itemId, description: 'Röhren', quantityMilli: 2000, unit: 'Karton', unitPriceMinor: 1080, taxCode: 'UST81', ...over });
  return { ...w, set, itemId, locationId, size, at, moves, rows, line };
}

const WORK = { description: 'Montage', quantityMilli: 1000, unitPriceMinor: 9000, taxCode: 'UST81' };
const documents = (w) => w.rows("SELECT unit_num, quantity_milli, unit_price_minor FROM document_line WHERE unit = 'Karton' ORDER BY rowid");
const serie = (w, over = {}) => w.must('create_recurring_schedule', { contactId: w.contactId, lines: [w.line()], interval: 'monthly', anchorDate: '2027-02-04', dueDays: 30, idempotencyKey: w.key('r'), ...over }).schedule.id;
const run = (w) => (w.at(AFTER)('run_due_recurring', {}), documents(w));
const agreement = (w, over = {}) => w.must('sales_agreement_save', { contactId: w.contactId, lines: [w.line({ quantityMilli: 5000 })], idempotencyKey: w.key('a'), ...over });
const order = (w) => {
  const o = w.must('sales_order_create', { contactId: w.contactId, lines: [w.line(), WORK], idempotencyKey: w.key('o') });
  w.must('sales_order_confirm', { salesOrderId: o.salesOrder.id, idempotencyKey: w.key('c') });
  return { id: o.salesOrder.id, line: o.lines[0].id };
};
const request = (w, lines = 1) => {
  w.supplier = w.must('create_contact', { name: 'Lieferant AG', partyRole: 'vendor', idempotencyKey: w.key('v') }).contact.id;
  const r = w.must('requisition_upsert', { neededBy: '2027-03-31', description: 'Lager', lines: Array.from({ length: lines }, () => ({ itemId: w.itemId, description: 'Röhren', qtyMilli: 2000, uom: 'Karton', estimatedUnitCostRappen: 600 })), idempotencyKey: w.key('q') });
  return r.requisition.id;
};
const ordered = (w, id, act = (v, i) => w.must(v, { idempotencyKey: w.key('q'), ...i }), lines = [{ lineId: w.rows('SELECT id FROM requisition_line')[0][0], qtyMilli: 2000 }]) => {
  act('requisition_submit', { requisitionId: id });
  if (w.rows('SELECT status FROM requisition')[0][0] === 'pending_approval') act('requisition_approve', { requisitionId: id });
  act('requisition_convert_to_po', { requisitionId: id, supplierContactId: w.supplier, lines });
  return w.rows('SELECT uom_factor, converted_qty_milli FROM requisition_line').concat(w.rows('SELECT qty * COALESCE(purchase_factor, 1) FROM po_line'));
};

/** Per place: `write` it with 12; `next` is its next step after the day and what that wrote; `finish` leaves nothing to come. */
const WALKS = {
  document_line: {
    kind: 'document',
    write: (w) => w.must('create_document', { type: 'invoice', contactId: w.contactId, lines: [w.line()], idempotencyKey: w.key('d') }).document.id,
    next: (w, id) => (w.at(AFTER)('issue_invoice', { invoiceId: id }), documents(w)),
    wrote: [[12, 2000, 1080]],
    finish: (w, id) => w.must('issue_invoice', { invoiceId: id, idempotencyKey: w.key('i') }),
  },
  so_line: {
    kind: 'sales_order',
    write: order,
    next: (w, o) => {
      const act = w.at(AFTER);
      const note = act('delivery_note_create', { salesOrderId: o.id, locationId: w.locationId }).deliveryNote.id;
      act('delivery_note_issue', { deliveryNoteId: note });
      act('sales_order_invoice', { salesOrderId: o.id });
      return [...w.rows('SELECT SUM(qty) FROM stock_movement'), ...documents(w)];
    },
    wrote: [[1236 - 24], [12, 2000, 1080]],
    // The tubes are delivered and billed, the work is not: the order goes on, but not in boxes.
    finish: (w, o) => {
      deliver(w, o.id, w.locationId, [{ soLineId: o.line, qty: 2000 }]);
      w.must('issue_invoice', { invoiceId: w.must('sales_order_invoice', { salesOrderId: o.id, lines: [{ soLineId: o.line, quantityMilli: 2000 }], idempotencyKey: w.key('i') }).invoices?.[0]?.id ?? w.rows('SELECT id FROM document')[0][0], idempotencyKey: w.key('ii') });
      assert.notEqual(w.rows('SELECT status FROM sales_order')[0][0], 'invoiced');
    },
  },
  sales_agreement_line: {
    kind: 'sales_agreement',
    rest: 5000,
    write: (w) => agreement(w),
    next: (w, a) => (w.at(AFTER)('sales_agreement_call_off', { agreementId: a.agreement.id, lines: [{ agreementLineId: a.lines[0].id, quantityMilli: 2000 }] }), w.rows('SELECT unit_num, qty, unit_price_rappen FROM so_line')),
    wrote: [[12, 2000, 1080]],
    finish: (w, a) => w.must('sales_agreement_close', { agreementId: a.agreement.id, reason: 'fertig', idempotencyKey: w.key('co') }),
  },
  recurring_schedule: { kind: 'recurring_schedule', write: (w) => serie(w), next: run, wrote: [[12, 2000, 1080]], finish: (w, id) => w.store.db.prepare("UPDATE recurring_schedule SET status = 'ended' WHERE id = ?").run(id) },
  'recurring_schedule.pending_change': {
    kind: 'recurring_schedule',
    write: (w) => {
      const id = serie(w, { lines: [WORK] });
      w.must('update_recurring_schedule', { scheduleId: id, patch: { lines: [w.line({ unitNum: 12, unitDen: 1 })] }, effectiveFrom: '2027-02-04', idempotencyKey: w.key('p') });
      return id;
    },
    next: run,
    wrote: [[12, 2000, 1080]],
    finish: (w, id) => w.store.db.prepare("UPDATE recurring_schedule SET status = 'ended' WHERE id = ?").run(id),
  },
  'recurring_schedule.next_only': {
    kind: 'recurring_schedule',
    write: (w) => {
      const id = serie(w, { lines: [WORK] });
      w.must('update_recurring_schedule', { scheduleId: id, patch: {}, nextOnly: [w.line({ unitNum: 12, unitDen: 1 })], idempotencyKey: w.key('p') });
      return id;
    },
    next: run,
    wrote: [[12, 2000, 1080]],
    finish: (w, id) => w.store.db.prepare("UPDATE recurring_schedule SET status = 'ended' WHERE id = ?").run(id),
  },
  requisition_line: { kind: 'requisition', write: request, next: (w, id) => ordered(w, id, w.at(AFTER)), wrote: [[12, 2000], [24]], finish: (w, id) => ordered(w, id) },
};

test('every place that stores a line with its own size has a walk', () => {
  const stamped = UNIT_COLUMNS.flatMap((c) => (c.stamped === true ? [c.use.label] : []));
  assert.deepEqual(Object.keys(WALKS).sort(), stamped.sort());
});

for (const [label, walk] of Object.entries(WALKS)) {
  test(`${label}: named with 12, and its next step after the day writes 12`, () => {
    const w = world();
    const id = walk.write(w);
    const { written } = w.moves();
    assert.deepEqual(written.map((k) => [k.kind, k.unit, k.num, k.den, k.quantityMilli]), [[walk.kind, 'Karton', 12, 1, walk.rest ?? 2000]]);
    const said = w.size({ num: 10, validFrom: FEB });
    assert.deepEqual([said.keeps, said.follows], [[label], []]);
    assert.deepEqual(w.moves().written, written, 'planned as tried');
    assert.deepEqual(walk.next(w, id), walk.wrote);
  });

  test(`${label}: done, it is not named`, () => {
    const w = world();
    walk.finish(w, walk.write(w));
    assert.deepEqual(w.moves().written, []);
  });
}

test('an offer keeps 12 through the order it becomes', () => {
  const w = world();
  const id = w.must('create_document', { type: 'quote', contactId: w.contactId, lines: [w.line()], idempotencyKey: 'q' }).document.id;
  w.store.db.prepare("UPDATE document SET status = 'accepted' WHERE id = ?").run(id);
  assert.deepEqual(w.moves().written.map((k) => [k.type, k.num]), [['quote', 12]]);
  w.size({ num: 10, validFrom: FEB });
  w.at(AFTER)('sales_order_from_quote', { quoteId: id });
  assert.deepEqual(w.rows('SELECT unit_num, unit_price_rappen FROM so_line'), [[12, 1080]]);
  assert.deepEqual(w.moves().written.map((k) => k.kind), ['sales_order'], 'the offer has done its part');
});

test('an agreement is named for what is left to call off, and no longer once all of it is', () => {
  const w = world();
  const a = agreement(w);
  const callOff = (quantityMilli) => w.must('sales_agreement_call_off', { agreementId: a.agreement.id, lines: [{ agreementLineId: a.lines[0].id, quantityMilli }], idempotencyKey: w.key('co') });
  const named = () => w.moves().written.filter((k) => k.kind === 'sales_agreement').length;
  callOff(3000);
  assert.equal(named(), 1);
  callOff(2000);
  assert.equal(named(), 0);
});

test('a purchase request: what is not ordered yet, line by line', () => {
  const w = world();
  const id = request(w, 2);
  const [first, second] = w.rows('SELECT id FROM requisition_line ORDER BY line_no').map(([x]) => x);
  ordered(w, id, undefined, [{ lineId: first, qtyMilli: 2000 }]);
  assert.deepEqual(w.moves().written.map((k) => k.quantityMilli), [2000], 'the first line is ordered, the second is not');
});

test('an order line is named until it is delivered and billed, whichever comes first', () => {
  const named = (w) => w.moves().written.filter((k) => k.kind === 'sales_order').length;
  const w = world();
  const o = order(w);
  deliver(w, o.id, w.locationId, [{ soLineId: o.line, qty: 2000 }]);
  assert.equal(named(w), 1, 'delivered, not billed');
  w.must('sales_order_invoice', { salesOrderId: o.id, lines: [{ soLineId: o.line, quantityMilli: 2000 }], idempotencyKey: 'i' });
  assert.equal(named(w), 0);
  const early = world();
  early.set('sales_orders.invoicing_policy', 'ordered');
  const ahead = order(early);
  early.must('sales_order_invoice', { salesOrderId: ahead.id, lines: [{ soLineId: ahead.line, quantityMilli: 2000 }], idempotencyKey: 'i' });
  assert.equal(named(early), 1, 'billed, not delivered');
});

test('a unit an open purchase request was written in cannot be removed', () => {
  const w = world();
  request(w);
  const r = w.run('item_unit_set', { itemId: w.itemId, unit: 'Karton', remove: true, idempotencyKey: 'x' });
  assert.deepEqual([r.error, r.uses, r.counts], ['unit_in_use', ['requisition_line'], { requisition_line: 1 }]);
});

test('the refusal counts records, not their lines: one request with two lines, two orders, one Serie, and another company\'s are not counted', () => {
  const w = world();
  request(w, 2);
  order(w);
  order(w);
  serie(w);
  const r = w.run('item_unit_set', { itemId: w.itemId, unit: 'Karton', remove: true, idempotencyKey: 'x' });
  assert.deepEqual([r.error, r.counts], ['unit_in_use', { so_line: 2, recurring_schedule: 1, requisition_line: 1 }]);
  w.store.db.pragma('foreign_keys = OFF');
  w.store.db.prepare("UPDATE so_line SET workspace_id = 'ws_other'").run();
  const other = w.run('item_unit_set', { itemId: w.itemId, unit: 'Karton', remove: true, idempotencyKey: 'y' });
  assert.deepEqual(other.counts, { recurring_schedule: 1, requisition_line: 1 });
});

/** Where each kind stands: its line and its head, or the one table a Serie is. */
const TABLES = { document: ['document_line', 'document'], sales_order: ['so_line', 'sales_order'], sales_agreement: ['sales_agreement_line', 'sales_agreement'], recurring_schedule: ['recurring_schedule'], requisition: ['requisition_line', 'requisition'] };
test('the same records of another company are not named, and hold nothing back', () => {
  for (const [label, walk] of Object.entries(WALKS)) {
    const w = world();
    walk.write(w);
    w.store.db.pragma('foreign_keys = OFF');
    for (const t of TABLES[walk.kind]) w.store.db.prepare(`UPDATE ${t} SET workspace_id = 'ws_other'`).run();
    assert.equal(w.moves().writtenCount, 0, label);
    w.must('item_unit_set', { itemId: w.itemId, unit: 'Karton', remove: true, idempotencyKey: 'y' });
  }
});

test('a Serie that is paused goes on later, so it is named', () => {
  const w = world();
  w.store.db.prepare("UPDATE recurring_schedule SET status = 'paused' WHERE id = ?").run(serie(w));
  assert.equal(w.moves().writtenCount, 1);
});
