/**
 * D284 dec-6 and point 4, D281 `sod-amend-self` / `sod-one-key` (owner, 17.12.2026): the purchase-order approval
 * defects, asserted to BITE (each refusal writes nothing).
 *
 *  - eng-decision: a missing or misspelt decision never approves.
 *  - agent.money_release: `allowed` (today) lets the agent approve an order, `person_only` refuses it.
 *  - purchasing.approve_by_other: `off` (today) lets the creator approve, `other_person` refuses creator and submitter.
 *  - the order change above its threshold is a person's act, whatever the settings.
 *  - approvals.threshold_rule: «ab» (default) asks at the threshold itself, «über» only above it.
 *
 * All fixtures are synthetic (invented names, no real book).
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const call = (deps, name, input) => getAction(name).run(deps, input);

function must(res, what) {
  assert.equal(res.ok, true, `${what} failed: ${JSON.stringify(res)}`);
  return res;
}

/** A workspace with a domestic vendor and a product, acting as `studio` (a person). */
function seed(key) {
  const deps = freshDeps();
  deps.actor = 'studio';
  const { workspaceId } = mintWorkspace(deps, 'Freigabe Muster AG', `gov-${key}`);
  must(call(deps, 'vat_seed_defaults', { workspaceId, idempotencyKey: `${key}-vat` }), 'vat_seed_defaults');
  deps.store.db.prepare("UPDATE workspace SET vat_method = 'effektiv', vat_accounting = 'soll', vat_registered = 1 WHERE id = ?").run(workspaceId);
  const vendor = must(call(deps, 'create_contact', { workspaceId, partyRole: 'vendor', name: 'Schrauben Beispiel GmbH', idempotencyKey: `${key}-v` }), 'vendor').contact.id;
  deps.store.db.prepare("UPDATE contact SET vat_number = 'CHE-123.456.789 MWST', address_country = 'CH' WHERE workspace_id = ? AND id = ?").run(workspaceId, vendor);
  const product = must(call(deps, 'create_item', { workspaceId, name: 'Schraube M6', defaultUnitPriceMinor: 20, idempotencyKey: `${key}-p` }), 'item').item.id;
  deps.store.db.prepare("UPDATE item SET default_tax_code = 'UST81', kind = 'product' WHERE workspace_id = ? AND id = ?").run(workspaceId, product);
  return { deps, workspaceId, vendor, product };
}

/** Run `fn` as another actor, then switch back. */
function as(s, actor, fn) {
  const before = s.deps.actor;
  s.deps.actor = actor;
  try {
    return fn();
  } finally {
    s.deps.actor = before;
  }
}

const set = (s, key, value) => must(call(s.deps, 'settings_set', { workspaceId: s.workspaceId, key, value, idempotencyKey: `set-${key}-${String(value)}` }), `settings_set ${key}`);

/** A submitted order of `totalRappen` net under a threshold of `threshold`. */
function pendingOrder(s, key, { threshold = 100000, unitPriceRappen = 200000 } = {}) {
  set(s, 'purchasing.approval_threshold_rappen', threshold);
  const p = must(call(s.deps, 'po_upsert', { workspaceId: s.workspaceId, supplierContactId: s.vendor, lines: [{ itemId: s.product, qty: 1, unitPriceRappen }], idempotencyKey: `${key}-po` }), 'po');
  must(call(s.deps, 'po_submit', { workspaceId: s.workspaceId, poId: p.poId, idempotencyKey: `${key}-sub` }), 'submit');
  return p.poId;
}

const approvalOf = (s, poId) => s.deps.store.db.prepare('SELECT approval_status AS status, approved_by AS by FROM purchase_order WHERE workspace_id = ? AND id = ?').get(s.workspaceId, poId);

test('eng-decision: a missing or misspelt decision is refused and leaves the order pending; approve and reject are explicit', () => {
  const s = seed('dec');
  const poId = pendingOrder(s, 'dec');
  for (const [i, decision] of [undefined, '', 'aprove', 'APPROVE', 'yes'].entries()) {
    const r = as(s, 'anna', () => call(s.deps, 'po_approve', { workspaceId: s.workspaceId, poId, ...(decision === undefined ? {} : { decision }), idempotencyKey: `dec-${i}` }));
    assert.equal(r.ok, false, `decision ${JSON.stringify(decision)} must not approve`);
    assert.equal(r.error, 'invalid_input');
    assert.deepEqual(approvalOf(s, poId), { status: 'pending', by: null }, 'nothing written');
  }
  must(as(s, 'anna', () => call(s.deps, 'po_approve', { workspaceId: s.workspaceId, poId, decision: 'reject', idempotencyKey: 'dec-rj' })), 'reject');
  assert.equal(approvalOf(s, poId).status, 'rejected');
  const audit = s.deps.store.db.prepare("SELECT action, actor FROM audit_log WHERE workspace_id = ? AND entity_kind = 'purchase_order' AND entity_id = ?").all(s.workspaceId, poId);
  assert.deepEqual(audit.map((a) => a.action), ['reject'], 'the decision is on the audit trail');
});

test('agent.money_release: allowed (today) lets the agent approve an order; person_only refuses it and a person still approves', () => {
  const today = seed('mr1');
  const p1 = pendingOrder(today, 'mr1');
  must(as(today, 'agent', () => call(today.deps, 'po_approve', { workspaceId: today.workspaceId, poId: p1, decision: 'approve', idempotencyKey: 'mr1-a' })), 'agent approves under allowed');
  assert.equal(approvalOf(today, p1).status, 'approved');

  const closed = seed('mr2');
  set(closed, 'agent.money_release', 'person_only');
  const p2 = pendingOrder(closed, 'mr2');
  const refused = as(closed, 'agent', () => call(closed.deps, 'po_approve', { workspaceId: closed.workspaceId, poId: p2, decision: 'approve', idempotencyKey: 'mr2-a' }));
  assert.equal(refused.ok, false);
  assert.equal(refused.error, 'person_only');
  assert.equal(refused.setting, 'agent.money_release');
  assert.deepEqual(approvalOf(closed, p2), { status: 'pending', by: null }, 'nothing written');
  must(as(closed, 'anna', () => call(closed.deps, 'po_approve', { workspaceId: closed.workspaceId, poId: p2, decision: 'approve', idempotencyKey: 'mr2-p' })), 'a person approves');
});

test('agent.money_release: an agent cannot open it for itself (human-only)', () => {
  const s = seed('mr3');
  set(s, 'agent.money_release', 'person_only');
  const r = as(s, 'agent', () => call(s.deps, 'settings_set', { workspaceId: s.workspaceId, key: 'agent.money_release', value: 'allowed', idempotencyKey: 'mr3-open' }));
  assert.equal(r.ok, false);
  assert.equal(s.deps.store.db.prepare("SELECT value_json FROM workspace_setting WHERE workspace_id = ? AND key = 'agent.money_release'").get(s.workspaceId).value_json, '"person_only"');
});

test('purchasing.approve_by_other: off (today) lets the creator approve; other_person refuses creator and submitter, another person approves', () => {
  const today = seed('ab1');
  const p1 = pendingOrder(today, 'ab1');
  must(call(today.deps, 'po_approve', { workspaceId: today.workspaceId, poId: p1, decision: 'approve', idempotencyKey: 'ab1-a' }), 'creator approves under off');

  const s = seed('ab2');
  set(s, 'purchasing.approve_by_other', 'other_person');
  const p2 = pendingOrder(s, 'ab2');
  const own = call(s.deps, 'po_approve', { workspaceId: s.workspaceId, poId: p2, decision: 'approve', idempotencyKey: 'ab2-own' });
  assert.equal(own.error, 'approval_by_submitter');
  assert.deepEqual(approvalOf(s, p2), { status: 'pending', by: null }, 'nothing written');
  must(as(s, 'anna', () => call(s.deps, 'po_approve', { workspaceId: s.workspaceId, poId: p2, decision: 'approve', idempotencyKey: 'ab2-other' })), 'another person approves');

  // Created by one person, submitted by another: the submitter is refused too.
  const p3 = must(call(s.deps, 'po_upsert', { workspaceId: s.workspaceId, supplierContactId: s.vendor, lines: [{ itemId: s.product, qty: 1, unitPriceRappen: 200000 }], idempotencyKey: 'ab3-po' }), 'po').poId;
  must(as(s, 'beat', () => call(s.deps, 'po_submit', { workspaceId: s.workspaceId, poId: p3, idempotencyKey: 'ab3-sub' })), 'submit');
  assert.equal(as(s, 'beat', () => call(s.deps, 'po_approve', { workspaceId: s.workspaceId, poId: p3, decision: 'approve', idempotencyKey: 'ab3-b' })).error, 'approval_by_submitter');
});

test('approvals.threshold_rule: from (default) asks for an approval AT the threshold; above only over it', () => {
  const s = seed('thr');
  set(s, 'purchasing.approval_threshold_rappen', 200000);
  const at = must(call(s.deps, 'po_upsert', { workspaceId: s.workspaceId, supplierContactId: s.vendor, lines: [{ itemId: s.product, qty: 1, unitPriceRappen: 200000 }], idempotencyKey: 'thr-po' }), 'po');
  assert.equal(call(s.deps, 'po_send', { workspaceId: s.workspaceId, poId: at.poId, idempotencyKey: 'thr-s0' }).error, 'approval_required', '«ab»: the amount itself counts');
  set(s, 'approvals.threshold_rule', 'above');
  must(call(s.deps, 'po_send', { workspaceId: s.workspaceId, poId: at.poId, idempotencyKey: 'thr-s1' }), '«über»: the amount itself does not');
});

/** A sent order with an amendment above its threshold, submitted by `studio`. */
function pendingAmendment(s, key) {
  set(s, 'purchasing.amendment_approval_rappen', 1000);
  const p = must(call(s.deps, 'po_upsert', { workspaceId: s.workspaceId, supplierContactId: s.vendor, lines: [{ itemId: s.product, qty: 10, unitPriceRappen: 200 }], idempotencyKey: `${key}-po` }), 'po');
  must(call(s.deps, 'po_send', { workspaceId: s.workspaceId, poId: p.poId, idempotencyKey: `${key}-send` }), 'send');
  const a = must(call(s.deps, 'po_amendment_start', { workspaceId: s.workspaceId, poId: p.poId, idempotencyKey: `${key}-st` }), 'start');
  must(call(s.deps, 'po_amendment_update_lines', { workspaceId: s.workspaceId, amendmentId: a.amendment.id, changes: [{ op: 'change', poLineId: p.lines[0].id, qty: 20 }], idempotencyKey: `${key}-u` }), 'update');
  must(call(s.deps, 'po_amendment_submit', { workspaceId: s.workspaceId, amendmentId: a.amendment.id, idempotencyKey: `${key}-sub` }), 'submit');
  return a.amendment.id;
}

const versionsOf = (s) => s.deps.store.db.prepare('SELECT COUNT(*) AS n FROM po_version WHERE workspace_id = ?').get(s.workspaceId).n;

test('dec-6: an order change above its threshold is never applied by the agent, whatever agent.money_release says', () => {
  const s = seed('amd1');
  const amendmentId = pendingAmendment(s, 'amd1');
  const before = versionsOf(s);
  const r = as(s, 'agent', () => call(s.deps, 'po_amendment_apply', { workspaceId: s.workspaceId, amendmentId, idempotencyKey: 'amd1-ag' }));
  assert.equal(r.error, 'person_only');
  assert.equal(versionsOf(s), before, 'zero versions minted');
  must(call(s.deps, 'po_amendment_apply', { workspaceId: s.workspaceId, amendmentId, idempotencyKey: 'amd1-p' }), 'a person applies');
});

test('sod-amend-self: under purchasing.approve_by_other = other_person the person who entered the change cannot approve it', () => {
  const s = seed('amd2');
  set(s, 'purchasing.approve_by_other', 'other_person');
  const amendmentId = pendingAmendment(s, 'amd2');
  const before = versionsOf(s);
  assert.equal(call(s.deps, 'po_amendment_apply', { workspaceId: s.workspaceId, amendmentId, idempotencyKey: 'amd2-own' }).error, 'approval_by_submitter');
  assert.equal(versionsOf(s), before, 'zero versions minted');
  must(as(s, 'anna', () => call(s.deps, 'po_amendment_apply', { workspaceId: s.workspaceId, amendmentId, idempotencyKey: 'amd2-other' })), 'another person applies');
});

// --- critic on the governance fix --------------------------------------------------------------------------------

test('agent.money_release: a retry of an approval taken under allowed answers from its record after the switch to person_only', () => {
  const s = seed('mr4');
  const po = pendingOrder(s, 'mr4');
  const first = must(as(s, 'agent', () => call(s.deps, 'po_approve', { workspaceId: s.workspaceId, poId: po, decision: 'approve', idempotencyKey: 'mr4-a' })), 'agent approves under allowed');
  set(s, 'agent.money_release', 'person_only');
  const retry = as(s, 'agent', () => call(s.deps, 'po_approve', { workspaceId: s.workspaceId, poId: po, decision: 'approve', idempotencyKey: 'mr4-a' }));
  assert.equal(retry.ok, true, JSON.stringify(retry));
  assert.equal(retry.approvedPoId, first.approvedPoId);
});

test('agent.money_release = person_only closes approving, not sending back: the agent may still reject an order', () => {
  const s = seed('mr5');
  set(s, 'agent.money_release', 'person_only');
  const po = pendingOrder(s, 'mr5');
  must(as(s, 'agent', () => call(s.deps, 'po_approve', { workspaceId: s.workspaceId, poId: po, decision: 'reject', idempotencyKey: 'mr5-r' })), 'agent rejects');
  assert.equal(approvalOf(s, po).status, 'rejected');
});

test('purchasing.approve_by_other = other_person: an order pending since before the upgrade (nobody recorded) is not approved blind', () => {
  const s = seed('legacy');
  set(s, 'purchasing.approve_by_other', 'other_person');
  const po = pendingOrder(s, 'legacy');
  s.deps.store.db.prepare('UPDATE purchase_order SET created_by = NULL, submitted_by = NULL WHERE workspace_id = ? AND id = ?').run(s.workspaceId, po);
  const refused = as(s, 'anna', () => call(s.deps, 'po_approve', { workspaceId: s.workspaceId, poId: po, decision: 'approve', idempotencyKey: 'legacy-a' }));
  assert.equal(refused.error, 'approval_submitter_unknown', JSON.stringify(refused));
  assert.deepEqual(approvalOf(s, po), { status: 'pending', by: null }, 'nothing written');
  must(as(s, 'anna', () => call(s.deps, 'po_approve', { workspaceId: s.workspaceId, poId: po, decision: 'reject', idempotencyKey: 'legacy-r' })), 'it can be sent back');
});
