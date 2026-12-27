// @ts-nocheck
/**
 * Independent critic, unit 1a (the draft engine of the invoice editor), round 4, on aca2d646f: the kind of a credit line is
 * stated. Findings are `todo` until repaired (L1 is); the rest held. Report: docs/critics/invoice-draft-engine-r4.md. Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book, confirmedOrder } from './so-w0-support.mjs';
import { w0World, approvedEntry, issueAndLines } from '../retainers/w0-support.mjs';
import { makeContext } from '../../dist/core/context.js';
import { getAction } from '../../dist/api/registry.js';

const RUNS = 40;
const codes = (r) => (r.warnings ?? []).map((x) => x.code);
const half = (q, p) => Number((BigInt(q) * BigInt(p) * 2n + 1000n) / 2000n);
const random = (seed) => {
  let s = seed;
  const rnd = () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  for (let i = 0; i < 5; i += 1) rnd();
  return { rnd, pick: (a) => a[Math.floor(rnd() * a.length)], int: (n) => 1 + Math.floor(rnd() * n) };
};

/** A book with an article in pieces, boxes and pallets, and a second writer: an agent on the same store. */
function world() {
  const w = book();
  const setting = (key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key('set') });
  setting('items.units', 'on');
  const itemId = w.must('create_item', { name: 'Schraube', unit: 'piece', defaultUnitPriceMinor: 100, defaultTaxCode: 'UST81', idempotencyKey: 'it' }).item.id;
  for (const [unit, num] of [['box', 12], ['pallet', 2400]]) w.must('item_unit_set', { itemId, unit, num, den: 1, idempotencyKey: unit });
  const U = { piece: {}, box: { unit: 'box', unitNum: 12, unitDen: 1 }, pallet: { unit: 'pallet', unitNum: 2400, unitDen: 1 } };
  const goods = (unit, quantityMilli, unitPriceMinor) => ({ itemId, description: 'Schraube', taxCode: 'UST81', quantityMilli, unitPriceMinor, ...U[unit] });
  const agentCtx = { ...makeContext(w.store, { workspaceId: w.workspaceId, actor: 'agent_1', clock: w.ctx.clock, ids: w.ctx.ids }), origin: undefined };
  const agent = (verb, input) => getAction(verb).run(agentCtx, { workspaceId: w.workspaceId, ...input });
  const all = (sql, ...p) => w.store.db.prepare(sql).all(...p);
  const lines = (id) => all('SELECT * FROM document_line WHERE document_id = ? ORDER BY position', id);
  const issue = (invoiceId, more = {}) => w.run('issue_invoice', { invoiceId, ...more, idempotencyKey: w.key('is') });
  const invoice = (ls) => {
    const id = w.must('create_document', { type: 'invoice', contactId: w.contactId, lines: ls, idempotencyKey: w.key('d') }).document.id;
    const r = issue(id);
    assert.ok(r.ok, JSON.stringify(r));
    return id;
  };
  const draft = (fromInvoiceId, how, run = w.run) => run('create_credit_note', { fromInvoiceId, ...how, idempotencyKey: w.key('c') });
  const book_ = (creditNoteId, run = w.run) => run('issue_credit_note', { creditNoteId, idempotencyKey: w.key('ci') });
  const fromQuote = (quoted) => {
    const quoteId = w.must('quotes_create', { contactId: w.contactId, lines: quoted, idempotencyKey: w.key('q') }).document.id;
    w.must('quotes_send', { quoteId, idempotencyKey: w.key('qs') });
    w.must('quotes_accept', { quoteId, idempotencyKey: w.key('qa') });
    return w.must('quotes_convert', { quoteId, to: 'invoice', target: 'invoice', idempotencyKey: w.key('qc') }).document.id;
  };
  const edit = (documentId, ops, run = w.run) => run('document_edit', { documentId, ops });
  return { w, itemId, goods, agent, all, lines, issue, invoice, draft, book: book_, fromQuote, edit, setting };
}

/** Every booking of an invoice and its credits, added up: zero on every account and in every VAT class once all is credited. */
function closes(o, invoiceId, what) {
  const entries = o.all("SELECT posted_entry_id AS id FROM document WHERE (id = ? OR credited_document_id = ?) AND status <> 'cancelled' AND posted_entry_id IS NOT NULL", invoiceId, invoiceId).map((r) => r.id);
  const marks = entries.map(() => '?').join(',');
  const rows = o.all(`SELECT account_id, SUM(debit_minor - credit_minor) AS m, SUM(base_debit_minor - base_credit_minor) AS b FROM journal_line WHERE entry_id IN (${marks}) GROUP BY account_id`, ...entries);
  for (const r of rows) assert.deepEqual([r.m, r.b], [0, 0], `${what}: account ${r.account_id}`);
  const vat = o.all(`SELECT tax_code, SUM(tax_amount_minor) AS t, SUM(tax_base_minor) AS b FROM journal_line WHERE entry_id IN (${marks}) AND tax_code IS NOT NULL GROUP BY tax_code`, ...entries);
  for (const r of vat) assert.deepEqual([r.t, r.b], [0, 0], `${what}: ${r.tax_code}`);
}

test('H1 random credits of every mode on one invoice, drafts of two writers waiting for each other, some rows from before the column', () => {
  const seen = { issued: 0, money: 0, goods: 0, refused: 0, closed: 0, cancelled: 0, old: 0, oldRefused: 0, gross: 0 };
  for (let n = 1; n <= RUNS; n += 1) {
    const { rnd, pick, int } = random(n * 7919 + 11);
    const o = world();
    const { db } = o.w.store;
    const withOld = n % 4 === 0;
    const quantity = () => pick([996, 997, 998, 999, 1000, 1001, 1998, 2500, 3000, 5, int(9000)]);
    const price = () => pick([1, 2, 3, 5, 120, 333, 500, 9999, int(800)]);
    const some = Array.from({ length: 1 + Math.floor(rnd() * 4) }, () => {
      const unitPriceMinor = rnd() < 0.2 ? 0 : price();
      return rnd() < 0.4 ? o.goods(pick(['piece', 'box', 'pallet']), quantity(), unitPriceMinor) : { description: 'Kartoffeln', taxCode: pick(['UST26', 'UST81', 'UST38']), quantityMilli: quantity(), unitPriceMinor };
    });
    if (some.every((l) => half(l.quantityMilli, l.unitPriceMinor) === 0)) some.push({ description: 'Arbeit', taxCode: 'UST81', quantityMilli: 998, unitPriceMinor: 120 });
    let id;
    try {
      id = o.invoice(some);
    } catch (e) {
      if (/invalid_line|zero/.test(String(e))) continue;
      throw e;
    }
    const billed = o.lines(id).map((l) => ({ q: l.quantity_milli, p: l.unit_price_minor, net: l.line_total_minor }));
    const credits = []; // { id, kind, take: [{ i, q, net }], live }
    const live = () => credits.filter((c) => c.live);
    const left = (i) => ({
      net: billed[i].net - live().flatMap((c) => c.take).filter((t) => t.i === i).reduce((s, t) => s + t.net, 0),
      q: billed[i].q - live().filter((c) => c.kind === 'goods').flatMap((c) => c.take).filter((t) => t.i === i).reduce((s, t) => s + t.q, 0),
    });
    const waiting = [];
    const make = (run) => {
      const kind = rnd() < 0.5 ? 'money' : 'goods';
      const net = billed.reduce((s, _, i) => s + Math.max(0, left(i).net), 0);
      let how;
      if (kind === 'money') {
        if (net === 0) return;
        how = { mode: 'partial', amountMinor: rnd() < 0.3 ? net : rnd() < 0.3 ? Math.min(net, pick(billed).p || 1) : int(net) };
      } else if (rnd() < 0.15) how = { mode: 'full' };
      else {
        const at = billed.map((_, i) => i).filter(() => rnd() < 0.6);
        if (at.length === 0) return;
        how = { mode: 'partial', lines: at.map((i) => ({ position: i + 1, quantityMilli: rnd() < 0.4 ? Math.max(1, left(i).q) : int(billed[i].q) })) };
      }
      const made = o.draft(id, how, run);
      if (!made.ok) return;
      const ls = o.lines(made.document.id);
      assert.deepEqual(ls.map((l) => l.price_origin), ls.map(() => (kind === 'money' ? 'typed' : 'source')), `${n}: ${JSON.stringify(how)}`);
      const c = { id: made.document.id, kind, live: false, old: false, take: ls.map((l) => ({ i: l.credited_line_position - 1, q: l.quantity_milli, net: l.line_total_minor, p: l.unit_price_minor })) };
      if (withOld && rnd() < 0.5) {
        db.prepare('UPDATE document_line SET price_origin = NULL WHERE document_id = ?').run(c.id);
        c.old = true;
        seen.old += 1;
      }
      waiting.push(c);
    };
    const act = (c, run) => {
      const tooMuch = c.take.some((t) => t.net > left(t.i).net || (c.kind === 'goods' && t.q > left(t.i).q));
      const nothing = c.take.every((t) => t.net === 0);
      const r = o.book(c.id, run);
      if (tooMuch || nothing) {
        assert.equal(r.ok, false, `${n}: more than billed went back`);
        seen.refused += 1;
      } else if (r.ok) {
        c.live = true;
        credits.push(c);
        seen.issued += 1;
        seen[c.kind] += 1;
      } else if (r.error === 'over_credit' && r.reason === undefined) {
        seen.gross += 1; // the VAT of many small credits rounded up: the gross says no although every net is left
      } else {
        assert.ok(c.old || credits.some((x) => x.old), `${n}: honest ${c.kind} refused: ${JSON.stringify(r)}`);
        seen.oldRefused += 1;
      }
    };
    for (let k = 0; k < 14; k += 1) {
      const run = rnd() < 0.5 ? o.w.run : o.agent;
      if (rnd() < 0.55) make(run);
      if (waiting.length > 0 && rnd() < 0.6) act(waiting.splice(Math.floor(rnd() * waiting.length), 1)[0], run);
      if (credits.length > 0 && rnd() < 0.1) {
        const c = pick(credits);
        if (c.live && o.w.run('transition_document', { documentId: c.id, to: 'cancelled', idempotencyKey: o.w.key('x') }).ok) {
          c.live = false;
          seen.cancelled += 1;
        }
      }
    }
    const rest = billed.reduce((s, _, i) => s + left(i).net, 0);
    if (rest > 0) {
      const last = o.draft(id, { mode: 'partial', amountMinor: rest });
      const r = o.book(last.document.id);
      assert.ok(r.ok || (withOld && r.reason === 'line_quantity_over_credit'), `${n}: the rest of ${rest}: ${JSON.stringify(r)}`);
      if (!r.ok) { o.w.store.close(); continue; }
    }
    closes(o, id, String(n));
    seen.closed += 1;
    o.w.store.close();
  }
  for (const what of ['issued', 'money', 'goods', 'refused', 'closed', 'cancelled', 'old']) assert.ok(seen[what] > 0, `${what}: ${JSON.stringify(seen)}`);
});

test('H2 nobody changes what a credit line gives back: every verb on the draft and on the issued credit, a person and an agent', () => {
  const o = world();
  const id = o.invoice([o.goods('box', 3000, 1200), { description: 'Arbeit', taxCode: 'UST26', quantityMilli: 998, unitPriceMinor: 120 }]);
  const kinds = { money: { mode: 'partial', amountMinor: 1320 }, goods: { mode: 'partial', lines: [{ position: 1, quantityMilli: 1000 }] } };
  for (const [kind, how] of Object.entries(kinds)) {
    for (const run of [o.w.run, o.agent]) {
      const c = o.draft(id, how, run).document.id;
      const [line] = o.lines(c);
      const stands = JSON.stringify(o.lines(c));
      const other = kind === 'money' ? 'source' : 'typed';
      const read = o.w.must('get_document', { documentId: c }).lines;
      const tries = {
        price: o.edit(c, [{ op: 'line_set', lineId: line.id, fields: { unitPriceMinor: 120 } }], run),
        origin: o.edit(c, [{ op: 'line_set', lineId: line.id, fields: { priceOrigin: other } }], run),
        calculated: o.edit(c, [{ op: 'line_set', lineId: line.id, fields: { price: 'calculated' } }], run),
        quantity: o.edit(c, [{ op: 'line_set', lineId: line.id, fields: { quantityMilli: 2000 } }], run),
        text: o.edit(c, [{ op: 'line_set', lineId: line.id, fields: { description: 'x' } }], run),
        remove: o.edit(c, [{ op: 'line_remove', lineId: line.id }], run),
        add: o.edit(c, [{ op: 'line_add', line: { description: 'x', unitPriceMinor: 100, taxCode: 'UST81' } }], run),
        whole: run('update_document', { documentId: c, patch: { lines: read.map((l) => ({ ...l, priceOrigin: other })) }, idempotencyKey: o.w.key('u') }),
        currency: o.edit(c, [{ op: 'set', fields: { currency: 'EUR' } }], run),
        head: o.edit(c, [{ op: 'set', fields: { title: 'Gutschrift', reference: 'r' } }], run),
        notes: run('update_document', { documentId: c, patch: { notes: 'Kulanz' }, idempotencyKey: o.w.key('u') }),
        part: o.edit(c, [{ op: 'part_add', part: { kind: 'group', label: 'Kopf' }, after: null }], run),
        move: o.edit(c, [{ op: 'line_move', lineId: line.id, after: null }], run),
        take: run('document_item_changes_apply', { documentId: c, lineIds: [line.id], version: '1', idempotencyKey: o.w.key('t') }),
      };
      const done = Object.entries(tries).filter(([, r]) => r.ok).map(([k]) => k);
      const history = o.w.run('document_history', { documentId: c });
      for (const v of history.revisions ?? []) run('document_restore', { documentId: c, revisionId: v.revisionId, idempotencyKey: o.w.key('re') });
      if (history.undoable) run('document_undo', { documentId: c, revisionId: history.undoable, idempotencyKey: o.w.key('un') });
      assert.equal(JSON.stringify(o.lines(c)), stands, `${kind}: ${done}`);
      const copy = run('duplicate_document', { documentId: c, idempotencyKey: o.w.key('dup') });
      if (copy.ok) {
        const again = o.book(copy.document.id, run);
        assert.equal(again.ok, false, 'a copy of a Gutschrift belongs to no invoice');
      }
      const r = o.book(c, run);
      assert.ok(r.ok, JSON.stringify(r));
      o.w.must('transition_document', { documentId: c, to: 'cancelled', idempotencyKey: o.w.key('x') });
      assert.equal(o.lines(c)[0].price_origin, line.price_origin);
    }
  }
});

test('H3 the paper: a credited quantity prints the unit, money that looks like it does not', () => {
  const o = world();
  const id = o.invoice([o.goods('box', 3000, 1200)]);
  const unitOf = (how) => {
    const c = o.draft(id, how).document.id;
    const sheet = o.w.run('document_sheet', { documentId: c });
    assert.ok(sheet.ok, JSON.stringify(sheet));
    return /box|Karton/i.test(JSON.stringify(sheet));
  };
  assert.deepEqual([unitOf({ mode: 'partial', amountMinor: 1200 }), unitOf({ mode: 'partial', lines: [{ position: 1, quantityMilli: 1000 }] })], [false, true]);
});

test('L1 money given back is no returned piece in the sales figures of the article', () => {
  const o = world();
  const id = o.invoice([o.goods('piece', 3000, 10000)]);
  assert.equal(o.book(o.draft(id, { mode: 'partial', amountMinor: 500 }).document.id).ok, true);
  const [f] = o.w.must('item_sales_summary', { itemId: o.itemId, period: 'all' }).items;
  assert.deepEqual([f.quantityMilli, f.byCurrency[0].netMinor], [3000, 29500]);
});

test('L2 one of three free hours credited does not offer all three for billing again', { todo: 'L2' }, () => {
  const w = w0World({ tag: 'free' });
  w.store.db.prepare("UPDATE account SET vat_code_default = 'UST81' WHERE workspace_id = ? AND number = '3400'").run(w.workspaceId);
  const must = (verb, input) => {
    const r = w.call(verb, { ...input, idempotencyKey: `${verb}-${JSON.stringify(input).length}` });
    assert.ok(r.ok, `${verb}: ${JSON.stringify(r)}`);
    return r;
  };
  must('settings_set', { key: 'billing.credit_note_time', value: 'always' });
  const hours = approvedEntry(w, 180);
  const { invoiceId } = must('billing_generate_invoice', { contactId: w.contactId, timeEntryIds: [hours] });
  const [line] = w.call('get_document', { documentId: invoiceId }).lines;
  const edited = w.call('document_edit', { documentId: invoiceId, ops: [{ op: 'line_set', lineId: line.id, fields: { unitPriceMinor: 0 } }, { op: 'line_add', line: { description: 'Material', unitPriceMinor: 5000, taxCode: 'UST81' } }] });
  assert.ok(edited.ok, JSON.stringify(edited));
  issueAndLines(w, invoiceId, 'issue');
  const credit = must('create_credit_note', { fromInvoiceId: invoiceId, mode: 'partial', lines: [{ position: 1, quantityMilli: 1000 }, { position: 2 }] });
  must('issue_credit_note', { creditNoteId: credit.document.id });
  const again = w.call('billing_generate_invoice', { contactId: w.contactId, timeEntryIds: [hours], idempotencyKey: 'again' });
  assert.equal(again.ok, false, `three hours at ${again.ok && w.call('get_document', { documentId: again.invoiceId }).document.subtotalMinor} are billed again, two of them stand on the first invoice`);
});

test('H4 warn: a reason is kept on exactly the lines it speaks of, once in the audit, blank and long ones as before; reason: refused as before', () => {
  const o = world();
  const free = { description: 'Transport', unitPriceMinor: 5000, taxCode: 'UST81' };
  const audits = (id) => o.all("SELECT * FROM audit_log WHERE entity_id = ? AND action = 'order_line_override'", id).length;
  const change = (run = o.w.run) => {
    const id = o.fromQuote([o.goods('box', 1000, 1200), free]);
    const r = o.edit(id, [{ op: 'line_set', lineId: o.lines(id)[0].id, fields: { unitPriceMinor: 900 } }], run);
    assert.ok(r.ok);
    return id;
  };
  const reasons = (id) => o.lines(id).map((l) => l.agreed_deviation_reason);
  for (const value of ['reason', 'warn']) {
    o.setting('documents.agreed_price_differs', value);
    for (const run of [o.w.run, o.agent]) {
      for (const [said, kept] of [[undefined, null], ['   ', null], [' Rabatt ', 'Rabatt']]) {
        const id = change(run);
        const key = o.w.key('k');
        const input = { invoiceId: id, ...(said === undefined ? {} : { overrideReason: said }), idempotencyKey: key };
        const r = run('issue_invoice', input);
        if (value === 'reason' && kept === null) {
          assert.deepEqual([r.error, r.overrideWith, r.deviations.length, audits(id)], ['order_line_differs', 'overrideReason', 1, 0]);
          continue;
        }
        assert.deepEqual([r.ok, reasons(id), audits(id)], [true, [kept, null], kept === null ? 0 : 1], `${value} ${said}`);
        assert.equal(codes(r).includes('agreed_price_differs'), value === 'warn');
        assert.equal(run('issue_invoice', input).ok, true);
        assert.equal(audits(id), kept === null ? 0 : 1, 'a retry writes no second row');
      }
      assert.equal(run('issue_invoice', { invoiceId: change(run), overrideReason: 'x'.repeat(501), idempotencyKey: o.w.key('k') }).field, 'overrideReason');
      const same = o.fromQuote([o.goods('box', 1000, 1200), free]);
      assert.equal(run('issue_invoice', { invoiceId: same, overrideReason: 'nichts', idempotencyKey: o.w.key('k') }).ok, true);
      assert.deepEqual([reasons(same), audits(same)], [[null, null], 0], 'nothing differs, nothing to explain');
    }
  }
});

test('H5 the release is told once, and only when the order line is off the draft', () => {
  const told = (o, r) => (r.warnings ?? []).filter((x) => x.code === 'order_released' || x.code === 'order_reduced').map((x) => x.code);
  for (const quantityMilli of [1000, 2000, 2399000]) {
    const o = world();
    const orderId = confirmedOrder(o.w, [o.goods('pallet', 1000, 240000), o.goods('pallet', 2000, 240000), { description: 'Versand', quantityMilli: 1000, unitPriceMinor: 1500, taxCode: 'UST81', ancillary: true }]);
    const { invoiceId } = o.w.must('sales_order_invoice', { salesOrderId: orderId, idempotencyKey: 'i' });
    const at = (n) => o.lines(invoiceId)[n].id;
    o.edit(invoiceId, [{ op: 'line_set', lineId: at(0), fields: { unit: 'piece', quantityMilli } }]);
    const quiet = {
      text: o.edit(invoiceId, [{ op: 'line_set', lineId: at(0), fields: { description: 'Schrauben' } }]),
      same: o.edit(invoiceId, [{ op: 'line_set', lineId: at(0), fields: { quantityMilli } }]),
      price: o.edit(invoiceId, [{ op: 'line_set', lineId: at(0), fields: { unitPriceMinor: 90 } }]),
      move: o.edit(invoiceId, [{ op: 'line_move', lineId: at(0), after: at(1) }]),
      add: o.edit(invoiceId, [{ op: 'line_add', line: { description: 'Arbeit', unitPriceMinor: 100, taxCode: 'UST81' } }]),
      whole: o.w.run('update_document', { documentId: invoiceId, patch: { lines: o.w.must('get_document', { documentId: invoiceId }).lines.map((l) => ({ id: l.id, ...(l.itemId === null ? {} : { itemId: l.itemId }), description: l.description, quantityMilli: l.quantityMilli, unitPriceMinor: l.unitPriceMinor, taxCode: l.taxCode })) }, idempotencyKey: 'whole' }),
    };
    for (const [k, r] of Object.entries(quiet)) assert.deepEqual(told(o, r), [], `${quantityMilli} ${k}`);
    const own = o.lines(invoiceId).find((l) => l.quantity_milli === quantityMilli && l.unit !== 'pallet').id;
    assert.deepEqual(told(o, o.edit(invoiceId, [{ op: 'line_remove', lineId: own }])), ['order_released'], String(quantityMilli));
    assert.deepEqual(told(o, o.edit(invoiceId, [{ op: 'line_set', lineId: at(0), fields: { description: 'Rest' } }])), []);
    o.w.store.close();
  }
});
