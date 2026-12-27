// @ts-nocheck
/**
 * D343 (C00 US-C00.35): EVERY VERB THAT MAKES A SALES DOCUMENT, called through its own conformance scenario with every
 * customer of the book blocked: refused with nothing written, let through with a reason that is written down, and a
 * copy of the same call afterwards adds nothing. A verb that takes `overrideReason` for the customer and is missing
 * here fails the first test.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { ACTIONS, getAction } from '../../dist/api/registry.js';
import { CUSTOMER_REASON } from '../../dist/api/customer-standing-inputs.js';
import { SCENARIOS, fixture } from '../api/conformance-contract.mjs';

/** What each verb is given beside its scenario so that it does make a document for a customer. */
const MAKES = {
  create_document: () => ({}),
  convert_document: () => ({}),
  duplicate_document: () => ({}),
  quotes_create: () => ({}),
  quotes_revise: () => ({}),
  quotes_convert: () => ({}),
  sales_order_create: () => ({}),
  sales_order_from_quote: () => ({}),
  sales_order_duplicate: () => ({}),
  sales_order_invoice: () => ({}),
  billing_generate_invoice: () => ({}),
  billing_generate_fixed_fee: () => ({}),
  billing_generate_milestone: () => ({}),
  retainer_generate_invoice: () => ({}),
  pos_sale_post: (fx, input) => ({ onAccount: true, tenders: undefined, contactId: input.contactId ?? fx.call('create_contact', { partyRole: 'customer', name: 'Gasthof Krone Talbach', idempotencyKey: 'pos-c' }).contact.id }),
};
/** Verbs that change the customer of a document that exists: test/sales/customer-standing.test.mjs. */
const CHANGES = ['update_document', 'document_edit', 'quotes_update', 'quotes_send'];

test('every verb that takes a reason for the customer is in this sweep', () => {
  const takes = ACTIONS.filter((a) => a.inputSchema.properties?.overrideReason === CUSTOMER_REASON).map((a) => a.name);
  assert.deepEqual(takes.sort(), [...Object.keys(MAKES), ...CHANGES].sort());
});

const TABLES = ['document', 'document_line', 'sales_order', 'so_line', 'so_line_invoice', 'journal_entry', 'customer_override'];
const counts = (fx) => Object.fromEntries(TABLES.map((t) => [t, fx.deps.store.db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE workspace_id = ?`).get(fx.workspaceId).n]));

for (const [verb, extra] of Object.entries(MAKES)) {
  test(`${verb}: a blocked customer is refused, a reason goes through once`, () => {
    const fx = fixture();
    const base = SCENARIOS[verb](fx);
    const input = { ...base, ...extra(fx, base) };
    if (input.tenders === undefined) delete input.tenders;
    const person = { ...fx.deps, actor: 'studio' };
    for (const { id } of fx.deps.store.db.prepare('SELECT id FROM contact WHERE workspace_id = ? AND merged_into_id IS NULL').all(fx.workspaceId)) {
      const r = getAction('contacts_set_standing').run(person, { workspaceId: fx.workspaceId, contactId: id, blockScope: 'all', blockReason: 'Zahlt nicht', idempotencyKey: `block-${id}` });
      assert.ok(r.ok, JSON.stringify(r));
    }
    const before = counts(fx);
    const no = getAction(verb).run(person, input);
    assert.deepEqual([no.ok, no.error, no.overrideWith], [false, 'customer_blocked', 'overrideReason'], JSON.stringify(no));
    assert.deepEqual(counts(fx), before, 'nothing written');
    const act = { ...input, overrideReason: 'Bar bezahlt' };
    const yes = getAction(verb).run(person, act);
    assert.equal(yes.ok, true, JSON.stringify(yes));
    const after = counts(fx);
    assert.equal(after.customer_override, 1);
    assert.ok(after.document + after.sales_order > before.document + before.sales_order);
    getAction(verb).run(person, act);
    assert.deepEqual(counts(fx), after, 'the same call again adds nothing');
    fx.deps.store.close();
  });
}

test('the unattended retainer run names the customer that stopped it', () => {
  const fx = fixture();
  const input = SCENARIOS.retainer_run_due(fx);
  const person = { ...fx.deps, actor: 'studio' };
  for (const { id } of fx.deps.store.db.prepare('SELECT id FROM contact WHERE workspace_id = ?').all(fx.workspaceId)) {
    getAction('contacts_set_standing').run(person, { workspaceId: fx.workspaceId, contactId: id, blockScope: 'invoices', blockReason: 'Zahlt nicht', idempotencyKey: `block-${id}` });
  }
  const before = counts(fx);
  const r = getAction('retainer_run_due').run(person, input);
  assert.match(JSON.stringify(r), /customer_blocked/);
  assert.equal(counts(fx).document, before.document);
});
