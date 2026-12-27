/**
 * THE AUTOBOOK ORIGIN IS BOUND TO WHAT THE STEP SENDS (G24 US-G24.46, slice K6b; rulings R36, R44; lane note N3).
 *
 * `scheduled` `autobook` admits only the input `runAutobookStep` passes `book_bank_line` today: a bank line of this
 * workspace, the run key of a stored, live grant whose granter is the actor, and the target the grant's live
 * Buchungsregel proposes for that line, read by the gate from the same full ladder the step reads, never typed by the
 * caller. A step that reuses the autobook origin (a port kept or handed on) with another account, another key in the
 * input, a line of another counterparty or a line over the grant's ceiling answers `origin_not_admitted` with
 * `reason: 'input_not_bound'`, and nothing is booked; the exact input the step sends books as today, and the tick
 * itself still books (the N04 suites hold the rest).
 *
 * Synthetic by construction: the N04 world's invented counterparties and amounts.
 */
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { autobookKey, grantRuleAutobook } from '../../dist/core/banking/autobook.js';
import { scheduledOrigin, withOrigin } from '../../dist/core/origin.js';
import { assertClaimInvariantHolds, must } from '../banking/bank-inbox-support.mjs';
import { at, autopilot, bookAsProposed, debits, decisionOf, entryCount, proposalOf, ruleWorld } from '../banking/n04-autobook-support.mjs';

afterEach(assertClaimInvariantHolds);

const LATER = '2026-07-20T08:00:00.000Z';

/** A world whose rule (Fernmeldewerk -> 6570) earned its grant from three clean uses by a person, granted. */
function granted() {
  const t = ruleWorld();
  for (const id of debits(t, [1100, 1200, 1300])) bookAsProposed(t, id);
  const g = must(grantRuleAutobook(t.ctx, { standardId: t.ruleId, idempotencyKey: 'grant-1' }), 'grant').grant;
  at(t, LATER);
  return { ...t, grantId: g.grantId };
}

/** `book_bank_line` under a live autobook origin, as the granter, the way a reused port would call it. */
function asAutobook(t, input) {
  return withOrigin(scheduledOrigin('autobook'), (origin) => getAction('book_bank_line').run({ ...t.deps, actor: 'user_1', origin }, { workspaceId: t.workspaceId, ...input }));
}

function notBound(r, what) {
  assert.equal(r.ok, false, `${what}: ${JSON.stringify(r)}`);
  assert.equal(r.error, 'origin_not_admitted', `${what}: ${JSON.stringify(r)}`);
  assert.equal(r.kind, 'scheduled');
  assert.equal(r.step, 'autobook');
  assert.equal(r.reason, 'input_not_bound', `${what}: ${JSON.stringify(r)}`);
}

test('a reused autobook origin with another account, an extra input key, a foreign line or an amount over the ceiling books nothing', () => {
  const t = granted();
  const [line] = debits(t, [1250]);
  const target = proposalOf(t, line).target;
  assert.ok(JSON.stringify(target).includes(t.acc('6570')), 'the rule proposes 6570 for its line');
  const key = autobookKey(t.grantId, line);
  const before = entryCount(t);

  // Another account than the rule's: the target is the caller's, not the grant's.
  const other = JSON.parse(JSON.stringify(target).split(t.acc('6570')).join(t.acc('6500')));
  notBound(asAutobook(t, { bankTxnId: line, target: other, idempotencyKey: key }), 'another account');
  // A key the step never sends (the booking text).
  notBound(asAutobook(t, { bankTxnId: line, target, idempotencyKey: key, text: 'Eigener Text' }), 'an extra input key');
  // A line of another counterparty under this grant's key shape: the ladder does not name the grant's rule.
  const [foreign] = debits(t, [1250], { name: 'Druckhaus Muster GmbH', iban: 'CH4431999123000889013' });
  notBound(asAutobook(t, { bankTxnId: foreign, target, idempotencyKey: autobookKey(t.grantId, foreign) }), 'a foreign line');
  // A line of the rule over the ceiling the grant fixed (the largest person-confirmed clean use, 13.00).
  const [big] = debits(t, [99900]);
  notBound(asAutobook(t, { bankTxnId: big, target: proposalOf(t, big).target, idempotencyKey: autobookKey(t.grantId, big) }), 'over the ceiling');
  // Another grant's key: no live grant of this granter is named.
  notBound(asAutobook(t, { bankTxnId: line, target, idempotencyKey: autobookKey('abg_nowhere', line) }), 'an unknown grant');

  assert.equal(entryCount(t), before, 'nothing was booked');
  assert.equal(decisionOf(t, line), undefined, 'the line stays open for the step or a person');

  // The exact input the step sends books as today.
  const ok = asAutobook(t, { bankTxnId: line, target, idempotencyKey: key });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(entryCount(t), before + 1);
});

test('the tick books a new line of the granted rule through the bound origin, as today', () => {
  const t = granted();
  const [line] = debits(t, [1250]);
  const before = entryCount(t);
  autopilot(t).tick();
  assert.equal(entryCount(t), before + 1, 'the step booked its line');
  assert.equal(decisionOf(t, line)?.channel, `autobook:${t.ruleId}`);
});

/**
 * Critic K6B-L8: `attach` is what the step sends, never the caller's. With `rules.autobook_requires_beleg` off (the
 * default) the step attaches nothing, so a caller's receipt files are refused; with it on, a line that expects a
 * receipt and has none assigned waits in the step, so a reused origin can book it neither bare nor with files of its
 * own choosing. The step's own attach of the assigned receipt is held by the A41.3 suites (they book through this gate).
 */
test('a reused autobook origin cannot attach files the step would not, nor book bare a line the step makes wait', async () => {
  const { settingsSet } = await import('../../dist/core/settings/settings.js');
  const t = granted();
  const [line] = debits(t, [1250]);
  const target = proposalOf(t, line).target;
  const key = autobookKey(t.grantId, line);
  const before = entryCount(t);
  notBound(asAutobook(t, { bankTxnId: line, target, idempotencyKey: key, attach: [{ fileId: 'file_of_the_caller' }] }), 'an attach the step never sends (requires_beleg off)');
  must(settingsSet(t.ctx, { key: 'rules.autobook_requires_beleg', value: 'on', reason: 'K6B-L8 test', idempotencyKey: 'rb-on' }));
  notBound(asAutobook(t, { bankTxnId: line, target, idempotencyKey: key }), 'a bare booking of a line the step makes wait for its receipt');
  notBound(asAutobook(t, { bankTxnId: line, target, idempotencyKey: key, attach: [{ fileId: 'file_of_the_caller' }] }), 'a receipt of the caller choosing');
  assert.equal(entryCount(t), before, 'nothing was booked');
  must(settingsSet(t.ctx, { key: 'rules.autobook_requires_beleg', value: 'off', reason: 'K6B-L8 test', idempotencyKey: 'rb-off' }));
  const ok = asAutobook(t, { bankTxnId: line, target, idempotencyKey: key });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(entryCount(t), before + 1);
});
