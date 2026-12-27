// @ts-nocheck
/**
 * A STORED LINE OF A SERIE KEEPS ITS ID THROUGH A SAVE. A form sends its lines with the ids it read and names no discount; the
 * second save from it (a lost answer, another person's save in between) must find the same lines again, or the discount is gone
 * and the next invoice bills the full price. Beside it the same act on an offer, an invoice and an order. Invented data.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { call, on, runs, scheduleRow, serie, setSetting, tick, world } from './w2-support.mjs';

const LINE = { description: 'Gartenpflege', quantityMilli: 3000, unitPriceMinor: 1000, taxCode: 'UST81' };
const DISCOUNTS = [
  ['10 %', { percentBp: 1000 }, 2700],
  ['3.00 off', { amountMinor: 300, grows: false }, 2700],
  ['3.00 off that grows', { amountMinor: 300, grows: true, quantityMilli: 3000 }, 2700],
];
let n = 0;
const send = (w, verb, input, day) => call(day ? on(w, day) : w.deps, verb, { workspaceId: w.workspaceId, idempotencyKey: `kept-${(n += 1)}`, ...input });
const must = (r) => (assert.equal(r.ok, true, JSON.stringify(r)), r);
const update = (w, s, input) => send(w, 'update_recurring_schedule', { scheduleId: s.id, patch: {}, ...input });
const template = (w, s) => JSON.parse(scheduleRow(w, s.id).lines_json);
/** The lines as a form that does not know the discount sends them back. */
const form = (lines) => lines.map(({ discount: _d, ...l }) => l);
const billed = (w, s, day = '2026-07-02') => {
  tick(w, day);
  const id = runs(w, s.id).at(-1).document_id;
  return w.deps.store.db.prepare('SELECT line_total_minor AS net FROM document_line WHERE document_id = ? ORDER BY position').all(id).map((r) => r.net);
};
const refusedUnchanged = (w, s, input, code) => {
  const before = JSON.stringify(scheduleRow(w, s.id));
  const r = update(w, s, input);
  assert.equal(r.error, code, JSON.stringify(r));
  assert.equal(JSON.stringify(scheduleRow(w, s.id)), before, 'nothing is written');
  return r;
};

for (const units of ['off', 'on']) {
  for (const withItem of [false, true]) {
    for (const [name, discount, net] of DISCOUNTS) {
      const make = () => {
        const w = world(`k${(n += 1)}`, { registered: true });
        setSetting(w, 'items.units', units);
        const itemId = withItem ? must(send(w, 'create_item', { name: 'Pflege', defaultUnitPriceMinor: 1000, defaultTaxCode: 'UST81' })).item.id : undefined;
        const line = { ...LINE, ...(itemId ? { itemId } : {}) };
        return { w, line, s: serie(w, { lines: [{ ...line, discount }, { ...line, unitPriceMinor: 500 }] }) };
      };
      const at = `units ${units}, ${withItem ? 'an article' : 'a free line'}, ${name}`;

      test(`${at}: saved three times from one form, the lines keep their ids and the discount, and the invoice bills the net`, () => {
        const { w, s } = make();
        const open = form(s.lines);
        for (let i = 0; i < 3; i += 1) {
          must(update(w, s, { patch: { lines: open } }));
          assert.deepEqual(template(w, s).map((l) => [l.id, l.discount]), [[s.lines[0].id, discount], [s.lines[1].id, undefined]]);
        }
        assert.deepEqual(billed(w, s), [net, 1500]);
      });

      test(`${at}: saved by two people from the same reading, the discount the other one gave stands`, () => {
        const { w, s } = make();
        const [mine, theirs] = [form(s.lines), s.lines];
        must(update(w, s, { patch: { lines: [{ ...theirs[0], discount: { percentBp: 2000 } }, { ...theirs[1], discount }] } }));
        must(update(w, s, { patch: { lines: [mine[0], { ...mine[1], description: 'Rasen' }] } }));
        assert.deepEqual(template(w, s).map((l) => l.discount), [{ percentBp: 2000 }, discount]);
        assert.deepEqual(billed(w, s), [2400, 1500 - (3000 - net) / (discount.percentBp ? 2 : 1)]);
      });

      test(`${at}: a line the other one removed is refused by its id, and nothing is written`, () => {
        const { w, s } = make();
        const open = form(s.lines);
        must(update(w, s, { patch: { lines: [open[1]] } }));
        const r = refusedUnchanged(w, s, { patch: { lines: open } }, 'line_id_unknown');
        assert.deepEqual([r.position, r.id], [1, open[0].id]);
        assert.match(r.reason, /read the Serie again/);
        // Removed the other way round, the line with the discount stays the one it was.
        const other = make();
        must(update(other.w, other.s, { patch: { lines: [form(other.s.lines)[0]] } }));
        assert.deepEqual(template(other.w, other.s).map((l) => [l.id, l.discount]), [[other.s.lines[0].id, discount]]);
        assert.deepEqual(billed(other.w, other.s), [net]);
      });

      test(`${at}: a copied line is a new one: without the id it has its own discount, with the id it is refused`, () => {
        const { w, s } = make();
        const [a, b] = form(s.lines);
        refusedUnchanged(w, s, { patch: { lines: [a, a, b] } }, 'invalid_input');
        const { id: _id, ...copy } = a;
        must(update(w, s, { patch: { lines: [copy, a, { ...copy, discount }, b] } }));
        const now = template(w, s);
        assert.deepEqual(now.map((l) => l.discount), [undefined, discount, discount, undefined]);
        assert.deepEqual([now[1].id, now[3].id, new Set(now.map((l) => l.id)).size], [a.id, b.id, 4]);
        must(update(w, s, { patch: { lines: form(now) } }));
        assert.deepEqual(billed(w, s), [3000, net, net, 1500]);
      });
    }
  }
}

test('a change planned for a day and an introductory price keep the ids too: the form open since before finds its lines after', () => {
  for (const [input, day] of [
    [(lines) => ({ patch: { lines }, effectiveFrom: '2026-08-01' }), '2026-08-02'],
    [(lines) => ({ introductory: { periods: 1, lines } }), '2026-08-02'],
  ]) {
    const w = world(`p${(n += 1)}`, { registered: true });
    const s = serie(w, { lines: [{ ...LINE, discount: { percentBp: 1000 } }] });
    must(update(w, s, input(form(s.lines))));
    tick(w, '2026-07-02');
    tick(w, day);
    assert.equal(scheduleRow(w, s.id).pending_change, null, 'the planned lines stand');
    must(update(w, s, { patch: { lines: form(s.lines) } }));
    assert.deepEqual(template(w, s).map((l) => [l.id, l.discount]), [[s.lines[0].id, { percentBp: 1000 }]]);
  }
});

test('a discount taken away and given again: the line keeps its id, a line that never had one gets none', () => {
  const w = world('back');
  const s = serie(w, { lines: [{ ...LINE, discount: { percentBp: 1000 } }] });
  must(update(w, s, { patch: { lines: [{ ...s.lines[0], discount: null }] } }));
  assert.deepEqual(template(w, s).map((l) => [l.id, 'discount' in l]), [[s.lines[0].id, false]]);
  must(update(w, s, { patch: { lines: form(s.lines) } }));
  const plain = serie(w, { lines: [LINE] });
  must(update(w, plain, { patch: { lines: [LINE] } }));
  assert.equal('id' in template(w, plain)[0], false);
});

test('one key: the same change again writes nothing, also when its lines are billed since; a refusal is no answer to keep', () => {
  const w = world('key', { registered: true });
  const s = serie(w, { lines: [{ ...LINE, discount: { percentBp: 1000 } }] });
  const once = { scheduleId: s.id, patch: { notes: 'A' }, nextOnly: [{ ...LINE, description: 'Einrichtung', discount: { amountMinor: 100 } }], idempotencyKey: 'one-off' };
  const first = must(send(w, 'update_recurring_schedule', once));
  assert.deepEqual(billed(w, s), [2700, 2900]);
  const before = JSON.stringify(scheduleRow(w, s.id));
  assert.deepEqual(send(w, 'update_recurring_schedule', once), first);
  assert.equal(JSON.stringify(scheduleRow(w, s.id)), before);
  assert.deepEqual(billed(w, s, '2026-08-02'), [2700], 'the one-off line is not billed a second time');
  // A planned change refuses a second one; its own repeat is answered.
  const plan = { scheduleId: s.id, patch: { notes: 'B' }, effectiveFrom: '2026-10-01', idempotencyKey: 'plan' };
  assert.deepEqual([must(send(w, 'update_recurring_schedule', plan)), must(send(w, 'update_recurring_schedule', plan))].map((r) => r.schedule.pendingChange.notes), ['B', 'B']);
  const wrong = { scheduleId: s.id, patch: { contactId: 'nobody' }, idempotencyKey: 'again' };
  assert.equal(send(w, 'update_recurring_schedule', wrong).error, 'needs_customer');
  assert.equal(w.deps.store.db.prepare("SELECT COUNT(*) AS n FROM idempotency WHERE key = 'again'").get().n, 0);
  assert.equal(send(w, 'update_recurring_schedule', { ...wrong, patch: { notes: 'C' } }).ok, true);
});

for (const [name, discount, net] of DISCOUNTS) {
  test(`the same act elsewhere, ${name}: an offer, an invoice and an order saved twice from one form keep it, or refuse the line`, () => {
    const w = world(`d${(n += 1)}`);
    const open = { contactId: w.contactId, lines: [{ ...LINE, discount }] };
    const invoice = must(send(w, 'create_document', { type: 'invoice', ...open })).document.id;
    const offer = must(send(w, 'quotes_create', { ...open, validUntil: '2099-01-31' })).document.id;
    const read = (id) => must(send(w, 'get_document', { documentId: id })).lines;
    for (const [id, save] of [
      [invoice, (lines) => send(w, 'update_document', { documentId: invoice, patch: { lines } })],
      [offer, (lines) => send(w, 'quotes_update', { quoteId: offer, patch: { lines } })],
    ]) {
      const [line] = read(id);
      const sent = [{ id: line.id, ...LINE }];
      for (let i = 0; i < 2; i += 1) {
        must(save(sent));
        assert.deepEqual(read(id).map((l) => [l.id, l.lineTotalMinor]), [[line.id, net]]);
      }
    }
    // An order writes its lines anew: the second save from the old reading is refused, never written without the discount.
    const order = must(send(w, 'sales_order_create', open));
    const orderId = (order.order ?? order.salesOrder).id;
    const lines = () => must(send(w, 'sales_order_get', { salesOrderId: orderId })).lines;
    const sent = [{ soLineId: lines()[0].id, ...LINE }];
    must(send(w, 'sales_order_update', { salesOrderId: orderId, lines: sent }));
    assert.equal(lines()[0].discountMinor, 3000 - net);
    assert.ok(['line_id_unknown', 'invalid_input'].includes(send(w, 'sales_order_update', { salesOrderId: orderId, lines: sent }).error));
    assert.equal(lines()[0].discountMinor, 3000 - net);
  });
}

test('a form read before the discount was given: every way to send its lines refuses; `id: null` says a line is new, a removed line may go', () => {
  for (const discount of [{ percentBp: 1000 }, { amountMinor: 300, grows: false }]) {
    const w = world(`early${(n += 1)}`, { registered: true });
    const s = serie(w, { lines: [LINE] });
    const [had] = must(update(w, s, { patch: { lines: [{ ...LINE, discount }] } })).schedule.lines;
    const r = refusedUnchanged(w, s, { patch: { lines: s.lines } }, 'line_ids_needed');
    assert.deepEqual([r.field, r.position, r.storedLine.id], ['lines[1].id', 1, had.id]);
    refusedUnchanged(w, s, { patch: { lines: s.lines }, effectiveFrom: '2026-08-01' }, 'line_ids_needed');
    refusedUnchanged(w, s, { introductory: { periods: 1, lines: s.lines } }, 'line_ids_needed');
    // Named beside a new line, nothing is unsaid; and whoever says what the line has, or that it is new, is heard.
    const two = must(update(w, s, { patch: { lines: [...form([had]), LINE] } })).schedule.lines;
    assert.deepEqual(two.map((l) => l.discount), [had.discount, undefined]);
    assert.deepEqual(must(update(w, s, { patch: { lines: form([two[1]]) } })).schedule.lines.map((l) => l.id), [two[1].id]);
    must(update(w, s, { patch: { lines: [{ ...LINE, discount }] } }));
    assert.deepEqual(must(update(w, s, { patch: { lines: [{ ...LINE, id: null }] } })).schedule.lines, [LINE]);
  }
});

test('a one-off line is known by its id like any other: kept with its discount, refused once it went with a draft, and its id is on no invoice', () => {
  const w = world('oneoff', { registered: true });
  const s = serie(w, { lines: [LINE] });
  const [once] = must(update(w, s, { nextOnly: [{ ...LINE, discount: { percentBp: 1000 } }] })).schedule.nextOnly;
  for (let i = 0; i < 2; i += 1) assert.deepEqual(must(update(w, s, { nextOnly: form([once]) })).schedule.nextOnly, [once]);
  refusedUnchanged(w, s, { nextOnly: [LINE] }, 'line_ids_needed');
  assert.deepEqual(billed(w, s), [3000, 2700]);
  assert.equal(w.deps.store.db.prepare('SELECT COUNT(*) AS n FROM document_line WHERE id = ?').get(once.id).n, 0);
  refusedUnchanged(w, s, { nextOnly: form([once]) }, 'one_off_in_draft');
  const [{ id, ...plain }] = must(update(w, s, { nextOnly: [LINE] })).schedule.nextOnly;
  assert.deepEqual(plain, LINE, 'without a discount and with units off nothing but the id is added (US-A12.10)');
  assert.notEqual(id, once.id);
});

test('the same article picked again on a stored line of an offer or a Serie keeps the discount, another article drops it', () => {
  const w = world('pick', { registered: true });
  const item = (name) => must(send(w, 'create_item', { name, defaultUnitPriceMinor: 1000, defaultTaxCode: 'UST81' })).item.id;
  const [a, b] = [item('Hecke'), item('Rasen')];
  const line = { ...LINE, itemId: a, discount: { percentBp: 1000 } };
  const s = serie(w, { lines: [line] });
  const contactId = scheduleRow(w, s.id).contact_id;
  const q = must(send(w, 'quotes_create', { contactId, validUntil: '2099-01-31', lines: [line] })).document.id;
  const offer = () => must(send(w, 'get_document', { documentId: q })).lines[0];
  for (const [itemId, kept] of [[a, { percentBp: 1000 }], [b, null]]) {
    const pick = (id) => ({ id, itemId, quantityMilli: 3000, fillFromItem: true });
    assert.deepEqual(must(update(w, s, { patch: { lines: [pick(s.lines[0].id)] } })).schedule.lines[0].discount ?? null, kept);
    must(send(w, 'quotes_update', { quoteId: q, patch: { lines: [pick(offer().id)] } }));
    assert.deepEqual(offer().discount ?? null, kept);
  }
});
