/**
 * D235 critic FAIL 2 (24.11.2026), the regression for each finding and for every pre-mortem case (D03 §11, "Critic
 * FAIL 2, root cause"). MAJOR 1: a charge's parts are judged by EQUALITY with the plan (`ruleChargeParts`, the one
 * function `sales_order_invoice` drafts them with), per VAT code, in quantity and amount; never by a code set.
 * MINOR 1: a split charge names its order line once per link. MINOR 2: a mail that left but whose records did not
 * land is reconciled on the retry, never sent twice. Synthetic data only (Atelier Feldmann GmbH, invented amounts).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { makeContext } from '../../dist/core/context.js';
import { getAction } from '../../dist/api/registry.js';
import { book, confirmedOrder, stockItem, deliver, orderOf, invoiceLines, lineRows } from './so-w0-support.mjs';

const G81 = { description: 'Werkzeug', quantityMilli: 1000, unitPriceMinor: 90000, taxCode: 'UST81' };
const G26 = { description: 'Fachbuch', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST26' };
const FREIGHT = { description: 'Versand', quantityMilli: 1000, unitPriceMinor: 10000, ancillary: true };
const asInput = (l) => ({
  id: l.id,
  description: l.description,
  quantityMilli: l.quantity_milli,
  unitPriceMinor: l.unit_price_minor,
  taxCode: l.tax_code,
  ...(l.item_id ? { itemId: l.item_id } : {}),
});
const audit = (w, action) =>
  w.store.db.prepare('SELECT entity_id FROM audit_log WHERE workspace_id = ? AND action = ? ORDER BY rowid').all(w.workspaceId, action).map((r) => r.entity_id);
const charge = (w, invoiceId, name = 'Versand') =>
  invoiceLines(w, invoiceId)
    .filter((l) => l.description === name)
    .map((l) => [l.tax_code, l.quantity_milli, l.line_total_minor])
    .sort();

/** Rewrite a draft's lines through A10 with `edit(line, input)` shaping each one (null drops the line). */
function rewrite(w, invoiceId, edit) {
  const lines = invoiceLines(w, invoiceId)
    .map((l) => edit(l, asInput(l)))
    .filter((x) => x !== null);
  return w.run('update_document', { documentId: invoiceId, patch: { lines } });
}

/** The issue refuses `order_line_differs`, then issues with the audited reason, once. */
function refusedThenOverridden(w, invoiceId, label) {
  const iss = w.run('issue_invoice', { invoiceId, idempotencyKey: w.key('iss') });
  assert.equal(iss.ok, false, `${label}: ${JSON.stringify(iss)}`);
  assert.equal(iss.error, 'order_line_differs', label);
  assert.ok(iss.deviations.length > 0, label);
  w.must('issue_invoice', { invoiceId, overrideReason: 'Versand nach Absprache', idempotencyKey: w.key('iss') });
  assert.equal(audit(w, 'order_line_override').length, 1, label);
}

function mixed(w, extra = {}) {
  const id = confirmedOrder(w, [G81, G26, FREIGHT]);
  const d = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('i'), ...extra });
  return { id, invoiceId: d.invoiceId };
}

// ---------------------------------------------------------------------------------------------- MAJOR 1

test('the plan issues as drafted: 90.00 at 8.1 % and 10.00 at 2.6 %, no deviation', () => {
  const w = book();
  const { invoiceId } = mixed(w);
  assert.deepEqual(charge(w, invoiceId), [['UST26', 100, 1000], ['UST81', 900, 9000]]);
  const iss = w.must('issue_invoice', { invoiceId, idempotencyKey: w.key('iss') });
  assert.deepEqual(iss.deviations ?? [], []);
});

test('R1: swapping the two parts\' codes (90/10 -> 10/90) needs the audited reason', () => {
  const w = book();
  const { invoiceId } = mixed(w);
  const u = rewrite(w, invoiceId, (l, x) => (l.description === 'Versand' ? { ...x, taxCode: l.tax_code === 'UST81' ? 'UST26' : 'UST81' } : x));
  assert.ok(u.ok, JSON.stringify(u));
  assert.deepEqual(charge(w, invoiceId), [['UST26', 900, 9000], ['UST81', 100, 1000]]);
  refusedThenOverridden(w, invoiceId, 'R1');
});

test('R2: moving the charge quantity between the parts (900/100 -> 100/900), codes kept, needs the reason', () => {
  const w = book();
  const { invoiceId } = mixed(w);
  const u = rewrite(w, invoiceId, (l, x) => (l.description === 'Versand' ? { ...x, quantityMilli: l.tax_code === 'UST81' ? 100 : 900 } : x));
  assert.ok(u.ok, JSON.stringify(u));
  refusedThenOverridden(w, invoiceId, 'R2');
});

test('R3: each_invoice, an invoice of 8.1 % goods only, its charge part moved to 2.6 %, needs the reason', () => {
  const w = book();
  w.must('settings_set', { key: 'sales_orders.shipping_billed_on', value: 'each_invoice', idempotencyKey: w.key('set') });
  const id = confirmedOrder(w, [G81, G26, FREIGHT]);
  const goods = orderOf(w, id).lines;
  const d = w.must('sales_order_invoice', { salesOrderId: id, lines: [{ soLineId: goods[0].id }], idempotencyKey: w.key('i') });
  assert.deepEqual(charge(w, d.invoiceId), [['UST81', 900, 9000]]);
  assert.ok(rewrite(w, d.invoiceId, (l, x) => (l.description === 'Versand' ? { ...x, taxCode: 'UST26' } : x)).ok);
  refusedThenOverridden(w, d.invoiceId, 'R3');
});

test('R3 (each_invoice across two invoices): each issues as planned; the second bills the rest at its own code', () => {
  const w = book();
  w.must('settings_set', { key: 'sales_orders.shipping_billed_on', value: 'each_invoice', idempotencyKey: w.key('set') });
  const id = confirmedOrder(w, [G81, G26, FREIGHT]);
  const goods = orderOf(w, id).lines;
  const a = w.must('sales_order_invoice', { salesOrderId: id, lines: [{ soLineId: goods[0].id }], idempotencyKey: w.key('i') });
  w.must('issue_invoice', { invoiceId: a.invoiceId, idempotencyKey: w.key('iss') });
  const b = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('i') });
  assert.deepEqual(charge(w, b.invoiceId), [['UST26', 100, 1000]]);
  w.must('issue_invoice', { invoiceId: b.invoiceId, idempotencyKey: w.key('iss') });
  assert.deepEqual(lineRows(w, id).map((l) => [l.description, l.invoiced_qty]), [['Werkzeug', 1000], ['Fachbuch', 1000], ['Versand', 1000]]);
});

test('R4: one Rappen moved between the parts is a deviation; the plan\'s own rounding price is exempt and audited', () => {
  const TINY = { description: 'Verpackung', quantityMilli: 1000, unitPriceMinor: 15, ancillary: true };
  for (const delta of [0, 1, 2]) {
    const w = book();
    const id = confirmedOrder(w, [{ ...G81, unitPriceMinor: 10000 }, { ...G26, unitPriceMinor: 10000 }, TINY]);
    const d = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('i') });
    assert.ok(
      rewrite(w, d.invoiceId, (l, x) => {
        if (l.description !== 'Verpackung' || delta === 0) return x;
        const target = l.tax_code === 'UST81' ? l.line_total_minor + delta : l.line_total_minor - delta;
        return { ...x, unitPriceMinor: Math.round((target * 1000) / l.quantity_milli) };
      }).ok,
    );
    const iss = w.run('issue_invoice', { invoiceId: d.invoiceId, idempotencyKey: w.key('iss') });
    if (delta === 0) {
      assert.equal(iss.ok, true, JSON.stringify(iss));
      assert.equal(audit(w, 'order_charge_rounding').length, 1, 'the one part priced off the order price is audited');
    } else {
      assert.equal(iss.error, 'order_line_differs', `delta ${delta}`);
      assert.equal(audit(w, 'order_charge_rounding').length, 0);
    }
  }
});

// What the planned part of a charge comes to is rounded as an invoice line is, half away from zero: below zero, on a half, one
// Rappen further than the build before said. That is not always the exact rest: in the second row -1 is left and -2 is told.
for (const [ordered, price, first, rewritten, plan, own] of [[3000, 5, 1500, 13, -5, 8], [2000, 995, 500, 3981, -2, 1493]]) {
  test(`D04.3a: a charge rest below zero is told rounded away from zero: ${plan}, in the refusal and as stored`, () => {
    const w = book();
    w.must('settings_set', { key: 'sales_orders.invoicing_policy', value: 'ordered', idempotencyKey: w.key('set') });
    const id = confirmedOrder(w, [{ ...G81, quantityMilli: 2000 }, { description: 'Verpackung', quantityMilli: ordered, unitPriceMinor: price, ancillary: true }]);
    const [goods, fee] = orderOf(w, id).lines;
    const part = (quantityMilli) => w.must('sales_order_invoice', { salesOrderId: id, lines: [{ soLineId: goods.id, quantityMilli: 1000 }, { soLineId: fee.id, quantityMilli }], idempotencyKey: w.key('i') }).invoiceId;
    const a = part(first);
    const b = part(ordered - first);
    assert.ok(rewrite(w, a, (l, x) => (l.description === 'Verpackung' ? { ...x, unitPriceMinor: rewritten } : x)).ok);
    // Row 1: A holds 1.5 x 0.13 = 19.5 -> 20 of the 15 ordered, B's own part is 7.5 -> 8.
    // Row 2: A holds 0.5 x 39.81 = 1990.5 -> 1991 of the 1990 ordered, B's own part is 1492.5 -> 1493.
    const no = w.run('issue_invoice', { invoiceId: b, idempotencyKey: w.key('iss') });
    assert.equal(no.error, 'order_line_differs', JSON.stringify(no));
    const amounts = (list) => list.filter((d) => d.field === 'amountMinor').map((d) => [d.order, d.invoice]);
    assert.deepEqual(amounts(no.deviations), [[plan, own]]);
    w.must('issue_invoice', { invoiceId: b, overrideReason: 'Verpackung nach Absprache', idempotencyKey: w.key('iss') });
    const stored = w.store.db.prepare('SELECT override_deviations AS d FROM so_line_invoice WHERE workspace_id = ? AND invoice_id = ? AND override_deviations IS NOT NULL').all(w.workspaceId, b);
    assert.ok(stored.length > 0);
    for (const r of stored) assert.deepEqual(amounts(JSON.parse(r.d)), [[plan, own]]);
  });
}

test('R5: a negative charge is refused when the order is created, so no plan ever splits one', () => {
  const w = book();
  const r = w.run('sales_order_create', {
    contactId: w.contactId,
    lines: [G81, G26, { description: 'Rabatt', quantityMilli: 1000, unitPriceMinor: -15, ancillary: true }],
    idempotencyKey: w.key('soc'),
  });
  assert.equal(r.ok, false);
  assert.equal(r.field, 'unitPriceMinor');
});

test('R6: a charge line rewritten as goods while naming the charge order line needs the reason', () => {
  const w = book();
  const id = confirmedOrder(w, [{ ...G81, unitPriceMinor: 10000 }, { description: 'Verpackung', quantityMilli: 1000, unitPriceMinor: 15, ancillary: true }]);
  const soCharge = orderOf(w, id).lines.find((l) => l.description === 'Verpackung');
  const d = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('i') });
  const u = rewrite(w, d.invoiceId, (l, x) =>
    l.description === 'Verpackung' ? { ...x, soLineId: soCharge.id, description: 'Werkzeug extra', quantityMilli: 333, unitPriceMinor: 45 } : x,
  );
  assert.ok(u.ok, JSON.stringify(u));
  refusedThenOverridden(w, d.invoiceId, 'R6');
});

test('pre-mortem: a goods line naming the charge order line moves the charge link onto goods; refused', () => {
  const w = book();
  const id = confirmedOrder(w, [G81, FREIGHT]);
  const soOf = (d) => orderOf(w, id).lines.find((l) => l.description === d).id;
  const d = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('i') });
  // 22.12.2026: while the charge line stays it keeps its link (refused at the save); both lines naming the other's trade them.
  const alone = rewrite(w, d.invoiceId, (l, x) => (l.description === 'Werkzeug' ? { ...x, soLineId: soOf('Versand') } : x));
  assert.deepEqual([alone.error, alone.field], ['invalid_input', 'lines[0].soLineId']);
  const u = rewrite(w, d.invoiceId, (l, x) => ({ ...x, soLineId: soOf(l.description === 'Werkzeug' ? 'Versand' : 'Werkzeug') }));
  assert.ok(u.ok, JSON.stringify(u));
  refusedThenOverridden(w, d.invoiceId, 'goods naming the charge');
});

test('pre-mortem: deleting one part, or the whole charge, needs the reason', () => {
  for (const drop of ['UST26', 'all']) {
    const w = book();
    const { invoiceId } = mixed(w);
    assert.ok(rewrite(w, invoiceId, (l, x) => (l.description === 'Versand' && (drop === 'all' || l.tax_code === drop) ? null : x)).ok);
    refusedThenOverridden(w, invoiceId, `drop ${drop}`);
  }
});

test('pre-mortem: a goods line relabelled as a charge on the order changes the plan; the old draft is refused', () => {
  const w = book();
  const { id, invoiceId } = mixed(w);
  // An order edit of the flag (the order verbs keep it; the store stands in for any path that could change it).
  w.store.db.prepare("UPDATE so_line SET ancillary = 1 WHERE workspace_id = ? AND sales_order_id = ? AND description = 'Fachbuch'").run(w.workspaceId, id);
  refusedThenOverridden(w, invoiceId, 'relabelled');
});

test('pre-mortem: first_invoice across two invoices; the charge dropped with a reason bills whole on the next', () => {
  const w = book();
  const s = stockItem(w, 10);
  const id = confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 2000, unitPriceMinor: 5000, taxCode: 'UST81' }, FREIGHT]);
  const goods = orderOf(w, id).lines[0];
  deliver(w, id, s.locationId, [{ soLineId: goods.id, qty: 1000 }]);
  const a = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('i') });
  // The first invoice drops the charge with the audited reason: it stays open for the next one.
  assert.ok(rewrite(w, a.invoiceId, (l, x) => (l.description === 'Versand' ? null : x)).ok);
  refusedThenOverridden(w, a.invoiceId, 'first without charge');
  deliver(w, id, s.locationId);
  const b = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('i') });
  assert.deepEqual(charge(w, b.invoiceId), [['UST81', 1000, 10000]]);
  w.must('issue_invoice', { invoiceId: b.invoiceId, idempotencyKey: w.key('iss') });
});

test('pre-mortem: a charge named with its own quantity is planned by the same function and issues as planned', () => {
  const w = book();
  const id = confirmedOrder(w, [G81, G26, FREIGHT]);
  const so = orderOf(w, id).lines;
  const d = w.must('sales_order_invoice', {
    salesOrderId: id,
    lines: [{ soLineId: so[0].id }, { soLineId: so[1].id }, { soLineId: so[2].id, quantityMilli: 500 }],
    idempotencyKey: w.key('i'),
  });
  assert.deepEqual(charge(w, d.invoiceId), [['UST26', 50, 500], ['UST81', 450, 4500]]);
  // D03 §11 re-cut (critic FAIL 3): a named quantity is part of the one rule, so its plan issues with no reason.
  w.must('issue_invoice', { invoiceId: d.invoiceId, idempotencyKey: w.key('iss') });
  // Named at the rule's quantity, the same draft issues with no reason.
  const w2 = book();
  const id2 = confirmedOrder(w2, [G81, G26, FREIGHT]);
  const so2 = orderOf(w2, id2).lines;
  const d2 = w2.must('sales_order_invoice', { salesOrderId: id2, lines: so2.map((l) => ({ soLineId: l.id })), idempotencyKey: w2.key('i') });
  w2.must('issue_invoice', { invoiceId: d2.invoiceId, idempotencyKey: w2.key('iss') });
});

test('pre-mortem: normal_rate admits only the normal-rate part, never a goods code', () => {
  const w = book();
  w.must('settings_set', { key: 'sales_orders.shipping_vat_split', value: 'normal_rate', idempotencyKey: w.key('set') });
  const { invoiceId } = mixed(w);
  assert.deepEqual(charge(w, invoiceId), [['UST81', 1000, 10000]]);
  assert.ok(rewrite(w, invoiceId, (l, x) => (l.description === 'Versand' ? { ...x, taxCode: 'UST26' } : x)).ok);
  refusedThenOverridden(w, invoiceId, 'normal_rate to 2.6');
});

// ---------------------------------------------------------------------------------------------- MINOR 1

test('R7: a split charge names its order line on both parts; a third naming is refused', () => {
  const w = book();
  const { id, invoiceId } = mixed(w);
  const soCharge = orderOf(w, id).lines.find((l) => l.description === 'Versand');
  const u = rewrite(w, invoiceId, (l, x) => (l.description === 'Versand' ? { ...x, soLineId: soCharge.id } : x));
  assert.equal(u.ok, true, JSON.stringify(u));
  assert.deepEqual(charge(w, invoiceId), [['UST26', 100, 1000], ['UST81', 900, 9000]]);
  w.must('issue_invoice', { invoiceId, idempotencyKey: w.key('iss') });

  const w2 = book();
  const m = mixed(w2);
  const so2 = orderOf(w2, m.id).lines.find((l) => l.description === 'Versand');
  const lines = invoiceLines(w2, m.invoiceId).map((l) => ({ ...asInput(l), ...(l.description === 'Versand' ? { soLineId: so2.id } : {}) }));
  lines.push({ description: 'Versand', quantityMilli: 1, unitPriceMinor: 10000, taxCode: 'UST26', soLineId: so2.id });
  const bad = w2.run('update_document', { documentId: m.invoiceId, patch: { lines } });
  assert.equal(bad.ok, false);
  assert.equal(bad.error, 'invalid_input');
  assert.equal(bad.field, `lines[${lines.length - 1}].soLineId`);
});

// ---------------------------------------------------------------------------------------------- MINOR 2

/** A context whose relay sends; with `breakRecords` its `sent` dispatch row then fails (the records do not land). */
function relayed(w, { breakRecords = false } = {}) {
  const sent = [];
  const ctx = makeContext(w.store, {
    workspaceId: w.workspaceId,
    actor: 'user_1',
    clock: w.ctx.clock,
    ids: w.ids,
    emailRelay: {
      send: (m) => {
        sent.push(m);
        if (breakRecords) {
          w.store.db.exec("CREATE TEMP TRIGGER IF NOT EXISTS r2_records_fail BEFORE INSERT ON dispatches WHEN NEW.outcome = 'sent' BEGIN SELECT RAISE(ABORT, 'disk full'); END");
        }
        return { ok: true };
      },
    },
  });
  return { sent, run: (verb, input) => getAction(verb).run(ctx, { workspaceId: w.workspaceId, ...input }) };
}

const sendCases = {
  sales_order_send: (w) => {
    w.store.db.prepare("UPDATE contact SET email = 'einkauf@moser.example' WHERE workspace_id = ? AND id = ?").run(w.workspaceId, w.contactId);
    const id = confirmedOrder(w, [G81]);
    return {
      input: { salesOrderId: id, confirmed: true },
      landed: () => w.store.db.prepare('SELECT confirmation_sent_at AS at FROM sales_order WHERE workspace_id = ? AND id = ?').get(w.workspaceId, id).at,
      // The order's state moves on after the mail left: it is cancelled.
      moveOn: () => w.must('sales_order_cancel', { salesOrderId: id, idempotencyKey: w.key('cx') }),
    };
  },
  delivery_note_notify: (w) => {
    w.store.db.prepare("UPDATE contact SET email = 'lager@moser.example' WHERE workspace_id = ? AND id = ?").run(w.workspaceId, w.contactId);
    w.must('settings_set', { key: 'delivery_notes.notify_customer', value: 'on', idempotencyKey: w.key('set') });
    const s = stockItem(w, 5);
    const id = confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 1000, unitPriceMinor: 5000, taxCode: 'UST81' }]);
    const dn = deliver(w, id, s.locationId);
    return {
      input: { deliveryNoteId: dn.deliveryNote?.id ?? dn.deliveryNoteIssuedId, confirmed: true },
      // The setting is switched off after the mail left.
      moveOn: () => w.must('settings_set', { key: 'delivery_notes.notify_customer', value: 'off', idempotencyKey: w.key('set') }),
      landed: () =>
        w.store.db.prepare("SELECT COUNT(*) AS n FROM dispatches WHERE workspace_id = ? AND document_kind = 'delivery_note' AND outcome = 'sent'").get(w.workspaceId).n || null,
    };
  },
};

for (const [verb, setup] of Object.entries(sendCases)) {
  test(`MINOR 2: ${verb}: the mail left but its records failed; the retry lands them and mails nothing`, () => {
    const w = book();
    const { input, landed } = setup(w);
    const key = w.key('send');
    const first = relayed(w, { breakRecords: true });
    let r1;
    try {
      r1 = first.run(verb, { ...input, idempotencyKey: key });
    } catch (e) {
      r1 = { ok: false, thrown: String(e) };
    }
    assert.equal(r1.ok, false, JSON.stringify(r1));
    assert.equal(first.sent.length, 1, 'the transport sent once');
    assert.equal(landed(), null, 'nothing recorded yet');
    w.store.db.exec('DROP TRIGGER IF EXISTS r2_records_fail');
    const retry = relayed(w);
    const r2 = retry.run(verb, { ...input, idempotencyKey: key });
    assert.equal(r2.ok, true, JSON.stringify(r2));
    assert.equal(r2.transmitted, true);
    assert.equal(retry.sent.length, 0, 'no second mail');
    assert.notEqual(landed(), null, 'the records landed');
    // A further replay answers the completed result, still with no mail.
    const again = relayed(w);
    assert.equal(again.run(verb, { ...input, idempotencyKey: key }).ok, true);
    assert.equal(again.sent.length, 0);
  });
}

for (const [verb, setup] of Object.entries(sendCases)) {
  test(`MINOR 2 ordering: ${verb}: the records land on the retry even after the state or setting moved on`, () => {
    const w = book();
    const { input, landed, moveOn } = setup(w);
    const key = w.key('send');
    const first = relayed(w, { breakRecords: true });
    try {
      first.run(verb, { ...input, idempotencyKey: key });
    } catch {
      // The records' failure may surface as a throw or an error result; either way nothing landed.
    }
    assert.equal(first.sent.length, 1);
    assert.equal(landed(), null);
    w.store.db.exec('DROP TRIGGER IF EXISTS r2_records_fail');
    moveOn();
    const retry = relayed(w);
    const r = retry.run(verb, { ...input, idempotencyKey: key });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.transmitted, true);
    assert.equal(retry.sent.length, 0, 'no second mail');
    assert.notEqual(landed(), null, 'the record landed');
    // A fresh key is a new send and meets the guards as they stand now.
    const fresh = relayed(w);
    assert.equal(fresh.run(verb, { ...input, idempotencyKey: w.key('send') }).ok, false);
    assert.equal(fresh.sent.length, 0);
  });
}
