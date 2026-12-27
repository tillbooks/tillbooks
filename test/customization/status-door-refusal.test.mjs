// @ts-nocheck
/**
 * THE CENSUS OF THE STATUS DOOR'S REFUSAL (K6-M1, R28, R35).
 *
 * A writer that judged a legal-status move outside its write transaction can lose a race: another process moved the
 * row in between, and the door's guarded UPDATE (`... AND status = ?`) writes nothing. `moveStatus` then throws
 * `StatusMoveRefused`. R28 promises a REFUSAL for that (`status_changed`, «read it again»), never `unexpected_error`
 * («something is broken, stop»), and R35 adds that nothing was saved, so `partial` is never `true`.
 *
 * The census runs EVERY write verb that has a conformance scenario, with the race forced at the store: after the
 * scenario's setup, a temporary trigger on each of the 14 family tables silently skips any UPDATE that would change a
 * row's status (exactly what a second process that moved the row first looks like to the guarded statement). A writer
 * that leaks the door's throw as `unexpected_error`, or claims `partial: true` for a refused move, fails here by name,
 * including a writer that lands next year with a scenario. Every value is synthetic (the scenarios' own fixtures).
 *
 * K6R2-H1 (R47): an ERROR answer is not the only way to drop the refusal. A writer that calls `tryMoveStatus`, ignores
 * `moved: false` and answers ok (after posting or paying) is named too: the trigger logs every status UPDATE it skips,
 * and an ok answer over a skipped move fails here, except the few that skip on purpose (`SKIP_IS_DESIGN`).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { ACTIONS } from '../../dist/api/registry.js';
import { FAMILY_DEFS, STATUS_FAMILIES } from '../../dist/core/customization/process/statusFamilies.js';
import { SCENARIOS, fixture, seatFor } from '../api/conformance-contract.mjs';

/**
 * Make every status-changing UPDATE of a family table a no-op (`RAISE(IGNORE)`), as a racing writer would, and log
 * each skipped move in `temp.k6_race_skips` (a temp table, so a rolled-back writer's log rolls back with it).
 */
function forceRace(db) {
  db.exec('CREATE TEMP TABLE IF NOT EXISTS k6_race_skips (t TEXT, old TEXT, new TEXT)');
  for (const family of STATUS_FAMILIES) {
    const table = FAMILY_DEFS[family].table;
    db.exec(
      `CREATE TEMP TRIGGER IF NOT EXISTS k6_race_${table} BEFORE UPDATE OF status ON main.${table} ` +
        `WHEN NEW.status IS NOT OLD.status BEGIN INSERT INTO temp.k6_race_skips VALUES ('${table}', OLD.status, NEW.status); ` +
        `SELECT RAISE(IGNORE); END`,
    );
  }
}

/** The writers whose skipped status move is by design, each with its reason: their act is not the move. */
const SKIP_IS_DESIGN = new Set([
  'billing_release_time', // `if (!back.moved) continue`: an entry another release already restored stays as it is
  'billing_release_credited_time',
  'match_bill', // the PO close is the match's side effect; the match itself is the act
  'match_three_way_create',
  'match_three_way_override',
  'match_three_way_reverse',
]);

test('K6-M1 census: no write verb answers a refused status move as unexpected_error, and none claims partial', () => {
  const leaks = [];
  const refused = [];
  for (const a of ACTIONS.filter((x) => x.kind === 'write')) {
    const scenario = SCENARIOS[a.name];
    if (scenario === undefined) continue;
    const fx = fixture();
    try {
      let input;
      try {
        input = scenario(fx);
      } catch {
        continue; // a scenario whose setup throws is the conformance suite's to report, not this census's
      }
      forceRace(fx.deps.store.db);
      const r = a.run(seatFor(fx, a.name), input);
      const skips = fx.deps.store.db.prepare('SELECT t, old, new FROM temp.k6_race_skips').all();
      if (r.ok === true && skips.length > 0 && !SKIP_IS_DESIGN.has(a.name)) {
        leaks.push(`${a.name}: answered ok although the door skipped ${skips.map((h) => `${h.t} ${h.old}>${h.new}`).join(', ')}`);
      }
      if (r.ok === false && r.error === 'status_changed') {
        refused.push(a.name);
        if (r.partial === true) leaks.push(`${a.name}: status_changed with partial: true`);
      }
      if (r.ok === false && r.error === 'unexpected_error' && /status door/i.test(String(r.message ?? ''))) {
        leaks.push(`${a.name}: the door's refusal leaked as unexpected_error (${r.message})`);
      }
    } finally {
      fx.deps.store.close();
    }
  }
  assert.deepEqual(leaks, [], leaks.join('\n'));
  // The census bites only if the forced race reaches writers: the door's throwing writers must be among them.
  for (const verb of ['void_supplier_prepayment', 'sales_order_cancel', 'pause_recurring_schedule', 'expense_claim_approve', 'post_vendor_credit']) {
    assert.ok(refused.includes(verb), `${verb} met the forced race and answered status_changed (got: ${refused.join(', ')})`);
  }
});
