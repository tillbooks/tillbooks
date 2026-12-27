// @ts-nocheck
// SR-C (A24 US-A24.87): under `payroll.gl_detail = summary` a payroll settlement's period is a calendar period and
// nothing else. A free text (which may name a person) is refused before anything is written, and a stored one (a row
// written under `per_person`, before the switch) is withheld from a caller without hr.payroll. Under `per_person`
// (today, the default) both stay as they were (D278).
//
// Synthetic by construction: the canary person is invented (`d296-support.mjs`).

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { capabilityFor } from '../../dist/core/access/index.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { CANARY } from './d296-support.mjs';

const must = (r, what) => {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r)}`);
  return r;
};

/** A provisioned book: `studio` the owner (holds hr.payroll), `agent` a bookkeeper (`post`, `read_books`, no hr.payroll). */
function provisioned(glDetail) {
  const deps = freshDeps();
  deps.actor = 'studio';
  const { workspaceId } = mintWorkspace(deps, 'Periode GmbH', 'ps-w');
  must(getAction('invite_member').run(deps, { workspaceId, email: 'b@muster.example', role: 'bookkeeper', idempotencyKey: 'ps-i' }), 'invite');
  const seat = getAction('list_members').run(deps, { workspaceId }).members.find((m) => m.actorId === 'agent');
  must(getAction('set_role').run(deps, { workspaceId, memberId: seat.memberId, role: 'bookkeeper' }), 'set_role');
  assert.equal(capabilityFor(deps.store, workspaceId, 'agent', 'hr.payroll'), false, 'the bookkeeper lacks hr.payroll');
  const as = (actor) => (name, input) => getAction(name).run({ ...deps, actor }, { workspaceId, ...input });
  const w = { deps, workspaceId, owner: as('studio'), bookkeeper: as('agent') };
  setGl(w, glDetail);
  return w;
}

let n = 0;
const setGl = (w, value) => must(w.owner('settings_set', { key: 'payroll.gl_detail', value, idempotencyKey: `ps-gl-${++n}` }), `gl_detail ${value}`);

const FREE = `Lohn ${CANARY.first} ${CANARY.last}`;
const settlement = (period, key, confirm = true) => ({
  kind: 'insurer_bill', insurer: 'ak', entryDate: '2026-07-05', period,
  contributionsMinor: 120000, allowancesMinor: 43000, adminCostMinor: 2500, payableMinor: 79500, confirm, idempotencyKey: key,
});
const settlementRows = (w) => w.deps.store.db.prepare('SELECT period FROM payroll_settlements WHERE workspace_id = ? ORDER BY rowid').all(w.workspaceId).map((r) => r.period);
const entryCount = (w) => w.deps.store.db.prepare('SELECT COUNT(*) AS c FROM journal_entry WHERE workspace_id = ?').get(w.workspaceId).c;

test('US-A24.87: under summary a free-text period is refused on the preview and the confirm, and nothing is written', () => {
  const w = provisioned('summary');
  const before = entryCount(w);
  for (const confirm of [false, true]) {
    const r = w.owner('payroll_settlement_post', settlement(FREE, `ps-free-${confirm}`, confirm));
    assert.equal(r.ok, false, `free text let through (confirm ${confirm}): ${JSON.stringify(r)}`);
    assert.equal(r.error, 'invalid_input');
    assert.equal(r.field, 'period');
    assert.deepEqual(r.accepted, ['YYYY', 'YYYY-MM', 'YYYY-Qn', 'YYYY-Hn']);
  }
  for (const bad of ['Juni 2026', '2026-13', '2026-Q5', '', '2026-06 Muster']) {
    assert.equal(w.owner('payroll_settlement_post', settlement(bad, `ps-bad-${bad}`)).error, 'invalid_input', `period ${JSON.stringify(bad)}`);
  }
  assert.deepEqual(settlementRows(w), [], 'no settlement row');
  assert.equal(entryCount(w), before, 'no entry');
  // The refusal was not stored: the same key posts once the period is a calendar period.
  must(w.owner('payroll_settlement_post', settlement('2026-06', 'ps-free-true')), 'same key, calendar period');
  assert.deepEqual(settlementRows(w), ['2026-06']);
});

test('US-A24.87: under summary each calendar shape posts, and no period at all still posts', () => {
  const w = provisioned('summary');
  for (const p of ['2026', '2026-06', '2026-Q2', '2026-H1']) must(w.owner('payroll_settlement_post', settlement(p, `ps-ok-${p}`)), `period ${p}`);
  const { period: _omit, ...noPeriod } = settlement(undefined, 'ps-none');
  must(w.owner('payroll_settlement_post', noPeriod), 'no period');
  assert.deepEqual(settlementRows(w), ['2026', '2026-06', '2026-Q2', '2026-H1', null]);
});

test('US-A24.87 default (D278): under per_person a free-text period posts and reads back whole, as today', () => {
  const w = provisioned('per_person');
  must(w.owner('payroll_settlement_post', settlement(FREE, 'ps-pp')), 'per_person free text');
  assert.deepEqual(settlementRows(w), [FREE]);
  const theirs = must(w.bookkeeper('list_payroll_settlements', {}), 'bookkeeper list');
  assert.equal(theirs.settlements[0].period, FREE, 'per_person: today\'s answer');
  assert.equal(theirs.withheld, undefined);
});

test('US-A24.87: under summary a stored free-text period is withheld from a caller without hr.payroll; a calendar one is not', () => {
  const w = provisioned('per_person');
  must(w.owner('payroll_settlement_post', settlement(FREE, 'ps-old')), 'a row written before the switch');
  setGl(w, 'summary');
  must(w.owner('payroll_settlement_post', settlement('2026-06', 'ps-new')), 'a calendar row after the switch');

  const theirs = must(w.bookkeeper('list_payroll_settlements', {}), 'bookkeeper list');
  const byKey = (list, p) => list.settlements.find((s) => s.period === p);
  assert.equal(theirs.settlements.length, 2, 'the row is listed, only its period is withheld');
  assert.ok(byKey(theirs, '2026-06'), 'a calendar period stays readable');
  assert.equal(theirs.settlements.filter((s) => s.period === null).length, 1, 'the free text reads null');
  assert.ok(!JSON.stringify(theirs).includes(CANARY.last), 'the canary name reaches no part of the answer');
  assert.deepEqual(theirs.withheld, { fields: ['settlements[].period'], capability: 'hr.payroll' });

  const mine = must(w.owner('list_payroll_settlements', {}), 'owner list');
  assert.ok(byKey(mine, FREE) && byKey(mine, '2026-06'), 'the holder reads both whole');
  assert.equal(mine.withheld, undefined);
});
