// @ts-nocheck
/**
 * Non-author critic of `documents.agreed_price_differs` = `warn` by default (A10 US-A10.32, D287 point 6): every way an
 * invoice is issued, what is told, what stays, and that the booking is the same with and without the question.
 * A `todo` is a finding of docs/critics/agreed-price-warn.md: it states what should hold. Every figure is invented.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { callTool } from '../../dist/api/mcp.js';
import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { fixture } from '../api/conformance-contract.mjs';

const KEY = 'documents.agreed_price_differs';
const free = (description, unitPriceMinor) => ({ description, quantityMilli: 1000, unitPriceMinor, taxCode: 'UST81' });

function world(setting) {
  const fx = fixture();
  const db = fx.deps.store.db;
  let n = 0;
  const key = () => `apw-${(n += 1)}`;
  const run = (verb, input = {}, actor = 'studio', workspaceId = fx.workspaceId) => getAction(verb).run({ ...fx.deps, actor }, { workspaceId, ...input });
  const must = (verb, input = {}, actor = 'studio') => {
    const r = run(verb, input, actor);
    assert.equal(r.ok, true, `${verb}: ${JSON.stringify(r).slice(0, 500)}`);
    return r;
  };
  const agent = (verb, input) => handleRest(verb, { workspaceId: fx.workspaceId, ...input }, { ...fx.deps, actor: 'agent' }).body;
  must('vat_seed_defaults');
  must('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
  must('update_company_profile', { mwstNo: 'CHE-116.281.710 MWST' });
  db.prepare('UPDATE workspace SET vat_registered = 1 WHERE id = ?').run(fx.workspaceId);
  if (setting !== undefined) must('settings_set', { key: KEY, value: setting, idempotencyKey: key() });
  const contactId = must('create_contact', { partyRole: 'customer', name: 'Probe Halde AG', idempotencyKey: key() }).contact.id;
  /** An invoice from an accepted quote (100.00, 50.00, 30.00), then 90.00 on line 1 and 0.00 on line 3. */
  const deviating = () => {
    const quoteId = must('quotes_create', { contactId, lines: [free('Arbeit', 10000), free('Fahrt', 5000), free('Material', 3000)], idempotencyKey: key() }).document.id;
    must('quotes_send', { quoteId, idempotencyKey: key() });
    must('quotes_accept', { quoteId, idempotencyKey: key() });
    const id = must('quotes_convert', { quoteId, to: 'invoice', target: 'invoice', idempotencyKey: key() }).document.id;
    const lines = must('get_document', { documentId: id }).lines;
    must('document_edit', { documentId: id, ops: [{ op: 'line_set', lineId: lines[0].id, fields: { unitPriceMinor: 9000 } }, { op: 'line_set', lineId: lines[2].id, fields: { unitPriceMinor: 0 } }] });
    return id;
  };
  const status = (id) => db.prepare('SELECT status FROM document WHERE id = ?').get(id).status;
  const booking = (id) => ({
    entries: db.prepare('SELECT e.date, e.description, e.ref FROM journal_entry e JOIN document d ON d.posted_entry_id = e.id WHERE d.id = ?').all(id),
    lines: db.prepare('SELECT a.number, l.debit_minor, l.credit_minor, l.tax_code FROM journal_line l JOIN account a ON a.id = l.account_id JOIN document d ON d.posted_entry_id = l.entry_id WHERE d.id = ? ORDER BY l.rowid').all(id),
    doc: db.prepare('SELECT number, status, issue_date, due_date, currency, subtotal_minor, tax_minor, total_minor FROM document WHERE id = ?').get(id),
    docLines: db.prepare('SELECT position, quantity_milli, unit_price_minor, line_total_minor, tax_code FROM document_line WHERE document_id = ? ORDER BY position').all(id),
  });
  const rows = () => Object.fromEntries(['journal_entry', 'journal_line', 'document', 'document_status_history', 'audit_log'].map((t) => [t, db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n]));
  return { fx, db, key, run, must, agent, deviating, status, booking, rows, contactId };
}
const named = (r) => (r.warnings ?? []).find((w) => w.code === 'agreed_price_differs')?.lines.map((l) => [l.position, l.agreedOn, l.field, l.order, l.invoice]);
const BOTH = [[1, 'quote', 'unitPriceMinor', 10000, 9000], [3, 'quote', 'unitPriceMinor', 3000, 0]];

test('1 nothing stored: the action, the transition, REST and MCP each name both lines with the agreed and the billed price', async () => {
  const w = world();
  assert.deepEqual(named(w.must('issue_invoice', { invoiceId: w.deviating(), idempotencyKey: w.key() })), BOTH, 'issue_invoice');
  assert.deepEqual(named(w.must('transition_document', { documentId: w.deviating(), to: 'issued', idempotencyKey: w.key() })), BOTH, 'transition_document');
  const rest = handleRest('issue_invoice', { workspaceId: w.fx.workspaceId, invoiceId: w.deviating(), idempotencyKey: w.key() }, { ...w.fx.deps, actor: 'studio' });
  assert.deepEqual(named(rest.body), BOTH, 'REST');
  const mcp = await callTool({ ...w.fx.deps, actor: 'studio' }, 'issue_invoice', { workspaceId: w.fx.workspaceId, invoiceId: w.deviating(), idempotencyKey: w.key() });
  assert.deepEqual(named(mcp.structuredContent ?? JSON.parse(mcp.content[0].text)), BOTH, 'MCP');
});

test('2 reason refuses with both lines and writes nothing; a value outside the two is refused; a stored reason stays', () => {
  const w = world('reason');
  const id = w.deviating();
  const before = w.rows();
  const asked = w.run('issue_invoice', { invoiceId: id, idempotencyKey: w.key() });
  assert.deepEqual([asked.error, asked.deviations.map((d) => [d.position, d.agreedOn, d.field, d.order, d.invoice])], ['order_line_differs', BOTH]);
  assert.deepEqual([w.status(id), w.rows()], ['draft', before]);
  assert.equal(w.run('settings_set', { key: KEY, value: 'off', idempotencyKey: w.key() }).ok, false);
  assert.equal(w.run('issue_invoice', { invoiceId: id, idempotencyKey: w.key() }).error, 'order_line_differs');
});

test('3 the booking, the VAT, the totals and the lines are the same under warn, warn with a reason, and reason with one', () => {
  const issued = [[undefined, {}], [undefined, { overrideReason: 'Rabatt am Telefon' }], ['reason', { overrideReason: 'Rabatt am Telefon' }]].map(([setting, more]) => {
    const w = world(setting);
    const id = w.deviating();
    w.must('issue_invoice', { invoiceId: id, ...more, idempotencyKey: w.key() });
    const kept = w.db.prepare('SELECT agreed_deviation_reason AS r FROM document_line WHERE document_id = ? ORDER BY position').all(id).map((x) => x.r);
    assert.deepEqual(kept, more.overrideReason === undefined ? [null, null, null] : ['Rabatt am Telefon', null, 'Rabatt am Telefon']);
    return w.booking(id);
  });
  assert.equal(issued[0].lines.length > 0 && issued[0].doc.total_minor === 15134, true, JSON.stringify(issued[0]));
  assert.deepEqual(issued[1], issued[0]);
  assert.deepEqual(issued[2], issued[0]);
});

test('4 the same key again adds no row and gives the same answer; another company\'s setting changes nothing here', () => {
  const w = world();
  const other = w.run('create_workspace', { name: 'Andere Halde GmbH', idempotencyKey: w.key() });
  assert.equal(other.ok, true, JSON.stringify(other));
  const set = w.run('settings_set', { key: KEY, value: 'reason', idempotencyKey: w.key() }, 'studio', other.workspaceId);
  assert.equal(set.ok, true, JSON.stringify(set));
  const id = w.deviating();
  const input = { invoiceId: id, idempotencyKey: 'same' };
  const first = w.must('issue_invoice', input);
  const after = w.rows();
  const again = w.must('issue_invoice', input);
  assert.deepEqual([named(first), again.warnings, w.rows()], [BOTH, first.warnings, after]);
});

/** The agent proposes the issue; what it and the person read before the approval, and what the approval answers. */
function proposed(setting) {
  const w = world(setting);
  const id = w.deviating();
  const draft = w.agent('issue_invoice', { invoiceId: id, idempotencyKey: w.key() });
  assert.equal(draft.drafted, true, JSON.stringify(draft));
  const card = w.must('list_drafted_actions', { status: 'pending' }).actions.find((a) => a.actionId === draft.actionId);
  return { w, id, draft, card, approve: () => w.run('approve_drafted_action', { actionId: draft.actionId }) };
}

test('5a an approved Vorschlag: reason refuses it with the lines, warn books it and only the answer of the approval names them', () => {
  const asks = proposed('reason');
  const refused = asks.approve();
  assert.deepEqual([refused.ok, refused.error, asks.w.status(asks.id)], [false, 'order_line_differs', 'draft']);
  const tells = proposed();
  const done = tells.approve();
  assert.deepEqual([done.ok, tells.w.status(tells.id), named(done.result)], [true, 'issued', BOTH]);
});

test('5b the card says what differs before a person approves, also when the agent itself lowered the price', () => {
  const w = world();
  const id = w.deviating();
  const second = w.must('get_document', { documentId: id }).lines[1];
  const edit = w.agent('document_edit', { documentId: id, ops: [{ op: 'line_set', lineId: second.id, fields: { unitPriceMinor: 100 } }], idempotencyKey: w.key() });
  assert.deepEqual([edit.ok, edit.drafted], [true, undefined], 'premise: the agent changes the price at once, with no Vorschlag');
  const draft = w.agent('issue_invoice', { invoiceId: id, idempotencyKey: w.key() });
  const card = w.must('list_drafted_actions', { status: 'pending' }).actions.find((a) => a.actionId === draft.actionId);
  assert.equal(card.figures.amountMinor, 9100, 'premise: the card shows the lowered total');
  assert.match(JSON.stringify([card, draft]), /agreed_price_differs|"order":10000|agreedPriceMinor/);
});

/** What the history of the document tells about its prices: position, before, after. */
const priceHistory = (w, id) => w.must('document_history', { documentId: id }).revisions.flatMap((r) => r.changes.filter((c) => c.field === 'unitPriceMinor').map((c) => [c.position, c.before, c.after, r.actor]));

test('6 an issue by an automation: the price change is in the history of the document', () => {
  const w = world();
  const id = automated(w);
  assert.deepEqual(priceHistory(w, id), [[1, 10000, 9000, 'studio'], [3, 3000, 0, 'studio']]);
});

function automated(w) {
  const id = w.deviating();
  w.must('create_automation_rule', { name: 'Ausstellen', trigger: { event: 'contact.created' }, action: { tool: 'issue_invoice', inputTemplate: { invoiceId: id } }, idempotencyKey: w.key() });
  w.must('create_contact', { partyRole: 'customer', name: 'Auslöser AG', idempotencyKey: w.key() });
  assert.equal(w.status(id), 'issued', 'premise: the rule issued it');
  return id;
}

test('6b the run of the automation names the lines it departed on, as a Serie keeps them on its run', { todo: 'finding 2' }, () => {
  const w = world();
  automated(w);
  assert.match(JSON.stringify(w.must('list_automation_runs')), /agreed_price_differs/);
});

test('7 after the page is closed the price before and after stands in the history, whichever verb changed it', () => {
  const w = world();
  const id = w.deviating();
  w.must('issue_invoice', { invoiceId: id, idempotencyKey: w.key() });
  assert.deepEqual(priceHistory(w, id), [[1, 10000, 9000, 'studio'], [3, 3000, 0, 'studio']]);
  const other = w.deviating();
  const lines = w.must('get_document', { documentId: other }).lines;
  w.must('update_document', { documentId: other, patch: { lines: lines.map((l) => ({ id: l.id, description: l.description, quantityMilli: l.quantityMilli, unitPriceMinor: l.position === 2 ? 4000 : l.unitPriceMinor, taxCode: l.taxCode })) } });
  assert.deepEqual(named(w.must('issue_invoice', { invoiceId: other, idempotencyKey: w.key() }))?.map((l) => l[0]), [1, 2, 3]);
  assert.equal(priceHistory(w, other).some(([p, before, after]) => p === 2 && before === 5000 && after === 4000), true);
});

test('7b the issue itself leaves a mark that it departed from the quote', () => {
  const w = world();
  const id = w.deviating();
  w.must('issue_invoice', { invoiceId: id, idempotencyKey: w.key() });
  const audit = w.db.prepare('SELECT action FROM audit_log WHERE entity_id = ? OR entity_id IN (SELECT id FROM document_line WHERE document_id = ?)').all(id, id).map((a) => a.action);
  assert.deepEqual(audit.filter((a) => a === 'agreed_price_departed'), ['agreed_price_departed'], 'one row for the invoice');
  assert.deepEqual(w.must('get_document', { documentId: id }).agreedPriceDiffers.map((l) => [l.position, l.order, l.invoice]), [[1, 10000, 9000], [3, 3000, 0]]);
});
