// @ts-nocheck
/**
 * Independent critic, unit 1a (the draft engine of the invoice editor), round 2, on the merge with the sheet (90deb5712).
 * Its four findings are repaired and run live; the rest held. Report: docs/critics/invoice-draft-engine-r2.md. Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book, confirmedOrder } from './so-w0-support.mjs';
import { priceInUnit } from '../../dist/core/sales/unitMath.js';
import { readDraftState, statesOf } from '../../dist/core/sales/documentRevisions.js';

const read = (w, documentId) => w.must('get_document', { documentId });
const TRANSPORT = { description: 'Transport', unitPriceMinor: 1000, taxCode: 'UST81' };

/** An article counted in pieces (CHF 1.00) and the units given as `name: [num, den]`. */
function world(units) {
  const w = book();
  w.must('settings_set', { key: 'items.units', value: 'on', idempotencyKey: 's' });
  const itemId = w.must('create_item', { name: 'Schraube', unit: 'piece', defaultUnitPriceMinor: 100, defaultTaxCode: 'UST81', idempotencyKey: 'it' }).item.id;
  for (const [unit, [num, den]] of Object.entries(units)) w.must('item_unit_set', { itemId, unit, num, den, idempotencyKey: unit });
  const U = (unit) => (units[unit] ? { unit, unitNum: units[unit][0], unitDen: units[unit][1] } : { unit });
  const line = (unit, quantityMilli, unitPriceMinor) => ({ itemId, description: 'Schraube', taxCode: 'UST81', quantityMilli, unitPriceMinor, ...(unit === 'piece' ? {} : U(unit)) });
  const bill = (salesOrderId) => w.run('sales_order_invoice', { salesOrderId, idempotencyKey: w.key('i') });
  const set = (documentId, fields, n = 0) => w.run('document_edit', { documentId, ops: [{ op: 'line_set', lineId: read(w, documentId).lines[n].id, fields }] });
  const issue = (invoiceId, more = {}) => w.run('issue_invoice', { invoiceId, ...more, idempotencyKey: w.key('is') });
  const fromQuote = (lines) => {
    const quoteId = w.must('quotes_create', { contactId: w.contactId, lines, idempotencyKey: w.key('q') }).document.id;
    w.must('quotes_send', { quoteId, idempotencyKey: w.key('qs') });
    w.must('quotes_accept', { quoteId, idempotencyKey: w.key('qa') });
    return w.must('quotes_convert', { quoteId, to: 'invoice', target: 'invoice', idempotencyKey: w.key('qc') }).document.id;
  };
  return { w, itemId, U, line, bill, set, issue, fromQuote };
}

// --- findings -----------------------------------------------------------------------------------

test('M1a a pallet of 2400 ordered, 2 pieces billed: another price and another VAT code ask for a reason', () => {
  for (const fields of [{ unitPriceMinor: 5000 }, { taxCode: 'UST26' }]) {
    const o = world({ pallet: [2400, 1] });
    const { invoiceId } = o.bill(confirmedOrder(o.w, [o.line('pallet', 1000, 240000)]));
    o.set(invoiceId, { unit: 'piece', quantityMilli: 2000 });
    o.set(invoiceId, fields);
    assert.equal(o.issue(invoiceId).error, 'order_line_differs', JSON.stringify(fields));
  }
});

test('M1b pieces billed one invoice at a time are off the order: never more than the pallet', () => {
  const o = world({ pallet: [2400, 1] });
  const orderId = confirmedOrder(o.w, [o.line('pallet', 1000, 240000)]);
  for (let i = 0; i < 3; i += 1) {
    const { invoiceId } = o.bill(orderId);
    o.set(invoiceId, { unit: 'piece', quantityMilli: 2000 });
    assert.equal(o.issue(invoiceId).ok, true);
  }
  const { invoiceId } = o.bill(orderId);
  o.issue(invoiceId);
  const billed = o.w.store.db.prepare("SELECT SUM(l.quantity_milli * COALESCE(l.unit_num, 1)) AS n FROM document_line l JOIN document d ON d.id = l.document_id WHERE d.status = 'issued'").get().n;
  assert.ok(billed <= 2400000, `${billed / 1000} pieces billed of 2400`);
});

test('M2a an accepted quote at 100.00 a gross: gross, piece, gross is 100.00 again, or the answer says it is not', () => {
  const o = world({ gross: [144, 1] });
  const id = o.fromQuote([o.line('gross', 100000, 10000)]);
  o.set(id, { unit: 'piece', quantityMilli: 14400000 });
  const back = o.set(id, { ...o.U('gross'), quantityMilli: 100000 });
  assert.ok(back.lines[0].unitPriceMinor === 10000 || (back.warnings ?? []).some((x) => x.code === 'price_rounded'), `${back.lines[0].unitPriceMinor}: ${JSON.stringify(back.priceConverted)}`);
});

test('M2b goods of a quote whose price rounds away to 0.00 do not go out as a free item unasked', () => {
  const o = world({ gross: [144, 1] });
  const id = o.fromQuote([o.line('gross', 100000, 50), TRANSPORT]);
  o.set(id, { unit: 'piece', quantityMilli: 14400000 });
  const r = o.issue(id);
  assert.equal(r.ok, false, `issued at ${r.document?.subtotalMinor}, the quote says 6000`);
});

// --- what held ----------------------------------------------------------------------------------

const random = (seed) => {
  let s = seed;
  const rnd = () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  return { rnd, pick: (a) => a[Math.floor(rnd() * a.length)] };
};

test('H1 random orders of several lines (7, 12, 144, 1000:3, 1:2), units to and fro, undo, credits, Stornos, EUR: the order price in every unit, never more than ordered', () => {
  const units = { box: [12, 1], seven: [7, 1], gross: [144, 1], thousand3: [1000, 3], half: [1, 2] };
  const quantity = { box: 5000, seven: 6000, gross: 2000, thousand3: 3000, half: 90000, piece: 100000 };
  const step = { box: 1000, seven: 2000, gross: 1000, thousand3: 3000, half: 5000, piece: 11000 };
  const { rnd, pick } = random(21);
  const seen = { issued: 0, asked: 0, credited: 0, storno: 0, undone: 0, full: 0 };
  const base = (r) => ((r.sign ?? 1) * r.quantity_milli * (r.unit_num ?? 1)) / (r.unit_den ?? 1);
  for (let n = 0; n < 14; n += 1) {
    const o = world(units);
    const { w } = o;
    const eur = n % 3 === 0;
    if (eur) w.must('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.9471', asOf: '2026-07-16', source: 'manual', idempotencyKey: 'fx' });
    const names = Object.keys(quantity);
    const lines = Array.from({ length: pick([1, 2, 3]) }, () => { const u = pick(names); return o.line(u, quantity[u], pick([100, 1234, 14400, 999999])); });
    const orderId = w.must('sales_order_create', { contactId: w.contactId, ...(eur ? { currency: 'EUR' } : {}), lines, idempotencyKey: 'so' }).salesOrder.id;
    w.must('sales_order_confirm', { salesOrderId: orderId, idempotencyKey: 'sc' });
    const orderLines = w.store.db.prepare('SELECT * FROM so_line WHERE sales_order_id = ?').all(orderId);
    const linked = (id) => w.store.db.prepare('SELECT dl.*, sl.unit_price_rappen AS p, sl.unit_num AS sn, sl.unit_den AS sd FROM document_line dl JOIN so_line_invoice x ON x.invoice_line_id = dl.id JOIN so_line sl ON sl.id = x.so_line_id WHERE dl.document_id = ?').all(id);
    const due = (r) => priceInUnit(r.p, { unitNum: r.sn, unitDen: r.sd }, { unitNum: r.unit_num, unitDen: r.unit_den }).priceMinor;
    const issued = [];
    for (let i = 0; i < 18; i += 1) {
      if (rnd() < 0.7 || issued.length === 0) {
        const made = o.bill(orderId);
        if (!made.ok) {
          assert.equal(made.error, 'nothing_to_invoice');
          seen.full += 1;
          continue;
        }
        const id = made.invoiceId;
        const typed = new Set();
        for (let k = pick([0, 1, 3, 5]); k > 0; k -= 1) {
          const at = Math.floor(rnd() * linked(id).length);
          const u = pick(names);
          const price = rnd() < 0.15;
          const r = o.set(id, price ? { unitPriceMinor: 700 } : { ...o.U(u), quantityMilli: step[u] }, at);
          if (!r.ok) continue;
          if (price) typed.add(r.lines[at].id);
          for (const l of linked(id)) if (!typed.has(l.id)) assert.equal(l.unit_price_minor, due(l), `seed ${n}.${i}`);
          if (rnd() < 0.15 && r.revisionId !== null && w.run('document_undo', { documentId: id, revisionId: r.revisionId, idempotencyKey: w.key('u') }).ok) seen.undone += 1;
        }
        let r = o.issue(id);
        const differs = linked(id).some((l) => l.unit_price_minor !== due(l) || due(l) === 0);
        if (r.error === 'order_line_differs') {
          assert.ok(differs);
          seen.asked += 1;
          r = o.issue(id, { overrideReason: 'Abgemacht' });
        } else if (r.ok) assert.ok(!differs, 'issued at another price unasked');
        if (r.ok) {
          issued.push(id);
          seen.issued += 1;
        } else {
          assert.ok(r.error === 'exceeds_order' || (r.error === 'invalid_line' && differs), r.error);
          w.must('transition_document', { documentId: id, to: 'cancelled', idempotencyKey: w.key('x') });
        }
      } else if (rnd() < 0.6) {
        const id = pick(issued);
        const l = w.store.db.prepare('SELECT dl.position, dl.quantity_milli AS q, x.so_line_id AS s FROM document_line dl JOIN so_line_invoice x ON x.invoice_line_id = dl.id WHERE dl.document_id = ?').get(id);
        const c = w.run('create_credit_note', { fromInvoiceId: id, mode: 'partial', lines: [{ position: l.position, quantityMilli: l.q >= 2000 ? 1000 : l.q, soLineId: l.s }], idempotencyKey: w.key('c') });
        if (c.ok && w.run('issue_credit_note', { creditNoteId: c.creditNote?.id ?? c.document.id, idempotencyKey: w.key('ci') }).ok) seen.credited += 1;
      } else if (w.run('transition_document', { documentId: issued[issued.length - 1], to: 'cancelled', idempotencyKey: w.key('st') }).ok) {
        issued.pop();
        seen.storno += 1;
      }
      for (const s of orderLines) {
        const sum = w.store.db.prepare("SELECT dl.*, CASE d.type WHEN 'invoice' THEN 1 ELSE -1 END AS sign FROM so_line_invoice x JOIN document d ON d.id = x.invoice_id JOIN document_line dl ON dl.id = x.invoice_line_id WHERE x.so_line_id = ? AND d.status NOT IN ('cancelled', 'draft')").all(s.id).reduce((t, r) => t + base(r), 0);
        assert.ok(sum <= base({ quantity_milli: s.qty, unit_num: s.unit_num, unit_den: s.unit_den }) + 1e-3, `seed ${n}.${i}: ${sum}`);
      }
    }
    w.store.close();
  }
  for (const [what, count] of Object.entries(seen)) assert.ok(count > 0, `${what}: ${JSON.stringify(seen)}`);
});

test('H2 random drafts with typing, parts, undo and rows of the old whole form: every state reads back byte for byte and no word is lost', () => {
  const { rnd, pick } = random(8);
  let old = 0;
  for (let n = 0; n < 8; n += 1) {
    const w = book();
    let t = Date.parse('2026-07-16T08:00:00.000Z');
    w.ctx.clock = { now: () => new Date(t).toISOString() };
    const id = w.must('create_document', { type: 'invoice', contactId: w.contactId, lines: [TRANSPORT, { description: 'Reise', priceOpen: true, taxCode: 'UST81' }], idempotencyKey: 'd' }).document.id;
    const now = () => JSON.stringify(readDraftState(w.ctx, id));
    const rows = () => w.store.db.prepare('SELECT * FROM document_revision WHERE document_id = ? ORDER BY seq').all(id);
    const want = new Map();
    const words = new Set();
    for (let i = 0; i < 50; i += 1) {
      t += pick([1000, 20000, 61000]);
      const g = read(w, id);
      const word = `Wort${i};`;
      const field = pick(['notes', 'intro', 'title']);
      const was = g.document[field] ?? '';
      const at = pick([...g.rows.map((r) => r.line ?? r.part), null]);
      const history = w.must('document_history', { documentId: id });
      const act = pick(['add', 'add', 'add', 'front', 'replace', 'cut', 'line', 'part', 'move', 'undo', 'redo', 'update']);
      const op = { add: { op: 'set', fields: { [field]: was + word } }, front: { op: 'set', fields: { [field]: word + was } }, replace: { op: 'set', fields: { [field]: word } }, cut: { op: 'set', fields: { [field]: was.slice(0, 4) } }, line: { op: 'line_add', line: { description: word, unitPriceMinor: 5, taxCode: 'UST81' }, after: at }, part: { op: 'part_add', part: { kind: 'text', body: word }, after: at }, move: { op: 'line_move', lineId: pick(g.lines).id, after: at } }[act];
      let r;
      if (op !== undefined) r = w.run('document_edit', { documentId: id, ops: [op] });
      else if (act === 'update') r = w.run('update_document', { documentId: id, patch: { notes: word }, idempotencyKey: w.key('p') });
      else if (history[`${act}able`] === null) continue;
      else r = w.must('document_undo', { documentId: id, revisionId: history[`${act}able`], idempotencyKey: w.key('u') });
      if (!r.ok) continue;
      if (!['cut', 'move', 'undo', 'redo'].includes(act)) words.add(word);
      const all = rows();
      if (all.length > 0) want.set(all[all.length - 1].id, now());
      if (all.length > 0 && rnd() < 0.15) {
        const k = Math.floor(rnd() * all.length);
        w.store.db.prepare('UPDATE document_revision SET state_json = ? WHERE id = ?').run(JSON.stringify(statesOf(all)[k]), all[k].id);
        old += 1;
      }
    }
    const all = rows();
    const states = statesOf(all);
    all.forEach((r, i) => want.has(r.id) && assert.equal(JSON.stringify(states[i]), want.get(r.id), `${n}: ${r.act}`));
    const told = JSON.stringify(states) + all.map((r) => r.changes_json).join('');
    for (const word of words) assert.ok(told.includes(word), `${n}: ${word}`);
    w.store.close();
  }
  assert.ok(old > 10);
});

test('H3 the paper of a draft is the paper of its issue: converted price, unit, free line in a rate of its own, title, texts', () => {
  const o = world({ box: [12, 1] });
  const { w } = o;
  const { invoiceId } = o.bill(confirmedOrder(w, [o.line('box', 2000, 1206)]));
  o.set(invoiceId, { unit: 'piece', quantityMilli: 24000 });
  const e = w.must('document_edit', { documentId: invoiceId, ops: [{ op: 'set', fields: { title: 'Lieferung Juli', reference: 'B-77', intro: 'Guten Tag' } }, { op: 'line_add', line: { itemId: o.itemId, description: 'Muster', unit: 'piece', unitPriceMinor: 0, taxCode: 'UST26', quantityMilli: 3000 } }, { op: 'line_add', line: { description: 'Reise', taxCode: 'UST81' } }] });
  const paper = (documentId) => w.must('document_sheet', { documentId }).pages.flatMap((p) => p.ops.flatMap((x) => (x.text === undefined ? [] : [x.text])));
  assert.ok(paper(invoiceId).includes('offen'));
  assert.equal(o.issue(invoiceId).error, 'line_without_price');
  w.must('document_edit', { documentId: invoiceId, ops: [{ op: 'line_remove', lineId: e.lines[2].id }] });
  const draft = paper(invoiceId);
  assert.equal(o.issue(invoiceId).ok, true);
  const issued = paper(invoiceId);
  assert.deepEqual([draft.filter((x) => !issued.includes(x)), issued.filter((x) => !draft.includes(x))], [['Entwurf', 'Entwurf'], ['R-2026-0001']]);
  for (const x of ['Lieferung Juli', 'B-77', 'Guten Tag', '24', '1.01', '24.24', 'Muster', 'MWST 8.1 %']) assert.ok(issued.includes(x), x);
  assert.equal(issued.some((x) => x.includes('2.6')), false, 'the free line states no rate, as the books hold none');
});
