// @ts-nocheck
// Independent code critic of Lohn slice L3, round 3 (on 418c9eb051): the repairs of round 2.
// Report: `docs/specs/critic/lohn-l3-code-critic.md`.
//
// SYNTHETIC BY CONSTRUCTION: every person, birth date, AHV number, IBAN, wage, insurer and rate is invented.

import test from 'node:test';
import assert from 'node:assert/strict';

import { paidWagesOf } from '../../dist/core/payroll/inhouse/bookFacts.js';
import { rest } from './guard-support.mjs';
import { setup } from './lohn-l3-critic-support.mjs';

const claimOnly = (w, employeeId, runMonth, day) => {
  w.setting('payroll.negative_net', 'carry_forward');
  w.setting('payroll.claim_only_list', 'post');
  w.at(day);
  const run = w.call('payroll_net_pay', { runMonth, bankAccountId: w.fx.bankAccountId, executionDate: day, overrideReason: 'Zahltag im Test', confirm: true, lines: [{ employeeId, netMinor: -8000 }] });
  assert.ok(run.claimRunId, JSON.stringify(run).slice(0, 300));
  return w.fx.db.prepare('SELECT * FROM payroll_net_claim_runs WHERE id = ?').get(run.claimRunId);
};

test('C52 US-Q04.32, R-L62, R-L63: a claim-only run decides the waiver on the day it was made for, also when that day is not the last of the month, and a statement may not speak against it', (t) => {
  const w = setup(t);
  const a = w.older(1, '1960-03-02');
  claimOnly(w, a, '2027-01', '2027-01-25');
  assert.deepEqual(paidWagesOf(w.ctx(), a), [{ month: '2027-01', paidOn: '2027-01-25' }]);
  w.at('2027-02-10');
  const say = (more) => w.raw('payroll_person_pay_set', { employeeId: a, kind: 'ahv_waiver', preview: true, reason: 'Beleg', ...more }).body;
  assert.equal(say({ declaredOn: '2027-01-25' }).validFrom, '2027-01-01');
  assert.equal(say({ declaredOn: '2027-01-26' }).validFrom, '2028-01-01');
  assert.equal(say({ firstWagePaidOn: '2027-01-27' }).firstWagePaidOn, '2027-01-25');
  assert.equal(w.raw('payroll_person_pay_set', { employeeId: a, kind: 'small_wage', preview: true, lastPaidMonth: '2026-12', reason: 'Beleg' }).body.lastPaidMonth, '2027-01');
});

test('C53 US-Q04.32, §H-TENANT: a reversed claim-only run is no paid month, its reversal reversed is one again; a claim run of another workspace or person never is', (t) => {
  const w = setup(t);
  const [a, b] = [w.older(2, '1990-04-04'), w.older(3, '1991-05-05')];
  const run = claimOnly(w, a, '2027-10', '2027-10-25');
  const months = (e) => paidWagesOf(w.ctx(), e).map((x) => x.month);
  assert.deepEqual([months(a), months(b)], [['2027-10'], []]);
  assert.deepEqual(paidWagesOf({ ...w.ctx(), workspaceId: 'w-fremd' }, a), []);
  let k = 0;
  const reverse = (entryId) => {
    const { body } = rest(w.fx, 'reverse_entry', { entryId, reason: 'Beispiel', idempotencyKey: `c53-${(k += 1)}` });
    assert.equal(body.ok, true, JSON.stringify(body).slice(0, 300));
    return w.fx.db.prepare('SELECT id FROM journal_entry WHERE reverses_entry_id = ?').get(entryId)?.id;
  };
  const back = reverse(run.entry_id);
  assert.deepEqual(months(a), []);
  assert.ok(back);
  reverse(back);
  assert.deepEqual(months(a), ['2027-10'], 'the reversal reversed revives the run');
});

test('C54 US-Q04.31, R-L65: of two lines by code and canton exactly the ordered or separate pairs are taken, in either order', (t) => {
  const w = setup(t);
  const c = w.call('payroll_insurer_set', { record: 'contract', kind: 'ktg', name: 'Muster Taggeld', validFrom: '2026-01-01' });
  const shapes = { none: {}, code: { code: 'A1' }, canton: { canton: 'BE' }, both: { code: 'A1', canton: 'BE' }, otherCode: { code: 'B2' }, otherBoth: { code: 'B2', canton: 'BE' }, zh: { code: 'A1', canton: 'ZH' } };
  // A pair clashes when one person fits both and neither line names more than the other in every field.
  const clash = new Set(['none|none', 'code|code', 'canton|canton', 'both|both', 'otherCode|otherCode', 'otherBoth|otherBoth', 'zh|zh', 'canton|code', 'canton|otherCode']);
  const bad = [];
  for (const [x, one] of Object.entries(shapes)) {
    for (const [y, two] of Object.entries(shapes)) {
      const { body } = w.raw('payroll_insurer_set', { record: 'rates', contractId: c.contractId, year: 2026, rates: [{ part: 'ktg', employeePct: '0.5', ...one }, { part: 'ktg', employeePct: '0.9', ...two }] });
      const want = clash.has([x, y].sort().join('|')) ? 'refused' : 'taken';
      const got = body.ok ? 'taken' : body.error === 'invalid_input' ? 'refused' : body.error;
      if (want !== got) bad.push(`${x} beside ${y}: ${got}`);
      if (body.ok) w.call('payroll_insurer_set', { record: 'rates', replaces: body.insurerRowId, withdraw: true, reason: 'Beispiel' });
    }
  }
  assert.deepEqual(bad, []);
});

test('C55 US-Q04.31: a retired wage type whose contract is gone comes back with a list that stands, and any other change of a type with a standing list is taken', (t) => {
  const w = setup(t);
  const c = w.call('payroll_insurer_set', { record: 'contract', kind: 'bvg', name: 'Muster Vorsorge', validFrom: '2026-01-01' });
  w.call('payroll_wagetype_set', { number: '2200', bvg: [c.contractId] });
  assert.deepEqual(w.call('payroll_wagetype_set', { number: '2200', name: 'Provision neu' }).wagetype.bvg, [c.contractId]);
  w.call('payroll_wagetype_retire', { number: '2200', reason: 'nicht gebraucht' });
  w.call('payroll_insurer_set', { record: 'contract', replaces: c.insurerRowId, withdraw: true, reason: 'Irrtum' });
  const refused = w.raw('payroll_wagetype_set', { number: '2200', reactivate: true }).body;
  assert.deepEqual([refused.error, refused.field, refused.contractId], ['insurer_unknown', 'bvg', c.contractId]);
  assert.equal(w.call('payroll_wagetype_set', { number: '2200', reactivate: true, bvg: 'all' }).wagetype.bvg, 'all');
});
