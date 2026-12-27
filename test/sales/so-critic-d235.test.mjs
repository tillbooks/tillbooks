/**
 * D235 critic FAIL (24.11.2026), the regression for each finding: B1 (a draft edit moved order links by position),
 * M1 (a charge line's VAT code was never judged), M2 (the first_invoice charge took the first invoice's goods codes
 * only), M3 (cancelling a credit note after its quantity was billed again billed it twice), m1 (the order mails
 * had no attempt record before the transport) and m2 (the charge split was not exact in Rappen).
 * Synthetic data only (Atelier Feldmann GmbH, invented amounts).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { makeContext } from '../../dist/core/context.js';
import { getAction } from '../../dist/api/registry.js';
import { book, confirmedOrder, stockItem, deliver, orderOf, invoiceLines, lineRows } from './so-w0-support.mjs';

const A = { description: 'Beratung A', quantityMilli: 1000, unitPriceMinor: 50000, taxCode: 'UST81' };
const B = { description: 'Beratung B', quantityMilli: 1000, unitPriceMinor: 50000, taxCode: 'UST81' };
const billed = (w, id) => lineRows(w, id).map((l) => [l.description, l.invoiced_qty]);
const linksOf = (w, invoiceId) =>
  w.store.db
    .prepare(
      `SELECT sl.description AS so, dl.description AS inv, l.qty FROM so_line_invoice l
         JOIN so_line sl ON sl.workspace_id = l.workspace_id AND sl.id = l.so_line_id
         JOIN document_line dl ON dl.workspace_id = l.workspace_id AND dl.id = l.invoice_line_id
        WHERE l.workspace_id = ? AND l.invoice_id = ? ORDER BY dl.position`,
    )
    .all(w.workspaceId, invoiceId)
    .map((r) => [r.so, r.inv, r.qty]);

// ---------------------------------------------------------------------------------------------- B1

test('B1: removing order line A from a draft releases A and keeps B on B; B is never billed twice', () => {
  const w = book();
  const id = confirmedOrder(w, [A, B]);
  const d1 = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('i') });
  w.must('update_document', { documentId: d1.invoiceId, patch: { lines: [B] } });
  assert.deepEqual(linksOf(w, d1.invoiceId), [['Beratung B', 'Beratung B', 1000]]);
  assert.deepEqual(billed(w, id), [['Beratung A', 0], ['Beratung B', 1000]]);
  w.must('issue_invoice', { invoiceId: d1.invoiceId, idempotencyKey: w.key('iss') });
  const d2 = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('i') });
  assert.deepEqual(invoiceLines(w, d2.invoiceId).map((l) => [l.description, l.quantity_milli]), [['Beratung A', 1000]]);
});

test('B1: reordering two lines keeps each link on its own order line', () => {
  const w = book();
  const id = confirmedOrder(w, [A, { ...B, unitPriceMinor: 30000 }]);
  const d1 = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('i') });
  w.must('update_document', { documentId: d1.invoiceId, patch: { lines: [{ ...B, unitPriceMinor: 30000 }, A] } });
  assert.deepEqual(linksOf(w, d1.invoiceId), [['Beratung B', 'Beratung B', 1000], ['Beratung A', 'Beratung A', 1000]]);
  // Same item, price and code on each: the issue needs no reason.
  w.must('issue_invoice', { invoiceId: d1.invoiceId, idempotencyKey: w.key('iss') });
  assert.equal(orderOf(w, id).salesOrder.status, 'invoiced');
});

test('B1: a line in other words never keeps a link by guess; naming soLineId keeps it', () => {
  const w = book();
  const id = confirmedOrder(w, [A, B]);
  const [soA, soB] = orderOf(w, id).lines;
  const d1 = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('i') });
  // 22.12.2026: whether «Coaching» is the order line reworded or another one is the caller's to say (`id: null`: another one).
  assert.equal(w.run('update_document', { documentId: d1.invoiceId, patch: { lines: [{ ...A, description: 'Coaching' }, B] } }).error, 'line_ids_needed');
  assert.deepEqual(billed(w, id), [['Beratung A', 1000], ['Beratung B', 1000]]);
  const told = w.must('update_document', { documentId: d1.invoiceId, patch: { lines: [{ ...A, id: null, description: 'Coaching' }, B] } });
  assert.deepEqual(told.warnings, [{ code: 'order_released', soLineIds: [soA.id], count: 1 }]);
  assert.deepEqual(linksOf(w, d1.invoiceId), [['Beratung B', 'Beratung B', 1000]]);
  assert.deepEqual(billed(w, id), [['Beratung A', 0], ['Beratung B', 1000]]);
  // A line naming its order line keeps the link whatever its text says.
  const d2 = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('i') });
  w.must('update_document', { documentId: d2.invoiceId, patch: { lines: [{ ...A, description: 'Beratung A, Juli', soLineId: soA.id }] } });
  assert.deepEqual(linksOf(w, d2.invoiceId), [['Beratung A', 'Beratung A, Juli', 1000]]);
  // A name the draft does not bill refuses, before any write.
  const bad = w.run('update_document', { documentId: d2.invoiceId, patch: { lines: [{ ...B, soLineId: soB.id }] } });
  assert.equal(bad.ok, false);
  assert.equal(bad.error, 'invalid_input');
  assert.deepEqual(linksOf(w, d2.invoiceId), [['Beratung A', 'Beratung A, Juli', 1000]]);
});

// ---------------------------------------------------------------------------------------------- M1

const FREIGHT = { description: 'Versand', quantityMilli: 1000, unitPriceMinor: 2000, ancillary: true };

test('M1: a charge line whose VAT code is not one its goods give it needs the audited reason', () => {
  for (const code of [null, 'EXPORT0', 'UST26']) {
    const w = book();
    const id = confirmedOrder(w, [{ description: 'Werkzeug', quantityMilli: 1000, unitPriceMinor: 30000, taxCode: 'UST81' }, FREIGHT]);
    const d1 = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('i') });
    const lines = invoiceLines(w, d1.invoiceId).map((l) => ({
      id: l.id,
      description: l.description,
      quantityMilli: l.quantity_milli,
      unitPriceMinor: l.unit_price_minor,
      ...(l.description === 'Versand' ? (code === null ? {} : { taxCode: code }) : { taxCode: l.tax_code }),
    }));
    const u = w.run('update_document', { documentId: d1.invoiceId, patch: { lines } });
    if (!u.ok) continue; // a code the book does not hold is refused by the line validation already
    const iss = w.run('issue_invoice', { invoiceId: d1.invoiceId, idempotencyKey: w.key('iss') });
    assert.equal(iss.ok, false, `code ${code}`);
    assert.equal(iss.error, 'order_line_differs', `code ${code}`);
    assert.equal(iss.deviations.find((d) => d.field === 'taxCode').invoice, code);
    if (code === null) {
      // D270: the D235 reason answers "this line differs from its order line", never "this turnover may miss the MWST
      // return". The order guard runs first (A10's transition, before the poster), so the reason clears it and the
      // issue-day judgement refuses next under the default `refuse`; nothing is written either time.
      const uncoded = w.run('issue_invoice', { invoiceId: d1.invoiceId, overrideReason: 'Export, Versand separat', idempotencyKey: w.key('iss') });
      assert.equal(uncoded.ok, false, JSON.stringify(uncoded));
      assert.equal(uncoded.error, 'needs_tax_code');
      assert.deepEqual(uncoded.positions, [2]);
      assert.equal(uncoded.setting, 'invoices.issue_without_tax_code');
      // Under `allow` the same call issues and says the freight's turnover is missing from the MWST return.
      w.store.db
        .prepare("INSERT OR REPLACE INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, 'invoices.issue_without_tax_code', '\"allow\"', '2026-07-16T00:00:00.000Z', 'owner')")
        .run(w.workspaceId);
      const allowed = w.must('issue_invoice', { invoiceId: d1.invoiceId, overrideReason: 'Export, Versand separat', idempotencyKey: w.key('iss') });
      // (An issue also names what its paper lacks, A11 US-A11.7: this book has no MWST number and no addresses.)
      assert.deepEqual(allowed.warnings.filter((x) => x.positions).map((x) => [x.code, x.positions]), [['uncoded_line_not_in_vat_return', [2]]]);
      continue;
    }
    w.must('issue_invoice', { invoiceId: d1.invoiceId, overrideReason: 'Export, Versand separat', idempotencyKey: w.key('iss') });
  }
});

test('D270: an uncoded charge line leaves a way out: the goods code clears both the order guard and the issue-day check', () => {
  const w = book();
  const id = confirmedOrder(w, [{ description: 'Werkzeug', quantityMilli: 1000, unitPriceMinor: 30000, taxCode: 'UST81' }, FREIGHT]);
  const d1 = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('i') });
  const lines = (code) =>
    invoiceLines(w, d1.invoiceId).map((l) => ({
      id: l.id,
      description: l.description,
      quantityMilli: l.quantity_milli,
      unitPriceMinor: l.unit_price_minor,
      ...(l.description === 'Versand' ? (code === null ? {} : { taxCode: code }) : { taxCode: l.tax_code }),
    }));
  w.must('update_document', { documentId: d1.invoiceId, patch: { lines: lines(null) } });
  assert.equal(w.run('issue_invoice', { invoiceId: d1.invoiceId, idempotencyKey: w.key('iss') }).error, 'order_line_differs');
  w.must('update_document', { documentId: d1.invoiceId, patch: { lines: lines('UST81') } });
  const issued = w.must('issue_invoice', { invoiceId: d1.invoiceId, idempotencyKey: w.key('iss') });
  assert.ok(!(issued.warnings ?? []).some((x) => x.code === 'uncoded_line_not_in_vat_return'));
});

test('M1: a charge line at its goods code issues without a reason', () => {
  const w = book();
  const id = confirmedOrder(w, [{ description: 'Werkzeug', quantityMilli: 1000, unitPriceMinor: 30000, taxCode: 'UST81' }, FREIGHT]);
  const d1 = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('i') });
  w.must('issue_invoice', { invoiceId: d1.invoiceId, idempotencyKey: w.key('iss') });
});

// ---------------------------------------------------------------------------------------------- M2

function mixedOrder(w) {
  const s = stockItem(w, 10);
  w.store.db.prepare("UPDATE item SET default_tax_code = 'UST26' WHERE id = ?").run(s.itemId);
  const id = confirmedOrder(w, [
    { itemId: s.itemId, quantityMilli: 1000, unitPriceMinor: 1000, taxCode: 'UST26' },
    { description: 'Werkzeug', quantityMilli: 1000, unitPriceMinor: 100000, taxCode: 'UST81' },
    FREIGHT,
  ]);
  deliver(w, id, s.locationId);
  return id;
}
const chargeParts = (w, invoiceId) =>
  invoiceLines(w, invoiceId)
    .filter((l) => l.description === 'Versand')
    .map((l) => [l.tax_code, l.quantity_milli])
    .sort();

test('M2: under first_invoice the whole charge splits by the ORDER goods, even on an invoice of one rate', () => {
  const w = book();
  const id = mixedOrder(w);
  const goods = orderOf(w, id).lines;
  const d1 = w.must('sales_order_invoice', { salesOrderId: id, lines: [{ soLineId: goods[0].id }], idempotencyKey: w.key('i') });
  // 10.00 at 2.6 % and 1000.00 at 8.1 %: 1000 thousandths split 10 and 990 (largest remainder).
  assert.deepEqual(chargeParts(w, d1.invoiceId), [['UST26', 10], ['UST81', 990]]);
  // The charge at a code of its order's goods is no deviation, though the invoice bills only 2.6 % goods.
  w.must('issue_invoice', { invoiceId: d1.invoiceId, idempotencyKey: w.key('iss') });
});

test('M2: sales_orders.shipping_vat_split = normal_rate bills a mixed charge whole at the normal rate', () => {
  const w = book();
  w.must('settings_set', { key: 'sales_orders.shipping_vat_split', value: 'normal_rate', idempotencyKey: w.key('set') });
  const id = mixedOrder(w);
  const goods = orderOf(w, id).lines;
  const d1 = w.must('sales_order_invoice', { salesOrderId: id, lines: [{ soLineId: goods[0].id }], idempotencyKey: w.key('i') });
  assert.deepEqual(chargeParts(w, d1.invoiceId), [['UST81', 1000]]);
  w.must('issue_invoice', { invoiceId: d1.invoiceId, idempotencyKey: w.key('iss') });
});

// ---------------------------------------------------------------------------------------------- M3

test('M3: cancelling a credit note whose quantity was billed again refuses already_rebilled; billed once only', () => {
  const w = book();
  const id = confirmedOrder(w, [{ description: 'Beratung', quantityMilli: 2000, unitPriceMinor: 10000, taxCode: 'UST81' }]);
  const d1 = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('i') });
  w.must('issue_invoice', { invoiceId: d1.invoiceId, idempotencyKey: w.key('iss') });
  const so = orderOf(w, id).lines[0];
  const cn = w.must('create_credit_note', {
    fromInvoiceId: d1.invoiceId,
    mode: 'partial',
    lines: [{ position: 1, quantityMilli: 2000, soLineId: so.id }],
    idempotencyKey: w.key('cn'),
  });
  const cnId = cn.creditNote?.id ?? cn.document?.id ?? cn.documentId;
  w.must('issue_credit_note', { creditNoteId: cnId, idempotencyKey: w.key('icn') });
  const d2 = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('i') });
  w.must('issue_invoice', { invoiceId: d2.invoiceId, idempotencyKey: w.key('iss') });
  const cc = w.run('transition_document', { documentId: cnId, to: 'cancelled', idempotencyKey: w.key('cc') });
  assert.equal(cc.ok, false);
  assert.equal(cc.error, 'already_rebilled');
  assert.equal(cc.soLineId, so.id);
  assert.deepEqual(lineRows(w, id).map((l) => [l.qty, l.invoiced_qty]), [[2000, 2000]]);
  // The way out: cancel the later invoice, then the credit cancels.
  w.must('transition_document', { documentId: d2.invoiceId, to: 'cancelled', idempotencyKey: w.key('c2') });
  w.must('transition_document', { documentId: cnId, to: 'cancelled', idempotencyKey: w.key('cc') });
  assert.deepEqual(lineRows(w, id).map((l) => [l.qty, l.invoiced_qty]), [[2000, 2000]]);
});

// ---------------------------------------------------------------------------------------------- m2

const TINY = { description: 'Verpackung', quantityMilli: 1000, unitPriceMinor: 15, ancillary: true };
const twoRates = (w, charge = TINY) =>
  confirmedOrder(w, [
    { description: 'Werkzeug', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' },
    { description: 'Fachbuch', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST26' },
    charge,
  ]);
const roundingAudit = (w) =>
  w.store.db.prepare("SELECT entity_kind, entity_id FROM audit_log WHERE workspace_id = ? AND action = 'order_charge_rounding' ORDER BY rowid").all(w.workspaceId);

test('m2: a CHF 0.15 charge split 500/500 over two rates bills 8 + 7 Rappen, issues, and audits each part', () => {
  const w = book();
  const id = twoRates(w);
  const d1 = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('i') });
  const parts = invoiceLines(w, d1.invoiceId).filter((l) => l.description === 'Verpackung');
  assert.deepEqual(parts.map((l) => [l.tax_code, l.quantity_milli, l.line_total_minor]).sort(), [['UST26', 500, 8], ['UST81', 500, 7]]);
  assert.equal(parts.reduce((n, l) => n + l.line_total_minor, 0), 15, 'the parts add up to the charge exactly');
  // The confirmation shows the same figure the invoice bills.
  assert.equal(orderOf(w, id).totals.netMinor, 20015);
  w.must('issue_invoice', { invoiceId: d1.invoiceId, idempotencyKey: w.key('iss') });
  // 500 thousandths at 15 Rappen bill 8 already; the 7 Rappen part takes 14 and is the one exempted and audited.
  const off = parts.filter((l) => l.unit_price_minor !== 15);
  assert.deepEqual(off.map((l) => [l.unit_price_minor, l.line_total_minor]), [[14, 7]]);
  const audit = roundingAudit(w);
  assert.deepEqual(audit, off.map((l) => ({ entity_kind: 'document_line', entity_id: l.id })));
});

test('m2: a three-rate charge splits into integer Rappen parts that add up to the charge exactly', () => {
  const w = book();
  const id = confirmedOrder(w, [
    { description: 'Werkzeug', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' },
    { description: 'Fachbuch', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST26' },
    { description: 'Zimmer', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST38' },
    { ...TINY, unitPriceMinor: 100 },
  ]);
  const d1 = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('i') });
  const parts = invoiceLines(w, d1.invoiceId).filter((l) => l.description === 'Verpackung');
  assert.equal(parts.length, 3);
  assert.equal(parts.reduce((n, l) => n + l.quantity_milli, 0), 1000);
  assert.equal(parts.reduce((n, l) => n + l.line_total_minor, 0), 100);
  w.must('issue_invoice', { invoiceId: d1.invoiceId, idempotencyKey: w.key('iss') });
});

test('m2: the exemption is rounding on a charge only; a goods line or a charge part priced off is still refused', () => {
  for (const edit of ['goods', 'charge']) {
    const w = book();
    const id = twoRates(w);
    const d1 = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('i') });
    const lines = invoiceLines(w, d1.invoiceId).map((l) => ({
      id: l.id,
      description: l.description,
      quantityMilli: l.quantity_milli,
      taxCode: l.tax_code,
      unitPriceMinor:
        edit === 'goods' && l.description === 'Werkzeug' ? 9000 : edit === 'charge' && l.description === 'Verpackung' ? (l.tax_code === 'UST26' ? 20 : 10) : l.unit_price_minor,
    }));
    w.must('update_document', { documentId: d1.invoiceId, patch: { lines } });
    const iss = w.run('issue_invoice', { invoiceId: d1.invoiceId, idempotencyKey: w.key('iss') });
    assert.equal(iss.ok, false, edit);
    assert.equal(iss.error, 'order_line_differs', edit);
    // D235 re-critic MAJOR 1: a goods line differs in its price; a charge part in its amount against the rule's plan.
    assert.ok(iss.deviations.some((d) => d.field === (edit === 'goods' ? 'unitPriceMinor' : 'amountMinor')), edit);
    assert.equal(roundingAudit(w).length, 0);
  }
});

// ---------------------------------------------------------------------------------------------- m1

/** A context on the same book whose relay sends, refuses with `mode = 'refuse'`, or throws with `mode = 'throw'`. */
function relayed(w, mode = 'send') {
  const sent = [];
  const ctx = makeContext(w.store, {
    workspaceId: w.workspaceId,
    actor: 'user_1',
    clock: w.ctx.clock,
    ids: w.ids,
    emailRelay: {
      send: (m) => {
        if (mode === 'throw') throw new Error('smtp connection reset');
        if (mode === 'refuse') return { ok: false, reason: 'mailbox_full' };
        sent.push(m);
        return { ok: true };
      },
    },
  });
  return { sent, run: (verb, input) => getAction(verb).run(ctx, { workspaceId: w.workspaceId, ...input }) };
}

function sendCases() {
  const order = (w) => {
    w.store.db.prepare("UPDATE contact SET email = 'einkauf@moser.example' WHERE workspace_id = ? AND id = ?").run(w.workspaceId, w.contactId);
    return { verb: 'sales_order_send', input: { salesOrderId: confirmedOrder(w, [A]), confirmed: true } };
  };
  const notice = (w) => {
    w.store.db.prepare("UPDATE contact SET email = 'lager@moser.example' WHERE workspace_id = ? AND id = ?").run(w.workspaceId, w.contactId);
    w.must('settings_set', { key: 'delivery_notes.notify_customer', value: 'on', idempotencyKey: w.key('set') });
    const s = stockItem(w, 5);
    const id = confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 1000, unitPriceMinor: 5000, taxCode: 'UST81' }]);
    const dn = deliver(w, id, s.locationId);
    const noteId = dn.deliveryNote?.id ?? dn.deliveryNoteIssuedId;
    return { verb: 'delivery_note_notify', input: { deliveryNoteId: noteId, confirmed: true } };
  };
  return [order, notice];
}

for (const setup of sendCases()) {
  test(`m1: ${setup.name === 'order' ? 'sales_order_send' : 'delivery_note_notify'} (${setup.name}): a throwing transport leaves the attempt standing; the retry is refused, nothing leaves`, () => {
    const w = book();
    const { verb, input } = setup(w);
    const key = w.key('send');
    // The verb boundary may answer the transport's throw as an error result or let it through; either way not ok.
    let first;
    try {
      first = relayed(w, 'throw').run(verb, { ...input, idempotencyKey: key });
    } catch (e) {
      first = { ok: false, thrown: String(e) };
    }
    assert.equal(first.ok, false, JSON.stringify(first));
    const retry = relayed(w);
    const r = retry.run(verb, { ...input, idempotencyKey: key });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'send_outcome_unknown');
    assert.equal(r.transmitted, null);
    assert.equal(retry.sent.length, 0, 'never silently retried');
    // Another key does not get past the doubt either: the paper is held, not only the key (27.12.2026).
    assert.equal(retry.run(verb, { ...input, idempotencyKey: w.key('send') }).error, 'send_running');
    assert.equal(retry.sent.length, 0);
    // A refusing transport sent nothing: its attempt is cleared and the same key may send once the fault clears.
    const w2 = book();
    const other = setup(w2);
    const key2 = w2.key('send');
    assert.equal(relayed(w2, 'refuse').run(verb, { ...other.input, idempotencyKey: key2 }).error, 'email_send_failed');
    const ok = relayed(w2);
    assert.equal(ok.run(verb, { ...other.input, idempotencyKey: key2 }).ok, true);
    assert.equal(ok.sent.length, 1);
  });
}
