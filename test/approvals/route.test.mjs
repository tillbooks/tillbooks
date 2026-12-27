// A44 step 1 (S1), the pure route evaluator (spec §4.3; US-A44.41, .55, .56, .57, .59, .142). No store, no clock:
// the same inputs give the same route. Amounts are synthetic Rappen.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { route, inBand, ruleValidOn } from '../../dist/core/approvals/route.js';

const ROW = {
  kind: 'purchase_order',
  site: 3,
  gate: { type: 'threshold', key: 'purchasing.approval_threshold_rappen', thresholdMinor: 500000, comparison: 'from', basis: 'net_total', foreignAlways: false },
  right: 'post',
  namedApprovers: null,
  approverOf: 'right',
  excludeSubmitter: false,
  excludeSubmitterBy: 'purchasing.approve_by_other',
  alone: 'self',
  agent: 'allowed',
  agentBy: 'agent.money_release',
  agentProposalWaits: false,
  verbs: { approve: 'po_approve', reject: 'po_reject' },
  keys: ['purchasing.approval_threshold_rappen'],
};

const input = (over = {}) => ({ kind: 'purchase_order', amountBaseMinor: 500000, currency: 'CHF', baseCurrency: 'CHF', company: 'ws_a', date: '2026-12-01', ...over });
const FROM = { noRuleOutcome: 'auto', comparison: 'from' };
const ABOVE = { noRuleOutcome: 'auto', comparison: 'above' };

function rule(id, over = {}) {
  return {
    id,
    version: 1,
    kind: 'purchase_order',
    company: 'all',
    position: 1,
    conditions: { amountFrom: null, amountTo: null },
    steps: [{ step: 1, need: 'any', persons: ['user_boss'], roles: [], right: null }],
    validFrom: null,
    validTo: null,
    active: true,
    createdBy: 'studio',
    createdAt: '2026-12-01T00:00:00Z',
    ...over,
  };
}

test('TILL-Standard, «ab»: CHF 5000.00 reaches a CHF 5000.00 threshold, 4999.99 does not', () => {
  assert.equal(route(input(), [], ROW, FROM).outcome, 'route');
  assert.equal(route(input(), [], ROW, FROM).reason, 'threshold_reached');
  const below = route(input({ amountBaseMinor: 499999 }), [], ROW, FROM);
  assert.equal(below.outcome, 'auto');
  assert.equal(below.reason, 'below_threshold');
  assert.equal(below.source, 'standard');
});

test('TILL-Standard, «über»: the threshold amount itself passes, one Rappen more routes', () => {
  // The TILL-Standard row carries the comparison its site reads (standardRow resolves approvals.threshold_rule).
  const over = { ...ROW, gate: { ...ROW.gate, comparison: 'above' } };
  assert.equal(route(input(), [], over, ABOVE).outcome, 'auto');
  assert.equal(route(input({ amountBaseMinor: 500001 }), [], over, ABOVE).outcome, 'route');
});

test('a credit compares by its absolute value (FR2.04)', () => {
  assert.equal(route(input({ amountBaseMinor: -500000 }), [], ROW, FROM).outcome, 'route');
  const r = rule('r1', { conditions: { amountFrom: 500000, amountTo: null } });
  assert.equal(inBand(r, -500000, 'from'), true);
  assert.equal(route(input({ amountBaseMinor: -500000 }), [r], ROW, FROM).ruleId, 'r1');
});

test('a threshold of 0 means no gate, a missing CHF amount is refused and never guessed', () => {
  assert.equal(route(input(), [], { ...ROW, gate: { ...ROW.gate, thresholdMinor: 0 } }, FROM).reason, 'no_threshold');
  const gap = route(input({ amountBaseMinor: null, amountGap: 'missing_fx_rate', currency: 'EUR' }), [], ROW, FROM);
  assert.equal(gap.outcome, 'refused');
  assert.equal(gap.reason, 'missing_fx_rate');
  const ruled = route(input({ amountBaseMinor: null, amountGap: 'missing_fx_rate', currency: 'EUR' }), [rule('r1', { conditions: { amountFrom: 100, amountTo: null } })], ROW, FROM);
  assert.equal(ruled.outcome, 'refused');
});

test('the payment run routes any foreign run, whatever its amount (foreignAlways)', () => {
  const run = { ...ROW, kind: 'payment_run', gate: { ...ROW.gate, foreignAlways: true } };
  const r = route(input({ kind: 'payment_run', amountBaseMinor: null, amountGap: 'foreign_currency', currency: 'EUR' }), [], run, FROM);
  assert.equal(r.outcome, 'route');
  assert.equal(r.reason, 'foreign_currency');
});

test('the other gates: always, by_key on and off, an agent proposal waits, voluntary, none', () => {
  assert.equal(route(input(), [], { ...ROW, gate: { type: 'always', basis: null } }, FROM).reason, 'always');
  assert.equal(route(input(), [], { ...ROW, gate: { type: 'by_key', key: 'k', on: true } }, FROM).outcome, 'route');
  assert.equal(route(input(), [], { ...ROW, gate: { type: 'by_key', key: 'k', on: false } }, FROM).outcome, 'auto');
  const iban = { ...ROW, gate: { type: 'by_key', key: 'k', on: false }, agentProposalWaits: true };
  assert.equal(route(input({ submitterGoverned: true }), [], iban, FROM).reason, 'agent_proposal');
  assert.equal(route(input(), [], { ...ROW, gate: { type: 'voluntary' } }, FROM).outcome, 'auto');
  assert.equal(route(input(), [], { ...ROW, gate: { type: 'none' } }, FROM).outcome, 'auto');
  assert.equal(route(input(), [], { ...ROW, gate: { type: 'none' } }, { ...FROM, noRuleOutcome: 'hold' }).outcome, 'hold');
});

test('stored rules: the first eligible by position wins, a band edge names its neighbour', () => {
  const small = rule('small', { position: 1, conditions: { amountFrom: null, amountTo: 500000 } });
  const big = rule('big', { position: 2, conditions: { amountFrom: 500000, amountTo: null }, steps: [{ step: 1, need: 'all', persons: ['user_a', 'user_b'], roles: [], right: null }] });
  const at = route(input(), [big, small], ROW, FROM);
  assert.equal(at.source, 'rule');
  assert.equal(at.ruleId, 'big', '«ab» 5000.00: the upper band');
  assert.deepEqual(at.neighbours, [{ ruleId: 'small', position: 1 }]);
  assert.equal(at.steps[0].need, 'all');
  assert.equal(route(input(), [big, small], ROW, ABOVE).ruleId, 'small', '«über» 5000.00: the lower band');
  assert.equal(route(input({ amountBaseMinor: 499999 }), [big, small], ROW, FROM).ruleId, 'small');
});

test('stored rules: none eligible gives no_rule (auto by default, hold on request); empty steps pass', () => {
  const big = rule('big', { conditions: { amountFrom: 1000000, amountTo: null } });
  const none = route(input(), [big], ROW, FROM);
  assert.equal(none.source, 'no_rule');
  assert.equal(none.outcome, 'auto');
  assert.equal(route(input(), [big], ROW, { ...FROM, noRuleOutcome: 'hold' }).outcome, 'hold');
  const pass = route(input(), [rule('free', { steps: [] })], ROW, FROM);
  assert.equal(pass.outcome, 'auto');
  assert.equal(pass.reason, 'rule_auto');
});

test('stored rules: an inactive rule, another company or another kind leaves the standard row in force', () => {
  assert.equal(route(input(), [rule('off', { active: false })], ROW, FROM).source, 'standard');
  assert.equal(route(input(), [rule('bill', { kind: 'vendor_bill' })], ROW, FROM).source, 'standard');
  assert.equal(route(input(), [rule('other', { company: 'ws_b' })], ROW, FROM).source, 'no_rule');
});

test('validity is inclusive at both ends (US-A44.59)', () => {
  const r = { validFrom: '2026-12-01', validTo: '2026-12-31' };
  assert.equal(ruleValidOn(r, '2026-12-01'), true);
  assert.equal(ruleValidOn(r, '2026-12-31'), true);
  assert.equal(ruleValidOn(r, '2026-11-30'), false);
  assert.equal(ruleValidOn(r, '2027-01-01'), false);
  const dated = rule('dated', { validFrom: '2026-12-02' });
  assert.equal(route(input(), [dated], ROW, FROM).source, 'no_rule', 'not yet valid on 01.12.');
  assert.equal(route(input({ date: '2026-12-02' }), [dated], ROW, FROM).ruleId, 'dated');
});

test('pure: the same inputs give the same route twice and the inputs are not mutated', () => {
  const rules = [rule('b', { position: 2 }), rule('a', { position: 1 })];
  const frozen = JSON.stringify(rules);
  assert.deepEqual(route(input(), rules, ROW, FROM), route(input(), rules, ROW, FROM));
  assert.equal(JSON.stringify(rules), frozen);
});
