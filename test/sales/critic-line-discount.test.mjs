// @ts-nocheck
/**
 * The money critic of the line discount (D04.3a), not written by its builder. What a line and a part come to is worked out
 * here a second time, from the paper (D04 §4.10) and in exact fractions; nothing is taken from lineAmount.ts. Invented data.
 * A test marked TODO shows a fault the critic found (docs/specs/critic/D04.3a-line-discount-critic.md).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getAction } from '../../dist/api/registry.js';
import { pinFor } from '../../dist/core/agent/vorschlagPin.js';
import { shop, ordered, piece, pct } from './line-discount-support.mjs';
import { book, confirmedOrder, deliver, lineRows, stockItem } from './so-w0-support.mjs';

// --- the second calculator: whole numbers only, half away from zero -------------------------------------------------
const half = (n, d) => (2n * (n % d) >= d ? n / d + 1n : n / d);
const max = (a, b) => (a > b ? a : b);
const min = (a, b) => (a < b ? a : b);
const gross = (l, q) => half(BigInt(q) * BigInt(l.price), 1000n);
/** What `q` thousandths of the line come to when the agreement is read for that quantity. */
function agreed(l, q) {
  const g = gross(l, q);
  if (l.kind === undefined) return g;
  if (l.kind === 'percent') return g - half(g * BigInt(l.v), 10000n);
  const counted = l.kind === 'amount' ? min(BigInt(q), BigInt(l.q0)) : BigInt(q);
  return max(0n, g - half(BigInt(l.v) * counted, BigInt(l.q0)));
}
/** The order line, held between what is billed and what is billed plus the rest at the full price. */
const orderNet = (l, parts) => {
  const q = parts.reduce((s, p) => s + p.q, 0);
  const net = parts.reduce((s, p) => s + p.net, 0n);
  return max(net, min(net + gross(l, Math.max(0, l.q - q)), agreed(l, l.q)));
};
const partNet = (l, parts, q) => {
  const billed = parts.reduce((s, p) => s + p.q, 0);
  const net = parts.reduce((s, p) => s + p.net, 0n);
  const open = orderNet(l, parts) - net;
  const after = l.q - billed - q;
  if (after <= 0) return open;
  return min(min(gross(l, q), open), max(max(0n, open - gross(l, after)), agreed(l, billed + q) - net));
};
const dice = (seed) => (n) => {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return Math.floor((seed / 4294967296) * n);
};
const said = (l) => (l.kind === undefined ? undefined : l.kind === 'percent' ? { percentBp: l.v } : { amountMinor: l.v, grows: l.kind === 'amount_grows' });

test('orders at random: every part, the order and their sum are the second calculator\'s figures', () => {
  for (let seed = 1; seed <= 30; seed++) {
    const r = dice(seed * 7919);
    const q = 1000 * (1 + r(9));
    const price = 1 + r(r(3) === 0 ? 20 : 9000);
    const kind = ['percent', 'amount', 'amount_grows'][r(3)];
    const l = { q, q0: q, price, kind, v: 1 + r(kind === 'percent' ? 10000 : (q / 1000) * price) };
    const o = ordered(piece(q, price, said(l)));
    let parts = [];
    const look = (at) => {
      for (const p of parts) assert.equal(BigInt(o.net(p.id)[0]), p.net, `seed ${seed} ${at} part ${p.q} ${JSON.stringify(l)}`);
      for (const p of parts) assert.ok(p.net >= 0n && p.net <= gross(l, p.q), `seed ${seed} ${at}: 0 <= part <= gross`);
      assert.equal(BigInt(o.orderNet()), orderNet(l, parts), `seed ${seed} ${at} order ${JSON.stringify(l)}`);
    };
    for (let act = 0; act < 8; act++) {
      const open = l.q - parts.reduce((s, p) => s + p.q, 0);
      const w = r(6);
      const at = parts.length > 0 ? r(parts.length) : -1;
      if (w < 3 && open > 0) {
        const n = 1000 * (1 + r(open / 1000));
        const net = partNet(l, parts, n);
        parts.push({ id: o.bill(n), q: n, net });
      } else if (w === 3 && at >= 0 && !parts[at].issued) {
        const others = parts.filter((_, i) => i !== at);
        const n = 1000 * (1 + r((l.q - others.reduce((s, p) => s + p.q, 0)) / 1000));
        const net = partNet(l, others, n);
        o.set(parts[at].id, n);
        parts[at] = { ...parts[at], q: n, net };
      } else if (w === 4 && at >= 0 && !parts[at].issued) {
        o.drop(parts[at].id);
        parts = parts.filter((_, i) => i !== at);
      } else if (w === 5) {
        const billed = parts.reduce((s, p) => s + p.q, 0);
        l.q = Math.max(1000, billed, 1000 * (1 + r(14)));
        o.raise(l.q);
      } else if (at >= 0 && !parts[at].issued && parts[at].net > 0n) {
        o.issue(parts[at].id);
        parts[at].issued = true;
      }
      look(`act ${act}`);
    }
    if (parts.reduce((s, p) => s + p.q, 0) < l.q) {
      const net = partNet(l, parts, l.q - parts.reduce((s, p) => s + p.q, 0));
      parts.push({ id: o.bill(), q: l.q - parts.reduce((s, p) => s + p.q, 0), net });
    }
    look('all billed');
    assert.equal(parts.reduce((s, p) => s + p.net, 0n), BigInt(o.orderNet()), `seed ${seed}: the parts are the order`);
  }
});

test('invoices at random: lines, total, journal, VAT return, open amount and the whole credit say one figure', () => {
  for (let seed = 1; seed <= 12; seed++) {
    const r = dice(seed * 104729);
    const s = shop();
    const codes = { UST81: 810n, UST26: 260n, UST38: 380n };
    const lines = Array.from({ length: 1 + r(4) }, () => {
      const q = 1 + r(9000);
      const price = 100 + r(9000);
      const kind = [undefined, 'percent', 'amount', 'amount_grows'][r(4)];
      const l = { q, q0: q, price, kind };
      l.v = 1 + r(kind === 'percent' ? 9000 : Math.max(1, Number(gross(l, q)) - 1));
      return { l, code: Object.keys(codes)[r(3)] };
    });
    const d = s.doc([...lines.map(({ l, code }) => s.line(l.q, l.price, said(l), { taxCode: code })), s.line(1000, 5000)]);
    const id = d.document.id;
    const nets = [...lines.map(({ l }) => agreed(l, l.q)), 5000n];
    const net = nets.reduce((a, b) => a + b, 0n);
    assert.deepEqual(s.columns(id).map((c) => BigInt(c.net)), nets, `seed ${seed}`);
    s.issue(id);
    const read = s.get(id);
    assert.equal(BigInt(read.document.subtotalMinor), net);
    for (const [i, { l }] of lines.entries()) assert.equal(BigInt(read.lines[i].discountMinor ?? 0), gross(l, l.q) - nets[i], `seed ${seed} line ${i + 1}`);
    const booked = (account) => s.rows(`SELECT COALESCE(SUM(jl.debit_minor), 0) - COALESCE(SUM(jl.credit_minor), 0) AS x FROM journal_line jl JOIN account a ON a.id = jl.account_id WHERE a.number LIKE ?`, account)[0].x;
    assert.equal(booked('1100'), read.document.totalMinor, 'the receivable is the total');
    assert.equal(-booked('3%'), Number(net), 'the revenue is the net amount');
    const back = s.must('create_credit_note', { fromInvoiceId: id, mode: 'full' }).document;
    s.must('issue_credit_note', { creditNoteId: back.id });
    assert.equal(s.get(back.id).document.totalMinor, read.document.totalMinor);
    assert.equal(booked('1100'), 0, 'credited whole: nothing is left');
    assert.equal(booked('3%'), 0);
  }
});

test('append-only: an issued line keeps its discount, whatever is tried and whatever setting changes', () => {
  const s = shop();
  const id = s.doc([s.line(3000, 1000, { amountMinor: 100 })]).document.id;
  s.issue(id);
  const was = JSON.stringify(s.rows('SELECT * FROM document_line'));
  const [l] = s.get(id).lines;
  s.refused('document_edit', { documentId: id, ops: [{ op: 'line_set', lineId: l.id, fields: { discount: null } }] });
  s.refused('update_document', { documentId: id, patch: { lines: [s.line(3000, 1000)] } });
  for (const [key, value] of [['documents.discount_input', 'percent'], ['documents.discount_on_quantity', 'grows'], ['documents.show_discount', 'price_only']]) s.must('settings_set', { key, value });
  assert.equal(JSON.stringify(s.rows('SELECT * FROM document_line')), was);
});

test('the same key writes a part and an edit once', () => {
  const o = ordered(piece(10000, 1000, { amountMinor: 333 }));
  const input = { salesOrderId: o.id, lines: [{ soLineId: o.so, quantityMilli: 3000 }], idempotencyKey: 'once' };
  const first = o.w.run('sales_order_invoice', input);
  const [l] = o.get(first.invoiceId).lines;
  const edit = { documentId: first.invoiceId, ops: [{ op: 'line_set', lineId: l.id, fields: { quantityMilli: 2000 } }], idempotencyKey: 'edit' };
  assert.equal(o.w.run('document_edit', edit).ok, true);
  const was = o.snapshot();
  assert.equal(o.w.run('sales_order_invoice', input).invoiceId, first.invoiceId);
  o.w.run('document_edit', edit);
  assert.equal(o.snapshot(), was);
  assert.deepEqual(o.links(), [{ qty: 2000, net: 1933 }]);
});

test('another company neither reads nor changes the discount', () => {
  const s = shop();
  const documentId = s.doc([s.line(3000, 1000, pct)]).document.id;
  const other = book({ name: 'Zweite Muster AG', store: s.w.store, ids: s.w.ids });
  const [l] = s.get(documentId).lines;
  const was = JSON.stringify(s.rows('SELECT * FROM document_line'));
  for (const r of [other.run('get_document', { documentId }), other.run('price_explain', { lineId: l.id }), other.run('document_edit', { documentId, ops: [{ op: 'line_set', lineId: l.id, fields: { discount: null } }], idempotencyKey: 't' })]) {
    assert.equal(r.error, 'not_found');
    assert.doesNotMatch(JSON.stringify(r), /percent|1000/);
  }
  assert.equal(JSON.stringify(s.rows('SELECT * FROM document_line')), was);
});

test('an agent\'s proposal is pinned to the kind and the figure of a discount', () => {
  for (const [verb, key, type] of [['issue_invoice', 'invoiceId', 'invoice'], ['quotes_send', 'quoteId', 'quote']]) {
    const s = shop();
    const id = s.must('create_document', { type, contactId: s.customer, lines: [s.line(2000, 5000, pct)] }).document.id;
    const pin = () => pinFor(s.w.ctx, verb, { [key]: id }).digest;
    const set = (discount) => s.edit(id, [{ op: 'line_set', lineId: s.get(id).lines[0].id, fields: { discount } }]);
    const first = pin();
    set({ amountMinor: 1000 });
    const amount = pin();
    set({ amountMinor: 1000, grows: true });
    assert.equal(new Set([first, amount, pin()]).size, 3, `${verb}: one net amount, three agreements`);
    set(pct);
    assert.equal(pin(), first);
  }
});

test('backup and restore: a part, its credit, the order and a Serie carry their discount, and the copy bills the same rest', () => {
  const backupDir = mkdtempSync(join(tmpdir(), 'cld-'));
  try {
    const o = ordered([piece(10000, 1000, { amountMinor: 333 }), piece(6000, 777, { amountMinor: 100, grows: true }), piece(3000, 35, pct)]);
    const a = o.bill(4000);
    o.bill(3000);
    o.issue(a);
    o.credit(a, 1000);
    o.must('create_recurring_schedule', { contactId: o.customer, interval: 'monthly', anchorDate: '2026-08-01', lines: [o.line(3000, 1000, { amountMinor: 100, grows: true })] });
    const deps = { store: o.w.store, clock: o.w.ctx.clock, ids: o.w.ids, backupDir };
    const bk = getAction('create_backup').run(deps, { workspaceId: o.w.workspaceId, idempotencyKey: 'bk' });
    assert.equal(bk.ok, true, JSON.stringify(bk));
    const re = getAction('restore_backup').run({ ...deps, embedder: true }, { source: bk.artifactRef, newWorkspaceName: 'Kopie AG', confirmed: true });
    assert.equal(re.ok, true, JSON.stringify(re));
    const of = (ws, sql) => o.w.store.db.prepare(sql).all(ws).map((x) => ({ ...x }));
    for (const sql of [
      'SELECT position, quantity_milli, unit_price_minor, line_total_minor, discount_kind, discount_value, discount_qty FROM document_line WHERE workspace_id = ? ORDER BY rowid',
      'SELECT qty, discount_kind, discount_value, discount_qty FROM so_line WHERE workspace_id = ? ORDER BY rowid',
      'SELECT qty, net_minor FROM so_line_invoice WHERE workspace_id = ? ORDER BY rowid',
      "SELECT json_extract(lines_json, '$[0].discount') AS d FROM recurring_schedule WHERE workspace_id = ?",
    ]) assert.deepEqual(of(re.workspaceId, sql), of(o.w.workspaceId, sql), sql);
    const order = of(re.workspaceId, 'SELECT id FROM sales_order WHERE workspace_id = ?')[0].id;
    const rest = getAction('sales_order_invoice').run(deps, { workspaceId: re.workspaceId, salesOrderId: order, idempotencyKey: 'rest' });
    assert.equal(rest.ok, true, JSON.stringify(rest));
    assert.deepEqual(o.net(rest.invoiceId), o.net(o.bill()));
  } finally {
    rmSync(backupDir, { recursive: true, force: true });
  }
});

test('input that is no discount is refused by name and writes nothing', () => {
  const s = shop();
  const bad = ['10', NaN, true, 0, {}, { percentBp: '1000' }, { percentBp: 10001 }, { percentBp: -1 }, { amountMinor: 1.5 }, { amountMinor: 1e20 }, { percentBp: 100, amountMinor: 5 }, { percentBp: 0, amountMinor: 0 }, { amount: 5 }];
  for (const discount of bad) {
    const r = s.refused('create_document', { type: 'invoice', contactId: s.customer, lines: [s.line(1000, 1000, discount)] });
    // US-A11.39: a name the discount does not have is refused by the verb itself now, as at the door.
    assert.equal(r.error, discount?.amount === undefined ? 'invalid_input' : 'unknown_field', JSON.stringify(discount));
  }
  assert.equal(s.refused('create_document', { type: 'invoice', contactId: s.customer, lines: [s.line(1000, 1000, { amountMinor: 1001 })] }).error, 'discount_above_line');
  assert.equal(s.rows('SELECT COUNT(*) AS n FROM document')[0].n, 0);
  assert.deepEqual(s.columns(s.doc([s.line(1000, 1000, { percentBp: 10000 })]).document.id).map((c) => c.net), [0]);
});

// --- findings ------------------------------------------------------------------------------------------------------
const newRate = (o) => o.w.must('vat_rate_change', { effectiveFrom: '2027-01-01', normalBp: 850 }).rows;

test('a new VAT rate counts a quote and an invoice after the discount', () => {
  const s = shop();
  s.must('create_document', { type: 'quote', contactId: s.customer, lines: [s.line(10000, 10000, { percentBp: 5000 })] });
  s.doc([s.line(10000, 10000, { percentBp: 5000 }, { supplyDate: '2027-02-01' })]);
  assert.deepEqual(newRate(s).map((r) => [r.kind, r.netMinor, r.taxDifferenceMinor]), [['quote', 50000, 200], ['invoice', 50000, 200]]);
});

test('M1 a new VAT rate counts the open part of an order after the discount', () => {
  const o = ordered(piece(10000, 10000, { amountMinor: 50000 }));
  assert.equal(o.orderNet(), 50000);
  assert.deepEqual(newRate(o).map((r) => [r.kind, r.netMinor, r.taxDifferenceMinor]), [['sales_order', 50000, 200]]);
});

test('M1 a new VAT rate: what is billed or shipped is out at its own part, and nothing is left of a line at 100 %', () => {
  const said = (o) => newRate(o).filter((r) => r.kind === 'sales_order').map((r) => r.netMinor);
  // 10 x 100.00 less 500.00, 4 billed at 200.00: 300.00 stay open.
  const billed = ordered(piece(10000, 10000, { amountMinor: 50000 }));
  billed.issue(billed.bill(4000));
  assert.deepEqual(said(billed), [30000]);
  assert.deepEqual(said(ordered(piece(10000, 10000, { percentBp: 10000 }))), []);
  // 3 x 10.00 less 1.00 is 29.00; one billed is 9.67, the rest 19.33. A shipped one that is not billed counts like a billed one.
  const parts = ordered(piece(3000, 1000, { amountMinor: 100 }));
  const first = parts.net(parts.bill(1000))[0];
  assert.deepEqual(said(parts), [2900 - first]);
  assert.deepEqual(parts.net(parts.bill(2000)), [2900 - first], 'and that is what the rest is billed at');
  assert.deepEqual(said(parts), []);
  // 4 x 10.00 less 0.02 is 39.98; the half Rappen is rounded up: one piece 9.99, three 29.98. Less 10.00: 7.50 a piece.
  for (const [amountMinor, afterOne, afterThree] of [[2, 2999, 1000], [1000, 2250, 750]]) {
    const w = book();
    const { itemId, locationId } = stockItem(w, 10);
    const id = confirmedOrder(w, [{ itemId, quantityMilli: 4000, unitPriceMinor: 1000, taxCode: 'UST81', discount: { amountMinor } }]);
    const soLineId = lineRows(w, id)[0].id;
    const ship = () => deliver(w, id, locationId, [{ soLineId, qty: 1000 }]);
    ship();
    assert.deepEqual(said({ w }), [afterOne], 'shipped and not billed');
    w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('inv') });
    assert.deepEqual(said({ w }), [afterOne], 'the shipped one is billed now');
    ship();
    ship();
    assert.deepEqual(said({ w }), [afterThree], 'three shipped, one of them billed');
  }
});

test('M1 a new VAT rate counts a Serie after the discount', () => {
  const s = shop();
  s.must('create_recurring_schedule', { contactId: s.customer, interval: 'monthly', anchorDate: '2027-02-01', lines: [s.line(10000, 10000, { percentBp: 5000 })] });
  assert.deepEqual(newRate(s).map((r) => [r.kind, r.netMinor, r.taxDifferenceMinor]), [['series', 50000, 200]]);
});

/** An invoice made from an accepted quote. */
function fromQuote(lines, settings = {}, more = {}) {
  const s = shop(more);
  for (const [key, value] of Object.entries(settings)) s.must('settings_set', { key, value });
  const quoteId = s.must('quotes_create', { contactId: s.customer, validUntil: '2030-12-31', lines: typeof lines === 'function' ? lines(s) : lines }).document.id;
  s.must('quotes_send', { quoteId });
  s.must('quotes_accept', { quoteId, actor: 'user_1' });
  return { ...s, id: s.must('quotes_convert', { quoteId, to: 'invoice', target: 'invoice' }).document.id };
}

test('L1 a quoted line let go by a save without ids names the discount that goes with it', () => {
  const s = fromQuote([piece(10000, 10000, pct)], { 'documents.quote_line_without_id': 'allow' });
  const r = s.must('update_document', { documentId: s.id, patch: { lines: [piece(10000, 10000)] } });
  assert.deepEqual(s.columns(s.id).map((c) => c.net), [100000], 'the quote said 90000');
  assert.deepEqual(r.warnings.filter((w) => w.code === 'quote_line_left').flatMap((w) => w.lines.map((l) => [l.position, l.unitPriceMinor, l.discountMinor])), [[1, 10000, 10000]]);
});

test('L2 a growing amount of a quote, carried through another unit, is no deviation by its rounding', { todo: 'L2, accepted: the paper keeps the Rappen that come off when the unit changes (D04 4.10); the deviation names 0.04' }, () => {
  const s = fromQuote((w) => {
    const itemId = w.item('Kabel', 1000);
    w.must('item_unit_set', { itemId, unit: 'Karton', num: 10, den: 1 });
    return [{ ...piece(20000, 1000, { amountMinor: 50, grows: true }), itemId }];
  }, {}, { units: true });
  const set = (fields) => s.edit(s.id, [{ op: 'line_set', lineId: s.get(s.id).lines[0].id, fields }]);
  set({ quantityMilli: 7000 });
  set({ unit: 'Karton', unitNum: 10, unitDen: 1, quantityMilli: 700 });
  set({ quantityMilli: 5000 });
  assert.equal((s.get(s.id).agreedPriceDiffers ?? []).length, 0);
});

// --- readers -------------------------------------------------------------------------------------------------------
test('the year-end accrual proposes what the next part then bills', () => {
  for (const discount of [undefined, { amountMinor: 333 }, { amountMinor: 333, grows: true }, pct]) {
    const o = ordered(piece(10000, 1000, discount));
    o.must('settings_set', { key: 'sales_orders.year_end_accrual', value: 'propose' });
    o.issue(o.bill(4000));
    o.w.store.db.prepare('UPDATE so_line SET delivered_qty = 7000').run();
    const { proposals } = o.w.must('sales_order_year_end_accruals', { closingDate: '2026-12-31' });
    assert.deepEqual(proposals.map((p) => p.amountMinor), o.net(o.bill(3000)), JSON.stringify(discount));
  }
});

test('the margin of an order in euros: the net at the rate of the order, less the cost in francs', () => {
  const s = shop();
  const itemId = s.item('Ware', 1000);
  s.must('update_item', { itemId, patch: { costPriceMinor: 300 } });
  const id = s.must('sales_order_create', { contactId: s.customer, currency: 'EUR', lines: [{ ...piece(10000, 1000, pct), itemId }] }).salesOrder.id;
  s.w.store.db.prepare("UPDATE sales_order SET fx_rate = '0.95' WHERE id = ?").run(id);
  assert.equal(s.w.must('sales_order_get', { salesOrderId: id, includeMargin: true }).margin.totalMinor, 5550);
});

test('a Serie run twice writes one invoice at the net of its template', () => {
  const s = shop();
  s.must('create_recurring_schedule', { contactId: s.customer, interval: 'monthly', anchorDate: '2026-07-01', lines: [s.line(3000, 1000, { amountMinor: 100, grows: true }), s.line(1000, 1000, pct), s.line(2000, 1000, { amountMinor: 700 })] });
  for (const key of ['g', 'g', 'h']) assert.equal(s.w.run('run_due_recurring', { asOf: '2026-07-16', idempotencyKey: key }).ok, true);
  const docs = s.rows('SELECT id FROM document');
  assert.equal(docs.length, 1);
  assert.deepEqual(s.columns(docs[0].id).map((c) => c.net), [2900, 900, 1300]);
  assert.equal(s.w.must('recurring_summary', {}).totalMinor, 5100);
});

// --- guards for spots a mutant passed the builder's suites ------------------------------------------------------------
test('a copy of a part, saved as it was read and without ids, keeps the share it has', () => {
  const o = ordered(piece(3000, 335, pct));
  o.bill(1000);
  const id = o.must('duplicate_document', { documentId: o.bill(1000) }).document.id;
  assert.deepEqual(o.net(id), [302], '10 % of 3.35 alone would be 3.01');
  const lines = o.get(id).lines.map((l) => ({ itemId: l.itemId, description: l.description, quantityMilli: l.quantityMilli, unitPriceMinor: l.unitPriceMinor, taxCode: l.taxCode, discount: l.discount }));
  o.must('update_document', { documentId: id, patch: { lines } });
  assert.deepEqual(o.net(id), [302]);
});

test('a duplicate at current prices keeps the discount and works it out on the new price', () => {
  const s = shop();
  const itemId = s.item('Ware', 1000);
  const id = s.doc([{ ...s.line(2000, 1000, pct), itemId }]).document.id;
  s.must('update_item', { itemId, patch: { defaultUnitPriceMinor: 2000 } });
  s.must('settings_set', { key: 'documents.duplicate.prices', value: 'current' });
  assert.deepEqual(s.columns(s.must('duplicate_document', { documentId: id }).document.id), [{ kind: 'percent', value: 1000, qty: null, net: 3600 }]);
});

test('sending or confirming an order is pinned to the discount of its lines', () => {
  for (const verb of ['sales_order_send', 'sales_order_confirm']) {
    const s = shop();
    const salesOrderId = s.must('sales_order_create', { contactId: s.customer, lines: [s.line(2000, 5000, pct)] }).salesOrder.id;
    const pin = () => pinFor(s.w.ctx, verb, { salesOrderId }).digest;
    const was = pin();
    const [{ id: soLineId }] = s.rows('SELECT id FROM so_line');
    s.must('sales_order_update', { salesOrderId, lines: [{ soLineId, quantityMilli: 2000, discount: { amountMinor: 1000 } }] });
    assert.notEqual(pin(), was, verb);
  }
});

test('a part whose neighbour is gone keeps its amount when something else on it is edited', () => {
  const o = ordered(piece(3000, 335, pct));
  const first = o.bill(1000);
  const second = o.bill(1000);
  assert.deepEqual([o.net(first), o.net(second)], [[301], [302]]);
  o.drop(first);
  o.edit(second, [{ op: 'line_set', lineId: o.get(second).lines[0].id, fields: { description: 'Montage im Lager' } }]);
  assert.deepEqual(o.net(second), [302], 'the part of a new order would be 301, this one stands');
});

test('two lines that differ only in their unit, sent in another order and without ids, stay the lines they were', () => {
  const s = shop({ units: true });
  const itemId = s.item('Kabel', 100);
  s.must('item_unit_set', { itemId, unit: 'Karton', num: 12, den: 1 });
  const single = { ...s.line(1000, 100, pct), itemId, unit: 'piece' };
  const box = { ...single, unit: 'Karton', unitNum: 12, unitDen: 1 };
  const id = s.doc([single, box]).document.id;
  const [one, two] = s.get(id).lines.map((l) => l.id);
  s.must('update_document', { documentId: id, patch: { lines: [box, single] } });
  assert.deepEqual(s.get(id).lines.map((l) => [l.id, l.unit ?? null]), [[two, 'Karton'], [one, null]]);
});

test('a new VAT rate, orders at random: billed, credited, cancelled, shipped, raised and lowered', () => {
  const add = (l, q, net, more) => max(0n, min(gross(l, more), agreed(l, q + more) - net));
  for (let seed = 1; seed <= 25; seed++) {
    const r = dice(seed * 6151);
    const w = book();
    const must = (verb, input) => w.must(verb, { ...input, idempotencyKey: w.key('k') });
    must('settings_set', { key: 'sales_orders.edit_after_confirm', value: 'remainder' });
    must('settings_set', { key: 'sales_orders.invoicing_policy', value: 'ordered' });
    const { itemId, locationId } = stockItem(w, 60);
    const n = 1 + r(12);
    const price = 1 + r(r(3) ? 6000 : 15);
    const kind = ['percent', 'amount', 'amount_grows'][seed % 3];
    const l = { q: n * 1000, q0: n * 1000, price, kind, v: 1 + r(kind === 'percent' ? 10000 : n * price) };
    const salesOrderId = confirmedOrder(w, [{ ...piece(l.q, price, said(l)), itemId }]);
    const soLineId = lineRows(w, salesOrderId)[0].id;
    const bills = [];
    let shipped = 0;
    const billed = () => {
      const rows = w.store.db.prepare("SELECT k.qty, k.net_minor AS net FROM so_line_invoice k JOIN document d ON d.id = k.invoice_id WHERE d.status <> 'cancelled' AND (d.type = 'invoice' OR d.status <> 'draft')").all();
      return { q: rows.reduce((t, x) => t + x.qty, 0), net: rows.reduce((t, x) => t + BigInt(x.net), 0n) };
    };
    const part = (quantityMilli) => w.run('sales_order_invoice', { salesOrderId, lines: [{ soLineId, quantityMilli }], idempotencyKey: w.key('b') });
    for (let act = 0; act < 9; act++) {
      const open = l.q - billed().q;
      const d = bills[r(bills.length || 1)];
      const t = r(8);
      if (t < 2 && open > 0) bills.push(part(1000 * (1 + r(open / 1000))).invoiceId);
      else if (t === 2 && d) w.run('issue_invoice', { invoiceId: d, idempotencyKey: w.key('i') });
      else if (t === 3 && d) w.run('transition_document', { documentId: d, to: 'cancelled', idempotencyKey: w.key('x') });
      else if (t === 4 && d) {
        const c = w.run('create_credit_note', { fromInvoiceId: d, mode: 'partial', lines: [{ position: 1, quantityMilli: 1000, soLineId }], idempotencyKey: w.key('c') });
        if (c.ok) w.run('issue_credit_note', { creditNoteId: c.document.id, idempotencyKey: w.key('ci') });
      } else if (t === 5 && shipped < l.q) {
        const qty = 1000 * (1 + r((l.q - shipped) / 1000));
        const note = w.run('delivery_note_create', { salesOrderId, locationId, lines: [{ soLineId, qty }], idempotencyKey: w.key('n') });
        if (note.ok && w.run('delivery_note_issue', { deliveryNoteId: note.deliveryNote.id, idempotencyKey: w.key('ni') }).ok) shipped += qty;
      } else if (t > 5) {
        const quantityMilli = 1000 * (1 + r(14));
        if (w.run('sales_order_update', { salesOrderId, lines: [{ soLineId, quantityMilli }], idempotencyKey: w.key('u') }).ok) l.q = quantityMilli;
      }
      const b = billed();
      const waiting = Math.max(0, shipped - b.q);
      const rest = Math.max(0, l.q - b.q - waiting);
      const before = { q: b.q + waiting, net: b.net + (waiting > 0 ? add(l, b.q, b.net, waiting) : 0n) };
      const listed = newRate({ w }).reduce((t_, x) => t_ + x.netMinor, 0);
      const at = `seed ${seed} act ${act} ${JSON.stringify(l)}`;
      assert.equal(BigInt(listed), rest === 0 ? 0n : add(l, before.q, before.net, rest), at);
      assert.ok(listed >= 0 && BigInt(listed) <= gross(l, rest), at);
      if (waiting > 0 || rest === 0) continue;
      const last = part(rest);
      if (!last.ok) continue;
      assert.equal(w.must('get_document', { documentId: last.invoiceId }).lines[0].lineTotalMinor, listed, `${at}: the rest is billed at what the list says`);
      must('transition_document', { documentId: last.invoiceId, to: 'cancelled' });
    }
  }
});

test('a new VAT rate: an open piece that is paid for already counts 0.00, never less', () => {
  // 10 x 10.00 less 90.00, raised to 20: ten pieces at 1.00, ten at 10.00. The first ten cancelled, the order lowered to 11.
  const o = ordered(piece(10000, 1000, { amountMinor: 9000 }));
  o.raise(20000);
  const early = o.bill(10000);
  assert.deepEqual([o.net(early), o.net(o.bill(10000))], [[1000], [10000]]);
  o.drop(early);
  assert.deepEqual(newRate(o).map((r) => r.netMinor), [1000]);
  o.raise(11000);
  assert.deepEqual(newRate(o).map((r) => r.netMinor), []);
  assert.deepEqual(o.net(o.bill(1000)), [0]);
});

test('L4 a new VAT rate: the rest of a pallet billed in pieces is what the list says', { todo: 'L4, older: rateChange.ts counts the open part in rounded thousandths of the unit, with and without a discount' }, () => {
  for (const discount of [undefined, pct]) {
    const s = shop({ units: true });
    s.must('settings_set', { key: 'sales_orders.invoicing_policy', value: 'ordered' });
    const itemId = s.item('Rohr', 2691);
    s.w.store.db.prepare('UPDATE item SET track_stock = 1 WHERE id = ?').run(itemId);
    s.must('item_unit_set', { itemId, unit: 'Palette', num: 144, den: 1 });
    const salesOrderId = s.must('sales_order_create', { contactId: s.customer, lines: [{ ...piece(4000, 387504, discount), itemId, unit: 'Palette', unitNum: 144, unitDen: 1 }] }).salesOrder.id;
    s.must('sales_order_confirm', { salesOrderId });
    const [{ id: soLineId }] = s.rows('SELECT id FROM so_line');
    const first = s.must('sales_order_invoice', { salesOrderId, lines: [{ soLineId, quantityMilli: 1000 }] }).invoiceId;
    s.edit(first, [{ op: 'line_set', lineId: s.get(first).lines[0].id, fields: { unit: 'piece', quantityMilli: 518000 } }]);
    const [{ netMinor }] = newRate(s);
    assert.equal(s.columns(s.must('sales_order_invoice', { salesOrderId }).invoiceId)[0].net, netMinor, JSON.stringify(discount));
  }
});
