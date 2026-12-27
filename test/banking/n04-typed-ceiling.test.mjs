// @ts-nocheck
/**
 * N04, a typed ceiling (24.12.2026): `grant_rule_autobook {ceilingMinor}`. It moves the limit and nothing else; the grant keeps the
 * ceiling it replaces; `rules.autobook_typed_ceiling` can hold a person within what the rule earned. Every name and amount is invented.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { grantRuleAutobook } from '../../dist/core/banking/autobook.js';
import { must } from './bank-inbox-support.mjs';
import { at, autopilot, bookAsProposed, debits, decisionOf, ruleWorld } from './n04-autobook-support.mjs';

const world = (amounts = [1100, 1200, 1300]) => {
  const t = ruleWorld();
  for (const id of debits(t, amounts)) bookAsProposed(t, id);
  return t;
};
const grants = (t) => t.store.db.prepare('SELECT amount_ceiling_minor AS ceiling, computed_ceiling_minor AS computed, ceiling_currency AS currency FROM rule_autobook_grant WHERE workspace_id = ?').all(t.workspaceId);
const grant = (t, input = {}, ctx = t.ctx) => grantRuleAutobook(ctx, { standardId: t.ruleId, idempotencyKey: 'g-1', ...input });
const only = (t) => must(getAction('settings_set').run(t.deps, { workspaceId: t.workspaceId, key: 'rules.autobook_typed_ceiling', value: 'up_to_earned', idempotencyKey: 'only' }));

test('without the field nothing changes: the earned ceiling, and no word of another one', () => {
  const t = world();
  const g = must(grant(t)).grant;
  assert.equal('computedCeilingMinor' in g, false);
  assert.deepEqual(grants(t), [{ ceiling: 1950, computed: null, currency: 'CHF' }]);
});

test('a typed ceiling stands on the grant with the one it replaces, and is written down once', () => {
  const t = world();
  const g = must(getAction('grant_rule_autobook').run({ ...t.deps, actor: 'studio' }, { workspaceId: t.workspaceId, standardId: t.ruleId, idempotencyKey: 'g-1', ceilingMinor: 5000 })).grant;
  assert.deepEqual([g.ceilingMinor, g.computedCeilingMinor, g.currency], [5000, 1950, 'CHF']);
  assert.deepEqual(grants(t), [{ ceiling: 5000, computed: 1950, currency: 'CHF' }]);
  assert.throws(() => t.store.db.prepare('UPDATE rule_autobook_grant SET computed_ceiling_minor = 9 WHERE workspace_id = ?').run(t.workspaceId), /never rewritten/);
  assert.equal(t.store.db.prepare("SELECT COUNT(*) FROM audit_log WHERE workspace_id = ? AND entity_kind = 'rule_autobook_grant' AND action = 'create'").pluck().get(t.workspaceId), 1);
  must(grant(t, { ceilingMinor: 5000 }), 'the same call again');
  assert.equal(grants(t).length, 1);
});

test('the scheduler books up to the typed ceiling, above the earned one, and no further', () => {
  const t = world();
  must(grant(t, { ceilingMinor: 5000 }));
  at(t, '2026-07-20T08:00:00.000Z');
  const [within, above] = debits(t, [4900, 5100]);
  autopilot(t).tick();
  assert.deepEqual([decisionOf(t, within)?.state, decisionOf(t, above)?.state], ['booked', undefined]);
});

test('it is no way around earning it, nor around the shape of an amount', () => {
  const t = ruleWorld();
  assert.equal(grant(t, { ceilingMinor: 100 }).error, 'autobook_not_earned');
  for (const ceilingMinor of [0, -1, 1.5, '100', null, Number.MAX_SAFE_INTEGER + 1]) assert.deepEqual([grant(t, { ceilingMinor }).error, grant(t, { ceilingMinor }).field], ['invalid_input', 'ceilingMinor'], String(ceilingMinor));
  assert.equal(grants(t).length, 0);
});

test('up_to_earned refuses more by name, with both figures, and takes less', () => {
  const t = world();
  only(t);
  const r = grant(t, { ceilingMinor: 1951 });
  assert.deepEqual([r.error, r.ceilingMinor, r.earnedMinor, r.currency, r.setting], ['autobook_ceiling_above_earned', 1951, 1950, 'CHF', 'rules.autobook_typed_ceiling']);
  assert.equal(must(grant(t, { ceilingMinor: 1000 })).grant.ceilingMinor, 1000);
});

test('a rule that books already is not given another limit on the quiet', () => {
  const t = world();
  must(grant(t));
  const r = grant(t, { ceilingMinor: 9000, idempotencyKey: 'g-2' });
  assert.deepEqual([r.error, r.ceilingMinor], ['autobook_already_granted', 1950]);
  assert.equal(must(grant(t, { ceilingMinor: 1950, idempotencyKey: 'g-3' })).alreadyGranted, true);
  assert.deepEqual(grants(t), [{ ceiling: 1950, computed: null, currency: 'CHF' }]);
});

test('a person types it: no agent, no released Vorschlag, no rule, no plugin, no scheduler', () => {
  const t = world();
  for (const kind of ['release', 'plugin', 'rule', 'scheduled']) {
    const r = grant(t, { ceilingMinor: 9000 }, { ...t.ctx, origin: { ...t.ctx.origin, kind } });
    assert.deepEqual([r.error, r.field], ['human_only', 'ceilingMinor'], kind);
  }
  assert.equal(getAction('grant_rule_autobook').run({ ...t.deps, actor: 'agent' }, { workspaceId: t.workspaceId, standardId: t.ruleId, ceilingMinor: 9000, idempotencyKey: 'a' }).error, 'human_only');
  assert.equal(grants(t).length, 0);
});
