// @ts-nocheck
/**
 * J02 US-J02.10, `containers.follow` = `on`: the containers of an invoice draft come with the goods and follow their
 * quantity; what somebody did by hand stays.
 *
 * Money-path invariants asserted here (for the non-author critic to confirm they bite):
 *  - over random edits, undos and fills the containers that follow stand at exactly what the goods need;
 *  - one edit is one step: an undo takes back the goods and their containers, with their marks, and never a half;
 *  - a container that cannot be priced never stops or changes the edit of the goods, and is said as missing;
 *  - nothing happens with the setting off, on another kind of document, in another currency or on an issued invoice;
 *  - §H-IDEMPOTENT on rows, §H-TENANT on the marks.
 * Synthetic books only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book, confirmedOrder, copyRowsToNeighbour } from './so-w0-support.mjs';

const refused = (r, error) => {
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.equal(r.error, error, JSON.stringify(r));
  return r;
};

/** Bottles at 1.50, 24 in a crate (12.00), 40 crates on a pallet (25.00). */
function dealer(settings = {}) {
  const w = book();
  const set = (key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key('set') });
  set('containers.deposits', 'on');
  set('containers.follow', 'on');
  for (const [k, v] of Object.entries(settings)) set(k, v);
  const item = (name, price, code) => w.must('create_item', { name, defaultUnitPriceMinor: price, ...(code === undefined ? {} : { defaultTaxCode: code }), idempotencyKey: w.key('i') }).item.id;
  const bottle = item('Birnensaft 3 dl', 150, 'UST81');
  const crate = item('Harass 24er', 1200);
  const pallet = item('Palette Holz', 2500);
  w.must('container_set', { itemId: crate, holds: [{ itemId: bottle, qty: 24 }], idempotencyKey: w.key('c') });
  w.must('container_set', { itemId: pallet, holds: [{ itemId: crate, qty: 40 }], idempotencyKey: w.key('c') });
  const price = { [bottle]: 150, [crate]: 1200, [pallet]: 2500 };
  const line = (itemId, qty, extra = {}) => ({ itemId, description: 'Ware', quantityMilli: qty * 1000, unitPriceMinor: price[itemId], taxCode: itemId === bottle ? 'UST81' : 'none', ...extra });
  const draft = (lines, extra = {}) => w.must('create_document', { type: 'invoice', contactId: w.contactId, lines, idempotencyKey: w.key('d'), ...extra }).document.id;
  const read = (id) => w.must('get_document', { documentId: id });
  const name = { [bottle]: 'bottle', [crate]: 'crate', [pallet]: 'pallet' };
  /** What stands on it: name, quantity and mark. */
  const on = (id) => read(id).lines.map((l) => [name[l.itemId], l.quantityMilli / 1000, ...(l.container === undefined ? [] : [l.container])]);
  const lineOf = (id, itemId) => read(id).lines.find((l) => l.itemId === itemId).id;
  /** Every act remembers its step, so an undo takes back the newest. */
  const steps = [];
  const act = (verb, input) => {
    const r = w.run(verb, input);
    if (r.ok && r.revisionId && !steps.includes(r.revisionId)) steps.push(r.revisionId);
    return r;
  };
  const edit = (id, ...ops) => act('document_edit', { documentId: id, ops, idempotencyKey: w.key('e') });
  const qty = (id, itemId, n) => edit(id, { op: 'line_set', lineId: lineOf(id, itemId), fields: { quantityMilli: n * 1000 } });
  const away = (id, itemId) => edit(id, { op: 'line_remove', lineId: lineOf(id, itemId) });
  const undo = (id) => w.must('document_undo', { documentId: id, revisionId: steps.pop(), idempotencyKey: w.key('u') });
  const follow = (id, itemId, key = w.key('f')) => act('container_follow', { documentId: id, lineId: lineOf(id, itemId), idempotencyKey: key });
  const fill = (id, extra = {}) => act('container_fill', { documentId: id, idempotencyKey: w.key('fill'), ...extra });
  const missing = (id) => w.must('container_missing', { documentId: id }).containers.map((c) => [name[c.itemId], c.qty]);
  const issue = (id) => w.run('issue_invoice', { invoiceId: id, idempotencyKey: w.key('iss') });
  return { w, set, item, bottle, crate, pallet, line, draft, read, on, lineOf, edit, qty, away, undo, follow, fill, missing, issue };
}
const ok = (r) => {
  assert.ok(r.ok, JSON.stringify(r));
  return r;
};

test('a new draft gets the containers of its goods, priced, without VAT, with their text, and is no change of it', () => {
  const d = dealer();
  const made = d.w.must('create_document', { type: 'invoice', contactId: d.w.contactId, lines: [d.line(d.bottle, 960)], idempotencyKey: 'born' });
  assert.deepEqual(d.on(made.document.id), [['bottle', 960], ['crate', 40, 'follows'], ['pallet', 1, 'follows']]);
  assert.equal(made.lines.length, 3, 'the answer of the act has them');
  assert.equal(made.document.totalMinor ?? made.document.subtotalMinor, d.read(made.document.id).document.totalMinor ?? d.read(made.document.id).document.subtotalMinor);
  const crate = d.read(made.document.id).lines[1];
  assert.deepEqual([crate.unitPriceMinor, crate.lineTotalMinor, crate.taxCode, crate.description], [1200, 48_000, 'none', 'Harass 24er']);
  assert.equal(made.document.draftVersion, 1);
  assert.equal(d.w.store.db.prepare('SELECT COUNT(*) FROM document_revision').pluck().get(), 0, 'nothing to take back');
  // The same key makes nothing twice.
  assert.equal(d.w.must('create_document', { type: 'invoice', contactId: d.w.contactId, lines: [d.line(d.bottle, 960)], idempotencyKey: 'born' }).document.id, made.document.id);
  assert.equal(d.on(made.document.id).length, 3);
});

test('they follow the quantity up, down and away, in one step that one undo takes back', () => {
  const d = dealer();
  const id = d.draft([d.line(d.bottle, 24)]);
  assert.deepEqual(d.on(id), [['bottle', 24], ['crate', 1, 'follows']]);
  const crate = d.lineOf(id, d.crate);
  const more = ok(d.qty(id, d.bottle, 961));
  assert.deepEqual(d.on(id), [['bottle', 961], ['crate', 41, 'follows'], ['pallet', 1, 'follows']]);
  assert.equal(more.lines.length, 3);
  assert.equal(d.lineOf(id, d.crate), crate, 'the same line, another number');
  d.undo(id);
  assert.deepEqual(d.on(id), [['bottle', 24], ['crate', 1, 'follows']]);
  ok(d.qty(id, d.bottle, 48));
  assert.deepEqual(d.on(id), [['bottle', 48], ['crate', 2, 'follows']], 'after an undo they follow on');
  ok(d.away(id, d.bottle));
  assert.deepEqual(d.on(id), []);
  d.undo(id);
  assert.deepEqual(d.on(id), [['bottle', 48], ['crate', 2, 'follows']]);
});

test('a preview shows them and stores nothing', () => {
  const d = dealer();
  const id = d.draft([d.line(d.bottle, 24)]);
  const seen = d.w.must('document_edit', { documentId: id, preview: true, ops: [{ op: 'line_set', lineId: d.lineOf(id, d.bottle), fields: { quantityMilli: 960_000 } }] });
  assert.deepEqual(seen.lines.map((l) => l.quantityMilli / 1000), [960, 40, 1]);
  assert.deepEqual(d.on(id), [['bottle', 24], ['crate', 1, 'follows']]);
});

test('a number changed by hand stays, a pallet counts what stands there, and nothing is missing', () => {
  const d = dealer();
  const id = d.draft([d.line(d.bottle, 960)]);
  ok(d.qty(id, d.crate, 30));
  assert.deepEqual(d.on(id), [['bottle', 960], ['crate', 30, 'hand']]);
  ok(d.qty(id, d.bottle, 1920));
  assert.deepEqual(d.on(id), [['bottle', 1920], ['crate', 30, 'hand']]);
  assert.deepEqual(d.missing(id), []);
  const said = ok(d.issue(id));
  assert.equal((said.warnings ?? []).some((w) => w.code === 'containers_missing'), false);
});

test('the pencil: it follows again, once under one key, and one undo brings the number and the hand back', () => {
  const d = dealer();
  const id = d.draft([d.line(d.bottle, 960)]);
  ok(d.qty(id, d.crate, 30));
  const first = ok(d.follow(id, d.crate, 'pencil'));
  assert.ok(first.revisionId);
  assert.deepEqual(d.on(id), [['bottle', 960], ['crate', 40, 'follows'], ['pallet', 1, 'follows']]);
  assert.deepEqual(d.follow(id, d.crate, 'pencil'), first);
  assert.equal(ok(d.follow(id, d.crate)).revisionId, null, 'it follows already');
  d.undo(id);
  assert.deepEqual(d.on(id), [['bottle', 960], ['crate', 30, 'hand']]);
  // The very number it needs, still by hand: only the mark changes, and that can be taken back too.
  ok(d.qty(id, d.crate, 40));
  assert.deepEqual(d.on(id)[1], ['crate', 40, 'hand']);
  ok(d.follow(id, d.crate));
  assert.deepEqual(d.on(id)[1], ['crate', 40, 'follows']);
  d.undo(id);
  assert.deepEqual(d.on(id)[1], ['crate', 40, 'hand']);
});

test('a line taken away stays away and lacks nothing; an undo makes it follow again', () => {
  const d = dealer();
  const id = d.draft([d.line(d.bottle, 960)]);
  ok(d.away(id, d.crate));
  assert.deepEqual(d.on(id), [['bottle', 960]], 'no crates, no full pallet');
  ok(d.qty(id, d.bottle, 1920));
  assert.deepEqual(d.on(id), [['bottle', 1920]]);
  assert.deepEqual(d.missing(id), []);
  d.undo(id);
  d.undo(id);
  assert.deepEqual(d.on(id), [['bottle', 960], ['crate', 40, 'follows'], ['pallet', 1, 'follows']]);
  ok(d.qty(id, d.bottle, 48));
  assert.deepEqual(d.on(id), [['bottle', 48], ['crate', 2, 'follows']]);
});

test('a company that issues none without them: by hand is missing, stops the invoice, and Ergänzen makes them follow', () => {
  const d = dealer({ 'containers.missing': 'refuse' });
  const id = d.draft([d.line(d.bottle, 960)]);
  ok(d.away(id, d.crate));
  assert.deepEqual(d.missing(id), [['crate', 40]]);
  refused(d.issue(id), 'containers_missing');
  assert.deepEqual(ok(d.fill(id)).added.map((a) => a.qty), [40]);
  assert.deepEqual(d.on(id), [['bottle', 960], ['crate', 40, 'follows'], ['pallet', 1, 'follows']]);
  ok(d.qty(id, d.crate, 39));
  assert.deepEqual(d.missing(id), [['crate', 1]]);
  ok(d.fill(id));
  assert.deepEqual(d.on(id), [['bottle', 960], ['crate', 40, 'follows'], ['pallet', 1, 'follows']], 'the line takes the number, no second one');
  ok(d.issue(id));
});

test('a container line somebody typed is by hand: nothing comes beside it, and what it lacks is still said', () => {
  const d = dealer();
  const id = d.draft([d.line(d.bottle, 960), d.line(d.crate, 6)]);
  assert.deepEqual(d.on(id), [['bottle', 960], ['crate', 6, 'hand'], ['pallet', 1, 'follows']]);
  assert.deepEqual(d.missing(id), [['crate', 34]]);
  ok(d.fill(id));
  assert.deepEqual(d.on(id), [['bottle', 960], ['crate', 40, 'follows'], ['pallet', 1, 'follows']]);
  // Another line of it beside the one that follows: that one takes what is left.
  ok(d.edit(id, { op: 'line_add', line: d.line(d.crate, 10) }));
  assert.deepEqual(d.on(id), [['bottle', 960], ['crate', 30, 'follows'], ['pallet', 1, 'follows'], ['crate', 10, 'hand']]);
});

test('update_document with whole lines, with and without their ids', () => {
  const d = dealer();
  const id = d.draft([d.line(d.bottle, 24)]);
  const lines = d.read(id).lines.map((l) => ({ id: l.id, itemId: l.itemId, description: l.description, quantityMilli: l.itemId === d.bottle ? 72_000 : l.quantityMilli, unitPriceMinor: l.unitPriceMinor, taxCode: l.taxCode }));
  const kept = d.w.must('update_document', { documentId: id, patch: { lines } });
  assert.deepEqual(kept.lines.map((l) => l.quantityMilli / 1000), [72, 3]);
  d.w.must('update_document', { documentId: id, patch: { lines: [d.line(d.bottle, 96), d.line(d.crate, 3)] } });
  assert.deepEqual(d.on(id), [['bottle', 96], ['crate', 4, 'follows']]);
  d.w.must('update_document', { documentId: id, patch: { notes: 'Danke' } });
  assert.deepEqual(d.on(id), [['bottle', 96], ['crate', 4, 'follows']]);
});

test('a copy brings them along; an offer has none', () => {
  const d = dealer();
  const id = d.draft([d.line(d.bottle, 960)]);
  const copy = d.w.must('duplicate_document', { documentId: id, idempotencyKey: 'copy' });
  assert.deepEqual(d.on(copy.document.id), [['bottle', 960], ['crate', 40, 'follows'], ['pallet', 1, 'follows']]);
  ok(d.qty(copy.document.id, d.bottle, 24));
  assert.deepEqual(d.on(copy.document.id), [['bottle', 24], ['crate', 1, 'follows']]);
  assert.equal(d.on(id).length, 3, 'the source stands');
  const offer = d.w.must('create_document', { type: 'quote', contactId: d.w.contactId, lines: [d.line(d.bottle, 48)], idempotencyKey: 'offer' }).document.id;
  assert.deepEqual(d.on(offer), [['bottle', 48]]);
});

test('without a price a container stays out, the goods are stored, and it is said as missing', () => {
  const d = dealer();
  const id = d.draft([d.line(d.bottle, 24)]);
  d.w.store.db.prepare("UPDATE item SET currency = 'EUR' WHERE workspace_id = ? AND id = ?").run(d.w.workspaceId, d.pallet);
  ok(d.qty(id, d.bottle, 960));
  assert.deepEqual(d.on(id), [['bottle', 960], ['crate', 40, 'follows']]);
  assert.deepEqual(d.missing(id), [['pallet', 1]]);
  refused(d.fill(id), d.w.run('container_missing', { documentId: id }).problem.error);
  assert.equal(ok(d.issue(id)).warnings.some((w) => w.code === 'containers_missing'), true);
});

test('nothing with the setting off, in another currency, or on an issued invoice', () => {
  const off = dealer({ 'containers.follow': 'off' });
  const plain = off.draft([off.line(off.bottle, 960)]);
  assert.deepEqual(off.on(plain), [['bottle', 960]]);
  ok(off.fill(plain));
  assert.deepEqual(off.on(plain), [['bottle', 960], ['crate', 40, 'deposit'], ['pallet', 1, 'deposit']]);
  refused(off.follow(plain, off.crate), 'setting_off');
  assert.equal(off.w.store.db.prepare('SELECT COUNT(*) FROM container_follow').pluck().get(), 0);
  const d = dealer();
  assert.deepEqual(d.on(d.draft([d.line(d.bottle, 960)], { currency: 'EUR' })), [['bottle', 960]]);
  const id = d.draft([d.line(d.bottle, 960)]);
  ok(d.issue(id));
  refused(d.follow(id, d.crate), 'invalid_state');
  assert.equal(d.read(id).lines.some((l) => 'container' in l), false);
  assert.equal(d.w.store.db.prepare('SELECT SUM(qty) FROM container_deposit WHERE document_id = ?').pluck().get(id), 41);
});

test('a deleted draft takes its marks along, and a wrong line is refused', () => {
  const d = dealer();
  const id = d.draft([d.line(d.bottle, 960)]);
  refused(d.follow(id, d.bottle), 'invalid_input');
  refused(d.w.run('container_follow', { documentId: id, lineId: 'none', idempotencyKey: 'x' }), 'not_found');
  d.w.must('transition_document', { documentId: id, to: 'cancelled', idempotencyKey: 'del' });
  assert.equal(d.w.store.db.prepare('SELECT COUNT(*) FROM container_follow').pluck().get(), 0);
});

test('an offer turned into an invoice brings them, and the act answers what is stored', () => {
  const d = dealer();
  const offer = d.w.must('create_document', { type: 'quote', contactId: d.w.contactId, lines: [d.line(d.bottle, 48)], idempotencyKey: 'offer' }).document.id;
  for (const to of ['issued', 'sent']) d.w.must('transition_document', { documentId: offer, to, idempotencyKey: to });
  d.w.must('quotes_accept', { quoteId: offer, idempotencyKey: 'accepted' });
  const made = d.w.must('convert_document', { documentId: offer, toType: 'invoice', idempotencyKey: 'conv' });
  assert.deepEqual(made.lines.map((l) => l.quantityMilli / 1000), [48, 2]);
  assert.deepEqual(d.on(made.document.id), [['bottle', 48], ['crate', 2, 'follows']]);
});

/** A confirmed order of these lines, and its invoice over some of them. */
function ordered(d, lines) {
  const id = confirmedOrder(d.w, lines);
  const soLines = d.w.store.db.prepare('SELECT id, item_id AS itemId FROM so_line WHERE workspace_id = ? AND sales_order_id = ? ORDER BY rowid').all(d.w.workspaceId, id);
  return { id, soLines, bill: (some) => d.w.must('sales_order_invoice', { salesOrderId: id, ...(some === undefined ? {} : { lines: some }), idempotencyKey: d.w.key('oi') }).invoiceId };
}

test('an order without containers: its invoice gets them; one that has its own is billed as ordered, never twice', () => {
  const d = dealer({ 'sales_orders.invoicing_policy': 'ordered' });
  const plain = ordered(d, [d.line(d.bottle, 960)]);
  assert.deepEqual(d.on(plain.bill()), [['bottle', 960], ['crate', 40, 'follows'], ['pallet', 1, 'follows']]);
  const own = ordered(d, [d.line(d.bottle, 960), d.line(d.crate, 40)]);
  const goods = own.soLines.find((l) => l.itemId === d.bottle).id;
  const first = own.bill([{ soLineId: goods, quantityMilli: 480_000 }]);
  assert.deepEqual(d.on(first), [['bottle', 480]], 'the crates of the order wait for their own line');
  assert.deepEqual(d.missing(first), [['crate', 20]], 'and it is said');
  const rest = own.bill();
  assert.equal(d.on(rest).find((l) => l[0] === 'crate')[1], 40);
});

test('the undo of a removed line that bills an order is refused as ever, so nothing is billed twice', () => {
  const d = dealer({ 'sales_orders.invoicing_policy': 'ordered' });
  const o = ordered(d, [d.line(d.bottle, 48), d.line(d.crate, 2)]);
  const id = o.bill();
  const gone = ok(d.away(id, d.crate));
  refused(d.w.run('document_undo', { documentId: id, revisionId: gone.revisionId, idempotencyKey: 'u' }), 'source_not_restorable');
});

test('a follower taken away beside a typed line stays away, whatever number that one has', () => {
  for (const typed of [10, 20]) {
    const d = dealer();
    const id = d.draft([d.line(d.bottle, 960)]);
    ok(d.edit(id, { op: 'line_add', line: d.line(d.crate, typed) }));
    ok(d.edit(id, { op: 'line_remove', lineId: d.read(id).lines.find((l) => l.itemId === d.crate && l.container === 'follows').id }));
    assert.deepEqual(d.on(id).filter((l) => l[0] === 'crate'), [['crate', typed, 'hand']]);
  }
});

test('a draft that was in another currency for a while is right again when it is back', () => {
  for (const verb of ['document_edit', 'update_document']) {
    const d = dealer();
    const id = d.draft([{ description: 'Fracht', quantityMilli: 1000, unitPriceMinor: 100, taxCode: 'UST81' }, d.line(d.bottle, 960)]);
    const currency = (to) => (verb === 'document_edit' ? d.edit(id, { op: 'set', fields: { currency: to } }) : d.w.run(verb, { documentId: id, patch: { currency: to } }));
    ok(currency('EUR'));
    ok(d.qty(id, d.bottle, 48));
    ok(currency('CHF'));
    assert.deepEqual(d.on(id).slice(1), [['bottle', 48], ['crate', 2, 'follows']], verb);
  }
});

test('goods that all go take the decision with them: the next ones bring their containers', () => {
  const d = dealer();
  const id = d.draft([d.line(d.bottle, 960)]);
  const [goods, crate] = d.read(id).lines.map((l) => l.id);
  ok(d.edit(id, { op: 'line_remove', lineId: goods }, { op: 'line_remove', lineId: crate }));
  assert.deepEqual(d.on(id), []);
  ok(d.edit(id, { op: 'line_add', line: d.line(d.bottle, 960) }));
  assert.deepEqual(d.on(id), [['bottle', 960], ['crate', 40, 'follows'], ['pallet', 1, 'follows']]);
  // A caller that sends the goods only, every line anew, takes no container away.
  d.w.must('update_document', { documentId: id, patch: { lines: [d.line(d.bottle, 48)] } });
  assert.deepEqual(d.on(id), [['bottle', 48], ['crate', 2, 'follows']]);
});

test('Ergänzen beside a line in another unit adds what it says', () => {
  const d = dealer({ 'containers.missing': 'refuse' });
  const id = d.draft([d.line(d.bottle, 960)]);
  d.set('items.units', 'on');
  d.w.must('update_item', { itemId: d.crate, patch: { unit: 'piece' } });
  d.w.must('item_unit_set', { itemId: d.crate, unit: 'Stapel', num: 10, den: 1, idempotencyKey: 'unit' });
  ok(d.edit(id, { op: 'line_set', lineId: d.lineOf(id, d.crate), fields: { unit: 'Stapel', unitNum: 10, unitDen: 1, quantityMilli: 3000 } }));
  assert.deepEqual(d.missing(id), [['crate', 10]]);
  assert.deepEqual(ok(d.fill(id)).added.map((a) => a.qty), [10]);
  assert.deepEqual(d.missing(id), []);
  assert.deepEqual(d.on(id).filter((l) => l[0] === 'crate'), [['crate', 3, 'hand'], ['crate', 10, 'follows']]);
});

const soLine = (order, itemId) => order.soLines.find((l) => l.itemId === itemId).id;
const count = (d, id, name) => d.on(id).reduce((n, l) => n + (l[0] === name ? l[1] : 0), 0);

test('«Ergänzen» on an invoice of an order takes the crates of the order, so the next invoice does not charge them again', () => {
  for (const follow of ['on', 'off']) {
    const d = dealer({ 'sales_orders.invoicing_policy': 'ordered', 'containers.follow': follow });
    const order = ordered(d, [d.line(d.bottle, 960), { ...d.line(d.crate, 40), unitPriceMinor: 1100 }]);
    const id = order.bill([{ soLineId: soLine(order, d.bottle), quantityMilli: 480_000 }]);
    assert.deepEqual(d.missing(id), [['crate', 20]]);
    assert.equal(d.w.must('container_missing', { documentId: id }).amountMinor, 20 * 1100, 'at the price of the order');
    const filled = ok(d.fill(id));
    assert.deepEqual([count(d, id, 'crate'), d.missing(id)], [20, []]);
    const crate = d.read(id).lines.find((l) => l.itemId === d.crate);
    assert.equal(crate.unitPriceMinor, 1100);
    const rest = order.bill();
    assert.deepEqual([count(d, rest, 'bottle'), count(d, rest, 'crate'), d.missing(rest)], [480, 20, []], follow);
    assert.equal(d.w.run('sales_order_invoice', { salesOrderId: order.id, idempotencyKey: d.w.key('oi') }).error, 'nothing_to_invoice');
    ok(d.issue(id));
    ok(d.issue(rest));
    assert.equal(d.w.store.db.prepare('SELECT SUM(qty) FROM container_deposit WHERE workspace_id = ?').pluck().get(d.w.workspaceId), 40);
    assert.ok(filled.revisionId);
  }
});

test('an undo of «Ergänzen» gives the crates back to the order, and one key adds them once', () => {
  const d = dealer({ 'sales_orders.invoicing_policy': 'ordered', 'containers.follow': 'off' });
  const order = ordered(d, [d.line(d.bottle, 960), d.line(d.crate, 40)]);
  const id = order.bill([{ soLineId: soLine(order, d.bottle) }]);
  const once = ok(d.w.run('container_fill', { documentId: id, idempotencyKey: 'one' }));
  assert.deepEqual(d.w.run('container_fill', { documentId: id, idempotencyKey: 'one' }), once);
  assert.equal(count(d, id, 'crate'), 40);
  assert.equal(d.w.run('sales_order_invoice', { salesOrderId: order.id, idempotencyKey: d.w.key('oi') }).error, 'nothing_to_invoice');
  d.w.must('document_undo', { documentId: id, revisionId: once.revisionId, idempotencyKey: d.w.key('u') });
  assert.equal(count(d, id, 'crate'), 0);
  assert.equal(count(d, order.bill(), 'crate'), 40);
});

test('crates billed on their own invoice of the order are not missing where the goods are; too few on the order are', () => {
  const d = dealer({ 'sales_orders.invoicing_policy': 'ordered', 'containers.follow': 'off' });
  const order = ordered(d, [d.line(d.bottle, 960), d.line(d.crate, 40)]);
  const crates = order.bill([{ soLineId: soLine(order, d.crate) }]);
  const goods = order.bill();
  assert.deepEqual([d.on(goods).map((l) => l.slice(0, 2)), d.missing(goods)], [[['bottle', 960]], []]);
  d.w.must('transition_document', { documentId: crates, to: 'cancelled', idempotencyKey: 'del' });
  assert.deepEqual(d.missing(goods), [['crate', 40], ['pallet', 1]], 'the crates are open at the order again');

  const few = ordered(d, [d.line(d.bottle, 960), { ...d.line(d.crate, 10), unitPriceMinor: 1000 }]);
  const id = few.bill([{ soLineId: soLine(few, d.bottle), quantityMilli: 480_000 }]);
  const said = d.w.must('container_missing', { documentId: id });
  assert.deepEqual(said.containers.map((c) => [c.qty, c.unitMinor, c.amountMinor]), [[20, null, 10 * 1000 + 10 * 1200]]);
  ok(d.fill(id));
  const rest = few.bill();
  assert.deepEqual([count(d, id, 'crate'), count(d, rest, 'crate'), d.missing(rest)], [20, 0, [['crate', 20]]]);
  ok(d.fill(rest));
  assert.equal(count(d, id, 'crate') + count(d, rest, 'crate'), 40);
});

test('goods credited to bill them again need no second deposit; a deposit a deleted draft had charged is said again', () => {
  const settings = { 'sales_orders.invoicing_policy': 'ordered', 'containers.follow': 'off' };
  const d = dealer(settings);
  const order = ordered(d, [d.line(d.bottle, 960), d.line(d.crate, 40)]);
  const a = order.bill([{ soLineId: soLine(order, d.crate) }]);
  const b = order.bill();
  ok(d.issue(a));
  ok(d.issue(b));
  const credit = d.w.must('create_credit_note', { fromInvoiceId: b, orderEffect: 'bill_again', idempotencyKey: 'cn' });
  d.w.must('issue_credit_note', { creditNoteId: credit.document.id, idempotencyKey: 'cni' });
  const again = order.bill();
  assert.deepEqual([d.on(again).map((l) => l.slice(0, 2)), d.missing(again)], [[['bottle', 960]], []]);

  const e = dealer(settings);
  const few = ordered(e, [e.line(e.bottle, 960), e.line(e.crate, 30)]);
  const first = few.bill([{ soLineId: soLine(few, e.crate), quantityMilli: 10_000 }]);
  const goods = few.bill([{ soLineId: soLine(few, e.bottle), quantityMilli: 480_000 }]);
  assert.deepEqual(e.missing(goods), [['crate', 10]]);
  ok(e.fill(goods));
  ok(e.issue(goods));
  e.w.must('transition_document', { documentId: first, to: 'cancelled', idempotencyKey: 'del' });
  const rest = few.bill();
  assert.deepEqual([count(e, rest, 'crate'), e.missing(rest)], [20, [['crate', 10]]]);
  ok(e.fill(rest));
  assert.deepEqual([count(e, goods, 'crate') + count(e, rest, 'crate'), e.missing(rest)], [40, []]);
});

test('what the order cannot bill here is refused and still said: not delivered, a discount, a charge, on hold', () => {
  const cases = {
    'not delivered': [{ 'sales_orders.invoicing_policy': 'delivered' }, (d) => [d.line(d.bottle, 960), d.line(d.crate, 40)]],
    'on hold': [{ 'sales_orders.allow_hold': 'on' }, (d) => [d.line(d.bottle, 960), d.line(d.crate, 40)]],
    charge: [{}, (d) => [d.line(d.bottle, 960), d.line(d.crate, 40), { description: 'Versand', quantityMilli: 1000, unitPriceMinor: 900, taxCode: 'UST81', ancillary: true }]],
    discount: [{}, (d) => [d.line(d.bottle, 960), { ...d.line(d.crate, 40), discount: { percentBp: 1000 } }]],
  };
  for (const [name, [settings, lines]] of Object.entries(cases)) {
    const d = dealer({ 'sales_orders.invoicing_policy': 'ordered', 'containers.follow': 'off', ...settings });
    const order = ordered(d, lines(d));
    // A book without stock counts what is ordered as delivered: here the crates are still on the way.
    if (name === 'not delivered') d.w.store.db.prepare('UPDATE so_line SET delivered_qty = 0 WHERE workspace_id = ? AND id = ?').run(d.w.workspaceId, soLine(order, d.crate));
    const id = order.bill([{ soLineId: soLine(order, d.bottle) }]);
    if (name === 'on hold') d.w.store.db.prepare('UPDATE sales_order SET on_hold = 1 WHERE workspace_id = ? AND id = ?').run(d.w.workspaceId, order.id);
    refused(d.fill(id), 'containers_on_order');
    const said = d.w.must('container_missing', { documentId: id });
    assert.deepEqual([said.containers[0].qty, said.amountMinor, said.problem.error], [40, null, 'containers_on_order'], name);
    assert.equal(count(d, id, 'crate'), 0);
    assert.equal(ok(d.issue(id)).warnings.some((w) => w.code === 'containers_missing'), true, name);
  }
});

test('random edits, undos and fills: what follows stands at exactly what the goods need', () => {
  let seed = 7;
  const rnd = (n) => (seed = (seed * 48271) % 2147483647) % n;
  const d = dealer({ 'containers.missing': 'refuse' });
  for (let round = 0; round < 6; round++) {
    const id = d.draft([d.line(d.bottle, 1 + rnd(3000))]);
    const past = [d.on(id)];
    for (let step = 0; step < 14; step++) {
      const has = (item) => d.read(id).lines.some((l) => l.itemId === item);
      const pick = rnd(6);
      if (pick === 0 && past.length > 1) {
        d.undo(id);
        past.pop();
        assert.deepEqual(d.on(id), past.at(-1), 'an undo brings back the lines and the marks');
        continue;
      }
      const was = JSON.stringify(d.on(id));
      if (pick === 1 && has(d.crate)) ok(d.qty(id, d.crate, 1 + rnd(90)));
      else if (pick === 2 && has(d.crate)) ok(d.away(id, d.crate));
      else if (pick === 3) ok(d.fill(id));
      else ok(d.qty(id, d.bottle, 1 + rnd(3000)));
      const now = d.on(id);
      if (JSON.stringify(now) !== was) past.push(now);
      const sum = (n) => now.filter((l) => l[0] === n).reduce((a, l) => a + l[1], 0);
      const crates = Math.ceil(sum('bottle') / 24);
      const mark = (n) => now.find((l) => l[0] === n)?.[2];
      if (mark('crate') === 'follows') assert.equal(sum('crate'), crates, JSON.stringify(now));
      assert.equal(sum('pallet'), Math.floor((mark('crate') === 'follows' ? crates : sum('crate')) / 40), JSON.stringify(now));
      const { document, lines } = d.read(id);
      assert.equal(document.subtotalMinor, lines.reduce((a, l) => a + l.lineTotalMinor, 0));
    }
  }
});

test('whole lines never take a container away, however their ids are sent; what was taken away on the page stays away', () => {
  const d = dealer();
  const glass = d.item('Glas', 100, 'UST81');
  for (const bottles of [960, 480]) {
    for (const how of ['own', 'none', 'null', 'empty']) {
      for (const before of ['as it came', 'taken away']) {
        const draft = d.draft([d.line(d.bottle, 960)]);
        if (before === 'taken away') ok(d.away(draft, d.crate));
        const id = { own: { id: d.lineOf(draft, d.bottle) }, none: {}, null: { id: null }, empty: { id: '' } }[how];
        d.w.must('update_document', { documentId: draft, patch: { lines: [{ ...d.line(d.bottle, bottles), ...id }, { ...d.line(d.bottle, 1), itemId: glass, unitPriceMinor: 100 }] } });
        const want = before === 'taken away' ? [] : bottles === 960 ? [['crate', 40, 'follows'], ['pallet', 1, 'follows']] : [['crate', 20, 'follows']];
        assert.deepEqual(d.on(draft).slice(2), want, `${how}, ${bottles}, ${before}`);
      }
    }
  }
});

test('an old number in whole lines is no decision: what follows is written to what the goods need, by hand stays by hand', () => {
  const d = dealer();
  for (const ids of [true, false]) {
    const id = d.draft([d.line(d.bottle, 24)]);
    const send = (bottles, crates) => d.w.must('update_document', { documentId: id, patch: { lines: [{ ...d.line(d.bottle, bottles), ...(ids ? { id: d.lineOf(id, d.bottle) } : {}) }, { ...d.line(d.crate, crates), ...(ids ? { id: d.lineOf(id, d.crate) } : {}) }] } });
    const full = [['crate', 40, 'follows'], ['pallet', 1, 'follows']];
    send(960, 1);
    assert.deepEqual(d.on(id).slice(1), full);
    send(960, 1);
    assert.deepEqual(d.on(id).slice(1), full);
    send(480, 1);
    assert.deepEqual(d.on(id).slice(1), [['crate', 20, 'follows']]);
    ok(d.qty(id, d.crate, 3));
    for (const sent of [3, 1, 40]) {
      send(960, sent);
      assert.deepEqual(d.on(id).slice(1), [['crate', 3, 'hand']], `sent ${sent}`);
    }
    d.set('containers.follow', 'off');
    send(960, 1);
    d.set('containers.follow', 'on');
    assert.deepEqual(d.missing(id), [['crate', 39], ['pallet', 1]], 'not written back while the setting is off, so it is said');
    ok(d.fill(id));
    assert.deepEqual([d.on(id).slice(1), d.missing(id)], [full, []]);
    ok(d.qty(id, d.crate, 30));
    d.w.must('update_document', { documentId: id, patch: { lines: [{ ...d.line(d.bottle, 960), ...(ids ? { id: d.lineOf(id, d.bottle) } : {}) }] } });
    assert.deepEqual(d.on(id).slice(1), full, 'left out, it begins anew');
  }
});

test('a container by hand in another unit stays while the page is used; after whole lines what it lacks is said', () => {
  const d = dealer({ 'items.units': 'on' });
  d.w.must('update_item', { itemId: d.crate, patch: { unit: 'piece' } });
  d.w.must('item_unit_set', { itemId: d.crate, unit: 'Stapel', num: 10, den: 1, idempotencyKey: 'us' });
  const id = d.draft([d.line(d.bottle, 960)]);
  ok(d.edit(id, { op: 'line_set', lineId: d.lineOf(id, d.crate), fields: { unit: 'Stapel', unitNum: 10, unitDen: 1, quantityMilli: 3000 } }));
  ok(d.qty(id, d.bottle, 1200));
  assert.deepEqual([d.on(id).slice(1), d.missing(id)], [[['crate', 3, 'hand']], []]);
  const lines = d.read(id).lines.map((l) => ({ id: l.id, itemId: l.itemId, description: l.description, quantityMilli: l.quantityMilli, unitPriceMinor: l.unitPriceMinor, taxCode: l.taxCode, ...(l.itemId === d.crate ? { unit: 'Stapel', unitNum: 10, unitDen: 1 } : {}) }));
  d.w.must('update_document', { documentId: id, patch: { lines } });
  assert.deepEqual(d.missing(id).find(([n]) => n === 'crate'), ['crate', 20]);
});

test('a number by hand that whole lines left out while the setting was off never comes back over a newer line', () => {
  const d = dealer();
  for (const how of ['typed', 'filled']) {
    const id = d.draft([d.line(d.bottle, 960)]);
    ok(d.qty(id, d.crate, 30));
    d.set('containers.follow', 'off');
    d.w.must('update_document', { documentId: id, patch: { lines: [d.line(d.bottle, 960)] } });
    if (how === 'typed') ok(d.edit(id, { op: 'line_add', line: d.line(d.crate, 40) }));
    d.set('containers.follow', 'on');
    if (how === 'filled') ok(d.fill(id));
    ok(d.edit(id, { op: 'line_set', lineId: d.lineOf(id, d.bottle), fields: { description: 'Saft' } }));
    assert.deepEqual([d.on(id)[1].slice(0, 2), d.on(id)[2], d.missing(id)], [['crate', 40], ['pallet', 1, 'follows'], []], how);
  }
});

test('crates of an order that whole lines leave out are billed by the order, not again beside it', () => {
  const d = dealer({ 'sales_orders.invoicing_policy': 'ordered' });
  const order = ordered(d, [d.line(d.bottle, 960), d.line(d.crate, 40)]);
  const id = order.bill();
  ok(d.follow(id, d.crate));
  ok(d.qty(id, d.crate, 30));
  const goods = d.read(id).lines.find((l) => l.itemId === d.bottle);
  d.w.must('update_document', { documentId: id, patch: { lines: [{ ...d.line(d.bottle, 960), id: goods.id }] } });
  assert.deepEqual([d.on(id), d.missing(id)], [[['bottle', 960]], [['crate', 40], ['pallet', 1]]]);
  assert.equal(d.on(order.bill()).find((l) => l[0] === 'crate')[1], 40);
});

/** An order by quantity, and a bill over `[item, quantity]` pairs of it. */
function orderBook(settings, quantities) {
  const d = dealer({ 'sales_orders.invoicing_policy': 'ordered', 'containers.follow': 'off', ...settings });
  const order = ordered(d, Object.entries(quantities).map(([name, qty]) => d.line(d[name], qty)));
  const bill = (parts) => order.bill(Object.entries(parts).map(([name, qty]) => ({ soLineId: order.soLines.find((l) => l.itemId === d[name]).id, quantityMilli: qty * 1000 })));
  const issued = (id) => (ok(d.issue(id)), id);
  return { d, order, bill, issued };
}

test('a pallet counts once: on the invoice that charges its crates, not again on the one with their goods', () => {
  const { d, order, bill, issued } = orderBook({ 'containers.missing': 'refuse' }, { bottle: 1920, crate: 80, pallet: 2 });
  const crates = bill({ crate: 40 });
  ok(d.fill(crates));
  issued(crates);
  const goods = bill({ bottle: 960 });
  assert.deepEqual(d.missing(goods), []);
  issued(goods);
  const rest = order.bill();
  assert.deepEqual(d.on(rest).map((l) => l.slice(0, 2)), [['bottle', 960], ['crate', 40], ['pallet', 1]]);
  assert.deepEqual(d.missing(rest), []);
  issued(rest);
});

test('what an invoice charges too many goes to the draft that lacks it, so that one needs no pallet for them', () => {
  const { d, bill } = orderBook({}, { bottle: 3456, crate: 96, pallet: 2 });
  const first = bill({ bottle: 2376, pallet: 2 });
  const second = bill({ bottle: 1080, crate: 96 });
  assert.deepEqual(d.missing(second), [['pallet', 1]]);
  ok(d.fill(second));
  assert.deepEqual(d.missing(first), [['crate', 48]]);
  ok(d.fill(first));
  assert.deepEqual([...d.missing(first), ...d.missing(second)], []);
});

test('an invoice credited to be billed again charges nothing any more, also its crates beside the order', () => {
  const { d, order, issued } = orderBook({}, { bottle: 480, crate: 15 });
  const wrong = order.bill();
  ok(d.fill(wrong));
  assert.deepEqual(d.on(wrong).map((l) => l.slice(0, 2)), [['bottle', 480], ['crate', 15], ['crate', 5]]);
  issued(wrong);
  const note = d.w.must('create_credit_note', { fromInvoiceId: wrong, orderEffect: 'bill_again', idempotencyKey: 'cn' }).document.id;
  d.w.must('issue_credit_note', { creditNoteId: note, idempotencyKey: 'ci' });
  assert.deepEqual(d.missing(order.bill()), [['crate', 5]]);
});

test('what an issued invoice left out is said on the next draft of the order, also when nothing on it travels in crates', () => {
  for (const [open, missing, setting] of [[30, [['crate', 10]], 'warn'], [40, [], 'refuse']]) {
    const { d, order, bill, issued } = orderBook({ 'containers.missing': setting }, { bottle: 960, crate: open, pallet: 1 });
    const crates = bill({ crate: open });
    const goods = bill({ bottle: 960 });
    if (setting === 'warn') issued(crates);
    issued(goods);
    const rest = order.bill();
    assert.deepEqual(d.missing(rest), missing, `${open} on the order`);
    ok(d.fill(rest));
    assert.deepEqual(d.missing(rest), []);
  }
});

test('one press puts on all that is missing, also when the order has only a part of it open', () => {
  const { d, bill, issued } = orderBook({}, { bottle: 1440, crate: 25 });
  issued(bill({ bottle: 480 }));
  const next = bill({ bottle: 480 });
  assert.deepEqual(d.missing(next), [['crate', 40], ['pallet', 1]]);
  ok(d.fill(next));
  assert.deepEqual(d.missing(next), []);
  assert.deepEqual(d.on(next).map((l) => l.slice(0, 2)), [['bottle', 480], ['crate', 25], ['crate', 15], ['pallet', 1]]);
});

test('a number set by hand on an issued invoice stays meant: no pallet is said for the crates that did not go', () => {
  const { d, order, bill, issued } = orderBook({ 'containers.follow': 'on' }, { bottle: 1920, pallet: 1 });
  const first = bill({ bottle: 960 });
  ok(d.qty(first, d.crate, 20));
  issued(first);
  const rest = order.bill();
  assert.deepEqual(d.on(rest).map((l) => l.slice(0, 2)), [['bottle', 960], ['pallet', 1], ['crate', 40]]);
  assert.deepEqual(d.missing(rest), []);
});

test('where no invoice goes without its containers, a number by hand does not let spare crates cover two invoices', () => {
  const { d, order, bill, issued } = orderBook({ 'containers.missing': 'refuse', 'containers.follow': 'on' }, { bottle: 960, crate: 25 });
  issued(bill({ crate: 20 }));
  const first = bill({ bottle: 480, crate: 5 });
  ok(d.follow(first, d.crate));
  ok(d.qty(first, d.crate, 4));
  assert.deepEqual(d.missing(first), [], 'the spare crates cover it');
  issued(first);
  const rest = order.bill();
  assert.deepEqual(d.on(rest).map((l) => l.slice(0, 2)), [['bottle', 480], ['crate', 1]]);
  assert.deepEqual(d.missing(rest), [['crate', 15]]);
});

test('a sale at the till that issues its invoice at once says that the containers are missing', () => {
  for (const follow of ['on', 'off']) {
    const d = dealer({ 'containers.follow': follow, 'pos.enabled': 'on', 'pos.on_account_issue': 'issue' });
    const sale = d.w.must('pos_sale_post', { contactId: d.w.contactId, onAccount: true, date: '2026-07-16', lines: [{ itemId: d.bottle, description: 'Saft', quantity: 960, unitPriceMinor: 162 }], idempotencyKey: 'pos' });
    assert.deepEqual(sale.warnings, ['containers_missing'], follow);
  }
});

test('an edit while nothing is written is noted all the same: another currency, or the setting off', () => {
  for (const pause of ['currency', 'setting']) {
    const d = dealer();
    const stop = (id) => (pause === 'setting' ? d.set('containers.follow', 'off') : d.w.must('update_document', { documentId: id, patch: { currency: 'EUR' } }));
    const go = (id) => (pause === 'setting' ? (d.set('containers.follow', 'on'), ok(d.edit(id, { op: 'set', fields: { currency: 'CHF' } }, { op: 'line_set', lineId: d.lineOf(id, d.bottle), fields: { description: 'Saft' } }))) : d.w.must('update_document', { documentId: id, patch: { currency: 'CHF' } }));
    const drafts = Object.fromEntries(['whole', 'taken', 'number', 'goods'].map((k) => [k, d.draft([d.line(d.bottle, 960)])]));
    for (const id of Object.values(drafts)) if (pause === 'currency' || id === drafts.whole) stop(id);
    d.w.must('update_document', { documentId: drafts.whole, patch: { lines: [d.line(d.bottle, 960)] } });
    ok(d.away(drafts.taken, d.crate));
    ok(d.qty(drafts.number, d.crate, 3));
    ok(d.qty(drafts.goods, d.bottle, 1920));
    if (pause === 'setting') ok(d.fill(drafts.goods));
    for (const id of Object.values(drafts)) go(id);
    assert.deepEqual(d.on(drafts.whole).slice(1), [['crate', 40, 'follows'], ['pallet', 1, 'follows']], pause);
    assert.deepEqual(d.on(drafts.taken).slice(1), [], `${pause}: no crates, so no pallet`);
    assert.deepEqual(d.on(drafts.number).slice(1), [['crate', 3, 'hand']], pause);
    // «Ergänzen» while the setting is off puts a line of its own beside the one that followed: together what is needed.
    const sum = (name) => d.on(drafts.goods).reduce((n, l) => n + (l[0] === name ? l[1] : 0), 0);
    assert.deepEqual([sum('crate'), sum('pallet'), d.missing(drafts.goods)], [80, 2, []], pause);
  }
});

test('a number that is what the goods need follows, whoever wrote it; another one is by hand', () => {
  const d = dealer();
  const id = d.draft([d.line(d.bottle, 960)]);
  ok(d.edit(id, { op: 'line_set', lineId: d.lineOf(id, d.bottle), fields: { quantityMilli: 48_000 } }, { op: 'line_set', lineId: d.lineOf(id, d.crate), fields: { quantityMilli: 2000 } }));
  assert.deepEqual(d.on(id), [['bottle', 48], ['crate', 2, 'follows']]);
  ok(d.qty(id, d.crate, 5));
  ok(d.qty(id, d.bottle, 120));
  assert.deepEqual(d.on(id), [['bottle', 120], ['crate', 5, 'hand']], 'the goods that come to a number by hand do not change it');
});

test('a new unit factor taken on a draft counts the containers again', () => {
  for (const [num, crates, pallets] of [[12, 20, 0], [48, 80, 2]]) {
    const d = dealer({ 'items.units': 'on', 'masterdata.drafts': 'hint' });
    d.w.must('update_item', { itemId: d.bottle, patch: { unit: 'piece' } });
    d.w.must('item_unit_set', { itemId: d.bottle, unit: 'box', num: 24, den: 1, idempotencyKey: 'u1' });
    const list = d.w.must('price_lists_upsert', { name: 'Kunden', contactId: d.w.contactId, idempotencyKey: 'pl' }).priceList.id;
    d.w.must('price_lists_set_price', { priceListId: list, itemId: d.bottle, priceMinor: 3000, validFrom: '2026-01-01', unit: 'box', idempotencyKey: 'pr' });
    const id = d.draft([{ itemId: d.bottle, quantityMilli: 40_000, unit: 'box', fillFromItem: true }]);
    assert.deepEqual(d.on(id).slice(1), [['crate', 40, 'follows'], ['pallet', 1, 'follows']]);
    d.w.must('item_unit_set', { itemId: d.bottle, unit: 'box', num, den: 1, reason: 'neue Schachtel', idempotencyKey: 'u2' });
    const { version } = d.w.must('document_item_changes', { documentId: id });
    d.w.must('document_item_changes_apply', { documentId: id, version, lineIds: [], restamp: [1], idempotencyKey: 'ap' });
    assert.deepEqual(d.on(id).slice(1), [['crate', crates, 'follows'], ...(pallets === 0 ? [] : [['pallet', pallets, 'follows']])], `factor ${num}`);
    const doc = d.read(id);
    assert.equal(doc.document.subtotalMinor, doc.lines.reduce((n, l) => n + l.lineTotalMinor, 0));
  }
});

test('a pallet taken away stays away while goods that travel on it are left, also when they fill none', () => {
  const d = dealer();
  const id = d.draft([d.line(d.bottle, 960)]);
  ok(d.away(id, d.pallet));
  ok(d.qty(id, d.bottle, 24));
  ok(d.qty(id, d.bottle, 960));
  assert.deepEqual(d.on(id), [['bottle', 960], ['crate', 40, 'follows']]);
});

test('the containers an order has stay as ordered and count by what stands there', () => {
  const d = dealer({ 'sales_orders.invoicing_policy': 'ordered' });
  const all = ordered(d, [d.line(d.bottle, 960), d.line(d.crate, 40)]).bill();
  assert.equal(d.on(all).find((l) => l[0] === 'crate')[2] === 'follows', false, 'the number of the order is no follower');
  const some = ordered(d, [d.line(d.bottle, 960), d.line(d.crate, 40)]);
  const goods = some.soLines.find((l) => l.itemId === d.bottle).id;
  assert.deepEqual(d.on(some.bill([{ soLineId: goods, quantityMilli: 960_000 }])), [['bottle', 960]], 'no pallet for crates that are not billed yet');
});

test('what an edit does to the containers that follow is told with it: an order offers them again', () => {
  const d = dealer({ 'sales_orders.invoicing_policy': 'ordered' });
  const id = ordered(d, [d.line(d.bottle, 960), d.line(d.crate, 40)]).bill();
  ok(d.follow(id, d.crate));
  const told = ok(d.qty(id, d.bottle, 480)).warnings.filter((w) => w.code === 'order_reduced');
  assert.equal(told.length, 2, 'the goods and their crates');
});

test('§H-TENANT: the marks of a neighbour are never read or written', () => {
  const d = dealer();
  const id = d.draft([d.line(d.bottle, 960)]);
  const other = copyRowsToNeighbour(d.w, 'container_follow');
  const theirs = () => d.w.store.db.prepare('SELECT * FROM container_follow WHERE workspace_id <> ? ORDER BY id').all(d.w.workspaceId);
  const before = theirs();
  assert.ok(before.length === 2 && other === 2);
  ok(d.qty(id, d.crate, 3));
  ok(d.follow(id, d.crate));
  assert.deepEqual(theirs(), before);
});

test('§H-TENANT: neither the marks nor the orders of a neighbour decide what follows', () => {
  const d = dealer({ 'sales_orders.invoicing_policy': 'ordered' });
  const id = ordered(d, [d.line(d.bottle, 960)]).bill();
  for (const table of ['container_follow', 'so_line', 'so_line_invoice']) assert.ok(copyRowsToNeighbour(d.w, table) > 0, table);
  const { db } = d.w.store;
  db.prepare("UPDATE container_follow SET state = 'gone', line_id = NULL, quantity_milli = NULL WHERE workspace_id <> ?").run(d.w.workspaceId);
  // The neighbour's order has the crates as a line of its own, under the very invoice id of this book.
  const theirs = db.prepare('SELECT workspace_id AS w, id FROM so_line WHERE workspace_id <> ? ORDER BY rowid DESC').get(d.w.workspaceId);
  db.prepare('UPDATE so_line SET item_id = ? WHERE id = ?').run(d.crate, theirs.id);
  db.prepare('UPDATE so_line_invoice SET workspace_id = ?, so_line_id = ? WHERE workspace_id <> ?').run(theirs.w, theirs.id, d.w.workspaceId);
  assert.deepEqual(d.on(id), [['bottle', 960], ['crate', 40, 'follows'], ['pallet', 1, 'follows']]);
  ok(d.qty(id, d.bottle, 24));
  ok(d.qty(id, d.bottle, 960));
  assert.deepEqual(d.on(id), [['bottle', 960], ['crate', 40, 'follows'], ['pallet', 1, 'follows']]);
  const glass = d.item('Glas', 100, 'UST81');
  const free = d.draft([{ ...d.line(d.bottle, 1), itemId: glass, unitPriceMinor: 100 }]);
  db.prepare('UPDATE so_line_invoice SET invoice_id = ? WHERE workspace_id <> ?').run(free, d.w.workspaceId);
  ok(d.edit(free, { op: 'line_add', line: d.line(d.bottle, 48) }));
  assert.deepEqual(d.on(free).filter((l) => l[2]), [['crate', 2, 'follows']]);
});
