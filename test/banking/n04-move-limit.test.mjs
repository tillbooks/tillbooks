// @ts-nocheck
/**
 * N04, moving the limit (owner, 26.12.2026): `set_rule_autobook_ceiling`. At any time, by a person only, the rule keeps its right, every
 * move is a row. Every name and amount is invented.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';
import { getAction } from '../../dist/api/registry.js';
import { registerAccessGate } from '../../dist/core/access/accessGate.js';
import { grantRuleAutobook, setRuleAutobookCeiling } from '../../dist/core/banking/autobook.js';
import { DATA_MIGRATIONS } from '../../dist/core/store/migrations.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { must } from './bank-inbox-support.mjs';
import { at, autopilot, bookAsProposed, debits, decisionOf, ruleWorld } from './n04-autobook-support.mjs';

/** A rule that books alone up to CHF 19.50. */
const world = () => {
  const t = ruleWorld();
  for (const id of debits(t, [1100, 1200, 1300])) bookAsProposed(t, id);
  t.grantId = must(grantRuleAutobook(t.ctx, { standardId: t.ruleId, idempotencyKey: 'g-1' })).grant.grantId;
  return t;
};
let n = 0;
const move = (t, ceilingMinor, more = {}, ctx = t.ctx) => setRuleAutobookCeiling(ctx, { standardId: t.ruleId, ceilingMinor, idempotencyKey: `m-${(n += 1)}`, ...more });
const run = (t, verb, input = {}, actor = 'studio') => getAction(verb).run({ ...t.deps, actor }, { workspaceId: t.workspaceId, ...input });
const all = (t, sql) => t.store.db.prepare(sql).all(t.workspaceId);
const grants = (t) => all(t, 'SELECT id, granted_by, granted_at, amount_ceiling_minor AS ceiling, revoked_at, suspended_at FROM rule_autobook_grant WHERE workspace_id = ?');
const moves = (t) => all(t, 'SELECT seq, from_minor AS "from", to_minor AS "to", changed_by AS "by" FROM rule_autobook_ceiling_change WHERE workspace_id = ? ORDER BY seq');

test('the rule keeps its right: the same grant, another limit, each move written down', () => {
  const t = world();
  const [born] = grants(t);
  const up = must(run(t, 'set_rule_autobook_ceiling', { standardId: t.ruleId, ceilingMinor: 5000, idempotencyKey: 'up' }));
  assert.deepEqual([up.fromCeilingMinor, up.changed, up.grant.ceilingMinor, up.grant.state], [1950, true, 5000, 'active']);
  must(run(t, 'set_rule_autobook_ceiling', { standardId: t.ruleId, ceilingMinor: 5000, idempotencyKey: 'up' }));
  assert.equal(must(move(t, 5000)).changed, false);
  must(run(t, 'set_rule_autobook_ceiling', { standardId: t.ruleId, ceilingMinor: 1000, idempotencyKey: 'down' }));
  assert.deepEqual(grants(t), [{ ...born, ceiling: 1000 }]);
  assert.deepEqual(moves(t), [{ seq: 1, from: 1950, to: 5000, by: 'studio' }, { seq: 2, from: 5000, to: 1000, by: 'studio' }]);
  const told = must(run(t, 'autobook_candidates')).rules.find((r) => r.standardId === t.ruleId).grant;
  assert.deepEqual(told.ceilingChanges.map((c) => [c.fromMinor, c.toMinor, c.by]), [[5000, 1000, 'studio'], [1950, 5000, 'studio']]);
  assert.equal(all(t, "SELECT 1 FROM audit_log WHERE workspace_id = ? AND entity_kind = 'rule_autobook_grant' AND action = 'update'").length, 2);
});

test('the scheduler books up to the limit that stands now; a line it left to a person stays with them', () => {
  const t = world();
  at(t, '2026-07-20T08:00:00.000Z');
  const [left] = debits(t, [4000]);
  autopilot(t).tick();
  assert.equal(decisionOf(t, left), undefined);
  must(move(t, 5000));
  at(t, '2026-07-21T08:00:00.000Z');
  const [within, above] = debits(t, [4900, 5100]);
  autopilot(t).tick();
  assert.deepEqual([left, within, above].map((id) => decisionOf(t, id)?.state), [undefined, 'booked', undefined]);
  must(move(t, 1000));
  at(t, '2026-07-22T08:00:00.000Z');
  const [small, was] = debits(t, [900, 1500]);
  autopilot(t).tick();
  assert.deepEqual([small, was].map((id) => decisionOf(t, id)?.state), ['booked', undefined]);
});

test('a person only: no agent, no released Vorschlag, no rule, no plugin, no scheduler; and never without the right to post', () => {
  const t = world();
  for (const kind of ['release', 'plugin', 'rule', 'scheduled']) assert.equal(move(t, 9000, {}, { ...t.ctx, origin: { ...t.ctx.origin, kind } }).error, 'human_only', kind);
  assert.equal(run(t, 'set_rule_autobook_ceiling', { standardId: t.ruleId, ceilingMinor: 9000, idempotencyKey: 'a' }, 'agent').error, 'human_only');
  const denied = move(t, 9000, {}, { ...t.ctx, capabilities: { assert: (c) => ({ ok: false, error: 'permission_denied', capability: c }) } });
  assert.deepEqual([denied.error, denied.capability], ['permission_denied', 'post']);
  assert.deepEqual([grants(t)[0].ceiling, moves(t)], [1950, []]);
});

test('only a rule that books now has a limit to move, and only of this company', () => {
  const t = world();
  for (const ceilingMinor of [undefined, 0, -1, 1.5, '100', null]) assert.deepEqual([move(t, ceilingMinor).error, move(t, ceilingMinor).field], ['invalid_input', 'ceilingMinor'], String(ceilingMinor));
  assert.equal(move(t, 3000, { standardId: 'bstd_nirgends' }).error, 'rule_not_found');
  assert.equal(move(t, 3000, {}, { ...t.ctx, workspaceId: 'ws-other' }).error, 'rule_not_found');
  must(run(t, 'revoke_rule_autobook', { standardId: t.ruleId, idempotencyKey: 'off' }));
  assert.equal(move(t, 3000).error, 'no_live_grant');
  assert.deepEqual([grants(t)[0].ceiling, moves(t)], [1950, []]);
});

test('up_to_earned holds here too: down at any time, up again only to what the rule earned', () => {
  const t = world();
  must(move(t, 9000));
  must(run(t, 'settings_set', { key: 'rules.autobook_typed_ceiling', value: 'up_to_earned', idempotencyKey: 'only' }));
  must(move(t, 5000), 'down, though still above what was earned');
  const above = move(t, 5001);
  assert.deepEqual([above.error, above.earnedMinor], ['autobook_ceiling_above_earned', 1950]);
  must(move(t, 1000));
  must(move(t, 1950));
});

test('the table holds it: no limit moves without its row, none after the grant ended, and no row is rewritten', () => {
  const t = world();
  const db = t.store.db;
  const set = (minor) => db.prepare('UPDATE rule_autobook_grant SET amount_ceiling_minor = ? WHERE id = ?').run(minor, t.grantId);
  assert.throws(() => set(9000), /the limit with its line/);
  must(move(t, 5000));
  assert.throws(() => set(1950), /the limit with its line/, 'an older row does not carry a new move');
  assert.throws(() => db.prepare('UPDATE rule_autobook_ceiling_change SET to_minor = 1').run(), /never changed/);
  assert.throws(() => db.prepare('DELETE FROM rule_autobook_ceiling_change').run(), /never deleted/);
  must(run(t, 'revoke_rule_autobook', { standardId: t.ruleId, idempotencyKey: 'off' }));
  db.prepare("INSERT INTO rule_autobook_ceiling_change VALUES ('x', ?, ?, 2, 5000, 7000, 'studio', '2026-07-20')").run(t.workspaceId, t.grantId);
  assert.throws(() => set(7000), /the limit with its line/);
});

test('a book from before gets the new guard, and no row changes', () => {
  const step = DATA_MIGRATIONS.find((m) => m.name.startsWith('n04-ceiling-moves'));
  const t = world();
  const dir = mkdtempSync(join(tmpdir(), 'till-move-limit-'));
  const file = join(dir, 'till.db');
  try {
    writeFileSync(file, t.store.db.serialize());
    const raw = new Database(file);
    registerAccessGate(raw);
    raw.exec(`DROP TRIGGER rule_autobook_grant_frozen; DROP TABLE rule_autobook_ceiling_change;
      CREATE TRIGGER rule_autobook_grant_frozen BEFORE UPDATE ON rule_autobook_grant WHEN NEW.amount_ceiling_minor IS NOT OLD.amount_ceiling_minor BEGIN SELECT RAISE(ABORT, 'frozen as before'); END;`);
    const before = raw.prepare('SELECT * FROM rule_autobook_grant').all();
    raw.pragma(`user_version = ${step.generation - 1}`);
    raw.close();
    const store = new SqliteStore({ location: file, clock: t.clock });
    assert.deepEqual(store.db.prepare('SELECT * FROM rule_autobook_grant').all(), before);
    must(getAction('set_rule_autobook_ceiling').run({ ...t.deps, store, actor: 'studio' }, { workspaceId: t.workspaceId, standardId: t.ruleId, ceilingMinor: 5000, idempotencyKey: 'x' }));
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
