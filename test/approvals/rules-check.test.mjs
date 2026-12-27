// A44 step 1 (S1): the rules read (US-A44.41, the read part), «Regeln prüfen» (US-A44.58) and «Weg zeigen»
// (US-A44.57) through their verbs. S1 has no verb that saves a rule (step 2), so stored rules are inserted here as
// test setup, to prove the read, the check and the route take them once they exist. Synthetic data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { makeContext } from '../../dist/core/context.js';
import { checkRules } from '../../dist/core/approvals/check.js';

const call = (deps, name, input) => getAction(name).run(deps, input);

function book(seed = 'rc') {
  const deps = freshDeps();
  deps.actor = 'studio';
  const a = mintWorkspace(deps, 'Regel Muster AG', `${seed}-a`).workspaceId;
  const b = mintWorkspace(deps, 'Regel Beispiel GmbH', `${seed}-b`).workspaceId;
  return { deps, a, b, db: deps.store.db };
}

let n = 0;
const set = (t, ws, key, value) => {
  const r = call(t.deps, 'settings_set', { workspaceId: ws, key, value, idempotencyKey: `rc-${key}-${(n += 1)}` });
  assert.equal(r.ok, true, JSON.stringify(r));
};

function storeRule(t, ws, id, { kind = 'purchase_order', position = 1, conditions = {}, steps = [{ step: 1, need: 'any', persons: [], roles: [], right: 'post' }], company = 'all', version = 1, active = 1, validFrom = null, validTo = null } = {}) {
  t.db
    .prepare(
      `INSERT INTO approval_rule (workspace_id, id, version, kind, company, position, conditions_json, steps_json, valid_from, valid_to, active, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'studio', '2026-12-01T08:00:00Z')`,
    )
    .run(ws, id, version, kind, company, position, JSON.stringify(conditions), JSON.stringify(steps), validFrom, validTo, active);
}

const codes = (findings) => findings.map((f) => `${f.code}:${f.kind}`).sort();
const check = (t, ws) => {
  const r = call(t.deps, 'approval_rules_check', { workspaceId: ws });
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.findings;
};

test('a fresh book: every kind on its TILL-Standard row, nothing to report', () => {
  const t = book('fresh');
  const list = call(t.deps, 'approval_rules_list', { workspaceId: t.a });
  assert.equal(list.ok, true, JSON.stringify(list));
  assert.equal(list.comparison, 'from');
  assert.ok(list.kinds.length >= 12);
  for (const k of list.kinds) {
    assert.equal(k.standardInForce, true, k.kind);
    assert.deepEqual(k.rules, []);
  }
  assert.deepEqual(check(t, t.a), []);
});

test('locked_alone: a bill threshold in a one-person book names the bill, whose drafter never approves', () => {
  const t = book('alone');
  set(t, t.a, 'bills.approval_threshold_minor', 100000);
  const f = check(t, t.a);
  assert.deepEqual(codes(f), ['locked_alone:vendor_bill']);
  assert.equal(f[0].key, 'bills.approval_threshold_minor');
  assert.equal(f[0].severity, 'warning');
  assert.deepEqual(check(t, t.b), [], 'the other workspace keeps its own settings');
});

test('approver_not_member: a named requisition approver who is no person of the workspace', () => {
  const t = book('named');
  set(t, t.a, 'requisitions.approvers', 'user_niemand');
  const f = check(t, t.a);
  assert.deepEqual(codes(f), ['approver_not_member:requisition']);
  assert.equal(f[0].person, 'user_niemand');
  set(t, t.a, 'requisitions.approvers', 'studio');
  assert.deepEqual(check(t, t.a), [], 'the local person is a member');
});

test('nobody_can_approve: a served stranger on an unprovisioned book sees nobody who could approve what waits', () => {
  const t = book('nobody');
  const ctx = makeContext(t.deps.store, { workspaceId: t.a, actor: 'studio', clock: t.deps.clock, ids: t.deps.ids, identitySource: 'served_subject' });
  const kinds = checkRules(ctx).filter((f) => f.code === 'nobody_can_approve').map((f) => f.kind);
  assert.ok(kinds.includes('requisition'), 'the requisition asks from the first Rappen by default');
  assert.ok(kinds.includes('time_sheet'), 'time.approval = required by default');
  assert.ok(!kinds.includes('vendor_bill'), 'no bill threshold, nothing waits');
});

test('stored rules take over their kind: the list, the check (no approver, overlap, unknown kind) and the route', () => {
  const t = book('stored');
  storeRule(t, t.a, 'apr_small', { position: 1, conditions: { amountTo: 500000 }, steps: [{ step: 1, need: 'any', persons: ['studio'], roles: [], right: 'post' }] });
  storeRule(t, t.a, 'apr_big', { position: 2, conditions: { amountFrom: 400000 }, steps: [{ step: 1, need: 'any', persons: [], roles: [], right: null }] });
  storeRule(t, t.a, 'apr_odd', { kind: 'teleport' });

  const list = call(t.deps, 'approval_rules_list', { workspaceId: t.a, kind: 'purchase_order' });
  assert.equal(list.ok, true, JSON.stringify(list));
  assert.equal(list.kinds.length, 1);
  assert.equal(list.kinds[0].standardInForce, false);
  assert.deepEqual(list.kinds[0].rules.map((r) => r.id), ['apr_small', 'apr_big']);

  const f = check(t, t.a);
  assert.deepEqual(codes(f), ['rule_overlap:purchase_order', 'rule_unknown_kind:teleport', 'rule_without_approver:purchase_order']);
  assert.equal(f.find((x) => x.code === 'rule_overlap').ruleId, 'apr_big', 'the later position is the one the earlier shadows');

  const p = call(t.deps, 'approval_route_preview', { workspaceId: t.a, kind: 'purchase_order', amountMinor: 450000 });
  assert.equal(p.ok, true, JSON.stringify(p));
  assert.equal(p.preview.route.source, 'rule');
  assert.equal(p.preview.route.ruleId, 'apr_small', 'first match by position');
  assert.deepEqual(p.preview.approvers[0].persons.map((x) => x.actor), ['studio']);

  assert.equal(call(t.deps, 'approval_rules_list', { workspaceId: t.b, kind: 'purchase_order' }).kinds[0].standardInForce, true, '§H-TENANT: B never sees A\'s rules');
  assert.deepEqual(check(t, t.b), []);
});

test('a new version replaces the rule in force; a withdrawn latest version hands the kind back to its TILL-Standard row', () => {
  const t = book('versions');
  storeRule(t, t.a, 'apr_v', { conditions: { amountFrom: 100 } });
  storeRule(t, t.a, 'apr_v', { version: 2, conditions: { amountFrom: 900000 } });
  const rules = call(t.deps, 'approval_rules_list', { workspaceId: t.a, kind: 'purchase_order' }).kinds[0].rules;
  assert.deepEqual(rules.map((r) => [r.id, r.version]), [['apr_v', 2]]);
  storeRule(t, t.a, 'apr_v', { version: 3, active: 0 });
  assert.equal(call(t.deps, 'approval_rules_list', { workspaceId: t.a, kind: 'purchase_order' }).kinds[0].standardInForce, true);
});

test('the verbs refuse cleanly: an unknown kind, a document preview of a kind S1 reads by typed values, a bad date, a foreign amount with no rate', () => {
  const t = book('refuse');
  assert.equal(call(t.deps, 'approval_rules_list', { workspaceId: t.a, kind: 'teleport' }).error, 'unknown_kind');
  assert.equal(call(t.deps, 'approval_route_preview', { workspaceId: t.a, kind: 'teleport' }).error, 'unknown_kind');
  const byId = call(t.deps, 'approval_route_preview', { workspaceId: t.a, kind: 'po_amendment', documentId: 'poa_1' });
  assert.equal(byId.error, 'invalid_input');
  assert.equal(call(t.deps, 'approval_route_preview', { workspaceId: t.a, kind: 'purchase_order', date: '20.12.2026' }).error, 'invalid_input');
  assert.equal(call(t.deps, 'approval_route_preview', { workspaceId: t.a, kind: 'purchase_order', documentId: 'po_none' }).error, 'not_found');
  set(t, t.a, 'bills.approval_threshold_minor', 100000);
  const eur = call(t.deps, 'approval_route_preview', { workspaceId: t.a, kind: 'vendor_bill', amountMinor: 537634, currency: 'EUR' });
  assert.equal(eur.ok, true);
  assert.equal(eur.preview.route.outcome, 'refused');
  assert.equal(eur.preview.route.reason, 'missing_fx_rate');
  const rated = call(t.deps, 'approval_route_preview', { workspaceId: t.a, kind: 'vendor_bill', amountMinor: 537634, currency: 'EUR', fxRate: '0.93' });
  assert.equal(rated.preview.route.amountBaseMinor, 500000);
  assert.equal(rated.preview.route.outcome, 'route');
});

test('the three verbs are reads: a call writes no row anywhere', () => {
  const t = book('reads');
  set(t, t.a, 'bills.approval_threshold_minor', 100000);
  const tables = t.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map((r) => r.name);
  const snapshot = () => Object.fromEntries(tables.map((name) => [name, t.db.prepare(`SELECT COUNT(*) AS n FROM "${name}"`).get().n]));
  const before = snapshot();
  call(t.deps, 'approval_rules_list', { workspaceId: t.a });
  call(t.deps, 'approval_rules_check', { workspaceId: t.a });
  call(t.deps, 'approval_route_preview', { workspaceId: t.a, kind: 'vendor_bill', amountMinor: 200000 });
  assert.deepEqual(snapshot(), before);
});
