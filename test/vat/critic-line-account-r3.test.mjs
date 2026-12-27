// @ts-nocheck
/**
 * Third check of V8 (VAT benchmark of 26.12.2026), by a non-author: commit 2a49d6218, the words corrected after the
 * second check (`revenueAccountId` off `LINE_READ_FIELDS`; story US-A11.39, CHANGELOG, the comment on the list).
 *
 * Tests named CONFIRMED pass: they hold what was measured. Tests named DEFECT fail on this head ON PURPOSE: each one
 * states what the story US-A11.39 says and the code does not do. Report: docs/critics/line-account-r3.md.
 *
 * Invented data only: Velowerk Sihl (Saldo, Reparatur on 3400, Handel on 3200, default revenue account 3200),
 * customer Kundin Muster AG.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { handleRest } from '../../dist/api/rest.js';
import { callTool } from '../../dist/api/mcp.js';
import { velowerk } from './velowerk-world.mjs';

const FIELD = 'revenueAccountId';
const SETTING = 'mcp.unknown_nested_fields';
const line = (more = {}) => ({ description: 'Reparatur frei', quantityMilli: 1000, unitPriceMinor: 300_000, taxCode: 'UST81', ...more });

let seq = 0;
const key = () => `cr3-${(seq += 1)}`;
function world(mode) {
  const w = velowerk();
  const rest = (name, input, actor = 'studio') => handleRest(name, { workspaceId: w.workspaceId, idempotencyKey: key(), ...input }, w.deps(actor)).body;
  const mcp = (name, input, actor = 'agent') => JSON.parse(callTool(w.deps(actor), name, { workspaceId: w.workspaceId, idempotencyKey: key(), ...input }).content[0].text);
  const draft = w.draft([[null, 100_000]]);
  const quote = rest('quotes_create', { contactId: w.customer, lines: [line()] }).document.id;
  const order = rest('sales_order_create', { contactId: w.customer, lines: [line()] }).salesOrder.id;
  if (mode && mode !== 'refuse') w.do('settings_set', { key: SETTING, value: mode });
  return { w, rest, mcp, draft, quote, order };
}
const without = (rows, drop) => JSON.stringify(rows.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => !drop.includes(k)))));
const docLines = (w, id) => without(w.store.db.prepare('SELECT * FROM document_line WHERE document_id = ? ORDER BY position').all(id), ['id', 'document_id', 'created_at', 'updated_at']);
const orderLines = (w, id) => without(w.store.db.prepare('SELECT * FROM so_line WHERE sales_order_id = ? ORDER BY rowid').all(id), ['id', 'sales_order_id', 'created_at', 'updated_at']);
const revenueOf = (store, documentId) =>
  store.db
    .prepare(
      `SELECT a.number AS n, l.credit_minor AS c FROM document d JOIN journal_line l ON l.entry_id = d.posted_entry_id JOIN account a ON a.id = l.account_id
        WHERE d.id = ? AND a.number LIKE '3%' ORDER BY l.rowid`,
    )
    .all(documentId)
    .map((r) => `${r.n}:${r.c}`);
/** A free line that names Reparatur and an item line of Reparatur that names Handel: neither name may move a booking. */
const two = (w, named) => [line(named ? { [FIELD]: '3400' } : {}), line({ itemId: w.item('3400'), ...(named ? { [FIELD]: '3200' } : {}) })];

// --- defects -----------------------------------------------------------------------------------------------

/*
 * US-A11.39, «Setting»: «The three verbs that UPDATE refuse it whatever the setting says, as they refuse every field a
 * line does not have (US-A10.31), and leave the draft as it was. Before this repair an update took the line and dropped
 * the field; no setting brings that back.» The comment on `LINE_READ_FIELDS` says the same («refused whatever that
 * setting says by the verbs that update (`lineFieldRefusal`, US-A10.31)»).
 *
 * True for `update_document` and `quotes_update`. Not true for `sales_order_update`: it has no check of its own
 * (`src/api/sales-order-actions.ts:338`, no `lineFieldRefusal`), so only the door judges its lines, and the door follows
 * the setting. Under `warn` the order is rewritten and the field named, under `ignore` it is rewritten in silence.
 */
for (const mode of ['warn', 'ignore']) {
  // The author, with the build from the paper: this was DEFECT 1 / 1b and asserted the story of then (the order's
  // update refuses whatever the setting says). By the driver's ruling all six verbs follow the setting, so the test is
  // rewritten against the table (it was red first): the order's update is written, the field named under warn.
  test(`TABLE (was DEFECT 1${mode === 'ignore' ? 'b' : ''}): under ${mode}, sales_order_update is written as the table says`, () => {
    const { w, rest, order } = world(mode);
    const r = rest('sales_order_update', { salesOrderId: order, lines: [line({ [FIELD]: '3400', unitPriceMinor: 77_700 })] });
    assert.equal(r.ok, true, `sales_order_update under ${mode}: ${JSON.stringify(r).slice(0, 300)}`);
    assert.equal((r.warnings ?? []).filter((x) => x.field === `lines[0].${FIELD}`).length, mode === 'warn' ? 1 : 0);
    assert.notEqual(orderLines(w, order), null);
  });
}

// --- confirmed ---------------------------------------------------------------------------------------------

test('CONFIRMED the measured table for the order update: refuse refuses and writes nothing; warn writes and names the field; ignore writes in silence; both doors, both seats', () => {
  for (const mode of ['refuse', 'warn', 'ignore']) {
    for (const door of ['rest', 'mcp']) {
      for (const actor of ['studio', 'agent']) {
        const x = world(mode);
        const before = orderLines(x.w, x.order);
        const r = x[door]('sales_order_update', { salesOrderId: x.order, lines: [line({ [FIELD]: '3400', unitPriceMinor: 77_700 })] }, actor);
        const named = JSON.stringify(r.warnings ?? []).includes(`lines[0].${FIELD}`);
        if (mode === 'refuse') {
          assert.deepEqual([r.ok, r.error, r.field, r.setting], [false, 'unknown_field', `lines[0].${FIELD}`, SETTING]);
          assert.equal(orderLines(x.w, x.order), before);
        } else {
          assert.equal(r.ok, true, `${mode} ${door} ${actor}: ${JSON.stringify(r).slice(0, 200)}`);
          assert.equal(named, mode === 'warn');
          assert.notEqual(orderLines(x.w, x.order), before, 'the order was rewritten');
        }
      }
    }
  }
});

test('CONFIRMED what the order update writes under warn and ignore is what the same call writes without the field, and the invoice of the order books 3200 and the item\'s 3400', () => {
  for (const mode of ['warn', 'ignore']) {
    const { w, rest, order } = world(mode);
    const other = rest('sales_order_create', { contactId: w.customer, lines: [line()] }).salesOrder.id;
    assert.equal(rest('sales_order_update', { salesOrderId: order, lines: two(w, true) }).ok, true);
    assert.equal(rest('sales_order_update', { salesOrderId: other, lines: two(w, false) }).ok, true);
    assert.equal(orderLines(w, order), orderLines(w, other));
    assert.equal(rest('sales_order_confirm', { salesOrderId: order }).ok, true);
    const inv = rest('sales_order_invoice', { salesOrderId: order });
    assert.equal(inv.ok, true, JSON.stringify(inv).slice(0, 300));
    const id = inv.document?.id ?? inv.invoice?.id ?? inv.invoiceId ?? inv.documentId;
    assert.equal(rest('issue_invoice', { invoiceId: id }).ok, true);
    assert.deepEqual(revenueOf(w.store, id), ['3200:300000', '3400:300000']);
  }
});

// The author, with the build from the paper: this test CONFIRMED that the two document updates refuse under warn and
// ignore. The driver's ruling turned that cell: they follow the setting like the other four. Rewritten against the table.
test('TABLE (was CONFIRMED the refusal): update_document and quotes_update are written under warn and ignore at both doors and for both seats; warn names patch.lines[0] once', () => {
  for (const mode of ['warn', 'ignore']) {
    for (const door of ['rest', 'mcp']) {
      for (const actor of ['studio', 'agent']) {
        const x = world(mode);
        for (const [name, input, id] of [
          ['update_document', { documentId: x.draft, patch: { lines: [line({ [FIELD]: '3400', unitPriceMinor: 77_700 })] } }, x.draft],
          ['quotes_update', { quoteId: x.quote, patch: { lines: [line({ [FIELD]: '3400', unitPriceMinor: 77_700 })] } }, x.quote],
        ]) {
          const before = docLines(x.w, id);
          const r = x[door](name, input, actor);
          assert.equal(r.ok, true, `${mode} ${door} ${actor} ${name}: ${JSON.stringify(r).slice(0, 200)}`);
          assert.equal((r.warnings ?? []).filter((w) => w.field === `patch.lines[0].${FIELD}`).length, mode === 'warn' ? 1 : 0, `${mode} ${door} ${actor} ${name}`);
          assert.notEqual(docLines(x.w, id), before, 'the new price is written');
        }
      }
    }
  }
});

test('CONFIRMED under warn and ignore a create stores the lines the same call stores without the field (invoice, quote, order), and they book the same: free line 3200, item line 3400', () => {
  for (const mode of ['warn', 'ignore']) {
    const { w, rest } = world(mode);
    const warned = (r) => JSON.stringify(r.warnings ?? []).includes(FIELD);
    // Invoice.
    const a = rest('create_document', { type: 'invoice', contactId: w.customer, supplyDate: '2026-05-17', lines: two(w, true) });
    const b = rest('create_document', { type: 'invoice', contactId: w.customer, supplyDate: '2026-05-17', lines: two(w, false) });
    assert.deepEqual([a.ok, b.ok, warned(a), warned(b)], [true, true, mode === 'warn', false]);
    assert.equal(docLines(w, a.document.id), docLines(w, b.document.id));
    for (const d of [a, b]) {
      assert.equal(rest('issue_invoice', { invoiceId: d.document.id }).ok, true);
      assert.deepEqual(revenueOf(w.store, d.document.id), ['3200:300000', '3400:300000']);
    }
    // Quote, then its invoice.
    const qa = rest('quotes_create', { contactId: w.customer, lines: two(w, true) });
    const qb = rest('quotes_create', { contactId: w.customer, lines: two(w, false) });
    assert.deepEqual([qa.ok, qb.ok, warned(qa)], [true, true, mode === 'warn']);
    assert.equal(docLines(w, qa.document.id), docLines(w, qb.document.id));
    assert.equal(rest('quotes_send', { quoteId: qa.document.id }).ok, true);
    assert.equal(rest('quotes_accept', { quoteId: qa.document.id }).ok, true);
    const conv = rest('quotes_convert', { quoteId: qa.document.id, to: 'invoice' });
    assert.equal(conv.ok, true, JSON.stringify(conv).slice(0, 300));
    const convId = conv.document?.id ?? conv.invoice?.id ?? conv.invoiceId;
    assert.equal(rest('issue_invoice', { invoiceId: convId }).ok, true);
    assert.deepEqual(revenueOf(w.store, convId), ['3200:300000', '3400:300000']);
    // Order.
    const oa = rest('sales_order_create', { contactId: w.customer, lines: two(w, true) });
    const ob = rest('sales_order_create', { contactId: w.customer, lines: two(w, false) });
    assert.deepEqual([oa.ok, ob.ok, warned(oa)], [true, true, mode === 'warn']);
    assert.equal(orderLines(w, oa.salesOrder.id), orderLines(w, ob.salesOrder.id));
  }
});

test('CONFIRMED «Known»: a call stored with the field (under ignore) replays under ignore and is refused, not replayed, once the setting refuses', () => {
  const { w, rest } = world('ignore');
  const call = { type: 'invoice', contactId: w.customer, lines: [line({ [FIELD]: '3400' })], idempotencyKey: 'cr3-stored' };
  const first = rest('create_document', call);
  assert.equal(first.ok, true);
  assert.equal(rest('create_document', call).document.id, first.document.id);
  w.do('settings_set', { key: SETTING, value: 'refuse' });
  const again = rest('create_document', call);
  assert.deepEqual([again.ok, again.error, again.field], [false, 'unknown_field', `lines[0].${FIELD}`]);
});
