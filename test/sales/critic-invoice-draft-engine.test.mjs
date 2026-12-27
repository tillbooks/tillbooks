// @ts-nocheck
/**
 * Independent critic, unit 1a (the draft engine of the invoice editor), round 1 at 70b4f102a. The findings came as `todo` and
 * are repaired; the rest held. Report: docs/critics/invoice-draft-engine.md. Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book, confirmedOrder } from './so-w0-support.mjs';
import { pinFor } from '../../dist/core/agent/vorschlagPin.js';

const edit = (w, documentId, ...ops) => w.run('document_edit', { documentId, ops });
const read = (w, documentId) => w.must('get_document', { documentId });
const create = (w, lines, type = 'invoice') => w.must('create_document', { type, contactId: w.contactId, lines, idempotencyKey: w.key('d') });

/** An article in pieces (CHF 1.00) and boxes of `num`, one order line of it, and the draft that bills it. */
function ordered(line, num = 12) {
  const w = book();
  w.must('settings_set', { key: 'items.units', value: 'on', idempotencyKey: 's' });
  const itemId = w.must('create_item', { name: 'Mineral', unit: 'piece', defaultUnitPriceMinor: 100, defaultTaxCode: 'UST81', idempotencyKey: 'it' }).item.id;
  w.must('item_unit_set', { itemId, unit: 'box', num, den: 1, idempotencyKey: 'un' });
  const orderId = confirmedOrder(w, [{ itemId, description: 'Mineral', taxCode: 'UST81', ...line }]);
  const bill = () => w.must('sales_order_invoice', { salesOrderId: orderId, idempotencyKey: w.key('i') }).invoiceId;
  return { w, itemId, orderId, bill };
}
const BOX = { unit: 'box', unitNum: 12, unitDen: 1 };

// --- findings -----------------------------------------------------------------------------------

// The critic asked for a refusal here. The ruling after the report (class A) repairs it one step earlier: the price of an
// order is carried into the new unit, so the issue is right and needs no reason; a price stated for the wrong unit asks.
test('H1a 2 boxes at 12.00 ordered, the line switched to 24 pieces: 1.00 a piece, 24.00 in all; 12.00 a piece asks for a reason', () => {
  const o = ordered({ ...BOX, quantityMilli: 2000, unitPriceMinor: 1200 });
  const invoiceId = o.bill();
  const lineId = read(o.w, invoiceId).lines[0].id;
  const r = edit(o.w, invoiceId, { op: 'line_set', lineId, fields: { unit: 'piece', quantityMilli: 24000 } });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual([r.lines[0].unitPriceMinor, r.document.subtotalMinor], [100, 2400]);
  assert.deepEqual(r.priceConverted, [{ lineId, position: 1, fromUnit: 'box', toUnit: 'piece', beforeMinor: 1200, afterMinor: 100, exact: true, differenceMinor: 0 }]);
  edit(o.w, invoiceId, { op: 'line_set', lineId, fields: { unitPriceMinor: 1200 } });
  assert.equal(o.w.run('issue_invoice', { invoiceId, idempotencyKey: 'x' }).error, 'order_line_differs');
  edit(o.w, invoiceId, { op: 'line_set', lineId, fields: { unitPriceMinor: 100 } });
  assert.equal(o.w.must('issue_invoice', { invoiceId, idempotencyKey: 'y' }).document.subtotalMinor, 2400);
});

test('H1b 24 pieces at 1.00 ordered, the line switched to 2 boxes: 12.00 a box, 24.00 in all; 1.00 a box asks for a reason', () => {
  const o = ordered({ quantityMilli: 24000, unitPriceMinor: 100 });
  const invoiceId = o.bill();
  const lineId = read(o.w, invoiceId).lines[0].id;
  const r = edit(o.w, invoiceId, { op: 'line_set', lineId, fields: { ...BOX, quantityMilli: 2000 } });
  assert.deepEqual([r.lines[0].unitPriceMinor, r.document.subtotalMinor], [1200, 2400], JSON.stringify(r));
  edit(o.w, invoiceId, { op: 'line_set', lineId, fields: { unitPriceMinor: 100 } });
  assert.equal(o.w.run('issue_invoice', { invoiceId, idempotencyKey: 'x' }).error, 'order_line_differs');
  edit(o.w, invoiceId, { op: 'line_set', lineId, fields: { unitPriceMinor: 1200 } });
  assert.equal(o.w.must('issue_invoice', { invoiceId, idempotencyKey: 'y' }).document.subtotalMinor, 2400);
});

test('H1c the same goods at the same price in the other unit are no deviation; billing_link_check sees the wrong one', () => {
  const o = ordered({ quantityMilli: 24000, unitPriceMinor: 100 });
  const right = o.bill();
  edit(o.w, right, { op: 'line_set', lineId: read(o.w, right).lines[0].id, fields: { ...BOX, quantityMilli: 2000, unitPriceMinor: 1200 } });
  const kinds = () => o.w.must('billing_link_check', {}).findings.map((f) => f.kind);
  assert.deepEqual(kinds(), [], '2 boxes at 12.00 are 24 pieces at 1.00');
  edit(o.w, right, { op: 'line_set', lineId: read(o.w, right).lines[0].id, fields: { unitPriceMinor: 100 } });
  assert.deepEqual(kinds(), ['order_line_differs']);
});

test('H1d a price that stays while its unit changes is named in the answer', () => {
  const o = ordered({ quantityMilli: 1000, unitPriceMinor: 100 });
  const d = create(o.w, [{ itemId: o.itemId, description: 'Mineral', quantityMilli: 1000, ...BOX, unitPriceMinor: 1100, taxCode: 'UST81' }]);
  const r = edit(o.w, d.document.id, { op: 'line_set', lineId: d.lines[0].id, fields: { unit: 'piece' } });
  assert.ok((r.repriced ?? []).length + (r.priceKept ?? []).length + (r.warnings ?? []).length > 0, `11.00 per box is now ${r.lines[0].unitPriceMinor} per piece, and nothing says so`);
});

test('M1 ten minutes of text, then overwritten by one key: the history still has the text', () => {
  const w = book();
  const documentId = create(w, [{ description: 'Montage', unitPriceMinor: 100 }]).document.id;
  let t = Date.parse('2026-07-16T08:00:00.000Z');
  w.ctx.clock = { now: () => new Date(t).toISOString() };
  const say = (notes) => {
    t += 30_000;
    assert.equal(edit(w, documentId, { op: 'set', fields: { notes } }).ok, true);
  };
  let text = '';
  for (let i = 0; i < 20; i += 1) say((text += `Satz ${i}. `));
  say('x');
  const told = JSON.stringify(w.must('document_history', { documentId }).revisions) + JSON.stringify(w.store.db.prepare('SELECT state_json FROM document_revision').all());
  assert.ok(told.includes('Satz 19.'), 'the text is in no revision and no undo brings it back');
});

test('M2a a quote with an open price waits for approval; a price stated as 0 since then makes the card stale', () => {
  const w = book();
  const q = w.must('quotes_create', { contactId: w.contactId, lines: [{ description: 'Montage', unitPriceMinor: 1000, taxCode: 'UST81' }, { description: 'Reise', priceOpen: true, taxCode: 'UST81' }], idempotencyKey: 'q' });
  const pin = () => pinFor(w.ctx, 'quotes_send', { quoteId: q.document.id }).digest;
  const shown = pin();
  assert.equal(edit(w, q.document.id, { op: 'line_set', lineId: q.lines[1].id, fields: { unitPriceMinor: 0 } }).ok, true);
  assert.notEqual(pin(), shown, 'the card showed a quote that could not go out; the approval now sends «Reise» at 0.00');
});

test('M2b a line resent without its id that stays the same line keeps its open price', () => {
  const w = book();
  const d = create(w, [{ description: 'Reise', priceOpen: true }], 'order');
  const r = w.must('update_document', { documentId: d.document.id, patch: { lines: [{ description: 'Reise', unitPriceMinor: 0 }] }, idempotencyKey: 'u' });
  assert.equal(r.lines[0].id, d.lines[0].id, 'it is the stored line');
  assert.equal(w.run('transition_document', { documentId: d.document.id, to: 'issued', idempotencyKey: 'i' }).error, 'line_without_price');
});

test('M2c a Serie made from a draft with an open price does not take it for 0.00', () => {
  const w = book();
  const d = create(w, [{ description: 'Wartung', priceOpen: true, taxCode: 'UST81' }]);
  const r = w.run('create_recurring_schedule', { templateDocumentId: d.document.id, interval: 'monthly', anchorDate: '2026-07-01', idempotencyKey: 'rs' });
  assert.equal(r.ok, false, JSON.stringify(r.schedule?.lines));
});

test('L1 a box of 144 billed piece by piece: never more pieces than ordered', () => {
  const o = ordered({ quantityMilli: 1000, unit: 'box', unitNum: 144, unitDen: 1, unitPriceMinor: 14400 }, 144);
  let pieces = 0;
  for (; pieces < 200; pieces += 1) {
    const r = o.w.run('sales_order_invoice', { salesOrderId: o.orderId, idempotencyKey: o.w.key('i') });
    if (!r.ok) break;
    edit(o.w, r.invoiceId, { op: 'line_set', lineId: read(o.w, r.invoiceId).lines[0].id, fields: { unit: 'piece', quantityMilli: 1000, unitPriceMinor: 100 } });
    if (!o.w.run('issue_invoice', { invoiceId: r.invoiceId, overrideReason: 'Stück', idempotencyKey: o.w.key('x') }).ok) break;
  }
  assert.equal(pieces, 144);
});

test('L2 after a merge the undo stack moves on', () => {
  const w = book();
  const documentId = create(w, [{ description: 'Montage', unitPriceMinor: 100 }]).document.id;
  const survivor = w.must('create_contact', { name: 'Gärtnerei Lind', partyRole: 'customer', idempotencyKey: 'c' }).contact.id;
  edit(w, documentId, { op: 'set', fields: { title: 'eins' } });
  w.must('contacts_merge', { sourceId: w.contactId, targetId: survivor, idempotencyKey: 'm' });
  edit(w, documentId, { op: 'set', fields: { notes: 'zwei' } });
  const next = () => w.must('document_history', { documentId }).undoable;
  for (let i = 0; i < 4 && next() !== null; i += 1) w.must('document_undo', { documentId, revisionId: next(), idempotencyKey: w.key('u') });
  assert.equal(read(w, documentId).document.title, null, 'the step before the merge can be taken back');
});

// --- what held ----------------------------------------------------------------------------------

const cells = (w, id) => {
  const { draft_version: _v, ...doc } = w.store.db.prepare('SELECT * FROM document WHERE id = ?').get(id);
  const lines = w.store.db.prepare('SELECT * FROM document_line WHERE document_id = ? ORDER BY position').all(id);
  const parts = w.store.db.prepare('SELECT * FROM document_part WHERE document_id = ? ORDER BY id').all(id).map(({ created_at: _c, ...p }) => p);
  return JSON.stringify([doc, lines, parts]);
};

test('P1 random acts on 12 drafts (units, tiers, customers, parts): the total is the sum, a refusal writes nothing, every undo, redo and restore is the exact state', () => {
  let s = 41;
  const rnd = () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  let undone = 0;
  for (let n = 0; n < 12; n += 1) {
    const w = book();
    if (n % 2 === 0) w.must('settings_set', { key: 'items.units', value: 'on', idempotencyKey: 's' });
    w.must('settings_set', { key: 'documents.history_fold', value: 'off', idempotencyKey: 'f' });
    const itemId = w.must('create_item', { name: 'Topf', unit: 'piece', defaultUnitPriceMinor: 100, defaultTaxCode: 'UST81', idempotencyKey: 'it' }).item.id;
    if (n % 2 === 0) w.must('item_unit_set', { itemId, unit: 'box', num: 12, den: 1, idempotencyKey: 'un' });
    const other = w.must('create_contact', { name: 'Gärtnerei Lind', partyRole: 'customer', idempotencyKey: 'c' }).contact.id;
    const priceListId = w.must('price_lists_upsert', { name: 'P', contactId: w.contactId, idempotencyKey: 'pl' }).priceList.id;
    for (const [i, x] of [{ priceMinor: 90 }, { priceMinor: 70, minQtyMilli: 10000 }].entries()) w.must('price_lists_set_price', { priceListId, itemId, validFrom: '2026-01-01', ...x, idempotencyKey: `p${i}` });
    const id = create(w, [{ description: 'A', unitPriceMinor: 1000, taxCode: 'UST81' }, { description: 'B', unitPriceMinor: 1234, quantityMilli: 1333, taxCode: 'UST26' }], pick(['invoice', 'order'])).document.id;
    const states = [cells(w, id)];
    const revs = [null];
    for (let i = 0; i < 20; i += 1) {
      const g = read(w, id);
      const line = () => pick(g.lines)?.id;
      const part = () => pick(g.parts)?.id;
      const row = () => pick([...g.rows.map((r) => r.line ?? r.part), null]);
      const op = pick([
        () => ({ op: 'line_add', line: { itemId, fillFromItem: true, quantityMilli: pick([1000, 12000, 2500]) }, after: row() }),
        () => ({ op: 'line_add', line: { description: `x${i}`, unitPriceMinor: pick([0, 5, null]) }, after: row() }),
        () => ({ op: 'line_set', lineId: line(), fields: { quantityMilli: pick([1, 999, 10000]) } }),
        () => ({ op: 'line_set', lineId: line(), fields: pick([{ unitPriceMinor: 7 }, { price: 'calculated' }, { taxCode: null }, { supplyDate: '2026-03-04' }, BOX]) }),
        () => ({ op: 'line_remove', lineId: line() }),
        () => ({ op: 'line_move', lineId: line(), after: row() }),
        () => ({ op: 'part_add', part: { kind: pick(['text', 'group', 'subtotal']), body: `b${i}` }, after: row() }),
        () => ({ op: 'part_add', part: { kind: 'text', body: `c${i}`, bound: true }, after: row() }),
        () => ({ op: 'part_move', partId: part(), after: row() }),
        () => ({ op: 'block_move', partId: part(), after: row() }),
        () => ({ op: 'set', fields: pick([{ contactId: pick([other, w.contactId]) }, { supplyDate: '2026-06-01' }, { title: `t${i}` }, { dueDate: '2026-10-10' }]) }),
      ])();
      const before = cells(w, id);
      const r = edit(w, id, op);
      if (!r.ok || r.revisionId === null) {
        assert.equal(cells(w, id), before, JSON.stringify([op, r.error]));
        continue;
      }
      assert.equal(r.document.subtotalMinor, r.lines.reduce((sum, l) => sum + l.lineTotalMinor, 0), JSON.stringify(op));
      states.push(cells(w, id));
      revs.push(r.revisionId);
    }
    for (let i = states.length - 1; i > 0; i -= 1, undone += 1) {
      w.must('document_undo', { documentId: id, revisionId: revs[i], idempotencyKey: w.key('u') });
      assert.equal(cells(w, id), states[i - 1], `undo ${i}`);
    }
    for (let i = 1; i < states.length; i += 1) {
      w.must('document_undo', { documentId: id, revisionId: w.must('document_history', { documentId: id }).redoable, idempotencyKey: w.key('u') });
      assert.equal(cells(w, id), states[i], `redo ${i}`);
    }
    const k = 1 + Math.floor(rnd() * (states.length - 1));
    w.must('document_restore', { documentId: id, revisionId: revs[k], idempotencyKey: 'r' });
    assert.equal(cells(w, id), states[k], `restore ${k}`);
    w.store.close();
  }
  assert.ok(undone > 60, String(undone));
});

test('P2 an undo is exact after the price, the article, the units, the price settings, the VAT code and the customer changed', () => {
  const changes = {
    price: (w, i) => w.must('update_item', { itemId: i, patch: { defaultUnitPriceMinor: 9900 }, idempotencyKey: 'c' }),
    archived: (w, i) => w.must('archive_item', { itemId: i, idempotencyKey: 'c' }),
    units: (w) => w.must('settings_set', { key: 'items.units', value: 'on', idempotencyKey: 'c' }),
    keep: (w) => w.must('settings_set', { key: 'documents.reprice_lines', value: 'keep', idempotencyKey: 'c' }),
    nameOnly: (w) => w.must('settings_set', { key: 'items.line.fill', value: 'name_only', idempotencyKey: 'c' }),
    code: (w) => w.must('vat_code_deactivate', { code: 'UST26', idempotencyKey: 'c' }),
    customer: (w) => w.must('archive_contact', { contactId: w.contactId, idempotencyKey: 'c' }),
  };
  for (const [name, change] of Object.entries(changes)) {
    const w = book();
    const itemId = w.must('create_item', { name: 'Topf', defaultUnitPriceMinor: 1200, defaultTaxCode: 'UST81', unit: 'piece', idempotencyKey: 'i' }).item.id;
    const other = w.must('create_contact', { name: 'Gärtnerei Lind', partyRole: 'customer', idempotencyKey: 'o' }).contact.id;
    const d = create(w, [{ itemId, fillFromItem: true, quantityMilli: 2500 }, { description: 'x', quantityMilli: 333, unitPriceMinor: 777, taxCode: 'UST26', supplyDate: '2026-05-01', supplyPeriodEnd: '2026-05-31' }]);
    const id = d.document.id;
    edit(w, id, { op: 'part_add', part: { kind: 'text', body: 'gebunden', bound: true }, after: d.lines[1].id }, { op: 'set', fields: { title: 'T', reference: 'R', intro: 'I', outro: 'O', notes: 'N', dueDate: '2026-09-01', supplyDate: '2026-06-01' } });
    const before = cells(w, id);
    const e = edit(w, id, { op: 'line_set', lineId: d.lines[0].id, fields: { quantityMilli: 9000 } }, { op: 'line_remove', lineId: d.lines[1].id }, { op: 'set', fields: { title: null, dueDate: null, supplyDate: '2026-07-07', contactId: other } });
    assert.equal(e.ok, true, JSON.stringify(e));
    change(w, itemId);
    w.must('document_undo', { documentId: id, revisionId: e.revisionId, idempotencyKey: 'u' });
    assert.equal(cells(w, id), before, name);
  }
});

test('P3 everything printed changes the pin of an approval: texts, their place and order, title, reference, unit, order of lines', () => {
  const o = ordered({ quantityMilli: 1000, unitPriceMinor: 100 });
  const { w } = o;
  const d = create(w, [{ itemId: o.itemId, description: 'Mineral', unitPriceMinor: 100, unit: 'piece', taxCode: 'UST81' }, { description: 'Reise', unitPriceMinor: 200, taxCode: 'UST81' }]);
  const id = d.document.id;
  const [a, b] = d.lines.map((l) => l.id);
  const { x, y } = edit(w, id, { op: 'part_add', part: { kind: 'text', body: 'eins' }, after: a, ref: 'x' }, { op: 'part_add', part: { kind: 'text', body: 'zwei' }, after: 'x', ref: 'y' }).refs;
  const pin = () => pinFor(w.ctx, 'issue_invoice', { invoiceId: id }).digest;
  let last = pin();
  for (const op of [
    { op: 'part_move', partId: y, after: a }, { op: 'part_move', partId: y, place: 'foot' }, { op: 'part_set', partId: x, fields: { hidden: true } }, { op: 'part_set', partId: x, fields: { body: 'Neues Konto' } },
    { op: 'line_move', lineId: b, after: null }, { op: 'line_set', lineId: a, fields: BOX }, { op: 'set', fields: { title: 'T' } }, { op: 'set', fields: { reference: 'R' } }, { op: 'set', fields: { intro: 'I' } },
    { op: 'part_add', part: { kind: 'page_break' }, after: a }, { op: 'line_set', lineId: b, fields: { supplyDate: '2026-05-01', supplyPeriodEnd: '2026-05-31' } },
  ]) {
    const r = edit(w, id, op);
    assert.equal(r.ok, true, JSON.stringify([op, r]));
    assert.notEqual(pin(), last, JSON.stringify(op));
    last = pin();
  }
});

test('P4 issued stays issued: no act, undo or restore changes a cell or a booking', () => {
  const w = book();
  const d = create(w, [{ description: 'Montage', unitPriceMinor: 1000, taxCode: 'UST81' }]);
  const documentId = d.document.id;
  const e = edit(w, documentId, { op: 'set', fields: { title: 'T' } });
  w.must('issue_invoice', { invoiceId: documentId, expectVersion: 2, idempotencyKey: 'i' });
  const all = () => cells(w, documentId) + JSON.stringify(['journal_entry', 'journal_line', 'document_revision'].map((t) => w.store.db.prepare(`SELECT * FROM ${t}`).all()));
  const before = all();
  for (const op of [{ op: 'set', fields: { notes: 'x' } }, { op: 'line_set', lineId: d.lines[0].id, fields: { unitPriceMinor: 1 } }, { op: 'line_remove', lineId: d.lines[0].id }, { op: 'part_add', part: { kind: 'text', body: 'x' } }]) assert.equal(edit(w, documentId, op).error, 'document_immutable');
  for (const verb of ['document_undo', 'document_restore']) assert.equal(w.run(verb, { documentId, revisionId: e.revisionId, idempotencyKey: verb }).error, 'document_immutable');
  assert.equal(all(), before);
});
