/**
 * D14.2, the MCP conformance gate, part c: rules 8 and 9, idempotency. The rules are stated in `conformance.test.mjs`.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getAction } from '../../dist/api/registry.js';
import { isJudged, isPlacedName } from '../../dist/core/automation/answerNames.js';
import {
  SCENARIOS,
  IDEMPOTENCY_KEY_EXEMPT,
  AUDIT_TABLES,
  fixture,
  seatFor,
} from './conformance-contract.mjs';
import { writes, snapshot, collector, withWire } from './conformance-support.mjs';

// --- Rule 8, idempotency, the headline ---------------------------------------------------------

test('conformance: every write verb is exercised by the contract, and the contract has no rot', () => {
  // This is the rule that makes the gate STANDING. A write verb appended to the registry with no
  // scenario fails here, which forces the author to say how it is called before it can ship.
  const c = collector();
  const writeNames = new Set(writes().map((a) => a.name));
  for (const a of writes()) {
    c.check(a.name in SCENARIOS, `${a.name}: is a write verb with no scenario in conformance-contract.mjs`);
  }
  for (const name of Object.keys(SCENARIOS)) {
    c.check(writeNames.has(name), `${name}: has a scenario but is not a write verb in the registry (stale contract)`);
  }
  for (const name of Object.keys(IDEMPOTENCY_KEY_EXEMPT)) {
    c.check(writeNames.has(name), `${name}: is exempted from §H-IDEMPOTENT but is not a write verb (stale exemption)`);
    const action = getAction(name);
    c.check(
      action === undefined || !('idempotencyKey' in action.inputSchema.properties),
      `${name}: is on the exemption list but DOES take an idempotency key; remove the exemption`,
    );
    c.check(
      typeof IDEMPOTENCY_KEY_EXEMPT[name] === 'string' && IDEMPOTENCY_KEY_EXEMPT[name].length > 20,
      `${name}: an exemption needs a real written reason`,
    );
  }
  c.done('contract coverage');
});

test('conformance: every write verb takes an idempotency key, or is consciously exempted (H-IDEMPOTENT)', () => {
  const c = collector();
  for (const a of writes()) {
    const takesKey = 'idempotencyKey' in a.inputSchema.properties;
    c.check(
      takesKey || a.name in IDEMPOTENCY_KEY_EXEMPT,
      `${a.name}: a write verb must take an idempotencyKey (H-IDEMPOTENT), or be added to IDEMPOTENCY_KEY_EXEMPT with a reason`,
    );
  }
  c.done('idempotency key declaration');
});

/** Verbs whose answer carries a secret shown exactly once (D264): verb name to the secret's field. */
const SHOW_ONCE_SECRET = { mint_api_token: 'token' };

test('conformance: calling a write verb TWICE with the same input moves the ledger once', () => {
  const c = collector();
  for (const a of writes()) {
    const scenario = SCENARIOS[a.name];
    if (scenario === undefined) continue; // already failed above; do not double-report.
    const fx = fixture();
    const input = scenario(fx);
    const takesKey = 'idempotencyKey' in a.inputSchema.properties;
    // A key-carrying verb replays its stored result and touches NOTHING. A key-exempt verb genuinely
    // re-runs, so a second audit row is correct; its BUSINESS state still must not move.
    const skip = takesKey ? [] : [...AUDIT_TABLES];

    const first = a.run(seatFor(fx, a.name), input);
    c.check(first.ok === true, `${a.name}: the scenario's first call must succeed, got ${JSON.stringify(first)}`);
    if (first.ok !== true) {
      fx.deps.store.close();
      continue;
    }

    // An automation rule may copy any part of this answer, by its own event or through one that carries it.
    for (const part of Object.keys(first)) {
      c.check(
        isPlacedName(part) && isJudged(a.name, part),
        `${a.name}: nobody said whose data \`${part}\` of its answer is, so only somebody with every right can use it in a rule; `
          + 'see src/core/automation/answerNames.ts: a known name, or a guarded one with a verdict for this verb',
      );
    }

    const between = snapshot(fx.deps.store, { skip });
    const second = a.run(seatFor(fx, a.name), input);

    if (takesKey) {
      c.check(second.ok === true, `${a.name}: replaying an idempotency key must succeed, got ${JSON.stringify(second)}`);
      // D264: a verb that hands out a secret shows it ONCE. Its replay must be the first answer with
      // the secret withheld (null) and `replayed: true`, and nothing else may differ.
      const secretField = SHOW_ONCE_SECRET[a.name];
      const expected = secretField === undefined || first.ok !== true
        ? first
        : { ...first, [secretField]: null, replayed: true };
      if (secretField !== undefined) {
        c.check(second[secretField] === null, `${a.name}: the replay handed out the secret again`);
      }
      c.check(
        JSON.stringify(second) === JSON.stringify(expected),
        `${a.name}: the replay returned a DIFFERENT result (${JSON.stringify(second)} vs ${JSON.stringify(expected)})`,
      );
    }

    const after = snapshot(fx.deps.store, { skip });
    c.check(
      between === after,
      `${a.name}: the second call with the same input CHANGED the database; a duplicate delivery double-counted`,
    );
    fx.deps.store.close();
  }
  c.done('double-call safety');
});

// --- Rule 9, the money path, counted by hand ---------------------------------------------------

test('conformance: post_entry twice on one key writes ONE entry and TWO lines, over the real MCP wire', async () => {
  // The headline case of D14.2, driven the way an agent actually drives it: over MCP, and asserted
  // on the ROWS rather than on the return value, because a verb that returns the right id while
  // writing a second entry is exactly the bug this is here to catch.
  await withWire(async ({ client, deps }) => {
    const created = await client.callTool({
      name: 'create_workspace',
      arguments: { name: 'Doppelbuchung GmbH', idempotencyKey: 'ws-1' },
    });
    const { workspaceId } = JSON.parse(created.content[0].text);
    const accId = (number) =>
      deps.store.db
        .prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?')
        .get(workspaceId, number).id;

    // A35: the transport dispatch routes the AGENT seat's `post_entry` through the dial, and every
    // dial ships at `ask`, so an ungranted post over the wire drafts instead of posting. This test is
    // about the KEYED double-post on the ROWS, so it exercises the D103 grant ceremony first (an
    // attributed, per-capability `set_agent_dial` to `auto`), which is exactly how a real workspace
    // arms an agent to post. The drafting path has its own suite (test/agent/agent-gate.test.mjs).
    // F1: the wire client resolves to the AGENT seat, which may never write its own dial, so the
    // grant is performed as the studio seat through the registry (the D103 ceremony), and the wire
    // then drives the granted agent.
    const granted = getAction('set_agent_dial').run(
      { ...deps, actor: 'studio' },
      { workspaceId, capability: 'post', level: 'auto', idempotencyKey: 'wire-grant' },
    );
    assert.equal(granted.ok, true, 'the grant must land before the wire post');

    const args = {
      workspaceId,
      date: '2026-03-01',
      description: 'Büromaterial bar bezahlt',
      source: 'manual',
      idempotencyKey: 'the-same-key',
      lines: [
        { account: accId('6500'), debit: 5000 },
        { account: accId('1000'), credit: 5000 },
      ],
    };

    const one = JSON.parse((await client.callTool({ name: 'post_entry', arguments: args })).content[0].text);
    const two = JSON.parse((await client.callTool({ name: 'post_entry', arguments: args })).content[0].text);

    assert.equal(one.ok, true, 'the first post must succeed');
    assert.equal(two.ok, true, 'a retry on the same key must succeed, not reject');
    assert.equal(two.entryId, one.entryId, 'the retry must replay the ORIGINAL entry id');

    const entries = deps.store.db
      .prepare("SELECT * FROM journal_entry WHERE workspace_id = ? AND status = 'posted'")
      .all(workspaceId);
    assert.equal(entries.length, 1, 'a double-post wrote a SECOND journal entry: the ledger double-counted');

    const lines = deps.store.db
      .prepare('SELECT * FROM journal_line WHERE entry_id = ?')
      .all(one.entryId);
    assert.equal(lines.length, 2, 'the replay must not append lines to the original entry');

    // And the money still balances, in integer Rappen (§H-LEDGER).
    const debit = lines.reduce((sum, l) => sum + l.debit_minor, 0);
    const credit = lines.reduce((sum, l) => sum + l.credit_minor, 0);
    assert.equal(debit, 5000);
    assert.equal(credit, debit, 'the entry must balance');
  });
});
