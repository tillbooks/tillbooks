/**
 * D14.2, the MCP conformance gate, part d: rules 10 to 12, the money-path invariants. See `conformance.test.mjs`.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mintWorkspace, manualPost } from './support.mjs';
import { tenantSnapshot, reversalViolations, tenantViolations } from './invariants.mjs';
import { SCENARIOS, fixture, seatFor } from './conformance-contract.mjs';
import { writes, collector } from './conformance-support.mjs';

// --- Rules 10 to 12, the money-path invariants (D85) --------------------------------------------
//
// WHY THESE THREE AND NOT FIVE. CLAUDE.md names five money-path invariants. Two of them were
// already standing rules here before this section existed and adding them again would have bought a
// second copy rather than a second guarantee:
//
//   - IDEMPOTENT ON ROWS is rule 8. Every write verb is already called twice and the database is
//     already compared row by row.
//   - BALANCED (debits equal credits) is enforced STRUCTURALLY in `postEntry.ts`, which is the one
//     door every posting verb goes through, so no capability can bypass it and a test could only
//     re-observe the impossible.
//
// The other three had no standing rule anywhere. Each one below is derived from `ACTIONS` and the
// SCENARIOS table, so a capability that lands next month is held to all three with nobody editing
// this file. That property IS the point: it is what makes an invariant a floor rather than a thing
// each capability agent has to remember, and it is why this is three rules on the existing gate
// instead of a second harness beside it.
//
// PROVEN BY MUTATION, not by assumption. `test/api/invariant-mutation.test.mjs` breaks each of the
// three in the real engine and proves the rule goes red. A green assertion that cannot fail is the
// exact failure mode the non-author rule in CLAUDE.md exists to prevent.

// --- Rule 10, append-only, guarded where it is actually enforced ------------------------------

test('conformance: the posted-immutability triggers exist and really abort (append-only)', () => {
  // APPEND-ONLY IS NOT ENFORCED IN TYPESCRIPT. It is enforced by five BEFORE triggers in
  // `schema.ts`, which RAISE(ABORT, 'posted_immutable') on any update or delete of a posted entry
  // or its lines. That is a much stronger guarantee than any engine check: it holds against a
  // capability with a raw handle on the database, and it cannot be forgotten by a new verb.
  //
  // WHICH IS EXACTLY WHY THE RULE HERE IS NOT "call every write verb and see if history moved".
  // That sweep can never go red: the database refuses before the verb gets a say, so it would
  // report safety it did not measure, which is the one thing a money-path assertion must never do.
  // The real exposure is a MIGRATION that drops or narrows a trigger, so this asserts the mechanism
  // rather than re-observing the impossible: the triggers are present, and each one still bites.
  const fx = fixture();
  const posted = fx.call('post_entry', manualPost(fx.accId, 'trigger-guard'));
  assert.equal(posted.ok, true, 'the seed post must succeed');

  const triggers = new Set(
    fx.deps.store.db
      .prepare("SELECT name FROM sqlite_master WHERE type='trigger'")
      .all()
      .map((r) => r.name),
  );
  const c = collector();
  for (const t of [
    'journal_entry_no_update_posted',
    'journal_entry_no_delete_posted',
    'journal_line_no_insert_posted',
    'journal_line_no_update_posted',
    'journal_line_no_delete_posted',
  ]) {
    c.check(triggers.has(t), `${t}: the immutability trigger is GONE; posted entries are editable`);
  }

  // Presence is not the claim. Each of the three shapes is attempted for real, because a trigger
  // whose WHEN clause a migration narrowed is still present and no longer protects anything.
  const attempts = [
    ['UPDATE a posted entry', () => fx.deps.store.db.prepare('UPDATE journal_entry SET description = ? WHERE id = ?').run('edited', posted.entryId)],
    ['DELETE a posted entry', () => fx.deps.store.db.prepare('DELETE FROM journal_entry WHERE id = ?').run(posted.entryId)],
    ['UPDATE a posted line', () => fx.deps.store.db.prepare('UPDATE journal_line SET debit_minor = 1 WHERE entry_id = ?').run(posted.entryId)],
    ['DELETE a posted line', () => fx.deps.store.db.prepare('DELETE FROM journal_line WHERE entry_id = ?').run(posted.entryId)],
    ['INSERT a line onto a posted entry', () => fx.deps.store.db.prepare('INSERT INTO journal_line (id, entry_id, account_id, debit_minor, credit_minor, currency) VALUES (?,?,?,?,?,?)').run('smuggled', posted.entryId, fx.accId('1000'), 1, 0, 'CHF')],
  ];
  for (const [what, attempt] of attempts) {
    let aborted = false;
    try {
      attempt();
    } catch (e) {
      aborted = /posted_immutable/.test(String(e.message ?? e));
    }
    c.check(aborted, `${what}: succeeded, or failed for the wrong reason; the ledger is not append-only`);
  }
  fx.deps.store.close();
  c.done('append-only enforcement');
});

// --- Rule 11, reversal symmetry ----------------------------------------------------------------

test('conformance: every reversal exactly negates the entry it reverses, line for line', () => {
  // Derived from the DATA, not from verb names: any entry carrying `reverses_entry_id` is a
  // reversal, however it was produced. A capability that invents its own reversal path is covered
  // without knowing the path exists, which name-matching on `reverse_*` could never do.
  const c = collector();
  for (const a of writes()) {
    const scenario = SCENARIOS[a.name];
    if (scenario === undefined) continue;
    const fx = fixture();
    a.run(seatFor(fx, a.name), scenario(fx));

    for (const v of reversalViolations(fx.deps.store)) c.check(false, `${a.name}: ${v}`);

    fx.deps.store.close();
  }
  c.done('reversal symmetry');
});

// --- Rule 12, §H-TENANT: isolation, not just rejection -----------------------------------------

test('conformance: a verb aimed at tenant B can never move tenant A rows (§H-TENANT)', () => {
  // Rule 6 covers the tenant that is MISSING or UNKNOWN. This covers the tenant that is real and
  // WRONG, which is the shape a leak actually takes: valid workspace, valid session, entity ids
  // belonging to somebody else. The verb may reject or it may write B-scoped rows; what it may
  // never do is touch A.
  const c = collector();
  for (const a of writes()) {
    const scenario = SCENARIOS[a.name];
    if (scenario === undefined) continue;
    const fx = fixture();
    const input = scenario(fx);
    if (typeof input.workspaceId !== 'string') {
      fx.deps.store.close();
      continue; // a pre-workspace verb has no tenant to confuse.
    }

    // Build A's real state first, so the ids handed to B below are ids that genuinely exist.
    const first = a.run(seatFor(fx, a.name), input);
    if (first.ok !== true) {
      fx.deps.store.close();
      continue; // rule 8 already reports a scenario that cannot succeed.
    }
    const aBefore = tenantSnapshot(fx.deps.store, input.workspaceId);

    const other = mintWorkspace(fx.deps, 'Fremde GmbH', 'tenant-b');
    a.run(seatFor(fx, a.name), { ...input, workspaceId: other.workspaceId });

    const leaked = tenantViolations(aBefore, tenantSnapshot(fx.deps.store, input.workspaceId), a.name);
    for (const v of leaked) c.check(false, `${v}; §H-TENANT is not enforced on this verb`);
    fx.deps.store.close();
  }
  c.done('cross-tenant isolation');
});
