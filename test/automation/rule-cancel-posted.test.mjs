/**
 * K0 fix-rule-cancel (configuration benchmark, finding M10): a stored automation rule could cancel an ISSUED invoice
 * (or credit note) unattended. `transition_document` is not on the denylist (`automation/denylist.ts`) and a rule
 * fires as its author (`fire.ts`), so a rule like "on contact.created: transition_document { to: cancelled }" reversed
 * the posted entry at night: an outward, statutory act (the customer holds the invoice, the VAT is filed on it) that
 * no verb takes back.
 *
 * Now a cancel of a posted document (an invoice or a credit note past draft) inside a rule firing or its retry is
 * refused `posted_cancel_not_automatable`, unless the person-only setting `automation.cancel_posted` is `allow`
 * (default `refuse`, D172: the alternative stays a setting). Everything else a rule does with documents is unchanged:
 * it may still cancel a draft, cancel an issued quote, send an invoice. A person cancels as before.
 * The third value (`propose`) and the purchase side (`void_vendor_bill`, `void_vendor_credit`) are proven in
 * `rule-cancel-posted-modes.test.mjs`.
 * Synthetic data only, every name invented.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { call, defineRule, workspace } from './support.mjs';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { makeContext } from '../../dist/core/context.js';

const ok = (res, label = 'result') => {
  assert.equal(res.ok, true, `expected ${label} ok, got ${JSON.stringify(res)}`);
  return res;
};

/** A VAT-registered book with a customer and one document of `type`, issued unless `draft`. */
function world(seed, { type = 'invoice', draft = false } = {}) {
  const w = workspace(seed);
  ok(call(w.deps, 'vat_configure', { workspaceId: w.workspaceId, method: 'effektiv', timing: 'soll', registered: true, idempotencyKey: `${seed}-vat` }), 'vat');
  const contact = ok(call(w.deps, 'create_contact', { workspaceId: w.workspaceId, partyRole: 'customer', name: 'Beispiel AG', idempotencyKey: `${seed}-c` }), 'contact');
  const created = ok(
    call(w.deps, 'create_document', {
      workspaceId: w.workspaceId,
      type,
      contactId: contact.contact.id,
      lines: [{ description: 'Beratung', unitPriceMinor: 100000, taxCode: 'UST81' }],
      idempotencyKey: `${seed}-doc`,
    }),
    'create_document',
  );
  if (!draft) ok(call(w.deps, 'transition_document', { workspaceId: w.workspaceId, documentId: created.document.id, to: 'issued', idempotencyKey: `${seed}-iss` }), 'issue');
  return { ...w, documentId: created.document.id };
}

/** A rule that cancels the document the moment any contact is created, and the contact that triggers it. */
function cancelOnNextContact(w, seed) {
  const ruleId = defineRule(
    w.deps,
    w.workspaceId,
    { name: 'Nachts stornieren', event: 'contact.created', tool: 'transition_document', template: { documentId: w.documentId, to: 'cancelled' } },
    `${seed}-rule`,
  );
  ok(call(w.deps, 'create_contact', { workspaceId: w.workspaceId, partyRole: 'customer', name: 'Auslöser AG', idempotencyKey: `${seed}-trigger` }), 'trigger');
  return ruleId;
}

const statusOf = (w) => w.deps.store.db.prepare('SELECT status FROM document WHERE workspace_id = ? AND id = ?').get(w.workspaceId, w.documentId).status;
const runOf = (w, ruleId) => w.deps.store.db.prepare('SELECT status, error_code FROM automation_run WHERE workspace_id = ? AND rule_id = ?').all(w.workspaceId, ruleId);
const stornos = (w) =>
  w.deps.store.db
    .prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ? AND reverses_entry_id = (SELECT posted_entry_id FROM document WHERE workspace_id = ? AND id = ?)')
    .get(w.workspaceId, w.workspaceId, w.documentId).n;

test('a rule cannot cancel an issued invoice: the run fails posted_cancel_not_automatable, nothing is reversed', () => {
  const w = world('rc1');
  const ruleId = cancelOnNextContact(w, 'rc1');
  assert.equal(statusOf(w), 'issued', 'the invoice was cancelled by an automation');
  assert.equal(stornos(w), 0, 'no Storno entry');
  assert.deepEqual(runOf(w, ruleId).map((r) => ({ ...r })), [{ status: 'failed', error_code: 'posted_cancel_not_automatable' }]);
});

test('a rule cannot cancel an issued credit note either', () => {
  const w = world('rc2');
  const credit = ok(call(w.deps, 'create_credit_note', { workspaceId: w.workspaceId, fromInvoiceId: w.documentId, idempotencyKey: 'rc2-cn' }), 'credit');
  ok(call(w.deps, 'issue_credit_note', { workspaceId: w.workspaceId, creditNoteId: credit.document.id, idempotencyKey: 'rc2-cni' }), 'issue credit');
  const cw = { ...w, documentId: credit.document.id };
  const ruleId = cancelOnNextContact(cw, 'rc2');
  assert.equal(statusOf(cw), 'issued');
  assert.equal(runOf(cw, ruleId)[0]?.error_code, 'posted_cancel_not_automatable');
});

test('with automation.cancel_posted = allow (a person set it) the rule cancels as it did before', () => {
  const w = world('rc3');
  const ctx = makeContext(w.deps.store, { workspaceId: w.workspaceId, actor: 'studio', clock: w.deps.clock, ids: w.deps.ids });
  ok(settingsSet(ctx, { key: 'automation.cancel_posted', value: 'allow', idempotencyKey: 'rc3-set' }), 'settings_set');
  const ruleId = cancelOnNextContact(w, 'rc3');
  assert.equal(statusOf(w), 'cancelled');
  assert.equal(stornos(w), 1);
  assert.equal(runOf(w, ruleId)[0]?.status, 'ok');
});

test('unchanged: a rule may still cancel a DRAFT invoice and an issued QUOTE (neither posted anything)', () => {
  const d = world('rc4', { draft: true });
  const r1 = cancelOnNextContact(d, 'rc4');
  assert.equal(runOf(d, r1)[0]?.status, 'ok', JSON.stringify(runOf(d, r1)));
  const q = world('rc5', { type: 'quote' });
  const r2 = cancelOnNextContact(q, 'rc5');
  assert.equal(statusOf(q), 'cancelled');
  assert.equal(runOf(q, r2)[0]?.status, 'ok');
});

test('unchanged: a person cancels an issued invoice under the default', () => {
  const w = world('rc6');
  const res = call(w.deps, 'transition_document', { workspaceId: w.workspaceId, documentId: w.documentId, to: 'cancelled', idempotencyKey: 'rc6-c' });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(statusOf(w), 'cancelled');
});
