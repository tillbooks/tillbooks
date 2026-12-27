/**
 * D330, second critic of 23.12.2026, F3: what a person approves is what the proposal showed. An agent's proposal to book
 * a revaluation carries the figures it saw, and no agent moves them by an account setting. Every figure is invented.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { runGoverned } from '../../dist/api/agent-gate.js';
import { getAction } from '../../dist/api/registry.js';
import { LIVE_READ_TABLES } from '../../dist/core/agent/vorschlagPin.js';
import { c, DAY, eurBook } from '../support/fx-year-end.mjs';

/** EUR 1'000 owed at 0.96 and EUR 50'000 at the bank at 0.96, closing 0.90: 60 won, 3'000 lost. */
function proposed() {
  const b = eurBook();
  b.rate('0.9000', DAY);
  b.bill('2026-03-01', 1000, '0.9600');
  b.post('2026-03-01', '1025', '2800', 50000, { currency: 'EUR', fxRate: '0.9600' });
  b.goTo('2027-02-15');
  let key = 0;
  const as = (actor) => (name, input = {}) =>
    runGoverned({ ...b.deps, actor }, getAction(name), { workspaceId: b.workspaceId, idempotencyKey: `seat-${(key += 1)}`, ...input });
  return { b, agent: as('agent'), person: as('studio') };
}
const entries = (b) => b.db.prepare("SELECT COUNT(*) AS n FROM journal_entry WHERE source = 'fx'").get().n;
const cardOf = (person, actionId) => person('list_drafted_actions').actions.find((a) => a.id === actionId || a.actionId === actionId);

test('a proposal without `seen` is refused at once, with the way to get it, and nothing is queued', () => {
  const { b, agent, person } = proposed();
  const refused = agent('post_fx_revaluation', { periodEnd: DAY });
  assert.deepEqual([refused.ok, refused.error, refused.field], [false, 'invalid_input', 'seen'], JSON.stringify(refused));
  assert.match(refused.hint, /fx_revaluation.*fingerprint/);
  const old = agent('post_fx_revaluation', { periodEnd: DAY, seen: 'something else' });
  assert.equal(old.error, 'figures_changed', JSON.stringify(old));
  assert.deepEqual(person('list_drafted_actions').actions, []);
  // A person who books it needs none: the screen sends it, a script may leave it out.
  assert.equal(person('post_fx_revaluation', { periodEnd: DAY }).posted, true);
  assert.equal(b.net('6949', DAY), c(2940));
});

test('the card shows the figures, and what is approved is what it showed', () => {
  const { b, agent, person } = proposed();
  b.must('create_account', { number: '1026', name: 'Bank EUR zwei', type: 'asset' });
  b.post('2026-04-01', '1026', '2800', 50);
  b.post('2026-04-01', '1026', '2800', 1000, { currency: 'EUR', fxRate: '0.9600' });
  const seen = agent('fx_revaluation', { periodEnd: DAY });
  const draft = agent('post_fx_revaluation', { periodEnd: DAY, seen: seen.fingerprint });
  assert.equal(draft.drafted, true, JSON.stringify(draft));
  const { figures } = cardOf(person, draft.actionId);
  assert.deepEqual([figures.amountMinor, figures.currency], [seen.totalUnrealisedMinor, 'CHF']);
  assert.deepEqual(figures.amountParts.map((p) => [p.amountRappen, p.booked, p.text['de-CH'].split(' ')[0]]).sort(), seen.positions
    .map((p) => [p.diffChfMinor, true, p.accountNumber])
    .concat(seen.unvaluedPositions.map((p) => [p.bookChfMinor, false, p.accountNumber]))
    .sort());
  assert.equal(person('approve_drafted_action', { actionId: draft.actionId }).ok, true);
  assert.equal(b.net('6949', DAY), -seen.totalUnrealisedMinor);
});

test('an agent cannot change what an open proposal books: the setting is a proposal of its own', () => {
  const { b, agent, person } = proposed();
  const seen = agent('fx_revaluation', { periodEnd: DAY });
  const draft = agent('post_fx_revaluation', { periodEnd: DAY, seen: seen.fingerprint });
  const setting = agent('update_account', { accountId: b.acc('1025'), fxRevaluation: 'never' });
  assert.equal(setting.drafted, true, JSON.stringify(setting));
  assert.equal(b.reval().totalUnrealisedMinor, c(-2940));
  // A person says yes to the setting: the card of the booking says it changed, and it books nothing.
  assert.equal(person('approve_drafted_action', { actionId: setting.actionId }).ok, true);
  assert.equal(b.reval().totalUnrealisedMinor, c(60));
  const late = person('approve_drafted_action', { actionId: draft.actionId });
  assert.equal(late.ok, false, JSON.stringify(late));
  assert.equal(entries(b), 0);
});

test('what an agent may still do to an account alone moves no figure of a revaluation (the `account` waiver)', () => {
  const { b, agent } = proposed();
  const before = b.reval().fingerprint;
  for (const input of [{ name: 'Eurokonto Zürich' }, { costCenterAllowed: true }, { statementIsVoucher: true }]) {
    const res = agent('update_account', { accountId: b.acc('1025'), ...input });
    assert.deepEqual([res.ok, res.drafted], [true, undefined], JSON.stringify(res));
    assert.equal(b.reval().fingerprint, before, JSON.stringify(input));
  }
  for (const mode of ['always', 'never', 'auto']) assert.equal(agent('update_account', { accountId: b.acc('1025'), name: 'Euro', fxRevaluation: mode }).drafted, true);
  assert.match(LIVE_READ_TABLES.account.why, /fx_revaluation/);
});
