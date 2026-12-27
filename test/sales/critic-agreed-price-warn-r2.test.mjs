// @ts-nocheck
/**
 * Non-author critic, round 2, of `documents.agreed_price_differs` = `warn` (A10 US-A10.32): what a proposed issue tells
 * the person before the approval, whether it is still true then, that the reading writes nothing and crosses no company,
 * and what stands after the issue. A `todo` is a finding of docs/critics/agreed-price-warn-r2.md. Every figure is invented.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { fixture } from '../api/conformance-contract.mjs';

const KEY = 'documents.agreed_price_differs';

/** mulberry32: the same lives on every run. */
function random(seed) {
  let s = seed;
  return (n) => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
}

function world(setting) {
  const fx = fixture();
  const db = fx.deps.store.db;
  let n = 0;
  const key = () => `r2-${(n += 1)}`;
  const run = (verb, input = {}, workspaceId = fx.workspaceId) => getAction(verb).run({ ...fx.deps, actor: 'studio' }, { workspaceId, ...input });
  const must = (verb, input = {}, workspaceId = fx.workspaceId) => {
    const r = run(verb, input, workspaceId);
    assert.equal(r.ok, true, `${verb}: ${JSON.stringify(r).slice(0, 500)}`);
    return r;
  };
  const agent = (verb, input, workspaceId = fx.workspaceId) => handleRest(verb, { workspaceId, idempotencyKey: key(), ...input }, { ...fx.deps, actor: 'agent' }).body;
  must('vat_seed_defaults');
  must('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
  must('update_company_profile', { mwstNo: 'CHE-116.281.710 MWST' });
  db.prepare('UPDATE workspace SET vat_registered = 1 WHERE id = ?').run(fx.workspaceId);
  must('settings_set', { key: 'sales_orders.invoicing_policy', value: 'ordered', idempotencyKey: key() });
  if (setting !== undefined) must('settings_set', { key: KEY, value: setting, idempotencyKey: key() });
  const contactId = must('create_contact', { partyRole: 'customer', name: 'Probe Halde AG', idempotencyKey: key() }).contact.id;
  const line = (unitPriceMinor, more = {}) => ({ description: `Arbeit ${unitPriceMinor}`, quantityMilli: 1000, unitPriceMinor, taxCode: 'UST81', ...more });
  const fromQuote = (lines) => {
    const quoteId = must('quotes_create', { contactId, lines, idempotencyKey: key() }).document.id;
    must('quotes_send', { quoteId, idempotencyKey: key() });
    must('quotes_accept', { quoteId, idempotencyKey: key() });
    return must('quotes_convert', { quoteId, to: 'invoice', target: 'invoice', idempotencyKey: key() }).document.id;
  };
  const fromOrder = (lines) => {
    const salesOrderId = must('sales_order_create', { contactId, lines, idempotencyKey: key() }).salesOrder.id;
    must('sales_order_confirm', { salesOrderId, idempotencyKey: key() });
    return must('sales_order_invoice', { salesOrderId, idempotencyKey: key() }).invoiceId;
  };
  const read = (documentId) => must('get_document', { documentId });
  /** The agent itself sets the prices, at once and without a proposal: what the first critic found nobody was told of. */
  const reprice = (documentId, prices) => {
    const lines = read(documentId).lines;
    const ops = Object.entries(prices).map(([i, unitPriceMinor]) => ({ op: 'line_set', lineId: lines[i].id, fields: { unitPriceMinor } }));
    const r = agent('document_edit', { documentId, ops });
    assert.deepEqual([r.ok, r.drafted], [true, undefined], JSON.stringify(r).slice(0, 300));
  };
  const propose = (documentId, verb = 'issue_invoice', more = {}) => {
    const r = agent(verb, { ...(verb === 'issue_invoice' ? { invoiceId: documentId } : { documentId, to: 'issued' }), ...more });
    assert.equal(r.drafted, true, JSON.stringify(r));
    return r.actionId;
  };
  const card = (actionId, workspaceId = fx.workspaceId) => must('list_drafted_actions', { status: 'pending' }, workspaceId).actions.find((a) => a.actionId === actionId);
  const pendenz = (actionId) => must('attention_list', { queueId: 'agent_action', limit: 200 }).items.find((i) => i.entityId === actionId);
  const audit = (id) => db.prepare("SELECT action, actor FROM audit_log WHERE entity_id = ? AND action IN ('agreed_price_departed', 'order_line_override') ORDER BY rowid").all(id).map((a) => `${a.action} ${a.actor}`);
  return { fx, db, key, run, must, agent, contactId, line, fromQuote, fromOrder, read, reprice, propose, card, pendenz, audit };
}
const short = (lines) => (lines ?? []).map((d) => [d.position, d.field, d.order, d.invoice]);

test('1 random invoices: the card and the Pendenz name exactly the lines at another price, and the approved issue names the same', () => {
  const rnd = random(23);
  const w = world();
  let departing = 0;
  for (let i = 0; i < 30; i += 1) {
    const quoted = Array.from({ length: 1 + rnd(5) }, () => 1 + rnd(40000));
    const id = w.fromQuote(quoted.map((p) => w.line(p, { quantityMilli: 250 * (1 + rnd(12)) })));
    // The first line is never 0.00: an invoice of nothing but 0.00 is refused, which is right and not the subject.
    const billed = quoted.map((p, k) => (rnd(3) === 0 ? (k > 0 && rnd(3) === 0 ? 0 : 1 + rnd(40000)) : p));
    const moved = Object.fromEntries(billed.map((p, k) => [k, p]).filter(([k, p]) => p !== quoted[k]));
    if (Object.keys(moved).length > 0) w.reprice(id, moved);
    const expected = billed.flatMap((p, k) => (p === quoted[k] ? [] : [[k + 1, 'unitPriceMinor', quoted[k], p]]));
    const actionId = w.propose(id, rnd(2) === 0 ? 'issue_invoice' : 'transition_document');
    const card = w.card(actionId);
    assert.deepEqual(short(card.figures.departures), expected, `card ${i}`);
    assert.deepEqual(short(w.pendenz(actionId).figures.departures), expected, `Pendenz ${i}`);
    assert.equal(card.figures.amountMinor, w.read(id).document.subtotalMinor);
    const done = w.must('approve_drafted_action', { actionId });
    assert.deepEqual(short(done.result.warnings?.find((x) => x.code === 'agreed_price_differs')?.lines), expected, `issue ${i}`);
    assert.deepEqual(short(w.read(id).agreedPriceDiffers), expected, `invoice ${i}`);
    assert.deepEqual(w.audit(id), expected.length === 0 ? [] : ['agreed_price_departed studio'], `audit ${i}`);
    if (expected.length > 0) departing += 1;
  }
  assert.ok(departing > 8 && departing < 30, `both kinds were tried: ${departing}`);
});

test('2 the card is true at the approval: a price set back, a price moved again, a draft deleted, an invoice issued meanwhile; the list always answers', () => {
  const w = world();
  const back = w.fromQuote([w.line(10000), w.line(5000)]);
  w.reprice(back, { 0: 9000 });
  const a = w.propose(back);
  w.reprice(back, { 0: 10000 });
  assert.deepEqual([w.card(a).figures.departures, w.card(a).changedSinceProposal], [undefined, true]);
  const again = w.fromQuote([w.line(10000)]);
  const b = w.propose(again);
  assert.deepEqual([w.card(b).figures.departures, w.card(b).changedSinceProposal], [undefined, false]);
  w.reprice(again, { 0: 100 });
  assert.deepEqual([short(w.card(b).figures.departures), w.card(b).changedSinceProposal], [[[1, 'unitPriceMinor', 10000, 100]], true]);
  const gone = w.fromQuote([w.line(10000)]);
  w.reprice(gone, { 0: 9000 });
  const c = w.propose(gone);
  w.must('transition_document', { documentId: gone, to: 'cancelled', idempotencyKey: w.key() });
  assert.deepEqual([w.card(c).figures.departures, w.card(c).changedSinceProposal], [undefined, true]);
  const first = w.fromQuote([w.line(10000)]);
  w.reprice(first, { 0: 9000 });
  const d = w.propose(first);
  w.must('issue_invoice', { invoiceId: first, idempotencyKey: w.key() });
  assert.equal(short(w.card(d).figures.departures).length, 1);
  for (const [actionId, id] of [[a, back], [b, again]]) {
    assert.equal(w.run('approve_drafted_action', { actionId }).ok, false);
    assert.equal(w.read(id).document.status, 'draft', 'a price nobody read before is not issued');
  }
  assert.equal(w.run('approve_drafted_action', { actionId: d }).ok, false);
  assert.deepEqual(w.audit(first), ['agreed_price_departed studio'], 'the refused second issue adds no row');
});

test('3 a D03 order, another currency, a credit note, quantities and added free lines: nothing wrong is said', () => {
  const w = world();
  const ordered = w.fromOrder([w.line(10000), w.line(5000)]);
  w.reprice(ordered, { 0: 9000 });
  const asks = w.propose(ordered);
  assert.deepEqual(short(w.card(asks).figures.departures), [[1, 'unitPriceMinor', 10000, 9000]]);
  assert.equal(w.run('approve_drafted_action', { actionId: asks }).error, 'order_line_differs', 'an order always asks');
  const withReason = w.propose(ordered, 'issue_invoice', { overrideReason: 'Rabatt am Telefon' });
  assert.deepEqual(short(w.card(withReason).figures.departures), [[1, 'unitPriceMinor', 10000, 9000]]);
  w.must('approve_drafted_action', { actionId: withReason });
  assert.deepEqual(w.audit(ordered), ['order_line_override studio']);

  w.must('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.9471', asOf: '2026-07-16', source: 'manual', idempotencyKey: w.key() });
  const foreign = w.fromQuote([w.line(10000)]);
  w.must('document_edit', { documentId: foreign, ops: [{ op: 'set', fields: { currency: 'EUR' } }] });
  assert.deepEqual(short(w.card(w.propose(foreign)).figures.departures), [[1, 'currency', 'CHF', 'EUR']]);

  const other = w.fromQuote([w.line(10000), w.line(0)]);
  const first = w.read(other).lines[0].id;
  w.must('document_edit', { documentId: other, ops: [{ op: 'line_set', lineId: first, fields: { quantityMilli: 3000 } }] });
  assert.equal(w.card(w.propose(other)).figures.departures, undefined, 'a quantity is no price, a quoted 0.00 billed at 0.00 is agreed');

  const billed = w.fromQuote([w.line(10000)]);
  w.reprice(billed, { 0: 9000 });
  w.must('issue_invoice', { invoiceId: billed, idempotencyKey: w.key() });
  const credit = w.must('create_credit_note', { fromInvoiceId: billed, idempotencyKey: w.key() }).document.id;
  assert.equal(w.card(w.propose(credit, 'transition_document')).figures.departures, undefined);
  assert.equal('agreedPriceDiffers' in w.read(credit), false);
});

test('4 the reading is a read, and another company sees nothing of it', () => {
  const w = world();
  const id = w.fromQuote([w.line(10000)]);
  w.reprice(id, { 0: 9000 });
  const actionId = w.propose(id);
  const otherId = w.must('create_workspace', { name: 'Andere Halde GmbH', idempotencyKey: w.key() }).workspaceId;
  const foreign = w.agent('issue_invoice', { invoiceId: id }, otherId);
  const changes = () => w.db.prepare('SELECT total_changes() AS n').get().n;
  const before = changes();
  assert.equal(short(w.card(actionId).figures.departures).length, 1);
  assert.equal(short(w.pendenz(actionId).figures.departures).length, 1);
  assert.equal(short(w.read(id).agreedPriceDiffers).length, 1);
  if (foreign.drafted === true) assert.doesNotMatch(JSON.stringify(w.card(foreign.actionId, otherId)), /10000|9000|Probe Halde/);
  assert.equal(w.run('get_document', { documentId: id }, otherId).ok, false);
  assert.equal(changes(), before, 'no row written');
});

test('5 one row and no more: the same key again, a reason given, nothing to say', () => {
  for (const [setting, reason, expected] of [[undefined, undefined, ['agreed_price_departed studio']], [undefined, 'Rabatt', ['order_line_override studio']], ['reason', 'Rabatt', ['order_line_override studio']]]) {
    const w = world(setting);
    const id = w.fromQuote([w.line(10000), w.line(5000)]);
    w.reprice(id, { 0: 9000, 1: 0 });
    const input = { invoiceId: id, idempotencyKey: 'one', ...(reason === undefined ? {} : { overrideReason: reason }) };
    const first = w.must('issue_invoice', input);
    assert.deepEqual(w.must('issue_invoice', input).warnings, first.warnings);
    assert.deepEqual(w.audit(id), expected);
    assert.equal(w.read(id).agreedPriceDiffers.length, 2, 'the invoice says it, whoever gave a reason');
    const plain = w.fromQuote([w.line(10000)]);
    w.must('issue_invoice', { invoiceId: plain, idempotencyKey: w.key(), ...(reason === undefined ? {} : { overrideReason: reason }) });
    assert.deepEqual([w.audit(plain), w.read(plain).agreedPriceDiffers], [[], []]);
  }
});

test('6 random invoices of quotes and orders book the same under warn, warn with a reason and reason', () => {
  const books = [[undefined, undefined], [undefined, 'Rabatt'], ['reason', 'Rabatt']].map(([setting, reason]) => {
    const rnd = random(5);
    const w = world(setting);
    for (let i = 0; i < 15; i += 1) {
      const lines = Array.from({ length: 1 + rnd(4) }, () => w.line(1 + rnd(50000), { quantityMilli: 1000 * (1 + rnd(4)), taxCode: rnd(3) === 0 ? 'UST26' : 'UST81' }));
      const id = rnd(3) === 0 ? w.fromOrder(lines) : w.fromQuote(lines);
      w.reprice(id, Object.fromEntries(lines.map((_, k) => [k, 1 + rnd(50000)])));
      const r = w.run('issue_invoice', { invoiceId: id, idempotencyKey: w.key(), ...(reason === undefined ? {} : { overrideReason: reason }) });
      if (!r.ok) {
        assert.equal(r.error, 'order_line_differs');
        w.must('issue_invoice', { invoiceId: id, idempotencyKey: w.key(), overrideReason: 'Auftrag' });
      }
    }
    return {
      entries: w.db.prepare('SELECT date, ref, description FROM journal_entry ORDER BY rowid').all(),
      legs: w.db.prepare('SELECT a.number, l.debit_minor, l.credit_minor, l.tax_code FROM journal_line l JOIN account a ON a.id = l.account_id ORDER BY l.rowid').all(),
      documents: w.db.prepare("SELECT number, status, currency, subtotal_minor, tax_minor, total_minor FROM document WHERE type = 'invoice' ORDER BY rowid").all(),
    };
  });
  assert.equal(books[0].entries.length, 15);
  assert.deepEqual(books[1], books[0]);
  assert.deepEqual(books[2], books[0]);
});

test('7 what a line was agreed at is found without reading every document line of the book', () => {
  const w = world();
  const plan = w.db
    .prepare(
      `EXPLAIN QUERY PLAN SELECT s.* FROM document_line l
         JOIN document d ON d.workspace_id = l.workspace_id AND d.id = l.document_id
         JOIN document_line s ON s.workspace_id = l.workspace_id AND s.document_id = d.source_document_id AND s.position = l.source_line_position
        WHERE l.workspace_id = ? AND l.id = ? AND s.item_id IS l.item_id LIMIT 1`,
    )
    .all('a', 'b')
    .map((r) => r.detail);
  assert.equal(plan.some((d) => /^SCAN/.test(d)), false, plan.join(' | '));
});
